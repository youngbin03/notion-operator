import { notionFetch } from './client.js';
import { getDatabase } from './databases.js';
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

// ── DB 응답에서 실제 스키마 추출 ─────────────────────────────────

async function extractSchemaFromDb(databaseId: string): Promise<DbSchema | undefined> {
  try {
    const db = await getDatabase(databaseId);
    const props = db['properties'] as Record<string, { id: string; name: string; type: string; select?: { options: Array<{ name: string }> }; status?: { options: Array<{ name: string }> } }> | undefined;
    if (!props) return undefined;

    const schema: DbSchema = { titleProp: '이름' };

    for (const [name, prop] of Object.entries(props)) {
      if (prop.type === 'title') {
        schema.titleProp = name;
      } else if ((prop.type === 'status' || prop.type === 'select') && !schema.statusProp) {
        const options = prop.type === 'status'
          ? (prop.status?.options ?? []).map((o) => o.name)
          : (prop.select?.options ?? []).map((o) => o.name);
        schema.statusProp = { name, valueType: prop.type as 'status' | 'select', options };
      } else if (prop.type === 'date' && !schema.dateProp) {
        schema.dateProp = name;
      } else if (prop.type === 'rich_text' && !schema.assigneeProp) {
        schema.assigneeProp = { name, valueType: 'rich_text' };
      } else if (prop.type === 'people' && !schema.assigneeProp) {
        schema.assigneeProp = { name, valueType: 'people' };
      } else if (prop.type === 'select' && !schema.priorityProp) {
        // 이미 statusProp으로 잡힌 경우 제외하고 두 번째 select는 priorityProp
        if (schema.statusProp?.name !== name) {
          schema.priorityProp = name;
        }
      }
    }

    return schema;
  } catch (err) {
    console.warn(`[setup] extractSchemaFromDb failed for ${databaseId}:`, err);
    return undefined;
  }
}

// 세션 내 자동 생성된 DB 캐시 (parentPageId → { kanban?, actionItems? })
const dbCache = new Map<string, { kanban?: DbSetup; actionItems?: DbSetup }>();
// 동시 생성 방지 락 (key → 진행 중인 Promise)
const pendingCreation = new Map<string, Promise<DbSetup>>();

function getCache(parentPageId: string) {
  if (!dbCache.has(parentPageId)) dbCache.set(parentPageId, {});
  return dbCache.get(parentPageId)!;
}

/**
 * Notion API 2026-03-11: 컬럼 스키마는 initial_data_source.properties 아래에 정의
 */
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

  const schema = await extractSchemaFromDb(res.id);
  return { databaseId: res.id, dataSourceId, ...(schema ? { schema } : {}) };
}

export async function getOrCreateKanbanDb(parentPageId: string): Promise<DbSetup> {
  const cache = getCache(parentPageId);
  if (cache.kanban) return cache.kanban;

  const lockKey = `kanban:${parentPageId}`;
  if (pendingCreation.has(lockKey)) return pendingCreation.get(lockKey)!;

  console.log('[setup] 칸반 DB 자동 생성 중...');
  const promise = createDatabase(parentPageId, '칸반보드', {
    작업: { title: {} },
    상태: {
      select: {
        options: [
          { name: '백로그', color: 'gray' },
          { name: '진행중', color: 'blue' },
          { name: '완료', color: 'green' },
          { name: '보류', color: 'red' },
        ],
      },
    },
    담당자: { rich_text: {} },
    스프린트: { rich_text: {} },
  }).then((setup) => {
    cache.kanban = setup;
    console.log(`[setup] 칸반 DB 생성됨: databaseId=${setup.databaseId}, dataSourceId=${setup.dataSourceId}`);
    return setup;
  }).finally(() => pendingCreation.delete(lockKey));

  pendingCreation.set(lockKey, promise);
  return promise;
}

export async function getOrCreateActionItemsDb(parentPageId: string): Promise<DbSetup> {
  const cache = getCache(parentPageId);
  if (cache.actionItems) return cache.actionItems;

  const lockKey = `actionItems:${parentPageId}`;
  if (pendingCreation.has(lockKey)) return pendingCreation.get(lockKey)!;

  console.log('[setup] 액션 아이템 DB 자동 생성 중...');
  const promise = createDatabase(parentPageId, '액션 아이템', {
    작업: { title: {} },
    담당자: { rich_text: {} },
    마감일: { date: {} },
    우선순위: {
      select: {
        options: [
          { name: 'high', color: 'red' },
          { name: 'medium', color: 'yellow' },
          { name: 'low', color: 'gray' },
        ],
      },
    },
    상태: {
      status: {
        options: [
          { name: 'Not started', color: 'default' },
          { name: 'In progress', color: 'blue' },
          { name: 'Done', color: 'green' },
        ],
      },
    },
  }).then((setup) => {
    cache.actionItems = setup;
    console.log(`[setup] 액션 아이템 DB 생성됨: databaseId=${setup.databaseId}, dataSourceId=${setup.dataSourceId}`);
    return setup;
  }).finally(() => pendingCreation.delete(lockKey));

  pendingCreation.set(lockKey, promise);
  return promise;
}
