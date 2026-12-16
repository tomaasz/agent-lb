// Secret-safe redacted configuration & operational state backup builder (REC-03).
//
// Produces a deterministic JSON snapshot suitable for incident triage, config
// archiving, or disaster-recovery checklists without ever leaking credentials,
// refresh tokens, API keys, SMTP passwords, or admin password hashes.

import { maskSecret } from './access-control.js';
import { redactMuseConfig } from './muse-config.js';

const SENSITIVE_KEY_RE = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|credential|credentials|password|password[_-]?hash|pass|salt|secret|session[_-]?secret|private[_-]?key|client[_-]?secret|token|authorization|cookie|cookies|smtp[_-]?pass|webhook[_-]?secret|signing[_-]?key|_deadRefreshToken|service[_-]?account[_-]?token|connect[_-]?token|vault[_-]?token)$/i;

const TOKEN_VALUE_PATTERNS = [
  /\bops_[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bya29\.[A-Za-z0-9._-]{12,}\b/g,
  /(?:^|[\s"'=:(])1\/\/[A-Za-z0-9._-]{12,}/g,
  /\btc-[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bhttps?:\/\/[^\s"'<>]*@[^\s"'<>]+/gi,
  /([?&](?:token|key|api_key|apikey|code|secret|sig|password|pass)=)[^&\s"'<>]+/gi,
];

/**
 * Redacts a URL so credentials and query secrets never leave the server.
 * Keeps scheme, host, port, and pathname only.
 */
export function redactUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    const portPart = parsed.port ? `:${parsed.port}` : '';
    const hasQuery = parsed.search && parsed.search.length > 1;
    return `${parsed.protocol}//${parsed.hostname}${portPart}${parsed.pathname}${hasQuery ? '?[REDACTED]' : ''}`;
  } catch {
    return '[REDACTED_URL]';
  }
}

/**
 * Scrubs raw credential/JWT patterns from arbitrary strings.
 */
export function scrubStringSecrets(value) {
  if (typeof value !== 'string') return value;
  let out = value;
  for (const re of TOKEN_VALUE_PATTERNS) {
    out = out.replace(re, (match, group1) => {
      if (typeof group1 === 'string' && group1.endsWith('=')) {
        return `${group1}[REDACTED]`;
      }
      if (/^[\s"'=:(]1\/\//.test(match)) {
        return `${match[0]}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return out;
}

/**
 * Defense-in-depth recursive scrubber that strips/redacts any sensitive key or
 * token-like string anywhere in the exported object tree.
 */
export function redactSensitiveTree(node, depth = 0) {
  if (depth > 16 || node == null) return node;
  if (typeof node === 'string') return scrubStringSecrets(node);
  if (typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map((item) => redactSensitiveTree(item, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      if (v != null && v !== '') {
        out[k] = '[REDACTED]';
      }
      continue;
    }
    out[k] = redactSensitiveTree(v, depth + 1);
  }
  return out;
}

function sanitizeProxyConfig(proxy = {}) {
  const clientKeys = Array.isArray(proxy.clientKeys)
    ? proxy.clientKeys.map((entry) => ({
        name: entry?.name || 'unnamed',
        key: entry?.key ? maskSecret(entry.key) : null,
        created: entry?.created || null,
        allowCredentialRelay: entry?.allowCredentialRelay === true,
        routing: entry?.routing ? redactSensitiveTree(entry.routing) : null,
        quota: entry?.quota ? redactSensitiveTree(entry.quota) : null,
        maxRpm: entry?.maxRpm ?? null,
      }))
    : [];

  const rawUsers = Array.isArray(proxy.webAuth?.users)
    ? proxy.webAuth.users
    : (Array.isArray(proxy.users) ? proxy.users : []);
  const users = rawUsers.map((u) => ({
    username: u?.username || 'unknown',
    role: u?.role || 'viewer',
    created: u?.created || null,
  }));

  const rawSmtp = proxy.webAuth?.smtp || proxy.smtp || null;
  const smtp = rawSmtp
    ? {
        enabled: Boolean(rawSmtp.enabled ?? rawSmtp.host),
        host: rawSmtp.host || null,
        port: rawSmtp.port ?? null,
        secure: rawSmtp.secure ?? null,
        user: rawSmtp.user ? maskSecret(rawSmtp.user) : null,
        from: rawSmtp.from || null,
        to: rawSmtp.to || null,
        hasPassword: Boolean(rawSmtp.pass || rawSmtp.password),
      }
    : null;

  const notifications = proxy.notifications
    ? {
        enabled: Boolean(proxy.notifications.enabled),
        cooldownSeconds: proxy.notifications.cooldownSeconds ?? null,
        webhookUrl: redactUrl(proxy.notifications.webhookUrl),
        webhookUrls: Array.isArray(proxy.notifications.webhookUrls)
          ? proxy.notifications.webhookUrls.map((u) => redactUrl(u)).filter(Boolean)
          : [],
        emailEnabled: Boolean(proxy.notifications.email?.enabled),
      }
    : null;

  return {
    port: proxy.port ?? null,
    bind: proxy.host || proxy.bind || null,
    upstream: redactUrl(proxy.upstream),
    hasAdminApiKey: Boolean(proxy.apiKey),
    adminApiKeyMask: proxy.apiKey ? maskSecret(proxy.apiKey) : null,
    hasAdminPassword: Boolean(
      proxy.webAuth?.passwordHash || proxy.adminPasswordHash || proxy.adminPassword
    ),
    trustedProxies: Array.isArray(proxy.trustedProxies) ? [...proxy.trustedProxies] : [],
    clientKeys,
    users,
    smtp,
    notifications,
  };
}

function sanitizePoolAccount(account, rawAccount = null) {
  return {
    id: account.id || null,
    name: account.name || null,
    provider: account.provider || 'anthropic',
    type: account.type || 'oauth',
    planType: account.planType || null,
    email: account.email || null,
    accountId: account.accountId || null,
    orgName: account.orgName || null,
    organizationType: account.organizationType || null,
    rateLimitTier: account.rateLimitTier || null,
    seatTier: account.seatTier || null,
    priority: account.priority ?? 0,
    disabled: Boolean(account.disabled),
    routingPolicy: account.routingPolicy || 'normal',
    maxUsage: account.maxUsage ?? null,
    hasCredential: Boolean(
      account.hasCredential
      || account.credential
      || account.accessToken
      || account.apiKey
      || rawAccount?.credential
      || rawAccount?.accessToken
      || rawAccount?.apiKey
    ),
    hasRefreshToken: Boolean(
      account.hasRefreshToken
      || account.refreshToken
      || rawAccount?.refreshToken
    ),
    expiresAt: account.expiresAt || null,
    status: account.status || null,
    unavailable: account.unavailable || null,
    deadRefreshToken: Boolean(account.deadRefreshToken),
    needsRelogin: Boolean(account.needsRelogin),
    quota: account.quota ? redactSensitiveTree(account.quota) : null,
    usage: account.usage ? redactSensitiveTree(account.usage) : null,
    lastError: account.lastError ? redactSensitiveTree(account.lastError) : null,
    lastTest: account.lastTest ? redactSensitiveTree(account.lastTest) : null,
  };
}

function sanitizeAgyAccount(account) {
  return {
    id: account.id || null,
    email: account.email || null,
    label: account.label || null,
    enabled: account.enabled !== false,
    pinned: Boolean(account.pinned),
    planTier: account.planTier || account.subscription?.planTier || null,
    diagnosticsStatus: account.diagnosticsStatus || account.diagnostics?.status || null,
    quotaBlocked: Boolean(account.quotaBlocked),
    healthError: account.healthError ? scrubStringSecrets(String(account.healthError)) : null,
    quotaSummary: account.quotaSummary ? redactSensitiveTree(account.quotaSummary) : null,
  };
}

/**
 * Builds a complete, secret-safe redacted backup snapshot of Agent LB config
 * and runtime operational state.
 */
export function buildRedactedBackup({
  config = {},
  accountManager = null,
  healthChecker = null,
  agyAccounts = null,
  alerts = null,
  version = null,
  exportedAt = new Date().toISOString(),
} = {}) {
  const statusSnapshot = accountManager?.getStatus
    ? accountManager.getStatus({ compact: true })
    : null;

  const liveAccounts = Array.isArray(accountManager?.accounts) ? accountManager.accounts : [];
  const poolAccounts = statusSnapshot?.accounts
    ? statusSnapshot.accounts.map((acc, idx) => {
        const rawMatch = liveAccounts.find(
          (la) => (acc.id && la.id === acc.id) || (acc.name && la.name === acc.name)
        ) || liveAccounts[idx] || null;
        return sanitizePoolAccount(acc, rawMatch);
      })
    : (Array.isArray(config.accounts) ? config.accounts.map((acc) => sanitizePoolAccount(acc)) : []);

  const agyList = Array.isArray(agyAccounts)
    ? agyAccounts.map(sanitizeAgyAccount)
    : [];

  const payload = {
    schemaVersion: 1,
    redacted: true,
    exportedAt,
    version: version || null,
    config: {
      proxy: sanitizeProxyConfig(config.proxy || {}),
      switchThreshold: config.switchThreshold ?? statusSnapshot?.switchThreshold ?? null,
      distributeSessions: config.distributeSessions ?? statusSnapshot?.sessions?.distribute ?? null,
      expiryRouting: config.expiryRouting ?? statusSnapshot?.expiryRouting ?? null,
      crossProviderFallback: Boolean(config.crossProviderFallback ?? statusSnapshot?.crossProviderFallback),
      routes: statusSnapshot?.routes || config.routes || {},
      autoHealthCheck: config.autoHealthCheck || null,
      autoReset: statusSnapshot?.autoReset || config.autoReset || null,
      logging: config.logging ? redactSensitiveTree(config.logging) : null,
      vault: config.vault
        ? {
            enabled: Boolean(config.vault.enabled),
            provider: config.vault.provider || '1password',
            mode: config.vault.mode || 'cli',
            vaults: Array.isArray(config.vault.vaults) ? [...config.vault.vaults] : [],
            tag: config.vault.tag || null,
            connectUrl: config.vault.connectUrl ? redactUrl(config.vault.connectUrl) : null,
            hasServiceAccountToken: Boolean(config.vault.serviceAccountToken),
            hasConnectToken: Boolean(config.vault.connectToken),
          }
        : null,
      brokerBridge: config.brokerBridge
        ? {
            enabled: Boolean(config.brokerBridge.enabled),
            baseUrl: config.brokerBridge.baseUrl ? redactUrl(config.brokerBridge.baseUrl) : null,
            allowPrivate: Boolean(config.brokerBridge.allowPrivate),
            allowBanWriteback: Boolean(config.brokerBridge.allowBanWriteback),
            hasApiToken: Boolean(config.brokerBridge.apiToken),
          }
        : null,
      muse: config.muse ? redactMuseConfig(config.muse) : null,
    },
    accounts: poolAccounts,
    agy: {
      count: agyList.length,
      accounts: agyList,
    },
    operationalState: {
      currentAccount: statusSnapshot?.currentAccount || null,
      currentByProvider: statusSnapshot?.currentByProvider || null,
      defaultTarget: statusSnapshot?.defaultTarget || null,
      healthCheck: healthChecker?.getStatus ? healthChecker.getStatus({ historyLimit: 50 }) : null,
      alerts: alerts ? redactSensitiveTree(alerts) : null,
    },
  };

  return redactSensitiveTree(payload);
}
