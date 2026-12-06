// @ts-check
// Builds a T3 Code HTTP Quota Source v1 payload (`{ version: 1, accounts: [...] }`)
// matching `packages/contracts/src/providerUsageLimits.ts` in pingdotgg/t3code.
// Exposes only privacy-safe aggregated pool windows and the caller's own key budget
// (never account emails, raw names, tokens, or other clients' usage).

import { quotaTier } from './quota-summary.js';

const PROVIDER_INSTANCE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const DEFAULT_INSTANCE_IDS = Object.freeze({
  anthropic: 'claudeAgent',
  codex: 'codex',
  agy: 'antigravity',
});

/**
 * Clamp and round a 0..100 utilization percentage to 1 decimal place.
 *
 * @param {number} value
 * @returns {number}
 */
function clampPercent(value) {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10) / 10;
}

/**
 * Normalize a Unix timestamp (ms) into an ISO-8601 string if it lies in the future
 * (or is a valid finite timestamp).
 *
 * @param {number | null | undefined} ms
 * @param {number} now
 * @returns {string | undefined}
 */
function toFutureIso(ms, now) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms <= now) return undefined;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * Resolve an optional T3 Code `providerInstanceId` from query params.
 * Passing `"none"` explicitly leaves the account unbound.
 *
 * @param {URLSearchParams | null | undefined} query
 * @param {string} paramName
 * @param {string} fallback
 * @returns {string | undefined}
 */
function resolveInstanceId(query, paramName, fallback) {
  const raw = query?.get(paramName)?.trim();
  if (!raw) return fallback;
  if (raw.toLowerCase() === 'none') return undefined;
  return PROVIDER_INSTANCE_ID_RE.test(raw) ? raw : fallback;
}

/**
 * Check whether the authenticated client policy permits viewing a provider pool.
 *
 * @param {Record<string, any> | null | undefined} clientEntry
 * @param {'anthropic' | 'codex' | 'agy'} provider
 * @returns {boolean}
 */
function isProviderAllowed(clientEntry, provider) {
  const allowed = clientEntry?.allowedProviders;
  if (!Array.isArray(allowed) || allowed.length === 0) return true;
  return allowed.includes(provider);
}

/**
 * Aggregate a single quota bucket across enabled accounts for a provider pool.
 * Uses Claude tier weight when available (defaulting to 1 for Codex / unknown tiers).
 *
 * @param {Array<Record<string, any>>} accounts
 * @param {'unified5h' | 'unified7d'} field
 * @param {'unified5hReset' | 'unified7dReset'} resetField
 * @param {number} now
 * @returns {{ usedPercent: number, resetsAt?: string } | null}
 */
function aggregateStandardWindow(accounts, field, resetField, now) {
  let capacityWeight = 0;
  let usedWeight = 0;
  let earliestReset = null;

  for (const account of accounts) {
    const q = account?.quota;
    if (!q || typeof q[field] !== 'number' || !Number.isFinite(q[field])) continue;
    const resetMs = typeof q[resetField] === 'number' && Number.isFinite(q[resetField]) ? q[resetField] : null;
    if (resetMs != null && resetMs <= now) continue;

    const tierWeight = quotaTier(account).weight;
    const weight = typeof tierWeight === 'number' && tierWeight > 0 ? tierWeight : 1;
    const boundedUtil = Math.max(0, Math.min(1, q[field]));

    capacityWeight += weight;
    usedWeight += weight * boundedUtil;
    if (resetMs != null && resetMs > now && (earliestReset == null || resetMs < earliestReset)) {
      earliestReset = resetMs;
    }
  }

  if (capacityWeight <= 0) return null;
  const resetsAt = toFutureIso(earliestReset, now);
  return {
    usedPercent: clampPercent((usedWeight / capacityWeight) * 100),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/**
 * Build a T3 Code `HttpQuotaAccount` entry for a standard provider pool (Claude or Codex).
 *
 * @param {{
 *   id: string,
 *   displayName: string,
 *   providerInstanceId?: string,
 *   accounts: Array<Record<string, any>>,
 *   now: number,
 * }} input
 * @returns {Record<string, any> | null}
 */
function buildStandardPoolAccount({ id, displayName, providerInstanceId, accounts, now }) {
  const enabled = accounts.filter((a) => a && !a.disabled);
  if (enabled.length === 0) return null;

  const readyCount = enabled.filter(
    (a) => a.unavailable == null && a.status !== 'error' && a.status !== 'auth',
  ).length;

  const windows = [];
  const win5h = aggregateStandardWindow(enabled, 'unified5h', 'unified5hReset', now);
  if (win5h) {
    windows.push({
      id: 'session-5h',
      kind: 'session',
      label: '5-hour session',
      usedPercent: win5h.usedPercent,
      ...(win5h.resetsAt ? { resetsAt: win5h.resetsAt } : {}),
    });
  }

  const win7d = aggregateStandardWindow(enabled, 'unified7d', 'unified7dReset', now);
  if (win7d) {
    windows.push({
      id: 'weekly-7d',
      kind: 'weekly',
      label: '7-day weekly',
      usedPercent: win7d.usedPercent,
      ...(win7d.resetsAt ? { resetsAt: win7d.resetsAt } : {}),
    });
  }

  if (windows.length === 0) return null;

  return {
    id,
    label: `AgentLB · ${displayName} (${readyCount}/${enabled.length} ready)`,
    ...(providerInstanceId ? { providerInstanceId } : {}),
    windows,
  };
}

/**
 * Aggregate a single AGY quota window (`fiveHour` or `weekly`) from `quotaGroups`.
 * Prefers fresh readings when any exist, falling back to stale readings if all are stale.
 *
 * @param {Array<Record<string, any>>} accounts
 * @param {'fiveHour' | 'weekly'} slot
 * @param {number} now
 * @returns {{ usedPercent: number, resetsAt?: string } | null}
 */
function aggregateAgySlot(accounts, slot, now) {
  /** @type {Array<{ remaining: number, resetAt: number | null, stale: boolean }>} */
  const readings = [];
  for (const account of accounts) {
    const groups = Array.isArray(account?.quotaGroups) ? account.quotaGroups : [];
    const geminiGroup = groups.find((g) => g && g.id === 'gemini');
    const slotReading = Array.isArray(geminiGroup?.readings)
      ? geminiGroup.readings.find((r) => r && r.slot === slot)
      : null;
    if (!slotReading || typeof slotReading.remaining !== 'number' || !Number.isFinite(slotReading.remaining)) {
      continue;
    }
    const resetAt = typeof slotReading.resetAt === 'number' && Number.isFinite(slotReading.resetAt)
      ? slotReading.resetAt
      : null;
    if (resetAt != null && resetAt <= now) continue;
    readings.push({
      remaining: Math.max(0, Math.min(1, slotReading.remaining)),
      resetAt,
      stale: Boolean(slotReading.stale),
    });
  }

  if (readings.length === 0) return null;
  const fresh = readings.filter((r) => !r.stale);
  const selected = fresh.length > 0 ? fresh : readings;

  let totalUsed = 0;
  let earliestReset = null;
  for (const r of selected) {
    totalUsed += 1 - r.remaining;
    if (r.resetAt != null && r.resetAt > now && (earliestReset == null || r.resetAt < earliestReset)) {
      earliestReset = r.resetAt;
    }
  }

  const resetsAt = toFutureIso(earliestReset, now);
  return {
    usedPercent: clampPercent((totalUsed / selected.length) * 100),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/**
 * Build a T3 Code `HttpQuotaAccount` entry for the AGY / Antigravity pool.
 *
 * @param {{
 *   accounts: Array<Record<string, any>>,
 *   providerInstanceId?: string,
 *   now: number,
 * }} input
 * @returns {Record<string, any> | null}
 */
function buildAgyPoolAccount({ accounts, providerInstanceId, now }) {
  const enabled = accounts.filter((a) => a && a.enabled !== false);
  if (enabled.length === 0) return null;

  const readyCount = enabled.filter((a) => a.status !== 'error' && a.status !== 'disabled').length;
  const windows = [];

  const win5h = aggregateAgySlot(enabled, 'fiveHour', now);
  if (win5h) {
    windows.push({
      id: 'session-5h',
      kind: 'session',
      label: '5-hour session',
      usedPercent: win5h.usedPercent,
      ...(win5h.resetsAt ? { resetsAt: win5h.resetsAt } : {}),
    });
  }

  const win7d = aggregateAgySlot(enabled, 'weekly', now);
  if (win7d) {
    windows.push({
      id: 'weekly-7d',
      kind: 'weekly',
      label: '7-day weekly',
      usedPercent: win7d.usedPercent,
      ...(win7d.resetsAt ? { resetsAt: win7d.resetsAt } : {}),
    });
  }

  if (windows.length === 0) return null;

  return {
    id: 'agentlb-agy',
    label: `AgentLB · Antigravity (${readyCount}/${enabled.length} ready)`,
    ...(providerInstanceId ? { providerInstanceId } : {}),
    windows,
  };
}

/**
 * Build a T3 Code `HttpQuotaAccount` entry for the caller's own USD budget caps.
 *
 * @param {Record<string, any> | null | undefined} budget
 * @param {number} now
 * @returns {Record<string, any> | null}
 */
function buildClientBudgetAccount(budget, now) {
  if (!budget) return null;
  const nowDate = new Date(now);
  const windows = [];

  if (typeof budget.maxDailyUsd === 'number' && Number.isFinite(budget.maxDailyUsd) && budget.maxDailyUsd > 0) {
    const nextUtcMidnight = new Date(
      Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate() + 1),
    ).toISOString();
    const usedPercent = clampPercent(((budget.dailyCostUsd || 0) / budget.maxDailyUsd) * 100);
    windows.push({
      id: 'daily-usd',
      kind: 'other',
      label: `Daily budget ($${budget.maxDailyUsd.toFixed(2)})`,
      usedPercent,
      resetsAt: nextUtcMidnight,
    });
  }

  if (typeof budget.maxMonthlyUsd === 'number' && Number.isFinite(budget.maxMonthlyUsd) && budget.maxMonthlyUsd > 0) {
    const nextUtcMonth = new Date(
      Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1),
    ).toISOString();
    const usedPercent = clampPercent(((budget.monthlyCostUsd || 0) / budget.maxMonthlyUsd) * 100);
    windows.push({
      id: 'monthly-usd',
      kind: 'monthly',
      label: `Monthly budget ($${budget.maxMonthlyUsd.toFixed(2)})`,
      usedPercent,
      resetsAt: nextUtcMonth,
    });
  }

  if (windows.length === 0) return null;

  return {
    id: 'agentlb-budget',
    label: 'AgentLB · Station Budget',
    windows,
  };
}

/**
 * Build a T3 Code HTTP Quota Source v1 response payload.
 *
 * @param {{
 *   accountStatus?: { accounts?: Array<Record<string, any>> } | null,
 *   agyAccounts?: Array<Record<string, any>> | null,
 *   clientEntry?: Record<string, any> | null,
 *   clientBudget?: Record<string, any> | null,
 *   query?: URLSearchParams | null,
 *   now?: number,
 * }} input
 * @returns {{ version: 1, accounts: Array<Record<string, any>> }}
 */
export function buildT3CodeUsageResponse({
  accountStatus = null,
  agyAccounts = null,
  clientEntry = null,
  clientBudget = null,
  query = null,
  now = Date.now(),
} = {}) {
  const rawAccounts = Array.isArray(accountStatus?.accounts) ? accountStatus.accounts : [];
  const claudeAccounts = rawAccounts.filter((a) => (a?.provider || 'anthropic') === 'anthropic');
  const codexAccounts = rawAccounts.filter((a) => a?.provider === 'codex');

  const accounts = [];

  if (isProviderAllowed(clientEntry, 'anthropic')) {
    const claudeEntry = buildStandardPoolAccount({
      id: 'agentlb-claude',
      displayName: 'Claude',
      providerInstanceId: resolveInstanceId(query, 'claudeInstanceId', DEFAULT_INSTANCE_IDS.anthropic),
      accounts: claudeAccounts,
      now,
    });
    if (claudeEntry) accounts.push(claudeEntry);
  }

  if (isProviderAllowed(clientEntry, 'codex')) {
    const codexEntry = buildStandardPoolAccount({
      id: 'agentlb-codex',
      displayName: 'Codex',
      providerInstanceId: resolveInstanceId(query, 'codexInstanceId', DEFAULT_INSTANCE_IDS.codex),
      accounts: codexAccounts,
      now,
    });
    if (codexEntry) accounts.push(codexEntry);
  }

  if (isProviderAllowed(clientEntry, 'agy') && Array.isArray(agyAccounts) && agyAccounts.length > 0) {
    const agyEntry = buildAgyPoolAccount({
      accounts: agyAccounts,
      providerInstanceId: resolveInstanceId(query, 'agyInstanceId', DEFAULT_INSTANCE_IDS.agy),
      now,
    });
    if (agyEntry) accounts.push(agyEntry);
  }

  const budgetEntry = buildClientBudgetAccount(clientBudget, now);
  if (budgetEntry) accounts.push(budgetEntry);

  return {
    version: 1,
    accounts,
  };
}
