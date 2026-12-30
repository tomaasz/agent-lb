import { ProviderModelCatalog, codexModelClientVersion, observeProviderClientVersions, probeLocalCliVersions, getObservedClientVersions } from "./provider-models.js";
import { MODEL_METADATA } from "./model-metadata.js";
import { AgyCheckScheduler } from './agy-checks.js';
import { createAgyQuotaCliReader } from './agy-quota-cli.js';
import { observeTokenStream } from "./first-token.js";
import { AgyAccountModelCatalog, createAgyModelsRunner, isAgyModelName, listAgyModelsBounded, AGY_CONTEXT_WINDOW, AGY_MAX_TOKENS } from "./agy-models.js";
import { AgyWorkerPool, resolveAgyHomesDir } from "./agy-workers.js";
import { createAgySubscriptionRefresh } from "./agy-subscription.js";
import { handleAgyCompletion, testAgyAccount, chatAgyTest, getQueueStats, AgyStickyAffinityCache, DEFAULT_AFFINITY_MAX_ENTRIES, DEFAULT_AFFINITY_TTL_MS } from "./agy-gateway.js";
import { createAndroidDownloadResolver, resolveAndroidGithubRepo } from "./android-release.js";
import { modelChangeNote, substitutedModel, substitutionAllowed } from "./model-substitution.js";
import { handleClientKeys } from "./client-key-admin.js";
import { appendAuditEntry, handleViewerUsersAdmin, isOperatorAllowedPath, pushAuditEntry } from "./viewer-users-admin.js";
import { sanitizeStatusForViewer, sanitizeAgyForViewer } from "./viewer-sanitizer.js";
import { handleRoutingControl } from "./control-routing.js";
import { handleBulkAccountControl } from "./control-bulk.js";
import { handleAccountAccess } from "./control-account-access.js";
import { handleClientGroups } from "./control-client-groups.js";
import { handleObservabilityControl } from "./control-observability.js";
import { handleWorkstationsControl } from "./control-workstations.js";
import { handleVaultControl } from "./control-vault.js";
import { validateMuseConfig, DEFAULT_MUSE_CONFIG } from "./muse-config.js";
import { MuseVpnGuard } from "./muse-vpn-guard.js";
import { MuseAccountStore } from "./muse-accounts.js";
import { createMuseTransport } from "./muse-transport.js";
import { createMuseDirectRelay } from "./muse-direct-relay.js";
import { createMuseControlHandler, isClientKeyAllowedForMuse, isMuseAgentAllowedPath } from "./control-muse.js";
import { isMuseModelName, listAvailableMuseModels, handleMuseOpenAiRequest } from "./muse-openai-adapter.js";
import { resolveMuseCodeApiKey, executeMuseCodeApiCall } from "./muse-code-oauth.js";
import { computeFleetCapacity } from "./fleet-capacity.js";
import { createMcpHandler, MAX_MCP_BODY_BYTES } from "./mcp-server.js";
import { buildT3CodeUsageResponse } from "./t3code-usage.js";
import { RequestInspector } from "./request-inspector.js";
import { AnalyticsStore } from "./analytics-store.js";
import { AlertEngine } from "./alert-engine.js";
import { AlertNotifier } from "./alert-notifier.js";
import { SlidingWindowRpmLimiter, resolveEffectivePolicy } from "./routing-policy.js";
import { accountAllowsClient, accountClientName } from "./account-access.js";
import { readControlBody, readControlJson } from "./control-body.js";
import {
  AgyAccountStore,
  AgyLoginManager,
  buildAgyQuotaStatus,
  getAgyAccountsPath,
  handleAgyRoute,
  resolveAgyAvailability,
  resolveAgyCommand,
} from "./agy-accounts.js";
import {
  resolveBodyIdleTimeout,
  readWithIdleTimeout,
  idleBody,
  collectIdleBody,
  peekSseHead,
} from "./stream-lifecycle.js";
import {
  createBodyEnvelope,
  rewriteEnvelopeForAccount,
} from "./request-pipeline.js";
import {
  OAUTH_ENTITLEMENT_ERROR_CODE,
  isOAuthIdentityVerificationRequired,
  isOAuthEntitlementDenied,
  codexUsageLimit,
  isModelCapacityError,
  isTransientUpstreamError,
  exhaustedMessage,
  computeRetryAfter,
  denyClientPolicy,
} from "./upstream-errors.js";
export {
  isOAuthIdentityVerificationRequired,
  isOAuthEntitlementDenied,
  codexUsageLimit,
  isModelCapacityError,
  isTransientUpstreamError,
  exhaustedMessage,
} from "./upstream-errors.js";
import {
  extractPromptSummary,
  clientSessionId,
  parseSSEUsage,
  extractUsageFromBody,
} from "./request-rewrite.js";
export {
  extractPromptSummary,
  clientSessionId,
  parseSSEUsage,
  normalizeAnthropicModelForOAuth,
  ensureAnthropicBillingHeader,
  rewriteRequestBody,
  stripBodyFields,
  rewriteModel,
  normalizeCodexModelForOAuth,
} from "./request-rewrite.js";
import {
  hasDotSegment,
  isSameOriginControlRequest,
  isLocalHostHeader,
} from "./request-origin.js";
export {
  hasDotSegment,
  isSameOriginControlRequest,
  isLocalHostHeader,
  resolveSetupOrigin,
} from "./request-origin.js";
import { readCachedAsset, serveSetupScript } from "./setup-assets.js";
import { StatusCache } from "./status-cache.js";
import { HostResolver } from "./host-resolver.js";
export { readWithIdleTimeout, idleBody } from "./stream-lifecycle.js";
import {
  safeKeyEqual,
  maskSecret,
  isLoopbackAddr,
  isForwardedRequest,
  loopbackExempt,
  tailnetExempt,
  resolveClientAuth,
  relayPolicyAllowed,
  isTrustedProxy,
  resolveTrustedProxies,
  resolveClientIp,
  extractRequestSource,
  CLIENT_METADATA_HEADERS,
} from "./access-control.js";
export {
  safeKeyEqual,
  maskSecret,
  isLoopbackAddr,
  isForwardedRequest,
  loopbackExempt,
  isTailnetAddr,
  tailnetExempt,
  resolveClientAuth,
  relayPolicyAllowed,
  SENSITIVE_HEADER_NAMES,
  isTrustedProxy,
  resolveClientIp,
} from "./access-control.js";
import {
  AuthAttemptLimiter,
  verifySession,
  serializeSessionCookie,
  serializeLogoutCookie,
  verifyPasswordDetailed,
  migrateLegacyPasswordHash,
  userTokenVersion,
  normalizeUserRole,
  shouldUseSecureCookie,
  requestPasswordReset,
  completePasswordReset,
} from "./web-auth.js";
import http from "node:http";
import { execFile } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { access } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const __dirname = dirname(fileURLToPath(import.meta.url));
import {
  createConnectHandler,
  createLeafCertManager,
  registerMitmHandlers,
} from "./mitm.js";
import { resolveAccountPin, describeConnectError } from "./proxy-helpers.js";
import { parseRequestModel, parseAdvisorModel } from "./account-manager.js";
import { TopLevelFieldFinder, modelGlobMatches, modelFamily } from "./model.js";
import { upstreamFetch, proxyFetch, upstreamPoolStatus } from "./upstream-fetch.js";
import {
  applyAuthHeaders,
  upstreamFor,
  providerForPath,
  providerOf,
  isSubscriptionAccount,
  isApiKeyAccount,
  isDualProtocolGatewayAccount,
  isGrokAccount,
  isGrokModel,
  isKnownProvider,
  PROVIDER_PRESETS,
  resolveMappedModel,
  validateByokUpstreamUrl,
  DEFAULT_PROVIDER,
} from "./provider.js";
import { validateByokPricing, resolveFailoverChainHop, MAX_FAILOVER_HOPS } from "./byok-routing.js";
import { createConnectLookup } from "./vault-1password.js";
import { grokLogins, isCursorGrokSession } from "./grok-auth.js";
import { forbiddenForwardReason } from "./forward-target.js";
import { fetchBackendQuota, hasBackendQuota } from "./backend-quota.js";
import { createEgressGuard } from "./egress-guard.js";
import { safeLine } from "./safe-text.js";
import {
  HOP_BY_HOP_HEADERS,
  CONNECTION_SPECIFIC_HEADERS,
  relayStream,
  relayHttpForward,
} from "./http-forward-relay.js";
export { HOP_BY_HOP_HEADERS, relayHttpForward } from "./http-forward-relay.js";
import {
  resolveUpgradeAuth,
  refuseCodexWebSocket,
  relayUpgrade,
} from "./ws-relay.js";
export {
  resolveUpgradeAuth,
  refuseCodexWebSocket,
  relayUpgrade,
} from "./ws-relay.js";
import {
  DEFAULT_LOG_LEVEL,
  DEFAULT_LOG_MAX_BODY_BYTES,
  LOG_SWEEP_INTERVAL_MS,
  resolveLogLevel,
  resolveLogMaxBodyBytes,
  resolveMaxBodyBytes,
  resolveLogRetentionHours,
  sweepRequestLogs,
  openRequestLog,
  formatHeaders,
  nonStreamHeadersTimeout,
} from "./request-log-manager.js";
export {
  DEFAULT_MAX_BODY_BYTES,
  resolveLogLevel,
  resolveLogMaxBodyBytes,
  resolveMaxBodyBytes,
  resolveLogRetentionHours,
  sweepRequestLogs,
  formatHeaders,
  nonStreamHeadersTimeout,
} from "./request-log-manager.js";
import { renderDashboardHtml, dashboardCsp } from "./dashboard.js";
import {
  createUsageRecorder,
  resolveUsageDimensions,
  usageDimensionHeaderNames,
} from "./client-usage.js";
import {
  AGENTLB_INVALID_CONFIG,
  atomicConfigUpdate,
  flushConfigUpdates,
  resolveMaxSessionTokens,
  resolveSessionBudgetStatusCode,
} from "./config.js";
import {
  fetchProfile,
  parseAuthCode,
  exchangeCodeForTokens,
  importCredentials,
  DEFAULT_CLIENT_ID,
  OAUTH_AUTHORIZE,
  OAUTH_SCOPES,
  MANUAL_LOGIN_REDIRECT_URI,
} from "./oauth.js";
import {
  buildCodexAuthUrl,
  exchangeCodexCode,
  importCodexCredentials,
  requestDeviceCode,
  pollDeviceCodeOnce,
  DEVICE_VERIFICATION_URL,
} from "./codex-auth.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ClientUsageTracker } from "./client-usage.js";
import { metricsFor } from "./metrics.js";
import { requestBudgetFor } from "./request-budget.js";
import {
  translateAnthropicToOpenAI,
  translateOpenAIToAnthropicResponse,
  createOpenAIToAnthropicTransformStream,
  translateOpenAIToAnthropic,
  translateAnthropicToOpenAIResponse,
  createAnthropicToOpenAITransformStream,
  translateChatCompletionsToCodexResponses,
  createCodexResponsesToOpenAITransformStream,
  translateCodexResponsesToOpenAIResponse,
  codexResponseFailure,
  codexModelCapacity,
  codexStreamLimit,
  codexStreamFailure,
  anthropicStreamFailure,
  nextLowerCapacityModel,
  ModelCapacityCooldown,
} from "./provider-translator.js";
import { FairShareController } from "./fair-share.js";
import { ToolCallDedupeCache } from "./tool-call-dedupe.js";
import { sameIdentity, findUpsertTarget, updateAccountEntry } from "./identity.js";
import { mintAccountId, stableAccountKey } from "./account-id.js";
import { FleetHealthChecker } from "./health-checker.js";
import { buildRedactedBackup } from "./backup-export.js";
import { runBackupRestoreDrill } from "./backup-drill.js";
import { getStorageEncryptionStatus } from "./config-crypto.js";

const DEFAULT_RPM_CONFIG_KEY = {};
const rpmLimiters = new WeakMap();
function rpmLimiterFor(config) {
  const key = config && typeof config === "object" ? config : DEFAULT_RPM_CONFIG_KEY;
  let limiter = rpmLimiters.get(key);
  if (!limiter) {
    limiter = new SlidingWindowRpmLimiter();
    rpmLimiters.set(key, limiter);
  }
  return limiter;
}

const pendingOAuthStates = new Map();
function cleanExpiredOAuthStates() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [s, data] of pendingOAuthStates.entries()) {
    if (data.createdAt < cutoff) {
      if (data.type === "grok-login") grokLogins.cancel(s);
      pendingOAuthStates.delete(s);
    }
  }
}

// HOP_BY_HOP_HEADERS and CONNECTION_SPECIFIC_HEADERS extracted to src/http-forward-relay.js.
// Path prefix for the deprecated URL-based account pin (superseded by TC_ACCT).
const PIN_PREFIX = "/tc-acct/";

/**
 * Does the request path carry a dot-segment (`.` or `..`, in any percent-encoded
 * spelling, on either slash)?
 *
 * Every path classification in the listener — the Codex pool, the
 * client-credential relay, the `/tc-acct/` pin — is a prefix test on the path
 * AS SENT, while the upstream URL is normalised afterwards by `new URL()` and
 * fetch. So `/backend-api/codex/../conversations` classifies as Codex and
 * reaches chatgpt.com as `/backend-api/conversations`, pooled token attached;
 * `/v1/messages/../../api/oauth/profile` does not start with `/api/oauth/`,
 * takes the pool path, and reaches the profile endpoint with a rotated token —
 * the exact thing the relay exists to prevent for the literal path. Backslash
 * counts because the URL parser treats it as a slash for http(s). No client of
 * ours ever sends one; refusing the request is the whole fix.
 */
const INLINE_RETRY_AFTER_MAX_SECONDS = 15;
// How long the proxy will absorb a rate-limit 429's retry-after inline (waiting
// on the SAME account) before surfacing a 429 + retry-after to the client. A
// rate-limit 429 never rotates accounts (that just moves the burst); it pauses
// the account so concurrent requests wait, then retries the same account.
const RATE_LIMIT_ABSORB_MAX_SECONDS =
  Number(
    process.env.AGENT_LB_RATE_LIMIT_ABSORB_MAX_SECONDS ||
      process.env.AGENTLB_RATE_LIMIT_ABSORB_MAX_SECONDS,
  ) || 60;
const ERROR_BODY_INSPECTION_LIMIT = 64 * 1024;

// Error payloads are normally tiny, but an alternate upstream is configurable.
// Bound the diagnostic read so a hostile chunked 403 cannot make the proxy buffer
// an arbitrary response merely to decide whether it should quarantine an account.
async function readErrorBody(body, limit = ERROR_BODY_INSPECTION_LIMIT) {
  return readBodyBuffer(body, limit);
}

// Read a web stream into a Buffer. `limit` is used only for bounded inspection;
// the normal response path passes Infinity so an already-admitted response is
// relayed completely. The caller owns the stream and can choose whether to
// cancel it after this helper returns null.
async function readBodyBuffer(body, limit = Infinity) {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await readWithIdleTimeout(
        reader,
        resolveBodyIdleTimeout(),
      );
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(
        Buffer.isBuffer(value)
          ? value
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength),
      );
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  } finally {
    reader.releaseLock();
  }
}

// CONNECTION_SPECIFIC_HEADERS extracted to src/http-forward-relay.js.

export function createProxyServer(
  accountManager,
  config,
  hooks = {},
  sx = null,
  clientUsage = null,
  dimensionUsage = null,
) {
  const authLimiter = new AuthAttemptLimiter();
  if (typeof accountManager?.bindClientGroups === "function") {
    accountManager.bindClientGroups(() => config?.proxy?.clientGroups);
  }
  const resetLimiter = new AuthAttemptLimiter({ limit: 5, totalLimit: 20, windowMs: 15 * 60000 });
  const runExecFile = hooks.execFile || execFile;
  const exitProcess = typeof hooks.exit === "function" ? hooks.exit : (code) => process.exit(code);
  const rebootDelayMs = Number.isFinite(hooks.rebootDelayMs) ? hooks.rebootDelayMs : 400;
  const rebootExitDelayMs = Number.isFinite(hooks.rebootExitDelayMs) ? hooks.rebootExitDelayMs : 2500;
  let pullInFlight = false;
  const ephemeralSessionSecret = randomBytes(32).toString('hex');
  // Password changes invalidate old sessions; no configured key uses a random secret.
  const sessionSecret = () => createHash('sha256')
    .update(config.proxy?.apiKey || ephemeralSessionSecret)
    .update('\0').update(config.proxy?.webAuth?.passwordHash || '').digest('hex');
  const providerModelCatalog = hooks.providerModels || new ProviderModelCatalog({
    accounts: () => accountManager.accounts, config, sx,
  });
  if (!hooks.providerModels) probeLocalCliVersions();
  const resolveAndroidDownload = hooks.resolveAndroidDownload || createAndroidDownloadResolver({
    getRepo: () => resolveAndroidGithubRepo(config),
    fetchImpl: hooks.androidReleaseFetch || globalThis.fetch,
  });
  let agyModelCatalog = hooks.agyModels || null;
  let agyStore = null;
  let agyPool = hooks.agyPool || null;
  let agyAffinity = hooks.agyAffinity || null;
  let agySubscriptionRefresh = null;
  const agyDisabled = () => config.agy?.enabled === false;
  const ensureAgy = () => {
    agyStore ||= hooks.agyStore || new AgyAccountStore(config.agy?.accountsPath || getAgyAccountsPath(), () => Date.now(), { encryptionKeyPath: config.agy?.encryptionKeyPath, quotaGroups: config.agy?.quotaGroups, tierRouting: config.agy?.tierRouting, quotaPacing: config.agy?.quotaPacing ?? config.routing?.quotaPacing ?? config.quotaPacing });
    const cfgSessionIdle = config.agy?.sessionIdleSeconds;
    const validSessionIdle = cfgSessionIdle !== undefined && cfgSessionIdle !== null && cfgSessionIdle !== "" && typeof cfgSessionIdle !== "boolean" && Number.isFinite(Number(cfgSessionIdle));
    const cfgIdleMs = config.agy?.idleMs;
    const validIdleMs = cfgIdleMs !== undefined && cfgIdleMs !== null && cfgIdleMs !== "" && typeof cfgIdleMs !== "boolean" && Number.isFinite(Number(cfgIdleMs)) && Number(cfgIdleMs) >= 1;
    agyPool ||= new AgyWorkerPool({
      store: agyStore,
      baseDir: resolveAgyHomesDir(config),
      command: config.agy?.bridgeCommand || "agybridge",
      agyCommand: resolveAgyCommand(config),
      maxQueued: config.agy?.maxQueued ?? 64,
      maxQueuedPerClient: config.agy?.maxQueuedPerClient ?? 8,
      ...(validIdleMs ? { idleMs: Number(cfgIdleMs) } : {}),
      ...(Number.isSafeInteger(config.agy?.portFrom) ? { portFrom: config.agy.portFrom } : {}),
      ...(typeof config.agy?.persistent === "boolean" ? { persistent: config.agy.persistent } : {}),
      ...(typeof config.agy?.persistentMode === "string" ? { persistentMode: config.agy.persistentMode } : {}),
      ...(validSessionIdle ? { sessionIdleSeconds: Number(cfgSessionIdle) } : {}),
      ...(Number.isSafeInteger(config.agy?.maxSessions) ? { maxSessions: config.agy.maxSessions } : {}),
    });
    agyAffinity ||= hooks.agyAffinity || new AgyStickyAffinityCache({
      maxEntries: config.agy?.affinityMaxEntries ?? DEFAULT_AFFINITY_MAX_ENTRIES,
      ttlMs: config.agy?.affinityTtlMs ?? DEFAULT_AFFINITY_TTL_MS,
    });
    agyModelCatalog ||= new AgyAccountModelCatalog({
      run: createAgyModelsRunner(config),
      accounts: () => agyStore.catalogAccounts(),
      homeFor: (id, opts) => agyPool.ensureHome(id, opts),
    });
    agySubscriptionRefresh ||= hooks.agySubscriptionRefresh || createAgySubscriptionRefresh({
      store: agyStore, pool: agyPool, run: createAgyModelsRunner(config),
    });
    if (!agyChecks) {
      // Quota bars on the dashboard go stale after ~30 min, so re-check every 15 min by default.
      const checkEvery = Number(config.agy?.checkIntervalMs);
      agyChecks = hooks.agyChecks || new AgyCheckScheduler({
        store: agyStore,
        readCliQuota: createAgyQuotaCliReader(config),
        intervalMs: checkEvery > 0 ? checkEvery : 15 * 60_000,
      });
      if (!hooks.agyChecks && config.agy?.checksEnabled !== false) agyChecks.start();
    }
    const result = { store: agyStore, pool: agyPool, catalog: agyModelCatalog, affinity: agyAffinity };
    hooks.onAgyEnsure?.(result);
    return result;
  };
  const ensureAgyIfEnabled = () => (agyDisabled() ? null : ensureAgy());
  const getAgyModelCatalog = () => (agyDisabled() ? null : ensureAgy().catalog);
  let agyLogins = null;
  let agyChecks = null;

  clientUsage ||= hooks.clientUsage || new ClientUsageTracker();
  const upstream = config.upstream || "https://api.anthropic.com";
  const holdMs = (config.holdSeconds || 0) * 1000;
  const fairShare = new FairShareController({
    poolCapacity: config.poolCapacity || 32,
    congestionThreshold: config.congestionThreshold || 0.75,
  });
  const rpmLimiter = rpmLimiterFor(config);
  const toolDedupe = new ToolCallDedupeCache();
  const rawDrainTimeout =
    hooks.rebootDrainTimeoutMs ??
    config.proxy?.rebootDrainTimeoutMs ??
    config.proxy?.drainTimeoutMs ??
    15_000;
  const rebootDrainTimeoutMs =
    Number.isFinite(Number(rawDrainTimeout)) && Number(rawDrainTimeout) >= 0
      ? Number(rawDrainTimeout)
      : 15_000;
  const drainIdleResolvers = new Set();
  const drainState = {
    isDraining: false,
    drainStartedAt: null,
    activeRequests: 0,
    _notifyIdle: () => {
      if (drainState.activeRequests <= 0) {
        for (const fn of drainIdleResolvers) fn();
        drainIdleResolvers.clear();
      }
    },
  };
  const startDrain = () => {
    drainState.isDraining = true;
    drainState.drainStartedAt ||= Date.now();
    accountManager.setDistributeSessions?.(false, { drain: true });
  };
  const waitForDrain = async (timeoutMs = rebootDrainTimeoutMs) => {
    if (drainState.activeRequests <= 0) {
      return { drained: true, remaining: 0, waitedMs: 0 };
    }
    const started = Date.now();
    const limit =
      Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 15_000;
    return new Promise((resolveWait) => {
      let done = false;
      let pollTimer = null;
      let deadlineTimer = null;
      const finish = (drained) => {
        if (done) return;
        done = true;
        drainIdleResolvers.delete(onIdle);
        if (pollTimer) clearInterval(pollTimer);
        if (deadlineTimer) clearTimeout(deadlineTimer);
        resolveWait({
          drained,
          remaining: drainState.activeRequests,
          waitedMs: Date.now() - started,
        });
      };
      const onIdle = () => {
        if (drainState.activeRequests <= 0) finish(true);
      };
      drainIdleResolvers.add(onIdle);
      pollTimer = setInterval(onIdle, 25);
      pollTimer.unref?.();
      deadlineTimer = setTimeout(() => {
        finish(drainState.activeRequests <= 0);
      }, limit);
      deadlineTimer.unref?.();
      if (drainState.activeRequests <= 0) finish(true);
    });
  };
  const flushPendingState = async () => {
    const tasks = [
      ["saveState", () => hooks.saveState?.()],
      ["agyStore.flush", () => (agyStore || hooks.agyStore)?.flush?.()],
      ["flushConfigUpdates", () => flushConfigUpdates()],
    ];
    const results = await Promise.allSettled(
      tasks.map(([, fn]) => Promise.resolve().then(fn)),
    );
    for (let i = 0; i < results.length; i++) {
      if (results[i].status === "rejected") {
        const reason = results[i].reason;
        console.error(
          `[AgentLB] Pending state flush failed (${tasks[i][0]}): ${reason?.code || reason?.message || "unknown error"}`,
        );
      }
    }
  };
  let rebootInProgress = false;
  const statusCache = new StatusCache(
    hooks.statusCache || config.proxy?.statusCache || {},
  );
  const hostResolver = hooks.hostResolver || new HostResolver();
  const enrichStatusHosts = (statusPayload) => {
    if (!statusPayload || !Array.isArray(statusPayload.accounts)) return statusPayload;
    for (const acc of statusPayload.accounts) {
      const u = acc?.usage;
      if (!u || typeof u !== "object") continue;
      if (u.byClient && typeof u.byClient === "object") {
        for (const c of Object.values(u.byClient)) {
          if (c && !c.host && c.lastIp) {
            const h = hostResolver.lookup(c.lastIp);
            if (h) c.host = h;
          }
          if (c?.sources && typeof c.sources === "object") {
            for (const sv of Object.values(c.sources)) {
              if (sv && !sv.host && sv.ip) {
                const sh = hostResolver.lookup(sv.ip);
                if (sh) sv.host = sh;
              }
            }
          }
        }
      }
      if (u.bySession && typeof u.bySession === "object") {
        for (const s of Object.values(u.bySession)) {
          if (s && !s.host && s.lastIp) {
            const h = hostResolver.lookup(s.lastIp);
            if (h) s.host = h;
          }
        }
      }
      if (Array.isArray(u.recent)) {
        for (const r of u.recent) {
          if (r && !r.host && r.ip) {
            const h = hostResolver.lookup(r.ip);
            if (h) r.host = h;
          }
        }
      }
    }
    return statusPayload;
  };
  const invalidateStatusCache = () => statusCache.invalidate();
  const notifyUsageMutated = () => {
    invalidateStatusCache();
    hooks.markStateDirty?.();
  };
  const requestInspector = hooks.requestInspector || new RequestInspector();
  const analyticsStore = hooks.analyticsStore || new AnalyticsStore();
  const codexCapacityCooldown =
    hooks.codexCapacityCooldown || new ModelCapacityCooldown();
  const proxyHooks = Object.assign(Object.create(hooks), {
    onUsageMutated: invalidateStatusCache,
    requestInspector,
    analyticsStore,
    codexCapacityCooldown,
    providerModels: providerModelCatalog,
  });
  const resolveMuseConfig = () => {
    try {
      return config.muse ? validateMuseConfig(config.muse) : validateMuseConfig({ enabled: false });
    } catch {
      return { ...DEFAULT_MUSE_CONFIG, enabled: false };
    }
  };
  let museConfig = resolveMuseConfig();
  const defaultMuseDir = join(dirname(getAgyAccountsPath()), "agent-lb", "muse");
  const defaultMuseKeyPath = join(dirname(getAgyAccountsPath()), "agent-lb", "muse-keys", "muse.key");
  const museVpnGuard = hooks.museVpnGuard || new MuseVpnGuard({
    config: museConfig,
    disallowedHostIp: process.env.AGENT_LB_HOST_PUBLIC_IP || null,
  });
  const museStore = hooks.museStore || new MuseAccountStore({
    storagePath: museConfig.storagePath || join(defaultMuseDir, "accounts.json"),
    encryptionKeyPath: museConfig.encryptionKeyPath || defaultMuseKeyPath,
    regions: Object.keys(museConfig.regions || { direct: true }),
    defaultRegion: museConfig.defaultRegion || "direct",
  });
  const museDirectRelay = hooks.museDirectRelay || createMuseDirectRelay({
    getMuseConfig: () => resolveMuseConfig(),
  });
  const museTransport = hooks.museTransport || createMuseTransport({
    config: museConfig,
    vpnGuard: museVpnGuard,
    getDirectRelayUrl: () => museDirectRelay.getProxyUrl(),
    ...(!hooks.museVpnGuard && !hooks.museDirectRelay
      ? { resolveDirectRelayUrl: () => museDirectRelay.startIfNeeded() }
      : {}),
  });
  if (museConfig.enabled && !hooks.museVpnGuard) {
    museVpnGuard.start();
  }
  if (museConfig.enabled && !hooks.museVpnGuard && !hooks.museTransport) {
    museDirectRelay.startIfNeeded().catch(() => {});
  }
  const readMuseReadOnly = () => {
    const cfg = resolveMuseConfig();
    const regions = museVpnGuard.statusSnapshot();
    return {
      enabled: Boolean(cfg.enabled),
      regions,
      summary: museStore.getReadOnlySummary(regions),
    };
  };
  const handleMuseControl = createMuseControlHandler({
    getMuseConfig: () => resolveMuseConfig(),
    getMuseStore: () => museStore,
    getMuseVpnGuard: () => museVpnGuard,
    getMuseTransport: () => museTransport,
    onAudit: (entry) => {
      try {
        if (config?.proxy?.webAuth) {
          pushAuditEntry(config.proxy.webAuth, {
            at: entry.at || new Date().toISOString(),
            actor: 'muse-bridge',
            action: entry.action || 'muse.auto_approve_drive_tool',
            target: entry.account || 'muse',
            role: 'system',
            details: `btn=${entry.button || 'Allow'} dir=${entry.exchangeDir || '-'} outcome=${entry.outcome || 'approved'}`,
          });
        }
      } catch { /* non-fatal */ }
    },
    ...(hooks.museSleep ? { sleep: hooks.museSleep } : {}),
    ...(hooks.museSyncToAkta ? { syncToAkta: hooks.museSyncToAkta } : {}),
  });
  /** @type {ReturnType<typeof setInterval> | null} */
  let museUsageTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let museBootSweepTimer = null;
  const startMuseUsageTimer = () => {
    if (museUsageTimer || hooks.museVpnGuard || hooks.museTransport) return;
    museUsageTimer = setInterval(() => {
      handleMuseControl.runPeriodicUsageProbe().catch(() => {});
    }, 60_000);
    museUsageTimer.unref?.();
    if (!museBootSweepTimer) {
      museBootSweepTimer = setTimeout(() => {
        museBootSweepTimer = null;
        handleMuseControl.runPeriodicUsageProbe().catch(() => {});
      }, 5_000);
      museBootSweepTimer.unref?.();
    }
  };
  const stopMuseUsageTimer = () => {
    if (museBootSweepTimer) {
      clearTimeout(museBootSweepTimer);
      museBootSweepTimer = null;
    }
    if (museUsageTimer) {
      clearInterval(museUsageTimer);
      museUsageTimer = null;
    }
  };
  if (museConfig.enabled && !hooks.museVpnGuard && !hooks.museTransport) {
    startMuseUsageTimer();
  }
  const alertEngine = new AlertEngine({
    getMetrics: () => metricsFor(config),
    getAccountManager: () => accountManager,
    getConfig: () => config,
    getClientUsage: () => clientUsage,
    getEventLoopStatus: () => hooks.eventLoopMonitor?.status?.() || null,
    getAgyReadOnly: () => (!agyDisabled() && agyStore ? { initialized: true, accounts: agyStore.list() } : { initialized: false, accounts: [] }),
    getAgyQueueStats: () =>
      !agyDisabled() && (agyPool || agyStore)
        ? getQueueStats({ pool: agyPool, store: agyStore })
        : getQueueStats(),
    getMuseReadOnly: readMuseReadOnly,
    includeExtendedRules: true,
    thresholds: config.alerts?.thresholds || {},
  });
  const alertNotifier = new AlertNotifier({
    alertEngine,
    config,
    alertsConfig: config.alerts || null,
    sendMail: hooks.sendAlertMail,
    sendWebhook: hooks.sendAlertWebhook,
    allowLoopbackForTests: hooks.allowLoopbackAlertWebhooks === true,
    log: (msg) => console.error(msg),
  });
  alertNotifier.start();
  const readAgyAccountsReadOnly = () => {
    if (agyDisabled()) return [];
    const store = agyStore || hooks.agyStore;
    if (!store || typeof store.list !== "function") return [];
    return store.list({ includeCliQuota: true });
  };
  const getOperationalCounts = (now = Date.now()) => {
    let openCircuitBreakers = 0;
    let drainingAccounts = 0;
    const accountsList = Array.isArray(accountManager?.accounts)
      ? accountManager.accounts
      : [];
    const threshold =
      typeof accountManager?.thresholdFor === "function"
        ? accountManager.thresholdFor("unified7d")
        : 0.98;
    for (const acct of accountsList) {
      const acctKey = stableAccountKey(acct);
      if (accountManager?.circuitBreaker) {
        const cbStatus = accountManager.circuitBreaker.statusForAccount(
          acctKey,
          now,
        );
        openCircuitBreakers += cbStatus.openFamilies.length;
      }
      if (accountManager?.accountDrain) {
        const util =
          typeof accountManager.effectiveQuotaUtilizationReadOnly === "function"
            ? accountManager.effectiveQuotaUtilizationReadOnly(acct, null, now)
            : null;
        if (
          accountManager.accountDrain.inspect(acct, {
            threshold,
            utilization: util,
            now,
          }).draining
        ) {
          drainingAccounts += 1;
        }
      }
    }
    return { openCircuitBreakers, drainingAccounts };
  };
  const mcpHandler = createMcpHandler({
    accountManager,
    getAgyAccounts: readAgyAccountsReadOnly,
    getMuseReadOnly: readMuseReadOnly,
    analyticsStore,
    alertEngine,
    getOperationalCounts,
    version: hooks.version || "2.8.0",
  });
  const offStateChange = accountManager.onStateChange?.(() => {
    invalidateStatusCache();
    hooks.markStateDirty?.();
  });
  const leafCertManager = createLeafCertManager({ config });
  const egress = createEgressGuard(config, console.error);
  const healthChecker = new FleetHealthChecker(accountManager, {
    enabled: config.autoHealthCheck?.enabled ?? true,
    intervalMs: (config.autoHealthCheck?.intervalSeconds ?? 900) * 1000,
    trafficGracePeriodMs:
      (config.autoHealthCheck?.trafficGracePeriodSeconds ?? 900) * 1000,
    errorBackoffMs:
      (config.autoHealthCheck?.errorBackoffSeconds ?? 3600) * 1000,
    configuredUpstream: upstream,
    fetchFn: async (url, opts) => {
      if (egress && !(await egress.check()).ok)
        throw new Error("health check refused: egress does not match pin");
      opts.signal?.throwIfAborted();
      return upstreamFetch(url, opts, sx, !!sx?.useByDefault());
    },
  });
  const origRunCheckCycle = healthChecker.runCheckCycle.bind(healthChecker);
  healthChecker.runCheckCycle = async (...cycleArgs) => {
    try {
      return await origRunCheckCycle(...cycleArgs);
    } finally {
      invalidateStatusCache();
    }
  };
  const origRunRecoveryCycle = healthChecker.runRecoveryCycle.bind(healthChecker);
  healthChecker.runRecoveryCycle = async (...cycleArgs) => {
    try {
      return await origRunRecoveryCycle(...cycleArgs);
    } finally {
      invalidateStatusCache();
    }
  };
  if (config.autoHealthCheck?.enabled !== false) {
    healthChecker.start();
  }
  proxyHooks.onRecoveryEvent = (ev) => {
    healthChecker.recordExternalRecovery(ev);
    invalidateStatusCache();
    hooks.onRecoveryEvent?.(ev);
  };

  // The log directory is made up front and synchronously, so a path that
  // cannot be a directory (a file sitting there, no permission) is reported
  // ONCE here and logging is switched off — instead of the server looking
  // healthy while every request discovers the failure on its own. Never fatal:
  // a broken log directory is no reason to refuse traffic. 0700 because the
  // files hold full prompts and responses; an existing directory keeps its mode.
  let logDir = config.logDir || null;
  if (logDir) {
    try {
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      console.error(
        `[AgentLB] Request logging disabled: cannot create logDir ${logDir}: ${err.message}`,
      );
      logDir = null;
    }
  }

  let backupDrillRunning = false;
  const requestHandler = async (req, res) => {
    try {
      observeProviderClientVersions(req);
      // Dashboard page — served BEFORE the auth gate on purpose. The page is a
      // static asset containing no data: everything it shows comes from
      // /agentlb/status, which stays behind the gate and is fetched by the
      // page's own script with the key. A browser address bar cannot send
      // x-api-key, so gating the asset would just 401 every remote browser
      // without protecting anything.
      const rawPath = (req.url || "").split("?")[0];
      const normPath = rawPath.replace(/\/+$/, "") || "/";
      const reqPath = rawPath;
      const normApiPath = reqPath.replace(
        /^\/(?:agent-lb|agentlb|claude-lb)/,
        "",
      );
      // /dashboard/<view> (e.g. /dashboard/workstations, /dashboard/accounts/agy)
      // serves the same page; its script opens the view named in the address.
      const isDashboardPath =
        normPath === "/" ||
        normPath === "/agent-lb" ||
        normPath === "/claude-lb" ||
        /^\/(?:agent-lb\/|claude-lb\/)?dashboard(?:\/[a-z0-9-]{1,32}){0,2}$/.test(
          normPath,
        );

      if ((req.method === "GET" || req.method === "HEAD") && isDashboardPath) {
        // The page keeps the proxy key in localStorage; the policy is what
        // stops any script but its own from ever running next to it.
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": dashboardCsp(),
          "X-Content-Type-Options": "nosniff",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        res.end(renderDashboardHtml());
        return;
      }

      // Public redirect to the latest signed Android APK release (or GitHub Releases fallback).
      const androidDownloadMatch = normPath.match(/^\/(?:agent-lb\/|agentlb\/|claude-lb\/)?download\/android$/);
      if ((req.method === "GET" || req.method === "HEAD") && androidDownloadMatch) {
        const targetUrl = await resolveAndroidDownload();
        res.writeHead(302, {
          Location: targetUrl,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
          "Content-Type": "text/plain; charset=utf-8",
        });
        res.end(req.method === "HEAD" ? undefined : `Redirecting to ${targetUrl}`);
        return;
      }

      // Public code only: never serve workstation configuration or credentials.
      const agylbAsset = normPath.match(/^\/(?:agent-lb\/|agentlb\/|claude-lb\/)?(agylb\.py|agylb-install\.py)$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && agylbAsset) {
        const filename = agylbAsset[1] === 'agylb.py' ? 'agylb.py' : 'install_agylb.py';
        const asset = join(__dirname, '..', 'clients', filename);
        const content = await readCachedAsset(asset);
        if (content === null) {
          res.writeHead(404); res.end('agylb asset not found'); return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
        res.end(req.method === 'HEAD' ? undefined : content);
        return;
      }

      // Serve client setup scripts without auth (Claude Code, OpenAI Codex, OpenCode, Hermes, Claw, Orca, T3 Code, Termux)
      const setupScriptMatch = normPath.match(
        /^\/(?:agent-lb\/|agentlb\/|claude-lb\/)?(setup|claude-setup|setup-claude|codexlb-setup|codex-setup|setup-codex|agent-setup|opencode-setup|hermes-setup|claw-setup|openclaw-setup|orca-setup|t3code-setup|t3-setup|termux-setup|android-setup|aider-setup|agylb-setup|agy-setup|agybridge-setup|jcode-setup|agent-prompt)(?:\.(sh|ps1|js|md))?$/,
      );
      if ((req.method === "GET" || req.method === "HEAD") && setupScriptMatch) {
        await serveSetupScript(req, res, {
          scriptBase: setupScriptMatch[1],
          rawExt: setupScriptMatch[2],
          config,
        });
        return;
      }

      // Friendly redirect to dashboard for legacy browser navigation
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        (normPath === "/" ||
          normPath === "/agent-lb" ||
          normPath === "/claude-lb")
      ) {
        res.writeHead(307, {
          Location: "/dashboard",
          "Content-Type": "text/plain",
        });
        res.end("Redirecting to /dashboard");
        return;
      }

      // Auth check — skip for localhost and Tailnet connections. `config.proxy` is read per
      // request (not captured at creation) so a reload that edits clientKeys
      // applies to a running server, matching how eventLogging/blockedModels
      // are read live further down the pipeline.
      const rawAuth = req.headers["authorization"] || "";
      const bearerMatch = /^Bearer\s+(\S+)$/i.exec(rawAuth);
      const headerKey = req.headers["x-api-key"] || null;
      const bearerKey = bearerMatch ? bearerMatch[1] : null;
      let clientKey = headerKey || bearerKey;
      const isLocal = loopbackExempt(
        req.headers,
        req.socket.remoteAddress,
        config.proxy,
      );
      const isTailnet = tailnetExempt(
        req.headers,
        req.socket.remoteAddress,
        config.proxy,
      );
      const isTrustedOrigin = isLocal || isTailnet;
      const rawSessionAuth = verifySession(req.headers.cookie, sessionSecret());
      let scopedUserRecord = null;
      let viewerUser = null;
      let revokedScopedSession = false;
      let sessionAuth = rawSessionAuth;
      if (
        rawSessionAuth?.valid &&
        (rawSessionAuth.scopedUser ||
          rawSessionAuth.role === "viewer" ||
          rawSessionAuth.role === "operator")
      ) {
        const foundUser = (config.proxy?.webAuth?.users || []).find(
          (u) =>
            u &&
            typeof u.username === "string" &&
            u.username.toLowerCase() === rawSessionAuth.username.toLowerCase(),
        );
        const expectedRole = foundUser ? normalizeUserRole(foundUser.role) : null;
        const expectedVer = foundUser ? userTokenVersion(foundUser) : null;
        if (
          !foundUser ||
          foundUser.disabled === true ||
          expectedRole !== rawSessionAuth.role ||
          !expectedVer ||
          !rawSessionAuth.tokenVersion ||
          rawSessionAuth.tokenVersion !== expectedVer
        ) {
          sessionAuth = { valid: false };
          revokedScopedSession = true;
        } else {
          scopedUserRecord = foundUser;
          if (expectedRole === "viewer") viewerUser = foundUser;
        }
      }
      const isSessionAdmin = Boolean(
        sessionAuth?.valid && sessionAuth.role === "admin",
      );
      const isSessionOperator = Boolean(
        sessionAuth?.valid && sessionAuth.role === "operator" && scopedUserRecord,
      );
      const isSessionViewer = Boolean(
        sessionAuth?.valid && sessionAuth.role === "viewer" && viewerUser,
      );
      const isPublicAuthAction =
        normApiPath === "/api/auth/login" ||
        normApiPath === "/api/auth/forgot-password" ||
        normApiPath === "/api/auth/reset-password" ||
        normApiPath === "/api/auth/logout";
      if (revokedScopedSession && !isPublicAuthAction) {
        const secure = shouldUseSecureCookie(req, config, {
          isTrustedProxy,
          trustedProxies: resolveTrustedProxies(config.proxy),
        });
        res.writeHead(401, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Set-Cookie": serializeLogoutCookie({ secure }),
        });
        res.end(
          JSON.stringify({
            ok: false,
            authenticated: false,
            error: "Sesja użytkownika wygasła lub została unieważniona.",
          }),
        );
        return;
      }
      const isAbsoluteForwardProxy = /^https?:\/\//i.test(req.url || "");
      const isViewerAllowedPath =
        !isAbsoluteForwardProxy &&
        req.method === "GET" &&
        (normApiPath === "/api/auth/verify" ||
          normApiPath === "/api/agy/accounts" ||
          normApiPath === "/api/muse/accounts" ||
          normApiPath === "/api/fleet/capacity" ||
          normApiPath === "/fleet/capacity" ||
          normApiPath === "/status" ||
          normApiPath === "/api/status");
      const isOperatorAllowed =
        !isAbsoluteForwardProxy &&
        isSessionOperator &&
        isOperatorAllowedPath(req.method, normApiPath);

      let auth = resolveClientAuth(config.proxy, clientKey);
      if (isSessionAdmin) {
        auth = { ok: true, client: sessionAuth.username, entry: null };
      }
      // From a trusted origin, a Bearer that is not one of our keys is the
      // client's OWN upstream credential — Claude Code in OAuth mode sends its
      // claude.ai token, Codex its ChatGPT token — not a wrong proxy key. The
      // origin needs no key at all, so read it as "no key" instead of refusing
      // with a 401 that makes the client drop its login. Only the Bearer gets
      // this reading: an explicit x-api-key is meant for us, and a wrong one
      // (e.g. after a key rotation) must still fail loudly. Both credential
      // headers are stripped before anything goes upstream.
      if (!auth.ok && !headerKey && bearerKey && isTrustedOrigin) {
        clientKey = null;
        auth = { ok: false, client: null, entry: null };
      }
      if (
        !auth.ok &&
        !isSessionAdmin &&
        !isSessionOperator &&
        !isSessionViewer &&
        !isPublicAuthAction &&
        (clientKey || !isTrustedOrigin)
      ) {
        console.warn("[AgentLB Auth Rejection]", {
          method: req.method,
          path: reqPath,
          hasHeader: !!headerKey,
          hasBearer: !!bearerKey,
          remote: req.socket.remoteAddress,
        });
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "authentication_error",
              message: "Invalid proxy API key",
            },
          }),
        );
        return;
      }
      req.clientKey = clientKey || (isSessionAdmin ? config.proxy?.apiKey : null);
      req.tcClient = auth.ok ? auth.client : ((isSessionAdmin || isSessionOperator) ? sessionAuth.username : null);
      req.tcClientEntry = auth.entry || null;
      req.sessionAuth = sessionAuth;

      // Protect every management alias BEFORE dispatch (including reload,
      // switch and setup/pull). Provider identity endpoints remain data-plane.
      const managementPath =
        /^\/(?:api\/(?:auth|keys|users|accounts|agy|muse|routing|drain|ready|system|reboot|restart|test|chat|health-check|setup|reload|probe|switch|inspector|analytics|alerts|workstations|vault|fleet|mcp|client-groups)(?:\/|$)|accounts(?:\/|$)|client-keys(?:\/|$)|client-groups(?:\/|$)|oauth(?:\/|$)|routing(?:\/|$)|drain(?:\/|$)|health-check(?:\/|$)|inspector(?:\/|$)|analytics(?:\/|$)|alerts(?:\/|$)|workstations(?:\/|$)|vault(?:\/|$)|fleet(?:\/|$)|mcp(?:\/|$)|reload$|probe$|switch$|reboot$|restart$|metrics$)/.test(
          normApiPath,
        );
      const isStationReadOnlyEndpoint =
        !isAbsoluteForwardProxy &&
        Boolean(auth.ok) &&
        ((req.method === "GET" &&
          (normApiPath === "/api/fleet/capacity" ||
            normApiPath === "/fleet/capacity")) ||
          (req.method === "POST" &&
            (normApiPath === "/api/mcp" || normApiPath === "/mcp")));
      const isStationMuseEndpoint =
        !isAbsoluteForwardProxy &&
        Boolean(auth.ok) &&
        isMuseAgentAllowedPath(req.method, normApiPath) &&
        isClientKeyAllowedForMuse(auth.entry);
      const isAdmin =
        !isSessionViewer &&
        !isSessionOperator &&
        (isSessionAdmin ||
          (config.proxy?.apiKey
            ? safeKeyEqual(clientKey, config.proxy.apiKey)
            : !config.proxy?.clientKeys?.length &&
              isLoopbackAddr(req.socket.remoteAddress) &&
              !isForwardedRequest(req.headers)));
      if (
        managementPath &&
        !isPublicAuthAction &&
        !isAdmin &&
        !isOperatorAllowed &&
        !(isSessionViewer && isViewerAllowedPath) &&
        !isStationReadOnlyEndpoint &&
        !isStationMuseEndpoint
      ) {
        const isMcpUnauth =
          (normApiPath === "/api/mcp" || normApiPath === "/mcp") &&
          !clientKey &&
          !isSessionAdmin &&
          !isSessionOperator &&
          !isSessionViewer;
        res.writeHead(isMcpUnauth ? 401 : 403, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(
          JSON.stringify({
            ok: false,
            error: isMcpUnauth
              ? "authentication required"
              : isSessionOperator
                ? "administrator role required"
                : "administrator key required",
          }),
        );
        return;
      }
      if (
        (managementPath ||
          isOperatorAllowed ||
          (isSessionViewer && isViewerAllowedPath)) &&
        !isSameOriginControlRequest(req)
      ) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: "cross-origin management request refused",
          }),
        );
        return;
      }
      if (isSessionViewer && (!clientKey || !auth.ok) && !isViewerAllowedPath && !isPublicAuthAction) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: "read-only viewer cannot invoke proxy API",
          }),
        );
        return;
      }
      if (isSessionOperator && (!clientKey || !auth.ok) && !isOperatorAllowed && !isPublicAuthAction) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: "operator session cannot invoke proxy data plane without a client key",
          }),
        );
        return;
      }
      if (managementPath) res.setHeader("Cache-Control", "no-store");
      const isReadOnlyTrace =
        normApiPath === "/api/routing/trace" ||
        normApiPath === "/routing/trace" ||
        normApiPath === "/api/alerts/test" ||
        normApiPath === "/alerts/test" ||
        normApiPath === "/api/workstations/sync-manifest" ||
        normApiPath === "/workstations/sync-manifest" ||
        normApiPath === "/api/mcp" ||
        normApiPath === "/mcp";
      if (
        (managementPath || normApiPath.startsWith("/agy/")) &&
        !isPublicAuthAction &&
        !isReadOnlyTrace &&
        ["POST", "PUT", "PATCH", "DELETE"].includes(req.method)
      ) {
        const origEnd = res.end.bind(res);
        let invalidated = false;
        res.end = (...endArgs) => {
          if (!invalidated && res.statusCode < 400) {
            invalidated = true;
            invalidateStatusCache();
          }
          return origEnd(...endArgs);
        };
      }
      if (auth.entry) {
        const policy = clientUsage.checkQuota(auth.client, auth.entry);
        if (!policy.allowed) {
          denyClientPolicy(res, policy);
          return;
        }
      }

      // Control-plane mutations are refused when the request was issued by a web
      // page. The gate above exempts loopback from the API key, so without this
      // any site the operator happens to visit can POST here cross-origin: a
      // `fetch(..., {mode:'no-cors', body})` with a text/plain content type is a
      // CORS "simple request", so no preflight is sent and the request lands.
      // The page cannot read the reply, but the side effect is the point —
      // forcing the whole fleet onto one named account is a targeted quota
      // drain, and reload is reachable the same way.
      //
      // Origin (and Sec-Fetch-Site) are set by the browser and cannot be
      // forged from page JavaScript, while curl and the CLI send neither — so
      // this costs legitimate callers nothing. Deliberately not a content-type
      // requirement, which would also close the hole but would break the
      // documented `curl -X POST .../agentlb/reload` that sends no body.
      const crossOrigin = !isSameOriginControlRequest(req);
      if (
        crossOrigin &&
        req.method === "POST" &&
        (req.url || "").startsWith("/agent-lb/")
      ) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error:
              "cross-origin request refused: the control plane is not reachable from a web page",
          }),
        );
        return;
      }

      // Forward-proxy request (HTTP_PROXY): an absolute-form URL is a tool
      // proxying plain HTTP to some host. Account logic is only for hosts we
      // manage (the Anthropic upstream, which is HTTPS-only and never arrives
      // this way); forward anything else transparently instead of hijacking it.
      // Dispatched BEFORE the loopback-only checks below: a page cannot make a
      // browser emit an absolute-form request line, the relay injects no fleet
      // credential, and its Host header names the TARGET, not this proxy.
      if (/^https?:\/\//i.test(req.url || "")) {
        if (!relayPolicyAllowed(auth, clientUsage)) {
          denyClientPolicy(res, {
            error: "restricted keys cannot use a general-purpose relay",
          });
          return;
        }
        relayHttpForward(req, res);
        return;
      }

      // AGY (Google) accounts: dashboard management and station credentials.
      if (
        normApiPath.startsWith("/api/agy/") ||
        normApiPath.startsWith("/agy/")
      ) {
        if (normApiPath === "/agy/quota-status" && !isSameOriginControlRequest(req)) {
          res.writeHead(403, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: "cross-site control requests are forbidden",
            }),
          );
          return;
        }
        if (isSessionViewer && req.method === "GET" && normApiPath === "/api/agy/accounts") {
          if (agyDisabled()) {
            const avail = resolveAgyAvailability(config, { hooks });
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", Vary: "Cookie" });
            res.end(JSON.stringify(sanitizeAgyForViewer({ enabled: avail.enabled, visible: avail.visible, accounts: [], models: [] })));
            return;
          }
          const agy = ensureAgy();
          const agyAvailability = resolveAgyAvailability(config, { store: agy.store, hooks });
          const models = (await listAgyModelsBounded(agy.catalog).catch(() => [])).map((m) => m.id);
          const accounts = agy.store.list({ includeCliQuota: true }).map((a) => ({
            ...a,
            busy: Number(agy.pool?.busy?.(a.id)) || 0,
            modelCatalog: agy.catalog?.accountSummary ? agy.catalog.accountSummary(a.id) : null,
          }));
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", Vary: "Cookie" });
          res.end(
            JSON.stringify(
              sanitizeAgyForViewer({
                enabled: agyAvailability.enabled,
                visible: agyAvailability.visible,
                pinned: agy.store.data?.pinned || null,
                accounts,
                models,
              }),
            ),
          );
          return;
        }
        if (agyDisabled()) {
          if (
            await handleAgyRoute(req, res, {
              normApiPath,
              auth,
              isAdmin,
              clientKey,
              clientUsage,
              availability: resolveAgyAvailability(config, { hooks }),
            })
          ) {
            return;
          }
          res.writeHead(404, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: "AGY is disabled in config (agy.enabled: false)",
            }),
          );
          return;
        }
        const agy = ensureAgy();
        const agyAvailability = resolveAgyAvailability(config, {
          store: agy.store,
          hooks,
        });
        agyLogins ||= new AgyLoginManager({
          command: resolveAgyCommand(config),
          store: agy.store,
        });
        if (
          await handleAgyRoute(req, res, {
            normApiPath,
            auth,
            isAdmin,
            clientKey,
            clientUsage,
            analyticsStore,
            store: agy.store,
            logins: agyLogins,
            pool: agy.pool,
            catalog: agy.catalog,
            testAccount: (id) => testAgyAccount({ ...agy, id }),
            refreshSubscription: agySubscriptionRefresh,
            checks: agyChecks,
            availability: agyAvailability,
            trustedProxies: resolveTrustedProxies(config.proxy),
            hostResolver,
          })
        )
          return;
      }

      // A request admitted ONLY by the loopback exemption — no valid key — is
      // held to two more conditions. Both target the same actor: a web page in
      // the operator's browser, whose requests are loopback-sourced too. A
      // caller that presented a valid key has proven itself and skips both.
      if (!auth.ok && !(isSessionViewer && isViewerAllowedPath)) {
        // Cross-origin, for every method and path this time. The control-plane
        // gate above covers its mutations, but the same no-cors trick reaches
        // POST /v1/messages, where the proxy injects a fleet credential (a quota
        // drain, with prompt content booked to the operator), and a GET of
        // /agentlb/status is unreadable to the page only for as long as no
        // CORS header ever leaks. Same browser-set headers, same zero cost to
        // curl, the CLI and Node clients, which send neither.
        if (crossOrigin) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "permission_error",
                message:
                  "cross-origin request refused: a web page cannot use the proxy without a key",
              },
            }),
          );
          return;
        }
        // DNS rebinding. A page at attacker.example whose name flips to
        // 127.0.0.1 sends requests that are loopback-sourced AND same-origin as
        // far as the browser can tell, and it can read the answers. What it
        // cannot forge is the Host header, which the browser derives from its
        // own URL bar — so a key-less loopback request must name this machine.
        if (
          !isLocalHostHeader(
            req.headers.host ?? req.headers[":authority"],
            config.proxy?.host,
            config.proxy?.allowedHosts,
            config.proxy,
          )
        ) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "permission_error",
                message:
                  "request refused: the Host header does not name this proxy",
              },
            }),
          );
          return;
        }
      }

      // T3 Code HTTP quota source endpoint (https://github.com/pingdotgg/t3code)
      // Returns `{ version: 1, accounts: [...] }` with privacy-safe pooled quotas
      // and the caller's own key USD budget, scoped to `allowedProviders`.
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        (normApiPath === "/api/t3code/usage" || normApiPath === "/t3code/usage")
      ) {
        if (
          bearerKey &&
          !auth.ok &&
          !isSessionAdmin &&
          !isSessionOperator &&
          !isSessionViewer
        ) {
          res.writeHead(401, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(
            req.method === "HEAD"
              ? undefined
              : JSON.stringify({
                  type: "error",
                  error: {
                    type: "authentication_error",
                    message: "Invalid proxy API key",
                  },
                }),
          );
          return;
        }
        const query = new URL(req.url, "http://localhost").searchParams;
        const accountStatus = accountManager.getStatus({
          compact: true,
          clientKeyName: accountClientName(req.tcClientEntry, config.proxy),
        });
        let agyAccounts = null;
        if (!agyDisabled() && (agyStore || hooks.agyStore || config.agy?.enabled === true)) {
          try {
            const agy = ensureAgy();
            const rawAgy = agy.store.list({ includeCliQuota: true });
            agyAccounts = buildAgyQuotaStatus(rawAgy, agy.store.data?.events || [], {
              now: typeof agy.store.now === "function" ? agy.store.now() : Date.now(),
              pinned: agy.store.data?.pinned || null,
            }).accounts;
          } catch {
            agyAccounts = null;
          }
        }
        const clientBudget = req.tcClientEntry
          ? clientUsage.evaluateBudgets([req.tcClientEntry])[0] || null
          : null;
        const payload = buildT3CodeUsageResponse({
          accountStatus,
          agyAccounts,
          clientEntry: req.tcClientEntry,
          clientBudget,
          query,
        });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(req.method === "HEAD" ? undefined : JSON.stringify(payload));
        return;
      }

      // Codex models endpoint — live verification for Codex CLI & setup scripts
      const codexPathname = req.url.split("?")[0];
      if (
        req.method === "GET" &&
        (codexPathname === "/backend-api/codex/models" ||
          codexPathname === "/backend-api/codex/v1/models" ||
          codexPathname === "/v1/models" ||
          codexPathname === "/models")
      ) {
        const query = new URL(req.url, 'http://localhost').searchParams;
        const clientVersion = codexModelClientVersion(req, query, config);
        const clientKeyName = accountClientName(req.tcClientEntry, config.proxy);
        const agyCatalog = getAgyModelCatalog();
        const [liveModels, geminiModels] = await Promise.all([
          providerModelCatalog.list(clientVersion, clientKeyName),
          agyCatalog ? listAgyModelsBounded(agyCatalog).catch(() => []) : Promise.resolve([]),
        ]);
        const metadata = new Map(MODEL_METADATA.map(m => [m.id, m]));
        const listedModels = liveModels.map(m => ({
          ...metadata.get(m.id), ...m,
          ...(m.context_window ? { max_input_tokens: m.max_input_tokens || m.context_window } : {}),
          ...(m.max_output_tokens ? { max_tokens: m.max_output_tokens } : {}),
        }));
        for (const g of geminiModels) {
          listedModels.push({
            id: g.id, name: g.name, display_name: g.name, description: g.name,
            provider: 'agy', context_window: AGY_CONTEXT_WINDOW, max_tokens: AGY_MAX_TOKENS,
          });
        }
        const liveMuseCfg = resolveMuseConfig();
        if (liveMuseCfg?.enabled) {
          for (const mm of listAvailableMuseModels(museStore.listPublic())) {
            listedModels.push({ ...mm });
          }
        }
        const defaultReasoningLevels = [
          {
            effort: "low",
            description: "Fast responses with lighter reasoning",
          },
          { effort: "medium", description: "Balances speed with reasoning" },
          {
            effort: "high",
            description: "Deeper reasoning for complex problems",
          },
          { effort: "xhigh", description: "Maximum reasoning effort" },
          {
            effort: "max",
            description: "Highest reasoning effort for the hardest problems",
          },
        ];
        const modelsList = listedModels.map((m, idx) => {
          const maxInput = m.max_input_tokens || m.context_window || 1000000;
          const maxOutput = m.max_tokens || m.max_output_tokens || 128000;
          return {
            ...m,
            id: m.id,
            object: "model",
            type: "model",
            name: m.name,
            display_name: m.display_name || m.name,
            slug: m.id,
            description: m.description || m.name,
            base_instructions: m.base_instructions || m.description || m.name,
            priority: typeof m.priority === "number" ? m.priority : idx + 1,
            support_verbosity: m.support_verbosity ?? true,
            default_verbosity: m.default_verbosity || "low",
            apply_patch_tool_type: m.apply_patch_tool_type || "freeform",
            web_search_tool_type: m.web_search_tool_type || "text_and_image",
            truncation_policy: m.truncation_policy || {
              mode: "tokens",
              limit: 10000,
            },
            supports_image_detail_original:
              m.supports_image_detail_original ?? true,
            additional_speed_tiers: m.additional_speed_tiers || [],
            service_tiers: m.service_tiers || [],
            availability_nux: m.availability_nux || null,
            upgrade: m.upgrade || null,
            model_messages: m.model_messages || null,
            include_skills_usage_instructions:
              m.include_skills_usage_instructions ?? false,
            include_plugin_usage_instructions:
              m.include_plugin_usage_instructions ?? false,
            include_apps_usage_instructions:
              m.include_apps_usage_instructions ?? false,
            default_reasoning_summary: m.default_reasoning_summary || "none",
            comp_hash: m.comp_hash || "3000",
            effective_context_window_percent:
              m.effective_context_window_percent || 95,
            experimental_supported_tools: m.experimental_supported_tools || [
              "send_user_message_async",
              "clock",
            ],
            input_modalities: m.input_modalities || ["text", "image"],
            supports_search_tool: m.supports_search_tool ?? true,
            supports_experimental_context: m.supports_experimental_context ?? false,
            use_responses_lite: m.use_responses_lite ?? true,
            node_repl_auto_review_required:
              m.node_repl_auto_review_required ?? true,
            node_repl_disabled: m.node_repl_disabled ?? false,
            tool_mode: m.tool_mode || "code_mode_only",
            multi_agent_version: m.multi_agent_version || "v2",
            multi_agent_reasoning_effort:
              m.multi_agent_reasoning_effort || "xhigh",
            context_window: m.context_window || maxInput,
            max_input_tokens: m.max_input_tokens || m.context_window || 1000000,
            max_tokens: maxOutput,
            max_output_tokens: maxOutput,
            default_reasoning_level:
              m.default_reasoning_level ?? (m.default_effort !== undefined ? m.default_effort : "medium"),
            supported_reasoning_levels:
              m.supported_reasoning_levels ||
              (m.default_effort === null ? [] : defaultReasoningLevels),
            latency: m.latency || null,
            reliable_knowledge_cutoff: m.reliable_knowledge_cutoff || null,
            pricing: m.pricing || null,
            shell_type: "unified_exec",
            visibility: m.visibility || "list",
            supported_in_api: m.supported_in_api ?? true,
            capabilities: m.capabilities || {
              batch: { supported: m.batch_max_output_tokens !== "unsupported" },
              citations: { supported: true },
              code_execution: { supported: true },
              context_management: {
                supported: true,
                compact_20260112: { supported: true },
                clear_thinking_20251015: { supported: true },
              },
              effort: {
                supported: m.default_effort !== null,
                low: { supported: true },
                medium: { supported: true },
                high: { supported: true },
                xhigh: { supported: true },
                max: { supported: true },
              },
              image_input: { supported: true },
              pdf_input: { supported: true },
              structured_outputs: { supported: true },
              thinking: {
                supported: !(
                  m.thinking &&
                  m.thinking.adaptive === "no" &&
                  m.thinking.extended === "no"
                ),
                types: {
                  adaptive: {
                    supported: !(m.thinking && m.thinking.adaptive === "no"),
                  },
                  extended: {
                    supported: !!(m.thinking && m.thinking.extended === "yes"),
                  },
                },
              },
            },
          };
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: modelsList,
            models: modelsList,
            has_more: false,
            catalog: providerModelCatalog.status?.(clientVersion, clientKeyName),
            clientVersions: getObservedClientVersions(),
          }),
        );
        return;
      }

      if (req.method === "GET" && normApiPath === "/alerts") {
        const alerts = alertEngine.evaluate();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            alerts,
            evaluatedAt: new Date().toISOString(),
            firingCount: alerts.filter((a) => a.firing).length,
          }),
        );
        return;
      }
      if (req.method === "GET" && normApiPath === "/metrics") {
        const now = Date.now();
        const { openCircuitBreakers, drainingAccounts } =
          getOperationalCounts(now);
        const fleetCapacity = computeFleetCapacity({
          accountManager,
          agyAccounts: readAgyAccountsReadOnly(),
          now,
        });
        let promptCache = null;
        try {
          promptCache =
            analyticsStore.query({ range: "24h", now })?.promptCache || null;
        } catch {
          promptCache = null;
        }
        res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4" });
        res.end(
          metricsFor(config).render({
            openCircuitBreakers,
            drainingAccounts,
            promptCache,
            fleetCapacity,
            alerts: alertEngine.evaluate(),
          }),
        );
        return;
      }
      // Ready endpoint (liveness & drain readiness probe)
      if (
        req.method === "GET" &&
        (normApiPath === "/ready" ||
          normApiPath === "/api/ready" ||
          req.url === "/ready")
      ) {
        if (drainState.isDraining) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              ready: false,
              draining: true,
              activeRequests: drainState.activeRequests,
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            ready: true,
            draining: false,
            activeRequests: drainState.activeRequests,
          }),
        );
        return;
      }

      // Status endpoint
      if (
        req.method === "GET" &&
        (normApiPath === "/status" || normApiPath === "/api/status")
      ) {
        if (isSessionViewer) {
          const rawStatus = accountManager.getStatus({
            sessionDetail: false,
            compact: true,
          });
          const extra = hooks.getStatusExtra?.() || {};
          const viewerPayload = sanitizeStatusForViewer(
            { ...extra, ...rawStatus },
            { clientUsage, config, viewerUser },
          );
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            Vary: "Cookie",
          });
          res.end(JSON.stringify(viewerPayload));
          return;
        }
        const searchParams = new URL(
          req.url || rawPath,
          "http://localhost",
        ).searchParams;
        const prettyParam = searchParams.get("pretty");
        const pretty = prettyParam === "1" || prettyParam === "true";
        const compactParam = searchParams.get("compact");
        const compact = compactParam === "1" || compactParam === "true";
        let sessionsLimit = 100;
        if (searchParams.has("sessionsLimit")) {
          const rawLimit = searchParams.get("sessionsLimit");
          if (rawLimit !== null && rawLimit.trim() !== "") {
            const parsedLimit = Number.parseInt(rawLimit, 10);
            if (Number.isFinite(parsedLimit)) {
              sessionsLimit = Math.max(0, Math.min(1000, parsedLimit));
            }
          }
        }
        let sessionsOffset = 0;
        if (searchParams.has("sessionsOffset")) {
          const rawOffset = searchParams.get("sessionsOffset");
          if (rawOffset !== null && rawOffset.trim() !== "") {
            const parsedOffset = Number.parseInt(rawOffset, 10);
            if (Number.isFinite(parsedOffset)) {
              sessionsOffset = Math.max(
                0,
                Math.min(Number.MAX_SAFE_INTEGER, parsedOffset),
              );
            }
          }
        }
        const storageEncryption = isAdmin ? getStorageEncryptionStatus() : null;
        const keyParts = {
          isAdmin,
          pretty,
          compact,
          sessionDetail: !compact && config.proxy?.sessionDetail === true,
          sessionsLimit,
          sessionsOffset,
          encKey: storageEncryption ? `${storageEncryption.enabled}:${storageEncryption.source || ''}:${storageEncryption.kekId || ''}` : 'hidden',
        };
        const entry = statusCache.getOrBuild(keyParts, () => {
          const status = enrichStatusHosts(
            accountManager.getStatus({
              sessionDetail: keyParts.sessionDetail,
              sessionsLimit,
              sessionsOffset,
              compact,
            }),
          );
          const extra = hooks.getStatusExtra?.() || {};
          const clientKeys = (config.proxy?.clientKeys || []).map((k) => ({
            name: k.name,
            // Never include the credential itself in a status snapshot.  The
            // administrator-only key-management endpoint returns the same
            // masked representation and is the sole place where a newly minted
            // key is returned once, at creation time.
            key: maskSecret(k.key),
            created: k.created || null,
            allowCredentialRelay: k.allowCredentialRelay === true,
          }));
          return {
            ...extra,
            ...status,
            clientKeys,
            draining: drainState.isDraining,
            activeRequests: drainState.activeRequests,
            upstreamPool: upstreamPoolStatus(),
            autoHealthCheck: healthChecker.getStatus({ historyLimit: 15 }),
            ...(storageEncryption ? { storageEncryption } : {}),
          };
        });
        const headers = {
          "Cache-Control": "no-store",
          ETag: entry.etag,
          Vary: "Authorization, X-Api-Key, Cookie",
        };
        if (
          statusCache.matchesIfNoneMatch(
            req.headers["if-none-match"],
            entry.etag,
          )
        ) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json", ...headers });
        // Counters only: how full the upstream admission gate is (see
        // upstream-fetch.js), never which origins or requests.
        res.end(entry.json);
        return;
      }

      // Tier-weighted fleet quota for lightweight consumers such as a shell or
      // Claude Code status line. Unlike /agentlb/status this omits routing,
      // usage counters and server diagnostics, and never reaches upstream.
      if (
        req.method === "GET" &&
        (req.url === "/agent-lb/quota" ||
          req.url === "/claude-lb/quota" ||
          req.url === "/quota" ||
          req.url === "/api/quota")
      ) {
        const extra = hooks.getQuotaExtra?.() || {};
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            { ...accountManager.getQuotaSummary(), ...extra },
            null,
            2,
          ),
        );
        return;
      }

      // Reload endpoint — re-sync accounts from config without a restart. This
      // is the headless equivalent of pressing 'R' in the TUI. Local control
      // only (no upstream calls); the auth gate above already applies.
      if (
        req.method === "POST" &&
        (rawPath === "/agent-lb/reload" ||
          rawPath === "/claude-lb/reload" ||
          rawPath === "/reload" ||
          rawPath === "/api/reload")
      ) {
        if (!hooks.reload) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "reload not supported" }));
          return;
        }
        try {
          const added = await hooks.reload();
          await leafCertManager.refreshHosts().catch((e) => {
            console.error("[AgentLB] MITM cert refresh failed:", e.message);
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, added: added || 0 }));
        } catch (err) {
          // The reason belongs in the log, not the reply: a reload failure
          // names config paths and account details, and this endpoint is
          // reachable by anyone holding a client key.
          console.error("[AgentLB] Reload failed:", err.message);
          const isInvalidConfig =
            err?.code === AGENTLB_INVALID_CONFIG ||
            err?.statusCode === 400 ||
            err instanceof SyntaxError;
          res.writeHead(isInvalidConfig ? 400 : 500, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: isInvalidConfig
                ? "invalid configuration; see the proxy log"
                : "reload failed; see the proxy log",
            }),
          );
        }
        return;
      }

      // Probe endpoint — force a fleet-wide quota and spend probe on demand.
      if (
        req.method === "POST" &&
        (req.url === "/agent-lb/probe" ||
          req.url === "/agent-lb/api/probe" ||
          req.url === "/claude-lb/probe" ||
          req.url === "/claude-lb/api/probe" ||
          req.url === "/probe" ||
          req.url === "/api/probe")
      ) {
        if (!hooks.probeQuota) {
          res.writeHead(501, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "probe not supported" }));
          return;
        }
        try {
          await hooks.probeQuota();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          console.error("[AgentLB] Probe failed:", err.message);
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: "probe failed; see the proxy log",
            }),
          );
        }
        return;
      }

      // Pull latest agent-lb code and scripts from GitHub repo
      if (
        req.method === "POST" &&
        (req.url === "/agent-lb/api/setup/pull" ||
          req.url === "/claude-lb/api/setup/pull" ||
          req.url === "/api/setup/pull")
      ) {
        if (pullInFlight) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: "git pull already in progress" }),
          );
          return;
        }
        pullInFlight = true;
        const repoDir = join(__dirname, "..");
        try {
          runExecFile(
            "git",
            ["pull"],
            {
              cwd: repoDir,
              timeout: 60_000,
              maxBuffer: 256 * 1024,
              env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
            },
            (err, stdout, stderr) => {
              pullInFlight = false;
              if (err) {
                const timedOut = Boolean(err.killed || err.code === "ETIMEDOUT");
                console.error(
                  "[AgentLB] /api/setup/pull failed:",
                  err.message,
                  stderr ? String(stderr).trim() : "",
                );
                res.writeHead(500, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    ok: false,
                    error: timedOut
                      ? "git pull timed out"
                      : "git pull failed; see server logs",
                  }),
                );
              } else {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({ ok: true, output: String(stdout || "").trim() }),
                );
              }
            },
          );
        } catch (err) {
          pullInFlight = false;
          console.error(
            "[AgentLB] /api/setup/pull failed:",
            err?.message || String(err),
          );
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: "git pull failed; see server logs",
              }),
            );
          }
        }
        return;
      }

      // Switch endpoint — make one account the preferred one, the headless
      // equivalent of picking it with 's' in the TUI. Both do the same single
      // thing: move currentIndex. That is a preference, and a weak one: _select
      // abandons it as soon as the account is unavailable, and also whenever any
      // available account carries a strictly lower priority value. So the answer
      // reports whether the choice will actually take effect rather than only
      // that it was recorded. Body:
      // {"account": "<name|email|accountUuid|accountUuid/orgUuid|orgUuid>"}.
      // Local control only (no upstream calls); the auth gate above applies.
      if (
        req.method === "POST" &&
        (req.url === "/agent-lb/switch" ||
          req.url === "/claude-lb/switch" ||
          req.url === "/switch" ||
          req.url === "/api/switch")
      ) {
        const names = () => (accountManager.accounts || []).map((a) => a.name);
        let target;
        try {
          const raw = await readControlBody(req);
          target = JSON.parse(raw || "{}")?.account;
        } catch (err) {
          // Say which of the two it was, but never echo the parser's own message
          // back to a caller — that is our internals, not their input.
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }
        if (typeof target !== "string" || !target.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: 'missing "account"',
              accounts: names(),
            }),
          );
          return;
        }
        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: `no such account "${target}"`,
              accounts: names(),
            }),
          );
          return;
        }

        const targetAcct = accountManager.accounts[index];
        const targetProv = providerOf(targetAcct);

        // Under list-order primacy, switching to an account sets it as #1 in its provider
        if (Array.isArray(accountManager.accounts)) {
          const siblings = accountManager.accounts.filter(
            (a) => providerOf(a) === targetProv,
          );
          siblings.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
          const newOrder = [
            targetAcct.name,
            ...siblings
              .filter((a) => a.name !== targetAcct.name)
              .map((a) => a.name),
          ];
          newOrder.forEach((n, prio) => {
            const acc = accountManager.accounts.find((a) => a.name === n);
            if (acc) acc.priority = prio;
          });

          await atomicConfigUpdate((disk) => {
            if (!disk.accounts) return;
            for (const dAcct of disk.accounts) {
              const idx = newOrder.indexOf(dAcct.name);
              if (idx !== -1) dAcct.priority = idx;
            }
            disk.accounts.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
          }).catch(() => {});

          if (config.accounts) {
            for (const cAcct of config.accounts) {
              const idx = newOrder.indexOf(cAcct.name);
              if (idx !== -1) cAcct.priority = idx;
            }
            config.accounts.sort(
              (a, b) => (a.priority ?? 0) - (b.priority ?? 0),
            );
          }

          accountManager.accounts.sort(
            (a, b) => (a.priority ?? 0) - (b.priority ?? 0),
          );
          accountManager.accounts.forEach((a, i) => {
            a.index = i;
          });
        }

        if (typeof accountManager.selectActiveAccount === "function") {
          accountManager.routeCursors?.clear();
          accountManager.providerCursors?.clear();
          accountManager.selectActiveAccount();
        } else {
          accountManager.setCurrentAccount(0);
        }

        const newIdx = accountManager.accounts.findIndex(
          (a) => a.name === targetAcct.name,
        );
        const effectiveIdx = newIdx !== -1 ? newIdx : index;
        const name = accountManager.accounts[effectiveIdx].name;
        const { eligible, reason } = accountManager.eligibility(effectiveIdx);
        console.log(
          `[AgentLB] Switched to account "${name}" (promoted to #1 in list)` +
            (eligible ? "" : ` — ${reason}, so rotation will not use it`),
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            account: name,
            eligible,
            ...(reason ? { reason } : {}),
          }),
        );
        return;
      }

      // Auth verification & session endpoints for dashboard
      if (
        req.method === "GET" &&
        (normApiPath === "/api/auth/verify" ||
          normApiPath === "/api/auth/session")
      ) {
        if (isSessionViewer) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              authenticated: true,
              passwordRequired: true,
              role: "viewer",
              isPrimary: false,
              username: viewerUser.username,
              clientName: viewerUser.clientName || null,
            }),
          );
          return;
        }

        if (isSessionOperator) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              authenticated: true,
              passwordRequired: true,
              role: "operator",
              isPrimary: false,
              username: scopedUserRecord.username,
              clientName: scopedUserRecord.clientName || null,
            }),
          );
          return;
        }

        if (isSessionAdmin) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              authenticated: true,
              passwordRequired: true,
              role: "admin",
              isPrimary: !sessionAuth.scopedUser,
              username: sessionAuth.username,
              clientName: scopedUserRecord?.clientName || sessionAuth.username,
            }),
          );
          return;
        }

        if (isTrustedOrigin) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              authenticated: true,
              passwordRequired: false,
              role: "admin",
              fromTailnet: true,
            }),
          );
          return;
        }

        const hasAdminKey = Boolean(config.proxy?.apiKey);
        const isMaster =
          clientKey && safeKeyEqual(clientKey, config.proxy.apiKey);
        if (!hasAdminKey || isMaster) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              authenticated: true,
              passwordRequired: true,
              role: "admin",
              isPrimary: Boolean(isMaster),
              clientName: isMaster ? "admin" : null,
            }),
          );
          return;
        }
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            authenticated: false,
            passwordRequired: true,
            error:
              "Wymagana autoryzacja (podaj login i hasło lub klucz API)",
          }),
        );
        return;
      }

      let authBody;
      if (req.method === "POST" && ["/api/auth/login", "/api/auth/forgot-password", "/api/auth/reset-password"].includes(normApiPath)) {
        const clientIp = resolveClientIp(req, resolveTrustedProxies(config.proxy));
        const retryAfter = (normApiPath === "/api/auth/login" ? authLimiter : resetLimiter).take(clientIp);
        if (retryAfter) {
          res.writeHead(429, { "Content-Type": "application/json", "Retry-After": String(retryAfter) });
          res.end(JSON.stringify({ ok: false, error: "Too many authentication attempts" }));
          return;
        }
        try {
          authBody = await readControlJson(req);
          const fields = ["username", "user", "password", "key", "target", "email", "code", "token", "pin", "newPassword"];
          if (!authBody || typeof authBody !== "object" || Array.isArray(authBody) ||
              fields.some(key => authBody[key] != null && (typeof authBody[key] !== "string" || Buffer.byteLength(authBody[key]) > 1024))) {
            throw new Error("invalid auth body");
          }
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid authentication request" }));
          return;
        }
      }

      if (req.method === "POST" && normApiPath === "/api/auth/login") {
        const body = authBody;
        const username = (body.username || body.user || "").trim();
        const candidate = body.password || body.key || clientKey || "";
        const hasAdminKey = Boolean(config.proxy?.apiKey);
        const webAuth = config.proxy?.webAuth || {};
        const expectedUser = (webAuth.username || "admin").trim();
        const passwordHash = webAuth.passwordHash;

        let authenticated = false;
        let authUser = null;
        let shouldMigrate = false;

        // 1. Check webAuth username and password
        const verifyResult =
          !username || username.toLowerCase() === expectedUser.toLowerCase()
            ? await verifyPasswordDetailed(candidate, passwordHash, config.proxy?.apiKey)
            : { ok: false, matchedBy: null, needsMigration: false };
        if (verifyResult.ok) {
          authenticated = true;
          authUser = expectedUser;
          shouldMigrate =
            verifyResult.matchedBy === "bcrypt" && verifyResult.needsMigration;
        }

        // 2. Check master admin apiKey directly
        if (!authenticated && hasAdminKey && safeKeyEqual(candidate, config.proxy.apiKey)) {
          authenticated = true;
          authUser = "admin";
        }

        // 3. Check scoped RBAC users (admin, operator, viewer — username + password only; never accepts admin apiKey)
        let scopedMatch = null;
        if (!authenticated && username && Array.isArray(webAuth.users) && webAuth.users.length) {
          const found = webAuth.users.find(
            (u) => u && typeof u.username === "string" && u.username.toLowerCase() === username.toLowerCase(),
          );
          if (found && !found.disabled && found.passwordHash) {
            const expectedHash = found.passwordHash;
            const userVerify = await verifyPasswordDetailed(candidate, expectedHash, null);
            if (userVerify.ok) {
              const latest = (config.proxy?.webAuth?.users || []).find(
                (u) => u && typeof u.username === "string" && u.username.toLowerCase() === found.username.toLowerCase(),
              );
              if (latest && !latest.disabled && latest.passwordHash === expectedHash) {
                scopedMatch = latest;
              }
            }
          }
        }

        if (scopedMatch) {
          const loginTs = Date.now();
          const matchedRole = normalizeUserRole(scopedMatch.role);
          const prevCount =
            typeof scopedMatch.loginCount === "number" &&
            Number.isFinite(scopedMatch.loginCount) &&
            scopedMatch.loginCount >= 0
              ? Math.floor(scopedMatch.loginCount)
              : 0;
          let nextCount = prevCount + 1;
          scopedMatch.lastLoginAt = loginTs;
          scopedMatch.loginCount = nextCount;
          let loginAuditEntry = null;
          try {
            await atomicConfigUpdate((disk) => {
              const list = disk.proxy?.webAuth?.users;
              if (!Array.isArray(list)) return;
              const target = list.find(
                (u) =>
                  u &&
                  typeof u.username === "string" &&
                  u.username.toLowerCase() === scopedMatch.username.toLowerCase(),
              );
              if (!target) return;
              const diskCount =
                typeof target.loginCount === "number" &&
                Number.isFinite(target.loginCount) &&
                target.loginCount >= 0
                  ? Math.floor(target.loginCount)
                  : 0;
              nextCount = diskCount + 1;
              target.loginCount = nextCount;
              target.lastLoginAt = loginTs;
              loginAuditEntry = appendAuditEntry(disk.proxy.webAuth, {
                actor: scopedMatch.username,
                action: "user.login",
                target: scopedMatch.username,
                role: matchedRole,
                details: scopedMatch.clientName ? `station=${scopedMatch.clientName}` : null,
              });
            });
            scopedMatch.loginCount = nextCount;
            scopedMatch.lastLoginAt = loginTs;
            if (loginAuditEntry && config?.proxy?.webAuth) {
              pushAuditEntry(config.proxy.webAuth, { ...loginAuditEntry });
            }
          } catch (err) {
            console.warn(
              "[AgentLB] Failed to persist scoped user login stats:",
              err?.message || err,
            );
          }
          const secure = shouldUseSecureCookie(req, config, {
            isTrustedProxy,
            trustedProxies: resolveTrustedProxies(config.proxy),
          });
          const sessionCookie = serializeSessionCookie(
            scopedMatch.username,
            sessionSecret(),
            undefined,
            {
              secure,
              role: matchedRole,
              scopedUser: true,
              tokenVersion: userTokenVersion(scopedMatch),
            },
          );
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Set-Cookie": sessionCookie,
          });
          res.end(
            JSON.stringify({
              ok: true,
              authenticated: true,
              role: matchedRole,
              isPrimary: false,
              username: scopedMatch.username,
              clientName: scopedMatch.clientName || null,
            }),
          );
          return;
        }

        if (authenticated) {
          let migratedTo = null;
          if (shouldMigrate && passwordHash) {
            try {
              const migratedHash = await migrateLegacyPasswordHash(candidate);
              let persisted = false;
              await atomicConfigUpdate((disk) => {
                if (disk.proxy?.webAuth?.passwordHash === passwordHash) {
                  disk.proxy.webAuth.passwordHash = migratedHash;
                  persisted = true;
                }
              });
              if (persisted && config.proxy?.webAuth?.passwordHash === passwordHash) {
                config.proxy.webAuth.passwordHash = migratedHash;
                migratedTo = migratedHash;
              }
            } catch (err) {
              console.warn(
                "[AgentLB] Failed to persist scrypt password migration:",
                err?.message || "unknown error",
              );
            }
          }
          // Reject if a concurrent password change/reset rotated passwordHash while login was in flight.
          const currentPasswordHash = config.proxy?.webAuth?.passwordHash;
          const usedPasswordHash =
            verifyResult.matchedBy === "scrypt" || verifyResult.matchedBy === "bcrypt";
          if (
            usedPasswordHash &&
            currentPasswordHash !== passwordHash &&
            (!migratedTo || currentPasswordHash !== migratedTo)
          ) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: "Invalid credentials",
              }),
            );
            return;
          }
          const secure = shouldUseSecureCookie(req, config, {
            isTrustedProxy,
            trustedProxies: resolveTrustedProxies(config.proxy),
          });
          const sessionCookie = serializeSessionCookie(
            authUser,
            sessionSecret(),
            undefined,
            { secure },
          );
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Set-Cookie": sessionCookie,
          });
          res.end(
            JSON.stringify({
              ok: true,
              authenticated: true,
              role: "admin",
              isPrimary: true,
              clientName: authUser,
            }),
          );
          return;
        }

        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            authenticated: false,
            error: "Nieprawidłowy login lub hasło",
          }),
        );
        return;
      }

      if (req.method === "POST" && normApiPath === "/api/auth/forgot-password") {
        const body = authBody;
        const target = (body.target || body.username || body.email || "").trim();
        const result = await requestPasswordReset(target, config);
        res.writeHead(result.ok ? 200 : 400, {
          "Content-Type": "application/json",
        });
        res.end(JSON.stringify(result));
        return;
      }

      if (req.method === "POST" && normApiPath === "/api/auth/reset-password") {
        const body = authBody;
        const code = (body.code || body.token || body.pin || "").trim();
        const newPassword = body.newPassword || body.password || "";
        const result = await completePasswordReset(code, newPassword, async (reset) => {
          const currentAuth = config.proxy?.webAuth || {};
          if (reset.username !== (currentAuth.username || "admin").trim().toLowerCase() ||
              reset.email !== (currentAuth.email || "").trim().toLowerCase()) {
            throw new Error("Reset account configuration changed");
          }
          await atomicConfigUpdate((disk) => {
            disk.proxy ||= {};
            disk.proxy.webAuth ||= {};
            Object.assign(disk.proxy.webAuth, { username: reset.username, passwordHash: reset.newHash, email: reset.email });
          });
          config.proxy ||= {};
          config.proxy.webAuth ||= {};
          Object.assign(config.proxy.webAuth, { username: reset.username, passwordHash: reset.newHash, email: reset.email });
        });
        if (!result.ok) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        }

        const secure = shouldUseSecureCookie(req, config, {
          isTrustedProxy,
          trustedProxies: resolveTrustedProxies(config.proxy),
        });
        const sessionCookie = serializeSessionCookie(
          result.username,
          sessionSecret(),
          undefined,
          { secure },
        );
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": sessionCookie,
        });
        res.end(
          JSON.stringify({
            ok: true,
            message: "Hasło zostało pomyślnie zresetowane.",
            user: result.username,
          }),
        );
        return;
      }

      if (req.method === "POST" && normApiPath === "/api/auth/logout") {
        const secure = shouldUseSecureCookie(req, config, {
          isTrustedProxy,
          trustedProxies: resolveTrustedProxies(config.proxy),
        });
        const logoutCookie = serializeLogoutCookie({ secure });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": logoutCookie,
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (
        await handleViewerUsersAdmin(req, res, {
          normApiPath,
          config,
          atomicConfigUpdate,
          clientUsage,
          analyticsStore,
          actor: sessionAuth?.valid ? sessionAuth.username : "admin-key",
          actorIsScoped: Boolean(sessionAuth?.valid && sessionAuth?.scopedUser),
        })
      )
        return;

      if (
        await handleClientKeys({
          req,
          res,
          normApiPath,
          config,
          hooks,
          clientUsage,
        })
      )
        return;

      // Accounts: Toggle disable/enable (POST /agentlb/api/accounts/toggle & POST /agentlb/accounts/toggle)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/toggle" ||
          normApiPath === "/accounts/toggle")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const target = body?.id || body?.name || body?.account;
        if (typeof target !== "string" || !target.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: 'missing "id", "name" or "account"',
            }),
          );
          return;
        }

        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `no such account "${target}"` }),
          );
          return;
        }

        const mgr = accountManager.accounts[index];
        const newDisabled =
          typeof body.disabled === "boolean" ? body.disabled : !mgr.disabled;
        accountManager.setDisabled(index, newDisabled);

        await atomicConfigUpdate((disk) => {
          const dAcct = (disk.accounts || []).find(
            (a) =>
              (mgr.id && a.id === mgr.id) ||
              sameIdentity(a, mgr) ||
              a.name === mgr.name,
          );
          if (dAcct) {
            if (newDisabled) dAcct.disabled = true;
            else delete dAcct.disabled;
          }
        });

        const cAcct = (config.accounts || []).find(
          (a) =>
            (mgr.id && a.id === mgr.id) ||
            sameIdentity(a, mgr) ||
            a.name === mgr.name,
        );
        if (cAcct) {
          if (newDisabled) cAcct.disabled = true;
          else delete cAcct.disabled;
        }

        console.log(
          `[AgentLB] Account "${mgr.name}" ${newDisabled ? "disabled" : "enabled"} (web control)`,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            account: mgr.name,
            id: mgr.id,
            disabled: newDisabled,
          }),
        );
        return;
      }

      // Accounts: Set priority
      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/priority" ||
          normApiPath === "/accounts/priority")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const target = body?.account || body?.id || body?.name;
        const prio = parseInt(body?.priority, 10);
        if (typeof target !== "string" || !target.trim() || isNaN(prio)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error:
                'missing "account" or invalid "priority" (must be an integer)',
            }),
          );
          return;
        }

        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `no such account "${target}"` }),
          );
          return;
        }

        const mgr = accountManager.accounts[index];
        mgr.priority = prio;

        await atomicConfigUpdate((disk) => {
          const dAcct = (disk.accounts || []).find(
            (a) =>
              (mgr.id && a.id === mgr.id) ||
              sameIdentity(a, mgr) ||
              a.name === mgr.name,
          );
          if (dAcct) dAcct.priority = prio;
        });

        const cAcct = (config.accounts || []).find(
          (a) =>
            (mgr.id && a.id === mgr.id) ||
            sameIdentity(a, mgr) ||
            a.name === mgr.name,
        );
        if (cAcct) cAcct.priority = prio;

        console.log(
          `[AgentLB] Set priority of "${mgr.name}" to ${prio} (web control)`,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            account: mgr.name,
            id: mgr.id,
            priority: prio,
          }),
        );
        return;
      }

      // Accounts: Rename (POST /agentlb/api/accounts/rename & POST /api/accounts/rename & POST /accounts/rename)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/rename" ||
          normApiPath === "/accounts/rename")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const target = body?.oldName || body?.account || body?.id;
        const newName =
          typeof body?.newName === "string"
            ? body.newName.trim()
            : typeof body?.name === "string"
              ? body.name.trim()
              : "";

        if (typeof target !== "string" || !target.trim() || !newName) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: 'missing "account" (or "oldName") or "newName"',
            }),
          );
          return;
        }

        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `no such account "${target}"` }),
          );
          return;
        }

        const mgr = accountManager.accounts[index];
        const oldName = mgr.name;

        if (oldName === newName) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: true, oldName, newName, unchanged: true }),
          );
          return;
        }

        const duplicate = accountManager.accounts.find(
          (a) => a.name.toLowerCase() === newName.toLowerCase() && a !== mgr,
        );
        if (duplicate) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: `account with name "${newName}" already exists`,
            }),
          );
          return;
        }

        mgr.name = newName;

        await atomicConfigUpdate((disk) => {
          const dAcct = (disk.accounts || []).find(
            (a) =>
              (mgr.id && a.id === mgr.id) ||
              sameIdentity(a, mgr) ||
              a.name === oldName,
          );
          if (dAcct) dAcct.name = newName;
        });

        const cAcct = (config.accounts || []).find(
          (a) =>
            (mgr.id && a.id === mgr.id) ||
            sameIdentity(a, mgr) ||
            a.name === oldName,
        );
        if (cAcct) cAcct.name = newName;

        console.log(
          `[Agent-LB] Renamed account "${oldName}" to "${newName}" (web control)`,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, oldName, newName }));
        return;
      }

      // Accounts: Reorder and assign priorities (POST /api/accounts/reorder & POST /accounts/reorder)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/reorder" ||
          normApiPath === "/accounts/reorder")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const order = Array.isArray(body?.order) ? body.order : null;
        if (!order || !order.length) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: 'missing "order" array of account names',
            }),
          );
          return;
        }

        const nameToPrio = new Map();
        order.forEach((name, idx) => {
          if (typeof name === "string" && name.trim()) {
            nameToPrio.set(name.trim(), idx);
          }
        });

        // Update in-memory accountManager
        for (const acct of accountManager.accounts) {
          if (nameToPrio.has(acct.name)) {
            acct.priority = nameToPrio.get(acct.name);
          }
        }

        // Update disk config atomically
        await atomicConfigUpdate((disk) => {
          if (!disk.accounts) return;
          for (const dAcct of disk.accounts) {
            if (nameToPrio.has(dAcct.name)) {
              dAcct.priority = nameToPrio.get(dAcct.name);
            }
          }
          disk.accounts.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
        });

        // Update in-memory config
        if (config.accounts) {
          for (const cAcct of config.accounts) {
            if (nameToPrio.has(cAcct.name)) {
              cAcct.priority = nameToPrio.get(cAcct.name);
            }
          }
          config.accounts.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
        }

        if (Array.isArray(accountManager.accounts)) {
          const prevIndex = new Map(
            accountManager.accounts.map((a, i) => [a, i]),
          );
          accountManager.accounts.sort(
            (a, b) => (a.priority ?? 0) - (b.priority ?? 0),
          );
          const remapMap = new Map();
          accountManager.accounts.forEach((a, i) => {
            const oldIdx = prevIndex.get(a);
            if (oldIdx !== undefined) remapMap.set(oldIdx, i);
            a.index = i;
          });
          if (typeof accountManager.remapAfterReorder === "function") {
            accountManager.remapAfterReorder(
              (oldIdx) => remapMap.get(oldIdx) ?? null,
            );
          }
        }
        if (typeof accountManager.selectActiveAccount === "function") {
          accountManager.routeCursors?.clear();
          accountManager.providerCursors?.clear();
          accountManager.selectActiveAccount();
        }

        console.log(
          `[Agent-LB] Reordered ${nameToPrio.size} accounts (web control)`,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            reordered: Array.from(nameToPrio.keys()),
          }),
        );
        return;
      }

      // Accounts: Remove (POST /agentlb/api/accounts/remove & POST /agentlb/accounts/remove)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/remove" ||
          normApiPath === "/accounts/remove")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const target = body?.id || body?.name || body?.account;
        if (typeof target !== "string" || !target.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: 'missing "id", "name" or "account"',
            }),
          );
          return;
        }

        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `no such account "${target}"` }),
          );
          return;
        }

        const mgr = accountManager.accounts[index];
        const name = mgr.name;
        const id = mgr.id;

        accountManager.removeAccount(index);

        await atomicConfigUpdate((disk) => {
          disk.accounts = (disk.accounts || []).filter((a) => {
            if (id && a.id) return a.id !== id;
            if (mgr.accountUuid && a.accountUuid)
              return a.accountUuid !== mgr.accountUuid;
            return a.name !== name;
          });
        });

        if (Array.isArray(config.accounts)) {
          config.accounts = config.accounts.filter((a) => {
            if (id && a.id) return a.id !== id;
            if (mgr.accountUuid && a.accountUuid)
              return a.accountUuid !== mgr.accountUuid;
            return a.name !== name;
          });
        }

        if (hooks.reload) await hooks.reload();
        console.log(`[AgentLB] Removed account "${name}" (web control)`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, account: name, id }));
        return;
      }

      // Accounts: Probe single account (POST /api/accounts/probe-single & POST /accounts/probe-single)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/probe-single" ||
          normApiPath === "/accounts/probe-single")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const target = body?.account || body?.id || body?.name;
        if (typeof target !== "string" || !target.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: 'missing "account"' }));
          return;
        }

        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `no such account "${target}"` }),
          );
          return;
        }

        const mgr = accountManager.accounts[index];
        if (hasBackendQuota(mgr)) {
          const reading = await fetchBackendQuota(mgr);
          if (reading && !reading.error) {
            accountManager.applyBackendQuota(mgr.index, reading);
          } else {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: reading?.error || "failed to fetch backend quota",
              }),
            );
            return;
          }
        } else if (hooks.probeAccount) {
          await hooks.probeAccount(mgr);
        } else if (hooks.probeQuota) {
          await hooks.probeQuota();
        }
        res.writeHead(200, { "Content-Type": "application/json" });

        res.end(
          JSON.stringify({ ok: true, account: mgr.name, quota: mgr.quota }),
        );
        return;
      }

      // Accounts: Usage breakdown (GET /api/accounts/usage & GET /agentlb/api/accounts/usage)
      if (
        req.method === "GET" &&
        (normApiPath === "/api/accounts/usage" ||
          normApiPath === "/accounts/usage")
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ ok: true, ...accountManager.getUsageBreakdown() }),
        );
        return;
      }

      // Accounts: Reset usage (POST /api/accounts/usage/reset & POST /agentlb/api/accounts/usage/reset)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/usage/reset" ||
          normApiPath === "/accounts/usage/reset")
      ) {
        let body;
        try {
          body = await readControlJson(req);
          if ([body.account, body.name].some(value => value != null && typeof value !== 'string')) throw new Error('invalid account');
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "invalid request body" }));
          return;
        }
        const target = body.account || body.name || null;
        accountManager.resetUsage(target);
        hooks.saveState?.();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            message: "Statystyki zużycia zostały zresetowane.",
          }),
        );
        return;
      }

      // Accounts: Consume reset credit (POST /api/accounts/consume-reset-credit & POST /accounts/consume-reset-credit)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/consume-reset-credit" ||
          normApiPath === "/accounts/consume-reset-credit")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const target = body?.account || body?.id || body?.name;
        if (typeof target !== "string" || !target.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: 'missing "account"' }));
          return;
        }

        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `no such account "${target}"` }),
          );
          return;
        }

        const result = await accountManager.consumeResetCredit(
          index,
          body.credit_id,
        );
        if (!result.ok) {
          res.writeHead(result.status || 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: result.error || "Nie udało się zużyć kredytu resetu",
            }),
          );
          return;
        }

        console.log(
          `[AgentLB] Consumed reset credit for account "${accountManager.accounts[index].name}"`,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            account: accountManager.accounts[index].name,
            result,
          }),
        );
        return;
      }

      // Accounts: Set routing policy (POST /api/accounts/policy & POST /accounts/policy)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/policy" ||
          normApiPath === "/accounts/policy")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const target = body?.account || body?.id || body?.name;
        const policy = body?.policy === "burn-first" ? "burn-first" : "normal";
        if (typeof target !== "string" || !target.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: 'missing "account"' }));
          return;
        }

        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `no such account "${target}"` }),
          );
          return;
        }

        const mgr = accountManager.accounts[index];
        accountManager.setRoutingPolicy(index, policy);

        await atomicConfigUpdate((disk) => {
          const dAcct = (disk.accounts || []).find(
            (a) =>
              (mgr.id && a.id === mgr.id) ||
              sameIdentity(a, mgr) ||
              a.name === mgr.name,
          );
          if (dAcct) {
            dAcct.routingPolicy = policy;
          }
        });

        const cAcct = (config.accounts || []).find(
          (a) =>
            (mgr.id && a.id === mgr.id) ||
            sameIdentity(a, mgr) ||
            a.name === mgr.name,
        );
        if (cAcct) {
          cAcct.routingPolicy = policy;
        }

        console.log(
          `[AgentLB] Account "${mgr.name}" routing policy set to "${policy}" (web control)`,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            account: mgr.name,
            routingPolicy: policy,
          }),
        );
        return;
      }

      // Fleet Policy: Smart Routing, Rules, Dry-Run Trace, Per-Account Drain & Bulk Actions
      if (
        await handleRoutingControl({
          req,
          res,
          normApiPath,
          accountManager,
          config,
          healthChecker,
          rpmLimiter,
          fairShare,
          clientUsage,
          resolveAccountPin,
          invalidateStatusCache,
        })
      ) {
        return;
      }

      if (
        await handleBulkAccountControl({
          req,
          res,
          normApiPath,
          accountManager,
          config,
          hooks,
          agyFactory: ensureAgyIfEnabled,
          resolveAccountPin,
          invalidateStatusCache,
        })
      ) {
        return;
      }

      if (
        await handleObservabilityControl({
          req,
          res,
          normApiPath,
          requestInspector,
          analyticsStore,
          alertEngine,
          alertNotifier,
          accountManager,
          getAgyAccounts: readAgyAccountsReadOnly,
          config,
          invalidateStatusCache,
        })
      ) {
        return;
      }

      if (
        req.method === "POST" &&
        (normApiPath === "/api/mcp" || normApiPath === "/mcp")
      ) {
        if (config.mcp?.enabled === false) {
          res.writeHead(404, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ ok: false, error: "MCP endpoint disabled" }));
          return;
        }
        let rawBody;
        try {
          rawBody = await readControlBody(req, MAX_MCP_BODY_BYTES);
        } catch (err) {
          const tooLarge = err?.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32600,
                message: tooLarge
                  ? "MCP request body exceeds 64 KiB limit"
                  : "Invalid MCP request body",
              },
            }),
          );
          return;
        }
        let parsedRpc;
        try {
          parsedRpc = JSON.parse(rawBody || "");
        } catch {
          res.writeHead(400, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error: invalid JSON" },
            }),
          );
          return;
        }
        const rpcReply = await mcpHandler(parsedRpc);
        if (rpcReply === null) {
          res.writeHead(202, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify(rpcReply));
        return;
      }

      if (
        await handleMuseControl({
          req,
          res,
          normApiPath,
          isAdmin,
          isOperator: isSessionOperator,
          isViewer: isSessionViewer,
          clientEntry: auth.entry || null,
        })
      ) {
        return;
      }

      if (
        await handleVaultControl({
          req,
          res,
          normApiPath,
          config,
          accountManager,
          agyStore,
          agyFactory: ensureAgyIfEnabled,
          museStore,
          hooks,
          isAdmin,
          verifyLiveAgyToken: hooks?.vault?.verifyLiveAgyToken || (async ({ token }) => {
            const tmpDir = mkdtempSync(join(tmpdir(), "agentlb-broker-verify-"));
            try {
              try { chmodSync(tmpDir, 0o700); } catch {}
              const tmpStore = new AgyAccountStore(join(tmpDir, "agy-accounts.json"), () => Date.now());
              const tmpAccount = tmpStore.upsert(token);
              const tmpPool = new AgyWorkerPool({
                store: tmpStore,
                baseDir: join(tmpDir, "homes"),
                command: config.agy?.bridgeCommand || "agybridge",
                agyCommand: resolveAgyCommand(config),
                persistent: false,
                maxQueued: 2,
                maxQueuedPerClient: 2,
              });
              const rawTmpCatalog = new AgyAccountModelCatalog({
                run: createAgyModelsRunner(config),
                accounts: () => tmpStore.catalogAccounts(),
                homeFor: (id, opts) => tmpPool.ensureHome(id, opts),
              });
              const tmpCatalog = {
                forAccount: (id) => rawTmpCatalog.forAccount(id),
                listForAccount: async (id, opts) => {
                  const list = await rawTmpCatalog.listForAccount(id, opts);
                  const lowOnly = Array.isArray(list) ? list.filter((m) => /-low$/i.test(String(m?.id || m || ""))) : [];
                  return lowOnly.length > 0 ? lowOnly : [];
                },
              };
              try {
                const startedAt = Date.now();
                const result = await testAgyAccount({
                  store: tmpStore,
                  pool: tmpPool,
                  catalog: tmpCatalog,
                  id: tmpAccount.id,
                });
                const errText = String(result?.error || "");
                const restriction = result?.restriction || null;
                return {
                  ok: Boolean(result?.ok),
                  model: result?.model || null,
                  elapsedMs: result?.ms ?? (Date.now() - startedAt),
                  reason: restriction,
                  error: errText || null,
                  tosViolation: Boolean(
                    restriction === "tos_violation" ||
                    result?.tosViolation ||
                    /violation of terms of service|tos_violation|account.*disabled.*terms/i.test(errText)
                  ),
                };
              } finally {
                tmpPool.stopAll();
              }
            } finally {
              rmSync(tmpDir, { recursive: true, force: true });
            }
          }),
          invalidateStatusCache,
          recordAudit: async (action, target, details = null) => {
            const actor = req.sessionAuth?.username || auth?.client || "admin";
            const detailsStr = details && typeof details === "object" ? JSON.stringify(details) : details;
            try {
              const updater = typeof hooks?.atomicConfigUpdate === "function"
                ? hooks.atomicConfigUpdate
                : atomicConfigUpdate;
              let entry = null;
              await updater((disk) => {
                if (!disk.proxy) disk.proxy = {};
                if (!disk.proxy.webAuth) disk.proxy.webAuth = {};
                entry = appendAuditEntry(disk.proxy.webAuth, {
                  actor,
                  action,
                  target,
                  details: detailsStr,
                });
              });
              if (entry && config?.proxy) {
                if (!config.proxy.webAuth) config.proxy.webAuth = {};
                pushAuditEntry(config.proxy.webAuth, { ...entry });
              }
            } catch {
              // Audit persistence must never fail the primary vault operation.
            }
          },
        })
      ) {
        return;
      }

      // Drain control endpoints (POST /api/drain, POST /api/drain/cancel, GET /api/drain/status)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/drain" || normApiPath === "/drain")
      ) {
        drainState.isDraining = true;
        drainState.drainStartedAt = Date.now();
        accountManager.setDistributeSessions(false, { drain: true });
        console.log(
          `[Agent-LB] Drain initiated (web control). Active requests: ${drainState.activeRequests}`,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            draining: true,
            activeRequests: drainState.activeRequests,
            startedAt: drainState.drainStartedAt,
          }),
        );
        return;
      }

      if (
        req.method === "POST" &&
        (normApiPath === "/api/drain/cancel" || normApiPath === "/drain/cancel")
      ) {
        drainState.isDraining = false;
        drainState.drainStartedAt = null;
        accountManager.setDistributeSessions(
          config.distributeSessions || "adaptive",
          { drain: false },
        );
        console.log(
          `[Agent-LB] Drain cancelled (web control). Active requests: ${drainState.activeRequests}`,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            draining: false,
            activeRequests: drainState.activeRequests,
          }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        (normApiPath === "/api/drain/status" || normApiPath === "/drain/status")
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            draining: drainState.isDraining,
            activeRequests: drainState.activeRequests,
            startedAt: drainState.drainStartedAt,
          }),
        );
        return;
      }

      // System Backup: Secret-safe redacted configuration & operational state export (GET /api/system/backup)
      if (req.method === "GET" && normApiPath === "/api/system/backup") {
        let agyAccounts = [];
        if (!agyDisabled()) {
          try {
            const agy = ensureAgy();
            agyAccounts = agy.store?.list ? agy.store.list() : [];
          } catch {
            agyAccounts = [];
          }
        }
        const backup = buildRedactedBackup({
          config,
          accountManager,
          healthChecker,
          agyAccounts,
          alerts: alertEngine.evaluate(),
        });
        const dateStamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="agent-lb-backup-${dateStamp}.json"`,
        });
        res.end(JSON.stringify(backup, null, 2));
        return;
      }

      // System Backup Drill: Admin-only live non-destructive integrity & zero-leak verification (POST /api/system/backup-drill)
      if (req.method === "POST" && normApiPath === "/api/system/backup-drill") {
        if (backupDrillRunning) {
          res.writeHead(409, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ ok: false, error: "backup drill already running" }));
          return;
        }
        backupDrillRunning = true;
        try {
          const report = await runBackupRestoreDrill({ config });
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(
            JSON.stringify({
              ok: report.ok,
              startedAt: report.startedAt,
              finishedAt: report.finishedAt,
              secretsChecked: report.secretsChecked ?? 0,
              secretLeaks: report.secretLeaks ?? 0,
              storageEncryption: getStorageEncryptionStatus(),
              checks: report.checks,
            }),
          );
        } catch {
          res.writeHead(500, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ ok: false, error: "backup drill failed" }));
        } finally {
          backupDrillRunning = false;
        }
        return;
      }

      // System Reboot / Restart endpoint (POST /api/system/reboot, POST /api/system/restart, POST /api/reboot)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/system/reboot" ||
          normApiPath === "/api/system/restart" ||
          normApiPath === "/api/reboot" ||
          normApiPath === "/api/restart" ||
          normApiPath === "/reboot" ||
          normApiPath === "/restart")
      ) {
        console.log(
          `[AgentLB] Server reboot requested by authorized client (remote ${safeLine(req.socket?.remoteAddress || "?")}, ua "${safeLine(String(req.headers["user-agent"] || "-")).slice(0, 80)}", path ${safeLine(normApiPath)})`,
        );
        startDrain();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            draining: true,
            activeRequests: drainState.activeRequests,
            message:
              "Server reboot initiated. Draining active requests and restarting...",
          }),
        );

        if (hooks.reboot) {
          try {
            hooks.reboot({ drainState, flushPendingState, waitForDrain });
          } catch (err) {
            console.error("[AgentLB] hooks.reboot failed:", err.message);
          }
          return;
        }

        if (rebootInProgress) return;
        rebootInProgress = true;

        const runGracefulReboot = async () => {
          const drainResult = await waitForDrain(rebootDrainTimeoutMs);
          if (!drainResult.drained) {
            console.warn(
              `[AgentLB] Reboot drain timed out with ${drainResult.remaining} active request(s) remaining`,
            );
          }
          healthChecker.stop();
          agyChecks?.stop?.();
          await flushPendingState();
          agyPool?.stopAll();
          try {
            server.closeIdleConnections?.();
            if (server.listening) server.close(() => {});
          } catch {
            /* server already closed */
          }

          const isContainer =
            typeof hooks.isContainer === "boolean"
              ? hooks.isContainer
              : process.env.AGENT_LB_CONTAINER === "1" ||
                (await access("/.dockerenv").then(
                  () => true,
                  () => false,
                ));
          const rawUnit = config.proxy?.systemdService;
          const unit =
            typeof rawUnit === "string" &&
            /^[a-zA-Z0-9][a-zA-Z0-9@_.-]{0,127}$/.test(rawUnit)
              ? rawUnit
              : "agentlb.service";

          if ((isContainer || process.platform !== "linux") && !hooks.execFile) {
            exitProcess(0);
            return;
          }

          let exited = false;
          let fallbackTimer = null;
          const finishExit = () => {
            if (exited) return;
            exited = true;
            if (fallbackTimer) clearTimeout(fallbackTimer);
            exitProcess(0);
          };
          try {
            runExecFile(
              "systemctl",
              ["--user", "restart", unit],
              { timeout: 10_000 },
              (err) => {
                if (err) {
                  console.log(
                    "[AgentLB] systemctl restart error or not running under systemd, exiting process directly:",
                    err.message,
                  );
                  finishExit();
                }
              },
            );
            if (!exited) {
              fallbackTimer = setTimeout(() => {
                finishExit();
              }, rebootExitDelayMs);
              fallbackTimer.unref?.();
            }
          } catch {
            finishExit();
          }
        };

        const rebootTimer = setTimeout(() => {
          runGracefulReboot().catch((err) => {
            console.error("[AgentLB] Graceful reboot failed:", err.message);
            exitProcess(0);
          });
        }, rebootDelayMs);
        rebootTimer.unref?.();
        return;
      }

      // Test Chat Endpoint (POST /api/test/chat & POST /api/chat/test)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/test/chat" || normApiPath === "/api/chat/test")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        let provider = (body?.provider || "anthropic").toLowerCase();
        if (provider === "claude") provider = "anthropic";
        if (provider === "openai") provider = "codex";
        if (provider === "gemini" || provider === "google") provider = "agy";
        if (provider === "muse.ai" || provider === "meta-muse") provider = "muse";

        const message =
          typeof body?.message === "string" && body.message.trim()
            ? body.message.trim()
            : "Test połączenia z Agent-LB. Odpowiedz krótko w jednym zdaniu kim jesteś.";
        const targetAccount =
          typeof body?.account === "string" && body.account.trim()
            ? body.account.trim()
            : null;

        if (provider === "agy") {
          if (agyDisabled()) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: "AGY (Google Gemini) jest wyłączone w konfiguracji serwera.",
              }),
            );
            return;
          }
          const agyModel =
            typeof body?.model === "string" && body.model.trim()
              ? body.model.trim()
              : null;
          const agyResult = await chatAgyTest({
            ...ensureAgy(),
            model: agyModel,
            message,
            targetAccount,
          });
          // Never forward upstream 401/403 as the control response status, or
          // dashboard apiCall() will treat it as an expired admin session.
          const rawStatus = agyResult.ok ? 200 : agyResult.status || 502;
          const httpStatus =
            rawStatus === 401 || rawStatus === 403 ? 502 : rawStatus;
          res.writeHead(httpStatus, {
            "Content-Type": "application/json",
          });
          res.end(JSON.stringify(agyResult));
          return;
        }

        if (provider === "muse") {
          const museCfg = resolveMuseConfig();
          if (!museCfg?.enabled) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                provider: "muse",
                error: "Muse.ai jest wyłączone w konfiguracji serwera.",
              }),
            );
            return;
          }
          const museModel =
            typeof body?.model === "string" && body.model.trim()
              ? body.model.trim()
              : "muse-spark";
          const startedAt = Date.now();
          try {
            let chosenName = targetAccount;
            if (!chosenName) {
              const pickedOauth = museStore.selectHealthyMuseCodeAccount();
              if (pickedOauth) {
                chosenName = pickedOauth.name;
              } else {
                const vpnMap = await museVpnGuard.probeAllRegions();
                const picked = museStore.selectHealthyAccount({ vpnStatusByRegion: vpnMap });
                if (!picked) {
                  res.writeHead(503, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({
                      ok: false,
                      provider: "muse",
                      model: museModel,
                      error: "Brak zdrowego konta Muse z aktywną sesją lub API OAuth.",
                      durationMs: Date.now() - startedAt,
                    }),
                  );
                  return;
                }
                chosenName = picked.name;
              }
            }
            const internal = museStore.getInternalAccount(chosenName);
            if (!internal) {
              res.writeHead(404, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  provider: "muse",
                  account: chosenName,
                  model: museModel,
                  error: `Nie znaleziono konta Muse "${chosenName}".`,
                }),
              );
              return;
            }
            if (!internal.enabled) {
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  provider: "muse",
                  account: internal.name,
                  model: museModel,
                  error: `Konto Muse "${internal.name}" jest wyłączone.`,
                }),
              );
              return;
            }
            const hasNativeOauth = Boolean(internal.museCodeAuth && (internal.museCodeAuth.accessToken || internal.museCodeAuth.apiKey));
            if (hasNativeOauth) {
              museStore.beginInflight(internal.name);
              try {
                let keyRes = await resolveMuseCodeApiKey({
                  accountName: internal.name,
                  store: museStore,
                  forceRefresh: false,
                });
                if (!keyRes.ok) {
                  res.writeHead(keyRes.authExpired ? 409 : 502, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({
                      ok: false,
                      status: keyRes.authExpired ? 409 : 502,
                      provider: "muse",
                      transport: "muse-code-oauth",
                      account: internal.name,
                      model: museModel,
                      error: keyRes.error || "muse_code_key_unavailable",
                      durationMs: Date.now() - startedAt,
                    }),
                  );
                  return;
                }
                let callRes = await executeMuseCodeApiCall({
                  apiFormat: "chat",
                  requestedModel: museModel,
                  parsedBody: { messages: [{ role: "user", content: message }] },
                  stream: false,
                  apiKey: keyRes.apiKey,
                  accountName: internal.name,
                  res: null,
                  timeoutMs: museCfg.sendTimeoutMs || 120_000,
                });
                if (!callRes.ok && callRes.authError && !keyRes.minted) {
                  const remint = await resolveMuseCodeApiKey({
                    accountName: internal.name,
                    store: museStore,
                    forceRefresh: true,
                  });
                  if (remint.ok) {
                    callRes = await executeMuseCodeApiCall({
                      apiFormat: "chat",
                      requestedModel: museModel,
                      parsedBody: { messages: [{ role: "user", content: message }] },
                      stream: false,
                      apiKey: remint.apiKey,
                      accountName: internal.name,
                      res: null,
                      timeoutMs: museCfg.sendTimeoutMs || 120_000,
                    });
                  }
                }
                if (callRes.ok) {
                  await museStore.recordSendOutcome(internal.name, {
                    ok: true,
                    reply: callRes.replyText || null,
                    threadId: null,
                  });
                } else if (callRes.rateLimited) {
                  await museStore.reportTokenLimit(internal.name, {
                    resetAt: callRes.resetAt || null,
                    reason: callRes.error || "muse_code_rate_limited",
                  }).catch(() => {});
                } else {
                  await museStore.recordSendOutcome(internal.name, {
                    ok: false,
                    error: callRes.error || "muse_code_api_error",
                    threadId: null,
                  }).catch(() => {});
                }
                const durationMs = Date.now() - startedAt;
                const rawStatus = callRes.ok ? 200 : (callRes.status || 502);
                const httpStatus = rawStatus === 401 || rawStatus === 403 ? 502 : rawStatus;
                res.writeHead(httpStatus, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    ok: Boolean(callRes.ok),
                    status: rawStatus,
                    provider: "muse",
                    transport: "muse-code-oauth",
                    account: internal.name,
                    model: callRes.upstreamModel || museModel,
                    reply: callRes.ok ? (callRes.fullReplyText ?? callRes.replyText ?? "") : null,
                    usage: callRes.ok ? { inputTokens: callRes.inputTokens || 0, outputTokens: callRes.outputTokens || 0 } : null,
                    error: callRes.ok ? null : (callRes.error || "muse_code_api_error"),
                    durationMs,
                  }),
                );
              } finally {
                museStore.endInflight(internal.name);
              }
              return;
            }
            if (!internal.sessionBlob) {
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  provider: "muse",
                  account: internal.name,
                  model: museModel,
                  error: `Konto Muse "${internal.name}" wymaga zalogowania (API OAuth / noVNC / Import sesji).`,
                }),
              );
              return;
            }
            museStore.beginInflight(internal.name);
            try {
              const result = await museTransport.sendMessage({
                account: internal,
                sessionBlob: internal.sessionBlob,
                prompt: message,
                threadId: null,
                newThread: true,
                timeoutMs: museCfg.sendTimeoutMs || 120_000,
                replyWaitMs: Math.max(Number(museCfg.replyWaitMs) || 12_000, 20_000),
              });
              await museStore.recordSendOutcome(internal.name, { ...result, threadId: null });
              const durationMs = Date.now() - startedAt;
              const rawStatus = result.ok ? 200 : (result.loginRequired ? 409 : (result.tokenLimited ? 429 : (result.status || 502)));
              const httpStatus = rawStatus === 401 || rawStatus === 403 ? 502 : rawStatus;
              res.writeHead(httpStatus, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: Boolean(result.ok),
                  status: rawStatus,
                  provider: "muse",
                  account: internal.name,
                  model: museModel,
                  reply: result.reply || (result.replyText !== "dispatched" ? result.replyText : null) || null,
                  error: result.ok ? null : (result.tokenLimitReason || result.error || "muse_send_failed"),
                  durationMs,
                }),
              );
            } finally {
              museStore.endInflight(internal.name);
            }
          } catch (err) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                status: 502,
                provider: "muse",
                account: targetAccount || null,
                model: museModel,
                error: err?.message || "muse_test_chat_failed",
                durationMs: Date.now() - startedAt,
              }),
            );
          }
          return;
        }

        const requestedModel = typeof body?.model === "string" ? body.model.trim() : "";
        let model = requestedModel ||
          (provider === "grok"
            ? "grok-4-1-fast-non-reasoning"
            : provider === "codex"
              ? "gpt-5.6-sol"
              : "claude-haiku-4-5-20251001");

        // Build list of candidate accounts to try
        const clientKeyName = accountClientName(req.tcClientEntry, config.proxy);
        let candidates = [];
        if (targetAccount) {
          const acc = accountManager.accounts.find(
            (a) => a.name === targetAccount,
          );
          if (!acc) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: `Konto "${targetAccount}" nie zostało znalezione.`,
              }),
            );
            return;
          }
          if (!accountAllowsClient(acc, clientKeyName)) {
            denyClientPolicy(res, { error: "client key is not authorized for this account" });
            return;
          }
          if (isGrokAccount(acc)) {
            model = requestedModel || acc.defaultModel || PROVIDER_PRESETS.grok.defaultModel;
            if ((provider !== "codex" && provider !== "grok") || !isGrokModel(model)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "Select a Grok model for this Grok account." }));
              return;
            }
          } else if (!requestedModel && isApiKeyAccount(acc) && typeof acc.defaultModel === "string" && acc.defaultModel.trim()) {
            model = acc.defaultModel.trim();
          }
          candidates = [acc];
        } else {
          // Auto mode: find all non-disabled accounts matching provider
          const matching = accountManager.accounts.filter(
            (a) => !a.disabled && accountAllowsClient(a, clientKeyName) && (
              (providerOf(a) === provider &&
                (!(isGrokModel(model) || isGrokAccount(a)) || accountManager._routeAllows(a, model))) ||
              (isGrokModel(model) && providerOf(a) === "grok" && accountManager._routeAllows(a, model))
            ),
          );
          // Sort:
          // 1. Healthy first (unavailableReason === null)
          // 2. Lower priority number first (0 before 1)
          // 3. Lower utilization first
          candidates = [...matching].sort((a, b) => {
            const unavailA =
              accountManager.unavailableReason(a, model) === null ? 0 : 1;
            const unavailB =
              accountManager.unavailableReason(b, model) === null ? 0 : 1;
            if (unavailA !== unavailB) return unavailA - unavailB;
            const prioA = a.priority || 0;
            const prioB = b.priority || 0;
            if (prioA !== prioB) return prioA - prioB;
            const utilA = Math.max(
              a.quota?.unified5hUtilization || 0,
              a.quota?.unified7dUtilization || 0,
            );
            const utilB = Math.max(
              b.quota?.unified5hUtilization || 0,
              b.quota?.unified7dUtilization || 0,
            );
            return utilA - utilB;
          });

          // Cross-provider fallback if no matching accounts
          if (candidates.length === 0 && accountManager.crossProviderFallback) {
            const fallbackMatching = accountManager.accounts.filter(
              (a) => !a.disabled && accountAllowsClient(a, clientKeyName) &&
                providerOf(a) !== provider && !isGrokAccount(a),
            );
            candidates = [...fallbackMatching].sort((a, b) => {
              const unavailA =
                accountManager.unavailableReason(a, model) === null ? 0 : 1;
              const unavailB =
                accountManager.unavailableReason(b, model) === null ? 0 : 1;
              if (unavailA !== unavailB) return unavailA - unavailB;
              return (a.priority || 0) - (b.priority || 0);
            });
          }
        }

        if (candidates.length === 0) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error:
                exhaustedMessage(accountManager, model, 0, provider) ||
                `Brak dostępnych aktywnych kont dla dostawcy ${provider}. Wszystkie konta wyczerpały limity lub są w trybie cooldown.`,
            }),
          );
          return;
        }

        let lastError = null;
        let lastStatus = 500;
        const triedAccounts = [];

        for (const account of candidates) {
          triedAccounts.push(account.name);
          const servingProvider = providerOf(account);
          const isFallback = servingProvider !== provider;
          const startTime = Date.now();

          await accountManager.ensureTokenFresh(account.index);
          if (isCursorGrokSession(account) && (!account._grokMint || account.credential !== account._grokMint.accessToken)) {
            lastStatus = 503;
            lastError = "Grok access token is not ready (mint failed)";
            continue;
          }

          try {
            let upstreamRes;
            let replyText = "";
            let usage = null;
            let responseModel = model;
            let pinnedTestLookup = null;
            if (account.upstream) {
              const rawUp = String(account.upstream).trim();
              const isLegacyLoopback =
                !account.preset &&
                /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawUp);
              const safeBase = validateByokUpstreamUrl(rawUp, {
                allowPrivateUpstream:
                  Boolean(account.allowPrivateUpstream) || isLegacyLoopback,
              });
              const parsedCustom = new URL(safeBase);
              pinnedTestLookup = createConnectLookup({
                allowPrivateConnect:
                  Boolean(account.allowPrivateUpstream) || isLegacyLoopback,
                protocol: parsedCustom.protocol,
              });
            }

            if (servingProvider === "anthropic") {
              const upstreamUrl = `${upstreamFor(account, upstream)}/v1/messages`;
              const effectiveModel = resolveMappedModel(model, account.modelMap);
              responseModel = effectiveModel;
              const payload = {
                model: effectiveModel,
                max_tokens: 512,
                ...(account.type === "oauth" || !account.upstream
                  ? {
                      system: [
                        {
                          type: "text",
                          text: "x-anthropic-billing-header: cc_version=2.1.280.80a; cc_entrypoint=sdk-cli;",
                        },
                      ],
                    }
                  : {}),
                messages: [{ role: "user", content: message }],
              };
              const reqHeaders = {
                "content-type": "application/json",
                "anthropic-version": "2023-06-01",
                "anthropic-beta":
                  "claude-code-20250219,interleaved-thinking-2025-05-14,thinking-token-count-2026-05-13,context-management-2025-06-27,prompt-caching-scope-2026-01-05,mid-conversation-system-2026-04-07,advisor-tool-2026-03-01,effort-2025-11-24,afk-mode-2026-01-31",
                "user-agent": "claude-cli/2.1.280 (external, sdk-cli)",
                "x-app": "cli",
                accept: "application/json",
              };
              const sentCredential = account.credential;
              applyAuthHeaders(reqHeaders, account);

              upstreamRes = await proxyFetch(upstreamUrl, {
                method: "POST",
                headers: reqHeaders,
                redirect: "manual",
                ...(pinnedTestLookup ? { lookup: pinnedTestLookup } : {}),
                body: JSON.stringify(payload),
              });

              if (
                upstreamRes.status === 401 &&
                account.type === "oauth" &&
                account.refreshToken
              ) {
                try {
                  await accountManager.ensureTokenFresh(account.index, true);
                } catch { /* fall through to error handling if refresh failed */ }
                if (
                  account.credential &&
                  account.credential !== sentCredential
                ) {
                  await upstreamRes.body?.cancel?.().catch(() => {});
                  applyAuthHeaders(reqHeaders, account);
                  upstreamRes = await proxyFetch(upstreamUrl, {
                    method: "POST",
                    headers: reqHeaders,
                    redirect: "manual",
                    ...(pinnedTestLookup ? { lookup: pinnedTestLookup } : {}),
                    body: JSON.stringify(payload),
                  });
                }
              }

              const durationMs = Date.now() - startTime;
              if (upstreamRes.ok) {
                const data = await upstreamRes.json();
                responseModel = data.model || effectiveModel;
                replyText = Array.isArray(data.content)
                  ? data.content
                      .filter((c) => c.type === "text")
                      .map((c) => c.text || "")
                      .join("")
                      .trim() ||
                    data.content
                      .map((c) => c.text || c.thinking || "")
                      .join("")
                      .trim()
                  : data.text || JSON.stringify(data);
                usage = data.usage || null;
                accountManager.clearRateLimited(account.index);
                accountManager.recordAccountSuccess(account);
                account.lastTest = {
                  ok: true,
                  durationMs,
                  model: responseModel,
                  timestamp: Date.now(),
                };
                if (usage && auth.client) {
                  clientUsage?.record(auth.client, {
                    requests: 1,
                    inputTokens: usage.input_tokens || 0,
                    outputTokens: usage.output_tokens || 0,
                    model: responseModel,
                  });
                  notifyUsageMutated();
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    ok: true,
                    provider,
                    servingProvider,
                    isFallback,
                    account: account.name,
                    model: responseModel,
                    reply: replyText,
                    usage,
                    durationMs,
                    triedAccounts:
                      triedAccounts.length > 1 ? triedAccounts : undefined,
                  }),
                );
                return;
              } else {
                let errorMsg = `HTTP ${upstreamRes.status}`;
                let errorReason = "http_" + upstreamRes.status;
                let errData = null;
                try {
                  errData = await upstreamRes.json();
                  errorMsg =
                    errData.error?.message ||
                    errData.message ||
                    JSON.stringify(errData);
                } catch {
                  errorMsg = await upstreamRes.text().catch(() => errorMsg);
                }

                const rateLimitHeaders = {};
                for (const [key, value] of upstreamRes.headers.entries()) {
                  const k = key.toLowerCase();
                  if (
                    k.startsWith("anthropic-ratelimit-") ||
                    k === "retry-after"
                  ) {
                    rateLimitHeaders[k] = value;
                  }
                }
                accountManager.updateQuota(account.index, rateLimitHeaders);

                if (upstreamRes.status === 429) {
                  const generalRejected =
                    rateLimitHeaders[
                      "anthropic-ratelimit-unified-5h-status"
                    ] === "rejected" ||
                    rateLimitHeaders[
                      "anthropic-ratelimit-unified-7d-status"
                    ] === "rejected";

                  let hold = 60;
                  const retryAfterHeader =
                    upstreamRes.headers.get("retry-after");
                  const parsedRetryAfter = parseInt(retryAfterHeader, 10);
                  const requestScoped =
                    retryAfterHeader == null &&
                    Object.keys(rateLimitHeaders).length === 0;
                  errorReason = requestScoped
                    ? "upstream-refusal"
                    : "rate-limit";

                  if (generalRejected) {
                    const resetTime =
                      account?.quota?.unified5hReset ||
                      account?.quota?.unified7dReset;
                    if (resetTime && resetTime > Date.now()) {
                      hold = Math.ceil((resetTime - Date.now()) / 1000);
                    } else {
                      hold = 3600;
                    }
                    hold = Math.min(Math.max(hold, 60), 86400);
                    accountManager.markRateLimited(account.index, hold);
                    const resetTimeStr = resetTime
                      ? new Date(resetTime).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })
                      : null;
                    errorMsg = `Limit zapytań (Quota 100% / rejected) osiągnięty w Anthropic dla konta "${account.name}" (${model}). Reset ok. ${resetTimeStr || "nieznany"}.`;
                  } else if (!requestScoped) {
                    if (
                      !Number.isNaN(parsedRetryAfter) &&
                      parsedRetryAfter > 0
                    ) {
                      hold = parsedRetryAfter;
                    } else {
                      hold = 60;
                    }
                    hold = Math.min(Math.max(hold, 1), 300);
                    accountManager.markRateLimited(account.index, hold);
                    errorMsg = `Limit zapytań (429 Rate Limit / cooldown ${hold}s) w Anthropic dla konta "${account.name}" (${model}).`;
                  } else {
                    errorMsg = `Odmowa upstreamu (429 Request Refusal): ${errorMsg}`;
                  }

                  account.lastError = {
                    reason: errorReason,
                    status: 429,
                    error: errorMsg,
                    timestamp: Date.now(),
                  };
                } else if (
                  upstreamRes.status === 400 &&
                  /identity\s*verification/i.test(errorMsg)
                ) {
                  errorReason = "identity-verification";
                  accountManager.markIdentityVerificationRequired(
                    account.index,
                  );
                  errorMsg = `Wymagana weryfikacja tożsamości (400 Identity Verification) na koncie "${account.name}". Zaloguj się na claude.ai i potwierdź numer telefonu/SMS.`;
                  account.lastError = {
                    reason: "identity-verification",
                    status: 400,
                    error: errorMsg,
                    timestamp: Date.now(),
                  };
                } else if (upstreamRes.status === 401) {
                  errorReason = "auth";
                  account.lastError = {
                    reason: "auth",
                    status: 401,
                    error: `Błąd autoryzacji (401): ${errorMsg}`,
                    timestamp: Date.now(),
                  };
                } else if (upstreamRes.status === 403) {
                  const entitlementDenied =
                    account.type === "oauth" &&
                    errData != null &&
                    isOAuthEntitlementDenied(JSON.stringify(errData));
                  if (entitlementDenied) {
                    errorReason = "entitlement";
                    accountManager.markEntitlementDenied(account.index);
                    errorMsg = `Odmowa dostępu OAuth (403 Organization Block). Anthropic zablokował użycie tokenów OAuth dla organizacji konta "${account.name}".`;
                    account.lastError = {
                      reason: "entitlement",
                      status: 403,
                      error: errorMsg,
                      timestamp: Date.now(),
                    };
                  } else {
                    errorReason = account.type === "oauth" ? "forbidden-403" : "auth";
                    errorMsg = `Upstream odmówił dostępu (403 Forbidden) dla konta "${account.name}": ${errorMsg}`;
                    account.lastError = {
                      reason: errorReason,
                      status: 403,
                      error: errorMsg,
                      timestamp: Date.now(),
                    };
                  }
                } else if (upstreamRes.status >= 500) {
                  errorReason = "server_error";
                  accountManager.recordAccountFailure(account);
                  account.lastError = {
                    reason: "server_error",
                    status: upstreamRes.status,
                    error: `Błąd serwera upstream (${upstreamRes.status}): ${errorMsg}`,
                    timestamp: Date.now(),
                  };
                }
                account.lastTest = {
                  ok: false,
                  status: upstreamRes.status,
                  reason: errorReason,
                  error: errorMsg,
                  timestamp: Date.now(),
                };
                lastError = errorMsg;
                lastStatus = upstreamRes.status;

                if (targetAccount) {
                  res.writeHead(200, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({
                      ok: false,
                      status: upstreamRes.status,
                      provider,
                      servingProvider,
                      isFallback,
                      account: account.name,
                      model,
                      error: errorMsg,
                      durationMs,
                    }),
                  );
                  return;
                }
                console.warn(
                  `[AgentLB] Test chat failed on "${account.name}" (${upstreamRes.status}): ${errorMsg}. Sprawdzanie kolejnego konta...`,
                );
                continue;
              }
            } else {
              // Codex / OpenAI / Grok
              const grokChat = isGrokAccount(account);
              const isOauth = account.type === "oauth" && !grokChat;
              const upstreamUrl = grokChat
                ? `${upstreamFor(account)}/v1/chat/completions`
                : isOauth
                  ? `${upstreamFor(account)}/backend-api/codex/responses`
                  : `${upstreamFor(account)}/v1/chat/completions`;

              const reqHeaders = {
                "content-type": "application/json",
                accept: isOauth
                  ? "text/event-stream, application/json;q=0.9, */*;q=0.8"
                  : "application/json",
              };
              const sentCredential = account.credential;
              applyAuthHeaders(reqHeaders, account);

              let effectiveModel = resolveMappedModel(model, account.modelMap);
              if (isOauth) {
                if (effectiveModel === "gpt-6") {
                  effectiveModel = "gpt-6-astra";
                } else if (effectiveModel === "gpt-6.1") {
                  effectiveModel = "gpt-6.1-sol";
                } else if (
                  effectiveModel === "gpt-5.6" ||
                  effectiveModel === "gpt-5" ||
                  effectiveModel === "codex"
                ) {
                  effectiveModel = "gpt-5.6-sol";
                } else if (effectiveModel === "codex-mini") {
                  effectiveModel = "gpt-5.6-terra";
                }
              }
              responseModel = effectiveModel;

              const reasoningEffort =
                typeof body?.effort === "string" && body.effort.trim()
                  ? body.effort.trim().toLowerCase()
                  : typeof body?.reasoningEffort === "string" &&
                      body.reasoningEffort.trim()
                    ? body.reasoningEffort.trim().toLowerCase()
                    : null;

              const payload = isOauth
                ? {
                    model: effectiveModel,
                    store: false,
                    stream: true,
                    ...(reasoningEffort
                      ? { reasoning: { effort: reasoningEffort } }
                      : {}),
                    input: [
                      {
                        role: "user",
                        content: [{ type: "input_text", text: message }],
                      },
                    ],
                  }
                : {
                    model: effectiveModel,
                    messages: [{ role: "user", content: message }],
                  };

              upstreamRes = await proxyFetch(upstreamUrl, {
                method: "POST",
                headers: reqHeaders,
                redirect: "manual",
                ...(pinnedTestLookup ? { lookup: pinnedTestLookup } : {}),
                body: JSON.stringify(payload),
              });

              if (
                upstreamRes.status === 401 &&
                account.type === "oauth" &&
                account.refreshToken
              ) {
                try {
                  await accountManager.ensureTokenFresh(account.index, true);
                } catch { /* fall through to error handling if refresh failed */ }
                if (
                  account.credential &&
                  account.credential !== sentCredential
                ) {
                  await upstreamRes.body?.cancel?.().catch(() => {});
                  applyAuthHeaders(reqHeaders, account);
                  upstreamRes = await proxyFetch(upstreamUrl, {
                    method: "POST",
                    headers: reqHeaders,
                    redirect: "manual",
                    ...(pinnedTestLookup ? { lookup: pinnedTestLookup } : {}),
                    body: JSON.stringify(payload),
                  });
                }
              }

              const durationMs = Date.now() - startTime;
              if (upstreamRes.ok) {
                const cType = upstreamRes.headers.get("content-type") || "";
                if (
                  cType.includes("text/event-stream") &&
                  upstreamRes.body &&
                  typeof upstreamRes.body.getReader === "function"
                ) {
                  const reader = upstreamRes.body.getReader();
                  const decoder = new TextDecoder("utf-8");
                  let streamBuf = "";
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    streamBuf += decoder.decode(value, { stream: true });
                    const lines = streamBuf.split("\n");
                    streamBuf = lines.pop() || "";
                    for (const line of lines) {
                      const trimmed = line.trim();
                      if (!trimmed.startsWith("data:")) continue;
                      const dataStr = trimmed.slice(5).trim();
                      if (dataStr === "[DONE]") continue;
                      try {
                        const item = JSON.parse(dataStr);
                        const deltaText =
                          (typeof item.delta === "string"
                            ? item.delta
                            : null) ||
                          (item.type === "response.output_text.delta" &&
                          typeof item.delta === "string"
                            ? item.delta
                            : null) ||
                          (item.type === "response.text.delta" &&
                          typeof item.delta === "string"
                            ? item.delta
                            : null) ||
                          item.delta?.text ||
                          item.choices?.[0]?.delta?.content ||
                          item.output?.[0]?.content?.[0]?.text ||
                          (item.type === "response.output_item.added" &&
                            item.item?.content?.[0]?.text) ||
                          "";
                        if (deltaText) replyText += deltaText;
                        if (!replyText && item.text) replyText = item.text;
                        if (!replyText && item.part?.text)
                          replyText = item.part.text;
                        if (!replyText && item.item?.content?.[0]?.text)
                          replyText = item.item.content[0].text;
                        if (item.usage) usage = item.usage;
                        if (item.response?.usage) usage = item.response.usage;
                        if (item.model) responseModel = item.model;
                        if (item.response?.model)
                          responseModel = item.response.model;
                      } catch {
                        /* skip non-JSON stream lines */
                      }
                    }
                  }
                  if (!replyText.trim())
                    replyText = "(Odpowiedź strumieniowa zakończona pomyślnie)";
                } else {
                  const rawText = await upstreamRes.text();
                  if (
                    rawText.includes("data:") ||
                    rawText.trim().startsWith("event:")
                  ) {
                    const lines = rawText.split("\n");
                    for (const line of lines) {
                      const trimmed = line.trim();
                      if (!trimmed.startsWith("data:")) continue;
                      const dataStr = trimmed.slice(5).trim();
                      if (dataStr === "[DONE]") continue;
                      try {
                        const item = JSON.parse(dataStr);
                        const deltaText =
                          (typeof item.delta === "string"
                            ? item.delta
                            : null) ||
                          (item.type === "response.output_text.delta" &&
                          typeof item.delta === "string"
                            ? item.delta
                            : null) ||
                          (item.type === "response.text.delta" &&
                          typeof item.delta === "string"
                            ? item.delta
                            : null) ||
                          item.delta?.text ||
                          item.choices?.[0]?.delta?.content ||
                          item.output?.[0]?.content?.[0]?.text ||
                          (item.type === "response.output_item.added" &&
                            item.item?.content?.[0]?.text) ||
                          "";
                        if (deltaText) replyText += deltaText;
                        if (!replyText && item.text) replyText = item.text;
                        if (!replyText && item.part?.text)
                          replyText = item.part.text;
                        if (!replyText && item.item?.content?.[0]?.text)
                          replyText = item.item.content[0].text;
                        if (item.usage) usage = item.usage;
                        if (item.response?.usage) usage = item.response.usage;
                        if (item.model) responseModel = item.model;
                        if (item.response?.model)
                          responseModel = item.response.model;
                      } catch {
                        /* skip non-JSON stream lines */
                      }
                    }
                    if (!replyText.trim())
                      replyText =
                        "(Odpowiedź strumieniowa zakończona pomyślnie)";
                  } else {
                    let data = {};
                    try {
                      data = JSON.parse(rawText);
                    } catch {
                      data = { response: rawText };
                    }
                    responseModel = data.model || effectiveModel;
                    if (isOauth) {
                      replyText =
                        data.output?.[0]?.content?.[0]?.text ||
                        data.message?.content?.parts?.[0] ||
                        (typeof data.response === "string"
                          ? data.response
                          : "") ||
                        data.choices?.[0]?.message?.content ||
                        JSON.stringify(data);
                    } else {
                      replyText =
                        data.choices?.[0]?.message?.content || rawText;
                    }
                    usage = data.usage || null;
                  }
                }
                accountManager.clearRateLimited(account.index);
                accountManager.recordAccountSuccess(account);
                account.lastTest = {
                  ok: true,
                  durationMs,
                  model: responseModel,
                  timestamp: Date.now(),
                };
                if (usage && auth.client) {
                  clientUsage?.record(auth.client, {
                    requests: 1,
                    inputTokens: usage.prompt_tokens || usage.input_tokens || 0,
                    outputTokens:
                      usage.completion_tokens || usage.output_tokens || 0,
                    model: responseModel,
                  });
                  notifyUsageMutated();
                }
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({
                    ok: true,
                    provider,
                    servingProvider,
                    isFallback,
                    account: account.name,
                    model: responseModel,
                    effort: reasoningEffort || undefined,
                    reply: replyText,
                    usage,
                    durationMs,
                    triedAccounts:
                      triedAccounts.length > 1 ? triedAccounts : undefined,
                  }),
                );
                return;
              } else {
                let errorMsg = `HTTP ${upstreamRes.status}`;
                let errorReason = "http_" + upstreamRes.status;
                let errData = null;
                try {
                  errData = await upstreamRes.json();
                  errorMsg =
                    errData.error?.message ||
                    errData.detail ||
                    errData.message ||
                    JSON.stringify(errData);
                } catch {
                  errorMsg = await upstreamRes.text().catch(() => errorMsg);
                }

                if (
                  isOauth &&
                  upstreamRes.status === 400 &&
                  typeof errorMsg === "string" &&
                  errorMsg.includes(
                    "not supported when using Codex with a ChatGPT account",
                  )
                ) {
                  errorMsg += ` (Wskazówka: backend ChatGPT Codex dla kont subskrypcyjnych OAuth obsługuje model 'gpt-5.6-sol' lub alias 'gpt-5.6'. Modele OpenAI API o3-mini/o1/gpt-4o wymagają konta z kluczem OpenAI API).`;
                }

                const codexRateLimitHeaders = {};
                for (const [key, value] of upstreamRes.headers.entries()) {
                  const k = key.toLowerCase();
                  if (k.startsWith("x-codex-") || k === "retry-after") {
                    codexRateLimitHeaders[k] = value;
                  }
                }
                accountManager.updateQuota(
                  account.index,
                  codexRateLimitHeaders,
                );

                if (upstreamRes.status === 429) {
                  const isUsageLimit =
                    isOauth &&
                    (errData?.error?.type === "usage_limit_reached" ||
                      codexRateLimitHeaders["x-codex-primary-used-percent"] ===
                        "100");
                  if (isUsageLimit) {
                    errorReason = "quota";
                    account.status = "exhausted";
                    const resetSec =
                      errData?.error?.resets_in_seconds ||
                      parseInt(
                        codexRateLimitHeaders[
                          "x-codex-primary-reset-after-seconds"
                        ],
                        10,
                      ) ||
                      3600;
                    account.exhaustedUntil = Date.now() + resetSec * 1000;
                    const resetMin = Math.ceil(resetSec / 60);
                    errorMsg = `Limit zapytań ChatGPT Plus wyczerpany (100% quota / reset za ok. ${resetMin} min) dla konta "${account.name}".`;
                    account.lastError = {
                      reason: "quota",
                      status: 429,
                      error: errorMsg,
                      timestamp: Date.now(),
                    };
                  } else {
                    errorReason = "rate-limit";
                    const retryAfterHeader =
                      upstreamRes.headers.get("retry-after");
                    let retryAfter = parseInt(retryAfterHeader, 10);
                    if (Number.isNaN(retryAfter) || retryAfter <= 0)
                      retryAfter = 60;
                    retryAfter = Math.min(Math.max(retryAfter, 1), 300);
                    accountManager.markRateLimited(account.index, retryAfter);
                    errorMsg = `Limit zapytań (429 Rate Limit / cooldown ${retryAfter}s) w ChatGPT/Codex dla konta "${account.name}".`;
                    account.lastError = {
                      reason: "rate-limit",
                      status: 429,
                      error: errorMsg,
                      timestamp: Date.now(),
                    };
                  }
                } else if (
                  upstreamRes.status === 401 ||
                  upstreamRes.status === 403
                ) {
                  errorReason = "auth";
                  account.lastError = {
                    reason: "auth",
                    status: upstreamRes.status,
                    error: `Błąd autoryzacji (${upstreamRes.status}): ${errorMsg}`,
                    timestamp: Date.now(),
                  };
                } else if (upstreamRes.status >= 500) {
                  errorReason = "server_error";
                  accountManager.recordAccountFailure(account);
                  account.lastError = {
                    reason: "server_error",
                    status: upstreamRes.status,
                    error: `Błąd serwera upstream Codex (${upstreamRes.status}): ${errorMsg}`,
                    timestamp: Date.now(),
                  };
                }
                account.lastTest = {
                  ok: false,
                  status: upstreamRes.status,
                  reason: errorReason,
                  error: errorMsg,
                  timestamp: Date.now(),
                };
                lastError = errorMsg;
                lastStatus = upstreamRes.status;

                if (targetAccount) {
                  res.writeHead(200, { "Content-Type": "application/json" });
                  res.end(
                    JSON.stringify({
                      ok: false,
                      status: upstreamRes.status,
                      provider,
                      servingProvider,
                      isFallback,
                      account: account.name,
                      model,
                      error: errorMsg,
                      durationMs,
                    }),
                  );
                  return;
                }
                console.warn(
                  `[AgentLB] Test chat failed on "${account.name}" (${upstreamRes.status}): ${errorMsg}. Sprawdzanie kolejnego konta...`,
                );
                continue;
              }
            }
          } catch (netErr) {
            accountManager.recordAccountFailure(account);
            lastError = `Błąd sieci podczas łączenia z kontem "${account.name}": ${netErr.message}`;
            lastStatus = 502;
            if (targetAccount) {
              const durationMs = Date.now() - startTime;
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  status: 502,
                  provider,
                  servingProvider,
                  account: account.name,
                  model,
                  error: lastError,
                  durationMs,
                }),
              );
              return;
            }
            console.warn(
              `[AgentLB] Test chat network error on "${account.name}": ${netErr.message}. Sprawdzanie kolejnego konta...`,
            );
            continue;
          }
        }

        // All candidates failed in Auto mode
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            status: lastStatus,
            provider,
            error: `Wszystkie wypróbowane konta (${triedAccounts.join(", ")}) zgłosiły błąd. Ostatni błąd: ${lastError}`,
            triedAccounts,
          }),
        );
        return;
      }

      // Health-Check: Status (GET /api/health-check/status)
      if (
        req.method === "GET" &&
        (normApiPath === "/api/health-check/status" ||
          normApiPath === "/health-check/status")
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            healthCheck: healthChecker.getStatus({ historyLimit: 50 }),
          }),
        );
        return;
      }

      // Health-Check: Run cycle (POST /api/health-check/run)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/health-check/run" ||
          normApiPath === "/health-check/run")
      ) {
        let bodyObj;
        try {
          bodyObj = await readControlJson(req);
          if (bodyObj.force != null && typeof bodyObj.force !== 'boolean') throw new Error('invalid force');
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "invalid health-check settings" }));
          return;
        }
        const urlObj = new URL(req.url, "http://127.0.0.1");
        const force =
          bodyObj.force != null
            ? !!bodyObj.force
            : urlObj.searchParams.get("force") === "true";
        const summary = await healthChecker.runCheckCycle({ force });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, summary }));
        return;
      }

      // Health-Check: Configure (POST /api/health-check/config)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/health-check/config" ||
          normApiPath === "/health-check/config")
      ) {
        let bodyObj;
        try {
          bodyObj = await readControlJson(req);
          if (bodyObj.enabled != null && typeof bodyObj.enabled !== 'boolean') throw new Error('invalid enabled');
          for (const field of ['intervalSeconds', 'trafficGracePeriodSeconds', 'errorBackoffSeconds']) {
            if (bodyObj[field] != null && (typeof bodyObj[field] !== 'number' || !Number.isFinite(bodyObj[field]) || bodyObj[field] < 0 || bodyObj[field] * 1000 > 2147483647)) throw new Error('invalid duration');
          }
          if (bodyObj.intervalSeconds > 0 && bodyObj.intervalSeconds < 1) throw new Error('interval too small');
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "invalid health-check settings" }));
          return;
        }
        const enabled =
          bodyObj.enabled != null ? !!bodyObj.enabled : healthChecker.enabled;
        const intervalMs =
          bodyObj.intervalSeconds != null
            ? Number(bodyObj.intervalSeconds) * 1000
            : healthChecker.intervalMs;
        const trafficGracePeriodMs =
          bodyObj.trafficGracePeriodSeconds != null
            ? Number(bodyObj.trafficGracePeriodSeconds) * 1000
            : healthChecker.trafficGracePeriodMs;
        const errorBackoffMs =
          bodyObj.errorBackoffSeconds != null
            ? Number(bodyObj.errorBackoffSeconds) * 1000
            : healthChecker.errorBackoffMs;

        const settings = {
          enabled,
          intervalSeconds: intervalMs / 1000,
          trafficGracePeriodSeconds: trafficGracePeriodMs / 1000,
          errorBackoffSeconds: errorBackoffMs / 1000,
        };
        // Persist before applying; an unsuccessful write cannot report success.
        await atomicConfigUpdate((cfg) => { cfg.autoHealthCheck = settings; });
        config.autoHealthCheck = settings;
        healthChecker.reschedule({ enabled, intervalMs, trafficGracePeriodMs, errorBackoffMs });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ ok: true, healthCheck: healthChecker.getStatus() }),
        );
        return;
      }

      if (normApiPath === "/api/accounts/access" && (req.method === "GET" || req.method === "POST")) {
        await handleAccountAccess(req, res, { accountManager, config, reload: hooks.reload });
        return;
      }

      if (normApiPath === "/api/client-groups" && (req.method === "GET" || req.method === "POST" || req.method === "DELETE")) {
        await handleClientGroups(req, res, { accountManager, config, reload: hooks.reload });
        return;
      }

      // Accounts: Export (GET /api/accounts/export & GET /accounts/export)
      if (
        req.method === "GET" &&
        (normApiPath === "/api/accounts/export" ||
          normApiPath === "/accounts/export")
      ) {
        const urlObj = new URL(
          req.url,
          `http://${req.headers.host || "localhost"}`,
        );
        const target =
          urlObj.searchParams.get("account") ||
          urlObj.searchParams.get("name") ||
          urlObj.searchParams.get("id");
        if (!target) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: 'missing "account" query parameter',
            }),
          );
          return;
        }
        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `no such account "${target}"` }),
          );
          return;
        }
        const mgr = accountManager.accounts[index];
        const raw = (mgr.id && (config.accounts || []).find((a) => a.id === mgr.id)) || mgr;
        if (!accountAllowsClient(mgr, null) || !accountAllowsClient(raw, null)) {
          denyClientPolicy(res, { error: "credentials for restricted accounts cannot be exported" });
          return;
        }
        const exportData = {
          name: mgr.name,
          provider: mgr.provider,
          type: mgr.type,
          planType: mgr.planType,
          email: mgr.email,
          accountId: mgr.accountId,
          priority: mgr.priority,
          routingPolicy: mgr.routingPolicy || "normal",
          accessToken: raw.accessToken || raw.credential || mgr.credential,
          refreshToken: raw.refreshToken || mgr.refreshToken,
          expiresAt: raw.expiresAt || mgr.expiresAt,
          exportedAt: new Date().toISOString(),
        };
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Disposition": `attachment; filename="${encodeURIComponent(mgr.name)}-export.json"`,
        });
        res.end(JSON.stringify(exportData, null, 2));
        return;
      }

      // Accounts: Add (POST /agentlb/api/accounts/add & POST /agentlb/accounts/add)

      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/add" || normApiPath === "/accounts/add")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const rawType = (body?.type || "").toLowerCase();
        const type =
          rawType ||
          (body?.importFrom ? "import" : body?.apiKey ? "api" : "oauth");
        const priority = Number.isInteger(body?.priority)
          ? body.priority
          : parseInt(body?.priority, 10) || 0;

        // 1. API Key (Anthropic, OpenAI/Codex, MWAPI, BYOK cloud/local presets, or custom upstream)
        if (type === "api" || type === "apikey") {
          const rawPreset =
            typeof body?.preset === "string"
              ? body.preset.trim().toLowerCase()
              : "";
          const presetObj = rawPreset
            ? Object.hasOwn(PROVIDER_PRESETS, rawPreset)
              ? PROVIDER_PRESETS[rawPreset]
              : null
            : null;
          if (rawPreset && !presetObj) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ ok: false, error: `unknown preset "${rawPreset}"` }),
            );
            return;
          }

          const allowPrivateUpstream = Boolean(body?.allowPrivateUpstream);
          const rawApiKey =
            typeof body?.apiKey === "string" ? body.apiKey.trim() : "";
          const apiKey =
            rawApiKey ||
            (presetObj && presetObj.requiresApiKey === false && allowPrivateUpstream
              ? "local-no-key"
              : "");
          if (!apiKey || /[\r\n]/.test(apiKey)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: !apiKey ? 'missing "apiKey"' : 'invalid "apiKey"',
              }),
            );
            return;
          }

          const reqProvider =
            typeof body?.provider === "string" && body.provider.trim()
              ? body.provider.trim().toLowerCase()
              : presetObj?.provider || DEFAULT_PROVIDER;
          if (rawPreset === "grok" && reqProvider !== presetObj.provider) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: 'Grok requires the "codex" protocol' }));
            return;
          }
          if (!isKnownProvider(reqProvider)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: `unsupported provider "${reqProvider}"`,
              }),
            );
            return;
          }

          const rawUpstream =
            body?.upstream !== undefined
              ? typeof body.upstream === "string"
                ? body.upstream.trim()
                : ""
              : presetObj?.upstream || "";
          let normalizedUpstream = null;
          if (rawUpstream) {
            try {
              normalizedUpstream = validateByokUpstreamUrl(rawUpstream, {
                allowPrivateUpstream,
              });
            } catch (err) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  error: err?.message || 'invalid "upstream" URL',
                }),
              );
              return;
            }
          }

          let normalizedByokPricing = null;
          if (body?.byokPricing !== undefined && body.byokPricing !== null) {
            try {
              normalizedByokPricing = validateByokPricing(body.byokPricing, "byokPricing");
            } catch (err) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  error: err?.message || 'invalid "byokPricing"',
                }),
              );
              return;
            }
          }

          const rawQuotaUrl =
            body?.quotaUrl !== undefined
              ? typeof body.quotaUrl === "string"
                ? body.quotaUrl.trim()
                : ""
              : presetObj?.quotaUrl || "";
          let normalizedQuotaUrl = null;
          if (rawQuotaUrl) {
            if (rawQuotaUrl.length > 512 || /[\r\n]/.test(rawQuotaUrl)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: 'invalid "quotaUrl"' }));
              return;
            }
            let parsedQuota;
            try {
              parsedQuota = new URL(rawQuotaUrl);
            } catch {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: 'invalid "quotaUrl"' }));
              return;
            }
            if (
              parsedQuota.protocol !== "https:" ||
              parsedQuota.username ||
              parsedQuota.password ||
              forbiddenForwardReason(parsedQuota.hostname)
            ) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  error: '"quotaUrl" must be a public https:// URL',
                }),
              );
              return;
            }
            normalizedQuotaUrl = parsedQuota.toString();
          }

          const rawAuthMode =
            typeof body?.authMode === "string" && body.authMode.trim()
              ? body.authMode.trim().toLowerCase()
              : presetObj?.authMode || (reqProvider === "codex" ? "bearer" : "x-api-key");
          if (rawAuthMode !== "x-api-key" && rawAuthMode !== "bearer") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: '"authMode" must be "x-api-key" or "bearer"',
              }),
            );
            return;
          }

          const rawDefaultModel =
            body?.defaultModel !== undefined
              ? typeof body.defaultModel === "string"
                ? body.defaultModel.trim()
                : ""
              : presetObj?.defaultModel || "";
          if (rawDefaultModel && !/^[a-zA-Z0-9._:/-]{1,128}$/.test(rawDefaultModel)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: 'invalid "defaultModel"' }));
            return;
          }

          let normalizedModelMap = null;
          if (body?.modelMap !== undefined && body.modelMap !== null) {
            if (typeof body.modelMap !== "object" || Array.isArray(body.modelMap)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: '"modelMap" must be an object' }));
              return;
            }
            const entries = Object.entries(body.modelMap);
            if (entries.length > 64) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: '"modelMap" has too many entries' }));
              return;
            }
            const cleanMap = {};
            for (const [k, v] of entries) {
              if (
                k === "__proto__" ||
                k === "constructor" ||
                k === "prototype" ||
                !/^[a-zA-Z0-9._:/*-]{1,128}$/.test(k) ||
                typeof v !== "string" ||
                !/^[a-zA-Z0-9._:/-]{1,128}$/.test(v.trim())
              ) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({ ok: false, error: `invalid "modelMap" entry "${k}"` }),
                );
                return;
              }
              cleanMap[k] = v.trim();
            }
            if (Object.keys(cleanMap).length > 0) normalizedModelMap = cleanMap;
          } else if (body?.mapAllModels && rawDefaultModel) {
            normalizedModelMap = { "*": rawDefaultModel };
          }

          const rawLabel =
            typeof body?.upstreamLabel === "string" && body.upstreamLabel.trim()
              ? body.upstreamLabel.trim().replace(/[\r\n\x00-\x1f\x7f]+/g, " ").slice(0, 40)
              : presetObj?.label || null;

          let name = typeof body?.name === "string" ? body.name.trim() : "";
          if (!name) {
            const prefix = presetObj
              ? presetObj.id
              : reqProvider === "codex"
                ? "codex-api"
                : "api";
            const count =
              (config.accounts || []).filter((a) => a.name.startsWith(`${prefix}-`))
                .length + 1;
            name = `${prefix}-${count}`;
          }

          const newAccount = {
            id: mintAccountId(),
            name,
            type: "apikey",
            provider: reqProvider,
            apiKey,
            priority,
            ...(presetObj ? { preset: presetObj.id } : {}),
            ...(normalizedUpstream ? { upstream: normalizedUpstream } : {}),
            ...(rawLabel ? { upstreamLabel: rawLabel } : {}),
            ...(rawAuthMode !== (reqProvider === "codex" ? "bearer" : "x-api-key") || normalizedUpstream
              ? { authMode: rawAuthMode }
              : {}),
            ...(rawDefaultModel ? { defaultModel: rawDefaultModel } : {}),
            ...(normalizedModelMap ? { modelMap: normalizedModelMap } : {}),
            ...(normalizedQuotaUrl ? { quotaUrl: normalizedQuotaUrl } : {}),
            ...(allowPrivateUpstream ? { allowPrivateUpstream: true } : {}),
            ...(normalizedByokPricing ? { byokPricing: normalizedByokPricing } : {}),
          };

          await atomicConfigUpdate((disk) => {
            if (!Array.isArray(disk.accounts)) disk.accounts = [];
            disk.accounts.push(newAccount);
          });

          if (hooks.reload) await hooks.reload();
          const liveIdx = resolveAccountPin(accountManager, newAccount.id || name);
          if (liveIdx != null && hasBackendQuota(accountManager.accounts[liveIdx])) {
            const liveAcct = accountManager.accounts[liveIdx];
            fetchBackendQuota(liveAcct)
              .then((bq) => {
                if (bq && !bq.error) accountManager.applyBackendQuota(liveAcct.index, bq);
              })
              .catch(() => {});
          }
          console.log(
            `[AgentLB] Added API key account "${name}" (provider=${reqProvider}${normalizedUpstream ? `, upstream=${normalizedUpstream}` : ""}, web control)`,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              account: name,
              id: newAccount.id,
              type: "api",
              provider: reqProvider,
              ...(normalizedUpstream ? { upstream: normalizedUpstream } : {}),
              ...(normalizedQuotaUrl ? { quotaUrl: normalizedQuotaUrl } : {}),
            }),
          );
          return;
        }

        // 3. Import from file path on server (importFrom or type: "import")
        if (type === "import" || body?.importFrom) {
          const fromPath = (
            typeof body?.importFrom === "string"
              ? body.importFrom
              : body?.fromPath || "~/.claude/.credentials.json"
          ).trim();
          const reqProvider =
            body?.provider ||
            (fromPath.toLowerCase().includes("codex") ? "codex" : "anthropic");

          if (reqProvider === "codex") {
            let codexCreds = null;
            try {
              codexCreds = await importCodexCredentials(fromPath);
            } catch (err) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  error: `Failed to import Codex credentials from "${fromPath}": ${err.message}`,
                }),
              );
              return;
            }

            let name = typeof body?.name === "string" ? body.name.trim() : "";
            if (!name && codexCreds?.email) name = codexCreds.email;
            if (!name) {
              const count =
                (config.accounts || []).filter((a) => a.provider === "codex")
                  .length + 1;
              name = `codex-${count}`;
            }

            const newAccount = {
              id: mintAccountId(),
              name,
              type: "oauth",
              provider: "codex",
              importFrom: fromPath,
              source: "import",
              accessToken: codexCreds.accessToken,
              refreshToken: codexCreds.refreshToken || null,
              accountId: codexCreds.accountId || null,
              email: codexCreds.email || null,
              planType: codexCreds.planType || null,
              priority,
            };

            await atomicConfigUpdate((disk) => {
              if (!Array.isArray(disk.accounts)) disk.accounts = [];
              disk.accounts.push(newAccount);
            });

            if (hooks.reload) await hooks.reload();
            console.log(
              `[AgentLB] Imported Codex account "${name}" from ${fromPath} (web control)`,
            );
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                account: name,
                id: newAccount.id,
                type: "oauth",
                provider: "codex",
                importFrom: fromPath,
                email: codexCreds?.email,
              }),
            );
            return;
          }

          let creds = null;
          try {
            creds = await importCredentials(fromPath);
          } catch (err) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: `Failed to import credentials from "${fromPath}": ${err.message}`,
              }),
            );
            return;
          }

          let profile = null;
          if (creds?.accessToken) {
            try {
              profile = await fetchProfile(creds.accessToken);
            } catch {
              /* best effort */
            }
          }

          let name = typeof body?.name === "string" ? body.name.trim() : "";
          if (!name && profile?.email) name = profile.email;
          if (!name) {
            const count =
              (config.accounts || []).filter((a) =>
                a.name.startsWith("account-"),
              ).length + 1;
            name = `account-${count}`;
          }

          const newAccount = {
            id: mintAccountId(),
            name,
            type: "oauth",
            importFrom: fromPath,
            source: "import",
            accessToken: creds?.accessToken,
            refreshToken: creds?.refreshToken || null,
            expiresAt: creds?.expiresAt || null,
            accountUuid: profile?.accountUuid || null,
            orgUuid: profile?.orgUuid || null,
            orgName: profile?.orgName || null,
            organizationType: profile?.organizationType || null,
            rateLimitTier: profile?.rateLimitTier || null,
            seatTier: profile?.seatTier || null,
            hasClaudeMax: profile?.hasClaudeMax ?? null,
            hasClaudePro: profile?.hasClaudePro ?? null,
            priority,
          };

          await atomicConfigUpdate((disk) => {
            if (!Array.isArray(disk.accounts)) disk.accounts = [];
            disk.accounts.push(newAccount);
          });

          if (hooks.reload) await hooks.reload();
          console.log(
            `[AgentLB] Imported account "${name}" from ${fromPath} (web control)`,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              account: name,
              id: newAccount.id,
              type: "oauth",
              importFrom: fromPath,
            }),
          );
          return;
        }

        // 2. OAuth session (pasted tokens or credentials JSON)
        if (type === "oauth") {
          let accessToken =
            typeof body?.accessToken === "string"
              ? body.accessToken.trim()
              : "";
          let refreshToken =
            typeof body?.refreshToken === "string"
              ? body.refreshToken.trim()
              : null;
          let expiresAt =
            typeof body?.expiresAt === "number" ? body.expiresAt : null;
          let name = typeof body?.name === "string" ? body.name.trim() : "";

          const jsonInput = body?.credentialsJson || body?.credentials;
          if (jsonInput) {
            try {
              const parsed =
                typeof jsonInput === "string"
                  ? JSON.parse(jsonInput)
                  : jsonInput;
              const data = parsed.claudeAiOauth || parsed;
              if (data.accessToken) accessToken = data.accessToken;
              if (data.refreshToken) refreshToken = data.refreshToken;
              if (data.expiresAt)
                expiresAt =
                  typeof data.expiresAt === "number"
                    ? data.expiresAt
                    : typeof data.expiresAt === "string"
                      ? new Date(data.expiresAt).getTime()
                      : null;
            } catch (e) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  error: "invalid credentials JSON: " + e.message,
                }),
              );
              return;
            }
          }

          if (!accessToken) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ ok: false, error: "missing accessToken" }),
            );
            return;
          }

          let profile = null;
          try {
            profile = await fetchProfile(accessToken);
          } catch {
            /* best effort */
          }

          if (!name && profile?.email) name = profile.email;
          if (!name) {
            const count =
              (config.accounts || []).filter((a) =>
                a.name.startsWith("account-"),
              ).length + 1;
            name = `account-${count}`;
          }

          const newAccount = {
            id: mintAccountId(),
            name,
            type: "oauth",
            source: "web",
            accessToken,
            refreshToken,
            expiresAt,
            accountUuid: profile?.accountUuid || body?.accountUuid || null,
            orgUuid: profile?.orgUuid || body?.orgUuid || null,
            orgName: profile?.orgName || body?.orgName || null,
            organizationType: profile?.organizationType || null,
            rateLimitTier: profile?.rateLimitTier || null,
            seatTier: profile?.seatTier || null,
            hasClaudeMax: profile?.hasClaudeMax ?? null,
            hasClaudePro: profile?.hasClaudePro ?? null,
            priority,
          };

          await atomicConfigUpdate((disk) => {
            if (!Array.isArray(disk.accounts)) disk.accounts = [];
            let idx = findUpsertTarget(disk.accounts, newAccount);
            if (idx < 0 && name) {
              idx = disk.accounts.findIndex((a) => a.name === name);
            }
            if (idx >= 0) {
              const prev = disk.accounts[idx];
              disk.accounts[idx] = updateAccountEntry(prev, newAccount);
              name = prev.name;
            } else {
              disk.accounts.push(newAccount);
            }
          });

          if (hooks.reload) await hooks.reload();
          const reloaded = accountManager.accounts.find((a) => a.name === name);
          if (reloaded) {
            reloaded.lastError = null;
            reloaded.entitlementDeniedUntil = null;
            reloaded.identityVerificationUntil = null;
            reloaded.unavailable = null;
            reloaded.status = "active";
          }
          console.log(
            `[AgentLB] Added/updated OAuth account "${name}" (web control)`,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              account: name,
              id: newAccount.id,
              type: "oauth",
              email: profile?.email,
            }),
          );
          return;
        }

        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            error: `unsupported account type "${type}"`,
          }),
        );
        return;
      }

      // Accounts: Edit API-key / BYOK / MWAPI / MiraiAPI account (POST /api/accounts/edit & /accounts/edit)
      if (
        req.method === "POST" &&
        (normApiPath === "/api/accounts/edit" || normApiPath === "/accounts/edit")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const target =
          typeof body?.id === "string" && body.id.trim()
            ? body.id.trim()
            : typeof body?.account === "string" && body.account.trim()
              ? body.account.trim()
              : typeof body?.oldName === "string" && body.oldName.trim()
                ? body.oldName.trim()
                : "";
        if (!target) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: 'missing "account" (or "id")' }));
          return;
        }

        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `no such account "${target}"` }),
          );
          return;
        }

        const mgr = accountManager.accounts[index];
        if (!isApiKeyAccount(mgr)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: "only API-key / BYOK accounts can be edited here",
            }),
          );
          return;
        }

        const oldName = mgr.name;
        const nextName =
          body?.name !== undefined || body?.newName !== undefined
            ? String(body?.newName ?? body?.name ?? "").trim()
            : oldName;
        if (!nextName || /[\r\n]/.test(nextName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: 'invalid "name"' }));
          return;
        }
        const duplicate = accountManager.accounts.find(
          (a) => a !== mgr && a.name.toLowerCase() === nextName.toLowerCase(),
        );
        if (duplicate) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: `account with name "${nextName}" already exists`,
            }),
          );
          return;
        }

        const hasPresetField = body?.preset !== undefined;
        const rawPreset = hasPresetField
          ? typeof body.preset === "string"
            ? body.preset.trim().toLowerCase()
            : ""
          : mgr.preset || "";
        const presetObj = rawPreset
          ? Object.hasOwn(PROVIDER_PRESETS, rawPreset)
            ? PROVIDER_PRESETS[rawPreset]
            : null
          : null;
        if (rawPreset && !presetObj) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: `unknown preset "${rawPreset}"` }),
          );
          return;
        }

        const allowPrivateUpstream =
          body?.allowPrivateUpstream !== undefined
            ? Boolean(body.allowPrivateUpstream)
            : Boolean(mgr.allowPrivateUpstream);

        let nextApiKey = null;
        if (body?.apiKey !== undefined && body.apiKey !== null) {
          if (typeof body.apiKey !== "string") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: 'invalid "apiKey"' }));
            return;
          }
          const trimmedKey = body.apiKey.trim();
          if (/[\r\n]/.test(trimmedKey)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: 'invalid "apiKey"' }));
            return;
          }
          if (trimmedKey) {
            nextApiKey = trimmedKey;
          }
        }

        const reqProvider =
          typeof body?.provider === "string" && body.provider.trim()
            ? body.provider.trim().toLowerCase()
            : mgr.provider || presetObj?.provider || DEFAULT_PROVIDER;
        if (rawPreset === "grok" && reqProvider !== PROVIDER_PRESETS.grok.provider) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: 'Grok requires the "codex" protocol' }));
          return;
        }
        if (!isKnownProvider(reqProvider) || (reqProvider === "grok" && rawPreset !== "grok")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: `unsupported provider "${reqProvider}"`,
            }),
          );
          return;
        }

        const hasUpstreamField = body?.upstream !== undefined;
        const rawUpstream = hasUpstreamField
          ? typeof body.upstream === "string"
            ? body.upstream.trim()
            : ""
          : mgr.upstream || presetObj?.upstream || "";
        let normalizedUpstream = null;
        if (rawUpstream) {
          try {
            normalizedUpstream = validateByokUpstreamUrl(rawUpstream, {
              allowPrivateUpstream,
            });
          } catch (err) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: err?.message || 'invalid "upstream" URL',
              }),
            );
            return;
          }
        }

        let nextByokPricing = mgr.byokPricing || null;
        if (body?.byokPricing !== undefined) {
          if (body.byokPricing === null) {
            nextByokPricing = null;
          } else {
            try {
              nextByokPricing = validateByokPricing(body.byokPricing, "byokPricing");
            } catch (err) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify({
                  ok: false,
                  error: err?.message || 'invalid "byokPricing"',
                }),
              );
              return;
            }
          }
        }

        const hasQuotaUrlField = body?.quotaUrl !== undefined;
        const rawQuotaUrl = hasQuotaUrlField
          ? typeof body.quotaUrl === "string"
            ? body.quotaUrl.trim()
            : ""
          : mgr.quotaUrl || "";
        let normalizedQuotaUrl = null;
        if (rawQuotaUrl) {
          if (rawQuotaUrl.length > 512 || /[\r\n]/.test(rawQuotaUrl)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: 'invalid "quotaUrl"' }));
            return;
          }
          let parsedQuota;
          try {
            parsedQuota = new URL(rawQuotaUrl);
          } catch {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: 'invalid "quotaUrl"' }));
            return;
          }
          if (
            parsedQuota.protocol !== "https:" ||
            parsedQuota.username ||
            parsedQuota.password ||
            forbiddenForwardReason(parsedQuota.hostname)
          ) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: '"quotaUrl" must be a public https:// URL',
              }),
            );
            return;
          }
          normalizedQuotaUrl = parsedQuota.toString();
        }

        const rawAuthMode =
          typeof body?.authMode === "string" && body.authMode.trim()
            ? body.authMode.trim().toLowerCase()
            : mgr.authMode || presetObj?.authMode || (reqProvider === "codex" ? "bearer" : "x-api-key");
        if (rawAuthMode !== "x-api-key" && rawAuthMode !== "bearer") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: '"authMode" must be "x-api-key" or "bearer"',
            }),
          );
          return;
        }

        const hasDefaultModelField = body?.defaultModel !== undefined;
        const rawDefaultModel = hasDefaultModelField
          ? typeof body.defaultModel === "string"
            ? body.defaultModel.trim()
            : ""
          : mgr.defaultModel || "";
        if (rawDefaultModel && !/^[a-zA-Z0-9._:/-]{1,128}$/.test(rawDefaultModel)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: 'invalid "defaultModel"' }));
          return;
        }

        let normalizedModelMap =
          mgr.modelMap && typeof mgr.modelMap === "object"
            ? { ...mgr.modelMap }
            : null;
        if (body?.modelMap !== undefined) {
          if (body.modelMap === null) {
            normalizedModelMap = null;
          } else {
            if (typeof body.modelMap !== "object" || Array.isArray(body.modelMap)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: '"modelMap" must be an object' }));
              return;
            }
            const entries = Object.entries(body.modelMap);
            if (entries.length > 64) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: '"modelMap" has too many entries' }));
              return;
            }
            const cleanMap = {};
            for (const [k, v] of entries) {
              if (
                k === "__proto__" ||
                k === "constructor" ||
                k === "prototype" ||
                !/^[a-zA-Z0-9._:/*-]{1,128}$/.test(k) ||
                typeof v !== "string" ||
                !/^[a-zA-Z0-9._:/-]{1,128}$/.test(v.trim())
              ) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(
                  JSON.stringify({ ok: false, error: `invalid "modelMap" entry "${k}"` }),
                );
                return;
              }
              cleanMap[k] = v.trim();
            }
            normalizedModelMap = Object.keys(cleanMap).length > 0 ? cleanMap : null;
          }
        } else if (typeof body?.mapAllModels === "boolean") {
          const nextMap = normalizedModelMap ? { ...normalizedModelMap } : {};
          if (body.mapAllModels && rawDefaultModel) {
            nextMap["*"] = rawDefaultModel;
          } else {
            delete nextMap["*"];
          }
          normalizedModelMap = Object.keys(nextMap).length > 0 ? nextMap : null;
        } else if (
          hasDefaultModelField &&
          normalizedModelMap &&
          Object.hasOwn(normalizedModelMap, "*") &&
          normalizedModelMap["*"] === (mgr.defaultModel || "")
        ) {
          const nextMap = { ...normalizedModelMap };
          if (rawDefaultModel) nextMap["*"] = rawDefaultModel;
          else delete nextMap["*"];
          normalizedModelMap = Object.keys(nextMap).length > 0 ? nextMap : null;
        }

        const nextPriority =
          body?.priority !== undefined
            ? Number.isInteger(body.priority)
              ? body.priority
              : parseInt(body.priority, 10) || 0
            : mgr.priority || 0;

        const nextLabel =
          body?.upstreamLabel !== undefined
            ? typeof body.upstreamLabel === "string" && body.upstreamLabel.trim()
              ? body.upstreamLabel.trim().replace(/[\r\n\x00-\x1f\x7f]+/g, " ").slice(0, 40)
              : null
            : presetObj?.label || mgr.upstreamLabel || null;
        const persistsAuthMode =
          rawAuthMode !== (reqProvider === "codex" ? "bearer" : "x-api-key") ||
          Boolean(normalizedUpstream);

        const applyEditedFields = (target) => {
          target.name = nextName;
          target.provider = reqProvider;
          target.priority = nextPriority;
          if (presetObj) target.preset = presetObj.id;
          else delete target.preset;
          if (normalizedUpstream) target.upstream = normalizedUpstream;
          else delete target.upstream;
          if (nextLabel) target.upstreamLabel = nextLabel;
          else delete target.upstreamLabel;
          if (persistsAuthMode) target.authMode = rawAuthMode;
          else delete target.authMode;
          if (rawDefaultModel) target.defaultModel = rawDefaultModel;
          else delete target.defaultModel;
          if (normalizedModelMap) target.modelMap = normalizedModelMap;
          else delete target.modelMap;
          if (normalizedQuotaUrl) target.quotaUrl = normalizedQuotaUrl;
          else delete target.quotaUrl;
          if (allowPrivateUpstream) target.allowPrivateUpstream = true;
          else delete target.allowPrivateUpstream;
          if (nextByokPricing) target.byokPricing = nextByokPricing;
          else delete target.byokPricing;
        };

        await atomicConfigUpdate((disk) => {
          const dAcct = (disk.accounts || []).find(
            (a) =>
              (mgr.id && a.id === mgr.id) ||
              sameIdentity(a, mgr) ||
              a.name === oldName,
          );
          if (!dAcct) return;
          applyEditedFields(dAcct);
          if (nextApiKey) {
            dAcct.apiKey = nextApiKey;
            delete dAcct.credential;
          } else if (
            !dAcct.apiKey &&
            !dAcct.credential &&
            presetObj &&
            presetObj.requiresApiKey === false &&
            allowPrivateUpstream
          ) {
            dAcct.apiKey = "local-no-key";
          }
        });

        // Mirror the edit onto the live manager/config pair before reload so
        // syncAccountsFromDisk pairs the renamed account instead of seeing a
        // remove+add, and protocol/field edits apply even without a full restart.
        const cAcct = (config.accounts || []).find(
          (a) =>
            (mgr.id && a.id === mgr.id) ||
            sameIdentity(a, mgr) ||
            a.name === oldName,
        );
        if (cAcct) applyEditedFields(cAcct);
        applyEditedFields(mgr);
        mgr.preset = presetObj ? presetObj.id : null;
        mgr.upstream = normalizedUpstream || null;
        mgr.upstreamLabel = nextLabel || null;
        mgr.authMode = persistsAuthMode ? rawAuthMode : null;
        mgr.defaultModel = rawDefaultModel || null;
        mgr.modelMap = normalizedModelMap || null;
        mgr.quotaUrl = normalizedQuotaUrl || null;
        mgr.allowPrivateUpstream = allowPrivateUpstream ? true : null;
        mgr.byokPricing = nextByokPricing || null;
        if (nextApiKey) {
          mgr.type = "apikey";
          mgr.credential = nextApiKey;
          mgr.refreshToken = null;
          mgr.expiresAt = null;
        }

        if (hooks.reload) await hooks.reload();
        const liveIdx = resolveAccountPin(accountManager, mgr.id || nextName);
        if (liveIdx != null) {
          const liveAcct = accountManager.accounts[liveIdx];
          if (nextApiKey || hasUpstreamField || hasDefaultModelField) {
            liveAcct.lastError = null;
            liveAcct.unavailable = null;
            if (!liveAcct.disabled) liveAcct.status = "active";
          }
          if (hasBackendQuota(liveAcct)) {
            fetchBackendQuota(liveAcct)
              .then((bq) => {
                if (bq && !bq.error) accountManager.applyBackendQuota(liveAcct.index, bq);
              })
              .catch(() => {});
          }
        }
        console.log(
          `[AgentLB] Updated API key account "${nextName}" (provider=${reqProvider}${normalizedUpstream ? `, upstream=${normalizedUpstream}` : ""}, web control)`,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            account: nextName,
            oldName,
            id: mgr.id || null,
            type: "api",
            provider: reqProvider,
            preset: presetObj ? presetObj.id : null,
            defaultModel: rawDefaultModel || null,
            upstream: normalizedUpstream || null,
            quotaUrl: normalizedQuotaUrl || null,
          }),
        );
        return;
      }

      // OAuth Flow: Start
      if (
        req.method === "GET" &&
        (normApiPath === "/oauth/start" || reqPath === "/agent-lb/oauth/start")
      ) {
        cleanExpiredOAuthStates();
        const reqUrl = new URL(req.url, "http://localhost");
        const provider = reqUrl.searchParams.get("provider") || "anthropic";
        const codeVerifier = randomBytes(32).toString("base64url");
        const codeChallenge = createHash("sha256")
          .update(codeVerifier)
          .digest("base64url");
        const state = randomBytes(32).toString("base64url");

        if (provider === "codex") {
          const authUrl = buildCodexAuthUrl({ state, codeChallenge });
          pendingOAuthStates.set(state, {
            codeVerifier,
            createdAt: Date.now(),
            provider: "codex",
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              authUrl,
              state,
              provider: "codex",
            }),
          );
          return;
        }

        const redirectUri = MANUAL_LOGIN_REDIRECT_URI;

        const authUrl = new URL(OAUTH_AUTHORIZE);
        authUrl.searchParams.set("code", "true");
        authUrl.searchParams.set("client_id", DEFAULT_CLIENT_ID);
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set("scope", OAUTH_SCOPES);
        authUrl.searchParams.set("code_challenge", codeChallenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        authUrl.searchParams.set("state", state);

        pendingOAuthStates.set(state, {
          codeVerifier,
          createdAt: Date.now(),
          provider: "anthropic",
        });

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            authUrl: authUrl.toString(),
            state,
            provider: "anthropic",
          }),
        );
        return;
      }

      // Device Code Flow: Start — request a device code from OpenAI
      if (
        req.method === "POST" &&
        (normApiPath === "/oauth/device-start" ||
          reqPath === "/agent-lb/oauth/device-start")
      ) {
        cleanExpiredOAuthStates();
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "invalid request body" }));
          return;
        }
        const provider = body?.provider || "codex";
        if (provider === "grok") {
          try {
            const started = await grokLogins.start();
            pendingOAuthStates.set(started.loginId, {
              createdAt: Date.now(),
              provider: "grok",
              type: "grok-login",
              expiresAt: started.expiresAt,
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              ok: true,
              deviceAuthId: started.loginId,
              userCode: started.userCode || null,
              verificationUrl: started.verificationUrl,
              interval: started.interval || 3,
              expiresAt: started.expiresAt,
            }));
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: err.message || "Grok login failed" }));
          }
          return;
        }
        if (provider !== "codex") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error:
                "Device code flow is only supported for the codex provider",
            }),
          );
          return;
        }
        try {
          const dc = await requestDeviceCode();
          // Store the pending device auth so device-poll can look it up.
          pendingOAuthStates.set(dc.deviceAuthId, {
            createdAt: Date.now(),
            provider: "codex",
            type: "device-code",
            userCode: dc.userCode,
            interval: dc.interval,
            expiresAt: dc.expiresAt,
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              deviceAuthId: dc.deviceAuthId,
              userCode: dc.userCode,
              verificationUrl: DEVICE_VERIFICATION_URL,
              interval: dc.interval,
              expiresAt: dc.expiresAt,
            }),
          );
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: "Device code request failed: " + err.message,
            }),
          );
        }
        return;
      }

      // Device Code Flow: Poll — check whether the user has approved the code
      if (
        req.method === "POST" &&
        (normApiPath === "/oauth/device-poll" ||
          reqPath === "/agent-lb/oauth/device-poll")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "invalid request body" }));
          return;
        }
        const deviceAuthId = body?.deviceAuthId;
        const userCode = body?.userCode;
        const stored = pendingOAuthStates.get(deviceAuthId);
        if (!deviceAuthId || (!userCode && stored?.type !== "grok-login")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: "deviceAuthId and userCode are required",
            }),
          );
          return;
        }
        if (stored?.type === "grok-login") {
          const result = grokLogins.poll(deviceAuthId);
          if (result.status === "pending") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, status: "pending", verificationUrl: result.verificationUrl || null }));
            return;
          }
          if (result.status !== "complete") {
            pendingOAuthStates.delete(deviceAuthId);
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: result.error || "Grok login failed" }));
            return;
          }
          pendingOAuthStates.delete(deviceAuthId);
          const creds = result.credentials;
          const priority = Number.isInteger(body?.priority) ? body.priority : parseInt(body?.priority, 10) || 0;
          let name = typeof body?.name === "string" ? body.name.trim() : "";
          if (!name && creds.email) name = creds.email;
          if (!name) {
            const count = (config.accounts || []).filter((a) => a.provider === "grok").length + 1;
            name = `grok-${count}`;
          }
          const newAccount = {
            id: mintAccountId(),
            name,
            type: "oauth",
            provider: "grok",
            source: "web-grok-login",
            accessToken: creds.accessToken,
            refreshToken: creds.refreshToken || null,
            accountId: creds.accountId || null,
            email: creds.email || null,
            expiresAt: creds.expiresAt || null,
            oidcClientId: creds.clientId || null,
            oidcIssuer: creds.issuer || null,
            priority,
          };
          await atomicConfigUpdate((disk) => {
            if (!Array.isArray(disk.accounts)) disk.accounts = [];
            // Match only existing Grok accounts to avoid overwriting Claude/Codex accounts on name collision
            const grokIndices = [];
            const grokAccounts = [];
            for (let i = 0; i < disk.accounts.length; i++) {
              if (providerOf(disk.accounts[i]) === "grok") {
                grokIndices.push(i);
                grokAccounts.push(disk.accounts[i]);
              }
            }
            const subIdx = findUpsertTarget(grokAccounts, newAccount);
            if (subIdx >= 0) {
              const idx = grokIndices[subIdx];
              const prev = disk.accounts[idx];
              disk.accounts[idx] = updateAccountEntry(prev, newAccount);
              name = prev.name;
            } else {
              disk.accounts.push(newAccount);
            }
          });
          if (hooks.reload) await hooks.reload();
          console.log(`[AgentLB] Added Grok account "${name}" via device login`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, status: "complete", account: name, email: creds.email || null }));
          return;
        }
        if (!stored || stored.type !== "device-code") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: "unknown or expired device auth session",
            }),
          );
          return;
        }

        // Single poll attempt (no loop — the dashboard frontend re-calls every N seconds)
        try {
          let result;
          try {
            result = await pollDeviceCodeOnce({
              deviceAuthId,
              userCode,
              signal: AbortSignal.timeout(15_000),
            });
          } catch (err) {
            pendingOAuthStates.delete(deviceAuthId);
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: err.message || "device code rejected",
              }),
            );
            return;
          }
          if (result.status === "pending") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, status: "pending" }));
            return;
          }
          const codexCreds = result.credentials;

          pendingOAuthStates.delete(deviceAuthId);

          const priority = Number.isInteger(body?.priority)
            ? body.priority
            : parseInt(body?.priority, 10) || 0;
          let name = typeof body?.name === "string" ? body.name.trim() : "";
          if (!name && codexCreds?.email) name = codexCreds.email;
          if (!name) {
            const count =
              (config.accounts || []).filter((a) => a.provider === "codex")
                .length + 1;
            name = `codex-${count}`;
          }

          const newAccount = {
            id: mintAccountId(),
            name,
            type: "oauth",
            provider: "codex",
            source: "web-device-code",
            accessToken: codexCreds.accessToken,
            refreshToken: codexCreds.refreshToken || null,
            accountId: codexCreds.accountId || null,
            email: codexCreds.email || null,
            planType: codexCreds.planType || null,
            expiresAt: codexCreds.expiresAt || null,
            priority,
          };

          await atomicConfigUpdate((disk) => {
            if (!Array.isArray(disk.accounts)) disk.accounts = [];
            const idx = findUpsertTarget(disk.accounts, newAccount);
            if (idx >= 0) {
              const prev = disk.accounts[idx];
              disk.accounts[idx] = updateAccountEntry(prev, newAccount);
              name = prev.name;
            } else {
              disk.accounts.push(newAccount);
            }
          });

          if (hooks.reload) await hooks.reload();
          console.log(
            `[AgentLB] Successfully authenticated Codex account "${name}" via device code (web control)`,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              status: "complete",
              account: name,
              email: codexCreds?.email,
            }),
          );
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: "Device code poll error: " + err.message,
            }),
          );
        }
        return;
      }

      // OAuth Flow: Complete
      if (
        req.method === "POST" &&
        (normApiPath === "/oauth/complete" ||
          reqPath === "/agent-lb/oauth/complete")
      ) {
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || "{}");
        } catch (err) {
          const tooLarge = err.message === "body too large";
          res.writeHead(tooLarge ? 413 : 400, {
            "Content-Type": "application/json",
          });
          res.end(
            JSON.stringify({
              ok: false,
              error: tooLarge
                ? "request body too large"
                : "invalid request body",
            }),
          );
          return;
        }

        const rawCode = typeof body?.code === "string" ? body.code.trim() : "";
        const state = typeof body?.state === "string" ? body.state.trim() : "";
        const priority = Number.isInteger(body?.priority)
          ? body.priority
          : parseInt(body?.priority, 10) || 0;
        let name = typeof body?.name === "string" ? body.name.trim() : "";

        if (!state || !pendingOAuthStates.has(state)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error:
                "invalid or expired OAuth state — please start login again",
            }),
          );
          return;
        }

        const stored = pendingOAuthStates.get(state);
        const { codeVerifier } = stored;
        const provider = stored.provider || "anthropic";
        pendingOAuthStates.delete(state);

        if (provider === "codex") {
          let codeToExchange = rawCode;
          if (rawCode.includes("code=")) {
            try {
              const u = new URL(
                rawCode.startsWith("http")
                  ? rawCode
                  : `http://localhost/${rawCode}`,
              );
              codeToExchange = u.searchParams.get("code") || rawCode;
            } catch {}
          }

          let codexCreds;
          try {
            codexCreds = await exchangeCodexCode({
              code: codeToExchange,
              codeVerifier,
            });
          } catch (err) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error: "Codex token exchange failed: " + err.message,
              }),
            );
            return;
          }

          if (!name && codexCreds?.email) name = codexCreds.email;
          if (!name) {
            const count =
              (config.accounts || []).filter((a) => a.provider === "codex")
                .length + 1;
            name = `codex-${count}`;
          }

          const newAccount = {
            id: mintAccountId(),
            name,
            type: "oauth",
            provider: "codex",
            source: "web-oauth",
            accessToken: codexCreds.accessToken,
            refreshToken: codexCreds.refreshToken || null,
            accountId: codexCreds.accountId || null,
            email: codexCreds.email || null,
            planType: codexCreds.planType || null,
            expiresAt: codexCreds.expiresAt || null,
            priority,
          };

          await atomicConfigUpdate((disk) => {
            if (!Array.isArray(disk.accounts)) disk.accounts = [];
            let idx = findUpsertTarget(disk.accounts, newAccount);
            if (idx < 0 && name) {
              idx = disk.accounts.findIndex((a) => a.name === name);
            }
            if (idx >= 0) {
              const prev = disk.accounts[idx];
              disk.accounts[idx] = updateAccountEntry(prev, newAccount);
              name = prev.name;
            } else {
              disk.accounts.push(newAccount);
            }
          });

          if (hooks.reload) await hooks.reload();
          const reloaded = accountManager.accounts.find((a) => a.name === name);
          if (reloaded) {
            reloaded.lastError = null;
            reloaded.entitlementDeniedUntil = null;
            reloaded.identityVerificationUntil = null;
            reloaded.unavailable = null;
            reloaded.status = "active";
          }
          console.log(
            `[AgentLB] Successfully authenticated Codex OAuth account "${name}" (web control)`,
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              account: name,
              provider: "codex",
              email: codexCreds?.email,
            }),
          );
          return;
        }

        let parsed;
        try {
          parsed = parseAuthCode(rawCode, state);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: "could not parse authorization code: " + err.message,
            }),
          );
          return;
        }

        if (!parsed || !parsed.code) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: "no authorization code found in input",
            }),
          );
          return;
        }

        let tokenPair;
        try {
          tokenPair = await exchangeCodeForTokens(
            parsed.code,
            parsed.state,
            codeVerifier,
            MANUAL_LOGIN_REDIRECT_URI,
          );
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: "token exchange failed: " + err.message,
            }),
          );
          return;
        }

        let profile = null;
        try {
          profile = await fetchProfile(tokenPair.accessToken);
        } catch {
          /* best effort */
        }

        if (!name && profile?.email) name = profile.email;
        if (!name) {
          const count =
            (config.accounts || []).filter((a) => a.name.startsWith("account-"))
              .length + 1;
          name = `account-${count}`;
        }

        const newAccount = {
          id: mintAccountId(),
          name,
          type: "oauth",
          source: "web-oauth",
          accountUuid: profile?.accountUuid || null,
          orgUuid: profile?.orgUuid || null,
          orgName: profile?.orgName || null,
          organizationType: profile?.organizationType || null,
          rateLimitTier: profile?.rateLimitTier || null,
          seatTier: profile?.seatTier || null,
          hasClaudeMax: profile?.hasClaudeMax ?? null,
          hasClaudePro: profile?.hasClaudePro ?? null,
          accessToken: tokenPair.accessToken,
          refreshToken: tokenPair.refreshToken,
          expiresAt: tokenPair.expiresAt,
          priority,
        };

        await atomicConfigUpdate((disk) => {
          if (!Array.isArray(disk.accounts)) disk.accounts = [];
          let idx = findUpsertTarget(disk.accounts, newAccount);
          if (idx < 0 && name) {
            idx = disk.accounts.findIndex((a) => a.name === name);
          }
          if (idx >= 0) {
            const prev = disk.accounts[idx];
            disk.accounts[idx] = updateAccountEntry(prev, newAccount);
            name = prev.name;
          } else {
            disk.accounts.push(newAccount);
          }
        });

        if (hooks.reload) await hooks.reload();
        const reloadedAnthropic = accountManager.accounts.find(
          (a) => a.name === name,
        );
        if (reloadedAnthropic) {
          reloadedAnthropic.lastError = null;
          reloadedAnthropic.entitlementDeniedUntil = null;
          reloadedAnthropic.identityVerificationUntil = null;
          reloadedAnthropic.unavailable = null;
          reloadedAnthropic.status = "active";
        }
        console.log(
          `[AgentLB] Successfully authenticated OAuth account "${name}" (web control)`,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ ok: true, account: name, email: profile?.email }),
        );
        return;
      }

      if (
        await handleWorkstationsControl({
          req,
          res,
          normApiPath,
          config,
          clientUsage,
          accountManager,
          agyFactory: ensureAgyIfEnabled,
        })
      ) {
        return;
      }

      if (/^\/(?:api\/)?workstations(?:\/|$)/.test(normApiPath)) {
        res.writeHead(404, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ ok: false, error: "not found" }));
        return;
      }

      return forward(req, res);
    } catch (err) {
      reportFailure("[AgentLB] Unhandled error:", err);
      // The window above throws for real: `getStatusExtra` is a hook the
      // application installs, and reload/switch reach the account manager.
      answerUnhandled(res);
    }
  };

  // Opt-in egress pin: null unless config.egress.pin is set, and then shared by
  // the base listener and the MITM one so both honour the same hold.
  const forward = createProxyRequestListener({
    accountManager,
    upstream,
    logDir,
    hooks: proxyHooks,
    sx,
    holdMs,
    config,
    egress,
    clientUsage,
    dimensionUsage,
    fairShare,
    rpmLimiter,
    toolDedupe,
    drainState,
    agyFactory: ensureAgyIfEnabled,
    museFactory: () => ({
      getMuseConfig: () => resolveMuseConfig(),
      store: museStore,
      vpnGuard: museVpnGuard,
      transport: museTransport,
    }),
    hostResolver,
    requestInspector,
    analyticsStore,
  });
  const server = http.createServer(requestHandler);
  server.healthChecker = healthChecker;
  server.requestInspector = requestInspector;
  server.analyticsStore = analyticsStore;
  server.alertEngine = alertEngine;
  server.alertNotifier = alertNotifier;
  server.applyAlertsConfig = (nextAlerts) => {
    alertEngine.configure(nextAlerts?.thresholds || {});
    alertNotifier.configure(nextAlerts || null, config);
  };
  server.applyMuseConfig = (nextMuse) => {
    config.muse = nextMuse;
    museConfig = resolveMuseConfig();
    museVpnGuard?.updateConfig?.(museConfig);
    museTransport?.updateConfig?.(museConfig);
    museStore?.updateRegions?.(Object.keys(museConfig.regions || { direct: true }), museConfig.defaultRegion || "direct");
    if (!hooks.museVpnGuard) {
      if (museConfig.enabled) {
        museVpnGuard?.start?.();
        museVpnGuard?.probeAllRegions?.({ forceRefresh: true })?.catch?.(() => {});
        if (!hooks.museTransport) {
          museDirectRelay?.startIfNeeded?.()?.catch?.(() => {});
        }
        startMuseUsageTimer();
      } else {
        museVpnGuard?.stop?.();
        museDirectRelay?.stop?.()?.catch?.(() => {});
        stopMuseUsageTimer();
      }
    }
  };
  server.once('listening', () => {
    if (agyDisabled()) return;
    try { ensureAgy(); } catch { console.error('[AgentLB] AGY diagnostics initialization failed'); }
  });
  // Read-only test/diagnostic view; the control endpoints expose the same count.
  server.__agentLbDrainState = drainState;
  server.flushPendingState = flushPendingState;
  server.invalidateStatusCache = invalidateStatusCache;
  server.on("close", () => {
    offStateChange?.();
    healthChecker.stop();
    requestInspector.closeAll();
    alertNotifier.stop();
    museVpnGuard?.stop?.();
    museDirectRelay?.stop?.()?.catch?.(() => {});
    stopMuseUsageTimer();
    agyPool?.stopAll();
    agyChecks?.stop?.();
    Promise.resolve()
      .then(() => (agyStore || hooks.agyStore)?.flush?.())
      .catch(() => {});
  });

  // What bounds a directory of one-shot dumps is deleting the expired ones, not
  // rotating a growing file. Swept once at startup, because a backlog is usually
  // already sitting behind the restart that enables this, then on a timer. The
  // interval is unref'd so it never holds the process open.
  if (logDir) {
    const sweep = () => {
      // The message names the setting that stops it: the proxy self-updates, so
      // the first sweep can arrive with a release the operator never read about.
      const hours = resolveLogRetentionHours(config);
      return sweepRequestLogs(logDir, hours)
        .then((n) => {
          if (n)
            console.log(
              `[AgentLB] Removed ${n} expired request log(s) from ${logDir} (logRetentionHours=${hours}, set 0 to keep them)`,
            );
        })
        .catch(() => {});
    };
    sweep();
    const sweepTimer = setInterval(sweep, LOG_SWEEP_INTERVAL_MS);
    sweepTimer.unref();
    server.on("close", () => clearInterval(sweepTimer));
  }

  // Forward-proxy support (always on, so multiple claude instances can use
  // either ANTHROPIC_BASE_URL or HTTPS_PROXY against the same server). A CONNECT
  // to the upstream host is a transparent MITM relay (rewrite only auth); the
  // test host is answered locally; anything else is blind-tunneled. Certs are
  // minted lazily on the first intercepted CONNECT and dynamically refreshed on
  // hot reload when new provider hosts appear or certs approach expiry.
  const ensureLeaf = (host) => leafCertManager.getLeaf(host);
  server.refreshMitmCerts = (extraHost, opts) =>
    leafCertManager.refreshHosts(extraHost, opts);
  server.on(
    "connect",
    createConnectHandler({
      config,
      accountManager,
      ensureLeaf,
      logDir,
      hooks: proxyHooks,
      log: console.error,
      sx,
      egress,
      clientUsage,
      dimensionUsage,
      agyFactory: ensureAgyIfEnabled,
      museFactory: () => ({
        getMuseConfig: () => resolveMuseConfig(),
        store: museStore,
        vpnGuard: museVpnGuard,
        transport: museTransport,
      }),
      drainState,
      relayUpgrade: (req, socket, head, target, sxArg, opts) =>
        relayUpgrade(req, socket, head, target, sxArg, {
          ...opts,
          onRecord: notifyUsageMutated,
        }),
    }),
  );
  // Remote Control's real-time channel is a WebSocket, not a request/response
  // call — Node fires 'upgrade' for that handshake, never 'request', so it
  // needs its own listener (base-URL routing path; the MITM path wires the
  // same relayUpgrade onto its own terminating server in mitm.js).
  server.on("upgrade", (req, socket, head) => {
    // Checked before the key gate: the Codex CLI authenticates with a Bearer
    // only, and answering its handshake 401 would read as an auth failure
    // rather than "use HTTP". See refuseCodexWebSocket.
    if (refuseCodexWebSocket(req, socket)) return;
    // The upgrade handshake never reaches requestHandler, so it does not
    // inherit the key gate above — it has to ask for itself. Without this a
    // WebSocket handshake is an unauthenticated relay to `upstream`: the
    // handshake carries no pooled credential (relayUpgrade forwards the
    // client's own headers), so it is not a way to spend the fleet's quota,
    // but it is a way to reach the upstream on this host's address and
    // bandwidth. A deployment on a public hostname hands that to anyone.
    const auth = resolveUpgradeAuth(req, socket, config.proxy);
    if (!auth.ok || !relayPolicyAllowed(auth, clientUsage)) {
      // Logged as well as answered: a WebSocket client discards the status
      // line, so the 401 alone leaves an operator with a channel that is
      // silently dead — the same shape as the outage this gate could cause if
      // a client turns out not to send the key.
      console.log(
        `[AgentLB] WebSocket upgrade refused (no proxy key) from ${safeLine(socket?.remoteAddress || "unknown")} for ${safeLine(req.url)}`,
      );
      try {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      } catch {
        /* already gone */
      }
      socket.destroy();
      return;
    }
    // The identity the gate resolved rides along, as it does on the request
    // path (req.tcClient): a handshake authenticated with a client key is
    // attributed to that client, or it is a channel the operator cannot see
    // under `clients` at all (#325).
    relayUpgrade(req, socket, head, upstream, sx, {
      client: auth.client,
      clientUsage,
      proxyConfig: config.proxy,
      onRecord: notifyUsageMutated,
    });
  });

  return server;
}

/**
 * Whether a control-plane POST did NOT come from a web page.
 *
 * Both headers are browser-set and unforgeable from page JavaScript:
 *   - `Sec-Fetch-Site` is the explicit answer where it exists (Chrome, Safari,
 *     Firefox). Anything but `same-origin` / `none` is a page reaching across.
 *   - `Origin` is the fallback for browsers that send no Sec-Fetch-Site. Its
 *     mere presence on a POST to a local control endpoint means a page issued
 *     it; matching it against our own host would mean guessing which of
 *     localhost / 127.0.0.1 / [::1] / a LAN address the caller used, so the
 *     Origin-only fallback admits no page at all.
 *
 * The dashboard's switch button is a browser-issued same-origin call and is
 * admitted by the Sec-Fetch-Site branch alone. A browser that sends Origin
 * without Sec-Fetch-Site (or a proxy that strips it) lands in the fallback
 * and is refused — deliberately: widening the fallback to guess our own host
 * is the trade this comment declines.
 *
 * Non-browser callers (curl, the CLI, `agentlb attach`) send neither and are
 * unaffected.
 */
// Origin, Host, same-origin, and setup-origin helpers extracted to src/request-origin.js.
export { resolveAccountPin, describeConnectError };

// Transparent HTTP forward proxy (relayHttpForward) extracted to src/http-forward-relay.js.

// Paths relayed with the CLIENT's own credential, never a rotated account token.
// Everything under /api/oauth/ is the client's identity/control plane — profile
// ("who am I"), file uploads, and whatever Claude Code adds next — not inference.
// Injecting a fleet token here makes Claude Code believe it IS the rotated
// account: the cached oauthAccount profile gets overwritten with a stranger's
// identity, the Claude-in-Chrome extension refuses to pair ("token belongs to a
// different account than the one you're logged in as"), Remote Control binds to
// the wrong account, and artifacts get published under it. Observed on a live
// fleet; the whole prefix is the fix, not a growing allowlist of sub-paths.
const CLIENT_CREDENTIAL_PATHS = ["/v1/code/", "/api/oauth/"];

// Prompt summary and session ID helpers extracted to src/request-rewrite.js.

/**
 * Build the core proxy request listener — buffer the body, then forward with
 * account selection + retry (forwardRequest). Shared by the base HTTP server and
 * the MITM's terminating h2/h1 server, so both get identical buffering, model-
 * aware routing, and retry-on-quota behavior. Control endpoints (status/reload)
 * and the proxy-API-key gate live in the base server's wrapper, not here.
 */
export function createProxyRequestListener({
  accountManager,
  upstream,
  logDir = null,
  hooks = {},
  sx = null,
  holdMs = 0,
  config = {},
  forcedPin = null,
  egress = null,
  clientUsage = null,
  forcedClient = null,
  forcedCredential = null,
  dimensionUsage = null,
  fairShare: injectedFairShare = null,
  rpmLimiter: injectedRpmLimiter = null,
  toolDedupe: injectedToolDedupe = null,
  drainState = null,
  agyFactory = null,
  museFactory = null,
  requestInspector = null,
  analyticsStore = null,
  hostResolver: injectedHostResolver = null,
}) {
  const providerModelCatalog = hooks.providerModels || null;
  const fairShare =
    injectedFairShare ||
    new FairShareController({
      poolCapacity: config?.poolCapacity || 32,
      congestionThreshold: config?.congestionThreshold || 0.75,
    });
  const rpmLimiter = injectedRpmLimiter || rpmLimiterFor(config);
  clientUsage ||= hooks.clientUsage || new ClientUsageTracker();
  const requestBudget = requestBudgetFor(config);
  const toolDedupe = injectedToolDedupe || new ToolCallDedupeCache();
  const drainTracker = drainState || { activeRequests: 0, isDraining: false };
  const inspector = requestInspector || hooks.requestInspector || null;
  const analytics = analyticsStore || hooks.analyticsStore || null;
  const hostResolver =
    injectedHostResolver || hooks.hostResolver || new HostResolver();
  const emitObservability = (rec, quotaSample = null) => {
    try {
      inspector?.record(rec);
      if (analytics) {
        analytics.recordRequest(rec);
        if (quotaSample && Number.isFinite(quotaSample.utilization)) {
          analytics.recordQuota(quotaSample);
        }
        hooks.markStateDirty?.();
      }
    } catch {
      // Observability hooks must never disrupt proxy responses.
    }
  };
  let counter = 0;
  return async (req, res) => {
    // The activity entry this request opened, while it is still open. Every
    // consumer holds the row until it is told the request ended, so exactly one
    // path must close it. Each closing site clears this first, which is how the
    // outer catch tells an entry it still has to account for from one that is
    // already closed.
    let openEntry = null;
    let releaseBudget = null;
    let uploadTimer = null;
    let requestTimer = null;
    const reqStartedMs = performance.now();
    let ttftMs = null;
    const rawOnFirstToken = metricsFor(config).start(res);
    const onFirstToken = () => {
      if (ttftMs === null) {
        ttftMs = Math.max(0, Math.round(performance.now() - reqStartedMs));
      }
      rawOnFirstToken();
    };
    const markTtft = () => {
      if (ttftMs === null) {
        ttftMs = Math.max(0, Math.round(performance.now() - reqStartedMs));
      }
    };
    const refuseDrain = () => {
      if (!drainTracker.isDraining) return false;
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5' });
      res.end(JSON.stringify({ error: { type: 'api_error', code: 'draining', message: 'AgentLB is draining; retry later' } }));
      if (openEntry) {
        const entry = openEntry;
        openEntry = null;
        hooks.onRequestEnd?.(entry.reqId, { method: req.method, path: req.url, status: 503, sessionId: entry.sessionId, client: req.tcClient ?? forcedClient ?? null });
      }
      return true;
    };
    try {
      if (refuseDrain()) return;
      if (forcedCredential != null) {
        const currentAuth = resolveClientAuth(config.proxy, forcedCredential);
        if (!currentAuth.ok) {
          denyClientPolicy(res, { status: 401, error: "proxy key revoked" });
          return;
        }
        req.tcClient = currentAuth.client;
        req.tcClientEntry = currentAuth.entry;
      }
      const entry = req.tcClientEntry;
      const clientKeyName = accountClientName(entry, config.proxy);
      const authenticatedClientKey = entry?.key;
      const clientName = req.tcClient ?? forcedClient;
      if (entry) {
        const policy = clientUsage.checkQuota(clientName, entry);
        if (!policy.allowed) {
          denyClientPolicy(res, policy);
          return;
        }
      }

      // Refused before any path-prefix classification below, so each of those
      // sees the path upstream will see (see hasDotSegment). Logged like the
      // unknown-pin 404: an operator should see a client probing the boundary.
      if (hasDotSegment(req.url)) {
        const reqId = ++counter;
        const sessionId = req.headers["x-claude-code-session-id"] || null;
        hooks.onRequestEnd?.(reqId, {
          method: req.method,
          path: safeLine(req.url),
          account: "(refused: dot-segment in path)",
          status: 400,
          model: null,
          sessionId,
          pinned: false,
        });
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "Request path must not contain dot-segments",
            },
          }),
        );
        recordEarlyOutcome(accountManager, sessionId, req.url, true);
        return;
      }

      // Claude Code's telemetry (`/api/event_logging/*`) is high-volume noise in
      // the activity log. `config.eventLogging` (read live so the TUI toggle takes
      // effect immediately): 'show' forwards + displays; 'hide' (default) forwards
      // but suppresses the activity entry; 'block' answers 200 locally without
      // forwarding (no upstream round-trip, no account/token spent).
      const eventLogging = config?.eventLogging || "hide";
      const isEventLog = (req.url || "").startsWith("/api/event_logging");
      if (isEventLog && eventLogging === "block") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      const hideActivity = isEventLog && eventLogging !== "show";
      // Egress pin (opt-in): with the exit IP off the pinned one — a VPN that
      // dropped — hold rather than send. Upstream answers a request from an
      // unexpected region with a 403 that Claude Code reports as a dead session,
      // so sending it costs a re-login while waiting costs latency. Checked here
      // rather than per-account: it is a property of the connection, and this is
      // the one path every request takes, MITM included.
      if (egress?.enabled()) {
        const state = await egress.waitUntilPinned({
          isAborted: () => clientGone(res),
        });
        if (clientGone(res)) return;
        if (!state.ok) {
          recordEarlyOutcome(
            accountManager,
            req.headers["x-claude-code-session-id"] || null,
            req.url,
            false,
          );
          res.writeHead(503, {
            "Content-Type": "application/json",
            "retry-after": "30",
          });
          res.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "proxy_error",
                message: `Egress is ${state.ip || "unknown"}, not the pinned ${state.expected.join(", ")} — not sending this request. Check the VPN.`,
              },
            }),
          );
          return;
        }
      }
      if (
        entry &&
        CLIENT_CREDENTIAL_PATHS.some((p) => (req.url || "").startsWith(p)) &&
        !relayPolicyAllowed(
          { ok: true, entry, client: clientName },
          clientUsage,
        )
      ) {
        denyClientPolicy(res, {
          error: "restricted keys cannot use an unmetered relay",
        });
        return;
      }
      // Client token refresh: pass through untouched (the proxy manages its own
      // tokens via ensureTokenFresh; rewriting client refreshes would conflict).
      if (req.method === "POST" && req.url === "/v1/oauth/token") {
        await relayRaw(
          req,
          res,
          upstream,
          sx,
          Math.min(resolveMaxBodyBytes(config), 1024 * 1024),
          requestBudget,
        );
        return;
      }
      // Remote Control (/v1/code/*) is bound to the session's paired claude.ai
      // identity — forward with the client's OWN credential (streamed), never a
      // rotated account token, which would 403 the worker event stream.
      // Attachment transfers (/api/oauth/files/*, /api/oauth/file_upload) are
      // likewise account-bound: files uploaded from claude.ai belong to the
      // paired identity, so fetching them with a rotated token 403s and Claude
      // Code silently drops the image from the message.
      if (CLIENT_CREDENTIAL_PATHS.some((p) => (req.url || "").startsWith(p))) {
        await relayStream(req, res, upstream, sx, config.proxy);
        return;
      }

      // Account pin: a request to `/tc-acct/<name-or-index>/...` (e.g. via
      // ANTHROPIC_BASE_URL=http://host:port/tc-acct/deepseek) is forced onto that
      // one account, bypassing rotation. Used by the keep-warm scheduler and for
      // manual per-account testing. The prefix is stripped before forwarding.
      let pinnedIndex = null;
      // DEPRECATED: the path-prefix pin. Superseded by TC_ACCT, which works in
      // MITM mode too (this form cannot — inside a CONNECT tunnel the path is
      // the real upstream one). Kept for the warmer and for direct API callers.
      // One segment only, so the fully-qualified `accountUuid/orgUuid` form is
      // not expressible here; use TC_ACCT for that.
      const url = req.url || "";
      const afterPrefix = url.startsWith(PIN_PREFIX)
        ? url.slice(PIN_PREFIX.length)
        : null;
      // The token runs to the next '/', which also begins the real request path.
      const tokenEnd = afterPrefix == null ? -1 : afterPrefix.indexOf("/");
      if (tokenEnd > 0) {
        // The escaping of this segment is the CLIENT's, so a malformed one
        // ("/tc-acct/%/v1/messages") makes decodeURIComponent throw URIError.
        // That is an ordinary bad request, not an internal error: decode
        // defensively and fall through to the unknown-pin 404 below, which is
        // what a pin nobody can resolve already means. An undecodable token is
        // reported as it arrived, since there is no decoded form to name.
        const raw = afterPrefix.slice(0, tokenEnd);
        let token = null;
        try {
          token = decodeURIComponent(raw);
        } catch {
          token = null;
        }
        pinnedIndex =
          token == null ? null : resolveAccountPin(accountManager, token);
        if (pinnedIndex == null) {
          // Client-supplied and already percent-decoded, so this is the one
          // value on the path that can carry raw control bytes.
          const shown = safeLine(token ?? raw);
          const reqId = ++counter;
          const sessionId = clientSessionId(req.headers);
          if (!hideActivity)
            hooks.onRequestEnd?.(reqId, {
              method: req.method,
              path: req.url,
              account: `(unknown pin: "${shown}")`,
              status: 404,
              model: null,
              sessionId,
              pinned: false,
            });
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "not_found_error",
                message: `Unknown account pin "${shown}"`,
              },
            }),
          );
          recordEarlyOutcome(accountManager, sessionId, req.url, true);
          return;
        }
        req.url = afterPrefix.slice(tokenEnd);
      }

      // MITM-mode pin. A CONNECT carrying `Proxy-Authorization: Basic <acct>:…`
      // has no URL to hang a `/tc-acct/` prefix on — the path inside the tunnel
      // is the real Anthropic one — so the pin arrives as a listener bound to
      // that account (see createConnectHandler). Resolved per request rather
      // than at CONNECT time: a hot reload can renumber accounts while a tunnel
      // is open, and a name outliving an index is the safer half of that race.
      if (pinnedIndex == null && forcedPin != null) {
        pinnedIndex = resolveAccountPin(accountManager, forcedPin);
        if (pinnedIndex == null) {
          const reqId = ++counter;
          const sessionId = clientSessionId(req.headers);
          if (!hideActivity)
            hooks.onRequestEnd?.(reqId, {
              method: req.method,
              path: req.url,
              account: `(unknown pin: "${safeLine(forcedPin)}")`,
              status: 404,
              model: null,
              sessionId,
              pinned: false,
            });
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "not_found_error",
                message: `Unknown account pin "${forcedPin}" (from TC_ACCT)`,
              },
            }),
          );
          recordEarlyOutcome(accountManager, sessionId, req.url, true);
          return;
        }
      }

      if (pinnedIndex != null && !accountAllowsClient(accountManager.accounts[pinnedIndex], clientKeyName)) {
        denyClientPolicy(res, { error: "client key is not authorized for this account" });
        return;
      }

      const reqId = ++counter;
      // Claude Code tags each session's requests with this header (present on
      // /v1/messages and count_tokens). Read from headers up front so it drives
      // session-aware routing (issue #109) and colors the TUI activity stream.
      const sessionId = clientSessionId(req.headers);

      if (sessionId) {
        const maxSessionTokens = resolveMaxSessionTokens(config, req.tcClientEntry);
        if (maxSessionTokens != null && maxSessionTokens > 0) {
          const currentTokens =
            accountManager?.sessionTokens?.(sessionId) ??
            accountManager?.sessionTracker?.totalTokens?.(sessionId) ??
            0;
          if (currentTokens >= maxSessionTokens) {
            const statusCode = resolveSessionBudgetStatusCode(config);
            const errMessage = `Session token budget exceeded (${currentTokens.toLocaleString('en-US')} >= ${maxSessionTokens.toLocaleString('en-US')} limit) for session "${sessionId}". Request rejected by hard budget cap.`;
            if (!hideActivity) {
              hooks.onRequestEnd?.(reqId, {
                method: req.method,
                path: req.url,
                account: "(rejected: session budget cap)",
                status: statusCode,
                model: null,
                sessionId,
                pinned: false,
              });
            }
            res.writeHead(statusCode, {
              "Content-Type": "application/json",
              ...(statusCode === 429 ? { "Retry-After": "60" } : {}),
            });
            res.end(
              JSON.stringify({
                type: "error",
                error: {
                  type: statusCode === 402 ? "budget_exceeded" : "rate_limit_error",
                  message: errMessage,
                },
              }),
            );
            recordEarlyOutcome(accountManager, sessionId, req.url, true);
            return;
          }
        }
      }
      if (!hideActivity) {
        // Marked open BEFORE the hook runs. The shipped TUI hook registers its
        // row and then renders, and the render can rethrow, so a hook that
        // throws part way through has already opened a row that something must
        // close. The cost of this order is one spurious close if the hook threw
        // before registering anything, which every consumer already tolerates.
        openEntry = { reqId, sessionId };
        hooks.onRequestStart?.(reqId, {
          method: req.method,
          path: req.url,
          sessionId,
          pinned: pinnedIndex != null,
          client: req.tcClient ?? forcedClient ?? null,
        });
      }

      // Buffer request body (needed to resend on a different account after a 429).
      // Peek the top-level `model` field incrementally as chunks arrive so the
      // TUI can show it the instant it appears in the stream — usually the first
      // frame — rather than waiting for the whole body and the request to finish.
      releaseBudget = requestBudget.acquire();
      if (!releaseBudget) {
        res.writeHead(503, {
          "Content-Type": "application/json",
          "Retry-After": "1",
        });
        res.end(
          JSON.stringify({
            error: {
              type: "overloaded_error",
              message: "Request buffer capacity exhausted",
            },
          }),
        );
        return;
      }
      uploadTimer = setTimeout(
        () => req.destroy(new Error("request body deadline exceeded")),
        30_000,
      );
      uploadTimer.unref?.();
      const bodyChunks = [];
      const modelFinder = new TopLevelFieldFinder("model");
      const maxBodyBytes = resolveMaxBodyBytes(config);
      let bodyBytes = 0;
      for await (const chunk of req) {
        bodyBytes += chunk.length;
        // Buffering is what makes retry possible, and also what lets one client
        // hold as much memory as it cares to send. Past the cap, stop reading
        // and say so; the request is torn down once the answer is out.
        if (bodyBytes > maxBodyBytes || !releaseBudget.reserve(chunk.length)) {
          await refuseOversizedBody(req, res);
          openEntry = null; // this path owns the close below; the outer catch must not repeat it
          if (!hideActivity)
            hooks.onRequestEnd?.(reqId, {
              method: req.method,
              path: req.url,
              account: "(too large)",
              status: 413,
              model: modelFinder.done ? modelFinder.value : null,
              sessionId,
              pinned: pinnedIndex != null,
            });
          return;
        }
        bodyChunks.push(chunk);
        if (!modelFinder.done) {
          const found = modelFinder.push(chunk);
          if (found && !hideActivity)
            hooks.onRequestModel?.(reqId, { model: found });
        }
      }
      clearTimeout(uploadTimer);
      const body = Buffer.concat(bodyChunks);
      // Upload may have started before drain; no await occurs before dispatch.
      if (refuseDrain()) return;

      const bodyEnvelope = createBodyEnvelope(body, req.headers["content-type"]);
      const model = modelFinder.done
        ? modelFinder.value
        : (bodyEnvelope.model ?? parseRequestModel(body));
      if (entry?.allowedModels?.length && !model) {
        denyClientPolicy(res, {
          error: "model required for a model-restricted key",
        });
        return;
      }
      const requestedPolicy = clientUsage.checkQuota(clientName, entry, model);
      if (!requestedPolicy.allowed) {
        denyClientPolicy(res, requestedPolicy);
        return;
      }
      // An advisor request (Claude Code's advisor tool) carries a SECOND model
      // nested in tools[]; the advisor sub-inference runs on the selected
      // account, so selection must be eligible for it too (issue #98).
      const advisorModel = bodyEnvelope.isJson
        ? bodyEnvelope.advisorModel
        : parseAdvisorModel(body);
      if (advisorModel) {
        const advisorPolicy = clientUsage.checkQuota(
          clientName,
          entry,
          advisorModel,
        );
        if (!advisorPolicy.allowed) {
          denyClientPolicy(res, advisorPolicy);
          return;
        }
      }

      // Model blocklist (issue #116): reject a request for a blocked model right
      // here instead of forwarding it. A model no account can serve (e.g. Fable
      // once it left base plans) otherwise gets rate-limited upstream and hangs
      // the pipeline; a fast, non-retryable 400 lets the client move on. Read
      // live from the shared config so the TUI editor takes effect immediately.
      const blockedBy = model
        ? (config?.blockedModels || []).find((p) => modelGlobMatches(p, model))
        : null;
      if (blockedBy) {
        if (!res.headersSent) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "invalid_request_error",
                message: `Model "${model}" is blocked by agent-lb (matched "${blockedBy}").`,
              },
            }),
          );
        }
        recordEarlyOutcome(accountManager, sessionId, req.url, true);
        openEntry = null; // this path owns the close below; the outer catch must not repeat it
        hooks.onRequestEnd?.(reqId, {
          method: req.method,
          path: req.url,
          account: "(blocked)",
          status: 400,
          model,
          sessionId,
        });
        return;
      }

      // Per-client attribution: the base server stamps req.tcClient from the
      // key that authenticated; the MITM terminating server has no per-request
      // key (auth happened at CONNECT time) and carries it as forcedClient
      // instead — the same split as the account pin. onUsage lets the usage
      // extraction deep in the response path book tokens against the client
      // without threading the name through every layer.
      //
      // Usage dimensions (proxy.usageDimensions) ride the same hook: each
      // configured header the caller sent becomes one more counter the response
      // tokens are booked against, so one CI key can still be split by project.
      const client = req.tcClient ?? forcedClient ?? null;
      const rpmKey =
        client || (req.clientKey ? req.clientKey.slice(0, 12) : "anonymous");
      if (entry?.maxRpm != null) {
        const rpmCheck = rpmLimiter.checkAndRecord(rpmKey, entry.maxRpm);
        if (!rpmCheck.allowed) {
          metricsFor(config).recordRpmLimit(rpmKey);
          if (!res.headersSent) {
            res.writeHead(429, {
              "Content-Type": "application/json",
              "Retry-After": String(rpmCheck.retryAfterSec),
            });
            res.end(
              JSON.stringify({
                type: "error",
                error: {
                  type: "rate_limit_error",
                  message: `Per-key rate limit exceeded (${rpmCheck.limit} requests/min). Retry in ${rpmCheck.retryAfterSec}s.`,
                },
              }),
            );
          }
          openEntry = null;
          emitObservability({
            reqId: `req-${reqId}`,
            method: req.method,
            path: req.url,
            client,
            sessionIdPrefix: sessionId ? String(sessionId).slice(0, 12) : null,
            provider: providerForPath(req.url),
            requestedModel: model,
            finalModel: model,
            account: "(rpm-limited)",
            accountId: null,
            status: 429,
            ttftMs: null,
            durationMs: Math.max(0, Math.round(performance.now() - reqStartedMs)),
            failoverCount: 0,
            failoverReason: "rpm-limit",
            routingReason: "rpm-limit",
            attempts: [],
          });
          if (!hideActivity) {
            hooks.onRequestEnd?.(reqId, {
              method: req.method,
              path: req.url,
              account: "(rpm-limited)",
              status: 429,
              model,
              sessionId,
              pinned: pinnedIndex != null,
              client,
            });
          }
          return;
        }
      }

      const usageDimensions = resolveUsageDimensions(config.proxy, req.headers);
      const rawUsageRecorder = createUsageRecorder({
        client,
        clientUsage,
        dimensions: usageDimensions,
        dimensionUsage,
        model,
      });
      const notifyUsage = () => {
        hooks.markStateDirty?.();
        hooks.onUsageMutated?.();
      };
      const usageRecorder = rawUsageRecorder.onUsage
        ? {
            recordRequest() {
              rawUsageRecorder.recordRequest();
              notifyUsage();
            },
            onUsage(inputTokens, outputTokens, cacheReadTokens = 0, cacheCreationTokens = 0) {
              rawUsageRecorder.onUsage(inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens);
              notifyUsage();
            },
          }
        : rawUsageRecorder;
      usageRecorder.recordRequest();

      // The dimension headers are ours, not upstream's: they exist to label
      // traffic for this proxy. Forwarding them would leak an operator's
      // internal project and branch names to Anthropic for no benefit, so they
      // are dropped with the other proxy-control headers.
      const stripHeaders = usageDimensionHeaderNames(config.proxy);
      stripHeaders.add("x-agentlb-project");
      const projectDim =
        usageDimensions.find((d) => d.name === "project")?.key ||
        (typeof req.headers["x-agentlb-project"] === "string"
          ? req.headers["x-agentlb-project"].trim().slice(0, 96)
          : null) ||
        null;

      if (isAgyModelName(model)) {
        if (entry?.allowedProviders?.length && !entry.allowedProviders.includes('agy')) {
          denyClientPolicy(res, { status: 403, error: 'AGY provider is not allowed for this key' });
          return;
        }
        if (req.url?.split("?")[0] === "/v1/messages") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "AGY obsługuje /v1/chat/completions, nie /v1/messages" } }));
          return;
        }
        if (req.method === "POST" && req.url?.split("?")[0] === "/v1/chat/completions") {
          // 502 until the handler returns: a throw out of it is an upstream failure.
          let status = 502;
          drainTracker.activeRequests++;
          try {
            const agy = agyFactory?.();
            if (!agy) {
              status = 503;
              res.writeHead(status, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: { type: "api_error", message: "AGY gateway is unavailable on this listener" } }));
              return;
            }
            const agySourceMeta = extractRequestSource(
              req,
              resolveTrustedProxies(config.proxy),
            );
            if (!agySourceMeta.host && agySourceMeta.ip) {
              agySourceMeta.host = hostResolver.lookup(agySourceMeta.ip);
            }
            await handleAgyCompletion(req, res, {
              body,
              model,
              store: agy.store,
              pool: agy.pool,
              catalog: agy.catalog,
              affinity: agy.affinity,
              usageRecorder,
              client: client || "(unattributed)",
              sourceMeta: agySourceMeta,
              hooks,
              onAgyComplete: (agyMeta) => {
                emitObservability({
                  reqId: `req-${reqId}`,
                  method: req.method,
                  path: req.url,
                  client,
                  project: projectDim,
                  sessionIdPrefix: sessionId ? String(sessionId).slice(0, 12) : null,
                  provider: "agy",
                  requestedModel: agyMeta.requestedModel ?? model,
                  finalModel: agyMeta.finalModel ?? model,
                  account: agyMeta.accountName || "AGY",
                  accountId: agyMeta.accountId || null,
                  status: agyMeta.status || 502,
                  ttftMs: agyMeta.ttftMs ?? null,
                  durationMs:
                    agyMeta.durationMs ??
                    Math.max(0, Math.round(performance.now() - reqStartedMs)),
                  inputTokens: agyMeta.usage?.inputTokens || 0,
                  outputTokens: agyMeta.usage?.outputTokens || 0,
                  cacheReadTokens: agyMeta.usage?.cachedTokens || 0,
                  cacheCreationTokens: 0,
                  failoverCount: agyMeta.failoverCount || 0,
                  cacheBreak: Boolean((agyMeta.failoverCount || 0) > 0 || agyMeta.failoverReason),
                  failoverReason: agyMeta.failoverReason || null,
                  routingReason: "agy",
                  attempts: agyMeta.attempts || [],
                });
              },
            });
            status = res.statusCode || 200;
          } finally {
            drainTracker.activeRequests = Math.max(0, drainTracker.activeRequests - 1);
            drainTracker._notifyIdle?.();
            const entry = openEntry;
            openEntry = null;
            if (entry && !hideActivity) {
              hooks.onRequestEnd?.(entry.reqId, {
                method: req.method,
                path: req.url,
                account: "AGY",
                status,
                model,
                sessionId: entry.sessionId,
                pinned: pinnedIndex != null,
                client,
              });
            }
          }
          return;
        }
      }

      if (isMuseModelName(model)) {
        if (entry?.allowedProviders?.length && !entry.allowedProviders.includes('muse')) {
          denyClientPolicy(res, { status: 403, error: 'Muse provider is not allowed for this key' });
          return;
        }
        const museReqPath = (req.url || "").split("?")[0];
        if (
          req.method === "POST" &&
          (museReqPath === "/v1/chat/completions" ||
            museReqPath === "/v1/responses" ||
            museReqPath === "/v1/messages")
        ) {
          let status = 502;
          let museAccountUsed = "Muse";
          drainTracker.activeRequests++;
          try {
            const muse = museFactory?.();
            await handleMuseOpenAiRequest(req, res, {
              body,
              model,
              pathname: museReqPath,
              getMuseConfig: () => muse?.getMuseConfig?.() || null,
              getMuseStore: () => muse?.store || null,
              getMuseVpnGuard: () => muse?.vpnGuard || null,
              getMuseTransport: () => muse?.transport || null,
              onComplete: (museMeta) => {
                museAccountUsed = museMeta.accountName || "Muse";
                if (museMeta.inputTokens || museMeta.outputTokens) {
                  usageRecorder.onUsage(museMeta.inputTokens || 0, museMeta.outputTokens || 0, 0, 0);
                }
                emitObservability({
                  reqId: `req-${reqId}`,
                  method: req.method,
                  path: req.url,
                  client,
                  project: projectDim,
                  sessionIdPrefix: sessionId ? String(sessionId).slice(0, 12) : null,
                  provider: "muse",
                  requestedModel: museMeta.requestedModel ?? model,
                  finalModel: museMeta.finalModel ?? model,
                  account: museMeta.accountName || "Muse",
                  accountId: museMeta.accountName || null,
                  status: museMeta.status || 502,
                  ttftMs: museMeta.durationMs ?? null,
                  durationMs:
                    museMeta.durationMs ??
                    Math.max(0, Math.round(performance.now() - reqStartedMs)),
                  inputTokens: museMeta.inputTokens || 0,
                  outputTokens: museMeta.outputTokens || 0,
                  cacheReadTokens: 0,
                  cacheCreationTokens: 0,
                  failoverCount: museMeta.failoverCount || 0,
                  cacheBreak: Boolean((museMeta.failoverCount || 0) > 0 || museMeta.failoverReason),
                  failoverReason: museMeta.failoverReason || null,
                  routingReason: "muse",
                  attempts: museMeta.attempts || [],
                });
              },
            });
            status = res.statusCode || 200;
          } finally {
            drainTracker.activeRequests = Math.max(0, drainTracker.activeRequests - 1);
            drainTracker._notifyIdle?.();
            const open = openEntry;
            openEntry = null;
            if (open && !hideActivity) {
              hooks.onRequestEnd?.(open.reqId, {
                method: req.method,
                path: req.url,
                account: museAccountUsed,
                status,
                model,
                sessionId: open.sessionId,
                pinned: pinnedIndex != null,
                client,
              });
            }
          }
          return;
        }
      }

      const requestProvider = providerForPath(req.url);
      const isClaudeModel =
        typeof model === "string" &&
        (model.startsWith("claude-") || model.startsWith("claude/"));
      const isOpenAIModel =
        typeof model === "string" &&
        (model.startsWith("gpt-") ||
          model.startsWith("o1") ||
          model.startsWith("o3") ||
          model.startsWith("o4") ||
          model.startsWith("codex"));
      const hasGrokAccount =
        isGrokModel(model) &&
        accountManager.accounts.some(
          (a) => !a.disabled && providerOf(a) === "grok",
        );
      let catalogModelOwners = [];
      if (
        typeof model === "string" &&
        model &&
        !isClaudeModel &&
        !isOpenAIModel &&
        !isGrokModel(model) &&
        !isAgyModelName(model) &&
        !isMuseModelName(model) &&
        providerModelCatalog
      ) {
        catalogModelOwners = providerModelCatalog.accountsForModel?.(model, undefined, clientKeyName) || [];
        if (catalogModelOwners.length === 0 && providerModelCatalog.refreshByokForModel) {
          catalogModelOwners = await providerModelCatalog.refreshByokForModel(model, undefined, clientKeyName);
        }
      }
      const catalogOwnerProvider =
        catalogModelOwners.length > 0
          ? catalogModelOwners.some((a) => providerOf(a) === requestProvider)
            ? requestProvider
            : providerOf(catalogModelOwners[0])
          : null;
      const targetProvider = hasGrokAccount
        ? "grok"
        : isClaudeModel
          ? "anthropic"
          : isOpenAIModel
            ? "codex"
            : catalogOwnerProvider || requestProvider;

      const project =
        usageDimensions.find((d) => d.name === "project")?.key || null;
      const isLocal = loopbackExempt(
        req.headers,
        req.socket?.remoteAddress,
        config.proxy,
      );
      const isTailnet = tailnetExempt(
        req.headers,
        req.socket?.remoteAddress,
        config.proxy,
      );
      const clientLabel =
        client ||
        (isLocal
          ? "Lokalny / Loopback"
          : isTailnet
            ? "Tailnet"
            : req.headers?.["x-api-key"]
              ? "Master Key"
              : "Bez klucza");
      const requestSource = extractRequestSource(
        req,
        resolveTrustedProxies(config.proxy),
      );
      if (!requestSource.host && requestSource.ip) {
        requestSource.host = hostResolver.lookup(requestSource.ip);
      }
      const usageDetails = {
        client: clientLabel,
        project,
        ip: requestSource.ip,
        userAgent: requestSource.userAgent,
        host: requestSource.host,
        processName: requestSource.processName,
        pid: requestSource.pid,
        sessionTitle:
          (sessionId && hooks.sessionTitles?.get?.(sessionId)) || null,
      };

      let effectivePolicy = resolveEffectivePolicy({
        clientEntry: entry,
        model,
        provider: targetProvider,
        config,
      });
      if (catalogModelOwners.length > 0) {
        const ownerKeys = catalogModelOwners.map((a) => a.id || a.name);
        if (!Array.isArray(effectivePolicy.accountPool) || effectivePolicy.accountPool.length === 0) {
          effectivePolicy = { ...effectivePolicy, accountPool: ownerKeys };
        } else {
          const allowedSet = new Set(effectivePolicy.accountPool.map((x) => String(x).toLowerCase()));
          const intersected = catalogModelOwners
            .filter(
              (a) =>
                (a.id && allowedSet.has(String(a.id).toLowerCase())) ||
                allowedSet.has(String(a.name).toLowerCase()),
            )
            .map((a) => a.id || a.name);
          if (intersected.length > 0) {
            effectivePolicy = { ...effectivePolicy, accountPool: intersected };
          }
        }
      }
      const resolvedFallbackPolicy = effectivePolicy.fallbackPolicy;

      const ctx = {
        account: null,
        accountId: null,
        servingProvider: null,
        status: null,
        tried: new Set(),
        reauthed: new Set(),
        attempts: [],
        failoverReason: null,
        routingReason: null,
        recordedUsage: null,
        model,
        advisorModel,
        pinnedIndex,
        provider: targetProvider,
        requestProvider,
        requestedModel: model,
        fallbackPolicy: resolvedFallbackPolicy,
        effectivePolicy,
        currentAccountClientName: () => accountClientName(
          resolveClientAuth(config.proxy, authenticatedClientKey).entry,
          config.proxy,
        ),
        providerModels: providerModelCatalog,
        blockedModels: Array.isArray(config?.blockedModels) ? config.blockedModels : [],
        clientEntry: req.tcClientEntry,
        clientUsage,
        metrics: metricsFor(config),
        onFirstToken,
        markTtft,
        holdBudgetMs: holdMs,
        sessionId,
        client,
        usageDetails,
        delivered: false,
        abandoned: false,
        onUsage: usageRecorder.onUsage,
        onUsageRecord: (u) => {
          if (!u || typeof u !== "object") return;
          const inTok =
            Number(u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? 0) || 0;
          const outTok =
            Number(u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? 0) || 0;
          const cacheRead =
            Number(
              u.cache_read_input_tokens ??
                u.prompt_tokens_details?.cached_tokens ??
                u.input_tokens_details?.cached_tokens ??
                u.cacheReadTokens ??
                0,
            ) || 0;
          const cacheCreate =
            Number(
              u.cache_creation_input_tokens ?? u.cacheCreationTokens ?? 0,
            ) || 0;
          ctx.recordedUsage = {
            inputTokens: (ctx.recordedUsage?.inputTokens || 0) + inTok,
            outputTokens: (ctx.recordedUsage?.outputTokens || 0) + outTok,
            cacheReadTokens: (ctx.recordedUsage?.cacheReadTokens || 0) + cacheRead,
            cacheCreationTokens:
              (ctx.recordedUsage?.cacheCreationTokens || 0) + cacheCreate,
          };
        },
        stripHeaders,
        logLevel: resolveLogLevel(config),
        logMaxBodyBytes: resolveLogMaxBodyBytes(config),
      };
      // Hold the session "in flight" across the WHOLE request (incl. retries and
      // a multi-minute streaming completion) so it stays counted as active and
      // never expires mid-request.
      accountManager.beginSession(sessionId, {
        client,
        dimensions: Object.fromEntries(
          usageDimensions.map((d) => [d.name, d.key]),
        ),
      });
      // Everything forwardRequest waits on — the upstream admission queue, the
      // upstream request itself, a quota-hold or rate-limit timer, a silent SSE
      // read — is cancelled the moment the client goes away, so a departed
      // client keeps neither an upstream slot nor a timer alive. Two closes are
      // NOT departures and must never abort: the 'close' that follows a normal
      // res.end() (writableEnded), and the one the proxy causes itself when it
      // destroys the socket on a dead stream (ctx.proxyClosed) — that is the
      // worst failure, not "the user left".
      const requestAbort = new AbortController();
      const onRequestClose = () => {
        if (!res.writableEnded && !ctx.proxyClosed)
          requestAbort.abort(clientGoneError());
      };
      ctx.signal = requestAbort.signal;
      const requestSeconds = Number(config.proxy?.maxRequestSeconds) || 600;
      requestTimer = setTimeout(
        () => {
          ctx.proxyClosed = true;
          requestAbort.abort(new Error("request deadline exceeded"));
          res.destroy();
        },
        Math.max(1, requestSeconds) * 1000,
      );
      requestTimer.unref?.();
      res.once("close", onRequestClose);
      if (clientGone(res)) onRequestClose();

      const keyId =
        client || (req.clientKey ? req.clientKey.slice(0, 12) : "anonymous");
      const fsAdmission = fairShare.admit(keyId, {
        maxConcurrentStreams: effectivePolicy.maxConcurrentStreams ?? null,
      });
      if (!fsAdmission.admitted) {
        if (!res.headersSent) {
          res.writeHead(429, {
            "Content-Type": "application/json",
            "Retry-After": "2",
          });
          const limitMessage =
            fsAdmission.limitReason === "maxConcurrentStreams"
              ? `Per-key maxConcurrentStreams limit reached (${fsAdmission.keyStreams}/${effectivePolicy.maxConcurrentStreams}). Please retry shortly.`
              : `Stream pool congested (active: ${fairShare.totalStreams}, fair share: ${fsAdmission.fairShare}). Please retry shortly.`;
          res.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "rate_limit_error",
                message: limitMessage,
              },
            }),
          );
        }
        accountManager.endSession(sessionId, null);
        openEntry = null;
        const fsReason =
          fsAdmission.limitReason === "maxConcurrentStreams"
            ? "max-concurrent-streams"
            : "fair-share-congested";
        emitObservability({
          reqId: `req-${reqId}`,
          method: req.method,
          path: req.url,
          client,
          sessionIdPrefix: sessionId ? String(sessionId).slice(0, 12) : null,
          provider: targetProvider,
          requestedModel: model,
          finalModel: model,
          account: "(fair-share-limited)",
          accountId: null,
          status: 429,
          ttftMs: null,
          durationMs: Math.max(0, Math.round(performance.now() - reqStartedMs)),
          failoverCount: 0,
          failoverReason: fsReason,
          routingReason: fsReason,
          attempts: [],
        });
        return;
      }
      fairShare.acquire(keyId);

      ctx.bodyEnvelope = bodyEnvelope;
      const parsedBody = bodyEnvelope.parsed;

      if (parsedBody) {
        if (!ctx.usageDetails.sessionTitle) {
          const promptSummary = extractPromptSummary(parsedBody);
          if (promptSummary) ctx.usageDetails.sessionTitle = promptSummary;
        }
        // Whether the client asked for a stream decides how long upstream may
        // take to send headers (see nonStreamHeadersTimeout).
        ctx.clientStream = bodyEnvelope.stream === true;
        const dedupeResult = toolDedupe.inspectRequest(parsedBody, sessionId);
        if (dedupeResult.hasDuplicate) {
          console.warn(
            `[AgentLB] [ToolDedupe] Warning: detected replayed side-effect tool calls in session "${sessionId}": ${dedupeResult.duplicates.map((d) => d.name).join(", ")}`,
          );
        }
        const clientEntry = req.tcClientEntry || null;
        if (
          parsedBody.model &&
          clientEntry?.allowedModels &&
          clientUsage &&
          client
        ) {
          const modelCheck = clientUsage.checkQuota(
            client,
            clientEntry,
            parsedBody.model,
          );
          if (!modelCheck.allowed) {
            fairShare.release(keyId);
            res.off("close", onRequestClose);
            accountManager.endSession(sessionId, true);
            if (openEntry)
              hooks.onRequestEnd?.(reqId, {
                method: req.method,
                path: req.url,
                status: 403,
                model,
                sessionId,
                client,
              });
            openEntry = null;
            res.writeHead(modelCheck.status || 403, {
              "Content-Type": "application/json",
            });
            res.end(
              JSON.stringify({
                type: "error",
                error: { type: "permission_error", message: modelCheck.error },
              }),
            );
            return;
          }
        }
      }

      drainTracker.activeRequests++;
      try {
        await forwardRequest(
          req,
          res,
          body,
          accountManager,
          upstream,
          0,
          hooks,
          reqId,
          ctx,
          logDir,
          sx,
        );
      } catch (err) {
        ctx.status = ctx.status || 502;
        // Same rule as the two outer catches: a recovery path does not report
        // through a console that may be the thing that failed. Here it also
        // decides which error gets reported at all, since a throw from the
        // report would carry the render failure outward in place of this one.
        reportFailure("[AgentLB] Unhandled error:", err);
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              type: "error",
              error: { type: "proxy_error", message: "Internal proxy error" },
            }),
          );
        }
      } finally {
        drainTracker.activeRequests = Math.max(
          0,
          drainTracker.activeRequests - 1,
        );
        drainTracker._notifyIdle?.();
        fairShare.release(keyId);
        if (parsedBody && ctx.status >= 200 && ctx.status < 300) {
          toolDedupe.recordRequest(parsedBody, sessionId);
        }
        res.off("close", onRequestClose);
        // The signal fires only for a departure (see above), so this is the
        // status of a row whose client will never read anything. It says
        // nothing about abandonment: that is still marked where it is observed.
        if (requestAbort.signal.aborted) ctx.status = 499;
        // null = record nothing: the client walked away (neither an answer nor a
        // starvation), or this was not a completion at all. Abandonment is
        // observed where it happens, never inferred here: the proxy destroys the
        // socket itself on a dead stream, so a clientGone check at this point
        // would reclassify the worst failure as "the user left".
        accountManager.endSession(
          sessionId,
          !isCompletionPath(req.url)
            ? null
            : ctx.delivered
              ? true
              : ctx.abandoned
                ? null
                : false,
        );
        // Cleared BEFORE the hook, because the hook can throw: leaving the entry
        // marked open would send the outer catch to call that same throwing hook
        // a second time for one request.
        openEntry = null;
        const servingAccountObj = ctx.account
          ? accountManager.accounts.find((a) => a.name === ctx.account) || null
          : null;
        const quotaUtil =
          servingAccountObj &&
          typeof accountManager.effectiveQuotaUtilizationReadOnly === "function"
            ? accountManager.effectiveQuotaUtilizationReadOnly(
                servingAccountObj,
                ctx.model,
              )
            : null;
        emitObservability(
          {
            reqId: `req-${reqId}`,
            method: req.method,
            path: req.url,
            client,
            project: projectDim,
            sessionIdPrefix: sessionId ? String(sessionId).slice(0, 12) : null,
            provider: ctx.servingProvider || ctx.provider || targetProvider,
            requestedModel: ctx.requestedModel ?? model,
            finalModel: ctx.finalModel || ctx.model || model,
            account: ctx.account,
            accountId: ctx.accountId,
            status: ctx.status ?? res.statusCode ?? 0,
            ttftMs,
            durationMs: Math.max(0, Math.round(performance.now() - reqStartedMs)),
            inputTokens: ctx.recordedUsage?.inputTokens || 0,
            outputTokens: ctx.recordedUsage?.outputTokens || 0,
            cacheReadTokens: ctx.recordedUsage?.cacheReadTokens || 0,
            cacheCreationTokens: ctx.recordedUsage?.cacheCreationTokens || 0,
            failoverCount: Array.isArray(ctx.attempts) ? ctx.attempts.length : 0,
            cacheBreak: Boolean(
              (Array.isArray(ctx.attempts) && ctx.attempts.length > 0) ||
                ctx.failoverReason,
            ),
            failoverReason: ctx.failoverReason,
            routingReason: ctx.routingReason,
            attempts: Array.isArray(ctx.attempts) ? ctx.attempts : [],
          },
          ctx.account && Number.isFinite(quotaUtil)
            ? { account: ctx.account, utilization: quotaUtil }
            : null,
        );
        if (!hideActivity)
          hooks.onRequestEnd?.(reqId, {
            method: req.method,
            path: req.url,
            account: ctx.account,
            status: ctx.status,
            model: ctx.model,
            sessionId,
            pinned: ctx.pinnedIndex != null,
            client,
          });
      }
    } catch (err) {
      reportFailure("[AgentLB] Unhandled error:", err);
      // Close the activity entry. Only the inner path has a `finally`, so a
      // throw above it opens a row that nothing else will ever close, and every
      // consumer holds an open row indefinitely: the TUI keeps it in `active`
      // and never idles its animation, a headless consumer's in-flight count
      // grows by one. `for await (const chunk of req)` rejects when a client
      // cancels mid-body, which Ctrl+C in Claude Code does, on a daemon that
      // runs for weeks.
      if (openEntry) {
        // 499 when nothing was sent and nothing will be, either because the
        // client is gone or because the response is past the point of saying
        // anything; 502 is what the answer below is about to write.
        const status = res.headersSent || clientGone(res) ? 499 : 502;
        const entry = openEntry;
        openEntry = null;
        // Guarded, because the throw that landed here may be this hook. Escaping
        // this catch means escaping an async request listener with nothing above
        // it, which is an unhandled rejection, and crash-log.js turns that into
        // exit(1). A broken activity hook must not take the daemon down, and it
        // must not cost the socket its answer below either.
        try {
          hooks.onRequestEnd?.(entry.reqId, {
            method: req.method,
            path: req.url,
            account: null,
            status,
            model: null,
            sessionId: entry.sessionId,
            pinned: false,
          });
        } catch (hookErr) {
          reportFailure(
            "[AgentLB] activity hook failed while closing a request:",
            hookErr,
          );
        }
      }
      // The code above the inner try (the egress hold, the pin parsing, body
      // buffering, the activity hooks) runs outside the 502 that guards
      // forwardRequest, and the inner `finally` calls onRequestEnd after the
      // response has streamed.
      answerUnhandled(res);
    } finally {
      clearTimeout(uploadTimer);
      clearTimeout(requestTimer);
      releaseBudget?.();
    }
  };
}

/**
 * Report a failure without depending on the console to survive it.
 *
 * Under the TUI the console is the TUI: `console.error` appends to the activity
 * log and repaints, so a render that throws makes `console.error` throw. That
 * matters because these reports are the FIRST statement of the paths that
 * recover from a throw, and the throw being recovered from is often the same
 * broken render. An unguarded report there skips the whole recovery.
 *
 * Falls back to stderr rather than swallowing, so a render bug still leaves a
 * diagnostic. The TUI already does this when its own activity stream fails.
 *
 * `writeSync` rather than `process.stderr.write`, because the fallback has to
 * fail the way this function promises to. A closed stderr makes the stream
 * surface EPIPE asynchronously, as an error event no `try` around the call can
 * see, and this daemon treats an uncaught EPIPE as fatal. `writeSync` throws
 * where it is called, so the catch below is real.
 */
function reportFailure(...args) {
  try {
    console.error(...args);
  } catch {
    try {
      writeSync(2, `${args.map((a) => a?.stack || String(a)).join(" ")}\n`);
    } catch {
      /* nothing left to report with */
    }
  }
}

// A status the client can act on: upstream said something about THIS request.
// A 4xx IS an answer — it tells the client something true about what it sent,
// and a session getting legitimate 400s is working, not starving. A 429 is a
// refusal to answer and a 5xx is a failure to.
function answeredStatus(status) {
  // 401 is excluded on purpose. It is about the credential the PROXY injected,
  // which the client never sees and cannot act on — a fleet whose keys have all
  // been rotated out answers 401 to everything, forever, and that is the
  // canonical starving session rather than an answered one.
  return status < 500 && status !== 429 && status !== 401;
}

// Only a completion is something a session can starve for. Claude Code sends
// `count_tokens` under the SAME session id as the completions it is sizing up,
// and that endpoint keeps working when completions do not — so counting it
// would let a healthy trickle reset the streak of a session that is getting
// nothing. Measured before this guard: ten failed completions interleaved with
// their count_tokens calls reported a streak of one.
function isCompletionPath(url) {
  const path = String(url || "").split("?")[0];
  return path.endsWith("/v1/messages") || path.endsWith("/responses");
}

// Outcomes for the exits that return BEFORE beginSession. They never open an
// in-flight hold, so they cannot use the ctx flags, and must not go through
// endSession either: its endRequest would release a hold this request never
// took — another request's, if the session has one in flight. But a session
// that is answered promptly (a blocked model, an unknown pin) must still clear
// a stale streak, and one the proxy refuses to send at all (egress unpinned)
// must still count as getting nothing.
function recordEarlyOutcome(accountManager, sessionId, url, usable) {
  if (sessionId && isCompletionPath(url))
    accountManager.recordOutcome(sessionId, usable);
}

/**
 * Has the client gone away?
 *
 * `res.destroyed` answers that on the base HTTP/1 listener and not on the MITM
 * one: `Http2ServerResponse` has no `destroyed` property at all, so the read is
 * `undefined` and the question is answered "no" for every h2 request, on the
 * path that carries most of the traffic. The h2 equivalent lives on the
 * underlying stream.
 *
 * Asked wherever the answer decides whether to spend something the client will
 * never receive. On the retry ladder that is an upstream call and a slice of an
 * account's weekly quota per rung, which is the opposite of what rotation is
 * for. In practice the ladder is cut short by the abort probe handed to
 * `admit()`, which is polled while a request waits for a concurrency slot; the
 * reads on the individual rungs are the backstop for a request that never
 * waited.
 *
 * In `streamResponse` the cost is the handler itself. Writing to a cancelled
 * stream returns false, and the backpressure wait below then listens for a
 * `drain` or a `close` that has already happened and will not happen again, so
 * the handler never returns and its activity entry never closes.
 */
// The reason a request's AbortSignal carries when the client went away. Every
// wait in forwardRequest either resolves to a clientGone check or rejects with
// this, and the catch recognises it by code.
function clientGoneError() {
  const err = new Error("client disconnected");
  err.code = "AGENTLB_CLIENT_GONE";
  return err;
}

// A quota-hold / rate-limit sleep that a departed client does not sit out: the
// timer is cleared the moment the request's signal aborts, so the request (and
// its buffered body) is not retained for a retry nobody is waiting for.
function waitForRetry(ms, signal) {
  // Positive jitter never retries before the upstream Retry-After deadline.
  ms += Math.floor(Math.random() * Math.min(1000, ms * 0.1));
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function clientGone(res) {
  return !!res.destroyed || !!res.stream?.destroyed;
}

/**
 * The last response an outer catch can send. Three states:
 *
 *   - Nothing written yet: send a 502. Guarded on headersSent, because a second
 *     writeHead raises ERR_HTTP_HEADERS_SENT from inside the catch.
 *   - Headers sent, body unfinished: destroy. There is no status left to send,
 *     and end() would present the truncated bytes as a complete reply.
 *   - Response already ended: leave it alone, the client has its answer.
 *
 * `forwardRequest`'s own catch already carries the same pair of arms.
 */
function answerUnhandled(res) {
  if (!res.headersSent && !clientGone(res)) {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: { type: "proxy_error", message: "Internal proxy error" },
      }),
    );
  } else if (!res.writableEnded) {
    res.destroy();
  }
}

// Account-bound stream relay (sxAgent, relayHeaderValue, relayStream) extracted
// to src/http-forward-relay.js; WebSocket upgrade auth/refusal/relay extracted
// to src/ws-relay.js.

/**
 * Refuse a request whose body ran past the buffering cap.
 *
 * The 413 goes out first and the request is torn down only once it has been
 * flushed. The order matters: destroying first races the answer off the
 * socket, while merely ending the response makes Node drain (read and discard)
 * the rest of the body, which is exactly the traffic the cap exists to stop.
 * 'close' is raced against the flush so a client that has already gone away
 * cannot hold the handler open waiting for a 'finish' that never comes.
 * Mid-stream (headers already out) there is no status left to send.
 */
async function refuseOversizedBody(req, res) {
  if (!res.headersSent) {
    res.writeHead(413, { "Content-Type": "application/json" });
    await new Promise((resolve) => {
      res.once("close", resolve);
      res.end(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "Request body too large",
          },
        }),
        resolve,
      );
    });
  }
  req.destroy();
}

/**
 * Relay a request to upstream with no header rewriting — pure passthrough.
 */
async function relayRaw(req, res, upstream, sx, maxBodyBytes, budget) {
  const release = budget.acquire();
  if (!release) {
    res.writeHead(503, { "Retry-After": "1" });
    res.end();
    return;
  }
  const ctrl = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ctrl.abort(new Error("client disconnected"));
  };
  const timer = setTimeout(() => {
    ctrl.abort(new Error("token relay deadline"));
    req.destroy();
    res.destroy();
  }, 30_000);
  timer.unref?.();
  res.once("close", onClose);
  try {
    const bodyChunks = [];
    let bodyBytes = 0;
    for await (const chunk of req) {
      bodyBytes += chunk.length;
      // Same cap as the forward path: this buffers too, and a token exchange is
      // a few hundred bytes.
      if (bodyBytes > maxBodyBytes || !release.reserve(chunk.length)) {
        await refuseOversizedBody(req, res);
        return;
      }
      bodyChunks.push(chunk);
    }
    const body = Buffer.concat(bodyChunks);

    try {
      const upstreamRes = await upstreamFetch(
        `${upstream}${req.url}`,
        {
          signal: ctrl.signal,
          method: req.method,
          headers: {
            "content-type": req.headers["content-type"] || "application/json",
            accept: req.headers["accept"] || "application/json",
            "user-agent": req.headers["user-agent"] || "node",
          },
          body: body.length > 0 ? body : undefined,
        },
        sx,
        sx?.useByDefault(),
      );

      const responseBody = await collectIdleBody(upstreamRes.body);
      const responseHeaders = {};
      for (const [key, value] of upstreamRes.headers.entries()) {
        // `.text()` already decompressed the body, so drop content-encoding and
        // the now-stale content-length (both refer to the compressed bytes) — else
        // a gzip'd upstream response reaches the client mis-framed / truncated.
        if (
          key === "transfer-encoding" ||
          key === "connection" ||
          key === "content-encoding" ||
          key === "content-length"
        )
          continue;
        responseHeaders[key] = value;
      }
      res.writeHead(upstreamRes.status, responseHeaders);
      res.end(responseBody);
    } catch (err) {
      console.error("[AgentLB] Raw relay error:", describeConnectError(err));
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: { type: "proxy_error", message: "Upstream unreachable" },
          }),
        );
      }
    }
  } finally {
    clearTimeout(timer);
    res.off("close", onClose);
    release();
  }
}

// Request log manager, retention sweep, header redaction, and non-stream
// timeout helpers extracted to src/request-log-manager.js.

// Upstream error classification and exhaustion helpers extracted to src/upstream-errors.js.

function recordAttemptHop(ctx, { account, provider, status, reason, startedAt, target, model, hop }) {
  if (!ctx) return;
  if (!Array.isArray(ctx.attempts)) ctx.attempts = [];
  if (reason) ctx.failoverReason = reason;
  if (ctx.attempts.length >= 8) return;
  const activeHop = ctx.failoverHop || null;
  const resolvedTarget = target || activeHop?.target || null;
  const resolvedModel = model || ctx.activeAttemptModel || ctx.model || null;
  const resolvedHop = Number.isInteger(hop) ? hop : (Number.isInteger(activeHop?.hopIndex) ? activeHop.hopIndex : null);
  ctx.attempts.push({
    account: account?.name || (typeof account === "string" ? account : null),
    provider:
      provider ||
      (account && typeof account === "object" ? providerOf(account) : null),
    status: Number.isFinite(status) ? status : null,
    reason: reason || null,
    durationMs: Number.isFinite(startedAt)
      ? Math.max(0, Math.round(performance.now() - startedAt))
      : null,
    ...(resolvedTarget ? { target: resolvedTarget } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(resolvedHop != null ? { hop: resolvedHop } : {}),
  });
}

export async function forwardRequest(
  req,
  res,
  body,
  accountManager,
  upstream,
  retryCount,
  hooks,
  reqId,
  ctx,
  logDir,
  sx,
  useSx,
) {
  const maxRetries = accountManager.accounts.length;
  // This function is exported, so a caller may hand us a ctx built elsewhere.
  // The 401 path reads ctx.reauthed on every response; default it here rather
  // than trusting every construction site to include it.
  ctx.reauthed ??= new Set();
  // Same reason: a ctx built by an external caller carries no log settings.
  ctx.logLevel ??= DEFAULT_LOG_LEVEL;
  ctx.logMaxBodyBytes ??= DEFAULT_LOG_MAX_BODY_BYTES;
  // Whether THIS attempt dials via sx.org. Undefined on the first call → derive
  // from the default policy ('always' routes; 'off'/'429' start direct).
  const route = useSx === undefined ? !!sx?.useByDefault() : useSx;

  // Taken before the walk, which can move the observation, and a request cannot
  // confirm the stay its own selection began. A pinned request bypasses
  // selection, so it consults no observation and is no evidence about a rest.
  // A failover hop names its destination up front (ctx.hopTo, set by the 429
  // and 5xx hops below) and is one attempt long: consumed here so the attempt
  // after it, if any, selects normally. Like a pin it bypasses selection, so it
  // is no evidence about a rest either.
  const hopTo = ctx.hopTo ?? null;
  ctx.hopTo = null;
  const restingGen =
    ctx.pinnedIndex == null && hopTo == null
      ? accountManager.observedGeneration(ctx.sessionId, ctx.model)
      : null;

  // Select account, skipping any already tried (and failed) this request.
  // The model scopes availability so a Fable-exhausted account is skipped only
  // for Fable requests (it still serves other models).
  // A pinned request (via /tc-acct/<name>) forces one exact account and never
  // rotates or fails over: once that account has been tried, `account` is null
  // and the caller gets the exhausted response rather than leaking to another.
  // A cap outranks the pin. Rotation checks it through unavailableReason, but a
  // pinned request never reaches that walk, and a budget a pin can spend past is
  // not a budget. The request gets the exhausted response, exactly as it would
  // for an already-tried pin — it still never leaks to another account.
  const pinned =
    ctx.pinnedIndex != null && !ctx.tried.has(ctx.pinnedIndex)
      ? accountManager.accounts[ctx.pinnedIndex]
      : null;
  // What this attempt's selection decided beyond which account it returned.
  // Carried on ctx rather than read straight back, because the failover hops
  // below run after an upstream round trip.
  const selection = {
    visitedHops: (ctx.visitedFailoverHops ??= new Set()),
    blockedModels: Array.isArray(ctx.blockedModels) ? ctx.blockedModels : [],
  };
  if (hopTo != null && ctx.pendingFailoverHop) {
    selection.failoverHop = ctx.pendingFailoverHop;
    ctx.pendingFailoverHop = null;
  }
  // A pin bypasses selection entirely, so the provider partition has to be
  // enforced here too — otherwise TC_ACCT aimed at a Claude subscription would
  // serve a Codex request from it, sending an OpenAI-shaped body to
  // api.anthropic.com with a Claude token. Subscriptions only: an API-key
  // account is metered capacity with no tie to a caller, so a pin to one stands.
  const pinnedWrongGrokModel = isGrokAccount(pinned) &&
    (ctx.requestProvider !== "codex" || !isGrokModel(ctx.model));
  const pinnedWrongProvider =
    pinned &&
    isSubscriptionAccount(pinned) &&
    providerOf(pinned) !== (ctx.provider || DEFAULT_PROVIDER);
  // The hop's destination was picked by pickAlternate against this request's
  // own exclusions, and is taken as-is: re-selecting here would walk the fleet
  // cursor onto it, which is exactly the move a detour must not make (#286).
  const account =
    hopTo != null
      ? accountManager.accounts[hopTo]
      : ctx.pinnedIndex != null
        ? pinned &&
          !pinnedWrongProvider &&
          !pinnedWrongGrokModel &&
          !accountManager.capExceeded(pinned, ctx.model)
          ? pinned
          : null
        : accountManager.getActiveAccount(
            ctx.tried,
            ctx.model,
            ctx.advisorModel,
            ctx.sessionId,
            ctx.provider,
            selection,
            ctx.effectivePolicy || null,
          );
  const clientKeyName = ctx.effectivePolicy?.clientKeyName ?? null;
  const canUse = (candidate) => accountAllowsClient(candidate, null) ||
    (accountAllowsClient(candidate, clientKeyName) &&
      clientKeyName === ctx.currentAccountClientName?.());
  if (!canUse(pinned || account)) {
    ctx.status = 403;
    if (!res.headersSent && !clientGone(res)) {
      denyClientPolicy(res, { error: "client key is not authorized for this account" });
    }
    return;
  }
  // Accounts a rollover deliberately routed this request away from. Request-
  // scoped: the decision belongs to the request, not to one attempt of it.
  if (selection.rolledOff) {
    ctx.rolledOff ??= new Set();
    for (const i of selection.rolledOff) ctx.rolledOff.add(i);
  }
  if (selection.failoverHop) {
    ctx.failoverHop = selection.failoverHop;
    if (!ctx.failoverReason) ctx.failoverReason = `chain:${selection.failoverHop.target}`;
  } else {
    ctx.failoverHop = null;
  }
  if ((pinnedWrongProvider || pinnedWrongGrokModel) && !res.headersSent && !clientGone(res)) {
    // Named plainly: a pin that cannot serve is a configuration mistake, and the
    // exhausted-account response would send the operator looking at quota.
    ctx.status = 400;
    ctx.delivered = true; // a configuration mistake, answered plainly
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: pinnedWrongGrokModel
            ? `Pinned xAI account "${pinned.name}" requires a Grok model over the OpenAI API.`
            : `Pinned account "${pinned.name}" is a ${providerOf(pinned)} subscription and cannot serve a ${ctx.provider} request.`,
        },
      }),
    );
    return;
  }
  if (!account) {
    if (
      ctx.effectivePolicy?.allowedProviders?.length &&
      !ctx.effectivePolicy.allowedProviders.includes(ctx.provider)
    ) {
      ctx.status = 403;
      if (!res.headersSent && !clientGone(res)) {
        denyClientPolicy(res, {
          error: "client key is not authorized for the selected provider",
        });
      }
      return;
    }
    // Every candidate was refused by upstream (403). Waiting will not help — the
    // account needs attention, not a retry — so say so plainly rather than
    // reporting a rate limit. Not a 403 either: the client's own credential is
    // fine, and a 403 would make it drop its login over someone else's problem.
    //
    // Only when the refusals are the WHOLE story, though. If some accounts were
    // refused and others are merely out of quota, a reset will still serve this
    // request — so fall through to the retry-after/hold path below rather than
    // failing fast on the strength of one bad credential. Reporting 502 there
    // would turn a recoverable exhaustion into a hard error, and silently skip
    // the holdSeconds wait an unattended run depends on.
    const rejected = ctx.credentialRejected;
    // Read the manager's cross-request cooldown state, not just the names this
    // request happened to encounter. An account may already have been excluded
    // by an earlier request, and a mixed Claude/Codex fleet contains accounts
    // that are deliberately outside this request's provider partition.
    const requestProvider = ctx.provider || DEFAULT_PROVIDER;
    const relevantAccounts =
      ctx.pinnedIndex != null
        ? [accountManager.accounts[ctx.pinnedIndex]].filter(
            (a) => a && !a.disabled && accountAllowsClient(a, clientKeyName),
          )
        : accountManager.accounts.filter(
            (a) =>
              !a.disabled && accountAllowsClient(a, clientKeyName) &&
              (!isSubscriptionAccount(a) ||
                providerOf(a) === requestProvider) &&
              (!ctx.model || accountManager._routeAllows(a, ctx.model)),
          );
    const identityAccounts = relevantAccounts.filter(
      (a) =>
        accountManager.unavailableReason(a, ctx.model, ctx.advisorModel) ===
        "identity-verification",
    );
    const allIdentityRequired =
      relevantAccounts.length > 0 &&
      identityAccounts.length === relevantAccounts.length;
    if (allIdentityRequired) {
      const identityNames = identityAccounts.map((a) => a.name);
      const names = identityNames.map((n) => `"${n}"`).join(", ");
      ctx.status = 502;
      ctx.account = `(${identityNames.join(", ")} require identity verification)`;
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "proxy_error",
              message: `Anthropic requires identity verification for every eligible account: ${names}. Complete verification for one of these accounts, then retry.`,
            },
          }),
        );
      }
      return;
    }
    const allRefused =
      rejected?.size > 0 &&
      (ctx.pinnedIndex != null
        ? rejected.has(accountManager.accounts[ctx.pinnedIndex]?.name)
        : rejected.size === accountManager.accounts.length);
    if (allRefused) {
      const names = [...rejected].map((n) => `"${n}"`).join(", ");
      const entitlementDenied = ctx.entitlementDenied;
      const allEntitlementDenied =
        entitlementDenied?.size === rejected.size &&
        [...rejected].every((name) => entitlementDenied.has(name));
      let message;
      if (allEntitlementDenied && ctx.pinnedIndex != null) {
        message = `No account served this request. The pinned account ${names} returned OAuth entitlement denial (${OAUTH_ENTITLEMENT_ERROR_CODE}). An explicit pin targets that account exactly; choose a different eligible account or change its organization's OAuth policy.`;
      } else if (allEntitlementDenied) {
        message = `No account served this request. Every configured account returned OAuth entitlement denial (${OAUTH_ENTITLEMENT_ERROR_CODE}): ${names}. AgentLB temporarily removed them from automatic rotation; retry after the cooldown or pin a different eligible account.`;
      } else {
        message = `Upstream refused the credential for account ${names} (403). Check the account, then re-add it with: agentlb login`;
      }
      ctx.status = 502;
      ctx.account = `(${[...rejected].join(", ")} refused)`;
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            type: "error",
            error: { type: "proxy_error", message },
          }),
        );
      }
      return;
    }
    // A pinned request concerns exactly one account: don't compute a fleet-wide
    // retry-after or sleep on other accounts' windows — return immediately.
    if (ctx.pinnedIndex != null) {
      ctx.status = 429;
      ctx.account = "(pinned account unavailable)";
      if (!res.headersSent) {
        res.writeHead(429, {
          "Content-Type": "application/json",
          "retry-after": "5",
        });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "rate_limit_error",
              message:
                "Pinned account is unavailable (rate-limited, errored, or already tried). Retry shortly.",
            },
          }),
        );
      }
      return;
    }
    ctx.status = 429;
    ctx.account = "(none available)";
    const status = accountManager.getStatus({ clientKeyName });
    const providerAccounts = status.accounts.filter(
      (a) => (a.provider || DEFAULT_PROVIDER) === requestProvider,
    );
    const retryAfter = computeRetryAfter(
      providerAccounts.length > 0 ? providerAccounts : status.accounts,
    );

    // Long-hold mode: hold the HTTP connection and poll until an account
    // recovers or the budget (holdSeconds) runs out. Claude Code waits for
    // the first response byte, so this is transparent to the client as long
    // as API_TIMEOUT_MS on the Claude Code side is large enough.
    if (ctx.holdBudgetMs > 0) {
      // Cap the per-poll sleep to 60s so a newly-available account (e.g. one
      // manually enabled or whose quota reset early) is picked up within a
      // minute instead of sleeping the full retryAfter (often 3600s).
      const waitMs = Math.min(retryAfter * 1000, ctx.holdBudgetMs, 60_000);
      ctx.holdBudgetMs -= waitMs;
      console.log(
        `[AgentLB] All accounts exhausted — holding connection, retry in ${Math.ceil(waitMs / 1000)}s (${Math.ceil(ctx.holdBudgetMs / 1000)}s budget left)`,
      );
      await waitForRetry(waitMs, ctx.signal);
      if (clientGone(res)) {
        ctx.abandoned = true;
        return;
      }
      return forwardRequest(
        req,
        res,
        body,
        accountManager,
        upstream,
        retryCount,
        hooks,
        reqId,
        ctx,
        logDir,
        sx,
        route,
      );
    }

    const exhaustedRetries = ctx.exhaustedRetries || 0;
    if (exhaustedRetries < 1 && retryAfter <= INLINE_RETRY_AFTER_MAX_SECONDS) {
      ctx.exhaustedRetries = exhaustedRetries + 1;
      console.log(
        `[AgentLB] All accounts exhausted — waiting ${retryAfter}s before retry`,
      );
      await waitForRetry(retryAfter * 1000, ctx.signal);
      if (clientGone(res)) {
        ctx.abandoned = true;
        return;
      }
      return forwardRequest(
        req,
        res,
        body,
        accountManager,
        upstream,
        retryCount,
        hooks,
        reqId,
        ctx,
        logDir,
        sx,
        route,
      );
    }
    res.writeHead(429, {
      "Content-Type": "application/json",
      "retry-after": String(retryAfter),
    });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: "rate_limit_error",
          message: exhaustedMessage(
            accountManager,
            ctx.model,
            retryAfter,
            requestProvider,
          ),
        },
      }),
    );
    return;
  }

  ctx.requestedModel ??= ctx.model;
  // Track which account handles this request
  ctx.account = account.name;
  ctx.accountId = account.id || stableAccountKey(account);
  ctx.servingProvider = providerOf(account);
  if (hopTo != null) ctx.routingReason = ctx.failoverReason || "failover";
  else if (ctx.pinnedIndex != null) ctx.routingReason = "pinned";
  else if (!ctx.routingReason) ctx.routingReason = selection.reason || "selected";
  // Pin this session to the serving account for the model's weekly bucket (for
  // affinity) and keep it "active" in the running-sessions readout. Passive when
  // distribution is off.
  accountManager.recordSession(ctx.sessionId, account.index, ctx.model);
  hooks.onRequestRouted?.(reqId, { account: account.name });

  // Refresh OAuth token if needed
  await accountManager.ensureTokenFresh(account.index);
  if (isCursorGrokSession(account) && (!account._grokMint || account.credential !== account._grokMint.accessToken)) {
    if (retryCount < maxRetries) {
      recordAttemptHop(ctx, { account, status: 503, reason: "grok-mint-unavailable" });
      ctx.tried.add(account.index);
      return forwardRequest(
        req,
        res,
        body,
        accountManager,
        upstream,
        retryCount + 1,
        hooks,
        reqId,
        ctx,
        logDir,
        sx,
        route,
      );
    }
    ctx.status = 503;
    ctx.delivered = true;
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Grok access token is not ready" } }));
    return;
  }
  if (account.status === "error" && retryCount < maxRetries) {
    recordAttemptHop(ctx, { account, status: 401, reason: "token-refresh-error" });
    ctx.tried.add(account.index);
    return forwardRequest(
      req,
      res,
      body,
      accountManager,
      upstream,
      retryCount + 1,
      hooks,
      reqId,
      ctx,
      logDir,
      sx,
      route,
    );
  }

  // Build upstream request headers
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    // HTTP/2 pseudo-headers (:method, :path, :authority, :scheme) live in
    // req.headers on the h2 server path; fetch rejects `:`-prefixed names.
    if (lk.startsWith(":")) continue;
    if (HOP_BY_HOP_HEADERS.has(lk)) continue;
    // Both credential headers are dropped, not just the one the account will
    // set: applyAuthHeaders overwrites `authorization` only for bearer-token
    // accounts, so on an API-key account the CLIENT's own
    // `Authorization: Bearer <its Anthropic OAuth token>` would otherwise ride
    // along untouched — to whatever host that account's `upstream` names.
    if (lk === "x-api-key" || lk === "authorization") continue;
    // Strip accept-encoding: Node fetch auto-decompresses, which would
    // mismatch the Content-Encoding header we forward to the client
    if (lk === "accept-encoding") continue;
    // Proxy-only client metadata and usage-dimension headers are consumed here
    // and must never travel upstream to Anthropic/OpenAI/Google.
    if (CLIENT_METADATA_HEADERS.has(lk) || ctx.stripHeaders?.has(lk)) continue;
    headers[key] = value;
  }

  // Credential presentation is provider-specific: Anthropic OAuth and Codex
  // both use a bearer token, Anthropic API keys use x-api-key, and Codex also
  // needs ChatGPT-Account-Id to scope the token to one account.
  if (
    ctx.clientEntry?.allowedProviders?.length &&
    !ctx.clientEntry.allowedProviders.includes(providerOf(account))
  ) {
    ctx.status = 403;
    denyClientPolicy(res, {
      error: "client key is not authorized for the selected provider",
    });
    return;
  }
  applyAuthHeaders(headers, account);

  const requestProvider =
    ctx.requestProvider || ctx.provider || DEFAULT_PROVIDER;
  const servingProvider = providerOf(account);
  const isResponsesPath = /^\/(?:backend-api\/codex\/responses|v1\/responses)(?:\/|\?|$)/.test(
    req.url || "",
  );
  const dualProtocolResponses =
    isResponsesPath && isDualProtocolGatewayAccount(account);
  const isCrossProvider =
    servingProvider !== requestProvider &&
    !(requestProvider === "codex" && servingProvider === "grok") &&
    !dualProtocolResponses;

  // For Anthropic OAuth accounts, ensure Claude Code headers are set so Anthropic accepts the request
  if (servingProvider === "anthropic" && account.type === "oauth") {
    if (!headers["anthropic-beta"]) {
      headers["anthropic-beta"] =
        "claude-code-20250219,interleaved-thinking-2025-05-14,thinking-token-count-2026-05-13,context-management-2025-06-27,prompt-caching-scope-2026-01-05,mid-conversation-system-2026-04-07,advisor-tool-2026-03-01,effort-2025-11-24,afk-mode-2026-01-31";
    } else if (!headers["anthropic-beta"].includes("claude-code-20250219")) {
      headers["anthropic-beta"] =
        `${headers["anthropic-beta"]},claude-code-20250219`;
    }
    if (
      !headers["user-agent"] ||
      !headers["user-agent"].includes("claude-cli")
    ) {
      headers["user-agent"] = "claude-cli/2.1.280 (external, sdk-cli)";
    }
    headers["x-app"] ??= "cli";
    headers["anthropic-version"] ??= "2023-06-01";
  }

  const rewriteCodexResponsesPath =
    isGrokAccount(account) ||
    dualProtocolResponses ||
    (isResponsesPath &&
      isApiKeyAccount(account) &&
      servingProvider === "codex" &&
      !(upstreamFor(account, upstream) || "").includes("chatgpt.com"));
  const upstreamPath = rewriteCodexResponsesPath
    ? req.url.replace(/^\/backend-api\/codex\/responses(?=\/|\?|$)/, "/v1/responses")
    : req.url;
  let upstreamUrl = `${upstreamFor(account, upstream)}${upstreamPath}`;
  const method = req.method;

  const baseEnvelope =
    ctx.bodyEnvelope || createBodyEnvelope(body, req.headers["content-type"]);
  let sendBody = body;
  const rawInput = baseEnvelope.parsed ?? sendBody;
  const isChatCompletions = (req.url || "").startsWith("/v1/chat/completions");
  const chainTargetModel = selection.failoverHop?.targetModel || null;
  const reqSourceModel = ctx.requestedModel || ctx.model;
  const nativeAccountModel = Boolean(
    reqSourceModel &&
      (account.defaultModel === reqSourceModel ||
        ctx.providerModels?.accountHasModel?.(account, reqSourceModel)),
  );
  const hasExplicitPolicyRule = (targetProv) =>
    Boolean(
      ctx.fallbackPolicy?.rules?.some(
        (r) => r.fromModel === reqSourceModel && r.toProvider === targetProv,
      ),
    );
  if (
    servingProvider === "codex" &&
    !ctx.capacityFallbackModel &&
    !chainTargetModel &&
    hooks.codexCapacityCooldown
  ) {
    const candidateModel = baseEnvelope.model || ctx.requestedModel || ctx.model;
    const cooledFallback = hooks.codexCapacityCooldown.resolve(candidateModel);
    if (
      cooledFallback &&
      substitutionAllowed(
        ctx.fallbackPolicy,
        ctx.requestedModel || candidateModel,
        servingProvider,
        cooledFallback,
        { accountModelMap: null },
      )
    ) {
      ctx.capacityFallbackModel = cooledFallback;
      if (!ctx.capacityCooldownLogged) {
        ctx.capacityCooldownLogged = true;
        console.log(
          `[AgentLB] Codex model "${safeLine(candidateModel)}" recently at capacity — using fallback "${safeLine(cooledFallback)}"`,
        );
      }
    }
  }
  // Reset per-attempt translation flags so a cross-provider failover from Codex
  // to Anthropic/OpenAI never runs Codex SSE translators on non-Codex responses.
  ctx.isCodexResponsesToOpenAI = false;
  ctx.isCodexResponsesToAnthropic = false;
  if (
    isChatCompletions &&
    servingProvider === "codex" &&
    (account.type === "oauth" ||
      (upstreamFor(account, upstream) || "").includes("chatgpt.com"))
  ) {
    ctx.originalModel = ctx.model;
    upstreamUrl = `${upstreamFor(account, upstream)}/backend-api/codex/responses`;
    sendBody = translateChatCompletionsToCodexResponses(
      rawInput,
      ctx.capacityFallbackModel || chainTargetModel || substitutedModel(
        ctx.fallbackPolicy,
        ctx.requestedModel || ctx.model,
        "codex",
      ),
    );
    headers["content-type"] = "application/json";
    headers["accept"] = "text/event-stream";
    headers["user-agent"] = "codex-cli/0.1.0";
    ctx.isCodexResponsesToOpenAI = true;
    ctx.isClientStreaming =
      ctx.clientStream === true ||
      (ctx.clientStream == null && baseEnvelope.stream === true);
  } else if (isCrossProvider) {
    if (
      requestProvider === "anthropic" &&
      (servingProvider === "codex" || servingProvider === "grok")
    ) {
      if (
        servingProvider === "codex" &&
        (account.type === "oauth" ||
          (upstreamFor(account, upstream) || "").includes("chatgpt.com"))
      ) {
        ctx.originalModel = ctx.model;
        upstreamUrl = `${upstreamFor(account, upstream)}/backend-api/codex/responses`;
        const openAIBody = translateAnthropicToOpenAI(
          rawInput,
          ctx.capacityFallbackModel || chainTargetModel || substitutedModel(
            ctx.fallbackPolicy,
            ctx.requestedModel || ctx.model,
            "codex",
          ),
        );
        sendBody = translateChatCompletionsToCodexResponses(
          openAIBody,
          ctx.capacityFallbackModel || chainTargetModel || substitutedModel(
            ctx.fallbackPolicy,
            ctx.requestedModel || ctx.model,
            "codex",
          ),
        );
        headers["content-type"] = "application/json";
        headers["accept"] = "text/event-stream";
        headers["user-agent"] = "codex-cli/0.1.0";
        ctx.isCodexResponsesToAnthropic = true;
        ctx.isClientStreaming =
          ctx.clientStream === true ||
          (ctx.clientStream == null && baseEnvelope.stream === true);
      } else {
        upstreamUrl = `${upstreamFor(account, upstream)}/v1/chat/completions`;
        const sourceModel = ctx.requestedModel || ctx.model;
        const translatedModel =
          ctx.capacityFallbackModel ||
          chainTargetModel ||
          (servingProvider === "grok"
            ? isGrokModel(sourceModel)
              ? sourceModel
              : account.defaultModel || PROVIDER_PRESETS.grok.defaultModel
            : nativeAccountModel && !hasExplicitPolicyRule("codex")
              ? sourceModel
              : substitutedModel(ctx.fallbackPolicy, sourceModel, "codex"));
        sendBody = translateAnthropicToOpenAI(rawInput, translatedModel);
        headers["content-type"] = "application/json";
      }
    } else if (requestProvider === "codex" && servingProvider === "anthropic") {
      upstreamUrl = `${upstreamFor(account, upstream)}/v1/messages`;
      const sourceModel = ctx.requestedModel || ctx.model;
      sendBody = translateOpenAIToAnthropic(
        rawInput,
        ctx.capacityFallbackModel ||
          chainTargetModel ||
          (nativeAccountModel && !hasExplicitPolicyRule("anthropic")
            ? sourceModel
            : substitutedModel(ctx.fallbackPolicy, sourceModel, "anthropic")),
      );
      headers["content-type"] = "application/json";
    }
  }

  // Single-pass copy-on-write per-account rewrite; Content-Length is refreshed
  // below whenever sendBody !== body.
  const effectiveUrl =
    upstreamUrl && upstreamUrl.includes("/v1/messages")
      ? "/v1/messages"
      : req.url;
  const effectiveContentType =
    headers["content-type"] || req.headers["content-type"];
  const attemptEnvelope =
    sendBody === body
      ? baseEnvelope
      : createBodyEnvelope(sendBody, effectiveContentType || "application/json");
  const rewritten = rewriteEnvelopeForAccount(
    attemptEnvelope,
    account,
    effectiveUrl,
    effectiveContentType,
    {
      capacityFallbackModel: ctx.capacityFallbackModel || chainTargetModel,
      preserveNativeModel: nativeAccountModel,
    },
  );
  sendBody = rewritten.body;

  const rewrittenModel = rewritten.model || parseRequestModel(sendBody);
  ctx.activeAttemptModel = rewrittenModel || ctx.model || null;
  if (rewrittenModel) ctx.finalModel = rewrittenModel;
  if (rewrittenModel) {
    if (
      Array.isArray(ctx.blockedModels) &&
      ctx.blockedModels.some((pat) => typeof pat === "string" && pat && modelGlobMatches(pat, rewrittenModel))
    ) {
      ctx.status = 403;
      denyClientPolicy(res, {
        error: `mapped model "${rewrittenModel}" is blocked by blockedModels policy`,
      });
      return;
    }
    const effectiveChainModel = chainTargetModel
      ? resolveMappedModel(chainTargetModel, account.modelMap)
      : null;
    const approvedByChain = Boolean(
      selection.failoverHop &&
      !isAgyModelName(rewrittenModel) &&
      (rewrittenModel === chainTargetModel || rewrittenModel === effectiveChainModel),
    );
    if (
      !approvedByChain &&
      !substitutionAllowed(
        ctx.fallbackPolicy,
        ctx.requestedModel,
        servingProvider,
        rewrittenModel,
        {
          accountModelMap:
            (!isCrossProvider || Boolean(selection.failoverHop)) && !ctx.capacityFallbackModel
              ? account.modelMap
              : null,
        },
      )
    ) {
      ctx.status = 403;
      denyClientPolicy(res, {
        error: "model substitution is not approved by fallbackPolicy",
      });
      return;
    }
    const changeNote = modelChangeNote(
      ctx.requestedModel,
      rewrittenModel,
      account.name,
    );
    if (changeNote) console.log(changeNote);
    ctx.model = rewrittenModel;
    if (ctx.clientEntry && ctx.clientUsage) {
      const policy = ctx.clientUsage.checkQuota(
        ctx.client,
        ctx.clientEntry,
        rewrittenModel,
      );
      if (!policy.allowed) {
        ctx.status = policy.status || 403;
        denyClientPolicy(res, policy);
        return;
      }
    }
  }

  // If the body changed length (sanitize, model rewrite, or field strip), update
  // Content-Length so the upstream doesn't receive a mismatched framing and
  // truncate or stall.
  if (sendBody !== body) headers["content-length"] = String(sendBody.length);

  // Streaming request log, opened lazily on the first terminal outcome (a
  // pure-429-then-retry attempt writes no file, matching prior behavior). The
  // request head+body are written once, just before the response is logged.
  let log = null;
  let reqLogged = false;
  const getLog = () =>
    logDir && ctx.logLevel !== "off"
      ? (log ||= openRequestLog(logDir, reqId, {
          level: ctx.logLevel,
          maxBodyBytes: ctx.logMaxBodyBytes,
        }))
      : null;
  const logRequestHead = () => {
    const l = getLog();
    if (!l || reqLogged) return;
    reqLogged = true;
    l.write(
      `=== REQUEST (account: ${account.name}, retry: ${retryCount}) ===\n${method} ${upstreamUrl}\n${formatHeaders(headers)}`,
    );
    // The body that went upstream, not the one the client sent: they differ
    // exactly when the proxy rewrote it (tool-pair sanitising, account_uuid,
    // modelMap, cache_control strip), which is the first thing to check when
    // upstream rejects it.
    if (sendBody !== body)
      l.write(
        `\n(body rewritten by the proxy before sending: ${body.length} → ${sendBody.length} bytes; the upstream copy follows)`,
      );
    if (sendBody.length > 0)
      l.body("REQUEST BODY", sendBody, req.headers["content-type"]);
  };

  const acctKey = stableAccountKey(account);
  const cbFamily = modelFamily(ctx.model);
  let probeLease = null;
  let upstreamRes;
  let bodyHandedOff = false;
  let attemptCodexFailed = false;
  let attemptStart = performance.now();
  try {
    // Storm control: pace requests onto a freshly-switched account so a failover
    // burst doesn't slam it all at once and cascade (issue #84). The slot is held
    // only until the response headers arrive — long enough to stagger the burst,
    // then released so streaming bodies don't tie up concurrency. Fail-open: a
    // client that disconnects while waiting just drops out.
    // admit() returns false only when isAborted() fires, and isAborted IS
    // clientGone — so this is a pure abandonment exit. It fires while an account
    // is paused or ramping, which is exactly when clients give up, so leaving it
    // unmarked clustered false positives where the signal is read hardest.
    if (!(await accountManager.admit(account.index, () => clientGone(res)))) {
      ctx.abandoned = true;
      return;
    }
    // A live reload can restrict a profile while the request waits for a slot.
    if (!canUse(account)) {
      accountManager.release(account.index, { successful: false });
      ctx.status = 403;
      denyClientPolicy(res, { error: "client key is not authorized for this account" });
      return;
    }
    // This request may have selected the account before another in-flight request
    // observed an entitlement denial. Re-check after admission, when the queued
    // request is about to send, so the cooldown also drains that preselected
    // backlog. Explicit caller pins still target exactly the requested account.
    if (
      ctx.pinnedIndex == null &&
      retryCount < maxRetries &&
      (accountManager.isEntitlementDenied(account.index) ||
        accountManager.isIdentityVerificationRequired(account.index))
    ) {
      accountManager.release(account.index, { successful: false });
      recordAttemptHop(ctx, { account, status: 403, reason: "entitlement" });
      ctx.tried.add(account.index);
      return forwardRequest(
        req,
        res,
        body,
        accountManager,
        upstream,
        retryCount + 1,
        hooks,
        reqId,
        ctx,
        logDir,
        sx,
        route,
      );
    }
    attemptStart = performance.now();
    let admittedLoad = 0;
    let latencyRecorded = false;
    const recordAttemptLatency = () => {
      if (latencyRecorded) return;
      latencyRecorded = true;
      accountManager.latencyTracker?.observeLatency(
        acctKey,
        cbFamily,
        Math.max(0, performance.now() - attemptStart),
      );
    };
    const cbCheck = accountManager.circuitBreaker?.canServe(acctKey, cbFamily);
    if (cbCheck && cbCheck.state === "half-open") {
      const lease = accountManager.circuitBreaker.tryAcquireProbe(
        acctKey,
        cbFamily,
      );
      if (!lease.acquired) {
        accountManager.release(account.index, { successful: false });
        if (ctx.pinnedIndex == null && retryCount < maxRetries) {
          const sibling = accountManager.pickAlternate(
            new Set([...ctx.tried, ...(ctx.rolledOff || []), account.index]),
            ctx.model,
            ctx.advisorModel,
            ctx.provider,
            ctx.effectivePolicy || null,
          );
          if (sibling) {
            recordAttemptHop(ctx, {
              account,
              status: 503,
              reason: "circuit-breaker-probe-busy",
              startedAt: attemptStart,
            });
            ctx.hopTo = sibling.index;
            ctx.tried.add(account.index);
            return forwardRequest(
              req,
              res,
              body,
              accountManager,
              upstream,
              retryCount + 1,
              hooks,
              reqId,
              ctx,
              logDir,
              sx,
              route,
            );
          }
        }
        ctx.status = 503;
        if (!res.headersSent && !clientGone(res)) {
          res.writeHead(503, {
            "Content-Type": "application/json",
            "Retry-After": "1",
          });
          res.end(
            JSON.stringify({
              error: { message: "Backend recovery probe in progress" },
            }),
          );
        }
        return;
      }
      probeLease = lease;
    }
    try {
      // Codex translation always streams upstream; otherwise the client's own
      // choice is what upstream sees.
      const upstreamStreams =
        ctx.isCodexResponsesToOpenAI ||
        ctx.isCodexResponsesToAnthropic ||
        ctx.clientStream !== false;
      let pinnedUpstreamLookup;
      if (account.upstream) {
        const parsedCustomUpstream = new URL(upstreamUrl);
        const rawHost = parsedCustomUpstream.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        const isLiteralLoopback =
          !account.preset &&
          account.allowPrivateUpstream !== false &&
          (rawHost === "127.0.0.1" || rawHost === "::1");
        try {
          validateByokUpstreamUrl(account.upstream, {
            allowPrivateUpstream: Boolean(account.allowPrivateUpstream) || isLiteralLoopback,
          });
        } catch (err) {
          ctx.status = 403;
          denyClientPolicy(res, {
            error: err?.message || "forbidden custom upstream URL",
          });
          return;
        }
        pinnedUpstreamLookup = createConnectLookup({
          allowPrivateConnect: Boolean(account.allowPrivateUpstream) || isLiteralLoopback,
          protocol: parsedCustomUpstream.protocol,
        });
      }
      upstreamRes = await upstreamFetch(
        upstreamUrl,
        {
          headersTimeoutMs: upstreamStreams
            ? undefined
            : nonStreamHeadersTimeout(),
          method,
          headers,
          // Cancels the admission wait and the request itself when the client
          // goes away (see the listener's AbortController).
          signal: ctx.signal,
          body: ["GET", "HEAD"].includes(method) ? undefined : sendBody,
          redirect: "manual",
          ...(pinnedUpstreamLookup ? { lookup: pinnedUpstreamLookup } : {}),
        },
        sx,
        route,
      );
    } finally {
      ctx.metrics?.observeHeaders((performance.now() - attemptStart) / 1000);
      admittedLoad =
        accountManager.release(account.index, {
          successful: !!upstreamRes && upstreamRes.status < 400,
        }) || 0;
    }

    // Extract rate limit headers. Codex reports the same readings under
    // `x-codex-*`; dropping those here left a Codex account's quota fed only by
    // the background prober, so selection kept choosing a spent account.
    const rateLimitHeaders = {};
    const codexQuotaHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key.startsWith("anthropic-ratelimit-")) {
        rateLimitHeaders[key] = value;
      } else if (key.startsWith("x-codex-")) {
        codexQuotaHeaders[key] = value;
      }
    }
    const isCodexAccount = providerOf(account) === "codex";
    accountManager.updateQuota(
      account.index,
      isCodexAccount ? codexQuotaHeaders : rateLimitHeaders,
    );

    // Any non-429 response is live proof a rate-limit hold no longer binds —
    // this is what lets a revalidation probe (a throttled account selected by
    // _selectProbe) clear its own hold and return the fleet to service.
    if (upstreamRes.status !== 429)
      accountManager.clearRateLimited(account.index);

    if (upstreamRes.status >= 500) {
      const cbResult = accountManager.recordCircuitFailure?.(
        account,
        ctx.model,
        {
          status: upstreamRes.status,
          provider: providerOf(account),
        },
      );
      if (cbResult?.tripped) {
        const openSec = cbResult.openUntil
          ? Math.max(1, Math.round((cbResult.openUntil - Date.now()) / 1000))
          : 30;
        console.warn(
          `[Agent-LB] Circuit breaker tripped on account "${account.name}" (${cbFamily}, ${cbResult.consecutiveFailures} consecutive 5xx) — isolated for ${openSec}s`,
        );
      }
    }

    // Two kinds of 429 are handled differently below: a quota rejection rotates
    // to another account; a transient rate-limit throttle pauses + retries the
    // same account (never rotates — see #84).
    if (upstreamRes.status === 429) {
      // Clamp Retry-After to a sane window: missing/invalid falls back to 60s,
      // and out-of-range values are bounded to [1, 300]. A negative value would
      // otherwise bypass the wait cap — setTimeout returns immediately and a
      // pause/hold would be armed in the past.
      const retryAfterHeader = upstreamRes.headers.get("retry-after");
      let retryAfter = parseInt(retryAfterHeader, 10);
      if (Number.isNaN(retryAfter)) retryAfter = 60;
      // A 429 that says nothing about the account — no retry-after, no
      // anthropic-ratelimit-* — is about the REQUEST: a model id upstream
      // refuses, a shape it will not take. Neither of the account-level
      // responses below applies to it. Pausing the account made every other
      // session on it wait out a fabricated 60s for one client's bad model id,
      // and the inline wait then held that client for the same 60s per attempt;
      // together they turned one request's problem into a fleet-wide stall
      // (#288). A throttle, by contrast, always carries the headers.
      // (Codex's x-codex-* readings ride on every response, so they do not
      // make a 429 account-scoped; only a spent quota, detected below, does.)
      let requestScoped =
        retryAfterHeader == null && Object.keys(rateLimitHeaders).length === 0;
      // The body is diagnostic for a request-scoped refusal (it names the
      // reason) and noise otherwise. A Codex 429 is read either way: ChatGPT
      // states quota exhaustion only in the body (`usage_limit_reached`), and
      // it sends no retry-after.
      let refusal = "";
      let codexLimit = null;
      let modelAtCapacity = false;
      if (requestScoped || isCodexAccount || retryAfterHeader != null) {
        bodyHandedOff = true;
        const raw = await readErrorBody(upstreamRes.body).catch(() => null);
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw.toString("utf8")) : null;
        } catch {
          parsed = null;
        }
        refusal = String(parsed?.error?.message || "");
        modelAtCapacity = isModelCapacityError(parsed, raw);
        if (modelAtCapacity) requestScoped = true;
        if (isCodexAccount)
          codexLimit = codexUsageLimit(parsed, codexQuotaHeaders);
        if (codexLimit) requestScoped = false;

        if (modelAtCapacity && isCodexAccount && retryCount < maxRetries) {
          const currentModel =
            ctx.capacityFallbackModel ||
            baseEnvelope.model ||
            parseRequestModel(body);
          const fallback = nextLowerCapacityModel(currentModel);
          const fallbackAllowed =
            Boolean(fallback) &&
            substitutionAllowed(
              ctx.fallbackPolicy,
              ctx.requestedModel || currentModel,
              servingProvider,
              fallback,
              { accountModelMap: null },
            );
          if (fallbackAllowed) {
            hooks.codexCapacityCooldown?.record(currentModel);
            recordAttemptHop(ctx, {
              account,
              status: 429,
              reason: "capacity-fallback",
              startedAt: attemptStart,
            });
            ctx.capacityFallbackModel = fallback;
            ctx.hopTo = account.index;
            console.log(
              `[AgentLB] Codex model capacity on "${account.name}" (${safeLine(currentModel)}) — retrying with ${fallback}`,
            );
            if (clientGone(res)) {
              ctx.abandoned = true;
              return;
            }
            return forwardRequest(
              req, res, body, accountManager, upstream, retryCount + 1,
              hooks, reqId, ctx, logDir, sx, route,
            );
          }
        }
      } else {
        bodyHandedOff = true;
        await upstreamRes.body?.cancel();
      }

      // Codex quota exhaustion: the account is spent until its window resets,
      // so waiting on it or retrying it is futile. Hold it (selection then
      // skips it for later requests too) and move this request to another one.
      if (codexLimit) {
        const hold = Math.min(Math.max(codexLimit.resetSeconds, 1), 3600);
        console.log(
          `[AgentLB] Codex usage limit reached on "${account.name}" — holding ${hold}s and switching account`,
        );
        accountManager.markRateLimited(account.index, hold);
        account.lastError = {
          reason: "usage-limit",
          status: 429,
          error: refusal || "Codex usage limit reached",
          timestamp: Date.now(),
        };
        if (accountManager.isAutoResetEnabled?.(account)) {
          const resetRes = await accountManager.checkAutoReset(account.index, { reason: "429_usage_limit" }).catch(() => null);
          if (resetRes?.ok) {
            accountManager.clearRateLimited(account.index);
            account.status = "active";
            ctx.tried.delete(account.index);
          }
        }
        if (retryCount < maxRetries) {
          recordAttemptHop(ctx, {
            account,
            status: 429,
            reason: "rate-limit-429",
            startedAt: attemptStart,
          });
          ctx.tried.add(account.index);
          if (clientGone(res)) {
            ctx.abandoned = true;
            return;
          }
          return forwardRequest(
            req,
            res,
            body,
            accountManager,
            upstream,
            retryCount + 1,
            hooks,
            reqId,
            ctx,
            logDir,
            sx,
            route,
          );
        }
        ctx.status = 429;
        if (!res.headersSent && !clientGone(res)) {
          res.writeHead(429, {
            "Content-Type": "application/json",
            "retry-after": String(hold),
          });
          res.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "rate_limit_error",
                message:
                  refusal || "Codex usage limit reached on every account.",
              },
            }),
          );
        }
        return;
      }

      // Durable quota exhaustion vs. a transient rate limit. A "rejected" unified
      // status means a quota bucket is spent, so waiting and retrying the SAME
      // account is futile — switch to another account now (updateQuota above
      // already recorded the spent bucket's utilization from the headers).
      const rl = rateLimitHeaders;
      const generalRejected =
        rl["anthropic-ratelimit-unified-5h-status"] === "rejected" ||
        rl["anthropic-ratelimit-unified-7d-status"] === "rejected";
      const fableRejected =
        rl["anthropic-ratelimit-unified-7d_oi-status"] === "rejected" &&
        !generalRejected;
      if ((generalRejected || fableRejected) && retryCount < maxRetries) {
        // A Fable-only rejection leaves the account fine for other models, so we
        // do NOT throttle it globally — the recorded Fable utilization makes
        // selection skip it for Fable requests only. A general rejection spends a
        // shared bucket, so hold the whole account for its reset window.
        if (fableRejected) {
          console.log(
            `[AgentLB] Fable weekly exhausted on "${account.name}" — switching account for this Fable request`,
          );
        } else {
          const hold = Math.min(Math.max(retryAfter, 1), 3600);
          console.log(
            `[AgentLB] Quota rejection (429) on "${account.name}" — throttling ${hold}s and switching account`,
          );
          accountManager.markRateLimited(account.index, hold);
        }
        recordAttemptHop(ctx, {
          account,
          status: 429,
          reason: "rate-limit-429",
          startedAt: attemptStart,
        });
        ctx.tried.add(account.index);
        if (clientGone(res)) {
          ctx.abandoned = true;
          return;
        }
        return forwardRequest(
          req,
          res,
          body,
          accountManager,
          upstream,
          retryCount + 1,
          hooks,
          reqId,
          ctx,
          logDir,
          sx,
          route,
        );
      }

      retryAfter = Math.min(Math.max(retryAfter, 1), 300);

      // sx.org failover: 429s are IP-based, so retry via the proxy's egress IP.
      // 'always' is already on sx; '429' switches direct→sx now and skips the
      // wait (a fresh IP isn't throttled). Also arm the sticky window for MITM.
      const nextUseSx = !!sx?.useOn429();
      const switchingToSx = nextUseSx && !route;
      // The sticky window routes every new MITM tunnel through sx.org for a
      // while, which is metered. A request-scoped 429 is not an IP limit, so it
      // does not arm it; the one-shot sx retry below still runs, in case an
      // IP-scoped limit ever presents without headers.
      if (!requestScoped) sx?.noteRateLimited(retryAfter);

      // This is a rate-limit 429 (per-minute throttle), NOT quota exhaustion —
      // quota rejection is handled above and is the only thing that rotates.
      // Do NOT switch accounts here: moving the burst to the next account just
      // throttles it too (thundering herd, #84) and discards this account's KV
      // cache. Instead PAUSE this account so concurrent requests wait in admit()
      // (capped, then released through a fresh ramp) instead of piling on, and
      // retry the SAME account. The pause never marks the account throttled, so
      // selection keeps choosing it.
      // Not for a request-scoped 429: the account is fine, and the pause is
      // exactly the fleet-wide stall #288 describes.
      if (!requestScoped) {
        accountManager.pauseAccount(
          account.index,
          Math.min(retryAfter, RATE_LIMIT_ABSORB_MAX_SECONDS),
          admittedLoad,
        );
      }

      // ONE bounded failover hop to an idle sibling (#137, #165, #156).
      //
      // #84's argument against rotating on a rate-limit 429 is that moving a
      // shared burst to the next account just throttles that one too and throws
      // away this account's KV cache. That holds under load. It does not hold
      // when a sibling is sitting idle, which is the case every reporter hit: a
      // three-account fleet stalling for 60s at a time on one throttled account
      // while another was at 9% weekly.
      //
      // So the hop is deliberately not a rotation policy: at most once per
      // request, never onto an account already tried, and never onto one inside
      // its own 429 pause — pauseAccount does not mark an account throttled, so
      // selection would otherwise happily hand back an account that is itself
      // waiting out a 429.
      //
      // The budget is one hop for a specific reason. If the SECOND account is
      // rate-limited too, the limit is almost certainly scoped to the egress IP
      // rather than to either account: every account leaves from the same
      // address, which is the premise the sx.org path below is built on. Hopping
      // further would prove nothing and pay a cold cache each time. After the
      // hop ctx.rateLimitHopped is set, this branch does not run again for this
      // request, and the sx fresh-IP retry and the inline wait take over —
      // which is the right response to an IP-scoped limit.
      const hasRemaining429Chain = Boolean(
        Array.isArray(ctx.effectivePolicy?.failoverChain) &&
        ctx.effectivePolicy.failoverChain.length > 0 &&
        (ctx.visitedFailoverHops?.size || 0) < Math.min(ctx.effectivePolicy.failoverChain.length, MAX_FAILOVER_HOPS),
      );
      if ((!ctx.rateLimitHopped || hasRemaining429Chain) && retryCount < maxRetries + MAX_FAILOVER_HOPS) {
        // ctx.rolledOff as well as tried: an account a rollover moved this
        // request off was never sent a request, so it is not in `tried`, and
        // hopping back onto it would reverse that decision one step later.
        // pickAlternate, not getActiveAccount: the hop detours THIS request and
        // must leave the fleet cursor where it is (#286).
        const excludeFor429 = new Set([...ctx.tried, ...(ctx.rolledOff || []), account.index]);
        const has429Chain = Array.isArray(ctx.effectivePolicy?.failoverChain) && ctx.effectivePolicy.failoverChain.length > 0;
        let alt = !ctx.rateLimitHopped
          ? accountManager.pickAlternate(
              excludeFor429,
              ctx.requestedModel || ctx.model,
              ctx.advisorModel,
              ctx.provider,
              ctx.effectivePolicy || null,
            )
          : null;
        if (alt && has429Chain && providerOf(alt) !== ctx.provider) {
          alt = null;
        }
        if (!alt && Array.isArray(ctx.effectivePolicy?.failoverChain) && ctx.effectivePolicy.failoverChain.length > 0) {
          const hopRes = resolveFailoverChainHop({
            chain: ctx.effectivePolicy.failoverChain,
            accountManager,
            policy: ctx.effectivePolicy,
            exclude: excludeFor429,
            model: ctx.requestedModel || ctx.model,
            visitedHops: (ctx.visitedFailoverHops ??= new Set()),
            blockedModels: Array.isArray(ctx.blockedModels) ? ctx.blockedModels : [],
          });
          if (hopRes.matched && !hopRes.agyHop && hopRes.account) {
            ctx.visitedFailoverHops.add(hopRes.hopIndex);
            ctx.pendingFailoverHop = {
              hopIndex: hopRes.hopIndex,
              target: hopRes.target,
              targetModel: hopRes.targetModel,
              hopName: hopRes.hopName,
            };
            alt = hopRes.account;
          }
        }
        if (alt && !accountManager.isPaused(alt.index)) {
          recordAttemptHop(ctx, {
            account,
            status: 429,
            reason: "rate-limit-429",
            startedAt: attemptStart,
          });
          ctx.rateLimitHopped = true;
          ctx.hopTo = alt.index;
          ctx.tried.add(account.index);
          console.log(
            `[AgentLB] Rate-limit 429 on "${account.name}" — failing over once to idle account "${alt.name}"`,
          );
          if (clientGone(res)) {
            ctx.abandoned = true;
            return;
          }
          return forwardRequest(
            req,
            res,
            body,
            accountManager,
            upstream,
            retryCount + 1,
            hooks,
            reqId,
            ctx,
            logDir,
            sx,
            route,
          );
        }
      } else if (ctx.rateLimitHopped && requestScoped) {
        // Second headerless 429, on a different account: it followed the
        // request. Nothing here is about either account.
        console.log(
          `[AgentLB] 429 followed the request onto "${account.name}" with no rate-limit headers — it is about the request, not the accounts; returning it to the client` +
            (refusal ? ` (${safeLine(refusal)})` : ""),
        );
      } else if (ctx.rateLimitHopped) {
        // Second 429 this request, on a different account. Say so once: the
        // operator chasing "why is my fleet throttled" is looking for exactly
        // this, and it points at the egress IP rather than at the accounts.
        console.log(
          "[AgentLB] Second account rate-limited too — the limit looks IP-scoped, not per-account" +
            (sx?.useOn429()
              ? ""
              : ' (sx.org mode "429" would retry from a fresh egress IP)'),
        );
      }

      // sx fresh-IP retry (still the same account) takes precedence over waiting.
      // Bounded by retryCount like the inline-wait path below, so a persistently
      // 429ing upstream can't loop forever through sx.
      if (switchingToSx && retryCount < maxRetries) {
        console.log(
          `[AgentLB] 429 on "${account.name}" — retrying via sx.org (fresh egress IP)`,
        );
        if (clientGone(res)) {
          ctx.abandoned = true;
          return;
        }
        return forwardRequest(
          req,
          res,
          body,
          accountManager,
          upstream,
          retryCount + 1,
          hooks,
          reqId,
          ctx,
          logDir,
          sx,
          nextUseSx,
        );
      }

      // A request-scoped 429 goes back to the client now. The hop above (and
      // the sx retry, for the IP-scoped case that might present the same way)
      // has had its chance; a second account saying the same thing about the
      // same request is the answer, and waiting a fabricated 60s to hear it a
      // third time is the other half of #288. With no sibling to hop to, one
      // short retry covers a momentary blip, and then it is the client's turn.
      if (requestScoped) {
        if (
          !ctx.rateLimitHopped &&
          !ctx.requestScopedRetried &&
          retryCount < maxRetries
        ) {
          ctx.requestScopedRetried = true;
          console.log(
            `[AgentLB] 429 with no rate-limit headers on "${account.name}" — retrying once in 2s${refusal ? ` (${safeLine(refusal)})` : ""}`,
          );
          await waitForRetry(2000, ctx.signal);
          if (clientGone(res)) {
            ctx.abandoned = true;
            return;
          }
          return forwardRequest(
            req,
            res,
            body,
            accountManager,
            upstream,
            retryCount + 1,
            hooks,
            reqId,
            ctx,
            logDir,
            sx,
            nextUseSx,
          );
        }
        ctx.status = 429;
        if (!res.headersSent && !clientGone(res)) {
          // No retry-after: upstream gave none, and inventing one would tell the
          // client to wait for a limit that does not exist. Its own backoff applies.
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              type: "error",
              error: {
                type: "rate_limit_error",
                message:
                  refusal ||
                  "Upstream refused this request (429) without rate-limit headers.",
              },
            }),
          );
        }
        return;
      }

      // Absorb short waits inline on the same account — the client never sees the
      // 429. Bounded by retryCount (maxRetries = account count) so a persistently
      // rate-limited account can't loop forever tying up the connection.
      if (
        retryAfter <= RATE_LIMIT_ABSORB_MAX_SECONDS &&
        retryCount < maxRetries
      ) {
        console.log(
          `[AgentLB] Rate-limit 429 on "${account.name}" — waiting ${retryAfter}s, retrying same account (no switch)`,
        );
        await waitForRetry(retryAfter * 1000, ctx.signal);
        if (clientGone(res)) {
          ctx.abandoned = true;
          return;
        }
        return forwardRequest(
          req,
          res,
          body,
          accountManager,
          upstream,
          retryCount + 1,
          hooks,
          reqId,
          ctx,
          logDir,
          sx,
          nextUseSx,
        );
      }

      // Longer retry-after (or retries exhausted): don't hold the connection and
      // don't rotate — surface the 429 with retry-after so the client backs off.
      // The pause above keeps other requests off this account meanwhile.
      console.log(
        `[AgentLB] Rate-limit 429 on "${account.name}" — retry-after ${retryAfter}s over inline cap; returning 429 to client (no switch)`,
      );
      ctx.status = 429;
      if (!res.headersSent && !clientGone(res)) {
        res.writeHead(429, {
          "Content-Type": "application/json",
          "retry-after": String(retryAfter),
        });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "rate_limit_error",
              message: `Rate limited; retry in ${retryAfter}s.`,
            },
          }),
        );
      }
      return;
    }

    // A 401 means the credential we injected was rejected. For an OAuth account
    // that usually means the access token was revoked BEFORE its clock expiry —
    // something else refreshed the same token family, so upstream reports it
    // revoked while it still looks fresh locally. ensureTokenFresh's expiry
    // check cannot see that (it only compares the clock), so the account would
    // otherwise keep serving a dead token until the token aged out, and every
    // request in between would surface a 401 to the client with no recovery.
    // Force one refresh and retry. If the refresh is itself rejected the refresh
    // token is dead too: ensureTokenFresh marks the account errored, and the
    // retry's status check rotates to another account. Bounded to one re-auth
    // per account per request, so a genuinely dead credential surfaces the 401
    // instead of looping.
    // Upstream 5xx — 529 "Overloaded" above all (#156). This is the provider
    // saying it cannot serve right now, not anything about this account'"'"'s quota,
    // so surfacing it to the client turns a provider-side transient into a
    // client-visible failure — and Claude Code'"'"'s own retry loop then re-piles the
    // same load onto the same account.
    //
    // One hop, on the same budget and for the same reason as the 429 path above:
    // if a second account is overloaded too, it is the provider that is
    // overloaded, not the account, and walking the fleet would just spend every
    // account'"'"'s cache discovering that. After the hop the response goes to the
    // client as it does today, with its own retry-after intact.
    const hasRemaining5xxChain = Boolean(
      Array.isArray(ctx.effectivePolicy?.failoverChain) &&
      ctx.effectivePolicy.failoverChain.length > 0 &&
      (ctx.visitedFailoverHops?.size || 0) < Math.min(ctx.effectivePolicy.failoverChain.length, MAX_FAILOVER_HOPS),
    );
    if (
      upstreamRes.status >= 500 &&
      !res.headersSent &&
      (!ctx.serverErrorHopped || hasRemaining5xxChain) &&
      retryCount < maxRetries + MAX_FAILOVER_HOPS
    ) {
      // Same exclusion as the 429 hop, and the same cursor-preserving pick.
      const excludeFor5xx = new Set([...ctx.tried, ...(ctx.rolledOff || []), account.index]);
      const has5xxChain = Array.isArray(ctx.effectivePolicy?.failoverChain) && ctx.effectivePolicy.failoverChain.length > 0;
      let alt = !ctx.serverErrorHopped
        ? accountManager.pickAlternate(
            excludeFor5xx,
            ctx.requestedModel || ctx.model,
            ctx.advisorModel,
            ctx.provider,
            ctx.effectivePolicy || null,
          )
        : null;
      if (alt && has5xxChain && providerOf(alt) !== ctx.provider) {
        alt = null;
      }
      if (!alt && Array.isArray(ctx.effectivePolicy?.failoverChain) && ctx.effectivePolicy.failoverChain.length > 0) {
        const hopRes = resolveFailoverChainHop({
          chain: ctx.effectivePolicy.failoverChain,
          accountManager,
          policy: ctx.effectivePolicy,
          exclude: excludeFor5xx,
          model: ctx.requestedModel || ctx.model,
          visitedHops: (ctx.visitedFailoverHops ??= new Set()),
          blockedModels: Array.isArray(ctx.blockedModels) ? ctx.blockedModels : [],
        });
        if (hopRes.matched && !hopRes.agyHop && hopRes.account) {
          ctx.visitedFailoverHops.add(hopRes.hopIndex);
          ctx.pendingFailoverHop = {
            hopIndex: hopRes.hopIndex,
            target: hopRes.target,
            targetModel: hopRes.targetModel,
            hopName: hopRes.hopName,
          };
          alt = hopRes.account;
        }
      }
      if (alt && !accountManager.isPaused(alt.index)) {
        bodyHandedOff = true;
        await upstreamRes.body?.cancel();
        recordAttemptHop(ctx, {
          account,
          status: upstreamRes.status,
          reason: "upstream-5xx",
          startedAt: attemptStart,
        });
        ctx.serverErrorHopped = true;
        ctx.hopTo = alt.index;
        ctx.tried.add(account.index);
        console.log(
          `[AgentLB] Upstream ${upstreamRes.status} on "${account.name}" — failing over once to "${alt.name}"`,
        );
        if (clientGone(res)) {
          ctx.abandoned = true;
          return;
        }
        return forwardRequest(
          req,
          res,
          body,
          accountManager,
          upstream,
          retryCount + 1,
          hooks,
          reqId,
          ctx,
          logDir,
          sx,
          route,
        );
      }
    }

    // A pending Anthropic identity check is reported as a 400, although the
    // prompt is valid. Claude Code's automatic compaction surfaces that 400 as
    // "Prompt is too long" and cannot recover, even when another configured
    // account is healthy. Inspect the small non-streaming error response before
    // committing headers; if it names the identity-verification gate, cool down
    // this OAuth account and retry the same body on the next eligible one.
    // Other 400s remain byte-for-byte passthrough and are never rotated.
    let bufferedResponseBody = null;
    if (
      upstreamRes.status === 400 &&
      account.type === "oauth" &&
      upstreamRes.body
    ) {
      const contentType = upstreamRes.headers.get("content-type") || "";
      if (!contentType.includes("text/event-stream")) {
        bodyHandedOff = true;
        bufferedResponseBody = await readBodyBuffer(upstreamRes.body);
        if (isOAuthIdentityVerificationRequired(bufferedResponseBody)) {
          const deniedUntil = accountManager.markIdentityVerificationRequired(
            account.index,
          );
          account.lastError = {
            reason: "identity-verification",
            status: 400,
            error:
              "Wymagana weryfikacja tożsamości (400 Identity Verification). Zaloguj się na claude.ai i potwierdź numer telefonu/SMS.",
            timestamp: Date.now(),
          };
          (ctx.identityVerificationRequired ??= new Set()).add(account.name);
          recordAttemptHop(ctx, {
            account,
            status: 400,
            reason: "identity-verification",
            startedAt: attemptStart,
          });
          ctx.tried.add(account.index);
          const cooldown = deniedUntil
            ? ` until ${new Date(deniedUntil).toISOString()}`
            : "";
          console.error(
            `[AgentLB] 400 on "${account.name}"; Anthropic requires identity verification — excluding account${cooldown} and retrying`,
          );
          if (clientGone(res)) {
            ctx.abandoned = true;
            return;
          }
          return forwardRequest(
            req,
            res,
            body,
            accountManager,
            upstream,
            retryCount + 1,
            hooks,
            reqId,
            ctx,
            logDir,
            sx,
            route,
          );
        }
      }
    }

    // A 403 ("Request not allowed") is upstream refusing THIS account outright —
    // not a stale token a refresh could fix, and not anything the client sent.
    // The client never sees the credential we inject, so it cannot act on the
    // rejection; Claude Code reads a 403 as "your session is dead", drops its
    // own login and asks for a re-login over an account problem it has no part
    // in. Skip the account for the rest of this request and fail over. With no
    // account left, the no-account branch reports a proxy error instead.
    if (upstreamRes.status === 403 && !res.headersSent) {
      bodyHandedOff = true;
      const responseBody = await readErrorBody(upstreamRes.body);
      const entitlementDenied =
        account.type === "oauth" &&
        responseBody != null &&
        isOAuthEntitlementDenied(responseBody);
      const deniedUntil = entitlementDenied
        ? accountManager.markEntitlementDenied(account.index)
        : null;
      if (entitlementDenied) {
        account.lastError = {
          reason: "entitlement",
          status: 403,
          error:
            "Odmowa dostępu OAuth (403 Organization Block). Anthropic zablokował użycie tokenów OAuth dla organizacji konta.",
          timestamp: Date.now(),
        };
      } else {
        account.lastError = {
          reason: "forbidden",
          status: 403,
          error: "Upstream odmówił dostępu (HTTP 403 Forbidden).",
          timestamp: Date.now(),
        };
      }
      // A set, not a name: the no-account branch needs to tell "every account was
      // refused" (fail fast, nothing to wait for) from "this one was, others are
      // just out of quota" (still worth holding for a reset).
      (ctx.credentialRejected ??= new Set()).add(account.name);
      if (entitlementDenied)
        (ctx.entitlementDenied ??= new Set()).add(account.name);
      recordAttemptHop(ctx, {
        account,
        status: 403,
        reason: entitlementDenied ? "entitlement" : "forbidden-403",
        startedAt: attemptStart,
      });
      ctx.tried.add(account.index);
      const cooldown = deniedUntil
        ? `; OAuth entitlement cooldown until ${new Date(deniedUntil).toISOString()}`
        : "";
      console.error(
        `[AgentLB] 403 on "${account.name}"; upstream refused the account credential${cooldown}`,
      );
      return forwardRequest(
        req,
        res,
        body,
        accountManager,
        upstream,
        retryCount + 1,
        hooks,
        reqId,
        ctx,
        logDir,
        sx,
        route,
      );
    }

    if (
      upstreamRes.status === 401 &&
      account.type === "oauth" &&
      account.refreshToken &&
      retryCount < maxRetries &&
      !ctx.reauthed.has(account.index)
    ) {
      ctx.reauthed.add(account.index);
      recordAttemptHop(ctx, {
        account,
        status: 401,
        reason: "auth-401",
        startedAt: attemptStart,
      });
      bodyHandedOff = true;
      await upstreamRes.body?.cancel();
      console.log(
        `[AgentLB] 401 on "${account.name}" — token rejected; forcing refresh and retrying`,
      );
      const prevCredential = account.credential;
      await accountManager.ensureTokenFresh(account.index, true);
      const isDeadRefresh = Boolean(
        account._deadRefreshToken &&
          account._deadRefreshToken === account.refreshToken,
      );
      hooks.onRecoveryEvent?.({
        account: account.name,
        provider: providerOf(account),
        source: "token-refresh-401",
        outcome: isDeadRefresh
          ? "dead_refresh_token"
          : account.credential && account.credential !== prevCredential
            ? "recovered"
            : "failed",
        status: 401,
        reason: isDeadRefresh
          ? "invalid_grant"
          : account.credential && account.credential !== prevCredential
            ? "token_refreshed"
            : "refresh_unchanged",
        durationMs: Date.now() - attemptStart,
      });
      if (clientGone(res)) {
        ctx.abandoned = true;
        return;
      }
      return forwardRequest(
        req,
        res,
        body,
        accountManager,
        upstream,
        retryCount + 1,
        hooks,
        reqId,
        ctx,
        logDir,
        sx,
        route,
      );
    }

    // A 401 no refresh cured: an API key upstream rejects, or an OAuth token
    // still rejected after the forced refresh above. It is about the pooled
    // credential, which the client never sees — relaying it makes Claude Code
    // and the IDE extensions drop their OWN login ("run /login") over an
    // account problem they have no part in. Treat it like the 403 above: skip
    // the account for this request and fail over; with none left, the
    // no-account branch reports a proxy error instead of a 401.
    if (
      upstreamRes.status === 401 &&
      !res.headersSent &&
      retryCount < maxRetries
    ) {
      bodyHandedOff = true;
      await upstreamRes.body?.cancel();
      account.lastError = {
        reason: "unauthorized",
        status: 401,
        error:
          "Upstream odrzucił poświadczenie konta (HTTP 401) — sprawdź klucz lub zaloguj konto ponownie.",
        timestamp: Date.now(),
      };
      (ctx.credentialRejected ??= new Set()).add(account.name);
      recordAttemptHop(ctx, {
        account,
        status: 401,
        reason: "auth-401",
        startedAt: attemptStart,
      });
      ctx.tried.add(account.index);
      console.error(
        `[AgentLB] 401 on "${account.name}"; upstream rejected the account credential — failing over`,
      );
      if (clientGone(res)) {
        ctx.abandoned = true;
        return;
      }
      return forwardRequest(
        req,
        res,
        body,
        accountManager,
        upstream,
        retryCount + 1,
        hooks,
        reqId,
        ctx,
        logDir,
        sx,
        route,
      );
    }

    // Log the request head (once) followed by the response headers, streaming
    // to disk from here on.
    logRequestHead();
    getLog()?.write(
      `\n\n=== RESPONSE ${upstreamRes.status} ===\n${formatHeaders(upstreamRes.headers)}`,
    );

    ctx.status = upstreamRes.status;

    // Build response headers (skip hop-by-hop and encoding headers). The
    // connection-specific names are also illegal on an HTTP/2 response — when
    // this runs behind the MITM's h2 server, writeHead would otherwise throw.
    const responseHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (CONNECTION_SPECIFIC_HEADERS.has(key)) continue;
      // Strip content-encoding/content-length since fetch may auto-decompress
      if (key === "content-encoding" || key === "content-length") continue;
      responseHeaders[key] = value;
    }

    let contentType = upstreamRes.headers.get("content-type") || "";
    // chatgpt.com answers a native Codex /responses stream with NO content-type
    // header. Taking that for a plain body buffered the whole SSE (no live
    // output for the client) and skipped usage parsing, so Codex requests were
    // counted but never got tokens or a feed entry. A client that asked for a
    // stream and got a bodied 2xx with no type is a stream.
    if (!contentType && upstreamRes.status < 400 && ctx.clientStream === true) {
      contentType = "text/event-stream";
      responseHeaders["content-type"] = contentType;
    }
    const isStreaming = contentType.includes("text/event-stream");
    if (isStreaming && upstreamRes.body && upstreamRes.status < 400) {
      const onAttemptFirstToken = () => {
        recordAttemptLatency();
        ctx.onFirstToken?.();
      };
      upstreamRes = {
        status: upstreamRes.status,
        headers: upstreamRes.headers,
        body: observeTokenStream(upstreamRes.body, onAttemptFirstToken),
      };
    } else if (!isStreaming && upstreamRes.status < 400) {
      recordAttemptLatency();
      ctx.markTtft?.();
    }

    if (upstreamRes.status < 400) {
      if (ctx.isCodexResponsesToOpenAI || ctx.isCodexResponsesToAnthropic) {
        const clientStreaming = ctx.isClientStreaming !== false;
        responseHeaders["content-type"] = clientStreaming
          ? "text/event-stream; charset=utf-8"
          : "application/json; charset=utf-8";
      } else if (isCrossProvider) {
        responseHeaders["content-type"] = isStreaming
          ? "text/event-stream; charset=utf-8"
          : "application/json; charset=utf-8";
      }
    }

    let attemptCodexFailureRecorded = false;
    const hasCodexFailoverChain =
      Array.isArray(ctx.effectivePolicy?.failoverChain) &&
      ctx.effectivePolicy.failoverChain.length > 0;
    const codexRetryLimit =
      maxRetries + (hasCodexFailoverChain ? MAX_FAILOVER_HOPS : 0);

    const pickCodexFailoverAlternate = () => {
      if (ctx.pinnedIndex != null) return null;
      const exclude = new Set([
        ...ctx.tried,
        ...(ctx.rolledOff || []),
        account.index,
      ]);
      let alt = accountManager.pickAlternate(
        exclude,
        ctx.requestedModel || ctx.model,
        ctx.advisorModel,
        ctx.provider,
        ctx.effectivePolicy || null,
      );
      if (alt && hasCodexFailoverChain && providerOf(alt) !== ctx.provider) {
        alt = null;
      }
      if (alt && accountManager.isPaused(alt.index)) {
        alt = null;
      }
      if (!alt && hasCodexFailoverChain) {
        const hopRes = resolveFailoverChainHop({
          chain: ctx.effectivePolicy.failoverChain,
          accountManager,
          policy: ctx.effectivePolicy,
          exclude,
          model: ctx.requestedModel || ctx.model,
          visitedHops: (ctx.visitedFailoverHops ??= new Set()),
          blockedModels: Array.isArray(ctx.blockedModels)
            ? ctx.blockedModels
            : [],
        });
        if (
          hopRes.matched &&
          !hopRes.agyHop &&
          hopRes.account &&
          !accountManager.isPaused(hopRes.account.index)
        ) {
          ctx.visitedFailoverHops.add(hopRes.hopIndex);
          ctx.pendingFailoverHop = {
            hopIndex: hopRes.hopIndex,
            target: hopRes.target,
            targetModel: hopRes.targetModel,
            hopName: hopRes.hopName,
          };
          alt = hopRes.account;
        }
      }
      return alt || null;
    };

    // Codex can report a spent quota INSIDE a 200 stream (response.failed with
    // usage_limit_reached) instead of answering 429. Once headers are written
    // the request cannot move, so look at how the stream begins first: on a
    // spent account hold it and retry elsewhere, exactly as the 429 path does;
    // otherwise replay the stream untouched.
    if (
      isCodexAccount &&
      upstreamRes.status === 200 &&
      upstreamRes.body &&
      (isStreaming ||
        ctx.isCodexResponsesToOpenAI ||
        ctx.isCodexResponsesToAnthropic)
    ) {
      const codexPeekWaitMs =
        Number.isFinite(Number(hooks.codexSsePeekWaitMs)) && Number(hooks.codexSsePeekWaitMs) >= 0
          ? Number(hooks.codexSsePeekWaitMs)
          : 10000;
      const peeked = await peekSseHead(upstreamRes.body, {
        waitMs: codexPeekWaitMs,
      }).catch(() => null);
      if (peeked) {
        const modelCapacity = codexModelCapacity(peeked.head);
        const streamLimit = codexStreamLimit(peeked.head);
        const streamFailure = (!modelCapacity && !streamLimit)
          ? codexStreamFailure(peeked.head)
          : null;
        if ((modelCapacity || streamLimit) && retryCount < maxRetries) {
          let steppedDown = false;
          let fallbackAlt = null;
          if (!streamLimit) {
            const currentModel = rewrittenModel || parseRequestModel(sendBody);
            const fallback = nextLowerCapacityModel(currentModel);
            const fallbackAllowed =
              Boolean(fallback) &&
              substitutionAllowed(
                ctx.fallbackPolicy,
                ctx.requestedModel || currentModel,
                servingProvider,
                fallback,
                { accountModelMap: null },
              );
            if (fallbackAllowed) {
              hooks.codexCapacityCooldown?.record(currentModel);
              ctx.capacityFallbackModel = fallback;
              ctx.hopTo = account.index;
              steppedDown = true;
              console.log(
                `[AgentLB] Codex model capacity on "${account.name}" (${safeLine(currentModel)}) — retrying with ${fallback}`,
              );
            } else {
              fallbackAlt = pickCodexFailoverAlternate();
              if (fallbackAlt) ctx.hopTo = fallbackAlt.index;
            }
          }
          if (streamLimit || steppedDown || fallbackAlt) {
            bodyHandedOff = true;
            await peeked.body.cancel().catch(() => {});
            if (streamLimit) {
              const hold = Math.min(Math.max(streamLimit.resetSeconds || 3600, 1), 3600);
              console.log(
                `[AgentLB] Codex usage limit reached on "${account.name}" (in stream) — holding ${hold}s and switching account`,
              );
              accountManager.markRateLimited(account.index, hold);
              account.lastError = {
                reason: "usage-limit",
                status: 429,
                error: streamLimit.message,
                timestamp: Date.now(),
              };
            }
            recordAttemptHop(ctx, {
              account,
              status: streamLimit ? 429 : 503,
              reason: streamLimit ? "rate-limit-429" : "capacity-fallback",
              startedAt: attemptStart,
            });
            if (!steppedDown) ctx.tried.add(account.index);
            getLog()?.end();
            if (clientGone(res)) {
              ctx.abandoned = true;
              return;
            }
            return forwardRequest(
              req,
              res,
              body,
              accountManager,
              upstream,
              retryCount + 1,
              hooks,
              reqId,
              ctx,
              logDir,
              sx,
              route,
            );
          }
        }
        if (streamFailure) {
          attemptCodexFailed = true;
          attemptCodexFailureRecorded = true;
          if (streamFailure.isRateLimit) {
            const hold = Math.min(Math.max(streamFailure.resetSeconds || 60, 1), 300);
            accountManager.markRateLimited(account.index, hold);
            account.lastError = {
              reason: "rate-limit",
              status: 429,
              error: streamFailure.message,
              timestamp: Date.now(),
            };
          } else {
            accountManager.recordCircuitFailure?.(account, ctx.model, {
              status: streamFailure.isOverloaded ? 503 : 502,
              sseErrorType: streamFailure.code || "server_error",
              provider: "codex",
            });
          }
          if (retryCount < codexRetryLimit) {
            const alt = pickCodexFailoverAlternate();
            if (alt) {
              bodyHandedOff = true;
              await peeked.body.cancel().catch(() => {});
              recordAttemptHop(ctx, {
                account,
                status: streamFailure.isRateLimit ? 429 : streamFailure.isOverloaded ? 503 : 502,
                reason: streamFailure.isRateLimit
                  ? "rate-limit-429"
                  : streamFailure.isOverloaded
                    ? "codex-overloaded"
                    : "codex-stream-error",
                startedAt: attemptStart,
              });
              ctx.tried.add(account.index);
              ctx.hopTo = alt.index;
              console.log(
                `[AgentLB] Codex stream failure on "${account.name}" (${safeLine(streamFailure.code)}) — failing over to "${alt.name}"`,
              );
              getLog()?.end();
              if (clientGone(res)) {
                ctx.abandoned = true;
                return;
              }
              return forwardRequest(
                req,
                res,
                body,
                accountManager,
                upstream,
                retryCount + 1,
                hooks,
                reqId,
                ctx,
                logDir,
                sx,
                route,
              );
            }
            if (streamFailure.isOverloaded) {
              const currentModel = rewrittenModel || parseRequestModel(sendBody);
              const fallback = nextLowerCapacityModel(currentModel);
              const fallbackAllowed =
                Boolean(fallback) &&
                substitutionAllowed(
                  ctx.fallbackPolicy,
                  ctx.requestedModel || currentModel,
                  servingProvider,
                  fallback,
                  { accountModelMap: null },
                );
              if (fallbackAllowed) {
                bodyHandedOff = true;
                await peeked.body.cancel().catch(() => {});
                hooks.codexCapacityCooldown?.record(currentModel);
                ctx.capacityFallbackModel = fallback;
                ctx.hopTo = account.index;
                recordAttemptHop(ctx, {
                  account,
                  status: 503,
                  reason: "capacity-fallback",
                  startedAt: attemptStart,
                });
                console.log(
                  `[AgentLB] Codex overloaded on "${account.name}" (${safeLine(streamFailure.code)}) — retrying with ${fallback}`,
                );
                getLog()?.end();
                if (clientGone(res)) {
                  ctx.abandoned = true;
                  return;
                }
                return forwardRequest(
                  req,
                  res,
                  body,
                  accountManager,
                  upstream,
                  retryCount + 1,
                  hooks,
                  reqId,
                  ctx,
                  logDir,
                  sx,
                  route,
                );
              }
            }
          }
        }
        upstreamRes = {
          status: upstreamRes.status,
          headers: upstreamRes.headers,
          body: peeked.body,
        };
      }
    }

    // Anthropic can also report an overloaded_error or api_error at the head of
    // a 200 SSE stream before any content arrives. Peek the first event (stops
    // immediately on message_start for healthy streams) and fail over before
    // writing headers if upstream failed immediately.
    if (
      !isCodexAccount &&
      providerOf(account) === "anthropic" &&
      upstreamRes.status === 200 &&
      isStreaming &&
      upstreamRes.body
    ) {
      const peeked = await peekSseHead(upstreamRes.body).catch(() => null);
      if (peeked) {
        const anthFailure = anthropicStreamFailure(peeked.head);
        if (anthFailure) {
          attemptCodexFailed = true;
          accountManager.recordCircuitFailure?.(account, ctx.model, {
            status: anthFailure.isOverloaded ? 529 : 502,
            sseErrorType: anthFailure.type || "server_error",
            provider: "anthropic",
          });
          if (retryCount < codexRetryLimit) {
            const alt = pickCodexFailoverAlternate();
            if (alt) {
              bodyHandedOff = true;
              await peeked.body.cancel().catch(() => {});
              recordAttemptHop(ctx, {
                account,
                status: anthFailure.isOverloaded ? 529 : 502,
                reason: anthFailure.isOverloaded
                  ? "anthropic-overloaded"
                  : "anthropic-stream-error",
                startedAt: attemptStart,
              });
              ctx.tried.add(account.index);
              ctx.hopTo = alt.index;
              console.log(
                `[AgentLB] Anthropic stream failure on "${account.name}" (${safeLine(anthFailure.type)}) — failing over to "${alt.name}"`,
              );
              getLog()?.end();
              if (clientGone(res)) {
                ctx.abandoned = true;
                return;
              }
              return forwardRequest(
                req,
                res,
                body,
                accountManager,
                upstream,
                retryCount + 1,
                hooks,
                reqId,
                ctx,
                logDir,
                sx,
                route,
              );
            }
          }
        }
        upstreamRes = {
          status: upstreamRes.status,
          headers: upstreamRes.headers,
          body: peeked.body,
        };
      }
    }

    // Non-streaming Codex translation. Upstream always streams (Codex has no
    // other mode), so the answer is buffered and translated whole — which is
    // what lets a failure it reported INSIDE its 200 stream (response.failed,
    // an error event, a stream cut off) reach the client as an error status.
    // Once the 200 is written that is impossible: the client used to get a
    // 200 with an empty answer and no sign anything went wrong.
    if (
      upstreamRes.status < 400 &&
      upstreamRes.body &&
      ctx.isClientStreaming === false &&
      (ctx.isCodexResponsesToOpenAI || ctx.isCodexResponsesToAnthropic)
    ) {
      const toAnthropic = !!ctx.isCodexResponsesToAnthropic;
      let buf = bufferedResponseBody;
      if (buf == null) {
        bodyHandedOff = true;
        buf = await collectIdleBody(upstreamRes.body);
      }
      const l = getLog();
      const failure = codexResponseFailure(buf);
      let status = 200;
      let finalBuf;
      if (failure) {
        attemptCodexFailed = true;
        if (
          /model is at capacity/i.test(String(failure.message || "")) &&
          hooks.codexCapacityCooldown
        ) {
          const failedModel = ctx.activeAttemptModel || ctx.model;
          const fb = hooks.codexCapacityCooldown.record(failedModel);
          if (fb) {
            console.log(
              `[AgentLB] Codex model "${safeLine(failedModel)}" hit capacity on "${account.name}" — caching fallback "${safeLine(fb)}"`,
            );
          }
        }
        if (failure.status === 429 || failure.status >= 500) {
          const isUsageLimit = /usage_limit/i.test(String(failure.code || ""));
          if (!attemptCodexFailureRecorded) {
            attemptCodexFailureRecorded = true;
            if (failure.status === 429) {
              const hold = isUsageLimit ? 3600 : 60;
              accountManager.markRateLimited(account.index, hold);
              account.lastError = {
                reason: isUsageLimit ? "usage-limit" : "rate-limit",
                status: 429,
                error: failure.message,
                timestamp: Date.now(),
              };
            } else {
              accountManager.recordCircuitFailure?.(account, ctx.model, {
                status: failure.status,
                sseErrorType: failure.code || "server_error",
                provider: "codex",
              });
            }
          }
          if (!res.headersSent && retryCount < codexRetryLimit) {
            const alt = pickCodexFailoverAlternate();
            if (alt) {
              recordAttemptHop(ctx, {
                account,
                status: failure.status,
                reason:
                  failure.status === 429
                    ? "rate-limit-429"
                    : /overloaded/i.test(String(failure.code || ""))
                      ? "codex-overloaded"
                      : "codex-stream-error",
                startedAt: attemptStart,
              });
              ctx.tried.add(account.index);
              ctx.hopTo = alt.index;
              console.log(
                `[AgentLB] Codex response failed on "${account.name}" (${safeLine(failure.code)}) — failing over to "${alt.name}"`,
              );
              l?.end();
              if (clientGone(res)) {
                ctx.abandoned = true;
                return;
              }
              return forwardRequest(
                req,
                res,
                body,
                accountManager,
                upstream,
                retryCount + 1,
                hooks,
                reqId,
                ctx,
                logDir,
                sx,
                route,
              );
            }
          }
        }
        status = failure.status;
        console.error(
          `[AgentLB] Codex response failed on "${account.name}" (${safeLine(failure.code)}): ${safeLine(failure.message)}`,
        );
        finalBuf = Buffer.from(
          JSON.stringify(
            toAnthropic
              ? {
                  type: "error",
                  error: { type: failure.type, message: failure.message },
                }
              : {
                  error: {
                    message: failure.message,
                    type: failure.type,
                    code: failure.code,
                  },
                },
          ),
          "utf8",
        );
      } else {
        try {
          const openAIObj = translateCodexResponsesToOpenAIResponse(
            buf,
            ctx.originalModel || ctx.model,
          );
          finalBuf = Buffer.from(
            JSON.stringify(
              toAnthropic
                ? translateOpenAIToAnthropicResponse(openAIObj, ctx.model)
                : openAIObj,
            ),
            "utf8",
          );
          extractUsageFromBody(
            finalBuf,
            account.index,
            accountManager,
            ctx.onUsage,
            ctx.sessionId,
            ctx.model,
            ctx.usageDetails,
            ctx.onUsageRecord,
          );
        } catch (e) {
          status = 502;
          console.error(
            `[AgentLB] Codex response translation failed on "${account.name}": ${safeLine(e.message)}`,
          );
          finalBuf = Buffer.from(
            JSON.stringify(
              toAnthropic
                ? {
                    type: "error",
                    error: {
                      type: "api_error",
                      message: "Could not translate the upstream response",
                    },
                  }
                : {
                    error: {
                      message: "Could not translate the upstream response",
                      type: "api_error",
                      code: "translation_failed",
                    },
                  },
            ),
            "utf8",
          );
        }
      }
      ctx.status = status;
      if (status < 400)
        accountManager.confirmStay(
          account,
          restingGen,
          ctx.sessionId,
          ctx.provider,
        );
      if (l) {
        l.body("RESPONSE BODY", finalBuf, "application/json");
        l.end();
      }
      res.writeHead(
        status,
        status < 400
          ? {
              ...responseHeaders,
              "content-type": "application/json; charset=utf-8",
            }
          : { "Content-Type": "application/json" },
      );
      res.end(finalBuf);
      ctx.delivered = answeredStatus(status);
      return;
    }

    res.writeHead(upstreamRes.status, responseHeaders);

    // The catch block's retry is guarded by `!res.headersSent`, so a stay
    // confirmed once the headers are out has no retry behind it.
    if (upstreamRes.status < 400) {
      accountManager.confirmStay(
        account,
        restingGen,
        ctx.sessionId,
        ctx.provider,
      );
    }

    if (!upstreamRes.body) {
      const l = getLog();
      if (l) {
        l.body("RESPONSE BODY", null);
        l.end();
      }
      res.end();
      ctx.delivered = answeredStatus(upstreamRes.status);
      return;
    }

    if (upstreamRes.status >= 400) {
      let buf = bufferedResponseBody;
      if (buf == null) {
        bodyHandedOff = true;
        buf = await collectIdleBody(upstreamRes.body);
      }
      const l = getLog();
      if (l) {
        l.body("RESPONSE BODY", buf, contentType);
        l.end();
      }
      res.end(buf);
      ctx.delivered = answeredStatus(upstreamRes.status);
      return;
    }

    if (ctx.isCodexResponsesToOpenAI) {
      const isClientStreaming = ctx.isClientStreaming !== false;
      if (isClientStreaming) {
        const l = getLog();
        const transform = createCodexResponsesToOpenAITransformStream(
          ctx.originalModel || ctx.model,
          (usage) => {
            const inTok = usage.input_tokens || 0;
            const outTok = usage.output_tokens || 0;
            accountManager.updateUsage(account.index, inTok, outTok);
            ctx.onUsage?.(inTok, outTok);
            ctx.onUsageRecord?.(usage);
            accountManager.recordTokenUsage(
              account.index,
              ctx.sessionId,
              ctx.model,
              usage,
              ctx.usageDetails,
            );
          },
        );
        bodyHandedOff = true;
        await pipeline(
          Readable.from(idleBody(upstreamRes.body)),
          transform,
          res,
        );
        l?.end();
        ctx.delivered = answeredStatus(upstreamRes.status);
        return;
      }
    }

    if (ctx.isCodexResponsesToAnthropic) {
      const isClientStreaming = ctx.isClientStreaming !== false;
      if (isClientStreaming) {
        const l = getLog();
        const codexToOpenAI = createCodexResponsesToOpenAITransformStream(
          ctx.originalModel || ctx.model,
          (usage) => {
            const inTok = usage.input_tokens || 0;
            const outTok = usage.output_tokens || 0;
            accountManager.updateUsage(account.index, inTok, outTok);
            ctx.onUsage?.(inTok, outTok);
            ctx.onUsageRecord?.(usage);
            accountManager.recordTokenUsage(
              account.index,
              ctx.sessionId,
              ctx.model,
              usage,
              ctx.usageDetails,
            );
          },
        );
        const openAIToAnthropic = createOpenAIToAnthropicTransformStream(
          ctx.model,
        );
        bodyHandedOff = true;
        await pipeline(
          Readable.from(idleBody(upstreamRes.body)),
          codexToOpenAI,
          openAIToAnthropic,
          res,
        );
        l?.end();
        ctx.delivered = answeredStatus(upstreamRes.status);
        return;
      }
    }

    if (
      isCrossProvider &&
      requestProvider === "anthropic" &&
      (servingProvider === "codex" || servingProvider === "grok")
    ) {
      if (isStreaming) {
        const l = getLog();
        const transform = createOpenAIToAnthropicTransformStream(ctx.model);
        bodyHandedOff = true;
        await pipeline(
          Readable.from(usageTrackedBody(
            upstreamRes.body, account.index, accountManager, ctx.onUsage,
            ctx.sessionId, ctx.model, ctx.usageDetails, ctx.onUsageRecord,
          )),
          transform,
          res,
        );
        l?.end();
        ctx.delivered = answeredStatus(upstreamRes.status);
        return;
      } else {
        let buf = bufferedResponseBody;
        if (buf == null) {
          bodyHandedOff = true;
          buf = await collectIdleBody(upstreamRes.body);
        }
        let finalBuf = buf;
        try {
          const translated = translateOpenAIToAnthropicResponse(buf, ctx.model);
          finalBuf = Buffer.from(JSON.stringify(translated), "utf8");
          extractUsageFromBody(
            buf,
            account.index,
            accountManager,
            ctx.onUsage,
            ctx.sessionId,
            ctx.model,
            ctx.usageDetails,
            ctx.onUsageRecord,
          );
        } catch (e) {
          console.warn(
            "[Agent-LB] JSON response translation warning:",
            e.message,
          );
        }
        const l = getLog();
        if (l) {
          l.body("RESPONSE BODY", finalBuf, "application/json");
          l.end();
        }
        res.end(finalBuf);
        ctx.delivered = answeredStatus(upstreamRes.status);
        return;
      }
    }

    if (
      isCrossProvider &&
      requestProvider === "codex" &&
      servingProvider === "anthropic"
    ) {
      if (isStreaming) {
        const l = getLog();
        const transform = createAnthropicToOpenAITransformStream(ctx.model);
        bodyHandedOff = true;
        await pipeline(
          Readable.from(usageTrackedBody(
            upstreamRes.body, account.index, accountManager, ctx.onUsage,
            ctx.sessionId, ctx.model, ctx.usageDetails, ctx.onUsageRecord,
          )),
          transform,
          res,
        );
        l?.end();
        ctx.delivered = answeredStatus(upstreamRes.status);
        return;
      } else {
        let buf = bufferedResponseBody;
        if (buf == null) {
          bodyHandedOff = true;
          buf = await collectIdleBody(upstreamRes.body);
        }
        let finalBuf = buf;
        try {
          const translated = translateAnthropicToOpenAIResponse(buf, ctx.model);
          finalBuf = Buffer.from(JSON.stringify(translated), "utf8");
          extractUsageFromBody(
            buf,
            account.index,
            accountManager,
            ctx.onUsage,
            ctx.sessionId,
            ctx.model,
            ctx.usageDetails,
            ctx.onUsageRecord,
          );
        } catch (e) {
          console.warn(
            "[Agent-LB] JSON response translation warning:",
            e.message,
          );
        }
        const l = getLog();
        if (l) {
          l.body("RESPONSE BODY", finalBuf, "application/json");
          l.end();
        }
        res.end(finalBuf);
        ctx.delivered = answeredStatus(upstreamRes.status);
        return;
      }
    }

    if (isStreaming) {
      // Stream each chunk straight to the log as it is relayed — never hold the
      // whole (potentially ~1M-token) SSE body in memory.
      const l = getLog();
      const bw = l
        ? l.bodyWriter("RESPONSE BODY (streamed)", contentType)
        : null;
      try {
        bodyHandedOff = true;
        let midStreamCapacityRecorded = false;
        await streamResponse(
          upstreamRes.body,
          res,
          account.index,
          accountManager,
          bw,
          ctx.onUsage,
          ctx.sessionId,
          ctx.model,
          ctx.usageDetails,
          ctx.onUsageRecord,
          isCodexAccount && hooks.codexCapacityCooldown
            ? (event) => {
                if (midStreamCapacityRecorded) return;
                if (
                  !event.includes("response.failed") &&
                  !event.includes('"error"')
                ) {
                  return;
                }
                const cap = codexModelCapacity(event);
                if (!cap) return;
                midStreamCapacityRecorded = true;
                const failedModel = ctx.activeAttemptModel || ctx.model;
                const fb = hooks.codexCapacityCooldown.record(failedModel);
                if (fb) {
                  console.log(
                    `[AgentLB] Codex model "${safeLine(failedModel)}" hit capacity mid-stream on "${account.name}" — caching fallback "${safeLine(fb)}" for ${Math.round(hooks.codexCapacityCooldown.ttlMs / 1000)}s`,
                  );
                }
              }
            : null,
        );
        // Reached only when the stream completed. A stream that dies upstream
        // throws out of streamResponse, so it never marks itself delivered —
        // which is the failure the token counters cannot see, since a stream
        // that emitted message_start has already recorded a usage report.
        if (clientGone(res)) ctx.abandoned = true;
        else ctx.delivered = answeredStatus(upstreamRes.status);
      } finally {
        // Also on the failure path: without the note a capped body reads as a
        // stream that simply stopped, which is the other thing that happens here.
        bw?.end();
      }
      l?.end();
    } else {
      let buf = bufferedResponseBody;
      if (buf == null) {
        bodyHandedOff = true;
        buf = await collectIdleBody(upstreamRes.body);
      }
      extractUsageFromBody(
        buf,
        account.index,
        accountManager,
        ctx.onUsage,
        ctx.sessionId,
        ctx.model,
        ctx.usageDetails,
        ctx.onUsageRecord,
      );
      const l = getLog();
      if (l) {
        l.body("RESPONSE BODY", buf, contentType);
        l.end();
      }
      res.end(buf);
      ctx.delivered = answeredStatus(upstreamRes.status);
    }
  } catch (err) {
    // Two of the things that can throw here are not upstream errors at all:
    // the client left (the request's signal cancelled a wait or the request
    // itself), and the proxy's own upstream admission gate turned the request
    // away. Both still go through the log block below, so the request-log
    // file is closed on every exit from this catch — they are only classified
    // after it.
    const clientLeft = err?.code === "AGENTLB_CLIENT_GONE";
    const overloaded = err?.code === "AGENTLB_UPSTREAM_OVERLOADED";
    if (clientLeft)
      console.log(
        `[AgentLB] Client disconnected while waiting on "${account.name}" — upstream request cancelled`,
      );
    else if (overloaded)
      console.error(
        `[AgentLB] Upstream admission queue full (${describeConnectError(err)}) — 503 to the client, no account rotation`,
      );
    else
      console.error(
        `[AgentLB] Upstream error (account "${account.name}"):`,
        describeConnectError(err),
      );

    logRequestHead();
    const l = getLog();
    if (l) {
      l.write(`\n\n=== ERROR ===\n${err.stack || err.message}`);
      l.end();
    }

    if (clientLeft) {
      // Observed here, so marked here: neither an answer nor a starvation.
      ctx.abandoned = true;
      ctx.status = 499;
      return;
    }
    if (overloaded) {
      // Local saturation is not an account error: no failover (every account
      // shares the same origin gate, and another attempt only adds load), no
      // sidelining, and the row is not attributed to the account it never
      // reached. A 503 with Retry-After lets the client back off briefly.
      ctx.status = 503;
      ctx.account = "(upstream queue full)";
      if (!res.headersSent && !clientGone(res)) {
        res.writeHead(503, {
          "Content-Type": "application/json",
          "Retry-After": "1",
        });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "overloaded_error",
              message: "Proxy upstream queue is full; retry shortly.",
            },
          }),
        );
      }
      return;
    }

    // Would failing over dial anywhere else? Only an untried account pointing at
    // a different `upstream` makes that true, and it is what decides whether a
    // name-resolution failure is worth retrying elsewhere.
    //
    // "Anywhere else" means an account that could actually serve THIS request:
    // selection gates on routes and the disabled flag, so a different-host
    // account this request can never legally route to gives failover nothing to
    // reach. The check reuses the manager's own eligibility predicate rather
    // than restating route logic — and deliberately not getActiveAccount, which
    // can arm the probe cooldown as a side effect. Hosts are compared by
    // hostname, so a port or path difference does not masquerade as a second
    // host.
    //
    // A pinned request never fails over at all: once the pinned account has
    // been tried, selection returns null and the caller sends the informative
    // pinned-unavailable 429. Counting a pin as "somewhere else to go" keeps a
    // host failure on that path instead of a bare reset.
    //
    // The advisor model is deliberately NOT part of the eligibility check:
    // when no account satisfies both models, getActiveAccount degrades to
    // executor-only routing, so failover reaches every executor-eligible
    // account. Gating on the advisor here would call a reachable healthy host
    // "nowhere to go" and reset a request that selection would have served.
    // The scan is deliberately blind to the probe fallback (a soft-exhausted
    // other-host account it rejects could still be probed) — conservative, and
    // self-healing: probes from other requests refresh the stale quota.
    const hostOf = (u) => {
      try {
        return new URL(u).hostname;
      } catch {
        return u;
      }
    };
    const thisHost = hostOf(account.upstream || upstream);
    const otherHostAvailable =
      ctx.pinnedIndex != null ||
      accountManager.accounts.some(
        (a) =>
          a.index !== account.index &&
          !ctx.tried.has(a.index) &&
          accountAllowsClient(a, clientKeyName) &&
          hostOf(a.upstream || upstream) !== thisHost &&
          accountManager._isAvailable(a, ctx.model),
      );
    const isTransient = isTransientUpstreamError(err, { otherHostAvailable });

    const cbResult = accountManager.recordCircuitFailure?.(account, ctx.model, {
      err,
      code: err?.code,
      isTransient,
      otherHostAvailable,
      provider: providerOf(account),
    });
    if (cbResult?.tripped) {
      const openSec = cbResult.openUntil
        ? Math.max(1, Math.round((cbResult.openUntil - Date.now()) / 1000))
        : 30;
      console.warn(
        `[Agent-LB] Circuit breaker tripped on account "${account.name}" (${cbFamily}, ${cbResult.consecutiveFailures} consecutive errors) — isolated for ${openSec}s`,
      );
    }

    // Transient network errors (including a stale-socket headers/body timeout):
    // close the connection and let the client retry. Failing over to another
    // account would not help (the poisoned fetch pool is process-wide), but the
    // fast failure lets Node evict the dead socket so the retry reconnects
    // cleanly. If headers were already sent (a mid-stream body timeout), destroy
    // is the only option — the client sees a broken response and retries.
    if (isTransient) {
      ctx.proxyClosed = true;
      res.destroy();
      return;
    }

    // Any other thrown error is a transport/stream failure, NOT proof the
    // account's credentials are bad — a bad credential comes back as a 401
    // *response*, never a throw. So don't sideline the account (that would drop
    // a healthy account from rotation until a credential change). Instead skip
    // it for the rest of THIS request only and fail over to another account.
    if (retryCount < maxRetries && !res.headersSent) {
      recordAttemptHop(ctx, {
        account,
        status: 502,
        reason: "transport-error",
        startedAt: attemptStart,
      });
      ctx.tried.add(account.index);
      return forwardRequest(
        req,
        res,
        body,
        accountManager,
        upstream,
        retryCount + 1,
        hooks,
        reqId,
        ctx,
        logDir,
        sx,
        route,
      );
    }
    ctx.status = 502;

    if (!res.headersSent) {
      // Generic on purpose, as relayStream's 502 already is: the described
      // error names the resolved upstream hosts and ports (per-account
      // upstreams included), which is the operator's business — it went to
      // the log above — and not the client's.
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: {
            type: "proxy_error",
            message: "Upstream error; see the proxy log",
          },
        }),
      );
    } else if (!res.writableEnded) {
      // Error after headers were already sent (mid-stream) and it wasn't
      // classified transient: we can't send a status or fail over, and
      // streamResponse deliberately skipped res.end(). Destroy so the client
      // sees a broken response and retries instead of hanging on an open socket.
      ctx.proxyClosed = true;
      res.destroy();
    }
  } finally {
    if (upstreamRes?.body && (!bodyHandedOff || !upstreamRes.body.locked)) {
      upstreamRes.body.cancel().catch(() => {});
    }
    probeLease?.release();
    if (ctx.delivered && ctx.status < 400 && ctx.account === account.name && !attemptCodexFailed) {
      accountManager.clearIdentityVerification(account.index);
      accountManager.recordAccountSuccess(account);
      accountManager.recordCircuitSuccess?.(account, ctx.model);
    }
  }
}

// Meter the upstream wire format before translation. Translated frames can
// omit or estimate usage, so they cannot enforce the client's token limits.
async function* usageTrackedBody(body, accountIndex, accountManager, onUsage, sessionId, model, details, onUsageRecord = null) {
  const decoder = new TextDecoder();
  const merged = {};
  let buffer = "";
  try {
    for await (const chunk of idleBody(body)) {
      buffer += decoder.decode(chunk, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop();
      for (const event of events) parseSSEUsage(event, accountIndex, accountManager, onUsage, merged);
      yield chunk;
    }
    buffer += decoder.decode();
    if (buffer.trim()) parseSSEUsage(buffer, accountIndex, accountManager, onUsage, merged);
  } finally {
    if (Object.keys(merged).length) {
      onUsageRecord?.(merged);
      accountManager.recordTokenUsage(accountIndex, sessionId, model, merged, details);
    }
  }
}

/**
 * Stream an SSE response to the client, parsing usage data along the way.
 */
export async function streamResponse(
  webStream,
  res,
  accountIndex,
  accountManager,
  bodyWriter,
  onUsage = null,
  sessionId = null,
  model = null,
  details = {},
  onUsageRecord = null,
  onSseEvent = null,
) {
  const reader = webStream.getReader();
  // A client that leaves while upstream is silent must not hold the pending
  // read — and with it the upstream socket and its admission permit — until
  // the idle watchdog fires: the clientGone check below runs only after a
  // chunk. Cancelling the reader settles the pending read as done, and the
  // loop exits through the same clientGone break. Optional-chained because
  // tests drive this with a bare Writable.
  const onClose = () => {
    reader.cancel().catch(() => {});
  };
  res.once?.("close", onClose);
  if (clientGone(res)) onClose();
  const idleMs = resolveBodyIdleTimeout();
  const decoder = new TextDecoder();
  let sseBuffer = "";
  let errored = false;
  // The message's usage, merged across its two reports and recorded once below.
  const merged = {};

  try {
    while (true) {
      const { done, value } = await readWithIdleTimeout(reader, idleMs);
      if (done) break;

      // Client disconnected — stop reading from upstream
      if (clientGone(res)) break;

      // Forward chunk immediately
      const ok = res.write(value);

      // Append to the log as it streams (no whole-body buffering)
      if (bodyWriter) {
        bodyWriter.chunk(
          Buffer.isBuffer(value)
            ? value
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength),
        );
      }
      // ...and let the log's disk keep up: a write the file stream had to queue
      // pauses the relay until it drains, so a slow disk bounds memory instead
      // of the stream's buffer absorbing the body. Resolves on error/close too.
      const logPending = bodyWriter?.drain?.();
      if (logPending) await logPending;

      const text = decoder.decode(value, { stream: true });

      // Parse SSE events for usage tracking
      sseBuffer += text;
      // SSE permits LF or CRLF line endings.  Splitting only on LF silently
      // loses usage events from an upstream that emits the RFC's CRLF form.
      const events = sseBuffer.split(/\r?\n\r?\n/);
      sseBuffer = events.pop(); // keep incomplete event

      for (const event of events) {
        parseSSEUsage(event, accountIndex, accountManager, onUsage, merged);
        onSseEvent?.(event);
      }

      // Handle backpressure — also bail out if client disconnects,
      // because 'drain' will never fire on a destroyed socket
      if (!ok) {
        await new Promise((resolve) => {
          // Remove BOTH listeners when either fires: otherwise the un-fired one
          // (usually 'close') stays attached and accumulates one leaked listener
          // per backpressure cycle over a long SSE stream to a slow client.
          const done = () => {
            res.off("drain", done);
            res.off("close", done);
            resolve();
          };
          res.once("drain", done);
          res.once("close", done);
        });
        if (clientGone(res)) break;
      }
    }

    // Flush any pending multi-byte UTF-8 sequence at EOF and parse remaining buffer
    sseBuffer += decoder.decode();
    if (sseBuffer.trim()) {
      parseSSEUsage(sseBuffer, accountIndex, accountManager, onUsage, merged);
      onSseEvent?.(sseBuffer);
    }
  } catch (err) {
    // A mid-stream idle timeout (or any read error) means the upstream went
    // silent after headers. Rethrow to the caller's transient handler, which
    // destroys the client connection so the truncated stream is NOT ended
    // cleanly (a clean res.end() would look like a complete response and
    // suppress the client's retry). reader.cancel() in finally evicts the socket.
    errored = true;
    throw err;
  } finally {
    res.off?.("close", onClose);
    // Record the message once, on every exit path. A stream that died after
    // `message_start` still spent the input it reported, so the merge is written
    // even when no `message_delta` ever arrived. An empty merge is written
    // nowhere rather than written as zeroes: plenty of streams carry no usage at
    // all (a ping and some text deltas, or an upstream error after the headers),
    // and recording those would report an observation that never happened.
    if (Object.keys(merged).length) {
      onUsageRecord?.(merged);
      accountManager.recordTokenUsage(
        accountIndex,
        sessionId,
        model,
        merged,
        details,
      );
    }
    // Cancel upstream reader to stop consuming data nobody needs (and, on the
    // timeout path, to destroy the dead socket so the pool drops it).
    reader.cancel().catch(() => {});
    if (!errored && !res.writableEnded) res.end();
  }
}

// A streaming response reports its usage twice. `message_start` carries the
// input side, including the two cache fields, with an output figure that is only
// a placeholder. `message_delta` then reports figures that are cumulative for
// the whole message, so every field it carries supersedes the earlier one rather
// than adding to it.
//
// The two counters therefore consume the stream differently. `updateUsage` is
// incremental, so it takes each side at the event that settles it: input at
// `message_start`, output at `message_delta`. `merged` instead accumulates the
// message's final figures for a single `recordTokenUsage` once the stream is
// over. One record per message is what makes double counting unrepresentable
// rather than merely avoided.
// SSE/body usage extraction and request body rewrite helpers extracted to src/request-rewrite.js.
// Retry-after and policy denial helpers extracted to src/upstream-errors.js.

registerMitmHandlers({
  createProxyRequestListener,
  relayUpgrade,
  refuseCodexWebSocket,
});
