var recorder = (function() {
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
              error = "마이크 접근이 거부되었습니다.\n브라우저 주소창 왼쪽의 🔒 아이콘을 클릭해 마이크를 허용해주세요.";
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
      logger.error(`Failed to initialize plugins for "${"recorder"}"`, err);
      throw err;
    }
    let result2;
    try {
      result2 = definition.main();
      if (result2 instanceof Promise) result2 = result2.catch((err) => {
        logger.error(`The unlisted script "${"recorder"}" crashed on startup!`, err);
        throw err;
      });
    } catch (err) {
      logger.error(`The unlisted script "${"recorder"}" crashed on startup!`, err);
      throw err;
    }
    return result2;
  })();
  return result;
})();
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoicmVjb3JkZXIuanMiLCJzb3VyY2VzIjpbIi4uLy4uLy4uLy4uL25vZGVfbW9kdWxlcy8ucG5wbS93eHRAMC4yMC4xOV9AdHlwZXMrbm9kZUAyMi4xOS4xNV9qaXRpQDIuNi4xX2xpZ2h0bmluZ2Nzc0AxLjMyLjBfcm9sbHVwQDQuNTkuMF90c3hANC4yMS4wL25vZGVfbW9kdWxlcy93eHQvZGlzdC91dGlscy9kZWZpbmUtY29udGVudC1zY3JpcHQubWpzIiwiLi4vLi4vZW50cnlwb2ludHMvcmVjb3JkZXIvaW5kZXgudHMiXSwic291cmNlc0NvbnRlbnQiOlsiLy8jcmVnaW9uIHNyYy91dGlscy9kZWZpbmUtY29udGVudC1zY3JpcHQudHNcbmZ1bmN0aW9uIGRlZmluZUNvbnRlbnRTY3JpcHQoZGVmaW5pdGlvbikge1xuXHRyZXR1cm4gZGVmaW5pdGlvbjtcbn1cbi8vI2VuZHJlZ2lvblxuZXhwb3J0IHsgZGVmaW5lQ29udGVudFNjcmlwdCB9O1xuIiwiaW1wb3J0IHsgZGVmaW5lQ29udGVudFNjcmlwdCB9IGZyb20gJ3d4dC91dGlscy9kZWZpbmUtY29udGVudC1zY3JpcHQnO1xuXG4vKipcbiAqIFJlY29yZGVyIENvbnRlbnQgU2NyaXB0XG4gKlxuICog7Y6Y7J207KeAIOy7qO2FjeyKpO2KuOyXkOyEnCDsi6TtlonrkJjrr4DroZwgZ2V0VXNlck1lZGlhKCnqsIAg7KCV7IOBIOyekeuPmS5cbiAqIENocm9tZeydtCDtjpjsnbTsp4DsnZgg66eI7J207YGsIOq2jO2VnCDri6TsnbTslrzroZzqt7jrpbwg7KCV7IOB7KCB7Jy866GcIO2RnOyLnC5cbiAqL1xuXG5jb25zdCBXU19VUkwgPSAnd3M6Ly9sb2NhbGhvc3Q6MzAwMSc7XG5jb25zdCBTQU1QTEVfUkFURSA9IDE2MDAwO1xuY29uc3QgRkxVU0hfTVMgPSAyNTA7XG5cbmNvbnN0IFBST0NFU1NPUl9DT0RFID0gYFxuY2xhc3MgQXVkaW9Qcm9jZXNzb3IgZXh0ZW5kcyBBdWRpb1dvcmtsZXRQcm9jZXNzb3Ige1xuICBwcm9jZXNzKGlucHV0cykge1xuICAgIGNvbnN0IGNoID0gaW5wdXRzWzBdPy5bMF07XG4gICAgaWYgKGNoKSB7XG4gICAgICBjb25zdCBpMTYgPSBuZXcgSW50MTZBcnJheShjaC5sZW5ndGgpO1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjaC5sZW5ndGg7IGkrKykge1xuICAgICAgICBjb25zdCBzID0gTWF0aC5tYXgoLTEsIE1hdGgubWluKDEsIGNoW2ldKSk7XG4gICAgICAgIGkxNltpXSA9IHMgPCAwID8gcyAqIDB4ODAwMCA6IHMgKiAweDdGRkY7XG4gICAgICB9XG4gICAgICB0aGlzLnBvcnQucG9zdE1lc3NhZ2UoaTE2LmJ1ZmZlciwgW2kxNi5idWZmZXJdKTtcbiAgICB9XG4gICAgcmV0dXJuIHRydWU7XG4gIH1cbn1cbnJlZ2lzdGVyUHJvY2Vzc29yKCdhdWRpby1wcm9jZXNzb3InLCBBdWRpb1Byb2Nlc3Nvcik7XG5gO1xuXG4vLyDilIDilIAg64W57J2MIOyDge2DnCDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIBcbmxldCBtZWRpYVN0cmVhbTogTWVkaWFTdHJlYW0gfCBudWxsID0gbnVsbDtcbmxldCBhdWRpb0NvbnRleHQ6IEF1ZGlvQ29udGV4dCB8IG51bGwgPSBudWxsO1xubGV0IHdzOiBXZWJTb2NrZXQgfCBudWxsID0gbnVsbDtcbmxldCBmbHVzaFRpbWVyOiBSZXR1cm5UeXBlPHR5cGVvZiBzZXRJbnRlcnZhbD4gfCBudWxsID0gbnVsbDtcbmxldCBwY21CdWZmZXI6IEludDE2QXJyYXlbXSA9IFtdO1xubGV0IGNhcHR1cmVDbGVhbnVwOiAoKCkgPT4gdm9pZCkgfCBudWxsID0gbnVsbDtcblxuYXN5bmMgZnVuY3Rpb24gc3RhcnRSZWNvcmRpbmcoKTogUHJvbWlzZTx2b2lkPiB7XG4gIGlmIChtZWRpYVN0cmVhbSkgcmV0dXJuOyAvLyDsnbTrr7gg64W57J2MIOykkVxuXG4gIC8vIDEpIOuniOydtO2BrCDigJQg7Y6Y7J207KeAIOy7qO2FjeyKpO2KuOydtOuvgOuhnCDsoJXsg4Eg6raM7ZWcIOuLpOydtOyWvOuhnOq3uCDtkZzsi5xcbiAgbWVkaWFTdHJlYW0gPSBhd2FpdCBuYXZpZ2F0b3IubWVkaWFEZXZpY2VzLmdldFVzZXJNZWRpYSh7XG4gICAgYXVkaW86IHsgY2hhbm5lbENvdW50OiAxLCBlY2hvQ2FuY2VsbGF0aW9uOiB0cnVlLCBub2lzZVN1cHByZXNzaW9uOiB0cnVlIH0sXG4gIH0pO1xuXG4gIC8vIDIpIEF1ZGlvQ29udGV4dCAoMTYga0h6KVxuICBhdWRpb0NvbnRleHQgPSBuZXcgQXVkaW9Db250ZXh0KHsgc2FtcGxlUmF0ZTogU0FNUExFX1JBVEUgfSk7XG4gIGNvbnN0IHNvdXJjZSA9IGF1ZGlvQ29udGV4dC5jcmVhdGVNZWRpYVN0cmVhbVNvdXJjZShtZWRpYVN0cmVhbSk7XG5cbiAgLy8gMykgUENNIOyduOy9lOuUqVxuICB0cnkge1xuICAgIGNvbnN0IGJsb2IgPSBuZXcgQmxvYihbUFJPQ0VTU09SX0NPREVdLCB7IHR5cGU6ICdhcHBsaWNhdGlvbi9qYXZhc2NyaXB0JyB9KTtcbiAgICBjb25zdCBibG9iVXJsID0gVVJMLmNyZWF0ZU9iamVjdFVSTChibG9iKTtcbiAgICBhd2FpdCBhdWRpb0NvbnRleHQuYXVkaW9Xb3JrbGV0LmFkZE1vZHVsZShibG9iVXJsKTtcbiAgICBVUkwucmV2b2tlT2JqZWN0VVJMKGJsb2JVcmwpO1xuXG4gICAgY29uc3Qgd29ya2xldCA9IG5ldyBBdWRpb1dvcmtsZXROb2RlKGF1ZGlvQ29udGV4dCwgJ2F1ZGlvLXByb2Nlc3NvcicpO1xuICAgIHdvcmtsZXQucG9ydC5vbm1lc3NhZ2UgPSAoZTogTWVzc2FnZUV2ZW50PEFycmF5QnVmZmVyPikgPT4ge1xuICAgICAgcGNtQnVmZmVyLnB1c2gobmV3IEludDE2QXJyYXkoZS5kYXRhKSk7XG4gICAgfTtcbiAgICAvLyBkZXN0aW5hdGlvbiDsl7DqsrAg7JeG7J2MIOKAlCDsl5DsvZQg67Cp7KeAXG4gICAgc291cmNlLmNvbm5lY3Qod29ya2xldCk7XG4gICAgY2FwdHVyZUNsZWFudXAgPSAoKSA9PiB7IHNvdXJjZS5kaXNjb25uZWN0KCk7IHdvcmtsZXQuZGlzY29ubmVjdCgpOyB9O1xuICAgIGNvbnNvbGUubG9nKCdbcmVjb3JkZXJdIEF1ZGlvV29ya2xldCDsgqzsmqknKTtcbiAgfSBjYXRjaCB7XG4gICAgLy8gZXNsaW50LWRpc2FibGUtbmV4dC1saW5lIEB0eXBlc2NyaXB0LWVzbGludC9uby1kZXByZWNhdGVkXG4gICAgY29uc3QgcHJvYyA9IGF1ZGlvQ29udGV4dC5jcmVhdGVTY3JpcHRQcm9jZXNzb3IoNDA5NiwgMSwgMSk7XG4gICAgcHJvYy5vbmF1ZGlvcHJvY2VzcyA9IChlKSA9PiB7XG4gICAgICBjb25zdCBmMzIgPSBlLmlucHV0QnVmZmVyLmdldENoYW5uZWxEYXRhKDApO1xuICAgICAgY29uc3QgaTE2ID0gbmV3IEludDE2QXJyYXkoZjMyLmxlbmd0aCk7XG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IGYzMi5sZW5ndGg7IGkrKykge1xuICAgICAgICBjb25zdCBzID0gTWF0aC5tYXgoLTEsIE1hdGgubWluKDEsIGYzMltpXSkpO1xuICAgICAgICBpMTZbaV0gPSBzIDwgMCA/IHMgKiAweDgwMDAgOiBzICogMHg3RkZGO1xuICAgICAgfVxuICAgICAgcGNtQnVmZmVyLnB1c2goaTE2KTtcbiAgICB9O1xuICAgIC8vIFNjcmlwdFByb2Nlc3Nvck5vZGXripQg7Lac66ClIOyXsOqysCDtlYTsiJgg4oCUIGdhaW49MCBzaWxlbnQgc2lua1xuICAgIGNvbnN0IHNpbGVudEdhaW4gPSBhdWRpb0NvbnRleHQuY3JlYXRlR2FpbigpO1xuICAgIHNpbGVudEdhaW4uZ2Fpbi52YWx1ZSA9IDA7XG4gICAgc291cmNlLmNvbm5lY3QocHJvYyk7XG4gICAgcHJvYy5jb25uZWN0KHNpbGVudEdhaW4pO1xuICAgIHNpbGVudEdhaW4uY29ubmVjdChhdWRpb0NvbnRleHQuZGVzdGluYXRpb24pO1xuICAgIGNhcHR1cmVDbGVhbnVwID0gKCkgPT4geyBzb3VyY2UuZGlzY29ubmVjdCgpOyBwcm9jLmRpc2Nvbm5lY3QoKTsgc2lsZW50R2Fpbi5kaXNjb25uZWN0KCk7IH07XG4gICAgY29uc29sZS5sb2coJ1tyZWNvcmRlcl0gU2NyaXB0UHJvY2Vzc29yTm9kZSDtj7TrsLEnKTtcbiAgfVxuXG4gIC8vIDQpIFdlYlNvY2tldFxuICB3cyA9IG5ldyBXZWJTb2NrZXQoV1NfVVJMKTtcbiAgd3MuYmluYXJ5VHlwZSA9ICdhcnJheWJ1ZmZlcic7XG5cbiAgd3Mub25vcGVuID0gKCkgPT4ge1xuICAgIGNvbnNvbGUubG9nKCdbcmVjb3JkZXJdIFdlYlNvY2tldCDsl7DqsrDrkKgnKTtcbiAgICBmbHVzaFRpbWVyID0gc2V0SW50ZXJ2YWwoKCkgPT4ge1xuICAgICAgaWYgKCF3cyB8fCB3cy5yZWFkeVN0YXRlICE9PSBXZWJTb2NrZXQuT1BFTiB8fCBwY21CdWZmZXIubGVuZ3RoID09PSAwKSByZXR1cm47XG4gICAgICBjb25zdCB0b3RhbCA9IHBjbUJ1ZmZlci5yZWR1Y2UoKHMsIGIpID0+IHMgKyBiLmxlbmd0aCwgMCk7XG4gICAgICBjb25zdCBtZXJnZWQgPSBuZXcgSW50MTZBcnJheSh0b3RhbCk7XG4gICAgICBsZXQgb2ZmID0gMDtcbiAgICAgIGZvciAoY29uc3QgY2h1bmsgb2YgcGNtQnVmZmVyKSB7IG1lcmdlZC5zZXQoY2h1bmssIG9mZik7IG9mZiArPSBjaHVuay5sZW5ndGg7IH1cbiAgICAgIHBjbUJ1ZmZlciA9IFtdO1xuICAgICAgd3Muc2VuZChtZXJnZWQuYnVmZmVyKTtcbiAgICB9LCBGTFVTSF9NUyk7XG4gIH07XG5cbiAgd3Mub25tZXNzYWdlID0gKGUpID0+IHtcbiAgICBpZiAodHlwZW9mIGUuZGF0YSAhPT0gJ3N0cmluZycpIHJldHVybjtcbiAgICB0cnkge1xuICAgICAgY29uc3QgbXNnID0gSlNPTi5wYXJzZShlLmRhdGEpIGFzIHtcbiAgICAgICAgdHlwZTogc3RyaW5nOyBpc19maW5hbD86IGJvb2xlYW47IHNwZWFrZXI/OiBudW1iZXI7XG4gICAgICAgIHRleHQ/OiBzdHJpbmc7IHRpbWVzdGFtcD86IG51bWJlcjsgY29uZmlkZW5jZT86IG51bWJlcjtcbiAgICAgIH07XG4gICAgICBpZiAobXNnLnR5cGUgPT09ICd0cmFuc2NyaXB0JyAmJiBtc2cudGV4dCkge1xuICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgdHlwZTogJ1RSQU5TQ1JJUFQnLFxuICAgICAgICAgIGlzRmluYWw6ICAgIG1zZy5pc19maW5hbCAgID8/IGZhbHNlLFxuICAgICAgICAgIHNwZWFrZXI6ICAgIG1zZy5zcGVha2VyICAgID8/IDAsXG4gICAgICAgICAgdGV4dDogICAgICAgbXNnLnRleHQsXG4gICAgICAgICAgdGltZXN0YW1wOiAgbXNnLnRpbWVzdGFtcCAgPz8gMCxcbiAgICAgICAgICBjb25maWRlbmNlOiBtc2cuY29uZmlkZW5jZSA/PyAwLFxuICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICB9XG4gICAgfSBjYXRjaCB7IC8qIOustOyLnCAqLyB9XG4gIH07XG5cbiAgd3Mub25lcnJvciA9ICgpID0+IHtcbiAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICB0eXBlOiAnUkVDT1JESU5HX0VSUk9SJyxcbiAgICAgIGVycm9yOiAn7ISc67KEIOyXsOqysCDsi6TtjKguIHdzOi8vbG9jYWxob3N0OjMwMDHsnbQg7Iuk7ZaJIOykkeyduOyngCDtmZXsnbjtlZjshLjsmpQuJyxcbiAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgc3RvcFJlY29yZGluZygpO1xuICB9O1xuXG4gIHdzLm9uY2xvc2UgPSAoZXYpID0+IHtcbiAgICBpZiAoZXYuY29kZSAhPT0gMTAwMCAmJiBtZWRpYVN0cmVhbSkge1xuICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2UoeyB0eXBlOiAnUkVDT1JESU5HX0VSUk9SJywgZXJyb3I6ICfshJzrsoQg7Jew6rKw7J20IOuBiuyWtOyhjOyKteuLiOuLpC4nIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICB9XG4gICAgc3RvcFJlY29yZGluZygpO1xuICB9O1xufVxuXG5mdW5jdGlvbiBzdG9wUmVjb3JkaW5nKCkge1xuICBpZiAoZmx1c2hUaW1lcikgeyBjbGVhckludGVydmFsKGZsdXNoVGltZXIpOyBmbHVzaFRpbWVyID0gbnVsbDsgfVxuICBjYXB0dXJlQ2xlYW51cD8uKCk7XG4gIGNhcHR1cmVDbGVhbnVwID0gbnVsbDtcbiAgbWVkaWFTdHJlYW0/LmdldFRyYWNrcygpLmZvckVhY2goKHQpID0+IHQuc3RvcCgpKTtcbiAgbWVkaWFTdHJlYW0gPSBudWxsO1xuICBhdWRpb0NvbnRleHQ/LmNsb3NlKCkuY2F0Y2goKCkgPT4ge30pO1xuICBhdWRpb0NvbnRleHQgPSBudWxsO1xuICB3cz8uY2xvc2UoKTtcbiAgd3MgPSBudWxsO1xuICBwY21CdWZmZXIgPSBbXTtcbiAgY29uc29sZS5sb2coJ1tyZWNvcmRlcl0g64W57J2MIOykkeyngCcpO1xufVxuXG5leHBvcnQgZGVmYXVsdCBkZWZpbmVDb250ZW50U2NyaXB0KHtcbiAgbWF0Y2hlczogWyc8YWxsX3VybHM+J10sXG4gIG1haW4oKSB7XG4gICAgY2hyb21lLnJ1bnRpbWUub25NZXNzYWdlLmFkZExpc3RlbmVyKChtZXNzYWdlLCBfc2VuZGVyLCBzZW5kUmVzcG9uc2UpID0+IHtcbiAgICAgIGlmIChtZXNzYWdlLnR5cGUgPT09ICdTVEFSVF9SRUNPUkRJTkcnKSB7XG4gICAgICAgIHN0YXJ0UmVjb3JkaW5nKClcbiAgICAgICAgICAudGhlbigoKSA9PiBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KSlcbiAgICAgICAgICAuY2F0Y2goKGU6IEVycm9yKSA9PiB7XG4gICAgICAgICAgICBjb25zdCBuYW1lID0gZS5uYW1lID8/ICdVbmtub3duRXJyb3InO1xuICAgICAgICAgICAgbGV0IGVycm9yID0gYFske25hbWV9XSAke2UubWVzc2FnZX1gO1xuICAgICAgICAgICAgaWYgKG5hbWUgPT09ICdOb3RBbGxvd2VkRXJyb3InKSB7XG4gICAgICAgICAgICAgIGVycm9yID0gJ+uniOydtO2BrCDsoJHqt7zsnbQg6rGw67aA65CY7JeI7Iq164uI64ukLlxcbuu4jOudvOyasOyggCDso7zshozssL0g7Jm87Kq97J2YIPCflJIg7JWE7J207L2Y7J2EIO2BtOumre2VtCDrp4jsnbTtgazrpbwg7ZeI7Jqp7ZW07KO87IS47JqULic7XG4gICAgICAgICAgICB9IGVsc2UgaWYgKG5hbWUgPT09ICdOb3RGb3VuZEVycm9yJykge1xuICAgICAgICAgICAgICBlcnJvciA9ICfrp4jsnbTtgazrpbwg7LC+7J2EIOyImCDsl4bsirXri4jri6QuIOuniOydtO2BrOqwgCDsl7DqsrDrj7wg7J6I64qU7KeAIO2ZleyduO2VmOyEuOyalC4nO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvciB9KTtcbiAgICAgICAgICB9KTtcbiAgICAgICAgcmV0dXJuIHRydWU7IC8vIOu5hOuPmeq4sCBzZW5kUmVzcG9uc2VcbiAgICAgIH1cblxuICAgICAgaWYgKG1lc3NhZ2UudHlwZSA9PT0gJ1NUT1BfUkVDT1JESU5HJykge1xuICAgICAgICBzdG9wUmVjb3JkaW5nKCk7XG4gICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgfVxuICAgIH0pO1xuICB9LFxufSk7XG4iXSwibmFtZXMiOlsiZGVmaW5pdGlvbiJdLCJtYXBwaW5ncyI6Ijs7QUFDQSxXQUFTLG9CQUFvQkEsYUFBWTtBQUN4QyxXQUFPQTtBQUFBLEVBQ1I7QUNNQSxRQUFNLFNBQVM7QUFDZixRQUFNLGNBQWM7QUFDcEIsUUFBTSxXQUFXO0FBRWpCLFFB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
recorder;