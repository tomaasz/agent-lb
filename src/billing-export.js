// Admin-only billing & usage allocation CSV/JSON exporter (BILL-01, BILL-02).
//
// Builds deterministic usage and estimated cost-allocation rows across clients,
// accounts, providers, and models from AnalyticsStore 24h/7d rollups, with
// strict CSV formula-injection neutralization and bounded output limits.

import { estimateTokenCostUsd } from './cost-estimator.js';
export { estimateTokenCostUsd } from './cost-estimator.js';

export const MAX_EXPORT_ROWS = 5000;
export const MAX_EXPORT_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap

export const CSV_COLUMNS = Object.freeze([
  'window',
  'from_iso',
  'to_iso',
  'dimension',
  'key',
  'requests',
  'errors',
  'failovers',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'total_tokens',
  'allocation_share_pct',
  'estimated_cost_usd',
  'ttft_p50_ms',
  'ttft_p95_ms',
  'avg_quota_util',
  'max_quota_util',
]);

const FORMULA_PREFIX_CHARS = new Set(['=', '+', '-', '@', '\t', '\r']);
const UNICODE_WS_OR_ZW_RE = /[\s\u200B-\u200D\uFEFF]/;

function startsWithFormulaTrigger(str) {
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (FORMULA_PREFIX_CHARS.has(ch)) return true;
    if (str.charCodeAt(i) <= 0x20 || UNICODE_WS_OR_ZW_RE.test(ch)) continue;
    return false;
  }
  return false;
}

/**
 * Neutralizes spreadsheet formula injection (CSV/Excel/Calc/Sheets).
 * Strips NUL bytes and prefixes any string starting with =, +, -, @, \t, or \r
 * (even after leading spaces/control chars) with a leading single quote.
 */
export function neutralizeCsvFormula(rawValue) {
  if (rawValue == null) return '';
  const str = String(rawValue).split('\0').join('');
  if (!str) return '';
  if (startsWithFormulaTrigger(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Formats a single CSV cell per RFC 4180 with formula neutralization for strings.
 */
export function formatCsvCell(value) {
  if (value == null) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    return String(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  const safe = neutralizeCsvFormula(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function sumTokens(entry) {
  return (
    Math.max(0, Number(entry?.inputTokens) || 0)
    + Math.max(0, Number(entry?.outputTokens) || 0)
    + Math.max(0, Number(entry?.cacheReadTokens) || 0)
    + Math.max(0, Number(entry?.cacheCreationTokens) || 0)
  );
}

function roundPct(value) {
  return Math.round(value * 100) / 100;
}

function buildDimensionRows(mapObj, { dimension, window, fromIso, toIso }) {
  if (!mapObj || typeof mapObj !== 'object') return [];
  const entries = Object.entries(mapObj);
  let dimTotalTokens = 0;
  let dimTotalRequests = 0;
  for (const [, entry] of entries) {
    dimTotalTokens += sumTokens(entry);
    dimTotalRequests += Math.max(0, Number(entry?.requests) || 0);
  }

  const rows = entries.map(([key, entry]) => {
    const requests = Math.max(0, Number(entry?.requests) || 0);
    const errors = Math.max(0, Number(entry?.errors) || 0);
    const failovers = Math.max(0, Number(entry?.failovers) || 0);
    const inputTokens = Math.max(0, Number(entry?.inputTokens) || 0);
    const outputTokens = Math.max(0, Number(entry?.outputTokens) || 0);
    const cacheReadTokens = Math.max(0, Number(entry?.cacheReadTokens) || 0);
    const cacheCreationTokens = Math.max(0, Number(entry?.cacheCreationTokens) || 0);
    const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens;

    const sharePct = dimTotalTokens > 0
      ? roundPct((totalTokens / dimTotalTokens) * 100)
      : (dimTotalRequests > 0 ? roundPct((requests / dimTotalRequests) * 100) : 0);

    return {
      window,
      fromIso,
      toIso,
      dimension,
      key,
      requests,
      errors,
      failovers,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      totalTokens,
      allocationSharePct: sharePct,
      estimatedCostUsd: estimateTokenCostUsd(dimension === 'model' || dimension === 'provider' ? key : '', entry),
      ttftP50Ms: entry?.ttftP50Ms ?? null,
      ttftP95Ms: entry?.ttftP95Ms ?? null,
      avgQuotaUtil: entry?.avgQuotaUtil ?? null,
      maxQuotaUtil: entry?.maxQuotaUtil ?? null,
    };
  });

  rows.sort((a, b) => (b.totalTokens - a.totalTokens) || (b.requests - a.requests) || a.key.localeCompare(b.key));
  return rows;
}

/**
 * Builds the structured billing & usage allocation payload from an AnalyticsStore query snapshot.
 */
export function buildBillingExport({
  analyticsSnapshot,
  filters = {},
  exportedAt = new Date().toISOString(),
  maxRows = MAX_EXPORT_ROWS,
} = {}) {
  const snap = analyticsSnapshot || {};
  const window = snap.window || snap.range || '24h';
  const fromIso = Number.isFinite(snap.fromTs) ? new Date(snap.fromTs).toISOString() : '';
  const toIso = Number.isFinite(snap.toTs) ? new Date(snap.toTs).toISOString() : '';

  const ctx = { window, fromIso, toIso };
  const filterAccount = filters.account ? String(filters.account).trim() : null;
  const filterClient = filters.client ? String(filters.client).trim() : null;
  const filterProvider = filters.provider ? String(filters.provider).trim() : null;

  // Match AnalyticsStore.query() single-filter precedence: account > client > provider
  const activeFilterType = filterAccount
    ? 'account'
    : (filterClient ? 'client' : (filterProvider ? 'provider' : null));

  const clientRows = activeFilterType === null || activeFilterType === 'client'
    ? buildDimensionRows(snap.byClient, { ...ctx, dimension: 'client' })
        .filter((r) => !filterClient || r.key === filterClient)
    : [];
  const accountRows = activeFilterType === null || activeFilterType === 'account'
    ? buildDimensionRows(snap.byAccount, { ...ctx, dimension: 'account' })
        .filter((r) => !filterAccount || r.key === filterAccount)
    : [];
  const providerRows = activeFilterType === null || activeFilterType === 'provider'
    ? buildDimensionRows(snap.byProvider, { ...ctx, dimension: 'provider' })
        .filter((r) => !filterProvider || r.key === filterProvider)
    : [];
  const modelRows = activeFilterType === null
    ? buildDimensionRows(snap.byModel, { ...ctx, dimension: 'model' })
    : [];

  let allRows;
  if (activeFilterType === 'account') {
    allRows = accountRows;
  } else if (activeFilterType === 'client') {
    allRows = clientRows;
  } else if (activeFilterType === 'provider') {
    allRows = providerRows;
  } else {
    allRows = [...clientRows, ...accountRows, ...providerRows, ...modelRows];
  }
  const safeMaxRows = Math.max(1, Math.min(Number(maxRows) || MAX_EXPORT_ROWS, MAX_EXPORT_ROWS));
  const truncated = allRows.length > safeMaxRows;
  const rows = truncated ? allRows.slice(0, safeMaxRows) : allRows;

  const totals = snap.totals || {};
  const totalTokens = sumTokens(totals);
  let estimatedTotalCostUsd;
  if (activeFilterType !== null) {
    estimatedTotalCostUsd = estimateTokenCostUsd(
      activeFilterType === 'provider' ? filterProvider : '',
      totals,
    );
  } else if (modelRows.length > 0) {
    const modeledCost = modelRows.reduce((acc, r) => acc + r.estimatedCostUsd, 0);
    const remCounts = {
      inputTokens: Math.max(0, (Number(totals.inputTokens) || 0) - modelRows.reduce((a, r) => a + r.inputTokens, 0)),
      outputTokens: Math.max(0, (Number(totals.outputTokens) || 0) - modelRows.reduce((a, r) => a + r.outputTokens, 0)),
      cacheReadTokens: Math.max(0, (Number(totals.cacheReadTokens) || 0) - modelRows.reduce((a, r) => a + r.cacheReadTokens, 0)),
      cacheCreationTokens: Math.max(0, (Number(totals.cacheCreationTokens) || 0) - modelRows.reduce((a, r) => a + r.cacheCreationTokens, 0)),
    };
    const unmodeledCost = estimateTokenCostUsd('', remCounts);
    estimatedTotalCostUsd = Math.round((modeledCost + unmodeledCost) * 1_000_000) / 1_000_000;
  } else {
    estimatedTotalCostUsd = estimateTokenCostUsd('', totals);
  }

  return {
    ok: true,
    schemaVersion: 1,
    exportedAt,
    window,
    fromIso,
    toIso,
    costBasis: 'list_price_equivalent_usd',
    filters: {
      account: filters.account || null,
      client: filters.client || null,
      provider: filters.provider || null,
    },
    truncated,
    totalRowCount: allRows.length,
    totals: {
      requests: Math.max(0, Number(totals.requests) || 0),
      errors: Math.max(0, Number(totals.errors) || 0),
      failovers: Math.max(0, Number(totals.failovers) || 0),
      inputTokens: Math.max(0, Number(totals.inputTokens) || 0),
      outputTokens: Math.max(0, Number(totals.outputTokens) || 0),
      cacheReadTokens: Math.max(0, Number(totals.cacheReadTokens) || 0),
      cacheCreationTokens: Math.max(0, Number(totals.cacheCreationTokens) || 0),
      totalTokens,
      estimatedCostUsd: estimatedTotalCostUsd,
      ttftP50Ms: totals.ttftP50Ms ?? null,
      ttftP95Ms: totals.ttftP95Ms ?? null,
      avgQuotaUtil: totals.avgQuotaUtil ?? null,
      maxQuotaUtil: totals.maxQuotaUtil ?? null,
    },
    breakdown: {
      byClient: clientRows,
      byAccount: accountRows,
      byProvider: providerRows,
      byModel: modelRows,
    },
    rows,
  };
}

/**
 * Formats a billing export payload into a formula-safe, byte-bounded CSV string.
 */
export function formatBillingCsv(exportPayload, { maxBytes = MAX_EXPORT_BYTES } = {}) {
  const safeMaxBytes = Math.max(1024, Math.min(Number(maxBytes) || MAX_EXPORT_BYTES, MAX_EXPORT_BYTES));
  const lines = [CSV_COLUMNS.join(',')];
  let byteCount = Buffer.byteLength(`${lines[0]}\r\n`, 'utf8');

  const rows = Array.isArray(exportPayload?.rows) ? exportPayload.rows : [];
  for (const row of rows) {
    const line = [
      formatCsvCell(row.window),
      formatCsvCell(row.fromIso),
      formatCsvCell(row.toIso),
      formatCsvCell(row.dimension),
      formatCsvCell(row.key),
      formatCsvCell(row.requests),
      formatCsvCell(row.errors),
      formatCsvCell(row.failovers),
      formatCsvCell(row.inputTokens),
      formatCsvCell(row.outputTokens),
      formatCsvCell(row.cacheReadTokens),
      formatCsvCell(row.cacheCreationTokens),
      formatCsvCell(row.totalTokens),
      formatCsvCell(row.allocationSharePct),
      formatCsvCell(row.estimatedCostUsd),
      formatCsvCell(row.ttftP50Ms),
      formatCsvCell(row.ttftP95Ms),
      formatCsvCell(row.avgQuotaUtil),
      formatCsvCell(row.maxQuotaUtil),
    ].join(',');
    const nextBytes = Buffer.byteLength(`${line}\r\n`, 'utf8');
    if (byteCount + nextBytes > safeMaxBytes) break;
    lines.push(line);
    byteCount += nextBytes;
  }

  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Formats a billing export payload into a byte-bounded JSON string.
 */
export function formatBillingJson(exportPayload, { maxBytes = MAX_EXPORT_BYTES } = {}) {
  const safeMaxBytes = Math.max(1024, Math.min(Number(maxBytes) || MAX_EXPORT_BYTES, MAX_EXPORT_BYTES));
  const serialized = JSON.stringify(exportPayload, null, 2);
  if (Buffer.byteLength(serialized, 'utf8') > safeMaxBytes) {
    throw new RangeError('billing export exceeds maximum allowed size');
  }
  return serialized;
}
