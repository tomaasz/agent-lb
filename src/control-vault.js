// @ts-check
// Admin-only control-plane sub-router for Password Manager / Vault Integration
// (`/api/vault/config`, `/api/vault/test-connection`, `/api/vault/discover`,
// `/api/vault/import`).
//
// Caller MUST enforce admin RBAC, Sec-Fetch-Site CSRF, and Cache-Control: no-store
// BEFORE dispatching here.

import {
  AGENTLB_INVALID_CONFIG,
  atomicConfigUpdate,
  validateConfigCandidate,
} from './config.js';
import { readControlBody } from './control-body.js';
import { probeOpCliAvailable } from './vault-1password.js';
import {
  buildImportedAccountFromVaultItem,
  createVaultAdapter,
  discoverVaultCandidates,
} from './vault-discovery.js';
import {
  hasForbiddenVaultKey,
  mergeVaultConfigSecrets,
  redactVaultConfig,
  secretFingerprint,
  validateVaultConfig,
} from './vault-provider.js';
import {
  buildSecretFreeCandidateSummary,
  formatCandidateSummaryCsv,
  importBrokerAgyAccount,
  listBrokerCandidates,
  mergeBrokerBridgeSecrets,
  redactBrokerBridgeConfig,
  sanitizeBrokerError,
  validateBrokerBridgeConfig,
} from './broker-bridge.js';

const NO_STORE_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * @param {any} res
 * @param {number} status
 * @param {any} payload
 */
function sendJson(res, status, payload) {
  res.writeHead(status, NO_STORE_HEADERS);
  res.end(JSON.stringify(payload));
}

/**
 * @param {any} req
 * @param {any} res
 */
async function readJsonObject(req, res) {
  let raw;
  try {
    raw = await readControlBody(req);
  } catch (err) {
    const tooLarge = err?.message === 'body too large';
    sendJson(res, tooLarge ? 413 : 400, {
      ok: false,
      error: tooLarge ? 'request body too large' : 'invalid request body',
    });
    return { ok: false, body: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw || '{}');
  } catch {
    sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
    return { ok: false, body: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || hasForbiddenVaultKey(parsed)) {
    sendJson(res, 400, { ok: false, error: 'invalid request body' });
    return { ok: false, body: null };
  }
  return { ok: true, body: parsed };
}

/**
 * @param {any} target
 * @param {any} source
 */
function replaceObjectContents(target, source) {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(source, key)) delete target[key];
  }
  Object.assign(target, source);
}

const DEFAULT_DISCOVER_KEY = {};
const discoverInFlightSet = new WeakSet();
const brokerImportInFlightSet = new WeakSet();

/**
 * Merge disk/config accounts (which carry `vaultRef`, `email`, `apiKey`,
 * `accessToken`) with live `AccountManager.accounts` runtime health (`status`,
 * `_deadRefreshToken`, `credential`) so deduplication and health-based
 * `update_recommended` scoring work accurately in production.
 *
 * @param {any[]} configAccounts
 * @param {any[]} liveAccounts
 */
function buildMergedPoolAccounts(configAccounts = [], liveAccounts = []) {
  const cfgList = Array.isArray(configAccounts) ? configAccounts : [];
  const liveList = Array.isArray(liveAccounts) ? liveAccounts : [];
  if (cfgList.length === 0) return liveList;
  if (liveList.length === 0) return cfgList;

  /** @type {any[]} */
  const merged = [];
  const usedLive = new Set();

  for (const cfgAcc of cfgList) {
    if (!cfgAcc) continue;
    const liveIdx = liveList.findIndex((la, idx) => {
      if (!la || usedLive.has(idx)) return false;
      if (cfgAcc.id && la.id && cfgAcc.id === la.id) return true;
      return Boolean(cfgAcc.name && la.name && cfgAcc.name === la.name);
    });
    if (liveIdx !== -1) {
      usedLive.add(liveIdx);
      const live = liveList[liveIdx];
      merged.push({
        ...cfgAcc,
        credential: live.credential || cfgAcc.apiKey || cfgAcc.accessToken || null,
        status: live.status ?? cfgAcc.status,
        _deadRefreshToken: Boolean(live._deadRefreshToken || cfgAcc.deadRefreshToken),
        deadRefreshToken: Boolean(live._deadRefreshToken || cfgAcc.deadRefreshToken),
        unavailable: live.unavailable ?? cfgAcc.unavailable,
      });
    } else {
      merged.push(cfgAcc);
    }
  }
  for (let i = 0; i < liveList.length; i += 1) {
    if (!usedLive.has(i) && liveList[i]) merged.push(liveList[i]);
  }
  return merged;
}

const DISCOVER_CTRL_RE = /[\u0000-\u001f\u007f]/;

/**
 * Validate optional `vaults` and `tag` discovery overrides fail-closed.
 *
 * @param {any} body
 */
function parseDiscoverOverrides(body) {
  /** @type {string[] | undefined} */
  let vaults;
  if (body.vaults !== undefined && body.vaults !== null) {
    if (!Array.isArray(body.vaults) || body.vaults.length > 50) {
      throw new Error('vaults must be an array of at most 50 vault names/IDs');
    }
    vaults = [];
    for (const entry of body.vaults) {
      if (typeof entry !== 'string' || !entry.trim() || entry.trim().length > 128 || DISCOVER_CTRL_RE.test(entry)) {
        throw new Error('each entry in vaults must be a non-empty string (max 128 chars)');
      }
      vaults.push(entry.trim());
    }
  }
  /** @type {string | null | undefined} */
  let tag;
  if (body.tag !== undefined) {
    if (body.tag === null || body.tag === '') {
      tag = null;
    } else if (typeof body.tag !== 'string' || body.tag.trim().length > 64 || body.tag.trim().startsWith('-') || DISCOVER_CTRL_RE.test(body.tag)) {
      throw new Error('tag must be a valid string (max 64 chars, no leading "-") or null');
    } else {
      tag = body.tag.trim();
    }
  }
  return { vaults, tag };
}

/**
 * Dispatch admin-only `/api/vault/*` routes.
 * Returns `true` if handled, `false` otherwise.
 *
 * @param {{
 *   req: any,
 *   res: any,
 *   normApiPath: string,
 *   config: any,
 *   accountManager?: any,
 *   agyStore?: any,
 *   agyFactory?: (() => any) | null,
 *   museStore?: any,
 *   hooks?: any,
 *   isAdmin: boolean,
 *   verifyLiveAgyToken?: ((args: { email: string | null, token: any }) => Promise<any>) | null,
 *   invalidateStatusCache?: (() => void) | null,
 *   recordAudit?: ((action: string, target: string, details?: any) => Promise<void>) | null,
 * }} ctx
 */
export async function handleVaultControl({
  req,
  res,
  normApiPath,
  config,
  accountManager = null,
  agyStore = null,
  agyFactory = null,
  museStore = null,
  hooks = {},
  isAdmin,
  verifyLiveAgyToken = null,
  invalidateStatusCache = null,
  recordAudit = null,
}) {
  const isVaultRoute =
    normApiPath === '/api/vault/config' ||
    normApiPath === '/vault/config' ||
    normApiPath === '/api/vault/test-connection' ||
    normApiPath === '/vault/test-connection' ||
    normApiPath === '/api/vault/discover' ||
    normApiPath === '/vault/discover' ||
    normApiPath === '/api/vault/import' ||
    normApiPath === '/vault/import' ||
    normApiPath === '/api/vault/export' ||
    normApiPath === '/vault/export' ||
    normApiPath === '/api/vault/broker/config' ||
    normApiPath === '/vault/broker/config' ||
    normApiPath === '/api/vault/broker/candidates' ||
    normApiPath === '/vault/broker/candidates' ||
    normApiPath === '/api/vault/broker/import' ||
    normApiPath === '/vault/broker/import';

  if (!isVaultRoute) return false;

  if (!isAdmin) {
    sendJson(res, 403, { ok: false, error: 'administrator role required' });
    return true;
  }

  const vaultHooks = hooks?.vault || {};
  const atomicUpdate = typeof hooks?.atomicConfigUpdate === 'function'
    ? hooks.atomicConfigUpdate
    : atomicConfigUpdate;

  // ── GET /api/vault/config ────────────────────────────────────
  if (req.method === 'GET' && (normApiPath === '/api/vault/config' || normApiPath === '/vault/config')) {
    const redacted = redactVaultConfig(config?.vault, { env: vaultHooks.env || process.env });
    const cliStatus = await probeOpCliAvailable(redacted.opBinary, vaultHooks);
    sendJson(res, 200, {
      ok: true,
      config: redacted,
      cli: cliStatus,
    });
    return true;
  }

  // ── POST /api/vault/config ───────────────────────────────────
  if (req.method === 'POST' && (normApiPath === '/api/vault/config' || normApiPath === '/vault/config')) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;

    let updated;
    try {
      updated = await atomicUpdate((disk) => {
        const candidate = structuredClone(disk);
        candidate.vault = mergeVaultConfigSecrets(parsed.body, disk.vault);
        validateConfigCandidate(candidate);
        replaceObjectContents(disk, candidate);
      });
    } catch (err) {
      if (err?.code === AGENTLB_INVALID_CONFIG || err instanceof Error) {
        const status = err?.code === AGENTLB_INVALID_CONFIG || /vault\./i.test(err.message) ? 400 : 500;
        sendJson(res, status, { ok: false, error: err.message });
        return true;
      }
      throw err;
    }

    if (config && typeof config === 'object') {
      config.vault = updated?.vault !== undefined ? structuredClone(updated.vault) : undefined;
    }
    invalidateStatusCache?.();
    await recordAudit?.('vault.config.update', config?.vault?.provider || '1password', {
      mode: config?.vault?.mode || 'cli',
      enabled: Boolean(config?.vault?.enabled),
      vaultCount: Array.isArray(config?.vault?.vaults) ? config.vault.vaults.length : 0,
    });

    const redacted = redactVaultConfig(config?.vault, { env: vaultHooks.env || process.env });
    const cliStatus = await probeOpCliAvailable(redacted.opBinary, vaultHooks);
    sendJson(res, 200, { ok: true, config: redacted, cli: cliStatus });
    return true;
  }

  // ── POST /api/vault/test-connection ──────────────────────────
  if (req.method === 'POST' && (normApiPath === '/api/vault/test-connection' || normApiPath === '/vault/test-connection')) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;

    let effectiveCfg;
    try {
      effectiveCfg = Object.keys(parsed.body).length > 0
        ? mergeVaultConfigSecrets(parsed.body, config?.vault)
        : (config?.vault || { provider: '1password', mode: 'cli', enabled: true });
      validateVaultConfig(effectiveCfg);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || 'invalid vault configuration' });
      return true;
    }

    try {
      const adapter = createVaultAdapter(effectiveCfg, vaultHooks);
      const vaults = await adapter.listVaults();
      sendJson(res, 200, {
        ok: true,
        provider: adapter.provider,
        mode: adapter.mode,
        vaults,
      });
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        error: err?.message || 'failed to connect to vault provider',
      });
    }
    return true;
  }

  // ── POST /api/vault/discover ─────────────────────────────────
  if (req.method === 'POST' && (normApiPath === '/api/vault/discover' || normApiPath === '/vault/discover')) {
    const discoverKey = config && typeof config === 'object' ? config : DEFAULT_DISCOVER_KEY;
    if (discoverInFlightSet.has(discoverKey)) {
      sendJson(res, 409, { ok: false, error: 'vault discovery is already running' });
      return true;
    }
    // Acquire single-flight lock synchronously BEFORE awaiting request body (no TOCTOU window).
    discoverInFlightSet.add(discoverKey);
    try {
      const parsed = await readJsonObject(req, res);
      if (!parsed.ok) return true;

      let overrides;
      try {
        overrides = parseDiscoverOverrides(parsed.body);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'invalid discovery options' });
        return true;
      }

      const effectiveCfg = config?.vault || { provider: '1password', mode: 'cli', enabled: false };
      const probe = Boolean(parsed.body.probe);

      const poolAccounts = buildMergedPoolAccounts(config?.accounts, accountManager?.accounts);
      const resolvedAgyStore = agyStore || (typeof agyFactory === 'function' ? agyFactory()?.store : null);
      const agyAccounts = typeof resolvedAgyStore?.list === 'function' ? resolvedAgyStore.list() : [];
      const museAccounts = typeof museStore?.listPublic === 'function' ? museStore.listPublic() : [];

      const report = await discoverVaultCandidates({
        vaultConfig: effectiveCfg,
        poolAccounts,
        agyAccounts,
        museAccounts,
        probe,
        vaults: overrides.vaults,
        tag: overrides.tag,
        hooks: vaultHooks,
      });

      await recordAudit?.('vault.discover', effectiveCfg.provider || '1password', {
        probe,
        total: report.counts.total,
        recommended: report.counts.recommended,
      });
      sendJson(res, 200, { ok: true, ...report });
    } catch (err) {
      sendJson(res, 502, { ok: false, error: err?.message || 'vault discovery failed' });
    } finally {
      discoverInFlightSet.delete(discoverKey);
    }
    return true;
  }

  // ── POST /api/vault/import ───────────────────────────────────
  if (req.method === 'POST' && (normApiPath === '/api/vault/import' || normApiPath === '/vault/import')) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;

    const itemId = typeof parsed.body.itemId === 'string' ? parsed.body.itemId.trim() : '';
    const vaultId = typeof parsed.body.vaultId === 'string' ? parsed.body.vaultId.trim() : null;
    const requestedName = typeof parsed.body.name === 'string' ? parsed.body.name.trim() : null;
    const priority = Number.isInteger(parsed.body.priority)
      ? parsed.body.priority
      : (parseInt(String(parsed.body.priority ?? '0'), 10) || 0);

    if (!itemId) {
      sendJson(res, 400, { ok: false, error: 'itemId is required' });
      return true;
    }

    const effectiveCfg = config?.vault || { provider: '1password', mode: 'cli', enabled: false };
    let rawItem;
    try {
      const adapter = createVaultAdapter(effectiveCfg, vaultHooks);
      rawItem = await adapter.getItem(itemId, vaultId);
    } catch (err) {
      sendJson(res, 502, { ok: false, error: err?.message || 'failed to read vault item' });
      return true;
    }

    let built;
    try {
      built = buildImportedAccountFromVaultItem(rawItem, {
        name: requestedName,
        priority,
        vaultProvider: effectiveCfg.provider || '1password',
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || 'vault item cannot be imported directly' });
      return true;
    }

    let modeAction = 'created';
    let savedId = built.account.id;
    let savedName = built.account.name;

    const updatedConfig = await atomicUpdate((disk) => {
      if (!Array.isArray(disk.accounts)) disk.accounts = [];
      const emailLower = built.account.email ? String(built.account.email).trim().toLowerCase() : null;
      const existingIdx = disk.accounts.findIndex((acc) => {
        if (!acc) return false;
        const accProv = acc.provider || 'anthropic';
        if (accProv !== built.account.provider) return false;
        if (acc.vaultRef?.itemId && acc.vaultRef.itemId === itemId) return true;
        if (emailLower && typeof acc.email === 'string' && acc.email.trim().toLowerCase() === emailLower) return true;
        const accFp = secretFingerprint(acc.apiKey || acc.accessToken || acc.refreshToken || null);
        return Boolean(built.secretFingerprint && accFp && accFp === built.secretFingerprint);
      });

      if (existingIdx !== -1) {
        modeAction = 'updated';
        const existing = disk.accounts[existingIdx];
        savedId = existing.id || built.account.id;
        savedName = requestedName || existing.name || built.account.name;
        const merged = {
          ...existing,
          ...built.account,
          id: savedId,
          name: savedName,
          disabled: false,
          deadRefreshToken: false,
          needsRelogin: false,
        };
        // Strip legacy file-import path & incompatible credential fields so
        // syncAccountsFromDisk cannot overwrite vault tokens or mix types.
        delete merged.importFrom;
        if (built.account.type === 'apikey') {
          delete merged.accessToken;
          delete merged.refreshToken;
          delete merged.expiresAt;
          delete merged.accountId;
        } else {
          delete merged.apiKey;
        }
        disk.accounts[existingIdx] = merged;
      } else {
        // Ensure unique account name when creating
        const existingNames = new Set(disk.accounts.map((a) => a?.name).filter(Boolean));
        if (existingNames.has(savedName)) {
          let suffix = 2;
          while (existingNames.has(`${savedName}-${suffix}`)) suffix += 1;
          savedName = `${savedName}-${suffix}`;
          built.account.name = savedName;
        }
        disk.accounts.push(built.account);
      }
    });

    if (typeof hooks?.reload === 'function') {
      await hooks.reload();
    } else if (config && typeof config === 'object' && Array.isArray(updatedConfig?.accounts)) {
      config.accounts = structuredClone(updatedConfig.accounts);
    }

    // Clear stale runtime error/auth flags on the live AccountManager entry
    if (Array.isArray(accountManager?.accounts)) {
      const liveAcc = accountManager.accounts.find(
        (a) => a && ((savedId && a.id === savedId) || (savedName && a.name === savedName)),
      );
      if (liveAcc) {
        liveAcc.lastError = null;
        liveAcc.unavailable = null;
        liveAcc.entitlementDeniedUntil = null;
        liveAcc.identityVerificationUntil = null;
        liveAcc._deadRefreshToken = false;
        if (liveAcc.status === 'error' || liveAcc.status === 'auth') liveAcc.status = 'active';
        if (typeof hooks?.reload !== 'function') {
          liveAcc.type = built.account.type;
          liveAcc.credential = built.account.type === 'apikey' ? built.account.apiKey : built.account.accessToken;
          liveAcc.refreshToken = built.account.type === 'oauth' ? (built.account.refreshToken || null) : null;
        }
      }
    }
    invalidateStatusCache?.();
    await recordAudit?.(`vault.import.${modeAction}`, savedName, {
      provider: built.account.provider,
      type: built.account.type,
      itemId,
    });

    sendJson(res, 200, {
      ok: true,
      action: modeAction,
      account: {
        id: savedId,
        name: savedName,
        provider: built.account.provider,
        type: built.account.type,
      },
    });
    return true;
  }

  // ── GET /api/vault/broker/config ─────────────────────────────
  if (req.method === 'GET' && (normApiPath === '/api/vault/broker/config' || normApiPath === '/vault/broker/config')) {
    const redacted = redactBrokerBridgeConfig(config?.brokerBridge, { env: vaultHooks.env || process.env });
    sendJson(res, 200, { ok: true, config: redacted });
    return true;
  }

  // ── POST /api/vault/broker/config ────────────────────────────
  if (req.method === 'POST' && (normApiPath === '/api/vault/broker/config' || normApiPath === '/vault/broker/config')) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;

    let updated;
    try {
      updated = await atomicUpdate((disk) => {
        const candidate = structuredClone(disk);
        candidate.brokerBridge = mergeBrokerBridgeSecrets(parsed.body, disk.brokerBridge);
        validateConfigCandidate(candidate);
        replaceObjectContents(disk, candidate);
      });
    } catch (err) {
      if (err?.code === AGENTLB_INVALID_CONFIG || err instanceof Error) {
        const status = err?.code === AGENTLB_INVALID_CONFIG || /brokerBridge/i.test(err.message) ? 400 : 500;
        sendJson(res, status, { ok: false, error: err.message });
        return true;
      }
      throw err;
    }

    if (config && typeof config === 'object') {
      config.brokerBridge = updated?.brokerBridge !== undefined ? structuredClone(updated.brokerBridge) : undefined;
    }
    invalidateStatusCache?.();
    await recordAudit?.('broker.config.update', 'gemini-profile-broker', {
      enabled: Boolean(config?.brokerBridge?.enabled),
      allowPrivate: Boolean(config?.brokerBridge?.allowPrivate),
      allowBanWriteback: Boolean(config?.brokerBridge?.allowBanWriteback),
    });

    const redacted = redactBrokerBridgeConfig(config?.brokerBridge, { env: vaultHooks.env || process.env });
    sendJson(res, 200, { ok: true, config: redacted });
    return true;
  }

  // ── POST /api/vault/broker/candidates ────────────────────────
  if (req.method === 'POST' && (normApiPath === '/api/vault/broker/candidates' || normApiPath === '/vault/broker/candidates')) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;

    let effectiveBrokerCfg;
    try {
      effectiveBrokerCfg = Object.keys(parsed.body).length > 0
        ? mergeBrokerBridgeSecrets(parsed.body, config?.brokerBridge)
        : (config?.brokerBridge || {});
      if (Object.keys(effectiveBrokerCfg).length > 0) {
        validateBrokerBridgeConfig(effectiveBrokerCfg);
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || 'invalid broker configuration' });
      return true;
    }

    try {
      const poolAccounts = buildMergedPoolAccounts(config?.accounts, accountManager?.accounts);
      const resolvedAgyStore = agyStore || (typeof agyFactory === 'function' ? agyFactory()?.store : null);
      const agyAccounts = typeof resolvedAgyStore?.list === 'function' ? resolvedAgyStore.list() : [];

      const report = await listBrokerCandidates(effectiveBrokerCfg, {
        agyAccounts,
        poolAccounts,
        hooks: {
          env: vaultHooks.env || process.env,
          lookup: vaultHooks.brokerLookup,
          fetchFn: vaultHooks.brokerFetchFn,
        },
      });

      await recordAudit?.('broker.candidates.list', 'gemini-profile-broker', {
        total: report.counts.total,
        available: report.counts.available,
        agBanned: report.counts.agBanned,
      });
      sendJson(res, 200, { ok: true, ...report });
    } catch (err) {
      const env = vaultHooks.env || process.env;
      const secrets = [config?.brokerBridge?.apiToken, env?.GEMINI_BROKER_API_TOKEN, env?.AGENT_LB_BROKER_TOKEN].filter(Boolean);
      sendJson(res, 502, { ok: false, error: sanitizeBrokerError(err?.message || 'failed to fetch broker candidates', secrets) });
    }
    return true;
  }

  // ── POST /api/vault/broker/import ────────────────────────────
  if (req.method === 'POST' && (normApiPath === '/api/vault/broker/import' || normApiPath === '/vault/broker/import')) {
    const importLockKey = config && typeof config === 'object' ? config : DEFAULT_DISCOVER_KEY;
    if (brokerImportInFlightSet.has(importLockKey)) {
      sendJson(res, 409, { ok: false, error: 'broker import is already running' });
      return true;
    }
    brokerImportInFlightSet.add(importLockKey);
    try {
      const parsed = await readJsonObject(req, res);
      if (!parsed.ok) return true;

      const candidateId = typeof parsed.body.candidateId === 'string' ? parsed.body.candidateId.trim() : '';
      const reportBanOnTos = parsed.body.reportBanOnTos === true;
      if (!candidateId) {
        sendJson(res, 400, { ok: false, error: 'candidateId is required' });
        return true;
      }

      const resolvedAgyStore = agyStore || (typeof agyFactory === 'function' ? agyFactory()?.store : null);
      if (!resolvedAgyStore) {
        sendJson(res, 503, { ok: false, error: 'AGY account store is disabled or unavailable' });
        return true;
      }

      const verifier = vaultHooks.verifyLiveAgyToken || verifyLiveAgyToken;
      if (typeof verifier !== 'function') {
        sendJson(res, 503, { ok: false, error: 'live AGY ToS verification is unavailable' });
        return true;
      }

      let result;
      try {
        result = await importBrokerAgyAccount({
          brokerConfig: config?.brokerBridge || {},
          candidateId,
          reportBanOnTos,
          agyStore: resolvedAgyStore,
          verifyLiveAgyToken: verifier,
          hooks: {
            env: vaultHooks.env || process.env,
            lookup: vaultHooks.brokerLookup,
            fetchFn: vaultHooks.brokerFetchFn,
            oauthFetchFn: vaultHooks.oauthFetchFn,
            fetchBrokerOAuth: vaultHooks.fetchBrokerOAuth,
            refreshOAuthToken: vaultHooks.refreshOAuthToken,
          },
        });
      } catch (err) {
        const env = vaultHooks.env || process.env;
        const secrets = [config?.brokerBridge?.apiToken, env?.GEMINI_BROKER_API_TOKEN, env?.AGENT_LB_BROKER_TOKEN].filter(Boolean);
        const msg = sanitizeBrokerError(err?.message || 'broker import failed', secrets);
        const isClientErr = /Invalid broker candidate|not configured|is disabled|missing access_token/i.test(msg);
        sendJson(res, isClientErr ? 400 : 502, { ok: false, error: msg });
        return true;
      }

      if (!result.ok) {
        await recordAudit?.('broker.import.rejected', candidateId, {
          reason: result.reason,
          banWritebackAttempted: Boolean(result.banWriteback?.attempted),
          banWritebackOk: Boolean(result.banWriteback?.ok),
        });
        sendJson(res, result.status || 422, result);
        return true;
      }

      invalidateStatusCache?.();
      await recordAudit?.('broker.import.ok', result.account?.email || candidateId, {
        accountId: result.account?.id || null,
        subTier: result.account?.subTier || null,
        model: result.verification?.model || null,
      });
      sendJson(res, 200, result);
    } finally {
      brokerImportInFlightSet.delete(importLockKey);
    }
    return true;
  }

  // ── POST /api/vault/export ───────────────────────────────────
  if (req.method === 'POST' && (normApiPath === '/api/vault/export' || normApiPath === '/vault/export')) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;

    const format = parsed.body.format === 'csv' ? 'csv' : 'json';
    const includeVault = parsed.body.includeVault !== false;
    const includeBroker = parsed.body.includeBroker !== false;
    const probe = Boolean(parsed.body.probe);

    let overrides;
    try {
      overrides = parseDiscoverOverrides(parsed.body);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || 'invalid export options' });
      return true;
    }

    const poolAccounts = buildMergedPoolAccounts(config?.accounts, accountManager?.accounts);
    const resolvedAgyStore = agyStore || (typeof agyFactory === 'function' ? agyFactory()?.store : null);
    const agyAccounts = typeof resolvedAgyStore?.list === 'function' ? resolvedAgyStore.list() : [];

    let vaultReport = null;
    let brokerReport = null;
    /** @type {string[]} */
    const warnings = [];

    if (includeVault) {
      const redactedVault = redactVaultConfig(config?.vault, { env: vaultHooks.env || process.env });
      const hasVaultAuth = redactedVault.mode === 'connect'
        ? Boolean(redactedVault.connectUrl && redactedVault.hasConnectToken)
        : Boolean(redactedVault.hasServiceAccountToken);
      if (hasVaultAuth) {
        try {
          const museAccounts = typeof museStore?.listPublic === 'function' ? museStore.listPublic() : [];
          vaultReport = await discoverVaultCandidates({
            vaultConfig: config?.vault || { provider: '1password', mode: 'cli', enabled: false },
            poolAccounts,
            agyAccounts,
            museAccounts,
            probe,
            vaults: overrides.vaults,
            tag: overrides.tag,
            hooks: vaultHooks,
          });
        } catch (err) {
          warnings.push(`vault: ${err?.message || 'discovery failed'}`);
        }
      }
    }

    if (includeBroker) {
      const redactedBroker = redactBrokerBridgeConfig(config?.brokerBridge, { env: vaultHooks.env || process.env });
      const brokerAllowed = Boolean(redactedBroker.baseUrl && config?.brokerBridge?.enabled !== false);
      if (brokerAllowed) {
        try {
          brokerReport = await listBrokerCandidates(config?.brokerBridge || {}, {
            agyAccounts,
            poolAccounts,
            hooks: {
              env: vaultHooks.env || process.env,
              lookup: vaultHooks.brokerLookup,
              fetchFn: vaultHooks.brokerFetchFn,
            },
          });
        } catch (err) {
          const env = vaultHooks.env || process.env;
          const secrets = [config?.brokerBridge?.apiToken, env?.GEMINI_BROKER_API_TOKEN, env?.AGENT_LB_BROKER_TOKEN].filter(Boolean);
          warnings.push(`broker: ${sanitizeBrokerError(err?.message || 'candidate fetch failed', secrets)}`);
        }
      }
    }

    const summary = buildSecretFreeCandidateSummary({
      vaultReport,
      brokerReport,
      poolAccounts,
      agyAccounts,
    });

    await recordAudit?.('vault.export', format, {
      total: summary.counts.total,
      fromVault: summary.counts.fromVault,
      fromBroker: summary.counts.fromBroker,
    });

    if (format === 'csv') {
      const csv = formatCandidateSummaryCsv(summary);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="agentlb-vault-candidates.csv"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(csv);
      return true;
    }

    sendJson(res, 200, { ok: true, warnings, ...summary });
    return true;
  }

  sendJson(res, 405, { ok: false, error: 'method not allowed' });
  return true;
}
