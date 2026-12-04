import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RecentRingBuffer, ProxyMetrics } from '../src/metrics.js';
import { SessionTracker } from '../src/session-tracker.js';
import { AccountManager } from '../src/account-manager.js';

test('RecentRingBuffer wraps past capacity in chronological order and clears evicted slots for GC', () => {
  const buf = new RecentRingBuffer(4);
  assert.equal(buf.length, 0);
  assert.equal(buf.shift(), undefined);

  for (let i = 1; i <= 6; i++) {
    buf.push({ at: i * 100, failed: i % 2 === 0 });
  }
  assert.equal(buf.length, 4);
  assert.deepEqual([...buf].map((r) => r.at), [300, 400, 500, 600]);

  const first = buf.shift();
  assert.equal(first.at, 300);
  assert.equal(buf.length, 3);
  assert.deepEqual([...buf].map((r) => r.at), [400, 500, 600]);

  const pruned = buf.pruneBefore(550);
  assert.equal(pruned, 2);
  assert.equal(buf.length, 1);
  assert.deepEqual([...buf].map((r) => r.at), [600]);

  // Verify evicted backing slots are cleared to undefined for GC
  const liveCount = buf._buf.filter((x) => x !== undefined).length;
  assert.equal(liveCount, 1);

  buf.clear();
  assert.equal(buf.length, 0);
  assert.equal(buf._buf.filter((x) => x !== undefined).length, 0);
});

test('ProxyMetrics uses RecentRingBuffer(10_000) with mutable iteration and O(1) throughput', () => {
  const metrics = new ProxyMetrics();
  assert.ok(metrics.recent instanceof RecentRingBuffer);

  // Fill 25 responses with 5 failures -> high_error_rate fires
  for (let i = 0; i < 25; i++) {
    const res = new EventEmitter();
    res.statusCode = i < 5 ? 503 : 200;
    res.writableFinished = true;
    metrics.start(res);
    res.emit('finish');
  }
  assert.equal(metrics.recent.length, 25);
  assert.equal(metrics.alerts()[0].firing, true);
  assert.equal(metrics.alerts()[0].failures, 5);

  // Mutable live-reference iteration contract (test/observability-policy.test.js:56)
  for (const row of metrics.recent) row.at -= 301_000;
  assert.equal(metrics.alerts()[0].firing, false);
  assert.equal(metrics.recent.length, 0);

  // Throughput sanity: push 50,000 entries (5x capacity) and prune all
  const now = Date.now();
  const t0 = performance.now();
  for (let i = 0; i < 50_000; i++) {
    metrics.recent.push({ at: now - 600_000 + i, failed: (i & 7) === 0 });
  }
  assert.equal(metrics.recent.length, 10_000);
  const firstAt = [...metrics.recent][0].at;
  assert.equal(firstAt, now - 600_000 + 40_000);
  metrics.prune();
  const elapsedMs = performance.now() - t0;
  assert.equal(metrics.recent.length, 0);
  assert.ok(elapsedMs < 2000, `expected fast O(1) push+prune, took ${elapsedMs}ms`);
});

test('SessionTracker.stats supports server-side pagination while omitting items when detail is false', () => {
  let now = 10_000;
  const tracker = new SessionTracker({ now: () => now });

  for (let i = 0; i < 5; i++) {
    now += 100;
    tracker.touch(`sess-${i}`, 0, 'opus', now, { client: `client-${i}` });
  }

  // detail: false omits items and pagination metadata
  const summary = tracker.stats(now, { detail: false });
  assert.equal(summary.known, 5);
  assert.equal(summary.active, 5);
  assert.equal('items' in summary, false);

  // detail: true unpaginated returns all newest-first with total/limit/offset/hasMore
  const all = tracker.stats(now, { detail: true });
  assert.equal(all.total, 5);
  assert.equal(all.limit, 5);
  assert.equal(all.offset, 0);
  assert.equal(all.hasMore, false);
  assert.deepEqual(all.items.map((x) => x.id), ['sess-4', 'sess-3', 'sess-2', 'sess-1', 'sess-0']);

  // Paginated slices
  const page1 = tracker.stats(now, { detail: true, limit: 2, offset: 0 });
  assert.deepEqual(page1.items.map((x) => x.id), ['sess-4', 'sess-3']);
  assert.equal(page1.total, 5);
  assert.equal(page1.limit, 2);
  assert.equal(page1.offset, 0);
  assert.equal(page1.hasMore, true);

  const page2 = tracker.stats(now, { detail: true, limit: 2, offset: 2 });
  assert.deepEqual(page2.items.map((x) => x.id), ['sess-2', 'sess-1']);
  assert.equal(page2.total, 5);
  assert.equal(page2.limit, 2);
  assert.equal(page2.offset, 2);
  assert.equal(page2.hasMore, true);

  const page3 = tracker.stats(now, { detail: true, limit: 2, offset: 4 });
  assert.deepEqual(page3.items.map((x) => x.id), ['sess-0']);
  assert.equal(page3.total, 5);
  assert.equal(page3.limit, 2);
  assert.equal(page3.offset, 4);
  assert.equal(page3.hasMore, false);

  // Offset past total returns empty slice with hasMore: false
  const pastEnd = tracker.stats(now, { detail: true, limit: 2, offset: 50 });
  assert.deepEqual(pastEnd.items, []);
  assert.equal(pastEnd.total, 5);
  assert.equal(pastEnd.limit, 2);
  assert.equal(pastEnd.offset, 50);
  assert.equal(pastEnd.hasMore, false);

  // limit: 0 returns empty items with total preserved
  const zeroLimit = tracker.stats(now, { detail: true, limit: 0, offset: 0 });
  assert.deepEqual(zeroLimit.items, []);
  assert.equal(zeroLimit.total, 5);
  assert.equal(zeroLimit.limit, 0);
  assert.equal(zeroLimit.offset, 0);
  assert.equal(zeroLimit.hasMore, true);

  // Negative and NaN values safely clamped
  const clampedNeg = tracker.stats(now, { detail: true, limit: -10, offset: -5 });
  assert.deepEqual(clampedNeg.items, []);
  assert.equal(clampedNeg.total, 5);
  assert.equal(clampedNeg.limit, 0);
  assert.equal(clampedNeg.offset, 0);
  assert.equal(clampedNeg.hasMore, true);

  const clampedNaN = tracker.stats(now, { detail: true, limit: 'not-a-number', offset: 'nope' });
  assert.equal(clampedNaN.items.length, 5);
  assert.equal(clampedNaN.total, 5);
  assert.equal(clampedNaN.limit, 5);
  assert.equal(clampedNaN.offset, 0);
  assert.equal(clampedNaN.hasMore, false);
});

test('AccountManager.getStatus forwards sessionsLimit and sessionsOffset to SessionTracker', () => {
  const am = new AccountManager([
    { name: 'acc-1', provider: 'anthropic', type: 'api-key', apiKey: 'sk-test-1' },
  ]);
  const baseTime = Date.now();
  for (let i = 0; i < 4; i++) {
    am.sessionTracker.touch(`am-sess-${i}`, 0, 'sonnet', baseTime + i * 10, { client: 'cli' });
  }

  const hidden = am.getStatus({ sessionDetail: false, sessionsLimit: 2, sessionsOffset: 0 });
  assert.equal('items' in hidden.sessions, false);
  assert.equal(hidden.sessions.known, 4);

  const paged = am.getStatus({ sessionDetail: true, sessionsLimit: 2, sessionsOffset: 1 });
  assert.equal(paged.sessions.total, 4);
  assert.equal(paged.sessions.limit, 2);
  assert.equal(paged.sessions.offset, 1);
  assert.equal(paged.sessions.hasMore, true);
  assert.deepEqual(paged.sessions.items.map((x) => x.id), ['am-sess-2', 'am-sess-1']);
});
