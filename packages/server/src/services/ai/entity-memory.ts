import Anthropic from '@anthropic-ai/sdk';
import IORedis from 'ioredis';

// ── Redis 싱글턴 ──────────────────────────────────────────────────

let _redis: IORedis | null = null;

function redis(): IORedis {
  if (!_redis) {
    _redis = new IORedis(process.env['REDIS_URL'] ?? 'redis://localhost:6379', {
      maxRetriesPerRequest: 1,
      lazyConnect: true,
    });
    _redis.on('error', (e) => console.warn('[entity-memory] Redis 오류:', e.message));
  }
  return _redis;
}

// ── 타입 ────────────────────────────────────────────────────────

/** 회의에서 추출된 단일 엔티티 이벤트 */
export interface EntityEvent {
  /** 엔티티 이름 (인물, 태스크, 프로젝트 등) */
  entity:    string;
  /** 이벤트 유형 */
  type:      'status_change' | 'action_assigned' | 'decision' | 'mention' | 'schedule';
  /** 이벤트 요약 (한 줄) */
  summary:   string;
  /** 관련 인물 */
  people?:   string[];
  /** 날짜/마감일 (있으면) */
  date?:     string;
}

/** 한 회의의 엔티티 기록 */
export interface MeetingEntityRecord {
  /** 회의 날짜 (ISO date: YYYY-MM-DD) */
  meetingDate:  string;
  /** 회의 페이지 ID (있으면) */
  meetingPageId?: string;
  /** 추출된 이벤트 목록 */
  events:       EntityEvent[];
  /** 참석자 목록 */
  speakers:     string[];
  /** 회의 시간 (초) */
  duration?:    number;
}

/** 프로젝트 전체 엔티티 히스토리 */
export interface EntityHistory {
  /** 프로젝트 페이지 ID */
  projectPageId: string;
  /** 최근 회의 기록 (최대 MAX_MEETINGS개) */
  meetings:      MeetingEntityRecord[];
  /** 마지막 업데이트 시각 (ISO) */
  updatedAt:     string;
}

// ── 상수 ────────────────────────────────────────────────────────

const REDIS_PREFIX = 'entity-history:';
const REDIS_TTL    = 60 * 60 * 24 * 30; // 30일
const MAX_MEETINGS = 20;                  // 최근 20회 보관
const EXTRACTOR_MODEL = 'claude-haiku-4-5-20251001';

// ── 엔티티 추출 (Haiku) ──────────────────────────────────────────

const EXTRACT_SYSTEM = `너는 회의 요약에서 핵심 엔티티와 이벤트를 추출하는 AI다.
회의 요약을 분석하여 아래 JSON 배열로 반환하라.

각 이벤트:
{
  "entity": "엔티티 이름 (태스크명, 프로젝트명, 시스템명 등)",
  "type": "status_change | action_assigned | decision | mention | schedule",
  "summary": "한 줄 요약",
  "people": ["관련자1", "관련자2"],
  "date": "YYYY-MM-DD 또는 null"
}

규칙:
- 구체적 엔티티만 추출 (일반적인 "회의", "논의" 등은 제외)
- status_change: 상태가 변경된 항목 (완료, 시작, 보류 등)
- action_assigned: 구체적 할 일이 배정된 경우
- decision: 결정 사항
- mention: 중요 언급 (상태변경/결정이 아닌 참조)
- schedule: 일정/마감일 관련
- 최대 15개까지만 추출
- JSON 배열만 반환 (다른 텍스트 없음)`;

/**
 * 회의 요약에서 엔티티 이벤트를 추출 (Haiku 호출)
 * 실패 시 빈 배열 반환 (non-critical)
 */
export async function extractEntities(summaryText: string): Promise<EntityEvent[]> {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey || !summaryText.trim()) return [];

  try {
    const client = new Anthropic({ apiKey });
    const response = await client.messages.create({
      model:      EXTRACTOR_MODEL,
      max_tokens: 1024,
      system:     EXTRACT_SYSTEM,
      messages:   [{ role: 'user', content: summaryText }],
    });

    let text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();

    // Haiku가 ```json 코드블록으로 감쌀 수 있음 → 제거
    if (text.startsWith('```')) {
      text = text.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
    }

    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];

    const events: EntityEvent[] = [];
    for (const raw of parsed.slice(0, 15)) {
      const e = raw as Record<string, unknown>;
      const entity  = String(e['entity'] ?? '');
      const summary = String(e['summary'] ?? '');
      if (!entity || !summary) continue;

      const typeStr = String(e['type'] ?? 'mention');
      const type: EntityEvent['type'] =
        (['status_change', 'action_assigned', 'decision', 'mention', 'schedule'] as const)
          .find((t) => t === typeStr) ?? 'mention';

      const ev: EntityEvent = { entity, type, summary };
      if (Array.isArray(e['people'])) ev.people = (e['people'] as unknown[]).map(String);
      if (typeof e['date'] === 'string') ev.date = e['date'];
      events.push(ev);
    }
    return events;
  } catch (err) {
    console.warn('[entity-memory] 엔티티 추출 실패 (non-critical):', String(err));
    return [];
  }
}

// ── Redis 저장/조회 ─────────────────────────────────────────────

/** 프로젝트의 엔티티 히스토리 로드 */
export async function loadEntityHistory(projectPageId: string): Promise<EntityHistory | null> {
  try {
    const raw = await redis().get(REDIS_PREFIX + projectPageId);
    if (!raw) return null;
    return JSON.parse(raw) as EntityHistory;
  } catch {
    return null;
  }
}

/** 새 회의 기록을 엔티티 히스토리에 추가 */
export async function appendMeetingRecord(
  projectPageId: string,
  record:        MeetingEntityRecord,
): Promise<void> {
  try {
    const existing = await loadEntityHistory(projectPageId);
    const history: EntityHistory = existing ?? {
      projectPageId,
      meetings:  [],
      updatedAt: '',
    };

    history.meetings.push(record);
    // 최신 MAX_MEETINGS개만 유지
    if (history.meetings.length > MAX_MEETINGS) {
      history.meetings = history.meetings.slice(-MAX_MEETINGS);
    }
    history.updatedAt = new Date().toISOString();

    await redis().set(
      REDIS_PREFIX + projectPageId,
      JSON.stringify(history),
      'EX',
      REDIS_TTL,
    );
    console.log(
      `[entity-memory] 저장: ${projectPageId} ` +
      `(${record.events.length}개 이벤트, 총 ${history.meetings.length}회 회의)`,
    );
  } catch (err) {
    console.warn('[entity-memory] 저장 실패 (non-critical):', String(err));
  }
}
