import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Readable } from 'node:stream';

import {
  isStrictTailscaleIpv4,
  resolveLocalMuseRelayBindIp,
  shouldUseMuseDirectRelay,
  createPublicOnlyLookup,
  createMuseDirectRelay,
} from '../src/muse-direct-relay.js';
import { MuseUsVpnUnavailableError } from '../src/muse-vpn-guard.js';
import {
  resolveMuseAutoOtpProvider,
  doesMuseAccountNeedRenewal,
  getMuseRenewCooldownMs,
  selectMuseAutoRenewTargets,
  MUSE_RENEW_RETRY_COOLDOWN_MS,
  MUSE_RENEW_HUMAN_GATE_COOLDOWN_MS,
} from '../src/muse-auto-renew.js';
import { MuseAccountStore } from '../src/muse-accounts.js';
import { createMuseTransport } from '../src/muse-transport.js';
import { createMuseControlHandler } from '../src/control-muse.js';
import {
  resolveMailboxProvider,
  extractMetaOtpFromEmails,
  createMailboxClient,
  pollFreshMetaOtp,
  detectPageHumanGate,
} from '../docker/muse-bridge/auto-renew.js';

const ROOT = new URL('..', import.meta.url).pathname;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function invokeControl(handler, { method = 'GET', path: reqPath, body = null, isAdmin = false, isOperator = false, isViewer = false, clientEntry = null }) {
  return new Promise((resolve) => {
    const raw = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);
    const req = Readable.from(raw.length ? [raw] : []);
    req.method = method;
    req.url = reqPath;
    req.headers = { 'content-type': 'application/json' };
    let statusCode = 200;
    const chunks = [];
    const res = {
      writableEnded: false,
      setHeader() {},
      writeHead(code) { statusCode = code; },
      end(chunk) {
        this.writableEnded = true;
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const txt = Buffer.concat(chunks).toString('utf8');
        resolve({ status: statusCode, json: txt ? JSON.parse(txt) : null });
      },
      on() {},
      off() {},
    };
    handler({ req, res, normApiPath: reqPath, isAdmin, isOperator, isViewer, clientEntry });
  });
}

test('shouldUseMuseDirectRelay activates only for distinct remote Tailnet bridge vs local Tailnet IP', () => {
  assert.equal(
    shouldUseMuseDirectRelay({ bridgeUrl: 'http://100.96.24.39:3461', localBindIp: '100.87.39.48' }),
    true,
  );
  assert.equal(
    shouldUseMuseDirectRelay({ bridgeUrl: 'http://127.0.0.1:3461', localBindIp: '100.87.39.48' }),
    false,
  );
  assert.equal(
    shouldUseMuseDirectRelay({ bridgeUrl: 'http://100.87.39.48:3461', localBindIp: '100.87.39.48' }),
    false,
  );
  assert.equal(
    shouldUseMuseDirectRelay({ bridgeUrl: 'http://100.100.100.200:3461', localBindIp: '100.87.39.48' }),
    false,
  );
  assert.equal(
    shouldUseMuseDirectRelay({ bridgeUrl: 'http://100.96.24.39:3461', localBindIp: '192.168.1.144' }),
    false,
  );
  assert.equal(isStrictTailscaleIpv4('127.0.0.1'), false);
  assert.equal(isStrictTailscaleIpv4('::ffff:127.0.0.1'), false);
  assert.equal(isStrictTailscaleIpv4('100.100.100.200'), false);
  assert.equal(isStrictTailscaleIpv4('100.96.24.39'), true);

  // Production topology: novncBindIp points to remote debianovh (100.96.24.39), while local tailscale0 is debian-lite (100.87.39.48)
  const resolvedLocalIp = resolveLocalMuseRelayBindIp(
    { bridgeUrl: 'http://100.96.24.39:3461', novncBindIp: '100.96.24.39' },
    () => ({
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      ens3: [{ address: '192.168.1.144', family: 'IPv4', internal: false }],
      tailscale0: [{ address: '100.87.39.48', family: 'IPv4', internal: false }],
    }),
  );
  assert.equal(resolvedLocalIp, '100.87.39.48');
  assert.equal(
    shouldUseMuseDirectRelay({ bridgeUrl: 'http://100.96.24.39:3461', localBindIp: resolvedLocalIp }),
    true,
  );

  // Production relay (`allowLoopbackForTests: false`) strictly rejects loopback peers
  const prodRelay = createMuseDirectRelay({
    getMuseConfig: () => ({ enabled: true, bridgeUrl: 'http://100.96.24.39:3461', novncBindIp: '100.87.39.48' }),
  });
  assert.equal(prodRelay.isAllowedPeer('127.0.0.1'), false);
  assert.equal(prodRelay.isAllowedPeer('::ffff:127.0.0.1'), false);
  assert.equal(prodRelay.isAllowedPeer('100.100.100.200'), false);
  assert.equal(prodRelay.isAllowedPeer('100.96.24.39'), true);
});

test('BrowserBridgeTransport fails closed with MuseUsVpnUnavailableError when remote Tailscale direct relay is required but unavailable', async () => {
  const transport = createMuseTransport({
    config: {
      enabled: true,
      bridgeUrl: 'http://100.96.24.39:3461',
      novncBindIp: '100.87.39.48',
      defaultRegion: 'direct',
      regions: { direct: { id: 'direct', egressType: 'direct' } },
    },
    vpnGuard: {
      async assertUsEgress() { return { ok: true, mode: 'direct', ip: '217.28.134.167', country: 'PL' }; },
    },
    resolveDirectRelayUrl: async () => null,
  });
  await assert.rejects(
    () => transport.renewSession({ account: { name: 'muse-4', email: 'a@wapium.com', vpnRegion: 'direct' }, password: 'pw' }),
    (err) => err instanceof MuseUsVpnUnavailableError && err.reason === 'direct_relay_unavailable',
  );
});

test('createMuseDirectRelay enforces Basic auth, port-443-only, and SSRF public-IP-only DNS resolution', async () => {
  const lookup = (hostname, _opts, cb) => {
    if (hostname === 'rebind-loopback.example') {
      cb(null, [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]);
      return;
    }
    if (hostname === 'rebind-tailnet.example') {
      cb(null, [{ address: '100.87.39.48', family: 4 }]);
      return;
    }
    if (hostname === 'rebind-lan.example') {
      cb(null, [{ address: '192.168.1.144', family: 4 }]);
      return;
    }
    cb(null, [{ address: '93.184.216.34', family: 4 }]);
  };

  const pubLookup = createPublicOnlyLookup(lookup);
  await assert.rejects(
    () => new Promise((res, rej) => pubLookup('rebind-loopback.example', {}, (err, addr) => (err ? rej(err) : res(addr)))),
    /non-public target/,
  );
  await assert.rejects(
    () => new Promise((res, rej) => pubLookup('rebind-tailnet.example', {}, (err, addr) => (err ? rej(err) : res(addr)))),
    /non-public target/,
  );

  const relay = createMuseDirectRelay({
    getMuseConfig: () => ({ enabled: true, bridgeUrl: 'http://127.0.0.1:3461', novncBindIp: '127.0.0.1' }),
    lookup,
    allowLoopbackForTests: true,
  });
  const proxyUrl = await relay.startIfNeeded();
  assert.ok(proxyUrl);
  const parsed = new URL(proxyUrl);
  const validAuth = `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString('base64')}`;

  function rawConnect(target, authHeader) {
    return new Promise((resolve, reject) => {
      const sock = net.connect(Number(parsed.port), '127.0.0.1', () => {
        let req = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n`;
        if (authHeader) req += `Proxy-Authorization: ${authHeader}\r\n`;
        req += '\r\n';
        sock.write(req);
      });
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('latin1');
        if (buf.includes('\r\n\r\n')) {
          sock.destroy();
          resolve(buf.split('\r\n')[0]);
        }
      });
      sock.on('error', reject);
    });
  }

  try {
    // 1. Missing or wrong credentials -> 407
    assert.match(await rawConnect('muse.ai:443', null), /407/);
    assert.match(await rawConnect('muse.ai:443', 'Basic d3Jvbmc6cGFzcw=='), /407/);

    // 2. Plaintext HTTP GET -> 405
    const plainStatus = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: Number(parsed.port), path: '/' }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
    });
    assert.equal(plainStatus, 405);

    // 3. Non-443 ports -> 403
    assert.match(await rawConnect('muse.ai:80', validAuth), /403/);
    assert.match(await rawConnect('muse.ai:3456', validAuth), /403/);

    // 4. Literal loopback / LAN / Tailnet IPv4 on :443 -> 403
    assert.match(await rawConnect('127.0.0.1:443', validAuth), /403/);
    assert.match(await rawConnect('192.168.1.144:443', validAuth), /403/);
    assert.match(await rawConnect('100.87.39.48:443', validAuth), /403/);
    assert.match(await rawConnect('localhost:443', validAuth), /403/);

    // 5. DNS rebinding to loopback / LAN / Tailnet -> 403
    assert.match(await rawConnect('rebind-loopback.example:443', validAuth), /403/);
    assert.match(await rawConnect('rebind-lan.example:443', validAuth), /403/);
    assert.match(await rawConnect('rebind-tailnet.example:443', validAuth), /403/);
  } finally {
    await relay.stop();
    assert.equal(relay.isActive(), false);
  }
});

test('docker/muse-bridge/auto-renew mailbox OTP client & human-gate detector work for tmail and tuan89 and strictly abort on CAPTCHA', async () => {
  assert.equal(resolveMailboxProvider('user@wapium.com'), 'tmail');
  assert.equal(resolveMailboxProvider('user@tmail.pk'), 'tmail');
  assert.equal(resolveMailboxProvider('titan@tuan89.site'), 'tuan89');
  assert.equal(resolveMailboxProvider('user@shoptoolgiare.com'), 'tuan89');
  assert.equal(resolveMailboxProvider('user@gmail.com'), null);

  // Tmail client with 401 token refresh + unseen detail fallback
  let loginCalls = 0;
  let listCalls = 0;
  const tmailClient = await createMailboxClient({
    email: 'user@wapium.com',
    password: 'pw',
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith('/api/auth/login')) {
        loginCalls += 1;
        return new Response(JSON.stringify({ token: `tok-${loginCalls}` }), { status: 200 });
      }
      if (u.includes('/api/emails/list')) {
        listCalls += 1;
        if (listCalls === 1) {
          return new Response(JSON.stringify({ emails: [{ id: 'old-1', subject: 'Welcome' }] }), { status: 200 });
        }
        if (listCalls === 2) {
          return new Response(JSON.stringify({ error: 'expired' }), { status: 401 });
        }
        return new Response(JSON.stringify({
          emails: [
            { id: 'old-1', subject: 'Welcome' },
            { id: 'new-2', from_address: 'security@mail.meta.com', subject: 'Your Meta login code', snippet: '' },
          ],
        }), { status: 200 });
      }
      if (u.includes('/api/emails/detail')) {
        return new Response(JSON.stringify({
          email: { id: 'new-2', from_address: 'security@mail.meta.com', subject: 'Login code', body_html: '<p>Use code <b>739184</b> to log in.</p>' },
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const seenIds = new Set(tmailClient.initialMessages.map((m) => m.id));
  const otp = await pollFreshMetaOtp(tmailClient, {
    seenIds,
    minTimestampMs: 0,
    maxWaitMs: 5_000,
    pollIntervalMs: 10,
    sleep: async () => {},
  });
  assert.ok(otp);
  assert.equal(otp.code, '739184');
  assert.equal(loginCalls, 2, '401 on list must re-authenticate seamlessly');

  // Mailbox Cloudflare challenge must abort with tmail_human_gate
  await assert.rejects(
    () => createMailboxClient({
      email: 'user@wapium.com',
      password: 'pw',
      fetchImpl: async () => new Response('<html><title>Just a moment...</title><body>Verify you are human - Cloudflare Turnstile</body></html>', { status: 403 }),
    }),
    (err) => err?.code === 'tmail_human_gate',
  );

  // Page human gate detector strictly flags checkpoint URLs and CAPTCHA widgets
  const checkpointGate = await detectPageHumanGate({
    url: () => 'https://auth.meta.com/checkpoint/12345',
    evaluate: async () => ({ hasWidget: false, text: '' }),
  });
  assert.deepEqual(checkpointGate, { gated: true, detail: 'checkpoint_url' });

  const widgetGate = await detectPageHumanGate({
    url: () => 'https://muse.ai/',
    evaluate: async () => ({ hasWidget: true, text: 'Continue' }),
  });
  assert.deepEqual(widgetGate, { gated: true, detail: 'captcha_widget' });

  const extracted = extractMetaOtpFromEmails([
    { id: '1', from: 'noreply@other.com', subject: 'Invoice 123456' },
    { id: '2', from: 'security@mail.meta.com', subject: 'Use code 904512 to log in' },
  ]);
  assert.equal(extracted?.code, '904512');

  // Passwordless tuan89.site client (`listMessages` + `getMessageDetail` + timezoneless timestamp tolerance)
  let tuanInboxCalls = 0;
  const tuanClient = await createMailboxClient({
    email: 'titan@tuan89.site',
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('/api/temp-mail/inbox')) {
        tuanInboxCalls += 1;
        if (tuanInboxCalls === 1) {
          return new Response(JSON.stringify({ success: true, messages: [{ id: 'm0', subject: 'Old' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({
          success: true,
          messages: [
            { id: 'm0', subject: 'Old' },
            { id: 'm1', from_email: 'security@mail.meta.com', subject: 'Meta confirmation', created_at: '2026-12-30 18:00:00' },
          ],
        }), { status: 200 });
      }
      if (u.includes('/api/temp-mail/message')) {
        return new Response(JSON.stringify({
          success: true,
          message: { id: 'm1', from_email: 'security@mail.meta.com', subject: 'Meta confirmation', body_html: '<div>Code: 482615</div>' },
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });
  const tuanOtp = await pollFreshMetaOtp(tuanClient, {
    seenIds: new Set(tuanClient.initialMessages.map((m) => m.id)),
    minTimestampMs: Date.parse('2026-12-30T20:00:00.000Z'),
    maxWaitMs: 3_000,
    pollIntervalMs: 10,
    sleep: async () => {},
  });
  assert.equal(tuanOtp?.code, '482615');
});

test('Server-side Muse auto-renewal: direct relay proxy wiring, fast-probe recovery, OTP renewal, authz, cooldowns, and dashboard button without extension', async () => {
  const dir = makeTempDir('muse-srv-renew-');
  const bridgeCalls = [];
  let nowMs = Date.parse('2026-12-30T20:00:00.000Z');
  let renewBehavior = 'ok';

  const bridgeSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    bridgeCalls.push({ path: req.url, body });

    if (req.url === '/check-session') {
      const hasRenewedVml = Array.isArray(body.sessionBlob?.cookies)
        && body.sessionBlob.cookies.some((c) => c.name === 'hatch_vml' && c.value === 'vml-new');
      if (body.accountName === 'muse-fast-recover' || hasRenewedVml) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          state: 'healthy',
          detail: 'ok',
          usage: { weeklyUsedPct: 42 },
          connectors: { googleDriveConnected: true, connectedApps: ['Google Drive'] },
          refreshedSessionBlob: body.sessionBlob,
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ state: 'login_required', detail: 'hatch_vm_auth_no_match' }));
      return;
    }

    if (req.url === '/renew-session') {
      if (renewBehavior === 'human_gate') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, state: 'login_required', error: 'human_gate', detail: 'captcha_widget' }));
        return;
      }
      const freshExp = Math.floor((nowMs + 48 * 3_600_000) / 1000);
      const omitUsage = renewBehavior === 'no_usage';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        state: 'healthy',
        detail: 'renewed',
        usage: omitUsage ? null : { weeklyUsedPct: 15, plan: 'Free plan' },
        connectors: { googleDriveConnected: true, connectedApps: ['Google Drive'] },
        sessionBlob: {
          cookies: [
            { name: 'hatch_sess', value: 'sess-new', domain: '.muse.ai', path: '/', expires: freshExp + 86400 },
            { name: 'hatch_vml', value: 'vml-new', domain: '.muse.ai', path: '/', expires: freshExp },
          ],
          origins: [],
        },
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => bridgeSrv.listen(0, '127.0.0.1', r));
  const bridgePort = bridgeSrv.address().port;

  try {
    const museConfig = {
      enabled: true,
      transport: 'browser-bridge',
      baseUrl: 'https://muse.ai',
      bridgeUrl: `http://127.0.0.1:${bridgePort}`,
      bridgeSecret: 'secret-tok',
      defaultRegion: 'direct',
      periodicCheckIntervalMs: 1_800_000,
      regions: {
        direct: { id: 'direct', label: 'Direct', egressType: 'direct', timezone: 'Europe/Warsaw' },
      },
      aktaSync: { enabled: false },
    };
    const store = new MuseAccountStore({
      storagePath: path.join(dir, 'data', 'accounts.json'),
      encryptionKeyPath: path.join(dir, 'keys', 'muse.key'),
      regions: ['direct'],
      defaultRegion: 'direct',
      now: () => nowMs,
    });
    const vpnGuard = {
      async assertUsEgress() { return { ok: true, mode: 'direct', ip: '217.28.134.167', country: 'PL' }; },
      async probeAllRegions() { return { direct: { ok: true, mode: 'direct', ip: '217.28.134.167', country: 'PL' } }; },
      statusSnapshot() { return { direct: { ok: true, mode: 'direct', ip: '217.28.134.167', country: 'PL' } }; },
    };
    const transport = createMuseTransport({
      config: museConfig,
      vpnGuard,
      getDirectRelayUrl: () => 'http://muse-direct:ephemeral@100.87.39.48:45555',
    });

    // Account 1: marked login_required earlier, but still has fresh 30h hatch_vml -> recovers via fast probe WITHOUT OTP!
    await store.addAccount({ name: 'muse-fast-recover', email: 'fast@wapium.com', password: 'pw1', vpnRegion: 'direct' });
    const futureExp = Math.floor((nowMs + 30 * 3_600_000) / 1000);
    await store.saveSession('muse-fast-recover', {
      cookies: [
        { name: 'hatch_sess', value: 's1', domain: '.muse.ai', path: '/', expires: futureExp },
        { name: 'hatch_vml', value: 'v1', domain: '.muse.ai', path: '/', expires: futureExp },
      ],
    });
    await store.markLoginRequired('muse-fast-recover', 'hatch_vm_auth_no_match');

    // Account 2: missing hatch_vml (`vmAuthExpiringSoon: true`) -> requires full OTP `/renew-session`
    await store.addAccount({ name: 'muse-4', email: 'matthew@wapium.com', password: 'pw4', vpnRegion: 'direct' });
    await store.saveSession('muse-4', {
      cookies: [{ name: 'hatch_sess', value: 's4', domain: '.muse.ai', path: '/' }],
    });

    // Account 3: passwordless tuan89.site account in login_required -> eligible for full OTP `/renew-session`
    await store.addAccount({ name: 'titan@tuan89.site', email: 'titan@tuan89.site', vpnRegion: 'direct' });

    const audits = [];
    const aktaSyncs = [];
    const handler = createMuseControlHandler({
      getMuseConfig: () => museConfig,
      getMuseStore: () => store,
      getMuseVpnGuard: () => vpnGuard,
      getMuseTransport: () => transport,
      onAudit: (e) => audits.push(e),
      syncToAkta: async (p) => { aktaSyncs.push(p); return { ok: true }; },
      now: () => nowMs,
    });

    // 1. Authorization gate: viewer & client-key must receive 403 on /renew-expired and /:name/renew
    const viewerRes = await invokeControl(handler, { method: 'POST', path: '/api/muse/renew-expired', body: {}, isViewer: true });
    assert.equal(viewerRes.status, 403);
    const clientKeyRes = await invokeControl(handler, {
      method: 'POST',
      path: '/api/muse/accounts/muse-4/renew',
      body: {},
      clientEntry: { name: 'akta-trans', allowedProviders: ['muse'] },
    });
    assert.equal(clientKeyRes.status, 403);

    // 2. Background 24/7 periodic sweep renews all 3 accounts automatically!
    await handler.runPeriodicUsageProbe();

    assert.equal(store.getPublic('muse-fast-recover').state, 'healthy');
    assert.equal(store.getPublic('muse-4').state, 'healthy');
    assert.equal(store.getPublic('muse-4').vmAuthExpiringSoon, false);
    assert.equal(store.getPublic('muse-4').usage?.weeklyUsedPct, 15);
    assert.equal(store.getPublic('titan@tuan89.site').state, 'healthy');
    assert.equal(store.getPublic('titan@tuan89.site').vmAuthExpiringSoon, false);

    // Fast-recover did NOT hit /renew-session; muse-4 and titan@tuan89.site DID hit /renew-session with direct relay proxyUrl!
    const renewCalls = bridgeCalls.filter((c) => c.path === '/renew-session');
    assert.deepEqual(renewCalls.map((c) => c.body.accountName), ['titan@tuan89.site', 'muse-4']);
    for (const c of bridgeCalls) {
      assert.equal(c.body.bridgeProxyUrl, 'http://muse-direct:ephemeral@100.87.39.48:45555');
    }
    assert.equal(audits.filter((a) => a.action === 'muse.auto_renew_session' && a.outcome === 'renewed').length, 2);

    // 3. Human gate cooldown: periodic sweep respects 6h human_gate cooldown, while manual POST /api/muse/renew-expired bypasses cooldown when requested
    await store.markLoginRequired('muse-4', 'expired');
    // Clear stored hatch_vml so fast-probe doesn't short-circuit
    await store.saveSession('muse-4', { cookies: [{ name: 'hatch_sess', value: 'old', domain: '.muse.ai', path: '/' }] });
    await store.markLoginRequired('muse-4', 'expired');

    renewBehavior = 'human_gate';
    await handler.runPeriodicUsageProbe();
    const afterGateCalls = bridgeCalls.filter((c) => c.path === '/renew-session').length;
    assert.equal(afterGateCalls, 3);
    assert.equal(store.getPublic('muse-4').state, 'login_required');

    // 1 hour later (< 6h human_gate cooldown), periodic sweep must NOT hammer Meta again
    nowMs += 3_600_000;
    await handler.runPeriodicUsageProbe();
    assert.equal(bridgeCalls.filter((c) => c.path === '/renew-session').length, 3, 'periodic sweep must respect 6h human_gate cooldown');

    // Manual operator click on POST /api/muse/renew-expired ignores cooldown and recovers immediately once clear
    renewBehavior = 'ok';
    const manualBatch = await invokeControl(handler, { method: 'POST', path: '/api/muse/renew-expired', body: {}, isAdmin: true });
    assert.equal(manualBatch.status, 200);
    assert.equal(manualBatch.json.ok, true);
    assert.equal(manualBatch.json.renewed, 1);
    assert.equal(store.getPublic('muse-4').state, 'healthy');

    // 4. Single-account operator endpoint POST /api/muse/accounts/:name/renew + preserving token_limited when usage is unreadable
    await store.recordSendOutcome('muse-4', { ok: false, tokenLimited: true, tokenLimitReason: 'weekly_limit' });
    await store.saveSession('muse-4', { cookies: [{ name: 'hatch_sess', value: 'old-tl', domain: '.muse.ai', path: '/' }] });
    assert.equal(store.getPublic('muse-4').state, 'token_limited');
    assert.equal(store.getPublic('muse-4').vmAuthExpiringSoon, true);

    renewBehavior = 'no_usage';
    const singleRenewNoUsage = await invokeControl(handler, {
      method: 'POST',
      path: '/api/muse/accounts/muse-4/renew',
      body: {},
      isOperator: true,
    });
    assert.equal(singleRenewNoUsage.status, 200);
    assert.equal(singleRenewNoUsage.json.ok, true);
    assert.equal(
      store.getPublic('muse-4').state,
      'token_limited',
      'token_limited account must stay token_limited until a fresh <100% usage reading is observed',
    );
    assert.equal(store.getPublic('muse-4').vmAuthExpiringSoon, false);

    // 5. Async background mode (`{ async: true }`) returns 202 immediately and finishes renewal in background
    await store.saveSession('muse-4', { cookies: [{ name: 'hatch_sess', value: 'old-async', domain: '.muse.ai', path: '/' }] });
    await store.markLoginRequired('muse-4', 'expired');
    renewBehavior = 'ok';
    const asyncBatch = await invokeControl(handler, {
      method: 'POST',
      path: '/api/muse/renew-expired',
      body: { async: true },
      isOperator: true,
    });
    assert.equal(asyncBatch.status, 202);
    assert.equal(asyncBatch.json.async, true);
    assert.equal(asyncBatch.json.started, true);
    assert.equal(asyncBatch.json.total, 1);
    for (let i = 0; i < 30 && store.getPublic('muse-4').state !== 'healthy'; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(store.getPublic('muse-4').state, 'healthy');

    // Verify helper cooldown policy values & cookieless `/api/hatch/token 200` 42h freshness window
    assert.equal(getMuseRenewCooldownMs('otp_timeout'), MUSE_RENEW_RETRY_COOLDOWN_MS);
    assert.equal(getMuseRenewCooldownMs('human_gate'), MUSE_RENEW_HUMAN_GATE_COOLDOWN_MS);
    assert.equal(resolveMuseAutoOtpProvider('a@wapium.com'), 'tmail');
    assert.equal(doesMuseAccountNeedRenewal(store.getPublic('muse-4'), { nowMs }), false);
    assert.equal(selectMuseAutoRenewTargets(store.listPublic(), { nowMs }).length, 0);
    assert.equal(
      doesMuseAccountNeedRenewal({
        name: 'muse-6',
        email: 'six@wapium.com',
        hasPassword: true,
        enabled: true,
        hasSession: true,
        state: 'healthy',
        vmAuthExpiresAt: null,
        vmAuthExpiringSoon: true,
        sessionUpdatedAt: new Date(nowMs - 3600_000).toISOString(),
        connectorsCheckedAt: new Date(nowMs - 3600_000).toISOString(),
      }, { nowMs }),
      false,
      'recently verified healthy cookieless session should not re-trigger OTP within 42h',
    );
    assert.equal(
      doesMuseAccountNeedRenewal({
        name: 'muse-16',
        email: 'sixteen@wapium.com',
        hasPassword: true,
        enabled: true,
        hasSession: true,
        state: 'healthy',
        vmAuthExpiresAt: null,
        vmAuthExpiringSoon: true,
        connectorsCheckedAt: new Date(nowMs - 1800_000).toISOString(),
        sessionUpdatedAt: new Date(nowMs - 60_000).toISOString(),
        lastActivityAt: new Date(nowMs - 60_000).toISOString(),
        lastReplyAt: new Date(nowMs - 60_000).toISOString(),
        lastError: null,
      }, { nowMs }),
      false,
      'cookieless session whose sessionUpdatedAt was bumped by a subsequent healthy /send must stay fresh',
    );
    assert.equal(
      doesMuseAccountNeedRenewal({
        name: 'muse-6',
        email: 'six@wapium.com',
        hasPassword: true,
        enabled: true,
        hasSession: true,
        state: 'healthy',
        vmAuthExpiresAt: null,
        vmAuthExpiringSoon: true,
        sessionUpdatedAt: new Date(nowMs - 43 * 3600_000).toISOString(),
        connectorsCheckedAt: new Date(nowMs - 43 * 3600_000).toISOString(),
      }, { nowMs }),
      true,
      'cookieless session older than 42h should proactively renew before 48h expiry',
    );
  } finally {
    await new Promise((r) => bridgeSrv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Dashboard btnMuseExtRenewExpired works server-side without browser extension installed and renders Odnawianie busy pill', async () => {
  const i18nSrc = fs.readFileSync(path.join(ROOT, 'src/dashboard/client/01-i18n.js'), 'utf8');
  const museSrc = fs.readFileSync(path.join(ROOT, 'src/dashboard/client/09b-muse.js'), 'utf8');

  function makeNode(tag, cls = '', text = '') {
    const classes = new Set(String(cls || '').split(/\s+/).filter(Boolean));
    const listeners = new Map();
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      textContent: text != null ? String(text) : '',
      disabled: false,
      title: '',
      dataset: {},
      children: [],
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
      },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
      appendChild(child) { this.children.push(child); return child; },
      setAttribute(k, v) { this[k] = v; },
      addEventListener(ev, fn) { listeners.set(ev, fn); },
      click() { const fn = listeners.get('click'); if (fn) fn(); },
      querySelector(sel) {
        if (sel === '.btn-label') return this.children.find((c) => c.classList.contains('btn-label')) || null;
        return null;
      },
    };
    return node;
  }

  const renewBtn = makeNode('button', 'btn btn-xs btn-warn is-hidden muse-admin-only');
  renewBtn.id = 'btnMuseExtRenewExpired';
  renewBtn.appendChild(makeNode('span', 'btn-label', 'Odnów wygasłe'));

  const nodesById = {
    museFleetSection: makeNode('div', 'is-hidden'),
    listMuse: makeNode('div'),
    museVpnPills: makeNode('div'),
    countMuse: makeNode('span'),
    btnMuseExtRenewExpired: renewBtn,
    btnMuseCheckAll: makeNode('button'),
    btnMuseRefresh: makeNode('button'),
    btnMuseAdd: makeNode('button'),
    museLoginBanner: makeNode('div', 'is-hidden'),
  };

  const apiCalls = [];
  const notes = [];
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    encodeURIComponent,
    setTimeout: () => 1,
    clearTimeout() {},
    dashboardAuthed: true,
    currentLang: 'pl',
    document: {
      documentElement: {
        dataset: {}, // NO extension installed!
        setAttribute() {},
        getAttribute() { return null; },
      },
      getElementById: (id) => nodesById[id] || null,
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    window: { location: { origin: 'https://agentlb.gotova.pl' }, addEventListener() {} },
    byId: (id) => nodesById[id] || null,
    el: (tag, cls, txt) => makeNode(tag, cls, txt),
    clearEl: (n) => { if (n) n.children = []; },
    note: (kind, msg) => notes.push({ kind, msg }),
    copyToClipboard: () => {},
    registerDashboardHook: () => {},
    emitDashboardHook: () => {},
    loadTestModels: () => {},
    apiCall: (url, method, body) => {
      apiCalls.push({ url, method, body });
      if (url === '/agent-lb/api/muse/accounts') {
        return Promise.resolve({
          ok: true,
          enabled: true,
          bridgeBusy: true,
          bridgeBusyOp: 'auto-renew',
          bridgeBusyAccount: 'muse-4',
          bridgeBusySource: 'periodic',
          regions: { direct: { ok: true, mode: 'direct', country: 'PL', label: 'Direct' } },
          accounts: [
            {
              name: 'muse-4',
              email: 'matthew@wapium.com',
              hasPassword: true,
              enabled: true,
              state: 'login_required',
              vpnRegion: 'direct',
              hasSession: true,
            },
          ],
        });
      }
      if (url === '/agent-lb/api/muse/renew-expired') {
        return Promise.resolve({ ok: true, started: true, async: true, total: 1 });
      }
      return Promise.resolve({ ok: true });
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(`${i18nSrc}\n${museSrc}\nthis.__muse = museFleetModule;`, sandbox);

  sandbox.__muse.loadMuseFleet();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();

  // Button is visible WITHOUT browser extension and shows busy label during server auto-renew!
  assert.equal(renewBtn.classList.contains('is-hidden'), false);
  const pill = nodesById.museVpnPills.children.find((c) => c.id === 'museBridgeBusyPill');
  assert.ok(pill);
  assert.equal(pill.textContent, '⏳ Odnawianie: #4');

  // Clicking triggers server-side POST /agent-lb/api/muse/renew-expired with { async: true }
  renewBtn.click();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  assert.equal(
    apiCalls.some((c) => c.url === '/agent-lb/api/muse/renew-expired' && c.method === 'POST' && c.body?.async === true),
    true,
  );
  assert.equal(notes.some((n) => n.kind === 'ok' && n.msg.includes('Uruchomiono automatyczne odnawianie wygasłych kont Muse')), true);
});
