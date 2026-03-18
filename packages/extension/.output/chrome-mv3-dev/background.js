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
          } else if (msg.type === "voice_command" && msg.command) {
            chrome.runtime.sendMessage({
              type: "VOICE_COMMAND",
              commandId: msg.commandId,
              command: msg.command,
              originalText: msg.originalText ?? ""
            }).catch(() => {
            });
          } else if (msg.type === "command_result") {
            chrome.runtime.sendMessage({
              type: "COMMAND_RESULT",
              commandId: msg.commandId,
              ok: msg.ok ?? false,
              commandType: msg.commandType,
              summary: msg.summary,
              error: msg.error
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
      if (msg.type === "EXECUTE_COMMAND" && msg.command) {
        if (ws2 && ws2.readyState === WebSocket.OPEN) {
          ws2.send(JSON.stringify({ type: "command_execute", commandId: msg.commandId, command: msg.command }));
        }
        reply({ ok: true });
        return;
      }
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
        console.log("[tab] STOP_RECORDING received");
        stopRecording();
        reply({ ok: true });
      }
      if (msg.type === "PAUSE_RECORDING") {
        console.log("[tab] PAUSE_RECORDING received");
        if (flushTimer) {
          clearInterval(flushTimer);
          flushTimer = null;
        }
        reply({ ok: true });
      }
      if (msg.type === "RESUME_RECORDING") {
        console.log("[tab] RESUME_RECORDING received");
        if (!flushTimer && ws2 !== null && ws2.readyState === WebSocket.OPEN) {
          const wsRef = ws2;
          flushTimer = setInterval(() => {
            if (wsRef.readyState !== WebSocket.OPEN || !pcmBuffer.length) return;
            const total = pcmBuffer.reduce((s, b) => s + b.length, 0);
            const out = new Int16Array(total);
            let off = 0;
            for (const c of pcmBuffer) {
              out.set(c, off);
              off += c.length;
            }
            pcmBuffer = [];
            wsRef.send(out.buffer);
          }, FLUSH_MS);
        }
        reply({ ok: true });
      }
    });
  }
  const definition = defineBackground(() => {
    let cachedPageId = null;
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
    const sendToTab = (tabId, msg) => {
      chrome.tabs.sendMessage(tabId, msg).catch(() => {
      });
    };
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      (async () => {
        var _a2, _b2;
        const senderTabId = (_a2 = sender.tab) == null ? void 0 : _a2.id;
        switch (message.type) {
          case "OPEN_SIDEPANEL": {
            const tabId = message.tabId ?? senderTabId;
            if (tabId) {
              await chrome.sidePanel.open({ tabId }).catch(console.error);
            }
            sendResponse({ ok: true });
            break;
          }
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
              if (res == null ? void 0 : res.ok) {
                await chrome.storage.session.set({
                  isRecording: true,
                  isPaused: false,
                  recordingStartedAt: Date.now()
                }).catch(() => {
                });
                sendToTab(tabId, { type: "RECORDING_STARTED" });
                chrome.runtime.sendMessage({ type: "RECORDING_STARTED" }).catch(() => {
                });
                try {
                  const sp = chrome.sidePanel;
                  if (typeof sp.close === "function") {
                    await sp.close({ tabId }).catch(() => {
                    });
                  } else {
                    await chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {
                    });
                  }
                } catch {
                }
              }
              sendResponse(res);
            } catch (e) {
              sendResponse({ ok: false, error: String(e) });
            }
            break;
          }
          case "STOP_RECORDING": {
            const tabId = message.tabId ?? senderTabId;
            console.log("[bg] STOP_RECORDING received, tabId:", tabId, "senderTabId:", senderTabId);
            if (!tabId) {
              sendResponse({ ok: false, error: "탭 ID 없음" });
              return;
            }
            try {
              console.log("[bg] forwarding STOP_RECORDING to tab", tabId);
              await chrome.tabs.sendMessage(tabId, { type: "STOP_RECORDING" }).catch((e) => {
                console.warn("[bg] failed to forward STOP_RECORDING to tab:", e);
              });
              await chrome.storage.session.remove(
                ["isRecording", "isPaused", "recordingStartedAt"]
              ).catch(() => {
              });
              sendToTab(tabId, { type: "RECORDING_STOPPED" });
              chrome.runtime.sendMessage({ type: "RECORDING_STOPPED" }).catch(() => {
              });
              await chrome.sidePanel.setOptions({ tabId, enabled: true }).catch(() => {
              });
              await chrome.sidePanel.open({ tabId }).catch(() => {
              });
              console.log("[bg] STOP_RECORDING done, broadcasted RECORDING_STOPPED");
              sendResponse({ ok: true });
            } catch (e) {
              sendResponse({ ok: false, error: String(e) });
            }
            break;
          }
          case "PAUSE_RECORDING": {
            const tabId = message.tabId ?? senderTabId;
            console.log("[bg] PAUSE_RECORDING received, tabId:", tabId);
            if (!tabId) {
              sendResponse({ ok: false, error: "탭 ID 없음" });
              return;
            }
            console.log("[bg] forwarding PAUSE_RECORDING to tab", tabId);
            await chrome.tabs.sendMessage(tabId, { type: "PAUSE_RECORDING" }).catch((e) => {
              console.warn("[bg] failed to forward PAUSE_RECORDING to tab:", e);
            });
            await chrome.storage.session.set({ isPaused: true }).catch(() => {
            });
            sendResponse({ ok: true });
            break;
          }
          case "RESUME_RECORDING": {
            const tabId = message.tabId ?? senderTabId;
            console.log("[bg] RESUME_RECORDING received, tabId:", tabId);
            if (!tabId) {
              sendResponse({ ok: false, error: "탭 ID 없음" });
              return;
            }
            console.log("[bg] forwarding RESUME_RECORDING to tab", tabId);
            await chrome.tabs.sendMessage(tabId, { type: "RESUME_RECORDING" }).catch((e) => {
              console.warn("[bg] failed to forward RESUME_RECORDING to tab:", e);
            });
            await chrome.storage.session.set({ isPaused: false }).catch(() => {
            });
            sendResponse({ ok: true });
            break;
          }
          case "TRANSCRIPT":
          case "RECORDING_ERROR":
            sendResponse({ ok: true });
            break;
          case "EXECUTE_COMMAND": {
            const tabId = message.tabId ?? senderTabId;
            if (tabId) sendToTab(tabId, { type: "EXECUTE_COMMAND", commandId: message.commandId, command: message.command });
            sendResponse({ ok: true });
            break;
          }
          case "COMMAND_RESULT": {
            const tabId = message.tabId ?? senderTabId;
            if (tabId) sendToTab(tabId, {
              type: "COMMAND_RESULT",
              commandId: message.commandId,
              ok: message.ok,
              commandType: message.commandType,
              summary: message.summary,
              error: message.error
            });
            chrome.runtime.sendMessage({
              type: "COMMAND_RESULT",
              commandId: message.commandId,
              ok: message.ok,
              commandType: message.commandType,
              summary: message.summary,
              error: message.error
            }).catch(() => {
            });
            sendResponse({ ok: true });
            break;
          }
          case "MEETING_EVENT": {
            chrome.runtime.sendMessage({ type: "MEETING_EVENT", event: message.event }).catch(() => {
            });
            const tabId = message.tabId ?? senderTabId;
            if (tabId) sendToTab(tabId, { type: "MEETING_EVENT", event: message.event });
            sendResponse({ ok: true });
            break;
          }
          case "NOTION_UPDATE": {
            chrome.runtime.sendMessage({
              type: "NOTION_UPDATE",
              status: message.status,
              action: message.action,
              detail: message.detail
            }).catch(() => {
            });
            const tabId = message.tabId ?? senderTabId;
            if (tabId) sendToTab(tabId, {
              type: "NOTION_UPDATE",
              status: message.status,
              action: message.action,
              detail: message.detail
            });
            sendResponse({ ok: true });
            break;
          }
          case "MEETING_PAGE_CREATED":
            await chrome.storage.session.set({
              meetingPageId: message.pageId,
              meetingPageUrl: message.pageUrl
            }).catch(() => {
            });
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
            console.log("[bg] page_id:", cachedPageId, "tab:", (_b2 = sender.tab) == null ? void 0 : _b2.id);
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
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiYmFja2dyb3VuZC5qcyIsInNvdXJjZXMiOlsiLi4vLi4vLi4vLi4vbm9kZV9tb2R1bGVzLy5wbnBtL3d4dEAwLjIwLjE5X0B0eXBlcytub2RlQDIyLjE5LjE1X2ppdGlAMi42LjFfbGlnaHRuaW5nY3NzQDEuMzIuMF9yb2xsdXBANC41OS4wX3RzeEA0LjIxLjAvbm9kZV9tb2R1bGVzL3d4dC9kaXN0L3V0aWxzL2RlZmluZS1iYWNrZ3JvdW5kLm1qcyIsIi4uLy4uL2VudHJ5cG9pbnRzL2JhY2tncm91bmQvaW5kZXgudHMiLCIuLi8uLi8uLi8uLi9ub2RlX21vZHVsZXMvLnBucG0vQHd4dC1kZXYrYnJvd3NlckAwLjEuMzgvbm9kZV9tb2R1bGVzL0B3eHQtZGV2L2Jyb3dzZXIvc3JjL2luZGV4Lm1qcyIsIi4uLy4uLy4uLy4uL25vZGVfbW9kdWxlcy8ucG5wbS93eHRAMC4yMC4xOV9AdHlwZXMrbm9kZUAyMi4xOS4xNV9qaXRpQDIuNi4xX2xpZ2h0bmluZ2Nzc0AxLjMyLjBfcm9sbHVwQDQuNTkuMF90c3hANC4yMS4wL25vZGVfbW9kdWxlcy93eHQvZGlzdC9icm93c2VyLm1qcyIsIi4uLy4uLy4uLy4uL25vZGVfbW9kdWxlcy8ucG5wbS9Ad2ViZXh0LWNvcmUrbWF0Y2gtcGF0dGVybnNAMS4wLjMvbm9kZV9tb2R1bGVzL0B3ZWJleHQtY29yZS9tYXRjaC1wYXR0ZXJucy9saWIvaW5kZXguanMiXSwic291cmNlc0NvbnRlbnQiOlsiLy8jcmVnaW9uIHNyYy91dGlscy9kZWZpbmUtYmFja2dyb3VuZC50c1xuZnVuY3Rpb24gZGVmaW5lQmFja2dyb3VuZChhcmcpIHtcblx0aWYgKGFyZyA9PSBudWxsIHx8IHR5cGVvZiBhcmcgPT09IFwiZnVuY3Rpb25cIikgcmV0dXJuIHsgbWFpbjogYXJnIH07XG5cdHJldHVybiBhcmc7XG59XG4vLyNlbmRyZWdpb25cbmV4cG9ydCB7IGRlZmluZUJhY2tncm91bmQgfTtcbiIsImltcG9ydCB7IGRlZmluZUJhY2tncm91bmQgfSBmcm9tICd3eHQvdXRpbHMvZGVmaW5lLWJhY2tncm91bmQnO1xuXG4vLyDilIDilIAg7YOt7JeQIOyjvOyehe2VoCDroIjsvZTrjZQgKHNlbGYtY29udGFpbmVkKSDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIBcbmZ1bmN0aW9uIHNldHVwUmVjb3JkZXJJblRhYigpIHtcbiAgaWYgKChnbG9iYWxUaGlzIGFzIHsgX19yZWNvcmRlclJlYWR5PzogYm9vbGVhbiB9KS5fX3JlY29yZGVyUmVhZHkpIHJldHVybjtcbiAgKGdsb2JhbFRoaXMgYXMgeyBfX3JlY29yZGVyUmVhZHk/OiBib29sZWFuIH0pLl9fcmVjb3JkZXJSZWFkeSA9IHRydWU7XG5cbiAgY29uc3QgV1NfVVJMID0gJ3dzOi8vbG9jYWxob3N0OjMwMDEnO1xuICBjb25zdCBTQU1QTEVfUkFURSA9IDE2MDAwO1xuICBjb25zdCBGTFVTSF9NUyA9IDI1MDtcbiAgY29uc3QgUFJPQ0VTU09SX0NPREUgPSBbXG4gICAgJ2NsYXNzIEF1ZGlvUHJvY2Vzc29yIGV4dGVuZHMgQXVkaW9Xb3JrbGV0UHJvY2Vzc29yIHsnLFxuICAgICcgIHByb2Nlc3MoaW5wdXRzKSB7JyxcbiAgICAnICAgIGNvbnN0IGNoID0gaW5wdXRzWzBdPy5bMF07JyxcbiAgICAnICAgIGlmIChjaCkgeycsXG4gICAgJyAgICAgIGNvbnN0IGkxNiA9IG5ldyBJbnQxNkFycmF5KGNoLmxlbmd0aCk7JyxcbiAgICAnICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjaC5sZW5ndGg7IGkrKykgeycsXG4gICAgJyAgICAgICAgY29uc3QgcyA9IE1hdGgubWF4KC0xLCBNYXRoLm1pbigxLCBjaFtpXSkpOycsXG4gICAgJyAgICAgICAgaTE2W2ldID0gcyA8IDAgPyBzICogMHg4MDAwIDogcyAqIDB4N0ZGRjsnLFxuICAgICcgICAgICB9JyxcbiAgICAnICAgICAgdGhpcy5wb3J0LnBvc3RNZXNzYWdlKGkxNi5idWZmZXIsIFtpMTYuYnVmZmVyXSk7JyxcbiAgICAnICAgIH0nLFxuICAgICcgICAgcmV0dXJuIHRydWU7JyxcbiAgICAnICB9JyxcbiAgICAnfScsXG4gICAgXCJyZWdpc3RlclByb2Nlc3NvcignYXVkaW8tcHJvY2Vzc29yJywgQXVkaW9Qcm9jZXNzb3IpO1wiLFxuICBdLmpvaW4oJ1xcbicpO1xuXG4gIGxldCBtZWRpYVN0cmVhbTogTWVkaWFTdHJlYW0gfCBudWxsID0gbnVsbDtcbiAgbGV0IGF1ZGlvQ29udGV4dDogQXVkaW9Db250ZXh0IHwgbnVsbCA9IG51bGw7XG4gIGxldCB3czogV2ViU29ja2V0IHwgbnVsbCA9IG51bGw7XG4gIGxldCBmbHVzaFRpbWVyOiBSZXR1cm5UeXBlPHR5cGVvZiBzZXRJbnRlcnZhbD4gfCBudWxsID0gbnVsbDtcbiAgbGV0IHBjbUJ1ZmZlcjogSW50MTZBcnJheVtdID0gW107XG4gIGxldCBjYXB0dXJlQ2xlYW51cDogKCgpID0+IHZvaWQpIHwgbnVsbCA9IG51bGw7XG5cbiAgYXN5bmMgZnVuY3Rpb24gc3RhcnRSZWNvcmRpbmcod29ya3NwYWNlQ29uZmlnPzogdW5rbm93bik6IFByb21pc2U8dm9pZD4ge1xuICAgIChnbG9iYWxUaGlzIGFzIHsgX193c1dvcmtzcGFjZUNvbmZpZz86IHVua25vd24gfSkuX193c1dvcmtzcGFjZUNvbmZpZyA9IHdvcmtzcGFjZUNvbmZpZyA/PyBudWxsO1xuICAgIGlmIChtZWRpYVN0cmVhbSkgcmV0dXJuO1xuICAgIG1lZGlhU3RyZWFtID0gYXdhaXQgbmF2aWdhdG9yLm1lZGlhRGV2aWNlcy5nZXRVc2VyTWVkaWEoe1xuICAgICAgYXVkaW86IHsgY2hhbm5lbENvdW50OiAxLCBlY2hvQ2FuY2VsbGF0aW9uOiB0cnVlLCBub2lzZVN1cHByZXNzaW9uOiB0cnVlIH0sXG4gICAgfSk7XG4gICAgYXVkaW9Db250ZXh0ID0gbmV3IEF1ZGlvQ29udGV4dCh7IHNhbXBsZVJhdGU6IFNBTVBMRV9SQVRFIH0pO1xuICAgIGNvbnN0IHNvdXJjZSA9IGF1ZGlvQ29udGV4dC5jcmVhdGVNZWRpYVN0cmVhbVNvdXJjZShtZWRpYVN0cmVhbSk7XG5cbiAgICB0cnkge1xuICAgICAgY29uc3QgYmxvYiA9IG5ldyBCbG9iKFtQUk9DRVNTT1JfQ09ERV0sIHsgdHlwZTogJ2FwcGxpY2F0aW9uL2phdmFzY3JpcHQnIH0pO1xuICAgICAgY29uc3QgYmxvYlVybCA9IFVSTC5jcmVhdGVPYmplY3RVUkwoYmxvYik7XG4gICAgICBhd2FpdCBhdWRpb0NvbnRleHQuYXVkaW9Xb3JrbGV0LmFkZE1vZHVsZShibG9iVXJsKTtcbiAgICAgIFVSTC5yZXZva2VPYmplY3RVUkwoYmxvYlVybCk7XG4gICAgICBjb25zdCB3b3JrbGV0ID0gbmV3IEF1ZGlvV29ya2xldE5vZGUoYXVkaW9Db250ZXh0LCAnYXVkaW8tcHJvY2Vzc29yJyk7XG4gICAgICB3b3JrbGV0LnBvcnQub25tZXNzYWdlID0gKGU6IE1lc3NhZ2VFdmVudDxBcnJheUJ1ZmZlcj4pID0+IHBjbUJ1ZmZlci5wdXNoKG5ldyBJbnQxNkFycmF5KGUuZGF0YSkpO1xuICAgICAgc291cmNlLmNvbm5lY3Qod29ya2xldCk7XG4gICAgICBjYXB0dXJlQ2xlYW51cCA9ICgpID0+IHsgc291cmNlLmRpc2Nvbm5lY3QoKTsgd29ya2xldC5kaXNjb25uZWN0KCk7IH07XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBlc2xpbnQtZGlzYWJsZS1uZXh0LWxpbmUgQHR5cGVzY3JpcHQtZXNsaW50L25vLWRlcHJlY2F0ZWRcbiAgICAgIGNvbnN0IHByb2MgPSBhdWRpb0NvbnRleHQuY3JlYXRlU2NyaXB0UHJvY2Vzc29yKDQwOTYsIDEsIDEpO1xuICAgICAgcHJvYy5vbmF1ZGlvcHJvY2VzcyA9IChlOiBBdWRpb1Byb2Nlc3NpbmdFdmVudCkgPT4ge1xuICAgICAgICBjb25zdCBmMzIgPSBlLmlucHV0QnVmZmVyLmdldENoYW5uZWxEYXRhKDApO1xuICAgICAgICBjb25zdCBpMTYgPSBuZXcgSW50MTZBcnJheShmMzIubGVuZ3RoKTtcbiAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBmMzIubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgICBjb25zdCBzID0gTWF0aC5tYXgoLTEsIE1hdGgubWluKDEsIGYzMltpXSkpO1xuICAgICAgICAgIGkxNltpXSA9IHMgPCAwID8gcyAqIDB4ODAwMCA6IHMgKiAweDdGRkY7XG4gICAgICAgIH1cbiAgICAgICAgcGNtQnVmZmVyLnB1c2goaTE2KTtcbiAgICAgIH07XG4gICAgICBjb25zdCBzaWxlbnQgPSBhdWRpb0NvbnRleHQuY3JlYXRlR2FpbigpO1xuICAgICAgc2lsZW50LmdhaW4udmFsdWUgPSAwO1xuICAgICAgc291cmNlLmNvbm5lY3QocHJvYyk7IHByb2MuY29ubmVjdChzaWxlbnQpOyBzaWxlbnQuY29ubmVjdChhdWRpb0NvbnRleHQuZGVzdGluYXRpb24pO1xuICAgICAgY2FwdHVyZUNsZWFudXAgPSAoKSA9PiB7IHNvdXJjZS5kaXNjb25uZWN0KCk7IHByb2MuZGlzY29ubmVjdCgpOyBzaWxlbnQuZGlzY29ubmVjdCgpOyB9O1xuICAgIH1cblxuICAgIHdzID0gbmV3IFdlYlNvY2tldChXU19VUkwpO1xuICAgIHdzLmJpbmFyeVR5cGUgPSAnYXJyYXlidWZmZXInO1xuICAgIHdzLm9ub3BlbiA9ICgpID0+IHtcbiAgICAgIGZsdXNoVGltZXIgPSBzZXRJbnRlcnZhbCgoKSA9PiB7XG4gICAgICAgIGlmICghd3MgfHwgd3MucmVhZHlTdGF0ZSAhPT0gV2ViU29ja2V0Lk9QRU4gfHwgIXBjbUJ1ZmZlci5sZW5ndGgpIHJldHVybjtcbiAgICAgICAgY29uc3QgdG90YWwgPSBwY21CdWZmZXIucmVkdWNlKChzLCBiKSA9PiBzICsgYi5sZW5ndGgsIDApO1xuICAgICAgICBjb25zdCBvdXQgPSBuZXcgSW50MTZBcnJheSh0b3RhbCk7XG4gICAgICAgIGxldCBvZmYgPSAwO1xuICAgICAgICBmb3IgKGNvbnN0IGMgb2YgcGNtQnVmZmVyKSB7IG91dC5zZXQoYywgb2ZmKTsgb2ZmICs9IGMubGVuZ3RoOyB9XG4gICAgICAgIHBjbUJ1ZmZlciA9IFtdO1xuICAgICAgICB3cy5zZW5kKG91dC5idWZmZXIpO1xuICAgICAgfSwgRkxVU0hfTVMpO1xuXG4gICAgICAvLyDsm4ztgazsiqTtjpjsnbTsiqQg7ISk7KCV7J2EIOyEnOuyhOyXkCDsoITri6wgKO2ajOydmOuhnSDtjpjsnbTsp4Ag7IOd7ISxIO2KuOumrOqxsClcbiAgICAgIGlmICgoZ2xvYmFsVGhpcyBhcyB7IF9fd3NXb3Jrc3BhY2VDb25maWc/OiB1bmtub3duIH0pLl9fd3NXb3Jrc3BhY2VDb25maWcpIHtcbiAgICAgICAgLy8gZXNsaW50LWRpc2FibGUtbmV4dC1saW5lIEB0eXBlc2NyaXB0LWVzbGludC9uby1ub24tbnVsbC1hc3NlcnRpb25cbiAgICAgICAgd3MhLnNlbmQoSlNPTi5zdHJpbmdpZnkoe1xuICAgICAgICAgIHR5cGU6ICAgJ3dvcmtzcGFjZV9jb25maWcnLFxuICAgICAgICAgIGNvbmZpZzogKGdsb2JhbFRoaXMgYXMgeyBfX3dzV29ya3NwYWNlQ29uZmlnPzogdW5rbm93biB9KS5fX3dzV29ya3NwYWNlQ29uZmlnLFxuICAgICAgICB9KSk7XG4gICAgICB9XG4gICAgfTtcbiAgICB3cy5vbm1lc3NhZ2UgPSAoZTogTWVzc2FnZUV2ZW50KSA9PiB7XG4gICAgICBpZiAodHlwZW9mIGUuZGF0YSAhPT0gJ3N0cmluZycpIHJldHVybjtcbiAgICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IG1zZyA9IEpTT04ucGFyc2UoZS5kYXRhKSBhcyB7XG4gICAgICAgICAgdHlwZTogc3RyaW5nOyBpc19maW5hbD86IGJvb2xlYW47IHNwZWFrZXI/OiBudW1iZXI7XG4gICAgICAgICAgdGV4dD86IHN0cmluZzsgdGltZXN0YW1wPzogbnVtYmVyOyBjb25maWRlbmNlPzogbnVtYmVyO1xuICAgICAgICAgIGV2ZW50PzogdW5rbm93bjsgY29uZmlnPzogdW5rbm93bjsgY29tbWFuZD86IHVua25vd247IG9yaWdpbmFsVGV4dD86IHN0cmluZztcbiAgICAgICAgICBjb21tYW5kSWQ/OiBzdHJpbmc7XG4gICAgICAgICAgc3RhdHVzPzogc3RyaW5nOyBhY3Rpb24/OiBzdHJpbmc7IGRldGFpbD86IHN0cmluZztcbiAgICAgICAgICBwYWdlSWQ/OiBzdHJpbmc7IHBhZ2VVcmw/OiBzdHJpbmc7XG4gICAgICAgICAgb2s/OiBib29sZWFuOyBjb21tYW5kVHlwZT86IHN0cmluZzsgc3VtbWFyeT86IHN0cmluZzsgZXJyb3I/OiBzdHJpbmc7XG4gICAgICAgIH07XG4gICAgICAgIGlmIChtc2cudHlwZSA9PT0gJ3RyYW5zY3JpcHQnICYmIG1zZy50ZXh0KSB7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogJ1RSQU5TQ1JJUFQnLFxuICAgICAgICAgICAgaXNGaW5hbDogbXNnLmlzX2ZpbmFsID8/IGZhbHNlLFxuICAgICAgICAgICAgc3BlYWtlcjogbXNnLnNwZWFrZXIgPz8gMCxcbiAgICAgICAgICAgIHRleHQ6IG1zZy50ZXh0LFxuICAgICAgICAgICAgdGltZXN0YW1wOiBtc2cudGltZXN0YW1wID8/IDAsXG4gICAgICAgICAgICBjb25maWRlbmNlOiBtc2cuY29uZmlkZW5jZSA/PyAwLFxuICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgfSBlbHNlIGlmIChtc2cudHlwZSA9PT0gJ21lZXRpbmdfZXZlbnQnICYmIG1zZy5ldmVudCkge1xuICAgICAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHtcbiAgICAgICAgICAgIHR5cGU6ICdNRUVUSU5HX0VWRU5UJyxcbiAgICAgICAgICAgIGV2ZW50OiBtc2cuZXZlbnQsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICB9IGVsc2UgaWYgKG1zZy50eXBlID09PSAndm9pY2VfY29tbWFuZCcgJiYgbXNnLmNvbW1hbmQpIHtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAgICAgICAgICdWT0lDRV9DT01NQU5EJyxcbiAgICAgICAgICAgIGNvbW1hbmRJZDogICAgbXNnLmNvbW1hbmRJZCxcbiAgICAgICAgICAgIGNvbW1hbmQ6ICAgICAgbXNnLmNvbW1hbmQsXG4gICAgICAgICAgICBvcmlnaW5hbFRleHQ6IG1zZy5vcmlnaW5hbFRleHQgPz8gJycsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICB9IGVsc2UgaWYgKG1zZy50eXBlID09PSAnY29tbWFuZF9yZXN1bHQnKSB7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogICAgICAgICdDT01NQU5EX1JFU1VMVCcsXG4gICAgICAgICAgICBjb21tYW5kSWQ6ICAgKG1zZyBhcyB7IGNvbW1hbmRJZD86IHN0cmluZyB9KS5jb21tYW5kSWQsXG4gICAgICAgICAgICBvazogICAgICAgICAgbXNnLm9rID8/IGZhbHNlLFxuICAgICAgICAgICAgY29tbWFuZFR5cGU6IG1zZy5jb21tYW5kVHlwZSxcbiAgICAgICAgICAgIHN1bW1hcnk6ICAgICBtc2cuc3VtbWFyeSxcbiAgICAgICAgICAgIGVycm9yOiAgICAgICBtc2cuZXJyb3IsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICB9IGVsc2UgaWYgKG1zZy50eXBlID09PSAnbm90aW9uX3VwZGF0ZScpIHtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAgICdOT1RJT05fVVBEQVRFJyxcbiAgICAgICAgICAgIHN0YXR1czogbXNnLnN0YXR1cyxcbiAgICAgICAgICAgIGFjdGlvbjogbXNnLmFjdGlvbixcbiAgICAgICAgICAgIGRldGFpbDogbXNnLmRldGFpbCxcbiAgICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgIH0gZWxzZSBpZiAobXNnLnR5cGUgPT09ICdtZWV0aW5nX3BhZ2VfY3JlYXRlZCcpIHtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAgICAnTUVFVElOR19QQUdFX0NSRUFURUQnLFxuICAgICAgICAgICAgcGFnZUlkOiAgbXNnLnBhZ2VJZCxcbiAgICAgICAgICAgIHBhZ2VVcmw6IG1zZy5wYWdlVXJsLFxuICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgfSBlbHNlIGlmIChtc2cudHlwZSA9PT0gJ2NvbmZpZ191cGRhdGVkJyAmJiBtc2cuY29uZmlnKSB7XG4gICAgICAgICAgLy8g7ISc67KE7JeQ7IScIGF1dG8tY3JlYXRl65CcIERCIElE66W8IGNocm9tZS5zdG9yYWdl7JeQIOyggOyepVxuICAgICAgICAgIGNocm9tZS5zdG9yYWdlLmxvY2FsLnNldCh7IHdvcmtzcGFjZUNvbmZpZzogbXNnLmNvbmZpZyB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogICAnQ09ORklHX1VQREFURUQnLFxuICAgICAgICAgICAgY29uZmlnOiBtc2cuY29uZmlnLFxuICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgfVxuICAgICAgfSBjYXRjaCB7IC8qKi8gfVxuICAgIH07XG4gICAgd3Mub25lcnJvciA9ICgpID0+IHtcbiAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHsgdHlwZTogJ1JFQ09SRElOR19FUlJPUicsIGVycm9yOiAn7ISc67KEIOyXsOqysCDsi6TtjKggKHdzOi8vbG9jYWxob3N0OjMwMDEpJyB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICBzdG9wUmVjb3JkaW5nKCk7XG4gICAgfTtcbiAgICB3cy5vbmNsb3NlID0gKGV2OiBDbG9zZUV2ZW50KSA9PiB7XG4gICAgICBpZiAoZXYuY29kZSAhPT0gMTAwMCAmJiBtZWRpYVN0cmVhbSkge1xuICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdSRUNPUkRJTkdfRVJST1InLCBlcnJvcjogJ+yEnOuyhCDsl7DqsrDsnbQg64GK7Ja07KGM7Iq164uI64ukLicgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgfVxuICAgICAgc3RvcFJlY29yZGluZygpO1xuICAgIH07XG4gIH1cblxuICBmdW5jdGlvbiBzdG9wUmVjb3JkaW5nKCkge1xuICAgIGlmIChmbHVzaFRpbWVyKSB7IGNsZWFySW50ZXJ2YWwoZmx1c2hUaW1lcik7IGZsdXNoVGltZXIgPSBudWxsOyB9XG4gICAgY2FwdHVyZUNsZWFudXA/LigpOyBjYXB0dXJlQ2xlYW51cCA9IG51bGw7XG4gICAgbWVkaWFTdHJlYW0/LmdldFRyYWNrcygpLmZvckVhY2godCA9PiB0LnN0b3AoKSk7IG1lZGlhU3RyZWFtID0gbnVsbDtcbiAgICBhdWRpb0NvbnRleHQ/LmNsb3NlKCkuY2F0Y2goKCkgPT4ge30pOyBhdWRpb0NvbnRleHQgPSBudWxsO1xuICAgIHdzPy5jbG9zZSgpOyB3cyA9IG51bGw7IHBjbUJ1ZmZlciA9IFtdO1xuICB9XG5cbiAgY2hyb21lLnJ1bnRpbWUub25NZXNzYWdlLmFkZExpc3RlbmVyKChcbiAgICBtc2c6IHsgdHlwZTogc3RyaW5nOyB3b3Jrc3BhY2VDb25maWc/OiB1bmtub3duOyBjb21tYW5kPzogdW5rbm93bjsgY29tbWFuZElkPzogc3RyaW5nIH0sXG4gICAgX3M6IGNocm9tZS5ydW50aW1lLk1lc3NhZ2VTZW5kZXIsXG4gICAgcmVwbHk6IChyOiB7IG9rOiBib29sZWFuOyBlcnJvcj86IHN0cmluZyB9KSA9PiB2b2lkLFxuICApID0+IHtcbiAgICBpZiAobXNnLnR5cGUgPT09ICdFWEVDVVRFX0NPTU1BTkQnICYmIG1zZy5jb21tYW5kKSB7XG4gICAgICBpZiAod3MgJiYgd3MucmVhZHlTdGF0ZSA9PT0gV2ViU29ja2V0Lk9QRU4pIHtcbiAgICAgICAgd3Muc2VuZChKU09OLnN0cmluZ2lmeSh7IHR5cGU6ICdjb21tYW5kX2V4ZWN1dGUnLCBjb21tYW5kSWQ6IG1zZy5jb21tYW5kSWQsIGNvbW1hbmQ6IG1zZy5jb21tYW5kIH0pKTtcbiAgICAgIH1cbiAgICAgIHJlcGx5KHsgb2s6IHRydWUgfSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGlmIChtc2cudHlwZSA9PT0gJ1NUQVJUX1JFQ09SRElORycpIHtcbiAgICAgIHN0YXJ0UmVjb3JkaW5nKG1zZy53b3Jrc3BhY2VDb25maWcpXG4gICAgICAgIC50aGVuKCgpID0+IHJlcGx5KHsgb2s6IHRydWUgfSkpXG4gICAgICAgIC5jYXRjaCgoZTogRXJyb3IpID0+IHtcbiAgICAgICAgICBsZXQgZXJyb3IgPSBgWyR7ZS5uYW1lfV0gJHtlLm1lc3NhZ2V9YDtcbiAgICAgICAgICBpZiAoZS5uYW1lID09PSAnTm90QWxsb3dlZEVycm9yJykgZXJyb3IgPSAn66eI7J207YGsIOq2jO2VnOydtCDtlYTsmpTtlanri4jri6QuXFxu7KO87IaM7LC9IPCflJIg4oaSIOuniOydtO2BrCDihpIg7ZeI7JqpJztcbiAgICAgICAgICBlbHNlIGlmIChlLm5hbWUgPT09ICdOb3RGb3VuZEVycm9yJykgZXJyb3IgPSAn66eI7J207YGs66W8IOywvuydhCDsiJgg7JeG7Iq164uI64ukLic7XG4gICAgICAgICAgcmVwbHkoeyBvazogZmFsc2UsIGVycm9yIH0pO1xuICAgICAgICB9KTtcbiAgICAgIHJldHVybiB0cnVlO1xuICAgIH1cbiAgICBpZiAobXNnLnR5cGUgPT09ICdTVE9QX1JFQ09SRElORycpICAgIHsgY29uc29sZS5sb2coJ1t0YWJdIFNUT1BfUkVDT1JESU5HIHJlY2VpdmVkJyk7IHN0b3BSZWNvcmRpbmcoKTsgIHJlcGx5KHsgb2s6IHRydWUgfSk7IH1cbiAgICBpZiAobXNnLnR5cGUgPT09ICdQQVVTRV9SRUNPUkRJTkcnKSAgIHtcbiAgICAgIGNvbnNvbGUubG9nKCdbdGFiXSBQQVVTRV9SRUNPUkRJTkcgcmVjZWl2ZWQnKTtcbiAgICAgIGlmIChmbHVzaFRpbWVyKSB7IGNsZWFySW50ZXJ2YWwoZmx1c2hUaW1lcik7IGZsdXNoVGltZXIgPSBudWxsOyB9XG4gICAgICByZXBseSh7IG9rOiB0cnVlIH0pO1xuICAgIH1cbiAgICBpZiAobXNnLnR5cGUgPT09ICdSRVNVTUVfUkVDT1JESU5HJykge1xuICAgICAgY29uc29sZS5sb2coJ1t0YWJdIFJFU1VNRV9SRUNPUkRJTkcgcmVjZWl2ZWQnKTtcbiAgICAgIGlmICghZmx1c2hUaW1lciAmJiB3cyAhPT0gbnVsbCAmJiB3cy5yZWFkeVN0YXRlID09PSBXZWJTb2NrZXQuT1BFTikge1xuICAgICAgICBjb25zdCB3c1JlZiA9IHdzO1xuICAgICAgICBmbHVzaFRpbWVyID0gc2V0SW50ZXJ2YWwoKCkgPT4ge1xuICAgICAgICAgIGlmICh3c1JlZi5yZWFkeVN0YXRlICE9PSBXZWJTb2NrZXQuT1BFTiB8fCAhcGNtQnVmZmVyLmxlbmd0aCkgcmV0dXJuO1xuICAgICAgICAgIGNvbnN0IHRvdGFsID0gcGNtQnVmZmVyLnJlZHVjZSgocywgYikgPT4gcyArIGIubGVuZ3RoLCAwKTtcbiAgICAgICAgICBjb25zdCBvdXQgPSBuZXcgSW50MTZBcnJheSh0b3RhbCk7XG4gICAgICAgICAgbGV0IG9mZiA9IDA7XG4gICAgICAgICAgZm9yIChjb25zdCBjIG9mIHBjbUJ1ZmZlcikgeyBvdXQuc2V0KGMsIG9mZik7IG9mZiArPSBjLmxlbmd0aDsgfVxuICAgICAgICAgIHBjbUJ1ZmZlciA9IFtdO1xuICAgICAgICAgIHdzUmVmLnNlbmQob3V0LmJ1ZmZlcik7XG4gICAgICAgIH0sIEZMVVNIX01TKTtcbiAgICAgIH1cbiAgICAgIHJlcGx5KHsgb2s6IHRydWUgfSk7XG4gICAgfVxuICB9KTtcbn1cblxuLy8g4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAXG5cbmV4cG9ydCBkZWZhdWx0IGRlZmluZUJhY2tncm91bmQoKCkgPT4ge1xuICBsZXQgY2FjaGVkUGFnZUlkOiBzdHJpbmcgfCBudWxsID0gbnVsbDtcblxuICAvLyDilIDilIAg7JWE7J207L2YIO2BtOumrSDihpIgU2lkZSBQYW5lbCDsnpDrj5kg7Je06riwIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgFxuICBjaHJvbWUuc2lkZVBhbmVsLnNldFBhbmVsQmVoYXZpb3IoeyBvcGVuUGFuZWxPbkFjdGlvbkNsaWNrOiB0cnVlIH0pLmNhdGNoKGNvbnNvbGUuZXJyb3IpO1xuXG4gIC8vIOKUgOKUgCDtg60gQ29udGVudCBTY3JpcHTroZwg66mU7Iuc7KeAIOyghOyGoSDtl6ztjbwg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAXG4gIGNvbnN0IHNlbmRUb1RhYiA9ICh0YWJJZDogbnVtYmVyLCBtc2c6IHVua25vd24pID0+IHtcbiAgICBjaHJvbWUudGFicy5zZW5kTWVzc2FnZSh0YWJJZCwgbXNnKS5jYXRjaCgoKSA9PiB7fSk7XG4gIH07XG5cbiAgLy8g4pSA4pSAIOuplOyLnOyngCDrnbzsmrDtjIUg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAXG4gIGNocm9tZS5ydW50aW1lLm9uTWVzc2FnZS5hZGRMaXN0ZW5lcigobWVzc2FnZSwgc2VuZGVyLCBzZW5kUmVzcG9uc2UpID0+IHtcbiAgICAoYXN5bmMgKCkgPT4ge1xuICAgICAgLy8gdGFiSWQ6IOuplOyLnOyngOyXkCDrqoXsi5zrkJwg6rCSIOyasOyEoCwg7JeG7Jy866m0IHNlbmRlci50YWIuaWQg7IKs7JqpXG4gICAgICBjb25zdCBzZW5kZXJUYWJJZCA9IHNlbmRlci50YWI/LmlkO1xuXG4gICAgICBzd2l0Y2ggKG1lc3NhZ2UudHlwZSkge1xuXG4gICAgICAgIGNhc2UgJ09QRU5fU0lERVBBTkVMJzoge1xuICAgICAgICAgIGNvbnN0IHRhYklkID0gbWVzc2FnZS50YWJJZCA/PyBzZW5kZXJUYWJJZDtcbiAgICAgICAgICBpZiAodGFiSWQpIHtcbiAgICAgICAgICAgIGF3YWl0IGNocm9tZS5zaWRlUGFuZWwub3Blbih7IHRhYklkIH0pLmNhdGNoKGNvbnNvbGUuZXJyb3IpO1xuICAgICAgICAgIH1cbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ1NUQVJUX1JFQ09SRElORyc6IHtcbiAgICAgICAgICBjb25zdCB0YWJJZDogbnVtYmVyIHwgdW5kZWZpbmVkID0gbWVzc2FnZS50YWJJZDtcbiAgICAgICAgICBpZiAoIXRhYklkKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICftg60gSUQg7JeG7J2MJyB9KTsgcmV0dXJuOyB9XG4gICAgICAgICAgdHJ5IHtcbiAgICAgICAgICAgIGF3YWl0IGNocm9tZS5zY3JpcHRpbmcuZXhlY3V0ZVNjcmlwdCh7IHRhcmdldDogeyB0YWJJZCB9LCB3b3JsZDogJ0lTT0xBVEVEJywgZnVuYzogc2V0dXBSZWNvcmRlckluVGFiIH0pO1xuICAgICAgICAgICAgY29uc3QgcmVzID0gYXdhaXQgY2hyb21lLnRhYnMuc2VuZE1lc3NhZ2UodGFiSWQsIHtcbiAgICAgICAgICAgICAgdHlwZTogJ1NUQVJUX1JFQ09SRElORycsXG4gICAgICAgICAgICAgIHdvcmtzcGFjZUNvbmZpZzogbWVzc2FnZS53b3Jrc3BhY2VDb25maWcsXG4gICAgICAgICAgICB9KTtcblxuICAgICAgICAgICAgaWYgKHJlcz8ub2spIHtcbiAgICAgICAgICAgICAgLy8gc2Vzc2lvbiBzdG9yYWdl7JeQIOuFueydjCDsg4Htg5wg7KCA7J6lICjsmKTrsoTroIjsnbQg7IOB7YOcIOuzteq1rOyaqSlcbiAgICAgICAgICAgICAgYXdhaXQgY2hyb21lLnN0b3JhZ2Uuc2Vzc2lvbi5zZXQoe1xuICAgICAgICAgICAgICAgIGlzUmVjb3JkaW5nOiAgICAgICB0cnVlLFxuICAgICAgICAgICAgICAgIGlzUGF1c2VkOiAgICAgICAgICBmYWxzZSxcbiAgICAgICAgICAgICAgICByZWNvcmRpbmdTdGFydGVkQXQ6IERhdGUubm93KCksXG4gICAgICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcblxuICAgICAgICAgICAgICAvLyDtg63snZggQ29udGVudCBTY3JpcHQgKE92ZXJsYXkp7JeQIOu4jOuhnOuTnOy6kOyKpO2KuFxuICAgICAgICAgICAgICBzZW5kVG9UYWIodGFiSWQsIHsgdHlwZTogJ1JFQ09SRElOR19TVEFSVEVEJyB9KTtcblxuICAgICAgICAgICAgICAvLyBTaWRlIFBhbmVs7JeQ64+EIOu4jOuhnOuTnOy6kOyKpO2KuFxuICAgICAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdSRUNPUkRJTkdfU1RBUlRFRCcgfSkuY2F0Y2goKCkgPT4ge30pO1xuXG4gICAgICAgICAgICAgIC8vIFNpZGUgUGFuZWwg64ur6riwIChDaHJvbWUgMTE2KzogY2xvc2UoKSBBUEksIGZhbGxiYWNrOiBzZXRPcHRpb25zIGRpc2FibGVkKVxuICAgICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGNvbnN0IHNwID0gY2hyb21lLnNpZGVQYW5lbCBhcyB0eXBlb2YgY2hyb21lLnNpZGVQYW5lbCAmIHtcbiAgICAgICAgICAgICAgICAgIGNsb3NlPzogKG9wdGlvbnM6IHsgdGFiSWQ6IG51bWJlciB9KSA9PiBQcm9taXNlPHZvaWQ+O1xuICAgICAgICAgICAgICAgIH07XG4gICAgICAgICAgICAgICAgaWYgKHR5cGVvZiBzcC5jbG9zZSA9PT0gJ2Z1bmN0aW9uJykge1xuICAgICAgICAgICAgICAgICAgYXdhaXQgc3AuY2xvc2UoeyB0YWJJZCB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgICAgICAgIGF3YWl0IGNocm9tZS5zaWRlUGFuZWwuc2V0T3B0aW9ucyh7IHRhYklkLCBlbmFibGVkOiBmYWxzZSB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgICAgICAgICAvLyDrhbnsnYwg7KKF66OMIO2bhCDri6Tsi5wg7Zmc7ISx7ZmU7ZWgIOyImCDsnojrj4TroZ0g7J6s7Zmc7ISx7ZmU64qUIFNUT1BfUkVDT1JESU5H7JeQ7IScIOyymOumrFxuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgfSBjYXRjaCB7IC8qIO2MqOuEkCDri6vquLAg7Iuk7YyoIOKGkiDrrLTsi5wgKi8gfVxuICAgICAgICAgICAgfVxuXG4gICAgICAgICAgICBzZW5kUmVzcG9uc2UocmVzKTtcbiAgICAgICAgICB9IGNhdGNoIChlKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6IFN0cmluZyhlKSB9KTsgfVxuICAgICAgICAgIGJyZWFrO1xuICAgICAgICB9XG5cbiAgICAgICAgY2FzZSAnU1RPUF9SRUNPUkRJTkcnOiB7XG4gICAgICAgICAgY29uc3QgdGFiSWQ6IG51bWJlciB8IHVuZGVmaW5lZCA9IG1lc3NhZ2UudGFiSWQgPz8gc2VuZGVyVGFiSWQ7XG4gICAgICAgICAgY29uc29sZS5sb2coJ1tiZ10gU1RPUF9SRUNPUkRJTkcgcmVjZWl2ZWQsIHRhYklkOicsIHRhYklkLCAnc2VuZGVyVGFiSWQ6Jywgc2VuZGVyVGFiSWQpO1xuICAgICAgICAgIGlmICghdGFiSWQpIHsgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogJ+2DrSBJRCDsl4bsnYwnIH0pOyByZXR1cm47IH1cbiAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc29sZS5sb2coJ1tiZ10gZm9yd2FyZGluZyBTVE9QX1JFQ09SRElORyB0byB0YWInLCB0YWJJZCk7XG4gICAgICAgICAgICBhd2FpdCBjaHJvbWUudGFicy5zZW5kTWVzc2FnZSh0YWJJZCwgeyB0eXBlOiAnU1RPUF9SRUNPUkRJTkcnIH0pLmNhdGNoKChlKSA9PiB7XG4gICAgICAgICAgICAgIGNvbnNvbGUud2FybignW2JnXSBmYWlsZWQgdG8gZm9yd2FyZCBTVE9QX1JFQ09SRElORyB0byB0YWI6JywgZSk7XG4gICAgICAgICAgICB9KTtcblxuICAgICAgICAgICAgLy8gc2Vzc2lvbiBzdG9yYWdlIOy0iOq4sO2ZlFxuICAgICAgICAgICAgYXdhaXQgY2hyb21lLnN0b3JhZ2Uuc2Vzc2lvbi5yZW1vdmUoXG4gICAgICAgICAgICAgIFsnaXNSZWNvcmRpbmcnLCAnaXNQYXVzZWQnLCAncmVjb3JkaW5nU3RhcnRlZEF0J10sXG4gICAgICAgICAgICApLmNhdGNoKCgpID0+IHt9KTtcblxuICAgICAgICAgICAgLy8g7Jik67KE66CI7J207JeQIOu4jOuhnOuTnOy6kOyKpO2KuFxuICAgICAgICAgICAgc2VuZFRvVGFiKHRhYklkLCB7IHR5cGU6ICdSRUNPUkRJTkdfU1RPUFBFRCcgfSk7XG5cbiAgICAgICAgICAgIC8vIFNpZGUgUGFuZWzsl5Drj4Qg67iM66Gc65Oc7LqQ7Iqk7Yq4XG4gICAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdSRUNPUkRJTkdfU1RPUFBFRCcgfSkuY2F0Y2goKCkgPT4ge30pO1xuXG4gICAgICAgICAgICAvLyBTaWRlIFBhbmVsIOyerO2ZnOyEse2ZlCAoU1RBUlRfUkVDT1JESU5H7JeQ7IScIHNldE9wdGlvbnProZwg67mE7Zmc7ISx7ZmU7ZaI7J2EIOqyveyasCDrs7Xsm5ApXG4gICAgICAgICAgICBhd2FpdCBjaHJvbWUuc2lkZVBhbmVsLnNldE9wdGlvbnMoeyB0YWJJZCwgZW5hYmxlZDogdHJ1ZSB9KS5jYXRjaCgoKSA9PiB7fSk7XG5cbiAgICAgICAgICAgIC8vIFNpZGUgUGFuZWwg7J6Q64+ZIOyXtOq4sFxuICAgICAgICAgICAgYXdhaXQgY2hyb21lLnNpZGVQYW5lbC5vcGVuKHsgdGFiSWQgfSkuY2F0Y2goKCkgPT4ge30pO1xuXG4gICAgICAgICAgICBjb25zb2xlLmxvZygnW2JnXSBTVE9QX1JFQ09SRElORyBkb25lLCBicm9hZGNhc3RlZCBSRUNPUkRJTkdfU1RPUFBFRCcpO1xuICAgICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgfSBjYXRjaCAoZSkgeyBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiBTdHJpbmcoZSkgfSk7IH1cbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ1BBVVNFX1JFQ09SRElORyc6IHtcbiAgICAgICAgICBjb25zdCB0YWJJZDogbnVtYmVyIHwgdW5kZWZpbmVkID0gbWVzc2FnZS50YWJJZCA/PyBzZW5kZXJUYWJJZDtcbiAgICAgICAgICBjb25zb2xlLmxvZygnW2JnXSBQQVVTRV9SRUNPUkRJTkcgcmVjZWl2ZWQsIHRhYklkOicsIHRhYklkKTtcbiAgICAgICAgICBpZiAoIXRhYklkKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICftg60gSUQg7JeG7J2MJyB9KTsgcmV0dXJuOyB9XG4gICAgICAgICAgY29uc29sZS5sb2coJ1tiZ10gZm9yd2FyZGluZyBQQVVTRV9SRUNPUkRJTkcgdG8gdGFiJywgdGFiSWQpO1xuICAgICAgICAgIGF3YWl0IGNocm9tZS50YWJzLnNlbmRNZXNzYWdlKHRhYklkLCB7IHR5cGU6ICdQQVVTRV9SRUNPUkRJTkcnIH0pLmNhdGNoKChlKSA9PiB7XG4gICAgICAgICAgICBjb25zb2xlLndhcm4oJ1tiZ10gZmFpbGVkIHRvIGZvcndhcmQgUEFVU0VfUkVDT1JESU5HIHRvIHRhYjonLCBlKTtcbiAgICAgICAgICB9KTtcbiAgICAgICAgICBhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLnNldCh7IGlzUGF1c2VkOiB0cnVlIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ1JFU1VNRV9SRUNPUkRJTkcnOiB7XG4gICAgICAgICAgY29uc3QgdGFiSWQ6IG51bWJlciB8IHVuZGVmaW5lZCA9IG1lc3NhZ2UudGFiSWQgPz8gc2VuZGVyVGFiSWQ7XG4gICAgICAgICAgY29uc29sZS5sb2coJ1tiZ10gUkVTVU1FX1JFQ09SRElORyByZWNlaXZlZCwgdGFiSWQ6JywgdGFiSWQpO1xuICAgICAgICAgIGlmICghdGFiSWQpIHsgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogJ+2DrSBJRCDsl4bsnYwnIH0pOyByZXR1cm47IH1cbiAgICAgICAgICBjb25zb2xlLmxvZygnW2JnXSBmb3J3YXJkaW5nIFJFU1VNRV9SRUNPUkRJTkcgdG8gdGFiJywgdGFiSWQpO1xuICAgICAgICAgIGF3YWl0IGNocm9tZS50YWJzLnNlbmRNZXNzYWdlKHRhYklkLCB7IHR5cGU6ICdSRVNVTUVfUkVDT1JESU5HJyB9KS5jYXRjaCgoZSkgPT4ge1xuICAgICAgICAgICAgY29uc29sZS53YXJuKCdbYmddIGZhaWxlZCB0byBmb3J3YXJkIFJFU1VNRV9SRUNPUkRJTkcgdG8gdGFiOicsIGUpO1xuICAgICAgICAgIH0pO1xuICAgICAgICAgIGF3YWl0IGNocm9tZS5zdG9yYWdlLnNlc3Npb24uc2V0KHsgaXNQYXVzZWQ6IGZhbHNlIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ1RSQU5TQ1JJUFQnOlxuICAgICAgICBjYXNlICdSRUNPUkRJTkdfRVJST1InOlxuICAgICAgICAgIC8vIOyjvOyeheuQnCDsiqTtgazrpr3tirjsnZggc2VuZE1lc3NhZ2XqsIAg7J2066+4IHNpZGVwYW5lbOyXkCDsp4HsoJEg64+E64us7ZWoXG4gICAgICAgICAgLy8gcmVsYXntlZjrqbQgc2lkZXBhbmVs7J20IDLrsogg7IiY7IugIOKGkiByZWxheSDsoJzqsbBcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcblxuICAgICAgICBjYXNlICdFWEVDVVRFX0NPTU1BTkQnOiB7XG4gICAgICAgICAgLy8gb3ZlcmxheSDihpIgdGFi7J2YIGluamVjdGVkIHJlY29yZGVyIOKGkiBXUyDshJzrsoRcbiAgICAgICAgICBjb25zdCB0YWJJZCA9IG1lc3NhZ2UudGFiSWQgPz8gc2VuZGVyVGFiSWQ7XG4gICAgICAgICAgaWYgKHRhYklkKSBzZW5kVG9UYWIodGFiSWQsIHsgdHlwZTogJ0VYRUNVVEVfQ09NTUFORCcsIGNvbW1hbmRJZDogbWVzc2FnZS5jb21tYW5kSWQsIGNvbW1hbmQ6IG1lc3NhZ2UuY29tbWFuZCB9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ0NPTU1BTkRfUkVTVUxUJzoge1xuICAgICAgICAgIC8vIHRhYiBpbmplY3RlZCByZWNvcmRlciDihpIgb3ZlcmxheSArIHNpZGVwYW5lbFxuICAgICAgICAgIGNvbnN0IHRhYklkID0gbWVzc2FnZS50YWJJZCA/PyBzZW5kZXJUYWJJZDtcbiAgICAgICAgICBpZiAodGFiSWQpIHNlbmRUb1RhYih0YWJJZCwge1xuICAgICAgICAgICAgdHlwZTogICAgICAgICdDT01NQU5EX1JFU1VMVCcsXG4gICAgICAgICAgICBjb21tYW5kSWQ6ICAgbWVzc2FnZS5jb21tYW5kSWQsXG4gICAgICAgICAgICBvazogICAgICAgICAgbWVzc2FnZS5vayxcbiAgICAgICAgICAgIGNvbW1hbmRUeXBlOiBtZXNzYWdlLmNvbW1hbmRUeXBlLFxuICAgICAgICAgICAgc3VtbWFyeTogICAgIG1lc3NhZ2Uuc3VtbWFyeSxcbiAgICAgICAgICAgIGVycm9yOiAgICAgICBtZXNzYWdlLmVycm9yLFxuICAgICAgICAgIH0pO1xuICAgICAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHtcbiAgICAgICAgICAgIHR5cGU6ICAgICAgICAnQ09NTUFORF9SRVNVTFQnLFxuICAgICAgICAgICAgY29tbWFuZElkOiAgIG1lc3NhZ2UuY29tbWFuZElkLFxuICAgICAgICAgICAgb2s6ICAgICAgICAgIG1lc3NhZ2Uub2ssXG4gICAgICAgICAgICBjb21tYW5kVHlwZTogbWVzc2FnZS5jb21tYW5kVHlwZSxcbiAgICAgICAgICAgIHN1bW1hcnk6ICAgICBtZXNzYWdlLnN1bW1hcnksXG4gICAgICAgICAgICBlcnJvcjogICAgICAgbWVzc2FnZS5lcnJvcixcbiAgICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgYnJlYWs7XG4gICAgICAgIH1cblxuICAgICAgICBjYXNlICdNRUVUSU5HX0VWRU5UJzoge1xuICAgICAgICAgIC8vIFNpZGUgUGFuZWwg66a066CI7J20XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2UoeyB0eXBlOiAnTUVFVElOR19FVkVOVCcsIGV2ZW50OiBtZXNzYWdlLmV2ZW50IH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICAvLyDsmKTrsoTroIjsnbQg66a066CI7J20IChzZW5kZXJUYWJJZCDrmJDripQgbWVzc2FnZS50YWJJZClcbiAgICAgICAgICBjb25zdCB0YWJJZCA9IG1lc3NhZ2UudGFiSWQgPz8gc2VuZGVyVGFiSWQ7XG4gICAgICAgICAgaWYgKHRhYklkKSBzZW5kVG9UYWIodGFiSWQsIHsgdHlwZTogJ01FRVRJTkdfRVZFTlQnLCBldmVudDogbWVzc2FnZS5ldmVudCB9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ05PVElPTl9VUERBVEUnOiB7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogJ05PVElPTl9VUERBVEUnLCBzdGF0dXM6IG1lc3NhZ2Uuc3RhdHVzLFxuICAgICAgICAgICAgYWN0aW9uOiBtZXNzYWdlLmFjdGlvbiwgZGV0YWlsOiBtZXNzYWdlLmRldGFpbCxcbiAgICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgY29uc3QgdGFiSWQgPSBtZXNzYWdlLnRhYklkID8/IHNlbmRlclRhYklkO1xuICAgICAgICAgIGlmICh0YWJJZCkgc2VuZFRvVGFiKHRhYklkLCB7XG4gICAgICAgICAgICB0eXBlOiAnTk9USU9OX1VQREFURScsIHN0YXR1czogbWVzc2FnZS5zdGF0dXMsXG4gICAgICAgICAgICBhY3Rpb246IG1lc3NhZ2UuYWN0aW9uLCBkZXRhaWw6IG1lc3NhZ2UuZGV0YWlsLFxuICAgICAgICAgIH0pO1xuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuICAgICAgICB9XG5cbiAgICAgICAgY2FzZSAnTUVFVElOR19QQUdFX0NSRUFURUQnOlxuICAgICAgICAgIC8vIO2MqOuEkOydtCDri6vtmIAg7J6I7Ja064+EIOyeg+yngCDslYrrj4TroZ0gc2Vzc2lvbiBzdG9yYWdl7JeQIOyggOyepVxuICAgICAgICAgIGF3YWl0IGNocm9tZS5zdG9yYWdlLnNlc3Npb24uc2V0KHtcbiAgICAgICAgICAgIG1lZXRpbmdQYWdlSWQ6ICBtZXNzYWdlLnBhZ2VJZCxcbiAgICAgICAgICAgIG1lZXRpbmdQYWdlVXJsOiBtZXNzYWdlLnBhZ2VVcmwsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHtcbiAgICAgICAgICAgIHR5cGU6ICdNRUVUSU5HX1BBR0VfQ1JFQVRFRCcsIHBhZ2VJZDogbWVzc2FnZS5wYWdlSWQsIHBhZ2VVcmw6IG1lc3NhZ2UucGFnZVVybCxcbiAgICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgYnJlYWs7XG5cbiAgICAgICAgY2FzZSAnQ09ORklHX1VQREFURUQnOlxuICAgICAgICAgIGlmIChtZXNzYWdlLmNvbmZpZykge1xuICAgICAgICAgICAgY2hyb21lLnN0b3JhZ2UubG9jYWwuc2V0KHsgd29ya3NwYWNlQ29uZmlnOiBtZXNzYWdlLmNvbmZpZyB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgfVxuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuXG4gICAgICAgIGNhc2UgJ05PVElPTl9QQUdFX0lEJzpcbiAgICAgICAgICBjYWNoZWRQYWdlSWQgPSBtZXNzYWdlLnBhZ2VJZDtcbiAgICAgICAgICBjb25zb2xlLmxvZygnW2JnXSBwYWdlX2lkOicsIGNhY2hlZFBhZ2VJZCwgJ3RhYjonLCBzZW5kZXIudGFiPy5pZCk7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2UoeyB0eXBlOiAnTk9USU9OX1BBR0VfSUQnLCBwYWdlSWQ6IG1lc3NhZ2UucGFnZUlkIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcblxuICAgICAgICBjYXNlICdHRVRfUEFHRV9JRCc6XG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUsIHBhZ2VJZDogY2FjaGVkUGFnZUlkIH0pO1xuICAgICAgICAgIGJyZWFrO1xuXG4gICAgICAgIGRlZmF1bHQ6XG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogYHVua25vd246ICR7bWVzc2FnZS50eXBlfWAgfSk7XG4gICAgICB9XG4gICAgfSkoKTtcbiAgICByZXR1cm4gdHJ1ZTtcbiAgfSk7XG5cbiAgY29uc29sZS5sb2coJ1tiYWNrZ3JvdW5kXSBzdGFydGVkJyk7XG59KTtcbiIsIi8vICNyZWdpb24gc25pcHBldFxuZXhwb3J0IGNvbnN0IGJyb3dzZXIgPSBnbG9iYWxUaGlzLmJyb3dzZXI/LnJ1bnRpbWU/LmlkXG4gID8gZ2xvYmFsVGhpcy5icm93c2VyXG4gIDogZ2xvYmFsVGhpcy5jaHJvbWU7XG4vLyAjZW5kcmVnaW9uIHNuaXBwZXRcbiIsImltcG9ydCB7IGJyb3dzZXIgYXMgYnJvd3NlciQxIH0gZnJvbSBcIkB3eHQtZGV2L2Jyb3dzZXJcIjtcbi8vI3JlZ2lvbiBzcmMvYnJvd3Nlci50c1xuLyoqXG4qIENvbnRhaW5zIHRoZSBgYnJvd3NlcmAgZXhwb3J0IHdoaWNoIHlvdSBzaG91bGQgdXNlIHRvIGFjY2VzcyB0aGUgZXh0ZW5zaW9uXG4qIEFQSXMgaW4geW91ciBwcm9qZWN0OlxuKlxuKiBgYGB0c1xuKiBpbXBvcnQgeyBicm93c2VyIH0gZnJvbSAnd3h0L2Jyb3dzZXInO1xuKlxuKiBicm93c2VyLnJ1bnRpbWUub25JbnN0YWxsZWQuYWRkTGlzdGVuZXIoKCkgPT4ge1xuKiAgIC8vIC4uLlxuKiB9KTtcbiogYGBgXG4qXG4qIEBtb2R1bGUgd3h0L2Jyb3dzZXJcbiovXG5jb25zdCBicm93c2VyID0gYnJvd3NlciQxO1xuLy8jZW5kcmVnaW9uXG5leHBvcnQgeyBicm93c2VyIH07XG4iLCIvLyBzcmMvaW5kZXgudHNcbnZhciBfTWF0Y2hQYXR0ZXJuID0gY2xhc3Mge1xuICBjb25zdHJ1Y3RvcihtYXRjaFBhdHRlcm4pIHtcbiAgICBpZiAobWF0Y2hQYXR0ZXJuID09PSBcIjxhbGxfdXJscz5cIikge1xuICAgICAgdGhpcy5pc0FsbFVybHMgPSB0cnVlO1xuICAgICAgdGhpcy5wcm90b2NvbE1hdGNoZXMgPSBbLi4uX01hdGNoUGF0dGVybi5QUk9UT0NPTFNdO1xuICAgICAgdGhpcy5ob3N0bmFtZU1hdGNoID0gXCIqXCI7XG4gICAgICB0aGlzLnBhdGhuYW1lTWF0Y2ggPSBcIipcIjtcbiAgICB9IGVsc2Uge1xuICAgICAgY29uc3QgZ3JvdXBzID0gLyguKik6XFwvXFwvKC4qPykoXFwvLiopLy5leGVjKG1hdGNoUGF0dGVybik7XG4gICAgICBpZiAoZ3JvdXBzID09IG51bGwpXG4gICAgICAgIHRocm93IG5ldyBJbnZhbGlkTWF0Y2hQYXR0ZXJuKG1hdGNoUGF0dGVybiwgXCJJbmNvcnJlY3QgZm9ybWF0XCIpO1xuICAgICAgY29uc3QgW18sIHByb3RvY29sLCBob3N0bmFtZSwgcGF0aG5hbWVdID0gZ3JvdXBzO1xuICAgICAgdmFsaWRhdGVQcm90b2NvbChtYXRjaFBhdHRlcm4sIHByb3RvY29sKTtcbiAgICAgIHZhbGlkYXRlSG9zdG5hbWUobWF0Y2hQYXR0ZXJuLCBob3N0bmFtZSk7XG4gICAgICB2YWxpZGF0ZVBhdGhuYW1lKG1hdGNoUGF0dGVybiwgcGF0aG5hbWUpO1xuICAgICAgdGhpcy5wcm90b2NvbE1hdGNoZXMgPSBwcm90b2NvbCA9PT0gXCIqXCIgPyBbXCJodHRwXCIsIFwiaHR0cHNcIl0gOiBbcHJvdG9jb2xdO1xuICAgICAgdGhpcy5ob3N0bmFtZU1hdGNoID0gaG9zdG5hbWU7XG4gICAgICB0aGlzLnBhdGhuYW1lTWF0Y2ggPSBwYXRobmFtZTtcbiAgICB9XG4gIH1cbiAgaW5jbHVkZXModXJsKSB7XG4gICAgaWYgKHRoaXMuaXNBbGxVcmxzKVxuICAgICAgcmV0dXJuIHRydWU7XG4gICAgY29uc3QgdSA9IHR5cGVvZiB1cmwgPT09IFwic3RyaW5nXCIgPyBuZXcgVVJMKHVybCkgOiB1cmwgaW5zdGFuY2VvZiBMb2NhdGlvbiA/IG5ldyBVUkwodXJsLmhyZWYpIDogdXJsO1xuICAgIHJldHVybiAhIXRoaXMucHJvdG9jb2xNYXRjaGVzLmZpbmQoKHByb3RvY29sKSA9PiB7XG4gICAgICBpZiAocHJvdG9jb2wgPT09IFwiaHR0cFwiKVxuICAgICAgICByZXR1cm4gdGhpcy5pc0h0dHBNYXRjaCh1KTtcbiAgICAgIGlmIChwcm90b2NvbCA9PT0gXCJodHRwc1wiKVxuICAgICAgICByZXR1cm4gdGhpcy5pc0h0dHBzTWF0Y2godSk7XG4gICAgICBpZiAocHJvdG9jb2wgPT09IFwiZmlsZVwiKVxuICAgICAgICByZXR1cm4gdGhpcy5pc0ZpbGVNYXRjaCh1KTtcbiAgICAgIGlmIChwcm90b2NvbCA9PT0gXCJmdHBcIilcbiAgICAgICAgcmV0dXJuIHRoaXMuaXNGdHBNYXRjaCh1KTtcbiAgICAgIGlmIChwcm90b2NvbCA9PT0gXCJ1cm5cIilcbiAgICAgICAgcmV0dXJuIHRoaXMuaXNVcm5NYXRjaCh1KTtcbiAgICB9KTtcbiAgfVxuICBpc0h0dHBNYXRjaCh1cmwpIHtcbiAgICByZXR1cm4gdXJsLnByb3RvY29sID09PSBcImh0dHA6XCIgJiYgdGhpcy5pc0hvc3RQYXRoTWF0Y2godXJsKTtcbiAgfVxuICBpc0h0dHBzTWF0Y2godXJsKSB7XG4gICAgcmV0dXJuIHVybC5wcm90b2NvbCA9PT0gXCJodHRwczpcIiAmJiB0aGlzLmlzSG9zdFBhdGhNYXRjaCh1cmwpO1xuICB9XG4gIGlzSG9zdFBhdGhNYXRjaCh1cmwpIHtcbiAgICBpZiAoIXRoaXMuaG9zdG5hbWVNYXRjaCB8fCAhdGhpcy5wYXRobmFtZU1hdGNoKVxuICAgICAgcmV0dXJuIGZhbHNlO1xuICAgIGNvbnN0IGhvc3RuYW1lTWF0Y2hSZWdleHMgPSBbXG4gICAgICB0aGlzLmNvbnZlcnRQYXR0ZXJuVG9SZWdleCh0aGlzLmhvc3RuYW1lTWF0Y2gpLFxuICAgICAgdGhpcy5jb252ZXJ0UGF0dGVyblRvUmVnZXgodGhpcy5ob3N0bmFtZU1hdGNoLnJlcGxhY2UoL15cXCpcXC4vLCBcIlwiKSlcbiAgICBdO1xuICAgIGNvbnN0IHBhdGhuYW1lTWF0Y2hSZWdleCA9IHRoaXMuY29udmVydFBhdHRlcm5Ub1JlZ2V4KHRoaXMucGF0aG5hbWVNYXRjaCk7XG4gICAgcmV0dXJuICEhaG9zdG5hbWVNYXRjaFJlZ2V4cy5maW5kKChyZWdleCkgPT4gcmVnZXgudGVzdCh1cmwuaG9zdG5hbWUpKSAmJiBwYXRobmFtZU1hdGNoUmVnZXgudGVzdCh1cmwucGF0aG5hbWUpO1xuICB9XG4gIGlzRmlsZU1hdGNoKHVybCkge1xuICAgIHRocm93IEVycm9yKFwiTm90IGltcGxlbWVudGVkOiBmaWxlOi8vIHBhdHRlcm4gbWF0Y2hpbmcuIE9wZW4gYSBQUiB0byBhZGQgc3VwcG9ydFwiKTtcbiAgfVxuICBpc0Z0cE1hdGNoKHVybCkge1xuICAgIHRocm93IEVycm9yKFwiTm90IGltcGxlbWVudGVkOiBmdHA6Ly8gcGF0dGVybiBtYXRjaGluZy4gT3BlbiBhIFBSIHRvIGFkZCBzdXBwb3J0XCIpO1xuICB9XG4gIGlzVXJuTWF0Y2godXJsKSB7XG4gICAgdGhyb3cgRXJyb3IoXCJOb3QgaW1wbGVtZW50ZWQ6IHVybjovLyBwYXR0ZXJuIG1hdGNoaW5nLiBPcGVuIGEgUFIgdG8gYWRkIHN1cHBvcnRcIik7XG4gIH1cbiAgY29udmVydFBhdHRlcm5Ub1JlZ2V4KHBhdHRlcm4pIHtcbiAgICBjb25zdCBlc2NhcGVkID0gdGhpcy5lc2NhcGVGb3JSZWdleChwYXR0ZXJuKTtcbiAgICBjb25zdCBzdGFyc1JlcGxhY2VkID0gZXNjYXBlZC5yZXBsYWNlKC9cXFxcXFwqL2csIFwiLipcIik7XG4gICAgcmV0dXJuIFJlZ0V4cChgXiR7c3RhcnNSZXBsYWNlZH0kYCk7XG4gIH1cbiAgZXNjYXBlRm9yUmVnZXgoc3RyaW5nKSB7XG4gICAgcmV0dXJuIHN0cmluZy5yZXBsYWNlKC9bLiorP14ke30oKXxbXFxdXFxcXF0vZywgXCJcXFxcJCZcIik7XG4gIH1cbn07XG52YXIgTWF0Y2hQYXR0ZXJuID0gX01hdGNoUGF0dGVybjtcbk1hdGNoUGF0dGVybi5QUk9UT0NPTFMgPSBbXCJodHRwXCIsIFwiaHR0cHNcIiwgXCJmaWxlXCIsIFwiZnRwXCIsIFwidXJuXCJdO1xudmFyIEludmFsaWRNYXRjaFBhdHRlcm4gPSBjbGFzcyBleHRlbmRzIEVycm9yIHtcbiAgY29uc3RydWN0b3IobWF0Y2hQYXR0ZXJuLCByZWFzb24pIHtcbiAgICBzdXBlcihgSW52YWxpZCBtYXRjaCBwYXR0ZXJuIFwiJHttYXRjaFBhdHRlcm59XCI6ICR7cmVhc29ufWApO1xuICB9XG59O1xuZnVuY3Rpb24gdmFsaWRhdGVQcm90b2NvbChtYXRjaFBhdHRlcm4sIHByb3RvY29sKSB7XG4gIGlmICghTWF0Y2hQYXR0ZXJuLlBST1RPQ09MUy5pbmNsdWRlcyhwcm90b2NvbCkgJiYgcHJvdG9jb2wgIT09IFwiKlwiKVxuICAgIHRocm93IG5ldyBJbnZhbGlkTWF0Y2hQYXR0ZXJuKFxuICAgICAgbWF0Y2hQYXR0ZXJuLFxuICAgICAgYCR7cHJvdG9jb2x9IG5vdCBhIHZhbGlkIHByb3RvY29sICgke01hdGNoUGF0dGVybi5QUk9UT0NPTFMuam9pbihcIiwgXCIpfSlgXG4gICAgKTtcbn1cbmZ1bmN0aW9uIHZhbGlkYXRlSG9zdG5hbWUobWF0Y2hQYXR0ZXJuLCBob3N0bmFtZSkge1xuICBpZiAoaG9zdG5hbWUuaW5jbHVkZXMoXCI6XCIpKVxuICAgIHRocm93IG5ldyBJbnZhbGlkTWF0Y2hQYXR0ZXJuKG1hdGNoUGF0dGVybiwgYEhvc3RuYW1lIGNhbm5vdCBpbmNsdWRlIGEgcG9ydGApO1xuICBpZiAoaG9zdG5hbWUuaW5jbHVkZXMoXCIqXCIpICYmIGhvc3RuYW1lLmxlbmd0aCA+IDEgJiYgIWhvc3RuYW1lLnN0YXJ0c1dpdGgoXCIqLlwiKSlcbiAgICB0aHJvdyBuZXcgSW52YWxpZE1hdGNoUGF0dGVybihcbiAgICAgIG1hdGNoUGF0dGVybixcbiAgICAgIGBJZiB1c2luZyBhIHdpbGRjYXJkICgqKSwgaXQgbXVzdCBnbyBhdCB0aGUgc3RhcnQgb2YgdGhlIGhvc3RuYW1lYFxuICAgICk7XG59XG5mdW5jdGlvbiB2YWxpZGF0ZVBhdGhuYW1lKG1hdGNoUGF0dGVybiwgcGF0aG5hbWUpIHtcbiAgcmV0dXJuO1xufVxuZXhwb3J0IHtcbiAgSW52YWxpZE1hdGNoUGF0dGVybixcbiAgTWF0Y2hQYXR0ZXJuXG59O1xuIl0sIm5hbWVzIjpbIndzIiwiX2EiLCJfYiIsImJyb3dzZXIiXSwibWFwcGluZ3MiOiI7OztBQUNBLFdBQVMsaUJBQWlCLEtBQUs7QUFDOUIsUUFBSSxPQUFPLFFBQVEsT0FBTyxRQUFRLFdBQVksUUFBTyxFQUFFLE1BQU0sSUFBRztBQUNoRSxXQUFPO0FBQUEsRUFDUjtBQ0RBLFdBQVMscUJBQXFCO0FBQzVCLFFBQUssV0FBNkMsZ0JBQWlCO0FBQ2xFLGVBQTZDLGtCQUFrQjtBQUVoRSxVQUFNLFNBQVM7QUFDZixVQUFNLGNBQWM7QUFDcEIsVUFBTSxXQUFXO0FBQ2pCLFVBQU0saUJBQWlCO0FBQUEsTUFDckI7QUFBQSxNQUNBO0FBQUEsTUFDQTtBQUFBLE1BQ0E7QUFBQSxNQUNBO0FBQUEsTUFDQTtBQUFBLE1BQ0E7QUFBQSxNQUNBO0FBQUEsTUFDQTtBQUFBLE1BQ0E7QUFBQSxNQUNBO0FBQUEsTUFDQTtBQUFBLE1BQ0E7QUFBQSxNQUNBO0FBQUEsTUFDQTtBQUFBLElBQUEsRUFDQSxLQUFLLElBQUk7QUFFWCxRQUFJLGNBQWtDO0FBQ3RDLFFBQUksZUFBb0M7QUFDeEMsUUFBSUEsTUFBdUI7QUFDM0IsUUFBSSxhQUFvRDtBQUN4RCxRQUFJLFlBQTBCLENBQUE7QUFDOUIsUUFBSSxpQkFBc0M7QUFFMUMsbUJBQWUsZUFBZSxpQkFBMEM7QUFDckUsaUJBQWlELHNCQUFzQixtQkFBbUI7QUFDM0YsVUFBSSxZQUFhO0FBQ2pCLG9CQUFjLE1BQU0sVUFBVSxhQUFhLGFBQWE7QUFBQSxRQUN0RCxPQUFPLEVBQUUsY0FBYyxHQUFHLGtCQUFrQixNQUFNLGtCQUFrQixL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QUFNLE1BQU0scUVBQXFFO0FBQUEsSUFDbkY7QUFBQSxJQUNBLFdBQVcsS0FBSztBQUNkLFlBQU0sTUFBTSxvRUFBb0U7QUFBQSxJQUNsRjtBQUFBLElBQ0EsV0FBVyxLQUFLO0FBQ2QsWUFBTSxNQUFNLG9FQUFvRTtBQUFBLElBQ2xGO0FBQUEsSUFDQSxzQkFBc0IsU0FBUztBQUM3QixZQUFNLFVBQVUsS0FBSyxlQUFlLE9BQU87QUFDM0MsWUFBTSxnQkFBZ0IsUUFBUSxRQUFRLFNBQVMsSUFBSTtBQUNuRCxhQUFPLE9BQU8sSUFBSSxhQUFhLEdBQUc7QUFBQSxJQUNwQztBQUFBLElBQ0EsZUFBZSxRQUFRO0FBQ3JCLGFBQU8sT0FBTyxRQUFRLHVCQUF1QixNQUFNO0FBQUEsSUFDckQ7QUFBQSxFQUNGO0FBQ0EsTUFBSSxlQUFlO0FBQ25CLGVBQWEsWUFBWSxDQUFDLFFBQVEsU0FBUyxRQUFRLE9BQU8sS0FBSztBQUMvRCxNQUFJLHNCQUFzQixjQUFjLE1BQU07QUFBQSxJQUM1QyxZQUFZLGNBQWMsUUFBUTtBQUNoQyxZQUFNLDBCQUEwQixZQUFZLE1BQU0sTUFBTSxFQUFFO0FBQUEsSUFDNUQ7QUFBQSxFQUNGO0FBQ0EsV0FBUyxpQkFBaUIsY0FBYyxVQUFVO0FBQ2hELFFBQUksQ0FBQyxhQUFhLFVBQVUsU0FBUyxRQUFRLEtBQUssYUFBYTtBQUM3RCxZQUFNLElBQUk7QUFBQSxRQUNSO0FBQUEsUUFDQSxHQUFHLFFBQVEsMEJBQTBCLGFBQWEsVUFBVSxLQUFLLElBQUksQ0FBQztBQUFBLE1BQzVFO0FBQUEsRUFDQTtBQUNBLFdBQVMsaUJBQWlCLGNBQWMsVUFBVTtBQUNoRCxRQUFJLFNBQVMsU0FBUyxHQUFHO0FBQ3ZCLFlBQU0sSUFBSSxvQkFBb0IsY0FBYyxnQ0FBZ0M7QUFDOUUsUUFBSSxTQUFTLFNBQVMsR0FBRyxLQUFLLFNBQVMsU0FBUyxLQUFLLENBQUMsU0FBUyxXQUFXLElBQUk7QUFDNUUsWUFBTSxJQUFJO0FBQUEsUUFDUjtBQUFBLFFBQ0E7QUFBQSxNQUNOO0FBQUEsRUFDQTs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7OyIsInhfZ29vZ2xlX2lnbm9yZUxpc3QiOlswLDIsMyw0XX0=
