/**
 * Figma MCP Bridge - Content Script
 * Executes inside figma.com tabs. Handles script injection, polls URL selection
 * changes, and proxies node query requests to the MAIN world script (inject.js).
 */

(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : window;
  if (root.__figmaMcpContentScriptLoaded) {
    console.log("[Figma MCP Content] Content script already initialized in this tab context.");
    return;
  }
  root.__figmaMcpContentScriptLoaded = true;

  // 1. Maintain Keep-Alive connection to the service worker
  let keepAlivePort = null;
  let keepAliveReconnectTimer = null;

  function scheduleKeepAliveReconnect(delay) {
    if (keepAliveReconnectTimer) return;
    keepAliveReconnectTimer = setTimeout(() => {
      keepAliveReconnectTimer = null;
      connectKeepAlive();
    }, delay);
  }

  function connectKeepAlive() {
    try {
      if (!chrome.runtime || !chrome.runtime.id) {
        return;
      }
      keepAlivePort = chrome.runtime.connect({ name: "figma-keep-alive" });
      keepAlivePort.onDisconnect.addListener(() => {
        // Read lastError to avoid "Unchecked runtime.lastError" warnings.
        void chrome.runtime.lastError;
        console.log("[Figma MCP Content] Keep-alive port disconnected. Reconnecting...");
        scheduleKeepAliveReconnect(1000);
      });
    } catch (err) {
      // Service worker might be offline or starting up
      scheduleKeepAliveReconnect(2000);
    }
  }
  connectKeepAlive();

  // 2. URL Parsing Utility
  function parseCurrentUrl() {
    try {
      const url = new URL(window.location.href);
      const hostname = url.hostname.toLowerCase();
      if (hostname !== "figma.com" && !hostname.endsWith(".figma.com")) {
        return { fileKey: null, nodeId: null };
      }
      const pathParts = url.pathname.split("/").filter(Boolean);

      let fileKey = null;
      if (pathParts.length >= 2) {
        const section = pathParts[0].toLowerCase();
        if (section === "design" || section === "file" || section === "board" || section === "proto") {
          try {
            fileKey = decodeURIComponent(pathParts[1]) || null;
          } catch (_) {
            fileKey = pathParts[1] || null;
          }
        }
      }

      const nodeIdParam = fileKey ? url.searchParams.get("node-id") : null;
      const nodeId = nodeIdParam ? nodeIdParam.replace(/-/g, ":") : null;

      return { fileKey, nodeId };
    } catch (e) {
      console.error("[Figma MCP Content] Error parsing URL:", e);
      return { fileKey: null, nodeId: null };
    }
  }

  // 3. Selection Tracking Poller
  let lastFileKey = null;
  let lastNodeId = null;

  function safeSendRuntimeMessage(message, callback) {
    try {
      if (!chrome.runtime || !chrome.runtime.id) return false;
      chrome.runtime.sendMessage(message, () => {
        void chrome.runtime.lastError;
        if (typeof callback === "function") callback();
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  function pollSelectionChanges(force = false) {
    const { fileKey, nodeId } = parseCurrentUrl();
    const changed = fileKey !== lastFileKey || nodeId !== lastNodeId;
    if (!changed && !force) return;

    const hadTrackedLocation = Boolean(lastFileKey || lastNodeId);
    lastFileKey = fileKey;
    lastNodeId = nodeId;

    if (fileKey && nodeId) {
      console.log(`[Figma MCP Content] Selection change detected. File: ${fileKey}, Node: ${nodeId}`);
      safeSendRuntimeMessage({
        action: "SELECTION_CHANGED",
        fileKey,
        nodeId
      });
    } else if (hadTrackedLocation) {
      // Notify the background that this tab no longer points at a selected
      // node (or left the document entirely) so stale selection is cleared.
      safeSendRuntimeMessage({
        action: "SELECTION_CHANGED",
        fileKey: fileKey || null,
        nodeId: null
      });
    }
  }

  // Poll URL changes every 500ms
  setInterval(pollSelectionChanges, 500);
  window.addEventListener("popstate", () => pollSelectionChanges());
  window.addEventListener("hashchange", () => pollSelectionChanges());
  // When this tab becomes active again, re-announce its current location so
  // the background's tracked selection reflects the newly focused tab.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      pollSelectionChanges(true);
    }
  });

  // 4. MAIN World Message Bridge
  const pendingCallbacks = new Map();

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;

    const msg = event.data;
    if (!msg || msg.source !== "figma-mcp-main") return;

    if (msg.action === "FETCH_NODE_DATA_RESPONSE") {
      const entry = pendingCallbacks.get(msg.requestId);
      if (entry) {
        clearTimeout(entry.timeout);
        pendingCallbacks.delete(msg.requestId);
        try {
          entry.callback(msg.response || { success: false, error: "Malformed response from inject.js" });
        } catch (err) {
          console.error("[Figma MCP Content] Error delivering response callback:", err);
        }
      }
    }
  });

  // Helper to query inject.js
  function executeFetch(fileKey, nodeId, fetchSelection, sendResponse) {
    const requestId = Math.random().toString(36).substring(2, 15) + Date.now().toString(36);
    let timeout = null;

    try {
      timeout = setTimeout(() => {
        if (pendingCallbacks.has(requestId)) {
          pendingCallbacks.delete(requestId);
          try {
            sendResponse({ success: false, error: "Timed out waiting for response from inject.js" });
          } catch (_) {}
        }
      }, 9500);

      pendingCallbacks.set(requestId, { callback: sendResponse, timeout });

      window.postMessage({
        source: "figma-mcp-isolated",
        action: "FETCH_NODE_DATA",
        requestId,
        fileKey,
        nodeId,
        fetchSelection
      }, "*");
    } catch (error) {
      if (timeout) clearTimeout(timeout);
      pendingCallbacks.delete(requestId);
      console.error("[Figma MCP Content] Message dispatch to MAIN world failed:", error);
      try {
        sendResponse({ success: false, error: error.message || String(error) });
      } catch (_) {}
    }
  }

  function resolveTarget(fileKey, nodeId) {
    if (fileKey && nodeId) return { fileKey, nodeId };
    const current = parseCurrentUrl();

    const finalFileKey = fileKey || current.fileKey || (nodeId ? null : lastFileKey);
    if (!finalFileKey) return { fileKey: null, nodeId: null };

    let finalNodeId = nodeId || null;
    if (!finalNodeId) {
      if (current.nodeId && current.fileKey === finalFileKey) {
        finalNodeId = current.nodeId;
      } else if (lastNodeId && lastFileKey === finalFileKey) {
        finalNodeId = lastNodeId;
      }
    }
    return { fileKey: finalFileKey, nodeId: finalNodeId };
  }

  // 5. Message listener from Background Service Worker
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || typeof request !== "object") return;
    if (request.action !== "FETCH_NODE_DATA") return;

    const fetchSelection = Boolean(request.fetchSelection);

    if (fetchSelection) {
      const fileKey = request.fileKey || parseCurrentUrl().fileKey || lastFileKey;
      executeFetch(fileKey, null, true, sendResponse);
      return true;
    }

    if (request.fileKey && request.nodeId) {
      executeFetch(request.fileKey, request.nodeId, false, sendResponse);
      return true;
    }

    const target = resolveTarget(request.fileKey || null, request.nodeId || null);
    if (!target.fileKey || !target.nodeId) {
      sendResponse({ success: false, error: "Could not resolve fileKey or nodeId from active tab." });
      return true;
    }

    executeFetch(target.fileKey, target.nodeId, false, sendResponse);
    return true; // Keep message channel open for asynchronous response
  });

  // Initial Selection Run
  pollSelectionChanges();
})();
