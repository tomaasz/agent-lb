// Per-key and per-model routing policy resolution, fail-closed schema validation,
// and O(1)-memory 2-bucket weighted sliding-window RPM rate limiting.

import { isAgyModelName, modelGlobMatches } from './model.js';
import { accountClientName } from './account-access.js';
import {
  validateSubstitutionPolicy,
  effectiveSubstitutionPolicy,
} from './model-substitution.js';
import {
  ALLOWED_FAILOVER_TARGETS,
  BYOK_SELECTION_SET,
  MAX_FAILOVER_HOPS,
  validateByokPricing,
} from './byok-routing.js';
import { PROVIDER_PRESETS, validateByokUpstreamUrl } from './provider.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_FALLBACK_PROVIDERS = new Set(['anthropic', 'codex']);
const ALLOWED_FALLBACK_POOL_KEYS = new Set(['provider', 'accounts', 'name']);
const ALLOWED_FAILOVER_HOP_KEYS = new Set(['target', 'model', 'modelMap', 'accounts', 'name']);
const ALLOWED_ROUTING_POLICY_KEYS = new Set([
  'accountPool',
  'preferredAccounts',
  'fallbackPools',
  'fallbackPolicy',
  'latencyWeight',
  'byokSelection',
  'failoverChain',
]);
const ALLOWED_CIRCUIT_BREAKER_KEYS = new Set([
  'failureThreshold',
  'windowMs',
  'minWindowSamples',
  'errorRateThreshold',
  'baseOpenMs',
  'maxOpenMs',
  'jitterFraction',
]);

const MAX_GLOB_LENGTH = 200;
const MAX_NAME_LENGTH = 128;
const MAX_RPM_LIMIT = 1_000_000;
const MAX_CONCURRENT_STREAMS_LIMIT = 10_000;
const MAX_LATENCY_WEIGHT = 5;
const MAX_DRAIN_MARGIN = 0.5;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be a plain object`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`${label} contains forbidden key "${key}"`);
    }
  }
}

function assertAllowedKeys(obj, allowedSet, label) {
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${label} contains unknown key "${key}"`);
    }
  }
}

function validateGlobPattern(pattern, label) {
  if (typeof pattern !== 'string' || pattern.trim().length === 0) {
    throw new Error(`${label} glob pattern must be a non-empty string`);
  }
  if (pattern.length > MAX_GLOB_LENGTH) {
    throw new Error(`${label} glob pattern exceeds maximum length of ${MAX_GLOB_LENGTH} characters`);
  }
}

function validateStringList(list, label, { allowEmpty = true } = {}) {
  if (!Array.isArray(list)) {
    throw new Error(`${label} must be an array of non-empty strings`);
  }
  if (!allowEmpty && list.length === 0) {
    throw new Error(`${label} must be a non-empty array`);
  }
  for (const item of list) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > MAX_GLOB_LENGTH) {
      throw new Error(`${label} entries must be non-empty strings (<= ${MAX_GLOB_LENGTH} chars)`);
    }
  }
}

function targetsAgyPattern(pattern) {
  const lower = String(pattern || '').trim().toLowerCase();
  if (!lower) return false;
  if (isAgyModelName(lower)) return true;
  if (lower.startsWith('gemini') || lower.includes('gemini')) return true;
  if (lower === 'agy*' || lower.startsWith('agy-')) return true;
  return false;
}

function validateFallbackPools(pools, label) {
  if (!Array.isArray(pools)) {
    throw new Error(`${label} must be an array`);
  }
  for (let i = 0; i < pools.length; i++) {
    const pool = pools[i];
    const itemLabel = `${label}[${i}]`;
    assertPlainObject(pool, itemLabel);
    assertAllowedKeys(pool, ALLOWED_FALLBACK_POOL_KEYS, itemLabel);

    const hasProvider = pool.provider !== undefined && pool.provider !== null;
    const hasAccounts = pool.accounts !== undefined && pool.accounts !== null;

    if (hasProvider) {
      if (typeof pool.provider !== 'string') {
        throw new Error(`${itemLabel}.provider must be a string`);
      }
      if (pool.provider === 'agy') {
        throw new Error(`${itemLabel}.provider cannot target "agy" (AGY isolation boundary)`);
      }
      if (!ALLOWED_FALLBACK_PROVIDERS.has(pool.provider)) {
        throw new Error(`${itemLabel}.provider must be "anthropic" or "codex"`);
      }
    }
    if (hasAccounts) {
      validateStringList(pool.accounts, `${itemLabel}.accounts`, { allowEmpty: false });
    }
    if (pool.name !== undefined && pool.name !== null) {
      if (typeof pool.name !== 'string' || pool.name.trim().length === 0 || pool.name.length > MAX_NAME_LENGTH) {
        throw new Error(`${itemLabel}.name must be a non-empty string (<= ${MAX_NAME_LENGTH} chars)`);
      }
    }
    if (!hasProvider && !hasAccounts) {
      throw new Error(`${itemLabel} must specify provider or non-empty accounts`);
    }
  }
}

function validateLatencyWeight(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_LATENCY_WEIGHT) {
    throw new Error(`${label} must be a finite number between 0 and ${MAX_LATENCY_WEIGHT}`);
  }
}

function validateByokSelection(value, label) {
  if (typeof value !== 'string' || !BYOK_SELECTION_SET.has(value.trim().toLowerCase())) {
    throw new Error(`${label} must be one of: priority, cheapest, fastest`);
  }
}

export function validateFailoverChain(chain, label = 'failoverChain') {
  if (!Array.isArray(chain)) {
    throw new Error(`${label} must be an array`);
  }
  if (chain.length > MAX_FAILOVER_HOPS) {
    throw new Error(`${label} supports at most ${MAX_FAILOVER_HOPS} hops`);
  }
  const seenPairs = new Set();
  for (let i = 0; i < chain.length; i++) {
    const hop = chain[i];
    const itemLabel = `${label}[${i}]`;
    assertPlainObject(hop, itemLabel);
    assertAllowedKeys(hop, ALLOWED_FAILOVER_HOP_KEYS, itemLabel);

    if (typeof hop.target !== 'string' || !hop.target.trim()) {
      throw new Error(`${itemLabel}.target must be a non-empty string`);
    }
    const target = hop.target.trim().toLowerCase();
    if (!ALLOWED_FAILOVER_TARGETS.has(target)) {
      throw new Error(`${itemLabel}.target "${target}" is not a supported failover target`);
    }
    if (hop.model !== undefined && hop.model !== null) {
      if (typeof hop.model !== 'string' || !hop.model.trim() || hop.model.length > MAX_NAME_LENGTH) {
        throw new Error(`${itemLabel}.model must be a non-empty string (<= ${MAX_NAME_LENGTH} chars)`);
      }
      if (target !== 'agy' && isAgyModelName(hop.model.trim())) {
        throw new Error(`${itemLabel}.model cannot target AGY/Gemini model "${hop.model.trim()}" on non-AGY target "${target}"`);
      }
    }
    if (hop.modelMap !== undefined && hop.modelMap !== null) {
      validateAccountModelMap(hop.modelMap, `${itemLabel}.modelMap`);
      if (target !== 'agy') {
        for (const [from, to] of Object.entries(hop.modelMap)) {
          if (isAgyModelName(to)) {
            throw new Error(`${itemLabel}.modelMap["${from}"] cannot target AGY/Gemini model "${to}" on non-AGY target "${target}"`);
          }
        }
      }
    }
    if (hop.accounts !== undefined && hop.accounts !== null) {
      validateStringList(hop.accounts, `${itemLabel}.accounts`, { allowEmpty: false });
    }
    if (hop.name !== undefined && hop.name !== null) {
      if (typeof hop.name !== 'string' || !hop.name.trim() || hop.name.length > MAX_NAME_LENGTH) {
        throw new Error(`${itemLabel}.name must be a non-empty string (<= ${MAX_NAME_LENGTH} chars)`);
      }
    }
    const dedupKey = `${target}::${typeof hop.model === 'string' ? hop.model.trim() : ''}::${Array.isArray(hop.accounts) ? hop.accounts.join(',') : ''}`;
    if (seenPairs.has(dedupKey)) {
      throw new Error(`${itemLabel} duplicates an earlier hop (loop prevented)`);
    }
    seenPairs.add(dedupKey);
  }
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * O(1)-memory per-key 2-bucket weighted sliding-window RPM rate limiter.
 * Bounded to `maxKeys` entries with stale-first then oldest-key eviction.
 */
export class SlidingWindowRpmLimiter {
  constructor({ windowMs = 60_000, maxKeys = 1000, now = () => Date.now() } = {}) {
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new Error('windowMs must be a positive finite number');
    }
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) {
      throw new Error('maxKeys must be a positive safe integer');
    }
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this._now = typeof now === 'function' ? now : () => Date.now();
    /** @type {Map<string, { windowStart: number, prevCount: number, currCount: number }>} */
    this._buckets = new Map();
  }

  get size() {
    return this._buckets.size;
  }

  forget(key) {
    return this._buckets.delete(String(key || 'anonymous'));
  }

  _readWindow(key, ts) {
    const curWindowStart = Math.floor(ts / this.windowMs) * this.windowMs;
    const elapsed = Math.max(0, ts - curWindowStart);
    const prevWeight = (this.windowMs - elapsed) / this.windowMs;
    const entry = this._buckets.get(key);

    let prev = 0;
    let curr = 0;
    if (entry) {
      if (entry.windowStart === curWindowStart) {
        prev = entry.prevCount;
        curr = entry.currCount;
      } else if (entry.windowStart === curWindowStart - this.windowMs) {
        prev = entry.currCount;
        curr = 0;
      } else if (ts < entry.windowStart) {
        // Clock skew backwards: preserve counters fail-safe
        prev = entry.prevCount;
        curr = entry.currCount;
      }
    }

    const weighted = prev * prevWeight + curr;
    return { curWindowStart, elapsed, prevWeight, prev, curr, weighted };
  }

  _computeRetryAfterSec(prev, curr, elapsed, maxRpm) {
    const maxRetrySec = Math.max(1, Math.ceil(this.windowMs / 1000));
    let waitMs;
    if (curr >= maxRpm) {
      const remainingCurrent = Math.max(1, this.windowMs - elapsed);
      const overflowExtra = curr > maxRpm ? (this.windowMs * (curr - maxRpm)) / curr : 0;
      waitMs = remainingCurrent + overflowExtra;
    } else if (prev > 0) {
      const targetElapsed = (this.windowMs * (prev - (maxRpm - curr))) / prev;
      waitMs = Math.max(1, targetElapsed - elapsed);
    } else {
      waitMs = Math.max(1, this.windowMs - elapsed);
    }
    return Math.max(1, Math.min(maxRetrySec, Math.ceil(waitMs / 1000)));
  }

  _evictIfNeeded(curWindowStart) {
    if (this._buckets.size < this.maxKeys) return;
    // Pass 1: evict stale entries (>= 2 windows old, zero weight remaining)
    const staleCutoff = curWindowStart - 2 * this.windowMs;
    for (const [k, entry] of this._buckets) {
      if (entry.windowStart <= staleCutoff) {
        this._buckets.delete(k);
      }
    }
    // Pass 2: if still at cap, evict oldest entries (insertion/LRU order)
    while (this._buckets.size >= this.maxKeys) {
      const oldestKey = this._buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this._buckets.delete(oldestKey);
    }
  }

  /**
   * Pure zero-mutation read of current RPM state for `key`.
   */
  peek(key, maxRpm, now = this._now()) {
    if (!Number.isSafeInteger(maxRpm) || maxRpm <= 0) {
      return {
        allowed: true,
        status: 200,
        limit: null,
        current: 0,
        remaining: null,
        retryAfterSec: 0,
      };
    }
    const k = String(key || 'anonymous');
    const { elapsed, prev, curr, weighted } = this._readWindow(k, now);
    const allowed = weighted < maxRpm;
    return {
      allowed,
      status: allowed ? 200 : 429,
      limit: maxRpm,
      current: round2(weighted),
      remaining: allowed ? Math.max(0, Math.ceil(maxRpm - weighted)) : 0,
      retryAfterSec: allowed ? 0 : this._computeRetryAfterSec(prev, curr, elapsed, maxRpm),
    };
  }

  /**
   * Pure read-only status summary (alias for `peek`).
   */
  status(key, maxRpm, now = this._now()) {
    return this.peek(key, maxRpm, now);
  }

  /**
   * Atomically check limit and record one request when allowed.
   * When denied, returns `status: 429` and `retryAfterSec >= 1` without incrementing.
   */
  checkAndRecord(key, maxRpm, now = this._now()) {
    if (!Number.isSafeInteger(maxRpm) || maxRpm <= 0) {
      return {
        allowed: true,
        status: 200,
        limit: null,
        current: 0,
        remaining: null,
        retryAfterSec: 0,
      };
    }
    const k = String(key || 'anonymous');
    const { curWindowStart, elapsed, prevWeight, prev, curr, weighted } = this._readWindow(k, now);

    if (weighted >= maxRpm) {
      return {
        allowed: false,
        status: 429,
        limit: maxRpm,
        current: round2(weighted),
        remaining: 0,
        retryAfterSec: this._computeRetryAfterSec(prev, curr, elapsed, maxRpm),
      };
    }

    if (!this._buckets.has(k)) {
      this._evictIfNeeded(curWindowStart);
    } else {
      // Refresh LRU insertion position in O(1)
      this._buckets.delete(k);
    }

    const nextCurr = curr + 1;
    const nextWindowStart = Math.max(curWindowStart, 0);
    this._buckets.set(k, {
      windowStart: nextWindowStart,
      prevCount: prev,
      currCount: nextCurr,
    });

    const afterWeighted = prev * prevWeight + nextCurr;
    return {
      allowed: true,
      status: 200,
      limit: maxRpm,
      current: round2(afterWeighted),
      remaining: Math.max(0, Math.floor(maxRpm - afterWeighted + 1e-9)),
      retryAfterSec: 0,
    };
  }
}

/**
 * Validate `config.routes` fail-closed.
 */
export function validateRoutesTable(routes) {
  if (!Array.isArray(routes)) {
    throw new Error('routes must be an array');
  }
  const seenNames = new Set();
  for (let i = 0; i < routes.length; i++) {
    const route = routes[i];
    const label = `routes[${i}]`;
    assertPlainObject(route, label);

    if (typeof route.name !== 'string' || route.name.trim().length === 0 || route.name.length > MAX_NAME_LENGTH) {
      throw new Error(`${label}.name must be a non-empty string (<= ${MAX_NAME_LENGTH} chars)`);
    }
    if (seenNames.has(route.name)) {
      throw new Error(`duplicate route name "${route.name}"`);
    }
    seenNames.add(route.name);

    let patterns;
    if (typeof route.match === 'string') {
      validateGlobPattern(route.match, `${label}.match`);
      patterns = [route.match];
    } else if (Array.isArray(route.match) && route.match.length > 0) {
      for (let j = 0; j < route.match.length; j++) {
        validateGlobPattern(route.match[j], `${label}.match[${j}]`);
      }
      patterns = route.match;
    } else {
      throw new Error(`${label}.match must be a non-empty glob string or non-empty array of glob strings`);
    }

    if (route.accounts !== undefined && route.accounts !== null) {
      validateStringList(route.accounts, `${label}.accounts`, { allowEmpty: true });
    }
    if (route.preferredAccounts !== undefined && route.preferredAccounts !== null) {
      validateStringList(route.preferredAccounts, `${label}.preferredAccounts`, { allowEmpty: true });
    }
    if (route.bucket !== undefined && route.bucket !== null) {
      if (typeof route.bucket !== 'string' || route.bucket.trim().length === 0 || route.bucket.length > MAX_NAME_LENGTH) {
        throw new Error(`${label}.bucket must be a non-empty string (<= ${MAX_NAME_LENGTH} chars)`);
      }
    }
    if (route.color !== undefined && route.color !== null && typeof route.color !== 'string') {
      throw new Error(`${label}.color must be a string`);
    }
    if (route.latencyWeight !== undefined && route.latencyWeight !== null) {
      validateLatencyWeight(route.latencyWeight, `${label}.latencyWeight`);
    }
    if (route.fallbackPools !== undefined && route.fallbackPools !== null) {
      validateFallbackPools(route.fallbackPools, `${label}.fallbackPools`);
    }
    if (route.fallbackPolicy !== undefined && route.fallbackPolicy !== null) {
      validateSubstitutionPolicy(route.fallbackPolicy);
    }

    const matchesAgy = patterns.some(targetsAgyPattern);
    if (matchesAgy) {
      const hasFallbackPools = Array.isArray(route.fallbackPools) && route.fallbackPools.length > 0;
      const hasFallbackPolicy = route.fallbackPolicy !== undefined && route.fallbackPolicy !== null;
      if (hasFallbackPools || hasFallbackPolicy) {
        throw new Error(`${label} targeting AGY/Gemini models cannot configure fallbackPools or fallbackPolicy`);
      }
    }
  }
}

/**
 * Validate per-client-key limits and `routingPolicy` fail-closed.
 */
export function validateClientRoutingPolicy(entry, label = 'clientKey') {
  assertPlainObject(entry, label);

  if (entry.maxRpm !== undefined && entry.maxRpm !== null) {
    if (!Number.isSafeInteger(entry.maxRpm) || entry.maxRpm < 1 || entry.maxRpm > MAX_RPM_LIMIT) {
      throw new Error(`${label}.maxRpm must be an integer between 1 and ${MAX_RPM_LIMIT}`);
    }
  }

  if (entry.maxConcurrentStreams !== undefined && entry.maxConcurrentStreams !== null) {
    if (
      !Number.isSafeInteger(entry.maxConcurrentStreams) ||
      entry.maxConcurrentStreams < 1 ||
      entry.maxConcurrentStreams > MAX_CONCURRENT_STREAMS_LIMIT
    ) {
      throw new Error(
        `${label}.maxConcurrentStreams must be an integer between 1 and ${MAX_CONCURRENT_STREAMS_LIMIT}`,
      );
    }
  }

  if (entry.routingPolicy !== undefined && entry.routingPolicy !== null) {
    const rp = entry.routingPolicy;
    const rpLabel = `${label}.routingPolicy`;
    assertPlainObject(rp, rpLabel);
    assertAllowedKeys(rp, ALLOWED_ROUTING_POLICY_KEYS, rpLabel);

    if (rp.accountPool !== undefined && rp.accountPool !== null) {
      validateStringList(rp.accountPool, `${rpLabel}.accountPool`, { allowEmpty: true });
    }
    if (rp.preferredAccounts !== undefined && rp.preferredAccounts !== null) {
      validateStringList(rp.preferredAccounts, `${rpLabel}.preferredAccounts`, { allowEmpty: true });
    }
    if (rp.fallbackPools !== undefined && rp.fallbackPools !== null) {
      validateFallbackPools(rp.fallbackPools, `${rpLabel}.fallbackPools`);
    }
    if (rp.fallbackPolicy !== undefined && rp.fallbackPolicy !== null) {
      validateSubstitutionPolicy(rp.fallbackPolicy);
    }
    if (rp.latencyWeight !== undefined && rp.latencyWeight !== null) {
      validateLatencyWeight(rp.latencyWeight, `${rpLabel}.latencyWeight`);
    }
    if (rp.byokSelection !== undefined && rp.byokSelection !== null) {
      validateByokSelection(rp.byokSelection, `${rpLabel}.byokSelection`);
    }
    if (rp.failoverChain !== undefined && rp.failoverChain !== null) {
      validateFailoverChain(rp.failoverChain, `${rpLabel}.failoverChain`);
    }
  }
}

/**
 * Validate `accounts[].modelMap` fail-closed.
 */
export function validateAccountModelMap(modelMap, label = 'modelMap') {
  assertPlainObject(modelMap, label);
  for (const [from, to] of Object.entries(modelMap)) {
    if (typeof from !== 'string' || from.trim().length === 0 || from.length > MAX_GLOB_LENGTH) {
      throw new Error(`${label} keys must be non-empty model names (<= ${MAX_GLOB_LENGTH} chars)`);
    }
    if (typeof to !== 'string' || to.trim().length === 0 || to.length > MAX_GLOB_LENGTH) {
      throw new Error(`${label}["${from}"] must be a non-empty model name (<= ${MAX_GLOB_LENGTH} chars)`);
    }
    if (isAgyModelName(from) && !isAgyModelName(to)) {
      throw new Error(`${label} cannot remap AGY/Gemini model "${from}" to non-AGY model "${to}"`);
    }
  }
}

/**
 * Validate `autoDrainMargin` fail-closed.
 */
export function validateDrainConfig(autoDrainMargin) {
  if (
    typeof autoDrainMargin !== 'number' ||
    !Number.isFinite(autoDrainMargin) ||
    autoDrainMargin < 0 ||
    autoDrainMargin > MAX_DRAIN_MARGIN
  ) {
    throw new Error(`autoDrainMargin must be a finite number between 0 and ${MAX_DRAIN_MARGIN}`);
  }
}

/**
 * Validate `circuitBreaker` config fail-closed.
 */
export function validateCircuitBreakerConfig(cfg) {
  if (cfg === undefined || cfg === null) return;
  assertPlainObject(cfg, 'circuitBreaker');
  assertAllowedKeys(cfg, ALLOWED_CIRCUIT_BREAKER_KEYS, 'circuitBreaker');

  if (cfg.failureThreshold !== undefined) {
    if (!Number.isSafeInteger(cfg.failureThreshold) || cfg.failureThreshold < 1 || cfg.failureThreshold > 100) {
      throw new Error('circuitBreaker.failureThreshold must be an integer between 1 and 100');
    }
  }
  if (cfg.windowMs !== undefined) {
    if (typeof cfg.windowMs !== 'number' || !Number.isFinite(cfg.windowMs) || cfg.windowMs < 1000 || cfg.windowMs > 3_600_000) {
      throw new Error('circuitBreaker.windowMs must be a finite number between 1000 and 3600000');
    }
  }
  if (cfg.minWindowSamples !== undefined) {
    if (!Number.isSafeInteger(cfg.minWindowSamples) || cfg.minWindowSamples < 1 || cfg.minWindowSamples > 1000) {
      throw new Error('circuitBreaker.minWindowSamples must be an integer between 1 and 1000');
    }
  }
  if (cfg.errorRateThreshold !== undefined) {
    if (
      typeof cfg.errorRateThreshold !== 'number' ||
      !Number.isFinite(cfg.errorRateThreshold) ||
      cfg.errorRateThreshold <= 0 ||
      cfg.errorRateThreshold > 1
    ) {
      throw new Error('circuitBreaker.errorRateThreshold must be a finite number in (0, 1]');
    }
  }
  if (cfg.baseOpenMs !== undefined) {
    if (
      typeof cfg.baseOpenMs !== 'number' ||
      !Number.isFinite(cfg.baseOpenMs) ||
      cfg.baseOpenMs < 1000 ||
      cfg.baseOpenMs > 3_600_000
    ) {
      throw new Error('circuitBreaker.baseOpenMs must be a finite number between 1000 and 3600000');
    }
  }
  if (cfg.maxOpenMs !== undefined) {
    const minAllowed = cfg.baseOpenMs !== undefined ? cfg.baseOpenMs : 1000;
    if (
      typeof cfg.maxOpenMs !== 'number' ||
      !Number.isFinite(cfg.maxOpenMs) ||
      cfg.maxOpenMs < minAllowed ||
      cfg.maxOpenMs > 86_400_000
    ) {
      throw new Error(`circuitBreaker.maxOpenMs must be a finite number between ${minAllowed} and 86400000`);
    }
  }
  if (cfg.jitterFraction !== undefined) {
    if (
      typeof cfg.jitterFraction !== 'number' ||
      !Number.isFinite(cfg.jitterFraction) ||
      cfg.jitterFraction < 0 ||
      cfg.jitterFraction > 0.9
    ) {
      throw new Error('circuitBreaker.jitterFraction must be a finite number between 0 and 0.9');
    }
  }
}

/**
 * Orchestrate fail-closed validation across all Phase 7 routing policy fields on a candidate config.
 */
export function validateRoutingPolicies(candidate) {
  assertPlainObject(candidate, 'config');

  if (candidate.routes !== undefined && candidate.routes !== null) {
    validateRoutesTable(candidate.routes);
  }
  if (candidate.fallbackPolicy !== undefined && candidate.fallbackPolicy !== null) {
    validateSubstitutionPolicy(candidate.fallbackPolicy);
  }
  if (candidate.autoDrainMargin !== undefined && candidate.autoDrainMargin !== null) {
    validateDrainConfig(candidate.autoDrainMargin);
  }
  if (candidate.circuitBreaker !== undefined && candidate.circuitBreaker !== null) {
    validateCircuitBreakerConfig(candidate.circuitBreaker);
  }
  if (candidate.blockedModels !== undefined && candidate.blockedModels !== null) {
    if (!Array.isArray(candidate.blockedModels)) {
      throw new Error('blockedModels must be an array of glob strings');
    }
    for (let i = 0; i < candidate.blockedModels.length; i++) {
      validateGlobPattern(candidate.blockedModels[i], `blockedModels[${i}]`);
    }
  }
  if (candidate.proxy !== undefined && candidate.proxy !== null) {
    assertPlainObject(candidate.proxy, 'config.proxy');
    if (candidate.proxy.clientKeys !== undefined && candidate.proxy.clientKeys !== null) {
      if (!Array.isArray(candidate.proxy.clientKeys)) {
        throw new Error('config.proxy.clientKeys must be an array');
      }
      for (let i = 0; i < candidate.proxy.clientKeys.length; i++) {
        validateClientRoutingPolicy(candidate.proxy.clientKeys[i], `config.proxy.clientKeys[${i}]`);
      }
    }
    if (candidate.proxy.clientGroups !== undefined && candidate.proxy.clientGroups !== null) {
      if (!Array.isArray(candidate.proxy.clientGroups)) {
        throw new Error('config.proxy.clientGroups must be an array');
      }
      const seenGroupNames = new Set();
      for (let i = 0; i < candidate.proxy.clientGroups.length; i++) {
        const grp = candidate.proxy.clientGroups[i];
        assertPlainObject(grp, `config.proxy.clientGroups[${i}]`);
        if (typeof grp.name !== 'string' || !grp.name || grp.name !== grp.name.trim() || grp.name.length > 80) {
          throw new Error(`config.proxy.clientGroups[${i}].name must be a non-empty trimmed string (max 80 chars)`);
        }
        const key = grp.name.toLowerCase();
        if (seenGroupNames.has(key)) {
          throw new Error(`config.proxy.clientGroups[${i}].name duplicates an existing group`);
        }
        seenGroupNames.add(key);
        if (!Array.isArray(grp.clients) ||
            grp.clients.some(name => typeof name !== 'string' || !name || name !== name.trim())) {
          throw new Error(`config.proxy.clientGroups[${i}].clients must be an array of exact client key names`);
        }
      }
    }
  }
  if (candidate.accounts !== undefined && candidate.accounts !== null) {
    if (!Array.isArray(candidate.accounts)) {
      throw new Error('config.accounts must be an array');
    }
    for (let i = 0; i < candidate.accounts.length; i++) {
      const acct = candidate.accounts[i];
      if (acct !== null && acct !== undefined) {
        assertPlainObject(acct, `config.accounts[${i}]`);
        if (acct.allowedClients !== undefined && (!Array.isArray(acct.allowedClients) ||
            acct.allowedClients.some(name => typeof name !== 'string' || !name || name !== name.trim()))) {
          throw new Error(`config.accounts[${i}].allowedClients must be an array of exact client key names`);
        }
        if (acct.allowedClientGroups !== undefined && (!Array.isArray(acct.allowedClientGroups) ||
            acct.allowedClientGroups.some(name => typeof name !== 'string' || !name || name !== name.trim()))) {
          throw new Error(`config.accounts[${i}].allowedClientGroups must be an array of exact client group names`);
        }
        if (acct.modelMap !== undefined && acct.modelMap !== null) {
          validateAccountModelMap(acct.modelMap, `config.accounts[${i}].modelMap`);
        }
        if (acct.preset !== undefined && acct.preset !== null) {
          if (typeof acct.preset !== 'string' || !Object.hasOwn(PROVIDER_PRESETS, acct.preset.trim().toLowerCase())) {
            throw new Error(`config.accounts[${i}].preset is unknown`);
          }
        }
        if (acct.allowPrivateUpstream !== undefined && typeof acct.allowPrivateUpstream !== 'boolean') {
          throw new Error(`config.accounts[${i}].allowPrivateUpstream must be a boolean`);
        }
        if (acct.byokPricing !== undefined && acct.byokPricing !== null) {
          validateByokPricing(acct.byokPricing, `config.accounts[${i}].byokPricing`);
        }
        if (acct.upstream !== undefined && acct.upstream !== null && String(acct.upstream).trim() !== '') {
          const rawUp = String(acct.upstream).trim();
          const isLegacyLoopback = !acct.preset && acct.allowPrivateUpstream !== false &&
            /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawUp);
          validateByokUpstreamUrl(rawUp, {
            allowPrivateUpstream: Boolean(acct.allowPrivateUpstream) || isLegacyLoopback,
          });
        }
      }
    }
  }
}

function cloneFallbackPools(pools) {
  if (!Array.isArray(pools)) return [];
  const out = [];
  for (const pool of pools) {
    if (!pool || typeof pool !== 'object') continue;
    if (pool.provider === 'agy') continue;
    const item = {};
    if (typeof pool.name === 'string' && pool.name.trim()) item.name = pool.name;
    if (typeof pool.provider === 'string' && ALLOWED_FALLBACK_PROVIDERS.has(pool.provider)) {
      item.provider = pool.provider;
    }
    if (Array.isArray(pool.accounts) && pool.accounts.length > 0) {
      item.accounts = [...pool.accounts];
    }
    if (item.provider || item.accounts) out.push(item);
  }
  return out;
}

function cloneFailoverChain(chain) {
  if (!Array.isArray(chain)) return [];
  const out = [];
  for (const hop of chain) {
    if (!hop || typeof hop !== 'object') continue;
    const target = typeof hop.target === 'string' ? hop.target.trim().toLowerCase() : '';
    if (!ALLOWED_FAILOVER_TARGETS.has(target)) continue;
    const item = { target };
    if (typeof hop.name === 'string' && hop.name.trim()) item.name = hop.name.trim();
    if (typeof hop.model === 'string' && hop.model.trim()) item.model = hop.model.trim();
    if (hop.modelMap && typeof hop.modelMap === 'object') item.modelMap = { ...hop.modelMap };
    if (Array.isArray(hop.accounts) && hop.accounts.length > 0) item.accounts = [...hop.accounts];
    out.push(item);
  }
  return out.slice(0, MAX_FAILOVER_HOPS);
}

function findMatchingRoute(routes, model) {
  if (typeof model !== 'string' || !model || !Array.isArray(routes)) return null;
  for (const route of routes) {
    if (!route || typeof route !== 'object') continue;
    const patterns = Array.isArray(route.match) ? route.match : [route.match];
    if (patterns.some((g) => typeof g === 'string' && g.length > 0 && modelGlobMatches(g, model))) {
      return route;
    }
  }
  return null;
}

/**
 * Resolve effective routing policy with strict precedence:
 *   client key policy > matched route > global config.
 * Enforces inviolable AGY isolation whenever `isAgyModelName(model)` is true.
 */
export function resolveEffectivePolicy({
  clientEntry = null,
  model = null,
  provider = null,
  config = {},
} = {}) {
  const agyIsolated = isAgyModelName(model);
  const matchedRoute = findMatchingRoute(config?.routes, model);
  const keyPolicy = clientEntry?.routingPolicy && typeof clientEntry.routingPolicy === 'object'
    ? clientEntry.routingPolicy
    : null;

  const allowedProviders = Array.isArray(clientEntry?.allowedProviders)
    ? [...clientEntry.allowedProviders]
    : null;

  let accountPool = null;
  if (Array.isArray(keyPolicy?.accountPool) && keyPolicy.accountPool.length > 0) {
    accountPool = [...keyPolicy.accountPool];
  } else if (Array.isArray(matchedRoute?.accounts) && matchedRoute.accounts.length > 0) {
    accountPool = [...matchedRoute.accounts];
  }

  let preferredAccounts = [];
  if (Array.isArray(keyPolicy?.preferredAccounts) && keyPolicy.preferredAccounts.length > 0) {
    preferredAccounts = [...keyPolicy.preferredAccounts];
  } else if (Array.isArray(matchedRoute?.preferredAccounts) && matchedRoute.preferredAccounts.length > 0) {
    preferredAccounts = [...matchedRoute.preferredAccounts];
  }

  let fallbackPools = [];
  if (!agyIsolated) {
    if (Array.isArray(keyPolicy?.fallbackPools)) {
      fallbackPools = cloneFallbackPools(keyPolicy.fallbackPools);
    } else if (Array.isArray(matchedRoute?.fallbackPools)) {
      fallbackPools = cloneFallbackPools(matchedRoute.fallbackPools);
    }
  }

  const fallbackPolicy = agyIsolated
    ? null
    : effectiveSubstitutionPolicy(
        keyPolicy?.fallbackPolicy,
        matchedRoute?.fallbackPolicy,
        config?.fallbackPolicy,
      );

  const latencyWeight =
    keyPolicy?.latencyWeight ??
    matchedRoute?.latencyWeight ??
    config?.adaptiveDistribution?.latencyWeight ??
    null;

  const byokSelection =
    typeof keyPolicy?.byokSelection === 'string' && BYOK_SELECTION_SET.has(keyPolicy.byokSelection.trim().toLowerCase())
      ? keyPolicy.byokSelection.trim().toLowerCase()
      : 'priority';

  const failoverChain = agyIsolated
    ? []
    : (Array.isArray(keyPolicy?.failoverChain) ? cloneFailoverChain(keyPolicy.failoverChain) : []);

  const maxRpm = clientEntry?.maxRpm ?? null;
  const maxConcurrentStreams = clientEntry?.maxConcurrentStreams ?? null;

  let matchedRule = null;
  if (matchedRoute?.name) {
    matchedRule = matchedRoute.name;
  } else if (keyPolicy) {
    matchedRule = clientEntry?.name ? `client:${clientEntry.name}` : 'client-policy';
  }

  return {
    agyIsolated,
    provider: provider || null,
    allowedProviders,
    clientKeyName: accountClientName(clientEntry, config?.proxy),
    accountPool,
    preferredAccounts,
    fallbackPools,
    fallbackPolicy,
    latencyWeight,
    byokSelection,
    failoverChain,
    maxRpm,
    maxConcurrentStreams,
    matchedRule,
  };
}
