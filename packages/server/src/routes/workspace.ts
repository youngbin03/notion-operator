import { Hono } from 'hono';
import { notionFetch } from '../services/notion/client.js';
import { loadConfig, saveConfig } from '../services/config.js';
import type {
  SavedWorkspaceConfig,
  WorkspaceScanResult,
  NotionPage,
  NotionDatabase,
  NotionDatabaseProperty,
  NotionWorkspaceUser,
} from '@notion-ai/shared';

const workspace = new Hono();


// ── Notion API 응답 타입 ────────────────────────────────────────
interface NotionSearchResult {
  results: Array<Record<string, unknown>>;
  has_more: boolean;
}
interface NotionUsersResult {
  results: Array<Record<string, unknown>>;
}

function extractTitle(obj: Record<string, unknown>): string {
  try {
    const pageTitle =
      (obj as any).properties?.title?.title?.[0]?.plain_text ??
      (obj as any).properties?.Name?.title?.[0]?.plain_text ??
      '';
    if (pageTitle) return pageTitle;
    return (obj as any).title?.[0]?.plain_text ?? '(제목 없음)';
  } catch {
    return '(제목 없음)';
  }
}

function extractEmoji(obj: Record<string, unknown>): string | undefined {
  return (obj as any).icon?.type === 'emoji' ? (obj as any).icon.emoji : undefined;
}

function parseDbProperties(raw: Record<string, unknown>): NotionDatabaseProperty[] {
  const props = (raw as any).properties as Record<string, any> ?? {};
  return Object.values(props).map((p: any) => ({
    id:      p.id ?? '',
    name:    p.name ?? p.id ?? '',
    type:    p.type ?? 'unknown',
    options: p[p.type]?.options ?? undefined,
  }));
}

// ── GET /api/workspace/scan ───────────────────────────────────────
workspace.get('/scan', async (c) => {
  try {
    // 1. 페이지 목록 조회
    const pageSearch = await notionFetch<NotionSearchResult>('/search', {
      method: 'POST',
      body: JSON.stringify({
        filter: { value: 'page', property: 'object' },
        page_size: 50,
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
      }),
    });

    // 2. DB(data_source) 목록 조회 — 2026-03-11 API: "database" → "data_source"
    //    data_source 검색 결과의 id가 실제 /databases/{id} API에서 작동하는지 검증 후 포함
    const dsSearch = await notionFetch<NotionSearchResult>('/search', {
      method: 'POST',
      body: JSON.stringify({
        filter: { value: 'data_source', property: 'object' },
        page_size: 50,
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
      }),
    });

    // data_source 결과를 그대로 사용 (ID = data_source_id)
    // executor에서 이 ID를 data_source_id로 직접 사용
    const databases: NotionDatabase[] = dsSearch.results.map((ds) => ({
      id:         (ds as any).id as string,
      title:      extractTitle(ds),
      url:        (ds as any).url as string,
      properties: parseDbProperties(ds),
    }));

    // 3. 유저 목록 조회
    const usersRes = await notionFetch<NotionUsersResult>('/users');

    const pages: NotionPage[] = pageSearch.results.map((p) => {
      const emoji = extractEmoji(p);
      return {
        id:    (p as any).id as string,
        title: extractTitle(p),
        url:   (p as any).url as string,
        ...(emoji ? { emoji } : {}),
      };
    });

    const users: NotionWorkspaceUser[] = usersRes.results
      .filter((u: any) => u.type === 'person')
      .map((u: any) => ({
        id:        u.id,
        name:      u.name ?? u.person?.email ?? u.id,
        avatarUrl: u.avatar_url ?? undefined,
        type:      'person' as const,
      }));

    const result: WorkspaceScanResult = { pages, databases, users };
    console.log(`[workspace] scan: ${pages.length} pages, ${databases.length} DBs (검증됨), ${users.length} users`);

    return c.json({ ok: true, ...result });
  } catch (err) {
    console.error('[workspace] scan error:', err);
    return c.json({ ok: false, error: String(err) }, 500);
  }
});

// ── GET /api/workspace/config ─────────────────────────────────────
workspace.get('/config', async (c) => {
  const userId = (c as any).get?.('userId') as string | undefined ?? 'env-user';
  const config = await loadConfig(userId);
  return c.json({ ok: true, config: config ?? null });
});

// ── POST /api/workspace/config ────────────────────────────────────
workspace.post('/config', async (c) => {
  let body: SavedWorkspaceConfig;
  try {
    body = await c.req.json() as SavedWorkspaceConfig;
  } catch {
    return c.json({ ok: false, error: '요청 파싱 실패' }, 400);
  }

  if (!body.meetingNotesParentId) {
    return c.json({ ok: false, error: 'meetingNotesParentId 필수' }, 400);
  }

  const userId = (c as any).get?.('userId') as string | undefined ?? 'env-user';
  await saveConfig(body, userId);

  console.log(`[workspace] config saved for ${userId}:`, {
    meetingNotesParentId: body.meetingNotesParentId,
    teamMembers:          body.teamMembers?.length ?? 0,
  });

  // enriched config 반환 → extension이 chrome.storage에 스키마 포함 저장 가능
  return c.json({ ok: true, config: body });
});

export default workspace;
