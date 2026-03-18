import { notionFetch } from './client.js';
import { getDatabase, getDataSource } from './databases.js';
import type { DbSchema } from '@notion-ai/shared';

export interface DbSetup {
  databaseId: string;
  dataSourceId: string;
  schema?: DbSchema;
}

interface DatabaseCreateResponse {
  id: string;
  url: string;
  data_sources?: Array<{ id: string }>;
}

// ── 속성 타입 정의 ───────────────────────────────────────────────

interface RawProp {
  id: string;
  name: string;
  type: string;
  select?: { options: Array<{ name: string; color?: string }> };
  status?: { options: Array<{ name: string; color?: string }> };
}

// ── 이름 기반 역할 추론 헬퍼 ────────────────────────────────────

function normName(name: string): string {
  return name.toLowerCase().replace(/[\s_-]/g, '');
}

function looksLikeStatus(name: string): boolean {
  const n = normName(name);
  return n.includes('상태') || n.includes('status') || n.includes('진행') || n === 'state';
}

function looksLikePriority(name: string): boolean {
  const n = normName(name);
  return n.includes('우선순위') || n.includes('priority') || n.includes('중요도') || n === 'importance';
}

function looksLikeAssignee(name: string): boolean {
  const n = normName(name);
  return n.includes('담당자') || n.includes('assignee') || n.includes('담당') || n.includes('person') || n === 'owner';
}

// ── DB / data_source에서 스키마 추출 ─────────────────────────────
//
// 2패스 알고리즘:
//   1패스 — Notion 고유 status 타입을 statusProp에 우선 배정
//           title, date, rich_text/people 배정
//   2패스 — select 타입: 이름 휴리스틱으로 statusProp vs priorityProp 결정

export async function extractSchemaFromDb(databaseId: string): Promise<DbSchema | undefined> {
  try {
    const db = await getDatabase(databaseId);
    const props = db['properties'] as Record<string, RawProp> | undefined;
    if (!props) return undefined;

    return buildSchema(props, databaseId);
  } catch (err) {
    console.warn(`[setup] extractSchemaFromDb(database) failed for ${databaseId}:`, err);
    return undefined;
  }
}

/**
 * data_source_id로 스키마를 조회한다.
 * GET /data_sources/{id}가 없거나 properties를 반환하지 않으면 database 조회로 폴백한다.
 */
export async function extractSchemaFromDataSource(
  dataSourceId: string,
  databaseId: string,
): Promise<DbSchema | undefined> {
  try {
    const ds = await getDataSource(dataSourceId);
    const dsProps = ds?.['properties'] as Record<string, RawProp> | undefined;
    if (dsProps && Object.keys(dsProps).length > 0) {
      console.log(`[setup] schema from data_source=${dataSourceId}`);
      return buildSchema(dsProps, dataSourceId);
    }
  } catch { /* fallthrough */ }

  // 폴백: GET /databases/{id}
  console.log(`[setup] schema fallback to database=${databaseId}`);
  return extractSchemaFromDb(databaseId);
}

function buildSchema(props: Record<string, RawProp>, sourceId: string): DbSchema {
  const schema: DbSchema = { titleProp: '이름' };
  const entries = Object.entries(props);

  // ── 1패스: title / status(Notion 고유 타입) / date / rich_text / people ──
  for (const [name, prop] of entries) {
    if (prop.type === 'title') {
      schema.titleProp   = name;
      schema.titlePropId = prop.id;
    } else if (prop.type === 'status') {
      // Notion의 status 타입은 항상 statusProp (select보다 우선)
      const options = (prop.status?.options ?? []).map((o) => o.name);
      schema.statusProp = { id: prop.id, name, valueType: 'status', options };
    } else if (prop.type === 'date' && !schema.dateProp) {
      schema.dateProp   = name;
      schema.datePropId = prop.id;
    } else if (prop.type === 'rich_text' && !schema.assigneeProp && looksLikeAssignee(name)) {
      schema.assigneeProp = { id: prop.id, name, valueType: 'rich_text' };
    } else if (prop.type === 'people' && (!schema.assigneeProp || schema.assigneeProp.valueType === 'rich_text')) {
      // people 타입은 rich_text보다 우선
      schema.assigneeProp = { id: prop.id, name, valueType: 'people' };
    }
  }

  // 1패스에서 이름 기반으로 못 찾았으면 첫 번째 rich_text를 폴백으로 사용
  if (!schema.assigneeProp) {
    for (const [name, prop] of entries) {
      if (prop.type === 'rich_text') {
        schema.assigneeProp = { id: prop.id, name, valueType: 'rich_text' };
        break;
      }
    }
  }

  // ── 2패스: select 타입 — 이름 휴리스틱으로 역할 결정 ────────────
  // 라운드 1: 이름이 명확히 status/priority인 것만 우선 배정
  for (const [name, prop] of entries) {
    if (prop.type !== 'select') continue;
    const options = (prop.select?.options ?? []).map((o) => o.name);

    if (!schema.statusProp && looksLikeStatus(name)) {
      schema.statusProp = { id: prop.id, name, valueType: 'select', options };
    } else if (!schema.priorityProp && looksLikePriority(name)) {
      schema.priorityProp    = name;
      schema.priorityPropId  = prop.id;
      schema.priorityOptions = options;
    }
  }

  // 라운드 2: 아직 배정 안 된 select를 남은 역할에 채움
  for (const [name, prop] of entries) {
    if (prop.type !== 'select') continue;
    // 이미 배정된 속성은 건너뜀
    if (schema.statusProp?.name === name)  continue;
    if (schema.priorityProp === name)      continue;
    const options = (prop.select?.options ?? []).map((o) => o.name);

    if (!schema.statusProp) {
      schema.statusProp = { id: prop.id, name, valueType: 'select', options };
    } else if (!schema.priorityProp) {
      schema.priorityProp    = name;
      schema.priorityPropId  = prop.id;
      schema.priorityOptions = options;
    }
  }

  console.log(`[setup] schema built from ${sourceId}: title="${schema.titleProp}", status="${schema.statusProp?.name ?? '-'}"(${schema.statusProp?.valueType ?? '-'}), priority="${schema.priorityProp ?? '-'}", assignee="${schema.assigneeProp?.name ?? '-'}", date="${schema.dateProp ?? '-'}"`);
  return schema;
}

// ── 캐시 / 락 ─────────────────────────────────────────────────────

// 세션 내 자동 생성된 DB 캐시 (parentPageId → { kanban?, actionItems? })
const dbCache = new Map<string, { kanban?: DbSetup; actionItems?: DbSetup }>();
// 동시 생성 방지 single-flight 락
const pendingCreation = new Map<string, Promise<DbSetup>>();
// 실패 기록 (lockKey → 실패 시각) — FAILURE_CACHE_TTL_MS 동안 재시도 차단
const failedCreation  = new Map<string, number>();
const FAILURE_CACHE_TTL_MS = 5 * 60 * 1000; // 5분

function getCache(parentPageId: string) {
  if (!dbCache.has(parentPageId)) dbCache.set(parentPageId, {});
  return dbCache.get(parentPageId)!;
}

// ── DB 생성 공통 함수 ─────────────────────────────────────────────
//
// Notion API 2026-03-11: initial_data_source.properties에 컬럼 정의
// 생성 직후 data_source 스키마를 재조회해서 DbSetup에 포함한다.

async function createDatabase(
  parentPageId: string,
  title: string,
  properties: Record<string, unknown>,
): Promise<DbSetup> {
  const res = await notionFetch<DatabaseCreateResponse>('/databases', {
    method: 'POST',
    body: JSON.stringify({
      parent: { type: 'page_id', page_id: parentPageId },
      title: [{ type: 'text', text: { content: title } }],
      initial_data_source: { properties },
    }),
  });

  const dataSourceId = res.data_sources?.[0]?.id;
  if (!dataSourceId) {
    throw new Error(`[setup] DB 생성 후 data_sources가 없음 (databaseId=${res.id})`);
  }

  // 생성 직후 data_source 스키마를 재조회 (폴백: database 스키마)
  const schema = await extractSchemaFromDataSource(dataSourceId, res.id);
  console.log(`[setup] schema reloaded from data source (databaseId=${res.id}, dataSourceId=${dataSourceId})`);

  return { databaseId: res.id, dataSourceId, ...(schema ? { schema } : {}) };
}

// ── 칸반 DB ───────────────────────────────────────────────────────

export async function getOrCreateKanbanDb(parentPageId: string): Promise<DbSetup> {
  const cache = getCache(parentPageId);
  if (cache.kanban) return cache.kanban;

  const lockKey = `kanban:${parentPageId}`;
  if (pendingCreation.has(lockKey)) return pendingCreation.get(lockKey)!;

  // 최근 실패가 있으면 TTL 내에 재시도 차단
  const failedAt = failedCreation.get(lockKey);
  if (failedAt && Date.now() - failedAt < FAILURE_CACHE_TTL_MS) {
    throw new Error(`[setup] 칸반 DB 생성 이전 실패 → ${Math.ceil((FAILURE_CACHE_TTL_MS - (Date.now() - failedAt)) / 1000)}초 후 재시도 가능`);
  }

  console.log('[setup] 칸반 DB 자동 생성 중...');
  const promise = createDatabase(parentPageId, '칸반보드', {
    작업: { title: {} },
    상태: {
      select: {
        options: [
          { name: '백로그', color: 'gray' },
          { name: '진행 중', color: 'blue' },
          { name: '완료',   color: 'green' },
          { name: '보류',   color: 'red' },
        ],
      },
    },
    담당자: { rich_text: {} },
    스프린트: { rich_text: {} },
  }).then((setup) => {
    cache.kanban = setup;
    failedCreation.delete(lockKey);
    console.log(`[setup] 칸반 DB 생성됨: databaseId=${setup.databaseId}, dataSourceId=${setup.dataSourceId}`);
    console.log(`[workspace] config updated with kanban databaseId/dataSourceId/schema`);
    return setup;
  }).catch((err: unknown) => {
    failedCreation.set(lockKey, Date.now());
    throw err;
  }).finally(() => pendingCreation.delete(lockKey));

  pendingCreation.set(lockKey, promise);
  return promise;
}

// ── 액션 아이템 DB ───────────────────────────────────────────────

export async function getOrCreateActionItemsDb(parentPageId: string): Promise<DbSetup> {
  const cache = getCache(parentPageId);
  if (cache.actionItems) return cache.actionItems;

  const lockKey = `actionItems:${parentPageId}`;
  if (pendingCreation.has(lockKey)) return pendingCreation.get(lockKey)!;

  // 최근 실패가 있으면 TTL 내에 재시도 차단
  const failedAt = failedCreation.get(lockKey);
  if (failedAt && Date.now() - failedAt < FAILURE_CACHE_TTL_MS) {
    throw new Error(`[setup] 액션 아이템 DB 생성 이전 실패 → ${Math.ceil((FAILURE_CACHE_TTL_MS - (Date.now() - failedAt)) / 1000)}초 후 재시도 가능`);
  }

  console.log('[setup] 액션 아이템 DB 자동 생성 중...');
  const promise = createDatabase(parentPageId, '액션 아이템', {
    작업: { title: {} },
    담당자: { rich_text: {} },
    마감일: { date: {} },
    우선순위: {
      select: {
        options: [
          { name: '높음', color: 'red' },
          { name: '중간', color: 'yellow' },
          { name: '낮음', color: 'gray' },
        ],
      },
    },
    상태: {
      status: {
        options: [
          { name: '시작 전', color: 'default' },
          { name: '진행 중', color: 'blue' },
          { name: '완료',    color: 'green' },
        ],
      },
    },
  }).then((setup) => {
    cache.actionItems = setup;
    failedCreation.delete(lockKey);
    console.log(`[setup] 액션 아이템 DB 생성됨: databaseId=${setup.databaseId}, dataSourceId=${setup.dataSourceId}`);
    console.log(`[workspace] config updated with actionItems databaseId/dataSourceId/schema`);
    return setup;
  }).catch((err: unknown) => {
    failedCreation.set(lockKey, Date.now());
    throw err;
  }).finally(() => pendingCreation.delete(lockKey));

  pendingCreation.set(lockKey, promise);
  return promise;
}
