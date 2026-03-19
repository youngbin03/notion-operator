import { notionFetch } from './client.js';
import { FOOTER_SENTINEL } from '../../constants.js';

// 2026-03-11: archived → in_trash
export interface PageResponse {
  id: string;
  url: string;
  in_trash: boolean;
  [key: string]: unknown;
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
 * DB 항목으로 회의록 페이지 생성 (Notion Markdown API)
 * 기존 회의록 DB에 항목으로 추가하여 DB 쿼리 가능하게 함
 */
export async function createMeetingDbPage(
  databaseId: string,
  title:      string,
  titleProp:  string,
  dateProp:   string | null,
  markdown:   string,
): Promise<PageResponse> {
  const properties: Record<string, unknown> = {
    [titleProp]: {
      title: [{ type: 'text', text: { content: title } }],
    },
  };

  if (dateProp) {
    properties[dateProp] = {
      date: { start: new Date().toISOString().split('T')[0] },
    };
  }

  return notionFetch<PageResponse>('/pages', {
    method: 'POST',
    body: JSON.stringify({
      parent: { type: 'database_id', database_id: databaseId },
      properties,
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
 * 페이지 콘텐츠 전체 교체 (Notion Markdown API, 2026-03-11+)
 * PATCH /v1/pages/:pageId/markdown  { type: "replace_content", replace_content: { content } }
 * — # ## - [ ] **bold** 등 마크다운 문법이 올바르게 렌더링됨.
 */
export async function replacePageMarkdown(
  pageId: string,
  markdown: string,
): Promise<void> {
  await notionFetch(`/pages/${pageId}/markdown`, {
    method: 'PATCH',
    body: JSON.stringify({
      type: 'replace_content',
      replace_content: { new_str: markdown },
    }),
  });
}

/**
 * 페이지의 sentinel 위에 마크다운 섹션을 삽입 (기존 내용 보존).
 * Notion Markdown API의 update_content + content_updates 배열 형식 사용.
 */
export async function appendPageMarkdown(
  pageId:   string,
  content:  string,
  sentinel: string = FOOTER_SENTINEL,
): Promise<void> {
  await notionFetch(`/pages/${pageId}/markdown`, {
    method: 'PATCH',
    body: JSON.stringify({
      type: 'update_content',
      update_content: {
        content_updates: [{
          old_str: sentinel,
          new_str: `${content}\n\n${sentinel}`,
        }],
      },
    }),
  });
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
 * 페이지 정보 조회 (존재 여부 + in_trash 확인용)
 * 404 또는 기타 오류 시 null 반환
 */
export async function getPage(pageId: string): Promise<PageResponse | null> {
  try {
    return await notionFetch<PageResponse>(`/pages/${pageId}`, { method: 'GET' });
  } catch {
    return null;
  }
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
