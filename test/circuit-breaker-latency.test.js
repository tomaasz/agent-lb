import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureAccountIds,
  mintAccountId,
  stableAccountKey,
} from '../src/account-id.js';
import {
  CB_STATES,
  CircuitBreaker,
  DEFAULT_CB_OPTIONS,
  classifyCircuitFailure,
} from '../src/circuit-breaker.js';
import {
  DEFAULT_LATENCY_OPTIONS,
  LatencyTracker,
} from '../src/latency-tracker.js';
import {
  ADAPTIVE_DEFAULTS,
  scoreCandidate,
  validateAdaptiveConfig,
} from '../src/adaptive-distribution.js';

describe('account-id stableAccountKey & ID helpers', () => {
  it('resolves deterministic fallback hierarchy without mutating account.id', () => {
    // Nullish & non-object inputs
    assert.equal(stableAccountKey(null), 'unknown');
    assert.equal(stableAccountKey(undefined), 'unknown');
    assert.equal(stableAccountKey('acct-1'), 'unknown');
    assert.equal(stableAccountKey(42), 'unknown');

    // 1. Prefers non-empty account.id
    const full = {
      id: 'id-uuid-1',
      accountUuid: 'u-1',
      orgUuid: 'org-1',
      provider: 'codex',
      name: 'Alpha',
      index: 3,
    };
    assert.equal(stableAccountKey(full), 'id-uuid-1');

    // 2. Falls back to accountUuid (+ orgUuid / orgName / none)
    const withOrgUuid = { id: null, accountUuid: 'u-2', orgUuid: 'org-A', orgName: 'OrgName', name: 'Beta', index: 1 };
    assert.equal(stableAccountKey(withOrgUuid), 'uuid:u-2/org-A');
    assert.equal(withOrgUuid.id, null); // preserves id: null for account-pairing.js

    const withOrgName = { id: '', accountUuid: 'u-2', orgName: 'AcmeOrg', name: 'Beta', index: 1 };
    assert.equal(stableAccountKey(withOrgName), 'uuid:u-2/AcmeOrg');

    const uuidOnly = { accountUuid: 'u-3', name: 'Gamma', index: 2 };
    assert.equal(stableAccountKey(uuidOnly), 'uuid:u-3');

    // 3. Falls back to provider + name (default provider anthropic)
    assert.equal(stableAccountKey({ name: 'TeamA', provider: 'codex', index: 4 }), 'name:codex:TeamA');
    assert.equal(stableAccountKey({ name: 'TeamB', index: 5 }), 'name:anthropic:TeamB');

    // 4. Falls back to index (including 0) or unknown
    assert.equal(stableAccountKey({ index: 0 }), 'idx:0');
    assert.equal(stableAccountKey({ index: 7 }), 'idx:7');
    assert.equal(stableAccountKey({}), 'idx:unknown');
  });

  it('is immune to drag-and-drop account index reordering', () => {
    const a = { id: 'acct-a', name: 'First', index: 0 };
    const b = { id: null, accountUuid: 'u-b', orgUuid: 'o-b', name: 'Second', index: 1 };
    const c = { id: null, provider: 'anthropic', name: 'Third', index: 2 };

    const before = [stableAccountKey(a), stableAccountKey(b), stableAccountKey(c)];
    a.index = 2;
    b.index = 0;
    c.index = 1;
    const after = [stableAccountKey(a), stableAccountKey(b), stableAccountKey(c)];

    assert.deepEqual(after, before);
  });

  it('mintAccountId and ensureAccountIds keep unique non-empty IDs', () => {
    const id = mintAccountId();
    assert.equal(typeof id, 'string');
    assert.ok(id.length > 0);

    const list = [
      null,
      { id: 'dup', name: 'One' },
      { id: 'dup', name: 'Two' },
      { id: '', name: 'Three' },
      { name: 'Four' },
    ];
    const res = ensureAccountIds(list);
    assert.equal(res, list);
    assert.equal(list[1].id, 'dup');
    assert.notEqual(list[2].id, 'dup');
    assert.ok(list[3].id.length > 0);
    assert.ok(list[4].id.length > 0);
    assert.equal(new Set([list[1].id, list[2].id, list[3].id, list[4].id]).size, 4);
    assert.equal(ensureAccountIds(null), null);
  });
});

describe('classifyCircuitFailure strict taxonomy (ROUTE-01)', () => {
  it('trips on upstream 5xx, explicit timeouts (even if isTransient), SSE server errors, and non-transient transport errors', () => {
    for (const status of [500, 502, 503, 504, 529]) {
      const r = classifyCircuitFailure({ status });
      assert.equal(r.trips, true, `HTTP ${status} must trip`);
      assert.equal(r.reason, `upstream-http-${status}`);
    }

    // Timeout codes MUST trip even when isTransient: true and across nested error shapes
    for (const code of [
      'AGENTLB_HEADERS_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'AGENTLB_BODY_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
    ]) {
      assert.equal(classifyCircuitFailure({ code, isTransient: true }).trips, true);
      assert.equal(classifyCircuitFailure({ err: { code }, isTransient: true }).trips, true);
      assert.equal(classifyCircuitFailure({ err: { cause: { code } }, isTransient: true }).trips, true);
      assert.equal(classifyCircuitFailure({ err: { errors: [{ code }] }, isTransient: true }).trips, true);
      assert.equal(classifyCircuitFailure({ err: { errors: [{ cause: { code } }] }, isTransient: true }).trips, true);
    }

    // Non-quota SSE server/overloaded errors trip
    for (const sseErrorType of ['server_error', 'overloaded_error', 'api_error']) {
      const r = classifyCircuitFailure({ sseErrorType, isQuotaLimit: false });
      assert.equal(r.trips, true);
      assert.equal(r.reason, `sse-${sseErrorType}`);
    }

    // Non-transient transport errors trip
    assert.deepEqual(
      classifyCircuitFailure({ code: 'ECONNREFUSED', isTransient: false }),
      { trips: true, reason: 'transport-error' },
    );
    assert.deepEqual(
      classifyCircuitFailure({ err: new Error('TLS failure'), isTransient: false }),
      { trips: true, reason: 'transport-error' },
    );
    // HOST_TRANSIENT with otherHostAvailable: true indicates account-specific host failure -> trips
    assert.deepEqual(
      classifyCircuitFailure({ code: 'ENOTFOUND', otherHostAvailable: true, isTransient: false }),
      { trips: true, reason: 'transport-error' },
    );
  });

  it('strictly excludes client 4xx, 429, client gone, proxy overload, single-host DNS, stale sockets, and all AGY errors', () => {
    assert.deepEqual(classifyCircuitFailure(null), { trips: false, reason: 'invalid-signal' });
    assert.deepEqual(classifyCircuitFailure(undefined), { trips: false, reason: 'invalid-signal' });
    assert.deepEqual(classifyCircuitFailure({}), { trips: false, reason: 'unclassified' });
    assert.deepEqual(classifyCircuitFailure({ status: 200 }), { trips: false, reason: 'unclassified' });

    // Client 4xx
    for (const status of [400, 401, 403, 404, 422]) {
      const r = classifyCircuitFailure({ status });
      assert.equal(r.trips, false, `HTTP ${status} must not trip`);
      assert.equal(r.reason, 'client-4xx');
    }

    // 429 (quota, rate limit, requestScoped)
    assert.deepEqual(classifyCircuitFailure({ status: 429 }), { trips: false, reason: 'rate-limit-429' });
    assert.deepEqual(classifyCircuitFailure({ status: 429, requestScoped: true }), { trips: false, reason: 'request-scoped' });
    assert.deepEqual(classifyCircuitFailure({ status: 429, isQuotaLimit: true }), { trips: false, reason: 'quota-limit' });
    assert.deepEqual(classifyCircuitFailure({ sseErrorType: 'usage_limit_reached' }), { trips: false, reason: 'quota-limit' });
    assert.deepEqual(classifyCircuitFailure({ sseErrorType: 'server_error', isQuotaLimit: true }), { trips: false, reason: 'quota-limit' });

    // Client disconnect & local proxy admission overload
    assert.deepEqual(classifyCircuitFailure({ code: 'AGENTLB_CLIENT_GONE' }), { trips: false, reason: 'client-gone' });
    assert.deepEqual(classifyCircuitFailure({ err: { code: 'AGENTLB_UPSTREAM_OVERLOADED' } }), { trips: false, reason: 'upstream-overloaded' });

    // Reused stale sockets
    for (const code of ['ECONNRESET', 'EPIPE', 'ECONNABORTED']) {
      assert.deepEqual(classifyCircuitFailure({ code, reusedSocket: true }), { trips: false, reason: 'stale-socket' });
      assert.deepEqual(classifyCircuitFailure({ err: { code, reusedSocket: true } }), { trips: false, reason: 'stale-socket' });
    }

    // Single-host HOST_TRANSIENT when otherHostAvailable is false
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN']) {
      assert.deepEqual(
        classifyCircuitFailure({ code, otherHostAvailable: false }),
        { trips: false, reason: 'host-transient' },
      );
    }

    // Generic transient transport blip (non-timeout)
    assert.deepEqual(
      classifyCircuitFailure({ code: 'ECONNRESET', isTransient: true }),
      { trips: false, reason: 'transient' },
    );

    // ALL AGY errors excluded (even if paired with HTTP 500 or timeout!)
    assert.deepEqual(classifyCircuitFailure({ provider: 'agy', status: 500 }), { trips: false, reason: 'agy-isolated' });
    assert.deepEqual(classifyCircuitFailure({ code: 'AGY_QUEUE_FULL', status: 503 }), { trips: false, reason: 'agy-queue' });
    assert.deepEqual(classifyCircuitFailure({ code: 'AGY_QUEUE_TIMEOUT', status: 504 }), { trips: false, reason: 'agy-queue' });
    for (const agyReason of ['bridge_auth', 'overloaded', 'request_error', 'queue_busy']) {
      assert.deepEqual(
        classifyCircuitFailure({ agyReason, status: 503 }),
        { trips: false, reason: `agy-${agyReason}` },
      );
    }
  });
});

describe('CircuitBreaker 3-state machine & isolation (ROUTE-01)', () => {
  it('exposes frozen CB_STATES and DEFAULT_CB_OPTIONS', () => {
    assert.ok(Object.isFrozen(CB_STATES));
    assert.ok(Object.isFrozen(DEFAULT_CB_OPTIONS));
    assert.equal(CB_STATES.CLOSED, 'closed');
    assert.equal(CB_STATES.OPEN, 'open');
    assert.equal(CB_STATES.HALF_OPEN, 'half-open');
    assert.equal(DEFAULT_CB_OPTIONS.failureThreshold, 3);
    assert.equal(DEFAULT_CB_OPTIONS.maxEntries, 2048);
  });

  it('transitions closed -> open on consecutive failures with jittered exponential backoff, half-open single-probe, and recovery', () => {
    let now = 10_000;
    let rngVal = 0.5; // zero jitter offset (0.5 * 2 - 1 = 0)
    const cb = new CircuitBreaker({
      now: () => now,
      random: () => rngVal,
      failureThreshold: 3,
      baseOpenMs: 30_000,
      maxOpenMs: 120_000,
      jitterFraction: 0.25,
    });

    // Pure initial read never mutates map
    assert.equal(cb.size, 0);
    assert.deepEqual(cb.canServe('acct-1', 'claude-opus-4-6'), { allowed: true, state: 'closed' });
    assert.equal(cb.size, 0);

    // Excluded failure is ignored and does not create an entry or count
    const ign = cb.recordFailure('acct-1', 'claude-opus-4-6', { status: 400 });
    assert.deepEqual(ign, {
      tripped: false,
      counted: false,
      ignored: true,
      state: 'closed',
      reason: 'client-4xx',
      openUntil: null,
      tripCount: 0,
      consecutiveFailures: 0,
    });
    assert.equal(cb.size, 0);

    // 1st and 2nd tripping failures count without opening
    const f1 = cb.recordFailure('acct-1', 'claude-opus-4-6', { status: 502 });
    assert.equal(f1.tripped, false);
    assert.equal(f1.counted, true);
    assert.equal(f1.ignored, false);
    assert.equal(f1.state, 'closed');
    assert.equal(f1.consecutiveFailures, 1);

    const f2 = cb.recordFailure('acct-1', 'claude-opus-4-6', { status: 503 });
    assert.equal(f2.tripped, false);
    assert.equal(f2.counted, true);
    assert.equal(f2.consecutiveFailures, 2);

    // 3rd consecutive failure opens breaker for baseOpenMs = 30_000ms
    const f3 = cb.recordFailure('acct-1', 'claude-opus-4-6', { status: 500 });
    assert.equal(f3.tripped, true);
    assert.equal(f3.counted, true);
    assert.equal(f3.ignored, false);
    assert.equal(f3.state, 'open');
    assert.equal(f3.tripCount, 1);
    assert.equal(f3.openUntil, 40_000);

    // Model family isolation: sonnet on same account remains closed
    assert.deepEqual(cb.canServe('acct-1', 'claude-sonnet-4-6'), { allowed: true, state: 'closed' });
    assert.deepEqual(cb.canServe('acct-1', 'claude-opus-4-6'), {
      allowed: false,
      state: 'open',
      reason: 'circuit-breaker',
      remainingMs: 30_000,
    });

    // Late in-flight failure while already open counts but does not double-trip
    const fLate = cb.recordFailure('acct-1', 'claude-opus-4-6', { status: 504 });
    assert.equal(fLate.tripped, false);
    assert.equal(fLate.counted, true);
    assert.equal(fLate.state, 'open');
    assert.equal(fLate.tripCount, 1);

    // Cannot acquire probe while still open
    assert.equal(cb.tryAcquireProbe('acct-1', 'claude-opus-4-6').acquired, false);

    // Advance to openUntil -> half-open (inspect/canServe remain 100% pure!)
    now = 40_000;
    const viewHalf = cb.inspect('acct-1', 'claude-opus-4-6');
    assert.equal(viewHalf.state, 'half-open');
    assert.equal(viewHalf.probeInFlight, false);
    assert.equal(viewHalf.remainingMs, 0);
    assert.deepEqual(cb.canServe('acct-1', 'claude-opus-4-6'), {
      allowed: true,
      state: 'half-open',
      needsProbeLease: true,
    });

    // Acquire single half-open probe lease
    const lease1 = cb.tryAcquireProbe('acct-1', 'claude-opus-4-6');
    assert.equal(lease1.acquired, true);

    // Concurrent caller sees circuit-breaker-probe-busy so siblings serve traffic
    assert.deepEqual(cb.canServe('acct-1', 'claude-opus-4-6'), {
      allowed: false,
      state: 'half-open',
      reason: 'circuit-breaker-probe-busy',
    });
    assert.equal(cb.tryAcquireProbe('acct-1', 'claude-opus-4-6').acquired, false);

    // Non-tripping error during half-open releases probeInFlight without re-opening
    const nonTrip = cb.recordFailure('acct-1', 'claude-opus-4-6', { code: 'AGENTLB_CLIENT_GONE' });
    assert.equal(nonTrip.tripped, false);
    assert.equal(nonTrip.ignored, true);
    assert.equal(nonTrip.state, 'half-open');
    assert.equal(cb.inspect('acct-1', 'claude-opus-4-6').probeInFlight, false);

    // Re-acquire probe; idempotent release + stale lease protection
    const lease2 = cb.tryAcquireProbe('acct-1', 'claude-opus-4-6');
    assert.equal(lease2.acquired, true);
    lease1.release(); // stale release from lease1 MUST NOT free lease2!
    assert.equal(cb.inspect('acct-1', 'claude-opus-4-6').probeInFlight, true);
    lease2.release();
    lease2.release(); // idempotent
    assert.equal(cb.inspect('acct-1', 'claude-opus-4-6').probeInFlight, false);

    // Probe failure re-opens with doubled backoff (60_000ms) + max jitter (+25% = 75_000ms)
    rngVal = 1.0;
    const lease3 = cb.tryAcquireProbe('acct-1', 'claude-opus-4-6');
    assert.equal(lease3.acquired, true);
    const fProbe = cb.recordFailure('acct-1', 'claude-opus-4-6', { status: 529 });
    assert.equal(fProbe.tripped, true);
    assert.equal(fProbe.state, 'open');
    assert.equal(fProbe.tripCount, 2);
    assert.equal(fProbe.openUntil, 40_000 + 75_000);

    // Another half-open failure escalates to tripCount=3 (capped at maxOpenMs=120_000) with min jitter (-25% = 90_000ms)
    now = 115_000;
    rngVal = 0.0;
    const fProbe2 = cb.recordFailure('acct-1', 'claude-opus-4-6', { code: 'AGENTLB_HEADERS_TIMEOUT' });
    assert.equal(fProbe2.tripped, true);
    assert.equal(fProbe2.tripCount, 3);
    assert.equal(fProbe2.openUntil, 115_000 + 90_000);

    // Advance past openUntil and succeed -> closes & resets tripCount to 0
    now = 210_000;
    const closed = cb.recordSuccess('acct-1', 'claude-opus-4-6');
    assert.equal(closed.state, 'closed');
    assert.equal(closed.tripCount, 0);
    assert.equal(closed.consecutiveFailures, 0);
    assert.equal(closed.openUntil, null);
  });

  it('trips on sliding-window error rate even without reaching consecutive failureThreshold', () => {
    let now = 100_000;
    const cb = new CircuitBreaker({
      now: () => now,
      random: () => 0.5,
      failureThreshold: 5,
      windowMs: 60_000,
      minWindowSamples: 6,
      errorRateThreshold: 0.5,
    });

    // Old failures outside windowMs should be ignored
    cb.recordFailure('acct-w', 'sonnet', { status: 500 });
    cb.recordFailure('acct-w', 'sonnet', { status: 500 });
    now += 70_000; // advance past 60s window

    // Interleaved: S, F, S, F, S -> 5 samples (below minWindowSamples=6)
    cb.recordSuccess('acct-w', 'sonnet');
    cb.recordFailure('acct-w', 'sonnet', { status: 500 });
    cb.recordSuccess('acct-w', 'sonnet');
    cb.recordFailure('acct-w', 'sonnet', { status: 500 });
    cb.recordSuccess('acct-w', 'sonnet');
    assert.equal(cb.inspect('acct-w', 'sonnet').state, 'closed');

    // 6th sample is failure -> 3/6 = 0.5 >= 0.5 -> trips even though consecutiveFailures === 1!
    const res = cb.recordFailure('acct-w', 'sonnet', { status: 502 });
    assert.equal(res.tripped, true);
    assert.equal(res.state, 'open');
    assert.equal(res.consecutiveFailures, 1);

    // After recovery, old pre-trip failures must NOT immediately re-trip on 1st failure
    now += 35_000;
    cb.recordSuccess('acct-w', 'sonnet');
    const afterRecovery = cb.recordFailure('acct-w', 'sonnet', { status: 500 });
    assert.equal(afterRecovery.tripped, false);
    assert.equal(afterRecovery.state, 'closed');
  });

  it('supports statusForAccount, reset, forget, configure, maxEntries eviction, and low-cardinality modelFamily keys', () => {
    let now = 5000;
    const cb = new CircuitBreaker({
      now: () => now,
      random: () => 0.5,
      failureThreshold: 1,
      baseOpenMs: 10_000,
      maxEntries: 3,
    });

    // Arbitrary high-cardinality model strings collapse to 'other'
    cb.recordSuccess('acct-a', 'custom-attacker-model-001');
    cb.recordSuccess('acct-a', 'custom-attacker-model-002');
    assert.equal(cb.size, 1);

    // statusForAccount reports closed, half-open, and open cleanly without mutating
    cb.recordFailure('acct-a', 'claude-opus-4', { status: 500 }); // open until 15000
    const stOpen = cb.statusForAccount('acct-a', now);
    assert.equal(stOpen.state, 'open');
    assert.deepEqual(stOpen.openFamilies, ['opus']);
    assert.equal(stOpen.byFamily.opus.state, 'open');
    assert.equal(stOpen.byFamily.other.state, 'closed');

    const stHalf = cb.statusForAccount('acct-a', 15_000);
    assert.equal(stHalf.state, 'half-open');
    assert.deepEqual(stHalf.openFamilies, []);

    // Reset single family vs all families
    assert.equal(cb.reset('acct-a', 'opus'), 1);
    assert.equal(cb.reset('acct-a', 'opus'), 0);
    assert.equal(cb.statusForAccount('acct-a', now).state, 'closed');
    assert.equal(cb.reset('acct-a', '*'), 1);
    assert.equal(cb.size, 0);

    // maxEntries eviction prefers closed entries over open entries, then oldest
    cb.recordFailure('acct-open-1', 'opus', { status: 500 }); // open
    cb.recordSuccess('acct-closed', 'sonnet'); // closed
    cb.recordFailure('acct-open-2', 'haiku', { status: 500 }); // open
    assert.equal(cb.size, 3);

    // Adding a 4th evicts the closed entry, keeping both open breakers
    cb.recordFailure('acct-open-3', 'fable', { status: 500 });
    assert.equal(cb.size, 3);
    assert.equal(cb.inspect('acct-open-1', 'opus').state, 'open');
    assert.equal(cb.inspect('acct-open-2', 'haiku').state, 'open');
    assert.equal(cb.inspect('acct-open-3', 'fable').state, 'open');

    // Adding a 5th when all are open evicts oldest insertion ('acct-open-1')
    cb.recordFailure('acct-open-4', 'other', { status: 500 });
    assert.equal(cb.size, 3);
    assert.equal(cb.inspect('acct-open-1', 'opus').state, 'closed');

    // configure updates options & clamps maxOpenMs >= baseOpenMs & enforces smaller maxEntries
    cb.configure(null);
    cb.configure({
      failureThreshold: 2,
      windowMs: 30_000,
      minWindowSamples: 4,
      errorRateThreshold: 0.6,
      baseOpenMs: 50_000,
      maxOpenMs: 10_000, // clamped up to 50_000
      jitterFraction: 0.1,
      maxEntries: 2,
    });
    assert.equal(cb.opts.maxOpenMs, 50_000);
    assert.equal(cb.size, 2);

    // forget removes all families for an account, empty key normalizes to 'unknown'
    cb.recordSuccess('', 'opus');
    assert.equal(cb.forget(''), 1);
    assert.equal(cb.reset('acct-open-4'), 1);
  });
});

describe('LatencyTracker O(1)-memory Float64Array ring & bounded penalties (ROUTE-02)', () => {
  it('exposes frozen DEFAULT_LATENCY_OPTIONS and validates observations', () => {
    assert.ok(Object.isFrozen(DEFAULT_LATENCY_OPTIONS));
    assert.equal(DEFAULT_LATENCY_OPTIONS.windowSize, 64);
    assert.equal(DEFAULT_LATENCY_OPTIONS.minLatencyPenalty, 0.20);

    const lt = new LatencyTracker();
    assert.equal(lt.observeLatency('a1', 'opus', NaN), false);
    assert.equal(lt.observeLatency('a1', 'opus', Infinity), false);
    assert.equal(lt.observeLatency('a1', 'opus', -5), false);
    assert.equal(lt.observeLatency('a1', 'opus', '100'), false);
    assert.equal(lt.size, 0);

    // Pure stats read on unknown account does not allocate entries
    assert.deepEqual(lt.stats('a1', 'opus'), {
      samples: 0,
      ewmaTtftMs: null,
      p50TtftMs: null,
      p95TtftMs: null,
      errorRate: 0,
      stale: false,
      lastAt: null,
    });
    assert.equal(lt.size, 0);
  });

  it('computes exact EWMA, p50, p95 and handles circular wraparound beyond windowSize', () => {
    let now = 1000;
    const lt = new LatencyTracker({
      now: () => now,
      windowSize: 64,
      ewmaAlpha: 0.5,
      minSamples: 3,
    });

    // Odd count (3 samples): [100, 300, 200] -> sorted [100, 200, 300] -> p50=200, p95=300
    lt.observeLatency('a1', 'claude-sonnet-4', 100, now);
    lt.observeLatency('a1', 'claude-sonnet-4', 300, now + 10);
    lt.observeLatency('a1', 'claude-sonnet-4', 200, now + 20);
    const st3 = lt.stats('a1', 'sonnet', now + 20);
    assert.equal(st3.samples, 3);
    assert.equal(st3.p50TtftMs, 200);
    assert.equal(st3.p95TtftMs, 300);
    // EWMA: 100 -> 0.5*100+0.5*300 = 200 -> 0.5*200+0.5*200 = 200
    assert.equal(st3.ewmaTtftMs, 200);

    // Even count (4 samples): [100, 300, 200, 400] -> p50 = (200+300)/2 = 250, p95 = 400
    lt.observeLatency('a1', 'sonnet', 400, now + 30);
    const st4 = lt.stats('a1', 'sonnet', now + 30);
    assert.equal(st4.samples, 4);
    assert.equal(st4.p50TtftMs, 250);
    assert.equal(st4.p95TtftMs, 400);

    // Push 100 samples (wrapping 64-slot Float64Array & Uint8Array rings completely!)
    // First push 10 errors so error ring wraps too
    for (let i = 0; i < 10; i++) lt.observeError('a2', 'opus', now + i);
    for (let i = 1; i <= 100; i++) lt.observeLatency('a2', 'opus', i * 10, now + 100 + i);
    // Last 64 samples are 370..1000 (step 10), errorRing has 64 zeroes (all 10 errors evicted!)
    const stWrap = lt.stats('a2', 'opus', now + 200);
    assert.equal(stWrap.samples, 64);
    assert.equal(stWrap.errorRate, 0);
    // Median of 370..1000 (64 elements: 32nd=680, 33rd=690) -> 685
    assert.equal(stWrap.p50TtftMs, 685);
    // p95 index = ceil(64 * 0.95) - 1 = ceil(60.8) - 1 = 60 -> 370 + 60*10 = 970
    assert.equal(stWrap.p95TtftMs, 970);
  });

  it('keeps cold-start, stale, and uniformly slow thinking peers neutral while bounding degraded peers >= 0.20', () => {
    let now = 10_000;
    const lt = new LatencyTracker({
      now: () => now,
      minSamples: 3,
      latencyWeight: 0.25,
      errorRateWeight: 2.0,
      minLatencyPenalty: 0.20,
      baselineFloorMs: 250,
      defaultBaselineMs: 2000,
      staleAfterMs: 60_000,
    });

    // Empty peers fall back to defaultBaselineMs
    assert.equal(lt.peerBaselineMs(['p1', 'p2'], 'opus', now), 2000);
    assert.equal(lt.peerBaselineMs(null, 'opus', now), 2000);

    // Cold-start (< 3 samples) receives neutral 1.0
    lt.observeLatency('p1', 'opus', 8000, now);
    lt.observeLatency('p1', 'opus', 8000, now);
    const cold = lt.penaltyFor('p1', 'opus', { baselineMs: 1000, now });
    assert.equal(cold.penalty, 1.0);
    assert.equal(cold.coldStart, true);
    assert.equal(cold.stale, false);

    // Uniformly slow extended-thinking peers (all ~6000ms) incur zero false penalty
    for (const key of ['think-1', 'think-2', 'think-3']) {
      for (let i = 0; i < 4; i++) lt.observeLatency(key, 'opus', 6000, now);
    }
    const thinkBaseline = lt.peerBaselineMs(['think-1', 'think-2', 'think-3'], 'opus', now);
    assert.equal(thinkBaseline, 6000);
    assert.equal(lt.penaltyFor('think-1', 'opus', { baselineMs: thinkBaseline, now }).penalty, 1.0);

    // Even peer count median baseline: [1000, 3000] -> 2000
    for (let i = 0; i < 4; i++) {
      lt.observeLatency('fast', 'sonnet', 1000, now);
      lt.observeLatency('slow', 'sonnet', 3000, now);
    }
    assert.equal(lt.peerBaselineMs(['fast', 'slow'], 'sonnet', now), 2000);

    // Degraded peer with huge TTFT + high error rate is bounded to minLatencyPenalty (0.20)
    for (let i = 0; i < 5; i++) lt.observeLatency('bad', 'sonnet', 30_000, now);
    for (let i = 0; i < 5; i++) lt.observeError('bad', 'sonnet', now);
    const pBad = lt.penaltyFor('bad', 'sonnet', { baselineMs: 1000, now });
    assert.equal(pBad.coldStart, false);
    assert.equal(pBad.stale, false);
    assert.equal(pBad.penalty, 0.20);
    assert.equal(pBad.errorRate, 0.5);

    // Smooth partial penalty check & latencyWeight override (0 disables TTFT component)
    const pSlow = lt.penaltyFor('slow', 'sonnet', { baselineMs: 1000, now });
    // effectiveTtftMs=3000, excessRatio=(3000-1000)/1000=2, ttftFactor=1/(1+0.25*2)=2/3
    assert.ok(Math.abs(pSlow.penalty - (2 / 3)) < 1e-12);
    assert.equal(lt.penaltyFor('slow', 'sonnet', { baselineMs: 1000, latencyWeight: 0, now }).penalty, 1.0);

    // Stale recovery after staleAfterMs -> penalty resets to 1.0 and peerBaseline skips stale peers
    const future = now + 60_001;
    const pStale = lt.penaltyFor('bad', 'sonnet', { baselineMs: 1000, now: future });
    assert.equal(pStale.penalty, 1.0);
    assert.equal(pStale.stale, true);
    assert.equal(lt.peerBaselineMs(['fast', 'slow', 'bad'], 'sonnet', future), 2000);
  });

  it('supports accountSummary, forget, configure, and stale-first maxEntries eviction', () => {
    let now = 1000;
    const lt = new LatencyTracker({
      now: () => now,
      windowSize: 8,
      staleAfterMs: 5000,
      maxEntries: 2,
    });

    // Empty account summary
    assert.deepEqual(lt.accountSummary('none', now), {
      ttftP50Ms: null,
      ttftP95Ms: null,
      ewmaTtftMs: null,
      errorRate: 0,
      byFamily: {},
    });

    // Multi-family account summary
    lt.observeLatency('a1', 'opus', 1000, now);
    lt.observeLatency('a1', 'opus', 1000, now);
    lt.observeLatency('a1', 'sonnet', 400, now);
    lt.observeError('a1', 'sonnet', now);
    const sum = lt.accountSummary('a1', now);
    // Weighted p50 = (1000*2 + 400*1) / 3 = 800
    assert.equal(sum.ttftP50Ms, 800);
    assert.equal(sum.ttftP95Ms, 800);
    assert.equal(sum.ewmaTtftMs, 800);
    // 1 error out of 4 total errorRing observations (2 opus ok + 1 sonnet ok + 1 sonnet err)
    assert.equal(sum.errorRate, 0.25);
    assert.ok(sum.byFamily.opus);
    assert.ok(sum.byFamily.sonnet);

    // When all entries become stale, aggregate top-level metrics return null/0 while byFamily keeps stale flags
    const staleSum = lt.accountSummary('a1', now + 10_000);
    assert.equal(staleSum.ttftP50Ms, null);
    assert.equal(staleSum.errorRate, 0);
    assert.equal(staleSum.byFamily.opus.stale, true);

    // Eviction prefers stale entries first, then oldest
    now = 20_000; // both a1 entries are stale
    lt.observeLatency('fresh-1', 'haiku', 100, now);
    assert.equal(lt.size, 2);
    lt.observeLatency('fresh-2', 'haiku', 200, now);
    assert.equal(lt.size, 2);
    assert.equal(lt.stats('fresh-1', 'haiku', now).samples, 1);
    assert.equal(lt.stats('fresh-2', 'haiku', now).samples, 1);

    // All fresh -> evicts oldest ('fresh-1')
    lt.observeLatency('fresh-3', 'haiku', 300, now);
    assert.equal(lt.size, 2);
    assert.equal(lt.stats('fresh-1', 'haiku', now).samples, 0);

    // configure updates all fields, grows scratch buffer when windowSize increases, and enforces maxEntries
    lt.configure(null);
    lt.configure({
      windowSize: 16,
      ewmaAlpha: 0.3,
      minSamples: 2,
      latencyWeight: 0.5,
      errorRateWeight: 1.5,
      minLatencyPenalty: 0.25,
      baselineFloorMs: 100,
      defaultBaselineMs: 1500,
      staleAfterMs: 30_000,
      maxEntries: 1,
    });
    assert.equal(lt.size, 1);
    assert.equal(lt.opts.windowSize, 16);
    assert.equal(lt.forget('fresh-3'), 1);
    assert.equal(lt.forget(''), 0);
    assert.equal(lt.size, 0);
  });
});

describe('adaptive-distribution latencyWeight validation & latencyPenalty scoring (ROUTE-02)', () => {
  it('validates adaptiveDistribution.latencyWeight within [0, 5]', () => {
    assert.equal(ADAPTIVE_DEFAULTS.latencyWeight, 0.25);
    assert.deepEqual(validateAdaptiveConfig({ latencyWeight: 0 }), { latencyWeight: 0 });
    assert.deepEqual(validateAdaptiveConfig({ latencyWeight: 5 }), { latencyWeight: 5 });
    assert.deepEqual(validateAdaptiveConfig({ latencyWeight: 0.75 }), { latencyWeight: 0.75 });

    assert.throws(() => validateAdaptiveConfig({ latencyWeight: -0.01 }), /adaptiveDistribution\.latencyWeight.*\[0, 5\]/);
    assert.throws(() => validateAdaptiveConfig({ latencyWeight: 5.01 }), /adaptiveDistribution\.latencyWeight.*\[0, 5\]/);
    assert.throws(() => validateAdaptiveConfig({ latencyWeight: NaN }), /adaptiveDistribution\.latencyWeight.*finite number/);
    assert.throws(() => validateAdaptiveConfig({ latencyWeight: Infinity }), /adaptiveDistribution\.latencyWeight.*finite number/);
    assert.throws(() => validateAdaptiveConfig({ latencyWeight: '0.25' }), /adaptiveDistribution\.latencyWeight.*finite number/);
  });

  it('applies bounded latencyPenalty in scoreCandidate while staying 100% backward-compatible when omitted', () => {
    const baseCandidate = {
      utilization: 0.5,
      threshold: 0.9,
      capacity: 1,
      reserve: 0.1,
      load: 2,
      concCap: 6,
      maxRemaining: 0.8,
    };

    const baseline = scoreCandidate(baseCandidate);
    assert.equal(baseline.latencyPenalty, 1);

    // Invalid / non-positive latencyPenalty falls back to 1
    assert.equal(scoreCandidate({ ...baseCandidate, latencyPenalty: undefined }).score, baseline.score);
    assert.equal(scoreCandidate({ ...baseCandidate, latencyPenalty: NaN }).score, baseline.score);
    assert.equal(scoreCandidate({ ...baseCandidate, latencyPenalty: 0 }).score, baseline.score);
    assert.equal(scoreCandidate({ ...baseCandidate, latencyPenalty: -0.5 }).score, baseline.score);

    // Valid latencyPenalty scales score proportionally
    const penalized = scoreCandidate({ ...baseCandidate, latencyPenalty: 0.5 });
    assert.equal(penalized.latencyPenalty, 0.5);
    assert.ok(Math.abs(penalized.score - baseline.score * 0.5) < 1e-12);

    // Extreme values are clamped to [0.01, 1]
    const clampedLo = scoreCandidate({ ...baseCandidate, latencyPenalty: 0.0001 });
    assert.equal(clampedLo.latencyPenalty, 0.01);
    assert.ok(Math.abs(clampedLo.score - baseline.score * 0.01) < 1e-12);

    const clampedHi = scoreCandidate({ ...baseCandidate, latencyPenalty: 2.5 });
    assert.equal(clampedHi.latencyPenalty, 1);
    assert.equal(clampedHi.score, baseline.score);
  });
});
