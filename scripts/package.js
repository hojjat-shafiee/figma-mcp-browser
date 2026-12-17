#!/usr/bin/env node

/**
 * Cross-platform packaging bridge
 * Runs scripts/package.py to build distribution zip and tarball
 */

import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const scriptPath = path.join(__dirname, "package.py");

function getPythonCandidates() {
  if (process.env.PYTHON_PATH) return [process.env.PYTHON_PATH];
  if (process.platform === "win32") return ["python", "py", "python3"];
  return ["python3", "python"];
}

const candidates = getPythonCandidates();
const extraArgs = process.argv.slice(2);
let index = 0;

function run() {
  if (index >= candidates.length) {
    console.error("[Package] Error: No Python interpreter found on PATH (tried " + candidates.join(", ") + ").");
    process.exit(1);
  }

  const cmd = candidates[index++];
  let proc;
  try {
    proc = spawn(cmd, [scriptPath, ...extraArgs], { stdio: "inherit", windowsHide: true });
  } catch (_) {
    return run();
  }

  let failedToStart = false;

  proc.on("error", () => {
    if (failedToStart) return;
    failedToStart = true;
    run();
  });

  proc.on("close", (code, signal) => {
    if (failedToStart) return;
    if (signal) {
      console.error(`[Package] Packaging terminated by signal ${signal}.`);
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
}

run();
