import { defineBackground } from 'wxt/utils/define-background';

// ── 탭에 주입할 레코더 (self-contained) ─────────────────────────
function setupRecorderInTab() {
  if ((globalThis as { __recorderReady?: boolean }).__recorderReady) return;
  (globalThis as { __recorderReady?: boolean }).__recorderReady = true;

  const WS_URL = 'ws://localhost:3001';
  const SAMPLE_RATE = 16000;
  const FLUSH_MS = 250;
  const PROCESSOR_CODE = [
    'class AudioProcessor extends AudioWorkletProcessor {',
    '  process(inputs) {',
    '    const ch = inputs[0]?.[0];',
    '    if (ch) {',
    '      const i16 = new Int16Array(ch.length);',
    '      for (let i = 0; i < ch.length; i++) {',
    '        const s = Math.max(-1, Math.min(1, ch[i]));',
    '        i16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;',
    '      }',
    '      this.port.postMessage(i16.buffer, [i16.buffer]);',
    '    }',
    '    return true;',
    '  }',
    '}',
    "registerProcessor('audio-processor', AudioProcessor);",
  ].join('\n');

  let mediaStream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let ws: WebSocket | null = null;
  let flushTimer: ReturnType<typeof setInterval> | null = null;
  let pcmBuffer: Int16Array[] = [];
  let captureCleanup: (() => void) | null = null;

  async function startRecording(workspaceConfig?: unknown): Promise<void> {
    (globalThis as { __wsWorkspaceConfig?: unknown }).__wsWorkspaceConfig = workspaceConfig ?? null;
    if (mediaStream) return;
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
    const source = audioContext.createMediaStreamSource(mediaStream);

    try {
      const blob = new Blob([PROCESSOR_CODE], { type: 'application/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      await audioContext.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);
      const worklet = new AudioWorkletNode(audioContext, 'audio-processor');
      worklet.port.onmessage = (e: MessageEvent<ArrayBuffer>) => pcmBuffer.push(new Int16Array(e.data));
      source.connect(worklet);
      captureCleanup = () => { source.disconnect(); worklet.disconnect(); };
    } catch {
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      const proc = audioContext.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (e: AudioProcessingEvent) => {
        const f32 = e.inputBuffer.getChannelData(0);
        const i16 = new Int16Array(f32.length);
        for (let i = 0; i < f32.length; i++) {
          const s = Math.max(-1, Math.min(1, f32[i]));
          i16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        pcmBuffer.push(i16);
      };
      const silent = audioContext.createGain();
      silent.gain.value = 0;
      source.connect(proc); proc.connect(silent); silent.connect(audioContext.destination);
      captureCleanup = () => { source.disconnect(); proc.disconnect(); silent.disconnect(); };
    }

    ws = new WebSocket(WS_URL);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      flushTimer = setInterval(() => {
        if (!ws || ws.readyState !== WebSocket.OPEN || !pcmBuffer.length) return;
        const total = pcmBuffer.reduce((s, b) => s + b.length, 0);
        const out = new Int16Array(total);
        let off = 0;
        for (const c of pcmBuffer) { out.set(c, off); off += c.length; }
        pcmBuffer = [];
        ws.send(out.buffer);
      }, FLUSH_MS);

      // 워크스페이스 설정을 서버에 전달 (회의록 페이지 생성 트리거)
      if ((globalThis as { __wsWorkspaceConfig?: unknown }).__wsWorkspaceConfig) {
        ws.send(JSON.stringify({
          type:   'workspace_config',
          config: (globalThis as { __wsWorkspaceConfig?: unknown }).__wsWorkspaceConfig,
        }));
      }
    };
    ws.onmessage = (e: MessageEvent) => {
      if (typeof e.data !== 'string') return;
      try {
        const msg = JSON.parse(e.data) as {
          type: string; is_final?: boolean; speaker?: number;
          text?: string; timestamp?: number; confidence?: number;
          event?: unknown; config?: unknown;
          status?: string; action?: string; detail?: string;
          pageId?: string; pageUrl?: string;
        };
        if (msg.type === 'transcript' && msg.text) {
          chrome.runtime.sendMessage({
            type: 'TRANSCRIPT',
            isFinal: msg.is_final ?? false,
            speaker: msg.speaker ?? 0,
            text: msg.text,
            timestamp: msg.timestamp ?? 0,
            confidence: msg.confidence ?? 0,
          }).catch(() => {});
        } else if (msg.type === 'meeting_event' && msg.event) {
          chrome.runtime.sendMessage({
            type: 'MEETING_EVENT',
            event: msg.event,
          }).catch(() => {});
        } else if (msg.type === 'notion_update') {
          chrome.runtime.sendMessage({
            type:   'NOTION_UPDATE',
            status: msg.status,
            action: msg.action,
            detail: msg.detail,
          }).catch(() => {});
        } else if (msg.type === 'meeting_page_created') {
          chrome.runtime.sendMessage({
            type:    'MEETING_PAGE_CREATED',
            pageId:  msg.pageId,
            pageUrl: msg.pageUrl,
          }).catch(() => {});
        } else if (msg.type === 'config_updated' && msg.config) {
          // 서버에서 auto-create된 DB ID를 chrome.storage에 저장
          chrome.storage.local.set({ workspaceConfig: msg.config }).catch(() => {});
          chrome.runtime.sendMessage({
            type:   'CONFIG_UPDATED',
            config: msg.config,
          }).catch(() => {});
        }
      } catch { /**/ }
    };
    ws.onerror = () => {
      chrome.runtime.sendMessage({ type: 'RECORDING_ERROR', error: '서버 연결 실패 (ws://localhost:3001)' }).catch(() => {});
      stopRecording();
    };
    ws.onclose = (ev: CloseEvent) => {
      if (ev.code !== 1000 && mediaStream) {
        chrome.runtime.sendMessage({ type: 'RECORDING_ERROR', error: '서버 연결이 끊어졌습니다.' }).catch(() => {});
      }
      stopRecording();
    };
  }

  function stopRecording() {
    if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
    captureCleanup?.(); captureCleanup = null;
    mediaStream?.getTracks().forEach(t => t.stop()); mediaStream = null;
    audioContext?.close().catch(() => {}); audioContext = null;
    ws?.close(); ws = null; pcmBuffer = [];
  }

  chrome.runtime.onMessage.addListener((
    msg: { type: string; workspaceConfig?: unknown },
    _s: chrome.runtime.MessageSender,
    reply: (r: { ok: boolean; error?: string }) => void,
  ) => {
    if (msg.type === 'START_RECORDING') {
      startRecording(msg.workspaceConfig)
        .then(() => reply({ ok: true }))
        .catch((e: Error) => {
          let error = `[${e.name}] ${e.message}`;
          if (e.name === 'NotAllowedError') error = '마이크 권한이 필요합니다.\n주소창 🔒 → 마이크 → 허용';
          else if (e.name === 'NotFoundError') error = '마이크를 찾을 수 없습니다.';
          reply({ ok: false, error });
        });
      return true;
    }
    if (msg.type === 'STOP_RECORDING') { stopRecording(); reply({ ok: true }); }
  });
}

// ────────────────────────────────────────────────────────────────

export default defineBackground(() => {
  let cachedPageId: string | null = null;

  // ── 아이콘 클릭 → Side Panel 자동 열기 ─────────────────────────
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);

  // ── 메시지 라우팅 ────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    (async () => {
      switch (message.type) {

        case 'START_RECORDING': {
          const tabId: number | undefined = message.tabId;
          if (!tabId) { sendResponse({ ok: false, error: '탭 ID 없음' }); return; }
          try {
            await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func: setupRecorderInTab });
            const res = await chrome.tabs.sendMessage(tabId, {
              type: 'START_RECORDING',
              workspaceConfig: message.workspaceConfig,
            });
            sendResponse(res);
          } catch (e) { sendResponse({ ok: false, error: String(e) }); }
          break;
        }

        case 'STOP_RECORDING': {
          const tabId: number | undefined = message.tabId;
          if (!tabId) { sendResponse({ ok: false, error: '탭 ID 없음' }); return; }
          try {
            await chrome.tabs.sendMessage(tabId, { type: 'STOP_RECORDING' }).catch(() => {});
            sendResponse({ ok: true });
          } catch (e) { sendResponse({ ok: false, error: String(e) }); }
          break;
        }

        case 'TRANSCRIPT':
        case 'RECORDING_ERROR':
          // 주입된 스크립트의 sendMessage가 이미 sidepanel에 직접 도달함
          // 여기서 relay하면 sidepanel이 2번 수신함 → relay 제거
          sendResponse({ ok: true });
          break;

        case 'MEETING_EVENT':
          chrome.runtime.sendMessage({ type: 'MEETING_EVENT', event: message.event }).catch(() => {});
          sendResponse({ ok: true });
          break;

        case 'NOTION_UPDATE':
          chrome.runtime.sendMessage({
            type: 'NOTION_UPDATE', status: message.status, action: message.action, detail: message.detail,
          }).catch(() => {});
          sendResponse({ ok: true });
          break;

        case 'MEETING_PAGE_CREATED':
          chrome.runtime.sendMessage({
            type: 'MEETING_PAGE_CREATED', pageId: message.pageId, pageUrl: message.pageUrl,
          }).catch(() => {});
          sendResponse({ ok: true });
          break;

        case 'CONFIG_UPDATED':
          // 서버에서 auto-create된 DB ID → chrome.storage 업데이트
          if (message.config) {
            chrome.storage.local.set({ workspaceConfig: message.config }).catch(() => {});
          }
          sendResponse({ ok: true });
          break;

        case 'NOTION_PAGE_ID':
          cachedPageId = message.pageId;
          console.log('[bg] page_id:', cachedPageId, 'tab:', sender.tab?.id);
          chrome.runtime.sendMessage({ type: 'NOTION_PAGE_ID', pageId: message.pageId }).catch(() => {});
          sendResponse({ ok: true });
          break;

        case 'GET_PAGE_ID':
          sendResponse({ ok: true, pageId: cachedPageId });
          break;

        default:
          sendResponse({ ok: false, error: `unknown: ${message.type}` });
      }
    })();
    return true;
  });

  console.log('[background] started');
});
