import { WebSocketServer, WebSocket } from 'ws';
import type { WebSocketMessage } from '@notion-ai/shared';

const DEEPGRAM_URL =
  'wss://api.deepgram.com/v1/listen?' +
  new URLSearchParams({
    model: 'nova-3',
    language: 'ko',
    punctuate: 'true',
    diarize: 'true',
    encoding: 'linear16',
    sample_rate: '16000',
    channels: '1',
    interim_results: 'true',
    endpointing: '300',
  }).toString();

// Deepgram Results 응답 타입
interface DeepgramResult {
  type: string;
  is_final?: boolean;
  start?: number; // seconds from stream start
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

    // Deepgram 연결 전 도착한 오디오를 버퍼링 (드랍 방지)
    let dgReady = false;
    const pendingAudio: Buffer[] = [];

    const dg = new WebSocket(DEEPGRAM_URL, {
      headers: { Authorization: `Token ${apiKey}` },
    });

    dg.on('open', () => {
      console.log('[deepgram] connected');
      dgReady = true;
      // 버퍼된 오디오 일괄 전송
      for (const chunk of pendingAudio) dg.send(chunk);
      pendingAudio.length = 0;
      const msg: WebSocketMessage = { type: 'status', status: 'ready' };
      client.send(JSON.stringify(msg));
    });

    dg.on('message', (data) => {
      const raw = JSON.parse(data.toString()) as DeepgramResult;
      if (raw.type !== 'Results') return;

      const alt = raw.channel?.alternatives?.[0];
      const text = alt?.transcript ?? '';
      if (!text) return;

      // 화자 ID: 첫 번째 word의 speaker 값 (diarize=true일 때 포함)
      const speaker = alt?.words?.[0]?.speaker ?? 0;
      // 타임스탬프: 스트림 시작 기준 ms
      const timestamp = Math.round((raw.start ?? 0) * 1000);

      const msg: WebSocketMessage = {
        type: 'transcript',
        is_final: raw.is_final ?? false,
        speaker,
        text,
        timestamp,
        confidence: alt?.confidence ?? 0,
      };

      client.send(JSON.stringify(msg));

      if (raw.is_final) {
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

    client.on('message', (data) => {
      const buf = data instanceof Buffer ? data : Buffer.from(data as ArrayBuffer);
      if (dgReady && dg.readyState === WebSocket.OPEN) {
        dg.send(buf);
      } else {
        // DG 연결 전 오디오 보관 (최대 10초분 = 320KB)
        if (pendingAudio.reduce((s, b) => s + b.length, 0) < 320_000) {
          pendingAudio.push(buf);
        }
      }
    });

    client.on('close', () => {
      console.log('[proxy] client disconnected');
      if (dg.readyState === WebSocket.OPEN) {
        dg.send(JSON.stringify({ type: 'CloseStream' }));
        dg.close();
      }
    });

    client.on('error', (err) => {
      console.error('[proxy] client error:', err.message);
      dg.close();
    });
  });

  wss.on('listening', () => {
    console.log(`[proxy] WebSocket server listening on ws://localhost:${port}`);
  });

  return wss;
}
