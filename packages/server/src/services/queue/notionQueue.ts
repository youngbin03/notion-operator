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

export interface CreateViewJobData {
  type: 'create-view';
  sessionId: string;
  /** Notion DB ID (또는 data_source_id) */
  databaseId: string;
  layout: 'board' | 'calendar' | 'timeline' | 'table' | 'list' | 'gallery';
  /** 그룹 기준 속성명 (board → 상태 속성) */
  group_by?: string;
  /** 캘린더 기준 속성명 (calendar → 날짜 속성) */
  calendar_by?: string;
  name?: string;
}

export interface UpdateViewJobData {
  type: 'update-view';
  sessionId: string;
  viewId: string;
  name?: string;
  group_by?: string;
  calendar_by?: string;
  display_properties?: string[];
}

export type NotionJobData =
  | CreatePageJobData
  | UpdatePageJobData
  | CreateDbItemJobData
  | UpdateDbItemJobData
  | CreateViewJobData
  | UpdateViewJobData;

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
  'create-page':    1,   // 가장 높은 우선순위: 회의록 페이지 생성
  'update-page':    5,   // 회의록 업데이트
  'create-db-item': 10,  // DB 레코드 생성
  'update-db-item': 15,  // DB 레코드 수정
  'create-view':    20,  // 뷰 생성 (MCP) — 낮은 우선순위, non-critical
  'update-view':    25,  // 뷰 수정 (MCP) — 가장 낮은 우선순위
};

// ── 세션 레지스트리 (sessionId → WS 발송 함수) ───────────────────
//
// Worker와 deepgram-proxy가 같은 Node.js 프로세스 내에서 실행되므로
// 모듈-레벨 Map으로 클라이언트 WS 참조를 공유한다.

const clientSenders = new Map<string, (msg: unknown) => void>();

// KnowledgeExecutor가 직접 Notion API를 호출하는 세션 추적.
// 이 플래그가 있는 세션에서 온 create-db-item/update-db-item BullMQ 작업은
// 레거시 executor 경로에서 발생한 중복/오류 작업이므로 스킵한다.
const knowledgeSessions = new Set<string>();

export function registerSession(sessionId: string, send: (msg: unknown) => void): void {
  clientSenders.set(sessionId, send);
}

export function unregisterSession(sessionId: string): void {
  clientSenders.delete(sessionId);
  knowledgeSessions.delete(sessionId);
}

/** KnowledgeExecutor 활성화 시 호출 — 이후 레거시 DB 작업 스킵 */
export function markSessionHasKnowledge(sessionId: string): void {
  knowledgeSessions.add(sessionId);
}

/** worker에서 create-db-item/update-db-item 스킵 여부 확인 */
export function sessionHasKnowledge(sessionId: string): boolean {
  return knowledgeSessions.has(sessionId);
}

export function notifySession(sessionId: string, msg: unknown): void {
  const send = clientSenders.get(sessionId);
  if (send) {
    try { send(msg); } catch { /* 클라이언트 연결 해제됨 */ }
  }
}

// ── 편의 함수: 큐에 작업 추가 ─────────────────────────────────────

/** dedup 키 생성: 같은 세션에서 동일한 DB 작업 중복 방지 */
function buildJobId(data: NotionJobData): string | undefined {
  if (data.type === 'create-db-item') {
    // 제목 속성에서 dedup 키 추출
    const titleProp = Object.entries(data.properties).find(
      ([, v]) => (v as Record<string, unknown>)?.['title'] != null,
    );
    if (titleProp) {
      const titleArr = (titleProp[1] as { title: Array<{ text: { content: string } }> }).title;
      const titleText = titleArr?.[0]?.text?.content ?? '';
      if (titleText) return `${data.sessionId}_create_${data.dataSourceId}_${titleText.slice(0, 40).toLowerCase().replace(/[^a-z0-9가-힣]/g, '_')}`;
    }
  }
  if (data.type === 'update-db-item') {
    return `${data.sessionId}_update_${data.pageId}`;
  }
  return undefined;
}

export async function enqueue(data: NotionJobData): Promise<void> {
  // 뷰 관련 job은 MCP 연결 실패를 감안해 재시도 없이 1회만 시도
  const viewJob = data.type === 'create-view' || data.type === 'update-view';
  const jobId = buildJobId(data);

  await notionQueue.add(data.type as any, data, {  // eslint-disable-line @typescript-eslint/no-explicit-any
    priority: JOB_PRIORITY[data.type],
    ...(viewJob ? { attempts: 1 } : {}),
    ...(jobId ? { jobId } : {}),  // BullMQ: 같은 jobId면 중복 추가 방지
  });
}
