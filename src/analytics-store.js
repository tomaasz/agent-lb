import { OVERFLOW_KEY } from './client-usage.js';
import { computePromptCacheAnalytics } from './fleet-capacity.js';

export const TTFT_HISTOGRAM_BOUNDS_MS = Object.freeze([
  25, 50, 100, 200, 350, 500, 750, 1000,
  1500, 2000, 3000, 5000, 8000, 12000, 20000, 30000,
  60000, 120000, 300000, Infinity,
]);

const HIST_BINS = TTFT_HISTOGRAM_BOUNDS_MS.length;
const LAST_FINITE_BOUND_MS = TTFT_HISTOGRAM_BOUNDS_MS[HIST_BINS - 2];
const MAX_UINT32 = 0xffffffff;

export const BUCKETS_24H = 288;
export const BUCKET_MS_5M = 5 * 60_000;
export const BUCKETS_7D = 168;
export const BUCKET_MS_1H = 60 * 60_000;

export const MAX_ACCOUNTS_PER_BUCKET = 64;
export const MAX_CLIENTS_PER_BUCKET = 64;
export const MAX_PROJECTS_PER_BUCKET = 64;
export const MAX_PROVIDERS_PER_BUCKET = 8;
export const MAX_MODELS_PER_BUCKET = 64;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function observeHistogram(hist, ttftMs) {
  if (!hist || hist.length !== HIST_BINS || ttftMs == null || typeof ttftMs === 'boolean') return;
  const v = Number(ttftMs);
  if (!Number.isFinite(v) || v < 0) return;
  for (let i = 0; i < HIST_BINS - 1; i += 1) {
    if (v <= TTFT_HISTOGRAM_BOUNDS_MS[i]) {
      hist[i] += 1;
      return;
    }
  }
  hist[HIST_BINS - 1] += 1;
}

export function histogramQuantile(hist, q) {
  if (!hist || hist.length !== HIST_BINS) return null;
  const qn = Number(q);
  if (!Number.isFinite(qn) || qn < 0 || qn > 1) return null;
  let total = 0;
  for (let i = 0; i < HIST_BINS; i += 1) {
    total += hist[i];
  }
  if (total <= 0) return null;
  const rank = total * qn;
  let cum = 0;
  let prevBound = 0;
  for (let i = 0; i < HIST_BINS - 1; i += 1) {
    const count = hist[i];
    const upperBound = TTFT_HISTOGRAM_BOUNDS_MS[i];
    if (count > 0) {
      const prevCum = cum;
      cum += count;
      if (cum >= rank) {
        const frac = (rank - prevCum) / count;
        return Math.round(prevBound + (upperBound - prevBound) * frac);
      }
    }
    prevBound = upperBound;
  }
  return LAST_FINITE_BOUND_MS;
}

function mergeHistograms(target, source) {
  for (let i = 0; i < HIST_BINS; i += 1) {
    target[i] += source[i];
  }
}

function restoreHistogram(target, rawHist) {
  if (!Array.isArray(rawHist)) return;
  const len = Math.min(HIST_BINS, rawHist.length);
  for (let i = 0; i < len; i += 1) {
    const v = Number(rawHist[i]);
    if (Number.isFinite(v) && v > 0) {
      target[i] = Math.min(MAX_UINT32, target[i] + Math.floor(v));
    }
  }
}

function sanitizeCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function sanitizePositiveLimit(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

function clampUnit(value) {
  return Math.max(0, Math.min(1, value));
}

function roundQuota(value) {
  return Math.round(value * 10_000) / 10_000;
}

function safeDimensionKey(raw, maxLen = 96) {
  if (raw == null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const cut = trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
  // Re-materialize via UTF-8 Buffer so V8 releases any parent SlicedString backing store.
  const detached = Buffer.from(cut, 'utf8').toString('utf8');
  if (FORBIDDEN_KEYS.has(detached)) return OVERFLOW_KEY;
  return detached;
}

function getOrCreateMapEntry(mapObj, rawKey, maxKeys, factory, maxKeyLen = 96) {
  const key = safeDimensionKey(rawKey, maxKeyLen);
  if (!key) return null;
  if (Object.hasOwn(mapObj, key)) return mapObj[key];
  const targetKey = key !== OVERFLOW_KEY && Object.keys(mapObj).length >= maxKeys
    ? OVERFLOW_KEY
    : key;
  if (!Object.hasOwn(mapObj, targetKey)) {
    mapObj[targetKey] = factory();
  }
  return mapObj[targetKey];
}

function createEmptySimpleEntry() {
  return {
    requests: 0,
    errors: 0,
    failovers: 0,
    cacheBreaks: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
}

function createEmptyProviderEntry() {
  return {
    ...createEmptySimpleEntry(),
    ttftHist: new Uint32Array(HIST_BINS),
  };
}

function createEmptyAccountEntry() {
  return {
    ...createEmptySimpleEntry(),
    quotaUtilSum: 0,
    quotaUtilSamples: 0,
    quotaUtilMax: null,
    ttftHist: new Uint32Array(HIST_BINS),
  };
}

function createEmptyBucket(ts = -1) {
  return {
    ts,
    ...createEmptySimpleEntry(),
    quotaUtilSum: 0,
    quotaUtilSamples: 0,
    quotaUtilMax: null,
    ttftHist: new Uint32Array(HIST_BINS),
    byAccount: Object.create(null),
    byClient: Object.create(null),
    byProject: Object.create(null),
    byProvider: Object.create(null),
    byModel: Object.create(null),
  };
}

function resetBucketInPlace(bucket, ts) {
  bucket.ts = ts;
  bucket.requests = 0;
  bucket.errors = 0;
  bucket.failovers = 0;
  bucket.cacheBreaks = 0;
  bucket.inputTokens = 0;
  bucket.outputTokens = 0;
  bucket.cacheReadTokens = 0;
  bucket.cacheCreationTokens = 0;
  bucket.quotaUtilSum = 0;
  bucket.quotaUtilSamples = 0;
  bucket.quotaUtilMax = null;
  bucket.ttftHist.fill(0);
  bucket.byAccount = Object.create(null);
  bucket.byClient = Object.create(null);
  bucket.byProject = Object.create(null);
  bucket.byProvider = Object.create(null);
  bucket.byModel = Object.create(null);
}

function addCounters(target, counts) {
  target.requests += counts.requests;
  target.errors += counts.errors;
  target.failovers += counts.failovers;
  target.cacheBreaks += counts.cacheBreaks || 0;
  target.inputTokens += counts.inputTokens;
  target.outputTokens += counts.outputTokens;
  target.cacheReadTokens += counts.cacheReadTokens;
  target.cacheCreationTokens += counts.cacheCreationTokens;
}

function addQuotaSample(target, util) {
  target.quotaUtilSum += util;
  target.quotaUtilSamples += 1;
  target.quotaUtilMax = target.quotaUtilMax === null ? util : Math.max(target.quotaUtilMax, util);
}

function mergeQuotaFields(target, source) {
  if (source.quotaUtilSamples <= 0) return;
  target.quotaUtilSum += source.quotaUtilSum;
  target.quotaUtilSamples += source.quotaUtilSamples;
  if (source.quotaUtilMax !== null) {
    target.quotaUtilMax = target.quotaUtilMax === null
      ? source.quotaUtilMax
      : Math.max(target.quotaUtilMax, source.quotaUtilMax);
  }
}

function restoreQuotaFields(target, raw) {
  const samples = sanitizeCount(raw.quotaUtilSamples);
  if (samples <= 0) return;
  const rawSum = Number(raw.quotaUtilSum);
  const sum = Number.isFinite(rawSum) && rawSum >= 0 ? Math.min(samples, rawSum) : 0;
  target.quotaUtilSum += sum;
  target.quotaUtilSamples += samples;
  if (raw.quotaUtilMax != null && typeof raw.quotaUtilMax !== 'boolean') {
    const rawMax = Number(raw.quotaUtilMax);
    if (Number.isFinite(rawMax)) {
      const clampedMax = clampUnit(rawMax);
      target.quotaUtilMax = target.quotaUtilMax === null
        ? clampedMax
        : Math.max(target.quotaUtilMax, clampedMax);
    }
  }
}

function extractSanitizedCounts(raw) {
  const failovers = sanitizeCount(raw.failovers);
  return {
    requests: sanitizeCount(raw.requests),
    errors: sanitizeCount(raw.errors),
    failovers,
    cacheBreaks: Object.hasOwn(raw, 'cacheBreaks') ? sanitizeCount(raw.cacheBreaks) : failovers,
    inputTokens: sanitizeCount(raw.inputTokens),
    outputTokens: sanitizeCount(raw.outputTokens),
    cacheReadTokens: sanitizeCount(raw.cacheReadTokens),
    cacheCreationTokens: sanitizeCount(raw.cacheCreationTokens),
  };
}

function serializeSimpleMap(mapObj) {
  const out = Object.create(null);
  for (const [key, entry] of Object.entries(mapObj)) {
    out[key] = {
      requests: entry.requests,
      errors: entry.errors,
      failovers: entry.failovers,
      cacheBreaks: entry.cacheBreaks || 0,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheCreationTokens: entry.cacheCreationTokens,
    };
  }
  return Object.fromEntries(Object.entries(out));
}

function serializeProviderMap(mapObj) {
  const out = Object.create(null);
  for (const [key, entry] of Object.entries(mapObj)) {
    out[key] = {
      requests: entry.requests,
      errors: entry.errors,
      failovers: entry.failovers,
      cacheBreaks: entry.cacheBreaks || 0,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheCreationTokens: entry.cacheCreationTokens,
      ttftHist: Array.from(entry.ttftHist),
    };
  }
  return Object.fromEntries(Object.entries(out));
}

function serializeAccountMap(mapObj) {
  const out = Object.create(null);
  for (const [key, entry] of Object.entries(mapObj)) {
    out[key] = {
      requests: entry.requests,
      errors: entry.errors,
      failovers: entry.failovers,
      cacheBreaks: entry.cacheBreaks || 0,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheCreationTokens: entry.cacheCreationTokens,
      quotaUtilSum: entry.quotaUtilSum,
      quotaUtilSamples: entry.quotaUtilSamples,
      quotaUtilMax: entry.quotaUtilMax,
      ttftHist: Array.from(entry.ttftHist),
    };
  }
  return Object.fromEntries(Object.entries(out));
}

function summarizeAccountMap(accMap) {
  const out = Object.create(null);
  for (const [key, entry] of Object.entries(accMap)) {
    out[key] = {
      requests: entry.requests,
      errors: entry.errors,
      failovers: entry.failovers,
      cacheBreaks: entry.cacheBreaks || 0,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheCreationTokens: entry.cacheCreationTokens,
      ttftP50Ms: histogramQuantile(entry.ttftHist, 0.5),
      ttftP95Ms: histogramQuantile(entry.ttftHist, 0.95),
      ttftP99Ms: histogramQuantile(entry.ttftHist, 0.99),
      avgQuotaUtil: entry.quotaUtilSamples > 0
        ? roundQuota(entry.quotaUtilSum / entry.quotaUtilSamples)
        : null,
      maxQuotaUtil: entry.quotaUtilMax !== null ? roundQuota(entry.quotaUtilMax) : null,
    };
  }
  return Object.fromEntries(Object.entries(out));
}

function summarizeProviderMap(accMap) {
  const out = Object.create(null);
  for (const [key, entry] of Object.entries(accMap)) {
    out[key] = {
      requests: entry.requests,
      errors: entry.errors,
      failovers: entry.failovers,
      cacheBreaks: entry.cacheBreaks || 0,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheCreationTokens: entry.cacheCreationTokens,
      ttftP50Ms: histogramQuantile(entry.ttftHist, 0.5),
      ttftP95Ms: histogramQuantile(entry.ttftHist, 0.95),
      ttftP99Ms: histogramQuantile(entry.ttftHist, 0.99),
    };
  }
  return Object.fromEntries(Object.entries(out));
}

function slotIndexFor(alignedTs, bucketMs, numBuckets) {
  const bucketNumber = Math.floor(alignedTs / bucketMs);
  return ((bucketNumber % numBuckets) + numBuckets) % numBuckets;
}

export class AnalyticsStore {
  constructor({
    now = () => Date.now(),
    maxAccountsPerBucket = MAX_ACCOUNTS_PER_BUCKET,
    maxClientsPerBucket = MAX_CLIENTS_PER_BUCKET,
    maxProjectsPerBucket = MAX_PROJECTS_PER_BUCKET,
    maxProvidersPerBucket = MAX_PROVIDERS_PER_BUCKET,
    maxModelsPerBucket = MAX_MODELS_PER_BUCKET,
  } = {}) {
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._maxAccountsPerBucket = sanitizePositiveLimit(maxAccountsPerBucket, MAX_ACCOUNTS_PER_BUCKET);
    this._maxClientsPerBucket = sanitizePositiveLimit(maxClientsPerBucket, MAX_CLIENTS_PER_BUCKET);
    this._maxProjectsPerBucket = sanitizePositiveLimit(maxProjectsPerBucket, MAX_PROJECTS_PER_BUCKET);
    this._maxProvidersPerBucket = sanitizePositiveLimit(maxProvidersPerBucket, MAX_PROVIDERS_PER_BUCKET);
    this._maxModelsPerBucket = sanitizePositiveLimit(maxModelsPerBucket, MAX_MODELS_PER_BUCKET);
    this._r24h = Array.from({ length: BUCKETS_24H }, () => createEmptyBucket(-1));
    this._r7d = Array.from({ length: BUCKETS_7D }, () => createEmptyBucket(-1));
  }

  _slotFor(ring, numBuckets, bucketMs, ts, currentNow) {
    if (!Number.isFinite(ts) || !Number.isFinite(currentNow)) return null;
    const currentAligned = Math.floor(currentNow / bucketMs) * bucketMs;
    const alignedTs = Math.floor(ts / bucketMs) * bucketMs;
    const minAllowedTs = currentAligned - (numBuckets - 1) * bucketMs;
    if (alignedTs < minAllowedTs || alignedTs > currentAligned + bucketMs) {
      return null;
    }
    const idx = slotIndexFor(alignedTs, bucketMs, numBuckets);
    const slot = ring[idx];
    if (slot.ts !== alignedTs) {
      resetBucketInPlace(slot, alignedTs);
    }
    return slot;
  }

  _applyRequestToSlot(slot, counts, ttftMs, account, client, project, provider, model) {
    if (!slot) return false;
    addCounters(slot, counts);
    observeHistogram(slot.ttftHist, ttftMs);

    const acctEntry = getOrCreateMapEntry(
      slot.byAccount,
      account,
      this._maxAccountsPerBucket,
      createEmptyAccountEntry,
    );
    if (acctEntry) {
      addCounters(acctEntry, counts);
      observeHistogram(acctEntry.ttftHist, ttftMs);
    }

    const clientEntry = getOrCreateMapEntry(
      slot.byClient,
      client,
      this._maxClientsPerBucket,
      createEmptySimpleEntry,
    );
    if (clientEntry) {
      addCounters(clientEntry, counts);
    }

    const projectEntry = getOrCreateMapEntry(
      slot.byProject,
      project,
      this._maxProjectsPerBucket,
      createEmptySimpleEntry,
    );
    if (projectEntry) {
      addCounters(projectEntry, counts);
    }

    const providerEntry = getOrCreateMapEntry(
      slot.byProvider,
      provider,
      this._maxProvidersPerBucket,
      createEmptyProviderEntry,
      32,
    );
    if (providerEntry) {
      addCounters(providerEntry, counts);
      observeHistogram(providerEntry.ttftHist, ttftMs);
    }

    const modelEntry = getOrCreateMapEntry(
      slot.byModel,
      model,
      this._maxModelsPerBucket,
      createEmptySimpleEntry,
    );
    if (modelEntry) {
      addCounters(modelEntry, counts);
    }

    return true;
  }

  recordRequest(sample) {
    if (!sample || typeof sample !== 'object') return false;
    const currentNow = this._now();
    const ts = sample.ts != null ? Number(sample.ts) : currentNow;
    const status = Number(sample.status);
    const isError = sample.failed === true || (Number.isFinite(status) && status >= 400);
    const hasFailover = Number(sample.failoverCount) > 0;
    const cacheBreakCount = typeof sample.cacheBreaks === 'number'
      ? sanitizeCount(sample.cacheBreaks)
      : (sample.cacheBreak === true || (sample.cacheBreak !== false && hasFailover) ? 1 : 0);
    const counts = {
      requests: 1,
      errors: isError ? 1 : 0,
      failovers: hasFailover ? 1 : 0,
      cacheBreaks: cacheBreakCount,
      inputTokens: sanitizeCount(sample.inputTokens),
      outputTokens: sanitizeCount(sample.outputTokens),
      cacheReadTokens: sanitizeCount(sample.cacheReadTokens),
      cacheCreationTokens: sanitizeCount(sample.cacheCreationTokens),
    };
    const modelName = sample.finalModel || sample.requestedModel || sample.model || null;
    const projectName = sample.project || null;

    const s24 = this._slotFor(this._r24h, BUCKETS_24H, BUCKET_MS_5M, ts, currentNow);
    const s7 = this._slotFor(this._r7d, BUCKETS_7D, BUCKET_MS_1H, ts, currentNow);
    const ok24 = this._applyRequestToSlot(s24, counts, sample.ttftMs, sample.account, sample.client, projectName, sample.provider, modelName);
    const ok7 = this._applyRequestToSlot(s7, counts, sample.ttftMs, sample.account, sample.client, projectName, sample.provider, modelName);
    return ok24 || ok7;
  }

  _applyQuotaToSlot(slot, account, util) {
    if (!slot) return false;
    addQuotaSample(slot, util);
    const acctEntry = getOrCreateMapEntry(
      slot.byAccount,
      account,
      this._maxAccountsPerBucket,
      createEmptyAccountEntry,
    );
    if (acctEntry) {
      addQuotaSample(acctEntry, util);
    }
    return true;
  }

  recordQuota(sample) {
    if (!sample || typeof sample !== 'object') return false;
    if (sample.utilization == null || typeof sample.utilization === 'boolean') return false;
    const rawUtil = Number(sample.utilization);
    if (!Number.isFinite(rawUtil)) return false;
    const util = clampUnit(rawUtil);
    const currentNow = this._now();
    const ts = sample.ts != null ? Number(sample.ts) : currentNow;

    const s24 = this._slotFor(this._r24h, BUCKETS_24H, BUCKET_MS_5M, ts, currentNow);
    const s7 = this._slotFor(this._r7d, BUCKETS_7D, BUCKET_MS_1H, ts, currentNow);
    const ok24 = this._applyQuotaToSlot(s24, sample.account, util);
    const ok7 = this._applyQuotaToSlot(s7, sample.account, util);
    return ok24 || ok7;
  }

  query({
    window,
    range,
    account = null,
    client = null,
    project = null,
    provider = null,
    now = this._now(),
  } = {}) {
    const selected = range ?? window ?? '24h';
    if (selected !== '24h' && selected !== '7d') {
      throw new RangeError("invalid analytics range: expected '24h' or '7d'");
    }
    const is24h = selected === '24h';
    const ring = is24h ? this._r24h : this._r7d;
    const numBuckets = is24h ? BUCKETS_24H : BUCKETS_7D;
    const bucketMs = is24h ? BUCKET_MS_5M : BUCKET_MS_1H;

    const parsedNow = Number(now);
    const currentNow = Number.isFinite(parsedNow) ? parsedNow : this._now();
    const toTs = Math.floor(currentNow / bucketMs) * bucketMs;
    const fromTs = toTs - (numBuckets - 1) * bucketMs;

    const accountFilter = account != null ? safeDimensionKey(account) : null;
    const clientFilter = client != null ? safeDimensionKey(client) : null;
    const projectFilter = project != null ? safeDimensionKey(project) : null;
    const providerFilter = provider != null ? safeDimensionKey(provider, 32) : null;

    const totalAgg = createEmptyAccountEntry();
    const accAccounts = Object.create(null);
    const accClients = Object.create(null);
    const accProjects = Object.create(null);
    const accProviders = Object.create(null);
    const accModels = Object.create(null);
    const series = new Array(numBuckets);

    for (let i = 0; i < numBuckets; i += 1) {
      const ts = fromTs + i * bucketMs;
      const idx = slotIndexFor(ts, bucketMs, numBuckets);
      const candidate = ring[idx];
      const bucket = candidate.ts === ts ? candidate : null;

      let projected = bucket;
      if (bucket) {
        if (accountFilter) {
          projected = Object.hasOwn(bucket.byAccount, accountFilter) ? bucket.byAccount[accountFilter] : null;
        } else if (clientFilter) {
          projected = Object.hasOwn(bucket.byClient, clientFilter) ? bucket.byClient[clientFilter] : null;
        } else if (projectFilter) {
          projected = Object.hasOwn(bucket.byProject || {}, projectFilter) ? bucket.byProject[projectFilter] : null;
        } else if (providerFilter) {
          projected = Object.hasOwn(bucket.byProvider, providerFilter) ? bucket.byProvider[providerFilter] : null;
        }

        for (const [k, entry] of Object.entries(bucket.byAccount)) {
          if (!Object.hasOwn(accAccounts, k)) accAccounts[k] = createEmptyAccountEntry();
          addCounters(accAccounts[k], entry);
          mergeQuotaFields(accAccounts[k], entry);
          mergeHistograms(accAccounts[k].ttftHist, entry.ttftHist);
        }
        for (const [k, entry] of Object.entries(bucket.byClient)) {
          if (!Object.hasOwn(accClients, k)) accClients[k] = createEmptySimpleEntry();
          addCounters(accClients[k], entry);
        }
        for (const [k, entry] of Object.entries(bucket.byProject || {})) {
          if (!Object.hasOwn(accProjects, k)) accProjects[k] = createEmptySimpleEntry();
          addCounters(accProjects[k], entry);
        }
        for (const [k, entry] of Object.entries(bucket.byProvider)) {
          if (!Object.hasOwn(accProviders, k)) accProviders[k] = createEmptyProviderEntry();
          addCounters(accProviders[k], entry);
          mergeHistograms(accProviders[k].ttftHist, entry.ttftHist);
        }
        for (const [k, entry] of Object.entries(bucket.byModel || {})) {
          if (!Object.hasOwn(accModels, k)) accModels[k] = createEmptySimpleEntry();
          addCounters(accModels[k], entry);
        }
      }

      if (projected) {
        addCounters(totalAgg, projected);
        if (projected.ttftHist) {
          mergeHistograms(totalAgg.ttftHist, projected.ttftHist);
        }
        if (projected.quotaUtilSamples > 0) {
          mergeQuotaFields(totalAgg, projected);
        }
      }

      const hasHist = Boolean(projected && projected.ttftHist);
      const hasQuota = Boolean(projected && projected.quotaUtilSamples > 0);
      series[i] = {
        ts,
        requests: projected ? projected.requests : 0,
        errors: projected ? projected.errors : 0,
        failovers: projected ? projected.failovers : 0,
        cacheBreaks: projected ? (projected.cacheBreaks || 0) : 0,
        inputTokens: projected ? projected.inputTokens : 0,
        outputTokens: projected ? projected.outputTokens : 0,
        cacheReadTokens: projected ? projected.cacheReadTokens : 0,
        cacheCreationTokens: projected ? projected.cacheCreationTokens : 0,
        ttftP50Ms: hasHist ? histogramQuantile(projected.ttftHist, 0.5) : null,
        ttftP95Ms: hasHist ? histogramQuantile(projected.ttftHist, 0.95) : null,
        ttftP99Ms: hasHist ? histogramQuantile(projected.ttftHist, 0.99) : null,
        avgQuotaUtil: hasQuota ? roundQuota(projected.quotaUtilSum / projected.quotaUtilSamples) : null,
        maxQuotaUtil: hasQuota && projected.quotaUtilMax !== null ? roundQuota(projected.quotaUtilMax) : null,
      };
    }

    const totals = {
      requests: totalAgg.requests,
      errors: totalAgg.errors,
      failovers: totalAgg.failovers,
      cacheBreaks: totalAgg.cacheBreaks || 0,
      inputTokens: totalAgg.inputTokens,
      outputTokens: totalAgg.outputTokens,
      cacheReadTokens: totalAgg.cacheReadTokens,
      cacheCreationTokens: totalAgg.cacheCreationTokens,
      ttftP50Ms: histogramQuantile(totalAgg.ttftHist, 0.5),
      ttftP95Ms: histogramQuantile(totalAgg.ttftHist, 0.95),
      ttftP99Ms: histogramQuantile(totalAgg.ttftHist, 0.99),
      avgQuotaUtil: totalAgg.quotaUtilSamples > 0
        ? roundQuota(totalAgg.quotaUtilSum / totalAgg.quotaUtilSamples)
        : null,
      maxQuotaUtil: totalAgg.quotaUtilMax !== null ? roundQuota(totalAgg.quotaUtilMax) : null,
    };
    const byAccount = summarizeAccountMap(accAccounts);
    const byClient = serializeSimpleMap(accClients);
    const byProject = serializeSimpleMap(accProjects);
    const byProvider = summarizeProviderMap(accProviders);
    const byModel = serializeSimpleMap(accModels);
    const promptCache = computePromptCacheAnalytics({
      totals,
      byClient,
      byProject,
      byAccount,
    });

    return {
      ok: true,
      range: selected,
      window: selected,
      bucketMs,
      fromTs,
      toTs,
      histogramBoundsMs: TTFT_HISTOGRAM_BOUNDS_MS.map((b) => (Number.isFinite(b) ? b : null)),
      totals,
      series,
      byAccount,
      byClient,
      byProject,
      byProvider,
      byModel,
      promptCache,
    };
  }

  _serializeRing(ring, numBuckets, bucketMs, currentNow) {
    const currentAligned = Math.floor(currentNow / bucketMs) * bucketMs;
    const minAllowedTs = currentAligned - (numBuckets - 1) * bucketMs;
    const out = [];
    for (let i = 0; i < numBuckets; i += 1) {
      const b = ring[i];
      if (b.ts < minAllowedTs || b.ts > currentAligned + bucketMs) continue;
      if (b.requests === 0 && b.quotaUtilSamples === 0) continue;
      out.push({
        ts: b.ts,
        requests: b.requests,
        errors: b.errors,
        failovers: b.failovers,
        cacheBreaks: b.cacheBreaks || 0,
        inputTokens: b.inputTokens,
        outputTokens: b.outputTokens,
        cacheReadTokens: b.cacheReadTokens,
        cacheCreationTokens: b.cacheCreationTokens,
        quotaUtilSum: b.quotaUtilSum,
        quotaUtilSamples: b.quotaUtilSamples,
        quotaUtilMax: b.quotaUtilMax,
        ttftHist: Array.from(b.ttftHist),
        byAccount: serializeAccountMap(b.byAccount),
        byClient: serializeSimpleMap(b.byClient),
        byProject: serializeSimpleMap(b.byProject || {}),
        byProvider: serializeProviderMap(b.byProvider),
        byModel: serializeSimpleMap(b.byModel || {}),
      });
    }
    out.sort((a, b) => a.ts - b.ts);
    return out;
  }

  exportState(now = this._now()) {
    const parsedNow = Number(now);
    const currentNow = Number.isFinite(parsedNow) ? parsedNow : this._now();
    return {
      version: 1,
      exportedAt: currentNow,
      r24h: this._serializeRing(this._r24h, BUCKETS_24H, BUCKET_MS_5M, currentNow),
      r7d: this._serializeRing(this._r7d, BUCKETS_7D, BUCKET_MS_1H, currentNow),
    };
  }

  _restoreRing(entries, ring, numBuckets, bucketMs, currentNow) {
    if (!Array.isArray(entries)) return 0;
    let restored = 0;
    for (const raw of entries) {
      if (!raw || typeof raw !== 'object') continue;
      const ts = Number(raw.ts);
      const counts = extractSanitizedCounts(raw);
      const quotaSamples = sanitizeCount(raw.quotaUtilSamples);
      if (counts.requests === 0 && quotaSamples === 0) continue;

      const slot = this._slotFor(ring, numBuckets, bucketMs, ts, currentNow);
      if (!slot) continue;

      addCounters(slot, counts);
      restoreQuotaFields(slot, raw);
      restoreHistogram(slot.ttftHist, raw.ttftHist);

      if (raw.byAccount && typeof raw.byAccount === 'object' && !Array.isArray(raw.byAccount)) {
        for (const [k, rawEntry] of Object.entries(raw.byAccount)) {
          if (!rawEntry || typeof rawEntry !== 'object') continue;
          const entry = getOrCreateMapEntry(
            slot.byAccount,
            k,
            this._maxAccountsPerBucket,
            createEmptyAccountEntry,
          );
          if (!entry) continue;
          addCounters(entry, extractSanitizedCounts(rawEntry));
          restoreQuotaFields(entry, rawEntry);
          restoreHistogram(entry.ttftHist, rawEntry.ttftHist);
        }
      }

      if (raw.byClient && typeof raw.byClient === 'object' && !Array.isArray(raw.byClient)) {
        for (const [k, rawEntry] of Object.entries(raw.byClient)) {
          if (!rawEntry || typeof rawEntry !== 'object') continue;
          const entry = getOrCreateMapEntry(
            slot.byClient,
            k,
            this._maxClientsPerBucket,
            createEmptySimpleEntry,
          );
          if (!entry) continue;
          addCounters(entry, extractSanitizedCounts(rawEntry));
        }
      }

      if (raw.byProject && typeof raw.byProject === 'object' && !Array.isArray(raw.byProject)) {
        for (const [k, rawEntry] of Object.entries(raw.byProject)) {
          if (!rawEntry || typeof rawEntry !== 'object') continue;
          const entry = getOrCreateMapEntry(
            slot.byProject,
            k,
            this._maxProjectsPerBucket,
            createEmptySimpleEntry,
          );
          if (!entry) continue;
          addCounters(entry, extractSanitizedCounts(rawEntry));
        }
      }

      if (raw.byProvider && typeof raw.byProvider === 'object' && !Array.isArray(raw.byProvider)) {
        for (const [k, rawEntry] of Object.entries(raw.byProvider)) {
          if (!rawEntry || typeof rawEntry !== 'object') continue;
          const entry = getOrCreateMapEntry(
            slot.byProvider,
            k,
            this._maxProvidersPerBucket,
            createEmptyProviderEntry,
            32,
          );
          if (!entry) continue;
          addCounters(entry, extractSanitizedCounts(rawEntry));
          restoreHistogram(entry.ttftHist, rawEntry.ttftHist);
        }
      }

      if (raw.byModel && typeof raw.byModel === 'object' && !Array.isArray(raw.byModel)) {
        for (const [k, rawEntry] of Object.entries(raw.byModel)) {
          if (!rawEntry || typeof rawEntry !== 'object') continue;
          const entry = getOrCreateMapEntry(
            slot.byModel,
            k,
            this._maxModelsPerBucket,
            createEmptySimpleEntry,
          );
          if (!entry) continue;
          addCounters(entry, extractSanitizedCounts(rawEntry));
        }
      }

      restored += 1;
    }
    return restored;
  }

  restoreState(saved, now = this._now()) {
    if (!saved || typeof saved !== 'object' || saved.version !== 1) {
      return { restored24h: 0, restored7d: 0 };
    }
    const parsedNow = Number(now);
    const currentNow = Number.isFinite(parsedNow) ? parsedNow : this._now();
    const restored24h = this._restoreRing(saved.r24h, this._r24h, BUCKETS_24H, BUCKET_MS_5M, currentNow);
    const restored7d = this._restoreRing(saved.r7d, this._r7d, BUCKETS_7D, BUCKET_MS_1H, currentNow);
    return { restored24h, restored7d };
  }

  export(now) {
    return this.exportState(now);
  }

  restore(saved, now) {
    return this.restoreState(saved, now);
  }

  reset() {
    for (let i = 0; i < BUCKETS_24H; i += 1) {
      resetBucketInPlace(this._r24h[i], -1);
    }
    for (let i = 0; i < BUCKETS_7D; i += 1) {
      resetBucketInPlace(this._r7d[i], -1);
    }
  }
}
