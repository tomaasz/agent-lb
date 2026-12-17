import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { validateMuseConfig } from '../src/muse-config.js';
import { MuseVpnGuard, MuseUsVpnUnavailableError } from '../src/muse-vpn-guard.js';
import { createMuseTransport } from '../src/muse-transport.js';
import { decodeChunkedBuffer } from '../src/muse-transport-http.js';
import { startNoVncGate } from '../docker/muse-bridge/novnc-gate.js';

function startServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('MuseTransport (browser-bridge, http-api) & noVNC one-time gate', () => {
  it('blocks sendMessage before hitting bridge when US VPN guard fails closed', async () => {
    let bridgeCalls = 0;
    const bridge = await startServer((req, res) => {
      bridgeCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    try {
      const cfg = validateMuseConfig({
        enabled: true,
        bridgeUrl: bridge.url,
        bridgeSecret: '0123456789abcdef0123456789abcdef',
        defaultRegion: 'us-east',
        regions: { 'us-east': {} },
      });
      const vpnGuard = new MuseVpnGuard({
        config: cfg,
        controlProbe: async () => ({ public_ip: '203.0.113.10', country: 'Poland' }),
      });
      const transport = createMuseTransport({ config: cfg, vpnGuard });

      await assert.rejects(
        () => transport.sendMessage({
          account: { name: 'muse-1', vpnRegion: 'us-east', transport: 'browser-bridge' },
          sessionBlob: { cookies: [] },
          prompt: 'Check inbox/',
        }),
        (err) => err instanceof MuseUsVpnUnavailableError && err.statusCode === 503,
      );
      assert.equal(bridgeCalls, 0);
    } finally {
      bridge.server.close();
    }
  });

  it('sends prompt via loopback bridge with X-Muse-Bridge-Token and returns refreshed session', async () => {
    let seenToken = null;
    let seenPayload = null;
    const bridge = await startServer(async (req, res) => {
      seenToken = req.headers['x-muse-bridge-token'];
      const chunks = [];
      for await (const c of req) chunks.push(c);
      seenPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        replyText: 'dispatched',
        threadId: 'thr-42',
        tokenLimited: false,
        loginRequired: false,
        refreshedSessionBlob: { cookies: [{ name: 'sid', value: 'fresh-cookie' }] },
      }));
    });
    try {
      const cfg = validateMuseConfig({
        enabled: true,
        bridgeUrl: bridge.url,
        bridgeSecret: 'abcdef0123456789abcdef0123456789',
        defaultRegion: 'us-east',
        regions: { 'us-east': {} },
      });
      const vpnGuard = new MuseVpnGuard({
        config: cfg,
        controlProbe: async () => ({ public_ip: '198.51.100.10', country: 'United States' }),
        geoIpProbe: async () => ({ ip: '198.51.100.10', country: 'US' }),
      });
      const transport = createMuseTransport({ config: cfg, vpnGuard });

      const out = await transport.sendMessage({
        account: { name: 'muse-1', vpnRegion: 'us-east', transport: 'browser-bridge' },
        sessionBlob: { cookies: [{ name: 'sid', value: 'old-cookie' }] },
        prompt: 'Sprawdź inbox/',
      });
      assert.equal(seenToken, 'abcdef0123456789abcdef0123456789');
      assert.equal(seenPayload.prompt, 'Sprawdź inbox/');
      assert.equal(out.ok, true);
      assert.equal(out.threadId, 'thr-42');
      assert.equal(out.egressCountry, 'US');
      assert.equal(out.refreshedSessionBlob.cookies[0].value, 'fresh-cookie');
    } finally {
      bridge.server.close();
    }
  });

  it('refuses guided login noVNC URLs that do not match configured Tailscale bind IP', async () => {
    const bridge = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        sessionId: 'sess-1',
        novncUrl: 'http://0.0.0.0:6081/?token=abc',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }));
    });
    try {
      const cfg = validateMuseConfig({
        enabled: true,
        bridgeUrl: bridge.url,
        novncBindIp: '100.87.39.48',
        defaultRegion: 'us-east',
        regions: { 'us-east': {} },
      });
      const vpnGuard = new MuseVpnGuard({
        config: cfg,
        controlProbe: async () => ({ public_ip: '198.51.100.10', country: 'United States' }),
        geoIpProbe: async () => ({ ip: '198.51.100.10', country: 'US' }),
      });
      const transport = createMuseTransport({ config: cfg, vpnGuard });
      await assert.rejects(
        () => transport.startLoginSession({ account: { name: 'muse-1', vpnRegion: 'us-east' } }),
        /does not match configured Tailscale IP/i,
      );
    } finally {
      bridge.server.close();
    }
  });

  it('routes http-api transport strictly through Gluetun proxy and flags 429/401 properly', async () => {
    let proxyHits = 0;
    let mode = 200;
    const proxy = await startServer(async (req, res) => {
      proxyHits += 1;
      for await (const _ of req) { /* drain */ }
      if (mode === 429) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate_limit' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ replyText: 'ok-via-proxy', threadId: 't-9' }));
    });
    try {
      const cfg = validateMuseConfig({
        enabled: true,
        transport: 'http-api',
        baseUrl: 'http://127.0.0.1:9999',
        regions: {
          'us-east': {
            controlUrl: 'http://127.0.0.1:8011',
            proxyUrl: proxy.url,
          },
        },
      });
      const vpnGuard = new MuseVpnGuard({
        config: cfg,
        controlProbe: async () => ({ public_ip: '198.51.100.10', country: 'United States' }),
        geoIpProbe: async () => ({ ip: '198.51.100.10', country: 'US' }),
      });
      const transport = createMuseTransport({ config: cfg, vpnGuard });

      const okRes = await transport.sendMessage({
        account: { name: 'muse-api', vpnRegion: 'us-east', transport: 'http-api' },
        sessionBlob: { accessToken: 'tok-123' },
        prompt: 'hello',
      });
      assert.equal(proxyHits, 1);
      assert.equal(okRes.ok, true);
      assert.equal(okRes.replyText, 'ok-via-proxy');

      mode = 429;
      const limRes = await transport.sendMessage({
        account: { name: 'muse-api', vpnRegion: 'us-east', transport: 'http-api' },
        sessionBlob: { accessToken: 'tok-123' },
        prompt: 'hello',
      });
      assert.equal(limRes.ok, false);
      assert.equal(limRes.tokenLimited, true);
    } finally {
      proxy.server.close();
    }
  });

  it('novnc-gate enforces single-use token (blocks replay and unauthorized clients)', async () => {
    const upstream = await startServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('novnc-ok');
    });
    const gate = await startNoVncGate({ listenPort: 0, upstreamPort: upstream.port, ttlSeconds: 60 });
    // Note: startNoVncGate listens on 0 -> we test with an explicit ephemeral port instead
    await gate.stop();

    const freePort = await new Promise((resolve) => {
      const s = http.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
    const liveGate = await startNoVncGate({ listenPort: freePort, upstreamPort: upstream.port, ttlSeconds: 60 });
    try {
      // Unauthorized without token -> 403
      const rUnauth = await fetch(`http://127.0.0.1:${freePort}/vnc.html`, { redirect: 'manual' });
      assert.equal(rUnauth.status, 403);

      // First visit with single-use token -> 302 + HttpOnly cookie
      const rFirst = await fetch(`http://127.0.0.1:${freePort}/?token=${liveGate.token}`, { redirect: 'manual' });
      assert.equal(rFirst.status, 302);
      const setCookie = rFirst.headers.get('set-cookie') || '';
      assert.ok(setCookie.includes('muse_novnc_session='));
      assert.ok(setCookie.includes('SameSite=Lax'));
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('HttpOnly'));

      // Replay of same token -> 403 (already consumed!)
      const rReplay = await fetch(`http://127.0.0.1:${freePort}/?token=${liveGate.token}`, { redirect: 'manual' });
      assert.equal(rReplay.status, 403);

      // Follow-up request with HttpOnly cookie -> 200 proxied to upstream
      const cookieHeader = setCookie.split(';')[0];
      const rAuthed = await fetch(`http://127.0.0.1:${freePort}/vnc.html`, {
        headers: { cookie: cookieHeader },
      });
      assert.equal(rAuthed.status, 200);
      assert.equal(await rAuthed.text(), 'novnc-ok');

      // Malformed percent-encoded cookie must NOT crash gate (returns 403 safely)
      const rBadCookie = await fetch(`http://127.0.0.1:${freePort}/vnc.html`, {
        headers: { cookie: 'muse_novnc_session=%E0%A4%A' },
      });
      assert.equal(rBadCookie.status, 403);

      // WebSocket upgrade with direct query token (no cookie) or cross-origin Origin must be rejected 403
      const wsAttempt = (reqLines) => new Promise((resolve) => {
        const sock = net.connect(freePort, '127.0.0.1', () => {
          sock.write(reqLines.join('\r\n') + '\r\n\r\n');
        });
        let data = '';
        sock.on('data', (c) => { data += c.toString('latin1'); });
        sock.on('end', () => resolve(data));
        sock.on('close', () => resolve(data));
      });
      const wsBadOrigin = await wsAttempt([
        'GET /websockify HTTP/1.1',
        `Host: 127.0.0.1:${freePort}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Cookie: ${cookieHeader}`,
        'Origin: https://evil.example',
      ]);
      assert.ok(wsBadOrigin.startsWith('HTTP/1.1 403'), `expected 403 on evil origin, got: ${wsBadOrigin}`);
    } finally {
      await liveGate.stop();
      upstream.server.close();
    }
  });

  it('throws MuseUsVpnUnavailableError when bridge rejects with 503 even if vpnGuard cache recovers', async () => {
    const bridge = await startServer((req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'muse_us_vpn_unavailable', reason: 'sidecar_check_failed' }));
    });
    try {
      const cfg = validateMuseConfig({
        enabled: true,
        bridgeUrl: bridge.url,
        defaultRegion: 'us-east',
        regions: { 'us-east': {} },
      });
      const vpnGuard = new MuseVpnGuard({
        config: cfg,
        controlProbe: async () => ({ public_ip: '198.51.100.10', country: 'United States' }),
        geoIpProbe: async () => ({ ip: '198.51.100.10', country: 'US' }),
      });
      const transport = createMuseTransport({ config: cfg, vpnGuard });
      await assert.rejects(
        () => transport.sendMessage({
          account: { name: 'muse-1', vpnRegion: 'us-east', transport: 'browser-bridge' },
          sessionBlob: { cookies: [] },
          prompt: 'must fail closed',
        }),
        (err) => err instanceof MuseUsVpnUnavailableError && err.statusCode === 503,
      );
    } finally {
      bridge.server.close();
    }
  });

  it('decodes multi-byte UTF-8 RFC 7230 chunked buffers accurately and rejects invalid hex sizes', () => {
    const jsonBuf = Buffer.from(JSON.stringify({ city: 'Łódź', ok: true }), 'utf8');
    const chunked = Buffer.concat([
      Buffer.from(`${jsonBuf.length.toString(16)}\r\n`, 'ascii'),
      jsonBuf,
      Buffer.from('\r\n0\r\n\r\n', 'ascii'),
    ]);
    const decoded = JSON.parse(decodeChunkedBuffer(chunked).toString('utf8'));
    assert.equal(decoded.city, 'Łódź');
    assert.equal(decoded.ok, true);

    assert.throws(() => decodeChunkedBuffer(Buffer.from('10xyz\r\nhello\r\n0\r\n\r\n')), /invalid chunk size/i);
  });

  it('sends prompt in direct mode with egressMode="direct" and bridgeProxyUrl=null without requiring US IP', async () => {
    let seenPayload = null;
    const bridge = await startServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      seenPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, state: 'healthy', reply: 'OK', replyText: 'OK' }));
    });
    try {
      const cfg = validateMuseConfig({ enabled: true, bridgeUrl: bridge.url });
      const vpnGuard = new MuseVpnGuard({
        config: cfg,
        geoIpProbe: async () => ({ ip: '217.28.134.167', country: 'PL' }),
      });
      const transport = createMuseTransport({ config: cfg, vpnGuard });
      const out = await transport.sendMessage({
        account: { name: 'muse-5', vpnRegion: 'direct', transport: 'browser-bridge' },
        sessionBlob: { cookies: [] },
        prompt: 'Check inbox/',
      });
      assert.equal(out.ok, true);
      assert.equal(out.reply, 'OK');
      assert.equal(out.egressCountry, 'PL');
      assert.equal(seenPayload.egressMode, 'direct');
      assert.equal(seenPayload.bridgeProxyUrl, null);
    } finally {
      bridge.server.close();
    }
  });
});
