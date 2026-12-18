export const DEFAULT_INSPECTOR_CAPACITY = 1000;
export const DEFAULT_MAX_SUBSCRIBERS = 16;
export const DEFAULT_HEARTBEAT_MS = 15_000;
export const DEFAULT_MAX_PENDING_BYTES = 256 * 1024;
export const DEFAULT_MAX_BACKPRESSURE_STRIKES = 3;
export const MAX_ATTEMPTS = 8;

const ALLOWED_PROVIDERS = new Set(['anthropic', 'codex', 'agy', 'grok', 'byok', 'muse', 'unknown']);
const STATUS_CLASS_RE = /^[2-5]xx$/;
const STATUS_CODE_RE = /^\d{3}$/;

export function detachShortString(value, maxLen = 128) {
  if (value == null) return null;
  const raw = String(value);
  if (!raw) return null;
  const cut = raw.length > maxLen ? raw.slice(0, maxLen) : raw;
  // Re-materialize through a UTF-8 Buffer so V8 drops any parent SlicedString slab.
  return Buffer.from(cut, 'utf8').toString('utf8');
}

function sanitizePath(rawPath) {
  const base = String(rawPath || '/').split(/[?#]/)[0] || '/';
  const normalized = base.startsWith('/') ? base : `/${base}`;
  return detachShortString(normalized, 128);
}

function sanitizeMethod(value) {
  const cleaned = value == null ? '' : String(value).trim().toUpperCase();
  return detachShortString(cleaned || 'POST', 12);
}

function sanitizeProvider(value) {
  if (value == null) return 'unknown';
  const normalized = String(value).trim().toLowerCase();
  return ALLOWED_PROVIDERS.has(normalized) ? normalized : 'unknown';
}

function sanitizeNonNegInt(value, fallback = 0) {
  if (value == null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.round(num);
}

function sanitizeNullableNonNegInt(value) {
  if (value == null || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num);
}

function sanitizeAttempts(rawAttempts) {
  if (!Array.isArray(rawAttempts) || rawAttempts.length === 0) return [];
  const count = Math.min(rawAttempts.length, MAX_ATTEMPTS);
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const attempt = rawAttempts[i];
    out[i] = {
      account: detachShortString(attempt?.account, 96),
      provider: attempt?.provider ? sanitizeProvider(attempt.provider) : null,
      status: sanitizeNullableNonNegInt(attempt?.status),
      reason: detachShortString(attempt?.reason, 64),
      durationMs: sanitizeNullableNonNegInt(attempt?.durationMs),
      ...(attempt?.target ? { target: detachShortString(attempt.target, 32) } : {}),
      ...(attempt?.model ? { model: detachShortString(attempt.model, 128) } : {}),
      ...(Number.isInteger(attempt?.hop) ? { hop: attempt.hop } : {}),
    };
  }
  return out;
}

export function sanitizeRequestRecord(raw, id, fallbackTs = Date.now()) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const tsNum = src.ts == null || src.ts === '' ? NaN : Number(src.ts);
  const ts = Number.isFinite(tsNum) && tsNum > 0 ? Math.round(tsNum) : fallbackTs;

  return {
    id: sanitizeNonNegInt(id, 0),
    reqId: detachShortString(src.reqId, 32),
    ts,
    method: sanitizeMethod(src.method),
    path: sanitizePath(src.path),
    client: detachShortString(src.client, 64),
    sessionIdPrefix: detachShortString(src.sessionIdPrefix, 12),
    provider: sanitizeProvider(src.provider),
    requestedModel: detachShortString(src.requestedModel, 128),
    finalModel: detachShortString(src.finalModel, 128),
    account: detachShortString(src.account, 96),
    accountId: detachShortString(src.accountId, 64),
    status: sanitizeNonNegInt(src.status, 0),
    ttftMs: sanitizeNullableNonNegInt(src.ttftMs),
    durationMs: sanitizeNonNegInt(src.durationMs, 0),
    inputTokens: sanitizeNonNegInt(src.inputTokens, 0),
    outputTokens: sanitizeNonNegInt(src.outputTokens, 0),
    cacheReadTokens: sanitizeNonNegInt(src.cacheReadTokens, 0),
    cacheCreationTokens: sanitizeNonNegInt(src.cacheCreationTokens, 0),
    failoverCount: sanitizeNonNegInt(src.failoverCount, 0),
    failoverReason: detachShortString(src.failoverReason, 64),
    routingReason: detachShortString(src.routingReason, 64),
    attempts: sanitizeAttempts(src.attempts),
  };
}

function readParam(input, key) {
  if (!input || typeof input !== 'object') return null;
  if (typeof input.get === 'function') return input.get(key);
  return Object.prototype.hasOwnProperty.call(input, key) ? input[key] : null;
}

function normalizeFilterString(value) {
  if (value == null) return null;
  const trimmed = String(value).trim().toLowerCase();
  return trimmed || null;
}

function parseNonNegNumber(value) {
  if (value == null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function parsePositiveInt(value) {
  if (value == null || value === '') return null;
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function parseClampedInt(value, fallback, min, max) {
  if (value == null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

export function parseInspectorFilter(input) {
  const rawStatus = readParam(input, 'status');
  const rawStatusClass = readParam(input, 'statusClass');

  let status = null;
  let statusClass = null;

  if (rawStatus != null && String(rawStatus).trim() !== '') {
    const token = String(rawStatus).trim().toLowerCase();
    if (STATUS_CLASS_RE.test(token)) {
      statusClass = token;
    } else if (STATUS_CODE_RE.test(token)) {
      const code = Number(token);
      if (code >= 100 && code <= 599) status = code;
    }
  }

  if (rawStatusClass != null) {
    const classToken = String(rawStatusClass).trim().toLowerCase();
    if (STATUS_CLASS_RE.test(classToken)) {
      statusClass = classToken;
    }
  }

  const rawFailoverOnly = readParam(input, 'failoverOnly');
  const failoverOnlyStr = rawFailoverOnly == null ? '' : String(rawFailoverOnly).trim().toLowerCase();
  const failoverOnly = rawFailoverOnly === true || failoverOnlyStr === '1' || failoverOnlyStr === 'true';

  return {
    model: normalizeFilterString(readParam(input, 'model')),
    account: normalizeFilterString(readParam(input, 'account')),
    status,
    statusClass,
    minLatencyMs: parseNonNegNumber(readParam(input, 'minLatencyMs')),
    minTtftMs: parseNonNegNumber(readParam(input, 'minTtftMs')),
    failoverReason: normalizeFilterString(readParam(input, 'failoverReason')),
    failoverOnly,
    client: normalizeFilterString(readParam(input, 'client')),
    provider: normalizeFilterString(readParam(input, 'provider')),
    q: normalizeFilterString(readParam(input, 'q')),
    limit: parseClampedInt(readParam(input, 'limit'), 100, 1, 1000),
    beforeId: parsePositiveInt(readParam(input, 'beforeId')),
    lastEventId: parsePositiveInt(readParam(input, 'lastEventId')),
  };
}

function includesLower(haystack, lowerNeedle) {
  return typeof haystack === 'string' && haystack.toLowerCase().includes(lowerNeedle);
}

export function matchesInspectorFilter(record, filter) {
  if (!filter) return true;

  if (filter.model) {
    const needle = String(filter.model).toLowerCase();
    if (!includesLower(record.requestedModel, needle) && !includesLower(record.finalModel, needle)) {
      return false;
    }
  }

  if (filter.account) {
    const needle = String(filter.account).toLowerCase();
    if (!includesLower(record.account, needle) && !includesLower(record.accountId, needle)) {
      return false;
    }
  }

  if (filter.status != null && record.status !== filter.status) {
    return false;
  }

  if (filter.statusClass) {
    const digit = Number(String(filter.statusClass)[0]);
    if (Math.floor(record.status / 100) !== digit) {
      return false;
    }
  }

  if (filter.minLatencyMs != null && record.durationMs < filter.minLatencyMs) {
    return false;
  }

  if (filter.minTtftMs != null && (record.ttftMs === null || record.ttftMs < filter.minTtftMs)) {
    return false;
  }

  if (filter.failoverReason) {
    const needle = String(filter.failoverReason).toLowerCase();
    const topMatch = includesLower(record.failoverReason, needle);
    const attemptMatch = Array.isArray(record.attempts)
      && record.attempts.some((a) => includesLower(a?.reason, needle));
    if (!topMatch && !attemptMatch) {
      return false;
    }
  }

  if (filter.failoverOnly && !(record.failoverCount > 0 || Boolean(record.failoverReason))) {
    return false;
  }

  if (filter.client) {
    const needle = String(filter.client).toLowerCase();
    if (!includesLower(record.client, needle)) {
      return false;
    }
  }

  if (filter.provider && record.provider !== String(filter.provider).toLowerCase()) {
    return false;
  }

  if (filter.q) {
    const needle = String(filter.q).toLowerCase();
    const matched = includesLower(record.requestedModel, needle)
      || includesLower(record.finalModel, needle)
      || includesLower(record.account, needle)
      || includesLower(record.client, needle)
      || includesLower(record.failoverReason, needle)
      || includesLower(record.path, needle);
    if (!matched) {
      return false;
    }
  }

  return true;
}

export class RequestEventRing {
  constructor({ capacity = DEFAULT_INSPECTOR_CAPACITY, now = () => Date.now() } = {}) {
    this._capacity = parseClampedInt(capacity, DEFAULT_INSPECTOR_CAPACITY, 1, 10_000);
    this._buf = new Array(this._capacity);
    this._head = 0;
    this._size = 0;
    this._nextId = 1;
    this._latestId = 0;
    this._now = typeof now === 'function' ? now : () => Date.now();
  }

  get size() {
    return this._size;
  }

  get capacity() {
    return this._capacity;
  }

  get latestId() {
    return this._latestId;
  }

  record(raw) {
    const id = this._nextId++;
    this._latestId = id;
    const entry = sanitizeRequestRecord(raw, id, this._now());
    if (this._size === this._capacity) {
      this._buf[this._head] = entry;
      this._head = (this._head + 1) % this._capacity;
    } else {
      this._buf[(this._head + this._size) % this._capacity] = entry;
      this._size += 1;
    }
    return entry;
  }

  query(filter = {}, { limit = 100, beforeId = null } = {}) {
    const maxItems = parseClampedInt(limit, 100, 1, 1000);
    const cursor = parsePositiveInt(beforeId);
    const items = [];
    let hasMore = false;

    for (let offset = this._size - 1; offset >= 0; offset--) {
      const ev = this._buf[(this._head + offset) % this._capacity];
      if (cursor !== null && ev.id >= cursor) continue;
      if (!matchesInspectorFilter(ev, filter)) continue;
      if (items.length < maxItems) {
        items.push(ev);
      } else {
        hasMore = true;
        break;
      }
    }

    return {
      items,
      totalBuffered: this._size,
      latestId: this._latestId,
      hasMore,
      nextBeforeId: hasMore ? items[items.length - 1].id : null,
    };
  }

  since(lastEventId, filter = {}) {
    const cursor = parsePositiveInt(lastEventId) ?? 0;
    const items = [];
    for (let offset = 0; offset < this._size; offset++) {
      const ev = this._buf[(this._head + offset) % this._capacity];
      if (ev.id <= cursor) continue;
      if (matchesInspectorFilter(ev, filter)) {
        items.push(ev);
      }
    }
    return items;
  }

  clear() {
    this._buf.fill(undefined);
    this._head = 0;
    this._size = 0;
  }
}

function formatSseEvent(record) {
  return `id: ${record.id}\nevent: request\ndata: ${JSON.stringify(record)}\n\n`;
}

export class RequestInspector {
  constructor({
    capacity = DEFAULT_INSPECTOR_CAPACITY,
    maxSubscribers = DEFAULT_MAX_SUBSCRIBERS,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    maxPendingBytes = DEFAULT_MAX_PENDING_BYTES,
    maxBackpressureStrikes = DEFAULT_MAX_BACKPRESSURE_STRIKES,
    now = () => Date.now(),
  } = {}) {
    this._now = typeof now === 'function' ? now : () => Date.now();
    this.ring = new RequestEventRing({ capacity, now: this._now });
    this._maxSubscribers = parseClampedInt(maxSubscribers, DEFAULT_MAX_SUBSCRIBERS, 1, 64);
    this._heartbeatMs = parseClampedInt(heartbeatMs, DEFAULT_HEARTBEAT_MS, 20, 300_000);
    this._maxPendingBytes = parseClampedInt(maxPendingBytes, DEFAULT_MAX_PENDING_BYTES, 1024, 16 * 1024 * 1024);
    this._maxBackpressureStrikes = parseClampedInt(maxBackpressureStrikes, DEFAULT_MAX_BACKPRESSURE_STRIKES, 1, 20);
    this._subscribers = new Set();
    this._heartbeatTimer = null;
    this._nextSubId = 1;
    this._droppedSlowSubscribers = 0;
    this._totalRecorded = 0;
  }

  record(raw) {
    const entry = this.ring.record(raw);
    this._totalRecorded += 1;
    if (this._subscribers.size === 0) return entry;

    let frame = null;
    for (const sub of [...this._subscribers]) {
      if (!matchesInspectorFilter(entry, sub.filter)) continue;
      if (frame === null) frame = formatSseEvent(entry);
      this._sendToSubscriber(sub, frame);
    }
    return entry;
  }

  query(params = {}) {
    const filter = parseInspectorFilter(params);
    return this.ring.query(filter, {
      limit: filter.limit,
      beforeId: filter.beforeId,
    });
  }

  subscribe(req, res, { filter = {}, lastEventId = null } = {}) {
    if (this._subscribers.size >= this._maxSubscribers) {
      return {
        ok: false,
        status: 503,
        retryAfterSec: 5,
        error: 'too many active inspector stream subscribers',
      };
    }

    const parsedFilter = parseInspectorFilter(filter);
    const headerCursor = parsePositiveInt(req?.headers?.['last-event-id']);
    const argCursor = parsePositiveInt(lastEventId);
    const cursor = headerCursor ?? argCursor ?? parsedFilter.lastEventId ?? 0;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    const id = this._nextSubId++;
    const sub = {
      id,
      req,
      res,
      filter: parsedFilter,
      backpressureDrops: 0,
      cleanupListeners: null,
    };

    const onCleanup = () => this._removeSubscriber(sub);
    const onDrain = () => {
      sub.backpressureDrops = 0;
    };

    sub.cleanupListeners = () => {
      req?.off?.('close', onCleanup);
      res?.off?.('close', onCleanup);
      res?.off?.('error', onCleanup);
      res?.off?.('drain', onDrain);
    };

    req?.once?.('close', onCleanup);
    res?.once?.('close', onCleanup);
    res?.once?.('error', onCleanup);
    res?.on?.('drain', onDrain);

    this._subscribers.add(sub);
    this._startHeartbeat();

    if (cursor > 0) {
      const missed = this.ring.since(cursor, parsedFilter);
      for (const ev of missed) {
        if (!this._sendToSubscriber(sub, formatSseEvent(ev))) break;
      }
    }

    return { ok: true, id };
  }

  stats() {
    return {
      buffered: this.ring.size,
      capacity: this.ring.capacity,
      totalRecorded: this._totalRecorded,
      latestId: this.ring.latestId,
      subscribers: this._subscribers.size,
      maxSubscribers: this._maxSubscribers,
      droppedSlowSubscribers: this._droppedSlowSubscribers,
    };
  }

  closeAll() {
    this._stopHeartbeat();
    for (const sub of [...this._subscribers]) {
      this._removeSubscriber(sub, { close: true });
    }
  }

  _sendToSubscriber(sub, chunk) {
    if (!this._subscribers.has(sub)) return false;
    const { res } = sub;

    if (res.destroyed || res.writableEnded) {
      this._removeSubscriber(sub);
      return false;
    }

    if ((res.writableLength || 0) > this._maxPendingBytes) {
      this._removeSubscriber(sub, { close: true, droppedSlow: true });
      return false;
    }

    let ok;
    try {
      ok = res.write(chunk);
    } catch {
      this._removeSubscriber(sub, { close: true });
      return false;
    }

    if (ok === false) {
      sub.backpressureDrops += 1;
      if (sub.backpressureDrops >= this._maxBackpressureStrikes
        || (res.writableLength || 0) > this._maxPendingBytes) {
        this._removeSubscriber(sub, { close: true, droppedSlow: true });
        return false;
      }
    }
    return true;
  }

  _removeSubscriber(sub, { close = false, droppedSlow = false } = {}) {
    if (!this._subscribers.delete(sub)) return;
    sub.cleanupListeners();
    if (droppedSlow) {
      this._droppedSlowSubscribers += 1;
    }
    if (close) {
      try {
        if (!sub.res.destroyed && !sub.res.writableEnded) {
          sub.res.end();
        }
        if (!sub.res.destroyed && typeof sub.res.destroy === 'function') {
          sub.res.destroy();
        }
      } catch {
        // Ignore teardown errors on already-broken sockets.
      }
    }
    if (this._subscribers.size === 0) {
      this._stopHeartbeat();
    }
  }

  _startHeartbeat() {
    if (this._heartbeatTimer !== null) return;
    this._heartbeatTimer = setInterval(() => {
      const chunk = `: heartbeat ${this._now()}\n\n`;
      for (const sub of [...this._subscribers]) {
        this._sendToSubscriber(sub, chunk);
      }
    }, this._heartbeatMs);
    this._heartbeatTimer.unref?.();
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer !== null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }
}
