import { Hono } from 'hono';
import { createHmac, randomBytes } from 'node:crypto';

const auth = new Hono();

// ── 환경 변수 ────────────────────────────────────────────────────
const JWT_SECRET   = process.env['JWT_SECRET']        ?? 'dev-secret-change-in-prod';
const CLIENT_ID    = process.env['NOTION_CLIENT_ID']  ?? '';
const CLIENT_SECRET = process.env['NOTION_CLIENT_SECRET'] ?? '';
const SERVER_URL   = process.env['SERVER_URL']        ?? 'http://localhost:3000';

// ── 인메모리 스토어 (dev용 → prod에서는 Redis/DB로 교체) ──────────
interface StateData  { extensionId: string; expiresAt: number }
interface TokenData  { accessToken: string; workspaceName: string; workspaceId: string }

const stateStore = new Map<string, StateData>();
const tokenStore = new Map<string, TokenData>();   // userId(workspaceId) → token

// ── JWT (HMAC-SHA256, 외부 라이브러리 불필요) ─────────────────────
export function signJwt(payload: Record<string, unknown>): string {
  const data = Buffer.from(JSON.stringify({ ...payload, iat: Date.now() })).toString('base64url');
  const sig  = createHmac('sha256', JWT_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyJwt(token: string): Record<string, unknown> | null {
  try {
    const [data, sig] = token.split('.');
    if (!data || !sig) return null;
    const expected = createHmac('sha256', JWT_SECRET).update(data).digest('base64url');
    if (sig !== expected) return null;
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString()) as Record<string, unknown>;
    // 7일 만료
    if (Date.now() - (payload['iat'] as number) > 7 * 24 * 60 * 60 * 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

export function getStoredToken(userId: string): TokenData | undefined {
  return tokenStore.get(userId);
}

// ── GET /auth/notion/start?extension_id={id} ─────────────────────
auth.get('/notion/start', (c) => {
  const extensionId = c.req.query('extension_id') ?? '';

  if (!CLIENT_ID) {
    return c.html(`<html><body>
      <h2>설정 오류</h2>
      <p>서버에 NOTION_CLIENT_ID가 설정되지 않았습니다.</p>
      <p>.env 파일에 NOTION_CLIENT_ID와 NOTION_CLIENT_SECRET을 추가하세요.</p>
    </body></html>`, 500);
  }

  const state = randomBytes(16).toString('hex');
  stateStore.set(state, { extensionId, expiresAt: Date.now() + 10 * 60 * 1000 });

  const url = new URL('https://api.notion.com/v1/oauth/authorize');
  url.searchParams.set('client_id',    CLIENT_ID);
  url.searchParams.set('redirect_uri', `${SERVER_URL}/auth/notion/callback`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state',        state);
  url.searchParams.set('owner',        'user');

  return c.redirect(url.toString());
});

// ── GET /auth/notion/callback?code=...&state=... ─────────────────
auth.get('/notion/callback', async (c) => {
  const code  = c.req.query('code');
  const state = c.req.query('state');
  const err   = c.req.query('error');

  const errorPage = (msg: string) =>
    c.html(`<html><body style="font-family:sans-serif;padding:40px;text-align:center">
      <h2>❌ 연결 실패</h2><p>${msg}</p>
    </body></html>`, 400);

  if (err) return errorPage(`Notion 인증 거부: ${err}`);

  if (!state || !stateStore.has(state)) return errorPage('유효하지 않은 state 토큰');

  const stateData = stateStore.get(state)!;
  stateStore.delete(state);

  if (Date.now() > stateData.expiresAt) return errorPage('state 토큰 만료');
  if (!code) return errorPage('code 파라미터 없음');

  // code → access_token 교환
  const credentials = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
  let tokenData: { access_token: string; workspace_id: string; workspace_name: string; bot_id: string };

  try {
    const res = await fetch('https://api.notion.com/v1/oauth/token', {
      method: 'POST',
      headers: {
        'Authorization':   `Basic ${credentials}`,
        'Content-Type':    'application/json',
        'Notion-Version':  '2026-03-11',
      },
      body: JSON.stringify({
        grant_type:   'authorization_code',
        code,
        redirect_uri: `${SERVER_URL}/auth/notion/callback`,
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      console.error('[auth] token exchange failed:', body);
      return errorPage('토큰 교환 실패');
    }

    tokenData = await res.json() as typeof tokenData;
  } catch (e) {
    console.error('[auth] token exchange error:', e);
    return errorPage('서버 오류');
  }

  // 토큰 저장
  const userId = tokenData.workspace_id;
  tokenStore.set(userId, {
    accessToken:   tokenData.access_token,
    workspaceName: tokenData.workspace_name,
    workspaceId:   tokenData.workspace_id,
  });

  console.log(`[auth] 연결됨: ${tokenData.workspace_name} (${userId})`);

  // JWT 발급
  const jwt = signJwt({ userId, workspaceName: tokenData.workspace_name });

  // Extension으로 리다이렉트
  const { extensionId } = stateData;
  if (extensionId) {
    const params = new URLSearchParams({
      token:        jwt,
      workspace:    tokenData.workspace_name,
      workspace_id: tokenData.workspace_id,
    });
    return c.redirect(`chrome-extension://${extensionId}/auth-success/index.html?${params}`);
  }

  // extensionId 없으면 JSON (curl 테스트용)
  return c.json({ ok: true, token: jwt, workspace: tokenData.workspace_name });
});

// ── GET /auth/notion/status ───────────────────────────────────────
auth.get('/notion/status', (c) => {
  const header = c.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) return c.json({ connected: false });

  const payload = verifyJwt(header.slice(7));
  if (!payload) return c.json({ connected: false });

  const stored = tokenStore.get(payload['userId'] as string);
  if (!stored) return c.json({ connected: false });

  return c.json({ connected: true, workspaceName: stored.workspaceName });
});

export default auth;
