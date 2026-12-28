// Pure side-effect-free dry-run routing evaluator shared by HTTP API,
// Dashboard, and CLI (ROUTE-05).
//
// Strictly read-only: NEVER calls mutating AccountManager methods
// (getActiveAccount, unavailableReason, _isAvailable, _isNearQuota,
// refreshExpiredQuotas, _clearExpiredQuotas), NEVER calls mutating
// SessionTracker lookups (pinnedAccount, pinnedAccounts, refsFor, stats),
// NEVER calls ClientUsageTracker.checkQuota() (whose _ensure() inserts
// entries and mutates UTC rollover counters), NEVER calls
// SlidingWindowRpmLimiter.checkAndRecord(), and NEVER acquires a half-open
// CircuitBreaker probe lease.

import { stableAccountKey } from './account-id.js';
import { modelFamily, modelGlobMatches } from './model.js';
import { isAgyModelName } from './agy-models.js';
import { resolveEffectivePolicy } from './routing-policy.js';
import { accountAllowsClient } from './account-access.js';
import { scoreCandidate, ADAPTIVE_DEFAULTS } from './adaptive-distribution.js';
import { substitutionAllowed, substitutedModel } from './model-substitution.js';
import { providerOf, isSubscriptionAccount, DEFAULT_PROVIDER } from './provider.js';
import {
  decideBand,
  decideWeeklyBurn,
  decideSessionBurn,
  pressureOf,
  pressureRank,
} from './band-decision.js';
import { quotaTier } from './quota-summary.js';
import { MAX_SESSION_ID_LENGTH } from './session-tracker.js';

function currentUtcDay(nowMs) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function currentUtcMonth(nowMs) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Pure read-only session pin lookup directly on `sessionTracker.sessions`.
 * Never deletes expired entries or touches `lastSeen`/`_lastSweep`.
 */
function readSessionPinReadOnly(sessionTracker, sessionId, bucket, now) {
  if (!sessionId || !sessionTracker?.sessions) return null;
  const key = typeof sessionId === 'string' && sessionId.length > MAX_SESSION_ID_LENGTH
    ? sessionId.slice(0, MAX_SESSION_ID_LENGTH)
    : sessionId;
  const s = sessionTracker.sessions.get(key);
  if (!s) {
    return {
      sessionId: key,
      found: false,
      expired: false,
      accountIndex: null,
      allPinnedIndices: [],
    };
  }
  const knownTtlMs = sessionTracker.knownTtlMs ?? (60 * 60 * 1000);
  const expired = s.inFlight === 0 && (now - s.lastSeen) > knownTtlMs;
  if (expired) {
    return {
      sessionId: key,
      found: true,
      expired: true,
      accountIndex: null,
      allPinnedIndices: [],
    };
  }
  const bucketIdx = s.pins.get(bucket)?.idx ?? null;
  const allPinnedIndices = [...s.pins.values()]
    .sort((a, b) => b.at - a.at)
    .map(p => p.idx);
  return {
    sessionId: key,
    found: true,
    expired: false,
    accountIndex: bucketIdx,
    allPinnedIndices,
  };
}

/**
 * Pure read-only governing weekly window using effective (expiry-aware) quota.
 */
function governingWindowReadOnly(accountManager, account, model, now) {
  const eq = accountManager._effectiveQuotaReadOnly(account, now);
  const reqBucket = accountManager._weeklyBucketFor(model);
  const key = reqBucket === 'unified7d' ? 'unified7d' : (eq[reqBucket] == null ? 'unified7d' : reqBucket);
  const flat = { window: key, utilization: eq[key] ?? null, resetAt: eq[`${key}Reset`] ?? null };
  if (reqBucket !== 'unified7d') return flat;
  const scoped = accountManager._scopedWeeklyReadOnly(eq, model);
  if (scoped?.utilization == null) return flat;
  const scopedWin = {
    window: `scoped:${modelFamily(model)}`,
    utilization: scoped.utilization,
    resetAt: scoped.resetAt ?? null,
  };
  if (flat.utilization == null) return scopedWin;
  if (flat.utilization > scoped.utilization) return flat;
  if (flat.utilization < scoped.utilization) return scopedWin;
  if (flat.resetAt == null) return scopedWin;
  if (scopedWin.resetAt == null) return flat;
  return scopedWin.resetAt < flat.resetAt ? scopedWin : flat;
}

/**
 * Pure read-only governing weekly reset timestamp (ms) or null.
 */
function governingWeeklyResetReadOnly(accountManager, account, model, now) {
  const eq = accountManager._effectiveQuotaReadOnly(account, now);
  const key = accountManager._weeklyBucketFor(model);
  return eq[`${key}Reset`] || accountManager._scopedWeeklyReadOnly(eq, model)?.resetAt || eq.unified7dReset || null;
}

/**
 * Pure read-only adaptive window mirroring `AccountManager._adaptiveWindow()`.
 */
function adaptiveWindowReadOnly(accountManager, account, model, now) {
  const eq = accountManager._effectiveQuotaReadOnly(account, now);
  const requested = accountManager._weeklyBucketFor(model);
  const windows = [];
  const add = (bucket, utilization, resetAt) => {
    if (Number.isFinite(utilization)) windows.push({ bucket, utilization, resetAt: resetAt ?? null });
  };
  add(requested, eq[requested], eq[`${requested}Reset`]);
  if (requested !== 'unified7d') {
    add('unified7d', eq.unified7d, eq.unified7dReset);
  } else {
    const scoped = accountManager._scopedWeeklyReadOnly(eq, model);
    if (scoped) add(`scoped:${modelFamily(model)}`, scoped.utilization, scoped.resetAt);
  }
  if (!windows.length) return { bucket: requested, utilization: null, resetAt: null };
  windows.sort((a, b) => {
    if (a.utilization !== b.utilization) return b.utilization - a.utilization;
    return (a.resetAt ?? Infinity) - (b.resetAt ?? Infinity);
  });
  return windows[0];
}

function buildBandSnapshotReadOnly(accountManager, candidates, model, now) {
  return {
    now,
    enabled: Boolean(accountManager.expiryRouting?.enabled),
    tolerance: accountManager.expiryRouting?.tolerance ?? 1.5,
    accounts: candidates.map(a => {
      const { utilization: used, resetAt: reset } = governingWindowReadOnly(accountManager, a, model, now);
      return {
        index: a.index,
        priority: a.priority || 0,
        utilization: typeof used === 'number' ? used : (used == null ? null : NaN),
        resetAt: typeof reset === 'number' && reset ? reset : null,
      };
    }),
  };
}

function belowBandFloorReadOnly(accountManager, candidates, model, now) {
  if (!accountManager.expiryRouting?.enabled) return candidates.map(() => 0);
  const snapshot = buildBandSnapshotReadOnly(accountManager, candidates, model, now);
  const decision = decideBand(snapshot);
  const bounds = snapshot.accounts.map(a => {
    const pressure = pressureOf(a, now);
    return pressure.kind === 'absent' ? pressure.lowerBound ?? null : null;
  });
  const floor = decision.kind === 'banded'
    ? decision.floor
    : Math.max(...bounds.filter(b => b != null), -Infinity);
  if (!Number.isFinite(floor)) return candidates.map(() => 0);
  return bounds.map(b => (b != null && b < floor ? 1 : 0));
}

function weeklyBurnReadOnly(accountManager, available, model, now) {
  const cfg = accountManager.expiryRouting?.weeklyBurn;
  if (!cfg?.enabled || available.length < 2) return null;
  const minPrio = Math.min(...available.map(a => a.priority || 0));
  const tier = cfg.crossPriority ? available : available.filter(a => (a.priority || 0) === minPrio);
  const decision = decideWeeklyBurn({
    now,
    config: cfg,
    accounts: tier.map(a => {
      const w = governingWindowReadOnly(accountManager, a, model, now);
      return { index: a.index, weeklyUtilization: w.utilization ?? null, weeklyResetAt: w.resetAt ?? null };
    }),
  });
  return decision.kind === 'burn' ? tier.find(a => a.index === decision.index) ?? null : null;
}

function sessionBurnReadOnly(accountManager, banded, model, now) {
  const cfg = accountManager.expiryRouting?.sessionBurn;
  if (!cfg?.enabled || banded.length < 2) return null;
  const minPrio = Math.min(...banded.map(a => a.priority || 0));
  const tier = banded.filter(a => (a.priority || 0) === minPrio);
  const decision = decideSessionBurn({
    now,
    config: cfg,
    accounts: tier.map(a => {
      const eq = accountManager._effectiveQuotaReadOnly(a, now);
      const w = governingWindowReadOnly(accountManager, a, model, now);
      return {
        index: a.index,
        priority: a.priority || 0,
        sessionUtilization: eq.unified5h ?? null,
        sessionResetAt: eq.unified5hReset ?? null,
        weeklyUtilization: w.utilization ?? null,
      };
    }),
  });
  return decision.kind === 'burn' ? tier.find(a => a.index === decision.index) ?? null : null;
}

/**
 * Pure read-only client quota evaluator (never calls `clientUsage.checkQuota()`).
 */
function evaluateClientQuotaReadOnly({ clientName, clientEntry, model, provider, agyIsolated, clientUsage, now }) {
  if (!clientEntry || typeof clientEntry !== 'object') return null;

  if (clientEntry.expiresAt) {
    const expTs = typeof clientEntry.expiresAt === 'number'
      ? clientEntry.expiresAt
      : Date.parse(clientEntry.expiresAt);
    if (!Number.isNaN(expTs) && now > expTs) {
      return {
        stage: 'clientQuota',
        status: 403,
        reason: 'key-expired',
        expiresAt: new Date(expTs).toISOString(),
      };
    }
  }

  if (Array.isArray(clientEntry.allowedModels) && clientEntry.allowedModels.length > 0 && model) {
    const allowed = clientEntry.allowedModels.some(m =>
      m === '*' || (typeof m === 'string' && modelGlobMatches(m, model)));
    if (!allowed) {
      return {
        stage: 'clientQuota',
        status: 403,
        reason: 'model-not-allowed',
        model,
      };
    }
  }

  if (Array.isArray(clientEntry.allowedProviders) && clientEntry.allowedProviders.length > 0) {
    const requiredProvider = agyIsolated ? 'agy' : provider;
    if (!clientEntry.allowedProviders.includes(requiredProvider)) {
      return {
        stage: 'clientQuota',
        status: 403,
        reason: 'provider-not-allowed',
        provider: requiredProvider,
      };
    }
  }

  const name = clientName || clientEntry.name || null;
  if (
    name &&
    (clientEntry.maxDailyTokens > 0 ||
      clientEntry.maxMonthlyTokens > 0 ||
      clientEntry.maxDailyUsd > 0 ||
      clientEntry.maxMonthlyUsd > 0)
  ) {
    const rec = clientUsage?.getClient?.(name) || null;
    const utcDay = currentUtcDay(now);
    const utcMonth = currentUtcMonth(now);
    const dailyTokens = rec && rec.dailyResetDay === utcDay ? (rec.dailyTokens || 0) : 0;
    const monthlyTokens = rec && rec.monthlyResetMonth === utcMonth ? (rec.monthlyTokens || 0) : 0;
    const dailyCostUsd = rec && rec.dailyResetDay === utcDay ? (rec.dailyCostUsd || 0) : 0;
    const monthlyCostUsd = rec && rec.monthlyResetMonth === utcMonth ? (rec.monthlyCostUsd || 0) : 0;

    if (typeof clientEntry.maxDailyTokens === 'number' && clientEntry.maxDailyTokens > 0
      && dailyTokens >= clientEntry.maxDailyTokens) {
      return {
        stage: 'clientQuota',
        status: 429,
        reason: 'daily-token-limit',
        dailyTokens,
        maxDailyTokens: clientEntry.maxDailyTokens,
      };
    }
    if (typeof clientEntry.maxMonthlyTokens === 'number' && clientEntry.maxMonthlyTokens > 0
      && monthlyTokens >= clientEntry.maxMonthlyTokens) {
      return {
        stage: 'clientQuota',
        status: 429,
        reason: 'monthly-token-limit',
        monthlyTokens,
        maxMonthlyTokens: clientEntry.maxMonthlyTokens,
      };
    }
    if (typeof clientEntry.maxDailyUsd === 'number' && clientEntry.maxDailyUsd > 0
      && dailyCostUsd >= clientEntry.maxDailyUsd) {
      return {
        stage: 'clientQuota',
        status: 429,
        reason: 'daily-usd-budget',
        dailyCostUsd,
        maxDailyUsd: clientEntry.maxDailyUsd,
      };
    }
    if (typeof clientEntry.maxMonthlyUsd === 'number' && clientEntry.maxMonthlyUsd > 0
      && monthlyCostUsd >= clientEntry.maxMonthlyUsd) {
      return {
        stage: 'clientQuota',
        status: 429,
        reason: 'monthly-usd-budget',
        monthlyCostUsd,
        maxMonthlyUsd: clientEntry.maxMonthlyUsd,
      };
    }
  }

  return null;
}

/**
 * Pure read-only evaluation of one provider/account pool.
 */
function evaluatePoolReadOnly(accountManager, {
  model,
  advisorModel,
  provider,
  policy,
  exclude,
  sessionId,
  sessionPinInfo,
  now,
}) {
  const accounts = Array.isArray(accountManager?.accounts) ? accountManager.accounts : [];
  const family = modelFamily(model);
  const bucket = accountManager._weeklyBucketFor(model);
  const threshold = accountManager.thresholdFor(bucket);
  const adaptiveOpts = accountManager.adaptiveOpts || ADAPTIVE_DEFAULTS;
  const latencyWeight = policy?.latencyWeight ?? adaptiveOpts.latencyWeight;

  // Build provider-partitioned exclusion set without mutating caller's Set
  const combinedExclude = new Set(exclude || []);
  for (const a of accounts) {
    if (providerOf(a) !== provider && isSubscriptionAccount(a)) {
      combinedExclude.add(a.index);
    }
  }

  const preferredList = Array.isArray(policy?.preferredAccounts) ? policy.preferredAccounts : [];

  const candidateMeta = accounts.map(account => {
    const accountKey = stableAccountKey(account);
    const unavailableReason = !accountAllowsClient(account, policy?.clientKeyName)
      ? 'client-access'
      : accountManager.inspectUnavailableReadOnly(account, model, advisorModel, {
          now,
          policy,
          exclude: combinedExclude,
        });
    const cb = accountManager.circuitBreaker.inspect(accountKey, family, now);
    const utilization = accountManager.effectiveQuotaUtilizationReadOnly(account, model, now);
    const drain = accountManager.accountDrain.inspect(account, { threshold, utilization, now });
    const latencyStats = accountManager.latencyTracker.stats(accountKey, family, now);
    const preferred = preferredList.length > 0 && accountManager._accountMatchesAny(account, preferredList);
    return {
      account,
      accountKey,
      unavailableReason,
      eligible: unavailableReason === null,
      cb,
      utilization,
      drain,
      latencyStats,
      preferred,
    };
  });

  const hardEligible = candidateMeta.filter(m => m.eligible).map(m => m.account);
  const eligibleIndexSet = new Set(hardEligible.map(a => a.index));

  const scoreBreakdownByIndex = new Map();
  const belowBandByIndex = new Map();
  let bandSummary = { enabled: Boolean(accountManager.expiryRouting?.enabled), kind: 'none', floor: null, keep: [] };
  let antiStarvationFallback = false;
  let selectedAccount = null;
  let selectionReason = 'no-eligible-accounts';

  // Peer baseline across hard-eligible accounts for candidate telemetry
  const defaultBaselineMs = accountManager.latencyTracker.peerBaselineMs(
    hardEligible.map(a => stableAccountKey(a)),
    family,
    now,
  );
  let scoringBaselineMs = defaultBaselineMs;

  // 1. Manual route pin (honored if hard-eligible, including while soft-draining)
  const routePinned = accountManager._pinnedAccountForModel(model, advisorModel);
  if (routePinned && eligibleIndexSet.has(routePinned.index)) {
    selectedAccount = routePinned;
    selectionReason = 'route-pin';
  }

  // 2. Existing pinned session (soft drain preserves warm prompt cache)
  if (!selectedAccount && sessionId && accountManager.distributeSessions && sessionPinInfo && !sessionPinInfo.expired) {
    const pinCandidates = [];
    if (sessionPinInfo.accountIndex != null) pinCandidates.push(sessionPinInfo.accountIndex);
    for (const idx of sessionPinInfo.allPinnedIndices) {
      if (!pinCandidates.includes(idx)) pinCandidates.push(idx);
    }
    for (const idx of pinCandidates) {
      if (!eligibleIndexSet.has(idx)) continue;
      const pinned = accounts[idx];
      if (!pinned) continue;
      if (accountManager.expiryRouting?.enabled && accountManager.expiryRouting.weeklyBurn?.preemptPinned) {
        const burnTarget = weeklyBurnReadOnly(accountManager, hardEligible, model, now);
        if (burnTarget && burnTarget.index !== pinned.index) {
          selectedAccount = burnTarget;
          selectionReason = 'weekly-burn-preempt';
          break;
        }
      }
      const betterPrio = hardEligible.some(a => (a.priority || 0) < (pinned.priority || 0));
      if (!betterPrio) {
        selectedAccount = pinned;
        selectionReason = 'session-pin';
        break;
      }
    }
  }

  // 3. New / unpinned session placement
  if (!selectedAccount && hardEligible.length > 0) {
    const part = accountManager.accountDrain.partitionForNewSession(hardEligible, {
      getUtilization: a => accountManager.effectiveQuotaUtilizationReadOnly(a, model, now),
      getThreshold: () => threshold,
      now,
    });
    antiStarvationFallback = part.antiStarvationFallback;
    let pool = part.pool;
    if (preferredList.length > 0 && pool.length > 1) {
      const prefMatches = pool.filter(a => accountManager._accountMatchesAny(a, preferredList));
      if (prefMatches.length > 0) pool = prefMatches;
    }

    if (antiStarvationFallback) {
      selectedAccount = pool[0] || null;
      selectionReason = 'anti-starvation-fallback';
      bandSummary = {
        enabled: Boolean(accountManager.expiryRouting?.enabled),
        kind: 'anti-starvation',
        floor: null,
        keep: pool.map(a => a.index),
      };
    } else {
      let available = pool;
      if (available.length > 1) {
        const minPrio = Math.min(...available.map(a => a.priority || 0));
        const topTier = available.filter(a => (a.priority || 0) === minPrio);
        const burnFirst = topTier.filter(a => a.routingPolicy === 'burn-first' || a.routingPolicy === 'burn_first');
        if (burnFirst.length > 0) {
          available = burnFirst.concat(available.filter(a => (a.priority || 0) > minPrio));
        }
      }

      let banded = available;
      const weekly = available.length > 1 ? weeklyBurnReadOnly(accountManager, available, model, now) : null;
      if (weekly) {
        banded = [weekly];
        bandSummary = { enabled: true, kind: 'weekly-burn', floor: null, keep: [weekly.index] };
      } else {
        const snap = buildBandSnapshotReadOnly(accountManager, available, model, now);
        const decision = decideBand(snap);
        if (decision.kind === 'banded') {
          const byIdx = new Map(available.map(a => [a.index, a]));
          banded = decision.keep.map(i => byIdx.get(i)).filter(Boolean);
          bandSummary = { enabled: snap.enabled, kind: 'banded', floor: decision.floor, keep: [...decision.keep] };
        } else {
          bandSummary = { enabled: snap.enabled, kind: 'passthrough', floor: null, keep: available.map(a => a.index) };
        }
        const sessBurn = banded.length > 1 ? sessionBurnReadOnly(accountManager, banded, model, now) : null;
        if (sessBurn) {
          banded = [sessBurn];
          bandSummary = { enabled: true, kind: 'session-burn', floor: bandSummary.floor, keep: [sessBurn.index] };
        }
      }

      const mode = accountManager.distributionMode;
      const topPriority = Math.min(...banded.map(a => a.priority || 0));
      const ranked = banded.filter(a => (a.priority || 0) === topPriority);
      const spentFlags = belowBandFloorReadOnly(accountManager, ranked, model, now);
      ranked.forEach((a, i) => belowBandByIndex.set(a.index, Boolean(spentFlags[i])));
      const aboveFloor = ranked.filter((_, i) => !spentFlags[i]);
      const tier = aboveFloor.length ? aboveFloor : ranked;

      if (mode === 'adaptive' && tier.length > 0) {
        const windows = tier.map(a => adaptiveWindowReadOnly(accountManager, a, model, now));
        const planWeights = tier.map(a => quotaTier(a).weight);
        const usePlanWeights = planWeights.every(w => w != null && w > 0);
        scoringBaselineMs = accountManager.latencyTracker.peerBaselineMs(
          tier.map(a => stableAccountKey(a)),
          family,
          now,
        );

        const scoredInputs = tier.map((account, i) => ({
          account,
          index: account.index,
          utilization: windows[i].utilization,
          threshold,
          capacity: usePlanWeights ? planWeights[i] : null,
          reserve: accountManager.burnRateLearner.reserve(account.index, windows[i].bucket),
          load: accountManager.sessionTracker.activeCountFor(account.index, now) + (account.inFlight || 0),
          concCap: accountManager.concurrencyLearner.cap(account.index),
        }));

        const maxRemaining = Math.max(0, ...scoredInputs.map(c => {
          const u = Number.isFinite(c.utilization) ? c.utilization : 0;
          const head = Math.max(0, threshold - u);
          return c.capacity != null ? c.capacity * head : head;
        }));

        let best = null;
        let bestScore = -Infinity;
        let bestReset = Infinity;
        for (const c of scoredInputs) {
          const { penalty: latencyPenalty } = accountManager.latencyTracker.penaltyFor(
            stableAccountKey(c.account),
            family,
            { baselineMs: scoringBaselineMs, latencyWeight, now },
          );
          const breakdown = scoreCandidate({ ...c, maxRemaining, latencyPenalty }, adaptiveOpts);
          scoreBreakdownByIndex.set(c.account.index, breakdown);
          const reset = governingWeeklyResetReadOnly(accountManager, c.account, model, now) || -Infinity;
          if (breakdown.score > bestScore || (breakdown.score === bestScore && reset < bestReset)) {
            best = c.account;
            bestScore = breakdown.score;
            bestReset = reset;
          }
        }
        if (best && bestScore > 0) {
          selectedAccount = best;
          selectionReason = 'adaptive-score';
        }
      }

      if (!selectedAccount && (mode === 'even' || mode === 'adaptive')) {
        const snap = buildBandSnapshotReadOnly(accountManager, banded, model, now);
        const pressures = accountManager.expiryRouting?.enabled
          ? snap.accounts.map(a => pressureRank(pressureOf(a, now)))
          : banded.map(() => pressureRank({ kind: 'absent', reason: 'expiry-routing-off' }));
        const spentAll = belowBandFloorReadOnly(accountManager, banded, model, now);
        banded.forEach((a, i) => belowBandByIndex.set(a.index, Boolean(spentAll[i])));

        let best = null;
        let bestPriority = Infinity;
        let bestSpent = Infinity;
        let bestSessions = Infinity;
        let bestInFlight = Infinity;
        let bestPressure = Infinity;
        let bestReset = Infinity;
        banded.forEach((account, i) => {
          const prio = account.priority || 0;
          const heldOff = spentAll[i];
          const sess = accountManager.sessionTracker.activeCountFor(account.index, now);
          const inFlight = account.inFlight || 0;
          const pressure = pressures[i];
          const reset = (accountManager.expiryRouting?.enabled
            ? governingWindowReadOnly(accountManager, account, model, now).resetAt
            : governingWeeklyResetReadOnly(accountManager, account, model, now)) || -Infinity;
          const samePrio = prio === bestPriority;
          const sameSpend = samePrio && heldOff === bestSpent;
          if (prio < bestPriority
            || (samePrio && heldOff < bestSpent)
            || (sameSpend && sess < bestSessions)
            || (sameSpend && sess === bestSessions && inFlight < bestInFlight)
            || (sameSpend && sess === bestSessions && inFlight === bestInFlight && pressure < bestPressure)
            || (sameSpend && sess === bestSessions && inFlight === bestInFlight && pressure === bestPressure && reset < bestReset)) {
            best = account;
            bestPriority = prio;
            bestSpent = heldOff;
            bestSessions = sess;
            bestInFlight = inFlight;
            bestPressure = pressure;
            bestReset = reset;
          }
        });
        selectedAccount = best;
        selectionReason = 'least-loaded';
      }

      if (!selectedAccount) {
        // 'off' mode: honor sticky currentIndex if eligible, non-draining, preferred, and not preempted
        const current = accounts[accountManager.currentIndex];
        const inPool = current && pool.some(a => a.index === current.index);
        if (inPool) {
          const preempted = banded.some(a =>
            (a.priority || 0) < (current.priority || 0)
            || ((a.priority || 0) === (current.priority || 0) && a.index < current.index));
          if (!preempted && (!weekly || weekly.index === current.index)) {
            selectedAccount = current;
            selectionReason = 'current-account';
          }
        }
        if (!selectedAccount) {
          let best = null;
          let bestPriority = Infinity;
          for (const account of banded) {
            const prio = account.priority || 0;
            if (prio < bestPriority || (prio === bestPriority && account.index < (best?.index ?? Infinity))) {
              bestPriority = prio;
              best = account;
            }
          }
          selectedAccount = best;
          selectionReason = 'best-available';
        }
      }
    }
  }

  // Construct strictly whitelisted, secret-free candidate breakdown rows
  const candidates = candidateMeta.map(m => {
    const penaltyInfo = accountManager.latencyTracker.penaltyFor(m.accountKey, family, {
      baselineMs: scoringBaselineMs,
      latencyWeight,
      now,
    });
    const breakdown = scoreBreakdownByIndex.get(m.account.index) || null;
    return {
      id: m.account.id || null,
      index: m.account.index,
      accountKey: m.accountKey,
      name: m.account.name,
      provider: providerOf(m.account),
      priority: m.account.priority || 0,
      eligible: m.eligible,
      unavailableReason: m.unavailableReason,
      circuitBreaker: m.cb,
      drain: m.drain,
      latency: {
        samples: m.latencyStats.samples,
        ewmaTtftMs: m.latencyStats.ewmaTtftMs,
        p50TtftMs: m.latencyStats.p50TtftMs,
        p95TtftMs: m.latencyStats.p95TtftMs,
        errorRate: m.latencyStats.errorRate,
        stale: m.latencyStats.stale,
        penalty: penaltyInfo.penalty,
        baselineMs: penaltyInfo.baselineMs,
        coldStart: penaltyInfo.coldStart,
      },
      score: breakdown ? breakdown.score : null,
      scoreBreakdown: breakdown,
      preferred: m.preferred,
      belowBandFloor: Boolean(belowBandByIndex.get(m.account.index)),
    };
  });

  return {
    selectedAccount,
    selectionReason,
    bandSummary,
    antiStarvationFallback,
    candidates,
  };
}

/**
 * Pure side-effect-free dry-run routing trace sharing exact live policy,
 * availability, circuit-breaker, soft-drain, band-decision, adaptive+latency
 * scoring, and ordered fallback pool semantics.
 */
export function traceRoute(accountManager, params = {}) {
  const {
    model = null,
    provider = DEFAULT_PROVIDER,
    advisorModel = null,
    sessionId = null,
    clientName = null,
    clientEntry = null,
    config = {},
    exclude = null,
    rpmLimiter = null,
    fairShare = null,
    clientUsage = null,
    now = Date.now(),
  } = params;

  const effectiveProvider = provider || DEFAULT_PROVIDER;
  const family = modelFamily(model);
  const resolvedClientName = clientName || clientEntry?.name || null;

  // Stage 0: Effective policy, blockedModels, pure client quota, RPM peek, fair-share preview
  const policy = resolveEffectivePolicy({
    clientEntry,
    model,
    provider: effectiveProvider,
    config,
  });

  const agyIsolated = Boolean(policy.agyIsolated || isAgyModelName(model));

  let blockedBy = null;
  if (model && Array.isArray(config?.blockedModels)) {
    for (const pattern of config.blockedModels) {
      if (typeof pattern === 'string' && pattern && modelGlobMatches(pattern, model)) {
        blockedBy = { stage: 'blockedModels', status: 400, reason: 'model-blocked', pattern };
        break;
      }
    }
  }

  if (!blockedBy) {
    blockedBy = evaluateClientQuotaReadOnly({
      clientName: resolvedClientName,
      clientEntry,
      model,
      provider: effectiveProvider,
      agyIsolated,
      clientUsage,
      now,
    });
  }

  const rpm = rpmLimiter
    ? rpmLimiter.peek(resolvedClientName || 'anonymous', policy.maxRpm, now)
    : null;
  if (!blockedBy && rpm && !rpm.allowed) {
    blockedBy = {
      stage: 'rpmLimit',
      status: 429,
      reason: 'rate-limit-rpm',
      limit: rpm.limit,
      current: rpm.current,
      retryAfterSec: rpm.retryAfterSec,
    };
  }

  const concurrency = fairShare
    ? fairShare.admit(resolvedClientName || 'anonymous', { maxConcurrentStreams: policy.maxConcurrentStreams })
    : null;
  if (!blockedBy && concurrency && !concurrency.admitted) {
    blockedBy = {
      stage: 'concurrencyLimit',
      status: 429,
      reason: concurrency.limitReason || 'fair-share-congested',
      fairShare: concurrency.fairShare,
      keyStreams: concurrency.keyStreams,
    };
  }

  // Stage 1: Inviolable AGY isolation (never touches Anthropic/Codex candidates)
  if (agyIsolated) {
    return {
      ok: true,
      dryRun: true,
      timestamp: now,
      model,
      family,
      provider: 'agy',
      agyIsolated: true,
      policy,
      blockedBy,
      rpm,
      concurrency,
      sessionPin: null,
      bandSummary: null,
      antiStarvationFallback: false,
      fallbackEvaluated: false,
      fallbackTrace: [],
      selected: blockedBy ? null : { provider: 'agy', account: 'AGY' },
      candidates: [],
      reason: blockedBy ? blockedBy.reason : 'agy-isolated',
    };
  }

  // Stage 2: Pure read-only session pin inspection
  const bucket = accountManager._weeklyBucketFor(model);
  const sessionPin = readSessionPinReadOnly(accountManager.sessionTracker, sessionId, bucket, now);

  // Stage 3: Primary pool evaluation
  const primary = evaluatePoolReadOnly(accountManager, {
    model,
    advisorModel,
    provider: effectiveProvider,
    policy,
    exclude,
    sessionId,
    sessionPinInfo: sessionPin,
    now,
  });

  let selected = null;
  let reason = primary.selectionReason;
  let fallbackEvaluated = false;
  const fallbackTrace = [];

  if (blockedBy) {
    reason = blockedBy.reason;
  } else if (primary.selectedAccount) {
    selected = {
      id: primary.selectedAccount.id || null,
      index: primary.selectedAccount.index,
      accountKey: stableAccountKey(primary.selectedAccount),
      name: primary.selectedAccount.name,
      provider: providerOf(primary.selectedAccount),
      targetModel: model,
      fallbackPool: null,
      crossProviderFallback: false,
    };
  } else {
    // Stage 4: Ordered fallbackPools + legacy crossProviderFallback (never crossing AGY)
    const allowedProviders = Array.isArray(policy.allowedProviders) && policy.allowedProviders.length > 0
      ? policy.allowedProviders
      : null;

    if (Array.isArray(policy.fallbackPools) && policy.fallbackPools.length > 0) {
      fallbackEvaluated = true;
      for (const pool of policy.fallbackPools) {
        const poolProvider = pool.provider || effectiveProvider;
        if (allowedProviders && !allowedProviders.includes(poolProvider)) {
          fallbackTrace.push({
            pool: pool.name || poolProvider,
            provider: poolProvider,
            matched: false,
            reason: 'provider-not-allowed',
          });
          continue;
        }
        const sameProvider = poolProvider === effectiveProvider;
        const poolPolicy = {
          ...policy,
          accountPool: Array.isArray(pool.accounts) && pool.accounts.length > 0 ? pool.accounts : null,
          preferredAccounts: [],
        };
        const fbResult = evaluatePoolReadOnly(accountManager, {
          model: sameProvider ? model : null,
          advisorModel: sameProvider ? advisorModel : null,
          provider: poolProvider,
          policy: poolPolicy,
          exclude,
          sessionId,
          sessionPinInfo: sessionPin,
          now,
        });
        if (!fbResult.selectedAccount) {
          fallbackTrace.push({
            pool: pool.name || poolProvider,
            provider: poolProvider,
            accounts: pool.accounts || null,
            matched: false,
            selectedAccount: null,
            reason: 'no-eligible-accounts',
          });
          continue;
        }
        const targetModel = sameProvider
          ? model
          : (model ? substitutedModel(policy.fallbackPolicy, model, poolProvider) : null);
        const subAllowed = sameProvider || !model
          ? true
          : substitutionAllowed(policy.fallbackPolicy, model, poolProvider, targetModel);

        fallbackTrace.push({
          pool: pool.name || poolProvider,
          provider: poolProvider,
          accounts: pool.accounts || null,
          matched: subAllowed,
          selectedAccount: subAllowed ? fbResult.selectedAccount.name : null,
          targetModel,
          substitutionAllowed: subAllowed,
          reason: subAllowed ? 'fallback-pool-matched' : 'substitution-denied',
        });

        if (subAllowed) {
          selected = {
            id: fbResult.selectedAccount.id || null,
            index: fbResult.selectedAccount.index,
            accountKey: stableAccountKey(fbResult.selectedAccount),
            name: fbResult.selectedAccount.name,
            provider: providerOf(fbResult.selectedAccount),
            targetModel,
            fallbackPool: pool.name || poolProvider,
            crossProviderFallback: !sameProvider,
          };
          reason = 'fallback-pool';
          break;
        }
      }
    }

    if (!selected && accountManager.crossProviderFallback) {
      const altProvider = effectiveProvider === 'anthropic' ? 'codex' : 'anthropic';
      if (altProvider !== 'agy' && (!allowedProviders || allowedProviders.includes(altProvider))) {
        fallbackEvaluated = true;
        const altPolicy = { ...policy, accountPool: null, preferredAccounts: [] };
        const altResult = evaluatePoolReadOnly(accountManager, {
          model: null,
          advisorModel: null,
          provider: altProvider,
          policy: altPolicy,
          exclude,
          sessionId,
          sessionPinInfo: sessionPin,
          now,
        });
        if (altResult.selectedAccount) {
          const targetModel = model ? substitutedModel(policy.fallbackPolicy, model, altProvider) : null;
          const subAllowed = !model
            ? true
            : substitutionAllowed(policy.fallbackPolicy, model, altProvider, targetModel);
          fallbackTrace.push({
            pool: `cross-provider:${altProvider}`,
            provider: altProvider,
            accounts: null,
            matched: subAllowed,
            selectedAccount: subAllowed ? altResult.selectedAccount.name : null,
            targetModel,
            substitutionAllowed: subAllowed,
            reason: subAllowed ? 'cross-provider-fallback' : 'substitution-denied',
          });
          if (subAllowed) {
            selected = {
              id: altResult.selectedAccount.id || null,
              index: altResult.selectedAccount.index,
              accountKey: stableAccountKey(altResult.selectedAccount),
              name: altResult.selectedAccount.name,
              provider: providerOf(altResult.selectedAccount),
              targetModel,
              fallbackPool: null,
              crossProviderFallback: true,
            };
            reason = 'cross-provider-fallback';
          }
        } else {
          fallbackTrace.push({
            pool: `cross-provider:${altProvider}`,
            provider: altProvider,
            accounts: null,
            matched: false,
            selectedAccount: null,
            reason: 'no-eligible-accounts',
          });
        }
      }
    }
  }

  return {
    ok: true,
    dryRun: true,
    timestamp: now,
    model,
    family,
    provider: effectiveProvider,
    agyIsolated: false,
    policy,
    blockedBy,
    rpm,
    concurrency,
    sessionPin,
    bandSummary: primary.bandSummary,
    antiStarvationFallback: primary.antiStarvationFallback,
    fallbackEvaluated,
    fallbackTrace,
    selected,
    candidates: primary.candidates,
    reason,
  };
}
