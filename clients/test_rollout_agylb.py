"""Unit tests for clients/rollout_agylb.py."""

import contextlib
import fcntl
import importlib.util
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROLLOUT_SCRIPT = Path(__file__).resolve().with_name("rollout_agylb.py")
_SPEC = importlib.util.spec_from_file_location("rollout_agylb", ROLLOUT_SCRIPT)
rollout_agylb = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(rollout_agylb)

SENTINEL_SECRET = "tc-rollout-super-secret-value"


def _ok_result(cmd):
    return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")


def _fail_result(cmd, code=1):
    return subprocess.CompletedProcess(cmd, code, stdout=b"", stderr=b"error")


class RolloutAgylbTests(unittest.TestCase):
    def test_missing_cli_arg_exits_nonzero(self):
        proc = subprocess.run(
            [sys.executable, str(ROLLOUT_SCRIPT)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(proc.returncode, 0)

    def test_successful_host_rollout_delivers_payload_via_stdin_and_disables_timer(self):
        with tempfile.TemporaryDirectory(prefix="rollout-ok-") as tmp:
            queue = Path(tmp)
            payload_file = queue / "workstation-1.example.pending.json"
            payload_bytes = json.dumps(
                {"url": "https://lb.example", "key": SENTINEL_SECRET}
            ).encode("utf-8")
            payload_file.write_bytes(payload_bytes)

            calls = []

            def fake_run(cmd, **kwargs):
                calls.append((list(cmd), dict(kwargs)))
                return _ok_result(cmd)

            stdout = io.StringIO()
            with (
                patch.object(sys, "argv", [str(ROLLOUT_SCRIPT), str(queue)]),
                patch.object(rollout_agylb.subprocess, "run", side_effect=fake_run),
                contextlib.redirect_stdout(stdout),
            ):
                rollout_agylb.main()

            out_text = stdout.getvalue()
            self.assertEqual(len(calls), 4)

            probe_cmd, _ = calls[0]
            install_cmd, install_kwargs = calls[1]
            doctor_cmd, _ = calls[2]
            timer_cmd, _ = calls[3]

            self.assertEqual(probe_cmd[0], "ssh")
            self.assertIn("workstation-1.example", probe_cmd)
            self.assertIn("command -v agy", probe_cmd[-1])

            self.assertEqual(install_cmd[0], "ssh")
            self.assertEqual(install_kwargs.get("input"), payload_bytes)

            self.assertEqual(doctor_cmd[0], "ssh")
            self.assertIn("doctor", doctor_cmd[-1])

            self.assertEqual(
                timer_cmd,
                ["systemctl", "--user", "disable", "--now", "agylb-rollout.timer"],
            )

            for cmd, _ in calls:
                self.assertNotIn(SENTINEL_SECRET, " ".join(cmd))
            self.assertNotIn(SENTINEL_SECRET, out_text)

            self.assertFalse(payload_file.exists())
            done_file = payload_file.with_suffix(".done")
            self.assertTrue(done_file.exists())
            self.assertEqual(done_file.read_text(encoding="utf-8"), "Installed and doctor passed\n")
            self.assertIn("workstation-1.example: installed and verified", out_text)
            self.assertIn("All queued hosts complete", out_text)

    def test_rejects_malicious_hostnames_without_invoking_ssh(self):
        bad_hosts = ["-oProxyCommand=id", "host;rm -rf", ".leadingdot", "bad host"]
        with tempfile.TemporaryDirectory(prefix="rollout-badhost-") as tmp:
            queue = Path(tmp)
            created = []
            for host in bad_hosts:
                f = queue / f"{host}.pending.json"
                f.write_text('{"key":"unused"}\n', encoding="utf-8")
                created.append(f)

            calls = []

            def fake_run(cmd, **kwargs):
                calls.append(list(cmd))
                return _ok_result(cmd)

            stdout = io.StringIO()
            with (
                patch.object(sys, "argv", [str(ROLLOUT_SCRIPT), str(queue)]),
                patch.object(rollout_agylb.subprocess, "run", side_effect=fake_run),
                contextlib.redirect_stdout(stdout),
            ):
                rollout_agylb.main()

            out_text = stdout.getvalue()
            self.assertEqual(out_text.count("Invalid host in queue"), len(bad_hosts))
            self.assertEqual(calls, [])
            for f in created:
                self.assertTrue(f.exists())

        # Also verify path-traversal hostname ("../escape") via mocked glob
        class _FakePending:
            name = "../escape.pending.json"

        with tempfile.TemporaryDirectory(prefix="rollout-traversal-") as tmp:
            queue = Path(tmp)
            calls = []
            stdout = io.StringIO()
            with (
                patch.object(sys, "argv", [str(ROLLOUT_SCRIPT), str(queue)]),
                patch.object(Path, "glob", return_value=[_FakePending()]),
                patch.object(rollout_agylb.subprocess, "run", side_effect=lambda cmd, **kw: calls.append(cmd)),
                contextlib.redirect_stdout(stdout),
            ):
                rollout_agylb.main()

            self.assertIn("Invalid host in queue", stdout.getvalue())
            self.assertEqual(calls, [])

    def test_failure_stages_and_exceptions_preserve_pending_without_leaking_secret(self):
        scenarios = [
            ("probe_rc_1", [_fail_result(["ssh"])], "waiting for SSH and AGY"),
            ("install_rc_1", [_ok_result(["ssh"]), _fail_result(["ssh"])], "install pending"),
            (
                "doctor_rc_1",
                [_ok_result(["ssh"]), _ok_result(["ssh"]), _fail_result(["ssh"])],
                "installed; station access pending",
            ),
            (
                "timeout_expired",
                [subprocess.TimeoutExpired("ssh", 10)],
                "waiting for SSH",
            ),
            ("os_error", [OSError("ssh missing")], "waiting for SSH"),
        ]

        for label, outcomes, expected_msg in scenarios:
            with self.subTest(scenario=label), tempfile.TemporaryDirectory(prefix="rollout-fail-") as tmp:
                queue = Path(tmp)
                payload_file = queue / "node-a.example.pending.json"
                payload_bytes = json.dumps({"key": SENTINEL_SECRET}).encode("utf-8")
                payload_file.write_bytes(payload_bytes)

                seq = iter(outcomes)
                seen_cmds = []

                def fake_run(cmd, _seen=seen_cmds, _seq=seq, **kwargs):
                    _seen.append(list(cmd))
                    outcome = next(_seq)
                    if isinstance(outcome, BaseException):
                        raise outcome
                    return outcome

                stdout = io.StringIO()
                with (
                    patch.object(sys, "argv", [str(ROLLOUT_SCRIPT), str(queue)]),
                    patch.object(rollout_agylb.subprocess, "run", side_effect=fake_run),
                    contextlib.redirect_stdout(stdout),
                ):
                    rollout_agylb.main()

                out_text = stdout.getvalue()
                self.assertIn(f"node-a.example: {expected_msg}", out_text)
                self.assertNotIn(SENTINEL_SECRET, out_text)
                self.assertTrue(payload_file.exists())
                self.assertEqual(payload_file.read_bytes(), payload_bytes)
                self.assertFalse(payload_file.with_suffix(".done").exists())
                for cmd in seen_cmds:
                    self.assertNotEqual(cmd[0], "systemctl")

    def test_flock_contention_exits_cleanly_without_ssh(self):
        with tempfile.TemporaryDirectory(prefix="rollout-lock-") as tmp:
            queue = Path(tmp)
            payload_file = queue / "locked-host.example.pending.json"
            payload_file.write_text('{"key":"tc-locked"}\n', encoding="utf-8")

            lock_fd = os.open(queue / "rollout.lock", os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                calls = []

                def record_call(cmd, _calls=calls, **kw):
                    _calls.append(cmd)

                stdout = io.StringIO()
                with (
                    patch.object(sys, "argv", [str(ROLLOUT_SCRIPT), str(queue)]),
                    patch.object(rollout_agylb.subprocess, "run", side_effect=record_call),
                    contextlib.redirect_stdout(stdout),
                ):
                    rollout_agylb.main()

                self.assertEqual(calls, [])
                self.assertTrue(payload_file.exists())
            finally:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
                os.close(lock_fd)


    def test_python38_strip_suffix_and_no_removesuffix_in_source(self):
        self.assertEqual(rollout_agylb._strip_suffix("ws-1.pending.json", ".pending.json"), "ws-1")
        self.assertEqual(rollout_agylb._strip_suffix("ws-1.json", ".pending.json"), "ws-1.json")
        source = ROLLOUT_SCRIPT.read_text(encoding="utf-8")
        self.assertNotIn(".removesuffix(", source)

    def test_parallel_rollout_controlmaster_socket_gated_exit_and_cleanup(self):
        with tempfile.TemporaryDirectory(prefix="rollout-parallel-") as tmp:
            queue = Path(tmp)
            for host in ("node-b.example", "node-a.example"):
                (queue / f"{host}.pending.json").write_bytes(
                    json.dumps({"settings": {"url": "https://lb.example", "key": SENTINEL_SECRET}}).encode("utf-8")
                )

            seen_cmds = []
            seen_ctl_dirs = []
            lock = threading.Lock()
            barrier_hits = []

            def fake_run(cmd, **kwargs):
                cmd_list = list(cmd)
                ctl_dir = None
                for arg in cmd_list:
                    if arg.startswith("ControlPath="):
                        ctl_path = arg.split("=", 1)[1]
                        ctl_dir = Path(ctl_path).parent
                        self.assertEqual(stat.S_IMODE(ctl_dir.stat().st_mode), 0o700)
                        self.assertEqual(Path(ctl_path).name, "c-%C")
                        with lock:
                            seen_ctl_dirs.append(ctl_dir)
                # Simulate socket creation ONLY for node-b.example probe
                if cmd_list[0] == "ssh" and "node-b.example" in cmd_list and "command -v agy" in cmd_list[-1]:
                    (ctl_dir / "c-mock-socket").write_text("", encoding="utf-8")
                if cmd_list[0] == "ssh" and "command -v agy" in cmd_list[-1]:
                    with lock:
                        barrier_hits.append(threading.get_ident())
                    time.sleep(0.05)
                with lock:
                    seen_cmds.append(cmd_list)
                return _ok_result(cmd_list)

            stdout = io.StringIO()
            with (
                patch.object(sys, "argv", [str(ROLLOUT_SCRIPT), str(queue), "--workers", "2"]),
                patch.object(rollout_agylb.subprocess, "run", side_effect=fake_run),
                contextlib.redirect_stdout(stdout),
            ):
                rollout_agylb.main()

            out_text = stdout.getvalue()
            # Deterministic host-sorted output
            idx_a = out_text.index("node-a.example: installed and verified")
            idx_b = out_text.index("node-b.example: installed and verified")
            self.assertLess(idx_a, idx_b)
            self.assertIn("All queued hosts complete", out_text)
            self.assertNotIn(SENTINEL_SECRET, out_text)

            # ControlMaster flags present on ssh commands
            ssh_cmds = [c for c in seen_cmds if c[0] == "ssh"]
            self.assertTrue(any("ControlMaster=auto" in c for c in ssh_cmds))

            # ssh -O exit called ONLY for node-b.example (which created a socket), NEVER for node-a.example
            exit_cmds = [c for c in ssh_cmds if "-O" in c and "exit" in c]
            self.assertEqual(len(exit_cmds), 1)
            self.assertIn("node-b.example", exit_cmds[0])

            # All private control directories must be cleaned up
            self.assertTrue(seen_ctl_dirs)
            for ctl_dir in seen_ctl_dirs:
                self.assertFalse(ctl_dir.exists())

    def test_scoped_key_validation_accepts_nested_and_legacy_and_rejects_primary_or_relay_escalation(self):
        # Valid nested settings and legacy payloads pass
        rollout_agylb.validate_pending_payload(
            json.dumps({"source": "#!/usr/bin/env python3", "settings": {"url": "https://lb.example", "key": SENTINEL_SECRET}}).encode("utf-8")
        )
        rollout_agylb.validate_pending_payload(
            json.dumps({"key": SENTINEL_SECRET}).encode("utf-8")
        )

        # Forbidden payloads must be rejected without calling ssh or leaking secret
        bad_payloads = [
            {"name": "primary", "key": SENTINEL_SECRET},
            {"name": "__primary__", "key": SENTINEL_SECRET},
            {"role": "primary", "key": SENTINEL_SECRET},
            {"isPrimary": True, "key": SENTINEL_SECRET},
            {"allowCredentialRelay": True, "key": SENTINEL_SECRET},
            {"settings": {"name": "primary", "url": "https://lb.example", "key": SENTINEL_SECRET}},
            {"settings": {"allowCredentialRelay": True, "url": "https://lb.example", "key": SENTINEL_SECRET}},
            {"settings": {"url": "http://remote.example", "key": SENTINEL_SECRET}},
        ]
        for idx, bad in enumerate(bad_payloads):
            with self.subTest(case=idx), tempfile.TemporaryDirectory(prefix="rollout-badpayload-") as tmp:
                queue = Path(tmp)
                pf = queue / "station-bad.example.pending.json"
                pf.write_bytes(json.dumps(bad).encode("utf-8"))
                calls = []

                def record_call(cmd, _calls=calls, **kw):
                    _calls.append(cmd)

                stdout = io.StringIO()
                with (
                    patch.object(sys, "argv", [str(ROLLOUT_SCRIPT), str(queue)]),
                    patch.object(rollout_agylb.subprocess, "run", side_effect=record_call),
                    contextlib.redirect_stdout(stdout),
                ):
                    rollout_agylb.main()
                self.assertEqual(calls, [])
                self.assertIn("station-bad.example: invalid pending payload", stdout.getvalue())
                self.assertNotIn(SENTINEL_SECRET, stdout.getvalue())
                self.assertTrue(pf.exists())

    def test_json_output_and_status_url_parity_and_redirect_refusal(self):
        seen_headers = []
        mode = {"redirect": False}

        class StatusHandler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                seen_headers.append((self.path, self.headers.get("x-api-key")))
                if mode["redirect"]:
                    self.send_response(302)
                    self.send_header("Location", "/elsewhere")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                raw = json.dumps({
                    "ok": True,
                    "summary": {"total": 2, "active": 1, "idle": 1, "expired": 0},
                    "workstations": [],
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        server = ThreadingHTTPServer(("127.0.0.1", 0), StatusHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{server.server_port}"
        try:
            with tempfile.TemporaryDirectory(prefix="rollout-json-") as tmp:
                queue = Path(tmp)
                (queue / "ws-json.example.pending.json").write_bytes(
                    json.dumps({"url": "https://lb.example", "key": SENTINEL_SECRET}).encode("utf-8")
                )
                stdout = io.StringIO()
                with (
                    patch.dict(os.environ, {"AGENT_LB_API_KEY": "admin-status-key"}),
                    patch.object(
                        sys,
                        "argv",
                        [str(ROLLOUT_SCRIPT), str(queue), "--json", "--status-url", base_url],
                    ),
                    patch.object(rollout_agylb.subprocess, "run", side_effect=lambda cmd, **kw: _ok_result(cmd)),
                    contextlib.redirect_stdout(stdout),
                ):
                    rollout_agylb.main()

                parsed = json.loads(stdout.getvalue())
                self.assertTrue(parsed["ok"])
                self.assertEqual(parsed["remaining"], 0)
                self.assertEqual(parsed["results"][0]["host"], "ws-json.example")
                self.assertEqual(parsed["workstationsStatus"]["summary"]["total"], 2)
                self.assertEqual(seen_headers, [("/api/workstations/status", "admin-status-key")])
                self.assertNotIn(SENTINEL_SECRET, stdout.getvalue())

            # Non-loopback HTTP status-url must be refused
            with self.assertRaises(ValueError):
                rollout_agylb.fetch_workstations_status("http://remote.example", api_key="k")

            # HTTP 302 redirect on status-url must be refused
            mode["redirect"] = True
            with self.assertRaises(ValueError) as ctx:
                rollout_agylb.fetch_workstations_status(base_url, api_key="k")
            self.assertIn("redirect", str(ctx.exception).lower())
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
