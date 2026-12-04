import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProxyServer, createProxyRequestListener, relayUpgrade, refuseCodexWebSocket, resolveAccountPin, describeConnectError } from '../src/server.js';
import { AccountManager } from '../src/account-manager.js';
import { atomicConfigUpdate, loadConfig, validateConfigCandidate } from '../src/config.js';
import { getUpstreamProxy, setUpstreamProxy } from '../src/upstream-proxy.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';
import { createConnectHandler, registerMitmHandlers } from '../src/mitm.js';
import { resolveAccountPin as helperResolveAccountPin, describeConnectError as helperDescribeConnectError } from '../src/proxy-helpers.js';
import { AgyAccountStore } from '../src/agy-accounts.js';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const rootDir = dirname(here);
const srcDir = join(rootDir, 'src');

async function serve(t, server) {
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolveClose) => server.close(resolveClose));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function stripCommentsAndStringsForImportScan(source) {
  // Remove block comments and line comments while preserving string literals so
  // static and dynamic import specifiers are never matched from commented-out code.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function extractRelativeImportEdges(filePath, source) {
  const cleaned = stripCommentsAndStringsForImportScan(source);
  const edges = new Set();
  const baseDir = dirname(filePath);
  const patterns = [
    /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      edges.add(resolve(baseDir, m[1]));
    }
  }
  return [...edges];
}

test('REL-04: src/*.js module graph has ZERO static or dynamic circular imports and src/mitm.js has zero ./server.js references', async () => {
  const entries = await readdir(srcDir, { withFileTypes: true });
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => join(srcDir, e.name));

  const graph = new Map();
  for (const file of files) {
    const content = await readFile(file, 'utf8');
    graph.set(file, extractRelativeImportEdges(file, content));
  }

  // Explicitly assert src/mitm.js has ZERO static OR dynamic references to ./server.js
  const mitmPath = join(srcDir, 'mitm.js');
  const mitmSrc = await readFile(mitmPath, 'utf8');
  assert.equal(
    /['"]\.\/server\.js['"]/.test(stripCommentsAndStringsForImportScan(mitmSrc)),
    false,
    'src/mitm.js must not contain any static or dynamic ./server.js import',
  );
  assert.equal(
    graph.get(mitmPath).includes(join(srcDir, 'server.js')),
    false,
    'src/mitm.js import edges must not include src/server.js',
  );

  // DFS cycle detection across all static + dynamic relative edges
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map(files.map((f) => [f, WHITE]));
  const stack = [];
  const cycles = [];

  function dfs(node) {
    color.set(node, GRAY);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      if (!color.has(next)) continue;
      if (color.get(next) === GRAY) {
        const idx = stack.indexOf(next);
        cycles.push([...stack.slice(idx), next].map((p) => p.slice(srcDir.length + 1)));
      } else if (color.get(next) === WHITE) {
        dfs(next);
      }
    }
    stack.pop();
    color.set(node, BLACK);
  }

  for (const file of files) {
    if (color.get(file) === WHITE) dfs(file);
  }

  assert.deepEqual(cycles, [], `Expected zero circular imports in src/, found: ${JSON.stringify(cycles)}`);

  // Verify src/server.js re-exports the exact functions from src/proxy-helpers.js
  assert.equal(resolveAccountPin, helperResolveAccountPin);
  assert.equal(describeConnectError, helperDescribeConnectError);
});

test('REL-04: createConnectHandler throws clear error when MITM handlers are unregistered and not injected', async (t) => {
  const { generateCertChain } = await import('../src/x509.js');
  const certs = generateCertChain(['api.anthropic.com']);
  const am = new AccountManager([]);
  const config = { proxy: {}, upstream: 'https://api.anthropic.com', mitm: { http1Only: true } };

  registerMitmHandlers(null);
  t.after(() => {
    registerMitmHandlers({ createProxyRequestListener, relayUpgrade, refuseCodexWebSocket });
  });

  const logs = [];
  const proxy = http.createServer();
  proxy.on('connect', createConnectHandler({
    config,
    accountManager: am,
    ensureLeaf: async () => ({ key: certs.leafKeyPem, cert: certs.leafCertPem }),
    log: (msg) => logs.push(msg),
  }));
  const base = await serve(t, proxy);

  const status = await new Promise((resolveReq, rejectReq) => {
    const req = http.request(base, { method: 'CONNECT', path: 'api.anthropic.com:443' });
    req.on('connect', (res, socket) => {
      socket.destroy();
      resolveReq(res.statusCode);
    });
    req.on('error', rejectReq);
    req.end();
  });

  assert.equal(status, 502);
  assert.ok(
    logs.some((line) => line.includes('MITM server handlers not registered')),
    `Expected clear unregistered-handler log, got: ${JSON.stringify(logs)}`,
  );
});

test('REL-01: POST /agent-lb/reload rejects invalid upstreamProxy and malformed JSON with HTTP 400 while active SSE stream completes uninterrupted', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-rel01-'));
  const cfgPath = join(dir, 'config.json');
  const prevCfgEnv = process.env.AGENT_LB_CONFIG;
  const prevProxy = getUpstreamProxy().proxy;
  process.env.AGENT_LB_CONFIG = cfgPath;
  setUpstreamProxy(null);
  t.after(async () => {
    if (prevCfgEnv === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = prevCfgEnv;
    setUpstreamProxy(prevProxy);
    await rm(dir, { recursive: true, force: true });
  });

  // Slow streaming SSE upstream that pauses after chunk 1 until releaseStream() is called
  let firstChunkSent;
  const firstChunkPromise = new Promise((r) => { firstChunkSent = r; });
  let releaseStream;
  const streamGate = new Promise((r) => { releaseStream = r; });

  const upstream = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
    });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4","usage":{"input_tokens":5}}}\n\n');
    firstChunkSent();
    await streamGate;
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"survived-reload"}}\n\n');
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });
  const upstreamUrl = await serve(t, upstream);

  const initialConfig = {
    upstream: upstreamUrl,
    proxy: { apiKey: 'rel01-admin', port: 0 },
    accounts: [{ id: 'acc-1', name: 'Primary', type: 'api-key', apiKey: 'sk-primary', upstream: upstreamUrl }],
  };
  await writeFile(cfgPath, JSON.stringify(initialConfig, null, 2), 'utf8');

  const liveConfig = await loadConfig({ applyProxy: false });
  const accountManager = new AccountManager(
    liveConfig.accounts.map((a) => ({ ...a })),
    0.98,
  );

  const server = createProxyServer(
    accountManager,
    liveConfig,
    {
      reload: async () => {
        const diskConfig = await loadConfig({ applyProxy: false });
        if (!diskConfig) return 0;
        const { resolvedProxy } = validateConfigCandidate(diskConfig);
        setUpstreamProxy(resolvedProxy);
        return syncAccountsFromDisk(diskConfig, liveConfig, accountManager);
      },
    },
  );
  const base = await serve(t, server);

  // Open an in-flight SSE stream
  const sseRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': 'rel01-admin',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4',
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });
  assert.equal(sseRes.status, 200);

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  await firstChunkPromise;
  const firstRead = await reader.read();
  assert.equal(firstRead.done, false);
  let sseText = decoder.decode(firstRead.value, { stream: true });
  assert.match(sseText, /message_start/);

  // 1. Write invalid upstreamProxy config while SSE is mid-stream
  await writeFile(
    cfgPath,
    JSON.stringify({
      ...initialConfig,
      upstreamProxy: 'socks5://bad-proxy.invalid:1080',
      accounts: [{ id: 'acc-2', name: 'ShouldNotApply', type: 'api-key', apiKey: 'sk-nope', upstream: upstreamUrl }],
    }),
    'utf8',
  );

  const badProxyReload = await fetch(`${base}/agent-lb/reload`, {
    method: 'POST',
    headers: { 'x-api-key': 'rel01-admin' },
  });
  assert.equal(badProxyReload.status, 400);
  const badProxyText = await badProxyReload.text();
  const badProxyJson = JSON.parse(badProxyText);
  assert.equal(badProxyJson.ok, false);
  assert.equal(badProxyJson.error, 'invalid configuration; see the proxy log');
  assert.equal(badProxyText.includes(cfgPath), false, 'HTTP 400 must never leak config path');
  assert.equal(badProxyText.includes('socks5://'), false, 'HTTP 400 must never leak raw config details');

  // 2. Write malformed JSON while SSE is still open (also verifying rawPath query handling)
  await writeFile(cfgPath, '{ malformed json !!!', 'utf8');
  const badJsonReload = await fetch(`${base}/agent-lb/reload?source=test`, {
    method: 'POST',
    headers: { 'x-api-key': 'rel01-admin' },
  });
  assert.equal(badJsonReload.status, 400);
  const badJsonBody = await badJsonReload.json();
  assert.equal(badJsonBody.ok, false);
  assert.equal(badJsonBody.error, 'invalid configuration; see the proxy log');

  // Live accounts & upstream proxy must remain completely untouched
  assert.deepEqual(accountManager.accounts.map((a) => a.name), ['Primary']);
  assert.equal(getUpstreamProxy().proxy, null);

  // Release the SSE stream and confirm every remaining event arrives cleanly
  releaseStream();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    sseText += decoder.decode(value, { stream: true });
  }
  assert.match(sseText, /survived-reload/);
  assert.match(sseText, /message_stop/);
});

test('REL-01: CLI startup in src/index.js fails fast with exit code 1 on AGENTLB_INVALID_CONFIG', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-cli-badcfg-'));
  const cfgPath = join(dir, 'config.json');
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(cfgPath, JSON.stringify({ upstreamProxy: 'socks5://invalid:1080', proxy: { port: 0 }, accounts: [] }), 'utf8');

  let failed = null;
  try {
    await execFileAsync(process.execPath, [join(srcDir, 'index.js'), 'server', '--headless'], {
      env: { ...process.env, AGENT_LB_CONFIG: cfgPath },
      timeout: 5000,
    });
  } catch (err) {
    failed = err;
  }

  assert.ok(failed, 'CLI startup must exit non-zero on invalid boot config');
  assert.equal(failed.code, 1);
  assert.match(failed.stderr || '', /Invalid configuration/i);
});

test('REL-04: hot reload via POST /agent-lb/reload refreshes active MITM leaf cert SANs for newly added Codex provider', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-mitm-reload-'));
  const cfgPath = join(dir, 'config.json');
  const prevCfgEnv = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = cfgPath;
  t.after(async () => {
    if (prevCfgEnv === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = prevCfgEnv;
    await rm(dir, { recursive: true, force: true });
  });

  const liveConfig = {
    upstream: 'https://api.anthropic.com',
    proxy: { apiKey: 'mitm-admin', trustLoopback: true },
    accounts: [],
    autoHealthCheck: { enabled: false },
  };
  const accountManager = new AccountManager([]);

  const server = createProxyServer(accountManager, liveConfig, {
    reload: async () => {
      liveConfig.accounts.push({
        id: 'codex-1',
        name: 'Codex Hot Added',
        provider: 'codex',
        type: 'oauth',
        accessToken: 'tok-codex',
      });
      return 1;
    },
  });
  const base = await serve(t, server);

  // Trigger lazy MITM initialization via a real CONNECT to built-in www.example.org
  const initialSan = await new Promise((resolveSan, rejectSan) => {
    const req = http.request(base, { method: 'CONNECT', path: 'www.example.org:443' });
    req.on('connect', (res, socket) => {
      assert.equal(res.statusCode, 200);
      const secure = tls.connect({ socket, servername: 'www.example.org', rejectUnauthorized: false }, () => {
        const peer = secure.getPeerCertificate();
        secure.write('GET / HTTP/1.1\r\nHost: www.example.org\r\nConnection: close\r\n\r\n');
        secure.resume();
        secure.once('end', () => resolveSan(peer.subjectaltname || ''));
      });
      secure.on('error', rejectSan);
    });
    req.on('error', rejectSan);
    req.end();
  });

  assert.match(initialSan, /DNS:api\.anthropic\.com/);
  assert.match(initialSan, /DNS:www\.example\.org/);
  assert.equal(initialSan.includes('DNS:chatgpt.com'), false);

  // Hot-reload adding the Codex account
  const reloadRes = await fetch(`${base}/agent-lb/reload`, {
    method: 'POST',
    headers: { 'x-api-key': 'mitm-admin' },
  });
  assert.equal(reloadRes.status, 200);
  const reloadBody = await reloadRes.json();
  assert.deepEqual(reloadBody, { ok: true, added: 1 });

  // Verify the leaf cert on disk AND via server.refreshMitmCerts() now covers DNS:chatgpt.com
  const leafPem = await readFile(join(dir, 'agentlb-leaf.pem'), 'utf8');
  const x509 = new X509Certificate(leafPem);
  assert.match(x509.subjectAltName || '', /DNS:chatgpt\.com/);
  assert.match(x509.subjectAltName || '', /DNS:api\.anthropic\.com/);

  const refreshed = await server.refreshMitmCerts();
  assert.ok(refreshed?.cert);
  const refreshedCert = new X509Certificate(refreshed.cert);
  assert.match(refreshedCert.subjectAltName || '', /DNS:chatgpt\.com/);
});

test('REL-03 + REL-05: POST /api/system/reboot drains active requests, rejects new work with 503, and flushes state/AGY/config before restart delegation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-rel03-drain-'));
  const cfgPath = join(dir, 'config.json');
  const agyAccountsPath = join(dir, 'agy', 'accounts.json');
  const agyKeyPath = join(dir, 'agy-key.bin');
  const prevCfgEnv = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = cfgPath;
  t.after(async () => {
    if (prevCfgEnv === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = prevCfgEnv;
    await rm(dir, { recursive: true, force: true });
  });

  await writeFile(cfgPath, JSON.stringify({ proxy: { apiKey: 'drain-admin' }, accounts: [] }), 'utf8');

  // Set up an AGY store with a deferred event that has NOT yet flushed to disk
  const agyStore = new AgyAccountStore(agyAccountsPath, () => Date.now(), {
    encryptionKeyPath: agyKeyPath,
    debounceMs: 60_000,
  });
  t.after(() => {
    clearTimeout(agyStore.eventsSaveTimer);
    clearTimeout(agyStore.statsSaveTimer);
  });
  const agyAcct = agyStore.upsert({
    token: { refresh_token: 'refresh-reboot@example.com' },
    id_token: `h.${Buffer.from(JSON.stringify({ email: 'reboot@example.com' })).toString('base64url')}.s`,
  });
  agyStore.recordEvent({ accountId: agyAcct.id, model: 'agy/claude', outcome: 'success', status: 200, durationMs: 777 }, { defer: true });

  // Upstream that holds one request open until releaseUpstream() is called
  let upstreamEntered;
  const upstreamEnteredPromise = new Promise((r) => { upstreamEntered = r; });
  let releaseUpstream;
  const upstreamGate = new Promise((r) => { releaseUpstream = r; });

  const upstream = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    upstreamEntered();
    await upstreamGate;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_drain', type: 'message', role: 'assistant', model: 'claude-sonnet-4', content: [{ type: 'text', text: 'finished' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const upstreamUrl = await serve(t, upstream);

  const timeline = [];
  const execCalls = [];
  let resolveExit;
  const exited = new Promise((r) => { resolveExit = r; });

  const accountManager = new AccountManager([
    { id: 'a1', name: 'DrainAcct', type: 'api-key', apiKey: 'sk-drain', upstream: upstreamUrl },
  ]);
  const server = createProxyServer(
    accountManager,
    {
      upstream: upstreamUrl,
      proxy: { apiKey: 'drain-admin', trustLoopback: false, trustTailnet: false },
      autoHealthCheck: { enabled: false },
    },
    {
      agyStore,
      saveState: async () => {
        timeline.push('saveState');
      },
      execFile: (cmd, args, opts, cb) => {
        timeline.push('execFile');
        execCalls.push({ cmd, args, opts });
        cb(new Error('not booted with systemd'));
      },
      exit: (code) => {
        timeline.push(`exit:${code}`);
        resolveExit(code);
      },
      rebootDelayMs: 0,
      rebootDrainTimeoutMs: 2000,
      rebootExitDelayMs: 50,
    },
  );
  const base = await serve(t, server);
  assert.equal(typeof server.flushPendingState, 'function');

  // Start an in-flight proxied request and wait until it enters upstream (activeRequests === 1)
  const inFlightPromise = fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'drain-admin' },
    body: JSON.stringify({ model: 'claude-sonnet-4', messages: [{ role: 'user', content: 'hold' }] }),
  }).then(async (res) => {
    const json = await res.json();
    timeline.push('inFlightFinished');
    return { status: res.status, json };
  });
  await upstreamEnteredPromise;
  assert.equal(server.__agentLbDrainState.activeRequests, 1);

  // Queue an async config update that must be flushed before exit
  const pendingConfigWrite = atomicConfigUpdate(async (cfg) => {
    await new Promise((r) => setTimeout(r, 40));
    cfg.flushedOnReboot = true;
  });

  // Trigger reboot while request is in flight
  const rebootRes = await fetch(`${base}/api/system/reboot`, {
    method: 'POST',
    headers: { 'x-api-key': 'drain-admin' },
  });
  assert.equal(rebootRes.status, 200);
  const rebootJson = await rebootRes.json();
  assert.equal(rebootJson.ok, true);
  assert.equal(rebootJson.draining, true);
  assert.equal(rebootJson.activeRequests, 1);

  // New data-plane requests arriving during drain must be rejected with HTTP 503 + Retry-After: 5
  const duringDrainRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'drain-admin' },
    body: JSON.stringify({ model: 'claude-sonnet-4', messages: [{ role: 'user', content: 'new' }] }),
  });
  assert.equal(duringDrainRes.status, 503);
  assert.equal(duringDrainRes.headers.get('retry-after'), '5');
  await duringDrainRes.arrayBuffer();

  // Wait briefly while in-flight request is still open: saveState and execFile MUST NOT fire yet
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(timeline, [], `Reboot must wait for active request drain before flushing/restarting; timeline=${JSON.stringify(timeline)}`);

  // Release the in-flight request
  releaseUpstream();
  const [inFlightResult, exitCode] = await Promise.all([inFlightPromise, exited]);
  await pendingConfigWrite;

  assert.equal(inFlightResult.status, 200);
  assert.equal(exitCode, 0);
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].cmd, 'systemctl');
  assert.deepEqual(execCalls[0].args, ['--user', 'restart', 'agentlb.service']);
  assert.equal(execCalls[0].opts.timeout, 10_000);
  assert.equal(execCalls[0].opts.shell, undefined);

  // Ordering: saveState -> execFile -> exit:0
  assert.ok(timeline.indexOf('saveState') >= 0);
  assert.ok(timeline.indexOf('saveState') < timeline.indexOf('execFile'), `saveState must run before execFile: ${JSON.stringify(timeline)}`);
  assert.ok(timeline.indexOf('execFile') < timeline.indexOf('exit:0'), `execFile must run before exit:0: ${JSON.stringify(timeline)}`);

  // Verify deferred AGY event was durably flushed to encrypted disk
  const reloadedAgy = new AgyAccountStore(agyAccountsPath, () => Date.now(), { encryptionKeyPath: agyKeyPath });
  const events = reloadedAgy.data.events || [];
  assert.ok(
    events.some((ev) => ev.accountId === agyAcct.id && ev.durationMs === 777),
    `Deferred AGY event must be persisted during reboot flush; got ${JSON.stringify(events)}`,
  );

  // Verify queued atomicConfigUpdate was flushed to disk
  const savedCfg = JSON.parse(await readFile(cfgPath, 'utf8'));
  assert.equal(savedCfg.flushedOnReboot, true);
});

test('REL-03: POST /api/system/reboot proceeds cleanly when drain timeout expires without deadlocking', async (t) => {
  let upstreamEntered;
  const upstreamEnteredPromise = new Promise((r) => { upstreamEntered = r; });
  let releaseUpstream;
  const upstreamGate = new Promise((r) => { releaseUpstream = r; });
  t.after(() => releaseUpstream?.());

  const upstream = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    upstreamEntered();
    await upstreamGate;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  const upstreamUrl = await serve(t, upstream);

  let stateSaved = false;
  let resolveExit;
  const exited = new Promise((r) => { resolveExit = r; });

  const server = createProxyServer(
    new AccountManager([{ id: 'h1', name: 'HangAcct', type: 'api-key', apiKey: 'sk-hang', upstream: upstreamUrl }]),
    {
      upstream: upstreamUrl,
      proxy: { apiKey: 'timeout-admin', trustLoopback: false, trustTailnet: false },
      autoHealthCheck: { enabled: false },
    },
    {
      isContainer: true,
      saveState: async () => { stateSaved = true; },
      exit: (code) => resolveExit(code),
      rebootDelayMs: 0,
      rebootDrainTimeoutMs: 80,
    },
  );
  const base = await serve(t, server);

  // Open a hung request
  const reqCtrl = new AbortController();
  t.after(() => reqCtrl.abort());
  const hungReq = fetch(`${base}/v1/messages`, {
    method: 'POST',
    signal: reqCtrl.signal,
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'timeout-admin' },
    body: JSON.stringify({ model: 'claude-sonnet-4', messages: [{ role: 'user', content: 'hang' }] }),
  }).catch(() => {});
  await upstreamEnteredPromise;

  const startedAt = Date.now();
  const res = await fetch(`${base}/api/system/reboot`, {
    method: 'POST',
    headers: { 'x-api-key': 'timeout-admin' },
  });
  assert.equal(res.status, 200);
  await res.arrayBuffer();

  const code = await exited;
  const elapsed = Date.now() - startedAt;
  assert.equal(code, 0);
  assert.equal(stateSaved, true);
  assert.ok(elapsed >= 60 && elapsed < 2000, `Expected bounded drain timeout (~80ms), got ${elapsed}ms`);

  releaseUpstream();
  await hungReq;
});

test('REL-03: container delegation exits directly without systemctl and invalid systemdService falls back safely', async (t) => {
  // 1. Container mode (hooks.isContainer: true, no hooks.execFile) -> direct exitProcess(0)
  let containerSaved = false;
  let resolveContainerExit;
  const containerExited = new Promise((r) => { resolveContainerExit = r; });
  const containerServer = createProxyServer(
    new AccountManager([]),
    {
      proxy: { apiKey: 'container-admin', trustLoopback: false, trustTailnet: false },
      autoHealthCheck: { enabled: false },
    },
    {
      isContainer: true,
      saveState: async () => { containerSaved = true; },
      exit: (code) => resolveContainerExit(code),
      rebootDelayMs: 0,
      rebootDrainTimeoutMs: 200,
    },
  );
  const containerBase = await serve(t, containerServer);
  const cRes = await fetch(`${containerBase}/api/system/reboot`, {
    method: 'POST',
    headers: { 'x-api-key': 'container-admin' },
  });
  assert.equal(cRes.status, 200);
  await cRes.arrayBuffer();
  assert.equal(await containerExited, 0);
  assert.equal(containerSaved, true);

  // 2. Invalid systemdService ("bad;rm -rf /") safely falls back to agentlb.service
  const calls = [];
  let resolveUnitExit;
  const unitExited = new Promise((r) => { resolveUnitExit = r; });
  const unitServer = createProxyServer(
    new AccountManager([]),
    {
      proxy: {
        apiKey: 'unit-admin',
        trustLoopback: false,
        trustTailnet: false,
        systemdService: 'bad;rm -rf /',
      },
      autoHealthCheck: { enabled: false },
    },
    {
      execFile: (cmd, args, opts, cb) => {
        calls.push({ cmd, args, opts });
        cb(new Error('mocked'));
      },
      exit: (code) => resolveUnitExit(code),
      rebootDelayMs: 0,
      rebootDrainTimeoutMs: 200,
      rebootExitDelayMs: 50,
    },
  );
  const unitBase = await serve(t, unitServer);
  const uRes = await fetch(`${unitBase}/api/system/reboot`, {
    method: 'POST',
    headers: { 'x-api-key': 'unit-admin' },
  });
  assert.equal(uRes.status, 200);
  await uRes.arrayBuffer();
  assert.equal(await unitExited, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['--user', 'restart', 'agentlb.service']);

  // 3. src/index.js shutdown() marks drain mode and awaits server.flushPendingState()
  const indexSrc = await readFile(join(srcDir, 'index.js'), 'utf8');
  assert.match(indexSrc, /__agentLbDrainState\.isDraining\s*=\s*true/);
  assert.match(indexSrc, /await\s+server\?\.flushPendingState\?\.\(\)/);
});

test('REL-06: GET /agent-lb/status emits compact JSON by default (?pretty=1 opt-in) and applies bounded server-side session pagination', async (t) => {
  const am = new AccountManager([
    { id: 'acc-1', name: 'Acct1', type: 'api-key', apiKey: 'sk-1' },
  ]);
  const baseTime = Date.now();
  for (let i = 1; i <= 5; i++) {
    am.sessionTracker.touch(`sess-${i}`, 0, 'claude-sonnet-4', baseTime + i * 10, { client: 'cli' });
  }

  const config = {
    proxy: { apiKey: 'status-admin', trustLoopback: false, trustTailnet: false, sessionDetail: true },
    autoHealthCheck: { enabled: false },
  };
  const server = createProxyServer(am, config);
  const base = await serve(t, server);

  // 1. Default response is compact single-line JSON (no indentation)
  const compactRes = await fetch(`${base}/agent-lb/status`, {
    headers: { 'x-api-key': 'status-admin' },
  });
  assert.equal(compactRes.status, 200);
  const compactText = await compactRes.text();
  assert.equal(compactText.includes('\n  '), false, 'Default /agent-lb/status must be compact JSON');
  const compactJson = JSON.parse(compactText);
  assert.equal(compactJson.sessions.total, 5);
  assert.equal(compactJson.sessions.limit, 100);
  assert.equal(compactJson.sessions.offset, 0);
  assert.equal(compactJson.sessions.hasMore, false);
  assert.equal(compactJson.sessions.items.length, 5);

  // 2. ?pretty=1 and ?pretty=true opt into pretty-printed multi-line JSON
  const prettyRes = await fetch(`${base}/agent-lb/status?pretty=1`, {
    headers: { 'x-api-key': 'status-admin' },
  });
  assert.equal(prettyRes.status, 200);
  const prettyText = await prettyRes.text();
  assert.equal(prettyText.includes('\n  '), true, '?pretty=1 must emit indented JSON');
  assert.equal(JSON.parse(prettyText).sessions.total, 5);

  const prettyTrueRes = await fetch(`${base}/status?pretty=true`, {
    headers: { 'x-api-key': 'status-admin' },
  });
  assert.equal(prettyTrueRes.status, 200);
  assert.equal((await prettyTrueRes.text()).includes('\n  '), true);

  // 3. Server-side pagination slice: sessionsLimit=2&sessionsOffset=1
  const pageRes = await fetch(`${base}/agent-lb/status?sessionsLimit=2&sessionsOffset=1`, {
    headers: { 'x-api-key': 'status-admin' },
  });
  assert.equal(pageRes.status, 200);
  const pageJson = await pageRes.json();
  assert.equal(pageJson.sessions.items.length, 2);
  assert.equal(pageJson.sessions.total, 5);
  assert.equal(pageJson.sessions.limit, 2);
  assert.equal(pageJson.sessions.offset, 1);
  assert.equal(pageJson.sessions.hasMore, true);

  // 4. Clamping out-of-range parameters: sessionsLimit=999999 -> 1000, sessionsOffset=-5 -> 0
  const clampRes = await fetch(`${base}/agent-lb/status?sessionsLimit=999999&sessionsOffset=-5`, {
    headers: { 'x-api-key': 'status-admin' },
  });
  assert.equal(clampRes.status, 200);
  const clampJson = await clampRes.json();
  assert.equal(clampJson.sessions.limit, 1000);
  assert.equal(clampJson.sessions.offset, 0);
  assert.equal(clampJson.sessions.items.length, 5);

  // 5. Privacy preserved: sessionDetail=false omits items even when pagination query params are supplied
  config.proxy.sessionDetail = false;
  const privateRes = await fetch(`${base}/agent-lb/status?sessionsLimit=2&sessionsOffset=0`, {
    headers: { 'x-api-key': 'status-admin' },
  });
  assert.equal(privateRes.status, 200);
  const privateJson = await privateRes.json();
  assert.equal(privateJson.sessions.items, undefined);
  assert.equal(privateJson.sessions.known, 5);
});

test('REL-06: async /setup/* and /agylb.py cache by mtime/size, invalidate on update, enforce per-request realpath symlink containment, and src/server.js has zero hot-path sync fs reads', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-rel06-setup-'));
  const setupDir = join(dir, 'setup');
  const outsideFile = join(dir, 'secret.txt');
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { mkdir } = await import('node:fs/promises');
  await mkdir(setupDir, { recursive: true });
  await writeFile(outsideFile, 'TOP_SECRET_OUTSIDE_FILE', 'utf8');
  const scriptFile = join(setupDir, 'setup.sh');
  await writeFile(scriptFile, '#!/bin/sh\necho "version-1"\n', 'utf8');

  const server = createProxyServer(
    new AccountManager([]),
    {
      proxy: { setupDir, publicUrl: 'https://lb.example.test' },
      autoHealthCheck: { enabled: false },
    },
  );
  const base = await serve(t, server);

  // 1. Initial fetch populates mtime/size cache
  const r1 = await fetch(`${base}/setup.sh`);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('cache-control'), 'no-store');
  assert.match(r1.headers.get('vary') || '', /Host/i);
  assert.match(await r1.text(), /version-1/);

  // 2. Modify file on disk (different size & mtime) -> cache invalidates immediately
  await writeFile(scriptFile, '#!/bin/sh\necho "version-2-updated-content"\n', 'utf8');
  const r2 = await fetch(`${base}/setup.sh`);
  assert.equal(r2.status, 200);
  assert.match(await r2.text(), /version-2-updated-content/);

  // 3. Replace previously cached path with a symlink pointing outside setupDir -> MUST still be blocked!
  await unlink(scriptFile);
  await symlink(outsideFile, scriptFile);
  const r3 = await fetch(`${base}/setup.sh`);
  assert.equal(r3.status, 404);
  const r3Text = await r3.text();
  assert.equal(r3Text.includes('TOP_SECRET_OUTSIDE_FILE'), false);

  // 4. Async /agylb.py serves client script with security headers
  const pyRes = await fetch(`${base}/agylb.py`);
  assert.equal(pyRes.status, 200);
  assert.equal(pyRes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(await pyRes.text(), /python/i);

  // 5. Static source guard: src/server.js has zero existsSync, readFileSync, or realpathSync calls
  const serverSrc = await readFile(join(srcDir, 'server.js'), 'utf8');
  assert.equal(/\b(?:existsSync|readFileSync|realpathSync)\b/.test(serverSrc), false, 'src/server.js must not use existsSync, readFileSync, or realpathSync');
});
