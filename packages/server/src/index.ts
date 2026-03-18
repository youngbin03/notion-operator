import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { createDeepgramProxy } from './deepgram-proxy.js';
import meetings from './routes/meetings.js';
import auth from './routes/auth.js';
import workspace from './routes/workspace.js';
import events from './routes/events.js';
import { authMiddleware } from './middleware/auth.js';
import { startNotionWorker } from './services/queue/worker.js';
import { closeMcpClient } from './services/notion/mcp-client.js';

const app = new Hono();

// Extension(chrome-extension://)에서 오는 요청 허용
app.use('*', cors({ origin: '*' }));

// OAuth 라우트 (인증 불필요)
app.route('/auth', auth);

// 회의 처리 & 워크스페이스 API (USE_OAUTH=true 시 JWT 검증)
app.use('/api/meetings/*', authMiddleware);
app.use('/api/workspace/*', authMiddleware);
app.use('/api/events/*', authMiddleware);
app.route('/api/meetings', meetings);
app.route('/api/workspace', workspace);
app.route('/api/events', events);

app.get('/', (c) => {
  return c.json({ ok: true, message: 'notion-ai server' });
});

app.get('/health', (c) => {
  return c.json({ ok: true, timestamp: new Date().toISOString() });
});

const port = Number(process.env['PORT'] ?? 3000);
const wsPort = Number(process.env['WS_PORT'] ?? 3001);

createDeepgramProxy(wsPort);
startNotionWorker();

// Node.js에서 Hono 실행 (@hono/node-server 어댑터 사용)
serve({ fetch: app.fetch, port });

console.log(`Server running on http://localhost:${port}`);

// 프로세스 종료 시 MCP 연결 정리
process.on('SIGINT',  () => { closeMcpClient().finally(() => process.exit(0)); });
process.on('SIGTERM', () => { closeMcpClient().finally(() => process.exit(0)); });
