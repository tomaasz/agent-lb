import { refreshAccessToken, isTokenExpiringSoon, isTokenExpired, formatMoney, tryRecoverAnthropicAccountFromLocalAuth } from './oauth.js';
import { providerOf, DEFAULT_PROVIDER, isGrokAccount, isGrokModel, isSubscriptionAccount } from './provider.js';
import { refreshGrokToken, mintGrokAccessToken, isCursorGrokSession, tryRecoverGrokAccountFromLocalAuth } from './grok-auth.js';
import { hasBackendQuota, isBackendQuotaExhausted } from './backend-quota.js';
import { refreshCodexToken, tryRecoverCodexAccountFromLocalAuth } from './codex-auth.js';
import { parseCodexQuota, parseCodexPlanType } from './codex-quota.js';
import { sameIdentity } from './identity.js';
import { weeklyBucketForModel, modelGlobMatches, modelFamily, gatingUtilization, resolveMaxUsage, WEEKLY_BUCKET_KEYS } from './model.js';
import { SessionTracker } from './session-tracker.js';
import { buildQuotaSummary, quotaTier } from './quota-summary.js';
import { ROLLOVER_MIN_JUMP_MS, remapHeld } from './rollover.js';
import { decideBand, decideSessionBurn, normalizeSessionBurn, decideWeeklyBurn, normalizeWeeklyBurn, pressureOf, pressureRank, assertNever } from './band-decision.js';
import { BurnRateLearner, ConcurrencyLearner, scoreCandidate, ADAPTIVE_DEFAULTS } from './adaptive-distribution.js';
import { safeLine } from './safe-text.js';
import { sanitizeClientHost, sanitizeClientProcess, sanitizeClientPid } from './access-control.js';
import { accountAllowsClient, attachClientGroups, excludeRestrictedAccounts, isAccountRestricted } from './account-access.js';
import { isAutoResetConfigured, resolveResetThreshold, isCodexAccountNearLimit, triggerCodexAutoReset } from './codex-reset.js';
import { stableAccountKey } from './account-id.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { LatencyTracker } from './latency-tracker.js';
import { AccountDrainManager, DEFAULT_AUTO_DRAIN_MARGIN } from './account-drain.js';
import { isAgyModelName } from './agy-models.js';
import { forecastAccountQuota, normalizeQuotaPacingConfig, shouldPaceNewSession } from './quota-forecast.js';
import { rankByokCandidates, resolveFailoverChainHop } from './byok-routing.js';
import {
  distributionMode,
  DEFAULT_SWITCH_THRESHOLD,
  PERSISTED_QUOTA_FIELDS,
  FAMILY_WEEKLY_BUCKETS,
  MAX_SESSIONS_PER_ACCOUNT,
  MAX_RECENT_USAGE_PER_ACCOUNT,
  MAX_MODELS_PER_ACCOUNT,
  MAX_CLIENTS_PER_ACCOUNT,
  MAX_ROUTE_CURSORS,
  MAX_ROLLOVER_LOG_KEYS,
  UNSAFE_OBJECT_KEYS,
  resetHeaderMs,
  resetTimestamp,
  emptyQuota,
  copyBuckets,
  safeMapKey,
  FixedRecentRing,
  addBoundedUsageBucket,
  restoreBoundedUsageMap,
  makeUsageObject,
  copyUsage,
  AccountBurnTracker,
} from './account-usage.js';

// Re-exported for callers that import these helpers and limits from here.
export { isFableModel, parseRequestModel, parseAdvisorModel } from './model.js';
export {
  distributionMode,
  DEFAULT_SWITCH_THRESHOLD,
  MAX_SESSIONS_PER_ACCOUNT,
  MAX_RECENT_USAGE_PER_ACCOUNT,
  MAX_MODELS_PER_ACCOUNT,
  MAX_CLIENTS_PER_ACCOUNT,
  MAX_ROUTE_CURSORS,
  MAX_ROLLOVER_LOG_KEYS,
  OVERFLOW_KEY,
} from './account-usage.js';

// How long a status read reuses the last adaptive diagnostics. adaptiveStats
// is a full selection pass over the fleet, and the TUI polls status once a
// second; the picture cannot change faster than the poll can show it.
const ADAPTIVE_STATS_CACHE_MS = 1000;

// How long after a successful token refresh a forced (post-401) refresh is
// suppressed. Long enough to cover the 401s from requests already in flight
// when the token turned over, short enough that a genuinely bad new token
// recovers on the next request rather than staying stuck.
const FORCED_REFRESH_FLOOR_MS = 10_000;
// An organization-level OAuth policy denial is not repaired by an immediate
// retry. Keep the account out of automatic rotation long enough for other
// members to serve, then re-admit it so an administrator's policy change is
// discovered without a restart.
const ENTITLEMENT_DENIAL_COOLDOWN_SECONDS = 30 * 60;
const IDENTITY_VERIFICATION_COOLDOWN_SECONDS = 30 * 60;

// Codex model-scoped weekly buckets are keyed by slugs taken from response
// header NAMES, so the table needs a ceiling an upstream cannot talk past.
const MAX_CODEX_MODEL_BUCKETS = 32;
// Proactive Codex OAuth token refresh window: refresh ~48h before the 10-day
// access-token cliff so rotating refresh tokens stay alive and any revocation
// is detected well ahead of real traffic.
export const DEFAULT_CODEX_PROACTIVE_REFRESH_MARGIN_MS = 48 * 60 * 60 * 1000;
export const DEFAULT_OAUTH_PROACTIVE_REFRESH_MARGIN_MS = 30 * 60 * 1000;
const LOCAL_AUTH_RECOVERY_THROTTLE_MS = 60_000;

// Quota initialization, bounded usage tracking, and ring buffer extracted to src/account-usage.js.

// Build a fresh in-memory account record from a config/disk account object.
// Shared by the constructor and addAccount() so the field set can never drift
// between startup accounts and runtime-added ones (a divergence here once left
// runtime-added accounts without `inFlight`, hanging every request in admit()).
function makeAccount(acct, index, getClientGroups = null) {
  const account = {
    index,
    // The entry this account was built from. `index` is a position in this list
    // and says nothing about the config list, which drops credential-less
    // entries and is therefore a different shape — see account-pairing.js.
    id: acct.id || null,
    name: acct.name,
    type: acct.type,
    // Which backend this account talks to. Absent means Anthropic, so configs
    // written before providers existed keep working untouched.
    provider: providerOf(acct),
    planType: acct.planType || null,
    routingPolicy: acct.routingPolicy || 'normal',
    allowedClients: acct.allowedClients,
    allowedClientGroups: acct.allowedClientGroups,
    email: acct.email || null,
    // Codex scopes a token to one ChatGPT account via a request header; this is
    // that id. The Anthropic counterpart is `accountUuid`, which is patched
    // into the request body instead.
    accountId: acct.accountId || null,
    accountUuid: acct.accountUuid || null,
    orgUuid: acct.orgUuid || null,
    orgName: acct.orgName || null,
    organizationType: acct.organizationType || null,
    rateLimitTier: acct.rateLimitTier || null,
    seatTier: acct.seatTier || null,
    hasClaudeMax: acct.hasClaudeMax ?? null,
    hasClaudePro: acct.hasClaudePro ?? null,
    priority: acct.priority || 0,
    disabled: acct.disabled || false,
    importFrom: acct.importFrom || null,
    autoResetCredits: acct.autoResetCredits ?? null,

    maxUsage: acct.maxUsage ?? null,
    preset: acct.preset || null,
    oidcClientId: acct.oidcClientId || null,
    oidcIssuer: acct.oidcIssuer || null,
    upstream: acct.upstream || null,
    upstreamLabel: acct.upstreamLabel || null,
    authMode: acct.authMode || null,
    defaultModel: acct.defaultModel || null,
    quotaUrl: acct.quotaUrl || null,
    allowPrivateUpstream: typeof acct.allowPrivateUpstream === 'boolean' ? acct.allowPrivateUpstream : null,
    byokPricing: acct.byokPricing || null,
    modelMap: acct.modelMap || null,
    // Fields to drop from request bodies for this account (third-party upstreams
    // that reject e.g. `context_management`). See server.js stripBodyFields.
    stripRequestFields: acct.stripRequestFields || null,
    models: acct.models || null,
    credential: acct.credential || acct.accessToken || acct.apiKey,
    refreshToken: acct.refreshToken || null,
    expiresAt: acct.expiresAt || null,
    status: 'active',
    // No quota is known at startup, so start probing: the first response for
    // an account reveals its weekly limit and triggers re-evaluation.
    probing: true,
    quota: emptyQuota(),
    usage: null,
    rateLimitedUntil: null,
    throttledAt: null,
    // Organization policy can reject OAuth while the credential itself remains
    // valid. This cross-request cooldown is intentionally ephemeral: unlike
    // quota, it is a live routing observation and is re-learned after restart.
    entitlementDeniedUntil: null,
    // Anthropic can temporarily require an interactive identity check for a
    // particular subscription account. Keep it out of rotation briefly so a
    // second account can serve the request, while periodic re-admission detects
    // when the operator has completed verification.
    identityVerificationUntil: null,
    // Storm control (see admit/release): in-flight upstream requests and the
    // time this account last became the current one (starts a ramp window).
    inFlight: 0,
    rampStartedAt: null,
    // Rate-limit pause (see pauseAccount): a short window during which new
    // requests wait in admit() rather than flooding — set from a 429's
    // retry-after. Distinct from `throttled`/rateLimitedUntil: it does NOT
    // make the account unavailable, so selection never rotates away from it.
    pausedUntil: null,
    // When this account's token was last successfully refreshed. Gates forced
    // (post-401) refreshes so a burst of stale in-flight requests can't rotate
    // the refresh-token family once per request — see ensureTokenFresh.
    _lastRefreshAt: null,
    // The refresh token upstream last rejected as invalid, if it is still the
    // one we hold — see the dead-token guard in ensureTokenFresh.
    _deadRefreshToken: null,
    refreshRejected: false,
    // Short xAI token minted from a Cursor Grok login. Memory only.
    _grokMint: null,
    // The long Cursor login. Saves write this, never the short token.
    _grokSession: null,
    lastSuccess: acct.lastSuccess || null,
    lastError: acct.lastError || null,
    lastTest: acct.lastTest || null,
  };
  if (isCursorGrokSession(account)) {
    account._grokSession = account.refreshToken || account.credential || null;
  }
  // A refresh token the provider already rejected is rejected again after every
  // restart. Remembering that skips the request and the repeated journal line.
  // A different refresh token (a new login) arrives without this flag.
  if (acct.refreshRejected && account.refreshToken) {
    account.refreshRejected = true;
    account._deadRefreshToken = account.refreshToken;
    account.status = 'error';
  }
  account.usage = makeUsageObject(account);
  return attachClientGroups(account, getClientGroups);
}

// Does a declared `models` entry name `model`? The declared side may carry a
// trailing [Nm] context-length suffix (e.g. "deepseek-v4-pro[1m]"); we match it
// against a bare request too. Shared by _accountOwnsModel's two lookups so the
// predicate can't drift.
function modelMatches(declared, model) {
  return declared === model || declared.replace(/\[\d+m\]$/, '') === model;
}

// A representative model for a route's own globs, used to report what that route
// does right now (which accounts may serve it, and which one it would pick).
// Taken from the route object rather than looked up by name, so two routes
// sharing a name are still each described by their own globs.
function sampleModelFor(route) {
  return route.match[0].replace(/\*/g, '') || 'model';
}

export class AccountManager {
  constructor(accounts, switchThreshold = 0.98, { refreshFn = refreshAccessToken, codexRefreshFn = refreshCodexToken, codexLocalRecoveryFn = tryRecoverCodexAccountFromLocalAuth, anthropicLocalRecoveryFn = tryRecoverAnthropicAccountFromLocalAuth, grokLocalRecoveryFn = tryRecoverGrokAccountFromLocalAuth, codexProactiveRefreshMarginMs = null, oauthProactiveRefreshMarginMs = null, grokRefreshFn = refreshGrokToken, grokMintFn = mintGrokAccessToken, throttleProbeFloorMs, familyStaleMs, statusStaleMs, forcedRefreshFloorMs = FORCED_REFRESH_FLOOR_MS, routes, ramp, distributeSessions = false, adaptive, sessionTracker, expiryRouting, crossProviderFallback = false, autoResetCredits = true, codexReset, circuitBreaker, latencyRouting, autoDrainMargin, quotaPacing } = {}) {
    // Cross-provider fallback when all accounts of a primary provider are exhausted
    this.crossProviderFallback = !!crossProviderFallback;
    this.autoResetCredits = autoResetCredits;
    this.codexReset = codexReset;
    this.resetAuditLog = [];
    // How long a just-minted token is trusted against a forced refresh.
    this._forcedRefreshFloorMs = forcedRefreshFloorMs;
    // Injectable for tests (mirrors Prober's probeFn); defaults to the real
    // OAuth token refresh.
    this._refreshFn = refreshFn;
    this._codexRefreshFn = codexRefreshFn;
    this._codexLocalRecoveryFn = codexLocalRecoveryFn;
    this._anthropicLocalRecoveryFn = anthropicLocalRecoveryFn;
    this._grokLocalRecoveryFn = grokLocalRecoveryFn;
    const envRefreshHours = Number(process.env.AGENT_LB_CODEX_REFRESH_MARGIN_HOURS);
    this._codexProactiveRefreshMarginMs =
      codexProactiveRefreshMarginMs != null
        ? Math.max(0, Number(codexProactiveRefreshMarginMs) || 0)
        : (Number.isFinite(envRefreshHours) && envRefreshHours >= 0
            ? envRefreshHours * 3600_000
            : DEFAULT_CODEX_PROACTIVE_REFRESH_MARGIN_MS);
    const envOauthRefreshMins = Number(process.env.AGENT_LB_OAUTH_REFRESH_MARGIN_MINUTES);
    this._oauthProactiveRefreshMarginMs =
      oauthProactiveRefreshMarginMs != null
        ? Math.max(0, Number(oauthProactiveRefreshMarginMs) || 0)
        : (Number.isFinite(envOauthRefreshMins) && envOauthRefreshMins >= 0
            ? envOauthRefreshMins * 60_000
            : DEFAULT_OAUTH_PROACTIVE_REFRESH_MARGIN_MS);
    this._grokRefreshFn = grokRefreshFn;
    this._grokMintFn = grokMintFn;
    this._getClientGroups = null;
    this.accounts = accounts.map((acct, index) => makeAccount(acct, index, this._getClientGroups));
    this.currentIndex = 0;
    // Session awareness (issue #109). The tracker is always on (passive — it just
    // observes the x-claude-code-session-id header for the status readout).
    // `distributeSessions` gates the behavioural change: keep each session on its
    // account for cache reuse, but spread NEW sessions across equal-priority
    // accounts by load instead of funnelling them all onto the current one.
    this.sessionTracker = sessionTracker || new SessionTracker();
    // 'off' | 'even' | 'adaptive'. `distributeSessions` stays a boolean beside
    // it ("is distribution on at all") because the status readout, the TUI
    // header and the remote dashboard all ask only that question.
    this.distributionMode = distributionMode(distributeSessions);
    this.distributeSessions = this.distributionMode !== 'off';
    // Adaptive burn rate and tolerated concurrency are inferred from live
    // traffic. Plan size is authoritative OAuth profile metadata, not a learned
    // estimate. Learners are constructed unconditionally so enabling adaptive
    // mode at runtime can use observations already collected in this process.
    this.adaptiveOpts = { ...ADAPTIVE_DEFAULTS, ...(adaptive || {}) };
    this.burnRateLearner = new BurnRateLearner(this.adaptiveOpts);
    this.concurrencyLearner = new ConcurrencyLearner(this.adaptiveOpts);
    this.clientBurnTracker = new AccountBurnTracker();
    // Phase 7 smart routing engines keyed by stableAccountKey(account).
    this.circuitBreaker = new CircuitBreaker(circuitBreaker || {});
    this.latencyTracker = new LatencyTracker({
      latencyWeight: this.adaptiveOpts.latencyWeight,
      ...(latencyRouting || {}),
    });
    this.accountDrain = new AccountDrainManager({
      autoDrainMargin: autoDrainMargin ?? DEFAULT_AUTO_DRAIN_MARGIN,
      keyOf: stableAccountKey,
    });
    this.quotaPacing = normalizeQuotaPacingConfig(quotaPacing);
    this._activeRoutingPolicy = null;
    // The last adaptiveStats() a status read computed, and when. Time is the
    // only thing that invalidates it (see _adaptiveStatsCached).
    this._adaptiveStatsCache = null;
    // Sessions still being drained after distribution was turned off (see
    // setDistributeSessions). null = not draining; a Set of session ids otherwise.
    this._drainingSessions = null;
    // Ephemeral per-route manual pins (routeName → account index). Not persisted:
    // like the global manual switch (currentIndex) these are runtime overrides that
    // bias selection for a route's models and reset on restart. A pinned account
    // that becomes ineligible is skipped — routing falls back to best-available.
    this.routePins = new Map();
    // Selection cursor per route (routeName → account index; '' when no route
    // matches). A single global cursor reads traffic that alternates between
    // routes as a rotation: the cursor sits on the other route's account, that
    // account fails this model's route check, and selection "switches" away from
    // it. Each such switch arms the ramp below, so steady interleaved traffic
    // holds both accounts at the ramp floor while nothing has failed over.
    this.routeCursors = new Map();
    // One cursor per provider. `currentIndex` is a single slot, and a request
    // only another provider can serve would otherwise drag it across: a Codex
    // request moved it onto a Codex account and the next Anthropic request moved
    // it straight back, flapping the TUI's current-account marker and re-arming
    // storm control on every alternation. A provider partition is the purest
    // form of "barred for THIS request only" — an Anthropic account serves every
    // Anthropic request perfectly well — so it must not move the fleet, exactly
    // as a spent family bucket does not (#276).
    this.providerCursors = new Map();
    this._stateChangeListeners = new Set();
    this.switchThreshold = switchThreshold;
    this.setRoutes(routes);
    // Monotonic across every observation, so a stamp read under one move never
    // matches another. Live before the settings, since turning the knob on
    // takes a reading.
    this._obsGen = 0;
    this.setExpiryRouting(expiryRouting);
    // The rollover mechanism's whole state for the sticky current account: one
    // observation, { idx, windows: name → reset }, of the account traffic was
    // resting on when a request last arrived to find it there. Null while the
    // knob is off: nothing writes one then and none survives the transition.
    this._currentObs = null;
    // Throttle for the held-rollover line, keyed by (account index, WINDOW,
    // reason). Keying by the request bucket would let two windows that share one
    // bucket silence each other; keying by session id is unbounded, since that
    // id is a client-supplied header.
    this._rolloverHeldLogAt = new Map();
    // Storm control: when rotation switches to a fresh account, a burst of
    // in-flight requests (e.g. dozens of agents failing over together) would all
    // hit it at once and instantly throttle it — cascading down the fleet
    // (issue #84). admit() caps concurrent requests to a just-switched account
    // and ramps the cap up over a short window, so the first few reveal whether
    // it's also near-exhausted before the whole herd commits.
    this.ramp = {
      enabled: true,
      startConc: 1,       // concurrent requests allowed at the instant of a switch
      stepConc: 1,        // cap increase per stepMs
      stepMs: 250,        // → +stepConc every 250ms (default ramps ~4 req/s)
      windowMs: 30_000,   // after this, pacing stops entirely (cap = Infinity)
      pollMs: 50,         // how often a waiting request re-checks the cap
      ...ramp,
    };
    // When every account reads as over-quota we would otherwise refuse locally
    // forever (a stale cached utilization is never re-validated because no
    // request is ever sent). Instead, allow one real upstream probe at most this
    // often to refresh the cached quota. See _selectProbe.
    this.probeIntervalMs = 60_000;
    this._nextProbeAt = 0;
    // Minimum time a 429 hold is respected verbatim before a throttled account
    // becomes probe-eligible (see _isProbeable). Long enough to honor a genuine
    // retry-after, short enough that a stale hold cannot pin the fleet.
    this.throttleProbeFloorMs = throttleProbeFloorMs
      ?? (Number(process.env.AGENT_LB_THROTTLE_PROBE_FLOOR_MS) || 60_000);
    // How long a SPENT family (Fable/Sonnet) weekly reading is trusted before it
    // is cleared for revalidation (see _clearExpiredQuotas). Long enough that a
    // genuinely spent bucket costs at most one rejected request per account per
    // window, short enough that a stale reading cannot lock a family out for the
    // rest of the weekly window.
    this.familyStaleMs = familyStaleMs
      ?? (Number(process.env.AGENT_LB_FAMILY_STALE_MS) || 30 * 60_000);
    // Same discipline for the upstream `unified-status`: it is a snapshot of one
    // response, not a subscription, so nothing revalidates it while the account
    // sits idle and acting on an old `rejected` would bar an account whose quota
    // reset hours ago. Past this it is dropped and the local buckets decide.
    this.statusStaleMs = statusStaleMs
      ?? (Number(process.env.AGENT_LB_STATUS_STALE_MS) || 30 * 60_000);
  }

  /**
   * The utilization at which a given quota bucket takes an account out of
   * rotation. One number governed every bucket, which conflates two different
   * risks: 98% of a 5-hour window that refills in two hours is a nuisance, while
   * 98% of a weekly window with six days left means the account is spent for the
   * rest of the week. An operator who wants to rotate off the weekly bucket
   * earlier than the 5-hour one had no way to say so.
   *
   * `switchThreshold` therefore accepts either form:
   *
   *   "switchThreshold": 0.98
   *   "switchThreshold": { "default": 0.98, "unified7d": 0.9 }
   *
   * Bucket keys are the quota field names (unified5h, unified7d, unified7dFable,
   * unified7dSonnet, tokens, requests). Anything unlisted takes `default`, so a
   * bare number behaves exactly as it always has.
   */
  thresholdFor(bucket) {
    const t = this.switchThreshold;
    if (typeof t === 'number') return t;
    if (t && typeof t === 'object') {
      const v = t[bucket] ?? t.default;
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return DEFAULT_SWITCH_THRESHOLD;
  }

  /** The single number that best represents the configured threshold, for the
   * places that show one (status header, TUI settings row). */
  get effectiveThreshold() {
    return this.thresholdFor('default');
  }

  /**
   * A per-account usage cap, or null when that bucket is uncapped.
   *
   * `switchThreshold` is a rotation preference: at that level the fleet PREFERS
   * another account, but the all-exhausted probe path deliberately overrides it,
   * because a threshold decision can rest on a stale reading and refusing
   * forever is worse than one revalidating request. A budget is not that. An
   * operator who says "this account stops at 60% of its weekly" wants zero
   * requests past 60%, so `accounts[].maxUsage` is a separate, harder setting —
   * see capExceeded.
   *
   * Same shapes as switchThreshold, per account:
   *
   *   "maxUsage": 0.6
   *   "maxUsage": { "unified5h": 0.6, "unified7d": 0.6, "unified7dFable": 0.8 }
   *
   * Bucket keys are the quota field names (unified5h, unified7d, unified7dFable,
   * unified7dSonnet, tokens, requests). A bare number caps every bucket; in the
   * map form, a bucket that is neither listed nor covered by `default` is
   * uncapped, so a cap is only ever what was asked for.
   */
  capFor(bucket, account) {
    return resolveMaxUsage(account?.maxUsage, bucket);
  }

  /**
   * The bucket that has reached this account's cap for `model`, or null.
   *
   * The shared buckets (unified5h, unified7d) cap every request; a family bucket
   * caps only the family it meters, so a Fable cap stops Fable and leaves Opus
   * alone. Both apply: a Fable request is capped by whichever binds first.
   */
  capExceeded(account, model = null) {
    if (!account?.maxUsage) return null;
    const q = account.quota;
    // Same reason _isNearQuota does this first: a window that has already reset
    // must not read as capped on a value that no longer applies.
    this._clearExpiredQuotas(account);

    const cap5h = this.capFor('unified5h', account);
    if (cap5h != null && q.unified5h != null && q.unified5h >= cap5h) return 'unified5h';

    // The shared weekly bucket caps every request, family requests included:
    // family spend meters into BOTH its own bucket and the shared one (#175), so
    // a budget written against the shared weekly is one that Fable can overrun
    // if only the governing bucket is checked. This is not _isNearQuota's rule —
    // a threshold gates on the governing bucket alone — but a threshold is a
    // preference and a cap is a total.
    const capWeekly = this.capFor('unified7d', account);
    if (capWeekly != null && q.unified7d != null && q.unified7d >= capWeekly) return 'unified7d';

    // …and on top of it, the family bucket that meters THIS model, when the
    // family has one. A Fable cap stops Fable and leaves Opus alone.
    const familyKey = this._weeklyBucketFor(model);
    if (familyKey !== 'unified7d') {
      const familyCap = this.capFor(familyKey, account);
      const familyVal = q[familyKey];
      if (familyCap != null && familyVal != null && familyVal >= familyCap) return familyKey;
    }

    const tokensCap = this.capFor('tokens', account);
    if (tokensCap != null && q.tokensLimit != null && q.tokensRemaining != null
      && 1 - q.tokensRemaining / q.tokensLimit >= tokensCap) return 'tokens';

    const requestsCap = this.capFor('requests', account);
    if (requestsCap != null && q.requestsLimit != null && q.requestsRemaining != null
      && 1 - q.requestsRemaining / q.requestsLimit >= requestsCap) return 'requests';

    return null;
  }

  /** The family weekly bucket that has reached its cap for `model`, or null.
   * The advisor check needs this narrower form: the shared buckets were already
   * decided for the executor model, and only the advisor's own family is new. */
  _familyCapExceeded(account, model) {
    if (!account?.maxUsage) return null;
    const key = this._weeklyBucketFor(model);
    if (key === 'unified7d') return null;
    const cap = this.capFor(key, account);
    const val = account.quota[key];
    return cap != null && val != null && val >= cap ? key : null;
  }

  /** Start (or restart) the ramp window for an account that just became current,
   * so a failover burst is paced onto it rather than all landing at once. */
  _beginRamp(account) {
    if (account && this.ramp.enabled) account.rampStartedAt = Date.now();
  }

  /**
   * Move the cursor, and only the cursor. A reading is taken where a request
   * finds traffic resting, never where a selection aims it, so no caller of
   * this method owes one. Its only write is `_firstSightOn`'s: it restores a
   * held roll to its own account, and otherwise writes where nothing is lost.
   */
  _setCurrent(account) {
    this.currentIndex = account.index;
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    this._firstSightOn(this._currentObs ??= { idx: null, windows: new Map(), unescaped: null, gen: 0 }, account);
  }

  /**
   * Subscribe to synchronous state-mutation notifications (status cache invalidation,
   * coalesced persistence dirty-marking). Returns an idempotent unsubscribe function.
   */
  onStateChange(listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('onStateChange listener must be a function');
    }
    this._stateChangeListeners.add(listener);
    return () => {
      this._stateChangeListeners.delete(listener);
    };
  }

  _emitStateChange() {
    if (!this._stateChangeListeners?.size) return;
    for (const listener of [...this._stateChangeListeners]) {
      try {
        listener();
      } catch {
        // A failing listener must never break proxy routing or usage accounting.
      }
    }
  }

  _setRouteCursor(key, value) {
    this.routeCursors.delete(key);
    this.routeCursors.set(key, value);
    while (this.routeCursors.size > MAX_ROUTE_CURSORS) {
      const oldestKey = this.routeCursors.keys().next().value;
      this.routeCursors.delete(oldestKey);
    }
  }

  _recordRolloverLog(key, expiresAt, now = Date.now()) {
    if (this._rolloverHeldLogAt.size >= 64) {
      for (const [k, exp] of this._rolloverHeldLogAt) {
        if (exp <= now) this._rolloverHeldLogAt.delete(k);
      }
    }
    this._rolloverHeldLogAt.delete(key);
    this._rolloverHeldLogAt.set(key, expiresAt);
    while (this._rolloverHeldLogAt.size > MAX_ROLLOVER_LOG_KEYS) {
      const oldestKey = this._rolloverHeldLogAt.keys().next().value;
      this._rolloverHeldLogAt.delete(oldestKey);
    }
  }

  /**
   * Make the account at `index` current on an operator's say-so: the TUI's 's'
   * and the /agent-lb/switch endpoint are the same act by two routes.
   */
  setCurrentAccount(index) {
    const account = this.accounts[index];
    if (!account) return false;
    this._setCurrent(account);
    this._emitStateChange();
    return true;
  }

  /** Max concurrent upstream requests allowed to `account` right now. Infinity
   * once the ramp window has elapsed (or ramping is off / never started). */
  _rampCap(account, now = Date.now()) {
    if (!this.ramp.enabled || account.rampStartedAt == null) return Infinity;
    // Clamp to 0: pauseAccount arms rampStartedAt in the FUTURE (pause-end), so a
    // call during the pause would otherwise yield a negative elapsed → negative
    // cap. admit()'s pause branch already guards this, but keep _rampCap sound on
    // its own — a future start simply means "cap is at its floor (startConc)".
    const elapsed = Math.max(0, now - account.rampStartedAt);
    if (elapsed >= this.ramp.windowMs) { account.rampStartedAt = null; return Infinity; }
    return this.ramp.startConc + Math.floor(elapsed / this.ramp.stepMs) * this.ramp.stepConc;
  }

  /**
   * Reserve a concurrency slot on `account` before sending upstream. Waits while
   * the account is in a rate-limit pause (a 429's retry-after window) and while
   * it is over its current ramp cap. Fail-open: returns true once a slot is taken
   * (always eventually — the pause ends and the ramp cap grows), or false if
   * `isAborted()` reports the client went away while waiting. Pair every `true`
   * with a `release(index)`.
   */
  async admit(index, isAborted) {
    const account = this.accounts[index];
    if (!account) return true;
    while (true) {
      if (isAborted?.()) return false;
      const now = Date.now();
      // Rate-limit pause: hold new requests off this account until the window
      // passes instead of flooding it (which would deepen the 429). Not a
      // rotation trigger — the account stays selectable the whole time.
      if (account.pausedUntil && now < account.pausedUntil) {
        await new Promise(r => setTimeout(r, Math.min(account.pausedUntil - now, this.ramp.pollMs * 4)));
        continue;
      }
      const cap = this.ramp.enabled ? this._rampCap(account, now) : Infinity;
      if (account.inFlight < cap) { account.inFlight++; return true; }
      await new Promise(r => setTimeout(r, this.ramp.pollMs));
    }
  }

  /** Release a slot taken by admit(). Safe to call once per successful admit.
   * `successful` must be false when no healthy upstream response was received. */
  release(index, { successful = true } = {}) {
    const account = this.accounts[index];
    if (!account) return;
    // Read before decrementing. A later 429 handler needs the load that was
    // actually refused, and a healthy response teaches success at that load.
    // Measured in the unit the adaptive scorer compares against the cap —
    // active sessions plus requests in flight (_adaptiveLoad) — so what the
    // learner is taught is what the picker asks it about.
    const load = this._adaptiveLoad(account);
    if (successful) this.concurrencyLearner.noteSuccess(index, load);
    if (account.inFlight > 0) account.inFlight--;
    return load;
  }

  /**
   * Pause an account after a rate-limit (non-quota) 429 so concurrent requests
   * wait in admit() instead of piling on. Unlike markRateLimited this does NOT
   * set `throttled`/rateLimitedUntil, so _isAvailable still returns true and
   * selection never rotates away — rotation is reserved for quota exhaustion.
   * When the pause lifts, the held requests are released through a fresh ramp
   * window (storm control) so they trickle out rather than flood. Extends an
   * existing pause rather than shortening it.
   */
  /** True while an account is inside a rate-limit pause (see pauseAccount). The
   * pause deliberately does NOT mark the account throttled, so selection still
   * offers it — a caller choosing a failover target has to ask. */
  isPaused(index, now = Date.now()) {
    const account = this.accounts[index];
    return !!(account?.pausedUntil && now < account.pausedUntil);
  }

  pauseAccount(index, seconds, throttledLoad = null) {
    const account = this.accounts[index];
    if (!account) return;
    // A Retry-After that did not parse arrives as NaN, and Math.max(NaN, x) is
    // NaN: pausedUntil and rampStartedAt would both go NaN, _rampCap would
    // return NaN, and admit() would spin on `inFlight < NaN`. No number, no pause.
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    // Upstream just refused this account at its current concurrency. That is
    // the only direct evidence of how much it actually tolerates, so it is what
    // adaptive distribution's response-speed term learns from. A refused pause
    // (above) is not evidence of anything, so it does not teach the learner.
    this.concurrencyLearner.noteThrottled(index,
      Number.isFinite(throttledLoad) ? throttledLoad : this._adaptiveLoad(account));
    const until = Date.now() + seconds * 1000;
    account.pausedUntil = Math.max(account.pausedUntil || 0, until);
    // Arm the ramp to begin when the pause ends: while paused, admit() holds on
    // the pause branch; once it lifts, _rampCap counts from here and releases the
    // backlog gradually (startConc, then +stepConc per step).
    if (this.ramp.enabled) account.rampStartedAt = account.pausedUntil;
    this._emitStateChange();
  }

  /** Keep an OAuth-policy-denied account out of automatic rotation temporarily.
   * Extend an existing cooldown, never shorten it. Returns the expiry timestamp,
   * or null when the account is missing or the cooldown is disabled. */
  markEntitlementDenied(index, seconds = ENTITLEMENT_DENIAL_COOLDOWN_SECONDS) {
    const account = this.accounts[index];
    if (!account) return null;
    const duration = Number(seconds);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    const until = Date.now() + duration * 1000;
    account.entitlementDeniedUntil = Math.max(account.entitlementDeniedUntil || 0, until);
    this._emitStateChange();
    return account.entitlementDeniedUntil;
  }

  /** True while an account is in its OAuth entitlement cooldown. Expiry is
   * consumed lazily so selection immediately re-admits it without a timer. */
  _entitlementDenied(account, now = Date.now()) {
    if (!account?.entitlementDeniedUntil) return false;
    if (now < account.entitlementDeniedUntil) return true;
    account.entitlementDeniedUntil = null;
    console.log(`[AgentLB] Account "${account.name}" entitlement cooldown expired, marking available`);
    return false;
  }

  /** Public form used by the request path to re-check an account after waiting
   * in storm-control admission. */
  isEntitlementDenied(index, now = Date.now()) {
    return this._entitlementDenied(this.accounts[index], now);
  }

  markIdentityVerificationRequired(index, seconds = IDENTITY_VERIFICATION_COOLDOWN_SECONDS) {
    const account = this.accounts[index];
    if (!account) return null;
    const duration = Number(seconds);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    const until = Date.now() + duration * 1000;
    account.identityVerificationUntil = Math.max(account.identityVerificationUntil || 0, until);
    this._emitStateChange();
    return account.identityVerificationUntil;
  }

  _identityVerificationRequired(account, now = Date.now()) {
    if (!account?.identityVerificationUntil) return false;
    if (now < account.identityVerificationUntil) return true;
    account.identityVerificationUntil = null;
    console.log(`[AgentLB] Account "${account.name}" identity-verification cooldown expired, marking available`);
    return false;
  }

  isIdentityVerificationRequired(index, now = Date.now()) {
    return this._identityVerificationRequired(this.accounts[index], now);
  }

  clearIdentityVerification(index) {
    const account = this.accounts[index];
    if (!account || !account.identityVerificationUntil) return;
    account.identityVerificationUntil = null;
    console.log(`[AgentLB] Account "${account.name}" identity-verification cooldown cleared — back in rotation`);
    this._emitStateChange();
  }

  /** Match an account against an operator/policy identifier (id, stableAccountKey, or name). */
  _accountMatchesAny(account, identifiers) {
    if (!account || !Array.isArray(identifiers) || identifiers.length === 0) return false;
    const key = stableAccountKey(account);
    for (const id of identifiers) {
      if (typeof id !== 'string' || !id) continue;
      if (id === account.id || id === key || id === account.name) return true;
    }
    return false;
  }

  _resolveAccountAndKey(accountOrKey) {
    if (accountOrKey && typeof accountOrKey === 'object') {
      return { account: accountOrKey, key: stableAccountKey(accountOrKey) };
    }
    if (typeof accountOrKey === 'number' && Number.isInteger(accountOrKey)) {
      const account = this.accounts[accountOrKey] || null;
      return { account, key: account ? stableAccountKey(account) : `idx:${accountOrKey}` };
    }
    if (typeof accountOrKey === 'string' && accountOrKey.length > 0) {
      const matched = this.accounts.find(a =>
        a.id === accountOrKey || stableAccountKey(a) === accountOrKey || a.name === accountOrKey);
      return { account: matched || null, key: matched ? stableAccountKey(matched) : accountOrKey };
    }
    return { account: null, key: 'unknown' };
  }

  /** Enable or disable manual soft drain for an account or stable key. */
  setAccountDrain(accountOrKey, draining, opts = {}) {
    const { key } = this._resolveAccountAndKey(accountOrKey);
    const state = this.accountDrain.setManualDrain(key, Boolean(draining), opts);
    this._emitStateChange();
    return state;
  }

  /** Update the pre-quota auto-drain margin in [0, 0.5] (0 disables auto drain). */
  setAutoDrainMargin(margin) {
    const value = this.accountDrain.setAutoDrainMargin(margin);
    this._emitStateChange();
    return value;
  }

  /** Reconfigure the per-(accountKey, modelFamily) circuit breaker at runtime. */
  configureCircuitBreaker(opts) {
    this.circuitBreaker.configure(opts);
    this._emitStateChange();
  }

  /** Reconfigure latency routing parameters and sync adaptiveOpts.latencyWeight. */
  configureLatencyRouting(opts) {
    this.latencyTracker.configure(opts);
    if (opts && typeof opts.latencyWeight === 'number' && Number.isFinite(opts.latencyWeight)) {
      this.adaptiveOpts.latencyWeight = this.latencyTracker.opts.latencyWeight;
    }
    this._emitStateChange();
  }

  /** Record a successful upstream attempt on (account, model) and sync legacy fields. */
  recordCircuitSuccess(account, model = null, now = Date.now()) {
    if (!account) return null;
    const key = stableAccountKey(account);
    const family = modelFamily(model);
    const prev = this.circuitBreaker.inspect(key, family, now);
    const next = this.circuitBreaker.recordSuccess(key, family, now);
    if (next.state === 'closed') {
      account.consecutiveErrors = 0;
      account.circuitBreakerUntil = null;
    }
    if (prev.state !== next.state || prev.consecutiveFailures !== next.consecutiveFailures) {
      this._emitStateChange();
    }
    return next;
  }

  /** Record a classified upstream failure on (account, model) and feed latency error ring if counted. */
  recordCircuitFailure(account, model = null, signal = {}, now = Date.now()) {
    if (!account) return null;
    const key = stableAccountKey(account);
    const family = modelFamily(model);
    const prev = this.circuitBreaker.inspect(key, family, now);
    const result = this.circuitBreaker.recordFailure(key, family, signal, now);
    if (result.tripped || result.counted) {
      this.latencyTracker.observeError(key, family, now);
    }
    if (result.tripped || prev.state !== result.state) {
      this._emitStateChange();
    }
    return result;
  }

  /** Manually reset the circuit breaker for an account (one family or all families). */
  resetCircuitBreaker(accountOrKey, family = null) {
    const { account, key } = this._resolveAccountAndKey(accountOrKey);
    const removed = this.circuitBreaker.reset(key, family);
    if (account && (family === null || family === undefined || family === '*')) {
      account.consecutiveErrors = 0;
      account.circuitBreakerUntil = null;
    }
    this._emitStateChange();
    return removed;
  }

  /**
   * Pure read-only effective quota snapshot at `now`, accounting for expired
   * windows and stale readings without mutating `account.quota` or flags.
   */
  _effectiveQuotaReadOnly(account, now = Date.now()) {
    const q = account.quota || {};
    const expired5h = Boolean(q.unified5h != null && q.unified5hReset && now >= q.unified5hReset);
    const expired7d = Boolean(q.unified7d != null && q.unified7dReset && now >= q.unified7dReset);

    const expiredSonnet = Boolean(q.unified7dSonnet != null && q.unified7dSonnetReset && now >= q.unified7dSonnetReset);
    const staleSonnet = Boolean(
      !expiredSonnet
      && q.unified7dSonnet != null
      && q.unified7dSonnet >= this.thresholdFor('unified7dSonnet')
      && q.unified7dSonnetSeenAt
      && now >= q.unified7dSonnetSeenAt + this.familyStaleMs,
    );

    const expiredFable = Boolean(q.unified7dFable != null && q.unified7dFableReset && now >= q.unified7dFableReset);
    const staleFable = Boolean(
      !expiredFable
      && q.unified7dFable != null
      && q.unified7dFable >= this.thresholdFor('unified7dFable')
      && q.unified7dFableSeenAt
      && now >= q.unified7dFableSeenAt + this.familyStaleMs,
    );

    const statusStale = Boolean(
      q.unifiedStatus != null
      && q.unifiedStatusSeenAt
      && now >= q.unifiedStatusSeenAt + this.statusStaleMs,
    );
    const unifiedStatus = (expired5h || expired7d || statusStale) ? null : q.unifiedStatus;

    let scopedWeekly = null;
    if (q.scopedWeekly && typeof q.scopedWeekly === 'object') {
      scopedWeekly = {};
      for (const [fam, bucket] of Object.entries(q.scopedWeekly)) {
        if (bucket?.resetAt && now >= bucket.resetAt) continue;
        scopedWeekly[fam] = bucket;
      }
    }

    const expiredStd = Boolean(q.resetsAt && now >= new Date(q.resetsAt).getTime());

    return {
      unified5h: expired5h ? null : q.unified5h,
      unified5hReset: expired5h ? null : q.unified5hReset,
      unified7d: expired7d ? null : q.unified7d,
      unified7dReset: expired7d ? null : q.unified7dReset,
      unified7dSonnet: (expiredSonnet || staleSonnet) ? null : q.unified7dSonnet,
      unified7dSonnetReset: (expiredSonnet || staleSonnet) ? null : q.unified7dSonnetReset,
      unified7dFable: (expiredFable || staleFable) ? null : q.unified7dFable,
      unified7dFableReset: (expiredFable || staleFable) ? null : q.unified7dFableReset,
      unifiedStatus,
      scopedWeekly,
      tokensLimit: expiredStd ? null : q.tokensLimit,
      tokensRemaining: expiredStd ? null : q.tokensRemaining,
      requestsLimit: expiredStd ? null : q.requestsLimit,
      requestsRemaining: expiredStd ? null : q.requestsRemaining,
    };
  }

  _scopedWeeklyReadOnly(eq, model) {
    if (!eq.scopedWeekly) return null;
    const family = modelFamily(model);
    return family === 'other' ? null : (eq.scopedWeekly[family] || null);
  }

  _governingWeeklyReadOnly(eq, model) {
    const key = this._weeklyBucketFor(model);
    if (key !== 'unified7d') return gatingUtilization(eq, key);
    const scoped = this._scopedWeeklyReadOnly(eq, model)?.utilization;
    const known = [eq.unified7d, scoped].filter(v => v != null);
    return known.length ? Math.max(...known) : null;
  }

  /**
   * Pure read-only maximum effective quota utilization (0-1) governing `model`
   * at `now`, or `null` when no utilization reading is present. Never mutates state.
   */
  effectiveQuotaUtilizationReadOnly(account, model = null, now = Date.now()) {
    if (!account) return null;
    const eq = this._effectiveQuotaReadOnly(account, now);
    const vals = [];
    if (typeof eq.unified5h === 'number' && Number.isFinite(eq.unified5h)) vals.push(eq.unified5h);
    const weeklyVal = this._governingWeeklyReadOnly(eq, model);
    if (typeof weeklyVal === 'number' && Number.isFinite(weeklyVal)) vals.push(weeklyVal);
    if (eq.tokensLimit != null && eq.tokensLimit > 0 && eq.tokensRemaining != null) {
      vals.push(1 - eq.tokensRemaining / eq.tokensLimit);
    }
    if (eq.requestsLimit != null && eq.requestsLimit > 0 && eq.requestsRemaining != null) {
      vals.push(1 - eq.requestsRemaining / eq.requestsLimit);
    }
    return vals.length > 0 ? Math.max(...vals) : null;
  }

  _capExceededReadOnly(account, model, eq) {
    if (!account?.maxUsage) return null;
    const cap5h = this.capFor('unified5h', account);
    if (cap5h != null && eq.unified5h != null && eq.unified5h >= cap5h) return 'unified5h';

    const capWeekly = this.capFor('unified7d', account);
    if (capWeekly != null && eq.unified7d != null && eq.unified7d >= capWeekly) return 'unified7d';

    const familyKey = this._weeklyBucketFor(model);
    if (familyKey !== 'unified7d') {
      const familyCap = this.capFor(familyKey, account);
      const familyVal = eq[familyKey];
      if (familyCap != null && familyVal != null && familyVal >= familyCap) return familyKey;
    }

    const tokensCap = this.capFor('tokens', account);
    if (tokensCap != null && eq.tokensLimit != null && eq.tokensRemaining != null
      && 1 - eq.tokensRemaining / eq.tokensLimit >= tokensCap) return 'tokens';

    const requestsCap = this.capFor('requests', account);
    if (requestsCap != null && eq.requestsLimit != null && eq.requestsRemaining != null
      && 1 - eq.requestsRemaining / eq.requestsLimit >= requestsCap) return 'requests';

    return null;
  }

  _familyCapExceededReadOnly(account, model, eq) {
    if (!account?.maxUsage) return null;
    const key = this._weeklyBucketFor(model);
    if (key === 'unified7d') return null;
    const cap = this.capFor(key, account);
    const val = eq[key];
    return cap != null && val != null && val >= cap ? key : null;
  }

  _isNearQuotaReadOnly(account, model, eq) {
    if (eq.unified5h != null && eq.unified5h >= this.thresholdFor('unified5h')) return true;
    const weeklyVal = this._governingWeeklyReadOnly(eq, model);
    if (weeklyVal != null && weeklyVal >= this.thresholdFor(this._weeklyBucketFor(model))) return true;
    if (eq.tokensLimit != null && eq.tokensRemaining != null) {
      if (1 - (eq.tokensRemaining / eq.tokensLimit) >= this.thresholdFor('tokens')) return true;
    }
    if (eq.requestsLimit != null && eq.requestsRemaining != null) {
      if (1 - (eq.requestsRemaining / eq.requestsLimit) >= this.thresholdFor('requests')) return true;
    }
    return false;
  }

  _modelWeeklyExhaustedReadOnly(model, eq) {
    const key = this._weeklyBucketFor(model);
    if (key === 'unified7d') return false;
    return eq[key] != null && eq[key] >= this.thresholdFor(key);
  }

  /**
   * 100% pure read-only availability predicate matching `unavailableReason()`
   * without mutating any quota, cooldown, status, or circuit-breaker state.
   */
  inspectUnavailableReadOnly(account, model = null, advisorModel = null, { now = Date.now(), policy = null, exclude = null } = {}) {
    if (!account) return 'error';
    if (exclude?.has(account.index)) return 'excluded';
    if (account.disabled) return 'disabled';

    const eq = this._effectiveQuotaReadOnly(account, now);
    if (this._capExceededReadOnly(account, model, eq)) return 'capped';

    const entitlementActive = Boolean(account.entitlementDeniedUntil && now < account.entitlementDeniedUntil);
    if (entitlementActive || account.lastError?.reason === 'entitlement') return 'entitlement';

    const identityActive = Boolean(account.identityVerificationUntil && now < account.identityVerificationUntil);
    if (identityActive || account.lastError?.reason === 'identity-verification') return 'identity-verification';

    if (account.status === 'auth' || account.lastError?.reason === 'auth') return 'auth';

    const cbCheck = this.circuitBreaker.canServe(stableAccountKey(account), modelFamily(model), now);
    if (!cbCheck.allowed) return cbCheck.reason;
    if (account.circuitBreakerUntil && now < account.circuitBreakerUntil) return 'circuit-breaker';

    if ((account.status === 'throttled' || account.lastError?.reason === 'rate-limit') && account.rateLimitedUntil) {
      if (now < account.rateLimitedUntil) return 'throttled';
    } else if (account.status === 'throttled') {
      return 'throttled';
    }

    if (account.status === 'exhausted') {
      if (!(account.exhaustedUntil && now >= account.exhaustedUntil)) return 'exhausted';
    }

    if (account.status === 'error') return 'error';

    if (this._isNearQuotaReadOnly(account, model, eq)) return 'quota';

    if (eq.unifiedStatus === 'rejected') return 'upstream-rejected';

    if (model && !this._routeAllows(account, model)) return 'route';

    if (Array.isArray(policy?.accountPool) && policy.accountPool.length > 0
      && !this._accountMatchesAny(account, policy.accountPool)) {
      return 'policy-pool';
    }

    if (advisorModel) {
      if (this._familyCapExceededReadOnly(account, advisorModel, eq)) return 'advisor-capped';
      if (this._modelWeeklyExhaustedReadOnly(advisorModel, eq)) return 'advisor-quota';
      if (!this._routeAllows(account, advisorModel)) return 'advisor-route';
    }

    return null;
  }

  /** Read-only check for whether an account is currently draining (manual or pre-quota). */
  _isAccountDraining(account, model = null, now = Date.now()) {
    const threshold = this.thresholdFor(this._weeklyBucketFor(model));
    const utilization = this.effectiveQuotaUtilizationReadOnly(account, model, now);
    return this.accountDrain.isDraining(account, { threshold, utilization, now });
  }

  /**
   * Partition hard-available candidates through soft drain and apply preferredAccounts.
   * Returns `{ pool, antiStarvationFallback, drainingCount, statesByKey }`.
   */
  _applyDrainAndPreferences(candidates, model = null, now = Date.now(), policy = this._activeRoutingPolicy) {
    const threshold = this.thresholdFor(this._weeklyBucketFor(model));
    const part = this.accountDrain.partitionForNewSession(candidates, {
      getUtilization: a => this.effectiveQuotaUtilizationReadOnly(a, model, now),
      getThreshold: () => threshold,
      now,
    });
    let pool = part.pool;
    let pacedCount = 0;
    if (this.quotaPacing?.enabled && pool.length > 1) {
      const unpaced = [];
      for (const a of pool) {
        const eq = this._effectiveQuotaReadOnly(a, now);
        const pacing = shouldPaceNewSession({ quota: eq }, {
          now,
          threshold,
          utilizationThreshold: this.quotaPacing.utilizationThreshold,
          minResetRemainingMs: this.quotaPacing.minResetRemainingMs,
          weeklyUtilizationThreshold: this.quotaPacing.weeklyUtilizationThreshold,
          minWeeklyResetRemainingMs: this.quotaPacing.minWeeklyResetRemainingMs,
        });
        if (pacing.pace) pacedCount += 1;
        else unpaced.push(a);
      }
      if (unpaced.length > 0) pool = unpaced;
    }
    const preferred = policy?.preferredAccounts;
    if (Array.isArray(preferred) && preferred.length > 0 && pool.length > 1) {
      const prefMatches = pool.filter(a => this._accountMatchesAny(a, preferred));
      if (prefMatches.length > 0) pool = prefMatches;
    }
    return { ...part, pool, pacedCount };
  }

  setQuotaPacing(cfg) {
    this.quotaPacing = normalizeQuotaPacingConfig(cfg);
    return { ...this.quotaPacing };
  }

  /**
   * Get the best available account, rotating if the current one is near quota.
   * Returns null if all accounts are exhausted.
   *
   * `advisorModel` is the second model an advisor request carries (Claude Code's
   * advisor tool, nested in tools[] — see parseAdvisorModel): the advisor
   * sub-inference runs on the SAME account and spends that model's family
   * bucket, so the account must be eligible for both models. When no account
   * satisfies both, selection degrades to executor-only routing so the main
   * request keeps flowing (upstream then fails just the advisor call).
   */
  getActiveCount(provider = null) {
    return this.accounts.filter(a => (!provider || providerOf(a) === provider) && this._isAvailable(a)).length;
  }

  getActiveAccount(exclude = null, model = null, advisorModel = null, sessionId = null, provider = DEFAULT_PROVIDER, decision = null, policy = null) {
    exclude = excludeRestrictedAccounts(this.accounts, exclude, policy?.clientKeyName);
    if (isGrokModel(model) && this.accounts.some(a => providerOf(a) === 'grok' && !a.disabled)) {
      provider = 'grok';
    }
    // Selection reads this.currentIndex as "where the fleet is". With more than
    // one provider that is a single slot for several fleets, so a request whose
    // provider does not own it borrows the slot for the walk and hands it back.
    //
    // With one provider — every config that predates #246 — `borrowed` is always
    // false and this is the same code it was.
    const owner = providerOf(this.accounts[this.currentIndex]);
    const borrowed = !!this.accounts.length && owner !== provider;
    const saved = this.currentIndex;
    if (borrowed) {
      const own = this.providerCursors.get(provider);
      if (own != null && this.accounts[own] && providerOf(this.accounts[own]) === provider) this.currentIndex = own;
    }

    let account = null;
    // Scoped rather than threaded through _select/_selectNext/_divertedFor: the
    // whole walk is synchronous, so nothing can interleave and observe it, and
    // the alternative is a provider argument on six private methods that exist
    // to answer a different question.
    this._selectingProvider = provider;
    // Somewhere to record WHY this walk moved, for a caller that has to act on
    // it later. Scoped like the provider above, and for the same reason: the
    // walk is synchronous, so nothing can interleave. It cannot be an instance
    // field the caller reads afterwards — the failover hop runs after an
    // upstream round trip, by which time another request has selected.
    this._selectionDecision = decision;
    const prevPolicy = this._activeRoutingPolicy;
    this._activeRoutingPolicy = policy || null;
    try {
      const allowedProviders = Array.isArray(policy?.allowedProviders) && policy.allowedProviders.length > 0
        ? policy.allowedProviders
        : null;
      const primaryAllowed = !allowedProviders || allowedProviders.includes(provider);
      if (primaryAllowed) {
        account = this._pickActiveAccount(this._excludeOtherProviders(exclude, provider, model), model, advisorModel, sessionId);
      }

      if (!account && !isAgyModelName(model) && !isGrokModel(model) && !decision?.isFallbackAttempt) {
        // 0. Walk per-client ordered Cross-Provider Failover chain (FAIL-31-03).
        if (Array.isArray(policy?.failoverChain) && policy.failoverChain.length > 0) {
          const hopRes = resolveFailoverChainHop({
            chain: policy.failoverChain,
            accountManager: this,
            policy,
            exclude,
            model,
            visitedHops: decision?.visitedHops,
            blockedModels: decision?.blockedModels,
            allowAgyHop: Boolean(decision?.allowAgyHop),
            now: Date.now(),
          });
          if (hopRes.matched) {
            if (decision) {
              decision.visitedHops ??= new Set();
              decision.visitedHops.add(hopRes.hopIndex);
              decision.failoverHop = {
                hopIndex: hopRes.hopIndex,
                target: hopRes.target,
                targetModel: hopRes.targetModel,
                hopName: hopRes.hopName,
              };
              if (hopRes.targetModel) decision.targetModel = hopRes.targetModel;
            }
            if (hopRes.agyHop) {
              if (decision) {
                decision.agyFailoverHop = {
                  hopIndex: hopRes.hopIndex,
                  target: 'agy',
                  targetModel: hopRes.targetModel,
                  hopName: hopRes.hopName,
                };
              }
            } else if (hopRes.account) {
              account = hopRes.account;
              if (decision) {
                decision.fallbackPool = hopRes.hopName || hopRes.target;
                if (hopRes.provider !== provider) {
                  decision.crossProviderFallback = true;
                  decision.originalProvider = provider;
                  decision.fallbackProvider = hopRes.provider;
                }
              }
            }
          }
        }

        // 1. Walk ordered policy.fallbackPools (never crossing AGY, respecting allowedProviders).
        if (!account && !decision?.agyFailoverHop && Array.isArray(policy?.fallbackPools) && policy.fallbackPools.length > 0) {
          for (const pool of policy.fallbackPools) {
            if (!pool || typeof pool !== 'object') continue;
            const poolProvider = pool.provider || provider;
            if (poolProvider === 'agy') continue;
            if (allowedProviders && !allowedProviders.includes(poolProvider)) continue;
            const sameProvider = poolProvider === provider;
            this._activeRoutingPolicy = {
              ...policy,
              accountPool: Array.isArray(pool.accounts) && pool.accounts.length > 0 ? pool.accounts : null,
              preferredAccounts: [],
            };
            this._selectingProvider = poolProvider;
            const poolExclude = this._excludeOtherProviders(exclude, poolProvider, sameProvider ? model : null);
            account = this._pickActiveAccount(
              poolExclude,
              sameProvider ? model : null,
              sameProvider ? advisorModel : null,
              sessionId,
            );
            if (account) {
              if (decision) {
                decision.fallbackPool = pool.name || poolProvider;
                if (!sameProvider) {
                  decision.crossProviderFallback = true;
                  decision.originalProvider = provider;
                  decision.fallbackProvider = poolProvider;
                }
              }
              break;
            }
          }
          this._activeRoutingPolicy = policy || null;
          this._selectingProvider = provider;
        }

        // 2. Legacy cross-provider fallback when no fallbackPool matched.
        if (!account && this.crossProviderFallback) {
          const altProvider = provider === 'anthropic' ? 'codex' : 'anthropic';
          const altAllowed = altProvider !== 'agy' && (!allowedProviders || allowedProviders.includes(altProvider));
          if (altAllowed) {
            const altExclude = this._excludeOtherProviders(exclude, altProvider, null);
            this._activeRoutingPolicy = policy ? { ...policy, accountPool: null, preferredAccounts: [] } : null;
            this._selectingProvider = altProvider;
            account = this._pickActiveAccount(altExclude, null, null, sessionId);
            if (account && decision) {
              decision.crossProviderFallback = true;
              decision.originalProvider = provider;
              decision.fallbackProvider = altProvider;
            }
          }
        }
      }
    } finally {
      this._activeRoutingPolicy = prevPolicy;
      this._selectingProvider = null;
      this._selectionDecision = null;
      // Hand the slot back before anything can observe it moved. Only the
      // provider that owns currentIndex gets to change it.
      if (borrowed) this.currentIndex = saved;
    }

    // Record where this route now sits, whatever path chose it — the steady-state
    // path returns the account the cursor already names and never reaches the
    // rotation code, so recording there alone would leave the cursor unset and
    // the next real failover unpaced.
    if (account) {
      this._setRouteCursor(this._cursorKey(model, advisorModel, provider), account.index);
      this.providerCursors.set(providerOf(account), account.index);
    }
    return account;
  }

  /**
   * The best account this request could hop to, moving NOTHING: no cursor, no
   * observation, no route cursor. For the one-hop failovers in the server, which
   * detour a single request around an account that just refused it. A detour
   * is not a decision about where the fleet rests — but routing it through
   * getActiveAccount made every hop a "Switched to account" the whole fleet
   * then followed, and under a sustained 429 the cursor bounced between two
   * siblings with every request (#286).
   *
   * Same candidate set as a real selection: the request's own exclusions, the
   * provider partition, the expiry band. Returns the account or null.
   */
  pickAlternate(exclude, model = null, advisorModel = null, provider = DEFAULT_PROVIDER, policy = null) {
    exclude = excludeRestrictedAccounts(this.accounts, exclude, policy?.clientKeyName);
    if (isGrokModel(model) && this.accounts.some(a => providerOf(a) === 'grok' && !a.disabled)) {
      provider = 'grok';
    }
    const prevPolicy = this._activeRoutingPolicy;
    this._activeRoutingPolicy = policy || null;
    try {
      return this._pickBestAvailable(this._excludeOtherProviders(exclude, provider, model), model, advisorModel);
    } finally {
      this._activeRoutingPolicy = prevPolicy;
    }
  }

  /**
   * Widen a request's exclude set to every account that belongs to a different
   * provider.
   *
   * A provider partition is absolute — an Anthropic account cannot serve an
   * OpenAI Responses request at all — so it is expressed as exclusion rather
   * than threaded through the rotation logic. Everything downstream already
   * reads `exclude`, so cursors, pinning, session affinity, probing and
   * preemption keep working unchanged, and a config with no Codex accounts
   * produces the identical set it did before.
   *
   * Returns the caller's own set untouched when nothing needs excluding, so
   * the common single-provider case allocates nothing.
   */
  _excludeOtherProviders(exclude, provider, model) {
    // Subscription tokens belong to their provider's protocol. The Grok
    // preset shares the Codex protocol but serves only Grok inference.
    const grokPool = provider === 'grok' || (provider === 'codex' && isGrokModel(model));
    const restrictGrok = model !== undefined && !grokPool;
    const foreign = this.accounts.filter(a =>
      (providerOf(a) !== provider && isSubscriptionAccount(a)) ||
      (restrictGrok && isGrokAccount(a)),
    );
    if (foreign.length === 0) return exclude;
    const combined = new Set(exclude || []);
    for (const account of foreign) combined.add(account.index);
    return combined;
  }

  _pickActiveAccount(exclude, model, advisorModel, sessionId) {
    // Taken before anything in this pass can move the cursor: the quota-reset
    // switch below moves it, and treating its destination as a resting place
    // prices an account the request was only aimed at. Not taken for an account
    // this request has already tried, which is a failed attempt coming back
    // through selection rather than a place the traffic rested.
    this._restOnCurrent(exclude, model);
    // Here rather than inside the session walks, because a pin is maintained
    // whether or not those walks run: `recordSession` is always on. Read only
    // where the walks read it, a session routed while distribution is off would
    // freeze its observation at the last walk and miss the stays in between.
    if (sessionId) {
      this._restOnPin(sessionId, this._weeklyBucketFor(model), exclude, model);
    }
    // Clear expired quotas across all accounts and switch proactively if a
    // session reset made a sooner-expiring account the better choice. This runs
    // on every request so the behaviour holds without the TUI render loop.
    // The empty set marks this call as a request's, since a poll hands none.
    // Allocated fresh: a set handed out once is one a later reader could add to.
    this.refreshExpiredQuotas(model, this.expiryRouting.enabled ? (exclude ?? new Set()) : exclude);
    // Session-affinity distribution (opt-in): keep a session on its pinned
    // account for cache reuse, and route a new session to the least-loaded
    // account. Only when enabled, only for a real session, and only outside a
    // manual route pin (which must still win). Falls through to the normal walk
    // if nothing session-eligible is found (e.g. the whole tier is exhausted).
    if (sessionId && !this._pinnedAccountForModel(model, advisorModel)) {
      if (this.distributeSessions) {
        const acc = this._selectForSession(sessionId, exclude, model, advisorModel);
        if (acc) return acc;
      } else if (this._isDrainingSession(sessionId)) {
        // Distribution was just turned off. Sessions that already existed keep
        // their account so the prompt cache they built there survives; everything
        // else falls through to the normal quota-driven walk below.
        const acc = this._selectDrainingSession(sessionId, exclude, model, advisorModel);
        if (acc) return acc;
      }
    }
    if (advisorModel) {
      const account = this._select(exclude, model, advisorModel, false);
      if (account) return account;
      // Throttled so a busy advisor session doesn't flood the activity log.
      if (Date.now() >= (this._advisorDegradeLogAt || 0)) {
        this._advisorDegradeLogAt = Date.now() + 60_000;
        // The model names come out of the client's request body, so they are
        // stripped before reaching the log (see safe-text.js).
        console.log(`[AgentLB] No account eligible for advisor model "${safeLine(advisorModel, 64)}" — routing by request model only`);
      }
    }
    return this._select(exclude, model, null, true);
  }

  /** The selection walk getActiveAccount runs: manual pin → current account →
   * best-available. `allowProbe` gates the exhausted-fleet probe fallback so the
   * advisor-constrained pass can fail soft (degrade to executor-only) instead of
   * burning the throttled probe slot on the stricter constraint. */
  _select(exclude, model, advisorModel, allowProbe) {
    // A manual per-route pin biases selection for that route's models (independent
    // of the global currentIndex). Honored only while eligible — otherwise we fall
    // through to normal best-available selection so requests keep flowing.
    const pinned = this._pinnedAccountForModel(model, advisorModel);
    if (pinned && this._isAvailable(pinned, model, advisorModel) && !exclude?.has(pinned.index)) return pinned;
    const byokPicked = this._pickByokRanked(exclude, model, advisorModel);
    if (byokPicked) return byokPicked;
    const current = this.accounts[this.currentIndex];
    // `model` scopes availability: an account whose Fable weekly bucket is spent
    // is still fully usable for other models, so it is only excluded when THIS
    // request targets Fable (see _isAvailable).
    // `exclude` is a per-request set of indices already tried this request (e.g.
    // an account that just threw a transport error). It is never a persistent
    // status change — the account stays healthy for the next request.
    // We just learned a probed account's weekly quota — re-evaluate which
    // account is best now that its limit is known.
    if (current && current.requalify) {
      // Consume the flag on the final pass; the advisor-constrained pass leaves
      // it set unless it actually switches, so the requalification isn't lost
      // when that pass comes up empty and selection degrades.
      if (allowProbe) current.requalify = false;
      const next = this._selectNext(exclude, model, advisorModel);
      if (next) { current.requalify = false; return next; }
    }
    if (this._isAvailable(current, model, advisorModel) && !exclude?.has(current.index)) {
      // Rollover preemption (expiry routing): the current account's governing
      // window rolled over, so it is now the freshest and furthest-dated choice.
      // Re-rank rather than stay parked on it until a switch threshold that
      // low-utilization fleets never reach. Every pass reaching here decides the
      // request, the advisor-constrained one included; `allowProbe` gates the
      // exhausted-fleet probe, not which pass is final.
      const rolled = this.expiryRouting.enabled && this.expiryRouting.preempt
        && this._currentRolledOver(current, model);
      if (rolled) {
        const next = this._selectNext(exclude, model, advisorModel);
        // Tell the caller which account this walk deliberately routed away from.
        // A later availability hop (a rate-limit 429, an upstream 5xx) must not
        // undo it: that account was never *tried* upstream, so it is absent from
        // the request's tried set, and the hop would otherwise hand the request
        // straight back to the window the rollover moved it off — inside the
        // same request, and invisibly.
        if (next && next.index !== current.index && this._selectionDecision) {
          (this._selectionDecision.rolledOff ??= new Set()).add(current.index);
        }
        // Both ways of not moving end here: nothing eligible, or the re-rank
        // handing back the account being moved off. Neither refreshes the
        // observation, so the next request compares against the same pre-roll
        // reset and asks again.
        if (!next || next.index === current.index) this._noteHeldRollover(current, model, advisorModel, exclude);
        if (next) return next;
      }
      if (this.expiryRouting.enabled && this._weeklyBurnTarget(current, exclude, model, advisorModel)) {
        const next = this._selectNext(exclude, model, advisorModel);
        if (next) return next;
      }
      const nowSelect = Date.now();
      if (this._isAccountDraining(current, model, nowSelect)) {
        const next = this._selectNext(exclude, model, advisorModel);
        if (next && next.index !== current.index) return next;
      }
      const prefList = this._activeRoutingPolicy?.preferredAccounts;
      if (Array.isArray(prefList) && prefList.length > 0 && !this._accountMatchesAny(current, prefList)) {
        const prefAvailable = this.accounts.some(a =>
          a.index !== current.index
          && !exclude?.has(a.index)
          && this._isAvailable(a, model, advisorModel)
          && !this._isAccountDraining(a, model, nowSelect)
          && this._accountMatchesAny(a, prefList));
        if (prefAvailable) {
          const next = this._selectNext(exclude, model, advisorModel);
          if (next) return next;
        }
      }
      const betterExists = this._preemptedBy(current, model, advisorModel, exclude);
      if (betterExists) return this._selectNext(exclude, model, advisorModel);
      return current;
    }
    // Barred for this request only: keep the family where it was diverted.
    // Barred outright (disabled, throttled, spent): rotate, as before.
    const diverted = this._currentBarredOnlyFor(model, advisorModel, exclude)
      ? this._divertedFor(model, advisorModel, exclude) : null;
    if (diverted) return diverted;
    const next = this._selectNext(exclude, model, advisorModel);
    if (next) return next;
    // No account is under the switch threshold. Before refusing locally, allow a
    // throttled probe so a stale/poisoned cached quota can't pin us in a
    // permanent "all exhausted" state — the probe's real response refreshes the
    // quota (or upstream's own 429 converts soft exhaustion into a hard
    // rate-limit hold). null here means the caller emits the synthetic 429.
    return allowProbe ? this._selectProbe(exclude, model) : null;
  }

  /** Session-affinity selection (opt-in, issue #109). Honor a known session's
   * pin when that account is still eligible and not preempted by a
   * higher-priority one; otherwise route the session to the least-loaded
   * eligible account. Returns null if nothing is eligible, so the caller falls
   * back to the normal quota-driven walk. Does NOT record the pin — that happens
   * on the actual route (recordSession), so retries/failover re-pin naturally. */
  _selectForSession(sessionId, exclude, model, advisorModel) {
    // The pin is per governing bucket, and this request is bound by the
    // EXECUTOR's: one request goes to one account, so the executor's affinity is
    // what binds it and the advisor's model is a constraint on that choice
    // (_isAvailable, below) rather than a second key.
    const bucket = this._weeklyBucketFor(model);
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, bucket);
    // The bucket's own pin first. Failing that, any account the session already
    // sits on for another family: one session stays on one account unless that
    // account cannot serve the request (the README's "pins it there"). Without
    // this, a session's first request of a second family would go to
    // _pickLeastLoaded, which counts the session's own pin as load and pushes
    // the new family onto a sibling — splitting every mixed-model session
    // across two accounts by construction, not only on a real diversion.
    const candidates = [];
    if (pinIdx != null) candidates.push(pinIdx);
    for (const idx of this.sessionTracker.pinnedAccounts(sessionId)) {
      if (!candidates.includes(idx)) candidates.push(idx);
    }
    for (const idx of candidates) {
      const pinned = this.accounts[idx];
      if (!pinned) continue;
      // Skipping writes nothing and destroys nothing, so a window that rolled
      // while this account was out of reach is still there to be found when
      // traffic returns to it.
      if (!this._isAvailable(pinned, model, advisorModel) || exclude?.has(idx)) continue;
      // Rollover preemption (expiry routing): this candidate rolled over its
      // governing window, so staying would burn the week it just gained while
      // sooner-expiring quota goes unspent — the only pressure-driven force on a
      // pin, at one cache miss per pinned session per rollover. Asked of every
      // candidate rather than the bucket's pin alone, since a session sitting on
      // another family's account is just as stuck, and a rollover re-ranks so
      // that pressure picks the destination.
      if (this.expiryRouting.enabled && this.expiryRouting.preempt
          && this._pinRolledOver(sessionId, pinned, model)) {
        const next = this._pickLeastLoaded(exclude, model, advisorModel);
        if (next && next.index !== idx) {
          // A fleet-wide rollover moves every session pinned to that account at
          // once, so the destination gets the same failover burst any other
          // switch would send it — pace it (issue #84).
          this._beginRamp(next);
          console.log(`[AgentLB] Session pin on "${pinned.name}" released — its weekly window rolled over; re-routing to "${next.name}"`);
          return next;
        }
        // The traffic did not move, so the observation is left where it is and
        // the next request asks again.
        this._noteHeldRollover(pinned, model, advisorModel, exclude);
        return pinned;
      }
      // Weekly burn: another account's week is about to expire with quota left,
      // which costs far more than this session's prompt cache. Moves only to an
      // account that qualifies, so it is inert unless one does.
      if (this.expiryRouting.enabled) {
        const burn = this._weeklyBurnTarget(pinned, exclude, model, advisorModel);
        if (burn) {
          this._beginRamp(burn);
          console.log(`[AgentLB] Session pin on "${pinned.name}" released — weekly quota on "${burn.name}" is about to expire; re-routing`);
          return burn;
        }
      }
      // Mirror _select's priority preemption so an operator's priority order
      // still wins over a session's stickiness.
      const betterExists = this.accounts.some(a =>
        this._isAvailable(a, model, advisorModel) && !exclude?.has(a.index) && (a.priority || 0) < (pinned.priority || 0));
      if (!betterExists) return pinned;
    }
    // No pin was usable, so this is a placement. Placing is aiming: it takes no
    // reading, and the next request to find the pin here takes it.
    return this._pickLeastLoaded(exclude, model, advisorModel);
  }

  _pickByokRanked(exclude = null, model = null, advisorModel = null) {
    const mode = this._activeRoutingPolicy?.byokSelection;
    if (mode !== 'cheapest' && mode !== 'fastest') return null;
    const now = Date.now();
    const eligible = this.accounts.filter(
      (a) => !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel),
    );
    if (eligible.length === 0) return null;
    const { pool } = this._applyDrainAndPreferences(eligible, model, now, this._activeRoutingPolicy);
    if (mode === 'fastest') {
      const hasAnySample = pool.some((a) => {
        const s = this.latencyTracker?.accountSummary?.(stableAccountKey(a), now);
        const ewma = s?.ewmaTtftMs ?? s?.ewmaMs;
        return typeof ewma === 'number' && Number.isFinite(ewma) && ewma >= 0;
      });
      if (!hasAnySample) return null;
    }
    const ranked = rankByokCandidates(pool, {
      mode,
      model,
      latencyTracker: this.latencyTracker,
      now,
    });
    return ranked[0] || null;
  }

  /** Where a new session goes, per the configured distribution mode. Adaptive
   * scores the tier by remaining credit and congestion; even (the original)
   * spreads by active-session count. */
  _pickLeastLoaded(exclude = null, model = null, advisorModel = null) {
    const byokPicked = this._pickByokRanked(exclude, model, advisorModel);
    if (byokPicked) return byokPicked;
    if (this.distributionMode === 'adaptive') {
      const picked = this._pickAdaptive(exclude, model, advisorModel);
      // Adaptive can legitimately score every candidate at zero — the whole
      // tier is inside its reserve — and that is not a reason to refuse a
      // request. Fall through to the even walk, which still returns the least
      // loaded of them, and let the switch threshold be what actually takes an
      // account out of rotation.
      if (picked) return picked;
    }
    return this._pickLeastLoadedEven(exclude, model, advisorModel);
  }

  /** The quota window whose utilization adaptive scoring is using. Family
   * requests consume both their family window and the shared weekly window, so
   * the tighter one supplies utilization and burn reserve as
   * one unit. Dynamic scoped windows use the same `scoped:<family>` key that the
   * learner is fed from usage-probe observations. */
  _adaptiveWindow(account, model) {
    const requested = this._weeklyBucketFor(model);
    const q = account.quota;
    const windows = [];
    const add = (bucket, utilization, resetAt) => {
      if (Number.isFinite(utilization)) windows.push({ bucket, utilization, resetAt: resetAt ?? null });
    };

    add(requested, q[requested], q[`${requested}Reset`]);
    if (requested !== 'unified7d') {
      add('unified7d', q.unified7d, q.unified7dReset);
    } else {
      const scoped = this._scopedWeekly(account, model);
      if (scoped) add(`scoped:${modelFamily(model)}`, scoped.utilization, scoped.resetAt);
    }
    if (!windows.length) return { bucket: requested, utilization: null, resetAt: null };

    windows.sort((a, b) => {
      if (a.utilization !== b.utilization) return b.utilization - a.utilization;
      return (a.resetAt ?? Infinity) - (b.resetAt ?? Infinity);
    });
    return windows[0];
  }

  /**
   * Adaptive selection: among the highest-priority eligible accounts, pick the
   * best score from adaptive-distribution.js — least remaining weekly credit
   * (weighted by the authoritative subscription tier), tapered off as
   * the account nears its switch threshold, and discounted by how much work is
   * already on it.
   *
   * Priority is applied as a hard filter first, exactly as the other selection
   * paths apply it, so an operator's ordering still outranks every adaptive
   * consideration. Scoring only ever chooses WITHIN a tier.
   */
  /**
   * The load adaptive scoring sees on an account: its active sessions plus
   * the requests in flight on it. One definition, used both where the score
   * is computed and where the concurrency learner is taught (release,
   * pauseAccount), so the learned cap and the load compared against it are
   * in the same unit. It is a scoring input, not an admission bound: admit()
   * paces on the storm ramp, never on this.
   */
  _adaptiveLoad(account, now = Date.now()) {
    return this.sessionTracker.activeCountFor(account.index, now) + (account.inFlight || 0);
  }

  _pickAdaptive(exclude = null, model = null, advisorModel = null) {
    const now = Date.now();
    const bucket = this._weeklyBucketFor(model);
    const threshold = this.thresholdFor(bucket);

    // The SAME candidate set the even walk uses, so adaptive cannot quietly
    // bypass expiry routing: with it off this is every eligible account, and
    // with it on it is the top pressure band — which is where that feature
    // intends distribution to spread (see _topPressureBand). Adaptive then
    // decides WITHIN the admitted set, which is the layering the two want:
    // expiry picks which windows are urgent, adaptive picks which of those to
    // spend and how hard.
    const eligible = this._bandedCandidates(exclude, model, advisorModel);
    if (eligible.length === 0) return null;
    // Banding may still span priorities (it passes everything through when
    // expiry routing is off), so the tier filter stays: an operator's ordering
    // outranks every adaptive consideration.
    const topPriority = Math.min(...eligible.map(a => a.priority || 0));
    const ranked = eligible.filter(a => (a.priority || 0) === topPriority);
    if (ranked.length === 1) return ranked[0];
    // The same floor the even walk applies ahead of its load terms (see
    // _belowBandFloor): with expiry routing on, an account the tree knows is
    // nearly spent waits behind the ones that are not, and is scored only when
    // nothing above the floor is available. Inert when the knob is off.
    const spent = this._belowBandFloor(ranked, model, now);
    const aboveFloor = ranked.filter((_, i) => !spent[i]);
    const tier = aboveFloor.length ? aboveFloor : ranked;
    if (tier.length === 1) return tier[0];

    // The OAuth profile already names the subscription tier. Reuse the same
    // 1x/5x/20x mapping as quota summary instead of estimating plan size from
    // token deltas. If any candidate has an unknown/future tier, keep the whole
    // comparison in fractions rather than mixing unlike units.
    const windows = tier.map(a => this._adaptiveWindow(a, model));
    const planWeights = tier.map(a => quotaTier(a).weight);
    const usePlanWeights = planWeights.every(weight => weight != null && weight > 0);

    const candidates = tier.map((account, i) => ({
      account,
      index: account.index,
      utilization: windows[i].utilization,
      threshold,
      capacity: usePlanWeights ? planWeights[i] : null,
      reserve: this.burnRateLearner.reserve(account.index, windows[i].bucket),
      load: this._adaptiveLoad(account, now),
      concCap: this.concurrencyLearner.cap(account.index),
    }));
    const maxRemaining = Math.max(...candidates.map(c => {
      const u = Number.isFinite(c.utilization) ? c.utilization : 0;
      const head = Math.max(0, threshold - u);
      return c.capacity != null ? c.capacity * head : head;
    }));

    const family = modelFamily(model);
    const baselineMs = this.latencyTracker.peerBaselineMs(
      tier.map(a => stableAccountKey(a)),
      family,
      now,
    );
    const latencyWeight = this._activeRoutingPolicy?.latencyWeight ?? this.adaptiveOpts.latencyWeight;

    let best = null;
    let bestScore = -Infinity;
    let bestReset = Infinity;
    for (const c of candidates) {
      const { penalty: latencyPenalty } = this.latencyTracker.penaltyFor(
        stableAccountKey(c.account),
        family,
        { baselineMs, latencyWeight, now },
      );
      const { score } = scoreCandidate({ ...c, maxRemaining, latencyPenalty }, this.adaptiveOpts);
      // Soonest weekly reset breaks a tie, matching the rest of selection: on
      // an idle fleet every candidate scores identically, and without this the
      // winner would be array order.
      const reset = this._governingWeeklyReset(c.account, model) || -Infinity;
      if (score > bestScore || (score === bestScore && reset < bestReset)) {
        best = c.account;
        bestScore = score;
        bestReset = reset;
      }
    }
    return bestScore > 0 ? best : null;
  }

  /** Best-available biased toward the fewest active sessions, so new sessions
   * spread across equal-priority accounts instead of funnelling onto one. Order:
   * priority → [top pressure band, when expiry routing is on] → fewest active
   * sessions → fewest in-flight → highest expiry pressure (inert when expiry
   * routing is off) → soonest weekly reset (the existing tiebreak). */
  _pickLeastLoadedEven(exclude = null, model = null, advisorModel = null) {
    const now = Date.now();
    const candidates = this._bandedCandidates(exclude, model, advisorModel);
    // One clock for every candidate: pressure rises continuously as a window
    // nears its reset, so scoring two accounts at different instants decides an
    // exact tie on the microseconds between two Date.now() reads.
    const pressures = this._rankedPressures(candidates, model, now);
    // Ahead of the load terms, because it is the one thing load must not
    // override: an account the tree knows is nearly spent (see _belowBandFloor).
    const spent = this._belowBandFloor(candidates, model, now);
    let best = null;
    let bestPriority = Infinity;
    let bestSpent = Infinity;
    let bestSessions = Infinity;
    let bestInFlight = Infinity;
    let bestPressure = Infinity;
    let bestReset = Infinity;
    candidates.forEach((account, i) => {
      const priority = account.priority || 0;
      const heldOff = spent[i];
      const sessions = this.sessionTracker.activeCountFor(account.index, now);
      const inFlight = account.inFlight || 0;
      const pressure = pressures[i];
      const reset = this._rankedReset(account, model);
      const samePriority = priority === bestPriority;
      const sameSpend = samePriority && heldOff === bestSpent;
      if (priority < bestPriority
        || (samePriority && heldOff < bestSpent)
        || (sameSpend && sessions < bestSessions)
        || (sameSpend && sessions === bestSessions && inFlight < bestInFlight)
        || (sameSpend && sessions === bestSessions && inFlight === bestInFlight && pressure < bestPressure)
        || (sameSpend && sessions === bestSessions && inFlight === bestInFlight && pressure === bestPressure && reset < bestReset)) {
        best = account;
        bestPriority = priority;
        bestSpent = heldOff;
        bestSessions = sessions;
        bestInFlight = inFlight;
        bestPressure = pressure;
        bestReset = reset;
      }
    });
    return best;
  }

  /** Record that a session's request was served by an account (always on, even
   * when distribution is off — the readout is passive). This is what pins a
   * session for future affinity, for the weekly bucket this request spent.
   *
   * The executor's bucket only. An advisor sub-inference runs on the SAME
   * account and spends its family's quota there too, but selection degrades to
   * executor-only when no account is eligible for both models, and upstream
   * then drops the advisor call — so the account may or may not have served
   * that family, and only selection knows which. Claiming it here on a request
   * that was degraded would pin a family to an account that never served it,
   * quite possibly one that cannot. Unclaimed means the session routes that
   * family afresh next request, which is what it did before it had a pin. */
  recordSession(sessionId, accountIndex, model = null) {
    if (!sessionId) return;
    const bucket = this._weeklyBucketFor(model);
    // The pin alone: this runs before the destination's token is refreshed and
    // long before the upstream fetch, so it names where the request is being
    // SENT, and being sent somewhere is not arriving there. The observation is
    // taken where the evidence is, at the start of the NEXT request from
    // wherever this one left the pin (see _restOn).
    this.sessionTracker.touch(sessionId, accountIndex, bucket);
    // Except the FIRST one, which discards nothing: otherwise a session's
    // opening window is first-sighted a request late (see _firstSightOn).
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    this._firstSightOn(this.sessionTracker.refsFor(sessionId, bucket, true),
      this.accounts[accountIndex]);
  }

  /** Mark a session request as in flight / finished. Paired around the whole
   * client request (including retries) so a long streaming completion keeps the
   * session counted as active for its full duration. */
  beginSession(sessionId, metadata = null) {
    if (sessionId) this.sessionTracker.beginRequest(sessionId, undefined, metadata);
  }

  /**
   * `usable`: true if the client got an answer it can act on, false if it got
   * nothing, null if it walked away (which is neither). Defaults to null so an
   * existing caller records no outcome.
   *
   * Recorded BEFORE endRequest: while the request is still in flight the
   * session cannot be swept, so the outcome always lands on the record that
   * produced it.
   */
  endSession(sessionId, usable = null) {
    if (!sessionId) return;
    if (usable !== null) this.sessionTracker.recordOutcome(sessionId, usable);
    this.sessionTracker.endRequest(sessionId);
  }

  /**
   * Record a client request's outcome WITHOUT closing an in-flight hold — for
   * the exits that answer or refuse before beginSession ever opened one.
   */
  recordOutcome(sessionId, usable) {
    if (!sessionId || usable === null) return;
    this.sessionTracker.recordOutcome(sessionId, usable);
  }

  /**
   * Get the cumulative tokens used by a session across all quota buckets.
   */
  sessionTokens(sessionId) {
    if (!sessionId) return 0;
    return this.sessionTracker?.totalTokens?.(sessionId) ?? 0;
  }

  /**
   * Reset token counters for a session.
   */
  resetSessionTokens(sessionId) {
    if (!sessionId) return false;
    return this.sessionTracker?.resetSessionTokens?.(sessionId) ?? false;
  }

  /**
   * Per-account diagnostics for adaptive distribution: the profile plan tier,
   * relative score weight, and actual next target.
   *
   * This exists to make the mode auditable. Adaptive routing is the one mode
   * whose decision is not readable off the account list — "3 sessions here, 1
   * there" is the same picture whether that split is what the rule intended or
   * the opposite of it. The normalized weight explains the score without
   * pretending the deterministic maximum-score picker is probabilistic; `next`
   * names the account the picker will actually choose.
   *
   * Returns an empty array outside adaptive mode — the numbers are still being
   * learned, but nothing is routing on them, and presenting them as if they
   * governed anything would misreport what the proxy is doing.
   *
   * A subscription competes only with subscriptions of its own provider (see
   * _excludeOtherProviders), so there is one draw per provider present in the
   * fleet: with no `provider` given, every account is reported against the
   * draw its own provider runs, and a Codex account is shown competing with
   * the other Codex accounts rather than as a permanent bystander to the
   * Anthropic one. Naming a provider reports the whole fleet against that
   * provider's draw alone.
   */
  adaptiveStats(model = null, provider = null) {
    if (this.distributionMode !== 'adaptive') return [];
    if (provider != null) return this._adaptiveStatsFor(model, provider, this.accounts);
    const rows = [];
    for (const p of new Set(this.accounts.map(a => providerOf(a)))) {
      rows.push(...this._adaptiveStatsFor(model, p, this.accounts.filter(a => providerOf(a) === p)));
    }
    return rows;
  }

  /**
   * adaptiveStats for a status read, which the TUI takes once a second: the
   * last pass is reused for ADAPTIVE_STATS_CACHE_MS. Only time invalidates it —
   * a change inside the window shows up on the next tick, which is also the
   * first tick that could have shown it.
   */
  _adaptiveStatsCached(now = Date.now()) {
    if (this.distributionMode !== 'adaptive') return [];
    const cached = this._adaptiveStatsCache;
    if (cached && now >= cached.at && now - cached.at < ADAPTIVE_STATS_CACHE_MS) return cached.rows;
    const rows = this.adaptiveStats();
    this._adaptiveStatsCache = { at: now, rows };
    return rows;
  }

  /** One provider's draw: the rows for `reported`, scored against the
   * candidates that provider's requests may choose from. */
  _adaptiveStatsFor(model, provider, reported) {
    const now = Date.now();
    const bucket = this._weeklyBucketFor(model);
    const threshold = this.thresholdFor(bucket);

    const excluded = this._excludeOtherProviders(null, provider);
    const eligible = this._bandedCandidates(excluded, model);
    const topPriority = eligible.length ? Math.min(...eligible.map(a => a.priority || 0)) : 0;
    // Only the accounts actually competing get a weight: an ineligible or
    // outranked account's weight is not "small", it is not in the draw at all.
    const inTier = new Set(eligible.filter(a => (a.priority || 0) === topPriority).map(a => a.index));

    const windows = new Map(reported.map(a => [a.index, this._adaptiveWindow(a, model)]));
    const planWeights = new Map(reported.map(a => [a.index, quotaTier(a).weight]));
    const usePlanWeights = [...inTier].every(i => {
      const weight = planWeights.get(i) ?? quotaTier(this.accounts[i]).weight;
      return weight != null && weight > 0;
    });

    const rows = reported.map(a => {
      const window = windows.get(a.index);
      const utilization = window.utilization;
      const u = Number.isFinite(utilization) ? utilization : 0;
      const head = Math.max(0, threshold - u);
      const planWeight = planWeights.get(a.index);
      return {
        index: a.index,
        name: a.name,
        // Requested family and the actual quota window supplying the adaptive
        // score. They differ when a family request is constrained by shared
        // weekly quota.
        bucket,
        window: window.bucket,
        competing: inTier.has(a.index),
        sessions: this.sessionTracker.activeCountFor(a.index, now),
        inFlight: a.inFlight || 0,
        utilization: Number.isFinite(utilization) ? utilization : null,
        // Distance to the operator's own switch threshold for this bucket, not
        // to 100%: the threshold is where the account leaves rotation, so it is
        // the only headroom that affects a routing decision.
        headroom: head,
        threshold,
        // Authoritative relative subscription capacity from the OAuth profile.
        // Unknown future tiers stay null and make the tier fall back to plain
        // utilization fractions rather than a guessed multiplier.
        planWeight: planWeight ?? null,
        reserve: this.burnRateLearner.reserve(a.index, window.bucket),
        concCap: this.concurrencyLearner.cap(a.index),
        _remaining: (usePlanWeights && planWeight != null ? planWeight : 1) * head,
      };
    });

    const maxRemaining = Math.max(0, ...rows.filter(r => r.competing).map(r => r._remaining));
    const family = modelFamily(model);
    const competingKeys = rows
      .filter(r => r.competing)
      .map(r => stableAccountKey(this.accounts[r.index]));
    const baselineMs = this.latencyTracker.peerBaselineMs(competingKeys, family, now);
    const latencyWeight = this._activeRoutingPolicy?.latencyWeight ?? this.adaptiveOpts.latencyWeight;
    let total = 0;
    for (const r of rows) {
      if (!r.competing) { r.score = 0; continue; }
      const { penalty: latencyPenalty } = this.latencyTracker.penaltyFor(
        stableAccountKey(this.accounts[r.index]),
        family,
        { baselineMs, latencyWeight, now },
      );
      const { score } = scoreCandidate({
        utilization: r.utilization,
        threshold,
        capacity: usePlanWeights ? r.planWeight : null,
        reserve: r.reserve,
        load: r.sessions + r.inFlight,
        concCap: r.concCap,
        maxRemaining,
        latencyPenalty,
      }, this.adaptiveOpts);
      r.score = score;
      r.latencyPenalty = latencyPenalty;
      total += score;
    }
    const next = this._pickLeastLoaded(excluded, model);
    for (const r of rows) {
      // A normalized score weight explains the relative inputs but is not a
      // routing probability: the picker deterministically takes the maximum.
      r.weight = total > 0 ? r.score / total : null;
      r.next = r.competing && next?.index === r.index;
      delete r._remaining;
    }
    return rows;
  }

  /** { known, active, perAccount } session counts for status/TUI. */
  sessionStats() {
    return { ...this.sessionTracker.stats(), mode: this.distributionMode, draining: this.drainingCount() };
  }

  /**
   * Like getActiveAccount, but if the selected account's OAuth token has ALREADY
   * expired it blocks on a refresh before returning — so a caller that injects
   * the token immediately (the MITM relay) never sends a dead token and eats a
   * 401. A token that is merely expiring soon (still valid) is left to the
   * caller's opportunistic background refresh; only a hard-expired one blocks.
   */
  async getActiveAccountFresh(exclude = null, model = null, advisorModel = null, sessionId = null) {
    const account = this.getActiveAccount(exclude, model, advisorModel, sessionId);
    if (account && account.type === 'oauth' && account.refreshToken
        && isTokenExpired(account.expiresAt)) {
      await this.ensureTokenFresh(account.index); // coalesces with any in-flight refresh
    }
    return account;
  }

  /**
   * Read-only: the index of the account a request for `model` would be served by
   * right now — the same decision getActiveAccount makes (manual pin → the global
   * current account if it can serve the model AND nothing preempts it →
   * best-available), but WITHOUT mutating currentIndex and without the
   * exhausted-fleet probe fallback. Returns null when nothing can serve `model`
   * at the moment. The TUI uses this to mark the single account each secondary
   * bucket (Fable/Sonnet) currently routes to — the F7/S7 analogue of the ► that
   * marks the default route's current account. A session pin resolves ahead of
   * the walk this mirrors, so a distributed session can be routed elsewhere.
   * It decides nothing: no reading is taken and no cursor moves.
   */
  previewRouteIndex(model) {
    const pinned = this._pinnedAccountForModel(model);
    if (pinned && this._isAvailable(pinned, model)) return pinned.index;
    const current = this.accounts[this.currentIndex];
    if (current && this._isAvailable(current, model)) {
      // Mirror getActiveAccount's priority preemption: a strictly higher-priority
      // available account wins over a healthy current one; same tier stays put.
      const better = this.accounts.some(a =>
        this._isAvailable(a, model) && (a.priority || 0) < (current.priority || 0));
      const rolled = this.expiryRouting.enabled && this.expiryRouting.preempt
        && this._currentRolledOver(current, model);
      if (!better && !rolled) return current.index;
    }
    // Mirror _select's diversion cursor, so the preview names the account a
    // diverted family will actually land on rather than the one a fresh walk
    // would pick.
    if (this._currentBarredOnlyFor(model)) {
      const diverted = this._divertedFor(model);
      if (diverted) return diverted.index;
    }
    const best = this._pickBestAvailable(null, model);
    return best ? best.index : null;
  }

  _isProbeable(account) {
    if (!account) return false;
    // Never probe an account the operator has taken out of rotation or one
    // whose token is broken — those are hard states, not stale guesses.
    if (account.disabled) return false;
    if (account.status === 'error' || account.status === 'exhausted') return false;
    if (isBackendQuotaExhausted(account.quota?.backend)) return false;
    // A live entitlement cooldown is evidence, not a stale quota estimate. Do
    // not let the all-unavailable probe path defeat it immediately.
    if (this._entitlementDenied(account) || account.lastError?.reason === 'entitlement') return false;
    // Same for an interactive identity-verification gate: probing during the
    // cooldown would resend the request to the blocked account immediately.
    if (this._identityVerificationRequired(account) || account.lastError?.reason === 'identity-verification') return false;
    // A 429 hold is respected verbatim at first, but a hold is a snapshot: the
    // 429 that armed it may itself have been transient (e.g. the retry burst
    // after a network flap), and while it lasts NOTHING revalidates it — so a
    // stale hold pins the fleet in synthetic 429s for up to an hour and only a
    // restart (which wipes the in-memory hold) recovers. After the floor, let
    // the account be probed: the probe's real response either clears the hold
    // (any non-429 → clearRateLimited) or re-arms it with a fresh retry-after.
    if (account.status === 'throttled' && account.rateLimitedUntil
        && Date.now() < account.rateLimitedUntil) {
      return Date.now() >= (account.throttledAt || 0) + this.throttleProbeFloorMs;
    }
    return true;
  }

  /** Highest utilization across the quota dimensions that govern `model` (0-1),
   * used to pick the least-exhausted probe target. Mirrors _isNearQuota: the
   * shared 5-hour bucket plus the weekly value that gates the model, which is
   * the higher of its family bucket and the shared weekly one. With no model it
   * falls back to the shared weekly. */
  _maxUtilization(account, model = null) {
    const q = account.quota;
    let max = 0;
    if (q.unified5h != null) max = Math.max(max, q.unified5h);
    const weeklyVal = this._governingWeekly(account, model);
    if (weeklyVal != null) max = Math.max(max, weeklyVal);
    if (q.tokensLimit != null && q.tokensRemaining != null) {
      max = Math.max(max, 1 - q.tokensRemaining / q.tokensLimit);
    }
    if (q.requestsLimit != null && q.requestsRemaining != null) {
      max = Math.max(max, 1 - q.requestsRemaining / q.requestsLimit);
    }
    return max;
  }

  /**
   * Weekly utilization (0-1) that gates `model` on this account: the higher of
   * the bucket that governs the model (unified7dFable for Fable,
   * unified7dSonnet for Sonnet, unified7d otherwise) and the shared unified7d,
   * since family spend meters into both. Null when neither reports — see
   * `gatingUtilization` for why that stays null rather than becoming 0.
   *
   * WHY THIS IS NOT `_governingWindow(...).utilization`.
   *
   * The two answer different questions and must be allowed to differ.
   *
   * This one is the GATE: can the account serve this family at all. Family spend
   * meters into the family bucket AND the shared weekly, so the answer is the
   * higher of the two (#175) — otherwise an account at `unified7d` 1.00 with
   * `unified7dFable` 0.20 keeps serving Fable and pushes the shared bucket
   * further past its cap on every request.
   *
   * `_governingWindow` is the RATIO's input: headroom per second until that same
   * window resets. There the value and the clock must come from ONE bucket, as
   * its own comment on `_governingWeeklyReset` insists — pairing one bucket's
   * headroom with another's clock prices the account on quota it will lose
   * before it can spend it.
   *
   * So collapsing them would either revert #175 or misprice the pressure. They
   * stay separate on purpose.
   */
  _governingWeekly(account, model) {
    const q = account.quota;
    const key = this._weeklyBucketFor(model);
    // A dedicated family bucket does not stand alone: family spend meters into
    // the shared weekly too, so gating on the family bucket alone is a one-way
    // ratchet once the shared weekly caps.
    if (key !== 'unified7d') return gatingUtilization(q, key);
    // No dedicated field, but upstream may report a weekly bucket scoped to this
    // family. Gate on the tighter of the two, so the family's own cap still binds.
    const scoped = this._scopedWeekly(account, model)?.utilization;
    const known = [q.unified7d, scoped].filter(v => v != null);
    return known.length ? Math.max(...known) : null;
  }

  /** The learned scoped weekly bucket governing `model`, or null. Keyed by the
   * family name the usage endpoint reports, which is what modelFamily derives. */
  _scopedWeekly(account, model) {
    const scoped = account.quota.scopedWeekly;
    if (!scoped || typeof scoped !== 'object') return null;
    const family = modelFamily(model);
    return family === 'other' ? null : (scoped[family] || null);
  }

  /** Reset timestamp (ms) of the weekly bucket that governs `model`, falling back
   * to the shared weekly reset. Used to spend the soonest-expiring quota first.
   *
   * THE RESET DOES NOT TAKE THE MAXIMUM the value above takes, so the two can
   * name different buckets. Both callers (`_pickBestAvailable`,
   * `_pickLeastLoaded`) use it as a ranking tiebreak among accounts that have
   * already passed `_isAvailable`, and nothing here divides a headroom by it.
   * Maxing it would be the error of pairing one bucket's level with another
   * bucket's clock; keeping it on the governing window preserves the existing
   * "spend the family quota that refreshes soonest" heuristic. */
  _governingWeeklyReset(account, model) {
    const q = account.quota;
    const key = this._weeklyBucketFor(model);
    return q[`${key}Reset`] || this._scopedWeekly(account, model)?.resetAt || q.unified7dReset || null;
  }

  /** True when the family-specific weekly bucket that governs `model` is spent.
   * Unlike _isNearQuota this ignores the shared 5h/weekly caps. Two call sites:
   * the probe filter in _selectProbe, which skips an account for a probe of a
   * model it definitely can't serve, and the advisor arm of _isAvailable, which
   * asks whether the account can serve the advisor's family as well as the
   * executor's. Returns false for families without a dedicated bucket (they
   * share unified7d, already covered by _isNearQuota).
   *
   * FAMILY-ONLY ON PURPOSE, and it does NOT take the maximum `_governingWeekly`
   * takes. The two answer different questions: this one asks "can this account
   * serve this family at all", the gate asks "is this account near any cap that
   * binds this request". Both call sites want the narrow one. The probe filter
   * wants it because folding the shared bucket in here would skip accounts for
   * probes they could still have served, and a probe is how a stale cached
   * utilization gets corrected, so it would harden the state it exists to
   * escape. The advisor arm wants it because _isNearQuota has already applied
   * the maximum to the executor's model a few lines above, so an account over
   * its shared weekly is refused there and never reaches this line: the shared
   * bucket governs the advisor decision by composition rather than by being
   * folded in twice. A reader seeing two similar helpers diverge may wonder
   * whether one was missed: it was not. */
  _modelWeeklyExhausted(account, model) {
    const q = account.quota;
    const key = this._weeklyBucketFor(model);
    if (key === 'unified7d') return false;
    return q[key] != null && q[key] >= this.thresholdFor(key);
  }

  /**
   * Pick an account to send a single revalidation probe upstream when every
   * account reads as over the switch threshold. Throttled to one probe per
   * probeIntervalMs so a genuinely-exhausted fleet isn't hammered — between
   * probes this returns null and the caller falls back to the synthetic 429.
   * The chosen account is the least-utilized probeable one (most likely to have
   * stale headroom), so the refreshed quota corrects the cache fastest.
   */
  _selectProbe(exclude = null, model = null) {
    const now = Date.now();
    if (now < this._nextProbeAt) return null;

    let best = null;
    let bestPriority = Infinity;
    let bestUsage = Infinity;
    for (const account of this.accounts) {
      if (exclude?.has(account.index)) continue;
      if (!this._isProbeable(account)) continue;
      // A family-exhausted account can't serve that family even as a probe — it
      // would just 429 again — so skip it (Fable/Sonnet) and let the caller emit
      // the synthetic 429 when no other account is available.
      if (model && this._modelWeeklyExhausted(account, model)) continue;
      // A cap is the operator's own decision, not a reading that a live request
      // might refresh, so the exhausted-fleet probe does not get to override it.
      // Checked here rather than in _isProbeable because a cap is model-scoped.
      if (this.capExceeded(account, model)) continue;
      // Same for routing/ownership: a probe for a routed or owned model must not
      // land on an ineligible account (it would just reject the unknown model id).
      if (model && !this._routeAllows(account, model)) continue;
      if (this._activeRoutingPolicy?.accountPool?.length
        && !this._accountMatchesAny(account, this._activeRoutingPolicy.accountPool)) continue;
      if (!this.circuitBreaker.canServe(stableAccountKey(account), modelFamily(model)).allowed) continue;
      const priority = account.priority || 0;
      const usage = this._maxUtilization(account, model);
      if (priority < bestPriority ||
          (priority === bestPriority && usage < bestUsage)) {
        bestPriority = priority;
        bestUsage = usage;
        best = account;
      }
    }
    if (!best) return null;

    this._nextProbeAt = now + this.probeIntervalMs;
    this._setCurrent(best);
    this._beginRamp(best);
    if (best.status === 'throttled') {
      console.log(`[AgentLB] All accounts unavailable — revalidating throttled "${best.name}" with a live request`);
    } else {
      console.log(`[AgentLB] All accounts over threshold — probing "${best.name}" to refresh quota`);
    }
    return best;
  }

  _isAvailable(account, model = null, advisorModel = null) {
    return this.unavailableReason(account, model, advisorModel) === null;
  }

  /**
   * Why `account` cannot serve `model` right now, or null when it can. Naming the
   * reason is what lets status output tell a LOCAL threshold decision apart from
   * an UPSTREAM rejection — the two used to be indistinguishable, so an operator
   * seeing `unifiedStatus: allowed` next to a refusing account had no way to know
   * the refusal was the proxy's own doing (issue #166).
   *
   * Returns one of: 'disabled', 'capped', 'entitlement',
   * 'identity-verification', 'throttled', 'error', 'exhausted',
   * 'upstream-rejected', 'quota', 'route', 'advisor-quota', 'advisor-route'.
   */
  unavailableReason(account, model = null, advisorModel = null) {
    if (!account) return 'error';

    // Manually disabled accounts are skipped entirely until re-enabled.
    if (account.disabled) return 'disabled';

    // An operator budget cap. Checked here, above every transient state, because
    // it is a decision rather than an estimate — and unlike the switch threshold
    // nothing overrides it: _selectProbe skips a capped account too, so an
    // account at its cap receives no requests at all.
    if (this.capExceeded(account, model)) return 'capped';

    // A structured organization-policy 403 means this account cannot serve OAuth
    // requests right now. Skip it across requests until the short cooldown ends.
    //
    // A reason string, not `false`: this function's contract is "a reason, or
    // null when it can serve", and getStatus surfaces the value verbatim. `false`
    // read as available against that contract and, being falsy, made
    // unavailableLine drop the row — so the one state added to make a refusal
    // explainable was the only one that printed no explanation (#258).
    if (this._entitlementDenied(account) || account.lastError?.reason === 'entitlement') return 'entitlement';

    if (this._identityVerificationRequired(account) || account.lastError?.reason === 'identity-verification') return 'identity-verification';

    if (account.status === 'auth' || account.lastError?.reason === 'auth') return 'auth';

    const cbCheck = this.circuitBreaker.canServe(stableAccountKey(account), modelFamily(model));
    if (!cbCheck.allowed) return cbCheck.reason;

    if (account.circuitBreakerUntil && Date.now() < account.circuitBreakerUntil) return 'circuit-breaker';

    // Check rate limit expiry
    if ((account.status === 'throttled' || account.lastError?.reason === 'rate-limit') && account.rateLimitedUntil) {
      if (Date.now() < account.rateLimitedUntil) return 'throttled';
      account.status = 'active';
      account.rateLimitedUntil = null;
      account.throttledAt = null;
      if (account.lastError?.reason === 'rate-limit') account.lastError = null;
      console.log(`[AgentLB] Account "${account.name}" rate limit expired, marking active`);
    } else if (account.status === 'throttled') {
      return 'throttled';
    }

    if (account.status === 'exhausted') {
      if (account.exhaustedUntil && Date.now() >= account.exhaustedUntil) {
        account.status = 'active';
        account.exhaustedUntil = null;
        if (account.lastError?.reason === 'quota') account.lastError = null;
        console.log(`[AgentLB] Account "${account.name}" exhausted hold expired, marking active`);
      } else {
        return 'exhausted';
      }
    }
    if (isBackendQuotaExhausted(account.quota?.backend)) return 'exhausted';
    if (account.status === 'error') return 'error';
    // Model-scoped: _isNearQuota checks the shared 5h bucket plus only the weekly
    // bucket that governs this model, so a spent Fable/Sonnet bucket bars just
    // that family — the account still serves every other model normally. It also
    // expires stale windows, so run it before reading unifiedStatus below.
    if (this._isNearQuota(account, model)) return 'quota';

    // Upstream's own verdict. `rejected` means a shared bucket is spent, so the
    // next request would 429 whatever the local counters say — believing it
    // rotates one request earlier instead of spending a rejection to learn the
    // same thing. Only while fresh (see _clearExpiredQuotas), and only for the
    // shared buckets it describes: a family bucket has its own signal.
    if (account.quota.unifiedStatus === 'rejected') return 'upstream-rejected';

    // Route/ownership restriction: a configured route can pin a model pattern to
    // an exclusive set of accounts; failing that, a per-account `models` claim
    // restricts an owned model to its owners. Either way an account not eligible
    // for this model is skipped so the request never lands somewhere it can't run.
    if (model && !this._routeAllows(account, model)) return 'route';

    const policyPool = this._activeRoutingPolicy?.accountPool;
    if (Array.isArray(policyPool) && policyPool.length > 0 && !this._accountMatchesAny(account, policyPool)) {
      return 'policy-pool';
    }

    // An advisor request additionally needs the account to serve the ADVISOR's
    // model: its family bucket must have headroom (the shared buckets were
    // already checked above for the executor) and any route/ownership rule for
    // it must allow this account.
    if (advisorModel) {
      if (this._familyCapExceeded(account, advisorModel)) return 'advisor-capped';
      if (this._modelWeeklyExhausted(account, advisorModel)) return 'advisor-quota';
      if (!this._routeAllows(account, advisorModel)) return 'advisor-route';
    }

    return null;
  }

  /**
   * The available account that would preempt `account` under the priority rule,
   * or null. A strictly lower priority value wins; within the same tier we stay
   * put, so the common case (every account at the default priority 0) never
   * thrashes. Shared by _select, which enforces it, and eligibility(), which
   * reports it — one predicate so the answer cannot drift from the behaviour.
   */
  _preemptedBy(account, model = null, advisorModel = null, exclude = null) {
    return this.accounts.find(a => this._isAvailable(a, model, advisorModel)
      && !exclude?.has(a.index)
      && ((a.priority || 0) < (account.priority || 0)
          || ((a.priority || 0) === (account.priority || 0) && a.index < account.index))) || null;
  }

  /**
   * Whether a request right now would actually route to an account, with a short
   * reason when it would not. A caller that records a manual choice (the control
   * plane's switch endpoint) needs to report whether that choice will take
   * effect, not merely that it was stored: selection drops the choice on the very
   * next request both when the account cannot serve traffic and when another
   * available account outranks it on priority. Both are asked here through the
   * same helpers _select uses, so the flag cannot promise more than the selector
   * delivers.
   * @returns {{eligible: boolean, reason?: string}}
   */
  eligibility(accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account) return { eligible: false, reason: 'no such account' };
    // _isAvailable also clears an expired throttle, so the specific reasons below
    // are only consulted once it has actually said no.
    if (!this._isAvailable(account)) {
      if (account.disabled) return { eligible: false, reason: 'disabled' };
      if (account.status === 'error') return { eligible: false, reason: 'in an error state and needs a re-login' };
      if (this._identityVerificationRequired(account) || account.lastError?.reason === 'identity-verification') return { eligible: false, reason: 'requires identity verification' };
      if (this._entitlementDenied(account) || account.lastError?.reason === 'entitlement') return { eligible: false, reason: 'in OAuth entitlement cooldown' };
      if (account.circuitBreakerUntil && Date.now() < account.circuitBreakerUntil) {
        const sec = Math.ceil((account.circuitBreakerUntil - Date.now()) / 1000);
        return { eligible: false, reason: `in circuit-breaker cooldown (${sec}s left)` };
      }
      if (account.status === 'exhausted') return { eligible: false, reason: 'out of quota' };
      if (account.status === 'throttled') return { eligible: false, reason: 'rate-limited' };
      return { eligible: false, reason: 'at or above the switch threshold' };
    }
    // Healthy, but a higher-priority account preempts it on the next selection.
    // Phrased to read correctly after "<name> is ..." in the caller's message.
    const preemptor = this._preemptedBy(account);
    if (preemptor) {
      return { eligible: false, reason: `outranked by higher-priority account "${preemptor.name}"` };
    }
    return { eligible: true };
  }

  /** Record upstream failure on an account; trip circuit breaker after 3 consecutive errors. */
  recordAccountFailure(account, cooldownMs = 60000) {
    if (!account) return;
    account.consecutiveErrors = (account.consecutiveErrors || 0) + 1;
    if (account.consecutiveErrors >= 3) {
      account.circuitBreakerUntil = Date.now() + cooldownMs;
    }
  }

  /** Reset consecutive error counter and circuit breaker cooldown upon a successful request. */
  recordAccountSuccess(account) {
    if (!account) return;
    account.consecutiveErrors = 0;
    account.circuitBreakerUntil = null;
    account.lastError = null;
    if (account.lastTest && account.lastTest.ok === false) {
      account.lastTest = null;
    }
    account.entitlementDeniedUntil = null;
    account.identityVerificationUntil = null;
    account.lastSuccess = Date.now();
    account.rateLimitedUntil = null;
    account.exhaustedUntil = null;
    account.throttledAt = null;
    account._recoveryFailures = 0;
    account._recoveryBackoffUntil = null;
    if (account.status === 'error' || account.status === 'auth' || account.status === 'throttled' || account.status === 'exhausted') account.status = 'active';
  }

  /** Session-distribution toggle (issue #109), applied live on config reload.
   *
   *  Turning it OFF drains rather than cuts. A hard flip moves every distributed
   *  session to the current account on its very next request: each one loses the
   *  prompt cache it built on its old account, and they all arrive at one account
   *  together. So the sessions that exist at the flip are snapshotted and keep
   *  their accounts, while new sessions route by plain rotation — affinity winds
   *  down as those sessions finish. Pass { drain: false } for an immediate cut.
   *
   *  Turning it ON cancels any drain in progress. */
  setDistributeSessions(enabled, { drain = true } = {}) {
    const mode = distributionMode(enabled);
    if (mode !== 'off') {
      // Includes switching BETWEEN 'even' and 'adaptive'. Neither drains: both
      // keep a session pinned to its account, so only the choice made for the
      // NEXT new session changes and no running session loses its prompt cache.
      this.distributionMode = mode;
      this.distributeSessions = true;
      this._drainingSessions = null;
      return;
    }
    this.distributionMode = 'off';
    // Only a true → false transition drains; re-applying "off" (every config
    // reload while it is already off) must not resurrect affinity for sessions
    // that have since been routed by plain rotation.
    if (this.distributeSessions && drain) {
      const ids = this.sessionTracker.pinnedSessionIds();
      this._drainingSessions = ids.length ? new Set(ids) : null;
    } else if (!drain) {
      this._drainingSessions = null;
    }
    this.distributeSessions = false;
  }

  /** Is this session one of the ones still being drained onto its old account? */
  _isDrainingSession(sessionId) {
    this._pruneDrain();
    return !!this._drainingSessions?.has(sessionId);
  }

  /** Drop sessions the tracker has forgotten, and end the drain once it empties,
   *  so the manager returns to a plain "off" state without needing a restart.
   *  Unthrottled on purpose: the set only exists during a transient drain and is
   *  bounded by the number of live sessions. */
  _pruneDrain() {
    if (!this._drainingSessions) return;
    for (const id of this._drainingSessions) {
      // pinnedAccounts() is empty for a forgotten session (and evicts it).
      if (!this.sessionTracker.pinnedAccounts(id).length) this._dropDraining(id);
    }
  }

  /** Let one session out of the drain, ending the drain when it was the last. */
  _dropDraining(sessionId) {
    if (!this._drainingSessions) return;
    this._drainingSessions.delete(sessionId);
    if (this._drainingSessions.size === 0) this._drainingSessions = null;
  }

  /** Honour a draining session's existing pin — and only that. Unlike
   *  _selectForSession there is no least-loaded fallback: distribution is being
   *  wound down, so a session that cannot stay put rejoins the normal walk. */
  _selectDrainingSession(sessionId, exclude, model, advisorModel) {
    // Same candidate order as _selectForSession: the request's own bucket pin,
    // then any account the session already sits on for another family.
    const bucket = this._weeklyBucketFor(model);
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, bucket);
    // The reading was taken at the head of this pass, so this walk writes
    // nothing and cannot spend a roll however it leaves.
    const candidates = pinIdx != null ? [pinIdx] : [];
    for (const idx of this.sessionTracker.pinnedAccounts(sessionId)) {
      if (!candidates.includes(idx)) candidates.push(idx);
    }
    for (const idx of candidates) {
      const pinned = this.accounts[idx];
      if (!pinned || !this._isAvailable(pinned, model, advisorModel) || exclude?.has(idx)) continue;
      // A governing-window rollover ends the drain, which trades expiring quota
      // for a warm cache priced on the window the account had when it started
      // and is otherwise unbounded: an active session renews its own idle
      // window. Breaking hands the session to the ordinary walk, which aims.
      if (this.expiryRouting.enabled && this.expiryRouting.preempt
          && this._pinRolledOver(sessionId, pinned, model)) break;
      // Mirror _select's priority preemption, as _selectForSession does.
      const betterExists = this.accounts.some(a =>
        this._isAvailable(a, model, advisorModel) && !exclude?.has(a.index) && (a.priority || 0) < (pinned.priority || 0));
      if (!betterExists) return pinned;
    }
    // The pin is gone or no longer usable: this session has to move anyway, so
    // let it out of the drain now instead of re-checking a dead pin every request.
    this._dropDraining(sessionId);
    return null;
  }

  /** How many sessions are still draining (0 when not draining). */
  drainingCount() {
    this._pruneDrain();
    return this._drainingSessions?.size || 0;
  }

  /**
   * Normalize and store the configurable routing table. A route pins a set of
   * model globs to an exclusive set of accounts (and may override the governing
   * quota bucket). Called from the constructor and on config reload.
   *   { name, match: string|string[], accounts?: (name|index)[], bucket? }
   */
  setRoutes(routes) {
    this.routes = (Array.isArray(routes) ? routes : []).map((r, i) => ({
      name: r.name || `route-${i + 1}`,
      match: (Array.isArray(r.match) ? r.match : [r.match]).filter(g => typeof g === 'string' && g),
      accounts: Array.isArray(r.accounts) ? r.accounts.map(String) : [],
      preferredAccounts: Array.isArray(r.preferredAccounts) ? r.preferredAccounts.map(String) : [],
      fallbackPools: Array.isArray(r.fallbackPools) ? r.fallbackPools : [],
      fallbackPolicy: r.fallbackPolicy || null,
      latencyWeight: typeof r.latencyWeight === 'number' && Number.isFinite(r.latencyWeight) ? r.latencyWeight : null,
      bucket: r.bucket || null,
      color: r.color || null, // display-only accent for the route's inline marker
    })).filter(r => r.match.length);
    // Drop pins for routes that no longer exist after a reload.
    if (this.routePins?.size) {
      const names = new Set(this.routes.map(r => r.name));
      for (const name of [...this.routePins.keys()]) {
        if (name !== 'fable' && name !== 'sonnet' && !names.has(name)) this.routePins.delete(name);
      }
    }
    // A reload can rename or drop a route, stranding its cursor under a key
    // nothing resolves to. Clearing them costs one extra best-available walk per
    // route and keeps no state that outlives the table it belonged to.
    this.routeCursors?.clear();
    this._emitStateChange();
  }

  /**
   * Cursor key for a request: its route's name, or — with no route configured —
   * the weekly bucket the model spends, so Fable and Opus keep separate cursors
   * in the default config too (one key for everything let a Fable diversion be
   * read back as the Opus cursor, #276). An advisor request is keyed by both
   * families it needs: it is diverted for the advisor's sake as often as the
   * executor's, and sharing a cursor with plain requests for the executor's
   * model would have each overwrite the other's and re-log the diversion.
   */
  _cursorKey(model, advisorModel = null, provider = this._selectingProvider || DEFAULT_PROVIDER) {
    const own = this._routeForModel(model)?.name || (model ? this._weeklyBucketFor(model) : '');
    const base = (() => {
      if (!advisorModel) return own;
      const adv = this._routeForModel(advisorModel)?.name || this._weeklyBucketFor(advisorModel);
      return adv === own ? own : `${own}+${adv}`;
    })();
    // Namespaced by provider so a diversion recorded for one provider is never
    // read back as another's. Model names do not have to differ between
    // providers, and a bucket key certainly does not — an unprefixed key would
    // hand a Codex request the account an Anthropic request was diverted to.
    // The default provider keeps the bare key, so existing cursors and every
    // single-provider config are unchanged.
    return provider === DEFAULT_PROVIDER ? base : `${provider}\u0000${base}`;
  }

  /**
   * True when the current account can serve in general but not THIS request:
   * its family bucket or cap is spent, a route excludes it, or the advisor
   * model's family is spent. That is a per-request diversion, not a rotation,
   * and the fleet stays where it is. False for disabled / error / throttled /
   * 5h or shared weekly over threshold, which bar every request and must
   * rotate the fleet as before.
   */
  _currentBarredOnlyFor(model, advisorModel = null, exclude = null) {
    const current = this.accounts[this.currentIndex];
    return !!model && !!current && !exclude?.has(current.index)
      && this._isAvailable(current, null) && !this._isAvailable(current, model, advisorModel);
  }

  /**
   * Where this request's family was last diverted to, if that account can still
   * serve it. Consulted only once the current account has been found barred
   * for this request alone, so a family returns to the current account the
   * moment it can serve it again rather than staying diverted out of habit.
   * Yields to a higher-priority account the same way the current account does.
   */
  _divertedFor(model, advisorModel = null, exclude = null) {
    if (!model) return null;
    const idx = this.routeCursors.get(this._cursorKey(model, advisorModel));
    const account = idx != null ? this.accounts[idx] : null;
    if (!account || account.index === this.currentIndex || exclude?.has(account.index)) return null;
    if (!this._isAvailable(account, model, advisorModel)) return null;
    return this._preemptedBy(account, model, advisorModel, exclude) ? null : account;
  }

  /** The account this route was serving from before the current selection, or
   * null when it has none — used to tell a rotation from ordinary routing.
   *
   * Before a route has its own cursor, the global one stands in, but only when
   * it names an account the route could have used: a cursor left on another
   * route's account was never this route's position, so moving off it is not a
   * rotation. */
  _previousCursor(model, advisorModel = null) {
    const recorded = this.routeCursors.get(this._cursorKey(model, advisorModel));
    if (recorded != null) return recorded;
    const current = this.accounts[this.currentIndex];
    return current && this._routeAllows(current, model) ? current.index : null;
  }

  /**
   * The config key is provisional: #176 proposes a `routingStrategy` enum for
   * the adjacent drain-concentration problem, and a value such as `"expiry"` is
   * a plausible home for this behaviour. Enabling changes which accounts
   * selection considers, so only a literal `true` turns it on and a hand-edited
   * `"false"` reads as off. `tolerance` is not coerced, because an explicit 0 is
   * a meaningful setting that clamps to 1, the strictest band.
   */
  setExpiryRouting(cfg) {
    const c = cfg || {};
    const wasWatching = !!(this.expiryRouting?.enabled && this.expiryRouting?.preempt);
    this.expiryRouting = {
      enabled: c.enabled === true,
      tolerance: typeof c.tolerance === 'number' && Number.isFinite(c.tolerance)
        ? Math.max(1, c.tolerance)
        : 1.5,
      preempt: typeof c.preempt === 'boolean' ? c.preempt : true,
      sessionBurn: normalizeSessionBurn(c.sessionBurn),
      weeklyBurn: normalizeWeeklyBurn(c.weeklyBurn),
    };
    // Nothing survives the knob being off: every observation is dropped when
    // preemption stops and none is written while it is off, so no mechanism
    // state outlives a disabled interval. Turning it back on takes a first
    // reading for everything the fleet is sticky on, which can discard nothing
    // and buys the roll between the reload and the fleet's next request.
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) {
      this._currentObs = null;
      this.sessionTracker.clearObservations();
      return;
    }
    // Re-applying the same setting, which every config reload does, must not
    // re-read anything. Redundant with _firstSightOn's own refusal to overwrite
    // an existing reading, and kept because the two say different things: "only
    // the transition seeds" and "an aim never overwrites".
    if (wasWatching) return;
    const current = this.accounts[this.currentIndex];
    if (current) this._firstSightOn(this._currentObs ??= { idx: null, windows: new Map(), unescaped: null, gen: 0 }, current);
    for (const { sessionId, bucket, idx } of this.sessionTracker.livePins()) {
      this._firstSightOn(this.sessionTracker.refsFor(sessionId, bucket, true), this.accounts[idx]);
    }
  }

  /** Enable or disable automatic cross-provider fallback when all accounts of a provider are exhausted. */
  setCrossProviderFallback(enabled) {
    this.crossProviderFallback = !!enabled;
  }

  /**
   * The weekly bucket whose utilization and reset are read together for `model`
   * on this account: the family's own when it reports one, the shared weekly
   * otherwise, decided by presence of the utilization and only that. Not wired
   * into `_governingWeeklyReset`, whose own shared-weekly fallback is the
   * tiebreak's behaviour with the feature off; `_rankedReset` picks between them.
   */
  _governingBucket(account, model) {
    return this._windowForBucket(account, this._weeklyBucketFor(model));
  }

  /**
   * One resolution of which weekly window governs `model`, how spent it is and
   * when it resets, read by the gate, the ratio, the band, the tiebreak and the
   * rollover baseline so no two answer differently. A family with no dedicated
   * bucket may be metered by a scoped one upstream learned for it (#231), which
   * carries its own reset — so the pair travels together, named by `window` so
   * that two families sharing `unified7d` keep separate rollover baselines.
   */
  _governingWindow(account, model) {
    const key = this._governingBucket(account, model);
    const flat = { window: key, utilization: account.quota[key], resetAt: account.quota[`${key}Reset`] };
    if (this._weeklyBucketFor(model) !== 'unified7d') return flat;
    const scoped = this._scopedWeekly(account, model);
    if (scoped?.utilization == null) return flat;
    const scopedWin = { window: `scoped:${modelFamily(model)}`, utilization: scoped.utilization, resetAt: scoped.resetAt };
    if (flat.utilization == null) return scopedWin;
    if (flat.utilization > scoped.utilization) return flat;
    if (flat.utilization < scoped.utilization) return scopedWin;
    // Equally spent, so the clock must choose: the window resetting SOONER runs
    // out first and is the constraint a request meets. Taking the longer one
    // prices the account on quota it will lose before it can spend. Unknown
    // clocks lose to known ones, as everywhere else in the ranking.
    if (flat.resetAt == null) return scopedWin;
    if (scopedWin.resetAt == null) return flat;
    return scopedWin.resetAt < flat.resetAt ? scopedWin : flat;
  }

  /**
   * Expiry pressure of `account` for `model`: headroom in the governing weekly
   * bucket per second until that bucket resets. Headroom alone ignores expiry
   * and reset time alone steers into nearly-drained accounts; the ratio captures
   * both. Weekly only — a 5h denominator is ~30x smaller and would numerically
   * drown the weekly horizons this ordering exists to respect, so the 5h bucket
   * stays an availability gate (`_isNearQuota`). Null when either half is unknown.
   */
  _expiryPressure(account, model = null, now = Date.now()) {
    const pressure = this._pressureVariant(account, model, now);
    switch (pressure.kind) {
      case 'known': return pressure.value;
      case 'absent': return null;
      default: return assertNever(pressure, '_expiryPressure');
    }
  }

  /**
   * The same pressure in the decision layer's own encoding, absence and all.
   * `_expiryPressure` publishes `null` where this says `absent`, because the
   * status payload's `pressure` field is a number. One implementation, so the
   * published figure and the routing decision cannot define the word differently.
   */
  _pressureVariant(account, model = null, now = Date.now()) {
    const [snapshotAccount] = this._bandSnapshot([account], model, now).accounts;
    return pressureOf(snapshotAccount, now);
  }

  /**
   * Each candidate's pressure as a sort key, positionally aligned with
   * `candidates`. With the knob off the term is absent for every account, so it
   * is inert rather than special-cased: the disabled path is the plain term
   * order and not a branch someone has to keep correct.
   */
  _rankedPressures(candidates, model, now) {
    if (!this.expiryRouting.enabled) {
      return candidates.map(() => pressureRank({ kind: 'absent', reason: 'expiry-routing-off' }));
    }
    return this._bandSnapshot(candidates, model, now).accounts
      .map(a => pressureRank(pressureOf(a, now)));
  }

  /**
   * Which of these candidates is known to be nearly spent, as a leading sort
   * term. A bounded absence is not an unknown: its spend is reported, and
   * admitting it as discovery would let an account measured at 95% spent win on
   * having fewer sessions, since load is compared before pressure. It is still
   * selected when nothing above the floor is available, which keeps its window
   * discoverable, and an account with no reading at all is never held off.
   */
  _belowBandFloor(candidates, model, now) {
    if (!this.expiryRouting.enabled) return candidates.map(() => 0);
    const snapshot = this._bandSnapshot(candidates, model, now);
    const decision = decideBand(snapshot);
    const bounds = snapshot.accounts.map(a => {
      const pressure = pressureOf(a, now);
      return pressure.kind === 'absent' ? pressure.lowerBound ?? null : null;
    });
    // Unknown is not zero: the band returns passthrough when no account has a
    // measured pressure, and reading that as "nothing to hold off" would zero
    // the term on a fleet where every account is clockless. With no band floor
    // the best bound is the bar instead, so an account measured below it waits
    // behind the ones that are not.
    const floor = decision.kind === 'banded'
      ? decision.floor
      : Math.max(...bounds.filter(b => b != null), -Infinity);
    if (!Number.isFinite(floor)) return candidates.map(() => 0);
    return bounds.map(b => (b != null && b < floor ? 1 : 0));
  }

  /**
   * The reset both selection loops break an otherwise-exact tie on, and unknown
   * sorts first either way. With expiry routing on it is the governing window's
   * own reset, the one the gate and the ratio just used: `_governingWeeklyReset`
   * prefers the named `${bucket}Reset`, which for a family metered by a learned
   * scoped bucket is the shared weekly — a clock nothing else in the decision
   * consulted. With the knob off it is `_governingWeeklyReset` unconditionally.
   */
  _rankedReset(account, model) {
    return this._rankingReset(account, model) || -Infinity;
  }

  /**
   * The same order, before the unknown-sorts-first coercion. The session-reset
   * switch needs the order and not the coercion: it treats an account whose
   * weekly it has never read as ineligible rather than as the soonest, the
   * opposite of the probe bias a selection tiebreak wants. Both callers come
   * through here so the two cannot rank on different clocks. Null means "not
   * known here", never "resets at the epoch".
   */
  _rankingReset(account, model) {
    if (!this.expiryRouting.enabled) return this._governingWeeklyReset(account, model);
    return this._governingWindow(account, model).resetAt ?? null;
  }

  /**
   * The accounts a selection pass may choose from: everything eligible for this
   * request, narrowed to the top pressure band when expiry routing is on.
   * `_isAvailable` excludes accounts at or above the switch threshold. Shared by
   * both selection loops so they cannot disagree on the candidate set.
   */
  _bandedCandidates(exclude = null, model = null, advisorModel = null) {
    const now = Date.now();
    const rawAvailable = this.accounts.filter(a => !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel));
    if (rawAvailable.length === 0) return [];
    const { pool, antiStarvationFallback } = this._applyDrainAndPreferences(rawAvailable, model, now);
    if (antiStarvationFallback) {
      return pool.length > 0 ? [pool[0]] : [];
    }
    let available = pool;
    if (available.length > 1) {
      const minPrio = Math.min(...available.map(a => a.priority || 0));
      const topTier = available.filter(a => (a.priority || 0) === minPrio);
      const burnFirst = topTier.filter(a => a.routingPolicy === 'burn-first' || a.routingPolicy === 'burn_first');
      if (burnFirst.length > 0) {
        available = burnFirst.concat(available.filter(a => (a.priority || 0) > minPrio));
      }
    }
    // Burn rules: quota that is about to be lost is worth spending first. The
    // weekly window outranks the 5h one (it is far larger), and the session rule
    // only chooses among accounts the weekly band admits, so it can never pull
    // traffic off an account whose week is expiring faster. Only the best
    // priority tier is considered, so operator priority still wins.
    if (available.length > 1) {
      const weekly = this._weeklyBurnCandidate(available, model);
      if (weekly) return [weekly];
      const banded = this._topPressureBand(available, model);
      const session = banded.length > 1 ? this._sessionBurnCandidate(banded, model) : null;
      return session ? [session] : banded;
    }
    return this._topPressureBand(available, model);
  }

  /** The top-tier account `decideWeeklyBurn` picks from `available`, or null. */
  _weeklyBurnCandidate(available, model, now = Date.now()) {
    const config = this.expiryRouting.weeklyBurn;
    if (!config?.enabled) return null;
    // Across priority tiers unless configured otherwise: operator priority says
    // who is preferred, not that a fallback's expiring week should be wasted.
    const minPrio = Math.min(...available.map(a => a.priority || 0));
    const tier = config.crossPriority ? available : available.filter(a => (a.priority || 0) === minPrio);
    const decision = decideWeeklyBurn({
      now,
      config,
      accounts: tier.map(a => {
        const w = this._governingWindow(a, model);
        return { index: a.index, weeklyUtilization: w.utilization ?? null, weeklyResetAt: w.resetAt ?? null };
      }),
    });
    return decision.kind === 'burn' ? tier.find(a => a.index === decision.index) ?? null : null;
  }

  /** The weekly-burn account a session pinned (or the walk parked) on `holder`
   * should move to, or null when it should stay. Honors `preemptPinned`. */
  _weeklyBurnTarget(holder, exclude, model, advisorModel) {
    if (!this.expiryRouting.weeklyBurn?.preemptPinned) return null;
    const available = this.accounts.filter(a => !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel));
    if (available.length < 2) return null;
    const target = this._weeklyBurnCandidate(available, model);
    return target && target.index !== holder.index ? target : null;
  }

  /** The top-tier account `decideSessionBurn` picks from `available`, or null. */
  _sessionBurnCandidate(available, model, now = Date.now()) {
    const config = this.expiryRouting.sessionBurn;
    if (!config?.enabled) return null;
    const minPrio = Math.min(...available.map(a => a.priority || 0));
    const tier = available.filter(a => (a.priority || 0) === minPrio);
    const decision = decideSessionBurn({
      now,
      config,
      accounts: tier.map(a => ({
        index: a.index,
        priority: a.priority || 0,
        sessionUtilization: a.quota.unified5h ?? null,
        sessionResetAt: a.quota.unified5hReset ?? null,
        weeklyUtilization: this._governingWindow(a, model).utilization ?? null,
      })),
    });
    return decision.kind === 'burn' ? tier.find(a => a.index === decision.index) ?? null : null;
  }


  /**
   * The accounts selection may choose from when expiry routing is on: those
   * within `tolerance` (a ratio, >= 1) of the best pressure in the top priority
   * tier. Band membership rather than a raw sort keeps the comparison
   * transitive, lets distributeSessions spread load across the admitted set
   * (#109), and gives hysteresis for free. A non-empty input never bands to
   * empty.
   */
  _topPressureBand(candidates, model = null) {
    // One clock for the whole band, as in _pickLeastLoaded.
    const decision = decideBand(this._bandSnapshot(candidates, model, Date.now()));
    switch (decision.kind) {
      case 'passthrough': return candidates;
      case 'banded': {
        const byIndex = new Map(candidates.map(a => [a.index, a]));
        return decision.keep.map(i => byIndex.get(i)).filter(Boolean);
      }
      default: return assertNever(decision, '_topPressureBand');
    }
  }

  /**
   * The band decision's view of a candidate set. Reads the accounts and the
   * config; the decision itself reads neither. `now` is an argument so a caller
   * can ask what the band makes of some other instant. Both halves of each
   * account's ratio come from the ONE window `_governingWindow` resolves.
   */
  _bandSnapshot(candidates, model, now) {
    return {
      now,
      enabled: !!this.expiryRouting.enabled,
      tolerance: this.expiryRouting.tolerance,
      accounts: candidates.map(a => {
        const { utilization: used, resetAt: reset } = this._governingWindow(a, model);
        return {
          index: a.index,
          priority: a.priority || 0,
          // Present but not a number passes through as NaN so `pressureOf` can
          // name it `utilization-not-finite`; coercing to null would report it
          // as a window nobody has reported yet, which wants a different action.
          utilization: typeof used === 'number' ? used : (used == null ? null : NaN),
          resetAt: typeof reset === 'number' && reset ? reset : null,
        };
      }),
    };
  }

  /**
   * Has the governing window of this sticky choice rolled over since a request
   * was last found resting on it? A reading is written only where a request
   * ARRIVES to find the choice on an account outside its own tried set; an aim
   * writes only where nothing is lost, since the aimed request may never arrive.
   * Nothing here releases a held roll: arriving is not being served, and only a
   * served attempt carrying this observation's stamp releases one.
   */
  _restOn(obs, account, model) {
    if (obs.idx !== account.index) {
      // The traffic has moved, so this takes the reading that makes this
      // account's rolls visible while holding the roll it was pushed off:
      // `_firstSightOn` hands that back, and every cursor or pin move goes
      // through `_setCurrent` or `recordSession`, so a fail-back has been
      // offered it before any request reaches here.
      const leaving = obs.idx == null ? null : this.accounts[obs.idx];
      if (leaving && this._anyJumped(obs.windows, leaving)) {
        obs.unescaped = { idx: obs.idx, windows: obs.windows };
      }
      // Established whole, from every window the account presents, so a window
      // that comes back is a first sight rather than a stale value read as a jump.
      this._moveObs(obs, account.index);
      obs.windows = new Map(Object.entries(this._accountWindows(account)));
      return;
    }
    const win = this._governingWindow(account, model);
    // Redundant with _jumped's own null check, and kept because "there is
    // nothing to record" says something different from "what was recorded is
    // unusable".
    if (win.resetAt == null) return;
    // NEVER FORWARD OVER A ROLL THIS CHOICE HAS NOT ESCAPED. The window has
    // jumped since the reading was taken, so the preemption did not stick.
    // Advancing would adopt the week the account just gained and park the fleet
    // on its furthest-dated account. Leave it, and the next request asks again.
    if (this._jumped(obs.windows, win)) return;
    // Only the window this request was governed by is ADVANCED; this request is
    // not evidence about the others. A reading that never freshens still detects
    // the next roll, measured from a value further back rather than a wrong one.
    obs.windows.set(win.window, win.resetAt);
    // A window with no entry at all is different: it has appeared on the account
    // since the reading was taken, most often a learned scoped bucket upstream
    // has just reported. Taking it now discards nothing, and is the difference
    // between seeing that window's first roll and never seeing it.
    for (const [window, reset] of Object.entries(this._accountWindows(account))) {
      if (!obs.windows.has(window)) obs.windows.set(window, reset);
    }
  }

  /**
   * The one write an aim may make, and it must discard nothing: a choice that
   * has never named an account has no roll to forget, and a reading whose
   * account has not rolled forfeits no event by moving. Refused is the case the
   * design turns on — a reading whose account HAS rolled while its traffic has
   * not come to rest elsewhere, the fail-back's only protection. The test is
   * whether ANY window rolled, since an aim discards the whole reading at once.
   */
  _firstSightOn(obs, account) {
    if (!obs || !account) return;
    if (obs.idx != null && obs.idx !== account.index) {
      // A fail-back reaches its origin through a cursor move rather than a rest:
      // the pass returning the traffic finds the cursor still on the account
      // that refused it, so _restOn never sees the arrival. The held roll is
      // given back here, to the account that still owes it.
      if (obs.unescaped?.idx === account.index) {
        this._moveObs(obs, account.index);
        obs.windows = obs.unescaped.windows;
        obs.unescaped = null;
        return;
      }
      if (this._anyJumped(obs.windows, this.accounts[obs.idx])) return;
    } else if (obs.idx != null) {
      return;
    }
    this._moveObs(obs, account.index);
    obs.windows = new Map(Object.entries(this._accountWindows(account)));
  }

  /**
   * The stamp scopes a confirmation: a request that selected before this move,
   * or after a later one, carries a different one and is no evidence here.
   */
  _moveObs(obs, index) {
    obs.idx = index;
    obs.gen = ++this._obsGen;
  }

  /** Has ANY window this reading holds rolled over on the account it was taken
   * on? Enumerated over what the ACCOUNT presents now rather than what the
   * reading holds: a window gained since the reading was taken has no entry to
   * compare and is a first sight, which `_jumped` reports as no jump. */
  _anyJumped(reading, account) {
    if (!reading || !account) return false;
    for (const [window, resetAt] of Object.entries(this._accountWindows(account))) {
      if (this._jumped(reading, { window, resetAt })) return true;
    }
    return false;
  }

  /**
   * The generation stamps a request selects under. Read BEFORE the walk: a move
   * the walk makes is the request arriving, not finding traffic already at rest,
   * and only the latter can confirm a stay. Null with the knob off.
   */
  observedGeneration(sessionId = null, model = null) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return null;
    const bucket = sessionId ? this._weeklyBucketFor(model) : null;
    const pin = sessionId ? this.sessionTracker.refsFor(sessionId, bucket) : null;
    return { current: this._currentObs?.gen ?? null, pin: pin?.gen ?? null, bucket };
  }

  /**
   * Release the roll a preemption pushed traffic off, on the evidence that the
   * destination SERVED a request sent there, with a status below 400. Arriving
   * is not that evidence, and releasing on it leaves the fail-back nothing.
   */
  confirmStay(account, carried, sessionId = null, provider = null) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    if (!account || !carried) return;
    // One observation slot is shared by every provider, so the roll it holds and
    // the success offered for it can belong to different fleets. The REQUEST's
    // provider settles it, and a confirmation naming no fleet settles nothing.
    const held = this._currentObs?.unescaped;
    if (held && provider && providerOf(this.accounts[held.idx]) === provider) {
      this._releaseHeld(this._currentObs, account, carried.current);
    }
    if (sessionId) {
      // The bucket comes from the stamp, since a route edit reaches the running
      // table before the response does. Ungated, because a session's own
      // observation cannot name an account it never selected.
      this._releaseHeld(this.sessionTracker.refsFor(sessionId, carried.bucket), account, carried.pin);
    }
  }

  /**
   * Clear one observation's held roll, only where the request confirms the stay
   * it selected under. Another account, or any move since, is a different stay.
   */
  _releaseHeld(obs, account, carried) {
    if (!obs || carried == null) return;
    if (obs.idx !== account.index || obs.gen !== carried) return;
    obs.unescaped = null;
  }

  /** The reading for the sticky CURRENT account, taken at the top of a selection
   *  pass, before anything in that pass can move the cursor. */
  _restOnCurrent(exclude, model) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    const resting = this.accounts[this.currentIndex];
    if (!resting || exclude?.has(resting.index)) return;
    this._currentObs ??= { idx: null, windows: new Map(), unescaped: null, gen: 0 };
    this._restOn(this._currentObs, resting, model);
  }

  /** The same reading for a SESSION's pin on the bucket this request is governed
   *  by, by the same rule. Created on demand: a session that has never been
   *  pinned has nothing to observe, and one whose pin this request has already
   *  tried is looking at a failed attempt rather than a resting place. */
  _restOnPin(sessionId, bucket, exclude, model) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, bucket);
    if (pinIdx == null || exclude?.has(pinIdx)) return;
    const account = this.accounts[pinIdx];
    if (!account) return;
    const obs = this.sessionTracker.refsFor(sessionId, bucket, true);
    if (!obs) return;
    this._restOn(obs, account, model);
  }

  /** Has this session's pin rolled over since traffic was last found resting on
   *  it? Scoped to the window `_governingWindow` names, so one family's roll is
   *  not read from another's clock, and to the account the observation names: a
   *  reading taken on one account is not evidence about another. */
  _pinRolledOver(sessionId, pinned, model) {
    const obs = this.sessionTracker.refsFor(sessionId, this._weeklyBucketFor(model));
    if (!obs || obs.idx !== pinned.index) return false;
    return this._jumped(obs.windows, this._governingWindow(pinned, model));
  }

  /** As _pinRolledOver, for the global current account. */
  _currentRolledOver(current, model) {
    const obs = this._currentObs;
    if (!obs || obs.idx !== current.index) return false;
    return this._jumped(obs.windows, this._governingWindow(current, model));
  }

  /** The comparison itself. Absent on either side is not a jump: a window
   * nothing has read yet, an account with no observation, and one the account is
   * not reporting right now are three different absences, which is why each is
   * checked rather than left to a NaN comparison. The threshold is not redundant
   * either: a window re-reported slightly later has not rolled. */
  _jumped(reading, win) {
    if (!reading) return false;
    const seen = reading.get(win.window);
    if (seen == null || win.resetAt == null) return false;
    return win.resetAt - seen > ROLLOVER_MIN_JUMP_MS;
  }

  /**
   * A rollover fired and the request stayed. Without a line the log reads the
   * same whether nothing rolled over or a rollover cannot resolve, the one
   * failure this feature can have that looks like it working. The reason comes
   * from eligibility, not from which of the re-rank's two ways of saying "stay"
   * it took: an account can be barred with no threshold behind it. This map is
   * log-grade and never decides a preemption.
   */
  _noteHeldRollover(account, model, advisorModel = null, exclude = null) {
    const window = this._governingWindow(account, model).window;
    const elsewhere = this.accounts.some(a => a.index !== account.index
      && !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel));
    const reason = elsewhere ? 'ranks-best' : 'none-eligible';
    const key = `${account.index}:${window}:${reason}`;
    const now = Date.now();
    if (now < (this._rolloverHeldLogAt.get(key) || 0)) return;
    this._recordRolloverLog(key, now + 60_000, now);
    console.log(`[AgentLB] Account "${account.name}" rolled over its ${window} window ${this._heldRolloverReason(reason)}`);
  }

  /** The half of the held-rollover line that says which of the two cases it is. */
  _heldRolloverReason(reason) {
    switch (reason) {
      case 'none-eligible': return 'but no eligible account can take that traffic — still routing there';
      case 'ranks-best': return 'and still ranks best for it — staying there';
      default: return assertNever(reason, '_noteHeldRollover');
    }
  }

  /** The window a request bucket actually resolves to on this account: its own
   * when the account reports that family's utilization, the shared weekly
   * otherwise. Presence of the utilization decides it, matching _governingWeekly's
   * fallback, so the baseline a rollover is measured against names the window
   * the pressure was read from. */
  _windowForBucket(account, bucket) {
    if (bucket === 'unified7d') return bucket;
    return account.quota[bucket] == null ? 'unified7d' : bucket;
  }

  /** Every bucket a request could be governed by here: the model families' own
   * weekly buckets and the shared one, plus whatever a configured route's
   * `bucket` override names — an override can make _weeklyBucketFor return a
   * bucket the family table never mentions. */
  _windowKeys() {
    const keys = new Set(WEEKLY_BUCKET_KEYS);
    for (const route of this.routes) if (route.bucket) keys.add(route.bucket);
    return keys;
  }

  /**
   * Every named window this account presents, as { windowName: reset }. Both
   * spaces are walked because neither alone is complete: a bucket-only walk
   * cannot name `scoped:opus`, since no bucket is named for Opus. Scoped windows
   * are recorded whether or not they currently bind, because one that starts
   * binding later would otherwise be first-sighted on the very request that
   * should have caught it rolling.
   */
  _accountWindows(account) {
    const out = {};
    for (const bucket of this._windowKeys()) {
      const window = this._windowForBucket(account, bucket);
      const reset = account.quota[`${window}Reset`];
      if (reset != null) out[window] = reset;
    }
    const scoped = account.quota.scopedWeekly;
    if (scoped && typeof scoped === 'object') {
      for (const [family, b] of Object.entries(scoped)) {
        if (b?.resetAt != null) out[`scoped:${family}`] = b.resetAt;
      }
    }
    return out;
  }

  /** The first configured route whose globs match `model`, or null. */
  _routeForModel(model) {
    if (!model || !this.routes?.length) return null;
    return this.routes.find(r => r.match.some(g => modelGlobMatches(g, model))) || null;
  }

  /** The weekly quota bucket that governs `model` — a matching route's `bucket`
   * override wins, otherwise the model family's default bucket. */
  _weeklyBucketFor(model) {
    const route = this._routeForModel(model);
    return route?.bucket || weeklyBucketForModel(model);
  }

  /** Whether `account` may serve `model`. A matching route with an `accounts`
   * list is exclusive (only listed accounts, by name or index). With no matching
   * route — or a route that lists no accounts — it falls back to the per-account
   * `models` ownership claim (deprecated — use `routes` instead). */
  _routeAllows(account, model) {
    const grokAccount = isGrokAccount(account);
    const grokModel = isGrokModel(model);
    if (grokAccount && !grokModel) return false;
    const route = this._routeForModel(model);
    if (route && route.accounts.length) {
      return route.accounts.includes(account.name) || route.accounts.includes(String(account.index));
    }
    return this._accountOwnsModel(account, model);
  }

  /** @deprecated Use `routes` with an `accounts` list instead.
   *  Unclaimed Grok models prefer the xAI preset. Other unclaimed models are available to any account. */
  _accountOwnsModel(account, model) {
    for (const a of this.accounts) {
      if (a.models && a.models.some(m => modelMatches(m, model))) {
        // Some other account owns this model — this account must own it too.
        return !!(account.models && account.models.some(m => modelMatches(m, model)));
      }
    }
    // Use the xAI preset for unclaimed Grok models.
    if (isGrokModel(model) && this.accounts.some(isGrokAccount)) return isGrokAccount(account);
    return true;
  }

  /**
   * The routing table for display: every configured route plus an ephemeral,
   * auto-created route for each model family that some account meters with its
   * own weekly bucket but no configured route already covers. Auto-created routes
   * carry `autocreated: true` and are never persisted — they simply surface the
   * per-model quota the server already respects. Each route lists the accounts it
   * can use with a live eligibility flag, plus `target`: the one account it would
   * pick right now. Everything here is derived for display and thrown away — the
   * entries are fresh objects, never the stored (persisted) route definitions.
   */
  getRoutes() {
    const out = this.routes.map(r => ({
      name: r.name, match: r.match, bucket: r.bucket, color: r.color || null, autocreated: false,
      pinned: this._pinnedName(r.name),
      accounts: this._routeAccountsView(r),
      target: this._routeTarget(sampleModelFor(r)),
    }));

    const detected = [];
    if (this.accounts.some(a => a.quota.unified7dFable != null)) {
      detected.push({ name: 'fable', match: ['*fable*'], sample: 'claude-fable-5' });
    }
    if (this.accounts.some(a => a.quota.unified7dSonnet != null)) {
      detected.push({ name: 'sonnet', match: ['*sonnet*'], sample: 'claude-sonnet-4-6' });
    }
    for (const d of detected) {
      if (this._routeForModel(d.sample)) continue; // already covered by a configured route
      out.push({
        name: d.name, match: d.match, bucket: null, color: null, autocreated: true,
        pinned: this._pinnedName(d.name),
        accounts: this.accounts.map(a => ({ name: a.name, eligible: this._isAvailable(a, d.sample) })),
        target: this._routeTarget(d.sample),
      });
    }
    return out;
  }

  /** The name of the account a request for `model` would land on right now, or
   * null when nothing can serve it (every candidate disabled, spent or excluded). */
  _routeTarget(model) {
    const idx = this.previewRouteIndex(model);
    return idx == null ? null : (this.accounts[idx]?.name ?? null);
  }

  /** The name of the account this route is manually pinned to, or null. */
  _pinnedName(routeName) {
    const idx = this.routePins.get(routeName);
    return idx == null ? null : (this.accounts[idx]?.name ?? null);
  }

  /** Accounts a configured route can use (all accounts when it lists none), each
   * with a live eligibility flag for a representative model of the route. */
  _routeAccountsView(route) {
    const sample = sampleModelFor(route);
    const inRoute = a => !route.accounts.length
      || route.accounts.includes(a.name) || route.accounts.includes(String(a.index));
    return this.accounts.filter(inRoute).map(a => ({ name: a.name, eligible: this._isAvailable(a, sample) }));
  }

  /** A representative model id for a route name (configured or auto fable/sonnet),
   * used to test route-allowance when pinning. Null for an unknown route. */
  _routeSample(routeName) {
    const r = this.routes.find(x => x.name === routeName);
    if (r) return r.match[0]?.replace(/\*/g, '') || 'model';
    if (routeName === 'fable') return 'claude-fable-5';
    if (routeName === 'sonnet') return 'claude-sonnet-4-6';
    return null;
  }

  /**
   * Manually pin a route to an account (ephemeral runtime override). Rejects an
   * account the route's exclusivity/ownership rules disallow. Pinning an account
   * that is merely near-quota/throttled is allowed — it acts as a preference and
   * routing falls back to best-available until the pinned account is eligible.
   * Returns { ok, reason? }.
   */
  setRoutePin(routeName, accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account) return { ok: false, reason: 'no such account' };
    const sample = this._routeSample(routeName);
    if (sample && !this._routeAllows(account, sample)) {
      return { ok: false, reason: `route "${routeName}" does not allow "${account.name}"` };
    }
    this.routePins.set(routeName, accountIndex);
    return { ok: true };
  }

  clearRoutePin(routeName) { this.routePins.delete(routeName); }

  /** The account a route is pinned to, or null. */
  getRoutePin(routeName) {
    const idx = this.routePins.get(routeName);
    return idx == null ? null : (this.accounts[idx] || null);
  }

  /** The manually-pinned account governing `model`, if any: a configured route's
   * pin wins, else an auto fable/sonnet family pin (only when no configured route
   * covers the model). For an advisor request the executor's pin wins (it is the
   * bulk of the spend); the advisor model's pin applies only when nothing pins
   * the executor. Returns null when nothing is pinned for this model. */
  _pinnedAccountForModel(model, advisorModel = null) {
    return this._pinnedFor(model)
      || (advisorModel ? this._pinnedFor(advisorModel) : null);
  }

  _pinnedFor(model) {
    if (!model || !this.routePins.size) return null;
    const route = this._routeForModel(model);
    if (route) {
      const idx = this.routePins.get(route.name);
      return idx == null ? null : (this.accounts[idx] || null);
    }
    for (const name of ['fable', 'sonnet']) {
      if (this.routePins.has(name) && modelGlobMatches(`*${name}*`, model)) {
        return this.accounts[this.routePins.get(name)] || null;
      }
    }
    return null;
  }

  /**
   * Clear any quota counters whose reset time has passed. Cheap and safe to
   * call frequently (e.g. from the TUI render loop) — once a counter is cleared
   * it stays null until the next upstream response repopulates it, so the
   * "reset" log fires at most once per window.
   * @returns {{changed: boolean, session: boolean}} what was cleared.
   */
  _clearExpiredQuotas(account) {
    const q = account.quota;
    const now = Date.now();
    let changed = false;
    let session = false;

    // Clear expired unified quotas
    if (q.unified5h != null && q.unified5hReset && now >= q.unified5hReset) {
      console.log(`[AgentLB] Account "${account.name}" session quota reset`);
      // Recorded on the account, not just returned. _clearExpiredQuotas is
      // reached from two directions — refreshExpiredQuotas on the request path,
      // which runs the session-reset switch rule, and _isNearQuota via
      // unavailableReason, which getStatus calls for every account on every
      // read. Whichever noticed first used to consume the event, so with a
      // dashboard polling every 5s the rule almost never ran (#275). The flag
      // outlives the observation: only refreshExpiredQuotas clears it, and with
      // the feature on only when a request drives that call.
      account.sessionResetPending = true;
      q.unified5h = null;
      q.unified5hReset = null;
      // `rejected` describes the shared buckets and this is one of them: a
      // 5-hour rejection must not outlive the 5-hour window it was about.
      q.unifiedStatus = null;
      q.unifiedStatusSeenAt = null;
      changed = true;
      session = true;
    }
    if (q.unified7d != null && q.unified7dReset && now >= q.unified7dReset) {
      console.log(`[AgentLB] Account "${account.name}" weekly quota reset`);
      q.unified7d = null;
      q.unified7dReset = null;
      q.unifiedStatus = null;
      q.unifiedStatusSeenAt = null;
      changed = true;
    }
    if (q.unified7dSonnet != null && q.unified7dSonnetReset && now >= q.unified7dSonnetReset) {
      q.unified7dSonnet = null;
      q.unified7dSonnetReset = null;
      q.unified7dSonnetSeenAt = null;
      changed = true;
    }
    if (q.unified7dFable != null && q.unified7dFableReset && now >= q.unified7dFableReset) {
      q.unified7dFable = null;
      q.unified7dFableReset = null;
      q.unified7dFableSeenAt = null;
      changed = true;
    }

    // A family bucket is refreshed ONLY by upstream evidence for that family:
    // the `7d_oi` headers ride on Fable responses (they are absent from every
    // other model's response), and the Sonnet bucket comes from the usage
    // endpoint — an opt-in probe that is off by default. So once such a bucket
    // reads spent, selection stops sending that family to the account, which is
    // also the only thing that could have corrected the reading: it seals itself
    // in until its cached reset passes, up to a week of lockout on an account
    // whose real family quota reset long ago (issue #167).
    //
    // A spent family reading is therefore trusted only while it is fresh. Past
    // the staleness floor it is cleared, the family falls back to the shared
    // weekly bucket, and the next request of that family re-establishes the
    // truth from real headers — a 429 re-arms the gate with a fresh reading and
    // a fresh timestamp, so a genuinely spent bucket costs one rejected request
    // per account per window and no more. A reading with headroom is left alone:
    // it gates nothing, so it cannot seal anything in.
    for (const { key, label } of FAMILY_WEEKLY_BUCKETS) {
      if (q[key] == null || q[key] < this.thresholdFor(key)) continue;
      const seenField = `${key}SeenAt`;
      // Unknown age (restored from an older state file, or set by a path that
      // predates the stamp): start the clock now rather than clearing at once,
      // so a reading is never discarded before it has had a window to prove out.
      if (!q[seenField]) { q[seenField] = now; continue; }
      if (now < q[seenField] + this.familyStaleMs) continue;
      console.log(`[AgentLB] Account "${account.name}" ${label} weekly reading is stale — revalidating on the next ${label} request`);
      q[key] = null;
      q[`${key}Reset`] = null;
      q[seenField] = null;
      changed = true;
    }

    // Learned scoped buckets expire with their own window like the dedicated
    // ones do: they are replaced wholesale by the next probe, but with the probe
    // off a spent reading would otherwise gate its family until the next manual
    // probe, however long ago its reset passed.
    if (q.scopedWeekly && typeof q.scopedWeekly === 'object') {
      for (const [family, b] of Object.entries(q.scopedWeekly)) {
        if (b?.resetAt && now >= b.resetAt) { delete q.scopedWeekly[family]; changed = true; }
      }
    }

    // The upstream `unified-status` is a snapshot of the last response, and
    // nothing revalidates it while the account is idle — it is cleared with the
    // weekly bucket above, but that window can be a week out. Acting on a
    // `rejected` that old would bar an account whose quota reset hours ago, so
    // the signal expires on its own and the local buckets decide from there.
    if (q.unifiedStatus != null) {
      if (!q.unifiedStatusSeenAt) q.unifiedStatusSeenAt = now;
      else if (now >= q.unifiedStatusSeenAt + this.statusStaleMs) {
        q.unifiedStatus = null;
        q.unifiedStatusSeenAt = null;
        changed = true;
      }
    }

    // Clear expired standard quotas
    if (q.resetsAt && now >= new Date(q.resetsAt).getTime()) {
      q.tokensRemaining = null;
      q.tokensLimit = null;
      q.requestsRemaining = null;
      q.requestsLimit = null;
      q.resetsAt = null;
      changed = true;
    }

    return { changed, session };
  }

  /**
   * Clear expired quotas across all accounts. Called from the display loop and
   * the request path so a window expiry (e.g. the 5-hour session quota) resets
   * the view instantly rather than waiting for the next request.
   *
   * When an account's session quota resets, it may have become the better
   * choice — switch to it if its weekly limit expires sooner than the current
   * account's (and it still has weekly quota), so we spend the quota closest to
   * refreshing first.
   */
  /**
   * Clear windows whose reset has passed, WITHOUT the session-reset switch.
   *
   * For read paths. refreshExpiredQuotas() also runs _switchOnSessionReset,
   * which moves currentIndex — so calling that from getStatus would let a GET
   * on /agent-lb/status rotate the fleet as a side effect of being read, and
   * a polling dashboard would quietly drive routing.
   */
  sweepExpiredQuotas() {
    for (const account of this.accounts) this._clearExpiredQuotas(account);
  }

  refreshExpiredQuotas(model = null, exclude = null) {
    let changed = false;
    // Gated here rather than at the switch call, because the pending flag is read
    // against it too: with the feature off every reset is consumed on sight.
    const scope = this.expiryRouting.enabled ? exclude : null;
    // THE EXCLUSION SET IS WHAT MARKS A CALL AS A REQUEST'S: the request path
    // hands one on every call, empty included, and the TUI loop, getQuotaSummary
    // and selectActiveAccount hand none. The tests below are the switch's own.
    const canRouteTo = account => account != null
      && !scope.has(account.index) && this._isAvailable(account, model);
    // The cursor's account is one end of every comparison the switch makes, so a
    // request that cannot be sent there settles nothing and leaves the event too.
    const spends = !this.expiryRouting.enabled
      || (scope != null && canRouteTo(this.accounts[this.currentIndex]));
    const sessionReset = [];
    for (const account of this.accounts) {
      const r = this._clearExpiredQuotas(account);
      if (r.changed) changed = true;
      // Clearing windows is a poll's whole job. Spending the event is not.
      if (!spends) continue;
      // The reset belongs to the first request that can act on it, so consuming
      // the flag for one that cannot leaves the next nothing to act on. Read
      // after _clearExpiredQuotas, since before it every account refuses.
      if (scope != null && !canRouteTo(account)) continue;
      // The flag, not r.session: a status read may have cleared the window
      // seconds earlier, and the rule still has to run. Cleared here rather
      // than where the window is, so that a read cannot swallow the event.
      if (account.sessionResetPending) {
        account.sessionResetPending = false;
        sessionReset.push(account);
      }
    }
    // The model reaches the switch only while the feature is on. Handed no
    // model, the switch runs the same `_isAvailable(acc)` it does with the knob
    // off: threading one in would make the disabled path's candidate filter
    // model-scoped, a live routing change on the path that promises none.
    if (sessionReset.length) {
      this._switchOnSessionReset(sessionReset, this.expiryRouting.enabled ? model : null, scope);
    }
    return changed;
  }

  /**
   * Given accounts whose session quota just reset, switch to the one whose
   * weekly limit expires soonest — but only if that is sooner than the current
   * account's weekly limit and the account still has weekly quota to spend.
   */
  _switchOnSessionReset(candidates, model = null, exclude = null) {
    const current = this.accounts[this.currentIndex];
    // Need a known weekly reset on the current account to compare against;
    // if it is unknown we are still probing it, so leave it alone. Read through
    // the ranking so the account is compared on the window that governs THIS
    // request; with the knob off that is the shared weekly.
    const currentReset = current && this._rankingReset(current, model);
    if (!current || currentReset == null) return;

    // Only accounts whose weekly expires sooner than the current one's are
    // candidates: the "and weekly expires sooner" half of what this function is
    // for. Kept separate from the ranking, so the ranking can change without
    // moving the trigger.
    const eligible = [];
    for (const acc of candidates) {
      if (acc.index === this.currentIndex) continue;
      // An account this request cannot be sent to decides nothing about where it
      // goes. Kept here as well as in refreshExpiredQuotas, so a caller that does
      // not filter first gets the same answer.
      if (exclude?.has(acc.index)) continue;
      // Model-scoped, because the request being routed has one: an account whose
      // Fable weekly is spent is still fully usable for Opus, and a switch that
      // ignores the model can install one the model's own picker would refuse.
      // The caller pre-filters on this only with the feature on. With it off,
      // this line alone keeps an account whose weekly is spent out of the switch.
      if (!this._isAvailable(acc, model)) continue; // enough session & weekly quota left
      // Don't demote to a lower-priority (higher value) account on a reset.
      if ((acc.priority || 0) > (current.priority || 0)) continue;
      const weekly = this._rankingReset(acc, model);
      if (weekly == null) continue; // need a known weekly to compare
      if (weekly < currentReset) eligible.push(acc);
    }
    if (!eligible.length) return;

    // One clock for every account compared, the incumbent included, as in
    // _pickLeastLoaded.
    const now = Date.now();
    const field = eligible.concat(current);
    const ranks = this._rankedPressures(field, model, now);
    const rankOf = new Map(field.map((a, i) => [a.index, ranks[i]]));

    let best = null;
    for (const acc of eligible) {
      if (!best) { best = acc; continue; }
      const mine = rankOf.get(acc.index);
      const theirs = rankOf.get(best.index);
      // Highest pressure, then soonest reset — the same order the pick uses,
      // through the same function, so the two cannot disagree about which of two
      // accounts is worth more.
      if (mine < theirs
        || (mine === theirs && this._rankedReset(acc, model) < this._rankedReset(best, model))) best = acc;
    }

    // TWO guards, different properties, neither implying the other. Band
    // membership says the account is worth spending at all. The rank comparison
    // says this switch leaves no strictly better account behind, which
    // membership does not claim once a lower tier passes through unbanded. Both
    // are drawn over what this request can be sent to.
    if (this.expiryRouting.enabled && !this._bandedCandidates(exclude, model).includes(best)) return;
    // Strictly worse than what we are on: stay. Equal keeps the reset tiebreak
    // that got us here, and with expiry routing off every rank is absent and
    // equal, so this cannot fire at all.
    if (rankOf.get(best.index) > rankOf.get(current.index)) return;
    // Aiming, like every other cursor move: the reading was taken before this
    // function ran and is left where it is, so a request pushed off here and
    // failed back onto the same account still finds the roll waiting.
    this._setCurrent(best);
    this._beginRamp(best);
    console.log(`[AgentLB] Account "${best.name}" session quota reset and weekly expires sooner — switching to it`);
  }

  _isNearQuota(account, model = null) {
    const q = account.quota;
    this._clearExpiredQuotas(account);

    // Shared 5-hour bucket gates every request regardless of model.
    if (q.unified5h != null && q.unified5h >= this.thresholdFor('unified5h')) return true;

    // The HIGHER of the weekly bucket that GOVERNS this model and the shared
    // weekly one. Fable and Sonnet meter their own quota, so a spent Fable
    // bucket still bars only Fable and never an Opus or Sonnet request. But
    // family spend also meters into the shared bucket, so an account over its
    // overall cap is barred from the families too, which is what stops it
    // ratcheting further past that cap. When the family bucket isn't reported
    // (e.g. the plan doesn't expose it) the shared one answers alone.
    const weeklyVal = this._governingWeekly(account, model);
    if (weeklyVal != null && weeklyVal >= this.thresholdFor(this._weeklyBucketFor(model))) return true;

    // Standard quotas (API key accounts)
    if (q.tokensLimit != null && q.tokensRemaining != null) {
      const used = 1 - (q.tokensRemaining / q.tokensLimit);
      if (used >= this.thresholdFor('tokens')) return true;
    }

    if (q.requestsLimit != null && q.requestsRemaining != null) {
      const used = 1 - (q.requestsRemaining / q.requestsLimit);
      if (used >= this.thresholdFor('requests')) return true;
    }

    return false;
  }

  /**
   * Pick the best available account by selection order, WITHOUT mutating state:
   *   1. lowest `priority` value (operator-controlled; default 0, lower = preferred)
   *   2. then the account with no known weekly limit — using it lets us
   *      discover its quota
   *   3. then the account with the most expiring quota (headroom per second
   *      until its window resets), when expiry routing is on
   *   4. then the account whose weekly limit expires soonest: that quota is
   *      closest to refreshing, so spending it first preserves accounts whose
   *      weekly window resets further out.
   * With expiry routing off, step 3 is absent for every account and this reduces
   * to the weekly-reset heuristic. Returns the account or null if none are
   * available. Step 3 generalises step 4: at equal headroom soonest reset is
   * highest pressure, and the two part only where a timestamp alone would rank a
   * nearly-drained account resetting in an hour over one holding 20x the quota
   * that expires in ten.
   */
  _pickBestAvailable(exclude = null, model = null, advisorModel = null) {
    let best = null;
    let bestPriority = Infinity;

    const candidates = this._bandedCandidates(exclude, model, advisorModel);
    candidates.forEach((account) => {
      const priority = account.priority || 0;
      // Preserve explicit priority, then stable account order.
      if (priority < bestPriority
          || (priority === bestPriority && account.index < (best?.index ?? Infinity))) {
        bestPriority = priority;
        best = account;
      }
    });
    return best;
  }

  /**
   * Select the active account up front (e.g. on daemon launch, once persisted
   * quota has been restored) so we start on the highest-priority / soonest-
   * resetting account instead of blindly on index 0. Mirrors rotation order.
   * Returns the chosen account, or the existing current one if none are
   * available (the server still starts; requests 429 until a window resets).
   */
  selectActiveAccount() {
    this.refreshExpiredQuotas(); // drop any restored windows that already expired
    const best = this._pickBestAvailable();
    if (!best) return this.accounts[this.currentIndex] || null;
    this._setCurrent(best);
    this._beginRamp(best);
    best.probing = best.quota.unified7dReset == null;
    const wk = best.quota.unified7d != null
      ? `${(best.quota.unified7d * 100).toFixed(1)}% weekly used`
      : 'weekly quota unknown';
    console.log(`[AgentLB] Starting on account "${best.name}" (priority ${best.priority || 0}, ${wk})`);
    this._emitStateChange();
    return best;
  }

  _selectNext(exclude = null, model = null, advisorModel = null) {
    const best = this._pickBestAvailable(exclude, model, advisorModel);
    if (best) {
      const previous = this._previousCursor(model, advisorModel);
      const switched = previous != null && previous !== best.index;
      // A model-scoped exclusion — the current account serves everything but
      // this request (family bucket, cap, route, or the advisor's family) —
      // diverts this request alone. The global cursor stays: the account was
      // chosen, often by hand for a weekly window about to lapse, to be spent by
      // what it can serve, and moving the whole fleet off it for one family's
      // sake undid that on the next request (#276).
      //
      // Through _setCurrent, so a move that DOES happen still records the
      // rollover baseline and ramp bookkeeping the expiry machinery reads.
      // Read before the move: the diversion log names the account being diverted
      // FROM, and _setCurrent would already have changed it.
      const current = this.accounts[this.currentIndex];
      const scoped = this._currentBarredOnlyFor(model, advisorModel, exclude);
      if (!scoped) this._setCurrent(best);
      // If we switched to an account whose weekly quota is still unknown, flag
      // it so we re-evaluate once that quota is learned (see updateQuota).
      best.probing = best.quota.unified7dReset == null;
      if (switched) {
        this._beginRamp(best);
        console.log(scoped
          ? `[AgentLB] Diverting "${safeLine(model, 64)}" to "${best.name}" — "${current.name}" cannot serve it`
          : `[AgentLB] Switched to account "${best.name}"`);
      }
      return best;
    }

    // All accounts unavailable — find the one that resets soonest
    let soonestAccount = null;
    let soonestTime = Infinity;

    for (const account of this.accounts) {
      if (exclude?.has(account.index)) continue;
      // Never resurrect a hard-state account: `disabled` is an operator decision
      // and `error` means the token is broken (needs re-login). Selecting either
      // here would send a live request on an account that must not be used and,
      // below, silently clear its throttle/error state. (Mirrors _isAvailable.)
      if (account.disabled || account.status === 'error') continue;
      // A routed/owned model must not fall back to an ineligible account —
      // neither the executor's nor an advisor's.
      if (model && !this._routeAllows(account, model)) continue;
      if (advisorModel && !this._routeAllows(account, advisorModel)) continue;
      if (this._activeRoutingPolicy?.accountPool?.length
        && !this._accountMatchesAny(account, this._activeRoutingPolicy.accountPool)) continue;
      if (this.capExceeded(account, model)) continue;
      if (!this.circuitBreaker.canServe(stableAccountKey(account), modelFamily(model)).allowed) continue;
      const resetTime = account.rateLimitedUntil
        || account.exhaustedUntil
        || account.quota.unified5hReset
        || account.quota.unified7dReset
        || (account.quota.resetsAt ? new Date(account.quota.resetsAt).getTime() : null);

      if (resetTime && resetTime < soonestTime) {
        soonestTime = resetTime;
        soonestAccount = account;
      }
    }

    if (soonestAccount && soonestTime <= Date.now()) {
      soonestAccount.status = 'active';
      soonestAccount.rateLimitedUntil = null;
      soonestAccount.exhaustedUntil = null;
      this._setCurrent(soonestAccount);
      this._beginRamp(soonestAccount);
      console.log(`[AgentLB] Account "${soonestAccount.name}" reset, switching to it`);
      return soonestAccount;
    }

    return null;
  }

  /**
   * Update an account's quota tracking from upstream response headers.
   */
  /**
   * Apply a Codex response's rate-limit headers.
   *
   * Only fields the response actually stated are assigned: a reading that a
   * given response did not carry must not blank what we already knew, and the
   * catalog fetch carries none at all.
   */
  _updateCodexQuota(account, headers) {
    const parsed = parseCodexQuota(headers);
    const observed = new Set();
    // Header-derived strings are rendered into status and logs, so they are
    // stripped and bounded here rather than trusted from a third-party upstream.
    const plan = parseCodexPlanType(headers);
    if (plan) account.quota.planType = safeLine(plan, 64);

    if (parsed.unified5h != null) account.quota.unified5h = parsed.unified5h;
    if (parsed.unified7d != null) {
      account.quota.unified7d = parsed.unified7d;
      observed.add('unified7d');
    }
    if (parsed.unified5hReset != null) account.quota.unified5hReset = parsed.unified5hReset;
    if (parsed.unified7dReset != null) account.quota.unified7dReset = parsed.unified7dReset;

    // A model-scoped weekly bucket is the counterpart of Anthropic's `7d_oi`
    // Fable bucket: it rides only on responses for that model, so stamp when
    // the reading was taken. That timestamp is what lets a spent bucket be
    // revalidated instead of sealing the account out of the family forever.
    //
    // The slugs are header NAMES, so an upstream can mint as many as it likes;
    // a response never legitimately names more than a handful of families, so
    // the table is capped and the reading not refreshed longest ago makes room.
    const buckets = (account.quota.codexModelBuckets ??= {});
    for (const bucket of parsed.modelBuckets || []) {
      const slug = safeLine(bucket.slug, 64);
      if (!slug) continue;
      if (!(slug in buckets)) {
        while (Object.keys(buckets).length >= MAX_CODEX_MODEL_BUCKETS) {
          const stalest = Object.entries(buckets).sort((a, b) => a[1].seenAt - b[1].seenAt)[0][0];
          delete buckets[stalest];
        }
      }
      buckets[slug] = {
        name: safeLine(bucket.name, 64),
        utilization: bucket.utilization,
        resetAt: bucket.resetAt,
        seenAt: Date.now(),
      };
    }

    // Same handshake as the Anthropic path: the first response that reveals a
    // weekly limit ends probing and asks selection to re-evaluate.
    if (account.probing && account.quota.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
      console.log(`[AgentLB] Learned weekly quota for "${account.name}", re-evaluating selection`);
    }

    this._observeBurnRate(account, observed);

    account.usage.totalRequests++;
    account.usage.lastUsed = new Date().toISOString();

    if (this._isNearQuota(account)) {
      const u5h = account.quota.unified5h;
      const u7d = account.quota.unified7d;
      const fiveHourNear = u5h != null && u5h >= this.switchThreshold;
      const label = fiveHourNear ? '5h' : 'weekly';
      const val = fiveHourNear ? u5h : u7d;
      const pct = val != null ? Math.round(val * 100) : null;
      console.log(`[AgentLB] "${account.name}" near ${label} quota${pct == null ? '' : ` (${pct}%)`}`);
    }

    if (this.isAutoResetEnabled(account)) {
      this.checkAutoReset(account.index, { reason: 'response_headers' }).catch(err => {
        console.warn(`[AgentLB] Auto-reset check failed for "${account.name}": ${err?.message || err}`);
      });
    }
  }

  updateQuota(accountIndex, headers) {
    const account = this.accounts[accountIndex];
    if (!account) return;

    // Codex reports the same information under its own header names, so it is
    // normalised into the very fields the Anthropic path fills. Everything
    // downstream — the switch threshold, reset countdowns, the TUI bars — then
    // works unchanged rather than needing a parallel Codex-shaped path.
    if (providerOf(account) === 'codex') {
      this._updateCodexQuota(account, headers);
      this._emitStateChange();
      return;
    }

    const observed = new Set();
    // Unified rate limits (Claude Max)
    const u5h = parseFloat(headers['anthropic-ratelimit-unified-5h-utilization']);
    const u7d = parseFloat(headers['anthropic-ratelimit-unified-7d-utilization']);
    if (!isNaN(u5h)) account.quota.unified5h = u5h;
    if (!isNaN(u7d)) {
      account.quota.unified7d = u7d;
      observed.add('unified7d');
    }

    // A reset that does not parse is treated as absent, never stored: parseInt
    // of a non-numeric value is NaN, and `now >= NaN` is false forever, so a
    // NaN reset would leave the bucket unclearable and park the account until
    // the next valid response (a third-party upstream can send anything here).
    const r5h = resetHeaderMs(headers['anthropic-ratelimit-unified-5h-reset']);
    const r7d = resetHeaderMs(headers['anthropic-ratelimit-unified-7d-reset']);
    if (r5h != null) account.quota.unified5hReset = r5h;
    if (r7d != null) account.quota.unified7dReset = r7d;

    // Model-scoped weekly bucket — surfaced in headers as `7d_oi` ("7-day,
    // overage included"). On current subscription plans this is the Fable weekly
    // limit (it correlates with the usage endpoint's Fable-scoped weekly bucket).
    // Utilization here is already a 0-1 fraction (can exceed 1 when in overage).
    // These headers ride on Fable responses only, so stamp when the reading was
    // taken: that timestamp is what lets a spent reading be revalidated instead
    // of sealing the account out of the family forever (see _clearExpiredQuotas).
    const u7dOi = parseFloat(headers['anthropic-ratelimit-unified-7d_oi-utilization']);
    if (!isNaN(u7dOi)) {
      account.quota.unified7dFable = u7dOi;
      account.quota.unified7dFableSeenAt = Date.now();
      observed.add('unified7dFable');
    }
    const r7dOi = resetHeaderMs(headers['anthropic-ratelimit-unified-7d_oi-reset']);
    if (r7dOi != null) account.quota.unified7dFableReset = r7dOi;

    // We switched to this account to discover its weekly quota; now that we
    // know it, flag for re-evaluation so selection can pick the best account.
    if (account.probing && account.quota.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
      console.log(`[AgentLB] Learned weekly quota for "${account.name}", re-evaluating selection`);
    }

    // `unified-status` is upstream's verdict on THIS response. A family-cap 429
    // (Fable's `7d_oi` bucket spent) carries `rejected` too, while the shared
    // `5h` and `7d` statuses on the same response still say `allowed`. The
    // family bucket already bars the account for that family (the `7d_oi`
    // reading above, checked by _isNearQuota), and server.js classifies the
    // same 429 as family-only for its retry. Storing the verdict as-is parked
    // the whole account for statusStaleMs after every Fable-cap hit, so haiku
    // and Opus requests failed over as well. When the response says which
    // shared buckets allowed, believe them: a rejection none of them signed is
    // the family's, and the family bucket is its signal.
    const uStatus = headers['anthropic-ratelimit-unified-status'];
    if (uStatus) {
      const s5h = headers['anthropic-ratelimit-unified-5h-status'];
      const s7d = headers['anthropic-ratelimit-unified-7d-status'];
      const sharedSaidAllowed = (s5h || s7d) && s5h !== 'rejected' && s7d !== 'rejected';
      // Rendered into status output, so stripped and bounded like every other
      // header-derived string.
      account.quota.unifiedStatus = uStatus === 'rejected' && sharedSaidAllowed ? 'allowed' : safeLine(uStatus, 32);
      account.quota.unifiedStatusSeenAt = Date.now();
    }

    // Standard rate limits (API key accounts)
    const tokensLimit = parseInt(headers['anthropic-ratelimit-tokens-limit'], 10);
    const tokensRemaining = parseInt(headers['anthropic-ratelimit-tokens-remaining'], 10);
    const tokensReset = headers['anthropic-ratelimit-tokens-reset'];
    const requestsLimit = parseInt(headers['anthropic-ratelimit-requests-limit'], 10);
    const requestsRemaining = parseInt(headers['anthropic-ratelimit-requests-remaining'], 10);
    const requestsReset = headers['anthropic-ratelimit-requests-reset'];

    if (!isNaN(tokensLimit)) account.quota.tokensLimit = tokensLimit;
    if (!isNaN(tokensRemaining)) account.quota.tokensRemaining = tokensRemaining;
    if (!isNaN(requestsLimit)) account.quota.requestsLimit = requestsLimit;
    if (!isNaN(requestsRemaining)) account.quota.requestsRemaining = requestsRemaining;

    // Kept as the RFC 3339 string upstream sent (status renders it), but only
    // one that parses: _clearExpiredQuotas compares `new Date(resetsAt)`, and an
    // unparseable value would never compare true and never clear.
    const resetsAt = resetTimestamp(tokensReset) ?? resetTimestamp(requestsReset);
    if (resetsAt != null) account.quota.resetsAt = resetsAt;

    this._observeBurnRate(account, observed);

    account.usage.totalRequests++;
    account.usage.lastUsed = new Date().toISOString();

    // Log when approaching quota
    if (this._isNearQuota(account)) {
      const pct = account.quota.unified7d != null
        ? (account.quota.unified7d * 100).toFixed(1)
        : account.quota.tokensLimit
          ? ((1 - account.quota.tokensRemaining / account.quota.tokensLimit) * 100).toFixed(1)
          : '?';
      console.log(`[AgentLB] Account "${account.name}" at ${pct}% usage — will switch on next request`);
    }
    this._emitStateChange();
  }

  /**
   * Feed only weekly windows refreshed by this response to the burn learner.
   *
   * Called from all three paths that learn a utilization — response headers
   * (Anthropic and Codex) and the background usage probe — rather than from
   * selection, because a cached family value in a shared-only response is not a
   * fresh observation and must not close or rebaseline that family's sample.
   */
  _observeBurnRate(account, buckets) {
    if (!account) return;
    const q = account.quota;
    const now = Date.now();
    for (const bucket of buckets || []) {
      const scoped = bucket.startsWith('scoped:')
        ? q.scopedWeekly?.[bucket.slice('scoped:'.length)]?.utilization
        : q[bucket];
      if (scoped != null) {
        this.burnRateLearner.observeUtilization(account.index, bucket, scoped, now);
      }
    }
  }

  /**
   * Update cumulative token usage from response body data.
   */
  updateUsage(accountIndex, inputTokens, outputTokens) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    if (inputTokens) account.usage.totalInputTokens += inputTokens;
    if (outputTokens) account.usage.totalOutputTokens += outputTokens;
  }

  /**
   * Record one upstream usage report against the account that served it and the
   * session that asked for it.
   *
   * Separate from `updateUsage` rather than folded into it: that one is on the
   * path every existing caller and test already drives, and this adds a second
   * scope (the session) whose lifetime is not the account's. Keeping them apart
   * means nothing that reads the account totals changes behaviour here.
   *
   * Nothing routes on any of this. Both the account totals and the per-session
   * ones are published for an operator to read and are not consulted by
   * selection.
   */
  recordTokenUsage(accountIndex, sessionId, model, usage, details = {}) {
    if (!usage) return;
    // OpenAI/Codex report cached input inside the input figure
    // (`input_tokens_details.cached_tokens`), unlike Anthropic's separate cache
    // fields. Split it out so cache shows as cache and In + Cache + Out = total.
    const cached = usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens;
    if (Number.isFinite(cached) && cached > 0 && !Number.isFinite(usage.cache_read_input_tokens)) {
      const inKey = Number.isFinite(usage.input_tokens) ? 'input_tokens' : 'prompt_tokens';
      const total = Number.isFinite(usage.total_tokens)
        ? usage.total_tokens
        : (usage[inKey] || 0) + (usage.output_tokens ?? usage.completion_tokens ?? 0);
      usage = {
        ...usage,
        [inKey]: Math.max(0, (usage[inKey] || 0) - cached),
        cache_read_input_tokens: cached,
        total_tokens: total,
      };
    }
    // The same resolver routing uses, so a token total and a routing decision
    // agree about which family a request belonged to. Resolved here rather than
    // at the call sites: they parse a wire format and have no business knowing
    // about quota buckets.
    //
    // It follows that `unified7d` is not "Opus": it is the shared weekly bucket,
    // so Opus, Haiku and any model this cannot classify (absent, empty or
    // unrecognised) all land there together, exactly as they are all gated
    // there. A per-family figure is only as separable as the quota is.
    const bucket = this._weeklyBucketFor(model);
    const account = this.accounts[accountIndex];
    if (account) {
      const read = Number.isFinite(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : (Number.isFinite(usage.cacheReadTokens) ? usage.cacheReadTokens : 0);
      const creation = Number.isFinite(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : (Number.isFinite(usage.cacheCreationTokens) ? usage.cacheCreationTokens : (Number.isFinite(usage.cacheTokens) ? usage.cacheTokens : 0));
      const input = Number.isFinite(usage.input_tokens) ? usage.input_tokens : (Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : (Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0));
      const output = Number.isFinite(usage.output_tokens) ? usage.output_tokens : (Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : (Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0));
      const totalTokens = Number.isFinite(usage.total_tokens) ? usage.total_tokens : (Number.isFinite(usage.totalTokens) ? usage.totalTokens : (read + creation + input + output));

      account.usage.totalCacheReadTokens += read;
      account.usage.totalCacheCreationTokens += creation;
      const per = account.usage.byBucket[bucket]
        || (account.usage.byBucket[bucket] = { cacheReadTokens: 0, cacheCreationTokens: 0 });
      per.cacheReadTokens += read;
      per.cacheCreationTokens += creation;

      const now = new Date().toISOString();
      account.usage.lastUsed = now;
      const client = details.client || 'Lokalny / Bez klucza';
      const modelName = model || 'nieznany';
      const sessionTitle = details.sessionTitle || null;
      const project = details.project || null;
      const ip = typeof details.ip === 'string' && details.ip.trim() ? safeLine(details.ip, 64) || null : null;
      const userAgent = typeof details.userAgent === 'string' && details.userAgent.trim() ? safeLine(details.userAgent, 80) || null : null;
      const host = sanitizeClientHost(details.host);
      const processName = sanitizeClientProcess(details.processName);
      const pid = sanitizeClientPid(details.pid);
      const delta = {
        requests: 1,
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: read,
        cacheCreationTokens: creation,
        totalTokens,
      };

      // Attribution byClient (bounded at MAX_CLIENTS_PER_ACCOUNT; overflow folds into OVERFLOW_KEY)
      if (!account.usage.byClient) account.usage.byClient = {};
      addBoundedUsageBucket(account.usage.byClient, client, MAX_CLIENTS_PER_ACCOUNT, delta, now, { ip, userAgent, host, processName, pid });
      this.clientBurnTracker.record(account.id || account.name, client, { requests: 1, tokens: totalTokens });

      // Attribution byModel (bounded at MAX_MODELS_PER_ACCOUNT; overflow folds into OVERFLOW_KEY)
      if (!account.usage.byModel) account.usage.byModel = {};
      addBoundedUsageBucket(account.usage.byModel, modelName, MAX_MODELS_PER_ACCOUNT, delta, now);

      // Attribution bySession (O(1) insertion-order LRU via account._sessionOrder Set)
      if (sessionId) {
        const safeSessId = safeMapKey(sessionId, null);
        if (safeSessId) {
          if (!account.usage.bySession) account.usage.bySession = {};
          if (!account._sessionOrder) {
            account._sessionOrder = new Set(Object.keys(account.usage.bySession));
          }
          let sessStats = Object.hasOwn(account.usage.bySession, safeSessId)
            ? account.usage.bySession[safeSessId]
            : null;
          if (!sessStats) {
            sessStats = {
              client,
              model: modelName,
              project,
              title: sessionTitle,
              requests: 0,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
              totalTokens: 0,
              lastUsed: null,
            };
            account.usage.bySession[safeSessId] = sessStats;
          }
          sessStats.requests += 1;
          sessStats.inputTokens += input;
          sessStats.outputTokens += output;
          sessStats.cacheReadTokens += read;
          sessStats.cacheCreationTokens += creation;
          sessStats.totalTokens += totalTokens;
          if (sessionTitle) sessStats.title = sessionTitle;
          if (project) sessStats.project = project;
          if (ip) sessStats.lastIp = ip;
          if (userAgent) sessStats.userAgent = userAgent;
          if (host) sessStats.host = host;
          if (processName) sessStats.processName = processName;
          if (pid) sessStats.pid = pid;
          sessStats.lastUsed = now;

          account._sessionOrder.delete(safeSessId);
          account._sessionOrder.add(safeSessId);
          while (account._sessionOrder.size > MAX_SESSIONS_PER_ACCOUNT) {
            const oldestKey = account._sessionOrder.values().next().value;
            account._sessionOrder.delete(oldestKey);
            delete account.usage.bySession[oldestKey];
          }
        }
      }

      // Recent activity fixed ring buffer (O(1) push, lazy Array view via usage.recent getter)
      if (!account._recentRing) {
        account._recentRing = new FixedRecentRing(MAX_RECENT_USAGE_PER_ACCOUNT);
      }
      account._recentRing.pushFront({
        timestamp: now,
        client,
        ...(ip ? { ip } : {}),
        ...(userAgent ? { userAgent } : {}),
        ...(host ? { host } : {}),
        ...(processName ? { processName } : {}),
        ...(pid ? { pid } : {}),
        sessionId: sessionId || null,
        sessionTitle: sessionTitle || null,
        project: project || null,
        model: modelName,
        inputTokens: input,
        outputTokens: output,
        cacheTokens: read + creation,
        totalTokens,
      });
    }
    // A request with no session id (or one the tracker has forgotten) is still a
    // real spend by the account, so the two scopes are recorded independently.
    this.sessionTracker.recordTokens(sessionId, bucket, usage);
    if (account) this._emitStateChange();
  }

  /**
   * Enable or disable an account. A disabled account is skipped by rotation
   * until re-enabled. Re-enabling also clears a stuck 'error' state (and any
   * lingering rate-limit hold) so the account is retried immediately.
   */
  setDisabled(accountIndex, disabled) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    account.disabled = disabled;
    if (!disabled && account.status === 'error') {
      account.status = 'active';
      account.rateLimitedUntil = null;
      // Operator escape hatch: re-enabling is an explicit "try this again", so
      // drop the dead-token guard too — otherwise the account would come back
      // active but never attempt a refresh (see ensureTokenFresh).
      account._deadRefreshToken = null;
      account.refreshRejected = false;
      this._onRefreshRejected?.(accountIndex);
      console.log(`[AgentLB] Account "${account.name}" re-enabled — clearing error state`);
    }
    this._emitStateChange();
  }

  /**
   * Store a Grok plan limit. Weekly percent goes on the week bar.
   * There is no 5-hour session, so unified5h stays empty.
   */
  applyGrokUsageData(accountIndex, usage) {
    const account = this.accounts[accountIndex];
    if (!account || !usage || usage.error || usage.utilization == null) return;
    const q = account.quota;
    if (usage.period === 'monthly') {
      q.unified7d = null;
      q.unified7dReset = null;
      q.backend = {
        label: 'Limit',
        utilization: usage.utilization,
        text: `${Math.round(usage.utilization * 100)}%`,
      };
    } else {
      q.backend = null;
      q.unified7d = usage.utilization;
      if (usage.resetAt != null) q.unified7dReset = usage.resetAt;
    }
    if (usage.planType) {
      account.planType = usage.planType;
      q.planType = usage.planType;
    }
    account._lastUsageProbeOkAt = Date.now();
    if (account.probing && q.unified7dReset != null) account.probing = false;
    const hasHeadroom = usage.utilization < this.switchThreshold;
    const isQuotaThrottle = account.status === 'throttled' && (
      account.lastError?.reason === 'usage-limit'
      || account.lastError?.reason === 'quota'
      || (account.rateLimitedUntil && (account.rateLimitedUntil - Date.now()) > 5 * 60_000)
    );
    if ((account.status === 'exhausted' || isQuotaThrottle) && hasHeadroom) {
      const prevStatus = account.status;
      account.status = 'active';
      account.exhaustedUntil = null;
      account.rateLimitedUntil = null;
      account.throttledAt = null;
      if (account.lastError?.reason === 'quota' || account.lastError?.reason === 'usage-limit') {
        account.lastError = null;
      }
      console.log(`[AgentLB] Account "${account.name}" recovered from ${prevStatus} state (Grok utilization: ${Math.round(usage.utilization * 100)}%)`);
    }
    const pct = Math.round(usage.utilization * 100);
    console.log(`[AgentLB] Grok usage for "${account.name}": ${pct}% ${usage.period || 'weekly'}`);
    this._emitStateChange();
  }

  /**
   * Apply quota and balance learned from ChatGPT wham/usage probe for a Codex account.
   */
  applyCodexUsageData(accountIndex, usage) {
    const account = this.accounts[accountIndex];
    if (!account || !usage || usage.error) return;
    const q = account.quota;

    if (usage.fiveHour) {
      if (usage.fiveHour.utilization != null) q.unified5h = usage.fiveHour.utilization;
      if (usage.fiveHour.resetAt != null) q.unified5hReset = usage.fiveHour.resetAt;
    }
    if (usage.sevenDay) {
      if (usage.sevenDay.utilization != null) q.unified7d = usage.sevenDay.utilization;
      if (usage.sevenDay.resetAt != null) q.unified7dReset = usage.sevenDay.resetAt;
    }
    if (usage.planType) {
      account.planType = usage.planType;
      q.planType = usage.planType;
    }
    if (usage.backend) {
      q.backend = usage.backend;
    }
    if (usage.resetCredits) {
      q.resetCredits = {
        ...usage.resetCredits,
        lastChecked: usage.resetCredits.lastChecked || Date.now(),
      };
    }
    account._lastCodexUsageOkAt = Date.now();
    account._lastUsageProbeOkAt = Date.now();
    if (account.probing && q.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
    }
    // Auto-recover from exhausted or quota-induced throttled status if probe reveals headroom available.
    const has5hHeadroom = q.unified5h == null || q.unified5h < this.switchThreshold;
    const has7dHeadroom = q.unified7d == null || q.unified7d < this.switchThreshold;
    const hasHeadroom = has5hHeadroom && has7dHeadroom;
    const isQuotaThrottle = account.status === 'throttled' && (
      account.lastError?.reason === 'usage-limit'
      || account.lastError?.reason === 'quota'
      || (account.rateLimitedUntil && (account.rateLimitedUntil - Date.now()) > 5 * 60_000)
    );
    if ((account.status === 'exhausted' || isQuotaThrottle) && hasHeadroom) {
      const prevStatus = account.status;
      account.status = 'active';
      account.exhaustedUntil = null;
      account.rateLimitedUntil = null;
      account.throttledAt = null;
      if (account.lastError?.reason === 'quota' || account.lastError?.reason === 'usage-limit') {
        account.lastError = null;
      }
      console.log(`[AgentLB] Account "${account.name}" recovered from ${prevStatus} state (utilization: ${q.unified5h != null ? Math.round(q.unified5h * 100) + '%' : 'headroom available'})`);
    }

    if (this.isAutoResetEnabled(account)) {
      this.checkAutoReset(accountIndex, { reason: 'usage_probe' }).catch(err => {
        console.warn(`[AgentLB] Auto-reset check failed for "${account.name}": ${err?.message || err}`);
      });
    }
    this._emitStateChange();
  }

  /**
   * Set routing policy ('normal' | 'burn-first') for an account.
   */
  setRoutingPolicy(accountIndex, policy) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    account.routingPolicy = policy === 'burn-first' ? 'burn-first' : 'normal';
    this._emitStateChange();
  }

  /**
   * Consume / redeem one available rate limit reset credit for a Codex account.
   */
  async consumeResetCredit(accountIndex, creditId = null) {
    const account = this.accounts[accountIndex];
    if (!account) return { ok: false, error: 'Nie znaleziono konta' };
    if (account.provider !== 'codex') return { ok: false, error: 'Kredyty resetu dotyczą wyłącznie kont OpenAI Codex' };
    const { consumeCodexResetCredit, fetchCodexUsage } = await import('./codex-auth.js');
    await this.ensureTokenFresh(accountIndex);
    const res = await consumeCodexResetCredit(account, creditId);
    if (res.ok) {
      // Force probe to immediately update limits
      const updated = await fetchCodexUsage(account);
      if (updated && !updated.error) {
        this.applyCodexUsageData(accountIndex, updated);
      }
    }
    return res;
  }

  /**
   * Whether automated RateLimitResetCredit consumption is enabled for an account.
   */
  isAutoResetEnabled(account = null) {
    if (account?.autoResetCredits === false) return false;
    return isAutoResetConfigured(this.autoResetCredits ?? this.codexReset?.enabled);
  }

  /**
   * Threshold for auto-reset trigger (defaults to 0.90 = headroom < 10%).
   */
  getAutoResetThreshold() {
    return resolveResetThreshold(this.codexReset || this.autoResetCredits);
  }

  /**
   * Check and trigger auto-reset for a Codex account if eligible.
   */
  async checkAutoReset(accountIndex, { reason = 'quota_update' } = {}) {
    const account = this.accounts[accountIndex];
    if (!account || !this.isAutoResetEnabled(account)) return { ok: false, skipped: true, reason: 'disabled' };
    const threshold = this.getAutoResetThreshold();
    return triggerCodexAutoReset(this, accountIndex, {
      reason,
      threshold,
      enabled: true,
    });
  }

  /**
   * In-memory audit log of reset actions.
   */
  getResetAuditLog() {
    return this.resetAuditLog || [];
  }

  /**
   * Apply quota learned from the OAuth usage endpoint (the background probe).
   * Updates utilization/reset for the 5h, 7d, Sonnet-7d, and Fable-7d buckets WITHOUT
   * touching usage counters — a probe is not real client traffic.
   */
  applyUsageData(accountIndex, usage) {
    const account = this.accounts[accountIndex];
    // A failed probe carries no readings. Treating one as data would let a
    // transient HTTP error clear a bucket below.
    if (!account || !usage || usage.error) return;
    const q = account.quota;
    const observed = new Set();

    if (usage.fiveHour) {
      if (usage.fiveHour.utilization != null) q.unified5h = usage.fiveHour.utilization;
      if (usage.fiveHour.resetAt != null) q.unified5hReset = usage.fiveHour.resetAt;
    }
    if (usage.sevenDay) {
      if (usage.sevenDay.utilization != null) {
        q.unified7d = usage.sevenDay.utilization;
        observed.add('unified7d');
      }
      if (usage.sevenDay.resetAt != null) q.unified7dReset = usage.sevenDay.resetAt;
    }

    // The family buckets carry a "last confirmed" stamp (see _clearExpiredQuotas).
    // A probe is upstream evidence just like a response header, so it refreshes
    // the stamp — this is the one path that can correct a spent family reading
    // without spending quota, which is why enabling the probe sidesteps the
    // staleness problem entirely.
    //
    // For that to hold, a probe has to be able to say "no such cap" as well as
    // "this much of it is spent". A successful probe that reports a family it
    // once reported is upstream retiring that cap (or the window never having
    // started), and leaving the old number in place would keep gating on a limit
    // that is no longer there — the exact seal-in #167 described, surviving in
    // the path meant to be its escape hatch. So a family MISSING from a payload
    // that enumerated this account's scoped weekly caps is cleared. A payload
    // that carried no such enumeration proves nothing and changes nothing.
    //
    // The reported reset is taken verbatim, null included: an unstarted window
    // has no reset, and keeping a stale one (copied from the shared weekly
    // bucket by the header path) both misdates the bar and misranks the account.
    const now = Date.now();
    for (const { key, label, usageKey } of FAMILY_WEEKLY_BUCKETS) {
      const bucket = usage[usageKey];
      const wasSpent = q[key] != null && q[key] >= this.thresholdFor(key);
      if (bucket && bucket.utilization != null) {
        q[key] = bucket.utilization;
        q[`${key}Reset`] = bucket.resetAt ?? null;
        q[`${key}SeenAt`] = now;
        observed.add(key);
      } else if (!bucket && usage.scopedWeeklyListed) {
        q[key] = null;
        q[`${key}Reset`] = null;
        q[`${key}SeenAt`] = null;
      } else {
        continue;
      }
      // Worth a line: the account was refusing this family and is not any more.
      if (wasSpent && !(q[key] != null && q[key] >= this.thresholdFor(key))) {
        console.log(`[AgentLB] Account "${account.name}" ${label} weekly quota confirmed available by probe`);
      }
    }
    // Families beyond the two with dedicated fields. Replaced wholesale rather
    // than merged: a bucket that has dropped out of the payload no longer
    // applies, and keeping a remembered copy would gate on a limit that upstream
    // has stopped reporting.
    if (usage.scopedWeekly) {
      q.scopedWeekly = { ...usage.scopedWeekly };
      for (const [family, bucket] of Object.entries(usage.scopedWeekly)) {
        if (bucket?.utilization != null) observed.add(`scoped:${family}`);
      }
    }
    // A probe provides fresh utilization points without spending quota itself.
    // Feed only the windows actually present in this payload.
    this._observeBurnRate(account, observed);

    // Paid overage. Replaced wholesale like the buckets above, and announced
    // once on the transition into billing: an account that starts drawing real
    // money is the one usage change an operator cannot infer from the bars.
    if (usage.spend) {
      const was = q.spend;
      q.spend = { ...usage.spend };
      if (q.spend.enabled && !was?.enabled) {
        console.log(`[AgentLB] Account "${account.name}" can bill real money past its plan limits (extra usage is enabled upstream)`);
      }
      const spentNow = (q.spend.usedMinor || 0) > 0;
      if (spentNow && !((was?.usedMinor || 0) > 0)) {
        console.log(`[AgentLB] Account "${account.name}" has started spending real money: ${formatMoney(q.spend)}`);
      }
    }

    // If we just learned this account's weekly window while probing, re-evaluate
    // selection (same path as learning it from a live response).
    if (account.probing && q.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
    }
    account._lastUsageProbeOkAt = now;
    // Auto-recover from exhausted or long quota-induced throttled status when
    // /api/oauth/usage confirms headroom has returned on both shared windows.
    const has5hHeadroom = q.unified5h == null || q.unified5h < this.switchThreshold;
    const has7dHeadroom = q.unified7d == null || q.unified7d < this.switchThreshold;
    const isQuotaThrottle = account.status === 'throttled' && (
      account.lastError?.reason === 'usage-limit'
      || account.lastError?.reason === 'quota'
      || (account.rateLimitedUntil && (account.rateLimitedUntil - now) > 5 * 60_000)
    );
    if ((account.status === 'exhausted' || isQuotaThrottle) && has5hHeadroom && has7dHeadroom && q.unifiedStatus !== 'rejected') {
      const prevStatus = account.status;
      account.status = 'active';
      account.exhaustedUntil = null;
      account.rateLimitedUntil = null;
      account.throttledAt = null;
      if (account.lastError?.reason === 'quota' || account.lastError?.reason === 'usage-limit' || account.lastError?.reason === 'rate-limit') {
        account.lastError = null;
      }
      console.log(`[AgentLB] Account "${account.name}" recovered from ${prevStatus} state (utilization: ${q.unified5h != null ? Math.round(q.unified5h * 100) + '%' : 'headroom available'})`);
    }
    this._emitStateChange();
  }

  /** Apply subscription metadata learned from the OAuth profile endpoint. */
  applyProfileData(accountIndex, profile) {
    const account = this.accounts[accountIndex];
    if (!account || !profile || profile.error) return;
    for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro']) {
      if (profile[field] != null) account[field] = profile[field];
    }
    this._emitStateChange();
  }

  /**
   * Store a backend account's own quota reading (see backend-quota.js). Kept
   * separate from the unified buckets: those are Anthropic's utilization model,
   * while this is whatever the provider publishes about itself.
   */
  applyBackendQuota(accountIndex, reading) {
    const account = this.accounts[accountIndex];
    if (!account || !reading || reading.error) return;
    const wasExhausted = isBackendQuotaExhausted(account.quota?.backend);
    account.quota.backend = reading;
    account._lastBackendQuotaOkAt = Date.now();
    const nowExhausted = isBackendQuotaExhausted(reading);
    if (!nowExhausted && (wasExhausted || account.status === 'exhausted' || account.entitlementDeniedUntil || account.lastError?.reason === 'entitlement' || account.lastError?.reason === 'quota')) {
      if (account.status === 'exhausted') {
        account.status = 'active';
        account.exhaustedUntil = null;
      }
      if (wasExhausted && (account.entitlementDeniedUntil || account.lastError?.reason === 'entitlement' || account.lastError?.reason === 'quota')) {
        account.entitlementDeniedUntil = null;
        account.lastError = null;
      }
      if (wasExhausted) {
        console.log(`[AgentLB] Account "${account.name}" backend balance restored (${reading.text || 'available'}) — marking active`);
      }
    }
    this._emitStateChange();
  }

  /**
   * Mark an account as rate-limited for a given duration.
   */
  markRateLimited(accountIndex, retryAfterSeconds) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    // Same guard as pauseAccount: a NaN hold would throttle the account with a
    // rateLimitedUntil that never compares as expired.
    if (!Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0) return;
    account.status = 'throttled';
    account.rateLimitedUntil = Date.now() + (retryAfterSeconds * 1000);
    // Marks when the hold was (re-)armed: a revalidation probe is allowed only
    // after throttleProbeFloorMs from here, so a probe that 429s again pushes
    // the next probe out by a full floor rather than hammering upstream.
    account.throttledAt = Date.now();
    console.log(`[AgentLB] Account "${account.name}" rate limited for ${retryAfterSeconds}s`);
    this._emitStateChange();
  }

  /**
   * Clear a rate-limit hold after live proof it no longer binds: any non-429
   * upstream response on a throttled account (a revalidation probe reaching
   * here, or a hold armed moments before traffic resumed). No-op otherwise.
   */
  clearRateLimited(accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    const clearedError = account.lastError?.reason === 'rate-limit' || account.lastError?.reason === 'quota';
    if (clearedError) account.lastError = null;
    if (account.status !== 'throttled' && account.status !== 'exhausted' && !account.rateLimitedUntil && !account.exhaustedUntil) {
      if (clearedError) this._emitStateChange();
      return;
    }
    account.status = 'active';
    account.rateLimitedUntil = null;
    account.exhaustedUntil = null;
    account.throttledAt = null;
    console.log(`[AgentLB] Account "${account.name}" revalidated — rate limit no longer applies, back in rotation`);
    this._emitStateChange();
  }

  /**
   * Turn a Cursor Grok login into a short access token.
   * The login stays in refreshToken and on disk. The short token is memory only.
   */
  async _mintGrokAccess(accountIndex, account, force) {
    const minted = account._grokMint;
    const fresh = !!(minted
      && account.credential === minted.accessToken
      && Number.isFinite(minted.expiresAt)
      && Date.now() + 60_000 < minted.expiresAt);
    if (!force && fresh) return;
    if (force && fresh && account._lastRefreshAt !== null
        && Date.now() - account._lastRefreshAt < this._forcedRefreshFloorMs) {
      return;
    }
    if (account._refreshPromise) return account._refreshPromise;

    const session = account._grokSession || account.refreshToken;
    account._refreshPromise = (async () => {
      console.log(`[AgentLB] Minting Grok access token for account "${account.name}"...`);
      try {
        const next = await this._grokMintFn(session);
        if ((account._grokSession || account.refreshToken) !== session) {
          console.log(`[AgentLB] Discarding Grok mint for account "${account.name}" — its login was replaced while the mint was in flight`);
          return;
        }
        account._grokSession = session;
        account._grokMint = next;
        account.credential = next.accessToken;
        account._lastRefreshAt = Date.now();
        account._deadRefreshToken = null;
        account.refreshRejected = false;
        if (account.lastError && (account.lastError.reason === 'auth' || account.lastError.reason === 'unauthorized' || account.lastError.reason === 'error')) {
          account.lastError = null;
        }
        if (account.status === 'error' || account.status === 'auth') {
          account.status = 'active';
        }
        account._recoveryFailures = 0;
        account._recoveryBackoffUntil = null;
        console.log(`[AgentLB] Grok access token ready for account "${account.name}"`);
      } catch (err) {
        console.error(`[AgentLB] Grok sign-in could not be used for "${account.name}": ${err.message}`);
        if (err.status === 401 || err.status === 403) {
          account._deadRefreshToken = session;
          if ((account._grokSession || account.refreshToken) !== session) return;
          const localRec = await this.tryRecoverAccountFromLocalAuth(accountIndex, { force: true }).catch(() => null);
          if (localRec?.recovered) {
            const recoveredSession = account._grokSession || account.refreshToken;
            try {
              const mintedNext = await this._grokMintFn(recoveredSession);
              if ((account._grokSession || account.refreshToken) !== recoveredSession) return;
              account._grokSession = recoveredSession;
              account._grokMint = mintedNext;
              account.credential = mintedNext.accessToken;
              account._lastRefreshAt = Date.now();
              account._deadRefreshToken = null;
              account.refreshRejected = false;
              if (account.lastError && (account.lastError.reason === 'auth' || account.lastError.reason === 'unauthorized' || account.lastError.reason === 'error')) {
                account.lastError = null;
              }
              if (account.status === 'error' || account.status === 'auth') {
                account.status = 'active';
              }
              account._recoveryFailures = 0;
              account._recoveryBackoffUntil = null;
              console.log(`[AgentLB] Grok access token minted after local auth recovery for "${account.name}"`);
              return;
            } catch (mintErr) {
              console.error(`[AgentLB] Grok mint after local auth recovery failed for "${account.name}": ${mintErr.message}`);
              if (mintErr.status === 401 || mintErr.status === 403) {
                account._deadRefreshToken = recoveredSession;
                if ((account._grokSession || account.refreshToken) !== recoveredSession) return;
              } else {
                // Transient mint failure: keep the newly recovered session active for the next retry.
                return;
              }
            }
          }
          account.status = 'error';
          account.refreshRejected = true;
          this._onRefreshRejected?.(accountIndex);
          console.error(`[AgentLB] Account "${account.name}" needs re-login (Grok sign-in rejected) — run: agentlb login`);
        }
      } finally {
        account._refreshPromise = null;
      }
    })();
    return account._refreshPromise;
  }

  /**
   * Ensure an OAuth account's token is fresh, refreshing if needed.
   * Pass force=true to refresh regardless of expiry (e.g. after a 401).
   * Concurrent calls for the same account coalesce into a single refresh.
   */
  async ensureTokenFresh(accountIndex, force = false) {
    const account = this.accounts[accountIndex];
    // A third-party backend (`upstream` set) carries a DIFFERENT provider's
    // credential; the token endpoint here is Anthropic's, so refreshing would
    // hand that credential to a party it was never issued for. The prober and
    // the warmer already draw this line; this is the third caller that reaches
    // a credential, and the one the send path and the 401 retry go through.
    if (!account || account.type !== 'oauth' || !account.refreshToken || account.upstream) return;

    // Dead-token guard: a refresh token upstream already rejected (invalid_grant)
    // will be rejected every time, so retrying it only floods the OAuth endpoint
    // — observed live: 287 identical invalid_grant calls after two accounts' tokens
    // were invalidated (a `/login` elsewhere rotates the token and kills the copy
    // agentlb holds). Paths that bypass availability checks keep calling this
    // (the quota prober refreshes every OAuth account regardless of status, and a
    // pinned request reaches here without _isAvailable), so marking the account
    // 'error' alone does not stop the retries. Keyed on the token VALUE, not the
    // status: the moment a DIFFERENT refresh token arrives (re-login, config
    // reload, updateAccountTokens) the guard lifts on its own.
    //
    // While it holds, the account must also READ as needing a re-login. A
    // re-import can hand updateAccountTokens a new access token alongside the
    // same dead refresh token; that path resets status to 'active', so without
    // this the access token's 401 would force a refresh that silently does
    // nothing here and the retry would relay the 401 to the client instead of
    // rotating to another account.
    if (account._deadRefreshToken && account._deadRefreshToken === account.refreshToken) {
      if (account.status !== 'error') {
        account.status = 'error';
        console.error(`[AgentLB] Account "${account.name}" still holds a rejected refresh token — run: agentlb login`);
      }
      return;
    }

    // A Cursor session's stored expiry is the long login (about 60 days).
    // cli-chat-proxy rejects that login, so mint a short token before the
    // expiry check. Do not send this session to auth.x.ai.
    if (isCursorGrokSession(account)) {
      return this._mintGrokAccess(accountIndex, account, force);
    }

    if (!force && !isTokenExpiringSoon(account.expiresAt)) return;

    // A forced refresh answers a 401, but 401s arrive in bursts: every request
    // already in flight when the token went bad comes back rejected, and each
    // one would force its own refresh. Coalescing only covers refreshes that
    // OVERLAP — these arrive staggered, so they would rotate the refresh-token
    // family once per request and make the proxy the very "other holder
    // rotating the family" that causes this failure in the first place. A 401
    // for a token minted moments ago is stale news from a request sent before
    // the refresh landed, so trust the new token and let the caller retry with
    // it. Only an expiry-driven refresh (force=false) bypasses this — it isn't
    // reacting to a response and can't stampede.
    if (force && account._lastRefreshAt !== null
        && Date.now() - account._lastRefreshAt < this._forcedRefreshFloorMs) {
      return;
    }

    // Coalesce concurrent refreshes
    if (account._refreshPromise) return account._refreshPromise;

    account._refreshPromise = (async () => {
      console.log(`[AgentLB] Refreshing token for account "${account.name}"...`);
      // The token we SEND, captured before the await. A config reload or
      // `agentlb import` (updateAccountTokens) can install newer tokens while
      // the grant is in flight; reading `account.refreshToken` afterwards would
      // attribute this call's outcome to the wrong token — marking the freshly
      // imported one dead on invalid_grant (locking the account out until a
      // re-login), or overwriting it with a result minted from the old family.
      const sent = account.refreshToken;
      try {
        // Each provider mints tokens at its own endpoint with its own client
        // id, so the grant is dispatched by provider. Both return the same
        // { accessToken, refreshToken, expiresAt } shape, which is what lets
        // everything downstream stay provider-agnostic.
        const refreshOf = providerOf(account);
        const newTokens = await (refreshOf === 'codex'
          ? this._codexRefreshFn(sent)
          : refreshOf === 'grok'
            ? this._grokRefreshFn(sent, { clientId: account.oidcClientId, issuer: account.oidcIssuer })
            : this._refreshFn(sent));
        if (account.refreshToken !== sent) {
          console.log(`[AgentLB] Discarding refresh result for account "${account.name}" — its tokens were replaced while the refresh was in flight`);
          return;
        }
        account.credential = newTokens.accessToken;
        account.refreshToken = newTokens.refreshToken;
        account.expiresAt = newTokens.expiresAt;
        account._lastRefreshAt = Date.now();
        account._deadRefreshToken = null; // this token works; clear any stale guard
        account.refreshRejected = false;
        if (account.lastError?.reason === 'auth' || account.lastError?.reason === 'unauthorized') {
          account.lastError = null;
        }
        if (account.status === 'error' || account.status === 'auth') {
          account.status = 'active';
        }
        account._recoveryFailures = 0;
        account._recoveryBackoffUntil = null;
        console.log(`[AgentLB] Token refreshed for account "${account.name}"`);
        this._onTokenRefresh?.(accountIndex, newTokens);
      } catch (err) {
        console.error(`[AgentLB] Token refresh failed for "${account.name}": ${err.message}`);
        // Reserve 'error' (which drops the account from rotation until re-login)
        // for a GENUINE auth rejection: the refresh token itself is no longer
        // valid — revoked, or invalidated by an account/plan migration. A
        // transient failure (network, 5xx, timeout) must NOT sideline a healthy
        // account: keep its current token and retry on the next request. This is
        // what kept accounts wrongly "errored" after a momentary refresh blip.
        const isAuthRejection = err.status === 400 || err.status === 401 || err.status === 403;
        if (isAuthRejection) {
          // Remember WHICH token was rejected so we stop re-sending it (see the
          // dead-token guard above). A transient failure deliberately does not
          // arm this — that token may still be good. The token that was SENT,
          // not whatever the account holds now: the guard compares by value, so
          // a token imported mid-refresh stays untouched and gets its own try.
          account._deadRefreshToken = sent;
          if (account.refreshToken !== sent) {
            console.log(`[AgentLB] Account "${account.name}" received new tokens while its old refresh token was being rejected — keeping the new ones`);
            return;
          }
          // Before sidelining an OAuth account, check whether a newer token for
          // the same account already exists in local CLI auth (Codex / Claude / Grok).
          const localRec = await this.tryRecoverAccountFromLocalAuth(accountIndex, { force: true }).catch(() => null);
          if (localRec?.recovered) return;
          account.status = 'error';
          account.refreshRejected = true;
          this._onRefreshRejected?.(accountIndex);
          console.error(`[AgentLB] Account "${account.name}" needs re-login (refresh token rejected) — run: agentlb login`);
        }
      } finally {
        account._refreshPromise = null;
      }
    })();

    return account._refreshPromise;
  }

  /**
   * Whether an OAuth account is due for proactive background token refresh
   * before its access token expires (48h for 10-day Codex tokens, 30m for
   * Anthropic and Grok OIDC tokens).
   */
  isTokenDueForProactiveRefresh(account, now = Date.now()) {
    if (!account || account.disabled || account.upstream) return false;
    if (account.type !== 'oauth' || !account.refreshToken) return false;
    if (account._deadRefreshToken && account._deadRefreshToken === account.refreshToken) return false;
    if (account._lastRefreshAt != null && (now - account._lastRefreshAt) < this._forcedRefreshFloorMs) return false;
    const provider = providerOf(account);
    if (provider === 'codex') {
      if (this._codexProactiveRefreshMarginMs <= 0) return false;
      if (account.expiresAt == null) return true;
      const exp = Number(account.expiresAt);
      if (!Number.isFinite(exp)) return true;
      return (exp - now) <= this._codexProactiveRefreshMarginMs;
    }
    if (provider === 'grok' && isCursorGrokSession(account)) {
      // Cursor Grok short tokens are minted on demand inside _mintGrokAccess (60s margin).
      return false;
    }
    if (provider === 'anthropic' || provider === 'grok') {
      if (this._oauthProactiveRefreshMarginMs <= 0) return false;
      if (account.expiresAt == null) return false;
      const exp = Number(account.expiresAt);
      if (!Number.isFinite(exp)) return false;
      return (exp - now) <= this._oauthProactiveRefreshMarginMs;
    }
    return false;
  }

  /**
   * Attempt to heal an OAuth account (Codex, Anthropic, or Grok) from local CLI
   * credentials (`~/.codex/auth.json`, `~/.claude/.credentials.json`, `~/.grok/auth.json`,
   * or explicit `importFrom`). Throttled per account unless `force: true`.
   */
  async tryRecoverAccountFromLocalAuth(accountIndex, { force = false, now = Date.now() } = {}) {
    const account = this.accounts[accountIndex];
    if (!account || account.disabled || account.upstream) return { recovered: false };
    if (account.type !== 'oauth') return { recovered: false };
    const provider = providerOf(account);
    const recoverFn = provider === 'codex'
      ? this._codexLocalRecoveryFn
      : provider === 'grok'
        ? this._grokLocalRecoveryFn
        : provider === 'anthropic'
          ? this._anthropicLocalRecoveryFn
          : null;
    if (!recoverFn) return { recovered: false };
    if (!force && account._lastLocalAuthCheckAt && (now - account._lastLocalAuthCheckAt) < LOCAL_AUTH_RECOVERY_THROTTLE_MS) {
      return { recovered: false, throttled: true };
    }
    account._lastLocalAuthCheckAt = now;
    const res = await recoverFn(account);
    if (!res?.recovered || !res.tokens?.accessToken) {
      return { recovered: false };
    }
    this.updateAccountTokens(accountIndex, res.tokens);
    // Reading tokens from local disk is not a live OAuth refresh; keep
    // _lastRefreshAt clear so an immediate 401 can force-refresh right away.
    account._lastRefreshAt = null;
    account._recoveryFailures = 0;
    account._recoveryBackoffUntil = null;
    if (account.lastError?.reason === 'auth' || account.lastError?.reason === 'unauthorized') {
      account.lastError = null;
    }
    console.log(`[AgentLB] Auto-recovered ${provider} account "${account.name}" credentials from local auth (${safeLine(res.source || 'local')})`);
    return { recovered: true, source: res.source || null };
  }

  /**
   * Backward-compatible alias for Codex local auth recovery.
   */
  async tryRecoverCodexFromLocalAuth(accountIndex, opts = {}) {
    const account = this.accounts[accountIndex];
    if (!account || providerOf(account) !== 'codex') return { recovered: false };
    return this.tryRecoverAccountFromLocalAuth(accountIndex, opts);
  }

  /**
   * Set a callback to persist refreshed tokens to config.
   */
  onTokenRefresh(callback) {
    this._onTokenRefresh = callback;
  }

  /**
   * Set a callback to persist or clear a rejected refresh token flag in config.
   */
  onRefreshRejected(callback) {
    this._onRefreshRejected = callback;
  }

  /**
   * Update a specific account's OAuth tokens (e.g. after intercepting a token refresh).
   */
  updateAccountTokens(accountIndex, { accessToken, refreshToken, expiresAt }) {
    const account = this.accounts[accountIndex];
    if (!account || account.type !== 'oauth') return;

    // Reloading the stored Cursor login must not wipe a short token that is
    // still good, and must not write that short token back to disk.
    if (account._grokSession && account._grokMint
        && accessToken === account._grokSession
        && (!refreshToken || refreshToken === account.refreshToken)) {
      return;
    }

    const previousRefresh = account.refreshToken;
    const previousSession = account._grokSession;
    account.credential = accessToken;
    if (refreshToken) {
      account.refreshToken = refreshToken;
      account._deadRefreshToken = null;
      account.refreshRejected = false;
    } else if (accessToken) {
      account.refreshRejected = false;
    }
    if (isCursorGrokSession(account)) {
      const nextSession = refreshToken || accessToken;
      if (nextSession && nextSession !== previousSession && nextSession !== previousRefresh) {
        account._grokMint = null;
        account._grokSession = nextSession;
      }
    } else if (refreshToken && refreshToken !== previousRefresh) {
      account._grokMint = null;
      account._grokSession = null;
    }
    account.expiresAt = expiresAt;
    if (account.status === 'error' || account.status === 'auth') account.status = 'active';
    console.log(`[AgentLB] Updated tokens for account "${account.name}"`);
    this._onTokenRefresh?.(accountIndex, {
      accessToken,
      refreshToken: account.refreshToken,
      expiresAt: account.expiresAt,
    });
  }

  bindClientGroups(getter) {
    this._getClientGroups = typeof getter === 'function' ? getter : null;
    for (const acct of this.accounts) attachClientGroups(acct, this._getClientGroups);
  }

  /**
   * Add a new account at runtime.
   */
  addAccount(acctData) {
    const index = this.accounts.length;
    this.accounts.push(makeAccount(acctData, index, this._getClientGroups));
    this._emitStateChange();
    return index;
  }

  /**
   * Remove an account by index.
   */
  removeAccount(index) {
    if (index < 0 || index >= this.accounts.length) return;
    const removedKey = stableAccountKey(this.accounts[index]);
    this.accounts.splice(index, 1);
    this.accounts.forEach((a, i) => a.index = i);
    this.circuitBreaker.forget(removedKey);
    this.latencyTracker.forget(removedKey);
    this.accountDrain.forget(removedKey);
    if (this.currentIndex >= this.accounts.length) {
      this.currentIndex = Math.max(0, this.accounts.length - 1);
    } else if (this.currentIndex > index) {
      this.currentIndex--;
    }
    // Keep route pins pointing at the right account after the index shift: drop a
    // pin on the removed account, decrement pins that sat above it.
    for (const [name, idx] of [...this.routePins.entries()]) {
      if (idx === index) this.routePins.delete(name);
      else if (idx > index) this.routePins.set(name, idx - 1);
    }
    // Same for the selection cursors: a cursor on the removed account is dropped
    // so the route re-picks, and one above it follows the shift.
    for (const [name, idx] of [...this.routeCursors.entries()]) {
      if (idx === index) this.routeCursors.delete(name);
      else if (idx > index) this._setRouteCursor(name, idx - 1);
    }
    for (const [prov, idx] of [...this.providerCursors.entries()]) {
      if (idx === index) this.providerCursors.delete(prov);
      else if (idx > index) this.providerCursors.set(prov, idx - 1);
    }
    // Session pins are positions in the same list and shift the same way, and so
    // are the rollover observations hanging off them and off the current account.
    const remap = idx => (idx === index ? null : idx > index ? idx - 1 : idx);
    this.sessionTracker.remapAccounts(remap);
    this.burnRateLearner.remapAccounts(remap);
    this.concurrencyLearner.remapAccounts(remap);
    // The observation names its account by index, so it follows the shift or
    // goes away with the account it described. Left behind, it would be read
    // against whichever account inherited the slot; its held roll the same.
    const moved = this._currentObs?.idx == null ? null : remap(this._currentObs.idx);
    if (this._currentObs) {
      this._currentObs = moved == null ? null
        : {
          idx: moved,
          windows: this._currentObs.windows,
          unescaped: remapHeld(this._currentObs.unescaped, remap),
          // Renumbering names the same account by a new index, so a request
          // already in flight against it still confirms the stay it selected on.
          gen: this._currentObs.gen,
        };
    }
    // A throttle key names an account by index, so the shift would point a live
    // entry at a different account. Not worth renumbering: the entries expire in
    // a minute and dropping them can only make the next held event report sooner.
    this._rolloverHeldLogAt.clear();
    this._emitStateChange();
  }

  /**
   * Remap index-keyed runtime structures after `this.accounts` is reordered in-place
   * (e.g., drag-and-drop priority reorder). Keyed Phase 7 structures (circuitBreaker,
   * latencyTracker, accountDrain) use `stableAccountKey(account)` and survive intact.
   *
   * @param {((oldIndex: number) => number|null)|Map<number, number>} remap
   */
  remapAfterReorder(remap) {
    const mapFn = typeof remap === 'function'
      ? remap
      : (remap instanceof Map ? (idx => (remap.has(idx) ? remap.get(idx) : null)) : null);
    if (!mapFn) return;

    const nextCurrent = mapFn(this.currentIndex);
    if (nextCurrent != null && this.accounts[nextCurrent]) {
      this.currentIndex = nextCurrent;
    } else if (this.currentIndex >= this.accounts.length) {
      this.currentIndex = Math.max(0, this.accounts.length - 1);
    }

    for (const [name, idx] of [...this.routePins.entries()]) {
      const moved = mapFn(idx);
      if (moved == null) this.routePins.delete(name);
      else this.routePins.set(name, moved);
    }

    const nextRouteCursors = [];
    for (const [name, idx] of this.routeCursors.entries()) {
      const moved = mapFn(idx);
      if (moved != null) nextRouteCursors.push([name, moved]);
    }
    this.routeCursors.clear();
    for (const [name, moved] of nextRouteCursors) {
      this._setRouteCursor(name, moved);
    }

    for (const [prov, idx] of [...this.providerCursors.entries()]) {
      const moved = mapFn(idx);
      if (moved == null) this.providerCursors.delete(prov);
      else this.providerCursors.set(prov, moved);
    }

    this.sessionTracker.remapAccounts(mapFn);
    this.burnRateLearner.remapAccounts(mapFn);
    this.concurrencyLearner.remapAccounts(mapFn);

    const movedObs = this._currentObs?.idx == null ? null : mapFn(this._currentObs.idx);
    if (this._currentObs) {
      this._currentObs = movedObs == null ? null : {
        idx: movedObs,
        windows: this._currentObs.windows,
        unescaped: remapHeld(this._currentObs.unescaped, mapFn),
        gen: this._currentObs.gen,
      };
    }

    this._rolloverHeldLogAt.clear();
    this._emitStateChange();
  }

  /**
   * Serialize persistable quota state for all accounts (no credentials), keyed
   * by account identity so it can be matched back after a restart.
   */
  exportQuotaState() {
    return this.accounts.map(a => {
      const quota = {};
      for (const f of PERSISTED_QUOTA_FIELDS) quota[f] = a.quota[f];
      const profile = {
        organizationType: a.organizationType,
        rateLimitTier: a.rateLimitTier,
        seatTier: a.seatTier,
        hasClaudeMax: a.hasClaudeMax,
        hasClaudePro: a.hasClaudePro,
      };
      const adaptive = {
        burnRate: this.burnRateLearner.export(a.index),
        concCap: this.concurrencyLearner.export(a.index),
      };
      const usage = copyUsage(a.usage);
      return { accountUuid: a.accountUuid, orgUuid: a.orgUuid, orgName: a.orgName, name: a.name, profile, quota, adaptive, usage, lastError: a.lastError || null };
    });
  }

  /**
   * Restore quota learned in a previous run. Matches saved entries to accounts
   * by identity. Stale windows are not special-cased here — _clearExpiredQuotas
   * wipes any restored window whose reset time has already passed on first use.
   */
  restoreQuotaState(saved) {
    if (!Array.isArray(saved)) return;
    for (const account of this.accounts) {
      const match = saved.find(s => sameIdentity(s, account));
      if (!match) continue;
      if (match.lastError) {
        // Legacy state produced before BYOK 403s were split from OAuth policy
        // denials can carry `entitlement` for an API-key/custom-upstream
        // account. Such an account can never be an Anthropic OAuth org block;
        // dropping the stale error lets the real quota/exhausted state show
        // and prevents the old error from shadowing backend balance.
        const staleNonOAuthEntitlement = match.lastError.reason === 'entitlement'
          && account.type !== 'oauth';
        if (!staleNonOAuthEntitlement) account.lastError = match.lastError;
      }
      if (!match.quota) continue;
      for (const f of PERSISTED_QUOTA_FIELDS) {
        if (match.quota[f] != null) account.quota[f] = match.quota[f];
      }
      for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro']) {
        if (match.profile?.[field] != null) account[field] = match.profile[field];
      }
      if (match.usage && typeof match.usage === 'object') {
        account.usage.totalInputTokens = Number(match.usage.totalInputTokens) || 0;
        account.usage.totalOutputTokens = Number(match.usage.totalOutputTokens) || 0;
        account.usage.totalCacheReadTokens = Number(match.usage.totalCacheReadTokens) || 0;
        account.usage.totalCacheCreationTokens = Number(match.usage.totalCacheCreationTokens) || 0;
        account.usage.totalRequests = Number(match.usage.totalRequests) || 0;
        account.usage.lastUsed = match.usage.lastUsed || null;
        if (match.usage.byBucket && typeof match.usage.byBucket === 'object') {
          account.usage.byBucket = copyBuckets(match.usage.byBucket);
        }
        if (match.usage.byClient && typeof match.usage.byClient === 'object') {
          account.usage.byClient = restoreBoundedUsageMap(match.usage.byClient, MAX_CLIENTS_PER_ACCOUNT);
        }
        if (match.usage.byModel && typeof match.usage.byModel === 'object') {
          account.usage.byModel = restoreBoundedUsageMap(match.usage.byModel, MAX_MODELS_PER_ACCOUNT);
        }
        if (match.usage.bySession && typeof match.usage.bySession === 'object') {
          const ordered = [];
          for (const [k, v] of Object.entries(match.usage.bySession)) {
            if (!v || typeof v !== 'object' || UNSAFE_OBJECT_KEYS.has(k)) continue;
            ordered.push([k, { ...v }]);
          }
          ordered.sort((a, b) => String(a[1].lastUsed || '').localeCompare(String(b[1].lastUsed || '')));
          const trimmed = ordered.length > MAX_SESSIONS_PER_ACCOUNT
            ? ordered.slice(ordered.length - MAX_SESSIONS_PER_ACCOUNT)
            : ordered;
          const restoredSessions = {};
          account._sessionOrder = new Set();
          for (const [k, v] of trimmed) {
            restoredSessions[k] = v;
            account._sessionOrder.add(k);
          }
          account.usage.bySession = restoredSessions;
        }
        if (Array.isArray(match.usage.recent)) {
          account.usage.recent = match.usage.recent.slice(0, MAX_RECENT_USAGE_PER_ACCOUNT).map(r => ({ ...r }));
        }
      }
      this.burnRateLearner.restore(account.index, match.adaptive?.burnRate);
      this.concurrencyLearner.restore(account.index, match.adaptive?.concCap);
      // We already know this account's weekly window, so it isn't "probing".
      if (account.quota.unified7dReset != null) account.probing = false;
    }
  }

  /**
   * Read-only lookup of the active rotation account for a single provider
   * ('anthropic' or 'codex'). Prefers the global cursor when it belongs to
   * this provider, otherwise that provider's own cursor, falling back to the
   * best available account strictly within that provider. Never mutates
   * currentIndex or providerCursors.
   */
  _currentAccountForProvider(provider, now = Date.now()) {
    let hasProviderAccount = false;
    const exclude = new Set();
    for (const account of this.accounts) {
      if (providerOf(account) === provider) {
        hasProviderAccount = true;
      } else {
        exclude.add(account.index);
      }
    }
    if (!hasProviderAccount) return null;
    const globalCurrent = this.accounts[this.currentIndex];
    const cursorIdx = (globalCurrent && providerOf(globalCurrent) === provider)
      ? this.currentIndex
      : (this.providerCursors.has(provider) ? this.providerCursors.get(provider) : null);
    const cursor = cursorIdx != null ? this.accounts[cursorIdx] : null;
    if (cursor && providerOf(cursor) === provider && this._isAvailable(cursor)) {
      const draining = this._isAccountDraining(cursor, null, now);
      const better = this.accounts.some(a =>
        providerOf(a) === provider && this._isAvailable(a) && (a.priority || 0) < (cursor.priority || 0));
      const rolled = this.expiryRouting.enabled && this.expiryRouting.preempt
        && this._currentRolledOver(cursor, null);
      if (!draining && !better && !rolled) return cursor.name;
    }
    return this._pickBestAvailable(exclude, null)?.name ?? null;
  }

  /**
   * Return a status summary of all accounts (safe to expose, no credentials).
   */
  // `sessionDetail` adds the per-session `sessions.items` array. Off unless the
  // operator turns on proxy.sessionDetail: the rows name every session id,
  // client and dimension value to anyone who can read status, and on a shared
  // proxy that is every key holder.
  getStatus({ sessionDetail = false, sessionsLimit = null, sessionsOffset = 0, compact = false, clientKeyName = undefined } = {}) {
    // Sweep first: nothing else on the read path does, so an idle server kept
    // reporting a window whose reset had already passed — at its old percentage,
    // with a timestamp in the past — to `status --json`, anything scripted
    // against the endpoint, and the attached TUI, whose own refresh is a no-op
    // precisely because it trusts the server to have done this (#237).
    this.sweepExpiredQuotas();
    const now = Date.now();
    const drainThreshold = this.thresholdFor(this._weeklyBucketFor(null));
    const sessions = this.sessionTracker.stats(undefined, {
      detail: compact ? false : sessionDetail,
      limit: sessionsLimit,
      offset: sessionsOffset,
    });
    return {
      currentAccount: this.accounts[this.currentIndex]?.name,
      currentByProvider: {
        anthropic: this._currentAccountForProvider('anthropic', now),
        codex: this._currentAccountForProvider('codex', now),
      },
      // Where a request no route claims lands right now — the same derivation
      // as each route's `target`, so a status reader need not assume "the
      // current account" when that account is blocked or outranked.
      defaultTarget: this._routeTarget(null),
      switchThreshold: this.effectiveThreshold,
      // The full table when one is configured, so status output can show the
      // per-bucket values rather than only the representative number.
      switchThresholds: typeof this.switchThreshold === 'object' && this.switchThreshold
        ? { ...this.switchThreshold } : null,
      // The knob as the server resolved it, defaults and clamps applied, so an
      // operator reading status sees the configuration the router is using.
      expiryRouting: { ...this.expiryRouting },
      crossProviderFallback: !!this.crossProviderFallback,
      autoDrainMargin: this.accountDrain.autoDrainMargin,
      routes: this.getRoutes(),
      sessions: { ...sessions, distribute: this.distributeSessions, mode: this.distributionMode, draining: this.drainingCount() },
      autoReset: {
        enabled: this.isAutoResetEnabled(),
        threshold: this.getAutoResetThreshold(),
        history: this.getResetAuditLog(),
      },
      // Empty outside adaptive mode, so the renderer needs no mode check of its
      // own and an older client simply sees nothing extra.
      adaptive: this._adaptiveStatsCached(),
      accounts: this.accounts.filter(a => clientKeyName === undefined || accountAllowsClient(a, clientKeyName)).map(a => {
        const acctKey = stableAccountKey(a);
        return {
          id: a.id,
          name: a.name,
          type: a.type,
          provider: a.provider || 'anthropic',
          planType: a.planType || a.quota?.planType || null,
          email: a.email || null,
          accountId: a.accountId || null,
          orgName: a.orgName || null,
          organizationType: a.organizationType || null,
          rateLimitTier: a.rateLimitTier || null,
          seatTier: a.seatTier || null,
          hasClaudeMax: a.hasClaudeMax ?? null,
          hasClaudePro: a.hasClaudePro ?? null,
          priority: a.priority || 0,
          disabled: a.disabled || false,
          routingPolicy: a.routingPolicy || 'normal',
          restrictedAccess: isAccountRestricted(a),
          upstream: a.upstream || null,
          upstreamLabel: a.upstreamLabel || null,
          authMode: a.authMode || null,
          defaultModel: a.defaultModel || null,
          modelMap: a.modelMap || null,
          quotaUrl: a.quotaUrl || null,
          preset: a.preset || null,
          allowPrivateUpstream: Boolean(a.allowPrivateUpstream),
          byokPricing: a.byokPricing || null,
          hasBackendQuota: hasBackendQuota(a),
          expiresAt: a.expiresAt || null,
          hasRefreshToken: Boolean(a.refreshToken),
          deadRefreshToken: Boolean(
            a.type === 'oauth' && a._deadRefreshToken && a._deadRefreshToken === a.refreshToken
          ),
          needsRelogin: Boolean(
            a.status === 'error'
            || a.status === 'auth'
            || (a.type === 'oauth' && a._deadRefreshToken && a._deadRefreshToken === a.refreshToken)
          ),
          maxUsage: a.maxUsage ?? null,

          status: a.status,
          // Why the account is out of rotation right now (null = it can serve).
          // Distinguishes a local threshold decision from an upstream rejection —
          // without it the two are indistinguishable in status output (#166).
          unavailable: this.unavailableReason(a),
          quotaForecast: forecastAccountQuota(a, { now, threshold: drainThreshold }),
          circuitBreaker: this.circuitBreaker.statusForAccount(acctKey, now),
          latency: this.latencyTracker.accountSummary(acctKey, now),
          drain: this.accountDrain.inspect(a, {
            threshold: drainThreshold,
            utilization: this.effectiveQuotaUtilizationReadOnly(a, null, now),
            now,
          }),
          lastError: a.lastError || null,
          lastTest: a.lastTest || null,
          sessions: sessions.perAccount[a.index] || 0,
          // Shared-weekly pressure (model-agnostic), so the ordering the router
          // works from can be read off the payload. Computed whether or not the
          // knob is on: a measurement of the fleet, not a report of the feature's
          // state.
          pressure: this._expiryPressure(a),
          // Which model families those sessions are on, keyed by weekly bucket.
          // Omitted rather than sent empty when the account carries none, so the
          // renderer's "is there a breakdown" test stays a plain truthiness check.
          sessionsByBucket: sessions.perAccountBucket?.[a.index] || null,
          quota: { ...a.quota },
          usage: copyUsage(a.usage, { compact }),
          burnRate: this.clientBurnTracker.ratesForAccount(a.id || a.name, now),
          rateLimitedUntil: a.rateLimitedUntil
            ? new Date(a.rateLimitedUntil).toISOString()
            : null,
          pausedUntil: a.pausedUntil && a.pausedUntil > now
            ? new Date(a.pausedUntil).toISOString()
            : null,
          entitlementDeniedUntil: a.entitlementDeniedUntil && a.entitlementDeniedUntil > now
            ? new Date(a.entitlementDeniedUntil).toISOString()
            : null,
          identityVerificationUntil: a.identityVerificationUntil && a.identityVerificationUntil > now
            ? new Date(a.identityVerificationUntil).toISOString()
            : null,
          circuitBreakerUntil: a.circuitBreakerUntil && a.circuitBreakerUntil > now
            ? new Date(a.circuitBreakerUntil).toISOString()
            : null,
          autoResetEligible: isCodexAccountNearLimit(a, this.getAutoResetThreshold()),
          resetInProgress: Boolean(a._resetInProgress),
          lastResetAttemptAt: a._lastResetAttemptAt ? new Date(a._lastResetAttemptAt).toISOString() : null,
          lastResetSuccessAt: a._lastResetSuccessAt ? new Date(a._lastResetSuccessAt).toISOString() : null,
          lastResetError: a._lastResetError || null,
          resetCooldownUntil: a._resetCooldownUntil && a._resetCooldownUntil > now
            ? new Date(a._resetCooldownUntil).toISOString()
            : null,
        };
      }),
    };
  }

  /**
   * Return comprehensive usage breakdown across accounts, clients, models, and sessions.
   */
  getUsageBreakdown() {
    const accounts = this.accounts.map(a => {
      const u = a.usage;
      const clientTokens = Object.values(u.byClient || {}).reduce((s, c) => s + (c.totalTokens || 0), 0);
      const clientRequests = Object.values(u.byClient || {}).reduce((s, c) => s + (c.requests || 0), 0);
      const accTok = Math.max(
        (u.totalInputTokens || 0) + (u.totalOutputTokens || 0) + (u.totalCacheReadTokens || 0) + (u.totalCacheCreationTokens || 0),
        clientTokens
      );
      const accReq = Math.max(u.totalRequests || 0, clientRequests);
      const usageCopy = copyUsage(u);
      usageCopy.totalTokens = accTok;
      usageCopy.totalRequests = accReq;
      return {
        name: a.name,
        provider: a.provider || 'anthropic',
        planType: a.planType,
        type: a.type,
        quota: { ...a.quota },
        totalTokens: accTok,
        totalRequests: accReq,
        usage: usageCopy,
      };
    });
    const fleetClients = {};
    const fleetModels = {};
    let fleetRequests = 0;
    let fleetTokens = 0;

    for (const a of this.accounts) {
      const u = a.usage;
      const clientTokens = Object.values(u.byClient || {}).reduce((s, c) => s + (c.totalTokens || 0), 0);
      const clientRequests = Object.values(u.byClient || {}).reduce((s, c) => s + (c.requests || 0), 0);
      const accTok = Math.max(
        (u.totalInputTokens || 0) + (u.totalOutputTokens || 0) + (u.totalCacheReadTokens || 0) + (u.totalCacheCreationTokens || 0),
        clientTokens
      );
      const accReq = Math.max(u.totalRequests || 0, clientRequests);
      fleetRequests += accReq;
      fleetTokens += accTok;

      if (u.byClient) {
        for (const [c, st] of Object.entries(u.byClient)) {
          if (!fleetClients[c]) fleetClients[c] = { requests: 0, totalTokens: 0, accounts: {} };
          fleetClients[c].requests += st.requests || 0;
          fleetClients[c].totalTokens += st.totalTokens || 0;
          fleetClients[c].accounts[a.name] = (fleetClients[c].accounts[a.name] || 0) + (st.totalTokens || 0);
        }
      }
      if (u.byModel) {
        for (const [m, st] of Object.entries(u.byModel)) {
          if (!fleetModels[m]) fleetModels[m] = { requests: 0, totalTokens: 0 };
          fleetModels[m].requests += st.requests || 0;
          fleetModels[m].totalTokens += st.totalTokens || 0;
        }
      }
    }

    return {
      totalRequests: fleetRequests,
      totalTokens: fleetTokens,
      clients: fleetClients,
      models: fleetModels,
      fleet: {
        totalRequests: fleetRequests,
        totalTokens: fleetTokens,
        byClient: fleetClients,
        byModel: fleetModels,
      },
      accounts,
    };
  }

  /**
   * Reset usage metrics for a single account or all accounts.
   */
  resetUsage(accountName = null) {
    let found = false;
    for (const a of this.accounts) {
      if (!accountName || a.name === accountName) {
        found = true;
        a.usage = makeUsageObject(a);
      }
    }
    if (found) this._emitStateChange();
    return found;
  }

  /** Return per-account quota and fleet aggregates for status clients. */
  getQuotaSummary() {
    this.refreshExpiredQuotas();
    return buildQuotaSummary(this.accounts);
  }
}
