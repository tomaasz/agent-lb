// Gemini model catalog read from the real `agy` CLI (`agy models`).
// Output: a banner line, then tab-separated rows `<id>\t<display name>`.

import { execFile } from 'node:child_process';
import { resolveAgyCommand } from './agy-accounts.js';
import { isAgyModelName } from './model.js';

export { isAgyModelName };

export const AGY_CONTEXT_WINDOW = 1_000_000;
export const AGY_MAX_TOKENS = 65_536;
const DEFAULT_TTL_MS = 15 * 60 * 1000;
export const AGY_RETRY_BACKOFF_MS = 30_000;
export const AGY_RETRY_BACKOFF_MAX_MS = 15 * 60 * 1000;
export const AGY_LIST_WAIT_MS = 2000;
const LIST_TIMEOUT_MS = 60_000;

export function parseAgyModels(stdout) {
  const models = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const id = line.slice(0, tab).trim();
    const name = line.slice(tab + 1).trim();
    if (id.startsWith('gemini-')) models.push({ id, name: name || id });
  }
  return models;
}

export function sanitizeCatalogError(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ');
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^fetching available models\.{0,3}$/i.test(line));
  if (!lines.length) return null;
  const preferred = lines.find((line) => /^error\s*:/i.test(line)) || lines[0];
  const redacted = preferred
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bya29\.[A-Za-z0-9._-]{8,}/g, '[redacted-token]')
    .replace(/\b1\/\/[A-Za-z0-9._-]{8,}/g, '[redacted-token]')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, '[redacted-key]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!redacted) return null;
  return redacted.length > 180 ? `${redacted.slice(0, 177)}...` : redacted;
}

export function isAgySignInError(text) {
  return typeof text === 'string' && /please\s+sign\s+in|not\s+signed\s+in|launch\s+the\s+cli\s+without\s+arguments\s+to\s+sign\s+in|unauthenticated|invalid_grant/i.test(text);
}

/** Default `run`: `agy models` with a minimal environment, never touching token files. */
export function createAgyModelsRunner(config) {
  return (homeDir) => new Promise((resolve, reject) => {
    execFile(
      resolveAgyCommand(config),
      ['models'],
      { env: { PATH: process.env.PATH, HOME: homeDir }, timeout: LIST_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = String(stdout || '');
        const errOut = String(stderr || '');
        if (err) {
          const detail = sanitizeCatalogError(errOut) || sanitizeCatalogError(out) || sanitizeCatalogError(err.message);
          if (detail) err.detail = detail;
          reject(err);
          return;
        }
        if (!parseAgyModels(out).length && errOut) {
          const detail = sanitizeCatalogError(errOut);
          if (detail) {
            const e = new Error(detail);
            e.detail = detail;
            e.stderr = errOut;
            reject(e);
            return;
          }
        }
        resolve(out);
      },
    );
  });
}

/**
 * The catalog's models without ever stalling the caller: Claude/Codex model
 * discovery shares its response with the AGY catalog, and a hung `agy models`
 * (60 s exec timeout) must not hold that response. Past `waitMs` the models
 * known so far are returned and the refresh keeps running in the background.
 */
export async function listAgyModelsBounded(catalog, waitMs = AGY_LIST_WAIT_MS) {
  let timer;
  try {
    return await Promise.race([
      catalog.list(),
      new Promise((resolve) => { timer = setTimeout(() => resolve(catalog.models || []), waitMs); timer.unref?.(); }),
    ]);
  } finally { clearTimeout(timer); }
}

export class AgyModelCatalog {
  constructor({ run, homeFor, reseedHome = null, ttlMs = DEFAULT_TTL_MS, retryMs = AGY_RETRY_BACKOFF_MS, maxRetryMs = AGY_RETRY_BACKOFF_MAX_MS, now = Date.now }) {
    this.run = run;
    this.homeFor = homeFor;
    this.reseedHome = reseedHome;
    this.ttlMs = ttlMs;
    this.retryMs = retryMs;
    this.maxRetryMs = maxRetryMs;
    this.failures = 0;
    this.failedAt = null;
    this.lastError = null;
    this.now = now;
    this.models = [];
    this.fetchedAt = null;
    this.inflight = null;
  }

  async _discoverOnce(home) {
    try {
      const stdout = String(await this.run(home) || '');
      const models = parseAgyModels(stdout);
      if (models.length) return { models, error: null, rawError: null };
      const detail = sanitizeCatalogError(stdout);
      return { models: [], error: detail || 'empty model list', rawError: stdout || detail || '' };
    } catch (err) {
      const rawParts = [err?.stderr, err?.stdout, err?.detail, err?.message]
        .filter((part) => typeof part === 'string' && part.trim())
        .join('\n');
      const primary = err?.detail || err?.stderr || err?.stdout || err?.message || '';
      const detail = sanitizeCatalogError(String(primary)) || sanitizeCatalogError(rawParts) || 'catalog discovery failed';
      return { models: [], error: detail, rawError: rawParts || String(primary) };
    }
  }

  async list({ force = false } = {}) {
    if (force && this.inflight) {
      await this.inflight;
      if (this.models.length && this.fetchedAt !== null && this.now() - this.fetchedAt < this.ttlMs) {
        return this.models;
      }
    }
    const t = this.now();
    const fresh = this.fetchedAt !== null && t - this.fetchedAt < this.ttlMs;
    // Consecutive failures double the wait (30 s, 1 min, 2 min ... 15 min):
    // every retry starts a language server and calls Google from this account.
    const delay = Math.min(this.retryMs * 2 ** Math.max(0, this.failures - 1), this.maxRetryMs);
    const backingOff = this.failedAt !== null && t - this.failedAt < delay;
    if (!force && (fresh || backingOff)) return this.models;
    if (!this.inflight) {
      let home;
      try { home = this.homeFor(); }
      catch (err) {
        this.failedAt = this.now();
        this.failures++;
        this.lastError = sanitizeCatalogError(err?.message) || 'account home unavailable';
        return this.models;
      }
      if (!home) return this.models;
      this.inflight = (async () => {
        try {
          let attempt = await this._discoverOnce(home);
          // Self-heal stale/corrupted agy-homes/<id> token file once when `agy models`
          // reports a sign-in error while the encrypted account store may hold a valid token.
          if (!attempt.models.length && this.reseedHome && isAgySignInError(attempt.rawError)) {
            let reseededHome = null;
            try { reseededHome = this.reseedHome(); } catch { /* reseed unavailable; keep original error */ }
            if (reseededHome) {
              attempt = await this._discoverOnce(reseededHome);
            }
          }
          if (attempt.models.length) {
            this.models = attempt.models;
            this.fetchedAt = this.now();
            this.failedAt = null;
            this.failures = 0;
            this.lastError = null;
          } else {
            this.failedAt = this.now(); // empty or error result counts as a failure
            this.failures++;
            this.lastError = attempt.error;
          }
        } finally {
          this.inflight = null;
        }
      })();
    }
    // A previous list is served immediately unless the caller forced a fresh read.
    if (!force && this.models.length) return this.models;
    await this.inflight;
    return this.models;
  }

  resolveAlias(model) {
    const ids = this.models.map((m) => m.id);
    if (model === 'agy') return ids.find((id) => id.endsWith('-high')) ?? ids[0] ?? null;
    if (model === 'agy-fast') return ids.find((id) => id.endsWith('-low')) ?? ids[0] ?? null;
    if (typeof model === 'string' && model.startsWith('gemini-') && ids.includes(model)) return model;
    return null;
  }
}

/** Account entitlements can differ even within the same named subscription.
 * Keep discovery in each account's HOME and combine only the public model IDs.
 */
export class AgyAccountModelCatalog {
  constructor({ accounts, homeFor, run, now = Date.now, ttlMs = 5 * 60_000,
    maxAgeMs = 15 * 60_000, ...options }) {
    Object.assign(this, { accounts, homeFor, run, now, ttlMs, maxAgeMs, options });
    this.catalogs = new Map();
  }

  entries() {
    const accounts = this.accounts().filter(a => a.enabled !== false);
    const active = new Set(accounts.map(a => a.id));
    for (const id of this.catalogs.keys()) if (!active.has(id)) this.catalogs.delete(id);
    return accounts.map(account => {
      const key = JSON.stringify([account.credentialVersion, account.subscription?.id]);
      let entry = this.catalogs.get(account.id);
      if (!entry || entry.key !== key) {
        entry = { key, catalog: new AgyModelCatalog({ ...this.options, run: this.run,
          homeFor: () => this.homeFor(account.id),
          reseedHome: () => this.homeFor(account.id, { force: true }),
          now: this.now, ttlMs: this.ttlMs }) };
        this.catalogs.set(account.id, entry);
      }
      return { id: account.id, ...entry };
    });
  }

  current(catalog) {
    return catalog.fetchedAt !== null && this.now() - catalog.fetchedAt < this.maxAgeMs ? catalog.models : [];
  }

  get models() {
    const models = new Map();
    for (const { catalog } of this.entries()) for (const m of this.current(catalog)) if (!models.has(m.id)) models.set(m.id, m);
    return [...models.values()];
  }

  async list() {
    await Promise.all(this.entries().map(({ catalog }) => catalog.list()));
    return this.models;
  }

  async listForAccount(id, { force = false } = {}) {
    const entry = this.entries().find(e => e.id === id);
    if (!entry) return [];
    await entry.catalog.list({ force });
    // Account removal, token rotation and subscription changes during discovery
    // must invalidate the result before it can be used for a test or routing.
    const current = this.entries().find(e => e.id === id);
    return current?.catalog === entry.catalog ? this.current(entry.catalog) : [];
  }

  accountCatalogs() {
    return new Map(this.entries().map(({ id, catalog }) => [id, this.state(catalog)]));
  }

  forAccount(id) {
    return this.state(this.entries().find(e => e.id === id)?.catalog);
  }

  state(catalog) {
    const models = catalog ? this.current(catalog) : [];
    return { models: models.map(m => m.id), updatedAt: catalog?.fetchedAt ?? null,
      stale: !!catalog && catalog.fetchedAt !== null && this.now() - catalog.fetchedAt >= this.ttlMs,
      available: !!catalog && catalog.fetchedAt !== null && this.now() - catalog.fetchedAt < this.maxAgeMs,
      error: catalog?.lastError || null,
      failedAt: catalog?.failedAt ?? null };
  }

  supportsAccount(id, model) {
    return this.forAccount(id).models.includes(model);
  }

  resolveAlias(model) {
    return AgyModelCatalog.prototype.resolveAlias.call(this, model);
  }
}
