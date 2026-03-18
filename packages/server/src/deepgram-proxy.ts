import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID } from 'crypto';
import type { WebSocketMessage } from '@notion-ai/shared';
import { TranscriptBuffer } from './services/transcription/buffer.js';
import type { ClassifiedEvent } from './services/ai/classifier.js';

const DEEPGRAM_URL =
  'wss://api.deepgram.com/v1/listen?' +
  new URLSearchParams({
    model:           'nova-3',
    language:        'ko',
    punctuate:       'true',
    diarize:         'true',
    encoding:        'linear16',
    sample_rate:     '16000',
    channels:        '1',
    interim_results: 'true',
    endpointing:     '300',
  }).toString();

// Deepgram Results 응답 타입
interface DeepgramResult {
  type: string;
  is_final?: boolean;
  start?: number;
  duration?: number;
  channel?: {
    alternatives?: {
      transcript: string;
      confidence: number;
      words?: { word: string; start: number; end: number; speaker?: number; confidence?: number }[];
    }[];
  };
}

export function createDeepgramProxy(port: number): WebSocketServer {
  const apiKey = process.env['DEEPGRAM_API_KEY'];
  if (!apiKey) {
    throw new Error('DEEPGRAM_API_KEY is required');
  }

  const wss = new WebSocketServer({ port });

  wss.on('connection', (client) => {
    console.log('[proxy] client connected');

    let dgReady = false;
    const pendingAudio: Buffer[] = [];

    // ── 세션별 TranscriptBuffer ──────────────────────────────────
    const buffer = new TranscriptBuffer((event: ClassifiedEvent) => {
      const meetingEvent = {
        id:            randomUUID(),
        type:          event.type,
        confidence:    event.confidence,
        extractedData: event.extractedData,
        rawText:       event.rawText,
        timestamp:     event.timestamp,
        status:        'pending' as const,
      };

      const msg: WebSocketMessage = { type: 'meeting_event', event: meetingEvent };
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify(msg));
      }
    });

    const dg = new WebSocket(DEEPGRAM_URL, {
      headers: { Authorization: `Token ${apiKey}` },
    });

    dg.on('open', () => {
      console.log('[deepgram] connected');
      dgReady = true;
      for (const chunk of pendingAudio) dg.send(chunk);
      pendingAudio.length = 0;
      const msg: WebSocketMessage = { type: 'status', status: 'ready' };
      client.send(JSON.stringify(msg));
    });

    dg.on('message', (data) => {
      const raw = JSON.parse(data.toString()) as DeepgramResult;
      if (raw.type !== 'Results') return;

      const alt       = raw.channel?.alternatives?.[0];
      const text      = alt?.transcript ?? '';
      if (!text) return;

      const speaker   = alt?.words?.[0]?.speaker ?? 0;
      const timestamp = Math.round((raw.start ?? 0) * 1000);

      const msg: WebSocketMessage = {
        type:       'transcript',
        is_final:   raw.is_final ?? false,
        speaker,
        text,
        timestamp,
        confidence: alt?.confidence ?? 0,
      };
      client.send(JSON.stringify(msg));

      // final transcript만 버퍼에 추가 (분류 대상)
      if (raw.is_final) {
        buffer.addSegment(text, speaker, timestamp);
        console.log(`[transcript] [S${speaker}] ${text}`);
      }
    });

    dg.on('error', (err) => {
      console.error('[deepgram] error:', err.message);
      const msg: WebSocketMessage = { type: 'error', message: err.message };
      client.send(JSON.stringify(msg));
    });

    dg.on('close', (code) => {
      console.log(`[deepgram] closed (${code})`);
      if (client.readyState === WebSocket.OPEN) client.close();
    });

    client.on('message', (data, isBinary) => {
      if (!isBinary) {
        // 텍스트 프레임 — 제어 메시지 (현재 무시, 필요 시 확장)
        return;
      }

      // 바이너리 프레임 — PCM 오디오
      const buf = data instanceof Buffer ? data : Buffer.from(data as ArrayBuffer);
      if (dgReady && dg.readyState === WebSocket.OPEN) {
        dg.send(buf);
      } else {
        // DG 연결 전 오디오 보관 (최대 10초분 ≈ 320KB)
        if (pendingAudio.reduce((s, b) => s + b.length, 0) < 320_000) {
          pendingAudio.push(buf);
        }
      }
    });

    client.on('close', () => {
      console.log('[proxy] client disconnected');
      // 세션 종료 시 마지막 텍스트 즉시 분류
      buffer.flush().catch(console.error).finally(() => buffer.destroy());
      if (dg.readyState === WebSocket.OPEN) {
        dg.send(JSON.stringify({ type: 'CloseStream' }));
        dg.close();
      }
    });

    client.on('error', (err) => {
      console.error('[proxy] client error:', err.message);
      buffer.destroy();
      dg.close();
    });
  });

  wss.on('listening', () => {
    console.log(`[proxy] WebSocket server listening on ws://localhost:${port}`);
  });

  return wss;
}
