import { notionFetch } from './client.js';

export interface DbSetup {
  databaseId: string;
  dataSourceId: string;
}

interface DatabaseCreateResponse {
  id: string;
  url: string;
  data_sources?: Array<{ id: string }>;
}

// 세션 내 자동 생성된 DB 캐시 (parentPageId → { kanban?, actionItems? })
const dbCache = new Map<string, { kanban?: DbSetup; actionItems?: DbSetup }>();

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

  return { databaseId: res.id, dataSourceId };
}

export async function getOrCreateKanbanDb(parentPageId: string): Promise<DbSetup> {
  const cache = getCache(parentPageId);
  if (cache.kanban) return cache.kanban;

  console.log('[setup] 칸반 DB 자동 생성 중...');
  const setup = await createDatabase(parentPageId, '칸반보드', {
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
  });

  cache.kanban = setup;
  console.log(`[setup] 칸반 DB 생성됨: databaseId=${setup.databaseId}, dataSourceId=${setup.dataSourceId}`);
  return setup;
}

export async function getOrCreateActionItemsDb(parentPageId: string): Promise<DbSetup> {
  const cache = getCache(parentPageId);
  if (cache.actionItems) return cache.actionItems;

  console.log('[setup] 액션 아이템 DB 자동 생성 중...');
  const setup = await createDatabase(parentPageId, '액션 아이템', {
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
  });

  cache.actionItems = setup;
  console.log(`[setup] 액션 아이템 DB 생성됨: databaseId=${setup.databaseId}, dataSourceId=${setup.dataSourceId}`);
  return setup;
}
