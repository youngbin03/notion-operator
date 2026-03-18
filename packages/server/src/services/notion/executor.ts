import { createPageWithMarkdown, replacePageMarkdown } from './pages.js';
import {
  getDatabase,
  queryDatabase,
  createDatabaseItem,
  createDataSourceItem,
  updateDatabaseItem,
} from './databases.js';
import { getOrCreateKanbanDb, getOrCreateActionItemsDb } from './setup.js';
import type {
  CreateMeetingNoteInput,
  UpdateKanbanStatusInput,
  AddActionItemInput,
} from '../ai/agent.js';
import type { ActionResult, DbSchema } from '@notion-ai/shared';
import { enqueue } from '../queue/notionQueue.js';
import { patchConfig } from '../config.js';

export interface WorkspaceConfig {
  parentPageId:       string;
  /** 녹음 시작 시 생성된 회의록 서브페이지 ID. 설정 시 새 페이지 생성 대신 기존 페이지를 교체. */
  meetingPageId?:     string;
  kanbanDbId?:        string;
  kanbanDbSchema?:    DbSchema;
  actionItemsDbId?:   string;
  actionItemsDbSchema?: DbSchema;
  teamMembers?:       Array<{ transcriptName: string; notionUserId?: string; notionUserName?: string }>;
}

// ── DB ID로 row 생성: database_id 우선, 실패 시 data_source_id 폴백 ──
//
// resolveDataSourceId(dbId) → data_sources[0].id 로 변환하면 원본 DB 스키마와
// 속성명이 불일치하는 문제가 발생함. database_id를 그대로 사용하는 것이 안전함.

async function createDbRow(
  dbId: string,
  properties: Record<string, unknown>,
): Promise<import('./databases.js').PageResponse> {
  try {
    // 1차: parent.database_id — 표준 API, 스키마 속성명과 일치
    return await createDatabaseItem(dbId, properties);
  } catch (err) {
    const errStr = String(err);
    // database_id가 아니거나 data_source_id인 경우에만 폴백
    if (errStr.includes('validation_error') || errStr.includes('not_found') || errStr.includes('database_id')) {
      // 이미 property 이름 오류면 폴백해도 같은 실패 → 그대로 throw
      if (errStr.includes('is not a property that exists')) throw err;
    }
    // 2차: parent.data_source_id 폴백
    console.warn(`[executor] createDatabaseItem 실패, data_source_id 폴백 (dbId=${dbId}): ${errStr}`);
    return await createDataSourceItem(dbId, properties);
  }
}

// ── 지수 백오프 재시도 ───────────────────────────────────────────

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < maxRetries - 1) {
        await new Promise((r) => setTimeout(r, 500 * Math.pow(2, i)));
      }
    }
  }
  throw lastErr;
}

// ── 속성 스키마 오류 감지 ─────────────────────────────────────────
function isPropertyError(err: unknown): boolean {
  const s = String(err);
  return s.includes('is not a property that exists') || s.includes('validation_error');
}

// ── 상태값 퍼지 매칭 ─────────────────────────────────────────────────
// AI가 보낸 값("진행중")이 DB 옵션("진행 중")과 다를 수 있으므로 정규화 후 매칭

function normalizeStatus(s: string): string {
  return s.replace(/\s+/g, '').toLowerCase();
}

/**
 * options 중에서 value와 가장 유사한 옵션을 반환.
 * 완전 일치 → 공백 제거 일치 → 포함 관계 순으로 시도.
 * 일치하는 값이 없으면 value를 그대로 반환 (Notion이 validation error를 내게 됨).
 */
function fuzzyMatchStatus(value: string, options: string[]): string {
  if (!options.length) return value;
  // 1. 완전 일치
  if (options.includes(value)) return value;
  // 2. 공백/대소문자 정규화 후 일치
  const normalized = normalizeStatus(value);
  const found = options.find((o) => normalizeStatus(o) === normalized);
  if (found) return found;
  // 3. 정규화 포함 관계 (value가 option을 포함하거나 그 반대)
  const partial = options.find(
    (o) => normalizeStatus(o).includes(normalized) || normalized.includes(normalizeStatus(o)),
  );
  if (partial) return partial;
  // 매칭 실패: 원본 반환
  console.warn(`[executor] fuzzyMatchStatus: "${value}" not matched in [${options.join(', ')}]`);
  return value;
}

// ── 스키마 기반 속성 빌더 ────────────────────────────────────────────

function buildKanbanProperties(
  itemTitle: string,
  newStatus: string,
  schema?: DbSchema,
): Record<string, unknown> {
  const titleField  = schema?.titleProp  ?? '작업';
  const statusField = schema?.statusProp ?? { name: '상태', valueType: 'select' as const };

  const resolvedStatus = statusField.options?.length
    ? fuzzyMatchStatus(newStatus, statusField.options)
    : newStatus;

  const statusValue = statusField.valueType === 'status'
    ? { status: { name: resolvedStatus } }
    : { select: { name: resolvedStatus } };

  console.log(`[executor] kanban props: title="${titleField}", status="${statusField.name}"(${statusField.valueType})`);

  return {
    [titleField]:        { title: [{ text: { content: itemTitle } }] },
    [statusField.name]:  statusValue,
  };
}

function buildActionItemProperties(
  title: string,
  assignee: string,
  dueDate: string,
  priority: string,
  schema?: DbSchema,
): Record<string, unknown> {
  const titleField    = schema?.titleProp ?? '작업';
  const dateField     = schema?.dateProp  ?? '마감일';

  // 상태 필드: status 타입 → status, select 타입 → select, 없으면 Korean fallback
  const statusField = schema?.statusProp ?? { name: '상태', valueType: 'status' as const };
  const statusValue = statusField.valueType === 'status'
    ? { status: { name: 'Not started' } }
    : { select: { name: 'Not started' } };

  console.log(`[executor] action item props: title="${titleField}", date="${dateField}", status="${statusField.name}"(${statusField.valueType}), schema=${schema ? 'yes' : 'no'}`);

  const props: Record<string, unknown> = {
    [titleField]:        { title: [{ text: { content: title } }] },
    [dateField]:         { date: dueDate ? { start: dueDate } : null },
    [statusField.name]:  statusValue,
  };

  // 담당자 처리:
  // - 스키마 없음(auto-created DB) → Korean fallback 사용
  // - 스키마 있고 assigneeProp 없음 → 해당 DB에 담당자 속성 없음 → 스킵
  // - 스키마 있고 assigneeProp.type === rich_text → 텍스트로 추가
  // - 스키마 있고 assigneeProp.type === people → user ID 없으므로 스킵
  if (!schema) {
    props['담당자'] = { rich_text: [{ text: { content: assignee } }] };
  } else if (schema.assigneeProp?.valueType === 'rich_text') {
    props[schema.assigneeProp.name] = { rich_text: [{ text: { content: assignee } }] };
  }

  // 우선순위: 스키마 없으면 Korean fallback, 있으면 실제 속성명 사용
  const priorityField = schema?.priorityProp ?? (schema ? null : '우선순위');
  if (priorityField && priority) {
    props[priorityField] = { select: { name: priority } };
  }

  return props;
}

// ── 날짜 정규화: 한국어 → ISO 8601 ──────────────────────────────────
function normalizeDate(raw: unknown): string {
  if (!raw || typeof raw !== 'string') return '';
  const s = raw.trim();

  // 이미 ISO 형식이면 그대로
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);

  const now = new Date();
  const year = now.getFullYear();

  // "3월 20일", "3월20일"
  const korMatch = s.match(/(\d{1,2})월\s*(\d{1,2})일/);
  if (korMatch) {
    const m = korMatch[1]!.padStart(2, '0');
    const d = korMatch[2]!.padStart(2, '0');
    return `${year}-${m}-${d}`;
  }

  // "금요일", "다음주 화요일" 등 상대 날짜
  const dayMap: Record<string, number> = {
    '일요일': 0, '월요일': 1, '화요일': 2, '수요일': 3,
    '목요일': 4, '금요일': 5, '토요일': 6,
  };
  for (const [name, dow] of Object.entries(dayMap)) {
    if (s.includes(name)) {
      const today = now.getDay();
      let diff = dow - today;
      if (diff <= 0) diff += 7;
      if (s.includes('다음주')) diff += 7;
      const target = new Date(now);
      target.setDate(target.getDate() + diff);
      return target.toISOString().slice(0, 10);
    }
  }

  // "내일", "모레"
  if (s.includes('내일')) {
    const t = new Date(now); t.setDate(t.getDate() + 1);
    return t.toISOString().slice(0, 10);
  }
  if (s.includes('모레')) {
    const t = new Date(now); t.setDate(t.getDate() + 2);
    return t.toISOString().slice(0, 10);
  }

  return '';  // 파싱 불가 → 빈 문자열
}

// ── classifier extractedData → executor 입력 타입 정규화 ──────────
function normalizeActionItemInput(data: Record<string, unknown>): Record<string, unknown> {
  return {
    title:    data['title'] ?? data['task'] ?? data['item'] ?? '',
    assignee: data['assignee'] ?? data['person'] ?? data['담당자'] ?? '',
    due_date: normalizeDate(data['due_date'] ?? data['dueDate'] ?? data['deadline'] ?? data['마감일'] ?? ''),
    priority: data['priority'] ?? data['우선순위'] ?? 'medium',
  };
}

function normalizeKanbanStatusInput(data: Record<string, unknown>): Record<string, unknown> {
  return {
    item_title:  data['item_title'] ?? data['item'] ?? data['task'] ?? data['작업'] ?? '',
    old_status:  data['old_status'] ?? data['oldStatus'] ?? data['이전상태'] ?? '',
    new_status:  data['new_status'] ?? data['newStatus'] ?? data['status'] ?? data['상태'] ?? '',
    assignee:    data['assignee'] ?? data['person'] ?? data['담당자'] ?? '',
  };
}

// ── Tool 호출 → Notion API 실행 ──────────────────────────────────

export async function executeNotionAction(
  toolName: string,
  input: Record<string, unknown>,
  config: WorkspaceConfig,
): Promise<ActionResult> {
  return withRetry(async () => {
    switch (toolName) {
      case 'create_meeting_note': {
        const inp = input as unknown as CreateMeetingNoteInput;
        const today = new Date().toISOString().slice(0, 10);

        const md = [
          `**날짜:** ${today}`,
          `**참석자:** ${inp.attendees.join(', ')}`,
          '',
          `## 요약`,
          '',
          inp.summary,
          '',
          ...inp.sections.flatMap((s) => [`## ${s.heading}`, '', s.content_markdown, '']),
        ].join('\n');

        // 녹음 시작 시 이미 생성된 서브페이지가 있으면 교체, 없으면 새로 생성
        if (config.meetingPageId) {
          await replacePageMarkdown(config.meetingPageId, md);
          const pageUrl = `https://www.notion.so/${config.meetingPageId.replace(/-/g, '')}`;
          console.log(`[executor] create_meeting_note: replaced existing page ${config.meetingPageId}`);
          return {
            type: 'create_meeting_note',
            status: 'ok',
            detail: inp.title,
            pageUrl,
          };
        }

        const page = await createPageWithMarkdown(config.parentPageId, inp.title, md);
        return {
          type: 'create_meeting_note',
          status: 'ok',
          detail: inp.title,
          pageUrl: page.url,
        };
      }

      case 'update_kanban_status': {
        const inp = normalizeKanbanStatusInput(input) as unknown as UpdateKanbanStatusInput;

        // ── 칸반 DB ID 확보 ───────────────────────────────────────
        let kanbanDbId: string;
        try {
          if (config.kanbanDbId) {
            kanbanDbId = config.kanbanDbId;
          } else {
            const setup = await getOrCreateKanbanDb(config.parentPageId);
            kanbanDbId = setup.databaseId;
            config.kanbanDbId = setup.databaseId;
            if (setup.schema && !config.kanbanDbSchema) config.kanbanDbSchema = setup.schema;
            await patchConfig({ kanbanDbId: setup.databaseId });
          }
        } catch {
          const setup = await getOrCreateKanbanDb(config.parentPageId);
          kanbanDbId = setup.databaseId;
          config.kanbanDbId = setup.databaseId;
          if (setup.schema && !config.kanbanDbSchema) config.kanbanDbSchema = setup.schema;
          await patchConfig({ kanbanDbId: setup.databaseId });
        }

        // ── 기존 항목 조회 ────────────────────────────────────────
        const titlePropForQuery = config.kanbanDbSchema?.titleProp ?? '작업';
        let res: { results: { id: string }[] } = { results: [] };
        try {
          res = await queryDatabase(kanbanDbId, {
            property: titlePropForQuery,
            title: { contains: inp.item_title },
          });
        } catch {
          // 쿼리 실패 시 새 항목 생성으로 처리
        }

        // ── 항목 생성 or 업데이트 ─────────────────────────────────
        const kanbanProps = buildKanbanProperties(inp.item_title, inp.new_status, config.kanbanDbSchema);

        if (res.results.length === 0) {
          await createDbRow(kanbanDbId, kanbanProps);
          return {
            type: 'update_kanban_status',
            status: 'ok',
            detail: `"${inp.item_title}" 새 항목 생성 → ${inp.new_status}`,
          };
        }

        // 기존 항목 status 필드만 업데이트
        const statusField = config.kanbanDbSchema?.statusProp ?? { name: '상태', valueType: 'select' as const };
        const resolvedStatus = statusField.options?.length
          ? fuzzyMatchStatus(inp.new_status, statusField.options)
          : inp.new_status;
        const statusUpdate = statusField.valueType === 'status'
          ? { status: { name: resolvedStatus } }
          : { select: { name: resolvedStatus } };
        await updateDatabaseItem(res.results[0]!.id, { [statusField.name]: statusUpdate });

        return {
          type: 'update_kanban_status',
          status: 'ok',
          detail: `"${inp.item_title}" ${inp.old_status} → ${inp.new_status}`,
        };
      }

      case 'add_action_item': {
        const inp = normalizeActionItemInput(input) as unknown as AddActionItemInput;

        // ── 액션 아이템 DB ID 확보 ────────────────────────────────
        let actionDbId: string;
        try {
          if (config.actionItemsDbId) {
            actionDbId = config.actionItemsDbId;
          } else {
            const setup = await getOrCreateActionItemsDb(config.parentPageId);
            actionDbId = setup.databaseId;
            config.actionItemsDbId = setup.databaseId;
            if (setup.schema && !config.actionItemsDbSchema) config.actionItemsDbSchema = setup.schema;
            await patchConfig({ actionItemsDbId: setup.databaseId });
          }
        } catch {
          const setup = await getOrCreateActionItemsDb(config.parentPageId);
          actionDbId = setup.databaseId;
          config.actionItemsDbId = setup.databaseId;
          if (setup.schema && !config.actionItemsDbSchema) config.actionItemsDbSchema = setup.schema;
          await patchConfig({ actionItemsDbId: setup.databaseId });
        }

        const actionProps = buildActionItemProperties(
          inp.title, inp.assignee, inp.due_date, inp.priority, config.actionItemsDbSchema,
        );

        await createDbRow(actionDbId, actionProps);

        return {
          type: 'add_action_item',
          status: 'ok',
          detail: `"${inp.title}" → ${inp.assignee} (${inp.due_date}, ${inp.priority})`,
        };
      }

      default:
        return {
          type: toolName,
          status: 'error',
          detail: `알 수 없는 tool: ${toolName}`,
        };
    }
  });
}

// ── 큐 기반 비동기 실행 ───────────────────────────────────────────
//
// 실시간 buffer → structurer에서 호출. 동기 응답 불필요.
// ACTION_ITEM, STATUS_UPDATE 이벤트를 큐에 넣는다.

export async function enqueueNotionAction(
  toolName: string,
  input: Record<string, unknown>,
  config: WorkspaceConfig,
  sessionId: string,
): Promise<void> {
  switch (toolName) {
    case 'add_action_item': {
      if (!config.actionItemsDbId) {
        console.warn('[executor] enqueue add_action_item: actionItemsDbId 미설정');
        return;
      }

      const inp = normalizeActionItemInput(input) as unknown as AddActionItemInput;
      await enqueue({
        type: 'create-db-item',
        sessionId,
        dataSourceId: config.actionItemsDbId,  // 원본 DB ID 그대로 사용
        properties: buildActionItemProperties(
          inp.title, inp.assignee, inp.due_date, inp.priority, config.actionItemsDbSchema,
        ),
      });
      break;
    }

    case 'update_kanban_status': {
      if (!config.kanbanDbId) {
        console.warn('[executor] enqueue update_kanban_status: kanbanDbId 미설정');
        return;
      }

      const inp = normalizeKanbanStatusInput(input) as unknown as UpdateKanbanStatusInput;
      const titlePropForQuery = config.kanbanDbSchema?.titleProp ?? '작업';

      // 기존 항목 찾기
      let existingId: string | null = null;
      try {
        const res = await queryDatabase(config.kanbanDbId, {
          property: titlePropForQuery,
          title: { contains: inp.item_title },
        });
        existingId = res.results[0]?.id ?? null;
      } catch { /* 항목 없음 */ }

      const statusField = config.kanbanDbSchema?.statusProp ?? { name: '상태', valueType: 'select' as const };
      const statusUpdate = statusField.valueType === 'status'
        ? { status: { name: inp.new_status } }
        : { select: { name: inp.new_status } };

      if (existingId) {
        await enqueue({
          type: 'update-db-item',
          sessionId,
          pageId: existingId,
          properties: { [statusField.name]: statusUpdate },
        });
      } else {
        await enqueue({
          type: 'create-db-item',
          sessionId,
          dataSourceId: config.kanbanDbId,  // 원본 DB ID 그대로 사용
          properties: buildKanbanProperties(inp.item_title, inp.new_status, config.kanbanDbSchema),
        });
      }
      break;
    }

    default:
      console.warn(`[executor] enqueue: unknown tool ${toolName}`);
  }
}
