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
