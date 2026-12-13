// @ts-check
// Phase 30 (VAULT-30-01, VAULT-30-02, VAULT-30-03):
// - Read-only `gemini-profile-broker` HTTP bridge with strict SSRF protection
//   (pinned DNS lookup, redirect refusal, TLSv1.2+, bounded body cap).
// - Controlled admin-only 1-click AGY import: refreshes OAuth strictly in
//   memory, requires a passing live `-low` ToS verification BEFORE persisting
//   to AgyAccountStore, and only writes back `ag_banned` on explicit double
//   opt-in (`config.brokerBridge.allowBanWriteback && reportBanOnTos`).
// - Secret-free candidate summary builder & CSV/JSON exporter across 1Password
//   Vault + Broker + active AGY/Claude/Codex pools.

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { createConnectLookup } from './vault-1password.js';
import {
  hasForbiddenVaultKey,
  validateConnectUrl,
} from './vault-provider.js';

export const DEFAULT_BROKER_TIMEOUT_MS = 15_000;
export const DEFAULT_BROKER_MAX_CANDIDATES = 200;
export const MAX_BROKER_CANDIDATES_CAP = 500;
const MAX_BROKER_HTTP_BYTES = 2 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const ALLOWED_BROKER_CONFIG_KEYS = new Set([
  'enabled',
  'baseUrl',
  'allowPrivate',
  'apiToken',
  'allowBanWriteback',
  'timeoutMs',
  'maxCandidates',
  'clearApiToken',
]);

/**
 * Normalize an email string for cross-pool deduplication.
 *
 * @param {any} value
 * @returns {string | null}
 */
export function normalizePoolEmail(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || !trimmed.includes('@') || trimmed.length > 254 || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Strip embedded credentials, query string, and fragment from a broker URL
 * before exposing it in API responses or backups.
 *
 * @param {string | null | undefined} rawUrl
 * @returns {string | null}
 */
function sanitizeBrokerUrlForDisplay(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/**
 * Redact broker API tokens or OAuth tokens from any error string.
 *
 * @param {string} raw
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function sanitizeBrokerError(raw, secrets = []) {
  let msg = String(raw || 'broker request failed').trim();
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) {
      msg = msg.split(s).join('[REDACTED]');
    }
  }
  msg = msg.replace(
    /\b(?:ya29\.[A-Za-z0-9._-]{8,}|1\/\/[A-Za-z0-9._-]{8,}|GOCSPX-[A-Za-z0-9._-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?|Bearer\s+[A-Za-z0-9._-]{8,})\b/gi,
    '[REDACTED]',
  );
  return msg.slice(0, 240);
}

/**
 * Validate a candidate identifier fail-closed before interpolating into a path.
 *
 * @param {any} value
 * @returns {string}
 */
export function assertSafeBrokerCandidateId(value) {
  const s = String(value ?? '').trim();
  if (
    !s ||
    s === '.' ||
    s === '..' ||
    s.startsWith('-') ||
    s.includes('/') ||
    s.includes('\\') ||
    s.includes('..') ||
    s.length > 256 ||
    CONTROL_CHAR_RE.test(s)
  ) {
    throw new Error('Invalid broker candidate identifier');
  }
  return s;
}

/**
 * Validate and normalize `config.brokerBridge` fail-closed.
 *
 * @param {any} raw
 */
export function validateBrokerBridgeConfig(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('brokerBridge configuration must be an object');
  }
  if (hasForbiddenVaultKey(raw)) {
    throw new Error('brokerBridge configuration contains forbidden keys');
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_BROKER_CONFIG_KEYS.has(key)) {
      throw new Error(`brokerBridge contains unknown key "${key}"`);
    }
  }

  const enabled = Boolean(raw.enabled);
  const allowPrivate = Boolean(raw.allowPrivate);
  const allowBanWriteback = Boolean(raw.allowBanWriteback);

  let baseUrl = null;
  if (raw.baseUrl !== undefined && raw.baseUrl !== null && String(raw.baseUrl).trim() !== '') {
    try {
      baseUrl = validateConnectUrl(raw.baseUrl, { allowPrivateConnect: allowPrivate });
    } catch (err) {
      throw new Error(String(err?.message || 'invalid brokerBridge.baseUrl').replace(/vault\.connectUrl/g, 'brokerBridge.baseUrl').replace(/allowPrivateConnect/g, 'allowPrivate'));
    }
  }

  let apiToken = null;
  if (raw.apiToken !== undefined && raw.apiToken !== null && String(raw.apiToken).trim() !== '') {
    if (typeof raw.apiToken !== 'string') {
      throw new Error('brokerBridge.apiToken must be a string');
    }
    const cleanTok = raw.apiToken.trim();
    if (cleanTok.length > 4096 || CONTROL_CHAR_RE.test(cleanTok)) {
      throw new Error('brokerBridge.apiToken contains invalid characters');
    }
    apiToken = cleanTok;
  }

  let timeoutMs = DEFAULT_BROKER_TIMEOUT_MS;
  if (raw.timeoutMs !== undefined && raw.timeoutMs !== null && raw.timeoutMs !== '') {
    const n = Number(raw.timeoutMs);
    if (!Number.isFinite(n) || n < 2000 || n > 60_000) {
      throw new Error('brokerBridge.timeoutMs must be between 2000 and 60000');
    }
    timeoutMs = Math.round(n);
  }

  let maxCandidates = DEFAULT_BROKER_MAX_CANDIDATES;
  if (raw.maxCandidates !== undefined && raw.maxCandidates !== null && raw.maxCandidates !== '') {
    const n = Number(raw.maxCandidates);
    if (!Number.isInteger(n) || n < 1 || n > MAX_BROKER_CANDIDATES_CAP) {
      throw new Error(`brokerBridge.maxCandidates must be an integer between 1 and ${MAX_BROKER_CANDIDATES_CAP}`);
    }
    maxCandidates = n;
  }

  if (enabled && !baseUrl) {
    throw new Error('brokerBridge.baseUrl is required when brokerBridge.enabled is true');
  }

  return {
    enabled,
    baseUrl,
    allowPrivate,
    apiToken,
    allowBanWriteback,
    timeoutMs,
    maxCandidates,
  };
}

/**
 * Merge incoming UI broker config with persisted secrets so empty password
 * inputs retain the stored token unless `clearApiToken` is explicitly set.
 *
 * @param {any} incoming
 * @param {any} existing
 */
export function mergeBrokerBridgeSecrets(incoming, existing) {
  const prev = existing && typeof existing === 'object' ? existing : {};
  const next = incoming && typeof incoming === 'object' ? { ...incoming } : {};
  const clearTok = Boolean(next.clearApiToken);
  delete next.clearApiToken;

  if (clearTok) {
    next.apiToken = null;
  } else if (next.apiToken === undefined || next.apiToken === '') {
    if (prev.apiToken) next.apiToken = prev.apiToken;
  }

  return validateBrokerBridgeConfig(next);
}

/**
 * Return a safe non-secret summary of `config.brokerBridge` for UI and backups.
 *
 * @param {any} raw
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 */
export function redactBrokerBridgeConfig(raw, { env = process.env } = {}) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const envUrl = String(env?.GEMINI_BROKER_URL || env?.AGENT_LB_BROKER_URL || '').trim();
  const envTok = String(env?.GEMINI_BROKER_API_TOKEN || env?.AGENT_LB_BROKER_TOKEN || '').trim();
  return {
    enabled: Boolean(cfg.enabled),
    baseUrl: sanitizeBrokerUrlForDisplay(cfg.baseUrl || envUrl || null),
    baseUrlSource: cfg.baseUrl ? 'config' : (envUrl ? 'env' : null),
    allowPrivate: Boolean(cfg.allowPrivate),
    hasApiToken: Boolean(cfg.apiToken || envTok),
    apiTokenSource: cfg.apiToken ? 'config' : (envTok ? 'env' : null),
    allowBanWriteback: Boolean(cfg.allowBanWriteback),
    timeoutMs: Number.isFinite(Number(cfg.timeoutMs)) ? Number(cfg.timeoutMs) : DEFAULT_BROKER_TIMEOUT_MS,
    maxCandidates: Number.isInteger(Number(cfg.maxCandidates)) ? Number(cfg.maxCandidates) : DEFAULT_BROKER_MAX_CANDIDATES,
  };
}

/**
 * Resolve effective runtime broker connection parameters from config + ENV.
 *
 * @param {any} rawConfig
 * @param {Record<string, string | undefined>} [env]
 */
function resolveBrokerRuntime(rawConfig, env = process.env) {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  if (cfg.enabled === false) {
    throw new Error('Broker bridge is disabled');
  }
  const allowPrivate = Boolean(cfg.allowPrivate);
  const rawUrl = cfg.baseUrl || String(env?.GEMINI_BROKER_URL || env?.AGENT_LB_BROKER_URL || '').trim();
  if (!rawUrl) {
    throw new Error('Broker bridge baseUrl is not configured');
  }
  const baseUrl = validateConnectUrl(rawUrl, { allowPrivateConnect: allowPrivate });
  const token = String(cfg.apiToken || env?.GEMINI_BROKER_API_TOKEN || env?.AGENT_LB_BROKER_TOKEN || '').trim() || null;
  const timeoutMs = Number.isFinite(Number(cfg.timeoutMs)) ? Number(cfg.timeoutMs) : DEFAULT_BROKER_TIMEOUT_MS;
  const maxCandidates = Number.isInteger(Number(cfg.maxCandidates)) ? Number(cfg.maxCandidates) : DEFAULT_BROKER_MAX_CANDIDATES;
  const allowBanWriteback = Boolean(cfg.allowBanWriteback);
  return { baseUrl, token, allowPrivate, timeoutMs, maxCandidates, allowBanWriteback };
}

/**
 * Execute an SSRF-guarded HTTP/HTTPS JSON request against `gemini-profile-broker`.
 * Enforces pinned DNS lookup, explicit 3xx redirect refusal, TLSv1.2+, timeout,
 * and bounded response size.
 *
 * @param {string} fullUrl
 * @param {{
 *   method?: 'GET' | 'POST',
 *   token?: string | null,
 *   allowPrivate?: boolean,
 *   timeoutMs?: number,
 *   body?: any,
 *   lookup?: typeof dns.lookup,
 *   fetchFn?: any,
 * }} [opts]
 */
export async function guardedBrokerRequest(fullUrl, {
  method = 'GET',
  token = null,
  allowPrivate = false,
  timeoutMs = DEFAULT_BROKER_TIMEOUT_MS,
  body = undefined,
  lookup = dns.lookup,
  fetchFn = null,
} = {}) {
  const validated = validateConnectUrl(fullUrl, { allowPrivateConnect: allowPrivate });
  const parsed = new URL(validated);
  const payloadStr = body !== undefined ? JSON.stringify(body) : null;

  if (typeof fetchFn === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payloadStr !== null ? { 'Content-Type': 'application/json' } : {}),
      };
      const res = await fetchFn(fullUrl, {
        method,
        headers,
        body: payloadStr ?? undefined,
        redirect: 'manual',
        signal: controller.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        throw new Error(`Broker unexpected redirect HTTP ${res.status}`);
      }
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > MAX_BROKER_HTTP_BYTES) {
        throw new Error(`Broker response exceeds ${MAX_BROKER_HTTP_BYTES} bytes`);
      }
      return { status: res.status, text };
    } finally {
      clearTimeout(timer);
    }
  }

  const isHttps = parsed.protocol === 'https:';
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80);
  const reqPath = `${parsed.pathname}${parsed.search}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let deadlineTimer = null;
    const clearDeadline = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };
    /** @param {Error} err */
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      reject(new Error(sanitizeBrokerError(err?.message || 'broker request failed', token ? [token] : [])));
    };
    /** @param {{ status: number, text: string }} result */
    const succeed = (result) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve(result);
    };

    const reqHeaders = {
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(payloadStr !== null
        ? {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(payloadStr, 'utf8')),
          }
        : {}),
    };

    const reqOptions = {
      hostname: cleanHost,
      port,
      path: reqPath,
      method,
      headers: reqHeaders,
      lookup: createConnectLookup({ allowPrivateConnect: allowPrivate, protocol: parsed.protocol, lookup }),
      agent: false,
      timeout: timeoutMs,
      ...(isHttps
        ? {
            servername: net.isIP(cleanHost) ? undefined : cleanHost,
            minVersion: 'TLSv1.2',
            rejectUnauthorized: true,
          }
        : {}),
    };

    const onResponse = (/** @type {import('node:http').IncomingMessage} */ res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) {
        res.destroy();
        req.destroy();
        fail(new Error(`Broker unexpected redirect HTTP ${status}`));
        return;
      }
      const cl = Number(res.headers['content-length']);
      if (Number.isFinite(cl) && cl > MAX_BROKER_HTTP_BYTES) {
        res.destroy();
        req.destroy();
        fail(new Error(`Broker response exceeds ${MAX_BROKER_HTTP_BYTES} bytes`));
        return;
      }
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      let ended = false;
      res.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_BROKER_HTTP_BYTES) {
          res.destroy();
          req.destroy();
          fail(new Error(`Broker response exceeds ${MAX_BROKER_HTTP_BYTES} bytes`));
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        ended = true;
        succeed({ status, text: Buffer.concat(chunks, total).toString('utf8') });
      });
      res.on('aborted', () => fail(new Error('Broker response aborted')));
      res.on('close', () => {
        if (!ended) fail(new Error('Broker response closed before completion'));
      });
      res.on('error', (err) => fail(err));
    };

    const req = isHttps
      ? https.request(reqOptions, onResponse)
      : http.request(reqOptions, onResponse);

    deadlineTimer = setTimeout(() => {
      req.destroy(new Error('Broker request timed out'));
    }, timeoutMs);

    req.on('timeout', () => {
      req.destroy(new Error('Broker request timed out'));
    });
    req.on('error', (err) => fail(err));
    if (payloadStr !== null) req.write(payloadStr);
    req.end();
  });
}

/**
 * Build a normalized-email lookup index across active AGY, Claude, and Codex pools.
 *
 * @param {any[]} [agyAccounts]
 * @param {any[]} [poolAccounts]
 */
export function buildActivePoolEmailIndex(agyAccounts = [], poolAccounts = []) {
  /** @type {Map<string, { poolType: string, accountId: string | null, accountName: string | null, needsAttention: boolean }>} */
  const map = new Map();

  for (const acc of agyAccounts || []) {
    if (!acc) continue;
    const email = normalizePoolEmail(acc.email);
    if (!email) continue;
    const diag = acc.diagnostics?.routingStatus || acc.diagnostics?.status || null;
    const needsAttention = Boolean(
      acc.health?.requiresReview ||
      (diag && ['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation'].includes(diag)),
    );
    map.set(email, {
      poolType: 'agy',
      accountId: acc.id || null,
      accountName: acc.name || acc.email || acc.id || null,
      needsAttention,
    });
  }

  for (const acc of poolAccounts || []) {
    if (!acc) continue;
    const email = normalizePoolEmail(acc.email || (typeof acc.name === 'string' && acc.name.includes('@') ? acc.name : null));
    if (!email || map.has(email)) continue;
    const errReason = acc.lastError && typeof acc.lastError === 'object' ? acc.lastError.reason : null;
    const needsAttention = Boolean(
      acc.deadRefreshToken ||
      acc._deadRefreshToken ||
      acc.needsRelogin ||
      acc.status === 'error' ||
      acc.status === 'auth' ||
      acc.unavailable === 'auth' ||
      acc.unavailable === 'unauthorized' ||
      errReason === 'auth' ||
      errReason === 'unauthorized',
    );
    map.set(email, {
      poolType: acc.provider || 'anthropic',
      accountId: acc.id || null,
      accountName: acc.name || acc.email || acc.id || null,
      needsAttention,
    });
  }

  return map;
}

/**
 * Normalize a single broker account record into strictly non-secret metadata.
 * Raw tokens, passwords, cookies, or secrets are NEVER copied.
 *
 * @param {any} raw
 * @param {Map<string, { poolType: string, accountId: string | null, accountName: string | null, needsAttention: boolean }>} poolIndex
 */
export function normalizeBrokerCandidate(raw, poolIndex) {
  if (!raw || typeof raw !== 'object') return null;
  const email = normalizePoolEmail(raw.email || raw.account_email || raw.google_email);
  const rawId = raw.id ?? raw.profile_id ?? raw.profileId ?? email;
  if (!rawId) return null;

  const id = String(rawId).trim().slice(0, 128);
  const subTier = String(raw.sub_tier ?? raw.subTier ?? raw.tier ?? 'unknown').trim().slice(0, 64) || 'unknown';
  const agBanned = Boolean(raw.ag_banned === true || raw.ag_banned === 1 || raw.agBanned === true);
  const validationRequired = Boolean(raw.validation_required === true || raw.validation_required === 1 || raw.validationRequired === true);
  const rawAvailable = raw.available !== undefined ? Boolean(raw.available) : (!agBanned && !validationRequired);
  const available = rawAvailable && !agBanned && !validationRequired;

  const match = email ? poolIndex.get(email) || null : null;
  const alreadyInPool = Boolean(match);

  /** @type {string[]} */
  const reasons = [];
  let recommendation = 'recommended';
  let status = 'available';

  if (agBanned) {
    status = 'ag_banned';
    recommendation = 'blocked_tos';
    reasons.push('ag_banned');
  } else if (validationRequired) {
    status = 'validation_required';
    recommendation = 'needs_validation';
    reasons.push('validation_required');
  } else if (!available) {
    status = 'unavailable';
    recommendation = 'unavailable';
    reasons.push('broker_unavailable');
  } else if (alreadyInPool) {
    status = 'in_pool';
    recommendation = match?.needsAttention ? 'update_recommended' : 'already_in_pool';
    reasons.push(`matched_in_pool:${match?.poolType || 'agy'}`);
  } else {
    reasons.push('ready_for_verified_import');
  }

  const canImport = Boolean(available && (!alreadyInPool || match?.needsAttention));

  return {
    source: 'broker',
    id,
    email: email || null,
    subTier,
    agBanned,
    validationRequired,
    available,
    status,
    alreadyInPool,
    poolType: match?.poolType || null,
    poolAccountName: match?.accountName || null,
    poolNeedsAttention: Boolean(match?.needsAttention),
    recommendation,
    canImport,
    reasons,
  };
}

/**
 * Fetch read-only candidate metadata from `gemini-profile-broker` and
 * deduplicate against active AgentLB AGY/Claude/Codex pools.
 *
 * @param {any} brokerConfig
 * @param {{
 *   agyAccounts?: any[],
 *   poolAccounts?: any[],
 *   hooks?: { env?: Record<string, string | undefined>, lookup?: typeof dns.lookup, fetchFn?: any },
 * }} [opts]
 */
export async function listBrokerCandidates(brokerConfig, {
  agyAccounts = [],
  poolAccounts = [],
  hooks = {},
} = {}) {
  const runtime = resolveBrokerRuntime(brokerConfig, hooks.env || process.env);
  const url = `${runtime.baseUrl}/api/candidates`;
  const resp = await guardedBrokerRequest(url, {
    method: 'GET',
    token: runtime.token,
    allowPrivate: runtime.allowPrivate,
    timeoutMs: runtime.timeoutMs,
    lookup: hooks.lookup,
    fetchFn: hooks.fetchFn,
  });

  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`Broker returned HTTP ${resp.status}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(resp.text || '{}');
  } catch {
    throw new Error('Broker returned invalid JSON');
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.candidates) ? parsed.candidates : (Array.isArray(parsed?.accounts) ? parsed.accounts : null));

  if (!rawList) {
    throw new Error('Broker response missing candidates array');
  }

  const poolIndex = buildActivePoolEmailIndex(agyAccounts, poolAccounts);
  const candidates = [];
  for (const entry of rawList.slice(0, runtime.maxCandidates)) {
    const normalized = normalizeBrokerCandidate(entry, poolIndex);
    if (normalized) candidates.push(normalized);
  }

  const orderRank = { recommended: 0, update_recommended: 1, already_in_pool: 2, needs_validation: 3, unavailable: 4, blocked_tos: 5 };
  candidates.sort((a, b) => (orderRank[a.recommendation] ?? 9) - (orderRank[b.recommendation] ?? 9) || String(a.email || a.id).localeCompare(String(b.email || b.id)));

  const counts = {
    total: candidates.length,
    available: candidates.filter((c) => c.canImport).length,
    alreadyInPool: candidates.filter((c) => c.alreadyInPool).length,
    agBanned: candidates.filter((c) => c.agBanned).length,
    validationRequired: candidates.filter((c) => c.validationRequired).length,
  };

  return {
    source: 'gemini-profile-broker',
    baseUrl: sanitizeBrokerUrlForDisplay(runtime.baseUrl),
    scannedAt: new Date().toISOString(),
    allowBanWriteback: runtime.allowBanWriteback,
    counts,
    candidates,
  };
}

/**
 * Detect Google ToS ban signals from a live `-low` verification result.
 *
 * @param {any} result
 * @returns {boolean}
 */
export function isTosViolationSignal(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.tosViolation === true || result.reason === 'tos_violation') return true;
  const text = `${result.error || ''} ${result.reason || ''} ${result.detail || ''}`;
  return /violation of terms of service|tos_violation|account.*disabled.*terms|exited with status 3.*disabled|permission_denied.*disabled/i.test(text);
}

/**
 * Refresh a Google OAuth token strictly in memory when `access_token` is
 * missing or expiring within 2 minutes and `refresh_token` + `client_id` exist.
 *
 * @param {any} rawToken
 * @param {{ timeoutMs?: number, fetchFn?: any, now?: number }} [opts]
 */
export async function refreshGoogleOAuthInMemory(rawToken, {
  timeoutMs = DEFAULT_BROKER_TIMEOUT_MS,
  fetchFn = globalThis.fetch,
  now = Date.now(),
} = {}) {
  if (!rawToken || typeof rawToken !== 'object') {
    throw new Error('Broker returned empty OAuth payload');
  }
  const tokenObj = rawToken.token && typeof rawToken.token === 'object' ? { ...rawToken.token } : { ...rawToken };
  const expiryMs = tokenObj.expiry ? Date.parse(String(tokenObj.expiry)) : 0;
  const hasFreshAccess = Boolean(tokenObj.access_token && Number.isFinite(expiryMs) && expiryMs > now + 120_000);
  const refreshToken = typeof tokenObj.refresh_token === 'string' ? tokenObj.refresh_token.trim() : '';
  const clientId = String(rawToken.client_id || tokenObj.client_id || '').trim();
  const clientSecret = String(rawToken.client_secret || tokenObj.client_secret || '').trim();

  if (!hasFreshAccess && refreshToken && clientId) {
    if (typeof fetchFn !== 'function') {
      throw new Error('OAuth refresh fetch unavailable');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
      });
      const res = await fetchFn(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
        redirect: 'manual',
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Google OAuth refresh failed (HTTP ${res.status})`);
      }
      const refreshed = await res.json();
      if (!refreshed?.access_token) {
        throw new Error('Google OAuth refresh response missing access_token');
      }
      tokenObj.access_token = refreshed.access_token;
      tokenObj.token_type = refreshed.token_type || tokenObj.token_type || 'Bearer';
      if (refreshed.id_token) rawToken = { ...rawToken, id_token: refreshed.id_token };
      const expiresIn = Number(refreshed.expires_in) || 3600;
      tokenObj.expiry = new Date(now + expiresIn * 1000).toISOString();
    } finally {
      clearTimeout(timer);
    }
  }

  if (!tokenObj.access_token || !tokenObj.refresh_token) {
    throw new Error('OAuth payload is missing access_token or refresh_token');
  }

  // Strictly whitelist OAuth token fields (strips client_secret, client_id, and any rogue broker fields)
  const cleanToken = {
    access_token: String(tokenObj.access_token),
    refresh_token: String(tokenObj.refresh_token),
    ...(tokenObj.token_type ? { token_type: String(tokenObj.token_type) } : {}),
    ...(tokenObj.expiry ? { expiry: String(tokenObj.expiry) } : {}),
    ...(tokenObj.scope ? { scope: String(tokenObj.scope) } : {}),
  };

  const fallbackEmail = normalizePoolEmail(rawToken.id_token_email || rawToken.email || rawToken.account_email);

  return {
    token: cleanToken,
    auth_method: rawToken.auth_method || 'consumer',
    ...(rawToken.id_token ? { id_token: rawToken.id_token } : {}),
    ...(rawToken.id_token_email
      ? { id_token_email: String(rawToken.id_token_email).trim() }
      : (!rawToken.id_token && fallbackEmail ? { id_token_email: fallbackEmail } : {})),
    ...(rawToken.email ? { email: rawToken.email } : {}),
    ...(rawToken.sub ? { sub: rawToken.sub } : {}),
  };
}

/**
 * Controlled 1-click admin AGY import from `gemini-profile-broker` (VAULT-30-02):
 * 1. Fetch OAuth token strictly in memory from broker.
 * 2. Refresh OAuth token in memory if expired.
 * 3. Execute MANDATORY live `-low` generation ToS verification BEFORE persistence.
 * 4. Persist to `agyStore.upsert()` ONLY if verification succeeds.
 * 5. On `tos_violation`, optionally post `ag_banned=1` write-back ONLY when
 *    both `brokerConfig.allowBanWriteback` AND `reportBanOnTos` are true.
 *
 * @param {{
 *   brokerConfig: any,
 *   candidateId: string,
 *   reportBanOnTos?: boolean,
 *   agyStore: any,
 *   verifyLiveAgyToken: (args: { email: string | null, token: any }) => Promise<{ ok: boolean, tosViolation?: boolean, reason?: string, error?: string, model?: string, elapsedMs?: number }>,
 *   hooks?: { env?: Record<string, string | undefined>, lookup?: typeof dns.lookup, fetchFn?: any, oauthFetchFn?: any, fetchBrokerOAuth?: any, refreshOAuthToken?: any },
 * }} params
 */
export async function importBrokerAgyAccount({
  brokerConfig,
  candidateId,
  reportBanOnTos = false,
  agyStore,
  verifyLiveAgyToken,
  hooks = {},
}) {
  const safeId = assertSafeBrokerCandidateId(candidateId);
  if (typeof verifyLiveAgyToken !== 'function') {
    throw new Error('Live AGY ToS verification hook is required before broker import');
  }
  if (!agyStore || typeof agyStore.upsert !== 'function') {
    throw new Error('AGY account store is unavailable');
  }

  const runtime = resolveBrokerRuntime(brokerConfig, hooks.env || process.env);

  // Step 1: Fetch OAuth credentials strictly in memory
  let rawOAuth;
  if (typeof hooks.fetchBrokerOAuth === 'function') {
    rawOAuth = await hooks.fetchBrokerOAuth(safeId, runtime);
  } else {
    const tokenUrl = `${runtime.baseUrl}/api/candidates/${encodeURIComponent(safeId)}/oauth-token`;
    const resp = await guardedBrokerRequest(tokenUrl, {
      method: 'POST',
      token: runtime.token,
      allowPrivate: runtime.allowPrivate,
      timeoutMs: runtime.timeoutMs,
      body: { purpose: 'agentlb_verified_import' },
      lookup: hooks.lookup,
      fetchFn: hooks.fetchFn,
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`Broker OAuth fetch failed (HTTP ${resp.status})`);
    }
    try {
      rawOAuth = JSON.parse(resp.text || '{}');
    } catch {
      throw new Error('Broker OAuth response was invalid JSON');
    }
  }

  const candidateEmail = normalizePoolEmail(rawOAuth?.email || rawOAuth?.account_email || rawOAuth?.id_token_email) || null;
  const subTier = typeof rawOAuth?.sub_tier === 'string'
    ? rawOAuth.sub_tier.trim()
    : (typeof rawOAuth?.subTier === 'string' ? rawOAuth.subTier.trim() : null);

  /** @type {string[]} */
  const sensitiveSecrets = [];
  const trackSecret = (v) => {
    if (typeof v === 'string' && v.trim().length >= 6) sensitiveSecrets.push(v.trim());
  };
  trackSecret(runtime.token);
  trackSecret(rawOAuth?.client_secret);
  trackSecret(rawOAuth?.id_token);
  trackSecret(rawOAuth?.access_token);
  trackSecret(rawOAuth?.refresh_token);
  trackSecret(rawOAuth?.token?.client_secret);
  trackSecret(rawOAuth?.token?.access_token);
  trackSecret(rawOAuth?.token?.refresh_token);

  // Step 2: Refresh OAuth token strictly in memory
  let verifiedTokenPayload;
  try {
    verifiedTokenPayload = typeof hooks.refreshOAuthToken === 'function'
      ? await hooks.refreshOAuthToken(rawOAuth, runtime)
      : await refreshGoogleOAuthInMemory(rawOAuth, {
          timeoutMs: runtime.timeoutMs,
          fetchFn: hooks.oauthFetchFn || hooks.fetchFn || globalThis.fetch,
        });
  } catch (err) {
    throw new Error(sanitizeBrokerError(err?.message || 'OAuth refresh failed', sensitiveSecrets));
  }
  trackSecret(verifiedTokenPayload?.id_token);
  trackSecret(verifiedTokenPayload?.token?.access_token);
  trackSecret(verifiedTokenPayload?.token?.refresh_token);

  // Step 3: Mandatory live `-low` generation ToS verification BEFORE persistence
  let verification;
  try {
    verification = await verifyLiveAgyToken({
      email: candidateEmail,
      token: verifiedTokenPayload,
    });
  } catch (err) {
    throw new Error(sanitizeBrokerError(err?.message || 'Live AGY verification failed', sensitiveSecrets));
  }

  if (!verification || !verification.ok) {
    const isTos = isTosViolationSignal(verification);
    /** @type {{ attempted: boolean, ok: boolean, error?: string }} */
    let banWriteback = { attempted: false, ok: false };

    // Explicit double opt-in required for ag_banned write-back
    if (isTos && runtime.allowBanWriteback && reportBanOnTos === true) {
      banWriteback.attempted = true;
      try {
        const banUrl = `${runtime.baseUrl}/api/candidates/${encodeURIComponent(safeId)}/ban`;
        const banResp = await guardedBrokerRequest(banUrl, {
          method: 'POST',
          token: runtime.token,
          allowPrivate: runtime.allowPrivate,
          timeoutMs: runtime.timeoutMs,
          body: { ag_banned: true, reason: 'tos_violation' },
          lookup: hooks.lookup,
          fetchFn: hooks.fetchFn,
        });
        banWriteback.ok = banResp.status >= 200 && banResp.status < 300;
        if (!banWriteback.ok) banWriteback.error = `HTTP ${banResp.status}`;
      } catch (err) {
        banWriteback.ok = false;
        banWriteback.error = sanitizeBrokerError(err?.message || 'ban writeback failed', sensitiveSecrets);
      }
    }

    return {
      ok: false,
      status: 422,
      reason: isTos ? 'tos_violation' : (verification?.reason || 'verification_failed'),
      error: sanitizeBrokerError(
        verification?.error || (isTos ? 'Google Terms of Service ban detected during live verification' : 'Live AGY verification failed'),
        sensitiveSecrets,
      ),
      persisted: false,
      banWriteback,
    };
  }

  // Step 4: Persist ONLY after passing live verification
  let saved;
  try {
    saved = agyStore.upsert(verifiedTokenPayload);
  } catch (err) {
    throw new Error(sanitizeBrokerError(err?.message || 'Failed to persist verified AGY account', sensitiveSecrets));
  }
  if (saved?.id && subTier && typeof agyStore.setSubscription === 'function') {
    try {
      agyStore.setSubscription(saved.id, { id: subTier, name: subTier });
    } catch {
      // Non-fatal: subscription tier will be refreshed on next check
    }
  }

  return {
    ok: true,
    status: 200,
    persisted: true,
    account: {
      id: saved?.id || null,
      email: saved?.email || candidateEmail,
      name: saved?.name || saved?.email || candidateEmail,
      subTier: subTier || saved?.subscription?.id || null,
    },
    verification: {
      ok: true,
      model: verification.model || null,
      elapsedMs: typeof verification.elapsedMs === 'number' ? verification.elapsedMs : null,
    },
  };
}

/**
 * Build a strictly secret-free, deduplicated candidate summary combining
 * 1Password Vault discovery and optional Broker discovery against active pools
 * (VAULT-30-03).
 *
 * @param {{
 *   vaultReport?: any,
 *   brokerReport?: any,
 *   poolAccounts?: any[],
 *   agyAccounts?: any[],
 * }} params
 */
export function buildSecretFreeCandidateSummary({
  vaultReport = null,
  brokerReport = null,
  poolAccounts = [],
  agyAccounts = [],
} = {}) {
  const poolIndex = buildActivePoolEmailIndex(agyAccounts, poolAccounts);
  /** @type {any[]} */
  const rows = [];
  const seenEmails = new Set();

  const vaultCandidates = Array.isArray(vaultReport?.candidates) ? vaultReport.candidates : [];
  for (const item of vaultCandidates) {
    if (!item || typeof item !== 'object') continue;
    const email = normalizePoolEmail(item.email);
    const poolMatch = item.poolMatch?.inPool
      ? item.poolMatch
      : (email ? poolIndex.get(email) : null);
    if (email) seenEmails.add(email);

    rows.push({
      source: '1password',
      provider: String(item.provider || 'unknown'),
      email: email || null,
      title: String(item.title || email || item.itemId || '').slice(0, 128),
      vaultName: item.vaultName ? String(item.vaultName).slice(0, 128) : null,
      subTier: null,
      credentialKind: String(item.credentialKind || 'unknown'),
      status: poolMatch ? 'in_pool' : String(item.recommendation || 'unknown'),
      recommendation: String(item.recommendation || 'unknown'),
      score: typeof item.score === 'number' ? item.score : null,
      alreadyInPool: Boolean(poolMatch),
      poolType: poolMatch?.poolType || null,
      poolAccountName: poolMatch?.accountName || null,
      agBanned: false,
      validationRequired: false,
      reasons: Array.isArray(item.reasons) ? item.reasons.map((r) => String(r)).slice(0, 12) : [],
    });
  }

  const brokerCandidates = Array.isArray(brokerReport?.candidates) ? brokerReport.candidates : [];
  for (const item of brokerCandidates) {
    if (!item || typeof item !== 'object') continue;
    const email = normalizePoolEmail(item.email);
    const poolMatch = email ? poolIndex.get(email) : null;
    const duplicateInVault = Boolean(email && seenEmails.has(email));

    rows.push({
      source: 'broker',
      provider: 'agy',
      email: email || null,
      title: String(email || item.id || '').slice(0, 128),
      vaultName: null,
      subTier: item.subTier ? String(item.subTier).slice(0, 64) : null,
      credentialKind: 'broker_oauth',
      status: String(item.status || 'unknown'),
      recommendation: String(item.recommendation || 'unknown'),
      score: null,
      alreadyInPool: Boolean(item.alreadyInPool || poolMatch),
      poolType: item.poolType || poolMatch?.poolType || null,
      poolAccountName: item.poolAccountName || poolMatch?.accountName || null,
      agBanned: Boolean(item.agBanned),
      validationRequired: Boolean(item.validationRequired),
      duplicateInVault,
      reasons: Array.isArray(item.reasons) ? item.reasons.map((r) => String(r)).slice(0, 12) : [],
    });
  }

  const counts = {
    total: rows.length,
    fromVault: rows.filter((r) => r.source === '1password').length,
    fromBroker: rows.filter((r) => r.source === 'broker').length,
    alreadyInPool: rows.filter((r) => r.alreadyInPool).length,
    recommended: rows.filter((r) => r.recommendation === 'recommended' || r.recommendation === 'update_recommended').length,
    agBanned: rows.filter((r) => r.agBanned).length,
    validationRequired: rows.filter((r) => r.validationRequired).length,
  };

  return {
    exportedAt: new Date().toISOString(),
    secretFree: true,
    counts,
    candidates: rows,
  };
}

/**
 * Escape a single CSV cell per RFC-4180 and neutralize spreadsheet formula
 * injection (`=`, `+`, `-`, `@`, `\t`, `\r`).
 *
 * @param {any} value
 * @returns {string}
 */
function csvCell(value) {
  let str = value == null ? '' : String(value);
  str = str.replace(/[\r\n]+/g, ' ');
  if (/^(?:\s*[=+\-@]|[\t\r])/.test(str)) {
    str = `'${str}`;
  }
  if (/[",]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Format a secret-free candidate summary as RFC-4180 CSV with formula guard.
 *
 * @param {ReturnType<typeof buildSecretFreeCandidateSummary>} summary
 * @returns {string}
 */
export function formatCandidateSummaryCsv(summary) {
  const headers = [
    'source',
    'provider',
    'email',
    'title',
    'vaultName',
    'subTier',
    'credentialKind',
    'status',
    'recommendation',
    'alreadyInPool',
    'poolType',
    'poolAccountName',
    'agBanned',
    'validationRequired',
    'reasons',
  ];
  const lines = [headers.join(',')];
  for (const row of summary?.candidates || []) {
    lines.push([
      csvCell(row.source),
      csvCell(row.provider),
      csvCell(row.email),
      csvCell(row.title),
      csvCell(row.vaultName),
      csvCell(row.subTier),
      csvCell(row.credentialKind),
      csvCell(row.status),
      csvCell(row.recommendation),
      csvCell(row.alreadyInPool ? 'true' : 'false'),
      csvCell(row.poolType),
      csvCell(row.poolAccountName),
      csvCell(row.agBanned ? 'true' : 'false'),
      csvCell(row.validationRequired ? 'true' : 'false'),
      csvCell(Array.isArray(row.reasons) ? row.reasons.join('; ') : ''),
    ].join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
