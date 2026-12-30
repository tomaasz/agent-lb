// @ts-check
// Phase 34 (MUSE-34-04): Authorized REST API handler for `/api/muse/*`.
//
// Security invariants:
// - Two-tier authorization:
//   * Agent/client keys (with `allowedProviders` including `'muse'` or unrestricted) + admin + operator:
//     GET /api/muse/accounts, POST /api/muse/accounts/:name/send, POST /api/muse/send,
//     POST /api/muse/broadcast, POST /api/muse/accounts/:name/token-limit.
//   * Admin & operator ONLY (explicitly 403 for station/client keys and viewers):
//     POST /api/muse/accounts/:name/login-session (+ /complete, /cancel).
//   * Admin ONLY:
//     POST /api/muse/accounts, PATCH /api/muse/accounts/:name, DELETE /api/muse/accounts/:name.
//   * Viewer ONLY:
//     GET /api/muse/accounts (sanitized via `sanitizeMuseForViewer`, zero PII/emails/vaultRefs).
// - Per-account RPM limiting (`SlidingWindowRpmLimiter`) + max prompt bytes cap (default 64 KiB).
// - Fail-closed US VPN check (`503 muse_us_vpn_unavailable`) on every send/broadcast/login-session.

import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readControlBody } from './control-body.js';
import { SlidingWindowRpmLimiter } from './routing-policy.js';
import { MuseUsVpnUnavailableError, MUSE_US_VPN_ERROR_CODE } from './muse-vpn-guard.js';
import {
  normalizeMuseAccountName,
  isValidMuseAccountNameSegment,
  parseDriveAccountReply,
  extractVmAuthExpiresAt,
} from './muse-accounts.js';
import {
  DEFAULT_MUSE_RENEW_LEAD_MS,
  resolveMuseAutoOtpProvider,
  selectMuseAutoRenewTargets,
  getMuseRenewCooldownMs,
} from './muse-auto-renew.js';
import { getMuseResetTime } from './muse-reset-date.js';
import { sanitizeMuseForViewer } from './viewer-sanitizer.js';
import { syncTokenLimitToAkta } from './muse-akta-sync.js';
import { normalizeImportedMuseSession } from './muse-session-import.js';
import { loadMuseExtensionBundle, buildMuseExtensionZip } from './muse-extension-bundle.js';
import {
  startMuseCodeDeviceFlow,
  pollMuseCodeDeviceToken,
  mintMuseCodeApiKey,
  fetchMuseCodeModels,
  normalizeMuseCodeAuthImport,
  resolveMuseCodeApiKey,
} from './muse-code-oauth.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * @param {any} value
 * @param {number} [depth]
 * @returns {boolean}
 */
function hasForbiddenKeys(value, depth = 0) {
  if (!value || typeof value !== 'object') return false;
  if (depth > 8) return true; // fail-closed on overly nested payloads
  if (Array.isArray(value)) return value.some((v) => hasForbiddenKeys(v, depth + 1));
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys(value[key], depth + 1)) return true;
  }
  return false;
}

/**
 * @param {any} res
 * @param {number} status
 * @param {any} payload
 * @param {Record<string, string>} [extraHeaders]
 */
function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

/**
 * Check whether a client-key entry is permitted to access provider `muse`.
 *
 * @param {any} entry
 * @returns {boolean}
 */
export function isClientKeyAllowedForMuse(entry) {
  if (!entry) return true;
  if (!Array.isArray(entry.allowedProviders) || entry.allowedProviders.length === 0) return true;
  return entry.allowedProviders.includes('muse');
}

/**
 * Whether a `/api/muse/*` path is allowed for a station/client key with `muse` access.
 *
 * @param {string} method
 * @param {string} normApiPath
 * @returns {boolean}
 */
export function isMuseAgentAllowedPath(method, normApiPath) {
  if (method === 'GET' && normApiPath === '/api/muse/accounts') return true;
  if (method === 'POST' && (normApiPath === '/api/muse/send' || normApiPath === '/api/muse/broadcast')) return true;
  if (method === 'POST') {
    const m = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/(?:send|check|token-limit)$/);
    if (m && isValidMuseAccountNameSegment(m[1])) return true;
  }
  return false;
}

/**
 * @param {any} req
 * @param {number} maxBytes
 */
async function parseJsonObject(req, maxBytes) {
  const raw = await readControlBody(req, maxBytes);
  const parsed = JSON.parse(raw || '{}');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('invalid request body');
    err.statusCode = 400;
    throw err;
  }
  if (hasForbiddenKeys(parsed)) {
    const err = new Error('forbidden object key');
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

/**
 * Create a stateful `/api/muse/*` handler bound to the running server's Muse subsystem.
 *
 * @param {{
 *   getMuseConfig: () => any,
 *   getMuseStore: () => any,
 *   getMuseVpnGuard: () => any,
 *   getMuseTransport: () => any,
 *   sleep?: (ms: number) => Promise<void>,
 *   syncToAkta?: typeof syncTokenLimitToAkta,
 *   onAudit?: (entry: { account: string, action: string, button?: string | null, prompt?: string | null, exchangeDir?: string | null, outcome?: string | null, at?: string }) => void,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 * }} deps
 */
export function createMuseControlHandler({
  getMuseConfig,
  getMuseStore,
  getMuseVpnGuard,
  getMuseTransport,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  syncToAkta = syncTokenLimitToAkta,
  onAudit = null,
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  const rpmLimiter = new SlidingWindowRpmLimiter({ windowMs: 60_000, maxKeys: 256, now });
  /** @type {Map<string, { accountName: string, expiresAtMs: number }>} */
  const loginSessions = new Map();
  /** @type {Map<string, { accountName: string, deviceCode: string, userCode: string, verificationUri: string, verificationUriComplete: string, intervalSec: number, expiresAtMs: number }>} */
  const oauthFlows = new Map();
  /** Track active async control operations (probe, login-session start, oauth start) per account to prevent rename races. @type {Map<string, number>} */
  const pendingAccountOps = new Map();
  /** Single-slot bridge guard for interactive/periodic Muse check & check-drive ops to avoid 120s Chromium queue pile-ups. @type {{ token: symbol, op: string, account: string | null, source: 'manual' | 'client-key' | 'periodic', startedAt: number } | null} */
  let activeBridgeOp = null;
  /** At most one manual dashboard op waiting to take priority right after an automated client-key/periodic probe finishes. @type {{ op: string, account: string | null, wake: () => void } | null} */
  let manualPriorityWaiter = null;
  const MANUAL_PRIORITY_WAIT_MS = 90_000;

  /**
   * @param {string} op
   * @param {string | null} [account]
   * @param {'manual' | 'client-key' | 'periodic'} [source]
   * @returns {symbol | null}
   */
  function acquireBridgeOp(op, account = null, source = 'manual') {
    if (activeBridgeOp) return null;
    if (source !== 'manual' && manualPriorityWaiter) return null;
    const token = Symbol(op);
    activeBridgeOp = { token, op, account, source, startedAt: now() };
    return token;
  }

  /** @param {symbol | null} token */
  function releaseBridgeOp(token) {
    if (token && activeBridgeOp && activeBridgeOp.token === token) {
      activeBridgeOp = null;
      if (manualPriorityWaiter) {
        const w = manualPriorityWaiter;
        w.wake();
      }
    }
  }

  /**
   * Acquire the single bridge slot for a manual admin/operator click.
   * - Fails fast (null -> 409) if another manual op is already running or queued.
   * - If only an automated `client-key` (`akta-trans`) or `periodic` probe is currently running,
   *   reserves next priority (causing subsequent automated probes to yield 409) and waits for the
   *   single active automated probe to finish.
   *
   * @param {string} op
   * @param {string | null} [account]
   * @param {import('node:http').ServerResponse | null} [res]
   * @returns {Promise<symbol | null>}
   */
  async function acquireManualBridgeOp(op, account = null, res = null) {
    if (manualPriorityWaiter) return null;
    if (!activeBridgeOp) return acquireBridgeOp(op, account, 'manual');
    if (activeBridgeOp.source === 'manual') return null;

    return new Promise((resolve) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let timer = null;

      const onResClose = () => {
        if (!res || !res.writableEnded) finish(null);
      };

      /** @param {symbol | null} token */
      const finish = (token) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (res && typeof res.off === 'function') {
          res.off('close', onResClose);
        }
        if (manualPriorityWaiter && manualPriorityWaiter.wake === wake) {
          manualPriorityWaiter = null;
        }
        resolve(token);
      };

      const wake = () => {
        if (settled) return;
        if (!activeBridgeOp) {
          const tok = Symbol(op);
          activeBridgeOp = { token: tok, op, account, source: 'manual', startedAt: now() };
          finish(tok);
        }
      };

      manualPriorityWaiter = { op, account, wake };
      timer = setTimeout(() => finish(null), MANUAL_PRIORITY_WAIT_MS);
      timer.unref?.();
      if (res && typeof res.on === 'function') {
        res.on('close', onResClose);
      }
    });
  }

  function buildBridgeBusyBody() {
    return {
      ok: false,
      error: 'muse_bridge_busy',
      busyOp: activeBridgeOp?.op || manualPriorityWaiter?.op || null,
      busyAccount: activeBridgeOp?.account || manualPriorityWaiter?.account || null,
      busySource: manualPriorityWaiter ? 'manual' : (activeBridgeOp?.source || null),
    };
  }

  function beginPendingOp(accountName) {
    pendingAccountOps.set(accountName, (pendingAccountOps.get(accountName) || 0) + 1);
  }

  function endPendingOp(accountName) {
    const next = Math.max(0, (pendingAccountOps.get(accountName) || 1) - 1);
    if (next === 0) pendingAccountOps.delete(accountName);
    else pendingAccountOps.set(accountName, next);
  }

  function pruneExpiredLoginSessions() {
    const ts = now();
    for (const [sid, meta] of loginSessions) {
      if (meta.expiresAtMs <= ts) loginSessions.delete(sid);
    }
    for (const [fid, flow] of oauthFlows) {
      if (flow.expiresAtMs <= ts) oauthFlows.delete(fid);
    }
  }

  /**
   * Parse optional positive bounded timeoutMs (`1000..600000`).
   * @param {any} raw
   */
  function parseOptionalTimeoutMs(raw) {
    if (raw === undefined || raw === null) return undefined;
    if (!Number.isInteger(raw) || raw < 1000 || raw > 600_000) {
      const err = new Error('timeoutMs must be an integer between 1000 and 600000');
      err.statusCode = 400;
      throw err;
    }
    return raw;
  }

  /**
   * Parse optional positive bounded replyWaitMs (`2000..30000`).
   * @param {any} raw
   */
  function parseOptionalReplyWaitMs(raw) {
    if (raw === undefined || raw === null) return undefined;
    if (!Number.isInteger(raw) || raw < 2000 || raw > 30_000) {
      const err = new Error('replyWaitMs must be an integer between 2000 and 30000');
      err.statusCode = 400;
      throw err;
    }
    return raw;
  }

  /**
   * Execute a single send against a named Muse account with fail-closed US VPN check,
   * RPM check, UI state/reply/approval/limit extraction, encrypted session refresh, and akta-trans sync.
   *
   * @param {string} accountName
   * @param {{ prompt: string, threadId?: string | null, newThread?: boolean, timeoutMs?: number, replyWaitMs?: number, inflightReserved?: boolean }} opts
   */
  async function executeSend(accountName, { prompt, threadId = null, newThread = false, timeoutMs = undefined, replyWaitMs = undefined, inflightReserved = false }) {
    const cfg = getMuseConfig();
    const store = getMuseStore();
    const vpnGuard = getMuseVpnGuard();
    const transport = getMuseTransport();
    const releaseIfReserved = () => {
      if (inflightReserved) {
        inflightReserved = false;
        store.endInflight(accountName);
      }
    };

    const internal = store.getInternalAccount(accountName);
    if (!internal) {
      releaseIfReserved();
      return { status: 404, body: { ok: false, error: `Muse account "${accountName}" not found` } };
    }
    if (!internal.enabled) {
      releaseIfReserved();
      return { status: 409, body: { ok: false, error: 'muse_account_disabled', account: accountName } };
    }
    if (!internal.sessionBlob || internal.state === 'login_required') {
      releaseIfReserved();
      return { status: 409, body: { ok: false, error: 'muse_login_required', account: accountName } };
    }

    // Hard fail-closed US VPN check BEFORE burning RPM budget
    try {
      await vpnGuard.assertUsEgress(internal.vpnRegion);
    } catch (err) {
      releaseIfReserved();
      if (err instanceof MuseUsVpnUnavailableError) {
        return {
          status: 503,
          body: {
            ok: false,
            error: MUSE_US_VPN_ERROR_CODE,
            region: err.regionId || internal.vpnRegion,
            reason: err.reason,
          },
        };
      }
      throw err;
    }

    const rpmLimit = Number(cfg?.rateLimitPerAccountRpm) || 6;
    const rpm = rpmLimiter.checkAndRecord(`muse:${accountName}`, rpmLimit);
    if (!rpm.allowed) {
      releaseIfReserved();
      return {
        status: 429,
        headers: { 'Retry-After': String(rpm.retryAfterSec) },
        body: {
          ok: false,
          error: 'muse_rate_limited',
          account: accountName,
          retryAfterSec: rpm.retryAfterSec,
        },
      };
    }

    const wasTokenLimited = internal.state === 'token_limited';
    if (!inflightReserved) {
      store.beginInflight(accountName);
      inflightReserved = true;
    }
    try {
      const result = await transport.sendMessage({
        account: internal,
        sessionBlob: internal.sessionBlob,
        prompt,
        threadId,
        newThread: Boolean(newThread),
        timeoutMs,
        replyWaitMs,
      });

      const outcomeForStore = newThread ? { ...result, threadId: null } : result;
      const updatedPublic = await store.recordSendOutcome(accountName, outcomeForStore);

      if (Array.isArray(result.autoApprovedActions)) {
        for (const act of result.autoApprovedActions) {
          const entry = {
            account: accountName,
            action: 'muse.auto_approve_drive_tool',
            button: act?.button || null,
            prompt: act?.prompt || null,
            exchangeDir: internal.exchangeDir || null,
            outcome: act?.outcome || 'approved',
            at: act?.at || new Date(now()).toISOString(),
          };
          console.info('[AgentLB Muse Audit]', JSON.stringify(entry));
          try { onAudit?.(entry); } catch { /* non-fatal */ }
        }
      }

      if (result.tokenLimited) {
        syncToAkta({
          aktaSyncConfig: cfg?.aktaSync,
          workerName: accountName,
          action: 'report',
          source: 'agent-lb',
        }).catch(() => {});
      } else if (wasTokenLimited && result.ok && updatedPublic?.state === 'healthy') {
        syncToAkta({
          aktaSyncConfig: cfg?.aktaSync,
          workerName: accountName,
          action: 'clear',
          source: 'agent-lb',
        }).catch(() => {});
      }

      const reply = typeof result.reply === 'string'
        ? result.reply
        : (typeof result.replyText === 'string' && result.replyText !== 'dispatched' ? result.replyText : null);
      const awaitingApproval = Boolean(result.awaitingApproval || updatedPublic?.state === 'awaiting_approval');
      const tokenLimited = Boolean(result.tokenLimited || updatedPublic?.state === 'token_limited');
      const resolvedState = updatedPublic?.state || result.state || (result.ok ? 'healthy' : 'error');

      if (!result.ok) {
        const status = result.loginRequired ? 409 : (result.tokenLimited ? 429 : (result.status || 502));
        return {
          status,
          body: {
            ok: false,
            error: result.loginRequired
              ? 'muse_login_required'
              : (result.tokenLimited ? 'muse_token_limited' : (result.error || 'muse_send_failed')),
            account: accountName,
            state: resolvedState,
            reply,
            replyText: result.replyText || reply || null,
            tokenLimited,
            tokenLimitResetAt: updatedPublic?.tokenLimitResetAt || result.tokenLimitResetAt || null,
            tokenLimitReason: updatedPublic?.tokenLimitReason || result.tokenLimitReason || null,
            awaitingApproval,
            approvalType: updatedPublic?.approvalType || result.approvalType || null,
            approvalPrompt: updatedPublic?.approvalPrompt || result.approvalPrompt || null,
            autoApprovedActions: Array.isArray(result.autoApprovedActions) ? result.autoApprovedActions : [],
            egressIp: result.egressIp || null,
            egressCountry: result.egressCountry || null,
            latencyMs: result.latencyMs || 0,
          },
        };
      }

      return {
        status: 200,
        body: {
          ok: true,
          account: accountName,
          vpnRegion: internal.vpnRegion,
          exchangeDir: internal.exchangeDir,
          threadId: result.threadId || internal.defaultThreadId || null,
          state: resolvedState,
          reply,
          replyText: result.replyText || reply || 'dispatched',
          tokenLimited: false,
          tokenLimitResetAt: null,
          tokenLimitReason: null,
          awaitingApproval,
          approvalType: awaitingApproval ? (updatedPublic?.approvalType || result.approvalType || 'ui') : null,
          approvalPrompt: awaitingApproval ? (updatedPublic?.approvalPrompt || result.approvalPrompt || null) : null,
          autoApprovedActions: Array.isArray(result.autoApprovedActions) ? result.autoApprovedActions : [],
          egressIp: result.egressIp || null,
          egressCountry: result.egressCountry ?? null,
          latencyMs: result.latencyMs || 0,
        },
      };
    } catch (err) {
      if (err instanceof MuseUsVpnUnavailableError) {
        return {
          status: 503,
          body: {
            ok: false,
            error: MUSE_US_VPN_ERROR_CODE,
            region: err.regionId || internal.vpnRegion,
            reason: err.reason,
          },
        };
      }
      await store.recordSendOutcome(accountName, { ok: false, error: err?.message || 'transport_error' });
      return {
        status: 502,
        body: { ok: false, error: 'muse_transport_error', detail: err?.message || 'transport_error', account: accountName },
      };
    } finally {
      store.endInflight(accountName);
    }
  }

  /**
   * Probe a single account's live session, Muse Usage/Limits, and Google Drive connector.
   *
   * @param {string} accountName
   * @param {{ includeUsage?: boolean, autoApprove?: boolean, isPeriodic?: boolean }} [opts]
   */
  async function executeProbe(accountName, { includeUsage = true, autoApprove = false, isPeriodic = false } = {}) {
    const cfg = getMuseConfig();
    const store = getMuseStore();
    const vpnGuard = getMuseVpnGuard();
    const transport = getMuseTransport();
    const internal = store.getInternalAccount(accountName);
    if (!internal) {
      return { status: 404, body: { ok: false, error: `Muse account "${accountName}" not found` } };
    }
    if (!internal.sessionBlob) {
      return { status: 409, body: { ok: false, error: 'muse_login_required', account: accountName } };
    }
    const showUsageCheck = includeUsage && internal.transport !== 'http-api';
    const wasTokenLimited = internal.state === 'token_limited' || Boolean(internal.tokenLimitReportedAt);
    const resetTime = getMuseResetTime(internal);
    const renewSession = internal.transport !== 'http-api' && resetTime <= now();
    beginPendingOp(accountName);
    try {
      await vpnGuard.assertUsEgress(internal.vpnRegion);
      const probe = await transport.checkSession({
        account: internal,
        sessionBlob: internal.sessionBlob,
        includeUsage,
        renewSession,
        autoApprove: Boolean(autoApprove && internal.autoApproveDriveTools),
      });
      if (isPeriodic && !isDeepStrictEqual(internal, store.getInternalAccount(accountName))) {
        return { status: 409, body: { ok: false, error: 'muse_account_changed', account: accountName } };
      }
      const usableProbe = ['healthy', 'awaiting_approval', 'token_limited'].includes(probe.state);
      const readUsage = usableProbe && Number.isFinite(probe.usage?.weeklyUsedPct);
      const usageResult = probe.state === 'login_required' ? 'login_required'
        : readUsage ? 'read'
        : probe.detail === 'muse_upstream_unavailable' ? 'muse_unavailable'
        : 'no_reading';
      const updated = await store.recordProbeResult(accountName, {
        ...probe,
        usage: usableProbe ? probe.usage : null,
        requiresFreshUsage: internal.transport !== 'http-api' && (wasTokenLimited || renewSession),
        ...(showUsageCheck ? { usageCheck: { result: usageResult, automatic: isPeriodic } } : {}),
      });
      if (Array.isArray(probe.autoApprovedActions)) {
        for (const act of probe.autoApprovedActions) {
          const entry = {
            account: accountName,
            action: 'muse.auto_approve_drive_tool',
            button: act?.button || null,
            prompt: act?.prompt || null,
            exchangeDir: internal.exchangeDir || null,
            outcome: act?.outcome || 'approved_on_check',
            at: act?.at || new Date(now()).toISOString(),
          };
          console.info('[AgentLB Muse Audit]', JSON.stringify(entry));
          try { onAudit?.(entry); } catch { /* non-fatal */ }
        }
      }
      const vpnSnapshot = vpnGuard.statusSnapshot();
      const publicWithEgress = store.getPublic(accountName, { vpnStatusByRegion: vpnSnapshot }) || updated;

      if (probe.state === 'token_limited' || probe.tokenLimited) {
        syncToAkta({
          aktaSyncConfig: cfg?.aktaSync,
          workerName: accountName,
          action: 'report',
          source: 'agent-lb',
        }).catch(() => {});
      } else if ((wasTokenLimited || (readUsage
        && internal.usage?.weeklyUsedPct >= 100 && probe.usage.weeklyUsedPct < 100))
        && (readUsage || internal.transport === 'http-api')
        && updated && !updated.tokenLimitReportedAt
        && (updated.state === 'healthy' || updated.state === 'awaiting_approval')) {
        syncToAkta({
          aktaSyncConfig: cfg?.aktaSync,
          workerName: accountName,
          action: 'clear',
          source: 'agent-lb',
        }).catch(() => {});
      }

      return {
        status: 200,
        body: {
          ok: probe.state !== 'error',
          account: publicWithEgress,
          probe: {
            state: probe.state || 'error',
            detail: probe.detail || null,
            tokenLimited: Boolean(probe.tokenLimited || probe.state === 'token_limited'),
            tokenLimitResetAt: publicWithEgress?.tokenLimitResetAt || probe.tokenLimitResetAt || null,
            tokenLimitReason: publicWithEgress?.tokenLimitReason || probe.tokenLimitReason || null,
            awaitingApproval: Boolean(probe.awaitingApproval || probe.state === 'awaiting_approval'),
            approvalType: publicWithEgress?.approvalType || probe.approvalType || null,
            approvalPrompt: publicWithEgress?.approvalPrompt || probe.approvalPrompt || null,
            autoApprovedActions: Array.isArray(probe.autoApprovedActions) ? probe.autoApprovedActions : [],
            usage: probe.usage || null,
            googleDriveConnected: typeof probe.connectors?.googleDriveConnected === 'boolean'
              ? probe.connectors.googleDriveConnected
              : null,
            connectedApps: Array.isArray(probe.connectors?.connectedApps) ? probe.connectors.connectedApps : [],
            egressIp: probe.egressIp || null,
            egressCountry: probe.egressCountry ?? null,
          },
        },
      };
    } catch (err) {
      const vpnUnavailable = err instanceof MuseUsVpnUnavailableError;
      if (showUsageCheck && isDeepStrictEqual(internal, store.getInternalAccount(accountName))) {
        await store.recordProbeResult(accountName, {
          usageCheck: { result: vpnUnavailable ? 'vpn_unavailable' : 'no_reading', automatic: isPeriodic },
        }).catch(() => {});
      }
      if (vpnUnavailable) {
        return {
          status: 503,
          body: {
            ok: false,
            error: MUSE_US_VPN_ERROR_CODE,
            region: err.regionId || internal.vpnRegion,
            reason: err.reason,
          },
        };
      }
      return {
        status: 502,
        body: { ok: false, error: 'muse_probe_failed', detail: err?.message || 'probe_failed', account: accountName },
      };
    } finally {
      endPendingOp(accountName);
    }
  }

  /**
   * Renew a single Muse account server-side via `muse-browser-bridge`:
   * 1. If the stored session already holds a fresh `hatch_vml` (> 6h remaining) and was
   *    merely marked `login_required`, first verify via passive `executeProbe` before
   *    requesting a new OTP email.
   * 2. Otherwise perform full headless OTP login via `transport.renewSession`.
   *
   * @param {string} accountName
   * @param {{ isPeriodic?: boolean, tryFastProbeFirst?: boolean }} [opts]
   */
  async function executeRenew(accountName, { isPeriodic = false, tryFastProbeFirst = true } = {}) {
    const cfg = getMuseConfig();
    const store = getMuseStore();
    const vpnGuard = getMuseVpnGuard();
    const transport = getMuseTransport();
    const internal = store.getInternalAccount(accountName);
    if (!internal) {
      return { status: 404, body: { ok: false, error: `Muse account "${accountName}" not found` } };
    }
    if (!internal.enabled) {
      return { status: 409, body: { ok: false, error: 'muse_account_disabled', account: accountName } };
    }
    if (internal.transport === 'http-api') {
      return { status: 422, body: { ok: false, error: 'muse_http_api_no_web_renew', account: accountName } };
    }

    const existingVmExp = extractVmAuthExpiresAt(internal.sessionBlob);
    const existingVmMs = existingVmExp ? Date.parse(existingVmExp) : NaN;
    const hasFreshVmCookie = Number.isFinite(existingVmMs) && (existingVmMs - now()) > DEFAULT_MUSE_RENEW_LEAD_MS;
    if (tryFastProbeFirst && internal.sessionBlob && hasFreshVmCookie) {
      const fastOut = await executeProbe(accountName, { includeUsage: true, isPeriodic });
      const fastState = fastOut.body?.probe?.state || fastOut.body?.account?.state;
      if (fastOut.status === 200 && ['healthy', 'awaiting_approval', 'token_limited'].includes(fastState)) {
        return {
          status: 200,
          body: {
            ok: true,
            renewed: true,
            recoveredWithoutOtp: true,
            account: fastOut.body.account,
            state: fastState,
          },
        };
      }
    }

    const provider = resolveMuseAutoOtpProvider(internal.email);
    if (!provider || (provider === 'tmail' && !internal.password)) {
      return {
        status: 422,
        body: { ok: false, error: 'otp_mailbox_unavailable', account: accountName },
      };
    }
    if (typeof transport?.renewSession !== 'function') {
      return {
        status: 501,
        body: { ok: false, error: 'muse_renew_transport_unsupported', account: accountName },
      };
    }

    const wasTokenLimited = internal.state === 'token_limited' || Boolean(internal.tokenLimitReportedAt);
    beginPendingOp(accountName);
    try {
      await vpnGuard.assertUsEgress(internal.vpnRegion);
      const renewOut = await transport.renewSession({
        account: internal,
        password: internal.password || null,
      });
      const current = store.getInternalAccount(accountName);
      if (
        !current
        || !current.enabled
        || current.transport === 'http-api'
        || current.vpnRegion !== internal.vpnRegion
        || current.email !== internal.email
      ) {
        return { status: 409, body: { ok: false, error: 'muse_account_changed', account: accountName } };
      }

      if (!renewOut.ok || !renewOut.sessionBlob) {
        const errCode = renewOut.error || 'auto_renew_failed';
        try {
          onAudit?.({
            account: accountName,
            action: 'muse.auto_renew_session',
            exchangeDir: internal.exchangeDir || null,
            outcome: `failed:${errCode}`,
            at: new Date(now()).toISOString(),
          });
        } catch { /* non-fatal */ }
        return {
          status: errCode === 'human_gate' ? 409 : 502,
          body: {
            ok: false,
            error: errCode,
            detail: renewOut.detail || null,
            account: accountName,
          },
        };
      }

      await store.saveSession(accountName, renewOut.sessionBlob);
      const readUsage = Number.isFinite(renewOut.usage?.weeklyUsedPct);
      const updated = await store.recordProbeResult(accountName, {
        state: renewOut.state || 'healthy',
        detail: 'renewed',
        tokenLimited: Boolean(renewOut.tokenLimited),
        tokenLimitResetAt: renewOut.tokenLimitResetAt || null,
        tokenLimitReason: renewOut.tokenLimitReason || null,
        usage: renewOut.usage || null,
        requiresFreshUsage: internal.transport !== 'http-api' && wasTokenLimited,
        connectors: renewOut.connectors || null,
        refreshedSessionBlob: renewOut.sessionBlob,
        usageCheck: { result: readUsage ? 'read' : 'no_reading', automatic: isPeriodic },
      });

      if (renewOut.tokenLimited || renewOut.state === 'token_limited') {
        syncToAkta({
          aktaSyncConfig: cfg?.aktaSync,
          workerName: accountName,
          action: 'report',
          source: 'agent-lb',
        }).catch(() => {});
      } else if (
        (wasTokenLimited || (readUsage && internal.usage?.weeklyUsedPct >= 100 && renewOut.usage.weeklyUsedPct < 100))
        && readUsage
        && updated
        && !updated.tokenLimitReportedAt
        && (updated.state === 'healthy' || updated.state === 'awaiting_approval')
      ) {
        syncToAkta({
          aktaSyncConfig: cfg?.aktaSync,
          workerName: accountName,
          action: 'clear',
          source: 'agent-lb',
        }).catch(() => {});
      }

      try {
        onAudit?.({
          account: accountName,
          action: 'muse.auto_renew_session',
          exchangeDir: internal.exchangeDir || null,
          outcome: 'renewed',
          at: new Date(now()).toISOString(),
        });
      } catch { /* non-fatal */ }

      const publicWithEgress = store.getPublic(accountName, { vpnStatusByRegion: vpnGuard.statusSnapshot() }) || updated;
      return {
        status: 200,
        body: {
          ok: true,
          renewed: true,
          account: publicWithEgress,
          state: publicWithEgress?.state || 'healthy',
        },
      };
    } catch (err) {
      if (err instanceof MuseUsVpnUnavailableError) {
        return {
          status: 503,
          body: {
            ok: false,
            error: MUSE_US_VPN_ERROR_CODE,
            region: err.regionId || internal.vpnRegion,
            reason: err.reason,
          },
        };
      }
      return {
        status: 502,
        body: { ok: false, error: 'muse_renew_failed', detail: err?.message || 'renew_failed', account: accountName },
      };
    } finally {
      endPendingOp(accountName);
    }
  }

  /**
   * Main route dispatcher for `/api/muse/*`.
   *
   * @param {{
   *   req: any,
   *   res: any,
   *   normApiPath: string,
   *   isAdmin: boolean,
   *   isOperator: boolean,
   *   isViewer: boolean,
   *   clientEntry: any,
   * }} ctx
   * @returns {Promise<boolean>}
   */
  async function handleMuseControl({
    req,
    res,
    normApiPath,
    isAdmin,
    isOperator,
    isViewer,
    clientEntry,
  }) {
    if (normApiPath !== '/api/muse' && !normApiPath.startsWith('/api/muse/')) {
      return false;
    }

    const cfg = getMuseConfig();
    const store = getMuseStore();
    const vpnGuard = getMuseVpnGuard();
    const transport = getMuseTransport();
    const isClientKeyCaller = Boolean(clientEntry);

    // Enforce `allowedProviders` for station/client keys on every `/api/muse/*` route
    if (isClientKeyCaller && !isClientKeyAllowedForMuse(clientEntry)) {
      sendJson(res, 403, { ok: false, error: 'provider "muse" is not allowed for this client key' });
      return true;
    }

    // 1. GET /api/muse/accounts (admin, operator, authorized client key, or sanitized viewer)
    if (req.method === 'GET' && normApiPath === '/api/muse/accounts') {
      const vpnSnapshot = vpnGuard ? vpnGuard.statusSnapshot() : {};
      const accounts = store ? store.listPublic({ vpnStatusByRegion: vpnSnapshot }) : [];
      const payload = {
        ok: true,
        enabled: Boolean(cfg?.enabled),
        transport: cfg?.transport || 'browser-bridge',
        defaultRegion: cfg?.defaultRegion || 'us-east',
        regions: vpnSnapshot,
        bridgeBusy: Boolean(activeBridgeOp || manualPriorityWaiter),
        bridgeBusyOp: activeBridgeOp?.op || manualPriorityWaiter?.op || null,
        bridgeBusyAccount: activeBridgeOp?.account || manualPriorityWaiter?.account || null,
        bridgeBusySource: manualPriorityWaiter ? 'manual' : (activeBridgeOp?.source || null),
        bridgeManualQueued: Boolean(manualPriorityWaiter),
        summary: store ? store.getReadOnlySummary(vpnSnapshot) : { total: 0, enabled: 0, healthy: 0, tokenLimited: 0, loginRequired: 0, vpnUnavailable: 0, vpnTotalRegions: 0, vpnHealthyRegions: 0 },
        accounts,
      };
      if (isViewer) {
        sendJson(res, 200, sanitizeMuseForViewer(payload));
        return true;
      }
      sendJson(res, 200, payload);
      return true;
    }

    // 1b. Extension metadata & bundle download (GET /api/muse/extension/version|bundle.json|bundle.zip)
    if (req.method === 'GET' && normApiPath === '/api/muse/extension/version') {
      if (isViewer || isClientKeyCaller || (!isAdmin && !isOperator)) {
        sendJson(res, 403, { ok: false, error: 'administrator or operator role required' });
        return true;
      }
      try {
        const bundle = loadMuseExtensionBundle();
        sendJson(res, 200, {
          ok: true,
          version: bundle.version,
          sha256: bundle.sha256,
          fileCount: bundle.fileCount,
          totalBytes: bundle.totalBytes,
          files: bundle.files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256 })),
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || 'extension_metadata_unavailable' });
      }
      return true;
    }

    if (req.method === 'GET' && (normApiPath === '/api/muse/extension/bundle.json' || normApiPath === '/api/muse/extension/bundle.zip')) {
      if (isViewer || isClientKeyCaller || (!isAdmin && !isOperator)) {
        sendJson(res, 403, { ok: false, error: 'administrator or operator role required' });
        return true;
      }
      try {
        if (normApiPath.endsWith('.zip')) {
          const zip = buildMuseExtensionZip();
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Disposition': `attachment; filename="${zip.filename}"`,
            'Content-Length': String(zip.buffer.length),
            'Cache-Control': 'no-store',
            'X-Extension-Version': zip.version,
            'X-Extension-Sha256': zip.sha256,
          });
          res.end(zip.buffer);
          return true;
        }
        const bundle = loadMuseExtensionBundle();
        sendJson(res, 200, {
          ok: true,
          version: bundle.version,
          sha256: bundle.sha256,
          fileCount: bundle.fileCount,
          totalBytes: bundle.totalBytes,
          files: bundle.files,
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || 'extension_bundle_unavailable' });
      }
      return true;
    }

    // Viewer cannot invoke any write route
    if (isViewer) {
      sendJson(res, 403, { ok: false, error: 'viewer role is strictly read-only' });
      return true;
    }

    if (!store || !vpnGuard || !transport) {
      sendJson(res, 503, { ok: false, error: 'muse_provider_not_initialized' });
      return true;
    }

    const maxPromptBytes = Number(cfg?.maxPromptBytes) || 64 * 1024;

    // 2. Admin-only account CRUD: POST /api/muse/accounts
    if (req.method === 'POST' && normApiPath === '/api/muse/accounts') {
      if (!isAdmin) {
        sendJson(res, 403, { ok: false, error: 'administrator role required' });
        return true;
      }
      try {
        const body = await parseJsonObject(req, 16 * 1024);
        const created = await store.addAccount(body);
        sendJson(res, 201, { ok: true, account: created });
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'invalid request' });
      }
      return true;
    }

    // PATCH /api/muse/accounts/:name & DELETE /api/muse/accounts/:name (Admin only)
    const acctCrudMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)$/);
    if (acctCrudMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
      if (!isAdmin) {
        sendJson(res, 403, { ok: false, error: 'administrator role required' });
        return true;
      }
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(acctCrudMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      if (req.method === 'DELETE') {
        const deleted = await store.deleteAccount(name);
        sendJson(res, deleted ? 200 : 404, { ok: deleted, ...(deleted ? { deleted: name } : { error: 'not found' }) });
        return true;
      }
      try {
        const body = await parseJsonObject(req, 16 * 1024);
        if (body.newName !== undefined && (pendingAccountOps.get(name) || 0) > 0) {
          sendJson(res, 409, {
            ok: false,
            error: `Muse account "${name}" has active operations in progress; retry rename after completion`,
          });
          return true;
        }
        const updated = await store.updateAccount(name, body);
        const targetName = updated.name;
        if (targetName !== name) {
          for (const meta of loginSessions.values()) {
            if (meta.accountName === name) meta.accountName = targetName;
          }
          for (const flow of oauthFlows.values()) {
            if (flow.accountName === name) flow.accountName = targetName;
          }
        }
        sendJson(res, 200, {
          ok: true,
          account: updated,
          ...(targetName !== name ? { renamedFrom: name } : {}),
        });
      } catch (err) {
        sendJson(res, /not found/i.test(err?.message) ? 404 : (err?.statusCode || 400), {
          ok: false,
          error: err?.message || 'invalid update',
        });
      }
      return true;
    }

    // 2b. Admin-only password reveal: POST /api/muse/accounts/:name/password/reveal
    const revealPwdMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/password\/reveal$/);
    if (req.method === 'POST' && revealPwdMatch) {
      if (isClientKeyCaller || !isAdmin) {
        sendJson(res, 403, { ok: false, error: 'administrator role required' });
        return true;
      }
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(revealPwdMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      const internal = store.getInternalAccount(name);
      if (!internal) {
        sendJson(res, 404, { ok: false, error: `Muse account "${name}" not found` });
        return true;
      }
      if (!internal.password) {
        sendJson(res, 404, { ok: false, error: 'no password saved for this account' });
        return true;
      }
      sendJson(res, 200, { ok: true, account: name, password: internal.password });
      return true;
    }

    // 2c. Admin-only browser session export: POST /api/muse/accounts/:name/export-session
    // Strictly Admin ONLY (403 for operator, viewer, and station/client keys).
    // Returns only sanitized muse.ai / auth.meta.com / meta.ai cookies for the local Chrome/Edge extension bridge.
    const exportSessionMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/export-session$/);
    if (req.method === 'POST' && exportSessionMatch) {
      if (isClientKeyCaller || !isAdmin) {
        sendJson(res, 403, { ok: false, error: 'administrator role required' });
        return true;
      }
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(exportSessionMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      const internal = store.getInternalAccount(name);
      if (!internal) {
        sendJson(res, 404, { ok: false, error: `Muse account "${name}" not found` });
        return true;
      }
      if (!internal.sessionBlob) {
        sendJson(res, 404, { ok: false, error: 'no browser session saved for this account' });
        return true;
      }
      let normalized;
      try {
        normalized = normalizeImportedMuseSession(internal.sessionBlob);
      } catch (err) {
        sendJson(res, 409, { ok: false, error: err?.message || 'saved session has no valid muse.ai cookies' });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        account: name,
        baseUrl: 'https://muse.ai',
        cookies: normalized.sessionBlob.cookies,
        cookieCount: normalized.cookieCount,
      });
      return true;
    }

    // 3. Guided Human Login (Admin or Operator ONLY — explicitly 403 for client keys!)
    const loginStartMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/login-session$/);
    if (req.method === 'POST' && loginStartMatch) {
      if (isClientKeyCaller || (!isAdmin && !isOperator)) {
        sendJson(res, 403, { ok: false, error: 'administrator or operator role required for guided login' });
        return true;
      }
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(loginStartMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      const internal = store.getInternalAccount(name);
      if (!internal) {
        sendJson(res, 404, { ok: false, error: `Muse account "${name}" not found` });
        return true;
      }
      beginPendingOp(name);
      try {
        pruneExpiredLoginSessions();
        const body = await parseJsonObject(req, 8 * 1024);
        const ttlSeconds = body.ttlSeconds !== undefined ? Number(body.ttlSeconds) : undefined;
        const started = await transport.startLoginSession({ account: internal, ttlSeconds });
        const expMs = Number.isFinite(Date.parse(started.expiresAt)) ? Date.parse(started.expiresAt) : (now() + 600_000);
        loginSessions.set(started.sessionId, { accountName: name, expiresAtMs: expMs });
        sendJson(res, 200, {
          ok: true,
          account: name,
          sessionId: started.sessionId,
          novncUrl: started.novncUrl,
          expiresAt: started.expiresAt,
          regionId: started.regionId,
          egressIp: started.egressIp,
          egressCountry: started.egressCountry,
        });
      } catch (err) {
        if (err instanceof MuseUsVpnUnavailableError) {
          sendJson(res, 503, { ok: false, error: MUSE_US_VPN_ERROR_CODE, region: err.regionId, reason: err.reason });
          return true;
        }
        sendJson(res, 502, { ok: false, error: err?.message || 'login_session_failed' });
      } finally {
        endPendingOp(name);
      }
      return true;
    }

    const loginActionMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/login-session\/(complete|cancel)$/);
    if (req.method === 'POST' && loginActionMatch) {
      if (isClientKeyCaller || (!isAdmin && !isOperator)) {
        sendJson(res, 403, { ok: false, error: 'administrator or operator role required for guided login' });
        return true;
      }
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(loginActionMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      const action = loginActionMatch[2];
      try {
        pruneExpiredLoginSessions();
        const body = await parseJsonObject(req, 8 * 1024);
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;
        if (!sessionId) {
          sendJson(res, 400, { ok: false, error: 'sessionId is required' });
          return true;
        }
        const tracked = loginSessions.get(sessionId);
        if (!tracked) {
          sendJson(res, 404, { ok: false, error: 'login session not found or expired' });
          return true;
        }
        if (tracked.accountName !== name) {
          sendJson(res, 409, { ok: false, error: 'sessionId does not belong to this account' });
          return true;
        }
        if (action === 'cancel') {
          await transport.cancelLoginSession({ sessionId });
          loginSessions.delete(sessionId);
          sendJson(res, 200, { ok: true, cancelled: true, account: name });
          return true;
        }
        const completed = await transport.completeLoginSession({ sessionId });
        const updated = await store.saveSession(name, completed.sessionBlob, {
          email: completed.accountEmail,
          threadId: completed.threadId,
        });
        loginSessions.delete(sessionId);
        sendJson(res, 200, { ok: true, account: updated });
      } catch (err) {
        sendJson(res, 502, { ok: false, error: err?.message || 'login_session_action_failed' });
      }
      return true;
    }

    // 3b. Direct Browser Session Import (Admin or Operator ONLY — strictly 403 for client keys!)
    const importSessionMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/import-session$/);
    if (req.method === 'POST' && importSessionMatch) {
      if (isClientKeyCaller || (!isAdmin && !isOperator)) {
        sendJson(res, 403, { ok: false, error: 'administrator or operator role required for session import' });
        return true;
      }
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(importSessionMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      const existing = store.getInternalAccount(name);
      if (!existing) {
        sendJson(res, 404, { ok: false, error: `Muse account "${name}" not found` });
        return true;
      }
      let body;
      try {
        body = await parseJsonObject(req, 512 * 1024);
      } catch (err) {
        const tooLarge = err?.message === 'body too large';
        sendJson(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'session payload too large' : err.message });
        return true;
      }
      let normalized;
      try {
        const rawSource = body.sessionBlob ?? body.cookies ?? body.storageState ?? body;
        normalized = normalizeImportedMuseSession(rawSource);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid session payload' });
        return true;
      }
      try {
        const email = typeof body.email === 'string' && body.email.trim() ? body.email.trim() : undefined;
        let updated = await store.saveSession(name, normalized.sessionBlob, { email });
        let probe = null;
        if (body.verify === true) {
          const probeOut = await executeProbe(name, { includeUsage: true });
          if (probeOut.body?.account) updated = probeOut.body.account;
          probe = probeOut.body?.probe || { state: probeOut.body?.error || 'error' };
        }
        sendJson(res, 200, {
          ok: true,
          account: updated,
          imported: {
            cookieCount: normalized.cookieCount,
            museCookieCount: normalized.museCookieCount,
            strippedOtherDomains: normalized.strippedOtherDomains,
            domains: normalized.domains,
          },
          ...(probe ? { probe } : {}),
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || 'session_import_failed' });
      }
      return true;
    }

    // 3c. Native Meta Muse Code OAuth Device Flow (`auth.meta.com` -> `/muse-code/key` -> `https://api.meta.ai/v1`)
    // Strictly Admin or Operator ONLY (403 for station/client keys and viewers).
    const oauthActionMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/oauth(?:\/(start|poll|cancel|refresh|import))?$/);
    if (oauthActionMatch) {
      if (isClientKeyCaller || (!isAdmin && !isOperator)) {
        sendJson(res, 403, { ok: false, error: 'administrator or operator role required for Muse Code OAuth' });
        return true;
      }
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(oauthActionMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      const action = oauthActionMatch[2] || null;
      const existing = store.getInternalAccount(name);
      if (!existing) {
        sendJson(res, 404, { ok: false, error: `Muse account "${name}" not found` });
        return true;
      }

      if (req.method === 'DELETE' && !action) {
        if (!isAdmin) {
          sendJson(res, 403, { ok: false, error: 'administrator role required to disconnect Muse Code OAuth' });
          return true;
        }
        try {
          const updated = await store.clearMuseCodeAuth(name, null);
          sendJson(res, 200, { ok: true, account: updated });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err?.message || 'oauth_disconnect_failed' });
        }
        return true;
      }

      if (req.method === 'POST' && action === 'start') {
        pruneExpiredLoginSessions();
        if (oauthFlows.size >= 64) {
          sendJson(res, 429, { ok: false, error: 'too_many_active_oauth_flows' });
          return true;
        }
        beginPendingOp(name);
        try {
          const flow = await startMuseCodeDeviceFlow({ fetchImpl, now });
          const flowId = randomBytes(24).toString('hex');
          oauthFlows.set(flowId, {
            accountName: name,
            deviceCode: flow.deviceCode,
            userCode: flow.userCode,
            verificationUri: flow.verificationUri,
            verificationUriComplete: flow.verificationUriComplete,
            intervalSec: flow.intervalSec,
            expiresAtMs: flow.expiresAtMs,
          });
          sendJson(res, 200, {
            ok: true,
            account: name,
            flowId,
            userCode: flow.userCode,
            verificationUri: flow.verificationUri,
            verificationUriComplete: flow.verificationUriComplete,
            expiresInSec: flow.expiresInSec,
            intervalSec: flow.intervalSec,
            expiresAt: flow.expiresAt,
          });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: err?.message || 'muse_code_oauth_start_failed' });
        } finally {
          endPendingOp(name);
        }
        return true;
      }

      if (req.method === 'POST' && action === 'poll') {
        pruneExpiredLoginSessions();
        let body;
        try {
          body = await parseJsonObject(req, 4 * 1024);
        } catch (err) {
          sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'invalid request body' });
          return true;
        }
        const flowId = typeof body.flowId === 'string' ? body.flowId.trim() : '';
        const tracked = flowId ? oauthFlows.get(flowId) : null;
        if (!tracked || tracked.accountName !== name) {
          sendJson(res, 404, { ok: false, status: 'expired', error: 'unknown or expired OAuth flowId' });
          return true;
        }
        if (tracked.expiresAtMs <= now()) {
          oauthFlows.delete(flowId);
          sendJson(res, 200, { ok: false, status: 'expired', error: 'expired_token' });
          return true;
        }
        try {
          const poll = await pollMuseCodeDeviceToken({
            deviceCode: tracked.deviceCode,
            fetchImpl,
            now,
          });
          if (poll.status === 'pending') {
            sendJson(res, 200, { ok: true, status: 'pending', intervalSec: tracked.intervalSec });
            return true;
          }
          if (poll.status === 'slow_down') {
            tracked.intervalSec = Math.min(30, tracked.intervalSec + 5);
            sendJson(res, 200, { ok: true, status: 'pending', slowDown: true, intervalSec: tracked.intervalSec });
            return true;
          }
          if (poll.status === 'denied' || poll.status === 'expired') {
            oauthFlows.delete(flowId);
            sendJson(res, 200, { ok: false, status: poll.status, error: poll.error || poll.status });
            return true;
          }
          if (poll.status !== 'authorized' || !poll.accessToken) {
            sendJson(res, 502, { ok: false, status: 'error', error: poll.error || 'oauth_poll_failed' });
            return true;
          }

          oauthFlows.delete(flowId);
          const minted = await mintMuseCodeApiKey({
            accessToken: poll.accessToken,
            fetchImpl,
            now,
          });
          const authPayload = {
            accessToken: poll.accessToken,
            refreshToken: poll.refreshToken || null,
            tokenExpiresAt: poll.tokenExpiresAt || null,
            apiKey: minted.ok ? minted.apiKey : null,
            apiKeyExpiresAt: minted.ok ? minted.apiKeyExpiresAt : null,
            mintedAt: minted.ok ? minted.mintedAt : null,
            updatedAt: new Date(now()).toISOString(),
            tier: minted.ok ? minted.tier : null,
          };
          const updated = await store.saveMuseCodeAuth(name, authPayload);
          let models = [];
          if (minted.ok && minted.apiKey) {
            const probeModels = await fetchMuseCodeModels({ apiKey: minted.apiKey, fetchImpl });
            if (probeModels.ok) models = probeModels.models;
          }
          sendJson(res, 200, {
            ok: true,
            status: 'authorized',
            account: updated,
            minted: Boolean(minted.ok),
            mintWarning: minted.ok ? null : (minted.error || 'key_mint_deferred'),
            models,
          });
        } catch (err) {
          sendJson(res, 502, { ok: false, status: 'error', error: err?.message || 'oauth_poll_failed' });
        }
        return true;
      }

      if (req.method === 'POST' && action === 'cancel') {
        let body = {};
        try {
          body = await parseJsonObject(req, 4 * 1024);
        } catch { /* ignore empty body */ }
        const flowId = typeof body.flowId === 'string' ? body.flowId.trim() : '';
        if (flowId) {
          const tracked = oauthFlows.get(flowId);
          if (tracked && tracked.accountName === name) oauthFlows.delete(flowId);
        } else {
          for (const [fid, flow] of oauthFlows) {
            if (flow.accountName === name) oauthFlows.delete(fid);
          }
        }
        sendJson(res, 200, { ok: true, cancelled: true });
        return true;
      }

      if (req.method === 'POST' && action === 'refresh') {
        try {
          const keyRes = await resolveMuseCodeApiKey({
            accountName: name,
            store,
            forceRefresh: true,
            fetchImpl,
            now,
          });
          if (!keyRes.ok) {
            sendJson(res, keyRes.authExpired ? 409 : 502, {
              ok: false,
              authExpired: Boolean(keyRes.authExpired),
              error: keyRes.error || 'muse_code_key_refresh_failed',
              account: store.getPublic(name),
            });
            return true;
          }
          const modelsRes = await fetchMuseCodeModels({ apiKey: keyRes.apiKey, fetchImpl });
          sendJson(res, 200, {
            ok: true,
            account: store.getPublic(name),
            modelsOk: modelsRes.ok,
            models: modelsRes.models,
            ...(modelsRes.ok ? {} : { modelsError: modelsRes.error }),
          });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: err?.message || 'muse_code_key_refresh_failed' });
        }
        return true;
      }

      if (req.method === 'POST' && action === 'import') {
        let body;
        try {
          body = await parseJsonObject(req, 64 * 1024);
        } catch (err) {
          const tooLarge = err?.message === 'body too large';
          sendJson(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'payload too large' : err.message });
          return true;
        }
        let normalized;
        try {
          normalized = normalizeMuseCodeAuthImport(body.auth ?? body, now);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || 'invalid Muse Code auth payload' });
          return true;
        }
        try {
          let finalAuth = normalized;
          let mintWarning = null;
          if (!finalAuth.apiKey && finalAuth.accessToken) {
            const minted = await mintMuseCodeApiKey({ accessToken: finalAuth.accessToken, fetchImpl, now });
            if (minted.ok) {
              finalAuth = {
                ...finalAuth,
                apiKey: minted.apiKey,
                apiKeyExpiresAt: minted.apiKeyExpiresAt,
                mintedAt: minted.mintedAt,
                tier: minted.tier || finalAuth.tier,
              };
            } else {
              mintWarning = minted.error || 'key_mint_deferred';
            }
          }
          const updated = await store.saveMuseCodeAuth(name, finalAuth);
          let models = [];
          if (finalAuth.apiKey) {
            const modelsRes = await fetchMuseCodeModels({ apiKey: finalAuth.apiKey, fetchImpl });
            if (modelsRes.ok) models = modelsRes.models;
          }
          sendJson(res, 200, {
            ok: true,
            account: updated,
            minted: Boolean(finalAuth.apiKey),
            mintWarning,
            models,
          });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err?.message || 'oauth_import_failed' });
        }
        return true;
      }
    }

    // 4. POST /api/muse/accounts/:name/token-limit (bidirectional sync with akta-trans)
    const tokenLimitMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/token-limit$/);
    if (req.method === 'POST' && tokenLimitMatch) {
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(tokenLimitMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      try {
        const body = await parseJsonObject(req, 8 * 1024);
        const action = String(body.action || '').trim().toLowerCase();
        if (action !== 'report' && action !== 'clear') {
          sendJson(res, 400, { ok: false, error: 'action must be "report" or "clear"' });
          return true;
        }
        const updated = action === 'report'
          ? await store.reportTokenLimit(name, { resetAt: body.resetAt, reason: body.reason })
          : await store.clearTokenLimit(name);

        const syncRes = await syncToAkta({
          aktaSyncConfig: cfg?.aktaSync,
          workerName: name,
          action,
          source: typeof body.source === 'string' ? body.source : null,
        });
        sendJson(res, 200, { ok: true, account: updated, aktaSync: syncRes });
      } catch (err) {
        sendJson(res, /not found/i.test(err?.message) ? 404 : (err?.statusCode || 400), {
          ok: false,
          error: err?.message || 'token_limit_update_failed',
        });
      }
      return true;
    }

    // 4b. POST /api/muse/accounts/:name/check (Admin, Operator, or Muse-authorized station key: passive state/limits/approval check)
    const checkNamedMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/check$/);
    if (req.method === 'POST' && checkNamedMatch) {
      if (!isAdmin && !isOperator && !isClientKeyCaller) {
        sendJson(res, 403, { ok: false, error: 'authorized role required for session probe' });
        return true;
      }
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(checkNamedMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      let includeUsage = true;
      let autoApprove = false;
      try {
        const body = await parseJsonObject(req, 4 * 1024);
        if (body.includeUsage === false) includeUsage = false;
        if (body.autoApprove === true) autoApprove = true;
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'invalid request body' });
        return true;
      }
      const opToken = isClientKeyCaller
        ? acquireBridgeOp('check', name, 'client-key')
        : await acquireManualBridgeOp('check', name, res);
      if (!opToken) {
        if (!res.writableEnded) sendJson(res, 409, buildBridgeBusyBody());
        return true;
      }
      try {
        const out = await executeProbe(name, { includeUsage, autoApprove });
        sendJson(res, out.status, out.body);
      } finally {
        releaseBridgeOp(opToken);
      }
      return true;
    }

    // 4b-2. POST /api/muse/accounts/:name/check-drive (Admin or Operator: live read-only Google Drive owner email check)
    const checkDriveMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/check-drive$/);
    if (req.method === 'POST' && checkDriveMatch) {
      if (isClientKeyCaller || (!isAdmin && !isOperator)) {
        sendJson(res, 403, { ok: false, error: 'administrator or operator role required for Drive account check' });
        return true;
      }
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(checkDriveMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      const internal = store.getInternalAccount(name);
      if (!internal) {
        sendJson(res, 404, { ok: false, error: `Muse account "${name}" not found` });
        return true;
      }
      const opToken = await acquireManualBridgeOp('check-drive', name, res);
      if (!opToken) {
        if (!res.writableEnded) sendJson(res, 409, buildBridgeBusyBody());
        return true;
      }
      try {
        const probePrompt = 'Tylko odczyt (nic nie modyfikuj): sprawdź połączenie z Google Drive i dopiero po sprawdzeniu odpowiedz jedną krótką wiadomością: wyłącznie adres e-mail podpiętego konta Google (albo samo słowo BRAK_DOSTEPU jeśli nie masz dostępu). Nie wysyłaj wcześniej komunikatu „sprawdzam”.';
        const replyWaitMs = Math.max(Number(cfg?.replyWaitMs) || 12_000, 35_000);
        const out = await executeSend(name, { prompt: probePrompt, newThread: true, replyWaitMs });
        if (!out.body?.ok) {
          sendJson(res, out.status, out.body);
          return true;
        }
        const parsed = out.body.awaitingApproval
          ? { connected: null, email: null }
          : parseDriveAccountReply(out.body.reply, { museEmail: internal.email });
        let updatedAccount = store.getPublic(name, { vpnStatusByRegion: vpnGuard.statusSnapshot() });
        if (typeof parsed.connected === 'boolean') {
          await store.recordDriveAccountCheck(name, {
            connected: parsed.connected,
            email: parsed.email,
          });
          updatedAccount = store.getPublic(name, { vpnStatusByRegion: vpnGuard.statusSnapshot() });
        }
        sendJson(res, 200, {
          ok: true,
          account: updatedAccount,
          driveCheck: {
            connected: parsed.connected,
            email: parsed.email,
            reply: out.body.reply || null,
          },
        });
      } finally {
        releaseBridgeOp(opToken);
      }
      return true;
    }

    // 4c. POST /api/muse/check-all (Admin or Operator: sequential live usage/limits + Google Drive check)
    if (req.method === 'POST' && normApiPath === '/api/muse/check-all') {
      if (isClientKeyCaller || (!isAdmin && !isOperator)) {
        sendJson(res, 403, { ok: false, error: 'administrator or operator role required for session probe' });
        return true;
      }
      const opToken = await acquireManualBridgeOp('check-all', null, res);
      if (!opToken) {
        if (!res.writableEnded) sendJson(res, 409, buildBridgeBusyBody());
        return true;
      }
      try {
        const allAccounts = store.listPublic();
        const candidates = allAccounts.filter((a) => a.enabled && a.hasSession);
        const results = [];
        for (const acc of candidates) {
          if (activeBridgeOp && activeBridgeOp.token === opToken) {
            activeBridgeOp.account = acc.name;
          }
          const out = await executeProbe(acc.name, { includeUsage: true });
          results.push({
            account: acc.name,
            status: out.status,
            ok: Boolean(out.body?.ok),
            state: out.body?.probe?.state || out.body?.account?.state || null,
            error: out.body?.error || null,
            usage: out.body?.probe?.usage || null,
            googleDriveConnected: out.body?.probe?.googleDriveConnected ?? null,
          });
        }
        const succeeded = results.filter((r) => r.ok).length;
        sendJson(res, 200, {
          ok: candidates.length === 0 || succeeded > 0,
          total: candidates.length,
          succeeded,
          failed: results.length - succeeded,
          results,
        });
      } finally {
        releaseBridgeOp(opToken);
      }
      return true;
    }

    // 4d. POST /api/muse/accounts/:name/renew & POST /api/muse/renew-expired (Admin or Operator: server-side OTP session renewal)
    const renewNamedMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/renew$/);
    if (req.method === 'POST' && renewNamedMatch) {
      if (isClientKeyCaller || (!isAdmin && !isOperator)) {
        sendJson(res, 403, { ok: false, error: 'administrator or operator role required for session renewal' });
        return true;
      }
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(renewNamedMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      const opToken = await acquireManualBridgeOp('renew', name, res);
      if (!opToken) {
        if (!res.writableEnded) sendJson(res, 409, buildBridgeBusyBody());
        return true;
      }
      try {
        const out = await executeRenew(name, { isPeriodic: false });
        if (out.body?.ok) renewCooldowns.delete(name);
        else renewCooldowns.set(name, now() + getMuseRenewCooldownMs(out.body?.error));
        sendJson(res, out.status, out.body);
      } finally {
        releaseBridgeOp(opToken);
      }
      return true;
    }

    if (req.method === 'POST' && normApiPath === '/api/muse/renew-expired') {
      if (isClientKeyCaller || (!isAdmin && !isOperator)) {
        sendJson(res, 403, { ok: false, error: 'administrator or operator role required for session renewal' });
        return true;
      }
      let body = {};
      try {
        body = await parseJsonObject(req, 4 * 1024);
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'invalid request body' });
        return true;
      }
      const runAsync = body.async === true;
      const opToken = await acquireManualBridgeOp('renew-expired', null, res);
      if (!opToken) {
        if (!res.writableEnded) sendJson(res, 409, buildBridgeBusyBody());
        return true;
      }

      const vpnMap = await vpnGuard.probeAllRegions().catch(() => vpnGuard.statusSnapshot());
      const allPublic = store.listPublic({ vpnStatusByRegion: vpnMap });
      const targets = selectMuseAutoRenewTargets(allPublic, {
        nowMs: now(),
        cooldownUntilByAccount: renewCooldowns,
        ignoreCooldown: true,
      });

      const runBatch = async () => {
        const results = [];
        try {
          for (const acc of targets) {
            if (activeBridgeOp && activeBridgeOp.token === opToken) {
              activeBridgeOp.account = acc.name;
            }
            const out = await executeRenew(acc.name, { isPeriodic: false });
            const ok = Boolean(out.body?.ok);
            if (ok) renewCooldowns.delete(acc.name);
            else renewCooldowns.set(acc.name, now() + getMuseRenewCooldownMs(out.body?.error));
            results.push({
              account: acc.name,
              status: out.status,
              ok,
              state: out.body?.state || out.body?.account?.state || null,
              error: out.body?.error || null,
              detail: out.body?.detail || null,
            });
          }
          return results;
        } finally {
          releaseBridgeOp(opToken);
        }
      };

      if (runAsync) {
        if (targets.length === 0) {
          releaseBridgeOp(opToken);
          sendJson(res, 200, { ok: true, started: false, async: true, total: 0, renewed: 0, failed: 0, results: [] });
          return true;
        }
        if (activeBridgeOp && activeBridgeOp.token === opToken) {
          activeBridgeOp.account = targets[0].name;
        }
        sendJson(res, 202, {
          ok: true,
          started: true,
          async: true,
          total: targets.length,
        });
        runBatch().catch(() => {});
        return true;
      }

      const results = await runBatch();
      const renewed = results.filter((r) => r.ok).length;
      sendJson(res, 200, {
        ok: true,
        started: targets.length > 0,
        total: targets.length,
        renewed,
        failed: results.length - renewed,
        results,
      });
      return true;
    }

    // 5. POST /api/muse/accounts/:name/send
    const sendNamedMatch = normApiPath.match(/^\/api\/muse\/accounts\/([^/]+)\/send$/);
    if (req.method === 'POST' && sendNamedMatch) {
      let name;
      try {
        name = normalizeMuseAccountName(decodeURIComponent(sendNamedMatch[1]));
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid account name' });
        return true;
      }
      let body;
      try {
        body = await parseJsonObject(req, maxPromptBytes + 4096);
      } catch (err) {
        const tooLarge = err?.message === 'body too large';
        sendJson(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'prompt payload too large' : err.message });
        return true;
      }
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) {
        sendJson(res, 400, { ok: false, error: 'prompt must be a non-empty string' });
        return true;
      }
      if (Buffer.byteLength(prompt, 'utf8') > maxPromptBytes) {
        sendJson(res, 413, { ok: false, error: `prompt exceeds maximum size (${maxPromptBytes} bytes)` });
        return true;
      }
      let timeoutMs;
      let replyWaitMs;
      try {
        timeoutMs = parseOptionalTimeoutMs(body.timeoutMs);
        replyWaitMs = parseOptionalReplyWaitMs(body.replyWaitMs);
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err.message });
        return true;
      }
      const out = await executeSend(name, {
        prompt,
        threadId: typeof body.threadId === 'string' ? body.threadId.trim() : null,
        timeoutMs,
        replyWaitMs,
      });
      sendJson(res, out.status, out.body, out.headers);
      return true;
    }

    // 6. POST /api/muse/send (auto-select least-loaded healthy account with live US VPN)
    if (req.method === 'POST' && normApiPath === '/api/muse/send') {
      let body;
      try {
        body = await parseJsonObject(req, maxPromptBytes + 4096);
      } catch (err) {
        const tooLarge = err?.message === 'body too large';
        sendJson(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'prompt payload too large' : err.message });
        return true;
      }
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) {
        sendJson(res, 400, { ok: false, error: 'prompt must be a non-empty string' });
        return true;
      }
      if (Buffer.byteLength(prompt, 'utf8') > maxPromptBytes) {
        sendJson(res, 413, { ok: false, error: `prompt exceeds maximum size (${maxPromptBytes} bytes)` });
        return true;
      }
      let timeoutMs;
      let replyWaitMs;
      try {
        timeoutMs = parseOptionalTimeoutMs(body.timeoutMs);
        replyWaitMs = parseOptionalReplyWaitMs(body.replyWaitMs);
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err.message });
        return true;
      }
      const vpnMap = await vpnGuard.probeAllRegions();
      const anyUsHealthy = Object.values(vpnMap).some((r) => r && r.ok && (r.mode === 'direct' || r.country === (r.requiredCountry || 'US')));
      if (!anyUsHealthy) {
        sendJson(res, 503, { ok: false, error: MUSE_US_VPN_ERROR_CODE, reason: 'no_healthy_us_vpn_region' });
        return true;
      }
      const chosen = store.selectHealthyAccount({ vpnStatusByRegion: vpnMap });
      if (!chosen) {
        sendJson(res, 503, { ok: false, error: 'muse_pool_exhausted', reason: 'no_healthy_muse_accounts' });
        return true;
      }
      // Reserve inflight synchronously right after selection so concurrent /api/muse/send calls spread across accounts
      store.beginInflight(chosen.name);
      const out = await executeSend(chosen.name, {
        prompt,
        threadId: typeof body.threadId === 'string' ? body.threadId.trim() : null,
        timeoutMs,
        replyWaitMs,
        inflightReserved: true,
      });
      sendJson(res, out.status, out.body, out.headers);
      return true;
    }

    // 7. POST /api/muse/broadcast (staggered region-interleaved delivery to all healthy accounts)
    if (req.method === 'POST' && normApiPath === '/api/muse/broadcast') {
      let body;
      try {
        body = await parseJsonObject(req, maxPromptBytes + 4096);
      } catch (err) {
        const tooLarge = err?.message === 'body too large';
        sendJson(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'prompt payload too large' : err.message });
        return true;
      }
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) {
        sendJson(res, 400, { ok: false, error: 'prompt must be a non-empty string' });
        return true;
      }
      if (Buffer.byteLength(prompt, 'utf8') > maxPromptBytes) {
        sendJson(res, 413, { ok: false, error: `prompt exceeds maximum size (${maxPromptBytes} bytes)` });
        return true;
      }

      const vpnMap = await vpnGuard.probeAllRegions();
      const anyUsHealthy = Object.values(vpnMap).some((r) => r && r.ok && (r.mode === 'direct' || r.country === (r.requiredCountry || 'US')));
      if (!anyUsHealthy) {
        sendJson(res, 503, { ok: false, error: MUSE_US_VPN_ERROR_CODE, reason: 'no_healthy_us_vpn_region' });
        return true;
      }
      const targets = store.planBroadcastOrder({ vpnStatusByRegion: vpnMap });
      if (targets.length === 0) {
        sendJson(res, 503, { ok: false, error: 'muse_pool_exhausted', reason: 'no_healthy_muse_accounts' });
        return true;
      }

      const defaultRange = Array.isArray(cfg?.broadcastDelayRangeMs) ? cfg.broadcastDelayRangeMs : [15_000, 30_000];
      const minDelayMs = Number.isInteger(body.minDelayMs) && body.minDelayMs >= 0
        ? Math.min(body.minDelayMs, 300_000)
        : defaultRange[0];
      const maxDelayMs = Number.isInteger(body.maxDelayMs) && body.maxDelayMs >= minDelayMs
        ? Math.min(body.maxDelayMs, 300_000)
        : Math.max(minDelayMs, defaultRange[1]);

      const results = [];
      for (let i = 0; i < targets.length; i++) {
        if (i > 0 && maxDelayMs > 0) {
          const jitter = minDelayMs + Math.floor(Math.random() * (maxDelayMs - minDelayMs + 1));
          if (jitter > 0) await sleep(jitter);
        }
        const target = targets[i];
        const out = await executeSend(target.name, { prompt });
        results.push({
          account: target.name,
          vpnRegion: target.vpnRegion,
          status: out.status,
          ok: Boolean(out.body?.ok),
          error: out.body?.error || null,
          egressIp: out.body?.egressIp || null,
        });
      }
      const succeeded = results.filter((r) => r.ok).length;
      sendJson(res, 200, {
        ok: succeeded > 0,
        total: results.length,
        succeeded,
        failed: results.length - succeeded,
        results,
      });
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'unknown muse endpoint' });
    return true;
  }

  handleMuseControl.hasActiveLoginSession = () => {
    pruneExpiredLoginSessions();
    return loginSessions.size > 0;
  };
  handleMuseControl.isBridgeBusy = () => Boolean(activeBridgeOp || manualPriorityWaiter);
  handleMuseControl.probeAccount = async (name, opts = {}) => {
    if (opts && opts.isPeriodic) {
      const opToken = acquireBridgeOp('periodic-check', name, 'periodic');
      if (!opToken) {
        return { status: 409, body: buildBridgeBusyBody() };
      }
      try {
        return await executeProbe(name, opts);
      } finally {
        releaseBridgeOp(opToken);
      }
    }
    return executeProbe(name, opts);
  };

  handleMuseControl.renewAccount = async (name, opts = {}) => {
    if (opts && opts.isPeriodic) {
      const opToken = acquireBridgeOp('auto-renew', name, 'periodic');
      if (!opToken) {
        return { status: 409, body: buildBridgeBusyBody() };
      }
      try {
        return await executeRenew(name, opts);
      } finally {
        releaseBridgeOp(opToken);
      }
    }
    return executeRenew(name, opts);
  };

  let periodicProbeRunning = false;
  const regularChecks = new Map();
  const resetRetries = new Map();
  /** @type {Map<string, number>} */
  const renewCooldowns = new Map();
  const resetRetryMs = 5 * 60_000;

  handleMuseControl.runPeriodicUsageProbe = async () => {
    const canProbe = () => getMuseConfig()?.enabled
      && !handleMuseControl.hasActiveLoginSession()
      && !handleMuseControl.isBridgeBusy();
    if (periodicProbeRunning || !canProbe()) return;
    periodicProbeRunning = true;
    try {
      const startedAt = now();
      const intervalMs = getMuseConfig().periodicCheckIntervalMs || 1_800_000;
      const vpnSnapshot = getMuseVpnGuard()?.statusSnapshot?.() || null;
      const allAccounts = getMuseStore().listPublic({ vpnStatusByRegion: vpnSnapshot });
      const allKnownNames = new Set(allAccounts.map((acc) => acc.name));
      for (const name of renewCooldowns.keys()) {
        if (!allKnownNames.has(name)) renewCooldowns.delete(name);
      }

      // 1. Proactive 24/7 server-side session & `hatch_vml` VM token auto-renewal
      if (getMuseConfig()?.transport !== 'http-api' && typeof getMuseTransport()?.renewSession === 'function') {
        const renewTargets = selectMuseAutoRenewTargets(allAccounts, {
          nowMs: startedAt,
          cooldownUntilByAccount: renewCooldowns,
          ignoreCooldown: false,
        });
        for (const acc of renewTargets) {
          if (!canProbe()) break;
          if (acc.activeInflight || (renewCooldowns.get(acc.name) || 0) > now()) continue;
          const out = await handleMuseControl.renewAccount(acc.name, { isPeriodic: true }).catch(() => null);
          if (out?.status === 409 && out?.body?.error === 'muse_bridge_busy') break;
          if (out?.body?.ok) {
            renewCooldowns.delete(acc.name);
            regularChecks.set(acc.name, now());
          } else {
            renewCooldowns.set(acc.name, now() + getMuseRenewCooldownMs(out?.body?.error));
          }
        }
      }

      // 2. Periodic quota reset & usage probes
      const accounts = getMuseStore().listPublic({ vpnStatusByRegion: vpnSnapshot }).filter((acc) => acc.enabled && acc.hasSession);
      const activeNames = new Set(accounts.map((acc) => acc.name));
      const due = new Set(accounts.filter((acc) => acc.transport !== 'http-api'
        && getMuseResetTime(acc) <= startedAt).map((acc) => acc.name));
      for (const name of resetRetries.keys()) {
        if (!due.has(name)) resetRetries.delete(name);
      }
      for (const name of regularChecks.keys()) {
        if (!activeNames.has(name)) regularChecks.delete(name);
      }
      const targets = [
        ...accounts.filter((acc) => due.has(acc.name))
          .sort((a, b) => (resetRetries.get(a.name) || 0) - (resetRetries.get(b.name) || 0)),
        ...accounts.filter((acc) => !due.has(acc.name)
          && startedAt - (regularChecks.get(acc.name) ?? -Infinity) >= intervalMs),
      ];
      for (const acc of targets) {
        if (!canProbe()) break;
        if (acc.activeInflight || (resetRetries.get(acc.name) ?? -Infinity) > now()) continue;
        const result = await handleMuseControl.probeAccount(acc.name, { isPeriodic: true }).catch(() => null);
        regularChecks.set(acc.name, now());
        if (due.has(acc.name)) {
          const needsLogin = result?.body?.probe?.state === 'login_required';
          resetRetries.set(acc.name, now() + (needsLogin ? intervalMs : resetRetryMs));
        }
      }
    } finally {
      periodicProbeRunning = false;
    }
  };
  return handleMuseControl;
}
