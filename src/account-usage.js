// @ts-check
// Bounded per-account usage tracking, quota initialization, and distribution
// mode normalization extracted from src/account-manager.js (Phase 23, MOD-01).

import { safeLine } from './safe-text.js';
import {
  sanitizeClientHost,
  sanitizeClientProcess,
  sanitizeClientPid,
} from './access-control.js';

const EVEN_SPELLINGS = ['on', 'true', 'yes', '1', 'even'];
const warnedDistributeValues = new Set();

/**
 * Normalize the `distributeSessions` setting to `'off' | 'even' | 'adaptive'`.
 *
 * @param {unknown} setting
 * @returns {'off' | 'even' | 'adaptive'}
 */
export function distributionMode(setting) {
  if (typeof setting === 'string') {
    const value = setting.trim().toLowerCase();
    if (value === 'adaptive') return 'adaptive';
    if (['off', 'false', 'no', '0'].includes(value)) return 'off';
    if (!EVEN_SPELLINGS.includes(value) && !warnedDistributeValues.has(value)) {
      warnedDistributeValues.add(value);
      console.warn(
        `[AgentLB] distributeSessions: unrecognised value ${JSON.stringify(setting)}, distributing evenly (valid: true, false, "adaptive")`,
      );
    }
    return 'even';
  }
  if (!setting) return 'off';
  return 'even';
}

export const DEFAULT_SWITCH_THRESHOLD = 0.98;

export const PERSISTED_QUOTA_FIELDS = [
  'unified5h', 'unified7d', 'unified7dSonnet', 'unified7dFable',
  'unified5hReset', 'unified7dReset', 'unified7dSonnetReset', 'unified7dFableReset',
  'unified7dSonnetSeenAt', 'unified7dFableSeenAt',
  'unifiedStatus', 'unifiedStatusSeenAt',
  'tokensLimit', 'tokensRemaining', 'requestsLimit', 'requestsRemaining', 'resetsAt',
  'scopedWeekly',
];

export const FAMILY_WEEKLY_BUCKETS = [
  { key: 'unified7dFable', label: 'Fable', usageKey: 'sevenDayFable' },
  { key: 'unified7dSonnet', label: 'Sonnet', usageKey: 'sevenDaySonnet' },
];

export const MAX_SESSIONS_PER_ACCOUNT = 100;
export const MAX_RECENT_USAGE_PER_ACCOUNT = 50;
export const MAX_MODELS_PER_ACCOUNT = 256;
export const MAX_CLIENTS_PER_ACCOUNT = 256;
export const MAX_ROUTE_CURSORS = 512;
export const MAX_ROLLOVER_LOG_KEYS = 256;
export const OVERFLOW_KEY = '(other)';

export const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Parse an `anthropic-ratelimit-*-reset` header (epoch seconds) as ms, or null.
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function resetHeaderMs(value) {
  if (value == null || value === '') return null;
  const seconds = parseInt(String(value), 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/**
 * Parse an RFC 3339 reset header, stripped and bounded, or null.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function resetTimestamp(value) {
  if (value == null || value === '') return null;
  const text = safeLine(value, 64);
  return Number.isFinite(new Date(text).getTime()) ? text : null;
}

/**
 * Create a fresh empty quota record for an account.
 */
export function emptyQuota() {
  return {
    tokensLimit: null,
    tokensRemaining: null,
    requestsLimit: null,
    requestsRemaining: null,
    unified5h: null,
    unified7d: null,
    unified7dSonnet: null,
    unified7dFable: null,
    unified5hReset: null,
    unified7dReset: null,
    unified7dSonnetReset: null,
    unified7dFableReset: null,
    unified7dSonnetSeenAt: null,
    unified7dFableSeenAt: null,
    unifiedStatus: null,
    backend: null,
    unifiedStatusSeenAt: null,
    scopedWeekly: {},
    spend: null,
    resetsAt: null,
    resetCredits: null,
  };
}

/**
 * Shallow-copy per-bucket usage counters.
 *
 * @param {Record<string, Record<string, any>>} byBucket
 * @returns {Record<string, Record<string, any>>}
 */
export function copyBuckets(byBucket) {
  /** @type {Record<string, Record<string, any>>} */
  const out = {};
  for (const [bucket, counters] of Object.entries(byBucket)) out[bucket] = { ...counters };
  return out;
}

/**
 * Guard against prototype-polluting or empty map keys.
 *
 * @param {unknown} key
 * @param {string} [fallback]
 * @returns {string}
 */
export function safeMapKey(key, fallback = OVERFLOW_KEY) {
  if (typeof key !== 'string' || !key || UNSAFE_OBJECT_KEYS.has(key)) return fallback;
  return key;
}

/**
 * O(1) bounded ring buffer keeping newest-first usage entries.
 */
export class FixedRecentRing {
  /** @param {number} [capacity] */
  constructor(capacity = MAX_RECENT_USAGE_PER_ACCOUNT) {
    this._cap = Math.max(1, capacity);
    /** @type {any[]} */
    this._buf = new Array(this._cap);
    this._head = 0;
    this._count = 0;
    /** @type {any[] | null} */
    this._cache = null;
  }

  /** @param {any} item */
  pushFront(item) {
    this._buf[this._head] = item;
    this._head = (this._head + 1) % this._cap;
    if (this._count < this._cap) this._count += 1;
    this._cache = null;
  }

  /** @returns {any[]} */
  toArrayNewestFirst() {
    if (this._cache !== null) return this._cache;
    const out = new Array(this._count);
    for (let i = 0; i < this._count; i += 1) {
      const idx = (this._head - 1 - i + this._cap) % this._cap;
      out[i] = this._buf[idx];
    }
    this._cache = out;
    return out;
  }

  clear() {
    this._buf.fill(undefined);
    this._head = 0;
    this._count = 0;
    this._cache = null;
  }

  /** @param {any[]} arr */
  load(arr) {
    this.clear();
    if (!Array.isArray(arr) || arr.length === 0) return;
    const limit = Math.min(arr.length, this._cap);
    for (let i = limit - 1; i >= 0; i -= 1) {
      const item = arr[i];
      if (item && typeof item === 'object') {
        this.pushFront({ ...item });
      }
    }
  }
}

/**
 * Create a zeroed usage counter entry.
 */
export function emptyUsageEntry() {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
    lastUsed: null,
  };
}

/**
 * Merge a usage delta/source entry into target (or a new entry).
 *
 * @param {Record<string, any> | null} target
 * @param {Record<string, any> | null | undefined} source
 */
export function mergeUsageEntry(target, source) {
  const out = target || emptyUsageEntry();
  const prevLastUsed = out.lastUsed;
  const sourceNewer = Boolean(source?.lastUsed && (!prevLastUsed || String(source.lastUsed) >= String(prevLastUsed)));
  out.requests += Number(source?.requests) || 0;
  out.inputTokens += Number(source?.inputTokens) || 0;
  out.outputTokens += Number(source?.outputTokens) || 0;
  out.cacheReadTokens += Number(source?.cacheReadTokens) || 0;
  out.cacheCreationTokens += Number(source?.cacheCreationTokens) || 0;
  out.totalTokens += Number(source?.totalTokens) || 0;
  if (source?.lastUsed && (!out.lastUsed || String(source.lastUsed) > String(out.lastUsed))) {
    out.lastUsed = source.lastUsed;
  }
  const srcIp = typeof source?.lastIp === 'string' && source.lastIp.trim() ? safeLine(source.lastIp, 64) : null;
  if (srcIp && (sourceNewer || !out.lastIp)) {
    out.lastIp = srcIp;
  }
  const srcUa = typeof source?.userAgent === 'string' && source.userAgent.trim() ? safeLine(source.userAgent, 80) : null;
  if (srcUa && (sourceNewer || !out.userAgent)) {
    out.userAgent = srcUa;
  }
  const srcHost = sanitizeClientHost(source?.host);
  if (srcHost && (sourceNewer || !out.host)) {
    out.host = srcHost;
  }
  const srcProc = sanitizeClientProcess(source?.processName);
  if (srcProc && (sourceNewer || !out.processName)) {
    out.processName = srcProc;
  }
  const srcPid = sanitizeClientPid(source?.pid);
  if (srcPid && (sourceNewer || !out.pid)) {
    out.pid = srcPid;
  }
  return out;
}

/**
 * Increment a bounded usage map bucket, folding excess keys into `OVERFLOW_KEY`.
 *
 * @param {Record<string, Record<string, any>>} map
 * @param {unknown} rawKey
 * @param {number} maxKeys
 * @param {{ requests: number, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheCreationTokens: number, totalTokens: number }} delta
 * @param {string | null} now
 * @param {{ ip?: string | null, userAgent?: string | null, host?: string | null, processName?: string | null, pid?: number | string | null } | null} [meta]
 */
export function addBoundedUsageBucket(map, rawKey, maxKeys, delta, now, meta = null) {
  let key = safeMapKey(rawKey, OVERFLOW_KEY);
  if (!Object.hasOwn(map, key) && key !== OVERFLOW_KEY) {
    const hasOverflow = Object.hasOwn(map, OVERFLOW_KEY);
    const distinctCount = Object.keys(map).length - (hasOverflow ? 1 : 0);
    if (distinctCount >= maxKeys) {
      key = OVERFLOW_KEY;
    }
  }
  let entry = Object.hasOwn(map, key) ? map[key] : null;
  if (!entry) {
    entry = emptyUsageEntry();
    map[key] = entry;
  }
  entry.requests += delta.requests;
  entry.inputTokens += delta.inputTokens;
  entry.outputTokens += delta.outputTokens;
  entry.cacheReadTokens += delta.cacheReadTokens;
  entry.cacheCreationTokens += delta.cacheCreationTokens;
  entry.totalTokens += delta.totalTokens;
  if (now && (!entry.lastUsed || now > entry.lastUsed)) {
    entry.lastUsed = now;
  }
  if (meta) {
    const ip = typeof meta.ip === 'string' && meta.ip.trim() ? safeLine(meta.ip, 64) : null;
    if (ip) entry.lastIp = ip;
    const ua = typeof meta.userAgent === 'string' && meta.userAgent.trim() ? safeLine(meta.userAgent, 80) : null;
    if (ua) entry.userAgent = ua;
    const host = sanitizeClientHost(meta.host);
    if (host) entry.host = host;
    const processName = sanitizeClientProcess(meta.processName);
    if (processName) entry.processName = processName;
    const pid = sanitizeClientPid(meta.pid);
    if (pid) entry.pid = pid;
  }
  return entry;
}

/**
 * Restore a persisted usage map while enforcing `maxKeys` and folding overflow.
 *
 * @param {Record<string, any> | null | undefined} rawMap
 * @param {number} maxKeys
 * @returns {Record<string, ReturnType<typeof emptyUsageEntry>>}
 */
export function restoreBoundedUsageMap(rawMap, maxKeys) {
  /** @type {Record<string, ReturnType<typeof emptyUsageEntry>>} */
  const out = {};
  if (!rawMap || typeof rawMap !== 'object') return out;
  /** @type {Array<[string, any]>} */
  const regular = [];
  let overflowEntry = null;
  for (const [k, v] of Object.entries(rawMap)) {
    if (!v || typeof v !== 'object') continue;
    if (k === OVERFLOW_KEY || UNSAFE_OBJECT_KEYS.has(k)) {
      overflowEntry = mergeUsageEntry(overflowEntry, v);
    } else {
      regular.push([k, v]);
    }
  }
  if (regular.length > maxKeys) {
    regular.sort((a, b) => String(b[1]?.lastUsed || '').localeCompare(String(a[1]?.lastUsed || '')));
  }
  const keepCount = Math.min(regular.length, maxKeys);
  for (let i = 0; i < keepCount; i += 1) {
    out[regular[i][0]] = mergeUsageEntry(null, regular[i][1]);
  }
  for (let i = keepCount; i < regular.length; i += 1) {
    overflowEntry = mergeUsageEntry(overflowEntry, regular[i][1]);
  }
  if (overflowEntry) {
    out[OVERFLOW_KEY] = overflowEntry;
  }
  return out;
}

/**
 * Build an initialized usage tracking object backed by a bounded ring buffer.
 *
 * @param {Record<string, any>} account
 */
export function makeUsageObject(account) {
  account._recentRing = new FixedRecentRing(MAX_RECENT_USAGE_PER_ACCOUNT);
  account._sessionOrder = new Set();
  const usage = {
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheCreationTokens: 0,
    byBucket: {},
    totalRequests: 0,
    lastUsed: null,
    byClient: {},
    byModel: {},
    bySession: {},
  };
  Object.defineProperty(usage, 'recent', {
    enumerable: true,
    configurable: true,
    get() {
      return account._recentRing ? account._recentRing.toArrayNewestFirst() : [];
    },
    set(val) {
      if (!account._recentRing) {
        account._recentRing = new FixedRecentRing(MAX_RECENT_USAGE_PER_ACCOUNT);
      }
      account._recentRing.load(Array.isArray(val) ? val : []);
    },
  });
  return usage;
}

/**
 * Snapshot usage counters for `/status` and persistence.
 *
 * @param {Record<string, any> | null | undefined} usage
 * @param {{ compact?: boolean }} [options]
 */
export function copyUsage(usage, { compact = false } = {}) {
  if (!usage) return {};
  /** @type {Record<string, any>} */
  const byClient = {};
  if (usage.byClient) {
    for (const [k, v] of Object.entries(usage.byClient)) byClient[k] = { ...v };
  }
  /** @type {Record<string, any>} */
  const byModel = {};
  if (usage.byModel) {
    for (const [k, v] of Object.entries(usage.byModel)) byModel[k] = { ...v };
  }
  /** @type {Record<string, any>} */
  const base = {
    totalInputTokens: usage.totalInputTokens || 0,
    totalOutputTokens: usage.totalOutputTokens || 0,
    totalCacheReadTokens: usage.totalCacheReadTokens || 0,
    totalCacheCreationTokens: usage.totalCacheCreationTokens || 0,
    totalRequests: usage.totalRequests || 0,
    lastUsed: usage.lastUsed || null,
    byBucket: copyBuckets(usage.byBucket || {}),
    byClient,
    byModel,
  };
  if (compact) return base;
  /** @type {Record<string, any>} */
  const bySession = {};
  if (usage.bySession) {
    for (const [k, v] of Object.entries(usage.bySession)) bySession[k] = { ...v };
  }
  const recentSrc = usage.recent;
  base.bySession = bySession;
  base.recent = Array.isArray(recentSrc)
    ? recentSrc.slice(0, MAX_RECENT_USAGE_PER_ACCOUNT).map((r) => ({ ...r }))
    : [];
  return base;
}
