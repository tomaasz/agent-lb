// @ts-check
// Non-blocking reverse DNS (PTR / Tailscale MagicDNS) hostname cache.
// Never blocks the hot request path: `lookup(ip)` returns any cached short
// hostname immediately and kicks off a bounded background PTR query on miss.

import { reverse as dnsReverse } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isLoopbackAddr, sanitizeClientHost } from './access-control.js';

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_POSITIVE_TTL_MS = 10 * 60_000;
const DEFAULT_NEGATIVE_TTL_MS = 2 * 60_000;
const DEFAULT_TIMEOUT_MS = 1500;

/**
 * Normalize a canonical IPv4/IPv6 string for PTR lookup (strips ::ffff: prefix).
 *
 * @param {unknown} rawIp
 * @returns {string | null}
 */
export function normalizeLookupIp(rawIp) {
  if (typeof rawIp !== 'string') return null;
  let ip = rawIp.trim();
  if (!ip) return null;
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice(7);
    if (isIP(v4) === 4) ip = v4;
  }
  if (!isIP(ip) || isLoopbackAddr(ip)) return null;
  return ip;
}

/**
 * Extract a concise, safe short hostname label from a PTR record.
 * E.g. `workstation-a.tail1234.ts.net.` -> `workstation-a`.
 *
 * @param {unknown} ptrName
 * @returns {string | null}
 */
export function shortHostFromPtr(ptrName) {
  if (typeof ptrName !== 'string') return null;
  const trimmed = ptrName.trim().replace(/\.+$/, '');
  if (!trimmed) return null;
  const firstLabel = trimmed.split('.')[0] || '';
  if (!firstLabel || /^\d+$/.test(firstLabel)) return null;
  return sanitizeClientHost(firstLabel);
}

export class HostResolver {
  /**
   * @param {{
   *   reverseFn?: (ip: string) => Promise<string[]>,
   *   now?: () => number,
   *   maxEntries?: number,
   *   positiveTtlMs?: number,
   *   negativeTtlMs?: number,
   *   timeoutMs?: number,
   * }} [opts]
   */
  constructor({
    reverseFn = dnsReverse,
    now = () => Date.now(),
    maxEntries = DEFAULT_MAX_ENTRIES,
    positiveTtlMs = DEFAULT_POSITIVE_TTL_MS,
    negativeTtlMs = DEFAULT_NEGATIVE_TTL_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}) {
    this._reverse = reverseFn;
    this._now = now;
    this._maxEntries = Math.max(16, maxEntries);
    this._positiveTtlMs = Math.max(1000, positiveTtlMs);
    this._negativeTtlMs = Math.max(1000, negativeTtlMs);
    this._timeoutMs = Math.max(100, timeoutMs);
    /** @type {Map<string, { host: string | null, expiresAt: number }>} */
    this._cache = new Map();
    /** @type {Map<string, Promise<string | null>>} */
    this._inflight = new Map();
  }

  /**
   * Return cached hostname without scheduling a new DNS lookup.
   *
   * @param {unknown} rawIp
   * @returns {string | null}
   */
  peek(rawIp) {
    const ip = normalizeLookupIp(rawIp);
    if (!ip) return null;
    const entry = this._cache.get(ip);
    if (!entry) return null;
    return entry.host;
  }

  /**
   * Non-blocking lookup: returns any cached hostname immediately and refreshes
   * in the background when uncached or expired.
   *
   * @param {unknown} rawIp
   * @returns {string | null}
   */
  lookup(rawIp) {
    const ip = normalizeLookupIp(rawIp);
    if (!ip) return null;
    const now = this._now();
    const cached = this._cache.get(ip);
    if (cached && cached.expiresAt > now) {
      return cached.host;
    }
    this._schedule(ip);
    return cached ? cached.host : null;
  }

  /**
   * Await resolution for tests or callers that explicitly want to wait.
   *
   * @param {unknown} rawIp
   * @returns {Promise<string | null>}
   */
  async resolve(rawIp) {
    const ip = normalizeLookupIp(rawIp);
    if (!ip) return null;
    const now = this._now();
    const cached = this._cache.get(ip);
    if (cached && cached.expiresAt > now) {
      return cached.host;
    }
    return this._schedule(ip);
  }

  /**
   * @param {string} ip
   * @returns {Promise<string | null>}
   */
  _schedule(ip) {
    const existing = this._inflight.get(ip);
    if (existing) return existing;

    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), this._timeoutMs);
      timer.unref?.();
    });

    const queryPromise = Promise.resolve()
      .then(() => this._reverse(ip))
      .then((names) => {
        if (!Array.isArray(names)) return null;
        for (const name of names) {
          const short = shortHostFromPtr(name);
          if (short) return short;
        }
        return null;
      })
      .catch(() => null);

    const task = Promise.race([queryPromise, timeoutPromise]).then((host) => {
      if (timer) clearTimeout(timer);
      this._inflight.delete(ip);
      const ttl = host ? this._positiveTtlMs : this._negativeTtlMs;
      this._set(ip, host, this._now() + ttl);
      return host;
    });

    this._inflight.set(ip, task);
    return task;
  }

  /**
   * @param {string} ip
   * @param {string | null} host
   * @param {number} expiresAt
   */
  _set(ip, host, expiresAt) {
    if (this._cache.has(ip)) {
      this._cache.delete(ip);
    } else if (this._cache.size >= this._maxEntries) {
      const oldest = this._cache.keys().next().value;
      if (oldest !== undefined) this._cache.delete(oldest);
    }
    this._cache.set(ip, { host, expiresAt });
  }
}
