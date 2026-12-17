#!/usr/bin/env python3
"""
Figma MCP Bridge - Packaging Utility
Builds distributable release archives:
  1. Chrome Extension (.zip)
  2. Standalone MCP Server (.tar.gz)
  3. Universal Suite (.zip) — Extension, Server, Harnesses, Setup scripts, and Skills
"""

import os
import re
import sys
import json
import argparse
import zipfile
import tarfile

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST_DIR = os.path.join(ROOT_DIR, "dist")

extension_files = [
    "manifest.json",
    "background.js",
    "content.js",
    "inject.js",
    "popup.html",
    "popup.js",
    "popup.css",
    "icons/icon16.png",
    "icons/icon48.png",
    "icons/icon128.png",
    "icons/icon.svg",
    "LICENSE",
]

server_files = [
    ("server/index.js", "index.js"),
    ("server/session_manager.js", "session_manager.js"),
    ("server/session_sync.py", "session_sync.py"),
    ("server/package.json", "package.json"),
    ("server/package-lock.json", "package-lock.json"),
    ("LICENSE", "LICENSE"),
]

root_items = [
    ("setup.bat", "setup.bat"),
    ("setup.sh", "setup.sh"),
    ("package.json", "package.json"),
    ("package-lock.json", "package-lock.json"),
    ("README.md", "README.md"),
    ("LICENSE", "LICENSE"),
    ("bin/figma-mcp-browser.js", "bin/figma-mcp-browser.js"),
    ("scripts/setup-harness.js", "scripts/setup-harness.js"),
]


def fail(message):
    print(f"[Package] Error: {message}", file=sys.stderr)
    sys.exit(1)


def main():
    parser = argparse.ArgumentParser(description="Build Figma MCP Bridge release archives")
    parser.add_argument("--version", default=None, help="Override version from package.json")
    args = parser.parse_args()

    pkg_path = os.path.join(ROOT_DIR, "package.json")
    try:
        with open(pkg_path, "r", encoding="utf-8") as f:
            pkg = json.load(f)
    except Exception as err:
        fail(f"Unable to read {pkg_path}: {err}")

    version = str(args.version or pkg.get("version") or "").strip()
    if version.startswith("v"):
        version = version[1:]
    if not version:
        fail("No version found in package.json and no --version provided.")
    if not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z._+-]*", version):
        fail(f"Invalid version string: {version!r}")

    required_paths = set(extension_files)
    required_paths.update(src for src, _ in server_files)
    required_paths.update(src for src, _ in root_items)
    missing = sorted(p for p in required_paths if not os.path.isfile(os.path.join(ROOT_DIR, p)))
    if missing:
        fail("Required packaging input(s) missing: " + ", ".join(missing))

    os.makedirs(DIST_DIR, exist_ok=True)

    extension_zip_path = os.path.join(DIST_DIR, f"figma-mcp-bridge-{version}.zip")
    server_tar_path = os.path.join(DIST_DIR, f"figma-mcp-server-{version}.tar.gz")
    suite_zip_path = os.path.join(DIST_DIR, f"figma-mcp-universal-suite-{version}.zip")

    print(f"[*] Packaging Figma MCP Bridge Suite v{version}...")

    # 1. Package Chrome Extension
    print(f"\n[*] 1. Building Chrome extension zip: {extension_zip_path}")
    with zipfile.ZipFile(extension_zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for rel_path in extension_files:
            full_path = os.path.join(ROOT_DIR, rel_path)
            zf.write(full_path, arcname=rel_path)
            print(f"  + {rel_path}")

    # 2. Package Local MCP Server
    print(f"\n[*] 2. Building MCP server tarball: {server_tar_path}")
    with tarfile.open(server_tar_path, "w:gz") as tf:
        for src_rel, arcname in server_files:
            full_path = os.path.join(ROOT_DIR, src_rel)
            tf.add(full_path, arcname=arcname)
            print(f"  + {arcname} (from {src_rel})")

    # 3. Package Universal Suite (.zip)
    print(f"\n[*] 3. Building Universal Suite zip: {suite_zip_path}")
    with zipfile.ZipFile(suite_zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        # Extension in extension/ subfolder
        for rel_path in extension_files:
            full_path = os.path.join(ROOT_DIR, rel_path)
            zf.write(full_path, arcname=f"extension/{rel_path}")

        # Server in server/ subfolder
        for src_rel, arcname in server_files:
            full_path = os.path.join(ROOT_DIR, src_rel)
            zf.write(full_path, arcname=f"server/{arcname}")

        # Root launchers and scripts
        for src_rel, arcname in root_items:
            full_path = os.path.join(ROOT_DIR, src_rel)
            zf.write(full_path, arcname=arcname)
            print(f"  + {arcname}")

        # Harness presets
        harnesses_dir = os.path.join(ROOT_DIR, "harnesses")
        if os.path.exists(harnesses_dir):
            for h in sorted(os.listdir(harnesses_dir)):
                full_path = os.path.join(harnesses_dir, h)
                if os.path.isfile(full_path):
                    zf.write(full_path, arcname=f"harnesses/{h}")
                    print(f"  + harnesses/{h}")

        # Skills
        skills_dir = os.path.join(ROOT_DIR, ".agents", "skills")
        if os.path.exists(skills_dir):
            for root, _, files in os.walk(skills_dir):
                for file in sorted(files):
                    full_path = os.path.join(root, file)
                    rel = os.path.relpath(full_path, skills_dir).replace(os.sep, "/")
                    zf.write(full_path, arcname=f"skills/{rel}")
                    print(f"  + skills/{rel}")

    print(f"\n[OK] All 3 release artifacts successfully generated in {DIST_DIR}:")
    print(f"    - {os.path.basename(extension_zip_path)} ({os.path.getsize(extension_zip_path):,} bytes)")
    print(f"    - {os.path.basename(server_tar_path)} ({os.path.getsize(server_tar_path):,} bytes)")
    print(f"    - {os.path.basename(suite_zip_path)} ({os.path.getsize(suite_zip_path):,} bytes)")


if __name__ == "__main__":
    main()
