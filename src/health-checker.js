// Intelligent background fleet health checker.
//
// Automatically and periodically checks account availability with strict
// token-preservation heuristics:
// 1. Zero-cost pass: Skips accounts that handled real traffic or succeeded recently.
// 2. Cooldown-aware: Skips accounts currently in a 429 / 5h quota hold until reset.
// 3. Error backoff: Avoids hammering accounts with 403 org block or 400 SMS gates.
// 4. Micro-ping: When probing is needed, uses max_tokens: 1 and the cheapest model
//    (Haiku for Anthropic, GPT-5 Sol for Codex). OAuth Responses does not
//    guarantee a one-token generation; its deadline bounds probe duration.

import { upstreamFetch } from './upstream-fetch.js';
import { accountAllowsClient } from './account-access.js';
import { providerOf, applyAuthHeaders, upstreamFor, resolveHealthCheckModel, validateByokUpstreamUrl } from './provider.js';
import { isCursorGrokSession } from './grok-auth.js';
import { fetchBackendQuota, hasBackendQuota, isBackendQuotaExhausted } from './backend-quota.js';
import { scrubStringSecrets } from './backup-export.js';
import { isOAuthEntitlementDenied } from './upstream-errors.js';
import { createConnectLookup } from './vault-1password.js';

export const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_TRAFFIC_GRACE_PERIOD_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_ERROR_BACKOFF_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_RECOVERY_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes (only checks errored accounts)
export const MAX_RECOVERY_HISTORY = 50;
const RECOVERY_BACKOFF_STEPS_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
const DEFAULT_CODEX_OVERLOAD_RETRY_DELAY_MS = 1200;

/**
 * Parse a Codex OAuth SSE health-check response and preserve the upstream
 * error code/message instead of collapsing every failure into a generic error.
 */
export function parseCodexHealthSse(rawText) {
  let completed = false;
  let tokensUsed = 0;
  let failure = null;
  for (const line of String(rawText || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const dataStr = trimmed.slice(5).trim();
    if (dataStr === '[DONE]') continue;
    let item;
    try {
      item = JSON.parse(dataStr);
    } catch {
      continue;
    }
    if (item.type === 'response.completed') {
      completed = true;
    }
    const u = item.usage || item.response?.usage;
    if (u) {
      tokensUsed = (u.input_tokens || u.prompt_tokens || 1) + (u.output_tokens || u.completion_tokens || 1);
    }
    if (item.type === 'response.failed' || item.type === 'error' || item.response?.error) {
      const errObj = item.type === 'response.failed'
        ? (item.response?.error || {})
        : (item.error || item.response?.error || item);
      const code = String(errObj.code || errObj.type || item.type || 'upstream_error').trim();
      const message = String(errObj.message || errObj.detail || 'Upstream response failed').trim();
      const lowerCode = code.toLowerCase();
      const lowerMsg = message.toLowerCase();
      const resetSec = Number(errObj.resets_in_seconds);
      if (lowerCode.includes('usage_limit') || lowerMsg.includes('usage limit')) {
        failure = {
          kind: 'quota',
          code,
          message,
          resetSeconds: Number.isFinite(resetSec) && resetSec > 0 ? resetSec : null,
        };
      } else if (
        /server_is_overloaded|overloaded|service_unavailable|capacity/.test(lowerCode)
        || /servers? (?:are|is) currently overloaded|model is at capacity|try again later/.test(lowerMsg)
      ) {
        failure = { kind: 'overloaded', code, message, resetSeconds: null };
      } else {
        failure = { kind: 'server_error', code, message, resetSeconds: null };
      }
      break;
    }
    if (item.type === 'response.incomplete') {
      const reason = String(item.response?.incomplete_details?.reason || 'incomplete').trim();
      failure = {
        kind: 'incomplete',
        code: reason,
        message: `Codex response incomplete (${reason})`,
        resetSeconds: null,
      };
      break;
    }
  }
  if (failure) {
    return { ok: false, ...failure, tokensUsed: 0 };
  }
  if (!completed) {
    return {
      ok: false,
      kind: 'server_error',
      code: 'stream_truncated',
      message: 'health check stream ended without response.completed',
      resetSeconds: null,
      tokensUsed: 0,
    };
  }
  return { ok: true, tokensUsed: tokensUsed > 0 ? tokensUsed : 2 };
}

function waitAbortable(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('Aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export class FleetHealthChecker {
  constructor(accountManager, {
    enabled = true,
    intervalMs = DEFAULT_HEALTH_CHECK_INTERVAL_MS,
    trafficGracePeriodMs = DEFAULT_TRAFFIC_GRACE_PERIOD_MS,
    errorBackoffMs = DEFAULT_ERROR_BACKOFF_MS,
    recoveryIntervalMs = DEFAULT_RECOVERY_INTERVAL_MS,
    configuredUpstream = null,
    fetchFn = upstreamFetch,
    timeoutMs = 30_000,
    log = console.log,
    staggerMs = 1500,
    overloadRetryDelayMs = DEFAULT_CODEX_OVERLOAD_RETRY_DELAY_MS,
  } = {}) {
    this.am = accountManager;
    this.enabled = enabled;
    this.intervalMs = intervalMs;
    this.trafficGracePeriodMs = trafficGracePeriodMs;
    this.errorBackoffMs = errorBackoffMs;
    this.recoveryIntervalMs = recoveryIntervalMs;
    this.configuredUpstream = configuredUpstream;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
    this.controllers = new Set();
    this.generation = 0;
    this.log = log;
    this.staggerMs = staggerMs;
    this.overloadRetryDelayMs = overloadRetryDelayMs;

    this.timer = null;
    this.recoveryTimer = null;
    this._running = false;
    this.lastRunStartedAt = null;
    this.lastRunFinishedAt = null;
    this.nextRunAt = null;
    this.lastSummary = null;
    this.lastRecoverySummary = null;
    this.recoveryStats = {
      attempts: 0,
      recovered: 0,
      failed: 0,
      deadRefreshTokens: 0,
      lastRecoveredAt: null,
      lastFailureAt: null,
    };
    this.recoveryHistory = [];
  }

  start() {
    if (!this.enabled || this.intervalMs <= 0) return;
    this.reschedule({ enabled: true, intervalMs: this.intervalMs });
  }

  stop() {
    this.generation++;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    for (const controller of this.controllers) controller.abort(new Error('health check stopped'));
    this.nextRunAt = null;
  }

  reschedule({
    enabled = this.enabled,
    intervalMs = this.intervalMs,
    trafficGracePeriodMs = this.trafficGracePeriodMs,
    errorBackoffMs = this.errorBackoffMs,
    recoveryIntervalMs = this.recoveryIntervalMs,
  } = {}) {
    this.stop();
    this.enabled = !!enabled;
    this.intervalMs = Math.max(0, intervalMs);
    this.trafficGracePeriodMs = Math.max(0, trafficGracePeriodMs);
    this.errorBackoffMs = Math.max(0, errorBackoffMs);
    this.recoveryIntervalMs = Math.max(0, recoveryIntervalMs);

    if (this.enabled && this.intervalMs > 0) {
      this.nextRunAt = Date.now() + this.intervalMs;
      this.timer = setInterval(() => {
        this.runCheckCycle().catch(err => {
          this.log(`[HealthCheck] Unhandled cycle error: ${err.message}`);
        });
      }, this.intervalMs);
      this.timer.unref?.();
      if (this.recoveryIntervalMs > 0 && this.recoveryIntervalMs < this.intervalMs) {
        this.recoveryTimer = setInterval(() => {
          this.runRecoveryCycle().catch(err => {
            this.log(`[HealthCheck] Unhandled recovery cycle error: ${err.message}`);
          });
        }, this.recoveryIntervalMs);
        this.recoveryTimer.unref?.();
      }
      this.log(`[HealthCheck] Auto health-check active (every ${Math.round(this.intervalMs / 1000)}s, grace period ${Math.round(this.trafficGracePeriodMs / 1000)}s)`);
    } else {
      this.log('[HealthCheck] Auto health-check disabled');
    }
  }

  /**
   * Returns true if the account currently has an unresolved error state newer than its
   * last recorded success, meaning it needs active recovery rather than a traffic grace skip.
   */
  isAccountErrored(account) {
    if (!account || account.disabled) return false;
    const recentSuccess = Math.max(
      account.lastSuccess || 0,
      (account.lastTest?.ok ? account.lastTest.timestamp : 0)
    );
    return Boolean(
      account.status === 'error'
      || account.status === 'auth'
      || (account.lastError && (account.lastError.timestamp || 0) >= recentSuccess)
      || (account.lastTest && account.lastTest.ok === false && (account.lastTest.timestamp || 0) >= recentSuccess)
    );
  }

  _recordRecoveryFailure(account, now = Date.now()) {
    const failures = Math.min(RECOVERY_BACKOFF_STEPS_MS.length, (account._recoveryFailures || 0) + 1);
    account._recoveryFailures = failures;
    const step = RECOVERY_BACKOFF_STEPS_MS[failures - 1];
    const cap = this.errorBackoffMs > 0 ? this.errorBackoffMs : step;
    account._recoveryBackoffUntil = now + Math.min(step, cap);
  }

  _clearRecoveryBackoff(account) {
    account._recoveryFailures = 0;
    account._recoveryBackoffUntil = null;
  }

  _hasDeadRefreshToken(account) {
    return Boolean(
      account
      && account.type === 'oauth'
      && account._deadRefreshToken
      && account._deadRefreshToken === account.refreshToken
    );
  }

  _recordRecoveryEvent({
    account,
    provider = 'anthropic',
    source = 'recovery-cycle',
    outcome = 'failed',
    status = null,
    reason = null,
    durationMs = null,
    error = null,
    timestamp = Date.now(),
  } = {}) {
    if (!account) return null;
    const normalizedOutcome =
      outcome === 'recovered' || outcome === 'dead_refresh_token' ? outcome : 'failed';

    this.recoveryStats.attempts += 1;
    if (normalizedOutcome === 'recovered') {
      this.recoveryStats.recovered += 1;
      this.recoveryStats.lastRecoveredAt = timestamp;
    } else {
      this.recoveryStats.failed += 1;
      this.recoveryStats.lastFailureAt = timestamp;
      if (normalizedOutcome === 'dead_refresh_token') {
        this.recoveryStats.deadRefreshTokens += 1;
      }
    }

    const entry = {
      timestamp,
      account: String(account),
      provider: String(provider || 'anthropic'),
      source: String(source || 'recovery-cycle'),
      outcome: normalizedOutcome,
      status: status != null ? Number(status) : null,
      reason: reason ? String(reason).slice(0, 64) : null,
      durationMs: durationMs != null && Number.isFinite(durationMs) ? Math.round(durationMs) : null,
      error: error ? scrubStringSecrets(String(error)).slice(0, 240) : null,
    };
    this.recoveryHistory.unshift(entry);
    if (this.recoveryHistory.length > MAX_RECOVERY_HISTORY) {
      this.recoveryHistory.length = MAX_RECOVERY_HISTORY;
    }
    return entry;
  }

  /**
   * Allows live proxy paths (e.g. 401 forced token refresh) to record
   * self-healing events into the same bounded audit log and counters.
   */
  recordExternalRecovery(event) {
    if (!event || !event.account) return null;
    return this._recordRecoveryEvent({
      ...event,
      source: event.source || 'token-refresh-401',
    });
  }

  /**
   * Evaluates whether an account needs an active probe or can be skipped safely (0 tokens).
   * @param {object} account
   * @param {number} [now]
   * @returns {{ shouldProbe: boolean, reason: string, details?: any }}
   */
  evaluateAccount(account, now = Date.now()) {
    if (!account) return { shouldProbe: false, reason: 'missing_account' };
    if (!accountAllowsClient(account, null)) return { shouldProbe: false, reason: 'restricted_account' };

    // 1. Operator disabled accounts are never probed
    if (account.disabled) {
      return { shouldProbe: false, reason: 'disabled' };
    }

    // 1b. Refresh token already rejected upstream (invalid_grant) -> cannot recover until re-login
    if (account.type === 'oauth' && account._deadRefreshToken && account._deadRefreshToken === account.refreshToken) {
      return { shouldProbe: false, reason: 'dead_refresh_token' };
    }

    // 2. Real user traffic or successful check within grace period -> Proven Alive (0 tokens),
    //    unless a newer error arrived after that success and needs active recovery.
    const recentActivity = Math.max(
      account.lastSuccess || 0,
      account.usage?.lastUsed || 0,
      (account.lastTest?.ok ? account.lastTest.timestamp : 0)
    );
    if (!this.isAccountErrored(account) && recentActivity > 0 && (now - recentActivity) < this.trafficGracePeriodMs) {
      return {
        shouldProbe: false,
        reason: 'recent_traffic',
        lastActivityAgoMs: now - recentActivity
      };
    }

    // 2b. OAuth zero-token usage probe (Codex wham/usage, Anthropic /api/oauth/usage,
    //     Grok billing) succeeded recently and account has no active error -> skip
    //     active micro-ping to preserve tokens and avoid spurious overload noise.
    const lastUsageOkAt = Math.max(account._lastUsageProbeOkAt || 0, account._lastCodexUsageOkAt || 0);
    if (
      !this.isAccountErrored(account)
      && account.type === 'oauth'
      && !account.upstream
      && lastUsageOkAt > 0
      && (now - lastUsageOkAt) < this.trafficGracePeriodMs
    ) {
      return {
        shouldProbe: false,
        reason: 'recent_usage_probe',
        lastUsageProbeAgoMs: now - lastUsageOkAt,
      };
    }

    // 2c. Third-party backend account with confirmed exhausted balance/invalid key ->
    //     skip probing until Prober detects balance restoration.
    if (isBackendQuotaExhausted(account.quota?.backend)) {
      return {
        shouldProbe: false,
        reason: 'backend_quota_exhausted',
      };
    }

    // 3. Known quota hold / rate limit active in future -> Skip until reset time (0 tokens)
    const hasHeadroom = account.status !== 'exhausted'
      && account.quota?.unified5h != null
      && account.quota.unified5h < (this.am?.switchThreshold || 0.98);

    if (account.exhaustedUntil && now < account.exhaustedUntil) {
      return {
        shouldProbe: false,
        reason: 'quota_hold_active',
        resetAt: account.exhaustedUntil
      };
    }
    if (!hasHeadroom && account.quota?.unified5hReset && now < account.quota.unified5hReset) {
      return {
        shouldProbe: false,
        reason: 'quota_hold_active',
        resetAt: account.quota.unified5hReset
      };
    }
    if (account.rateLimitedUntil && now < account.rateLimitedUntil) {
      return {
        shouldProbe: false,
        reason: 'rate_limited',
        resetAt: account.rateLimitedUntil
      };
    }

    // 4. Circuit breaker active -> Wait for circuit breaker cooldown (0 tokens)
    if (account.circuitBreakerUntil && now < account.circuitBreakerUntil) {
      return {
        shouldProbe: false,
        reason: 'circuit_breaker',
        resetAt: account.circuitBreakerUntil
      };
    }

    // 5. Hard error backoff (403 Organization Block or 400 SMS Verification)
    if (account.lastError && (account.lastError.reason === 'entitlement' || account.lastError.reason === 'identity-verification')) {
      const errTime = account.lastError.timestamp || 0;
      if (now - errTime < this.errorBackoffMs) {
        return {
          shouldProbe: false,
          reason: 'error_backoff',
          errorReason: account.lastError.reason,
          backoffRemainingMs: this.errorBackoffMs - (now - errTime)
        };
      }
    }

    // Account is idle or recovering and needs verification
    return { shouldProbe: true, reason: 'needs_probe' };
  }

  /**
   * Executes a minimal 1-token micro-ping against an account.
   * @param {object} account
   * @returns {Promise<{ ok: boolean, status: number, durationMs: number, tokensUsed: number, error?: string }>}
   */
  async probeAccount(account) {
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(new Error('health check deadline exceeded')), this.timeoutMs);
    try {
      return await this._probeAccount(account, controller.signal);
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }

  async _probeGrok(account, signal, startTime) {
    // No short token yet (the mint failed or has not run). Do not send the
    // Cursor login to the proxy, and do not paint the account broken for that.
    if (isCursorGrokSession(account) && (!account._grokMint || account.credential !== account._grokMint.accessToken)) {
      return {
        ok: false,
        status: 0,
        durationMs: Date.now() - startTime,
        tokensUsed: 0,
        error: 'Grok access token is not ready',
      };
    }
    const upstreamUrl = `${upstreamFor(account)}/v1/models`;
    const reqHeaders = { accept: 'application/json' };
    const sendGrokProbe = () => this.fetchFn(upstreamUrl, {
      method: 'GET',
      signal,
      redirect: 'manual',
      headers: reqHeaders,
    });
    const sentCredential = account.credential;
    applyAuthHeaders(reqHeaders, account);
    let res = await sendGrokProbe();

    // 401 with an OAuth session/refresh token: force re-mint/refresh and retry once.
    let recoveredFrom401 = false;
    if (res.status === 401 && account.type === 'oauth' && (account.refreshToken || isCursorGrokSession(account))) {
      try {
        await this.am.ensureTokenFresh(account.index, true);
      } catch { /* handled by retry check below */ }
      if (account.credential && account.credential !== sentCredential) {
        await res.body?.cancel?.().catch(() => {});
        signal.throwIfAborted();
        applyAuthHeaders(reqHeaders, account);
        res = await sendGrokProbe();
        if (res.ok) recoveredFrom401 = true;
      }
    }

    // Retry once on transient 503/529 overload before reporting an error.
    if ((res.status === 503 || res.status === 529) && !signal.aborted) {
      await res.body?.cancel?.().catch(() => {});
      await waitAbortable(this.overloadRetryDelayMs, signal);
      res = await sendGrokProbe();
    }

    const durationMs = Date.now() - startTime;
    await res.body?.cancel?.().catch(() => {});
    if (res.ok) {
      signal.throwIfAborted();
      this.am.clearRateLimited?.(account.index);
      this.am.recordAccountSuccess?.(account);
      this._clearRecoveryBackoff(account);
      account.lastTest = {
        ok: true,
        status: res.status,
        durationMs,
        timestamp: Date.now(),
        source: 'auto-health-check',
      };
      if (recoveredFrom401) {
        this._recordRecoveryEvent({
          account: account.name,
          provider: 'grok',
          source: 'token-refresh-401',
          outcome: 'recovered',
          status: res.status,
          reason: 'token_refreshed',
          durationMs,
        });
      }
      return { ok: true, status: res.status, durationMs, tokensUsed: 0, recoveredFrom401 };
    }
    const isOverloaded = res.status === 503 || res.status === 529;
    const reason = isOverloaded
      ? 'overloaded'
      : (res.status === 401 || res.status === 403 ? 'auth' : (res.status >= 500 ? 'server_error' : 'error'));
    const errorMsg = isOverloaded
      ? `Grok upstream overloaded (${res.status})`
      : `Grok health check failed (${res.status})`;
    this._recordRecoveryFailure(account);
    if (res.status >= 500 && !isOverloaded) {
      this.am.recordAccountFailure?.(account);
    }
    if (!isOverloaded) {
      account.lastError = {
        reason,
        status: res.status,
        error: errorMsg,
        timestamp: Date.now(),
      };
    }
    account.lastTest = {
      ok: false,
      status: res.status,
      reason,
      error: errorMsg,
      timestamp: Date.now(),
      source: 'auto-health-check',
    };
    return {
      ok: false,
      status: res.status,
      durationMs,
      tokensUsed: 0,
      error: errorMsg,
      reason,
      deadRefreshToken: this._hasDeadRefreshToken(account),
    };
  }

  async _probeAccount(account, signal) {
    const provider = providerOf(account);
    const startTime = Date.now();
    if (!accountAllowsClient(account, null)) {
      return { ok: false, status: 403, durationMs: 0, tokensUsed: 0, error: 'restricted_account' };
    }
    let tokensUsed = 0;

    try {
      if (account.type === 'oauth' && (account.refreshToken || isCursorGrokSession(account))) {
        await this.am.ensureTokenFresh(account.index);
      }
    } catch (err) {
      const durationMs = Date.now() - startTime;
      const errorMsg = `OAuth token refresh failed: ${err.message}`;
      this._recordRecoveryFailure(account);
      account.lastError = {
        reason: 'auth',
        status: 401,
        error: errorMsg,
        timestamp: Date.now()
      };
      account.lastTest = {
        ok: false,
        status: 401,
        reason: 'auth',
        error: errorMsg,
        timestamp: Date.now(),
        source: 'auto-health-check'
      };
      return { ok: false, status: 401, durationMs, tokensUsed: 0, error: errorMsg };
    }

    try {
      signal.throwIfAborted();
      if (!accountAllowsClient(account, null)) {
        return { ok: false, status: 403, durationMs: Date.now() - startTime, tokensUsed: 0, error: 'restricted_account' };
      }
      let pinnedLookup = null;
      if (account.upstream) {
        const rawUp = String(account.upstream).trim();
        const isLegacyLoopback = !account.preset &&
          /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawUp);
        const safeBase = validateByokUpstreamUrl(rawUp, {
          allowPrivateUpstream: Boolean(account.allowPrivateUpstream) || isLegacyLoopback,
        });
        const parsedCustom = new URL(safeBase);
        pinnedLookup = createConnectLookup({
          allowPrivateConnect: Boolean(account.allowPrivateUpstream) || isLegacyLoopback,
          protocol: parsedCustom.protocol,
        });
      }
      if (provider === 'grok') return await this._probeGrok(account, signal, startTime);
      if (provider === 'anthropic') {
        const upstreamUrl = `${upstreamFor(account, this.configuredUpstream)}/v1/messages`;
        const model = resolveHealthCheckModel(account, 'claude-haiku-4-5-20251001');
        const payload = {
          model,
          max_tokens: 1,
          ...(account.type === 'oauth' || !account.upstream
            ? {
                system: [
                  {
                    type: 'text',
                    text: 'x-anthropic-billing-header: cc_version=2.1.280.80a; cc_entrypoint=sdk-cli;'
                  }
                ],
              }
            : {}),
          messages: [{ role: 'user', content: '1' }]
        };
        const reqHeaders = {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'claude-code-20250219,interleaved-thinking-2025-05-14,thinking-token-count-2026-05-13,context-management-2025-06-27,prompt-caching-scope-2026-01-05,mid-conversation-system-2026-04-07,advisor-tool-2026-03-01,effort-2025-11-24,afk-mode-2026-01-31',
          'user-agent': 'claude-cli/2.1.280 (external, sdk-cli)',
          'x-app': 'cli',
          'accept': 'application/json'
        };
        const sendAnthropicProbe = () => this.fetchFn(upstreamUrl, {
          method: 'POST',
          signal,
          redirect: 'manual',
          ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
          headers: reqHeaders,
          body: JSON.stringify(payload)
        });
        const sentCredential = account.credential;
        applyAuthHeaders(reqHeaders, account);

        let res = await sendAnthropicProbe();

        // 401 with an OAuth refresh token: force-refresh and retry once to auto-recover stale access tokens.
        let recoveredFrom401 = false;
        if (res.status === 401 && account.type === 'oauth' && account.refreshToken) {
          try {
            await this.am.ensureTokenFresh(account.index, true);
          } catch { /* handled by retry check below */ }
          if (account.credential && account.credential !== sentCredential) {
            await res.body?.cancel?.().catch(() => {});
            signal.throwIfAborted();
            applyAuthHeaders(reqHeaders, account);
            res = await sendAnthropicProbe();
            if (res.ok) recoveredFrom401 = true;
          }
        }

        // Retry once on transient 529/503 overload before painting an account unhealthy.
        if ((res.status === 529 || res.status === 503) && !signal.aborted) {
          await res.body?.cancel?.().catch(() => {});
          await waitAbortable(this.overloadRetryDelayMs, signal);
          res = await sendAnthropicProbe();
        }

        const durationMs = Date.now() - startTime;
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          tokensUsed = (data.usage?.input_tokens || 1) + (data.usage?.output_tokens || 1);
          signal.throwIfAborted();
          this.am.clearRateLimited(account.index);
          this.am.recordAccountSuccess(account);
          this._clearRecoveryBackoff(account);
          account.lastTest = {
            ok: true,
            durationMs,
            model,
            tokensUsed,
            timestamp: Date.now(),
            source: 'auto-health-check'
          };
          if (hasBackendQuota(account)) {
            const bq = await fetchBackendQuota(account, { fetchImpl: this.fetchFn, timeoutMs: 8000 }).catch(() => null);
            if (bq && !bq.error) this.am.applyBackendQuota(account.index, bq);
          }
          if (recoveredFrom401) {
            this._recordRecoveryEvent({
              account: account.name,
              provider,
              source: 'token-refresh-401',
              outcome: 'recovered',
              status: 200,
              reason: 'token_refreshed',
              durationMs,
            });
          }
          return { ok: true, status: 200, durationMs, tokensUsed, recoveredFrom401 };
        } else {
          const durationMs = Date.now() - startTime;
          let errorMsg = `HTTP ${res.status}`;
          let errorReason = 'http_' + res.status;
          let errData = null;
          try {
            errData = await res.json();
            errorMsg = errData.error?.message || errData.message || JSON.stringify(errData);
          } catch {
            errorMsg = await res.text().catch(() => errorMsg);
          }

          const rateLimitHeaders = {};
          if (res.headers?.entries) {
            for (const [key, value] of res.headers.entries()) {
              const k = key.toLowerCase();
              if (k.startsWith('anthropic-ratelimit-') || k === 'retry-after') {
                rateLimitHeaders[k] = value;
              }
            }
          }
          this.am.updateQuota(account.index, rateLimitHeaders);

          if (res.status === 429) {
            errorReason = 'rate-limit';
            const generalRejected = rateLimitHeaders['anthropic-ratelimit-unified-5h-status'] === 'rejected'
              || rateLimitHeaders['anthropic-ratelimit-unified-7d-status'] === 'rejected';

            let hold = 60;
            const retryAfterHeader = res.headers?.get ? res.headers.get('retry-after') : null;
            const parsedRetryAfter = parseInt(retryAfterHeader, 10);

            if (generalRejected) {
              const resetTime = account?.quota?.unified5hReset || account?.quota?.unified7dReset;
              if (resetTime && resetTime > Date.now()) {
                hold = Math.ceil((resetTime - Date.now()) / 1000);
              } else {
                hold = 3600;
              }
              hold = Math.min(Math.max(hold, 60), 86400);
              this.am.markRateLimited(account.index, hold);
              const resetTimeStr = resetTime ? new Date(resetTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
              errorMsg = `Limit zapytań (Quota 100% / rejected) osiągnięty w Anthropic dla konta "${account.name}". Reset ok. ${resetTimeStr || 'nieznany'}.`;
            } else {
              if (!Number.isNaN(parsedRetryAfter) && parsedRetryAfter > 0) {
                hold = parsedRetryAfter;
              } else {
                hold = 60;
              }
              hold = Math.min(Math.max(hold, 1), 300);
              this.am.markRateLimited(account.index, hold);
              errorMsg = `Limit zapytań (429 Rate Limit / cooldown ${hold}s) w Anthropic dla konta "${account.name}".`;
            }

            account.lastError = {
              reason: 'rate-limit',
              status: 429,
              error: errorMsg,
              timestamp: Date.now()
            };
          } else if (res.status === 400 && /identity\s*verification/i.test(errorMsg)) {
            errorReason = 'identity-verification';
            this.am.markIdentityVerificationRequired(account.index);
            account.lastError = {
              reason: 'identity-verification',
              status: 400,
              error: `Wymagana weryfikacja tożsamości (400 Identity Verification) na koncie "${account.name}".`,
              timestamp: Date.now()
            };
          } else if (res.status === 401) {
            errorReason = 'auth';
            this._recordRecoveryFailure(account);
            account.lastError = {
              reason: 'auth',
              status: 401,
              error: `Błąd autoryzacji (401): ${errorMsg}`,
              timestamp: Date.now()
            };
          } else if (res.status === 403) {
            // Only a structured OAuth organization-policy denial may arm the
            // OAuth entitlement cooldown. A BYOK/API-key account (or any generic
            // 403 from a custom upstream) is an auth/permission refusal, not an
            // Anthropic OAuth organization block.
            const entitlementDenied = account.type === 'oauth'
              && errData != null
              && isOAuthEntitlementDenied(JSON.stringify(errData));
            if (entitlementDenied) {
              errorReason = 'entitlement';
              this.am.markEntitlementDenied(account.index);
              account.lastError = {
                reason: 'entitlement',
                status: 403,
                error: `Odmowa dostępu OAuth (403 Organization Block) dla organizacji konta "${account.name}".`,
                timestamp: Date.now()
              };
            } else {
              errorReason = account.type === 'oauth' ? 'forbidden-403' : 'auth';
              this._recordRecoveryFailure(account);
              account.lastError = {
                reason: errorReason,
                status: 403,
                error: `Upstream odmówił dostępu (403 Forbidden) dla konta "${account.name}": ${errorMsg}`,
                timestamp: Date.now()
              };
            }
          } else if (res.status === 529 || res.status === 503) {
            errorReason = 'overloaded';
            this._recordRecoveryFailure(account);
            errorMsg = `Anthropic upstream overloaded (${res.status}): ${errorMsg}`;
          } else if (res.status >= 500) {
            errorReason = 'server_error';
            this.am.recordAccountFailure(account);
            this._recordRecoveryFailure(account);
            account.lastError = {
              reason: 'server_error',
              status: res.status,
              error: `Błąd upstream (${res.status}): ${errorMsg}`,
              timestamp: Date.now()
            };
          } else {
            this._recordRecoveryFailure(account);
          }

          account.lastTest = {
            ok: false,
            status: res.status,
            reason: errorReason,
            error: errorMsg,
            timestamp: Date.now(),
            source: 'auto-health-check'
          };
          return {
            ok: false,
            status: res.status,
            durationMs,
            tokensUsed: 0,
            error: errorMsg,
            reason: errorReason,
            deadRefreshToken: this._hasDeadRefreshToken(account),
          };
        }
      } else {
        // Codex / OpenAI
        const isOauth = account.type === 'oauth';
        const upstreamUrl = isOauth
          ? `${upstreamFor(account)}/backend-api/codex/responses`
          : `${upstreamFor(account)}/v1/chat/completions`;
        const model = resolveHealthCheckModel(account, 'gpt-5.6-sol');
        const payload = isOauth
          ? {
              model,
              store: false,
              stream: true,
              reasoning: { effort: 'low' },
              input: [{ role: 'user', content: [{ type: 'input_text', text: '1' }] }]
            }
          : {
              model,
              messages: [{ role: 'user', content: '1' }],
              max_tokens: 1
            };
        const reqHeaders = {
          'content-type': 'application/json',
          'user-agent': 'codex-cli/0.1.0',
          'accept': isOauth ? 'text/event-stream, application/json;q=0.9, */*;q=0.8' : 'application/json'
        };
        const sendCodexProbe = () => this.fetchFn(upstreamUrl, {
          method: 'POST',
          signal,
          redirect: 'manual',
          ...(pinnedLookup ? { lookup: pinnedLookup } : {}),
          headers: reqHeaders,
          body: JSON.stringify(payload)
        });
        const sentCredential = account.credential;
        applyAuthHeaders(reqHeaders, account);

        let res = await sendCodexProbe();

        // 401 with an OAuth refresh token: force-refresh and retry once to auto-recover invalidated access tokens.
        let recoveredFrom401 = false;
        if (res.status === 401 && account.type === 'oauth' && account.refreshToken) {
          try {
            await this.am.ensureTokenFresh(account.index, true);
          } catch { /* handled by retry check below */ }
          if (account.credential && account.credential !== sentCredential) {
            await res.body?.cancel?.().catch(() => {});
            signal.throwIfAborted();
            applyAuthHeaders(reqHeaders, account);
            res = await sendCodexProbe();
            if (res.ok) recoveredFrom401 = true;
          }
        }

        let parsedOauthSse = null;
        if (res.ok && isOauth) {
          parsedOauthSse = parseCodexHealthSse(await res.text());
          // Retry once on transient Codex server_is_overloaded so a momentary backend spike
          // does not paint a healthy account red. If retry returns non-2xx HTTP (e.g. 401/429),
          // fall through to the standard HTTP error handler below.
          if (!parsedOauthSse.ok && parsedOauthSse.kind === 'overloaded' && !signal.aborted) {
            await waitAbortable(this.overloadRetryDelayMs, signal);
            res = await sendCodexProbe();
            if (res.ok) {
              parsedOauthSse = parseCodexHealthSse(await res.text());
            } else {
              parsedOauthSse = null;
            }
          }
        }

        if (res.ok) {
          if (isOauth) {
            const parsed = parsedOauthSse;
            if (!parsed.ok) {
              signal.throwIfAborted();
              const durationMs = Date.now() - startTime;
              if (parsed.kind === 'quota') {
                const resetSec = parsed.resetSeconds || 3600;
                const resetMin = Math.ceil(resetSec / 60);
                account.status = 'exhausted';
                account.exhaustedUntil = Date.now() + resetSec * 1000;
                const errorMsg = `Limit zapytań ChatGPT Plus wyczerpany (100% quota / reset za ok. ${resetMin} min) dla konta "${account.name}".`;
                account.lastError = {
                  reason: 'quota',
                  status: 429,
                  error: errorMsg,
                  timestamp: Date.now(),
                };
                account.lastTest = {
                  ok: false,
                  status: 429,
                  reason: 'quota',
                  error: errorMsg,
                  timestamp: Date.now(),
                  source: 'auto-health-check',
                };
                return {
                  ok: false,
                  status: 429,
                  durationMs,
                  tokensUsed: 0,
                  error: errorMsg,
                  reason: 'quota',
                  deadRefreshToken: this._hasDeadRefreshToken(account),
                };
              }
              if (parsed.kind === 'overloaded') {
                // Transient OpenAI congestion during background probe: back off recovery,
                // keep detailed diagnostics, and do NOT trip the traffic circuit breaker.
                this._recordRecoveryFailure(account);
                const errorMsg = `Codex upstream overloaded (${parsed.code}): ${parsed.message}`;
                account.lastTest = {
                  ok: false,
                  status: 503,
                  reason: 'overloaded',
                  error: errorMsg,
                  timestamp: Date.now(),
                  source: 'auto-health-check',
                };
                return {
                  ok: false,
                  status: 503,
                  durationMs,
                  tokensUsed: 0,
                  error: errorMsg,
                  reason: 'overloaded',
                  deadRefreshToken: this._hasDeadRefreshToken(account),
                };
              }
              this.am.recordAccountFailure(account);
              this._recordRecoveryFailure(account);
              const errorMsg = `Codex generation failed (${parsed.code}): ${parsed.message}`;
              account.lastTest = {
                ok: false,
                status: 502,
                reason: 'server_error',
                error: errorMsg,
                timestamp: Date.now(),
                source: 'auto-health-check',
              };
              return {
                ok: false,
                status: 502,
                durationMs,
                tokensUsed: 0,
                error: errorMsg,
                reason: 'server_error',
                deadRefreshToken: this._hasDeadRefreshToken(account),
              };
            }
            tokensUsed = parsed.tokensUsed;
          } else {
            const data = await res.json().catch(() => ({}));
            tokensUsed = (data.usage?.prompt_tokens || 1) + (data.usage?.completion_tokens || 1);
          }
          const durationMs = Date.now() - startTime;
          signal.throwIfAborted();
          this.am.clearRateLimited(account.index);
          this.am.recordAccountSuccess(account);
          this._clearRecoveryBackoff(account);
          account.lastTest = {
            ok: true,
            durationMs,
            model,
            tokensUsed,
            timestamp: Date.now(),
            source: 'auto-health-check'
          };
          if (hasBackendQuota(account)) {
            const bq = await fetchBackendQuota(account, { fetchImpl: this.fetchFn, timeoutMs: 8000 }).catch(() => null);
            if (bq && !bq.error) this.am.applyBackendQuota(account.index, bq);
          }
          if (recoveredFrom401) {
            this._recordRecoveryEvent({
              account: account.name,
              provider,
              source: 'token-refresh-401',
              outcome: 'recovered',
              status: 200,
              reason: 'token_refreshed',
              durationMs,
            });
          }
          return { ok: true, status: 200, durationMs, tokensUsed, recoveredFrom401 };
        } else {
          const durationMs = Date.now() - startTime;
          let errorMsg = `HTTP ${res.status}`;
          let errorReason = 'http_' + res.status;
          let errData = null;
          try {
            errData = await res.json();
            errorMsg = errData.error?.message || errData.detail || errData.message || JSON.stringify(errData);
          } catch {
            errorMsg = await res.text().catch(() => errorMsg);
          }

          const codexRateLimitHeaders = {};
          if (res.headers?.entries) {
            for (const [key, value] of res.headers.entries()) {
              const k = key.toLowerCase();
              if (k.startsWith('x-codex-') || k === 'retry-after') {
                codexRateLimitHeaders[k] = value;
              }
            }
          }
          this.am.updateQuota(account.index, codexRateLimitHeaders);

          if (res.status === 429) {
            const isUsageLimit = isOauth && (errData?.error?.type === 'usage_limit_reached' || codexRateLimitHeaders['x-codex-primary-used-percent'] === '100');
            if (isUsageLimit) {
              errorReason = 'quota';
              account.status = 'exhausted';
              const resetSec = errData?.error?.resets_in_seconds || parseInt(codexRateLimitHeaders['x-codex-primary-reset-after-seconds'], 10) || 3600;
              account.exhaustedUntil = Date.now() + resetSec * 1000;
              const resetMin = Math.ceil(resetSec / 60);
              errorMsg = `Limit zapytań ChatGPT Plus wyczerpany (100% quota / reset za ok. ${resetMin} min) dla konta "${account.name}".`;
              account.lastError = {
                reason: 'quota',
                status: 429,
                error: errorMsg,
                timestamp: Date.now()
              };
            } else {
              errorReason = 'rate-limit';
              const retryAfterHeader = res.headers?.get ? res.headers.get('retry-after') : null;
              let retryAfter = parseInt(retryAfterHeader, 10);
              if (Number.isNaN(retryAfter) || retryAfter <= 0) retryAfter = 60;
              retryAfter = Math.min(Math.max(retryAfter, 1), 300);
              this.am.markRateLimited(account.index, retryAfter);
              errorMsg = `Limit zapytań (429 Rate Limit / cooldown ${retryAfter}s) w ChatGPT/Codex dla konta "${account.name}".`;
              account.lastError = {
                reason: 'rate-limit',
                status: 429,
                error: errorMsg,
                timestamp: Date.now()
              };
            }
          } else if (res.status === 401 || res.status === 403) {
            errorReason = 'auth';
            this._recordRecoveryFailure(account);
            account.lastError = {
              reason: 'auth',
              status: res.status,
              error: `Błąd autoryzacji (${res.status}): ${errorMsg}`,
              timestamp: Date.now()
            };
          } else if (res.status >= 500) {
            errorReason = 'server_error';
            this.am.recordAccountFailure(account);
            this._recordRecoveryFailure(account);
            account.lastError = {
              reason: 'server_error',
              status: res.status,
              error: `Błąd upstream Codex (${res.status}): ${errorMsg}`,
              timestamp: Date.now()
            };
          } else {
            this._recordRecoveryFailure(account);
          }

          account.lastTest = {
            ok: false,
            status: res.status,
            reason: errorReason,
            error: errorMsg,
            timestamp: Date.now(),
            source: 'auto-health-check'
          };
          return {
            ok: false,
            status: res.status,
            durationMs,
            tokensUsed: 0,
            error: errorMsg,
            reason: errorReason,
            deadRefreshToken: this._hasDeadRefreshToken(account),
          };
        }
      }
    } catch (netErr) {
      const durationMs = Date.now() - startTime;
      const errorMsg = `Probe failed: ${netErr.message}`;
      if (!signal.aborted) {
        this.am.recordAccountFailure?.(account);
        this._recordRecoveryFailure(account);
      }
      account.lastTest = {
        ok: false,
        status: 0,
        reason: 'network_error',
        error: errorMsg,
        timestamp: Date.now(),
        source: 'auto-health-check'
      };
      return { ok: false, status: 0, durationMs, tokensUsed: 0, error: errorMsg };
    }
  }

  /**
   * Runs a complete health check cycle across all configured accounts.
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<object>} Cycle summary
   */
  async runCheckCycle(options = { force: false }) {
    if (this._running) {
      return { skipped: true, reason: 'cycle_already_in_progress' };
    }

    const generation = this.generation;
    this._running = true;
    this.lastRunStartedAt = Date.now();
    this.nextRunAt = this.intervalMs > 0 ? this.lastRunStartedAt + this.intervalMs : null;

    const accounts = Array.isArray(this.am?.accounts) ? this.am.accounts : [];
    const results = [];
    let probedCount = 0;
    let skippedCount = 0;
    let okCount = 0;
    let errorCount = 0;
    let totalTokensUsed = 0;

    try {
      for (const account of accounts) {
        if (generation !== this.generation) break;
        const evalResult = options.force && accountAllowsClient(account, null)
          ? { shouldProbe: !account.disabled, reason: 'forced' }
          : this.evaluateAccount(account);

        if (!evalResult.shouldProbe) {
          skippedCount++;
          results.push({
            name: account.name,
            provider: providerOf(account),
            action: 'skipped',
            reason: evalResult.reason,
            tokensUsed: 0
          });
          continue;
        }

        const wasErrored = this.isAccountErrored(account);
        probedCount++;
        const probeRes = await this.probeAccount(account);
        totalTokensUsed += (probeRes.tokensUsed || 0);

        if (probeRes.ok) okCount++;
        else errorCount++;

        if ((wasErrored || probeRes.deadRefreshToken) && !probeRes.recoveredFrom401) {
          this._recordRecoveryEvent({
            account: account.name,
            provider: providerOf(account),
            source: 'health-check',
            outcome: probeRes.ok
              ? 'recovered'
              : (probeRes.deadRefreshToken ? 'dead_refresh_token' : 'failed'),
            status: probeRes.status,
            reason: probeRes.ok ? 'probe_ok' : (probeRes.reason || (probeRes.deadRefreshToken ? 'invalid_grant' : 'probe_failed')),
            durationMs: probeRes.durationMs,
            error: probeRes.ok ? null : probeRes.error,
          });
        }

        results.push({
          name: account.name,
          provider: providerOf(account),
          action: 'probed',
          ok: probeRes.ok,
          status: probeRes.status,
          durationMs: probeRes.durationMs,
          tokensUsed: probeRes.tokensUsed,
          error: probeRes.error
        });

        // Stagger checks to prevent burst requests
        if (this.staggerMs > 0 && probedCount < accounts.length) {
          await new Promise(resolve => setTimeout(resolve, this.staggerMs));
        }
      }

      this.lastRunFinishedAt = Date.now();
      this.lastSummary = {
        totalAccounts: accounts.length,
        probed: probedCount,
        skipped: skippedCount,
        ok: okCount,
        errors: errorCount,
        tokensUsed: totalTokensUsed,
        startedAt: this.lastRunStartedAt,
        finishedAt: this.lastRunFinishedAt,
        results
      };

      if (probedCount > 0) {
        this.log(`[HealthCheck] Cycle complete: ${okCount} ok, ${errorCount} err, ${skippedCount} skipped (0-token pass), ${totalTokensUsed} tokens used`);
      }
      return this.lastSummary;
    } finally {
      this._running = false;
    }
  }

  /**
   * Lightweight recovery pass that ONLY probes accounts currently in an error state
   * whose per-account recovery backoff has elapsed. Touches zero healthy accounts.
   */
  async runRecoveryCycle() {
    if (this._running) {
      return { skipped: true, reason: 'cycle_already_in_progress' };
    }
    const now = Date.now();
    const accounts = Array.isArray(this.am?.accounts) ? this.am.accounts : [];
    // Attempt throttled local auth recovery for any dead-token OAuth account
    // (Codex, Anthropic, Grok) so re-authenticating via local CLI heals AgentLB automatically.
    for (const account of accounts) {
      if (
        !account.disabled
        && account.type === 'oauth'
        && !account.upstream
        && this._hasDeadRefreshToken(account)
      ) {
        const localRec = await this.am.tryRecoverAccountFromLocalAuth?.(account.index).catch(() => null);
        if (localRec?.recovered) {
          this._recordRecoveryEvent({
            account: account.name,
            provider: providerOf(account),
            source: 'local-auth-sync',
            outcome: 'recovered',
            status: 200,
            reason: 'local_auth_imported',
          });
        }
      }
    }
    const candidates = accounts.filter(account => {
      if (!this.isAccountErrored(account)) return false;
      if (account._recoveryBackoffUntil && now < account._recoveryBackoffUntil) return false;
      return this.evaluateAccount(account, now).shouldProbe;
    });
    if (candidates.length === 0) {
      return { totalCandidates: 0, probed: 0, recovered: 0, errors: 0, tokensUsed: 0, results: [] };
    }

    const generation = this.generation;
    this._running = true;
    const startedAt = Date.now();
    const results = [];
    let probedCount = 0;
    let recoveredCount = 0;
    let errorCount = 0;
    let totalTokensUsed = 0;

    try {
      for (const account of candidates) {
        if (generation !== this.generation) break;
        probedCount++;
        const probeRes = await this.probeAccount(account);
        totalTokensUsed += (probeRes.tokensUsed || 0);
        if (probeRes.ok) {
          recoveredCount++;
          this.log(`[HealthCheck] Auto-recovered account "${account.name}" (${providerOf(account)})`);
        } else {
          errorCount++;
        }
        if (!probeRes.recoveredFrom401) {
          this._recordRecoveryEvent({
            account: account.name,
            provider: providerOf(account),
            source: 'recovery-cycle',
            outcome: probeRes.ok
              ? 'recovered'
              : (probeRes.deadRefreshToken ? 'dead_refresh_token' : 'failed'),
            status: probeRes.status,
            reason: probeRes.ok ? 'probe_ok' : (probeRes.reason || (probeRes.deadRefreshToken ? 'invalid_grant' : 'probe_failed')),
            durationMs: probeRes.durationMs,
            error: probeRes.ok ? null : probeRes.error,
          });
        }
        results.push({
          name: account.name,
          provider: providerOf(account),
          action: 'recovery_probe',
          ok: probeRes.ok,
          status: probeRes.status,
          durationMs: probeRes.durationMs,
          tokensUsed: probeRes.tokensUsed,
          error: probeRes.error
        });
        if (this.staggerMs > 0 && probedCount < candidates.length) {
          await new Promise(resolve => setTimeout(resolve, this.staggerMs));
        }
      }
      this.lastRecoverySummary = {
        totalCandidates: candidates.length,
        probed: probedCount,
        recovered: recoveredCount,
        errors: errorCount,
        tokensUsed: totalTokensUsed,
        startedAt,
        finishedAt: Date.now(),
        results
      };
      return this.lastRecoverySummary;
    } finally {
      this._running = false;
    }
  }

  getStatus({ historyLimit = 20 } = {}) {
    const safeLimit = Math.max(0, Math.min(Number(historyLimit) || 0, MAX_RECOVERY_HISTORY));
    return {
      enabled: this.enabled,
      intervalMs: this.intervalMs,
      intervalSeconds: Math.round(this.intervalMs / 1000),
      recoveryIntervalSeconds: Math.round(this.recoveryIntervalMs / 1000),
      trafficGracePeriodSeconds: Math.round(this.trafficGracePeriodMs / 1000),
      errorBackoffSeconds: Math.round(this.errorBackoffMs / 1000),
      lastRunStartedAt: this.lastRunStartedAt,
      lastRunFinishedAt: this.lastRunFinishedAt,
      nextRunAt: this.nextRunAt,
      isRunning: this._running,
      lastSummary: this.lastSummary,
      lastRecoverySummary: this.lastRecoverySummary,
      recoveryStats: { ...this.recoveryStats },
      recoveryHistory: this.recoveryHistory.slice(0, safeLimit),
      recoveryHistoryTotal: this.recoveryHistory.length,
    };
  }
}

