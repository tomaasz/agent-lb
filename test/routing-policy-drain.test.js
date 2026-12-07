import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  SlidingWindowRpmLimiter,
  validateRoutesTable,
  validateClientRoutingPolicy,
  validateAccountModelMap,
  validateDrainConfig,
  validateCircuitBreakerConfig,
  validateRoutingPolicies,
  resolveEffectivePolicy,
} from '../src/routing-policy.js';
import {
  DEFAULT_AUTO_DRAIN_MARGIN,
  AccountDrainManager,
} from '../src/account-drain.js';
import {
  validateSubstitutionPolicy,
  substitutedModel,
  substitutionAllowed,
  effectiveSubstitutionPolicy,
} from '../src/model-substitution.js';
import {
  evaluateFairShare,
  FairShareController,
} from '../src/fair-share.js';

describe('model-substitution.js AGY isolation and layered policy resolution', () => {
  it('validates valid policies and rejects malformed, polluted, duplicate, or AGY rules', () => {
    assert.doesNotThrow(() => validateSubstitutionPolicy(null));
    assert.doesNotThrow(() => validateSubstitutionPolicy(undefined));
    assert.doesNotThrow(() => validateSubstitutionPolicy({ mode: 'legacy', rules: [] }));
    assert.doesNotThrow(() => validateSubstitutionPolicy({
      mode: 'explicit',
      rules: [
        { fromModel: 'claude-sonnet-4-5', toProvider: 'codex', toModel: 'gpt-5' },
      ],
    }));

    assert.throws(() => validateSubstitutionPolicy('legacy'), /plain object/);
    assert.throws(() => validateSubstitutionPolicy([]), /plain object/);
    assert.throws(
      () => validateSubstitutionPolicy(JSON.parse('{"mode":"explicit","__proto__":{"polluted":true}}')),
      /plain object/,
    );
    assert.throws(() => validateSubstitutionPolicy({ mode: 'invalid' }), /legacy or explicit/);
    assert.throws(() => validateSubstitutionPolicy({ mode: 'explicit', rules: 'bad' }), /array/);
    assert.throws(() => validateSubstitutionPolicy({ mode: 'explicit', rules: [null] }), /invalid fallbackPolicy rule/);
    assert.throws(
      () => validateSubstitutionPolicy({
        mode: 'explicit',
        rules: [JSON.parse('{"fromModel":"claude-sonnet-4-5","toProvider":"codex","toModel":"gpt-5","__proto__":{}}')],
      }),
      /invalid fallbackPolicy rule/,
    );
    assert.throws(
      () => validateSubstitutionPolicy({
        mode: 'explicit',
        rules: [{ fromModel: ' ', toProvider: 'codex', toModel: 'gpt-5' }],
      }),
      /invalid fallbackPolicy rule/,
    );
    assert.throws(
      () => validateSubstitutionPolicy({
        mode: 'explicit',
        rules: [{ fromModel: 'claude-sonnet-4-5', toProvider: 'agy', toModel: 'gemini-2.5-pro' }],
      }),
      /invalid fallbackPolicy rule/,
    );
    assert.throws(
      () => validateSubstitutionPolicy({
        mode: 'explicit',
        rules: [
          { fromModel: 'claude-sonnet-4-5', toProvider: 'codex', toModel: 'gpt-5' },
          { fromModel: 'claude-sonnet-4-5', toProvider: 'codex', toModel: 'gpt-5.1' },
        ],
      }),
      /duplicate/,
    );

    // AGY/Gemini rules MUST be rejected fail-closed
    for (const agyModel of ['gemini-2.5-pro', 'gemini-3-flash', 'agy', 'agy-fast']) {
      assert.throws(
        () => validateSubstitutionPolicy({
          mode: 'explicit',
          rules: [{ fromModel: agyModel, toProvider: 'anthropic', toModel: 'claude-sonnet-4-5' }],
        }),
        /AGY\/Gemini/,
      );
      assert.throws(
        () => validateSubstitutionPolicy({
          mode: 'explicit',
          rules: [{ fromModel: 'claude-sonnet-4-5', toProvider: 'anthropic', toModel: agyModel }],
        }),
        /AGY\/Gemini/,
      );
    }
  });

  it('blocks AGY substitution in substitutionAllowed even in legacy mode and preserves explicit aliases', () => {
    // Defense-in-depth: AGY cannot be silently rewritten even with null or legacy policy
    assert.equal(substitutionAllowed(null, 'gemini-2.5-pro', 'anthropic', 'claude-sonnet-4-5'), false);
    assert.equal(substitutionAllowed({ mode: 'legacy' }, 'agy', 'codex', 'gpt-5'), false);
    assert.equal(substitutionAllowed({ mode: 'legacy' }, 'agy-fast', 'anthropic', 'claude-haiku-4-5'), false);
    // Identical AGY model remains allowed
    assert.equal(substitutionAllowed(null, 'gemini-2.5-pro', 'agy', 'gemini-2.5-pro'), true);
    assert.equal(substitutionAllowed({ mode: 'explicit', rules: [] }, 'gemini-2.5-pro', 'agy', 'gemini-2.5-pro'), true);

    const explicit = {
      mode: 'explicit',
      rules: [{ fromModel: 'claude-sonnet-4-5', toProvider: 'codex', toModel: 'gpt-5' }],
    };
    assert.equal(substitutionAllowed(explicit, 'claude-sonnet-4-5', 'codex', 'gpt-5'), true);
    assert.equal(substitutionAllowed(explicit, 'claude-sonnet-4-5', 'codex', 'gpt-5.4'), false);
    assert.equal(substitutionAllowed(explicit, 'claude-opus-5.5', 'anthropic', 'claude-opus-5-5'), true);
    assert.equal(substitutionAllowed(explicit, 'claude-sonnet-5.5', 'anthropic', 'claude-sonnet-5-5'), true);
    assert.equal(substitutionAllowed(explicit, 'claude-haiku-5.5', 'anthropic', 'claude-haiku-5-5'), true);
    assert.equal(substitutionAllowed(explicit, 'claude-haiku-4-5', 'anthropic', 'claude-haiku-4-5-20251001'), true);

    // Explicit per-account modelMap is honored under explicit fallbackPolicy, while still isolating AGY/Gemini.
    const acctMap = { '*': 'claude-sonnet-5' };
    assert.equal(substitutionAllowed({ mode: 'explicit', rules: [] }, 'claude-sonnet-5-5', 'anthropic', 'claude-sonnet-5', { accountModelMap: acctMap }), true);
    assert.equal(substitutionAllowed({ mode: 'explicit', rules: [] }, 'claude-sonnet-5-5', 'anthropic', 'claude-opus-4-6', { accountModelMap: acctMap }), false);
    assert.equal(substitutionAllowed({ mode: 'explicit', rules: [] }, 'gemini-2.5-pro', 'anthropic', 'claude-sonnet-5', { accountModelMap: acctMap }), false);
    assert.equal(substitutionAllowed({ mode: 'explicit', rules: [] }, 'claude-sonnet-5-5', 'anthropic', 'gemini-2.5-pro', { accountModelMap: { '*': 'gemini-2.5-pro' } }), false);

    assert.equal(substitutedModel(explicit, 'claude-sonnet-4-5', 'codex'), 'gpt-5');
    assert.equal(typeof substitutedModel(explicit, 'claude-opus-4-6', 'anthropic'), 'string');
  });

  it('resolves layered policies via effectiveSubstitutionPolicy in precedence order', () => {
    const keyPolicy = { mode: 'explicit', rules: [] };
    const routePolicy = { mode: 'legacy', rules: [] };
    const globalPolicy = { mode: 'explicit', rules: [{ fromModel: 'a', toProvider: 'codex', toModel: 'b' }] };

    assert.equal(effectiveSubstitutionPolicy(keyPolicy, routePolicy, globalPolicy), keyPolicy);
    assert.equal(effectiveSubstitutionPolicy(null, routePolicy, globalPolicy), routePolicy);
    assert.equal(effectiveSubstitutionPolicy(undefined, null, globalPolicy), globalPolicy);
    assert.equal(effectiveSubstitutionPolicy(undefined, null, undefined), null);
  });
});

describe('fair-share.js maxConcurrentStreams hard cap and backward compatibility', () => {
  it('enforces maxConcurrentStreams even when the global pool is uncongested', () => {
    const allowed = evaluateFairShare({
      keyStreams: 2,
      totalActiveStreams: 2,
      activeKeyCount: 1,
      poolCapacity: 32,
      congestionThreshold: 0.75,
      maxConcurrentStreams: 3,
    });
    assert.equal(allowed.admitted, true);
    assert.equal(allowed.congested, false);
    assert.equal(allowed.fairShare, 3);
    assert.equal(allowed.keyStreams, 2);

    const denied = evaluateFairShare({
      keyStreams: 3,
      totalActiveStreams: 3,
      activeKeyCount: 1,
      poolCapacity: 32,
      congestionThreshold: 0.75,
      maxConcurrentStreams: 3,
    });
    assert.deepEqual(denied, {
      admitted: false,
      congested: false,
      limitReason: 'maxConcurrentStreams',
      maxConcurrentStreams: 3,
      fairShare: 3,
      keyStreams: 3,
    });
  });

  it('caps fairShare under congestion when maxConcurrentStreams is below computed fairShare', () => {
    const res = evaluateFairShare({
      keyStreams: 0,
      totalActiveStreams: 28,
      activeKeyCount: 2,
      poolCapacity: 32,
      congestionThreshold: 0.75,
      minGuarantee: 2,
      maxConcurrentStreams: 1,
    });
    assert.equal(res.admitted, true);
    assert.equal(res.congested, true);
    assert.equal(res.fairShare, 1);

    const denied = evaluateFairShare({
      keyStreams: 1,
      totalActiveStreams: 28,
      activeKeyCount: 2,
      poolCapacity: 32,
      congestionThreshold: 0.75,
      minGuarantee: 2,
      maxConcurrentStreams: 1,
    });
    assert.equal(denied.admitted, false);
    assert.equal(denied.limitReason, 'maxConcurrentStreams');
  });

  it('FairShareController.admit supports legacy numeric overrideCapacity and object options', () => {
    const ctrl = new FairShareController({ poolCapacity: 20, congestionThreshold: 0.75 });
    ctrl.acquire('team-a');
    ctrl.acquire('team-a');

    // Legacy numeric overrideCapacity (2 streams >= 75% of 2 -> congested, fairShare = minGuarantee = 2 -> denied)
    const legacyRes = ctrl.admit('team-a', 2);
    assert.equal(legacyRes.congested, true);
    assert.equal(legacyRes.admitted, false);

    // Object options enforcing per-key maxConcurrentStreams under uncongested pool
    const capDenied = ctrl.admit('team-a', { maxConcurrentStreams: 2 });
    assert.equal(capDenied.admitted, false);
    assert.equal(capDenied.congested, false);
    assert.equal(capDenied.limitReason, 'maxConcurrentStreams');
    assert.equal(capDenied.maxConcurrentStreams, 2);

    const capAllowed = ctrl.admit('team-b', { overrideCapacity: 40, maxConcurrentStreams: 4 });
    assert.equal(capAllowed.admitted, true);
    assert.equal(capAllowed.fairShare, 4);

    // Anonymous key & status snapshot
    ctrl.acquire('');
    assert.equal(ctrl.getKeyStreams('anonymous'), 1);
    const snap = ctrl.status();
    assert.equal(snap.totalStreams, 3);
    assert.equal(snap.activeKeyCount, 2);
    assert.equal(snap.congested, false);
    ctrl.release('');
    assert.equal(ctrl.getKeyStreams('anonymous'), 0);
  });
});

describe('routing-policy.js fail-closed schema validation', () => {
  it('accepts a complete valid Phase 7 routing policy configuration', () => {
    const valid = {
      autoDrainMargin: 0.08,
      blockedModels: ['claude-3-*', '*experimental*'],
      fallbackPolicy: {
        mode: 'explicit',
        rules: [{ fromModel: 'claude-sonnet-4-5', toProvider: 'codex', toModel: 'gpt-5' }],
      },
      circuitBreaker: {
        failureThreshold: 3,
        windowMs: 60_000,
        minWindowSamples: 6,
        errorRateThreshold: 0.5,
        baseOpenMs: 30_000,
        maxOpenMs: 300_000,
        jitterFraction: 0.25,
      },
      routes: [
        {
          name: 'opus-primary',
          match: ['claude-opus-*'],
          accounts: ['acct-1', 'acct-2'],
          preferredAccounts: ['acct-1'],
          bucket: 'unified7d',
          color: '#f59e0b',
          latencyWeight: 0.4,
          fallbackPools: [
            { name: 'codex-overflow', provider: 'codex', accounts: ['codex-1'] },
          ],
          fallbackPolicy: {
            mode: 'explicit',
            rules: [{ fromModel: 'claude-opus-4-6', toProvider: 'codex', toModel: 'gpt-5' }],
          },
        },
        {
          name: 'gemini-isolated',
          match: 'gemini-*',
        },
      ],
      proxy: {
        clientKeys: [
          {
            name: 'ci-bot',
            maxRpm: 120,
            maxConcurrentStreams: 4,
            routingPolicy: {
              accountPool: ['acct-1', 'acct-2'],
              preferredAccounts: ['acct-2'],
              fallbackPools: [{ provider: 'codex' }],
              fallbackPolicy: { mode: 'explicit', rules: [] },
              latencyWeight: 1.2,
            },
          },
          {
            name: 'unrestricted',
            maxRpm: null,
            maxConcurrentStreams: null,
            routingPolicy: null,
          },
        ],
      },
      accounts: [
        {
          name: 'acct-1',
          modelMap: {
            'claude-sonnet-4-5': 'claude-sonnet-4-6',
            'gemini-2.5-pro': 'gemini-2.5-flash',
          },
        },
      ],
    };

    assert.doesNotThrow(() => validateRoutingPolicies(valid));
  });

  it('rejects prototype-pollution keys across config, routes, clientKeys, routingPolicy, modelMap, and circuitBreaker', () => {
    assert.throws(
      () => validateRoutingPolicies(JSON.parse('{"__proto__":{"evil":true}}')),
      /forbidden key "__proto__"/,
    );
    assert.throws(
      () => validateRoutingPolicies({ constructor: {} }),
      /forbidden key "constructor"/,
    );
    assert.throws(
      () => validateRoutesTable([JSON.parse('{"name":"r1","match":"claude-*","prototype":{}}')]),
      /forbidden key "prototype"/,
    );
    assert.throws(
      () => validateClientRoutingPolicy(JSON.parse('{"routingPolicy":{"__proto__":{"a":1}}}')),
      /forbidden key "__proto__"/,
    );
    assert.throws(
      () => validateAccountModelMap(JSON.parse('{"__proto__":{"a":"b"}}')),
      /forbidden key "__proto__"/,
    );
    assert.throws(
      () => validateCircuitBreakerConfig(JSON.parse('{"constructor":{}}')),
      /forbidden key "constructor"/,
    );
  });

  it('rejects invalid routes, globs > 200 chars, duplicate names, AGY fallbacks, and invalid pools', () => {
    const overlongGlob = 'claude-' + 'a'.repeat(200);
    assert.throws(() => validateRoutesTable('not-array'), /array/);
    assert.throws(() => validateRoutesTable([null]), /plain object/);
    assert.throws(() => validateRoutesTable([{ name: '', match: 'claude-*' }]), /name/);
    assert.throws(() => validateRoutesTable([{ name: 'a'.repeat(129), match: 'claude-*' }]), /name/);
    assert.throws(
      () => validateRoutesTable([
        { name: 'dup', match: 'claude-opus-*' },
        { name: 'dup', match: 'claude-sonnet-*' },
      ]),
      /duplicate route name/,
    );
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: '' }]), /glob pattern/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: overlongGlob }]), /maximum length/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: [] }]), /match/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: [123] }]), /glob pattern/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', accounts: 'bad' }]), /array/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', accounts: [''] }]), /non-empty/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', preferredAccounts: [null] }]), /non-empty/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', bucket: ' ' }]), /bucket/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', color: 42 }]), /color/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', latencyWeight: 6 }]), /latencyWeight/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', fallbackPools: 'bad' }]), /array/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', fallbackPools: [{}] }]), /provider or non-empty accounts/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', fallbackPools: [{ provider: 'agy' }] }]), /cannot target "agy"/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', fallbackPools: [{ provider: 'bedrock' }] }]), /anthropic.*codex/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', fallbackPools: [{ provider: 123 }] }]), /string/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', fallbackPools: [{ accounts: [] }] }]), /non-empty array/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', fallbackPools: [{ provider: 'codex', name: '' }] }]), /name/);
    assert.throws(() => validateRoutesTable([{ name: 'r1', match: 'claude-*', fallbackPools: [{ provider: 'codex', typo: true }] }]), /unknown key/);

    // AGY routes cannot configure fallbackPools or fallbackPolicy
    for (const pattern of ['gemini-*', 'gemini-2.5-pro', '*gemini*', 'agy', 'agy-fast', 'agy-*']) {
      assert.throws(
        () => validateRoutesTable([{ name: 'bad-agy', match: pattern, fallbackPools: [{ provider: 'codex' }] }]),
        /AGY\/Gemini/,
      );
      assert.throws(
        () => validateRoutesTable([{ name: 'bad-agy-pol', match: pattern, fallbackPolicy: { mode: 'legacy' } }]),
        /AGY\/Gemini/,
      );
    }
  });

  it('rejects invalid client key limits, unknown routingPolicy keys, bad modelMap, drain, and CB bounds', () => {
    assert.throws(() => validateClientRoutingPolicy(null), /plain object/);
    assert.throws(() => validateClientRoutingPolicy({ maxRpm: 0 }), /maxRpm/);
    assert.throws(() => validateClientRoutingPolicy({ maxRpm: 1_000_001 }), /maxRpm/);
    assert.throws(() => validateClientRoutingPolicy({ maxRpm: 10.5 }), /maxRpm/);
    assert.throws(() => validateClientRoutingPolicy({ maxConcurrentStreams: 0 }), /maxConcurrentStreams/);
    assert.throws(() => validateClientRoutingPolicy({ maxConcurrentStreams: 10_001 }), /maxConcurrentStreams/);
    assert.throws(() => validateClientRoutingPolicy({ routingPolicy: [] }), /plain object/);
    assert.throws(
      () => validateClientRoutingPolicy({ routingPolicy: { accountPools: ['a'] } }),
      /unknown key "accountPools"/,
    );
    assert.throws(
      () => validateClientRoutingPolicy({ routingPolicy: { fallbackPools: [{ provider: 'agy' }] } }),
      /cannot target "agy"/,
    );
    assert.throws(
      () => validateClientRoutingPolicy({ routingPolicy: { latencyWeight: -0.1 } }),
      /latencyWeight/,
    );

    // modelMap validation
    assert.throws(() => validateAccountModelMap(null), /plain object/);
    assert.throws(() => validateAccountModelMap([]), /plain object/);
    assert.throws(() => validateAccountModelMap({ '': 'gpt-5' }), /non-empty/);
    assert.throws(() => validateAccountModelMap({ 'claude-sonnet-4-5': '' }), /non-empty/);
    assert.throws(
      () => validateAccountModelMap({ 'gemini-2.5-pro': 'claude-sonnet-4-5' }),
      /cannot remap AGY\/Gemini/,
    );
    assert.throws(
      () => validateAccountModelMap({ agy: 'gpt-5' }),
      /cannot remap AGY\/Gemini/,
    );

    // drain config validation
    assert.doesNotThrow(() => validateDrainConfig(0));
    assert.doesNotThrow(() => validateDrainConfig(0.5));
    assert.throws(() => validateDrainConfig(-0.01), /autoDrainMargin/);
    assert.throws(() => validateDrainConfig(0.51), /autoDrainMargin/);
    assert.throws(() => validateDrainConfig(Number.NaN), /autoDrainMargin/);
    assert.throws(() => validateDrainConfig('0.08'), /autoDrainMargin/);

    // circuitBreaker validation
    assert.doesNotThrow(() => validateCircuitBreakerConfig(null));
    assert.doesNotThrow(() => validateCircuitBreakerConfig({}));
    assert.doesNotThrow(() => validateCircuitBreakerConfig({ maxOpenMs: 120_000 }));
    assert.throws(() => validateCircuitBreakerConfig('bad'), /plain object/);
    assert.throws(() => validateCircuitBreakerConfig({ unknownField: 1 }), /unknown key/);
    assert.throws(() => validateCircuitBreakerConfig({ failureThreshold: 0 }), /failureThreshold/);
    assert.throws(() => validateCircuitBreakerConfig({ failureThreshold: 101 }), /failureThreshold/);
    assert.throws(() => validateCircuitBreakerConfig({ windowMs: 500 }), /windowMs/);
    assert.throws(() => validateCircuitBreakerConfig({ minWindowSamples: 0 }), /minWindowSamples/);
    assert.throws(() => validateCircuitBreakerConfig({ errorRateThreshold: 0 }), /errorRateThreshold/);
    assert.throws(() => validateCircuitBreakerConfig({ errorRateThreshold: 1.1 }), /errorRateThreshold/);
    assert.throws(() => validateCircuitBreakerConfig({ baseOpenMs: 500 }), /baseOpenMs/);
    assert.throws(() => validateCircuitBreakerConfig({ baseOpenMs: 60_000, maxOpenMs: 30_000 }), /maxOpenMs/);
    assert.throws(() => validateCircuitBreakerConfig({ maxOpenMs: 100_000_000 }), /maxOpenMs/);
    assert.throws(() => validateCircuitBreakerConfig({ jitterFraction: -0.1 }), /jitterFraction/);
    assert.throws(() => validateCircuitBreakerConfig({ jitterFraction: 0.95 }), /jitterFraction/);

    // validateRoutingPolicies structural checks
    assert.throws(() => validateRoutingPolicies({ blockedModels: 'bad' }), /blockedModels/);
    assert.throws(() => validateRoutingPolicies({ blockedModels: ['x'.repeat(201)] }), /maximum length/);
    assert.throws(() => validateRoutingPolicies({ proxy: 'bad' }), /config\.proxy/);
    assert.throws(() => validateRoutingPolicies({ proxy: { clientKeys: 'bad' } }), /clientKeys/);
    assert.throws(() => validateRoutingPolicies({ accounts: 'bad' }), /accounts/);
    assert.throws(() => validateRoutingPolicies({ accounts: ['bad'] }), /plain object/);
  });
});

describe('resolveEffectivePolicy precedence and AGY isolation', () => {
  const globalFallbackPolicy = { mode: 'explicit', rules: [{ fromModel: 'claude-sonnet-4-5', toProvider: 'codex', toModel: 'gpt-5' }] };
  const routeFallbackPolicy = { mode: 'explicit', rules: [{ fromModel: 'claude-opus-4-6', toProvider: 'codex', toModel: 'gpt-5.1' }] };
  const keyFallbackPolicy = { mode: 'legacy', rules: [] };

  const config = {
    fallbackPolicy: globalFallbackPolicy,
    adaptiveDistribution: { latencyWeight: 0.25 },
    routes: [
      {
        name: 'opus-route',
        match: ['claude-opus-*'],
        accounts: ['route-a', 'route-b'],
        preferredAccounts: ['route-a'],
        fallbackPools: [{ name: 'route-codex', provider: 'codex' }],
        fallbackPolicy: routeFallbackPolicy,
        latencyWeight: 0.5,
      },
      {
        name: 'catch-all',
        match: '*',
        accounts: ['default-a'],
        fallbackPools: [{ provider: 'codex' }, { provider: 'agy' }],
        fallbackPolicy: routeFallbackPolicy,
      },
    ],
  };

  it('merges client key > route > global precedence cleanly', () => {
    // Full client key override wins over route and global
    const full = resolveEffectivePolicy({
      model: 'claude-opus-4-6',
      provider: 'anthropic',
      config,
      clientEntry: {
        name: 'vip-key',
        allowedProviders: ['anthropic', 'codex'],
        maxRpm: 60,
        maxConcurrentStreams: 3,
        routingPolicy: {
          accountPool: ['key-a'],
          preferredAccounts: ['key-pref'],
          fallbackPools: [{ name: 'key-fb', provider: 'codex', accounts: ['cx-1'] }],
          fallbackPolicy: keyFallbackPolicy,
          latencyWeight: 1.5,
        },
      },
    });

    assert.equal(full.agyIsolated, false);
    assert.equal(full.provider, 'anthropic');
    assert.deepEqual(full.allowedProviders, ['anthropic', 'codex']);
    assert.deepEqual(full.accountPool, ['key-a']);
    assert.deepEqual(full.preferredAccounts, ['key-pref']);
    assert.deepEqual(full.fallbackPools, [{ name: 'key-fb', provider: 'codex', accounts: ['cx-1'] }]);
    assert.equal(full.fallbackPolicy, keyFallbackPolicy);
    assert.equal(full.latencyWeight, 1.5);
    assert.equal(full.maxRpm, 60);
    assert.equal(full.maxConcurrentStreams, 3);
    assert.equal(full.matchedRule, 'opus-route');

    // Route wins over global when client key omits overrides
    const routeOnly = resolveEffectivePolicy({
      model: 'claude-opus-4-6',
      provider: 'anthropic',
      config,
      clientEntry: null,
    });
    assert.deepEqual(routeOnly.accountPool, ['route-a', 'route-b']);
    assert.deepEqual(routeOnly.preferredAccounts, ['route-a']);
    assert.deepEqual(routeOnly.fallbackPools, [{ name: 'route-codex', provider: 'codex' }]);
    assert.equal(routeOnly.fallbackPolicy, routeFallbackPolicy);
    assert.equal(routeOnly.latencyWeight, 0.5);

    // Explicit empty client fallbackPools suppresses route fallbackPools
    const suppressed = resolveEffectivePolicy({
      model: 'claude-opus-4-6',
      provider: 'anthropic',
      config,
      clientEntry: {
        name: 'strict-key',
        routingPolicy: { fallbackPools: [] },
      },
    });
    assert.deepEqual(suppressed.fallbackPools, []);

    // Global fallback when no route matches
    const globalOnly = resolveEffectivePolicy({
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
      config: { fallbackPolicy: globalFallbackPolicy, adaptiveDistribution: { latencyWeight: 0.3 } },
      clientEntry: { name: 'client-only', routingPolicy: { accountPool: ['a1'] } },
    });
    assert.equal(globalOnly.fallbackPolicy, globalFallbackPolicy);
    assert.equal(globalOnly.latencyWeight, 0.3);
    assert.equal(globalOnly.matchedRule, 'client:client-only');

    // Unnamed client policy fallback rule name + defense-in-depth strip of stray agy fallback pool
    const stripped = resolveEffectivePolicy({
      model: 'claude-sonnet-4-5',
      config,
      clientEntry: null,
    });
    assert.deepEqual(stripped.fallbackPools, [{ provider: 'codex' }]);

    const empty = resolveEffectivePolicy();
    assert.equal(empty.agyIsolated, false);
    assert.equal(empty.matchedRule, null);
    assert.deepEqual(empty.fallbackPools, []);

    const unnamedKey = resolveEffectivePolicy({
      model: 'claude-sonnet-4-5',
      config: {},
      clientEntry: { routingPolicy: { latencyWeight: 0.7 } },
    });
    assert.equal(unnamedKey.matchedRule, 'client-policy');
  });

  it('strictly isolates gemini-*, agy, and agy-fast with empty fallbackPools and null fallbackPolicy', () => {
    for (const model of ['gemini-2.5-pro', 'gemini-3-flash', 'agy', 'agy-fast']) {
      const policy = resolveEffectivePolicy({
        model,
        provider: 'agy',
        config,
        clientEntry: {
          name: 'dev',
          routingPolicy: {
            fallbackPools: [{ provider: 'codex' }, { provider: 'anthropic' }],
            fallbackPolicy: keyFallbackPolicy,
          },
        },
      });
      assert.equal(policy.agyIsolated, true);
      assert.deepEqual(policy.fallbackPools, []);
      assert.equal(policy.fallbackPolicy, null);
    }
  });
});

describe('SlidingWindowRpmLimiter O(1) weighted window, pure peek, and bounded memory', () => {
  it('validates constructor options and bypasses when maxRpm is null or non-positive', () => {
    assert.throws(() => new SlidingWindowRpmLimiter({ windowMs: 0 }), /windowMs/);
    assert.throws(() => new SlidingWindowRpmLimiter({ windowMs: Number.NaN }), /windowMs/);
    assert.throws(() => new SlidingWindowRpmLimiter({ maxKeys: 0 }), /maxKeys/);

    const limiter = new SlidingWindowRpmLimiter({ windowMs: 60_000, now: () => 0 });
    const p = limiter.peek('k1', null);
    assert.deepEqual(p, {
      allowed: true,
      status: 200,
      limit: null,
      current: 0,
      remaining: null,
      retryAfterSec: 0,
    });
    const c = limiter.checkAndRecord('k1', null);
    assert.equal(c.allowed, true);
    assert.equal(limiter.size, 0);
  });

  it('enforces exact single-window cap, 2-bucket weighted interpolation, retryAfterSec, and forget', () => {
    let clock = 0;
    const limiter = new SlidingWindowRpmLimiter({ windowMs: 60_000, now: () => clock });

    // Record 10 requests at t = 0 (window 0)
    for (let i = 1; i <= 10; i++) {
      const res = limiter.checkAndRecord('key-a', 10);
      assert.equal(res.allowed, true);
      assert.equal(res.status, 200);
      assert.equal(res.current, i);
      assert.equal(res.remaining, 10 - i);
      assert.equal(res.retryAfterSec, 0);
    }

    // 11th request at t = 0 is denied with 429 and retryAfterSec = 60
    const denied0 = limiter.checkAndRecord('key-a', 10);
    assert.equal(denied0.allowed, false);
    assert.equal(denied0.status, 429);
    assert.equal(denied0.current, 10);
    assert.equal(denied0.remaining, 0);
    assert.equal(denied0.retryAfterSec, 60);

    // Move 15s into window 1 (t = 75_000): prevWeight = 0.75 -> weighted = 7.5
    clock = 75_000;
    const peek1 = limiter.peek('key-a', 10);
    assert.equal(peek1.allowed, true);
    assert.equal(peek1.current, 7.5);
    assert.equal(peek1.remaining, 3);

    // 3 requests allowed (weighted before record: 7.5, 8.5, 9.5)
    assert.equal(limiter.checkAndRecord('key-a', 10).allowed, true);
    assert.equal(limiter.checkAndRecord('key-a', 10).allowed, true);
    assert.equal(limiter.checkAndRecord('key-a', 10).allowed, true);

    // 4th request at t = 75_000: weighted = 7.5 + 3 = 10.5 >= 10 -> denied, wait = 3000ms -> retryAfterSec = 3
    const denied1 = limiter.checkAndRecord('key-a', 10);
    assert.equal(denied1.allowed, false);
    assert.equal(denied1.status, 429);
    assert.equal(denied1.current, 10.5);
    assert.equal(denied1.retryAfterSec, 3);

    // Advance by 3001ms (t = 78_001): prevWeight = 41999/60000 -> weighted < 10 -> allowed!
    clock = 78_001;
    assert.equal(limiter.checkAndRecord('key-a', 10).allowed, true);

    // Advance >= 2 full windows: decayed completely to 0
    clock = 240_000;
    const decayed = limiter.status('key-a', 10);
    assert.equal(decayed.allowed, true);
    assert.equal(decayed.current, 0);
    assert.equal(decayed.remaining, 10);

    // Backwards clock skew handled fail-safe
    clock = 1000;
    const skewLimiter = new SlidingWindowRpmLimiter({ windowMs: 60_000, now: () => clock });
    clock = 120_000;
    skewLimiter.checkAndRecord('skew', 1);
    clock = 60_000; // clock stepped backwards
    const skewDenied = skewLimiter.peek('skew', 1);
    assert.equal(skewDenied.allowed, false);
    assert.equal(skewDenied.status, 429);
    assert.ok(skewDenied.retryAfterSec >= 1);

    // forget() removes entry
    assert.equal(limiter.forget('key-a'), true);
    assert.equal(limiter.forget('key-a'), false);
    assert.equal(limiter.size, 0);
  });

  it('peek() performs zero mutations across repeated calls', () => {
    let clock = 10_000;
    const limiter = new SlidingWindowRpmLimiter({ windowMs: 60_000, now: () => clock });
    limiter.checkAndRecord('alpha', 5);
    const snapshotBefore = JSON.stringify([...limiter._buckets.entries()]);

    for (let i = 0; i < 50; i++) {
      const a = limiter.peek('alpha', 5, clock + i * 100);
      const b = limiter.peek(`unseen-${i}`, 5, clock + i * 100);
      assert.equal(a.allowed, true);
      assert.equal(b.allowed, true);
    }

    assert.equal(limiter.size, 1);
    assert.equal(JSON.stringify([...limiter._buckets.entries()]), snapshotBefore);
  });

  it('enforces O(1) bounded memory via stale-first then oldest-key eviction under high cardinality', () => {
    let clock = 0;
    const limiter = new SlidingWindowRpmLimiter({ windowMs: 60_000, maxKeys: 5, now: () => clock });

    // Fill 5 keys in window 0
    for (let i = 0; i < 5; i++) {
      limiter.checkAndRecord(`old-${i}`, 10);
    }
    assert.equal(limiter.size, 5);

    // Advance >= 2 windows so old-* keys become stale; inserting new key clears stale keys first
    clock = 180_000;
    limiter.checkAndRecord('fresh-1', 10);
    assert.equal(limiter.size, 1);

    // Burst 500 unique active keys inside same window: size never exceeds maxKeys (5)
    for (let i = 0; i < 500; i++) {
      limiter.checkAndRecord(`burst-${i}`, 10);
      assert.ok(limiter.size <= 5);
    }
    assert.equal(limiter.size, 5);
  });
});

describe('AccountDrainManager pre-quota soft drain, manual drain, and anti-starvation fallback', () => {
  it('derives stable account keys and validates autoDrainMargin bounds', () => {
    assert.equal(DEFAULT_AUTO_DRAIN_MARGIN, 0.08);
    const mgr = new AccountDrainManager({ now: () => 1000 });
    assert.equal(mgr.autoDrainMargin, 0.08);

    assert.throws(() => mgr.setAutoDrainMargin(-0.01), /autoDrainMargin/);
    assert.throws(() => mgr.setAutoDrainMargin(0.51), /autoDrainMargin/);
    assert.throws(() => mgr.setAutoDrainMargin(Number.NaN), /autoDrainMargin/);
    assert.throws(() => mgr.setAutoDrainMargin('0.1'), /autoDrainMargin/);

    // Key fallback chain: id -> accountUuid[/org] -> provider:name -> idx -> unknown
    assert.equal(mgr.setManualDrain({ id: 'id-1', name: 'a' }, true).key, 'id-1');
    assert.equal(mgr.setManualDrain({ accountUuid: 'u1', orgUuid: 'o1' }, true).key, 'uuid:u1/o1');
    assert.equal(mgr.setManualDrain({ accountUuid: 'u1b', orgName: 'org-acme' }, true).key, 'uuid:u1b/org-acme');
    assert.equal(mgr.setManualDrain({ accountUuid: 'u2' }, true).key, 'uuid:u2');
    assert.equal(mgr.setManualDrain({ provider: 'codex', name: 'cx' }, true).key, 'name:codex:cx');
    assert.equal(mgr.setManualDrain({ name: 'anon' }, true).key, 'name:anthropic:anon');
    assert.equal(mgr.setManualDrain({ index: 4 }, true).key, 'idx:4');
    assert.equal(mgr.setManualDrain({}, true).key, 'idx:unknown');
    assert.equal(mgr.setManualDrain(null, true).key, 'unknown');
    assert.equal(mgr.setManualDrain('direct-key', true).key, 'direct-key');

    // Default constructor, whitespace reason, non-finite now, and custom keyOf fallback
    const defaultMgr = new AccountDrainManager();
    const res = defaultMgr.setManualDrain({ id: 'd1' }, true, { reason: '   ', now: Number.NaN });
    assert.equal(res.reason, 'manual');
    assert.equal(typeof res.since, 'number');
    assert.equal(defaultMgr.inspect({ id: 'd2' }).mode, 'none');
    assert.equal(defaultMgr.inspect({ id: 'd2' }, { threshold: Number.NaN }).threshold, 0.98);
    assert.deepEqual(defaultMgr.snapshot(null), {});
    const defaultSnap = defaultMgr.snapshot([{ id: 'd1' }]);
    assert.equal(defaultSnap.d1.name, null);
    assert.equal(defaultSnap.d1.mode, 'manual');

    // Custom keyOf takes priority for object inputs and falls back when returning empty
    const customMgr = new AccountDrainManager({ keyOf: (a) => (a.name ? `custom:${a.name}` : '') });
    assert.equal(customMgr.setManualDrain({ id: 'ignored', name: 'acct-x' }, true).key, 'custom:acct-x');
    assert.equal(customMgr.setManualDrain({ id: 'fallback-id' }, true).key, 'fallback-id');
  });

  it('evaluates pre-quota soft drain, manual precedence, and margin=0 disabling auto drain without mutations', () => {
    let clock = 5000;
    const mgr = new AccountDrainManager({ autoDrainMargin: 0.08, now: () => clock });
    const acct = { id: 'acct-1', name: 'primary' };

    // Below softThreshold (0.98 - 0.08 = 0.90): not draining
    const below = mgr.inspect(acct, { threshold: 0.98, utilization: 0.89 });
    assert.equal(below.draining, false);
    assert.equal(below.mode, 'none');
    assert.equal(below.softThreshold, 0.9);
    assert.equal(mgr.isDraining(acct, { threshold: 0.98, utilization: 0.89 }), false);

    // At softThreshold (0.90) and below threshold (0.98): pre-quota soft draining
    const atSoft = mgr.inspect(acct, { threshold: 0.98, utilization: 0.90 });
    assert.equal(atSoft.draining, true);
    assert.equal(atSoft.mode, 'pre-quota');
    assert.equal(atSoft.reason, 'approaching-switch-threshold');
    assert.equal(atSoft.softThreshold, 0.9);
    assert.equal(atSoft.threshold, 0.98);
    assert.equal(mgr.isDraining(acct, { threshold: 0.98, utilization: 0.95 }), true);

    // At hard threshold (0.98): not soft-draining (hard gate excludes it)
    const atHard = mgr.inspect(acct, { threshold: 0.98, utilization: 0.98 });
    assert.equal(atHard.draining, false);
    assert.equal(atHard.mode, 'none');

    // Manual drain takes precedence over pre-quota drain
    const enabled = mgr.setManualDrain(acct, true, { reason: 'maintenance' });
    assert.deepEqual(enabled, { key: 'acct-1', draining: true, reason: 'maintenance', since: 5000 });
    assert.deepEqual(mgr.manualKeys(), ['acct-1']);

    const manualState = mgr.inspect(acct, { threshold: 0.98, utilization: 0.95 });
    assert.equal(manualState.draining, true);
    assert.equal(manualState.mode, 'manual');
    assert.equal(manualState.reason, 'maintenance');
    assert.equal(manualState.since, 5000);

    // margin = 0 disables auto pre-quota drain while keeping manual drain active
    mgr.setAutoDrainMargin(0);
    assert.equal(mgr.inspect(acct, { threshold: 0.98, utilization: 0.95 }).mode, 'manual');
    assert.equal(mgr.inspect({ id: 'acct-2' }, { threshold: 0.98, utilization: 0.95 }).draining, false);

    // Disable / clear / forget manual drain
    assert.deepEqual(mgr.setManualDrain(acct, false), { key: 'acct-1', draining: false, reason: null, since: null });
    assert.deepEqual(mgr.manualKeys(), []);
    mgr.setManualDrain(acct, true);
    assert.equal(mgr.clearManualDrain(acct), true);
    mgr.setManualDrain(acct, true);
    assert.equal(mgr.forget(acct), true);
    assert.equal(mgr.forget(acct), false);
  });

  it('partitions new sessions to non-draining peers and engages headroom-sorted anti-starvation fallback', () => {
    const mgr = new AccountDrainManager({ autoDrainMargin: 0.08, now: () => 10_000 });
    const a1 = { id: 'a1', name: 'acct-1', priority: 1 };
    const a2 = { id: 'a2', name: 'acct-2', priority: 2 };
    const a3 = { id: 'a3', name: 'acct-3', priority: 0 };
    const candidates = [a1, a2, a3];
    const utilMap = new Map([
      ['a1', 0.94], // pre-quota draining (headroom 0.04)
      ['a2', 0.40], // healthy
      ['a3', 0.91], // pre-quota draining (headroom 0.07)
    ]);

    // When at least one healthy non-draining candidate exists, divert exclusively to it
    const diverted = mgr.partitionForNewSession(candidates, {
      getUtilization: (a) => utilMap.get(a.id),
      threshold: 0.98,
    });
    assert.equal(diverted.antiStarvationFallback, false);
    assert.equal(diverted.drainingCount, 2);
    assert.deepEqual(diverted.pool, [a2]);
    assert.equal(diverted.statesByKey.a1.mode, 'pre-quota');
    assert.equal(diverted.statesByKey.a2.mode, 'none');
    assert.equal(diverted.statesByKey.a3.mode, 'pre-quota');

    // Now manually drain a2 too -> ALL candidates draining -> anti-starvation fallback!
    mgr.setManualDrain(a2, true, { reason: 'planned-rotation' });
    utilMap.set('a2', 0.94); // same headroom as a1 (0.04), lower priority (2 > 1)
    const fallback = mgr.partitionForNewSession(candidates, {
      getUtilization: (a) => utilMap.get(a.id),
      threshold: 0.98,
    });
    assert.equal(fallback.antiStarvationFallback, true);
    assert.equal(fallback.drainingCount, 3);
    // Expected order: a3 (headroom 0.07) -> a1 (headroom 0.04, priority 1) -> a2 (headroom 0.04, priority 2)
    assert.deepEqual(fallback.pool.map((a) => a.id), ['a3', 'a1', 'a2']);
    // Original candidates array was NOT mutated
    assert.deepEqual(candidates.map((a) => a.id), ['a1', 'a2', 'a3']);

    // Unknown utilization treated as 0 (highest headroom = threshold) and tie-broken by original order
    const u1 = { id: 'u1' };
    const u2 = { id: 'u2', priority: Number.NaN };
    mgr.setManualDrain(u1, true);
    mgr.setManualDrain(u2, true);
    const unknownFallback = mgr.partitionForNewSession([u1, u2], {
      getThreshold: () => 0.95,
    });
    assert.equal(unknownFallback.antiStarvationFallback, true);
    assert.deepEqual(unknownFallback.pool.map((a) => a.id), ['u1', 'u2']);

    // Empty / non-array candidates
    assert.deepEqual(mgr.partitionForNewSession([]), {
      pool: [],
      antiStarvationFallback: false,
      drainingCount: 0,
      statesByKey: {},
    });
    assert.deepEqual(mgr.partitionForNewSession(null), {
      pool: [],
      antiStarvationFallback: false,
      drainingCount: 0,
      statesByKey: {},
    });

    // snapshot() produces pure JSON-serializable summary
    const snap = mgr.snapshot([a1, a2], {
      getUtilization: (a) => utilMap.get(a.id),
      getThreshold: () => 0.98,
    });
    assert.equal(snap.a1.name, 'acct-1');
    assert.equal(snap.a1.mode, 'pre-quota');
    assert.equal(snap.a2.name, 'acct-2');
    assert.equal(snap.a2.mode, 'manual');
    assert.doesNotThrow(() => JSON.stringify(snap));
  });
});
