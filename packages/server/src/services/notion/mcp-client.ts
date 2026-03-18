import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mcpReady, mcpAuthToken } from './mcp-server-manager.js';

// ── 기능 플래그 ────────────────────────────────────────────────────────
//
// ENABLE_MCP=false 이면 MCP 관련 로직 전체 스킵.
// MCP_SERVER_PORT 로 포트 지정 가능 (기본: 3100).

export const MCP_VIEWS_ENABLED =
  (process.env['ENABLE_MCP'] ?? 'true').toLowerCase() !== 'false';

const MCP_PORT = Number(process.env['MCP_SERVER_PORT'] ?? 3100);
const MCP_URL  = `http://localhost:${MCP_PORT}/mcp`;

if (MCP_VIEWS_ENABLED) {
  console.log(`[mcp-client] MCP 활성화, endpoint=${MCP_URL}`);
} else {
  console.log('[mcp-client] MCP 비활성화 (ENABLE_MCP=false)');
}

// ── 사용 가능한 뷰 도구 목록 ──────────────────────────────────────────
// 연결 성공 후 listTools()로 확인. hosted-only 도구 없으면 graceful 비활성화.

let viewToolsAvailable: { createView: boolean; updateView: boolean } = {
  createView: true,
  updateView: true,
};

// ── 연속 오류 억제 ────────────────────────────────────────────────────

const MAX_CONSECUTIVE_FAILURES = 3;
let consecutiveFailures = 0;

// ── 뷰 생성 옵션 타입 ─────────────────────────────────────────────────

export type ViewLayout =
  | 'board' | 'calendar' | 'timeline' | 'table' | 'list' | 'gallery';

export interface CreateViewOptions {
  layout: ViewLayout;
  group_by?: string;
  calendar_by?: string;
  name?: string;
  display_properties?: string[];
}

export interface UpdateViewOptions {
  name?: string;
  group_by?: string;
  calendar_by?: string;
  display_properties?: string[];
}

// ── MCP 클라이언트 싱글턴 ─────────────────────────────────────────────

let mcpClient: Client | null = null;

async function getClient(): Promise<Client | null> {
  if (!MCP_VIEWS_ENABLED) return null;
  if (!mcpReady)          return null;
  if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) return null;

  if (mcpClient) return mcpClient;

  const authToken = mcpAuthToken;
  if (!authToken) {
    console.warn('[mcp-client] authToken 없음 — MCP 연결 불가');
    return null;
  }

  try {
    const transport = new StreamableHTTPClientTransport(
      new URL(MCP_URL),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${authToken}` },
        },
      },
    );

    const client = new Client(
      { name: 'notion-ai-server', version: '0.0.1' },
      { capabilities: {} },
    );

    transport.onclose = () => {
      console.warn('[mcp-client] 연결 종료됨, 다음 호출에서 재연결');
      mcpClient = null;
    };
    transport.onerror = (err) => {
      console.error('[mcp-client] transport 오류:', err.message);
      mcpClient = null;
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await client.connect(transport as any);
    mcpClient = client;
    consecutiveFailures = 0;
    console.log('[mcp-client] 로컬 MCP 서버 연결됨');

    // 사용 가능한 도구 목록 확인
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      console.log('[mcp-client] 사용 가능한 도구:', names.join(', '));
      viewToolsAvailable = {
        createView: names.includes('notion-create-view'),
        updateView: names.includes('notion-update-view'),
      };
      if (!viewToolsAvailable.createView) {
        console.warn('[mcp-client] notion-create-view 없음 — 뷰 생성 비활성화');
      }
    } catch { /* listTools 실패해도 연결 자체는 사용 */ }

    return client;

  } catch (err) {
    consecutiveFailures++;
    if (consecutiveFailures <= MAX_CONSECUTIVE_FAILURES) {
      console.error(
        `[mcp-client] 연결 실패 (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}):`,
        String(err),
      );
      if (consecutiveFailures === MAX_CONSECUTIVE_FAILURES) {
        console.warn('[mcp-client] 연속 실패 한도 도달 — 이후 MCP 호출 조용히 스킵');
      }
    }
    mcpClient = null;
    return null;
  }
}

// ── MCP Tool 호출 헬퍼 ───────────────────────────────────────────────

async function callTool(
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const client = await getClient();
  if (!client) return null;

  try {
    const result = await client.callTool({ name: toolName, arguments: args });

    const content = (result as unknown as {
      content?: Array<{ type: string; text?: string }>
    }).content;

    const textBlock = content?.find((b) => b.type === 'text');
    if (!textBlock?.text) return {};

    try {
      return JSON.parse(textBlock.text) as Record<string, unknown>;
    } catch {
      return { raw: textBlock.text };
    }

  } catch (err) {
    consecutiveFailures++;
    if (consecutiveFailures <= MAX_CONSECUTIVE_FAILURES) {
      console.error(`[mcp-client] ${toolName} 호출 실패:`, String(err));
    }
    mcpClient = null;
    return null;
  }
}

// ── 공개 API ──────────────────────────────────────────────────────────

export async function createView(
  databaseId: string,
  options: CreateViewOptions,
): Promise<Record<string, unknown> | null> {
  if (!viewToolsAvailable.createView) return null;

  console.log(`[mcp-client] createView: db=${databaseId}, layout=${options.layout}`);

  const args: Record<string, unknown> = {
    database_id: databaseId,
    layout:      options.layout,
  };
  if (options.name)                args['name']               = options.name;
  if (options.group_by)            args['group_by']           = options.group_by;
  if (options.calendar_by)         args['calendar_by']        = options.calendar_by;
  if (options.display_properties)  args['display_properties'] = options.display_properties;

  const result = await callTool('notion-create-view', args);
  if (result) console.log(`[mcp-client] createView 성공: db=${databaseId}`);
  return result;
}

export async function updateView(
  viewId: string,
  options: UpdateViewOptions,
): Promise<Record<string, unknown> | null> {
  if (!viewToolsAvailable.updateView) return null;

  console.log(`[mcp-client] updateView: viewId=${viewId}`);

  const args: Record<string, unknown> = { view_id: viewId };
  if (options.name)                args['name']               = options.name;
  if (options.group_by)            args['group_by']           = options.group_by;
  if (options.calendar_by)         args['calendar_by']        = options.calendar_by;
  if (options.display_properties)  args['display_properties'] = options.display_properties;

  const result = await callTool('notion-update-view', args);
  if (result) console.log(`[mcp-client] updateView 성공: viewId=${viewId}`);
  return result;
}

// ── 페이지 쓰기 (SQLite-like 속성 형식) ──────────────────────────
//
// Notion MCP 서버는 단순 문자열 값을 속성으로 받아 내부에서 타입 래퍼 변환.
// 예: { "상태": "진행 중" }, { "date:마감일:start": "2026-03-25" }
// MCP 연결 불가 시 false/null 반환 → 호출 측에서 REST 폴백 처리.

/**
 * MCP로 페이지 속성 업데이트 (SQLite-like 속성 형식)
 * @returns 성공 여부 (false면 REST 폴백 필요)
 */
export async function updatePageViaMcp(
  pageId: string,
  properties: Record<string, string>,
): Promise<boolean> {
  const result = await callTool('notion-update-page', { page_id: pageId, properties });
  return result !== null;
}

/**
 * MCP로 DB에 페이지 생성 (SQLite-like 속성 형식)
 * @returns 생성된 pageId, MCP 불가 시 null
 */
export async function createDbPageViaMcp(
  databaseId: string,
  properties: Record<string, string>,
): Promise<string | null> {
  const result = await callTool('notion-create-pages', {
    parent: { database_id: databaseId },
    properties,
  });
  if (!result) return null;
  const id = (result as Record<string, unknown>)['id'] as string | undefined;
  return id ?? null;
}

/** 서버 시작 후 즉시 연결해 viewToolsAvailable을 미리 설정 */
export async function initMcpClient(): Promise<void> {
  await getClient();
}

export async function closeMcpClient(): Promise<void> {
  if (mcpClient) {
    try { await mcpClient.close(); } catch { /* 무시 */ }
    mcpClient = null;
  }
}
