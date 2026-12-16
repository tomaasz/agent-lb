// @ts-check
// Password-manager vault discovery, safe live credential probing, pool
// deduplication, and ranked "worth adding to AgentLB" recommendations.
//
// Security invariants:
// - Never returns raw secrets, API keys, passwords, or OAuth tokens.
// - Never attempts headless username+password login or CAPTCHA bypass;
//   `login_only` items are recommended for guided official OAuth login.

import { mintAccountId } from './account-id.js';
import { createOnePasswordAdapter } from './vault-1password.js';
import {
  classifyVaultItem,
  secretFingerprint,
  SUPPORTED_VAULT_PROVIDER_IDS,
} from './vault-provider.js';

const PROBE_TIMEOUT_MS = 10_000;
const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models?limit=5';
const OPENAI_MODELS_URL = 'https://api.openai.com/v1/models';
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';

/**
 * Instantiate the configured VaultProvider adapter.
 *
 * @param {any} vaultConfig
 * @param {{ env?: Record<string, string | undefined>, execFileFn?: any, fetchFn?: typeof fetch }} [hooks]
 */
export function createVaultAdapter(vaultConfig, hooks = {}) {
  const provider = String(vaultConfig?.provider || '1password').trim().toLowerCase();
  if (!SUPPORTED_VAULT_PROVIDER_IDS.has(provider)) {
    throw new Error(`Unsupported vault provider: ${provider}`);
  }
  return createOnePasswordAdapter(vaultConfig, hooks);
}

/**
 * Match a classified vault item against existing AgentLB pool accounts and
 * optional AGY accounts without revealing or comparing raw secrets in logs.
 *
 * @param {{ summary: any, secret: any }} classified
 * @param {any[]} poolAccounts
 * @param {any[]} agyAccounts
 * @param {any[]} [museAccounts]
 */
export function matchCandidateInPool(classified, poolAccounts = [], agyAccounts = [], museAccounts = []) {
  const { summary, secret } = classified;
  const emailLower = summary.email ? String(summary.email).trim().toLowerCase() : null;

  const findInMuse = () => {
    for (const acc of museAccounts || []) {
      if (!acc) continue;
      const byRef = acc.vaultRef?.itemId && summary.itemId && acc.vaultRef.itemId === summary.itemId;
      const byEmail = emailLower && typeof acc.email === 'string' && acc.email.trim().toLowerCase() === emailLower;
      if (byRef || byEmail) {
        const needsAttention = acc.state === 'login_required' || acc.state === 'vpn_unavailable';
        return {
          inPool: true,
          poolType: 'muse',
          accountId: acc.name || null,
          accountName: acc.name || acc.email || null,
          needsAttention,
          matchReason: byRef ? 'vault_ref' : 'email',
        };
      }
    }
    return null;
  };

  if (summary.provider === 'muse') {
    return findInMuse() || { inPool: false, poolType: null, accountId: null, accountName: null, needsAttention: false, matchReason: null };
  }

  const findInAgy = () => {
    for (const acc of agyAccounts || []) {
      if (!acc) continue;
      const byRef = acc.vaultRef?.itemId && summary.itemId && acc.vaultRef.itemId === summary.itemId;
      const byEmail = emailLower && typeof acc.email === 'string' && acc.email.trim().toLowerCase() === emailLower;
      if (byRef || byEmail) {
        const diag = acc.diagnostics?.routingStatus || acc.diagnostics?.status || null;
        const needsAttention = Boolean(
          acc.health?.requiresReview ||
          (diag && ['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation'].includes(diag)),
        );
        return {
          inPool: true,
          poolType: 'agy',
          accountId: acc.id || null,
          accountName: acc.name || acc.email || acc.id || null,
          needsAttention,
          matchReason: byRef ? 'vault_ref' : 'email',
        };
      }
    }
    return null;
  };

  if (summary.provider === 'agy') {
    return findInAgy() || { inPool: false, poolType: null, accountId: null, accountName: null, needsAttention: false, matchReason: null };
  }

  for (const acc of poolAccounts || []) {
    if (!acc) continue;
    const accProvider = acc.provider || 'anthropic';
    if (summary.provider !== 'unknown' && accProvider !== summary.provider) continue;

    const byRef = acc.vaultRef?.itemId && summary.itemId && acc.vaultRef.itemId === summary.itemId;
    const accEmail = typeof acc.email === 'string' && acc.email.trim()
      ? acc.email.trim().toLowerCase()
      : (typeof acc.name === 'string' && acc.name.includes('@') ? acc.name.trim().toLowerCase() : null);
    const byEmail = Boolean(emailLower && accEmail && accEmail === emailLower);
    const accFp = secretFingerprint(acc.apiKey || acc.accessToken || acc.credential || acc.refreshToken || null);
    const byFp = Boolean(secret.fingerprint && accFp && secret.fingerprint === accFp);

    if (byRef || byEmail || byFp) {
      const needsAttention = Boolean(
        acc.deadRefreshToken ||
        acc._deadRefreshToken ||
        acc.needsRelogin ||
        acc.status === 'error' ||
        acc.status === 'auth' ||
        acc.unavailable === 'auth' ||
        acc.unavailable === 'unauthorized' ||
        acc.unavailable === 'error',
      );
      return {
        inPool: true,
        poolType: accProvider,
        accountId: acc.id || null,
        accountName: acc.name || acc.email || acc.id || null,
        needsAttention,
        matchReason: byRef ? 'vault_ref' : (byFp ? 'secret_fingerprint' : 'email'),
      };
    }
  }

  if (summary.provider === 'unknown' && emailLower) {
    const agyMatch = findInAgy();
    if (agyMatch) return agyMatch;
  }

  return { inPool: false, poolType: null, accountId: null, accountName: null, needsAttention: false, matchReason: null };
}

/**
 * Safely parse a float header value in [0, 1].
 *
 * @param {string | null} raw
 * @returns {number | null}
 */
function parseUnitFraction(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(1, Math.round(n * 10_000) / 10_000);
}

/**
 * Perform a lightweight, zero-mutation live credential probe against upstream
 * APIs for API keys and OAuth tokens. Never attempts password login.
 *
 * @param {{ summary: any, secret: any }} classified
 * @param {{ fetchFn?: typeof fetch, timeoutMs?: number }} [opts]
 */
export async function probeVaultCandidate(classified, opts = {}) {
  const { summary, secret } = classified;
  const fetchImpl = opts.fetchFn || globalThis.fetch;
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : PROBE_TIMEOUT_MS;

  if (summary.credentialKind === 'login_only') {
    return {
      tested: false,
      ok: false,
      status: null,
      reason: 'login_only_requires_oauth',
      utilization5h: null,
      utilization7d: null,
      modelCount: null,
      durationMs: 0,
    };
  }
  if (summary.provider === 'unknown' || summary.credentialKind === 'unknown') {
    return {
      tested: false,
      ok: false,
      status: null,
      reason: 'unrecognized_provider_or_secret',
      utilization5h: null,
      utilization7d: null,
      modelCount: null,
      durationMs: 0,
    };
  }

  const startedAt = Date.now();
  try {
    if (summary.provider === 'anthropic') {
      /** @type {Record<string, string>} */
      const headers = {
        'anthropic-version': '2023-06-01',
        Accept: 'application/json',
      };
      if (summary.credentialKind === 'api_key' && secret.apiKey) {
        headers['x-api-key'] = secret.apiKey;
      } else if (secret.accessToken) {
        headers.Authorization = `Bearer ${secret.accessToken}`;
        headers['anthropic-beta'] = 'oauth-2025-04-20';
      } else {
        return {
          tested: false,
          ok: false,
          status: null,
          reason: 'missing_access_token',
          utilization5h: null,
          utilization7d: null,
          modelCount: null,
          durationMs: Date.now() - startedAt,
        };
      }

      const res = await fetchImpl(ANTHROPIC_MODELS_URL, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const u5h = parseUnitFraction(res.headers.get('anthropic-ratelimit-unified-5h-utilization'));
      const u7d = parseUnitFraction(res.headers.get('anthropic-ratelimit-unified-7d-utilization'));
      let modelCount = null;
      if (res.ok) {
        const json = await res.json().catch(() => null);
        if (Array.isArray(json?.data)) modelCount = json.data.length;
      } else {
        await res.arrayBuffer().catch(() => {});
      }
      return {
        tested: true,
        ok: res.ok,
        status: res.status,
        reason: res.ok ? 'ok' : (res.status === 429 ? 'quota_limited' : (res.status === 401 || res.status === 403 ? 'auth_failed' : `http_${res.status}`)),
        utilization5h: u5h,
        utilization7d: u7d,
        modelCount,
        durationMs: Date.now() - startedAt,
      };
    }

    if (summary.provider === 'codex') {
      if (summary.credentialKind === 'api_key' && secret.apiKey) {
        const res = await fetchImpl(OPENAI_MODELS_URL, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${secret.apiKey}`,
            Accept: 'application/json',
          },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        let modelCount = null;
        if (res.ok) {
          const json = await res.json().catch(() => null);
          if (Array.isArray(json?.data)) modelCount = json.data.length;
        } else {
          await res.arrayBuffer().catch(() => {});
        }
        return {
          tested: true,
          ok: res.ok,
          status: res.status,
          reason: res.ok ? 'ok' : (res.status === 429 ? 'quota_limited' : (res.status === 401 || res.status === 403 ? 'auth_failed' : `http_${res.status}`)),
          utilization5h: null,
          utilization7d: null,
          modelCount,
          durationMs: Date.now() - startedAt,
        };
      }

      if (secret.accessToken) {
        /** @type {Record<string, string>} */
        const headers = {
          Authorization: `Bearer ${secret.accessToken}`,
          Accept: 'application/json',
        };
        if (secret.chatgptAccountId) headers['ChatGPT-Account-Id'] = secret.chatgptAccountId;
        const res = await fetchImpl(CODEX_USAGE_URL, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        let u5h = null;
        let u7d = null;
        if (res.ok) {
          const json = await res.json().catch(() => null);
          const p = json?.rate_limit?.primary_window?.used_percent;
          const s = json?.rate_limit?.secondary_window?.used_percent;
          if (typeof p === 'number' && Number.isFinite(p)) u5h = Math.min(1, Math.max(0, p / 100));
          if (typeof s === 'number' && Number.isFinite(s)) u7d = Math.min(1, Math.max(0, s / 100));
        } else {
          await res.arrayBuffer().catch(() => {});
        }
        return {
          tested: true,
          ok: res.ok,
          status: res.status,
          reason: res.ok ? 'ok' : (res.status === 429 ? 'quota_limited' : (res.status === 401 || res.status === 403 ? 'auth_failed' : `http_${res.status}`)),
          utilization5h: u5h,
          utilization7d: u7d,
          modelCount: null,
          durationMs: Date.now() - startedAt,
        };
      }
    }

    if (summary.provider === 'agy') {
      // AGY tokens are validated locally for shape; full Google check runs on AGY OAuth onboarding.
      const hasToken = Boolean(secret.refreshToken || secret.accessToken);
      return {
        tested: false,
        ok: hasToken,
        status: null,
        reason: hasToken ? 'agy_token_present_use_oauth_or_import' : 'login_only_requires_oauth',
        utilization5h: null,
        utilization7d: null,
        modelCount: null,
        durationMs: Date.now() - startedAt,
      };
    }

    return {
      tested: false,
      ok: false,
      status: null,
      reason: 'unsupported_credential_shape',
      utilization5h: null,
      utilization7d: null,
      modelCount: null,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      tested: true,
      ok: false,
      status: null,
      reason: err?.name === 'TimeoutError' ? 'timeout' : 'network_error',
      utilization5h: null,
      utilization7d: null,
      modelCount: null,
      durationMs: Date.now() - startedAt,
    };
  }
}

/**
 * Compute deterministic recommendation category, priority score (0-100), and
 * human-readable reason codes for a discovered vault candidate.
 *
 * @param {{ summary: any, poolMatch: any, probeResult: any }} input
 */
export function evaluateVaultRecommendation({ summary, poolMatch, probeResult }) {
  /** @type {string[]} */
  const reasons = [];

  if (summary.provider === 'unknown' || summary.credentialKind === 'unknown') {
    reasons.push('unrecognized_item');
    return { recommendation: 'invalid', score: 5, reasons, canDirectImport: false, action: 'none' };
  }

  if (poolMatch.inPool && !poolMatch.needsAttention) {
    reasons.push(`matched_in_pool:${poolMatch.matchReason}`);
    return { recommendation: 'already_in_pool', score: 20, reasons, canDirectImport: false, action: 'none' };
  }

  if (summary.credentialKind === 'login_only') {
    if (summary.provider === 'muse') {
      reasons.push('guided_muse_login_required');
      if (poolMatch.needsAttention) {
        reasons.push('pool_account_needs_relogin');
        return { recommendation: 'needs_guided_login', score: 75, reasons, canDirectImport: false, action: 'start_muse_login' };
      }
      return { recommendation: 'needs_guided_login', score: 65, reasons, canDirectImport: false, action: 'start_muse_login' };
    }
    reasons.push('guided_oauth_required');
    if (poolMatch.needsAttention) {
      reasons.push('pool_account_needs_relogin');
      return { recommendation: 'needs_oauth', score: 75, reasons, canDirectImport: false, action: 'start_oauth' };
    }
    return { recommendation: 'needs_oauth', score: 65, reasons, canDirectImport: false, action: 'start_oauth' };
  }

  if (summary.credentialKind === 'oauth_token' && summary.hasAccessToken === false) {
    reasons.push('missing_access_token_oauth_required');
    return {
      recommendation: 'needs_oauth',
      score: poolMatch.needsAttention ? 74 : 64,
      reasons,
      canDirectImport: false,
      action: 'start_oauth',
    };
  }

  const canDirectImport = (summary.provider === 'anthropic' || summary.provider === 'codex') &&
    (summary.credentialKind === 'api_key' || (summary.credentialKind === 'oauth_token' && summary.hasAccessToken !== false));

  if (probeResult?.tested) {
    if (!probeResult.ok) {
      if (probeResult.status === 429 || probeResult.reason === 'quota_limited') {
        reasons.push('upstream_429_quota_limited');
        return {
          recommendation: 'quota_limited',
          score: 45,
          reasons,
          canDirectImport,
          action: canDirectImport ? (poolMatch.inPool ? 'update' : 'import') : 'start_oauth',
        };
      }
      reasons.push(probeResult.reason || 'probe_failed');
      return { recommendation: 'invalid', score: 10, reasons, canDirectImport: false, action: 'none' };
    }

    const maxUtil = Math.max(probeResult.utilization5h ?? 0, probeResult.utilization7d ?? 0);
    if (maxUtil >= 0.90) {
      reasons.push('high_quota_utilization');
      return {
        recommendation: 'quota_limited',
        score: 50,
        reasons,
        canDirectImport,
        action: canDirectImport ? (poolMatch.inPool ? 'update' : 'import') : 'start_oauth',
      };
    }

    reasons.push('live_probe_passed');
    if (poolMatch.inPool && poolMatch.needsAttention) {
      reasons.push('replaces_unhealthy_pool_account');
      return {
        recommendation: 'update_recommended',
        score: 98,
        reasons,
        canDirectImport,
        action: canDirectImport ? 'update' : 'start_oauth',
      };
    }

    const headroomBonus = Math.round((1 - maxUtil) * 15);
    return {
      recommendation: 'recommended',
      score: Math.min(100, 80 + headroomBonus),
      reasons,
      canDirectImport,
      action: canDirectImport ? 'import' : 'start_oauth',
    };
  }

  // Not live-probed yet (fast catalog scan)
  reasons.push('not_probed_yet');
  if (summary.provider === 'agy') {
    return { recommendation: 'needs_oauth', score: 60, reasons, canDirectImport: false, action: 'start_oauth' };
  }
  if (poolMatch.inPool && poolMatch.needsAttention) {
    reasons.push('pool_account_needs_attention');
    return { recommendation: 'update_recommended', score: 82, reasons, canDirectImport, action: 'update' };
  }
  return { recommendation: 'recommended', score: 78, reasons, canDirectImport, action: 'import' };
}

/**
 * Discover, classify, match against pool, optionally live-probe, and rank all
 * candidate accounts in configured technical vault(s).
 *
 * @param {{
 *   vaultConfig: any,
 *   poolAccounts?: any[],
 *   agyAccounts?: any[],
 *   museAccounts?: any[],
 *   probe?: boolean,
 *   vaults?: string[],
 *   tag?: string | null,
 *   maxConcurrent?: number,
 *   hooks?: { env?: Record<string, string | undefined>, execFileFn?: any, fetchFn?: typeof fetch, probeFn?: any },
 * }} params
 */
export async function discoverVaultCandidates({
  vaultConfig,
  poolAccounts = [],
  agyAccounts = [],
  museAccounts = [],
  probe = false,
  vaults = undefined,
  tag = undefined,
  maxConcurrent = 3,
  hooks = {},
}) {
  const adapter = createVaultAdapter(vaultConfig, hooks);
  const effectiveVaults = Array.isArray(vaults) && vaults.length > 0 ? vaults : (vaultConfig?.vaults || []);
  const effectiveTag = tag !== undefined ? tag : (vaultConfig?.tag || null);
  const { vaults: scannedVaults, items } = await adapter.listDetailedItems({
    vaults: effectiveVaults,
    tag: effectiveTag,
  });

  const classifiedList = items.map((raw) => classifyVaultItem(raw));
  const probeImpl = hooks.probeFn || ((c) => probeVaultCandidate(c, { fetchFn: hooks.fetchFn, timeoutMs: PROBE_TIMEOUT_MS }));

  /** @type {any[]} */
  const results = new Array(classifiedList.length);
  const concurrency = Math.max(1, Math.min(5, Number(maxConcurrent) || 3));
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= classifiedList.length) break;
      const classified = classifiedList[idx];
      const poolMatch = matchCandidateInPool(classified, poolAccounts, agyAccounts, museAccounts);
      const shouldProbe = Boolean(
        probe &&
        (classified.summary.credentialKind === 'api_key' || classified.summary.credentialKind === 'oauth_token') &&
        (!poolMatch.inPool || poolMatch.needsAttention),
      );
      const probeResult = shouldProbe ? await probeImpl(classified) : null;
      const evalRes = evaluateVaultRecommendation({
        summary: classified.summary,
        poolMatch,
        probeResult,
      });

      results[idx] = {
        ...classified.summary,
        poolMatch,
        probeResult,
        recommendation: evalRes.recommendation,
        score: evalRes.score,
        reasons: evalRes.reasons,
        canDirectImport: evalRes.canDirectImport,
        action: evalRes.action,
      };
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, classifiedList.length)) }, () => worker()));

  results.sort((a, b) => (b.score - a.score) || String(a.title).localeCompare(String(b.title)));

  const counts = {
    total: results.length,
    recommended: 0,
    update_recommended: 0,
    needs_oauth: 0,
    needs_guided_login: 0,
    quota_limited: 0,
    already_in_pool: 0,
    invalid: 0,
  };
  for (const r of results) {
    if (Object.hasOwn(counts, r.recommendation)) {
      counts[r.recommendation] += 1;
    }
  }

  return {
    provider: adapter.provider,
    mode: adapter.mode,
    scannedVaults,
    probed: Boolean(probe),
    scannedAt: new Date().toISOString(),
    counts,
    candidates: results,
  };
}

/**
 * Build a canonical AgentLB account record from a vault item fetched directly
 * on the server (never trusting raw credentials from browser input).
 *
 * @param {any} rawItem
 * @param {{ name?: string | null, priority?: number, vaultProvider?: string }} [opts]
 */
export function buildImportedAccountFromVaultItem(rawItem, opts = {}) {
  const classified = classifyVaultItem(rawItem);
  const { summary, secret } = classified;

  if (summary.provider !== 'anthropic' && summary.provider !== 'codex') {
    throw new Error(
      summary.provider === 'agy'
        ? 'AGY Google accounts must be added via the guided Google OAuth flow in the AGY tab'
        : 'Cannot determine provider (anthropic or codex) for this vault item',
    );
  }
  if (summary.credentialKind !== 'api_key' && summary.credentialKind !== 'oauth_token') {
    throw new Error('Vault item has no API key or OAuth token; use the guided OAuth login button instead');
  }

  const cleanName = typeof opts.name === 'string' && opts.name.trim()
    ? opts.name.trim().slice(0, 96)
    : (summary.email || summary.title || `${summary.provider}-vault`).slice(0, 96);
  const priority = Number.isInteger(opts.priority) ? Number(opts.priority) : 0;

  const vaultRef = {
    provider: opts.vaultProvider || '1password',
    vaultId: summary.vaultId,
    vaultName: summary.vaultName,
    itemId: summary.itemId,
    importedAt: new Date().toISOString(),
  };

  if (summary.credentialKind === 'api_key') {
    if (!secret.apiKey) throw new Error('Vault item is missing an API key');
    return {
      account: {
        id: mintAccountId(),
        name: cleanName,
        type: 'apikey',
        provider: summary.provider,
        apiKey: secret.apiKey,
        email: summary.email || undefined,
        priority,
        vaultRef,
      },
      summary,
      secretFingerprint: secret.fingerprint,
    };
  }

  if (!secret.accessToken) {
    throw new Error('Vault item is missing an OAuth access token; refresh-token-only items must use guided OAuth login');
  }

  return {
    account: {
      id: mintAccountId(),
      name: cleanName,
      type: 'oauth',
      provider: summary.provider,
      accessToken: secret.accessToken,
      refreshToken: secret.refreshToken || null,
      accountId: secret.chatgptAccountId || undefined,
      email: summary.email || undefined,
      planType: summary.planHint || undefined,
      priority,
      vaultRef,
    },
    summary,
    secretFingerprint: secret.fingerprint,
  };
}
