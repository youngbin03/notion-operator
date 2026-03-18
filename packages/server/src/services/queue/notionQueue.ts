import { Queue } from 'bullmq';
import IORedis from 'ioredis';

// ── Redis 연결 ────────────────────────────────────────────────────

const redisUrl = process.env['REDIS_URL'] ?? 'redis://localhost:6379';
export const redisConnection = new IORedis(redisUrl, { maxRetriesPerRequest: null });

// ── Job 데이터 타입 ───────────────────────────────────────────────

export interface CreatePageJobData {
  type: 'create-page';
  sessionId: string;
  parentPageId: string;
  title: string;
  markdown: string;
}

export interface UpdatePageJobData {
  type: 'update-page';
  sessionId: string;
  pageId: string;
  markdown: string;
  section: string;
}

export interface CreateDbItemJobData {
  type: 'create-db-item';
  sessionId: string;
  dataSourceId: string;
  properties: Record<string, unknown>;
}

export interface UpdateDbItemJobData {
  type: 'update-db-item';
  sessionId: string;
  pageId: string;
  properties: Record<string, unknown>;
}

export type NotionJobData =
  | CreatePageJobData
  | UpdatePageJobData
  | CreateDbItemJobData
  | UpdateDbItemJobData;

// ── 큐 인스턴스 ───────────────────────────────────────────────────

export const notionQueue = new Queue<NotionJobData>('notion-updates', {
  connection: redisConnection as any,  // eslint-disable-line @typescript-eslint/no-explicit-any -- ioredis version mismatch with bullmq
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    removeOnComplete: { count: 100 },
    removeOnFail:     { count: 50  },
  },
});

// ── 우선순위 (낮을수록 높음) ──────────────────────────────────────

export const JOB_PRIORITY: Record<NotionJobData['type'], number> = {
  'create-page':    1,
  'update-page':    5,
  'create-db-item': 10,
  'update-db-item': 15,
};

// ── 세션 레지스트리 (sessionId → WS 발송 함수) ───────────────────
//
// Worker와 deepgram-proxy가 같은 Node.js 프로세스 내에서 실행되므로
// 모듈-레벨 Map으로 클라이언트 WS 참조를 공유한다.

const clientSenders = new Map<string, (msg: unknown) => void>();

export function registerSession(sessionId: string, send: (msg: unknown) => void): void {
  clientSenders.set(sessionId, send);
}

export function unregisterSession(sessionId: string): void {
  clientSenders.delete(sessionId);
}

export function notifySession(sessionId: string, msg: unknown): void {
  const send = clientSenders.get(sessionId);
  if (send) {
    try { send(msg); } catch { /* 클라이언트 연결 해제됨 */ }
  }
}

// ── 편의 함수: 큐에 작업 추가 ─────────────────────────────────────

export async function enqueue(data: NotionJobData): Promise<void> {
  await notionQueue.add(data.type as any, data, {  // eslint-disable-line @typescript-eslint/no-explicit-any
    priority: JOB_PRIORITY[data.type],
  });
}
