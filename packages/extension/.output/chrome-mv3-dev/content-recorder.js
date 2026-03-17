var contentRecorder = (function() {
  "use strict";
  function defineContentScript(definition2) {
    return definition2;
  }
  const WS_URL = "ws://localhost:3001";
  const SAMPLE_RATE = 16e3;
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
  let mediaStream = null;
  let audioContext = null;
  let ws = null;
  let flushTimer = null;
  let pcmBuffer = [];
  let captureCleanup = null;
  async function startRecording() {
    if (mediaStream) return;
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
    });
    audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
    const source = audioContext.createMediaStreamSource(mediaStream);
    try {
      const blob = new Blob([PROCESSOR_CODE], { type: "application/javascript" });
      const blobUrl = URL.createObjectURL(blob);
      await audioContext.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);
      const worklet = new AudioWorkletNode(audioContext, "audio-processor");
      worklet.port.onmessage = (e) => {
        pcmBuffer.push(new Int16Array(e.data));
      };
      source.connect(worklet);
      captureCleanup = () => {
        source.disconnect();
        worklet.disconnect();
      };
      console.log("[recorder] AudioWorklet 사용");
    } catch {
      const proc = audioContext.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (e) => {
        const f32 = e.inputBuffer.getChannelData(0);
        const i16 = new Int16Array(f32.length);
        for (let i = 0; i < f32.length; i++) {
          const s = Math.max(-1, Math.min(1, f32[i]));
          i16[i] = s < 0 ? s * 32768 : s * 32767;
        }
        pcmBuffer.push(i16);
      };
      const silentGain = audioContext.createGain();
      silentGain.gain.value = 0;
      source.connect(proc);
      proc.connect(silentGain);
      silentGain.connect(audioContext.destination);
      captureCleanup = () => {
        source.disconnect();
        proc.disconnect();
        silentGain.disconnect();
      };
      console.log("[recorder] ScriptProcessorNode 폴백");
    }
    ws = new WebSocket(WS_URL);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      console.log("[recorder] WebSocket 연결됨");
      flushTimer = setInterval(() => {
        if (!ws || ws.readyState !== WebSocket.OPEN || pcmBuffer.length === 0) return;
        const total = pcmBuffer.reduce((s, b) => s + b.length, 0);
        const merged = new Int16Array(total);
        let off = 0;
        for (const chunk of pcmBuffer) {
          merged.set(chunk, off);
          off += chunk.length;
        }
        pcmBuffer = [];
        ws.send(merged.buffer);
      }, FLUSH_MS);
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === "transcript" && msg.text) {
          chrome.runtime.sendMessage({
            type: "TRANSCRIPT",
            isFinal: msg.is_final ?? false,
            speaker: msg.speaker ?? 0,
            text: msg.text,
            timestamp: msg.timestamp ?? 0,
            confidence: msg.confidence ?? 0
          }).catch(() => {
          });
        }
      } catch {
      }
    };
    ws.onerror = () => {
      chrome.runtime.sendMessage({
        type: "RECORDING_ERROR",
        error: "서버 연결 실패. ws://localhost:3001이 실행 중인지 확인하세요."
      }).catch(() => {
      });
      stopRecording();
    };
    ws.onclose = (ev) => {
      if (ev.code !== 1e3 && mediaStream) {
        chrome.runtime.sendMessage({ type: "RECORDING_ERROR", error: "서버 연결이 끊어졌습니다." }).catch(() => {
        });
      }
      stopRecording();
    };
  }
  function stopRecording() {
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
    captureCleanup == null ? void 0 : captureCleanup();
    captureCleanup = null;
    mediaStream == null ? void 0 : mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
    audioContext == null ? void 0 : audioContext.close().catch(() => {
    });
    audioContext = null;
    ws == null ? void 0 : ws.close();
    ws = null;
    pcmBuffer = [];
    console.log("[recorder] 녹음 중지");
  }
  const definition = defineContentScript({
    matches: ["<all_urls>"],
    main() {
      chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (message.type === "START_RECORDING") {
          startRecording().then(() => sendResponse({ ok: true })).catch((e) => {
            const name = e.name ?? "UnknownError";
            let error = `[${name}] ${e.message}`;
            if (name === "NotAllowedError") {
              error = "마이크 접근이 거부되었습니다.\n주소창 왼쪽 🔒 → 마이크 허용 후 다시 시도하세요.";
            } else if (name === "NotFoundError") {
              error = "마이크를 찾을 수 없습니다. 마이크가 연결돼 있는지 확인하세요.";
            }
            sendResponse({ ok: false, error });
          });
          return true;
        }
        if (message.type === "STOP_RECORDING") {
          stopRecording();
          sendResponse({ ok: true });
        }
      });
    }
  });
  function initPlugins() {
  }
  function print(method, ...args) {
    if (typeof args[0] === "string") method(`[wxt] ${args.shift()}`, ...args);
    else method("[wxt]", ...args);
  }
  const logger = {
    debug: (...args) => print(console.debug, ...args),
    log: (...args) => print(console.log, ...args),
    warn: (...args) => print(console.warn, ...args),
    error: (...args) => print(console.error, ...args)
  };
  const result = (() => {
    try {
      initPlugins();
    } catch (err) {
      logger.error(`Failed to initialize plugins for "${"content-recorder"}"`, err);
      throw err;
    }
    let result2;
    try {
      result2 = definition.main();
      if (result2 instanceof Promise) result2 = result2.catch((err) => {
        logger.error(`The unlisted script "${"content-recorder"}" crashed on startup!`, err);
        throw err;
      });
    } catch (err) {
      logger.error(`The unlisted script "${"content-recorder"}" crashed on startup!`, err);
      throw err;
    }
    return result2;
  })();
  return result;
})();
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiY29udGVudC1yZWNvcmRlci5qcyIsInNvdXJjZXMiOlsiLi4vLi4vLi4vLi4vbm9kZV9tb2R1bGVzLy5wbnBtL3d4dEAwLjIwLjE5X0B0eXBlcytub2RlQDIyLjE5LjE1X2ppdGlAMi42LjFfbGlnaHRuaW5nY3NzQDEuMzIuMF9yb2xsdXBANC41OS4wX3RzeEA0LjIxLjAvbm9kZV9tb2R1bGVzL3d4dC9kaXN0L3V0aWxzL2RlZmluZS1jb250ZW50LXNjcmlwdC5tanMiLCIuLi8uLi9lbnRyeXBvaW50cy9jb250ZW50LXJlY29yZGVyLnRzIl0sInNvdXJjZXNDb250ZW50IjpbIi8vI3JlZ2lvbiBzcmMvdXRpbHMvZGVmaW5lLWNvbnRlbnQtc2NyaXB0LnRzXG5mdW5jdGlvbiBkZWZpbmVDb250ZW50U2NyaXB0KGRlZmluaXRpb24pIHtcblx0cmV0dXJuIGRlZmluaXRpb247XG59XG4vLyNlbmRyZWdpb25cbmV4cG9ydCB7IGRlZmluZUNvbnRlbnRTY3JpcHQgfTtcbiIsImltcG9ydCB7IGRlZmluZUNvbnRlbnRTY3JpcHQgfSBmcm9tICd3eHQvdXRpbHMvZGVmaW5lLWNvbnRlbnQtc2NyaXB0JztcblxuLyoqXG4gKiBSZWNvcmRlciBDb250ZW50IFNjcmlwdFxuICpcbiAqIO2OmOydtOyngCjtg60pIOy7qO2FjeyKpO2KuOyXkOyEnCDsi6Ttlokg4oaSIGdldFVzZXJNZWRpYSgpIOq2jO2VnCDri6TsnbTslrzroZzqt7gg7KCV7IOBIO2RnOyLnFxuICogQmFja2dyb3VuZOuhnOu2gO2EsCBTVEFSVF9SRUNPUkRJTkcgLyBTVE9QX1JFQ09SRElORyDrqZTsi5zsp4Ag7IiY7IugXG4gKi9cblxuY29uc3QgV1NfVVJMID0gJ3dzOi8vbG9jYWxob3N0OjMwMDEnO1xuY29uc3QgU0FNUExFX1JBVEUgPSAxNjAwMDtcbmNvbnN0IEZMVVNIX01TID0gMjUwO1xuXG5jb25zdCBQUk9DRVNTT1JfQ09ERSA9IGBcbmNsYXNzIEF1ZGlvUHJvY2Vzc29yIGV4dGVuZHMgQXVkaW9Xb3JrbGV0UHJvY2Vzc29yIHtcbiAgcHJvY2VzcyhpbnB1dHMpIHtcbiAgICBjb25zdCBjaCA9IGlucHV0c1swXT8uWzBdO1xuICAgIGlmIChjaCkge1xuICAgICAgY29uc3QgaTE2ID0gbmV3IEludDE2QXJyYXkoY2gubGVuZ3RoKTtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgY2gubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgY29uc3QgcyA9IE1hdGgubWF4KC0xLCBNYXRoLm1pbigxLCBjaFtpXSkpO1xuICAgICAgICBpMTZbaV0gPSBzIDwgMCA/IHMgKiAweDgwMDAgOiBzICogMHg3RkZGO1xuICAgICAgfVxuICAgICAgdGhpcy5wb3J0LnBvc3RNZXNzYWdlKGkxNi5idWZmZXIsIFtpMTYuYnVmZmVyXSk7XG4gICAgfVxuICAgIHJldHVybiB0cnVlO1xuICB9XG59XG5yZWdpc3RlclByb2Nlc3NvcignYXVkaW8tcHJvY2Vzc29yJywgQXVkaW9Qcm9jZXNzb3IpO1xuYDtcblxubGV0IG1lZGlhU3RyZWFtOiBNZWRpYVN0cmVhbSB8IG51bGwgPSBudWxsO1xubGV0IGF1ZGlvQ29udGV4dDogQXVkaW9Db250ZXh0IHwgbnVsbCA9IG51bGw7XG5sZXQgd3M6IFdlYlNvY2tldCB8IG51bGwgPSBudWxsO1xubGV0IGZsdXNoVGltZXI6IFJldHVyblR5cGU8dHlwZW9mIHNldEludGVydmFsPiB8IG51bGwgPSBudWxsO1xubGV0IHBjbUJ1ZmZlcjogSW50MTZBcnJheVtdID0gW107XG5sZXQgY2FwdHVyZUNsZWFudXA6ICgoKSA9PiB2b2lkKSB8IG51bGwgPSBudWxsO1xuXG5hc3luYyBmdW5jdGlvbiBzdGFydFJlY29yZGluZygpOiBQcm9taXNlPHZvaWQ+IHtcbiAgaWYgKG1lZGlhU3RyZWFtKSByZXR1cm47XG5cbiAgLy8g7Y6Y7J207KeAIOy7qO2FjeyKpO2KuCDihpIgQ2hyb21l7J20IOyjvOyGjOywvSDsmIbsl5Ag7KCV7IOB7KCB7Jy866GcIOuniOydtO2BrCDqtoztlZwgVUkg7ZGc7IucXG4gIG1lZGlhU3RyZWFtID0gYXdhaXQgbmF2aWdhdG9yLm1lZGlhRGV2aWNlcy5nZXRVc2VyTWVkaWEoe1xuICAgIGF1ZGlvOiB7IGNoYW5uZWxDb3VudDogMSwgZWNob0NhbmNlbGxhdGlvbjogdHJ1ZSwgbm9pc2VTdXBwcmVzc2lvbjogdHJ1ZSB9LFxuICB9KTtcblxuICBhdWRpb0NvbnRleHQgPSBuZXcgQXVkaW9Db250ZXh0KHsgc2FtcGxlUmF0ZTogU0FNUExFX1JBVEUgfSk7XG4gIGNvbnN0IHNvdXJjZSA9IGF1ZGlvQ29udGV4dC5jcmVhdGVNZWRpYVN0cmVhbVNvdXJjZShtZWRpYVN0cmVhbSk7XG5cbiAgdHJ5IHtcbiAgICBjb25zdCBibG9iID0gbmV3IEJsb2IoW1BST0NFU1NPUl9DT0RFXSwgeyB0eXBlOiAnYXBwbGljYXRpb24vamF2YXNjcmlwdCcgfSk7XG4gICAgY29uc3QgYmxvYlVybCA9IFVSTC5jcmVhdGVPYmplY3RVUkwoYmxvYik7XG4gICAgYXdhaXQgYXVkaW9Db250ZXh0LmF1ZGlvV29ya2xldC5hZGRNb2R1bGUoYmxvYlVybCk7XG4gICAgVVJMLnJldm9rZU9iamVjdFVSTChibG9iVXJsKTtcblxuICAgIGNvbnN0IHdvcmtsZXQgPSBuZXcgQXVkaW9Xb3JrbGV0Tm9kZShhdWRpb0NvbnRleHQsICdhdWRpby1wcm9jZXNzb3InKTtcbiAgICB3b3JrbGV0LnBvcnQub25tZXNzYWdlID0gKGU6IE1lc3NhZ2VFdmVudDxBcnJheUJ1ZmZlcj4pID0+IHtcbiAgICAgIHBjbUJ1ZmZlci5wdXNoKG5ldyBJbnQxNkFycmF5KGUuZGF0YSkpO1xuICAgIH07XG4gICAgc291cmNlLmNvbm5lY3Qod29ya2xldCk7IC8vIGRlc3RpbmF0aW9uIOyXsOqysCDsl4bsnYwg4oCUIOyXkOy9lCDrsKnsp4BcbiAgICBjYXB0dXJlQ2xlYW51cCA9ICgpID0+IHsgc291cmNlLmRpc2Nvbm5lY3QoKTsgd29ya2xldC5kaXNjb25uZWN0KCk7IH07XG4gICAgY29uc29sZS5sb2coJ1tyZWNvcmRlcl0gQXVkaW9Xb3JrbGV0IOyCrOyaqScpO1xuICB9IGNhdGNoIHtcbiAgICAvLyBlc2xpbnQtZGlzYWJsZS1uZXh0LWxpbmUgQHR5cGVzY3JpcHQtZXNsaW50L25vLWRlcHJlY2F0ZWRcbiAgICBjb25zdCBwcm9jID0gYXVkaW9Db250ZXh0LmNyZWF0ZVNjcmlwdFByb2Nlc3Nvcig0MDk2LCAxLCAxKTtcbiAgICBwcm9jLm9uYXVkaW9wcm9jZXNzID0gKGUpID0+IHtcbiAgICAgIGNvbnN0IGYzMiA9IGUuaW5wdXRCdWZmZXIuZ2V0Q2hhbm5lbERhdGEoMCk7XG4gICAgICBjb25zdCBpMTYgPSBuZXcgSW50MTZBcnJheShmMzIubGVuZ3RoKTtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgZjMyLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IHMgPSBNYXRoLm1heCgtMSwgTWF0aC5taW4oMSwgZjMyW2ldKSk7XG4gICAgICAgIGkxNltpXSA9IHMgPCAwID8gcyAqIDB4ODAwMCA6IHMgKiAweDdGRkY7XG4gICAgICB9XG4gICAgICBwY21CdWZmZXIucHVzaChpMTYpO1xuICAgIH07XG4gICAgY29uc3Qgc2lsZW50R2FpbiA9IGF1ZGlvQ29udGV4dC5jcmVhdGVHYWluKCk7XG4gICAgc2lsZW50R2Fpbi5nYWluLnZhbHVlID0gMDtcbiAgICBzb3VyY2UuY29ubmVjdChwcm9jKTtcbiAgICBwcm9jLmNvbm5lY3Qoc2lsZW50R2Fpbik7XG4gICAgc2lsZW50R2Fpbi5jb25uZWN0KGF1ZGlvQ29udGV4dC5kZXN0aW5hdGlvbik7IC8vIGdhaW49MCDigJQg7JeQ7L2UIOuwqeyngFxuICAgIGNhcHR1cmVDbGVhbnVwID0gKCkgPT4geyBzb3VyY2UuZGlzY29ubmVjdCgpOyBwcm9jLmRpc2Nvbm5lY3QoKTsgc2lsZW50R2Fpbi5kaXNjb25uZWN0KCk7IH07XG4gICAgY29uc29sZS5sb2coJ1tyZWNvcmRlcl0gU2NyaXB0UHJvY2Vzc29yTm9kZSDtj7TrsLEnKTtcbiAgfVxuXG4gIHdzID0gbmV3IFdlYlNvY2tldChXU19VUkwpO1xuICB3cy5iaW5hcnlUeXBlID0gJ2FycmF5YnVmZmVyJztcblxuICB3cy5vbm9wZW4gPSAoKSA9PiB7XG4gICAgY29uc29sZS5sb2coJ1tyZWNvcmRlcl0gV2ViU29ja2V0IOyXsOqysOuQqCcpO1xuICAgIGZsdXNoVGltZXIgPSBzZXRJbnRlcnZhbCgoKSA9PiB7XG4gICAgICBpZiAoIXdzIHx8IHdzLnJlYWR5U3RhdGUgIT09IFdlYlNvY2tldC5PUEVOIHx8IHBjbUJ1ZmZlci5sZW5ndGggPT09IDApIHJldHVybjtcbiAgICAgIGNvbnN0IHRvdGFsID0gcGNtQnVmZmVyLnJlZHVjZSgocywgYikgPT4gcyArIGIubGVuZ3RoLCAwKTtcbiAgICAgIGNvbnN0IG1lcmdlZCA9IG5ldyBJbnQxNkFycmF5KHRvdGFsKTtcbiAgICAgIGxldCBvZmYgPSAwO1xuICAgICAgZm9yIChjb25zdCBjaHVuayBvZiBwY21CdWZmZXIpIHsgbWVyZ2VkLnNldChjaHVuaywgb2ZmKTsgb2ZmICs9IGNodW5rLmxlbmd0aDsgfVxuICAgICAgcGNtQnVmZmVyID0gW107XG4gICAgICB3cy5zZW5kKG1lcmdlZC5idWZmZXIpO1xuICAgIH0sIEZMVVNIX01TKTtcbiAgfTtcblxuICB3cy5vbm1lc3NhZ2UgPSAoZSkgPT4ge1xuICAgIGlmICh0eXBlb2YgZS5kYXRhICE9PSAnc3RyaW5nJykgcmV0dXJuO1xuICAgIHRyeSB7XG4gICAgICBjb25zdCBtc2cgPSBKU09OLnBhcnNlKGUuZGF0YSkgYXMge1xuICAgICAgICB0eXBlOiBzdHJpbmc7IGlzX2ZpbmFsPzogYm9vbGVhbjsgc3BlYWtlcj86IG51bWJlcjtcbiAgICAgICAgdGV4dD86IHN0cmluZzsgdGltZXN0YW1wPzogbnVtYmVyOyBjb25maWRlbmNlPzogbnVtYmVyO1xuICAgICAgfTtcbiAgICAgIGlmIChtc2cudHlwZSA9PT0gJ3RyYW5zY3JpcHQnICYmIG1zZy50ZXh0KSB7XG4gICAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHtcbiAgICAgICAgICB0eXBlOiAnVFJBTlNDUklQVCcsXG4gICAgICAgICAgaXNGaW5hbDogICAgbXNnLmlzX2ZpbmFsICAgPz8gZmFsc2UsXG4gICAgICAgICAgc3BlYWtlcjogICAgbXNnLnNwZWFrZXIgICAgPz8gMCxcbiAgICAgICAgICB0ZXh0OiAgICAgICBtc2cudGV4dCxcbiAgICAgICAgICB0aW1lc3RhbXA6ICBtc2cudGltZXN0YW1wICA/PyAwLFxuICAgICAgICAgIGNvbmZpZGVuY2U6IG1zZy5jb25maWRlbmNlID8/IDAsXG4gICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgIH1cbiAgICB9IGNhdGNoIHsgLyog66y07IucICovIH1cbiAgfTtcblxuICB3cy5vbmVycm9yID0gKCkgPT4ge1xuICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHtcbiAgICAgIHR5cGU6ICdSRUNPUkRJTkdfRVJST1InLFxuICAgICAgZXJyb3I6ICfshJzrsoQg7Jew6rKwIOyLpO2MqC4gd3M6Ly9sb2NhbGhvc3Q6MzAwMeydtCDsi6Ttlokg7KSR7J247KeAIO2ZleyduO2VmOyEuOyalC4nLFxuICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICBzdG9wUmVjb3JkaW5nKCk7XG4gIH07XG5cbiAgd3Mub25jbG9zZSA9IChldikgPT4ge1xuICAgIGlmIChldi5jb2RlICE9PSAxMDAwICYmIG1lZGlhU3RyZWFtKSB7XG4gICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdSRUNPUkRJTkdfRVJST1InLCBlcnJvcjogJ+yEnOuyhCDsl7DqsrDsnbQg64GK7Ja07KGM7Iq164uI64ukLicgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgIH1cbiAgICBzdG9wUmVjb3JkaW5nKCk7XG4gIH07XG59XG5cbmZ1bmN0aW9uIHN0b3BSZWNvcmRpbmcoKSB7XG4gIGlmIChmbHVzaFRpbWVyKSB7IGNsZWFySW50ZXJ2YWwoZmx1c2hUaW1lcik7IGZsdXNoVGltZXIgPSBudWxsOyB9XG4gIGNhcHR1cmVDbGVhbnVwPy4oKTtcbiAgY2FwdHVyZUNsZWFudXAgPSBudWxsO1xuICBtZWRpYVN0cmVhbT8uZ2V0VHJhY2tzKCkuZm9yRWFjaCgodCkgPT4gdC5zdG9wKCkpO1xuICBtZWRpYVN0cmVhbSA9IG51bGw7XG4gIGF1ZGlvQ29udGV4dD8uY2xvc2UoKS5jYXRjaCgoKSA9PiB7fSk7XG4gIGF1ZGlvQ29udGV4dCA9IG51bGw7XG4gIHdzPy5jbG9zZSgpO1xuICB3cyA9IG51bGw7XG4gIHBjbUJ1ZmZlciA9IFtdO1xuICBjb25zb2xlLmxvZygnW3JlY29yZGVyXSDrhbnsnYwg7KSR7KeAJyk7XG59XG5cbmV4cG9ydCBkZWZhdWx0IGRlZmluZUNvbnRlbnRTY3JpcHQoe1xuICBtYXRjaGVzOiBbJzxhbGxfdXJscz4nXSxcbiAgbWFpbigpIHtcbiAgICBjaHJvbWUucnVudGltZS5vbk1lc3NhZ2UuYWRkTGlzdGVuZXIoKG1lc3NhZ2UsIF9zZW5kZXIsIHNlbmRSZXNwb25zZSkgPT4ge1xuICAgICAgaWYgKG1lc3NhZ2UudHlwZSA9PT0gJ1NUQVJUX1JFQ09SRElORycpIHtcbiAgICAgICAgc3RhcnRSZWNvcmRpbmcoKVxuICAgICAgICAgIC50aGVuKCgpID0+IHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pKVxuICAgICAgICAgIC5jYXRjaCgoZTogRXJyb3IpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IG5hbWUgPSBlLm5hbWUgPz8gJ1Vua25vd25FcnJvcic7XG4gICAgICAgICAgICBsZXQgZXJyb3IgPSBgWyR7bmFtZX1dICR7ZS5tZXNzYWdlfWA7XG4gICAgICAgICAgICBpZiAobmFtZSA9PT0gJ05vdEFsbG93ZWRFcnJvcicpIHtcbiAgICAgICAgICAgICAgZXJyb3IgPSAn66eI7J207YGsIOygkeq3vOydtCDqsbDrtoDrkJjsl4jsirXri4jri6QuXFxu7KO87IaM7LC9IOyZvOyqvSDwn5SSIOKGkiDrp4jsnbTtgawg7ZeI7JqpIO2bhCDri6Tsi5wg7Iuc64+E7ZWY7IS47JqULic7XG4gICAgICAgICAgICB9IGVsc2UgaWYgKG5hbWUgPT09ICdOb3RGb3VuZEVycm9yJykge1xuICAgICAgICAgICAgICBlcnJvciA9ICfrp4jsnbTtgazrpbwg7LC+7J2EIOyImCDsl4bsirXri4jri6QuIOuniOydtO2BrOqwgCDsl7DqsrDrj7wg7J6I64qU7KeAIO2ZleyduO2VmOyEuOyalC4nO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvciB9KTtcbiAgICAgICAgICB9KTtcbiAgICAgICAgcmV0dXJuIHRydWU7XG4gICAgICB9XG4gICAgICBpZiAobWVzc2FnZS50eXBlID09PSAnU1RPUF9SRUNPUkRJTkcnKSB7XG4gICAgICAgIHN0b3BSZWNvcmRpbmcoKTtcbiAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICB9XG4gICAgfSk7XG4gIH0sXG59KTtcbiJdLCJuYW1lcyI6WyJkZWZpbml0aW9uIl0sIm1hcHBpbmdzIjoiOztBQUNBLFdBQVMsb0JBQW9CQSxhQUFZO0FBQ3hDLFdBQU9BO0FBQUEsRUFDUjtBQ01BLFFBQU0sU0FBUztBQUNmLFFBQU0sY0FBYztBQUNwQixRQUFNLFdBQVc7QUFFakIsUUFBTSxpQkFBaUI7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQWtCdkIsTUFBSSxjQUFrQztBQUN0QyxNQUFJLGVBQW9DO0FBQ3hDLE1BQUksS0FBdUI7QUFDM0IsTUFBSSxhQUFvRDtBQUN4RCxNQUFJLFlBQTBCLENBQUE7QUFDOUIsTUFBSSxpQkFBc0M7QUFFMUMsaUJBQWUsaUJBQWdDO0FBQzdDLFFBQUksWUFBYTtBQUdqQixrQkFBYyxNQUFNLFVBQVUsYUFBYSxhQUFhO0FBQUEsTUFDdEQsT0FBTyxFQUFFLGNBQWMsR0FBRyxrQkFBa0IsTUFBTSxrQkFBa0IsS0FBQTtBQUFBLElBQUssQ0FDMUU7QUFFRCxtQkFBZSxJQUFJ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RixRQUFRO0FBQUEsTUFBVztBQUFBLElBQ3JCO0FBRUEsT0FBRyxVQUFVLE1BQU07QUFDakIsYUFBTyxRQUFRLFlBQVk7QUFBQSxRQUN6QixNQUFNO0FBQUEsUUFDTixPQUFPO0FBQUEsTUFBQSxDQUNSLEVBQUUsTUFBTSxNQUFNO0FBQUEsTUFBQyxDQUFDO0FBQ2pCLG9CQUFBO0FBQUEsSUFDRjtBQUVBLE9BQUcsVUFBVSxDQUFDLE9BQU87QUFDbkIsVUFBSSxHQUFHLFNBQVMsT0FBUSxhQUFhO0FBQ25DLGVBQU8sUUFBUSxZQUFZLEVBQUUsTUFBTSxtQkFBbUIsT0FBTyxpQkFBQSxDQUFrQixFQUFFLE1BQU0sTUFBTTtBQUFBLFFBQUMsQ0FBQztBQUFBLE1BQ2pHO0FBQ0Esb0JBQUE7QUFBQSxJQUNGO0FBQUEsRUFDRjtBQUVBLFdBQVMsZ0JBQWdCO0FBQ3ZCLFFBQUksWUFBWTtBQUFFLG9CQUFjLFVBQVU7QUFBRyxtQkFBYTtBQUFBLElBQU07QUFDaEU7QUFDQSxxQkFBaUI7QUFDakIsK0NBQWEsWUFBWSxRQUFRLENBQUMsTUFBTSxFQUFFO0FBQzFDLGtCQUFjO0FBQ2QsaURBQWMsUUFBUSxNQUFNLE1BQU07QUFBQSxJQUFDO0FBQ25DLG1CQUFlO0FBQ2YsNkJBQUk7QUFDSixTQUFLO0FBQ0wsZ0JBQVksQ0FBQTtBQUNaLFlBQVEsSUFBSSxrQkFBa0I7QUFBQSxFQUNoQztBQUVBLFFBQUEsYUFBZSxvQkFBb0I7QUFBQSxJQUNqQyxTQUFTLENBQUMsWUFBWTtBQUFBLElBQ3RCLE9BQU87QUFDTCxhQUFPLFFBQVEsVUFBVSxZQUFZLENBQUMsU0FBUyxTQUFTLGlCQUFpQjtBQUN2RSxZQUFJLFFBQVEsU0FBUyxtQkFBbUI7QUFDdEMsMkJBQ0csS0FBSyxNQUFNLGFBQWEsRUFBRSxJQUFJLEtBQUEsQ0FBTSxDQUFDLEVBQ3JDLE1BQU0sQ0FBQyxNQUFhO0FBQ25CLGtCQUFNLE9BQU8sRUFBRSxRQUFRO0FBQ3ZCLGdCQUFJLFFBQVEsSUFBSSxJQUFJLEtBQUssRUFBRSxPQUFPO0FBQ2xDLGdCQUFJLFNBQVMsbUJBQW1CO0FBQzlCLHNCQUFRO0FBQUEsWUFDVixXQUFXLFNBQVMsaUJBQWlCO0FBQ25DLHNCQUFRO0FBQUEsWUFDVjtBQUNBLHlCQUFhLEVBQUUsSUFBSSxPQUFPLE1BQUEsQ0FBTztBQUFBLFVBQ25DLENBQUM7QUFDSCxpQkFBTztBQUFBLFFBQ1Q7QUFDQSxZQUFJLFFBQVEsU0FBUyxrQkFBa0I7QUFDckMsd0JBQUE7QUFDQSx1QkFBYSxFQUFFLElBQUksTUFBTTtBQUFBLFFBQzNCO0FBQUEsTUFDRixDQUFDO0FBQUEsSUFDSDtBQUFBLEVBQ0YsQ0FBQzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7IiwieF9nb29nbGVfaWdub3JlTGlzdCI6WzBdfQ==
contentRecorder;