import { X509Certificate } from 'node:crypto';
import { accessSync, constants as fsConstants } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { loadConfig, getConfigPath, validateConfigCandidate } from '../config.js';
import { getUpstreamProxy, describeProxy } from '../upstream-proxy.js';
import { validateAdaptiveConfig } from '../adaptive-distribution.js';
import { caCertPath, leafCovers, mitmHosts } from '../mitm.js';
import { isTokenExpiringSoon } from '../oauth.js';
import { serviceStatus } from '../service.js';
import { getAgyAccountsPath, resolveAgyCommand } from '../agy-accounts.js';
import { safeLine } from '../safe-text.js';
import {
  assertNoArgvSecret,
  createRemoteClient,
  parseFlagValue,
  writeDiag,
  writeJson,
} from './remote-client.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const KEY_EXPIRY_WARN_MS = 7 * DAY_MS;
const CERT_EXPIRY_WARN_DAYS = 30;
const UPSTREAM_TIMEOUT_MS = 3000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function isExecutableFile(filePath) {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultCommandExists(cmd, env = process.env) {
  if (!cmd || typeof cmd !== 'string') return false;
  if (cmd.includes('/') || cmd.includes('\\')) return isExecutableFile(cmd);
  const pathEnv = env?.PATH || '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    if (isExecutableFile(join(dir, cmd))) return true;
  }
  return false;
}

function checkRuntime({ nodeVersion = process.versions.node, platform = process.platform, arch = process.arch } = {}) {
  const major = Number(String(nodeVersion || '0').split('.')[0]);
  const ok = Number.isInteger(major) && major >= 20;
  return {
    id: 'runtime.node',
    category: 'runtime',
    status: ok ? 'pass' : 'fail',
    summary: ok
      ? `Node.js v${nodeVersion} (${platform}/${arch})`
      : `Node.js >= 20.0.0 required, found v${nodeVersion}`,
    details: { version: nodeVersion, major, platform, arch },
  };
}

async function checkConfig({ configLoader, configPath, statImpl, platform }) {
  let cfg;
  try {
    cfg = await configLoader();
  } catch (err) {
    return {
      config: null,
      check: {
        id: 'config.validity',
        category: 'config',
        status: 'fail',
        summary: `Failed to load config: ${safeLine(err?.message || String(err), 160)}`,
        details: { path: configPath },
      },
    };
  }

  try {
    validateConfigCandidate(cfg);
    if (cfg?.adaptiveDistribution !== undefined) {
      validateAdaptiveConfig(cfg.adaptiveDistribution);
    }
  } catch (err) {
    return {
      config: cfg,
      check: {
        id: 'config.validity',
        category: 'config',
        status: 'fail',
        summary: `Invalid configuration: ${safeLine(err?.message || String(err), 160)}`,
        details: { path: configPath },
      },
    };
  }

  let permissionsOk = true;
  let modeOctal = null;
  if (platform !== 'win32' && configPath && typeof statImpl === 'function') {
    try {
      const st = await statImpl(configPath);
      if (st && typeof st.mode === 'number') {
        const perm = st.mode & 0o777;
        modeOctal = perm.toString(8).padStart(4, '0');
        if ((st.mode & 0o077) !== 0) permissionsOk = false;
      }
    } catch {
      // Config file may not exist yet (defaults)
    }
  }

  const accountCount = Array.isArray(cfg?.accounts) ? cfg.accounts.length : 0;
  if (!permissionsOk) {
    return {
      config: cfg,
      check: {
        id: 'config.validity',
        category: 'config',
        status: 'warn',
        summary: `Config schema valid (${accountCount} accounts), but file mode ${modeOctal} is too open (expected 0600)`,
        details: { path: configPath, accounts: accountCount, mode: modeOctal, permissionsOk: false },
      },
    };
  }

  return {
    config: cfg,
    check: {
      id: 'config.validity',
      category: 'config',
      status: 'pass',
      summary: `Configuration valid (${accountCount} accounts)`,
      details: { path: configPath, accounts: accountCount, mode: modeOctal, permissionsOk: true },
    },
  };
}

function checkAuthHealth(cfg, nowMs) {
  if (!cfg) {
    return {
      id: 'auth.health',
      category: 'auth',
      status: 'warn',
      summary: 'Skipped auth check (configuration unavailable)',
      details: {},
    };
  }
  const warnings = [];
  const bindHost = String(cfg?.proxy?.host || '127.0.0.1').trim().toLowerCase();
  const hasApiKey = typeof cfg?.proxy?.apiKey === 'string' && cfg.proxy.apiKey.trim().length > 0;
  if (!hasApiKey && !LOOPBACK_HOSTS.has(bindHost)) {
    warnings.push(`proxy.apiKey missing while bound to non-loopback host ${safeLine(bindHost, 64)}`);
  }

  const clientKeys = Array.isArray(cfg?.proxy?.clientKeys) ? cfg.proxy.clientKeys : [];
  const expiredKeys = [];
  const expiringKeys = [];
  for (const k of clientKeys) {
    if (!k?.expiresAt) continue;
    const exp = Date.parse(k.expiresAt);
    if (!Number.isFinite(exp)) continue;
    const label = safeLine(k.name || 'unnamed', 64);
    if (exp <= nowMs) expiredKeys.push(label);
    else if (exp <= nowMs + KEY_EXPIRY_WARN_MS) expiringKeys.push(label);
  }
  if (expiredKeys.length > 0) warnings.push(`${expiredKeys.length} expired client key(s): ${expiredKeys.join(', ')}`);
  if (expiringKeys.length > 0) warnings.push(`${expiringKeys.length} client key(s) expiring within 7d: ${expiringKeys.join(', ')}`);

  const accounts = Array.isArray(cfg?.accounts) ? cfg.accounts : [];
  const expiringAccounts = [];
  const thresholdMs = (nowMs - Date.now()) + 5 * 60 * 1000;
  for (const acct of accounts) {
    if (!acct?.expiresAt) continue;
    if (isTokenExpiringSoon(acct.expiresAt, thresholdMs)) {
      expiringAccounts.push(safeLine(acct.name || acct.id || 'unnamed', 64));
    }
  }
  if (expiringAccounts.length > 0) {
    warnings.push(`${expiringAccounts.length} OAuth account token(s) expired or expiring soon`);
  }

  return {
    id: 'auth.health',
    category: 'auth',
    status: warnings.length > 0 ? 'warn' : 'pass',
    summary: warnings.length > 0
      ? warnings.join('; ')
      : `Auth healthy (${hasApiKey ? 'apiKey set' : 'loopback'}, ${clientKeys.length} client key(s), ${accounts.length} account(s))`,
    details: {
      hasApiKey,
      bindHost,
      clientKeyCount: clientKeys.length,
      expiredKeys,
      expiringKeys,
      expiringAccounts,
    },
  };
}

async function checkTlsMitm(cfg, { fsImpl, nowMs, caPath = caCertPath() }) {
  const leafPath = join(dirname(caPath), 'agentlb-leaf.pem');
  const readPem = async (p) => {
    try {
      return await fsImpl.readFile(p, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  };

  let caPem;
  let leafPem;
  try {
    [caPem, leafPem] = await Promise.all([readPem(caPath), readPem(leafPath)]);
  } catch (err) {
    return {
      id: 'tls.mitm',
      category: 'tls',
      status: 'fail',
      summary: `Failed to read MITM certificates: ${safeLine(err?.message || String(err), 140)}`,
      details: { caPath, leafPath },
    };
  }

  if (!caPem && !leafPem) {
    return {
      id: 'tls.mitm',
      category: 'tls',
      status: 'warn',
      summary: 'MITM CA/leaf certificates not yet generated (auto-generated on first MITM run)',
      details: { caPath, leafPath, present: false },
    };
  }

  if (!caPem || !leafPem) {
    return {
      id: 'tls.mitm',
      category: 'tls',
      status: 'warn',
      summary: `Incomplete MITM certificate pair (${caPem ? 'leaf missing' : 'CA missing'})`,
      details: { caPath, leafPath, hasCa: Boolean(caPem), hasLeaf: Boolean(leafPem) },
    };
  }

  let caCert;
  let leafCert;
  try {
    caCert = new X509Certificate(caPem);
    leafCert = new X509Certificate(leafPem);
  } catch (err) {
    return {
      id: 'tls.mitm',
      category: 'tls',
      status: 'fail',
      summary: `Corrupt or invalid MITM certificate PEM: ${safeLine(err?.message || String(err), 140)}`,
      details: { caPath, leafPath },
    };
  }

  const caValidTo = new Date(caCert.validTo).getTime();
  const leafValidTo = new Date(leafCert.validTo).getTime();
  const minValidTo = Math.min(caValidTo, leafValidTo);
  const daysRemaining = Math.floor((minValidTo - nowMs) / DAY_MS);

  if (!Number.isFinite(minValidTo) || minValidTo <= nowMs) {
    return {
      id: 'tls.mitm',
      category: 'tls',
      status: 'fail',
      summary: `MITM certificate expired (${daysRemaining}d)`,
      details: { caPath, leafPath, daysRemaining },
    };
  }

  const hosts = mitmHosts(cfg || {});
  const covered = leafCovers(caPem, leafPem, hosts, nowMs);

  if (daysRemaining < CERT_EXPIRY_WARN_DAYS) {
    return {
      id: 'tls.mitm',
      category: 'tls',
      status: 'warn',
      summary: `MITM certificates expiring soon (${daysRemaining}d remaining, threshold ${CERT_EXPIRY_WARN_DAYS}d)`,
      details: { caPath, leafPath, daysRemaining, hosts, covered },
    };
  }

  if (!covered) {
    return {
      id: 'tls.mitm',
      category: 'tls',
      status: 'warn',
      summary: `MITM leaf does not cover all configured hosts (${hosts.join(', ')})`,
      details: { caPath, leafPath, daysRemaining, hosts, covered: false },
    };
  }

  return {
    id: 'tls.mitm',
    category: 'tls',
    status: 'pass',
    summary: `MITM CA & leaf valid (${daysRemaining}d remaining, covers ${hosts.join(', ')})`,
    details: { caPath, leafPath, daysRemaining, hosts, covered: true },
  };
}

async function checkServicePort({ url, client, serviceProbe }) {
  const isRemote = Boolean(url);
  let svc = null;
  if (!isRemote && typeof serviceProbe === 'function') {
    try {
      svc = await serviceProbe();
    } catch {
      svc = null;
    }
  }

  let statusPayload = null;
  let reachError = null;
  try {
    statusPayload = await client.request('GET', '/agent-lb/status', {
      query: { compact: 1 },
      timeoutMs: 4000,
    });
  } catch (err) {
    reachError = err;
  }

  if (reachError) {
    const errMsg = safeLine(reachError?.message || String(reachError), 160);
    return {
      reachable: false,
      check: {
        id: 'service.port',
        category: 'service',
        status: isRemote ? 'fail' : 'warn',
        summary: isRemote
          ? `Remote server ${client.baseUrl} unreachable: ${errMsg}`
          : `Local server ${client.baseUrl} not reachable (${errMsg})`,
        details: { url: client.baseUrl, service: svc, reachable: false, error: errMsg },
      },
    };
  }

  const accounts = Array.isArray(statusPayload?.accounts) ? statusPayload.accounts : [];
  const openCircuits = accounts.filter(
    (a) => a?.circuitBreaker?.state === 'open' || a?.circuitState === 'open',
  ).length;

  let firingAlerts = 0;
  try {
    const alertsRes = await client.request('GET', '/api/alerts', { timeoutMs: 3000 });
    const list = Array.isArray(alertsRes?.active)
      ? alertsRes.active
      : Array.isArray(alertsRes?.alerts)
        ? alertsRes.alerts.filter((a) => a?.state === 'firing' || a?.firing)
        : [];
    firingAlerts = list.length;
  } catch {
    // Non-admin or older servers may not expose /api/alerts
  }

  const warnParts = [];
  if (openCircuits > 0) warnParts.push(`${openCircuits} open circuit breaker(s)`);
  if (firingAlerts > 0) warnParts.push(`${firingAlerts} firing alert(s)`);

  return {
    reachable: true,
    check: {
      id: 'service.port',
      category: 'service',
      status: warnParts.length > 0 ? 'warn' : 'pass',
      summary: warnParts.length > 0
        ? `Server reachable at ${client.baseUrl} (${accounts.length} accounts; ${warnParts.join(', ')})`
        : `Server reachable at ${client.baseUrl} (${accounts.length} accounts, 0 open breakers, 0 firing alerts)`,
      details: {
        url: client.baseUrl,
        reachable: true,
        service: svc,
        accountCount: accounts.length,
        openCircuits,
        firingAlerts,
      },
    },
  };
}

async function checkUpstreamReachability(cfg, { skipUpstream, fetchImpl }) {
  if (skipUpstream) {
    return {
      id: 'upstream.reachability',
      category: 'upstream',
      status: 'pass',
      summary: 'skipped via --skip-upstream',
      details: { skipped: true },
    };
  }

  const rawUpstream = cfg?.upstream || 'https://api.anthropic.com';
  let parsed;
  try {
    parsed = new URL(rawUpstream);
  } catch {
    return {
      id: 'upstream.reachability',
      category: 'upstream',
      status: 'fail',
      summary: `Invalid upstream URL: ${safeLine(rawUpstream, 120)}`,
      details: { upstream: rawUpstream },
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'googleapis.com' || host.endsWith('.googleapis.com')) {
    return {
      id: 'upstream.reachability',
      category: 'upstream',
      status: 'warn',
      summary: `Refused direct upstream probe against ${host} (AGY isolation policy)`,
      details: { upstream: parsed.origin, blocked: true },
    };
  }

  const proxyInfo = getUpstreamProxy();
  const proxySummary = proxyInfo?.proxy ? describeProxy(proxyInfo.proxy) : 'direct';

  try {
    const res = await fetchImpl(`${parsed.origin}/`, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    await res.body?.cancel?.().catch(() => {});
    return {
      id: 'upstream.reachability',
      category: 'upstream',
      status: 'pass',
      summary: `Upstream ${parsed.origin} reachable (HTTP ${res.status}, ${proxySummary})`,
      details: { upstream: parsed.origin, status: res.status, proxy: proxySummary },
    };
  } catch (err) {
    return {
      id: 'upstream.reachability',
      category: 'upstream',
      status: 'warn',
      summary: `Upstream ${parsed.origin} unreachable: ${safeLine(err?.message || String(err), 140)}`,
      details: { upstream: parsed.origin, proxy: proxySummary },
    };
  }
}

async function checkAgyReadiness(cfg, { commandExists, env, statImpl, platform, client, serverReachable, agyPath = getAgyAccountsPath() }) {
  const agyCmd = resolveAgyCommand(cfg || {});
  const binaryFound = Boolean(commandExists(agyCmd, env));

  let storeExists = false;
  let storePermissionsOk = true;
  let storeMode = null;
  if (agyPath && typeof statImpl === 'function') {
    try {
      const st = await statImpl(agyPath);
      storeExists = true;
      if (platform !== 'win32' && typeof st?.mode === 'number') {
        storeMode = (st.mode & 0o777).toString(8).padStart(4, '0');
        if ((st.mode & 0o077) !== 0) storePermissionsOk = false;
      }
    } catch {
      storeExists = false;
    }
  }

  let quotaSummary = null;
  if (serverReachable && client) {
    try {
      const q = await client.request('GET', '/agy/quota-status', { timeoutMs: 3000 });
      if (q && typeof q === 'object') {
        const count = Array.isArray(q.accounts) ? q.accounts.length : (q.summary?.total ?? 0);
        quotaSummary = { accounts: count, available: q.summary?.available ?? null };
      }
    } catch {
      // Optional read-only endpoint may return 403/404 on restricted keys or older servers
    }
  }

  const warnings = [];
  if (storeExists && !storePermissionsOk) {
    warnings.push(`AGY store permissions ${storeMode} are too open (expected 0600)`);
  }
  if (!binaryFound && (storeExists || (quotaSummary && quotaSummary.accounts > 0))) {
    warnings.push(`AGY binary "${safeLine(agyCmd, 64)}" not found on PATH`);
  }

  const parts = [
    `binary=${binaryFound ? safeLine(agyCmd, 48) : 'missing'}`,
    `store=${storeExists ? 'present' : 'absent'}`,
  ];
  if (quotaSummary) parts.push(`accounts=${quotaSummary.accounts}`);

  return {
    id: 'agy.readiness',
    category: 'agy',
    status: warnings.length > 0 ? 'warn' : 'pass',
    summary: warnings.length > 0 ? warnings.join('; ') : `AGY ready (${parts.join(', ')})`,
    details: {
      command: agyCmd,
      binaryFound,
      storePath: agyPath,
      storeExists,
      storeMode,
      storePermissionsOk,
      quotaSummary,
    },
  };
}

/**
 * Execute all 7 local/remote diagnostic checks and return a structured report.
 */
export async function runDoctor({
  url = null,
  skipUpstream = false,
  env = process.env,
  configLoader = () => loadConfig({ applyProxy: false }),
  configPath = getConfigPath(),
  caPath = caCertPath(),
  agyPath = getAgyAccountsPath(),
  serviceProbe = () => serviceStatus(),
  fetchImpl = globalThis.fetch,
  fsImpl = { readFile },
  statImpl = stat,
  commandExists = defaultCommandExists,
  now = () => Date.now(),
  io = process,
  json = false,
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.versions.node,
  promptFn = null,
  isTTY = Boolean(process.stdin?.isTTY && process.stderr?.isTTY),
} = {}) {
  const nowMs = typeof now === 'function' ? now() : Number(now);
  const mode = url ? 'remote' : 'local';

  const runtimeCheck = checkRuntime({ nodeVersion, platform, arch });
  const { config: cfg, check: configCheck } = await checkConfig({
    configLoader,
    configPath,
    statImpl,
    platform,
  });
  const authCheck = checkAuthHealth(cfg, nowMs);
  const tlsCheck = await checkTlsMitm(cfg, { fsImpl, nowMs, caPath });

  const client = await createRemoteClient({
    url,
    config: cfg,
    configPath,
    env,
    fetchImpl,
    promptFn,
    isTTY,
    json,
    io,
    statFn: statImpl,
    platform,
  });

  const { reachable, check: serviceCheck } = await checkServicePort({
    url,
    client,
    serviceProbe,
  });
  const upstreamCheck = await checkUpstreamReachability(cfg, { skipUpstream, fetchImpl });
  const agyCheck = await checkAgyReadiness(cfg, {
    commandExists,
    env,
    statImpl,
    platform,
    client,
    serverReachable: reachable,
    agyPath,
  });

  const checks = [
    runtimeCheck,
    configCheck,
    authCheck,
    tlsCheck,
    serviceCheck,
    upstreamCheck,
    agyCheck,
  ];

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  const status = hasFail ? 'fail' : hasWarn ? 'warn' : 'pass';

  return {
    ok: !hasFail,
    status,
    checkedAt: new Date(nowMs).toISOString(),
    mode,
    checks,
  };
}

/** Format a doctor report for terminal human output. */
export function formatDoctorReport(report, { color = false } = {}) {
  const badge = (st) => {
    const label = st.toUpperCase().padEnd(4);
    if (!color) return `[${label}]`;
    const code = st === 'pass' ? '32' : st === 'warn' ? '33' : '31';
    return `\x1b[${code}m[${label}]\x1b[0m`;
  };
  const lines = [
    `AgentLB Doctor (${safeLine(report.mode, 16)}) — overall: ${String(report.status || '').toUpperCase()}`,
  ];
  for (const c of report.checks || []) {
    lines.push(`  ${badge(c.status)} ${safeLine(c.id, 24).padEnd(22)} ${safeLine(c.summary, 200)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** CLI command entrypoint for `agent-lb doctor [--url URL] [--json] [--skip-upstream] [--color]`. */
export async function doctorCommand(argv = [], deps = {}) {
  const io = deps.io || process;
  const json = Array.isArray(argv) && argv.includes('--json');
  try {
    assertNoArgvSecret(argv);
    const url = parseFlagValue(argv, '--url');
    const skipUpstream = Array.isArray(argv) && argv.includes('--skip-upstream');
    const color = Array.isArray(argv) && argv.includes('--color');
    const report = await runDoctor({
      ...deps,
      url: url || deps.url || null,
      skipUpstream: skipUpstream || Boolean(deps.skipUpstream),
      json,
      io,
    });
    if (json) {
      writeJson(report, io);
    } else {
      io.stdout.write(formatDoctorReport(report, { color }));
    }
    return report.ok ? 0 : 1;
  } catch (err) {
    const message = safeLine(err?.message || String(err), 240);
    const code = err?.code || 'DOCTOR_ERROR';
    if (json) {
      writeJson({ ok: false, error: message, code }, io);
    }
    writeDiag(`[AgentLB] doctor failed: ${message}`, io);
    return 1;
  }
}
