// Control-plane sub-router for unified multi-workstation status and strictly
// read-only declarative sync manifests.
// Caller (src/server.js) enforces managementPath admin RBAC, Sec-Fetch-Site
// CSRF, and Cache-Control: no-store BEFORE dispatching here.

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskSecret } from './access-control.js';
import { stableAccountKey } from './account-id.js';
import { readControlBody } from './control-body.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PRIMARY_KEY_ALIASES = new Set(['__primary__', 'primary']);
const ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;
const RESTRICTED_AGY_DIAG_STATUSES = new Set([
  'auth_invalid',
  'forbidden',
  'validation_required',
  'subscription_required',
  'tos_violation',
]);
const DEFAULT_CLIENTS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'clients',
);
const ARTIFACT_FILES = ['agylb.py', 'install_agylb.py'];

const artifactDigestCache = new Map();

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKey(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasForbiddenKey(item, seen)) return true;
    }
    return false;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKey(value[key], seen)) return true;
  }
  return false;
}

function parseTimestampMs(value) {
  if (value == null || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Evaluate AGY workstation relay eligibility in exact lockstep with
 * `relayPolicyAllowed()` in `src/access-control.js`.
 */
export function computeWorkstationCanUseAgylb(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object') {
    return {
      canUseAgylb: false,
      agyRelayMode: 'api-only',
      skipReason: 'missing workstation entry',
    };
  }
  if (entry.allowCredentialRelay !== true) {
    return {
      canUseAgylb: false,
      agyRelayMode: 'api-only',
      skipReason: 'allowCredentialRelay is not enabled',
    };
  }
  const expMs = parseTimestampMs(entry.expiresAt);
  if (expMs !== null && expMs <= now) {
    return {
      canUseAgylb: false,
      agyRelayMode: 'restricted',
      skipReason: 'workstation key is expired',
    };
  }
  const restrictions = [];
  if (Array.isArray(entry.allowedModels) && entry.allowedModels.length > 0) {
    restrictions.push('allowedModels');
  }
  if (Array.isArray(entry.allowedProviders) && entry.allowedProviders.length > 0) {
    restrictions.push('allowedProviders');
  }
  if (entry.maxDailyTokens) restrictions.push('maxDailyTokens');
  if (entry.maxMonthlyTokens) restrictions.push('maxMonthlyTokens');
  if (entry.maxDailyUsd) restrictions.push('maxDailyUsd');
  if (entry.maxMonthlyUsd) restrictions.push('maxMonthlyUsd');
  if (entry.maxRpm) restrictions.push('maxRpm');
  if (entry.maxConcurrentStreams) restrictions.push('maxConcurrentStreams');
  if (entry.routingPolicy) restrictions.push('routingPolicy');
  if (restrictions.length > 0) {
    return {
      canUseAgylb: false,
      agyRelayMode: 'restricted',
      skipReason: `restricted by policy (${restrictions.join(', ')})`,
    };
  }
  return {
    canUseAgylb: true,
    agyRelayMode: 'allowed',
    skipReason: null,
  };
}

function readUsageEntry(clientUsage, exportedUsage, name) {
  const fromExport = exportedUsage && Object.hasOwn(exportedUsage, name)
    ? exportedUsage[name]
    : null;
  const raw = fromExport || clientUsage?.getClient?.(name) || null;
  if (!raw || typeof raw !== 'object') {
    return {
      requests: 0,
      connections: 0,
      inputTokens: 0,
      outputTokens: 0,
      dailyTokens: 0,
      monthlyTokens: 0,
      lastUsed: null,
    };
  }
  const lastUsedMs = parseTimestampMs(raw.lastUsed);
  return {
    requests: Number(raw.requests) || 0,
    connections: Number(raw.connections) || 0,
    inputTokens: Number(raw.inputTokens) || 0,
    outputTokens: Number(raw.outputTokens) || 0,
    dailyTokens: Number(raw.dailyTokens) || 0,
    monthlyTokens: Number(raw.monthlyTokens) || 0,
    lastUsed: lastUsedMs !== null ? new Date(lastUsedMs).toISOString() : null,
  };
}

function readAgyReadOnly(agyFactory, now) {
  let agy = null;
  try {
    agy = typeof agyFactory === 'function' ? agyFactory() : agyFactory;
  } catch {
    agy = null;
  }
  const store = agy?.store || null;
  let accounts = [];
  if (store && typeof store.list === 'function') {
    try {
      const listed = store.list();
      if (Array.isArray(listed)) accounts = listed;
    } catch {
      accounts = [];
    }
  }
  const stationsMap = store?.stations instanceof Map ? store.stations : new Map();
  const accountsById = new Map();
  let available = 0;
  for (const a of accounts) {
    if (!a || typeof a.id !== 'string') continue;
    accountsById.set(a.id, a);
    const diagStatus = a.diagnostics?.routingStatus || a.diagnostics?.status;
    const isAvailable =
      a.enabled !== false &&
      !RESTRICTED_AGY_DIAG_STATUSES.has(diagStatus) &&
      !(a.quotaUntil && a.quotaUntil > now) &&
      !(a.health?.requiresReview || (a.health?.until && a.health.until > now));
    if (isAvailable) available++;
  }
  return {
    accountsById,
    stationsMap,
    fleetAgy: {
      total: accounts.length,
      available,
      unavailable: Math.max(0, accounts.length - available),
    },
  };
}

function summarizeAccountFleet(accountManager, now) {
  const accounts = Array.isArray(accountManager?.accounts)
    ? accountManager.accounts
    : [];
  let active = 0;
  let disabled = 0;
  let draining = 0;
  let circuitOpen = 0;
  let unavailable = 0;

  const drainThreshold = typeof accountManager?.thresholdFor === 'function'
    ? accountManager.thresholdFor('unified7d')
    : 0.9;

  for (const acct of accounts) {
    if (!acct) continue;
    if (acct.disabled) {
      disabled++;
      unavailable++;
      continue;
    }
    const acctKey = stableAccountKey(acct);
    const cb = accountManager?.circuitBreaker?.statusForAccount?.(acctKey, now)
      || acct.circuitBreaker
      || null;
    const isCbOpen = cb?.state === 'open' || (cb?.openFamilies?.length ?? 0) > 0;
    if (isCbOpen) circuitOpen++;

    const drain = accountManager?.accountDrain?.inspect
      ? accountManager.accountDrain.inspect(acct, {
          threshold: drainThreshold,
          utilization: accountManager.effectiveQuotaUtilizationReadOnly?.(acct, null, now) ?? null,
          now,
        })
      : acct.drain || null;
    const isDraining = Boolean(drain?.draining || drain?.manual || drain?.auto);
    if (isDraining) draining++;

    const reason = typeof accountManager?.unavailableReason === 'function'
      ? accountManager.unavailableReason(acct)
      : acct.unavailable ?? null;
    if (reason || isCbOpen || acct.status === 'error' || acct.status === 'exhausted') {
      unavailable++;
    } else {
      active++;
    }
  }

  return {
    total: accounts.length,
    active,
    disabled,
    draining,
    circuitOpen,
    unavailable,
  };
}

function normalizePolicy(entry) {
  return {
    maxDailyTokens: entry.maxDailyTokens ?? null,
    maxMonthlyTokens: entry.maxMonthlyTokens ?? null,
    maxRpm: entry.maxRpm ?? null,
    maxConcurrentStreams: entry.maxConcurrentStreams ?? null,
    allowedModels: Array.isArray(entry.allowedModels) ? [...entry.allowedModels] : null,
    allowedProviders: Array.isArray(entry.allowedProviders) ? [...entry.allowedProviders] : null,
    routingPolicy: entry.routingPolicy ? structuredClone(entry.routingPolicy) : null,
  };
}

/**
 * Build unified canonical workstation, policy, usage, AGY assignment, and
 * fleet status payload. Strictly read-only; never includes `proxy.apiKey` or
 * raw client key secrets.
 */
export function buildWorkstationsStatus({
  config,
  clientUsage = null,
  accountManager = null,
  agyFactory = null,
  now = Date.now(),
} = {}) {
  const rawKeys = Array.isArray(config?.proxy?.clientKeys)
    ? config.proxy.clientKeys
    : [];
  const exportedUsage = typeof clientUsage?.export === 'function'
    ? clientUsage.export()
    : null;
  const { accountsById, stationsMap, fleetAgy } = readAgyReadOnly(agyFactory, now);

  const workstations = [];
  let activeCount = 0;
  let idleCount = 0;
  let expiredCount = 0;
  let agyRelayAllowed = 0;
  let agyActiveStations = 0;

  for (const entry of rawKeys) {
    const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
    if (!name || !entry?.key) continue;

    const expMs = parseTimestampMs(entry.expiresAt);
    const expired = expMs !== null && expMs <= now;
    const { canUseAgylb, agyRelayMode, skipReason } = computeWorkstationCanUseAgylb(entry, now);
    const usage = readUsageEntry(clientUsage, exportedUsage, name);

    const assignment = stationsMap.get(name) || null;
    let agy = null;
    if (assignment?.accountId) {
      const acct = accountsById.get(assignment.accountId) || null;
      const assignedAtMs = parseTimestampMs(assignment.at);
      agy = {
        assignedAccountId: assignment.accountId,
        assignedAccountLabel: acct ? (acct.name || acct.email || acct.id) : assignment.accountId,
        assignedAt: assignedAtMs !== null ? new Date(assignedAtMs).toISOString() : null,
      };
      agyActiveStations++;
    }

    const lastUsageMs = parseTimestampMs(usage.lastUsed);
    const lastAgyMs = agy ? parseTimestampMs(agy.assignedAt) : null;
    const recentlyActive =
      (lastUsageMs !== null && now - lastUsageMs <= ACTIVE_WINDOW_MS) ||
      (lastAgyMs !== null && now - lastAgyMs <= ACTIVE_WINDOW_MS);

    let state = 'idle';
    if (expired) {
      state = 'expired';
      expiredCount++;
    } else if (recentlyActive) {
      state = 'active';
      activeCount++;
    } else {
      idleCount++;
    }
    if (canUseAgylb) agyRelayAllowed++;

    workstations.push({
      name,
      maskedKey: maskSecret(entry.key),
      created: entry.created || null,
      expiresAt: entry.expiresAt || null,
      expired,
      allowCredentialRelay: entry.allowCredentialRelay === true,
      canUseAgylb,
      agyRelayMode,
      agylbSkipReason: skipReason,
      state,
      policy: normalizePolicy(entry),
      usage,
      agy,
    });
  }

  return {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    summary: {
      total: workstations.length,
      active: activeCount,
      idle: idleCount,
      expired: expiredCount,
      agyRelayAllowed,
      agyActiveStations,
    },
    fleet: {
      accounts: summarizeAccountFleet(accountManager, now),
      agy: fleetAgy,
    },
    workstations,
  };
}

function readArtifactDigests(clientFilesDir = DEFAULT_CLIENTS_DIR) {
  const artifacts = {};
  for (const filename of ARTIFACT_FILES) {
    const filePath = join(clientFilesDir, filename);
    try {
      const st = statSync(filePath);
      const cached = artifactDigestCache.get(filePath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        artifacts[filename] = { sha256: cached.sha256, size: cached.size };
        continue;
      }
      const bytes = readFileSync(filePath);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      artifactDigestCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, sha256 });
      artifacts[filename] = { sha256, size: st.size };
    } catch {
      artifacts[filename] = { sha256: null, size: 0 };
    }
  }
  return artifacts;
}

function validateOrigin(rawOrigin) {
  if (rawOrigin === undefined || rawOrigin === null || rawOrigin === '') {
    return { ok: true, origin: '' };
  }
  if (typeof rawOrigin !== 'string') {
    return { ok: false, error: 'origin must be an http(s) URL string' };
  }
  const trimmed = rawOrigin.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return { ok: false, error: 'origin must be a valid http(s) URL' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'origin must be a valid http(s) URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'origin must use http or https protocol' };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, error: 'origin must not contain credentials, query, or fragment' };
  }
  return { ok: true, origin: parsed.origin };
}

/**
 * Strictly read-only declarative sync manifest builder for workstations.
 * Never mutates config, never enables `allowCredentialRelay`, and never
 * returns master `proxy.apiKey` or raw client secrets.
 */
export function buildWorkstationSyncManifest({
  body = {},
  config,
  clientUsage = null,
  agyFactory = null,
  clientFilesDir = DEFAULT_CLIENTS_DIR,
  now = Date.now(),
} = {}) {
  if (!isPlainObject(body) || hasForbiddenKey(body)) {
    return { status: 400, payload: { ok: false, error: 'invalid request body' } };
  }
  if (Object.hasOwn(body, 'allowCredentialRelay')) {
    return {
      status: 400,
      payload: {
        ok: false,
        error: 'sync-manifest cannot modify allowCredentialRelay; use explicit admin key permissions',
      },
    };
  }

  const originCheck = validateOrigin(body.origin);
  if (!originCheck.ok) {
    return { status: 400, payload: { ok: false, error: originCheck.error } };
  }

  let requestedNames = null;
  if (body.names !== undefined) {
    if (!Array.isArray(body.names)) {
      return { status: 400, payload: { ok: false, error: '"names" must be an array of workstation names' } };
    }
    requestedNames = [];
    const seen = new Set();
    for (const rawName of body.names) {
      if (typeof rawName !== 'string' || !rawName.trim()) {
        return { status: 400, payload: { ok: false, error: 'each entry in "names" must be a non-empty string' } };
      }
      const name = rawName.trim();
      if (PRIMARY_KEY_ALIASES.has(name.toLowerCase())) {
        return {
          status: 400,
          payload: { ok: false, error: 'master proxy.apiKey cannot be distributed to workstations' },
        };
      }
      if (!seen.has(name)) {
        seen.add(name);
        requestedNames.push(name);
      }
    }
  }

  const statusPayload = buildWorkstationsStatus({
    config,
    clientUsage,
    accountManager: null,
    agyFactory,
    now,
  });
  const byName = new Map(statusPayload.workstations.map((w) => [w.name, w]));

  let selected;
  if (requestedNames !== null) {
    selected = [];
    for (const name of requestedNames) {
      const ws = byName.get(name);
      if (!ws) {
        return { status: 404, payload: { ok: false, error: `unknown workstation: ${name}` } };
      }
      selected.push(ws);
    }
  } else {
    selected = statusPayload.workstations;
  }

  const prefix = originCheck.origin;
  const endpoints = {
    status: `${prefix}/agent-lb/api/workstations/status`,
    syncManifest: `${prefix}/agent-lb/api/workstations/sync-manifest`,
    agyCredential: `${prefix}/agent-lb/agy/credential`,
    agyQuota: `${prefix}/agent-lb/agy/quota`,
    agyQuotaStatus: `${prefix}/agent-lb/agy/quota-status`,
    agylbScript: `${prefix}/agylb.py`,
    installScript: `${prefix}/agylb-install.py`,
  };
  const artifacts = readArtifactDigests(clientFilesDir);

  const stations = selected.map((ws) => ({
    name: ws.name,
    maskedKey: ws.maskedKey,
    state: ws.state,
    allowCredentialRelay: ws.allowCredentialRelay,
    canUseAgylb: ws.canUseAgylb,
    agyRelayMode: ws.agyRelayMode,
    agylbSkipReason: ws.agylbSkipReason,
    policy: ws.policy,
    agy: ws.agy,
    endpoints,
  }));

  return {
    status: 200,
    payload: {
      ok: true,
      generatedAt: new Date(now).toISOString(),
      readOnly: true,
      artifacts,
      endpoints,
      stations,
    },
  };
}

/**
 * Dispatch `/api/workstations/status` and `/api/workstations/sync-manifest`
 * (plus `/workstations/*` aliases). Returns `true` if handled, `false` else.
 */
export async function handleWorkstationsControl({
  req,
  res,
  normApiPath,
  config,
  clientUsage = null,
  accountManager = null,
  agyFactory = null,
  clientFilesDir = DEFAULT_CLIENTS_DIR,
}) {
  if (normApiPath === '/api/workstations/status' || normApiPath === '/workstations/status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return true;
    }
    sendJson(
      res,
      200,
      buildWorkstationsStatus({ config, clientUsage, accountManager, agyFactory }),
    );
    return true;
  }

  if (
    normApiPath === '/api/workstations/sync-manifest' ||
    normApiPath === '/workstations/sync-manifest'
  ) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return true;
    }
    let body;
    try {
      const raw = await readControlBody(req);
      body = JSON.parse(raw || '{}');
    } catch (err) {
      const tooLarge = err?.message === 'body too large';
      sendJson(res, tooLarge ? 413 : 400, {
        ok: false,
        error: tooLarge ? 'request body too large' : 'invalid request body',
      });
      return true;
    }
    const result = buildWorkstationSyncManifest({
      body,
      config,
      clientUsage,
      agyFactory,
      clientFilesDir,
    });
    sendJson(res, result.status, result.payload);
    return true;
  }

  return false;
}
