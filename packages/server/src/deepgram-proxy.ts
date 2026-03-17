import { WebSocketServer, WebSocket } from 'ws';

const DEEPGRAM_URL =
  'wss://api.deepgram.com/v1/listen?' +
  new URLSearchParams({
    model: 'nova-2',
    language: 'ko',
    punctuate: 'true',
    diarize: 'true',
    encoding: 'linear16',
    sample_rate: '16000',
  }).toString();

export function createDeepgramProxy(port: number): WebSocketServer {
  const apiKey = process.env['DEEPGRAM_API_KEY'];
  if (!apiKey) {
    throw new Error('DEEPGRAM_API_KEY is required');
  }

  const wss = new WebSocketServer({ port });

  wss.on('connection', (client) => {
    console.log('[proxy] client connected');

    const dg = new WebSocket(DEEPGRAM_URL, {
      headers: { Authorization: `Token ${apiKey}` },
    });

    dg.on('open', () => {
      console.log('[deepgram] connected');
      client.send(JSON.stringify({ type: 'ready' }));
    });

    dg.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as {
        type: string;
        is_final?: boolean;
        channel?: { alternatives?: { transcript: string; confidence: number }[] };
        duration?: number;
      };

      if (msg.type !== 'Results') return;

      const transcript = msg.channel?.alternatives?.[0]?.transcript ?? '';
      if (!transcript) return;

      client.send(
        JSON.stringify({
          type: 'transcript',
          is_final: msg.is_final ?? false,
          transcript,
          confidence: msg.channel?.alternatives?.[0]?.confidence ?? 0,
        }),
      );

      if (msg.is_final) {
        console.log(`[transcript] ${transcript}`);
      }
    });

    dg.on('error', (err) => {
      console.error('[deepgram] error:', err.message);
      client.send(JSON.stringify({ type: 'error', message: err.message }));
    });

    dg.on('close', (code) => {
      console.log(`[deepgram] closed (${code})`);
      if (client.readyState === WebSocket.OPEN) client.close();
    });

    client.on('message', (data) => {
      if (dg.readyState === WebSocket.OPEN) {
        dg.send(data);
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
