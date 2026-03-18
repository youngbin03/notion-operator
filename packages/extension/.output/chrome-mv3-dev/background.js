var background = (function() {
  "use strict";
  var _a, _b;
  function defineBackground(arg) {
    if (arg == null || typeof arg === "function") return { main: arg };
    return arg;
  }
  function setupRecorderInTab() {
    if (globalThis.__recorderReady) return;
    globalThis.__recorderReady = true;
    const WS_URL = "ws://localhost:3001";
    const SAMPLE_RATE = 16e3;
    const FLUSH_MS = 250;
    const PROCESSOR_CODE = [
      "class AudioProcessor extends AudioWorkletProcessor {",
      "  process(inputs) {",
      "    const ch = inputs[0]?.[0];",
      "    if (ch) {",
      "      const i16 = new Int16Array(ch.length);",
      "      for (let i = 0; i < ch.length; i++) {",
      "        const s = Math.max(-1, Math.min(1, ch[i]));",
      "        i16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;",
      "      }",
      "      this.port.postMessage(i16.buffer, [i16.buffer]);",
      "    }",
      "    return true;",
      "  }",
      "}",
      "registerProcessor('audio-processor', AudioProcessor);"
    ].join("\n");
    let mediaStream = null;
    let audioContext = null;
    let ws2 = null;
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
        worklet.port.onmessage = (e) => pcmBuffer.push(new Int16Array(e.data));
        source.connect(worklet);
        captureCleanup = () => {
          source.disconnect();
          worklet.disconnect();
        };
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
        const silent = audioContext.createGain();
        silent.gain.value = 0;
        source.connect(proc);
        proc.connect(silent);
        silent.connect(audioContext.destination);
        captureCleanup = () => {
          source.disconnect();
          proc.disconnect();
          silent.disconnect();
        };
      }
      ws2 = new WebSocket(WS_URL);
      ws2.binaryType = "arraybuffer";
      ws2.onopen = () => {
        flushTimer = setInterval(() => {
          if (!ws2 || ws2.readyState !== WebSocket.OPEN || !pcmBuffer.length) return;
          const total = pcmBuffer.reduce((s, b) => s + b.length, 0);
          const out = new Int16Array(total);
          let off = 0;
          for (const c of pcmBuffer) {
            out.set(c, off);
            off += c.length;
          }
          pcmBuffer = [];
          ws2.send(out.buffer);
        }, FLUSH_MS);
      };
      ws2.onmessage = (e) => {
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
          } else if (msg.type === "meeting_event" && msg.event) {
            chrome.runtime.sendMessage({
              type: "MEETING_EVENT",
              event: msg.event
            }).catch(() => {
            });
          }
        } catch {
        }
      };
      ws2.onerror = () => {
        chrome.runtime.sendMessage({ type: "RECORDING_ERROR", error: "서버 연결 실패 (ws://localhost:3001)" }).catch(() => {
        });
        stopRecording();
      };
      ws2.onclose = (ev) => {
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
      ws2 == null ? void 0 : ws2.close();
      ws2 = null;
      pcmBuffer = [];
    }
    chrome.runtime.onMessage.addListener((msg, _s, reply) => {
      if (msg.type === "START_RECORDING") {
        startRecording().then(() => reply({ ok: true })).catch((e) => {
          let error = `[${e.name}] ${e.message}`;
          if (e.name === "NotAllowedError") error = "마이크 권한이 필요합니다.\n주소창 🔒 → 마이크 → 허용";
          else if (e.name === "NotFoundError") error = "마이크를 찾을 수 없습니다.";
          reply({ ok: false, error });
        });
        return true;
      }
      if (msg.type === "STOP_RECORDING") {
        stopRecording();
        reply({ ok: true });
      }
    });
  }
  const definition = defineBackground(() => {
    let cachedPageId = null;
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      (async () => {
        var _a2;
        switch (message.type) {
          case "START_RECORDING": {
            const tabId = message.tabId;
            if (!tabId) {
              sendResponse({ ok: false, error: "탭 ID 없음" });
              return;
            }
            try {
              await chrome.scripting.executeScript({ target: { tabId }, world: "ISOLATED", func: setupRecorderInTab });
              const res = await chrome.tabs.sendMessage(tabId, { type: "START_RECORDING" });
              sendResponse(res);
            } catch (e) {
              sendResponse({ ok: false, error: String(e) });
            }
            break;
          }
          case "STOP_RECORDING": {
            const tabId = message.tabId;
            if (!tabId) {
              sendResponse({ ok: false, error: "탭 ID 없음" });
              return;
            }
            try {
              await chrome.tabs.sendMessage(tabId, { type: "STOP_RECORDING" }).catch(() => {
              });
              sendResponse({ ok: true });
            } catch (e) {
              sendResponse({ ok: false, error: String(e) });
            }
            break;
          }
          case "TRANSCRIPT":
          case "RECORDING_ERROR":
            sendResponse({ ok: true });
            break;
          case "MEETING_EVENT":
            chrome.runtime.sendMessage({ type: "MEETING_EVENT", event: message.event }).catch(() => {
            });
            sendResponse({ ok: true });
            break;
          case "NOTION_PAGE_ID":
            cachedPageId = message.pageId;
            console.log("[bg] page_id:", cachedPageId, "tab:", (_a2 = sender.tab) == null ? void 0 : _a2.id);
            chrome.runtime.sendMessage({ type: "NOTION_PAGE_ID", pageId: message.pageId }).catch(() => {
            });
            sendResponse({ ok: true });
            break;
          case "GET_PAGE_ID":
            sendResponse({ ok: true, pageId: cachedPageId });
            break;
          default:
            sendResponse({ ok: false, error: `unknown: ${message.type}` });
        }
      })();
      return true;
    });
    console.log("[background] started");
  });
  function initPlugins() {
  }
  const browser$1 = ((_b = (_a = globalThis.browser) == null ? void 0 : _a.runtime) == null ? void 0 : _b.id) ? globalThis.browser : globalThis.chrome;
  const browser = browser$1;
  var _MatchPattern = class {
    constructor(matchPattern) {
      if (matchPattern === "<all_urls>") {
        this.isAllUrls = true;
        this.protocolMatches = [..._MatchPattern.PROTOCOLS];
        this.hostnameMatch = "*";
        this.pathnameMatch = "*";
      } else {
        const groups = /(.*):\/\/(.*?)(\/.*)/.exec(matchPattern);
        if (groups == null)
          throw new InvalidMatchPattern(matchPattern, "Incorrect format");
        const [_, protocol, hostname, pathname] = groups;
        validateProtocol(matchPattern, protocol);
        validateHostname(matchPattern, hostname);
        this.protocolMatches = protocol === "*" ? ["http", "https"] : [protocol];
        this.hostnameMatch = hostname;
        this.pathnameMatch = pathname;
      }
    }
    includes(url) {
      if (this.isAllUrls)
        return true;
      const u = typeof url === "string" ? new URL(url) : url instanceof Location ? new URL(url.href) : url;
      return !!this.protocolMatches.find((protocol) => {
        if (protocol === "http")
          return this.isHttpMatch(u);
        if (protocol === "https")
          return this.isHttpsMatch(u);
        if (protocol === "file")
          return this.isFileMatch(u);
        if (protocol === "ftp")
          return this.isFtpMatch(u);
        if (protocol === "urn")
          return this.isUrnMatch(u);
      });
    }
    isHttpMatch(url) {
      return url.protocol === "http:" && this.isHostPathMatch(url);
    }
    isHttpsMatch(url) {
      return url.protocol === "https:" && this.isHostPathMatch(url);
    }
    isHostPathMatch(url) {
      if (!this.hostnameMatch || !this.pathnameMatch)
        return false;
      const hostnameMatchRegexs = [
        this.convertPatternToRegex(this.hostnameMatch),
        this.convertPatternToRegex(this.hostnameMatch.replace(/^\*\./, ""))
      ];
      const pathnameMatchRegex = this.convertPatternToRegex(this.pathnameMatch);
      return !!hostnameMatchRegexs.find((regex) => regex.test(url.hostname)) && pathnameMatchRegex.test(url.pathname);
    }
    isFileMatch(url) {
      throw Error("Not implemented: file:// pattern matching. Open a PR to add support");
    }
    isFtpMatch(url) {
      throw Error("Not implemented: ftp:// pattern matching. Open a PR to add support");
    }
    isUrnMatch(url) {
      throw Error("Not implemented: urn:// pattern matching. Open a PR to add support");
    }
    convertPatternToRegex(pattern) {
      const escaped = this.escapeForRegex(pattern);
      const starsReplaced = escaped.replace(/\\\*/g, ".*");
      return RegExp(`^${starsReplaced}$`);
    }
    escapeForRegex(string) {
      return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  };
  var MatchPattern = _MatchPattern;
  MatchPattern.PROTOCOLS = ["http", "https", "file", "ftp", "urn"];
  var InvalidMatchPattern = class extends Error {
    constructor(matchPattern, reason) {
      super(`Invalid match pattern "${matchPattern}": ${reason}`);
    }
  };
  function validateProtocol(matchPattern, protocol) {
    if (!MatchPattern.PROTOCOLS.includes(protocol) && protocol !== "*")
      throw new InvalidMatchPattern(
        matchPattern,
        `${protocol} not a valid protocol (${MatchPattern.PROTOCOLS.join(", ")})`
      );
  }
  function validateHostname(matchPattern, hostname) {
    if (hostname.includes(":"))
      throw new InvalidMatchPattern(matchPattern, `Hostname cannot include a port`);
    if (hostname.includes("*") && hostname.length > 1 && !hostname.startsWith("*."))
      throw new InvalidMatchPattern(
        matchPattern,
        `If using a wildcard (*), it must go at the start of the hostname`
      );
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
  let ws;
  function getDevServerWebSocket() {
    if (ws == null) {
      const serverUrl = "ws://localhost:3002";
      logger.debug("Connecting to dev server @", serverUrl);
      ws = new WebSocket(serverUrl, "vite-hmr");
      ws.addWxtEventListener = ws.addEventListener.bind(ws);
      ws.sendCustom = (event, payload) => ws == null ? void 0 : ws.send(JSON.stringify({
        type: "custom",
        event,
        payload
      }));
      ws.addEventListener("open", () => {
        logger.debug("Connected to dev server");
      });
      ws.addEventListener("close", () => {
        logger.debug("Disconnected from dev server");
      });
      ws.addEventListener("error", (event) => {
        logger.error("Failed to connect to dev server", event);
      });
      ws.addEventListener("message", (e) => {
        try {
          const message = JSON.parse(e.data);
          if (message.type === "custom") ws == null ? void 0 : ws.dispatchEvent(new CustomEvent(message.event, { detail: message.data }));
        } catch (err) {
          logger.error("Failed to handle message", err);
        }
      });
    }
    return ws;
  }
  function keepServiceWorkerAlive() {
    setInterval(async () => {
      await browser.runtime.getPlatformInfo();
    }, 5e3);
  }
  function reloadContentScript(payload) {
    if (browser.runtime.getManifest().manifest_version == 2) reloadContentScriptMv2();
    else reloadContentScriptMv3(payload);
  }
  async function reloadContentScriptMv3({ registration, contentScript }) {
    if (registration === "runtime") await reloadRuntimeContentScriptMv3(contentScript);
    else await reloadManifestContentScriptMv3(contentScript);
  }
  async function reloadManifestContentScriptMv3(contentScript) {
    const id = `wxt:${contentScript.js[0]}`;
    logger.log("Reloading content script:", contentScript);
    const registered = await browser.scripting.getRegisteredContentScripts();
    logger.debug("Existing scripts:", registered);
    const existing = registered.find((cs) => cs.id === id);
    if (existing) {
      logger.debug("Updating content script", existing);
      await browser.scripting.updateContentScripts([{
        ...contentScript,
        id,
        css: contentScript.css ?? []
      }]);
    } else {
      logger.debug("Registering new content script...");
      await browser.scripting.registerContentScripts([{
        ...contentScript,
        id,
        css: contentScript.css ?? []
      }]);
    }
    await reloadTabsForContentScript(contentScript);
  }
  async function reloadRuntimeContentScriptMv3(contentScript) {
    logger.log("Reloading content script:", contentScript);
    const registered = await browser.scripting.getRegisteredContentScripts();
    logger.debug("Existing scripts:", registered);
    const matches = registered.filter((cs) => {
      var _a2, _b2;
      const hasJs = (_a2 = contentScript.js) == null ? void 0 : _a2.find((js) => {
        var _a3;
        return (_a3 = cs.js) == null ? void 0 : _a3.includes(js);
      });
      const hasCss = (_b2 = contentScript.css) == null ? void 0 : _b2.find((css) => {
        var _a3;
        return (_a3 = cs.css) == null ? void 0 : _a3.includes(css);
      });
      return hasJs || hasCss;
    });
    if (matches.length === 0) {
      logger.log("Content script is not registered yet, nothing to reload", contentScript);
      return;
    }
    await browser.scripting.updateContentScripts(matches);
    await reloadTabsForContentScript(contentScript);
  }
  async function reloadTabsForContentScript(contentScript) {
    const allTabs = await browser.tabs.query({});
    const matchPatterns = contentScript.matches.map((match) => new MatchPattern(match));
    const matchingTabs = allTabs.filter((tab) => {
      const url = tab.url;
      if (!url) return false;
      return !!matchPatterns.find((pattern) => pattern.includes(url));
    });
    await Promise.all(matchingTabs.map(async (tab) => {
      try {
        await browser.tabs.reload(tab.id);
      } catch (err) {
        logger.warn("Failed to reload tab:", err);
      }
    }));
  }
  async function reloadContentScriptMv2(_payload) {
    throw Error("TODO: reloadContentScriptMv2");
  }
  {
    try {
      const ws2 = getDevServerWebSocket();
      ws2.addWxtEventListener("wxt:reload-extension", () => {
        browser.runtime.reload();
      });
      ws2.addWxtEventListener("wxt:reload-content-script", (event) => {
        reloadContentScript(event.detail);
      });
      if (true) {
        ws2.addEventListener("open", () => ws2.sendCustom("wxt:background-initialized"));
        keepServiceWorkerAlive();
      }
    } catch (err) {
      logger.error("Failed to setup web socket connection with dev server", err);
    }
    browser.commands.onCommand.addListener((command) => {
      if (command === "wxt:reload-extension") browser.runtime.reload();
    });
  }
  let result;
  try {
    initPlugins();
    result = definition.main();
    if (result instanceof Promise) console.warn("The background's main() function return a promise, but it must be synchronous");
  } catch (err) {
    logger.error("The background crashed on startup!");
    throw err;
  }
  var background_entrypoint_default = result;
  return background_entrypoint_default;
})();
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiYmFja2dyb3VuZC5qcyIsInNvdXJjZXMiOlsiLi4vLi4vLi4vLi4vbm9kZV9tb2R1bGVzLy5wbnBtL3d4dEAwLjIwLjE5X0B0eXBlcytub2RlQDIyLjE5LjE1X2ppdGlAMi42LjFfbGlnaHRuaW5nY3NzQDEuMzIuMF9yb2xsdXBANC41OS4wX3RzeEA0LjIxLjAvbm9kZV9tb2R1bGVzL3d4dC9kaXN0L3V0aWxzL2RlZmluZS1iYWNrZ3JvdW5kLm1qcyIsIi4uLy4uL2VudHJ5cG9pbnRzL2JhY2tncm91bmQvaW5kZXgudHMiLCIuLi8uLi8uLi8uLi9ub2RlX21vZHVsZXMvLnBucG0vQHd4dC1kZXYrYnJvd3NlckAwLjEuMzgvbm9kZV9tb2R1bGVzL0B3eHQtZGV2L2Jyb3dzZXIvc3JjL2luZGV4Lm1qcyIsIi4uLy4uLy4uLy4uL25vZGVfbW9kdWxlcy8ucG5wbS93eHRAMC4yMC4xOV9AdHlwZXMrbm9kZUAyMi4xOS4xNV9qaXRpQDIuNi4xX2xpZ2h0bmluZ2Nzc0AxLjMyLjBfcm9sbHVwQDQuNTkuMF90c3hANC4yMS4wL25vZGVfbW9kdWxlcy93eHQvZGlzdC9icm93c2VyLm1qcyIsIi4uLy4uLy4uLy4uL25vZGVfbW9kdWxlcy8ucG5wbS9Ad2ViZXh0LWNvcmUrbWF0Y2gtcGF0dGVybnNAMS4wLjMvbm9kZV9tb2R1bGVzL0B3ZWJleHQtY29yZS9tYXRjaC1wYXR0ZXJucy9saWIvaW5kZXguanMiXSwic291cmNlc0NvbnRlbnQiOlsiLy8jcmVnaW9uIHNyYy91dGlscy9kZWZpbmUtYmFja2dyb3VuZC50c1xuZnVuY3Rpb24gZGVmaW5lQmFja2dyb3VuZChhcmcpIHtcblx0aWYgKGFyZyA9PSBudWxsIHx8IHR5cGVvZiBhcmcgPT09IFwiZnVuY3Rpb25cIikgcmV0dXJuIHsgbWFpbjogYXJnIH07XG5cdHJldHVybiBhcmc7XG59XG4vLyNlbmRyZWdpb25cbmV4cG9ydCB7IGRlZmluZUJhY2tncm91bmQgfTtcbiIsImltcG9ydCB7IGRlZmluZUJhY2tncm91bmQgfSBmcm9tICd3eHQvdXRpbHMvZGVmaW5lLWJhY2tncm91bmQnO1xuXG4vLyDilIDilIAg7YOt7JeQIOyjvOyehe2VoCDroIjsvZTrjZQgKHNlbGYtY29udGFpbmVkKSDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIBcbmZ1bmN0aW9uIHNldHVwUmVjb3JkZXJJblRhYigpIHtcbiAgaWYgKChnbG9iYWxUaGlzIGFzIHsgX19yZWNvcmRlclJlYWR5PzogYm9vbGVhbiB9KS5fX3JlY29yZGVyUmVhZHkpIHJldHVybjtcbiAgKGdsb2JhbFRoaXMgYXMgeyBfX3JlY29yZGVyUmVhZHk/OiBib29sZWFuIH0pLl9fcmVjb3JkZXJSZWFkeSA9IHRydWU7XG5cbiAgY29uc3QgV1NfVVJMID0gJ3dzOi8vbG9jYWxob3N0OjMwMDEnO1xuICBjb25zdCBTQU1QTEVfUkFURSA9IDE2MDAwO1xuICBjb25zdCBGTFVTSF9NUyA9IDI1MDtcbiAgY29uc3QgUFJPQ0VTU09SX0NPREUgPSBbXG4gICAgJ2NsYXNzIEF1ZGlvUHJvY2Vzc29yIGV4dGVuZHMgQXVkaW9Xb3JrbGV0UHJvY2Vzc29yIHsnLFxuICAgICcgIHByb2Nlc3MoaW5wdXRzKSB7JyxcbiAgICAnICAgIGNvbnN0IGNoID0gaW5wdXRzWzBdPy5bMF07JyxcbiAgICAnICAgIGlmIChjaCkgeycsXG4gICAgJyAgICAgIGNvbnN0IGkxNiA9IG5ldyBJbnQxNkFycmF5KGNoLmxlbmd0aCk7JyxcbiAgICAnICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjaC5sZW5ndGg7IGkrKykgeycsXG4gICAgJyAgICAgICAgY29uc3QgcyA9IE1hdGgubWF4KC0xLCBNYXRoLm1pbigxLCBjaFtpXSkpOycsXG4gICAgJyAgICAgICAgaTE2W2ldID0gcyA8IDAgPyBzICogMHg4MDAwIDogcyAqIDB4N0ZGRjsnLFxuICAgICcgICAgICB9JyxcbiAgICAnICAgICAgdGhpcy5wb3J0LnBvc3RNZXNzYWdlKGkxNi5idWZmZXIsIFtpMTYuYnVmZmVyXSk7JyxcbiAgICAnICAgIH0nLFxuICAgICcgICAgcmV0dXJuIHRydWU7JyxcbiAgICAnICB9JyxcbiAgICAnfScsXG4gICAgXCJyZWdpc3RlclByb2Nlc3NvcignYXVkaW8tcHJvY2Vzc29yJywgQXVkaW9Qcm9jZXNzb3IpO1wiLFxuICBdLmpvaW4oJ1xcbicpO1xuXG4gIGxldCBtZWRpYVN0cmVhbTogTWVkaWFTdHJlYW0gfCBudWxsID0gbnVsbDtcbiAgbGV0IGF1ZGlvQ29udGV4dDogQXVkaW9Db250ZXh0IHwgbnVsbCA9IG51bGw7XG4gIGxldCB3czogV2ViU29ja2V0IHwgbnVsbCA9IG51bGw7XG4gIGxldCBmbHVzaFRpbWVyOiBSZXR1cm5UeXBlPHR5cGVvZiBzZXRJbnRlcnZhbD4gfCBudWxsID0gbnVsbDtcbiAgbGV0IHBjbUJ1ZmZlcjogSW50MTZBcnJheVtdID0gW107XG4gIGxldCBjYXB0dXJlQ2xlYW51cDogKCgpID0+IHZvaWQpIHwgbnVsbCA9IG51bGw7XG5cbiAgYXN5bmMgZnVuY3Rpb24gc3RhcnRSZWNvcmRpbmcoKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKG1lZGlhU3RyZWFtKSByZXR1cm47XG4gICAgbWVkaWFTdHJlYW0gPSBhd2FpdCBuYXZpZ2F0b3IubWVkaWFEZXZpY2VzLmdldFVzZXJNZWRpYSh7XG4gICAgICBhdWRpbzogeyBjaGFubmVsQ291bnQ6IDEsIGVjaG9DYW5jZWxsYXRpb246IHRydWUsIG5vaXNlU3VwcHJlc3Npb246IHRydWUgfSxcbiAgICB9KTtcbiAgICBhdWRpb0NvbnRleHQgPSBuZXcgQXVkaW9Db250ZXh0KHsgc2FtcGxlUmF0ZTogU0FNUExFX1JBVEUgfSk7XG4gICAgY29uc3Qgc291cmNlID0gYXVkaW9Db250ZXh0LmNyZWF0ZU1lZGlhU3RyZWFtU291cmNlKG1lZGlhU3RyZWFtKTtcblxuICAgIHRyeSB7XG4gICAgICBjb25zdCBibG9iID0gbmV3IEJsb2IoW1BST0NFU1NPUl9DT0RFXSwgeyB0eXBlOiAnYXBwbGljYXRpb24vamF2YXNjcmlwdCcgfSk7XG4gICAgICBjb25zdCBibG9iVXJsID0gVVJMLmNyZWF0ZU9iamVjdFVSTChibG9iKTtcbiAgICAgIGF3YWl0IGF1ZGlvQ29udGV4dC5hdWRpb1dvcmtsZXQuYWRkTW9kdWxlKGJsb2JVcmwpO1xuICAgICAgVVJMLnJldm9rZU9iamVjdFVSTChibG9iVXJsKTtcbiAgICAgIGNvbnN0IHdvcmtsZXQgPSBuZXcgQXVkaW9Xb3JrbGV0Tm9kZShhdWRpb0NvbnRleHQsICdhdWRpby1wcm9jZXNzb3InKTtcbiAgICAgIHdvcmtsZXQucG9ydC5vbm1lc3NhZ2UgPSAoZTogTWVzc2FnZUV2ZW50PEFycmF5QnVmZmVyPikgPT4gcGNtQnVmZmVyLnB1c2gobmV3IEludDE2QXJyYXkoZS5kYXRhKSk7XG4gICAgICBzb3VyY2UuY29ubmVjdCh3b3JrbGV0KTtcbiAgICAgIGNhcHR1cmVDbGVhbnVwID0gKCkgPT4geyBzb3VyY2UuZGlzY29ubmVjdCgpOyB3b3JrbGV0LmRpc2Nvbm5lY3QoKTsgfTtcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIGVzbGludC1kaXNhYmxlLW5leHQtbGluZSBAdHlwZXNjcmlwdC1lc2xpbnQvbm8tZGVwcmVjYXRlZFxuICAgICAgY29uc3QgcHJvYyA9IGF1ZGlvQ29udGV4dC5jcmVhdGVTY3JpcHRQcm9jZXNzb3IoNDA5NiwgMSwgMSk7XG4gICAgICBwcm9jLm9uYXVkaW9wcm9jZXNzID0gKGU6IEF1ZGlvUHJvY2Vzc2luZ0V2ZW50KSA9PiB7XG4gICAgICAgIGNvbnN0IGYzMiA9IGUuaW5wdXRCdWZmZXIuZ2V0Q2hhbm5lbERhdGEoMCk7XG4gICAgICAgIGNvbnN0IGkxNiA9IG5ldyBJbnQxNkFycmF5KGYzMi5sZW5ndGgpO1xuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IGYzMi5sZW5ndGg7IGkrKykge1xuICAgICAgICAgIGNvbnN0IHMgPSBNYXRoLm1heCgtMSwgTWF0aC5taW4oMSwgZjMyW2ldKSk7XG4gICAgICAgICAgaTE2W2ldID0gcyA8IDAgPyBzICogMHg4MDAwIDogcyAqIDB4N0ZGRjtcbiAgICAgICAgfVxuICAgICAgICBwY21CdWZmZXIucHVzaChpMTYpO1xuICAgICAgfTtcbiAgICAgIGNvbnN0IHNpbGVudCA9IGF1ZGlvQ29udGV4dC5jcmVhdGVHYWluKCk7XG4gICAgICBzaWxlbnQuZ2Fpbi52YWx1ZSA9IDA7XG4gICAgICBzb3VyY2UuY29ubmVjdChwcm9jKTsgcHJvYy5jb25uZWN0KHNpbGVudCk7IHNpbGVudC5jb25uZWN0KGF1ZGlvQ29udGV4dC5kZXN0aW5hdGlvbik7XG4gICAgICBjYXB0dXJlQ2xlYW51cCA9ICgpID0+IHsgc291cmNlLmRpc2Nvbm5lY3QoKTsgcHJvYy5kaXNjb25uZWN0KCk7IHNpbGVudC5kaXNjb25uZWN0KCk7IH07XG4gICAgfVxuXG4gICAgd3MgPSBuZXcgV2ViU29ja2V0KFdTX1VSTCk7XG4gICAgd3MuYmluYXJ5VHlwZSA9ICdhcnJheWJ1ZmZlcic7XG4gICAgd3Mub25vcGVuID0gKCkgPT4ge1xuICAgICAgZmx1c2hUaW1lciA9IHNldEludGVydmFsKCgpID0+IHtcbiAgICAgICAgaWYgKCF3cyB8fCB3cy5yZWFkeVN0YXRlICE9PSBXZWJTb2NrZXQuT1BFTiB8fCAhcGNtQnVmZmVyLmxlbmd0aCkgcmV0dXJuO1xuICAgICAgICBjb25zdCB0b3RhbCA9IHBjbUJ1ZmZlci5yZWR1Y2UoKHMsIGIpID0+IHMgKyBiLmxlbmd0aCwgMCk7XG4gICAgICAgIGNvbnN0IG91dCA9IG5ldyBJbnQxNkFycmF5KHRvdGFsKTtcbiAgICAgICAgbGV0IG9mZiA9IDA7XG4gICAgICAgIGZvciAoY29uc3QgYyBvZiBwY21CdWZmZXIpIHsgb3V0LnNldChjLCBvZmYpOyBvZmYgKz0gYy5sZW5ndGg7IH1cbiAgICAgICAgcGNtQnVmZmVyID0gW107XG4gICAgICAgIHdzLnNlbmQob3V0LmJ1ZmZlcik7XG4gICAgICB9LCBGTFVTSF9NUyk7XG4gICAgfTtcbiAgICB3cy5vbm1lc3NhZ2UgPSAoZTogTWVzc2FnZUV2ZW50KSA9PiB7XG4gICAgICBpZiAodHlwZW9mIGUuZGF0YSAhPT0gJ3N0cmluZycpIHJldHVybjtcbiAgICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IG1zZyA9IEpTT04ucGFyc2UoZS5kYXRhKSBhcyB7XG4gICAgICAgICAgdHlwZTogc3RyaW5nOyBpc19maW5hbD86IGJvb2xlYW47IHNwZWFrZXI/OiBudW1iZXI7XG4gICAgICAgICAgdGV4dD86IHN0cmluZzsgdGltZXN0YW1wPzogbnVtYmVyOyBjb25maWRlbmNlPzogbnVtYmVyO1xuICAgICAgICAgIGV2ZW50PzogdW5rbm93bjtcbiAgICAgICAgfTtcbiAgICAgICAgaWYgKG1zZy50eXBlID09PSAndHJhbnNjcmlwdCcgJiYgbXNnLnRleHQpIHtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAnVFJBTlNDUklQVCcsXG4gICAgICAgICAgICBpc0ZpbmFsOiBtc2cuaXNfZmluYWwgPz8gZmFsc2UsXG4gICAgICAgICAgICBzcGVha2VyOiBtc2cuc3BlYWtlciA/PyAwLFxuICAgICAgICAgICAgdGV4dDogbXNnLnRleHQsXG4gICAgICAgICAgICB0aW1lc3RhbXA6IG1zZy50aW1lc3RhbXAgPz8gMCxcbiAgICAgICAgICAgIGNvbmZpZGVuY2U6IG1zZy5jb25maWRlbmNlID8/IDAsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICB9IGVsc2UgaWYgKG1zZy50eXBlID09PSAnbWVldGluZ19ldmVudCcgJiYgbXNnLmV2ZW50KSB7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogJ01FRVRJTkdfRVZFTlQnLFxuICAgICAgICAgICAgZXZlbnQ6IG1zZy5ldmVudCxcbiAgICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgIH1cbiAgICAgIH0gY2F0Y2ggeyAvKiovIH1cbiAgICB9O1xuICAgIHdzLm9uZXJyb3IgPSAoKSA9PiB7XG4gICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdSRUNPUkRJTkdfRVJST1InLCBlcnJvcjogJ+yEnOuyhCDsl7DqsrAg7Iuk7YyoICh3czovL2xvY2FsaG9zdDozMDAxKScgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgc3RvcFJlY29yZGluZygpO1xuICAgIH07XG4gICAgd3Mub25jbG9zZSA9IChldjogQ2xvc2VFdmVudCkgPT4ge1xuICAgICAgaWYgKGV2LmNvZGUgIT09IDEwMDAgJiYgbWVkaWFTdHJlYW0pIHtcbiAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2UoeyB0eXBlOiAnUkVDT1JESU5HX0VSUk9SJywgZXJyb3I6ICfshJzrsoQg7Jew6rKw7J20IOuBiuyWtOyhjOyKteuLiOuLpC4nIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgIH1cbiAgICAgIHN0b3BSZWNvcmRpbmcoKTtcbiAgICB9O1xuICB9XG5cbiAgZnVuY3Rpb24gc3RvcFJlY29yZGluZygpIHtcbiAgICBpZiAoZmx1c2hUaW1lcikgeyBjbGVhckludGVydmFsKGZsdXNoVGltZXIpOyBmbHVzaFRpbWVyID0gbnVsbDsgfVxuICAgIGNhcHR1cmVDbGVhbnVwPy4oKTsgY2FwdHVyZUNsZWFudXAgPSBudWxsO1xuICAgIG1lZGlhU3RyZWFtPy5nZXRUcmFja3MoKS5mb3JFYWNoKHQgPT4gdC5zdG9wKCkpOyBtZWRpYVN0cmVhbSA9IG51bGw7XG4gICAgYXVkaW9Db250ZXh0Py5jbG9zZSgpLmNhdGNoKCgpID0+IHt9KTsgYXVkaW9Db250ZXh0ID0gbnVsbDtcbiAgICB3cz8uY2xvc2UoKTsgd3MgPSBudWxsOyBwY21CdWZmZXIgPSBbXTtcbiAgfVxuXG4gIGNocm9tZS5ydW50aW1lLm9uTWVzc2FnZS5hZGRMaXN0ZW5lcigoXG4gICAgbXNnOiB7IHR5cGU6IHN0cmluZyB9LFxuICAgIF9zOiBjaHJvbWUucnVudGltZS5NZXNzYWdlU2VuZGVyLFxuICAgIHJlcGx5OiAocjogeyBvazogYm9vbGVhbjsgZXJyb3I/OiBzdHJpbmcgfSkgPT4gdm9pZCxcbiAgKSA9PiB7XG4gICAgaWYgKG1zZy50eXBlID09PSAnU1RBUlRfUkVDT1JESU5HJykge1xuICAgICAgc3RhcnRSZWNvcmRpbmcoKVxuICAgICAgICAudGhlbigoKSA9PiByZXBseSh7IG9rOiB0cnVlIH0pKVxuICAgICAgICAuY2F0Y2goKGU6IEVycm9yKSA9PiB7XG4gICAgICAgICAgbGV0IGVycm9yID0gYFske2UubmFtZX1dICR7ZS5tZXNzYWdlfWA7XG4gICAgICAgICAgaWYgKGUubmFtZSA9PT0gJ05vdEFsbG93ZWRFcnJvcicpIGVycm9yID0gJ+uniOydtO2BrCDqtoztlZzsnbQg7ZWE7JqU7ZWp64uI64ukLlxcbuyjvOyGjOywvSDwn5SSIOKGkiDrp4jsnbTtgawg4oaSIO2XiOyaqSc7XG4gICAgICAgICAgZWxzZSBpZiAoZS5uYW1lID09PSAnTm90Rm91bmRFcnJvcicpIGVycm9yID0gJ+uniOydtO2BrOulvCDssL7snYQg7IiYIOyXhuyKteuLiOuLpC4nO1xuICAgICAgICAgIHJlcGx5KHsgb2s6IGZhbHNlLCBlcnJvciB9KTtcbiAgICAgICAgfSk7XG4gICAgICByZXR1cm4gdHJ1ZTtcbiAgICB9XG4gICAgaWYgKG1zZy50eXBlID09PSAnU1RPUF9SRUNPUkRJTkcnKSB7IHN0b3BSZWNvcmRpbmcoKTsgcmVwbHkoeyBvazogdHJ1ZSB9KTsgfVxuICB9KTtcbn1cblxuLy8g4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAXG5cbmV4cG9ydCBkZWZhdWx0IGRlZmluZUJhY2tncm91bmQoKCkgPT4ge1xuICBsZXQgY2FjaGVkUGFnZUlkOiBzdHJpbmcgfCBudWxsID0gbnVsbDtcblxuICAvLyDilIDilIAg7JWE7J207L2YIO2BtOumrSDihpIgU2lkZSBQYW5lbCDsnpDrj5kg7Je06riwIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgFxuICBjaHJvbWUuc2lkZVBhbmVsLnNldFBhbmVsQmVoYXZpb3IoeyBvcGVuUGFuZWxPbkFjdGlvbkNsaWNrOiB0cnVlIH0pLmNhdGNoKGNvbnNvbGUuZXJyb3IpO1xuXG4gIC8vIOKUgOKUgCDrqZTsi5zsp4Ag65287Jqw7YyFIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgFxuICBjaHJvbWUucnVudGltZS5vbk1lc3NhZ2UuYWRkTGlzdGVuZXIoKG1lc3NhZ2UsIHNlbmRlciwgc2VuZFJlc3BvbnNlKSA9PiB7XG4gICAgKGFzeW5jICgpID0+IHtcbiAgICAgIHN3aXRjaCAobWVzc2FnZS50eXBlKSB7XG5cbiAgICAgICAgY2FzZSAnU1RBUlRfUkVDT1JESU5HJzoge1xuICAgICAgICAgIGNvbnN0IHRhYklkOiBudW1iZXIgfCB1bmRlZmluZWQgPSBtZXNzYWdlLnRhYklkO1xuICAgICAgICAgIGlmICghdGFiSWQpIHsgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogJ+2DrSBJRCDsl4bsnYwnIH0pOyByZXR1cm47IH1cbiAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgYXdhaXQgY2hyb21lLnNjcmlwdGluZy5leGVjdXRlU2NyaXB0KHsgdGFyZ2V0OiB7IHRhYklkIH0sIHdvcmxkOiAnSVNPTEFURUQnLCBmdW5jOiBzZXR1cFJlY29yZGVySW5UYWIgfSk7XG4gICAgICAgICAgICBjb25zdCByZXMgPSBhd2FpdCBjaHJvbWUudGFicy5zZW5kTWVzc2FnZSh0YWJJZCwgeyB0eXBlOiAnU1RBUlRfUkVDT1JESU5HJyB9KTtcbiAgICAgICAgICAgIHNlbmRSZXNwb25zZShyZXMpO1xuICAgICAgICAgIH0gY2F0Y2ggKGUpIHsgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogU3RyaW5nKGUpIH0pOyB9XG4gICAgICAgICAgYnJlYWs7XG4gICAgICAgIH1cblxuICAgICAgICBjYXNlICdTVE9QX1JFQ09SRElORyc6IHtcbiAgICAgICAgICBjb25zdCB0YWJJZDogbnVtYmVyIHwgdW5kZWZpbmVkID0gbWVzc2FnZS50YWJJZDtcbiAgICAgICAgICBpZiAoIXRhYklkKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICftg60gSUQg7JeG7J2MJyB9KTsgcmV0dXJuOyB9XG4gICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGF3YWl0IGNocm9tZS50YWJzLnNlbmRNZXNzYWdlKHRhYklkLCB7IHR5cGU6ICdTVE9QX1JFQ09SRElORycgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgfSBjYXRjaCAoZSkgeyBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiBTdHJpbmcoZSkgfSk7IH1cbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ1RSQU5TQ1JJUFQnOlxuICAgICAgICBjYXNlICdSRUNPUkRJTkdfRVJST1InOlxuICAgICAgICAgIC8vIOyjvOyeheuQnCDsiqTtgazrpr3tirjsnZggc2VuZE1lc3NhZ2XqsIAg7J2066+4IHNpZGVwYW5lbOyXkCDsp4HsoJEg64+E64us7ZWoXG4gICAgICAgICAgLy8g7Jes6riw7IScIHJlbGF57ZWY66m0IHNpZGVwYW5lbOydtCAy67KIIOyImOyLoO2VqCDihpIgcmVsYXkg7KCc6rGwXG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgYnJlYWs7XG5cbiAgICAgICAgY2FzZSAnTUVFVElOR19FVkVOVCc6XG4gICAgICAgICAgLy8g7KO87J6FIOyKpO2BrOumve2KuCDihpIgYmFja2dyb3VuZCDihpIgc2lkZXBhbmVsIOumtOugiOydtFxuICAgICAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHsgdHlwZTogJ01FRVRJTkdfRVZFTlQnLCBldmVudDogbWVzc2FnZS5ldmVudCB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgYnJlYWs7XG5cbiAgICAgICAgY2FzZSAnTk9USU9OX1BBR0VfSUQnOlxuICAgICAgICAgIGNhY2hlZFBhZ2VJZCA9IG1lc3NhZ2UucGFnZUlkO1xuICAgICAgICAgIGNvbnNvbGUubG9nKCdbYmddIHBhZ2VfaWQ6JywgY2FjaGVkUGFnZUlkLCAndGFiOicsIHNlbmRlci50YWI/LmlkKTtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdOT1RJT05fUEFHRV9JRCcsIHBhZ2VJZDogbWVzc2FnZS5wYWdlSWQgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuXG4gICAgICAgIGNhc2UgJ0dFVF9QQUdFX0lEJzpcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSwgcGFnZUlkOiBjYWNoZWRQYWdlSWQgfSk7XG4gICAgICAgICAgYnJlYWs7XG5cbiAgICAgICAgZGVmYXVsdDpcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiBgdW5rbm93bjogJHttZXNzYWdlLnR5cGV9YCB9KTtcbiAgICAgIH1cbiAgICB9KSgpO1xuICAgIHJldHVybiB0cnVlO1xuICB9KTtcblxuICBjb25zb2xlLmxvZygnW2JhY2tncm91bmRdIHN0YXJ0ZWQnKTtcbn0pO1xuIiwiLy8gI3JlZ2lvbiBzbmlwcGV0XG5leHBvcnQgY29uc3QgYnJvd3NlciA9IGdsb2JhbFRoaXMuYnJvd3Nlcj8ucnVudGltZT8uaWRcbiAgPyBnbG9iYWxUaGlzLmJyb3dzZXJcbiAgOiBnbG9iYWxUaGlzLmNocm9tZTtcbi8vICNlbmRyZWdpb24gc25pcHBldFxuIiwiaW1wb3J0IHsgYnJvd3NlciBhcyBicm93c2VyJDEgfSBmcm9tIFwiQHd4dC1kZXYvYnJvd3NlclwiO1xuLy8jcmVnaW9uIHNyYy9icm93c2VyLnRzXG4vKipcbiogQ29udGFpbnMgdGhlIGBicm93c2VyYCBleHBvcnQgd2hpY2ggeW91IHNob3VsZCB1c2UgdG8gYWNjZXNzIHRoZSBleHRlbnNpb25cbiogQVBJcyBpbiB5b3VyIHByb2plY3Q6XG4qXG4qIGBgYHRzXG4qIGltcG9ydCB7IGJyb3dzZXIgfSBmcm9tICd3eHQvYnJvd3Nlcic7XG4qXG4qIGJyb3dzZXIucnVudGltZS5vbkluc3RhbGxlZC5hZGRMaXN0ZW5lcigoKSA9PiB7XG4qICAgLy8gLi4uXG4qIH0pO1xuKiBgYGBcbipcbiogQG1vZHVsZSB3eHQvYnJvd3NlclxuKi9cbmNvbnN0IGJyb3dzZXIgPSBicm93c2VyJDE7XG4vLyNlbmRyZWdpb25cbmV4cG9ydCB7IGJyb3dzZXIgfTtcbiIsIi8vIHNyYy9pbmRleC50c1xudmFyIF9NYXRjaFBhdHRlcm4gPSBjbGFzcyB7XG4gIGNvbnN0cnVjdG9yKG1hdGNoUGF0dGVybikge1xuICAgIGlmIChtYXRjaFBhdHRlcm4gPT09IFwiPGFsbF91cmxzPlwiKSB7XG4gICAgICB0aGlzLmlzQWxsVXJscyA9IHRydWU7XG4gICAgICB0aGlzLnByb3RvY29sTWF0Y2hlcyA9IFsuLi5fTWF0Y2hQYXR0ZXJuLlBST1RPQ09MU107XG4gICAgICB0aGlzLmhvc3RuYW1lTWF0Y2ggPSBcIipcIjtcbiAgICAgIHRoaXMucGF0aG5hbWVNYXRjaCA9IFwiKlwiO1xuICAgIH0gZWxzZSB7XG4gICAgICBjb25zdCBncm91cHMgPSAvKC4qKTpcXC9cXC8oLio/KShcXC8uKikvLmV4ZWMobWF0Y2hQYXR0ZXJuKTtcbiAgICAgIGlmIChncm91cHMgPT0gbnVsbClcbiAgICAgICAgdGhyb3cgbmV3IEludmFsaWRNYXRjaFBhdHRlcm4obWF0Y2hQYXR0ZXJuLCBcIkluY29ycmVjdCBmb3JtYXRcIik7XG4gICAgICBjb25zdCBbXywgcHJvdG9jb2wsIGhvc3RuYW1lLCBwYXRobmFtZV0gPSBncm91cHM7XG4gICAgICB2YWxpZGF0ZVByb3RvY29sKG1hdGNoUGF0dGVybiwgcHJvdG9jb2wpO1xuICAgICAgdmFsaWRhdGVIb3N0bmFtZShtYXRjaFBhdHRlcm4sIGhvc3RuYW1lKTtcbiAgICAgIHZhbGlkYXRlUGF0aG5hbWUobWF0Y2hQYXR0ZXJuLCBwYXRobmFtZSk7XG4gICAgICB0aGlzLnByb3RvY29sTWF0Y2hlcyA9IHByb3RvY29sID09PSBcIipcIiA/IFtcImh0dHBcIiwgXCJodHRwc1wiXSA6IFtwcm90b2NvbF07XG4gICAgICB0aGlzLmhvc3RuYW1lTWF0Y2ggPSBob3N0bmFtZTtcbiAgICAgIHRoaXMucGF0aG5hbWVNYXRjaCA9IHBhdGhuYW1lO1xuICAgIH1cbiAgfVxuICBpbmNsdWRlcyh1cmwpIHtcbiAgICBpZiAodGhpcy5pc0FsbFVybHMpXG4gICAgICByZXR1cm4gdHJ1ZTtcbiAgICBjb25zdCB1ID0gdHlwZW9mIHVybCA9PT0gXCJzdHJpbmdcIiA/IG5ldyBVUkwodXJsKSA6IHVybCBpbnN0YW5jZW9mIExvY2F0aW9uID8gbmV3IFVSTCh1cmwuaHJlZikgOiB1cmw7XG4gICAgcmV0dXJuICEhdGhpcy5wcm90b2NvbE1hdGNoZXMuZmluZCgocHJvdG9jb2wpID0+IHtcbiAgICAgIGlmIChwcm90b2NvbCA9PT0gXCJodHRwXCIpXG4gICAgICAgIHJldHVybiB0aGlzLmlzSHR0cE1hdGNoKHUpO1xuICAgICAgaWYgKHByb3RvY29sID09PSBcImh0dHBzXCIpXG4gICAgICAgIHJldHVybiB0aGlzLmlzSHR0cHNNYXRjaCh1KTtcbiAgICAgIGlmIChwcm90b2NvbCA9PT0gXCJmaWxlXCIpXG4gICAgICAgIHJldHVybiB0aGlzLmlzRmlsZU1hdGNoKHUpO1xuICAgICAgaWYgKHByb3RvY29sID09PSBcImZ0cFwiKVxuICAgICAgICByZXR1cm4gdGhpcy5pc0Z0cE1hdGNoKHUpO1xuICAgICAgaWYgKHByb3RvY29sID09PSBcInVyblwiKVxuICAgICAgICByZXR1cm4gdGhpcy5pc1Vybk1hdGNoKHUpO1xuICAgIH0pO1xuICB9XG4gIGlzSHR0cE1hdGNoKHVybCkge1xuICAgIHJldHVybiB1cmwucHJvdG9jb2wgPT09IFwiaHR0cDpcIiAmJiB0aGlzLmlzSG9zdFBhdGhNYXRjaCh1cmwpO1xuICB9XG4gIGlzSHR0cHNNYXRjaCh1cmwpIHtcbiAgICByZXR1cm4gdXJsLnByb3RvY29sID09PSBcImh0dHBzOlwiICYmIHRoaXMuaXNIb3N0UGF0aE1hdGNoKHVybCk7XG4gIH1cbiAgaXNIb3N0UGF0aE1hdGNoKHVybCkge1xuICAgIGlmICghdGhpcy5ob3N0bmFtZU1hdGNoIHx8ICF0aGlzLnBhdGhuYW1lTWF0Y2gpXG4gICAgICByZXR1cm4gZmFsc2U7XG4gICAgY29uc3QgaG9zdG5hbWVNYXRjaFJlZ2V4cyA9IFtcbiAgICAgIHRoaXMuY29udmVydFBhdHRlcm5Ub1JlZ2V4KHRoaXMuaG9zdG5hbWVNYXRjaCksXG4gICAgICB0aGlzLmNvbnZlcnRQYXR0ZXJuVG9SZWdleCh0aGlzLmhvc3RuYW1lTWF0Y2gucmVwbGFjZSgvXlxcKlxcLi8sIFwiXCIpKVxuICAgIF07XG4gICAgY29uc3QgcGF0aG5hbWVNYXRjaFJlZ2V4ID0gdGhpcy5jb252ZXJ0UGF0dGVyblRvUmVnZXgodGhpcy5wYXRobmFtZU1hdGNoKTtcbiAgICByZXR1cm4gISFob3N0bmFtZU1hdGNoUmVnZXhzLmZpbmQoKHJlZ2V4KSA9PiByZWdleC50ZXN0KHVybC5ob3N0bmFtZSkpICYmIHBhdGhuYW1lTWF0Y2hSZWdleC50ZXN0KHVybC5wYXRobmFtZSk7XG4gIH1cbiAgaXNGaWxlTWF0Y2godXJsKSB7XG4gICAgdGhyb3cgRXJyb3IoXCJOb3QgaW1wbGVtZW50ZWQ6IGZpbGU6Ly8gcGF0dGVybiBtYXRjaGluZy4gT3BlbiBhIFBSIHRvIGFkZCBzdXBwb3J0XCIpO1xuICB9XG4gIGlzRnRwTWF0Y2godXJsKSB7XG4gICAgdGhyb3cgRXJyb3IoXCJOb3QgaW1wbGVtZW50ZWQ6IGZ0cDovLyBwYXR0ZXJuIG1hdGNoaW5nLiBPcGVuIGEgUFIgdG8gYWRkIHN1cHBvcnRcIik7XG4gIH1cbiAgaXNVcm5NYXRjaCh1cmwpIHtcbiAgICB0aHJvdyBFcnJvcihcIk5vdCBpbXBsZW1lbnRlZDogdXJuOi8vIHBhdHRlcm4gbWF0Y2hpbmcuIE9wZW4gYSBQUiB0byBhZGQgc3VwcG9ydFwiKTtcbiAgfVxuICBjb252ZXJ0UGF0dGVyblRvUmVnZXgocGF0dGVybikge1xuICAgIGNvbnN0IGVzY2FwZWQgPSB0aGlzLmVzY2FwZUZvclJlZ2V4KHBhdHRlcm4pO1xuICAgIGNvbnN0IHN0YXJzUmVwbGFjZWQgPSBlc2NhcGVkLnJlcGxhY2UoL1xcXFxcXCovZywgXCIuKlwiKTtcbiAgICByZXR1cm4gUmVnRXhwKGBeJHtzdGFyc1JlcGxhY2VkfSRgKTtcbiAgfVxuICBlc2NhcGVGb3JSZWdleChzdHJpbmcpIHtcbiAgICByZXR1cm4gc3RyaW5nLnJlcGxhY2UoL1suKis/XiR7fSgpfFtcXF1cXFxcXS9nLCBcIlxcXFwkJlwiKTtcbiAgfVxufTtcbnZhciBNYXRjaFBhdHRlcm4gPSBfTWF0Y2hQYXR0ZXJuO1xuTWF0Y2hQYXR0ZXJuLlBST1RPQ09MUyA9IFtcImh0dHBcIiwgXCJodHRwc1wiLCBcImZpbGVcIiwgXCJmdHBcIiwgXCJ1cm5cIl07XG52YXIgSW52YWxpZE1hdGNoUGF0dGVybiA9IGNsYXNzIGV4dGVuZHMgRXJyb3Ige1xuICBjb25zdHJ1Y3RvcihtYXRjaFBhdHRlcm4sIHJlYXNvbikge1xuICAgIHN1cGVyKGBJbnZhbGlkIG1hdGNoIHBhdHRlcm4gXCIke21hdGNoUGF0dGVybn1cIjogJHtyZWFzb259YCk7XG4gIH1cbn07XG5mdW5jdGlvbiB2YWxpZGF0ZVByb3RvY29sKG1hdGNoUGF0dGVybiwgcHJvdG9jb2wpIHtcbiAgaWYgKCFNYXRjaFBhdHRlcm4uUFJPVE9DT0xTLmluY2x1ZGVzKHByb3RvY29sKSAmJiBwcm90b2NvbCAhPT0gXCIqXCIpXG4gICAgdGhyb3cgbmV3IEludmFsaWRNYXRjaFBhdHRlcm4oXG4gICAgICBtYXRjaFBhdHRlcm4sXG4gICAgICBgJHtwcm90b2NvbH0gbm90IGEgdmFsaWQgcHJvdG9jb2wgKCR7TWF0Y2hQYXR0ZXJuLlBST1RPQ09MUy5qb2luKFwiLCBcIil9KWBcbiAgICApO1xufVxuZnVuY3Rpb24gdmFsaWRhdGVIb3N0bmFtZShtYXRjaFBhdHRlcm4sIGhvc3RuYW1lKSB7XG4gIGlmIChob3N0bmFtZS5pbmNsdWRlcyhcIjpcIikpXG4gICAgdGhyb3cgbmV3IEludmFsaWRNYXRjaFBhdHRlcm4obWF0Y2hQYXR0ZXJuLCBgSG9zdG5hbWUgY2Fubm90IGluY2x1ZGUgYSBwb3J0YCk7XG4gIGlmIChob3N0bmFtZS5pbmNsdWRlcyhcIipcIikgJiYgaG9zdG5hbWUubGVuZ3RoID4gMSAmJiAhaG9zdG5hbWUuc3RhcnRzV2l0aChcIiouXCIpKVxuICAgIHRocm93IG5ldyBJbnZhbGlkTWF0Y2hQYXR0ZXJuKFxuICAgICAgbWF0Y2hQYXR0ZXJuLFxuICAgICAgYElmIHVzaW5nIGEgd2lsZGNhcmQgKCopLCBpdCBtdXN0IGdvIGF0IHRoZSBzdGFydCBvZiB0aGUgaG9zdG5hbWVgXG4gICAgKTtcbn1cbmZ1bmN0aW9uIHZhbGlkYXRlUGF0aG5hbWUobWF0Y2hQYXR0ZXJuLCBwYXRobmFtZSkge1xuICByZXR1cm47XG59XG5leHBvcnQge1xuICBJbnZhbGlkTWF0Y2hQYXR0ZXJuLFxuICBNYXRjaFBhdHRlcm5cbn07XG4iXSwibmFtZXMiOlsid3MiLCJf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QU0sSUFBSTtBQUFBLFFBQ1I7QUFBQSxRQUNBLEdBQUcsUUFBUSwwQkFBMEIsYUFBYSxVQUFVLEtBQUssSUFBSSxDQUFDO0FBQUEsTUFDNUU7QUFBQSxFQUNBO0FBQ0EsV0FBUyxpQkFBaUIsY0FBYyxVQUFVO0FBQ2hELFFBQUksU0FBUyxTQUFTLEdBQUc7QUFDdkIsWUFBTSxJQUFJLG9CQUFvQixjQUFjLGdDQUFnQztBQUM5RSxRQUFJLFNBQVMsU0FBUyxHQUFHLEtBQUssU0FBUyxTQUFTLEtBQUssQ0FBQyxTQUFTLFdBQVcsSUFBSTtBQUM1RSxZQUFNLElBQUk7QUFBQSxRQUNSO0FBQUEsUUFDQTtBQUFBLE1BQ047QUFBQSxFQUNBOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7IiwieF9nb29nbGVfaWdub3JlTGlzdCI6WzAsMiwzLDRdfQ==
