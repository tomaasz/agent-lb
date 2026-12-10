// @ts-check
// Deterministic 5h / 7d quota exhaustion ETA forecaster (Phase 25, COST-02).
// Pure math: reads account quota utilization + reset timestamps and projects
// time-to-limit without side effects or network calls.

const WINDOW_5H_MS = 5 * 3600_000;
const WINDOW_7D_MS = 7 * 24 * 3600_000;
const MIN_ELAPSED_5H_MS = 2 * 60_000;   // avoid noisy extrapolation in first 2 min
const MIN_ELAPSED_7D_MS = 30 * 60_000;  // avoid noisy extrapolation in first 30 min
const WARN_ETA_5H_MS = 2 * 3600_000;
const WARN_ETA_7D_MS = 12 * 3600_000;

/**
 * Project a single rolling quota window.
 *
 * @param {{ utilization: number | null, resetAt: number | null, windowMs: number, minElapsedMs: number, warnEtaMs: number, threshold: number, now: number }} params
 */
function forecastWindow({
  utilization,
  resetAt,
  windowMs,
  minElapsedMs,
  warnEtaMs,
  threshold,
  now,
}) {
  if (typeof utilization !== 'number' || !Number.isFinite(utilization) || utilization < 0) {
    return null;
  }
  const util = Math.min(1, utilization);
  const resetMs = typeof resetAt === 'number' && Number.isFinite(resetAt) && resetAt > now
    ? resetAt
    : null;
  const remainingMs = resetMs != null ? Math.max(0, resetMs - now) : null;

  if (util >= threshold) {
    return {
      utilization: Math.round(util * 10_000) / 10_000,
      resetAt: resetMs,
      remainingMs,
      etaToLimitMs: 0,
      willExhaustBeforeReset: true,
      status: 'exhausted',
    };
  }

  let etaToLimitMs = null;
  let willExhaustBeforeReset = false;

  if (remainingMs != null && util > 0.01) {
    const elapsedMs = windowMs - remainingMs;
    if (elapsedMs >= minElapsedMs) {
      const ratePerMs = util / elapsedMs;
      const headroom = Math.max(0, threshold - util);
      if (ratePerMs > 0) {
        etaToLimitMs = Math.round(headroom / ratePerMs);
        willExhaustBeforeReset = etaToLimitMs < remainingMs;
      }
    }
  }

  let status = 'ok';
  if (willExhaustBeforeReset && etaToLimitMs != null) {
    if (etaToLimitMs <= warnEtaMs / 2) status = 'critical';
    else if (etaToLimitMs <= warnEtaMs) status = 'warning';
  }

  return {
    utilization: Math.round(util * 10_000) / 10_000,
    resetAt: resetMs,
    remainingMs,
    etaToLimitMs,
    willExhaustBeforeReset,
    status,
  };
}

/**
 * Forecast 5-hour and 7-day quota exhaustion ETAs for an account snapshot.
 *
 * @param {{ quota?: Record<string, any> } | null | undefined} account
 * @param {{ now?: number, threshold?: number }} [options]
 */
export function forecastAccountQuota(account, { now = Date.now(), threshold = 0.98 } = {}) {
  const q = account?.quota;
  if (!q || typeof q !== 'object') return null;

  const thr = typeof threshold === 'number' && Number.isFinite(threshold) && threshold > 0 && threshold <= 1
    ? threshold
    : 0.98;

  const window5h = forecastWindow({
    utilization: q.unified5h,
    resetAt: q.unified5hReset,
    windowMs: WINDOW_5H_MS,
    minElapsedMs: MIN_ELAPSED_5H_MS,
    warnEtaMs: WARN_ETA_5H_MS,
    threshold: thr,
    now,
  });

  const window7d = forecastWindow({
    utilization: q.unified7d,
    resetAt: q.unified7dReset,
    windowMs: WINDOW_7D_MS,
    minElapsedMs: MIN_ELAPSED_7D_MS,
    warnEtaMs: WARN_ETA_7D_MS,
    threshold: thr,
    now,
  });

  if (!window5h && !window7d) return null;

  const candidates = [window5h, window7d].filter(
    (w) => w && w.willExhaustBeforeReset && typeof w.etaToLimitMs === 'number',
  );
  const soonestEtaMs = candidates.length
    ? Math.min(...candidates.map((w) => /** @type {number} */ (w.etaToLimitMs)))
    : null;
  const atRisk = Boolean(
    (window5h && window5h.status !== 'ok') ||
    (window7d && window7d.status !== 'ok'),
  );

  return {
    window5h,
    window7d,
    soonestEtaMs,
    atRisk,
  };
}

export const DEFAULT_QUOTA_PACING = Object.freeze({
  enabled: false,
  utilizationThreshold: 0.80,
  minResetRemainingMs: 60 * 60_000,
  weeklyUtilizationThreshold: 0.90,
  minWeeklyResetRemainingMs: 6 * 3600_000,
});

/**
 * Normalize preventive quota pacing configuration.
 * Accepts boolean shorthand (`true` enables with defaults) or an options object.
 *
 * @param {boolean | Record<string, any> | null | undefined} raw
 */
export function normalizeQuotaPacingConfig(raw) {
  if (raw === true) return { ...DEFAULT_QUOTA_PACING, enabled: true };
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_QUOTA_PACING };
  const enabled = raw.enabled === true;
  const u5 = Number(raw.utilizationThreshold);
  const m5 = Number(raw.minResetRemainingMs);
  const u7 = Number(raw.weeklyUtilizationThreshold);
  const m7 = Number(raw.minWeeklyResetRemainingMs);
  return {
    enabled,
    utilizationThreshold: Number.isFinite(u5) && u5 > 0 && u5 < 1 ? u5 : DEFAULT_QUOTA_PACING.utilizationThreshold,
    minResetRemainingMs: Number.isFinite(m5) && m5 >= 0 ? m5 : DEFAULT_QUOTA_PACING.minResetRemainingMs,
    weeklyUtilizationThreshold: Number.isFinite(u7) && u7 > 0 && u7 < 1 ? u7 : DEFAULT_QUOTA_PACING.weeklyUtilizationThreshold,
    minWeeklyResetRemainingMs: Number.isFinite(m7) && m7 >= 0 ? m7 : DEFAULT_QUOTA_PACING.minWeeklyResetRemainingMs,
  };
}

/**
 * Decide whether a NEW session should softly avoid an account because its
 * quota window is hot and its reset is still distant (PACE-29-01).
 * Never evicts existing sticky sessions — callers apply this only during
 * new-session placement and fall back if every candidate is hot.
 *
 * @param {{ quota?: Record<string, any> } | null | undefined} account
 * @param {{ now?: number, threshold?: number, utilizationThreshold?: number, minResetRemainingMs?: number, weeklyUtilizationThreshold?: number, minWeeklyResetRemainingMs?: number }} [options]
 */
export function shouldPaceNewSession(account, options = {}) {
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  const threshold = typeof options.threshold === 'number' && Number.isFinite(options.threshold) ? options.threshold : 0.98;
  const cfg = normalizeQuotaPacingConfig({ ...options, enabled: true });
  const forecast = forecastAccountQuota(account, { now, threshold });
  if (!forecast) {
    return { pace: false, reason: null, window: null, utilization: null, remainingMs: null, etaToLimitMs: null };
  }

  const w5 = forecast.window5h;
  if (w5 && w5.remainingMs != null && w5.remainingMs >= cfg.minResetRemainingMs) {
    if (w5.utilization >= cfg.utilizationThreshold) {
      return {
        pace: true,
        reason: '5h_utilization_hot',
        window: '5h',
        utilization: w5.utilization,
        remainingMs: w5.remainingMs,
        etaToLimitMs: w5.etaToLimitMs,
      };
    }
    if (w5.status === 'critical') {
      return {
        pace: true,
        reason: '5h_eta_critical',
        window: '5h',
        utilization: w5.utilization,
        remainingMs: w5.remainingMs,
        etaToLimitMs: w5.etaToLimitMs,
      };
    }
  }

  const w7 = forecast.window7d;
  if (
    w7 &&
    w7.remainingMs != null &&
    w7.remainingMs >= cfg.minWeeklyResetRemainingMs &&
    w7.utilization >= cfg.weeklyUtilizationThreshold &&
    w7.willExhaustBeforeReset
  ) {
    return {
      pace: true,
      reason: '7d_burn_hot',
      window: '7d',
      utilization: w7.utilization,
      remainingMs: w7.remainingMs,
      etaToLimitMs: w7.etaToLimitMs,
    };
  }

  return { pace: false, reason: null, window: null, utilization: null, remainingMs: null, etaToLimitMs: null };
}
