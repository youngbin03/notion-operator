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

import type { MeetingEvent, ParsedCommand } from './events.js';

export type WsMeetingEventMessage = {
  type:  'meeting_event';
  event: MeetingEvent;
};

export type WsVoiceCommandMessage = {
  type:         'voice_command';
  commandId:    string;
  command:      ParsedCommand;
  originalText: string;
};

/** 큐 작업 완료/실패 시 서버 → 클라이언트 알림 */
export type WsNotionUpdateMessage = {
  type:   'notion_update';
  status: 'ok' | 'error';
  action: string;
  detail: string;
};

/** 회의 시작 시 페이지 생성 완료 알림 */
export type WsMeetingPageCreatedMessage = {
  type:    'meeting_page_created';
  pageId:  string;
  pageUrl: string;
};

/** 서버에서 auto-create로 DB ID가 변경된 경우 extension에 전파 */
import type { SavedWorkspaceConfig } from './workspace.js';
export type WsConfigUpdatedMessage = {
  type:   'config_updated';
  config: SavedWorkspaceConfig;
};

export type WsCommandResultMessage = {
  type:        'command_result';
  commandId?:  string;
  ok:          boolean;
  commandType: import('./events.js').CommandType;
  summary:     string;
  detail?:     string;
  error?:      string;
};

/** 회의 시작 시 예측 브리핑 */
export type WsBriefingMessage = {
  type:     'briefing';
  markdown: string;
  meta: {
    meetingCount: number;
    entityCount:  number;
  };
};

export type WebSocketMessage =
  | WsTranscriptMessage
  | WsStatusMessage
  | WsErrorMessage
  | WsMeetingEventMessage
  | WsVoiceCommandMessage
  | WsCommandResultMessage
  | WsNotionUpdateMessage
  | WsMeetingPageCreatedMessage
  | WsConfigUpdatedMessage
  | WsBriefingMessage;

// ── 회의 처리 API ────────────────────────────────────────────────

export interface WorkspaceConfig {
  teamMembers?: string[];
  kanbanDbId?:              string;
  kanbanDataSourceId?:      string;
  kanbanDbSchema?:          import('./workspace.js').DbSchema;
  actionItemsDbId?:         string;
  actionItemsDataSourceId?: string;
  actionItemsDbSchema?:     import('./workspace.js').DbSchema;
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
