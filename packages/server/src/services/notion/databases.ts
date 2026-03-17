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

export async function queryDatabase(
  databaseId: string,
  filter?: Record<string, unknown>,
): Promise<DatabaseQueryResponse> {
  return notionFetch<DatabaseQueryResponse>(`/databases/${databaseId}/query`, {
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
