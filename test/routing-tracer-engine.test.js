import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AccountManager } from '../src/account-manager.js';
import { stableAccountKey } from '../src/account-id.js';
import { traceRoute } from '../src/routing-tracer.js';
import { SlidingWindowRpmLimiter } from '../src/routing-policy.js';
import { FairShareController } from '../src/fair-share.js';
import { ClientUsageTracker } from '../src/client-usage.js';
import { validateConfigCandidate, AGENTLB_INVALID_CONFIG } from '../src/config.js';
import { handleClientKeys } from '../src/client-key-admin.js';
import { relayPolicyAllowed } from '../src/access-control.js';

function makeAcct(overrides = {}) {
  return {
    id: overrides.id ?? undefined,
    name: overrides.name || 'acct',
    type: overrides.type || 'oauth',
    provider: overrides.provider || 'anthropic',
    priority: overrides.priority ?? 0,
    credential: overrides.credential || 'sk-ant-secret-token-value-123456',
    refreshToken: overrides.refreshToken || 'rt-secret-refresh-token-654321',
    expiresAt: overrides.expiresAt ?? (Date.now() + 3600_000),
    ...overrides,
  };
}

function snapshotState({ mgr, rpmLimiter, clientUsage }) {
  const cbEntries = [...mgr.circuitBreaker._entries.entries()].map(([k, v]) => [k, {
    ...v,
    winTs: [...v.winTs],
    winFailed: [...v.winFailed],
  }]);
  const latEntries = [...mgr.latencyTracker._entries.entries()].map(([k, v]) => [k, {
    ...v,
    samples: [...v.samples],
    errorRing: [...v.errorRing],
  }]);
  const sessions = [...mgr.sessionTracker.sessions.entries()].map(([id, s]) => [id, {
    firstSeen: s.firstSeen,
    lastSeen: s.lastSeen,
    count: s.count,
    inFlight: s.inFlight,
    starved: s.starved,
    client: s.client,
    pins: [...s.pins.entries()],
    refs: [...s.refs.entries()].map(([bk, r]) => [bk, {
      idx: r.idx,
      gen: r.gen,
      windows: [...r.windows.entries()],
      unescaped: r.unescaped,
    }]),
    tokens: [...s.tokens.entries()],
  }]);
  return {
    currentIndex: mgr.currentIndex,
    routeCursors: [...mgr.routeCursors.entries()],
    providerCursors: [...mgr.providerCursors.entries()],
    routePins: [...mgr.routePins.entries()],
    nextProbeAt: mgr._nextProbeAt,
    obsGen: mgr._obsGen,
    currentObs: mgr._currentObs ? {
      idx: mgr._currentObs.idx,
      gen: mgr._currentObs.gen,
      windows: [...mgr._currentObs.windows.entries()],
      unescaped: mgr._currentObs.unescaped,
    } : null,
    accounts: mgr.accounts.map(a => ({
      index: a.index,
      id: a.id,
      status: a.status,
      disabled: a.disabled,
      rateLimitedUntil: a.rateLimitedUntil,
      exhaustedUntil: a.exhaustedUntil,
      entitlementDeniedUntil: a.entitlementDeniedUntil,
      identityVerificationUntil: a.identityVerificationUntil,
      circuitBreakerUntil: a.circuitBreakerUntil,
      consecutiveErrors: a.consecutiveErrors,
      sessionResetPending: a.sessionResetPending,
      lastError: a.lastError,
      quota: structuredClone(a.quota),
    })),
    sessions,
    cbEntries,
    latEntries,
    drainManual: [...mgr.accountDrain._manual.entries()],
    autoDrainMargin: mgr.accountDrain.autoDrainMargin,
    rpmBuckets: rpmLimiter ? [...rpmLimiter._buckets.entries()] : null,
    clientUsageExport: clientUsage ? clientUsage.export() : null,
    clientUsageKeys: clientUsage ? [...clientUsage.clients.keys()] : null,
  };
}

function mockControlCall(method, urlPath, bodyObj) {
  const payload = bodyObj === undefined
    ? ''
    : (typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj));
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  req.method = method;
  req.url = urlPath;
  req.headers = { 'content-type': 'application/json' };
  const result = { status: null, headers: {}, body: '' };
  const res = {
    writeHead(status, headers = {}) {
      result.status = status;
      result.headers = headers;
    },
    end(chunk = '') {
      result.body += String(chunk);
    },
  };
  return { req, res, result };
}

describe('traceRoute() 100-iteration strict zero-mutation immutability & zero secret leakage', () => {
  it('performs zero mutations across 100 varied invocations and leaks zero secrets', () => {
    const T0 = 1_750_000_000_000;
    const mgr = new AccountManager(
      [
        makeAcct({ id: 'acc-1', name: 'alpha', credential: 'sk-secret-alpha-111111111' }),
        makeAcct({ id: 'acc-2', name: 'beta', credential: 'sk-secret-beta-222222222' }),
        makeAcct({ id: 'acc-3', name: 'codex-1', provider: 'codex', credential: 'sk-secret-codex-333333333' }),
      ],
      0.98,
      {
        distributeSessions: 'adaptive',
        expiryRouting: { enabled: true, tolerance: 1.5, preempt: true },
        crossProviderFallback: true,
        circuitBreaker: { now: () => T0, random: () => 0.5, failureThreshold: 2, baseOpenMs: 10_000 },
        latencyRouting: { now: () => T0, minSamples: 3 },
      },
    );

    // Seed expired quotas, stale family readings, expired cooldowns, and active/expired sessions
    const [a0, a1] = mgr.accounts;
    Object.assign(a0.quota, {
      unified5h: 0.99,
      unified5hReset: T0 - 1000, // already expired!
      unified7d: 0.40,
      unified7dReset: T0 + 2 * 86400_000,
      unified7dFable: 0.99,
      unified7dFableReset: T0 + 3 * 86400_000,
      unified7dFableSeenAt: T0 - 40 * 60_000, // stale!
      unifiedStatus: 'rejected',
      unifiedStatusSeenAt: T0 - 40 * 60_000, // stale!
      scopedWeekly: { opus: { utilization: 0.99, resetAt: T0 - 500 } }, // expired!
      tokensLimit: 1000,
      tokensRemaining: 0,
      resetsAt: new Date(T0 - 1000).toISOString(), // expired!
    });
    a0.status = 'throttled';
    a0.rateLimitedUntil = T0 - 1000; // expired!
    a0.entitlementDeniedUntil = T0 - 1000; // expired!
    a0.identityVerificationUntil = T0 - 1000; // expired!
    a0.sessionResetPending = false;

    Object.assign(a1.quota, {
      unified5h: 0.20,
      unified5hReset: T0 + 3 * 3600_000,
      unified7d: 0.55,
      unified7dReset: T0 + 4 * 86400_000,
    });
    a1.status = 'exhausted';
    a1.exhaustedUntil = T0 - 2000; // expired!

    // Half-open eligible breaker on a0 (must NOT acquire probe or mutate state!)
    mgr.circuitBreaker.recordFailure(stableAccountKey(a0), 'opus', { status: 500 }, T0 - 20_000);
    mgr.circuitBreaker.recordFailure(stableAccountKey(a0), 'opus', { status: 500 }, T0 - 19_000);
    // Latency samples
    for (const ms of [300, 320, 350]) mgr.latencyTracker.observeLatency(stableAccountKey(a0), 'opus', ms, T0 - 1000);
    for (const ms of [900, 950, 1000]) mgr.latencyTracker.observeLatency(stableAccountKey(a1), 'opus', ms, T0 - 1000);

    // Active session + expired session in SessionTracker
    mgr.sessionTracker.touch('sess-active', 1, 'unified7d', T0 - 10_000);
    mgr.sessionTracker.touch('sess-expired', 0, 'unified7d', T0 - 3 * 3600_000);

    // RPM limiter near limit
    const rpmLimiter = new SlidingWindowRpmLimiter({ now: () => T0 });
    rpmLimiter.checkAndRecord('team-key', 5, T0 - 1000);
    rpmLimiter.checkAndRecord('team-key', 5, T0 - 500);

    // FairShare controller
    const fairShare = new FairShareController({ poolCapacity: 10 });
    fairShare.acquire('team-key');

    // ClientUsageTracker with stale UTC rollover bucket AND an unseen client key
    const clientUsage = new ClientUsageTracker({ now: () => T0 - 48 * 3600_000 });
    clientUsage.record('team-key', { requests: 1, inputTokens: 800, outputTokens: 200 });
    clientUsage._now = () => T0; // now is 2 days later -> stale dailyResetDay!

    const clientEntry = {
      name: 'team-key',
      key: 'tc-super-secret-client-key-999999',
      maxRpm: 5,
      maxConcurrentStreams: 3,
      maxDailyTokens: 500, // stale 1000 tokens from 2 days ago -> effective 0 today!
      routingPolicy: {
        preferredAccounts: ['alpha'],
        fallbackPools: [{ provider: 'codex', name: 'codex-backup' }],
      },
    };
    const unseenEntry = {
      name: 'brand-new-unseen-client',
      key: 'tc-unseen-secret-key-888888',
      maxDailyTokens: 100,
    };

    const before = snapshotState({ mgr, rpmLimiter, clientUsage });

    const scenarios = [
      { model: 'claude-opus-4-6', sessionId: 'sess-active', clientEntry },
      { model: 'claude-opus-4-6', sessionId: 'sess-expired', clientEntry },
      { model: 'claude-fable-5', sessionId: 'sess-new', clientEntry: unseenEntry },
      { model: 'gemini-2.5-pro', sessionId: 'sess-agy', clientEntry },
      { model: 'claude-sonnet-4-6', sessionId: null, clientEntry, config: { blockedModels: ['claude-blocked-*'] } },
    ];

    for (let i = 0; i < 100; i++) {
      const sc = scenarios[i % scenarios.length];
      const trace = traceRoute(mgr, {
        ...sc,
        clientName: sc.clientEntry.name,
        rpmLimiter,
        fairShare,
        clientUsage,
        now: T0,
      });
      assert.equal(trace.ok, true);
      assert.equal(trace.dryRun, true);
      const serialized = JSON.stringify(trace);
      assert.ok(!serialized.includes('sk-secret-alpha-111111111'));
      assert.ok(!serialized.includes('sk-secret-beta-222222222'));
      assert.ok(!serialized.includes('sk-secret-codex-333333333'));
      assert.ok(!serialized.includes('rt-secret-refresh-token-654321'));
      assert.ok(!serialized.includes('tc-super-secret-client-key-999999'));
      assert.ok(!serialized.includes('tc-unseen-secret-key-888888'));
    }

    const after = snapshotState({ mgr, rpmLimiter, clientUsage });
    assert.deepStrictEqual(after, before);
    // Double check unseen client was NEVER inserted into ClientUsageTracker!
    assert.equal(clientUsage.getClient('brand-new-unseen-client'), null);
    // Double check expired session was NEVER deleted from SessionTracker!
    assert.ok(mgr.sessionTracker.sessions.has('sess-expired'));
  });
});

describe('AccountManager smart routing composition & live/trace parity', () => {
  it('preserves pinned session on soft-draining account while diverting new sessions and engaging anti-starvation fallback', () => {
    const T0 = 1_750_100_000_000;
    const mgr = new AccountManager(
      [
        makeAcct({ id: 'a0', name: 'draining-acct' }),
        makeAcct({ id: 'a1', name: 'healthy-acct' }),
      ],
      0.98,
      { distributeSessions: 'adaptive', autoDrainMargin: 0.08 },
    );

    // Pre-quota soft drain on a0 (0.93 >= 0.90 softThreshold, < 0.98 switchThreshold)
    mgr.accounts[0].quota.unified7d = 0.93;
    mgr.accounts[1].quota.unified7d = 0.20;
    mgr.recordSession('pinned-sess', 0, 'claude-opus-4-6');

    // Existing pinned session stays on draining-acct (warm prompt cache!)
    const pinnedLive = mgr.getActiveAccount(null, 'claude-opus-4-6', null, 'pinned-sess');
    assert.equal(pinnedLive.name, 'draining-acct');
    const pinnedTrace = traceRoute(mgr, { model: 'claude-opus-4-6', sessionId: 'pinned-sess', now: Date.now() });
    assert.equal(pinnedTrace.selected.name, 'draining-acct');
    assert.equal(pinnedTrace.reason, 'session-pin');

    // New session diverts away from draining-acct to healthy-acct
    const newLive = mgr.getActiveAccount(null, 'claude-opus-4-6', null, 'brand-new-sess');
    assert.equal(newLive.name, 'healthy-acct');
    const newTrace = traceRoute(mgr, { model: 'claude-opus-4-6', sessionId: 'brand-new-sess', now: Date.now() });
    assert.equal(newTrace.selected.name, 'healthy-acct');
    assert.equal(newTrace.antiStarvationFallback, false);

    // When ALL eligible accounts drain, anti-starvation fallback picks highest-headroom draining account!
    mgr.accounts[0].quota.unified7d = 0.96; // headroom 0.02
    mgr.accounts[1].quota.unified7d = 0.91; // headroom 0.07 (winner!)
    const asLive = mgr.getActiveAccount(null, 'claude-opus-4-6', null, 'another-new-sess');
    assert.equal(asLive.name, 'healthy-acct');
    const asTrace = traceRoute(mgr, { model: 'claude-opus-4-6', sessionId: 'another-new-sess', now: T0 });
    assert.equal(asTrace.antiStarvationFallback, true);
    assert.equal(asTrace.selected.name, 'healthy-acct');

    // Manual drain also diverts unpinned traffic in 'off' mode
    const mgrOff = new AccountManager(
      [makeAcct({ id: 'm0', name: 'first' }), makeAcct({ id: 'm1', name: 'second' })],
      0.98,
      { distributeSessions: false },
    );
    mgrOff.setAccountDrain('m0', true, { reason: 'maintenance' });
    assert.equal(mgrOff.getActiveAccount(null, 'claude-opus-4-6').name, 'second');
    const offTrace = traceRoute(mgrOff, { model: 'claude-opus-4-6' });
    assert.equal(offTrace.selected.name, 'second');
  });

  it('skips open circuit-breaker and half-open probe-busy accounts to healthy siblings with per-family isolation', () => {
    let now = 1_750_200_000_000;
    const mgr = new AccountManager(
      [makeAcct({ id: 'cb0', name: 'primary' }), makeAcct({ id: 'cb1', name: 'sibling' })],
      0.98,
      {
        distributeSessions: false,
        circuitBreaker: { now: () => now, random: () => 0.5, failureThreshold: 2, baseOpenMs: 10_000 },
      },
    );

    // Non-tripping 400 / 429 does NOT trip breaker
    const ignored = mgr.recordCircuitFailure(mgr.accounts[0], 'claude-opus-4-6', { status: 429 }, now);
    assert.equal(ignored.ignored, true);
    assert.equal(mgr.unavailableReason(mgr.accounts[0], 'claude-opus-4-6'), null);

    // 2 upstream 500s trip Opus breaker on primary
    mgr.recordCircuitFailure(mgr.accounts[0], 'claude-opus-4-6', { status: 500 }, now);
    const tripped = mgr.recordCircuitFailure(mgr.accounts[0], 'claude-opus-4-6', { status: 503 }, now);
    assert.equal(tripped.tripped, true);

    // Opus skips primary -> picks sibling; Sonnet on primary remains unaffected!
    assert.equal(mgr.unavailableReason(mgr.accounts[0], 'claude-opus-4-6'), 'circuit-breaker');
    assert.equal(mgr.unavailableReason(mgr.accounts[0], 'claude-sonnet-4-6'), null);
    assert.equal(mgr.getActiveAccount(null, 'claude-opus-4-6').name, 'sibling');
    assert.equal(traceRoute(mgr, { model: 'claude-opus-4-6', now }).selected.name, 'sibling');

    // Advance past openUntil -> half-open; claim probe lease -> sibling gets traffic ('circuit-breaker-probe-busy')
    now += 15_000;
    const lease = mgr.circuitBreaker.tryAcquireProbe('cb0', 'opus', now);
    assert.equal(lease.acquired, true);
    assert.equal(mgr.unavailableReason(mgr.accounts[0], 'claude-opus-4-6'), 'circuit-breaker-probe-busy');
    assert.equal(mgr.inspectUnavailableReadOnly(mgr.accounts[0], 'claude-opus-4-6', null, { now }), 'circuit-breaker-probe-busy');
    assert.equal(traceRoute(mgr, { model: 'claude-opus-4-6', now }).candidates[0].unavailableReason, 'circuit-breaker-probe-busy');
    lease.release();

    // Success closes breaker
    const recovered = mgr.recordCircuitSuccess(mgr.accounts[0], 'claude-opus-4-6', now);
    assert.equal(recovered.state, 'closed');
    assert.equal(mgr.unavailableReason(mgr.accounts[0], 'claude-opus-4-6'), null);
  });

  it('applies bounded latencyPenalty in adaptive scoring and matches traceRoute() breakdowns', () => {
    const now = Date.now();
    const mgr = new AccountManager(
      [makeAcct({ id: 'lat0', name: 'slow-peer' }), makeAcct({ id: 'lat1', name: 'fast-peer' })],
      0.98,
      {
        distributeSessions: 'adaptive',
        adaptive: { latencyWeight: 2.0 },
        latencyRouting: { minSamples: 3, now: () => now },
      },
    );
    // Equal utilization & reset (beyond 72h weekly-burn horizon) so latencyPenalty is the deciding factor
    for (const a of mgr.accounts) {
      a.quota.unified7d = 0.40;
      a.quota.unified7dReset = now + 5 * 86400_000;
    }
    for (const ms of [4000, 4200, 4500, 4800]) mgr.latencyTracker.observeLatency('lat0', 'opus', ms, now);
    for (const ms of [300, 320, 310, 330]) mgr.latencyTracker.observeLatency('lat1', 'opus', ms, now);

    const picked = mgr.getActiveAccount(null, 'claude-opus-4-6', null, 'new-lat-session');
    assert.equal(picked.name, 'fast-peer');

    const trace = traceRoute(mgr, { model: 'claude-opus-4-6', sessionId: 'new-lat-session', now });
    assert.equal(trace.selected.name, 'fast-peer');
    const slowRow = trace.candidates.find(c => c.name === 'slow-peer');
    const fastRow = trace.candidates.find(c => c.name === 'fast-peer');
    assert.ok(slowRow.latency.penalty < fastRow.latency.penalty);
    assert.ok(slowRow.scoreBreakdown.latencyPenalty < 1);
    assert.ok(fastRow.score > slowRow.score);

    // adaptiveStats() also reflects latencyPenalty
    const stats = mgr.adaptiveStats('claude-opus-4-6');
    assert.equal(stats.length, 2);
    assert.ok(stats.find(r => r.name === 'slow-peer').latencyPenalty < 1);
  });

  it('enforces accountPool, preferredAccounts, ordered fallbackPools, pickAlternate(policy), and AGY isolation identically in live and traceRoute()', () => {
    const mgr = new AccountManager(
      [
        makeAcct({ id: 'p1', name: 'pool-a', provider: 'anthropic' }),
        makeAcct({ id: 'p2', name: 'pool-b', provider: 'anthropic' }),
        makeAcct({ id: 'p3', name: 'pool-c', provider: 'anthropic' }),
        makeAcct({ id: 'c1', name: 'codex-fb', provider: 'codex' }),
      ],
      0.98,
      { distributeSessions: false, crossProviderFallback: false },
    );

    // 1. accountPool + preferredAccounts
    const policyPref = {
      accountPool: ['pool-b', 'pool-c'],
      preferredAccounts: ['pool-c'],
      fallbackPools: [],
      fallbackPolicy: null,
    };
    assert.equal(mgr.getActiveAccount(null, 'claude-opus-4-6', null, null, 'anthropic', null, policyPref).name, 'pool-c');
    assert.equal(mgr.pickAlternate(new Set([2]), 'claude-opus-4-6', null, 'anthropic', policyPref).name, 'pool-b');

    const tracePref = traceRoute(mgr, {
      model: 'claude-opus-4-6',
      clientEntry: { name: 'k1', routingPolicy: { accountPool: ['pool-b', 'pool-c'], preferredAccounts: ['pool-c'] } },
    });
    assert.equal(tracePref.selected.name, 'pool-c');
    assert.equal(tracePref.candidates.find(c => c.name === 'pool-a').unavailableReason, 'policy-pool');

    // 2. Ordered fallbackPools when primary pool is exhausted
    mgr.accounts[0].disabled = true;
    mgr.accounts[1].disabled = true;
    mgr.accounts[2].disabled = true;

    const fbDecision = {};
    const fbPolicy = {
      allowedProviders: ['anthropic', 'codex'],
      accountPool: ['pool-a'],
      preferredAccounts: [],
      fallbackPools: [
        { name: 'same-prov-empty', provider: 'anthropic', accounts: ['pool-b'] },
        { name: 'codex-pool', provider: 'codex', accounts: ['codex-fb'] },
      ],
      fallbackPolicy: {
        mode: 'explicit',
        rules: [{ fromModel: 'claude-opus-4-6', toProvider: 'codex', toModel: 'gpt-5.4' }],
      },
    };
    const fbPicked = mgr.getActiveAccount(null, 'claude-opus-4-6', null, null, 'anthropic', fbDecision, fbPolicy);
    assert.equal(fbPicked.name, 'codex-fb');
    assert.equal(fbDecision.fallbackPool, 'codex-pool');
    assert.equal(fbDecision.crossProviderFallback, true);
    assert.equal(fbDecision.fallbackProvider, 'codex');

    const fbTrace = traceRoute(mgr, {
      model: 'claude-opus-4-6',
      clientEntry: {
        name: 'k-fb',
        allowedProviders: ['anthropic', 'codex'],
        routingPolicy: {
          accountPool: ['pool-a'],
          fallbackPools: fbPolicy.fallbackPools,
          fallbackPolicy: fbPolicy.fallbackPolicy,
        },
      },
    });
    assert.equal(fbTrace.fallbackEvaluated, true);
    assert.equal(fbTrace.selected.name, 'codex-fb');
    assert.equal(fbTrace.selected.targetModel, 'gpt-5.4');
    assert.equal(fbTrace.selected.fallbackPool, 'codex-pool');
    assert.equal(fbTrace.fallbackTrace.length, 2);

    // Explicit fallbackPolicy without matching rule denies substitution in traceRoute
    const deniedSubTrace = traceRoute(mgr, {
      model: 'claude-opus-4-6',
      clientEntry: {
        name: 'k-strict',
        routingPolicy: {
          accountPool: ['pool-a'],
          fallbackPools: [{ name: 'codex-pool', provider: 'codex' }],
          fallbackPolicy: { mode: 'explicit', rules: [] },
        },
      },
    });
    assert.equal(deniedSubTrace.selected, null);
    assert.equal(deniedSubTrace.fallbackTrace[0].reason, 'substitution-denied');

    // 3. Inviolable AGY isolation: gemini-* never touches Anthropic/Codex pools
    const agyTrace = traceRoute(mgr, {
      model: 'gemini-2.5-pro',
      clientEntry: { name: 'k-agy', allowedProviders: ['anthropic', 'codex', 'agy'] },
    });
    assert.equal(agyTrace.agyIsolated, true);
    assert.equal(agyTrace.selected.provider, 'agy');
    assert.deepEqual(agyTrace.candidates, []);

    const agyDenied = traceRoute(mgr, {
      model: 'gemini-2.5-pro',
      clientEntry: { name: 'k-no-agy', allowedProviders: ['anthropic'] },
    });
    assert.equal(agyDenied.agyIsolated, true);
    assert.equal(agyDenied.selected, null);
    assert.equal(agyDenied.blockedBy.reason, 'provider-not-allowed');
  });

  it('covers all traceRoute() ingress gates, modes (even/off/adaptive), band decisions, and cross-provider fallback', () => {
    const T0 = 1_750_300_000_000;
    const mgr = new AccountManager(
      [
        makeAcct({ id: 'x0', name: 'one', priority: 0 }),
        makeAcct({ id: 'x1', name: 'two', priority: 0 }),
        makeAcct({ id: 'x2', name: 'cx', provider: 'codex', priority: 0 }),
      ],
      0.98,
      {
        distributeSessions: 'even',
        expiryRouting: { enabled: true, tolerance: 1.5, preempt: true },
        crossProviderFallback: true,
      },
    );

    // blockedModels gate
    const blocked = traceRoute(mgr, {
      model: 'claude-secret-1',
      config: { blockedModels: ['claude-secret-*'] },
      now: T0,
    });
    assert.equal(blocked.selected, null);
    assert.equal(blocked.blockedBy.stage, 'blockedModels');

    // Client key expired, model-not-allowed, daily/monthly token limits
    assert.equal(traceRoute(mgr, {
      model: 'claude-opus-4-6',
      clientEntry: { name: 'exp', expiresAt: new Date(T0 - 1000).toISOString() },
      now: T0,
    }).blockedBy.reason, 'key-expired');

    assert.equal(traceRoute(mgr, {
      model: 'claude-opus-4-6',
      clientEntry: { name: 'mod', allowedModels: ['claude-haiku-*'] },
      now: T0,
    }).blockedBy.reason, 'model-not-allowed');

    const usage = new ClientUsageTracker({ now: () => T0 });
    usage.record('capped-day', { inputTokens: 200, outputTokens: 50 });
    assert.equal(traceRoute(mgr, {
      model: 'claude-opus-4-6',
      clientName: 'capped-day',
      clientEntry: { name: 'capped-day', maxDailyTokens: 200 },
      clientUsage: usage,
      now: T0,
    }).blockedBy.reason, 'daily-token-limit');

    assert.equal(traceRoute(mgr, {
      model: 'claude-opus-4-6',
      clientName: 'capped-day',
      clientEntry: { name: 'capped-day', maxMonthlyTokens: 200 },
      clientUsage: usage,
      now: T0,
    }).blockedBy.reason, 'monthly-token-limit');

    // RPM limit gate
    const rpm = new SlidingWindowRpmLimiter({ now: () => T0 });
    rpm.checkAndRecord('rpm-client', 1, T0);
    const rpmTrace = traceRoute(mgr, {
      model: 'claude-opus-4-6',
      clientName: 'rpm-client',
      clientEntry: { name: 'rpm-client', maxRpm: 1 },
      rpmLimiter: rpm,
      now: T0,
    });
    assert.equal(rpmTrace.blockedBy.reason, 'rate-limit-rpm');
    assert.equal(rpmTrace.rpm.allowed, false);

    // Concurrency limit gate
    const fs = new FairShareController({ poolCapacity: 10 });
    fs.acquire('conc-client');
    const concTrace = traceRoute(mgr, {
      model: 'claude-opus-4-6',
      clientName: 'conc-client',
      clientEntry: { name: 'conc-client', maxConcurrentStreams: 1 },
      fairShare: fs,
      now: T0,
    });
    assert.equal(concTrace.blockedBy.reason, 'maxConcurrentStreams');

    // Route pin selection
    mgr.setRoutes([{ name: 'opus-route', match: ['*opus*'], accounts: ['one', 'two'] }]);
    mgr.setRoutePin('opus-route', 1);
    const pinTrace = traceRoute(mgr, { model: 'claude-opus-4-6', now: T0 });
    assert.equal(pinTrace.selected.name, 'two');
    assert.equal(pinTrace.reason, 'route-pin');
    mgr.clearRoutePin('opus-route');

    // Even distribution + weekly burn + session burn + band floor
    Object.assign(mgr.accounts[0].quota, {
      unified5h: 0.40, unified5hReset: T0 + 50 * 60_000,
      unified7d: 0.05, unified7dReset: T0 + 6.5 * 86400_000,
    });
    Object.assign(mgr.accounts[1].quota, {
      unified5h: 0, unified5hReset: null,
      unified7d: 0.50, unified7dReset: T0 + 1.5 * 86400_000,
    });
    const wbTrace = traceRoute(mgr, { model: 'claude-opus-4-6', now: T0 });
    assert.equal(wbTrace.selected.name, 'two');
    assert.equal(wbTrace.bandSummary.kind, 'weekly-burn');

    // Weekly burn preempts pinned session
    mgr.sessionTracker.touch('wb-sess', 0, 'unified7d', T0 - 1000);
    const wbPreempt = traceRoute(mgr, { model: 'claude-opus-4-6', sessionId: 'wb-sess', now: T0 });
    assert.equal(wbPreempt.selected.name, 'two');
    assert.equal(wbPreempt.reason, 'weekly-burn-preempt');

    // Session burn when no week is expiring soon
    mgr.accounts[1].quota.unified7dReset = T0 + 6.5 * 86400_000;
    mgr.accounts[1].quota.unified7d = 0.05;
    const sbTrace = traceRoute(mgr, { model: 'claude-opus-4-6', now: T0 });
    assert.equal(sbTrace.selected.name, 'one');
    assert.equal(sbTrace.bandSummary.kind, 'session-burn');

    // Legacy crossProviderFallback when all Anthropic accounts disabled
    mgr.accounts[0].disabled = true;
    mgr.accounts[1].disabled = true;
    const cpTrace = traceRoute(mgr, {
      model: 'claude-opus-4-6',
      config: { fallbackPolicy: { mode: 'legacy', rules: [] } },
      now: T0,
    });
    assert.equal(cpTrace.fallbackEvaluated, true);
    assert.equal(cpTrace.selected.name, 'cx');
    assert.equal(cpTrace.selected.crossProviderFallback, true);
    assert.equal(cpTrace.reason, 'cross-provider-fallback');

    // Advisor checks in inspectUnavailableReadOnly
    mgr.accounts[0].disabled = false;
    mgr.accounts[0].maxUsage = { unified7dFable: 0.5 };
    mgr.accounts[0].quota.unified7dFable = 0.6;
    assert.equal(mgr.inspectUnavailableReadOnly(mgr.accounts[0], 'claude-opus-4-6', 'claude-fable-5', { now: T0 }), 'advisor-capped');
    mgr.accounts[0].maxUsage = null;
    mgr.accounts[0].quota.unified7dFable = 0.99;
    mgr.accounts[0].quota.unified7dFableSeenAt = T0;
    assert.equal(mgr.inspectUnavailableReadOnly(mgr.accounts[0], 'claude-opus-4-6', 'claude-fable-5', { now: T0 }), 'advisor-quota');
  });

  it('exercises scopedWeekly, burn-first, belowBandFloor, planWeights, even tiebreaks, off preemption, and fallback edge branches in traceRoute()', () => {
    const T0 = 1_750_400_000_000;

    // 1. scopedWeekly comparisons, planWeights, burn-first, and belowBandFloor
    const mgr = new AccountManager(
      [
        makeAcct({ id: 's0', name: 'burn-first-acct', routingPolicy: 'burn-first', rateLimitTier: 'default_claude_max_5x' }),
        makeAcct({ id: 's1', name: 'normal-5x', rateLimitTier: 'default_claude_max_5x' }),
        makeAcct({ id: 's2', name: 'clockless-spent', rateLimitTier: 'default_claude_max_20x' }),
      ],
      0.98,
      {
        distributeSessions: 'adaptive',
        expiryRouting: { enabled: true, tolerance: 1.5, preempt: true, weeklyBurn: { enabled: false }, sessionBurn: { enabled: false } },
        crossProviderFallback: true,
      },
    );
    // Test scopedWeekly branches: scoped > flat, flat > scoped, equal with reset tiebreak, and multi-window adaptiveWindowReadOnly
    mgr.accounts[0].quota.unified7d = 0.20;
    mgr.accounts[0].quota.unified7dReset = T0 + 5 * 86400_000;
    mgr.accounts[0].quota.scopedWeekly = { opus: { utilization: 0.45, resetAt: T0 + 4 * 86400_000 } };
    mgr.accounts[0].quota.unified7dFable = 0.30;
    mgr.accounts[0].quota.unified7dFableReset = T0 + 6 * 86400_000;

    mgr.accounts[1].quota.unified7d = 0.45;
    mgr.accounts[1].quota.unified7dReset = T0 + 6 * 86400_000;
    mgr.accounts[1].quota.scopedWeekly = { opus: { utilization: 0.45, resetAt: T0 + 4 * 86400_000 } };

    // Clockless account with high utilization (below band floor)
    mgr.accounts[2].quota.unified7d = 0.88;
    mgr.accounts[2].quota.unified7dReset = null;

    // burn-first narrows top tier to burn-first-acct
    const bfTrace = traceRoute(mgr, { model: 'claude-opus-4-6', now: T0 });
    assert.equal(bfTrace.selected.name, 'burn-first-acct');

    // Clear burn-first to exercise banded + belowBandFloor + planWeights + scopedWeekly equal tiebreak
    mgr.accounts[0].routingPolicy = 'normal';
    const bandedTrace = traceRoute(mgr, { model: 'claude-opus-4-6', now: T0 });
    assert.equal(bandedTrace.bandSummary.kind, 'banded');
    assert.ok(bandedTrace.selected);

    // Exercise Fable multi-window adaptiveWindowReadOnly sort + scopedWeekly flat > scoped & null utilization
    mgr.accounts[1].quota.scopedWeekly = { opus: { utilization: 0.10, resetAt: null } };
    mgr.accounts[2].quota.unified7d = null;
    mgr.accounts[2].quota.scopedWeekly = { opus: { utilization: 0.30, resetAt: T0 + 5 * 86400_000 } };
    assert.ok(traceRoute(mgr, { model: 'claude-fable-5', now: T0 }).selected);
    assert.ok(traceRoute(mgr, { model: 'claude-opus-4-6', now: T0 }).selected);

    // 2. Session pin with >128 char id, multi-bucket fallback, and priority preemption
    const longSessId = 's'.repeat(160);
    mgr.sessionTracker.touch(longSessId, 1, 'unified7dFable', T0 - 1000);
    mgr.accounts[0].priority = -1; // higher priority preempts pin on index 1
    const preemptPinTrace = traceRoute(mgr, { model: 'claude-opus-4-6', sessionId: longSessId, now: T0 });
    assert.equal(preemptPinTrace.selected.name, 'burn-first-acct');
    mgr.accounts[0].priority = 0;

    // 3. Even mode tiebreaks (sessions, inFlight, pressure, reset) & off mode current vs best-available
    const mgrEven = new AccountManager(
      [
        makeAcct({ id: 'e0', name: 'e0', priority: 0 }),
        makeAcct({ id: 'e1', name: 'e1', priority: 0 }),
        makeAcct({ id: 'e2', name: 'e2', priority: 1 }),
      ],
      0.98,
      { distributeSessions: 'even', expiryRouting: { enabled: false, weeklyBurn: { enabled: false }, sessionBurn: { enabled: false } } },
    );
    mgrEven.accounts[0].inFlight = 2;
    mgrEven.accounts[1].inFlight = 0;
    const evenTrace = traceRoute(mgrEven, { model: 'claude-opus-4-6', now: T0 });
    assert.equal(evenTrace.selected.name, 'e1');
    assert.equal(evenTrace.reason, 'least-loaded');

    // Off mode: current-account vs best-available (when currentIndex is lower priority)
    const mgrOff = new AccountManager(
      [
        makeAcct({ id: 'o0', name: 'o0', priority: 0 }),
        makeAcct({ id: 'o1', name: 'o1', priority: 1 }),
      ],
      0.98,
      { distributeSessions: false, expiryRouting: { enabled: false, weeklyBurn: { enabled: false }, sessionBurn: { enabled: false } } },
    );
    mgrOff.currentIndex = 0;
    assert.equal(traceRoute(mgrOff, { model: 'claude-opus-4-6', now: T0 }).reason, 'current-account');
    mgrOff.currentIndex = 1;
    const offPreempt = traceRoute(mgrOff, { model: 'claude-opus-4-6', now: T0 });
    assert.equal(offPreempt.selected.name, 'o0');
    assert.equal(offPreempt.reason, 'best-available');

    // 4. Client quota edge cases (numeric expiresAt, wildcard allowedModels, fairShare congested without hard cap, provider-not-allowed in fallbackPools, crossProviderFallback with 0 eligible)
    assert.equal(traceRoute(mgrOff, {
      model: 'claude-opus-4-6',
      clientEntry: { name: 'num-exp', expiresAt: T0 - 5000, allowedModels: ['*'] },
      now: T0,
    }).blockedBy.reason, 'key-expired');

    const fsCongested = new FairShareController({ poolCapacity: 4, congestionThreshold: 0.5, minGuarantee: 1 });
    fsCongested.acquire('heavy');
    fsCongested.acquire('heavy');
    fsCongested.acquire('other');
    const congTrace = traceRoute(mgrOff, {
      model: 'claude-opus-4-6',
      clientName: 'heavy',
      clientEntry: { name: 'heavy', allowedModels: ['*'] },
      fairShare: fsCongested,
      now: T0,
    });
    assert.equal(congTrace.blockedBy.reason, 'fair-share-congested');

    // Disallowed provider in fallbackPools + crossProviderFallback with 0 eligible accounts
    mgrOff.crossProviderFallback = true;
    mgrOff.accounts[0].disabled = true;
    mgrOff.accounts[1].disabled = true;
    const fbDeniedProv = traceRoute(mgrOff, {
      model: 'claude-opus-4-6',
      clientEntry: {
        name: 'anth-only',
        allowedProviders: ['anthropic'],
        routingPolicy: {
          fallbackPools: [{ name: 'codex-blocked', provider: 'codex' }],
        },
      },
      now: T0,
    });
    assert.equal(fbDeniedProv.fallbackTrace[0].reason, 'provider-not-allowed');
    assert.equal(fbDeniedProv.selected, null);

    // crossProviderFallback when alternate provider has zero eligible accounts
    const cpEmpty = traceRoute(mgrOff, {
      model: 'claude-opus-4-6',
      now: T0,
    });
    assert.equal(cpEmpty.fallbackEvaluated, true);
    assert.equal(cpEmpty.selected, null);
    assert.equal(cpEmpty.fallbackTrace[0].reason, 'no-eligible-accounts');

    // 5. Same-provider fallback pool match, default params, clockless belowBandFloor, and multi-pin session fallback
    mgrOff.accounts[0].disabled = false;
    mgrOff.accounts[1].disabled = false;
    assert.equal(traceRoute(mgrOff).selected.name, 'o0');

    // Same-provider fallback pool succeeds when primary accountPool is disabled
    mgrOff.accounts[0].disabled = true;
    const sameProvFb = traceRoute(mgrOff, {
      model: 'claude-opus-4-6',
      clientEntry: {
        name: 'sp-fb',
        routingPolicy: {
          accountPool: ['o0'],
          fallbackPools: [{ name: 'anth-backup', provider: 'anthropic', accounts: ['o1'] }],
        },
      },
      now: T0,
    });
    assert.equal(sameProvFb.selected.name, 'o1');
    assert.equal(sameProvFb.selected.crossProviderFallback, false);
    assert.equal(sameProvFb.selected.fallbackPool, 'anth-backup');

    // All-clockless belowBandFloor branch + crossPriority:false weeklyBurn + even mode sessions/reset tiebreak
    const mgrTie = new AccountManager(
      [
        makeAcct({ id: 't0', name: 't0', priority: 0 }),
        makeAcct({ id: 't1', name: 't1', priority: 0 }),
        makeAcct({ id: 't2', name: 't2', priority: 0 }),
      ],
      0.98,
      {
        distributeSessions: 'even',
        expiryRouting: {
          enabled: true,
          tolerance: 1.5,
          weeklyBurn: { enabled: true, crossPriority: false },
          sessionBurn: { enabled: false },
        },
      },
    );
    mgrTie.accounts[0].quota.unified7d = 0.80;
    mgrTie.accounts[1].quota.unified7d = 0.10;
    mgrTie.accounts[2].quota.unified7d = 0.10;
    mgrTie.sessionTracker.touch('active-on-t1', 1, 'unified7d', T0 - 1000);
    // t2 has fewer active sessions than t1, both above clockless bound floor of t0
    assert.equal(traceRoute(mgrTie, { model: 'claude-opus-4-6', now: T0 }).selected.name, 't2');

    // Multi-pin session where primary bucket pin is disabled -> falls back to secondary bucket pin
    mgrTie.accounts[0].disabled = true;
    mgrTie.sessionTracker.touch('multi-pin', 0, 'unified7d', T0 - 2000);
    mgrTie.sessionTracker.touch('multi-pin', 1, 'unified7dFable', T0 - 1000);
    assert.equal(traceRoute(mgrTie, { model: 'claude-opus-4-6', sessionId: 'multi-pin', now: T0 }).selected.name, 't1');

    // Adaptive equal-score reset tiebreak + unknown utilization branch
    const mgrAdpTie = new AccountManager(
      [
        makeAcct({ id: 'at0', name: 'later-reset' }),
        makeAcct({ id: 'at1', name: 'sooner-reset' }),
      ],
      0.98,
      { distributeSessions: 'adaptive', expiryRouting: { enabled: false, weeklyBurn: { enabled: false }, sessionBurn: { enabled: false } } },
    );
    mgrAdpTie.accounts[0].quota.unified7dReset = T0 + 6 * 86400_000;
    mgrAdpTie.accounts[1].quota.unified7dReset = T0 + 4 * 86400_000;
    assert.equal(traceRoute(mgrAdpTie, { model: 'claude-opus-4-6', now: T0 }).selected.name, 'sooner-reset');

    // Additional edge branches: provider=null, codex->anthropic crossProviderFallback with model=null,
    // id-less accounts, future expiresAt, and non-AGY provider-not-allowed
    const mgrCodex = new AccountManager(
      [
        makeAcct({ name: 'anth-fb', provider: 'anthropic' }),
        makeAcct({ name: 'cx-disabled', provider: 'codex', disabled: true }),
      ],
      0.98,
      { distributeSessions: false, crossProviderFallback: true },
    );
    const cxToAnth = traceRoute(mgrCodex, {
      model: null,
      provider: 'codex',
      clientEntry: { name: 'ok-exp', expiresAt: T0 + 60_000 },
      now: T0,
    });
    assert.equal(cxToAnth.selected.name, 'anth-fb');
    assert.equal(cxToAnth.selected.crossProviderFallback, true);

    const anthDeniedProv = traceRoute(mgrCodex, {
      model: 'claude-opus-4-6',
      provider: null,
      clientEntry: { name: 'codex-only', allowedProviders: ['codex'] },
      now: T0,
    });
    assert.equal(anthDeniedProv.blockedBy.reason, 'provider-not-allowed');
  });
});

describe('AccountManager key hygiene, remapAfterReorder, removeAccount & synchronous state events', () => {
  it('preserves CB/latency/drain across remapAfterReorder, cleans removed keys, and emits _emitStateChange synchronously', () => {
    const now = Date.now();
    const mgr = new AccountManager(
      [
        makeAcct({ id: 'id-a', name: 'A', priority: 0 }),
        makeAcct({ id: 'id-b', name: 'B', priority: 1 }),
        makeAcct({ id: 'id-c', name: 'C', priority: 2 }),
      ],
      0.98,
      { distributeSessions: 'adaptive', circuitBreaker: { failureThreshold: 2 } },
    );

    let stateEvents = 0;
    const unsub = mgr.onStateChange(() => { stateEvents += 1; });

    // Trigger synchronous state-change emissions across all new mutators
    mgr.setAccountDrain('id-a', true, { reason: 'op-drain', now });
    assert.equal(stateEvents, 1);

    mgr.setAutoDrainMargin(0.10);
    assert.equal(stateEvents, 2);

    mgr.configureCircuitBreaker({ failureThreshold: 2, baseOpenMs: 5000 });
    assert.equal(stateEvents, 3);

    mgr.configureLatencyRouting({ latencyWeight: 0.5 });
    assert.equal(stateEvents, 4);
    assert.equal(mgr.adaptiveOpts.latencyWeight, 0.5);

    mgr.recordCircuitFailure(mgr.accounts[0], 'claude-opus-4-6', { status: 500 }, now);
    mgr.recordCircuitFailure(mgr.accounts[0], 'claude-opus-4-6', { status: 500 }, now);
    assert.ok(stateEvents >= 5);

    mgr.latencyTracker.observeLatency('id-a', 'opus', 600, now);
    mgr.sessionTracker.touch('sess-1', 0, 'unified7d', now);
    mgr.burnRateLearner.observeUtilization(0, 'unified7d', 0.2, now);
    mgr.concurrencyLearner.restore(0, 12);
    mgr.routePins.set('fable', 0);
    mgr.providerCursors.set('anthropic', 0);

    // Simulate drag-and-drop reorder: [A(0), B(1), C(2)] -> [C(0), B(1), A(2)]
    const oldOrder = [...mgr.accounts];
    mgr.accounts.reverse();
    mgr.accounts.forEach((a, i) => { a.index = i; });
    const remapMap = new Map(oldOrder.map((acct, oldIdx) => [oldIdx, acct.index]));
    mgr.remapAfterReorder(remapMap);

    // Session pin & learners moved to index 2 (A's new index)
    assert.equal(mgr.sessionTracker.pinnedAccount('sess-1', 'unified7d', now), 2);
    assert.equal(mgr.concurrencyLearner.cap(2), 12);
    assert.equal(mgr.routePins.get('fable'), 2);
    assert.equal(mgr.providerCursors.get('anthropic'), 2);
    assert.equal(mgr.currentIndex, 2);

    // CB, latency, and drain stayed attached to A by stableAccountKey('id-a')!
    assert.equal(mgr.circuitBreaker.inspect('id-a', 'opus', now).state, 'open');
    assert.equal(mgr.latencyTracker.stats('id-a', 'opus', now).samples, 1);
    assert.equal(mgr.accountDrain.inspect(mgr.accounts[2], { now }).draining, true);

    // getStatus exposes Phase 7 read-only summaries without secrets
    const st = mgr.getStatus();
    assert.equal(st.autoDrainMargin, 0.10);
    const stA = st.accounts.find(a => a.id === 'id-a');
    assert.equal(stA.circuitBreaker.state, 'open');
    assert.equal(stA.drain.draining, true);
    assert.equal(stA.latency.ewmaTtftMs, 600);
    assert.ok(!JSON.stringify(st).includes('sk-ant-secret'));

    // resetCircuitBreaker closes CB and emits synchronously
    const beforeReset = stateEvents;
    mgr.resetCircuitBreaker('id-a');
    assert.equal(stateEvents, beforeReset + 1);
    assert.equal(mgr.circuitBreaker.inspect('id-a', 'opus', now).state, 'closed');

    // Re-add CB entry on A (index 2) and removeAccount(2) -> forgets all Phase 7 keys with zero leak
    mgr.recordCircuitFailure(mgr.accounts[2], 'claude-opus-4-6', { status: 500 }, now);
    mgr.removeAccount(2);
    assert.equal(mgr.circuitBreaker.size, 0);
    assert.equal(mgr.latencyTracker.size, 0);
    assert.deepEqual(mgr.accountDrain.manualKeys(), []);
    unsub();
  });
});

describe('Config validation, client-key-admin POST /api/keys/policy, and relayPolicyAllowed()', () => {
  it('validateConfigCandidate() fails closed with AGENTLB_INVALID_CONFIG (400) for all Phase 7 schemas', () => {
    const invalidConfigs = [
      { routes: [{ name: '', match: '*' }] },
      { routes: [{ name: 'dup', match: 'a*' }, { name: 'dup', match: 'b*' }] },
      { routes: [{ name: 'agy-fb', match: 'gemini-*', fallbackPools: [{ provider: 'anthropic' }] }] },
      { fallbackPolicy: { mode: 'explicit', rules: [{ fromModel: 'gemini-2.5-pro', toProvider: 'anthropic', toModel: 'claude-opus-4-6' }] } },
      { proxy: { clientKeys: [{ name: 'k', key: 'x', maxRpm: 0 }] } },
      { proxy: { clientKeys: [{ name: 'k', key: 'x', maxConcurrentStreams: -1 }] } },
      { proxy: { clientKeys: [{ name: 'k', key: 'x', routingPolicy: { fallbackPools: [{ provider: 'agy' }] } }] } },
      { proxy: { clientKeys: [{ name: 'k', key: 'x', routingPolicy: { unknownField: true } }] } },
      { autoDrainMargin: 0.9 },
      { circuitBreaker: { failureThreshold: 0 } },
      { accounts: [{ name: 'a', modelMap: { 'gemini-2.5-pro': 'claude-opus-4-6' } }] },
      { adaptiveDistribution: { latencyWeight: 99 } },
      { adaptiveDistribution: { unknownKey: 1 } },
    ];

    for (const bad of invalidConfigs) {
      assert.throws(
        () => validateConfigCandidate(bad),
        err => err instanceof Error && err.code === AGENTLB_INVALID_CONFIG && err.statusCode === 400,
      );
    }

    // Valid full Phase 7 config passes cleanly
    const ok = validateConfigCandidate({
      proxy: {
        port: 3456,
        clientKeys: [{
          name: 'team-a',
          key: 'tc-valid-key',
          maxRpm: 60,
          maxConcurrentStreams: 4,
          routingPolicy: {
            accountPool: ['acc-1'],
            preferredAccounts: ['acc-1'],
            fallbackPools: [{ provider: 'codex', name: 'backup' }],
            latencyWeight: 0.5,
          },
        }],
      },
      routes: [{ name: 'opus', match: ['*opus*'], accounts: ['acc-1'], latencyWeight: 0.3 }],
      autoDrainMargin: 0.08,
      circuitBreaker: { failureThreshold: 3, baseOpenMs: 30_000, maxOpenMs: 300_000, jitterFraction: 0.25 },
      adaptiveDistribution: { latencyWeight: 0.25 },
    });
    assert.ok(ok);
  });

  it('POST /api/keys/create, GET /api/keys, and in-place POST /api/keys/policy preserve entry.key and reject invalid policies', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'agentlb-key-policy-'));
    const cfgPath = join(dir, 'agent-lb.json');
    const prior = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = cfgPath;
    t.after(async () => {
      if (prior === undefined) delete process.env.AGENT_LB_CONFIG;
      else process.env.AGENT_LB_CONFIG = prior;
      await rm(dir, { recursive: true, force: true });
    });

    const config = {
      proxy: { apiKey: 'tc-master-secret', clientKeys: [] },
      accounts: [],
    };
    await writeFile(cfgPath, JSON.stringify(config), 'utf8');
    let reloadCount = 0;
    const hooks = { reload: async () => { reloadCount += 1; } };

    // 1. Create key with Phase 7 limits & routingPolicy
    const c1 = mockControlCall('POST', '/api/keys/create', {
      name: 'dev-box',
      maxRpm: 30,
      maxConcurrentStreams: 3,
      routingPolicy: { accountPool: ['acc-1'], latencyWeight: 0.4 },
    });
    assert.equal(await handleClientKeys({ req: c1.req, res: c1.res, normApiPath: '/api/keys/create', config, hooks }), true);
    assert.equal(c1.result.status, 200);
    const created = JSON.parse(c1.result.body);
    const originalSecret = created.key;
    assert.ok(originalSecret.startsWith('tc-'));

    // 2. Reject invalid routingPolicy on /create with HTTP 400
    const badCreate = mockControlCall('POST', '/api/keys/create', {
      name: 'bad-box',
      maxRpm: -5,
    });
    await handleClientKeys({ req: badCreate.req, res: badCreate.res, normApiPath: '/api/keys/create', config, hooks });
    assert.equal(badCreate.result.status, 400);

    // 3. GET /api/keys exposes maxRpm, maxConcurrentStreams, routingPolicy and masks secret
    const g1 = mockControlCall('GET', '/api/keys');
    await handleClientKeys({ req: g1.req, res: g1.res, normApiPath: '/api/keys', config, hooks });
    assert.equal(g1.result.status, 200);
    const listed = JSON.parse(g1.result.body);
    assert.equal(listed.keys[0].maxRpm, 30);
    assert.equal(listed.keys[0].maxConcurrentStreams, 3);
    assert.deepEqual(listed.keys[0].routingPolicy, { accountPool: ['acc-1'], latencyWeight: 0.4 });
    assert.ok(!g1.result.body.includes(originalSecret));

    // 4. POST /api/keys/policy updates in-place WITHOUT rotating entry.key and NEVER returns raw key
    const p1 = mockControlCall('POST', '/api/keys/policy', {
      name: 'dev-box',
      maxRpm: 120,
      maxConcurrentStreams: 5,
      allowedModels: ['claude-*'],
      allowedProviders: ['anthropic'],
      maxDailyTokens: 50000,
      maxMonthlyTokens: 500000,
      expiresAt: '2099-01-01T00:00:00.000Z',
      allowCredentialRelay: false,
      routingPolicy: {
        accountPool: ['acc-1', 'acc-2'],
        preferredAccounts: ['acc-2'],
        fallbackPools: [{ provider: 'codex', name: 'fb-codex' }],
      },
    });
    await handleClientKeys({ req: p1.req, res: p1.res, normApiPath: '/api/keys/policy', config, hooks });
    assert.equal(p1.result.status, 200);
    assert.ok(!p1.result.body.includes(originalSecret));
    const p1Json = JSON.parse(p1.result.body);
    assert.equal(p1Json.ok, true);
    assert.equal(p1Json.policy.maxRpm, 120);
    assert.equal(p1Json.policy.maxConcurrentStreams, 5);
    assert.equal(config.proxy.clientKeys[0].key, originalSecret);
    const onDisk = JSON.parse(await readFile(cfgPath, 'utf8'));
    assert.equal(onDisk.proxy.clientKeys[0].key, originalSecret);
    assert.equal(onDisk.proxy.clientKeys[0].maxRpm, 120);
    assert.ok(reloadCount >= 2);

    // 5. Reject invalid policy payloads with 400 leaving config unchanged
    for (const badBody of [
      '{bad json',
      [],
      {},
      { name: 'dev-box', maxRpm: 0 },
      { name: 'dev-box', maxConcurrentStreams: 0 },
      { name: 'dev-box', routingPolicy: { fallbackPools: [{ provider: 'agy' }] } },
      { name: 'dev-box', allowCredentialRelay: 'yes' },
      { name: 'dev-box', maxDailyTokens: -1 },
      { name: 'dev-box', expiresAt: 'not-a-date' },
      { name: 'dev-box', allowedProviders: ['bogus'] },
    ]) {
      const call = mockControlCall('POST', '/api/keys/policy', badBody);
      await handleClientKeys({ req: call.req, res: call.res, normApiPath: '/api/keys/policy', config, hooks });
      assert.equal(call.result.status, 400);
    }
    const unchangedDisk = JSON.parse(await readFile(cfgPath, 'utf8'));
    assert.equal(unchangedDisk.proxy.clientKeys[0].maxRpm, 120);
    assert.equal(unchangedDisk.proxy.clientKeys[0].key, originalSecret);

    // 6. Clearing optional fields with null succeeds without rotating key
    const pClear = mockControlCall('POST', '/client-keys/policy', {
      name: 'dev-box',
      maxRpm: null,
      maxConcurrentStreams: null,
      routingPolicy: null,
      maxDailyTokens: null,
      expiresAt: null,
      allowedModels: null,
      allowedProviders: null,
    });
    await handleClientKeys({ req: pClear.req, res: pClear.res, normApiPath: '/client-keys/policy', config, hooks });
    assert.equal(pClear.result.status, 200);
    assert.equal(config.proxy.clientKeys[0].key, originalSecret);
    assert.equal(config.proxy.clientKeys[0].maxRpm, undefined);

    // 7. Unknown key returns 404
    const pMissing = mockControlCall('POST', '/api/keys/policy', { name: 'does-not-exist', maxRpm: 10 });
    await handleClientKeys({ req: pMissing.req, res: pMissing.res, normApiPath: '/api/keys/policy', config, hooks });
    assert.equal(pMissing.result.status, 404);
  });

  it('relayPolicyAllowed() denies opaque relay when maxRpm, maxConcurrentStreams, or routingPolicy is configured', () => {
    const tracker = new ClientUsageTracker();
    assert.equal(relayPolicyAllowed({ ok: true, client: 'open', entry: { allowCredentialRelay: true } }, tracker), true);
    assert.equal(relayPolicyAllowed({ ok: true, client: 'rpm', entry: { allowCredentialRelay: true, maxRpm: 60 } }, tracker), false);
    assert.equal(relayPolicyAllowed({ ok: true, client: 'conc', entry: { allowCredentialRelay: true, maxConcurrentStreams: 2 } }, tracker), false);
    assert.equal(relayPolicyAllowed({ ok: true, client: 'rp', entry: { allowCredentialRelay: true, routingPolicy: { accountPool: ['a'] } } }, tracker), false);
    assert.equal(relayPolicyAllowed({ ok: false, client: null, entry: null }, tracker), false);
    assert.equal(relayPolicyAllowed({ ok: true, client: null, entry: null }, tracker), true);
  });
});
