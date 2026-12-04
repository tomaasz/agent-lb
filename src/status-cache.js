import { randomBytes } from 'node:crypto';

export const DEFAULT_STATUS_CACHE_TTL_MS = 1000;
export const DEFAULT_STATUS_CACHE_MAX_ENTRIES = 16;

function buildCacheKey(keyParts = {}) {
  const isAdmin = keyParts?.isAdmin ? 1 : 0;
  const pretty = keyParts?.pretty ? 1 : 0;
  const compact = keyParts?.compact ? 1 : 0;
  const sessionDetail = keyParts?.sessionDetail ? 1 : 0;
  const rawLimit = Number(keyParts?.sessionsLimit);
  const sessionsLimit = Number.isSafeInteger(rawLimit) && rawLimit >= 0 ? rawLimit : 100;
  const rawOffset = Number(keyParts?.sessionsOffset);
  const sessionsOffset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const encKey = keyParts?.encKey ? String(keyParts.encKey) : '';
  return `${isAdmin}:${pretty}:${compact}:${sessionDetail}:${sessionsLimit}:${sessionsOffset}:${encKey}`;
}

function normalizeWeakTag(tag) {
  const trimmed = String(tag || '').trim();
  if (!trimmed) return null;
  const stripped = trimmed.startsWith('W/') || trimmed.startsWith('w/')
    ? trimmed.slice(2).trim()
    : trimmed;
  if (stripped.length < 2 || !stripped.startsWith('"') || !stripped.endsWith('"')) {
    return null;
  }
  return stripped;
}

/**
 * Strip heavy per-account usage.bySession & usage.recent and sessions.items
 * for `?compact=1` without mutating the source payload.
 */
export function buildCompactStatusPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const out = { ...payload };
  if (Array.isArray(payload.accounts)) {
    out.accounts = payload.accounts.map((acc) => {
      if (!acc || typeof acc !== 'object' || !acc.usage || typeof acc.usage !== 'object') return acc;
      const { bySession: _bySession, recent: _recent, ...compactUsage } = acc.usage;
      return { ...acc, usage: compactUsage };
    });
  }
  if (payload.sessions && typeof payload.sessions === 'object' && !Array.isArray(payload.sessions)) {
    const { items: _items, ...compactSessions } = payload.sessions;
    out.sessions = compactSessions;
  }
  return out;
}

/**
 * Bounded LRU cache for serialized `/status` snapshots keyed by auth scope and
 * query parameters, with process-unique epoch, monotonic revision invalidation,
 * and RFC 7232 weak ETag comparison.
 */
export class StatusCache {
  constructor({
    ttlMs = DEFAULT_STATUS_CACHE_TTL_MS,
    maxEntries = DEFAULT_STATUS_CACHE_MAX_ENTRIES,
    now = () => Date.now(),
    epoch = null,
  } = {}) {
    const parsedTtl = Number(ttlMs);
    this._ttlMs = Number.isFinite(parsedTtl) && parsedTtl >= 0 ? parsedTtl : DEFAULT_STATUS_CACHE_TTL_MS;
    const parsedMax = Number(maxEntries);
    this._maxEntries = Number.isSafeInteger(parsedMax) && parsedMax >= 1 ? parsedMax : DEFAULT_STATUS_CACHE_MAX_ENTRIES;
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._epoch = typeof epoch === 'string' && epoch.length > 0 ? epoch : randomBytes(6).toString('hex');
    this._revision = 1;
    this._entries = new Map();
  }

  get epoch() {
    return this._epoch;
  }

  get revision() {
    return this._revision;
  }

  get size() {
    return this._entries.size;
  }

  /** Bump revision and clear all cached entries immediately. */
  invalidate() {
    this._revision += 1;
    this._entries.clear();
    return this._revision;
  }

  /**
   * Look up or build a cached serialized status snapshot.
   * Returns `{ json, etag, revision, epoch, hit }`.
   */
  getOrBuild(keyParts, buildPayloadFn) {
    const key = buildCacheKey(keyParts);
    const ts = this._now();
    const existing = this._entries.get(key);
    if (existing && existing.revision === this._revision && this._ttlMs > 0 && ts - existing.builtAt < this._ttlMs) {
      this._entries.delete(key);
      this._entries.set(key, existing);
      return {
        json: existing.json,
        etag: existing.etag,
        revision: existing.revision,
        epoch: this._epoch,
        hit: true,
      };
    }

    const compact = Boolean(keyParts?.compact);
    const rawPayload = buildPayloadFn({ epoch: this._epoch, revision: this._revision, compact });
    const basePayload = compact ? buildCompactStatusPayload(rawPayload) : rawPayload;
    const payload = basePayload && typeof basePayload === 'object' && !Array.isArray(basePayload)
      ? { ...basePayload, statusEpoch: this._epoch, statusRevision: this._revision }
      : basePayload;
    const json = keyParts?.pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
    const etag = `W/"${this._epoch}-${this._revision}-${key}"`;

    if (this._entries.has(key)) {
      this._entries.delete(key);
    } else if (this._entries.size >= this._maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      this._entries.delete(oldestKey);
    }
    this._entries.set(key, { json, etag, revision: this._revision, builtAt: ts });

    return {
      json,
      etag,
      revision: this._revision,
      epoch: this._epoch,
      hit: false,
    };
  }

  /**
   * RFC 7232 weak comparison for `If-None-Match` headers.
   * Handles `*`, comma-separated entity tags, and optional `W/` prefixes.
   */
  matchesIfNoneMatch(ifNoneMatchHeader, etag) {
    if (typeof ifNoneMatchHeader !== 'string' || !ifNoneMatchHeader.trim() || !etag) return false;
    const target = normalizeWeakTag(etag);
    if (!target) return false;
    for (const part of ifNoneMatchHeader.split(',')) {
      const token = part.trim();
      if (token === '*') return true;
      const normalized = normalizeWeakTag(token);
      if (normalized && normalized === target) return true;
    }
    return false;
  }
}
