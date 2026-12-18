// @ts-check
// Phase 35: Native Meta Muse Code OAuth Device Flow (`auth.meta.com`) +
// automatic subscription API key minting (`POST https://api.meta.ai/muse-code/key`) +
// direct OpenAI/Responses/Anthropic inference over `https://api.meta.ai/v1`.
//
// Security & architectural invariants:
// - Zero external runtime dependencies (pure Node.js ESM).
// - Fail-closed on redirects (`redirect: 'manual'`) for all OAuth & key-minting calls.
// - Never logs or embeds OAuth access tokens, refresh tokens, device codes, or API keys
//   in error messages or public views.
// - Single-flight per-account key minting prevents concurrent refresh storms.
// - Automatic 1x key re-mint retry on upstream HTTP 401 before failing over.

import { randomBytes } from 'node:crypto';

export const MUSE_CODE_AUTH_BASE = 'https://auth.meta.com';
export const MUSE_CODE_CLIENT_ID = '1031625952748946';
export const MUSE_CODE_DEVICE_AUTH_PATH = '/oidc/device/authorization/';
export const MUSE_CODE_DEVICE_TOKEN_PATH = '/oidc/device/token/';
export const MUSE_CODE_DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
export const MUSE_CODE_KEY_URL = 'https://api.meta.ai/muse-code/key';
export const MUSE_CODE_API_BASE = 'https://api.meta.ai/v1';
export const MUSE_CODE_USER_AGENT = 'muse-code/launcher-4';
export const MUSE_CODE_DEFAULT_MODEL = 'muse-spark-1.3';

// Default lifetime when `/muse-code/key` omits an explicit expiry (50 min)
const DEFAULT_MINTED_KEY_TTL_MS = 50 * 60 * 1000;
// Refresh proactively when less than 5 min remain on a minted key
const KEY_REFRESH_LEEWAY_MS = 5 * 60 * 1000;
const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024;

export const MUSE_CODE_MODELS = Object.freeze([
  Object.freeze({
    id: 'muse-spark-1.3',
    name: 'Meta Muse Spark 1.3 (Muse Code API)',
    display_name: 'Meta Muse Spark 1.3',
    description: 'Meta Muse Spark 1.3 via native Muse Code OAuth API (1M context, reasoning, tools)',
    provider: 'muse',
    context_window: 1048576,
    max_tokens: 131072,
  }),
  Object.freeze({
    id: 'muse-wonder-1.0',
    name: 'Meta Muse Wonder 1.0 (Muse Code API)',
    display_name: 'Meta Muse Wonder 1.0',
    description: 'Meta Muse Wonder 1.0 flagship reasoning model via native Muse Code OAuth API',
    provider: 'muse',
    context_window: 1048576,
    max_tokens: 131072,
  }),
  Object.freeze({
    id: 'muse-spark-1.2',
    name: 'Meta Muse Spark 1.2 (Muse Code API)',
    display_name: 'Meta Muse Spark 1.2',
    description: 'Meta Muse Spark 1.2 via native Muse Code OAuth API',
    provider: 'muse',
    context_window: 1048576,
    max_tokens: 131072,
  }),
  Object.freeze({
    id: 'muse-spark-1.1',
    name: 'Meta Muse Spark 1.1 (Muse Code API)',
    display_name: 'Meta Muse Spark 1.1',
    description: 'Meta Muse Spark 1.1 via native Muse Code OAuth API',
    provider: 'muse',
    context_window: 1048576,
    max_tokens: 131072,
  }),
]);

/** Single-flight key-mint promises keyed by account name. @type {Map<string, Promise<any>>} */
const inFlightMints = new Map();

/**
 * Normalize an incoming model ID for `https://api.meta.ai/v1`.
 * Maps generic `muse-spark` alias to `muse-spark-1.3`.
 *
 * @param {string} requestedModel
 * @returns {string}
 */
export function resolveMuseCodeUpstreamModel(requestedModel) {
  const clean = String(requestedModel || '').trim();
  if (!clean || clean.toLowerCase() === 'muse-spark' || clean.toLowerCase() === 'muse') {
    return MUSE_CODE_DEFAULT_MODEL;
  }
  return clean;
}

/**
 * Validate that a verification URI returned by `auth.meta.com` uses HTTPS
 * and belongs to Meta's auth domain (fail-closed against open-redirect tampering).
 *
 * @param {any} raw
 * @returns {string | null}
 */
function normalizeMetaAuthHttpsUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const upgraded = trimmed.startsWith('http://') ? `https://${trimmed.slice('http://'.length)}` : trimmed;
  try {
    const parsed = new URL(upgraded);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'auth.meta.com' && !host.endsWith('.meta.com')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Read response text with a strict byte cap so misbehaving endpoints cannot OOM Node.
 *
 * @param {Response} response
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
async function readBoundedText(response, maxBytes = MAX_JSON_RESPONSE_BYTES) {
  if (!response.body) {
    const txt = await response.text();
    return txt.length > maxBytes ? txt.slice(0, maxBytes) : txt;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('upstream response exceeded size limit');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Safe JSON parse returning null on failure.
 * @param {string} text
 */
function safeJsonParse(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Parse Retry-After header (seconds or HTTP-date) into ISO-8601 string or null.
 *
 * @param {string | null | undefined} retryAfter
 * @param {number} nowMs
 * @returns {string | null}
 */
export function parseRetryAfterToIso(retryAfter, nowMs = Date.now()) {
  if (!retryAfter || typeof retryAfter !== 'string') return null;
  const trimmed = retryAfter.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const sec = Math.max(1, Math.min(Number(trimmed), 7 * 86400));
    return new Date(nowMs + sec * 1000).toISOString();
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed) && parsed > nowMs) {
    return new Date(parsed).toISOString();
  }
  return null;
}

/**
 * Start an OAuth 2.0 Device Authorization flow against `auth.meta.com`.
 *
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   clientId?: string,
 *   authBase?: string,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} [opts]
 */
export async function startMuseCodeDeviceFlow({
  fetchImpl = fetch,
  clientId = MUSE_CODE_CLIENT_ID,
  authBase = MUSE_CODE_AUTH_BASE,
  timeoutMs = 15_000,
  now = () => Date.now(),
} = {}) {
  const url = `${authBase.replace(/\/+$/, '')}${MUSE_CODE_DEVICE_AUTH_PATH}`;
  const body = new URLSearchParams({ client_id: clientId }).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': MUSE_CODE_USER_AGENT,
      },
      body,
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error('Meta OAuth device authorization redirected unexpectedly');
    }
    text = await readBoundedText(res, 64 * 1024);
  } finally {
    clearTimeout(timer);
  }

  const json = safeJsonParse(text);
  if (!res.ok || !json || typeof json !== 'object') {
    throw new Error(`Meta OAuth device authorization failed (HTTP ${res.status})`);
  }

  const deviceCode = typeof json.device_code === 'string' ? json.device_code.trim() : '';
  const userCode = typeof json.user_code === 'string' ? json.user_code.trim() : '';
  const verificationUri = normalizeMetaAuthHttpsUrl(json.verification_uri);
  const verificationUriComplete = normalizeMetaAuthHttpsUrl(json.verification_uri_complete) || verificationUri;
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error('Meta OAuth device authorization returned incomplete response');
  }

  const rawExpires = Number(json.expires_in);
  const expiresInSec = Number.isFinite(rawExpires)
    ? Math.max(60, Math.min(1800, Math.floor(rawExpires)))
    : 600;
  const rawInterval = Number(json.interval);
  const intervalSec = Number.isFinite(rawInterval) && rawInterval > 0
    ? Math.max(1, Math.min(30, Math.floor(rawInterval)))
    : 5;

  const nowMs = now();
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresInSec,
    intervalSec,
    expiresAtMs: nowMs + expiresInSec * 1000,
    expiresAt: new Date(nowMs + expiresInSec * 1000).toISOString(),
  };
}

/**
 * Poll `auth.meta.com/oidc/device/token/` once for a pending device code.
 *
 * @param {{
 *   deviceCode: string,
 *   fetchImpl?: typeof fetch,
 *   clientId?: string,
 *   authBase?: string,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} opts
 */
export async function pollMuseCodeDeviceToken({
  deviceCode,
  fetchImpl = fetch,
  clientId = MUSE_CODE_CLIENT_ID,
  authBase = MUSE_CODE_AUTH_BASE,
  timeoutMs = 15_000,
  now = () => Date.now(),
}) {
  if (typeof deviceCode !== 'string' || !deviceCode.trim()) {
    throw new Error('deviceCode is required');
  }
  const url = `${authBase.replace(/\/+$/, '')}${MUSE_CODE_DEVICE_TOKEN_PATH}`;
  const body = new URLSearchParams({
    grant_type: MUSE_CODE_DEVICE_GRANT,
    device_code: deviceCode.trim(),
    client_id: clientId,
  }).toString();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': MUSE_CODE_USER_AGENT,
      },
      body,
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      return { status: 'error', error: 'oauth_token_redirected' };
    }
    text = await readBoundedText(res, 64 * 1024);
  } finally {
    clearTimeout(timer);
  }

  const json = safeJsonParse(text);

  if (res.ok && json && typeof json === 'object') {
    const accessToken = typeof json.access_token === 'string' ? json.access_token.trim() : '';
    if (!accessToken || /[\r\n]/.test(accessToken)) {
      return { status: 'error', error: 'oauth_missing_access_token' };
    }
    const refreshToken = typeof json.refresh_token === 'string' && json.refresh_token.trim() && !/[\r\n]/.test(json.refresh_token)
      ? json.refresh_token.trim()
      : null;
    const expiresIn = Number(json.expires_in);
    const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0
      ? new Date(now() + expiresIn * 1000).toISOString()
      : null;
    return {
      status: 'authorized',
      accessToken,
      refreshToken,
      tokenType: typeof json.token_type === 'string' ? json.token_type : 'Bearer',
      tokenExpiresAt: expiresAt,
    };
  }

  const errCode = typeof json?.error === 'string' ? json.error.trim().toLowerCase() : '';
  if (errCode === 'authorization_pending') return { status: 'pending' };
  if (errCode === 'slow_down') return { status: 'slow_down' };
  if (errCode === 'access_denied') return { status: 'denied', error: 'access_denied' };
  if (errCode === 'expired_token') return { status: 'expired', error: 'expired_token' };
  return {
    status: 'error',
    error: errCode || `oauth_http_${res.status}`,
  };
}

/**
 * Exchange a Meta OAuth access token (from `auth.meta.com`) for a subscription
 * Model API key via `POST https://api.meta.ai/muse-code/key`.
 *
 * @param {{
 *   accessToken: string,
 *   fetchImpl?: typeof fetch,
 *   keyUrl?: string,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} opts
 */
export async function mintMuseCodeApiKey({
  accessToken,
  fetchImpl = fetch,
  keyUrl = MUSE_CODE_KEY_URL,
  timeoutMs = 20_000,
  now = () => Date.now(),
}) {
  if (typeof accessToken !== 'string' || !accessToken.trim() || /[\r\n]/.test(accessToken)) {
    return { ok: false, status: 400, authExpired: true, error: 'invalid_access_token' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetchImpl(keyUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken.trim()}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': MUSE_CODE_USER_AGENT,
      },
      body: '{}',
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, status: res.status, authExpired: false, error: 'muse_code_key_redirected' };
    }
    text = await readBoundedText(res, 64 * 1024);
  } catch (err) {
    return { ok: false, status: 502, authExpired: false, error: `muse_code_key_network_error: ${err?.message || 'unreachable'}` };
  } finally {
    clearTimeout(timer);
  }

  const json = safeJsonParse(text);

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      status: res.status,
      authExpired: true,
      error: (typeof json?.detail === 'string' && json.detail.slice(0, 120))
        || (typeof json?.error?.message === 'string' && json.error.message.slice(0, 120))
        || `muse_code_auth_rejected_${res.status}`,
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      authExpired: false,
      error: (typeof json?.detail === 'string' && json.detail.slice(0, 120))
        || (typeof json?.error?.message === 'string' && json.error.message.slice(0, 120))
        || `muse_code_key_http_${res.status}`,
    };
  }

  const data = json && typeof json === 'object' ? (json.data && typeof json.data === 'object' ? json.data : json) : null;
  const rawKey = data
    ? (data.api_key || data.apiKey || data.key || data.token || data.access_token || null)
    : (typeof text === 'string' && text.trim().startsWith('LLM|') ? text.trim() : null);

  if (typeof rawKey !== 'string' || !rawKey.trim() || /[\r\n]/.test(rawKey)) {
    return { ok: false, status: 502, authExpired: false, error: 'muse_code_key_missing_in_response' };
  }

  const nowMs = now();
  let apiKeyExpiresAt = null;
  const rawExpAt = data?.expires_at ?? data?.expiresAt ?? null;
  const rawExpIn = data?.expires_in ?? data?.expiresIn ?? null;
  if (typeof rawExpAt === 'number' && Number.isFinite(rawExpAt)) {
    const ms = rawExpAt > 1e12 ? rawExpAt : rawExpAt * 1000;
    if (ms > nowMs) apiKeyExpiresAt = new Date(ms).toISOString();
  } else if (typeof rawExpAt === 'string' && Number.isFinite(Date.parse(rawExpAt))) {
    apiKeyExpiresAt = new Date(Date.parse(rawExpAt)).toISOString();
  } else if (Number.isFinite(Number(rawExpIn)) && Number(rawExpIn) > 0) {
    apiKeyExpiresAt = new Date(nowMs + Number(rawExpIn) * 1000).toISOString();
  }
  if (!apiKeyExpiresAt) {
    apiKeyExpiresAt = new Date(nowMs + DEFAULT_MINTED_KEY_TTL_MS).toISOString();
  }

  const tier = typeof data?.tier === 'string' && data.tier.trim()
    ? data.tier.trim().slice(0, 48)
    : (typeof data?.plan === 'string' && data.plan.trim() ? data.plan.trim().slice(0, 48) : null);

  return {
    ok: true,
    status: res.status,
    apiKey: rawKey.trim(),
    apiKeyExpiresAt,
    mintedAt: new Date(nowMs).toISOString(),
    tier,
  };
}

/**
 * Probe `GET https://api.meta.ai/v1/models` using a minted Muse Code API key.
 *
 * @param {{
 *   apiKey: string,
 *   fetchImpl?: typeof fetch,
 *   apiBase?: string,
 *   timeoutMs?: number,
 * }} opts
 */
export async function fetchMuseCodeModels({
  apiKey,
  fetchImpl = fetch,
  apiBase = MUSE_CODE_API_BASE,
  timeoutMs = 15_000,
}) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    return { ok: false, status: 400, models: [], error: 'missing_api_key' };
  }
  const url = `${apiBase.replace(/\/+$/, '')}/models`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        Accept: 'application/json',
        'User-Agent': MUSE_CODE_USER_AGENT,
      },
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, status: res.status, models: [], error: 'models_redirected' };
    }
    const text = await readBoundedText(res, 256 * 1024);
    const json = safeJsonParse(text);
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        models: [],
        error: json?.error?.message || `models_http_${res.status}`,
      };
    }
    const items = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
    const models = items
      .map((m) => (typeof m === 'string' ? m : (typeof m?.id === 'string' ? m.id : null)))
      .filter(Boolean);
    return { ok: true, status: res.status, models };
  } catch (err) {
    return { ok: false, status: 502, models: [], error: err?.message || 'models_fetch_failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalize an imported `~/.config/muse/auth.json` or direct credential JSON object
 * into an encrypted-store-ready `museCodeAuth` blob.
 *
 * @param {any} raw
 * @param {() => number} [now]
 */
export function normalizeMuseCodeAuthImport(raw, now = () => Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Muse Code auth payload must be a JSON object');
  }
  const metaSlot = raw.providers?.meta && typeof raw.providers.meta === 'object'
    ? raw.providers.meta
    : raw;

  const accessToken = typeof (metaSlot.access_token || metaSlot.accessToken) === 'string'
    ? String(metaSlot.access_token || metaSlot.accessToken).trim()
    : null;
  const refreshToken = typeof (metaSlot.refresh_token || metaSlot.refreshToken) === 'string'
    ? String(metaSlot.refresh_token || metaSlot.refreshToken).trim()
    : null;
  const apiKey = typeof (metaSlot.api_key || metaSlot.apiKey) === 'string'
    ? String(metaSlot.api_key || metaSlot.apiKey).trim()
    : null;

  if (!accessToken && !apiKey) {
    throw new Error('Muse Code auth JSON must contain access_token (from ~/.config/muse/auth.json) or api_key');
  }
  if ((accessToken && /[\r\n]/.test(accessToken)) || (apiKey && /[\r\n]/.test(apiKey)) || (refreshToken && /[\r\n]/.test(refreshToken))) {
    throw new Error('Muse Code credentials contain invalid header characters');
  }

  let tokenExpiresAt = null;
  const rawExp = metaSlot.expires_at ?? metaSlot.tokenExpiresAt ?? null;
  if (typeof rawExp === 'number' && Number.isFinite(rawExp) && rawExp > 0) {
    const ms = rawExp > 1e12 ? rawExp : rawExp * 1000;
    tokenExpiresAt = new Date(ms).toISOString();
  } else if (typeof rawExp === 'string' && Number.isFinite(Date.parse(rawExp))) {
    tokenExpiresAt = new Date(Date.parse(rawExp)).toISOString();
  }

  return {
    accessToken,
    refreshToken,
    tokenExpiresAt,
    apiKey,
    apiKeyExpiresAt: apiKey ? new Date(now() + DEFAULT_MINTED_KEY_TTL_MS).toISOString() : null,
    mintedAt: apiKey ? new Date(now()).toISOString() : null,
    updatedAt: new Date(now()).toISOString(),
    tier: typeof metaSlot.tier === 'string' ? metaSlot.tier.trim().slice(0, 48) : null,
  };
}

/**
 * Resolve a fresh Muse Code Model API key for an account, using single-flight
 * deduplication and automatic re-minting via `POST /muse-code/key`.
 *
 * @param {{
 *   accountName: string,
 *   store: any,
 *   forceRefresh?: boolean,
 *   fetchImpl?: typeof fetch,
 *   keyUrl?: string,
 *   now?: () => number,
 * }} opts
 */
export async function resolveMuseCodeApiKey({
  accountName,
  store,
  forceRefresh = false,
  fetchImpl = fetch,
  keyUrl = MUSE_CODE_KEY_URL,
  now = () => Date.now(),
}) {
  const internal = store.getInternalAccount(accountName);
  const auth = internal?.museCodeAuth;
  if (!auth || (!auth.accessToken && !auth.apiKey)) {
    return { ok: false, authExpired: true, error: 'muse_code_oauth_not_connected' };
  }

  const nowMs = now();
  const expMs = auth.apiKeyExpiresAt ? Date.parse(auth.apiKeyExpiresAt) : NaN;
  const cachedFresh = !forceRefresh
    && typeof auth.apiKey === 'string'
    && auth.apiKey.trim().length > 0
    && (!Number.isFinite(expMs) || expMs - nowMs > KEY_REFRESH_LEEWAY_MS);

  if (cachedFresh) {
    return { ok: true, apiKey: auth.apiKey.trim(), minted: false };
  }

  if (!auth.accessToken) {
    if (auth.apiKey && !forceRefresh) {
      return { ok: true, apiKey: auth.apiKey.trim(), minted: false };
    }
    return { ok: false, authExpired: true, error: 'muse_code_oauth_no_refreshable_token' };
  }

  const existing = inFlightMints.get(accountName);
  if (existing) return existing;

  const task = (async () => {
    const minted = await mintMuseCodeApiKey({
      accessToken: auth.accessToken,
      fetchImpl,
      keyUrl,
      now,
    });
    if (!minted.ok) {
      if (minted.authExpired && typeof store.clearMuseCodeAuth === 'function') {
        await store.clearMuseCodeAuth(accountName, minted.error || 'muse_code_oauth_expired').catch(() => {});
      }
      return minted;
    }
    const updatedAuth = {
      ...auth,
      apiKey: minted.apiKey,
      apiKeyExpiresAt: minted.apiKeyExpiresAt,
      mintedAt: minted.mintedAt,
      updatedAt: new Date(now()).toISOString(),
      tier: minted.tier || auth.tier || null,
    };
    if (typeof store.saveMuseCodeAuth === 'function') {
      await store.saveMuseCodeAuth(accountName, updatedAuth);
    }
    return { ok: true, apiKey: minted.apiKey, minted: true, tier: updatedAuth.tier };
  })().finally(() => {
    if (inFlightMints.get(accountName) === task) {
      inFlightMints.delete(accountName);
    }
  });

  inFlightMints.set(accountName, task);
  return task;
}

/**
 * Convert an Anthropic `/v1/messages` request body into an OpenAI `/v1/chat/completions` body
 * targeting `https://api.meta.ai/v1/chat/completions`.
 *
 * @param {any} anthropicBody
 * @param {string} upstreamModel
 */
export function translateAnthropicToOpenAiChat(anthropicBody, upstreamModel) {
  const messages = [];
  if (typeof anthropicBody?.system === 'string' && anthropicBody.system.trim()) {
    messages.push({ role: 'system', content: anthropicBody.system });
  } else if (Array.isArray(anthropicBody?.system)) {
    const sysText = anthropicBody.system
      .map((b) => (typeof b === 'string' ? b : (typeof b?.text === 'string' ? b.text : '')))
      .filter(Boolean)
      .join('\n');
    if (sysText) messages.push({ role: 'system', content: sysText });
  }

  if (Array.isArray(anthropicBody?.messages)) {
    for (const msg of anthropicBody.messages) {
      if (!msg || typeof msg !== 'object') continue;
      const role = msg.role === 'assistant' ? 'assistant' : 'user';
      if (typeof msg.content === 'string') {
        messages.push({ role, content: msg.content });
        continue;
      }
      if (!Array.isArray(msg.content)) continue;

      const textParts = [];
      const toolCalls = [];
      const toolResults = [];
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push({ type: 'text', text: block.text });
        } else if (block.type === 'image' && block.source?.type === 'base64' && block.source.data) {
          const mediaType = block.source.media_type || 'image/png';
          textParts.push({
            type: 'image_url',
            image_url: { url: `data:${mediaType};base64,${block.source.data}` },
          });
        } else if (block.type === 'tool_use' && block.name) {
          toolCalls.push({
            id: block.id || `call_${randomBytes(6).toString('hex')}`,
            type: 'function',
            function: {
              name: block.name,
              arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input || {}),
            },
          });
        } else if (block.type === 'tool_result') {
          const outText = typeof block.content === 'string'
            ? block.content
            : (Array.isArray(block.content)
              ? block.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean).join('\n')
              : JSON.stringify(block.content ?? ''));
          toolResults.push({
            role: 'tool',
            tool_call_id: block.tool_use_id || 'call_unknown',
            content: outText,
          });
        }
      }

      if (role === 'assistant' && toolCalls.length > 0) {
        const joined = textParts.filter((p) => p.type === 'text').map((p) => p.text).join('\n') || null;
        messages.push({ role: 'assistant', content: joined, tool_calls: toolCalls });
      } else if (textParts.length > 0) {
        const hasImage = textParts.some((p) => p.type === 'image_url');
        messages.push({
          role,
          content: hasImage ? textParts : textParts.map((p) => p.text).join('\n'),
        });
      }
      for (const tr of toolResults) messages.push(tr);
    }
  }

  /** @type {Record<string, any>} */
  const out = {
    model: upstreamModel,
    messages,
    stream: Boolean(anthropicBody?.stream),
  };
  if (Number.isFinite(Number(anthropicBody?.max_tokens))) {
    out.max_tokens = Number(anthropicBody.max_tokens);
  }
  if (typeof anthropicBody?.temperature === 'number') {
    out.temperature = anthropicBody.temperature;
  }
  if (typeof anthropicBody?.top_p === 'number') {
    out.top_p = anthropicBody.top_p;
  }
  if (Array.isArray(anthropicBody?.stop_sequences) && anthropicBody.stop_sequences.length > 0) {
    out.stop = anthropicBody.stop_sequences;
  }
  if (Array.isArray(anthropicBody?.tools) && anthropicBody.tools.length > 0) {
    out.tools = anthropicBody.tools
      .filter((t) => t && typeof t.name === 'string')
      .map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: t.input_schema || { type: 'object', properties: {} },
        },
      }));
  }
  return out;
}

/**
 * Convert an OpenAI `/v1/chat/completions` JSON response into an Anthropic `/v1/messages` response.
 *
 * @param {any} openAiJson
 * @param {string} requestedModel
 */
export function translateOpenAiChatToAnthropic(openAiJson, requestedModel) {
  const choice = Array.isArray(openAiJson?.choices) ? openAiJson.choices[0] : null;
  const msg = choice?.message || {};
  const contentBlocks = [];
  if (typeof msg.content === 'string' && msg.content.length > 0) {
    contentBlocks.push({ type: 'text', text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let parsedInput = {};
      try {
        parsedInput = typeof tc?.function?.arguments === 'string'
          ? JSON.parse(tc.function.arguments || '{}')
          : (tc?.function?.arguments || {});
      } catch {
        parsedInput = { raw: String(tc?.function?.arguments || '') };
      }
      contentBlocks.push({
        type: 'tool_use',
        id: tc.id || `toolu_${randomBytes(6).toString('hex')}`,
        name: tc?.function?.name || 'tool',
        input: parsedInput,
      });
    }
  }
  if (contentBlocks.length === 0) contentBlocks.push({ type: 'text', text: '' });

  const finishReason = choice?.finish_reason || 'stop';
  const stopReason = finishReason === 'tool_calls'
    ? 'tool_use'
    : (finishReason === 'length' ? 'max_tokens' : 'end_turn');

  const inputTokens = Number(openAiJson?.usage?.prompt_tokens) || 0;
  const outputTokens = Number(openAiJson?.usage?.completion_tokens) || 0;

  return {
    id: `msg_muse_${randomBytes(10).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel,
    content: contentBlocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}

/**
 * Pipe an OpenAI SSE stream (`chat.completion.chunk`) as Anthropic `/v1/messages` SSE events.
 *
 * @param {Response} upstreamRes
 * @param {any} res
 * @param {{ requestedModel: string, accountName: string }} meta
 * @returns {Promise<{ inputTokens: number, outputTokens: number, replyText: string }>}
 */
async function pipeOpenAiSseAsAnthropic(upstreamRes, res, { requestedModel, accountName }) {
  const msgId = `msg_muse_${randomBytes(10).toString('hex')}`;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Muse-Account': accountName,
    'X-Muse-Transport': 'muse-code-oauth',
  });
  res.write(`event: message_start\ndata: ${JSON.stringify({
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: requestedModel,
      content: [],
      stop_reason: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  })}\n\n`);

  let textBlockOpened = false;
  let nextBlockIdx = 0;
  let textBlockIdx = -1;
  /** @type {Map<number, { blockIdx: number }>} */
  const toolBlocks = new Map();
  let inputTokens = 0;
  let outputTokens = 0;
  let stopReason = 'end_turn';
  let replyText = '';
  let buffer = '';

  const reader = upstreamRes.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw || raw === '[DONE]') continue;
          const chunk = safeJsonParse(raw);
          if (!chunk || typeof chunk !== 'object') continue;
          if (chunk.usage) {
            inputTokens = Number(chunk.usage.prompt_tokens) || inputTokens;
            outputTokens = Number(chunk.usage.completion_tokens) || outputTokens;
          }
          const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
          if (!choice) continue;
          const delta = choice.delta || {};
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            if (!textBlockOpened) {
              textBlockOpened = true;
              textBlockIdx = nextBlockIdx++;
              res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: textBlockIdx, content_block: { type: 'text', text: '' } })}\n\n`);
            }
            replyText += delta.content;
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: textBlockIdx, delta: { type: 'text_delta', text: delta.content } })}\n\n`);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const tcIdx = Number.isInteger(tc?.index) ? tc.index : 0;
              let tb = toolBlocks.get(tcIdx);
              if (!tb) {
                if (textBlockOpened && textBlockIdx >= 0) {
                  res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: textBlockIdx })}\n\n`);
                  textBlockOpened = false;
                }
                const bIdx = nextBlockIdx++;
                tb = { blockIdx: bIdx };
                toolBlocks.set(tcIdx, tb);
                res.write(`event: content_block_start\ndata: ${JSON.stringify({
                  type: 'content_block_start',
                  index: bIdx,
                  content_block: {
                    type: 'tool_use',
                    id: tc.id || `toolu_${randomBytes(6).toString('hex')}`,
                    name: tc?.function?.name || 'tool',
                    input: {},
                  },
                })}\n\n`);
              }
              if (typeof tc?.function?.arguments === 'string' && tc.function.arguments.length > 0) {
                res.write(`event: content_block_delta\ndata: ${JSON.stringify({
                  type: 'content_block_delta',
                  index: tb.blockIdx,
                  delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
                })}\n\n`);
              }
            }
          }
          if (choice.finish_reason) {
            stopReason = choice.finish_reason === 'tool_calls'
              ? 'tool_use'
              : (choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn');
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  if (textBlockOpened && textBlockIdx >= 0) {
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: textBlockIdx })}\n\n`);
  }
  for (const tb of toolBlocks.values()) {
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: tb.blockIdx })}\n\n`);
  }
  res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens } })}\n\n`);
  res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
  res.end();
  return { inputTokens, outputTokens, replyText };
}

/**
 * Execute a direct inference request against `https://api.meta.ai/v1` using a minted
 * Muse Code OAuth API key, writing the HTTP response (sync JSON or native SSE stream)
 * directly to `res` when `res` is provided, or returning structured JSON for Test Chat.
 *
 * @param {{
 *   apiFormat: 'chat' | 'responses' | 'anthropic',
 *   requestedModel: string,
 *   parsedBody: any,
 *   stream: boolean,
 *   apiKey: string,
 *   accountName: string,
 *   res?: any,
 *   fetchImpl?: typeof fetch,
 *   apiBase?: string,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} opts
 */
export async function executeMuseCodeApiCall({
  apiFormat,
  requestedModel,
  parsedBody,
  stream,
  apiKey,
  accountName,
  res = null,
  fetchImpl = fetch,
  apiBase = MUSE_CODE_API_BASE,
  timeoutMs = 120_000,
  now = () => Date.now(),
}) {
  const upstreamModel = resolveMuseCodeUpstreamModel(requestedModel);
  const base = apiBase.replace(/\/+$/, '');
  const endpoint = apiFormat === 'responses' ? `${base}/responses` : `${base}/chat/completions`;
  let outboundBody;
  if (apiFormat === 'anthropic') {
    outboundBody = translateAnthropicToOpenAiChat(parsedBody, upstreamModel);
    outboundBody.stream = Boolean(stream);
    if (stream) outboundBody.stream_options = { include_usage: true };
  } else {
    outboundBody = { ...parsedBody, model: upstreamModel, stream: Boolean(stream) };
    if (apiFormat === 'responses') {
      outboundBody.store = false;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let upstreamRes;
  try {
    upstreamRes = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        'Content-Type': 'application/json',
        Accept: stream ? 'text/event-stream' : 'application/json',
        'User-Agent': MUSE_CODE_USER_AGENT,
      },
      body: JSON.stringify(outboundBody),
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      status: 502,
      authError: false,
      rateLimited: false,
      resetAt: null,
      error: `muse_code_api_network_error: ${err?.message || 'unreachable'}`,
    };
  }

  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    clearTimeout(timer);
    return {
      ok: false,
      status: upstreamRes.status,
      authError: false,
      rateLimited: false,
      resetAt: null,
      error: 'muse_code_api_redirected',
    };
  }

  if (!upstreamRes.ok) {
    try {
      const errText = await readBoundedText(upstreamRes, 32 * 1024).catch(() => '');
      const errJson = safeJsonParse(errText);
      const msg = errJson?.error?.message || errJson?.detail || errJson?.message || `Meta API HTTP ${upstreamRes.status}`;
      const resetAt = parseRetryAfterToIso(upstreamRes.headers?.get?.('retry-after'), now());
      return {
        ok: false,
        status: upstreamRes.status,
        authError: upstreamRes.status === 401 || upstreamRes.status === 403,
        rateLimited: upstreamRes.status === 429,
        resetAt,
        error: String(msg).slice(0, 240),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    if (stream && res) {
      if (apiFormat === 'anthropic') {
        try {
          const streamed = await pipeOpenAiSseAsAnthropic(upstreamRes, res, { requestedModel, accountName });
          return {
            ok: true,
            status: 200,
            streamed: true,
            upstreamModel,
            replyText: streamed.replyText,
            inputTokens: streamed.inputTokens,
            outputTokens: streamed.outputTokens,
          };
        } catch (err) {
          if (!res.writableEnded) res.end();
          return {
            ok: false,
            status: 502,
            streamed: true,
            authError: false,
            rateLimited: false,
            resetAt: null,
            error: `muse_code_stream_error: ${err?.message || 'interrupted'}`,
          };
        }
      }
      // Native OpenAI `/v1/chat/completions` or `/v1/responses` SSE passthrough
      res.writeHead(200, {
        'Content-Type': upstreamRes.headers?.get?.('content-type') || 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Muse-Account': accountName,
        'X-Muse-Transport': 'muse-code-oauth',
      });
      let inputTokens = 0;
      let outputTokens = 0;
      let replyText = '';
      let sseBuf = '';
      const reader = upstreamRes.body?.getReader();
      try {
        if (reader) {
          const decoder = new TextDecoder();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              const buf = Buffer.from(value);
              res.write(buf);
              // Best-effort lightweight token/text sniffing for usage tracking
              sseBuf += decoder.decode(buf, { stream: true });
              const lines = sseBuf.split(/\r?\n/);
              sseBuf = lines.pop() || '';
              for (const line of lines) {
                if (!line.startsWith('data:')) continue;
                const raw = line.slice(5).trim();
                if (!raw || raw === '[DONE]') continue;
                const ev = safeJsonParse(raw);
                if (!ev) continue;
                const u = ev.usage || ev.response?.usage;
                if (u) {
                  inputTokens = Number(u.prompt_tokens ?? u.input_tokens) || inputTokens;
                  outputTokens = Number(u.completion_tokens ?? u.output_tokens) || outputTokens;
                }
                const deltaTxt = ev.choices?.[0]?.delta?.content ?? ev.delta;
                if (typeof deltaTxt === 'string' && replyText.length < 1000) {
                  replyText += deltaTxt;
                }
              }
            }
          } finally {
            reader.releaseLock();
          }
        }
        if (!res.writableEnded) res.end();
        return {
          ok: true,
          status: 200,
          streamed: true,
          upstreamModel,
          replyText: replyText.slice(0, 1000),
          inputTokens,
          outputTokens,
        };
      } catch (err) {
        if (!res.writableEnded) res.end();
        return {
          ok: false,
          status: 502,
          streamed: true,
          authError: false,
          rateLimited: false,
          resetAt: null,
          error: `muse_code_stream_error: ${err?.message || 'interrupted'}`,
        };
      }
    }

    // Non-streaming JSON response
    const rawText = await readBoundedText(upstreamRes, MAX_JSON_RESPONSE_BYTES);
    const json = safeJsonParse(rawText);
    if (!json || typeof json !== 'object') {
      return { ok: false, status: 502, authError: false, rateLimited: false, resetAt: null, error: 'muse_code_invalid_json_response' };
    }

    let replyText = '';
    let inputTokens = 0;
    let outputTokens = 0;
    if (apiFormat === 'responses') {
      replyText = typeof json.output_text === 'string'
        ? json.output_text
        : (Array.isArray(json.output)
          ? json.output.flatMap((o) => (Array.isArray(o?.content) ? o.content : [])).map((c) => c?.text || '').filter(Boolean).join('\n')
          : '');
      inputTokens = Number(json.usage?.input_tokens) || 0;
      outputTokens = Number(json.usage?.output_tokens) || 0;
    } else {
      replyText = typeof json.choices?.[0]?.message?.content === 'string' ? json.choices[0].message.content : '';
      inputTokens = Number(json.usage?.prompt_tokens) || 0;
      outputTokens = Number(json.usage?.completion_tokens) || 0;
    }

    if (res) {
      const responsePayload = apiFormat === 'anthropic'
        ? translateOpenAiChatToAnthropic(json, requestedModel)
        : json;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Muse-Account': accountName,
        'X-Muse-Transport': 'muse-code-oauth',
      });
      res.end(JSON.stringify(responsePayload));
    }

    return {
      ok: true,
      status: 200,
      streamed: false,
      upstreamModel,
      replyText: replyText.slice(0, 1000),
      fullReplyText: replyText,
      inputTokens,
      outputTokens,
      rawJson: json,
    };
  } finally {
    clearTimeout(timer);
  }
}
