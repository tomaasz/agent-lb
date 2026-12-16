// @ts-check
// Shared password-manager VaultProvider contract, fail-closed config validation,
// secret redaction, and credential classification (Anthropic / Codex / AGY).
//
// Security guarantees:
// - Read-only access scoped to operator-designated technical vaults/folders.
// - Never returns raw passwords, API keys, or OAuth tokens in redacted configs
//   or discovery summaries.
// - Plain username+password entries are NEVER used for headless password login
//   or anti-bot/CAPTCHA bypass; they are classified as `login_only` for guided
//   official OAuth onboarding.

import { createHash } from 'node:crypto';
import net from 'node:net';
import { maskSecret } from './access-control.js';
import { forbiddenWebhookIpReason } from './egress-guard.js';

export const VAULT_PROVIDERS = Object.freeze([
  Object.freeze({
    id: '1password',
    label: '1Password',
    modes: Object.freeze(['cli', 'connect']),
    status: 'supported',
  }),
  Object.freeze({
    id: 'bitwarden',
    label: 'Bitwarden / Vaultwarden',
    modes: Object.freeze(['cli']),
    status: 'planned',
  }),
]);

export const SUPPORTED_VAULT_PROVIDER_IDS = new Set(['1password']);
export const DEFAULT_VAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_VAULT_MAX_ITEMS = 100;
export const MAX_VAULT_ITEMS_CAP = 250;

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Compute a stable non-reversible short fingerprint for duplicate matching
 * without exposing or logging secret material.
 *
 * @param {string | null | undefined} value
 * @returns {string | null}
 */
export function secretFingerprint(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return createHash('sha256').update(value.trim()).digest('hex').slice(0, 16);
}

/**
 * Reject prototype-polluting object keys recursively.
 *
 * @param {any} value
 * @param {number} [depth]
 * @returns {boolean}
 */
export function hasForbiddenVaultKey(value, depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenVaultKey(item, depth + 1));
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) return true;
    if (hasForbiddenVaultKey(value[key], depth + 1)) return true;
  }
  return false;
}

/**
 * Check whether a hostname is a local loopback literal.
 *
 * @param {string} hostname
 * @returns {boolean}
 */
const AWS_IPV6_IMDS_RE = /^fd00:0?ec2(?::0{1,4}){0,5}::0?254$|^fd00:0?ec2:0{1,4}:0{1,4}:0{1,4}:0{1,4}:0{1,4}:0?254$/i;

/**
 * Classify a literal IPv4/IPv6 address for 1Password Connect SSRF protection:
 * - 'forbidden': cloud metadata, link-local, unspecified (0.0.0.0/8, ::),
 *   multicast, reserved, site-local, NAT64-local, or invalid IP (ALWAYS blocked).
 * - 'private': loopback, RFC1918, CGNAT/Tailnet, or IPv6 ULA (allowed only when
 *   `allowPrivateConnect: true`).
 * - 'public': global unicast public IP (HTTPS only, NEVER plaintext HTTP).
 *
 * @param {string} ip
 * @returns {'forbidden' | 'private' | 'public'}
 */
export function classifyConnectIp(ip) {
  if (typeof ip !== 'string') return 'forbidden';
  const clean = ip.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  if (!clean || net.isIP(clean) === 0) return 'forbidden';
  if (AWS_IPV6_IMDS_RE.test(clean)) return 'forbidden';
  if (clean === '100.100.100.200' || clean === '::ffff:100.100.100.200' || clean === '::ffff:6464:64c8') return 'forbidden';
  const reason = forbiddenWebhookIpReason(clean);
  if (reason === null) return 'public';
  if (
    reason === 'loopback' ||
    reason === 'private-rfc1918' ||
    reason === 'cgnat-tailnet' ||
    reason === 'unique-local'
  ) {
    return 'private';
  }
  return 'forbidden';
}

/**
 * Normalize a hostname for Connect URL / SSRF evaluation (strip brackets,
 * lowercase, strip any trailing DNS root dots).
 *
 * @param {string} hostname
 * @returns {string}
 */
function normalizeConnectHost(hostname) {
  return String(hostname || '').trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
}

/**
 * Check whether a hostname is forbidden for 1Password Connect HTTP requests.
 * Always blocks cloud metadata / link-local / unspecified / IPv6-mapped metadata.
 * When `allowPrivateConnect` is false, also blocks loopback, private IPs, and
 * internal hostnames (`localhost`, `*.local`, `*.internal`).
 *
 * @param {string} hostname
 * @param {{ allowPrivateConnect?: boolean }} [opts]
 * @returns {boolean}
 */
export function isForbiddenConnectHost(hostname, { allowPrivateConnect = false } = {}) {
  const h = normalizeConnectHost(hostname);
  if (!h) return true;
  if (
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h === 'metadata' ||
    h === 'instance-data' ||
    h.endsWith('.metadata.google.internal')
  ) {
    return true;
  }
  if (net.isIP(h) !== 0) {
    const cls = classifyConnectIp(h);
    if (cls === 'forbidden') return true;
    if (cls === 'private' && !allowPrivateConnect) return true;
    return false;
  }
  if (!allowPrivateConnect) {
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
      return true;
    }
  }
  return false;
}

/**
 * Strip any embedded credentials, query string, or fragment from a URL before
 * displaying it in UI config responses.
 *
 * @param {string | null | undefined} rawUrl
 * @returns {string | null}
 */
function sanitizeConnectUrlForDisplay(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/**
 * Validate a 1Password Connect server URL fail-closed.
 *
 * @param {string} rawUrl
 * @param {{ allowPrivateConnect?: boolean }} [opts]
 * @returns {string}
 */
export function validateConnectUrl(rawUrl, { allowPrivateConnect = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('vault.connectUrl must be a non-empty URL');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error('vault.connectUrl contains invalid characters');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('vault.connectUrl must be a valid http(s) URL');
  }
  if (parsed.username || parsed.password) {
    throw new Error('vault.connectUrl must not embed credentials');
  }
  const host = normalizeConnectHost(parsed.hostname);
  if (isForbiddenConnectHost(host, { allowPrivateConnect })) {
    throw new Error('vault.connectUrl host is forbidden');
  }
  const isHttps = parsed.protocol === 'https:';
  const isHttp = parsed.protocol === 'http:';
  if (!isHttps && !isHttp) {
    throw new Error('vault.connectUrl must use https:// (or private http://)');
  }
  if (isHttp) {
    if (!allowPrivateConnect) {
      throw new Error('vault.connectUrl requires https:// unless allowPrivateConnect is true for a private/loopback Connect host');
    }
    if (net.isIP(host) !== 0 && classifyConnectIp(host) === 'public') {
      throw new Error('vault.connectUrl refuses plaintext http:// for public IP addresses');
    }
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/**
 * Validate and normalize `config.vault` fail-closed.
 *
 * @param {any} raw
 */
export function validateVaultConfig(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('vault configuration must be an object');
  }
  if (hasForbiddenVaultKey(raw)) {
    throw new Error('vault configuration contains forbidden keys');
  }

  const enabled = raw.enabled === undefined ? false : Boolean(raw.enabled);
  const provider = raw.provider === undefined || raw.provider === ''
    ? '1password'
    : String(raw.provider).trim().toLowerCase();
  if (!SUPPORTED_VAULT_PROVIDER_IDS.has(provider)) {
    throw new Error(`vault.provider must be one of: ${[...SUPPORTED_VAULT_PROVIDER_IDS].join(', ')}`);
  }

  const mode = raw.mode === undefined || raw.mode === ''
    ? 'cli'
    : String(raw.mode).trim().toLowerCase();
  if (mode !== 'cli' && mode !== 'connect') {
    throw new Error('vault.mode must be "cli" or "connect"');
  }

  /** @type {string[]} */
  const vaults = [];
  if (raw.vaults !== undefined) {
    const src = Array.isArray(raw.vaults)
      ? raw.vaults
      : (typeof raw.vaults === 'string' ? raw.vaults.split(',') : null);
    if (!src) throw new Error('vault.vaults must be an array of vault names or IDs');
    if (src.length > 20) throw new Error('vault.vaults supports at most 20 vaults');
    const seen = new Set();
    for (const entry of src) {
      if (typeof entry !== 'string') throw new Error('vault.vaults entries must be strings');
      const name = entry.trim();
      if (!name) continue;
      if (name.length > 128 || CONTROL_CHAR_RE.test(name)) {
        throw new Error('vault.vaults entry contains invalid characters');
      }
      if (!seen.has(name)) {
        seen.add(name);
        vaults.push(name);
      }
    }
  }

  let tag = null;
  if (raw.tag !== undefined && raw.tag !== null && String(raw.tag).trim() !== '') {
    if (typeof raw.tag !== 'string') throw new Error('vault.tag must be a string');
    const cleanTag = raw.tag.trim();
    if (cleanTag.length > 64 || CONTROL_CHAR_RE.test(cleanTag)) {
      throw new Error('vault.tag contains invalid characters');
    }
    tag = cleanTag;
  }

  let opBinary = 'op';
  if (raw.opBinary !== undefined && raw.opBinary !== null && String(raw.opBinary).trim() !== '') {
    if (typeof raw.opBinary !== 'string') throw new Error('vault.opBinary must be a string');
    const cleanBin = raw.opBinary.trim();
    if (cleanBin.length > 256 || CONTROL_CHAR_RE.test(cleanBin) || /[\s;&|`$<>]/.test(cleanBin)) {
      throw new Error('vault.opBinary contains invalid characters');
    }
    opBinary = cleanBin;
  }

  const allowPrivateConnect = Boolean(raw.allowPrivateConnect);

  let connectUrl = null;
  if (raw.connectUrl !== undefined && raw.connectUrl !== null && String(raw.connectUrl).trim() !== '') {
    connectUrl = validateConnectUrl(raw.connectUrl, { allowPrivateConnect });
  }

  let serviceAccountToken = null;
  if (raw.serviceAccountToken !== undefined && raw.serviceAccountToken !== null && String(raw.serviceAccountToken).trim() !== '') {
    if (typeof raw.serviceAccountToken !== 'string') {
      throw new Error('vault.serviceAccountToken must be a string');
    }
    const cleanTok = raw.serviceAccountToken.trim();
    if (cleanTok.length > 4096 || CONTROL_CHAR_RE.test(cleanTok)) {
      throw new Error('vault.serviceAccountToken contains invalid characters');
    }
    serviceAccountToken = cleanTok;
  }

  let connectToken = null;
  if (raw.connectToken !== undefined && raw.connectToken !== null && String(raw.connectToken).trim() !== '') {
    if (typeof raw.connectToken !== 'string') {
      throw new Error('vault.connectToken must be a string');
    }
    const cleanTok = raw.connectToken.trim();
    if (cleanTok.length > 4096 || CONTROL_CHAR_RE.test(cleanTok)) {
      throw new Error('vault.connectToken contains invalid characters');
    }
    connectToken = cleanTok;
  }

  let timeoutMs = DEFAULT_VAULT_TIMEOUT_MS;
  if (raw.timeoutMs !== undefined && raw.timeoutMs !== null && raw.timeoutMs !== '') {
    const n = Number(raw.timeoutMs);
    if (!Number.isFinite(n) || n < 2000 || n > 60_000) {
      throw new Error('vault.timeoutMs must be between 2000 and 60000');
    }
    timeoutMs = Math.round(n);
  }

  let maxItems = DEFAULT_VAULT_MAX_ITEMS;
  if (raw.maxItems !== undefined && raw.maxItems !== null && raw.maxItems !== '') {
    const n = Number(raw.maxItems);
    if (!Number.isInteger(n) || n < 1 || n > MAX_VAULT_ITEMS_CAP) {
      throw new Error(`vault.maxItems must be an integer between 1 and ${MAX_VAULT_ITEMS_CAP}`);
    }
    maxItems = n;
  }

  return {
    enabled,
    provider,
    mode,
    vaults,
    tag,
    opBinary,
    allowPrivateConnect,
    connectUrl,
    serviceAccountToken,
    connectToken,
    timeoutMs,
    maxItems,
  };
}

/**
 * Merge incoming UI vault config with existing persisted secrets so empty
 * password inputs preserve stored tokens unless explicitly cleared.
 *
 * @param {any} incoming
 * @param {any} existing
 */
export function mergeVaultConfigSecrets(incoming, existing) {
  const prev = existing && typeof existing === 'object' ? existing : {};
  const next = incoming && typeof incoming === 'object' ? { ...incoming } : {};

  const clearSa = Boolean(next.clearServiceAccountToken);
  const clearConnect = Boolean(next.clearConnectToken);
  delete next.clearServiceAccountToken;
  delete next.clearConnectToken;

  if (clearSa) {
    next.serviceAccountToken = null;
  } else if (next.serviceAccountToken === undefined || next.serviceAccountToken === '') {
    if (prev.serviceAccountToken) next.serviceAccountToken = prev.serviceAccountToken;
  }

  if (clearConnect) {
    next.connectToken = null;
  } else if (next.connectToken === undefined || next.connectToken === '') {
    if (prev.connectToken) next.connectToken = prev.connectToken;
  }

  return validateVaultConfig(next);
}

/**
 * Return a safe non-secret summary of `config.vault` for UI and backups.
 *
 * @param {any} raw
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 */
export function redactVaultConfig(raw, { env = process.env } = {}) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const envSa = Boolean(env?.OP_SERVICE_ACCOUNT_TOKEN && String(env.OP_SERVICE_ACCOUNT_TOKEN).trim());
  const envConnectHost = Boolean(env?.OP_CONNECT_HOST && String(env.OP_CONNECT_HOST).trim());
  const envConnectTok = Boolean(env?.OP_CONNECT_TOKEN && String(env.OP_CONNECT_TOKEN).trim());
  return {
    enabled: Boolean(cfg.enabled),
    provider: cfg.provider || '1password',
    mode: cfg.mode || 'cli',
    vaults: Array.isArray(cfg.vaults) ? [...cfg.vaults] : [],
    tag: cfg.tag || null,
    opBinary: cfg.opBinary || 'op',
    allowPrivateConnect: Boolean(cfg.allowPrivateConnect),
    connectUrl: sanitizeConnectUrlForDisplay(cfg.connectUrl || (envConnectHost ? String(env.OP_CONNECT_HOST).trim() : null)),
    connectUrlSource: cfg.connectUrl ? 'config' : (envConnectHost ? 'env' : null),
    hasServiceAccountToken: Boolean(cfg.serviceAccountToken || envSa),
    serviceAccountTokenSource: cfg.serviceAccountToken ? 'config' : (envSa ? 'env' : null),
    hasConnectToken: Boolean(cfg.connectToken || envConnectTok),
    connectTokenSource: cfg.connectToken ? 'config' : (envConnectTok ? 'env' : null),
    timeoutMs: Number.isFinite(Number(cfg.timeoutMs)) ? Number(cfg.timeoutMs) : DEFAULT_VAULT_TIMEOUT_MS,
    maxItems: Number.isInteger(Number(cfg.maxItems)) ? Number(cfg.maxItems) : DEFAULT_VAULT_MAX_ITEMS,
    providers: VAULT_PROVIDERS,
  };
}

/**
 * Detect upstream provider (`anthropic` | `codex` | `agy` | `unknown`) from
 * token prefix, URLs, tags, title, and (as fallback) vault name.
 *
 * @param {{ title?: string, urls?: string[], tags?: string[], vaultName?: string | null, apiKey?: string | null, accessToken?: string | null, refreshToken?: string | null, explicitProvider?: string | null }} info
 * @returns {'anthropic' | 'codex' | 'agy' | 'muse' | 'unknown'}
 */
export function detectProviderFromVaultItem(info) {
  const explicit = typeof info.explicitProvider === 'string'
    ? info.explicitProvider.trim().toLowerCase()
    : '';
  if (explicit === 'anthropic' || explicit === 'claude') return 'anthropic';
  if (explicit === 'codex' || explicit === 'openai' || explicit === 'chatgpt') return 'codex';
  if (explicit === 'agy' || explicit === 'google' || explicit === 'gemini' || explicit === 'antigravity') return 'agy';
  if (explicit === 'muse' || explicit === 'muse.ai' || explicit === 'meta-muse') return 'muse';

  const secrets = [info.apiKey, info.accessToken, info.refreshToken].filter((s) => typeof s === 'string');
  for (const s of secrets) {
    if (/^sk-ant-(?:api|oat|ort)/i.test(s)) return 'anthropic';
    if (/^sk-(?:proj|svcacct|live|test)-/i.test(s) || /^sk-[A-Za-z0-9]{32,}$/.test(s)) return 'codex';
    if (/^1\/\/[A-Za-z0-9._-]{12,}$/.test(s) || /^ya29\.[A-Za-z0-9._-]{12,}$/.test(s)) return 'agy';
  }

  const haystacks = [
    ...(Array.isArray(info.urls) ? info.urls : []),
    ...(Array.isArray(info.tags) ? info.tags : []),
    info.title || '',
  ].map((s) => String(s || '').toLowerCase());

  const joined = haystacks.join(' ');
  if (/(?:muse\.ai|\bmuse-\d+\b)/.test(joined)) return 'muse';
  if (/(?:claude\.ai|anthropic\.com|\bclaude\b|\banthropic\b)/.test(joined)) return 'anthropic';
  if (/(?:chatgpt\.com|openai\.com|\bcodex\b|\bopenai\b|\bchatgpt\b)/.test(joined)) return 'codex';
  if (/(?:antigravity\.google|gemini\.google|accounts\.google|aistudio\.google|\bagy\b|\bgemini\b|\bgoogle\b)/.test(joined)) return 'agy';
  if (/\bmuse\b/.test(joined)) return 'muse';

  // Fallback: infer provider from the dedicated vault name (e.g. "Google-Pool", "Codex", "Claude", "Muse")
  const vName = String(info.vaultName || '').toLowerCase();
  if (vName) {
    if (/(?:\bmuse\b|muse\.ai)/.test(vName)) return 'muse';
    if (/(?:claude|anthropic)/.test(vName)) return 'anthropic';
    if (/(?:codex|openai|chatgpt)/.test(vName)) return 'codex';
    if (/(?:antigravity|gemini|google|\bagy\b)/.test(vName)) return 'agy';
  }

  return 'unknown';
}

/**
 * Normalize a provider-agnostic vault item into a safe metadata summary plus
 * an ephemeral in-memory secret payload (never serialized to HTTP responses).
 *
 * @param {{
 *   id: string,
 *   vaultId?: string | null,
 *   vaultName?: string | null,
 *   title?: string,
 *   category?: string,
 *   tags?: string[],
 *   urls?: string[],
 *   fields?: Array<{ label?: string, id?: string, purpose?: string, type?: string, value?: any }>,
 *   updatedAt?: string | null,
 * }} rawItem
 */
export function classifyVaultItem(rawItem) {
  const fields = Array.isArray(rawItem?.fields) ? rawItem.fields : [];
  const urls = Array.isArray(rawItem?.urls) ? rawItem.urls.filter((u) => typeof u === 'string' && u.trim()) : [];
  const tags = Array.isArray(rawItem?.tags) ? rawItem.tags.filter((t) => typeof t === 'string' && t.trim()) : [];
  const title = typeof rawItem?.title === 'string' && rawItem.title.trim() ? rawItem.title.trim() : String(rawItem?.id || 'unnamed');

  /** @type {string | null} */
  let email = null;
  /** @type {string | null} */
  let apiKey = null;
  /** @type {string | null} */
  let accessToken = null;
  /** @type {string | null} */
  let refreshToken = null;
  /** @type {string | null} */
  let chatgptAccountId = null;
  /** @type {string | null} */
  let explicitProvider = null;
  /** @type {string | null} */
  let planHint = null;
  let hasPassword = false;

  for (const field of fields) {
    if (!field || field.value == null) continue;
    const val = String(field.value).trim();
    if (!val) continue;
    const label = String(field.label || field.id || '').trim().toLowerCase();
    const purpose = String(field.purpose || '').trim().toUpperCase();
    const type = String(field.type || '').trim().toUpperCase();

    if (purpose === 'USERNAME' || /^(?:email|e-mail|username|user|login|account[_ -]?email)$/.test(label)) {
      if (!email || val.includes('@')) email = val;
      continue;
    }
    if (/^(?:provider|service|vendor)$/.test(label)) {
      explicitProvider = val;
      continue;
    }
    if (/^(?:plan|tier|subscription|plan[_ -]?type)$/.test(label)) {
      planHint = val;
      continue;
    }
    if (/^(?:chatgpt[_ -]?account[_ -]?id|account[_ -]?id|org[_ -]?id)$/.test(label)) {
      chatgptAccountId = val;
      continue;
    }
    if (/^(?:refresh[_ -]?token|oauth[_ -]?refresh[_ -]?token)$/.test(label) || /^sk-ant-ort/i.test(val) || /^1\/\/[A-Za-z0-9._-]{12,}$/.test(val)) {
      refreshToken = val;
      continue;
    }
    if (/^(?:access[_ -]?token|oauth[_ -]?token|oauth[_ -]?access[_ -]?token|session[_ -]?token)$/.test(label) || /^sk-ant-oat/i.test(val) || /^ya29\.[A-Za-z0-9._-]{12,}$/.test(val)) {
      accessToken = val;
      continue;
    }
    if (
      /^(?:api[_ -]?key|credential|secret[_ -]?key|anthropic[_ -]?api[_ -]?key|openai[_ -]?api[_ -]?key|token)$/.test(label) ||
      /^sk-ant-api/i.test(val) ||
      /^sk-(?:proj|svcacct|live|test)-/i.test(val)
    ) {
      if (!apiKey) apiKey = val;
      continue;
    }
    if (purpose === 'PASSWORD' || type === 'CONCEALED' || label === 'password') {
      hasPassword = true;
    }
  }

  // Fallback: detect email embedded in title
  if (!email) {
    const emailMatch = title.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    if (emailMatch) email = emailMatch[0];
  }

  // Fallback: detect plan hint in tags (e.g. "plan:max", "tier:ultra")
  if (!planHint) {
    for (const tag of tags) {
      const m = tag.match(/^(?:plan|tier):(.+)$/i);
      if (m && m[1].trim()) {
        planHint = m[1].trim();
        break;
      }
    }
  }

  const provider = detectProviderFromVaultItem({
    title,
    urls,
    tags,
    vaultName: rawItem?.vaultName || null,
    apiKey,
    accessToken,
    refreshToken,
    explicitProvider,
  });

  /** @type {'api_key' | 'oauth_token' | 'login_only' | 'unknown'} */
  let credentialKind = 'unknown';
  if (provider === 'muse') {
    // Muse accounts ALWAYS require guided human login via US VPN noVNC; never auto-import passwords.
    credentialKind = (email || hasPassword || urls.length > 0 || title) ? 'login_only' : 'unknown';
  } else if (accessToken || refreshToken) {
    credentialKind = 'oauth_token';
  } else if (apiKey) {
    credentialKind = 'api_key';
  } else if (email || hasPassword || urls.length > 0) {
    credentialKind = 'login_only';
  }

  const primarySecret = apiKey || accessToken || refreshToken || null;

  return {
    summary: {
      itemId: String(rawItem?.id || ''),
      vaultId: rawItem?.vaultId ? String(rawItem.vaultId) : null,
      vaultName: rawItem?.vaultName ? String(rawItem.vaultName) : null,
      title,
      category: rawItem?.category ? String(rawItem.category) : null,
      provider,
      credentialKind,
      email: email || null,
      planHint: planHint || null,
      tags,
      maskedSecret: primarySecret ? maskSecret(primarySecret) : null,
      hasAccessToken: Boolean(accessToken),
      hasRefreshToken: Boolean(refreshToken),
      updatedAt: rawItem?.updatedAt || null,
    },
    // Ephemeral server-side only: NEVER serialize into API responses.
    secret: {
      apiKey,
      accessToken,
      refreshToken,
      chatgptAccountId,
      fingerprint: secretFingerprint(primarySecret),
    },
  };
}
