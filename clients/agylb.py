#!/usr/bin/env python3
"""Interactive AGY launcher using the shared AgentLB account pool (POSIX & Windows)."""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import json
import os
import re
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
from pathlib import Path

if os.name == "nt":
    import ctypes
    import msvcrt
    fcntl = pty = select = termios = tty = None
else:
    import fcntl
    import pty
    import select
    import termios
    import tty
    ctypes = None
    msvcrt = None

VERSION = "0.4.3"
MAX_RESPONSE_BYTES = 1_048_576
QUOTA = re.compile(r"RESOURCE_EXHAUSTED \(code 429\):\s*([^()\r\n]*quota[^()\r\n]*)", re.IGNORECASE)
TOKEN_REL = Path(".gemini/antigravity-cli/antigravity-oauth-token")
UNIFIED_TOKEN_SIBLINGS = (
    "antigravity-oauth-token-unified",
    "antigravity-oauth-token-unified-session",
)
NON_SESSION_SUBCOMMANDS = {
    "acp", "agent", "agents", "changelog", "conversations", "doctor", "help",
    "install", "mcp", "mic-serve", "models", "plugin", "plugins", "quota",
    "remote-control", "update", "usage", "vscode",
}
QUOTA_SECTIONS = (
    ("gemini-3.8-flash", "Gemini 3.8 Flash"),
    ("gemini-4-argon", "Gemini 4 Argon"),
    ("gemini-4-carbon", "Gemini 4 Carbon"),
    ("claude-sonnet", "Claude Sonnet"),
    ("claude-opus", "Claude Opus"),
)
STATUS_LABELS = {
    "verified": "Ostatnio działało",
    "unknown": "Niezweryfikowane",
    "catalog": "Dostęp do katalogu",
    "quota": "Limit konta",
    "modelQuota": "Limit modelu",
    "cooldown": "Przerwa",
    "error": "Wymaga sprawdzenia",
    "disabled": "Wyłączone",
}
POOL_CREDENTIAL_ERRORS = {
    401: "Klucz stacji został odrzucony.",
    403: "Klucz stacji nie ma zgody na pobieranie kont Google.",
    404: "W puli nie ma konta z wolnym limitem.",
}
POOL_GENERIC_ERRORS = {
    401: "Klucz stacji został odrzucony.",
    403: "Klucz stacji nie ma dostępu do zasobu AgentLB.",
    404: "Zasób AgentLB nie jest dostępny.",
}


class LauncherError(Exception):
    pass


class PoolHttpError(LauncherError):
    def __init__(self, message: str, status: int):
        super().__init__(message)
        self.status = status


def private_dir(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.is_symlink():
        raise LauncherError("Niebezpieczny katalog profilu.")
    if os.name != "nt":
        if path.stat().st_uid != os.getuid():
            raise LauncherError("Niebezpieczny katalog profilu.")
        path.chmod(0o700)


def save_json(path: Path, value: dict) -> None:
    private_dir(path.parent)
    temporary = path.with_name(f".{path.name}-{uuid.uuid4().hex}")
    try:
        fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def load_json(path: Path) -> dict:
    try:
        with path.open(encoding="utf-8") as stream:
            value = json.load(stream)
    except FileNotFoundError:
        return {}
    if not isinstance(value, dict):
        raise LauncherError("Niepoprawna konfiguracja agylb.")
    return value


def validate_url(url: str) -> str:
    if not isinstance(url, str) or not url:
        raise LauncherError("Adres AgentLB wymaga HTTPS (HTTP dozwolone tylko lokalnie).")
    parsed = urllib.parse.urlsplit(url)
    if (
        (parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "::1")))
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise LauncherError("Adres AgentLB wymaga HTTPS (HTTP dozwolone tylko lokalnie).")
    return url.rstrip("/")


def configuration(real_home: Path) -> tuple[str, str]:
    values = {}
    for path in (real_home / ".config/agent-lb.env", real_home / ".config/agybridge/agybridge.env"):
        try:
            for line in path.read_text(encoding="utf-8").splitlines():
                match = re.match(r"\s*(?:export\s+)?(AGENT_LB_URL|AGENT_LB_API_KEY)=(.*)$", line)
                if match:
                    values[match[1]] = match[2].strip().strip("\"'")
        except FileNotFoundError:
            pass
    config = load_json(real_home / ".config/agylb/config.json")
    # A dedicated station key must take precedence over the generic API-only
    # key exported by existing shell integrations on this host.
    url = config.get("url") or os.environ.get("AGENT_LB_URL") or values.get("AGENT_LB_URL") or ""
    key = config.get("key") or os.environ.get("AGENT_LB_API_KEY") or values.get("AGENT_LB_API_KEY")
    if not isinstance(url, str) or not url.strip():
        raise LauncherError(
            "Brak adresu serwera AgentLB w konfiguracji agylb. "
            "Ustaw pole \"url\" w ~/.config/agylb/config.json lub zmienną AGENT_LB_URL."
        )
    if not isinstance(key, str) or not key or any(c in key for c in "\r\n"):
        raise LauncherError("Brak poprawnego klucza stacji w konfiguracji agylb.")
    return validate_url(url), key


def create_ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    # Python 3.13+ enables VERIFY_X509_STRICT by default, which rejects trusted
    # OS/enterprise CA certificates missing Authority Key Identifier even when
    # Windows SChannel, curl, and browsers trust them. Full chain, signature,
    # expiry, and hostname verification remain enabled.
    ctx.verify_flags &= ~getattr(ssl, "VERIFY_X509_STRICT", 0)
    return ctx


def _client_metadata_headers(process_name: str = "agylb") -> dict[str, str]:
    headers: dict[str, str] = {}
    try:
        raw_host = socket.gethostname() or ""
    except OSError:
        raw_host = ""
    host = re.sub(r"[^A-Za-z0-9._-]", "", raw_host)[:64]
    if host:
        headers["X-AgentLB-Host"] = host
    proc = re.sub(r"[\r\n\x00-\x1f\x7f]+", " ", process_name or "").strip()[:64]
    if proc:
        headers["X-AgentLB-Process"] = proc
    pid = os.getpid()
    if isinstance(pid, int) and pid > 0:
        headers["X-AgentLB-Pid"] = str(pid)
    return headers


class PoolClient:
    """Persistent TLS/HTTP keep-alive client for AgentLB (zero redirects, 1 MiB cap)."""

    def __init__(self, url: str, key: str, timeout: float = 10.0):
        self.url = validate_url(url)
        if not isinstance(key, str) or not key or any(c in key for c in "\r\n"):
            raise LauncherError("Brak poprawnego klucza stacji w konfiguracji agylb.")
        self.key = key
        self.timeout = timeout
        parsed = urllib.parse.urlsplit(self.url)
        self._scheme = parsed.scheme
        self._host = parsed.hostname
        self._port = parsed.port
        self._base_path = parsed.path.rstrip("/")
        self._ssl_context = create_ssl_context() if self._scheme == "https" else None
        self._conn = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()
        return False

    def close(self) -> None:
        if self._conn is not None:
            with contextlib.suppress(OSError, http.client.HTTPException):
                self._conn.close()
            self._conn = None

    def _connect(self):
        if self._conn is None:
            if self._scheme == "https":
                self._conn = http.client.HTTPSConnection(
                    self._host,
                    self._port,
                    timeout=self.timeout,
                    context=self._ssl_context,
                )
            else:
                self._conn = http.client.HTTPConnection(
                    self._host,
                    self._port,
                    timeout=self.timeout,
                )
        return self._conn

    def request_json(
        self,
        endpoint: str,
        body: dict | None = None,
        method: str | None = None,
        *,
        status_messages: dict | None = None,
    ) -> dict:
        http_method = method or ("POST" if body is not None else "GET")
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {
            "x-api-key": self.key,
            "Connection": "keep-alive",
            "Accept": "application/json",
            **_client_metadata_headers("agylb"),
        }
        if data is not None:
            headers["Content-Type"] = "application/json"
        path = self._base_path + (endpoint if endpoint.startswith("/") else "/" + endpoint)
        reused = self._conn is not None
        attempts = 2 if reused else 1
        status = 0
        raw = b""
        for attempt in range(attempts):
            conn = self._connect()
            try:
                conn.request(http_method, path, body=data, headers=headers)
                response = conn.getresponse()
                status = response.status
                if 300 <= status < 400:
                    self.close()
                    raise PoolHttpError(
                        f"AgentLB zwrócił przekierowanie HTTP {status}, które zostało odrzucone.",
                        status=status,
                    )
                raw = response.read(MAX_RESPONSE_BYTES + 1)
                conn_header = (response.getheader("connection") or "").lower()
                if response.will_close or "close" in conn_header or not response.isclosed():
                    self.close()
                if len(raw) > MAX_RESPONSE_BYTES:
                    self.close()
                    raise LauncherError("Odpowiedź AgentLB jest zbyt duża.")
                break
            except LauncherError:
                raise
            except (http.client.RemoteDisconnected, http.client.BadStatusLine, ConnectionResetError, BrokenPipeError):
                self.close()
                if reused and attempt == 0:
                    reused = False
                    continue
                raise LauncherError("Nie udało się pobrać konta z AgentLB.") from None
            except (http.client.HTTPException, ssl.SSLError, OSError):
                self.close()
                raise LauncherError("Nie udało się pobrać konta z AgentLB.") from None

        if status < 200 or status >= 300:
            messages = status_messages if status_messages is not None else POOL_GENERIC_ERRORS
            raise PoolHttpError(messages.get(status, f"AgentLB zwrócił HTTP {status}."), status=status)
        try:
            reply = json.loads(raw)
        except ValueError:
            raise LauncherError("Niepoprawna odpowiedź AgentLB.") from None
        if not isinstance(reply, dict):
            raise LauncherError("Niepoprawna odpowiedź AgentLB.")
        return reply


def pool_json_request(
    url: str,
    key: str,
    endpoint: str,
    body: dict | None = None,
    *,
    client: PoolClient | None = None,
    method: str | None = None,
    status_messages: dict | None = None,
) -> dict:
    if client is not None:
        return client.request_json(endpoint, body=body, method=method, status_messages=status_messages)
    with PoolClient(url, key) as local_client:
        return local_client.request_json(endpoint, body=body, method=method, status_messages=status_messages)


def pool_request(
    url: str,
    key: str,
    endpoint: str,
    body: dict | None = None,
    *,
    client: PoolClient | None = None,
) -> dict:
    reply = pool_json_request(
        url,
        key,
        endpoint,
        body=body,
        client=client,
        status_messages=POOL_CREDENTIAL_ERRORS,
    )
    account, token = reply.get("account"), reply.get("token")
    if (
        not isinstance(account, dict)
        or not isinstance(account.get("id"), str)
        or not account["id"]
        or not isinstance(token, dict)
        or not isinstance(token.get("token"), dict)
        or not token["token"].get("refresh_token")
    ):
        raise LauncherError("AgentLB nie zwrócił poprawnego konta Google.")
    return reply


def reset_seconds(message: str) -> float | None:
    match = re.search(r"Resets in\s+((?:\d+(?:\.\d+)?[dhms])+)", message, re.IGNORECASE)
    if not match:
        return None
    return sum(float(n) * {"d": 86400, "h": 3600, "m": 60, "s": 1}[unit.lower()] for n, unit in re.findall(r"(\d+(?:\.\d+)?)([dhms])", match[1], re.IGNORECASE)) or None


class LogWatcher:
    def __init__(self, path: Path):
        self.path = path
        self.position = 0
        self.pending = b""
        self._stream = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()
        return False

    def close(self) -> None:
        if self._stream is not None:
            with contextlib.suppress(OSError):
                self._stream.close()
            self._stream = None

    def check(self, drain: bool = False) -> str | None:
        while True:
            message, more = self._read()
            if message or not drain or not more:
                return message

    def _read(self) -> tuple[str | None, bool]:
        if self._stream is None:
            try:
                self._stream = self.path.open("rb")
                if self.position:
                    self._stream.seek(self.position)
            except FileNotFoundError:
                return None, False
        chunk = self._stream.read(65536)
        self.position = self._stream.tell()
        lines = (self.pending + chunk).split(b"\n")
        self.pending = lines.pop()[-65536:]
        for line in lines:
            if b"Tool call to " in line:
                continue
            match = QUOTA.search(line.decode("utf8", errors="replace"))
            if match:
                return match[1].strip(), bool(chunk)
        return None, bool(chunk)


def child_environment(profile_home: Path) -> dict:
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith(("AGENT_LB_", "AGENTLB_", "CODEX_LB_", "AGYLB_", "HERMES_AGY_"))
    }
    env["HOME"] = str(profile_home)
    env["USERPROFILE"] = str(profile_home)
    env["GEMINI_HOME"] = str(profile_home / ".gemini")
    env["XDG_CONFIG_HOME"] = str(profile_home / '.config')
    env["XDG_CACHE_HOME"] = str(profile_home / '.cache')
    env["XDG_DATA_HOME"] = str(profile_home / '.local/share')
    if os.name == "nt":
        drive, tail = os.path.splitdrive(str(profile_home))
        if drive:
            env["HOMEDRIVE"] = drive
            env["HOMEPATH"] = tail or "\\"
    # AGY CLI 1.5+ reads a single shared OS keyring entry (Windows Credential Manager,
    # macOS Keychain, Linux Secret Service) unless file-based token storage is forced.
    # Use the native file-storage flags + GEMINI_HOME instead of synthesizing SSH_CONNECTION,
    # because AGY blocks local clipboard image paste whenever SSH_CONNECTION is set.
    env["AGY_ACP_FORCE_FILE_STORAGE"] = "1"
    env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "1"
    # Keep AGY updates under the normal installation process ("true" disables interactive auto-update).
    env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
    return env


_STD_INPUT_HANDLE = -10
_STD_OUTPUT_HANDLE = -11
_INVALID_HANDLE_VALUES = (None, 0, -1, 0xFFFFFFFF, 0xFFFFFFFFFFFFFFFF)
_ENABLE_PROCESSED_INPUT = 0x0001
_ENABLE_LINE_INPUT = 0x0002
_ENABLE_ECHO_INPUT = 0x0004
_ENABLE_VIRTUAL_TERMINAL_INPUT = 0x0200
_ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004
_COOKED_INPUT_MASK = _ENABLE_PROCESSED_INPUT | _ENABLE_LINE_INPUT | _ENABLE_ECHO_INPUT
_TERMINAL_RESET_SEQ = (
    "\x1b[?9001l"  # Disable Windows Terminal Win32 input mode
    "\x1b[<u"      # Pop Kitty keyboard protocol
    "\x1b[>0u"     # Reset Kitty keyboard flags
    "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l"  # Disable mouse tracking
    "\x1b[?1004l"  # Disable focus reporting
    "\x1b[?2004l"  # Disable bracketed paste
    "\x1b[?1l"     # Reset application cursor keys (DECCKM)
    "\x1b[?25h"    # Show cursor
    "\x1b[0m"      # Reset SGR attributes
    "\r\n\x1b[2K"  # Move to a clean line below TUI status bar
)


def _load_windows_kernel32():
    if os.name != "nt" or ctypes is None:
        return None
    try:
        k32 = ctypes.WinDLL("kernel32", use_last_error=False)
        k32.GetStdHandle.argtypes = [ctypes.c_int]
        k32.GetStdHandle.restype = ctypes.c_void_p
        k32.GetConsoleMode.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
        k32.GetConsoleMode.restype = ctypes.c_int
        k32.SetConsoleMode.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        k32.SetConsoleMode.restype = ctypes.c_int
        k32.FlushConsoleInputBuffer.argtypes = [ctypes.c_void_p]
        k32.FlushConsoleInputBuffer.restype = ctypes.c_int
        return k32
    except (OSError, AttributeError):
        return None


def _get_console_mode(kernel32, handle) -> int | None:
    if not handle or handle in _INVALID_HANDLE_VALUES:
        return None
    if ctypes is not None:
        mode = ctypes.c_uint32(0)
        if kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            return int(mode.value)
        return None
    box = [0]
    if kernel32.GetConsoleMode(handle, box):
        return int(box[0])
    return None


def _capture_windows_console_state(kernel32=None) -> dict | None:
    k32 = kernel32 if kernel32 is not None else _load_windows_kernel32()
    if k32 is None:
        return None
    state = {}
    with contextlib.suppress(OSError, AttributeError, ValueError):
        h_in = k32.GetStdHandle(_STD_INPUT_HANDLE)
        in_mode = _get_console_mode(k32, h_in)
        if in_mode is not None:
            state["in_handle"] = h_in
            state["in_mode"] = in_mode
        h_out = k32.GetStdHandle(_STD_OUTPUT_HANDLE)
        out_mode = _get_console_mode(k32, h_out)
        if out_mode is not None:
            state["out_handle"] = h_out
            state["out_mode"] = out_mode
    return state or None


def _restore_windows_console_state(
    saved: dict | None,
    *,
    emit_vt: bool = True,
    kernel32=None,
    stdout=None,
    msvcrt_mod=None,
) -> None:
    k32 = kernel32 if kernel32 is not None else _load_windows_kernel32()
    out_stream = sys.stdout if stdout is None else stdout
    con_mod = msvcrt if msvcrt_mod is None else msvcrt_mod

    h_out = saved.get("out_handle") if saved else None
    out_mode = saved.get("out_mode") if saved else None
    h_in = saved.get("in_handle") if saved else None
    in_mode = saved.get("in_mode") if saved else None

    if k32 is not None:
        with contextlib.suppress(OSError, AttributeError, ValueError):
            if h_out is None:
                h_out = k32.GetStdHandle(_STD_OUTPUT_HANDLE)
            if out_mode is None:
                out_mode = _get_console_mode(k32, h_out)
            if h_out not in _INVALID_HANDLE_VALUES and out_mode is not None:
                if emit_vt:
                    k32.SetConsoleMode(h_out, out_mode | _ENABLE_VIRTUAL_TERMINAL_PROCESSING)
                else:
                    k32.SetConsoleMode(h_out, out_mode)

    if emit_vt:
        with contextlib.suppress(OSError):
            if hasattr(out_stream, "isatty") and out_stream.isatty():
                out_stream.write(_TERMINAL_RESET_SEQ)
                out_stream.flush()

    if k32 is not None:
        with contextlib.suppress(OSError, AttributeError, ValueError):
            if h_out not in _INVALID_HANDLE_VALUES and out_mode is not None:
                k32.SetConsoleMode(h_out, out_mode)
            if h_in is None:
                h_in = k32.GetStdHandle(_STD_INPUT_HANDLE)
            if in_mode is None:
                in_mode = _get_console_mode(k32, h_in)
            if h_in not in _INVALID_HANDLE_VALUES:
                base_mode = in_mode if in_mode is not None else 0
                cooked_mode = (base_mode | _COOKED_INPUT_MASK) & ~_ENABLE_VIRTUAL_TERMINAL_INPUT
                k32.SetConsoleMode(h_in, cooked_mode)
                k32.FlushConsoleInputBuffer(h_in)

    if con_mod is not None:
        with contextlib.suppress(OSError, AttributeError):
            for _ in range(1024):
                if not con_mod.kbhit():
                    break
                con_mod.getwch()


def _kill_windows_tree(proc: subprocess.Popen) -> None:
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
        )
    with contextlib.suppress(OSError):
        proc.kill()


def run_windows_agy(command: str, args: list[str], env: dict, log: Path) -> tuple[int, str | None]:
    """Run AGY natively on Windows, inheriting the console while watching quota."""
    argv = [command, "--log-file", str(log), *args]
    if command.lower().endswith((".cmd", ".bat")):
        argv = [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c", *argv]
    console_state = _capture_windows_console_state()
    proc = subprocess.Popen(argv, env=env)
    quota = None
    stop_at = None
    previous_sigint = signal.getsignal(signal.SIGINT)
    with LogWatcher(log) as watcher:
        try:
            signal.signal(signal.SIGINT, signal.SIG_IGN)
            while True:
                found = watcher.check()
                if found and not quota:
                    quota = found
                    _kill_windows_tree(proc)
                    stop_at = time.monotonic() + 3
                if stop_at and time.monotonic() >= stop_at:
                    _kill_windows_tree(proc)
                status = proc.poll()
                if status is not None:
                    quota = quota or watcher.check(drain=True)
                    return status, quota
                time.sleep(0.05)
        finally:
            signal.signal(signal.SIGINT, previous_sigint)
            if proc.poll() is None:
                _kill_windows_tree(proc)
                with contextlib.suppress(subprocess.TimeoutExpired):
                    proc.wait(timeout=3)
            _restore_windows_console_state(console_state, emit_vt=bool(quota))


def run_foreground_agy(command: str, args: list[str], env: dict, log: Path, lock_fd: int) -> tuple[int, str | None]:
    """Give AGY the existing terminal; multiplexers see the real foreground job."""
    terminal = os.open('/dev/tty', os.O_RDWR)
    previous_group = os.tcgetpgrp(terminal)
    original = termios.tcgetattr(terminal)
    previous_handlers = {}
    pid = None
    gate_read, gate_write = os.pipe()

    def foreground(group):
        previous = signal.signal(signal.SIGTTOU, signal.SIG_IGN)
        try:
            os.tcsetpgrp(terminal, group)
        finally:
            signal.signal(signal.SIGTTOU, previous)

    def send(sig):
        if pid:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(pid, sig)

    cancelled = None
    stop_at = None
    quota = None

    def interrupted(sig, frame):
        nonlocal cancelled, stop_at
        cancelled = sig
        send(sig)
        stop_at = time.monotonic() + 3

    try:
        pid = os.fork()
        if pid == 0:
            try:
                os.close(gate_write)
                os.setpgid(0, 0)
                os.set_inheritable(lock_fd, True)
                os.read(gate_read, 1)  # Parent assigns the foreground before exec.
                os.close(gate_read)
                os.close(terminal)
                os.execve(command, [command, '--log-file', str(log), *args], env)
            except OSError:
                os._exit(127)
        os.close(gate_read)
        gate_read = None
        os.setpgid(pid, pid)
        _write_lock_owner(lock_fd, child_pid=pid)
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            previous_handlers[sig] = signal.signal(sig, interrupted)
        foreground(pid)
        os.write(gate_write, b'1')
        os.close(gate_write)
        gate_write = None
        with LogWatcher(log) as watcher:
            while True:
                found = watcher.check()
                if found and not quota and not cancelled:
                    quota = found
                    send(signal.SIGTERM)
                    stop_at = time.monotonic() + 3
                if stop_at and time.monotonic() >= stop_at:
                    send(signal.SIGKILL)
                waited, status = os.waitpid(pid, os.WNOHANG | os.WUNTRACED)
                if waited:
                    if os.WIFSTOPPED(status):
                        # Preserve normal shell job control for Ctrl+Z / fg.
                        child_termios = None
                        with contextlib.suppress(OSError):
                            child_termios = termios.tcgetattr(terminal)
                            termios.tcsetattr(terminal, termios.TCSADRAIN, original)
                        foreground(previous_group)
                        os.kill(os.getpid(), signal.SIGSTOP)
                        if cancelled:
                            # Woken up by SIGTERM+SIGCONT (e.g. from another agylb
                            # closing a suspended session): never steal the TTY.
                            send(signal.SIGCONT)
                        else:
                            if child_termios is not None:
                                with contextlib.suppress(OSError):
                                    termios.tcsetattr(terminal, termios.TCSADRAIN, child_termios)
                            foreground(pid)
                            send(signal.SIGCONT)
                    else:
                        quota = quota or (None if cancelled else watcher.check(drain=True))
                        code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)
                        return (128 + cancelled if cancelled else code), quota
                time.sleep(0.05)
    finally:
        send(signal.SIGTERM)
        send(signal.SIGCONT)
        if pid:
            deadline = time.monotonic() + 3
            while True:
                try:
                    waited, _ = os.waitpid(pid, os.WNOHANG)
                except ChildProcessError:
                    break
                if waited:
                    break
                if time.monotonic() >= deadline:
                    send(signal.SIGKILL)
                    with contextlib.suppress(ChildProcessError):
                        os.waitpid(pid, 0)
                    break
                time.sleep(0.05)
        with contextlib.suppress(OSError):
            foreground(previous_group)
            termios.tcsetattr(terminal, termios.TCSADRAIN, original)
            if quota:
                os.write(terminal, _TERMINAL_RESET_SEQ.encode("ascii"))
        for sig, handler in previous_handlers.items():
            signal.signal(sig, handler)
        for fd in (gate_read, gate_write, terminal):
            if fd is not None:
                with contextlib.suppress(OSError):
                    os.close(fd)


def run_agy(command: str, args: list[str], profile_home: Path, log: Path, lock_fd: int, vscode: bool = False) -> tuple[int, str | None]:
    env = child_environment(profile_home)
    if os.name == "nt":
        return run_windows_agy(command, args, env, log)
    if vscode:
        env.update(AGY_ENABLE_HUB='1', ANTIGRAVITY_VSCODE_HOST='1', ANTIGRAVITY_AUTH_SUCCESS_APP='vscode')
        # A desktop Secret Service is shared across HOME directories. Force
        # file storage in this account's private profile, never its keyring.
        if sys.platform.startswith('linux'):
            runtime = profile_home / '.runtime'
            private_dir(runtime)
            env['DBUS_SESSION_BUS_ADDRESS'] = 'unix:path=' + str(runtime / 'no-keyring')
            env['XDG_RUNTIME_DIR'] = str(runtime)
            env.pop('GNOME_KEYRING_CONTROL', None)
    interactive = sys.stdin.isatty() and sys.stdout.isatty()
    if interactive and not vscode:
        try:
            with open('/dev/tty', 'rb') as terminal:
                owns_terminal = os.tcgetpgrp(terminal.fileno()) == os.getpgrp()
        except OSError:
            owns_terminal = False
        if owns_terminal:
            return run_foreground_agy(command, args, env, log, lock_fd)
    master = None
    old_terminal = termios.tcgetattr(0) if interactive else None
    proc = None
    if interactive:
        pid, master = pty.fork()
        if pid == 0:
            try:
                os.set_inheritable(lock_fd, True)
                os.execve(command, [command, "--log-file", str(log), *args], env)
            except OSError:
                os._exit(127)
    else:
        proc = subprocess.Popen([command, "--log-file", str(log), *args], env=env, start_new_session=True, pass_fds=(lock_fd,))
        pid = proc.pid
    _write_lock_owner(lock_fd, child_pid=pid)
    stop_at = None
    cancelled = None
    quota = None
    previous_handlers = {}

    def send(sig):
        with contextlib.suppress(ProcessLookupError):
            os.killpg(pid, sig)

    def interrupted(sig, frame):
        nonlocal cancelled, stop_at
        cancelled = sig
        send(sig)
        stop_at = time.monotonic() + 3

    def resize(sig=None, frame=None):
        if master is not None:
            with contextlib.suppress(OSError):
                fcntl.ioctl(master, termios.TIOCSWINSZ, fcntl.ioctl(0, termios.TIOCGWINSZ, b"\0" * 8))

    try:
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGWINCH):
            previous_handlers[sig] = signal.signal(sig, resize if sig == signal.SIGWINCH else interrupted)
        if interactive:
            resize()
            tty.setraw(0)
        with LogWatcher(log) as watcher:
            while True:
                found = watcher.check()
                if found and not quota and not cancelled:
                    quota = found
                    send(signal.SIGTERM)
                    stop_at = time.monotonic() + 3
                if stop_at and time.monotonic() >= stop_at:
                    send(signal.SIGKILL)
                if proc:
                    status = proc.poll()
                    if status is not None:
                        break
                else:
                    waited, status = os.waitpid(pid, os.WNOHANG)
                    if waited:
                        status = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -os.WTERMSIG(status)
                        break
                if interactive:
                    ready, _, _ = select.select([0, master], [], [], 0.05)
                    for fd in ready:
                        try:
                            chunk = os.read(fd, 65536)
                            if chunk:
                                os.write(master if fd == 0 else 1, chunk)
                        except OSError:
                            pass  # PTY returns EIO when its last slave closes.
                else:
                    time.sleep(0.05)
            quota = quota or (None if cancelled else watcher.check(drain=True))
        send(signal.SIGTERM)
        if master is not None:
            # Drain the final screen/output before restoring the terminal.
            remaining = 1_048_576
            while remaining > 0 and select.select([master], [], [], 0)[0]:
                try:
                    chunk = os.read(master, 65536)
                    if not chunk:
                        break
                    os.write(1, chunk)
                    remaining -= len(chunk)
                except OSError:
                    break
        return (128 + cancelled if cancelled else status if status >= 0 else 128 - status), quota
    finally:
        if old_terminal is not None:
            termios.tcsetattr(0, termios.TCSADRAIN, old_terminal)
        for sig, handler in previous_handlers.items():
            signal.signal(sig, handler)
        send(signal.SIGTERM)
        if proc:
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                send(signal.SIGKILL)
                proc.wait()
        else:
            deadline = time.monotonic() + 3
            while True:
                try:
                    waited, _ = os.waitpid(pid, os.WNOHANG)
                except ChildProcessError:
                    break
                if waited:
                    break
                if time.monotonic() >= deadline:
                    send(signal.SIGKILL)
                    with contextlib.suppress(ChildProcessError):
                        os.waitpid(pid, 0)
                    break
                time.sleep(0.05)
        if master is not None:
            os.close(master)


HELP = """agylb — AGY ze wspólną pulą kont AgentLB

  agylb                    nowa rozmowa (standardowe uprawnienia)
  agylb-yolo               nowa rozmowa bez pytań o akceptację (--dangerously-skip-permissions)
  agylb --continue         ostatnia rozmowa w tym katalogu
  agylb models             dostępne modele
  agylb doctor [--json]    sprawdzenie programu, konfiguracji i dostępu do puli
  agylb quota [--json]     podgląd limitów kont AGY z AgentLB (tylko odczyt)
  agylb vscode             serwer dla rozszerzenia Antigravity w VS Code (Linux/WSL)
  agylb --version          wersja nakładki

Pozostałe argumenty są przekazywane do agy. Rozmowy są zapisywane na stałe
w ~/.local/share/agylb/workspaces/. Profil ma osobny HOME; zwykłe agy ma
osobne ustawienia i historię. Po zmianie konta wznowienie wymaga zatrzymania
i decyzji użytkownika. Ostatnie polecenie nie jest automatycznie ponawiane.
"""


def _real_home() -> Path:
    raw = os.environ.get("AGYLB_REAL_HOME", "").strip()
    if raw:
        return Path(raw).expanduser()
    return Path.home()


def _is_self_or_t3_shim(candidate: str, real_home: Path) -> bool:
    try:
        resolved = Path(candidate).resolve()
    except OSError:
        return False
    try:
        if resolved == Path(__file__).resolve():
            return True
    except OSError:
        pass
    try:
        raw_agylb_home = (os.environ.get("AGYLB_HOME") or "").strip()
        agylb_root = Path(raw_agylb_home).expanduser() if raw_agylb_home else (real_home / ".local/share/agylb")
        t3_dir = agylb_root.resolve() / "t3"
        if resolved == t3_dir or t3_dir in resolved.parents:
            return True
    except OSError:
        pass
    return False


def find_agy_command(real_home: Path) -> str | None:
    command_name = os.environ.get("AGYLB_COMMAND", "agy")
    if command_name != "agy":
        return shutil.which(command_name)
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        if not entry:
            continue
        found = shutil.which(command_name, path=entry)
        if found and not _is_self_or_t3_shim(found, real_home):
            return found
    if os.name == "nt":
        local_app = Path(os.environ.get("LOCALAPPDATA") or (real_home / "AppData/Local"))
        candidates = [
            real_home / ".local/bin/agy.exe",
            real_home / ".local/bin/agy.cmd",
            real_home / ".gemini/antigravity-cli/bin/agy.exe",
            local_app / "Programs/Antigravity/bin/agy.exe",
            local_app / "antigravity/bin/agy.exe",
        ]
    else:
        candidates = [real_home / ".local/bin/agy"]
    for candidate in candidates:
        if (
            candidate.is_file()
            and (os.name == "nt" or os.access(candidate, os.X_OK))
            and not _is_self_or_t3_shim(str(candidate), real_home)
        ):
            return str(candidate)
    return None


def _t3_passthrough_env() -> dict:
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith(("AGENT_LB_", "AGENTLB_", "CODEX_LB_", "AGYLB_", "HERMES_AGY_"))
    }
    env["SSH_CONNECTION"] = env.get("SSH_CONNECTION") or "127.0.0.1 0 127.0.0.1 0"
    env["AGY_ACP_FORCE_FILE_STORAGE"] = "1"
    env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "1"
    env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
    return env


def _spawn_argv(command: str, args: list[str]) -> list[str] | str:
    argv = [command, *args]
    if os.name == "nt" and command.lower().endswith((".cmd", ".bat")):
        comspec = os.environ.get("COMSPEC", "cmd.exe")
        return f'"{comspec}" /d /s /c "{subprocess.list2cmdline(argv)}"'
    return argv


def _parse_acp_paths(args: list[str], real_home: Path) -> tuple[Path, Path]:
    gemini_raw: str | None = None
    app_data_raw = "antigravity-cli"
    i = 0
    while i < len(args):
        arg = args[i]
        if arg in ("--gemini-dir", "--gemini_dir") and i + 1 < len(args):
            gemini_raw = args[i + 1]
            i += 2
            continue
        if arg.startswith(("--gemini-dir=", "--gemini_dir=")):
            gemini_raw = arg.split("=", 1)[1]
            i += 1
            continue
        if arg in ("--app-data-dir", "--app_data_dir") and i + 1 < len(args):
            app_data_raw = args[i + 1]
            i += 2
            continue
        if arg.startswith(("--app-data-dir=", "--app_data_dir=")):
            app_data_raw = arg.split("=", 1)[1]
            i += 1
            continue
        i += 1

    gemini_dir = Path(gemini_raw or os.environ.get("GEMINI_HOME") or (real_home / ".gemini")).expanduser()
    clean_app = app_data_raw.lstrip("/\\") or "antigravity-cli"
    app_rel = Path(clean_app)
    if re.match(r"^[A-Za-z]:", clean_app) or app_rel.drive or app_rel.root or app_rel.is_absolute():
        raise LauncherError("Niebezpieczna ścieżka katalogu ACP.")
    app_parts = app_rel.parts
    if ".." in app_parts:
        raise LauncherError("Niebezpieczna ścieżka katalogu ACP.")
    app_data_dir = gemini_dir.joinpath(*app_parts)
    try:
        base_resolved = str(gemini_dir.resolve())
        target_resolved = str(app_data_dir.resolve())
        if os.path.commonpath([base_resolved, target_resolved]) != base_resolved:
            raise LauncherError("Niebezpieczna ścieżka katalogu ACP.")
    except ValueError:
        raise LauncherError("Niebezpieczna ścieżka katalogu ACP.") from None
    return gemini_dir, app_data_dir


def _token_parts(token_obj: object) -> tuple[str, bool, str]:
    if not isinstance(token_obj, dict):
        return "", False, ""
    inner = token_obj.get("token")
    refresh = inner.get("refresh_token") if isinstance(inner, dict) else None
    refresh_str = refresh if isinstance(refresh, str) and refresh else ""
    unified = bool(token_obj.get("unified"))
    auth_method = token_obj.get("auth_method")
    auth_str = auth_method if isinstance(auth_method, str) and auth_method else ""
    return refresh_str, unified, auth_str


def _token_seed_hash(token_obj: object) -> str:
    refresh_str, unified, auth_str = _token_parts(token_obj)
    payload = f"{refresh_str}|{int(unified)}|{auth_str}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _read_existing_token(token_path: Path) -> tuple[bool, str, bool, str]:
    if token_path.is_symlink():
        raise LauncherError("Niebezpieczny plik tokenu profilu.")
    if not token_path.is_file():
        return False, "", False, ""
    try:
        data = json.loads(token_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False, "", False, ""
    refresh_str, unified, auth_str = _token_parts(data)
    return bool(refresh_str), refresh_str, unified, auth_str


def _clear_unified_token_siblings(token_path: Path) -> None:
    for name in UNIFIED_TOKEN_SIBLINGS:
        sibling = token_path.parent / name
        with contextlib.suppress(OSError):
            if sibling.exists() and not sibling.is_symlink():
                sibling.unlink()


def _matches_existing_seed(
    prev_hash: str | None,
    incoming_hash: str,
    incoming_parts: tuple[str, bool, str],
    existing_parts: tuple[str, bool, str],
) -> bool:
    if prev_hash is not None:
        return prev_hash == incoming_hash
    incoming_refresh, incoming_unified, incoming_auth = incoming_parts
    existing_refresh, existing_unified, existing_auth = existing_parts
    return (
        existing_refresh == incoming_refresh
        and (not incoming_unified or existing_unified)
        and (not incoming_auth or bool(existing_auth))
    )


def _seed_acp_token(app_data_dir: Path, credential: dict, *, force: bool = False) -> Path:
    token_path = app_data_dir / "antigravity-oauth-token"
    state_path = app_data_dir / ".agylb-acp-state.json"
    account_id = credential["account"]["id"]
    incoming = credential["token"]
    incoming_parts = _token_parts(incoming)
    incoming_hash = _token_seed_hash(incoming)
    if not force:
        prev_state: dict = {}
        with contextlib.suppress(LauncherError, OSError, ValueError):
            prev_state = load_json(state_path)
        prev_account_id = prev_state.get("accountId")
        prev_hash = prev_state.get("tokenHash") if isinstance(prev_state.get("tokenHash"), str) else None
        if prev_account_id == account_id:
            valid, *existing_parts = _read_existing_token(token_path)
            if valid and _matches_existing_seed(prev_hash, incoming_hash, incoming_parts, tuple(existing_parts)):
                if prev_hash is None:
                    save_json(state_path, {"accountId": account_id, "tokenHash": incoming_hash})
                return token_path
    private_dir(app_data_dir)
    _clear_unified_token_siblings(token_path)
    save_json(token_path, incoming)
    save_json(state_path, {"accountId": account_id, "tokenHash": incoming_hash})
    return token_path


def run_t3_passthrough(command: str, args: list[str]) -> int:
    result = subprocess.run(_spawn_argv(command, args), env=_t3_passthrough_env(), check=False)
    return int(result.returncode)


def run_acp(command: str, args: list[str], real_home: Path) -> int:
    """Run `agy acp` with pure JSON-RPC stdio while sourcing Google credentials from AgentLB."""
    if any(flag in args for flag in ("-h", "--help")):
        return run_t3_passthrough(command, args)

    url, key = configuration(real_home)
    gemini_dir, app_data_dir = _parse_acp_paths(args, real_home)
    credential = pool_request(url, key, "/agy/credential")
    account_id = credential["account"]["id"]
    is_login = "--login" in args
    _seed_acp_token(app_data_dir, credential, force=is_login)
    if is_login:
        # T3 Code runs `agy acp ... --login` when clicking "Sign in / Retry sign-in".
        # Seeding the AgentLB pool token and exiting 0 completes sign-in immediately
        # without opening an interactive Google browser flow.
        return 0

    env = _t3_passthrough_env()
    env["GEMINI_HOME"] = str(gemini_dir)
    proc = subprocess.Popen(_spawn_argv(command, args), env=env, stderr=subprocess.PIPE)
    quota_reported = False
    quota_thread: threading.Thread | None = None

    def _report_quota_async(message: str) -> None:
        with contextlib.suppress(Exception):
            body: dict = {"accountId": account_id, "message": message}
            reset = reset_seconds(message)
            if reset is not None:
                body["resetSeconds"] = reset
            with PoolClient(url, key, timeout=5.0) as report_client:
                pool_json_request(url, key, "/agy/quota", body=body, client=report_client)

    def _check_quota_line(line: bytes) -> None:
        nonlocal quota_reported, quota_thread
        if quota_reported or b"Tool call to " in line:
            return
        match = QUOTA.search(line.decode("utf-8", errors="replace"))
        if match:
            quota_reported = True
            quota_thread = threading.Thread(
                target=_report_quota_async,
                args=(match[1].strip(),),
                daemon=True,
            )
            quota_thread.start()

    def _pump_stderr() -> None:
        pipe = proc.stderr
        if pipe is None:
            return
        pending = b""
        fd = pipe.fileno()
        try:
            while True:
                chunk = os.read(fd, 4096)
                if not chunk:
                    if pending:
                        _check_quota_line(pending)
                    break
                with contextlib.suppress(OSError):
                    sys.stderr.buffer.write(chunk)
                    sys.stderr.buffer.flush()
                if not quota_reported:
                    lines = (pending + chunk).split(b"\n")
                    pending = lines.pop()[-65536:]
                    for line in lines:
                        _check_quota_line(line)
                        if quota_reported:
                            break
        except OSError:
            pass
        finally:
            with contextlib.suppress(OSError):
                pipe.close()

    stderr_thread = threading.Thread(target=_pump_stderr, daemon=True)
    stderr_thread.start()

    previous_sigterm = None
    previous_sigint = None

    def _stop_child() -> None:
        if proc.poll() is not None:
            return
        if os.name == "nt":
            _kill_windows_tree(proc)
        else:
            with contextlib.suppress(OSError):
                proc.terminate()

    def _forward_signal(_signum, _frame) -> None:
        _stop_child()

    try:
        if hasattr(signal, "SIGTERM"):
            previous_sigterm = signal.getsignal(signal.SIGTERM)
            signal.signal(signal.SIGTERM, _forward_signal)
        previous_sigint = signal.getsignal(signal.SIGINT)
        signal.signal(signal.SIGINT, _forward_signal)
        code = int(proc.wait())
    finally:
        if proc.poll() is None:
            _stop_child()
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                proc.wait(timeout=3)
        if previous_sigterm is not None:
            signal.signal(signal.SIGTERM, previous_sigterm)
        if previous_sigint is not None:
            signal.signal(signal.SIGINT, previous_sigint)
        stderr_thread.join(timeout=2.0)
        if quota_thread is not None:
            quota_thread.join(timeout=1.5)
    return code


def _write_lock_owner(lock_fd: int, child_pid: int | None = None) -> None:
    if os.name == "nt":
        return
    try:
        payload = {
            "pid": os.getpid(),
            "pgid": os.getpgrp(),
            "childPid": child_pid,
            "startedAt": int(time.time()),
        }
        data = (json.dumps(payload) + "\n").encode("utf-8")
        os.lseek(lock_fd, 0, os.SEEK_SET)
        os.ftruncate(lock_fd, 0)
        os.write(lock_fd, data)
    except OSError:
        pass


def _read_lock_owner(profile: Path) -> dict | None:
    lock_path = profile / "run.lock"
    try:
        raw = lock_path.read_bytes()[:4096].decode("utf-8", errors="ignore").strip()
        if not raw:
            return None
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else None
    except (OSError, ValueError):
        return None


def _posix_process_state(pid: int) -> str | None:
    if os.name == "nt" or not isinstance(pid, int) or pid <= 1:
        return None
    proc_dir = Path(f"/proc/{pid}")
    if proc_dir.exists():
        try:
            if proc_dir.stat().st_uid != os.getuid():
                return None
            stat_text = (proc_dir / "stat").read_text(encoding="utf-8", errors="ignore")
            rparen = stat_text.rfind(")")
            if rparen == -1:
                return None
            rest = stat_text[rparen + 1:].strip().split()
            if not rest:
                return None
            # Defense-in-depth against PID reuse: verify cmdline looks like agylb/agy/python.
            cmdline = (proc_dir / "cmdline").read_bytes().replace(b"\x00", b" ").decode("utf-8", errors="ignore").lower()
            if cmdline and not any(tok in cmdline for tok in ("agylb", "agy", "python")):
                return None
            return rest[0]
        except OSError:
            return None
    # Non-/proc POSIX fallback (e.g., macOS)
    try:
        out = subprocess.run(
            ["ps", "-o", "uid=,state=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        line = (out.stdout or "").strip()
        if not line:
            return None
        parts = line.split()
        if len(parts) < 2 or int(parts[0]) != os.getuid():
            return None
        return parts[1][0]
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def _find_stopped_lock_pids(owner: dict | None) -> list[int]:
    if not isinstance(owner, dict):
        return []
    stopped: list[int] = []
    for key in ("pid", "childPid"):
        val = owner.get(key)
        if isinstance(val, int) and val > 1 and val != os.getpid() and val not in stopped:
            state = _posix_process_state(val)
            if state in ("T", "t"):
                stopped.append(val)
    return stopped


def _terminate_stopped_lock_holder(owner: dict | None, lock_file) -> bool:
    if os.name == "nt" or not isinstance(owner, dict):
        return False
    targets: list[int] = []
    for key in ("pid", "childPid"):
        val = owner.get(key)
        if (
            isinstance(val, int)
            and val > 1
            and val != os.getpid()
            and val not in targets
            and _posix_process_state(val) is not None
        ):
            targets.append(val)
    if not targets:
        try:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            return False

    # Send SIGTERM + SIGCONT so suspended agylb/agy wakes up, flushes state, and exits cleanly.
    for target in targets:
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.kill(target, signal.SIGTERM)
            os.kill(target, signal.SIGCONT)

    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        try:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            time.sleep(0.05)

    # Escalate to SIGKILL if still wedged after 3s.
    for target in targets:
        if _posix_process_state(target) is not None:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.kill(target, signal.SIGKILL)
                os.kill(target, signal.SIGCONT)

    kill_deadline = time.monotonic() + 1.5
    while time.monotonic() < kill_deadline:
        try:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            time.sleep(0.05)
    return False


@contextlib.contextmanager
def profile_lock(profile: Path):
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    lock_fd = os.open(profile / "run.lock", flags, 0o600)
    with os.fdopen(lock_fd, "r+b") as lock:
        if os.name == "nt":
            try:
                if os.fstat(lock.fileno()).st_size == 0:
                    lock.write(b"0")
                    lock.flush()
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                raise LauncherError("agylb już działa w tym katalogu. Zakończ poprzednią sesję.") from None
            try:
                yield lock
            finally:
                with contextlib.suppress(OSError):
                    lock.seek(0)
                    msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                owner = _read_lock_owner(profile)
                stopped_pids = _find_stopped_lock_pids(owner)
                if stopped_pids:
                    primary_pid = stopped_pids[0]
                    if sys.stdin.isatty() and sys.stdout.isatty():
                        print(f"agylb: poprzednia sesja w tym katalogu jest wstrzymana w tle (Ctrl+Z, PID {primary_pid}).", file=sys.stderr)
                        print("agylb: aby wrócić dokładnie do tamtej sesji, wpisz w terminalu: fg", file=sys.stderr)
                        sys.stderr.flush()
                        sys.stdout.flush()
                        answer = input("Zakończyć wstrzymaną sesję i uruchomić agylb tutaj? [t/N] ").strip().lower()
                        if answer in ("t", "tak", "y", "yes"):
                            if not _terminate_stopped_lock_holder(owner, lock):
                                raise LauncherError(
                                    f"agylb już działa w tym katalogu — nie udało się zamknąć wstrzymanej sesji (PID {primary_pid})."
                                ) from None
                        else:
                            raise LauncherError(
                                f"agylb już działa w tym katalogu — poprzednia sesja jest wstrzymana (Ctrl+Z, PID {primary_pid}). Wpisz 'fg', aby wrócić."
                            ) from None
                    else:
                        raise LauncherError(
                            f"agylb już działa w tym katalogu — poprzednia sesja jest wstrzymana (Ctrl+Z, PID {primary_pid}). Wpisz 'fg', aby wrócić, albo zamknij ją (kill -TERM {primary_pid} && kill -CONT {primary_pid})."
                        ) from None
                else:
                    holder_pid = owner.get("pid") if isinstance(owner, dict) and isinstance(owner.get("pid"), int) else None
                    if holder_pid and _posix_process_state(holder_pid) is not None:
                        raise LauncherError(f"agylb już działa w tym katalogu (PID {holder_pid}). Zakończ poprzednią sesję.") from None
                    raise LauncherError("agylb już działa w tym katalogu. Zakończ poprzednią sesję.") from None
            _write_lock_owner(lock.fileno())
            yield lock


def normalize_resume_args(args: list[str]) -> tuple[list[str], bool, str | None]:
    """Normalize --resume / -r / resume subcommand so bare resume continues the
    most recent conversation (--continue), while explicit IDs pin the right account."""
    out = list(args)
    is_resume = False
    conv_id: str | None = None

    if out and out[0] == "resume":
        is_resume = True
        if len(out) >= 2 and not out[1].startswith("-"):
            out[0] = "--resume"
            conv_id = out[1]
        else:
            out[0] = "--continue"
        return out, is_resume, conv_id

    normalized: list[str] = []
    i = 0
    while i < len(out):
        arg = out[i]
        if arg in ("-c", "--continue"):
            is_resume = True
            normalized.append(arg)
            i += 1
            continue
        if arg in ("-r", "--resume", "--conversation"):
            is_resume = True
            if i + 1 < len(out) and not out[i + 1].startswith("-"):
                conv_id = out[i + 1]
                normalized.append(arg)
                normalized.append(out[i + 1])
                i += 2
            else:
                # Bare --resume / -r without a conversation ID would make agy exit with
                # "flag needs an argument"; map it seamlessly to --continue.
                normalized.append("--continue")
                i += 1
            continue
        matched_eq = False
        for prefix in ("--resume=", "-r=", "--conversation="):
            if arg.startswith(prefix):
                is_resume = True
                val = arg[len(prefix):].strip()
                if val:
                    conv_id = val
                    normalized.append(arg)
                else:
                    normalized.append("--continue")
                matched_eq = True
                break
        if matched_eq:
            i += 1
            continue
        normalized.append(arg)
        i += 1

    return normalized, is_resume, conv_id


def resolve_conversation_account(profile: Path, state: dict, conv_id: str | None) -> str | None:
    if conv_id and "/" not in conv_id and "\\" not in conv_id and ".." not in conv_id and len(conv_id) <= 128:
        known = state.get("knownAccountIds")
        if isinstance(known, dict):
            accounts_dir = profile / "accounts"
            for acct_hash, acct_id in known.items():
                if not isinstance(acct_hash, str) or not isinstance(acct_id, str):
                    continue
                conv_path = accounts_dir / acct_hash / "home" / ".gemini" / "antigravity-cli" / "brain" / conv_id
                if conv_path.exists():
                    return acct_id
    current = state.get("conversationAccountId")
    return current if isinstance(current, str) else None


def skip_permissions_enabled(argv0: str | None = None) -> bool:
    if os.environ.get("AGYLB_SKIP_PERMISSIONS") == "1":
        return True
    name = Path(argv0 if argv0 is not None else sys.argv[0]).stem.lower()
    return name == "agylb-yolo"


def apply_permission_flags(args: list[str], skip_permissions: bool, vscode: bool) -> list[str]:
    if not skip_permissions or vscode:
        return args
    if args and args[0] in NON_SESSION_SUBCOMMANDS:
        return args
    if "--dangerously-skip-permissions" in args:
        return args
    return ["--dangerously-skip-permissions", *args]


def _write_bytes_atomic(path: Path, data: bytes) -> None:
    tmp = path.with_name(f".{path.name}-{uuid.uuid4().hex}")
    try:
        fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def seed_profile(profile_home: Path, account: dict, real_home: Path | None = None) -> None:
    token_path = profile_home / TOKEN_REL
    seed_meta_path = token_path.parent / ".agylb-seed.json"
    incoming = account["token"]
    incoming_parts = _token_parts(incoming)
    incoming_hash = _token_seed_hash(incoming)
    valid, *existing_parts = _read_existing_token(token_path)
    prev_hash = None
    if valid:
        with contextlib.suppress(LauncherError, OSError, ValueError):
            raw_hash = load_json(seed_meta_path).get("tokenHash")
            if isinstance(raw_hash, str) and raw_hash:
                prev_hash = raw_hash
    needs_seed = not valid or not _matches_existing_seed(prev_hash, incoming_hash, incoming_parts, tuple(existing_parts))
    if needs_seed:
        # Each account has its own permanent home; preserve tokens refreshed by AGY
        # unless the local file is missing/corrupt or AgentLB rotated the seed token.
        private_dir(token_path.parent.parent)
        private_dir(token_path.parent)
        _clear_unified_token_siblings(token_path)
        save_json(token_path, incoming)
        save_json(seed_meta_path, {"tokenHash": incoming_hash})
    elif prev_hash is None:
        save_json(seed_meta_path, {"tokenHash": incoming_hash})
    if real_home:
        user_hooks = real_home / ".gemini/config/hooks.json"
        profile_hooks = profile_home / ".gemini/config/hooks.json"
        if user_hooks.is_file():
            private_dir(profile_hooks.parent)
            if not profile_hooks.exists() and not profile_hooks.is_symlink():
                try:
                    profile_hooks.symlink_to(user_hooks)
                except OSError:
                    with contextlib.suppress(OSError):
                        _write_bytes_atomic(profile_hooks, user_hooks.read_bytes())
            elif not profile_hooks.is_symlink():
                with contextlib.suppress(OSError):
                    data = user_hooks.read_bytes()
                    if profile_hooks.read_bytes() != data:
                        _write_bytes_atomic(profile_hooks, data)


def prepare_vscode(profile: Path, profile_home: Path, account: dict) -> tuple[list[str], Path, int]:
    # The hub uses standalone OAuth storage, even with app_data_dir=antigravity-cli.
    token_path = profile_home / '.gemini/jetski-standalone-oauth-token'
    if not token_path.exists():
        save_json(token_path, account['token'])
    settings = load_json(profile / 'vscode.json')
    port = settings.get('port')
    if not isinstance(port, int) or isinstance(port, bool) or not 1024 <= port <= 65535:
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        save_json(profile / 'vscode.json', {'port': port})
    # Never attach to an unrelated process already using our saved port.
    with socket.socket() as listener:
        try:
            listener.bind(('127.0.0.1', port))
        except OSError:
            raise LauncherError('Port serwera VS Code jest zajęty. Zakończ poprzedni serwer agylb.') from None
    workspace = profile / 'agylb.code-workspace'
    save_json(workspace, {
        'folders': [{'path': str(Path.cwd().resolve())}],
        'settings': {'antigravity.serverUrl': f'http://127.0.0.1:{port}', 'remote.autoForwardPorts': False},
        'extensions': {'recommendations': ['google.google-antigravity']},
    })
    return ['--hub', f'--hub-port={port}', '--app_data_dir=antigravity-cli',
            f'--csrf_token={uuid.uuid4()}', f'--add-dir={Path.cwd().resolve()}'], workspace, port


def _format_percent(entry: dict) -> str:
    for field in ("remainingPct", "remainingPercent", "percent", "remainingFraction", "remaining"):
        value = entry.get(field)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            continue
        if field == "remainingFraction" or (field == "remaining" and 0.0 <= float(value) <= 1.0):
            return f"{round(value * 100)}%"
        return f"{round(value)}%"
    return "brak danych"


def _format_reset_suffix(reset_at) -> str:
    if isinstance(reset_at, str) and reset_at:
        return f"reset {reset_at}"
    if isinstance(reset_at, (int, float)) and not isinstance(reset_at, bool) and reset_at > 0:
        return f"reset {int(reset_at)}"
    return ""


def _format_section_summary(entry: dict) -> str:
    if entry.get("supported") is False:
        return "niedostępne w planie"

    parts = []
    readings = entry.get("readings")
    if isinstance(readings, list) and readings:
        for r in readings:
            if not isinstance(r, dict):
                continue
            r_parts = [_format_percent(r)]
            reset_str = _format_reset_suffix(r.get("resetAt"))
            if reset_str:
                r_parts.append(reset_str)
            if r.get("stale") is True:
                r_parts.append("nieświeże")
            r_label = r.get("label") or r.get("variant")
            text = ", ".join(r_parts)
            if isinstance(r_label, str) and r_label and len(readings) > 1:
                parts.append(f"{r_label}: {text}")
            else:
                parts.append(text)

    blocks = entry.get("blocks")
    if isinstance(blocks, list) and blocks:
        block_items = []
        for b in blocks:
            if not isinstance(b, dict):
                continue
            b_label = b.get("label") or b.get("id") or "limit"
            reset_str = _format_reset_suffix(b.get("resetAt"))
            block_items.append(f"{b_label} ({reset_str})" if reset_str else str(b_label))
        if block_items:
            parts.append("limit: " + ", ".join(block_items))

    if parts:
        return "; ".join(parts)

    flat_parts = [_format_percent(entry)]
    reset_str = _format_reset_suffix(entry.get("resetAt"))
    if reset_str:
        flat_parts.append(reset_str)
    if entry.get("stale") is True:
        flat_parts.append("nieświeże")
    return ", ".join(flat_parts)


def _account_status_label(account: dict) -> str:
    label_pl = account.get("labelPl")
    if isinstance(label_pl, str) and label_pl:
        return label_pl
    status = account.get("status", "unknown")
    if status == "unknown":
        diagnostics = account.get("diagnostics")
        if isinstance(diagnostics, dict) and diagnostics.get("status") == "available":
            return STATUS_LABELS["catalog"]
    return STATUS_LABELS.get(status, STATUS_LABELS["unknown"])


def format_quota_human(payload: dict) -> str:
    accounts = payload.get("accounts") if isinstance(payload.get("accounts"), list) else []
    summary = payload.get("summary") if isinstance(payload.get("summary"), dict) else {}
    pinned_id = payload.get("pinned") if isinstance(payload.get("pinned"), str) else None
    lines = ["AgentLB AGY — status limitów (tylko odczyt)"]
    if summary:
        total = summary.get("total", len(accounts))
        available = summary.get("available", 0)
        verified = summary.get("verified", 0)
        unverified = summary.get("unverified", 0)
        limited = summary.get("limited", 0)
        lines.append(
            f"Podsumowanie: {available}/{total} dostępnych "
            f"(ostatnio działało: {verified}, niezweryfikowane: {unverified}, limit: {limited})"
        )
    if not accounts:
        lines.append("Brak skonfigurowanych kont AGY w puli.")
        return "\n".join(lines)

    for account in accounts:
        if not isinstance(account, dict):
            continue
        acc_id = str(account.get("id") or "")
        name = str(account.get("name") or account.get("label") or account.get("email") or acc_id or "konto")
        badge = _account_status_label(account)
        sub = account.get("subscription")
        tier = (sub.get("name") if isinstance(sub, dict) else None) or account.get("subscriptionTier") or account.get("tier")
        is_pinned = bool(account.get("pinned")) or (bool(pinned_id) and pinned_id == acc_id)
        header = f"\n- {name} [{badge}]"
        if isinstance(tier, str) and tier:
            header += f" ({tier})"
        if is_pinned:
            header += " [przypięte]"
        lines.append(header)

        raw_sections = account.get("sections")
        sections_by_prefix = {}
        if isinstance(raw_sections, list):
            for item in raw_sections:
                if isinstance(item, dict) and isinstance(item.get("prefix"), str):
                    sections_by_prefix[item["prefix"]] = item
        elif isinstance(raw_sections, dict):
            for prefix, item in raw_sections.items():
                if isinstance(item, dict):
                    sections_by_prefix[prefix] = item

        for prefix, default_label in QUOTA_SECTIONS:
            entry = sections_by_prefix.get(prefix, {})
            label = entry.get("label") if isinstance(entry.get("label"), str) and entry.get("label") else default_label
            lines.append(f"    {label}: {_format_section_summary(entry)}")

        groups = account.get("quotaGroups")
        if isinstance(groups, list) and groups:
            group_parts = []
            for grp in groups:
                if not isinstance(grp, dict):
                    continue
                g_label = str(grp.get("labelPl") or grp.get("label") or grp.get("name") or "grupa")
                g_readings = grp.get("readings")
                if isinstance(g_readings, list) and g_readings:
                    r_strs = []
                    for r in g_readings:
                        if not isinstance(r, dict):
                            continue
                        r_name = r.get("labelPl") or r.get("label") or r.get("slot") or ""
                        r_val = _format_percent(r)
                        r_suf = " (nieświeże)" if r.get("stale") is True else ""
                        r_strs.append(f"{r_name} {r_val}{r_suf}" if r_name else f"{r_val}{r_suf}")
                    if r_strs:
                        group_parts.append(f"{g_label}: " + ", ".join(r_strs))
                        continue
                g_val = _format_percent(grp)
                suffix = " (nieświeże)" if grp.get("stale") is True else ""
                group_parts.append(f"{g_label}: {g_val}{suffix}")
            if group_parts:
                lines.append("    Grupy limitów: " + " | ".join(group_parts))

    return "\n".join(lines)


def run_quota(
    args: list[str],
    url: str,
    key: str,
    *,
    client: PoolClient | None = None,
) -> int:
    rest = args[1:] if args and args[0] == "quota" else list(args)
    if rest not in ([], ["--json"]):
        raise LauncherError("Użyj: agylb quota [--json]")
    json_mode = "--json" in rest
    payload = pool_json_request(url, key, "/agy/quota-status", client=client)
    if json_mode:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        print(format_quota_human(payload))
    return 0


def _probe_dir_writable(path: Path) -> bool:
    """Verify real filesystem write access (os.access misses Windows NTFS ACL denials)."""
    try:
        if not path.is_dir() or path.is_symlink():
            return False
    except OSError:
        return False
    probe = path / f".doctor-probe-{uuid.uuid4().hex}"
    try:
        fd = os.open(probe, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        return True
    except OSError:
        return False
    finally:
        with contextlib.suppress(OSError):
            probe.unlink(missing_ok=True)


def _permission_error_message() -> str:
    if os.name == "nt":
        return (
            "agylb: Brak uprawnień do lokalnego profilu (PermissionError).\n"
            "Co zrobić (otwórz PowerShell jako Administrator, wykonaj poniższe komendy, potem wróć do zwykłego PowerShella):\n"
            '  takeown /F "$env:USERPROFILE\\.config\\agylb" /R /D Y\n'
            '  icacls "$env:USERPROFILE\\.config\\agylb" /reset /T /C\n'
            '  takeown /F "$env:USERPROFILE\\.local\\share\\agylb" /R /D Y\n'
            '  icacls "$env:USERPROFILE\\.local\\share\\agylb" /reset /T /C'
        )
    return (
        "agylb: Brak uprawnień do lokalnego profilu (PermissionError). "
        "Sprawdź właściciela i uprawnienia ~/.config/agylb oraz ~/.local/share/agylb."
    )


def run_doctor(
    args: list[str],
    command: str | None,
    profile: Path,
    url: str | None,
    key: str | None,
    config_path: Path,
    *,
    client: PoolClient | None = None,
) -> int:
    rest = args[1:] if args and args[0] == "doctor" else list(args)
    if rest not in ([], ["--json"]):
        raise LauncherError("Użyj: agylb doctor [--json]")
    json_mode = "--json" in rest

    py_ver = f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}"
    python_check = {"ok": sys.version_info >= (3, 8), "version": py_ver}

    agy_exists = bool(command) and Path(command).is_file()
    agy_exec = agy_exists and (os.name == "nt" or os.access(command, os.X_OK))
    agy_check = {"ok": agy_exec, "path": command}

    url_ok = False
    https_ok = False
    if isinstance(url, str) and url:
        try:
            validated = validate_url(url)
            url_ok = True
            https_ok = validated.startswith("https://")
        except LauncherError:
            url_ok = False
    key_present = isinstance(key, str) and bool(key) and not any(c in key for c in "\r\n")
    try:
        cfg_exists = config_path.is_file()
    except OSError:
        cfg_exists = False
    cfg_perms_ok = True
    cfg_mode = None
    if cfg_exists and os.name != "nt":
        try:
            mode_bits = stat.S_IMODE(config_path.stat().st_mode)
            cfg_mode = oct(mode_bits)
            cfg_perms_ok = (mode_bits & 0o077) == 0
        except OSError:
            cfg_perms_ok = False
    config_check = {
        "ok": url_ok and key_present and cfg_perms_ok,
        "url": url,
        "https": https_ok,
        "keyPresent": key_present,
        "configFileExists": cfg_exists,
        "permissionsOk": cfg_perms_ok,
        "mode": cfg_mode,
    }

    try:
        profile_exists = profile.is_dir() and not profile.is_symlink()
    except OSError:
        profile_exists = False
    profile_writable = _probe_dir_writable(profile) if profile_exists else False
    profile_perms_ok = True
    profile_mode = None
    if profile_exists and os.name != "nt":
        try:
            p_bits = stat.S_IMODE(profile.stat().st_mode)
            profile_mode = oct(p_bits)
            profile_perms_ok = p_bits == 0o700
        except OSError:
            profile_perms_ok = False
    profile_check = {
        "ok": profile_exists and profile_writable and profile_perms_ok,
        "path": str(profile),
        "writable": profile_writable,
        "mode": profile_mode,
    }

    pool_access = {"ok": False, "latencyMs": None}
    quota_status = {"ok": False, "available": False, "status": "unavailable"}

    if url_ok and key_present:
        ctx = contextlib.nullcontext(client) if client is not None else PoolClient(url, key)
        with ctx as active_client:
            started = time.monotonic()
            try:
                pool_request(url, key, "/agy/credential", client=active_client)
                latency_ms = round((time.monotonic() - started) * 1000.0, 1)
                pool_access = {"ok": True, "latencyMs": latency_ms}
            except LauncherError as exc:
                pool_access = {"ok": False, "latencyMs": None, "error": str(exc)}

            if pool_access["ok"]:
                try:
                    q_reply = pool_json_request(url, key, "/agy/quota-status", client=active_client)
                    if isinstance(q_reply.get("accounts"), list):
                        accounts = q_reply["accounts"]
                        q_summary = q_reply.get("summary") if isinstance(q_reply.get("summary"), dict) else {}
                        total = q_summary.get("total", len(accounts))
                        available = q_summary.get(
                            "available",
                            sum(
                                1
                                for item in accounts
                                if isinstance(item, dict)
                                and item.get("enabled", True)
                                and item.get("status") not in ("disabled", "quota", "cooldown", "error")
                            ),
                        )
                        quota_status = {
                            "ok": True,
                            "available": True,
                            "totalAccounts": total,
                            "availableAccounts": available,
                        }
                    else:
                        quota_status = {"ok": True, "available": False, "status": "unavailable"}
                except PoolHttpError as exc:
                    if exc.status == 404:
                        quota_status = {"ok": True, "available": False, "status": "unavailable"}
                    else:
                        quota_status = {"ok": False, "available": False, "error": str(exc)}
                except LauncherError as exc:
                    quota_status = {"ok": False, "available": False, "error": str(exc)}

    checks = {
        "python": python_check,
        "agyBinary": agy_check,
        "config": config_check,
        "profileDir": profile_check,
        "poolAccess": pool_access,
        "quotaStatus": quota_status,
    }
    overall_ok = all(checks[name]["ok"] for name in ("python", "agyBinary", "config", "profileDir", "poolAccess"))
    report = {
        "ok": overall_ok,
        "version": VERSION,
        "agy": command,
        "url": url,
        "profile": str(profile),
        "checks": checks,
        "pool": {
            "reachable": pool_access["ok"],
            "latencyMs": pool_access.get("latencyMs"),
            "quotaStatus": quota_status,
        },
    }

    if json_mode:
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0 if overall_ok else 1

    if not pool_access["ok"]:
        raise LauncherError(pool_access.get("error") or "Nie udało się połączyć z pulą AgentLB.")

    print(f"AGY: {command}")
    print("Pula AgentLB: dostępna")
    print(f"Profil rozmów: {profile}")
    print(f"Python: {py_ver}")
    if pool_access.get("latencyMs") is not None:
        print(f"Opóźnienie puli: {pool_access['latencyMs']} ms")
    if quota_status.get("available"):
        print(f"Status limitów AGY: {quota_status.get('availableAccounts', 0)}/{quota_status.get('totalAccounts', 0)} dostępnych")
    else:
        print("Status limitów AGY: niedostępny")
    if not cfg_perms_ok:
        print(f"Uwaga: plik konfiguracji {config_path} ma zbyt szerokie uprawnienia ({cfg_mode}); zalecane 0o600.", file=sys.stderr)
    if not profile_writable:
        print(_permission_error_message(), file=sys.stderr)
    return 0 if overall_ok else 1


def main(args: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if args is None else args)
    skip_permissions = skip_permissions_enabled()
    vscode = bool(args and args[0] == 'vscode')
    if vscode:
        if not sys.platform.startswith('linux'):
            raise LauncherError('agylb vscode obsługuje obecnie Linux i WSL. Izolacja macOS Keychain wymaga osobnej weryfikacji.')
        if len(args) != 1:
            raise LauncherError('Użyj agylb vscode bez dodatkowych argumentów, w katalogu projektu.')
        args = []
    t3_shim = os.environ.get("AGYLB_T3_SHIM") == "1"
    real_home = _real_home()
    if t3_shim and args == ["--version"]:
        command = find_agy_command(real_home)
        if not command:
            raise LauncherError("Nie znaleziono programu agy.")
        return run_t3_passthrough(command, args)
    if t3_shim and args and args[0] == "usage":
        command = find_agy_command(real_home)
        if not command:
            raise LauncherError("Nie znaleziono programu agy.")
        return run_t3_passthrough(command, args)
    if args and args[0] == "acp":
        command = find_agy_command(real_home)
        if not command:
            raise LauncherError("Nie znaleziono programu agy.")
        return run_acp(command, args, real_home)
    if args in (["--help"], ["-h"]):
        print(HELP)
        return 0
    if args == ["--version"]:
        print(f"agylb {VERSION}")
        return 0
    if any(arg == "--log-file" or arg.startswith("--log-file=") for arg in args):
        raise LauncherError("agylb zarządza logiem; usuń --log-file.")
    config_path = real_home / ".config/agylb/config.json"

    if args and args[0] == "quota":
        url, key = configuration(real_home)
        return run_quota(args, url, key)

    if args and args[0] == "doctor":
        json_mode = "--json" in args
        command = find_agy_command(real_home)
        if not command and not json_mode:
            raise LauncherError("Nie znaleziono programu agy.")
        try:
            url, key = configuration(real_home)
        except LauncherError:
            if not json_mode:
                raise
            url, key = None, None
        root = Path(os.environ.get("AGYLB_HOME", real_home / ".local/share/agylb")).expanduser().resolve()
        workspace_id = hashlib.sha256(str(Path.cwd().resolve()).encode()).hexdigest()[:24]
        profile = root / "workspaces" / workspace_id
        with contextlib.suppress(PermissionError):
            private_dir(root)
            private_dir(profile)
        return run_doctor(args, command, profile, url, key, config_path)

    command = find_agy_command(real_home)
    if not command:
        raise LauncherError("Nie znaleziono programu agy.")
    url, key = configuration(real_home)
    root = Path(os.environ.get("AGYLB_HOME", real_home / ".local/share/agylb")).expanduser().resolve()
    private_dir(root)
    workspace_id = hashlib.sha256(str(Path.cwd().resolve()).encode()).hexdigest()[:24]
    profile = root / ("vscode" if vscode else "workspaces") / workspace_id
    private_dir(profile)
    with profile_lock(profile) as lock, PoolClient(url, key) as pool_client:
        state_path = profile / "state.json"
        state = load_json(state_path)
        args, resume, conv_id = normalize_resume_args(args)
        previous_account_id = state.get("accountId") if isinstance(state.get("accountId"), str) else None
        # Only resume/continue pins to the conversation's previous account; fresh sessions always
        # switch to whichever account AgentLB currently considers active.
        current = resolve_conversation_account(profile, state, conv_id) if resume else None
        endpoint = "/agy/credential" + ("?current=" + urllib.parse.quote(current, safe="") if isinstance(current, str) else "")
        account = pool_request(url, key, endpoint, client=pool_client)
        if resume and (state.get("rotationRequired") or (current and current != account["account"]["id"])):
            raise LauncherError("Konto się zmieniło. Rozmowa pozostaje zapisana. Uruchom agylb bez --continue/--resume, aby zacząć nową.")
        account_id = account["account"]["id"]
        account_hash = hashlib.sha256(account_id.encode()).hexdigest()[:24]
        profile_home = profile / "accounts" / account_hash / "home"
        private_dir(profile_home)
        seed_profile(profile_home, account, real_home=real_home)
        if vscode:
            args, workspace, port = prepare_vscode(profile, profile_home, account)
            print(f'VS Code: Plik → Otwórz obszar roboczy z pliku: {workspace}', flush=True)
            print(f'Serwer agylb: http://127.0.0.1:{port}. Zostaw ten terminal otwarty. Ctrl+C kończy serwer.', flush=True)
            print('Remote SSH / WSL: otwórz plik na tym samym hoście. Po zmianie konta wybierz Nowa rozmowa.', flush=True)
        conversational = not args or args[0].startswith("-")
        launch_args = apply_permission_flags(args, skip_permissions, vscode)
        state["accountId"] = account_id
        state["workspace"] = str(Path.cwd())
        known_ids = state.get("knownAccountIds")
        if not isinstance(known_ids, dict):
            known_ids = {}
        known_ids[account_hash] = account_id
        if len(known_ids) > 20:
            for stale_key in list(known_ids.keys())[:-20]:
                known_ids.pop(stale_key, None)
        state["knownAccountIds"] = known_ids
        if conversational:
            state["conversationAccountId"] = account_id
            state.pop("rotationRequired", None)
        save_json(state_path, state)
        logs = profile / "logs"
        private_dir(logs)
        log = logs / f"run-{time.time_ns()}.log"
        fd = os.open(log, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        for stale in sorted(logs.glob("run-*.log"), reverse=True)[50:]:
            stale.unlink(missing_ok=True)
        acct_info = account.get("account") if isinstance(account.get("account"), dict) else {}
        raw_label = acct_info.get("email") or acct_info.get("id") or account_id
        acct_label = (
            "".join(ch for ch in str(raw_label) if ch.isprintable()).strip()
            or "".join(ch for ch in str(account_id) if ch.isprintable()).strip()
            or "unknown"
        )
        if previous_account_id and previous_account_id != account_id:
            print(
                f"agylb: przełączono na aktywne konto z puli AgentLB ({acct_label}); rozmowy są zapisywane.",
                file=sys.stderr,
            )
        else:
            print(f"agylb: konto z puli AgentLB ({acct_label}); rozmowy są zapisywane.", file=sys.stderr)
        status, message = run_agy(command, launch_args, profile_home, log, lock.fileno(), vscode=vscode)
        if not message:
            return status
        state["rotationRequired"] = True
        save_json(state_path, state)
        print(f"\nagylb: limit konta wyczerpany. Rozmowa pozostaje w {profile_home}.", file=sys.stderr)
        pool_request(
            url,
            key,
            "/agy/quota",
            {"accountId": account["account"]["id"], "resetSeconds": reset_seconds(message), "message": "AGY quota exhausted"},
            client=pool_client,
        )
        if vscode:
            print('VS Code: limit wyczerpany. Aby zmienić konto, uruchom ponownie agylb vscode i wybierz Nowa rozmowa w rozszerzeniu.', file=sys.stderr)
            return 75
        if sys.stdin.isatty() and sys.stdout.isatty():
            sys.stderr.flush()
            sys.stdout.flush()
            if os.name == "nt":
                _restore_windows_console_state(None, emit_vt=False)
            answer = input("Uruchomić nową rozmowę na kolejnym koncie? [t/N] ").strip().lower()
            if answer in ("t", "tak"):
                if skip_permissions:
                    os.environ["AGYLB_SKIP_PERMISSIONS"] = "1"
                # Drop prompt/resume arguments: never replay a turn or tool action.
                return 76
        return 75


if __name__ == "__main__":
    try:
        next_args = None
        while True:
            result = main(next_args)
            if result == 76:
                if os.name == "nt":
                    next_args = []
                    continue
                os.execv(sys.executable, [sys.executable, str(Path(__file__).resolve())])
            sys.exit(result)
    except PermissionError:
        print(_permission_error_message(), file=sys.stderr)
        sys.exit(1)
    except (LauncherError, OSError, ValueError) as exc:
        # Do not print raw network/config errors: they may contain credentials.
        print(f"agylb: {exc if isinstance(exc, LauncherError) else 'Błąd lokalnego profilu; sprawdź uprawnienia i konfigurację.'}", file=sys.stderr)
        sys.exit(1)
    except (KeyboardInterrupt, EOFError):
        sys.exit(130)
