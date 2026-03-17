import { Hono } from 'hono';
import { createDeepgramProxy } from './deepgram-proxy.js';

const app = new Hono();

app.get('/', (c) => {
  return c.json({ ok: true, message: 'notion-ai server' });
});

app.get('/health', (c) => {
  return c.json({ ok: true, timestamp: new Date().toISOString() });
});

const port = Number(process.env['PORT'] ?? 3000);
const wsPort = Number(process.env['WS_PORT'] ?? 3001);

createDeepgramProxy(wsPort);

export default {
  port,
  fetch: app.fetch,
};

console.log(`Server running on http://localhost:${port}`);
