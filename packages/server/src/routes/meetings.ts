import { Hono } from 'hono';
import { processTranscript } from '../services/ai/agent.js';
import { loadConfig } from '../services/config.js';
import { replacePageMarkdown } from '../services/notion/pages.js';
import { createView } from '../services/notion/mcp-client.js';
import { notionQueue } from '../services/queue/notionQueue.js';
import type { TranscriptSegment, WorkspaceConfig, ActionResult } from '@notion-ai/shared';

const meetings = new Hono();

// 화자 라벨 포함 텍스트로 변환 (확정 세그먼트만)
function formatTranscript(segments: TranscriptSegment[]): string {
  return segments
    .filter((s) => s.isFinal)
    .map((s) => `[화자${s.speaker}] ${s.text}`)
    .join('\n');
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

  const kanbanDbId      = workspaceConfig?.kanbanDbId     ?? process.env['NOTION_KANBAN_DB_ID'];
  const actionItemsDbId = workspaceConfig?.actionItemsDbId ?? process.env['NOTION_ACTION_ITEMS_DB_ID'];

  // 스키마: 요청에 없으면 Redis에서 보완
  let kanbanDbSchema      = workspaceConfig?.kanbanDbSchema;
  let actionItemsDbSchema = workspaceConfig?.actionItemsDbSchema;
  if (!kanbanDbSchema || !actionItemsDbSchema) {
    try {
      const stored = await loadConfig('env-user');
      if (stored) {
        if (!kanbanDbSchema      && stored.kanbanDbSchema)      kanbanDbSchema      = stored.kanbanDbSchema;
        if (!actionItemsDbSchema && stored.actionItemsDbSchema) actionItemsDbSchema = stored.actionItemsDbSchema;
      }
    } catch { /* 스키마 없어도 동작 */ }
  }

  const config: import('../services/notion/executor.js').WorkspaceConfig = {
    parentPageId: notionPageId,
    ...(kanbanDbId          ? { kanbanDbId }          : {}),
    ...(kanbanDbSchema      ? { kanbanDbSchema }      : {}),
    ...(actionItemsDbId     ? { actionItemsDbId }     : {}),
    ...(actionItemsDbSchema ? { actionItemsDbSchema } : {}),
  };

  console.log(`[meetings] processing ${transcriptSegments.length} segments (${transcript.split('\n').length} lines)`);

  try {
    const result = await processTranscript(transcript, config);

    return c.json({
      ok: true,
      pageUrl: result.pageUrl,
      actions: result.actions,
      summary: result.finalText,
    });
  } catch (err) {
    console.error('[meetings] error:', err);
    return c.json({ ok: false, error: String(err) }, 500);
  }
});

/**
 * POST /api/meetings/finalize
 * 회의 종료 시 호출: 최종 회의록 생성 → 페이지 교체 → 뷰 자동 생성 → 큐 대기
 *
 * body: {
 *   transcriptSegments, notionPageId, meetingPageUrl?,
 *   workspaceConfig?, startedAt?, endedAt?
 * }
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

  const { transcriptSegments, notionPageId, meetingPageId, workspaceConfig, startedAt, endedAt } = body;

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

  // ── 1. 워크스페이스 설정 + 스키마 보완 ─────────────────────────
  const kanbanDbId      = workspaceConfig?.kanbanDbId     ?? process.env['NOTION_KANBAN_DB_ID'];
  const actionItemsDbId = workspaceConfig?.actionItemsDbId ?? process.env['NOTION_ACTION_ITEMS_DB_ID'];

  let kanbanDbSchema      = workspaceConfig?.kanbanDbSchema;
  let actionItemsDbSchema = workspaceConfig?.actionItemsDbSchema;
  if (!kanbanDbSchema || !actionItemsDbSchema) {
    try {
      const stored = await loadConfig('env-user');
      if (stored) {
        if (!kanbanDbSchema      && stored.kanbanDbSchema)      kanbanDbSchema      = stored.kanbanDbSchema;
        if (!actionItemsDbSchema && stored.actionItemsDbSchema) actionItemsDbSchema = stored.actionItemsDbSchema;
      }
    } catch { /* 스키마 없어도 동작 */ }
  }

  const config: import('../services/notion/executor.js').WorkspaceConfig = {
    parentPageId: notionPageId,
    ...(meetingPageId       ? { meetingPageId }       : {}),
    ...(kanbanDbId          ? { kanbanDbId }          : {}),
    ...(kanbanDbSchema      ? { kanbanDbSchema }      : {}),
    ...(actionItemsDbId     ? { actionItemsDbId }     : {}),
    ...(actionItemsDbSchema ? { actionItemsDbSchema } : {}),
  };

  console.log(`[finalize] processing ${transcriptSegments.length} segments, meetingPageId=${meetingPageId ?? 'none'}`);

  const allActions: ActionResult[] = [];

  // ── 2. Claude Sonnet으로 최종 회의록 생성 (agentic loop) ───────
  let agentResult;
  try {
    agentResult = await processTranscript(transcript, config);
    allActions.push(...agentResult.actions);
  } catch (err) {
    console.error('[finalize] processTranscript error:', err);
    return c.json({ ok: false, error: `AI 회의록 생성 실패: ${String(err)}` }, 500);
  }

  // ── 3. Notion 페이지 콘텐츠 교체 (최종본으로 replace) ──────────
  try {
    // 날짜/시간 메타데이터
    const duration = startedAt && endedAt
      ? Math.round((endedAt - startedAt) / 1000)
      : transcriptSegments.length > 0
        ? Math.round(
            (transcriptSegments[transcriptSegments.length - 1]!.timestamp -
             transcriptSegments[0]!.timestamp) / 1000,
          )
        : 0;
    const durationStr = duration > 0
      ? `${Math.floor(duration / 60)}분 ${duration % 60}초`
      : '';

    const date = new Date().toLocaleDateString('ko-KR', {
      year: 'numeric', month: 'long', day: 'numeric', weekday: 'long',
    });

    // 최종 회의록 마크다운 조합
    const finalMarkdown = [
      `**날짜:** ${date}`,
      durationStr ? `**소요 시간:** ${durationStr}` : '',
      `**상태:** ✅ 완료`,
      '',
      '---',
      '',
      agentResult.finalText,
    ].filter(Boolean).join('\n');

    // meetingPageId가 있으면 해당 서브페이지 교체, 없으면 agentResult.pageUrl에서 ID 추출
    const targetPageId = meetingPageId ?? agentResult.pageUrl?.match(/[0-9a-f]{32}$/i)?.[1];
    if (targetPageId) {
      await replacePageMarkdown(targetPageId, finalMarkdown);
      allActions.push({ type: 'replace_content', status: 'ok', detail: '최종 회의록으로 페이지 교체 완료' });
      console.log(`[finalize] page content replaced (pageId=${targetPageId})`);
    } else {
      console.warn('[finalize] 교체할 페이지 ID 없음, replace 스킵');
    }
  } catch (err) {
    console.error('[finalize] replacePageMarkdown error:', err);
    allActions.push({ type: 'replace_content', status: 'error', detail: `페이지 교체 실패: ${String(err)}` });
  }

  // ── 4. 뷰 자동 생성 (board + calendar, non-critical) ──────────
  const viewResults: Array<{ db: string; layout: string; ok: boolean }> = [];

  if (kanbanDbId) {
    try {
      const result = await createView(kanbanDbId, {
        layout: 'board',
        group_by: '상태',
        name: '칸반 보드',
      });
      viewResults.push({ db: 'kanban', layout: 'board', ok: !!result });
      if (result) allActions.push({ type: 'create_view', status: 'ok', detail: '칸반 보드 뷰 생성' });
    } catch (err) {
      viewResults.push({ db: 'kanban', layout: 'board', ok: false });
      console.warn('[finalize] kanban board view creation failed:', err);
    }
  }

  if (actionItemsDbId) {
    try {
      const calResult = await createView(actionItemsDbId, {
        layout: 'calendar',
        calendar_by: '마감일',
        name: '마감일 캘린더',
      });
      viewResults.push({ db: 'actionItems', layout: 'calendar', ok: !!calResult });
      if (calResult) allActions.push({ type: 'create_view', status: 'ok', detail: '액션아이템 캘린더 뷰 생성' });
    } catch (err) {
      viewResults.push({ db: 'actionItems', layout: 'calendar', ok: false });
      console.warn('[finalize] action items calendar view creation failed:', err);
    }
  }

  // ── 5. 대기열에 남은 작업이 완료될 때까지 대기 (최대 15초) ─────
  let queueDrained = false;
  try {
    const waitStart = Date.now();
    const MAX_WAIT = 15_000;

    while (Date.now() - waitStart < MAX_WAIT) {
      const [waiting, active] = await Promise.all([
        notionQueue.getWaitingCount(),
        notionQueue.getActiveCount(),
      ]);
      if (waiting === 0 && active === 0) {
        queueDrained = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    console.log(`[finalize] queue drained=${queueDrained}`);
  } catch {
    console.warn('[finalize] queue wait check failed');
  }

  // ── 6. 응답 ──────────────────────────────────────────────────────
  // 참석자 추출 (화자 번호에서)
  const speakers = new Set(transcriptSegments.filter((s) => s.isFinal).map((s) => s.speaker));

  return c.json({
    ok: true,
    pageUrl: agentResult.pageUrl ?? body.meetingPageUrl,
    actions: allActions,
    summary: agentResult.finalText,
    meetingMeta: {
      duration: startedAt && endedAt ? endedAt - startedAt : undefined,
      speakerCount: speakers.size,
      segmentCount: transcriptSegments.filter((s) => s.isFinal).length,
    },
    viewsCreated: viewResults,
    queueDrained,
  });
});

export default meetings;
