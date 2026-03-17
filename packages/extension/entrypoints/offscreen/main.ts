/**
 * Offscreen Document — 마이크 오디오 캡처 및 WebSocket 전송
 *
 * 마이크 권한은 permission.html (탭)에서 이미 허용됨 →
 * 동일 origin(chrome-extension://)이므로 getUserMedia가 프롬프트 없이 성공.
 *
 * 에코 방지:
 *   - AudioWorklet: destination 연결 없음 (port.onmessage로 PCM 수신)
 *   - ScriptProcessorNode: gain=0인 silent sink를 통해 destination 연결
 *     (ScriptProcessorNode는 출력 연결 없으면 onaudioprocess 미발생)
 */

const WS_URL = 'ws://localhost:3001';
const SAMPLE_RATE = 16000;
const BUFFER_INTERVAL_MS = 250;

let mediaStream: MediaStream | null = null;
let audioContext: AudioContext | null = null;
let ws: WebSocket | null = null;
let flushTimer: ReturnType<typeof setInterval> | null = null;
let pcmBuffer: Int16Array[] = [];

const PROCESSOR_CODE = `
class AudioProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch) {
      const int16 = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
      }
      this.port.postMessage(int16.buffer, [int16.buffer]);
    }
    return true;
  }
}
registerProcessor('audio-processor', AudioProcessor);
`;

async function startRecording() {
  try {
    console.log('[offscreen] 녹음 시작');

    // 1) 마이크 스트림 — permission.html에서 이미 허용된 origin이므로 프롬프트 없음
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });

    // 2) AudioContext (16kHz — Deepgram 요구사항)
    audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
    const source = audioContext.createMediaStreamSource(mediaStream);

    // 3) WebSocket
    ws = new WebSocket(WS_URL);
    ws.binaryType = 'arraybuffer';
    ws.onopen  = () => console.log('[offscreen] WebSocket 연결됨');
    ws.onerror = (e) => console.error('[offscreen] WebSocket 오류', e);
    ws.onclose = () => console.log('[offscreen] WebSocket 닫힘');

    ws.onmessage = (e: MessageEvent) => {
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
      } catch { /* JSON 파싱 실패 무시 */ }
    };

    // 4) PCM 인코딩: AudioWorklet 우선, 실패 시 ScriptProcessorNode 폴백
    let captureCleanup: () => void;

    try {
      const blob = new Blob([PROCESSOR_CODE], { type: 'application/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      await audioContext.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const workletNode = new AudioWorkletNode(audioContext, 'audio-processor');
      workletNode.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
        pcmBuffer.push(new Int16Array(e.data));
      };
      // ✅ destination 연결 없음 — 에코/피드백 방지
      source.connect(workletNode);

      captureCleanup = () => { source.disconnect(); workletNode.disconnect(); };
      console.log('[offscreen] AudioWorklet 사용');
    } catch (workletErr) {
      console.warn('[offscreen] AudioWorklet 실패, ScriptProcessorNode 폴백:', workletErr);

      // eslint-disable-next-line @typescript-eslint/no-deprecated
      const processor = audioContext.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (e) => {
        const float32 = e.inputBuffer.getChannelData(0);
        const int16 = new Int16Array(float32.length);
        for (let i = 0; i < float32.length; i++) {
          const s = Math.max(-1, Math.min(1, float32[i]));
          int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        pcmBuffer.push(int16);
      };
      source.connect(processor);

      // ✅ ScriptProcessorNode는 출력 연결 필요 — gain=0 silent sink로 에코 방지
      const silentGain = audioContext.createGain();
      silentGain.gain.value = 0;
      processor.connect(silentGain);
      silentGain.connect(audioContext.destination);

      captureCleanup = () => { source.disconnect(); processor.disconnect(); silentGain.disconnect(); };
    }

    (globalThis as unknown as Record<string, unknown>).__captureCleanup = captureCleanup;

    // 5) 250ms마다 WebSocket으로 PCM 전송
    flushTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN || pcmBuffer.length === 0) return;
      const total = pcmBuffer.reduce((s, b) => s + b.length, 0);
      const merged = new Int16Array(total);
      let offset = 0;
      for (const chunk of pcmBuffer) { merged.set(chunk, offset); offset += chunk.length; }
      pcmBuffer = [];
      ws.send(merged.buffer);
    }, BUFFER_INTERVAL_MS);

  } catch (err) {
    console.error('[offscreen] 녹음 시작 실패:', err);
    chrome.runtime.sendMessage({ type: 'RECORDING_ERROR', error: String(err) }).catch(() => {});
  }
}

function stopRecording() {
  console.log('[offscreen] 녹음 중지');

  if (flushTimer !== null) { clearInterval(flushTimer); flushTimer = null; }

  const cleanup = (globalThis as unknown as Record<string, unknown>).__captureCleanup as (() => void) | undefined;
  cleanup?.();

  mediaStream?.getTracks().forEach((t) => t.stop());
  mediaStream = null;

  audioContext?.close().catch(() => {});
  audioContext = null;

  ws?.close();
  ws = null;

  pcmBuffer = [];
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'start-recording') startRecording();
  else if (message.type === 'stop-recording') stopRecording();
});
