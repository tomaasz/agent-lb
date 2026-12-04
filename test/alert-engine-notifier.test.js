import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';

import { startEventLoopMonitor } from '../src/event-loop-monitor.js';
import {
  FORBIDDEN_WEBHOOK,
  forbiddenWebhookIpReason,
  validateWebhookUrl,
  createWebhookLookup,
  sendGuardedWebhook,
} from '../src/egress-guard.js';
import { ProxyMetrics } from '../src/metrics.js';
import { DEFAULT_ALERT_THRESHOLDS, AlertEngine } from '../src/alert-engine.js';
import {
  DEFAULT_ALERTS_CONFIG,
  validateAlertsConfig,
  redactAlertConfig,
  redactAlertsConfig,
  mergeAlertConfigSecrets,
  AlertNotifier,
} from '../src/alert-notifier.js';
import { generateCertChain } from '../src/x509.js';
import { maskSecret } from '../src/access-control.js';

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

function startHttpsServer(t, { cert, key }, handler) {
  return new Promise((resolve) => {
    const server = https.createServer({ cert, key }, handler);
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        server.closeAllConnections?.();
        return new Promise((done) => server.close(done));
      });
      resolve({ server, port: server.address().port });
    });
  });
}

function startStarttlsSmtpServer(t, { cert, key, expectedUser = null, expectedPass = null } = {}) {
  const messages = [];
  let tlsUpgraded = false;

  return new Promise((resolve) => {
    const server = net.createServer((initialSock) => {
      let sock = initialSock;
      let secured = false;
      let inData = false;
      let dataBuf = '';
      let lineBuf = '';
      let current = { from: null, to: [], data: '' };

      sock.on('error', () => {});
      const write = (line) => {
        if (!sock.destroyed) sock.write(`${line}\r\n`);
      };

      const processLine = (line) => {
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO ')) {
          write('250-localhost mock SMTP');
          if (!secured) write('250-STARTTLS');
          if (secured && expectedUser) write('250-AUTH PLAIN');
          write('250 OK');
          return;
        }
        if (upper === 'STARTTLS' && !secured) {
          write('220 Ready for TLS');
          sock.removeListener('data', onData);
          const tlsSock = new tls.TLSSocket(sock, { isServer: true, cert, key });
          tlsSock.on('error', () => {});
          sock = tlsSock;
          secured = true;
          tlsUpgraded = true;
          tlsSock.on('data', onData);
          return;
        }
        if (upper.startsWith('AUTH PLAIN ')) {
          const decoded = Buffer.from(line.slice(11).trim(), 'base64').toString('utf8');
          const [, user, pass] = decoded.split('\0');
          if (user === expectedUser && pass === expectedPass) write('235 Auth OK');
          else write('535 Auth failed');
          return;
        }
        if (upper.startsWith('MAIL FROM:')) {
          current.from = line.slice(10).trim();
          write('250 OK');
          return;
        }
        if (upper.startsWith('RCPT TO:')) {
          current.to.push(line.slice(8).trim());
          write('250 OK');
          return;
        }
        if (upper === 'DATA') {
          inData = true;
          write('354 Send data');
          return;
        }
        if (upper === 'QUIT') {
          write('221 Bye');
          sock.end();
          return;
        }
        write('500 Unknown command');
      };

      const onData = (chunk) => {
        const text = chunk.toString('utf8');
        if (inData) {
          dataBuf += text;
          const idx = dataBuf.indexOf('\r\n.\r\n');
          if (idx !== -1) {
            inData = false;
            current.data = dataBuf.slice(0, idx).replace(/(^|\r\n)\.\./g, '$1.');
            messages.push({ ...current, to: [...current.to] });
            current = { from: null, to: [], data: '' };
            dataBuf = '';
            write('250 Queued');
          }
          return;
        }
        lineBuf += text;
        let idx;
        while ((idx = lineBuf.indexOf('\r\n')) !== -1) {
          const line = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 2);
          processLine(line);
          if (inData && lineBuf.length > 0) {
            const rest = lineBuf;
            lineBuf = '';
            onData(Buffer.from(rest, 'utf8'));
            break;
          }
        }
      };

      sock.on('data', onData);
      write('220 localhost ESMTP');
    });

    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => server.close(done)));
      resolve({
        port: server.address().port,
        messages,
        wasTlsUpgraded: () => tlsUpgraded,
      });
    });
  });
}

// ── 1. Event-loop monitor rolling window ──────────────────────

test('event-loop monitor tracks 60-sample Float64Array rolling p95/p99 and recovers after early spike', () => {
  let clock = 0;
  let tickFn = null;
  let unrefCalled = false;
  let cancelled = false;
  const logs = [];

  const monitor = startEventLoopMonitor({
    intervalMs: 1000,
    warnLagMs: 500,
    warnCooldownMs: 30_000,
    now: () => clock,
    schedule: (fn) => {
      tickFn = fn;
      return { unref: () => { unrefCalled = true; } };
    },
    cancel: () => { cancelled = true; },
    log: (msg) => logs.push(msg),
  });

  assert.equal(unrefCalled, true);
  assert.deepEqual(monitor.status(), {
    lastLagMs: 0,
    maxLagMs: 0,
    stallCount: 0,
    lastStallAt: null,
    warnLagMs: 500,
    p95LagMs: 0,
    p99LagMs: 0,
    windowSamples: 0,
  });

  // Early 1500ms spike
  clock = 2500; // expectedAt was 1000 -> lag 1500
  tickFn();
  const afterSpike = monitor.status();
  assert.equal(afterSpike.lastLagMs, 1500);
  assert.equal(afterSpike.maxLagMs, 1500);
  assert.equal(afterSpike.p95LagMs, 1500);
  assert.equal(afterSpike.p99LagMs, 1500);
  assert.equal(afterSpike.windowSamples, 1);
  assert.equal(afterSpike.stallCount, 1);
  assert.ok(afterSpike.lastStallAt);
  assert.equal(logs.length, 1);

  // Second spike inside cooldown suppresses duplicate log
  clock += 1600; // lag 600
  tickFn();
  assert.equal(monitor.status().stallCount, 2);
  assert.equal(logs.length, 1);

  // 60 healthy 10ms ticks evict both spikes from the rolling 60-sample window
  for (let i = 0; i < 60; i += 1) {
    clock += 1010;
    tickFn();
  }
  const recovered = monitor.status();
  assert.equal(recovered.maxLagMs, 1500);
  assert.equal(recovered.lastLagMs, 10);
  assert.equal(recovered.p95LagMs, 10);
  assert.equal(recovered.p99LagMs, 10);
  assert.equal(recovered.windowSamples, 60);

  monitor.stop();
  assert.equal(cancelled, true);
});

// ── 2. Webhook SSRF Guard (src/egress-guard.js) ───────────────

test('forbiddenWebhookIpReason classifies private, loopback, link-local, CGNAT, reserved, multicast, ULA, mapped, NAT64, invalid, and public IPs', () => {
  const blocked = [
    ['not-an-ip', 'invalid-ip'],
    ['', 'invalid-ip'],
    [null, 'invalid-ip'],
    ['127.0.0.1', 'loopback'],
    ['0.0.0.0', 'unspecified'],
    ['169.254.169.254', 'link-local'],
    ['10.0.0.1', 'private-rfc1918'],
    ['172.16.0.1', 'private-rfc1918'],
    ['172.31.255.254', 'private-rfc1918'],
    ['192.168.1.1', 'private-rfc1918'],
    ['100.64.0.1', 'cgnat-tailnet'],
    ['100.127.255.254', 'cgnat-tailnet'],
    ['192.0.0.1', 'reserved'],
    ['192.0.2.1', 'reserved'],
    ['198.18.0.1', 'reserved'],
    ['198.51.100.1', 'reserved'],
    ['203.0.113.1', 'reserved'],
    ['224.0.0.1', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['::1', 'loopback'],
    ['::', 'unspecified'],
    ['fe80::1', 'link-local'],
    ['fe80::1%eth0', 'link-local'],
    ['fc00::1', 'unique-local'],
    ['fd12::1', 'unique-local'],
    ['ff02::1', 'multicast'],
    ['fec0::1', 'site-local'],
    ['::ffff:10.0.0.1', 'private-rfc1918'],
    ['::ffff:127.0.0.1', 'loopback'],
    ['::10.0.0.1', 'private-rfc1918'],
    ['64:ff9b::10.0.0.1', 'private-rfc1918'],
    ['64:ff9b::169.254.169.254', 'link-local'],
  ];

  for (const [ip, expected] of blocked) {
    assert.equal(forbiddenWebhookIpReason(ip), expected, `expected ${ip} -> ${expected}`);
  }

  const allowed = [
    '1.1.1.1',
    '8.8.8.8',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '2606:4700:4700::1111',
    '2001:4860:4860:0:0:0:0:8888',
    '::ffff:1.1.1.1',
    '64:ff9b::1.1.1.1',
  ];
  for (const ip of allowed) {
    assert.equal(forbiddenWebhookIpReason(ip), null, `expected public IP ${ip} to be allowed`);
  }
});

test('validateWebhookUrl enforces HTTPS-only, rejects credentials/local/private/malformed URLs, and supports test loopback flag', () => {
  const rejected = [
    null,
    '',
    `https://example.com/${'a'.repeat(2100)}`,
    'https://example.com/hook\r\nX-Inject: 1',
    'https://example.com/has space',
    'not a url',
    'http://hooks.example.com/notify',
    'file:///etc/passwd',
    'https://user:pass@hooks.example.com/notify',
    'https://localhost/hook',
    'https://api.localhost/hook',
    'https://printer.local/hook',
    'https://metadata.internal/hook',
    'https://127.0.0.1/hook',
    'https://10.0.0.5/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://[fc00::1]/hook',
    'https://[::1]/hook',
  ];

  for (const url of rejected) {
    assert.throws(
      () => validateWebhookUrl(url),
      (err) => err?.code === FORBIDDEN_WEBHOOK,
      `expected rejection for ${String(url).slice(0, 60)}`,
    );
  }

  const ok = validateWebhookUrl('https://hooks.example.com:8443/alerts?env=prod');
  assert.deepEqual(ok, {
    url: 'https://hooks.example.com:8443/alerts?env=prod',
    hostname: 'hooks.example.com',
    port: 8443,
    path: '/alerts?env=prod',
    search: '?env=prod',
  });

  const defaultPort = validateWebhookUrl('https://hooks.example.com/alerts');
  assert.equal(defaultPort.port, 443);

  // Test loopback flag allows localhost and 127.0.0.1 ONLY (still refuses private/link-local/subdomains)
  assert.equal(validateWebhookUrl('https://localhost:9443/hook', { allowLoopbackForTests: true }).hostname, 'localhost');
  assert.equal(validateWebhookUrl('https://127.0.0.1:9443/hook', { allowLoopbackForTests: true }).hostname, '127.0.0.1');
  assert.throws(
    () => validateWebhookUrl('https://10.0.0.1/hook', { allowLoopbackForTests: true }),
    (err) => err?.code === FORBIDDEN_WEBHOOK,
  );
  assert.throws(
    () => validateWebhookUrl('https://sub.localhost/hook', { allowLoopbackForTests: true }),
    (err) => err?.code === FORBIDDEN_WEBHOOK,
  );
});

test('createWebhookLookup rejects dual-stack poisoning, empty DNS results, and propagates lookup modes cleanly', async () => {
  const dualStackLookup = createWebhookLookup({
    lookup: (_host, _opts, cb) => cb(null, [
      { address: '1.1.1.1', family: 4 },
      { address: 'fd00::1', family: 6 },
    ]),
  });

  await assert.rejects(
    () => new Promise((resolve, reject) => dualStackLookup('dual.example.com', (err, addr) => (err ? reject(err) : resolve(addr)))),
    (err) => err?.code === FORBIDDEN_WEBHOOK,
  );

  const emptyLookup = createWebhookLookup({
    lookup: (_host, _opts, cb) => cb(null, []),
  });
  await assert.rejects(
    () => new Promise((resolve, reject) => emptyLookup('empty.example.com', {}, (err, addr) => (err ? reject(err) : resolve(addr)))),
    (err) => err?.code === FORBIDDEN_WEBHOOK,
  );

  const errLookup = createWebhookLookup({
    lookup: (_host, _opts, cb) => cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })),
  });
  await assert.rejects(
    () => new Promise((resolve, reject) => errLookup('missing.example.com', {}, (err, addr) => (err ? reject(err) : resolve(addr)))),
    (err) => err?.code === 'ENOTFOUND',
  );

  // Single string form and { all: true } / { all: false }
  const publicStringLookup = createWebhookLookup({
    lookup: (_host, _opts, cb) => cb(null, '1.1.1.1'),
  });
  const single = await new Promise((resolve, reject) => {
    publicStringLookup('pub.example.com', (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam })));
  });
  assert.deepEqual(single, { addr: '1.1.1.1', fam: 4 });

  const allList = await new Promise((resolve, reject) => {
    publicStringLookup('pub.example.com', { all: true }, (err, list) => (err ? reject(err) : resolve(list)));
  });
  assert.deepEqual(allList, [{ address: '1.1.1.1', family: 4 }]);
});

test('sendGuardedWebhook delivers signed HTTPS POST, refuses 3xx redirects, caps 4KB body, enforces TLS/timeout, and scrubs secrets', async (t) => {
  const certs = generateCertChain('localhost');
  let receivedHeaders = null;
  let receivedBody = null;
  let secretEndpointHits = 0;

  const { port } = await startHttpsServer(t, { cert: certs.leafCertPem, key: certs.leafKeyPem }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url.startsWith('/ok')) {
        receivedHeaders = req.headers;
        receivedBody = raw;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: true }));
      } else if (req.url.startsWith('/redirect')) {
        res.writeHead(302, { Location: `https://localhost:${port}/secret` });
        res.end('redirecting');
      } else if (req.url.startsWith('/secret')) {
        secretEndpointHits += 1;
        res.writeHead(200);
        res.end('must never be reached');
      } else if (req.url.startsWith('/large')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('X'.repeat(16_384));
      } else if (req.url.startsWith('/fail500')) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('internal error');
      } else if (req.url.startsWith('/slow')) {
        // Leave open until client timeout aborts
      }
    });
  });

  const loopbackDns = (_host, _opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
  const signingSecret = 'super-webhook-signing-secret-999';
  const payload = { event: 'agentlb.alert', id: 'open_circuit_breakers', firing: true };

  // 200 OK + HMAC-SHA256 verification + custom header
  const okRes = await sendGuardedWebhook(`https://localhost:${port}/ok`, payload, {
    headers: { 'X-Custom-Source': 'unit-test' },
    secret: signingSecret,
    ca: certs.caCertPem,
    lookup: loopbackDns,
    allowLoopbackForTests: true,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.truncated, false);
  assert.equal(receivedHeaders['x-custom-source'], 'unit-test');
  const expectedSig = `sha256=${createHmac('sha256', signingSecret).update(Buffer.from(receivedBody, 'utf8')).digest('hex')}`;
  assert.equal(receivedHeaders['x-agentlb-signature'], expectedSig);

  // Header validation rejects CRLF, non-string, and hop-by-hop headers
  await assert.rejects(
    () => sendGuardedWebhook(`https://localhost:${port}/ok`, payload, {
      headers: { 'X-Bad': 'a\r\nb' },
      ca: certs.caCertPem,
      lookup: loopbackDns,
      allowLoopbackForTests: true,
    }),
    /CR, LF, or NUL/,
  );
  await assert.rejects(
    () => sendGuardedWebhook(`https://localhost:${port}/ok`, payload, {
      headers: { Host: 'evil.com' },
      ca: certs.caCertPem,
      lookup: loopbackDns,
      allowLoopbackForTests: true,
    }),
    /Forbidden webhook header/,
  );
  await assert.rejects(
    () => sendGuardedWebhook(`https://localhost:${port}/ok`, payload, {
      headers: { 'X-Num': 123 },
      ca: certs.caCertPem,
      lookup: loopbackDns,
      allowLoopbackForTests: true,
    }),
    /non-empty strings/,
  );

  // Explicit 302 redirect refusal (never follows Location)
  const redirRes = await sendGuardedWebhook(`https://localhost:${port}/redirect`, payload, {
    ca: certs.caCertPem,
    lookup: loopbackDns,
    allowLoopbackForTests: true,
  });
  assert.equal(redirRes.ok, false);
  assert.equal(redirRes.status, 302);
  assert.match(redirRes.error, /redirect refused/i);
  assert.equal(secretEndpointHits, 0);

  // > 4 KB response cap
  const largeRes = await sendGuardedWebhook(`https://localhost:${port}/large`, payload, {
    ca: certs.caCertPem,
    lookup: loopbackDns,
    allowLoopbackForTests: true,
  });
  assert.equal(largeRes.ok, true);
  assert.equal(largeRes.truncated, true);
  assert.equal(Buffer.byteLength(largeRes.body, 'utf8'), 4096);

  // 500 error handling
  const failRes = await sendGuardedWebhook(`https://localhost:${port}/fail500?token=top-secret-query`, payload, {
    secret: signingSecret,
    ca: certs.caCertPem,
    lookup: loopbackDns,
    allowLoopbackForTests: true,
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.status, 500);
  assert.ok(!failRes.error.includes('top-secret-query'));
  assert.ok(!failRes.error.includes(signingSecret));

  // Timeout abort
  const slowRes = await sendGuardedWebhook(`https://localhost:${port}/slow`, payload, {
    timeoutMs: 80,
    ca: certs.caCertPem,
    lookup: loopbackDns,
    allowLoopbackForTests: true,
  });
  assert.equal(slowRes.ok, false);
  assert.equal(slowRes.status, 0);
  assert.match(slowRes.error, /timed out/i);

  // Strict TLS verification (no matching CA rejects self-signed cert)
  const tlsFail = await sendGuardedWebhook(`https://localhost:${port}/ok`, payload, {
    lookup: loopbackDns,
    allowLoopbackForTests: true,
  });
  assert.equal(tlsFail.ok, false);
  assert.equal(tlsFail.status, 0);

  // DNS-rebinding refusal scrubs secret & query string from error message
  const dnsBlock = await sendGuardedWebhook(
    `https://rebind.example.com:${port}/ok?token=query-secret-123`,
    payload,
    {
      secret: signingSecret,
      lookup: (_host, _opts, cb) => cb(new Error(`failed ${signingSecret} ?token=query-secret-123`)),
    },
  );
  assert.equal(dnsBlock.ok, false);
  assert.ok(!dnsBlock.error.includes(signingSecret));
  assert.ok(!dnsBlock.error.includes('query-secret-123'));
  assert.match(dnsBlock.error, /\[REDACTED\]/);
});

// ── 3. Structured 8-rule AlertEngine & Prometheus render ──────

test('AlertEngine evaluates all 8 rules, preserves alerts[0] legacy compat, tracks since transitions, stays AGY passive, and leaks zero secrets', () => {
  let nowMs = Date.parse('2026-11-30T12:00:00.000Z');
  const metrics = new ProxyMetrics();

  let ensureAgyCalled = false;
  let agyState = null; // starts uninitialized!
  let loopStatus = { lastLagMs: 5, p95LagMs: 8, p99LagMs: 12, maxLagMs: 4500, stallCount: 1, lastStallAt: null };

  const oauthAccessSecret = 'sk-ant-oat01-SUPER-SECRET-ACCESS-TOKEN';
  const oauthRefreshSecret = 'sk-ant-ort01-SUPER-SECRET-REFRESH-TOKEN';
  const clientApiKeySecret = 'agylb-client-SUPER-SECRET-API-KEY-999';

  const accounts = [
    {
      id: 'acct-1',
      name: 'claude-primary',
      provider: 'anthropic',
      type: 'oauth',
      accessToken: oauthAccessSecret,
      refreshToken: oauthRefreshSecret,
      expiresAt: nowMs + 7200_000, // healthy (2h)
    },
    {
      id: 'acct-2',
      name: 'claude-backup',
      provider: 'anthropic',
      type: 'oauth',
      accessToken: oauthAccessSecret,
      refreshToken: null,
      expiresAt: Math.floor((nowMs + 48 * 3600_000) / 1000), // seconds format, healthy (48h)
    },
    {
      id: 'acct-disabled',
      name: 'disabled-one',
      provider: 'anthropic',
      type: 'oauth',
      disabled: true,
      expiresAt: nowMs - 10_000,
    },
  ];

  const cbMap = new Map();
  const quotaMap = new Map([['acct-1', 0.25], ['acct-2', 0.30]]);
  const latencyMap = new Map();

  const accountManager = {
    accounts,
    circuitBreaker: {
      statusForAccount: (key) => cbMap.get(key) || { state: 'closed', openFamilies: [], byFamily: {} },
    },
    effectiveQuotaUtilizationReadOnly: (acct) => quotaMap.get(acct.id) ?? null,
    latencyTracker: {
      accountSummary: (key) => latencyMap.get(key) || { byFamily: {} },
    },
  };

  const config = {
    proxy: {
      clientKeys: [
        { name: 'laptop-key', key: clientApiKeySecret, expiresAt: new Date(nowMs + 30 * 86400_000).toISOString() },
        { name: 'bad-date-key', key: 'agylb-ignored-secret', expiresAt: 'not-a-date' },
      ],
    },
  };

  const engine = new AlertEngine({
    getMetrics: () => metrics,
    getAccountManager: () => accountManager,
    getConfig: () => config,
    getEventLoopStatus: () => loopStatus,
    getAgyReadOnly: () => agyState,
    now: () => nowMs,
  });

  // Baseline: all 8 alerts calm (even though boot maxLagMs is 4500ms!)
  const baseline = engine.evaluate();
  assert.equal(baseline.length, 8);
  assert.deepEqual(baseline.map((a) => a.name), [
    'high_error_rate',
    'open_circuit_breakers',
    'pool_quota_high',
    'ttft_spike',
    'event_loop_lag',
    'agy_queue_saturation',
    'expiring_oauth_tokens',
    'expiring_client_keys',
  ]);
  for (const alert of baseline) {
    assert.equal(alert.firing, false, `${alert.name} should not fire in baseline`);
    assert.equal(alert.since, null);
  }
  assert.equal(baseline[0].requests, 0);
  assert.equal(baseline[0].failures, 0);
  assert.equal(baseline[0].windowSeconds, 300);
  assert.equal(baseline[5].details.initialized, false);
  assert.equal(ensureAgyCalled, false);

  // Trigger ALL 8 alerts simultaneously
  for (let i = 0; i < 20; i += 1) {
    const res = new EventEmitter();
    res.statusCode = i < 4 ? 503 : 200;
    res.writableFinished = true;
    metrics.start(res);
    res.emit('finish');
  }
  cbMap.set('acct-1', { state: 'open', openFamilies: ['sonnet'] });
  cbMap.set('acct-2', { state: 'half-open', openFamilies: [] });
  quotaMap.set('acct-1', 0.92);
  quotaMap.set('acct-2', 0.89); // avg 0.905 >= 0.90 -> warning
  latencyMap.set('acct-1', {
    byFamily: {
      staleFam: { samples: 10, p95TtftMs: 99_000, ewmaTtftMs: 99_000, stale: true },
      fewSamples: { samples: 2, p95TtftMs: 99_000, ewmaTtftMs: 99_000, stale: false },
      sonnet: { samples: 5, p95TtftMs: 18_000, ewmaTtftMs: 12_000, stale: false },
    },
  });
  loopStatus = { lastLagMs: 20, p95LagMs: 100, p99LagMs: 650, maxLagMs: 4500, stallCount: 3, lastStallAt: '2026-11-30T12:00:00.000Z' };
  agyState = {
    pool: { queued: 8, maxQueued: 10 },
    store: {
      list: () => [
        { id: 'agy-1', enabled: true, quotaUntil: null, health: { ok: true } },
        { id: 'agy-2', enabled: true, quotaUntil: nowMs + 60_000, health: { ok: true } },
        { id: 'agy-3', enabled: false, quotaUntil: null, health: { ok: false } },
      ],
    },
  };
  accounts[0].expiresAt = nowMs + 1800_000; // 30m (< 1h warn)
  accounts[1].expiresAt = Math.floor((nowMs + 12 * 3600_000) / 1000); // 12h with no refresh token -> warning
  config.proxy.clientKeys[0].expiresAt = new Date(nowMs + 2 * 86400_000).toISOString(); // 2d (< 7d warn)

  const firingAlerts = engine.evaluate(nowMs);
  for (const alert of firingAlerts) {
    assert.equal(alert.firing, true, `${alert.name} should fire`);
    assert.equal(alert.since, '2026-11-30T12:00:00.000Z');
  }
  assert.equal(firingAlerts[0].severity, 'critical');
  assert.equal(firingAlerts[0].requests, 20);
  assert.equal(firingAlerts[0].failures, 4);
  assert.equal(firingAlerts[1].severity, 'warning');
  assert.equal(firingAlerts[1].details.openCount, 1);
  assert.equal(firingAlerts[1].details.halfOpenCount, 1);
  assert.equal(firingAlerts[2].severity, 'warning');
  assert.equal(firingAlerts[3].severity, 'warning');
  assert.equal(firingAlerts[3].details.affected.length, 1);
  assert.equal(firingAlerts[4].severity, 'warning');
  assert.equal(firingAlerts[5].severity, 'warning');
  assert.equal(firingAlerts[5].details.initialized, true);
  assert.equal(firingAlerts[5].details.quotaBlockedAccounts, 1);
  assert.equal(firingAlerts[6].severity, 'warning');
  assert.equal(firingAlerts[6].details.count, 2);
  assert.equal(firingAlerts[7].severity, 'warning');
  assert.equal(firingAlerts[7].details.count, 1);

  // Zero secrets in serialized alerts output
  const serialized = JSON.stringify(firingAlerts);
  assert.ok(!serialized.includes(oauthAccessSecret));
  assert.ok(!serialized.includes(oauthRefreshSecret));
  assert.ok(!serialized.includes(clientApiKeySecret));

  // Verify Prometheus unified render + label escaping + standalone render compatibility
  const promUnified = metrics.render({ alerts: firingAlerts });
  for (const alert of firingAlerts) {
    assert.match(promUnified, new RegExp(`agentlb_alert\\{name="${alert.name}"\\} 1`));
  }
  const promEscaped = metrics.render({ alerts: [{ name: 'weird"name\\x', firing: true }] });
  assert.match(promEscaped, /agentlb_alert\{name="weird\\"name\\\\x"\} 1/);
  const promStandalone = metrics.render();
  assert.match(promStandalone, /agentlb_alert\{name="high_error_rate"\} 1/);
  assert.doesNotMatch(promStandalone, /open_circuit_breakers/);

  // Advance clock & escalate severities to critical while verifying `since` remains sticky
  const laterMs = nowMs + 60_000;
  cbMap.set('acct-2', { state: 'open', openFamilies: ['opus'] }); // all enabled anthropic open -> critical
  quotaMap.set('acct-1', 0.96);
  quotaMap.set('acct-2', 0.97); // min >= 0.95 -> critical
  latencyMap.set('acct-1', { byFamily: { sonnet: { samples: 5, p95TtftMs: 35_000, ewmaTtftMs: 25_000, stale: false } } });
  loopStatus = { lastLagMs: 2500, p95LagMs: 500, p99LagMs: 2500, maxLagMs: 4500, stallCount: 4, lastStallAt: '2026-11-30T12:01:00.000Z' };
  agyState = {
    pool: { queued: 0, maxQueued: 10 },
    store: {
      list: () => [{ id: 'agy-1', enabled: true, quotaUntil: null, health: { ok: false } }],
    },
  };
  accounts[0].expiresAt = laterMs - 5000; // expired -> critical
  config.proxy.clientKeys[0].expiresAt = laterMs - 1000; // expired -> critical

  const criticalAlerts = engine.evaluate(laterMs);
  for (let i = 1; i < 8; i += 1) {
    assert.equal(criticalAlerts[i].severity, 'critical', `${criticalAlerts[i].name} should escalate to critical`);
    assert.equal(criticalAlerts[i].since, '2026-11-30T12:00:00.000Z');
  }

  // Test configure() threshold overrides and direct getAgyQueueStats() path + recovery clearing `since`
  const updated = engine.configure({
    poolQuota: 0.99,
    ttftSpikeMs: 40_000,
    ttftMinSamples: 10,
    eventLoopLagMs: 5000,
    agyQueueSaturation: 0.9,
    oauthExpiryWarnSeconds: 100,
    clientKeyExpiryWarnSeconds: 100,
  });
  assert.equal(updated.poolQuota, 0.99);
  assert.equal(DEFAULT_ALERT_THRESHOLDS.poolQuota, 0.90);

  const directEngine = new AlertEngine({
    getAgyQueueStats: () => ({
      initialized: true,
      queued: 1,
      maxQueued: 10,
      enabledAccounts: 2,
      healthyAccounts: 2,
      quotaBlockedAccounts: 0,
      healthBlockedAccounts: 0,
    }),
  });
  assert.equal(directEngine.evaluate()[5].firing, false);
  const uninitDirect = new AlertEngine({ getAgyQueueStats: () => ({ initialized: false }) });
  assert.equal(uninitDirect.evaluate()[5].details.initialized, false);

  // Recover all alerts and confirm `since` resets to null
  for (const r of metrics.recent) r.at -= 400_000;
  cbMap.clear();
  quotaMap.set('acct-1', 0.1);
  quotaMap.set('acct-2', 0.1);
  latencyMap.clear();
  loopStatus = { lastLagMs: 5, p95LagMs: 5, p99LagMs: 5, maxLagMs: 4500, stallCount: 4, lastStallAt: null };
  agyState = null;
  accounts[0].expiresAt = laterMs + 99_999_000;
  accounts[1].expiresAt = laterMs + 99_999_000;
  config.proxy.clientKeys[0].expiresAt = laterMs + 99_999_000;
  const recovered = engine.evaluate(laterMs + 1000);
  for (const alert of recovered) {
    assert.equal(alert.firing, false, `${alert.name} should recover`);
    assert.equal(alert.since, null);
  }
});

// ── 4. Alerts config validation, redaction & secret merge ─────

test('validateAlertsConfig enforces fail-closed schema, prototype pollution, SMTP, and webhook SSRF checks', () => {
  assert.equal(validateAlertsConfig(undefined), null);
  assert.equal(validateAlertsConfig(null), null);
  assert.equal(DEFAULT_ALERTS_CONFIG.enabled, false);

  const valid = {
    enabled: true,
    cooldownSeconds: 600,
    evalIntervalSeconds: 15,
    thresholds: {
      poolQuota: 0.85,
      ttftSpikeMs: 10_000,
      ttftMinSamples: 4,
      eventLoopLagMs: 400,
      agyQueueSaturation: 0.8,
      oauthExpiryWarnSeconds: 1800,
      clientKeyExpiryWarnSeconds: 86_400,
    },
    smtp: {
      enabled: true,
      useWebAuthSmtp: false,
      host: 'smtp.example.com',
      port: 587,
      tls: 'starttls',
      from: 'AgentLB <alerts@example.com>',
      to: ['ops@example.com'],
      user: 'mailer',
      pass: 'secret-pass',
      timeoutMs: 8000,
      ehloDomain: 'agentlb.example.com',
    },
    webhooks: [
      {
        id: 'ops-slack',
        name: 'Ops Slack',
        enabled: true,
        url: 'https://hooks.example.com/services/T00/B00/XXX?token=abc',
        secret: 'whsec_1234567890',
        timeoutMs: 5000,
        minSeverity: 'warning',
        headers: { 'X-Env': 'prod', Authorization: 'Bearer tok-secret-1234' },
      },
    ],
  };
  assert.equal(validateAlertsConfig(valid), valid);

  const badCases = [
    [],
    'invalid',
    new Date(),
    JSON.parse('{"__proto__":{"polluted":true}}'),
    { constructor: {} },
    { unknownField: true },
    { enabled: 'yes' },
    { cooldownSeconds: -1 },
    { evalIntervalSeconds: 2 },
    { thresholds: { unknownThresh: 1 } },
    { thresholds: { poolQuota: 1.5 } },
    { thresholds: { ttftSpikeMs: 50 } },
    { smtp: { enabled: true, to: [] } },
    { smtp: { to: ['not-an-email'] } },
    { smtp: { to: new Array(11).fill('a@b.com') } },
    { smtp: { host: 'bad host' } },
    { smtp: { port: 70_000 } },
    { smtp: { tls: 'sslv3' } },
    { smtp: { from: 'bad-from' } },
    { smtp: { timeoutMs: 500 } },
    { smtp: { ehloDomain: 'bad domain' } },
    { smtp: { user: 'only-user' } },
    { smtp: { user: 'u\r\n', pass: 'p' } },
    { smtp: { user: 'u', pass: 'p\n' } },
    { webhooks: 'not-array' },
    { webhooks: [{ id: 'bad id!', url: 'https://hooks.example.com/a' }] },
    {
      webhooks: [
        { id: 'dup', url: 'https://hooks.example.com/a' },
        { id: 'dup', url: 'https://hooks.example.com/b' },
      ],
    },
    { webhooks: [{ id: 'w1', url: 'http://hooks.example.com/insecure' }] },
    { webhooks: [{ id: 'w1', url: 'https://10.0.0.1/private' }] },
    { webhooks: [{ id: 'w1', name: 'a'.repeat(81), url: 'https://hooks.example.com/a' }] },
    { webhooks: [{ id: 'w1', secret: 's'.repeat(513), url: 'https://hooks.example.com/a' }] },
    { webhooks: [{ id: 'w1', timeoutMs: 100, url: 'https://hooks.example.com/a' }] },
    { webhooks: [{ id: 'w1', minSeverity: 'urgent', url: 'https://hooks.example.com/a' }] },
    { webhooks: [{ id: 'w1', url: 'https://hooks.example.com/a', headers: { Host: 'evil' } }] },
    { webhooks: [{ id: 'w1', url: 'https://hooks.example.com/a', headers: { 'X-Bad': 'a\nb' } }] },
    {
      webhooks: [{
        id: 'w1',
        url: 'https://hooks.example.com/a',
        headers: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`X-H${i}`, 'v'])),
      }],
    },
  ];

  for (const bad of badCases) {
    assert.throws(() => validateAlertsConfig(bad), `expected validation error for ${JSON.stringify(bad).slice(0, 80)}`);
  }
});

test('redactAlertConfig masks secrets/headers/query params and mergeAlertConfigSecrets preserves or clears secrets cleanly', () => {
  assert.equal(redactAlertsConfig, redactAlertConfig);

  const original = {
    enabled: true,
    cooldownSeconds: 900,
    evalIntervalSeconds: 30,
    smtp: {
      enabled: true,
      useWebAuthSmtp: false,
      host: 'smtp.example.com',
      port: 587,
      tls: 'starttls',
      from: 'alerts@example.com',
      to: ['ops@example.com'],
      user: 'mailer',
      pass: 'super-secret-smtp-password',
    },
    webhooks: [
      {
        id: 'wh-1',
        name: 'Primary',
        enabled: true,
        url: 'https://hooks.example.com/path/abc?apiKey=secret123&team=ops',
        secret: 'whsec_verysecretvalue999',
        headers: {
          'X-Env': 'production',
          Authorization: 'Bearer my-super-secret-bearer',
          'X-Api-Key': 'key-secret-value-123',
        },
      },
    ],
  };

  const redacted = redactAlertConfig(original);
  assert.equal(redacted.smtp.hasPass, true);
  assert.equal(redacted.smtp.pass, maskSecret(original.smtp.pass));
  assert.ok(!JSON.stringify(redacted).includes('super-secret-smtp-password'));
  assert.equal(redacted.webhooks[0].hasSecret, true);
  assert.equal(redacted.webhooks[0].secret, maskSecret(original.webhooks[0].secret));
  assert.ok(!JSON.stringify(redacted).includes('whsec_verysecretvalue999'));
  assert.equal(redacted.webhooks[0].url, 'https://hooks.example.com/path/abc?apiKey=***&team=***');
  assert.equal(redacted.webhooks[0].headers['X-Env'], 'production');
  assert.equal(redacted.webhooks[0].headers.Authorization, maskSecret('Bearer my-super-secret-bearer'));
  assert.ok(!JSON.stringify(redacted).includes('my-super-secret-bearer'));
  assert.ok(!JSON.stringify(redacted).includes('secret123'));

  // Preserves omitted and masked secrets
  const preservedFromOmitted = mergeAlertConfigSecrets({
    enabled: true,
    smtp: { enabled: true, to: ['ops@example.com'], user: 'mailer' },
    webhooks: [{ id: 'wh-1', enabled: true, url: 'https://hooks.example.com/path/abc' }],
  }, original);
  assert.equal(preservedFromOmitted.smtp.pass, original.smtp.pass);
  assert.equal(preservedFromOmitted.webhooks[0].secret, original.webhooks[0].secret);

  const preservedFromRedacted = mergeAlertConfigSecrets(redacted, original);
  assert.equal(preservedFromRedacted.smtp.pass, original.smtp.pass);
  assert.equal(preservedFromRedacted.webhooks[0].secret, original.webhooks[0].secret);
  assert.equal(preservedFromRedacted.webhooks[0].headers.Authorization, original.webhooks[0].headers.Authorization);
  assert.equal('hasPass' in preservedFromRedacted.smtp, false);
  assert.equal('hasSecret' in preservedFromRedacted.webhooks[0], false);

  // Explicitly clearing secrets with null / ''
  const cleared = mergeAlertConfigSecrets({
    smtp: { enabled: false, pass: '' },
    webhooks: [{ id: 'wh-1', enabled: false, url: 'https://hooks.example.com/path/abc', secret: null }],
  }, original);
  assert.equal(cleared.smtp.pass, undefined);
  assert.equal(cleared.webhooks[0].secret, null);
});

// ── 5. AlertNotifier delivery, cooldown, queue, runtime toggle ─

test('AlertNotifier delivers via real STARTTLS SMTP & HTTPS webhook, enforces cooldown/dedup, runtime enable/disable, and sendTestAlert', async (t) => {
  const certs = generateCertChain('localhost');
  const webhookDeliveries = [];
  const webhookSecret = 'whsec_live_test_secret_12345';

  const { port: httpsPort } = await startHttpsServer(t, { cert: certs.leafCertPem, key: certs.leafKeyPem }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      webhookDeliveries.push({
        headers: req.headers,
        raw,
        json: JSON.parse(raw),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  const smtpServer = await startStarttlsSmtpServer(t, {
    cert: certs.leafCertPem,
    key: certs.leafKeyPem,
    expectedUser: 'alertbot',
    expectedPass: 'smtp-secret-pass-777',
  });

  let nowMs = Date.parse('2026-11-30T15:00:00.000Z');
  let firingState = {
    warningAlert: true,
    criticalAlert: true,
  };

  const mockEngine = {
    evaluate: () => [
      {
        id: 'event_loop_lag',
        name: 'event_loop_lag',
        severity: 'warning',
        firing: firingState.warningAlert,
        summary: 'Event loop lag elevated',
        i18nKey: 'alert.event_loop_lag',
        since: firingState.warningAlert ? new Date(nowMs).toISOString() : null,
        details: { p99LagMs: 700, accessToken: 'MUST_BE_STRIPPED', hasRefreshToken: true },
      },
      {
        id: 'high_error_rate',
        name: 'high_error_rate',
        severity: 'critical',
        firing: firingState.criticalAlert,
        summary: 'High error rate: 5/20',
        i18nKey: 'alert.high_error_rate',
        since: firingState.criticalAlert ? new Date(nowMs).toISOString() : null,
        details: { requests: 20, failures: 5 },
      },
    ],
  };

  const rootConfig = {
    proxy: {
      webAuth: {
        smtp: {
          host: 'localhost',
          port: smtpServer.port,
          tls: 'starttls',
          from: 'AgentLB <alerts@example.com>',
          user: 'alertbot',
          pass: 'smtp-secret-pass-777',
          ca: certs.caCertPem,
        },
      },
    },
  };

  const alertsConfig = {
    enabled: false,
    cooldownSeconds: 900,
    evalIntervalSeconds: 30,
    smtp: {
      enabled: true,
      useWebAuthSmtp: true,
      to: ['ops@example.com'],
    },
    webhooks: [
      {
        id: 'critical-only',
        enabled: true,
        url: `https://localhost:${httpsPort}/hook`,
        secret: webhookSecret,
        minSeverity: 'critical',
        ca: certs.caCertPem,
      },
    ],
  };

  const logs = [];
  const notifier = new AlertNotifier({
    alertEngine: mockEngine,
    config: rootConfig,
    alertsConfig,
    now: () => nowMs,
    log: (m) => logs.push(m),
    allowLoopbackForTests: true,
  });
  t.after(() => notifier.stop());

  // start() when enabled: false creates ZERO timers
  notifier.start();
  assert.equal(notifier.stats().running, false);
  assert.equal(notifier.pollAndNotify().enqueued, 0);

  // Runtime configure({ enabled: true }) arms timer immediately without restart
  notifier.configure({ ...alertsConfig, enabled: true });
  assert.equal(notifier.stats().running, true);
  assert.equal(notifier.stats().enabled, true);

  // First poll: SMTP receives both alerts (2 jobs); critical-only webhook receives only critical (1 job)
  const firstPoll = notifier.pollAndNotify(nowMs);
  assert.equal(firstPoll.evaluated, 2);
  assert.equal(firstPoll.enqueued, 3);

  await waitFor(() => smtpServer.messages.length === 2 && webhookDeliveries.length === 1);
  assert.equal(smtpServer.wasTlsUpgraded(), true);
  assert.equal(webhookDeliveries[0].json.id, 'high_error_rate');
  const expectedSig = `sha256=${createHmac('sha256', webhookSecret).update(Buffer.from(webhookDeliveries[0].raw, 'utf8')).digest('hex')}`;
  assert.equal(webhookDeliveries[0].headers['x-agentlb-signature'], expectedSig);
  const lagMail = smtpServer.messages.find((m) => m.data.includes('event_loop_lag'));
  assert.ok(lagMail, 'expected event_loop_lag email to be delivered');
  assert.ok(!lagMail.data.includes('MUST_BE_STRIPPED'));
  assert.ok(lagMail.data.includes('hasRefreshToken'));

  // Cooldown suppresses duplicates within 900s
  nowMs += 300_000;
  assert.equal(notifier.pollAndNotify(nowMs).enqueued, 0);

  // Clearing criticalAlert and re-triggering inside cooldown fires immediately!
  firingState.criticalAlert = false;
  assert.equal(notifier.pollAndNotify(nowMs).enqueued, 0);
  firingState.criticalAlert = true;
  nowMs += 10_000;
  assert.equal(notifier.pollAndNotify(nowMs).enqueued, 2); // SMTP + critical-only webhook
  await waitFor(() => smtpServer.messages.length === 3 && webhookDeliveries.length === 2);

  // After full cooldown elapses, still-firing alerts re-notify
  nowMs += 901_000;
  assert.equal(notifier.pollAndNotify(nowMs).enqueued, 3);
  await waitFor(() => smtpServer.messages.length === 5 && webhookDeliveries.length === 3);

  // sendTestAlert bypasses and does NOT mutate real alert cooldown map
  const cooldownBefore = notifier.stats().cooldownEntries;
  const testRes = await notifier.sendTestAlert({ channel: 'all' });
  assert.equal(testRes.ok, true);
  assert.equal(testRes.results.length, 2);
  assert.equal(notifier.stats().cooldownEntries, cooldownBefore);
  assert.equal(smtpServer.messages.length, 6);
  assert.equal(webhookDeliveries.length, 4);
  assert.equal(webhookDeliveries[3].json.event, 'agentlb.alert.test');

  const missingWh = await notifier.sendTestAlert({ channel: 'webhook', webhookId: 'nonexistent' });
  assert.equal(missingWh.ok, false);
  assert.match(missingWh.results[0].error, /not found/i);

  // Runtime disable disarms timer immediately
  notifier.configure({ ...alertsConfig, enabled: false });
  assert.equal(notifier.stats().running, false);
});

test('AlertNotifier bounded queue never blocks pollAndNotify, drops overflow cleanly, and isolates failing targets', async () => {
  let releasePending;
  const gate = new Promise((resolve) => { releasePending = resolve; });
  let webhookCalls = 0;

  const mockEngine = {
    evaluate: () => [
      { id: 'a1', name: 'a1', severity: 'critical', firing: true, summary: 's1', details: {} },
      { id: 'a2', name: 'a2', severity: 'critical', firing: true, summary: 's2', details: {} },
      { id: 'a3', name: 'a3', severity: 'critical', firing: true, summary: 's3', details: {} },
      { id: 'a4', name: 'a4', severity: 'critical', firing: true, summary: 's4', details: {} },
    ],
  };

  const logs = [];
  const notifier = new AlertNotifier({
    alertEngine: mockEngine,
    alertsConfig: {
      enabled: true,
      cooldownSeconds: 60,
      webhooks: [
        { id: 'slow-fail', enabled: true, url: 'https://hooks.example.com/slow', minSeverity: 'info' },
      ],
    },
    maxQueue: 1,
    maxConcurrency: 1,
    maxCooldownEntries: 2,
    sendWebhook: async () => {
      webhookCalls += 1;
      await gate;
      if (webhookCalls === 1) throw new Error('network boom');
      return { ok: false, status: 502, error: 'bad gateway' };
    },
    log: (msg) => logs.push(msg),
  });

  // pollAndNotify returns synchronously while slow targets are still pending!
  const started = Date.now();
  const res = notifier.pollAndNotify();
  assert.ok(Date.now() - started < 50);
  // First job enters inFlight immediately, second sits in maxQueue=1, third & fourth drop
  assert.equal(res.enqueued, 2);
  assert.equal(notifier.stats().droppedQueueFull, 2);
  assert.equal(notifier.stats().inFlight, 1);
  assert.equal(notifier.stats().queueDepth, 1);
  assert.equal(notifier.stats().cooldownEntries, 2);

  releasePending();
  await waitFor(() => notifier.stats().inFlight === 0 && notifier.stats().failed === 2);
  assert.equal(logs.length, 2);
  assert.equal(notifier.stats().sent, 0);

  // sendTestAlert with failing SMTP/webhook never throws
  const testFail = await notifier.sendTestAlert({ channel: 'webhook', webhookId: 'slow-fail' });
  assert.equal(testFail.ok, false);
  assert.equal(testFail.results[0].status, 502);

  // Additional edge cases: SMTP misconfiguration, sendMail/sendWebhook rejection in sendTestAlert, timer re-arm
  const throwingNotifier = new AlertNotifier({
    alertEngine: mockEngine,
    alertsConfig: {
      enabled: true,
      evalIntervalSeconds: 10,
      smtp: { enabled: true, useWebAuthSmtp: false, host: 'smtp.example.com', from: 'a@b.com', to: ['c@d.com'] },
      webhooks: [{ id: 'throw-wh', enabled: true, url: 'https://hooks.example.com/x' }],
    },
    sendMail: async () => { throw new Error('smtp boom'); },
    sendWebhook: async () => { throw new Error('webhook boom'); },
  });
  throwingNotifier.start();
  // Same interval is a no-op; changed interval re-arms cleanly; configure with rootConfig updates config
  throwingNotifier.configure({ ...throwingNotifier._alertsConfig, evalIntervalSeconds: 10 });
  throwingNotifier.configure({ ...throwingNotifier._alertsConfig, evalIntervalSeconds: 20 }, { proxy: {} });
  assert.equal(throwingNotifier.stats().running, true);
  const bothFail = await throwingNotifier.sendTestAlert({ channel: 'all' });
  assert.equal(bothFail.ok, false);
  assert.equal(bothFail.results.length, 2);
  assert.match(bothFail.results[0].error, /smtp boom/);
  assert.match(bothFail.results[1].error, /webhook boom/);
  throwingNotifier.stop();

  const unconfiguredSmtp = new AlertNotifier({
    alertEngine: mockEngine,
    alertsConfig: { enabled: true, smtp: { enabled: false, to: [] } },
  });
  assert.equal((await unconfiguredSmtp.sendTestAlert({ channel: 'smtp' })).ok, false);
  unconfiguredSmtp.configure({ enabled: true, smtp: { enabled: true, useWebAuthSmtp: false, to: ['a@b.com'] } });
  assert.match((await unconfiguredSmtp.sendTestAlert({ channel: 'smtp' })).results[0].error, /host/);
  unconfiguredSmtp.configure({ enabled: true, smtp: { enabled: true, useWebAuthSmtp: false, host: 'smtp.example.com', to: ['a@b.com'] } });
  assert.match((await unconfiguredSmtp.sendTestAlert({ channel: 'smtp' })).results[0].error, /from/);
  unconfiguredSmtp.configure({ enabled: true });
  assert.match((await unconfiguredSmtp.sendTestAlert({ channel: 'smtp' })).results[0].error, /not configured/);

  // Redact & merge edge cases
  assert.equal(mergeAlertConfigSecrets(null, {}), null);
  const emptyRedacted = redactAlertConfig(null);
  assert.equal(emptyRedacted.enabled, false);
  assert.equal(emptyRedacted.smtp.hasPass, false);
  const noQueryRedacted = redactAlertConfig({
    webhooks: [
      { id: 'w1', enabled: true, url: 'https://hooks.example.com/plain' },
      { id: 'w2', enabled: true, url: 'not-a-valid-url?secret=1' },
    ],
  });
  assert.equal(noQueryRedacted.webhooks[0].url, 'https://hooks.example.com/plain');
  assert.equal(noQueryRedacted.webhooks[1].url, 'not-a-valid-url');
});

test('AlertEngine defaults and ProxyMetrics extra edge cases stay robust', () => {
  const emptyEngine = new AlertEngine();
  const res = emptyEngine.evaluate();
  assert.equal(res.length, 8);
  assert.ok(res.every((a) => a.firing === false));

  const edgeEngine = new AlertEngine({
    getAccountManager: () => ({
      accounts: [
        { id: 'o1', name: 'bad-exp', type: 'oauth', expiresAt: 'not-a-number' },
      ],
      effectiveQuotaUtilizationReadOnly: () => null,
    }),
    getConfig: () => ({
      proxy: {
        clientKeys: [{ name: '  ', key: 'secret-unnamed', expiresAt: Date.now() + 1000 }],
      },
    }),
    getAgyReadOnly: () => ({
      pool: { queued: 0, maxQueued: 0 },
      accounts: [{ id: 'a1', enabled: true, health: { healthy: true } }],
    }),
  });
  const edgeAlerts = edgeEngine.evaluate();
  assert.equal(edgeAlerts[5].firing, false);
  assert.equal(edgeAlerts[6].firing, false);
  assert.equal(edgeAlerts[7].firing, true);
  assert.equal(edgeAlerts[7].details.keys[0].name, '(unnamed)');

  // Metrics ring buffer and RPM / header coverage
  const m = new ProxyMetrics();
  m.observeHeaders(0.2);
  m.recordRpmLimit('client-a');
  const txt = m.render({ openCircuitBreakers: 2, drainingAccounts: 1 });
  assert.match(txt, /agentlb_rpm_limited_total\{client="client-a"\} 1/);
  assert.match(txt, /agentlb_circuit_breakers_open 2/);
  assert.match(txt, /agentlb_accounts_draining 1/);
  m.recent.push({ at: 1, failed: false });
  assert.equal(m.recent.shift().at, 1);
  assert.equal(m.recent.shift(), undefined);
  m.recent.push({ at: 2, failed: false });
  m.recent.clear();
  assert.equal(m.recent.length, 0);
});
