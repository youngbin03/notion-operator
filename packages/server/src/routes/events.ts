import { Hono } from 'hono';
import { executeNotionAction, type WorkspaceConfig } from '../services/notion/executor.js';
import { loadConfig } from '../services/config.js';
import type { MeetingEvent, SavedWorkspaceConfig } from '@notion-ai/shared';

const events = new Hono();

// ── POST /api/events/execute ───────────────────────────────────────
// 유저가 확인한 이벤트를 Notion에 실행한다.

events.post('/execute', async (c) => {
  let body: { event: MeetingEvent; workspaceConfig: SavedWorkspaceConfig };

  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: '요청 파싱 실패' }, 400);
  }

  const { event, workspaceConfig } = body;

  if (!event || !workspaceConfig) {
    return c.json({ ok: false, error: 'event, workspaceConfig 필수' }, 400);
  }
  if (!workspaceConfig.meetingNotesParentId) {
    return c.json({ ok: false, error: 'meetingNotesParentId 필수' }, 400);
  }

  // ── 스키마 + dataSourceId: 요청에 없으면 Redis에서 보완 ────────
  let kanbanDbSchema      = workspaceConfig.kanbanDbSchema;
  let actionItemsDbSchema = workspaceConfig.actionItemsDbSchema;
  let kanbanDataSourceId  = workspaceConfig.kanbanDataSourceId;
  let actionItemsDataSourceId = workspaceConfig.actionItemsDataSourceId;

  if (!kanbanDbSchema || !actionItemsDbSchema || !kanbanDataSourceId || !actionItemsDataSourceId) {
    try {
      const stored = await loadConfig('env-user');
      if (stored) {
        if (!kanbanDbSchema         && stored.kanbanDbSchema)         kanbanDbSchema         = stored.kanbanDbSchema;
        if (!actionItemsDbSchema    && stored.actionItemsDbSchema)    actionItemsDbSchema    = stored.actionItemsDbSchema;
        if (!kanbanDataSourceId     && stored.kanbanDataSourceId)     kanbanDataSourceId     = stored.kanbanDataSourceId;
        if (!actionItemsDataSourceId && stored.actionItemsDataSourceId) actionItemsDataSourceId = stored.actionItemsDataSourceId;
      }
    } catch { /* 스키마 없어도 동작 */ }
  }

  const schemaFlag = (kanbanDbSchema || actionItemsDbSchema) ? 'yes' : 'no';
  if (schemaFlag === 'no') {
    console.warn(`[executor] missing schema for route=events`);
  }

  const config: WorkspaceConfig = {
    parentPageId: workspaceConfig.meetingNotesParentId,
    ...(workspaceConfig.kanbanDbId          ? { kanbanDbId:          workspaceConfig.kanbanDbId }          : {}),
    ...(kanbanDataSourceId                  ? { kanbanDataSourceId }                                        : {}),
    ...(kanbanDbSchema                      ? { kanbanDbSchema }                                            : {}),
    ...(workspaceConfig.actionItemsDbId     ? { actionItemsDbId:     workspaceConfig.actionItemsDbId }     : {}),
    ...(actionItemsDataSourceId             ? { actionItemsDataSourceId }                                   : {}),
    ...(actionItemsDbSchema                 ? { actionItemsDbSchema }                                       : {}),
    ...(workspaceConfig.teamMembers         ? { teamMembers:         workspaceConfig.teamMembers }         : {}),
  };

  // 이벤트 타입 → Notion 액션 매핑
  let notionTool: string | null = null;
  let input: Record<string, unknown> = {};

  switch (event.type) {
    case 'ACTION_ITEM': {
      if (!config.actionItemsDbId) {
        return c.json({ ok: false, error: '액션 아이템 DB 미설정' }, 400);
      }
      notionTool = 'add_action_item';
      const d = event.extractedData;
      input = {
        title:    (d['task'] as string | undefined) ?? event.rawText.slice(0, 100),
        assignee: (d['assignee'] as string | undefined) ?? '미정',
        due_date: (d['dueDate'] as string | undefined) ?? new Date().toISOString().slice(0, 10),
        priority: 'medium',
      };
      break;
    }

    case 'STATUS_UPDATE': {
      if (!config.kanbanDbId) {
        return c.json({ ok: false, error: '칸반 DB 미설정' }, 400);
      }
      notionTool = 'update_kanban_status';
      const d = event.extractedData;
      input = {
        item_title: (d['item'] as string | undefined)      ?? event.rawText.slice(0, 100),
        old_status: (d['oldStatus'] as string | undefined) ?? '',
        new_status: (d['status']   as string | undefined)  ?? '',
        assignee:   (d['assignee'] as string | undefined)  ?? '',
      };
      break;
    }

    default:
      return c.json({ ok: false, error: `실행 불가 이벤트 유형: ${event.type}` }, 400);
  }

  try {
    const result = await executeNotionAction(notionTool, input, config);
    console.log(`[events] execute ${notionTool}: ${result.status} — ${result.detail} (schema=${schemaFlag})`);
    return c.json({ ok: result.status === 'ok', result });
  } catch (err) {
    console.error('[events] execute error:', err);
    return c.json({ ok: false, error: String(err) }, 500);
  }
});

export default events;
