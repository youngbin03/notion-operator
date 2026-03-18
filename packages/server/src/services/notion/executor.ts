import { createPageWithMarkdown } from './pages.js';
import {
  getDatabase,
  queryDatabase,
  queryDataSource,
  createDataSourceItem,
  updateDatabaseItem,
} from './databases.js';
import { getOrCreateKanbanDb, getOrCreateActionItemsDb } from './setup.js';
import type {
  CreateMeetingNoteInput,
  UpdateKanbanStatusInput,
  AddActionItemInput,
} from '../ai/agent.js';
import type { ActionResult } from '@notion-ai/shared';

export interface WorkspaceConfig {
  parentPageId:    string;
  kanbanDbId?:     string;
  actionItemsDbId?: string;
  teamMembers?:    Array<{ transcriptName: string; notionUserId?: string; notionUserName?: string }>;
}

// ── 세션 캐시: DB ID → data source ID 매핑 ────────────────────────
const dataSourceCache = new Map<string, string>();

/**
 * 기존 DB ID에서 data source ID를 조회해 캐싱.
 * 최신 Notion API(2026-03-11)는 row 생성/쿼리 기준이 data_source_id.
 */
async function resolveDataSourceId(databaseId: string): Promise<string> {
  if (dataSourceCache.has(databaseId)) return dataSourceCache.get(databaseId)!;

  const db = await getDatabase(databaseId);
  const dsId = db.data_sources?.[0]?.id;
  if (!dsId) throw new Error(`[executor] data_source_id 없음 (databaseId=${databaseId})`);

  dataSourceCache.set(databaseId, dsId);
  return dsId;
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

// ── Tool 호출 → Notion API 실행 ──────────────────────────────────

export async function executeNotionAction(
  toolName: string,
  input: Record<string, unknown>,
  config: WorkspaceConfig,
): Promise<ActionResult> {
  return withRetry(async () => {
    switch (toolName) {
      case 'create_meeting_note': {
        const inp = input as unknown as CreateMeetingNoteInput;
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

        const page = await createPageWithMarkdown(config.parentPageId, inp.title, md);
        return {
          type: 'create_meeting_note',
          status: 'ok',
          detail: inp.title,
          pageUrl: page.url,
        };
      }

      case 'update_kanban_status': {
        const inp = input as unknown as UpdateKanbanStatusInput;

        // data source ID 확보 (기존 DB ID 또는 자동 생성)
        let dataSourceId: string;
        try {
          if (config.kanbanDbId) {
            dataSourceId = await resolveDataSourceId(config.kanbanDbId);
          } else {
            const setup = await getOrCreateKanbanDb(config.parentPageId);
            dataSourceId = setup.dataSourceId;
            config.kanbanDbId = setup.databaseId;
          }
        } catch (err) {
          console.warn('[executor] 칸반 DB 접근 실패, 새로 생성:', String(err).split('\n')[0]);
          const setup = await getOrCreateKanbanDb(config.parentPageId);
          dataSourceId = setup.dataSourceId;
          config.kanbanDbId = setup.databaseId;
        }

        // 기존 항목 조회 (database_id 기준 fallback → data_source_id)
        let res;
        try {
          res = await queryDataSource(dataSourceId, {
            property: '작업',
            title: { contains: inp.item_title },
          });
        } catch {
          // data_source query 미지원 시 database query fallback
          res = await queryDatabase(config.kanbanDbId!, {
            property: '작업',
            title: { contains: inp.item_title },
          });
        }

        if (res.results.length === 0) {
          // 항목 없으면 upsert (새로 생성)
          await createDataSourceItem(dataSourceId, {
            작업: { title: [{ text: { content: inp.item_title } }] },
            상태: { select: { name: inp.new_status } },
          });
          return {
            type: 'update_kanban_status',
            status: 'ok',
            detail: `"${inp.item_title}" 새 항목 생성 → ${inp.new_status}`,
          };
        }

        await updateDatabaseItem(res.results[0]!.id, {
          상태: { select: { name: inp.new_status } },
        });

        return {
          type: 'update_kanban_status',
          status: 'ok',
          detail: `"${inp.item_title}" ${inp.old_status} → ${inp.new_status}`,
        };
      }

      case 'add_action_item': {
        const inp = input as unknown as AddActionItemInput;

        // data source ID 확보 (기존 DB ID 또는 자동 생성)
        let dataSourceId: string;
        try {
          if (config.actionItemsDbId) {
            dataSourceId = await resolveDataSourceId(config.actionItemsDbId);
          } else {
            const setup = await getOrCreateActionItemsDb(config.parentPageId);
            dataSourceId = setup.dataSourceId;
            config.actionItemsDbId = setup.databaseId;
          }
        } catch (err) {
          console.warn('[executor] 액션 아이템 DB 접근 실패, 새로 생성:', String(err).split('\n')[0]);
          const setup = await getOrCreateActionItemsDb(config.parentPageId);
          dataSourceId = setup.dataSourceId;
          config.actionItemsDbId = setup.databaseId;
        }

        await createDataSourceItem(dataSourceId, {
          작업: { title: [{ text: { content: inp.title } }] },
          담당자: { rich_text: [{ text: { content: inp.assignee } }] },
          마감일: { date: inp.due_date ? { start: inp.due_date } : null },
          우선순위: { select: inp.priority ? { name: inp.priority } : null },
          상태: { status: { name: 'Not started' } },
        });

        return {
          type: 'add_action_item',
          status: 'ok',
          detail: `"${inp.title}" → ${inp.assignee} (${inp.due_date}, ${inp.priority})`,
        };
      }

      default:
        return {
          type: toolName,
          status: 'error',
          detail: `알 수 없는 tool: ${toolName}`,
        };
    }
  });
}
