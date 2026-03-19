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
      if (msg.type === "COMMAND_CANCEL") {
        if (ws2 && ws2.readyState === WebSocket.OPEN) {
          ws2.send(JSON.stringify({ type: "command_cancel", commandId: msg.commandId }));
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
          case "VOICE_COMMAND": {
            const tabId = message.tabId ?? senderTabId;
            if (tabId) sendToTab(tabId, {
              type: "VOICE_COMMAND",
              commandId: message.commandId,
              command: message.command,
              originalText: message.originalText
            });
            chrome.runtime.sendMessage({
              type: "VOICE_COMMAND",
              commandId: message.commandId,
              command: message.command,
              originalText: message.originalText
            }).catch(() => {
            });
            sendResponse({ ok: true });
            break;
          }
          case "EXECUTE_COMMAND": {
            const tabId = message.tabId ?? senderTabId;
            if (tabId) sendToTab(tabId, { type: "EXECUTE_COMMAND", commandId: message.commandId, command: message.command });
            sendResponse({ ok: true });
            break;
          }
          case "COMMAND_CANCEL": {
            const tabId = message.tabId ?? senderTabId;
            if (tabId) sendToTab(tabId, { type: "COMMAND_CANCEL", commandId: message.commandId });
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
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiYmFja2dyb3VuZC5qcyIsInNvdXJjZXMiOlsiLi4vLi4vLi4vLi4vbm9kZV9tb2R1bGVzLy5wbnBtL3d4dEAwLjIwLjE5X0B0eXBlcytub2RlQDIyLjE5LjE1X2ppdGlAMi42LjFfbGlnaHRuaW5nY3NzQDEuMzIuMF9yb2xsdXBANC41OS4wX3RzeEA0LjIxLjAvbm9kZV9tb2R1bGVzL3d4dC9kaXN0L3V0aWxzL2RlZmluZS1iYWNrZ3JvdW5kLm1qcyIsIi4uLy4uL2VudHJ5cG9pbnRzL2JhY2tncm91bmQvaW5kZXgudHMiLCIuLi8uLi8uLi8uLi9ub2RlX21vZHVsZXMvLnBucG0vQHd4dC1kZXYrYnJvd3NlckAwLjEuMzgvbm9kZV9tb2R1bGVzL0B3eHQtZGV2L2Jyb3dzZXIvc3JjL2luZGV4Lm1qcyIsIi4uLy4uLy4uLy4uL25vZGVfbW9kdWxlcy8ucG5wbS93eHRAMC4yMC4xOV9AdHlwZXMrbm9kZUAyMi4xOS4xNV9qaXRpQDIuNi4xX2xpZ2h0bmluZ2Nzc0AxLjMyLjBfcm9sbHVwQDQuNTkuMF90c3hANC4yMS4wL25vZGVfbW9kdWxlcy93eHQvZGlzdC9icm93c2VyLm1qcyIsIi4uLy4uLy4uLy4uL25vZGVfbW9kdWxlcy8ucG5wbS9Ad2ViZXh0LWNvcmUrbWF0Y2gtcGF0dGVybnNAMS4wLjMvbm9kZV9tb2R1bGVzL0B3ZWJleHQtY29yZS9tYXRjaC1wYXR0ZXJucy9saWIvaW5kZXguanMiXSwic291cmNlc0NvbnRlbnQiOlsiLy8jcmVnaW9uIHNyYy91dGlscy9kZWZpbmUtYmFja2dyb3VuZC50c1xuZnVuY3Rpb24gZGVmaW5lQmFja2dyb3VuZChhcmcpIHtcblx0aWYgKGFyZyA9PSBudWxsIHx8IHR5cGVvZiBhcmcgPT09IFwiZnVuY3Rpb25cIikgcmV0dXJuIHsgbWFpbjogYXJnIH07XG5cdHJldHVybiBhcmc7XG59XG4vLyNlbmRyZWdpb25cbmV4cG9ydCB7IGRlZmluZUJhY2tncm91bmQgfTtcbiIsImltcG9ydCB7IGRlZmluZUJhY2tncm91bmQgfSBmcm9tICd3eHQvdXRpbHMvZGVmaW5lLWJhY2tncm91bmQnO1xuXG4vLyDilIDilIAg7YOt7JeQIOyjvOyehe2VoCDroIjsvZTrjZQgKHNlbGYtY29udGFpbmVkKSDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIBcbmZ1bmN0aW9uIHNldHVwUmVjb3JkZXJJblRhYigpIHtcbiAgaWYgKChnbG9iYWxUaGlzIGFzIHsgX19yZWNvcmRlclJlYWR5PzogYm9vbGVhbiB9KS5fX3JlY29yZGVyUmVhZHkpIHJldHVybjtcbiAgKGdsb2JhbFRoaXMgYXMgeyBfX3JlY29yZGVyUmVhZHk/OiBib29sZWFuIH0pLl9fcmVjb3JkZXJSZWFkeSA9IHRydWU7XG5cbiAgY29uc3QgV1NfVVJMID0gJ3dzOi8vbG9jYWxob3N0OjMwMDEnO1xuICBjb25zdCBTQU1QTEVfUkFURSA9IDE2MDAwO1xuICBjb25zdCBGTFVTSF9NUyA9IDI1MDtcbiAgY29uc3QgUFJPQ0VTU09SX0NPREUgPSBbXG4gICAgJ2NsYXNzIEF1ZGlvUHJvY2Vzc29yIGV4dGVuZHMgQXVkaW9Xb3JrbGV0UHJvY2Vzc29yIHsnLFxuICAgICcgIHByb2Nlc3MoaW5wdXRzKSB7JyxcbiAgICAnICAgIGNvbnN0IGNoID0gaW5wdXRzWzBdPy5bMF07JyxcbiAgICAnICAgIGlmIChjaCkgeycsXG4gICAgJyAgICAgIGNvbnN0IGkxNiA9IG5ldyBJbnQxNkFycmF5KGNoLmxlbmd0aCk7JyxcbiAgICAnICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjaC5sZW5ndGg7IGkrKykgeycsXG4gICAgJyAgICAgICAgY29uc3QgcyA9IE1hdGgubWF4KC0xLCBNYXRoLm1pbigxLCBjaFtpXSkpOycsXG4gICAgJyAgICAgICAgaTE2W2ldID0gcyA8IDAgPyBzICogMHg4MDAwIDogcyAqIDB4N0ZGRjsnLFxuICAgICcgICAgICB9JyxcbiAgICAnICAgICAgdGhpcy5wb3J0LnBvc3RNZXNzYWdlKGkxNi5idWZmZXIsIFtpMTYuYnVmZmVyXSk7JyxcbiAgICAnICAgIH0nLFxuICAgICcgICAgcmV0dXJuIHRydWU7JyxcbiAgICAnICB9JyxcbiAgICAnfScsXG4gICAgXCJyZWdpc3RlclByb2Nlc3NvcignYXVkaW8tcHJvY2Vzc29yJywgQXVkaW9Qcm9jZXNzb3IpO1wiLFxuICBdLmpvaW4oJ1xcbicpO1xuXG4gIGxldCBtZWRpYVN0cmVhbTogTWVkaWFTdHJlYW0gfCBudWxsID0gbnVsbDtcbiAgbGV0IGF1ZGlvQ29udGV4dDogQXVkaW9Db250ZXh0IHwgbnVsbCA9IG51bGw7XG4gIGxldCB3czogV2ViU29ja2V0IHwgbnVsbCA9IG51bGw7XG4gIGxldCBmbHVzaFRpbWVyOiBSZXR1cm5UeXBlPHR5cGVvZiBzZXRJbnRlcnZhbD4gfCBudWxsID0gbnVsbDtcbiAgbGV0IHBjbUJ1ZmZlcjogSW50MTZBcnJheVtdID0gW107XG4gIGxldCBjYXB0dXJlQ2xlYW51cDogKCgpID0+IHZvaWQpIHwgbnVsbCA9IG51bGw7XG5cbiAgYXN5bmMgZnVuY3Rpb24gc3RhcnRSZWNvcmRpbmcod29ya3NwYWNlQ29uZmlnPzogdW5rbm93bik6IFByb21pc2U8dm9pZD4ge1xuICAgIChnbG9iYWxUaGlzIGFzIHsgX193c1dvcmtzcGFjZUNvbmZpZz86IHVua25vd24gfSkuX193c1dvcmtzcGFjZUNvbmZpZyA9IHdvcmtzcGFjZUNvbmZpZyA/PyBudWxsO1xuICAgIGlmIChtZWRpYVN0cmVhbSkgcmV0dXJuO1xuICAgIG1lZGlhU3RyZWFtID0gYXdhaXQgbmF2aWdhdG9yLm1lZGlhRGV2aWNlcy5nZXRVc2VyTWVkaWEoe1xuICAgICAgYXVkaW86IHsgY2hhbm5lbENvdW50OiAxLCBlY2hvQ2FuY2VsbGF0aW9uOiB0cnVlLCBub2lzZVN1cHByZXNzaW9uOiB0cnVlIH0sXG4gICAgfSk7XG4gICAgYXVkaW9Db250ZXh0ID0gbmV3IEF1ZGlvQ29udGV4dCh7IHNhbXBsZVJhdGU6IFNBTVBMRV9SQVRFIH0pO1xuICAgIGNvbnN0IHNvdXJjZSA9IGF1ZGlvQ29udGV4dC5jcmVhdGVNZWRpYVN0cmVhbVNvdXJjZShtZWRpYVN0cmVhbSk7XG5cbiAgICB0cnkge1xuICAgICAgY29uc3QgYmxvYiA9IG5ldyBCbG9iKFtQUk9DRVNTT1JfQ09ERV0sIHsgdHlwZTogJ2FwcGxpY2F0aW9uL2phdmFzY3JpcHQnIH0pO1xuICAgICAgY29uc3QgYmxvYlVybCA9IFVSTC5jcmVhdGVPYmplY3RVUkwoYmxvYik7XG4gICAgICBhd2FpdCBhdWRpb0NvbnRleHQuYXVkaW9Xb3JrbGV0LmFkZE1vZHVsZShibG9iVXJsKTtcbiAgICAgIFVSTC5yZXZva2VPYmplY3RVUkwoYmxvYlVybCk7XG4gICAgICBjb25zdCB3b3JrbGV0ID0gbmV3IEF1ZGlvV29ya2xldE5vZGUoYXVkaW9Db250ZXh0LCAnYXVkaW8tcHJvY2Vzc29yJyk7XG4gICAgICB3b3JrbGV0LnBvcnQub25tZXNzYWdlID0gKGU6IE1lc3NhZ2VFdmVudDxBcnJheUJ1ZmZlcj4pID0+IHBjbUJ1ZmZlci5wdXNoKG5ldyBJbnQxNkFycmF5KGUuZGF0YSkpO1xuICAgICAgc291cmNlLmNvbm5lY3Qod29ya2xldCk7XG4gICAgICBjYXB0dXJlQ2xlYW51cCA9ICgpID0+IHsgc291cmNlLmRpc2Nvbm5lY3QoKTsgd29ya2xldC5kaXNjb25uZWN0KCk7IH07XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBlc2xpbnQtZGlzYWJsZS1uZXh0LWxpbmUgQHR5cGVzY3JpcHQtZXNsaW50L25vLWRlcHJlY2F0ZWRcbiAgICAgIGNvbnN0IHByb2MgPSBhdWRpb0NvbnRleHQuY3JlYXRlU2NyaXB0UHJvY2Vzc29yKDQwOTYsIDEsIDEpO1xuICAgICAgcHJvYy5vbmF1ZGlvcHJvY2VzcyA9IChlOiBBdWRpb1Byb2Nlc3NpbmdFdmVudCkgPT4ge1xuICAgICAgICBjb25zdCBmMzIgPSBlLmlucHV0QnVmZmVyLmdldENoYW5uZWxEYXRhKDApO1xuICAgICAgICBjb25zdCBpMTYgPSBuZXcgSW50MTZBcnJheShmMzIubGVuZ3RoKTtcbiAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBmMzIubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgICBjb25zdCBzID0gTWF0aC5tYXgoLTEsIE1hdGgubWluKDEsIGYzMltpXSkpO1xuICAgICAgICAgIGkxNltpXSA9IHMgPCAwID8gcyAqIDB4ODAwMCA6IHMgKiAweDdGRkY7XG4gICAgICAgIH1cbiAgICAgICAgcGNtQnVmZmVyLnB1c2goaTE2KTtcbiAgICAgIH07XG4gICAgICBjb25zdCBzaWxlbnQgPSBhdWRpb0NvbnRleHQuY3JlYXRlR2FpbigpO1xuICAgICAgc2lsZW50LmdhaW4udmFsdWUgPSAwO1xuICAgICAgc291cmNlLmNvbm5lY3QocHJvYyk7IHByb2MuY29ubmVjdChzaWxlbnQpOyBzaWxlbnQuY29ubmVjdChhdWRpb0NvbnRleHQuZGVzdGluYXRpb24pO1xuICAgICAgY2FwdHVyZUNsZWFudXAgPSAoKSA9PiB7IHNvdXJjZS5kaXNjb25uZWN0KCk7IHByb2MuZGlzY29ubmVjdCgpOyBzaWxlbnQuZGlzY29ubmVjdCgpOyB9O1xuICAgIH1cblxuICAgIHdzID0gbmV3IFdlYlNvY2tldChXU19VUkwpO1xuICAgIHdzLmJpbmFyeVR5cGUgPSAnYXJyYXlidWZmZXInO1xuICAgIHdzLm9ub3BlbiA9ICgpID0+IHtcbiAgICAgIGZsdXNoVGltZXIgPSBzZXRJbnRlcnZhbCgoKSA9PiB7XG4gICAgICAgIGlmICghd3MgfHwgd3MucmVhZHlTdGF0ZSAhPT0gV2ViU29ja2V0Lk9QRU4gfHwgIXBjbUJ1ZmZlci5sZW5ndGgpIHJldHVybjtcbiAgICAgICAgY29uc3QgdG90YWwgPSBwY21CdWZmZXIucmVkdWNlKChzLCBiKSA9PiBzICsgYi5sZW5ndGgsIDApO1xuICAgICAgICBjb25zdCBvdXQgPSBuZXcgSW50MTZBcnJheSh0b3RhbCk7XG4gICAgICAgIGxldCBvZmYgPSAwO1xuICAgICAgICBmb3IgKGNvbnN0IGMgb2YgcGNtQnVmZmVyKSB7IG91dC5zZXQoYywgb2ZmKTsgb2ZmICs9IGMubGVuZ3RoOyB9XG4gICAgICAgIHBjbUJ1ZmZlciA9IFtdO1xuICAgICAgICB3cy5zZW5kKG91dC5idWZmZXIpO1xuICAgICAgfSwgRkxVU0hfTVMpO1xuXG4gICAgICAvLyDsm4ztgazsiqTtjpjsnbTsiqQg7ISk7KCV7J2EIOyEnOuyhOyXkCDsoITri6wgKO2ajOydmOuhnSDtjpjsnbTsp4Ag7IOd7ISxIO2KuOumrOqxsClcbiAgICAgIGlmICgoZ2xvYmFsVGhpcyBhcyB7IF9fd3NXb3Jrc3BhY2VDb25maWc/OiB1bmtub3duIH0pLl9fd3NXb3Jrc3BhY2VDb25maWcpIHtcbiAgICAgICAgLy8gZXNsaW50LWRpc2FibGUtbmV4dC1saW5lIEB0eXBlc2NyaXB0LWVzbGludC9uby1ub24tbnVsbC1hc3NlcnRpb25cbiAgICAgICAgd3MhLnNlbmQoSlNPTi5zdHJpbmdpZnkoe1xuICAgICAgICAgIHR5cGU6ICAgJ3dvcmtzcGFjZV9jb25maWcnLFxuICAgICAgICAgIGNvbmZpZzogKGdsb2JhbFRoaXMgYXMgeyBfX3dzV29ya3NwYWNlQ29uZmlnPzogdW5rbm93biB9KS5fX3dzV29ya3NwYWNlQ29uZmlnLFxuICAgICAgICB9KSk7XG4gICAgICB9XG4gICAgfTtcbiAgICB3cy5vbm1lc3NhZ2UgPSAoZTogTWVzc2FnZUV2ZW50KSA9PiB7XG4gICAgICBpZiAodHlwZW9mIGUuZGF0YSAhPT0gJ3N0cmluZycpIHJldHVybjtcbiAgICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IG1zZyA9IEpTT04ucGFyc2UoZS5kYXRhKSBhcyB7XG4gICAgICAgICAgdHlwZTogc3RyaW5nOyBpc19maW5hbD86IGJvb2xlYW47IHNwZWFrZXI/OiBudW1iZXI7XG4gICAgICAgICAgdGV4dD86IHN0cmluZzsgdGltZXN0YW1wPzogbnVtYmVyOyBjb25maWRlbmNlPzogbnVtYmVyO1xuICAgICAgICAgIGV2ZW50PzogdW5rbm93bjsgY29uZmlnPzogdW5rbm93bjsgY29tbWFuZD86IHVua25vd247IG9yaWdpbmFsVGV4dD86IHN0cmluZztcbiAgICAgICAgICBjb21tYW5kSWQ/OiBzdHJpbmc7XG4gICAgICAgICAgc3RhdHVzPzogc3RyaW5nOyBhY3Rpb24/OiBzdHJpbmc7IGRldGFpbD86IHN0cmluZztcbiAgICAgICAgICBwYWdlSWQ/OiBzdHJpbmc7IHBhZ2VVcmw/OiBzdHJpbmc7XG4gICAgICAgICAgb2s/OiBib29sZWFuOyBjb21tYW5kVHlwZT86IHN0cmluZzsgc3VtbWFyeT86IHN0cmluZzsgZXJyb3I/OiBzdHJpbmc7XG4gICAgICAgIH07XG4gICAgICAgIGlmIChtc2cudHlwZSA9PT0gJ3RyYW5zY3JpcHQnICYmIG1zZy50ZXh0KSB7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogJ1RSQU5TQ1JJUFQnLFxuICAgICAgICAgICAgaXNGaW5hbDogbXNnLmlzX2ZpbmFsID8/IGZhbHNlLFxuICAgICAgICAgICAgc3BlYWtlcjogbXNnLnNwZWFrZXIgPz8gMCxcbiAgICAgICAgICAgIHRleHQ6IG1zZy50ZXh0LFxuICAgICAgICAgICAgdGltZXN0YW1wOiBtc2cudGltZXN0YW1wID8/IDAsXG4gICAgICAgICAgICBjb25maWRlbmNlOiBtc2cuY29uZmlkZW5jZSA/PyAwLFxuICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgfSBlbHNlIGlmIChtc2cudHlwZSA9PT0gJ21lZXRpbmdfZXZlbnQnICYmIG1zZy5ldmVudCkge1xuICAgICAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHtcbiAgICAgICAgICAgIHR5cGU6ICdNRUVUSU5HX0VWRU5UJyxcbiAgICAgICAgICAgIGV2ZW50OiBtc2cuZXZlbnQsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICB9IGVsc2UgaWYgKG1zZy50eXBlID09PSAndm9pY2VfY29tbWFuZCcgJiYgbXNnLmNvbW1hbmQpIHtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAgICAgICAgICdWT0lDRV9DT01NQU5EJyxcbiAgICAgICAgICAgIGNvbW1hbmRJZDogICAgbXNnLmNvbW1hbmRJZCxcbiAgICAgICAgICAgIGNvbW1hbmQ6ICAgICAgbXNnLmNvbW1hbmQsXG4gICAgICAgICAgICBvcmlnaW5hbFRleHQ6IG1zZy5vcmlnaW5hbFRleHQgPz8gJycsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICB9IGVsc2UgaWYgKG1zZy50eXBlID09PSAnY29tbWFuZF9yZXN1bHQnKSB7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogICAgICAgICdDT01NQU5EX1JFU1VMVCcsXG4gICAgICAgICAgICBjb21tYW5kSWQ6ICAgKG1zZyBhcyB7IGNvbW1hbmRJZD86IHN0cmluZyB9KS5jb21tYW5kSWQsXG4gICAgICAgICAgICBvazogICAgICAgICAgbXNnLm9rID8/IGZhbHNlLFxuICAgICAgICAgICAgY29tbWFuZFR5cGU6IG1zZy5jb21tYW5kVHlwZSxcbiAgICAgICAgICAgIHN1bW1hcnk6ICAgICBtc2cuc3VtbWFyeSxcbiAgICAgICAgICAgIGVycm9yOiAgICAgICBtc2cuZXJyb3IsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICB9IGVsc2UgaWYgKG1zZy50eXBlID09PSAnbm90aW9uX3VwZGF0ZScpIHtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAgICdOT1RJT05fVVBEQVRFJyxcbiAgICAgICAgICAgIHN0YXR1czogbXNnLnN0YXR1cyxcbiAgICAgICAgICAgIGFjdGlvbjogbXNnLmFjdGlvbixcbiAgICAgICAgICAgIGRldGFpbDogbXNnLmRldGFpbCxcbiAgICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgIH0gZWxzZSBpZiAobXNnLnR5cGUgPT09ICdtZWV0aW5nX3BhZ2VfY3JlYXRlZCcpIHtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAgICAnTUVFVElOR19QQUdFX0NSRUFURUQnLFxuICAgICAgICAgICAgcGFnZUlkOiAgbXNnLnBhZ2VJZCxcbiAgICAgICAgICAgIHBhZ2VVcmw6IG1zZy5wYWdlVXJsLFxuICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgfSBlbHNlIGlmIChtc2cudHlwZSA9PT0gJ2NvbmZpZ191cGRhdGVkJyAmJiBtc2cuY29uZmlnKSB7XG4gICAgICAgICAgLy8g7ISc67KE7JeQ7IScIGF1dG8tY3JlYXRl65CcIERCIElE66W8IGNocm9tZS5zdG9yYWdl7JeQIOyggOyepVxuICAgICAgICAgIGNocm9tZS5zdG9yYWdlLmxvY2FsLnNldCh7IHdvcmtzcGFjZUNvbmZpZzogbXNnLmNvbmZpZyB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogICAnQ09ORklHX1VQREFURUQnLFxuICAgICAgICAgICAgY29uZmlnOiBtc2cuY29uZmlnLFxuICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgfVxuICAgICAgfSBjYXRjaCB7IC8qKi8gfVxuICAgIH07XG4gICAgd3Mub25lcnJvciA9ICgpID0+IHtcbiAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHsgdHlwZTogJ1JFQ09SRElOR19FUlJPUicsIGVycm9yOiAn7ISc67KEIOyXsOqysCDsi6TtjKggKHdzOi8vbG9jYWxob3N0OjMwMDEpJyB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICBzdG9wUmVjb3JkaW5nKCk7XG4gICAgfTtcbiAgICB3cy5vbmNsb3NlID0gKGV2OiBDbG9zZUV2ZW50KSA9PiB7XG4gICAgICBpZiAoZXYuY29kZSAhPT0gMTAwMCAmJiBtZWRpYVN0cmVhbSkge1xuICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdSRUNPUkRJTkdfRVJST1InLCBlcnJvcjogJ+yEnOuyhCDsl7DqsrDsnbQg64GK7Ja07KGM7Iq164uI64ukLicgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgfVxuICAgICAgc3RvcFJlY29yZGluZygpO1xuICAgIH07XG4gIH1cblxuICBmdW5jdGlvbiBzdG9wUmVjb3JkaW5nKCkge1xuICAgIGlmIChmbHVzaFRpbWVyKSB7IGNsZWFySW50ZXJ2YWwoZmx1c2hUaW1lcik7IGZsdXNoVGltZXIgPSBudWxsOyB9XG4gICAgY2FwdHVyZUNsZWFudXA/LigpOyBjYXB0dXJlQ2xlYW51cCA9IG51bGw7XG4gICAgbWVkaWFTdHJlYW0/LmdldFRyYWNrcygpLmZvckVhY2godCA9PiB0LnN0b3AoKSk7IG1lZGlhU3RyZWFtID0gbnVsbDtcbiAgICBhdWRpb0NvbnRleHQ/LmNsb3NlKCkuY2F0Y2goKCkgPT4ge30pOyBhdWRpb0NvbnRleHQgPSBudWxsO1xuICAgIHdzPy5jbG9zZSgpOyB3cyA9IG51bGw7IHBjbUJ1ZmZlciA9IFtdO1xuICB9XG5cbiAgY2hyb21lLnJ1bnRpbWUub25NZXNzYWdlLmFkZExpc3RlbmVyKChcbiAgICBtc2c6IHsgdHlwZTogc3RyaW5nOyB3b3Jrc3BhY2VDb25maWc/OiB1bmtub3duOyBjb21tYW5kPzogdW5rbm93bjsgY29tbWFuZElkPzogc3RyaW5nIH0sXG4gICAgX3M6IGNocm9tZS5ydW50aW1lLk1lc3NhZ2VTZW5kZXIsXG4gICAgcmVwbHk6IChyOiB7IG9rOiBib29sZWFuOyBlcnJvcj86IHN0cmluZyB9KSA9PiB2b2lkLFxuICApID0+IHtcbiAgICBpZiAobXNnLnR5cGUgPT09ICdFWEVDVVRFX0NPTU1BTkQnICYmIG1zZy5jb21tYW5kKSB7XG4gICAgICBpZiAod3MgJiYgd3MucmVhZHlTdGF0ZSA9PT0gV2ViU29ja2V0Lk9QRU4pIHtcbiAgICAgICAgd3Muc2VuZChKU09OLnN0cmluZ2lmeSh7IHR5cGU6ICdjb21tYW5kX2V4ZWN1dGUnLCBjb21tYW5kSWQ6IG1zZy5jb21tYW5kSWQsIGNvbW1hbmQ6IG1zZy5jb21tYW5kIH0pKTtcbiAgICAgIH1cbiAgICAgIHJlcGx5KHsgb2s6IHRydWUgfSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGlmIChtc2cudHlwZSA9PT0gJ0NPTU1BTkRfQ0FOQ0VMJykge1xuICAgICAgaWYgKHdzICYmIHdzLnJlYWR5U3RhdGUgPT09IFdlYlNvY2tldC5PUEVOKSB7XG4gICAgICAgIHdzLnNlbmQoSlNPTi5zdHJpbmdpZnkoeyB0eXBlOiAnY29tbWFuZF9jYW5jZWwnLCBjb21tYW5kSWQ6IG1zZy5jb21tYW5kSWQgfSkpO1xuICAgICAgfVxuICAgICAgcmVwbHkoeyBvazogdHJ1ZSB9KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgaWYgKG1zZy50eXBlID09PSAnU1RBUlRfUkVDT1JESU5HJykge1xuICAgICAgc3RhcnRSZWNvcmRpbmcobXNnLndvcmtzcGFjZUNvbmZpZylcbiAgICAgICAgLnRoZW4oKCkgPT4gcmVwbHkoeyBvazogdHJ1ZSB9KSlcbiAgICAgICAgLmNhdGNoKChlOiBFcnJvcikgPT4ge1xuICAgICAgICAgIGxldCBlcnJvciA9IGBbJHtlLm5hbWV9XSAke2UubWVzc2FnZX1gO1xuICAgICAgICAgIGlmIChlLm5hbWUgPT09ICdOb3RBbGxvd2VkRXJyb3InKSBlcnJvciA9ICfrp4jsnbTtgawg6raM7ZWc7J20IO2VhOyalO2VqeuLiOuLpC5cXG7so7zshozssL0g8J+UkiDihpIg66eI7J207YGsIOKGkiDtl4jsmqknO1xuICAgICAgICAgIGVsc2UgaWYgKGUubmFtZSA9PT0gJ05vdEZvdW5kRXJyb3InKSBlcnJvciA9ICfrp4jsnbTtgazrpbwg7LC+7J2EIOyImCDsl4bsirXri4jri6QuJztcbiAgICAgICAgICByZXBseSh7IG9rOiBmYWxzZSwgZXJyb3IgfSk7XG4gICAgICAgIH0pO1xuICAgICAgcmV0dXJuIHRydWU7XG4gICAgfVxuICAgIGlmIChtc2cudHlwZSA9PT0gJ1NUT1BfUkVDT1JESU5HJykgICAgeyBjb25zb2xlLmxvZygnW3RhYl0gU1RPUF9SRUNPUkRJTkcgcmVjZWl2ZWQnKTsgc3RvcFJlY29yZGluZygpOyAgcmVwbHkoeyBvazogdHJ1ZSB9KTsgfVxuICAgIGlmIChtc2cudHlwZSA9PT0gJ1BBVVNFX1JFQ09SRElORycpICAge1xuICAgICAgY29uc29sZS5sb2coJ1t0YWJdIFBBVVNFX1JFQ09SRElORyByZWNlaXZlZCcpO1xuICAgICAgaWYgKGZsdXNoVGltZXIpIHsgY2xlYXJJbnRlcnZhbChmbHVzaFRpbWVyKTsgZmx1c2hUaW1lciA9IG51bGw7IH1cbiAgICAgIHJlcGx5KHsgb2s6IHRydWUgfSk7XG4gICAgfVxuICAgIGlmIChtc2cudHlwZSA9PT0gJ1JFU1VNRV9SRUNPUkRJTkcnKSB7XG4gICAgICBjb25zb2xlLmxvZygnW3RhYl0gUkVTVU1FX1JFQ09SRElORyByZWNlaXZlZCcpO1xuICAgICAgaWYgKCFmbHVzaFRpbWVyICYmIHdzICE9PSBudWxsICYmIHdzLnJlYWR5U3RhdGUgPT09IFdlYlNvY2tldC5PUEVOKSB7XG4gICAgICAgIGNvbnN0IHdzUmVmID0gd3M7XG4gICAgICAgIGZsdXNoVGltZXIgPSBzZXRJbnRlcnZhbCgoKSA9PiB7XG4gICAgICAgICAgaWYgKHdzUmVmLnJlYWR5U3RhdGUgIT09IFdlYlNvY2tldC5PUEVOIHx8ICFwY21CdWZmZXIubGVuZ3RoKSByZXR1cm47XG4gICAgICAgICAgY29uc3QgdG90YWwgPSBwY21CdWZmZXIucmVkdWNlKChzLCBiKSA9PiBzICsgYi5sZW5ndGgsIDApO1xuICAgICAgICAgIGNvbnN0IG91dCA9IG5ldyBJbnQxNkFycmF5KHRvdGFsKTtcbiAgICAgICAgICBsZXQgb2ZmID0gMDtcbiAgICAgICAgICBmb3IgKGNvbnN0IGMgb2YgcGNtQnVmZmVyKSB7IG91dC5zZXQoYywgb2ZmKTsgb2ZmICs9IGMubGVuZ3RoOyB9XG4gICAgICAgICAgcGNtQnVmZmVyID0gW107XG4gICAgICAgICAgd3NSZWYuc2VuZChvdXQuYnVmZmVyKTtcbiAgICAgICAgfSwgRkxVU0hfTVMpO1xuICAgICAgfVxuICAgICAgcmVwbHkoeyBvazogdHJ1ZSB9KTtcbiAgICB9XG4gIH0pO1xufVxuXG4vLyDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIBcblxuZXhwb3J0IGRlZmF1bHQgZGVmaW5lQmFja2dyb3VuZCgoKSA9PiB7XG4gIGxldCBjYWNoZWRQYWdlSWQ6IHN0cmluZyB8IG51bGwgPSBudWxsO1xuXG4gIC8vIOKUgOKUgCDslYTsnbTsvZgg7YG066atIOKGkiBTaWRlIFBhbmVsIOyekOuPmSDsl7TquLAg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAXG4gIGNocm9tZS5zaWRlUGFuZWwuc2V0UGFuZWxCZWhhdmlvcih7IG9wZW5QYW5lbE9uQWN0aW9uQ2xpY2s6IHRydWUgfSkuY2F0Y2goY29uc29sZS5lcnJvcik7XG5cbiAgLy8g4pSA4pSAIO2DrSBDb250ZW50IFNjcmlwdOuhnCDrqZTsi5zsp4Ag7KCE7IahIO2XrO2NvCDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIBcbiAgY29uc3Qgc2VuZFRvVGFiID0gKHRhYklkOiBudW1iZXIsIG1zZzogdW5rbm93bikgPT4ge1xuICAgIGNocm9tZS50YWJzLnNlbmRNZXNzYWdlKHRhYklkLCBtc2cpLmNhdGNoKCgpID0+IHt9KTtcbiAgfTtcblxuICAvLyDilIDilIAg66mU7Iuc7KeAIOudvOyasO2MhSDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIDilIBcbiAgY2hyb21lLnJ1bnRpbWUub25NZXNzYWdlLmFkZExpc3RlbmVyKChtZXNzYWdlLCBzZW5kZXIsIHNlbmRSZXNwb25zZSkgPT4ge1xuICAgIChhc3luYyAoKSA9PiB7XG4gICAgICAvLyB0YWJJZDog66mU7Iuc7KeA7JeQIOuqheyLnOuQnCDqsJIg7Jqw7ISgLCDsl4bsnLzrqbQgc2VuZGVyLnRhYi5pZCDsgqzsmqlcbiAgICAgIGNvbnN0IHNlbmRlclRhYklkID0gc2VuZGVyLnRhYj8uaWQ7XG5cbiAgICAgIHN3aXRjaCAobWVzc2FnZS50eXBlKSB7XG5cbiAgICAgICAgY2FzZSAnT1BFTl9TSURFUEFORUwnOiB7XG4gICAgICAgICAgY29uc3QgdGFiSWQgPSBtZXNzYWdlLnRhYklkID8/IHNlbmRlclRhYklkO1xuICAgICAgICAgIGlmICh0YWJJZCkge1xuICAgICAgICAgICAgYXdhaXQgY2hyb21lLnNpZGVQYW5lbC5vcGVuKHsgdGFiSWQgfSkuY2F0Y2goY29uc29sZS5lcnJvcik7XG4gICAgICAgICAgfVxuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuICAgICAgICB9XG5cbiAgICAgICAgY2FzZSAnU1RBUlRfUkVDT1JESU5HJzoge1xuICAgICAgICAgIGNvbnN0IHRhYklkOiBudW1iZXIgfCB1bmRlZmluZWQgPSBtZXNzYWdlLnRhYklkO1xuICAgICAgICAgIGlmICghdGFiSWQpIHsgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogJ+2DrSBJRCDsl4bsnYwnIH0pOyByZXR1cm47IH1cbiAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgYXdhaXQgY2hyb21lLnNjcmlwdGluZy5leGVjdXRlU2NyaXB0KHsgdGFyZ2V0OiB7IHRhYklkIH0sIHdvcmxkOiAnSVNPTEFURUQnLCBmdW5jOiBzZXR1cFJlY29yZGVySW5UYWIgfSk7XG4gICAgICAgICAgICBjb25zdCByZXMgPSBhd2FpdCBjaHJvbWUudGFicy5zZW5kTWVzc2FnZSh0YWJJZCwge1xuICAgICAgICAgICAgICB0eXBlOiAnU1RBUlRfUkVDT1JESU5HJyxcbiAgICAgICAgICAgICAgd29ya3NwYWNlQ29uZmlnOiBtZXNzYWdlLndvcmtzcGFjZUNvbmZpZyxcbiAgICAgICAgICAgIH0pO1xuXG4gICAgICAgICAgICBpZiAocmVzPy5vaykge1xuICAgICAgICAgICAgICAvLyBzZXNzaW9uIHN0b3JhZ2Xsl5Ag64W57J2MIOyDge2DnCDsoIDsnqUgKOyYpOuyhOugiOydtCDsg4Htg5wg67O16rWs7JqpKVxuICAgICAgICAgICAgICBhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLnNldCh7XG4gICAgICAgICAgICAgICAgaXNSZWNvcmRpbmc6ICAgICAgIHRydWUsXG4gICAgICAgICAgICAgICAgaXNQYXVzZWQ6ICAgICAgICAgIGZhbHNlLFxuICAgICAgICAgICAgICAgIHJlY29yZGluZ1N0YXJ0ZWRBdDogRGF0ZS5ub3coKSxcbiAgICAgICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuXG4gICAgICAgICAgICAgIC8vIO2DreydmCBDb250ZW50IFNjcmlwdCAoT3ZlcmxheSnsl5Ag67iM66Gc65Oc7LqQ7Iqk7Yq4XG4gICAgICAgICAgICAgIHNlbmRUb1RhYih0YWJJZCwgeyB0eXBlOiAnUkVDT1JESU5HX1NUQVJURUQnIH0pO1xuXG4gICAgICAgICAgICAgIC8vIFNpZGUgUGFuZWzsl5Drj4Qg67iM66Gc65Oc7LqQ7Iqk7Yq4XG4gICAgICAgICAgICAgIGNocm9tZS5ydW50aW1lLnNlbmRNZXNzYWdlKHsgdHlwZTogJ1JFQ09SRElOR19TVEFSVEVEJyB9KS5jYXRjaCgoKSA9PiB7fSk7XG5cbiAgICAgICAgICAgICAgLy8gU2lkZSBQYW5lbOydgCDsl7TrprAg7LGE66GcIOycoOyngCAoY29tcGFjdCDrqqjrk5zroZwg7KCE7ZmY65CoKVxuICAgICAgICAgICAgfVxuXG4gICAgICAgICAgICBzZW5kUmVzcG9uc2UocmVzKTtcbiAgICAgICAgICB9IGNhdGNoIChlKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6IFN0cmluZyhlKSB9KTsgfVxuICAgICAgICAgIGJyZWFrO1xuICAgICAgICB9XG5cbiAgICAgICAgY2FzZSAnU1RPUF9SRUNPUkRJTkcnOiB7XG4gICAgICAgICAgY29uc3QgdGFiSWQ6IG51bWJlciB8IHVuZGVmaW5lZCA9IG1lc3NhZ2UudGFiSWQgPz8gc2VuZGVyVGFiSWQ7XG4gICAgICAgICAgY29uc29sZS5sb2coJ1tiZ10gU1RPUF9SRUNPUkRJTkcgcmVjZWl2ZWQsIHRhYklkOicsIHRhYklkLCAnc2VuZGVyVGFiSWQ6Jywgc2VuZGVyVGFiSWQpO1xuICAgICAgICAgIGlmICghdGFiSWQpIHsgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogJ+2DrSBJRCDsl4bsnYwnIH0pOyByZXR1cm47IH1cbiAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgY29uc29sZS5sb2coJ1tiZ10gZm9yd2FyZGluZyBTVE9QX1JFQ09SRElORyB0byB0YWInLCB0YWJJZCk7XG4gICAgICAgICAgICBhd2FpdCBjaHJvbWUudGFicy5zZW5kTWVzc2FnZSh0YWJJZCwgeyB0eXBlOiAnU1RPUF9SRUNPUkRJTkcnIH0pLmNhdGNoKChlKSA9PiB7XG4gICAgICAgICAgICAgIGNvbnNvbGUud2FybignW2JnXSBmYWlsZWQgdG8gZm9yd2FyZCBTVE9QX1JFQ09SRElORyB0byB0YWI6JywgZSk7XG4gICAgICAgICAgICB9KTtcblxuICAgICAgICAgICAgLy8gc2Vzc2lvbiBzdG9yYWdlIOy0iOq4sO2ZlFxuICAgICAgICAgICAgYXdhaXQgY2hyb21lLnN0b3JhZ2Uuc2Vzc2lvbi5yZW1vdmUoXG4gICAgICAgICAgICAgIFsnaXNSZWNvcmRpbmcnLCAnaXNQYXVzZWQnLCAncmVjb3JkaW5nU3RhcnRlZEF0J10sXG4gICAgICAgICAgICApLmNhdGNoKCgpID0+IHt9KTtcblxuICAgICAgICAgICAgLy8g7Jik67KE66CI7J207JeQIOu4jOuhnOuTnOy6kOyKpO2KuFxuICAgICAgICAgICAgc2VuZFRvVGFiKHRhYklkLCB7IHR5cGU6ICdSRUNPUkRJTkdfU1RPUFBFRCcgfSk7XG5cbiAgICAgICAgICAgIC8vIFNpZGUgUGFuZWzsl5Drj4Qg67iM66Gc65Oc7LqQ7Iqk7Yq4XG4gICAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdSRUNPUkRJTkdfU1RPUFBFRCcgfSkuY2F0Y2goKCkgPT4ge30pO1xuXG4gICAgICAgICAgICAvLyBTaWRlIFBhbmVs7J20IOydtOuvuCDsl7TroKQg7J6I7Jy866m0IGV4cGFuZGVkIOuqqOuTnOuhnCDsoITtmZjrkKggKFJFQ09SRElOR19TVE9QUEVEIOuplOyLnOyngClcbiAgICAgICAgICAgIC8vIOuLq+2YgCDsnojsnLzrqbQg7J6Q64+ZIOyXtOq4sFxuICAgICAgICAgICAgYXdhaXQgY2hyb21lLnNpZGVQYW5lbC5vcGVuKHsgdGFiSWQgfSkuY2F0Y2goKCkgPT4ge30pO1xuXG4gICAgICAgICAgICBjb25zb2xlLmxvZygnW2JnXSBTVE9QX1JFQ09SRElORyBkb25lLCBicm9hZGNhc3RlZCBSRUNPUkRJTkdfU1RPUFBFRCcpO1xuICAgICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgfSBjYXRjaCAoZSkgeyBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiBTdHJpbmcoZSkgfSk7IH1cbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ1BBVVNFX1JFQ09SRElORyc6IHtcbiAgICAgICAgICBjb25zdCB0YWJJZDogbnVtYmVyIHwgdW5kZWZpbmVkID0gbWVzc2FnZS50YWJJZCA/PyBzZW5kZXJUYWJJZDtcbiAgICAgICAgICBjb25zb2xlLmxvZygnW2JnXSBQQVVTRV9SRUNPUkRJTkcgcmVjZWl2ZWQsIHRhYklkOicsIHRhYklkKTtcbiAgICAgICAgICBpZiAoIXRhYklkKSB7IHNlbmRSZXNwb25zZSh7IG9rOiBmYWxzZSwgZXJyb3I6ICftg60gSUQg7JeG7J2MJyB9KTsgcmV0dXJuOyB9XG4gICAgICAgICAgY29uc29sZS5sb2coJ1tiZ10gZm9yd2FyZGluZyBQQVVTRV9SRUNPUkRJTkcgdG8gdGFiJywgdGFiSWQpO1xuICAgICAgICAgIGF3YWl0IGNocm9tZS50YWJzLnNlbmRNZXNzYWdlKHRhYklkLCB7IHR5cGU6ICdQQVVTRV9SRUNPUkRJTkcnIH0pLmNhdGNoKChlKSA9PiB7XG4gICAgICAgICAgICBjb25zb2xlLndhcm4oJ1tiZ10gZmFpbGVkIHRvIGZvcndhcmQgUEFVU0VfUkVDT1JESU5HIHRvIHRhYjonLCBlKTtcbiAgICAgICAgICB9KTtcbiAgICAgICAgICBhd2FpdCBjaHJvbWUuc3RvcmFnZS5zZXNzaW9uLnNldCh7IGlzUGF1c2VkOiB0cnVlIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ1JFU1VNRV9SRUNPUkRJTkcnOiB7XG4gICAgICAgICAgY29uc3QgdGFiSWQ6IG51bWJlciB8IHVuZGVmaW5lZCA9IG1lc3NhZ2UudGFiSWQgPz8gc2VuZGVyVGFiSWQ7XG4gICAgICAgICAgY29uc29sZS5sb2coJ1tiZ10gUkVTVU1FX1JFQ09SRElORyByZWNlaXZlZCwgdGFiSWQ6JywgdGFiSWQpO1xuICAgICAgICAgIGlmICghdGFiSWQpIHsgc2VuZFJlc3BvbnNlKHsgb2s6IGZhbHNlLCBlcnJvcjogJ+2DrSBJRCDsl4bsnYwnIH0pOyByZXR1cm47IH1cbiAgICAgICAgICBjb25zb2xlLmxvZygnW2JnXSBmb3J3YXJkaW5nIFJFU1VNRV9SRUNPUkRJTkcgdG8gdGFiJywgdGFiSWQpO1xuICAgICAgICAgIGF3YWl0IGNocm9tZS50YWJzLnNlbmRNZXNzYWdlKHRhYklkLCB7IHR5cGU6ICdSRVNVTUVfUkVDT1JESU5HJyB9KS5jYXRjaCgoZSkgPT4ge1xuICAgICAgICAgICAgY29uc29sZS53YXJuKCdbYmddIGZhaWxlZCB0byBmb3J3YXJkIFJFU1VNRV9SRUNPUkRJTkcgdG8gdGFiOicsIGUpO1xuICAgICAgICAgIH0pO1xuICAgICAgICAgIGF3YWl0IGNocm9tZS5zdG9yYWdlLnNlc3Npb24uc2V0KHsgaXNQYXVzZWQ6IGZhbHNlIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ1RSQU5TQ1JJUFQnOlxuICAgICAgICBjYXNlICdSRUNPUkRJTkdfRVJST1InOlxuICAgICAgICAgIC8vIOyjvOyeheuQnCDsiqTtgazrpr3tirjsnZggc2VuZE1lc3NhZ2XqsIAg7J2066+4IHNpZGVwYW5lbOyXkCDsp4HsoJEg64+E64us7ZWoXG4gICAgICAgICAgLy8gcmVsYXntlZjrqbQgc2lkZXBhbmVs7J20IDLrsogg7IiY7IugIOKGkiByZWxheSDsoJzqsbBcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcblxuICAgICAgICBjYXNlICdWT0lDRV9DT01NQU5EJzoge1xuICAgICAgICAgIC8vIHRhYiBpbmplY3RlZCByZWNvcmRlciDihpIgb3ZlcmxheSBjb250ZW50IHNjcmlwdCArIHNpZGVwYW5lbCDrprTroIjsnbRcbiAgICAgICAgICBjb25zdCB0YWJJZCA9IG1lc3NhZ2UudGFiSWQgPz8gc2VuZGVyVGFiSWQ7XG4gICAgICAgICAgaWYgKHRhYklkKSBzZW5kVG9UYWIodGFiSWQsIHtcbiAgICAgICAgICAgIHR5cGU6ICAgICAgICAgJ1ZPSUNFX0NPTU1BTkQnLFxuICAgICAgICAgICAgY29tbWFuZElkOiAgICBtZXNzYWdlLmNvbW1hbmRJZCxcbiAgICAgICAgICAgIGNvbW1hbmQ6ICAgICAgbWVzc2FnZS5jb21tYW5kLFxuICAgICAgICAgICAgb3JpZ2luYWxUZXh0OiBtZXNzYWdlLm9yaWdpbmFsVGV4dCxcbiAgICAgICAgICB9KTtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAgICAgICAgICdWT0lDRV9DT01NQU5EJyxcbiAgICAgICAgICAgIGNvbW1hbmRJZDogICAgbWVzc2FnZS5jb21tYW5kSWQsXG4gICAgICAgICAgICBjb21tYW5kOiAgICAgIG1lc3NhZ2UuY29tbWFuZCxcbiAgICAgICAgICAgIG9yaWdpbmFsVGV4dDogbWVzc2FnZS5vcmlnaW5hbFRleHQsXG4gICAgICAgICAgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuICAgICAgICB9XG5cbiAgICAgICAgY2FzZSAnRVhFQ1VURV9DT01NQU5EJzoge1xuICAgICAgICAgIC8vIG92ZXJsYXkg4oaSIHRhYuydmCBpbmplY3RlZCByZWNvcmRlciDihpIgV1Mg7ISc67KEXG4gICAgICAgICAgY29uc3QgdGFiSWQgPSBtZXNzYWdlLnRhYklkID8/IHNlbmRlclRhYklkO1xuICAgICAgICAgIGlmICh0YWJJZCkgc2VuZFRvVGFiKHRhYklkLCB7IHR5cGU6ICdFWEVDVVRFX0NPTU1BTkQnLCBjb21tYW5kSWQ6IG1lc3NhZ2UuY29tbWFuZElkLCBjb21tYW5kOiBtZXNzYWdlLmNvbW1hbmQgfSk7XG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgYnJlYWs7XG4gICAgICAgIH1cblxuICAgICAgICBjYXNlICdDT01NQU5EX0NBTkNFTCc6IHtcbiAgICAgICAgICAvLyBvdmVybGF5IOKGkiB0YWLsnZggaW5qZWN0ZWQgcmVjb3JkZXIg4oaSIFdTIOyEnOuyhFxuICAgICAgICAgIGNvbnN0IHRhYklkID0gbWVzc2FnZS50YWJJZCA/PyBzZW5kZXJUYWJJZDtcbiAgICAgICAgICBpZiAodGFiSWQpIHNlbmRUb1RhYih0YWJJZCwgeyB0eXBlOiAnQ09NTUFORF9DQU5DRUwnLCBjb21tYW5kSWQ6IG1lc3NhZ2UuY29tbWFuZElkIH0pO1xuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuICAgICAgICB9XG5cbiAgICAgICAgY2FzZSAnQ09NTUFORF9SRVNVTFQnOiB7XG4gICAgICAgICAgLy8gdGFiIGluamVjdGVkIHJlY29yZGVyIOKGkiBvdmVybGF5ICsgc2lkZXBhbmVsXG4gICAgICAgICAgY29uc3QgdGFiSWQgPSBtZXNzYWdlLnRhYklkID8/IHNlbmRlclRhYklkO1xuICAgICAgICAgIGlmICh0YWJJZCkgc2VuZFRvVGFiKHRhYklkLCB7XG4gICAgICAgICAgICB0eXBlOiAgICAgICAgJ0NPTU1BTkRfUkVTVUxUJyxcbiAgICAgICAgICAgIGNvbW1hbmRJZDogICBtZXNzYWdlLmNvbW1hbmRJZCxcbiAgICAgICAgICAgIG9rOiAgICAgICAgICBtZXNzYWdlLm9rLFxuICAgICAgICAgICAgY29tbWFuZFR5cGU6IG1lc3NhZ2UuY29tbWFuZFR5cGUsXG4gICAgICAgICAgICBzdW1tYXJ5OiAgICAgbWVzc2FnZS5zdW1tYXJ5LFxuICAgICAgICAgICAgZXJyb3I6ICAgICAgIG1lc3NhZ2UuZXJyb3IsXG4gICAgICAgICAgfSk7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogICAgICAgICdDT01NQU5EX1JFU1VMVCcsXG4gICAgICAgICAgICBjb21tYW5kSWQ6ICAgbWVzc2FnZS5jb21tYW5kSWQsXG4gICAgICAgICAgICBvazogICAgICAgICAgbWVzc2FnZS5vayxcbiAgICAgICAgICAgIGNvbW1hbmRUeXBlOiBtZXNzYWdlLmNvbW1hbmRUeXBlLFxuICAgICAgICAgICAgc3VtbWFyeTogICAgIG1lc3NhZ2Uuc3VtbWFyeSxcbiAgICAgICAgICAgIGVycm9yOiAgICAgICBtZXNzYWdlLmVycm9yLFxuICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuXG4gICAgICAgIGNhc2UgJ01FRVRJTkdfRVZFTlQnOiB7XG4gICAgICAgICAgLy8gU2lkZSBQYW5lbCDrprTroIjsnbRcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdNRUVUSU5HX0VWRU5UJywgZXZlbnQ6IG1lc3NhZ2UuZXZlbnQgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgIC8vIOyYpOuyhOugiOydtCDrprTroIjsnbQgKHNlbmRlclRhYklkIOuYkOuKlCBtZXNzYWdlLnRhYklkKVxuICAgICAgICAgIGNvbnN0IHRhYklkID0gbWVzc2FnZS50YWJJZCA/PyBzZW5kZXJUYWJJZDtcbiAgICAgICAgICBpZiAodGFiSWQpIHNlbmRUb1RhYih0YWJJZCwgeyB0eXBlOiAnTUVFVElOR19FVkVOVCcsIGV2ZW50OiBtZXNzYWdlLmV2ZW50IH0pO1xuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuICAgICAgICB9XG5cbiAgICAgICAgY2FzZSAnTk9USU9OX1VQREFURSc6IHtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7XG4gICAgICAgICAgICB0eXBlOiAnTk9USU9OX1VQREFURScsIHN0YXR1czogbWVzc2FnZS5zdGF0dXMsXG4gICAgICAgICAgICBhY3Rpb246IG1lc3NhZ2UuYWN0aW9uLCBkZXRhaWw6IG1lc3NhZ2UuZGV0YWlsLFxuICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICBjb25zdCB0YWJJZCA9IG1lc3NhZ2UudGFiSWQgPz8gc2VuZGVyVGFiSWQ7XG4gICAgICAgICAgaWYgKHRhYklkKSBzZW5kVG9UYWIodGFiSWQsIHtcbiAgICAgICAgICAgIHR5cGU6ICdOT1RJT05fVVBEQVRFJywgc3RhdHVzOiBtZXNzYWdlLnN0YXR1cyxcbiAgICAgICAgICAgIGFjdGlvbjogbWVzc2FnZS5hY3Rpb24sIGRldGFpbDogbWVzc2FnZS5kZXRhaWwsXG4gICAgICAgICAgfSk7XG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgYnJlYWs7XG4gICAgICAgIH1cblxuICAgICAgICBjYXNlICdNRUVUSU5HX1BBR0VfQ1JFQVRFRCc6XG4gICAgICAgICAgLy8g7Yyo64SQ7J20IOuLq+2YgCDsnojslrTrj4Qg7J6D7KeAIOyViuuPhOuhnSBzZXNzaW9uIHN0b3JhZ2Xsl5Ag7KCA7J6lXG4gICAgICAgICAgYXdhaXQgY2hyb21lLnN0b3JhZ2Uuc2Vzc2lvbi5zZXQoe1xuICAgICAgICAgICAgbWVldGluZ1BhZ2VJZDogIG1lc3NhZ2UucGFnZUlkLFxuICAgICAgICAgICAgbWVldGluZ1BhZ2VVcmw6IG1lc3NhZ2UucGFnZVVybCxcbiAgICAgICAgICB9KS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgICAgICAgY2hyb21lLnJ1bnRpbWUuc2VuZE1lc3NhZ2Uoe1xuICAgICAgICAgICAgdHlwZTogJ01FRVRJTkdfUEFHRV9DUkVBVEVEJywgcGFnZUlkOiBtZXNzYWdlLnBhZ2VJZCwgcGFnZVVybDogbWVzc2FnZS5wYWdlVXJsLFxuICAgICAgICAgIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSB9KTtcbiAgICAgICAgICBicmVhaztcblxuICAgICAgICBjYXNlICdDT05GSUdfVVBEQVRFRCc6XG4gICAgICAgICAgaWYgKG1lc3NhZ2UuY29uZmlnKSB7XG4gICAgICAgICAgICBjaHJvbWUuc3RvcmFnZS5sb2NhbC5zZXQoeyB3b3Jrc3BhY2VDb25maWc6IG1lc3NhZ2UuY29uZmlnIH0pLmNhdGNoKCgpID0+IHt9KTtcbiAgICAgICAgICB9XG4gICAgICAgICAgc2VuZFJlc3BvbnNlKHsgb2s6IHRydWUgfSk7XG4gICAgICAgICAgYnJlYWs7XG5cbiAgICAgICAgY2FzZSAnTk9USU9OX1BBR0VfSUQnOlxuICAgICAgICAgIGNhY2hlZFBhZ2VJZCA9IG1lc3NhZ2UucGFnZUlkO1xuICAgICAgICAgIGNvbnNvbGUubG9nKCdbYmddIHBhZ2VfaWQ6JywgY2FjaGVkUGFnZUlkLCAndGFiOicsIHNlbmRlci50YWI/LmlkKTtcbiAgICAgICAgICBjaHJvbWUucnVudGltZS5zZW5kTWVzc2FnZSh7IHR5cGU6ICdOT1RJT05fUEFHRV9JRCcsIHBhZ2VJZDogbWVzc2FnZS5wYWdlSWQgfSkuY2F0Y2goKCkgPT4ge30pO1xuICAgICAgICAgIHNlbmRSZXNwb25zZSh7IG9rOiB0cnVlIH0pO1xuICAgICAgICAgIGJyZWFrO1xuXG4gICAgICAgIGNhc2UgJ0dFVF9QQUdFX0lEJzpcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogdHJ1ZSwgcGFnZUlkOiBjYWNoZWRQYWdlSWQgfSk7XG4gICAgICAgICAgYnJlYWs7XG5cbiAgICAgICAgZGVmYXVsdDpcbiAgICAgICAgICBzZW5kUmVzcG9uc2UoeyBvazogZmFsc2UsIGVycm9yOiBgdW5rbm93bjogJHttZXNzYWdlLnR5cGV9YCB9KTtcbiAgICAgIH1cbiAgICB9KSgpO1xuICAgIHJldHVybiB0cnVlO1xuICB9KTtcblxuICBjb25zb2xlLmxvZygnW2JhY2tncm91bmRdIHN0YXJ0ZWQnKTtcbn0pO1xuIiwiLy8gI3JlZ2lvbiBzbmlwcGV0XG5leHBvcnQgY29uc3QgYnJvd3NlciA9IGdsb2JhbFRoaXMuYnJvd3Nlcj8ucnVudGltZT8uaWRcbiAgPyBnbG9iYWxUaGlzLmJyb3dzZXJcbiAgOiBnbG9iYWxUaGlzLmNocm9tZTtcbi8vICNlbmRyZWdpb24gc25pcHBldFxuIiwiaW1wb3J0IHsgYnJvd3NlciBhcyBicm93c2VyJDEgfSBmcm9tIFwiQHd4dC1kZXYvYnJvd3NlclwiO1xuLy8jcmVnaW9uIHNyYy9icm93c2VyLnRzXG4vKipcbiogQ29udGFpbnMgdGhlIGBicm93c2VyYCBleHBvcnQgd2hpY2ggeW91IHNob3VsZCB1c2UgdG8gYWNjZXNzIHRoZSBleHRlbnNpb25cbiogQVBJcyBpbiB5b3VyIHByb2plY3Q6XG4qXG4qIGBgYHRzXG4qIGltcG9ydCB7IGJyb3dzZXIgfSBmcm9tICd3eHQvYnJvd3Nlcic7XG4qXG4qIGJyb3dzZXIucnVudGltZS5vbkluc3RhbGxlZC5hZGRMaXN0ZW5lcigoKSA9PiB7XG4qICAgLy8gLi4uXG4qIH0pO1xuKiBgYGBcbipcbiogQG1vZHVsZSB3eHQvYnJvd3NlclxuKi9cbmNvbnN0IGJyb3dzZXIgPSBicm93c2VyJDE7XG4vLyNlbmRyZWdpb25cbmV4cG9ydCB7IGJyb3dzZXIgfTtcbiIsIi8vIHNyYy9pbmRleC50c1xudmFyIF9NYXRjaFBhdHRlcm4gPSBjbGFzcyB7XG4gIGNvbnN0cnVjdG9yKG1hdGNoUGF0dGVybikge1xuICAgIGlmIChtYXRjaFBhdHRlcm4gPT09IFwiPGFsbF91cmxzPlwiKSB7XG4gICAgICB0aGlzLmlzQWxsVXJscyA9IHRydWU7XG4gICAgICB0aGlzLnByb3RvY29sTWF0Y2hlcyA9IFsuLi5fTWF0Y2hQYXR0ZXJuLlBST1RPQ09MU107XG4gICAgICB0aGlzLmhvc3RuYW1lTWF0Y2ggPSBcIipcIjtcbiAgICAgIHRoaXMucGF0aG5hbWVNYXRjaCA9IFwiKlwiO1xuICAgIH0gZWxzZSB7XG4gICAgICBjb25zdCBncm91cHMgPSAvKC4qKTpcXC9cXC8oLio/KShcXC8uKikvLmV4ZWMobWF0Y2hQYXR0ZXJuKTtcbiAgICAgIGlmIChncm91cHMgPT0gbnVsbClcbiAgICAgICAgdGhyb3cgbmV3IEludmFsaWRNYXRjaFBhdHRlcm4obWF0Y2hQYXR0ZXJuLCBcIkluY29ycmVjdCBmb3JtYXRcIik7XG4gICAgICBjb25zdCBbXywgcHJvdG9jb2wsIGhvc3RuYW1lLCBwYXRobmFtZV0gPSBncm91cHM7XG4gICAgICB2YWxpZGF0ZVByb3RvY29sKG1hdGNoUGF0dGVybiwgcHJvdG9jb2wpO1xuICAgICAgdmFsaWRhdGVIb3N0bmFtZShtYXRjaFBhdHRlcm4sIGhvc3RuYW1lKTtcbiAgICAgIHZhbGlkYXRlUGF0aG5hbWUobWF0Y2hQYXR0ZXJuLCBwYXRobmFtZSk7XG4gICAgICB0aGlzLnByb3RvY29sTWF0Y2hlcyA9IHByb3RvY29sID09PSBcIipcIiA/IFtcImh0dHBcIiwgXCJodHRwc1wiXSA6IFtwcm90b2NvbF07XG4gICAgICB0aGlzLmhvc3RuYW1lTWF0Y2ggPSBob3N0bmFtZTtcbiAgICAgIHRoaXMucGF0aG5hbWVNYXRjaCA9IHBhdGhuYW1lO1xuICAgIH1cbiAgfVxuICBpbmNsdWRlcyh1cmwpIHtcbiAgICBpZiAodGhpcy5pc0FsbFVybHMpXG4gICAgICByZXR1cm4gdHJ1ZTtcbiAgICBjb25zdCB1ID0gdHlwZW9mIHVybCA9PT0gXCJzdHJpbmdcIiA/IG5ldyBVUkwodXJsKSA6IHVybCBpbnN0YW5jZW9mIExvY2F0aW9uID8gbmV3IFVSTCh1cmwuaHJlZikgOiB1cmw7XG4gICAgcmV0dXJuICEhdGhpcy5wcm90b2NvbE1hdGNoZXMuZmluZCgocHJvdG9jb2wpID0+IHtcbiAgICAgIGlmIChwcm90b2NvbCA9PT0gXCJodHRwXCIpXG4gICAgICAgIHJldHVybiB0aGlzLmlzSHR0cE1hdGNoKHUpO1xuICAgICAgaWYgKHByb3RvY29sID09PSBcImh0dHBzXCIpXG4gICAgICAgIHJldHVybiB0aGlzLmlzSHR0cHNNYXRjaCh1KTtcbiAgICAgIGlmIChwcm90b2NvbCA9PT0gXCJmaWxlXCIpXG4gICAgICAgIHJldHVybiB0aGlzLmlzRmlsZU1hdGNoKHUpO1xuICAgICAgaWYgKHByb3RvY29sID09PSBcImZ0cFwiKVxuICAgICAgICByZXR1cm4gdGhpcy5pc0Z0cE1hdGNoKHUpO1xuICAgICAgaWYgKHByb3RvY29sID09PSBcInVyblwiKVxuICAgICAgICByZXR1cm4gdGhpcy5pc1Vybk1hdGNoKHUpO1xuICAgIH0pO1xuICB9XG4gIGlzSHR0cE1hdGNoKHVybCkge1xuICAgIHJldHVybiB1cmwucHJvdG9jb2wgPT09IFwiaHR0cDpcIiAmJiB0aGlzLmlzSG9zdFBhdGhNYXRjaCh1cmwpO1xuICB9XG4gIGlzSHR0cHNNYXRjaCh1cmwpIHtcbiAgICByZXR1cm4gdXJsLnByb3RvY29sID09PSBcImh0dHBzOlwiICYmIHRoaXMuaXNIb3N0UGF0aE1hdGNoKHVybCk7XG4gIH1cbiAgaXNIb3N0UGF0aE1hdGNoKHVybCkge1xuICAgIGlmICghdGhpcy5ob3N0bmFtZU1hdGNoIHx8ICF0aGlzLnBhdGhuYW1lTWF0Y2gpXG4gICAgICByZXR1cm4gZmFsc2U7XG4gICAgY29uc3QgaG9zdG5hbWVNYXRjaFJlZ2V4cyA9IFtcbiAgICAgIHRoaXMuY29udmVydFBhdHRlcm5Ub1JlZ2V4KHRoaXMuaG9zdG5hbWVNYXRjaCksXG4gICAgICB0aGlzLmNvbnZlcnRQYXR0ZXJuVG9SZWdleCh0aGlzLmhvc3RuYW1lTWF0Y2gucmVwbGFjZSgvXlxcKlxcLi8sIFwiXCIpKVxuICAgIF07XG4gICAgY29uc3QgcGF0aG5hbWVNYXRjaFJlZ2V4ID0gdGhpcy5jb252ZXJ0UGF0dGVyblRvUmVnZXgodGhpcy5wYXRobmFtZU1hdGNoKTtcbiAgICByZXR1cm4gISFob3N0bmFtZU1hdGNoUmVnZXhzLmZpbmQoKHJlZ2V4KSA9PiByZWdleC50ZXN0KHVybC5ob3N0bmFtZSkpICYmIHBhdGhuYW1lTWF0Y2hSZWdleC50ZXN0KHVybC5wYXRobmFtZSk7XG4gIH1cbiAgaXNGaWxlTWF0Y2godXJsKSB7XG4gICAgdGhyb3cgRXJyb3IoXCJOb3QgaW1wbGVtZW50ZWQ6IGZpbGU6Ly8gcGF0dGVybiBtYXRjaGluZy4gT3BlbiBhIFBSIHRvIGFkZCBzdXBwb3J0XCIpO1xuICB9XG4gIGlzRnRwTWF0Y2godXJsKSB7XG4gICAgdGhyb3cgRXJyb3IoXCJOb3QgaW1wbGVtZW50ZWQ6IGZ0cDovLyBwYXR0ZXJuIG1hdGNoaW5nLiBPcGVuIGEgUFIgdG8gYWRkIHN1cHBvcnRcIik7XG4gIH1cbiAgaXNVcm5NYXRjaCh1cmwpIHtcbiAgICB0aHJvdyBFcnJvcihcIk5vdCBpbXBsZW1lbnRlZDogdXJuOi8vIHBhdHRlcm4gbWF0Y2hpbmcuIE9wZW4gYSBQUiB0byBhZGQgc3VwcG9ydFwiKTtcbiAgfVxuICBjb252ZXJ0UGF0dGVyblRvUmVnZXgocGF0dGVybikge1xuICAgIGNvbnN0IGVzY2FwZWQgPSB0aGlzLmVzY2FwZUZvclJlZ2V4KHBhdHRlcm4pO1xuICAgIGNvbnN0IHN0YXJzUmVwbGFjZWQgPSBlc2NhcGVkLnJlcGxhY2UoL1xcXFxcXCovZywgXCIuKlwiKTtcbiAgICByZXR1cm4gUmVnRXhwKGBeJHtzdGFyc1JlcGxhY2VkfSRgKTtcbiAgfVxuICBlc2NhcGVGb3JSZWdleChzdHJpbmcpIHtcbiAgICByZXR1cm4gc3RyaW5nLnJlcGxhY2UoL1suKis/XiR7fSgpfFtcXF1cXFxcXS9nLCBcIlxcXFwkJlwiKTtcbiAgfVxufTtcbnZhciBNYXRjaFBhdHRlcm4gPSBfTWF0Y2hQYXR0ZXJuO1xuTWF0Y2hQYXR0ZXJuLlBST1RPQ09MUyA9IFtcImh0dHBcIiwgXCJodHRwc1wiLCBcImZpbGVcIiwgXCJmdHBcIiwgXCJ1cm5cIl07XG52YXIgSW52YWxpZE1hdGNoUGF0dGVybiA9IGNsYXNzIGV4dGVuZHMgRXJyb3Ige1xuICBjb25zdHJ1Y3RvcihtYXRjaFBhdHRlcm4sIHJlYXNvbikge1xuICAgIHN1cGVyKGBJbnZhbGlkIG1hdGNoIHBhdHRlcm4gXCIke21hdGNoUGF0dGVybn1cIjogJHtyZWFzb259YCk7XG4gIH1cbn07XG5mdW5jdGlvbiB2YWxpZGF0ZVByb3RvY29sKG1hdGNoUGF0dGVybiwgcHJvdG9jb2wpIHtcbiAgaWYgKCFNYXRjaFBhdHRlcm4uUFJPVE9DT0xTLmluY2x1ZGVzKHByb3RvY29sKSAmJiBwcm90b2NvbCAhPT0gXCIqXCIpXG4gICAgdGhyb3cgbmV3IEludmFsaWRNYXRjaFBhdHRlcm4oXG4gICAgICBtYXRjaFBhdHRlcm4sXG4gICAgICBgJHtwcm90b2NvbH0gbm90IGEgdmFsaWQgcHJvdG9jb2wgKCR7TWF0Y2hQYXR0ZXJuLlBST1RPQ09MUy5qb2luKFwiLCBcIil9KWBcbiAgICApO1xufVxuZnVuY3Rpb24gdmFsaWRhdGVIb3N0bmFtZShtYXRjaFBhdHRlcm4sIGhvc3RuYW1lKSB7XG4gIGlmIChob3N0bmFtZS5pbmNsdWRlcyhcIjpcIikpXG4gICAgdGhyb3cgbmV3IEludmFsaWRNYXRjaFBhdHRlcm4obWF0Y2hQYXR0ZXJuLCBgSG9zdG5hbWUgY2Fubm90IGluY2x1ZGUgYSBwb3J0YCk7XG4gIGlmIChob3N0bmFtZS5pbmNsdWRlcyhcIipcIikgJiYgaG9zdG5hbWUubGVuZ3RoID4gMSAmJiAhaG9zdG5hbWUuc3RhcnRzV2l0aChcIiouXCIpKVxuICAgIHRocm93IG5ldyBJbnZhbGlkTWF0Y2hQYXR0ZXJuKFxuICAgICAgbWF0Y2hQYXR0ZXJuLFxuICAgICAgYElmIHVzaW5nIGEgd2lsZGNhcmQgKCopLCBpdCBtdXN0IGdvIGF0IHRoZSBzdGFydCBvZiB0aGUgaG9zdG5hbWVgXG4gICAgKTtcbn1cbmZ1bmN0aW9uIHZhbGlkYXRlUGF0aG5hbWUobWF0Y2hQYXR0ZXJuLCBwYXRobmFtZSkge1xuICByZXR1cm47XG59XG5leHBvcnQge1xuICBJbnZhbGlkTWF0Y2hQYXR0ZXJuLFxuICBNYXRjaFBhdHRlcm5cbn07XG4iXSwibmFtZXMiOlsid3MiLCJfYSIsIl9iIiwiYnJvd3NlciJdLCJtYXBwaW5ncyI6Ijs7O0FBQ0EsV0FBUyxpQkFBaUIsS0FBSztBQUM5QixRQUFJLE9BQU8sUUFBUSxPQUFPLFFBQVEsV0FBWSxRQUFPLEVBQUUsTUFBTSxJQUFHO0FBQ2hFLFdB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LFlBQVksS0FBSztBQUNmLFlBQU0sTUFBTSxxRUFBcUU7QUFBQSxJQUNuRjtBQUFBLElBQ0EsV0FBVyxLQUFLO0FBQ2QsWUFBTSxNQUFNLG9FQUFvRTtBQUFBLElBQ2xGO0FBQUEsSUFDQSxXQUFXLEtBQUs7QUFDZCxZQUFNLE1BQU0sb0VBQW9FO0FBQUEsSUFDbEY7QUFBQSxJQUNBLHNCQUFzQixTQUFTO0FBQzdCLFlBQU0sVUFBVSxLQUFLLGVBQWUsT0FBTztBQUMzQyxZQUFNLGdCQUFnQixRQUFRLFFBQVEsU0FBUyxJQUFJO0FBQ25ELGFBQU8sT0FBTyxJQUFJLGFBQWEsR0FBRztBQUFBLElBQ3BDO0FBQUEsSUFDQSxlQUFlLFFBQVE7QUFDckIsYUFBTyxPQUFPLFFBQVEsdUJBQXVCLE1BQU07QUFBQSxJQUNyRDtBQUFBLEVBQ0Y7QUFDQSxNQUFJLGVBQWU7QUFDbkIsZUFBYSxZQUFZLENBQUMsUUFBUSxTQUFTLFFBQVEsT0FBTyxLQUFLO0FBQy9ELE1BQUksc0JBQXNCLGNBQWMsTUFBTTtBQUFBLElBQzVDLFlBQVksY0FBYyxRQUFRO0FBQ2hDLFlBQU0sMEJBQTBCLFlBQVksTUFBTSxNQUFNLEVBQUU7QUFBQSxJQUM1RDtBQUFBLEVBQ0Y7QUFDQSxXQUFTLGlCQUFpQixjQUFjLFVBQVU7QUFDaEQsUUFBSSxDQUFDLGFBQWEsVUFBVSxTQUFTLFFBQVEsS0FBSyxhQUFhO0FBQzdELFlBQU0sSUFBSTtBQUFBLFFBQ1I7QUFBQSxRQUNBLEdBQUcsUUFBUSwwQkFBMEIsYUFBYSxVQUFVLEtBQUssSUFBSSxDQUFDO0FBQUEsTUFDNUU7QUFBQSxFQUNBO0FBQ0EsV0FBUyxpQkFBaUIsY0FBYyxVQUFVO0FBQ2hELFFBQUksU0FBUyxTQUFTLEdBQUc7QUFDdkIsWUFBTSxJQUFJLG9CQUFvQixjQUFjLGdDQUFnQztBQUM5RSxRQUFJLFNBQVMsU0FBUyxHQUFHLEtBQUssU0FBUyxTQUFTLEtBQUssQ0FBQyxTQUFTLFdBQVcsSUFBSTtBQUM1RSxZQUFNLElBQUk7QUFBQSxRQUNSO0FBQUEsUUFDQTtBQUFBLE1BQ047QUFBQSxFQUNBOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7IiwieF9nb29nbGVfaWdub3JlTGlzdCI6WzAsMiwzLDRdfQ==
