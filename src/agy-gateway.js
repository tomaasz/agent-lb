import { createHash } from 'node:crypto';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { classifyAgyFailure, AGY_ACCESS_DENIED } from './agy-failures.js';
import { safeAgyLink } from './agy-diagnostics.js';
import { extractPromptSummary } from './request-rewrite.js';

const BLOCKED_DIAGNOSTIC_STATUSES = new Set([
  'auth_invalid',
  'forbidden',
  'validation_required',
  'subscription_required',
  'tos_violation',
]);
const MAX_INSPECTOR_ATTEMPTS = 8;

const MAX_ERROR_BYTES = 1024 * 1024;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 10 * 60 * 1000;
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);

let sharedAgyAgent = null;

function getSharedAgyAgent() {
  if (!sharedAgyAgent) {
    sharedAgyAgent = new http.Agent({
      keepAlive: true,
      scheduling: 'lifo',
      maxSockets: 32,
      maxFreeSockets: 8,
      keepAliveMsecs: 10_000,
      timeout: 30_000,
    });
  }
  return sharedAgyAgent;
}

export function destroyAgyAgent() {
  if (!sharedAgyAgent) return;
  const agent = sharedAgyAgent;
  sharedAgyAgent = null;
  try { agent.destroy(); } catch { /* already destroyed */ }
}

function sendError(res, status, error, retryAfter = null) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.write(`data: ${JSON.stringify({ error })}\n\n`);
    res.end('data: [DONE]\n\n');
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json', ...(retryAfter ? { 'retry-after': String(retryAfter) } : {}) });
  res.end(JSON.stringify({ error }));
}

export function parseQuotaResetSeconds(message, retryAfter) {
  const match = String(message || '').match(/Resets in\s+(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i);
  if (match) return Number(match[1] || 0) * 86400 + Number(match[2] || 0) * 3600 + Number(match[3] || 0) * 60 + Number(match[4] || 0);
  const retry = Number(retryAfter);
  const date = Date.parse(retryAfter);
  return Number.isFinite(retry) && retry > 0 ? retry : Number.isFinite(date) && date > Date.now() ? Math.ceil((date - Date.now()) / 1000) : 3600;
}

/**
 * Passive read-only snapshot of an already-initialized AGY worker pool and store.
 * Never spawns workers, never triggers paid probes, and reads in-memory
 * `store.data.accounts` directly when available so it performs zero disk I/O.
 */
export function getQueueStats({ pool = null, store = null, now = Date.now() } = {}) {
  if (!pool && !store) {
    return {
      initialized: false,
      queued: 0,
      maxQueued: 0,
      saturationRatio: 0,
      enabledAccounts: 0,
      healthyAccounts: 0,
      quotaBlockedAccounts: 0,
      healthBlockedAccounts: 0,
    };
  }
  const queued = Number(pool?.queued) || 0;
  const maxQueued = Number(pool?.maxQueued) || 0;
  const saturationRatio = maxQueued > 0 ? queued / maxQueued : 0;
  const accounts = store
    ? (Array.isArray(store?.data?.accounts)
      ? store.data.accounts
      : (typeof store?.list === 'function' ? store.list() : []))
    : [];

  let enabledAccounts = 0;
  let healthyAccounts = 0;
  let quotaBlockedAccounts = 0;
  let healthBlockedAccounts = 0;

  for (const a of accounts) {
    if (!a || a.enabled === false) continue;
    enabledAccounts += 1;
    const quotaBlocked = Boolean(a.quotaUntil && a.quotaUntil > now);
    const diagStatus = a.diagnostics?.routingStatus || a.diagnostics?.status || null;
    const healthBlocked = Boolean(
      a.health?.requiresReview === true
      || (a.health?.until && a.health.until > now)
      || (diagStatus && BLOCKED_DIAGNOSTIC_STATUSES.has(diagStatus))
      || a.health?.status === 'error'
      || a.health?.blocked === true
      || a.health?.ok === false
      || a.health?.healthy === false,
    );
    if (quotaBlocked) quotaBlockedAccounts += 1;
    if (healthBlocked) healthBlockedAccounts += 1;
    if (!quotaBlocked && !healthBlocked) healthyAccounts += 1;
  }

  return {
    initialized: true,
    queued,
    maxQueued,
    saturationRatio,
    enabledAccounts,
    healthyAccounts,
    quotaBlockedAccounts,
    healthBlockedAccounts,
  };
}


const AGY_SESSION_HEADERS = ['x-agy-session', 'x-session-id', 'x-claude-code-session-id'];
const AGY_BODY_SESSION_KEYS = ['hermes_session_id', 'session_id', 'prompt_cache_key'];
const PREFIX_FALLBACK_MIN_CHARS = 2048;
const PREFIX_FALLBACK_MAX_CHARS = 8192;
export const DEFAULT_AFFINITY_MAX_ENTRIES = 1024;
export const DEFAULT_AFFINITY_TTL_MS = 1_800_000;

function finiteNonNegInt(value) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.floor(n));
}

export function usageFrom(text) {
  if (!text) return null;
  const raw = String(text);
  if (!raw.includes('"usage"') && !raw.includes('\\u')) return null;
  try {
    const parsed = JSON.parse(raw.replace(/^data:\s*/, '').trim());
    const u = parsed?.usage;
    if (!u || typeof u !== 'object' || Array.isArray(u)) return null;
    const inputTokens = finiteNonNegInt(u.prompt_tokens ?? u.input_tokens) ?? 0;
    const outputTokens = finiteNonNegInt(u.completion_tokens ?? u.output_tokens) ?? 0;
    const promptDetailsObj = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object' && !Array.isArray(u.prompt_tokens_details)
      ? u.prompt_tokens_details
      : null;
    const inputDetailsObj = u.input_tokens_details && typeof u.input_tokens_details === 'object' && !Array.isArray(u.input_tokens_details)
      ? u.input_tokens_details
      : null;
    const hasCachedField = Boolean(
      promptDetailsObj
      || inputDetailsObj
      || Object.hasOwn(u, 'cached_tokens')
      || Object.hasOwn(u, 'cache_read_input_tokens')
      || Object.hasOwn(u, 'cache_read_tokens'),
    );
    if (!hasCachedField) {
      return { inputTokens, outputTokens };
    }
    const candidates = [
      promptDetailsObj?.cached_tokens,
      inputDetailsObj?.cached_tokens,
      u.cached_tokens,
      u.cache_read_input_tokens,
      u.cache_read_tokens,
    ];
    let rawCached = 0;
    for (const candidate of candidates) {
      const parsedInt = finiteNonNegInt(candidate);
      if (parsedInt !== null) {
        rawCached = parsedInt;
        break;
      }
    }
    const cachedTokens = Math.max(0, Math.min(inputTokens, rawCached));
    const promptTokensDetails = {
      ...(promptDetailsObj || {}),
      cached_tokens: cachedTokens,
    };
    return {
      inputTokens,
      outputTokens,
      cachedTokens,
      promptTokensDetails,
    };
  } catch { return null; }
}

export function isAttributedClient(client) {
  return typeof client === 'string' && client.trim().length > 0 && client.trim() !== '(unattributed)';
}

function normalizeRawSessionKey(value) {
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first !== 'string') return null;
  const trimmed = first.trim();
  if (!trimmed || trimmed.length > 256) return null;
  return trimmed;
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
    }
    return parts.join('\n');
  }
  return '';
}

function extractStablePrefix(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const chunks = [];
  let sawUser = false;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = typeof msg.role === 'string' ? msg.role.toLowerCase() : '';
    if (!sawUser && (role === 'system' || role === 'developer')) {
      const text = extractMessageText(msg.content);
      if (text) chunks.push(text);
      continue;
    }
    if (!sawUser && role === 'user') {
      sawUser = true;
      const text = extractMessageText(msg.content);
      if (text) chunks.push(text);
      break;
    }
    break;
  }
  const combined = chunks.join('\n').trim();
  return combined.length >= PREFIX_FALLBACK_MIN_CHARS ? combined : null;
}

export function deriveAgySessionHeader(client, headers = {}, parsed = null) {
  if (!isAttributedClient(client)) return null;
  const normalizedHeaders = {};
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[String(k).toLowerCase()] = v;
    }
  }
  let rawSessionOrPrefix = null;
  for (const headerName of AGY_SESSION_HEADERS) {
    const candidate = normalizeRawSessionKey(normalizedHeaders[headerName]);
    if (candidate) {
      rawSessionOrPrefix = candidate;
      break;
    }
  }
  if (!rawSessionOrPrefix && parsed && typeof parsed === 'object') {
    for (const bodyKey of AGY_BODY_SESSION_KEYS) {
      const candidate = normalizeRawSessionKey(parsed[bodyKey]);
      if (candidate) {
        rawSessionOrPrefix = candidate;
        break;
      }
    }
  }
  if (!rawSessionOrPrefix && parsed && typeof parsed === 'object') {
    const prefixText = extractStablePrefix(parsed.messages);
    if (prefixText) {
      const prefixDigest = createHash('sha256')
        .update(prefixText.slice(0, PREFIX_FALLBACK_MAX_CHARS))
        .digest('hex')
        .slice(0, 32);
      rawSessionOrPrefix = `prefix:${prefixDigest}`;
    }
  }
  if (!rawSessionOrPrefix) return null;
  return createHash('sha256')
    .update(`${client.trim()}\0${rawSessionOrPrefix}`)
    .digest('hex')
    .slice(0, 48);
}

export class AgyStickyAffinityCache {
  constructor({ maxEntries = DEFAULT_AFFINITY_MAX_ENTRIES, ttlMs = DEFAULT_AFFINITY_TTL_MS, now = () => Date.now() } = {}) {
    this.maxEntries = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_AFFINITY_MAX_ENTRIES;
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_AFFINITY_TTL_MS;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this._map = new Map();
  }

  _pruneExpired(current = this.now()) {
    for (const [key, entry] of this._map) {
      if (!entry || entry.expiresAt <= current) {
        this._map.delete(key);
      }
    }
  }

  get size() {
    this._pruneExpired();
    return this._map.size;
  }

  get(key) {
    if (!key) return null;
    const entry = this._map.get(key);
    if (!entry) return null;
    const current = this.now();
    if (entry.expiresAt <= current) {
      this._map.delete(key);
      return null;
    }
    this._map.delete(key);
    this._map.set(key, entry);
    return entry;
  }

  set(key, entry) {
    if (!key || !entry || !entry.accountId) return;
    const current = this.now();
    this._pruneExpired(current);
    if (this._map.has(key)) this._map.delete(key);
    this._map.set(key, {
      accountId: entry.accountId,
      clientId: entry.clientId ?? null,
      model: entry.model ?? null,
      sessionHash: entry.sessionHash ?? null,
      expiresAt: current + this.ttlMs,
    });
    while (this._map.size > this.maxEntries) {
      const oldestKey = this._map.keys().next().value;
      if (oldestKey === undefined) break;
      this._map.delete(oldestKey);
    }
  }

  evictAccount(key, accountId) {
    if (!key || !accountId) return false;
    const entry = this._map.get(key);
    if (!entry || entry.accountId !== accountId) return false;
    this._map.delete(key);
    return true;
  }

  clear() {
    this._map.clear();
  }
}

function proxyHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!['connection', 'keep-alive', 'transfer-encoding', 'content-length'].includes(key) && value !== undefined) out[key] = value;
  }
  return out;
}

function attempt(req, res, lease, body, stream, onUsage, timeoutMs, signal, retryAttempt = 0, onFirstToken = null, agySessionHeader = null) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    let responded = false;
    const timeout = setTimeout(() => {
      const err = new Error('AGY worker timed out');
      err.code = 'AGY_ATTEMPT_TIMEOUT';
      fail(err);
      upstream.destroy(err);
    }, timeoutMs);
    timeout.unref?.();
    let contentForwarded = false;
    let lateFailure = null;
    let pending = '';
    const decoder = new StringDecoder('utf8');
    let buffered = [];
    let bufferedBytes = 0;
    const finish = value => { if (!settled) { settled = true; cleanup(); resolve(value); } };
    const fail = err => { if (!settled) { settled = true; cleanup(); reject(err); } };
    const agent = lease.agent || getSharedAgyAgent();
    const upstream = http.request({
      hostname: '127.0.0.1',
      port: lease.port,
      path: '/v1/chat/completions',
      method: 'POST',
      agent,
      headers: {
        authorization: `Bearer ${lease.token}`,
        'content-type': 'application/json',
        'content-length': body.length,
        ...(typeof agySessionHeader === 'string' && agySessionHeader ? { 'x-agy-session': agySessionHeader } : {}),
      },
    });
    const abort = () => {
      const err = new Error('client disconnected');
      fail(err);
      upstream.destroy(err);
    };
    const cleanup = () => { signal?.removeEventListener('abort', abort); clearTimeout(timeout); req.off?.('aborted', abort); req.off?.('close', onClose); res.off?.('close', abort); };
    const onClose = () => { if (req.destroyed && !req.complete) abort(); };
    req.once?.('aborted', abort); req.once?.('close', onClose); res.once?.('close', abort);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    upstream.once('error', err => {
      if (
        retryAttempt === 0 &&
        upstream.reusedSocket === true &&
        !responded &&
        STALE_SOCKET_CODES.has(err?.code) &&
        !signal?.aborted &&
        !settled
      ) {
        settled = true;
        cleanup();
        attempt(req, res, lease, body, stream, onUsage, Math.max(1, deadline - Date.now()), signal, 1, onFirstToken, agySessionHeader).then(resolve, reject);
        return;
      }
      fail(err);
    });
    upstream.once('response', upstreamRes => {
      responded = true;
      upstreamRes.once('error', fail);
      upstreamRes.once('close', () => {
        if (!upstreamRes.complete) fail(new Error('AGY worker response interrupted'));
      });
      if (upstreamRes.statusCode >= 400) {
        upstreamRes.on('data', chunk => { if (bufferedBytes < MAX_ERROR_BYTES) { buffered.push(chunk); bufferedBytes += chunk.length; } });
        upstreamRes.on('end', () => { const text = Buffer.concat(buffered).toString(); finish({ failure: classifyAgyFailure(upstreamRes.statusCode, text, upstreamRes.headers['retry-after']) }); });
        return;
      }
      if (!stream) {
        upstreamRes.on('data', chunk => {
          bufferedBytes += chunk.length;
          if (bufferedBytes > 8 * 1024 * 1024) { fail(new Error('AGY response too large')); upstream.destroy(); return; }
          buffered.push(chunk);
        });
        upstreamRes.on('end', () => {
          const data = Buffer.concat(buffered); const text = data.toString();
          const failure = classifyAgyFailure(upstreamRes.statusCode, text, upstreamRes.headers['retry-after']);
          if (failure) return finish({ failure });
          if (!res.headersSent) res.writeHead(upstreamRes.statusCode || 200, proxyHeaders(upstreamRes.headers));
          onFirstToken?.();
          res.end(data); finish({ done: true, usage: usageFrom(text) });
        });
        return;
      }
      const ensureHeaders = () => { if (!res.headersSent) res.writeHead(upstreamRes.statusCode || 200, proxyHeaders(upstreamRes.headers)); };
      const processEvent = event => {
        const isComment = event.split(/\r?\n/).every(line => !line || line.startsWith(':'));
        const failure = (event.includes('"error"') || event.includes('\\u'))
          ? classifyAgyFailure(200, event, upstreamRes.headers['retry-after'])
          : null;
        if (failure && !contentForwarded) return { failure };
        if (failure) lateFailure = failure;
        if (!isComment) {
          if (!contentForwarded) onFirstToken?.();
          contentForwarded = true;
        }
        const usage = usageFrom(event); if (usage) onUsage(usage);
        ensureHeaders(); res.write(event); return null;
      };
      upstreamRes.on('data', chunk => {
        pending += decoder.write(chunk);
        if (pending.length > 8 * 1024 * 1024) { fail(new Error('AGY event too large')); upstream.destroy(); return; }
        for (;;) {
          const m = pending.match(/\r?\n\r?\n/); if (!m) break;
          const end = m.index + m[0].length; const event = pending.slice(0, end); pending = pending.slice(end);
          const result = processEvent(event); if (result) { finish(result); upstreamRes.destroy(); return; }
        }
      });
      upstreamRes.on('end', () => {
        if (settled) return;
        pending += decoder.end();
        if (pending) { const result = processEvent(pending); if (result) return finish(result); }
        if (!res.headersSent) ensureHeaders(); res.end(); finish({ done: true, lateFailure });
      });
    });
    upstream.end(body);
  });
}

export async function handleAgyCompletion(req, res, {
  body, model, store, pool, catalog, usageRecorder, hooks = {}, client = '(unattributed)',
  sourceMeta = null,
  attemptTimeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
  onAgyComplete = null,
  affinity = null,
}) {
  const controller = new AbortController();
  const onClientGone = () => controller.abort();
  const onRequestClose = () => { if (req.destroyed && !req.complete) controller.abort(); };
  res.once?.('close', onClientGone);
  req.once?.('aborted', onClientGone);
  req.once?.('close', onRequestClose);
  const startedMs = performance.now();
  let ttftMs = null;
  const markFirstToken = () => {
    if (ttftMs === null) {
      ttftMs = Math.max(0, Math.round(performance.now() - startedMs));
    }
  };
  let finalStatus = 502;
  let resolvedModel = model || null;
  let selectedAccountId = null;
  let selectedAccountName = null;
  let failoverCount = 0;
  let lastFailoverReason = null;
  let recordedUsage = null;
  const attempts = [];
  const pushAttempt = (acct, status, reason, attemptStarted) => {
    if (attempts.length >= MAX_INSPECTOR_ATTEMPTS) return;
    attempts.push({
      account: acct?.name || acct?.email || acct?.id || null,
      provider: 'agy',
      status: Number.isFinite(status) ? status : null,
      reason: reason || null,
      durationMs: Math.max(0, Date.now() - attemptStarted),
    });
  };
  const deadline = Date.now() + attemptTimeoutMs;
  let discoveryTimer;
  try {
    await Promise.race([
      Promise.resolve(catalog.list?.()).catch(() => {}),
      new Promise(resolve => { discoveryTimer = setTimeout(resolve, Math.min(2000, attemptTimeoutMs)); discoveryTimer.unref?.(); }),
    ]);
    clearTimeout(discoveryTimer);
    if (controller.signal.aborted) { finalStatus = 499; return; }
    const resolved = catalog.resolveAlias(model);
    if (!resolved) {
      finalStatus = 404;
      sendError(res, 404, { type: 'invalid_request_error', code: 'model_not_found', message: `Model not found: ${model}` });
      return;
    }
    resolvedModel = resolved;
    let parsed;
    try {
      parsed = JSON.parse(body.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    } catch {
      finalStatus = 400;
      sendError(res, 400, { type: 'invalid_request_error', message: 'Invalid JSON body' });
      return;
    }
    parsed.model = resolved;
    const agySessionHeader = deriveAgySessionHeader(client, req?.headers || {}, parsed);
    for (const bodyKey of AGY_BODY_SESSION_KEYS) {
      delete parsed[bodyKey];
    }
    const affinityKey = (isAttributedClient(client) && agySessionHeader)
      ? `${client.trim()}\0${resolved}\0${agySessionHeader}`
      : null;
    const promptSummary = extractPromptSummary(parsed);
    const outgoing = Buffer.from(JSON.stringify(parsed));
    const excluded = new Set();
    let lastFailure;
    for (;;) {
      let account;
      let usedSticky = false;
      // No attempt cap: `excluded` guarantees each account is tried once, and the deadline bounds total time.
      for (;;) {
        let preferredAccountId = null;
        if (affinity && affinityKey) {
          const sticky = affinity.get(affinityKey);
          if (
            sticky?.accountId
            && !excluded.has(sticky.accountId)
            && (pool.busy?.(sticky.accountId) || 0) === 0
            && (!catalog.supportsAccount || catalog.supportsAccount(sticky.accountId, resolved))
          ) {
            preferredAccountId = sticky.accountId;
          }
        }
        const candidate = store.pick(excluded, resolved, id => pool.busy?.(id) || 0, preferredAccountId);
        if (!candidate) break;
        excluded.add(candidate.id);
        if (catalog.supportsAccount && !catalog.supportsAccount(candidate.id, resolved)) continue;
        account = candidate;
        usedSticky = Boolean(preferredAccountId && candidate.id === preferredAccountId);
        break;
      }
      if (!account) {
        const status = lastFailure?.status || 429;
        const retry = lastFailure?.retrySeconds || store.retryAfter?.(resolved) || 60;
        finalStatus = status;
        lastFailoverReason ||= lastFailure?.reason || 'insufficient_quota';
        sendError(res, status, { type: status === 429 ? 'rate_limit_error' : 'api_error', code: lastFailure?.reason || 'insufficient_quota', message: 'Brak konta AGY z wolnym limitem lub gotowego do pracy' }, retry);
        return;
      }
      excluded.add(account.id);
      selectedAccountId = account.id;
      selectedAccountName = account.name || account.email || account.id;
      let lease;
      let finalUsage = null;
      const started = Date.now();
      const event = (outcome, status, retryAt, usage = null) => store.recordEvent?.({ accountId: account.id, client, model: resolved,
        outcome, status, durationMs: Date.now() - started,
        ...(usage && Number(usage.inputTokens) > 0 ? { inputTokens: Number(usage.inputTokens) } : {}),
        ...(usage && Number(usage.outputTokens) > 0 ? { outputTokens: Number(usage.outputTokens) } : {}),
        ...(usage && Number(usage.cachedTokens) > 0 ? { cachedTokens: Number(usage.cachedTokens) } : {}),
        ...(promptSummary ? { summary: promptSummary } : {}),
        ...(sourceMeta?.ip ? { ip: sourceMeta.ip } : {}),
        ...(sourceMeta?.userAgent ? { userAgent: sourceMeta.userAgent } : {}),
        ...(sourceMeta?.host ? { host: sourceMeta.host } : {}),
        ...(sourceMeta?.processName ? { processName: sourceMeta.processName } : {}),
        ...(sourceMeta?.pid ? { pid: sourceMeta.pid } : {}),
        source: 'gateway',
        ...(retryAt ? { retryAt } : {}) }, { defer: true });
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw Object.assign(new Error(), { code: 'AGY_ATTEMPT_TIMEOUT' });
        lease = await pool.acquire(account.id, { client, signal: controller.signal, timeoutMs: Math.min(30_000, remaining) });
        if (controller.signal.aborted) { finalStatus = 499; return; }
        // The lease may have waited in a queue while this account was disabled
        // or lost its model entitlement. Never send using the obsolete choice.
        if (catalog.supportsAccount && !catalog.supportsAccount(account.id, resolved)) {
          affinity?.evictAccount?.(affinityKey, account.id);
          continue;
        }
        const result = await attempt(req, res, lease, outgoing, parsed.stream !== false, usage => {
          finalUsage = usage;
          const nextCached = (recordedUsage?.cachedTokens || 0) + (usage.cachedTokens || 0);
          const hasCached = usage.cachedTokens !== undefined || recordedUsage?.cachedTokens !== undefined || usage.promptTokensDetails !== undefined;
          const promptTokensDetails = usage.promptTokensDetails || recordedUsage?.promptTokensDetails;
          recordedUsage = {
            inputTokens: (recordedUsage?.inputTokens || 0) + (usage.inputTokens || 0),
            outputTokens: (recordedUsage?.outputTokens || 0) + (usage.outputTokens || 0),
            ...(hasCached ? { cachedTokens: nextCached } : {}),
            ...(promptTokensDetails ? { promptTokensDetails } : {}),
          };
          usageRecorder?.onUsage?.(usage.inputTokens, usage.outputTokens, usage.cachedTokens || 0, 0);
        }, Math.max(1, deadline - Date.now()), controller.signal, 0, markFirstToken, agySessionHeader);
        const failure = result.failure || result.lateFailure;
        if (failure) {
          if (failure.reason !== 'request_error') {
            affinity?.evictAccount?.(affinityKey, account.id);
          }
          lastFailure = failure;
          lastFailoverReason = failure.reason || lastFailoverReason;
          if (failure.reason === 'quota') {
            const seconds = parseQuotaResetSeconds(failure.quotaMessage, failure.retrySeconds);
            store.markQuota(account.id, seconds, 'AGY quota exhausted', resolved);
            lastFailure.retrySeconds = seconds;
            hooks.onAgyQuota?.(account.id);
          } else if (failure.reason !== 'request_error') store.markFailure?.(account.id, failure.reason, failure.retrySeconds);
          event(failure.reason, failure.status, Date.now() + lastFailure.retrySeconds * 1000);
          pushAttempt(account, failure.status || 502, failure.reason, started);
          if (result.lateFailure) {
            finalStatus = res.statusCode || 200;
            return; // Never replay a response after meaningful SSE content.
          }
          if (failure.reason === 'request_error' || failure.reason === 'bridge_auth') {
            finalStatus = failure.status || 502;
            sendError(res, failure.status, { type: 'api_error', code: failure.reason, message: 'AGY request failed' }, failure.retrySeconds);
            return;
          }
          failoverCount += 1;
          continue;
        }
        finalUsage ||= result.usage;
        if (finalUsage && parsed.stream === false) {
          const nextCached = (recordedUsage?.cachedTokens || 0) + (finalUsage.cachedTokens || 0);
          const hasCached = finalUsage.cachedTokens !== undefined || recordedUsage?.cachedTokens !== undefined || finalUsage.promptTokensDetails !== undefined;
          const promptTokensDetails = finalUsage.promptTokensDetails || recordedUsage?.promptTokensDetails;
          recordedUsage = {
            inputTokens: (recordedUsage?.inputTokens || 0) + (finalUsage.inputTokens || 0),
            outputTokens: (recordedUsage?.outputTokens || 0) + (finalUsage.outputTokens || 0),
            ...(hasCached ? { cachedTokens: nextCached } : {}),
            ...(promptTokensDetails ? { promptTokensDetails } : {}),
          };
        }
        if (affinity && affinityKey) {
          affinity.set(affinityKey, {
            accountId: account.id,
            clientId: client.trim(),
            model: resolved,
            sessionHash: agySessionHeader,
          });
        }
        store.recordSuccess?.(account.id);
        store.recordRequest(account.id, finalUsage || { inputTokens: 0, outputTokens: 0 }, {
          client,
          model: resolved,
          ip: sourceMeta?.ip || null,
          userAgent: sourceMeta?.userAgent || null,
          host: sourceMeta?.host || null,
          processName: sourceMeta?.processName || null,
          pid: sourceMeta?.pid || null,
          source: 'gateway',
        });
        event('success', 200, null, finalUsage);
        if (finalUsage && parsed.stream === false) usageRecorder?.onUsage?.(finalUsage.inputTokens, finalUsage.outputTokens, finalUsage.cachedTokens || 0, 0);
        finalStatus = res.statusCode || 200;
        return;
      } catch (err) {
        if (controller.signal.aborted) { finalStatus = 499; return; }
        affinity?.evictAccount?.(affinityKey, account.id);
        const timedOut = err?.code === 'AGY_ATTEMPT_TIMEOUT';
        const queued = ['AGY_QUEUE_FULL', 'AGY_QUEUE_TIMEOUT'].includes(err?.code);
        const reason = queued ? 'queue_busy' : timedOut ? 'timeout' : 'transport';
        const errStatus = queued ? 503 : timedOut ? 504 : 502;
        finalStatus = errStatus;
        lastFailoverReason = reason;
        if (!queued) store.markFailure?.(account.id, reason);
        event(reason, errStatus);
        pushAttempt(account, errStatus, reason, started);
        if (queued && !lease) {
          const hasAlternate = Boolean(
            store.pick(excluded, resolved, id => pool.busy?.(id) || 0, null),
          );
          if (usedSticky || hasAlternate) {
            lastFailure = { status: errStatus, reason, retrySeconds: 5 };
            failoverCount += 1;
            continue;
          }
        }
        // No transparent replay after an ambiguous network failure.
        sendError(res, errStatus, {
          type: 'api_error', code: reason,
          message: queued ? 'AGY queue is busy; retry later' : timedOut ? 'AGY worker timed out' : 'agybridge worker failed to start',
        }, queued ? 5 : 30);
        return;
      } finally { lease?.release(); }
    }
  } finally {
    clearTimeout(discoveryTimer);
    res.off?.('close', onClientGone);
    req.off?.('aborted', onClientGone);
    req.off?.('close', onRequestClose);
    if (typeof onAgyComplete === 'function') {
      try {
        onAgyComplete({
          accountId: selectedAccountId,
          accountName: selectedAccountName,
          requestedModel: model || null,
          finalModel: resolvedModel,
          status: finalStatus,
          ttftMs,
          durationMs: Math.max(0, Math.round(performance.now() - startedMs)),
          failoverCount,
          failoverReason: lastFailoverReason,
          attempts,
          usage: recordedUsage,
        });
      } catch {
        // Observability callbacks must never disrupt AGY responses.
      }
    }
  }
}

const TEST_PROMPT = 'Odpowiedz jednym słowem: OK';
const TEST_TIMEOUT_MS = 120_000;
const TEST_MAX_BYTES = 1024 * 1024;

function parseTrailingAgyErrorJson(raw) {
  const marker = raw.match(/AGY_ERROR:\s*/i);
  if (!marker) return null;
  const rest = raw.slice(marker.index + marker[0].length);
  const start = rest.indexOf('{');
  if (start < 0) return null;
  const candidate = rest.slice(start);
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(candidate.slice(0, i + 1));
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }
}

/**
 * Extract Google restriction reason and strictly allowlisted appeal/validation URLs
 * from a full, untruncated AGY error message before display truncation.
 */
export function extractAgyRestriction(rawMessage) {
  if (typeof rawMessage !== 'string' || !rawMessage) return null;
  let reason = null;
  if (/violation of Terms of Service|TOS_VIOLATION/i.test(rawMessage)) {
    reason = 'tos_violation';
  } else if (/VALIDATION_REQUIRED|verify your account/i.test(rawMessage)) {
    reason = 'validation_required';
  } else if (/PERMISSION_DENIED/i.test(rawMessage) || AGY_ACCESS_DENIED.test(rawMessage)) {
    reason = 'access_denied';
  }
  if (!reason) return null;

  const explicitAppeal = [];
  const explicitValidation = [];
  const parsed = parseTrailingAgyErrorJson(rawMessage);
  if (parsed) {
    const objs = [parsed];
    if (parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)) {
      objs.push(parsed.error);
    }
    for (const obj of objs) {
      explicitAppeal.push(obj.appeal_url, obj.appealUrl);
      explicitValidation.push(obj.validation_url, obj.validationUrl);
      if (Array.isArray(obj.details)) {
        for (const detail of obj.details.slice(0, 100)) {
          const meta = detail?.metadata;
          if (meta && typeof meta === 'object') {
            explicitAppeal.push(meta.appeal_url, meta.appealUrl);
            explicitValidation.push(meta.validation_url, meta.validationUrl);
          }
        }
      }
    }
  }

  let appealUrl = explicitAppeal.map(u => safeAgyLink(u, true)).find(Boolean) || null;
  let validationUrl = explicitValidation.map(u => safeAgyLink(u, false)).find(Boolean) || null;

  const rawUrls = (rawMessage.match(/https:\/\/[^\s"'<>)\]}]+/g) || [])
    .map(u => u.replace(/[.,;]+$/, ''));

  if (!appealUrl) {
    for (const u of rawUrls) {
      const safe = safeAgyLink(u, true);
      if (!safe || safe === validationUrl) continue;
      if (new URL(safe).hostname === 'support.google.com') {
        appealUrl = safe;
        break;
      }
    }
    if (!appealUrl && reason === 'tos_violation') {
      for (const u of rawUrls) {
        const safe = safeAgyLink(u, true);
        if (safe && safe !== validationUrl) {
          appealUrl = safe;
          break;
        }
      }
    }
  }

  if (!validationUrl) {
    for (const u of rawUrls) {
      const safe = safeAgyLink(u, false);
      if (safe && safe !== appealUrl) {
        validationUrl = safe;
        break;
      }
    }
  }

  return { reason, appealUrl, validationUrl };
}

function cleanError(message, secret) {
  let text = String(message || 'error');
  if (secret) text = text.split(secret).join('***');
  text = text.replace(/warning:\s*--mode\s+plan\s+has\s+no\s+effect\s+while\s+slash\s+command\s+expansion\s+is\s+disabled\.?\s*/gi, '');
  const agyErrorIdx = text.search(/AGY_ERROR:\s*/i);
  if (agyErrorIdx > 0) {
    const prefix = text.slice(0, agyErrorIdx).trim();
    if (prefix) text = prefix;
  }
  const normalized = text.replace(/\s+/g, ' ').trim();
  return (normalized || 'error').slice(0, 300);
}

/** Pick the low-effort model for the Test button; the first one when there is none. */
export function pickAgyTestModel(models) {
  const ids = (models || []).map(m => m.id);
  return ids.find(id => id.endsWith('-low')) ?? ids[0] ?? null;
}

function sendWorkerTestRequest(lease, model, content, timeoutMs) {
  const body = Buffer.from(JSON.stringify({ model, stream: true, messages: [{ role: 'user', content }] }));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port: lease.port, path: '/v1/chat/completions', method: 'POST',
      agent: lease.agent || getSharedAgyAgent(),
      headers: { authorization: `Bearer ${lease.token}`, 'content-type': 'application/json', 'content-length': body.length },
    });
    const timer = setTimeout(() => req.destroy(new Error(`timeout after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
    timer.unref?.();
    req.once('error', err => { clearTimeout(timer); reject(err); });
    req.once('response', upstream => {
      const chunks = []; let size = 0;
      upstream.on('data', chunk => { if (size < TEST_MAX_BYTES) { chunks.push(chunk); size += chunk.length; } });
      upstream.once('error', err => { clearTimeout(timer); reject(err); });
      upstream.once('end', () => { clearTimeout(timer); resolve({ status: upstream.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }); });
    });
    req.end(body);
  });
}

/**
 * One tiny completion through the worker of exactly this account. It never
 * falls back to another account and never changes order, pin or quota state. The one
 * exception: a Google ban (Terms of Service / PERMISSION_DENIED) marks the account for review.
 * The worker token only goes out in the Authorization header to 127.0.0.1.
 */
export async function testAgyAccount({ store, pool, catalog, id, timeoutMs = TEST_TIMEOUT_MS }) {
  const account = store.list().find(a => a.id === id);
  if (!account) return { ok: false, error: 'no such AGY account' };
  if (!account.enabled) return { ok: false, error: 'konto wyłączone (disabled)' };
  if (account.quotaUntil) return { ok: false, error: `limit wyczerpany (quota spent)${account.quotaMessage ? `: ${cleanError(account.quotaMessage)}` : ''}` };
  let model;
  try { model = pickAgyTestModel(await (catalog.listForAccount ? catalog.listForAccount(id, { force: true }) : catalog.list({ force: true }))); } catch (err) { return { ok: false, error: cleanError(`model list failed: ${err.message}`) }; }
  if (!model) {
    const catalogError = catalog.forAccount?.(id)?.error;
    return {
      ok: false,
      error: catalogError
        ? `brak modeli Gemini w katalogu (${cleanError(catalogError)})`
        : 'brak modeli Gemini w katalogu (no models)',
    };
  }

  const started = Date.now();
  let lease;
  try {
    lease = await acquireWithin(pool, id, timeoutMs);
    if (catalog.supportsAccount && !catalog.supportsAccount(id, model)) {
      return { ok: false, error: 'Katalog modeli konta zmienił się podczas oczekiwania; ponów test' };
    }
    const result = await sendWorkerTestRequest(lease, model, TEST_PROMPT, timeoutMs);
    const outcome = inspectTestResponse(result);
    if (!outcome.ok) {
      const restriction = extractAgyRestriction(outcome.error);
      if (restriction) {
        store.markFailure?.(id, restriction.reason, 60, {
          appealUrl: restriction.appealUrl,
          validationUrl: restriction.validationUrl,
        });
      }
      return {
        ok: false,
        error: cleanError(outcome.error, lease.token),
        ms: Date.now() - started,
        ...(restriction
          ? {
              restriction: restriction.reason,
              ...(restriction.appealUrl ? { appealUrl: restriction.appealUrl } : {}),
              ...(restriction.validationUrl ? { validationUrl: restriction.validationUrl } : {}),
            }
          : {}),
      };
    }
    store.recordSuccess?.(id);
    return { ok: true, ms: Date.now() - started, model };
  } catch (err) {
    return { ok: false, error: cleanError(err.message, lease?.token), ms: Date.now() - started };
  } finally { lease?.release(); }
}

/**
 * Interactive Test Chat completion routed through an AGY worker (specific
 * account or automatic store.pick() selection). Never leaks worker tokens.
 */
export async function chatAgyTest({ store, pool, catalog, model = null, message, targetAccount = null, timeoutMs = TEST_TIMEOUT_MS }) {
  const started = Date.now();
  const promptText = typeof message === 'string' && message.trim() ? message.trim() : TEST_PROMPT;
  const requestedModel = typeof model === 'string' && model.trim() ? model.trim() : null;

  let account = null;
  let resolvedModel = requestedModel ? (catalog.resolveAlias?.(requestedModel) || requestedModel) : null;

  if (targetAccount) {
    account = store.list().find(a => a.id === targetAccount || a.email === targetAccount || a.name === targetAccount) || null;
    if (!account) {
      return { ok: false, status: 404, error: `Konto AGY "${targetAccount}" nie zostało znalezione.` };
    }
    if (!account.enabled) {
      return { ok: false, status: 400, account: account.name || account.email, error: 'Konto AGY jest wyłączone (disabled).' };
    }
    if (account.quotaUntil && account.quotaUntil > Date.now()) {
      return { ok: false, status: 429, account: account.name || account.email, error: `Limit konta AGY wyczerpany${account.quotaMessage ? `: ${cleanError(account.quotaMessage)}` : '.'}` };
    }
    try {
      const acctModels = await (catalog.listForAccount ? catalog.listForAccount(account.id) : catalog.list());
      if (resolvedModel) resolvedModel = catalog.resolveAlias?.(resolvedModel) || resolvedModel;
      else resolvedModel = pickAgyTestModel(acctModels);
    } catch (err) {
      return { ok: false, status: 502, account: account.name || account.email, error: cleanError(`Nie udało się pobrać katalogu modeli: ${err.message}`) };
    }
    if (!resolvedModel) {
      return { ok: false, status: 503, account: account.name || account.email, error: 'Brak modeli Gemini w katalogu tego konta.' };
    }
    if (catalog.supportsAccount && !catalog.supportsAccount(account.id, resolvedModel)) {
      return { ok: false, status: 400, account: account.name || account.email, model: resolvedModel, error: `Konto AGY nie obsługuje modelu "${resolvedModel}".` };
    }
  } else {
    try {
      const allModels = await catalog.list();
      if (!resolvedModel) resolvedModel = pickAgyTestModel(allModels);
      else resolvedModel = catalog.resolveAlias?.(resolvedModel) || resolvedModel;
    } catch (err) {
      if (!resolvedModel) {
        return { ok: false, status: 502, error: cleanError(`Nie udało się pobrać katalogu modeli: ${err.message}`) };
      }
    }
    if (!resolvedModel) {
      return { ok: false, status: 503, error: 'Brak modeli Gemini w katalogu AGY.' };
    }
    const excluded = new Set();
    for (;;) {
      const candidate = store.pick(excluded, resolvedModel, id => pool.busy?.(id) || 0);
      if (!candidate) break;
      excluded.add(candidate.id);
      if (catalog.supportsAccount && !catalog.supportsAccount(candidate.id, resolvedModel)) continue;
      account = candidate;
      break;
    }
    if (!account) {
      return { ok: false, status: 503, model: resolvedModel, error: 'Brak dostępnego konta AGY (Google Gemini) z wolnym limitem dla wybranego modelu.' };
    }
  }

  const accountLabel = account.name || account.email || account.id;
  let lease;
  try {
    lease = await acquireWithin(pool, account.id, timeoutMs);
    if (catalog.supportsAccount && !catalog.supportsAccount(account.id, resolvedModel)) {
      return { ok: false, status: 409, account: accountLabel, model: resolvedModel, error: 'Katalog modeli konta zmienił się podczas oczekiwania; spróbuj ponownie.', durationMs: Date.now() - started };
    }
    const result = await sendWorkerTestRequest(lease, resolvedModel, promptText, timeoutMs);
    const outcome = inspectTestResponse(result);
    const durationMs = Date.now() - started;
    if (!outcome.ok) {
      const restriction = extractAgyRestriction(outcome.error);
      if (restriction) {
        store.markFailure?.(account.id, restriction.reason, 60, {
          appealUrl: restriction.appealUrl,
          validationUrl: restriction.validationUrl,
        });
      }
      store.recordEvent?.({ accountId: account.id, client: 'dashboard-chat', model: resolvedModel, outcome: restriction ? restriction.reason : 'error', status: result.status || 502, durationMs }, { defer: true });
      return {
        ok: false,
        status: result.status >= 400 ? result.status : 502,
        provider: 'agy',
        account: accountLabel,
        accountId: account.id,
        model: resolvedModel,
        error: cleanError(outcome.error, lease.token),
        durationMs,
      };
    }
    store.recordSuccess?.(account.id);
    if (outcome.usage) {
      store.recordRequest?.(account.id, {
        inputTokens: outcome.usage.input_tokens || outcome.usage.prompt_tokens || 0,
        outputTokens: outcome.usage.output_tokens || outcome.usage.completion_tokens || 0,
      });
    } else {
      store.recordRequest?.(account.id, { inputTokens: 0, outputTokens: 0 });
    }
    store.recordEvent?.({ accountId: account.id, client: 'dashboard-chat', model: resolvedModel, outcome: 'success', status: 200, durationMs }, { defer: true });
    return {
      ok: true,
      provider: 'agy',
      account: accountLabel,
      accountId: account.id,
      model: resolvedModel,
      reply: outcome.reply || '',
      durationMs,
      ...(outcome.usage ? { usage: outcome.usage } : {}),
    };
  } catch (err) {
    const durationMs = Date.now() - started;
    store.recordEvent?.({ accountId: account.id, client: 'dashboard-chat', model: resolvedModel, outcome: 'transport', status: 502, durationMs }, { defer: true });
    return {
      ok: false,
      status: 502,
      provider: 'agy',
      account: accountLabel,
      accountId: account.id,
      model: resolvedModel,
      error: cleanError(err.message, lease?.token),
      durationMs,
    };
  } finally { lease?.release(); }
}

/** pool.acquire bounded by the test timeout; a lease that arrives late is released at once. */
function acquireWithin(pool, id, timeoutMs) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; reject(new Error(`timeout after ${Math.round(timeoutMs / 1000)}s waiting for the AGY worker`)); }, timeoutMs);
    timer.unref?.();
    Promise.resolve().then(() => pool.acquire(id)).then(
      lease => { clearTimeout(timer); if (timedOut) lease?.release?.(); else resolve(lease); },
      err => { clearTimeout(timer); if (!timedOut) reject(err); },
    );
  });
}

function inspectTestResponse({ status, text }) {
  const payloads = [];
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) payloads.push(trimmed);
  else for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^data:\s*(.*)$/);
    if (m && m[1] && m[1] !== '[DONE]') payloads.push(m[1]);
  }
  let sawCompletion = false;
  let firstError = null;
  let reply = '';
  let usage = null;
  for (const payload of payloads) {
    let parsed;
    try { parsed = JSON.parse(payload); } catch { continue; }
    if (parsed?.error) { firstError ||= typeof parsed.error === 'string' ? parsed.error : (parsed.error.message || 'error'); continue; }
    if (parsed?.usage && typeof parsed.usage === 'object') usage = parsed.usage;
    if (Array.isArray(parsed?.choices)) {
      sawCompletion = true;
      for (const ch of parsed.choices) {
        const piece = ch?.delta?.content ?? ch?.message?.content;
        if (typeof piece === 'string') reply += piece;
      }
    }
  }
  if (firstError) return { ok: false, error: firstError };
  if (status < 200 || status >= 300) return { ok: false, error: `HTTP ${status}` };
  if (!sawCompletion) return { ok: false, error: 'pusta odpowiedź (empty response)' };
  return { ok: true, reply: reply.trim(), usage };
}
