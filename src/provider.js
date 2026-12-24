// Backend providers.
//
// AgentLB was built around one upstream (Anthropic), so the things that
// differ per backend — which host to reach, how to present the account's
// credential, which request paths belong to it — were inlined at the call
// sites. Adding a second subscription backend (OpenAI's Codex) makes those the
// axis of variation, so they live here instead.
//
// This is deliberately NOT a translation layer. Each provider is a passthrough:
// the client speaks that provider's own protocol and the body is forwarded
// untouched. All that changes is which account's credential is injected, and
// where the request is sent. Converting between provider protocols would mean
// re-serialising tool calls, streaming events and cache breakpoints, which is
// exactly the fidelity loss this proxy exists to avoid.

import net from 'node:net';
import { modelGlobMatches } from './model.js';
import { classifyConnectIp, isForbiddenConnectHost } from './vault-provider.js';

/** Providers keyed by the value used in an account's `provider` field. */
export const PROVIDERS = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    upstream: 'https://api.anthropic.com',
    // Anthropic pins the account inside the request body (metadata.user_id),
    // so the body rewrites apply here and only here.
    rewritesBody: true,
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    // A Codex subscription authenticates against the ChatGPT backend, not the
    // API platform: the OAuth token is a ChatGPT token and api.openai.com
    // rejects it with "Missing scopes: api.responses.write".
    upstream: 'https://chatgpt.com',
    // OpenAI carries the account in a request header, so no body rewrite is
    // needed — and the Anthropic-specific tool-pair repair would be wrong to
    // apply to a Responses API body.
    rewritesBody: false,
  },
  grok: {
    id: 'grok',
    label: 'Grok',
    // A logged-in Grok seat spends the subscription proxy, not api.x.ai.
    // api.x.ai stays the API-key platform (the `grok` preset below).
    upstream: 'https://cli-chat-proxy.grok.com',
    rewritesBody: false,
  },
};

export const DEFAULT_PROVIDER = 'anthropic';

/** Built-in presets for third-party Anthropic/OpenAI-compatible API & local BYOK providers. */
export const PROVIDER_PRESETS = Object.freeze({
  mwapi: Object.freeze({
    id: 'mwapi',
    label: 'MWAPI',
    upstream: 'https://api.mwapi.dev',
    quotaUrl: 'https://api.mwapi.dev/usage',
    authMode: 'bearer',
    defaultModel: 'claude-sonnet-5',
    provider: 'anthropic',
    isLocal: false,
    requiresApiKey: true,
    pricingHint: Object.freeze({ input: 3.0, output: 15.0 }),
  }),
  miraiapi: Object.freeze({
    id: 'miraiapi',
    label: 'MiraiAPI',
    upstream: 'https://api.miraiapi.com',
    quotaUrl: 'https://miraiapi.com/usage/',
    authMode: 'bearer',
    defaultModel: 'deepseek-v4.1-flash-1214',
    provider: 'anthropic',
    isLocal: false,
    requiresApiKey: true,
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    label: 'OpenRouter',
    upstream: 'https://openrouter.ai/api',
    quotaUrl: 'https://openrouter.ai/credits',
    authMode: 'bearer',
    defaultModel: 'anthropic/claude-sonnet-4',
    provider: 'codex',
    isLocal: false,
    requiresApiKey: true,
    pricingHint: Object.freeze({ input: 3.0, output: 15.0 }),
  }),
  deepseek: Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek',
    upstream: 'https://api.deepseek.com/anthropic',
    quotaUrl: 'https://platform.deepseek.com/usage',
    authMode: 'bearer',
    defaultModel: 'deepseek-chat',
    provider: 'anthropic',
    isLocal: false,
    requiresApiKey: true,
    pricingHint: Object.freeze({ input: 0.27, output: 1.1 }),
  }),
  groq: Object.freeze({
    id: 'groq',
    label: 'Groq',
    upstream: 'https://api.groq.com/openai',
    quotaUrl: null,
    authMode: 'bearer',
    defaultModel: 'llama-3.3-70b-versatile',
    provider: 'codex',
    isLocal: false,
    requiresApiKey: true,
    pricingHint: Object.freeze({ input: 0.59, output: 0.79 }),
  }),
  cerebras: Object.freeze({
    id: 'cerebras',
    label: 'Cerebras',
    upstream: 'https://api.cerebras.ai',
    quotaUrl: null,
    authMode: 'bearer',
    defaultModel: 'llama-3.3-70b',
    provider: 'codex',
    isLocal: false,
    requiresApiKey: true,
    pricingHint: Object.freeze({ input: 0.6, output: 0.6 }),
  }),
  ollama: Object.freeze({
    id: 'ollama',
    label: 'Ollama (Local / LAN)',
    upstream: 'http://127.0.0.1:11434',
    quotaUrl: null,
    authMode: 'bearer',
    defaultModel: 'qwen2.5-coder:32b',
    provider: 'codex',
    isLocal: true,
    requiresApiKey: false,
    pricingHint: Object.freeze({ input: 0.0, output: 0.0 }),
  }),
  vllm: Object.freeze({
    id: 'vllm',
    label: 'vLLM (Local / LAN)',
    upstream: 'http://127.0.0.1:8000',
    quotaUrl: null,
    authMode: 'bearer',
    defaultModel: 'default',
    provider: 'codex',
    isLocal: true,
    requiresApiKey: false,
    pricingHint: Object.freeze({ input: 0.0, output: 0.0 }),
  }),
  lmstudio: Object.freeze({
    id: 'lmstudio',
    label: 'LM Studio (Local / LAN)',
    upstream: 'http://127.0.0.1:1234',
    quotaUrl: null,
    authMode: 'bearer',
    defaultModel: 'local-model',
    provider: 'codex',
    isLocal: true,
    requiresApiKey: false,
    pricingHint: Object.freeze({ input: 0.0, output: 0.0 }),
  }),
  grok: Object.freeze({
    id: 'grok',
    label: 'Grok (xAI)',
    upstream: 'https://api.x.ai',
    authMode: 'bearer',
    defaultModel: 'grok-4-1-fast-non-reasoning',
    provider: 'codex',
  }),
});

const UPSTREAM_CTRL_RE = /[\u0000-\u001F\u007F]/;

/**
 * Validate a BYOK / custom upstream URL fail-closed against SSRF:
 * - Unconditionally blocks cloud metadata, link-local, unspecified, multicast,
 *   embedded credentials, query strings, fragments, and control characters.
 * - By default (`allowPrivateUpstream: false`), requires public `https://`.
 * - With explicit `allowPrivateUpstream: true` (for Ollama/vLLM/LM Studio/LAN),
 *   permits loopback/RFC1918/Tailnet/ULA/`.local`/`.internal` over `http://` or
 *   `https://`, while still refusing plaintext `http://` for public hosts.
 *
 * @param {string} rawUrl
 * @param {{ allowPrivateUpstream?: boolean }} [opts]
 * @returns {string}
 */
export function validateByokUpstreamUrl(rawUrl, { allowPrivateUpstream = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('upstream URL is required');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 512 || UPSTREAM_CTRL_RE.test(trimmed)) {
    throw new Error('invalid "upstream" URL');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('invalid "upstream" URL');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('"upstream" must not contain credentials, query string, or fragment');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isForbiddenConnectHost(host, { allowPrivateConnect: Boolean(allowPrivateUpstream) })) {
    throw new Error(
      allowPrivateUpstream
        ? '"upstream" host is forbidden (cloud metadata / link-local / reserved)'
        : '"upstream" must be a public https:// URL (enable allowPrivateUpstream for local/LAN hosts)',
    );
  }
  const isHttps = parsed.protocol === 'https:';
  const isHttp = parsed.protocol === 'http:';
  if (!isHttps && !isHttp) {
    throw new Error('"upstream" must use https:// (or private http:// with allowPrivateUpstream)');
  }
  if (isHttp) {
    if (!allowPrivateUpstream) {
      throw new Error('"upstream" must be a public https:// URL without credentials or query string');
    }
    const isPrivateNamed =
      host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal');
    const isPrivateIp = net.isIP(host) !== 0 && classifyConnectIp(host) === 'private';
    if (!isPrivateNamed && !isPrivateIp) {
      throw new Error('"upstream" refuses plaintext http:// for public hosts');
    }
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/** Whether an account uses a static API key (supporting both legacy 'apikey' and 'api-key'). */
export function isApiKeyAccount(account) {
  return account?.type === 'apikey' || account?.type === 'api-key';
}

export function isGrokAccount(account) {
  if (account?.provider === 'grok' && account.type === 'oauth') return true;
  return account?.preset === 'grok' && account.provider === 'codex' && isApiKeyAccount(account);
}

export function isGrokModel(model) {
  return typeof model === 'string' && /^grok(?:-|$)/.test(model);
}

/**
 * Whether an API-key account points at a dual-protocol (Anthropic + OpenAI Responses)
 * gateway such as MiraiAPI (`api.miraiapi.com`) or MWAPI (`api.mwapi.dev`).
 */
export function isDualProtocolGatewayAccount(account) {
  if (!isApiKeyAccount(account)) return false;
  if (account?.preset === 'miraiapi' || account?.preset === 'mwapi') return true;
  if (typeof account?.upstream === 'string' && account.upstream.trim()) {
    try {
      const host = new URL(account.upstream).hostname.toLowerCase();
      return host === 'api.miraiapi.com' || host === 'api.mwapi.dev';
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Resolve a model ID through an account's `modelMap`:
 * 1) exact own key match,
 * 2) first matching glob pattern (excluding bare '*'),
 * 3) wildcard '*' fallback (skipped when `skipBareWildcard` is true, e.g. when
 *    the requested model is already natively advertised by this account).
 */
export function resolveMappedModel(model, modelMap, { skipBareWildcard = false } = {}) {
  if (typeof model !== 'string' || !model || !modelMap || typeof modelMap !== 'object') {
    return model;
  }
  if (Object.hasOwn(modelMap, model) && typeof modelMap[model] === 'string' && modelMap[model]) {
    return modelMap[model];
  }
  for (const key of Object.keys(modelMap)) {
    if (key === '*' || !key.includes('*')) continue;
    const target = modelMap[key];
    if (typeof target === 'string' && target && modelGlobMatches(key, model)) {
      return target;
    }
  }
  if (!skipBareWildcard && Object.hasOwn(modelMap, '*') && typeof modelMap['*'] === 'string' && modelMap['*']) {
    return modelMap['*'];
  }
  return model;
}

/** Resolve the probe/health-check model for an account, respecting modelMap / defaultModel / models. */
export function resolveHealthCheckModel(account, fallbackModel) {
  if (account?.modelMap && typeof account.modelMap === 'object') {
    const mapped = resolveMappedModel(fallbackModel, account.modelMap);
    if (mapped && mapped !== fallbackModel) return mapped;
  }
  if (typeof account?.defaultModel === 'string' && account.defaultModel.trim()) {
    return account.defaultModel.trim();
  }
  if (Array.isArray(account?.models) && typeof account.models[0] === 'string' && account.models[0].trim()) {
    return account.models[0].trim();
  }
  return isGrokAccount(account) ? PROVIDER_PRESETS.grok.defaultModel : fallbackModel;
}

/**
 * The provider an account belongs to. Accounts written before providers
 * existed have no `provider` field and are Anthropic, so the default keeps
 * every existing config working untouched.
 */
export function providerOf(account) {
  const id = account?.provider;
  return (id && PROVIDERS[id]) ? id : DEFAULT_PROVIDER;
}

/**
 * Whether an account is a SUBSCRIPTION, and therefore tied to the app whose plan
 * it belongs to.
 *
 * An OAuth login is one: a Claude Max token is issued to Claude and a ChatGPT
 * token to Codex, and neither plan can be spent by the other's client. Those
 * accounts are partitioned by provider, strictly.
 *
 * An API key is not. It is metered capacity rather than a seat — nothing about
 * it says which app may spend it — so it stays eligible for any caller. That is
 * what lets a third-party backend (a `upstream` + `modelMap` account) serve
 * whichever app is asking, instead of being fenced off by a provider field it
 * never set.
 */
export function isSubscriptionAccount(account) {
  return account?.type === 'oauth';
}

// The hosts each provider is reached on, for MITM interception.
//
// MITM is the mode that works without the client cooperating: a CLI that only
// honours HTTPS_PROXY has no base-URL to redirect, so if the proxy will not
// intercept the provider's host, that provider is simply unreachable through
// it. Codex is exactly that case.
const PROVIDER_HOSTS = {
  'api.anthropic.com': 'anthropic',
  'chatgpt.com': 'codex',
  'api.openai.com': 'codex',
};

// Hosts adjacent to a provider that must NOT be intercepted.
//
// `ab.chatgpt.com` is OpenAI's own telemetry/experiment endpoint. It carries no
// inference, nothing here would rewrite, and terminating it would mean
// presenting our leaf for a host we have no reason to read — so it is
// blind-tunnelled like any unrelated host. Listed rather than left to fall
// through, because `chatgpt.com` matching by suffix would otherwise swallow it.
const NEVER_INTERCEPT = new Set(['ab.chatgpt.com']);

/**
 * The provider reached on `host`, or null when the host is not one we intercept.
 *
 * Exact match, never a suffix: a subdomain of a provider is a different service
 * (see NEVER_INTERCEPT), and matching loosely would have the proxy terminate TLS
 * for hosts nobody asked it to read.
 */
export function providerForHost(host) {
  if (!host || NEVER_INTERCEPT.has(host)) return null;
  return PROVIDER_HOSTS[host] || null;
}

/** Whether `host` is one we deliberately refuse to intercept. */
export function isNeverIntercepted(host) {
  return NEVER_INTERCEPT.has(host);
}

/** Hosts to intercept for the providers this config actually uses. */
export function interceptHostsFor(accounts = []) {
  const wanted = new Set();
  for (const [host, id] of Object.entries(PROVIDER_HOSTS)) {
    // Anthropic is always intercepted — it is the default provider and the
    // configured `upstream` may name a different host anyway. A non-default
    // provider is intercepted only when an account actually uses it, so an
    // Anthropic-only fleet never has its ChatGPT traffic terminated.
    if (id === DEFAULT_PROVIDER || accounts.some(a => providerOf(a) === id)) wanted.add(host);
  }
  return [...wanted];
}

/** Whether `id` names a provider we know how to talk to. */
export function isKnownProvider(id) {
  return Object.hasOwn(PROVIDERS, id);
}

// Request paths that belong to Codex rather than Anthropic.
//
// The Codex CLI appends `/responses` and `/models` to whatever `base_url` it is
// given, so pointing it at `<proxy>/backend-api/codex` makes it emit exactly
// the paths the ChatGPT backend already expects. That keeps this a pure
// passthrough — the proxy forwards the path verbatim and never rewrites it —
// and it keeps the Codex namespace clearly separated from Anthropic's `/v1/*`.
const CODEX_PATHS = [
  '/backend-api/codex',
  '/backend-api/wham',
  '/v1/responses',
  '/v1/chat/completions',
];

/**
 * Which provider should serve a request path.
 *
 * This is what lets one port serve both CLIs: Claude Code posts to
 * `/v1/messages` and Codex to `/backend-api/codex/responses` (or `/v1/responses`),
 * so the path alone says which pool of accounts is eligible.
 */
export function providerForPath(url) {
  const path = String(url || '').split('?')[0];
  return CODEX_PATHS.some(p => path === p || path.startsWith(`${p}/`))
    ? 'codex'
    : DEFAULT_PROVIDER;
}

/**
 * Put the account's credential on an outgoing request.
 *
 * Mutates `headers` in place, mirroring how the forward path already builds
 * them. Returns nothing: the caller owns the object.
 *
 * - Anthropic OAuth and Codex both use `Authorization: Bearer`.
 * - Anthropic API keys use `x-api-key`.
 * - Codex additionally needs `ChatGPT-Account-Id`, which is how OpenAI scopes
 *   a token to one ChatGPT account. It is the direct counterpart of the
 *   `account_uuid` that the Anthropic path patches into the request body —
 *   a header here, so no body rewrite is involved.
 */
export function applyAuthHeaders(headers, account) {
  const provider = providerOf(account);
  if (provider === 'grok') {
    headers['authorization'] = `Bearer ${account.credential}`;
    headers['x-grok-client-version'] = '2.0.15';
    headers['x-grok-client-identifier'] = 'xai-grok-cli';
    headers['x-xai-token-auth'] = 'xai-grok-cli';
    return;
  }
  if (provider === 'codex') {
    if (isApiKeyAccount(account) && account.authMode === 'x-api-key') {
      headers['x-api-key'] = account.credential;
    } else {
      headers['authorization'] = `Bearer ${account.credential}`;
      if (account.accountId) headers['chatgpt-account-id'] = account.accountId;
    }
    return;
  }
  if (account.type === 'oauth' || account.authMode === 'bearer') {
    headers['authorization'] = `Bearer ${account.credential}`;
  } else {
    headers['x-api-key'] = account.credential;
  }
}

/**
 * Upstream base URL for an account: its own override first, then the
 * provider's default, then the configured Anthropic upstream.
 *
 * The configured `upstream` stays the Anthropic default rather than a global
 * one, because it predates providers and existing configs set it meaning
 * "where Anthropic lives". Applying it to Codex would silently send OpenAI
 * traffic to an Anthropic host.
 */
export function upstreamFor(account, configuredUpstream) {
  if (account?.upstream) return String(account.upstream).replace(/\/+$/, '');
  if (providerOf(account) === 'grok') return PROVIDERS.grok.upstream;
  if (isGrokAccount(account)) return PROVIDER_PRESETS.grok.upstream;
  const provider = providerOf(account);
  if (provider === 'codex') {
    return isApiKeyAccount(account) ? 'https://api.openai.com' : PROVIDERS.codex.upstream;
  }
  if (provider !== DEFAULT_PROVIDER) return PROVIDERS[provider].upstream;
  return (configuredUpstream || PROVIDERS.anthropic.upstream).replace(/\/+$/, '');
}

/** Whether the Anthropic-only body rewrites apply to this account. */
export function rewritesBody(account) {
  return PROVIDERS[providerOf(account)].rewritesBody;
}
