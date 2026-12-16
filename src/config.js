import { validateSubstitutionPolicy } from './model-substitution.js';
import { validateRoutingPolicies } from './routing-policy.js';
import { validateAdaptiveConfig } from './adaptive-distribution.js';
import { validateAlertsConfig } from './alert-notifier.js';
import { validateVaultConfig } from './vault-provider.js';
import { validateBrokerBridgeConfig } from './broker-bridge.js';
import { validateMuseConfig } from './muse-config.js';
import { readFile, open, mkdir, chmod, rename, unlink, realpath, link, lstat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { resolveUpstreamProxy, setUpstreamProxy } from './upstream-proxy.js';
import { ensureAccountIds } from './account-id.js';
import { maskSecret, parseCidr } from './access-control.js';
import {
  decryptConfigEnvelope,
  encryptConfigEnvelope,
  isEncryptedConfigEnvelope,
  resolveConfigEncryptionKey,
} from './config-crypto.js';

export function getConfigPath() {
  if (process.env.AGENT_LB_CONFIG) return process.env.AGENT_LB_CONFIG;
  if (process.env.AGENTLB_CONFIG) return process.env.AGENTLB_CONFIG;
  if (process.env.CLAUDE_LB_CONFIG) return process.env.CLAUDE_LB_CONFIG;
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const agentPath = join(configDir, 'agent-lb.json');
  const lbPath = join(configDir, 'claude-lb.json');
  if (existsSync(agentPath)) return agentPath;
  if (existsSync(lbPath)) return lbPath;
  return agentPath;
}

/**
 * Path to the runtime state file (a sibling of the config). This holds volatile
 * data learned at runtime — e.g. quota utilization observed passively from
 * traffic — kept out of the hand-editable config so config stays clean and
 * isn't rewritten on every state save.
 */
export function getStatePath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.state.json') : cfg + '.state';
}

/**
 * Path to the crash log (a sibling of the config), where a fatal error is
 * recorded before the process exits.
 */
export function getCrashLogPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '-crash.log') : cfg + '-crash.log';
}

export async function loadState() {
  try {
    return JSON.parse(await readFile(getStatePath(), 'utf-8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function saveState(state, { compact = true } = {}) {
  await writeJsonAtomic(getStatePath(), state, { compact });
}

/**
 * Write a JSON document so that the file at `path` is, at every instant, either
 * the previous complete document or the new one.
 *
 * A plain writeFile truncates first and fills in afterwards. The config holds
 * every account's OAuth tokens and the proxy key; a crash or power loss in that
 * gap left an empty or half-written file, and the next start threw on
 * JSON.parse with the credentials gone. So the document goes to a sibling
 * temp file, is fsynced so it is on disk before it is named, and is renamed
 * over the target — rename replaces atomically on POSIX and, in Node, on
 * Windows too (same scheme mitm.js uses for the leaf key).
 *
 * The temp file is created 0600 and chmod'ed before the rename, so the
 * "enforce 0600 on every save" behaviour of the old code holds: a config that
 * was once world-readable becomes 0600 on the next save, and the tokens are
 * never on disk under a looser mode even for an instant.
 */
export async function writeJsonAtomic(path, value, { compact = false } = {}) {
  // A rename replaces the NAME, so a config that is a symlink (a dotfiles
  // checkout, say) would silently become a regular file where the old in-place
  // write followed the link. Resolve it first; a dangling or absent path is
  // written where it is.
  path = await realpath(path).catch(() => path);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    const fh = await open(tmp, 'w', 0o600);
    try {
      const serialized = compact ? `${JSON.stringify(value)}\n` : `${JSON.stringify(value, null, 2)}\n`;
      await fh.writeFile(serialized);
      await fh.sync();
    } finally {
      await fh.close();
    }
    // `open`'s mode is masked by the umask; make the mode exact regardless.
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, path);
  } catch (err) {
    // Never leave a half-written copy of the credentials lying beside the config.
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

const ENV_PORT_RE = /^\d{1,5}$/;
const ALLOWED_HOST_ENTRY_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(?::([1-9]\d{0,4}))?$/i;

function isValidAllowedHostEntry(entry) {
  if (typeof entry !== 'string' || !entry || entry.length > 255) return false;
  if (entry.includes('://') || entry.includes('/') || entry.includes('*') || /\s/.test(entry)) {
    return false;
  }
  const match = ALLOWED_HOST_ENTRY_RE.exec(entry);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  if (entry.startsWith('[')) {
    try {
      const parsed = new URL(`http://${entry}`);
      return Boolean(parsed.hostname);
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Parse a valid TCP port (1..65535) from AGENT_LB_PORT / CLAUDE_LB_PORT.
 * Returns null if unset or invalid.
 */
export function parseEnvPort(env = process.env) {
  const raw = env?.AGENT_LB_PORT ?? env?.CLAUDE_LB_PORT;
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!ENV_PORT_RE.test(trimmed)) return null;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * Split a comma-separated environment variable into a deduplicated string array.
 */
export function parseEnvList(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  const seen = new Set();
  const out = [];
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Apply optional first-run self-hosting environment overrides onto a freshly
 * generated default config object (never mutating an already-persisted config).
 */
export function seedDefaultConfigFromEnv(config, env = process.env) {
  if (!config || typeof config !== 'object') return config;
  if (!config.proxy || typeof config.proxy !== 'object') config.proxy = {};

  const envPort = parseEnvPort(env);
  if (envPort !== null) {
    config.proxy.port = envPort;
  }

  const allowedHosts = parseEnvList(env?.AGENT_LB_ALLOWED_HOSTS).filter(isValidAllowedHostEntry);
  if (allowedHosts.length > 0) {
    config.proxy.allowedHosts = allowedHosts;
  }

  const trustedProxies = parseEnvList(env?.AGENT_LB_TRUSTED_PROXIES).filter((entry) => {
    const parsed = parseCidr(entry);
    return parsed !== null && parsed.mask !== 0n;
  });
  if (trustedProxies.length > 0) {
    config.proxy.trustedProxies = trustedProxies;
  }

  const rawPublicUrl = typeof env?.AGENT_LB_PUBLIC_URL === 'string' ? env.AGENT_LB_PUBLIC_URL.trim() : '';
  if (rawPublicUrl) {
    try {
      const parsed = new URL(rawPublicUrl);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
        config.proxy.webAuth = {
          ...(config.proxy.webAuth || {}),
          publicUrl: parsed.origin,
        };
      }
    } catch {
      /* ignore malformed AGENT_LB_PUBLIC_URL during default seeding */
    }
  }

  return config;
}

export function createDefaultConfig() {
  return {
    proxy: {
      port: 3456,
      trustLoopback: false,
      trustTailnet: false,
      maxSessionTokens: null,
      apiKey: 'tc-' + randomBytes(24).toString('base64url'),
    },
    upstream: 'https://api.anthropic.com',
    switchThreshold: 0.98,
    holdSeconds: 0,
    distributeSessions: 'adaptive',
    expiryRouting: { enabled: true, tolerance: 1.5, preempt: true, sessionBurn: { enabled: true, withinMin: 90, minSpendable: 0.25, minWeeklySpendable: 0.10 }, weeklyBurn: { enabled: true, withinHours: 72, minSpendable: 0.15, preemptPinned: true, crossPriority: true } },
    crossProviderFallback: true,
    autoResetCredits: true,
    codexReset: { enabled: true, threshold: 0.90, cooldownSeconds: 60 },
    fallbackPolicy: { mode: 'explicit', rules: [] },
    autoHealthCheck: {
      enabled: true,
      intervalSeconds: 900,
      trafficGracePeriodSeconds: 900,
      errorBackoffSeconds: 3600,
    },
    sessionTitles: { enabled: false, width: 18 },
    eventLogging: 'hide',
    blockedModels: [],
    accounts: [],
  };
}

export const AGENTLB_INVALID_CONFIG = 'AGENTLB_INVALID_CONFIG';

function invalidConfigError(message, cause) {
  const err = cause !== undefined ? new Error(message, { cause }) : new Error(message);
  err.code = AGENTLB_INVALID_CONFIG;
  err.statusCode = 400;
  return err;
}

/**
 * Validate a candidate config object without side effects or terminating the process.
 * Returns `{ resolvedProxy }` on success or throws an Error with
 * `code === 'AGENTLB_INVALID_CONFIG'` and `statusCode === 400`.
 */
export function validateConfigCandidate(candidate) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw invalidConfigError('config root must be a JSON object');
  }
  if (candidate.proxy !== undefined && (candidate.proxy === null || typeof candidate.proxy !== 'object' || Array.isArray(candidate.proxy))) {
    throw invalidConfigError('config.proxy must be an object');
  }
  if (
    candidate.upstreamProxy !== undefined &&
    candidate.upstreamProxy !== null &&
    candidate.upstreamProxy !== false &&
    typeof candidate.upstreamProxy !== 'string'
  ) {
    throw invalidConfigError('config.upstreamProxy must be a proxy URL string or false');
  }
  try {
    validateSubstitutionPolicy(candidate.fallbackPolicy);
  } catch (err) {
    throw invalidConfigError(err.message, err);
  }
  try {
    validateRoutingPolicies(candidate);
  } catch (err) {
    throw invalidConfigError(err.message, err);
  }
  if (candidate.adaptiveDistribution !== undefined) {
    try {
      validateAdaptiveConfig(candidate.adaptiveDistribution);
    } catch (err) {
      throw invalidConfigError(err.message, err);
    }
  }
  if (candidate.alerts !== undefined) {
    try {
      validateAlertsConfig(candidate.alerts);
    } catch (err) {
      throw invalidConfigError(err.message, err);
    }
  }
  if (candidate.vault !== undefined) {
    try {
      validateVaultConfig(candidate.vault);
    } catch (err) {
      throw invalidConfigError(err.message, err);
    }
  }
  if (candidate.brokerBridge !== undefined) {
    try {
      validateBrokerBridgeConfig(candidate.brokerBridge);
    } catch (err) {
      throw invalidConfigError(err.message, err);
    }
  }
  if (candidate.muse !== undefined) {
    try {
      validateMuseConfig(candidate.muse);
    } catch (err) {
      throw invalidConfigError(err.message, err);
    }
  }
  let resolvedProxy;
  try {
    resolvedProxy = resolveUpstreamProxy(candidate);
  } catch (err) {
    throw invalidConfigError(err.message, err);
  }
  return { resolvedProxy };
}

export async function loadConfig({ applyProxy = true } = {}) {
  const path = getConfigPath();
  let raw;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }

  let config;
  try {
    config = JSON.parse(raw);
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw invalidConfigError('malformed JSON in config file', err);
    }
    throw err;
  }

  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw invalidConfigError('config root must be a JSON object');
  }
  if (isEncryptedConfigEnvelope(config)) {
    const resolvedKey = await resolveConfigEncryptionKey();
    try {
      config = decryptConfigEnvelope(config, resolvedKey?.key || null);
    } finally {
      resolvedKey?.key?.fill?.(0);
    }
  }
  if (config.proxy !== undefined && (config.proxy === null || typeof config.proxy !== 'object' || Array.isArray(config.proxy))) {
    throw invalidConfigError('config.proxy must be an object');
  }

  // A file with no `accounts` key is what an empty or hand-trimmed config
  // looks like. Every reader treats the list as always present, and the first
  // one to trip was the save path — so the failure arrived while writing,
  // long after the read that could have explained it (#330). A missing list
  // is an empty one.
  if (!Array.isArray(config.accounts)) config.accounts = [];
  if (!config.proxy) config.proxy = {};
  if (config.proxy.maxSessionTokens == null && process.env.AGENTLB_MAX_SESSION_TOKENS) {
    config.proxy.maxSessionTokens = Number(process.env.AGENTLB_MAX_SESSION_TOKENS);
  }
  if (config.proxy.sessionBudgetStatusCode == null && process.env.AGENTLB_SESSION_BUDGET_STATUS_CODE) {
    config.proxy.sessionBudgetStatusCode = Number(process.env.AGENTLB_SESSION_BUDGET_STATUS_CODE);
  }
  if (config.distributeSessions == null) config.distributeSessions = 'adaptive';
  if (config.expiryRouting == null) config.expiryRouting = { enabled: true, tolerance: 1.5, preempt: true };
  if (config.crossProviderFallback == null) config.crossProviderFallback = true;
  if (config.autoResetCredits == null && config.codexReset?.enabled == null) {
    if (process.env.AGENTLB_AUTO_RESET_CREDITS != null) {
      config.autoResetCredits = process.env.AGENTLB_AUTO_RESET_CREDITS === 'true' || process.env.AGENTLB_AUTO_RESET_CREDITS === '1';
    } else {
      config.autoResetCredits = true;
    }
  }
  if (config.codexReset == null) {
    config.codexReset = {
      enabled: config.autoResetCredits !== false,
      threshold: 0.90,
      cooldownSeconds: 60,
    };
  }
  if (config.autoHealthCheck == null) {
    config.autoHealthCheck = {
      enabled: true,
      intervalSeconds: 900,
      trafficGracePeriodSeconds: 900,
      errorBackoffSeconds: 3600,
    };
  }
  // Everything downstream pairs config entries to running accounts by entry id,
  // so a config written before the field existed — or edited by hand — is given
  // ids here, before anything can read one. The next save persists them.
  ensureAccountIds(config.accounts);
  const { resolvedProxy } = validateConfigCandidate(config);
  if (applyProxy === true) {
    setUpstreamProxy(resolvedProxy);
  }
  return config;
}

/**
 * Publish the config's egress proxy to the process-wide setting.
 *
 * Throws a structured `AGENTLB_INVALID_CONFIG` error on invalid configuration
 * rather than terminating the process, so live callers (HTTP reload, token
 * refresh) remain alive while CLI startup can catch and exit fast.
 */
export function applyUpstreamProxy(config) {
  const { resolvedProxy } = validateConfigCandidate(config);
  return setUpstreamProxy(resolvedProxy);
}

export async function loadOrCreateConfig() {
  let config = await loadConfig();
  if (!config) {
    config = seedDefaultConfigFromEnv(createDefaultConfig());
    await saveConfig(config);
    const cfgPath = getConfigPath();
    console.log(
      `Created config at ${cfgPath} (mode 0600, Admin Key: ${maskSecret(config.proxy.apiKey)} — read full key from proxy.apiKey in ${cfgPath})`,
    );
    if (process.env.AGENT_LB_PRINT_INITIAL_KEY === '1') {
      console.log(`Initial Admin Key (printed once by AGENT_LB_PRINT_INITIAL_KEY=1): ${config.proxy.apiKey}`);
    }
    // loadConfig applies this only when a file already existed — it returns
    // early on ENOENT. Without it here, the FIRST run of a network command
    // (`login` on a fresh install) leaves the process-wide setting unset, and
    // the lazy fallback resolves it from the environment against an EMPTY
    // config. That fallback has no listener to compare against, so the
    // self-proxy guard cannot fire: an operator whose HTTPS_PROXY points at
    // their own AgentLB gets a CONNECT back into the proxy and a timeout,
    // on the one run where there is no config to explain it.
    applyUpstreamProxy(config);
  }
  return config;
}

export async function saveConfig(config) {
  // The proxy apiKey and every account's tokens live here: see writeJsonAtomic
  // for why this is not a plain writeFile. When AGENT_LB_CONFIG_KEY or
  // AGENT_LB_CONFIG_KEY_FILE is configured, encrypt atomically as an
  // AES-256-GCM envelope before writing to disk.
  const resolvedKey = await resolveConfigEncryptionKey();
  let toWrite = config;
  try {
    if (resolvedKey) {
      toWrite = encryptConfigEnvelope(config, resolvedKey.key);
    }
  } finally {
    resolvedKey?.key?.fill?.(0);
  }
  await writeJsonAtomic(getConfigPath(), toWrite);
}

export function getLockPath() {
  return `${getConfigPath()}.lock`;
}

const HARDLINK_FALLBACK_CODES = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV']);

function parseLockOwner(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { pid: null, host: null, corrupt: true };
  }
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    if (Number.isSafeInteger(pid) && pid > 0) {
      return { pid, host: null, corrupt: false };
    }
    return { pid: null, host: null, corrupt: true };
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const pid = parsed.pid;
        if (Number.isSafeInteger(pid) && pid > 0) {
          if (parsed.host !== undefined && parsed.host !== null && typeof parsed.host !== 'string') {
            return { pid: null, host: null, corrupt: true };
          }
          const host = typeof parsed.host === 'string' && parsed.host.trim() ? parsed.host.trim() : null;
          return { pid, host, corrupt: false };
        }
      }
    } catch {
      return { pid: null, host: null, corrupt: true };
    }
    return { pid: null, host: null, corrupt: true };
  }
  if (/^\d+:/.test(trimmed)) {
    const parts = trimmed.split(':');
    const pid = Number(parts[0]);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return { pid: null, host: null, corrupt: true };
    }
    const host = parts.length >= 3 && parts[2].trim() ? parts[2].trim() : null;
    return { pid, host, corrupt: false };
  }
  return { pid: null, host: null, corrupt: true };
}

function isPidDead(pid, killFn = process.kill) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return false;
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}

async function publishLockFile(lockPath, content) {
  const tmp = `${lockPath}.${process.pid}.${randomBytes(6).toString('hex')}.owner`;
  let ownerStat = null;
  let needFallback = false;
  try {
    const fh = await open(tmp, 'wx', 0o600);
    try {
      await fh.writeFile(content);
      ownerStat = await fh.stat();
    } finally {
      await fh.close();
    }
    await chmod(tmp, 0o600).catch(() => {});
    try {
      await link(tmp, lockPath);
      return { dev: ownerStat.dev, ino: ownerStat.ino };
    } catch (err) {
      if (HARDLINK_FALLBACK_CODES.has(err?.code)) {
        needFallback = true;
      } else {
        throw err;
      }
    }
  } finally {
    await unlink(tmp).catch(() => {});
  }

  if (needFallback) {
    const fh = await open(lockPath, 'wx', 0o600);
    try {
      await fh.writeFile(content);
      ownerStat = await fh.stat();
    } catch (err) {
      await fh.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
      throw err;
    }
    await fh.close();
    await chmod(lockPath, 0o600).catch(() => {});
    return { dev: ownerStat.dev, ino: ownerStat.ino };
  }
  return { dev: ownerStat.dev, ino: ownerStat.ino };
}

async function inspectReclaimableLock(targetPath, { corruptGraceMs, killFn, localHost }) {
  const staleStat = await lstat(targetPath).catch(() => null);
  if (!staleStat || !staleStat.isFile()) return null;
  const raw = await readFile(targetPath, 'utf8').catch(() => null);
  if (raw === null) return null;
  const owner = parseLockOwner(raw);
  if (owner.host && owner.host !== localHost) return null;
  const deadPid = !owner.corrupt && isPidDead(owner.pid, killFn);
  const agedCorrupt = owner.corrupt && (Date.now() - staleStat.mtimeMs >= corruptGraceMs);
  if (!deadPid && !agedCorrupt) return null;
  return { stat: staleStat, owner, deadPid, agedCorrupt };
}

async function tryReclaimStaleLock(lockPath, opts) {
  const candidate = await inspectReclaimableLock(lockPath, opts);
  if (!candidate) return false;

  const recoveryPath = `${lockPath}.recovery`;
  const guardPath = `${recoveryPath}.guard`;
  let recoveryOwner = null;
  try {
    recoveryOwner = await publishLockFile(recoveryPath, `${process.pid}\n`);
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    // Serialize stale `.recovery` reclamation through a short-lived exclusive sub-guard
    // so two concurrent reclaimers cannot unlink each other's live `.recovery` lock.
    let guardOwner = null;
    try {
      guardOwner = await publishLockFile(guardPath, `${process.pid}\n`);
    } catch (guardErr) {
      if (guardErr?.code === 'EEXIST') {
        const guardStat = await lstat(guardPath).catch(() => null);
        const staleGuard = await inspectReclaimableLock(guardPath, opts);
        if (staleGuard && guardStat && Date.now() - guardStat.mtimeMs >= Math.max(opts.corruptGraceMs * 4, 4000)) {
          await unlink(guardPath).catch(() => {});
        }
      }
      return false;
    }
    try {
      const staleRecovery = await inspectReclaimableLock(recoveryPath, opts);
      if (!staleRecovery) return false;
      const curRec = await lstat(recoveryPath).catch(() => null);
      if (!curRec || curRec.dev !== staleRecovery.stat.dev || curRec.ino !== staleRecovery.stat.ino) {
        return false;
      }
      await unlink(recoveryPath).catch(() => {});
      try {
        recoveryOwner = await publishLockFile(recoveryPath, `${process.pid}\n`);
      } catch {
        return false;
      }
    } finally {
      const curGuard = await lstat(guardPath).catch(() => null);
      if (curGuard && curGuard.dev === guardOwner.dev && curGuard.ino === guardOwner.ino) {
        await unlink(guardPath).catch(() => {});
      }
    }
  }

  try {
    const cur = await lstat(lockPath).catch(() => null);
    if (!cur || !cur.isFile() || cur.dev !== candidate.stat.dev || cur.ino !== candidate.stat.ino) {
      return false;
    }
    const rechecked = await inspectReclaimableLock(lockPath, opts);
    if (!rechecked || rechecked.stat.dev !== candidate.stat.dev || rechecked.stat.ino !== candidate.stat.ino) {
      return false;
    }
    await unlink(lockPath).catch(() => {});
    return true;
  } finally {
    const curRec = await lstat(recoveryPath).catch(() => null);
    if (curRec && curRec.dev === recoveryOwner.dev && curRec.ino === recoveryOwner.ino) {
      await unlink(recoveryPath).catch(() => {});
    }
  }
}

/**
 * Acquire filesystem lock on agent-lb.json.lock to coordinate with external tools and processes.
 * Publishes `${process.pid}\n` atomically (0600), verifies owner `(dev, ino)` before unlinking
 * on release, and reclaims orphaned locks left by dead PIDs (ESRCH) or aged corrupt lockfiles
 * through an exclusive `.recovery` guard.
 */
export async function acquireConfigLock(timeoutMs = 5000, options = {}) {
  const {
    corruptGraceMs = 1000,
    killFn = process.kill,
    host = hostname(),
  } = options;
  const lockPath = getLockPath();
  const start = Date.now();
  let reclaimedOnce = false;

  while (true) {
    try {
      const ownerStat = await publishLockFile(lockPath, `${process.pid}\n`);
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        const cur = await lstat(lockPath).catch(() => null);
        if (cur && cur.dev === ownerStat.dev && cur.ino === ownerStat.ino) {
          await unlink(lockPath).catch(() => {});
        }
      };
    } catch (err) {
      if (err.code === 'EEXIST') {
        const reclaimed = await tryReclaimStaleLock(lockPath, {
          corruptGraceMs,
          killFn,
          localHost: host,
        });
        if (reclaimed && (!reclaimedOnce || Date.now() - start < timeoutMs)) {
          reclaimedOnce = true;
          continue;
        }
        const elapsed = Date.now() - start;
        if (elapsed >= timeoutMs) {
          const timeout = new Error('configuration lock timed out; update refused');
          timeout.code = 'AGENTLB_CONFIG_LOCK_TIMEOUT';
          throw timeout;
        }
        await new Promise(r => setTimeout(r, Math.min(50, Math.max(5, timeoutMs - elapsed))));
      } else {
        throw err;
      }
    }
  }
}

let configUpdateChain = Promise.resolve();

/**
 * Atomically update the config: acquires file lock on agent-lb.json.lock,
 * re-reads from disk, calls updater(config), then saves atomically.
 * Returns the updated config.
 */
export function atomicConfigUpdate(updater) {
  const run = async () => {
    await mkdir(dirname(getLockPath()), { recursive: true });
    const release = await acquireConfigLock();
    try {
      const config = await loadConfig({ applyProxy: false }) || createDefaultConfig();
      await updater(config);
      await saveConfig(config);
      return config;
    } finally {
      if (release) await release();
    }
  };
  const result = configUpdateChain.then(run, run);
  configUpdateChain = result.then(() => {}, () => {});
  return result;
}

/**
 * Wait for all queued `atomicConfigUpdate()` operations to settle.
 * Used during graceful reboot drain and shutdown so no in-flight config write is cut short.
 */
export async function flushConfigUpdates() {
  let current;
  do {
    current = configUpdateChain;
    await current;
  } while (configUpdateChain !== current);
}

/**
 * Resolve the maximum tokens allowed per session from key config, proxy config,
 * root config, or environment variable AGENTLB_MAX_SESSION_TOKENS.
 */
export function resolveMaxSessionTokens(config = {}, keyConfig = null) {
  const check = (val) => {
    if (val == null) return null;
    const num = typeof val === 'number' ? val : Number(val);
    return Number.isFinite(num) && num > 0 ? num : null;
  };
  return (
    check(keyConfig?.maxSessionTokens) ??
    check(config?.proxy?.maxSessionTokens) ??
    check(config?.maxSessionTokens) ??
    check(process.env.AGENTLB_MAX_SESSION_TOKENS) ??
    null
  );
}

/**
 * Resolve the HTTP status code returned when a session budget is exceeded (429 or 402).
 */
export function resolveSessionBudgetStatusCode(config = {}) {
  const raw =
    config?.proxy?.sessionBudgetStatusCode ??
    config?.sessionBudgetStatusCode ??
    process.env.AGENTLB_SESSION_BUDGET_STATUS_CODE;
  const code = Number(raw);
  return code === 402 ? 402 : 429;
}
