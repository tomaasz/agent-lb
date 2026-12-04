// Per-(accountKey, modelFamily) O(1)-memory Float64Array TTFT & error-rate
// telemetry with bounded latencyPenalty scoring (ROUTE-02).
//
// Uses fixed-size Float64Array TTFT rings, Uint8Array error rings, and a single
// reusable Float64Array scratch buffer so p50/p95 computation performs zero
// per-call heap allocations. Cold-start and stale accounts stay neutral (1.0)
// and penalties are clamped to [minLatencyPenalty, 1.0] so recovered or slow
// accounts are never permanently starved.

import { modelFamily } from './model.js';

export const DEFAULT_LATENCY_OPTIONS = Object.freeze({
  windowSize: 64,
  ewmaAlpha: 0.25,
  minSamples: 3,
  latencyWeight: 0.25,
  errorRateWeight: 2.0,
  minLatencyPenalty: 0.20,
  baselineFloorMs: 250,
  defaultBaselineMs: 2000,
  staleAfterMs: 15 * 60_000,
  maxEntries: 2048,
});

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function normalizeAccountKey(accountKey) {
  return typeof accountKey === 'string' && accountKey.length > 0 ? accountKey : 'unknown';
}

function sortedMedian(sorted, count) {
  const mid = count >>> 1;
  return (count & 1) === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

export class LatencyTracker {
  constructor(opts = {}) {
    this._now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.opts = { ...DEFAULT_LATENCY_OPTIONS };
    this._entries = new Map();
    this._scratch = new Float64Array(this.opts.windowSize);
    this.configure(opts);
  }

  configure(opts = {}) {
    if (!opts || typeof opts !== 'object') return;
    if (Number.isInteger(opts.windowSize) && opts.windowSize >= 1) {
      this.opts.windowSize = opts.windowSize;
      if (this._scratch.length < this.opts.windowSize) {
        this._scratch = new Float64Array(this.opts.windowSize);
      }
    }
    if (typeof opts.ewmaAlpha === 'number' && Number.isFinite(opts.ewmaAlpha)
      && opts.ewmaAlpha > 0 && opts.ewmaAlpha <= 1) {
      this.opts.ewmaAlpha = opts.ewmaAlpha;
    }
    if (Number.isInteger(opts.minSamples) && opts.minSamples >= 1) {
      this.opts.minSamples = opts.minSamples;
    }
    if (typeof opts.latencyWeight === 'number' && Number.isFinite(opts.latencyWeight)
      && opts.latencyWeight >= 0 && opts.latencyWeight <= 5) {
      this.opts.latencyWeight = opts.latencyWeight;
    }
    if (typeof opts.errorRateWeight === 'number' && Number.isFinite(opts.errorRateWeight)
      && opts.errorRateWeight >= 0) {
      this.opts.errorRateWeight = opts.errorRateWeight;
    }
    if (typeof opts.minLatencyPenalty === 'number' && Number.isFinite(opts.minLatencyPenalty)
      && opts.minLatencyPenalty > 0 && opts.minLatencyPenalty <= 1) {
      this.opts.minLatencyPenalty = opts.minLatencyPenalty;
    }
    if (typeof opts.baselineFloorMs === 'number' && Number.isFinite(opts.baselineFloorMs)
      && opts.baselineFloorMs > 0) {
      this.opts.baselineFloorMs = opts.baselineFloorMs;
    }
    if (typeof opts.defaultBaselineMs === 'number' && Number.isFinite(opts.defaultBaselineMs)
      && opts.defaultBaselineMs > 0) {
      this.opts.defaultBaselineMs = opts.defaultBaselineMs;
    }
    if (typeof opts.staleAfterMs === 'number' && Number.isFinite(opts.staleAfterMs)
      && opts.staleAfterMs > 0) {
      this.opts.staleAfterMs = opts.staleAfterMs;
    }
    if (Number.isInteger(opts.maxEntries) && opts.maxEntries >= 1) {
      this.opts.maxEntries = opts.maxEntries;
    }
    this._evictToLimit(this._now());
  }

  get size() {
    return this._entries.size;
  }

  _makeKey(accountKey, family) {
    const acct = normalizeAccountKey(accountKey);
    const fam = modelFamily(family);
    return { acct, fam, key: `${acct}\0${fam}` };
  }

  _isStale(entry, now) {
    return entry.lastAt > 0 && (now - entry.lastAt) > this.opts.staleAfterMs;
  }

  _evictToLimit(now) {
    while (this._entries.size > this.opts.maxEntries) {
      let evictKey = null;
      for (const [k, entry] of this._entries) {
        if (this._isStale(entry, now)) {
          evictKey = k;
          break;
        }
      }
      if (evictKey === null) {
        evictKey = this._entries.keys().next().value;
      }
      this._entries.delete(evictKey);
    }
  }

  _getOrCreate(accountKey, family, now) {
    const { acct, fam, key } = this._makeKey(accountKey, family);
    let entry = this._entries.get(key);
    if (!entry) {
      if (this._entries.size >= this.opts.maxEntries) {
        const savedMax = this.opts.maxEntries;
        this.opts.maxEntries = Math.max(0, savedMax - 1);
        this._evictToLimit(now);
        this.opts.maxEntries = savedMax;
      }
      const ws = this.opts.windowSize;
      entry = {
        accountKey: acct,
        family: fam,
        samples: new Float64Array(ws),
        sampleHead: 0,
        sampleCount: 0,
        errorRing: new Uint8Array(ws),
        errorHead: 0,
        errorCount: 0,
        errorSum: 0,
        ewmaMs: null,
        lastAt: 0,
      };
      this._entries.set(key, entry);
    }
    return entry;
  }

  _pushErrorRing(entry, isError) {
    const size = entry.errorRing.length;
    const idx = entry.errorHead;
    if (entry.errorCount === size) {
      entry.errorSum -= entry.errorRing[idx];
    } else {
      entry.errorCount += 1;
    }
    const val = isError ? 1 : 0;
    entry.errorRing[idx] = val;
    entry.errorSum += val;
    entry.errorHead = (idx + 1) % size;
  }

  _percentiles(entry) {
    const count = entry.sampleCount;
    if (count === 0) return { p50: null, p95: null };
    if (this._scratch.length < count) {
      this._scratch = new Float64Array(count);
    }
    for (let i = 0; i < count; i++) {
      this._scratch[i] = entry.samples[i];
    }
    const view = this._scratch.subarray(0, count);
    view.sort();
    const p50 = sortedMedian(view, count);
    const p95Idx = Math.min(count - 1, Math.max(0, Math.ceil(count * 0.95) - 1));
    const p95 = view[p95Idx];
    return { p50, p95 };
  }

  /** Record a successful upstream TTFT observation in milliseconds. */
  observeLatency(accountKey, family, ttftMs, now = this._now()) {
    if (typeof ttftMs !== 'number' || !Number.isFinite(ttftMs) || ttftMs < 0) return false;
    const entry = this._getOrCreate(accountKey, family, now);
    entry.ewmaMs = entry.ewmaMs === null
      ? ttftMs
      : entry.ewmaMs * (1 - this.opts.ewmaAlpha) + ttftMs * this.opts.ewmaAlpha;

    const size = entry.samples.length;
    entry.samples[entry.sampleHead] = ttftMs;
    entry.sampleHead = (entry.sampleHead + 1) % size;
    if (entry.sampleCount < size) entry.sampleCount += 1;

    this._pushErrorRing(entry, false);
    entry.lastAt = now;
    return true;
  }

  /** Record a tripping upstream error in the sliding error-rate ring. */
  observeError(accountKey, family, now = this._now()) {
    const entry = this._getOrCreate(accountKey, family, now);
    this._pushErrorRing(entry, true);
    entry.lastAt = now;
    return true;
  }

  /** Pure read-only telemetry stats for one (accountKey, modelFamily). */
  stats(accountKey, family, now = this._now()) {
    const { key } = this._makeKey(accountKey, family);
    const entry = this._entries.get(key);
    if (!entry) {
      return {
        samples: 0,
        ewmaTtftMs: null,
        p50TtftMs: null,
        p95TtftMs: null,
        errorRate: 0,
        stale: false,
        lastAt: null,
      };
    }
    const stale = this._isStale(entry, now);
    const { p50, p95 } = this._percentiles(entry);
    const errorRate = entry.errorCount > 0 ? entry.errorSum / entry.errorCount : 0;
    return {
      samples: entry.sampleCount,
      ewmaTtftMs: entry.ewmaMs,
      p50TtftMs: p50,
      p95TtftMs: p95,
      errorRate,
      stale,
      lastAt: entry.lastAt || null,
    };
  }

  /**
   * Pure read-only peer median baseline (in ms) across peers in the same
   * modelFamily that have >= minSamples non-stale observations. Falls back to
   * defaultBaselineMs when no eligible peers exist.
   */
  peerBaselineMs(accountKeys, family, now = this._now()) {
    const values = [];
    for (const key of accountKeys || []) {
      const st = this.stats(key, family, now);
      if (
        !st.stale
        && st.samples >= this.opts.minSamples
        && Number.isFinite(st.ewmaTtftMs)
        && Number.isFinite(st.p95TtftMs)
      ) {
        values.push(0.5 * st.ewmaTtftMs + 0.5 * st.p95TtftMs);
      }
    }
    if (values.length === 0) return this.opts.defaultBaselineMs;
    values.sort((a, b) => a - b);
    return sortedMedian(values, values.length);
  }

  /** Pure read-only bounded latency penalty in [minLatencyPenalty, 1.0]. */
  penaltyFor(accountKey, family, { baselineMs, latencyWeight, now } = {}) {
    const t = now ?? this._now();
    const st = this.stats(accountKey, family, t);
    const baseline = typeof baselineMs === 'number' && Number.isFinite(baselineMs) && baselineMs > 0
      ? baselineMs
      : this.opts.defaultBaselineMs;
    const weight = typeof latencyWeight === 'number' && Number.isFinite(latencyWeight) && latencyWeight >= 0
      ? latencyWeight
      : this.opts.latencyWeight;

    if (st.stale) {
      return {
        penalty: 1.0,
        effectiveTtftMs: null,
        baselineMs: baseline,
        errorRate: 0,
        coldStart: false,
        stale: true,
      };
    }

    if (st.samples < this.opts.minSamples) {
      return {
        penalty: 1.0,
        effectiveTtftMs: null,
        baselineMs: baseline,
        errorRate: st.errorRate,
        coldStart: true,
        stale: false,
      };
    }

    const effectiveTtftMs = 0.5 * st.ewmaTtftMs + 0.5 * st.p95TtftMs;
    const denom = Math.max(baseline, this.opts.baselineFloorMs);
    const excessRatio = Math.max(0, (effectiveTtftMs - baseline) / denom);
    const ttftFactor = 1 / (1 + weight * excessRatio);
    const errFactor = 1 / (1 + this.opts.errorRateWeight * st.errorRate);
    const penalty = clamp(ttftFactor * errFactor, this.opts.minLatencyPenalty, 1.0);

    return {
      penalty,
      effectiveTtftMs,
      baselineMs: baseline,
      errorRate: st.errorRate,
      coldStart: false,
      stale: false,
    };
  }

  /** Pure read-only aggregate summary across all model families for one account. */
  accountSummary(accountKey, now = this._now()) {
    const acct = normalizeAccountKey(accountKey);
    const prefix = `${acct}\0`;
    const byFamily = {};

    let sampleWeightTotal = 0;
    let p50Weighted = 0;
    let p95Weighted = 0;
    let ewmaWeighted = 0;
    let totalErrObs = 0;
    let totalErrCount = 0;

    for (const [key, entry] of this._entries) {
      if (!key.startsWith(prefix)) continue;
      const stale = this._isStale(entry, now);
      const { p50, p95 } = this._percentiles(entry);
      const errorRate = entry.errorCount > 0 ? entry.errorSum / entry.errorCount : 0;
      byFamily[entry.family] = {
        samples: entry.sampleCount,
        ewmaTtftMs: entry.ewmaMs,
        p50TtftMs: p50,
        p95TtftMs: p95,
        errorRate,
        stale,
        lastAt: entry.lastAt || null,
      };
      if (!stale) {
        if (entry.sampleCount > 0) {
          sampleWeightTotal += entry.sampleCount;
          p50Weighted += p50 * entry.sampleCount;
          p95Weighted += p95 * entry.sampleCount;
          ewmaWeighted += entry.ewmaMs * entry.sampleCount;
        }
        if (entry.errorCount > 0) {
          totalErrObs += entry.errorCount;
          totalErrCount += entry.errorSum;
        }
      }
    }

    return {
      ttftP50Ms: sampleWeightTotal > 0 ? p50Weighted / sampleWeightTotal : null,
      ttftP95Ms: sampleWeightTotal > 0 ? p95Weighted / sampleWeightTotal : null,
      ewmaTtftMs: sampleWeightTotal > 0 ? ewmaWeighted / sampleWeightTotal : null,
      errorRate: totalErrObs > 0 ? totalErrCount / totalErrObs : 0,
      byFamily,
    };
  }

  /** Forget all latency entries for a removed account. */
  forget(accountKey) {
    const acct = normalizeAccountKey(accountKey);
    const prefix = `${acct}\0`;
    let removed = 0;
    for (const key of [...this._entries.keys()]) {
      if (key.startsWith(prefix)) {
        this._entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}
