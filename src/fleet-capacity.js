// @ts-check
// Phase 32 (OBS-32-01, OBS-32-02):
// - Deterministic Prompt-Cache analytics (hit ratio, estimated USD savings,
//   cache-breaking rotations per client, project, and account).
// - Aggregate 5h / 24h Fleet Capacity Planner across Claude, Codex, AGY Ultra,
//   AGY Plus/Pro, and BYOK tiers (pure read-only, zero secrets/PII).

import { DEFAULT_RATE, resolveModelRate } from './cost-estimator.js';
import { isApiKeyAccount, providerOf } from './provider.js';

const AGY_RESTRICTED_STATUSES = new Set([
  'auth_invalid',
  'forbidden',
  'validation_required',
  'subscription_required',
  'tos_violation',
]);

/**
 * Compute Prompt-Cache hit ratio and estimated USD savings for a single token
 * counter bucket. Uses Anthropic-equivalent cache read savings
 * (`inputRate - cacheReadRate` per 1M cached read tokens).
 *
 * @param {{ inputTokens?: number, cacheReadTokens?: number, cacheCreationTokens?: number, failovers?: number, cacheBreaks?: number, requests?: number } | null | undefined} entry
 * @param {string | null | undefined} [modelHint]
 */
export function computeCacheEntryMetrics(entry, modelHint = null) {
  const inputTokens = Math.max(0, Number(entry?.inputTokens) || 0);
  const cacheReadTokens = Math.max(0, Number(entry?.cacheReadTokens) || 0);
  const cacheCreationTokens = Math.max(0, Number(entry?.cacheCreationTokens) || 0);
  const totalInputDenominator = inputTokens + cacheReadTokens + cacheCreationTokens;
  const cacheHitRatio = totalInputDenominator > 0
    ? Math.round((cacheReadTokens / totalInputDenominator) * 10_000) / 10_000
    : 0;

  const rate = modelHint ? resolveModelRate(modelHint) : DEFAULT_RATE;
  const savedPerM = Math.max(0, rate.input - rate.cacheRead);
  const grossSavingsUsd = (cacheReadTokens / 1_000_000) * savedPerM;
  const creationExtraPerM = Math.max(0, rate.cacheCreation - rate.input);
  const creationOverheadUsd = (cacheCreationTokens / 1_000_000) * creationExtraPerM;
  const netSavingsUsd = Math.max(0, grossSavingsUsd - creationOverheadUsd);

  const cacheBreaks = Math.max(0, Number(entry?.cacheBreaks ?? entry?.failovers) || 0);
  const requests = Math.max(0, Number(entry?.requests) || 0);

  return {
    requests,
    inputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheHitRatio,
    cacheHitPct: Math.round(cacheHitRatio * 1000) / 10,
    grossSavingsUsd: Math.round(grossSavingsUsd * 10_000) / 10_000,
    estimatedSavingsUsd: Math.round(netSavingsUsd * 10_000) / 10_000,
    cacheBreaks,
  };
}

/**
 * Build a complete Prompt-Cache analytics report (totals + byClient +
 * byProject + byAccount) from an `AnalyticsStore.query()` payload.
 *
 * @param {any} analyticsPayload
 */
export function computePromptCacheAnalytics(analyticsPayload) {
  const totals = computeCacheEntryMetrics(analyticsPayload?.totals || {});

  /** @param {Record<string, any> | null | undefined} mapObj */
  const mapRows = (mapObj) => {
    if (!mapObj || typeof mapObj !== 'object') return [];
    const out = [];
    for (const [name, raw] of Object.entries(mapObj)) {
      if (!name || !raw || typeof raw !== 'object') continue;
      const metrics = computeCacheEntryMetrics(raw);
      out.push({ name, ...metrics });
    }
    out.sort((a, b) => (b.cacheReadTokens - a.cacheReadTokens) || (b.requests - a.requests) || a.name.localeCompare(b.name));
    return out;
  };

  return {
    ...totals,
    byClient: mapRows(analyticsPayload?.byClient),
    byProject: mapRows(analyticsPayload?.byProject),
    byAccount: mapRows(analyticsPayload?.byAccount),
  };
}

/**
 * Classify an AGY account as `'agy_ultra'` or `'agy_plus'` based on
 * subscription or diagnostics plan telemetry.
 *
 * @param {any} agyAccount
 * @returns {'agy_ultra' | 'agy_plus'}
 */
function classifyAgyTier(agyAccount) {
  const tierId = String(
    agyAccount?.subscription?.id ||
    agyAccount?.diagnostics?.telemetry?.plan?.data?.tierId ||
    agyAccount?.subscription?.name ||
    '',
  ).toLowerCase();
  return tierId.includes('ultra') ? 'agy_ultra' : 'agy_plus';
}

/**
 * Extract 5h and 7d remaining headroom (0..1) and soonest reset timestamp from
 * an AGY account snapshot.
 *
 * @param {any} agyAccount
 * @param {number} now
 */
function extractAgyHeadroom(agyAccount, now) {
  const diagStatus = agyAccount?.diagnostics?.routingStatus || agyAccount?.diagnostics?.status || null;
  const restricted = Boolean(diagStatus && AGY_RESTRICTED_STATUSES.has(diagStatus));
  const healthBlocked = Boolean(
    agyAccount?.health?.requiresReview ||
    (agyAccount?.health?.until && agyAccount.health.until > now),
  );
  const quotaSpent = Boolean(agyAccount?.quotaUntil && agyAccount.quotaUntil > now);

  if (restricted || healthBlocked) {
    return { healthy: false, rem5h: 0, rem24h: 0, nextResetAt: agyAccount?.health?.until || null };
  }

  let rem5h = quotaSpent ? 0 : 1;
  let rem7d = 1;
  let nextResetAt = quotaSpent ? agyAccount.quotaUntil : null;

  const telemetry = agyAccount?.diagnostics?.telemetry;
  const sources = [telemetry?.cliQuota, telemetry?.quotaSummary];
  for (const src of sources) {
    if (!src || src.stale || !Array.isArray(src.data)) continue;
    for (const b of src.data) {
      if (!b || b.stale === true || typeof b.remainingFraction !== 'number' || !Number.isFinite(b.remainingFraction)) continue;
      const frac = Math.max(0, Math.min(1, b.remainingFraction));
      const label = [b.groupName, b.groupId, b.id, b.modelId].filter(Boolean).join(' ').toLowerCase();
      const resetAt = typeof b.resetAt === 'number' && Number.isFinite(b.resetAt) && b.resetAt > now ? b.resetAt : null;
      const is5h = label.includes('5h');
      const is7d = !is5h && (
        label.includes('week') ||
        label.includes('7d') ||
        (resetAt != null && resetAt - now > 6 * 3_600_000)
      );
      if (is5h) {
        rem5h = Math.min(rem5h, frac);
        if (resetAt && (!nextResetAt || resetAt < nextResetAt)) nextResetAt = resetAt;
      } else if (is7d) {
        rem7d = Math.min(rem7d, frac);
      } else {
        rem5h = Math.min(rem5h, frac);
        if (resetAt && (!nextResetAt || resetAt < nextResetAt)) nextResetAt = resetAt;
      }
    }
  }

  // Over 24h, a 5h rolling window resets ~4.8x; aggregate 24h capacity is bounded
  // by 7d remaining headroom and weighted toward recovered 5h windows.
  const recovered5hFactor = quotaSpent ? 0.65 : (0.5 + 0.5 * rem5h);
  const rem24h = Math.max(0, Math.min(1, Math.min(rem7d, recovered5hFactor)));

  return {
    healthy: !quotaSpent,
    rem5h: Math.round(rem5h * 10_000) / 10_000,
    rem24h: Math.round(rem24h * 10_000) / 10_000,
    nextResetAt,
  };
}

/**
 * Extract 5h and 24h remaining headroom (0..1) from an AccountManager account.
 *
 * @param {any} acct
 * @param {any} accountManager
 * @param {number} now
 */
function extractPoolAccountHeadroom(acct, accountManager, now) {
  const errObj = acct?.lastError && typeof acct.lastError === 'object' ? acct.lastError : null;
  const deadRefresh = Boolean(
    acct?.deadRefreshToken ||
    (acct?._deadRefreshToken && (!acct.refreshToken || acct._deadRefreshToken === acct.refreshToken)),
  );
  const authBlocked = Boolean(
    deadRefresh ||
    acct?.status === 'auth' ||
    acct?.status === 'error' ||
    acct?.unavailable === 'auth' ||
    acct?.unavailable === 'unauthorized' ||
    errObj?.reason === 'auth' ||
    errObj?.reason === 'unauthorized' ||
    errObj?.status === 401,
  );
  const bq = acct?.backendQuota;
  const balanceExhausted = Boolean(
    (typeof bq?.balance === 'number' && Number.isFinite(bq.balance) && bq.balance <= 0) ||
    (typeof bq?.text === 'string' && /\((?:exhausted|invalid|unavailable)\)/i.test(bq.text)),
  );

  if (authBlocked || balanceExhausted) {
    return { healthy: false, rem5h: 0, rem24h: 0, nextResetAt: null };
  }

  const rateLimited = Boolean(acct?.rateLimitedUntil && acct.rateLimitedUntil > now);
  const eq = typeof accountManager?._effectiveQuotaReadOnly === 'function'
    ? accountManager._effectiveQuotaReadOnly(acct, now)
    : (acct?.quota || {});

  const u5 = typeof eq?.unified5h === 'number' && Number.isFinite(eq.unified5h) ? Math.max(0, Math.min(1, eq.unified5h)) : null;
  const u7 = typeof eq?.unified7d === 'number' && Number.isFinite(eq.unified7d) ? Math.max(0, Math.min(1, eq.unified7d)) : null;
  const r5 = typeof eq?.unified5hReset === 'number' && Number.isFinite(eq.unified5hReset) && eq.unified5hReset > now ? eq.unified5hReset : null;

  const isRejected = eq?.unifiedStatus === 'rejected' || eq?.status === 'rejected';
  const quotaRejected = isRejected || (u5 != null && u5 >= 0.99) || (u7 != null && u7 >= 0.99);
  const healthy = !rateLimited && !quotaRejected;

  const rem5h = rateLimited || isRejected
    ? 0
    : (u5 != null ? Math.max(0, 1 - u5) : 1);
  const rem7d = u7 != null ? Math.max(0, 1 - u7) : 1;
  const rem24h = Math.max(0, Math.min(1, Math.min(rem7d, 0.5 + 0.5 * rem5h)));

  const nextResetAt = (rateLimited && acct.rateLimitedUntil)
    ? acct.rateLimitedUntil
    : (r5 || null);

  return {
    healthy,
    rem5h: Math.round(rem5h * 10_000) / 10_000,
    rem24h: Math.round(rem24h * 10_000) / 10_000,
    nextResetAt,
  };
}

/**
 * Compute aggregate 5h and 24h fleet capacity across Claude, Codex, AGY Ultra,
 * AGY Plus, and BYOK tiers (OBS-32-02). Strictly read-only, zero secrets/PII.
 *
 * @param {{
 *   accountManager?: any,
 *   agyAccounts?: any[],
 *   museSummary?: any,
 *   now?: number,
 * }} [params]
 */
export function computeFleetCapacity({
  accountManager = null,
  agyAccounts = [],
  museSummary = null,
  now = Date.now(),
} = {}) {
  /** @type {Record<string, { tier: string, label: string, enabled: number, healthy: number, sum5h: number, sum24h: number, nextResetAt: number | null }>} */
  const buckets = {
    claude: { tier: 'claude', label: 'Claude', enabled: 0, healthy: 0, sum5h: 0, sum24h: 0, nextResetAt: null },
    codex: { tier: 'codex', label: 'Codex', enabled: 0, healthy: 0, sum5h: 0, sum24h: 0, nextResetAt: null },
    agy_ultra: { tier: 'agy_ultra', label: 'AGY Ultra', enabled: 0, healthy: 0, sum5h: 0, sum24h: 0, nextResetAt: null },
    agy_plus: { tier: 'agy_plus', label: 'AGY Plus', enabled: 0, healthy: 0, sum5h: 0, sum24h: 0, nextResetAt: null },
    byok: { tier: 'byok', label: 'BYOK', enabled: 0, healthy: 0, sum5h: 0, sum24h: 0, nextResetAt: null },
  };

  /** @param {string} tierKey @param {{ healthy: boolean, rem5h: number, rem24h: number, nextResetAt: number | null }} stats */
  const add = (tierKey, stats) => {
    const b = buckets[tierKey];
    if (!b) return;
    b.enabled += 1;
    if (stats.healthy) b.healthy += 1;
    b.sum5h += stats.rem5h;
    b.sum24h += stats.rem24h;
    if (stats.nextResetAt && (!b.nextResetAt || stats.nextResetAt < b.nextResetAt)) {
      b.nextResetAt = stats.nextResetAt;
    }
  };

  const poolAccounts = Array.isArray(accountManager?.accounts) ? accountManager.accounts : [];
  for (const acct of poolAccounts) {
    if (!acct || acct.disabled) continue;
    const isByok = isApiKeyAccount(acct) && Boolean(acct.upstream || acct.preset);
    const tierKey = isByok ? 'byok' : (providerOf(acct) === 'codex' ? 'codex' : 'claude');
    add(tierKey, extractPoolAccountHeadroom(acct, accountManager, now));
  }

  for (const agy of Array.isArray(agyAccounts) ? agyAccounts : []) {
    if (!agy || agy.enabled === false) continue;
    const tierKey = classifyAgyTier(agy);
    add(tierKey, extractAgyHeadroom(agy, now));
  }

  let totalEnabled = 0;
  let totalHealthy = 0;
  let totalSum5h = 0;
  let totalSum24h = 0;
  let soonestResetAt = null;

  /** @type {Record<string, any>} */
  const tiers = {};
  for (const [key, b] of Object.entries(buckets)) {
    totalEnabled += b.enabled;
    totalHealthy += b.healthy;
    totalSum5h += b.sum5h;
    totalSum24h += b.sum24h;
    if (b.nextResetAt && (!soonestResetAt || b.nextResetAt < soonestResetAt)) {
      soonestResetAt = b.nextResetAt;
    }
    const rem5hRatio = b.enabled > 0 ? Math.round((b.sum5h / b.enabled) * 10_000) / 10_000 : 0;
    const rem24hRatio = b.enabled > 0 ? Math.round((b.sum24h / b.enabled) * 10_000) / 10_000 : 0;
    tiers[key] = {
      tier: b.tier,
      label: b.label,
      enabled: b.enabled,
      healthy: b.healthy,
      remaining5hRatio: rem5hRatio,
      remaining5hPct: Math.round(rem5hRatio * 100),
      remaining24hRatio: rem24hRatio,
      remaining24hPct: Math.round(rem24hRatio * 100),
      nextResetAt: b.nextResetAt,
    };
  }

  const overall5hRatio = totalEnabled > 0 ? Math.round((totalSum5h / totalEnabled) * 10_000) / 10_000 : 0;
  const overall24hRatio = totalEnabled > 0 ? Math.round((totalSum24h / totalEnabled) * 10_000) / 10_000 : 0;
  const overall5hPct = Math.round(overall5hRatio * 100);
  const overall24hPct = Math.round(overall24hRatio * 100);

  let status = 'healthy';
  if (totalEnabled === 0 || totalHealthy === 0 || overall5hPct < 15) {
    status = 'critical';
  } else if (overall5hPct < 40 || totalHealthy < totalEnabled) {
    status = 'degraded';
  }

  const muse = museSummary && typeof museSummary === 'object' && museSummary.enabled > 0
    ? {
        enabled: Number(museSummary.enabled) || 0,
        healthy: Number(museSummary.healthy) || 0,
        tokenLimited: Number(museSummary.tokenLimited) || 0,
        loginRequired: Number(museSummary.loginRequired) || 0,
        vpnUnavailable: Number(museSummary.vpnUnavailable) || 0,
        vpnHealthyRegions: Number(museSummary.vpnHealthyRegions) || 0,
        vpnTotalRegions: Number(museSummary.vpnTotalRegions) || 0,
      }
    : null;

  return {
    computedAt: new Date(now).toISOString(),
    overall: {
      status,
      enabledAccounts: totalEnabled,
      healthyAccounts: totalHealthy,
      remaining5hRatio: overall5hRatio,
      remaining5hPct: overall5hPct,
      remaining24hRatio: overall24hRatio,
      remaining24hPct: overall24hPct,
      nextResetAt: soonestResetAt,
    },
    tiers,
    ...(muse ? { muse } : {}),
  };
}
