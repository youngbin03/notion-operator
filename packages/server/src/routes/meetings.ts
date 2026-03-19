import { Hono } from 'hono';
import { processTranscript, generateFinalSummary } from '../services/ai/agent.js';
import { loadConfig } from '../services/config.js';
import { replacePageMarkdown, appendPageMarkdown, createPageWithMarkdown, createMeetingDbPage, getPage } from '../services/notion/pages.js';
import { FOOTER_SENTINEL, BANNER_RECORDING } from '../constants.js';
import { notionFetch } from '../services/notion/client.js';
import { createView, MCP_VIEWS_ENABLED } from '../services/notion/mcp-client.js';
import { notionQueue } from '../services/queue/notionQueue.js';
import { takePageSnapshot, getCachedSnapshot } from '../services/notion/page-snapshot.js';
import {
  loadProjectKnowledge,
  getCachedKnowledge,
  knowledgeToSnapshot,
} from '../services/notion/knowledge-loader.js';
import type { ProjectKnowledge } from '../services/notion/knowledge-loader.js';
import { getCachedSemanticMap } from '../services/notion/semantic-cache.js';
import { parsePageStructure } from '../services/notion/schema-parser.js';
import { findMeetingNotesDb } from '../services/notion/knowledge-session.js';
import { buildKnowledgeContext } from '../services/ai/context-builder.js';
import { extractEntities, appendMeetingRecord, type MeetingEntityRecord } from '../services/ai/entity-memory.js';
import type { TranscriptSegment, WorkspaceConfig, ActionResult } from '@notion-ai/shared';
import type { WorkspaceConfig as ExecutorConfig } from '../services/notion/executor.js';

const meetings = new Hono();

// 화자 라벨 포함 텍스트로 변환 (확정 세그먼트만)
function formatTranscript(segments: TranscriptSegment[]): string {
  return segments
    .filter((s) => s.isFinal)
    .map((s) => `[화자${s.speaker}] ${s.text}`)
    .join('\n');
}

/** Redis에서 스키마 + dataSourceId 보완 */
async function loadSchemaFromRedis(config: WorkspaceConfig | undefined): Promise<{
  kanbanDbSchema?: import('@notion-ai/shared').DbSchema;
  actionItemsDbSchema?: import('@notion-ai/shared').DbSchema;
  kanbanDataSourceId?: string;
  actionItemsDataSourceId?: string;
}> {
  type SchemaExtra = {
    kanbanDbSchema?: import('@notion-ai/shared').DbSchema;
    actionItemsDbSchema?: import('@notion-ai/shared').DbSchema;
    kanbanDataSourceId?: string;
    actionItemsDataSourceId?: string;
  };

  const fromReq: SchemaExtra = {
    ...(config?.kanbanDbSchema          ? { kanbanDbSchema: config.kanbanDbSchema }                   : {}),
    ...(config?.actionItemsDbSchema     ? { actionItemsDbSchema: config.actionItemsDbSchema }         : {}),
    ...(config?.kanbanDataSourceId      ? { kanbanDataSourceId: config.kanbanDataSourceId }           : {}),
    ...(config?.actionItemsDataSourceId ? { actionItemsDataSourceId: config.actionItemsDataSourceId } : {}),
  };

  // 전부 있으면 Redis 조회 불필요
  if (fromReq.kanbanDbSchema && fromReq.actionItemsDbSchema && fromReq.kanbanDataSourceId && fromReq.actionItemsDataSourceId) {
    return fromReq;
  }

  try {
    const stored = await loadConfig('env-user');
    if (!stored) return fromReq;
    const merged: SchemaExtra = {
      ...(fromReq.kanbanDbSchema          ?? stored.kanbanDbSchema          ? { kanbanDbSchema:          fromReq.kanbanDbSchema ?? stored.kanbanDbSchema }                   : {}),
      ...(fromReq.actionItemsDbSchema     ?? stored.actionItemsDbSchema     ? { actionItemsDbSchema:     fromReq.actionItemsDbSchema ?? stored.actionItemsDbSchema }         : {}),
      ...(fromReq.kanbanDataSourceId      ?? stored.kanbanDataSourceId      ? { kanbanDataSourceId:      fromReq.kanbanDataSourceId ?? stored.kanbanDataSourceId }           : {}),
      ...(fromReq.actionItemsDataSourceId ?? stored.actionItemsDataSourceId ? { actionItemsDataSourceId: fromReq.actionItemsDataSourceId ?? stored.actionItemsDataSourceId } : {}),
    };
    return merged;
  } catch {
    return fromReq;
  }
}

function buildExecutorConfig(
  parentPageId: string,
  meetingPageId: string | undefined,
  workspaceConfig: WorkspaceConfig | undefined,
  extra: {
    kanbanDbSchema?: import('@notion-ai/shared').DbSchema;
    actionItemsDbSchema?: import('@notion-ai/shared').DbSchema;
    kanbanDataSourceId?: string;
    actionItemsDataSourceId?: string;
  },
  snapshot?:  import('../services/notion/page-snapshot.js').PageSnapshot,
  knowledge?: ProjectKnowledge,
): ExecutorConfig {
  const kanbanDbId      = workspaceConfig?.kanbanDbId     ?? process.env['NOTION_KANBAN_DB_ID'];
  const actionItemsDbId = workspaceConfig?.actionItemsDbId ?? process.env['NOTION_ACTION_ITEMS_DB_ID'];

  // 스냅샷에서 DB ID / dataSourceId / schema 보완 (기존 값 우선)
  const snapshotKanban  = snapshot?.databases.find((d) => d.role === 'kanban');
  const snapshotAction  = snapshot?.databases.find((d) => d.role === 'action_items');

  const resolvedKanbanDbId           = kanbanDbId               ?? snapshotKanban?.databaseId;
  const resolvedKanbanDsId           = extra.kanbanDataSourceId ?? snapshotKanban?.dataSourceId;
  const resolvedKanbanSchema         = extra.kanbanDbSchema      ?? snapshotKanban?.schema;
  const resolvedActionDbId           = actionItemsDbId          ?? snapshotAction?.databaseId;
  const resolvedActionDsId           = extra.actionItemsDataSourceId ?? snapshotAction?.dataSourceId;
  const resolvedActionSchema         = extra.actionItemsDbSchema ?? snapshotAction?.schema;

  return {
    parentPageId,
    ...(meetingPageId           ? { meetingPageId }              : {}),
    ...(resolvedKanbanDbId      ? { kanbanDbId: resolvedKanbanDbId }   : {}),
    ...(resolvedKanbanDsId      ? { kanbanDataSourceId: resolvedKanbanDsId } : {}),
    ...(resolvedKanbanSchema    ? { kanbanDbSchema: resolvedKanbanSchema }   : {}),
    ...(resolvedActionDbId      ? { actionItemsDbId: resolvedActionDbId }   : {}),
    ...(resolvedActionDsId      ? { actionItemsDataSourceId: resolvedActionDsId } : {}),
    ...(resolvedActionSchema    ? { actionItemsDbSchema: resolvedActionSchema }   : {}),
    ...(snapshot                ? { snapshot }                   : {}),
    ...(knowledge               ? { knowledge }                  : {}),
  };
}

/**
 * POST /api/meetings/process
 * body: { transcriptSegments, notionPageId, workspaceConfig? }
 */
meetings.post('/process', async (c) => {
  let body: {
    transcriptSegments: TranscriptSegment[];
    notionPageId: string;
    workspaceConfig?: WorkspaceConfig;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: '요청 본문 파싱 실패' }, 400);
  }

  const { transcriptSegments, notionPageId, workspaceConfig } = body;

  if (!notionPageId) {
    return c.json({ ok: false, error: 'notionPageId는 필수입니다' }, 400);
  }
  if (!Array.isArray(transcriptSegments) || transcriptSegments.length === 0) {
    return c.json({ ok: false, error: '전사 세그먼트가 없습니다' }, 400);
  }

  const transcript = formatTranscript(transcriptSegments);
  if (!transcript.trim()) {
    return c.json({ ok: false, error: '확정(isFinal) 전사 텍스트가 없습니다' }, 400);
  }

  const extra = await loadSchemaFromRedis(workspaceConfig);
  const schemaFlag = (extra.kanbanDbSchema || extra.actionItemsDbSchema) ? 'yes' : 'no';
  if (schemaFlag === 'no') {
    console.warn('[executor] missing schema for route=process');
  }

  // knowledge: 캐시 우선, 없으면 로드 (snapshot은 knowledge에서 파생)
  const cachedKnowledge = getCachedKnowledge(notionPageId);
  let knowledge: ProjectKnowledge | undefined = cachedKnowledge ?? undefined;
  let snapshot = cachedKnowledge ? knowledgeToSnapshot(cachedKnowledge) : getCachedSnapshot(notionPageId) ?? undefined;

  if (!knowledge) {
    knowledge = await loadProjectKnowledge(notionPageId)
      .catch((err) => { console.warn('[meetings/process] knowledge 로드 실패:', err); return undefined; });
    if (knowledge) snapshot = knowledgeToSnapshot(knowledge);
    else snapshot ??= await takePageSnapshot(
      notionPageId,
      workspaceConfig?.kanbanDbId     ?? process.env['NOTION_KANBAN_DB_ID'],
      workspaceConfig?.actionItemsDbId ?? process.env['NOTION_ACTION_ITEMS_DB_ID'],
    ).catch(() => undefined);
  }

  const config = buildExecutorConfig(notionPageId, undefined, workspaceConfig, extra, snapshot, knowledge);
  console.log(`[meetings] process: ${transcriptSegments.length} segments (schema=${schemaFlag}, knowledge=${knowledge ? 'yes' : 'no'})`);

  try {
    const result = await processTranscript(transcript, config);
    return c.json({ ok: true, pageUrl: result.pageUrl, actions: result.actions, summary: result.finalText });
  } catch (err) {
    console.error('[meetings] error:', err);
    return c.json({ ok: false, error: String(err) }, 500);
  }
});

/**
 * POST /api/meetings/finalize
 * 회의 종료 시 호출: 최종 회의록 생성 → 페이지 교체 → 뷰 자동 생성 → 큐 대기
 */
meetings.post('/finalize', async (c) => {
  let body: {
    transcriptSegments: TranscriptSegment[];
    notionPageId: string;
    meetingPageId?: string;
    meetingPageUrl?: string;
    workspaceConfig?: WorkspaceConfig;
    startedAt?: number;
    endedAt?: number;
  };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: '요청 본문 파싱 실패' }, 400);
  }

  const { transcriptSegments, meetingPageId, workspaceConfig, startedAt, endedAt } = body;
  let { notionPageId } = body;

  if (!notionPageId) {
    return c.json({ ok: false, error: 'notionPageId는 필수입니다' }, 400);
  }
  if (!Array.isArray(transcriptSegments) || transcriptSegments.length === 0) {
    return c.json({ ok: false, error: '전사 세그먼트가 없습니다' }, 400);
  }

  const transcript = formatTranscript(transcriptSegments);
  if (!transcript.trim()) {
    return c.json({ ok: false, error: '확정(isFinal) 전사 텍스트가 없습니다' }, 400);
  }

  // ── 1. 스키마 + dataSourceId 보완 ────────────────────────────────
  const extra = await loadSchemaFromRedis(workspaceConfig);
  const schemaFlag = (extra.kanbanDbSchema || extra.actionItemsDbSchema) ? 'yes' : 'no';
  if (schemaFlag === 'no') {
    console.warn('[executor] missing schema for route=finalize');
  }

  // ── 1-b. notionPageId가 알려진 DB ID인지 검증 ─────────────────────
  //  content script가 칸반 DB URL을 캡처해 오염될 수 있음 → Redis의
  //  meetingNotesParentId 또는 workspaceConfig의 meetingNotesParentId로 교체
  {
    const storedCfg = await loadConfig('env-user').catch(() => null);
    const knownDbIds = new Set<string>([
      storedCfg?.kanbanDbId,
      storedCfg?.actionItemsDbId,
      workspaceConfig?.kanbanDbId,
      workspaceConfig?.actionItemsDbId,
      process.env['NOTION_KANBAN_DB_ID'],
      process.env['NOTION_ACTION_ITEMS_DB_ID'],
    ].filter((v): v is string => !!v));

    if (knownDbIds.has(notionPageId)) {
      const fallback = storedCfg?.meetingNotesParentId;
      if (fallback) {
        console.warn(`[finalize] notionPageId=${notionPageId} is a DB ID → using meetingNotesParentId=${fallback} from Redis`);
        notionPageId = fallback;
      } else {
        console.error(`[finalize] notionPageId=${notionPageId} is a DB ID and no meetingNotesParentId in Redis`);
        return c.json({ ok: false, error: `notionPageId가 데이터베이스 ID입니다. 올바른 Notion 페이지 URL을 사용하세요.` }, 400);
      }
    }
  }

  // ── 1-c. meetingPageId 없으면 회의록 DB 항목 또는 자식 페이지로 생성 ──
  let preMeetingPageId: string | undefined = meetingPageId;
  let preMeetingPageUrl: string | undefined = body.meetingPageUrl;
  if (!preMeetingPageId) {
    try {
      const today = new Date().toLocaleDateString('ko-KR', {
        year: 'numeric', month: '2-digit', day: '2-digit',
      }).replace(/\./g, '-').replace(/\s/g, '').replace(/-$/, '');
      const preTitle = `${today} 회의록`;
      const preMarkdown = [
        `**날짜:** ${new Date().toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })}`,
        `**상태:** 🔄 처리 중`,
        '',
        '---',
        '',
        '_회의록을 생성하고 있습니다…_',
      ].join('\n');

      // 회의록 DB 탐색: 캐시된 시맨틱 맵 + 구조 사용
      const [cachedMap, ps] = await Promise.all([
        getCachedSemanticMap(notionPageId),
        parsePageStructure(notionPageId).catch(() => null),
      ]);
      const meetingDb = findMeetingNotesDb(cachedMap, ps);

      let prePage;
      if (meetingDb) {
        console.log(`[finalize] 회의록 DB 발견: ${meetingDb.databaseId}`);
        prePage = await createMeetingDbPage(
          meetingDb.databaseId, preTitle, meetingDb.titleProp, meetingDb.dateProp, preMarkdown,
        );
      } else {
        prePage = await createPageWithMarkdown(notionPageId, preTitle, preMarkdown);
      }
      preMeetingPageId = prePage.id;
      preMeetingPageUrl = prePage.url;
      console.log(`[finalize] pre-created meeting page: ${prePage.url}`);
    } catch (err) {
      console.warn('[finalize] pre-create meeting page failed:', err);
    }
  }

  // knowledge: 캐시 우선, 없으면 로드
  const cachedKnowledge = getCachedKnowledge(notionPageId);
  let knowledge: ProjectKnowledge | undefined = cachedKnowledge ?? undefined;
  let snapshot = cachedKnowledge ? knowledgeToSnapshot(cachedKnowledge) : getCachedSnapshot(notionPageId) ?? undefined;

  if (!knowledge) {
    knowledge = await loadProjectKnowledge(notionPageId)
      .catch((err) => { console.warn('[meetings/finalize] knowledge 로드 실패:', err); return undefined; });
    if (knowledge) snapshot = knowledgeToSnapshot(knowledge);
    else snapshot ??= await takePageSnapshot(
      notionPageId,
      workspaceConfig?.kanbanDbId     ?? process.env['NOTION_KANBAN_DB_ID'],
      workspaceConfig?.actionItemsDbId ?? process.env['NOTION_ACTION_ITEMS_DB_ID'],
    ).catch(() => undefined);
  }

  const config = buildExecutorConfig(notionPageId, preMeetingPageId, workspaceConfig, extra, snapshot, knowledge);
  console.log(`[finalize] ${transcriptSegments.length} segments, meetingPageId=${preMeetingPageId ?? 'none'}, schema=${schemaFlag}, knowledge=${knowledge ? 'yes' : 'no'}`);

  const allActions: ActionResult[] = [];

  const duration = startedAt && endedAt
    ? Math.round((endedAt - startedAt) / 1000)
    : transcriptSegments.length > 0
      ? Math.round(
          (transcriptSegments[transcriptSegments.length - 1]!.timestamp -
           transcriptSegments[0]!.timestamp) / 1000,
        )
      : 0;
  const durationStr = duration > 0 ? `${Math.floor(duration / 60)}분 ${duration % 60}초` : '알 수 없음';

  const date = new Date().toLocaleDateString('ko-KR', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'long',
  });

  const isKnowledgeSession = !!knowledge;

  // ── 2. 최종 요약 생성 ────────────────────────────────────────────
  // knowledge 세션: create_meeting_note 등 도구 호출 없이 순수 텍스트 요약만 생성
  //   (DB 조작은 이미 실시간 KnowledgeSession이 처리함 — 중복 방지)
  // 레거시 세션: 기존 processTranscript (전체 페이지 교체 포함)
  let summaryText = '';
  let agentPageUrl: string | undefined;

  if (isKnowledgeSession) {
    try {
      const knowledgeCtx = knowledge ? buildKnowledgeContext(knowledge) : '';
      summaryText = await generateFinalSummary(transcript, knowledgeCtx);
      allActions.push({ type: 'generate_summary', status: 'ok', detail: '최종 요약 생성 완료 (도구 없음)' });
    } catch (err) {
      console.error('[finalize] generateFinalSummary error:', err);
      summaryText = '_요약 생성 실패_';
      allActions.push({ type: 'generate_summary', status: 'error', detail: String(err) });
    }
  } else {
    try {
      const agentResult = await processTranscript(transcript, config);
      allActions.push(...agentResult.actions);
      summaryText  = agentResult.finalText;
      agentPageUrl = agentResult.pageUrl;
    } catch (err) {
      console.error('[finalize] processTranscript error:', err);
      return c.json({ ok: false, error: `AI 회의록 생성 실패: ${String(err)}` }, 500);
    }
  }

  // ── 3. 대상 페이지 검증 + 콘텐츠 교체 / 업데이트 ──────────────────
  let recoveredPage = false;
  let finalPageId: string | undefined = preMeetingPageId;
  let finalPageUrl: string | undefined = preMeetingPageUrl;

  const speakers = new Set(transcriptSegments.filter((s) => s.isFinal).map((s) => s.speaker));

  try {
    // 페이지 ID 결정 (pre-created 우선, agent URL 폴백)
    let targetPageId = preMeetingPageId
      ?? agentPageUrl?.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i)?.[1];

    if (targetPageId) {
      const page = await getPage(targetPageId);
      const isValid = page !== null && !page.in_trash;

      if (!isValid) {
        // 삭제됐거나 없음 → 새 페이지 생성 (레거시 형식으로 복구)
        const reason = page === null ? '404' : 'in_trash';
        console.warn(`[finalize] meetingPageId=${targetPageId} 유효하지 않음 (${reason}), 새 페이지 생성`);

        const today = new Date().toLocaleDateString('ko-KR', {
          year: 'numeric', month: '2-digit', day: '2-digit',
        }).replace(/\./g, '-').replace(/\s/g, '').replace(/-$/, '');

        const recoveryMarkdown = [
          `**날짜:** ${date}`,
          `**소요 시간:** ${durationStr}`,
          `**상태:** ✅ 완료`,
          '',
          '---',
          '',
          summaryText || '_요약 없음_',
        ].join('\n');

        const newPage = await createPageWithMarkdown(notionPageId, `${today} 회의록 (복구됨)`, recoveryMarkdown);
        finalPageId   = newPage.id;
        finalPageUrl  = newPage.url;
        recoveredPage = true;
        allActions.push({ type: 'create_page', status: 'ok', detail: `새 페이지 생성으로 복구 (이유: ${reason})` });
        console.log(`[finalize] recovered page created: ${newPage.url}`);

      } else if (isKnowledgeSession) {
        // ── Knowledge 세션: 실시간 내용 100% 보존 ──────────────────
        // 1. 상단 상태 배너: "🔴 녹음 진행 중..." → "✅ 회의 종료"
        try {
          await notionFetch(`/pages/${targetPageId}/markdown`, {
            method: 'PATCH',
            body: JSON.stringify({
              type: 'update_content',
              update_content: {
                content_updates: [{
                  old_str: BANNER_RECORDING,
                  new_str: `> ✅ 회의 종료 | ${durationStr} | ${speakers.size}명 참석`,
                }],
              },
            }),
          });
        } catch {
          console.warn('[finalize] status banner update failed (non-critical)');
        }

        // 2. 최종 요약을 FOOTER_SENTINEL 앞에 삽입
        if (!summaryText || !summaryText.trim()) {
          console.log('[finalize] summary 비어있음, append 스킵');
        } else {
          const summarySection = [
            '## 📝 최종 요약',
            '',
            summaryText,
            '',
            FOOTER_SENTINEL,
          ].join('\n');

          await notionFetch(`/pages/${targetPageId}/markdown`, {
            method: 'PATCH',
            body: JSON.stringify({
              type: 'update_content',
              update_content: {
                content_updates: [{
                  old_str: FOOTER_SENTINEL,
                  new_str: summarySection,
                }],
              },
            }),
          });
        }

        finalPageId  = targetPageId;
        finalPageUrl = page.url as string ?? finalPageUrl;
        allActions.push({ type: 'append_summary', status: 'ok', detail: '최종 요약 삽입 완료 (보존 모드)' });
        console.log(`[finalize] summary appended (보존 모드, pageId=${targetPageId})`);

      } else {
        // ── 레거시 세션: 전체 교체 ──────────────────────────────────
        const legacyMarkdown = [
          `**날짜:** ${date}`,
          `**소요 시간:** ${durationStr}`,
          `**상태:** ✅ 완료`,
          '',
          '---',
          '',
          summaryText || '_요약 없음_',
        ].join('\n');

        await replacePageMarkdown(targetPageId, legacyMarkdown);
        finalPageId  = targetPageId;
        finalPageUrl = page.url as string ?? finalPageUrl;
        allActions.push({ type: 'replace_content', status: 'ok', detail: '최종 회의록으로 페이지 교체 완료' });
        console.log(`[finalize] page content replaced (pageId=${targetPageId})`);
      }
    } else {
      console.warn('[finalize] 교체할 페이지 ID 없음, replace 스킵');
    }
  } catch (err) {
    console.error('[finalize] page update error:', err);
    allActions.push({ type: 'replace_content', status: 'error', detail: `페이지 업데이트 실패: ${String(err)}` });
  }

  // ── 4. 뷰 자동 생성 (non-critical, ENABLE_MCP_VIEWS 제어) ────────
  const kanbanDbId      = workspaceConfig?.kanbanDbId     ?? process.env['NOTION_KANBAN_DB_ID'];
  const actionItemsDbId = workspaceConfig?.actionItemsDbId ?? process.env['NOTION_ACTION_ITEMS_DB_ID'];
  const kanbanStatusProp = extra.kanbanDbSchema?.statusProp?.name ?? '상태';
  const actionDateProp   = extra.actionItemsDbSchema?.dateProp    ?? '마감일';

  type ViewResult = { db: string; layout: string; status: 'ok' | 'error' | 'skipped'; reason?: string };
  const viewResults: ViewResult[] = [];

  if (!MCP_VIEWS_ENABLED) {
    if (kanbanDbId)      viewResults.push({ db: 'kanban',      layout: 'board',    status: 'skipped', reason: 'ENABLE_MCP_VIEWS=false' });
    if (actionItemsDbId) viewResults.push({ db: 'actionItems', layout: 'calendar', status: 'skipped', reason: 'ENABLE_MCP_VIEWS=false' });
  } else {
    if (kanbanDbId) {
      try {
        const result = await createView(kanbanDbId, { layout: 'board', group_by: kanbanStatusProp, name: '칸반 보드' });
        viewResults.push({ db: 'kanban', layout: 'board', status: result ? 'ok' : 'error', ...(!result ? { reason: 'MCP returned null' } : {}) });
        if (result) allActions.push({ type: 'create_view', status: 'ok', detail: '칸반 보드 뷰 생성' });
      } catch (err) {
        viewResults.push({ db: 'kanban', layout: 'board', status: 'error', reason: String(err) });
        console.warn('[finalize] kanban board view creation failed:', err);
      }
    }

    if (actionItemsDbId) {
      try {
        const calResult = await createView(actionItemsDbId, { layout: 'calendar', calendar_by: actionDateProp, name: '마감일 캘린더' });
        viewResults.push({ db: 'actionItems', layout: 'calendar', status: calResult ? 'ok' : 'error', ...(!calResult ? { reason: 'MCP returned null' } : {}) });
        if (calResult) allActions.push({ type: 'create_view', status: 'ok', detail: '액션아이템 캘린더 뷰 생성' });
      } catch (err) {
        viewResults.push({ db: 'actionItems', layout: 'calendar', status: 'error', reason: String(err) });
        console.warn('[finalize] action items calendar view creation failed:', err);
      }
    }
  }

  // ── 5. 큐 대기 (최대 15초) ────────────────────────────────────
  let queueDrained = false;
  try {
    const waitStart = Date.now();
    while (Date.now() - waitStart < 15_000) {
      const [waiting, active] = await Promise.all([
        notionQueue.getWaitingCount(),
        notionQueue.getActiveCount(),
      ]);
      if (waiting === 0 && active === 0) { queueDrained = true; break; }
      await new Promise((r) => setTimeout(r, 500));
    }
    console.log(`[finalize] queue drained=${queueDrained}`);
  } catch {
    console.warn('[finalize] queue wait check failed');
  }

  // ── 6. 엔티티 메모리 저장 (non-critical, 비동기) ──────────────────
  const entitySavePromise = (async () => {
    if (!summaryText) return 0;
    try {
      const events = await extractEntities(summaryText);
      if (events.length === 0) return 0;

      const speakerNames = [...speakers].map(String);
      const record: MeetingEntityRecord = {
        meetingDate:   new Date().toISOString().split('T')[0] ?? '',
        ...(finalPageId ? { meetingPageId: finalPageId } : {}),
        events,
        speakers:      speakerNames,
        ...(duration > 0 ? { duration } : {}),
      };
      await appendMeetingRecord(notionPageId, record);
      return events.length;
    } catch (err) {
      console.warn('[finalize] entity memory 저장 실패 (non-critical):', String(err));
      return 0;
    }
  })();

  // 최대 5초 대기 (브리핑 데이터 확보 우선, 초과 시 백그라운드 계속)
  const entityCount = await Promise.race([
    entitySavePromise,
    new Promise<number>((r) => setTimeout(() => r(0), 5000)),
  ]);

  return c.json({
    ok: true,
    pageUrl: finalPageUrl,
    ...(finalPageId ? { meetingPageId: finalPageId } : {}),
    ...(recoveredPage ? { recoveredPage: true } : {}),
    actions: allActions,
    summary: summaryText,
    meetingMeta: {
      duration: startedAt && endedAt ? endedAt - startedAt : undefined,
      speakerCount: speakers.size,
      segmentCount: transcriptSegments.filter((s) => s.isFinal).length,
      entityCount,
    },
    viewsCreated: viewResults,
    queueDrained,
  });
});

export default meetings;
