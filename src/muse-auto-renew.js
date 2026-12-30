// @ts-check
// Server-side Muse automatic renewal target selection and retry cooldown policy.
// Operates completely independently of user desktop browsers via `muse-browser-bridge`.

const TMAIL_AUTO_OTP_DOMAINS = new Set(['wapium.com', 'tmailgo.com', 'tmail.pk']);
const TUAN89_AUTO_OTP_DOMAINS = new Set(['tuan89.site', 'shoptoolgiare.com']);

export const DEFAULT_MUSE_RENEW_LEAD_MS = 6 * 3_600_000; // 6 hours before 48h `hatch_vml` expiry
export const MUSE_COOKIELESS_VM_TTL_MS = 48 * 3_600_000; // 48 hours for cookieless `/api/hatch/token 200` sessions
export const MUSE_RENEW_RETRY_COOLDOWN_MS = 30 * 60_000; // 30 minutes after transient failure
export const MUSE_RENEW_HUMAN_GATE_COOLDOWN_MS = 6 * 3_600_000; // 6 hours after human gate / bad mailbox auth

const LONG_COOLDOWN_ERRORS = new Set([
  'human_gate',
  'challenge_or_checkpoint',
  'tmail_auth_failed',
  'tmail_human_gate',
  'muse_geo_restricted',
  'otp_mailbox_unavailable',
]);

/**
 * Resolve supported server-side OTP mailbox provider for an account email.
 *
 * @param {string | null | undefined} email
 * @returns {'tmail' | 'tuan89' | null}
 */
export function resolveMuseAutoOtpProvider(email) {
  if (typeof email !== 'string') return null;
  const clean = email.trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  if (at <= 0 || at === clean.length - 1) return null;
  const domain = clean.slice(at + 1);
  if (TUAN89_AUTO_OTP_DOMAINS.has(domain)) return 'tuan89';
  if (TMAIL_AUTO_OTP_DOMAINS.has(domain)) return 'tmail';
  return null;
}

/**
 * Determine whether a public Muse account record is eligible for server-side OTP renewal.
 *
 * @param {any} acc
 * @returns {boolean}
 */
export function isMuseAccountAutoRenewable(acc) {
  if (!acc || !acc.name || acc.enabled === false) return false;
  if (acc.transport === 'http-api') return false;
  if (acc.state === 'vpn_unavailable' || (acc.egress && acc.egress.ok === false)) return false;
  const provider = resolveMuseAutoOtpProvider(acc.email);
  if (!provider) return false;
  if (provider === 'tmail' && !acc.hasPassword) return false;
  return true;
}

/**
 * Determine whether a public Muse account currently needs session / `hatch_vml` VM token renewal.
 *
 * @param {any} acc
 * @param {{ nowMs?: number, leadMs?: number }} [opts]
 * @returns {boolean}
 */
export function doesMuseAccountNeedRenewal(acc, { nowMs = Date.now(), leadMs = DEFAULT_MUSE_RENEW_LEAD_MS } = {}) {
  if (!isMuseAccountAutoRenewable(acc)) return false;
  if (acc.state === 'login_required' || !acc.hasSession) {
    return true;
  }
  const vmMs = acc.vmAuthExpiresAt ? Date.parse(acc.vmAuthExpiresAt) : NaN;
  if (Number.isFinite(vmMs)) {
    return (vmMs - nowMs) <= leadMs;
  }
  // Meta's newer `/api/hatch/token` rollout returns 200 OK without always setting a `hatch_vml`
  // cookie, and subsequent successful `/send` calls bump `sessionUpdatedAt` alongside
  // `lastReplyAt` / `lastActivityAt` without updating `connectorsCheckedAt`. Take the latest
  // live VM execution proof (`connectorsCheckedAt`, `lastUsageCheck`, or healthy `lastReplyAt`/`lastActivityAt`).
  const candidateIsos = [
    acc.connectorsCheckedAt,
    (acc.lastUsageCheck?.result === 'read' || acc.lastUsageCheck?.result === 'no_reading')
      ? acc.lastUsageCheck.at
      : null,
    !acc.lastError ? acc.lastReplyAt : null,
    (!acc.lastError && (acc.state === 'healthy' || acc.state === 'awaiting_approval'))
      ? acc.lastActivityAt
      : null,
  ];
  let verifiedMs = NaN;
  for (const iso of candidateIsos) {
    if (!iso) continue;
    const t = Date.parse(iso);
    if (Number.isFinite(t) && (!Number.isFinite(verifiedMs) || t > verifiedMs)) {
      verifiedMs = t;
    }
  }
  const sessionMs = acc.sessionUpdatedAt ? Date.parse(acc.sessionUpdatedAt) : 0;
  if (
    Number.isFinite(verifiedMs)
    && (!Number.isFinite(sessionMs) || verifiedMs >= sessionMs - 5_000)
    && (nowMs - verifiedMs) < Math.max(leadMs, MUSE_COOKIELESS_VM_TTL_MS - leadMs)
  ) {
    return false;
  }
  return true;
}

/**
 * Compute retry cooldown duration for a failed auto-renewal attempt so background sweeps
 * never spam Meta or mailbox endpoints.
 *
 * @param {string | null | undefined} errorCode
 * @returns {number}
 */
export function getMuseRenewCooldownMs(errorCode) {
  const code = String(errorCode || '').trim().toLowerCase();
  if (LONG_COOLDOWN_ERRORS.has(code) || code.startsWith('human_gate')) {
    return MUSE_RENEW_HUMAN_GATE_COOLDOWN_MS;
  }
  return MUSE_RENEW_RETRY_COOLDOWN_MS;
}

/**
 * Select ordered Muse accounts due for automatic or manual batch renewal.
 * Prioritizes `login_required` / missing-session accounts before expiring-soon VM tokens.
 *
 * @param {any[]} accounts
 * @param {{
 *   nowMs?: number,
 *   leadMs?: number,
 *   cooldownUntilByAccount?: Map<string, number> | null,
 *   ignoreCooldown?: boolean,
 * }} [opts]
 * @returns {any[]}
 */
export function selectMuseAutoRenewTargets(accounts, {
  nowMs = Date.now(),
  leadMs = DEFAULT_MUSE_RENEW_LEAD_MS,
  cooldownUntilByAccount = null,
  ignoreCooldown = false,
} = {}) {
  if (!Array.isArray(accounts)) return [];
  const out = [];
  for (const acc of accounts) {
    if (!doesMuseAccountNeedRenewal(acc, { nowMs, leadMs })) continue;
    if (Number(acc.activeInflight) > 0) continue;
    if (!ignoreCooldown && cooldownUntilByAccount) {
      const untilMs = cooldownUntilByAccount.get(acc.name) || 0;
      if (untilMs > nowMs) continue;
    }
    out.push(acc);
  }
  out.sort((a, b) => {
    const aUrgent = (a.state === 'login_required' || !a.hasSession) ? 0 : 1;
    const bUrgent = (b.state === 'login_required' || !b.hasSession) ? 0 : 1;
    if (aUrgent !== bUrgent) return aUrgent - bUrgent;
    return String(a.name).localeCompare(String(b.name), undefined, { numeric: true, sensitivity: 'base' });
  });
  return out;
}
