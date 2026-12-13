// Google accounts for AGY (Antigravity CLI), kept by the proxy and handed to
// the agybridge running on each workstation.
//
// AGY stores its whole login in ~/.gemini/antigravity-cli/antigravity-oauth-token (a
// Google OAuth token: access/refresh token + id_token). The proxy keeps one
// such file per Google account, lets the operator log accounts in from the
// dashboard, and picks the account a station should use: the pinned one, else
// the station's current one, else the first enabled account whose quota is not
// spent. A station that hits a spent quota reports it and gets the next one.
//
// Logging in drives AGY itself (it owns the OAuth client and PKCE exchange):
// `agy --print` in a throwaway HOME prints Google's consent URL and then
// accepts the authorization code on stdin for 60 s. AGY refuses to log in
// without a terminal, so it runs under `script`, which gives it a pty.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, unlinkSync, mkdirSync, linkSync, statSync, renameSync } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { getConfigPath } from './config.js';
import { readControlBody } from './control-body.js';
import {
  relayPolicyAllowed,
  extractRequestSource,
  sanitizeClientHost,
  sanitizeClientProcess,
  sanitizeClientPid,
} from './access-control.js';
import { readAgyStorage, writeAgyStorage, readAgyStorageAsync, prepareAgyStorageWriteAsync, syncAgyDirAsync } from './agy-storage.js';
import { missingAgyGeminiQuotaIds, safeAgyLink } from './agy-diagnostics.js';
import { safeLine } from './safe-text.js';
import { AccountBurnTracker, sourceBucketKey, MAX_SOURCES_PER_CLIENT } from './account-usage.js';
import { normalizeQuotaPacingConfig, shouldPaceNewSession } from './quota-forecast.js';

const AGY_REVIEW_REASONS = ['auth_required', 'access_denied', 'tos_violation', 'validation_required'];
const AGY_HEALTH_REASONS = [...AGY_REVIEW_REASONS, 'transport', 'timeout', 'bridge_auth', 'overloaded'];
const MAX_AGY_CLIENTS_PER_ACCOUNT = 64;
const MAX_AGY_MODELS_PER_ACCOUNT = 64;
const AGY_CLIENT_OVERFLOW_KEY = '(other)';
const AGY_UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const AGY_EVENT_SOURCES = new Set(['gateway', 'lease', 'dashboard-chat', 'dashboard-test']);

function sanitizeAgyIp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const cleaned = safeLine(value, 64);
  return /^[a-fA-F0-9.:_-]{1,64}$/.test(cleaned) ? cleaned : null;
}

function sanitizeAgyUa(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const cleaned = safeLine(value, 80);
  return cleaned || null;
}

function sanitizeAgySource(value) {
  return typeof value === 'string' && AGY_EVENT_SOURCES.has(value) ? value : null;
}

function sanitizeAgyClientKey(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cleaned = safeLine(raw, 100);
  if (!cleaned || AGY_UNSAFE_KEYS.has(cleaned)) return null;
  return cleaned;
}

function mergeAgySourceEntry(target, source) {
  const prevLastAt = typeof target?.lastAt === 'number' && Number.isFinite(target.lastAt) ? target.lastAt : null;
  const srcLastAt = typeof source?.lastAt === 'number' && Number.isFinite(source.lastAt) ? source.lastAt : null;
  const sourceNewer = srcLastAt !== null && (prevLastAt === null || srcLastAt >= prevLastAt);
  const out = {
    requests: (Number(target?.requests) || 0) + (Number(source?.requests) || 0),
    tokens: (Number(target?.tokens) || 0) + (Number(source?.tokens) || 0),
    lastAt: sourceNewer ? srcLastAt : prevLastAt,
  };
  const ip = sanitizeAgyIp(source?.ip);
  const prevIp = sanitizeAgyIp(target?.ip);
  if (sourceNewer ? (ip || prevIp) : (prevIp || ip)) out.ip = sourceNewer ? (ip || prevIp) : (prevIp || ip);

  const host = sanitizeClientHost(source?.host);
  const prevHost = sanitizeClientHost(target?.host);
  if (sourceNewer ? (host || prevHost) : (prevHost || host)) out.host = sourceNewer ? (host || prevHost) : (prevHost || host);

  const proc = sanitizeClientProcess(source?.processName);
  const prevProc = sanitizeClientProcess(target?.processName);
  if (sourceNewer ? (proc || prevProc) : (prevProc || proc)) out.processName = sourceNewer ? (proc || prevProc) : (prevProc || proc);

  const pid = sanitizeClientPid(source?.pid);
  const prevPid = sanitizeClientPid(target?.pid);
  if (sourceNewer ? (pid || prevPid) : (prevPid || pid)) out.pid = sourceNewer ? (pid || prevPid) : (prevPid || pid);

  const ua = sanitizeAgyUa(source?.userAgent);
  const prevUa = sanitizeAgyUa(target?.userAgent);
  if (sourceNewer ? (ua || prevUa) : (prevUa || ua)) out.userAgent = sourceNewer ? (ua || prevUa) : (prevUa || ua);

  return out;
}

function mergeAgySources(baseMap, deltaMap) {
  const out = {};
  const add = (rawKey, entry) => {
    if (!entry || typeof entry !== 'object') return;
    let key = sanitizeAgyClientKey(rawKey) || AGY_CLIENT_OVERFLOW_KEY;
    if (!Object.hasOwn(out, key) && key !== AGY_CLIENT_OVERFLOW_KEY) {
      const hasOverflow = Object.hasOwn(out, AGY_CLIENT_OVERFLOW_KEY);
      const distinct = Object.keys(out).length - (hasOverflow ? 1 : 0);
      if (distinct >= MAX_SOURCES_PER_CLIENT) key = AGY_CLIENT_OVERFLOW_KEY;
    }
    out[key] = mergeAgySourceEntry(Object.hasOwn(out, key) ? out[key] : null, entry);
  };
  if (baseMap && typeof baseMap === 'object') {
    for (const [k, v] of Object.entries(baseMap)) add(k, v);
  }
  if (deltaMap && typeof deltaMap === 'object') {
    for (const [k, v] of Object.entries(deltaMap)) add(k, v);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function mergeAgyByModel(baseMap, deltaMap) {
  const out = {};
  const add = (rawKey, entry) => {
    if (!entry || typeof entry !== 'object') return;
    let key = sanitizeAgyClientKey(rawKey) || AGY_CLIENT_OVERFLOW_KEY;
    if (!Object.hasOwn(out, key) && key !== AGY_CLIENT_OVERFLOW_KEY) {
      const hasOverflow = Object.hasOwn(out, AGY_CLIENT_OVERFLOW_KEY);
      const distinct = Object.keys(out).length - (hasOverflow ? 1 : 0);
      if (distinct >= MAX_AGY_MODELS_PER_ACCOUNT) key = AGY_CLIENT_OVERFLOW_KEY;
    }
    const prev = Object.hasOwn(out, key) ? out[key] : null;
    const prevAt = typeof prev?.lastAt === 'number' && Number.isFinite(prev.lastAt) ? prev.lastAt : null;
    const srcAt = typeof entry?.lastAt === 'number' && Number.isFinite(entry.lastAt) ? entry.lastAt : null;
    out[key] = {
      requests: (Number(prev?.requests) || 0) + (Number(entry?.requests) || 0),
      inputTokens: (Number(prev?.inputTokens) || 0) + (Number(entry?.inputTokens) || 0),
      outputTokens: (Number(prev?.outputTokens) || 0) + (Number(entry?.outputTokens) || 0),
      lastAt: srcAt !== null && (prevAt === null || srcAt >= prevAt) ? srcAt : prevAt,
    };
  };
  if (baseMap && typeof baseMap === 'object') {
    for (const [k, v] of Object.entries(baseMap)) add(k, v);
  }
  if (deltaMap && typeof deltaMap === 'object') {
    for (const [k, v] of Object.entries(deltaMap)) add(k, v);
  }
  return out;
}

function mergeAgyClientEntry(target, source) {
  const prevLastAt = typeof target?.lastAt === 'number' && Number.isFinite(target.lastAt) ? target.lastAt : null;
  const srcLastAt = typeof source?.lastAt === 'number' && Number.isFinite(source.lastAt) ? source.lastAt : null;
  const sourceNewer = srcLastAt !== null && (prevLastAt === null || srcLastAt >= prevLastAt);
  const out = {
    requests: (Number(target?.requests) || 0) + (Number(source?.requests) || 0),
    inputTokens: (Number(target?.inputTokens) || 0) + (Number(source?.inputTokens) || 0),
    outputTokens: (Number(target?.outputTokens) || 0) + (Number(source?.outputTokens) || 0),
    lastAt: sourceNewer ? srcLastAt : prevLastAt,
  };
  const prevIp = sanitizeAgyIp(target?.lastIp);
  const srcIp = sanitizeAgyIp(source?.lastIp ?? source?.ip);
  const finalIp = sourceNewer ? (srcIp || prevIp) : (prevIp || srcIp);
  if (finalIp) out.lastIp = finalIp;

  const prevUa = sanitizeAgyUa(target?.userAgent);
  const srcUa = sanitizeAgyUa(source?.userAgent);
  const finalUa = sourceNewer ? (srcUa || prevUa) : (prevUa || srcUa);
  if (finalUa) out.userAgent = finalUa;

  const prevSource = sanitizeAgySource(target?.source);
  const srcSource = sanitizeAgySource(source?.source);
  const finalSource = sourceNewer ? (srcSource || prevSource) : (prevSource || srcSource);
  if (finalSource) out.source = finalSource;

  const prevHost = sanitizeClientHost(target?.host);
  const srcHost = sanitizeClientHost(source?.host);
  const finalHost = sourceNewer ? (srcHost || prevHost) : (prevHost || srcHost);
  if (finalHost) out.host = finalHost;

  const prevProc = sanitizeClientProcess(target?.processName);
  const srcProc = sanitizeClientProcess(source?.processName);
  const finalProc = sourceNewer ? (srcProc || prevProc) : (prevProc || srcProc);
  if (finalProc) out.processName = finalProc;

  const prevPid = sanitizeClientPid(target?.pid);
  const srcPid = sanitizeClientPid(source?.pid);
  const finalPid = sourceNewer ? (srcPid || prevPid) : (prevPid || srcPid);
  if (finalPid) out.pid = finalPid;

  const mergedSources = mergeAgySources(target?.sources, source?.sources);
  if (mergedSources) out.sources = mergedSources;

  return out;
}

function mergeAgyByClient(baseMap, deltaMap) {
  const out = {};
  const addEntry = (rawKey, entry) => {
    if (!entry || typeof entry !== 'object') return;
    let key = sanitizeAgyClientKey(rawKey) || AGY_CLIENT_OVERFLOW_KEY;
    if (!Object.hasOwn(out, key) && key !== AGY_CLIENT_OVERFLOW_KEY) {
      const hasOverflow = Object.hasOwn(out, AGY_CLIENT_OVERFLOW_KEY);
      const distinct = Object.keys(out).length - (hasOverflow ? 1 : 0);
      if (distinct >= MAX_AGY_CLIENTS_PER_ACCOUNT) key = AGY_CLIENT_OVERFLOW_KEY;
    }
    out[key] = mergeAgyClientEntry(Object.hasOwn(out, key) ? out[key] : null, entry);
  };
  if (baseMap && typeof baseMap === 'object') {
    for (const [k, v] of Object.entries(baseMap)) addEntry(k, v);
  }
  if (deltaMap && typeof deltaMap === 'object') {
    for (const [k, v] of Object.entries(deltaMap)) addEntry(k, v);
  }
  return out;
}

function mergeAgyStats(oldStats, pending) {
  const old = oldStats && typeof oldStats === 'object' ? oldStats : {};
  const pend = pending && typeof pending === 'object' ? pending : null;
  const merged = {
    requests: (Number(old.requests) || 0) + (Number(pend?.requests) || 0),
    inputTokens: (Number(old.inputTokens) || 0) + (Number(pend?.inputTokens) || 0),
    outputTokens: (Number(old.outputTokens) || 0) + (Number(pend?.outputTokens) || 0),
    lastAt: pend?.lastAt ?? old.lastAt ?? null,
  };
  const cachedTokens = (Number(old.cachedTokens) || 0) + (Number(pend?.cachedTokens) || 0);
  if (cachedTokens > 0) merged.cachedTokens = cachedTokens;
  const hasOldClients = old.byClient && typeof old.byClient === 'object' && Object.keys(old.byClient).length > 0;
  const hasPendClients = pend?.byClient && typeof pend.byClient === 'object' && Object.keys(pend.byClient).length > 0;
  if (hasOldClients || hasPendClients) {
    const byClient = mergeAgyByClient(hasOldClients ? old.byClient : null, hasPendClients ? pend.byClient : null);
    if (Object.keys(byClient).length > 0) merged.byClient = byClient;
  }
  const hasOldModels = old.byModel && typeof old.byModel === 'object' && Object.keys(old.byModel).length > 0;
  const hasPendModels = pend?.byModel && typeof pend.byModel === 'object' && Object.keys(pend.byModel).length > 0;
  if (hasOldModels || hasPendModels) {
    const byModel = mergeAgyByModel(hasOldModels ? old.byModel : null, hasPendModels ? pend.byModel : null);
    if (Object.keys(byModel).length > 0) merged.byModel = byModel;
  }
  return merged;
}

export const TOKEN_FILE = 'antigravity-oauth-token';
// Relative to HOME. (~/.gemini/jetski-standalone-oauth-token has the same
// format but belongs to the IDE; the CLI does not read it.)
export const TOKEN_PATH = ['.gemini', 'antigravity-cli', TOKEN_FILE];
const LOGIN_WINDOW_MS = 58_000; // AGY gives up after 60 s
const SUBMIT_WAIT_MS = 30_000;
const MAX_LOGINS = 2;
const DEFAULT_COOLDOWN_S = 900;
const MIN_COOLDOWN_S = 60;
const MAX_COOLDOWN_S = 7 * 24 * 3600;
// Google authorization codes are URL-safe; anything else is refused before it
// reaches AGY's terminal.
const CODE_RE = /^[A-Za-z0-9/_.~%-]{10,512}$/;

export function getAgyAccountsPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.agy-accounts.json') : cfg + '.agy-accounts';
}

function jwtPayload(token) {
  if (typeof token !== 'string') return {};
  const part = token.split('.')[1];
  if (!part) return {};
  try {
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

/** Validate an AGY token file and return its identity, or throw. */
export function parseAgyToken(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!data || typeof data !== 'object' || !data.token || typeof data.token !== 'object') {
    throw new Error('not an AGY token file');
  }
  if (typeof data.token.refresh_token !== 'string' || !data.token.refresh_token) {
    throw new Error('AGY token has no refresh token');
  }
  const claims = jwtPayload(data.id_token);
  const claimEmail = typeof claims?.email === 'string' ? claims.email.trim().toLowerCase() : '';
  // AGY 1.4.6 remembers the identity separately and may omit the original JWT.
  const rememberedEmail = typeof data.id_token_email === 'string' ? data.id_token_email.trim().toLowerCase() : '';
  if (claimEmail && rememberedEmail && claimEmail !== rememberedEmail) throw new Error('AGY token identity mismatch');
  const email = claimEmail || rememberedEmail;
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('AGY token has no valid e-mail in id_token or id_token_email');
  return { data, email, sub: typeof claims?.sub === 'string' ? claims.sub : null };
}

export function accountIdFor(email, sub) {
  return 'agy-' + createHash('sha256').update(sub || email).digest('hex').slice(0, 12);
}

function clampCooldown(seconds) {
  const s = Number(seconds);
  const value = Number.isFinite(s) && s > 0 ? s : DEFAULT_COOLDOWN_S;
  return Math.min(MAX_COOLDOWN_S, Math.max(MIN_COOLDOWN_S, value));
}

export function normalizeAgySubscription(tier) {
  if (!tier || typeof tier !== 'object') return null;
  const id = typeof tier.id === 'string' ? tier.id.trim().slice(0, 100) : '';
  const name = typeof tier.name === 'string' ? tier.name.trim().slice(0, 100) : '';
  return id || name ? { id: id || null, name: name || id } : null;
}

const KNOWN_AGY_TIER_NAMES = {
  'g1-ultra-tier': 'Google AI Ultra',
  'g1-pro-tier': 'Google AI Pro',
  'g1-plus-tier': 'Google AI Plus',
  'free-tier': 'Google AI Free',
};
const KNOWN_AGY_LABEL_NAMES = {
  ultra: 'Google AI Ultra',
  pro: 'Google AI Pro',
  plus: 'Google AI Plus',
  free: 'Google AI Free',
};

// loadCodeAssist reports the same name for both Ultra tiers.
// Observed on both plans: https://github.com/farion1231/cc-switch/pull/9319
const AGY_ULTRA_PLAN_NAMES = new Map([
  ['g1-ultra-lite-tier', 'Google AI Ultra 5x'],
  ['g1-ultra-tier', 'Google AI Ultra 20x'],
]);

function publicAgySubscription(subscription) {
  const tier = normalizeAgySubscription(subscription);
  return tier ? {
    ...tier,
    name: AGY_ULTRA_PLAN_NAMES.get(tier.id) ?? tier.name,
    updatedAt: subscription.updatedAt || null,
  } : null;
}

function publicAgyDiagnostics(diagnostics) {
  const telemetry = diagnostics?.telemetry;
  const plan = telemetry?.plan;
  const name = AGY_ULTRA_PLAN_NAMES.get(plan?.data?.tierId);
  if (!name) return diagnostics || null;
  return { ...diagnostics, telemetry: { ...telemetry, plan: { ...plan, data: { ...plan.data, name } } } };
}

function subscriptionFromPlan(planData, existingSub) {
  if (!planData || typeof planData !== 'object') return null;
  const id = typeof planData.tierId === 'string' && planData.tierId.trim() ? planData.tierId.trim() : null;
  const name = (typeof planData.name === 'string' && planData.name.trim())
    || (id && existingSub?.id === id && typeof existingSub?.name === 'string' && existingSub.name.trim())
    || (id && KNOWN_AGY_TIER_NAMES[id])
    || (typeof planData.label === 'string' && KNOWN_AGY_LABEL_NAMES[planData.label])
    || id;
  return normalizeAgySubscription({ id, name });
}

export const AGY_TIER_ROUTING_MODES = Object.freeze(['list_order', 'preserve_ultra']);

export function normalizeAgyTierRouting(mode) {
  if (typeof mode !== 'string') return null;
  const clean = mode.trim().toLowerCase();
  return AGY_TIER_ROUTING_MODES.includes(clean) ? clean : null;
}

const AGY_TIER_BY_ID = Object.freeze({
  'g1-ultra-tier': 'ultra',
  'g1-pro-tier': 'pro',
  'g1-plus-tier': 'plus',
  'free-tier': 'free',
});

export function classifyAgyAccountTier(account) {
  if (!account || typeof account !== 'object') return 'unknown';
  const planData = account.diagnostics?.telemetry?.plan?.data;
  const subId = typeof account.subscription?.id === 'string' ? account.subscription.id.trim().toLowerCase() : '';
  if (subId && Object.hasOwn(AGY_TIER_BY_ID, subId)) return AGY_TIER_BY_ID[subId];
  const diagId = typeof planData?.tierId === 'string' ? planData.tierId.trim().toLowerCase() : '';
  if (diagId && Object.hasOwn(AGY_TIER_BY_ID, diagId)) return AGY_TIER_BY_ID[diagId];
  const label = typeof planData?.label === 'string' ? planData.label.trim().toLowerCase() : '';
  if (label === 'ultra' || label === 'pro' || label === 'plus' || label === 'free') return label;
  const name = [account.subscription?.name, planData?.name].filter(s => typeof s === 'string').join(' ');
  if (/\bultra\b/i.test(name)) return 'ultra';
  if (/\bpro\b/i.test(name)) return 'pro';
  if (/\b(?:plus|starter)\b/i.test(name)) return 'plus';
  if (/\bfree\b/i.test(name)) return 'free';
  return 'unknown';
}

export function classifyAgyModelWeight(model) {
  if (typeof model !== 'string' || !model.trim()) return 'standard';
  const clean = model.trim().toLowerCase();
  if (/(?:^|[-_.:/])(flash|lite|mini|nano|haiku|low)(?:$|[-_.:/0-9])/.test(clean)) return 'light';
  if (/(?:^|[-_.:/])(high|opus|max|thinking|pro|neon|argon|carbon)(?:$|[-_.:/0-9])/.test(clean)) return 'heavy';
  return 'standard';
}

const AGY_TIER_RANK_LIGHT = Object.freeze({ plus: 0, free: 1, unknown: 2, pro: 3, ultra: 4 });
const AGY_TIER_RANK_HEAVY = Object.freeze({ ultra: 0, pro: 1, unknown: 2, plus: 3, free: 4 });

function agyTierPriority(account, mode, model) {
  if (mode !== 'preserve_ultra' || !model) return 0;
  const weight = classifyAgyModelWeight(model);
  if (weight === 'standard') return 0;
  const tier = classifyAgyAccountTier(account);
  return weight === 'light'
    ? (AGY_TIER_RANK_LIGHT[tier] ?? 2)
    : (AGY_TIER_RANK_HEAVY[tier] ?? 2);
}

const AGY_LIVE_VERIFY_ACTIVE = new WeakSet();
const AGY_DIAG_RESTRICTED = new Set(['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation']);

function isEligibleForLiveVerify(account) {
  if (!account || account.enabled === false) return false;
  if (account.health?.requiresReview) return false;
  if (account.quotaUntil) return false;
  const st = account.diagnostics?.routingStatus || account.diagnostics?.status;
  return !AGY_DIAG_RESTRICTED.has(st);
}

function isAgyTosBanned(account) {
  if (!account || typeof account !== 'object') return false;
  if (account.health?.reason === 'tos_violation') return true;
  const diagStatus = account.diagnostics?.routingStatus || account.diagnostics?.status;
  return diagStatus === 'tos_violation';
}

function agyQuotaSnapshot(account) {
  const telemetry = account?.diagnostics?.telemetry;
  if (!telemetry || typeof telemetry !== 'object') return null;
  const sources = [telemetry.cliQuota, telemetry.quotaSummary];
  let u5 = null;
  let r5 = null;
  let u7 = null;
  let r7 = null;
  for (const src of sources) {
    if (!src || src.stale || !Array.isArray(src.data) || !src.data.length) continue;
    for (const b of src.data) {
      if (!b || typeof b.remainingFraction !== 'number' || !Number.isFinite(b.remainingFraction)) continue;
      const id = String(b.id || b.modelId || '').toLowerCase();
      const util = Math.max(0, Math.min(1, 1 - b.remainingFraction));
      const resetAt = typeof b.resetAt === 'number' && Number.isFinite(b.resetAt) ? b.resetAt : null;
      if (id.includes('5h')) {
        if (u5 === null || util > u5) { u5 = util; r5 = resetAt; }
      } else if (id.includes('week') || id.includes('7d')) {
        if (u7 === null || util > u7) { u7 = util; r7 = resetAt; }
      }
    }
  }
  if (u5 === null && u7 === null) return null;
  return { quota: { unified5h: u5, unified5hReset: r5, unified7d: u7, unified7dReset: r7 } };
}

export class AgyAccountStore {
  constructor(path = getAgyAccountsPath(), now = () => Date.now(), { encryptionKeyPath = null, quotaGroups = {}, tierRouting = null, quotaPacing = null, eventFlushMs = 500 } = {}) {
    this.path = path;
    this.now = now;
    this.encryptionKeyPath = encryptionKeyPath;
    this.defaultTierRouting = normalizeAgyTierRouting(tierRouting) || 'list_order';
    this.quotaPacing = normalizeQuotaPacingConfig(quotaPacing);
    this.quotaGroups = Object.fromEntries(Object.entries(quotaGroups || {}).filter(([k, v]) => /^[a-zA-Z0-9._:-]{1,100}$/.test(k) && typeof v === 'string' && /^[a-zA-Z0-9._:-]{1,100}$/.test(v)));
    this.stations = new Map(); // client name -> { accountId, at }
    this.burnTracker = new AccountBurnTracker({ now: this.now });
    this.pendingStats = new Map();
    this.pendingEvents = [];
    this._pendingEventSeq = 0;
    this.lastStatsSaveAt = 0;
    this.statsSaveTimer = null;
    this.eventsSaveTimer = null;
    this.eventFlushMs = Number.isFinite(eventFlushMs) ? Math.max(10, eventFlushMs) : 500;
    this._asyncFlushChain = Promise.resolve();
    this.data = this._load();
    if (encryptionKeyPath) this._transaction(() => this._save());
    for (const method of ['upsert', 'remove', 'removeBanned', 'setEnabled', 'rename', 'markSeeded', 'pin', 'reorder', 'setTierRouting', 'clearQuota', 'markQuota', 'setUsage', 'setSubscription', 'markFailure', 'clearHealth']) {
      if (typeof this[method] !== 'function') continue;
      const original = this[method].bind(this);
      this[method] = (...args) => this._transaction(() => original(...args));
    }
  }

  setQuotaPacing(cfg) {
    this.quotaPacing = normalizeQuotaPacingConfig(cfg);
    return { ...this.quotaPacing };
  }

  _normalizeLoadedData(data, { pendingStats = this.pendingStats, pendingEvents = this.pendingEvents } = {}) {
    if (data === undefined) {
      const events = pendingEvents?.length ? this._safeEvents(pendingEvents.map((item) => item.event)) : [];
      return { pinned: null, tierRouting: this.defaultTierRouting, accounts: [], events, batches: [], changes: [] };
    }
    if (!data || !Array.isArray(data.accounts) || data.accounts.length > 1000) throw new Error('Invalid AGY account storage');
    const ids = new Set();
    for (const a of data.accounts) {
      if (!a || typeof a.id !== 'string' || !/^agy-[a-f0-9]{12}$/.test(a.id) || ids.has(a.id) || parseAgyToken(a.token).email !== a.email) throw new Error('Invalid AGY stored account');
      const healthReason = a.health?.reason;
      const appealUrl = safeAgyLink(a.health?.appealUrl, true);
      const validationUrl = safeAgyLink(a.health?.validationUrl, false);
      a.health = a.health && AGY_HEALTH_REASONS.includes(healthReason)
        ? {
            reason: healthReason,
            failures: Math.max(1, Math.min(6, Number(a.health.failures) || 1)),
            until: Number.isFinite(a.health.until) ? a.health.until : null,
            requiresReview: AGY_REVIEW_REASONS.includes(healthReason),
            ...(appealUrl ? { appealUrl } : {}),
            ...(validationUrl ? { validationUrl } : {}),
          }
        : null;
      a.modelQuotas = Object.fromEntries(Object.entries(a.modelQuotas || {}).filter(([k, v]) => /^[a-zA-Z0-9._:-]{1,100}$/.test(k) && Number.isFinite(v) && v > this.now()).slice(-100));
      const pending = pendingStats?.get(a.id);
      if (pending) {
        a.stats = mergeAgyStats(a.stats, pending);
      } else if (
        (a.stats?.byClient && typeof a.stats.byClient === 'object') ||
        (a.stats?.byModel && typeof a.stats.byModel === 'object')
      ) {
        a.stats = mergeAgyStats(a.stats, null);
      }
      ids.add(a.id);
    }
    const mergedEvents = pendingEvents?.length
      ? [...(Array.isArray(data.events) ? data.events : []), ...pendingEvents.map((item) => item.event)]
      : data.events;
    return {
      pinned: data.pinned || null,
      tierRouting: normalizeAgyTierRouting(data.tierRouting) || this.defaultTierRouting,
      accounts: data.accounts,
      events: this._safeEvents(mergedEvents),
      batches: (Array.isArray(data.batches) ? data.batches : []).slice(-20),
      changes: (Array.isArray(data.changes) ? data.changes : []).slice(-100),
    };
  }

  _load() {
    const data = readAgyStorage(this.path, this.encryptionKeyPath);
    return this._normalizeLoadedData(data);
  }

  _save() {
    writeAgyStorage(this.path, this.data, this.encryptionKeyPath);
    this.pendingStats?.clear();
    if (this.pendingEvents) this.pendingEvents = [];
  }

  _statFingerprintSync(filePath) {
    try {
      const st = statSync(filePath);
      return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async _statFingerprintAsync(filePath) {
    try {
      const st = await stat(filePath);
      return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  _sameFingerprint(a, b) {
    if (a === null || b === null) return a === b;
    return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
  }

  _applyPendingToCommitted(committedData) {
    if (this.pendingStats?.size) {
      for (const a of committedData.accounts) {
        const pending = this.pendingStats.get(a.id);
        if (!pending) continue;
        a.stats = mergeAgyStats(a.stats, pending);
      }
    }
    if (this.pendingEvents?.length) {
      committedData.events = this._safeEvents([
        ...(committedData.events || []),
        ...this.pendingEvents.map((item) => item.event),
      ]);
    }
    return committedData;
  }

  _enqueueAsyncFlush() {
    const next = this._asyncFlushChain.then(
      () => this._flushDeferredAsync(),
      () => this._flushDeferredAsync(),
    );
    this._asyncFlushChain = next.catch(() => {});
    return next;
  }

  _scheduleAsyncFlush() {
    return this._enqueueAsyncFlush().catch((err) => {
      console.warn('[AgentLB] AGY stats save failed:', err?.code || 'error');
    });
  }

  async _flushDeferredAsync() {
    const MAX_ATTEMPTS = 5;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      // Freshly snapshot on every retry so concurrent _transaction() flushes are never double-counted.
      const statsSnap = new Map();
      for (const [id, delta] of this.pendingStats) {
        const snapEntry = { ...delta };
        if (delta.byClient && typeof delta.byClient === 'object') {
          snapEntry.byClient = Object.fromEntries(
            Object.entries(delta.byClient).map(([k, v]) => {
              const copy = { ...v };
              if (v?.sources && typeof v.sources === 'object') {
                copy.sources = Object.fromEntries(
                  Object.entries(v.sources).map(([sk, sv]) => [sk, { ...sv }]),
                );
              }
              return [k, copy];
            }),
          );
        }
        if (delta.byModel && typeof delta.byModel === 'object') {
          snapEntry.byModel = Object.fromEntries(
            Object.entries(delta.byModel).map(([k, v]) => [k, { ...v }]),
          );
        }
        statsSnap.set(id, snapEntry);
      }
      const eventsSnap = this.pendingEvents.slice();
      const flushedMaxSeq = eventsSnap.length ? eventsSnap[eventsSnap.length - 1].seq : 0;
      if (statsSnap.size === 0 && eventsSnap.length === 0) return false;

      // Phase (a): Async prepare completely outside .lock (zero lock held across await).
      const preFp = await this._statFingerprintAsync(this.path);
      const rawDisk = await readAgyStorageAsync(this.path, this.encryptionKeyPath);
      const diskData = this._normalizeLoadedData(rawDisk, {
        pendingStats: statsSnap,
        pendingEvents: eventsSnap,
      });
      const { tmpPath, dirPath } = await prepareAgyStorageWriteAsync(
        this.path,
        diskData,
        this.encryptionKeyPath,
      );

      // Phase (b): Microsecond synchronous commit inside _lock('.lock') (zero fsyncSync, zero await).
      let committed = false;
      let retryWait = false;
      const release = this._lock('.lock');
      if (!release) {
        retryWait = true;
      } else {
        try {
          const postFp = this._statFingerprintSync(this.path);
          if (this._sameFingerprint(preFp, postFp)) {
            renameSync(tmpPath, this.path);
            for (const [id, flushed] of statsSnap) {
              const cur = this.pendingStats.get(id);
              if (!cur) continue;
              cur.requests -= flushed.requests;
              cur.inputTokens -= flushed.inputTokens;
              cur.outputTokens -= flushed.outputTokens;
              if (flushed.cachedTokens) {
                cur.cachedTokens = (Number(cur.cachedTokens) || 0) - (Number(flushed.cachedTokens) || 0);
                if (cur.cachedTokens <= 0) delete cur.cachedTokens;
              }
              if (flushed.byClient && cur.byClient) {
                for (const [clientKey, fc] of Object.entries(flushed.byClient)) {
                  const cc = cur.byClient[clientKey];
                  if (!cc) continue;
                  cc.requests -= fc.requests;
                  cc.inputTokens -= fc.inputTokens;
                  cc.outputTokens -= fc.outputTokens;
                  if (fc.sources && cc.sources) {
                    for (const [sk, fs] of Object.entries(fc.sources)) {
                      const cs = cc.sources[sk];
                      if (!cs) continue;
                      cs.requests -= fs.requests;
                      cs.tokens -= fs.tokens;
                      if (cs.requests <= 0 && cs.tokens <= 0) delete cc.sources[sk];
                    }
                    if (Object.keys(cc.sources).length === 0) delete cc.sources;
                  }
                  if (cc.requests <= 0 && cc.inputTokens <= 0 && cc.outputTokens <= 0 && (!cc.sources || Object.keys(cc.sources).length === 0)) {
                    delete cur.byClient[clientKey];
                  }
                }
                if (Object.keys(cur.byClient).length === 0) delete cur.byClient;
              }
              if (flushed.byModel && cur.byModel) {
                for (const [modelKey, fm] of Object.entries(flushed.byModel)) {
                  const cm = cur.byModel[modelKey];
                  if (!cm) continue;
                  cm.requests -= fm.requests;
                  cm.inputTokens -= fm.inputTokens;
                  cm.outputTokens -= fm.outputTokens;
                  if (cm.requests <= 0 && cm.inputTokens <= 0 && cm.outputTokens <= 0) {
                    delete cur.byModel[modelKey];
                  }
                }
                if (Object.keys(cur.byModel).length === 0) delete cur.byModel;
              }
              const hasClients = Boolean(cur.byClient && Object.keys(cur.byClient).length > 0);
              const hasModels = Boolean(cur.byModel && Object.keys(cur.byModel).length > 0);
              if (cur.requests <= 0 && cur.inputTokens <= 0 && cur.outputTokens <= 0 && !(Number(cur.cachedTokens) > 0) && !hasClients && !hasModels) {
                this.pendingStats.delete(id);
              }
            }
            if (flushedMaxSeq > 0) {
              this.pendingEvents = this.pendingEvents.filter((item) => item.seq > flushedMaxSeq);
            }
            this.data = this._applyPendingToCommitted(diskData);
            this.lastStatsSaveAt = this.now();
            committed = true;
          }
        } finally {
          release();
        }
      }

      if (committed) {
        // Phase (c): Post-commit best-effort async dir sync outside .lock.
        await syncAgyDirAsync(dirPath);
        return true;
      }

      await unlink(tmpPath).catch(() => {});
      if (retryWait) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 10);
          timer.unref?.();
        });
      }
    }
    throw new Error('AGY account storage busy; retry later');
  }

  async flush() {
    if (this.statsSaveTimer) {
      clearTimeout(this.statsSaveTimer);
      this.statsSaveTimer = null;
    }
    if (this.eventsSaveTimer) {
      clearTimeout(this.eventsSaveTimer);
      this.eventsSaveTimer = null;
    }
    await this._asyncFlushChain;
    while (this.pendingStats.size > 0 || this.pendingEvents.length > 0) {
      await this._enqueueAsyncFlush();
    }
  }

  _safeEvents(events) {
    return (Array.isArray(events) ? events : []).slice(-100).map(e => {
      const row = {};
      for (const k of ['accountId', 'client', 'model', 'outcome']) {
        if (typeof e?.[k] === 'string' && /^[a-zA-Z0-9@._:() -]{1,100}$/.test(e[k])) row[k] = e[k];
      }
      for (const k of ['at', 'durationMs', 'status', 'retryAt', 'inputTokens', 'outputTokens', 'cachedTokens']) {
        if (typeof e?.[k] === 'number' && Number.isFinite(e[k]) && e[k] >= 0) row[k] = e[k];
      }
      const ip = sanitizeAgyIp(e?.ip);
      if (ip) row.ip = ip;
      const userAgent = sanitizeAgyUa(e?.userAgent);
      if (userAgent) row.userAgent = userAgent;
      const source = sanitizeAgySource(e?.source);
      if (source) row.source = source;
      const host = sanitizeClientHost(e?.host);
      if (host) row.host = host;
      const processName = sanitizeClientProcess(e?.processName);
      if (processName) row.processName = processName;
      const pid = sanitizeClientPid(e?.pid);
      if (pid) row.pid = pid;
      if (typeof e?.summary === 'string' && e.summary.trim()) {
        const summary = safeLine(e.summary, 80);
        if (summary) row.summary = summary;
      }
      return row;
    });
  }

  recordEvent(event, { defer = false } = {}) {
    const [safe] = this._safeEvents([{ ...event, at: this.now() }]);
    if (!defer) {
      return this._transaction(() => {
        this.data.events = this._safeEvents([...(this.data.events || []), safe]);
        this._save();
      });
    }
    this.data.events = [...(this.data.events || []), safe].slice(-100);
    this.pendingEvents.push({ seq: ++this._pendingEventSeq, event: safe });
    if (this.pendingEvents.length > 100) {
      this.pendingEvents = this.pendingEvents.slice(-100);
    }
    if (!this.eventsSaveTimer) {
      this.eventsSaveTimer = setTimeout(() => {
        this.eventsSaveTimer = null;
        this._scheduleAsyncFlush();
      }, this.eventFlushMs);
      this.eventsSaveTimer.unref?.();
    }
  }

  quotaKey(model) {
    return Object.hasOwn(this.quotaGroups, model) ? this.quotaGroups[model] : model;
  }

  markFailure(id, reason, seconds = 60, meta = null) {
    const a = this._find(id);
    if (!a || !AGY_HEALTH_REASONS.includes(reason)) return;
    const failures = Math.min(6, (a.health?.failures || 0) + 1);
    const until = AGY_REVIEW_REASONS.includes(reason) ? null : this.now() + Math.max(seconds, Math.min(900, 30 * 2 ** (failures - 1))) * 1000;
    const appealUrl = safeAgyLink(meta?.appealUrl, true);
    const validationUrl = safeAgyLink(meta?.validationUrl, false);
    a.health = {
      reason,
      failures,
      until,
      requiresReview: until === null,
      ...(appealUrl ? { appealUrl } : {}),
      ...(validationUrl ? { validationUrl } : {}),
    };
    this._save();
  }

  recordSuccess(id) {
    const cached = this._find(id);
    if (!cached || cached.health == null) return false;
    return this._transaction(() => {
      const a = this._find(id);
      if (!a || a.health == null) return false;
      a.health = null;
      this._save();
      return true;
    });
  }

  clearHealth(id) {
    const a = this._find(id);
    if (!a) return false;
    a.health = null;
    this._save();
    return true;
  }

  _claimLock(path) {
    const temp = path + '.' + randomBytes(12).toString('hex') + '.owner';
    try {
      writeFileSync(temp, JSON.stringify({ pid: process.pid, at: this.now() }), { flag: 'wx', mode: 0o600 });
      // Publish a fully written owner atomically, never an empty lock file.
      linkSync(temp, path);
    } finally { try { unlinkSync(temp); } catch { /* retain acquisition error */ } }
  }

  _lock(suffix) {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const path = this.path + suffix;
    try { this._claimLock(path); }
    catch (err) {
      if (err.code === 'EEXIST') {
        // Recovery is itself exclusive. Never steal from a live/unknown owner.
        let guard;
        try {
          this._claimLock(path + '.recovery');
          guard = true;
          const owner = JSON.parse(readFileSync(path, 'utf8'));
          if (Number.isSafeInteger(owner.pid) && owner.pid > 0) {
            try { process.kill(owner.pid, 0); }
            catch (e) { if (e.code === 'ESRCH') unlinkSync(path); }
          }
        } catch { /* another recovery or unknown owner: refuse */ }
        finally {
          if (guard) unlinkSync(path + '.recovery');
        }
        try { this._claimLock(path); }
        catch { return null; }
      } else {
        throw new Error('AGY storage lock unavailable');
      }
    }
    return () => unlinkSync(path);
  }

  _transaction(fn) {
    const release = this._lock('.lock');
    if (!release) throw new Error('AGY account storage busy; retry later');
    try {
      this.data = this._load();
      this.inTransaction = true;
      return fn();
    } finally { this.inTransaction = false; release(); }
  }

  snapshot(id) {
    this.data = this._load();
    const a = this._find(id);
    return a ? { id, token: structuredClone(a.token), version: this._version(a) } : null;
  }

  /** Resolve an AGY account by id, email, or display name and return exportable credentials. */
  exportAccount(target) {
    if (typeof target !== 'string') return null;
    const needle = target.trim();
    if (!needle) return null;
    this.data = this._load();
    let a = this._find(needle);
    if (!a) {
      const lower = needle.toLowerCase();
      const byEmail = this.data.accounts.filter((x) => typeof x.email === 'string' && x.email.toLowerCase() === lower);
      if (byEmail.length === 1) a = byEmail[0];
      else if (byEmail.length > 1) return { ambiguous: true };
    }
    if (!a) {
      const lower = needle.toLowerCase();
      const byName = this.data.accounts.filter((x) => typeof x.name === 'string' && x.name.toLowerCase() === lower);
      if (byName.length === 1) a = byName[0];
      else if (byName.length > 1) return { ambiguous: true };
    }
    if (!a) return null;
    const token = structuredClone(a.token);
    const refreshToken = typeof token?.token?.refresh_token === 'string' && token.token.refresh_token
      ? token.token.refresh_token
      : null;
    return {
      id: a.id,
      email: a.email,
      name: typeof a.name === 'string' ? a.name : null,
      provider: 'agy',
      refresh_token: refreshToken,
      token,
      exportedAt: new Date(this.now()).toISOString(),
    };
  }

  _version(a) {
    return createHash('sha256').update(JSON.stringify([a.token, a.tokenRevision])).digest('hex');
  }

  applyDiagnostics(id, version, result) {
    return this._transaction(() => {
      const a = this._find(id);
      if (!a || this._version(a) !== version) return false;
      const previous = a.diagnostics;
      const prevSubId = a.subscription?.id || null;
      const prevSubUpdatedAt = Number.isFinite(a.subscription?.updatedAt) ? a.subscription.updatedAt : 0;
      const telemetry = {};
      const oldPlan = previous?.telemetry?.plan?.data;
      const checkedAt = result.checkedAt || this.now();
      const rawPlanEntry = result.telemetry?.plan || null;
      const planObservedAt = Number.isFinite(rawPlanEntry?.observedAt) ? rawPlanEntry.observedAt : checkedAt;
      const planOutdatedBySub = Boolean(rawPlanEntry?.data && prevSubUpdatedAt > planObservedAt);
      const effectivePlanEntry = planOutdatedBySub ? null : rawPlanEntry;
      const newPlan = effectivePlanEntry?.data || null;
      const prevTierId = oldPlan?.tierId || prevSubId;
      const tierChanged = Boolean(prevTierId && newPlan?.tierId && prevTierId !== newPlan.tierId);
      const sameContext = (!newPlan && !result.telemetry?.models) ||
        (oldPlan && newPlan && oldPlan.projectId === newPlan.projectId && oldPlan.tierId === newPlan.tierId);
      for (const key of ['plan', 'models', 'quotaSummary']) {
        const fresh = key === 'plan' ? effectivePlanEntry : result.telemetry?.[key];
        const old = sameContext || key === 'plan' ? previous?.telemetry?.[key] : null;
        if (fresh) telemetry[key] = { ...fresh, lastSuccessAt: fresh.observedAt, lastAttemptAt: checkedAt, stale: false };
        else if (old) {
          const keepFreshPlan = key === 'plan' && planOutdatedBySub && old.stale === false;
          telemetry[key] = { ...old, lastAttemptAt: checkedAt, stale: keepFreshPlan ? false : true };
        }
      }
      const restrictions = ['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation'];
      // CLI quota readings are display telemetry. Keep them through polls in the same context.
      const previousCliQuota = !tierChanged && (!newPlan || sameContext) ? previous?.telemetry?.cliQuota : null;
      const staleCliContext = planOutdatedBySub &&
        (rawPlanEntry.data.tierId !== (oldPlan?.tierId || prevSubId) || (rawPlanEntry.data.projectId ?? null) !== (oldPlan?.projectId ?? null));
      const cliQuota = (staleCliContext ? null : result.telemetry?.cliQuota) || previousCliQuota;
      if (cliQuota && !restrictions.includes(result.status)) telemetry.cliQuota = cliQuota;
      const routingStatus = result.status === 'available' || restrictions.includes(result.status)
        ? result.status : previous?.routingStatus || previous?.status || result.status;
      a.diagnostics = { ...result, routingStatus, telemetry };
      if (result.status === 'available' && a.health
        && a.health.reason !== 'tos_violation' && a.health.reason !== 'validation_required') {
        a.health = null;
      }
      if (newPlan) {
        const syncedTier = subscriptionFromPlan(newPlan, a.subscription);
        if (syncedTier) a.subscription = { ...syncedTier, updatedAt: planObservedAt };
      }
      if (tierChanged) {
        if (a.usage && (!a.usage.updatedAt || a.usage.updatedAt <= planObservedAt)) a.usage = null;
        if (result.status === 'available') {
          a.quotaUntil = null;
          a.quotaSetAt = null;
          a.quotaMessage = null;
          a.modelQuotas = {};
        }
      }
      // A station blocks the whole account from one error; a later check showing every
      // window with quota left proves the block is stale. Any empty window keeps it.
      const summary = result.telemetry?.quotaSummary;
      if (a.quotaUntil > this.now() && Array.isArray(summary?.data) && summary.data.length
        && summary.data.every(m => m.remainingFraction > 0) && summary.observedAt > (a.quotaSetAt || 0)) {
        a.quotaUntil = null;
        a.quotaSetAt = null;
        a.quotaMessage = null;
      }
      a.nextCheckAt = result.nextCheckAt || null;
      a.failures = result.failures || 0;
      if (previous?.status !== result.status) {
        this.data.changes.push({ accountId: id, at: result.checkedAt, from: previous?.status || null, to: result.status });
        this.data.changes = this.data.changes.slice(-100);
      }
      this._save();
      return true;
    });
  }

  beginBatch(source) {
    const release = this._lock('.checks.lock');
    if (!release) return null;
    try {
      const batch = this._transaction(() => {
        for (const b of this.data.batches) if (b.status === 'running') { b.status = 'interrupted'; b.finishedAt = this.now(); }
        const b = { id: randomBytes(12).toString('hex'), source, startedAt: this.now(), status: 'running' };
        this.data.batches.push(b);
        this.data.batches = this.data.batches.slice(-20);
        this._save();
        return b;
      });
      this.batchRelease = release;
      return batch;
    } catch (err) { release(); throw err; }
  }

  finishBatch(batch, summary) {
    try {
      this._transaction(() => {
        const b = this.data.batches.find(b => b.id === batch.id);
        if (b) Object.assign(b, summary, { status: summary.error ? 'failed' : 'completed', finishedAt: this.now() });
        this._save();
      });
    } finally { this.batchRelease?.(); this.batchRelease = null; }
  }

  history() {
    this.data = this._load();
    return structuredClone({ batches: this.data.batches, changes: this.data.changes });
  }

  _find(id) {
    return this.data.accounts.find(a => a.id === id) || null;
  }

  /** One storage read for catalog invalidation, without cloning/exposing tokens. */
  catalogAccounts() {
    this.data = this._load();
    return this.data.accounts.map(a => ({ id: a.id, enabled: a.enabled !== false,
      subscription: normalizeAgySubscription(a.subscription), credentialVersion: this._version(a) }));
  }

  /** Accounts without their tokens, in priority order, for the dashboard. */
  list({ includeCliQuota = false } = {}) {
    if (!this.inTransaction) this.data = this._load();
    const now = this.now();
    const usedBy = {};
    const activeLeases = {};
    for (const [client, s] of this.stations) {
      (usedBy[s.accountId] ||= []).push(client);
      (activeLeases[s.accountId] ||= []).push({
        client,
        at: s.at || null,
        ...(s.ip ? { ip: s.ip } : {}),
        ...(s.userAgent ? { userAgent: s.userAgent } : {}),
        ...(s.host ? { host: s.host } : {}),
        ...(s.processName ? { processName: s.processName } : {}),
        ...(s.pid ? { pid: s.pid } : {}),
      });
    }
    return this.data.accounts.map((a, index) => ({
      id: a.id,
      email: a.email,
      name: typeof a.name === 'string' ? a.name : null,
      order: index,
      enabled: a.enabled !== false,
      pinned: this.data.pinned === a.id,
      quotaUntil: a.quotaUntil && a.quotaUntil > now ? a.quotaUntil : null,
      quotaMessage: a.quotaUntil && a.quotaUntil > now ? a.quotaMessage || null : null,
      addedAt: a.addedAt || null,
      lastUsedAt: a.lastUsedAt || null,
      usage: a.usage || null,
      health: a.health ? { ...a.health } : null,
      modelQuotas: a.modelQuotas || {},
      subscription: publicAgySubscription(a.subscription),
      stats: a.stats || { requests: 0, inputTokens: 0, outputTokens: 0, lastAt: null },
      burnRate: this.burnTracker.ratesForAccount(a.id, now),
      usedBy: (usedBy[a.id] || []).sort(),
      activeLeases: (activeLeases[a.id] || []).sort((x, y) => (y.at || 0) - (x.at || 0)),
      diagnostics: publicAgyDiagnostics(includeCliQuota ? diagnosticsWithCliQuota(a.diagnostics, now) : a.diagnostics),
      nextCheckAt: a.nextCheckAt || null,
      failures: a.failures || 0,
    }));
  }

  /** Add or refresh an account from an AGY token file; returns its public view. */
  upsert(rawToken) {
    const { data, email, sub } = parseAgyToken(rawToken);
    const id = accountIdFor(email, sub);
    // New tokens may omit sub; preserve the established id and worker home.
    const byEmail = this.data.accounts.filter(a => a.email === email);
    const existing = this._find(id) || (byEmail.length === 1 ? byEmail[0] : null);
    if (!existing && byEmail.length > 1) throw new Error('AGY account identity is ambiguous');
    if (existing) {
      const previousSub = parseAgyToken(existing.token).sub;
      if (sub && previousSub && sub !== previousSub) throw new Error('AGY account subject mismatch');
      existing.token = data;
      existing.email = email;
      existing.quotaUntil = null; existing.quotaSetAt = null;
      existing.quotaMessage = null;
      existing.health = null;
      existing.modelQuotas = {};
      existing.updatedAt = this.now();
      existing.tokenRevision = randomBytes(12).toString('hex');
      delete existing.diagnostics;
      delete existing.nextCheckAt;
      delete existing.failures;
    } else {
      this.data.accounts.push({ id, email, enabled: true, token: data, addedAt: this.now() });
    }
    this._save();
    return this.list().find(a => a.id === (existing?.id || id));
  }

  remove(id) {
    const before = this.data.accounts.length;
    this.data.accounts = this.data.accounts.filter(a => a.id !== id);
    if (this.data.pinned === id) this.data.pinned = null;
    if (this.data.accounts.length === before) return false;
    this._save();
    return true;
  }

  removeBanned() {
    const removed = [];
    const kept = [];
    for (const a of this.data.accounts) {
      if (isAgyTosBanned(a)) removed.push(a.id);
      else kept.push(a);
    }
    if (!removed.length) return [];
    this.data.accounts = kept;
    if (this.data.pinned && removed.includes(this.data.pinned)) this.data.pinned = null;
    this._save();
    return removed;
  }

  tierRouting() {
    return normalizeAgyTierRouting(this.data?.tierRouting) || this.defaultTierRouting;
  }

  setTierRouting(mode) {
    const normalized = normalizeAgyTierRouting(mode);
    if (!normalized) return null;
    this.data.tierRouting = normalized;
    this._save();
    return normalized;
  }

  setEnabled(id, enabled) {
    const a = this._find(id);
    if (!a) return false;
    a.enabled = !!enabled;
    this._save();
    return true;
  }

  rename(id, name) {
    const a = this._find(id);
    if (!a || typeof name !== 'string' || name.trim().length > 100) return false;
    a.name = name.trim() || null;
    this._save();
    return true;
  }

  pin(id) {
    if (id !== null && !this._find(id)) return false;
    this.data.pinned = id;
    this._save();
    return true;
  }

  reorder(ids) {
    if (!Array.isArray(ids)) return false;
    const rank = new Map(ids.map((id, i) => [id, i]));
    this.data.accounts.sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
    this._save();
    return true;
  }

  /** Remember that the account's token was copied into its worker HOME (never listed). */
  markSeeded(id) {
    const a = this._find(id);
    if (!a) return false;
    a.seededAt = this.now();
    this._save();
    return true;
  }

  clearQuota(id) {
    const a = this._find(id);
    if (!a) return false;
    a.quotaUntil = null;
    a.quotaSetAt = null;
    a.quotaMessage = null;
    a.modelQuotas = {};
    this._save();
    return true;
  }

  markQuota(id, resetSeconds, message, model = null) {
    const a = this._find(id);
    if (!a) return false;
    const until = this.now() + clampCooldown(resetSeconds) * 1000;
    if (model) {
      const key = this.quotaKey(model);
      a.modelQuotas = Object.fromEntries(Object.entries(a.modelQuotas || {}).filter(([, value]) => value > this.now()).slice(-99));
      a.modelQuotas[key] = until;
      this._save();
      return true;
    }
    a.quotaUntil = until;
    a.quotaSetAt = this.now();
    a.quotaMessage = typeof message === 'string' ? message.slice(0, 300) : null;
    this._save();
    return true;
  }

  /**
   * Per-model quota as reported by a station (Google's fetchAvailableModels).
   * Matched by account id or e-mail; returns false for an unknown account.
   */
  setUsage(who, models, subscription) {
    const key = typeof who === 'string' ? who.trim().toLowerCase() : '';
    const a = key && this.data.accounts.find(x => x.id === who || x.email === key);
    if (!a || !Array.isArray(models)) return false;
    const seen = new Map();
    for (const m of models.slice(0, 200)) {
      const label = typeof m?.label === 'string' ? m.label.trim().slice(0, 80) : '';
      const remaining = Number(m?.remaining);
      if (!label || !Number.isFinite(remaining)) continue;
      const resetAt = Number(m.resetAt);
      const entry = {
        label,
        remaining: Math.min(1, Math.max(0, remaining)),
        resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt : null,
      };
      // Several model ids share one label: keep the most spent one.
      const prev = seen.get(label);
      if (!prev || entry.remaining < prev.remaining) seen.set(label, entry);
    }
    const now = this.now();
    a.usage = { models: [...seen.values()].slice(0, 40), updatedAt: now };
    const tier = normalizeAgySubscription(subscription);
    if (tier) {
      const prevSubId = a.subscription?.id || null;
      const prevDiagTierId = a.diagnostics?.telemetry?.plan?.data?.tierId || null;
      const tierChanged = Boolean(tier.id && ((prevSubId && prevSubId !== tier.id) || (prevDiagTierId && prevDiagTierId !== tier.id)));
      a.subscription = { ...tier, updatedAt: now };
      if (tierChanged) {
        if (a.diagnostics?.telemetry) {
          delete a.diagnostics.telemetry.plan;
          delete a.diagnostics.telemetry.models;
          delete a.diagnostics.telemetry.quotaSummary;
          delete a.diagnostics.telemetry.cliQuota;
        }
        if (a.diagnostics?.retryAt) a.diagnostics.retryAt = null;
        a.quotaUntil = null;
        a.quotaSetAt = null;
        a.quotaMessage = null;
        a.modelQuotas = {};
        a.nextCheckAt = 1;
      }
    }
    this._save();
    return true;
  }

  setSubscription(id, subscription, observedPlan = null) {
    const a = this._find(id);
    const tier = normalizeAgySubscription(subscription);
    if (!a || !tier) return false;
    const now = this.now();
    const prevSubId = a.subscription?.id || null;
    const prevDiagTierId = a.diagnostics?.telemetry?.plan?.data?.tierId || null;
    const previousProjectId = a.diagnostics?.telemetry?.plan?.data?.projectId;
    const tierChanged = Boolean(tier.id && ((prevSubId && prevSubId !== tier.id) || (prevDiagTierId && prevDiagTierId !== tier.id)));
    a.subscription = { ...tier, updatedAt: now };
    if (a.diagnostics) {
      a.diagnostics.telemetry = a.diagnostics.telemetry || {};
      if (observedPlan && typeof observedPlan === 'object') {
        a.diagnostics.telemetry.plan = {
          observedAt: now,
          lastSuccessAt: now,
          lastAttemptAt: now,
          stale: false,
          data: observedPlan,
        };
      } else if (tierChanged) {
        delete a.diagnostics.telemetry.plan;
      }
      if (tierChanged) {
        delete a.diagnostics.telemetry.models;
        delete a.diagnostics.telemetry.quotaSummary;
      }
      if (tierChanged || (observedPlan && (observedPlan.projectId ?? null) !== (previousProjectId ?? null))) {
        delete a.diagnostics.telemetry.cliQuota;
      }
    }
    if (tierChanged) {
      a.usage = null;
      a.quotaUntil = null;
      a.quotaSetAt = null;
      a.quotaMessage = null;
      a.modelQuotas = {};
      if (a.diagnostics?.retryAt) a.diagnostics.retryAt = null;
      a.nextCheckAt = 1;
    } else if (a.diagnostics?.status === 'subscription_required' && tier.id && tier.id !== 'free-tier') {
      if (a.diagnostics.retryAt) a.diagnostics.retryAt = null;
      a.nextCheckAt = 1;
    }
    this._save();
    return true;
  }

  _available(a, model = null) {
    const d = a.diagnostics;
    const restricted = ['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation'].includes(d?.routingStatus || d?.status);
    return !restricted && a.enabled !== false && !(a.quotaUntil && a.quotaUntil > this.now()) &&
      !(a.health?.requiresReview || a.health?.until > this.now()) &&
      !(model && a.modelQuotas?.[this.quotaKey(model)] > this.now());
  }

  retryAfter(model) {
    this.data = this._load();
    const waits = this.data.accounts.filter(a => a.enabled !== false && !a.health?.requiresReview).map(a => Math.max(
      a.quotaUntil || 0, a.health?.until || 0, a.modelQuotas?.[this.quotaKey(model)] || 0));
    return Math.max(1, Math.ceil((Math.min(...waits, this.now() + 3600000) - this.now()) / 1000));
  }

  /** Pick for proxy routing: pinned first, then idle sticky preference, then cool unpaced accounts, then tier-aware/reset order. */
  pick(exclude = new Set(), model = null, busy = () => 0, preferredAccountId = null) {
    this.data = this._load();
    const pinned = this.data.pinned && this._find(this.data.pinned);
    if (pinned && this._available(pinned, model) && !exclude.has(pinned.id)) return pinned;
    const preferred = preferredAccountId && this._find(preferredAccountId);
    if (preferred && this._available(preferred, model) && !exclude.has(preferred.id) && (busy(preferred.id) || 0) === 0) {
      return preferred;
    }
    const mode = this.tierRouting();
    const now = this.now();
    const pacingEnabled = Boolean(this.quotaPacing?.enabled);
    return this.data.accounts
      .map((account, index) => {
        let paceRank = 0;
        if (pacingEnabled) {
          const snap = agyQuotaSnapshot(account);
          if (snap && shouldPaceNewSession(snap, { now, ...this.quotaPacing }).pace) {
            paceRank = 1;
          }
        }
        return {
          account,
          index,
          paceRank,
          tierRank: agyTierPriority(account, mode, model),
          resetAt: Math.min(...(account.usage?.models || []).map(m => Number(m.resetAt)).filter(Number.isFinite), Infinity),
        };
      })
      .filter(x => this._available(x.account, model) && !exclude.has(x.account.id))
      .sort((a, b) => busy(a.account.id) - busy(b.account.id) || a.paceRank - b.paceRank || a.tierRank - b.tierRank || a.resetAt - b.resetAt || a.index - b.index)[0]?.account || null;
  }

  /** Persist aggregate request stats, with disk writes throttled to at most once per 10 seconds. */
  recordRequest(id, { inputTokens = 0, outputTokens = 0, cachedTokens = 0 } = {}, meta = null) {
    const account = this._find(id);
    if (!account) return false;
    const inTok = Number(inputTokens) || 0;
    const outTok = Number(outputTokens) || 0;
    const cachedTok = typeof cachedTokens !== 'boolean' && Number.isFinite(Number(cachedTokens)) && Number(cachedTokens) > 0
      ? Math.floor(Number(cachedTokens))
      : 0;
    const stats = account.stats ||= { requests: 0, inputTokens: 0, outputTokens: 0, lastAt: null };
    stats.requests++;
    stats.inputTokens += inTok;
    stats.outputTokens += outTok;
    if (cachedTok > 0) {
      stats.cachedTokens = (Number(stats.cachedTokens) || 0) + cachedTok;
    }
    stats.lastAt = this.now();
    const pending = this.pendingStats.get(id) || { requests: 0, inputTokens: 0, outputTokens: 0 };
    pending.requests++;
    pending.inputTokens += inTok;
    pending.outputTokens += outTok;
    if (cachedTok > 0) {
      pending.cachedTokens = (Number(pending.cachedTokens) || 0) + cachedTok;
    }
    pending.lastAt = stats.lastAt;
    const clientKey = meta && typeof meta === 'object' ? sanitizeAgyClientKey(meta.client) : null;
    if (clientKey) {
      const ip = sanitizeAgyIp(meta.ip);
      const userAgent = sanitizeAgyUa(meta.userAgent);
      const source = sanitizeAgySource(meta.source);
      const host = sanitizeClientHost(meta.host);
      const processName = sanitizeClientProcess(meta.processName);
      const pid = sanitizeClientPid(meta.pid);
      const srcKey = sourceBucketKey({ ip, host, processName, userAgent });
      const clientDelta = {
        [clientKey]: {
          requests: 1,
          inputTokens: inTok,
          outputTokens: outTok,
          lastAt: stats.lastAt,
          lastIp: ip,
          userAgent,
          source,
          host,
          processName,
          pid,
          ...(srcKey ? {
            sources: {
              [srcKey]: {
                requests: 1,
                tokens: inTok + outTok,
                lastAt: stats.lastAt,
                ip,
                host,
                processName,
                pid,
                userAgent,
              },
            },
          } : {}),
        },
      };
      stats.byClient = mergeAgyByClient(stats.byClient, clientDelta);
      pending.byClient = mergeAgyByClient(pending.byClient, clientDelta);
      this.burnTracker.record(id, clientKey, { requests: 1, tokens: inTok + outTok });
    }
    const modelKey = meta && typeof meta === 'object' ? sanitizeAgyClientKey(meta.model) : null;
    if (modelKey) {
      const modelDelta = {
        [modelKey]: {
          requests: 1,
          inputTokens: inTok,
          outputTokens: outTok,
          lastAt: stats.lastAt,
        },
      };
      stats.byModel = mergeAgyByModel(stats.byModel, modelDelta);
      pending.byModel = mergeAgyByModel(pending.byModel, modelDelta);
    }
    this.pendingStats.set(id, pending);
    const saveSync = () => {
      this._transaction(() => this._save());
      this.lastStatsSaveAt = this.now();
    };
    const elapsed = stats.lastAt - this.lastStatsSaveAt;
    if (elapsed >= 10_000) {
      if (Object.hasOwn(this, '_save')) saveSync();
      else {
        this.lastStatsSaveAt = stats.lastAt;
        this._scheduleAsyncFlush();
      }
    } else if (!this.statsSaveTimer) {
      this.statsSaveTimer = setTimeout(() => {
        this.statsSaveTimer = null;
        if (Object.hasOwn(this, '_save')) {
          try { saveSync(); }
          catch (err) { console.warn('[AgentLB] AGY stats save failed:', err?.code || 'error'); }
        } else {
          this._scheduleAsyncFlush();
        }
      }, 10_000 - elapsed);
      this.statsSaveTimer.unref?.();
    }
    return true;
  }

  /** True when the account has an active per-model block or a fresh measured 0% Gemini window. */
  _hasExhaustedGeminiQuota(a) {
    const now = this.now();
    if (Object.values(a.modelQuotas || {}).some(until => Number.isFinite(until) && until > now)) return true;
    const groups = buildAgyQuotaGroups({ ...a, diagnostics: diagnosticsWithCliQuota(a.diagnostics, now) }, now);
    const gemini = groups?.find(g => g.id === 'gemini');
    return Boolean(gemini?.readings?.some(r => !r.stale && r.remaining === 0 && (!r.resetAt || r.resetAt > now)));
  }

  /** The account a station should use: pinned, else its current one, else the first free.
   *  Accounts with active modelQuotas or measured 0% Gemini windows are deprioritized in
   *  favor of healthy accounts, with fallback if every enabled account is partially blocked. */
  select(current = null) {
    this.data = this._load();
    const ready = a => this._available(a) && !this._hasExhaustedGeminiQuota(a);
    const pinned = this.data.pinned && this._find(this.data.pinned);
    if (pinned && ready(pinned)) return pinned;
    const mine = current && this._find(current);
    if (mine && ready(mine)) return mine;
    const clean = this.data.accounts.find(ready);
    if (clean) return clean;
    if (pinned && this._available(pinned)) return pinned;
    if (mine && this._available(mine)) return mine;
    return this.data.accounts.find(a => this._available(a)) || null;
  }

  /** Hand a station its account; records who uses what for the dashboard. */
  credentialFor(client, current = null, meta = null) {
    const account = this.select(current);
    if (!account) return null;
    const now = this.now();
    const ip = sanitizeAgyIp(meta?.ip);
    const userAgent = sanitizeAgyUa(meta?.userAgent);
    const host = sanitizeClientHost(meta?.host);
    const processName = sanitizeClientProcess(meta?.processName);
    const pid = sanitizeClientPid(meta?.pid);
    this.stations.set(client || 'anonymous', {
      accountId: account.id,
      at: now,
      ...(ip ? { ip } : {}),
      ...(userAgent ? { userAgent } : {}),
      ...(host ? { host } : {}),
      ...(processName ? { processName } : {}),
      ...(pid ? { pid } : {}),
    });
    account.lastUsedAt = now;
    return { account: { id: account.id, email: account.email }, token: account.token };
  }

  /** A station found its account's quota spent: record it and pick the next one. */
  reportQuota(client, accountId, resetSeconds, message, meta = null) {
    if (accountId) this.markQuota(accountId, resetSeconds, message);
    return this.credentialFor(client, null, meta);
  }
}

// `script` starts AGY in a session of its own, so killing `script` (or its
// process group) leaves AGY running, reparented to init. Walk the tree.
function descendants(pid) {
  const found = [];
  const stack = [pid];
  while (stack.length) {
    const current = stack.pop();
    let tasks = [];
    try { tasks = readdirSync(`/proc/${current}/task`); } catch { continue; }
    for (const task of tasks) {
      let children = '';
      try { children = readFileSync(`/proc/${current}/task/${task}/children`, 'utf8'); } catch { continue; }
      for (const child of children.split(/\s+/).filter(Boolean).map(Number)) {
        found.push(child);
        stack.push(child);
      }
    }
  }
  return found;
}

function killTree(child) {
  if (!child.pid) return;
  for (const pid of [...descendants(child.pid).reverse(), child.pid]) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

// Where AGY put its token in the throwaway HOME. Normally
// ~/.gemini/antigravity-cli/antigravity-oauth-token, but look further down in case a
// release moves it.
function findTokenFile(home) {
  const expected = join(home, ...TOKEN_PATH);
  if (existsSync(expected)) return expected;
  const stack = [[home, 0]];
  while (stack.length) {
    const [dir, depth] = stack.pop();
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name === TOKEN_FILE) return full;
      if (entry.isDirectory() && depth < 4 && entry.name !== 'log' && entry.name !== 'bin') stack.push([full, depth + 1]);
    }
  }
  return null;
}

// Text safe to show and log: no URLs, codes or long credential-like strings.
function redactDiagnostics(text, code) {
  let out = text;
  if (code) out = out.split(code).join('[code]');
  return out
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/[A-Za-z0-9_\-./+=]{40,}/g, '[redacted]');
}

// What AGY said about the login: the end of its terminal output and the
// OAuth/error lines from its own log in the throwaway HOME.
function loginDiagnostics(login, outputBefore, code) {
  const lines = login.output.slice(outputBefore).split('\n')
    .map(l => l.trim())
    .filter(l => l && l !== code && !/^Or, paste|^Waiting for authentication/.test(l));
  const logDir = join(login.home, '.gemini', 'antigravity-cli', 'log');
  let logLines = [];
  try {
    for (const name of readdirSync(logDir)) {
      const text = readFileSync(join(logDir, name), 'utf8');
      logLines.push(...text.split('\n').filter(l => /OAuth|keyring|token|onboard|not logged|ERROR|^E\d{4}/i.test(l) && !/file_watcher/.test(l)));
    }
  } catch { /* AGY wrote no log */ }
  logLines = logLines.slice(-6).map(l => l.replace(/^[IWEF]\d{4} [\d:.]+\s+\d+ /, ''));
  const files = [];
  const stack = [[join(login.home, '.gemini'), '']];
  while (stack.length && files.length < 40) {
    const [dir, rel] = stack.pop();
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (['log', 'bin', 'crashes', 'updater'].includes(entry.name)) continue;
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory() && name.split('/').length < 4) stack.push([join(dir, entry.name), name]);
      else if (entry.isFile()) files.push(name);
    }
  }
  // File names only (never contents), so a token stored under a new name shows up.
  const fileNote = files.length ? `files: ${files.sort().join(', ')}` : '';
  const said = redactDiagnostics([...lines.slice(-3), ...logLines].join(' | '), code);
  return { short: redactDiagnostics(lines.slice(-2).join(' | '), code).slice(0, 300), full: [said, fileNote].filter(Boolean).join(' | ').slice(0, 2000) };
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

export function resolveAgyCommand(config) {
  const configured = config?.agy?.command || process.env.AGY_CLI_PATH;
  if (configured) return configured;
  const local = join(homedir(), '.local', 'bin', 'agy');
  return existsSync(local) ? local : 'agy';
}

function isExecutableFile(filePath) {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure, shell-free executable check for an explicit path or a command name on PATH.
 */
export function isExecutableCommand(command, env = process.env) {
  if (typeof command !== 'string') return false;
  const cmd = command.trim();
  if (!cmd || /[\r\n\0]/.test(cmd)) return false;
  if (cmd.includes('/') || cmd.includes('\\')) {
    return isExecutableFile(cmd);
  }
  const pathVal = env?.PATH || env?.Path || '';
  if (!pathVal) return false;
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of pathVal.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      if (isExecutableFile(join(dir, cmd + ext))) return true;
    }
  }
  return false;
}

/**
 * Determine whether AGY is enabled, whether its host binaries/hooks are available,
 * and whether the dashboard should show the AGY column.
 *
 * - config.agy.enabled === false -> disabled & hidden (zero startup noise)
 * - config.agy.enabled === true  -> explicitly enabled & visible
 * - config.agy.enabled omitted   -> auto: visible when agy/agybridge binary, hooks,
 *                                   or at least 1 persisted AGY account exist
 */
export function resolveAgyAvailability(config = {}, { store = null, hooks = null, env = process.env } = {}) {
  if (config?.agy?.enabled === false) {
    return { enabled: false, available: false, visible: false, reason: 'disabled' };
  }
  const accountCount = typeof store?.list === 'function' ? store.list().length : 0;
  const hasHooks = Boolean(hooks?.agyStore || hooks?.agyPool || hooks?.agyModels || hooks?.agyChecks);
  const agyBin = isExecutableCommand(resolveAgyCommand(config), env);
  const bridgeBin = isExecutableCommand(config?.agy?.bridgeCommand || 'agybridge', env);
  const available = agyBin || bridgeBin || hasHooks;
  if (config?.agy?.enabled === true) {
    return { enabled: true, available, visible: true, reason: available ? 'enabled' : 'enabled_no_binary' };
  }
  const visible = available || accountCount > 0;
  return {
    enabled: true,
    available,
    visible,
    reason: visible ? (available ? 'available' : 'accounts_present') : 'unavailable',
  };
}

function stripTerminal(text) {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '');
}

/** Ask Google for the account chooser, so the operator picks which account to add. */
export function withAccountChooser(url) {
  try {
    const u = new URL(url);
    u.searchParams.set('prompt', 'select_account consent');
    return u.toString();
  } catch {
    return url;
  }
}

export class AgyLoginManager {
  constructor({ command, store, usePty = true, now = () => Date.now() } = {}) {
    this.command = command;
    this.store = store;
    this.usePty = usePty;
    this.now = now;
    this.logins = new Map();
  }

  _cleanup(login) {
    if (login.done) return;
    login.done = true;
    clearTimeout(login.timer);
    killTree(login.child);
    try { rmSync(login.home, { recursive: true, force: true }); } catch { /* best effort */ }
    setTimeout(() => this.logins.delete(login.id), 5 * 60_000).unref?.();
  }

  /** Start AGY's login; resolves with Google's consent URL. */
  start() {
    for (const login of this.logins.values()) {
      if (!login.done && login.expiresAt <= this.now()) this._cleanup(login);
    }
    const active = [...this.logins.values()].filter(l => !l.done).length;
    if (active >= MAX_LOGINS) return Promise.reject(new Error('another AGY login is already in progress'));

    const id = randomBytes(12).toString('hex');
    const home = mkdtempSync(join(tmpdir(), 'agy-login-'));
    const env = {
      HOME: home,
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      LANG: process.env.LANG || 'C.UTF-8',
      TERM: 'dumb',
    };
    const agyArgs = ['--print', 'ok'];
    const child = this.usePty
      ? spawn('script', ['-qfec', [this.command, ...agyArgs].map(shellQuote).join(' '), '/dev/null'], { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(this.command, agyArgs, { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const login = {
      id, home, child, output: '', url: null, done: false, error: null,
      startedAt: this.now(), expiresAt: this.now() + LOGIN_WINDOW_MS, waiters: [],
    };
    this.logins.set(id, login);
    const onData = chunk => {
      login.output = (login.output + stripTerminal(chunk.toString('utf8'))).slice(-16_384);
      for (const w of login.waiters.splice(0)) w();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', err => { login.error = err.message; for (const w of login.waiters.splice(0)) w(); });
    child.on('exit', () => { login.exited = true; for (const w of login.waiters.splice(0)) w(); });
    login.timer = setTimeout(() => this._cleanup(login), LOGIN_WINDOW_MS + SUBMIT_WAIT_MS);
    login.timer.unref?.();

    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => finish(new Error('AGY did not print a login URL')), 20_000);
      const finish = (err) => {
        clearTimeout(deadline);
        if (err) { this._cleanup(login); reject(err); return; }
        resolve({ loginId: id, url: withAccountChooser(login.url), expiresAt: login.expiresAt, expiresInMs: Math.max(0, login.expiresAt - this.now()) });
      };
      const check = () => {
        const m = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"']+/.exec(login.output);
        if (m) { login.url = m[0]; finish(); return; }
        if (login.error) { finish(new Error(`AGY could not be started: ${login.error}`)); return; }
        if (existsSync(join(home, ...TOKEN_PATH))) { finish(new Error('AGY did not ask for a login')); return; }
        if (login.exited) { finish(new Error(`AGY exited without a login URL: ${login.output.trim().split('\n').pop() || 'no output'}`)); return; }
        login.waiters.push(check);
      };
      check();
    });
  }

  /** Hand AGY the authorization code; resolves with the stored account. */
  submit(loginId, code) {
    const login = this.logins.get(loginId);
    if (!login || login.done) return Promise.reject(new Error('this login has ended; start a new one'));
    if (login.expiresAt <= this.now()) {
      this._cleanup(login);
      return Promise.reject(new Error('the login link expired (AGY waits 60 s); start a new one'));
    }
    if (login.submitting) return Promise.reject(new Error('a code for this login is already being checked'));
    const trimmed = typeof code === 'string' ? code.trim() : '';
    if (!CODE_RE.test(trimmed)) return Promise.reject(new Error('that does not look like an authorization code'));
    login.submitting = true;
    const outputBefore = login.output.length;
    login.child.stdin.write(trimmed + '\n');

    return new Promise((resolve, reject) => {
      // Poll fast: once the token is written AGY goes on to run its prompt,
      // which would spend a request on the new account.
      const poll = setInterval(() => check(), 50);
      const deadline = setTimeout(() => finish(new Error('AGY did not finish the login in time')), SUBMIT_WAIT_MS);
      const finish = (err, account) => {
        clearInterval(poll);
        clearTimeout(deadline);
        if (err) {
          // Read AGY's own account of the failure before its HOME is removed.
          const detail = loginDiagnostics(login, outputBefore, trimmed);
          console.warn(`[AgentLB] AGY login failed: ${err.message} — ${detail.full || 'no output'}`);
          if (detail.short && !err.message.includes(detail.short) && !detail.short.includes(err.message)) {
            err.message += ` (AGY: ${detail.short})`;
          }
        }
        this._cleanup(login);
        if (err) reject(err); else resolve(account);
      };
      const check = () => {
        if (login.done) return;
        const tokenPath = findTokenFile(login.home);
        if (tokenPath) {
          let raw;
          try { raw = readFileSync(tokenPath, 'utf8'); } catch { return; }
          try {
            finish(null, this.store.upsert(raw));
          } catch (err) {
            // AGY may still be writing the file; retry until the deadline.
            if (!(err instanceof SyntaxError)) finish(err);
          }
          return;
        }
        const tail = login.output.slice(outputBefore);
        const failed = /Error: (authentication[^\n]*)/.exec(tail);
        if (failed) { finish(new Error(failed[1].trim())); return; }
        if (login.exited) {
          const said = /(?:^|\n)\s*(?:Error|error): ([^\n]+)/.exec(tail);
          finish(new Error(said ? `AGY stopped: ${said[1].trim()}` : 'AGY exited before saving the login'));
        }
      };
      login.waiters.push(check);
    });
  }

  cancel(loginId) {
    const login = this.logins.get(loginId);
    if (!login) return false;
    this._cleanup(login);
    return true;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function safeAgyExportFilename(account) {
  const base = String(account?.name || account?.email || account?.id || 'agy-account')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80)
    .replace(/[.-]+$/g, '');
  const safeBase = base || account?.id || 'agy-account';
  return `${safeBase}-agy-export.json`;
}

async function readJson(req, res) {
  try {
    return JSON.parse((await readControlBody(req)) || '{}');
  } catch (err) {
    sendJson(res, err.message === 'body too large' ? 413 : 400, { ok: false, error: 'invalid request body' });
    return null;
  }
}

/**
 * Routes for AGY accounts. `/api/agy/*` is the dashboard (the caller has
 * already been checked as administrator); `/agy/*` is for agybridge on the
 * stations and needs an unrestricted station key, since it hands out a
 * Google refresh token.
 */
const MODEL_LIST_WAIT_MS = 2000;

/** Model ids for the dashboard; never blocks the account list on a slow `agy models`. */
async function catalogIds(catalog) {
  if (!catalog) return [];
  let timer;
  try {
    const models = await Promise.race([
      catalog.list(),
      new Promise(resolve => { timer = setTimeout(() => resolve(catalog.models || []), MODEL_LIST_WAIT_MS); timer.unref?.(); }),
    ]);
    return (models || []).map(m => m.id).filter(id => typeof id === 'string');
  } catch {
    return [];
  } finally { clearTimeout(timer); }
}

const AGY_FRESHNESS_WINDOW_MS = 900_000;
const AGY_READING_STALE_MS = 1_800_000;

function diagnosticsWithCliQuota(diagnostics, now) {
  const telemetry = diagnostics?.telemetry;
  if (!telemetry?.cliQuota) return diagnostics;
  const { cliQuota, ...visibleTelemetry } = telemetry;
  const publicDiagnostics = { ...diagnostics, telemetry: visibleTelemetry };
  if (!Array.isArray(cliQuota.data) || !Number.isFinite(cliQuota.observedAt) || cliQuota.observedAt < now - AGY_READING_STALE_MS) return publicDiagnostics;
  const summary = visibleTelemetry.quotaSummary;
  const missing = missingAgyGeminiQuotaIds(summary?.stale ? null : summary);
  const extra = cliQuota.data.filter(bucket => missing.includes(bucket?.id) && (!bucket.resetAt || bucket.resetAt > now));
  if (!extra.length) return publicDiagnostics;
  const replaced = new Set(extra.map(bucket => bucket.id));
  const reported = (summary?.data || []).filter(bucket => !replaced.has(bucket?.id));
  return {
    ...diagnostics,
    telemetry: {
      ...visibleTelemetry,
      quotaSummary: {
        observedAt: cliQuota.observedAt,
        ...summary,
        data: [...reported, ...extra.map(bucket => ({ ...bucket, source: 'cli', observedAt: cliQuota.observedAt, stale: false }))],
      },
    },
  };
}
const AGY_RESTRICTED_DIAG_STATUSES = new Set([
  'auth_invalid',
  'forbidden',
  'validation_required',
  'subscription_required',
  'tos_violation',
]);
const AGY_QUOTA_SECTIONS = [
  { prefix: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', quotaOnly: false },
  { prefix: 'gemini-4-argon', label: 'Gemini 4 Argon', quotaOnly: false },
  { prefix: 'gemini-4-carbon', label: 'Gemini 4 Carbon', quotaOnly: false },
  { prefix: 'claude-sonnet', label: 'Claude Sonnet', quotaOnly: true },
  { prefix: 'claude-opus', label: 'Claude Opus', quotaOnly: true },
];

function agySectionMatches(prefix, id) {
  return typeof id === 'string' && (id === prefix || id.startsWith(`${prefix}-`));
}

function agySectionVariant(family, id) {
  const suffix = id.slice(family.prefix.length).replace(/^-/, '');
  const map = {
    high: 'High',
    medium: 'Medium',
    low: 'Low',
    tiered: 'Flash 3.8 group reading',
  };
  return map[suffix] || suffix || family.label;
}

function buildAgyAccountSections(a, now) {
  const activeBlocks = Object.keys(a.modelQuotas || {}).filter((k) => a.modelQuotas[k] > now);
  const measurement = a.diagnostics?.telemetry?.models || null;
  const usageModels = Array.isArray(a.usage?.models) ? a.usage.models : [];
  const catalog = a.modelCatalog || null;

  return AGY_QUOTA_SECTIONS.map((family) => {
    const byId = Object.create(null);
    const put = (id, remaining, resetAt, at, stale, displayName) => {
      if (!agySectionMatches(family.prefix, id) || typeof remaining !== 'number' || !Number.isFinite(remaining)) {
        return;
      }
      const ts = Number.isFinite(at) ? at : 0;
      const clampedRemaining = Math.min(1, Math.max(0, remaining));
      if (!byId[id] || ts > byId[id].at) {
        const variant = agySectionVariant(family, id);
        byId[id] = {
          id,
          label: family.quotaOnly ? (displayName || id) : variant,
          variant,
          remaining: clampedRemaining,
          remainingPct: Math.round(clampedRemaining * 100),
          resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt : null,
          at: ts,
          stale: Boolean(stale) || ts < now - AGY_READING_STALE_MS,
        };
      }
    };

    if (measurement && Array.isArray(measurement.data)) {
      for (const m of measurement.data) {
        put(m?.id, m?.remainingFraction, m?.resetAt, measurement.observedAt || 0, measurement.stale, m?.displayName);
      }
    }
    if (a.usage) {
      for (const m of usageModels) {
        put(m?.label, m?.remaining, m?.resetAt, a.usage.updatedAt || 0, false, null);
      }
    }

    const supported = !family.quotaOnly && catalog && catalog.available && !catalog.stale
      ? (catalog.models || []).some((id) => agySectionMatches(family.prefix, id))
      : null;

    let readings = Object.keys(byId).sort().map((id) => byId[id]);
    if (family.quotaOnly) {
      const grouped = new Map();
      for (const m of readings) {
        const parts = m.id.split('-');
        const effort = parts[parts.length - 1];
        const hasEffort = effort === 'high' || effort === 'medium' || effort === 'low';
        const versionId = hasEffort ? parts.slice(0, -1).join('-') : m.id;
        const key = JSON.stringify([versionId, m.remaining, m.resetAt, m.at, m.stale]);
        let group = grouped.get(key);
        if (!group) {
          group = { reading: { ...m }, variants: [] };
          grouped.set(key, group);
        }
        if (hasEffort) {
          group.variants.push(effort.charAt(0).toUpperCase() + effort.slice(1));
        }
      }
      readings = [...grouped.values()].map((g) => {
        if (g.variants.length > 1) {
          g.reading.label = `${g.reading.label.split(' (')[0]} · ${g.variants.join('/')}`;
        }
        return g.reading;
      });
    }

    const blocks = activeBlocks
      .filter((id) => agySectionMatches(family.prefix, id))
      .map((id) => ({ id, label: agySectionVariant(family, id), resetAt: a.modelQuotas[id] }));

    return {
      prefix: family.prefix,
      label: family.label,
      quotaOnly: Boolean(family.quotaOnly),
      supported,
      readings,
      blocks,
    };
  });
}

function pickRepresentativeAgyReading(candidates, now) {
  let best = null;
  for (const c of candidates) {
    if (!best) {
      best = c;
      continue;
    }
    if (c.remaining !== best.remaining) {
      if (c.remaining < best.remaining) best = c;
      continue;
    }
    const cFuture = c.resetAt && c.resetAt > now ? c.resetAt : Infinity;
    const bFuture = best.resetAt && best.resetAt > now ? best.resetAt : Infinity;
    if (cFuture !== bFuture) {
      if (cFuture < bFuture) best = c;
      continue;
    }
    if (c.at > best.at) best = c;
  }
  return best;
}

function buildAgyQuotaGroups(a, now) {
  const groups = {
    gemini: { id: 'gemini', label: 'Gemini', labelPl: 'Gemini', labelEn: 'Gemini', weekly: null, fiveHour: null },
    claude: { id: 'claude', label: 'Claude and GPT', labelPl: 'Claude i GPT', labelEn: 'Claude and GPT', weekly: null, fiveHour: null },
  };
  const summary = a.diagnostics?.telemetry?.quotaSummary;
  if (summary && Array.isArray(summary.data) && summary.data.length > 0) {
    for (const m of summary.data) {
      if (typeof m?.remainingFraction !== 'number' || !Number.isFinite(m.remainingFraction)) continue;
      const text = [m.groupName, m.groupId, m.id].join(' ').toLowerCase();
      const g = groups[/claude|gpt|3p|third|anthropic|openai|oss/.test(text) ? 'claude' : 'gemini'];
      const slot = /week|7d|7-d|168/.test(text)
        ? 'weekly'
        : /5h|5-h|five|hour/.test(text)
          ? 'fiveHour'
          : (m.resetAt && m.resetAt - now > 6 * 3_600_000 ? 'weekly' : 'fiveHour');
      const clampedRemaining = Math.min(1, Math.max(0, m.remainingFraction));
      const observedAt = m.observedAt ?? summary.observedAt;
      const reading = {
        slot,
        label: slot === 'weekly' ? 'Weekly limit' : 'Five-hour limit',
        labelPl: slot === 'weekly' ? 'Limit tygodniowy' : 'Limit 5-godzinny',
        labelEn: slot === 'weekly' ? 'Weekly limit' : 'Five-hour limit',
        remaining: clampedRemaining,
        remainingPct: Math.round(clampedRemaining * 100),
        resetAt: Number.isFinite(m.resetAt) && m.resetAt > 0 ? m.resetAt : null,
        at: observedAt || null,
        stale: Boolean(m.stale ?? summary.stale) || (Number.isFinite(observedAt) && observedAt < now - AGY_READING_STALE_MS),
      };
      if (!g[slot] || reading.remaining < g[slot].remaining) g[slot] = reading;
    }
  }

  const needGemini = !groups.gemini.weekly && !groups.gemini.fiveHour;
  const needClaude = !groups.claude.weekly && !groups.claude.fiveHour;
  if (needGemini || needClaude) {
    const byModel = new Map();
    const addModelReading = (rawId, remaining, resetAt, at, srcStale) => {
      if (typeof rawId !== 'string') return;
      const id = rawId.trim();
      if (!id || typeof remaining !== 'number' || !Number.isFinite(remaining)) return;
      const key = id.toLowerCase();
      const ts = Number.isFinite(at) ? at : 0;
      const clampedRemaining = Math.min(1, Math.max(0, remaining));
      const prev = byModel.get(key);
      if (!prev || ts > prev.at) {
        byModel.set(key, {
          id,
          remaining: clampedRemaining,
          resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt : null,
          at: ts,
          stale: Boolean(srcStale) || ts < now - AGY_READING_STALE_MS,
        });
      }
    };

    const telemetryModels = a.diagnostics?.telemetry?.models;
    if (telemetryModels && Array.isArray(telemetryModels.data)) {
      for (const m of telemetryModels.data) {
        addModelReading(m?.id || m?.displayName, m?.remainingFraction, m?.resetAt, telemetryModels.observedAt || 0, telemetryModels.stale);
      }
    }
    const usageModels = Array.isArray(a.usage?.models) ? a.usage.models : [];
    for (const m of usageModels) {
      addModelReading(m?.label || m?.id, m?.remaining, m?.resetAt, a.usage?.updatedAt || 0, false);
    }

    const modelReadings = [...byModel.values()];
    const toGroupReading = (best) => {
      const slot = best.resetAt && best.resetAt - now > 6 * 3_600_000 ? 'weekly' : 'fiveHour';
      return {
        slot,
        label: slot === 'weekly' ? 'Weekly limit' : 'Five-hour limit',
        labelPl: slot === 'weekly' ? 'Limit tygodniowy' : 'Limit 5-godzinny',
        labelEn: slot === 'weekly' ? 'Weekly limit' : 'Five-hour limit',
        remaining: best.remaining,
        remainingPct: Math.round(best.remaining * 100),
        resetAt: best.resetAt,
        at: best.at > 0 ? best.at : null,
        stale: best.stale,
      };
    };

    if (needGemini) {
      const legacyGeminiRe = /^gemini[-\s](?:1\.|2\.|3\.[0-7](?:[-\s]|$))/i;
      const geminiAll = modelReadings.filter((r) => /^gemini/i.test(r.id));
      const geminiModern = geminiAll.filter((r) => !legacyGeminiRe.test(r.id));
      const bestGemini = pickRepresentativeAgyReading(geminiModern.length > 0 ? geminiModern : geminiAll, now);
      if (bestGemini) {
        const reading = toGroupReading(bestGemini);
        groups.gemini[reading.slot] = reading;
      }
    }

    if (needClaude) {
      const claudeAll = modelReadings.filter(
        (r) => !/^gemini/i.test(r.id) && /claude|gpt|\b3p\b|third|anthropic|openai|\boss\b/i.test(r.id),
      );
      const bestClaude = pickRepresentativeAgyReading(claudeAll, now);
      if (bestClaude) {
        const reading = toGroupReading(bestClaude);
        groups.claude[reading.slot] = reading;
      }
    }
  }

  const out = [groups.gemini, groups.claude]
    .map((g) => ({
      id: g.id,
      label: g.label,
      labelPl: g.labelPl,
      labelEn: g.labelEn,
      readings: [g.weekly, g.fiveHour].filter(Boolean),
    }))
    .filter((g) => g.readings.length > 0);
  return out.length > 0 ? out : null;
}

function classifyAgyAccountStatus(a, latestEvent, now) {
  if (a.enabled === false) {
    return { status: 'disabled', labelPl: 'Wyłączone', labelEn: 'Disabled' };
  }
  const diagStatus = a.diagnostics?.routingStatus || a.diagnostics?.status;
  if (diagStatus && AGY_RESTRICTED_DIAG_STATUSES.has(diagStatus)) {
    return { status: 'error', labelPl: 'Wymaga sprawdzenia', labelEn: 'Needs review' };
  }
  if (a.health?.requiresReview) {
    return { status: 'error', labelPl: 'Wymaga sprawdzenia', labelEn: 'Needs review' };
  }
  if (a.health?.until > now) {
    return { status: 'cooldown', labelPl: 'Przerwa', labelEn: 'Cooldown' };
  }
  if (a.quotaUntil > now) {
    return { status: 'quota', labelPl: 'Limit konta', labelEn: 'Quota spent' };
  }
  if (Object.keys(a.modelQuotas || {}).some((m) => a.modelQuotas[m] > now)) {
    return { status: 'modelQuota', labelPl: 'Limit modelu', labelEn: 'Model quota' };
  }
  const usageModels = Array.isArray(a.usage?.models) ? a.usage.models : [];
  if (usageModels.some((m) =>
    m?.remaining === 0 && (m.resetAt > now || (!m.resetAt && (a.usage?.updatedAt || 0) > now - AGY_FRESHNESS_WINDOW_MS)),
  )) {
    return { status: 'modelQuota', labelPl: 'Limit modelu', labelEn: 'Model quota' };
  }
  if (latestEvent && latestEvent.at > now - AGY_FRESHNESS_WINDOW_MS) {
    if (latestEvent.outcome === 'success') {
      return { status: 'verified', labelPl: 'Ostatnio działało', labelEn: 'Recently successful' };
    }
    return { status: 'error', labelPl: 'Wymaga sprawdzenia', labelEn: 'Needs review' };
  }
  if (a.diagnostics?.status === 'available') {
    return { status: 'unknown', labelPl: 'Dostęp do katalogu', labelEn: 'Catalog access' };
  }
  return { status: 'unknown', labelPl: 'Niezweryfikowane', labelEn: 'Unverified' };
}

/**
 * Pure read-only AGY 5-section quota and 15-minute freshness view mirroring
 * `src/dashboard/client/04-agy.js`. Never includes OAuth tokens or raw Google
 * credentials and never triggers external requests or paid probes.
 */
export function buildAgyQuotaStatus(accounts = [], events = [], { now = Date.now(), pinned = null, queue = [] } = {}) {
  const safeAccounts = Array.isArray(accounts) ? accounts : [];
  const safeEvents = Array.isArray(events) ? events : [];
  const queueByAccount = new Map(
    (Array.isArray(queue) ? queue : [])
      .filter((q) => q && typeof q.accountId === 'string')
      .map((q) => [q.accountId, q]),
  );

  const latestByAccount = new Map();
  for (const e of safeEvents) {
    if (!e || typeof e.accountId !== 'string') continue;
    latestByAccount.set(e.accountId, e);
  }

  let available = 0;
  let verified = 0;
  let unverified = 0;
  let limited = 0;
  let unavailable = 0;

  const outAccounts = safeAccounts.map((a, index) => {
    const latest = latestByAccount.get(a.id) || null;
    const { status, labelPl, labelEn } = classifyAgyAccountStatus(a, latest, now);
    const diagStatus = a.diagnostics?.routingStatus || a.diagnostics?.status || null;
    const isRestrictedDiag = Boolean(diagStatus && AGY_RESTRICTED_DIAG_STATUSES.has(diagStatus));
    const isAvailable =
      a.enabled !== false &&
      !isRestrictedDiag &&
      !(a.quotaUntil && a.quotaUntil > now) &&
      !(a.health?.requiresReview || (a.health?.until && a.health.until > now));

    if (isAvailable) available++;
    else unavailable++;
    if (status === 'verified') verified++;
    else if (status === 'unknown') unverified++;
    if (status === 'quota' || status === 'modelQuota') limited++;

    const sections = buildAgyAccountSections(a, now);
    const quotaGroups = buildAgyQuotaGroups(a, now);
    const q = queueByAccount.get(a.id) || null;
    const hasStaleReadings =
      sections.some((s) => s.readings.some((r) => r.stale)) ||
      (quotaGroups ? quotaGroups.some((g) => g.readings.some((r) => r.stale)) : false);

    return {
      id: a.id,
      email: typeof a.email === 'string' ? a.email : null,
      name: typeof a.name === 'string' ? a.name : null,
      order: Number.isInteger(a.order) ? a.order : index,
      enabled: a.enabled !== false,
      pinned: Boolean(a.pinned || (pinned && pinned === a.id)),
      available: isAvailable,
      status,
      labelPl,
      labelEn,
      verified: status === 'verified',
      stale: hasStaleReadings,
      quotaUntil: a.quotaUntil && a.quotaUntil > now ? a.quotaUntil : null,
      quotaMessage: a.quotaUntil && a.quotaUntil > now ? (a.quotaMessage || null) : null,
      health: a.health
        ? (() => {
            const appealUrl = safeAgyLink(a.health.appealUrl, true);
            const validationUrl = safeAgyLink(a.health.validationUrl, false);
            return {
              reason: a.health.reason || null,
              failures: Number(a.health.failures) || 0,
              until: Number.isFinite(a.health.until) ? a.health.until : null,
              requiresReview: Boolean(a.health.requiresReview),
              ...(appealUrl ? { appealUrl } : {}),
              ...(validationUrl ? { validationUrl } : {}),
            };
          })()
        : null,
      subscription: a.subscription
        ? {
            id: a.subscription.id || null,
            name: a.subscription.name || null,
            updatedAt: a.subscription.updatedAt || null,
          }
        : null,
      diagnosticsStatus: a.diagnostics?.status || null,
      diagnosticsCheckedAt: a.diagnostics?.checkedAt || null,
      lastEventAt: latest?.at ?? null,
      lastEventOutcome: latest?.outcome ?? null,
      busy: Number(a.busy) || 0,
      queued: Number(q?.queued) || 0,
      usedBy: Array.isArray(a.usedBy) ? [...a.usedBy] : [],
      sections,
      quotaGroups,
    };
  });

  return {
    ok: true,
    readOnly: true,
    generatedAt: new Date(now).toISOString(),
    freshnessWindowMs: AGY_FRESHNESS_WINDOW_MS,
    readingStaleMs: AGY_READING_STALE_MS,
    pinned: pinned || null,
    sectionOrder: AGY_QUOTA_SECTIONS.map((s) => ({
      prefix: s.prefix,
      label: s.label,
      quotaOnly: Boolean(s.quotaOnly),
    })),
    summary: {
      total: outAccounts.length,
      available,
      verified,
      unverified,
      limited,
      unavailable,
    },
    accounts: outAccounts,
  };
}

function enrichAgyAccountHosts(account, hostResolver) {
  if (!hostResolver || !account || typeof account !== 'object') return account;
  const resolveHost = (host, ip) => host || (ip ? hostResolver.lookup(ip) : null);
  let stats = account.stats;
  if (stats?.byClient && typeof stats.byClient === 'object') {
    const nextClients = {};
    for (const [k, c] of Object.entries(stats.byClient)) {
      const host = resolveHost(c?.host, c?.lastIp);
      let sources = c?.sources;
      if (sources && typeof sources === 'object') {
        const nextSources = {};
        for (const [sk, sv] of Object.entries(sources)) {
          const sh = resolveHost(sv?.host, sv?.ip);
          nextSources[sk] = sh && !sv?.host ? { ...sv, host: sh } : sv;
        }
        sources = nextSources;
      }
      nextClients[k] = { ...c, ...(host ? { host } : {}), ...(sources ? { sources } : {}) };
    }
    stats = { ...stats, byClient: nextClients };
  }
  const activeLeases = Array.isArray(account.activeLeases)
    ? account.activeLeases.map((l) => {
        const host = resolveHost(l?.host, l?.ip);
        return host && !l?.host ? { ...l, host } : l;
      })
    : account.activeLeases;
  return { ...account, stats, activeLeases };
}

export async function handleAgyRoute(req, res, { normApiPath, auth, isAdmin = false, clientKey, clientUsage, analyticsStore = null, store = null, logins = null, pool = null, catalog = null, testAccount = null, refreshSubscription = null, checks = null, availability = null, trustedProxies = [], hostResolver = null }) {
  const agyDisabled = availability?.enabled === false;
  if (normApiPath === '/agy/quota-status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return true;
    }
    const allowed = Boolean(
      isAdmin ||
      auth?.primary ||
      (Boolean(clientKey) && auth?.ok && relayPolicyAllowed(auth, clientUsage) && auth.entry?.allowCredentialRelay === true),
    );
    if (!allowed) {
      sendJson(res, 403, { ok: false, error: 'an admin or unrestricted station key is required for AGY quota status' });
      return true;
    }
    if (agyDisabled) {
      sendJson(res, 200, { ok: true, enabled: false, available: false, visible: false, pinned: null, queue: [], accounts: [] });
      return true;
    }
    const accountCatalogs = catalog?.accountCatalogs?.();
    const accounts = store.list({ includeCliQuota: true }).map((a) => ({
      ...a,
      busy: Number(pool?.busy?.(a.id)) || 0,
      ...(accountCatalogs ? { modelCatalog: accountCatalogs.get(a.id) || null } : {}),
    }));
    const payload = buildAgyQuotaStatus(accounts, store.data.events || [], {
      now: store.now(),
      pinned: store.data.pinned || null,
      queue: pool?.snapshot?.() || [],
    });
    sendJson(res, 200, payload);
    return true;
  }

  if (normApiPath === '/agy/credential' || normApiPath === '/agy/quota' || normApiPath === '/agy/usage') {
    if (!clientKey || !auth?.ok || !relayPolicyAllowed(auth, clientUsage) || !(auth.primary || auth.entry?.allowCredentialRelay === true)) {
      sendJson(res, 403, { ok: false, error: 'an unrestricted station key is required for AGY accounts' });
      return true;
    }
    if (agyDisabled) {
      sendJson(res, 404, { ok: false, error: 'AGY is disabled in config (agy.enabled: false)' });
      return true;
    }
    const client = auth.client || 'admin';
    const sourceMeta = extractRequestSource(req, trustedProxies);
    if (!sourceMeta.host && sourceMeta.ip && hostResolver) {
      sourceMeta.host = hostResolver.lookup(sourceMeta.ip);
    }
    if (normApiPath === '/agy/credential' && req.method === 'GET') {
      const current = new URL(req.url, 'http://x').searchParams.get('current');
      const cred = store.credentialFor(client, current, sourceMeta);
      if (!cred) { sendJson(res, 404, { ok: false, error: 'no AGY account with free quota' }); return true; }
      clientUsage?.record?.(client, { requests: 1 });
      analyticsStore?.recordRequest?.({
        account: cred.account?.email || cred.account?.id || 'agy',
        client,
        provider: 'agy',
        model: 'agy-lease',
        status: 200,
        inputTokens: 0,
        outputTokens: 0,
      });
      sendJson(res, 200, { ok: true, ...cred });
      return true;
    }
    if (normApiPath === '/agy/usage' && req.method === 'POST') {
      const body = await readJson(req, res);
      if (!body) return true;
      const who = typeof body.accountId === 'string' ? body.accountId : body.email;
      const done = store.setUsage(who, body.models, body.subscription);
      sendJson(res, done ? 200 : 404, done ? { ok: true } : { ok: false, error: 'no such AGY account' });
      return true;
    }
    if (normApiPath === '/agy/quota' && req.method === 'POST') {
      const body = await readJson(req, res);
      if (!body) return true;
      const cred = store.reportQuota(client, typeof body.accountId === 'string' ? body.accountId : null, body.resetSeconds, body.message, sourceMeta);
      clientUsage?.record?.(client, { requests: 1 });
      analyticsStore?.recordRequest?.({
        account: cred?.account?.email || body.accountId || 'agy',
        client,
        provider: 'agy',
        model: 'agy-lease',
        status: cred ? 200 : 404,
        failoverCount: 1,
        inputTokens: 0,
        outputTokens: 0,
      });
      console.log(`[AgentLB] AGY quota spent on ${body.accountId || '?'} (reported by ${client}); next: ${cred?.account.email || 'none'}`);
      if (!cred) { sendJson(res, 404, { ok: false, error: 'no AGY account with free quota' }); return true; }
      sendJson(res, 200, { ok: true, ...cred });
      return true;
    }
    sendJson(res, 405, { ok: false, error: 'method not allowed' });
    return true;
  }

  if (!normApiPath.startsWith('/api/agy/')) return false;
  const action = normApiPath.slice('/api/agy/'.length);

  if (action === 'history' && req.method === 'GET') {
    if (agyDisabled) {
      sendJson(res, 200, { ok: true, enabled: false, batches: [] });
      return true;
    }
    sendJson(res, 200, { ok: true, ...store.history() });
    return true;
  }
  if (action === 'accounts' && req.method === 'GET') {
    if (agyDisabled) {
      sendJson(res, 200, {
        ok: true,
        enabled: false,
        available: false,
        visible: false,
        pinned: null,
        tierRouting: 'list_order',
        accounts: [],
        models: [],
        events: [],
        queue: [],
      });
      return true;
    }
    const models = await catalogIds(catalog);
    const accountCatalogs = catalog?.accountCatalogs?.();
    const accounts = store.list({ includeCliQuota: true }).map(a => enrichAgyAccountHosts({ ...a, busy: Number(pool?.busy?.(a.id)) || 0,
      ...(accountCatalogs ? { modelCatalog: accountCatalogs.get(a.id) || null } : {}),
    }, hostResolver));
    const events = (store.data.events || []).map((ev) => {
      if (!hostResolver || ev?.host || !ev?.ip) return ev;
      const host = hostResolver.lookup(ev.ip);
      return host ? { ...ev, host } : ev;
    });
    const availabilityFields = availability
      ? { enabled: availability.enabled, available: availability.available, visible: availability.visible }
      : {};
    sendJson(res, 200, { ok: true, ...availabilityFields, pinned: store.data?.pinned ?? null, tierRouting: typeof store.tierRouting === 'function' ? store.tierRouting() : 'list_order', accounts, models, events, queue: pool?.snapshot?.() || [] });
    return true;
  }
  if (action === 'accounts/export') {
    if (!isAdmin) {
      sendJson(res, 403, { ok: false, error: 'administrator role required' });
      return true;
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return true;
    }
    if (agyDisabled || !store) {
      sendJson(res, 404, { ok: false, error: 'AGY is disabled in config (agy.enabled: false)' });
      return true;
    }
    const rawUrl = String(req.url || '');
    const qIdx = rawUrl.indexOf('?');
    const params = new URLSearchParams(qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '');
    const target = (params.get('id') || params.get('account') || '').trim();
    if (!target) {
      sendJson(res, 400, { ok: false, error: 'missing "id" query parameter' });
      return true;
    }
    const exported = store.exportAccount(target);
    if (!exported) {
      sendJson(res, 404, { ok: false, error: 'no such AGY account' });
      return true;
    }
    if (exported.ambiguous) {
      sendJson(res, 409, { ok: false, error: 'ambiguous AGY account identifier; specify account id' });
      return true;
    }
    if (!exported.refresh_token) {
      sendJson(res, 422, { ok: false, error: 'AGY account has no refresh_token' });
      return true;
    }
    const filename = safeAgyExportFilename(exported);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename="${filename}"`,
    });
    res.end(JSON.stringify({ ok: true, ...exported }, null, 2));
    return true;
  }
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return true; }
  if (agyDisabled) {
    sendJson(res, 400, { ok: false, error: 'AGY is disabled in config (agy.enabled: false)' });
    return true;
  }
  const body = await readJson(req, res);
  if (!body) return true;

  try {
    switch (action) {
      case 'accounts/check': {
        if (body.id !== undefined && (typeof body.id !== 'string' || !store.snapshot(body.id))) {
          sendJson(res, 404, { ok: false, error: 'no such AGY account' }); return true;
        }
        if (body.verifyLive === true && AGY_LIVE_VERIFY_ACTIVE.has(store)) {
          sendJson(res, 409, { ok: false, busy: true, error: 'AGY live verification already running' }); return true;
        }
        const result = await checks.run({ id: body.id || null, force: true, source: 'manual' });
        let liveVerification = null;
        if (!result.busy && body.verifyLive === true && typeof testAccount === 'function' && typeof store.list === 'function') {
          AGY_LIVE_VERIFY_ACTIVE.add(store);
          try {
            const allNow = store.list();
            const candidates = body.id ? allNow.filter(a => a.id === body.id) : allNow;
            const targets = candidates.filter(isEligibleForLiveVerify);
            const liveResults = [];
            let passed = 0;
            let restricted = 0;
            let failed = 0;
            for (const target of targets) {
              let r;
              try {
                r = await testAccount(target.id);
              } catch (err) {
                r = { ok: false, error: err?.message || 'live test failed' };
              }
              store.recordEvent?.({
                accountId: target.id,
                client: 'dashboard-test',
                model: r.model,
                outcome: r.ok ? 'success' : 'test_failed',
                durationMs: r.ms || 0,
              });
              if (r.ok) passed += 1;
              else if (r.restriction) restricted += 1;
              else failed += 1;
              liveResults.push({
                id: target.id,
                email: target.email,
                ok: Boolean(r.ok),
                ...(r.model ? { model: r.model } : {}),
                ...(r.ms != null ? { ms: r.ms } : {}),
                ...(r.restriction ? { restriction: r.restriction } : {}),
                ...(!r.ok && r.error ? { error: r.error } : {}),
              });
            }
            liveVerification = { tested: liveResults.length, passed, restricted, failed, results: liveResults };
          } finally {
            AGY_LIVE_VERIFY_ACTIVE.delete(store);
          }
        }
        const checkedAccount = (!result.busy && body.id && typeof store.list === 'function')
          ? store.list().find(a => a.id === body.id)
          : null;
        const diagnosticsStatus = checkedAccount?.health?.reason === 'tos_violation'
          ? 'tos_violation'
          : (checkedAccount?.diagnostics?.routingStatus || checkedAccount?.diagnostics?.status || null);
        const totalRestricted = (Number(result.restricted) || 0) + (liveVerification?.restricted || 0);
        const totalFailed = (Number(result.failed) || 0) + (liveVerification?.failed || 0);
        sendJson(res, result.busy ? 409 : 200, {
          ok: !result.busy,
          ...result,
          restricted: totalRestricted,
          failed: totalFailed,
          ...(liveVerification ? { liveVerification } : {}),
          ...(diagnosticsStatus ? { diagnosticsStatus } : {}),
          ...(result.busy ? { error: 'AGY check already running' } : {}),
        });
        return true;
      }
      case 'login/start': {
        const started = await logins.start();
        sendJson(res, 200, { ok: true, ...started });
        return true;
      }
      case 'login/submit': {
        const account = await logins.submit(body.loginId, body.code);
        console.log(`[AgentLB] AGY account ${account.email} logged in (web control)`);
        let liveVerification = null;
        if (body.verifyLive === true && typeof testAccount === 'function') {
          try { await checks?.run?.({ id: account.id, force: true, source: 'login' }); } catch { /* best-effort pre-check */ }
          const preAccount = typeof store.list === 'function' ? store.list().find(a => a.id === account.id) : account;
          if (!isEligibleForLiveVerify(preAccount)) {
            const diagStatus = preAccount?.diagnostics?.routingStatus || preAccount?.diagnostics?.status || preAccount?.health?.reason || null;
            liveVerification = {
              ok: false,
              skipped: true,
              ...(diagStatus ? { restriction: diagStatus } : {}),
              error: diagStatus ? `account restricted (${diagStatus})` : 'account not eligible for live test',
            };
          } else {
            let live;
            try {
              live = await testAccount(account.id);
            } catch (err) {
              live = { ok: false, error: err?.message || 'live test failed' };
            }
            store.recordEvent?.({
              accountId: account.id,
              client: 'dashboard-test',
              model: live.model,
              outcome: live.ok ? 'success' : 'test_failed',
              durationMs: live.ms || 0,
            });
            const appealUrl = safeAgyLink(live.appealUrl, true);
            const validationUrl = safeAgyLink(live.validationUrl, false);
            liveVerification = {
              ok: Boolean(live.ok),
              ...(live.ms != null ? { ms: live.ms } : {}),
              ...(live.model ? { model: live.model } : {}),
              ...(!live.ok && live.error ? { error: live.error } : {}),
              ...(live.restriction ? { restriction: live.restriction } : {}),
              ...(appealUrl ? { appealUrl } : {}),
              ...(validationUrl ? { validationUrl } : {}),
            };
          }
        }
        const finalAccount = (liveVerification && typeof store.list === 'function')
          ? (store.list({ includeCliQuota: true }).find(a => a.id === account.id) || account)
          : account;
        sendJson(res, 200, { ok: true, account: finalAccount, ...(liveVerification ? { liveVerification } : {}) });
        return true;
      }
      case 'login/cancel':
        sendJson(res, 200, { ok: logins.cancel(body.loginId) });
        return true;
      case 'accounts/remove':
        { const done = store.remove(body.id); sendJson(res, done ? 200 : 404, done ? { ok: true } : { ok: false, error: 'no such AGY account' }); }
        return true;
      case 'accounts/remove-banned':
        { const removed = typeof store.removeBanned === 'function' ? store.removeBanned() : []; sendJson(res, 200, { ok: true, removed, count: removed.length }); }
        return true;
      case 'policy/tier-routing': {
        if (typeof store.setTierRouting !== 'function') {
          sendJson(res, 501, { ok: false, error: 'AGY tier routing is not supported by this store' });
          return true;
        }
        const mode = store.setTierRouting(body.mode);
        if (!mode) {
          sendJson(res, 400, { ok: false, error: `mode must be one of: ${AGY_TIER_ROUTING_MODES.join(', ')}` });
          return true;
        }
        sendJson(res, 200, { ok: true, tierRouting: mode });
        return true;
      }
      case 'accounts/enable':
        { const done = store.setEnabled(body.id, body.enabled); sendJson(res, done ? 200 : 404, done ? { ok: true } : { ok: false, error: 'no such AGY account' }); }
        return true;
      case 'accounts/rename':
        if (typeof body.id !== 'string' || !store._find(body.id)) { sendJson(res, 404, { ok: false, error: 'no such AGY account' }); return true; }
        { const done = store.rename(body.id, body.name); sendJson(res, done ? 200 : 400, done ? { ok: true } : { ok: false, error: 'name must be a string of at most 100 characters' }); }
        return true;
      case 'accounts/pin':
        { const done = store.pin(typeof body.id === 'string' ? body.id : null); sendJson(res, done ? 200 : 404, done ? { ok: true } : { ok: false, error: 'no such AGY account' }); }
        return true;
      case 'accounts/reorder':
        { const done = store.reorder(body.ids); sendJson(res, done ? 200 : 400, done ? { ok: true } : { ok: false, error: '"ids" must be a list' }); }
        return true;
      case 'accounts/test': {
        if (typeof body.id !== 'string' || !body.id) { sendJson(res, 400, { ok: false, error: '"id" is required' }); return true; }
        if (!store.list().some(a => a.id === body.id)) { sendJson(res, 404, { ok: false, error: 'no such AGY account' }); return true; }
        if (!testAccount) { sendJson(res, 501, { ok: false, error: 'AGY test is not available' }); return true; }
        const result = await testAccount(body.id);
        store.recordEvent({ accountId: body.id, client: 'dashboard-test', model: result.model,
          outcome: result.ok ? 'success' : 'test_failed', durationMs: result.ms || 0 });
        const appealUrl = safeAgyLink(result.appealUrl, true);
        const validationUrl = safeAgyLink(result.validationUrl, false);
        sendJson(res, 200, result.ok
          ? { ok: true, ms: result.ms, model: result.model }
          : {
              ok: false,
              error: result.error,
              ...(result.ms != null ? { ms: result.ms } : {}),
              ...(result.restriction ? { restriction: result.restriction } : {}),
              ...(appealUrl ? { appealUrl } : {}),
              ...(validationUrl ? { validationUrl } : {}),
            });
        return true;
      }
      case 'accounts/subscription': {
        if (typeof body.id !== 'string' || !store._find(body.id)) { sendJson(res, 404, { ok: false, error: 'no such AGY account' }); return true; }
        if (!refreshSubscription) { sendJson(res, 501, { ok: false, error: 'AGY subscription refresh is not available' }); return true; }
        sendJson(res, 200, await refreshSubscription(body.id));
        return true;
      }
      case 'accounts/clear-health':
        { const done = store.clearHealth(body.id); sendJson(res, done ? 200 : 404, { ok: done }); }
        return true;
      case 'accounts/clear-quota':
        { const done = store.clearQuota(body.id); sendJson(res, done ? 200 : 404, done ? { ok: true } : { ok: false, error: 'no such AGY account' }); }
        return true;
      default:
        sendJson(res, 404, { ok: false, error: 'unknown AGY action' });
        return true;
    }
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
    return true;
  }
}
