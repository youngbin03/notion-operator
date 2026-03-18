import { spawn, execSync, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import { createServer } from 'net';

// ── 설정 ──────────────────────────────────────────────────────────

const MCP_PORT    = Number(process.env['MCP_SERVER_PORT'] ?? 3100);
const MAX_RETRIES = 3;
const READY_TIMEOUT_MS = 10_000;

// 외부에서 읽어가는 값들
export let mcpAuthToken: string | null = null;
export let mcpReady = false;

let child: ChildProcess | null = null;
let retryCount = 0;

// ── 포트 사용 가능 여부 확인 ──────────────────────────────────────

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => { srv.close(); resolve(true); });
    srv.listen(port);
  });
}

// ── 헬스 체크: /mcp 엔드포인트 ping ──────────────────────────────

async function waitUntilReady(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://localhost:${port}/mcp`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ping', version: '0' } } }),
      });
      if (res.status < 500) return true;
    } catch { /* 아직 준비 안 됨 */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

// ── MCP 서버 자식 프로세스 시작 ───────────────────────────────────

function startMcpProcess(): void {
  const notionToken = process.env['NOTION_API_KEY'];
  if (!notionToken) {
    console.warn('[mcp-manager] NOTION_API_KEY 없음 — MCP 서버 시작 안 함');
    return;
  }

  // 무작위 auth token 생성 (서버↔클라이언트 공유)
  mcpAuthToken = randomBytes(16).toString('hex');

  const args = [
    '--yes',
    '@notionhq/notion-mcp-server',
    '--transport', 'http',
    '--port',      String(MCP_PORT),
    '--auth-token', mcpAuthToken,
  ];

  console.log(`[mcp-manager] 시작 중: npx ${args.join(' ')} (port=${MCP_PORT})`);

  child = spawn('npx', args, {
    env:   { ...process.env, NOTION_TOKEN: notionToken },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout?.on('data', (d: Buffer) => {
    const line = d.toString().trim();
    if (line) console.log(`[mcp-server] ${line}`);
  });
  child.stderr?.on('data', (d: Buffer) => {
    const line = d.toString().trim();
    if (line) console.error(`[mcp-server:err] ${line}`);
  });

  child.on('exit', (code, signal) => {
    mcpReady = false;
    child   = null;
    if (retryCount < MAX_RETRIES) {
      retryCount++;
      console.warn(`[mcp-manager] 프로세스 종료 (code=${code}, signal=${signal}) — ${retryCount}/${MAX_RETRIES} 재시작`);
      setTimeout(startMcpProcess, 2000 * retryCount);
    } else {
      console.error('[mcp-manager] 재시작 한도 도달 — MCP 기능 비활성화');
    }
  });
}

// ── 공개 API ──────────────────────────────────────────────────────

/**
 * 서버 시작 시 호출. MCP 서버 프로세스를 띄우고 준비될 때까지 대기.
 * 준비되면 mcpReady=true, mcpAuthToken 설정됨.
 */
export async function startMcpServer(): Promise<void> {
  if (process.env['ENABLE_MCP'] === 'false') {
    console.log('[mcp-manager] ENABLE_MCP=false — MCP 서버 건너뜀');
    return;
  }

  // 스테일 프로세스가 포트를 점유하고 있으면 강제 종료
  const portFree = await isPortFree(MCP_PORT);
  if (!portFree) {
    if (process.env['MCP_AUTH_TOKEN']) {
      // 명시적으로 외부 서버를 지정한 경우 → 헬스 체크만
      console.log(`[mcp-manager] 포트 ${MCP_PORT} 사용 중 + MCP_AUTH_TOKEN 있음 — 외부 MCP 서버로 간주`);
      mcpAuthToken = process.env['MCP_AUTH_TOKEN'];
      const ready = await waitUntilReady(MCP_PORT, 3000);
      mcpReady = ready;
      if (ready) console.log('[mcp-manager] 외부 MCP 서버 준비됨');
      return;
    }
    // 스테일 프로세스 → 강제 종료 후 직접 시작
    console.log(`[mcp-manager] 포트 ${MCP_PORT} 스테일 프로세스 감지 → 강제 종료 후 재시작`);
    try {
      execSync(`lsof -ti :${MCP_PORT} | xargs kill -9`, { stdio: 'ignore' });
    } catch { /* 무시 */ }
    await new Promise((r) => setTimeout(r, 500));
  }

  startMcpProcess();

  const ready = await waitUntilReady(MCP_PORT, READY_TIMEOUT_MS);
  if (ready) {
    mcpReady = true;
    retryCount = 0;
    console.log(`[mcp-manager] MCP 서버 준비됨 (port=${MCP_PORT})`);
  } else {
    console.warn(`[mcp-manager] MCP 서버가 ${READY_TIMEOUT_MS}ms 내에 준비되지 않음 — MCP 기능 비활성화`);
    mcpReady = false;
  }
}

/**
 * 서버 종료 시 호출. 자식 프로세스 정리.
 */
export function stopMcpServer(): void {
  if (child) {
    console.log('[mcp-manager] MCP 서버 프로세스 종료 중...');
    child.kill('SIGTERM');
    child = null;
  }
  mcpReady = false;
}
