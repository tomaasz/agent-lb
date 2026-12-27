// @ts-check
// Phase 34 (MUSE-34-02): Multi-account Muse registry with encrypted session
// persistence, sticky US VPN region affinity, token-limit tracking, and
// deterministic least-loaded healthy selection.
//
// Security invariants:
// - NEVER returns `sessionBlob`, cookies, localStorage, or passwords in any
//   public view (`listPublic`, `getPublic`, `getReadOnlySummary`).
// - NEVER stores plaintext passwords; `vaultRef` holds read-only 1Password
//   metadata only (`{ provider, vault, itemId }`).
// - NEVER silently moves an individual account across US VPN regions.

import { readMuseStorage, writeMuseStorageAsync } from './muse-storage.js';
import { getMuseResetTime } from './muse-reset-date.js';

const USAGE_CHECK_RESULTS = new Set(['read', 'no_reading', 'login_required', 'vpn_unavailable', 'muse_unavailable']);
const VM_AUTH_EXPIRING_SOON_MS = 6 * 3_600_000;

/**
 * Extract the `hatch_vml` Gateway VM auth cookie expiry from a Playwright `sessionBlob`
 * as an ISO-8601 timestamp (read-only metadata; never exposes cookie values).
 *
 * @param {any} sessionBlob
 * @returns {string | null}
 */
export function extractVmAuthExpiresAt(sessionBlob) {
  const cookies = Array.isArray(sessionBlob?.cookies) ? sessionBlob.cookies : null;
  if (!cookies || cookies.length === 0) return null;
  let bestMs = null;
  for (const c of cookies) {
    if (!c || typeof c !== 'object') continue;
    if (String(c.name || '') !== 'hatch_vml') continue;
    const dom = String(c.domain || '').trim().toLowerCase();
    if (dom !== 'muse.ai' && dom !== '.muse.ai') continue;
    const rawExp = Number(c.expires ?? c.expirationDate);
    if (!Number.isFinite(rawExp) || rawExp <= 0) continue;
    const ms = Math.floor(rawExp) * 1000;
    if (bestMs === null || ms > bestMs) bestMs = ms;
  }
  return bestMs !== null ? new Date(bestMs).toISOString() : null;
}

/**
 * Preserve an unexpired `hatch_vml` cookie from the previous session blob when an
 * automatic probe/send `refreshedSessionBlob` omits it (e.g. transient 503 during check).
 *
 * @param {any} prevBlob
 * @param {any} nextBlob
 * @param {number} nowMs
 * @returns {any}
 */
export function mergeSessionPreservingFreshVmAuth(prevBlob, nextBlob, nowMs = Date.now()) {
  const clonedNext = structuredClone(nextBlob);
  if (!clonedNext || typeof clonedNext !== 'object' || !Array.isArray(clonedNext.cookies)) {
    return clonedNext;
  }
  if (extractVmAuthExpiresAt(clonedNext) !== null) return clonedNext;
  const prevCookies = Array.isArray(prevBlob?.cookies) ? prevBlob.cookies : [];
  const freshPrevVm = prevCookies.filter((c) => {
    if (!c || typeof c !== 'object' || String(c.name || '') !== 'hatch_vml') return false;
    const dom = String(c.domain || '').trim().toLowerCase();
    if (dom !== 'muse.ai' && dom !== '.muse.ai') return false;
    const rawExp = Number(c.expires ?? c.expirationDate);
    return Number.isFinite(rawExp) && (Math.floor(rawExp) * 1000) > nowMs;
  });
  if (freshPrevVm.length === 0) return clonedNext;
  const withoutStaleVm = clonedNext.cookies.filter((c) => {
    if (!c || typeof c !== 'object' || String(c.name || '') !== 'hatch_vml') return true;
    const dom = String(c.domain || '').trim().toLowerCase();
    return dom !== 'muse.ai' && dom !== '.muse.ai';
  });
  clonedNext.cookies = [...withoutStaleVm, ...structuredClone(freshPrevVm)];
  return clonedNext;
}

function normalizeUsageCheck(check) {
  if (!USAGE_CHECK_RESULTS.has(check?.result) || !Number.isFinite(Date.parse(check?.at))) return null;
  return { at: check.at, result: check.result, automatic: check.automatic === true };
}

const REPLY_DRIVE_NAME_RE = /(?:Google\s*Drive|Dysk[a-z\u00C0-\u024F]*\s+Google)/i;
const REPLY_DRIVE_AUTH_ERR_RE = new RegExp(
  [
    'wymagane\\s+(?:ponowne\\s+)?zalogowanie',
    'wymagane\\s+ponowne\\s+po[lł][aą]czenie',
    'wymaga\\s+(?:ponownego\\s+)?(?:zalogowania|po[lł][aą]czenia|autoryzacji)',
    'sign\\s*in\\s+required',
    'log\\s*in\\s+required',
    'login\\s+required',
    'needs\\s+(?:(?:you\\s+)?to\\s+)?(?:log\\s*in|sign\\s*in|re-?connect\\w*|re-?auth\\w*)',
    'reconnect\\s+required',
    're-?auth(?:orize|enticate)?\\s+required',
    '(?:authorization|session|token|connection|access)\\s+expired',
    'wygas[lł][aoy]?\\s+(?:autoryzacj\\w*|sesj\\w*|po[lł][aą]czeni\\w*|token\\w*|dost[eę]p\\w*)',
    '(?:autoryzacj\\w*|sesj\\w*|po[lł][aą]czeni\\w*|token\\w*)\\s+wygas[lł]\\w*',
    'not_connected',
    'not\\s+connected',
    'disconnected',
    'nie\\s*po[lł][aą]czon\\w*',
    'od[lł][aą]czon\\w*',
    'roz[lł][aą]czon\\w*',
    'b[lł][aą]d\\s+uwierzytelni[ae]nia',
    'brak\\s+po[lł][aą]czenia',
  ].join('|'),
  'i',
);

/**
 * Self-contained check (no cross-import into `docker/` so the `agent-lb` Docker image stays standalone)
 * detecting when a live Muse reply reports revoked or disconnected Google Drive authorization.
 *
 * @param {string} replyText
 * @returns {boolean}
 */
function replyIndicatesDriveDisconnected(replyText) {
  const safe = String(replyText || '').replace(/\s+/g, ' ').trim();
  if (!safe) return false;
  if (/\b(?:po[lł][aą]cz\s+dysk\s+ponownie|reconnect\s+google\s+drive)\b/i.test(safe)) {
    return true;
  }
  if (/\bconnector\s+is\s+not\s+connected\b|\breconnect\s+required\b/i.test(safe)) {
    return REPLY_DRIVE_NAME_RE.test(safe) || /\bGD\b/.test(safe);
  }
  const driveRe = /(?:Google\s*Drive|Dysk[a-z\u00C0-\u024F]*\s+Google)/gi;
  let m;
  while ((m = driveRe.exec(safe)) !== null) {
    const windowAfter = safe.slice(m.index + m[0].length, m.index + m[0].length + 90);
    const boundaryIdx = windowAfter.search(
      /\b(?:View|Wyświetl|Manage|Zarządzaj|Connect|Połącz|Disconnect|Odłącz|Gmail|Notion|Slack|Calendar|Kalendarz|Instagram|GitHub|Plaid|Dane\s+finansowe|Arkusze|Sheets|Dropbox|OneDrive|Linear|Jira|Figma|Asana|Outlook|Box)\b/i,
    );
    const bounded = boundaryIdx >= 0 ? windowAfter.slice(0, boundaryIdx) : windowAfter;
    if (REPLY_DRIVE_AUTH_ERR_RE.test(bounded)) {
      return true;
    }
  }
  return false;
}

/**
 * Defensive check on `connectedApps` entries (handles both fresh and older bridge versions
 * that may emit `"Google Drive Needs you to log in"` or `"Dysk Google Wymagane zalogowanie"`).
 *
 * @param {string[]} apps
 * @returns {boolean}
 */
function connectedAppsIndicateDriveRelogin(apps) {
  if (!Array.isArray(apps) || apps.length === 0) return false;
  return apps.some((a) => replyIndicatesDriveDisconnected(String(a || '')));
}

function stripDriveApps(apps) {
  if (!Array.isArray(apps)) return [];
  return apps.filter((a) => !/^(?:Google\s*Drive|Dysk\s*Google)\b/i.test(String(a || '').trim()));
}

export const MUSE_ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9._+-]{0,63}(?:@[a-z0-9][a-z0-9.-]{0,62})?$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const DRIVE_EMAIL_STRICT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DRIVE_EMAIL_EXTRACT_RE = /\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g;

function normalizeDriveEmail(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned.length > 160 || CONTROL_CHAR_RE.test(cleaned) || !DRIVE_EMAIL_STRICT_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Parse a live Muse reply to a read-only Google Drive account probe.
 * Returns `{ connected: true, email }` when a Drive owner email is identified,
 * `{ connected: false, email: null }` when Drive access is revoked/disconnected,
 * or `{ connected: null, email: null }` when the reply is inconclusive.
 *
 * @param {string | null | undefined} replyText
 * @param {{ museEmail?: string | null }} [opts]
 * @returns {{ connected: boolean | null, email: string | null }}
 */
export function parseDriveAccountReply(replyText, { museEmail = null } = {}) {
  const safe = String(replyText || '').replace(/\s+/g, ' ').trim();
  if (!safe) return { connected: null, email: null };

  const museNorm = typeof museEmail === 'string' ? museEmail.trim().toLowerCase() : '';
  const found = [];
  const seen = new Set();
  for (const m of safe.matchAll(DRIVE_EMAIL_EXTRACT_RE)) {
    const candidate = normalizeDriveEmail(m[1]);
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    found.push(candidate);
  }
  const nonService = found.filter((e) => !e.endsWith('.gserviceaccount.com'));
  const nonMuse = museNorm ? nonService.filter((e) => e !== museNorm) : nonService;
  const emailPool = nonMuse.length > 0 ? nonMuse : nonService;
  const gmailFirst = emailPool.find((e) => e.endsWith('@gmail.com') || e.endsWith('@googlemail.com'));
  const detectedEmail = gmailFirst || emailPool[0] || null;

  // Ignore conditional/progress preambles that merely repeat our prompt's fallback token
  // (e.g. "Sprawdzam połączenie z Dyskiem — podam adres e-mail albo BRAK_DOSTEPU.")
  const isProgressPreamble = /^(?:sprawdzam|ju[zż]\s+sprawdzam|chwil[eę]|momencik|checking|let\s+me\s+check|one\s+moment)\b/i.test(safe);
  const hasExplicitSentinel = /^\s*[`*"']?BRAK_DOSTEPU[`*"']?\.?\s*$/i.test(safe)
    || (/\bBRAK_DOSTEPU\b/i.test(safe) && !/\b(?:albo|lub|or|if|je[sś]li|podam|napisz[eę])\s+[`*"']?BRAK_DOSTEPU\b/i.test(safe));
  const indicatesDisconnected = replyIndicatesDriveDisconnected(safe)
    || hasExplicitSentinel
    || /\b(?:brak\s+dost[eę]pu|nie\s+mam\s+(?:teraz\s+)?dost[eę]pu|no\s+access\s+to\s+google\s+drive|cannot\s+access\s+google\s+drive)\b/i.test(safe);

  if (indicatesDisconnected && (!detectedEmail || !isProgressPreamble)) {
    return { connected: false, email: null };
  }
  if (detectedEmail) {
    return {
      connected: true,
      email: detectedEmail,
    };
  }
  return { connected: null, email: null };
}

/**
 * Validate a Muse account name (`muse-1`, `jan.kowalski`, `jan@example.com`, ...).
 *
 * @param {any} raw
 * @returns {string}
 */
export function normalizeMuseAccountName(raw) {
  if (typeof raw !== 'string') throw new Error('Muse account name must be a string');
  const name = raw.trim().toLowerCase();
  if (!name || name.length > 128 || name.includes('..') || !MUSE_ACCOUNT_NAME_RE.test(name)) {
    throw new Error('Muse account name must be a valid identifier or email (e.g. jan@gmail.com or muse-1)');
  }
  return name;
}

/**
 * Validate a possibly URL-encoded single `:name` path segment for `/api/muse/accounts/:name/*`.
 *
 * @param {string} rawSegment
 * @returns {boolean}
 */
export function isValidMuseAccountNameSegment(rawSegment) {
  if (typeof rawSegment !== 'string' || !rawSegment) return false;
  try {
    normalizeMuseAccountName(decodeURIComponent(rawSegment));
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate an optional Muse account password. Requires AES-256-GCM encryption at rest.
 *
 * @param {any} raw
 * @param {boolean} hasEncryptionKey
 * @returns {string | null | undefined}
 */
function normalizeMusePassword(raw, hasEncryptionKey) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new Error('password must be a string');
  if (raw.length > 256 || CONTROL_CHAR_RE.test(raw)) {
    throw new Error('password contains invalid characters or exceeds 256 characters');
  }
  if (!hasEncryptionKey) {
    throw new Error('Muse encryption key is required to store account passwords');
  }
  return raw;
}

/**
 * Normalize optional 1Password read-only vault reference.
 *
 * @param {any} raw
 */
function normalizeVaultRef(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('vaultRef must be an object');
  }
  const itemId = typeof raw.itemId === 'string' && raw.itemId.trim() ? raw.itemId.trim().slice(0, 128) : null;
  if (!itemId || CONTROL_CHAR_RE.test(itemId)) {
    throw new Error('vaultRef.itemId must be a valid non-empty string');
  }
  const vault = typeof raw.vault === 'string' && raw.vault.trim() ? raw.vault.trim().slice(0, 128) : null;
  if (vault && CONTROL_CHAR_RE.test(vault)) {
    throw new Error('vaultRef.vault contains invalid characters');
  }
  return {
    provider: '1password',
    vault,
    itemId,
  };
}

/**
 * Normalize optional Google Drive exchange directory name (`_akta_trans_exchange*`).
 *
 * @param {any} raw
 * @param {string} name
 * @returns {string | null}
 */
function normalizeExchangeDir(raw, name) {
  if (raw === undefined) {
    if (name === 'muse-1') return '_akta_trans_exchange';
    const safeSlug = name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
    return `_akta_trans_exchange_${safeSlug}`;
  }
  if (raw === null || String(raw).trim() === '') return null;
  const s = String(raw).trim();
  if (s.length > 128 || CONTROL_CHAR_RE.test(s) || s.includes('..') || s.includes('/') || s.includes('\\')) {
    throw new Error('exchangeDir must be a single safe folder name');
  }
  return s;
}

/**
 * Normalize optional batch prefix (`batch` / `batch_muse-2`).
 *
 * @param {any} raw
 * @param {string} name
 * @returns {string | null}
 */
function normalizeBatchPrefix(raw, name) {
  if (raw === undefined) {
    if (name === 'muse-1') return 'batch';
    const safeSlug = name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
    return `batch_${safeSlug}`;
  }
  if (raw === null || String(raw).trim() === '') return null;
  const s = String(raw).trim();
  if (s.length > 64 || CONTROL_CHAR_RE.test(s) || /[^a-zA-Z0-9._-]/.test(s)) {
    throw new Error('batchPrefix contains invalid characters');
  }
  return s;
}

/**
 * Sanitize optional Muse Usage/Quota snapshot scraped from Settings -> General -> Usage.
 *
 * @param {any} raw
 */
function normalizeUsageSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clampPct = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(100, Math.round(n)));
  };
  const cleanStr = (v, max) => {
    if (typeof v !== 'string') return null;
    const s = v.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, max);
    return s || null;
  };
  const weeklyUsedPct = clampPct(raw.weeklyUsedPct);
  const additionalUsedPct = clampPct(raw.additionalUsedPct);
  const plan = cleanStr(raw.plan, 48);
  if (weeklyUsedPct === null && additionalUsedPct === null && !plan) return null;
  return {
    plan,
    weeklyUsedPct,
    weeklyResetsText: cleanStr(raw.weeklyResetsText, 40),
    additionalUsedPct,
    additionalRemainingText: cleanStr(raw.additionalRemainingText, 64),
    additionalNeverExpires: Boolean(raw.additionalNeverExpires),
    checkedAt: cleanStr(raw.checkedAt, 40),
  };
}

/**
 * Sanitize optional list of connected app names from Settings -> Connectors -> Connected.
 *
 * @param {any} raw
 * @returns {string[]}
 */
function normalizeConnectedApps(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 48);
    if (!clean) continue;
    const k = clean.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

export class MuseAccountStore {
  /**
   * @param {{
   *   storagePath: string,
   *   encryptionKeyPath: string | null,
   *   regions?: string[],
   *   defaultRegion?: string,
   *   now?: () => number,
   * }} opts
   */
  constructor({ storagePath, encryptionKeyPath, regions = ['us-east'], defaultRegion = 'us-east', now = () => Date.now() }) {
    this._storagePath = storagePath;
    this._encryptionKeyPath = encryptionKeyPath || null;
    this._regions = Array.isArray(regions) && regions.length > 0 ? [...regions] : ['us-east'];
    this._defaultRegion = this._regions.includes(defaultRegion) ? defaultRegion : this._regions[0];
    this._now = now;
    /** @type {Map<string, any>} */
    this._accounts = new Map();
    /** @type {Map<string, number>} */
    this._activeLoads = new Map();
    /** @type {Promise<void>} */
    this._saveQueue = Promise.resolve();
    this._loadSync();
  }

  /**
   * @param {string[]} regions
   * @param {string} [defaultRegion]
   */
  updateRegions(regions, defaultRegion) {
    if (Array.isArray(regions) && regions.length > 0) {
      this._regions = [...regions];
      this._defaultRegion = defaultRegion && this._regions.includes(defaultRegion)
        ? defaultRegion
        : this._regions[0];
    }
  }

  _loadSync() {
    if (!this._storagePath) return;
    const raw = readMuseStorage(this._storagePath, this._encryptionKeyPath);
    if (!raw || !Array.isArray(raw.accounts)) return;
    for (const acc of raw.accounts) {
      if (!acc || typeof acc.name !== 'string') continue;
      try {
        const name = normalizeMuseAccountName(acc.name);
        const rawApps = normalizeConnectedApps(acc.connectedApps);
        const reloginFromApps = connectedAppsIndicateDriveRelogin(rawApps);
        const loadedGdConnected = reloginFromApps
          ? false
          : (typeof acc.googleDriveConnected === 'boolean' ? acc.googleDriveConnected : null);
        this._accounts.set(name, {
          name,
          label: typeof acc.label === 'string' && acc.label.trim() ? acc.label.trim() : name,
          email: typeof acc.email === 'string' && acc.email.trim() ? acc.email.trim() : null,
          vaultRef: acc.vaultRef || null,
          vpnRegion: typeof acc.vpnRegion === 'string' && acc.vpnRegion.trim() ? acc.vpnRegion.trim() : this._defaultRegion,
          exchangeDir: acc.exchangeDir ?? null,
          batchPrefix: acc.batchPrefix ?? null,
          transport: acc.transport === 'http-api' ? 'http-api' : 'browser-bridge',
          defaultThreadId: typeof acc.defaultThreadId === 'string' ? acc.defaultThreadId : null,
          autoApproveDriveTools: Boolean(acc.autoApproveDriveTools),
          enabled: acc.enabled !== false,
          state: typeof acc.state === 'string' ? acc.state : (acc.sessionBlob ? 'healthy' : 'login_required'),
          tokenLimitReportedAt: acc.tokenLimitReportedAt || null,
          tokenLimitResetAt: acc.tokenLimitResetAt || null,
          tokenLimitReason: acc.tokenLimitReason || null,
          awaitingApproval: Boolean(acc.awaitingApproval),
          approvalType: acc.approvalType === 'ui' || acc.approvalType === 'chat_text' ? acc.approvalType : null,
          approvalPrompt: typeof acc.approvalPrompt === 'string' ? acc.approvalPrompt.slice(0, 400) : null,
          approvalDetectedAt: typeof acc.approvalDetectedAt === 'string' ? acc.approvalDetectedAt : null,
          lastReply: typeof acc.lastReply === 'string' ? acc.lastReply.slice(0, 1000) : null,
          lastReplyAt: typeof acc.lastReplyAt === 'string' ? acc.lastReplyAt : null,
          autoApprovalLog: Array.isArray(acc.autoApprovalLog) ? acc.autoApprovalLog.slice(-20) : [],
          lastActivityAt: acc.lastActivityAt || null,
          lastCheckedAt: acc.lastCheckedAt || null,
          lastError: acc.lastError || null,
          consecutiveFailures: Number(acc.consecutiveFailures) || 0,
          sendCount: Number(acc.sendCount) || 0,
          sessionUpdatedAt: acc.sessionUpdatedAt || null,
          usage: normalizeUsageSnapshot(acc.usage),
          lastUsageCheck: normalizeUsageCheck(acc.lastUsageCheck),
          googleDriveConnected: loadedGdConnected,
          googleDriveEmail: loadedGdConnected === false ? null : normalizeDriveEmail(acc.googleDriveEmail),
          connectedApps: reloginFromApps ? stripDriveApps(rawApps) : rawApps,
          connectorsCheckedAt: typeof acc.connectorsCheckedAt === 'string' ? acc.connectorsCheckedAt : null,
          createdAt: acc.createdAt || new Date(this._now()).toISOString(),
          password: typeof acc.password === 'string' && acc.password.length > 0 ? acc.password : null,
          sessionBlob: acc.sessionBlob || null,
          museCodeAuth: acc.museCodeAuth && typeof acc.museCodeAuth === 'object' ? acc.museCodeAuth : null,
        });
      } catch {
        // Ignore corrupted entries while preserving valid accounts
      }
    }
  }

  /** Serialize disk flushes so concurrent session refreshes never clobber each other. */
  async _persist() {
    if (!this._storagePath) return;
    const snapshot = {
      version: 1,
      updatedAt: new Date(this._now()).toISOString(),
      accounts: [...this._accounts.values()].map((a) => structuredClone(a)),
    };
    const next = this._saveQueue.then(() =>
      writeMuseStorageAsync(this._storagePath, snapshot, this._encryptionKeyPath),
    );
    this._saveQueue = next.catch(() => {});
    return next;
  }

  /** Pick the default region (`direct` when default) or balanced VPN region for multi-VPN pools. */
  _pickBalancedRegion() {
    if (this._defaultRegion === 'direct' && this._regions.includes('direct')) {
      return 'direct';
    }
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const r of this._regions) counts.set(r, 0);
    for (const acc of this._accounts.values()) {
      if (counts.has(acc.vpnRegion)) {
        counts.set(acc.vpnRegion, (counts.get(acc.vpnRegion) || 0) + 1);
      }
    }
    let bestRegion = this._defaultRegion;
    let bestCount = Infinity;
    for (const r of this._regions) {
      const c = counts.get(r) || 0;
      if (c < bestCount) {
        bestCount = c;
        bestRegion = r;
      }
    }
    return bestRegion;
  }

  _hasMuseCodeAuth(acc) {
    return Boolean(acc?.museCodeAuth && (acc.museCodeAuth.accessToken || acc.museCodeAuth.apiKey));
  }

  _effectiveState(acc, vpnStatusByRegion = null) {
    if (!acc.enabled) return 'disabled';
    const hasAnyAuth = Boolean(acc.sessionBlob) || this._hasMuseCodeAuth(acc);
    // Web accounts can verify their quota in Muse. API-only accounts still use
    // the provider's retry time because they have no browser usage check.
    const hasBrowserSession = acc.sessionBlob && acc.transport !== 'http-api';
    if (!hasBrowserSession && acc.state === 'token_limited' && acc.tokenLimitResetAt) {
      const resetMs = Date.parse(acc.tokenLimitResetAt);
      if (Number.isFinite(resetMs) && resetMs <= this._now()) {
        acc.state = hasAnyAuth ? 'healthy' : 'login_required';
        acc.tokenLimitReportedAt = null;
        acc.tokenLimitResetAt = null;
        acc.tokenLimitReason = null;
      }
    }
    if (!hasAnyAuth || acc.state === 'login_required') return 'login_required';
    if (acc.state === 'token_limited' || (hasBrowserSession && acc.tokenLimitReportedAt)) return 'token_limited';
    if (
      acc.usage
      && typeof acc.usage.weeklyUsedPct === 'number'
      && acc.usage.weeklyUsedPct >= 100
      && (acc.usage.additionalUsedPct === null || acc.usage.additionalUsedPct >= 100)
    ) {
      return 'token_limited';
    }
    if (acc.state === 'awaiting_approval' || acc.awaitingApproval) return 'awaiting_approval';
    if (vpnStatusByRegion) {
      const reg = vpnStatusByRegion[acc.vpnRegion];
      const isDirect = reg?.mode === 'direct' || acc.vpnRegion === 'direct';
      const expectedCountry = reg?.requiredCountry || 'US';
      if (!isDirect && (!reg || !reg.ok || reg.country !== expectedCountry)) {
        return 'vpn_unavailable';
      }
      if (isDirect && reg && reg.ok === false) {
        return 'vpn_unavailable';
      }
    }
    return 'healthy';
  }

  /**
   * Add a new Muse account (`muse-1..N`). Starts in `'login_required'` until
   * guided human login saves an encrypted `sessionBlob`.
   *
   * @param {{
   *   name: string,
   *   label?: string,
   *   email?: string | null,
   *   vaultRef?: any,
   *   vpnRegion?: string,
   *   exchangeDir?: string | null,
   *   batchPrefix?: string | null,
   *   transport?: string,
   *   defaultThreadId?: string | null,
   *   enabled?: boolean,
   * }} input
   */
  async addAccount(input) {
    const name = normalizeMuseAccountName(input?.name);
    if (this._accounts.has(name)) {
      throw new Error(`Muse account "${name}" already exists`);
    }
    let vpnRegion;
    if (input?.vpnRegion !== undefined && input.vpnRegion !== null && String(input.vpnRegion).trim() !== '') {
      const requested = String(input.vpnRegion).trim().toLowerCase();
      if (!this._regions.includes(requested)) {
        throw new Error(`Unknown vpnRegion "${requested}" (configured: ${this._regions.join(', ')})`);
      }
      vpnRegion = requested;
    } else {
      vpnRegion = this._pickBalancedRegion();
    }

    const email = input?.email !== undefined
      ? (typeof input.email === 'string' && input.email.trim() ? input.email.trim().slice(0, 160) : null)
      : (name.includes('@') ? name : null);
    if (email && CONTROL_CHAR_RE.test(email)) throw new Error('email contains invalid characters');
    const password = normalizeMusePassword(input?.password, Boolean(this._encryptionKeyPath)) ?? null;

    const label = typeof input?.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 64)
      : name;
    if (CONTROL_CHAR_RE.test(label)) throw new Error('label contains invalid characters');

    const transport = input?.transport === 'http-api' ? 'http-api' : 'browser-bridge';
    const defaultThreadId = typeof input?.defaultThreadId === 'string' && input.defaultThreadId.trim()
      ? input.defaultThreadId.trim().slice(0, 128)
      : null;

    const record = {
      name,
      label,
      email,
      vaultRef: normalizeVaultRef(input?.vaultRef),
      vpnRegion,
      exchangeDir: normalizeExchangeDir(input?.exchangeDir, name),
      batchPrefix: normalizeBatchPrefix(input?.batchPrefix, name),
      transport,
      defaultThreadId,
      autoApproveDriveTools: input?.autoApproveDriveTools !== false,
      enabled: input?.enabled !== false,
      state: 'login_required',
      tokenLimitReportedAt: null,
      tokenLimitResetAt: null,
      tokenLimitReason: null,
      awaitingApproval: false,
      approvalType: null,
      approvalPrompt: null,
      approvalDetectedAt: null,
      lastReply: null,
      lastReplyAt: null,
      autoApprovalLog: [],
      lastActivityAt: null,
      lastCheckedAt: null,
      lastError: null,
      consecutiveFailures: 0,
      sendCount: 0,
      sessionUpdatedAt: null,
      usage: null,
      lastUsageCheck: null,
      googleDriveConnected: null,
      googleDriveEmail: null,
      connectedApps: [],
      connectorsCheckedAt: null,
      createdAt: new Date(this._now()).toISOString(),
      password,
      sessionBlob: null,
      museCodeAuth: null,
    };
    this._accounts.set(name, record);
    try {
      await this._persist();
    } catch (err) {
      this._accounts.delete(name);
      throw err;
    }
    return this.toPublicView(record);
  }

  /**
   * Update non-secret account metadata.
   *
   * @param {string} rawName
   * @param {Record<string, any>} patch
   */
  async updateAccount(rawName, patch = {}) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    if (!acc) throw new Error(`Muse account "${name}" not found`);

    let targetName = name;
    if (patch.newName !== undefined) {
      targetName = normalizeMuseAccountName(patch.newName);
      if (targetName !== name) {
        if ((this._activeLoads.get(name) || 0) > 0) {
          const err = new Error(`Muse account "${name}" has active in-flight requests; retry rename after completion`);
          /** @type {any} */ (err).statusCode = 409;
          throw err;
        }
        if (this._accounts.has(targetName)) {
          const err = new Error(`Muse account "${targetName}" already exists`);
          /** @type {any} */ (err).statusCode = 409;
          throw err;
        }
      }
    }

    const backup = structuredClone(acc);
    const candidate = structuredClone(acc);

    if (targetName !== name) {
      candidate.name = targetName;
      if (candidate.label === name) {
        candidate.label = targetName;
      }
      if (targetName.includes('@') && (!candidate.email || candidate.email.toLowerCase() === name)) {
        candidate.email = targetName;
      }
    }

    if (patch.label !== undefined) {
      if (typeof patch.label !== 'string') throw new Error('label must be a string');
      const lbl = patch.label.trim().slice(0, 64);
      if (!lbl || CONTROL_CHAR_RE.test(lbl)) throw new Error('label is invalid');
      candidate.label = lbl;
    }
    if (patch.email !== undefined) {
      if (patch.email === null || patch.email === '') {
        candidate.email = null;
      } else {
        if (typeof patch.email !== 'string') throw new Error('email must be a string');
        const em = patch.email.trim().slice(0, 160);
        if (CONTROL_CHAR_RE.test(em)) throw new Error('email contains invalid characters');
        candidate.email = em || null;
      }
    }
    if (patch.vaultRef !== undefined) {
      candidate.vaultRef = normalizeVaultRef(patch.vaultRef);
    }
    if (patch.vpnRegion !== undefined) {
      const requested = String(patch.vpnRegion).trim().toLowerCase();
      if (!this._regions.includes(requested)) {
        throw new Error(`Unknown vpnRegion "${requested}"`);
      }
      candidate.vpnRegion = requested;
    }
    if (patch.exchangeDir !== undefined) {
      candidate.exchangeDir = normalizeExchangeDir(patch.exchangeDir, targetName);
    }
    if (patch.batchPrefix !== undefined) {
      candidate.batchPrefix = normalizeBatchPrefix(patch.batchPrefix, targetName);
    }
    if (patch.transport !== undefined) {
      if (patch.transport !== 'browser-bridge' && patch.transport !== 'http-api') {
        throw new Error('transport must be "browser-bridge" or "http-api"');
      }
      candidate.transport = patch.transport;
    }
    if (patch.defaultThreadId !== undefined) {
      if (patch.defaultThreadId === null || patch.defaultThreadId === '') {
        candidate.defaultThreadId = null;
      } else {
        if (typeof patch.defaultThreadId !== 'string') throw new Error('defaultThreadId must be a string');
        const tid = patch.defaultThreadId.trim().slice(0, 128);
        if (CONTROL_CHAR_RE.test(tid)) throw new Error('defaultThreadId contains invalid characters');
        candidate.defaultThreadId = tid || null;
      }
    }
    if (patch.enabled !== undefined) {
      candidate.enabled = Boolean(patch.enabled);
    }
    if (patch.autoApproveDriveTools !== undefined) {
      candidate.autoApproveDriveTools = Boolean(patch.autoApproveDriveTools);
    }
    if (patch.password !== undefined) {
      candidate.password = normalizeMusePassword(patch.password, Boolean(this._encryptionKeyPath)) ?? null;
    }

    if (targetName !== name) {
      this._accounts.delete(name);
    }
    this._accounts.set(targetName, candidate);

    try {
      await this._persist();
    } catch (err) {
      if (targetName !== name) {
        this._accounts.delete(targetName);
      }
      this._accounts.set(name, backup);
      throw err;
    }
    return this.toPublicView(candidate);
  }

  /**
   * Rename an existing Muse account preserving its encrypted session, OAuth credentials,
   * password, exchangeDir, batchPrefix, and runtime state. Refuses with 409 if inflight.
   *
   * @param {string} oldRawName
   * @param {string} newRawName
   */
  async renameAccount(oldRawName, newRawName) {
    return this.updateAccount(oldRawName, { newName: newRawName });
  }

  /** @param {string} rawName */
  async deleteAccount(rawName) {
    const name = normalizeMuseAccountName(rawName);
    const existing = this._accounts.get(name);
    if (!existing) return false;
    this._accounts.delete(name);
    try {
      await this._persist();
    } catch (err) {
      this._accounts.set(name, existing);
      throw err;
    }
    this._activeLoads.delete(name);
    return true;
  }

  /**
   * Persist encrypted session blob after guided login or cookie refresh.
   *
   * @param {string} rawName
   * @param {any} sessionBlob
   * @param {{ email?: string | null, threadId?: string | null }} [meta]
   */
  async saveSession(rawName, sessionBlob, meta = {}) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    if (!acc) throw new Error(`Muse account "${name}" not found`);
    if (!sessionBlob || typeof sessionBlob !== 'object') {
      throw new Error('sessionBlob must be a non-empty object');
    }
    const backup = structuredClone(acc);
    const iso = new Date(this._now()).toISOString();
    acc.sessionBlob = structuredClone(sessionBlob);
    acc.sessionUpdatedAt = iso;
    acc.lastCheckedAt = iso;
    acc.lastError = null;
    acc.consecutiveFailures = 0;
    if (acc.state !== 'token_limited') {
      acc.state = 'healthy';
    }
    if (typeof meta.email === 'string' && meta.email.trim()) {
      acc.email = meta.email.trim().slice(0, 160);
    }
    if (typeof meta.threadId === 'string' && meta.threadId.trim()) {
      acc.defaultThreadId = meta.threadId.trim().slice(0, 128);
    }
    try {
      await this._persist();
    } catch (err) {
      this._accounts.set(name, backup);
      throw err;
    }
    return this.toPublicView(acc);
  }

  /**
   * Persist encrypted Muse Code OAuth credentials (`auth.meta.com` token + minted
   * `/muse-code/key` API key) inside the encrypted account store.
   *
   * @param {string} rawName
   * @param {{
   *   accessToken?: string | null,
   *   refreshToken?: string | null,
   *   tokenExpiresAt?: string | null,
   *   apiKey?: string | null,
   *   apiKeyExpiresAt?: string | null,
   *   mintedAt?: string | null,
   *   updatedAt?: string | null,
   *   tier?: string | null,
   * }} authObj
   */
  async saveMuseCodeAuth(rawName, authObj) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    if (!acc) throw new Error(`Muse account "${name}" not found`);
    if (!authObj || typeof authObj !== 'object' || (!authObj.accessToken && !authObj.apiKey)) {
      throw new Error('museCodeAuth must include accessToken or apiKey');
    }
    const backup = structuredClone(acc);
    const iso = new Date(this._now()).toISOString();
    acc.museCodeAuth = {
      accessToken: typeof authObj.accessToken === 'string' && authObj.accessToken.trim() ? authObj.accessToken.trim() : null,
      refreshToken: typeof authObj.refreshToken === 'string' && authObj.refreshToken.trim() ? authObj.refreshToken.trim() : null,
      tokenExpiresAt: typeof authObj.tokenExpiresAt === 'string' ? authObj.tokenExpiresAt : null,
      apiKey: typeof authObj.apiKey === 'string' && authObj.apiKey.trim() ? authObj.apiKey.trim() : null,
      apiKeyExpiresAt: typeof authObj.apiKeyExpiresAt === 'string' ? authObj.apiKeyExpiresAt : null,
      mintedAt: typeof authObj.mintedAt === 'string' ? authObj.mintedAt : null,
      updatedAt: typeof authObj.updatedAt === 'string' ? authObj.updatedAt : iso,
      tier: typeof authObj.tier === 'string' && authObj.tier.trim() ? authObj.tier.trim().slice(0, 48) : null,
    };
    acc.lastCheckedAt = iso;
    acc.lastError = null;
    acc.consecutiveFailures = 0;
    if (acc.state !== 'token_limited') {
      acc.state = 'healthy';
    }
    try {
      await this._persist();
    } catch (err) {
      this._accounts.set(name, backup);
      throw err;
    }
    return this.toPublicView(acc);
  }

  /**
   * Clear Muse Code OAuth credentials without disturbing any saved web `sessionBlob`.
   *
   * @param {string} rawName
   * @param {string | null} [reason]
   */
  async clearMuseCodeAuth(rawName, reason = null) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    if (!acc) throw new Error(`Muse account "${name}" not found`);
    const backup = structuredClone(acc);
    const iso = new Date(this._now()).toISOString();
    acc.museCodeAuth = null;
    acc.lastCheckedAt = iso;
    if (reason) acc.lastError = String(reason).slice(0, 160);
    if (!acc.sessionBlob) {
      acc.state = 'login_required';
    }
    try {
      await this._persist();
    } catch (err) {
      this._accounts.set(name, backup);
      throw err;
    }
    return this.toPublicView(acc);
  }
  /**
   * @param {string} rawName
   * @param {{ resetAt?: string | null, reason?: string | null }} [opts]
   */
  async reportTokenLimit(rawName, opts = {}) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    if (!acc) throw new Error(`Muse account "${name}" not found`);
    const backup = structuredClone(acc);
    const iso = new Date(this._now()).toISOString();
    acc.state = 'token_limited';
    acc.tokenLimitReportedAt = iso;
    acc.tokenLimitResetAt = typeof opts.resetAt === 'string' && Number.isFinite(Date.parse(opts.resetAt))
      ? new Date(Date.parse(opts.resetAt)).toISOString()
      : null;
    acc.tokenLimitReason = typeof opts.reason === 'string' && opts.reason.trim()
      ? opts.reason.trim().slice(0, 160)
      : 'token_limit_reported';
    acc.lastCheckedAt = iso;
    try {
      await this._persist();
    } catch (err) {
      this._accounts.set(name, backup);
      throw err;
    }
    return this.toPublicView(acc);
  }

  /** @param {string} rawName */
  async clearTokenLimit(rawName) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    if (!acc) throw new Error(`Muse account "${name}" not found`);
    const backup = structuredClone(acc);
    acc.tokenLimitReportedAt = null;
    acc.tokenLimitResetAt = null;
    acc.tokenLimitReason = null;
    acc.state = (acc.sessionBlob || this._hasMuseCodeAuth(acc)) ? 'healthy' : 'login_required';
    acc.lastCheckedAt = new Date(this._now()).toISOString();
    try {
      await this._persist();
    } catch (err) {
      this._accounts.set(name, backup);
      throw err;
    }
    return this.toPublicView(acc);
  }

  /**
   * @param {string} rawName
   * @param {string} [reason]
   */
  async markLoginRequired(rawName, reason = 'session_expired') {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    if (!acc) throw new Error(`Muse account "${name}" not found`);
    const backup = structuredClone(acc);
    acc.state = 'login_required';
    acc.lastError = String(reason || 'session_expired').slice(0, 160);
    acc.lastCheckedAt = new Date(this._now()).toISOString();
    try {
      await this._persist();
    } catch (err) {
      this._accounts.set(name, backup);
      throw err;
    }
    return this.toPublicView(acc);
  }

  /**
   * Record send outcome (updates activity timestamp, load counters, optional refreshed session,
   * parsed token-limit metadata, awaiting_approval state, and auto-approval audit log).
   *
   * @param {string} rawName
   * @param {{
   *   ok: boolean,
   *   state?: string | null,
   *   error?: string | null,
   *   reply?: string | null,
   *   threadId?: string | null,
   *   refreshedSessionBlob?: any,
   *   tokenLimited?: boolean,
   *   tokenLimitResetAt?: string | null,
   *   tokenLimitReason?: string | null,
   *   awaitingApproval?: boolean,
   *   approvalType?: string | null,
   *   approvalPrompt?: string | null,
   *   autoApprovedActions?: any[],
   *   loginRequired?: boolean,
   * }} outcome
   */
  async recordSendOutcome(rawName, outcome) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    if (!acc) return null;
    const backup = structuredClone(acc);
    const iso = new Date(this._now()).toISOString();
    acc.lastActivityAt = iso;
    acc.lastCheckedAt = iso;
    if (outcome.refreshedSessionBlob && typeof outcome.refreshedSessionBlob === 'object' && !outcome.loginRequired) {
      acc.sessionBlob = mergeSessionPreservingFreshVmAuth(acc.sessionBlob, outcome.refreshedSessionBlob, this._now());
      acc.sessionUpdatedAt = iso;
    }
    if (typeof outcome.threadId === 'string' && outcome.threadId.trim()) {
      acc.defaultThreadId = outcome.threadId.trim().slice(0, 128);
    }
    if (typeof outcome.reply === 'string' && outcome.reply.trim()) {
      acc.lastReply = outcome.reply.trim().slice(0, 1000);
      acc.lastReplyAt = iso;
      if (replyIndicatesDriveDisconnected(outcome.reply)) {
        acc.googleDriveConnected = false;
        acc.googleDriveEmail = null;
        acc.connectorsCheckedAt = iso;
        if (Array.isArray(acc.connectedApps)) {
          acc.connectedApps = stripDriveApps(acc.connectedApps);
        }
      }
    }
    if (Array.isArray(outcome.autoApprovedActions) && outcome.autoApprovedActions.length > 0) {
      if (!Array.isArray(acc.autoApprovalLog)) acc.autoApprovalLog = [];
      for (const act of outcome.autoApprovedActions) {
        if (!act || typeof act !== 'object') continue;
        acc.autoApprovalLog.push({
          at: typeof act.at === 'string' ? act.at : iso,
          button: typeof act.button === 'string' ? act.button.slice(0, 48) : 'Allow',
          prompt: typeof act.prompt === 'string' ? act.prompt.slice(0, 300) : '',
          exchangeDir: acc.exchangeDir || null,
          outcome: typeof act.outcome === 'string' ? act.outcome.slice(0, 64) : 'approved',
        });
      }
      if (acc.autoApprovalLog.length > 20) {
        acc.autoApprovalLog = acc.autoApprovalLog.slice(-20);
      }
    }

    if (outcome.loginRequired) {
      acc.state = 'login_required';
      acc.awaitingApproval = false;
      acc.approvalType = null;
      acc.approvalPrompt = null;
      acc.approvalDetectedAt = null;
      acc.lastError = outcome.error ? String(outcome.error).slice(0, 160) : 'login_required';
      acc.consecutiveFailures += 1;
    } else if (outcome.tokenLimited) {
      acc.state = 'token_limited';
      acc.tokenLimitReportedAt = iso;
      acc.tokenLimitResetAt = (typeof outcome.tokenLimitResetAt === 'string' && Number.isFinite(Date.parse(outcome.tokenLimitResetAt)))
        ? new Date(Date.parse(outcome.tokenLimitResetAt)).toISOString()
        : acc.tokenLimitResetAt;
      acc.tokenLimitReason = outcome.tokenLimitReason
        ? String(outcome.tokenLimitReason).slice(0, 160)
        : (outcome.error ? String(outcome.error).slice(0, 160) : 'token_limit_detected');
      acc.awaitingApproval = false;
      acc.approvalType = null;
      acc.approvalPrompt = null;
      acc.approvalDetectedAt = null;
    } else if (outcome.awaitingApproval) {
      acc.state = 'awaiting_approval';
      acc.awaitingApproval = true;
      acc.approvalType = outcome.approvalType === 'chat_text' ? 'chat_text' : 'ui';
      acc.approvalPrompt = typeof outcome.approvalPrompt === 'string' ? outcome.approvalPrompt.slice(0, 400) : null;
      acc.approvalDetectedAt = iso;
      acc.lastError = null;
      acc.consecutiveFailures = 0;
      acc.sendCount += 1;
    } else if (outcome.ok) {
      acc.state = 'healthy';
      acc.tokenLimitReportedAt = null;
      acc.tokenLimitResetAt = null;
      acc.tokenLimitReason = null;
      acc.awaitingApproval = false;
      acc.approvalType = null;
      acc.approvalPrompt = null;
      acc.approvalDetectedAt = null;
      acc.lastError = null;
      acc.consecutiveFailures = 0;
      acc.sendCount += 1;
    } else {
      acc.lastError = outcome.error ? String(outcome.error).slice(0, 160) : 'send_failed';
      acc.consecutiveFailures += 1;
    }
    try {
      await this._persist();
    } catch (err) {
      this._accounts.set(name, backup);
      throw err;
    }
    return this.toPublicView(acc);
  }

  /**
   * Persist live passive session probe results (auth state, token-limit banner + resetAt,
   * pending approval prompts, Muse Usage limits, Google Drive connector).
   *
   * @param {string} rawName
   * @param {{
   *   state?: string,
   *   detail?: string | null,
   *   tokenLimited?: boolean,
   *   tokenLimitResetAt?: string | null,
   *   tokenLimitReason?: string | null,
   *   awaitingApproval?: boolean,
   *   approvalType?: string | null,
   *   approvalPrompt?: string | null,
   *   usage?: any,
   *   requiresFreshUsage?: boolean,
   *   usageCheck?: { result: string, automatic: boolean },
   *   connectors?: { googleDriveConnected?: boolean, connectedApps?: string[], checkedAt?: string } | null,
   *   refreshedSessionBlob?: any,
   * }} probe
   */
  async recordProbeResult(rawName, probe) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    if (!acc) return null;
    const backup = structuredClone(acc);
    const iso = new Date(this._now()).toISOString();
    acc.lastCheckedAt = iso;
    if (probe?.usageCheck) {
      acc.lastUsageCheck = normalizeUsageCheck({ ...probe.usageCheck, at: iso });
    }

    if (
      probe?.refreshedSessionBlob
      && typeof probe.refreshedSessionBlob === 'object'
      && probe?.state !== 'error'
      && probe?.state !== 'login_required'
    ) {
      acc.sessionBlob = mergeSessionPreservingFreshVmAuth(acc.sessionBlob, probe.refreshedSessionBlob, this._now());
      acc.sessionUpdatedAt = iso;
    }

    const normUsage = normalizeUsageSnapshot(probe?.usage);
    const missingWeeklyUsage = probe?.requiresFreshUsage && normUsage?.weeklyUsedPct == null;
    if (normUsage && !missingWeeklyUsage) {
      if (!normUsage.checkedAt) normUsage.checkedAt = iso;
      acc.usage = normUsage;
    }

    if (probe?.connectors && typeof probe.connectors === 'object') {
      const normApps = Array.isArray(probe.connectors.connectedApps)
        ? normalizeConnectedApps(probe.connectors.connectedApps)
        : null;
      const driveNeedsRelogin = Boolean(probe.connectors.googleDriveNeedsRelogin)
        || (normApps ? connectedAppsIndicateDriveRelogin(normApps) : false);
      if (driveNeedsRelogin) {
        acc.googleDriveConnected = false;
        acc.googleDriveEmail = null;
      } else if (typeof probe.connectors.googleDriveConnected === 'boolean') {
        acc.googleDriveConnected = probe.connectors.googleDriveConnected;
        if (probe.connectors.googleDriveConnected === false) {
          acc.googleDriveEmail = null;
        }
      }
      if (normApps) {
        acc.connectedApps = driveNeedsRelogin ? stripDriveApps(normApps) : normApps;
      }
      acc.connectorsCheckedAt = typeof probe.connectors.checkedAt === 'string' && probe.connectors.checkedAt
        ? probe.connectors.checkedAt.slice(0, 40)
        : iso;
    }

    if (probe?.state === 'login_required') {
      acc.state = 'login_required';
      acc.awaitingApproval = false;
      acc.approvalType = null;
      acc.approvalPrompt = null;
      acc.approvalDetectedAt = null;
      acc.lastError = probe.detail ? String(probe.detail).slice(0, 160) : 'login_required';
      acc.consecutiveFailures += 1;
    } else if (probe?.state === 'token_limited' || probe?.tokenLimited) {
      acc.state = 'token_limited';
      acc.tokenLimitReportedAt = acc.tokenLimitReportedAt || iso;
      if (typeof probe.tokenLimitResetAt === 'string' && Number.isFinite(Date.parse(probe.tokenLimitResetAt))) {
        acc.tokenLimitResetAt = new Date(Date.parse(probe.tokenLimitResetAt)).toISOString();
      }
      acc.tokenLimitReason = probe.tokenLimitReason
        ? String(probe.tokenLimitReason).slice(0, 160)
        : (probe.detail ? String(probe.detail).slice(0, 160) : 'muse_usage_100pct');
      acc.awaitingApproval = false;
      acc.approvalType = null;
      acc.approvalPrompt = null;
      acc.approvalDetectedAt = null;
    } else if (probe?.state === 'healthy' || probe?.state === 'awaiting_approval' || probe?.awaitingApproval) {
      const awaitingApproval = probe.state === 'awaiting_approval' || Boolean(probe.awaitingApproval);
      // Separate a working session from a confirmed quota reset.
      if (missingWeeklyUsage && (acc.state === 'token_limited' || acc.tokenLimitReportedAt)) {
        acc.state = 'token_limited';
      } else {
        acc.state = awaitingApproval ? 'awaiting_approval' : 'healthy';
        acc.tokenLimitReportedAt = null;
        acc.tokenLimitResetAt = null;
        acc.tokenLimitReason = null;
      }
      acc.awaitingApproval = awaitingApproval;
      acc.approvalType = awaitingApproval ? (probe.approvalType === 'chat_text' ? 'chat_text' : 'ui') : null;
      acc.approvalPrompt = awaitingApproval && typeof probe.approvalPrompt === 'string' ? probe.approvalPrompt.slice(0, 400) : null;
      acc.approvalDetectedAt = awaitingApproval ? (acc.approvalDetectedAt || iso) : null;
      acc.lastError = null;
      acc.consecutiveFailures = 0;
    } else if (probe?.state === 'error') {
      acc.lastError = probe.detail ? String(probe.detail).slice(0, 160) : 'probe_failed';
    }

    try {
      await this._persist();
    } catch (err) {
      this._accounts.set(name, backup);
      throw err;
    }
    return this.toPublicView(acc);
  }

  /**
   * Persist the result of an active Google Drive account-owner check.
   *
   * @param {string} rawName
   * @param {{ connected: boolean, email?: string | null, checkedAt?: string | null }} result
   */
  async recordDriveAccountCheck(rawName, result) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    if (!acc) return null;
    const backup = structuredClone(acc);
    const iso = typeof result?.checkedAt === 'string' && result.checkedAt
      ? result.checkedAt.slice(0, 40)
      : new Date(this._now()).toISOString();

    acc.googleDriveConnected = Boolean(result?.connected);
    acc.googleDriveEmail = acc.googleDriveConnected ? normalizeDriveEmail(result?.email) : null;
    acc.connectorsCheckedAt = iso;
    if (!acc.googleDriveConnected && Array.isArray(acc.connectedApps)) {
      acc.connectedApps = stripDriveApps(acc.connectedApps);
    }
    try {
      await this._persist();
    } catch (err) {
      this._accounts.set(name, backup);
      throw err;
    }
    return this.toPublicView(acc);
  }

  /** @param {string} name */
  beginInflight(name) {
    this._activeLoads.set(name, (this._activeLoads.get(name) || 0) + 1);
  }

  /** @param {string} name */
  endInflight(name) {
    const next = Math.max(0, (this._activeLoads.get(name) || 1) - 1);
    if (next === 0) this._activeLoads.delete(name);
    else this._activeLoads.set(name, next);
  }

  /**
   * Internal-only accessor for encrypted transport calls (NEVER expose in HTTP responses).
   *
   * @param {string} rawName
   */
  getInternalAccount(rawName) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    return acc ? structuredClone(acc) : null;
  }

  /**
   * Deterministically pick the least-loaded, least-recently-used healthy Muse account
   * whose pinned US VPN region is healthy.
   *
   * @param {{ vpnStatusByRegion?: Record<string, any> | null, excludeNames?: string[] }} [opts]
   */
  selectHealthyAccount({ vpnStatusByRegion = null, excludeNames = [] } = {}) {
    const excluded = new Set(excludeNames.map((n) => String(n).trim().toLowerCase()));
    const eligible = [];
    for (const acc of this._accounts.values()) {
      if (excluded.has(acc.name)) continue;
      if (!acc.sessionBlob) continue;
      if (this._effectiveState(acc, vpnStatusByRegion) !== 'healthy') continue;
      eligible.push(acc);
    }
    if (eligible.length === 0) return null;
    eligible.sort((a, b) => {
      const loadDiff = (this._activeLoads.get(a.name) || 0) - (this._activeLoads.get(b.name) || 0);
      if (loadDiff !== 0) return loadDiff;
      const aUsage = typeof a.usage?.weeklyUsedPct === 'number' ? a.usage.weeklyUsedPct : null;
      const bUsage = typeof b.usage?.weeklyUsedPct === 'number' ? b.usage.weeklyUsedPct : null;
      if (aUsage !== null || bUsage !== null) {
        const usageDiff = (aUsage ?? 50) - (bUsage ?? 50);
        if (usageDiff !== 0) return usageDiff;
      }
      const aTime = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0;
      const bTime = b.lastActivityAt ? Date.parse(b.lastActivityAt) : 0;
      if (aTime !== bTime) return aTime - bTime;
      return a.name.localeCompare(b.name);
    });
    return this.toPublicView(eligible[0], vpnStatusByRegion);
  }

  /**
   * Pick the least-loaded healthy Muse account with native Muse Code OAuth credentials
   * for direct `https://api.meta.ai/v1` inference (does not require a web `sessionBlob`).
   *
   * @param {{ excludeNames?: string[] }} [opts]
   */
  selectHealthyMuseCodeAccount({ excludeNames = [] } = {}) {
    const excluded = new Set(excludeNames.map((n) => String(n).trim().toLowerCase()));
    const eligible = [];
    for (const acc of this._accounts.values()) {
      if (excluded.has(acc.name)) continue;
      if (!acc.enabled) continue;
      if (!this._hasMuseCodeAuth(acc)) continue;
      const st = this._effectiveState(acc, null);
      if (st === 'disabled' || st === 'token_limited') continue;
      eligible.push(acc);
    }
    if (eligible.length === 0) return null;
    eligible.sort((a, b) => {
      const loadDiff = (this._activeLoads.get(a.name) || 0) - (this._activeLoads.get(b.name) || 0);
      if (loadDiff !== 0) return loadDiff;
      const aUsage = typeof a.usage?.weeklyUsedPct === 'number' ? a.usage.weeklyUsedPct : null;
      const bUsage = typeof b.usage?.weeklyUsedPct === 'number' ? b.usage.weeklyUsedPct : null;
      if (aUsage !== null || bUsage !== null) {
        const usageDiff = (aUsage ?? 50) - (bUsage ?? 50);
        if (usageDiff !== 0) return usageDiff;
      }
      const aTime = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0;
      const bTime = b.lastActivityAt ? Date.parse(b.lastActivityAt) : 0;
      if (aTime !== bTime) return aTime - bTime;
      return a.name.localeCompare(b.name);
    });
    return this.toPublicView(eligible[0], null);
  }

  /**
   * Plan region-interleaved broadcast order (`us-east` -> `us-central` -> `us-west` -> round 2)
   * so accounts sharing a US IP are maximally spaced apart.
   *
   * @param {{ vpnStatusByRegion?: Record<string, any> | null }} [opts]
   */
  planBroadcastOrder({ vpnStatusByRegion = null } = {}) {
    /** @type {Map<string, any[]>} */
    const buckets = new Map();
    for (const acc of [...this._accounts.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      if (!acc.sessionBlob) continue;
      if (this._effectiveState(acc, vpnStatusByRegion) !== 'healthy') continue;
      if (!buckets.has(acc.vpnRegion)) buckets.set(acc.vpnRegion, []);
      buckets.get(acc.vpnRegion).push(acc);
    }
    const regionOrder = [
      ...this._regions.filter((r) => buckets.has(r)),
      ...[...buckets.keys()].filter((r) => !this._regions.includes(r)),
    ];
    const ordered = [];
    let remaining = true;
    while (remaining) {
      remaining = false;
      for (const r of regionOrder) {
        const list = buckets.get(r);
        if (list && list.length > 0) {
          ordered.push(this.toPublicView(list.shift(), vpnStatusByRegion));
          remaining = true;
        }
      }
    }
    return ordered;
  }

  /**
   * Safe public serialization — strictly omits `sessionBlob`, cookies, and tokens.
   *
   * @param {any} acc
   * @param {Record<string, any> | null} [vpnStatusByRegion]
   */
  toPublicView(acc, vpnStatusByRegion = null) {
    const state = this._effectiveState(acc, vpnStatusByRegion);
    const reg = vpnStatusByRegion ? vpnStatusByRegion[acc.vpnRegion] : null;
    const now = this._now();
    const weeklyResetDay = getMuseResetTime({
      usage: acc.usage,
      lastCheckedAt: acc.lastCheckedAt,
      sessionUpdatedAt: acc.sessionUpdatedAt,
    });
    // The label supplies no timezone. Allow the day to end even at UTC−12.
    const resetDatePassed = weeklyResetDay + 36 * 3_600_000 <= now;
    const limitResetTime = acc.tokenLimitResetAt ? getMuseResetTime(acc) : NaN;
    const limitResetFromUsage = limitResetTime === weeklyResetDay
      && acc.tokenLimitReason?.startsWith('Weekly limit 100% (resets ');
    const hasWebSession = Boolean(acc.sessionBlob && acc.transport !== 'http-api');
    const vmAuthExpiresAt = hasWebSession ? extractVmAuthExpiresAt(acc.sessionBlob) : null;
    const vmAuthExpiryMs = vmAuthExpiresAt ? Date.parse(vmAuthExpiresAt) : NaN;
    const vmAuthExpiringSoon = hasWebSession
      && (!Number.isFinite(vmAuthExpiryMs) || (vmAuthExpiryMs - now) <= VM_AUTH_EXPIRING_SOON_MS);
    return {
      name: acc.name,
      label: acc.label,
      email: acc.email,
      vaultRef: acc.vaultRef ? { ...acc.vaultRef } : null,
      vpnRegion: acc.vpnRegion,
      exchangeDir: acc.exchangeDir,
      batchPrefix: acc.batchPrefix,
      transport: acc.transport,
      defaultThreadId: acc.defaultThreadId,
      autoApproveDriveTools: Boolean(acc.autoApproveDriveTools),
      enabled: acc.enabled,
      state,
      hasSession: Boolean(acc.sessionBlob),
      vmAuthExpiresAt,
      vmAuthExpiringSoon,
      hasPassword: Boolean(acc.password),
      hasMuseCodeAuth: this._hasMuseCodeAuth(acc),
      museCodeConnected: this._hasMuseCodeAuth(acc),
      museCodeUpdatedAt: acc.museCodeAuth?.updatedAt || null,
      museCodeKeyExpiresAt: acc.museCodeAuth?.apiKeyExpiresAt || null,
      museCodeTier: acc.museCodeAuth?.tier || null,
      activeInflight: this._activeLoads.get(acc.name) || 0,
      tokenLimitReportedAt: acc.tokenLimitReportedAt,
      tokenLimitResetAt: acc.tokenLimitResetAt,
      tokenLimitResetDatePassed: limitResetFromUsage ? resetDatePassed : limitResetTime <= now,
      tokenLimitReason: acc.tokenLimitReason,
      awaitingApproval: state === 'awaiting_approval' || Boolean(acc.awaitingApproval),
      approvalType: acc.approvalType || null,
      approvalPrompt: acc.approvalPrompt || null,
      approvalDetectedAt: acc.approvalDetectedAt || null,
      lastReply: acc.lastReply || null,
      lastReplyAt: acc.lastReplyAt || null,
      autoApprovalCount: Array.isArray(acc.autoApprovalLog) ? acc.autoApprovalLog.length : 0,
      lastAutoApprovalAt: Array.isArray(acc.autoApprovalLog) && acc.autoApprovalLog.length > 0
        ? acc.autoApprovalLog[acc.autoApprovalLog.length - 1].at
        : null,
      lastActivityAt: acc.lastActivityAt,
      lastCheckedAt: acc.lastCheckedAt,
      lastError: acc.lastError,
      consecutiveFailures: acc.consecutiveFailures,
      sendCount: acc.sendCount,
      sessionUpdatedAt: acc.sessionUpdatedAt,
      usage: acc.usage ? {
        ...acc.usage,
        resetDatePassed,
      } : null,
      lastUsageCheck: acc.lastUsageCheck ? { ...acc.lastUsageCheck } : null,
      googleDriveConnected: typeof acc.googleDriveConnected === 'boolean' ? acc.googleDriveConnected : null,
      googleDriveEmail: acc.googleDriveEmail || null,
      connectedApps: Array.isArray(acc.connectedApps) ? [...acc.connectedApps] : [],
      connectorsCheckedAt: acc.connectorsCheckedAt || null,
      createdAt: acc.createdAt,
      egress: reg
        ? {
            ok: Boolean(reg.ok),
            mode: reg.mode || (acc.vpnRegion === 'direct' ? 'direct' : 'gluetun'),
            ip: reg.ip || null,
            country: reg.country || null,
            city: reg.city || null,
            stale: Boolean(reg.stale),
            verifiedAt: reg.verifiedAt || null,
          }
        : (acc.vpnRegion === 'direct'
          ? { ok: true, mode: 'direct', ip: null, country: null, city: 'Direct', stale: false, verifiedAt: null }
          : null),
    };
  }

  /**
   * @param {{ vpnStatusByRegion?: Record<string, any> | null }} [opts]
   */
  listPublic({ vpnStatusByRegion = null } = {}) {
    return [...this._accounts.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((acc) => this.toPublicView(acc, vpnStatusByRegion));
  }

  /**
   * @param {string} rawName
   * @param {{ vpnStatusByRegion?: Record<string, any> | null }} [opts]
   */
  getPublic(rawName, { vpnStatusByRegion = null } = {}) {
    const name = normalizeMuseAccountName(rawName);
    const acc = this._accounts.get(name);
    return acc ? this.toPublicView(acc, vpnStatusByRegion) : null;
  }

  /**
   * Strictly sanitized read-only aggregate for AlertEngine, computeFleetCapacity,
   * and read-only MCP `fleet_status` / `account_health` (ZERO PII, ZERO secrets).
   *
   * @param {Record<string, any> | null} [vpnStatusByRegion]
   */
  getReadOnlySummary(vpnStatusByRegion = null) {
    let total = 0;
    let enabled = 0;
    let healthy = 0;
    let tokenLimited = 0;
    let awaitingApproval = 0;
    let loginRequired = 0;
    let vpnUnavailable = 0;
    let googleDriveConnected = 0;
    let museCodeConnected = 0;
    for (const acc of this._accounts.values()) {
      total += 1;
      if (!acc.enabled) continue;
      enabled += 1;
      if (acc.googleDriveConnected === true) googleDriveConnected += 1;
      if (this._hasMuseCodeAuth(acc)) museCodeConnected += 1;
      const st = this._effectiveState(acc, vpnStatusByRegion);
      if (st === 'healthy') healthy += 1;
      else if (st === 'token_limited') tokenLimited += 1;
      else if (st === 'awaiting_approval') awaitingApproval += 1;
      else if (st === 'login_required') loginRequired += 1;
      else if (st === 'vpn_unavailable') vpnUnavailable += 1;
    }
    const vpnRegions = vpnStatusByRegion ? Object.values(vpnStatusByRegion) : [];
    const vpnTotalRegions = vpnRegions.length;
    const vpnHealthyRegions = vpnRegions.filter((r) => r && r.ok && (r.mode === 'direct' || r.country === (r.requiredCountry || 'US'))).length;
    return {
      total,
      enabled,
      healthy,
      tokenLimited,
      awaitingApproval,
      loginRequired,
      vpnUnavailable,
      googleDriveConnected,
      museCodeConnected,
      vpnTotalRegions,
      vpnHealthyRegions,
    };
  }
}
