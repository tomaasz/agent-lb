// Quota/balance readings for THIRD-PARTY backend accounts.
//
// This is the only file that knows a specific provider exists. Everything else
// — the prober that schedules the call, the quota field that stores it, the
// renderer that draws it — handles a normalized reading and never names a
// vendor. Adding a provider is one entry in PROVIDERS; nothing else changes.
//
// Why it cannot be generic all the way down: Anthropic publishes utilization on
// every response through `anthropic-ratelimit-*` headers, and the OAuth usage
// endpoint on top. No other provider we route to does. DeepSeek answers with a
// dollar balance at its own path and its own JSON shape; a provider that
// reports nothing simply has no entry and reads as unknown, exactly as now.

import { proxyFetch } from './upstream-fetch.js';
import { safeLine } from './safe-text.js';
import { validateByokUpstreamUrl } from './provider.js';
import { createConnectLookup } from './vault-1password.js';

// A balance reply is a few hundred bytes. The host it comes from is whatever
// `account.upstream` names, so bound the read the way server.js bounds a
// diagnostic error body: a hostile or broken backend must not be able to make
// the proxy buffer an arbitrary response on every probe cycle.
const RESPONSE_LIMIT = 64 * 1024;

/**
 * Whether a normalized third-party backend quota/balance reading indicates that
 * the account cannot currently spend (zero/negative balance, invalid key, or
 * explicit exhausted/unavailable state).
 */
export function isBackendQuotaExhausted(backend) {
  if (!backend || typeof backend !== 'object') return false;
  if (backend.exhausted === true) return true;
  if (typeof backend.balance === 'number' && Number.isFinite(backend.balance) && backend.balance <= 0) {
    return true;
  }
  if (typeof backend.text === 'string' && /\((?:exhausted|invalid|unavailable)\)/i.test(backend.text)) {
    return true;
  }
  return false;
}

/**
 * A normalized reading. `text` is what the operator reads; `utilization` is set
 * only when a provider actually reports a 0-1 fraction, so a renderer can draw
 * a bar for it and fall back to text for everything else.
 *
 * @typedef {{ label: string, text: string, utilization: number|null, at: number }} BackendQuota
 */

function formatTokenCount(n) {
  const rounded = Number.isInteger(n) ? n : Math.round(n * 100) / 100;
  const [whole, frac] = String(rounded).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac ? `${grouped}.${frac}` : grouped;
}

const PROVIDERS = [
  {
    // DeepSeek: the Anthropic-compatible endpoint lives under /anthropic on the
    // same origin as the account API, so the balance path is resolved against
    // the configured upstream rather than hardcoded — a regional or proxied
    // host keeps working.
    host: 'api.deepseek.com',
    path: '/user/balance',
    parse(body) {
      const info = Array.isArray(body?.balance_infos) ? body.balance_infos[0] : null;
      if (!info) return null;
      const amount = Number(info.total_balance);
      if (!Number.isFinite(amount)) return null;
      // `currency` is the one string in the reply that reaches the operator's
      // terminal (via status-renderer) verbatim when it is not USD/CNY, so it
      // is stripped and bounded like every other externally sourced string.
      const currency = safeLine(String(info.currency || ''), 8).toUpperCase();
      const symbol = currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : '';
      const text = symbol ? `${symbol}${amount.toFixed(2)}` : `${amount.toFixed(2)} ${currency}`;
      // `is_available: false` means the account cannot spend, whatever the
      // number says — worth showing, since the balance alone would look fine.
      return {
        label: 'Balance',
        text: body?.is_available === false ? `${text} (unavailable)` : text,
        utilization: null,
        balance: amount,
        currency: currency || 'USD',
      };
    },
  },
  {
    // MiraiAPI: the public /api/usage/check endpoint takes the API key in a
    // JSON body (no bearer header) and returns token quota, remaining tokens,
    // and the key expiry. Probe from the configured origin so a regional or
    // proxied host keeps working.
    host: 'api.miraiapi.com',
    path: '/api/usage/check',
    method: 'POST',
    authorization: false,
    headers: { 'Content-Type': 'application/json' },
    body(apiKey) {
      return JSON.stringify({ api_key: apiKey });
    },
    parse(body) {
      if (!body || body.success === false) return null;
      const data = body.data && typeof body.data === 'object' ? body.data : null;
      if (!data) return null;
      const total = Number(data.quota_total);
      const remaining = Number(data.quota_remaining);
      if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(remaining)) return null;
      const used = Math.max(0, total - remaining);
      let utilization = Math.max(0, Math.min(1, used / total));
      let text = `${formatTokenCount(remaining)} / ${formatTokenCount(total)} tokens`;
      const exp = Number(data.expires_at);
      if (Number.isFinite(exp) && exp > 0) {
        const ms = exp > 1e12 ? exp : exp * 1000;
        const date = new Date(ms);
        if (!Number.isNaN(date.getTime())) {
          text += ` · exp ${date.toISOString().slice(0, 10)}`;
        }
      }
      if (remaining <= 0) {
        text += ' (exhausted)';
        utilization = 1;
      }
      return {
        label: 'Balance',
        text,
        utilization,
        balance: remaining,
        currency: 'TOKENS',
      };
    },
  },
  {
    // MWAPI (Sub2API): API-key authenticated GET /v1/usage returns wallet balance
    // and/or subscription/key quota limits in USD without browser login or CAPTCHA.
    host: 'api.mwapi.dev',
    path: '/v1/usage',
    parse(body) {
      if (!body || typeof body !== 'object') return null;
      const toNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
      const unit = safeLine(String(body.unit || 'USD'), 8).toUpperCase() || 'USD';
      const fmt = (n) => (unit === 'USD' ? `$${n.toFixed(2)}` : `${n.toFixed(2)} ${unit}`);

      const remaining = toNum(body.remaining) ?? toNum(body.balance);
      const sub = body.subscription && typeof body.subscription === 'object' ? body.subscription : null;

      let used = null;
      let limit = null;
      let utilization = null;

      if (sub) {
        const windows = [
          [toNum(sub.daily_usage_usd), toNum(sub.daily_limit_usd)],
          [toNum(sub.weekly_usage_usd), toNum(sub.weekly_limit_usd)],
          [toNum(sub.monthly_usage_usd), toNum(sub.monthly_limit_usd)],
        ].filter(([u, l]) => u != null && l != null && l > 0);
        if (windows.length > 0) {
          windows.sort((a, b) => (b[0] / b[1]) - (a[0] / a[1]));
          [used, limit] = windows[0];
          utilization = Math.max(0, Math.min(1, used / limit));
        }
      }

      if (limit == null) {
        const rawLimit = toNum(body.limit) ?? toNum(body.quota);
        if (rawLimit != null && rawLimit > 0) {
          limit = rawLimit;
          used = toNum(body.used) ?? (remaining != null ? Math.max(0, limit - remaining) : null);
          if (used != null) utilization = Math.max(0, Math.min(1, used / limit));
        }
      }

      if (remaining == null && limit == null) return null;

      const rawExp = body.expires_at || body.expiresAt || sub?.expires_at || sub?.expiresAt || null;
      let expSuffix = '';
      if (typeof rawExp === 'string' && rawExp.trim()) {
        const parsedExp = Date.parse(rawExp);
        if (Number.isFinite(parsedExp) && parsedExp > 0) {
          expSuffix = ` · exp ${new Date(parsedExp).toISOString().slice(0, 10)}`;
        }
      }

      const invalid = body.isValid === false;
      let text;
      if (limit != null && used != null) {
        const rem = remaining != null ? remaining : Math.max(0, limit - used);
        text = `${fmt(rem)} (${fmt(used)} / ${fmt(limit)})${expSuffix}`;
      } else {
        text = `${fmt(remaining)}${expSuffix}`;
      }

      if (invalid) {
        text += ' (invalid)';
        utilization = 1;
      } else if (remaining != null && remaining <= 0) {
        text += ' (exhausted)';
        utilization = 1;
      }

      return {
        label: limit != null ? 'Quota' : 'Balance',
        text,
        utilization,
        ...(remaining != null ? { balance: remaining, currency: unit } : {}),
      };
    },
  },
  {
    // OpenRouter: GET /api/v1/credits returns { data: { total_credits, total_usage } } in USD.
    host: 'openrouter.ai',
    path: '/api/v1/credits',
    parse(body) {
      const data = body?.data && typeof body.data === 'object' ? body.data : body;
      const total = typeof data?.total_credits === 'number' && Number.isFinite(data.total_credits) ? data.total_credits : null;
      const used = typeof data?.total_usage === 'number' && Number.isFinite(data.total_usage) ? data.total_usage : null;
      const explicitRem = typeof data?.limit_remaining === 'number' && Number.isFinite(data.limit_remaining) ? data.limit_remaining : null;
      const remaining = explicitRem ?? (total != null && used != null ? total - used : null);
      if (remaining == null) return null;
      const util = total != null && total > 0 && used != null ? Math.max(0, Math.min(1, used / total)) : (remaining <= 0 ? 1 : null);
      const suffix = remaining <= 0 ? ' (exhausted)' : '';
      return {
        label: 'Balance',
        text: `$${remaining.toFixed(2)}${suffix}`,
        utilization: util,
        balance: remaining,
        currency: 'USD',
      };
    },
  },
  {
    // Groq: lightweight live model-catalog probe at /openai/v1/models.
    host: 'api.groq.com',
    path: '/openai/v1/models',
    parse(body) {
      const list = Array.isArray(body?.data) ? body.data : null;
      if (!list) return null;
      return {
        label: 'Models',
        text: `${list.length} models`,
        utilization: null,
        modelCount: list.length,
      };
    },
  },
  {
    // Cerebras: lightweight live model-catalog probe at /v1/models.
    host: 'api.cerebras.ai',
    path: '/v1/models',
    parse(body) {
      const list = Array.isArray(body?.data) ? body.data : null;
      if (!list) return null;
      return {
        label: 'Models',
        text: `${list.length} models`,
        utilization: null,
        modelCount: list.length,
      };
    },
  },
];

const LOCAL_PRESET_PROBES = Object.freeze({
  ollama: Object.freeze({
    path: '/api/tags',
    parse(body) {
      const list = Array.isArray(body?.models) ? body.models : null;
      if (!list) return null;
      return {
        label: 'Local models',
        text: `${list.length} models`,
        utilization: null,
        modelCount: list.length,
      };
    },
  }),
  vllm: Object.freeze({
    path: '/v1/models',
    parse(body) {
      const list = Array.isArray(body?.data) ? body.data : null;
      if (!list) return null;
      return {
        label: 'Local models',
        text: `${list.length} models`,
        utilization: null,
        modelCount: list.length,
      };
    },
  }),
  lmstudio: Object.freeze({
    path: '/v1/models',
    parse(body) {
      const list = Array.isArray(body?.data) ? body.data : null;
      if (!list) return null;
      return {
        label: 'Local models',
        text: `${list.length} models`,
        utilization: null,
        modelCount: list.length,
      };
    },
  }),
});

/** The provider entry for an upstream URL (or local preset), or null when unknown. */
export function providerFor(upstream, preset = null) {
  if (typeof preset === 'string' && Object.hasOwn(LOCAL_PRESET_PROBES, preset.toLowerCase())) {
    return LOCAL_PRESET_PROBES[preset.toLowerCase()];
  }
  if (!upstream || typeof upstream !== 'string') return null;
  let host;
  try { host = new URL(upstream).host.toLowerCase(); } catch { return null; }
  return PROVIDERS.find(p => host === p.host || host.endsWith(`.${p.host}`)) || null;
}

/** True when this account has a backend reading we know how to fetch. */
export function hasBackendQuota(account) {
  return !!account?.upstream && !!providerFor(account.upstream, account.preset);
}

/**
 * Read one backend's quota/models probe. Returns a normalized reading, or `{ error }` —
 * guarded by SSRF URL validation, redirect refusal, timeout, and 64 KiB cap.
 *
 * @returns {Promise<BackendQuota | { error: string } | null>}
 */
export async function fetchBackendQuota(account, { fetchImpl = proxyFetch, timeoutMs = 10_000 } = {}) {
  const provider = providerFor(account?.upstream, account?.preset);
  if (!provider) return null;
  const isLocalPreset = typeof account?.preset === 'string' && Object.hasOwn(LOCAL_PRESET_PROBES, account.preset.toLowerCase());
  if (!isLocalPreset && !account?.credential) return null;

  let safeBase;
  try {
    safeBase = validateByokUpstreamUrl(account.upstream, { allowPrivateUpstream: Boolean(account.allowPrivateUpstream) });
  } catch (err) {
    return { error: err?.message || 'forbidden upstream URL' };
  }

  const url = new URL(provider.path, safeBase).toString();
  const parsedUrl = new URL(url);
  const signal = AbortSignal.timeout(timeoutMs);
  const pinnedLookup = createConnectLookup({
    allowPrivateConnect: Boolean(account.allowPrivateUpstream),
    protocol: parsedUrl.protocol,
  });
  try {
    const method = (provider.method || 'GET').toUpperCase();
    const headers = { Accept: 'application/json', ...(provider.headers || {}) };
    if (provider.authorization !== false
        && account.credential && account.credential !== 'local-no-key') {
      headers.Authorization = `Bearer ${account.credential}`;
    }
    let requestBody;
    if (typeof provider.body === 'function') {
      requestBody = provider.body(account.credential);
      if (requestBody != null && typeof requestBody === 'string') {
        headers['Content-Length'] = String(Buffer.byteLength(requestBody));
      }
    }
    const res = await fetchImpl(url, {
      method,
      headers,
      ...(requestBody != null ? { body: requestBody } : {}),
      redirect: 'manual',
      signal,
      ...(fetchImpl === proxyFetch ? { lookup: pinnedLookup } : {}),
    });
    if (res.status >= 300 && res.status < 400) return { error: `unexpected redirect HTTP ${res.status}` };
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const body = await readJsonBounded(res, RESPONSE_LIMIT);
    if (body === undefined) return { error: 'response too large' };
    const reading = provider.parse(body);
    return reading ? { ...reading, at: Date.now() } : { error: 'unrecognized response' };
  } catch (err) {
    return { error: err?.message || String(err) };
  }
}

/**
 * Parse a JSON response body of at most `limit` bytes; `undefined` when it is
 * larger (declared or actual). A response without a readable stream (a test
 * double) falls back to `json()`.
 */
async function readJsonBounded(res, limit) {
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) return undefined;
  if (typeof res.body?.getReader !== 'function') return res.json();
  const reader = res.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
  return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
}
