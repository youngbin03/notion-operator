import { notionFetch } from './client.js';

// 2026-03-11: archived → in_trash
export interface PageResponse {
  id: string;
  url: string;
  in_trash: boolean;
  [key: string]: unknown;
}

interface BlockChildrenResponse {
  results: Array<{ id: string; [key: string]: unknown }>;
  next_cursor: string | null;
  has_more: boolean;
}

/**
 * 마크다운으로 새 페이지 생성 (Notion Markdown API, 2025-09-03+)
 * 줄바꿈은 실제 \n 문자로 인코딩됨 (JSON.stringify가 처리)
 */
export async function createPageWithMarkdown(
  parentPageId: string,
  title: string,
  markdown: string,
): Promise<PageResponse> {
  return notionFetch<PageResponse>('/pages', {
    method: 'POST',
    body: JSON.stringify({
      parent: { type: 'page_id', page_id: parentPageId },
      properties: {
        title: {
          title: [{ type: 'text', text: { content: title } }],
        },
      },
      markdown,
    }),
  });
}

/**
 * 블록 자식 추가 (끝에 append)
 * 2026-03-11: after 파라미터 → position 객체 사용
 */
export async function appendBlocks(
  blockId: string,
  children: Record<string, unknown>[],
  position: { type: 'end' } | { type: 'start' } | { type: 'after'; block_id: string } = { type: 'end' },
): Promise<{ results: Record<string, unknown>[] }> {
  return notionFetch<{ results: Record<string, unknown>[] }>(`/blocks/${blockId}/children`, {
    method: 'PATCH',
    body: JSON.stringify({ children, position }),
  });
}

/**
 * 페이지의 모든 블록 ID 조회
 */
async function getAllBlockIds(pageId: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;

  do {
    const path: string = cursor
      ? `/blocks/${pageId}/children?start_cursor=${cursor}`
      : `/blocks/${pageId}/children`;
    const res: BlockChildrenResponse = await notionFetch<BlockChildrenResponse>(path, { method: 'GET' });
    ids.push(...res.results.map((b: { id: string }) => b.id));
    cursor = res.has_more ? res.next_cursor : null;
  } while (cursor);

  return ids;
}

/**
 * 페이지 콘텐츠 전체 교체
 * NOTE: Notion Markdown API는 PUT/PATCH 미지원.
 *       기존 블록을 모두 삭제 후 paragraph 블록으로 재삽입합니다.
 */
export async function replacePageMarkdown(
  pageId: string,
  markdown: string,
): Promise<void> {
  const blockIds = await getAllBlockIds(pageId);
  // 병렬 삭제 (rate limit 고려해 순차 처리)
  for (const id of blockIds) {
    await notionFetch(`/blocks/${id}`, { method: 'DELETE' });
  }
  await appendBlocks(pageId, [
    {
      type: 'paragraph',
      paragraph: {
        rich_text: [{ type: 'text', text: { content: markdown } }],
      },
    },
  ]);
}

/**
 * 페이지에 검색 텍스트 이후로 새 섹션을 추가 (append)
 * NOTE: Notion Blocks API는 in-place 치환 미지원.
 *       search 텍스트는 검증용으로 사용하고, newContent를 끝에 append합니다.
 *       baseMarkdown에 search 문자열이 없으면 에러를 던집니다.
 */
export async function updatePageMarkdown(
  pageId: string,
  baseMarkdown: string,
  search: string,
  newContent: string,
): Promise<{ results: Record<string, unknown>[] }> {
  if (!baseMarkdown.includes(search)) {
    throw new Error(`[notion] updatePageMarkdown: "${search}" not found in baseMarkdown`);
  }
  // 검색 문자열 이후 내용을 paragraph 블록으로 append
  return appendBlocks(pageId, [
    {
      type: 'paragraph',
      paragraph: {
        rich_text: [{ type: 'text', text: { content: newContent } }],
      },
    },
  ]);
}

/**
 * 페이지를 휴지통으로 이동
 * 2026-03-11: { archived: true } → { in_trash: true }
 */
export async function movePageToTrash(pageId: string): Promise<PageResponse> {
  return notionFetch<PageResponse>(`/pages/${pageId}`, {
    method: 'PATCH',
    body: JSON.stringify({ in_trash: true }),
  });
}

/**
 * 전사 내용을 heading_2 + paragraph 블록들로 추가
 * NOTE: meeting_notes는 Notion AI 전용 읽기 전용 블록 — API로 생성 불가.
 *       전사 텍스트는 줄별로 paragraph 블록으로 저장합니다.
 */
export async function appendTranscript(
  pageId: string,
  transcript: string,
): Promise<{ results: Record<string, unknown>[] }> {
  const paragraphs = transcript
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => ({
      object: 'block',
      type: 'paragraph',
      paragraph: {
        rich_text: [{ type: 'text', text: { content: line } }],
      },
    }));

  return appendBlocks(pageId, [
    {
      object: 'block',
      type: 'heading_2',
      heading_2: {
        rich_text: [{ type: 'text', text: { content: '전사 내용' } }],
      },
    },
    ...paragraphs,
  ]);
}
