import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearRemovedAccountIds,
  configIndexFor,
  managerAccountFor,
  markAccountRemoved,
  mergeAccountsForSave,
  removedAccountIds,
  syncRefreshedTokens,
} from '../src/account-pairing.js';
import {
  ADAPTIVE_DEFAULTS,
  BurnRateLearner,
  ConcurrencyLearner,
  scoreCandidate,
  validateAdaptiveConfig,
} from '../src/adaptive-distribution.js';

describe('account-pairing lookup, removal tracking & merge safety', () => {
  it('managerAccountFor and configIndexFor pair strictly by id and refuse missing ids', () => {
    const configAccounts = [
      { name: 'no-id' },
      { id: 'a1', name: 'first' },
      { id: 'a2', name: 'second' },
    ];
    const managerAccounts = [
      { id: 'a2', credential: 'tok-2' },
      { name: 'mgr-no-id' },
      { id: 'a99', credential: 'tok-99' },
    ];

    assert.equal(managerAccountFor(managerAccounts, null), null);
    assert.equal(managerAccountFor(managerAccounts, { name: 'no-id' }), null);
    assert.equal(managerAccountFor(managerAccounts, { id: 'a1' }), null);
    assert.equal(managerAccountFor(managerAccounts, { id: 'a2' }), managerAccounts[0]);

    assert.equal(configIndexFor(configAccounts, managerAccounts, 0), 2);
    assert.equal(configIndexFor(configAccounts, managerAccounts, 1), -1);
    assert.equal(configIndexFor(configAccounts, managerAccounts, 2), -1);
    assert.equal(configIndexFor(configAccounts, managerAccounts, 99), -1);
  });

  it('markAccountRemoved, removedAccountIds, and clearRemovedAccountIds keep state non-enumerable', () => {
    assert.equal(removedAccountIds(null).size, 0);
    assert.equal(removedAccountIds({}).size, 0);
    markAccountRemoved(null, 'id-1');
    clearRemovedAccountIds(null);

    const cfg = { accounts: [] };
    markAccountRemoved(cfg, '');
    assert.equal(removedAccountIds(cfg).size, 0);

    markAccountRemoved(cfg, 'del-1');
    markAccountRemoved(cfg, 'del-2');
    assert.deepEqual([...removedAccountIds(cfg)], ['del-1', 'del-2']);
    assert.equal(JSON.stringify(cfg), '{"accounts":[]}');
    assert.deepEqual(Object.keys(cfg), ['accounts']);

    clearRemovedAccountIds(cfg);
    assert.equal(removedAccountIds(cfg).size, 0);
  });

  it('mergeAccountsForSave respects inline-token ownership, 4-pass claiming, removals, and concurrent disk rows', () => {
    // Non-array diskAccounts handled safely
    const noDisk = mergeAccountsForSave(
      [{ id: 'o1', type: 'oauth', name: 'O1', accessToken: 'old' }],
      [{ id: 'o1', credential: 'fresh', refreshToken: 'rt-new', expiresAt: 999 }],
      null,
    );
    assert.equal(noDisk.length, 1);
    assert.equal(noDisk[0].accessToken, 'fresh');
    assert.equal(noDisk[0].refreshToken, 'rt-new');
    assert.equal(noDisk[0].expiresAt, 999);

    // Inline oauth updates tokens; apikey & importFrom MUST NOT materialize accessToken
    const configAccounts = [
      { id: 'c-oauth', type: 'oauth', name: 'Inline', accessToken: 'old' },
      { id: 'c-key', type: 'apikey', name: 'ApiKey', apiKey: 'sk-1' },
      { id: 'c-imp', type: 'oauth', name: 'Imported', importFrom: '~/.claude/.credentials.json' },
      { id: 'c-uuid-org', type: 'oauth', name: 'SharedName', accountUuid: 'u-1', orgUuid: 'org-A' },
      { id: 'c-uuid-only', type: 'oauth', name: 'UuidOnly', accountUuid: 'u-2' },
      { id: 'c-name-only', type: 'oauth', name: 'SurvivorName' },
    ];
    const managerAccounts = [
      { id: 'c-oauth', credential: 'live-at', refreshToken: 'live-rt', expiresAt: 5000 },
      { id: 'c-key', credential: 'sk-1' },
      { id: 'c-imp', credential: 'imported-at', refreshToken: 'imported-rt', expiresAt: 6000 },
    ];
    const diskAccounts = [
      // Pass 1: exact id
      { id: 'c-oauth', extraDiskField: 'kept-1' },
      // Pass 2: same accountUuid + same orgUuid (must beat org-B row!)
      { id: 'old-id-orgB', accountUuid: 'u-1', orgUuid: 'org-B', marker: 'wrong-org' },
      { id: 'old-id-orgA', accountUuid: 'u-1', orgUuid: 'org-A', marker: 'right-org' },
      // Pass 3: accountUuid alone (org omitted on config side)
      { id: 'old-id-u2', accountUuid: 'u-2', orgUuid: 'org-X', marker: 'uuid-match' },
      // Removed namesake row — MUST NOT be claimed by SurvivorName nor resurrected!
      { id: 'deleted-id', name: 'SurvivorName', importFrom: '/deleted/creds.json' },
      // Pass 4: display name match for SurvivorName
      { id: 'old-survivor-id', name: 'SurvivorName', marker: 'survivor-disk' },
      // Concurrent disk-only row added by another process (has id, not removed) -> carried over
      { id: 'concurrent-new', type: 'oauth', name: 'AddedElsewhere' },
      // Disk-only row without id -> skipped
      { type: 'oauth', name: 'IdlessOrphan' },
      // Duplicate of already-kept id -> not duplicated
      { id: 'c-key', name: 'DuplicateKeyRow' },
    ];
    const removed = new Set(['deleted-id']);

    const merged = mergeAccountsForSave(configAccounts, managerAccounts, diskAccounts, removed);

    // Inline oauth updated & kept disk-only field
    const mOauth = merged.find((a) => a.id === 'c-oauth');
    assert.equal(mOauth.accessToken, 'live-at');
    assert.equal(mOauth.extraDiskField, 'kept-1');

    // API key did NOT materialize accessToken
    const mKey = merged.find((a) => a.id === 'c-key');
    assert.equal(mKey.apiKey, 'sk-1');
    assert.ok(!('accessToken' in mKey));

    // importFrom did NOT materialize accessToken
    const mImp = merged.find((a) => a.id === 'c-imp');
    assert.equal(mImp.importFrom, '~/.claude/.credentials.json');
    assert.ok(!('accessToken' in mImp));

    // Pass 2 claimed org-A, not org-B
    const mOrg = merged.find((a) => a.id === 'c-uuid-org');
    assert.equal(mOrg.marker, 'right-org');

    // Pass 3 claimed u-2
    const mU2 = merged.find((a) => a.id === 'c-uuid-only');
    assert.equal(mU2.marker, 'uuid-match');

    // Pass 4 claimed surviving namesake and skipped deleted namesake
    const mSurv = merged.find((a) => a.id === 'c-name-only');
    assert.equal(mSurv.marker, 'survivor-disk');
    assert.ok(!('importFrom' in mSurv));

    // Deleted row was NOT resurrected
    assert.equal(merged.find((a) => a.id === 'deleted-id'), undefined);

    // Concurrent disk-only row carried over, idless row skipped
    assert.ok(merged.find((a) => a.id === 'concurrent-new'));
    assert.equal(merged.find((a) => a.name === 'IdlessOrphan'), undefined);
    // Unclaimed org-B row also carried over (has id, not removed)
    assert.ok(merged.find((a) => a.id === 'old-id-orgB'));
  });

  it('syncRefreshedTokens updates matching config entry and leaves unmatched untouched', () => {
    const configAccounts = [
      { id: 'a1', accessToken: 'old-1', refreshToken: 'r1', expiresAt: 100 },
      { id: 'a2', accessToken: 'old-2', refreshToken: 'r2', expiresAt: 200 },
    ];
    const managerAccounts = [
      { id: 'a2' },
      { id: 'missing' },
    ];

    const idx = syncRefreshedTokens(configAccounts, managerAccounts, 0, {
      accessToken: 'new-2',
      refreshToken: 'r2-new',
      expiresAt: 999,
    });
    assert.equal(idx, 1);
    assert.equal(configAccounts[1].accessToken, 'new-2');
    assert.equal(configAccounts[1].refreshToken, 'r2-new');
    assert.equal(configAccounts[1].expiresAt, 999);
    assert.equal(configAccounts[0].accessToken, 'old-1');

    const miss = syncRefreshedTokens(configAccounts, managerAccounts, 1, {
      accessToken: 'nope',
      refreshToken: 'nope',
      expiresAt: 0,
    });
    assert.equal(miss, -1);
    assert.equal(configAccounts[0].accessToken, 'old-1');
  });
});

describe('adaptive-distribution config validation, learners & scoring', () => {
  it('validateAdaptiveConfig rejects bad types, unknown keys, non-finite numbers, and every out-of-range constraint', () => {
    assert.deepEqual(validateAdaptiveConfig(null), {});
    assert.deepEqual(validateAdaptiveConfig(undefined), {});

    assert.throws(() => validateAdaptiveConfig('bad'), /must be an object/);
    assert.throws(() => validateAdaptiveConfig([]), /must be an object/);
    assert.throws(() => validateAdaptiveConfig({ unknownKey: 1 }), /is not a setting/);
    assert.throws(() => validateAdaptiveConfig({ burnAlpha: '0.5' }), /must be a finite number, got "0.5"/);
    assert.throws(() => validateAdaptiveConfig({ burnAlpha: NaN }), /must be a finite number, got NaN/);
    assert.throws(() => validateAdaptiveConfig({ burnAlpha: Infinity }), /must be a finite number/);

    // Range checks
    assert.throws(() => validateAdaptiveConfig({ maxSampleAgeMs: 0 }), /must be > 0/);
    assert.throws(() => validateAdaptiveConfig({ burnWindowMs: -5 }), /must be > 0/);
    assert.throws(() => validateAdaptiveConfig({ burnAlpha: 0 }), /must be in \(0, 1\]/);
    assert.throws(() => validateAdaptiveConfig({ concGrowth: 1.2 }), /must be in \(0, 1\]/);
    assert.throws(() => validateAdaptiveConfig({ minReserve: -0.01 }), /must be a fraction in \[0, 1\]/);
    assert.throws(() => validateAdaptiveConfig({ maxReserve: 1.5 }), /must be a fraction in \[0, 1\]/);
    assert.throws(() => validateAdaptiveConfig({ minReserve: 0.3, maxReserve: 0.2 }), /must not exceed maxReserve/);
    assert.throws(() => validateAdaptiveConfig({ initialBurnRate: -1 }), /must be >= 0/);
    assert.throws(() => validateAdaptiveConfig({ minConcCap: 10, maxConcCap: 5 }), /must not exceed maxConcCap/);
    assert.throws(() => validateAdaptiveConfig({ minConcCap: 4, maxConcCap: 10, initialConcCap: 2 }), /must lie within/);
    assert.throws(() => validateAdaptiveConfig({ minConcCap: 4, maxConcCap: 10, initialConcCap: 12 }), /must lie within/);
    assert.throws(() => validateAdaptiveConfig({ maxBurnBoost: 0.5 }), /must be >= 1/);

    const valid = validateAdaptiveConfig({
      burnAlpha: 0.4,
      minReserve: 0.02,
      maxReserve: 0.15,
      initialConcCap: 8,
      maxBurnBoost: 3,
    });
    assert.deepEqual(valid, {
      burnAlpha: 0.4,
      minReserve: 0.02,
      maxReserve: 0.15,
      initialConcCap: 8,
      maxBurnBoost: 3,
    });
  });

  it('BurnRateLearner handles EWMA updates, flat stretches, resets, stale gaps, reserve clamping, remap, export & restore', () => {
    const learner = new BurnRateLearner({
      burnWindowMs: 1000,
      maxSampleAgeMs: 5000,
      lookaheadMs: 10_000,
      burnAlpha: 0.5,
      minReserve: 0.02,
      maxReserve: 0.25,
      initialBurnRate: 0.00001,
    });

    // Non-finite ignored; initial fallback
    learner.observeUtilization(0, '7d', NaN, 1000);
    assert.equal(learner.burnRate(0, '7d'), 0.00001);
    assert.equal(learner.reserve(0, '7d'), 0.1);

    // Anchor at t=1000, u=0.10
    learner.observeUtilization(0, '7d', 0.10, 1000);
    // Sub-window reading keeps anchor open
    learner.observeUtilization(0, '7d', 0.12, 1500);
    assert.equal(learner.burnRate(0, '7d'), 0.00001);

    // Window closes at t=2000 (elapsed 1000ms, moved 0.05 -> rate 0.00005)
    learner.observeUtilization(0, '7d', 0.15, 2000);
    assert.ok(Math.abs(learner.burnRate(0, '7d') - 0.00005) < 1e-12);
    // Projected = 0.00005 * 10000 = 0.50 -> clamped to maxReserve 0.25
    assert.equal(learner.reserve(0, '7d'), 0.25);

    // Flat stretch over next 1000ms (moved === 0 -> EWMA with 0 halves rate)
    learner.observeUtilization(0, '7d', 0.15, 3000);
    assert.ok(Math.abs(learner.burnRate(0, '7d') - 0.000025) < 1e-12);

    // Drop (window reset) restarts anchor without altering burnRate
    learner.observeUtilization(0, '7d', 0.02, 3500);
    assert.ok(Math.abs(learner.burnRate(0, '7d') - 0.000025) < 1e-12);

    // Stale gap (> maxSampleAgeMs) restarts anchor
    learner.observeUtilization(0, '7d', 0.05, 20_000);
    assert.ok(Math.abs(learner.burnRate(0, '7d') - 0.000025) < 1e-12);

    // Low burn rate clamps to minReserve
    learner.observeUtilization(1, '7d', 0.1, 1000);
    learner.observeUtilization(1, '7d', 0.1, 2000); // rate = 0
    assert.equal(learner.reserve(1, '7d'), 0.02);

    // Export, forget, remap, restore (including future timestamp clamping & invalid shapes)
    const exported = learner.export(0);
    assert.ok(exported['7d']);
    learner.forget(1);
    assert.deepEqual(learner.export(1), {});

    learner.remapAccounts((idx) => (idx === 0 ? 5 : null));
    assert.ok(learner.export(5)['7d']);
    assert.deepEqual(learner.export(0), {});

    const fresh = new BurnRateLearner();
    fresh.restore(2, null);
    fresh.restore(2, []);
    fresh.restore(2, {
      '': { burnRate: 1 },
      bad: 'not-obj',
      arr: [],
      '7d': { burnRate: 0.001, lastU: 'bad', burnAnchorU: 0.2, lastAt: 999_999, burnAnchorAt: 888_888 },
    }, 50_000);
    const restored = fresh.export(2)['7d'];
    assert.equal(restored.burnRate, 0.001);
    assert.equal(restored.lastU, null);
    assert.equal(restored.lastAt, 50_000);
    assert.equal(restored.burnAnchorAt, 50_000);
  });

  it('ConcurrencyLearner handles AIMD backoff, growth, clamping, forget, remap, export & restore', () => {
    const cl = new ConcurrencyLearner({
      initialConcCap: 6,
      minConcCap: 1,
      maxConcCap: 10,
      concBackoff: 0.5,
      concBackoffTo: 0.5,
      concGrowth: 0.5,
    });

    assert.equal(cl.cap(0), 6);
    assert.equal(cl.export(0), null);

    // Invalid loads ignored
    cl.noteThrottled(0, 0);
    cl.noteThrottled(0, NaN);
    cl.noteSuccess(0, -1);
    assert.equal(cl.cap(0), 6);

    // Throttle at load=4 -> target=2 -> ewma(6, 2, 0.5) = 4
    cl.noteThrottled(0, 4);
    assert.equal(cl.cap(0), 4);

    // Throttle at huge load=20 -> target=10 > cap(4) -> MUST NOT increase!
    cl.noteThrottled(0, 20);
    assert.equal(cl.cap(0), 4);

    // Success below cap (load=2 < 4) ignored
    cl.noteSuccess(0, 2);
    assert.equal(cl.cap(0), 4);

    // Success at cap (load=4 >= 4) -> ewma(4, 5, 0.5) = 4.5
    cl.noteSuccess(0, 4);
    assert.equal(cl.cap(0), 4.5);

    // Export, remap, forget, restore with clamping
    assert.equal(cl.export(0), 4.5);
    cl.remapAccounts((i) => (i === 0 ? 3 : null));
    assert.equal(cl.export(3), 4.5);
    assert.equal(cl.export(0), null);

    cl.forget(3);
    assert.equal(cl.export(3), null);

    cl.restore(1, NaN);
    assert.equal(cl.export(1), null);
    cl.restore(1, 999);
    assert.equal(cl.cap(1), 10);
    cl.restore(2, 0.1);
    assert.equal(cl.cap(2), 1);
  });

  it('scoreCandidate computes burn, squared taper, speed, and handles edge cases', () => {
    // Unknown utilization treated as 0, null capacity falls back to head
    const s1 = scoreCandidate({
      utilization: null,
      threshold: 0.9,
      capacity: null,
      reserve: 0.1,
      load: 2,
      concCap: 6,
      maxRemaining: 0.9,
    });
    assert.equal(s1.head, 0.9);
    assert.equal(s1.remaining, 0.9);
    assert.equal(s1.burn, 1);
    assert.equal(s1.taper, 1);
    assert.equal(s1.speed, 6 / 8);
    assert.equal(s1.score, 6 / 8);

    // Inside reserve: squared taper + capped burn boost + weighted capacity
    const s2 = scoreCandidate({
      utilization: 0.85,
      threshold: 0.90,
      capacity: 5,
      reserve: 0.10,
      load: 0,
      concCap: 4,
      maxRemaining: 4.5,
    });
    assert.ok(Math.abs(s2.head - 0.05) < 1e-12);
    assert.ok(Math.abs(s2.remaining - 0.25) < 1e-12);
    assert.equal(s2.burn, ADAPTIVE_DEFAULTS.maxBurnBoost);
    assert.ok(Math.abs(s2.taper - 0.25) < 1e-12); // (0.05 / 0.10)^2 = 0.25
    assert.equal(s2.speed, 1);
    assert.ok(Math.abs(s2.score - 1.0) < 1e-12);

    // Edge cases: maxRemaining === 0, reserve === 0, concCap <= 0, at threshold
    const sZero = scoreCandidate({
      utilization: 0.95,
      threshold: 0.90,
      capacity: 1,
      reserve: 0,
      load: 1,
      concCap: 0,
      maxRemaining: 0,
    });
    assert.equal(sZero.head, 0);
    assert.equal(sZero.burn, ADAPTIVE_DEFAULTS.maxBurnBoost);
    assert.equal(sZero.taper, 0);
    assert.equal(sZero.speed, 0.5); // concCap fallback 1 -> 1 / (1 + 1)
    assert.equal(sZero.score, 0);

    // reserve === 0 with positive headroom -> taper === 1
    const sNoRes = scoreCandidate({
      utilization: 0.5,
      threshold: 0.9,
      capacity: 1,
      reserve: 0,
      load: 0,
      concCap: 2,
      maxRemaining: 0.8,
    });
    assert.equal(sNoRes.taper, 1);
    assert.equal(sNoRes.burn, 2);
  });
});
