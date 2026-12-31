"""Behaviour tests: private fake homes/accounts, never the operator's login."""

import contextlib
import hashlib
import importlib.util
import io
import json
import os
import pty
import select
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import termios
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("agylb.py")
# Each test starts its own server. Avoid the default 0.5 s shutdown poll.
SERVER_POLL_INTERVAL = 0.02
spec = importlib.util.spec_from_file_location("agylb", SCRIPT)
agylb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agylb)


class Pool:
    def __init__(self):
        self.requests = []
        self.spent = set()
        self.status = 200
        pool = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                self.reply()

            def do_POST(self):
                self.reply(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))

            def reply(self, body=None):
                pool.requests.append((self.path, self.headers.get("x-api-key"), body))
                if self.headers.get("x-api-key") != "station-secret":
                    self.send_error(403)
                    return
                if pool.status != 200:
                    self.send_error(pool.status)
                    return
                if body:
                    pool.spent.add(body["accountId"])
                current = self.path.partition("current=")[2]
                names = [name for name in ("account-a", "account-b") if name not in pool.spent]
                name = current if current in names else next(iter(names), None)
                if name is None:
                    self.send_error(404)
                    return
                reply = {"account": {"id": name}, "token": {"token": {"refresh_token": "secret-" + name}}}
                raw = json.dumps(reply).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": SERVER_POLL_INTERVAL},
            daemon=True,
        )
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="agylb-test-")
        self.root = Path(self.temporary.name)
        self.home = self.root / "real-home"
        self.home.mkdir()
        self.work = self.root / "project"
        self.work.mkdir()
        self.pool = Pool()
        self.stub = self.root / "agy"
        self.stub.write_text(f"""#!{sys.executable}
import json, os, signal, sys, time
from pathlib import Path
home = Path.home()
token = home / '.gemini/antigravity-cli/antigravity-oauth-token'
secret = json.loads(token.read_text())['token']['refresh_token']
log = Path(sys.argv[sys.argv.index('--log-file') + 1])
mode = os.environ.get('STUB_MODE', 'ok')
if '--hub' in sys.argv:
    assert os.environ.get('AGY_ENABLE_HUB') == '1'
    assert os.environ.get('ANTIGRAVITY_VSCODE_HOST') == '1'
    if sys.platform.startswith('linux'):
        assert os.environ['DBUS_SESSION_BUS_ADDRESS'] == 'unix:path=' + str(home / '.runtime/no-keyring')
        assert os.environ['XDG_RUNTIME_DIR'] == str(home / '.runtime')
if os.environ.get('TRACE_FILE'):
    with open(os.environ['TRACE_FILE'], 'a') as trace:
        trace.write(json.dumps(sys.argv[1:]) + '\\n')
if mode == 'quota' and secret.endswith('account-a'):
    log.write_text('failed (RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h2m3s.), retrying\\n')
    time.sleep(30)
elif mode == 'large':
    log.write_text('x' * 300000 + '\\nRESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h.\\n')
elif mode == 'rate':
    log.write_text('RESOURCE_EXHAUSTED (code 429): Too many requests\\n')
    sys.exit(7)
elif mode == 'hang':
    Path(os.environ['PID_FILE']).write_text(str(os.getpid()))
    time.sleep(30)
elif mode == 'orphan':
    child = os.fork()
    if child == 0:
        time.sleep(30)
        os._exit(0)
    Path(os.environ['PID_FILE']).write_text(str(child))
    print('ORPHAN_READY', flush=True)
    time.sleep(.2)
elif mode == 'tty':
    if os.environ.get('TERMINAL_TRACE'):
        assert os.ttyname(0) == os.environ['EXPECTED_TERMINAL']
        Path(os.environ['TERMINAL_TRACE']).write_text(json.dumps({{'tty': os.ttyname(0), 'pid': os.getpid(), 'pgrp': os.getpgrp(), 'foreground': os.tcgetpgrp(0)}}))
    print('TTY_READY', flush=True)
    print('ANSWER:' + input(), flush=True)
else:
    history = home / 'history-test'
    if '--continue' in sys.argv:
        assert history.read_text() == 'saved conversation'
    else:
        history.write_text('saved conversation')
    assert 'AGENT_LB_API_KEY' not in os.environ
    assert 'CODEX_LB_API_KEY' not in os.environ
    if mode == 'refresh':
        token.write_text(json.dumps({{'token': {{'refresh_token': 'refreshed-account-a'}}}}))
    print('OK:' + secret.removeprefix('secret-'), flush=True)
""")
        self.stub.chmod(0o700)
        self.env = {**os.environ, "HOME": str(self.home), "AGENT_LB_URL": self.pool.url,
                    "AGENT_LB_API_KEY": "station-secret", "CODEX_LB_API_KEY": "other-secret",
                    "AGYLB_HOME": str(self.root / "state"), "AGYLB_COMMAND": str(self.stub)}

    def tearDown(self):
        self.pool.close()
        self.temporary.cleanup()

    def run_cli(self, *args, mode="ok"):
        return subprocess.run([sys.executable, str(SCRIPT), *args], cwd=self.work,
                              env={**self.env, "STUB_MODE": mode}, stdin=subprocess.DEVNULL,
                              check=False, capture_output=True, text=True, timeout=10)

    def profile(self):
        return next((self.root / "state/workspaces").iterdir())

    def account_home(self, account='account-a'):
        return self.profile() / 'accounts' / hashlib.sha256(account.encode()).hexdigest()[:24] / 'home'

    def test_history_survives_success_and_continue_and_local_login_untouched(self):
        local = self.home / agylb.TOKEN_REL
        local.parent.mkdir(parents=True)
        local.write_text('original login')
        first = self.run_cli()
        self.assertEqual(first.returncode, 0, first.stderr)
        second = self.run_cli('--continue')
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(local.read_text(), 'original login')
        token = self.account_home() / agylb.TOKEN_REL
        self.assertEqual(stat.S_IMODE(token.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.profile().stat().st_mode), 0o700)
        self.assertNotIn('secret-', first.stdout + first.stderr)

    def test_refreshed_token_is_not_overwritten_on_next_run(self):
        self.assertEqual(self.run_cli(mode='refresh').returncode, 0)
        resumed = self.run_cli('--continue')
        self.assertEqual(resumed.returncode, 0, resumed.stderr)
        self.assertIn('refreshed-account-a', resumed.stdout)

    def test_vscode_workspace_uses_private_hub_profile_and_keeps_normal_login(self):
        local = self.home / agylb.TOKEN_REL
        local.parent.mkdir(parents=True)
        local.write_text('original login')
        result = self.run_cli('vscode')
        self.assertEqual(result.returncode, 0, result.stderr)
        profile = next((self.root / 'state/vscode').iterdir())
        workspace = json.loads((profile / 'agylb.code-workspace').read_text())
        self.assertEqual(workspace['folders'], [{'path': str(self.work)}])
        self.assertRegex(workspace['settings']['antigravity.serverUrl'], r'^http://127\.0\.0\.1:\d+$')
        self.assertEqual(stat.S_IMODE((profile / 'agylb.code-workspace').stat().st_mode), 0o600)
        account_home = next((profile / 'accounts').iterdir()) / 'home'
        hub_token = account_home / '.gemini/jetski-standalone-oauth-token'
        self.assertEqual(json.loads(hub_token.read_text())['token']['refresh_token'], 'secret-account-a')
        self.assertEqual(stat.S_IMODE(hub_token.stat().st_mode), 0o600)
        self.assertEqual(local.read_text(), 'original login')
        first_url = workspace['settings']['antigravity.serverUrl']
        hub_token.write_text(json.dumps({'token': {'refresh_token': 'hub-refreshed'}}))
        self.assertEqual(self.run_cli('vscode').returncode, 0)
        self.assertEqual(json.loads((profile / 'agylb.code-workspace').read_text())['settings']['antigravity.serverUrl'], first_url)
        self.assertEqual(json.loads(hub_token.read_text())['token']['refresh_token'], 'hub-refreshed')

    def test_vscode_refuses_occupied_saved_port(self):
        self.assertEqual(self.run_cli('vscode').returncode, 0)
        profile = next((self.root / 'state/vscode').iterdir())
        port = json.loads((profile / 'vscode.json').read_text())['port']
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', port))
            listener.listen()
            result = self.run_cli('vscode')
        self.assertEqual(result.returncode, 1)
        self.assertIn('zajęty', result.stderr)

    def test_vscode_quota_stops_without_replay_and_next_run_changes_account(self):
        trace = self.root / 'trace'
        self.env['TRACE_FILE'] = str(trace)
        result = self.run_cli('vscode', mode='quota')
        self.assertEqual(result.returncode, 75, result.stderr)
        args = json.loads(trace.read_text().splitlines()[0])
        self.assertIn('--hub', args)
        self.assertIn('--app_data_dir=antigravity-cli', args)
        self.assertTrue(any(arg.startswith('--csrf_token=') for arg in args))
        self.assertEqual(len(trace.read_text().splitlines()), 1)
        self.assertNotIn('secret-', result.stdout + result.stderr)
        profile = next((self.root / 'state/vscode').iterdir())
        self.assertTrue(json.loads((profile / 'state.json').read_text())['rotationRequired'])
        next_run = self.run_cli('vscode')
        self.assertEqual(next_run.returncode, 0, next_run.stderr)
        self.assertIn('OK:account-b', next_run.stdout)
        self.assertEqual(len(list((profile / 'accounts').iterdir())), 2)

    def test_vscode_rejects_extra_arguments(self):
        result = self.run_cli('vscode', '--print', 'never replay')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.pool.requests, [])

    def test_vscode_rejects_unverified_macos_keychain_before_accessing_pool(self):
        with patch.object(sys, 'platform', 'darwin'), self.assertRaises(agylb.LauncherError):
            agylb.main(['vscode'])
        self.assertEqual(self.pool.requests, [])

    def test_child_environment_isolates_xdg_and_station_key(self):
        with patch.dict(os.environ, {'AGENT_LB_API_KEY': 'private', 'agent_lb_api_key': 'private2', 'AGYLB_SKIP_PERMISSIONS': '1', 'XDG_CONFIG_HOME': '/original', 'USERPROFILE': '/original'}, clear=False):
            os.environ.pop('SSH_CONNECTION', None)
            env = agylb.child_environment(Path('/private/profile'))
        self.assertEqual(env['HOME'], '/private/profile')
        self.assertEqual(env['USERPROFILE'], '/private/profile')
        self.assertEqual(env['GEMINI_HOME'], '/private/profile/.gemini')
        self.assertEqual(env['XDG_CONFIG_HOME'], '/private/profile/.config')
        self.assertNotIn('SSH_CONNECTION', env)
        self.assertEqual(env['AGY_ACP_FORCE_FILE_STORAGE'], '1')
        self.assertEqual(env['AGY_CLI_FORCE_FILE_TOKEN_STORAGE'], '1')
        self.assertEqual(env['AGY_CLI_DISABLE_AUTO_UPDATE'], 'true')
        self.assertNotIn('AGENT_LB_API_KEY', env)
        self.assertNotIn('agent_lb_api_key', env)
        self.assertNotIn('AGYLB_SKIP_PERMISSIONS', env)

        with patch.dict(os.environ, {'SSH_CONNECTION': '10.0.0.2 54321 10.0.0.1 22'}, clear=False):
            ssh_env = agylb.child_environment(Path('/private/profile'))
        self.assertEqual(ssh_env['SSH_CONNECTION'], '10.0.0.2 54321 10.0.0.1 22')

    def test_yolo_mode_passes_skip_permissions_for_sessions_only(self):
        trace = self.root / 'trace-yolo'
        self.env['TRACE_FILE'] = str(trace)
        self.assertEqual(self.run_cli().returncode, 0)
        normal_args = json.loads(trace.read_text().splitlines()[-1])
        self.assertNotIn('--dangerously-skip-permissions', normal_args)

        yolo_env = {**self.env, 'AGYLB_SKIP_PERMISSIONS': '1', 'STUB_MODE': 'ok'}
        res_session = subprocess.run([sys.executable, str(SCRIPT), '--model', 'gemini-3.8-flash-low'], cwd=self.work,
                                     env=yolo_env, stdin=subprocess.DEVNULL, check=False, capture_output=True, text=True, timeout=10)
        self.assertEqual(res_session.returncode, 0, res_session.stderr)
        session_args = json.loads(trace.read_text().splitlines()[-1])
        self.assertIn('--dangerously-skip-permissions', session_args)
        self.assertIn('--model', session_args)

        res_models = subprocess.run([sys.executable, str(SCRIPT), 'models'], cwd=self.work,
                                    env=yolo_env, stdin=subprocess.DEVNULL, check=False, capture_output=True, text=True, timeout=10)
        self.assertEqual(res_models.returncode, 0, res_models.stderr)
        models_args = json.loads(trace.read_text().splitlines()[-1])
        self.assertNotIn('--dangerously-skip-permissions', models_args)
        self.assertIn('models', models_args)

        res_doctor = subprocess.run([sys.executable, str(SCRIPT), 'doctor'], cwd=self.work,
                                    env=yolo_env, stdin=subprocess.DEVNULL, check=False, capture_output=True, text=True, timeout=10)
        self.assertEqual(res_doctor.returncode, 0, res_doctor.stderr)
        self.assertIn('dostępna', res_doctor.stdout)

    def test_yolo_mode_preserved_after_quota_rotation(self):
        trace = self.root / 'trace-yolo-rot'
        self.env['TRACE_FILE'] = str(trace)
        self.env['AGYLB_SKIP_PERMISSIONS'] = '1'
        code, output = self.run_controlling_terminal('quota', b'[t/N]', b't\n')
        self.assertEqual(code, 0, output)
        self.assertIn('OK:account-b', output)
        calls = [json.loads(line) for line in trace.read_text().splitlines()]
        self.assertEqual(len(calls), 2)
        self.assertIn('--dangerously-skip-permissions', calls[0])
        self.assertIn('--dangerously-skip-permissions', calls[1])

    def test_quota_reports_reset_and_never_replays_prompt(self):
        self.assertEqual(self.run_cli().returncode, 0)
        started = time.monotonic()
        result = self.run_cli('--print', 'DO NOT REPLAY', mode='quota')
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertLess(time.monotonic() - started, 5)
        reports = [body for path, key, body in self.pool.requests if path == '/agy/quota']
        self.assertEqual(reports, [{'accountId': 'account-a', 'resetSeconds': 3723.0, 'message': 'AGY quota exhausted'}])
        self.assertNotIn('OK:account-b', result.stdout)
        self.assertEqual((self.account_home() / 'history-test').read_text(), 'saved conversation')
        resumed = self.run_cli('--continue')
        self.assertEqual(resumed.returncode, 1)
        self.assertIn('Konto się zmieniło', resumed.stderr)
        fresh = self.run_cli()
        self.assertEqual(fresh.returncode, 0, fresh.stderr)
        self.assertIn('OK:account-b', fresh.stdout)
        self.assertEqual((self.account_home() / 'history-test').read_text(), 'saved conversation')
        self.assertNotEqual(self.account_home(), self.account_home('account-b'))

    def test_fresh_launch_syncs_to_active_pool_account_without_sticky_current(self):
        # Start on account-a, exhaust it, move to account-b, then simulate account-a becoming active again on server.
        self.assertEqual(self.run_cli().returncode, 0)
        self.assertEqual(self.run_cli(mode='quota').returncode, 75)
        on_b = self.run_cli()
        self.assertEqual(on_b.returncode, 0, on_b.stderr)
        self.assertIn('OK:account-b', on_b.stdout)
        self.assertIn('przełączono na aktywne konto z puli AgentLB (account-b)', on_b.stderr)

        # Server resets account-a back to active priority; a fresh agylb launch must NOT pin ?current=account-b.
        self.pool.spent.clear()
        self.pool.requests.clear()
        synced = self.run_cli()
        self.assertEqual(synced.returncode, 0, synced.stderr)
        self.assertIn('OK:account-a', synced.stdout)
        self.assertIn('przełączono na aktywne konto z puli AgentLB (account-a)', synced.stderr)
        self.assertEqual(self.pool.requests[0][0], '/agy/credential')

        # By contrast, --continue keeps ?current=account-a so resume verifies conversation ownership.
        self.pool.requests.clear()
        resumed = self.run_cli('--continue')
        self.assertEqual(resumed.returncode, 0, resumed.stderr)
        self.assertEqual(self.pool.requests[0][0], '/agy/credential?current=account-a')

    def test_models_does_not_allow_resume_on_another_account(self):
        self.assertEqual(self.run_cli().returncode, 0)
        self.assertEqual(self.run_cli(mode='quota').returncode, 75)
        self.assertEqual(self.run_cli('models').returncode, 0)
        resumed = self.run_cli('--continue')
        self.assertEqual(resumed.returncode, 1)
        self.assertIn('Konto się zmieniło', resumed.stderr)
        self.assertEqual((self.account_home() / 'history-test').read_text(), 'saved conversation')

    def test_quota_at_end_of_large_log_is_detected_after_fast_exit(self):
        result = self.run_cli(mode='large')
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertIn('account-a', self.pool.spent)

    def test_plain_rate_limit_does_not_rotate(self):
        result = self.run_cli(mode='rate')
        self.assertEqual(result.returncode, 7)
        self.assertFalse(any(body for path, key, body in self.pool.requests))

    def test_denied_station_fails_closed_and_does_not_launch_agy(self):
        self.pool.status = 403
        result = self.run_cli()
        self.assertEqual(result.returncode, 1)
        self.assertIn('nie ma zgody', result.stderr)
        self.assertFalse((self.profile() / 'home').exists())

    def test_doctor_does_not_install_token(self):
        result = self.run_cli('doctor')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('dostępna', result.stdout)
        self.assertFalse((self.profile() / 'home').exists())

    def test_doctor_finds_local_agy_even_when_user_bin_is_not_on_path(self):
        backend = self.home / '.local/bin/agy'
        backend.parent.mkdir(parents=True)
        backend.write_text(self.stub.read_text())
        backend.chmod(0o700)
        env = {**self.env, 'PATH': '/usr/bin:/bin'}
        env.pop('AGYLB_COMMAND')
        result = subprocess.run([sys.executable, str(SCRIPT), 'doctor'], cwd=self.work,
                                env=env, check=False, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(str(backend), result.stdout)

    def test_other_workspace_has_independent_profile(self):
        self.assertEqual(self.run_cli().returncode, 0)
        self.work = self.root / 'other-project'
        self.work.mkdir()
        self.assertEqual(self.run_cli().returncode, 0)
        self.assertEqual(len(list((self.root / 'state/workspaces').iterdir())), 2)

    def test_signal_stops_child_and_releases_lock(self):
        pid_file = self.root / 'child.pid'
        proc = subprocess.Popen([sys.executable, str(SCRIPT)], cwd=self.work,
                                env={**self.env, 'STUB_MODE': 'hang', 'PID_FILE': str(pid_file)},
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            deadline = time.monotonic() + 5
            while (not pid_file.exists() or not pid_file.read_text().strip()) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(pid_file.exists())
            duplicate = self.run_cli()
            self.assertEqual(duplicate.returncode, 1)
            self.assertIn('już działa', duplicate.stderr)
            child_pid = int(pid_file.read_text().strip())
            proc.send_signal(signal.SIGTERM)
            proc.communicate(timeout=5)
            self.assertEqual(proc.returncode, 143)
            with self.assertRaises(ProcessLookupError):
                os.kill(child_pid, 0)
            self.assertEqual(self.run_cli().returncode, 0)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()

    def test_killed_launcher_keeps_profile_locked_while_child_lives(self):
        pid_file = self.root / 'child.pid'
        proc = subprocess.Popen([sys.executable, str(SCRIPT)], cwd=self.work,
                                env={**self.env, 'STUB_MODE': 'hang', 'PID_FILE': str(pid_file)},
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        child_pid = None
        try:
            deadline = time.monotonic() + 5
            while (not pid_file.exists() or not pid_file.read_text().strip()) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(pid_file.exists())
            child_pid = int(pid_file.read_text().strip())
            proc.kill()
            proc.wait(timeout=5)
            duplicate = self.run_cli()
            self.assertEqual(duplicate.returncode, 1)
            self.assertIn('już działa', duplicate.stderr)
        finally:
            if child_pid:
                os.killpg(child_pid, signal.SIGTERM)
            if proc.poll() is None:
                proc.kill()
            proc.communicate(timeout=5)

    def test_bare_resume_and_resume_subcommand_continue_conversation_on_pinned_account(self):
        first = self.run_cli()
        self.assertEqual(first.returncode, 0, first.stderr)
        resumed_flag = self.run_cli('--resume')
        self.assertEqual(resumed_flag.returncode, 0, resumed_flag.stderr)
        resumed_short = self.run_cli('-r')
        self.assertEqual(resumed_short.returncode, 0, resumed_short.stderr)
        resumed_sub = self.run_cli('resume')
        self.assertEqual(resumed_sub.returncode, 0, resumed_sub.stderr)
        # Exhaust quota so pool rotates, and verify --resume refuses silently switching
        self.assertEqual(self.run_cli(mode='quota').returncode, 75)
        blocked = self.run_cli('--resume')
        self.assertEqual(blocked.returncode, 1)
        self.assertIn('Konto się zmieniło', blocked.stderr)

    def test_suspended_ctrl_z_session_is_detected_and_recoverable_interactively(self):
        # Seed a saved conversation first so --resume -> --continue verifies history continuity
        self.assertEqual(self.run_cli().returncode, 0)
        pid_file = self.root / 'stopped-child.pid'
        proc = subprocess.Popen(
            [sys.executable, str(SCRIPT)],
            cwd=self.work,
            env={**self.env, 'STUB_MODE': 'hang', 'PID_FILE': str(pid_file)},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            deadline = time.monotonic() + 5
            while (not pid_file.exists() or not pid_file.read_text().strip()) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(pid_file.exists())
            child_pid = int(pid_file.read_text().strip())

            # Simulate Ctrl+Z suspending both launcher and child in state T
            os.kill(proc.pid, signal.SIGSTOP)
            os.kill(child_pid, signal.SIGSTOP)
            time.sleep(0.1)

            # 1) Non-TTY duplicate reports Stopped (Ctrl+Z) + fg guidance
            dup = self.run_cli('--resume')
            self.assertEqual(dup.returncode, 1)
            self.assertIn('już działa', dup.stderr)
            self.assertIn('wstrzymana', dup.stderr)
            self.assertIn('fg', dup.stderr)

            # 2) Interactive TTY duplicate offers to terminate the stopped session and resume cleanly
            master, slave = pty.openpty()
            recovered = subprocess.Popen(
                [sys.executable, str(SCRIPT), '--resume'],
                cwd=self.work,
                env=self.env,
                stdin=slave,
                stdout=slave,
                stderr=slave,
            )
            os.close(slave)
            output = b''
            answered = False
            try:
                rec_deadline = time.monotonic() + 8
                while time.monotonic() < rec_deadline:
                    if select.select([master], [], [], 0.1)[0]:
                        try:
                            chunk = os.read(master, 65536)
                        except OSError:
                            break
                        if not chunk:
                            break
                        output += chunk
                        if not answered and b'[t/N]' in output:
                            os.write(master, b't\n')
                            answered = True
                    if recovered.poll() is not None:
                        break
                recovered.wait(timeout=5)
            finally:
                os.close(master)

            text = output.decode('utf-8', errors='replace')
            self.assertTrue(answered, text)
            self.assertIn('wstrzymana', text)
            self.assertEqual(recovered.returncode, 0, text)
            proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                with contextlib.suppress(OSError):
                    os.kill(proc.pid, signal.SIGKILL)
            proc.communicate(timeout=5)

    def run_terminal(self, mode, until, answer):
        master, slave = pty.openpty()
        original = termios.tcgetattr(slave)
        proc = subprocess.Popen([sys.executable, str(SCRIPT)], cwd=self.work,
                                env={**self.env, 'STUB_MODE': mode}, stdin=slave, stdout=slave, stderr=slave)
        output = b''
        sent = False
        try:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if select.select([master], [], [], 0.1)[0]:
                    output += os.read(master, 65536)
                if until in output and not sent:
                    os.write(master, answer)
                    sent = True
                if proc.poll() is not None:
                    while select.select([master], [], [], 0)[0]:
                        output += os.read(master, 65536)
                    break
            self.assertIsNotNone(proc.poll(), output.decode(errors='replace'))
            self.assertTrue(sent, output.decode(errors='replace'))
            self.assertEqual(termios.tcgetattr(slave), original)
            return proc.returncode, output.decode(errors='replace')
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)
            os.close(master)
            os.close(slave)

    def test_interactive_terminal_relays_input_and_restores_settings(self):
        code, output = self.run_terminal('tty', b'TTY_READY', b'hello\n')
        self.assertEqual(code, 0, output)
        self.assertIn('ANSWER:hello', output)

    def run_controlling_terminal(self, mode, until, answer):
        trace = self.root / 'terminal-trace.json'
        pid, master = pty.fork()
        if pid == 0:
            # Interactive terminals start with default SIGINT; test runners (e.g.
            # non-interactive CI / node --test) may inherit SIG_IGN across exec.
            signal.signal(signal.SIGINT, signal.SIG_DFL)
            os.chdir(self.work)
            os.execve(sys.executable, [sys.executable, str(SCRIPT)],
                      {**self.env, 'STUB_MODE': mode, 'TERMINAL_TRACE': str(trace), 'EXPECTED_TERMINAL': os.ttyname(0)})
        output = b''
        status = None
        sent = False
        try:
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                if select.select([master], [], [], .1)[0]:
                    try:
                        output += os.read(master, 65536)
                    except OSError:
                        pass
                if until in output and not sent:
                    if trace.exists():
                        observed = json.loads(trace.read_text())
                        self.assertEqual(observed['foreground'], observed['pgrp'])
                        self.assertEqual(os.tcgetpgrp(master), observed['pid'])
                    if answer == b'\x03':
                        # Let stub enter input() after flushing TTY_READY so SIGINT
                        # does not race CPython readline setup.
                        time.sleep(0.05)
                    os.write(master, answer)
                    sent = True
                waited, current = os.waitpid(pid, os.WNOHANG)
                if waited:
                    status = current
                    break
            self.assertIsNotNone(status, output.decode(errors='replace'))
            self.assertTrue(sent, output.decode(errors='replace'))
            return os.waitstatus_to_exitcode(status), output.decode(errors='replace')
        finally:
            if status is None:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(pid, signal.SIGTERM)
                os.waitpid(pid, 0)
            os.close(master)

    def test_controlling_terminal_exposes_agy_as_foreground_process(self):
        code, output = self.run_controlling_terminal('tty', b'TTY_READY', b'hello\n')
        self.assertEqual(code, 0, output)
        self.assertIn('ANSWER:hello', output)

    def test_controlling_terminal_ctrl_c_exits_without_quota_rotation(self):
        code, output = self.run_controlling_terminal('tty', b'TTY_READY', b'\x03')
        self.assertEqual(code, 130, output)
        self.assertFalse(self.pool.spent)

    def test_controlling_terminal_quota_restores_prompt_and_rotates_only_after_consent(self):
        code, output = self.run_controlling_terminal('quota', b'[t/N]', b't\n')
        self.assertEqual(code, 0, output)
        self.assertIn('OK:account-b', output)

    def test_controlling_terminal_cleans_children_that_outlive_agy(self):
        pid_file = self.root / 'orphan.pid'
        self.env['PID_FILE'] = str(pid_file)
        try:
            code, output = self.run_controlling_terminal('orphan', b'ORPHAN_READY', b'')
            self.assertEqual(code, 0, output)
            # A surviving child keeps the inherited profile lock and fails this run.
            deadline = time.monotonic() + 3
            while True:
                result = self.run_cli()
                if result.returncode == 0 or time.monotonic() >= deadline:
                    break
                time.sleep(.05)
            self.assertEqual(result.returncode, 0, result.stderr)
        finally:
            if pid_file.exists():
                with contextlib.suppress(ProcessLookupError):
                    os.kill(int(pid_file.read_text()), signal.SIGKILL)

    def test_interactive_rotation_asks_then_starts_a_fresh_conversation(self):
        code, output = self.run_terminal('quota', b'[t/N]', b't\n')
        self.assertEqual(code, 0, output)
        self.assertIn('OK:account-b', output)
        self.assertIn('account-a', self.pool.spent)

    def test_interactive_default_declines_rotation(self):
        code, output = self.run_terminal('quota', b'[t/N]', b'\n')
        self.assertEqual(code, 75, output)
        self.assertNotIn('OK:account-b', output)


class SmallTests(unittest.TestCase):
    def test_reset_parsing(self):
        self.assertEqual(agylb.reset_seconds('Resets in 2d1h3m4s'), 176584)
        self.assertIsNone(agylb.reset_seconds('Too many requests'))

    def test_config_rejects_cleartext_remote_url(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'AGENT_LB_URL': 'http://example.com', 'AGENT_LB_API_KEY': 'fake'}), self.assertRaises(agylb.LauncherError):
            agylb.configuration(Path(directory))

    def test_config_fails_closed_when_url_missing(self):
        clean_env = {k: v for k, v in os.environ.items() if k != 'AGENT_LB_URL'}
        clean_env['AGENT_LB_API_KEY'] = 'fake'
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, clean_env, clear=True):
            with self.assertRaises(agylb.LauncherError) as ctx:
                agylb.configuration(Path(directory))
            self.assertIn('AGENT_LB_URL', str(ctx.exception))

    def test_help_requires_no_account(self):
        result = subprocess.run([sys.executable, str(SCRIPT), '--help'], check=False, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0)
        self.assertIn('agylb --continue', result.stdout)

    def test_dedicated_station_configuration_wins_over_shell_api_key(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            config = home / '.config/agylb/config.json'
            config.parent.mkdir(parents=True)
            config.write_text(json.dumps({'url': 'https://station.invalid', 'key': 'dedicated'}))
            with patch.dict(os.environ, {'AGENT_LB_URL': 'https://generic.invalid', 'AGENT_LB_API_KEY': 'generic'}):
                self.assertEqual(agylb.configuration(home), ('https://station.invalid', 'dedicated'))

    def test_installer_is_atomic_private_and_keeps_existing_version(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            bashrc = home / '.bashrc'
            bashrc.write_text('# existing bashrc\n')
            profile = home / '.profile'
            profile.write_text('PATH="$HOME/.local/bin:$PATH"\n')
            payload = {'source': SCRIPT.read_text(), 'settings': {'url': 'https://station.invalid', 'key': 'test-station-secret'}}
            command = [sys.executable, '-B', str(SCRIPT.with_name('install_agylb.py'))]
            first = subprocess.run(command, check=False, input=json.dumps(payload), capture_output=True, text=True, env={**os.environ, 'HOME': str(home)})
            self.assertEqual(first.returncode, 0, first.stderr)
            executable = home / '.local/bin/agylb'
            yolo_shim = home / '.local/bin/agylb-yolo'
            config = home / '.config/agylb/config.json'
            self.assertEqual(executable.read_text(), SCRIPT.read_text())
            self.assertEqual(stat.S_IMODE(executable.stat().st_mode), 0o700)
            self.assertTrue(yolo_shim.is_file())
            self.assertEqual(stat.S_IMODE(yolo_shim.stat().st_mode), 0o700)
            self.assertIn('AGYLB_SKIP_PERMISSIONS=1', yolo_shim.read_text())
            self.assertEqual(stat.S_IMODE(config.stat().st_mode), 0o600)
            self.assertNotIn('test-station-secret', first.stdout + first.stderr)
            self.assertEqual(bashrc.read_text().count('# agylb-path'), 1)
            self.assertNotIn('# agylb-path', profile.read_text())
            payload['source'] += '\n# next revision\n'
            second = subprocess.run(command, check=False, input=json.dumps(payload), capture_output=True, text=True, env={**os.environ, 'HOME': str(home)})
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(next(executable.parent.glob('agylb.bak-*')).read_text(), SCRIPT.read_text())
            self.assertEqual(bashrc.read_text().count('# agylb-path'), 1)

    def test_skip_permissions_detection_and_windows_shims(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertFalse(agylb.skip_permissions_enabled('/home/u/.local/bin/agylb'))
            self.assertTrue(agylb.skip_permissions_enabled('/home/u/.local/bin/agylb-yolo'))
            self.assertTrue(agylb.skip_permissions_enabled('agylb-yolo.cmd'))
        self.assertEqual(agylb.apply_permission_flags([], True, False), ['--dangerously-skip-permissions'])
        self.assertEqual(agylb.apply_permission_flags(['--dangerously-skip-permissions'], True, False), ['--dangerously-skip-permissions'])
        self.assertEqual(agylb.apply_permission_flags(['models'], True, False), ['models'])
        self.assertEqual(agylb.apply_permission_flags([], True, True), [])

        spec_inst = importlib.util.spec_from_file_location('install_agylb', SCRIPT.with_name('install_agylb.py'))
        inst = importlib.util.module_from_spec(spec_inst)
        spec_inst.loader.exec_module(inst)
        agylb_cmd, yolo_cmd = inst.windows_shims('C:\\Python312\\python.exe', encoding='cp852')
        self.assertIn(b'"C:\\Python312\\python.exe" "%~dp0agylb.py" %*', agylb_cmd)
        self.assertIn(b'set "AGYLB_SKIP_PERMISSIONS=1"', yolo_cmd)
        self.assertIn(b'"C:\\Python312\\python.exe" "%~dp0agylb.py" %*', yolo_cmd)
        self.assertNotIn(b'call "%~dp0agylb.cmd"', yolo_cmd)

    def test_seed_profile_copies_herdr_hooks_when_symlink_unavailable(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            real_home = root / 'real-home'
            profile_home = root / 'profile-home'
            user_hooks = real_home / '.gemini/config/hooks.json'
            user_hooks.parent.mkdir(parents=True)
            user_hooks.write_text('{"hooks": ["v1"]}', encoding='utf-8')
            account = {'token': {'token': {'refresh_token': 'fake'}}}
            with patch.object(Path, 'symlink_to', side_effect=OSError('no symlink privilege')):
                agylb.seed_profile(profile_home, account, real_home=real_home)
                profile_hooks = profile_home / '.gemini/config/hooks.json'
                self.assertEqual(profile_hooks.read_text(encoding='utf-8'), '{"hooks": ["v1"]}')
                self.assertEqual(stat.S_IMODE(profile_hooks.stat().st_mode), 0o600)
                user_hooks.write_text('{"hooks": ["v2"]}', encoding='utf-8')
                agylb.seed_profile(profile_home, account, real_home=real_home)
                self.assertEqual(profile_hooks.read_text(encoding='utf-8'), '{"hooks": ["v2"]}')


class Phase10AgylbTests(unittest.TestCase):
    def _start_http11_server(self, handler_cls):
        class CountingHTTPServer(ThreadingHTTPServer):
            def __init__(self, addr, handler):
                self.accepted_connections = 0
                super().__init__(addr, handler)

            def get_request(self):
                conn, addr = super().get_request()
                self.accepted_connections += 1
                return conn, addr

        server = CountingHTTPServer(("127.0.0.1", 0), handler_cls)
        thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": SERVER_POLL_INTERVAL},
            daemon=True,
        )
        thread.start()
        return server, thread, f"http://127.0.0.1:{server.server_port}"

    def _stop_server(self, server, thread):
        server.shutdown()
        server.server_close()
        thread.join()

    def test_pool_client_reuses_http11_keepalive_connection(self):
        seen_paths = []

        class KeepAliveHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                seen_paths.append(self.path)
                payload = json.dumps({"ok": True, "path": self.path}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        server, thread, url = self._start_http11_server(KeepAliveHandler)
        try:
            with agylb.PoolClient(url, "station-keepalive-key") as client:
                r1 = client.request_json("/agy/quota-status")
                r2 = client.request_json("/agy/quota-status?n=2")
                r3 = client.request_json("/agy/quota-status?n=3")
            self.assertEqual(r1["path"], "/agy/quota-status")
            self.assertEqual(r2["path"], "/agy/quota-status?n=2")
            self.assertEqual(r3["path"], "/agy/quota-status?n=3")
            self.assertEqual(len(seen_paths), 3)
            self.assertEqual(server.accepted_connections, 1)
        finally:
            self._stop_server(server, thread)

    def test_pool_client_sends_agentlb_metadata_headers(self):
        seen_headers = []

        class MetaHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                seen_headers.append({
                    "host": self.headers.get("X-AgentLB-Host"),
                    "process": self.headers.get("X-AgentLB-Process"),
                    "pid": self.headers.get("X-AgentLB-Pid"),
                })
                payload = json.dumps({"ok": True}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        server, thread, url = self._start_http11_server(MetaHandler)
        try:
            with (
                patch.object(agylb.socket, "gethostname", return_value="workstation-01.lan"),
                agylb.PoolClient(url, "station-meta-key") as client,
            ):
                client.request_json("/agy/credential")
            self.assertEqual(len(seen_headers), 1)
            self.assertEqual(seen_headers[0]["host"], "workstation-01.lan")
            self.assertEqual(seen_headers[0]["process"], "agylb")
            self.assertEqual(seen_headers[0]["pid"], str(os.getpid()))
        finally:
            self._stop_server(server, thread)

    def test_pool_client_handles_http10_will_close_cleanly(self):
        class Http10Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"

            def log_message(self, *args):
                pass

            def do_GET(self):
                payload = json.dumps({"ok": True, "seq": self.path}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        server, thread, url = self._start_http11_server(Http10Handler)
        try:
            with agylb.PoolClient(url, "station-http10-key") as client:
                self.assertEqual(client.request_json("/one")["seq"], "/one")
                self.assertEqual(client.request_json("/two")["seq"], "/two")
            self.assertEqual(server.accepted_connections, 2)
        finally:
            self._stop_server(server, thread)

    def test_pool_client_refuses_3xx_redirect_without_leaking_key(self):
        seen_paths = []
        secret_key = "station-never-leak-redirect-key"

        class RedirectHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                seen_paths.append(self.path)
                self.send_response(302)
                self.send_header("Location", "/leaked-target")
                self.send_header("Content-Length", "0")
                self.end_headers()

        server, thread, url = self._start_http11_server(RedirectHandler)
        try:
            with agylb.PoolClient(url, secret_key) as client, self.assertRaises(agylb.PoolHttpError) as ctx:
                client.request_json("/agy/credential")
            self.assertEqual(ctx.exception.status, 302)
            self.assertNotIn(secret_key, str(ctx.exception))
            self.assertEqual(seen_paths, ["/agy/credential"])
        finally:
            self._stop_server(server, thread)

    def test_pool_client_rejects_oversized_response(self):
        class OversizedHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                body = b"{" + (b" " * agylb.MAX_RESPONSE_BYTES) + b"}"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server, thread, url = self._start_http11_server(OversizedHandler)
        try:
            with agylb.PoolClient(url, "station-size-key") as client, self.assertRaises(agylb.LauncherError) as ctx:
                client.request_json("/agy/quota-status")
            self.assertIn("zbyt duża", str(ctx.exception))
        finally:
            self._stop_server(server, thread)

    def test_pool_client_reconnects_once_on_stale_keepalive_socket(self):
        calls = []

        class StaleSocketHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                calls.append(self.path)
                payload = json.dumps({"ok": True, "call": len(calls)}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                self.wfile.flush()
                if len(calls) == 1:
                    # Force socket drop after replying keep-alive so next reused request hits stale socket.
                    self.close_connection = True

        server, thread, url = self._start_http11_server(StaleSocketHandler)
        try:
            with agylb.PoolClient(url, "station-stale-key") as client:
                first = client.request_json("/first")
                time.sleep(0.05)
                second = client.request_json("/second")
            self.assertEqual(first["call"], 1)
            self.assertEqual(second["call"], 2)
            self.assertEqual(server.accepted_connections, 2)
        finally:
            self._stop_server(server, thread)

    def test_open_fd_log_watcher_incremental_and_closes_on_exit(self):
        with tempfile.TemporaryDirectory(prefix="agylb-watch-") as tmp:
            log_path = Path(tmp) / "run.log"
            with agylb.LogWatcher(log_path) as watcher:
                # Tolerates missing file before creation
                self.assertIsNone(watcher.check())
                self.assertIsNone(watcher._stream)

                log_path.write_text("info: session started\n", encoding="utf-8")
                self.assertIsNone(watcher.check())
                opened_stream = watcher._stream
                self.assertIsNotNone(opened_stream)
                self.assertFalse(opened_stream.closed)

                with log_path.open("a", encoding="utf-8") as writer:
                    writer.write("Tool call to quota_info: RESOURCE_EXHAUSTED (code 429): quota\n")
                self.assertIsNone(watcher.check())
                self.assertIs(watcher._stream, opened_stream)

                with log_path.open("a", encoding="utf-8") as writer:
                    writer.write("error: RESOURCE_EXHAUSTED (code 429): Daily quota reached. Resets in 15m.\n")
                found = watcher.check()
                self.assertIsNotNone(found)
                self.assertIn("Daily quota reached", found)
                self.assertIs(watcher._stream, opened_stream)

            self.assertIsNone(watcher._stream)
            self.assertTrue(opened_stream.closed)

    def test_doctor_json_pure_stdout_no_secret_and_graceful_404_quota_status(self):
        secret_key = "station-doctor-json-secret"
        refresh_secret = "google-refresh-doctor-secret"
        seen = []

        class DoctorHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                seen.append(self.path)
                if self.path.startswith("/agy/credential"):
                    payload = json.dumps({
                        "account": {"id": "acct-doc-1"},
                        "token": {"token": {"refresh_token": refresh_secret}},
                    }).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                payload = json.dumps({"ok": False, "error": "not found"}).encode("utf-8")
                self.send_response(404)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        server, thread, url = self._start_http11_server(DoctorHandler)
        try:
            with tempfile.TemporaryDirectory(prefix="agylb-doctor-") as tmp:
                root = Path(tmp)
                home = root / "home"
                work = root / "work"
                home.mkdir()
                work.mkdir()
                cfg = home / ".config/agylb/config.json"
                cfg.parent.mkdir(parents=True)
                cfg.write_text(json.dumps({"url": url, "key": secret_key}), encoding="utf-8")
                cfg.chmod(0o600)
                fake_agy = home / ".local/bin/agy"
                fake_agy.parent.mkdir(parents=True)
                fake_agy.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                fake_agy.chmod(0o700)

                env = {
                    **os.environ,
                    "HOME": str(home),
                    "AGYLB_HOME": str(root / "state"),
                    "AGYLB_COMMAND": str(fake_agy),
                }
                env.pop("AGENT_LB_URL", None)
                env.pop("AGENT_LB_API_KEY", None)

                res = subprocess.run(
                    [sys.executable, str(SCRIPT), "doctor", "--json"],
                    cwd=work,
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=10,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertNotIn(secret_key, res.stdout + res.stderr)
                self.assertNotIn(refresh_secret, res.stdout + res.stderr)
                report = json.loads(res.stdout)
                self.assertTrue(report["ok"])
                self.assertEqual(report["version"], agylb.VERSION)
                self.assertEqual(report["agy"], str(fake_agy))
                self.assertTrue(report["checks"]["python"]["ok"])
                self.assertTrue(report["checks"]["agyBinary"]["ok"])
                self.assertTrue(report["checks"]["config"]["ok"])
                self.assertTrue(report["checks"]["config"]["permissionsOk"])
                self.assertTrue(report["checks"]["profileDir"]["ok"])
                self.assertTrue(report["checks"]["poolAccess"]["ok"])
                self.assertIsInstance(report["pool"]["latencyMs"], (int, float))
                self.assertFalse(report["checks"]["quotaStatus"]["available"])
                self.assertEqual(report["checks"]["quotaStatus"]["status"], "unavailable")
                # Must reuse single keep-alive HTTP/1.1 connection for credential + quota-status
                self.assertEqual(server.accepted_connections, 1)
                # Must never seed token files into workspace profile
                profile = next((root / "state/workspaces").iterdir())
                self.assertFalse((profile / "home").exists())
                self.assertFalse((profile / "accounts").exists())
        finally:
            self._stop_server(server, thread)

    def test_quota_subcommand_human_and_json_and_yolo_exclusion(self):
        seen = []
        quota_payload = {
            "ok": True,
            "pinned": "acct-1",
            "summary": {"total": 2, "available": 2, "verified": 1, "unverified": 1, "limited": 0, "unavailable": 0},
            "accounts": [
                {
                    "id": "acct-1",
                    "label": "alpha@example.test",
                    "status": "verified",
                    "labelPl": "Ostatnio działało",
                    "subscriptionTier": "pro",
                    "pinned": True,
                    "sections": [
                        {"prefix": "gemini-3.8-flash", "label": "Gemini 3.8 Flash", "remainingPercent": 88},
                        {"prefix": "gemini-4-argon", "label": "Gemini 4 Argon", "remainingPercent": 72},
                        {"prefix": "gemini-4-carbon", "label": "Gemini 4 Carbon", "remainingPercent": 64},
                        {"prefix": "claude-sonnet", "label": "Claude Sonnet", "remainingPercent": 50, "quotaOnly": True},
                        {"prefix": "claude-opus", "label": "Claude Opus", "remainingPercent": 40, "quotaOnly": True},
                    ],
                    "quotaGroups": [
                        {"label": "Gemini", "remainingPercent": 80},
                        {"label": "Claude i GPT", "remainingPercent": 45},
                    ],
                },
                {
                    "id": "acct-2",
                    "label": "beta@example.test",
                    "status": "unknown",
                    "labelPl": "Niezweryfikowane",
                    "sections": [
                        {"prefix": "gemini-3.8-flash", "label": "Gemini 3.8 Flash", "remainingPercent": 100, "stale": True},
                    ],
                },
            ],
        }

        class QuotaHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_GET(self):
                seen.append(self.path)
                if self.path == "/agy/quota-status":
                    raw = json.dumps(quota_payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_error(404)

        server, thread, url = self._start_http11_server(QuotaHandler)
        try:
            with tempfile.TemporaryDirectory(prefix="agylb-quota-") as tmp:
                root = Path(tmp)
                home = root / "home"
                work = root / "work"
                home.mkdir()
                work.mkdir()
                env = {
                    **os.environ,
                    "HOME": str(home),
                    "AGENT_LB_URL": url,
                    "AGENT_LB_API_KEY": "station-quota-key",
                    "AGYLB_HOME": str(root / "state"),
                    "AGYLB_SKIP_PERMISSIONS": "1",
                }
                res_human = subprocess.run(
                    [sys.executable, str(SCRIPT), "quota"],
                    cwd=work,
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=10,
                )
                self.assertEqual(res_human.returncode, 0, res_human.stderr)
                for expected in (
                    "Gemini 3.8 Flash",
                    "Gemini 4 Argon",
                    "Gemini 4 Carbon",
                    "Claude Sonnet",
                    "Claude Opus",
                    "Ostatnio działało",
                    "Niezweryfikowane",
                    "nieświeże",
                    "przypięte",
                ):
                    self.assertIn(expected, res_human.stdout)

                res_json = subprocess.run(
                    [sys.executable, str(SCRIPT), "quota", "--json"],
                    cwd=work,
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=10,
                )
                self.assertEqual(res_json.returncode, 0, res_json.stderr)
                parsed = json.loads(res_json.stdout)
                self.assertEqual(parsed, quota_payload)
                self.assertEqual(seen, ["/agy/quota-status", "/agy/quota-status"])
                # Strictly read-only: no profile dir or token files created
                self.assertFalse((root / "state").exists())

            self.assertIn("quota", agylb.NON_SESSION_SUBCOMMANDS)
            self.assertEqual(agylb.apply_permission_flags(["quota"], True, False), ["quota"])
            self.assertNotIn("googleapis.com", SCRIPT.read_text(encoding="utf-8"))
        finally:
            self._stop_server(server, thread)

    def test_format_quota_human_matches_live_server_readings_and_blocks_schema(self):
        # Exact schema produced by src/agy-accounts.js buildAgyQuotaStatus()
        live_payload = {
            "ok": True,
            "readOnly": True,
            "pinned": "agy-1",
            "summary": {
                "total": 2,
                "available": 1,
                "verified": 1,
                "unverified": 1,
                "limited": 1,
                "unavailable": 0,
            },
            "accounts": [
                {
                    "id": "agy-1",
                    "name": "Alpha Pool",
                    "email": "alpha@example.com",
                    "status": "verified",
                    "labelPl": "Ostatnio działało",
                    "pinned": True,
                    "subscription": {"id": "ultra", "name": "Google AI Ultra", "updatedAt": 123},
                    "sections": [
                        {
                            "prefix": "gemini-3.8-flash",
                            "label": "Gemini 3.8 Flash",
                            "supported": True,
                            "readings": [
                                {
                                    "id": "gemini-3.8-flash-high",
                                    "label": "High",
                                    "remaining": 0.82,
                                    "remainingPct": 82,
                                    "resetAt": "2026-11-30T12:00:00Z",
                                    "stale": False,
                                },
                            ],
                            "blocks": [],
                        },
                        {
                            "prefix": "gemini-4-argon",
                            "label": "Gemini 4 Argon",
                            "supported": True,
                            "readings": [],
                            "blocks": [{"id": "gemini-4-argon-low", "label": "Low", "resetAt": "2026-11-30T13:00:00Z"}],
                        },
                        {
                            "prefix": "gemini-4-carbon",
                            "label": "Gemini 4 Carbon",
                            "supported": False,
                            "readings": [],
                            "blocks": [],
                        },
                        {
                            "prefix": "claude-sonnet",
                            "label": "Claude Sonnet",
                            "quotaOnly": True,
                            "supported": True,
                            "readings": [
                                {
                                    "id": "claude-sonnet-4-6-thinking",
                                    "label": "High/Low",
                                    "remaining": 0.4,
                                    "remainingPct": 40,
                                    "resetAt": None,
                                    "stale": True,
                                },
                            ],
                            "blocks": [],
                        },
                        {
                            "prefix": "claude-opus",
                            "label": "Claude Opus",
                            "quotaOnly": True,
                            "supported": True,
                            "readings": [],
                            "blocks": [],
                        },
                    ],
                    "quotaGroups": [
                        {
                            "id": "gemini",
                            "label": "Gemini",
                            "labelPl": "Gemini",
                            "readings": [
                                {"slot": "weekly", "labelPl": "Limit tygodniowy", "remaining": 0.75, "remainingPct": 75, "stale": False},
                            ],
                        },
                    ],
                },
            ],
        }
        out = agylb.format_quota_human(live_payload)
        self.assertIn("- Alpha Pool [Ostatnio działało] (Google AI Ultra) [przypięte]", out)
        self.assertIn("Gemini 3.8 Flash: 82%, reset 2026-11-30T12:00:00Z", out)
        self.assertIn("Gemini 4 Argon: limit: Low (reset 2026-11-30T13:00:00Z)", out)
        self.assertIn("Gemini 4 Carbon: niedostępne w planie", out)
        self.assertIn("Claude Sonnet: 40%, nieświeże", out)
        self.assertIn("Claude Opus: brak danych", out)
        self.assertIn("Grupy limitów: Gemini: Limit tygodniowy 75%", out)

    def test_create_ssl_context_preserves_verification_and_clears_x509_strict(self):
        import ssl

        ctx = agylb.create_ssl_context()
        self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(ctx.check_hostname)
        strict_flag = getattr(ssl, "VERIFY_X509_STRICT", 0)
        if strict_flag:
            self.assertEqual(ctx.verify_flags & strict_flag, 0)

    def test_windows_console_state_capture_and_restore_reenables_cooked_input(self):
        import io

        class FakeKernel32:
            def __init__(self):
                self.modes = {101: 0x01F7, 202: 0x0003}
                self.set_calls = []
                self.flushed = []

            def GetStdHandle(self, std_id):
                return 101 if std_id == agylb._STD_INPUT_HANDLE else 202

            def GetConsoleMode(self, handle, out_box):
                if handle not in self.modes:
                    return 0
                out_box[0] = self.modes[handle]
                return 1

            def SetConsoleMode(self, handle, mode):
                self.set_calls.append((handle, mode))
                self.modes[handle] = mode
                return 1

            def FlushConsoleInputBuffer(self, handle):
                self.flushed.append(handle)
                return 1

        class FakeTtyOut(io.StringIO):
            def isatty(self):
                return True

        class FakeMsvcrt:
            def __init__(self):
                self.buf = ["\x1b", "[", "1", "3", "u"]

            def kbhit(self):
                return bool(self.buf)

            def getwch(self):
                return self.buf.pop(0)

        k32 = FakeKernel32()
        saved = agylb._capture_windows_console_state(kernel32=k32)
        self.assertEqual(saved, {"in_handle": 101, "in_mode": 0x01F7, "out_handle": 202, "out_mode": 0x0003})

        # Simulate AGY switching console input into raw VT mode before being force-killed
        k32.modes[101] = agylb._ENABLE_VIRTUAL_TERMINAL_INPUT
        out = FakeTtyOut()
        fake_con = FakeMsvcrt()

        agylb._restore_windows_console_state(
            {"in_handle": 101, "in_mode": agylb._ENABLE_VIRTUAL_TERMINAL_INPUT, "out_handle": 202, "out_mode": 0x0003},
            emit_vt=True,
            kernel32=k32,
            stdout=out,
            msvcrt_mod=fake_con,
        )

        # Output temporarily enabled VT processing, emitted reset sequences, then restored original out_mode
        self.assertIn((202, 0x0003 | agylb._ENABLE_VIRTUAL_TERMINAL_PROCESSING), k32.set_calls)
        self.assertEqual(k32.modes[202], 0x0003)
        # Input must have PROCESSED|LINE|ECHO enabled and VIRTUAL_TERMINAL_INPUT cleared
        self.assertEqual(k32.modes[101] & agylb._COOKED_INPUT_MASK, agylb._COOKED_INPUT_MASK)
        self.assertEqual(k32.modes[101] & agylb._ENABLE_VIRTUAL_TERMINAL_INPUT, 0)
        self.assertEqual(k32.flushed, [101])
        self.assertEqual(fake_con.buf, [])
        vt_text = out.getvalue()
        self.assertIn("\x1b[?9001l", vt_text)
        self.assertIn("\x1b[<u", vt_text)
        self.assertIn("\x1b[?2004l", vt_text)
        self.assertIn("\x1b[?25h", vt_text)

    def test_run_windows_agy_restores_console_after_quota_kill(self):
        from unittest import mock

        with tempfile.TemporaryDirectory(prefix="agylb-win-console-") as tmp:
            log = Path(tmp) / "run.log"
            log.write_text("RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h.\n", encoding="utf-8")

            class FakeProc:
                pid = 42424

                def __init__(self):
                    self.killed = False

                def poll(self):
                    return 1 if self.killed else None

                def kill(self):
                    self.killed = True

                def wait(self, timeout=None):
                    self.killed = True
                    return 1

            fake_proc = FakeProc()
            saved_marker = {"in_handle": 101, "in_mode": 0x01F7, "out_handle": 202, "out_mode": 0x0007}
            restore_calls = []

            def fake_kill(proc):
                proc.killed = True

            def fake_restore(saved, *, emit_vt=True, **kwargs):
                restore_calls.append((saved, emit_vt))

            with (
                mock.patch.object(agylb, "_capture_windows_console_state", return_value=saved_marker),
                mock.patch.object(agylb, "_restore_windows_console_state", side_effect=fake_restore),
                mock.patch.object(agylb, "_kill_windows_tree", side_effect=fake_kill),
                mock.patch.object(agylb.subprocess, "Popen", return_value=fake_proc),
            ):
                code, quota = agylb.run_windows_agy("agy.exe", [], {}, log)

            self.assertEqual(code, 1)
            self.assertIn("quota", quota.lower())
            self.assertEqual(restore_calls, [(saved_marker, True)])

    def test_normalize_resume_args_maps_bare_resume_to_continue_and_keeps_explicit_ids(self):
        self.assertEqual(agylb.normalize_resume_args(["--resume"]), (["--continue"], True, None))
        self.assertEqual(agylb.normalize_resume_args(["-r"]), (["--continue"], True, None))
        self.assertEqual(agylb.normalize_resume_args(["resume"]), (["--continue"], True, None))
        self.assertEqual(agylb.normalize_resume_args(["--resume", "--model", "opus"]), (["--continue", "--model", "opus"], True, None))
        self.assertEqual(agylb.normalize_resume_args(["resume", "conv-123"]), (["--resume", "conv-123"], True, "conv-123"))
        self.assertEqual(agylb.normalize_resume_args(["--resume", "conv-123"]), (["--resume", "conv-123"], True, "conv-123"))
        self.assertEqual(agylb.normalize_resume_args(["--resume=conv-456"]), (["--resume=conv-456"], True, "conv-456"))
        self.assertEqual(agylb.normalize_resume_args(["-r=conv-789"]), (["-r=conv-789"], True, "conv-789"))
        self.assertEqual(agylb.normalize_resume_args(["-c"]), (["-c"], True, None))
        self.assertEqual(agylb.normalize_resume_args(["--model", "opus"]), (["--model", "opus"], False, None))

    def test_permission_error_message_and_probe_dir_writable(self):
        with patch.object(agylb.os, "name", "nt"):
            msg = agylb._permission_error_message()
            self.assertIn(r'takeown /F "$env:USERPROFILE\.config\agylb" /R /D Y', msg)
            self.assertIn(r'icacls "$env:USERPROFILE\.config\agylb" /reset /T /C', msg)
            self.assertIn(r'takeown /F "$env:USERPROFILE\.local\share\agylb" /R /D Y', msg)
            self.assertIn(r'icacls "$env:USERPROFILE\.local\share\agylb" /reset /T /C', msg)
        with patch.object(agylb.os, "name", "posix"):
            msg = agylb._permission_error_message()
            self.assertIn("~/.config/agylb", msg)
            self.assertIn("~/.local/share/agylb", msg)
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "profile"
            p.mkdir()
            self.assertTrue(agylb._probe_dir_writable(p))
            with patch.object(agylb.os, "open", side_effect=PermissionError(13, "denied")):
                self.assertFalse(agylb._probe_dir_writable(p))
            with patch.object(Path, "is_dir", side_effect=PermissionError(13, "denied")):
                self.assertFalse(agylb._probe_dir_writable(p))

    def test_doctor_json_survives_unreadable_profile_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            cfg = base / "config.json"
            cfg.write_text('{"url":"http://127.0.0.1:1","apiKey":"k"}', encoding="utf-8")
            profile = base / "locked" / "profile"
            buf = io.StringIO()
            with (
                patch.object(Path, "is_dir", side_effect=PermissionError(13, "denied")),
                patch.object(agylb, "pool_request", return_value={}),
                patch.object(agylb, "pool_json_request", return_value={"accounts": []}),
                contextlib.redirect_stdout(buf),
            ):
                code = agylb.run_doctor(["doctor", "--json"], "agy", profile, "http://127.0.0.1:1", "k", cfg)
            self.assertEqual(code, 1)
            report = json.loads(buf.getvalue())
            self.assertFalse(report["ok"])
            self.assertFalse(report["checks"]["profileDir"]["ok"])
            self.assertFalse(report["checks"]["profileDir"]["writable"])

    def test_t3_shim_installer_and_find_agy_command_avoids_self_recursion(self):
        installer_spec = importlib.util.spec_from_file_location("install_agylb", SCRIPT.with_name("install_agylb.py"))
        installer = importlib.util.module_from_spec(installer_spec)
        installer_spec.loader.exec_module(installer)
        win_cmd = installer.windows_t3_shim(r"C:\Python312\python.exe", Path(r"C:\Users\alice"), Path(r"C:\Users\alice\.local\bin\agylb.py"), encoding="utf-8").decode("utf-8")
        self.assertIn('set "AGYLB_T3_SHIM=1"', win_cmd)
        self.assertIn(r'set "AGYLB_REAL_HOME=C:\Users\alice"', win_cmd)
        self.assertIn(r'"C:\Python312\python.exe" "C:\Users\alice\.local\bin\agylb.py" %*', win_cmd)
        win_utf8 = installer.windows_t3_shim(r"C:\Python312\python.exe", Path(r"C:\Users\Łukasz"), Path(r"C:\Users\Łukasz\.local\bin\agylb.py"), encoding="cp437").decode("utf-8")
        self.assertIn("chcp 65001 >nul", win_utf8)
        self.assertIn(r'set "AGYLB_REAL_HOME=C:\Users\Łukasz"', win_utf8)

        with tempfile.TemporaryDirectory() as tmp:
            gdir = Path(tmp) / "gdir"
            gdir.mkdir()
            for bad in ("../escape", r"C:\escape", "D:escape"):
                with self.assertRaises(agylb.LauncherError):
                    agylb._parse_acp_paths(["acp", "--gemini-dir", str(gdir), "--app-data-dir", bad], Path(tmp))

        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            t3_dir = home / ".local/share/agylb/t3"
            t3_dir.mkdir(parents=True)
            t3_shim = t3_dir / "agy"
            t3_shim.write_bytes(installer.posix_t3_shim(home, home / ".local/bin/agylb"))
            t3_shim.chmod(0o700)
            real_bin = home / "realbin"
            real_bin.mkdir()
            real_agy = real_bin / "agy"
            real_agy.write_text("#!/bin/sh\necho 1.5.25\n", encoding="utf-8")
            real_agy.chmod(0o700)
            with patch.dict(os.environ, {"PATH": f"{t3_dir}{os.pathsep}{real_bin}", "AGYLB_HOME": str(home / ".local/share/agylb")}, clear=False):
                os.environ.pop("AGYLB_COMMAND", None)
                found = agylb.find_agy_command(home)
            self.assertEqual(Path(found).resolve(), real_agy.resolve())

    def test_t3_acp_version_usage_and_quota_reporting(self):
        pool = Pool()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                real_home = root / "real_home"
                real_home.mkdir()
                fake_agy = root / "fake_agy.py"
                fake_agy.write_text(
                    "#!/usr/bin/env python3\n"
                    "import json, os, sys\n"
                    "from pathlib import Path\n"
                    "args = sys.argv[1:]\n"
                    "assert 'AGENT_LB_API_KEY' not in os.environ\n"
                    "assert os.environ.get('AGY_CLI_DISABLE_AUTO_UPDATE') == 'true'\n"
                    "assert os.environ.get('AGY_ACP_FORCE_FILE_STORAGE') == '1'\n"
                    "assert os.environ.get('SSH_CONNECTION')\n"
                    "if args == ['--version']:\n"
                    "    print('1.5.25')\n"
                    "    sys.exit(0)\n"
                    "if args == ['acp', '--help']:\n"
                    "    print('Usage: agy acp')\n"
                    "    sys.exit(0)\n"
                    "if args[:1] == ['usage']:\n"
                    "    print(json.dumps({'status': 'SUCCESS', 'home': os.environ.get('HOME')}))\n"
                    "    sys.exit(0)\n"
                    "if args[:1] == ['acp']:\n"
                    "    gdir = Path(os.environ['GEMINI_HOME'])\n"
                    "    tok_path = gdir / 'antigravity-acp' / 'antigravity-oauth-token'\n"
                    "    tok = json.loads(tok_path.read_text(encoding='utf-8'))['token']['refresh_token']\n"
                    "    if os.environ.get('FAKE_REFRESH') == '1':\n"
                    "        tok_path.write_text(json.dumps({'token': {'refresh_token': 'refreshed-acp-token'}}), encoding='utf-8')\n"
                    "    req = sys.stdin.readline().strip()\n"
                    "    print(json.dumps({'jsonrpc': '2.0', 'id': 1, 'token': tok, 'echo': req}), flush=True)\n"
                    "    if os.environ.get('FAKE_QUOTA') == '1':\n"
                    "        sys.stderr.write('RESOURCE_EXHAUSTED (code 429): quota exhausted. Resets in 2h30m\\n')\n"
                    "        sys.stderr.flush()\n"
                    "    sys.exit(0)\n"
                    "sys.exit(2)\n",
                    encoding="utf-8",
                )
                fake_agy.chmod(0o700)
                base_env = {
                    **os.environ,
                    "HOME": str(real_home),
                    "AGYLB_REAL_HOME": str(real_home),
                    "AGYLB_T3_SHIM": "1",
                    "AGYLB_COMMAND": str(fake_agy),
                    "AGENT_LB_URL": pool.url,
                    "AGENT_LB_API_KEY": "station-secret",
                }

                # 1. --version under T3 shim returns agy version (1.5.25), not agylb VERSION
                ver = subprocess.run([sys.executable, str(SCRIPT), "--version"], env=base_env, capture_output=True, text=True, timeout=10)
                self.assertEqual(ver.returncode, 0, ver.stderr)
                self.assertEqual(ver.stdout.strip(), "1.5.25")

                # 2. acp --help passes through without touching pool
                hlp = subprocess.run([sys.executable, str(SCRIPT), "acp", "--help"], env=base_env, capture_output=True, text=True, timeout=10)
                self.assertEqual(hlp.returncode, 0, hlp.stderr)
                self.assertIn("Usage: agy acp", hlp.stdout)
                self.assertEqual(pool.requests, [])

                # 3. usage --json preserves T3's synthetic HOME while still finding AGYLB_REAL_HOME
                usage_home = root / "usage_home"
                usage_home.mkdir()
                usg = subprocess.run(
                    [sys.executable, str(SCRIPT), "usage", "--json"],
                    env={**base_env, "HOME": str(usage_home)},
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(usg.returncode, 0, usg.stderr)
                self.assertEqual(json.loads(usg.stdout), {"status": "SUCCESS", "home": str(usage_home)})

                # 4. acp seeds token from AgentLB pool, keeps stdout pure JSON-RPC, allows --log-file, preserves refreshed token
                t3_profile = root / "t3_antigravity_profile"
                acp_cmd = [
                    sys.executable, str(SCRIPT), "acp",
                    "--gemini-dir", str(t3_profile),
                    "--app-data-dir", "antigravity-acp",
                    "--log-file", str(root / "t3.log"),
                ]
                run1 = subprocess.run(
                    acp_cmd,
                    input='{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
                    env={**base_env, "FAKE_REFRESH": "1"},
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(run1.returncode, 0, run1.stderr)
                msg1 = json.loads(run1.stdout)
                self.assertEqual(msg1["token"], "secret-account-a")

                # Same account returned again -> refreshed token preserved on disk
                run2 = subprocess.run(
                    acp_cmd,
                    input='{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
                    env={**base_env, "FAKE_QUOTA": "1"},
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(run2.returncode, 0, run2.stderr)
                msg2 = json.loads(run2.stdout)
                self.assertEqual(msg2["token"], "refreshed-acp-token")
                self.assertIn("RESOURCE_EXHAUSTED", run2.stderr)
                quota_reports = [body for path, _k, body in pool.requests if path == "/agy/quota"]
                self.assertEqual(len(quota_reports), 1)
                self.assertEqual(quota_reports[0]["accountId"], "account-a")
                self.assertEqual(quota_reports[0]["resetSeconds"], 9000.0)

                # After quota report, pool returns account-b -> token file rotates cleanly
                run3 = subprocess.run(
                    acp_cmd,
                    input='{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
                    env=base_env,
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(run3.returncode, 0, run3.stderr)
                msg3 = json.loads(run3.stdout)
                self.assertEqual(msg3["token"], "secret-account-b")

                # 5. acp --login seeds token from AgentLB pool and exits 0 immediately without stdout
                login_profile = root / "t3_login_profile"
                login_res = subprocess.run(
                    [
                        sys.executable, str(SCRIPT), "acp",
                        "--gemini-dir", str(login_profile),
                        "--app-data-dir", "antigravity-acp",
                        "--login",
                    ],
                    env=base_env,
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(login_res.returncode, 0, login_res.stderr)
                self.assertEqual(login_res.stdout, "")
                seeded = json.loads((login_profile / "antigravity-acp" / "antigravity-oauth-token").read_text(encoding="utf-8"))
                self.assertEqual(seeded["token"]["refresh_token"], "secret-account-b")
        finally:
            pool.close()

    def test_windows_t3_exe_distlib_builder_and_settings_migration(self):
        spec = importlib.util.spec_from_file_location('install_agylb_mod', Path(__file__).with_name('install_agylb.py'))
        inst_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(inst_mod)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home = root / "home"
            home.mkdir()
            target_py = root / "echo_agylb.py"
            target_py.write_text(
                "import json, os, sys\n"
                "print(json.dumps({'shim': os.environ.get('AGYLB_T3_SHIM'), 'home': os.environ.get('AGYLB_REAL_HOME'), 'argv': sys.argv, 'file': __file__}))\n",
                encoding="utf-8",
            )
            fake_pe = b"MZ\x90\x00FAKE_DISTLIB_LAUNCHER_STUB"
            exe_bytes_1 = inst_mod.build_windows_t3_exe_distlib(r"C:\Program Files\Python313\python.exe", home, target_py, launcher_bytes=fake_pe)
            exe_bytes_2 = inst_mod.build_windows_t3_exe_distlib(r"C:\Program Files\Python313\python.exe", home, target_py, launcher_bytes=fake_pe)
            self.assertIsNotNone(exe_bytes_1)
            self.assertEqual(exe_bytes_1, exe_bytes_2)  # Deterministic across re-installs
            self.assertTrue(exe_bytes_1.startswith(fake_pe))
            self.assertIn(b'#!"C:\\Program Files\\Python313\\python.exe"\n', exe_bytes_1)

            # Python natively executes the appended zipapp payload (just like distlib's t64.exe invokes python.exe on the .exe).
            exe_path = root / "agy.exe"
            exe_path.write_bytes(exe_bytes_1)
            run = subprocess.run(
                [sys.executable, str(exe_path), "acp", "--gemini-dir", "/tmp/g", "--login"],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            self.assertEqual(run.returncode, 0, run.stderr)
            out = json.loads(run.stdout)
            self.assertEqual(out["shim"], "1")
            self.assertEqual(out["home"], str(home))
            self.assertEqual(out["argv"], [str(target_py), "acp", "--gemini-dir", "/tmp/g", "--login"])
            self.assertEqual(out["file"], str(target_py))

            # T3 settings migration upgrades legacy t3/agy.cmd to t3/agy.exe without touching custom paths.
            t3_settings = home / ".t3" / "userdata" / "settings.json"
            t3_settings.parent.mkdir(parents=True)
            old_cmd = home / ".local" / "share" / "agylb" / "t3" / "agy.cmd"
            new_exe = home / ".local" / "share" / "agylb" / "t3" / "agy.exe"
            t3_settings.write_text(json.dumps({
                "providerInstances": {
                    "antigravity": {"driver": "antigravity", "config": {"authMethod": "oauth-personal", "binaryPath": str(old_cmd)}},
                    "custom-agy": {"driver": "antigravity", "config": {"authMethod": "oauth-personal", "binaryPath": "/opt/custom/agy"}},
                }
            }), encoding="utf-8")
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("T3CODE_HOME", None)
                self.assertTrue(inst_mod.migrate_windows_t3_settings(home, old_cmd, new_exe))
                self.assertFalse(inst_mod.migrate_windows_t3_settings(home, old_cmd, new_exe))  # Idempotent
            migrated = json.loads(t3_settings.read_text(encoding="utf-8"))
            self.assertEqual(migrated["providerInstances"]["antigravity"]["config"]["binaryPath"], str(new_exe))
            self.assertEqual(migrated["providerInstances"]["custom-agy"]["config"]["binaryPath"], "/opt/custom/agy")

    def test_seed_profile_heals_corrupt_rotated_and_unified_tokens_while_preserving_agy_refresh(self):
        with tempfile.TemporaryDirectory() as directory:
            profile_home = Path(directory) / "profile-home"
            token_path = profile_home / agylb.TOKEN_REL
            unified_path = token_path.parent / "antigravity-oauth-token-unified"
            session_path = token_path.parent / "antigravity-oauth-token-unified-session"

            acct_v1 = {
                "token": {
                    "token": {"refresh_token": "r1", "access_token": "a1"},
                    "auth_method": "consumer",
                    "unified": False,
                }
            }
            agylb.seed_profile(profile_home, acct_v1)
            self.assertEqual(json.loads(token_path.read_text(encoding="utf-8"))["token"]["refresh_token"], "r1")

            # Simulate AGY refreshing the access/refresh token locally while pool seed is unchanged.
            token_path.write_text(json.dumps({"token": {"refresh_token": "r1-refreshed", "access_token": "a2"}, "auth_method": "consumer"}), encoding="utf-8")
            unified_path.write_text('{"token":{"refresh_token":"r1-refreshed"}}', encoding="utf-8")
            agylb.seed_profile(profile_home, acct_v1)
            self.assertEqual(json.loads(token_path.read_text(encoding="utf-8"))["token"]["refresh_token"], "r1-refreshed")
            self.assertTrue(unified_path.exists())

            # Pool account re-authenticated (new refresh_token + unified=True) -> re-seed and clear stale unified siblings.
            session_path.write_text("", encoding="utf-8")
            acct_v2 = {
                "token": {
                    "token": {"refresh_token": "r2", "access_token": "a3"},
                    "auth_method": "consumer",
                    "unified": True,
                }
            }
            agylb.seed_profile(profile_home, acct_v2)
            self.assertEqual(json.loads(token_path.read_text(encoding="utf-8"))["token"]["refresh_token"], "r2")
            self.assertTrue(json.loads(token_path.read_text(encoding="utf-8"))["unified"])
            self.assertFalse(unified_path.exists())
            self.assertFalse(session_path.exists())

            # Corrupt/truncated local token file -> automatically healed from pool.
            token_path.write_text("{broken", encoding="utf-8")
            unified_path.write_text("stale", encoding="utf-8")
            agylb.seed_profile(profile_home, acct_v2)
            self.assertEqual(json.loads(token_path.read_text(encoding="utf-8"))["token"]["refresh_token"], "r2")
            self.assertFalse(unified_path.exists())

            # Legacy profile (without .agylb-seed.json) lacking unified=True upgrades cleanly.
            (token_path.parent / ".agylb-seed.json").unlink()
            token_path.write_text(json.dumps({"token": {"refresh_token": "r2"}, "auth_method": "consumer"}), encoding="utf-8")
            unified_path.write_text("old-unified", encoding="utf-8")
            agylb.seed_profile(profile_home, acct_v2)
            self.assertTrue(json.loads(token_path.read_text(encoding="utf-8"))["unified"])
            self.assertFalse(unified_path.exists())

    def test_seed_acp_token_clears_stale_unified_siblings_on_rotation_and_reauth(self):
        with tempfile.TemporaryDirectory() as directory:
            app_dir = Path(directory) / "antigravity-acp"
            tok_path = app_dir / "antigravity-oauth-token"
            unified_path = app_dir / "antigravity-oauth-token-unified"
            session_path = app_dir / "antigravity-oauth-token-unified-session"

            cred_a1 = {"account": {"id": "acc-a"}, "token": {"token": {"refresh_token": "ra1"}, "auth_method": "consumer", "unified": True}}
            agylb._seed_acp_token(app_dir, cred_a1)
            unified_path.write_text('{"token":{"refresh_token":"ra1"}}', encoding="utf-8")
            session_path.write_text("", encoding="utf-8")
            # Local refresh preserved when pool credential unchanged
            tok_path.write_text(json.dumps({"token": {"refresh_token": "ra1-local"}, "auth_method": "consumer", "unified": True}), encoding="utf-8")
            agylb._seed_acp_token(app_dir, cred_a1)
            self.assertEqual(json.loads(tok_path.read_text(encoding="utf-8"))["token"]["refresh_token"], "ra1-local")
            self.assertTrue(unified_path.exists())

            # Pool re-auth for same account -> re-seeds and clears unified siblings
            cred_a2 = {"account": {"id": "acc-a"}, "token": {"token": {"refresh_token": "ra2"}, "auth_method": "consumer", "unified": True}}
            agylb._seed_acp_token(app_dir, cred_a2)
            self.assertEqual(json.loads(tok_path.read_text(encoding="utf-8"))["token"]["refresh_token"], "ra2")
            self.assertFalse(unified_path.exists())
            self.assertFalse(session_path.exists())


if __name__ == '__main__':
    unittest.main()
