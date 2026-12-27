/**
 * Strict server-side anonymization and scoping for read-only `viewer` users.
 *
 * Viewers see:
 * - Anonymized provider accounts (`Claude #1`, `Codex #1`, `AGY #1`, ...) with
 *   availability badges, plan tiers, and 5h/7d quota utilization & reset times.
 * - Strictly their own bound API key / workstation usage statistics & limits
 *   (when `viewerUser.clientName` is set), never other workstations or fleet totals.
 *
 * Viewers NEVER receive:
 * - Real account names, emails, org names, account UUIDs, or OAuth/API secrets.
 * - Raw upstream error strings (which frequently embed account emails or org IDs).
 * - Other workstations' names, API keys, active session lists, or usage dimensions.
 * - Google validation/appeal URLs, AI credit balances, or billing/spend figures.
 */

const SAFE_QUOTA_KEYS = [
  'unified5h',
  'unified5hReset',
  'unified7d',
  'unified7dReset',
  'unified7dSonnet',
  'unified7dSonnetReset',
  'unified7dFable',
  'unified7dFableReset',
  'unified7dOpus',
  'unified7dOpusReset',
  'unified7dHaiku',
  'unified7dHaikuReset',
  'tokensLimit',
  'tokensRemaining',
  'resetsAt',
];

function pickSafeQuota(quota) {
  if (!quota || typeof quota !== 'object') return {};
  const out = {};
  for (const key of SAFE_QUOTA_KEYS) {
    if (quota[key] !== undefined) out[key] = quota[key];
  }
  return out;
}

function buildViewerOwnUsage(clientUsage, config, viewerUser) {
  const clientName = typeof viewerUser?.clientName === 'string' && viewerUser.clientName.trim()
    ? viewerUser.clientName.trim()
    : null;
  if (!clientName) {
    return {
      linked: false,
      clientName: null,
      requests: 0,
      connections: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      lastUsed: null,
      limits: null,
    };
  }
  const entryStats =
    (typeof clientUsage?.getClient === 'function' ? clientUsage.getClient(clientName) : null) ||
    (typeof clientUsage?.export === 'function' ? clientUsage.export()?.[clientName] : null) ||
    {};
  const inputTokens = Number(entryStats.inputTokens) || 0;
  const outputTokens = Number(entryStats.outputTokens) || 0;
  const dailyTokens = Number(entryStats.dailyTokens) || 0;
  const monthlyTokens = Number(entryStats.monthlyTokens) || 0;
  const keyEntry = (config?.proxy?.clientKeys || []).find((k) => k && k.name === clientName) || null;
  const numOrNull = (val) => {
    const n = Number(val);
    return val != null && val !== '' && Number.isFinite(n) && n > 0 ? n : null;
  };
  const limits = keyEntry
    ? {
        disabled: Boolean(keyEntry.disabled),
        expiresAt: keyEntry.expiresAt || null,
        maxDailyTokens: numOrNull(keyEntry.maxDailyTokens),
        maxMonthlyTokens: numOrNull(keyEntry.maxMonthlyTokens),
        maxTokens: numOrNull(keyEntry.maxTokens),
        allowedProviders: Array.isArray(keyEntry.allowedProviders) ? [...keyEntry.allowedProviders] : null,
        allowedModels: Array.isArray(keyEntry.allowedModels) ? [...keyEntry.allowedModels] : null,
      }
    : null;
  return {
    linked: true,
    clientName,
    requests: Number(entryStats.requests) || 0,
    connections: Number(entryStats.connections) || 0,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    dailyTokens,
    monthlyTokens,
    lastUsed: entryStats.lastUsed || null,
    limits,
  };
}

export function sanitizeStatusForViewer(status, { clientUsage = null, config = null, viewerUser = null } = {}) {
  const srcAccounts = Array.isArray(status?.accounts) ? status.accounts : [];
  const claude = srcAccounts
    .filter((a) => {
      const p = (a.provider || 'anthropic').toLowerCase();
      return p !== 'codex' && p !== 'grok';
    })
    .sort((a, b) => (a.priority || 0) - (b.priority || 0));
  const codex = srcAccounts
    .filter((a) => (a.provider || '').toLowerCase() === 'codex')
    .sort((a, b) => (a.priority || 0) - (b.priority || 0));
  const grok = srcAccounts
    .filter((a) => (a.provider || '').toLowerCase() === 'grok')
    .sort((a, b) => (a.priority || 0) - (b.priority || 0));

  const nameMap = new Map();
  const anonAccounts = [];

  const pushProviderList = (list, labelPrefix, idPrefix) => {
    list.forEach((a, idx) => {
      const anonName = `${labelPrefix} #${idx + 1}`;
      if (a.name) nameMap.set(a.name, anonName);
      anonAccounts.push({
        id: `viewer-${idPrefix}-${idx + 1}`,
        name: anonName,
        type: a.type || 'oauth',
        provider: a.provider || 'anthropic',
        planType: a.planType || null,
        email: null,
        accountId: null,
        orgName: null,
        organizationType: a.organizationType || null,
        hasClaudeMax: a.hasClaudeMax ?? null,
        hasClaudePro: a.hasClaudePro ?? null,
        priority: idx,
        disabled: Boolean(a.disabled),
        status: a.status || 'active',
        unavailable: a.unavailable || null,
        circuitBreaker: a.circuitBreaker ? { state: a.circuitBreaker.state } : null,
        latency: a.latency && typeof a.latency.ttftP95Ms === 'number'
          ? { ttftP95Ms: a.latency.ttftP95Ms }
          : null,
        drain: a.drain ? { draining: Boolean(a.drain.draining), mode: a.drain.mode || null } : null,
        lastError: a.lastError?.reason ? { reason: a.lastError.reason, status: a.lastError.status || null } : null,
        lastTest: a.lastTest ? { ok: Boolean(a.lastTest.ok), durationMs: a.lastTest.durationMs ?? null, reason: a.lastTest.reason || null } : null,
        sessions: Number(a.sessions) || 0,
        rateLimitedUntil: a.rateLimitedUntil || null,
        circuitBreakerUntil: a.circuitBreakerUntil || null,
        entitlementDeniedUntil: a.entitlementDeniedUntil || null,
        identityVerificationUntil: a.identityVerificationUntil || null,
        quota: pickSafeQuota(a.quota),
        usage: {},
      });
    });
  };

  pushProviderList(claude, 'Claude', 'claude');
  pushProviderList(codex, 'Codex', 'codex');
  pushProviderList(grok, 'Grok', 'grok');

  const mapName = (realName) => (realName && nameMap.has(realName) ? nameMap.get(realName) : null);
  const viewerUsage = buildViewerOwnUsage(clientUsage, config, viewerUser);
  const currentByProvider = {
    anthropic: mapName(status?.currentByProvider?.anthropic),
    codex: mapName(status?.currentByProvider?.codex),
  };
  if (grok.length > 0 || status?.currentByProvider?.grok != null) {
    currentByProvider.grok = mapName(status?.currentByProvider?.grok);
  }

  return {
    viewerMode: true,
    viewerUser: viewerUser?.username || null,
    viewerUsage,
    currentAccount: mapName(status?.currentAccount),
    currentByProvider,
    defaultTarget: mapName(status?.defaultTarget),
    sessions: {
      active: Number(status?.sessions?.active) || 0,
      known: Number(status?.sessions?.known) || 0,
    },
    server: status?.server?.uptimeSeconds != null
      ? { uptimeSeconds: status.server.uptimeSeconds }
      : undefined,
    routes: [],
    clients: {},
    usageDimensions: {},
    accounts: anonAccounts,
  };
}

function sanitizeAgyTelemetryForViewer(telemetry) {
  if (!telemetry || typeof telemetry !== 'object') return null;
  const out = {};
  if (telemetry.quotaSummary && Array.isArray(telemetry.quotaSummary.data)) {
    out.quotaSummary = {
      observedAt: telemetry.quotaSummary.observedAt || null,
      stale: Boolean(telemetry.quotaSummary.stale),
      data: telemetry.quotaSummary.data.map((m) => ({
        id: m?.id || null,
        groupId: m?.groupId || null,
        groupName: m?.groupName || null,
        displayName: m?.displayName || null,
        remainingFraction: typeof m?.remainingFraction === 'number' ? m.remainingFraction : null,
        resetAt: typeof m?.resetAt === 'number' ? m.resetAt : null,
        ...(m?.source === 'cli' ? { source: 'cli', observedAt: m.observedAt, stale: m.stale === true } : {}),
      })),
    };
  }
  if (telemetry.models && Array.isArray(telemetry.models.data)) {
    out.models = {
      observedAt: telemetry.models.observedAt || null,
      stale: Boolean(telemetry.models.stale),
      data: telemetry.models.data.map((m) => ({
        id: m?.id || null,
        displayName: m?.displayName || null,
        remainingFraction: typeof m?.remainingFraction === 'number' ? m.remainingFraction : null,
        resetAt: typeof m?.resetAt === 'number' ? m.resetAt : null,
      })),
    };
  }
  if (telemetry.plan && telemetry.plan.data) {
    out.plan = {
      observedAt: telemetry.plan.observedAt || null,
      stale: Boolean(telemetry.plan.stale),
      data: {
        tierId: telemetry.plan.data.tierId || null,
        name: telemetry.plan.data.name || null,
        label: telemetry.plan.data.label || null,
      },
    };
  }
  return Object.keys(out).length ? out : null;
}

export function sanitizeAgyForViewer(payload) {
  const srcAccounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
  const idMap = new Map();
  const anonAccounts = srcAccounts.map((a, idx) => {
    const anonId = `viewer-agy-${idx + 1}`;
    const anonName = `AGY #${idx + 1}`;
    if (a.id) idMap.set(a.id, anonId);
    const diag = a.diagnostics
      ? {
          status: a.diagnostics.status || null,
          routingStatus: a.diagnostics.routingStatus || null,
          checkedAt: a.diagnostics.checkedAt || null,
          telemetry: sanitizeAgyTelemetryForViewer(a.diagnostics.telemetry),
        }
      : null;
    const usage = a.usage && Array.isArray(a.usage.models)
      ? {
          updatedAt: a.usage.updatedAt || null,
          models: a.usage.models.map((m) => ({
            id: m?.id || null,
            label: m?.label || null,
            remaining: typeof m?.remaining === 'number' ? m.remaining : null,
            resetAt: typeof m?.resetAt === 'number' ? m.resetAt : null,
          })),
        }
      : null;
    return {
      id: anonId,
      name: anonName,
      email: '',
      order: idx,
      enabled: a.enabled !== false,
      pinned: Boolean(a.pinned),
      quotaUntil: a.quotaUntil || null,
      quotaMessage: null,
      usage,
      health: a.health
        ? {
            reason: a.health.reason || null,
            until: a.health.until || null,
            requiresReview: Boolean(a.health.requiresReview),
          }
        : null,
      modelQuotas: a.modelQuotas && typeof a.modelQuotas === 'object' ? { ...a.modelQuotas } : {},
      subscription: a.subscription
        ? {
            id: a.subscription.id || null,
            name: a.subscription.name || null,
            updatedAt: a.subscription.updatedAt || null,
          }
        : null,
      stats: { requests: 0, inputTokens: 0, outputTokens: 0, lastAt: null },
      usedBy: [],
      busy: Number(a.busy) || 0,
      diagnostics: diag,
      modelCatalog: a.modelCatalog
        ? {
            models: Array.isArray(a.modelCatalog.models) ? [...a.modelCatalog.models] : [],
            available: Boolean(a.modelCatalog.available),
            stale: Boolean(a.modelCatalog.stale),
            updatedAt: a.modelCatalog.updatedAt || null,
          }
        : null,
    };
  });

  return {
    ok: true,
    viewerMode: true,
    enabled: payload?.enabled !== false,
    visible: payload?.visible !== false,
    pinned: payload?.pinned ? (idMap.get(payload.pinned) || null) : null,
    models: Array.isArray(payload?.models) ? [...payload.models] : [],
    events: [],
    queue: [],
    accounts: anonAccounts,
  };
}

/**
 * Produce a strict read-only, secret-free, PII-free view of `/api/muse/accounts`
 * for `viewer` role sessions (anonymizes account names, emails, vaultRefs,
 * exchangeDirs, and raw error details).
 */
export function sanitizeMuseForViewer(payload) {
  const accounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
  const anonAccounts = accounts.map((a, idx) => ({
    name: `Muse #${idx + 1}`,
    label: `Muse #${idx + 1}`,
    email: null,
    vaultRef: null,
    vpnRegion: a.vpnRegion || 'us',
    exchangeDir: null,
    batchPrefix: null,
    enabled: a.enabled !== false,
    state: a.state || 'unknown',
    hasSession: Boolean(a.hasSession),
    hasMuseCodeAuth: Boolean(a.hasMuseCodeAuth),
    museCodeConnected: Boolean(a.museCodeConnected),
    vmAuthExpiresAt: a.vmAuthExpiresAt || null,
    vmAuthExpiringSoon: Boolean(a.vmAuthExpiringSoon),
    tokenLimitReportedAt: a.tokenLimitReportedAt || null,
    tokenLimitResetAt: a.tokenLimitResetAt || null,
    tokenLimitResetDatePassed: Boolean(a.tokenLimitResetDatePassed),
    awaitingApproval: Boolean(a.awaitingApproval || a.state === 'awaiting_approval'),
    approvalType: a.approvalType === 'ui' || a.approvalType === 'chat_text' ? a.approvalType : null,
    lastReplyAt: a.lastReplyAt || null,
    lastActivityAt: a.lastActivityAt || null,
    usage: a.usage
      ? {
          plan: a.usage.plan || null,
          weeklyUsedPct: typeof a.usage.weeklyUsedPct === 'number' ? a.usage.weeklyUsedPct : null,
          weeklyResetsText: a.usage.weeklyResetsText || null,
          resetDatePassed: Boolean(a.usage.resetDatePassed),
          additionalUsedPct: typeof a.usage.additionalUsedPct === 'number' ? a.usage.additionalUsedPct : null,
          additionalRemainingText: a.usage.additionalRemainingText || null,
          checkedAt: a.usage.checkedAt || null,
        }
      : null,
    lastUsageCheck: a.lastUsageCheck
      ? { at: a.lastUsageCheck.at, result: a.lastUsageCheck.result, automatic: a.lastUsageCheck.automatic === true }
      : null,
    googleDriveConnected: typeof a.googleDriveConnected === 'boolean' ? a.googleDriveConnected : null,
    googleDriveEmail: null,
    egress: a.egress
      ? { ok: Boolean(a.egress.ok), mode: a.egress.mode || null, country: a.egress.country || null, stale: Boolean(a.egress.stale) }
      : null,
  }));

  const regions = {};
  for (const [id, r] of Object.entries(payload?.regions || {})) {
    regions[id] = {
      regionId: id,
      label: r?.label || id,
      mode: r?.mode || null,
      requiredCountry: r?.requiredCountry || null,
      ok: Boolean(r?.ok),
      country: r?.country || null,
      stale: Boolean(r?.stale),
    };
  }

  const rawSum = payload?.summary && typeof payload.summary === 'object' ? payload.summary : null;
  const summary = rawSum
    ? {
        total: Number(rawSum.total) || 0,
        enabled: Number(rawSum.enabled) || 0,
        healthy: Number(rawSum.healthy) || 0,
        tokenLimited: Number(rawSum.tokenLimited) || 0,
        loginRequired: Number(rawSum.loginRequired) || 0,
        vpnUnavailable: Number(rawSum.vpnUnavailable) || 0,
        vpnTotalRegions: Number(rawSum.vpnTotalRegions) || 0,
        vpnHealthyRegions: Number(rawSum.vpnHealthyRegions) || 0,
      }
    : null;

  return {
    ok: true,
    viewerMode: true,
    enabled: Boolean(payload?.enabled),
    defaultRegion: payload?.defaultRegion || 'us-east',
    bridgeBusy: Boolean(payload?.bridgeBusy),
    regions,
    summary,
    accounts: anonAccounts,
  };
}
