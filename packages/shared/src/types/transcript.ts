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

export type WebSocketMessage = WsTranscriptMessage | WsStatusMessage | WsErrorMessage;
