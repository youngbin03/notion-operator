export interface TranscriptSegment {
  id: string;
  speaker: number;
  text: string;
  /** ms offset from recording start (Deepgram start * 1000) */
  timestamp: number;
  confidence: number;
  isFinal: boolean;
}

// ── WebSocket 메시지 유니온 ───────────────────────────────────────

export type WsTranscriptMessage = {
  type: 'transcript';
  is_final: boolean;
  speaker: number;
  text: string;
  timestamp: number;
  confidence: number;
};

export type WsStatusMessage = {
  type: 'status';
  status: 'ready' | 'connecting' | 'disconnected';
};

export type WsErrorMessage = {
  type: 'error';
  message: string;
};

import type { MeetingEvent } from './events.js';

export type WsMeetingEventMessage = {
  type:  'meeting_event';
  event: MeetingEvent;
};

export type WebSocketMessage =
  | WsTranscriptMessage
  | WsStatusMessage
  | WsErrorMessage
  | WsMeetingEventMessage;

// ── 회의 처리 API ────────────────────────────────────────────────

export interface WorkspaceConfig {
  kanbanDbId?: string;
  actionItemsDbId?: string;
  teamMembers?: string[];
}

export interface ProcessMeetingRequest {
  transcriptSegments: TranscriptSegment[];
  notionPageId: string;
  workspaceConfig?: WorkspaceConfig;
}

export interface ActionResult {
  type: string;
  status: 'ok' | 'error';
  detail: string;
  pageUrl?: string;
}

export interface ProcessMeetingResponse {
  ok: boolean;
  pageUrl?: string;
  actions: ActionResult[];
  summary: string;
  error?: string;
}
