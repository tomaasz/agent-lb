// Prompt-cache-preserving soft account drain manager (pre-quota and manual).
//
// Soft drain diverts NEW sessions away from draining accounts while allowing
// existing pinned sessions to finish on their warm prompt cache below the hard
// switchThreshold. When every hard-available account is draining, an automatic
// anti-starvation fallback serves new sessions from the highest-headroom account.

export const DEFAULT_AUTO_DRAIN_MARGIN = 0.08;
const DEFAULT_THRESHOLD = 0.98;
const MAX_AUTO_DRAIN_MARGIN = 0.5;

function defaultStableKey(account) {
  if (typeof account.id === 'string' && account.id.length > 0) return account.id;
  if (typeof account.accountUuid === 'string' && account.accountUuid.length > 0) {
    const org = account.orgUuid || account.orgName || '';
    return org ? `uuid:${account.accountUuid}/${org}` : `uuid:${account.accountUuid}`;
  }
  if (typeof account.name === 'string' && account.name.length > 0) {
    return `name:${account.provider || 'anthropic'}:${account.name}`;
  }
  return `idx:${account.index ?? 'unknown'}`;
}

function normalizeThreshold(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_THRESHOLD;
}

function round12(value) {
  return Math.round(value * 1e12) / 1e12;
}

/**
 * Manages manual and pre-quota soft account draining keyed by stable account identity.
 */
export class AccountDrainManager {
  constructor({
    autoDrainMargin = DEFAULT_AUTO_DRAIN_MARGIN,
    now = () => Date.now(),
    keyOf = null,
  } = {}) {
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._keyOf = typeof keyOf === 'function' ? keyOf : null;
    /** @type {Map<string, { since: number, reason: string }>} */
    this._manual = new Map();
    this.autoDrainMargin = DEFAULT_AUTO_DRAIN_MARGIN;
    this.setAutoDrainMargin(autoDrainMargin);
  }

  _resolveKey(accountOrKey) {
    if (typeof accountOrKey === 'string' && accountOrKey.length > 0) {
      return accountOrKey;
    }
    if (!accountOrKey || typeof accountOrKey !== 'object') {
      return 'unknown';
    }
    if (this._keyOf) {
      const custom = this._keyOf(accountOrKey);
      if (typeof custom === 'string' && custom.length > 0) return custom;
    }
    return defaultStableKey(accountOrKey);
  }

  /**
   * Set pre-quota auto-drain margin in [0, 0.5]. Setting 0 disables auto pre-quota drain
   * while keeping manual drain entries active.
   */
  setAutoDrainMargin(margin) {
    if (
      typeof margin !== 'number' ||
      !Number.isFinite(margin) ||
      margin < 0 ||
      margin > MAX_AUTO_DRAIN_MARGIN
    ) {
      throw new Error(`autoDrainMargin must be a finite number between 0 and ${MAX_AUTO_DRAIN_MARGIN}`);
    }
    this.autoDrainMargin = margin;
    return this.autoDrainMargin;
  }

  /**
   * Enable or disable manual drain for an account or stable key.
   */
  setManualDrain(accountOrKey, draining, { reason = 'manual', now = this._now() } = {}) {
    const key = this._resolveKey(accountOrKey);
    if (draining) {
      const since = typeof now === 'number' && Number.isFinite(now) ? now : this._now();
      const normalizedReason = typeof reason === 'string' && reason.trim() ? reason.trim() : 'manual';
      this._manual.set(key, { since, reason: normalizedReason });
      return { key, draining: true, reason: normalizedReason, since };
    }
    this._manual.delete(key);
    return { key, draining: false, reason: null, since: null };
  }

  clearManualDrain(accountOrKey) {
    return this._manual.delete(this._resolveKey(accountOrKey));
  }

  forget(accountOrKey) {
    return this._manual.delete(this._resolveKey(accountOrKey));
  }

  manualKeys() {
    return [...this._manual.keys()];
  }

  /**
   * Pure read-only drain evaluation for a single account. Performs zero mutations.
   */
  inspect(account, { threshold = DEFAULT_THRESHOLD, utilization = null, now: _now = this._now() } = {}) {
    const key = this._resolveKey(account);
    const effectiveThreshold = normalizeThreshold(threshold);
    const effectiveUtil =
      typeof utilization === 'number' && Number.isFinite(utilization) ? utilization : null;
    const softThreshold =
      this.autoDrainMargin > 0
        ? round12(Math.max(0, effectiveThreshold - this.autoDrainMargin))
        : null;

    const manual = this._manual.get(key);
    if (manual) {
      return {
        draining: true,
        mode: 'manual',
        reason: manual.reason,
        since: manual.since,
        utilization: effectiveUtil,
        softThreshold,
        threshold: effectiveThreshold,
      };
    }

    if (
      this.autoDrainMargin > 0 &&
      effectiveUtil !== null &&
      effectiveUtil >= softThreshold &&
      effectiveUtil < effectiveThreshold
    ) {
      return {
        draining: true,
        mode: 'pre-quota',
        reason: 'approaching-switch-threshold',
        since: null,
        utilization: effectiveUtil,
        softThreshold,
        threshold: effectiveThreshold,
      };
    }

    return {
      draining: false,
      mode: 'none',
      reason: null,
      since: null,
      utilization: effectiveUtil,
      softThreshold,
      threshold: effectiveThreshold,
    };
  }

  isDraining(account, opts) {
    return this.inspect(account, opts).draining;
  }

  /**
   * Partition hard-available candidates for a new/unpinned session.
   * Pure read-only: never mutates `candidates` or internal drain state.
   */
  partitionForNewSession(
    candidates,
    {
      getUtilization = () => null,
      threshold = DEFAULT_THRESHOLD,
      getThreshold = null,
      now = this._now(),
    } = {},
  ) {
    const list = Array.isArray(candidates) ? candidates : [];
    const nonDraining = [];
    const drainingItems = [];
    const statesByKey = {};

    for (let i = 0; i < list.length; i++) {
      const account = list[i];
      const key = this._resolveKey(account);
      const t = normalizeThreshold(typeof getThreshold === 'function' ? getThreshold(account) : threshold);
      const u = typeof getUtilization === 'function' ? getUtilization(account) : null;
      const state = this.inspect(account, { threshold: t, utilization: u, now });
      statesByKey[key] = state;

      if (state.draining) {
        const effectiveU = state.utilization !== null ? state.utilization : 0;
        const headroom = state.threshold - effectiveU;
        const priority =
          account && typeof account.priority === 'number' && Number.isFinite(account.priority)
            ? account.priority
            : 0;
        drainingItems.push({ account, headroom, priority, order: i });
      } else {
        nonDraining.push(account);
      }
    }

    if (nonDraining.length > 0) {
      return {
        pool: nonDraining,
        antiStarvationFallback: false,
        drainingCount: drainingItems.length,
        statesByKey,
      };
    }

    if (drainingItems.length > 0) {
      const sorted = [...drainingItems].sort((a, b) => {
        if (b.headroom !== a.headroom) return b.headroom - a.headroom;
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.order - b.order;
      });
      return {
        pool: sorted.map((item) => item.account),
        antiStarvationFallback: true,
        drainingCount: drainingItems.length,
        statesByKey,
      };
    }

    return {
      pool: [],
      antiStarvationFallback: false,
      drainingCount: 0,
      statesByKey,
    };
  }

  /**
   * Pure read-only per-account drain summary map for `/status` and `GET /api/accounts/drain`.
   */
  snapshot(
    accounts,
    {
      getUtilization = () => null,
      threshold = DEFAULT_THRESHOLD,
      getThreshold = null,
      now = this._now(),
    } = {},
  ) {
    const list = Array.isArray(accounts) ? accounts : [];
    const out = {};
    for (const account of list) {
      const key = this._resolveKey(account);
      const t = normalizeThreshold(typeof getThreshold === 'function' ? getThreshold(account) : threshold);
      const u = typeof getUtilization === 'function' ? getUtilization(account) : null;
      out[key] = {
        key,
        name: account && typeof account.name === 'string' ? account.name : null,
        ...this.inspect(account, { threshold: t, utilization: u, now }),
      };
    }
    return out;
  }
}
