import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  TTFT_HISTOGRAM_BOUNDS_MS,
  BUCKETS_24H,
  BUCKET_MS_5M,
  BUCKETS_7D,
  BUCKET_MS_1H,
  MAX_ACCOUNTS_PER_BUCKET,
  MAX_CLIENTS_PER_BUCKET,
  MAX_PROVIDERS_PER_BUCKET,
  observeHistogram,
  histogramQuantile,
  AnalyticsStore,
} from '../src/analytics-store.js';
import { OVERFLOW_KEY } from '../src/client-usage.js';

const BASE_TS = Date.UTC(2026, 5, 1, 0, 0, 0); // 2026-06-01T00:00:00Z (aligned to 5m and 1h)

describe('AnalyticsStore constants and TTFT histograms', () => {
  it('exports expected constants and frozen 20-bin log-scale histogram bounds', () => {
    assert.equal(BUCKETS_24H, 288);
    assert.equal(BUCKET_MS_5M, 300_000);
    assert.equal(BUCKETS_7D, 168);
    assert.equal(BUCKET_MS_1H, 3_600_000);
    assert.equal(MAX_ACCOUNTS_PER_BUCKET, 64);
    assert.equal(MAX_CLIENTS_PER_BUCKET, 64);
    assert.equal(MAX_PROVIDERS_PER_BUCKET, 8);

    assert.ok(Object.isFrozen(TTFT_HISTOGRAM_BOUNDS_MS));
    assert.equal(TTFT_HISTOGRAM_BOUNDS_MS.length, 20);
    assert.equal(TTFT_HISTOGRAM_BOUNDS_MS[0], 25);
    assert.equal(TTFT_HISTOGRAM_BOUNDS_MS[18], 300_000);
    assert.equal(TTFT_HISTOGRAM_BOUNDS_MS[19], Infinity);
    for (let i = 1; i < TTFT_HISTOGRAM_BOUNDS_MS.length; i += 1) {
      assert.ok(TTFT_HISTOGRAM_BOUNDS_MS[i] > TTFT_HISTOGRAM_BOUNDS_MS[i - 1]);
    }
  });

  it('observeHistogram and histogramQuantile handle empty, invalid, boundary, and tail values', () => {
    const hist = new Uint32Array(20);
    assert.equal(histogramQuantile(hist, 0.5), null);
    assert.equal(histogramQuantile(null, 0.5), null);
    assert.equal(histogramQuantile(new Uint32Array(5), 0.5), null);
    assert.equal(histogramQuantile(hist, -0.1), null);
    assert.equal(histogramQuantile(hist, 1.1), null);
    assert.equal(histogramQuantile(hist, NaN), null);

    // Invalid observations are ignored silently
    observeHistogram(null, 100);
    observeHistogram(new Uint32Array(3), 100);
    observeHistogram(hist, null);
    observeHistogram(hist, undefined);
    observeHistogram(hist, NaN);
    observeHistogram(hist, Infinity);
    observeHistogram(hist, -5);
    observeHistogram(hist, true);
    observeHistogram(hist, false);
    assert.equal(histogramQuantile(hist, 0.5), null);

    // Single-bin interpolation check: 10 samples in (50, 100]
    for (let i = 0; i < 10; i += 1) observeHistogram(hist, 80);
    assert.equal(histogramQuantile(hist, 0), 50);
    assert.equal(histogramQuantile(hist, 0.5), 75);
    assert.equal(histogramQuantile(hist, 0.95), 98);
    assert.equal(histogramQuantile(hist, 0.99), 100);
    assert.equal(histogramQuantile(hist, 1), 100);

    // Extreme tail (> 300_000 ms) falls into Infinity bin and caps at 300_000
    const tailHist = new Uint32Array(20);
    observeHistogram(tailHist, 400_000);
    assert.equal(tailHist[19], 1);
    assert.equal(histogramQuantile(tailHist, 0.5), 300_000);
    assert.equal(histogramQuantile(tailHist, 0.99), 300_000);
  });

  it('produces monotonic p50 <= p95 <= p99 across samples spanning 10ms..400,000ms', () => {
    const hist = new Uint32Array(20);
    const samples = [
      10, 15, 25, 40, 80, 120, 250, 400, 600, 900,
      1200, 1800, 2500, 4200, 7500, 11000, 19000, 28000, 55000, 110000, 250000, 400000,
    ];
    for (const ms of samples) observeHistogram(hist, ms);
    const p50 = histogramQuantile(hist, 0.5);
    const p95 = histogramQuantile(hist, 0.95);
    const p99 = histogramQuantile(hist, 0.99);
    assert.equal(typeof p50, 'number');
    assert.equal(typeof p95, 'number');
    assert.equal(typeof p99, 'number');
    assert.ok(p50 <= p95, `expected p50 (${p50}) <= p95 (${p95})`);
    assert.ok(p95 <= p99, `expected p95 (${p95}) <= p99 (${p99})`);
    assert.ok(p50 >= 500 && p50 <= 3000, `p50 (${p50}) should fall in middle log range`);
    assert.ok(p99 >= 120_000 && p99 <= 300_000, `p99 (${p99}) should reflect high tail`);
  });
});

describe('AnalyticsStore circular rings, rollover, and basic recording', () => {
  it('rolls over 24h ring after 30h while preserving events in 7d ring, and evicts after > 7d', () => {
    let clock = BASE_TS;
    const store = new AnalyticsStore({ now: () => clock });

    // Record at t=0h
    assert.equal(store.recordRequest({
      ts: clock,
      account: 'acct-a',
      client: 'ws-1',
      provider: 'anthropic',
      status: 200,
      ttftMs: 120,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheCreationTokens: 100,
    }), true);

    // Record at t=12h (with error + failover)
    clock = BASE_TS + 12 * BUCKET_MS_1H;
    store.recordRequest({
      ts: clock,
      account: 'acct-b',
      client: 'ws-2',
      provider: 'codex',
      status: 502,
      failoverCount: 2,
      ttftMs: 1800,
      inputTokens: 400,
      outputTokens: 50,
    });

    // Advance to t=30h (t=0h is now > 24h old, t=12h is 18h old)
    clock = BASE_TS + 30 * BUCKET_MS_1H;
    store.recordRequest({
      account: 'acct-a',
      client: 'ws-1',
      provider: 'anthropic',
      status: 200,
      failed: true,
      ttftMs: 300,
      inputTokens: 600,
      outputTokens: 150,
    });

    const q24 = store.query({ range: '24h' });
    assert.equal(q24.ok, true);
    assert.equal(q24.range, '24h');
    assert.equal(q24.window, '24h');
    assert.equal(q24.bucketMs, BUCKET_MS_5M);
    assert.equal(q24.series.length, BUCKETS_24H);
    assert.equal(q24.series[0].ts, q24.fromTs);
    assert.equal(q24.series[BUCKETS_24H - 1].ts, q24.toTs);
    for (let i = 1; i < q24.series.length; i += 1) {
      assert.equal(q24.series[i].ts - q24.series[i - 1].ts, BUCKET_MS_5M);
    }
    // t=0h evicted from 24h; t=12h + t=30h remain
    assert.equal(q24.totals.requests, 2);
    assert.equal(q24.totals.errors, 2);
    assert.equal(q24.totals.failovers, 1);
    assert.equal(q24.totals.inputTokens, 1000);
    assert.equal(q24.totals.outputTokens, 200);

    const q7 = store.query({ window: '7d' });
    assert.equal(q7.range, '7d');
    assert.equal(q7.window, '7d');
    assert.equal(q7.bucketMs, BUCKET_MS_1H);
    assert.equal(q7.series.length, BUCKETS_7D);
    // All 3 events remain in 7d
    assert.equal(q7.totals.requests, 3);
    assert.equal(q7.totals.inputTokens, 2000);
    assert.equal(q7.totals.outputTokens, 400);
    assert.equal(q7.totals.cacheReadTokens, 500);
    assert.equal(q7.totals.cacheCreationTokens, 100);

    // Advance > 7d past t=0h (t = 175h); t=0h evicted from 7d, ring stays fixed length
    clock = BASE_TS + 175 * BUCKET_MS_1H;
    store.recordRequest({ ts: clock, account: 'acct-c', status: 200, inputTokens: 10 });
    assert.equal(store._r24h.length, BUCKETS_24H);
    assert.equal(store._r7d.length, BUCKETS_7D);
    const q7Later = store.query({ range: '7d' });
    assert.equal(q7Later.totals.requests, 3); // t=12h (163h old), t=30h (145h old), t=175h
    assert.equal(q7Later.totals.inputTokens, 1010);

    // Reset clears both rings completely
    store.reset();
    assert.equal(store.query({ range: '24h' }).totals.requests, 0);
    assert.equal(store.query({ range: '7d' }).totals.requests, 0);
  });

  it('ignores stale/far-future timestamps, invalid samples, and invalid constructor options safely', () => {
    let clock = BASE_TS + 200 * BUCKET_MS_1H;
    const store = new AnalyticsStore({
      now: () => clock,
      maxAccountsPerBucket: -5,
      maxClientsPerBucket: NaN,
      maxProvidersPerBucket: 0,
    });
    assert.equal(store._maxAccountsPerBucket, MAX_ACCOUNTS_PER_BUCKET);
    assert.equal(store._maxClientsPerBucket, MAX_CLIENTS_PER_BUCKET);
    assert.equal(store._maxProvidersPerBucket, MAX_PROVIDERS_PER_BUCKET);

    assert.equal(store.recordRequest(null), false);
    assert.equal(store.recordRequest('invalid'), false);
    // Older than 7d window -> ignored in both rings
    assert.equal(store.recordRequest({ ts: BASE_TS, inputTokens: 999 }), false);
    // Far future (> currentAligned + bucketMs) -> ignored in both rings
    assert.equal(store.recordRequest({ ts: clock + 5 * BUCKET_MS_1H, inputTokens: 999 }), false);
    // Non-finite ts -> ignored
    assert.equal(store.recordRequest({ ts: NaN, inputTokens: 999 }), false);
    assert.equal(store.query({ range: '7d' }).totals.requests, 0);

    // Between 24h and 7d old -> updates 7d only, not 24h
    assert.equal(store.recordRequest({ ts: clock - 48 * BUCKET_MS_1H, inputTokens: 55.9, outputTokens: -10 }), true);
    assert.equal(store.query({ range: '24h' }).totals.requests, 0);
    assert.equal(store.query({ range: '7d' }).totals.requests, 1);
    assert.equal(store.query({ range: '7d' }).totals.inputTokens, 55);
    assert.equal(store.query({ range: '7d' }).totals.outputTokens, 0);

    // Default constructor (no options, non-function now fallback) works cleanly
    const defaultStore = new AnalyticsStore({ now: 'not-a-fn' });
    assert.equal(defaultStore.recordRequest({ account: 'x'.repeat(150), status: 200 }), true);
    const snap = defaultStore.query({ now: NaN });
    assert.equal(snap.totals.requests, 1);
    assert.equal(Object.keys(snap.byAccount)[0].length, 96);
  });
});

describe('AnalyticsStore quota recording', () => {
  it('averages and tracks max utilization per bucket and per account, clamping/ignoring invalid inputs', () => {
    const clock = BASE_TS;
    const store = new AnalyticsStore({ now: () => clock });

    assert.equal(store.recordQuota(null), false);
    assert.equal(store.recordQuota({ account: 'acct-a' }), false);
    assert.equal(store.recordQuota({ account: 'acct-a', utilization: true }), false);
    assert.equal(store.recordQuota({ account: 'acct-a', utilization: NaN }), false);
    assert.equal(store.recordQuota({ account: 'acct-a', utilization: Infinity }), false);
    assert.equal(store.recordQuota({ ts: BASE_TS - 200 * BUCKET_MS_1H, account: 'acct-a', utilization: 0.5 }), false);

    // Valid + out-of-range clamped to [0, 1]
    assert.equal(store.recordQuota({ ts: clock, account: 'acct-a', utilization: 0.2 }), true);
    assert.equal(store.recordQuota({ ts: clock, account: 'acct-a', utilization: 0.8 }), true);
    assert.equal(store.recordQuota({ ts: clock, account: 'acct-b', utilization: -0.5 }), true); // clamped to 0
    assert.equal(store.recordQuota({ ts: clock, account: 'acct-b', utilization: 1.7 }), true); // clamped to 1
    assert.equal(store.recordQuota({ account: null, utilization: 0.5 }), true); // bucket-level only

    const q24 = store.query({ range: '24h' });
    // Total samples: 0.2 + 0.8 + 0 + 1 + 0.5 = 2.5 / 5 = 0.5; max = 1
    assert.equal(q24.totals.avgQuotaUtil, 0.5);
    assert.equal(q24.totals.maxQuotaUtil, 1);
    assert.equal(q24.byAccount['acct-a'].avgQuotaUtil, 0.5);
    assert.equal(q24.byAccount['acct-a'].maxQuotaUtil, 0.8);
    assert.equal(q24.byAccount['acct-b'].avgQuotaUtil, 0.5);
    assert.equal(q24.byAccount['acct-b'].maxQuotaUtil, 1);

    // Current bucket point in series also reflects quota even with 0 requests
    const lastPoint = q24.series[BUCKETS_24H - 1];
    assert.equal(lastPoint.requests, 0);
    assert.equal(lastPoint.avgQuotaUtil, 0.5);
    assert.equal(lastPoint.maxQuotaUtil, 1);
  });
});

describe('AnalyticsStore bounded cardinality and prototype-pollution safety', () => {
  it('caps per-bucket byAccount/byClient at 64 + (other) and preserves exact totals', () => {
    const clock = BASE_TS;
    const store = new AnalyticsStore({ now: () => clock });

    for (let i = 0; i < 120; i += 1) {
      store.recordRequest({
        ts: clock,
        account: `acct-${i}`,
        client: `client-${i}`,
        provider: `prov-${i % 15}`,
        status: 200,
        ttftMs: 100 + i,
        inputTokens: 10,
        outputTokens: 5,
      });
    }
    // Re-recording an already-tracked key updates its own slot rather than overflow
    store.recordRequest({
      ts: clock,
      account: 'acct-0',
      client: 'client-0',
      provider: 'prov-0',
      status: 200,
      ttftMs: 100,
      inputTokens: 100,
      outputTokens: 50,
    });
    // Recording literal OVERFLOW_KEY merges cleanly
    store.recordRequest({
      ts: clock,
      account: OVERFLOW_KEY,
      client: OVERFLOW_KEY,
      provider: OVERFLOW_KEY,
      status: 200,
      inputTokens: 20,
      outputTokens: 10,
    });

    const res = store.query({ range: '24h' });
    assert.equal(res.totals.requests, 122);
    assert.equal(res.totals.inputTokens, 120 * 10 + 100 + 20);
    assert.equal(res.totals.outputTokens, 120 * 5 + 50 + 10);

    const accountKeys = Object.keys(res.byAccount);
    const clientKeys = Object.keys(res.byClient);
    const providerKeys = Object.keys(res.byProvider);

    assert.equal(accountKeys.length, MAX_ACCOUNTS_PER_BUCKET + 1);
    assert.equal(clientKeys.length, MAX_CLIENTS_PER_BUCKET + 1);
    assert.equal(providerKeys.length, MAX_PROVIDERS_PER_BUCKET + 1);
    assert.ok(Object.hasOwn(res.byAccount, OVERFLOW_KEY));
    assert.ok(Object.hasOwn(res.byClient, OVERFLOW_KEY));
    assert.ok(Object.hasOwn(res.byProvider, OVERFLOW_KEY));

    // Exact sum conservation across all bounded maps
    const sumField = (map, field) => Object.values(map).reduce((acc, e) => acc + e[field], 0);
    assert.equal(sumField(res.byAccount, 'requests'), res.totals.requests);
    assert.equal(sumField(res.byAccount, 'inputTokens'), res.totals.inputTokens);
    assert.equal(sumField(res.byClient, 'requests'), res.totals.requests);
    assert.equal(sumField(res.byClient, 'outputTokens'), res.totals.outputTokens);
    assert.equal(sumField(res.byProvider, 'requests'), res.totals.requests);
    assert.equal(res.byAccount['acct-0'].requests, 2);
    assert.equal(res.byAccount[OVERFLOW_KEY].requests, (120 - 64) + 1);
  });

  it('folds __proto__, constructor, and prototype into (other) without polluting Object.prototype', () => {
    const clock = BASE_TS;
    const store = new AnalyticsStore({ now: () => clock });

    for (const hostile of ['__proto__', 'constructor', 'prototype']) {
      store.recordRequest({
        ts: clock,
        account: hostile,
        client: hostile,
        provider: hostile,
        status: 200,
        inputTokens: 10,
      });
    }

    assert.equal(({}).polluted, undefined);
    assert.equal(({}).requests, undefined);

    const activeSlot = store._r24h.find((b) => b.ts === clock);
    assert.equal(Object.getPrototypeOf(activeSlot.byAccount), null);
    assert.equal(Object.getPrototypeOf(activeSlot.byClient), null);
    assert.equal(Object.getPrototypeOf(activeSlot.byProvider), null);

    const res = store.query({ range: '24h' });
    assert.deepEqual(Object.keys(res.byAccount), [OVERFLOW_KEY]);
    assert.deepEqual(Object.keys(res.byClient), [OVERFLOW_KEY]);
    assert.deepEqual(Object.keys(res.byProvider), [OVERFLOW_KEY]);
    assert.equal(res.byAccount[OVERFLOW_KEY].requests, 3);
    assert.equal(res.byClient[OVERFLOW_KEY].requests, 3);
    assert.equal(res.byProvider[OVERFLOW_KEY].requests, 3);

    // Querying with forbidden key safely resolves to OVERFLOW_KEY
    const filtered = store.query({ range: '24h', account: '__proto__' });
    assert.equal(filtered.totals.requests, 3);
  });
});

describe('AnalyticsStore query filtering and validation', () => {
  it('projects series and totals accurately for account, client, and provider filters and rejects invalid ranges', () => {
    let clock = BASE_TS;
    const store = new AnalyticsStore({ now: () => clock });

    store.recordRequest({
      ts: clock,
      account: 'acct-a',
      client: 'ws-1',
      provider: 'anthropic',
      status: 200,
      ttftMs: 150,
      inputTokens: 100,
      outputTokens: 50,
    });
    store.recordQuota({ ts: clock, account: 'acct-a', utilization: 0.4 });

    clock += BUCKET_MS_5M;
    store.recordRequest({
      ts: clock,
      account: 'acct-b',
      client: 'ws-2',
      provider: 'codex',
      status: 500,
      failoverCount: 1,
      ttftMs: 2500,
      inputTokens: 300,
      outputTokens: 80,
    });
    store.recordQuota({ ts: clock, account: 'acct-b', utilization: 0.9 });

    // Default query -> 24h
    const all = store.query();
    assert.equal(all.range, '24h');
    assert.equal(all.series.length, BUCKETS_24H);
    assert.equal(all.totals.requests, 2);
    assert.equal(all.histogramBoundsMs.length, 20);
    assert.equal(all.histogramBoundsMs[19], null);

    // Account filter
    const byAcctA = store.query({ range: '24h', account: 'acct-a' });
    assert.equal(byAcctA.totals.requests, 1);
    assert.equal(byAcctA.totals.inputTokens, 100);
    assert.equal(byAcctA.totals.avgQuotaUtil, 0.4);
    assert.equal(byAcctA.totals.maxQuotaUtil, 0.4);
    assert.ok(byAcctA.totals.ttftP50Ms >= 100 && byAcctA.totals.ttftP50Ms <= 200);
    const nonZeroAcct = byAcctA.series.filter((p) => p.requests > 0);
    assert.equal(nonZeroAcct.length, 1);
    assert.equal(nonZeroAcct[0].ts, BASE_TS);

    // Client filter
    const byWs2 = store.query({ range: '24h', client: 'ws-2' });
    assert.equal(byWs2.totals.requests, 1);
    assert.equal(byWs2.totals.errors, 1);
    assert.equal(byWs2.totals.failovers, 1);
    assert.equal(byWs2.totals.inputTokens, 300);
    assert.equal(byWs2.totals.ttftP50Ms, null);
    assert.equal(byWs2.totals.avgQuotaUtil, null);

    // Provider filter
    const byCodex = store.query({ range: '24h', provider: 'codex' });
    assert.equal(byCodex.totals.requests, 1);
    assert.equal(byCodex.totals.inputTokens, 300);
    assert.ok(byCodex.totals.ttftP50Ms >= 2000 && byCodex.totals.ttftP50Ms <= 3000);

    // Missing filter key -> all-zero series
    const missing = store.query({ range: '24h', account: 'does-not-exist' });
    assert.equal(missing.totals.requests, 0);
    assert.equal(missing.totals.ttftP50Ms, null);
    assert.equal(missing.totals.avgQuotaUtil, null);

    // Missing client/provider filter keys
    assert.equal(store.query({ range: '24h', client: 'none' }).totals.requests, 0);
    assert.equal(store.query({ range: '24h', provider: 'none' }).totals.requests, 0);

    // Invalid range/window throws RangeError
    assert.throws(() => store.query({ range: '30d' }), RangeError);
    assert.throws(() => store.query({ window: '1h' }), RangeError);
  });
});

describe('AnalyticsStore persistence round-trip and corruption resilience', () => {
  it('exportState/restoreState and export/restore aliases round-trip 24h/7d state cleanly', () => {
    let clock = BASE_TS;
    const src = new AnalyticsStore({ now: () => clock });

    src.recordRequest({
      ts: clock,
      account: 'acct-a',
      client: 'ws-1',
      provider: 'anthropic',
      status: 200,
      ttftMs: 420,
      inputTokens: 1500,
      outputTokens: 600,
      cacheReadTokens: 2000,
      cacheCreationTokens: 300,
    });
    src.recordQuota({ ts: clock, account: 'acct-a', utilization: 0.35 });

    clock += 2 * BUCKET_MS_1H;
    src.recordRequest({
      ts: clock,
      account: 'acct-b',
      client: 'ws-2',
      provider: 'codex',
      status: 429,
      failoverCount: 1,
      ttftMs: 3200,
      inputTokens: 900,
      outputTokens: 100,
    });
    src.recordQuota({ ts: clock, account: 'acct-b', utilization: 0.85 });

    // Quota-only bucket (0 requests, 1 quota sample)
    clock += BUCKET_MS_5M;
    src.recordQuota({ ts: clock, account: 'acct-a', utilization: 0.55 });

    const exported = src.export();
    assert.equal(exported.version, 1);
    assert.equal(exported.exportedAt, clock);
    // Only non-empty buckets exported (not all 288 / 168)
    assert.equal(exported.r24h.length, 3);
    assert.equal(exported.r7d.length, 2);
    assert.ok(Array.isArray(exported.r24h[0].ttftHist));
    assert.equal(exported.r24h[0].ttftHist.length, 20);

    // Serialize through JSON like StateWriter -> state.json
    const parsed = JSON.parse(JSON.stringify(exported));
    const dst = new AnalyticsStore({ now: () => clock });
    const restoredCounts = dst.restore(parsed);
    assert.deepEqual(restoredCounts, { restored24h: 3, restored7d: 2 });

    assert.deepEqual(dst.query({ range: '24h' }), src.query({ range: '24h' }));
    assert.deepEqual(dst.query({ range: '7d' }), src.query({ range: '7d' }));

    // exportState with non-finite now falls back cleanly
    assert.equal(src.exportState(NaN).exportedAt, clock);
  });

  it('restoreState safely ignores corrupt, expired, malformed, overflow, and prototype-pollution payloads', () => {
    const clock = BASE_TS + 200 * BUCKET_MS_1H;
    const store = new AnalyticsStore({ now: () => clock });

    // Non-object / wrong version
    assert.deepEqual(store.restoreState(null), { restored24h: 0, restored7d: 0 });
    assert.deepEqual(store.restoreState('corrupt'), { restored24h: 0, restored7d: 0 });
    assert.deepEqual(store.restoreState({ version: 2, r24h: [], r7d: [] }), { restored24h: 0, restored7d: 0 });
    assert.deepEqual(store.restoreState({ version: 1, r24h: 'not-array', r7d: null }), { restored24h: 0, restored7d: 0 });

    // Hostile JSON with __proto__, expired entries, bad numbers, short/long hist, and >64 accounts
    const manyAccounts = {};
    for (let i = 0; i < 80; i += 1) {
      manyAccounts[`acct-${i}`] = {
        requests: 1,
        quotaUtilSamples: 1,
        quotaUtilSum: 0.5,
        quotaUtilMax: 0.5,
        ttftHist: [1],
      };
    }
    const hostileJson = JSON.stringify({
      version: 1,
      r24h: [
        null,
        'bad-entry',
        { ts: clock, requests: 0, quotaUtilSamples: 0 }, // empty -> skipped
        { ts: BASE_TS, requests: 5 }, // expired -> skipped
        { ts: NaN, requests: 5 }, // invalid ts -> skipped
        {
          ts: clock,
          requests: 10,
          errors: -3,
          failovers: NaN,
          inputTokens: 'not-a-num',
          outputTokens: 50.8,
          quotaUtilSamples: 2,
          quotaUtilSum: 99, // exceeds samples -> clamped to 2
          quotaUtilMax: 5.5, // clamped to 1
          ttftHist: [-5, NaN, 2, 0, 1], // short array with bad values
          byAccount: manyAccounts,
          byClient: 'not-an-object',
          byProvider: ['not-a-map'],
        },
        {
          // Second entry for same bucket tests additive quotaUtilMax merging + long histogram
          ts: clock,
          requests: 1,
          quotaUtilSamples: 1,
          quotaUtilSum: -1,
          quotaUtilMax: true, // ignored boolean
          ttftHist: Array.from({ length: 30 }, (_, idx) => (idx === 19 ? 1 : 0)),
          byAccount: { '': { requests: 1 }, bad: null, 'acct-0': { requests: 1, quotaUtilSamples: 1, quotaUtilSum: 0.9, quotaUtilMax: 0.9 } },
          byClient: { '': { requests: 1 }, bad: null, 'ws-ok': { requests: 3 } },
          byProvider: { '': { requests: 1 }, bad: null, anthropic: { requests: 2, ttftHist: [0, 1] } },
        },
      ],
      r7d: [],
    });

    const r1 = store.restoreState(JSON.parse(hostileJson), NaN);
    assert.equal(r1.restored24h, 2);
    assert.equal(r1.restored7d, 0);

    // Explicit JSON.parse prototype-pollution attack payload
    const protoPayload = JSON.parse(
      `{"version":1,"__proto__":{"polluted":true},"r24h":[{"ts":${clock},"requests":5,"byAccount":{"__proto__":{"requests":5,"polluted":true},"constructor":{"requests":2},"prototype":{"requests":3}},"byClient":{"__proto__":{"requests":5}},"byProvider":{"__proto__":{"requests":5}}}],"r7d":[]}`,
    );
    const r2 = store.restoreState(protoPayload, clock);
    assert.equal(r2.restored24h, 1);
    assert.equal(({}).polluted, undefined);

    const res = store.query({ range: '24h' });
    assert.equal(res.totals.requests, 16);
    assert.equal(res.totals.errors, 0);
    assert.equal(res.totals.outputTokens, 50);
    assert.equal(res.totals.maxQuotaUtil, 1);
    assert.equal(Object.keys(res.byAccount).length, MAX_ACCOUNTS_PER_BUCKET + 1);
    assert.ok(Object.hasOwn(res.byAccount, OVERFLOW_KEY));
    assert.equal(res.byAccount['acct-0'].maxQuotaUtil, 0.9);
    assert.equal(res.byClient['ws-ok'].requests, 3);
    assert.equal(res.byClient[OVERFLOW_KEY].requests, 5);
    assert.equal(res.byProvider.anthropic.requests, 2);
    assert.equal(res.byProvider[OVERFLOW_KEY].requests, 5);
  });
});

describe('AnalyticsStore 10k-event O(1) memory soak test', () => {
  it('handles 10,000 events across 200 accounts/clients over 48 hours with strictly bounded rings and exact totals', () => {
    const totalEvents = 10_000;
    const spanMs = 48 * BUCKET_MS_1H;
    let clock = BASE_TS;
    const store = new AnalyticsStore({ now: () => clock });

    const finalClock = BASE_TS + spanMs;
    const final24hToTs = Math.floor(finalClock / BUCKET_MS_5M) * BUCKET_MS_5M;
    const final24hFromTs = final24hToTs - (BUCKETS_24H - 1) * BUCKET_MS_5M;

    let expectedTotalInput = 0;
    let expectedTotalOutput = 0;
    let expected24hRequests = 0;
    let expected24hInput = 0;

    for (let i = 0; i < totalEvents; i += 1) {
      clock = BASE_TS + Math.floor((i * spanMs) / (totalEvents - 1));
      const inTokens = 100 + (i % 50);
      const outTokens = 25 + (i % 20);
      expectedTotalInput += inTokens;
      expectedTotalOutput += outTokens;

      const aligned5m = Math.floor(clock / BUCKET_MS_5M) * BUCKET_MS_5M;
      if (aligned5m >= final24hFromTs && aligned5m <= final24hToTs) {
        expected24hRequests += 1;
        expected24hInput += inTokens;
      }

      store.recordRequest({
        ts: clock,
        account: `acct-${i % 200}`,
        client: `client-${i % 200}`,
        provider: i % 3 === 0 ? 'anthropic' : (i % 3 === 1 ? 'codex' : 'agy'),
        status: i % 25 === 0 ? 500 : 200,
        failoverCount: i % 40 === 0 ? 1 : 0,
        ttftMs: 30 + ((i * 73) % 15_000),
        inputTokens: inTokens,
        outputTokens: outTokens,
      });
    }

    assert.equal(store._r24h.length, BUCKETS_24H);
    assert.equal(store._r7d.length, BUCKETS_7D);

    for (const b of store._r24h) {
      assert.ok(Object.keys(b.byAccount).length <= MAX_ACCOUNTS_PER_BUCKET + 1);
      assert.ok(Object.keys(b.byClient).length <= MAX_CLIENTS_PER_BUCKET + 1);
      assert.ok(Object.keys(b.byProvider).length <= MAX_PROVIDERS_PER_BUCKET + 1);
    }
    for (const b of store._r7d) {
      assert.ok(Object.keys(b.byAccount).length <= MAX_ACCOUNTS_PER_BUCKET + 1);
      assert.ok(Object.keys(b.byClient).length <= MAX_CLIENTS_PER_BUCKET + 1);
      assert.ok(Object.keys(b.byProvider).length <= MAX_PROVIDERS_PER_BUCKET + 1);
    }

    const q7 = store.query({ range: '7d', now: finalClock });
    assert.equal(q7.totals.requests, totalEvents);
    assert.equal(q7.totals.inputTokens, expectedTotalInput);
    assert.equal(q7.totals.outputTokens, expectedTotalOutput);
    assert.ok(q7.totals.ttftP50Ms <= q7.totals.ttftP95Ms);
    assert.ok(q7.totals.ttftP95Ms <= q7.totals.ttftP99Ms);

    const q24 = store.query({ range: '24h', now: finalClock });
    assert.equal(q24.totals.requests, expected24hRequests);
    assert.equal(q24.totals.inputTokens, expected24hInput);
    assert.ok(q24.totals.ttftP50Ms <= q24.totals.ttftP95Ms);
    assert.ok(q24.totals.ttftP95Ms <= q24.totals.ttftP99Ms);
  });
});
