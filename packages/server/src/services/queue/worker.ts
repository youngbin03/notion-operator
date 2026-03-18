import { Worker } from 'bullmq';
import { redisConnection, notifySession, type NotionJobData } from './notionQueue.js';
import { appendBlocks } from '../notion/pages.js';
import { createDatabaseItem, createDataSourceItem, updateDatabaseItem } from '../notion/databases.js';
import { notionFetch } from '../notion/client.js';
import { createView, updateView } from '../notion/mcp-client.js';

// ── 마크다운 → Notion 블록 변환 ──────────────────────────────────
//
// 간단한 변환: 줄 단위로 paragraph 블록 생성.
// heading(##), bullet(-) 등을 감지해 변환.

function markdownToBlocks(markdown: string): Record<string, unknown>[] {
  const lines = markdown.split('\n');
  const blocks: Record<string, unknown>[] = [];

  for (const raw of lines) {
    const line = raw.trimEnd();

    if (!line.trim()) continue;

    if (line.startsWith('## ')) {
      blocks.push({
        object: 'block', type: 'heading_2',
        heading_2: { rich_text: [{ type: 'text', text: { content: line.slice(3) } }] },
      });
    } else if (line.startsWith('### ')) {
      blocks.push({
        object: 'block', type: 'heading_3',
        heading_3: { rich_text: [{ type: 'text', text: { content: line.slice(4) } }] },
      });
    } else if (line.startsWith('- ') || line.startsWith('* ')) {
      blocks.push({
        object: 'block', type: 'bulleted_list_item',
        bulleted_list_item: { rich_text: [{ type: 'text', text: { content: line.slice(2) } }] },
      });
    } else {
      blocks.push({
        object: 'block', type: 'paragraph',
        paragraph: { rich_text: [{ type: 'text', text: { content: line } }] },
      });
    }
  }

  return blocks;
}

// ── Worker 시작 ───────────────────────────────────────────────────

export function startNotionWorker(): void {
  const worker = new Worker<NotionJobData, unknown>(
    'notion-updates',
    async (job) => {
      const data = job.data;

      switch (data.type) {

        case 'create-page': {
          // 이 케이스는 현재 deepgram-proxy에서 직접 처리.
          // 필요 시 여기서 큐 처리 가능 (reserved for future use).
          return { skipped: true };
        }

        case 'update-page': {
          const { pageId, markdown, section } = data;

          // in_trash 체크 (삭제된 페이지에 쓰면 "Can't edit block that is archived" 에러)
          try {
            const page = await notionFetch<{ in_trash?: boolean }>(`/pages/${pageId}`);
            if (page.in_trash) {
              console.warn(`[worker] update-page skipped: page ${pageId} is in_trash`);
              return { skipped: true, reason: 'in_trash' };
            }
          } catch (err) {
            console.warn(`[worker] update-page: failed to check page status for ${pageId}:`, err);
            return { skipped: true, reason: 'page_check_failed' };
          }

          const time = new Date().toLocaleTimeString('ko-KR', {
            hour: '2-digit', minute: '2-digit',
          });

          // 구분선 + 시간 레이블 + 내용 블록
          await appendBlocks(pageId, [
            { object: 'block', type: 'divider', divider: {} },
            {
              object: 'block', type: 'heading_3',
              heading_3: {
                rich_text: [{ type: 'text', text: { content: `${section}  ${time}` } }],
                color: 'gray',
              },
            },
            ...markdownToBlocks(markdown),
          ]);

          return { pageId, section };
        }

        case 'create-db-item': {
          const { dataSourceId, properties } = data;
          let page;
          try {
            // database_id 우선 (원본 ID를 그대로 사용 — data_source_id 변환 없음)
            page = await createDatabaseItem(dataSourceId, properties);
          } catch (err) {
            const s = String(err);
            // property 이름 오류면 폴백해도 해결 안 됨 → 그대로 throw
            if (s.includes('is not a property that exists')) throw err;
            console.warn(`[worker] createDatabaseItem 실패, data_source_id 폴백: ${s}`);
            page = await createDataSourceItem(dataSourceId, properties);
          }
          return { pageId: page.id };
        }

        case 'update-db-item': {
          const { pageId, properties } = data;
          await updateDatabaseItem(pageId, properties);
          return { pageId };
        }

        // ── MCP 기반 뷰 작업 ─────────────────────────────────────
        // MCP 연결 실패 시 null 반환 → 정상 완료 처리 (non-critical)

        case 'create-view': {
          const { databaseId, layout, group_by, calendar_by, name } = data;
          const result = await createView(databaseId, {
            layout,
            ...(group_by    ? { group_by }    : {}),
            ...(calendar_by ? { calendar_by } : {}),
            ...(name        ? { name }        : {}),
          });
          if (!result) {
            console.warn(`[worker] create-view skipped: MCP unavailable (db=${databaseId})`);
          }
          return { databaseId, viewCreated: !!result };
        }

        case 'update-view': {
          const { viewId, name, group_by, calendar_by, display_properties } = data;
          const result = await updateView(viewId, {
            ...(name               ? { name }               : {}),
            ...(group_by           ? { group_by }           : {}),
            ...(calendar_by        ? { calendar_by }        : {}),
            ...(display_properties ? { display_properties } : {}),
          });
          if (!result) {
            console.warn(`[worker] update-view skipped: MCP unavailable (viewId=${viewId})`);
          }
          return { viewId, updated: !!result };
        }
      }
    },
    {
      connection:  redisConnection as any,  // eslint-disable-line @typescript-eslint/no-explicit-any -- ioredis version mismatch
      concurrency: 2,
      limiter:     { max: 3, duration: 1000 },  // Notion API: 3 req/s
    },
  );

  // ── 완료 이벤트 → 클라이언트 알림 ─────────────────────────────
  worker.on('completed', (job) => {
    const { sessionId, type } = job.data;
    const labelMap: Record<string, string> = {
      'update-page':    '회의록 업데이트됨',
      'create-db-item': 'DB 항목 추가됨',
      'update-db-item': 'DB 항목 수정됨',
      'create-view':    '뷰 생성됨',
      'update-view':    '뷰 업데이트됨',
    };
    notifySession(sessionId, {
      type:   'notion_update',
      status: 'ok',
      action: type,
      detail: labelMap[type] ?? `${type} 완료`,
    });
    console.log(`[worker] completed: ${type} (session=${sessionId})`);
  });

  // ── 실패 이벤트 → 클라이언트 알림 ─────────────────────────────
  worker.on('failed', (job, err) => {
    if (!job) return;
    const { sessionId, type } = job.data;
    notifySession(sessionId, {
      type:   'notion_update',
      status: 'error',
      action: type,
      detail: `${type} 실패: ${err.message.slice(0, 100)}`,
    });
    console.error(`[worker] failed: ${type} (session=${sessionId}):`, err.message);
  });

  console.log('[worker] Notion queue worker started (concurrency=2, rateLimit=3/s)');
}
