import { defineContentScript } from 'wxt/utils/define-content-script';

/**
 * Recorder Content Script
 *
 * 페이지 컨텍스트에서 실행되므로 getUserMedia()가 정상 작동.
 * Chrome이 페이지의 마이크 권한 다이얼로그를 정상적으로 표시.
 */

const WS_URL = 'ws://localhost:3001';
const SAMPLE_RATE = 16000;
const FLUSH_MS = 250;

const PROCESSOR_CODE = `
class AudioProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch) {
      const i16 = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        i16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
      }
      this.port.postMessage(i16.buffer, [i16.buffer]);
    }
    return true;
  }
}
registerProcessor('audio-processor', AudioProcessor);
`;

// ── 녹음 상태 ────────────────────────────────────────────────────
let mediaStream: MediaStream | null = null;
let audioContext: AudioContext | null = null;
let ws: WebSocket | null = null;
let flushTimer: ReturnType<typeof setInterval> | null = null;
let pcmBuffer: Int16Array[] = [];
let captureCleanup: (() => void) | null = null;

async function startRecording(): Promise<void> {
  if (mediaStream) return; // 이미 녹음 중

  // 1) 마이크 — 페이지 컨텍스트이므로 정상 권한 다이얼로그 표시
  mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });

  // 2) AudioContext (16 kHz)
  audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
  const source = audioContext.createMediaStreamSource(mediaStream);

  // 3) PCM 인코딩
  try {
    const blob = new Blob([PROCESSOR_CODE], { type: 'application/javascript' });
    const blobUrl = URL.createObjectURL(blob);
    await audioContext.audioWorklet.addModule(blobUrl);
    URL.revokeObjectURL(blobUrl);

    const worklet = new AudioWorkletNode(audioContext, 'audio-processor');
    worklet.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
      pcmBuffer.push(new Int16Array(e.data));
    };
    // destination 연결 없음 — 에코 방지
    source.connect(worklet);
    captureCleanup = () => { source.disconnect(); worklet.disconnect(); };
    console.log('[recorder] AudioWorklet 사용');
  } catch {
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const proc = audioContext.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = (e) => {
      const f32 = e.inputBuffer.getChannelData(0);
      const i16 = new Int16Array(f32.length);
      for (let i = 0; i < f32.length; i++) {
        const s = Math.max(-1, Math.min(1, f32[i]));
        i16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
      }
      pcmBuffer.push(i16);
    };
    // ScriptProcessorNode는 출력 연결 필수 — gain=0 silent sink
    const silentGain = audioContext.createGain();
    silentGain.gain.value = 0;
    source.connect(proc);
    proc.connect(silentGain);
    silentGain.connect(audioContext.destination);
    captureCleanup = () => { source.disconnect(); proc.disconnect(); silentGain.disconnect(); };
    console.log('[recorder] ScriptProcessorNode 폴백');
  }

  // 4) WebSocket
  ws = new WebSocket(WS_URL);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    console.log('[recorder] WebSocket 연결됨');
    flushTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN || pcmBuffer.length === 0) return;
      const total = pcmBuffer.reduce((s, b) => s + b.length, 0);
      const merged = new Int16Array(total);
      let off = 0;
      for (const chunk of pcmBuffer) { merged.set(chunk, off); off += chunk.length; }
      pcmBuffer = [];
      ws.send(merged.buffer);
    }, FLUSH_MS);
  };

  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return;
    try {
      const msg = JSON.parse(e.data) as {
        type: string; is_final?: boolean; speaker?: number;
        text?: string; timestamp?: number; confidence?: number;
      };
      if (msg.type === 'transcript' && msg.text) {
        chrome.runtime.sendMessage({
          type: 'TRANSCRIPT',
          isFinal:    msg.is_final   ?? false,
          speaker:    msg.speaker    ?? 0,
          text:       msg.text,
          timestamp:  msg.timestamp  ?? 0,
          confidence: msg.confidence ?? 0,
        }).catch(() => {});
      }
    } catch { /* 무시 */ }
  };

  ws.onerror = () => {
    chrome.runtime.sendMessage({
      type: 'RECORDING_ERROR',
      error: '서버 연결 실패. ws://localhost:3001이 실행 중인지 확인하세요.',
    }).catch(() => {});
    stopRecording();
  };

  ws.onclose = (ev) => {
    if (ev.code !== 1000 && mediaStream) {
      chrome.runtime.sendMessage({ type: 'RECORDING_ERROR', error: '서버 연결이 끊어졌습니다.' }).catch(() => {});
    }
    stopRecording();
  };
}

function stopRecording() {
  if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
  captureCleanup?.();
  captureCleanup = null;
  mediaStream?.getTracks().forEach((t) => t.stop());
  mediaStream = null;
  audioContext?.close().catch(() => {});
  audioContext = null;
  ws?.close();
  ws = null;
  pcmBuffer = [];
  console.log('[recorder] 녹음 중지');
}

export default defineContentScript({
  matches: ['<all_urls>'],
  main() {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type === 'START_RECORDING') {
        startRecording()
          .then(() => sendResponse({ ok: true }))
          .catch((e: Error) => {
            const name = e.name ?? 'UnknownError';
            let error = `[${name}] ${e.message}`;
            if (name === 'NotAllowedError') {
              error = '마이크 접근이 거부되었습니다.\n브라우저 주소창 왼쪽의 🔒 아이콘을 클릭해 마이크를 허용해주세요.';
            } else if (name === 'NotFoundError') {
              error = '마이크를 찾을 수 없습니다. 마이크가 연결돼 있는지 확인하세요.';
            }
            sendResponse({ ok: false, error });
          });
        return true; // 비동기 sendResponse
      }

      if (message.type === 'STOP_RECORDING') {
        stopRecording();
        sendResponse({ ok: true });
      }
    });
  },
});
