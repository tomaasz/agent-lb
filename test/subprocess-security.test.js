import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { openBrowser } from '../src/oauth.js';
import { createProxyServer } from '../src/server.js';
import { AccountManager } from '../src/account-manager.js';

const execFileAsync = promisify(execFile);

const adminProxyConfig = () => ({
  apiKey: 'subprocess-test-master',
  trustLoopback: false,
  trustTailnet: false,
});

async function serve(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('openBrowser rejects empty, null, undefined, malformed, and non-http(s) URLs without spawning', () => {
  const calls = [];
  const execFileImpl = (...args) => { calls.push(args); };
  const badInputs = [
    '',
    '   ',
    null,
    undefined,
    'not-a-valid-url',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'cmd:/c calc',
    'ftp://example.com/file',
  ];
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const input of badInputs) {
      const ok = openBrowser(input, { platform, execFileImpl });
      assert.equal(ok, false, `expected false for platform=${platform} input=${String(input)}`);
    }
  }
  assert.equal(calls.length, 0);
});

test('openBrowser uses argument arrays and isolates shell metacharacters across darwin, linux, and win32', () => {
  const oauthUrl = 'https://auth.example.com/authorize?client_id=abc&redirect_uri=http://localhost:1455/cb&state=a;b$(id)%COMSPEC%';

  {
    const calls = [];
    const ok = openBrowser(oauthUrl, {
      platform: 'darwin',
      execFileImpl: (cmd, args, opts, cb) => { calls.push({ cmd, args, opts, cb }); },
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'open');
    assert.deepEqual(calls[0].args, [oauthUrl]);
    assert.equal(calls[0].opts.timeout, 10_000);
    assert.equal(calls[0].opts.shell, undefined);
  }

  {
    const calls = [];
    const ok = openBrowser(oauthUrl, {
      platform: 'linux',
      execFileImpl: (cmd, args, opts, cb) => { calls.push({ cmd, args, opts, cb }); },
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'xdg-open');
    assert.deepEqual(calls[0].args, [oauthUrl]);
    assert.equal(calls[0].opts.timeout, 10_000);
    assert.equal(calls[0].opts.shell, undefined);
  }

  {
    const calls = [];
    const ok = openBrowser(oauthUrl, {
      platform: 'win32',
      execFileImpl: (cmd, args, opts, cb) => { calls.push({ cmd, args, opts, cb }); },
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'powershell.exe');
    assert.deepEqual(calls[0].args, [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Start-Process -FilePath $env:AGENT_LB_OPEN_URL',
    ]);
    assert.equal(calls[0].opts.env.AGENT_LB_OPEN_URL, oauthUrl);
    assert.equal(calls[0].opts.windowsHide, true);
    assert.equal(calls[0].opts.timeout, 10_000);
    assert.equal(calls[0].opts.shell, undefined);
  }
});

test('POST /api/setup/pull uses execFile with timeout/env, enforces 409 lock, and sanitizes 500 errors', async t => {
  const calls = [];
  let releasePending = null;
  let mode = 'hold';

  const execFileStub = (cmd, args, opts, cb) => {
    calls.push({ cmd, args, opts });
    if (mode === 'hold') {
      releasePending = () => cb(null, 'Already up to date.\n', '');
      return;
    }
    if (mode === 'ok') {
      cb(null, 'Updating abc..def\n', '');
      return;
    }
    if (mode === 'timeout') {
      const err = Object.assign(new Error('Command failed: git pull'), { killed: true, code: 'ETIMEDOUT' });
      cb(err, '', 'fatal: hanging remote');
      return;
    }
    if (mode === 'secret-stderr') {
      const err = new Error('Command failed: git pull');
      cb(err, '', 'fatal: https://secret-token@github.com/org/repo.git not found');
    }
  };

  const server = createProxyServer(
    new AccountManager([]),
    { proxy: adminProxyConfig(), autoHealthCheck: { enabled: false } },
    { execFile: execFileStub },
  );
  const base = await serve(t, server);
  const headers = { 'x-api-key': 'subprocess-test-master' };

  // Start first pull (held in flight)
  const firstPromise = fetch(`${base}/api/setup/pull`, { method: 'POST', headers });
  while (!releasePending) await new Promise(r => setTimeout(r, 5));

  // Verify execFile invocation contract
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'git');
  assert.deepEqual(calls[0].args, ['pull']);
  assert.equal(calls[0].opts.timeout, 60_000);
  assert.equal(calls[0].opts.maxBuffer, 256 * 1024);
  assert.equal(calls[0].opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(calls[0].opts.shell, undefined);

  // Concurrent second pull must fail fast with 409 without spawning another git process
  const secondRes = await fetch(`${base}/api/setup/pull`, { method: 'POST', headers });
  assert.equal(secondRes.status, 409);
  const secondJson = await secondRes.json();
  assert.deepEqual(secondJson, { ok: false, error: 'git pull already in progress' });
  assert.equal(calls.length, 1);

  // Finish first pull
  releasePending();
  const firstRes = await firstPromise;
  assert.equal(firstRes.status, 200);
  assert.deepEqual(await firstRes.json(), { ok: true, output: 'Already up to date.' });

  // Subsequent pull succeeds now that lock is cleared
  mode = 'ok';
  const thirdRes = await fetch(`${base}/api/setup/pull`, { method: 'POST', headers });
  assert.equal(thirdRes.status, 200);
  assert.deepEqual(await thirdRes.json(), { ok: true, output: 'Updating abc..def' });

  // Timeout error returns sanitized timeout message and clears lock
  mode = 'timeout';
  const timeoutRes = await fetch(`${base}/api/setup/pull`, { method: 'POST', headers });
  assert.equal(timeoutRes.status, 500);
  assert.deepEqual(await timeoutRes.json(), { ok: false, error: 'git pull timed out' });

  // Failure with sensitive stderr returns sanitized message and never leaks secrets
  mode = 'secret-stderr';
  const errRes = await fetch(`${base}/api/setup/pull`, { method: 'POST', headers });
  assert.equal(errRes.status, 500);
  const errText = await errRes.text();
  assert.ok(!errText.includes('secret-token'), 'HTTP 500 body must not leak raw stderr');
  assert.deepEqual(JSON.parse(errText), { ok: false, error: 'git pull failed; see server logs' });

  // Lock still cleared after errors
  mode = 'ok';
  const afterErrRes = await fetch(`${base}/api/setup/pull`, { method: 'POST', headers });
  assert.equal(afterErrRes.status, 200);
  await afterErrRes.arrayBuffer();
});

test('POST /api/system/reboot invokes systemctl via execFile with 10s timeout and uses hooks.exit on fallback', async t => {
  const calls = [];
  const exitCodes = [];
  let resolveExit;
  const exited = new Promise(resolve => { resolveExit = resolve; });

  const server = createProxyServer(
    new AccountManager([]),
    { proxy: adminProxyConfig(), autoHealthCheck: { enabled: false } },
    {
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts });
        cb(new Error('System has not been booted with systemd'));
      },
      exit: (code) => {
        exitCodes.push(code);
        resolveExit(code);
      },
      rebootDelayMs: 0,
      rebootExitDelayMs: 50,
    },
  );
  const base = await serve(t, server);

  const res = await fetch(`${base}/api/system/reboot`, {
    method: 'POST',
    headers: { 'x-api-key': 'subprocess-test-master' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);

  const code = await exited;
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'systemctl');
  assert.deepEqual(calls[0].args, ['--user', 'restart', 'agentlb.service']);
  assert.equal(calls[0].opts.timeout, 10_000);
  assert.equal(calls[0].opts.shell, undefined);
  assert.deepEqual(exitCodes, [0]);
});

test('setup/setup.js and setup/codexlb-setup.js resolve PATH left-to-right skipping non-executable shadowed files without a shell', { skip: process.platform === 'win32' }, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'subprocess-setup-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));

  const dir1 = path.join(home, 'path-nonexec');
  const dir2 = path.join(home, 'path-exec');
  await fs.mkdir(dir1, { recursive: true });
  await fs.mkdir(dir2, { recursive: true });

  // Shadowed non-executable binaries in dir1 (mode 0o644) must be skipped
  await fs.writeFile(path.join(dir1, 'claude'), '#!/bin/sh\necho WRONG-CLAUDE\n', { mode: 0o644 });
  await fs.writeFile(path.join(dir1, 'codex'), '#!/bin/sh\necho WRONG-CODEX\n', { mode: 0o644 });

  // Executable fake binaries in dir2 (mode 0o700) must be found and invoked via execFileSync
  await fs.writeFile(path.join(dir2, 'claude'), '#!/bin/sh\necho "fake-claude 1.2.3"\n', { mode: 0o700 });
  await fs.writeFile(path.join(dir2, 'codex'), '#!/bin/sh\necho "fake-codex 9.9.9"\n', { mode: 0o700 });

  const baseEnv = { ...process.env, HOME: home, AGENT_LB_TEST: '1' };
  for (const k of [
    'CLAUDE_LB_API_KEY', 'AGENT_LB_API_KEY', 'AGENTLB_API_KEY', 'CODEX_LB_API_KEY',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'AGENT_LB_URL', 'AGENTLB_URL', 'CLAUDE_LB_URL',
  ]) delete baseEnv[k];

  // 1. setup/codexlb-setup.js --status with dir1:dir2 finds executable dir2/codex
  {
    const { stdout } = await execFileAsync(process.execPath, ['setup/codexlb-setup.js', '--status'], {
      env: { ...baseEnv, PATH: `${dir1}:${dir2}:/usr/bin:/bin` },
    });
    assert.match(stdout, /\[OK\] fake-codex 9\.9\.9/);
    assert.doesNotMatch(stdout, /WRONG-CODEX/);
  }

  // 2. setup/codexlb-setup.js --status with ONLY non-executable dir1 reports missing
  {
    const { stdout } = await execFileAsync(process.execPath, ['setup/codexlb-setup.js', '--status'], {
      env: { ...baseEnv, PATH: `${dir1}` },
    });
    assert.match(stdout, /\[Brak\]/);
    assert.doesNotMatch(stdout, /WRONG-CODEX/);
  }

  // 3. setup/setup.js with dir1:dir2 skips non-executable dir1/claude and detects dir2/claude
  const mockServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url === '/v1/models' ? JSON.stringify({ data: [] }) : '{}');
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    mockServer.closeAllConnections?.();
    return new Promise(resolve => mockServer.close(resolve));
  });
  const proxyUrl = `http://127.0.0.1:${mockServer.address().port}`;

  // Remove executable dir2/codex so setup.js verifies both hit (claude) and miss (shadowed-only codex)
  await fs.unlink(path.join(dir2, 'codex'));
  const setupEnv = { ...baseEnv, PATH: `${dir1}:${dir2}` };
  delete setupEnv.AGENT_LB_TEST;
  delete setupEnv.NODE_ENV;
  const { stdout } = await execFileAsync(
    process.execPath,
    ['setup/setup.js', '--url', proxyUrl, '--key', 'tc-path-test-key', '--test'],
    { env: setupEnv },
  );
  assert.match(stdout, /\[OK\] Claude Code CLI \(claude\) jest zainstalowany: fake-claude 1\.2\.3/);
  assert.match(stdout, /\[Wykryto brak\] OpenAI Codex CLI \(codex\) nie jest zainstalowany/);
  assert.match(stdout, /Wynik: fake-claude 1\.2\.3/);
  assert.doesNotMatch(stdout, /WRONG-CLAUDE|WRONG-CODEX/);
});

test('static subprocess security contracts: zero execSync, zero child_process exec imports, and zero command -v', async () => {
  const checkedFiles = [
    'src/server.js',
    'src/oauth.js',
    'src/codex-auth.js',
    'setup/setup.js',
    'setup/codexlb-setup.js',
  ];
  const childProcExecRe = /(?:import|require)\s*(?:\([^)]*|\{[^}]*\}\s*from\s*)['"](?:node:)?child_process['"]/;

  for (const rel of checkedFiles) {
    const src = await fs.readFile(rel, 'utf8');
    assert.doesNotMatch(src, /\bexecSync\b/, `${rel} must not reference execSync`);
    for (const line of src.split('\n')) {
      if (childProcExecRe.test(line)) {
        assert.doesNotMatch(
          line,
          /\bexec\b(?!File)/,
          `${rel} must not import/require shell exec from child_process: ${line.trim()}`,
        );
      }
    }
  }

  for (const rel of ['setup/setup.js', 'setup/codexlb-setup.js']) {
    const src = await fs.readFile(rel, 'utf8');
    assert.doesNotMatch(src, /command -v/, `${rel} must not invoke POSIX shell builtin command -v`);
    assert.match(src, /function runCliSync\(/, `${rel} must define runCliSync for Windows .cmd/.bat shim safety`);
    assert.match(src, /\\\.\(exe\|com\)\$\/i/, `${rel} must prefer .exe/.com before .cmd/.bat shims on Windows`);
    assert.match(src, /\\\.\(cmd\|bat\)\$\/i/, `${rel} must resolve .cmd/.bat shims instead of extensionless POSIX scripts on Windows`);
    assert.match(src, /windowsVerbatimArguments:\s*true/, `${rel} must use windowsVerbatimArguments for cmd.exe /d /s /c quoting`);
  }
});
