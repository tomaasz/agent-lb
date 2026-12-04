import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AccountManager,
  MAX_SESSIONS_PER_ACCOUNT,
  MAX_RECENT_USAGE_PER_ACCOUNT,
  MAX_MODELS_PER_ACCOUNT,
  MAX_CLIENTS_PER_ACCOUNT,
  MAX_ROUTE_CURSORS,
  MAX_ROLLOVER_LOG_KEYS,
  OVERFLOW_KEY,
} from '../src/account-manager.js';
import { SessionTracker, MAX_SESSIONS } from '../src/session-tracker.js';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const BENCH_SCRIPT = resolve(__dirname, '..', 'scripts', 'bench.mjs');

function makeAcct(name, extra = {}) {
  return {
    name,
    type: 'oauth',
    provider: 'anthropic',
    credential: `tok-${name}`,
    ...extra,
  };
}

describe('PERF-01: Benchmark harness CLI smoke (deterministic)', () => {
  it('runs scripts/bench.mjs --quick --json cleanly and emits valid structured metrics', async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [BENCH_SCRIPT, '--quick', '--json'],
      {
        timeout: 60_000,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env },
      },
    );

    const parsed = JSON.parse(stdout);
    assert.equal(typeof parsed.nodeVersion, 'string');
    assert.ok(parsed.nodeVersion.startsWith('v'));
    assert.equal(typeof parsed.timestamp, 'string');
    assert.equal(parsed.mode, 'quick');

    const { metrics } = parsed;
    assert.ok(metrics && typeof metrics === 'object');

    // proxyTtft
    assert.ok(Number.isFinite(metrics.proxyTtft?.anthropic?.p50Ms));
    assert.ok(Number.isFinite(metrics.proxyTtft?.anthropic?.opsPerSec));
    assert.ok(Number.isFinite(metrics.proxyTtft?.openai?.p50Ms));
    assert.ok(Number.isFinite(metrics.proxyTtft?.openai?.opsPerSec));

    // bodyRewrite1MB
    assert.ok(metrics.bodyRewrite1MB?.payloadBytes > 900_000);
    assert.ok(Number.isFinite(metrics.bodyRewrite1MB?.p50Ms));
    assert.ok(Number.isFinite(metrics.bodyRewrite1MB?.opsPerSec));

    // statusSerialization
    assert.ok(Number.isFinite(metrics.statusSerialization?.coldMiss?.latencyMs));
    assert.ok(Number.isFinite(metrics.statusSerialization?.coldMiss?.bytes));
    assert.ok(Number.isFinite(metrics.statusSerialization?.cachedHit?.p50Ms));
    assert.ok(Number.isFinite(metrics.statusSerialization?.compact?.avgBytes));

    // soak10k
    assert.equal(metrics.soak10k?.requests, 2000);
    assert.ok(Number.isFinite(metrics.soak10k?.heapUsedStartMB));
    assert.ok(Number.isFinite(metrics.soak10k?.heapUsedEndMB));
    assert.ok(Number.isFinite(metrics.soak10k?.rssMB));
    assert.ok(metrics.soak10k?.mapSizes?.byModel <= MAX_MODELS_PER_ACCOUNT + 1);
    assert.ok(metrics.soak10k?.mapSizes?.byClient <= MAX_CLIENTS_PER_ACCOUNT + 1);
    assert.ok(metrics.soak10k?.mapSizes?.bySession <= MAX_SESSIONS_PER_ACCOUNT);
    assert.ok(metrics.soak10k?.mapSizes?.recent <= MAX_RECENT_USAGE_PER_ACCOUNT);
    assert.ok(metrics.soak10k?.mapSizes?.routeCursors <= MAX_ROUTE_CURSORS);
    assert.ok(metrics.soak10k?.mapSizes?._rolloverHeldLogAt <= MAX_ROLLOVER_LOG_KEYS);
    assert.ok(metrics.soak10k?.mapSizes?.sessions <= MAX_SESSIONS);
  });
});

describe('PERF-05: 10k-request bounded memory soak & exact token conservation', () => {
  it('enforces hard caps across byModel, byClient, bySession, recent, routeCursors, _rolloverHeldLogAt, and sessions', () => {
    const mgr = new AccountManager([makeAcct('soak-acct')]);
    const baseNow = 1_700_000_000_000;
    const totalCycles = 10_000;
    const inputPerReq = 100;
    const outputPerReq = 40;
    const cacheReadPerReq = 250;
    const cacheCreatePerReq = 10;
    const tokensPerReq = inputPerReq + outputPerReq + cacheReadPerReq + cacheCreatePerReq;

    for (let i = 0; i < totalCycles; i += 1) {
      const now = baseNow + i;
      // Rotate across 500 distinct models, 350 clients, 700 route cursors, 400 rollover keys.
      // Also inject prototype-pollution probe keys to verify T-06-03 hardening.
      const model = i === 10 ? '__proto__' : i === 11 ? 'constructor' : `model-${i % 500}`;
      const client = i === 12 ? '__proto__' : i === 13 ? 'prototype' : `client-${i % 350}`;
      const routeKey = `route-${i % 700}`;
      const rolloverKey = `${i % 400}:5h:ranks-best`;

      // Mix numeric-string session IDs ('1'..'500') early and string IDs later
      // so JS integer-key ordering cannot distort O(1) _sessionOrder LRU eviction.
      const sessionId = i < 500 ? String(i + 1) : `sess-${i}`;

      mgr.sessionTracker.beginRequest(sessionId, now);
      mgr.sessionTracker.touch(sessionId, 0, 'unified7d', now);
      mgr.updateUsage(0, inputPerReq, outputPerReq);
      mgr.recordTokenUsage(
        0,
        sessionId,
        model,
        {
          input_tokens: inputPerReq,
          output_tokens: outputPerReq,
          cache_read_input_tokens: cacheReadPerReq,
          cache_creation_input_tokens: cacheCreatePerReq,
        },
        { client },
      );
      mgr.sessionTracker.endRequest(sessionId, now + 1);

      // Push an additional 2,000 distinct sessions so total unique sessions = 12,000 (> MAX_SESSIONS).
      if (i % 5 === 0) {
        const extraSid = `extra-sess-${i}`;
        mgr.sessionTracker.beginRequest(extraSid, now);
        mgr.sessionTracker.touch(extraSid, 0, 'unified7d', now);
        mgr.sessionTracker.endRequest(extraSid, now + 1);
      }

      mgr._setRouteCursor(routeKey, 0);
      mgr._recordRolloverLog(rolloverKey, now + 60_000, now);
    }

    const account = mgr.accounts[0];
    const expectedTotalTokens = totalCycles * tokensPerReq;
    const accountTotalTokens =
      account.usage.totalInputTokens +
      account.usage.totalOutputTokens +
      account.usage.totalCacheReadTokens +
      account.usage.totalCacheCreationTokens;
    assert.equal(accountTotalTokens, expectedTotalTokens);

    // 1. byModel cap + overflow folding + exact token conservation
    const modelKeys = Object.keys(account.usage.byModel);
    assert.ok(modelKeys.length <= MAX_MODELS_PER_ACCOUNT + 1);
    assert.ok(Object.hasOwn(account.usage.byModel, OVERFLOW_KEY));
    assert.ok(account.usage.byModel[OVERFLOW_KEY].requests > 0);
    const sumModelTokens = Object.values(account.usage.byModel).reduce((s, v) => s + v.totalTokens, 0);
    assert.equal(sumModelTokens, expectedTotalTokens);

    // 2. byClient cap + overflow folding + exact token conservation
    const clientKeys = Object.keys(account.usage.byClient);
    assert.ok(clientKeys.length <= MAX_CLIENTS_PER_ACCOUNT + 1);
    assert.ok(Object.hasOwn(account.usage.byClient, OVERFLOW_KEY));
    assert.ok(account.usage.byClient[OVERFLOW_KEY].requests > 0);
    const sumClientTokens = Object.values(account.usage.byClient).reduce((s, v) => s + v.totalTokens, 0);
    assert.equal(sumClientTokens, expectedTotalTokens);

    // Verify Object.prototype was not polluted by '__proto__'/'constructor'/'prototype' probes
    assert.equal(({}).requests, undefined);

    // 3. bySession cap (100) + true recency retention (numeric IDs evicted, newest retained)
    const sessionKeys = Object.keys(account.usage.bySession);
    assert.equal(sessionKeys.length, MAX_SESSIONS_PER_ACCOUNT);
    assert.equal(Object.hasOwn(account.usage.bySession, '1'), false);
    assert.equal(Object.hasOwn(account.usage.bySession, '500'), false);
    assert.equal(Object.hasOwn(account.usage.bySession, `sess-${totalCycles - 1}`), true);
    assert.equal(Object.hasOwn(account.usage.bySession, `sess-${totalCycles - MAX_SESSIONS_PER_ACCOUNT}`), true);
    assert.equal(Object.hasOwn(account.usage.bySession, `sess-${totalCycles - MAX_SESSIONS_PER_ACCOUNT - 1}`), false);

    // 4. usage.recent fixed ring buffer with Array compatibility
    assert.equal(Array.isArray(account.usage.recent), true);
    assert.equal(account.usage.recent.length, MAX_RECENT_USAGE_PER_ACCOUNT);
    assert.equal(account.usage.recent[0].sessionId, `sess-${totalCycles - 1}`);
    assert.equal(account.usage.recent[MAX_RECENT_USAGE_PER_ACCOUNT - 1].sessionId, `sess-${totalCycles - MAX_RECENT_USAGE_PER_ACCOUNT}`);

    // 5. routeCursors, _rolloverHeldLogAt, and SessionTracker.sessions caps
    assert.ok(mgr.routeCursors.size <= MAX_ROUTE_CURSORS);
    assert.equal(mgr.routeCursors.size, MAX_ROUTE_CURSORS);
    assert.ok(mgr._rolloverHeldLogAt.size <= MAX_ROLLOVER_LOG_KEYS);
    assert.equal(mgr._rolloverHeldLogAt.size, MAX_ROLLOVER_LOG_KEYS);
    assert.ok(mgr.sessionTracker.sessions.size <= MAX_SESSIONS);
    assert.equal(mgr.sessionTracker.sessions.size, MAX_SESSIONS);
  });

  it('evicts numeric-string session IDs strictly by LRU recency order via _sessionOrder', () => {
    const mgr = new AccountManager([makeAcct('num-sess')]);
    // Insert 100 sessions: numeric '0'..'49' first, then 'alpha-0'..'alpha-49'.
    for (let i = 0; i < 50; i += 1) {
      mgr.recordTokenUsage(0, String(i), 'claude-sonnet-4-6', { input_tokens: 1, output_tokens: 1 });
    }
    for (let i = 0; i < 50; i += 1) {
      mgr.recordTokenUsage(0, `alpha-${i}`, 'claude-sonnet-4-6', { input_tokens: 1, output_tokens: 1 });
    }
    // Refresh numeric '0' so it becomes the MOST recent, then push 1 new session.
    mgr.recordTokenUsage(0, '0', 'claude-sonnet-4-6', { input_tokens: 1, output_tokens: 1 });
    mgr.recordTokenUsage(0, 'newest-session', 'claude-sonnet-4-6', { input_tokens: 1, output_tokens: 1 });

    const bySession = mgr.accounts[0].usage.bySession;
    assert.equal(Object.keys(bySession).length, MAX_SESSIONS_PER_ACCOUNT);
    assert.equal(Object.hasOwn(bySession, '0'), true, 'refreshed numeric session "0" must survive');
    assert.equal(Object.hasOwn(bySession, '1'), false, 'oldest untouched numeric session "1" must be evicted');
    assert.equal(Object.hasOwn(bySession, 'newest-session'), true);
  });
});

describe('PERF-05: SessionTracker._makeRoom O(1) LRU eviction & in-flight immunity', () => {
  it('evicts oldest idle untouched sessions while preserving in-flight and recently touched sessions', () => {
    let clock = 1_700_000_000_000;
    const tracker = new SessionTracker({ now: () => clock });

    // Oldest session is in-flight -> must NEVER be evicted
    tracker.beginRequest('s-in-flight', clock);
    clock += 1;

    // Second oldest session will be refreshed later via touch() -> must survive
    tracker.touch('s-touched', 0, 'unified7d', clock);
    clock += 1;

    // Fill the remaining slots up to MAX_SESSIONS (10,000)
    const idleCount = MAX_SESSIONS - 2;
    for (let i = 0; i < idleCount; i += 1) {
      tracker.touch(`idle-${i}`, 0, 'unified7d', clock);
      clock += 1;
    }
    assert.equal(tracker.sessions.size, MAX_SESSIONS);

    // Refresh 's-touched' so it moves to the most-recent tail
    tracker.touch('s-touched', 0, 'unified7d', clock);
    clock += 1;

    // Insert 500 additional sessions past MAX_SESSIONS
    for (let i = 0; i < 500; i += 1) {
      tracker.touch(`overflow-${i}`, 0, 'unified7d', clock);
      clock += 1;
    }

    assert.equal(tracker.sessions.size, MAX_SESSIONS);
    assert.equal(tracker.sessions.has('s-in-flight'), true, 'in-flight session must never be evicted');
    assert.equal(tracker.sessions.has('s-touched'), true, 'recently touched session must survive LRU eviction');
    // The 500 oldest untouched idle sessions (idle-0..idle-499) should be evicted first
    assert.equal(tracker.sessions.has('idle-0'), false);
    assert.equal(tracker.sessions.has('idle-499'), false);
    assert.equal(tracker.sessions.has('idle-500'), true);
    assert.equal(tracker.sessions.has('overflow-499'), true);
  });
});

describe('AccountManager compact getStatus, resetUsage, restoreQuotaState, and onStateChange', () => {
  it('getStatus({ compact: true }) omits heavy usage.bySession, usage.recent, and sessions.items while keeping aggregates', () => {
    const mgr = new AccountManager([makeAcct('compact-acct')]);
    mgr.sessionTracker.touch('sess-c1', 0, 'unified7d');
    mgr.updateUsage(0, 120, 30);
    mgr.recordTokenUsage(
      0,
      'sess-c1',
      'claude-sonnet-4-6',
      { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 500, cache_creation_input_tokens: 50 },
      { client: 'cli-a' },
    );

    const full = mgr.getStatus({ sessionDetail: true, compact: false });
    assert.ok(Array.isArray(full.sessions.items));
    assert.ok(Object.hasOwn(full.accounts[0].usage, 'bySession'));
    assert.ok(Array.isArray(full.accounts[0].usage.recent));
    assert.equal(full.accounts[0].usage.recent.length, 1);

    const compact = mgr.getStatus({ sessionDetail: true, compact: true });
    assert.equal(compact.sessions.items, undefined);
    assert.equal(compact.sessions.known, full.sessions.known);
    assert.equal(compact.sessions.active, full.sessions.active);
    assert.equal(Object.hasOwn(compact.accounts[0].usage, 'bySession'), false);
    assert.equal(Object.hasOwn(compact.accounts[0].usage, 'recent'), false);
    assert.equal(compact.accounts[0].usage.totalInputTokens, 120);
    assert.equal(compact.accounts[0].usage.totalOutputTokens, 30);
    assert.equal(compact.accounts[0].usage.totalCacheReadTokens, 500);
    assert.equal(compact.accounts[0].usage.totalCacheCreationTokens, 50);
    assert.equal(compact.accounts[0].usage.byModel['claude-sonnet-4-6'].totalTokens, 700);
    assert.equal(compact.accounts[0].usage.byClient['cli-a'].totalTokens, 700);
  });

  it('resetUsage() clears ring and _sessionOrder while preserving enumerable usage.recent getter', () => {
    const mgr = new AccountManager([makeAcct('reset-acct')]);
    mgr.recordTokenUsage(0, 'sess-before', 'claude-sonnet-4-6', { input_tokens: 50, output_tokens: 25 });
    assert.equal(mgr.accounts[0].usage.recent.length, 1);
    assert.equal(mgr.accounts[0].usage.recent[0].sessionId, 'sess-before');

    assert.equal(mgr.resetUsage('reset-acct'), true);
    assert.equal(Array.isArray(mgr.accounts[0].usage.recent), true);
    assert.equal(mgr.accounts[0].usage.recent.length, 0);
    assert.equal(mgr.accounts[0]._sessionOrder.size, 0);

    // Subsequent pushes must update usage.recent[0] and serialize cleanly via JSON.stringify
    mgr.recordTokenUsage(0, 'sess-after', 'claude-opus-4-6', { input_tokens: 90, output_tokens: 10 });
    assert.equal(mgr.accounts[0].usage.recent.length, 1);
    assert.equal(mgr.accounts[0].usage.recent[0].sessionId, 'sess-after');
    const serialized = JSON.parse(JSON.stringify(mgr.accounts[0].usage));
    assert.equal(Array.isArray(serialized.recent), true);
    assert.equal(serialized.recent.length, 1);
    assert.equal(serialized.recent[0].sessionId, 'sess-after');
  });

  it('exportQuotaState() -> restoreQuotaState() preserves recent, rebuilds _sessionOrder by lastUsed, and folds oversized byModel/byClient', () => {
    const mgr1 = new AccountManager([makeAcct('restore-acct')]);
    mgr1.recordTokenUsage(0, 's-keep-1', 'claude-sonnet-4-6', { input_tokens: 10, output_tokens: 5 });
    const exported = mgr1.exportQuotaState();

    // Synthesize oversized byModel (300 keys), oversized byClient (300 keys), and 100 sessions
    // with explicit non-insertion lastUsed timestamps (oldest is 's-oldest').
    const bigModels = {};
    const bigClients = {};
    let expectedModelTokens = 0;
    let expectedClientTokens = 0;
    for (let i = 0; i < 300; i += 1) {
      const ts = new Date(1_700_000_000_000 + i * 1000).toISOString();
      bigModels[`m-${i}`] = {
        requests: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 15, lastUsed: ts,
      };
      expectedModelTokens += 15;
      bigClients[`c-${i}`] = {
        requests: 1, inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 30, lastUsed: ts,
      };
      expectedClientTokens += 30;
    }

    const restoredSessions = {};
    // Insert 's-newest' first and 's-oldest' in the middle to prove sorting by lastUsed
    restoredSessions['s-newest'] = {
      client: 'c', model: 'm', requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 2,
      lastUsed: '2026-06-01T12:00:00.000Z',
    };
    for (let i = 0; i < MAX_SESSIONS_PER_ACCOUNT - 2; i += 1) {
      restoredSessions[`s-mid-${i}`] = {
        client: 'c', model: 'm', requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 2,
        lastUsed: new Date(Date.parse('2026-05-01T00:00:00.000Z') + i * 1000).toISOString(),
      };
    }
    restoredSessions['s-oldest'] = {
      client: 'c', model: 'm', requests: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 2,
      lastUsed: '2026-01-01T00:00:00.000Z',
    };

    exported[0].usage.byModel = bigModels;
    exported[0].usage.byClient = bigClients;
    exported[0].usage.bySession = restoredSessions;

    const mgr2 = new AccountManager([makeAcct('restore-acct')]);
    mgr2.restoreQuotaState(exported);

    const acc = mgr2.accounts[0];
    // Recent preserved
    assert.equal(acc.usage.recent.length, 1);
    assert.equal(acc.usage.recent[0].sessionId, 's-keep-1');

    // Oversized byModel & byClient folded into '(other)' with exact token conservation
    assert.equal(Object.keys(acc.usage.byModel).length, MAX_MODELS_PER_ACCOUNT + 1);
    assert.ok(Object.hasOwn(acc.usage.byModel, OVERFLOW_KEY));
    assert.equal(
      Object.values(acc.usage.byModel).reduce((s, v) => s + v.totalTokens, 0),
      expectedModelTokens,
    );

    assert.equal(Object.keys(acc.usage.byClient).length, MAX_CLIENTS_PER_ACCOUNT + 1);
    assert.ok(Object.hasOwn(acc.usage.byClient, OVERFLOW_KEY));
    assert.equal(
      Object.values(acc.usage.byClient).reduce((s, v) => s + v.totalTokens, 0),
      expectedClientTokens,
    );

    // Adding 1 new session must evict 's-oldest' (the oldest lastUsed timestamp) first!
    mgr2.recordTokenUsage(0, 's-trigger-evict', 'm-299', { input_tokens: 1, output_tokens: 1 });
    assert.equal(Object.keys(acc.usage.bySession).length, MAX_SESSIONS_PER_ACCOUNT);
    assert.equal(Object.hasOwn(acc.usage.bySession, 's-oldest'), false);
    assert.equal(Object.hasOwn(acc.usage.bySession, 's-newest'), true);
    assert.equal(Object.hasOwn(acc.usage.bySession, 's-trigger-evict'), true);
  });

  it('onStateChange fires synchronously across all mutations, isolates throwing listeners, and honors unsubscribe', () => {
    const mgr = new AccountManager([
      makeAcct('acct-a'),
      makeAcct('acct-b', { provider: 'codex' }),
    ]);

    let calls = 0;
    const unsubThrowing = mgr.onStateChange(() => {
      throw new Error('listener boom');
    });
    const unsub = mgr.onStateChange(() => {
      calls += 1;
    });

    const expectBump = (label, fn) => {
      const before = calls;
      fn();
      assert.ok(calls > before, `expected onStateChange to fire synchronously on ${label}`);
    };

    expectBump('recordTokenUsage', () => {
      mgr.recordTokenUsage(0, 's1', 'claude-sonnet-4-6', { input_tokens: 10, output_tokens: 5 });
    });
    expectBump('updateQuota', () => {
      mgr.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.25' });
    });
    expectBump('markRateLimited', () => {
      mgr.markRateLimited(0, 60);
    });
    expectBump('clearRateLimited', () => {
      mgr.clearRateLimited(0);
    });
    expectBump('setDisabled', () => {
      mgr.setDisabled(0, true);
      mgr.setDisabled(0, false);
    });
    expectBump('resetUsage', () => {
      mgr.resetUsage('acct-a');
    });
    expectBump('addAccount', () => {
      mgr.addAccount(makeAcct('acct-c'));
    });
    expectBump('removeAccount', () => {
      mgr.removeAccount(2);
    });
    expectBump('applyCodexUsageData', () => {
      mgr.applyCodexUsageData(1, { fiveHour: { utilization: 0.4, resetAt: Date.now() + 3600_000 } });
    });
    expectBump('setRoutes', () => {
      mgr.setRoutes([{ name: 'r1', match: 'claude-*', accounts: ['acct-a'] }]);
    });
    expectBump('setCurrentAccount', () => {
      mgr.setCurrentAccount(1);
    });
    expectBump('selectActiveAccount', () => {
      mgr.selectActiveAccount();
    });

    const countAfterMutations = calls;
    unsub();
    unsub(); // idempotent
    unsubThrowing();

    mgr.recordTokenUsage(0, 's2', 'claude-sonnet-4-6', { input_tokens: 5, output_tokens: 5 });
    mgr.setDisabled(0, true);
    assert.equal(calls, countAfterMutations, 'unsubscribed listener must no longer fire');
  });
});
