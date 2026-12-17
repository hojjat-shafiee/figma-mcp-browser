/**
 * Figma MCP Bridge - Background Service Worker
 * Establishes a persistent WebSocket connection to the local MCP server,
 * and routes node requests to active content scripts.
 */

const MCP_WEBSOCKET_URL = "ws://127.0.0.1:9223";
let socket = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
const MAX_RECONNECT_DELAY = 16000;
let activePorts = new Set();
let latestSelection = null;
let heartbeatInterval = null;
const syncCallbacks = new Map();

// Tracks tabs that have already had inject.js injected into the MAIN world.
// Prevents redundant re-injection on repeated requests to the same tab.
const injectedTabs = new Set();
const injectionInFlight = new Map();
const tabEpochs = new Map();

// Active 20-second heartbeat ping to keep Manifest V3 Service Worker alive
function startHeartbeat() {
  stopHeartbeat();
  heartbeatInterval = setInterval(() => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ event: "PING" }));
      } catch (_) {}
    }
  }, 20000);
}

function stopHeartbeat() {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
}

// Update toolbar icon badge status
function updateBadge(status) {
  if (!chrome.action) return;
  try {
    if (status === "connected") {
      chrome.action.setBadgeText({ text: "ON" });
      chrome.action.setBadgeBackgroundColor({ color: "#0ACF83" });
      chrome.action.setTitle({ title: "Figma MCP Bridge: Connected (ws://127.0.0.1:9223)" });
    } else if (status === "reconnecting") {
      chrome.action.setBadgeText({ text: "..." });
      chrome.action.setBadgeBackgroundColor({ color: "#F59E0B" });
      chrome.action.setTitle({ title: "Figma MCP Bridge: Reconnecting..." });
    } else {
      chrome.action.setBadgeText({ text: "OFF" });
      chrome.action.setBadgeBackgroundColor({ color: "#EF4444" });
      chrome.action.setTitle({ title: "Figma MCP Bridge: Disconnected" });
    }
  } catch (_) {}
}

function safeSocketSend(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(typeof payload === "string" ? payload : JSON.stringify(payload));
    return true;
  } catch (err) {
    console.error("[Figma MCP] WebSocket send failed:", err);
    return false;
  }
}

function failPendingSyncCallbacks(errorMessage) {
  for (const [id, entry] of syncCallbacks.entries()) {
    syncCallbacks.delete(id);
    if (entry && entry.timeout) clearTimeout(entry.timeout);
    try {
      if (entry && typeof entry.callback === "function") {
        entry.callback({
          event: "SYNC_SESSION_RESPONSE",
          requestId: id,
          success: false,
          error: errorMessage
        });
      }
    } catch (_) {}
  }
}

function bumpTabEpoch(tabId) {
  const next = (tabEpochs.get(tabId) || 0) + 1;
  tabEpochs.set(tabId, next);
  injectionInFlight.delete(tabId);
  return next;
}

// 1. Establish WebSocket Connection with Auto-reconnect & Exponential Backoff
function connectWebSocket(force = false) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (
    !force &&
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  console.log(`[Figma MCP] Connecting to WebSocket at ${MCP_WEBSOCKET_URL}...`);
  updateBadge("reconnecting");

  if (socket) {
    const previous = socket;
    socket = null;
    previous.onopen = null;
    previous.onmessage = null;
    previous.onclose = null;
    previous.onerror = null;
    try {
      previous.close();
    } catch (e) {}
  }

  let ws;
  try {
    ws = new WebSocket(MCP_WEBSOCKET_URL);
  } catch (err) {
    console.error("[Figma MCP] Failed to create WebSocket:", err);
    updateBadge("disconnected");
    scheduleReconnect();
    return;
  }

  socket = ws;

  ws.onopen = () => {
    if (socket !== ws) return;
    console.log("[Figma MCP] WebSocket connection established successfully.");
    updateBadge("connected");
    reconnectDelay = 1000; // Reset backoff on successful connection
    startHeartbeat();

    // Replay the last known selection so a freshly (re)started server has context.
    if (latestSelection) {
      safeSocketSend(ws, {
        event: "SELECTION_CHANGED",
        fileKey: latestSelection.fileKey,
        nodeId: latestSelection.nodeId,
        timestamp: latestSelection.timestamp
      });
    }
  };

  ws.onmessage = async (event) => {
    if (socket !== ws) return;
    console.log("[Figma MCP] Received message from server:", event.data);
    try {
      const message = JSON.parse(event.data);
      if (!message || typeof message !== "object") return;

      if (message.event === "SYNC_SESSION_RESPONSE") {
        const entry = syncCallbacks.get(message.requestId);
        if (entry) {
          syncCallbacks.delete(message.requestId);
          if (entry.timeout) clearTimeout(entry.timeout);
          entry.callback(message);
        }
        return;
      }

      if (message.action === "GET_NODE_DATA") {
        const { nodeId, fileKey, fetchSelection } = message;
        const requestId = message.requestId || message.id || "default_id";
        await handleGetNodeData(requestId, fileKey, nodeId, fetchSelection);
      }
    } catch (err) {
      console.error("[Figma MCP] Failed to parse message:", err);
    }
  };

  ws.onclose = (event) => {
    if (socket !== ws) return;
    socket = null;
    const closeCode = event && event.code !== undefined ? event.code : "unknown";
    console.warn(`[Figma MCP] WebSocket disconnected (Code: ${closeCode}). Reconnecting in ${reconnectDelay}ms...`);
    stopHeartbeat();
    updateBadge("disconnected");
    failPendingSyncCallbacks("Local MCP server disconnected before responding.");
    scheduleReconnect();
  };

  ws.onerror = (error) => {
    if (socket !== ws) return;
    console.error("[Figma MCP] WebSocket error:", error);
    stopHeartbeat();
    updateBadge("disconnected");
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

// 2. Respond back to WebSocket
function sendWebSocketResponse(requestId, payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    console.error("[Figma MCP] Cannot send response: WebSocket is not open.");
    return;
  }
  const response = JSON.stringify({
    requestId,
    timestamp: Date.now(),
    ...payload
  });
  console.log("[Figma MCP] Sending response:", response);
  try {
    socket.send(response);
  } catch (err) {
    console.error("[Figma MCP] Failed to send WebSocket response:", err);
  }
}

// 3. Inject inject.js into the page's MAIN world via chrome.scripting (bypasses Figma's CSP).
async function injectMainWorldScript(tabId) {
  if (injectedTabs.has(tabId)) return true;
  if (injectionInFlight.has(tabId)) return injectionInFlight.get(tabId);

  const epoch = tabEpochs.get(tabId) || 0;
  const promise = (async () => {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["inject.js"],
        world: "MAIN"
      });
      if ((tabEpochs.get(tabId) || 0) === epoch) {
        injectedTabs.add(tabId);
        console.log(`[Figma MCP] inject.js injected into MAIN world for tab ${tabId}.`);
        return true;
      }
      return false;
    } catch (err) {
      console.warn(`[Figma MCP] MAIN world injection skipped for tab ${tabId}:`, err.message);
      return false;
    }
  })();

  injectionInFlight.set(tabId, promise);
  try {
    return await promise;
  } finally {
    if (injectionInFlight.get(tabId) === promise) {
      injectionInFlight.delete(tabId);
    }
  }
}

function extractFileKeyFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") return null;
    if (!/(^|\.)figma\.com$/i.test(url.hostname)) return null;
    const match = /^\/(?:design|file|board|proto)\/([^/]+)/i.exec(url.pathname);
    if (!match) return null;
    try {
      return decodeURIComponent(match[1]) || null;
    } catch (_) {
      return match[1] || null;
    }
  } catch (_) {
    return null;
  }
}

function isFigmaDocumentUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") return false;
    if (!/(^|\.)figma\.com$/i.test(url.hostname)) return false;
    return /^\/(design|file|board|proto)\/[^/]+/i.test(url.pathname);
  } catch (_) {
    return false;
  }
}

async function getFocusedWindowId() {
  try {
    if (chrome.windows && typeof chrome.windows.getLastFocused === "function") {
      const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
      return win && typeof win.id === "number" ? win.id : null;
    }
  } catch (_) {}
  return null;
}

async function pickActiveTab(tabs) {
  const activeTabs = (tabs || []).filter(t => t && t.active);
  if (activeTabs.length <= 1) return activeTabs[0] || null;

  const focusedWindowId = await getFocusedWindowId();
  if (focusedWindowId !== null) {
    const focusedTab = activeTabs.find(t => t.windowId === focusedWindowId);
    if (focusedTab) return focusedTab;
  }

  // Fallback for environments that do not expose window focus info.
  return activeTabs.slice().sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
}

function clearTrackedSelectionIfNeeded(tabId) {
  if (!latestSelection) return;
  if (tabId !== undefined && latestSelection.tabId !== undefined && latestSelection.tabId !== tabId) {
    return;
  }
  latestSelection = null;
  if (socket && socket.readyState === WebSocket.OPEN) {
    safeSocketSend(socket, {
      event: "SELECTION_CHANGED",
      fileKey: null,
      nodeId: null,
      timestamp: Date.now()
    });
  }
}

function sendTabMessage(tabId, payload) {
  return new Promise((resolve, reject) => {
    try {
      chrome.tabs.sendMessage(tabId, payload, (response) => {
        const lastError = chrome.runtime && chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message || String(lastError)));
        } else {
          resolve(response);
        }
      });
    } catch (err) {
      reject(err);
    }
  });
}

async function dispatchQueryToTab(tabId, payload) {
  try {
    return await sendTabMessage(tabId, payload);
  } catch (err) {
    console.warn("[Figma MCP] Content script unavailable, attempting dynamic injection:", err.message);
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content.js"]
      });
    } catch (injectErr) {
      throw new Error(`Content script unavailable: ${injectErr.message || err.message}`);
    }
    try {
      return await sendTabMessage(tabId, payload);
    } catch (retryErr) {
      throw new Error(`Content script unavailable: ${retryErr.message}`);
    }
  }
}

// 4. Route request to active Figma tab content script
async function handleGetNodeData(requestId, fileKey, nodeId, fetchSelection = false) {
  try {
    const tabs = await chrome.tabs.query({ url: "https://*.figma.com/*" });
    const figmaTabs = (tabs || []).filter(t => t && t.url && isFigmaDocumentUrl(t.url));

    let targetTab = null;
    if (fetchSelection) {
      // A live selection always belongs to the currently active Figma tab.
      targetTab =
        (await pickActiveTab(figmaTabs)) ||
        (fileKey ? figmaTabs.find(t => extractFileKeyFromUrl(t.url) === fileKey) : null) ||
        figmaTabs[0] ||
        null;
    } else if (fileKey) {
      const matchingTabs = figmaTabs.filter(t => extractFileKeyFromUrl(t.url) === fileKey);
      if (matchingTabs.length === 0) {
        sendWebSocketResponse(requestId, {
          success: false,
          error: `No active Figma tab found for file key "${fileKey}". Open that file in Google Chrome or verify the fileKey.`
        });
        return;
      }
      targetTab = (await pickActiveTab(matchingTabs)) || matchingTabs[0];
    }

    if (!targetTab && !fileKey) {
      targetTab = (await pickActiveTab(figmaTabs)) || figmaTabs[0] || null;
    }

    if (targetTab) {
      console.log(`[Figma MCP] Dispatching query to tab ID: ${targetTab.id} (${targetTab.url})`);

      await injectMainWorldScript(targetTab.id);

      const payload = { action: "FETCH_NODE_DATA", fileKey, nodeId, fetchSelection };
      let response;
      try {
        response = await dispatchQueryToTab(targetTab.id, payload);
      } catch (dispatchErr) {
        sendWebSocketResponse(requestId, {
          success: false,
          error: dispatchErr.message || "Content script unavailable."
        });
        return;
      }

      if (response && response.success) {
        const result = { success: true, data: response.data };
        if (fetchSelection) {
          result.fileKey = extractFileKeyFromUrl(targetTab.url) || fileKey || null;
        }
        sendWebSocketResponse(requestId, result);
      } else {
        console.warn("[Figma MCP] Content script failed node fetch. Error:", response?.error);
        sendWebSocketResponse(requestId, { success: false, error: response?.error || "Content script failed to retrieve node data." });
      }
    } else {
      console.log("[Figma MCP] No active Figma tab found.");
      sendWebSocketResponse(requestId, { success: false, error: "No active Figma tab found in Google Chrome. Please open Figma to enable extraction." });
    }
  } catch (error) {
    console.error("[Figma MCP] Error processing node request:", error);
    sendWebSocketResponse(requestId, { success: false, error: error.message });
  }
}

// 5. Manifest V3 Service Worker Keep-Alive Management

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "figma-keep-alive") {
    console.log("[Figma MCP] Keep-alive channel connected.");
    activePorts.add(port);
    
    port.onDisconnect.addListener(() => {
      console.log("[Figma MCP] Keep-alive channel disconnected.");
      activePorts.delete(port);
    });
  }
});

chrome.alarms.create("mcp-keepalive", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "mcp-keepalive") {
    console.log("[Figma MCP] Heartbeat alarm fired.");
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      if (socket && socket.readyState === WebSocket.CONNECTING) {
        return;
      }
      console.log("[Figma MCP] WebSocket inactive. Reconnecting...");
      connectWebSocket();
    } else {
      try {
        socket.send(JSON.stringify({ event: "PING" }));
      } catch (e) {}
    }
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return;

  if (message.action === "SELECTION_CHANGED") {
    // Ignore background-tab URL changes when Chrome reports that the sender
    // is not the active tab in its window; otherwise an inactive Figma tab
    // can overwrite the live selection of the tab the user is working in.
    if (sender && sender.tab && sender.tab.active === false) {
      sendResponse({ success: true, ignored: true });
      return true;
    }

    const fileKey = typeof message.fileKey === "string" && message.fileKey ? message.fileKey : null;
    const nodeId = typeof message.nodeId === "string" && message.nodeId ? message.nodeId : null;

    if (!fileKey || !nodeId) {
      latestSelection = null;
      if (socket && socket.readyState === WebSocket.OPEN) {
        safeSocketSend(socket, {
          event: "SELECTION_CHANGED",
          fileKey,
          nodeId: null,
          timestamp: Date.now()
        });
      }
      sendResponse({ success: true });
      return true;
    }

    latestSelection = {
      fileKey,
      nodeId,
      tabId: sender && sender.tab && sender.tab.id !== undefined ? sender.tab.id : undefined,
      timestamp: Date.now()
    };
    console.log("[Figma MCP] Broadcast selection change:", nodeId);
    if (socket && socket.readyState === WebSocket.OPEN) {
      safeSocketSend(socket, {
        event: "SELECTION_CHANGED",
        fileKey,
        nodeId,
        timestamp: latestSelection.timestamp
      });
    }
    sendResponse({ success: true });
    return true;
  }

  if (message.action === "GET_POPUP_STATE") {
    sendResponse({
      wsConnected: Boolean(socket && socket.readyState === WebSocket.OPEN),
      isConnecting: Boolean(
        (socket && socket.readyState === WebSocket.CONNECTING) || reconnectTimer
      ),
      injectedTabs: Array.from(injectedTabs),
      lastSelection: latestSelection
    });
    return true;
  }

  if (message.action === "TRIGGER_RECONNECT") {
    console.log("[Figma MCP] Manual reconnect requested from popup.");
    reconnectDelay = 1000;
    connectWebSocket(true);
    sendResponse({ success: true });
    return true;
  }

  if (message.action === "TRIGGER_SYNC_SESSION") {
    console.log("[Figma MCP] Triggering session sync via MCP WebSocket...");
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      sendResponse({
        success: false,
        error: "Local MCP server is offline. Please start 'npm start' on 127.0.0.1:9223."
      });
      return true;
    }

    const syncId = `sync_${Date.now()}`;
    const timeout = setTimeout(() => {
      const entry = syncCallbacks.get(syncId);
      if (!entry) return;
      syncCallbacks.delete(syncId);
      try {
        sendResponse({ success: false, error: "Session sync timed out after 15s." });
      } catch (_) {}
    }, 15000);

    syncCallbacks.set(syncId, {
      timeout,
      callback: (resp) => {
        clearTimeout(timeout);
        try {
          sendResponse(resp);
        } catch (_) {}
      }
    });

    const sent = safeSocketSend(socket, {
      event: "TRIGGER_SYNC_SESSION",
      requestId: syncId
    });

    if (!sent) {
      clearTimeout(timeout);
      syncCallbacks.delete(syncId);
      sendResponse({
        success: false,
        error: "Failed to send session sync request to the local MCP server."
      });
    }
    return true;
  }
});

// 6. Clear injection guard on tab navigation or closure
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading") {
    bumpTabEpoch(tabId);
    injectedTabs.delete(tabId);
    clearTrackedSelectionIfNeeded(tabId);
  }

  if (changeInfo.status === "complete" && tab && isFigmaDocumentUrl(tab.url)) {
    injectMainWorldScript(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  bumpTabEpoch(tabId);
  injectedTabs.delete(tabId);
  tabEpochs.delete(tabId);
  clearTrackedSelectionIfNeeded(tabId);
});

// Initialize connection on start
connectWebSocket();
