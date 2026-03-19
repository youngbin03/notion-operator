// ── 회의 이벤트 유형 ──────────────────────────────────────────────

export type MeetingEventType =
  | 'STATUS_UPDATE'
  | 'ACTION_ITEM'
  | 'SCHEDULE'
  | 'ATTENDEE'
  | 'DISCUSSION'
  | 'REFERENCE'
  | 'NO_ACTION';

// ── 음성 명령 타입 ────────────────────────────────────────────────

export type CommandType =
  | 'query_and_display'  // 조회 후 회의록에 정리
  | 'move_items'         // 기존 항목 이동
  | 'create_items'       // 새 항목 생성
  | 'update_properties'  // 속성 변경
  | 'summarize'          // 현황 요약
  | 'navigate'           // 페이지 열기
  | 'fetch_page'         // 하위 페이지 내용 조회 후 회의록에 삽입
  | 'query_sub_db';      // 하위 페이지 내부 DB 조회

export interface FilterCondition {
  prop:      string;
  op?:       'equals' | 'not_equals' | 'contains'
           | 'after' | 'before' | 'on_or_after' | 'on_or_before'
           | 'date_range';   // value에 상대 키워드: today|this_week|next_week|this_month|overdue
  value?:    string;
  /** 의미 기반 필터 — CommandResolver가 statusFlow로 변환 */
  semantic?: 'not_done' | 'done' | 'in_progress' | 'not_started';
  /** 시간 기반 필터 — TemporalMeta 활용 (stale/recent/old) */
  temporal?: 'stale' | 'recent' | 'old';
}

export interface PropertyUpdate {
  prop:  string;
  value: string;
}

export interface CommandTarget {
  filter?: { prop: string; value: string };
  db?:     string;
}

export interface ParsedCommand {
  commandType:        CommandType;
  targetDb?:          string;
  filterConditions?:  FilterCondition[];
  items?:             string[];
  targetRelation?:    { prop: string; value: string };
  updates?:           PropertyUpdate[];
  targets?:           CommandTarget[];
  scope?:             Record<string, string>;
  groupBy?:           string;
  displayFormat?:     'table' | 'list' | 'summary';
  limit?:             number;
  sortBy?:            string;
  resetStatus?:       string;
  defaultProperties?: Record<string, string>;
  targetQuery?:       string;
  confidence:         number;
  ambiguous:          boolean;
  ambiguityReason?:   string;
}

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
