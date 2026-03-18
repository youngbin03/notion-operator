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
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        ws!.send(JSON.stringify({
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
          event?: unknown; config?: unknown; command?: unknown; originalText?: string;
          commandId?: string;
          status?: string; action?: string; detail?: string;
          pageId?: string; pageUrl?: string;
          ok?: boolean; commandType?: string; summary?: string; error?: string;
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
        } else if (msg.type === 'voice_command' && msg.command) {
          chrome.runtime.sendMessage({
            type:         'VOICE_COMMAND',
            commandId:    msg.commandId,
            command:      msg.command,
            originalText: msg.originalText ?? '',
          }).catch(() => {});
        } else if (msg.type === 'command_result') {
          chrome.runtime.sendMessage({
            type:        'COMMAND_RESULT',
            commandId:   (msg as { commandId?: string }).commandId,
            ok:          msg.ok ?? false,
            commandType: msg.commandType,
            summary:     msg.summary,
            error:       msg.error,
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
    msg: { type: string; workspaceConfig?: unknown; command?: unknown; commandId?: string },
    _s: chrome.runtime.MessageSender,
    reply: (r: { ok: boolean; error?: string }) => void,
  ) => {
    if (msg.type === 'EXECUTE_COMMAND' && msg.command) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'command_execute', commandId: msg.commandId, command: msg.command }));
      }
      reply({ ok: true });
      return;
    }
    if (msg.type === 'COMMAND_CANCEL') {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'command_cancel', commandId: msg.commandId }));
      }
      reply({ ok: true });
      return;
    }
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
    if (msg.type === 'STOP_RECORDING')    { console.log('[tab] STOP_RECORDING received'); stopRecording();  reply({ ok: true }); }
    if (msg.type === 'PAUSE_RECORDING')   {
      console.log('[tab] PAUSE_RECORDING received');
      if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
      reply({ ok: true });
    }
    if (msg.type === 'RESUME_RECORDING') {
      console.log('[tab] RESUME_RECORDING received');
      if (!flushTimer && ws !== null && ws.readyState === WebSocket.OPEN) {
        const wsRef = ws;
        flushTimer = setInterval(() => {
          if (wsRef.readyState !== WebSocket.OPEN || !pcmBuffer.length) return;
          const total = pcmBuffer.reduce((s, b) => s + b.length, 0);
          const out = new Int16Array(total);
          let off = 0;
          for (const c of pcmBuffer) { out.set(c, off); off += c.length; }
          pcmBuffer = [];
          wsRef.send(out.buffer);
        }, FLUSH_MS);
      }
      reply({ ok: true });
    }
  });
}

// ────────────────────────────────────────────────────────────────

export default defineBackground(() => {
  let cachedPageId: string | null = null;

  // ── 아이콘 클릭 → Side Panel 자동 열기 ─────────────────────────
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);

  // ── 탭 Content Script로 메시지 전송 헬퍼 ────────────────────────
  const sendToTab = (tabId: number, msg: unknown) => {
    chrome.tabs.sendMessage(tabId, msg).catch(() => {});
  };

  // ── 메시지 라우팅 ────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    (async () => {
      // tabId: 메시지에 명시된 값 우선, 없으면 sender.tab.id 사용
      const senderTabId = sender.tab?.id;

      switch (message.type) {

        case 'OPEN_SIDEPANEL': {
          const tabId = message.tabId ?? senderTabId;
          if (tabId) {
            await chrome.sidePanel.open({ tabId }).catch(console.error);
          }
          sendResponse({ ok: true });
          break;
        }

        case 'START_RECORDING': {
          const tabId: number | undefined = message.tabId;
          if (!tabId) { sendResponse({ ok: false, error: '탭 ID 없음' }); return; }
          try {
            await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func: setupRecorderInTab });
            const res = await chrome.tabs.sendMessage(tabId, {
              type: 'START_RECORDING',
              workspaceConfig: message.workspaceConfig,
            });

            if (res?.ok) {
              // session storage에 녹음 상태 저장 (오버레이 상태 복구용)
              await chrome.storage.session.set({
                isRecording:       true,
                isPaused:          false,
                recordingStartedAt: Date.now(),
              }).catch(() => {});

              // 탭의 Content Script (Overlay)에 브로드캐스트
              sendToTab(tabId, { type: 'RECORDING_STARTED' });

              // Side Panel에도 브로드캐스트
              chrome.runtime.sendMessage({ type: 'RECORDING_STARTED' }).catch(() => {});

              // Side Panel 닫기 (Chrome 116+: close() API, fallback: setOptions disabled)
              try {
                const sp = chrome.sidePanel as typeof chrome.sidePanel & {
                  close?: (options: { tabId: number }) => Promise<void>;
                };
                if (typeof sp.close === 'function') {
                  await sp.close({ tabId }).catch(() => {});
                } else {
                  await chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
                  // 녹음 종료 후 다시 활성화할 수 있도록 재활성화는 STOP_RECORDING에서 처리
                }
              } catch { /* 패널 닫기 실패 → 무시 */ }
            }

            sendResponse(res);
          } catch (e) { sendResponse({ ok: false, error: String(e) }); }
          break;
        }

        case 'STOP_RECORDING': {
          const tabId: number | undefined = message.tabId ?? senderTabId;
          console.log('[bg] STOP_RECORDING received, tabId:', tabId, 'senderTabId:', senderTabId);
          if (!tabId) { sendResponse({ ok: false, error: '탭 ID 없음' }); return; }
          try {
            console.log('[bg] forwarding STOP_RECORDING to tab', tabId);
            await chrome.tabs.sendMessage(tabId, { type: 'STOP_RECORDING' }).catch((e) => {
              console.warn('[bg] failed to forward STOP_RECORDING to tab:', e);
            });

            // session storage 초기화
            await chrome.storage.session.remove(
              ['isRecording', 'isPaused', 'recordingStartedAt'],
            ).catch(() => {});

            // 오버레이에 브로드캐스트
            sendToTab(tabId, { type: 'RECORDING_STOPPED' });

            // Side Panel에도 브로드캐스트
            chrome.runtime.sendMessage({ type: 'RECORDING_STOPPED' }).catch(() => {});

            // Side Panel 재활성화 (START_RECORDING에서 setOptions로 비활성화했을 경우 복원)
            await chrome.sidePanel.setOptions({ tabId, enabled: true }).catch(() => {});

            // Side Panel 자동 열기
            await chrome.sidePanel.open({ tabId }).catch(() => {});

            console.log('[bg] STOP_RECORDING done, broadcasted RECORDING_STOPPED');
            sendResponse({ ok: true });
          } catch (e) { sendResponse({ ok: false, error: String(e) }); }
          break;
        }

        case 'PAUSE_RECORDING': {
          const tabId: number | undefined = message.tabId ?? senderTabId;
          console.log('[bg] PAUSE_RECORDING received, tabId:', tabId);
          if (!tabId) { sendResponse({ ok: false, error: '탭 ID 없음' }); return; }
          console.log('[bg] forwarding PAUSE_RECORDING to tab', tabId);
          await chrome.tabs.sendMessage(tabId, { type: 'PAUSE_RECORDING' }).catch((e) => {
            console.warn('[bg] failed to forward PAUSE_RECORDING to tab:', e);
          });
          await chrome.storage.session.set({ isPaused: true }).catch(() => {});
          sendResponse({ ok: true });
          break;
        }

        case 'RESUME_RECORDING': {
          const tabId: number | undefined = message.tabId ?? senderTabId;
          console.log('[bg] RESUME_RECORDING received, tabId:', tabId);
          if (!tabId) { sendResponse({ ok: false, error: '탭 ID 없음' }); return; }
          console.log('[bg] forwarding RESUME_RECORDING to tab', tabId);
          await chrome.tabs.sendMessage(tabId, { type: 'RESUME_RECORDING' }).catch((e) => {
            console.warn('[bg] failed to forward RESUME_RECORDING to tab:', e);
          });
          await chrome.storage.session.set({ isPaused: false }).catch(() => {});
          sendResponse({ ok: true });
          break;
        }

        case 'TRANSCRIPT':
        case 'RECORDING_ERROR':
          // 주입된 스크립트의 sendMessage가 이미 sidepanel에 직접 도달함
          // relay하면 sidepanel이 2번 수신 → relay 제거
          sendResponse({ ok: true });
          break;

        case 'VOICE_COMMAND': {
          // tab injected recorder → overlay content script + sidepanel 릴레이
          const tabId = message.tabId ?? senderTabId;
          if (tabId) sendToTab(tabId, {
            type:         'VOICE_COMMAND',
            commandId:    message.commandId,
            command:      message.command,
            originalText: message.originalText,
          });
          chrome.runtime.sendMessage({
            type:         'VOICE_COMMAND',
            commandId:    message.commandId,
            command:      message.command,
            originalText: message.originalText,
          }).catch(() => {});
          sendResponse({ ok: true });
          break;
        }

        case 'EXECUTE_COMMAND': {
          // overlay → tab의 injected recorder → WS 서버
          const tabId = message.tabId ?? senderTabId;
          if (tabId) sendToTab(tabId, { type: 'EXECUTE_COMMAND', commandId: message.commandId, command: message.command });
          sendResponse({ ok: true });
          break;
        }

        case 'COMMAND_CANCEL': {
          // overlay → tab의 injected recorder → WS 서버
          const tabId = message.tabId ?? senderTabId;
          if (tabId) sendToTab(tabId, { type: 'COMMAND_CANCEL', commandId: message.commandId });
          sendResponse({ ok: true });
          break;
        }

        case 'COMMAND_RESULT': {
          // tab injected recorder → overlay + sidepanel
          const tabId = message.tabId ?? senderTabId;
          if (tabId) sendToTab(tabId, {
            type:        'COMMAND_RESULT',
            commandId:   message.commandId,
            ok:          message.ok,
            commandType: message.commandType,
            summary:     message.summary,
            error:       message.error,
          });
          chrome.runtime.sendMessage({
            type:        'COMMAND_RESULT',
            commandId:   message.commandId,
            ok:          message.ok,
            commandType: message.commandType,
            summary:     message.summary,
            error:       message.error,
          }).catch(() => {});
          sendResponse({ ok: true });
          break;
        }

        case 'MEETING_EVENT': {
          // Side Panel 릴레이
          chrome.runtime.sendMessage({ type: 'MEETING_EVENT', event: message.event }).catch(() => {});
          // 오버레이 릴레이 (senderTabId 또는 message.tabId)
          const tabId = message.tabId ?? senderTabId;
          if (tabId) sendToTab(tabId, { type: 'MEETING_EVENT', event: message.event });
          sendResponse({ ok: true });
          break;
        }

        case 'NOTION_UPDATE': {
          chrome.runtime.sendMessage({
            type: 'NOTION_UPDATE', status: message.status,
            action: message.action, detail: message.detail,
          }).catch(() => {});
          const tabId = message.tabId ?? senderTabId;
          if (tabId) sendToTab(tabId, {
            type: 'NOTION_UPDATE', status: message.status,
            action: message.action, detail: message.detail,
          });
          sendResponse({ ok: true });
          break;
        }

        case 'MEETING_PAGE_CREATED':
          // 패널이 닫혀 있어도 잃지 않도록 session storage에 저장
          await chrome.storage.session.set({
            meetingPageId:  message.pageId,
            meetingPageUrl: message.pageUrl,
          }).catch(() => {});
          chrome.runtime.sendMessage({
            type: 'MEETING_PAGE_CREATED', pageId: message.pageId, pageUrl: message.pageUrl,
          }).catch(() => {});
          sendResponse({ ok: true });
          break;

        case 'CONFIG_UPDATED':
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
