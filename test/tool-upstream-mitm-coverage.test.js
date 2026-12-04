import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeToolPairs } from '../src/tool-pair-sanitize.js';
import { proxyFetch, upstreamFetch, upstreamPoolStatus } from '../src/upstream-fetch.js';
import { resetUpstreamProxy, setUpstreamProxy } from '../src/upstream-proxy.js';
import { generateCertChainAsync } from '../src/x509.js';
import { allowLoopbackForward } from '../src/forward-target.js';
import {
  TEST_HOST,
  caCertPath,
  connectAuthorized,
  connectPinToken,
  createConnectHandler,
  createLeafCertManager,
  ensureCerts,
  hostMode,
  leafCovers,
  mitmHosts,
  parseConnectAuthority,
  registerMitmHandlers,
  resolveConnectAuth,
  resolveConnectPin,
  upgradeUpstreamFor,
} from '../src/mitm.js';

function startConnectProxy(t) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    const sockets = new Set();
    server.on('connect', (req, clientSock, head) => {
      sockets.add(clientSock);
      clientSock.on('close', () => sockets.delete(clientSock));
      const [host, portStr] = req.url.split(':');
      const up = net.connect(Number(portStr), host, () => {
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) up.write(head);
        up.pipe(clientSock);
        clientSock.pipe(up);
      });
      sockets.add(up);
      up.on('close', () => sockets.delete(up));
      up.on('error', () => {
        try { clientSock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch { /* ignore */ }
        clientSock.destroy();
      });
      clientSock.on('error', () => up.destroy());
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      t.after(() => {
        for (const s of sockets) s.destroy();
        return new Promise((done) => server.close(() => done()));
      });
      resolve({ server, port: server.address().port });
    });
  });
}

describe('tool-pair-sanitize positional pruning & coalescing', () => {
  it('returns identical Buffer reference for non-buffer, empty, non-messages, non-JSON, fast-path, invalid JSON, and valid pairs', () => {
    assert.equal(sanitizeToolPairs(null, '/v1/messages', 'application/json'), null);
    assert.equal(sanitizeToolPairs('str', '/v1/messages', 'application/json'), 'str');
    const empty = Buffer.alloc(0);
    assert.equal(sanitizeToolPairs(empty, '/v1/messages', 'application/json'), empty);

    const plain = Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(sanitizeToolPairs(plain, '/v1/complete', 'application/json'), plain);
    assert.equal(sanitizeToolPairs(plain, null, 'application/json'), plain);
    assert.equal(sanitizeToolPairs(plain, '/v1/messages', 'text/plain'), plain);
    assert.equal(sanitizeToolPairs(plain, '/v1/messages', 'application/json'), plain);

    const badJson = Buffer.from('{"tool_use": broken');
    assert.equal(sanitizeToolPairs(badJson, '/v1/messages', 'application/json'), badJson);

    const noMsgs = Buffer.from(JSON.stringify({ type: 'tool_use', messages: 'not-an-array' }));
    assert.equal(sanitizeToolPairs(noMsgs, '/v1/messages', 'application/json'), noMsgs);

    const valid = Buffer.from(JSON.stringify({
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] },
      ],
    }));
    assert.equal(sanitizeToolPairs(valid, '/v1/messages', 'application/json'), valid);
  });

  it('strips orphaned tool_use, orphaned tool_result, and separated pairs, dropping empty turns and coalescing same-role neighbors', () => {
    // 1. Orphaned tool_use + orphaned tool_result separated by intervening message
    const separated = Buffer.from(JSON.stringify({
      messages: [
        { role: 'assistant', content: [{ type: 'text', text: 'calling' }, { type: 'tool_use', id: 'tu_sep' }] },
        { role: 'user', content: 'intervening' },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_sep', content: 'late' }] },
      ],
    }));
    const cleaned = JSON.parse(sanitizeToolPairs(separated, '/v1/messages', 'application/json').toString('utf8'));
    assert.equal(cleaned.messages.length, 2);
    assert.deepEqual(cleaned.messages[0].content, [{ type: 'text', text: 'calling' }]);
    assert.equal(cleaned.messages[1].content, 'intervening');

    // 2. Dropping emptied user message coalesces adjacent assistant turns (string + array content)
    const coalesce = Buffer.from(JSON.stringify({
      messages: [
        { role: 'assistant', content: 'first part' },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'orphan_id', content: 'x' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'second part' }] },
      ],
    }));
    const merged = JSON.parse(sanitizeToolPairs(coalesce, '/v1/messages', 'application/json').toString('utf8'));
    assert.equal(merged.messages.length, 1);
    assert.equal(merged.messages[0].role, 'assistant');
    assert.deepEqual(merged.messages[0].content, [
      { type: 'text', text: 'first part' },
      { type: 'text', text: 'second part' },
    ]);

    // 3. Unrecognized content shape (number) declines coalescing without corrupting
    const weirdContent = Buffer.from(JSON.stringify({
      messages: [
        { role: 'assistant', content: 42 },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'orphan_2', content: 'x' }] },
        { role: 'assistant', content: 'after' },
      ],
    }));
    const preserved = JSON.parse(sanitizeToolPairs(weirdContent, '/v1/messages', 'application/json').toString('utf8'));
    assert.equal(preserved.messages.length, 2);
    assert.equal(preserved.messages[0].content, 42);
    assert.equal(preserved.messages[1].content, 'after');

    // 4. Cascading multi-pass prune:
    // Pass 1 drops msg[0] (empty after orphan tool_result removed) OR drops msg[2] (empty)
    // exposing a newly-adjacent pair or coalescing two turns
    const cascade = Buffer.from(JSON.stringify({
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_a' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_a', content: 'ok' }, { type: 'tool_use', id: 'tu_b' }] },
        { role: 'assistant', content: [{ type: 'tool_result', tool_use_id: 'tu_missing', content: 'bad' }] },
        { role: 'user', content: 'tail' },
      ],
    }));
    const cascaded = JSON.parse(sanitizeToolPairs(cascade, '/v1/messages', 'application/json').toString('utf8'));
    // msg[2] emptied & dropped -> msg[1] (user) and msg[3] (user) coalesced; tu_b had no result so stripped
    assert.equal(cascaded.messages.length, 2);
    assert.equal(cascaded.messages[1].role, 'user');
    assert.ok(cascaded.messages[1].content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'tu_a'));
    assert.ok(cascaded.messages[1].content.some((b) => b.type === 'text' && b.text === 'tail'));
  });
});

describe('upstream-fetch pooling, timeouts, proxy tunnels & stream adaptation', () => {
  it('supports JSON/text/arrayBuffer, multi-value headers, coerced body, headers timeout, abort & stream cancel/error', async (t) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/echo') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': ['a=1', 'b=2'],
            'X-Custom': 'val',
          });
          res.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString('utf8') }));
        });
      } else if (req.url === '/slow-headers') {
        const timer = setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200);
            res.end('late');
          }
        }, 5000);
        timer.unref();
        req.on('close', () => clearTimeout(timer));
      } else if (req.url === '/stream-cancel') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('chunk-1\n');
        const iv = setInterval(() => {
          if (!res.destroyed) res.write('more\n');
        }, 20);
        iv.unref();
        res.on('close', () => clearInterval(iv));
      } else if (req.url === '/stream-drop') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Transfer-Encoding': 'chunked' });
        res.write('partial');
        setTimeout(() => req.socket.destroy(), 20);
      } else if (req.url === '/backpressure') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        for (let i = 0; i < 40; i++) res.write(Buffer.alloc(4096, 65));
        res.end();
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((done) => server.close(() => done())));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Pool status snapshot
    const statusBefore = upstreamPoolStatus();
    assert.equal(typeof statusBefore.perOriginLimit, 'number');
    assert.equal(typeof statusBefore.maxQueue, 'number');

    // Non-string/non-Buffer body coerced via String(body) + headers.get/entries + json()
    const rJson = await upstreamFetch(`${base}/echo`, { method: 'POST', body: 12345, queueTimeoutMs: 5000 });
    assert.equal(rJson.ok, true);
    assert.equal(rJson.headers.get('set-cookie'), 'a=1, b=2');
    assert.equal(rJson.headers.get('x-missing'), null);
    const hdrEntries = [...rJson.headers];
    assert.ok(hdrEntries.some(([k, v]) => k === 'x-custom' && v === 'val'));
    assert.deepEqual(await rJson.json(), { method: 'POST', body: '12345' });

    // text() & arrayBuffer()
    const rText = await upstreamFetch(`${base}/echo`, { method: 'POST', body: 'hello' });
    assert.match(await rText.text(), /"body":"hello"/);

    const rBuf = await upstreamFetch(`${base}/echo`, { method: 'GET' });
    const ab = await rBuf.arrayBuffer();
    assert.ok(ab instanceof ArrayBuffer && ab.byteLength > 0);

    // Headers timeout -> AGENTLB_HEADERS_TIMEOUT
    await assert.rejects(
      () => upstreamFetch(`${base}/slow-headers`, { headersTimeoutMs: 40 }),
      (err) => err.code === 'AGENTLB_HEADERS_TIMEOUT',
    );

    // Pre-aborted signal -> rejects at admission gate
    const preCtrl = new AbortController();
    preCtrl.abort(new Error('already-aborted'));
    await assert.rejects(
      () => upstreamFetch(`${base}/echo`, { signal: preCtrl.signal }),
      /already-aborted/,
    );

    // Mid-flight abort while awaiting headers
    const midCtrl = new AbortController();
    setTimeout(() => midCtrl.abort(new Error('mid-flight-abort')), 30);
    await assert.rejects(
      () => upstreamFetch(`${base}/slow-headers`, { signal: midCtrl.signal }),
      /mid-flight-abort/,
    );

    // Stream cancel() destroys upstream socket cleanly
    const rCancel = await upstreamFetch(`${base}/stream-cancel`);
    const reader = rCancel.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    await reader.cancel();

    // Mid-stream socket drop triggers controller.error or premature end
    const rDrop = await upstreamFetch(`${base}/stream-drop`);
    const dropReader = rDrop.body.getReader();
    let sawErrorOrEnd = false;
    try {
      for (;;) {
        const { done } = await dropReader.read();
        if (done) { sawErrorOrEnd = true; break; }
      }
    } catch {
      sawErrorOrEnd = true;
    }
    assert.equal(sawErrorOrEnd, true);

    // Backpressure multi-chunk stream read
    const rBp = await upstreamFetch(`${base}/backpressure`);
    const bpText = await rBp.text();
    assert.equal(bpText.length, 40 * 4096);
  });

  it('routes proxyFetch, pooledFetch (upstreamProxy), and proxiedFetch (sx) through CONNECT tunnels and surfaces tunnel errors', async (t) => {
    t.after(() => resetUpstreamProxy());

    const targetHttp = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'http-target' }));
    });
    await new Promise((r) => targetHttp.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((done) => targetHttp.close(() => done())));
    const httpPort = targetHttp.address().port;

    const chain = await generateCertChainAsync(['localhost']);
    const targetHttps = https.createServer({ key: chain.leafKeyPem, cert: chain.leafCertPem }, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'https-sx' }));
    });
    await new Promise((r) => targetHttps.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((done) => targetHttps.close(() => done())));
    const httpsPort = targetHttps.address().port;

    const proxy = await startConnectProxy(t);

    // 1. Direct proxyFetch (no upstream proxy)
    setUpstreamProxy({ proxy: null, source: 'none', noProxy: null });
    const directRes = await proxyFetch(`http://127.0.0.1:${httpPort}/direct`);
    assert.deepEqual(await directRes.json(), { via: 'http-target' });

    // 2. Proxied proxyFetch + upstreamFetch via upstreamProxy
    setUpstreamProxy({
      proxy: { host: '127.0.0.1', port: proxy.port, username: null, password: null },
      source: 'config',
      noProxy: null,
    });
    const viaProxy1 = await proxyFetch(`http://127.0.0.1:${httpPort}/p1`);
    assert.deepEqual(await viaProxy1.json(), { via: 'http-target' });

    const viaProxy2 = await upstreamFetch(`http://127.0.0.1:${httpPort}/p2`);
    assert.deepEqual(await viaProxy2.json(), { via: 'http-target' });

    // 3. proxiedFetch via mock sx (success through CONNECT + TLS)
    const sxOk = {
      isProvisioned: () => true,
      getProxy: () => ({ host: '127.0.0.1', port: proxy.port, username: null, password: null }),
      tlsOptions: { ca: chain.caCertPem, checkServerIdentity: () => undefined },
    };
    const viaSx = await upstreamFetch(`https://localhost:${httpsPort}/sx`, {}, sxOk, true);
    assert.deepEqual(await viaSx.json(), { via: 'https-sx' });

    // 4. proxiedFetch via mock sx error callback (closed proxy port)
    const closedSrv = net.createServer();
    await new Promise((r) => closedSrv.listen(0, '127.0.0.1', r));
    const deadPort = closedSrv.address().port;
    await new Promise((r) => closedSrv.close(r));
    const sxBad = {
      isProvisioned: () => true,
      getProxy: () => ({ host: '127.0.0.1', port: deadPort, username: null, password: null }),
      tlsOptions: { ca: chain.caCertPem },
    };
    await assert.rejects(() => upstreamFetch(`https://localhost:${httpsPort}/sx-fail`, {}, sxBad, true));
  });
});

describe('mitm certificate helpers, auth/pin resolution & CONNECT handler', () => {
  it('covers cert helpers, leafCovers failures, atomicWrite error cleanup, hostMode, parseConnectAuthority, and upgradeUpstreamFor', async (t) => {
    assert.ok(caCertPath().endsWith('agentlb-ca.pem'));

    // parseConnectAuthority
    assert.deepEqual(parseConnectAuthority('API.ANTHROPIC.COM.:443'), { host: 'api.anthropic.com', port: 443 });
    assert.deepEqual(parseConnectAuthority('[::1]:8443'), { host: '::1', port: 8443 });
    assert.deepEqual(parseConnectAuthority('example.com'), { host: 'example.com', port: 443 });
    assert.equal(parseConnectAuthority(':443'), null);
    assert.equal(parseConnectAuthority('example.com:0'), null);
    assert.equal(parseConnectAuthority('example.com:70000'), null);
    assert.equal(parseConnectAuthority('bad host:443'), null);

    // hostMode & mitmHosts & upgradeUpstreamFor
    const cfg = {
      upstream: 'https://api.anthropic.com',
      accounts: [{ type: 'oauth', provider: 'codex' }],
    };
    assert.ok(mitmHosts(cfg).includes('api.anthropic.com'));
    assert.equal(hostMode(TEST_HOST, cfg), 'test');
    assert.equal(hostMode('api.anthropic.com', cfg), 'rewrite');
    assert.equal(hostMode('chatgpt.com', cfg), 'rewrite');
    assert.equal(hostMode('platform.claude.com', cfg), 'tunnel'); // never intercepted
    assert.equal(hostMode('example.net', cfg), 'tunnel');

    assert.equal(upgradeUpstreamFor('', cfg, 'https://api.anthropic.com'), null);
    assert.equal(upgradeUpstreamFor('api.anthropic.com:443', cfg, 'https://api.anthropic.com'), 'https://api.anthropic.com');
    assert.equal(upgradeUpstreamFor('chatgpt.com:443', cfg, 'https://api.anthropic.com'), 'https://chatgpt.com');
    assert.equal(upgradeUpstreamFor('evil.example.com', cfg, 'https://api.anthropic.com'), null);

    // leafCovers negative cases
    const c1 = await generateCertChainAsync(['api.anthropic.com'], { caDays: 60, leafDays: 60 });
    const c2 = await generateCertChainAsync(['api.anthropic.com'], { caDays: 60, leafDays: 60 });
    assert.equal(leafCovers(c1.caCertPem, c1.leafCertPem, ['api.anthropic.com']), true);
    assert.equal(leafCovers('not-pem', c1.leafCertPem, ['api.anthropic.com']), false);
    assert.equal(leafCovers(c2.caCertPem, c1.leafCertPem, ['api.anthropic.com']), false); // CA mismatch
    assert.equal(leafCovers(c1.caCertPem, c1.leafCertPem, ['other.example.com']), false); // missing SAN
    assert.equal(leafCovers(c1.caCertPem, c1.leafCertPem, ['api.anthropic.com'], Date.now() + 45 * 86400_000), false); // <30d left

    // atomicWrite failure path when certDir is read-only (only enforced for non-root)
    if (process.getuid?.() !== 0) {
      const origCfg = process.env.AGENT_LB_CONFIG;
      const roDir = mkdtempSync(join(tmpdir(), 'mitm-ro-'));
      chmodSync(roDir, 0o500);
      process.env.AGENT_LB_CONFIG = join(roDir, 'config.json');
      t.after(() => {
        process.env.AGENT_LB_CONFIG = origCfg;
        chmodSync(roDir, 0o700);
        rmSync(roDir, { recursive: true, force: true });
      });
      await assert.rejects(() => ensureCerts(['api.anthropic.com']), { code: 'EACCES' });
    }
  });

  it('covers connectPinToken, resolveConnectPin, resolveConnectAuth, connectAuthorized, and createLeafCertManager', async () => {
    const basic = (s) => `Basic ${Buffer.from(s).toString('base64')}`;
    const mgr = { accounts: [{ name: 'acct-a' }] };

    assert.equal(connectPinToken({ headers: {} }), null);
    assert.equal(connectPinToken({ headers: { 'proxy-authorization': 'Bearer tok' } }), null);
    assert.equal(connectPinToken({ headers: { 'proxy-authorization': basic('acct-a:') } }), 'acct-a');
    assert.equal(connectPinToken({ headers: { 'proxy-authorization': basic('nocolon') } }), 'nocolon');

    // resolveConnectPin
    assert.deepEqual(resolveConnectPin({ headers: {} }, mgr, 'secret'), { pin: null, error: null });
    assert.deepEqual(resolveConnectPin({ headers: { 'proxy-authorization': basic('secret:') } }, mgr, 'secret'), { pin: null, error: null });
    assert.deepEqual(resolveConnectPin({ headers: { 'proxy-authorization': basic('acct-a:') } }, mgr, 'secret'), { pin: 'acct-a', error: null });
    const badPin = resolveConnectPin({ headers: { 'proxy-authorization': basic('secret-typo:') } }, mgr, 'secret');
    assert.equal(badPin.pin, null);
    assert.match(badPin.error, /Unknown account pin "se…"/);

    // resolveConnectAuth & connectAuthorized
    const remoteSock = { remoteAddress: '203.0.113.10' };
    const localSock = { remoteAddress: '127.0.0.1' };
    assert.equal(resolveConnectAuth({ headers: {} }, remoteSock, {}).ok, true);
    assert.equal(resolveConnectAuth({ headers: {} }, localSock, { apiKey: 'k1' }).ok, false);
    assert.equal(resolveConnectAuth({ headers: {} }, localSock, { apiKey: 'k1', trustLoopback: true }).ok, true);
    assert.equal(resolveConnectAuth({ headers: {} }, remoteSock, { apiKey: 'k1' }).ok, false);
    assert.equal(resolveConnectAuth({ headers: { 'proxy-authorization': 'Bearer k1' } }, remoteSock, { apiKey: 'k1' }).ok, true);
    assert.equal(resolveConnectAuth({ headers: { 'proxy-authorization': basic('user:k1') } }, remoteSock, { apiKey: 'k1' }).ok, true);
    // Basic user fallback when password doesn't match
    assert.equal(resolveConnectAuth({ headers: { 'proxy-authorization': basic('k1:wrongpass') } }, remoteSock, { apiKey: 'k1' }).ok, true);
    assert.equal(connectAuthorized({ headers: { 'proxy-authorization': 'Bearer k1' } }, remoteSock, 'k1'), true);
    assert.equal(connectAuthorized({ headers: {} }, remoteSock, 'k1'), false);

    // createLeafCertManager dynamic refresh, coalescing & fallback loop
    let calls = 0;
    const config = { upstream: 'https://api.anthropic.com', accounts: [] };
    const certMgr = createLeafCertManager({
      config,
      ensureCertsFn: async (hosts) => {
        calls++;
        const chain = await generateCertChainAsync(hosts, { caDays: 60, leafDays: 60 });
        return { caCertPem: chain.caCertPem, leafCertPem: chain.leafCertPem, leafKeyPem: chain.leafKeyPem };
      },
    });
    assert.equal(certMgr.isInitialized(), false);
    assert.equal(await certMgr.refreshHosts(), null);

    const [l1, l2] = await Promise.all([certMgr.getLeaf('api.anthropic.com'), certMgr.getLeaf('api.anthropic.com')]);
    assert.equal(certMgr.isInitialized(), true);
    assert.equal(calls, 1);
    assert.equal(l1.generation, l2.generation);

    // Force 3-attempt fallback path where new host is never included in SAN
    let fallbackCalls = 0;
    const stubbornMgr = createLeafCertManager({
      config: { upstream: 'https://api.anthropic.com', accounts: [] },
      ensureCertsFn: async () => {
        fallbackCalls++;
        const chain = await generateCertChainAsync(['other.example.com'], { caDays: 60, leafDays: 60 });
        return { caCertPem: chain.caCertPem, leafCertPem: chain.leafCertPem, leafKeyPem: chain.leafKeyPem };
      },
    });
    const fbLeaf = await stubbornMgr.getLeaf('api.anthropic.com');
    assert.ok(fbLeaf.cert);
    assert.ok(fallbackCalls >= 1);
  });

  it('exercises createConnectHandler auth 407, invalid target 400, quota/relay 403, blind tunnel (403/200/502/self-loop), test host, and rewrite upgrade events', async (t) => {
    t.after(() => registerMitmHandlers(null));

    // Verify registerMitmHandlers delete branch + missing handler rejection
    registerMitmHandlers({
      createProxyRequestListener: () => (_req, res) => { res.writeHead(200); res.end('ok'); },
      relayUpgrade: () => {},
      refuseCodexWebSocket: () => false,
    });
    registerMitmHandlers({ relayUpgrade: null });

    const leafChain = await generateCertChainAsync(['api.anthropic.com', TEST_HOST], { caDays: 60, leafDays: 60 });
    const leaf = { key: leafChain.leafKeyPem, cert: leafChain.leafCertPem, generation: 1 };

    // 1. Direct handler invocation with missing relayUpgrade -> 502 on rewrite
    const badHandler = createConnectHandler({
      config: { upstream: 'https://api.anthropic.com', accounts: [] },
      accountManager: { accounts: [] },
      ensureLeaf: async () => leaf,
    });
    const fakeSock = {
      remoteAddress: '127.0.0.1',
      written: '',
      destroyed: false,
      on() {},
      write(d) { this.written += String(d); },
      destroy() { this.destroyed = true; },
    };
    badHandler({ url: 'api.anthropic.com:443', headers: {} }, fakeSock, Buffer.alloc(0));
    await new Promise((r) => setTimeout(r, 40));
    assert.match(fakeSock.written, /502 Bad Gateway/);

    // 2. Live CONNECT proxy server exercising all branches
    const echoSrv = net.createServer((s) => s.pipe(s));
    await new Promise((r) => echoSrv.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((done) => echoSrv.close(() => done())));
    const echoPort = echoSrv.address().port;

    const deadSrv = net.createServer();
    await new Promise((r) => deadSrv.listen(0, '127.0.0.1', r));
    const deadPort = deadSrv.address().port;
    await new Promise((r) => deadSrv.close(r));

    let refuseCodex = false;
    let relayCalls = 0;
    let leafGen = 1;
    let failLeaf = false;

    const config = {
      upstream: 'https://api.anthropic.com',
      accounts: [],
      mitm: { http1Only: true },
      proxy: {
        apiKey: 'admin-key',
        trustLoopback: false,
        clientKeys: [
          { name: 'no-relay', key: 'norelay-key', relay: false },
        ],
      },
    };
    const handler = createConnectHandler({
      config,
      accountManager: { accounts: [{ name: 'acct-1' }] },
      ensureLeaf: async () => {
        if (failLeaf) throw new Error('leaf gen failed');
        return { key: leafChain.leafKeyPem, cert: leafChain.leafCertPem, generation: leafGen };
      },
      createProxyRequestListener: () => (_req, res) => { res.writeHead(200); res.end('proxied'); },
      relayUpgrade: (_req, sock) => {
        relayCalls++;
        sock.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
      },
      refuseCodexWebSocket: (_req, sock) => {
        if (!refuseCodex) return false;
        sock.end('HTTP/1.1 426 Upgrade Required\r\n\r\n');
        return true;
      },
    });

    const proxySrv = http.createServer();
    proxySrv.on('connect', handler);
    await new Promise((r) => proxySrv.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((done) => proxySrv.close(() => done())));
    const proxyPort = proxySrv.address().port;

    const sendRawConnect = (target, headers = {}, extraAfterConnect = null) => new Promise((resolve, reject) => {
      const sock = net.connect(proxyPort, '127.0.0.1', () => {
        const hdrLines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
        sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${hdrLines}\r\n`);
        if (extraAfterConnect) sock.write(extraAfterConnect);
      });
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('latin1');
        if (buf.includes('\r\n\r\n')) {
          sock.destroy();
          resolve(buf);
        }
      });
      sock.on('end', () => resolve(buf));
      sock.on('error', reject);
    });

    const adminAuth = { 'Proxy-Authorization': 'Bearer admin-key' };
    const noRelayAuth = { 'Proxy-Authorization': 'Bearer norelay-key' };

    // 407 missing auth
    assert.match(await sendRawConnect('example.com:443'), /^HTTP\/1\.1 407 /);
    // 400 invalid authority
    assert.match(await sendRawConnect(':443', adminAuth), /^HTTP\/1\.1 400 /);
    // 403 relay policy disabled for client key on blind tunnel
    assert.match(await sendRawConnect('example.com:443', noRelayAuth), /^HTTP\/1\.1 403 /);
    // 403 blind tunnel to loopback refused before allowLoopbackForward
    assert.match(await sendRawConnect(`127.0.0.1:${echoPort}`, adminAuth), /^HTTP\/1\.1 403 /);
    // 403 blind tunnel to link-local refused
    assert.match(await sendRawConnect('169.254.169.254:80', adminAuth), /^HTTP\/1\.1 403 /);

    // Enable allowLoopbackForward on proxySrv -> test echo, 502 dead port, and 403 self-loop
    allowLoopbackForward(proxySrv);
    const echoReply = await new Promise((resolve, reject) => {
      const sock = net.connect(proxyPort, '127.0.0.1', () => {
        sock.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\nProxy-Authorization: Bearer admin-key\r\n\r\n`);
      });
      let state = 'connect';
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString('latin1');
        if (state === 'connect' && buf.includes('\r\n\r\n')) {
          state = 'echo';
          buf = '';
          sock.write('PING-TUNNEL');
        } else if (state === 'echo' && buf.includes('PING-TUNNEL')) {
          sock.destroy();
          resolve(buf);
        }
      });
      sock.on('error', reject);
    });
    assert.equal(echoReply, 'PING-TUNNEL');

    // 502 ECONNREFUSED on dead port
    assert.match(await sendRawConnect(`127.0.0.1:${deadPort}`, adminAuth), /^HTTP\/1\.1 502 /);
    // 403 self-loop back to proxy's own port
    assert.match(await sendRawConnect(`127.0.0.1:${proxyPort}`, adminAuth), /^HTTP\/1\.1 403 /);

    // Rewrite mode: invalid Basic pin -> 407
    assert.match(
      await sendRawConnect('api.anthropic.com:443', {
        'Proxy-Authorization': `Basic ${Buffer.from('unknown-acct:admin-key').toString('base64')}`,
      }),
      /^HTTP\/1\.1 407 /,
    );

    // Test host mode: www.example.org answered locally over TLS
    const testBody = await new Promise((resolve, reject) => {
      const sock = net.connect(proxyPort, '127.0.0.1', () => {
        sock.write(`CONNECT ${TEST_HOST}:443 HTTP/1.1\r\nHost: ${TEST_HOST}:443\r\nProxy-Authorization: Bearer admin-key\r\n\r\n`);
      });
      let headerBuf = '';
      const onConnect = (d) => {
        headerBuf += d.toString('latin1');
        if (!headerBuf.includes('\r\n\r\n')) return;
        sock.removeListener('data', onConnect);
        const tlsSock = tls.connect({ socket: sock, ca: leafChain.caCertPem, servername: TEST_HOST }, () => {
          tlsSock.write(`GET /ping HTTP/1.1\r\nHost: ${TEST_HOST}\r\nConnection: close\r\n\r\n`);
        });
        let resp = '';
        tlsSock.on('data', (c) => { resp += c.toString('utf8'); });
        tlsSock.on('end', () => resolve(resp));
        tlsSock.on('error', reject);
      };
      sock.on('data', onConnect);
      sock.on('error', reject);
    });
    assert.match(testBody, /"agentlb":"mitm-proxy-ok"/);
    assert.match(testBody, /"path":"\/ping"/);

    // Test host ensureLeaf error -> 502
    failLeaf = true;
    assert.match(await sendRawConnect(`${TEST_HOST}:443`, adminAuth), /^HTTP\/1\.1 502 /);
    failLeaf = false;

    // Rewrite mode: Upgrade events over terminated TLS tunnel
    const runUpgrade = (authHdr, hostHdr) => new Promise((resolve, reject) => {
      const sock = net.connect(proxyPort, '127.0.0.1', () => {
        sock.write(`CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Authorization: ${authHdr}\r\n\r\n`);
      });
      let hdr = '';
      const onData = (d) => {
        hdr += d.toString('latin1');
        if (!hdr.includes('\r\n\r\n')) return;
        sock.removeListener('data', onData);
        const tlsSock = tls.connect({ socket: sock, ca: leafChain.caCertPem, servername: 'api.anthropic.com' }, () => {
          tlsSock.write(`GET /ws HTTP/1.1\r\nHost: ${hostHdr}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
        });
        let resp = '';
        tlsSock.on('data', (c) => { resp += c.toString('latin1'); });
        tlsSock.on('end', () => resolve(resp));
        tlsSock.on('close', () => resolve(resp));
        tlsSock.on('error', () => resolve(resp));
      };
      sock.on('data', onData);
      sock.on('error', reject);
    });

    // 1. Misdirected Host -> 421
    assert.match(await runUpgrade('Bearer admin-key', 'evil.example.com'), /^HTTP\/1\.1 421 /);
    // 2. Valid Host -> 101 via relayUpgrade (and bump leafGen to exercise setSecureContext upgrade!)
    leafGen = 2;
    assert.match(await runUpgrade('Bearer admin-key', 'api.anthropic.com'), /^HTTP\/1\.1 101 /);
    assert.equal(relayCalls, 1);
    // 3. refuseCodexWebSocket returning true -> 426
    refuseCodex = true;
    assert.match(await runUpgrade('Bearer admin-key', 'api.anthropic.com'), /^HTTP\/1\.1 426 /);
    refuseCodex = false;
    // 4. Client key with relay: false -> 403 inside terminated upgrade handler
    assert.match(await runUpgrade('Bearer norelay-key', 'api.anthropic.com'), /^HTTP\/1\.1 403 /);
  });
});
