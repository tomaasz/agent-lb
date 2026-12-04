import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_INSPECTOR_CAPACITY,
  DEFAULT_MAX_SUBSCRIBERS,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_PENDING_BYTES,
  DEFAULT_MAX_BACKPRESSURE_STRIKES,
  MAX_ATTEMPTS,
  detachShortString,
  sanitizeRequestRecord,
  parseInspectorFilter,
  matchesInspectorFilter,
  RequestEventRing,
  RequestInspector,
} from '../src/request-inspector.js';

function createMockReq(headers = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  return req;
}

function createMockRes({
  writeImpl = null,
  writableLength = 0,
  throwOnEnd = false,
} = {}) {
  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = null;
  res.chunks = [];
  res.writableLength = writableLength;
  res.writableEnded = false;
  res.destroyed = false;
  res.endCalled = 0;
  res.destroyCalled = 0;

  res.writeHead = (status, headers) => {
    res.statusCode = status;
    res.headers = headers;
  };

  res.write = (chunk) => {
    const str = String(chunk);
    res.chunks.push(str);
    if (writeImpl) return writeImpl(str, res);
    return true;
  };

  res.end = () => {
    res.endCalled += 1;
    if (throwOnEnd) throw new Error('socket write after end');
    res.writableEnded = true;
  };

  res.destroy = () => {
    res.destroyCalled += 1;
    res.destroyed = true;
  };

  return res;
}

test('constants expose expected bounded defaults', () => {
  assert.equal(DEFAULT_INSPECTOR_CAPACITY, 1000);
  assert.equal(DEFAULT_MAX_SUBSCRIBERS, 16);
  assert.equal(DEFAULT_HEARTBEAT_MS, 15_000);
  assert.equal(DEFAULT_MAX_PENDING_BYTES, 256 * 1024);
  assert.equal(DEFAULT_MAX_BACKPRESSURE_STRIKES, 3);
  assert.equal(MAX_ATTEMPTS, 8);
});

test('detachShortString handles null/empty, truncates, preserves UTF-8, and detaches large slices', () => {
  assert.equal(detachShortString(null), null);
  assert.equal(detachShortString(undefined), null);
  assert.equal(detachShortString(''), null);
  assert.equal(detachShortString(12345, 4), '1234');
  assert.equal(detachShortString('zażółć gęślą jaźń', 6), 'zażółć');

  const huge = 'x'.repeat(2 * 1024 * 1024) + 'claude-sonnet-4-5';
  const detached = detachShortString(huge.slice(-17), 128);
  assert.equal(detached, 'claude-sonnet-4-5');
  assert.equal(detachShortString('a'.repeat(200)).length, 128);
});

test('sanitizeRequestRecord enforces strict allowlist, strips secrets/bodies/query/hash, and caps attempts', () => {
  const attempts = [];
  for (let i = 0; i < 12; i++) {
    attempts.push({
      account: `acct-${i}`,
      provider: i % 2 === 0 ? 'Anthropic' : undefined,
      status: i === 0 ? 429 : (i === 1 ? -5 : 503),
      reason: `retry-reason-${i}`,
      durationMs: i === 2 ? 'bad' : i * 10.6,
      prompt: `SECRET_ATTEMPT_PROMPT_${i}`,
      authorization: 'Bearer sk-attempt-secret',
    });
  }

  const raw = {
    reqId: 'req-0123456789012345678901234567899999',
    ts: 1_764_400_000_000.4,
    method: '  post  ',
    path: '/v1/messages?api_key=sk-secret-query&token=tok123#secret-fragment',
    client: 'workstation-1',
    sessionIdPrefix: 'sess_abcdef1234567890_secret_tail',
    provider: '  CODEX ',
    requestedModel: 'gpt-5-codex',
    finalModel: 'gpt-5-codex-mini',
    account: 'acct-primary',
    accountId: 'acc_123',
    status: 200,
    ttftMs: 142.7,
    durationMs: 918.2,
    inputTokens: 1200,
    outputTokens: 340,
    cacheReadTokens: 5000,
    cacheCreationTokens: 250,
    failoverCount: 2,
    failoverReason: 'rate-limit-429',
    routingReason: 'sticky-session',
    attempts,
    // Forbidden secret / payload fields that must be silently dropped:
    body: '{"messages":[{"role":"user","content":"TOP_SECRET_BODY"}]}',
    prompt: 'TOP_SECRET_PROMPT',
    messages: [{ role: 'user', content: 'TOP_SECRET_MESSAGE' }],
    headers: { authorization: 'Bearer sk-ant-secret', cookie: 'sid=secret-cookie' },
    authorization: 'Bearer sk-top-secret',
    cookie: 'session=top-secret-cookie',
    apiKey: 'sk-client-api-key',
    accessToken: 'ya29.access-token-secret',
    refreshToken: '1//refresh-token-secret',
  };

  const rec = sanitizeRequestRecord(raw, 42, 1_700_000_000_000);
  const serialized = JSON.stringify(rec);

  // Zero secret or payload leakage
  for (const forbidden of [
    'TOP_SECRET_BODY',
    'TOP_SECRET_PROMPT',
    'TOP_SECRET_MESSAGE',
    'sk-ant-secret',
    'secret-cookie',
    'sk-top-secret',
    'sk-client-api-key',
    'ya29.access-token-secret',
    '1//refresh-token-secret',
    'sk-secret-query',
    'tok123',
    'secret-fragment',
    'SECRET_ATTEMPT_PROMPT',
    'sk-attempt-secret',
    'secret_tail',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `leaked forbidden string: ${forbidden}`);
  }

  assert.equal(rec.id, 42);
  assert.equal(rec.reqId.length, 32);
  assert.equal(rec.ts, 1_764_400_000_000);
  assert.equal(rec.method, 'POST');
  assert.equal(rec.path, '/v1/messages');
  assert.equal(rec.client, 'workstation-1');
  assert.equal(rec.sessionIdPrefix, 'sess_abcdef1');
  assert.equal(rec.provider, 'codex');
  assert.equal(rec.requestedModel, 'gpt-5-codex');
  assert.equal(rec.finalModel, 'gpt-5-codex-mini');
  assert.equal(rec.account, 'acct-primary');
  assert.equal(rec.accountId, 'acc_123');
  assert.equal(rec.status, 200);
  assert.equal(rec.ttftMs, 143);
  assert.equal(rec.durationMs, 918);
  assert.equal(rec.inputTokens, 1200);
  assert.equal(rec.outputTokens, 340);
  assert.equal(rec.cacheReadTokens, 5000);
  assert.equal(rec.cacheCreationTokens, 250);
  assert.equal(rec.failoverCount, 2);
  assert.equal(rec.failoverReason, 'rate-limit-429');
  assert.equal(rec.routingReason, 'sticky-session');

  assert.equal(rec.attempts.length, MAX_ATTEMPTS);
  assert.deepEqual(Object.keys(rec.attempts[0]).sort(), [
    'account',
    'durationMs',
    'provider',
    'reason',
    'status',
  ]);
  assert.equal(rec.attempts[0].provider, 'anthropic');
  assert.equal(rec.attempts[1].provider, null);
  assert.equal(rec.attempts[1].status, null);
  assert.equal(rec.attempts[2].durationMs, null);

  // Defaults & edge cases on empty/malformed inputs
  const emptyRec = sanitizeRequestRecord(null, -1, 1_764_000_000_000);
  assert.equal(emptyRec.id, 0);
  assert.equal(emptyRec.ts, 1_764_000_000_000);
  assert.equal(emptyRec.method, 'POST');
  assert.equal(emptyRec.path, '/');
  assert.equal(emptyRec.provider, 'unknown');
  assert.equal(emptyRec.ttftMs, null);
  assert.equal(emptyRec.durationMs, 0);
  assert.deepEqual(emptyRec.attempts, []);

  const edgeRec = sanitizeRequestRecord({
    ts: -5,
    method: '   ',
    path: 'v1/responses?secret=1',
    provider: 'malicious-provider',
    ttftMs: 0,
    durationMs: -10,
    inputTokens: '',
    outputTokens: Infinity,
    attempts: [],
  }, 7, 1_764_000_000_005);
  assert.equal(edgeRec.ts, 1_764_000_000_005);
  assert.equal(edgeRec.method, 'POST');
  assert.equal(edgeRec.path, '/v1/responses');
  assert.equal(edgeRec.provider, 'unknown');
  assert.equal(edgeRec.ttftMs, 0);
  assert.equal(edgeRec.durationMs, 0);
  assert.equal(edgeRec.inputTokens, 0);
  assert.equal(edgeRec.outputTokens, 0);

  const queryOnlyPath = sanitizeRequestRecord({ path: '?key=secret' }, 8, 1_764_000_000_008);
  assert.equal(queryOnlyPath.path, '/');
});

test('RequestEventRing wraps in O(1) at 1,000 entries and paginates with beforeId, since, and clear', () => {
  let clock = 1_764_500_000_000;
  const ring = new RequestEventRing({ now: () => ++clock });
  assert.equal(ring.capacity, DEFAULT_INSPECTOR_CAPACITY);
  assert.equal(ring.size, 0);
  assert.equal(ring.latestId, 0);

  for (let i = 1; i <= 1250; i++) {
    const rec = ring.record({
      reqId: `req-${i}`,
      provider: i % 2 === 0 ? 'anthropic' : 'codex',
      status: i % 10 === 0 ? 429 : 200,
    });
    assert.equal(rec.id, i);
  }

  assert.equal(ring.size, 1000);
  assert.equal(ring.latestId, 1250);

  // Verify exact retained id range [251..1250] newest-first
  const full = ring.query({}, { limit: 1000 });
  assert.equal(full.items.length, 1000);
  assert.equal(full.totalBuffered, 1000);
  assert.equal(full.latestId, 1250);
  assert.equal(full.hasMore, false);
  assert.equal(full.nextBeforeId, null);
  assert.equal(full.items[0].id, 1250);
  assert.equal(full.items[999].id, 251);

  // Walk backwards via beforeId
  const page1 = ring.query({}, { limit: 3 });
  assert.deepEqual(page1.items.map((r) => r.id), [1250, 1249, 1248]);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextBeforeId, 1248);

  const page2 = ring.query({}, { limit: 3, beforeId: page1.nextBeforeId });
  assert.deepEqual(page2.items.map((r) => r.id), [1247, 1246, 1245]);
  assert.equal(page2.hasMore, true);
  assert.equal(page2.nextBeforeId, 1245);

  // Exact terminal page has hasMore: false
  const tail = ring.query({}, { limit: 2, beforeId: 253 });
  assert.deepEqual(tail.items.map((r) => r.id), [252, 251]);
  assert.equal(tail.hasMore, false);
  assert.equal(tail.nextBeforeId, null);

  // since() returns chronological oldest-to-newest with filter applied
  const resumed = ring.since(1235, { status: 429 });
  assert.deepEqual(resumed.map((r) => r.id), [1240, 1250]);

  // clear() resets size while keeping monotonic ids
  ring.clear();
  assert.equal(ring.size, 0);
  assert.deepEqual(ring.since(0), []);
  const afterClear = ring.record({ status: 200 });
  assert.equal(afterClear.id, 1251);
  assert.equal(ring.size, 1);

  // Capacity clamping & non-function now fallback
  const minRing = new RequestEventRing({ capacity: 0, now: 'not-a-fn' });
  assert.equal(minRing.capacity, 1);
  const maxRing = new RequestEventRing({ capacity: 50_000 });
  assert.equal(maxRing.capacity, 10_000);
  const fallbackRing = new RequestEventRing({ capacity: 'invalid' });
  assert.equal(fallbackRing.capacity, DEFAULT_INSPECTOR_CAPACITY);
});

test('parseInspectorFilter and matchesInspectorFilter support all fields via URLSearchParams and plain objects', () => {
  const params = new URLSearchParams({
    model: ' Sonnet ',
    account: 'Acct-A',
    status: '4XX',
    minLatencyMs: '250',
    minTtftMs: '100',
    failoverReason: 'Rate-Limit',
    failoverOnly: '1',
    client: 'Laptop',
    provider: 'Anthropic',
    q: '/v1/messages',
    limit: '5000',
    beforeId: '42',
    lastEventId: '10',
  });

  const parsed = parseInspectorFilter(params);
  assert.deepEqual(parsed, {
    model: 'sonnet',
    account: 'acct-a',
    status: null,
    statusClass: '4xx',
    minLatencyMs: 250,
    minTtftMs: 100,
    failoverReason: 'rate-limit',
    failoverOnly: true,
    client: 'laptop',
    provider: 'anthropic',
    q: '/v1/messages',
    limit: 1000,
    beforeId: 42,
    lastEventId: 10,
  });

  // Invalid values are ignored safely
  const invalidParsed = parseInspectorFilter({
    status: '999',
    statusClass: '9xx',
    minLatencyMs: '-5',
    minTtftMs: 'Infinity',
    failoverOnly: 'false',
    limit: 'abc',
    beforeId: '0',
    lastEventId: '3.5',
  });
  assert.equal(invalidParsed.status, null);
  assert.equal(invalidParsed.statusClass, null);
  assert.equal(invalidParsed.minLatencyMs, null);
  assert.equal(invalidParsed.minTtftMs, null);
  assert.equal(invalidParsed.failoverOnly, false);
  assert.equal(invalidParsed.limit, 100);
  assert.equal(invalidParsed.beforeId, null);
  assert.equal(invalidParsed.lastEventId, null);

  // Explicit statusClass overrides and exact integer status works
  const exactParsed = parseInspectorFilter({
    status: '429',
    statusClass: '4xx',
    failoverOnly: true,
    limit: '0',
  });
  assert.equal(exactParsed.status, 429);
  assert.equal(exactParsed.statusClass, '4xx');
  assert.equal(exactParsed.failoverOnly, true);
  assert.equal(exactParsed.limit, 1);

  assert.equal(parseInspectorFilter(null).limit, 100);

  const baseRecord = sanitizeRequestRecord({
    path: '/v1/messages',
    client: 'work-laptop',
    provider: 'anthropic',
    requestedModel: 'claude-sonnet-4-5',
    finalModel: 'claude-opus-4',
    account: 'acct-alpha',
    accountId: 'id-alpha-01',
    status: 429,
    ttftMs: 180,
    durationMs: 420,
    failoverCount: 1,
    failoverReason: 'rate-limit-429',
    attempts: [
      { account: 'acct-beta', provider: 'anthropic', status: 503, reason: 'upstream-5xx', durationMs: 200 },
    ],
  }, 1, 1_764_500_000_000);

  assert.equal(matchesInspectorFilter(baseRecord, null), true);
  assert.equal(matchesInspectorFilter(baseRecord, parsed), true);

  // Individual predicate match & mismatch checks
  assert.equal(matchesInspectorFilter(baseRecord, { model: 'opus' }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { model: 'haiku' }), false);

  assert.equal(matchesInspectorFilter(baseRecord, { account: 'id-alpha' }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { account: 'gamma' }), false);

  assert.equal(matchesInspectorFilter(baseRecord, { status: 429 }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { status: 200 }), false);

  assert.equal(matchesInspectorFilter(baseRecord, { statusClass: '4xx' }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { statusClass: '5xx' }), false);

  assert.equal(matchesInspectorFilter(baseRecord, { minLatencyMs: 420 }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { minLatencyMs: 421 }), false);

  assert.equal(matchesInspectorFilter(baseRecord, { minTtftMs: 180 }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { minTtftMs: 181 }), false);
  const noTtftRecord = sanitizeRequestRecord({ ...baseRecord, ttftMs: null }, 2, 1_764_500_000_001);
  assert.equal(matchesInspectorFilter(noTtftRecord, { minTtftMs: 0 }), false);

  // failoverReason matches attempt.reason as well as top-level failoverReason
  assert.equal(matchesInspectorFilter(baseRecord, { failoverReason: 'upstream-5xx' }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { failoverReason: 'auth-401' }), false);

  // failoverOnly checks failoverCount > 0 OR failoverReason
  const cleanRecord = sanitizeRequestRecord({ status: 200, failoverCount: 0 }, 3, 1_764_500_000_002);
  assert.equal(matchesInspectorFilter(cleanRecord, { failoverOnly: true }), false);
  const reasonOnlyRecord = sanitizeRequestRecord({ status: 429, failoverCount: 0, failoverReason: 'rpm-limit' }, 4, 1_764_500_000_003);
  assert.equal(matchesInspectorFilter(reasonOnlyRecord, { failoverOnly: true }), true);

  assert.equal(matchesInspectorFilter(baseRecord, { client: 'work' }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { client: 'mobile' }), false);

  assert.equal(matchesInspectorFilter(baseRecord, { provider: 'anthropic' }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { provider: 'codex' }), false);

  assert.equal(matchesInspectorFilter(baseRecord, { q: 'acct-alpha' }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { q: 'work-laptop' }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { q: 'opus' }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { q: 'rate-limit' }), true);
  assert.equal(matchesInspectorFilter(baseRecord, { q: 'no-such-token' }), false);
});

test('RequestInspector enforces SSE headers, Last-Event-ID resume, filtering, and query()', () => {
  let clock = 1_764_600_000_000;
  const inspector = new RequestInspector({ now: () => ++clock, heartbeatMs: 60_000 });

  inspector.record({ provider: 'anthropic', requestedModel: 'claude-sonnet', status: 200, durationMs: 120 });
  inspector.record({
    provider: 'codex',
    requestedModel: 'gpt-5-codex',
    status: 429,
    durationMs: 310,
    failoverCount: 1,
    failoverReason: 'rate-limit-429',
    authorization: 'Bearer sk-never-stream-me',
    path: '/v1/responses?secret=drop-me',
  });
  inspector.record({ provider: 'anthropic', requestedModel: 'claude-opus', status: 503, durationMs: 500 });

  // query() delegates through parseInspectorFilter
  const queried = inspector.query(new URLSearchParams({ provider: 'anthropic', statusClass: '5xx' }));
  assert.equal(queried.items.length, 1);
  assert.equal(queried.items[0].id, 3);

  // Subscribe with Last-Event-ID header taking precedence over query arg
  const req1 = createMockReq({ 'last-event-id': '1' });
  const res1 = createMockRes();
  const sub1 = inspector.subscribe(req1, res1, {
    filter: { statusClass: '4xx' },
    lastEventId: 99,
  });
  assert.equal(sub1.ok, true);
  assert.equal(res1.statusCode, 200);
  assert.deepEqual(res1.headers, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  assert.equal(res1.chunks[0], ': connected\n\n');
  assert.equal(res1.chunks.length, 2);
  assert.match(res1.chunks[1], /^id: 2\nevent: request\ndata: /);
  assert.equal(res1.chunks[1].includes('sk-never-stream-me'), false);
  assert.equal(res1.chunks[1].includes('drop-me'), false);

  // Invalid Last-Event-ID header falls back to lastEventId query arg
  const req2 = createMockReq({ 'last-event-id': '0' });
  const res2 = createMockRes();
  const sub2 = inspector.subscribe(req2, res2, { lastEventId: 1 });
  assert.equal(sub2.ok, true);
  // Replayed ids 2 and 3 in chronological order
  assert.equal(res2.chunks.length, 3);
  assert.match(res2.chunks[1], /^id: 2\nevent: request\n/);
  assert.match(res2.chunks[2], /^id: 3\nevent: request\n/);

  // Live filtered fan-out: record #4 (status 200) only matches sub2, not sub1 (statusClass 4xx)
  inspector.record({ provider: 'anthropic', status: 200, durationMs: 80 });
  assert.equal(res1.chunks.length, 2);
  assert.equal(res2.chunks.length, 4);
  assert.match(res2.chunks[3], /^id: 4\nevent: request\n/);

  // Record #5 (status 429) matches both sub1 and sub2
  inspector.record({ provider: 'codex', status: 429, durationMs: 90 });
  assert.equal(res1.chunks.length, 3);
  assert.equal(res2.chunks.length, 5);

  inspector.closeAll();
  assert.equal(inspector.stats().subscribers, 0);
  assert.equal(res1.endCalled, 1);
  assert.equal(res1.destroyCalled, 1);
  assert.equal(res2.endCalled, 1);
  assert.equal(res2.destroyCalled, 1);
});

test('RequestInspector enforces hard subscriber cap (16 default) and frees slots on disconnect', () => {
  const inspector = new RequestInspector({ heartbeatMs: 60_000 });
  const pairs = [];

  for (let i = 0; i < DEFAULT_MAX_SUBSCRIBERS; i++) {
    const req = createMockReq();
    const res = createMockRes();
    const out = inspector.subscribe(req, res);
    assert.equal(out.ok, true);
    pairs.push({ req, res });
  }

  assert.equal(inspector.stats().subscribers, 16);
  assert.equal(inspector.stats().maxSubscribers, 16);

  // 17th subscriber rejected with 503 + Retry-After: 5
  const overflow = inspector.subscribe(createMockReq(), createMockRes());
  assert.deepEqual(overflow, {
    ok: false,
    status: 503,
    retryAfterSec: 5,
    error: 'too many active inspector stream subscribers',
  });

  // Disconnect via req close, res close, res error
  pairs[0].req.emit('close');
  assert.equal(inspector.stats().subscribers, 15);
  pairs[1].res.emit('close');
  assert.equal(inspector.stats().subscribers, 14);
  pairs[2].res.emit('error', new Error('EPIPE'));
  assert.equal(inspector.stats().subscribers, 13);

  // Freed slot admits a new subscriber
  const admitted = inspector.subscribe(createMockReq(), createMockRes());
  assert.equal(admitted.ok, true);
  assert.equal(inspector.stats().subscribers, 14);

  inspector.closeAll();
  assert.equal(inspector.stats().subscribers, 0);
});

test('RequestInspector drops slow subscribers on backpressure strikes or pending bytes while resetting strikes on drain', () => {
  const inspector = new RequestInspector({
    heartbeatMs: 60_000,
    maxPendingBytes: 1024,
    maxBackpressureStrikes: 3,
  });

  // 1. Slow subscriber returning false on every write -> evicted on strike 3
  const slowRes = createMockRes({ writeImpl: () => false });
  inspector.subscribe(createMockReq(), slowRes);

  // 2. Recovering subscriber returning false twice, then draining -> stays connected
  let recoverReturnsFalse = true;
  const recoverRes = createMockRes({ writeImpl: () => !recoverReturnsFalse });
  inspector.subscribe(createMockReq(), recoverRes);

  // 3. Pending-bytes overflow subscriber -> evicted immediately on next write
  const overflowRes = createMockRes({ writableLength: 2048 });
  inspector.subscribe(createMockReq(), overflowRes);

  // 4. Throwing subscriber -> removed cleanly without throwing out of record()
  let shouldThrow = false;
  const throwingRes = createMockRes({
    writeImpl: () => {
      if (shouldThrow) throw new Error('broken pipe');
      return true;
    },
    throwOnEnd: true,
  });
  inspector.subscribe(createMockReq(), throwingRes);

  // 5. Already-destroyed subscriber -> removed cleanly without counting as slow drop
  const deadRes = createMockRes();
  inspector.subscribe(createMockReq(), deadRes);
  deadRes.destroyed = true;

  assert.equal(inspector.stats().subscribers, 5);

  shouldThrow = true;
  // Event 1: overflowRes dropped (slow #1), throwingRes dropped (error), deadRes removed,
  // slowRes strike 1, recoverRes strike 1
  assert.doesNotThrow(() => inspector.record({ status: 200 }));
  assert.equal(overflowRes.endCalled, 1);
  assert.equal(overflowRes.destroyCalled, 1);
  assert.equal(inspector.stats().droppedSlowSubscribers, 1);
  assert.equal(inspector.stats().subscribers, 2);

  // Event 2: slowRes strike 2, recoverRes strike 2
  inspector.record({ status: 200 });
  assert.equal(inspector.stats().subscribers, 2);

  // recoverRes drains -> strikes reset to 0!
  recoverRes.emit('drain');
  recoverReturnsFalse = false;

  // Event 3: slowRes hits strike 3 -> evicted (slow #2); recoverRes stays alive!
  inspector.record({ status: 200 });
  assert.equal(slowRes.endCalled, 1);
  assert.equal(slowRes.destroyCalled, 1);
  assert.equal(inspector.stats().droppedSlowSubscribers, 2);
  assert.equal(inspector.stats().subscribers, 1);

  // Event 4: recoverRes continues receiving events
  const beforeChunks = recoverRes.chunks.length;
  inspector.record({ status: 200 });
  assert.equal(recoverRes.chunks.length, beforeChunks + 1);

  // Replay backpressure stops mid-replay cleanly when subscriber overflows
  const replaySlowRes = createMockRes({ writableLength: 4096 });
  inspector.subscribe(createMockReq(), replaySlowRes, { lastEventId: 1 });
  assert.equal(replaySlowRes.endCalled, 1);
  assert.equal(inspector.stats().droppedSlowSubscribers, 3);
  assert.equal(inspector.stats().subscribers, 1);

  inspector.closeAll();
  assert.equal(inspector.stats().subscribers, 0);
});

test('RequestInspector heartbeat starts on first subscriber, emits comments, and stops when empty', async () => {
  let tickTs = 1_764_700_000_000;
  const inspector = new RequestInspector({
    heartbeatMs: 25,
    now: () => {
      tickTs += 1000;
      return tickTs;
    },
  });

  assert.equal(inspector._heartbeatTimer, null);

  const req = createMockReq();
  const res = createMockRes();
  inspector.subscribe(req, res);
  assert.notEqual(inspector._heartbeatTimer, null);

  await new Promise((resolve) => setTimeout(resolve, 90));
  const heartbeats = res.chunks.filter((c) => c.startsWith(': heartbeat '));
  assert.ok(heartbeats.length >= 1, `expected >= 1 heartbeat, got ${heartbeats.length}`);
  assert.match(heartbeats[0], /^: heartbeat \d+\n\n$/);

  // Disconnecting last subscriber automatically stops the heartbeat timer
  req.emit('close');
  assert.equal(inspector.stats().subscribers, 0);
  assert.equal(inspector._heartbeatTimer, null);
});

test('RequestInspector real loopback HTTP SSE smoke test with Last-Event-ID resume and clean teardown', async () => {
  const inspector = new RequestInspector({ heartbeatMs: 60_000 });
  inspector.record({
    reqId: 'req-1',
    provider: 'anthropic',
    requestedModel: 'claude-sonnet',
    status: 200,
    durationMs: 100,
  });
  inspector.record({
    reqId: 'req-2',
    provider: 'codex',
    requestedModel: 'gpt-5-codex',
    status: 429,
    durationMs: 250,
    failoverCount: 1,
    failoverReason: 'rate-limit-429',
    path: '/v1/responses?api_key=sk-wire-secret',
    authorization: 'Bearer sk-header-secret',
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const sub = inspector.subscribe(req, res, { filter: url.searchParams });
    if (!sub.ok) {
      res.writeHead(sub.status, { 'Retry-After': String(sub.retryAfterSec) });
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const received = await new Promise((resolve, reject) => {
      let body = '';
      const clientReq = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/inspector/stream?provider=codex',
          headers: { 'Last-Event-ID': '1' },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
          assert.equal(res.headers['cache-control'], 'no-store');
          assert.equal(res.headers['x-accel-buffering'], 'no');

          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
            if (body.includes('id: 3\n')) {
              clientReq.destroy();
              resolve(body);
            }
          });
          res.on('error', () => {
            // Expected on clientReq.destroy()
          });

          // Emit a live matching event after initial connect + replay
          setTimeout(() => {
            inspector.record({
              reqId: 'req-3',
              provider: 'codex',
              requestedModel: 'gpt-5-codex',
              status: 200,
              durationMs: 140,
            });
          }, 20);
        },
      );
      clientReq.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });

    assert.ok(received.startsWith(': connected\n\n'));
    assert.ok(received.includes('id: 2\nevent: request\ndata: '));
    assert.ok(received.includes('id: 3\nevent: request\ndata: '));
    assert.equal(received.includes('id: 1\n'), false);
    assert.equal(received.includes('sk-wire-secret'), false);
    assert.equal(received.includes('sk-header-secret'), false);
  } finally {
    inspector.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});
