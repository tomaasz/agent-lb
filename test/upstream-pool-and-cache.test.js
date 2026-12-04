import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS,
  DEFAULT_UPSTREAM_KEEPALIVE_MS,
  DEFAULT_UPSTREAM_MAX_FREE_SOCKETS,
  createUpstreamAgent,
  destroyUpstreamAgents,
  getUpstreamAgentConfig,
  upstreamFetch,
  upstreamPoolStatus,
} from '../src/upstream-fetch.js';
import { destroyAgyAgent, handleAgyCompletion, testAgyAccount } from '../src/agy-gateway.js';
import { AgyWorkerPool } from '../src/agy-workers.js';
import {
  DEFAULT_STATUS_CACHE_MAX_ENTRIES,
  DEFAULT_STATUS_CACHE_TTL_MS,
  StatusCache,
  buildCompactStatusPayload,
} from '../src/status-cache.js';
import {
  DEFAULT_STATE_DEBOUNCE_MS,
  DEFAULT_STATE_MAX_DELAY_MS,
  StateWriter,
} from '../src/state-writer.js';
import { getStatePath, loadState, saveState, writeJsonAtomic } from '../src/config.js';
import { observeTokenStream } from '../src/first-token.js';
import { peekSseHead } from '../src/stream-lifecycle.js';

function startServer(t, handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    const sockets = new Set();
    server.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      t.after(async () => {
        destroyUpstreamAgents();
        for (const s of sockets) s.destroy();
        await new Promise((done) => server.close(() => done()));
      });
      resolve({ server, port: server.address().port, sockets });
    });
  });
}

function nextTickDelay(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFakeReqRes() {
  const req = new EventEmitter();
  req.destroyed = false;
  req.complete = true;
  const res = new EventEmitter();
  res.headersSent = false;
  res.destroyed = false;
  res.writableEnded = false;
  res.statusCode = 0;
  res.headers = {};
  res.chunks = [];
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    res.headers = headers;
    res.headersSent = true;
  };
  res.write = (chunk) => {
    res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) res.write(chunk);
    res.writableEnded = true;
    res.emit('finish');
  };
  return { req, res };
}

describe('PERF-03: upstream-fetch LIFO keep-alive pool, stale-socket retry, zero-copy & permits', () => {
  it('exposes tuned LIFO keep-alive agent defaults and helper constructors', () => {
    assert.equal(DEFAULT_UPSTREAM_MAX_FREE_SOCKETS, 64);
    assert.equal(DEFAULT_UPSTREAM_KEEPALIVE_MS, 15_000);
    assert.equal(DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS, 25_000);

    const cfg = getUpstreamAgentConfig();
    assert.equal(cfg.scheduling, 'lifo');
    assert.ok(cfg.maxFreeSockets > 0 && cfg.maxFreeSockets <= cfg.maxSockets);
    assert.ok(cfg.keepAliveMsecs > 0);
    assert.ok(cfg.timeout > 0);

    const httpsCustom = createUpstreamAgent('https:', { maxFreeSockets: 4 });
    assert.ok(httpsCustom instanceof https.Agent);
    assert.equal(httpsCustom.options.scheduling, 'lifo');
    assert.equal(httpsCustom.maxFreeSockets, 4);
    httpsCustom.destroy();
  });

  it('retries once transparently on a stale reused keep-alive socket before headers and releases permit', async (t) => {
    destroyUpstreamAgents();
    let connCount = 0;
    let handledRequests = 0;
    let firstSocket = null;
    let armReset = false;
    let resetTriggered = false;

    const { server, port } = await startServer(t, (req, res) => {
      if (armReset && req.socket === firstSocket) {
        armReset = false;
        resetTriggered = true;
        firstSocket.resetAndDestroy();
        return;
      }
      req.resume();
      req.on('end', () => {
        handledRequests += 1;
        res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
        res.end(JSON.stringify({ req: handledRequests, connCount }));
      });
    });
    server.on('connection', (sock) => {
      connCount += 1;
      if (connCount === 1) firstSocket = sock;
    });

    const url = `http://127.0.0.1:${port}/v1/messages`;
    const r1 = await upstreamFetch(url, { method: 'POST', body: Buffer.from('{"a":1}') });
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), { req: 1, connCount: 1 });
    await nextTickDelay(20);
    assert.equal(upstreamPoolStatus().active, 0);

    // Arm the pooled idle socket to RST before sending headers on request 2.
    armReset = true;

    const r2 = await upstreamFetch(url, { method: 'POST', body: Buffer.from('{"a":2}') });
    assert.equal(r2.status, 200);
    const body2 = await r2.json();
    assert.equal(resetTriggered, true);
    assert.equal(body2.req, 2);
    assert.equal(body2.connCount, 2);
    await nextTickDelay(20);
    assert.equal(upstreamPoolStatus().active, 0);
  });

  it('NEVER retries on a fresh (non-reused) socket reset and releases permit', async (t) => {
    destroyUpstreamAgents();
    let connections = 0;
    const { server, port } = await startServer(t, () => {});
    server.on('connection', (sock) => {
      connections += 1;
      sock.once('data', () => sock.resetAndDestroy());
    });

    await assert.rejects(
      () => upstreamFetch(`http://127.0.0.1:${port}/fresh-reset`, { method: 'POST', body: Buffer.from('hi') }),
      (err) => ['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(err?.code),
    );
    assert.equal(connections, 1);
    await nextTickDelay(10);
    assert.equal(upstreamPoolStatus().active, 0);
  });

  it('NEVER retries after upstream response headers have arrived and releases permit on mid-stream reset', async (t) => {
    destroyUpstreamAgents();
    let requests = 0;
    const { port } = await startServer(t, (_req, res) => {
      requests += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"partial":true}\n\n');
      setTimeout(() => res.socket?.resetAndDestroy(), 15);
    });

    const res = await upstreamFetch(`http://127.0.0.1:${port}/mid-stream`, { method: 'POST', body: 'go' });
    assert.equal(res.status, 200);
    // Reading to completion either surfaces stream error or ends prematurely without retrying.
    try {
      await res.text();
    } catch {
      // expected abrupt reset
    }
    assert.equal(requests, 1);
    await nextTickDelay(20);
    assert.equal(upstreamPoolStatus().active, 0);
  });

  it('caps stale-socket retries at 1 (2 total attempts) and never retries when signal is aborted', async (t) => {
    destroyUpstreamAgents();
    const serverSockets = [];
    const { server, port } = await startServer(t, (_req, res) => {
      res.writeHead(200, { connection: 'keep-alive' });
      setTimeout(() => res.end('seed'), 25);
    });
    server.on('connection', (sock) => serverSockets.push(sock));

    const url = `http://127.0.0.1:${port}/cap-test`;
    // Open 2 concurrent connections so 2 idle keep-alive sockets sit in agent.freeSockets.
    const [s1, s2] = await Promise.all([upstreamFetch(url), upstreamFetch(url)]);
    await Promise.all([s1.text(), s2.text()]);
    await nextTickDelay(25);
    assert.equal(serverSockets.length, 2);

    let resetCount = 0;
    for (const sock of serverSockets) {
      sock.prependOnceListener('data', () => {
        resetCount += 1;
        sock.resetAndDestroy();
      });
    }

    // Attempt 0 hits pooled socket #2 (reusedSocket=true -> retries once);
    // Attempt 1 hits pooled socket #1 (reusedSocket=true, attempt=1 -> MUST NOT retry again!).
    await assert.rejects(
      () => upstreamFetch(url),
      (err) => ['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(err?.code),
    );
    assert.equal(resetCount, 2);
    await nextTickDelay(15);
    assert.equal(upstreamPoolStatus().active, 0);

    // Pre-aborted signal never retries or leaks a permit.
    const ctrl = new AbortController();
    ctrl.abort(new Error('already-gone'));
    await assert.rejects(
      () => upstreamFetch(url, { signal: ctrl.signal }),
      /already-gone/,
    );
    assert.equal(upstreamPoolStatus().active, 0);
  });

  it('supports zero-copy Buffer, Uint8Array slice, string, coerced body, GET/HEAD, response helpers, and destroyUpstreamAgents', async (t) => {
    destroyUpstreamAgents();
    const { port } = await startServer(t, (req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(204, { 'x-head': '1' });
        res.end();
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
        res.end(JSON.stringify({ method: req.method, body }));
      });
    });
    const base = `http://127.0.0.1:${port}`;

    // Buffer body + .json()
    const rBuf = await upstreamFetch(`${base}/buf`, { method: 'POST', body: Buffer.from('buf-payload') });
    assert.deepEqual(await rBuf.json(), { method: 'POST', body: 'buf-payload' });

    // Uint8Array subarray with non-zero byteOffset + .text()
    const backing = new Uint8Array([65, 66, 67, 68, 69]); // ABCDE
    const sub = backing.subarray(1, 4); // BCD
    const rU8 = await upstreamFetch(`${base}/u8`, { method: 'POST', body: sub });
    assert.deepEqual(JSON.parse(await rU8.text()), { method: 'POST', body: 'BCD' });

    // String body + .arrayBuffer()
    const rStr = await upstreamFetch(`${base}/str`, { method: 'POST', body: 'hello-utf8-ł' });
    const ab = await rStr.arrayBuffer();
    assert.deepEqual(JSON.parse(Buffer.from(ab).toString('utf8')), { method: 'POST', body: 'hello-utf8-ł' });

    // Non-string coerced body
    const rNum = await upstreamFetch(`${base}/num`, { method: 'POST', body: 42 });
    assert.deepEqual(await rNum.json(), { method: 'POST', body: '42' });

    // GET & HEAD
    const rGet = await upstreamFetch(`${base}/get`, { method: 'GET', body: 'ignored' });
    assert.deepEqual(await rGet.json(), { method: 'GET', body: '' });
    const rHead = await upstreamFetch(`${base}/head`, { method: 'HEAD' });
    assert.equal(rHead.status, 204);
    assert.equal(rHead.headers.get('x-head'), '1');
    await rHead.text();

    destroyUpstreamAgents();
    await nextTickDelay(15);
    assert.equal(upstreamPoolStatus().active, 0);
  });

  it('evicts idle sockets after agent timeout without cutting an active slow response on a reused socket', async (t) => {
    let n = 0;
    const { port } = await startServer(t, (_req, res) => {
      n += 1;
      const delay = n === 1 ? 5 : 220;
      setTimeout(() => {
        res.writeHead(200, { connection: 'keep-alive' });
        res.end(`ok-${n}`);
      }, delay);
    });

    const agent = createUpstreamAgent('http:', { timeout: 90, maxFreeSockets: 4 });
    t.after(() => agent.destroy());

    const doReq = () => new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '/slow', agent }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
          reused: req.reusedSocket,
        }));
      });
      req.on('error', reject);
      req.end();
    });

    const first = await doReq();
    assert.equal(first.status, 200);
    assert.equal(first.body, 'ok-1');
    await nextTickDelay(15);

    // Reused socket stays active past 90ms idle timeout (220ms response) and MUST complete cleanly.
    const second = await doReq();
    assert.equal(second.status, 200);
    assert.equal(second.body, 'ok-2');
    assert.equal(second.reused, true);
    await nextTickDelay(15);
    assert.ok(Object.keys(agent.freeSockets).length >= 1);

    // Sitting idle past 90ms evicts the free socket automatically.
    await nextTickDelay(160);
    assert.equal(Object.keys(agent.freeSockets).length, 0);
  });

  it('releases AdmissionGate permit when observeTokenStream + peekSseHead chain is cancelled', async (t) => {
    destroyUpstreamAgents();
    const { port } = await startServer(t, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: response.created\ndata: {"type":"response.created"}\n\n');
      res.write('event: error\ndata: {"type":"error","error":{"code":"rate_limit_exceeded"}}\n\n');
      // Keep open like a lingering SSE stream until cancelled.
      const timer = setInterval(() => {
        if (!res.destroyed) res.write(': ping\n\n');
      }, 20);
      timer.unref?.();
      res.on('close', () => clearInterval(timer));
    });

    let tokenSeen = false;
    const res = await upstreamFetch(`http://127.0.0.1:${port}/sse`, { method: 'POST', body: '{}' });
    assert.equal(upstreamPoolStatus().active, 1);
    const observed = observeTokenStream(res.body, () => { tokenSeen = true; });
    const peeked = await peekSseHead(observed, { maxBytes: 4096, waitMs: 500 });
    assert.match(peeked.head, /rate_limit_exceeded/);
    assert.equal(tokenSeen, false);

    // Cancel the peeked stream (simulating 200 Codex stream failover) and confirm active returns to 0.
    await peeked.body.cancel();
    await nextTickDelay(30);
    assert.equal(upstreamPoolStatus().active, 0);
  });
});

describe('PERF-03: AGY loopback keep-alive pooling, teardown & pre-filtered SSE usage', () => {
  it('AgyWorkerPool creates tuned LIFO keep-alive lease.agent and destroys it on stopAll and unexpected exit', async (t) => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agylb-pool-agent-'));
    t.after(() => rmSync(baseDir, { recursive: true, force: true }));

    const servers = [];
    const fakeChildren = [];
    const spawn = (_cmd, args) => {
      const portIdx = args.indexOf('--port');
      const port = Number(args[portIdx + 1]);
      const child = new EventEmitter();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        child.emit('exit', 0);
      };
      const srv = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { connection: 'keep-alive' });
          res.end('ok');
          return;
        }
        res.writeHead(200, { connection: 'keep-alive' });
        res.end('pong');
      });
      srv.listen(port, '127.0.0.1');
      servers.push(srv);
      fakeChildren.push(child);
      return child;
    };
    t.after(async () => {
      for (const s of servers) await new Promise((done) => s.close(() => done()));
    });

    const accounts = new Map([['acc-1', { id: 'acc-1', token: { access: 'tok' }, updatedAt: 1, seededAt: 0 }]]);
    const store = {
      _find: (id) => accounts.get(id),
      markSeeded: (id) => { accounts.get(id).seededAt = 1; },
    };
    const pool = new AgyWorkerPool({ store, baseDir, spawn, portFrom: 29_100, pollMs: 15, readyMs: 3000 });
    t.after(() => pool.stopAll());

    const lease1 = await pool.acquire('acc-1');
    assert.ok(lease1.agent instanceof http.Agent);
    assert.equal(lease1.agent.options.keepAlive, true);
    assert.equal(lease1.agent.options.scheduling, 'lifo');

    // Use lease1.agent to leave an idle socket in freeSockets.
    await new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: lease1.port, path: '/ping', agent: lease1.agent }, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
      req.end();
    });
    await nextTickDelay(15);
    assert.ok(Object.keys(lease1.agent.freeSockets).length >= 1);
    lease1.release();

    // Unexpected child exit invokes drop('exited') -> immediately destroys agent freeSockets.
    const freeBeforeExit = Object.values(lease1.agent.freeSockets).flat();
    fakeChildren[0].emit('exit', 1);
    assert.ok(freeBeforeExit.every((s) => s.destroyed));
    await nextTickDelay(15);
    assert.equal(Object.keys(lease1.agent.freeSockets).length, 0);

    // Re-acquire spawns a new worker; stopAll() calls _kill() -> destroys agent freeSockets.
    const lease2 = await pool.acquire('acc-1');
    await new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: lease2.port, path: '/ping', agent: lease2.agent }, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
      req.end();
    });
    await nextTickDelay(15);
    assert.ok(Object.keys(lease2.agent.freeSockets).length >= 1);
    const freeBeforeStop = Object.values(lease2.agent.freeSockets).flat();
    lease2.release();
    pool.stopAll();
    assert.ok(freeBeforeStop.every((s) => s.destroyed));
    await nextTickDelay(15);
    assert.equal(Object.keys(lease2.agent.freeSockets).length, 0);
  });

  it('handleAgyCompletion reuses keep-alive lease.agent, retries once on stale socket, skips JSON.parse on delta frames, and cleans up shared agent', async (t) => {
    let connCount = 0;
    let firstSocket = null;
    let armReset = false;
    let reqCount = 0;

    const { server, port } = await startServer(t, (req, res) => {
      if (armReset && req.socket === firstSocket) {
        armReset = false;
        firstSocket.resetAndDestroy();
        return;
      }
      reqCount += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' });
        for (let i = 0; i < 15; i += 1) {
          res.write(`data: {"choices":[{"delta":{"content":"tok${i}"}}]}\n\n`);
        }
        res.write('data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":12,"completion_tokens":8}}\n\n');
        res.end('data: [DONE]\n\n');
      });
    });
    server.on('connection', (sock) => {
      connCount += 1;
      if (connCount === 1) firstSocket = sock;
    });

    const leaseAgent = new http.Agent({ keepAlive: true, scheduling: 'lifo', maxSockets: 4, maxFreeSockets: 2 });
    t.after(() => {
      leaseAgent.destroy();
      destroyAgyAgent();
    });

    const store = {
      list: () => [{ id: 'a1', enabled: true, quotaUntil: 0 }],
      pick: (excluded) => (excluded.has('a1') ? null : { id: 'a1' }),
      recordSuccess: () => {},
      recordRequest: () => {},
      markFailure: () => {},
    };
    const catalog = {
      list: async () => [{ id: 'gemini-2.5-flash-low' }],
      resolveAlias: (m) => m,
    };
    const pool = {
      busy: () => 0,
      acquire: async () => ({ port, token: 'worker-secret', agent: leaseAgent, release: () => {} }),
    };
    const body = Buffer.from(JSON.stringify({ model: 'gemini-2.5-flash-low', stream: true, messages: [{ role: 'user', content: 'hi' }] }));

    // Spy on JSON.parse to verify >90% of SSE delta frames skip JSON.parse.
    const origParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = (...args) => {
      parseCalls += 1;
      return origParse(...args);
    };
    try {
      const { req: req1, res: res1 } = makeFakeReqRes();
      const recorded = [];
      await handleAgyCompletion(req1, res1, {
        body,
        model: 'gemini-2.5-flash-low',
        store,
        pool,
        catalog,
        usageRecorder: { onUsage: (i, o) => recorded.push({ i, o }) },
      });
      assert.equal(res1.statusCode, 200);
      assert.deepEqual(recorded, [{ i: 12, o: 8 }]);
      // Request body (1) + usage frame (1) = 2 parses (NOT 17!).
      assert.ok(parseCalls <= 3, `expected pre-filter to skip delta JSON.parse calls, saw ${parseCalls}`);
    } finally {
      JSON.parse = origParse;
    }

    await nextTickDelay(15);
    // Request 2 reuses the SAME TCP connection (connCount stays 1).
    const { req: req2, res: res2 } = makeFakeReqRes();
    await handleAgyCompletion(req2, res2, { body, model: 'gemini-2.5-flash-low', store, pool, catalog });
    assert.equal(res2.statusCode, 200);
    assert.equal(connCount, 1);

    // Arm stale reset on pooled socket -> request 3 retries once before headers and succeeds on conn #2!
    await nextTickDelay(15);
    armReset = true;
    const { req: req3, res: res3 } = makeFakeReqRes();
    await handleAgyCompletion(req3, res3, { body, model: 'gemini-2.5-flash-low', store, pool, catalog });
    assert.equal(res3.statusCode, 200);
    assert.equal(connCount, 2);
    assert.equal(reqCount, 3);

    // Fallback shared agent path (lease without .agent) + testAgyAccount + destroyAgyAgent() idempotence.
    const noAgentPool = {
      busy: () => 0,
      acquire: async () => ({ port, token: 'worker-secret', release: () => {} }),
    };
    const testOutcome = await testAgyAccount({ store, pool: noAgentPool, catalog, id: 'a1', timeoutMs: 5000 });
    assert.equal(testOutcome.ok, true);
    destroyAgyAgent();
    destroyAgyAgent(); // idempotent when already null
  });
});

describe('PERF-04: StatusCache unit & edge coverage', () => {
  it('handles defaults, epoch/revision, cache hit/miss, immediate invalidate, TTL expiry, and non-mutating metadata', () => {
    assert.equal(DEFAULT_STATUS_CACHE_TTL_MS, 1000);
    assert.equal(DEFAULT_STATUS_CACHE_MAX_ENTRIES, 16);

    let now = 10_000;
    const cache = new StatusCache({ ttlMs: 1000, maxEntries: 16, now: () => now });
    assert.match(cache.epoch, /^[0-9a-f]{12}$/);
    assert.equal(cache.revision, 1);
    assert.equal(cache.size, 0);

    let builds = 0;
    const rawSource = { ok: true, accounts: [{ id: 'a1' }] };
    const key = { isAdmin: true, pretty: false, compact: false, sessionDetail: false, sessionsLimit: 100, sessionsOffset: 0 };

    const first = cache.getOrBuild(key, () => {
      builds += 1;
      return rawSource;
    });
    assert.equal(first.hit, false);
    assert.equal(builds, 1);
    assert.equal(first.revision, 1);
    assert.equal(first.epoch, cache.epoch);
    assert.equal('statusEpoch' in rawSource, false); // never mutates caller object
    const parsed = JSON.parse(first.json);
    assert.equal(parsed.statusEpoch, cache.epoch);
    assert.equal(parsed.statusRevision, 1);

    // Second identical call within TTL -> cache hit, 0 rebuilds.
    now += 500;
    const second = cache.getOrBuild(key, () => {
      builds += 1;
      return rawSource;
    });
    assert.equal(second.hit, true);
    assert.equal(builds, 1);
    assert.equal(second.json, first.json);
    assert.equal(second.etag, first.etag);

    // TTL expiration -> rebuilds cleanly.
    now += 600; // elapsed 1100ms >= 1000ms
    const third = cache.getOrBuild(key, () => {
      builds += 1;
      return { ok: true, seq: 3 };
    });
    assert.equal(third.hit, false);
    assert.equal(builds, 2);

    // Immediate invalidation bumps revision, clears entries, and changes ETag at 0ms elapsed.
    const rev = cache.invalidate();
    assert.equal(rev, 2);
    assert.equal(cache.revision, 2);
    assert.equal(cache.size, 0);
    const fourth = cache.getOrBuild(key, () => {
      builds += 1;
      return { ok: true, seq: 4 };
    });
    assert.equal(fourth.hit, false);
    assert.equal(fourth.revision, 2);
    assert.notEqual(fourth.etag, first.etag);
  });

  it('isolates scope/query keys, enforces bounded 16-entry LRU, and validates invalid constructor args / ttlMs=0', () => {
    const fallbackCache = new StatusCache({ ttlMs: -5, maxEntries: 0, now: 'not-a-fn', epoch: 'custom-ep' });
    assert.equal(fallbackCache.epoch, 'custom-ep');

    // ttlMs: 0 never serves cached hits
    const zeroTtl = new StatusCache({ ttlMs: 0, maxEntries: 2, epoch: 'z0' });
    let count = 0;
    const r1 = zeroTtl.getOrBuild({ pretty: true }, () => { count += 1; return { n: count }; });
    const r2 = zeroTtl.getOrBuild({ pretty: true }, () => { count += 1; return { n: count }; });
    assert.equal(r1.hit, false);
    assert.equal(r2.hit, false);
    assert.equal(count, 2);
    assert.ok(r1.json.includes('\n  ')); // pretty JSON
    // Non-object payload pass-through branch
    const rPrim = zeroTtl.getOrBuild({ sessionsLimit: -1, sessionsOffset: -1 }, () => ['raw-array']);
    assert.equal(rPrim.json, '["raw-array"]');

    // Scope & query isolation + LRU eviction
    let tNow = 1000;
    const lru = new StatusCache({ ttlMs: 5000, maxEntries: 16, now: () => tNow, epoch: 'ep1' });
    const admin = lru.getOrBuild({ isAdmin: true, compact: false, pretty: false }, () => ({ scope: 'admin' }));
    const client = lru.getOrBuild({ isAdmin: false, compact: false, pretty: false }, () => ({ scope: 'client' }));
    const compact = lru.getOrBuild({ isAdmin: true, compact: true, pretty: false }, () => ({
      accounts: [{ id: 'a1', usage: { totalRequests: 3, bySession: { s1: {} }, recent: [1] } }],
      sessions: { known: 1, items: [{ id: 's1' }] },
    }));
    const detail = lru.getOrBuild({ isAdmin: true, sessionDetail: true }, () => ({ detail: true }));
    assert.notEqual(admin.etag, client.etag);
    assert.notEqual(admin.etag, compact.etag);
    assert.notEqual(admin.etag, detail.etag);
    const compactObj = JSON.parse(compact.json);
    assert.equal(compactObj.accounts[0].usage.bySession, undefined);
    assert.equal(compactObj.accounts[0].usage.recent, undefined);
    assert.equal(compactObj.sessions.items, undefined);

    // Insert 30 distinct pagination offsets -> size never exceeds 16.
    for (let offset = 0; offset < 30; offset += 1) {
      lru.getOrBuild({ isAdmin: false, sessionsLimit: 10, sessionsOffset: offset }, () => ({ offset }));
      assert.ok(lru.size <= 16);
    }
    assert.equal(lru.size, 16);
    // Touch offset 14 (currently oldest of 14..29) to refresh its LRU position, then insert offset 30 -> 15 evicted, 14 kept!
    const refreshed = lru.getOrBuild({ isAdmin: false, sessionsLimit: 10, sessionsOffset: 14 }, () => ({ offset: 999 }));
    assert.equal(refreshed.hit, true);
    lru.getOrBuild({ isAdmin: false, sessionsLimit: 10, sessionsOffset: 30 }, () => ({ offset: 30 }));
    assert.equal(lru.size, 16);
    const stillThere = lru.getOrBuild({ isAdmin: false, sessionsLimit: 10, sessionsOffset: 14 }, () => ({ offset: 999 }));
    assert.equal(stillThere.hit, true);
    const evicted = lru.getOrBuild({ isAdmin: false, sessionsLimit: 10, sessionsOffset: 15 }, () => ({ offset: 15 }));
    assert.equal(evicted.hit, false);
  });

  it('implements RFC 7232 matchesIfNoneMatch weak comparison and non-mutating buildCompactStatusPayload', () => {
    const cache = new StatusCache({ epoch: 'e1' });
    const etag = 'W/"e1-1-1:0:0:0:100:0"';

    assert.equal(cache.matchesIfNoneMatch(etag, etag), true);
    assert.equal(cache.matchesIfNoneMatch('w/"e1-1-1:0:0:0:100:0"', etag), true);
    assert.equal(cache.matchesIfNoneMatch('"e1-1-1:0:0:0:100:0"', etag), true);
    assert.equal(cache.matchesIfNoneMatch('*', etag), true);
    assert.equal(cache.matchesIfNoneMatch('W/"other", "e1-1-1:0:0:0:100:0"', etag), true);
    assert.equal(cache.matchesIfNoneMatch('W/"other", W/"nope"', etag), false);
    assert.equal(cache.matchesIfNoneMatch('not-quoted', etag), false);
    assert.equal(cache.matchesIfNoneMatch('', etag), false);
    assert.equal(cache.matchesIfNoneMatch('   ', etag), false);
    assert.equal(cache.matchesIfNoneMatch(null, etag), false);
    assert.equal(cache.matchesIfNoneMatch(etag, null), false);
    assert.equal(cache.matchesIfNoneMatch(etag, 'malformed-etag'), false);

    // buildCompactStatusPayload edge cases + non-mutation
    assert.equal(buildCompactStatusPayload(null), null);
    assert.deepEqual(buildCompactStatusPayload([1, 2]), [1, 2]);

    const source = {
      accounts: [
        {
          id: 'acc-1',
          usage: {
            totalInputTokens: 100,
            totalOutputTokens: 50,
            byBucket: { b1: 10 },
            byClient: { c1: 10 },
            byModel: { m1: 10 },
            bySession: { s1: { tokens: 10 } },
            recent: [{ ts: 1 }],
          },
        },
        { id: 'acc-no-usage' },
      ],
      sessions: {
        known: 2,
        active: 1,
        perAccount: { 'acc-1': 1 },
        items: [{ id: 's1' }],
      },
    };
    const compact = buildCompactStatusPayload(source);
    assert.equal(compact.accounts[0].usage.totalInputTokens, 100);
    assert.deepEqual(compact.accounts[0].usage.byModel, { m1: 10 });
    assert.equal('bySession' in compact.accounts[0].usage, false);
    assert.equal('recent' in compact.accounts[0].usage, false);
    assert.deepEqual(compact.accounts[1], { id: 'acc-no-usage' });
    assert.equal(compact.sessions.known, 2);
    assert.equal('items' in compact.sessions, false);
    // Original source untouched
    assert.ok(source.accounts[0].usage.bySession.s1);
    assert.equal(source.accounts[0].usage.recent.length, 1);
    assert.equal(source.sessions.items.length, 1);
  });
});

describe('PERF-04: StateWriter coalescing, single-flight, error resilience & compact saveState', () => {
  it('validates constructor arguments, writes 0 times when clean, and supports idempotent flush({ force })', async () => {
    assert.equal(DEFAULT_STATE_DEBOUNCE_MS, 5_000);
    assert.equal(DEFAULT_STATE_MAX_DELAY_MS, 30_000);
    assert.throws(() => new StateWriter(), TypeError);
    assert.throws(() => new StateWriter({ snapshotFn: () => ({}), writeFn: 'bad' }), TypeError);

    let writes = 0;
    const writer = new StateWriter({
      snapshotFn: () => ({ ok: true }),
      writeFn: async () => { writes += 1; },
      debounceMs: -1,
      maxDelayMs: -1,
      now: 'not-a-fn',
    });

    await writer.flush();
    assert.equal(writes, 0);
    assert.deepEqual(writer.stats(), { writes: 0, coalesced: 0, dirty: false, inFlight: false, lastWrittenAt: 0 });

    await writer.flush({ force: true });
    assert.equal(writes, 1);
    assert.ok(writer.stats().lastWrittenAt > 0);

    // Second flush({ force: true }) is idempotent (0 extra writes once already written & clean)
    await writer.flush({ force: true });
    assert.equal(writes, 1);
  });

  it('coalesces 50 rapid markDirty() calls into 1 write and respects maxDelayMs ceiling', async () => {
    let written = [];
    let counter = 0;
    const writer = new StateWriter({
      snapshotFn: () => ({ counter }),
      writeFn: async (snap) => { written.push(snap); },
      debounceMs: 30,
      maxDelayMs: 200,
    });

    for (let i = 1; i <= 50; i += 1) {
      counter = i;
      writer.markDirty();
    }
    assert.equal(writer.stats().dirty, true);
    assert.equal(writer.stats().coalesced, 49);
    await nextTickDelay(80);
    assert.equal(written.length, 1);
    assert.deepEqual(written[0], { counter: 50 });
    assert.equal(writer.stats().writes, 1);
    assert.equal(writer.stats().dirty, false);

    // maxDelayMs ceiling: continuous marks with advancing clock flush immediately once maxDelayMs elapses.
    let fakeNow = 1000;
    let ceilingWrites = 0;
    const bounded = new StateWriter({
      snapshotFn: () => ({ ts: fakeNow }),
      writeFn: async () => { ceilingWrites += 1; },
      debounceMs: 500,
      maxDelayMs: 100,
      now: () => fakeNow,
    });
    bounded.markDirty(); // t=1000
    fakeNow = 1050;
    bounded.markDirty(); // t=1050 (reschedules for 50ms)
    fakeNow = 1120; // elapsed=120 >= maxDelayMs(100) -> triggers immediately!
    bounded.markDirty();
    await nextTickDelay(20);
    assert.equal(ceilingWrites, 1);
    bounded.stop();
  });

  it('enforces single-flight execution under concurrent markDirty() and flush()', async () => {
    let active = 0;
    let maxConcurrent = 0;
    let releaseFirst;
    const firstBlocked = new Promise((r) => { releaseFirst = r; });
    const snapshots = [];
    let version = 1;

    const writer = new StateWriter({
      snapshotFn: () => ({ version }),
      writeFn: async (snap) => {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
        snapshots.push(snap);
        if (snapshots.length === 1) await firstBlocked;
        else await nextTickDelay(10);
        active -= 1;
      },
      debounceMs: 10,
      maxDelayMs: 100,
    });

    writer.markDirty();
    const flush1 = writer.flush();
    await nextTickDelay(5);
    assert.equal(writer.stats().inFlight, true);

    // While write #1 is in flight, mark dirty 10 times and invoke a concurrent flush()
    for (let i = 2; i <= 11; i += 1) {
      version = i;
      writer.markDirty();
    }
    const flush2 = writer.flush();
    releaseFirst();
    await Promise.all([flush1, flush2]);

    assert.equal(maxConcurrent, 1);
    assert.equal(snapshots.length, 2);
    assert.deepEqual(snapshots, [{ version: 1 }, { version: 11 }]);
    assert.equal(writer.stats().dirty, false);
    assert.equal(writer.stats().inFlight, false);
  });

  it('retains dirty flag on write errors (with and without onError) and flushes cleanly after stop()', async () => {
    // 1. With onError: logs error, keeps dirty=true, next flush succeeds
    let shouldFail = true;
    const errors = [];
    const w1 = new StateWriter({
      snapshotFn: () => ({ ok: 1 }),
      writeFn: async () => {
        if (shouldFail) throw new Error('disk-full');
      },
      debounceMs: 10,
      onError: (err) => errors.push(err.message),
    });
    w1.markDirty();
    await w1.flush();
    assert.deepEqual(errors, ['disk-full']);
    assert.equal(w1.stats().dirty, true);
    assert.equal(w1.stats().writes, 0);

    shouldFail = false;
    await w1.flush();
    assert.equal(w1.stats().dirty, false);
    assert.equal(w1.stats().writes, 1);

    // 2. Without onError: flush() rejects, background timer swallows without unhandled rejection, recovery succeeds
    let failBg = true;
    const w2 = new StateWriter({
      snapshotFn: () => ({ ok: 2 }),
      writeFn: async () => {
        if (failBg) throw new Error('transient-io');
      },
      debounceMs: 10,
    });
    w2.markDirty();
    await nextTickDelay(35); // background timer attempt fails quietly, keeps dirty=true
    assert.equal(w2.stats().dirty, true);
    await assert.rejects(() => w2.flush(), /transient-io/);
    assert.equal(w2.stats().dirty, true);
    failBg = false;
    await w2.flush();
    assert.equal(w2.stats().dirty, false);
    assert.equal(w2.stats().writes, 1);

    // 3. stop() cancels pending timer without discarding dirty state, and subsequent flush writes once
    let stopWrites = 0;
    const w3 = new StateWriter({
      snapshotFn: () => ({ stopped: true }),
      writeFn: async () => { stopWrites += 1; },
      debounceMs: 5000,
    });
    w3.markDirty();
    w3.stop();
    w3.markDirty(); // no new timer scheduled after stop
    assert.equal(stopWrites, 0);
    assert.equal(w3.stats().dirty, true);
    await w3.flush();
    assert.equal(stopWrites, 1);
    assert.equal(w3.stats().dirty, false);
  });

  it('writes compact 0600 JSON via saveState / StateWriter default and pretty JSON via writeJsonAtomic({ compact: false })', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'agylb-state-writer-'));
    const prevConfig = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = join(dir, 'agent-lb.json');
    t.after(() => {
      if (prevConfig === undefined) delete process.env.AGENT_LB_CONFIG;
      else process.env.AGENT_LB_CONFIG = prevConfig;
      rmSync(dir, { recursive: true, force: true });
    });

    const sample = { quota: { acc1: { pct: 42 } }, clients: { cli: { tokens: 100 } } };
    const writer = new StateWriter({ snapshotFn: () => sample, debounceMs: 20 });
    writer.markDirty();
    await writer.flush();

    const statePath = getStatePath();
    const raw = await readFile(statePath, 'utf8');
    assert.equal(raw.endsWith('\n'), true);
    assert.equal(raw.includes('\n  '), false, 'state.json must default to compact single-line JSON');
    assert.deepEqual(await loadState(), sample);
    if (process.platform !== 'win32') {
      const st = await stat(statePath);
      assert.equal(st.mode & 0o777, 0o600);
    }

    // Explicit saveState({ compact: false }) and writeJsonAtomic default pretty formatting
    await saveState(sample, { compact: false });
    const prettyState = await readFile(statePath, 'utf8');
    assert.equal(prettyState.includes('\n  '), true);
    assert.deepEqual(await loadState(), sample);

    const prettyPath = join(dir, 'pretty.json');
    await writeJsonAtomic(prettyPath, sample);
    const prettyRaw = await readFile(prettyPath, 'utf8');
    assert.equal(prettyRaw.includes('\n  '), true);
  });
});
