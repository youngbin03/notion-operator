import type { Context, Next } from 'hono';
import { verifyJwt, getStoredToken } from '../routes/auth.js';

/**
 * JWT 검증 미들웨어
 *
 * USE_OAUTH=false (기본) : 환경변수 NOTION_API_KEY 사용, 인증 불필요
 * USE_OAUTH=true         : Authorization: Bearer {jwt} 필수
 */
export async function authMiddleware(c: Context, next: Next) {
  if (process.env['USE_OAUTH'] !== 'true') {
    // 개발 모드: env NOTION_API_KEY 사용
    return next();
  }

  const header = c.req.header('Authorization');
  if (!header?.startsWith('Bearer ')) {
    return c.json({ error: 'unauthorized: Bearer 토큰 필요' }, 401);
  }

  const payload = verifyJwt(header.slice(7));
  if (!payload) {
    return c.json({ error: 'unauthorized: 유효하지 않은 토큰' }, 401);
  }

  const userId = payload['userId'] as string;
  const stored = getStoredToken(userId);
  if (!stored) {
    return c.json({ error: 'unauthorized: Notion 연결 필요 (/auth/notion/start)' }, 401);
  }

  // Hono 컨텍스트에 주입 (downstream에서 c.get() 으로 접근 가능)
  c.set('notionToken' as never, stored.accessToken);
  c.set('userId' as never, userId);

  return next();
}
