// Per-(accountKey, modelFamily) 3-state circuit breaker and strict upstream
// failure taxonomy (ROUTE-01).
//
// Pure, clock- and RNG-injectable state machine with zero external
// dependencies. Isolates degraded (accountKey, modelFamily) pairs through
// closed -> open -> half-open states with jittered exponential backoff and
// single-probe half-open leases so healthy siblings continue serving traffic.

import { modelFamily } from './model.js';

export const CB_STATES = Object.freeze({
  CLOSED: 'closed',
  OPEN: 'open',
  HALF_OPEN: 'half-open',
});

export const DEFAULT_CB_OPTIONS = Object.freeze({
  failureThreshold: 3,
  windowMs: 60_000,
  minWindowSamples: 6,
  errorRateThreshold: 0.5,
  baseOpenMs: 30_000,
  maxOpenMs: 300_000,
  jitterFraction: 0.25,
  maxEntries: 2048,
});

const AGY_EXCLUDED_CODES = new Set([
  'AGY_QUEUE_FULL',
  'AGY_QUEUE_TIMEOUT',
]);

const AGY_EXCLUDED_REASONS = new Set([
  'bridge_auth',
  'overloaded',
  'request_error',
  'queue_busy',
]);

const STALE_SOCKET_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
]);

const UPSTREAM_TIMEOUT_CODES = new Set([
  'AGENTLB_HEADERS_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'AGENTLB_BODY_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const HOST_TRANSIENT_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
]);

const SSE_TRIPPING_ERROR_TYPES = new Set([
  'server_error',
  'overloaded_error',
  'server_is_overloaded',
  'internal_error',
  'api_error',
]);

function extractErrorCodes(signal) {
  const codes = new Set();
  const add = (c) => {
    if (typeof c === 'string' && c.length > 0) codes.add(c);
  };
  add(signal.code);
  const err = signal.err;
  if (err && typeof err === 'object') {
    add(err.code);
    add(err.cause?.code);
    for (const list of [err.errors, err.cause?.errors]) {
      if (!Array.isArray(list)) continue;
      for (const sub of list) {
        if (sub && typeof sub === 'object') {
          add(sub.code);
          add(sub.cause?.code);
        }
      }
    }
  }
  return codes;
}

function hasAnyCode(codes, targetSet) {
  for (const c of codes) {
    if (targetSet.has(c)) return true;
  }
  return false;
}

/**
 * Classify an upstream failure signal into `{ trips: boolean, reason: string }`.
 *
 * Strictly excludes client 4xx (including all 429 variants), client aborts,
 * local proxy admission overload, reused stale-socket retries, single-host
 * DNS/network outages, and all AGY bridge-local / queue errors so noisy
 * clients or local transient blips cannot trip circuit breakers.
 */
export function classifyCircuitFailure(signal) {
  if (!signal || typeof signal !== 'object') {
    return { trips: false, reason: 'invalid-signal' };
  }

  const codes = extractErrorCodes(signal);
  const status = typeof signal.status === 'number' && Number.isFinite(signal.status)
    ? signal.status
    : null;
  const reusedSocket = Boolean(signal.reusedSocket || signal.err?.reusedSocket);

  // 1. Strict exclusions (highest precedence)
  if (signal.provider === 'agy') {
    return { trips: false, reason: 'agy-isolated' };
  }
  if (hasAnyCode(codes, AGY_EXCLUDED_CODES)) {
    return { trips: false, reason: 'agy-queue' };
  }
  if (typeof signal.agyReason === 'string' && AGY_EXCLUDED_REASONS.has(signal.agyReason)) {
    return { trips: false, reason: `agy-${signal.agyReason}` };
  }
  if (codes.has('AGENTLB_CLIENT_GONE')) {
    return { trips: false, reason: 'client-gone' };
  }
  if (codes.has('AGENTLB_UPSTREAM_OVERLOADED')) {
    return { trips: false, reason: 'upstream-overloaded' };
  }
  if (reusedSocket && hasAnyCode(codes, STALE_SOCKET_CODES)) {
    return { trips: false, reason: 'stale-socket' };
  }
  if (signal.isQuotaLimit === true || signal.sseErrorType === 'usage_limit_reached') {
    return { trips: false, reason: 'quota-limit' };
  }
  if (signal.requestScoped === true) {
    return { trips: false, reason: 'request-scoped' };
  }
  if (status !== null && status >= 400 && status < 500) {
    return { trips: false, reason: status === 429 ? 'rate-limit-429' : 'client-4xx' };
  }

  // 2. Explicit tripping signals evaluated BEFORE generic isTransient exclusion
  if (hasAnyCode(codes, UPSTREAM_TIMEOUT_CODES)) {
    return { trips: true, reason: 'upstream-timeout' };
  }
  if (status !== null && status >= 500) {
    return { trips: true, reason: `upstream-http-${status}` };
  }
  if (typeof signal.sseErrorType === 'string' && SSE_TRIPPING_ERROR_TYPES.has(signal.sseErrorType)) {
    return { trips: true, reason: `sse-${signal.sseErrorType}` };
  }

  // 3. Single-host network/DNS transient and remaining generic transient blips
  if (!signal.otherHostAvailable && hasAnyCode(codes, HOST_TRANSIENT_CODES)) {
    return { trips: false, reason: 'host-transient' };
  }
  if (signal.isTransient === true) {
    return { trips: false, reason: 'transient' };
  }

  // 4. Non-transient account-specific transport errors
  if (codes.size > 0 || signal.err) {
    return { trips: true, reason: 'transport-error' };
  }

  return { trips: false, reason: 'unclassified' };
}

function normalizeAccountKey(accountKey) {
  return typeof accountKey === 'string' && accountKey.length > 0 ? accountKey : 'unknown';
}

function deriveView(entry, now) {
  if (!entry) {
    return {
      state: CB_STATES.CLOSED,
      probeInFlight: false,
      consecutiveFailures: 0,
      tripCount: 0,
      openUntil: null,
      remainingMs: 0,
    };
  }
  if (entry.state === CB_STATES.OPEN) {
    if (entry.openUntil !== null && now < entry.openUntil) {
      return {
        state: CB_STATES.OPEN,
        probeInFlight: false,
        consecutiveFailures: entry.consecutiveFailures,
        tripCount: entry.tripCount,
        openUntil: entry.openUntil,
        remainingMs: entry.openUntil - now,
      };
    }
    return {
      state: CB_STATES.HALF_OPEN,
      probeInFlight: entry.probeInFlight,
      consecutiveFailures: entry.consecutiveFailures,
      tripCount: entry.tripCount,
      openUntil: entry.openUntil,
      remainingMs: 0,
    };
  }
  if (entry.state === CB_STATES.HALF_OPEN) {
    return {
      state: CB_STATES.HALF_OPEN,
      probeInFlight: entry.probeInFlight,
      consecutiveFailures: entry.consecutiveFailures,
      tripCount: entry.tripCount,
      openUntil: entry.openUntil,
      remainingMs: 0,
    };
  }
  return {
    state: CB_STATES.CLOSED,
    probeInFlight: false,
    consecutiveFailures: entry.consecutiveFailures,
    tripCount: entry.tripCount,
    openUntil: null,
    remainingMs: 0,
  };
}

export class CircuitBreaker {
  constructor(opts = {}) {
    this._now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this._random = typeof opts.random === 'function' ? opts.random : Math.random;
    this.opts = { ...DEFAULT_CB_OPTIONS };
    this._entries = new Map();
    this.configure(opts);
  }

  configure(opts = {}) {
    if (!opts || typeof opts !== 'object') return;
    if (Number.isInteger(opts.failureThreshold) && opts.failureThreshold >= 1) {
      this.opts.failureThreshold = opts.failureThreshold;
    }
    if (typeof opts.windowMs === 'number' && Number.isFinite(opts.windowMs) && opts.windowMs > 0) {
      this.opts.windowMs = opts.windowMs;
    }
    if (Number.isInteger(opts.minWindowSamples) && opts.minWindowSamples >= 1) {
      this.opts.minWindowSamples = opts.minWindowSamples;
    }
    if (typeof opts.errorRateThreshold === 'number' && Number.isFinite(opts.errorRateThreshold)
      && opts.errorRateThreshold > 0 && opts.errorRateThreshold <= 1) {
      this.opts.errorRateThreshold = opts.errorRateThreshold;
    }
    if (typeof opts.baseOpenMs === 'number' && Number.isFinite(opts.baseOpenMs) && opts.baseOpenMs > 0) {
      this.opts.baseOpenMs = opts.baseOpenMs;
    }
    if (typeof opts.maxOpenMs === 'number' && Number.isFinite(opts.maxOpenMs) && opts.maxOpenMs > 0) {
      this.opts.maxOpenMs = opts.maxOpenMs;
    }
    if (this.opts.maxOpenMs < this.opts.baseOpenMs) {
      this.opts.maxOpenMs = this.opts.baseOpenMs;
    }
    if (typeof opts.jitterFraction === 'number' && Number.isFinite(opts.jitterFraction)
      && opts.jitterFraction >= 0 && opts.jitterFraction <= 1) {
      this.opts.jitterFraction = opts.jitterFraction;
    }
    if (Number.isInteger(opts.maxEntries) && opts.maxEntries >= 1) {
      this.opts.maxEntries = opts.maxEntries;
    }
    this._evictToLimit(this._now());
  }

  get size() {
    return this._entries.size;
  }

  _makeKey(accountKey, family) {
    const acct = normalizeAccountKey(accountKey);
    const fam = modelFamily(family);
    return { acct, fam, key: `${acct}\0${fam}` };
  }

  _evictToLimit(now) {
    while (this._entries.size > this.opts.maxEntries) {
      let evictKey = null;
      for (const [k, entry] of this._entries) {
        if (deriveView(entry, now).state === CB_STATES.CLOSED) {
          evictKey = k;
          break;
        }
      }
      if (evictKey === null) {
        evictKey = this._entries.keys().next().value;
      }
      this._entries.delete(evictKey);
    }
  }

  _getOrCreate(accountKey, family, now) {
    const { acct, fam, key } = this._makeKey(accountKey, family);
    let entry = this._entries.get(key);
    if (!entry) {
      if (this._entries.size >= this.opts.maxEntries) {
        // Reserve one slot before inserting
        const savedMax = this.opts.maxEntries;
        this.opts.maxEntries = Math.max(0, savedMax - 1);
        this._evictToLimit(now);
        this.opts.maxEntries = savedMax;
      }
      const winCap = Math.max(64, this.opts.minWindowSamples * 2);
      entry = {
        accountKey: acct,
        family: fam,
        state: CB_STATES.CLOSED,
        consecutiveFailures: 0,
        tripCount: 0,
        openUntil: null,
        probeInFlight: false,
        probeToken: 0,
        lastActivityAt: now,
        winTs: new Float64Array(winCap),
        winFailed: new Uint8Array(winCap),
        winHead: 0,
        winCount: 0,
      };
      this._entries.set(key, entry);
    }
    return entry;
  }

  _recordWindowOutcome(entry, now, failed) {
    const cap = entry.winTs.length;
    entry.winTs[entry.winHead] = now;
    entry.winFailed[entry.winHead] = failed ? 1 : 0;
    entry.winHead = (entry.winHead + 1) % cap;
    if (entry.winCount < cap) entry.winCount += 1;
  }

  _windowErrorRateTripped(entry, now) {
    const cutoff = now - this.opts.windowMs;
    const cap = entry.winTs.length;
    let total = 0;
    let failures = 0;
    for (let i = 0; i < entry.winCount; i++) {
      const idx = (entry.winHead - 1 - i + cap) % cap;
      if (entry.winTs[idx] < cutoff) continue;
      total += 1;
      if (entry.winFailed[idx]) failures += 1;
    }
    return total >= this.opts.minWindowSamples && (failures / total) >= this.opts.errorRateThreshold;
  }

  _openEntry(entry, now) {
    entry.tripCount += 1;
    entry.state = CB_STATES.OPEN;
    entry.probeInFlight = false;
    const expDelay = Math.min(
      this.opts.maxOpenMs,
      this.opts.baseOpenMs * (2 ** Math.max(0, entry.tripCount - 1)),
    );
    const jitterMult = 1 + (this._random() * 2 - 1) * this.opts.jitterFraction;
    const delayMs = Math.max(1, Math.round(expDelay * jitterMult));
    entry.openUntil = now + delayMs;
    entry.winHead = 0;
    entry.winCount = 0;
  }

  /** Pure read-only view of one (accountKey, modelFamily) breaker. Never mutates state. */
  inspect(accountKey, family, now = this._now()) {
    const { key } = this._makeKey(accountKey, family);
    return deriveView(this._entries.get(key), now);
  }

  /** Pure read-only admission check. Never mutates state. */
  canServe(accountKey, family, now = this._now()) {
    const view = this.inspect(accountKey, family, now);
    if (view.state === CB_STATES.CLOSED) {
      return { allowed: true, state: CB_STATES.CLOSED };
    }
    if (view.state === CB_STATES.OPEN) {
      return {
        allowed: false,
        state: CB_STATES.OPEN,
        reason: 'circuit-breaker',
        remainingMs: view.remainingMs,
      };
    }
    if (view.probeInFlight) {
      return {
        allowed: false,
        state: CB_STATES.HALF_OPEN,
        reason: 'circuit-breaker-probe-busy',
      };
    }
    return {
      allowed: true,
      state: CB_STATES.HALF_OPEN,
      needsProbeLease: true,
    };
  }

  /** Atomically claim the single half-open probe lease for this (accountKey, modelFamily). */
  tryAcquireProbe(accountKey, family, now = this._now()) {
    const { key } = this._makeKey(accountKey, family);
    const entry = this._entries.get(key);
    const view = deriveView(entry, now);
    if (!entry || view.state !== CB_STATES.HALF_OPEN || entry.probeInFlight) {
      return { acquired: false, release: () => {} };
    }
    entry.state = CB_STATES.HALF_OPEN;
    entry.probeInFlight = true;
    entry.probeToken += 1;
    entry.lastActivityAt = now;
    const token = entry.probeToken;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (entry.probeToken === token) {
        entry.probeInFlight = false;
      }
    };
    return { acquired: true, release };
  }

  /** Record a successful upstream attempt; closes breaker and resets backoff state. */
  recordSuccess(accountKey, family, now = this._now()) {
    const entry = this._getOrCreate(accountKey, family, now);
    const wasRecovering = entry.state !== CB_STATES.CLOSED;
    entry.state = CB_STATES.CLOSED;
    entry.consecutiveFailures = 0;
    entry.tripCount = 0;
    entry.openUntil = null;
    entry.probeInFlight = false;
    entry.lastActivityAt = now;
    if (wasRecovering) {
      entry.winHead = 0;
      entry.winCount = 0;
    }
    this._recordWindowOutcome(entry, now, false);
    return deriveView(entry, now);
  }

  /** Record an upstream failure signal; only failures accepted by classifyCircuitFailure() count or trip. */
  recordFailure(accountKey, family, signal, now = this._now()) {
    const classification = classifyCircuitFailure(signal);
    const { key } = this._makeKey(accountKey, family);
    const existing = this._entries.get(key);

    if (!classification.trips) {
      if (existing && existing.probeInFlight) {
        existing.probeInFlight = false;
      }
      const view = deriveView(existing, now);
      return {
        tripped: false,
        counted: false,
        ignored: true,
        state: view.state,
        reason: classification.reason,
        openUntil: view.openUntil,
        tripCount: view.tripCount,
        consecutiveFailures: view.consecutiveFailures,
      };
    }

    const entry = existing || this._getOrCreate(accountKey, family, now);
    const prevView = deriveView(entry, now);
    entry.lastActivityAt = now;
    entry.consecutiveFailures += 1;
    this._recordWindowOutcome(entry, now, true);

    let tripped = false;
    if (prevView.state === CB_STATES.HALF_OPEN) {
      this._openEntry(entry, now);
      tripped = true;
    } else if (prevView.state === CB_STATES.CLOSED) {
      if (
        entry.consecutiveFailures >= this.opts.failureThreshold
        || this._windowErrorRateTripped(entry, now)
      ) {
        this._openEntry(entry, now);
        tripped = true;
      }
    }

    return {
      tripped,
      counted: true,
      ignored: false,
      state: entry.state,
      reason: classification.reason,
      openUntil: entry.openUntil,
      tripCount: entry.tripCount,
      consecutiveFailures: entry.consecutiveFailures,
    };
  }

  /** Admin manual reset for a single family or all families on an account. */
  reset(accountKey, family = null) {
    const acct = normalizeAccountKey(accountKey);
    if (family === null || family === undefined || family === '*') {
      return this.forget(acct);
    }
    const { key } = this._makeKey(acct, family);
    return this._entries.delete(key) ? 1 : 0;
  }

  /** Forget all breaker entries for a removed account. */
  forget(accountKey) {
    const acct = normalizeAccountKey(accountKey);
    const prefix = `${acct}\0`;
    let removed = 0;
    for (const key of [...this._entries.keys()]) {
      if (key.startsWith(prefix)) {
        this._entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** Pure read-only status summary across all tracked families for an account. */
  statusForAccount(accountKey, now = this._now()) {
    const acct = normalizeAccountKey(accountKey);
    const prefix = `${acct}\0`;
    const byFamily = {};
    const openFamilies = [];
    let hasHalfOpen = false;

    for (const [key, entry] of this._entries) {
      if (!key.startsWith(prefix)) continue;
      const view = deriveView(entry, now);
      byFamily[entry.family] = view;
      if (view.state === CB_STATES.OPEN) {
        openFamilies.push(entry.family);
      } else if (view.state === CB_STATES.HALF_OPEN) {
        hasHalfOpen = true;
      }
    }

    const state = openFamilies.length > 0
      ? CB_STATES.OPEN
      : (hasHalfOpen ? CB_STATES.HALF_OPEN : CB_STATES.CLOSED);

    return { state, openFamilies, byFamily };
  }
}
