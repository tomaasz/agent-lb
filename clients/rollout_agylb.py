#!/usr/bin/env python3
"""Retry installation on an explicit private queue of temporarily offline hosts."""

import argparse
import concurrent.futures
import contextlib
import fcntl
import http.client
import json
import os
import re
import shlex
import shutil
import ssl
import subprocess
import sys
import tempfile
import urllib.parse
from pathlib import Path

HOST_RE = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9.-]*")
MAX_RESPONSE_BYTES = 1_048_576
DEFAULT_WORKERS = 4
MIN_WORKERS = 1
MAX_WORKERS = 16


class RolloutError(ValueError):
    """Secret-free rollout validation or transport error."""


def _strip_suffix(text, suffix):
    if suffix and text.endswith(suffix):
        return text[:-len(suffix)]
    return text


def _validate_url(url):
    if not isinstance(url, str) or not url:
        raise ValueError("Invalid URL")
    parsed = urllib.parse.urlsplit(url)
    if (
        (parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "::1")))
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("URL requires HTTPS (HTTP allowed only for loopback)")
    return url.rstrip("/")


def _check_forbidden_markers(obj):
    if not isinstance(obj, dict):
        return
    if "allowCredentialRelay" in obj:
        raise ValueError("Payload must not include allowCredentialRelay")
    name = obj.get("name")
    if isinstance(name, str) and name.strip().lower() in ("__primary__", "primary"):
        raise ValueError("Primary/master key cannot be distributed to workstations")
    role = obj.get("role")
    if isinstance(role, str) and role.strip().lower() == "primary":
        raise ValueError("Primary/master key cannot be distributed to workstations")
    if obj.get("isPrimary") is True:
        raise ValueError("Primary/master key cannot be distributed to workstations")


def validate_pending_payload(raw_bytes):
    try:
        payload = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise RolloutError("Pending payload is not valid JSON") from None
    if not isinstance(payload, dict):
        raise RolloutError("Pending payload must be a JSON object")

    _check_forbidden_markers(payload)
    settings = payload.get("settings") if isinstance(payload.get("settings"), dict) else payload
    if settings is not payload:
        _check_forbidden_markers(settings)

    key = settings.get("key")
    if not isinstance(key, str) or not key or any(c in key for c in "\r\n"):
        raise RolloutError("Pending payload missing valid station key")

    if "url" in settings and settings["url"] is not None:
        _validate_url(settings["url"])
    elif settings is not payload and "url" in payload and payload["url"] is not None:
        _validate_url(payload["url"])

    return payload


def _create_ssl_context():
    ctx = ssl.create_default_context()
    # Python 3.13+ enables VERIFY_X509_STRICT by default, which rejects trusted
    # OS/enterprise CA certificates missing Authority Key Identifier.
    ctx.verify_flags &= ~getattr(ssl, "VERIFY_X509_STRICT", 0)
    return ctx


def fetch_workstations_status(status_url, api_key=None, timeout=10):
    base_url = _validate_url(status_url)
    if api_key is not None and (not isinstance(api_key, str) or any(c in api_key for c in "\r\n")):
        raise RolloutError("Invalid AGENT_LB_API_KEY")
    parsed = urllib.parse.urlsplit(base_url)
    path = parsed.path.rstrip("/")
    if not path.endswith(("/api/workstations/status", "/workstations/status")):
        path = path + "/api/workstations/status"
    headers = {"Accept": "application/json", "Connection": "close"}
    if api_key:
        headers["x-api-key"] = api_key

    if parsed.scheme == "https":
        conn = http.client.HTTPSConnection(
            parsed.hostname,
            parsed.port,
            timeout=timeout,
            context=_create_ssl_context(),
        )
    else:
        conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=timeout)

    try:
        conn.request("GET", path, headers=headers)
        resp = conn.getresponse()
        if 300 <= resp.status < 400:
            raise RolloutError(f"Refusing HTTP redirect ({resp.status})")
        raw = resp.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise RolloutError("Status response exceeds maximum size")
        if resp.status != 200:
            raise RolloutError(f"Status endpoint returned HTTP {resp.status}")
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise RolloutError("Status response must be a JSON object")
        return data
    except (http.client.HTTPException, ssl.SSLError, OSError, UnicodeDecodeError, ValueError) as exc:
        if isinstance(exc, ValueError):
            raise
        raise RolloutError("Failed to fetch workstations status") from None
    finally:
        with contextlib.suppress(OSError, http.client.HTTPException):
            conn.close()


def rollout_host(host, payload_file, installer):
    try:
        raw_payload = payload_file.read_bytes()
        validate_pending_payload(raw_payload)
    except (OSError, ValueError):
        return {
            "host": host,
            "ok": False,
            "status": "invalid_payload",
            "message": host + ": invalid pending payload",
        }

    ctl_dir = tempfile.mkdtemp(prefix="agylb-ssh-")
    os.chmod(ctl_dir, 0o700)
    control_path = os.path.join(ctl_dir, "c-%C")
    ssh = [
        "ssh",
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=5",
        "-o", "StrictHostKeyChecking=yes",
        "-o", "ControlMaster=auto",
        "-o", f"ControlPath={control_path}",
        "-o", "ControlPersist=30s",
        host,
    ]
    # Check dependencies before touching remote files. The installer
    # never runs if this machine has no AGY backend yet.
    try:
        probe = subprocess.run(
            ssh + ["export PATH=\"$HOME/.local/bin:$PATH\"; python3 -c 'import sys; sys.exit(sys.version_info < (3,8))' && command -v agy >/dev/null"],
            check=False,
            capture_output=True,
            timeout=10,
        )
        if probe.returncode:
            return {
                "host": host,
                "ok": False,
                "status": "waiting_agy",
                "message": host + ": waiting for SSH and AGY",
            }
        installed = subprocess.run(
            ssh + ["python3 -c " + shlex.quote(installer)],
            check=False,
            input=raw_payload,
            capture_output=True,
            timeout=25,
        )
        if installed.returncode:
            return {
                "host": host,
                "ok": False,
                "status": "install_pending",
                "message": host + ": install pending",
            }
        verified = subprocess.run(
            ssh + ['PATH="$HOME/.local/bin:$PATH" "$HOME/.local/bin/agylb" doctor'],
            check=False,
            capture_output=True,
            timeout=20,
        )
        if verified.returncode:
            return {
                "host": host,
                "ok": False,
                "status": "access_pending",
                "message": host + ": installed; station access pending",
            }
        # Keep only the successful audit marker; credentials remain in
        # the remote private config, not in an extra local bundle.
        payload_file.with_suffix(".done").write_text("Installed and doctor passed\n")
        payload_file.unlink()
        return {
            "host": host,
            "ok": True,
            "status": "installed",
            "message": host + ": installed and verified",
        }
    except (subprocess.TimeoutExpired, OSError):
        return {
            "host": host,
            "ok": False,
            "status": "waiting_ssh",
            "message": host + ": waiting for SSH",
        }
    finally:
        try:
            if os.path.isdir(ctl_dir) and any(Path(ctl_dir).iterdir()):
                subprocess.run(
                    ["ssh", "-o", "BatchMode=yes", "-o", f"ControlPath={control_path}", "-O", "exit", host],
                    check=False,
                    capture_output=True,
                    timeout=5,
                )
        finally:
            shutil.rmtree(ctl_dir, ignore_errors=True)


def _parse_args(argv):
    parser = argparse.ArgumentParser(
        prog="rollout_agylb.py",
        description="Retry agylb installation on queued workstations over OpenSSH ControlMaster.",
    )
    parser.add_argument("queue_dir", help="Private queue directory containing *.pending.json files")
    parser.add_argument(
        "--workers",
        type=int,
        default=DEFAULT_WORKERS,
        help="Maximum parallel SSH workers (clamped 1..16, default 4)",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="json_output",
        help="Emit pure JSON summary on stdout",
    )
    parser.add_argument(
        "--status-url",
        default=None,
        help="Optional AgentLB server URL for read-only /api/workstations/status parity check (uses AGENT_LB_API_KEY env)",
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = _parse_args(sys.argv[1:] if argv is None else argv)
    workers = max(MIN_WORKERS, min(MAX_WORKERS, args.workers))
    directory = Path(args.queue_dir).resolve()
    lock_fd = os.open(directory / "rollout.lock", os.O_CREAT | os.O_RDWR, 0o600)
    with os.fdopen(lock_fd, "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if args.json_output:
                print(json.dumps({"ok": True, "skipped": True, "reason": "locked", "results": [], "remaining": 0}, indent=2), flush=True)
            return
        installer = Path(__file__).with_name("install_agylb.py").read_text()
        pending_files = sorted(directory.glob("*.pending.json"), key=lambda item: item.name)

        invalid_results = []
        valid_tasks = []
        for payload_file in pending_files:
            host = _strip_suffix(payload_file.name, ".pending.json")
            if not HOST_RE.fullmatch(host):
                invalid_results.append({
                    "host": host,
                    "ok": False,
                    "status": "invalid_host",
                    "message": "Invalid host in queue",
                })
                continue
            valid_tasks.append((host, payload_file))

        host_results = []
        if len(valid_tasks) > 1 and workers > 1:
            max_workers = min(workers, len(valid_tasks))
            with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as executor:
                future_map = {
                    executor.submit(rollout_host, host, payload_file, installer): host
                    for host, payload_file in valid_tasks
                }
                for future in concurrent.futures.as_completed(future_map):
                    host_results.append(future.result())
            host_results.sort(key=lambda item: item["host"])
        else:
            for host, payload_file in valid_tasks:
                host_results.append(rollout_host(host, payload_file, installer))

        all_results = invalid_results + host_results
        if not args.json_output:
            for item in all_results:
                print(item["message"], flush=True)

        remaining_files = list(directory.glob("*.pending.json"))
        if not remaining_files:
            subprocess.run(
                ["systemctl", "--user", "disable", "--now", "agylb-rollout.timer"],
                check=False,
                capture_output=True,
            )
            if not args.json_output:
                print("All queued hosts complete", flush=True)

        workstations_status = None
        workstations_error = None
        if args.status_url:
            api_key = os.environ.get("AGENT_LB_API_KEY") or None
            try:
                workstations_status = fetch_workstations_status(args.status_url, api_key=api_key)
            except ValueError as exc:
                workstations_error = str(exc)
                print(f"rollout_agylb: status check failed: {workstations_error}", file=sys.stderr, flush=True)

        if args.json_output:
            summary = {
                "ok": all(item["ok"] for item in all_results) and not remaining_files and workstations_error is None,
                "workers": workers,
                "results": all_results,
                "remaining": len(remaining_files),
            }
            if args.status_url:
                if workstations_status is not None:
                    summary["workstationsStatus"] = workstations_status
                if workstations_error is not None:
                    summary["workstationsStatusError"] = workstations_error
            print(json.dumps(summary, indent=2, ensure_ascii=False), flush=True)
        elif workstations_status is not None:
            ws_summary = workstations_status.get("summary") if isinstance(workstations_status.get("summary"), dict) else {}
            if ws_summary:
                print(
                    f"Workstations status: {ws_summary.get('active', 0)} active / {ws_summary.get('total', 0)} total",
                    flush=True,
                )


if __name__ == "__main__":
    main()
