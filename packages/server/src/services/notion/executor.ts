import { createPageWithMarkdown } from './pages.js';
import {
  getDatabase,
  queryDatabase,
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
  kanbanDbId?:        string;
  kanbanDbSchema?:    DbSchema;
  actionItemsDbId?:   string;
  actionItemsDbSchema?: DbSchema;
  teamMembers?:       Array<{ transcriptName: string; notionUserId?: string; notionUserName?: string }>;
}

// ── 세션 캐시: DB ID → data source ID 매핑 ────────────────────────
const dataSourceCache = new Map<string, string>();

/**
 * DB ID 또는 data_source_id 모두 처리.
 * - 스캔에서 저장된 ID가 data_source_id인 경우: getDatabase() 실패 → ID를 그대로 반환
 * - 스캔에서 저장된 ID가 database_id인 경우: getDatabase() 성공 → data_sources[0].id 반환
 */
async function resolveDataSourceId(databaseId: string): Promise<string> {
  if (dataSourceCache.has(databaseId)) return dataSourceCache.get(databaseId)!;

  try {
    const db = await getDatabase(databaseId);
    const dsId = db.data_sources?.[0]?.id;
    if (dsId) {
      dataSourceCache.set(databaseId, dsId);
      return dsId;
    }
  } catch {
    // getDatabase 실패 → ID가 이미 data_source_id일 가능성 높음
  }

  // ID를 data_source_id로 간주하고 그대로 사용
  dataSourceCache.set(databaseId, databaseId);
  return databaseId;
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

// ── 스키마 기반 속성 빌더 ────────────────────────────────────────────

function buildKanbanProperties(
  itemTitle: string,
  newStatus: string,
  schema?: DbSchema,
): Record<string, unknown> {
  const titleField  = schema?.titleProp  ?? '작업';
  const statusField = schema?.statusProp ?? { name: '상태', valueType: 'select' as const };

  const statusValue = statusField.valueType === 'status'
    ? { status: { name: newStatus } }
    : { select: { name: newStatus } };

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

        // ── 칸반 DB data_source_id 확보 ──────────────────────────
        let dataSourceId: string;
        try {
          if (config.kanbanDbId) {
            dataSourceId = await resolveDataSourceId(config.kanbanDbId);
          } else {
            const setup = await getOrCreateKanbanDb(config.parentPageId);
            dataSourceId = setup.dataSourceId;
            config.kanbanDbId = setup.databaseId;
            await patchConfig({ kanbanDbId: setup.databaseId });
          }
        } catch {
          const setup = await getOrCreateKanbanDb(config.parentPageId);
          dataSourceId = setup.dataSourceId;
          config.kanbanDbId = setup.databaseId;
          await patchConfig({ kanbanDbId: setup.databaseId });
        }

        // ── 기존 항목 조회 ────────────────────────────────────────
        const titlePropForQuery = config.kanbanDbSchema?.titleProp ?? '작업';
        let res: { results: { id: string }[] } = { results: [] };
        try {
          res = await queryDatabase(dataSourceId, {
            property: titlePropForQuery,
            title: { contains: inp.item_title },
          });
        } catch {
          // 쿼리 실패 시 새 항목 생성으로 처리
        }

        // ── 항목 생성 or 업데이트 ─────────────────────────────────
        const kanbanProps = buildKanbanProperties(inp.item_title, inp.new_status, config.kanbanDbSchema);

        if (res.results.length === 0) {
          await createDataSourceItem(dataSourceId, kanbanProps);
          return {
            type: 'update_kanban_status',
            status: 'ok',
            detail: `"${inp.item_title}" 새 항목 생성 → ${inp.new_status}`,
          };
        }

        // 기존 항목 status 필드만 업데이트
        const statusField = config.kanbanDbSchema?.statusProp ?? { name: '상태', valueType: 'select' as const };
        const statusUpdate = statusField.valueType === 'status'
          ? { status: { name: inp.new_status } }
          : { select: { name: inp.new_status } };
        await updateDatabaseItem(res.results[0]!.id, { [statusField.name]: statusUpdate });

        return {
          type: 'update_kanban_status',
          status: 'ok',
          detail: `"${inp.item_title}" ${inp.old_status} → ${inp.new_status}`,
        };
      }

      case 'add_action_item': {
        const inp = normalizeActionItemInput(input) as unknown as AddActionItemInput;

        // ── 액션 아이템 DB data_source_id 확보 ───────────────────
        let dataSourceId: string;
        try {
          if (config.actionItemsDbId) {
            dataSourceId = await resolveDataSourceId(config.actionItemsDbId);
          } else {
            const setup = await getOrCreateActionItemsDb(config.parentPageId);
            dataSourceId = setup.dataSourceId;
            config.actionItemsDbId = setup.databaseId;
            await patchConfig({ actionItemsDbId: setup.databaseId });
          }
        } catch {
          const setup = await getOrCreateActionItemsDb(config.parentPageId);
          dataSourceId = setup.dataSourceId;
          config.actionItemsDbId = setup.databaseId;
          await patchConfig({ actionItemsDbId: setup.databaseId });
        }

        const actionProps = buildActionItemProperties(
          inp.title, inp.assignee, inp.due_date, inp.priority, config.actionItemsDbSchema,
        );

        await createDataSourceItem(dataSourceId, actionProps);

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

      let dataSourceId: string;
      try {
        dataSourceId = await resolveDataSourceId(config.actionItemsDbId);
      } catch {
        const setup = await getOrCreateActionItemsDb(config.parentPageId);
        dataSourceId = setup.dataSourceId;
        config.actionItemsDbId = setup.databaseId;
      }

      const inp = normalizeActionItemInput(input) as unknown as AddActionItemInput;
      await enqueue({
        type: 'create-db-item',
        sessionId,
        dataSourceId,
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

      let dataSourceId: string;
      try {
        dataSourceId = await resolveDataSourceId(config.kanbanDbId);
      } catch {
        const setup = await getOrCreateKanbanDb(config.parentPageId);
        dataSourceId = setup.dataSourceId;
        config.kanbanDbId = setup.databaseId;
      }

      const inp = normalizeKanbanStatusInput(input) as unknown as UpdateKanbanStatusInput;
      const titlePropForQuery = config.kanbanDbSchema?.titleProp ?? '작업';

      // 기존 항목 찾기
      let existingId: string | null = null;
      try {
        const res = await queryDatabase(dataSourceId, {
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
          dataSourceId,
          properties: buildKanbanProperties(inp.item_title, inp.new_status, config.kanbanDbSchema),
        });
      }
      break;
    }

    default:
      console.warn(`[executor] enqueue: unknown tool ${toolName}`);
  }
}
