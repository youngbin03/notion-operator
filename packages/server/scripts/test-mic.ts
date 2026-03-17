/**
 * Deepgram 실시간 전사 테스트 클라이언트
 *
 * 사전 준비:
 *   brew install sox
 *
 * 실행:
 *   # 서버를 먼저 실행한 뒤:
 *   DEEPGRAM_API_KEY=your_key npx tsx packages/server/scripts/test-mic.ts
 */

import { WebSocket } from 'ws';
import recorder from 'node-record-lpcm16';

const WS_URL = process.env['WS_URL'] ?? 'ws://localhost:3001';

console.log(`Connecting to ${WS_URL} ...`);

const ws = new WebSocket(WS_URL);

ws.on('open', () => {
  console.log('Connected to proxy. Waiting for Deepgram...');
});

ws.on('message', (data) => {
  const msg = JSON.parse(data.toString()) as {
    type: string;
    transcript?: string;
    is_final?: boolean;
    confidence?: number;
    message?: string;
  };

  switch (msg.type) {
    case 'ready': {
      console.log('Deepgram ready. Speak now...\n');
      startRecording();
      break;
    }
    case 'transcript': {
      const prefix = msg.is_final ? '✅' : '   ';
      process.stdout.write(`\r${prefix} ${msg.transcript ?? ''}`);
      if (msg.is_final) process.stdout.write('\n');
      break;
    }
    case 'error': {
      console.error('Error:', msg.message);
      break;
    }
  }
});

ws.on('error', (err) => {
  console.error('WebSocket error:', err.message);
  process.exit(1);
});

ws.on('close', () => {
  console.log('\nDisconnected.');
  process.exit(0);
});

function startRecording(): void {
  const rec = recorder.record({
    sampleRate: 16000,
    channels: 1,
    audioType: 'raw',
    recorder: 'sox',
  });

  rec.stream().on('data', (chunk: Buffer) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(chunk);
    }
  });

  rec.stream().on('error', (err: Error) => {
    console.error('Recording error:', err.message);
    console.error('Make sure sox is installed: brew install sox');
    ws.close();
  });

  process.on('SIGINT', () => {
    console.log('\nStopping...');
    rec.stop();
    ws.close();
  });
}
