import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { extractRequestSource, CLIENT_METADATA_HEADERS } from '../src/access-control.js';
import { AccountBurnTracker } from '../src/account-usage.js';
import { HostResolver, shortHostFromPtr } from '../src/host-resolver.js';
import { AccountManager } from '../src/account-manager.js';
import { AgyAccountStore, handleAgyRoute } from '../src/agy-accounts.js';
import { createProxyServer } from '../src/server.js';
import { relayStream } from '../src/http-forward-relay.js';
import { sanitizeAgyForViewer, sanitizeStatusForViewer } from '../src/viewer-sanitizer.js';

function makeAgyToken(email) {
  const payload = Buffer.from(JSON.stringify({ email, sub: `sub-${email}` })).toString('base64url');
  return {
    token: { refresh_token: `1//refresh-${email}`, access_token: `ya29.${email}` },
    id_token: `hdr.${payload}.sig`,
  };
}

function captureRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.chunks = [];
  res.writeHead = (status, headers = {}) => { res.statusCode = status; res.headers = headers; };
  res.end = (chunk) => { if (chunk) res.chunks.push(Buffer.from(chunk)); res.emit('finish'); };
  res.json = () => JSON.parse(Buffer.concat(res.chunks).toString('utf8'));
  return res;
}

test('extractRequestSource respects trustedProxies and sanitizes user-agent', () => {
  const untrustedReq = {
    socket: { remoteAddress: '203.0.113.5' },
    headers: {
      'x-forwarded-for': '10.0.0.99',
      'user-agent': 'claude-cli/2.1.280\r\nInjected: bad\x1b[31m',
    },
  };
  const s1 = extractRequestSource(untrustedReq, ['127.0.0.1/32']);
  assert.equal(s1.ip, '203.0.113.5');
  assert.equal(s1.userAgent, 'claude-cli/2.1.280 Injected: bad');

  const trustedReq = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      'x-forwarded-for': '198.51.100.42',
      'user-agent': 'jcode/0.5.0 ' + 'x'.repeat(120),
    },
  };
  const s2 = extractRequestSource(trustedReq, ['127.0.0.1/32']);
  assert.equal(s2.ip, '198.51.100.42');
  assert.equal(s2.userAgent.length, 80);
  assert.ok(s2.userAgent.startsWith('jcode/0.5.0 '));
  assert.equal(s2.host, null);
  assert.equal(s2.processName, null);
  assert.equal(s2.pid, null);

  const metaReq = {
    socket: { remoteAddress: '10.0.0.5' },
    headers: {
      'user-agent': 'Python-urllib/3.12',
      'x-agentlb-host': 'dev-node-01.lan',
      'x-agentlb-process': 'agylb\r\n/run',
      'x-agentlb-pid': '4242',
    },
  };
  const s3 = extractRequestSource(metaReq, []);
  assert.equal(s3.host, 'dev-node-01.lan');
  assert.equal(s3.processName, 'agylb /run');
  assert.equal(s3.pid, 4242);

  // Reject malformed hostnames and invalid PIDs
  const badReq = {
    socket: { remoteAddress: '10.0.0.5' },
    headers: {
      'x-agentlb-host': 'bad host/<script>',
      'x-agentlb-pid': '0',
    },
  };
  const s4 = extractRequestSource(badReq, []);
  assert.equal(s4.host, null);
  assert.equal(s4.pid, null);
  assert.ok(CLIENT_METADATA_HEADERS.has('x-agentlb-host'));
  assert.ok(CLIENT_METADATA_HEADERS.has('x-agentlb-process'));
  assert.ok(CLIENT_METADATA_HEADERS.has('x-agentlb-pid'));
});

test('AccountManager tracks IP and userAgent per client, session, and recent entry and restores them', () => {
  const mgr = new AccountManager([{ name: 'claude-1', token: 'tok', provider: 'anthropic' }]);
  mgr.recordTokenUsage(0, 'sess-1', 'claude-sonnet-4-6', {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
  }, {
    client: 'workstation-a',
    project: 'agent-lb',
    sessionTitle: 'Pool attribution',
    ip: '100.64.0.12',
    userAgent: 'claude-cli/2.1.280 (external, sdk-cli)',
    host: 'workstation-host-01',
    processName: 'claude',
    pid: 13579,
  });

  const status = mgr.getStatus();
  const usage = status.accounts[0].usage;
  assert.equal(usage.byClient['workstation-a'].lastIp, '100.64.0.12');
  assert.equal(usage.byClient['workstation-a'].userAgent, 'claude-cli/2.1.280 (external, sdk-cli)');
  assert.equal(usage.byClient['workstation-a'].host, 'workstation-host-01');
  assert.equal(usage.byClient['workstation-a'].processName, 'claude');
  assert.equal(usage.byClient['workstation-a'].pid, 13579);
  assert.equal(usage.bySession['sess-1'].lastIp, '100.64.0.12');
  assert.equal(usage.bySession['sess-1'].userAgent, 'claude-cli/2.1.280 (external, sdk-cli)');
  assert.equal(usage.bySession['sess-1'].host, 'workstation-host-01');
  assert.equal(usage.bySession['sess-1'].processName, 'claude');
  assert.equal(usage.bySession['sess-1'].pid, 13579);
  assert.equal(usage.recent[0].ip, '100.64.0.12');
  assert.equal(usage.recent[0].userAgent, 'claude-cli/2.1.280 (external, sdk-cli)');
  assert.equal(usage.recent[0].host, 'workstation-host-01');
  assert.equal(usage.recent[0].processName, 'claude');
  assert.equal(usage.recent[0].pid, 13579);

  const exported = mgr.exportQuotaState();
  const mgr2 = new AccountManager([{ name: 'claude-1', token: 'tok', provider: 'anthropic' }]);
  mgr2.restoreQuotaState(exported);
  const restored = mgr2.getStatus().accounts[0].usage;
  assert.equal(restored.byClient['workstation-a'].lastIp, '100.64.0.12');
  assert.equal(restored.byClient['workstation-a'].userAgent, 'claude-cli/2.1.280 (external, sdk-cli)');
  assert.equal(restored.byClient['workstation-a'].host, 'workstation-host-01');
  assert.equal(restored.byClient['workstation-a'].processName, 'claude');
  assert.equal(restored.byClient['workstation-a'].pid, 13579);

  // Viewer sanitizer must never expose client usage, IPs, hostnames, processes, or user agents.
  const viewerStatus = sanitizeStatusForViewer(status, { viewerUser: { username: 'v' } });
  const viewerJson = JSON.stringify(viewerStatus);
  assert.doesNotMatch(viewerJson, /100\.64\.0\.12|workstation-a|workstation-host-01|13579|claude-cli/);
});

test('AgyAccountStore persists per-client stats with IP/UA, bounds cardinality, and survives async flush', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-attr-'));
  const file = path.join(dir, 'agy.json');
  let now = 1_000_000;
  const store = new AgyAccountStore(file, () => ++now, { eventFlushMs: 10 });
  try {
    const acc = store.upsert(makeAgyToken('pool@example.com'));

    store.recordRequest(acc.id, { inputTokens: 100, outputTokens: 40 }, {
      client: 'jcode-workstation',
      ip: '100.64.1.8',
      userAgent: 'node/22.0',
      source: 'gateway',
    });
    store.recordRequest(acc.id, { inputTokens: 50, outputTokens: 20 }, {
      client: 'jcode-workstation',
      ip: '100.64.1.9',
      userAgent: 'jcode/0.6.0',
      host: 'build-box-02',
      processName: 'jcode',
      pid: 7788,
      source: 'gateway',
    });
    store.recordRequest(acc.id, { inputTokens: 10, outputTokens: 5 }, {
      client: '__proto__',
      ip: '100.64.1.10',
      userAgent: 'evil',
      source: 'gateway',
    });

    await store.flush();

    const reloaded = new AgyAccountStore(file, () => now);
    const listed = reloaded.list().find((a) => a.id === acc.id);
    assert.equal(listed.stats.requests, 3);
    assert.equal(listed.stats.inputTokens, 160);
    assert.equal(listed.stats.outputTokens, 65);
    assert.deepEqual(Object.keys(listed.stats.byClient), ['jcode-workstation']);
    assert.equal(listed.stats.byClient['jcode-workstation'].requests, 2);
    assert.equal(listed.stats.byClient['jcode-workstation'].inputTokens, 150);
    assert.equal(listed.stats.byClient['jcode-workstation'].outputTokens, 60);
    assert.equal(listed.stats.byClient['jcode-workstation'].lastIp, '100.64.1.9');
    assert.equal(listed.stats.byClient['jcode-workstation'].userAgent, 'jcode/0.6.0');
    assert.equal(listed.stats.byClient['jcode-workstation'].host, 'build-box-02');
    assert.equal(listed.stats.byClient['jcode-workstation'].processName, 'jcode');
    assert.equal(listed.stats.byClient['jcode-workstation'].pid, 7788);
    assert.equal(listed.stats.byClient['jcode-workstation'].source, 'gateway');

    // Enforce 64-client cap; excess clients fold into (other)
    for (let i = 0; i < 70; i++) {
      reloaded.recordRequest(acc.id, { inputTokens: 1, outputTokens: 1 }, {
        client: `station-${i}`,
        ip: `10.0.0.${i + 1}`,
        userAgent: 'agent/1.0',
        source: 'gateway',
      });
    }
    await reloaded.flush();
    const capped = new AgyAccountStore(file, () => now).list().find((a) => a.id === acc.id);
    const keys = Object.keys(capped.stats.byClient);
    assert.equal(keys.length, 65); // 64 distinct + '(other)'
    assert.ok(capped.stats.byClient['(other)']);
    assert.equal(capped.stats.byClient['(other)'].requests, 7); // 1 initial + 70 = 71 -> 7 overflow
  } finally {
    await store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AGY credential relay records activeLeases with IP/UA without corrupting event health, and hides them from viewers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lease-'));
  const file = path.join(dir, 'agy.json');
  let now = 2_000_000;
  const store = new AgyAccountStore(file, () => ++now, { eventFlushMs: 10 });
  try {
    const acc = store.upsert(makeAgyToken('lease@example.com'));
    store.recordEvent({ accountId: acc.id, client: 'ws-a', model: 'gemini-4', outcome: 'success', status: 200, durationMs: 50 });

    const req = new EventEmitter();
    req.method = 'GET';
    req.url = '/agy/credential';
    req.socket = { remoteAddress: '127.0.0.1' };
    req.headers = {
      'x-forwarded-for': '100.64.9.15',
      'user-agent': 'Python-urllib/3.12',
      'x-agentlb-host': 'station-b-host',
      'x-agentlb-process': 'agylb',
      'x-agentlb-pid': '9001',
    };
    const res = captureRes();

    const handled = await handleAgyRoute(req, res, {
      normApiPath: '/agy/credential',
      auth: { ok: true, client: 'workstation-b', entry: { allowCredentialRelay: true } },
      clientKey: 'ck-test',
      store,
      trustedProxies: ['127.0.0.1/32'],
    });
    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().account.id, acc.id);

    const listed = store.list().find((a) => a.id === acc.id);
    assert.deepEqual(listed.usedBy, ['workstation-b']);
    assert.equal(listed.activeLeases.length, 1);
    assert.equal(listed.activeLeases[0].client, 'workstation-b');
    assert.equal(listed.activeLeases[0].ip, '100.64.9.15');
    assert.equal(listed.activeLeases[0].userAgent, 'Python-urllib/3.12');
    assert.equal(listed.activeLeases[0].host, 'station-b-host');
    assert.equal(listed.activeLeases[0].processName, 'agylb');
    assert.equal(listed.activeLeases[0].pid, 9001);

    // Credential relay must not overwrite the latest gateway health outcome.
    assert.equal(store.data.events.at(-1).outcome, 'success');

    // Viewer sanitizer must strip activeLeases, byClient, IPs, hostnames, processes, UAs, and events.
    const viewerPayload = sanitizeAgyForViewer({
      accounts: [listed],
      events: store.data.events,
      queue: [{ accountId: acc.id, active: 1, queued: 0, clients: ['workstation-b'] }],
    });
    const viewerJson = JSON.stringify(viewerPayload);
    assert.doesNotMatch(viewerJson, /workstation-b|station-b-host|9001|100\.64\.9\.15|Python-urllib|activeLeases/);
  } finally {
    await store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy strips X-AgentLB-Host/Process/Pid before forwarding upstream while recording them locally', async () => {
  let receivedUpstreamHeaders = null;
  const upstream = http.createServer((req, res) => {
    receivedUpstreamHeaders = { ...req.headers };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 12, output_tokens: 8 },
    }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const mgr = new AccountManager([{
    name: 'mock-claude',
    provider: 'anthropic',
    type: 'apikey',
    apiKey: 'sk-ant-test-key',
    upstream: upstreamUrl,
  }]);
  const proxy = createProxyServer(mgr, {
    proxy: {
      apiKey: 'admin-key',
      clientKeys: [{ name: 'ws-meta', key: 'ck-meta' }],
    },
  }, {});
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));

  try {
    const resp = await fetch(`http://127.0.0.1:${proxy.address().port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'ck-meta',
        'user-agent': 'claude-cli/2.1.280',
        'x-agentlb-host': 'dev-host-secret',
        'x-agentlb-process': 'claude',
        'x-agentlb-pid': '54321',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(resp.status, 200);
    await resp.json();

    assert.ok(receivedUpstreamHeaders);
    assert.equal(receivedUpstreamHeaders['x-agentlb-host'], undefined);
    assert.equal(receivedUpstreamHeaders['x-agentlb-process'], undefined);
    assert.equal(receivedUpstreamHeaders['x-agentlb-pid'], undefined);

    const acc = mgr.getStatus().accounts[0];
    assert.equal(acc.usage.byClient['ws-meta'].host, 'dev-host-secret');
    assert.equal(acc.usage.byClient['ws-meta'].processName, 'claude');
    assert.equal(acc.usage.byClient['ws-meta'].pid, 54321);
    assert.equal(acc.usage.recent[0].host, 'dev-host-secret');
    assert.equal(acc.usage.recent[0].processName, 'claude');
    assert.equal(acc.usage.recent[0].pid, 54321);
  } finally {
    proxy.healthChecker?.stop?.();
    proxy.closeAllConnections?.();
    upstream.closeAllConnections?.();
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('relayStream strips X-AgentLB-Host/Process/Pid before relaying upstream', async () => {
  let receivedHeaders = null;
  const upstream = http.createServer((req, res) => {
    receivedHeaders = { ...req.headers };
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const relayServer = http.createServer((req, res) => {
    relayStream(req, res, upstreamUrl, null, {});
  });
  await new Promise((r) => relayServer.listen(0, '127.0.0.1', r));

  try {
    const resp = await fetch(`http://127.0.0.1:${relayServer.address().port}/v1/test`, {
      headers: {
        'x-api-key': 'ck-secret',
        'x-agentlb-host': 'relay-host',
        'x-agentlb-process': 'relay-proc',
        'x-agentlb-pid': '999',
        'x-custom-pass': 'keep-me',
      },
    });
    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), 'ok');
    assert.ok(receivedHeaders);
    assert.equal(receivedHeaders['x-api-key'], undefined);
    assert.equal(receivedHeaders['x-agentlb-host'], undefined);
    assert.equal(receivedHeaders['x-agentlb-process'], undefined);
    assert.equal(receivedHeaders['x-agentlb-pid'], undefined);
    assert.equal(receivedHeaders['x-custom-pass'], 'keep-me');
  } finally {
    relayServer.closeAllConnections?.();
    upstream.closeAllConnections?.();
    await new Promise((r) => relayServer.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('HostResolver caches PTR short hostnames, deduplicates inflight lookups, and skips loopback', async () => {
  let calls = 0;
  let now = 10_000;
  const resolver = new HostResolver({
    now: () => now,
    positiveTtlMs: 60_000,
    negativeTtlMs: 10_000,
    reverseFn: async (ip) => {
      calls++;
      if (ip === '100.64.20.30') return ['workstation-alpha.tail9999.ts.net.'];
      throw Object.assign(new Error('NXDOMAIN'), { code: 'ENOTFOUND' });
    },
  });

  assert.equal(shortHostFromPtr('node-1.internal.'), 'node-1');
  assert.equal(shortHostFromPtr('12345.in-addr.arpa'), null);
  assert.equal(await resolver.resolve('127.0.0.1'), null);
  assert.equal(calls, 0);

  // Concurrent lookups deduplicate to a single PTR call
  const [a, b] = await Promise.all([
    resolver.resolve('::ffff:100.64.20.30'),
    resolver.resolve('100.64.20.30'),
  ]);
  assert.equal(a, 'workstation-alpha');
  assert.equal(b, 'workstation-alpha');
  assert.equal(calls, 1);

  // Subsequent lookup hits cache
  assert.equal(resolver.lookup('100.64.20.30'), 'workstation-alpha');
  assert.equal(calls, 1);

  // Negative lookup is cached cleanly
  assert.equal(await resolver.resolve('100.64.20.99'), null);
  assert.equal(calls, 2);
  assert.equal(resolver.lookup('100.64.20.99'), null);
  assert.equal(calls, 2);
});

test('AccountBurnTracker computes rolling 5-minute rates and expires stale buckets', () => {
  let now = 1_000_000;
  const tracker = new AccountBurnTracker({ now: () => now });
  tracker.record('acc-1', 'ws-a', { requests: 10, tokens: 50_000 });
  now += 60_000;
  tracker.record('acc-1', 'ws-a', { requests: 20, tokens: 150_000 });

  const rates = tracker.ratesForAccount('acc-1', now);
  assert.equal(rates['ws-a'].requests5m, 30);
  assert.equal(rates['ws-a'].tokens5m, 200_000);
  assert.equal(rates['ws-a'].reqPerMin, 15);
  assert.equal(rates['ws-a'].tokPerMin, 100_000);

  // After >5m of silence, buckets expire
  now += 6 * 60_000;
  assert.deepEqual(tracker.ratesForAccount('acc-1', now), {});
});

test('AGY tracks per-source splits under one client key, per-model stats, burnRate, event tokens/summary, and PTR enrichment', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-insights-'));
  const file = path.join(dir, 'agy.json');
  let now = 5_000_000;
  const store = new AgyAccountStore(file, () => ++now, { eventFlushMs: 10 });
  const resolver = new HostResolver({
    now: () => now,
    reverseFn: async (ip) => (ip === '100.64.55.10' ? ['node-west.tail1234.ts.net.'] : []),
  });
  await resolver.resolve('100.64.55.10');

  try {
    const acc = store.upsert(makeAgyToken('insights@example.com'));
    store.recordRequest(acc.id, { inputTokens: 1000, outputTokens: 200 }, {
      client: 'shared-station',
      model: 'gemini-4-hydrogen-high',
      ip: '100.64.55.10',
      userAgent: 'OpenAI/Python 1.99',
      source: 'gateway',
    });
    store.recordRequest(acc.id, { inputTokens: 300, outputTokens: 100 }, {
      client: 'shared-station',
      model: 'gemini-4-carbon-low',
      ip: '100.64.55.10',
      userAgent: 'jcode/0.7.0',
      processName: 'jcode',
      pid: 2222,
      source: 'gateway',
    });
    store.recordEvent({
      accountId: acc.id,
      client: 'shared-station',
      model: 'gemini-4-hydrogen-high',
      outcome: 'success',
      status: 200,
      durationMs: 4200,
      inputTokens: 1000,
      outputTokens: 200,
      ip: '100.64.55.10',
      userAgent: 'OpenAI/Python 1.99',
      summary: 'Analyze quarterly invoice batch',
      source: 'gateway',
    }, { defer: true });

    await store.flush();

    const reloaded = new AgyAccountStore(file, () => now);
    const listed = reloaded.list().find((a) => a.id === acc.id);
    assert.equal(Object.keys(listed.stats.byClient['shared-station'].sources).length, 2);
    assert.equal(listed.stats.byModel['gemini-4-hydrogen-high'].requests, 1);
    assert.equal(listed.stats.byModel['gemini-4-hydrogen-high'].inputTokens, 1000);
    assert.equal(listed.stats.byModel['gemini-4-carbon-low'].requests, 1);
    assert.equal(reloaded.data.events.at(-1).inputTokens, 1000);
    assert.equal(reloaded.data.events.at(-1).outputTokens, 200);
    assert.equal(reloaded.data.events.at(-1).summary, 'Analyze quarterly invoice batch');

    // Live burnRate on in-memory store
    const liveListed = store.list().find((a) => a.id === acc.id);
    assert.equal(liveListed.burnRate['shared-station'].requests5m, 2);
    assert.equal(liveListed.burnRate['shared-station'].tokens5m, 1600);

    // /api/agy/accounts lazily enriches missing host via HostResolver
    const req = new EventEmitter();
    req.method = 'GET';
    req.url = '/api/agy/accounts';
    req.headers = {};
    const res = captureRes();
    await handleAgyRoute(req, res, {
      normApiPath: '/api/agy/accounts',
      auth: { ok: true, primary: true },
      isAdmin: true,
      store,
      hostResolver: resolver,
    });
    const body = res.json();
    const apiAcc = body.accounts.find((a) => a.id === acc.id);
    assert.equal(apiAcc.stats.byClient['shared-station'].host, 'node-west');
    assert.equal(body.events.at(-1).host, 'node-west');

    // Viewer sanitizer still strips burnRate, byModel, sources, summary, and hostnames
    const viewerPayload = sanitizeAgyForViewer(body);
    const viewerJson = JSON.stringify(viewerPayload);
    assert.doesNotMatch(viewerJson, /node-west|shared-station|Analyze quarterly|burnRate|byModel/);
  } finally {
    await store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
