import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCRIPT_PATH = path.join(__dirname, "session_sync.py");

/**
 * Intelligent Python interpreter auto-discovery across Windows, macOS, and Linux
 */
function getPythonCandidateCommands() {
  if (process.env.PYTHON_PATH) {
    return [process.env.PYTHON_PATH];
  }
  if (process.platform === "win32") {
    return ["python", "py", "python3"];
  }
  return ["python3", "python"];
}

/**
 * Execute session_sync.py with interpreter fallback and return parsed JSON.
 * A spawn failure (for example ENOENT) emits both an "error" and a "close"
 * event; the stale "close" event must not race the fallback interpreter or
 * settle the returned promise twice.
 */
function runSessionSync(args = []) {
  const candidates = getPythonCandidateCommands();

  return new Promise((resolve, reject) => {
    let index = 0;
    let settled = false;
    const spawnErrors = [];
    const safeArgs = [];
    for (const arg of args) {
      if (arg === undefined || arg === null) continue;
      safeArgs.push(String(arg));
    }

    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(value);
    };

    function tryNext() {
      if (settled) return;
      if (index >= candidates.length) {
        const detail = spawnErrors.length > 0 ? ` (${spawnErrors.join("; ")})` : "";
        return settle(
          new Error(`Python interpreter not found on system. Please ensure Python 3.10+ is installed.${detail}`)
        );
      }

      const candidate = candidates[index++];
      let proc;
      try {
        proc = spawn(candidate, [SCRIPT_PATH, "--json", ...safeArgs], {
          windowsHide: true,
        });
      } catch (err) {
        spawnErrors.push(`${candidate}: ${err.message}`);
        return tryNext();
      }

      let stdout = "";
      let stderr = "";
      let failedToStart = false;

      if (proc.stdout) {
        proc.stdout.on("data", (chunk) => {
          stdout += chunk.toString();
        });
      }

      if (proc.stderr) {
        proc.stderr.on("data", (chunk) => {
          stderr += chunk.toString();
        });
      }

      proc.on("error", (err) => {
        if (failedToStart || settled) return;
        failedToStart = true;
        spawnErrors.push(`${candidate}: ${err.message}`);
        tryNext();
      });

      proc.on("close", (code, signal) => {
        if (failedToStart || settled) return;

        const trimmedStdout = stdout.trim();
        let parsed = null;
        if (trimmedStdout) {
          try {
            parsed = JSON.parse(trimmedStdout);
          } catch (_) {}
        }

        if (code !== 0) {
          if (parsed && !parsed.success && parsed.error) {
            return settle(new Error(parsed.error));
          }
          if (signal) {
            return settle(new Error(stderr.trim() || `Session sync terminated by signal ${signal}`));
          }
          return settle(new Error(stderr.trim() || `Session sync failed with exit code ${code}`));
        }

        if (parsed) {
          return settle(null, parsed);
        }

        try {
          return settle(null, JSON.parse(trimmedStdout));
        } catch (_) {
          return settle(new Error(`Failed to parse session sync output: ${stdout || stderr}`));
        }
      });
    }

    tryNext();
  });
}

/**
 * Get active Figma session metadata from last completed login
 */
export async function getFigmaSessionStatus() {
  const result = await runSessionSync(["--status"]);
  if (!result.success) {
    throw new Error(result.error || "Unable to retrieve Figma session status");
  }
  return result.metadata;
}

/**
 * Sync active Figma session cookies into MCP Chrome Profile
 */
export async function syncFigmaSessionToBrowser() {
  const result = await runSessionSync(["--sync-mcp"]);
  if (!result.success) {
    throw new Error(result.error || "Unable to sync Figma session cookies to browser");
  }
  return result.metadata;
}

/**
 * Get active desktop & browser Figma state (active tab, file, node ID, open tabs)
 */
export async function getActiveSessionState() {
  const result = await runSessionSync(["--active-state"]);
  if (!result.success) {
    throw new Error(result.error || "Unable to retrieve active Figma session state");
  }
  return result.activeState;
}

/**
 * Fetch Figma file metadata via loaded browser session
 */
export async function fetchFigmaFileViaSession(fileKey) {
  const result = await runSessionSync(["--fetch-file", fileKey]);
  if (!result.success) {
    throw new Error(result.error || `Unable to fetch Figma file for key: ${fileKey}`);
  }
  return result;
}

/**
 * Fetch Figma node data via loaded browser session
 */
export async function fetchFigmaNodeViaSession(fileKey, nodeId) {
  const result = await runSessionSync(["--fetch-node", fileKey, nodeId]);
  if (!result.success) {
    throw new Error(result.error || `Unable to fetch Figma node ${nodeId} for file ${fileKey}`);
  }
  return result;
}

/**
 * Get comprehensive session payload (metadata, active state, cookies count, token status)
 */
export async function getLoadedSessionData() {
  const result = await runSessionSync(["--session-data"]);
  if (!result.success) {
    throw new Error(result.error || "Unable to retrieve full Figma session data");
  }
  return result;
}
