import { notionFetch } from './client.js';

// 2026-03-11: archived → in_trash
export interface PageResponse {
  id: string;
  url: string;
  in_trash: boolean;
  [key: string]: unknown;
}

export interface DatabaseQueryResponse {
  results: PageResponse[];
  next_cursor: string | null;
  has_more: boolean;
}

export interface DatabaseFetchResponse {
  id: string;
  url: string;
  data_sources?: Array<{ id: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

export async function getDatabase(databaseId: string): Promise<DatabaseFetchResponse> {
  return notionFetch<DatabaseFetchResponse>(`/databases/${databaseId}`);
}

export async function queryDatabase(
  databaseId: string,
  filter?: Record<string, unknown>,
): Promise<DatabaseQueryResponse> {
  return notionFetch<DatabaseQueryResponse>(`/databases/${databaseId}/query`, {
    method: 'POST',
    body: JSON.stringify(filter ? { filter } : {}),
  });
}

/** 최신 API: data_source_id 기준으로 row 쿼리 */
export async function queryDataSource(
  dataSourceId: string,
  filter?: Record<string, unknown>,
): Promise<DatabaseQueryResponse> {
  return notionFetch<DatabaseQueryResponse>(`/data_sources/${dataSourceId}/query`, {
    method: 'POST',
    body: JSON.stringify(filter ? { filter } : {}),
  });
}

export async function createDatabaseItem(
  databaseId: string,
  properties: Record<string, unknown>,
): Promise<PageResponse> {
  return notionFetch<PageResponse>('/pages', {
    method: 'POST',
    body: JSON.stringify({
      parent: { type: 'database_id', database_id: databaseId },
      properties,
    }),
  });
}

/** 최신 API: data_source_id 기준으로 row 생성 */
export async function createDataSourceItem(
  dataSourceId: string,
  properties: Record<string, unknown>,
): Promise<PageResponse> {
  return notionFetch<PageResponse>('/pages', {
    method: 'POST',
    body: JSON.stringify({
      parent: { type: 'data_source_id', data_source_id: dataSourceId },
      properties,
    }),
  });
}

export async function updateDatabaseItem(
  pageId: string,
  properties: Record<string, unknown>,
): Promise<PageResponse> {
  return notionFetch<PageResponse>(`/pages/${pageId}`, {
    method: 'PATCH',
    body: JSON.stringify({ properties }),
  });
}

/**
 * DB 레코드를 휴지통으로 이동
 * 2026-03-11: { archived: true } → { in_trash: true }
 */
export async function moveDatabaseItemToTrash(pageId: string): Promise<PageResponse> {
  return notionFetch<PageResponse>(`/pages/${pageId}`, {
    method: 'PATCH',
    body: JSON.stringify({ in_trash: true }),
  });
}
