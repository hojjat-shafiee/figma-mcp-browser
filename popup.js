/**
 * Figma MCP Bridge - Extension Popup Controller
 * Displays bridge connectivity, active Figma document metadata, and session status.
 */

document.addEventListener("DOMContentLoaded", () => {
  const wsDot = document.getElementById("wsDot");
  const wsStatusText = document.getElementById("wsStatusText");
  const bridgeStatusBadge = document.getElementById("bridgeStatusBadge");
  const figmaDot = document.getElementById("figmaDot");
  const figmaFileKey = document.getElementById("figmaFileKey");
  const figmaNodeId = document.getElementById("figmaNodeId");
  const figmaInjected = document.getElementById("figmaInjected");
  const sessionDot = document.getElementById("sessionDot");
  const sessionUser = document.getElementById("sessionUser");
  const sessionStatus = document.getElementById("sessionStatus");
  const btnReconnect = document.getElementById("btnReconnect");
  const btnRefreshTabs = document.getElementById("btnRefreshTabs");
  const btnSyncSession = document.getElementById("btnSyncSession");
  const toast = document.getElementById("statusToast");

  let toastTimer = null;
  let updatePromise = null;
  let updateQueued = false;

  const FIGMA_DOC_TYPES = new Set(["design", "file", "board", "proto"]);

  function parseFigmaTabUrl(urlString) {
    try {
      const url = new URL(urlString);
      const hostname = url.hostname.toLowerCase();
      if (hostname !== "figma.com" && !hostname.endsWith(".figma.com")) return null;
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length < 2) return null;
      if (!FIGMA_DOC_TYPES.has(parts[0].toLowerCase())) return null;
      let fileKey;
      try {
        fileKey = decodeURIComponent(parts[1]);
      } catch (_) {
        fileKey = parts[1];
      }
      if (!fileKey) return null;
      const nodeParam = url.searchParams.get("node-id");
      return {
        fileKey,
        nodeId: nodeParam ? nodeParam.replace(/-/g, ":") : null,
      };
    } catch (_) {
      return null;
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

  async function pickActiveTab(figmaTabs) {
    const activeTabs = figmaTabs.filter(t => t && t.active);
    if (activeTabs.length === 1) return activeTabs[0];

    const pool = activeTabs.length > 0 ? activeTabs : figmaTabs;
    const focusedWindowId = await getFocusedWindowId();
    if (focusedWindowId !== null) {
      const focusedTab = pool.find(t => t.windowId === focusedWindowId);
      if (focusedTab) return focusedTab;
    }
    return pool.slice().sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  }

  function showToast(message, type = "success", duration = 3000) {
    if (toastTimer) clearTimeout(toastTimer);
    toast.textContent = message;
    toast.className = `toast toast-${type === "error" ? "error" : "success"}`;
    toastTimer = setTimeout(() => {
      toast.className = "toast hidden";
      toastTimer = null;
    }, duration);
  }

  async function findFigmaCookie(name) {
    const urls = ["https://www.figma.com/", "https://www.figma.com"];
    for (const url of urls) {
      try {
        const cookie = await chrome.cookies.get({ url, name });
        if (cookie) return cookie;
      } catch (_) {}
    }
    return null;
  }

  function isCookieValid(cookie) {
    if (!cookie || !cookie.value) return false;
    if (typeof cookie.expirationDate === "number" && cookie.expirationDate > 0) {
      return cookie.expirationDate * 1000 > Date.now();
    }
    return true;
  }

  async function runUpdateUI() {
    try {
      // 1. Query background service worker state
      const state = await chrome.runtime.sendMessage({ action: "GET_POPUP_STATE" }).catch(() => null);

      if (state && state.wsConnected) {
        wsDot.className = "status-dot dot-green";
        wsStatusText.textContent = "Connected (Ready)";
        bridgeStatusBadge.textContent = "Connected";
        bridgeStatusBadge.className = "badge badge-connected";
      } else if (state?.isConnecting) {
        wsDot.className = "status-dot dot-amber";
        wsStatusText.textContent = "Reconnecting...";
        bridgeStatusBadge.textContent = "Connecting";
        bridgeStatusBadge.className = "badge badge-reconnecting";
      } else {
        wsDot.className = "status-dot dot-red";
        wsStatusText.textContent = "Offline (Port 9223)";
        bridgeStatusBadge.textContent = "Offline";
        bridgeStatusBadge.className = "badge badge-disconnected";
      }

      // 2. Query active tabs for Figma
      const tabs = await chrome.tabs.query({ url: "https://*.figma.com/*" });
      const figmaTabs = (tabs || []).filter(t => t && parseFigmaTabUrl(t.url));

      if (figmaTabs.length > 0) {
        const activeTab = await pickActiveTab(figmaTabs);
        figmaDot.className = "status-dot dot-green";

        // Parse File Key and Node ID from active tab URL
        const parsed = parseFigmaTabUrl(activeTab.url);
        if (parsed) {
          const parsedFileKey = parsed.fileKey;
          figmaFileKey.textContent = parsedFileKey.length > 16
            ? parsedFileKey.substring(0, 16) + "..."
            : parsedFileKey;
          figmaFileKey.title = parsedFileKey;

          if (parsed.nodeId) {
            figmaNodeId.textContent = parsed.nodeId;
          } else if (
            state?.lastSelection?.nodeId &&
            (!state.lastSelection.fileKey || state.lastSelection.fileKey === parsedFileKey)
          ) {
            figmaNodeId.textContent = state.lastSelection.nodeId;
          } else {
            figmaNodeId.textContent = "(None selected)";
          }

          const isInjected = state?.injectedTabs?.includes(activeTab.id);
          figmaInjected.textContent = isInjected ? "Active (MAIN world)" : "Pending Tool Call";
          figmaInjected.style.color = isInjected ? "#10b981" : "#94a3b8";
        } else {
          figmaFileKey.textContent = "Figma Tab Active";
          figmaFileKey.title = "";
          figmaNodeId.textContent = "-";
          figmaInjected.textContent = "Pending Tool Call";
          figmaInjected.style.color = "#94a3b8";
        }
      } else {
        figmaDot.className = "status-dot dot-gray";
        figmaFileKey.textContent = "No tab found";
        figmaFileKey.title = "";
        figmaNodeId.textContent = "None";
        figmaInjected.textContent = "No";
        figmaInjected.style.color = "#94a3b8";
      }

      // 3. Query cookies for active Figma session
      try {
        const sessionCookie = await findFigmaCookie("figma.session");
        const authCookie = await findFigmaCookie("__Host-figma.authn");
        const activeCookie = isCookieValid(sessionCookie)
          ? sessionCookie
          : (isCookieValid(authCookie) ? authCookie : null);

        if (activeCookie) {
          sessionDot.className = "status-dot dot-green";
          sessionStatus.textContent = "Authenticated Cookie Active";

          // Check user identity if available
          const prefsCookie = await findFigmaCookie("__Host-figma.user_prefs");
          sessionUser.textContent = isCookieValid(prefsCookie) ? "Logged In (Chrome)" : "Active Session";
        } else {
          sessionDot.className = "status-dot dot-amber";
          sessionStatus.textContent = "No Web Cookie (Sync Desktop?)";
          sessionUser.textContent = "Not logged in (Web)";
        }
      } catch (err) {
        sessionDot.className = "status-dot dot-gray";
        sessionStatus.textContent = "Cookie inspection unavailable";
        sessionUser.textContent = "Unknown";
      }
      return true;
    } catch (err) {
      console.error("[Figma MCP Popup] Error updating UI:", err);
      return false;
    }
  }

  function updateUI() {
    if (updatePromise) {
      updateQueued = true;
      return updatePromise;
    }
    updatePromise = (async () => {
      let ok = true;
      do {
        updateQueued = false;
        ok = await runUpdateUI();
      } while (updateQueued);
      return ok;
    })().finally(() => {
      updatePromise = null;
    });
    return updatePromise;
  }

  // Action listeners
  btnReconnect.addEventListener("click", async () => {
    btnReconnect.disabled = true;
    showToast("Reconnecting WebSocket...", "success", 2000);
    try {
      const res = await chrome.runtime.sendMessage({ action: "TRIGGER_RECONNECT" });
      if (res && res.success === false) {
        showToast(res.error || "Reconnect failed", "error", 3000);
      }
    } catch (err) {
      showToast(err?.message || "Failed to contact background service worker", "error", 3000);
    }
    setTimeout(() => {
      btnReconnect.disabled = false;
      updateUI();
    }, 1200);
  });

  btnRefreshTabs.addEventListener("click", async () => {
    btnRefreshTabs.disabled = true;
    const ok = await updateUI();
    showToast(ok ? "Tabs & status refreshed" : "Failed to refresh status", ok ? "success" : "error", 1500);
    setTimeout(() => {
      btnRefreshTabs.disabled = false;
    }, 500);
  });

  btnSyncSession.addEventListener("click", async () => {
    btnSyncSession.disabled = true;
    showToast("Syncing session from Desktop / Chrome...", "success", 2500);
    try {
      const res = await chrome.runtime.sendMessage({ action: "TRIGGER_SYNC_SESSION" });
      if (res && res.success) {
        const synced = res.metadata && typeof res.metadata.syncedCookies === "number"
          ? ` (${res.metadata.syncedCookies} cookies)`
          : "";
        showToast(`Session synced successfully${synced}!`, "success", 3000);
      } else {
        showToast(res?.error || "Session sync failed", "error", 3000);
      }
    } catch (err) {
      showToast(err?.message || "Failed to reach background service worker", "error", 3000);
    } finally {
      btnSyncSession.disabled = false;
      updateUI();
    }
  });

  // Initial load
  updateUI();
  // Refresh interval while popup is open
  setInterval(updateUI, 2000);
});
