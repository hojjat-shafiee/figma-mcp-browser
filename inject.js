(function() {
  if (window.__figmaMcpInjected) {
    console.log("[Figma MCP Main] Script already active in main world context.");
    return;
  }
  window.__figmaMcpInjected = true;
  console.log("[Figma MCP Main] Script injected into main world context.");

  // 0. Locate the figma object — it may live on the top-level window, inside a
  //    same-origin iframe (where the Figma editor canvas runs), or it may have
  //    been manually registered via window.__figmaMCPRegister() from DevTools.
  function findFigmaInWindow(win, depth, seen) {
    if (!win || depth > 6) return null;
    if (seen.has(win)) return null;
    seen.add(win);

    try {
      if (win.figma) return win.figma;
    } catch (_) {
      // Cross-origin or restricted window property — skip silently
    }
    try {
      if (win.__figmaMCPInstance) return win.__figmaMCPInstance;
    } catch (_) {}

    let doc;
    try {
      doc = win.document;
    } catch (_) {
      return null;
    }
    if (!doc || typeof doc.querySelectorAll !== "function") return null;

    let frames;
    try {
      frames = doc.querySelectorAll("iframe");
    } catch (_) {
      return null;
    }

    for (const frame of frames) {
      try {
        const fw = frame.contentWindow;
        if (!fw) continue;
        const found = findFigmaInWindow(fw, depth + 1, seen);
        if (found) return found;
      } catch (_) {
        // Cross-origin frame — skip silently
      }
    }
    return null;
  }

  function findFigma() {
    // Priority 1: top-level window
    try {
      if (window.figma) return window.figma;
    } catch (_) {}

    // Priority 2: manually registered instance (DevTools fallback)
    try {
      if (window.__figmaMCPInstance) return window.__figmaMCPInstance;
    } catch (_) {}

    // Priority 3: recursively scan same-origin iframes
    return findFigmaInWindow(window, 0, new Set());
  }

  // DevTools registration hook. In the Figma tab console, run:
  //   injectFigma(window.figma)
  window.injectFigma = function(figmaObj) {
    window.__figmaMCPInstance = figmaObj;
    console.log("[Figma MCP] figma object registered. Bridge is ready.");
  };
  window.__figmaMCPRegister = window.injectFigma;

  // Proactive auto-detection: continually check if window.figma or canvas iframe mounts
  const autoDetectTimer = setInterval(() => {
    const f = findFigma();
    if (f) {
      clearInterval(autoDetectTimer);
      console.log("[Figma MCP] window.figma auto-detected successfully. Bridge is ready.");
    }
  }, 1000);

  function waitForFigma(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const found = findFigma();
      if (found) return resolve(found);
      const interval = 100;
      let elapsed = 0;
      const timer = setInterval(() => {
        const f = findFigma();
        if (f) {
          clearInterval(timer);
          return resolve(f);
        }
        elapsed += interval;
        if (elapsed >= timeoutMs) {
          clearInterval(timer);
          reject(new Error(
            "Timed out waiting for window.figma (checked top-level window, iframes, and manual registration). " +
            "If you can see figma in DevTools, run: window.top.__figmaMCPRegister(figma)"
          ));
        }
      }, interval);
    });
  }

  // 1. Serialization Helpers
  function isMixed(value, figma) {
    try {
      return Boolean(figma && figma.mixed !== undefined && value === figma.mixed);
    } catch (_) {
      return false;
    }
  }

  function safeGet(obj, key, fallback) {
    try {
      if (!obj) return fallback;
      const value = obj[key];
      return value === undefined ? fallback : value;
    } catch (_) {
      return fallback;
    }
  }

  function toFiniteNumber(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  }

  function toColorChannel(value) {
    const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
    return Math.max(0, Math.min(255, Math.round(n * 255)));
  }

  function serializePaints(paints, figma) {
    if (!Array.isArray(paints)) return [];
    return paints
      .filter((paint) => paint && typeof paint === "object" && !isMixed(paint, figma))
      .map((paint) => {
        const serialized = {
          type: safeGet(paint, "type", null),
          visible: safeGet(paint, "visible", true) !== false
        };
        const rawOpacity = safeGet(paint, "opacity", undefined);
        const opacity = toFiniteNumber(rawOpacity, undefined);
        if (rawOpacity !== undefined && opacity !== undefined) {
          serialized.opacity = opacity;
        }
        const color = safeGet(paint, "color", null);
        if (color && typeof color === "object") {
          serialized.color = {
            r: toColorChannel(safeGet(color, "r", 0)),
            g: toColorChannel(safeGet(color, "g", 0)),
            b: toColorChannel(safeGet(color, "b", 0)),
            a: opacity !== undefined
              ? opacity
              : toFiniteNumber(safeGet(color, "a", 1), 1)
          };
        }
        return serialized;
      });
  }

  function serializeFills(fills, figma) {
    return serializePaints(fills, figma);
  }

  function serializeStrokes(strokes, figma) {
    return serializePaints(strokes, figma);
  }

  function getDimensions(node) {
    const box = safeGet(node, "absoluteBoundingBox", null);
    const nodeWidth = toFiniteNumber(safeGet(node, "width", null), 0);
    const nodeHeight = toFiniteNumber(safeGet(node, "height", null), 0);
    const nodeX = toFiniteNumber(safeGet(node, "x", null), 0);
    const nodeY = toFiniteNumber(safeGet(node, "y", null), 0);

    if (box && typeof box === "object") {
      const width = toFiniteNumber(safeGet(box, "width", null), nodeWidth);
      const height = toFiniteNumber(safeGet(box, "height", null), nodeHeight);
      const x = toFiniteNumber(safeGet(box, "x", null), nodeX);
      const y = toFiniteNumber(safeGet(box, "y", null), nodeY);
      return {
        width,
        height,
        absoluteBoundingBox: { x, y, width, height }
      };
    }
    return {
      width: nodeWidth,
      height: nodeHeight,
      absoluteBoundingBox: {
        x: nodeX,
        y: nodeY,
        width: nodeWidth,
        height: nodeHeight
      }
    };
  }

  function getAutoLayout(node) {
    const layoutMode = safeGet(node, "layoutMode", null);
    if (typeof layoutMode === "string" && layoutMode && layoutMode !== "NONE") {
      return {
        direction: layoutMode,
        itemSpacing: toFiniteNumber(safeGet(node, "itemSpacing", 0), 0),
        padding: {
          left: toFiniteNumber(safeGet(node, "paddingLeft", 0), 0),
          right: toFiniteNumber(safeGet(node, "paddingRight", 0), 0),
          top: toFiniteNumber(safeGet(node, "paddingTop", 0), 0),
          bottom: toFiniteNumber(safeGet(node, "paddingBottom", 0), 0)
        }
      };
    }
    return null;
  }

  function getTextContext(node, figma) {
    if (safeGet(node, "type", null) === "TEXT") {
      let fontFamily = null;
      let fontWeight = null;

      const fontName = safeGet(node, "fontName", null);
      if (fontName && typeof fontName === "object" && !isMixed(fontName, figma)) {
        const family = safeGet(fontName, "family", null);
        const style = safeGet(fontName, "style", null);
        fontFamily = typeof family === "string" && family ? family : null;
        fontWeight = typeof style === "string" && style ? style : null;
      }

      const rawFontSize = safeGet(node, "fontSize", null);
      const fontSize = isMixed(rawFontSize, figma) ? null : toFiniteNumber(rawFontSize, null);
      const rawCharacters = safeGet(node, "characters", "");
      const characters = isMixed(rawCharacters, figma)
        ? ""
        : (typeof rawCharacters === "string"
          ? rawCharacters
          : (rawCharacters === null || rawCharacters === undefined ? "" : String(rawCharacters)));

      return {
        characters,
        fontSize,
        fontFamily,
        fontWeight
      };
    }
    return null;
  }

  // Accessibility (A11y) and Dev Mode specification context
  function getAccessibilityContext(node) {
    const a11y = {};

    // 1. Explicit descriptions or design system documentation
    const description = safeGet(node, "description", null);
    if (description) {
      a11y.description = description;
    }
    const documentationLinks = safeGet(node, "documentationLinks", null);
    if (Array.isArray(documentationLinks) && documentationLinks.length > 0) {
      a11y.documentationLinks = documentationLinks;
    }

    // 2. Figma Dev Mode annotations (e.g. accessibility notes, screen reader labels)
    const annotations = safeGet(node, "annotations", null);
    if (Array.isArray(annotations) && annotations.length > 0) {
      a11y.annotations = annotations
        .filter((a) => a && typeof a === "object")
        .map((a) => {
          const properties = safeGet(a, "properties", []);
          return {
            label: safeGet(a, "label", null) || null,
            properties: Array.isArray(properties) ? properties : []
          };
        });
    }

    // 3. Inferred semantic role hints to assist LLM comprehension
    const nodeType = safeGet(node, "type", null);
    if (nodeType === "TEXT") {
      const fs = safeGet(node, "fontSize", null);
      if (typeof fs === "number" && Number.isFinite(fs)) {
        if (fs >= 28) a11y.inferredRole = "heading-1";
        else if (fs >= 22) a11y.inferredRole = "heading-2";
        else if (fs >= 18) a11y.inferredRole = "heading-3";
        else a11y.inferredRole = "text";
      }
      const hyperlink = safeGet(node, "hyperlink", null);
      if (hyperlink) {
        a11y.inferredRole = "link";
        a11y.hyperlink = hyperlink;
      }
    } else if (nodeType === "FRAME" || nodeType === "COMPONENT" || nodeType === "INSTANCE") {
      const lowerName = String(safeGet(node, "name", "") || "").toLowerCase();
      if (lowerName.includes("btn") || lowerName.includes("button")) {
        a11y.inferredRole = "button";
      } else if (lowerName.includes("input") || lowerName.includes("textfield")) {
        a11y.inferredRole = "input";
      } else if (lowerName.includes("dialog") || lowerName.includes("modal")) {
        a11y.inferredRole = "dialog";
      } else if (lowerName.includes("nav") || lowerName.includes("header")) {
        a11y.inferredRole = "navigation";
      }
    }

    return Object.keys(a11y).length > 0 ? a11y : null;
  }

  function normalizePluginNode(node, figma, depth = 0, maxDepth = 40) {
    if (!node) return null;

    const visibleRaw = safeGet(node, "visible", undefined);
    const opacityRaw = safeGet(node, "opacity", undefined);
    const clipsRaw = safeGet(node, "clipsContent", undefined);
    const cornerRaw = safeGet(node, "cornerRadius", undefined);
    const strokeWeightRaw = safeGet(node, "strokeWeight", undefined);
    const strokeAlignRaw = safeGet(node, "strokeAlign", undefined);
    const blendModeRaw = safeGet(node, "blendMode", null);

    const result = {
      id: safeGet(node, "id", null),
      name: safeGet(node, "name", null),
      type: safeGet(node, "type", null),
      // false only when the layer is explicitly hidden in the editor (eye icon off).
      // Defaults to true when the property is absent (e.g. page root nodes).
      visible: visibleRaw !== false,
      opacity: toFiniteNumber(opacityRaw, 1),
      blendMode: typeof blendModeRaw === "string" && blendModeRaw ? blendModeRaw : "NORMAL",
      isMask: Boolean(safeGet(node, "isMask", false)),
      clipsContent: typeof clipsRaw === "boolean" ? clipsRaw : null,
      dimensions: getDimensions(node),
      cornerRadius: isMixed(cornerRaw, figma) ? null : toFiniteNumber(cornerRaw, 0),
      autoLayout: getAutoLayout(node),
      fills: serializeFills(safeGet(node, "fills", []), figma),
      strokes: serializeStrokes(safeGet(node, "strokes", []), figma),
      strokeWeight: isMixed(strokeWeightRaw, figma) ? null : toFiniteNumber(strokeWeightRaw, 0),
      strokeAlign: typeof strokeAlignRaw === "string" && strokeAlignRaw ? strokeAlignRaw : null,
      textContext: getTextContext(node, figma),
      accessibility: getAccessibilityContext(node),
      children: null
    };

    if (depth < maxDepth) {
      const kids = safeGet(node, "children", null);
      if (Array.isArray(kids) && kids.length > 0) {
        result.children = kids
          .map(child => normalizePluginNode(child, figma, depth + 1, maxDepth))
          .filter(Boolean);
      }
    }

    return result;
  }

  // 2. Node Query Handlers
  async function queryNodeById(nodeId) {
    const figma = await waitForFigma();

    // Figma IDs internally use colon format (e.g. 216:8485)
    const normalizedNodeId = String(nodeId || "").trim().replace(/-/g, ":");
    if (!normalizedNodeId) {
      throw new Error("Invalid or empty nodeId provided.");
    }

    let node = null;
    if (typeof figma.getNodeByIdAsync === "function") {
      node = await figma.getNodeByIdAsync(normalizedNodeId);
    } else if (typeof figma.getNodeById === "function") {
      node = figma.getNodeById(normalizedNodeId);
    }

    if (!node) {
      throw new Error(`Node ID '${nodeId}' not found in the current Figma document.`);
    }

    return normalizePluginNode(node, figma);
  }

  async function queryActiveSelection() {
    const figma = await waitForFigma();

    const page = safeGet(figma, "currentPage", null);
    const selection = page ? safeGet(page, "selection", null) : null;
    if (!selection || !Array.isArray(selection) || selection.length === 0) {
      throw new Error("No layers are currently selected in the active Figma tab.");
    }

    const node = selection.find(Boolean);
    if (!node) {
      throw new Error("No layers are currently selected in the active Figma tab.");
    }

    return normalizePluginNode(node, figma);
  }

  // 3. Message Listener
  window.addEventListener("message", async (event) => {
    if (event.source !== window) return;

    const msg = event.data;
    if (!msg || msg.source !== "figma-mcp-isolated") return;
    if (msg.action !== "FETCH_NODE_DATA") return;

    const { requestId, nodeId, fetchSelection } = msg;
    try {
      let data;
      if (fetchSelection) {
        data = await queryActiveSelection();
      } else {
        data = await queryNodeById(nodeId);
      }

      window.postMessage({
        source: "figma-mcp-main",
        action: "FETCH_NODE_DATA_RESPONSE",
        requestId,
        response: { success: true, data }
      }, "*");
    } catch (error) {
      console.error("[Figma MCP Main] Error processing request:", error);
      window.postMessage({
        source: "figma-mcp-main",
        action: "FETCH_NODE_DATA_RESPONSE",
        requestId,
        response: {
          success: false,
          error: (error && error.message) ? error.message : String(error)
        }
      }, "*");
    }
  });
})();
