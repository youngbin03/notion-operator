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
    async function startRecording(workspaceConfig) {
      globalThis.__wsWorkspaceConfig = workspaceConfig ?? null;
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
        if (globalThis.__wsWorkspaceConfig) {
          ws2.send(JSON.stringify({
            type: "workspace_config",
            config: globalThis.__wsWorkspaceConfig
          }));
        }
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
          } else if (msg.type === "notion_update") {
            chrome.runtime.sendMessage({
              type: "NOTION_UPDATE",
              status: msg.status,
              action: msg.action,
              detail: msg.detail
            }).catch(() => {
            });
          } else if (msg.type === "meeting_page_created") {
            chrome.runtime.sendMessage({
              type: "MEETING_PAGE_CREATED",
              pageId: msg.pageId,
              pageUrl: msg.pageUrl
            }).catch(() => {
            });
          } else if (msg.type === "config_updated" && msg.config) {
            chrome.storage.local.set({ workspaceConfig: msg.config }).catch(() => {
            });
            chrome.runtime.sendMessage({
              type: "CONFIG_UPDATED",
              config: msg.config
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
        startRecording(msg.workspaceConfig).then(() => reply({ ok: true })).catch((e) => {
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
              const res = await chrome.tabs.sendMessage(tabId, {
                type: "START_RECORDING",
                workspaceConfig: message.workspaceConfig
              });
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
          case "NOTION_UPDATE":
            chrome.runtime.sendMessage({
              type: "NOTION_UPDATE",
              status: message.status,
              action: message.action,
              detail: message.detail
            }).catch(() => {
            });
            sendResponse({ ok: true });
            break;
          case "MEETING_PAGE_CREATED":
            chrome.runtime.sendMessage({
              type: "MEETING_PAGE_CREATED",
              pageId: message.pageId,
              pageUrl: message.pageUrl
            }).catch(() => {
            });
            sendResponse({ ok: true });
            break;
          case "CONFIG_UPDATED":
            if (message.config) {
              chrome.storage.local.set({ workspaceConfig: message.config }).catch(() => {
              });
            }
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
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiYmFja2dyb3VuZC5qcyIsInNvdXJjZXMiOlsiLi4vLi4vLi4vLi4vbm9kZV9tb2R1bGVzLy5wbnBtL3d4dEAwLjIwLjE5X0B0eXBlcytub2RlQDIyLjE5LjE1X2ppdGlAMi42LjFfbGlnaHRuaW5nY3NzQDEuMzIuMF9yb2xsdXBANC41OS4wX3RzeEA0LjIxLjAvbm9kZV9tb2R1bGVzL3d4dC9kaXN0L3V0aWxzL2RlZmluZS1iYWNrZ3JvdW5kLm1qcyIsIi4uLy4uL2VudHJ5cG9pbnRzL2JhY2tncm91bmQvaW5kZXgudHMiLCIuLi8uLi8uLi8uLi9ub2RlX21vZHVsZXMvLnBucG0vQHd4dC1kZXYrYnJvd3NlckAwLjEuMzgvbm9kZV9tb2R1bGVzL0B3eHQtZGV2L2Jyb3dzZXIvc3JjL2luZGV4Lm1qcyIsIi4uLy4uLy4uLy4uL25vZGVfbW9kdWxlcy8ucG5wbS93eHRAMC4yMC4xOV9AdHlwZXMrbm9kZUAyMi4xOS4xNV9qaXRpQDIuNi4xX2xpZ2h0bmluZ2Nzc0AxLjMyLjBfcm9sbHVwQDQuNTkuMF90c3hANC4yMS4wL25vZGVfbW9kdWxlcy93eHQvZGlzdC9icm93c2VyLm1qcyIsIi4uLy4uLy4uLy4uL25vZGVfbW9kdWxlcy8ucG5wbS9Ad2ViZXh0LWNvcmUrbWF0Y2gtcGF0dGVybnNAMS4wLjMvbm9kZV9tb2R1bGVzL0B3ZWJleHQtY29yZS9tYXRjaC1wYXR0ZXJucy9saWIvaW5kZXguanMiXSwic291cmNlc0NvbnRlbnQiOlsiLy8jcmVnaW9uIHNyYy91dGlscy9kZWZpbmUtYmFja2dyb3VuZC50c1xuZnVuY3Rpb24gZGVmaW5lQmFja2dyb3VuZChhcmcpIHtcblx0aWYgKGFyZyA9PSBudWxsIHx8IHR5cGVvZiBhcmcgPT09IFwiZnVuY3Rpb25cIikgcmV0dXJuIHsgbWFpbjogYXJnIH07XG5cdHJldHVybiBhcmc7XG59XG4vLyNlbmRyZWdpb25cbmV4cG9ydCB7IGRlZmluZUJhY2tncm91bmQgfTtcbiIsImltcG9ydCB7IGRlZmluZUJhY2tncm91bmQgfSBmcm9tICd3eHQvdXRpbHMvZGVmaW5lLWJhY2tncm91bmQnO1xuXG4vLyDilIDilIAg7YOt7JeQIOyjvOyehe2VoCDroIjsvZTrjZQgKHNlbGYtY29udGFpbmVkKSDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIBcbmZ1bmN0aW9uIHNldHVwUmVjb3JkZXJJblRhYigpIHtcbiAgaWYgKChnbG9iYWxUaGlzIGFzIHsgX19yZWNvcmRlclJlYWR5PzogYm9vbGVhbiB9KS5fX3JlY29yZGVyUmVhZHkpIHJldHVybjtcbiAgKGdsb2JhbFRoaXMgYXMgeyBfX3JlY29yZGVyUmVhZHk/OiBib29sZWFuIH0pLl9fcmVjb3JkZXJSZWFkeSA9IHRydWU7XG5cbiAgY29uc3QgV1NfVVJMID0gJ3dzOi8vbG9jYWxob3N0OjMwMDEnO1xuICBjb25zdCBTQU1QTEVfUkFURSA9IDE2MDAwO1xuICBjb25zdCBGTFVTSF9NUyA9IDI1MDtcbiAgY29uc3QgUFJPQ0VTU09SX0NPREUgPSBbXG4gICAgJ2NsYXNzIEF1ZGlvUHJvY2Vzc29yIGV4dGVuZHMgQXVkaW9Xb3JrbGV0UHJvY2Vzc29yIHsnLFxuICAgICcgIHByb2Nlc3MoaW5wdXRzKSB7JyxcbiAgICAnICAgIGNvbnN0IGNoID0gaW5wdXRzWzBdPy5bMF07JyxcbiAgICAnICAgIGlmIChjaCkgeycsXG4gICAgJyAgICAgIGNvbnN0IGkxNiA9IG5ldyBJbnQxNkFycmF5KGNoLmxlbmd0aCk7JyxcbiAgICAnICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjaC5sZW5ndGg7IGkrKykgeycsXG4gICAgJyAgICAgICAgY29uc3QgcyA9IE1hdGgubWF4KC0xLCBNYXRoLm1pbigxLCBjaFtpXSkpOycsXG4gICAgJyAgICAgICAgaTE2W2ldID0gcyA8IDAgPyBzICogMHg4MDAwIDogcyAqIDB4N0ZGRjsnLFxuICAgICcgICAgICB9JyxcbiAgICAnICAgICAgdGhpcy5wb3J0LnBvc3RNZXNzYWdlKGkxNi5idWZmZXIsIFtpMTYuYnVmZmVyXSk7JyxcbiAgICAnICAgIH0nLFxuICAgICcgICAgcmV0dXJuIHRydWU7JyxcbiAgICAnICB9JyxcbiAgICAnfScsXG4gICAgXCJyZWdpc3RlclByb2Nlc3NvcignYXVkaW8tcHJvY2Vzc29yJywgQXVkaW9Qcm9jZXNzb3IpO1wiLFxuICBdLmpvaW4oJ1xcbicpO1xuXG4gIGxldCBtZWRpYVN0cmVhbTogTWVkaWFTdHJlYW0gfCBudWxsID0gbnVsbDtcbiAgbGV0IGF1ZGlvQ29udGV4dDogQXVkaW9Db250ZXh0IHwgbnVsbCA9IG51bGw7XG4gIGxldCB3czogV2ViU29ja2V0IHwgbnVsbCA9IG51bGw7XG4gIGxldCBmbHVzaFRpbWVyOiBSZXR1cm5UeXBlPHR5cGVvZiBzZXRJbnRlcnZhbD4gfCBudWxsID0gbnVsbDtcbiAgbGV0IHBjbUJ1ZmZlcjogSW50MTZBcnJheVtdID0gW107XG4gIGxldCBjYXB0dXJlQ2xlYW51cDogKCgpID0+IHZvaWQpIHwgbnVsbCA9IG51bGw7XG5cbiAgYXN5bmMgZnVuY3Rpb24gc3RhcnRSZWNvcmRpbmcod29ya3NwYWNlQ29uZmlnPzogdW5rbm93bik6IFByb21pc2U8dm9pZD4ge1xuICAgIChnbG9iYWxUaGlzIGFzIHsgX193c1dvcmtzcGFjZUNvbmZpZz86IHVua25vd24gfSkuX193c1dvcmtzcGFjZUNvbmZpZyA9IHdvcmtzcGFjZUNvbmZpZyA/PyBudWxsO1xuICAgIGlmIChtZWRpYVN0cmVhbSkgcmV0dXJuO1xuICAgIG1lZGlhU3RyZWFtID0gYXdhaXQgbmF2aWdhdG9yLm1lZGlhRGV2aWNlcy5nZXRVc2VyTWVkaWEoe1xuICAgICAgYXVkaW86IHsgY2hhbm5lbENvdW50OiAxLCBlY2hvQ2FuY2VsbGF0aW9uOiB0cnVlLCBub2lzZVN1cHByZXNzaW9uOiB0cnVlIH0sXG4gICAgfSk7XG4gICAgYXVkaW9Db250ZXh0ID0gbmV3IEF1ZGlvQ29udGV4dCh7IHNhbXBsZVJhdGU6IFNBTVBMRV9SQVRFIH0pO1xuICAgIGNvbnN0IHNvdXJjZSA9IGF1ZGlvQ29udGV4dC5jcmVhdGVNZWRpYVN0cmVhbVNvdXJjZShtZWRpYVN0cmVhbSk7XG5cbiAgICB0cnkge1xuICAgICAgY29uc3QgYmxvYiA9IG5ldyBCbG9iKFtQUk9DRVNTT1JfQ09ERV0sIHsgdHlwZTogJ2FwcGxpY2F0aW9uL2phdmFzY3JpcHQnIH0pO1xuICAgICAgY29uc3QgYmxvYlVybCA9IFVSTC5jcmVhdGVPYmplY3RVUkwoYmxvYik7XG4gICAgICBhd2FpdCBhdWRpb0NvbnRleHQuYXVkaW9Xb3JrbGV0LmFkZE1vZHVsZShibG9iVXJsKTtcbiAgICAgIFVSTC5yZXZva2VPYmplY3RVUkwoYmxvYlVybCk7XG4gICAgICBjb25zdCB3b3JrbGV0ID0gbmV3IEF1ZGlvV29ya2xldE5vZGUoYXVkaW9Db250ZXh0LCAnYXVkaW8tcHJvY2Vzc29yJyk7XG4gICAgICB3b3JrbGV0LnBvcnQub25tZXNzYWdlID0gKGU6IE1lc3NhZ2VFdmVudDxBcnJheUJ1ZmZlcj4pID0+IHBjbUJ1ZmZlci5wdXNoKG5ldyBJbnQxNkFycmF5KGUuZGF0YSkpO1xuICAgICAgc291cmNlLmNvbm5lY3Qod29ya2xldCk7XG4gICAgICBjYXB0dXJlQ2xlYW51cCA9ICgpID0+IHsgc291cmNlLmRpc2Nvbm5lY3QoKTsgd29ya2xldC5kaXNjb25uZWN0KCk7IH07XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBlc2xpbnQtZGlzYWJsZS1uZXh0LWxpbmUgQHR5cGVzY3JpcHQtZXNsaW50L25vLWRlcHJlY2F0ZWRcbiAgICAgIGNvbnN0IHByb2MgPSBhdWRpb0NvbnRleHQuY3JlYXRlU2NyaXB0UHJvY2Vzc29yKDQwOTYsIDEsIDEpO1xuICAgICAgcHJvYy5vbmF1ZGlvcHJvY2VzcyA9IChlOiBBdWRpb1Byb2Nlc3NpbmdFdmVudCkgPT4ge1xuICAgICAgICBjb25zdCBmMzIgPSBlLmlucHV0QnVmZmVyLmdldENoYW5uZWxEYXRhKDApO1xuICAgICAgICBjb25zdCBpMTYgPSBuZXcgSW50MTZBcnJheShmMzIubGVuZ3RoKTtcbiAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBmMzIubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgICBjb25zdCBzID0gTWF0aC5tYXgoLTEsIE1hdGgubWluKDEsIGYzMltpXSkpO1xuICAgICAgICAgIGkxNltpXSA9IHMgPCAwID8gcyAqIDB4ODAwMCA6IHMgKiAweDdGRkY7XG4gICAgICAgIH1cbiAgICAgICAgcGNtQnVmZmVyLnB1c2goaTE2KTtcbiAgICAgIH07XG4gICAgICBjb25zdCBzaWxlbnQgPSBhdWRpb0NvbnRleHQuY3JlYXRlR2FpbigpO1xuICAgICAgc2lsZW50LmdhaW4udmFsdWUgPSAwO1xuICAgICAgc291cmNlLmNvbm5lY3QocHJvYyk7IHByb2MuY29ubmVjdChzaWxlbnQpOyBzaWxlbnQuY29ubmVjdChhdWRpb0NvbnRleHQuZGVzdGluYXRpb24pO1xuICAgICAgY2FwdHVyZUNsZWFudXAgPSAoKSA9PiB7IHNvdXJjZS5kaXNjb25uZWN0KCk7IHByb2MuZGlzY29ubmVjdCgpOyBzaWxlbnQuZGlzY29ubmVjdCgpOyB9O1xuICAgIH1cblxuICAgIHdzID0gbmV3IFdlYlNvY2tldChXU19VUkwpO1xuICAgIHdzLmJpbmFyeVR5cGUgPSAnYXJyYXlidWZmZXInO1xuICAgIHdzLm9ub3BlbiA9ICgpID0+IHtcbiAgICAgIGZsdXNoVGltZXIgPSBzZXRJbnRlcnZhbCgoKSA9PiB7XG4gICAgICAgIGlmICghd3MgfHwgd3MucmVhZHlTdGF0ZSAhPT0gV2ViU29ja2V0Lk9QRU4gfHwgIXBjbUJ1ZmZlci5sZW5ndGgpIHJldHVybjtcbiAgICAgICAgY29uc3QgdG90YWwgPSBwY21CdWZmZXIucmVkdWNlKChzLCBiKSA9PiBzICsgYi5sZW5ndGgsIDApO1xuICAgICAgICBjb25zdCBvdXQgPSBuZXcgSW50MTZBcnJheSh0b3RhbCk7XG4gICAgICAgIGxldCBvZmYgPSAwO1xuICAgICAgICBmb3IgKGNvbnN0IGMgb2YgcGNtQnVmZmVyKSB7IG91dC5zZXQoYywgb2ZmKTsgb2ZmICs9IGMubGVuZ3RoOyB9XG4gICAgICAgIHBjbUJ1ZmZlciA9IFtdO1xuICAgICAgICB3cy5zZW5kKG91dC5idWZmZXIpO1xuICAgICAgfSwgRkxVU0hfTVMpO1xuXG4gICAgICAvLyDsm4ztgazsiqTtjpjsnbTsiqQg7ISk7KCV7J2EIOyEnOuyhOyXkCDsoITri6wgKO2ajOydmOuhnSDtjpjsnbTsp4Ag7IOd7ISxIO2KuOumrOqxsClcbiAgICAgIGlmICgoZ2xvYmFsVGhpcyBhcyB7IF9fd3NXb3Jrc3BhY2VDb25maWc/OiB1bmtub3duIH0pLl9fd3NXb3Jrc3BhY2VDb25maWcpIHtcbiAgICAgICAgd3Muc2VuZChKU09OLnN0cmluZ2lmeSh7XG4gICAgICAgICAgdHlwZTogICAnd29ya3NwYWNlX2NvbmZpZycsXG4gICAgICAgICAgY29uZmlnOiAoZ2xvYmFsVGhpcyBhcyB7IF9fd3NXb3Jrc3BhY2VDb25maWc/OiB1bmtub3duIH0pLl9fd3NXb3Jrc3BhY2VDb25maWcsXG4gICAgICAgIH0pKTtcbiAgICAgIH1cbiAgICB9O1xuICAgIHdzLm9ubWVzc2FnZSA9IChlOiBNZXNzYWdlRXZlbnQpID0+IHtcbiAgICAgIGlmICh0eXBlb2YgZS5kYXRhICE9PSAnc3RyaW5nJykgcmV0dXJuO1xuICAgICAgdHJ5IHtcbiAgICAgICAgY29uc3QgbXNnID0gSlNPTi5wYXJzZShlLmRhdGEpIGFzIHtcbiAgICAgICAgICB0eXBlOiBzdHJpbmc7IGlzX2ZpbmFsPzogYm9vbGVhbjsgc3BlYWtlcj86IG51bWJlcjtcbiAgICAgICAgICB0ZXh0Pzogc3RyaW5nOyB0aW1lc3RhbXA/OiBudW1iZXI7IGNvbmZpZGVuY2U/OiBudW1iZXI7XG4gICAgICAgICAgZXZlbnQ/OiB1bmtub3duOyBjb25maWc/OiB1bmtub3duO1xuICAgICAgICAgIHN0YXR1cz86IHN0cmluZzsgYWN0aW9uPzogc3RyaW5nOyBkZXRhaWw/OiBzdHJpbmc7XG4gICAgICAgICAgcGFnZUlkPzogc3RyaW5nOyBwYWdlVXJsPzogc3RyaW5nO1xuICAgICAgICB9O1xuICAgICAgICBpZiAobXNnLnR5cGUgPT09ICd0cmFuc2NyaXB0JyAmJiBtc2cudGV4dCkge1xuICAgICAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHtcbiAgICAgICAgICAgIHR5cGU6ICdUUkFOU0NSSVBUJyxcbiAgICAgICAgICAgIGlzRmluYWw6IG1zZy5pc19maW5hbCA/PyBmYWxzZSxcbiAgICAgICAgICAgIHNwZWFrZXI6IG1zZy5zcGVha2VyID8/IDAsXG4gICAgICAgICAgICB0ZXh0OiBtc2cudGV4dCxcbiAgICAgICAgICAgIHRpbWVzdGFtcDogbXNnLnRpbWVzdGFtcCA/PyAwLFxuICAgICAgICAgICAgY29uZmlkZW5jZTogbXNnLmNvbmZpZGVuY2UgPz8gMCxcbiAgICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgIH0gZWxzZSBpZiAobXNnLnR5cGUgPT09ICdtZWV0aW5nX2V2ZW50JyAmJiBtc2cuZXZlbnQpIHtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAnTUVFVElOR19FVkVOVCcsXG4gICAgICAgICAgICBldmVudDogbXNnLmV2ZW50LFxuICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgfSBlbHNlIGlmIChtc2cudHlwZSA9PT0gJ25vdGlvbl91cGRhdGUnKSB7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogICAnTk9USU9OX1VQREFURScsXG4gICAgICAgICAgICBzdGF0dXM6IG1zZy5zdGF0dXMsXG4gICAgICAgICAgICBhY3Rpb246IG1zZy5hY3Rpb24sXG4gICAgICAgICAgICBkZXRhaWw6IG1zZy5kZXRhaWwsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICB9IGVsc2UgaWYgKG1zZy50eXBlID09PSAnbWVldGluZ19wYWdlX2NyZWF0ZWQnKSB7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogICAgJ01FRVRJTkdfUEFHRV9DUkVBVEVEJyxcbiAgICAgICAgICAgIHBhZ2VJZDogIG1zZy5wYWdlSWQsXG4gICAgICAgICAgICBwYWdlVXJsOiBtc2cucGFnZVVybCxcbiAgICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgIH0gZWxzZSBpZiAobXNnLnR5cGUgPT09ICdjb25maWdfdXBkYXRlZCcgJiYgbXNnLmNvbmZpZykge1xuICAgICAgICAgIC8vIOyEnOuyhOyXkOyEnCBhdXRvLWNyZWF0ZeuQnCBEQiBJROulvCBjaHJvbWUuc3RvcmFnZeyXkCDsoIDsnqVcbiAgICAgICAgICBjaHJvbWUuc3RvcmFnZS5sb2NhbC5zZXQoeyB3b3Jrc3BhY2VDb25maWc6IG1zZy5jb25maWcgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHtcbiAgICAgICAgICAgIHR5cGU6ICAgJ0NPTkZJR19VUERBVEVEJyxcbiAgICAgICAgICAgIGNvbmZpZzogbXNnLmNvbmZpZyxcbiAgICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgIH1cbiAgICAgIH0gY2F0Y2ggeyAvKiovIH1cbiAgICB9O1xuICAgIHdzLm9uZXJyb3IgPSAoKSA9PiB7XG4gICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdSRUNPUkRJTkdfRVJST1InLCBlcnJvcjogJ+yEnOuyhCDsl7DqsrAg7Iuk7YyoICh3czovL2xvY2FsaG9zdDozMDAxKScgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgc3RvcFJlY29yZGluZygpO1xuICAgIH07XG4gICAgd3Mub25jbG9zZSA9IChldjogQ2xvc2VFdmVudCkgPT4ge1xuICAgICAgaWYgKGV2LmNvZGUgIT09IDEwMDAgJiYgbWVkaWFTdHJlYW0pIHtcbiAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2UoeyB0eXBlOiAnUkVDT1JESU5HX0VSUk9SJywgZXJyb3I6ICfshJzrsoQg7Jew6rKw7J20IOuBiuyWtOyhjOyKteuLiOuLpC4nIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgIH1cbiAgICAgIHN0b3BSZWNvcmRpbmcoKTtcbiAgICB9O1xuICB9XG5cbiAgZnVuY3Rpb24gc3RvcFJlY29yZGluZygpIHtcbiAgICBpZiAoZmx1c2hUaW1lcikgeyBjbGVhckludGVydmFsKGZsdXNoVGltZXIpOyBmbHVzaFRpbWVyID0gbnVsbDsgfVxuICAgIGNhcHR1cmVDbGVhbnVwPy4oKTsgY2FwdHVyZUNsZWFudXAgPSBudWxsO1xuICAgIG1lZGlhU3RyZWFtPy5nZXRUcmFja3MoKS5mb3JFYWNoKHQgPT4gdC5zdG9wKCkpOyBtZWRpYVN0cmVhbSA9IG51bGw7XG4gICAgYXVkaW9Db250ZXh0Py5jbG9zZSgpLmNhdGNoKCgpID0+IHt9KTsgYXVkaW9Db250ZXh0ID0gbnVsbDtcbiAgICB3cz8uY2xvc2UoKTsgd3MgPSBudWxsOyBwY21CdWZmZXIgPSBbXTtcbiAgfVxuXG4gIGNocm9tZS5ydW50aW1lLm9uTWVzc2FnZS5hZGRMaXN0ZW5lcigoXG4gICAgbXNnOiB7IHR5cGU6IHN0cmluZzsgd29ya3NwYWNlQ29uZmlnPzogdW5rbm93biB9LFxuICAgIF9zOiBjaHJvbWUucnVudGltZS5NZXNzYWdlU2VuZGVyLFxuICAgIHJlcGx5OiAocjogeyBvazogYm9vbGVhbjsgZXJyb3I/OiBzdHJpbmcgfSkgPT4gdm9pZCxcbiAgKSA9PiB7XG4gICAgaWYgKG1zZy50eXBlID09PSAnU1RBUlRfUkVDT1JESU5HJykge1xuICAgICAgc3RhcnRSZWNvcmRpbmcobXNnLndvcmtzcGFjZUNvbmZpZylcbiAgICAgICAgLnRoZW4oKCkgPT4gcmVwbHkoeyBvazogdHJ1ZSB9KSlcbiAgICAgICAgLmNhdGNoKChlOiBFcnJvcikgPT4ge1xuICAgICAgICAgIGxldCBlcnJvciA9IGBbJHtlLm5hbWV9XSAke2UubWVzc2FnZX1gO1xuICAgICAgICAgIGlmIChlLm5hbWUgPT09ICdOb3RBbGxvd2VkRXJyb3InKSBlcnJvciA9ICfrp4jsnbTtgawg6raM7ZWc7J20IO2VhOyalO2VqeuLiOuLpC5cXG7so7zshozssL0g8J+UkiDihpIg66eI7J207YGsIOKGkiDtl4jsmqknO1xuICAgICAgICAgIGVsc2UgaWYgKGUubmFtZSA9PT0gJ05vdEZvdW5kRXJyb3InKSBlcnJvciA9ICfrp4jsnbTtgazrpbwg7LC+7J2EIOyImCDsl4bsirXri4jri6QuJztcbiAgICAgICAgICByZXBseSh7IG9rOiBmYWxzZSwgZXJyb3IgfSk7XG4gICAgICAgIH0pO1xuICAgICAgcmV0dXJuIHRydWU7XG4gICAgfVxuICAgIGlmIChtc2cudHlwZSA9PT0gJ1NUT1BfUkVDT1JESU5HJykgeyBzdG9wUmVjb3JkaW5nKCk7IHJlcGx5KHsgb2s6IHRydWUgfSk7IH1cbiAgfSk7XG59XG5cbi8vIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgFxuXG5leHBvcnQgZGVmYXVsdCBkZWZpbmVCYWNrZ3JvdW5kKCgpID0+IHtcbiAgbGV0IGNhY2hlZFBhZ2VJZDogc3RyaW5nIHwgbnVsbCA9IG51bGw7XG5cbiAgLy8g4pSA4pSAIOyVhOydtOy9mCDtgbTrpq0g4oaSIFNpZGUgUGFuZWwg7J6Q64+ZIOyXtOq4sCDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIBcbiAgY2hyb21lLnNpZGVQYW5lbC5zZXRQYW5lbEJlaGF2aW9yKHsgb3BlblBhbmVsT25BY3Rpb25DbGljazogdHJ1ZSB9KS5jYXRjaChjb25zb2xlLmVycm9yKTtcblxuICAvLyDilIDilIAg66mU7Iuc7KeAIOudvOyasO2MhSDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIBcbiAgY2hyb21lLnJ1bnRpbWUub25NZXNzYWdlLmFkZExpc3RlbmVyKChtZXNzYWdlLCBzZW5kZXIsIHNlbmRSZXNwb25zZSkgPT4ge1xuICAgIChhc3luYyAoKSA9PiB7XG4gICAgICBzd2l0Y2ggKG1lc3NhZ2UudHlwZSkge1xuXG4gICAgICAgIGNhc2UgJ1NUQVJUX1JFQ09SRElORyc6IHtcbiAgICAgICAgICBjb25zdCB0YWJJZDogbnVtYmVyIHwgdW5kZWZpbmVkID0gbWVzc2FnZS50YWJJZDtcbiAgICAgICAgICBpZiAoIXRhYklkKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICftg60gSUQg7JeG7J2MJyB9KTsgcmV0dXJuOyB9XG4gICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGF3YWl0IGNocm9tZS5zY3JpcHRpbmcuZXhlY3V0ZVNjcmlwdCh7IHRhcmdldDogeyB0YWJJZCB9LCB3b3JsZDogJ0lTT0xBVEVEJywgZnVuYzogc2V0dXBSZWNvcmRlckluVGFiIH0pO1xuICAgICAgICAgICAgY29uc3QgcmVzID0gYXdhaXQgY2hyb21lLnRhYnMuc2VuZE1lc3NhZ2UodGFiSWQsIHtcbiAgICAgICAgICAgICAgdHlwZTogJ1NUQVJUX1JFQ09SRElORycsXG4gICAgICAgICAgICAgIHdvcmtzcGFjZUNvbmZpZzogbWVzc2FnZS53b3Jrc3BhY2VDb25maWcsXG4gICAgICAgICAgICB9KTtcbiAgICAgICAgICAgIHNlbmRSZXNwb25zZShyZXMpO1xuICAgICAgICAgIH0gY2F0Y2ggKGUpIHsgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogU3RyaW5nKGUpIH0pOyB9XG4gICAgICAgICAgYnJlYWs7XG4gICAgICAgIH1cblxuICAgICAgICBjYXNlICdTVE9QX1JFQ09SRElORyc6IHtcbiAgICAgICAgICBjb25zdCB0YWJJZDogbnVtYmVyIHwgdW5kZWZpbmVkID0gbWVzc2FnZS50YWJJZDtcbiAgICAgICAgICBpZiAoIXRhYklkKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICftg60gSUQg7JeG7J2MJyB9KTsgcmV0dXJuOyB9XG4gICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGF3YWl0IGNocm9tZS50YWJzLnNlbmRNZXNzYWdlKHRhYklkLCB7IHR5cGU6ICdTVE9QX1JFQ09SRElORycgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgfSBjYXRjaCAoZSkgeyBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiBTdHJpbmcoZSkgfSk7IH1cbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ1RSQU5TQ1JJUFQnOlxuICAgICAgICBjYXNlICdSRUNPUkRJTkdfRVJST1InOlxuICAgICAgICAgIC8vIOyjvOyeheuQnCDsiqTtgazrpr3tirjsnZggc2VuZE1lc3NhZ2XqsIAg7J2066+4IHNpZGVwYW5lbOyXkCDsp4HsoJEg64+E64us7ZWoXG4gICAgICAgICAgLy8g7Jes6riw7IScIHJlbGF57ZWY66m0IHNpZGVwYW5lbOydtCAy67KIIOyImOyLoO2VqCDihpIgcmVsYXkg7KCc6rGwXG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgYnJlYWs7XG5cbiAgICAgICAgY2FzZSAnTUVFVElOR19FVkVOVCc6XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2UoeyB0eXBlOiAnTUVFVElOR19FVkVOVCcsIGV2ZW50OiBtZXNzYWdlLmV2ZW50IH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcblxuICAgICAgICBjYXNlICdOT1RJT05fVVBEQVRFJzpcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAnTk9USU9OX1VQREFURScsIHN0YXR1czogbWVzc2FnZS5zdGF0dXMsIGFjdGlvbjogbWVzc2FnZS5hY3Rpb24sIGRldGFpbDogbWVzc2FnZS5kZXRhaWwsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuXG4gICAgICAgIGNhc2UgJ01FRVRJTkdfUEFHRV9DUkVBVEVEJzpcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAnTUVFVElOR19QQUdFX0NSRUFURUQnLCBwYWdlSWQ6IG1lc3NhZ2UucGFnZUlkLCBwYWdlVXJsOiBtZXNzYWdlLnBhZ2VVcmwsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuXG4gICAgICAgIGNhc2UgJ0NPTkZJR19VUERBVEVEJzpcbiAgICAgICAgICAvLyDshJzrsoTsl5DshJwgYXV0by1jcmVhdGXrkJwgREIgSUQg4oaSIGNocm9tZS5zdG9yYWdlIOyXheuNsOydtO2KuFxuICAgICAgICAgIGlmIChtZXNzYWdlLmNvbmZpZykge1xuICAgICAgICAgICAgY2hyb21lLnN0b3JhZ2UubG9jYWwuc2V0KHsgd29ya3NwYWNlQ29uZmlnOiBtZXNzYWdlLmNvbmZpZyB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgfVxuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuXG4gICAgICAgIGNhc2UgJ05PVElPTl9QQUdFX0lEJzpcbiAgICAgICAgICBjYWNoZWRQYWdlSWQgPSBtZXNzYWdlLnBhZ2VJZDtcbiAgICAgICAgICBjb25zb2xlLmxvZygnW2JnXSBwYWdlX2lkOicsIGNhY2hlZFBhZ2VJZCwgJ3RhYjonLCBzZW5kZXIudGFiPy5pZCk7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2UoeyB0eXBlOiAnTk9USU9OX1BBR0VfSUQnLCBwYWdlSWQ6IG1lc3NhZ2UucGFnZUlkIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcblxuICAgICAgICBjYXNlICdHRVRfUEFHRV9JRCc6XG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUsIHBhZ2VJZDogY2FjaGVkUGFnZUlkIH0pO1xuICAgICAgICAgIGJyZWFrO1xuXG4gICAgICAgIGRlZmF1bHQ6XG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogYHVua25vd246ICR7bWVzc2FnZS50eXBlfWAgfSk7XG4gICAgICB9XG4gICAgfSkoKTtcbiAgICByZXR1cm4gdHJ1ZTtcbiAgfSk7XG5cbiAgY29uc29sZS5sb2coJ1tiYWNrZ3JvdW5kXSBzdGFydGVkJyk7XG59KTtcbiIsIi8vICNyZWdpb24gc25pcHBldFxuZXhwb3J0IGNvbnN0IGJyb3dzZXIgPSBnbG9iYWxUaGlzLmJyb3dzZXI/LnJ1bnRpbWU/LmlkXG4gID8gZ2xvYmFsVGhpcy5icm93c2VyXG4gIDogZ2xvYmFsVGhpcy5jaHJvbWU7XG4vLyAjZW5kcmVnaW9uIHNuaXBwZXRcbiIsImltcG9ydCB7IGJyb3dzZXIgYXMgYnJvd3NlciQxIH0gZnJvbSBcIkB3eHQtZGV2L2Jyb3dzZXJcIjtcbi8vI3JlZ2lvbiBzcmMvYnJvd3Nlci50c1xuLyoqXG4qIENvbnRhaW5zIHRoZSBgYnJvd3NlcmAgZXhwb3J0IHdoaWNoIHlvdSBzaG91bGQgdXNlIHRvIGFjY2VzcyB0aGUgZXh0ZW5zaW9uXG4qIEFQSXMgaW4geW91ciBwcm9qZWN0OlxuKlxuKiBgYGB0c1xuKiBpbXBvcnQgeyBicm93c2VyIH0gZnJvbSAnd3h0L2Jyb3dzZXInO1xuKlxuKiBicm93c2VyLnJ1bnRpbWUub25JbnN0YWxsZWQuYWRkTGlzdGVuZXIoKCkgPT4ge1xuKiAgIC8vIC4uLlxuKiB9KTtcbiogYGBgXG4qXG4qIEBtb2R1bGUgd3h0L2Jyb3dzZXJcbiovXG5jb25zdCBicm93c2VyID0gYnJvd3NlciQxO1xuLy8jZW5kcmVnaW9uXG5leHBvcnQgeyBicm93c2VyIH07XG4iLCIvLyBzcmMvaW5kZXgudHNcbnZhciBfTWF0Y2hQYXR0ZXJuID0gY2xhc3Mge1xuICBjb25zdHJ1Y3RvcihtYXRjaFBhdHRlcm4pIHtcbiAgICBpZiAobWF0Y2hQYXR0ZXJuID09PSBcIjxhbGxfdXJscz5cIikge1xuICAgICAgdGhpcy5pc0FsbFVybHMgPSB0cnVlO1xuICAgICAgdGhpcy5wcm90b2NvbE1hdGNoZXMgPSBbLi4uX01hdGNoUGF0dGVybi5QUk9UT0NPTFNdO1xuICAgICAgdGhpcy5ob3N0bmFtZU1hdGNoID0gXCIqXCI7XG4gICAgICB0aGlzLnBhdGhuYW1lTWF0Y2ggPSBcIipcIjtcbiAgICB9IGVsc2Uge1xuICAgICAgY29uc3QgZ3JvdXBzID0gLyguKik6XFwvXFwvKC4qPykoXFwvLiopLy5leGVjKG1hdGNoUGF0dGVybik7XG4gICAgICBpZiAoZ3JvdXBzID09IG51bGwpXG4gICAgICAgIHRocm93IG5ldyBJbnZhbGlkTWF0Y2hQYXR0ZXJuKG1hdGNoUGF0dGVybiwgXCJJbmNvcnJlY3QgZm9ybWF0XCIpO1xuICAgICAgY29uc3QgW18sIHByb3RvY29sLCBob3N0bmFtZSwgcGF0aG5hbWVdID0gZ3JvdXBzO1xuICAgICAgdmFsaWRhdGVQcm90b2NvbChtYXRjaFBhdHRlcm4sIHByb3RvY29sKTtcbiAgICAgIHZhbGlkYXRlSG9zdG5hbWUobWF0Y2hQYXR0ZXJuLCBob3N0bmFtZSk7XG4gICAgICB2YWxpZGF0ZVBhdGhuYW1lKG1hdGNoUGF0dGVybiwgcGF0aG5hbWUpO1xuICAgICAgdGhpcy5wcm90b2NvbE1hdGNoZXMgPSBwcm90b2NvbCA9PT0gXCIqXCIgPyBbXCJodHRwXCIsIFwiaHR0cHNcIl0gOiBbcHJvdG9jb2xdO1xuICAgICAgdGhpcy5ob3N0bmFtZU1hdGNoID0gaG9zdG5hbWU7XG4gICAgICB0aGlzLnBhdGhuYW1lTWF0Y2ggPSBwYXRobmFtZTtcbiAgICB9XG4gIH1cbiAgaW5jbHVkZXModXJsKSB7XG4gICAgaWYgKHRoaXMuaXNBbGxVcmxzKVxuICAgICAgcmV0dXJuIHRydWU7XG4gICAgY29uc3QgdSA9IHR5cGVvZiB1cmwgPT09IFwic3RyaW5nXCIgPyBuZXcgVVJMKHVybCkgOiB1cmwgaW5zdGFuY2VvZiBMb2NhdGlvbiA/IG5ldyBVUkwodXJsLmhyZWYpIDogdXJsO1xuICAgIHJldHVybiAhIXRoaXMucHJvdG9jb2xNYXRjaGVzLmZpbmQoKHByb3RvY29sKSA9PiB7XG4gICAgICBpZiAocHJvdG9jb2wgPT09IFwiaHR0cFwiKVxuICAgICAgICByZXR1cm4gdGhpcy5pc0h0dHBNYXRjaCh1KTtcbiAgICAgIGlmIChwcm90b2NvbCA9PT0gXCJodHRwc1wiKVxuICAgICAgICByZXR1cm4gdGhpcy5pc0h0dHBzTWF0Y2godSk7XG4gICAgICBpZiAocHJvdG9jb2wgPT09IFwiZmlsZVwiKVxuICAgICAgICByZXR1cm4gdGhpcy5pc0ZpbGVNYXRjaCh1KTtcbiAgICAgIGlmIChwcm90b2NvbCA9PT0gXCJmdHBcIilcbiAgICAgICAgcmV0dXJuIHRoaXMuaXNGdHBNYXRjaCh1KTtcbiAgICAgIGlmIChwcm90b2NvbCA9PT0gXCJ1cm5cIilcbiAgICAgICAgcmV0dXJuIHRoaXMuaXNVcm5NYXRjaCh1KTtcbiAgICB9KTtcbiAgfVxuICBpc0h0dHBNYXRjaCh1cmwpIHtcbiAgICByZXR1cm4gdXJsLnByb3RvY29sID09PSBcImh0dHA6XCIgJiYgdGhpcy5pc0hvc3RQYXRoTWF0Y2godXJsKTtcbiAgfVxuICBpc0h0dHBzTWF0Y2godXJsKSB7XG4gICAgcmV0dXJuIHVybC5wcm90b2NvbCA9PT0gXCJodHRwczpcIiAmJiB0aGlzLmlzSG9zdFBhdGhNYXRjaCh1cmwpO1xuICB9XG4gIGlzSG9zdFBhdGhNYXRjaCh1cmwpIHtcbiAgICBpZiAoIXRoaXMuaG9zdG5hbWVNYXRjaCB8fCAhdGhpcy5wYXRobmFtZU1hdGNoKVxuICAgICAgcmV0dXJuIGZhbHNlO1xuICAgIGNvbnN0IGhvc3RuYW1lTWF0Y2hSZWdleHMgPSBbXG4gICAgICB0aGlzLmNvbnZlcnRQYXR0ZXJuVG9SZWdleCh0aGlzLmhvc3RuYW1lTWF0Y2gpLFxuICAgICAgdGhpcy5jb252ZXJ0UGF0dGVyblRvUmVnZXgodGhpcy5ob3N0bmFtZU1hdGNoLnJlcGxhY2UoL15cXCpcXC4vLCBcIlwiKSlcbiAgICBdO1xuICAgIGNvbnN0IHBhdGhuYW1lTWF0Y2hSZWdleCA9IHRoaXMuY29udmVydFBhdHRlcm5Ub1JlZ2V4KHRoaXMucGF0aG5hbWVNYXRjaCk7XG4gICAgcmV0dXJuICEhaG9zdG5hbWVNYXRjaFJlZ2V4cy5maW5kKChyZWdleCkgPT4gcmVnZXgudGVzdCh1cmwuaG9zdG5hbWUpKSAmJiBwYXRobmFtZU1hdGNoUmVnZXgudGVzdCh1cmwucGF0aG5hbWUpO1xuICB9XG4gIGlzRmlsZU1hdGNoKHVybCkge1xuICAgIHRocm93IEVycm9yKFwiTm90IGltcGxlbWVudGVkOiBmaWxlOi8vIHBhdHRlcm4gbWF0Y2hpbmcuIE9wZW4gYSBQUiB0byBhZGQgc3VwcG9ydFwiKTtcbiAgfVxuICBpc0Z0cE1hdGNoKHVybCkge1xuICAgIHRocm93IEVycm9yKFwiTm90IGltcGxlbWVudGVkOiBmdHA6Ly8gcGF0dGVybiBtYXRjaGluZy4gT3BlbiBhIFBSIHRvIGFkZCBzdXBwb3J0XCIpO1xuICB9XG4gIGlzVXJuTWF0Y2godXJsKSB7XG4gICAgdGhyb3cgRXJyb3IoXCJOb3QgaW1wbGVtZW50ZWQ6IHVybjovLyBwYXR0ZXJuIG1hdGNoaW5nLiBPcGVuIGEgUFIgdG8gYWRkIHN1cHBvcnRcIik7XG4gIH1cbiAgY29udmVydFBhdHRlcm5Ub1JlZ2V4KHBhdHRlcm4pIHtcbiAgICBjb25zdCBlc2NhcGVkID0gdGhpcy5lc2NhcGVGb3JSZWdleChwYXR0ZXJuKTtcbiAgICBjb25zdCBzdGFyc1JlcGxhY2VkID0gZXNjYXBlZC5yZXBsYWNlKC9cXFxcXFwqL2csIFwiLipcIik7XG4gICAgcmV0dXJuIFJlZ0V4cChgXiR7c3RhcnNSZXBsYWNlZH0kYCk7XG4gIH1cbiAgZXNjYXBlRm9yUmVnZXgoc3RyaW5nKSB7XG4gICAgcmV0dXJuIHN0cmluZy5yZXBsYWNlKC9bLiorP14ke30oKXxbXFxdXFxcXF0vZywgXCJcXFxcJCZcIik7XG4gIH1cbn07XG52YXIgTWF0Y2hQYXR0ZXJuID0gX01hdGNoUGF0dGVybjtcbk1hdGNoUGF0dGVybi5QUk9UT0NPTFMgPSBbXCJodHRwXCIsIFwiaHR0cHNcIiwgXCJmaWxlXCIsIFwiZnRwXCIsIFwidXJuXCJdO1xudmFyIEludmFsaWRNYXRjaFBhdHRlcm4gPSBjbGFzcyBleHRlbmRzIEVycm9yIHtcbiAgY29uc3RydWN0b3IobWF0Y2hQYXR0ZXJuLCByZWFzb24pIHtcbiAgICBzdXBlcihgSW52YWxpZCBtYXRjaCBwYXR0ZXJuIFwiJHttYXRjaFBhdHRlcm59XCI6ICR7cmVhc29ufWApO1xuICB9XG59O1xuZnVuY3Rpb24gdmFsaWRhdGVQcm90b2NvbChtYXRjaFBhdHRlcm4sIHByb3RvY29sKSB7XG4gIGlmICghTWF0Y2hQYXR0ZXJuLlBST1RPQ09MUy5pbmNsdWRlcyhwcm90b2NvbCkgJiYgcHJvdG9jb2wgIT09IFwiKlwiKVxuICAgIHRocm93IG5ldyBJbnZhbGlkTWF0Y2hQYXR0ZXJuKFxuICAgICAgbWF0Y2hQYXR0ZXJuLFxuICAgICAgYCR7cHJvdG9jb2x9IG5vdCBhIHZhbGlkIHByb3RvY29sICgke01hdGNoUGF0dGVybi5QUk9UT0NPTFMuam9pbihcIiwgXCIpfSlgXG4gICAgKTtcbn1cbmZ1bmN0aW9uIHZhbGlkYXRlSG9zdG5hbWUobWF0Y2hQYXR0ZXJuLCBob3N0bmFtZSkge1xuICBpZiAoaG9zdG5hbWUuaW5jbHVkZXMoXCI6XCIpKVxuICAgIHRocm93IG5ldyBJbnZhbGlkTWF0Y2hQYXR0ZXJuKG1hdGNoUGF0dGVybiwgYEhvc3RuYW1lIGNhbm5vdCBpbmNsdWRlIGEgcG9ydGApO1xuICBpZiAoaG9zdG5hbWUuaW5jbHVkZXMoXCIqXCIpICYmIGhvc3RuYW1lLmxlbmd0aCA+IDEgJiYgIWhvc3RuYW1lLnN0YXJ0c1dpdGgoXCIqLlwiKSlcbiAgICB0aHJvdyBuZXcgSW52YWxpZE1hdGNoUGF0dGVybihcbiAgICAgIG1hdGNoUGF0dGVybixcbiAgICAgIGBJZiB1c2luZyBhIHdpbGRjYXJkICgqKSwgaXQgbXVzdCBnbyBhdCB0aGUgc3RhcnQgb2YgdGhlIGhvc3RuYW1lYFxuICAgICk7XG59XG5mdW5jdGlvbiB2YWxpZGF0ZVBhdGhuYW1lKG1hdGNoUGF0dGVybiwgcGF0aG5hbWUpIHtcbiAgcmV0dXJuO1xufVxuZXhwb3J0IHtcbiAgSW52YWxpZE1hdGNoUGF0dGVybixcbiAgTWF0Y2hQYXR0ZXJuXG59O1xuIl0sIm5hbWVzIjpbIndzIiwiX2EiLCJicm93c2VyIl0sIm1hcHBpbmdzIjoiOzs7QUFDQSxXQUFTLGlCQUFpQixLQUFLO0FBQzlCLFFBQUksT0FBTyxRQUFRLE9BQU8sUUFBUSxXQUFZLFFBQU8sRUFBRSxNQUFNLElBQUc7QUFDaEUsV0FBTztBQUFBLEVBQ1I7QUNEQSxXQUFTLHFCQUFxQjtBQUM1QixRQUFLLFdBQTZDLGdCQUFpQjtBQUNsRSxlQUE2QyxrQkFBa0I7QUFFaEUsVUFBTSxTQUFTO0FBQ2YsVUFBTSxjQUFjO0FBQ3BCLFVBQU0sV0FBVztBQUNqQixVQUFNLGlCQUFpQjtBQUFBLE1BQ3JCO0FBQUEsTUFDQTtBQUFBLE1BQ0E7QUFBQSxNQUNBO0FBQUEsTUFDQTtBQUFBLE1BQ0E7QUFBQSxNQUNBO0FBQUEsTUFDQTtBQUFBLE1BQ0E7QUFBQSxNQUNBO0FBQUEsTUFDQTtBQUFBLE1BQ0E7QUFBQSxNQUNBO0FBQUEsTUFDQTtBQUFBLE1BQ0E7QUFBQSxJQUFBLEVBQ0EsS0FBSyxJQUFJO0FBRVgsUUFBSSxjQUFrQztBQUN0QyxRQUFJLGVBQW9DO0FBQ3hDLFFBQUlBLE1BQXVCO0FBQzNCLFFBQUksYUFBb0Q7QUFDeEQsUUFBSSxZQUEwQixDQUFBO0FBQzlCLFFBQUksaUJBQXNDO0FBRTFDLG1CQUFlLGVBQWUsaUJBQTBDO0FBQ3JFLGlCQUFpRCxzQkFBc0IsbUJBQW1CO0FBQzNGLFVBQUksWUFBYTtBQUNqQixvQkFBYyxNQUFNLFVBQVUsYUFBYSxhQUFhO0FBQUEsUUFDdEQsT0FBTyxFQUFFLGNBQWMsR0FBRyxrQkFBa0IsTUFBTSxrQkFBa0IsS0FBQTtBQUFBLE1BQUssQ0FDMUU7QUFDRCxxQkFBZSxJQUFJLGFBQWEsRUFBRSxZQUFZLGFBQWE7QUFDM0QsWUFBTSxTQUFTLGFBQWEsd0JBQXdCLFdBQVc7QUFFL0QsVUFBSTtBQUNGLGNBQU0sT0FBTyxJQUFJLEtBQUssQ0FBQyxjQUFjLEdBQUcsRUFBRSxNQUFNLDBCQUEwQjtBQUMxRSxjQUFNLFVBQVUsSUFBSSxnQkFBZ0IsSUFBSTtBQUN4QyxjQUFNLGFBQWEsYUFBYSxVQUFVLE9BQU87QUFDakQsWUFBSSxnQkFBZ0IsT0FBTztBQUMzQixjQUFNLFVBQVUsSUFBSSxpQkFBaUIsY0FBYyxpQkFBaUI7QUFDcEUsZ0JBQVEsS0FBSyxZQUFZLENBQUMsTUFBaUMsVUFBVSxLQUFLLElBQUksV0FBVyxFQUFFLElBQUksQ0FBQztBQUNoRyxlQUFPLFFBQVEsT0FBTztBQUN0Qix5QkFBaUIsTUFBTTtBQUFFLGlCQUFPLFdBQUE7QUFBYyxrQkFBUSxXQUFBO0FBQUEsUUFBYztBQUFBLE1BQ3RFLFFBQVE7QUFFTixjQUFNLE9BQU8sYUFBYSxzQkFBc0IsTUFBTSxHQUFHLENBQUM7QUFDMUQsYUFBSyxpQkFBaUIsQ0FBQyxNQUE0QjtBQUNqRCxnQkFBTSxNQUFNLEVBQUUsWUFBWSxlQUFlLENBQUM7QUFDMUMsZ0JBQU0sTUFBTSxJQUFJLFdBQVcsSUFBSSxNQUFNO0FBQ3JDLG1CQUFTLElBQUksR0FBRyxJQUFJLElBQUksUUFBUSxLQUFLO0FBQ25DLGtCQUFNLElBQUksS0FBSyxJQUFJLElBQUksS0FBSyxJQUFJLEdBQUcsSUFBSSxDQUFDLENBQUMsQ0FBQztBQUMxQyxnQkFBSSxDQUFDLElBQUksSUFBSSxJQUFJLElBQUksUUFBUyxJQUFJO0FBQUEsVUFDcEM7QUFDQSxvQkFBVSxLQUFLLEdBQUc7QUFBQSxRQUNwQjtBQUNBLGNBQU0sU0FBUyxhQUFhLFdBQUE7QUFDNUIsZUFBTyxLQUFLLFFBQVE7QUFDcEIsZUFBTyxRQUFRLElBQUk7QUFBRyxhQUFLLFFBQVEsTUFBTTtBQUFHLGVBQU8sUUFBUSxhQUFhLFdBQVc7QUFDbkYseUJBQWlCLE1BQU07QUFBRSxpQkFBTyxXQUFBO0FBQWMsZUFBSyxXQUFBO0FBQWMsaUJBQU8sV0FBQTtBQUFBLFFBQWM7QUFBQSxNQUN4RjtBQUVBLE1BQUFBLE1BQUssSUFBSSxVQUFVLE1BQU07QUFDekIsTUFBQUEsSUFBRyxhQUFhO0FBQ2hCLE1BQUFBLElBQUcsU0FBUyxNQUFNO0FBQ2hCLHFCQUFhLFlBQVksTUFBTTtBQUM3QixjQUFJLENBQUNBLE9BQU1BLElBQUcsZUFBZSxVQUFVLFFBQVEsQ0FBQyxVQUFVLE9BQVE7QUFDbEUsZ0JBQU0sUUFBUSxVQUFVLE9BQU8sQ0FBQyxHQUFHLE1BQU0sSUFBSSxFQUFFLFFBQVEsQ0FBQztBQUN4RCxnQkFBTSxNQUFNLElBQUksV0FBVyxLQUFLO0FBQ2hDLGNBQUksTUFBTTtBQUNWLHFCQUFXLEtBQUssV0FBVztBQUFFLGdCQUFJLElBQUksR0FBRyxHQUFHO0FBQUcsbUJBQU8sRUFBRTtBQUFBLFVBQVE7QUFDL0Qsc0JBQVksQ0FBQTtBQUNaLFVBQUFBLElBQUcsS0FBSyxJQUFJLE1BQU07QUFBQSxRQUNwQixHQUFHLFFBQVE7QUFHWCxZQUFLLFdBQWlELHFCQUFxQjtBQUN6RSxVQUFBQSxJQUFHLEtBQUssS0FBSyxVQUFVO0FBQUEsWUFDckIsTUFBUTtBQUFBLFlBQ1IsUUFBUyxXQUFpRDtBQUFBLFVBQUEsQ0FDM0QsQ0FBQztBQUFBLFFBQ0o7QUFBQSxNQUNGO0FBQ0EsTUFBQUEsSUFBRyxZQUFZLENBQUMsTUFBb0I7QUFDbEMsWUFBSSxPQUFPLEVBQUUsU0FBUyxTQUFVO0FBQ2hDLFlBQUk7QUFDRixnQkFBTSxNQUFNLEtBQUssTUFBTSxFQUFFLElBQUk7QUFPN0IsY0FBSSxJQUFJLFNBQVMsZ0JBQWdCLElBQUksTUFBTTtBQUN6QyxtQkFBTyxRQUFRLFlBQVk7QUFBQSxjQUN6QixNQUFNO0FBQUEsY0FDTixTQUFTLElBQUksWUFBWTtBQUFBLGNBQ3pCLFNBQVMsSUFBSSxXQUFXO0FBQUEsY0FDeEIsTUFBTSxJQUFJO0FBQUEsY0FDVixXQUFXLElBQUksYUFBYTtBQUFBLGNBQzVCLFlBQVksSUFBSSxjQUFjO0FBQUEsWUFBQSxDQUMvQixFQUFFLE1BQU0sTUFBTTtBQUFBLFlBQUMsQ0FBQztBQUFBLFVBQ25CLFdBQVcsSUFBSSxTQUFTLG1CQUFtQixJQUFJLE9BQU87QUFDcEQsbUJBQU8sUUFBUSxZQUFZO0FBQUEsY0FDekIsTUFBTTtBQUFBLGNBQ04sT0FBTyxJQUFJO0FBQUEsWUFBQSxDQUNaLEVBQUUsTUFBTSxNQUFNO0FBQUEsWUFBQyxDQUFDO0FBQUEsVUFDbkIsV0FBVyxJQUFJLFNBQVMsaUJBQWlCO0FBQ3ZDLG1CQUFPLFFBQVEsWUFBWTtBQUFBLGNBQ3pCLE1BQVE7QUFBQSxjQUNSLFFBQVEsSUFBSTtBQUFBLGNBQ1osUUFBUSxJQUFJO0FBQUEsY0FDWixRQUFRLElBQUk7QUFBQSxZQUFBLENBQ2IsRUFBRSxNQUFNLE1BQU07QUFBQSxZQUFDLENBQUM7QUFBQSxVQUNuQixXQUFXLElBQUksU0FBUyx3QkFBd0I7QUFDOUMsbUJBQU8sUUFBUSxZQUFZO0FBQUEsY0FDekIsTUFBUztBQUFBLGNBQ1QsUUFBUyxJQUFJO0FBQUEsY0FDYixTQUFTLElBQUk7QUFBQSxZQUFBLENBQ2QsRUFBRSxNQUFNLE1BQU07QUFBQSxZQUFDLENBQUM7QUFBQSxVQUNuQixXQUFXLElBQUksU0FBUyxvQkFBb0IsSUFBSSxRQUFRO0FBRXRELG1CQUFPLFFBQVEsTUFBTSxJQUFJLEVBQUUsaUJBQWlCLElBQUksT0FBQSxDQUFRLEVBQUUsTUFBTSxNQUFNO0FBQUEsWUFBQyxDQUFDO0FBQ3hFLG1CQUFPLFFBQVEsWUFBWTtBQUFBLGNBQ3pCLE1BQVE7QUFBQSxjQUNSLFFBQVEsSUFBSTtBQUFBLFlBQUEsQ0FDYixFQUFFLE1BQU0sTUFBTTtBQUFBLFlBQUMsQ0FBQztBQUFBLFVBQ25CO0FBQUEsUUFDRixRQUFRO0FBQUEsUUFBTztBQUFBLE1BQ2pCO0FBQ0EsTUFBQUEsSUFBRyxVQUFVLE1BQU07QUFDakIsZUFBTyxRQUFRLFlBQVksRUFBRSxNQUFNLG1CQUFtQixPQUFPLGlDQUFBLENBQWtDLEVBQUUsTUFBTSxNQUFNO0FBQUEsUUFBQyxDQUFDO0FBQy9HLHNCQUFBO0FBQUEsTUFDRjtBQUNBLE1BQUFBLElBQUcsVUFBVSxDQUFDLE9BQW1CO0FBQy9CLFlBQUksR0FBRyxTQUFTLE9BQVEsYUFBYTtBQUNuQyxpQkFBTyxRQUFRLFlBQVksRUFBRSxNQUFNLG1CQUFtQixPQUFPLGlCQUFBLENBQWtCLEVBQUUsTUFBTSxNQUFNO0FBQUEsVUFBQyxDQUFDO0FBQUEsUUFDakc7QUFDQSxzQkFBQTtBQUFBLE1BQ0Y7QUFBQSxJQUNGO0FBRUEsYUFBUyxnQkFBZ0I7QUFDdkIsVUFBSSxZQUFZO0FBQUUsc0JBQWMsVUFBVTtBQUFHLHFCQUFhO0FBQUEsTUFBTTtBQUNoRTtBQUFvQix1QkFBaUI7QUFDckMsaURBQWEsWUFBWSxRQUFRLENBQUEsTUFBSyxFQUFFO0FBQVMsb0JBQWM7QUFDL0QsbURBQWMsUUFBUSxNQUFNLE1BQU07QUFBQSxNQUFDO0FBQUkscUJBQWU7QUFDdEQsTUFBQUEsT0FBQSxnQkFBQUEsSUFBSTtBQUFTLE1BQUFBLE1BQUs7QUFBTSxrQkFBWSxDQUFBO0FBQUEsSUFDdEM7QUFFQSxXQUFPLFFBQVEsVUFBVSxZQUFZLENBQ25DLEtBQ0EsSUFDQSxVQUNHO0FBQ0gsVUFBSSxJQUFJLFNBQVMsbUJBQW1CO0FBQ2xDLHVCQUFlLElBQUksZUFBZSxFQUMvQixLQUFLLE1BQU0sTUFBTSxFQUFFLElBQUksS0FBQSxDQUFNLENBQUMsRUFDOUIsTUFBTSxDQUFDLE1BQWE7QUFDbkIsY0FBSSxRQUFRLElBQUksRUFBRSxJQUFJLEtBQUssRUFBRSxPQUFPO0FBQ3BDLGNBQUksRUFBRSxTQUFTLGtCQUFtQixTQUFRO0FBQUEsbUJBQ2pDLEVBQUUsU0FBUyxnQkFBaUIsU0FBUTtBQUM3QyxnQkFBTSxFQUFFLElBQUksT0FBTyxNQUFBLENBQU87QUFBQSxRQUM1QixDQUFDO0FBQ0gsZUFBTztBQUFBLE1BQ1Q7QUFDQSxVQUFJLElBQUksU0FBUyxrQkFBa0I7QUFBRSxzQkFBQTtBQUFpQixjQUFNLEVBQUUsSUFBSSxNQUFNO0FBQUEsTUFBRztBQUFBLElBQzdFLENBQUM7QUFBQSxFQUNIO0FBSUEsUUFBQSxhQUFlLGlCQUFpQixNQUFNO0FBQ3BDLFFBQUksZUFBOEI7QUFHbEMsV0FBTyxVQUFVLGlCQUFpQixFQUFFLHdCQUF3QixNQUFNLEVBQUUsTUFBTSxRQUFRLEtBQUs7QUFHdkYsV0FBTyxRQUFRLFVBQVUsWUFBWSxDQUFDLFNBQVMsUUFBUSxpQkFBaUI7QUFDdEUsT0FBQyxZQUFZOztBQUNYLGdCQUFRLFFBQVEsTUFBQTtBQUFBLFVBRWQsS0FBSyxtQkFBbUI7QUFDdEIsa0JBQU0sUUFBNEIsUUFBUTtBQUMxQyxnQkFBSSxDQUFDLE9BQU87QUFBRSwyQkFBYSxFQUFFLElBQUksT0FBTyxPQUFPLFdBQVc7QUFBRztBQUFBLFlBQVE7QUFDckUsZ0JBQUk7QUFDRixvQkFBTSxPQUFPLFVBQVUsY0FBYyxFQUFFLFFBQVEsRUFBRSxNQUFBLEdBQVMsT0FBTyxZQUFZLE1BQU0sbUJBQUEsQ0FBb0I7QUFDdkcsb0JBQU0sTUFBTSxNQUFNLE9BQU8sS0FBSyxZQUFZLE9BQU87QUFBQSxnQkFDL0MsTUFBTTtBQUFBLGdCQUNOLGlCQUFpQixRQUFRO0FBQUEsY0FBQSxDQUMxQjtBQUNELDJCQUFhLEdBQUc7QUFBQSxZQUNsQixTQUFTLEdBQUc7QUFBRSwyQkFBYSxFQUFFLElBQUksT0FBTyxPQUFPLE9BQU8sQ0FBQyxHQUFHO0FBQUEsWUFBRztBQUM3RDtBQUFBLFVBQ0Y7QUFBQSxVQUVBLEtBQUssa0JBQWtCO0FBQ3JCLGtCQUFNLFFBQTRCLFFBQVE7QUFDMUMsZ0JBQUksQ0FBQyxPQUFPO0FBQUUsMkJBQWEsRUFBRSxJQUFJLE9BQU8sT0FBTyxXQUFXO0FBQUc7QUFBQSxZQUFRO0FBQ3JFLGdCQUFJO0FBQ0Ysb0JBQU0sT0FBTyxLQUFLLFlBQVksT0FBTyxFQUFFLE1BQU0saUJBQUEsQ0FBa0IsRUFBRSxNQUFNLE1BQU07QUFBQSxjQUFDLENBQUM7QUFDL0UsMkJBQWEsRUFBRSxJQUFJLE1BQU07QUFBQSxZQUMzQixTQUFTLEdBQUc7QUFBRSwyQkFBYSxFQUFFLElBQUksT0FBTyxPQUFPLE9BQU8sQ0FBQyxHQUFHO0FBQUEsWUFBRztBQUM3RDtBQUFBLFVBQ0Y7QUFBQSxVQUVBLEtBQUs7QUFBQSxVQUNMLEtBQUs7QUFHSCx5QkFBYSxFQUFFLElBQUksTUFBTTtBQUN6QjtBQUFBLFVBRUYsS0FBSztBQUNILG1CQUFPLFFBQVEsWUFBWSxFQUFFLE1BQU0saUJBQWlCLE9BQU8sUUFBUSxPQUFPLEVBQUUsTUFBTSxNQUFNO0FBQUEsWUFBQyxDQUFDO0FBQzFGLHlCQUFhLEVBQUUsSUFBSSxNQUFNO0FBQ3pCO0FBQUEsVUFFRixLQUFLO0FBQ0gsbUJBQU8sUUFBUSxZQUFZO0FBQUEsY0FDekIsTUFBTTtBQUFBLGNBQWlCLFFBQVEsUUFBUTtBQUFBLGNBQVEsUUFBUSxRQUFRO0FBQUEsY0FBUSxRQUFRLFFBQVE7QUFBQSxZQUFBLENBQ3hGLEVBQUUsTUFBTSxNQUFNO0FBQUEsWUFBQyxDQUFDO0FBQ2pCLHlCQUFhLEVBQUUsSUFBSSxNQUFNO0FBQ3pCO0FBQUEsVUFFRixLQUFLO0FBQ0gsbUJBQU8sUUFBUSxZQUFZO0FBQUEsY0FDekIsTUFBTTtBQUFBLGNBQXdCLFFBQVEsUUFBUTtBQUFBLGNBQVEsU0FBUyxRQUFRO0FBQUEsWUFBQSxDQUN4RSxFQUFFLE1BQU0sTUFBTTtBQUFBLFlBQUMsQ0FBQztBQUNqQix5QkFBYSxFQUFFLElBQUksTUFBTTtBQUN6QjtBQUFBLFVBRUYsS0FBSztBQUVILGdCQUFJLFFBQVEsUUFBUTtBQUNsQixxQkFBTyxRQUFRLE1BQU0sSUFBSSxFQUFFLGlCQUFpQixRQUFRLE9BQUEsQ0FBUSxFQUFFLE1BQU0sTUFBTTtBQUFBLGNBQUMsQ0FBQztBQUFBLFlBQzlFO0FBQ0EseUJBQWEsRUFBRSxJQUFJLE1BQU07QUFDekI7QUFBQSxVQUVGLEtBQUs7QUFDSCwyQkFBZSxRQUFRO0FBQ3ZCLG9CQUFRLElBQUksaUJBQWlCLGNBQWMsU0FBUUMsTUFBQSxPQUFPLFFBQVAsZ0JBQUFBLElBQVksRUFBRTtBQUNqRSxtQkFBTyxRQUFRLFlBQVksRUFBRSxNQUFNLGtCQUFrQixRQUFRLFFBQVEsUUFBUSxFQUFFLE1BQU0sTUFBTTtBQUFBLFlBQUMsQ0FBQztBQUM3Rix5QkFBYSxFQUFFLElBQUksTUFBTTtBQUN6QjtBQUFBLFVBRUYsS0FBSztBQUNILHlCQUFhLEVBQUUsSUFBSSxNQUFNLFFBQVEsY0FBYztBQUMvQztBQUFBLFVBRUY7QUFDRSx5QkFBYSxFQUFFLElBQUksT0FBTyxPQUFPLFlBQVksUUFBUSxJQUFJLElBQUk7QUFBQSxRQUFBO0FBQUEsTUFFbkUsR0FBQTtBQUNBLGFBQU87QUFBQSxJQUNULENBQUM7QUFFRCxZQUFRLElBQUksc0JBQXNCO0FBQUEsRUFDcEMsQ0FBQzs7O0FDNVFNLFFBQU1DLGNBQVUsc0JBQVcsWUFBWCxtQkFBb0IsWUFBcEIsbUJBQTZCLE1BQ2hELFdBQVcsVUFDWCxXQUFXO0FDYWYsUUFBTSxVQUFVO0FDZmhCLE1BQUksZ0JBQWdCLE1BQU07QUFBQSxJQUN4QixZQUFZLGNBQWM7QUFDeEIsVUFBSSxpQkFBaUIsY0FBYztBQUNqQyxhQUFLLFlBQVk7QUFDakIsYUFBSyxrQkFBa0IsQ0FBQyxHQUFHLGNBQWMsU0FBUztBQUNsRCxhQUFLLGdCQUFnQjtBQUNyQixhQUFLLGdCQUFnQjtBQUFBLE1BQ3ZCLE9BQU87QUFDTCxjQUFNLFNBQVMsdUJBQXVCLEtBQUssWUFBWTtBQUN2RCxZQUFJLFVBQVU7QUFDWixnQkFBTSxJQUFJLG9CQUFvQixjQUFjLGtCQUFrQjtBQUNoRSxjQUFNLENBQUMsR0FBRyxVQUFVLFVBQVUsUUFBUSxJQUFJO0FBQzFDLHlCQUFpQixjQUFjLFFBQVE7QUFDdkMseUJBQWlCLGNBQWMsUUFBUTtBQUV2QyxhQUFLLGtCQUFrQixhQUFhLE1BQU0sQ0FBQyxRQUFRLE9BQU8sSUFBSSxDQUFDLFFBQVE7QUFDdkUsYUFBSyxnQkFBZ0I7QUFDckIsYUFBSyxnQkFBZ0I7QUFBQSxNQUN2QjtBQUFBLElBQ0Y7QUFBQSxJQUNBLFNBQVMsS0FBSztBQUNaLFVBQUksS0FBSztBQUNQLGVBQU87QUFDVCxZQUFNLElBQUksT0FBTyxRQUFRLFdBQVcsSUFBSSxJQUFJLEdBQUcsSUFBSSxlQUFlLFdBQVcsSUFBSSxJQUFJLElBQUksSUFBSSxJQUFJO0FBQ2pHLGFBQU8sQ0FBQyxDQUFDLEtBQUssZ0JBQWdCLEtBQUssQ0FBQyxhQUFhO0FBQy9DLFlBQUksYUFBYTtBQUNmLGlCQUFPLEtBQUssWUFBWSxDQUFDO0FBQzNCLFlBQUksYUFBYTtBQUNmLGlCQUFPLEtBQUssYUFBYSxDQUFDO0FBQzVCLFlBQUksYUFBYTtBQUNmLGlCQUFPLEtBQUssWUFBWSxDQUFDO0FBQzNCLFlBQUksYUFBYTtBQUNmLGlCQUFPLEtBQUssV0FBVyxDQUFDO0FBQzFCLFlBQUksYUFBYTtBQUNmLGlCQUFPLEtBQUssV0FBVyxDQUFDO0FBQUEsTUFDNUIsQ0FBQztBQUFBLElBQ0g7QUFBQSxJQUNBLFlBQVksS0FBSztBQUNmLGFBQU8sSUFBSSxhQUFhLFdBQVcsS0FBSyxnQkFBZ0IsR0FBRztBQUFBLElBQzdEO0FBQUEsSUFDQSxhQUFhLEtBQUs7QUFDaEIsYUFBTyxJQUFJLGFBQWEsWUFBWSxLQUFLLGdCQUFnQixHQUFHO0FBQUEsSUFDOUQ7QUFBQSxJQUNBLGdCQUFnQixLQUFLO0FBQ25CLFVBQUksQ0FBQyxLQUFLLGlCQUFpQixDQUFDLEtBQUs7QUFDL0IsZUFBTztBQUNULFlBQU0sc0JBQXNCO0FBQUEsUUFDMUIsS0FBSyxzQkFBc0IsS0FBSyxhQUFhO0FBQUEsUUFDN0MsS0FBSyxzQkFBc0IsS0FBSyxjQUFjLFFBQVEsU0FBUyxFQUFFLENBQUM7QUFBQSxNQUN4RTtBQUNJLFlBQU0scUJBQXFCLEtBQUssc0JBQXNCLEtBQUssYUFBYTtBQUN4RSxhQUFPLENBQUMsQ0FBQyxvQkFBb0IsS0FBSyxDQUFDLFVBQVUsTUFBTSxLQUFLLElBQUksUUFBUSxDQUFDLEtBQUssbUJBQW1CLEtBQUssSUFBSSxRQUFRO0FBQUEsSUFDaEg7QUFBQSxJQUNBLFlBQVksS0FBSztBQUNmLFlBQU0sTUFBTSxxRUFBcUU7QUFBQSxJQUNuRjtBQUFBLElBQ0EsV0FBVyxLQUFLO0FBQ2QsWUFBTSxNQUFNLG9FQUFvRTtBQUFBLElBQ2xGO0FBQUEsSUFDQSxXQUFXLEtBQUs7QUFDZCxZQUFNLE1BQU0sb0VBQW9FO0FBQUEsSUFDbEY7QUFBQSxJQUNBLHNCQUFzQixTQUFTO0FBQzdCLFlBQU0sVUFBVSxLQUFLLGVBQWUsT0FBTztBQUMzQyxZQUFNLGdCQUFnQixRQUFRLFFBQVEsU0FBUyxJQUFJO0FBQ25ELGFBQU8sT0FBTyxJQUFJLGFBQWEsR0FBRztBQUFBLElBQ3BDO0FBQUEsSUFDQSxlQUFlLFFBQVE7QUFDckIsYUFBTyxPQUFPLFFBQVEsdUJBQXVCLE1BQU07QUFBQSxJQUNyRDtBQUFBLEVBQ0Y7QUFDQSxNQUFJLGVBQWU7QUFDbkIsZUFBYSxZQUFZLENBQUMsUUFBUSxTQUFTLFFBQVEsT0FBTyxLQUFLO0FBQy9ELE1BQUksc0JBQXNCLGNBQWMsTUFBTTtBQUFBLElBQzVDLFlBQVksY0FBYyxRQUFRO0FBQ2hDLFlBQU0sMEJBQTBCLFlBQVksTUFBTSxNQUFNLEVBQUU7QUFBQSxJQUM1RDtBQUFBLEVBQ0Y7QUFDQSxXQUFTLGlCQUFpQixjQUFjLFVBQVU7QUFDaEQsUUFBSSxDQUFDLGFBQWEsVUFBVSxTQUFTLFFBQVEsS0FBSyxhQUFhO0FBQzdELFlBQU0sSUFBSTtBQUFBLFFBQ1I7QUFBQSxRQUNBLEdBQUcsUUFBUSwwQkFBMEIsYUFBYSxVQUFVLEtBQUssSUFBSSxDQUFDO0FBQUEsTUFDNUU7QUFBQSxFQUNBO0FBQ0EsV0FBUyxpQkFBaUIsY0FBYyxVQUFVO0FBQ2hELFFBQUksU0FBUyxTQUFTLEdBQUc7QUFDdkIsWUFBTSxJQUFJLG9CQUFvQixjQUFjLGdDQUFnQztBQUM5RSxRQUFJLFNBQVMsU0FBUyxHQUFHLEtBQUssU0FBUyxTQUFTLEtBQUssQ0FBQyxTQUFTLFdBQVcsSUFBSTtBQUM1RSxZQUFNLElBQUk7QUFBQSxRQUNSO0FBQUEsUUFDQTtBQUFBLE1BQ047QUFBQSxFQUNBOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7IiwieF9nb29nbGVfaWdub3JlTGlzdCI6WzAsMiwzLDRdfQ==
