import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';

// ── Notion MCP 서버 엔드포인트 ───────────────────────────────────────
//
// Notion 공식 MCP 서버 (SSE transport).
// REST API에 없는 기능(뷰 생성/수정 등)을 여기서 처리.
// URL: https://mcp.notion.so/sse
// 인증: Bearer {NOTION_API_KEY}

const NOTION_MCP_URL = 'https://mcp.notion.so/sse';

// ── 뷰 생성 옵션 타입 ────────────────────────────────────────────────

export type ViewLayout =
  | 'board'       // 칸반 보드
  | 'calendar'    // 캘린더
  | 'timeline'    // 타임라인
  | 'table'       // 테이블
  | 'list'        // 리스트
  | 'gallery';    // 갤러리

export interface CreateViewOptions {
  layout: ViewLayout;
  /** 그룹 기준 속성명 (board의 경우 상태 속성) */
  group_by?: string;
  /** 캘린더 기준 속성명 (calendar의 경우 날짜 속성) */
  calendar_by?: string;
  /** 뷰 이름 */
  name?: string;
  /** 표시할 속성 목록 */
  display_properties?: string[];
}

export interface UpdateViewOptions {
  name?: string;
  group_by?: string;
  calendar_by?: string;
  display_properties?: string[];
}

// ── MCP 클라이언트 싱글턴 ────────────────────────────────────────────
//
// 연결은 지연 초기화(lazy). 첫 호출 시 연결하고 이후 재사용.
// 연결이 끊기면 다음 호출에서 재연결.

let mcpClient: Client | null = null;

async function getClient(): Promise<Client | null> {
  const apiKey = process.env['NOTION_API_KEY'];
  if (!apiKey) {
    console.warn('[mcp-client] NOTION_API_KEY 없음, MCP 기능 비활성화');
    return null;
  }

  // 이미 연결된 클라이언트가 있으면 재사용
  if (mcpClient) return mcpClient;

  try {
    const transport = new SSEClientTransport(
      new URL(NOTION_MCP_URL),
      {
        // SSE 연결 시 Authorization 헤더 포함
        eventSourceInit: {
          fetch: (url, init) => fetch(url, {
            ...init,
            headers: {
              ...(init?.headers as Record<string, string> | undefined ?? {}),
              Authorization: `Bearer ${apiKey}`,
            },
          }),
        },
        // POST 요청 시 Authorization 헤더 포함
        requestInit: {
          headers: {
            Authorization: `Bearer ${apiKey}`,
          },
        },
      },
    );

    const client = new Client(
      { name: 'notion-ai-server', version: '0.0.1' },
      { capabilities: {} },
    );

    // 연결 종료 시 싱글턴 초기화 → 다음 호출에서 재연결
    transport.onclose = () => {
      console.warn('[mcp-client] MCP 연결 종료됨, 다음 호출에서 재연결');
      mcpClient = null;
    };
    transport.onerror = (err) => {
      console.error('[mcp-client] MCP transport 오류:', err.message);
      mcpClient = null;
    };

    await client.connect(transport);
    mcpClient = client;
    console.log('[mcp-client] Notion MCP 서버 연결됨');
    return client;

  } catch (err) {
    console.error('[mcp-client] Notion MCP 서버 연결 실패:', String(err));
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

    // callTool 반환 타입이 loose하므로 명시적 캐스팅
    const content = (result as unknown as {
      content?: Array<{ type: string; text?: string }>
    }).content;

    // 결과에서 텍스트 콘텐츠 추출
    const textBlock = content?.find((b) => b.type === 'text');
    if (!textBlock?.text) return {};

    // JSON 파싱 시도
    try {
      return JSON.parse(textBlock.text) as Record<string, unknown>;
    } catch {
      return { raw: textBlock.text };
    }

  } catch (err) {
    console.error(`[mcp-client] ${toolName} 호출 실패:`, String(err));
    // 연결 오류일 가능성 → 싱글턴 초기화해서 다음 호출에서 재연결
    mcpClient = null;
    return null;
  }
}

// ── 공개 API ─────────────────────────────────────────────────────────

/**
 * DB에 새 뷰를 생성한다.
 *
 * @param databaseId  Notion database ID (또는 data_source_id)
 * @param options     뷰 레이아웃, 그룹 기준, 캘린더 기준 등
 * @returns           생성된 뷰 정보 (실패 시 null)
 */
export async function createView(
  databaseId: string,
  options: CreateViewOptions,
): Promise<Record<string, unknown> | null> {
  console.log(`[mcp-client] createView: db=${databaseId}, layout=${options.layout}`);

  const args: Record<string, unknown> = {
    database_id: databaseId,
    layout:      options.layout,
  };
  if (options.name)                args['name']                = options.name;
  if (options.group_by)            args['group_by']            = options.group_by;
  if (options.calendar_by)         args['calendar_by']         = options.calendar_by;
  if (options.display_properties)  args['display_properties']  = options.display_properties;

  const result = await callTool('notion-create-view', args);
  if (result) {
    console.log(`[mcp-client] createView 성공: db=${databaseId}`);
  }
  return result;
}

/**
 * 기존 뷰 설정을 변경한다.
 *
 * @param viewId   변경할 뷰의 ID
 * @param options  변경할 속성들
 * @returns        변경된 뷰 정보 (실패 시 null)
 */
export async function updateView(
  viewId: string,
  options: UpdateViewOptions,
): Promise<Record<string, unknown> | null> {
  console.log(`[mcp-client] updateView: viewId=${viewId}`);

  const args: Record<string, unknown> = { view_id: viewId };
  if (options.name)                args['name']                = options.name;
  if (options.group_by)            args['group_by']            = options.group_by;
  if (options.calendar_by)         args['calendar_by']         = options.calendar_by;
  if (options.display_properties)  args['display_properties']  = options.display_properties;

  const result = await callTool('notion-update-view', args);
  if (result) {
    console.log(`[mcp-client] updateView 성공: viewId=${viewId}`);
  }
  return result;
}

/**
 * MCP 연결을 명시적으로 끊는다 (서버 종료 시 정리용).
 */
export async function closeMcpClient(): Promise<void> {
  if (mcpClient) {
    try { await mcpClient.close(); } catch { /* 무시 */ }
    mcpClient = null;
  }
}
