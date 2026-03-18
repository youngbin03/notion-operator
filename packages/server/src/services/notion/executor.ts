import { createPageWithMarkdown, replacePageMarkdown } from './pages.js';
import {
  queryDatabase,
  createDatabaseItem,
  createDataSourceItem,
  updateDatabaseItem,
  getDatabase,
} from './databases.js';
import { getOrCreateKanbanDb, getOrCreateActionItemsDb, extractSchemaFromDb } from './setup.js';
import {
  type PageSnapshot,
  type SnapshotItem,
  updateSnapshotItemStatus,
  addSnapshotItem,
} from './page-snapshot.js';
import type { ProjectKnowledge } from './knowledge-loader.js';
import type {
  CreateMeetingNoteInput,
  UpdateKanbanStatusInput,
  AddActionItemInput,
} from '../ai/agent.js';
import type { ActionResult, DbSchema } from '@notion-ai/shared';
import { enqueue } from '../queue/notionQueue.js';
import { patchConfig } from '../config.js';

export interface WorkspaceConfig {
  parentPageId:             string;
  /** 녹음 시작 시 생성된 회의록 서브페이지 ID */
  meetingPageId?:           string;
  kanbanDbId?:              string;
  kanbanDataSourceId?:      string;
  kanbanDbSchema?:          DbSchema;
  actionItemsDbId?:         string;
  actionItemsDataSourceId?: string;
  actionItemsDbSchema?:     DbSchema;
  teamMembers?:             Array<{ transcriptName: string; notionUserId?: string; notionUserName?: string }>;
  /** 세션 시작 시 취득한 페이지 스냅샷 — DB ID/스키마/기존 항목 포함 */
  snapshot?:                PageSnapshot;
  /** 프로젝트 전체 지식 (knowledge-loader) — agent 컨텍스트 주입에 사용 */
  knowledge?:               ProjectKnowledge;
}

// ── 퍼지 매칭 ─────────────────────────────────────────────────────
//
// AI가 스냅샷의 정확한 이름을 사용하도록 system prompt에 명시하지만
// 오타·발음 오류 등 safety net으로 Levenshtein 기반 퍼지 매칭을 추가.

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const la = a.length, lb = b.length;
  const row = Array.from({ length: lb + 1 }, (_, i) => i);
  for (let i = 1; i <= la; i++) {
    let prev = i;
    for (let j = 1; j <= lb; j++) {
      const next = a[i - 1] === b[j - 1]
        ? row[j - 1]!
        : 1 + Math.min(row[j]!, prev, row[j - 1]!);
      row[j - 1] = prev;
      prev = next;
    }
    row[lb] = prev;
  }
  return row[lb]!;
}

export function findMatchingItem(
  aiTitle: string,
  items:   SnapshotItem[],
): SnapshotItem | null {
  if (!items.length) return null;
  const normInput = aiTitle.replace(/\s+/g, '').toLowerCase();

  // 1. 정확 매칭
  const exact = items.find((i) => i.title === aiTitle);
  if (exact) return exact;

  // 2. 공백 제거 + 소문자
  const normMatch = items.find((i) => i.title.replace(/\s+/g, '').toLowerCase() === normInput);
  if (normMatch) return normMatch;

  // 3. Levenshtein ≤ max(3, 30% of input length)
  const maxDist = Math.max(3, Math.floor(normInput.length * 0.3));
  let best: SnapshotItem | null = null;
  let bestDist = Infinity;
  for (const item of items) {
    const dist = levenshtein(normInput, item.title.replace(/\s+/g, '').toLowerCase());
    if (dist <= maxDist && dist < bestDist) {
      bestDist = dist;
      best = item;
    }
  }
  return best;
}

// ── row 생성: data_source_id 우선, 폴백 database_id ──────────────
//
// Notion 2026-03-11: data_source_id가 있으면 그것을 우선 사용.
// "is not a property that exists" 오류는 폴백해도 해결 안 되므로 즉시 throw.

async function createDbRow(
  databaseId: string,
  dataSourceId: string | undefined,
  properties: Record<string, unknown>,
): Promise<import('./databases.js').PageResponse> {
  // 1차: data_source_id (있으면)
  if (dataSourceId) {
    try {
      return await createDataSourceItem(dataSourceId, properties);
    } catch (err) {
      const s = String(err);
      if (s.includes('is not a property that exists')) throw err;
      console.warn(`[executor] createDataSourceItem 실패, database_id 폴백: ${s}`);
    }
  }
  // 2차: database_id
  return createDatabaseItem(databaseId, properties);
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

// ── 옵션 매칭: 입력값 → 실제 DB 옵션 ────────────────────────────
//
// 매칭 순서: 완전 일치 → 공백/대소문자 정규화 → 영문 별칭 → 부분 포함
// 모든 단계 실패 시 null 반환 — 잘못된 값을 Notion에 전달하지 않음

const ALIAS_MAP: Record<string, string[]> = {
  // 완료 계열
  'done':        ['완료', 'Done', '완료됨'],
  'complete':    ['완료', 'Done'],
  'completed':   ['완료', 'Done'],
  // 진행 중 계열
  'inprogress':  ['진행 중', '진행중', 'In progress', 'In Progress'],
  'in-progress': ['진행 중', '진행중', 'In progress'],
  'wip':         ['진행 중', '진행중'],
  // 시작 전 / 백로그 계열
  'todo':        ['시작 전', '백로그', 'Not started', 'Todo', 'To do'],
  'notstarted':  ['시작 전', '백로그', 'Not started'],
  'backlog':     ['백로그', 'Backlog'],
  // 보류 계열
  'hold':        ['보류', 'On hold'],
  'onhold':      ['보류', 'On hold'],
  // 우선순위 계열 (영문 → 한글)
  'high':        ['높음', 'high', 'High'],
  'medium':      ['중간', '보통', 'medium', 'Medium'],
  'low':         ['낮음', 'low', 'Low'],
};

export function matchOption(input: string, options: string[]): string | null {
  if (!options.length) return null;

  // 1. 완전 일치
  if (options.includes(input)) return input;

  // 2. 공백 제거 + 소문자 정규화
  const norm = input.replace(/\s+/g, '').toLowerCase();
  const found = options.find((o) => o.replace(/\s+/g, '').toLowerCase() === norm);
  if (found) return found;

  // 3. 영문 별칭 매핑
  const aliases = ALIAS_MAP[norm] ?? [];
  for (const alias of aliases) {
    if (options.includes(alias)) return alias;
  }
  // 별칭 normalized 버전도 시도
  for (const alias of aliases) {
    const matched = options.find((o) => o.replace(/\s+/g, '').toLowerCase() === alias.replace(/\s+/g, '').toLowerCase());
    if (matched) return matched;
  }

  // 4. 부분 포함 (norm이 option에 포함되거나 그 반대)
  const partial = options.find((o) => {
    const on = o.replace(/\s+/g, '').toLowerCase();
    return on.includes(norm) || norm.includes(on);
  });
  if (partial) return partial;

  return null;
}

// ── 스키마 기반 속성 빌더 ────────────────────────────────────────

function buildKanbanProperties(
  itemTitle: string,
  newStatus: string,
  schema?: DbSchema,
): Record<string, unknown> {
  const titleField  = schema?.titleProp ?? '작업';
  const statusField = schema?.statusProp ?? { name: '상태', valueType: 'select' as const, options: [] };

  let resolvedStatus: string | null = null;
  if (statusField.options?.length) {
    resolvedStatus = matchOption(newStatus, statusField.options);
    if (resolvedStatus === null) {
      console.warn(`[executor] option match failed: input="${newStatus}", available=[${statusField.options.join(', ')}]`);
    }
  }

  const statusName  = resolvedStatus ?? newStatus;
  const statusValue = statusField.valueType === 'status'
    ? { status: { name: statusName } }
    : { select: { name: statusName } };

  console.log(`[executor] kanban props: title="${titleField}", status="${statusField.name}"(${statusField.valueType}), resolved="${statusName}", schema=${schema ? 'yes' : 'no'}`);

  return {
    [titleField]:       { title: [{ text: { content: itemTitle } }] },
    [statusField.name]: statusValue,
  };
}

function buildActionItemProperties(
  title: string,
  assignee: string,
  dueDate: string,
  priority: string,
  schema?: DbSchema,
): Record<string, unknown> {
  const titleField  = schema?.titleProp ?? '작업';
  const dateField   = schema?.dateProp  ?? '마감일';

  const statusField = schema?.statusProp ?? { name: '상태', valueType: 'status' as const, options: [] };
  // 기본 상태: 스키마 첫 번째 옵션 우선 (하드코딩 금지)
  const defaultStatusName = statusField.options?.[0] ?? 'Not started';
  const statusValue = statusField.valueType === 'status'
    ? { status: { name: defaultStatusName } }
    : { select: { name: defaultStatusName } };

  // 우선순위 처리: matchOption으로 fuzzy 매칭
  const priorityField   = schema?.priorityProp ?? (schema ? null : '우선순위');
  const priorityOptions = schema?.priorityOptions;
  let resolvedPriority: string | null = null;
  if (priorityField && priority) {
    if (priorityOptions?.length) {
      resolvedPriority = matchOption(priority, priorityOptions);
      if (resolvedPriority === null) {
        console.warn(`[executor] option match failed: input="${priority}", available=[${priorityOptions.join(', ')}]`);
      }
    } else {
      // 옵션 목록 없으면 원본 그대로 (영문 priority enum 값)
      resolvedPriority = priority;
    }
  }

  console.log(`[executor] action item props: title="${titleField}", date="${dateField}", status="${statusField.name}"(${statusField.valueType}), priority="${resolvedPriority ?? '-'}", schema=${schema ? 'yes' : 'no'}`);

  const props: Record<string, unknown> = {
    [titleField]:       { title: [{ text: { content: title } }] },
    [dateField]:        { date: dueDate ? { start: dueDate } : null },
    [statusField.name]: statusValue,
  };

  // 담당자: 스키마 없음 → Korean fallback, rich_text만 지원 (people은 user ID 필요)
  if (!schema) {
    props['담당자'] = { rich_text: [{ text: { content: assignee } }] };
  } else if (schema.assigneeProp?.valueType === 'rich_text') {
    props[schema.assigneeProp.name] = { rich_text: [{ text: { content: assignee } }] };
  }

  if (priorityField && resolvedPriority !== null) {
    props[priorityField] = { select: { name: resolvedPriority } };
  }

  return props;
}

// ── 날짜 정규화: 한국어 → ISO 8601 ──────────────────────────────

function normalizeDate(raw: unknown): string {
  if (!raw || typeof raw !== 'string') return '';
  const s = raw.trim();

  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);

  const now  = new Date();
  const year = now.getFullYear();

  const korMatch = s.match(/(\d{1,2})월\s*(\d{1,2})일/);
  if (korMatch) {
    const m = korMatch[1]!.padStart(2, '0');
    const d = korMatch[2]!.padStart(2, '0');
    return `${year}-${m}-${d}`;
  }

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

  if (s.includes('내일')) {
    const t = new Date(now); t.setDate(t.getDate() + 1);
    return t.toISOString().slice(0, 10);
  }
  if (s.includes('모레')) {
    const t = new Date(now); t.setDate(t.getDate() + 2);
    return t.toISOString().slice(0, 10);
  }

  return '';
}

// ── classifier extractedData → executor 입력 타입 정규화 ──────────

function normalizeActionItemInput(data: Record<string, unknown>): Record<string, unknown> {
  return {
    title:    data['title']    ?? data['task']    ?? data['item']    ?? '',
    assignee: data['assignee'] ?? data['person']  ?? data['담당자']  ?? '',
    due_date: normalizeDate(data['due_date'] ?? data['dueDate'] ?? data['deadline'] ?? data['마감일'] ?? ''),
    priority: data['priority'] ?? data['우선순위'] ?? 'medium',
  };
}

function normalizeKanbanStatusInput(data: Record<string, unknown>): Record<string, unknown> {
  return {
    item_title: data['item_title'] ?? data['item']  ?? data['task'] ?? data['작업'] ?? '',
    old_status: data['old_status'] ?? data['oldStatus'] ?? data['이전상태'] ?? '',
    new_status: data['new_status'] ?? data['newStatus'] ?? data['status']   ?? data['상태'] ?? '',
    assignee:   data['assignee']   ?? data['person']    ?? data['담당자']   ?? '',
  };
}

// ── DB 확보 + config 갱신 공통 헬퍼 ─────────────────────────────
//
// stale ID 감지: Redis/config에 ID가 있어도 실제 DB가 404면 초기화 후 재생성.
// 세션 내 이미 검증한 ID는 validatedDbIds에 캐시해 중복 API 호출 방지.

const validatedDbIds = new Set<string>();

async function verifyOrClearKanban(config: WorkspaceConfig): Promise<void> {
  const id = config.kanbanDbId;
  if (!id || validatedDbIds.has(id)) return;
  try {
    await getDatabase(id);
    validatedDbIds.add(id);

    // 스키마가 없으면 실제 DB에서 로드 (기존 칸반보드 사용 시 필수)
    if (!config.kanbanDbSchema) {
      const schema = await extractSchemaFromDb(id);
      if (schema) {
        config.kanbanDbSchema = schema;
        await patchConfig({ kanbanDbSchema: schema }).catch(() => {});
        console.log(`[executor] kanban schema loaded from DB: title="${schema.titleProp}", status="${schema.statusProp?.name}"(${schema.statusProp?.valueType})`);
      }
    }
  } catch (err) {
    if (String(err).includes('404') || String(err).includes('Could not find')) {
      console.warn(`[executor] kanbanDbId ${id} 404 → 초기화 후 재생성`);
      delete config.kanbanDbId;
      delete config.kanbanDataSourceId;
      delete config.kanbanDbSchema;
      await patchConfig({ kanbanDbId: '' }).catch(() => {});
    } else {
      throw err;
    }
  }
}

async function verifyOrClearActionItems(config: WorkspaceConfig): Promise<void> {
  const id = config.actionItemsDbId;
  if (!id || validatedDbIds.has(id)) return;
  try {
    await getDatabase(id);
    validatedDbIds.add(id);
  } catch (err) {
    if (String(err).includes('404') || String(err).includes('Could not find')) {
      console.warn(`[executor] actionItemsDbId ${id} 404 → 초기화 후 재생성`);
      delete config.actionItemsDbId;
      delete config.actionItemsDataSourceId;
      delete config.actionItemsDbSchema;
      await patchConfig({ actionItemsDbId: '' }).catch(() => {});
    } else {
      throw err;
    }
  }
}

async function ensureKanbanDb(config: WorkspaceConfig): Promise<{ dbId: string; dsId: string | undefined }> {
  // snapshot에서 kanban DB 자동 매핑 (config에 kanbanDbId 없을 때)
  if (!config.kanbanDbId && config.snapshot) {
    const kanbanDb = config.snapshot.databases.find((d) => d.role === 'kanban');
    if (kanbanDb) {
      config.kanbanDbId     = kanbanDb.databaseId;
      if (kanbanDb.dataSourceId) config.kanbanDataSourceId = kanbanDb.dataSourceId;
      config.kanbanDbSchema = kanbanDb.schema;
      validatedDbIds.add(kanbanDb.databaseId);
      await patchConfig({
        kanbanDbId:         kanbanDb.databaseId,
        ...(kanbanDb.dataSourceId ? { kanbanDataSourceId: kanbanDb.dataSourceId } : {}),
        kanbanDbSchema:     kanbanDb.schema,
      }).catch(() => {});
      console.log(`[executor] snapshot → kanban DB: "${kanbanDb.name}" (db=${kanbanDb.databaseId}, ds=${kanbanDb.dataSourceId ?? 'none'})`);
    }
  }

  await verifyOrClearKanban(config);
  if (config.kanbanDbId) {
    return { dbId: config.kanbanDbId, dsId: config.kanbanDataSourceId };
  }

  // DB가 없고 snapshot도 없을 때만 자동 생성
  console.log('[executor] 칸반 DB 없음 → 자동 생성');
  const setup = await getOrCreateKanbanDb(config.parentPageId);
  config.kanbanDbId         = setup.databaseId;
  config.kanbanDataSourceId = setup.dataSourceId;
  if (setup.schema) config.kanbanDbSchema = setup.schema;
  validatedDbIds.add(setup.databaseId);
  await patchConfig({
    kanbanDbId:         setup.databaseId,
    kanbanDataSourceId: setup.dataSourceId,
    ...(setup.schema ? { kanbanDbSchema: setup.schema } : {}),
  });
  return { dbId: setup.databaseId, dsId: setup.dataSourceId };
}

async function ensureActionItemsDb(config: WorkspaceConfig): Promise<{ dbId: string; dsId: string | undefined }> {
  // snapshot에서 action_items DB 자동 매핑
  if (!config.actionItemsDbId && config.snapshot) {
    const actionDb = config.snapshot.databases.find((d) => d.role === 'action_items');
    if (actionDb) {
      config.actionItemsDbId         = actionDb.databaseId;
      if (actionDb.dataSourceId) config.actionItemsDataSourceId = actionDb.dataSourceId;
      config.actionItemsDbSchema     = actionDb.schema;
      validatedDbIds.add(actionDb.databaseId);
      await patchConfig({
        actionItemsDbId:         actionDb.databaseId,
        ...(actionDb.dataSourceId ? { actionItemsDataSourceId: actionDb.dataSourceId } : {}),
        actionItemsDbSchema:     actionDb.schema,
      }).catch(() => {});
      console.log(`[executor] snapshot → action_items DB: "${actionDb.name}" (db=${actionDb.databaseId}, ds=${actionDb.dataSourceId ?? 'none'})`);
    }
  }

  await verifyOrClearActionItems(config);
  if (config.actionItemsDbId) {
    return { dbId: config.actionItemsDbId, dsId: config.actionItemsDataSourceId };
  }

  console.log('[executor] 액션아이템 DB 없음 → 자동 생성');
  const setup = await getOrCreateActionItemsDb(config.parentPageId);
  config.actionItemsDbId         = setup.databaseId;
  config.actionItemsDataSourceId = setup.dataSourceId;
  if (setup.schema) config.actionItemsDbSchema = setup.schema;
  validatedDbIds.add(setup.databaseId);
  await patchConfig({
    actionItemsDbId:         setup.databaseId,
    actionItemsDataSourceId: setup.dataSourceId,
    ...(setup.schema ? { actionItemsDbSchema: setup.schema } : {}),
  });
  return { dbId: setup.databaseId, dsId: setup.dataSourceId };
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
        const inp   = input as unknown as CreateMeetingNoteInput;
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

        if (config.meetingPageId) {
          await replacePageMarkdown(config.meetingPageId, md);
          const pageUrl = `https://www.notion.so/${config.meetingPageId.replace(/-/g, '')}`;
          console.log(`[executor] create_meeting_note: replaced existing page ${config.meetingPageId}`);
          return { type: 'create_meeting_note', status: 'ok', detail: inp.title, pageUrl };
        }

        const page = await createPageWithMarkdown(config.parentPageId, inp.title, md);
        return { type: 'create_meeting_note', status: 'ok', detail: inp.title, pageUrl: page.url };
      }

      case 'update_kanban_status': {
        const inp = normalizeKanbanStatusInput(input) as unknown as UpdateKanbanStatusInput;
        const { dbId, dsId } = await ensureKanbanDb(config);

        // 상태 옵션 결정
        const statusField = config.kanbanDbSchema?.statusProp ?? { name: '상태', valueType: 'select' as const, options: [] };
        const resolvedStatus = statusField.options?.length
          ? (matchOption(inp.new_status, statusField.options) ?? inp.new_status)
          : inp.new_status;
        const statusUpdate = statusField.valueType === 'status'
          ? { status: { name: resolvedStatus } }
          : { select: { name: resolvedStatus } };

        // 기존 항목 탐색: 1차 snapshot 퍼지 매칭, 2차 DB 쿼리
        const snapshotItems = config.snapshot?.databases.find((d) => d.role === 'kanban')?.items ?? [];
        const snapshotMatch = findMatchingItem(inp.item_title, snapshotItems);

        let existingPageId: string | null = snapshotMatch?.pageId ?? null;
        if (snapshotMatch) {
          console.log(`[executor] snapshot match: "${inp.item_title}" → "${snapshotMatch.title}" (${snapshotMatch.pageId})`);
        } else {
          // DB 직접 쿼리 (snapshot miss 폴백)
          const titlePropForQuery = config.kanbanDbSchema?.titleProp ?? '작업';
          try {
            const res = await queryDatabase(dbId, {
              property: titlePropForQuery,
              title:    { contains: inp.item_title },
            });
            existingPageId = res.results[0]?.id ?? null;
          } catch { /* 없음 → 새 항목 */ }
        }

        if (!existingPageId) {
          // 새 항목 생성
          const kanbanProps = buildKanbanProperties(inp.item_title, inp.new_status, config.kanbanDbSchema);
          const newPage     = await createDbRow(dbId, dsId, kanbanProps);
          if (config.parentPageId) {
            addSnapshotItem(config.parentPageId, 'kanban', { pageId: newPage.id, title: inp.item_title, status: resolvedStatus });
          }
          return {
            type: 'update_kanban_status',
            status: 'ok',
            detail: `"${inp.item_title}" 새 항목 생성 → ${resolvedStatus}`,
          };
        }

        // 기존 항목 상태만 업데이트
        await updateDatabaseItem(existingPageId, { [statusField.name]: statusUpdate });
        if (config.parentPageId) {
          updateSnapshotItemStatus(config.parentPageId, 'kanban', existingPageId, resolvedStatus);
        }
        console.log(`[executor] kanban updated: pageId=${existingPageId}, status=${resolvedStatus}`);
        return {
          type: 'update_kanban_status',
          status: 'ok',
          detail: `"${snapshotMatch?.title ?? inp.item_title}" ${inp.old_status} → ${resolvedStatus}`,
        };
      }

      case 'add_action_item': {
        const inp = normalizeActionItemInput(input) as unknown as AddActionItemInput;
        const { dbId, dsId } = await ensureActionItemsDb(config);

        const actionProps = buildActionItemProperties(
          inp.title, inp.assignee, inp.due_date, inp.priority, config.actionItemsDbSchema,
        );

        await createDbRow(dbId, dsId, actionProps);
        console.log(`[executor] using dataSourceId=${dsId ?? 'none (database_id used)'}`);
        return {
          type: 'add_action_item',
          status: 'ok',
          detail: `"${inp.title}" → ${inp.assignee} (${inp.due_date}, ${inp.priority})`,
        };
      }

      default:
        return { type: toolName, status: 'error', detail: `알 수 없는 tool: ${toolName}` };
    }
  });
}

// ── 큐 기반 비동기 실행 ───────────────────────────────────────────

export async function enqueueNotionAction(
  toolName: string,
  input: Record<string, unknown>,
  config: WorkspaceConfig,
  sessionId: string,
): Promise<void> {
  switch (toolName) {

    case 'add_action_item': {
      if (!config.actionItemsDbId) {
        console.log('[executor] actionItemsDbId 없음 → 액션 아이템 DB 자동 생성 시도');
        try {
          const setup = await ensureActionItemsDb(config);
          config.actionItemsDbId = setup.dbId;
          if (setup.dsId) config.actionItemsDataSourceId = setup.dsId;
        } catch (err) {
          console.warn('[executor] 액션 아이템 DB 생성 실패 → add_action_item skip:', String(err));
          return;
        }
      }
      const inp   = normalizeActionItemInput(input) as unknown as AddActionItemInput;
      const props = buildActionItemProperties(
        inp.title, inp.assignee, inp.due_date, inp.priority, config.actionItemsDbSchema,
      );
      console.log(`[executor] using dataSourceId=${config.actionItemsDataSourceId ?? config.actionItemsDbId}`);
      await enqueue({
        type:         'create-db-item',
        sessionId,
        dataSourceId: config.actionItemsDbId,   // worker가 database_id로 createDatabaseItem 호출
        properties:   props,
      });
      break;
    }

    case 'update_kanban_status': {
      // kanbanDbId 없으면 snapshot에서 먼저 채우기
      if (!config.kanbanDbId && config.snapshot) {
        const kanbanDb = config.snapshot.databases.find((d) => d.role === 'kanban');
        if (kanbanDb) {
          config.kanbanDbId     = kanbanDb.databaseId;
          if (kanbanDb.dataSourceId) config.kanbanDataSourceId = kanbanDb.dataSourceId;
          config.kanbanDbSchema = kanbanDb.schema;
        }
      }
      if (!config.kanbanDbId) {
        console.warn('[executor] enqueue update_kanban_status: kanbanDbId 미설정');
        return;
      }

      const inp         = normalizeKanbanStatusInput(input) as unknown as UpdateKanbanStatusInput;
      const statusField = config.kanbanDbSchema?.statusProp ?? { name: '상태', valueType: 'select' as const, options: [] };
      const statusName  = statusField.options?.length
        ? (matchOption(inp.new_status, statusField.options) ?? inp.new_status)
        : inp.new_status;
      const statusValue = statusField.valueType === 'status'
        ? { status: { name: statusName } }
        : { select: { name: statusName } };

      // 기존 항목 탐색: 1차 snapshot 퍼지 매칭, 2차 DB 쿼리
      const snapshotItems  = config.snapshot?.databases.find((d) => d.role === 'kanban')?.items ?? [];
      const snapshotMatch  = findMatchingItem(inp.item_title, snapshotItems);
      let existingId: string | null = snapshotMatch?.pageId ?? null;

      if (snapshotMatch) {
        console.log(`[executor] enqueue snapshot match: "${inp.item_title}" → "${snapshotMatch.title}"`);
      } else {
        // DB 직접 쿼리 폴백
        const titleProp = config.kanbanDbSchema?.titleProp ?? '작업';
        try {
          const res = await queryDatabase(config.kanbanDbId, {
            property: titleProp,
            title:    { contains: inp.item_title },
          });
          existingId = res.results[0]?.id ?? null;
        } catch { /* 없음 */ }
      }

      if (existingId) {
        await enqueue({
          type:       'update-db-item',
          sessionId,
          pageId:     existingId,
          properties: { [statusField.name]: statusValue },
        });
        if (config.parentPageId) {
          updateSnapshotItemStatus(config.parentPageId, 'kanban', existingId, statusName);
        }
      } else {
        await enqueue({
          type:         'create-db-item',
          sessionId,
          dataSourceId: config.kanbanDbId,
          properties:   buildKanbanProperties(inp.item_title, inp.new_status, config.kanbanDbSchema),
        });
      }
      console.log(`[executor] enqueue update_kanban_status: existing=${existingId ?? 'none'}, status=${statusName}`);
      break;
    }

    default:
      console.warn(`[executor] enqueue: unknown tool ${toolName}`);
  }
}
