import { Worker } from 'bullmq';
import { redisConnection, notifySession, sessionHasKnowledge, type NotionJobData } from './notionQueue.js';
import { createDatabaseItem, createDataSourceItem, updateDatabaseItem } from '../notion/databases.js';
import { notionFetch } from '../notion/client.js';
import { createView, updateView } from '../notion/mcp-client.js';

// ── select → status 속성 자동 변환 ───────────────────────────────
// Notion "expected to be status" 오류 발생 시 { select: { name } } → { status: { name } } 변환

function fixSelectToStatus(
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const fixed: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(properties)) {
    const v = val as Record<string, unknown>;
    if (v && typeof v === 'object' && 'select' in v) {
      fixed[key] = { status: v['select'] };
    } else {
      fixed[key] = val;
    }
  }
  return fixed;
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

          const sentinel = '<!-- meeting-end-marker -->';
          const sectionContent = `### ${time}\n\n${markdown}`;

          // sentinel 앞에 삽입 (기존 내용 보존)
          try {
            await notionFetch(`/pages/${pageId}/markdown`, {
              method: 'PATCH',
              body: JSON.stringify({
                type: 'update_content',
                update_content: {
                  old_str: sentinel,
                  new_str: `${sectionContent}\n\n${sentinel}`,
                },
              }),
            });
          } catch {
            // sentinel 없으면 끝에 append
            await notionFetch(`/pages/${pageId}/markdown`, {
              method: 'PATCH',
              body: JSON.stringify({
                type: 'insert_content',
                insert_content: { content: sectionContent },
              }),
            });
          }

          return { pageId, section };
        }

        case 'create-db-item': {
          const { sessionId, dataSourceId, properties } = data;

          // KnowledgeExecutor가 활성화된 세션에서 온 레거시 큐 작업 → 스킵
          // (knowledge 세션은 KnowledgeExecutor가 Notion API를 직접 호출)
          if (sessionHasKnowledge(sessionId)) {
            console.log(`[worker] create-db-item skipped: session ${sessionId} uses KnowledgeExecutor`);
            return { skipped: true, reason: 'knowledge_active' };
          }

          let page;
          try {
            // data_source_id 우선 (Notion 2026-03-11: data_source_id가 database_id보다 우선)
            page = await createDataSourceItem(dataSourceId, properties);
          } catch (err) {
            const s = String(err);
            if (s.includes('expected to be status')) {
              // select → status 자동 변환 후 재시도
              console.warn(`[worker] status 타입 오류 감지 → select→status 변환 후 재시도`);
              const fixedProps = fixSelectToStatus(properties);
              try {
                page = await createDataSourceItem(dataSourceId, fixedProps);
              } catch {
                page = await createDatabaseItem(dataSourceId, fixedProps);
              }
            } else if (s.includes('is not a property that exists')) {
              // 속성명 오류 — 폴백해도 해결 안 됨 → throw
              throw err;
            } else {
              // data_source_id가 실제로 database_id인 경우를 위한 폴백
              console.warn(`[worker] createDataSourceItem 실패, database_id 폴백: ${s}`);
              page = await createDatabaseItem(dataSourceId, properties);
            }
          }
          return { pageId: page.id };
        }

        case 'update-db-item': {
          const { sessionId, pageId, properties } = data;

          // KnowledgeExecutor 활성 세션 → 스킵
          if (sessionHasKnowledge(sessionId)) {
            console.log(`[worker] update-db-item skipped: session ${sessionId} uses KnowledgeExecutor`);
            return { skipped: true, reason: 'knowledge_active' };
          }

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
