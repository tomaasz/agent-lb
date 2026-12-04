// @ts-check
// Pure upstream error classification, retry-after computation, and exhaustion
// messaging helpers extracted from src/server.js (Phase 23, MOD-01).

import { providerOf } from './provider.js';

export const OAUTH_ENTITLEMENT_ERROR_CODE = 'oauth_not_allowed_for_organization';

const SOCKET_TRANSIENT = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'AGENTLB_HEADERS_TIMEOUT',
  'AGENTLB_BODY_TIMEOUT',
]);

const HOST_TRANSIENT = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
]);

/**
 * Anthropic can refuse a subscription account with a 400 when the account's
 * identity verification is pending. This is account-scoped, unlike a malformed
 * prompt, so it is safe for the balancer to try another OAuth account.
 *
 * @param {Buffer | string | null | undefined} body
 * @returns {boolean}
 */
export function isOAuthIdentityVerificationRequired(body) {
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '');
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message || parsed?.message || '';
    return /identity verification\s+is\s+required\s+to\s+continue/i.test(
      String(message),
    );
  } catch {
    return /identity verification\s+is\s+required\s+to\s+continue/i.test(text);
  }
}

/**
 * Classify only the structured organization-policy denial observed upstream.
 * Message text and generic permission errors are deliberately not enough.
 *
 * @param {Buffer | string | null | undefined} body
 * @returns {boolean}
 */
export function isOAuthEntitlementDenied(body) {
  try {
    const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '');
    const parsed = JSON.parse(text);
    return parsed?.error?.details?.error_code === OAUTH_ENTITLEMENT_ERROR_CODE;
  } catch {
    return false;
  }
}

/**
 * A Codex 429 that means the account's quota is spent (not a momentary
 * throttle): `usage_limit_reached` in the body, or a window reported at 100%.
 * Returns `{ resetSeconds }` or `null`.
 *
 * @param {Record<string, any> | null | undefined} body
 * @param {Record<string, any>} [headers]
 * @returns {{ resetSeconds: number } | null}
 */
export function codexUsageLimit(body, headers = {}) {
  const err = body?.error;
  /** @param {string} name */
  const pct = (name) => Number(headers[`x-codex-${name}-used-percent`]);
  const spent =
    err?.type === 'usage_limit_reached' ||
    err?.code === 'usage_limit_reached' ||
    pct('primary') >= 100 ||
    pct('secondary') >= 100;
  if (!spent) return null;
  const fromBody = Number(err?.resets_in_seconds);
  const fromHeader = Number(headers['x-codex-primary-reset-after-seconds']);
  const resetSeconds =
    Number.isFinite(fromBody) && fromBody > 0
      ? fromBody
      : Number.isFinite(fromHeader) && fromHeader > 0
        ? fromHeader
        : 3600;
  return { resetSeconds };
}

/**
 * Whether a 429 says the selected model is full rather than this key.
 *
 * @param {Record<string, any> | null | undefined} body
 * @param {Buffer | string | null} [raw]
 * @returns {boolean}
 */
export function isModelCapacityError(body, raw = null) {
  const text = [body?.error?.message, body?.message, raw?.toString?.('utf8')]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return (
    text.includes('selected model is at capacity') ||
    text.includes('model is at capacity')
  );
}

/**
 * Every error code a failure carries: its own, its `cause`'s, and its
 * children's (e.g. AggregateError from happy-eyeballs).
 *
 * @param {any} err
 * @returns {string[]}
 */
export function errorCodes(err) {
  const codes = [err?.code, err?.cause?.code];
  for (const child of err?.errors || []) codes.push(child?.code);
  for (const child of err?.cause?.errors || []) codes.push(child?.code);
  return codes.filter(Boolean);
}

/**
 * Should this upstream failure close the connection for the client to retry,
 * instead of being failed over to the next account?
 *
 * @param {unknown} err
 * @param {{ otherHostAvailable?: boolean }} [options]
 * @returns {boolean}
 */
export function isTransientUpstreamError(
  err,
  { otherHostAvailable = false } = {},
) {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  const codes = errorCodes(err);
  if (codes.some((c) => SOCKET_TRANSIENT.has(c))) return true;
  if (codes.some((c) => HOST_TRANSIENT.has(c))) return !otherHostAvailable;
  if (typeof err.message === 'string' && err.message.includes('fetch failed')) {
    return true;
  }
  return false;
}

/**
 * The message behind the synthetic 429, when no account can serve the request.
 *
 * @param {{ accounts?: any[], _identityVerificationRequired?: (acct: any) => boolean }} accountManager
 * @param {string | null | undefined} model
 * @param {number} retryAfter
 * @param {string | null} [provider]
 * @returns {string}
 */
export function exhaustedMessage(
  accountManager,
  model,
  retryAfter,
  provider = null,
) {
  const allAccounts = accountManager.accounts || [];
  if (allAccounts.length === 0) {
    return 'No accounts configured in AgentLB. Please add an account via the Web Dashboard or CLI.';
  }
  const accounts = provider
    ? allAccounts.filter((a) => providerOf(a) === provider)
    : allAccounts;

  if (accounts.length === 0) {
    return `No ${provider} accounts configured in AgentLB. Please add a ${provider} account via the Web Dashboard or CLI.`;
  }

  const eligible = accounts.filter((a) => !a.disabled);
  const disabled = accounts.length - eligible.length;
  const scope = model ? ` for ${model}` : '';

  if (eligible.length === 0) {
    const plural = disabled === 1 ? 'account is' : 'accounts are';
    return `No account can serve this request${scope}: all ${disabled} ${plural} disabled.`;
  }

  const identityCount = eligible.filter((a) =>
    accountManager._identityVerificationRequired?.(a),
  ).length;
  const pool =
    eligible.length === 1
      ? '1 account is'
      : `all ${eligible.length} accounts are`;
  const quotaWord =
    eligible.length === 1
      ? 'at its quota or rate limit'
      : 'at their quota or rate limit';
  const aside = disabled ? ` (${disabled} more disabled)` : '';
  const idNote =
    identityCount > 0
      ? ` (${identityCount} require${identityCount === 1 ? 's' : ''} identity verification in browser)`
      : '';
  const when =
    retryAfter > 0 ? ` Quota resets in ${retryAfter}s.` : ' Retry shortly.';

  return `No account can serve this request${scope}: ${pool}${aside} ${quotaWord}${idNote}.${when}`;
}

/**
 * Compute soonest retry-after seconds across accounts.
 *
 * @param {Array<{ rateLimitedUntil?: any, entitlementDeniedUntil?: any, identityVerificationUntil?: any, quota?: { resetsAt?: any } }>} accounts
 * @returns {number}
 */
export function computeRetryAfter(accounts) {
  let soonest = Infinity;
  for (const acct of accounts) {
    const resets = [
      acct.rateLimitedUntil,
      acct.entitlementDeniedUntil,
      acct.identityVerificationUntil,
      acct.quota?.resetsAt,
    ].filter(Boolean);
    for (const reset of resets) {
      const ms = new Date(reset).getTime() - Date.now();
      if (ms < soonest) soonest = ms;
    }
  }
  return soonest === Infinity ? 60 : Math.max(1, Math.ceil(soonest / 1000));
}

/**
 * Send a structured permission/quota policy denial JSON response.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {{ status?: number, retryAfter?: number | string, error: string }} policy
 */
export function denyClientPolicy(res, policy) {
  res.writeHead(policy.status || 403, {
    'Content-Type': 'application/json',
    ...(policy.retryAfter ? { 'Retry-After': String(policy.retryAfter) } : {}),
  });
  res.end(
    JSON.stringify({
      error: { type: 'permission_error', message: policy.error },
    }),
  );
}
