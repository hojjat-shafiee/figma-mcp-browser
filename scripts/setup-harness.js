#!/usr/bin/env node

/**
 * Figma MCP Bridge - Multi-Harness Auto-Configurator
 * Detects installed AI host clients across Windows, macOS, and Linux
 * and safely injects the Figma MCP server configuration without syntax errors.
 */

import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.dirname(__dirname);

// Forward-slash normalized path to server/index.js (safe for Windows, macOS, Linux JSON configs)
const SERVER_INDEX_PATH = path.join(ROOT_DIR, "server", "index.js").replace(/\\/g, "/");

const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";
const homeDir = os.homedir();
const appData = process.env.APPDATA || path.join(homeDir, "AppData", "Roaming");

// Supported Harness Definitions
function getHarnessConfigs() {
  const configs = [];

  // 1. Claude Desktop
  let claudePath = null;
  if (isWin) {
    claudePath = path.join(appData, "Claude", "claude_desktop_config.json");
  } else if (isMac) {
    claudePath = path.join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  } else {
    claudePath = path.join(homeDir, ".config", "Claude", "claude_desktop_config.json");
  }
  configs.push({
    id: "claude",
    name: "Claude Desktop",
    configPath: claudePath,
    type: "mcpServers",
  });

  // 2. Cursor IDE
  // Global & Workspace Cursor MCP configs
  const cursorGlobal = isWin
    ? path.join(appData, "Cursor", "User", "globalStorage", "mcp.json")
    : isMac
    ? path.join(homeDir, "Library", "Application Support", "Cursor", "User", "globalStorage", "mcp.json")
    : path.join(homeDir, ".config", "Cursor", "User", "globalStorage", "mcp.json");
  
  configs.push({
    id: "cursor",
    name: "Cursor IDE (Global)",
    configPath: cursorGlobal,
    type: "mcpServers",
  });

  // Cursor workspace config
  configs.push({
    id: "cursor-workspace",
    name: "Cursor IDE (Workspace .cursor/mcp.json)",
    configPath: path.join(ROOT_DIR, ".cursor", "mcp.json"),
    type: "mcpServers",
  });

  // 3. Windsurf (Codeium)
  const windsurfPath = path.join(homeDir, ".codeium", "windsurf", "mcp_config.json");
  configs.push({
    id: "windsurf",
    name: "Windsurf (Codeium)",
    configPath: windsurfPath,
    type: "mcpServers",
  });

  // 4. Google Antigravity & Gemini CLI
  const antigravityGlobal = path.join(homeDir, ".gemini", "antigravity", "mcp_config.json");
  configs.push({
    id: "antigravity-global",
    name: "Google Antigravity (Global)",
    configPath: antigravityGlobal,
    type: "mcpServers",
  });

  configs.push({
    id: "antigravity",
    name: "Antigravity / Gemini CLI (Workspace)",
    configPath: path.join(ROOT_DIR, "mcp_config.json"),
    type: "mcpServers",
  });

  // 5. VS Code AI Extensions (Cline & Roo Code)
  let clinePath = null;
  let rooPath = null;
  if (isWin) {
    clinePath = path.join(appData, "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json");
    rooPath = path.join(appData, "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "settings", "cline_mcp_settings.json");
  } else if (isMac) {
    clinePath = path.join(homeDir, "Library", "Application Support", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json");
    rooPath = path.join(homeDir, "Library", "Application Support", "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "settings", "cline_mcp_settings.json");
  } else {
    clinePath = path.join(homeDir, ".config", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json");
    rooPath = path.join(homeDir, ".config", "Code", "User", "globalStorage", "rooveterinaryinc.roo-cline", "settings", "cline_mcp_settings.json");
  }

  configs.push({
    id: "cline",
    name: "VS Code Cline",
    configPath: clinePath,
    type: "mcpServers",
  });

  configs.push({
    id: "roo",
    name: "VS Code Roo Code",
    configPath: rooPath,
    type: "mcpServers",
  });

  // 6. Zed Editor
  let zedPath = null;
  if (isWin) {
    zedPath = path.join(appData, "Zed", "settings.json");
  } else {
    zedPath = path.join(homeDir, ".config", "zed", "settings.json");
  }
  configs.push({
    id: "zed",
    name: "Zed Editor",
    configPath: zedPath,
    type: "zed",
  });

  return configs;
}

function readJsonFile(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, data: {} };
  try {
    const raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "").trim();
    if (!raw) return { exists: true, data: {} };
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      console.error(`[Setup] Warning: Could not parse ${filePath}: root must be a JSON object`);
      return { exists: true, error: "root must be a JSON object" };
    }
    return { exists: true, data };
  } catch (err) {
    console.error(`[Setup] Warning: Could not parse ${filePath}: ${err.message}`);
    return { exists: true, error: err.message };
  }
}

function writeJsonFile(filePath, data, dryRun = false) {
  if (dryRun) {
    console.log(`[DRY-RUN] Would write to ${filePath}:\n${JSON.stringify(data, null, 2)}\n`);
    return true;
  }
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
    return true;
  } catch (err) {
    console.error(`[Setup] Failed to write ${filePath}: ${err.message}`);
    return false;
  }
}

function configureHarness(harness, dryRun = false) {
  const filePath = harness.configPath;
  if (!filePath) return false;

  const readResult = readJsonFile(filePath);
  if (readResult.error) {
    console.error(`[Setup] Skipped ${harness.name}: existing config could not be parsed (file left untouched).`);
    return false;
  }
  const config = readResult.data || {};

  if (harness.type === "zed") {
    // Zed context servers structure
    if (config.context_servers === undefined || config.context_servers === null) {
      config.context_servers = {};
    } else if (typeof config.context_servers !== "object" || Array.isArray(config.context_servers)) {
      console.error(`[Setup] Skipped ${harness.name}: "context_servers" is not an object.`);
      return false;
    }
    config.context_servers["figma-browser-bridge"] = {
      command: {
        path: "node",
        args: [SERVER_INDEX_PATH],
      },
    };
  } else {
    // Standard mcpServers structure
    if (config.mcpServers === undefined || config.mcpServers === null) {
      config.mcpServers = {};
    } else if (typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) {
      console.error(`[Setup] Skipped ${harness.name}: "mcpServers" is not an object.`);
      return false;
    }
    config.mcpServers["figma-browser-bridge"] = {
      command: "node",
      args: [SERVER_INDEX_PATH],
    };
  }

  const success = writeJsonFile(filePath, config, dryRun);
  if (success && !dryRun) {
    console.log(`[✓] Configured ${harness.name} -> ${filePath}`);
  }
  return success;
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  let targetHarness = "all";
  const targetIdx = args.indexOf("--harness");
  if (targetIdx !== -1) {
    const next = args[targetIdx + 1];
    if (!next || next.startsWith("--")) {
      console.error("[Setup] Error: --harness requires a harness id (for example --harness zed).");
      process.exitCode = 1;
      return;
    }
    targetHarness = next.toLowerCase();
  } else {
    const prefixed = args.find(a => a.startsWith("--harness="));
    if (prefixed) {
      const value = prefixed.slice("--harness=".length).trim().toLowerCase();
      if (!value) {
        console.error("[Setup] Error: --harness requires a harness id (for example --harness=zed).");
        process.exitCode = 1;
        return;
      }
      targetHarness = value;
    }
  }

  console.log("==================================================");
  console.log("   Figma MCP Bridge — Multi-Harness Setup Engine  ");
  console.log("==================================================");
  console.log(`Server Entry : ${SERVER_INDEX_PATH}`);
  console.log(`Platform     : ${process.platform} (${os.arch()})`);
  console.log(`Mode         : ${dryRun ? "DRY-RUN (Simulated)" : "ACTIVE CONFIGURATION"}`);
  console.log(`Target       : ${targetHarness}\n`);

  const allHarnesses = getHarnessConfigs();
  if (targetHarness !== "all" && !allHarnesses.some(h => h.id.toLowerCase() === targetHarness)) {
    console.error(`[Setup] Error: Unknown harness "${targetHarness}".`);
    console.error(`Available harnesses: ${allHarnesses.map(h => h.id).join(", ")}`);
    process.exitCode = 1;
    return;
  }

  let configuredCount = 0;
  let failedCount = 0;

  for (const harness of allHarnesses) {
    const matchesTarget = targetHarness === "all" || harness.id.toLowerCase() === targetHarness;
    if (!matchesTarget) continue;

    // Check if harness host directory exists (or if target is workspace/specific)
    const hostDir = path.dirname(harness.configPath);
    const isWorkspaceConfig = harness.id.includes("workspace") || harness.configPath.startsWith(ROOT_DIR);
    const exists = fs.existsSync(hostDir) || isWorkspaceConfig || targetHarness !== "all";

    if (exists || targetHarness !== "all") {
      const ok = configureHarness(harness, dryRun);
      if (ok) configuredCount++;
      else failedCount++;
    } else {
      console.log(`[-] Skipped ${harness.name} (Client not installed / directory absent)`);
    }
  }

  console.log("\n--------------------------------------------------");
  if (configuredCount > 0) {
    console.log(`[OK] Successfully configured ${configuredCount} AI harness client(s).`);
    console.log("Next steps:");
    console.log(" 1. Restart your AI client (Claude, Antigravity, Cursor, etc.).");
    console.log(" 2. Load the unpacked extension in Chrome from the root directory.");
    console.log(" 3. Ask your AI agent to fetch a Figma layer (e.g. get_active_selection).");
  } else if (failedCount === 0) {
    console.log("[!] No active AI client directories found for automatic injection.");
    console.log("You can manually copy the preset from harnesses/ into your client config.");
  }
  if (failedCount > 0) {
    console.error(`[Setup] Warning: ${failedCount} harness configuration(s) failed or were skipped.`);
    if (configuredCount === 0) process.exitCode = 1;
  }
  console.log("==================================================\n");
}

main();
