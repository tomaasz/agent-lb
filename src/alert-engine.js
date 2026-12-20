// Structured operational alert evaluator (`OBS-03`).
// Single deterministic read-only source of truth shared by `/api/alerts`,
// `/alerts`, `/metrics` (`agentlb_alert`), and `AlertNotifier`.
//
// Strictly read-only: NEVER spawns AGY workers, calls `ensureAgy()`, triggers
// paid probes, or emits credentials/tokens/API keys.

import { normalizeExpiresAt } from './oauth.js';
import { stableAccountKey } from './account-id.js';

export const DEFAULT_ALERT_THRESHOLDS = Object.freeze({
  poolQuota: 0.90,
  ttftSpikeMs: 15_000,
  ttftMinSamples: 3,
  eventLoopLagMs: 500,
  agyQueueSaturation: 0.75,
  oauthExpiryWarnSeconds: 3600,
  clientKeyExpiryWarnSeconds: 604_800,
  prepaidBalanceWarnUsd: 1.0,
  minHealthyAccountsPerProvider: 1,
});

const NO_REFRESH_WARN_MS = 24 * 3600_000;

function finitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function round4(value) {
  return Math.round(value * 10_000) / 10_000;
}

export class AlertEngine {
  constructor({
    getMetrics = null,
    getAccountManager = null,
    getConfig = null,
    getEventLoopStatus = null,
    getAgyReadOnly = null,
    getAgyQueueStats = null,
    getMuseReadOnly = null,
    getClientUsage = null,
    includeExtendedRules = undefined,
    thresholds = {},
    now = () => Date.now(),
  } = {}) {
    this._getMetrics = getMetrics;
    this._getAccountManager = getAccountManager;
    this._getConfig = getConfig;
    this._getEventLoopStatus = getEventLoopStatus;
    this._getAgyReadOnly = getAgyReadOnly;
    this._getAgyQueueStats = getAgyQueueStats;
    this._getMuseReadOnly = getMuseReadOnly;
    this._getClientUsage = getClientUsage;
    this._includeExtendedRules = includeExtendedRules === true;
    this._now = now;
    this._since = new Map();
    this._thresholds = { ...DEFAULT_ALERT_THRESHOLDS };
    this.configure(thresholds);
  }

  configure(nextThresholds) {
    const merged = { ...DEFAULT_ALERT_THRESHOLDS };
    if (nextThresholds && typeof nextThresholds === 'object') {
      if (finitePositive(nextThresholds.poolQuota) && nextThresholds.poolQuota <= 1) {
        merged.poolQuota = nextThresholds.poolQuota;
      }
      if (finitePositive(nextThresholds.ttftSpikeMs)) {
        merged.ttftSpikeMs = nextThresholds.ttftSpikeMs;
      }
      if (Number.isInteger(nextThresholds.ttftMinSamples) && nextThresholds.ttftMinSamples >= 1) {
        merged.ttftMinSamples = nextThresholds.ttftMinSamples;
      }
      if (finitePositive(nextThresholds.eventLoopLagMs)) {
        merged.eventLoopLagMs = nextThresholds.eventLoopLagMs;
      }
      if (finitePositive(nextThresholds.agyQueueSaturation) && nextThresholds.agyQueueSaturation <= 1) {
        merged.agyQueueSaturation = nextThresholds.agyQueueSaturation;
      }
      if (finitePositive(nextThresholds.oauthExpiryWarnSeconds)) {
        merged.oauthExpiryWarnSeconds = nextThresholds.oauthExpiryWarnSeconds;
      }
      if (finitePositive(nextThresholds.clientKeyExpiryWarnSeconds)) {
        merged.clientKeyExpiryWarnSeconds = nextThresholds.clientKeyExpiryWarnSeconds;
      }
      if (typeof nextThresholds.prepaidBalanceWarnUsd === 'number' && Number.isFinite(nextThresholds.prepaidBalanceWarnUsd) && nextThresholds.prepaidBalanceWarnUsd >= 0) {
        merged.prepaidBalanceWarnUsd = nextThresholds.prepaidBalanceWarnUsd;
      }
      if (Number.isInteger(nextThresholds.minHealthyAccountsPerProvider) && nextThresholds.minHealthyAccountsPerProvider >= 0) {
        merged.minHealthyAccountsPerProvider = nextThresholds.minHealthyAccountsPerProvider;
      }
    }
    this._thresholds = merged;
    return { ...this._thresholds };
  }

  _trackSince(id, firing, currentNow) {
    if (firing) {
      if (!this._since.has(id)) {
        this._since.set(id, new Date(currentNow).toISOString());
      }
      return this._since.get(id);
    }
    this._since.delete(id);
    return null;
  }

  _enabledAccounts() {
    const am = this._getAccountManager?.();
    const list = Array.isArray(am?.accounts) ? am.accounts : [];
    return { am, enabled: list.filter((acct) => acct && !acct.disabled) };
  }

  _evalHighErrorRate(currentNow) {
    const legacy = this._getMetrics?.()?.alerts?.()?.[0];
    const requests = Number(legacy?.requests) || 0;
    const failures = Number(legacy?.failures) || 0;
    const windowSeconds = Number(legacy?.windowSeconds) || 300;
    const firing = Boolean(legacy?.firing);
    const errorRate = requests > 0 ? failures / requests : 0;

    return {
      id: 'high_error_rate',
      name: 'high_error_rate',
      severity: 'critical',
      firing,
      summary: firing
        ? `High error rate: ${failures}/${requests} requests failed (${(errorRate * 100).toFixed(1)}%) over ${windowSeconds}s`
        : `Error rate normal (${failures}/${requests} failures over ${windowSeconds}s)`,
      i18nKey: 'alert.high_error_rate',
      since: this._trackSince('high_error_rate', firing, currentNow),
      requests,
      failures,
      windowSeconds,
      details: {
        requests,
        failures,
        windowSeconds,
        errorRate: round4(errorRate),
      },
    };
  }

  _evalOpenCircuitBreakers(currentNow) {
    const { am, enabled } = this._enabledAccounts();
    const cb = am?.circuitBreaker;
    let openCount = 0;
    let halfOpenCount = 0;
    const affected = [];
    const byProvider = new Map();

    for (const acct of enabled) {
      const provider = acct.provider || 'anthropic';
      let stat = byProvider.get(provider);
      if (!stat) {
        stat = { enabled: 0, open: 0 };
        byProvider.set(provider, stat);
      }
      stat.enabled += 1;

      const key = stableAccountKey(acct);
      const status = cb?.statusForAccount?.(key, currentNow);
      if (status?.state === 'open') {
        openCount += 1;
        stat.open += 1;
        affected.push({
          id: key,
          name: acct.name || key,
          provider,
          openFamilies: Array.isArray(status.openFamilies) ? [...status.openFamilies] : [],
        });
      } else if (status?.state === 'half-open' || status?.state === 'half_open') {
        halfOpenCount += 1;
      }
    }

    const firing = openCount >= 1;
    let allOpenForAnyProvider = false;
    for (const stat of byProvider.values()) {
      if (stat.enabled > 0 && stat.open >= stat.enabled) {
        allOpenForAnyProvider = true;
        break;
      }
    }
    const severity = allOpenForAnyProvider ? 'critical' : 'warning';

    return {
      id: 'open_circuit_breakers',
      name: 'open_circuit_breakers',
      severity,
      firing,
      summary: firing
        ? `${openCount} account circuit breaker(s) open (${halfOpenCount} half-open)`
        : `All account circuit breakers closed (${halfOpenCount} half-open)`,
      i18nKey: 'alert.open_circuit_breakers',
      since: this._trackSince('open_circuit_breakers', firing, currentNow),
      details: {
        openCount,
        halfOpenCount,
        accounts: affected,
      },
    };
  }

  _evalPoolQuotaHigh(currentNow) {
    const { am, enabled } = this._enabledAccounts();
    const threshold = this._thresholds.poolQuota;
    const groups = new Map();
    const highAccounts = [];

    for (const acct of enabled) {
      const util = am?.effectiveQuotaUtilizationReadOnly?.(acct, null, currentNow);
      if (typeof util !== 'number' || !Number.isFinite(util)) continue;
      const provider = acct.provider || 'anthropic';
      let grp = groups.get(provider);
      if (!grp) {
        grp = { sum: 0, min: Infinity, max: -Infinity, count: 0, highCount: 0 };
        groups.set(provider, grp);
      }
      grp.sum += util;
      grp.min = Math.min(grp.min, util);
      grp.max = Math.max(grp.max, util);
      grp.count += 1;
      if (util >= threshold) {
        grp.highCount += 1;
        const key = stableAccountKey(acct);
        highAccounts.push({
          id: key,
          name: acct.name || key,
          provider,
          utilization: round4(util),
        });
      }
    }

    const byProvider = {};
    let firing = false;
    let critical = false;
    const firingProviders = [];

    for (const [provider, grp] of groups) {
      const avg = grp.sum / grp.count;
      const belowCount = grp.count - grp.highCount;
      const providerFiring = avg >= threshold || grp.highCount === grp.count;
      byProvider[provider] = {
        avg: round4(avg),
        min: round4(grp.min),
        max: round4(grp.max),
        count: grp.count,
        highCount: grp.highCount,
        firing: providerFiring,
      };
      if (providerFiring) {
        firing = true;
        firingProviders.push(provider);
        if (grp.min >= 0.95 || belowCount === 0) {
          critical = true;
        }
      }
    }

    return {
      id: 'pool_quota_high',
      name: 'pool_quota_high',
      severity: critical ? 'critical' : 'warning',
      firing,
      summary: firing
        ? `Pool quota utilization high (>= ${(threshold * 100).toFixed(0)}%) on provider(s): ${firingProviders.join(', ')}`
        : `Pool quota utilization within threshold (< ${(threshold * 100).toFixed(0)}%)`,
      i18nKey: 'alert.pool_quota_high',
      since: this._trackSince('pool_quota_high', firing, currentNow),
      details: {
        threshold,
        byProvider,
        highAccounts,
      },
    };
  }

  _evalTtftSpike(currentNow) {
    const { am, enabled } = this._enabledAccounts();
    const thresholdMs = this._thresholds.ttftSpikeMs;
    const minSamples = this._thresholds.ttftMinSamples;
    const tracker = am?.latencyTracker;
    const affected = [];
    let maxP95TtftMs = 0;

    for (const acct of enabled) {
      const key = stableAccountKey(acct);
      const summary = tracker?.accountSummary?.(key, currentNow);
      const byFamily = summary?.byFamily;
      if (!byFamily || typeof byFamily !== 'object') continue;
      const provider = acct.provider || 'anthropic';

      for (const [family, stats] of Object.entries(byFamily)) {
        if (!stats || stats.stale) continue;
        if ((Number(stats.samples) || 0) < minSamples) continue;
        const p95 = Number(stats.p95TtftMs);
        if (!Number.isFinite(p95) || p95 < thresholdMs) continue;
        maxP95TtftMs = Math.max(maxP95TtftMs, p95);
        affected.push({
          id: key,
          name: acct.name || key,
          provider,
          family,
          p95TtftMs: Math.round(p95),
          ewmaTtftMs: Math.round(Number(stats.ewmaTtftMs) || 0),
          samples: stats.samples,
        });
      }
    }

    const firing = affected.length > 0;
    const severity = maxP95TtftMs >= thresholdMs * 2 ? 'critical' : 'warning';

    return {
      id: 'ttft_spike',
      name: 'ttft_spike',
      severity,
      firing,
      summary: firing
        ? `TTFT p95 spike detected: ${Math.round(maxP95TtftMs)}ms across ${affected.length} model family stream(s)`
        : `TTFT p95 within threshold (< ${thresholdMs}ms)`,
      i18nKey: 'alert.ttft_spike',
      since: this._trackSince('ttft_spike', firing, currentNow),
      details: {
        thresholdMs,
        minSamples,
        maxP95TtftMs: Math.round(maxP95TtftMs),
        affected,
      },
    };
  }

  _evalEventLoopLag(currentNow) {
    const thresholdMs = this._thresholds.eventLoopLagMs;
    const st = this._getEventLoopStatus?.() || null;
    const lastLagMs = Number(st?.lastLagMs) || 0;
    const p95LagMs = Number(st?.p95LagMs) || 0;
    const p99LagMs = Number(st?.p99LagMs) || 0;
    const maxLagMs = Number(st?.maxLagMs) || 0;
    const stallCount = Number(st?.stallCount) || 0;
    const lastStallAt = st?.lastStallAt || null;

    const currentPeakMs = Math.max(p99LagMs, lastLagMs);
    const firing = currentPeakMs >= thresholdMs;
    const severity = currentPeakMs >= Math.max(thresholdMs * 4, 2000) ? 'critical' : 'warning';

    return {
      id: 'event_loop_lag',
      name: 'event_loop_lag',
      severity,
      firing,
      summary: firing
        ? `Event loop lag elevated: p99=${p99LagMs}ms, last=${lastLagMs}ms (threshold=${thresholdMs}ms)`
        : `Event loop lag normal: p99=${p99LagMs}ms, last=${lastLagMs}ms`,
      i18nKey: 'alert.event_loop_lag',
      since: this._trackSince('event_loop_lag', firing, currentNow),
      details: {
        thresholdMs,
        lastLagMs,
        p95LagMs,
        p99LagMs,
        maxLagMs,
        stallCount,
        lastStallAt,
      },
    };
  }

  _readPassiveAgyState(currentNow) {
    const direct = this._getAgyQueueStats?.();
    if (direct && typeof direct === 'object') {
      if (direct.initialized === false) return null;
      return {
        queued: Number(direct.queued) || 0,
        maxQueued: Number(direct.maxQueued) || 0,
        enabledAccounts: Number(direct.enabledAccounts) || 0,
        healthyAccounts: Number(direct.healthyAccounts) || 0,
        quotaBlockedAccounts: Number(direct.quotaBlockedAccounts) || 0,
        healthBlockedAccounts: Number(direct.healthBlockedAccounts) || 0,
      };
    }

    const raw = this._getAgyReadOnly?.();
    if (!raw || typeof raw !== 'object') return null;
    const pool = raw.pool || raw.agyPool || null;
    const store = raw.store || raw.agyStore || null;
    if (!pool && !store) return null;

    const queued = Number(pool?.queued) || 0;
    const maxQueued = Number(pool?.maxQueued) || 0;
    const accounts = typeof store?.list === 'function'
      ? store.list()
      : (Array.isArray(raw.accounts) ? raw.accounts : []);

    let enabledAccounts = 0;
    let healthyAccounts = 0;
    let quotaBlockedAccounts = 0;
    let healthBlockedAccounts = 0;

    for (const acct of accounts) {
      if (!acct || acct.enabled === false) continue;
      enabledAccounts += 1;
      const quotaBlocked = Boolean(acct.quotaUntil && acct.quotaUntil > currentNow);
      const healthBlocked = Boolean(acct.health && (acct.health.ok === false || acct.health.healthy === false));
      if (quotaBlocked) quotaBlockedAccounts += 1;
      if (healthBlocked) healthBlockedAccounts += 1;
      if (!quotaBlocked && !healthBlocked) healthyAccounts += 1;
    }

    return {
      queued,
      maxQueued,
      enabledAccounts,
      healthyAccounts,
      quotaBlockedAccounts,
      healthBlockedAccounts,
    };
  }

  _evalAgyQueueSaturation(currentNow) {
    const agy = this._readPassiveAgyState(currentNow);
    if (!agy) {
      return {
        id: 'agy_queue_saturation',
        name: 'agy_queue_saturation',
        severity: 'warning',
        firing: false,
        summary: 'AGY pool not initialized',
        i18nKey: 'alert.agy_queue_saturation',
        since: this._trackSince('agy_queue_saturation', false, currentNow),
        details: {
          initialized: false,
          queued: 0,
          maxQueued: 0,
          saturationRatio: 0,
          enabledAccounts: 0,
          healthyAccounts: 0,
          quotaBlockedAccounts: 0,
          healthBlockedAccounts: 0,
        },
      };
    }

    const saturationRatio = agy.maxQueued > 0 ? agy.queued / agy.maxQueued : 0;
    const saturated = saturationRatio >= this._thresholds.agyQueueSaturation;
    const noHealthy = agy.enabledAccounts > 0 && agy.healthyAccounts === 0;
    const firing = saturated || noHealthy;
    const severity = (saturationRatio >= 0.95 || noHealthy) ? 'critical' : 'warning';

    return {
      id: 'agy_queue_saturation',
      name: 'agy_queue_saturation',
      severity,
      firing,
      summary: firing
        ? (noHealthy
          ? `AGY has 0/${agy.enabledAccounts} healthy accounts (queue ${agy.queued}/${agy.maxQueued})`
          : `AGY queue saturated: ${agy.queued}/${agy.maxQueued} (${(saturationRatio * 100).toFixed(0)}%)`)
        : `AGY queue healthy: ${agy.queued}/${agy.maxQueued} (${agy.healthyAccounts}/${agy.enabledAccounts} healthy)`,
      i18nKey: 'alert.agy_queue_saturation',
      since: this._trackSince('agy_queue_saturation', firing, currentNow),
      details: {
        initialized: true,
        queued: agy.queued,
        maxQueued: agy.maxQueued,
        saturationRatio: round4(saturationRatio),
        enabledAccounts: agy.enabledAccounts,
        healthyAccounts: agy.healthyAccounts,
        quotaBlockedAccounts: agy.quotaBlockedAccounts,
        healthBlockedAccounts: agy.healthBlockedAccounts,
      },
    };
  }

  _evalExpiringOauthTokens(currentNow) {
    const { enabled } = this._enabledAccounts();
    const warnSeconds = this._thresholds.oauthExpiryWarnSeconds;
    const warnMs = warnSeconds * 1000;
    const accounts = [];

    for (const acct of enabled) {
      if (acct.type !== 'oauth' || acct.expiresAt == null) continue;
      const expMs = normalizeExpiresAt(acct.expiresAt);
      if (expMs == null) continue;

      const remainingMs = expMs - currentNow;
      const hasRefreshToken = Boolean(acct.refreshToken);
      const expired = remainingMs <= 0;
      const shouldWarn = expired || (!hasRefreshToken && remainingMs <= NO_REFRESH_WARN_MS) || remainingMs <= warnMs;
      if (!shouldWarn) continue;

      const key = stableAccountKey(acct);
      accounts.push({
        id: key,
        name: acct.name || key,
        provider: acct.provider || 'anthropic',
        expiresAt: new Date(expMs).toISOString(),
        remainingMs: Math.round(remainingMs),
        expired,
        hasRefreshToken,
      });
    }

    const firing = accounts.length > 0;
    const hasExpired = accounts.some((a) => a.expired);
    const severity = hasExpired ? 'critical' : 'warning';

    return {
      id: 'expiring_oauth_tokens',
      name: 'expiring_oauth_tokens',
      severity,
      firing,
      summary: firing
        ? `${accounts.length} OAuth account token(s) ${hasExpired ? 'expired or ' : ''}expiring soon`
        : 'All OAuth tokens valid beyond warning threshold',
      i18nKey: 'alert.expiring_oauth_tokens',
      since: this._trackSince('expiring_oauth_tokens', firing, currentNow),
      details: {
        count: accounts.length,
        thresholdSeconds: warnSeconds,
        accounts,
      },
    };
  }

  _evalExpiringClientKeys(currentNow) {
    const warnSeconds = this._thresholds.clientKeyExpiryWarnSeconds;
    const warnMs = warnSeconds * 1000;
    const rawKeys = this._getConfig?.()?.proxy?.clientKeys;
    const clientKeys = Array.isArray(rawKeys) ? rawKeys : [];
    const keys = [];

    for (const entry of clientKeys) {
      if (!entry || entry.expiresAt == null) continue;
      const expMs = typeof entry.expiresAt === 'number' ? entry.expiresAt : Date.parse(entry.expiresAt);
      if (!Number.isFinite(expMs)) continue;

      const remainingMs = expMs - currentNow;
      if (remainingMs > warnMs) continue;
      const expired = remainingMs <= 0;
      const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : '(unnamed)';
      keys.push({
        name,
        expiresAt: new Date(expMs).toISOString(),
        remainingMs: Math.round(remainingMs),
        expired,
      });
    }

    const firing = keys.length > 0;
    const hasExpired = keys.some((k) => k.expired);
    const severity = hasExpired ? 'critical' : 'warning';

    return {
      id: 'expiring_client_keys',
      name: 'expiring_client_keys',
      severity,
      firing,
      summary: firing
        ? `${keys.length} client API key(s) ${hasExpired ? 'expired or ' : ''}expiring within ${warnSeconds}s`
        : 'All client API keys valid beyond warning threshold',
      i18nKey: 'alert.expiring_client_keys',
      since: this._trackSince('expiring_client_keys', firing, currentNow),
      details: {
        count: keys.length,
        thresholdSeconds: warnSeconds,
        keys,
      },
    };
  }

  _evalClientBudgets(currentNow) {
    const tracker = this._getClientUsage?.();
    const rawKeys = this._getConfig?.()?.proxy?.clientKeys;
    const statuses = tracker && typeof tracker.evaluateBudgets === 'function'
      ? tracker.evaluateBudgets(Array.isArray(rawKeys) ? rawKeys : [], currentNow)
      : [];
    const exceeded = statuses.filter((s) => s.state === 'exceeded');
    const warning = statuses.filter((s) => s.state === 'warning');
    const affected = [...exceeded, ...warning];
    const firing = affected.length > 0;
    const severity = exceeded.length > 0 ? 'critical' : 'warning';

    return {
      id: 'client_budget_status',
      name: 'client_budget_status',
      severity,
      firing,
      summary: firing
        ? (exceeded.length > 0
          ? `${exceeded.length} client key(s) exceeded USD budget (${warning.length} more near limit)`
          : `${warning.length} client key(s) nearing configured USD budget`)
        : 'All client USD budgets within limits',
      i18nKey: 'alert.client_budget_status',
      since: this._trackSince('client_budget_status', firing, currentNow),
      details: {
        exceededCount: exceeded.length,
        warningCount: warning.length,
        clients: affected.map((c) => ({
          name: c.name,
          state: c.state,
          dailyCostUsd: c.dailyCostUsd,
          maxDailyUsd: c.maxDailyUsd,
          dailyPct: c.dailyPct,
          monthlyCostUsd: c.monthlyCostUsd,
          maxMonthlyUsd: c.maxMonthlyUsd,
          monthlyPct: c.monthlyPct,
        })),
      },
    };
  }

  _extractPrepaidBalance(acct) {
    if (!acct || typeof acct !== 'object') return null;
    if (typeof acct.balanceUsd === 'number' && Number.isFinite(acct.balanceUsd)) {
      return {
        balance: acct.balanceUsd,
        currency: 'USD',
        isUsd: true,
        balanceUsd: acct.balanceUsd,
        exhausted: acct.balanceUsd <= 0,
      };
    }
    const bq = acct.backendQuota;
    if (!bq || typeof bq !== 'object') return null;
    const currency = typeof bq.currency === 'string' ? bq.currency.trim().toUpperCase() : '';
    const isExhaustedText = typeof bq.text === 'string' && /\((?:exhausted|invalid|unavailable)\)/i.test(bq.text);
    if (typeof bq.balance === 'number' && Number.isFinite(bq.balance)) {
      const isUsd = !currency || currency === 'USD';
      return {
        balance: bq.balance,
        currency: currency || 'USD',
        isUsd,
        balanceUsd: isUsd ? bq.balance : null,
        exhausted: bq.balance <= 0 || isExhaustedText,
      };
    }
    if (typeof bq.text === 'string') {
      const m = bq.text.match(/(?:\$\s*(-?\d+(?:\.\d+)?)|(-?\d+(?:\.\d+)?)\s*USD\b)/i);
      if (m) {
        const parsed = Number(m[1] ?? m[2]);
        if (Number.isFinite(parsed)) {
          return {
            balance: parsed,
            currency: 'USD',
            isUsd: true,
            balanceUsd: parsed,
            exhausted: parsed <= 0 || isExhaustedText,
          };
        }
      }
      if (isExhaustedText) {
        return {
          balance: null,
          currency: currency || 'UNKNOWN',
          isUsd: false,
          balanceUsd: null,
          exhausted: true,
        };
      }
    }
    return null;
  }

  _isAccountAuthBlocked(acct) {
    if (!acct || typeof acct !== 'object') return false;
    const deadRefresh = Boolean(
      acct.deadRefreshToken ||
      (acct._deadRefreshToken && (!acct.refreshToken || acct._deadRefreshToken === acct.refreshToken)),
    );
    const errObj = acct.lastError && typeof acct.lastError === 'object' ? acct.lastError : null;
    const errReason = errObj ? errObj.reason : null;
    const errStatus = errObj ? errObj.status : null;
    return Boolean(
      deadRefresh ||
      acct.needsRelogin ||
      acct.status === 'auth' ||
      acct.unavailable === 'auth' ||
      acct.unavailable === 'unauthorized' ||
      errReason === 'auth' ||
      errReason === 'unauthorized' ||
      errStatus === 401,
    );
  }

  _evalPrepaidBalanceLow(currentNow) {
    const { enabled } = this._enabledAccounts();
    const warnUsd = this._thresholds.prepaidBalanceWarnUsd;
    const accounts = [];
    let exhaustedCount = 0;
    let belowWarnCount = 0;

    for (const acct of enabled) {
      const reading = this._extractPrepaidBalance(acct);
      if (!reading) continue;
      const isBelowWarn = reading.isUsd && typeof reading.balanceUsd === 'number' && reading.balanceUsd < warnUsd;
      if (reading.exhausted || isBelowWarn) {
        if (reading.exhausted) exhaustedCount += 1;
        if (isBelowWarn) belowWarnCount += 1;
        const key = stableAccountKey(acct);
        accounts.push({
          id: key,
          name: acct.name || key,
          provider: acct.provider || 'anthropic',
          currency: reading.currency,
          balanceUsd: reading.balanceUsd != null ? Math.round(reading.balanceUsd * 100) / 100 : null,
          balance: reading.balance != null ? Math.round(reading.balance * 100) / 100 : null,
          exhausted: reading.exhausted,
        });
      }
    }

    const firing = accounts.length > 0;
    const severity = exhaustedCount > 0 ? 'critical' : 'warning';
    const summary = firing
      ? (exhaustedCount > 0
        ? (belowWarnCount > 0
          ? `${exhaustedCount} pre-paid account(s) exhausted/unavailable (${belowWarnCount} below $${warnUsd.toFixed(2)})`
          : `${exhaustedCount} pre-paid account(s) exhausted/unavailable`)
        : `${belowWarnCount} pre-paid account(s) below $${warnUsd.toFixed(2)} balance`)
      : `All pre-paid account balances at or above $${warnUsd.toFixed(2)}`;

    return {
      id: 'prepaid_balance_low',
      name: 'prepaid_balance_low',
      severity,
      firing,
      summary,
      i18nKey: 'alert.prepaid_balance_low',
      since: this._trackSince('prepaid_balance_low', firing, currentNow),
      details: {
        count: accounts.length,
        exhaustedCount,
        belowWarnCount,
        thresholdUsd: warnUsd,
        accounts,
      },
    };
  }

  _readAgyAccountsSafe() {
    const raw = this._getAgyReadOnly?.();
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object' && Array.isArray(raw.accounts)) return raw.accounts;
    return [];
  }

  _evalProviderPoolDegraded(currentNow) {
    const { enabled } = this._enabledAccounts();
    const minHealthy = this._thresholds.minHealthyAccountsPerProvider;
    const byProvider = new Map();

    const bump = (provider, healthy) => {
      let s = byProvider.get(provider);
      if (!s) {
        s = { provider, enabled: 0, healthy: 0 };
        byProvider.set(provider, s);
      }
      s.enabled += 1;
      if (healthy) s.healthy += 1;
    };

    for (const acct of enabled) {
      const provider = acct.provider || 'anthropic';
      const deadAuth = this._isAccountAuthBlocked(acct) || acct.status === 'error' || acct.status === 'exhausted';
      const balance = this._extractPrepaidBalance(acct);
      const balanceExhausted = Boolean(balance && balance.exhausted);
      const quotaBlocked = Boolean(
        (acct.rateLimitedUntil && acct.rateLimitedUntil > currentNow) ||
        acct.quota?.status === 'rejected',
      );
      const healthy = !deadAuth && !balanceExhausted && !quotaBlocked;
      bump(provider, healthy);
    }

    const AGY_RESTRICTED = new Set(['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation']);
    for (const agy of this._readAgyAccountsSafe()) {
      if (!agy || agy.enabled === false) continue;
      const diagStatus = agy.diagnostics?.routingStatus || agy.diagnostics?.status;
      const quotaSpent = Boolean(agy.quotaUntil && agy.quotaUntil > currentNow);
      const healthBlocked = Boolean(agy.health?.requiresReview || (agy.health?.until && agy.health.until > currentNow));
      const healthy = !AGY_RESTRICTED.has(diagStatus) && !quotaSpent && !healthBlocked;
      bump('agy', healthy);
    }

    const degraded = [];
    let emptyCount = 0;
    for (const stat of byProvider.values()) {
      const isEmpty = stat.enabled >= 1 && stat.healthy === 0;
      const isLow = stat.enabled >= 2 && stat.healthy <= minHealthy;
      if (isEmpty || isLow) {
        if (isEmpty) emptyCount += 1;
        degraded.push({ ...stat, empty: isEmpty });
      }
    }

    const firing = degraded.length > 0;
    const severity = emptyCount > 0 ? 'critical' : 'warning';

    return {
      id: 'provider_pool_degraded',
      name: 'provider_pool_degraded',
      severity,
      firing,
      summary: firing
        ? (emptyCount > 0
          ? `${emptyCount} provider pool(s) have 0 healthy accounts (${degraded.length} degraded)`
          : `${degraded.length} provider pool(s) dropped to <= ${minHealthy} healthy account(s)`)
        : 'All configured provider pools have healthy redundancy',
      i18nKey: 'alert.provider_pool_degraded',
      since: this._trackSince('provider_pool_degraded', firing, currentNow),
      details: {
        minHealthy,
        emptyCount,
        providers: degraded,
      },
    };
  }

  _evalAccountAuthOrTosBlocked(currentNow) {
    const { enabled } = this._enabledAccounts();
    const blocked = [];
    let tosCount = 0;
    let authCount = 0;

    for (const acct of enabled) {
      if (this._isAccountAuthBlocked(acct)) {
        authCount += 1;
        const key = stableAccountKey(acct);
        const isDeadRefresh = Boolean(
          acct.deadRefreshToken ||
          (acct._deadRefreshToken && (!acct.refreshToken || acct._deadRefreshToken === acct.refreshToken)),
        );
        blocked.push({
          id: key,
          name: acct.name || key,
          provider: acct.provider || 'anthropic',
          reason: isDeadRefresh ? 'refresh_token_invalidated' : 'auth_required',
        });
      }
    }

    for (const agy of this._readAgyAccountsSafe()) {
      if (!agy || agy.enabled === false) continue;
      const diagStatus = agy.diagnostics?.routingStatus || agy.diagnostics?.status;
      const healthReason = agy.health?.reason;
      const isTos = healthReason === 'tos_violation' || diagStatus === 'tos_violation';
      const isAuth = healthReason === 'auth_required' || diagStatus === 'auth_invalid';
      if (isTos || isAuth) {
        if (isTos) tosCount += 1;
        else authCount += 1;
        blocked.push({
          id: agy.id || agy.email || 'agy',
          name: agy.name || agy.email || agy.id || 'agy',
          provider: 'agy',
          reason: isTos ? 'tos_violation' : 'auth_invalid',
        });
      }
    }

    const firing = blocked.length > 0;
    const severity = (tosCount > 0 || blocked.length >= 2) ? 'critical' : 'warning';

    return {
      id: 'account_auth_or_tos_blocked',
      name: 'account_auth_or_tos_blocked',
      severity,
      firing,
      summary: firing
        ? `${blocked.length} account(s) blocked by auth/ToS (${authCount} auth, ${tosCount} ToS)`
        : 'No enabled accounts blocked by auth expiry or ToS violation',
      i18nKey: 'alert.account_auth_or_tos_blocked',
      since: this._trackSince('account_auth_or_tos_blocked', firing, currentNow),
      details: {
        count: blocked.length,
        authCount,
        tosCount,
        accounts: blocked,
      },
    };
  }

  _readMuseStateSafe() {
    if (typeof this._getMuseReadOnly !== 'function') return null;
    try {
      const snap = this._getMuseReadOnly();
      if (!snap || snap.enabled !== true) return null;
      return snap;
    } catch {
      return null;
    }
  }

  _evalMuseUsVpnDown(currentNow) {
    const muse = this._readMuseStateSafe();
    const regions = muse?.regions && typeof muse.regions === 'object' ? Object.values(muse.regions) : [];
    const unhealthy = regions.filter((r) => !r || !r.ok || (r.mode !== 'direct' && r.country !== (r.requiredCountry || 'US'))).map((r) => ({
      regionId: r?.regionId || 'unknown',
      country: r?.country || null,
      reason: r?.reason || 'vpn_unavailable',
    }));
    const firing = Boolean(muse && regions.length > 0 && unhealthy.length > 0);
    return {
      id: 'muse_us_vpn_down',
      name: 'muse_us_vpn_down',
      severity: 'critical',
      firing,
      summary: firing
        ? `Muse US VPN unavailable on ${unhealthy.length}/${regions.length} region(s): ${unhealthy.map((r) => r.regionId).join(', ')}`
        : 'All Muse US VPN regions verified',
      i18nKey: 'alert.muse_us_vpn_down',
      since: this._trackSince('muse_us_vpn_down', firing, currentNow),
      details: {
        totalRegions: regions.length,
        unhealthyCount: unhealthy.length,
        unhealthyRegions: unhealthy,
      },
    };
  }

  _evalMuseLoginRequired(currentNow) {
    const muse = this._readMuseStateSafe();
    const summary = muse?.summary || null;
    const count = Number(summary?.loginRequired) || 0;
    const firing = Boolean(muse && count > 0);
    return {
      id: 'muse_login_required',
      name: 'muse_login_required',
      severity: 'warning',
      firing,
      summary: firing
        ? `${count} Muse account(s) require guided login`
        : 'All enabled Muse accounts have active sessions',
      i18nKey: 'alert.muse_login_required',
      since: this._trackSince('muse_login_required', firing, currentNow),
      details: {
        loginRequired: count,
        enabled: Number(summary?.enabled) || 0,
      },
    };
  }

  _evalMusePoolExhausted(currentNow) {
    const muse = this._readMuseStateSafe();
    const summary = muse?.summary || null;
    const enabled = Number(summary?.enabled) || 0;
    const healthy = Number(summary?.healthy) || 0;
    const firing = Boolean(muse && enabled > 0 && healthy === 0);
    return {
      id: 'muse_pool_exhausted',
      name: 'muse_pool_exhausted',
      severity: 'critical',
      firing,
      summary: firing
        ? `Muse pool exhausted: 0/${enabled} healthy accounts (tokenLimited=${summary?.tokenLimited || 0}, loginRequired=${summary?.loginRequired || 0}, vpnUnavailable=${summary?.vpnUnavailable || 0})`
        : `Muse pool healthy (${healthy}/${enabled} ready)`,
      i18nKey: 'alert.muse_pool_exhausted',
      since: this._trackSince('muse_pool_exhausted', firing, currentNow),
      details: {
        enabled,
        healthy,
        tokenLimited: Number(summary?.tokenLimited) || 0,
        loginRequired: Number(summary?.loginRequired) || 0,
        vpnUnavailable: Number(summary?.vpnUnavailable) || 0,
      },
    };
  }

  evaluate(currentNow = this._now()) {
    const rules = [
      this._evalHighErrorRate(currentNow),
      this._evalOpenCircuitBreakers(currentNow),
      this._evalPoolQuotaHigh(currentNow),
      this._evalTtftSpike(currentNow),
      this._evalEventLoopLag(currentNow),
      this._evalAgyQueueSaturation(currentNow),
      this._evalExpiringOauthTokens(currentNow),
      this._evalExpiringClientKeys(currentNow),
    ];
    if (this._getClientUsage) {
      rules.push(this._evalClientBudgets(currentNow));
    }
    if (this._includeExtendedRules) {
      rules.push(
        this._evalPrepaidBalanceLow(currentNow),
        this._evalProviderPoolDegraded(currentNow),
        this._evalAccountAuthOrTosBlocked(currentNow),
      );
    }
    if (this._getMuseReadOnly) {
      rules.push(
        this._evalMuseUsVpnDown(currentNow),
        this._evalMuseLoginRequired(currentNow),
        this._evalMusePoolExhausted(currentNow),
      );
    }
    return rules;
  }
}
