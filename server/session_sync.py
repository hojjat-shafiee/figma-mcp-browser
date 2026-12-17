"""
Figma Session Sync Utility
Extracts active session cookies from the last completed Figma login
(Figma Desktop or Chrome) and syncs them into the MCP browser profile.
"""

import os
import sys
import re
import json
import math
import time
import uuid
import base64
import shutil
import sqlite3
import hashlib
import ctypes
import argparse
import tempfile
import subprocess
import urllib.parse
import urllib.error
import urllib.request
from datetime import datetime, timezone
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

try:
    from ctypes import wintypes
except Exception:  # pragma: no cover - non-Windows platforms
    wintypes = None

is_windows = sys.platform == 'win32'
if is_windows and wintypes is not None:
    kernel32 = ctypes.windll.kernel32
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.GetCurrentProcess.argtypes = []
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.DuplicateHandle.argtypes = [
        wintypes.HANDLE, wintypes.HANDLE, wintypes.HANDLE,
        ctypes.POINTER(wintypes.HANDLE), wintypes.DWORD, wintypes.BOOL, wintypes.DWORD
    ]
    kernel32.DuplicateHandle.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.GetFileType.argtypes = [wintypes.HANDLE]
    kernel32.GetFileType.restype = wintypes.DWORD
    kernel32.SetFilePointer.argtypes = [
        wintypes.HANDLE, wintypes.LONG, ctypes.POINTER(wintypes.LONG), wintypes.DWORD
    ]
    kernel32.SetFilePointer.restype = wintypes.DWORD
    kernel32.ReadFile.argtypes = [
        wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID
    ]
    kernel32.ReadFile.restype = wintypes.BOOL
    kernel32.GetLastError.argtypes = []
    kernel32.GetLastError.restype = wintypes.DWORD
    GetFinalPathNameByHandleW = kernel32.GetFinalPathNameByHandleW
    GetFinalPathNameByHandleW.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]
    GetFinalPathNameByHandleW.restype = wintypes.DWORD
else:
    kernel32 = None
    GetFinalPathNameByHandleW = None

CHROME_EPOCH_DIFF_SECONDS = 11644473600
FIGMA_FILE_PATH_RE = re.compile(r'^(?:(?:https?://[^/]+)?/)?(?:file|design|board|proto)/([A-Za-z0-9_-]+)', re.IGNORECASE)
PAT_ENV_KEYS = ('FIGMA_PERSONAL_ACCESS_TOKEN', 'FIGMA_API_KEY', 'FIGMA_TOKEN')

COOKIE_DEFAULTS = {
    'creation_utc': 0,
    'host_key': '',
    'top_frame_site_key': '',
    'name': '',
    'value': '',
    'encrypted_value': b'',
    'path': '/',
    'expires_utc': 0,
    'is_secure': 0,
    'is_httponly': 0,
    'last_access_utc': 0,
    'has_expires': 0,
    'is_persistent': 0,
    'priority': 1,
    'samesite': -1,
    'source_scheme': 0,
    'source_port': 443,
    'last_update_utc': 0,
    'source_type': 0,
    'has_cross_site_ancestor': 0,
}


def chrome_time_now():
    return int((time.time() + CHROME_EPOCH_DIFF_SECONDS) * 1_000_000)


def chrome_time_to_dt(microseconds):
    if not microseconds:
        return None
    epoch_diff = CHROME_EPOCH_DIFF_SECONDS
    seconds = (float(microseconds) / 1000000.0) - epoch_diff
    try:
        return datetime.fromtimestamp(seconds, tz=timezone.utc).isoformat()
    except Exception:
        return None


def is_cookie_expired(cookie, now_utc=None):
    if not isinstance(cookie, dict):
        return True
    expires_utc = cookie.get('expires_utc')
    has_expires = cookie.get('has_expires')
    if has_expires is None:
        has_expires = 1 if expires_utc else 0
    try:
        if not has_expires or not expires_utc:
            return False
        expires_utc = int(expires_utc)
    except Exception:
        return False
    if expires_utc <= 0:
        return False
    now = chrome_time_now() if now_utc is None else int(now_utc)
    return expires_utc <= now


def is_figma_host(host):
    if not isinstance(host, str):
        return False
    normalized = host.strip().lower().lstrip('.').rstrip('.')
    if not normalized:
        return False
    return normalized == 'figma.com' or normalized.endswith('.figma.com')


def get_figma_settings_path():
    if is_windows:
        appdata = os.environ.get('APPDATA') or os.path.join(
            os.path.expanduser('~'), 'AppData', 'Roaming'
        )
        return os.path.join(appdata, 'Figma', 'settings.json')
    if sys.platform == 'darwin':
        return os.path.join(os.path.expanduser('~'), 'Library', 'Application Support', 'Figma', 'settings.json')
    return os.path.join(os.path.expanduser('~'), '.config', 'Figma', 'settings.json')


def get_figma_desktop_profile_dir():
    if is_windows:
        appdata = os.environ.get('APPDATA') or os.path.join(
            os.path.expanduser('~'), 'AppData', 'Roaming'
        )
        return os.path.join(appdata, 'Figma', 'DesktopProfile')
    if sys.platform == 'darwin':
        return os.path.join(os.path.expanduser('~'), 'Library', 'Application Support', 'Figma', 'DesktopProfile')
    return os.path.join(os.path.expanduser('~'), '.config', 'Figma', 'DesktopProfile')


def get_chrome_user_data_dir():
    if is_windows:
        localappdata = os.environ.get('LOCALAPPDATA') or os.path.join(
            os.path.expanduser('~'), 'AppData', 'Local'
        )
        return os.path.join(localappdata, 'Google', 'Chrome', 'User Data')
    if sys.platform == 'darwin':
        return os.path.join(os.path.expanduser('~'), 'Library', 'Application Support', 'Google', 'Chrome')
    return os.path.join(os.path.expanduser('~'), '.config', 'google-chrome')


def get_mcp_profile_dir():
    return os.path.join(os.path.expanduser('~'), '.cache', 'chrome-devtools-mcp', 'chrome-profile')


def get_dpapi_key(local_state_path):
    if not os.path.exists(local_state_path) or not is_windows:
        return None
    try:
        with open(local_state_path, 'r', encoding='utf-8-sig') as f:
            local_state = json.load(f)
        if not isinstance(local_state, dict):
            return None
        os_crypt = local_state.get('os_crypt')
        if not isinstance(os_crypt, dict):
            return None
        encrypted_key_b64 = os_crypt.get('encrypted_key')
        if not isinstance(encrypted_key_b64, str) or not encrypted_key_b64:
            return None
        try:
            encrypted_key_raw = base64.b64decode(encrypted_key_b64, validate=True)
        except Exception:
            return None
        if not encrypted_key_raw.startswith(b'DPAPI'):
            return None
        encrypted_key = encrypted_key_raw[5:]  # strip DPAPI prefix
        if not encrypted_key:
            return None
        ps_cmd = (
            "Add-Type -AssemblyName System.Security; "
            f"$enc = [System.Convert]::FromBase64String('{base64.b64encode(encrypted_key).decode()}'); "
            "[System.Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser))"
        )
        result = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            capture_output=True,
            text=True,
            check=True,
            timeout=20,
        )
        key_b64 = result.stdout.strip()
        if not key_b64:
            return None
        key = base64.b64decode(key_b64)
        if len(key) not in (16, 24, 32):
            return None
        return key
    except Exception:
        return None


def _normalize_win_path(file_path):
    if not isinstance(file_path, str) or not file_path.strip():
        return None
    normalized = file_path.strip()
    if normalized.startswith('\\\\?\\UNC\\'):
        normalized = '\\\\' + normalized[8:]
    elif normalized.startswith('\\\\?\\'):
        normalized = normalized[4:]
    try:
        normalized = os.path.abspath(normalized)
    except Exception:
        pass
    return os.path.normcase(os.path.normpath(normalized))


def read_db_from_handle(pid, handle_val, dst_path):
    if not is_windows or not kernel32:
        return False
    h_proc = kernel32.OpenProcess(0x0040, False, pid)
    if not h_proc:
        raise RuntimeError(f"Could not open process PID {pid}")
    h_curr = kernel32.GetCurrentProcess()
    target_h = wintypes.HANDLE()
    orig_pos = None
    try:
        r = kernel32.DuplicateHandle(
            h_proc, ctypes.c_void_p(handle_val), h_curr, ctypes.byref(target_h), 0, False, 2
        )
        if not r:
            raise RuntimeError(f"DuplicateHandle failed for PID {pid}, handle {handle_val}")

        orig_pos = kernel32.SetFilePointer(target_h, 0, None, 1)
        start_pos = kernel32.SetFilePointer(target_h, 0, None, 0)
        if start_pos == 0xFFFFFFFF and kernel32.GetLastError() != 0:
            raise RuntimeError(f"Could not seek Cookies database handle for PID {pid}")

        chunk_sz = 64 * 1024
        buf = ctypes.create_string_buffer(chunk_sz)
        read_bytes = wintypes.DWORD()
        total_written = 0

        with open(dst_path, 'wb') as f:
            while True:
                succ = kernel32.ReadFile(target_h, buf, chunk_sz, ctypes.byref(read_bytes), None)
                if not succ:
                    raise RuntimeError(
                        f"ReadFile failed for PID {pid}, handle {handle_val} (Win32 error {kernel32.GetLastError()})"
                    )
                if read_bytes.value == 0:
                    break
                f.write(buf.raw[:read_bytes.value])
                total_written += read_bytes.value

        if total_written == 0:
            raise RuntimeError(f"Cookies database handle for PID {pid} was empty")
        return True
    finally:
        if getattr(target_h, 'value', None):
            if orig_pos is not None and orig_pos != 0xFFFFFFFF:
                try:
                    kernel32.SetFilePointer(target_h, orig_pos, None, 0)
                except Exception:
                    pass
            try:
                kernel32.CloseHandle(target_h)
            except Exception:
                pass
        try:
            kernel32.CloseHandle(h_proc)
        except Exception:
            pass


def find_open_cookies_handle(process_name_pattern="figma", target_cookies_path=None):
    if not is_windows or not kernel32:
        return None, None, None
    ps_cmd = f'Get-Process | Where-Object {{ $_.ProcessName -match "{process_name_pattern}" }} | Select-Object -ExpandProperty Id'
    try:
        res = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            capture_output=True,
            text=True,
            timeout=20,
        )
    except Exception:
        return None, None, None
    pids = [int(p.strip()) for p in res.stdout.strip().split() if p.strip().isdigit()]

    h_curr = kernel32.GetCurrentProcess()
    path_buf = (wintypes.WCHAR * 1024)()
    target_norm = _normalize_win_path(target_cookies_path) if target_cookies_path else None

    for pid in pids:
        h_proc = kernel32.OpenProcess(0x0040, False, pid)
        if not h_proc:
            continue
        try:
            for h_val in range(4, 16000, 4):
                target_h = wintypes.HANDLE()
                try:
                    r = kernel32.DuplicateHandle(
                        h_proc, ctypes.c_void_p(h_val), h_curr, ctypes.byref(target_h), 0, False, 2
                    )
                    if not r:
                        continue
                    ft = kernel32.GetFileType(target_h)
                    if ft == 1:
                        ret = GetFinalPathNameByHandleW(target_h, path_buf, 1024, 0)
                        if ret > 0:
                            full_path = path_buf.value
                            base = os.path.basename(full_path.replace('\\', '/').rstrip('/'))
                            if base.lower() == 'cookies' and 'journal' not in full_path.lower():
                                if target_norm:
                                    if _normalize_win_path(full_path) != target_norm:
                                        continue
                                return pid, h_val, full_path
                finally:
                    if getattr(target_h, 'value', None):
                        try:
                            kernel32.CloseHandle(target_h)
                        except Exception:
                            pass
        finally:
            try:
                kernel32.CloseHandle(h_proc)
            except Exception:
                pass
    return None, None, None


def _decrypt_cookie_value(aesgcm, enc, host):
    if isinstance(enc, memoryview):
        enc = enc.tobytes()
    if isinstance(enc, str):
        enc = enc.encode('utf-8')
    if not isinstance(enc, (bytes, bytearray)):
        return ''
    enc = bytes(enc)
    if enc[:3] not in (b'v10', b'v11'):
        return ''
    if len(enc) < 15:
        return ''
    nonce = enc[3:15]
    ciphertext = enc[15:]
    try:
        decrypted = aesgcm.decrypt(nonce, ciphertext, None)
    except Exception:
        return ''
    prefix = hashlib.sha256(host.encode('utf-8')).digest()
    if decrypted[:32] == prefix:
        decrypted = decrypted[32:]
    try:
        return decrypted.decode('utf-8')
    except Exception:
        return ''


def extract_cookies_from_source(name, local_state_path, cookies_path, proc_name=None):
    if not os.path.exists(local_state_path) or not os.path.exists(cookies_path):
        return None

    key = get_dpapi_key(local_state_path)
    if not key:
        return None

    temp_db = os.path.join(
        tempfile.gettempdir(),
        f'figma_extract_{os.getpid()}_{uuid.uuid4().hex}.db'
    )
    temp_sidecars = [temp_db + suffix for suffix in ('-journal', '-wal', '-shm')]
    copied = False
    rows = []

    try:
        # Try direct copy first (including any SQLite journal/WAL sidecars so
        # SQLite can recover to a consistent snapshot).
        try:
            shutil.copy2(cookies_path, temp_db)
            copied = True
            for suffix in ('-journal', '-wal', '-shm'):
                source_sidecar = cookies_path + suffix
                if os.path.exists(source_sidecar):
                    try:
                        shutil.copy2(source_sidecar, temp_db + suffix)
                    except Exception:
                        pass
        except Exception:
            for sidecar in temp_sidecars:
                if os.path.exists(sidecar):
                    try:
                        os.remove(sidecar)
                    except Exception:
                        pass

        # If locked, try handle duplicate from the running process. Restrict the
        # handle lookup to the exact Cookies database path for this profile so we
        # do not accidentally read another profile's database.
        if not copied and proc_name and is_windows and kernel32:
            try:
                pid, h_val, _full_path = find_open_cookies_handle(proc_name, cookies_path)
                if pid and h_val:
                    if read_db_from_handle(pid, h_val, temp_db):
                        copied = True
            except Exception:
                copied = False

        if not copied:
            return None

        conn = None
        try:
            conn = sqlite3.connect(temp_db)
            conn.row_factory = sqlite3.Row
            table_cols = {r[1] for r in conn.execute("PRAGMA table_info(cookies)").fetchall()}
            if 'host_key' in table_cols:
                select_cols = [c for c in COOKIE_DEFAULTS.keys() if c in table_cols]
                if select_cols:
                    query = (
                        "SELECT " + ", ".join(select_cols) +
                        " FROM cookies WHERE lower(host_key) = 'figma.com' OR lower(host_key) LIKE '%.figma.com'"
                    )
                    rows = [dict(r) for r in conn.execute(query).fetchall()]
        except Exception:
            rows = []
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
    finally:
        for cleanup_path in [temp_db] + temp_sidecars:
            if os.path.exists(cleanup_path):
                try:
                    os.remove(cleanup_path)
                except Exception:
                    pass

    if not rows:
        return None

    aesgcm = AESGCM(key)
    cookies = []
    has_session = False
    now = chrome_time_now()

    for row in rows:
        full = dict(COOKIE_DEFAULTS)
        full.update({k: v for k, v in row.items() if k in full and v is not None})

        host = str(full.get('host_key') or '')
        if not is_figma_host(host):
            continue

        c_name = full.get('name') or ''
        val = full.get('value')
        if isinstance(val, bytes):
            val = val.decode('utf-8', 'replace')
        raw_val = val if isinstance(val, str) else ''
        if not raw_val and full.get('encrypted_value'):
            raw_val = _decrypt_cookie_value(aesgcm, full.get('encrypted_value'), host)

        raw_has_expires = row.get('has_expires')
        if raw_has_expires is None:
            raw_has_expires = 1 if (full.get('expires_utc') or 0) > 0 else 0

        cookie_entry = {
            'creation_utc': full.get('creation_utc') or 0,
            'host_key': host,
            'top_frame_site_key': full.get('top_frame_site_key') or '',
            'name': c_name,
            'raw_value': raw_val or None,
            'path': full.get('path') or '/',
            'expires_utc': full.get('expires_utc') or 0,
            'is_secure': full.get('is_secure') or 0,
            'is_httponly': full.get('is_httponly') or 0,
            'last_access_utc': full.get('last_access_utc') or 0,
            'has_expires': raw_has_expires,
            'is_persistent': full.get('is_persistent') or 0,
            'priority': full.get('priority') or 0,
            'samesite': full.get('samesite') if full.get('samesite') is not None else -1,
            'source_scheme': full.get('source_scheme') or 0,
            'source_port': full.get('source_port') or 0,
            'last_update_utc': full.get('last_update_utc') or 0,
            'source_type': full.get('source_type') or 0,
            'has_cross_site_ancestor': full.get('has_cross_site_ancestor') or 0,
        }

        if c_name in ('figma.session', '__Host-figma.authn') and raw_val and not is_cookie_expired(cookie_entry, now):
            has_session = True

        cookies.append(cookie_entry)

    if not cookies:
        return None

    return {
        'source_name': name,
        'has_session': has_session,
        'cookies': cookies
    }


def _version_sort_key(name):
    m = re.search(r'(\d+)', str(name))
    return (int(m.group(1)) if m else -1, str(name))


def get_last_completed_login_session():
    """
    Scans potential sources of Figma logins:
    1. Figma Desktop Profile
    2. Chrome Default User Data
    Returns the source with the most recent authenticated session.
    """
    fallback_json = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'figma_session.json')
    if not is_windows:
        if os.path.exists(fallback_json):
            try:
                with open(fallback_json, 'r', encoding='utf-8') as f:
                    return json.load(f)
            except Exception:
                return None
        return None

    candidates = []

    # 1. Figma Desktop
    figma_profile_base = get_figma_desktop_profile_dir()
    if os.path.exists(figma_profile_base):
        try:
            versions = [
                d for d in os.listdir(figma_profile_base)
                if os.path.isdir(os.path.join(figma_profile_base, d))
            ]
        except Exception:
            versions = []
        versions.sort(key=_version_sort_key, reverse=True)
        for ver in versions:
            profile_dir = os.path.join(figma_profile_base, ver)
            local_state = os.path.join(profile_dir, 'Local State')
            cookies_candidates = [
                os.path.join(profile_dir, 'Network', 'Cookies'),
                os.path.join(profile_dir, 'Cookies'),
            ]
            cookies_db = next((p for p in cookies_candidates if os.path.exists(p)), cookies_candidates[0])
            res = extract_cookies_from_source(f"Figma Desktop ({ver})", local_state, cookies_db, "figma")
            if res and res['has_session']:
                candidates.append(res)
                break

    # 2. Chrome Default & Profiles
    chrome_ud = get_chrome_user_data_dir()
    if os.path.exists(chrome_ud):
        local_state = os.path.join(chrome_ud, 'Local State')
        profiles = ['Default', 'Profile 1', 'Profile 2']
        try:
            for entry in os.listdir(chrome_ud):
                if entry.startswith('Profile ') and entry not in profiles:
                    profiles.append(entry)
        except Exception:
            pass
        for prof in profiles:
            profile_dir = os.path.join(chrome_ud, prof)
            cookies_candidates = [
                os.path.join(profile_dir, 'Network', 'Cookies'),
                os.path.join(profile_dir, 'Cookies'),
            ]
            cookies_db = next((p for p in cookies_candidates if os.path.exists(p)), None)
            if not cookies_db:
                continue
            res = extract_cookies_from_source(f"Chrome ({prof})", local_state, cookies_db, "chrome")
            if res and res['has_session']:
                candidates.append(res)

    if not candidates:
        # Fallback: check if clean JSON was saved previously
        if os.path.exists(fallback_json):
            try:
                with open(fallback_json, 'r', encoding='utf-8') as f:
                    saved = json.load(f)
                if isinstance(saved, dict) and isinstance(saved.get('cookies'), list):
                    return saved
            except Exception:
                pass
        return None

    # Pick candidate with most recent last_access_utc for figma.session or figma.auth_id
    def score_candidate(cand):
        score = 0
        for c in cand.get('cookies', []):
            if c.get('name') in ('figma.session', '__Host-figma.authn', 'figma.auth_id'):
                score = max(score, c.get('last_access_utc') or 0, c.get('creation_utc') or 0)
        return score

    candidates.sort(key=score_candidate, reverse=True)
    return candidates[0]


def _b64decode_json(value):
    if not isinstance(value, str):
        return None
    raw = value.strip().strip('"')
    raw = urllib.parse.unquote(raw)
    padded = raw + '=' * ((4 - len(raw) % 4) % 4)
    for decoder in (base64.urlsafe_b64decode, base64.b64decode):
        try:
            return json.loads(decoder(padded).decode('utf-8'))
        except Exception:
            continue
    try:
        return json.loads(raw)
    except Exception:
        return None


def parse_session_metadata(cookies):
    if not isinstance(cookies, list):
        cookies = []
    cookie_map = {}
    for c in cookies:
        if isinstance(c, dict) and c.get('raw_value') and c.get('name'):
            cookie_map[c['name']] = c['raw_value']

    user_id = None
    email = None
    plan = None
    expires_at = None

    recent_data = cookie_map.get('recent_user_data')
    if recent_data:
        data = _b64decode_json(recent_data)
        if isinstance(data, dict):
            user_id = data.get('fileBrowserUserId') or data.get('userId')

    user_prefs = cookie_map.get('__Host-figma.user_prefs')
    if user_prefs:
        try:
            parts = str(user_prefs).split('.')
            if len(parts) >= 3:
                data = _b64decode_json(parts[2])
                if isinstance(data, list) and len(data) > 0 and isinstance(data[0], dict):
                    email = data[0].get('e')
                    plan = data[0].get('pt')
                elif isinstance(data, dict):
                    email = data.get('email') or data.get('e')
                    plan = data.get('plan') or data.get('pt')
        except Exception:
            pass

    # Expiry from the first still-valid auth cookie, falling back to the first
    # auth cookie that carries an expiry timestamp.
    now = chrome_time_now()
    auth_cookies = [
        c for c in cookies
        if isinstance(c, dict) and c.get('raw_value') and
        c.get('name') in ('figma.session', '__Host-figma.authn')
    ]
    valid_auth_cookies = [c for c in auth_cookies if not is_cookie_expired(c, now)]
    expiry_candidates = valid_auth_cookies if valid_auth_cookies else auth_cookies
    for c in expiry_candidates:
        if c.get('expires_utc'):
            expires_at = chrome_time_to_dt(c['expires_utc'])
            if expires_at:
                break

    authenticated = len(valid_auth_cookies) > 0

    return {
        'authenticated': bool(authenticated),
        'userId': user_id,
        'email': email,
        'plan': plan,
        'sessionExpires': expires_at,
        'cookieCount': len(cookie_map),
        'availableCookies': list(cookie_map.keys())
    }


def terminate_mcp_chrome():
    if not is_windows:
        return
    try:
        ps_cmd = 'Get-CimInstance Win32_Process | Where-Object { $_.Name -eq "chrome.exe" -and $_.CommandLine -like "*chrome-devtools-mcp*" } | Select-Object -ExpandProperty ProcessId'
        res = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            capture_output=True,
            text=True,
            timeout=20,
        )
        pids = [int(p.strip()) for p in res.stdout.strip().split() if p.strip().isdigit()]
        if pids:
            for pid in pids:
                try:
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True, timeout=15)
                except Exception:
                    pass
            time.sleep(1.5)
    except Exception:
        pass


def sync_to_mcp_profile(session_data):
    if not isinstance(session_data, dict) or not isinstance(session_data.get('cookies'), list):
        raise RuntimeError("Invalid session data: missing cookies list.")

    cookies = session_data['cookies']
    mcp_profile_dir = get_mcp_profile_dir()
    mcp_local_state = os.path.join(mcp_profile_dir, 'Local State')
    mcp_cookies_db = os.path.join(mcp_profile_dir, 'Default', 'Network', 'Cookies')

    if not os.path.exists(mcp_cookies_db):
        os.makedirs(os.path.dirname(mcp_cookies_db), exist_ok=True)

    now = chrome_time_now()
    valid_cookies = []
    for c in cookies:
        if not isinstance(c, dict):
            continue
        if not isinstance(c.get('name'), str) or not c.get('name'):
            continue
        raw_val = c.get('raw_value')
        if not isinstance(raw_val, str) or not raw_val:
            continue
        if not is_figma_host(c.get('host_key')):
            continue
        if is_cookie_expired(c, now):
            continue
        valid_cookies.append(c)

    if not valid_cookies:
        raise RuntimeError("No valid non-expired Figma session cookies available to synchronize.")

    mcp_key = get_dpapi_key(mcp_local_state)
    if not mcp_key:
        raise RuntimeError(
            f"Could not retrieve DPAPI master key from {mcp_local_state}. "
            "Please ensure chrome-devtools-mcp has been initialized."
        )

    # Only terminate the MCP browser after the profile key has been verified so
    # a misconfigured profile cannot disrupt a running browser session.
    terminate_mcp_chrome()

    mcp_aesgcm = AESGCM(mcp_key)
    conn = sqlite3.connect(mcp_cookies_db)
    inserted = 0
    try:
        cursor = conn.cursor()
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS cookies (
                creation_utc INTEGER NOT NULL,
                host_key TEXT NOT NULL,
                top_frame_site_key TEXT NOT NULL,
                name TEXT NOT NULL,
                value TEXT NOT NULL,
                encrypted_value BLOB NOT NULL,
                path TEXT NOT NULL,
                expires_utc INTEGER NOT NULL,
                is_secure INTEGER NOT NULL,
                is_httponly INTEGER NOT NULL,
                last_access_utc INTEGER NOT NULL,
                has_expires INTEGER NOT NULL,
                is_persistent INTEGER NOT NULL,
                priority INTEGER NOT NULL,
                samesite INTEGER NOT NULL,
                source_scheme INTEGER NOT NULL,
                source_port INTEGER NOT NULL,
                last_update_utc INTEGER NOT NULL,
                source_type INTEGER NOT NULL,
                has_cross_site_ancestor INTEGER NOT NULL,
                PRIMARY KEY (host_key, top_frame_site_key, name, path)
            )
        """)

        cursor.execute("DELETE FROM cookies WHERE lower(host_key) = 'figma.com' OR lower(host_key) LIKE '%.figma.com'")

        for c in valid_cookies:
            raw_val = c['raw_value']
            if not isinstance(raw_val, str) or not raw_val:
                continue
            host = c['host_key']
            prefix = hashlib.sha256(host.encode('utf-8')).digest()
            nonce = os.urandom(12)
            payload = prefix + raw_val.encode('utf-8')
            ciphertext = mcp_aesgcm.encrypt(nonce, payload, None)
            enc_blob = b'v10' + nonce + ciphertext

            cursor.execute("""
                INSERT OR REPLACE INTO cookies (
                    creation_utc, host_key, top_frame_site_key, name, value, encrypted_value,
                    path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires,
                    is_persistent, priority, samesite, source_scheme, source_port,
                    last_update_utc, source_type, has_cross_site_ancestor
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                c.get('creation_utc') or 0,
                host,
                c.get('top_frame_site_key') or '',
                c['name'],
                '',
                enc_blob,
                c.get('path') or '/',
                c.get('expires_utc') or 0,
                c.get('is_secure') or 0,
                c.get('is_httponly') or 0,
                c.get('last_access_utc') or 0,
                c.get('has_expires') or 0,
                c.get('is_persistent') or 0,
                c.get('priority') or 0,
                c.get('samesite') if c.get('samesite') is not None else -1,
                c.get('source_scheme') or 0,
                c.get('source_port') or 0,
                c.get('last_update_utc') or 0,
                c.get('source_type') or 0,
                c.get('has_cross_site_ancestor') or 0,
            ))
            inserted += 1

        conn.commit()
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    finally:
        try:
            conn.close()
        except Exception:
            pass
    return inserted


def _extract_file_key(path):
    if not isinstance(path, str):
        return None
    stripped = path.strip()
    if re.match(r'^[a-zA-Z][a-zA-Z0-9+.-]*://', stripped) and not re.match(r'^https?://', stripped, re.IGNORECASE):
        return None
    match = FIGMA_FILE_PATH_RE.match(stripped)
    return match.group(1) if match else None


def _normalize_node_id(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        value = str(value)
    if not isinstance(value, str):
        return None
    v = urllib.parse.unquote(value).strip()
    if not v:
        return None
    return v.replace('-', ':')


def _extract_node_id(params=None, path=None):
    if isinstance(params, dict):
        for key in ('node-id', 'node_id', 'nodeId'):
            if params.get(key):
                return _normalize_node_id(params.get(key))
    candidates = []
    if isinstance(params, str) and params.strip():
        candidates.append(params.strip())
    if isinstance(path, str) and '?' in path:
        candidates.append(path.split('?', 1)[1])

    for raw in candidates:
        query = raw[1:] if raw.startswith('?') else raw
        try:
            parsed = urllib.parse.parse_qs(query, keep_blank_values=False)
            values = parsed.get('node-id') or parsed.get('node_id') or parsed.get('nodeId')
        except Exception:
            values = None
        if values:
            for value in values:
                nid = _normalize_node_id(value)
                if nid:
                    return nid
        m = re.search(r'(?:^|[?&])(?:node-id|node_id|nodeId)=([^&#\s]+)', raw)
        if m:
            nid = _normalize_node_id(m.group(1))
            if nid:
                return nid
    return None


def _iter_figma_windows(data):
    """Return candidate window records, prioritizing lastOpenWindow."""
    raw_windows = data.get('windows') if isinstance(data, dict) else None
    windows = []
    seen_ids = set()

    last_open_window = data.get('lastOpenWindow') if isinstance(data, dict) else None
    if isinstance(last_open_window, dict):
        last_id = last_open_window.get('id')
        if isinstance(last_id, str) and last_id:
            seen_ids.add(last_id)
        windows.append(last_open_window)

    if isinstance(raw_windows, list):
        for win in raw_windows:
            if not isinstance(win, dict):
                continue
            win_id = win.get('id')
            if isinstance(win_id, str) and win_id:
                if win_id in seen_ids:
                    continue
                seen_ids.add(win_id)
            windows.append(win)
    return windows


def get_active_session_state():
    """
    Reads active Figma Desktop / Browser state (open tabs, active file, selected node, recents).
    Works independently of whether decrypted login cookies are currently available.
    """
    empty_state = {
        'activeFileKey': None,
        'activeNodeId': None,
        'activeTitle': None,
        'openTabs': [],
        'recentFiles': []
    }
    settings_path = get_figma_settings_path()
    if not os.path.exists(settings_path):
        return empty_state
    try:
        with open(settings_path, 'r', encoding='utf-8-sig') as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return dict(empty_state, error='Invalid Figma settings.json format')
    except Exception as e:
        return dict(empty_state, error=str(e))

    active_file_key = None
    active_node_id = None
    active_title = None
    open_tabs = []

    for win in _iter_figma_windows(data):
        active_tab_path = win.get('activeTabPath') if isinstance(win.get('activeTabPath'), str) else ''
        window_active_key = _extract_file_key(active_tab_path)
        window_active_node = _extract_node_id(path=active_tab_path)

        tabs = win.get('tabs', [])
        if not isinstance(tabs, list):
            tabs = []

        tab_infos = []
        for tab in tabs:
            if not isinstance(tab, dict):
                continue
            path = tab.get('path') if isinstance(tab.get('path'), str) else ''
            fk = _extract_file_key(path)
            nid = _extract_node_id(tab.get('params'), path)
            thumbnail = tab.get('thumbnail')
            thumbnail_url = thumbnail.get('url') if isinstance(thumbnail, dict) else None
            info = {
                'title': tab.get('title') if isinstance(tab.get('title'), str) else None,
                'fileKey': fk,
                'nodeId': nid,
                'path': path,
                'lastViewedAt': tab.get('lastViewedAt'),
                'thumbnail': thumbnail_url
            }
            open_tabs.append(info)
            tab_infos.append(info)

        matched_active_tab = None
        if active_tab_path:
            matched_active_tab = next((t for t in tab_infos if t['path'] == active_tab_path), None)
            if matched_active_tab is None and window_active_key:
                matched_active_tab = next(
                    (t for t in tab_infos if t['fileKey'] == window_active_key and
                     (not window_active_node or t['nodeId'] == window_active_node)),
                    None
                )
            if matched_active_tab is None and window_active_key:
                matched_active_tab = next((t for t in tab_infos if t['fileKey'] == window_active_key), None)

        window_file_key = window_active_key or (matched_active_tab['fileKey'] if matched_active_tab else None)
        if window_file_key and not active_file_key:
            active_file_key = window_file_key
            if window_active_key:
                active_node_id = window_active_node or (matched_active_tab['nodeId'] if matched_active_tab else None)
            elif matched_active_tab:
                active_node_id = matched_active_tab.get('nodeId')
            if matched_active_tab:
                active_title = matched_active_tab.get('title')

    recent_files = []
    history = data.get('sharedRecentlyClosedHistory', [])
    if not isinstance(history, list):
        history = []
    for item in history:
        if not isinstance(item, dict):
            continue
        path = item.get('path') if isinstance(item.get('path'), str) else ''
        rfk = _extract_file_key(path)
        if not rfk:
            continue
        rnid = _extract_node_id(item.get('params'), path)
        recent_files.append({
            'title': item.get('title'),
            'fileKey': rfk,
            'nodeId': rnid,
            'path': path
        })

    return {
        'activeFileKey': active_file_key,
        'activeNodeId': active_node_id,
        'activeTitle': active_title,
        'openTabs': open_tabs,
        'recentFiles': recent_files[:10]
    }


def _find_pat_in_config(obj):
    if isinstance(obj, dict):
        for key in PAT_ENV_KEYS:
            value = obj.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        for value in obj.values():
            found = _find_pat_in_config(value)
            if found:
                return found
    elif isinstance(obj, list):
        for item in obj:
            found = _find_pat_in_config(item)
            if found:
                return found
    return None


def get_discovered_pat():
    """
    Discovers Figma Personal Access Token from environment or MCP configs.
    """
    for var in PAT_ENV_KEYS:
        val = os.environ.get(var)
        if isinstance(val, str) and val.strip():
            return val.strip()

    home = os.path.expanduser('~')
    candidate_paths = [
        os.path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
        os.path.join(home, '.gemini', 'config', 'mcp_config.json'),
        os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'mcp_config.json'),
        os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '.cursor', 'mcp.json'),
        os.path.join(home, '.cursor', 'mcp.json'),
        os.path.join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    ]
    if is_windows:
        appdata = os.environ.get('APPDATA') or os.path.join(home, 'AppData', 'Roaming')
        candidate_paths.extend([
            os.path.join(appdata, 'Claude', 'claude_desktop_config.json'),
            os.path.join(appdata, 'Cursor', 'User', 'globalStorage', 'mcp.json'),
        ])
    else:
        candidate_paths.extend([
            os.path.join(home, '.config', 'Claude', 'claude_desktop_config.json'),
            os.path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'mcp.json'),
        ])

    for mcp_config in candidate_paths:
        if not os.path.exists(mcp_config):
            continue
        try:
            with open(mcp_config, 'r', encoding='utf-8') as f:
                data = json.load(f)
            token = _find_pat_in_config(data)
            if token:
                return token
        except Exception:
            pass

    return None


def _rest_number(value, fallback):
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return value
    return fallback


def _rest_color_channel(value):
    n = _rest_number(value, 0)
    return max(0, min(255, round(n * 255)))


def _normalize_rest_paints(paints):
    if not isinstance(paints, list):
        return []
    result = []
    for paint in paints:
        if not isinstance(paint, dict):
            continue
        serialized = {
            'type': paint.get('type'),
            'visible': paint.get('visible') is not False
        }
        raw_opacity = paint.get('opacity')
        opacity = _rest_number(raw_opacity, None)
        if raw_opacity is not None and opacity is not None:
            serialized['opacity'] = opacity
        color = paint.get('color')
        if isinstance(color, dict):
            serialized['color'] = {
                'r': _rest_color_channel(color.get('r', 0)),
                'g': _rest_color_channel(color.get('g', 0)),
                'b': _rest_color_channel(color.get('b', 0)),
                'a': opacity if opacity is not None else _rest_number(color.get('a', 1), 1)
            }
        result.append(serialized)
    return result


def normalize_rest_node(node, depth=0, max_depth=40):
    """
    Normalizes a Figma REST API node tree into the identical schema used by inject.js.
    """
    if not isinstance(node, dict):
        return None

    box = node.get('absoluteBoundingBox')
    if not isinstance(box, dict):
        box = None
    node_width = _rest_number(node.get('width'), 0)
    node_height = _rest_number(node.get('height'), 0)
    node_x = _rest_number(node.get('x'), 0)
    node_y = _rest_number(node.get('y'), 0)

    if box is not None:
        width = _rest_number(box.get('width'), node_width)
        height = _rest_number(box.get('height'), node_height)
        x = _rest_number(box.get('x'), node_x)
        y = _rest_number(box.get('y'), node_y)
    else:
        width, height, x, y = node_width, node_height, node_x, node_y

    dim = {
        'width': width,
        'height': height,
        'absoluteBoundingBox': {'x': x, 'y': y, 'width': width, 'height': height}
    }

    layout_mode = node.get('layoutMode')
    auto_layout = None
    if isinstance(layout_mode, str) and layout_mode and layout_mode != 'NONE':
        auto_layout = {
            'direction': layout_mode,
            'itemSpacing': _rest_number(node.get('itemSpacing'), 0),
            'padding': {
                'left': _rest_number(node.get('paddingLeft'), 0),
                'right': _rest_number(node.get('paddingRight'), 0),
                'top': _rest_number(node.get('paddingTop'), 0),
                'bottom': _rest_number(node.get('paddingBottom'), 0)
            }
        }

    fills = _normalize_rest_paints(node.get('fills'))
    strokes = _normalize_rest_paints(node.get('strokes'))

    text_ctx = None
    style = node.get('style') if isinstance(node.get('style'), dict) else {}
    if node.get('type') == 'TEXT':
        characters = node.get('characters')
        if not isinstance(characters, str):
            characters = '' if characters is None else str(characters)
        raw_font_family = style.get('fontFamily')
        raw_font_weight = style.get('fontWeight')
        if raw_font_weight is None:
            raw_font_weight = style.get('fontPostScriptName')
        if not (isinstance(raw_font_weight, str) and raw_font_weight) and not (
            isinstance(raw_font_weight, (int, float)) and not isinstance(raw_font_weight, bool) and math.isfinite(raw_font_weight)
        ):
            raw_font_weight = None
        text_ctx = {
            'characters': characters,
            'fontSize': _rest_number(style.get('fontSize'), None),
            'fontFamily': raw_font_family if isinstance(raw_font_family, str) and raw_font_family else None,
            'fontWeight': raw_font_weight
        }

    a11y = {}
    if node.get('description'):
        a11y['description'] = node['description']
    documentation_links = node.get('documentationLinks')
    if isinstance(documentation_links, list) and len(documentation_links) > 0:
        a11y['documentationLinks'] = documentation_links
    annotations = node.get('annotations')
    if isinstance(annotations, list) and len(annotations) > 0:
        mapped_annotations = []
        for annotation in annotations:
            if isinstance(annotation, dict):
                properties = annotation.get('properties')
                mapped_annotations.append({
                    'label': annotation.get('label') or None,
                    'properties': properties if isinstance(properties, list) else []
                })
        if mapped_annotations:
            a11y['annotations'] = mapped_annotations

    if node.get('type') == 'TEXT':
        fs = _rest_number(style.get('fontSize'), None)
        if fs is not None:
            if fs >= 28:
                a11y['inferredRole'] = 'heading-1'
            elif fs >= 22:
                a11y['inferredRole'] = 'heading-2'
            elif fs >= 18:
                a11y['inferredRole'] = 'heading-3'
            else:
                a11y['inferredRole'] = 'text'
        hyperlink = node.get('hyperlink')
        if hyperlink:
            a11y['inferredRole'] = 'link'
            a11y['hyperlink'] = hyperlink
    elif node.get('type') in ('FRAME', 'COMPONENT', 'INSTANCE'):
        raw_name = node.get('name')
        lname = (raw_name if isinstance(raw_name, str) else str(raw_name or '')).lower()
        if 'btn' in lname or 'button' in lname:
            a11y['inferredRole'] = 'button'
        elif 'input' in lname or 'textfield' in lname:
            a11y['inferredRole'] = 'input'
        elif 'dialog' in lname or 'modal' in lname:
            a11y['inferredRole'] = 'dialog'
        elif 'nav' in lname or 'header' in lname:
            a11y['inferredRole'] = 'navigation'

    children = None
    if depth < max_depth:
        raw_children = node.get('children')
        if isinstance(raw_children, list) and len(raw_children) > 0:
            children = [
                normalize_rest_node(c, depth + 1, max_depth)
                for c in raw_children
                if isinstance(c, dict)
            ]

    opacity = _rest_number(node.get('opacity'), 1)
    corner_radius = _rest_number(node.get('cornerRadius'), 0)
    stroke_weight = _rest_number(node.get('strokeWeight'), 0)
    blend_mode = node.get('blendMode')
    if not isinstance(blend_mode, str) or not blend_mode:
        blend_mode = 'NORMAL'
    stroke_align = node.get('strokeAlign')
    if not isinstance(stroke_align, str) or not stroke_align:
        stroke_align = None
    clips_raw = node.get('clipsContent')
    clips_content = clips_raw if isinstance(clips_raw, bool) else None
    raw_id = node.get('id')
    raw_node_name = node.get('name')
    raw_type = node.get('type')

    return {
        'id': raw_id if isinstance(raw_id, str) else None,
        'name': raw_node_name if isinstance(raw_node_name, str) else None,
        'type': raw_type if isinstance(raw_type, str) else None,
        'visible': node.get('visible') is not False,
        'opacity': opacity,
        'blendMode': blend_mode,
        'isMask': bool(node.get('isMask', False)),
        'clipsContent': clips_content,
        'dimensions': dim,
        'cornerRadius': corner_radius,
        'autoLayout': auto_layout,
        'fills': fills,
        'strokes': strokes,
        'strokeWeight': stroke_weight,
        'strokeAlign': stroke_align,
        'textContext': text_ctx,
        'accessibility': a11y if a11y else None,
        'children': children
    }


def _cookie_applies_to_request(cookie, request_path='/api/files'):
    host = cookie.get('host_key')
    if host:
        normalized = str(host).strip().lower().lstrip('.').rstrip('.')
        if normalized not in ('figma.com', 'www.figma.com'):
            return False
    cookie_path = cookie.get('path') or '/'
    if not isinstance(cookie_path, str) or not cookie_path.startswith('/'):
        return False
    if cookie_path == '/':
        return True
    return request_path == cookie_path or request_path.startswith(cookie_path.rstrip('/') + '/')


def build_cookie_header(session_data):
    if not isinstance(session_data, dict):
        return ''
    cookies = session_data.get('cookies', [])
    if not isinstance(cookies, list):
        return ''
    now = chrome_time_now()
    parts = []
    for c in cookies:
        if not isinstance(c, dict):
            continue
        raw_val = c.get('raw_value')
        if not isinstance(raw_val, str) or not raw_val:
            continue
        if not _cookie_applies_to_request(c):
            continue
        if is_cookie_expired(c, now):
            continue
        name = c.get('name')
        if not isinstance(name, str) or not name:
            continue
        safe_name = ''.join(ch for ch in name if ch not in ';\r\n=')
        safe_val = ''.join(ch for ch in raw_val if ch not in ';\r\n')
        if safe_name:
            parts.append(f"{safe_name}={safe_val}")
    return '; '.join(parts)


def fetch_figma_file_data(file_key, session_data):
    """
    Fetches Figma file metadata using session cookies.
    """
    cookie_header = build_cookie_header(session_data)
    if not cookie_header:
        return {'success': False, 'error': 'No valid Figma session cookies available for request.'}

    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Cookie': cookie_header,
        'Accept': 'application/json',
    }

    safe_file_key = urllib.parse.quote(str(file_key), safe='')
    url = f'https://www.figma.com/api/files/{safe_file_key}'
    try:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode('utf-8'))
            meta = data.get('meta', {}) if isinstance(data, dict) else {}
            return {
                'success': True,
                'source': 'figma_session_cookies',
                'fileKey': file_key,
                'title': meta.get('name'),
                'updatedAt': meta.get('updated_at'),
                'thumbnailUrl': meta.get('thumbnail_url'),
                'creatorId': meta.get('creator_id'),
                'editorType': meta.get('editor_type'),
                'rawMeta': meta
            }
    except urllib.error.HTTPError as e:
        try:
            body = e.read().decode('utf-8', 'replace')[:200]
        except Exception:
            body = ''
        return {'success': False, 'error': f"HTTP {e.code}: {body}".strip()}
    except Exception as e:
        return {'success': False, 'error': str(e)}


def fetch_figma_node_data(file_key, node_id, session_data):
    """
    Fetches Figma node data using discovered PAT or fallback to session metadata.
    """
    file_key = str(file_key or '').strip()
    node_id = str(node_id or '').strip()
    if not file_key or not node_id:
        return {'success': False, 'error': 'Missing fileKey or nodeId.'}

    normalized_node_id = node_id.replace('-', ':')
    pat = get_discovered_pat()

    if pat:
        try:
            safe_file_key = urllib.parse.quote(file_key, safe='')
            safe_node_id = urllib.parse.quote(normalized_node_id, safe=':;')
            url = f'https://api.figma.com/v1/files/{safe_file_key}/nodes?ids={safe_node_id}'
            headers = {
                'X-Figma-Token': pat,
                'Accept': 'application/json'
            }
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=12) as resp:
                data = json.loads(resp.read().decode('utf-8'))
                nodes = data.get('nodes', {}) if isinstance(data, dict) else {}
                node_wrapper = nodes.get(normalized_node_id) or nodes.get(node_id)
                if isinstance(node_wrapper, dict) and 'document' in node_wrapper:
                    norm = normalize_rest_node(node_wrapper['document'])
                    return {
                        'success': True,
                        'source': 'figma_api_pat',
                        'fileKey': file_key,
                        'nodeId': normalized_node_id,
                        'nodeData': norm
                    }
        except urllib.error.HTTPError:
            # 429 or 401 fallback
            pass
        except Exception:
            pass

    # Fallback: Query file details via session cookies + desktop state
    if not isinstance(session_data, dict):
        session_data = {'cookies': []}
    file_info = fetch_figma_file_data(file_key, session_data)
    desktop_state = get_active_session_state()

    matched_tab = None
    open_tabs = desktop_state.get('openTabs', []) if isinstance(desktop_state, dict) else []
    if isinstance(open_tabs, list):
        for tab in open_tabs:
            if isinstance(tab, dict) and tab.get('fileKey') == file_key:
                matched_tab = tab
                break
    if matched_tab is None and isinstance(desktop_state, dict) and desktop_state.get('activeFileKey') == file_key:
        matched_tab = {
            'title': desktop_state.get('activeTitle'),
            'fileKey': file_key,
            'nodeId': desktop_state.get('activeNodeId'),
            'path': None,
            'lastViewedAt': None,
            'thumbnail': None
        }

    if not file_info.get('success') and matched_tab is None:
        return {
            'success': False,
            'source': 'loaded_browser_session',
            'fileKey': file_key,
            'nodeId': normalized_node_id,
            'error': file_info.get('error') or 'No valid Figma session cookies or active desktop tab available.'
        }

    return {
        'success': True,
        'source': 'loaded_browser_session',
        'fileKey': file_key,
        'nodeId': normalized_node_id,
        'title': file_info.get('title') or (matched_tab.get('title') if matched_tab else None),
        'thumbnailUrl': file_info.get('thumbnailUrl') or (matched_tab.get('thumbnail') if matched_tab else None),
        'fileInfo': file_info,
        'desktopContext': matched_tab
    }


def main():
    parser = argparse.ArgumentParser(description="Figma Session Sync Utility")
    parser.add_argument("--status", action="store_true", help="Print status of the latest Figma session")
    parser.add_argument("--sync-mcp", action="store_true", help="Sync session cookies into MCP browser profile")
    parser.add_argument("--export", type=str, help="Export clean session cookies to JSON file")
    parser.add_argument("--session-data", action="store_true", help="Output full session metadata, active desktop state, and cookies")
    parser.add_argument("--active-state", action="store_true", help="Output active desktop state (active file, node, tabs)")
    parser.add_argument("--fetch-file", type=str, help="Fetch file metadata using loaded session cookies")
    parser.add_argument("--fetch-node", nargs=2, metavar=('FILE_KEY', 'NODE_ID'), help="Fetch node data using loaded session")
    parser.add_argument("--json", action="store_true", help="Output machine-readable JSON")
    args = parser.parse_args()

    def emit_error(message):
        if args.json:
            print(json.dumps({"success": False, "error": message}))
        else:
            print(f"[Figma Session] Error: {message}", file=sys.stderr)

    try:
        # Active desktop state is local metadata and does not require login cookies.
        if args.active_state:
            state = get_active_session_state()
            if isinstance(state, dict) and state.get('error'):
                emit_error(state['error'])
                sys.exit(1)
            if args.json:
                print(json.dumps({"success": True, "activeState": state}))
            else:
                print(f"Active File: {state.get('activeFileKey')}")
                print(f"Active Node: {state.get('activeNodeId')}")
                print(f"Open Tabs: {len(state.get('openTabs', []))}")
            return

        session_data = get_last_completed_login_session()

        # Node fetching can still succeed via a discovered PAT even when no
        # local cookie session is available.
        if args.fetch_node:
            fk, nid = args.fetch_node
            node_res = fetch_figma_node_data(fk, nid, session_data)
            if args.json:
                print(json.dumps(node_res))
            else:
                print(json.dumps(node_res, indent=2))
            sys.exit(0 if node_res.get('success') else 1)

        if not session_data or not session_data.get('cookies'):
            emit_error("No active Figma session found on local machine.")
            sys.exit(1)

        meta = parse_session_metadata(session_data.get('cookies', []))
        meta['source'] = session_data.get('source_name', 'unknown')

        if args.fetch_file:
            file_res = fetch_figma_file_data(args.fetch_file, session_data)
            if args.json:
                print(json.dumps(file_res))
            else:
                print(json.dumps(file_res, indent=2))
            sys.exit(0 if file_res.get('success') else 1)

        if args.session_data:
            state = get_active_session_state()
            pat = get_discovered_pat()
            cookie_map = {
                c['name']: c['raw_value']
                for c in session_data.get('cookies', [])
                if isinstance(c, dict) and c.get('raw_value')
            }
            payload = {
                "success": True,
                "metadata": meta,
                "activeState": state,
                "hasDiscoveredPat": bool(pat),
                "cookieCount": len(cookie_map)
            }
            if args.json:
                print(json.dumps(payload))
            else:
                print(json.dumps(payload, indent=2))
            return

        if args.export:
            cookie_map = {
                c['name']: c['raw_value']
                for c in session_data.get('cookies', [])
                if isinstance(c, dict) and c.get('raw_value')
            }
            with open(args.export, 'w', encoding='utf-8') as f:
                json.dump(cookie_map, f, indent=2)
            if not args.json:
                print(f"[Figma Session] Exported {len(cookie_map)} cookies to {args.export}")

        if args.sync_mcp:
            if not meta.get('authenticated'):
                raise RuntimeError("Figma session cookies are missing or expired. Please log in to Figma again.")
            synced_count = sync_to_mcp_profile(session_data)
            meta['syncedCookies'] = synced_count
            if not args.json:
                print(f"[Figma Session] Synced {synced_count} cookies from {meta['source']} to MCP browser profile.")

        if args.json:
            print(json.dumps({"success": True, "metadata": meta}))
        elif args.status or not (args.sync_mcp or args.export):
            print("--- Figma Session Status ---")
            print(f"Source: {meta['source']}")
            print(f"Authenticated: {meta['authenticated']}")
            print(f"User ID: {meta['userId']}")
            print(f"Email: {meta['email']}")
            print(f"Plan: {meta['plan']}")
            print(f"Session Expiry: {meta['sessionExpires']}")
            print(f"Cookie Count: {meta['cookieCount']}")
            print(f"Cookies: {', '.join(meta['availableCookies'][:8])}...")
    except SystemExit:
        raise
    except Exception as e:
        emit_error(str(e))
        sys.exit(1)


if __name__ == '__main__':
    main()
