// Availability comes from each enabled account, never from compatibility metadata.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { applyAuthHeaders, isApiKeyAccount, providerOf, upstreamFor, validateByokUpstreamUrl } from './provider.js';
import { isCursorGrokSession } from './grok-auth.js';
import { upstreamFetch } from './upstream-fetch.js';
import { accountAllowsClient } from './account-access.js';
import { createConnectLookup } from './vault-1password.js';

const TTL_MS = 5 * 60_000;
const MAX_STALE_MS = 15 * 60_000;
const RETRY_MS = 30_000;
const TIMEOUT_MS = 10_000;
const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-[a-zA-Z0-9.-]{1,40})?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const DEFAULT_CODEX_MODEL_CLIENT_VERSION = '0.178.0';
export const DEFAULT_AGY_CLIENT_VERSION = '1.20.5';
export const DEFAULT_CLAUDE_CLI_VERSION = '2.1.351';
export const DEFAULT_ANTHROPIC_API_VERSION = '2023-06-01';

const observedVersions = {
  codex: DEFAULT_CODEX_MODEL_CLIENT_VERSION,
  agy: DEFAULT_AGY_CLIENT_VERSION,
  claudeCli: DEFAULT_CLAUDE_CLI_VERSION,
  anthropicVersion: DEFAULT_ANTHROPIC_API_VERSION,
  grok: null,
};

/**
 * Compare two X.Y.Z semver strings numerically (ignoring prerelease suffix).
 * Returns >0 if a > b, <0 if a < b, 0 if equal.
 */
export function compareSemver(a, b) {
  const pa = String(a || '').split('-')[0].split('.').map(n => Number(n) || 0);
  const pb = String(b || '').split('-')[0].split('.').map(n => Number(n) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function recordHigherSemver(key, candidate) {
  if (typeof candidate !== 'string' || !VERSION.test(candidate)) return false;
  // Guard against synthetic absurd versions (e.g. 999.999.999) polluting real client UAs
  const major = Number(candidate.split('.')[0]);
  if (!Number.isFinite(major) || major > 50) return false;
  if (!observedVersions[key] || compareSemver(candidate, observedVersions[key]) > 0) {
    observedVersions[key] = candidate;
    return true;
  }
  return false;
}

/**
 * Passively learn the highest real client versions observed in incoming proxy traffic
 * across all providers (Codex CLI, Claude Code, Antigravity/AGY, Grok CLI).
 */
export function observeProviderClientVersions(req, query = null) {
  const headers = req?.headers || {};
  const ua = typeof headers['user-agent'] === 'string' ? headers['user-agent'] : '';
  if (ua) {
    const codexMatch = /codex_cli_rs\/(\d{1,3}\.\d{1,3}\.\d{1,3})/.exec(ua);
    if (codexMatch) recordHigherSemver('codex', codexMatch[1]);
    const agyMatch = /antigravity\/(\d{1,3}\.\d{1,3}\.\d{1,3})/i.exec(ua);
    if (agyMatch) recordHigherSemver('agy', agyMatch[1]);
    const claudeMatch = /claude-cli\/(\d{1,3}\.\d{1,3}\.\d{1,3})/i.exec(ua);
    if (claudeMatch) recordHigherSemver('claudeCli', claudeMatch[1]);
    const grokMatch = /grok[-_]?cli\/(\d{1,3}\.\d{1,3}\.\d{1,3})/i.exec(ua);
    if (grokMatch) recordHigherSemver('grok', grokMatch[1]);
  }
  const qVer = query && typeof query.get === 'function' ? query.get('client_version') : null;
  if (qVer) recordHigherSemver('codex', qVer);
  const anthVer = typeof headers['anthropic-version'] === 'string' ? headers['anthropic-version'].trim() : '';
  if (ISO_DATE.test(anthVer) && anthVer > observedVersions.anthropicVersion) {
    observedVersions.anthropicVersion = anthVer;
  }
}

export function getLatestObservedCodexVersion() {
  return observedVersions.codex;
}

export function getLatestObservedAgyVersion() {
  return observedVersions.agy;
}

export function getLatestObservedAnthropicVersion() {
  return observedVersions.anthropicVersion;
}

export function getObservedClientVersions() {
  return { ...observedVersions };
}

export function resetObservedClientVersionsForTest() {
  observedVersions.codex = DEFAULT_CODEX_MODEL_CLIENT_VERSION;
  observedVersions.agy = DEFAULT_AGY_CLIENT_VERSION;
  observedVersions.claudeCli = DEFAULT_CLAUDE_CLI_VERSION;
  observedVersions.anthropicVersion = DEFAULT_ANTHROPIC_API_VERSION;
  observedVersions.grok = null;
}

let cliProbeStarted = false;
/**
 * Non-blocking one-shot probe of locally installed CLI tools (`codex`, `claude`)
 * so fresh AgentLB startups immediately adopt newly updated local CLIs.
 */
export function probeLocalCliVersions() {
  if (cliProbeStarted) return;
  if (process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT) return;
  cliProbeStarted = true;
  const run = (bin, key) => {
    try {
      const child = execFile(bin, ['--version'], { timeout: 3000, windowsHide: true }, (err, stdout) => {
        if (err || !stdout) return;
        const m = /(\d{1,3}\.\d{1,3}\.\d{1,3})/.exec(String(stdout));
        if (m) recordHigherSemver(key, m[1]);
      });
      child.unref?.();
    } catch { /* non-fatal */ }
  };
  run('codex', 'codex');
  run('claude', 'claudeCli');
}

export function codexModelClientVersion(req, query, config) {
  const agentVersion = /codex_cli_rs\/(\d+\.\d+\.\d+)/.exec(req.headers['user-agent'] || '')?.[1];
  if (agentVersion) recordHigherSemver('codex', agentVersion);
  const qVer = query?.get?.('client_version');
  if (qVer) recordHigherSemver('codex', qVer);
  return [qVer, agentVersion, config.models?.codexClientVersion]
    .find(v => typeof v === 'string' && VERSION.test(v)) || observedVersions.codex;
}

function catalogProviderOf(account) {
  if (account?.provider === 'byok') return 'byok';
  return providerOf(account);
}

function identity(account, config, version) {
  // A rotated credential or a changed upstream must not inherit old entitlements.
  return createHash('sha256').update(JSON.stringify([
    catalogProviderOf(account), upstreamFor(account, config.upstream), account.id || account.name,
    account.accountId, account.type, account.credential, catalogProviderOf(account) === 'codex' ? version : '',
  ])).digest('hex');
}

export class ProviderModelCatalog {
  constructor({ accounts, config = {}, sx = null, fetch = upstreamFetch, now = Date.now,
    ttlMs = TTL_MS, maxStaleMs = MAX_STALE_MS, retryMs = RETRY_MS, timeoutMs = TIMEOUT_MS,
    waitMs = 2000 } = {}) {
    Object.assign(this, { accounts, config, sx, fetch, now, ttlMs, maxStaleMs, retryMs, timeoutMs, waitMs });
    this.cache = new Map();
  }

  entries(version, clientKeyName = null) {
    const accounts = this.accounts().filter(a => {
      if (a.disabled || !a.credential) return false;
      const prov = catalogProviderOf(a);
      if (!['anthropic', 'codex', 'grok', 'byok'].includes(prov)) return false;
      if (prov === 'byok' && !a.upstream) return false;
      // Never send a long-lived Cursor session token to cli-chat-proxy.grok.com/v1/models
      if (isCursorGrokSession(a) && (!a._grokMint || a.credential !== a._grokMint.accessToken)) return false;
      return true;
    });
    // Remove old credentials and disabled accounts before reserving cache slots.
    for (const [key, entry] of this.cache) {
      if (!accounts.some(a => identity(a, this.config, entry.version) === key)) this.cache.delete(key);
    }
    const keys = new Set(accounts.map(a => identity(a, this.config, version)));
    const limit = Math.max(64, accounts.length);
    const entries = accounts.filter(account => accountAllowsClient(account, clientKeyName)).map(account => {
      const key = identity(account, this.config, version);
      let entry = this.cache.get(key);
      if (!entry) {
        // Evict an idle old version. If every slot is busy, leave this version
        // unavailable until a later request rather than creating more work.
        if (this.cache.size >= limit) {
          const idle = [...this.cache].find(([k, e]) => !keys.has(k) && !e.inflight);
          if (idle) this.cache.delete(idle[0]);
          else return { account, version, models: [], fetchedAt: null, failedAt: this.now(), inflight: null };
        }
        entry = { account, version, models: [], fetchedAt: null, failedAt: null, inflight: null };
        this.cache.set(key, entry);
      }
      entry.account = account;
      return entry;
    });
    return entries;
  }

  async load(account, version) {
    const provider = catalogProviderOf(account);
    const subscription = provider === 'codex' && !isApiKeyAccount(account);
    const base = upstreamFor(account, this.config.upstream).replace(/\/$/, '');
    let pinnedLookup = null;
    if (account.upstream) {
      const rawUp = String(account.upstream).trim();
      const isLegacyLoopback = !account.preset &&
        account.allowPrivateUpstream !== false &&
        /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawUp);
      const safeBase = validateByokUpstreamUrl(rawUp, {
        allowPrivateUpstream: Boolean(account.allowPrivateUpstream) || isLegacyLoopback,
      });
      const parsedCustom = new URL(safeBase);
      pinnedLookup = createConnectLookup({
        allowPrivateConnect: Boolean(account.allowPrivateUpstream) || isLegacyLoopback,
        protocol: parsedCustom.protocol,
      });
    }
    const url = new URL(base + (subscription ? '/backend-api/codex/models' : '/v1/models'));
    if (subscription) url.searchParams.set('client_version', version);
    if (provider === 'anthropic') url.searchParams.set('limit', '100');
    const headers = { accept: 'application/json' };
    applyAuthHeaders(headers, account);
    if (provider === 'anthropic') {
      headers['anthropic-version'] = observedVersions.anthropicVersion || DEFAULT_ANTHROPIC_API_VERSION;
      if (account.type === 'oauth') headers['anthropic-beta'] = 'oauth-2025-04-20';
    } else if (subscription) {
      headers.originator = 'codex_cli_rs';
      headers['user-agent'] = `codex_cli_rs/${version}`;
    }
    const signal = AbortSignal.timeout(this.timeoutMs);
    const models = new Map();
    const cursors = new Set();
    for (let page = 0; page < 20; page++) {
      const response = await this.fetch(
        url.toString(),
        { method: 'GET', headers, signal, redirect: 'error', ...(pinnedLookup ? { lookup: pinnedLookup } : {}) },
        this.sx,
        !!this.sx?.useByDefault?.(),
      );
      if (response.status !== 200) {
        await response.body?.cancel?.().catch(() => {});
        const err = new Error('Model catalog request failed');
        err.status = response.status;
        throw err;
      }
      const text = await response.text();
      if (text.length > 2 * 1024 * 1024) throw new Error('Model catalog response too large');
      const data = JSON.parse(text);
      const rows = subscription ? data.models : data.data;
      if (!Array.isArray(rows)) throw new Error('Invalid model catalog response');
      for (const row of rows) {
        const id = row?.id || row?.slug;
        if (typeof id !== 'string' || !/^[a-zA-Z0-9._:/-]{1,200}$/.test(id)) throw new Error('Invalid model ID');
        // Preserve model capabilities and visibility returned by Codex. API model
        // lists have little metadata, so the formatter enriches known IDs only.
        const model = subscription ? { ...row } : {};
        models.set(id, { ...model, id, name: row.display_name || row.name || id,
          display_name: row.display_name || row.name || id, provider, owned_by: row.owned_by || provider });
      }
      if (provider !== 'anthropic' || !data.has_more) return [...models.values()];
      if (typeof data.last_id !== 'string' || !data.last_id || cursors.has(data.last_id)) throw new Error('Invalid model catalog pagination');
      cursors.add(data.last_id);
      url.searchParams.set('after_id', data.last_id);
    }
    throw new Error('Model catalog pagination limit exceeded');
  }

  refresh(entry) {
    const now = this.now();
    if (entry.inflight || (entry.fetchedAt !== null && now - entry.fetchedAt < this.ttlMs) ||
      (entry.failedAt !== null && now - entry.failedAt < this.retryMs)) return entry.inflight;
    entry.inflight = this.load(entry.account, entry.version).then(models => {
      entry.models = models; // An empty successful list also removes old models.
      entry.fetchedAt = this.now();
      entry.failedAt = null;
    }).catch(err => {
      entry.failedAt = this.now();
      if (err.status === 401 || err.status === 403) {
        entry.models = [];
        entry.fetchedAt = null;
      }
    }).finally(() => { entry.inflight = null; });
    return entry.inflight;
  }

  async list(version = observedVersions.codex, clientKeyName = null) {
    const entries = this.entries(version, clientKeyName);
    const pending = entries.map(entry => this.refresh(entry)).filter(Boolean);
    // Await refreshes within a bounded budget, including warm refreshes: healthy
    // upstreams can remove retired models on this very request.
    let timer;
    if (pending.length) {
      try {
        await Promise.race([Promise.all(pending), new Promise(resolve => {
          timer = setTimeout(resolve, this.waitMs);
          timer.unref?.();
        })]);
      } finally { clearTimeout(timer); }
    }
    const result = new Map();
    // Re-read enabled accounts after awaiting network I/O; disabling an account
    // while its request was in flight must take effect immediately.
    for (const entry of this.entries(version, clientKeyName)) {
      if (entry.fetchedAt === null || this.now() - entry.fetchedAt >= this.maxStaleMs) continue;
      for (const model of entry.models) if (!result.has(model.id)) result.set(model.id, model);
    }
    return [...result.values()];
  }

  status(version = observedVersions.codex, clientKeyName = null) {
    const result = {};
    for (const provider of ['anthropic', 'codex', 'grok', 'byok']) {
      const entries = this.entries(version, clientKeyName).filter(e => catalogProviderOf(e.account) === provider);
      result[provider] = {
        stale: entries.some(e => e.fetchedAt !== null && this.now() - e.fetchedAt >= this.ttlMs),
        unavailable: entries.some(e => e.fetchedAt === null || this.now() - e.fetchedAt >= this.maxStaleMs),
      };
    }
    return result;
  }

  /**
   * Whether `account` explicitly owns or advertises `modelId` via `defaultModel`,
   * configured `models`, an explicit `modelMap` key, or its non-stale `/v1/models` catalog.
   */
  accountHasModel(account, modelId, version = observedVersions.codex) {
    if (!account || account.disabled || typeof modelId !== 'string' || !modelId) return false;
    if (account.defaultModel === modelId) return true;
    if (Array.isArray(account.models) && account.models.includes(modelId)) return true;
    if (account.modelMap && typeof account.modelMap === 'object' && Object.hasOwn(account.modelMap, modelId)) {
      return true;
    }
    const key = identity(account, this.config, version);
    const entry = this.cache.get(key);
    if (!entry || entry.fetchedAt === null || this.now() - entry.fetchedAt >= this.maxStaleMs) return false;
    return entry.models.some(m => m.id === modelId);
  }

  /**
   * Enabled accounts that explicitly own or advertise `modelId`.
   */
  accountsForModel(modelId, version = observedVersions.codex, clientKeyName = null) {
    if (typeof modelId !== 'string' || !modelId) return [];
    return this.accounts().filter(a =>
      !a.disabled && accountAllowsClient(a, clientKeyName) && this.accountHasModel(a, modelId, version));
  }

  /**
   * One-shot bounded refresh of unfetched custom-upstream API-key accounts when a
   * non-first-party model ID arrives before `/v1/models` has been queried.
   */
  async refreshByokForModel(modelId, version = observedVersions.codex, clientKeyName = null) {
    const existing = this.accountsForModel(modelId, version, clientKeyName);
    if (existing.length > 0) return existing;
    const entries = this.entries(version, clientKeyName).filter(
      e => isApiKeyAccount(e.account) && Boolean(e.account.upstream) && e.fetchedAt === null && e.failedAt === null,
    );
    const pending = entries.map(entry => this.refresh(entry)).filter(Boolean);
    let timer;
    if (pending.length) {
      try {
        await Promise.race([Promise.all(pending), new Promise(resolve => {
          timer = setTimeout(resolve, this.waitMs);
          timer.unref?.();
        })]);
      } finally {
        clearTimeout(timer);
      }
    }
    return this.accountsForModel(modelId, version, clientKeyName);
  }
}
