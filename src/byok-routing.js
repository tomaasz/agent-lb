// @ts-check
// Phase 31 (BYOK-31-02, FAIL-31-03):
// - Deterministic cost-aware (`cheapest`) and latency-aware (`fastest`) BYOK
//   candidate ranking using `cost-estimator.js` and `latency-tracker.js`.
// - Per-client ordered Cross-Provider Failover chain resolution with anti-loop
//   hop guard, model mapping, and strict `allowedProviders` / `blockedModels`
//   enforcement.

import { stableAccountKey } from './account-id.js';
import { accountAllowsClient } from './account-access.js';
import { resolveModelRate } from './cost-estimator.js';
import { modelGlobMatches } from './model.js';
import {
  PROVIDER_PRESETS,
  isGrokAccount,
  isGrokModel,
  providerOf,
  resolveMappedModel,
} from './provider.js';

export const BYOK_SELECTION_MODES = Object.freeze(['priority', 'cheapest', 'fastest']);
export const BYOK_SELECTION_SET = new Set(BYOK_SELECTION_MODES);
export const MAX_FAILOVER_HOPS = 8;

export const ALLOWED_FAILOVER_TARGETS = new Set([
  'anthropic',
  'codex',
  'agy',
  ...Object.keys(PROVIDER_PRESETS),
]);

/**
 * Validate optional `{ input, output }` per-1M-token USD BYOK pricing.
 *
 * @param {any} raw
 * @param {string} [label]
 */
export function validateByokPricing(raw, label = 'byokPricing') {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} must be an object with numeric input/output USD rates`);
  }
  const input = Number(raw.input);
  const output = Number(raw.output);
  if (!Number.isFinite(input) || input < 0 || input > 10_000) {
    throw new Error(`${label}.input must be a finite number in [0, 10000]`);
  }
  if (!Number.isFinite(output) || output < 0 || output > 10_000) {
    throw new Error(`${label}.output must be a finite number in [0, 10000]`);
  }
  return {
    input: Math.round(input * 10_000) / 10_000,
    output: Math.round(output * 10_000) / 10_000,
  };
}

/**
 * Estimate blended USD cost per 1M tokens (1:3 input:output weight) for an
 * account serving `model`. Local presets (Ollama/vLLM/LM Studio) default to 0.
 *
 * @param {any} account
 * @param {string | null | undefined} [model]
 * @returns {number}
 */
export function estimateAccountUnitCostUsd(account, model = null) {
  if (!account || typeof account !== 'object') return 9999;
  const p = account.byokPricing;
  if (p && typeof p === 'object' && Number.isFinite(Number(p.input)) && Number.isFinite(Number(p.output))) {
    return (Number(p.input) + 3 * Number(p.output)) / 4;
  }
  const presetId = typeof account.preset === 'string' ? account.preset.toLowerCase() : null;
  if (presetId && Object.hasOwn(PROVIDER_PRESETS, presetId)) {
    const hint = PROVIDER_PRESETS[presetId].pricingHint;
    if (hint && typeof hint.input === 'number' && typeof hint.output === 'number') {
      return (hint.input + 3 * hint.output) / 4;
    }
  }
  const effectiveModel = resolveMappedModel(model || '', account.modelMap) || account.defaultModel || model || '';
  const rate = resolveModelRate(effectiveModel);
  return (rate.input + 3 * rate.output) / 4;
}

/**
 * Deterministically rank an eligible candidate pool by cost (`cheapest`) or
 * observed TTFT EWMA (`fastest`). Preserves original order on ties or when
 * mode is `priority` / unset.
 *
 * @param {any[]} pool
 * @param {{
 *   mode?: string | null,
 *   model?: string | null,
 *   latencyTracker?: any,
 *   now?: number,
 * }} [opts]
 * @returns {any[]}
 */
export function rankByokCandidates(pool, {
  mode = 'priority',
  model = null,
  latencyTracker = null,
  now = Date.now(),
} = {}) {
  if (!Array.isArray(pool) || pool.length <= 1) return Array.isArray(pool) ? [...pool] : [];
  const normalized = typeof mode === 'string' ? mode.trim().toLowerCase() : 'priority';
  if (normalized !== 'cheapest' && normalized !== 'fastest') {
    return [...pool];
  }

  const decorated = pool.map((account, idx) => {
    let metric = Number.POSITIVE_INFINITY;
    if (normalized === 'cheapest') {
      metric = estimateAccountUnitCostUsd(account, model);
    } else if (normalized === 'fastest') {
      const key = stableAccountKey(account);
      const summary = latencyTracker?.accountSummary?.(key, now);
      const ewma = summary?.ewmaTtftMs ?? summary?.ewmaMs;
      if (typeof ewma === 'number' && Number.isFinite(ewma) && ewma >= 0) {
        metric = ewma;
      }
    }
    return { account, idx, metric };
  });

  decorated.sort((a, b) => {
    if (a.metric !== b.metric) return a.metric - b.metric;
    return a.idx - b.idx;
  });

  return decorated.map((d) => d.account);
}

/**
 * Check whether an account belongs to a failover chain target (`anthropic`,
 * `codex`, or any built-in BYOK preset like `openrouter`, `deepseek`, `ollama`).
 *
 * @param {any} account
 * @param {string} target
 * @returns {boolean}
 */
export function accountMatchesFailoverTarget(account, target) {
  if (!account || !target) return false;
  const t = String(target).trim().toLowerCase();
  if (t === 'anthropic' || t === 'codex') {
    return providerOf(account) === t;
  }
  if (t === 'grok' && providerOf(account) === 'grok') {
    return true;
  }
  if (Object.hasOwn(PROVIDER_PRESETS, t)) {
    if (typeof account.preset === 'string' && account.preset.trim().toLowerCase() === t) {
      return true;
    }
    const preset = PROVIDER_PRESETS[t];
    if (!preset.isLocal && preset.upstream && typeof account.upstream === 'string' && account.upstream) {
      try {
        const presetHost = new URL(preset.upstream).hostname.toLowerCase();
        const acctHost = new URL(account.upstream).hostname.toLowerCase();
        if (acctHost === presetHost || acctHost.endsWith(`.${presetHost}`)) return true;
      } catch {
        // Ignore malformed URLs
      }
    }
    return false;
  }
  return false;
}

/**
 * Check if `model` is blocked by any glob in `blockedModels`.
 *
 * @param {string | null | undefined} model
 * @param {string[] | null | undefined} blockedModels
 * @returns {boolean}
 */
function isModelBlocked(model, blockedModels) {
  if (!model || !Array.isArray(blockedModels) || blockedModels.length === 0) return false;
  for (const pattern of blockedModels) {
    if (typeof pattern === 'string' && pattern && modelGlobMatches(pattern, model)) {
      return true;
    }
  }
  return false;
}

/**
 * Check whether a failover target is allowed under client `allowedProviders`.
 *
 * @param {string} target
 * @param {string[] | null | undefined} allowedProviders
 * @returns {boolean}
 */
export function isFailoverTargetAllowed(target, allowedProviders) {
  if (!Array.isArray(allowedProviders) || allowedProviders.length === 0) return true;
  const t = String(target || '').trim().toLowerCase();
  if (allowedProviders.includes(t)) return true;
  if (Object.hasOwn(PROVIDER_PRESETS, t)) {
    const underlying = PROVIDER_PRESETS[t].provider;
    if (underlying && allowedProviders.includes(underlying)) return true;
  }
  return false;
}

/**
 * Resolve the next eligible hop in a client's ordered Cross-Provider Failover
 * chain (`FAIL-31-03`), respecting anti-loop `visitedHops`, `allowedProviders`,
 * `blockedModels`, account eligibility, and optional `byokSelection` ranking.
 *
 * @param {{
 *   chain: any[],
 *   accountManager: any,
 *   policy?: any,
 *   exclude?: Set<number> | null,
 *   model?: string | null,
 *   visitedHops?: Set<number> | null,
 *   blockedModels?: string[] | null,
 *   allowAgyHop?: boolean,
 *   now?: number,
 * }} params
 */
export function resolveFailoverChainHop({
  chain,
  accountManager,
  policy = null,
  exclude = null,
  model = null,
  visitedHops = null,
  blockedModels = null,
  allowAgyHop = false,
  now = Date.now(),
}) {
  if (!Array.isArray(chain) || chain.length === 0) {
    return { matched: false, trace: [] };
  }
  const visited = visitedHops instanceof Set ? visitedHops : new Set();
  const excluded = exclude instanceof Set ? exclude : new Set();
  const allowedProviders = Array.isArray(policy?.allowedProviders) && policy.allowedProviders.length > 0
    ? policy.allowedProviders
    : null;
  const maxHops = Math.min(chain.length, MAX_FAILOVER_HOPS);
  /** @type {any[]} */
  const trace = [];

  for (let i = 0; i < maxHops; i += 1) {
    const hop = chain[i];
    if (!hop || typeof hop !== 'object') continue;
    if (visited.has(i)) {
      trace.push({ hopIndex: i, target: hop.target, skipped: 'already-visited' });
      continue;
    }

    const target = String(hop.target || '').trim().toLowerCase();
    if (!ALLOWED_FAILOVER_TARGETS.has(target)) {
      trace.push({ hopIndex: i, target, skipped: 'unknown-target' });
      continue;
    }

    if (!isFailoverTargetAllowed(target, allowedProviders)) {
      trace.push({ hopIndex: i, target, skipped: 'provider-not-allowed' });
      continue;
    }

    const mappedModel =
      (typeof hop.model === 'string' && hop.model.trim())
        ? hop.model.trim()
        : (hop.modelMap && typeof hop.modelMap === 'object'
          ? resolveMappedModel(model || '', hop.modelMap)
          : model);

    if (isModelBlocked(mappedModel, blockedModels)) {
      trace.push({ hopIndex: i, target, targetModel: mappedModel, skipped: 'model-blocked' });
      continue;
    }

    if (target === 'agy') {
      if (!allowAgyHop) {
        trace.push({ hopIndex: i, target: 'agy', targetModel: mappedModel, skipped: 'agy-unavailable' });
        continue;
      }
      trace.push({ hopIndex: i, target: 'agy', targetModel: mappedModel, matched: true });
      return {
        matched: true,
        agyHop: true,
        hopIndex: i,
        target: 'agy',
        hopName: hop.name || 'agy',
        targetModel: mappedModel || null,
        account: null,
        provider: 'agy',
        trace,
      };
    }

    const accounts = Array.isArray(accountManager?.accounts) ? accountManager.accounts : [];
    const hopAccountsFilter = Array.isArray(hop.accounts) && hop.accounts.length > 0 ? hop.accounts : null;
    const eligible = [];

    for (const acct of accounts) {
      if (!acct || acct.disabled || !accountAllowsClient(acct, policy?.clientKeyName)) continue;
      if (excluded.has(acct.index)) continue;
      if (!accountMatchesFailoverTarget(acct, target)) continue;
      if (isGrokAccount(acct) && target !== 'grok' && !isGrokModel(mappedModel)) continue;
      if (hopAccountsFilter && !accountManager._accountMatchesAny?.(acct, hopAccountsFilter)) continue;
      if (allowedProviders && !allowedProviders.includes(providerOf(acct)) && !allowedProviders.includes(target)) continue;
      const acctEffectiveModel = acct.modelMap && typeof acct.modelMap === 'object'
        ? resolveMappedModel(mappedModel || '', acct.modelMap)
        : mappedModel;
      if (isModelBlocked(acctEffectiveModel, blockedModels)) continue;
      const unavail = typeof accountManager.inspectUnavailableReadOnly === 'function'
        ? accountManager.inspectUnavailableReadOnly(acct, mappedModel, null, { now, policy: null, exclude: excluded })
        : (typeof accountManager.unavailableReason === 'function'
          ? accountManager.unavailableReason(acct, mappedModel, null)
          : null);
      if (unavail) continue;
      const acctKey = stableAccountKey(acct);
      const cbState = accountManager.circuitBreaker?.statusForAccount?.(acctKey, now)?.state;
      if (cbState === 'open') continue;
      eligible.push(acct);
    }

    if (eligible.length === 0) {
      trace.push({ hopIndex: i, target, targetModel: mappedModel, skipped: 'no-eligible-account' });
      continue;
    }

    const ranked = rankByokCandidates(eligible, {
      mode: policy?.byokSelection || 'priority',
      model: mappedModel,
      latencyTracker: accountManager?.latencyTracker || null,
      now,
    });

    const chosen = ranked[0];
    trace.push({
      hopIndex: i,
      target,
      targetModel: mappedModel,
      account: chosen.name,
      matched: true,
    });
    return {
      matched: true,
      agyHop: false,
      hopIndex: i,
      target,
      hopName: hop.name || target,
      targetModel: mappedModel || null,
      account: chosen,
      provider: providerOf(chosen),
      trace,
    };
  }

  return { matched: false, trace };
}
