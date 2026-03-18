// ── 회의 이벤트 유형 ──────────────────────────────────────────────

export type MeetingEventType =
  | 'STATUS_UPDATE'
  | 'ACTION_ITEM'
  | 'SCHEDULE'
  | 'ATTENDEE'
  | 'DISCUSSION'
  | 'REFERENCE'
  | 'NO_ACTION';

// ── 이벤트 상태 ───────────────────────────────────────────────────

export type EventStatus = 'pending' | 'confirmed' | 'dismissed' | 'executing' | 'done' | 'error';

// ── 이벤트 액션 ───────────────────────────────────────────────────

export type EventAction = 'confirm' | 'edit' | 'dismiss';

// ── MeetingEvent ─────────────────────────────────────────────────

export interface MeetingEvent {
  id:            string;
  type:          MeetingEventType;
  confidence:    number;
  extractedData: Record<string, unknown>;
  rawText:       string;
  timestamp:     number;
  status:        EventStatus;
}
