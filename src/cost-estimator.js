// @ts-check
// Shared model pricing table and USD cost estimator (Phase 25, COST-01).
// Used by src/billing-export.js and src/client-usage.js so billing reports
// and live per-client USD budget enforcement always agree.

export const MODEL_RATE_TABLE = Object.freeze([
  Object.freeze({ match: /opus/i, input: 15.0, output: 75.0, cacheRead: 1.5, cacheCreation: 18.75 }),
  Object.freeze({ match: /sonnet/i, input: 3.0, output: 15.0, cacheRead: 0.3, cacheCreation: 3.75 }),
  Object.freeze({ match: /haiku/i, input: 0.8, output: 4.0, cacheRead: 0.08, cacheCreation: 1.0 }),
  Object.freeze({ match: /gpt-5|gpt-6|codex|o3|o4/i, input: 2.5, output: 10.0, cacheRead: 0.25, cacheCreation: 2.5 }),
  Object.freeze({ match: /gemini/i, input: 1.25, output: 5.0, cacheRead: 0.125, cacheCreation: 1.25 }),
]);

export const DEFAULT_RATE = Object.freeze({
  input: 3.0,
  output: 15.0,
  cacheRead: 0.3,
  cacheCreation: 3.75,
});

/**
 * Resolve per-1M-token USD pricing rates for a model or provider hint.
 *
 * @param {string | null | undefined} hint
 */
export function resolveModelRate(hint) {
  const name = String(hint || '');
  for (const entry of MODEL_RATE_TABLE) {
    if (entry.match.test(name)) return entry;
  }
  return DEFAULT_RATE;
}

/**
 * Estimate list-price equivalent USD cost for token counters, rounded to 6 decimals.
 *
 * @param {string | null | undefined} hint
 * @param {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheCreationTokens?: number }} [counts]
 * @returns {number}
 */
export function estimateTokenCostUsd(hint, counts = {}) {
  const rate = resolveModelRate(hint);
  const input = Math.max(0, Number(counts?.inputTokens) || 0);
  const output = Math.max(0, Number(counts?.outputTokens) || 0);
  const cacheRead = Math.max(0, Number(counts?.cacheReadTokens) || 0);
  const cacheCreation = Math.max(0, Number(counts?.cacheCreationTokens) || 0);

  const usd =
    (input / 1_000_000) * rate.input +
    (output / 1_000_000) * rate.output +
    (cacheRead / 1_000_000) * rate.cacheRead +
    (cacheCreation / 1_000_000) * rate.cacheCreation;

  return Math.round(usd * 1_000_000) / 1_000_000;
}

/**
 * Format a USD amount cleanly (`$0.00` .. `$123.45`).
 *
 * @param {number} value
 * @returns {string}
 */
export function formatUsd(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '$0.00';
  return `$${n.toFixed(2)}`;
}

/**
 * Validate an optional positive USD budget ceiling (e.g. maxDailyUsd / maxMonthlyUsd).
 * Returns `{ ok: true, value: number | null }` or `{ ok: false, error: string }`.
 *
 * @param {unknown} raw
 * @param {string} [fieldName]
 * @returns {{ ok: true, value: number | null } | { ok: false, error: string }}
 */
export function validateUsdBudgetLimit(raw, fieldName = 'budget') {
  if (raw === null || raw === undefined || raw === '') {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return { ok: false, error: `${fieldName} must be a positive number (>= 0.01) up to 1000000 USD` };
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    return { ok: true, value: null };
  }
  const n = typeof raw === 'number' ? raw : Number(raw.trim());
  const rounded = Math.round(n * 100) / 100;
  if (!Number.isFinite(n) || n < 0.01 || rounded < 0.01 || rounded > 1_000_000) {
    return { ok: false, error: `${fieldName} must be a positive number (>= 0.01) up to 1000000 USD` };
  }
  return { ok: true, value: rounded };
}

/**
 * Validate an optional budget warning percentage (`1..100`).
 *
 * @param {unknown} raw
 * @returns {{ ok: true, value: number | null } | { ok: false, error: string }}
 */
export function validateBudgetWarnPercent(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return { ok: false, error: 'budgetWarnPercent must be between 1 and 100' };
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    return { ok: true, value: null };
  }
  const n = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isFinite(n) || n < 1 || n > 100) {
    return { ok: false, error: 'budgetWarnPercent must be between 1 and 100' };
  }
  return { ok: true, value: Math.round(n) };
}
