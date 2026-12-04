import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { readFile, mkdtemp, readdir, stat, rm } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { resolveAccountPin, describeConnectError } from '../src/proxy-helpers.js';
import {
  TEST_HOST,
  caCertPath,
  ensureCerts,
  createLeafCertManager,
  createConnectHandler,
  registerMitmHandlers,
} from '../src/mitm.js';
import {
  encodeCertTime,
  createCAAsync,
  createLeafAsync,
  generateCertChain,
  generateCertChainAsync,
} from '../src/x509.js';
import { AccountManager } from '../src/account-manager.js';

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = dirname(here);

async function serve(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('src/proxy-helpers.js has zero internal imports and src/mitm.js has zero static ./server.js imports', async () => {
  const helpersSrc = await readFile(join(rootDir, 'src/proxy-helpers.js'), 'utf8');
  const mitmSrc = await readFile(join(rootDir, 'src/mitm.js'), 'utf8');

  assert.equal(/^\s*import\s/m.test(helpersSrc), false, 'proxy-helpers.js should have zero imports');
  assert.equal(
    /^\s*import\b[^;]*['"]\.\/server\.js['"]/m.test(mitmSrc),
    false,
    'mitm.js must not statically import ./server.js',
  );
  assert.match(mitmSrc, /from\s+['"]\.\/proxy-helpers\.js['"]/);
});

test('resolveAccountPin preserves exact matching priority and returns null on empty/unknown', () => {
  const am = {
    accounts: [
      { id: 'acct-1', accountUuid: 'u1', orgUuid: 'o1', name: 'Alice (OrgA)' },
      { id: 'acct-2', accountUuid: 'u1', orgUuid: 'o2', name: 'Alice (OrgB)' },
      { id: 'acct-3', accountUuid: 'u3', orgUuid: 'o3', name: 'Bob' },
    ],
  };

  assert.equal(resolveAccountPin(am, ''), null);
  assert.equal(resolveAccountPin(am, null), null);
  assert.equal(resolveAccountPin(am, 'unknown'), null);
  assert.equal(resolveAccountPin(am, '0'), null, 'rotation index must not be accepted');
  // Qualified accountUuid/orgUuid wins over bare accountUuid
  assert.equal(resolveAccountPin(am, 'U1/O2'), 1);
  // id match
  assert.equal(resolveAccountPin(am, 'acct-3'), 2);
  // bare accountUuid matches first account with u1
  assert.equal(resolveAccountPin(am, 'u1'), 0);
  // orgUuid match
  assert.equal(resolveAccountPin(am, 'o2'), 1);
  // exact name match
  assert.equal(resolveAccountPin(am, 'Alice (OrgB)'), 1);
  // display-name prefix before " ("
  assert.equal(resolveAccountPin(am, 'alice'), 0);
});

test('describeConnectError extracts AggregateError, nested .cause, and plain Error messages', () => {
  const agg = new AggregateError([new Error('ECONNREFUSED 127.0.0.1'), new Error('ECONNREFUSED ::1')], '');
  assert.equal(describeConnectError(agg), 'ECONNREFUSED 127.0.0.1; ECONNREFUSED ::1');

  const wrappedAgg = new TypeError('fetch failed', { cause: agg });
  assert.equal(describeConnectError(wrappedAgg), 'ECONNREFUSED 127.0.0.1; ECONNREFUSED ::1');

  const wrappedPlain = new TypeError('fetch failed', { cause: new Error('ETIMEDOUT') });
  assert.equal(describeConnectError(wrappedPlain), 'ETIMEDOUT');

  assert.equal(describeConnectError(new Error('EHOSTUNREACH')), 'EHOSTUNREACH');
});

test('createConnectHandler supports explicit handler injection and registerMitmHandlers()', async (t) => {
  const certs = generateCertChain(['api.anthropic.com']);
  const config = { proxy: {}, upstream: 'https://api.anthropic.com', mitm: { http1Only: true } };
  const am = new AccountManager([]);

  const runViaConnect = async (handler) => {
    const proxy = http.createServer();
    proxy.on('connect', handler);
    const sockets = new Set();
    proxy.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    const base = await serve(t, proxy);
    t.after(() => {
      for (const s of sockets) s.destroy();
    });

    const agent = new https.Agent({ keepAlive: false });
    t.after(() => agent.destroy());
    agent.createConnection = (_opts, cb) => {
      const req = http.request(base, { method: 'CONNECT', path: 'api.anthropic.com:443' });
      req.on('connect', (res, socket) => {
        assert.equal(res.statusCode, 200);
        const secure = tls.connect({ socket, servername: 'api.anthropic.com', ca: certs.caCertPem }, () =>
          cb(null, secure),
        );
        secure.on('error', cb);
      });
      req.on('error', cb);
      req.end();
    };

    return new Promise((resolve, reject) => {
      const req = https.request('https://api.anthropic.com/v1/messages', { agent, method: 'GET' }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
  };

  // 1. Explicit handler injection via options
  let explicitHits = 0;
  const explicitHandler = createConnectHandler({
    config,
    accountManager: am,
    ensureLeaf: async () => ({ key: certs.leafKeyPem, cert: certs.leafCertPem }),
    createProxyRequestListener: () => (_req, res) => {
      explicitHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'explicit' }));
    },
    relayUpgrade: () => {},
    refuseCodexWebSocket: () => false,
  });
  const res1 = await runViaConnect(explicitHandler);
  assert.equal(res1.status, 200);
  assert.deepEqual(JSON.parse(res1.body), { via: 'explicit' });
  assert.equal(explicitHits, 1);

  // 2. Registered handlers via registerMitmHandlers()
  let registeredHits = 0;
  registerMitmHandlers({
    createProxyRequestListener: () => (_req, res) => {
      registeredHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'registered' }));
    },
    relayUpgrade: () => {},
    refuseCodexWebSocket: () => false,
  });
  t.after(() => registerMitmHandlers(null));

  const regHandler = createConnectHandler({
    config,
    accountManager: am,
    ensureLeaf: async () => ({ key: certs.leafKeyPem, cert: certs.leafCertPem }),
  });
  const res2 = await runViaConnect(regHandler);
  assert.equal(res2.status, 200);
  assert.deepEqual(JSON.parse(res2.body), { via: 'registered' });
  assert.equal(registeredHits, 1);
});

test('encodeCertTime emits ASN.1 UTCTime (< 2050) and GeneralizedTime (>= 2050) per RFC 5280', () => {
  const pre2050 = encodeCertTime(new Date('2049-12-31T23:59:59Z'));
  assert.equal(pre2050[0], 0x17, 'dates before 2050 must use UTCTime tag 0x17');
  assert.equal(pre2050.subarray(2).toString('ascii'), '491231235959Z');

  const boundary2050 = encodeCertTime(new Date('2050-01-01T00:00:00Z'));
  assert.equal(boundary2050[0], 0x18, '2050-01-01 must use GeneralizedTime tag 0x18');
  assert.equal(boundary2050.subarray(2).toString('ascii'), '20500101000000Z');

  const post2050 = encodeCertTime(new Date('2065-06-15T12:30:45Z'));
  assert.equal(post2050[0], 0x18, 'dates after 2050 must use GeneralizedTime tag 0x18');
  assert.equal(post2050.subarray(2).toString('ascii'), '20650615123045Z');
});

test('sync and async X.509 builders mint valid post-2050 certs parsed cleanly by Node X509Certificate', async () => {
  const now = new Date('2045-06-01T00:00:00Z');

  const syncChain = generateCertChain(['api.anthropic.com'], { caDays: 3650, leafDays: 2000, now });
  const syncCa = new X509Certificate(syncChain.caCertPem);
  const syncLeaf = new X509Certificate(syncChain.leafCertPem);
  assert.equal(new Date(syncCa.validTo).getUTCFullYear(), 2055);
  assert.equal(new Date(syncLeaf.validTo).getUTCFullYear(), 2050);
  assert.equal(syncLeaf.verify(syncCa.publicKey), true);
  assert.match(syncLeaf.subjectAltName || '', /DNS:api\.anthropic\.com/);

  const asyncChain = await generateCertChainAsync(['api.anthropic.com', 'chatgpt.com'], {
    caDays: 3650,
    leafDays: 2000,
    now,
  });
  const asyncCa = new X509Certificate(asyncChain.caCertPem);
  const asyncLeaf = new X509Certificate(asyncChain.leafCertPem);
  assert.equal(new Date(asyncCa.validTo).getUTCFullYear(), 2055);
  assert.equal(new Date(asyncLeaf.validTo).getUTCFullYear(), 2050);
  assert.equal(asyncLeaf.verify(asyncCa.publicKey), true);
  assert.match(asyncLeaf.subjectAltName || '', /DNS:api\.anthropic\.com/);
  assert.match(asyncLeaf.subjectAltName || '', /DNS:chatgpt\.com/);

  const ca = await createCAAsync('Async Test CA', { days: 3650, now });
  const leaf = await createLeafAsync(['api.anthropic.com'], ca, { days: 2000, now });
  const caCert = new X509Certificate(ca.certPem);
  const leafCert = new X509Certificate(leaf.certPem);
  assert.equal(new Date(caCert.validTo).getUTCFullYear(), 2055);
  assert.equal(leafCert.verify(caCert.publicKey), true);
});

test('concurrent ensureCerts() serializes writes, uses 0600 permissions, and leaves zero temp files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-mitm-certs-'));
  const prevConfig = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = join(dir, 'config.json');
  t.after(async () => {
    if (prevConfig === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = prevConfig;
    await rm(dir, { recursive: true, force: true });
  });

  const results = await Promise.all([
    ensureCerts(['api.anthropic.com']),
    ensureCerts(['api.anthropic.com']),
    ensureCerts(['api.anthropic.com']),
  ]);

  assert.equal(results[0].caCertPem, results[1].caCertPem);
  assert.equal(results[0].caCertPem, results[2].caCertPem);
  assert.equal(results[0].leafCertPem, results[1].leafCertPem);
  assert.equal(results[0].leafKeyPem, results[2].leafKeyPem);

  const ca = new X509Certificate(results[0].caCertPem);
  const leaf = new X509Certificate(results[0].leafCertPem);
  assert.equal(leaf.verify(ca.publicKey), true);
  assert.match(leaf.subjectAltName || '', /DNS:api\.anthropic\.com/);
  assert.match(leaf.subjectAltName || '', new RegExp(`DNS:${TEST_HOST.replace(/\./g, '\\.')}`));

  const files = await readdir(dir);
  assert.equal(files.some((f) => f.includes('.tmp-')), false, `no orphan temp files allowed: ${files.join(', ')}`);

  for (const name of ['agentlb-ca.pem', 'agentlb-leaf.pem', 'agentlb-leaf.key']) {
    const st = await stat(join(dir, name));
    assert.equal(st.mode & 0o777, 0o600, `${name} must have 0600 permissions`);
  }
});

test('createLeafCertManager() handles lazy init, T-03-06 extraHost guard, dynamic SAN refresh, single-flight, and auto-renewal', async () => {
  const config = { upstream: 'https://api.anthropic.com', accounts: [] };
  let nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  let mintCalls = 0;
  const mintedHostLists = [];

  const fakeEnsureCerts = async (hosts, opts = {}) => {
    mintCalls++;
    mintedHostLists.push([...hosts]);
    const chain = await generateCertChainAsync(hosts, {
      caDays: 3650,
      leafDays: 90,
      now: new Date(opts.now ?? nowMs),
    });
    return {
      caPath: '/tmp/fake-ca.pem',
      caCertPem: chain.caCertPem,
      leafCertPem: chain.leafCertPem,
      leafKeyPem: chain.leafKeyPem,
    };
  };

  const mgr = createLeafCertManager({
    config,
    ensureCertsFn: fakeEnsureCerts,
    now: () => nowMs,
  });

  // Lazy before initialization unless { force: true }
  assert.equal(mgr.isInitialized(), false);
  assert.equal(await mgr.refreshHosts(), null);
  assert.equal(mintCalls, 0);

  // Force refresh initializes eagerly
  const forced = await mgr.refreshHosts(null, { force: true });
  assert.ok(forced?.cert);
  assert.equal(mgr.isInitialized(), true);
  assert.equal(mintCalls, 1);

  // Cache hit on repeated getLeaf()
  const cached = await mgr.getLeaf('api.anthropic.com');
  assert.equal(cached.cert, forced.cert);
  assert.equal(mintCalls, 1);

  // T-03-06: tunnel-only & never-intercepted hosts must NEVER be minted into leaf SANs
  for (const disallowed of ['example.com', 'ab.chatgpt.com', 'telemetry.anthropic.com', 'chatgpt.com']) {
    const res = await mgr.getLeaf(disallowed);
    assert.equal(res.cert, forced.cert, `disallowed host ${disallowed} must not trigger cert regeneration`);
    const cert = new X509Certificate(res.cert);
    assert.equal((cert.subjectAltName || '').includes(`DNS:${disallowed}`), false);
  }
  assert.equal(mintCalls, 1);

  // Dynamic SAN refresh when hot-reloaded config adds a Codex account
  config.accounts.push({ name: 'codex-1', provider: 'codex', type: 'oauth' });
  const refreshed = await mgr.getLeaf('chatgpt.com');
  assert.equal(mintCalls, 2);
  assert.notEqual(refreshed.cert, forced.cert);
  const refreshedCert = new X509Certificate(refreshed.cert);
  assert.match(refreshedCert.subjectAltName || '', /DNS:chatgpt\.com/);
  assert.match(refreshedCert.subjectAltName || '', /DNS:api\.anthropic\.com/);

  // Advance simulated clock into the < 30-day renewal window (61 days into a 90-day leaf = 29 days left)
  nowMs += 61 * 24 * 60 * 60 * 1000;
  // Single-flight deduplication across concurrent getLeaf() callers during renewal
  const [r1, r2, r3] = await Promise.all([mgr.getLeaf(), mgr.getLeaf(), mgr.getLeaf()]);
  assert.equal(mintCalls, 3, 'concurrent renewals must deduplicate into one cert generation');
  assert.equal(r1.cert, r2.cert);
  assert.equal(r1.cert, r3.cert);
  assert.notEqual(r1.cert, refreshed.cert);

  // Advance past expiry -> regenerates again
  nowMs += 120 * 24 * 60 * 60 * 1000;
  const renewedAfterExpiry = await mgr.refreshHosts();
  assert.equal(mintCalls, 4);
  assert.notEqual(renewedAfterExpiry.cert, r1.cert);
});

test('createConnectHandler hot-swaps TLS cert via setSecureContext() without dropping active keep-alive tunnels', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-mitm-hotswap-'));
  const prevConfig = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = join(dir, 'config.json');
  t.after(async () => {
    if (prevConfig === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = prevConfig;
    await rm(dir, { recursive: true, force: true });
  });

  const config = {
    proxy: {},
    upstream: 'https://api.anthropic.com',
    accounts: [],
    mitm: { http1Only: true },
  };
  const am = new AccountManager([]);
  const leafManager = createLeafCertManager({ config });

  const handler = createConnectHandler({
    config,
    accountManager: am,
    ensureLeaf: (host) => leafManager.getLeaf(host),
    createProxyRequestListener: () => (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, host: req.headers.host, url: req.url }));
    },
    relayUpgrade: () => {},
    refuseCodexWebSocket: () => false,
  });

  const proxy = http.createServer();
  proxy.on('connect', handler);
  const sockets = new Set();
  proxy.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  const base = await serve(t, proxy);
  t.after(() => {
    for (const s of sockets) s.destroy();
  });

  // Pre-warm initial CA/leaf so tunnel #1 trusts the initial CA
  const initialLeaf = await leafManager.getLeaf('api.anthropic.com');
  const initialCaPem = await readFile(caCertPath(), 'utf8');

  // Tunnel #1: keep-alive HTTPS agent to api.anthropic.com
  const agent1 = new https.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent1.destroy());
  let tunnels1 = 0;
  let peerCert1Pem = null;
  agent1.createConnection = (_opts, cb) => {
    tunnels1++;
    const req = http.request(base, { method: 'CONNECT', path: 'api.anthropic.com:443' });
    req.on('connect', (res, socket) => {
      assert.equal(res.statusCode, 200);
      const secure = tls.connect(
        { socket, servername: 'api.anthropic.com', ca: initialCaPem },
        () => {
          peerCert1Pem = secure.getPeerX509Certificate()?.toString() || null;
          cb(null, secure);
        },
      );
      secure.on('error', cb);
    });
    req.on('error', cb);
    req.end();
  };

  const requestJson = (url, agent) =>
    new Promise((resolve, reject) => {
      const req = https.request(url, { agent, method: 'GET' }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });

  // Request #1 on tunnel #1 succeeds with initial cert (no chatgpt.com SAN yet)
  const r1 = await requestJson('https://api.anthropic.com/v1/messages', agent1);
  assert.equal(r1.status, 200);
  assert.equal(tunnels1, 1);
  const parsedPeer1 = new X509Certificate(peerCert1Pem);
  assert.match(parsedPeer1.subjectAltName || '', /DNS:api\.anthropic\.com/);
  assert.equal((parsedPeer1.subjectAltName || '').includes('DNS:chatgpt.com'), false);

  // Hot-reload: add a Codex account while tunnel #1 stays open
  config.accounts.push({ name: 'codex-hot', provider: 'codex', type: 'oauth' });

  // Tunnel #2: new CONNECT to chatgpt.com:443 triggers dynamic regeneration + setSecureContext()
  // Read updated CA cert once the CONNECT triggers ensureLeaf (or verify via leafManager.refreshHosts)
  // To simulate a client connecting after hot-reload while testing createConnectHandler's
  // own setSecureContext hot-swap, open CONNECT to chatgpt.com:443 and inspect the presented cert.
  let peerCert2 = null;
  const agent2 = new https.Agent({ keepAlive: false });
  t.after(() => agent2.destroy());
  agent2.createConnection = (_opts, cb) => {
    const req = http.request(base, { method: 'CONNECT', path: 'chatgpt.com:443' });
    req.on('connect', async (res, socket) => {
      try {
        assert.equal(res.statusCode, 200);
        // By the time 200 Connection Established arrives, ensureCerts() has written the new CA cert.
        const updatedCaPem = await readFile(caCertPath(), 'utf8');
        const secure = tls.connect(
          { socket, servername: 'chatgpt.com', ca: updatedCaPem },
          () => {
            peerCert2 = secure.getPeerX509Certificate();
            cb(null, secure);
          },
        );
        secure.on('error', cb);
      } catch (err) {
        cb(err);
      }
    });
    req.on('error', cb);
    req.end();
  };

  const r2 = await requestJson('https://chatgpt.com/backend-api/codex/responses', agent2);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.host, 'chatgpt.com');
  assert.ok(peerCert2, 'tunnel #2 must present a TLS certificate');
  assert.match(peerCert2.subjectAltName || '', /DNS:chatgpt\.com/);
  assert.notEqual(peerCert2.toString(), initialLeaf.cert);

  // Request #3 on ORIGINAL keep-alive tunnel #1 still completes uninterrupted without reconnecting!
  const r3 = await requestJson('https://api.anthropic.com/v1/messages?after=hotswap', agent1);
  assert.equal(r3.status, 200);
  assert.equal(r3.body.url, '/v1/messages?after=hotswap');
  assert.equal(tunnels1, 1, 'original keep-alive tunnel must remain open across setSecureContext()');

  agent1.destroy();
  agent2.destroy();
  for (const s of sockets) s.destroy();
});
