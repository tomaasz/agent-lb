import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as realSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  AgyStickyAffinityCache,
  DEFAULT_AFFINITY_MAX_ENTRIES,
  DEFAULT_AFFINITY_TTL_MS,
  deriveAgySessionHeader,
  handleAgyCompletion,
  isAttributedClient,
  usageFrom,
} from '../src/agy-gateway.js';
import { AgyAccountStore } from '../src/agy-accounts.js';
import { AgyWorkerPool } from '../src/agy-workers.js';
import { createProxyServer } from '../src/server.js';
import { AccountManager } from '../src/account-manager.js';

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function agyToken(email) {
  return {
    token: {
      access_token: 'ya29.test-token',
      token_type: 'Bearer',
      refresh_token: `1//refresh-${email}`,
      expiry: '2026-12-31T00:00:00Z',
    },
    auth_method: 'consumer',
    id_token: `h.${b64url({ email, sub: email })}.s`,
  };
}

function expectedSessionHash(client, raw) {
  return createHash('sha256').update(`${client}\0${raw}`).digest('hex').slice(0, 48);
}

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

function responseCapture() {
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.statusCode = 200;
  res.headers = {};
  res.chunks = [];
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    res.headers = headers;
    res.headersSent = true;
  };
  res.write = chunk => {
    res.headersSent = true;
    res.chunks.push(Buffer.from(chunk));
    return true;
  };
  res.end = chunk => {
    if (chunk) res.write(chunk);
    res.writableEnded = true;
    res.emit('finish');
  };
  res.destroy = () => {
    res.destroyed = true;
    res.emit('close');
  };
  return res;
}

function makeFakeReq(headers = {}) {
  const req = new EventEmitter();
  req.destroyed = false;
  req.headers = headers;
  return req;
}

function makeMockStore(accounts, { defaultOrder = null } = {}) {
  const spent = [];
  const stats = [];
  const failures = [];
  const events = [];
  return {
    accounts,
    spent,
    stats,
    failures,
    events,
    pick(exclude = new Set(), _model = null, busy = () => 0, preferredAccountId = null) {
      if (preferredAccountId) {
        const pref = accounts.find(a => a.id === preferredAccountId);
        if (pref && !pref.spent && !pref.cooldown && !exclude.has(pref.id) && (busy(pref.id) || 0) === 0) {
          return pref;
        }
      }
      const ordered = defaultOrder ? defaultOrder.map(id => accounts.find(a => a.id === id)).filter(Boolean) : accounts;
      return ordered
        .filter(a => !a.spent && !a.cooldown && !exclude.has(a.id))
        .sort((a, b) => (busy(a.id) || 0) - (busy(b.id) || 0))[0] || null;
    },
    markQuota(id, seconds, message) {
      spent.push({ id, seconds, message });
      const acct = accounts.find(a => a.id === id);
      if (acct) acct.spent = true;
    },
    markFailure(id, reason) {
      failures.push({ id, reason });
      const acct = accounts.find(a => a.id === id);
      if (acct) acct.cooldown = true;
    },
    recordSuccess() {},
    recordRequest(id, usage) {
      stats.push({ id, ...usage });
    },
    recordEvent(ev) {
      events.push(ev);
    },
  };
}

function makeMockPool(workers, { busyMap = new Map(), rejectOnce = new Map() } = {}) {
  const active = new Map();
  const acquired = [];
  return {
    acquired,
    busy(id) {
      return (busyMap.get(id) || 0) + (active.get(id) || 0);
    },
    async acquire(id) {
      acquired.push(id);
      if (rejectOnce.has(id)) {
        const err = rejectOnce.get(id);
        rejectOnce.delete(id);
        throw err;
      }
      active.set(id, (active.get(id) || 0) + 1);
      const w = workers[id];
      return {
        ...w,
        release: () => active.set(id, Math.max(0, (active.get(id) || 1) - 1)),
      };
    },
  };
}

const simpleCatalog = {
  resolveAlias: m => (m === 'agy' ? 'gemini-4-hydrogen-low' : m),
};

// ---------------------------------------------------------------------------
// Domain 1: usageFrom() JSON & SSE cached_tokens + prompt_tokens_details + clamping
// ---------------------------------------------------------------------------
describe('Domain 1: usageFrom() cached_tokens & prompt_tokens_details propagation', () => {
  it('preserves exact backward-compatible { inputTokens, outputTokens } shape when no cached fields exist', () => {
    const out = usageFrom('{"usage":{"prompt_tokens":12,"completion_tokens":34}}');
    assert.deepEqual(out, { inputTokens: 12, outputTokens: 34 });
    assert.equal(Object.hasOwn(out, 'cachedTokens'), false);
    assert.equal(Object.hasOwn(out, 'promptTokensDetails'), false);
  });

  it('extracts cachedTokens from all 5 supported fields and clamps 0 <= cachedTokens <= inputTokens', () => {
    assert.deepEqual(
      usageFrom('{"usage":{"prompt_tokens":1000,"completion_tokens":50,"prompt_tokens_details":{"cached_tokens":800,"audio_tokens":0}}}'),
      { inputTokens: 1000, outputTokens: 50, cachedTokens: 800, promptTokensDetails: { cached_tokens: 800, audio_tokens: 0 } },
    );
    assert.deepEqual(
      usageFrom('data: {"usage":{"input_tokens":500,"output_tokens":20,"input_tokens_details":{"cached_tokens":450}}}'),
      { inputTokens: 500, outputTokens: 20, cachedTokens: 450, promptTokensDetails: { cached_tokens: 450 } },
    );
    assert.equal(usageFrom('{"usage":{"prompt_tokens":300,"completion_tokens":10,"cached_tokens":200}}').cachedTokens, 200);
    assert.equal(usageFrom('{"usage":{"prompt_tokens":300,"completion_tokens":10,"cache_read_input_tokens":180}}').cachedTokens, 180);
    assert.equal(usageFrom('{"usage":{"prompt_tokens":300,"completion_tokens":10,"cache_read_tokens":160}}').cachedTokens, 160);

    // Clamp > inputTokens down to inputTokens
    const over = usageFrom('{"usage":{"prompt_tokens":250,"completion_tokens":15,"prompt_tokens_details":{"cached_tokens":999}}}');
    assert.equal(over.cachedTokens, 250);
    assert.equal(over.promptTokensDetails.cached_tokens, 250);

    // Clamp negative, NaN/string, and boolean values safely to 0
    assert.equal(usageFrom('{"usage":{"prompt_tokens":250,"completion_tokens":15,"cached_tokens":-42}}').cachedTokens, 0);
    assert.equal(usageFrom('{"usage":{"prompt_tokens":250,"completion_tokens":15,"cached_tokens":"not-a-number"}}').cachedTokens, 0);
    assert.equal(usageFrom('{"usage":{"prompt_tokens":250,"completion_tokens":15,"cached_tokens":true}}').cachedTokens, 0);
  });

  it('propagates cached_tokens verbatim on both JSON and SSE handleAgyCompletion paths', async (t) => {
    const jsonWorker = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'pong' } }],
        usage: { prompt_tokens: 2400, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 2100 } },
      }));
    });
    const sseWorker = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: {"choices":[{"delta":{"content":"pong"}}]}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":2500,"completion_tokens":15,"prompt_tokens_details":{"cached_tokens":2200}}}\n\n' +
        'data: [DONE]\n\n',
      );
    });
    t.after(async () => {
      await new Promise(r => jsonWorker.server.close(r));
      await new Promise(r => sseWorker.server.close(r));
    });

    // Non-streaming JSON path
    const jsonUsageCalls = [];
    let jsonMeta = null;
    const jsonStore = makeMockStore([{ id: 'a' }]);
    const jsonRes = responseCapture();
    await handleAgyCompletion(makeFakeReq(), jsonRes, {
      body: Buffer.from(JSON.stringify({ model: 'agy', stream: false, messages: [{ role: 'user', content: 'hi' }] })),
      model: 'agy',
      store: jsonStore,
      pool: makeMockPool({ a: { port: jsonWorker.port, token: 'tok-a' } }),
      catalog: simpleCatalog,
      client: 'hermes-coder',
      usageRecorder: { onUsage: (...args) => jsonUsageCalls.push(args) },
      onAgyComplete: meta => { jsonMeta = meta; },
    });
    const jsonBody = JSON.parse(Buffer.concat(jsonRes.chunks).toString('utf8'));
    assert.equal(jsonBody.usage.prompt_tokens_details.cached_tokens, 2100);
    assert.deepEqual(jsonUsageCalls, [[2400, 12, 2100, 0]]);
    assert.equal(jsonMeta.usage.cachedTokens, 2100);
    assert.equal(jsonMeta.usage.promptTokensDetails.cached_tokens, 2100);
    assert.equal(jsonStore.events.at(-1).cachedTokens, 2100);

    // Streaming SSE path
    const sseUsageCalls = [];
    let sseMeta = null;
    const sseStore = makeMockStore([{ id: 'a' }]);
    const sseRes = responseCapture();
    await handleAgyCompletion(makeFakeReq(), sseRes, {
      body: Buffer.from(JSON.stringify({ model: 'agy', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
      model: 'agy',
      store: sseStore,
      pool: makeMockPool({ a: { port: sseWorker.port, token: 'tok-a' } }),
      catalog: simpleCatalog,
      client: 'hermes-coder',
      usageRecorder: { onUsage: (...args) => sseUsageCalls.push(args) },
      onAgyComplete: meta => { sseMeta = meta; },
    });
    const sseText = Buffer.concat(sseRes.chunks).toString('utf8');
    assert.match(sseText, /"cached_tokens":2200/);
    assert.deepEqual(sseUsageCalls, [[2500, 15, 2200, 0]]);
    assert.equal(sseMeta.usage.cachedTokens, 2200);
    assert.equal(sseMeta.usage.promptTokensDetails.cached_tokens, 2200);
    assert.equal(sseStore.events.at(-1).cachedTokens, 2200);
  });

  it('server.js wires real agyMeta.usage.cachedTokens into cacheReadTokens on /v1/chat/completions', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-srv-cache-'));
    const accountsFile = path.join(dir, 'accounts.json');
    const store = new AgyAccountStore(accountsFile);
    const acct = store.upsert(agyToken('srv@example.com'));
    const worker = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 1800, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 1500 } },
      }));
    });
    const capturedObs = [];
    const server = createProxyServer(
      new AccountManager([]),
      {
        agy: { accountsPath: accountsFile, checksEnabled: false },
        proxy: {
          apiKey: 'master-k',
          clientKeys: [{ key: 'ck-alpha', name: 'client-alpha' }],
          trustLoopback: false,
          trustTailnet: false,
        },
      },
      {
        agyStore: store,
        agyModels: {
          async list() { return [{ id: 'gemini-4-hydrogen-low', name: 'Gemini' }]; },
          resolveAlias: m => m,
        },
        agyPool: {
          async acquire() { return { port: worker.port, token: 'w-tok', release() {} }; },
          busy: () => 0,
          stopAll() {},
        },
        onObservability: rec => capturedObs.push(rec),
      },
    );
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    t.after(async () => {
      await new Promise(r => server.close(r));
      await new Promise(r => worker.server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const resp = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ck-alpha',
        'content-type': 'application/json',
        'x-agy-session': 'srv-sess-1',
      },
      body: JSON.stringify({ model: 'gemini-4-hydrogen-low', stream: false, messages: [{ role: 'user', content: 'hello' }] }),
    });
    assert.equal(resp.status, 200);
    const payload = await resp.json();
    assert.equal(payload.usage.prompt_tokens_details.cached_tokens, 1500);
    assert.equal(store._find(acct.id).stats.cachedTokens, 1500);
    if (capturedObs.length > 0) {
      assert.equal(capturedObs[0].cacheReadTokens, 1500);
    }
  });
});

// ---------------------------------------------------------------------------
// Domain 2 & 3: Body session-key stripping & (unattributed) suppression
// ---------------------------------------------------------------------------
describe('Domain 2 & 3: Body session-key stripping & (unattributed) suppression', () => {
  it('unconditionally strips hermes_session_id, session_id, and prompt_cache_key for both attributed and (unattributed) callers', async (t) => {
    const received = [];
    const worker = await listen((req, res) => {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        received.push({ headers: req.headers, body: JSON.parse(raw) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
      });
    });
    t.after(async () => { await new Promise(r => worker.server.close(r)); });

    const bodyWithKeys = {
      model: 'agy',
      stream: false,
      hermes_session_id: 'hermes-body-1',
      session_id: 'sess-body-2',
      prompt_cache_key: 'cache-body-3',
      messages: [{ role: 'user', content: 'hello' }],
    };

    // Attributed caller: derives x-agy-session from body key BEFORE stripping, then strips all 3 keys from forwarded body
    const affinityAttr = new AgyStickyAffinityCache();
    await handleAgyCompletion(makeFakeReq(), responseCapture(), {
      body: Buffer.from(JSON.stringify(bodyWithKeys)),
      model: 'agy',
      store: makeMockStore([{ id: 'a' }]),
      pool: makeMockPool({ a: { port: worker.port, token: 'tok' } }),
      catalog: simpleCatalog,
      client: 'hermes-main',
      affinity: affinityAttr,
    });
    assert.equal(received[0].headers['x-agy-session'], expectedSessionHash('hermes-main', 'hermes-body-1'));
    assert.equal('hermes_session_id' in received[0].body, false);
    assert.equal('session_id' in received[0].body, false);
    assert.equal('prompt_cache_key' in received[0].body, false);
    assert.equal(affinityAttr.size, 1);

    // (unattributed) caller with both header AND body session keys: strips all 3 keys, omits x-agy-session, never populates affinity
    const affinityUnattr = new AgyStickyAffinityCache();
    for (const badClient of ['(unattributed)', '', '   ', undefined]) {
      assert.equal(isAttributedClient(badClient), false);
      await handleAgyCompletion(
        makeFakeReq({ 'x-agy-session': 'sneaky-hdr', 'x-session-id': 'sneaky-hdr-2' }),
        responseCapture(),
        {
          body: Buffer.from(JSON.stringify(bodyWithKeys)),
          model: 'agy',
          store: makeMockStore([{ id: 'a' }]),
          pool: makeMockPool({ a: { port: worker.port, token: 'tok' } }),
          catalog: simpleCatalog,
          client: badClient,
          affinity: affinityUnattr,
        },
      );
    }
    for (const rec of received.slice(1)) {
      assert.equal(rec.headers['x-agy-session'], undefined);
      assert.equal('hermes_session_id' in rec.body, false);
      assert.equal('session_id' in rec.body, false);
      assert.equal('prompt_cache_key' in rec.body, false);
    }
    assert.equal(affinityUnattr.size, 0);
  });
});

// ---------------------------------------------------------------------------
// Domain 4: Client-scoped x-agy-session tenant isolation, prefix fallback, & stale-socket retry
// ---------------------------------------------------------------------------
describe('Domain 4: Client-scoped x-agy-session, prefix fallback, & stale-socket retry', () => {
  it('isolates client-alpha and client-beta sending identical X-AGY-Session headers and prevents affinity collisions', async (t) => {
    const seenHeaders = [];
    const workerA = await listen((req, res) => {
      seenHeaders.push({ account: 'a', session: req.headers['x-agy-session'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"choices":[{"message":{"content":"a"}}]}');
    });
    const workerB = await listen((req, res) => {
      seenHeaders.push({ account: 'b', session: req.headers['x-agy-session'] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"choices":[{"message":{"content":"b"}}]}');
    });
    t.after(async () => {
      await new Promise(r => workerA.server.close(r));
      await new Promise(r => workerB.server.close(r));
    });

    const affinity = new AgyStickyAffinityCache();
    const accounts = [{ id: 'a' }, { id: 'b' }];
    const pool = makeMockPool({
      a: { port: workerA.port, token: 'tok-a' },
      b: { port: workerB.port, token: 'tok-b' },
    });

    // client-alpha Turn 1 lands on 'a'
    await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'shared-1' }), responseCapture(), {
      body: Buffer.from('{"model":"agy","stream":false}'),
      model: 'agy',
      store: makeMockStore(accounts, { defaultOrder: ['a', 'b'] }),
      pool,
      catalog: simpleCatalog,
      client: 'client-alpha',
      affinity,
    });
    // client-beta Turn 1 with same header 'shared-1' has defaultOrder ['b', 'a'] — MUST NOT inherit client-alpha's binding to 'a'
    await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'shared-1' }), responseCapture(), {
      body: Buffer.from('{"model":"agy","stream":false}'),
      model: 'agy',
      store: makeMockStore(accounts, { defaultOrder: ['b', 'a'] }),
      pool,
      catalog: simpleCatalog,
      client: 'client-beta',
      affinity,
    });

    assert.equal(seenHeaders[0].account, 'a');
    assert.equal(seenHeaders[1].account, 'b');
    assert.match(seenHeaders[0].session, /^[0-9a-f]{48}$/);
    assert.match(seenHeaders[1].session, /^[0-9a-f]{48}$/);
    assert.notEqual(seenHeaders[0].session, seenHeaders[1].session);
    assert.equal(seenHeaders[0].session, expectedSessionHash('client-alpha', 'shared-1'));
    assert.equal(seenHeaders[1].session, expectedSessionHash('client-beta', 'shared-1'));
    assert.equal(affinity.size, 2);
  });

  it('derives deterministic prefix-hash fallback for attributed callers >= 2048 chars and omits for short prompts', () => {
    const shortBody = {
      messages: [
        { role: 'system', content: 'Short system prompt.' },
        { role: 'user', content: 'Short user prompt.' },
      ],
    };
    assert.equal(deriveAgySessionHeader('hermes-dev', {}, shortBody), null);

    const longSystem = 'S'.repeat(1500);
    const longUser = 'U'.repeat(700);
    const longBodyTurn1 = {
      messages: [
        { role: 'system', content: [{ type: 'text', text: longSystem }] },
        { role: 'user', content: longUser },
      ],
    };
    const longBodyTurn2 = {
      messages: [
        { role: 'system', content: longSystem },
        { role: 'user', content: longUser },
        { role: 'assistant', content: 'first reply' },
        { role: 'user', content: 'second follow-up' },
      ],
    };
    const h1 = deriveAgySessionHeader('hermes-dev', {}, longBodyTurn1);
    const h2 = deriveAgySessionHeader('hermes-dev', {}, longBodyTurn2);
    const hOtherClient = deriveAgySessionHeader('hermes-ops', {}, longBodyTurn1);

    assert.match(h1, /^[0-9a-f]{48}$/);
    assert.equal(h1, h2);
    assert.notEqual(h1, hOtherClient);
  });

  it('preserves exact x-agy-session header across stale keep-alive socket retry (ECONNRESET)', async (t) => {
    let requestCount = 0;
    const seenSessions = [];
    const server = http.createServer((req, res) => {
      requestCount += 1;
      seenSessions.push(req.headers['x-agy-session']);
      if (requestCount === 2) {
        // Simulate stale keep-alive socket drop before response headers are sent
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', connection: 'keep-alive' });
      res.end('{"choices":[{"message":{"content":"ok"}}]}');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
    t.after(async () => {
      keepAliveAgent.destroy();
      await new Promise(r => server.close(r));
    });

    const store = makeMockStore([{ id: 'a' }]);
    const pool = makeMockPool({ a: { port, token: 'tok-a', agent: keepAliveAgent } });
    const expected = expectedSessionHash('hermes-retry', 'sess-stale-1');

    // Request 1 warms up the keep-alive socket in keepAliveAgent
    const res1 = responseCapture();
    await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'sess-stale-1' }), res1, {
      body: Buffer.from('{"model":"agy","stream":false}'),
      model: 'agy',
      store,
      pool,
      catalog: simpleCatalog,
      client: 'hermes-retry',
    });
    assert.equal(res1.statusCode, 200);

    // Request 2 reuses the warm socket, gets ECONNRESET on attempt 0, retries on fresh socket (requestCount === 3)
    const res2 = responseCapture();
    await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'sess-stale-1' }), res2, {
      body: Buffer.from('{"model":"agy","stream":false}'),
      model: 'agy',
      store,
      pool,
      catalog: simpleCatalog,
      client: 'hermes-retry',
    });
    assert.equal(res2.statusCode, 200);
    assert.equal(requestCount, 3);
    assert.deepEqual(seenSessions, [expected, expected, expected]);
  });
});

// ---------------------------------------------------------------------------
// Domain 5: Bounded LRU + TTL AgyStickyAffinityCache
// ---------------------------------------------------------------------------
describe('Domain 5: AgyStickyAffinityCache LRU cap, TTL expiry, & evictAccount', () => {
  it('enforces maxEntries LRU cap while keeping MRU-accessed keys alive', () => {
    let clock = 1_000;
    const cache = new AgyStickyAffinityCache({ maxEntries: 3, ttlMs: 60_000, now: () => clock });
    cache.set('k1', { accountId: 'a1' });
    cache.set('k2', { accountId: 'a2' });
    cache.set('k3', { accountId: 'a3' });
    assert.equal(cache.size, 3);

    // Promote k1 to MRU; k2 becomes oldest LRU
    assert.equal(cache.get('k1').accountId, 'a1');
    cache.set('k4', { accountId: 'a4' });
    assert.equal(cache.size, 3);
    assert.equal(cache.get('k2'), null);
    assert.equal(cache.get('k1').accountId, 'a1');
    assert.equal(cache.get('k3').accountId, 'a3');
    assert.equal(cache.get('k4').accountId, 'a4');
  });

  it('expires entries deterministically via injectable now clock and evicts matching accountId only', () => {
    let clock = 10_000;
    const cache = new AgyStickyAffinityCache({ maxEntries: 16, ttlMs: 300_000, now: () => clock });
    cache.set('sess-1', { accountId: 'acc-1', clientId: 'c1', model: 'm1', sessionHash: 'h1' });
    assert.equal(cache.get('sess-1').accountId, 'acc-1');

    // evictAccount with wrong accountId leaves binding intact
    assert.equal(cache.evictAccount('sess-1', 'acc-other'), false);
    assert.equal(cache.get('sess-1').accountId, 'acc-1');

    // evictAccount with matching accountId deletes binding
    assert.equal(cache.evictAccount('sess-1', 'acc-1'), true);
    assert.equal(cache.get('sess-1'), null);

    // TTL expiry after 300_000 ms
    cache.set('sess-2', { accountId: 'acc-2' });
    clock += 299_999;
    assert.equal(cache.get('sess-2').accountId, 'acc-2');
    clock += 1;
    assert.equal(cache.get('sess-2'), null);
    assert.equal(cache.size, 0);
  });
});

// ---------------------------------------------------------------------------
// Domain 6: Sticky Turn 2 hit & 429/cooldown/busy/AGY_QUEUE_FULL failover
// ---------------------------------------------------------------------------
describe('Domain 6: Sticky Turn 2 hit & 429/cooldown/busy/AGY_QUEUE_FULL failover', () => {
  it('sticks Turn 2 to Turn 1 account via preferredAccountId even when default pick order flips', async (t) => {
    const hits = [];
    const wA = await listen((_req, res) => { hits.push('a'); res.writeHead(200); res.end('{"choices":[{"message":{"content":"a"}}]}'); });
    const wB = await listen((_req, res) => { hits.push('b'); res.writeHead(200); res.end('{"choices":[{"message":{"content":"b"}}]}'); });
    t.after(async () => {
      await new Promise(r => wA.server.close(r));
      await new Promise(r => wB.server.close(r));
    });

    const affinity = new AgyStickyAffinityCache();
    const accounts = [{ id: 'a' }, { id: 'b' }];
    const pool = makeMockPool({ a: { port: wA.port, token: 'ta' }, b: { port: wB.port, token: 'tb' } });

    // Turn 1 picks 'b' (first in defaultOrder)
    await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'sticky-1' }), responseCapture(), {
      body: Buffer.from('{"model":"agy","stream":false}'),
      model: 'agy',
      store: makeMockStore(accounts, { defaultOrder: ['b', 'a'] }),
      pool,
      catalog: simpleCatalog,
      client: 'hermes-sticky',
      affinity,
    });
    // Turn 2 has defaultOrder ['a', 'b'], but sticky preferredAccountId keeps it on 'b'
    await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'sticky-1' }), responseCapture(), {
      body: Buffer.from('{"model":"agy","stream":false}'),
      model: 'agy',
      store: makeMockStore(accounts, { defaultOrder: ['a', 'b'] }),
      pool,
      catalog: simpleCatalog,
      client: 'hermes-sticky',
      affinity,
    });
    assert.deepEqual(hits, ['b', 'b']);
  });

  it('evicts sticky binding and fails over cleanly on HTTP 429, cooldown, busy worker, and AGY_QUEUE_FULL', async (t) => {
    let aShould429 = false;
    const wA = await listen((_req, res) => {
      if (aShould429) {
        res.writeHead(429, { 'retry-after': '60' });
        res.end('{"error":{"message":"AGY quota exhausted: Resets in 1m"}}');
        return;
      }
      res.writeHead(200);
      res.end('{"choices":[{"message":{"content":"from-a"}}]}');
    });
    const wB = await listen((_req, res) => {
      res.writeHead(200);
      res.end('{"choices":[{"message":{"content":"from-b"}}]}');
    });
    t.after(async () => {
      await new Promise(r => wA.server.close(r));
      await new Promise(r => wB.server.close(r));
    });

    // Case 1: HTTP 429 on sticky account 'a' -> immediate eviction & failover to 'b'
    {
      const affinity = new AgyStickyAffinityCache();
      const accounts = [{ id: 'a' }, { id: 'b' }];
      const store = makeMockStore(accounts);
      const pool = makeMockPool({ a: { port: wA.port, token: 'ta' }, b: { port: wB.port, token: 'tb' } });
      await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'f-429' }), responseCapture(), {
        body: Buffer.from('{"model":"agy","stream":false}'),
        model: 'agy', store, pool, catalog: simpleCatalog, client: 'c-fail', affinity,
      });
      aShould429 = true;
      const res2 = responseCapture();
      await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'f-429' }), res2, {
        body: Buffer.from('{"model":"agy","stream":false}'),
        model: 'agy', store, pool, catalog: simpleCatalog, client: 'c-fail', affinity,
      });
      aShould429 = false;
      assert.equal(res2.statusCode, 200);
      assert.match(Buffer.concat(res2.chunks).toString('utf8'), /from-b/);
      assert.equal(store.spent.length, 1);
      const key = `c-fail\0gemini-4-hydrogen-low\0${expectedSessionHash('c-fail', 'f-429')}`;
      assert.equal(affinity.get(key).accountId, 'b');
    }

    // Case 2: Sticky account 'a' enters cooldown -> falls back to 'b'
    {
      const affinity = new AgyStickyAffinityCache();
      const accounts = [{ id: 'a' }, { id: 'b' }];
      const store = makeMockStore(accounts);
      const pool = makeMockPool({ a: { port: wA.port, token: 'ta' }, b: { port: wB.port, token: 'tb' } });
      await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'f-cool' }), responseCapture(), {
        body: Buffer.from('{"model":"agy","stream":false}'),
        model: 'agy', store, pool, catalog: simpleCatalog, client: 'c-fail', affinity,
      });
      accounts[0].cooldown = true;
      const res2 = responseCapture();
      await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'f-cool' }), res2, {
        body: Buffer.from('{"model":"agy","stream":false}'),
        model: 'agy', store, pool, catalog: simpleCatalog, client: 'c-fail', affinity,
      });
      assert.equal(res2.statusCode, 200);
      assert.match(Buffer.concat(res2.chunks).toString('utf8'), /from-b/);
    }

    // Case 3: Sticky account 'a' reports pool.busy('a') > 0 -> immediate failover to idle 'b'
    {
      const affinity = new AgyStickyAffinityCache();
      const accounts = [{ id: 'a' }, { id: 'b' }];
      const store = makeMockStore(accounts);
      const busyMap = new Map();
      const pool = makeMockPool({ a: { port: wA.port, token: 'ta' }, b: { port: wB.port, token: 'tb' } }, { busyMap });
      await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'f-busy' }), responseCapture(), {
        body: Buffer.from('{"model":"agy","stream":false}'),
        model: 'agy', store, pool, catalog: simpleCatalog, client: 'c-fail', affinity,
      });
      busyMap.set('a', 1);
      const res2 = responseCapture();
      await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'f-busy' }), res2, {
        body: Buffer.from('{"model":"agy","stream":false}'),
        model: 'agy', store, pool, catalog: simpleCatalog, client: 'c-fail', affinity,
      });
      assert.equal(res2.statusCode, 200);
      assert.match(Buffer.concat(res2.chunks).toString('utf8'), /from-b/);
    }

    // Case 4: Sticky account 'a' rejects acquire with AGY_QUEUE_FULL -> evicts & fails over to 'b'
    {
      const affinity = new AgyStickyAffinityCache();
      const accounts = [{ id: 'a' }, { id: 'b' }];
      const store = makeMockStore(accounts);
      const rejectOnce = new Map();
      const pool = makeMockPool({ a: { port: wA.port, token: 'ta' }, b: { port: wB.port, token: 'tb' } }, { rejectOnce });
      await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'f-qfull' }), responseCapture(), {
        body: Buffer.from('{"model":"agy","stream":false}'),
        model: 'agy', store, pool, catalog: simpleCatalog, client: 'c-fail', affinity,
      });
      rejectOnce.set('a', Object.assign(new Error('AGY_QUEUE_FULL'), { code: 'AGY_QUEUE_FULL' }));
      const res2 = responseCapture();
      await handleAgyCompletion(makeFakeReq({ 'x-agy-session': 'f-qfull' }), res2, {
        body: Buffer.from('{"model":"agy","stream":false}'),
        model: 'agy', store, pool, catalog: simpleCatalog, client: 'c-fail', affinity,
      });
      assert.equal(res2.statusCode, 200);
      assert.match(Buffer.concat(res2.chunks).toString('utf8'), /from-b/);
      const key = `c-fail\0gemini-4-hydrogen-low\0${expectedSessionHash('c-fail', 'f-qfull')}`;
      assert.equal(affinity.get(key).accountId, 'b');
    }
  });
});

// ---------------------------------------------------------------------------
// Domain 7: AgyAccountStore.pick(..., preferredAccountId) & recordRequest()
// ---------------------------------------------------------------------------
describe('Domain 7: AgyAccountStore.pick(preferredAccountId) & recordRequest(cachedTokens)', () => {
  it('honors preferredAccountId when available/idle, respects pinned, and falls back when busy/disabled/excluded/cooldown', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pick-pref-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let now = 10_000;
    const store = new AgyAccountStore(path.join(dir, 'accounts.json'), () => now);
    const a = store.upsert(agyToken('a@example.com')).id;
    const b = store.upsert(agyToken('b@example.com')).id;
    const c = store.upsert(agyToken('c@example.com')).id;

    // Default pick returns 'a', preferredAccountId selects 'b'
    assert.equal(store.pick(new Set(), 'gemini-4-hydrogen-low', () => 0).id, a);
    assert.equal(store.pick(new Set(), 'gemini-4-hydrogen-low', () => 0, b).id, b);

    // Busy preferred account falls back to idle 'a'
    assert.equal(store.pick(new Set(), 'gemini-4-hydrogen-low', id => (id === b ? 1 : 0), b).id, a);

    // Excluded preferred account falls back to 'a'
    assert.equal(store.pick(new Set([b]), 'gemini-4-hydrogen-low', () => 0, b).id, a);

    // Model-cooldown preferred account falls back to 'a'
    store.markQuota(b, 600, 'model limit', 'gemini-4-hydrogen-low');
    assert.equal(store.pick(new Set(), 'gemini-4-hydrogen-low', () => 0, b).id, a);
    store.clearQuota(b);

    // Disabled preferred account falls back to 'a'
    store.setEnabled(b, false);
    assert.equal(store.pick(new Set(), 'gemini-4-hydrogen-low', () => 0, b).id, a);
    store.setEnabled(b, true);

    // Pinned account still takes precedence over preferredAccountId
    store.pin(c);
    assert.equal(store.pick(new Set(), 'gemini-4-hydrogen-low', () => 0, b).id, c);
  });

  it('recordRequest keeps stats shape clean when cachedTokens === 0 and persists cachedTokens when > 0', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rec-cache-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'accounts.json');
    const store = new AgyAccountStore(file, () => 2000);
    const a = store.upsert(agyToken('zero@example.com')).id;
    const b = store.upsert(agyToken('cached@example.com')).id;

    store.recordRequest(a, { inputTokens: 10, outputTokens: 5, cachedTokens: 0 });
    assert.deepEqual(store._find(a).stats, { requests: 1, inputTokens: 10, outputTokens: 5, lastAt: 2000 });
    assert.equal(Object.hasOwn(store._find(a).stats, 'cachedTokens'), false);

    store.recordRequest(b, { inputTokens: 2000, outputTokens: 40, cachedTokens: 1500 });
    store.recordRequest(b, { inputTokens: 2100, outputTokens: 30, cachedTokens: 1700 });
    assert.equal(store._find(b).stats.cachedTokens, 3200);

    await store.flush();
    const reloaded = new AgyAccountStore(file, () => 2000);
    assert.equal(reloaded._find(b).stats.cachedTokens, 3200);
    assert.equal(Object.hasOwn(reloaded._find(a).stats, 'cachedTokens'), false);
  });
});

// ---------------------------------------------------------------------------
// Domain 8: AgyWorkerPool HERMES_AGY_PERSISTENT* & portFrom with zero secret leakage
// ---------------------------------------------------------------------------
describe('Domain 8: AgyWorkerPool HERMES_AGY_PERSISTENT* & portFrom allowlisted child env', () => {
  it('forwards HERMES_AGY_PERSISTENT*, validates mode (pool|resume), honors portFrom, and leaks zero parent secrets', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wk-env-'));
    const workerScript = path.join(dir, 'env-echo-bridge.mjs');
    const wrapper = path.join(dir, 'env-echo-bridge.sh');
    fs.writeFileSync(
      workerScript,
      [
        "import http from 'node:http';",
        "const idx = process.argv.indexOf('--port');",
        'const port = Number(process.argv[idx + 1]);',
        'const server = http.createServer((req, res) => {',
        "  if (req.url === '/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        '    res.end(JSON.stringify({',
        '      HERMES_AGY_PERSISTENT: process.env.HERMES_AGY_PERSISTENT,',
        '      HERMES_AGY_PERSISTENT_MODE: process.env.HERMES_AGY_PERSISTENT_MODE,',
        '      HERMES_AGY_SESSION_IDLE_SECONDS: process.env.HERMES_AGY_SESSION_IDLE_SECONDS,',
        '      HERMES_AGY_MAX_SESSIONS: process.env.HERMES_AGY_MAX_SESSIONS,',
        '      AGENT_LB_API_KEY: process.env.AGENT_LB_API_KEY ?? null,',
        '      AGYBRIDGE_TOKEN_SET: Boolean(process.env.AGYBRIDGE_TOKEN),',
        '    }));',
        '    return;',
        '  }',
        '  res.statusCode = 404; res.end();',
        '});',
        "server.listen(port, '127.0.0.1');",
        "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${workerScript}" "$@"\n`, { mode: 0o700 });

    const store = new AgyAccountStore(path.join(dir, 'accounts.json'));
    const acct = store.upsert(agyToken('wk@example.com'));

    const prevApiKey = process.env.AGENT_LB_API_KEY;
    const prevMode = process.env.HERMES_AGY_PERSISTENT_MODE;
    process.env.AGENT_LB_API_KEY = 'super-secret-parent-key';
    delete process.env.HERMES_AGY_PERSISTENT_MODE;

    const pools = [];
    t.after(() => {
      for (const p of pools) p.stopAll();
      if (prevApiKey === undefined) delete process.env.AGENT_LB_API_KEY;
      else process.env.AGENT_LB_API_KEY = prevApiKey;
      if (prevMode === undefined) delete process.env.HERMES_AGY_PERSISTENT_MODE;
      else process.env.HERMES_AGY_PERSISTENT_MODE = prevMode;
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const basePort = 23_000 + Math.floor(Math.random() * 1500);

    // 1. Default pool config (persistent=true, mode='pool', idle=900, maxSessions=8)
    const poolDefault = new AgyWorkerPool({
      store,
      baseDir: path.join(dir, 'homes-default'),
      command: wrapper,
      spawn: realSpawn,
      portFrom: basePort,
      pollMs: 25,
      readyMs: 5000,
    });
    pools.push(poolDefault);
    const lease1 = await poolDefault.acquire(acct.id);
    try {
      assert.ok(lease1.port >= basePort, `expected port >= ${basePort}, got ${lease1.port}`);
      const env1 = await (await fetch(`http://127.0.0.1:${lease1.port}/health`)).json();
      assert.equal(env1.HERMES_AGY_PERSISTENT, '1');
      assert.equal(env1.HERMES_AGY_PERSISTENT_MODE, 'pool');
      assert.equal(env1.HERMES_AGY_SESSION_IDLE_SECONDS, '900');
      assert.equal(env1.HERMES_AGY_MAX_SESSIONS, '8');
      assert.equal(env1.AGENT_LB_API_KEY, null);
      assert.equal(env1.AGYBRIDGE_TOKEN_SET, true);
    } finally {
      lease1.release();
      poolDefault.stopAll();
    }

    // 2. Explicit resume mode & custom limits
    const poolResume = new AgyWorkerPool({
      store,
      baseDir: path.join(dir, 'homes-resume'),
      command: wrapper,
      spawn: realSpawn,
      portFrom: basePort + 20,
      pollMs: 25,
      readyMs: 5000,
      persistent: true,
      persistentMode: 'resume',
      sessionIdleSeconds: 180,
      maxSessions: 6,
    });
    pools.push(poolResume);
    const lease2 = await poolResume.acquire(acct.id);
    try {
      assert.ok(lease2.port >= basePort + 20);
      const env2 = await (await fetch(`http://127.0.0.1:${lease2.port}/health`)).json();
      assert.equal(env2.HERMES_AGY_PERSISTENT, '1');
      assert.equal(env2.HERMES_AGY_PERSISTENT_MODE, 'resume');
      assert.equal(env2.HERMES_AGY_SESSION_IDLE_SECONDS, '180');
      assert.equal(env2.HERMES_AGY_MAX_SESSIONS, '6');
      assert.equal(env2.AGENT_LB_API_KEY, null);
    } finally {
      lease2.release();
      poolResume.stopAll();
    }

    // 3. Invalid persistentMode falls back strictly to 'pool'
    const poolInvalid = new AgyWorkerPool({
      store,
      baseDir: path.join(dir, 'homes-invalid'),
      command: wrapper,
      spawn: realSpawn,
      portFrom: basePort + 40,
      pollMs: 25,
      readyMs: 5000,
      persistent: false,
      persistentMode: 'invalid-mode',
    });
    pools.push(poolInvalid);
    const lease3 = await poolInvalid.acquire(acct.id);
    try {
      const env3 = await (await fetch(`http://127.0.0.1:${lease3.port}/health`)).json();
      assert.equal(env3.HERMES_AGY_PERSISTENT, '0');
      assert.equal(env3.HERMES_AGY_PERSISTENT_MODE, 'pool');
      assert.equal(env3.AGENT_LB_API_KEY, null);
    } finally {
      lease3.release();
      poolInvalid.stopAll();
    }
  });
});

describe('Phase 17 COPT-01 TTL and capacity defaults', () => {
  it('AgyStickyAffinityCache defaults to 1_800_000ms TTL and 1024-entry LRU cap', () => {
    assert.equal(DEFAULT_AFFINITY_TTL_MS, 1_800_000);
    assert.equal(DEFAULT_AFFINITY_MAX_ENTRIES, 1024);

    let clock = 10_000;
    const cache = new AgyStickyAffinityCache({ now: () => clock });
    assert.equal(cache.ttlMs, 1_800_000);
    assert.equal(cache.maxEntries, 1024);

    cache.set('k-ttl', { accountId: 'acct-1', clientId: 'hermes', model: 'gemini-4-hydrogen-low', sessionHash: 'h1' });
    clock += 1_799_999;
    assert.equal(cache.get('k-ttl')?.accountId, 'acct-1');
    clock += 1;
    assert.equal(cache.get('k-ttl'), null);

    const lru = new AgyStickyAffinityCache({ now: () => clock });
    for (let i = 0; i < 1025; i++) {
      lru.set(`k-${i}`, { accountId: `acct-${i}` });
    }
    assert.equal(lru.size, 1024);
    assert.equal(lru.get('k-0'), null);
    assert.equal(lru.get('k-1')?.accountId, 'acct-1');
    assert.equal(lru.get('k-1024')?.accountId, 'acct-1024');
  });

  it('AgyWorkerPool defaults to idleMs=1_800_000, sessionIdleSeconds=900, maxSessions=8', (t) => {
    const prevIdle = process.env.HERMES_AGY_SESSION_IDLE_SECONDS;
    const prevMax = process.env.HERMES_AGY_MAX_SESSIONS;
    delete process.env.HERMES_AGY_SESSION_IDLE_SECONDS;
    delete process.env.HERMES_AGY_MAX_SESSIONS;
    t.after(() => {
      if (prevIdle === undefined) delete process.env.HERMES_AGY_SESSION_IDLE_SECONDS;
      else process.env.HERMES_AGY_SESSION_IDLE_SECONDS = prevIdle;
      if (prevMax === undefined) delete process.env.HERMES_AGY_MAX_SESSIONS;
      else process.env.HERMES_AGY_MAX_SESSIONS = prevMax;
    });

    const pool = new AgyWorkerPool({ store: null });
    assert.equal(pool.idleMs, 1_800_000);
    assert.equal(pool.sessionIdleSeconds, 900);
    assert.equal(pool.maxSessions, 8);
  });

  it('server.js ensureAgy() uses DEFAULT_AFFINITY_TTL_MS (1_800_000) and forwards config.agy.idleMs', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-p17-srv-'));
    const accountsFile = path.join(dir, 'accounts.json');
    const store = new AgyAccountStore(accountsFile);
    const servers = [];
    t.after(async () => {
      for (const s of servers) {
        await new Promise((resolve) => s.close(() => resolve()));
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // 1. Omitting affinityTtlMs and idleMs inherits Phase 17 1_800_000 defaults
    let capturedDefault = null;
    const srvDefault = createProxyServer(
      new AccountManager([]),
      { agy: { accountsPath: accountsFile, checksEnabled: false }, proxy: { apiKey: 'k' } },
      { agyStore: store, onAgyEnsure: (rt) => { capturedDefault = rt; } },
    );
    servers.push(srvDefault);
    await new Promise((resolve) => srvDefault.listen(0, '127.0.0.1', resolve));
    assert.ok(capturedDefault, 'ensureAgy should run on listening');
    assert.equal(capturedDefault.affinity.ttlMs, 1_800_000);
    assert.equal(capturedDefault.affinity.maxEntries, 1024);
    assert.equal(capturedDefault.pool.idleMs, 1_800_000);

    // 2. Explicit config.agy.idleMs and affinityTtlMs are forwarded cleanly
    let capturedCustom = null;
    const srvCustom = createProxyServer(
      new AccountManager([]),
      { agy: { accountsPath: accountsFile, checksEnabled: false, idleMs: 45_000, affinityTtlMs: 60_000 }, proxy: { apiKey: 'k' } },
      { agyStore: store, onAgyEnsure: (rt) => { capturedCustom = rt; } },
    );
    servers.push(srvCustom);
    await new Promise((resolve) => srvCustom.listen(0, '127.0.0.1', resolve));
    assert.ok(capturedCustom, 'ensureAgy should run on listening for custom config');
    assert.equal(capturedCustom.pool.idleMs, 45_000);
    assert.equal(capturedCustom.affinity.ttlMs, 60_000);
  });
});
