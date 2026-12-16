#!/usr/bin/env node

import { maskSecret } from './access-control.js';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { AGENTLB_INVALID_CONFIG, createDefaultConfig, validateConfigCandidate, loadOrCreateConfig, loadConfig, saveConfig, atomicConfigUpdate, getConfigPath, getCrashLogPath, loadState, saveState, parseEnvPort } from './config.js';
import { installCrashHandlers } from './crash-log.js';
import { AccountManager, DEFAULT_SWITCH_THRESHOLD, distributionMode } from './account-manager.js';
import { ADAPTIVE_DEFAULTS, validateAdaptiveConfig } from './adaptive-distribution.js';
import { DEFAULT_CB_OPTIONS } from './circuit-breaker.js';
import { createProxyServer } from './server.js';
import { importCredentials, loginOAuth, loginOAuthWithPastedCode, fetchProfile, refreshAccessToken, isTokenExpiringSoon } from './oauth.js';
import {
  sameIdentity,
  orgKey,
  matchAccounts,
  findUpsertTarget,
  updateAccountEntry,
  canUpsertOAuthAccount,
  oauthIdentityFields,
} from './identity.js';
import { resolveAccounts } from './resolve-accounts.js';
import { loginCodex, loginCodexDeviceCode } from './codex-auth.js';
import { syncAccountsFromDisk } from './sync-accounts.js';
import { mergeAccountsForSave, syncRefreshedTokens, removedAccountIds, clearRemovedAccountIds } from './account-pairing.js';
import { ensureAccountIds } from './account-id.js';
import * as alias from './alias.js';
import { ensureCerts, mitmHosts } from './mitm.js';
import { Prober } from './prober.js';
import { Warmer } from './warmer.js';
import { createRollingWarmupSchedule, formatWarmupScheduleConfirmation, resolveWarmupConfig, resolveWarmupSchedule } from './warmup-schedule.js';
import { TUI } from './tui.js';
import { SessionTitles } from './session-titles.js';
import { RemoteControl, createAttachSession } from './tui-remote.js';
import { SxManager } from './sx.js';
import { autoUpdate, checkForUpdate, currentVersion, runUpdate, installKind, PKG_NAME } from './updater.js';
import { renderStatus, formatPercent } from './status-renderer.js';
import { sanitizeText, safeLine } from './safe-text.js';
import { doctorCommand } from './cli/doctor.js';
import { logsCommand } from './cli/logs.js';
import { completionsCommand } from './cli/completions.js';
import {
  runRouteRemote,
  runKeysCommand,
  runAgyCommand,
  runDrainCommand,
  runAccountsBulkCommand,
  runWorkstationCommand,
} from './cli/remote-control.js';
import {
  assertNoArgvSecret,
  createRemoteClient,
  normalizeRemoteUrl,
  parseFlagValue,
  writeJson,
  writeDiag,
} from './cli/remote-client.js';
import {
  createRemoteMcpHandler,
  startMcpStdioServer,
} from './mcp-server.js';
import { ClientUsageTracker, UsageDimensionTracker } from './client-usage.js';
import { buildClaudeEnvLines, encodePinComponent } from './claude-env.js';
import { serviceKind, installService, uninstallService, serviceStatus, renderService, logPath } from './service.js';
import { formatTerminalTitle, titleSequence, TITLE_STACK_PUSH, TITLE_STACK_POP } from './terminal-title.js';
import { getUpstreamProxy, setUpstreamProxy, describeProxy, describeSelfProxy } from './upstream-proxy.js';
import { startEventLoopMonitor } from './event-loop-monitor.js';
import { StateWriter } from './state-writer.js';
import { AnalyticsStore } from './analytics-store.js';
import { destroyUpstreamAgents } from './upstream-fetch.js';
import { destroyAgyAgent } from './agy-gateway.js';
import { runBackupDrillCommand } from './backup-drill.js';

// These constants are referenced by routeCommand, which the dispatch below
// reaches through a top-level `await`. The await suspends module evaluation at
// the switch, so a const declared under the switch is still in the temporal
// dead zone when the command body runs — keep them above the dispatch.
// Ceiling for `agentlb probe <seconds>`: setInterval takes a 32-bit signed
// millisecond delay, so anything past ~2,147,483 s overflows to 1 ms.
const MAX_PROBE_SECONDS = 7 * 24 * 3600;
const ROUTE_USAGE = [
  'Usage: agentlb route [list]',
  '       agentlb route add <name> --match "<glob>[,<glob>]" [--accounts "<name-or-index>[,...]"] [--bucket <quota-bucket>] [--color <name>]',
  '       agentlb route rm <name>',
  '',
  'A route pins model ids matching its globs to an exclusive set of accounts.',
  'Omit --accounts to route to all accounts (e.g. just to override --bucket).',
  '--color (red/green/yellow/blue/magenta/cyan) tints the route\'s inline marker in the TUI.',
  'First matching route wins. Changes apply to a running server immediately.',
].join('\n');

const ROUTE_COLORS = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan'];

const THRESHOLD_USAGE = [
  'Usage: agentlb threshold                 (show the current thresholds)',
  '       agentlb threshold <1-100>         (one number for every bucket)',
  '       agentlb threshold <bucket>=<1-100> [...]',
  '       agentlb threshold <bucket>=default (drop that bucket)',
  '',
  'The utilization at which rotation stops sending work to an account. Tenths of',
  'a percent are kept, as on the TUI settings screen. Changes apply to a running',
  'server immediately.',
].join('\n');

// The buckets a threshold can be keyed by: the quota windows the manager asks
// thresholdFor() about. An unknown key would be accepted by the config and then
// never consulted, so the CLI refuses it rather than storing a typo.
const QUOTA_BUCKETS = ['unified5h', 'unified7d', 'unified7dSonnet', 'unified7dFable', 'tokens', 'requests'];

const DISTRIBUTE_USAGE = 'Usage: agentlb distribute <on|off|adaptive>';

// What each mode writes to the config, and what to say once it is set. Keyed by
// the mode `distributionMode` resolves to, so the command and the router cannot
// disagree about what a setting means.
const DISTRIBUTE_MODES = {
  off: {
    value: false,
    said: 'Session distribution off — sessions already running keep their accounts and drain; new ones rotate by quota.',
  },
  even: {
    value: true,
    said: 'Session distribution on — new sessions spread across equal-priority accounts, each pinned to its own for cache reuse.',
  },
  adaptive: {
    value: 'adaptive',
    said: 'Session distribution adaptive — new sessions concentrate on the account with the least remaining weekly credit, tapering off as it nears the switch threshold and backing off when it is busy.',
  },
};

const args = process.argv.slice(2);
const command = args[0];

switch (command) {
  case 'server':
    await serverCommand();
    break;
  case 'headless':
    await serverCommand();
    break;
  case 'run':
    await runCommand();
    break;
  case 'import':
    await importCommand();
    process.exit(0);
    break;
  case 'login':
    await loginCommand();
    process.exit(0);
    break;
  case 'env':
    await envCommand();
    process.exit(0);
    break;
  case 'status':
    await statusCommand();
    process.exit(0);
    break;
  case 'attach':
    await attachCommand();
    process.exit(0);
    break;
  case 'accounts':
    await accountsCommand();
    process.exit(0);
    break;
  case 'switch':
    await switchCommand();
    process.exit(0);
    break;
  case 'remove':
    await removeCommand();
    process.exit(0);
    break;
  case 'priority':
    await priorityCommand();
    process.exit(0);
    break;
  case 'disable':
    await setDisabledCommand(true);
    process.exit(0);
    break;
  case 'enable':
    await setDisabledCommand(false);
    process.exit(0);
    break;
  case 'api':
    await apiCommand();
    process.exit(0);
    break;
  case 'alias':
    aliasCommand();
    process.exit(0);
    break;
  case 'service':
    await serviceCommand();
    process.exit(0);
    break;
  case 'probe':
    await probeCommand();
    process.exit(0);
    break;
  case 'warmup':
    await warmupCommand();
    process.exit(0);
    break;
  case 'threshold':
    await thresholdCommand();
    process.exit(0);
    break;
  case 'distribute':
    await distributeCommand();
    process.exit(0);
    break;
  case 'route':
  case 'routes':
    await routeCommand();
    process.exit(0);
    break;
  case 'doctor':
    process.exit(await doctorCommand(args.slice(1)));
    break;
  case 'backup-drill':
    process.exit(await runBackupDrillCommand(args.slice(1)));
    break;
  case 'logs':
  case 'tail':
    process.exit(await logsCommand(args.slice(1)));
    break;
  case 'completions':
    process.exit(completionsCommand(args.slice(1)));
    break;
  case 'keys':
    process.exit(await runKeysCommand(args.slice(1)));
    break;
  case 'agy':
    process.exit(await runAgyCommand(args.slice(1)));
    break;
  case 'drain':
    process.exit(await runDrainCommand(args.slice(1)));
    break;
  case 'workstation':
  case 'workstations':
    process.exit(await runWorkstationCommand(args.slice(1)));
    break;
  case 'mcp':
    await mcpCommand(args.slice(1));
    process.exit(0);
    break;
  case 'update':
    await updateCommand();
    process.exit(0);
    break;
  case 'version':
  case '--version':
  case '-V':
    console.log(currentVersion() || 'unknown');
    process.exit(0);
    break;
  case 'help':
  case '--help':
  case '-h':
    showHelp();
    break;
  default:
    // No command or unknown command → start server
    if (command && !command.startsWith('-')) {
      console.error(`Unknown command: ${command}\n`);
      showHelp();
      process.exit(1);
    }
    await serverCommand();
    break;
}

// ── server ──────────────────────────────────────────────────

async function loadOrCreateConfigOrExit() {
  try {
    return await loadOrCreateConfig();
  } catch (err) {
    if (err?.code === AGENTLB_INVALID_CONFIG) {
      console.error(`[AgentLB] Invalid configuration in ${getConfigPath()}: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

async function serverCommand() {
  // Installed first: the server is the long-lived process, it runs under a TUI
  // that repaints over anything Node prints on the way out, and a crash here
  // takes every routed session with it. Without this, a proxy that vanished
  // overnight leaves nothing behind to explain why.
  const crashLog = getCrashLogPath();
  installCrashHandlers(crashLog);
  // Same motive as the crash log: when the process is wedged, the status
  // endpoint cannot say so. The monitor leaves the evidence (one bounded warning
  // per stall in the service log, lag figures under `server.eventLoop`).
  const eventLoopMonitor = startEventLoopMonitor();

  const config = await loadOrCreateConfigOrExit();
  // Token writes below pair rows by entry id against a re-read of the file, so
  // the ids have to be on disk before the first refresh, not just in memory.
  await persistMintedAccountIds(config);

  // --log-to <dir>
  const logTo = argValue('--log-to');
  if (logTo) config.logDir = logTo;

  // --activity-log <file>
  const activityLogPath = argValue('--activity-log') || null;

  const accounts = await resolveAccounts(config);

  // `accounts[].models` (#74) is superseded by the `routes` table (#86). Routes
  // do the same job with glob matching, several accounts per rule and a bucket
  // override — and, unlike `models`, they don't silently change eligibility
  // fleet-wide the moment one account declares a list (see _accountOwnsModel).
  // Behaviour is unchanged; this only tells pre-#86 configs what to migrate to
  // before the field goes away. Reported against config.accounts so the notice
  // names what is actually written on disk, whatever resolution does with it.
  for (const acct of config.accounts) {
    if (!acct.models?.length) continue;
    const route = { name: acct.name, match: acct.models, accounts: [acct.name] };
    console.error(`[AgentLB] Deprecated: account "${acct.name}" uses "models" — replace it with a routes entry: ${JSON.stringify(route)}`);
  }

  const threshold = config.switchThreshold || 0.98;
  // Fatal on purpose, like a bad `upstreamProxy`: a NaN or out-of-range value
  // in this block would not crash the router, it would make every adaptive
  // score NaN and silently fall through to even distribution, with nothing
  // pointing at the field that caused it. Checked whether or not the mode is
  // on, so `agentlb distribute adaptive` later cannot activate a bad block.
  let adaptive;
  try {
    adaptive = validateAdaptiveConfig(config.adaptiveDistribution);
  } catch (err) {
    console.error(`[AgentLB] Bad adaptiveDistribution setting in ${getConfigPath()}: ${err.message}`);
    process.exit(1);
  }
  const accountManager = new AccountManager(accounts, threshold, { routes: config.routes, ramp: config.stormRamp, distributeSessions: config.distributeSessions, expiryRouting: config.expiryRouting, crossProviderFallback: config.crossProviderFallback, adaptive, autoResetCredits: config.autoResetCredits, codexReset: config.codexReset, autoDrainMargin: config.autoDrainMargin, circuitBreaker: config.circuitBreaker, quotaPacing: config.routing?.quotaPacing ?? config.quotaPacing });
  // Names the activity log's session column from Claude Code's own on-disk
  // session titles. Built whether or not the TUI runs, so a reload has one
  // object to reconfigure.
  const sessionTitles = new SessionTitles(config.sessionTitles);

  // Restore quota observed in a previous run so a restart doesn't lose rotation
  // state (passive — we never call the API to re-learn it). Stale windows are
  // cleared automatically on first use by _clearExpiredQuotas.
  const savedState = await loadState().catch(err => {
    console.error(`[AgentLB] Could not read saved state: ${err.message}`);
    return null;
  });
  if (savedState?.quota) accountManager.restoreQuotaState(savedState.quota);

  // Per-client usage (proxy.clientKeys). Restored alongside quota so the
  // per-client counters survive a restart the same way rotation state does.
  const clientUsage = new ClientUsageTracker();
  if (savedState?.clients) clientUsage.restore(savedState.clients);
  const dimensionUsage = new UsageDimensionTracker();
  if (savedState?.usageDimensions) dimensionUsage.restore(savedState.usageDimensions);
  const analyticsStore = new AnalyticsStore();
  if (savedState?.analytics) analyticsStore.restoreState(savedState.analytics);

  // With quota restored, pick the best account up front (highest priority /
  // soonest-resetting weekly window) instead of defaulting to the first one.
  accountManager.selectActiveAccount();

  // Coalesced single-flight runtime state persistence (zero idle disk writes;
  // single atomic flush on graceful shutdown).
  const stateWriter = new StateWriter({
    snapshotFn: () => ({
      quota: accountManager.exportQuotaState(),
      clients: clientUsage.export(),
      usageDimensions: dimensionUsage.export(),
      analytics: analyticsStore.exportState(),
    }),
    writeFn: (snapshot) => saveState(snapshot, { compact: true }),
    onError: (err) => console.error('[AgentLB] State save error:', err.message),
  });
  let quotaSaveInterval = null;

  // Persist refreshed tokens back to config (re-read from disk to avoid clobbering
  // accounts added externally, e.g. by `agentlb import` while server is running)
  accountManager.onTokenRefresh((idx, newTokens) => {
    const account = accountManager.accounts[idx];
    if (!account) return;
    // Keep config.accounts in sync so the TUI save does not clobber fresh tokens.
    // A -1 means no config entry pairs with this account and the in-memory copy
    // keeps what it had; the disk write below is unaffected either way, since it
    // resolves its own row through findConfigAccount rather than this pairing.
    syncRefreshedTokens(config.accounts, accountManager.accounts, idx, newTokens);
    atomicConfigUpdate(diskConfig => {
      // Pick up any new accounts from disk so the running fleet serves them
      // (only add, don't refresh credentials — we're about to write the authoritative tokens)
      for (const diskAcct of diskConfig.accounts) {
        const known = config.accounts.some(a => sameIdentity(a, diskAcct));
        if (!known) {
          // Same object into both lists, so the account carries its entry's id;
          // ensureAccountIds first, in case the entry brought in one this list
          // already uses. See the matching add in sync-accounts.js.
          config.accounts.push(diskAcct);
          ensureAccountIds(config.accounts);
          accountManager.addAccount(diskAcct);
        }
      }
      // By entry id only — the index may have shifted, and identity is not
      // one-to-one (see findConfigAccount). No row: nothing is written.
      const cfgIdx = findConfigAccount(diskConfig, account);
      if (cfgIdx >= 0) {
        diskConfig.accounts[cfgIdx].accessToken = newTokens.accessToken;
        diskConfig.accounts[cfgIdx].refreshToken = newTokens.refreshToken;
        diskConfig.accounts[cfgIdx].expiresAt = newTokens.expiresAt;
        if (account.refreshRejected) diskConfig.accounts[cfgIdx].refreshRejected = true;
        else delete diskConfig.accounts[cfgIdx].refreshRejected;
      }
    }).catch(err => console.error(`[AgentLB] Failed to save refreshed token: ${err.message}`));
  });
  // A rejected refresh token stays rejected across restarts. The flag is a
  // boolean, never the token. A new login clears it.
  const persistRefreshRejected = (idx) => {
    const account = accountManager.accounts[idx];
    if (!account?.id) return;
    const apply = (row) => {
      if (!row) return;
      if (account.refreshRejected) row.refreshRejected = true;
      else delete row.refreshRejected;
    };
    const memIdx = findConfigAccount(config, account);
    if (memIdx >= 0) apply(config.accounts[memIdx]);
    atomicConfigUpdate(diskConfig => {
      const cfgIdx = findConfigAccount(diskConfig, account);
      if (cfgIdx >= 0) apply(diskConfig.accounts[cfgIdx]);
    }).catch(err => console.error(`[AgentLB] Failed to remember a rejected refresh: ${err.message}`));
  };
  accountManager.onRefreshRejected(persistRefreshRejected);
  const port = parseEnvPort(process.env) ?? config.proxy.port ?? 3456;
  // Bind loopback by default so the proxy isn't reachable off-box (it injects
  // account tokens and — via CONNECT — can relay arbitrarily). Opt into a wider
  // bind explicitly with AGENT_LB_BIND, AGENT_LB_HOST, or config.proxy.host (e.g. '0.0.0.0').
  const bindCandidate = process.env.AGENT_LB_BIND || (process.env.AGENT_LB_HOST && !process.env.AGENT_LB_HOST.includes(',') ? process.env.AGENT_LB_HOST : null);
  const bindHost = bindCandidate || config.proxy?.host || '127.0.0.1';
  const headless = args.includes('--headless') || args.includes('--no-tui') || command === 'headless';
  const useTUI = !headless && process.stdout.isTTY && process.stdin.isTTY;

  // Opt-in background quota probe (config.quotaProbeSeconds, default 0 = off).
  let prober = null;
  // Opt-in keep-warm scheduler (interval or persisted reset-target schedule).
  let warmer = null;
  let server = null;
  const serverStartedAt = Date.now();

  // sx.org proxy (IP-based-429 workaround). Dormant unless an API key is set in
  // config.sx.apiKey; when set we provision a proxy and route upstream through it.
  const sx = new SxManager({ log: console.error });
  if (config.sx?.apiKey) {
    const r = await sx.configure(config.sx.apiKey, config.sx.mode);
    if (!r.ok) console.error(`[AgentLB] sx.org disabled: ${r.error}`);
  } else if (config.sx?.mode) {
    await sx.setMode(config.sx.mode);
  }

  // Re-sync accounts from disk without a restart. The TUI's 'R' key, the
  // POST /agent-lb/reload endpoint, and the CLI notify after add/change all
  // funnel through here. Returns the number of newly added accounts. Also picks
  // up a changed probe interval so `agentlb probe` applies live.
  const reloadAccounts = async () => {
    const diskConfig = await loadConfig({ applyProxy: false });
    if (!diskConfig) return 0;

    // Pre-validate every mutable config section BEFORE modifying any live
    // account manager, egress proxy, scheduler, or MITM state.
    const { resolvedProxy } = validateConfigCandidate(diskConfig);
    if (diskConfig.adaptiveDistribution !== undefined) {
      try {
        validateAdaptiveConfig(diskConfig.adaptiveDistribution);
      } catch (err) {
        const wrapped = new Error(`invalid adaptiveDistribution: ${err.message}`, { cause: err });
        wrapped.code = AGENTLB_INVALID_CONFIG;
        wrapped.statusCode = 400;
        throw wrapped;
      }
    }
    if (warmer && diskConfig.warmupSchedule) {
      try {
        resolveWarmupSchedule(diskConfig.warmupSchedule);
      } catch (err) {
        const wrapped = new Error(`invalid warmupSchedule: ${err.message}`, { cause: err });
        wrapped.code = AGENTLB_INVALID_CONFIG;
        wrapped.statusCode = 400;
        throw wrapped;
      }
    }

    setUpstreamProxy(resolvedProxy);
    config.upstreamProxy = diskConfig.upstreamProxy;
    if (diskConfig.adaptiveDistribution !== undefined) {
      config.adaptiveDistribution = diskConfig.adaptiveDistribution;
    }
    const added = await syncAccountsFromDisk(diskConfig, config, accountManager);
    // Pick up client-key edits (proxy.clientKeys is read live by both auth
    // gates through the shared config object, so refreshing it here is all a
    // key add/rotate/revoke needs — no restart).
    if (config.proxy && diskConfig.proxy) {
      config.proxy.clientKeys = diskConfig.proxy.clientKeys;
      // Dimensions are resolved per request from this same object, so a
      // reload adds or drops one without a restart.
      config.proxy.usageDimensions = diskConfig.proxy.usageDimensions;
      config.proxy.sessionDetail = diskConfig.proxy.sessionDetail;
      // The shared key is read per request too, so a rotated key on disk
      // takes effect on reload the same way.
      config.proxy.apiKey = diskConfig.proxy.apiKey;
    }
    // Pick up route table edits (agentlb route …, TUI editor, or a hand edit).
    config.routes = diskConfig.routes || [];
    config.fallbackPolicy = diskConfig.fallbackPolicy;
    config.blockedModels = diskConfig.blockedModels || [];
    config.autoDrainMargin = diskConfig.autoDrainMargin;
    config.circuitBreaker = diskConfig.circuitBreaker;
    config.alerts = diskConfig.alerts;
    config.vault = diskConfig.vault;
    config.brokerBridge = diskConfig.brokerBridge;
    config.muse = diskConfig.muse;
    server?.applyAlertsConfig?.(config.alerts);
    server?.applyMuseConfig?.(config.muse);
    accountManager.setRoutes(config.routes);
    accountManager.setAutoDrainMargin(diskConfig.autoDrainMargin ?? 0.08);
    accountManager.configureCircuitBreaker({ ...DEFAULT_CB_OPTIONS, ...(diskConfig.circuitBreaker || {}) });
    const nextAdaptiveOpts = { ...ADAPTIVE_DEFAULTS, ...(diskConfig.adaptiveDistribution || {}) };
    if (accountManager.adaptiveOpts && typeof accountManager.adaptiveOpts === 'object') {
      Object.assign(accountManager.adaptiveOpts, nextAdaptiveOpts);
    }
    accountManager.configureLatencyRouting({ latencyWeight: nextAdaptiveOpts.latencyWeight });
    // Pick up a distributeSessions change (hand edit or another writer) the same
    // way routes, sx, probe and warmup are picked up below.
    // Not coerced to a boolean: 'adaptive' is a third mode, and !! would flatten
    // it to plain even distribution on every config reload.
    config.distributeSessions = diskConfig.distributeSessions ?? 'adaptive';
    accountManager.setDistributeSessions(config.distributeSessions);
    // Pick up a switchThreshold change the same way (agentlb threshold, the
    // TUI settings screen, or a hand edit). thresholdFor() reads it off the
    // manager on every decision, so assigning it is the whole application —
    // and without this a change from outside the TUI waited for a restart.
    if (diskConfig.switchThreshold != null) {
      config.switchThreshold = diskConfig.switchThreshold;
      accountManager.switchThreshold = diskConfig.switchThreshold;
    }
    // Pick up expiry-routing edits the same way, so the knob hot-applies.
    config.expiryRouting = diskConfig.expiryRouting ?? { enabled: true, tolerance: 1.5, preempt: true };
    accountManager.setExpiryRouting(config.expiryRouting);
    config.crossProviderFallback = diskConfig.crossProviderFallback ?? true;
    accountManager.setCrossProviderFallback(config.crossProviderFallback);
    config.quotaPacing = diskConfig.quotaPacing;
    if (diskConfig.routing !== undefined) config.routing = diskConfig.routing;
    accountManager.setQuotaPacing(diskConfig.routing?.quotaPacing ?? diskConfig.quotaPacing);
    config.sessionTitles = diskConfig.sessionTitles;
    sessionTitles.configure(config.sessionTitles);
    // Apply an sx.org key/mode change made on disk (e.g. via POST /agent-lb/reload).
    const diskSxKey = diskConfig.sx?.apiKey || null;
    const diskSxMode = diskConfig.sx?.mode || 'always';
    if (diskSxKey !== sx.apiKey || diskSxMode !== sx.mode) {
      config.sx = diskConfig.sx;
      if (diskSxKey) await sx.configure(diskSxKey, diskSxMode);
      else { sx.disable(); await sx.setMode(diskSxMode); }
    }
    if (prober) {
      const ms = (diskConfig.quotaProbeSeconds || 0) * 1000;
      if (ms !== prober.intervalMs) {
        config.quotaProbeSeconds = diskConfig.quotaProbeSeconds || 0;
        prober.reschedule(ms);
      }
    }
    if (warmer) {
      const diskSchedule = diskConfig.warmupSchedule || null;
      const ms = (diskConfig.warmupSeconds || 0) * 1000;
      if (diskSchedule) {
        // Validate and arm before publishing the disk value to live readers. A
        // bad hand edit leaves the prior schedule intact and makes reload fail.
        warmer.rescheduleSchedule(diskSchedule);
        config.warmupSchedule = diskSchedule;
        config.warmupSeconds = 0;
      } else if (config.warmupSchedule || ms !== warmer.intervalMs) {
        warmer.reschedule(ms);
        delete config.warmupSchedule;
        config.warmupSeconds = diskConfig.warmupSeconds || 0;
      }
    }
    await server?.refreshMitmCerts?.().catch((e) => {
      console.error(`[AgentLB] MITM cert refresh failed: ${e.message}`);
    });
    server?.invalidateStatusCache?.();
    return added;
  };

  let tui = null;
  let hooks = {};

  if (useTUI) {
    tui = new TUI({
      accountManager, config, sx, activityLogPath, sessionTitles,
      saveConfig: () => atomicConfigUpdate(async diskConfig => {
        diskConfig.accounts = mergeAccountsForSave(
          config.accounts, accountManager.accounts, diskConfig.accounts, removedAccountIds(config),
        );
        // The written list omits them, so they are gone from disk too and there
        // is nothing left to re-adopt. Holding the ids any longer would only
        // refuse an account the operator re-adds later.
        clearRemovedAccountIds(config);
        // Persist sx.org settings (set/cleared from the TUI settings screen).
        if (config.sx) diskConfig.sx = config.sx; else delete diskConfig.sx;
        // Persist other runtime-tunable settings edited from the TUI.
        if (config.switchThreshold != null) diskConfig.switchThreshold = config.switchThreshold;
        if (config.quotaProbeSeconds != null) diskConfig.quotaProbeSeconds = config.quotaProbeSeconds;
        if (config.warmupSeconds != null) diskConfig.warmupSeconds = config.warmupSeconds;
        // The telemetry mode and the model blocklist are edited from the settings
        // screen too; the server reads them live from `config`, but without this
        // the edit never reached disk and was silently undone by the next start.
        if (config.eventLogging != null) diskConfig.eventLogging = config.eventLogging;
        if (config.blockedModels != null) diskConfig.blockedModels = config.blockedModels;
        if (config.sessionTitles != null) diskConfig.sessionTitles = config.sessionTitles;
        if (config.distributeSessions != null) diskConfig.distributeSessions = config.distributeSessions;
        if (config.expiryRouting != null) diskConfig.expiryRouting = config.expiryRouting;
        // Persist the route table (edited from the TUI routes screen).
        if (config.routes != null) diskConfig.routes = config.routes;
      }),
      syncAccounts: reloadAccounts,
      // `p` key: on-demand fleet-wide quota refresh. The prober is constructed
      // after the TUI, so this is a thunk over the closure variable.
      probeQuota: () => prober?.probeAll(),
      probeAccount: (acct) => prober?.probeAccount(acct),

      // ctrl-c / q from the TUI: funnel through the same idempotent shutdown as
      // POSIX signals (defined below). In raw mode ctrl-c never reaches the OS as
      // a signal, so without this the process would only tear down via keypress.
      onQuit: () => shutdown(),
    });
    hooks = {
      onRequestStart: (id, info) => tui.onRequestStart(id, info),
      onRequestModel: (id, info) => tui.onRequestModel(id, info),
      onRequestRouted: (id, info) => tui.onRequestRouted(id, info),
      onRequestEnd: (id, info) => tui.onRequestEnd(id, info),
    };
  }

  // In headless mode, wire activity-log writes directly via hooks + console.
  if (!tui && activityLogPath) {
    // 0600, matching the request log and the config (see tui.js for why).
    const aStream = createWriteStream(activityLogPath, { flags: 'a', mode: 0o600 });
    aStream.on('error', err => process.stderr.write(`[AgentLB] activity log error: ${err.message}\n`));
    const ts = () => new Date().toLocaleTimeString('en-US', { hour12: false });
    const writeActivity = msg => {
      // Strip [AgentLB] prefix to match TUI behaviour. Sanitized because a
      // log line is one line: a value carrying a newline would otherwise write
      // a second entry that reads as genuine, and this file is what deployments
      // join against to attribute traffic to a person.
      aStream.write(`${ts()}  ${sanitizeText(msg.replace(/^\[AgentLB\]\s*/, ''))}\n`);
    };
    // Capture request completions via the hook
    const inFlight = new Map();
    hooks.onRequestStart = (id, info) => inFlight.set(id, { ...info, started: Date.now() });
    hooks.onRequestModel = (id, info) => {
      const r = inFlight.get(id);
      if (r && info.model) r.model = info.model;
    };
    hooks.onRequestRouted = (id, info) => {
      const r = inFlight.get(id);
      if (r) r.account = info.account;
    };
    hooks.onRequestEnd = (id, info) => {
      const r = inFlight.get(id);
      inFlight.delete(id);
      const dur = r ? ((Date.now() - r.started) / 1000).toFixed(1) : '?';
      const acct = info.account || r?.account || '?';
      const model = info.model ? ` (${info.model})` : '';
      const sid = info.sessionId ? `${info.sessionId.slice(0, 6)} ` : '';
      const client = (info.client || r?.client) ? `[${info.client || r.client}] ` : '';
      const pin = (info.pinned || r?.pinned) ? ' [pin]' : '';
      writeActivity(`${client}${sid}${info.method} ${info.path}${model} → ${acct}${pin} (${info.status}, ${dur}s)`);
    };
    // Tee console output to the activity log as well
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => { const m = a.join(' '); origLog(m); writeActivity(m); };
    console.error = (...a) => { const m = a.join(' '); origErr(m); writeActivity(m); };
    process.on('exit', () => aStream.end());
  }

  // Expose reload to the proxy's control endpoint (works with or without TUI).
  // Expose reload and probe to the proxy's control endpoint (works with or without TUI).
  hooks.reload = reloadAccounts;
  hooks.probeQuota = () => prober?.probeAll();
  hooks.probeAccount = (acct) => prober?.probeAccount(acct);
  hooks.sessionTitles = sessionTitles;
  hooks.markStateDirty = () => stateWriter.markDirty();
  hooks.saveState = () => stateWriter.flush();
  hooks.analyticsStore = analyticsStore;
  hooks.eventLoopMonitor = eventLoopMonitor;

  hooks.getStatusExtra = () => ({
    // Read live from the shared config (not a startup snapshot) so the TUI's
    // blocklist editor shows up in `status` immediately, the same way the
    // per-request gate in server.js picks it up.
    blockedModels: [...(config.blockedModels || [])],
    // Per-client usage (proxy.clientKeys) — empty object when unconfigured.
    clients: clientUsage.export(),
    // Per-dimension usage (proxy.usageDimensions) — empty when unconfigured.
    usageDimensions: dimensionUsage.export(),
    server: {
      startedAt: new Date(serverStartedAt).toISOString(),
      uptimeSeconds: Math.round((Date.now() - serverStartedAt) / 1000),
      port,
      upstream: config.upstream || 'https://api.anthropic.com',
      eventLoop: eventLoopMonitor.status(),
    },
    probe: prober?.getStatus() || {
      enabled: false,
      intervalSeconds: config.quotaProbeSeconds || 0,
      running: false,
      accounts: accountManager.accounts.map(account => ({
        name: account.name,
        // Same rule as Prober._isProbeTarget: a third-party backend has no
        // Anthropic usage to read, so it is not-applicable rather than pending.
        status: (account.type === 'oauth' && !account.upstream) ? 'never' : 'not-applicable',
        lastProbedAt: null,
        startedAt: null,
        durationMs: null,
        error: null,
      })),
    },
    warm: warmer?.getStatus() || {
      enabled: false,
      intervalSeconds: config.warmupSeconds || 0,
      running: false,
      accounts: accountManager.accounts.map(account => ({
        name: account.name,
        status: (account.type === 'oauth' && !account.upstream) ? 'never' : 'not-applicable',
        lastWarmedAt: null,
        startedAt: null,
        durationMs: null,
        error: null,
      })),
    },
  });
  hooks.getQuotaExtra = () => ({ warmup: resolveWarmupConfig(config) });

  server = createProxyServer(accountManager, config, hooks, sx, clientUsage, dimensionUsage);
  // Catch bind-time errors (e.g. EADDRINUSE) only. Once the socket is bound we
  // remove this handler so a later runtime 'error' isn't misreported as a
  // listen failure and exit the whole proxy.
  const onListenError = err => handleServerListenError(err, port);
  server.once('error', onListenError);

  server.listen(port, bindHost, () => {
    // Bind succeeded: stop treating errors as listen failures, but keep a
    // benign runtime handler so a later 'error' is logged rather than thrown.
    server.removeListener('error', onListenError);
    server.on('error', err => console.error(`[AgentLB] Server error: ${err.message}`));
    // Announce an egress proxy, especially one inherited from the environment:
    // it changes where every upstream byte goes, and a value nobody typed here
    // should never be in force silently.
    const egressProxy = getUpstreamProxy();
    if (egressProxy.proxy) {
      const via = egressProxy.source.startsWith('env:') ? ` (from ${egressProxy.source.slice(4)})` : '';
      console.log(`[AgentLB] Upstream proxy: ${describeProxy(egressProxy.proxy)}${via}`);
    } else if (egressProxy.source === 'self') {
      // Almost always a shell that ran `eval "$(agentlb env)"` before starting
      // the server. Silently going direct is right; saying nothing is not.
      console.log(`[AgentLB] Upstream proxy: direct — ${describeSelfProxy(egressProxy)}`);
    }
    if (tui) {
      tui.start();
      console.log(`Listening on port ${port} with ${accounts.length} account(s)`);
    } else {
      const sep = '='.repeat(60);
      console.log('');
      console.log(sep);
      console.log('  AgentLB Proxy');
      console.log(sep);
      console.log(`  Bind:          ${bindHost}:${port}${bindHost === '127.0.0.1' ? ' (localhost only)' : ' (reachable off-box — ensure proxy.apiKey is set)'}`);
      console.log(`  Accounts:      ${accounts.length}`);
      console.log(`  Threshold:     ${(threshold * 100).toFixed(0)}%`);
      console.log(`  Upstream:      ${config.upstream || 'https://api.anthropic.com'}`);
      console.log(`  Web Dashboard: http://${bindHost === '0.0.0.0' ? 'localhost' : bindHost}:${port}/dashboard`);
      if (config.proxy?.apiKey) {
        // Masked: this banner lands in journald/log files, which is no place
        // for the credential that unlocks every management endpoint.
        console.log(`  Admin Key:     ${maskSecret(config.proxy.apiKey)} (full value: proxy.apiKey in the config)`);
      }
      console.log('');
      if (accounts.length === 0) {
        console.log('  ⚠️  No accounts configured yet.');
        console.log('  Open the Web Dashboard above to add accounts, or run:');
        console.log('    agentlb import           Import from Claude Code');
        console.log('    agentlb login            OAuth login via browser');
        console.log('    agentlb login --api      Add an API key');
      } else {
        accounts.forEach((a, i) => {
          console.log(`  [${i + 1}] ${a.name} (${a.type})`);
        });
        console.log('');
        console.log('  Run Claude through proxy:  agentlb run');
        console.log('  Show env vars:             agentlb env');
      }
      console.log(sep);
      console.log('');
    }
  });

  // Reflect the active account in the terminal title so a backgrounded/tabbed
  // server is glanceable. Works in both TUI and headless modes.
  const stopTitle = startTerminalTitleUpdater(accountManager);

  // Safety periodic flush: only writes when dirty (0 disk writes when idle);
  // unref so it never keeps the process alive.
  quotaSaveInterval = setInterval(() => {
    stateWriter.flush().catch(() => {});
  }, 60_000);
  quotaSaveInterval.unref?.();

  // Start the opt-in quota probe (no-op when quotaProbeSeconds is 0).
  prober = new Prober(accountManager, {
    intervalMs: (config.quotaProbeSeconds || 0) * 1000,
    profileFn: fetchProfile,
  });
  prober.start();
  // Probe fleet-wide quota once on startup so dashboard displays live balances immediately
  prober.probeAll().catch(() => {});

  // Start the opt-in keep-warm scheduler. Interval mode runs relative to server
  // startup; reset-target modes restore their next occurrence from config.
  warmer = new Warmer(accountManager, {
    intervalMs: (config.warmupSeconds || 0) * 1000,
    schedule: config.warmupSchedule || null,
    port,
    apiKey: config.proxy?.apiKey,
  });
  warmer.start();

  // Background self-update for a backgrounded (headless) server. Skipped under
  // the TUI, where npm's install output would corrupt the display — interactive
  // users update via `agentlb run` (post-session) or `agentlb update`.
  if (!tui) autoUpdate({ config }).catch(() => {});

  // One idempotent shutdown funnel for BOTH modes and BOTH triggers: POSIX
  // signals (SIGINT/SIGTERM) and the TUI's ctrl-c / q keypress (which in raw mode
  // never reaches the OS as a signal). Guards re-entry: a second ctrl-c — an
  // impatient user, or a signal racing the keypress — forces an immediate exit
  // instead of re-running teardown, which would re-arm server.close() and leak a
  // 'close' listener on the server each time (MaxListenersExceededWarning).
  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) process.exit(0); // second ctrl-c: stop waiting, just go
    shuttingDown = true;
    if (server?.__agentLbDrainState) server.__agentLbDrainState.isDraining = true;
    try { tui?.stop(); } catch { /* terminal already restored */ }
    stopTitle();
    if (!tui) console.log('\n[AgentLB] Shutting down...');
    server.healthChecker?.stop();
    prober?.stop();
    warmer?.stop();
    eventLoopMonitor.stop();
    if (quotaSaveInterval) clearInterval(quotaSaveInterval);
    stateWriter.stop();
    await stateWriter.flush({ force: true });
    await server?.flushPendingState?.();
    destroyUpstreamAgents();
    destroyAgyAgent();
    // Don't linger waiting on keep-alive / streaming connections: actively
    // destroy them so server.close() can complete promptly, and hard-exit after a
    // short grace period in case anything still hangs.
    setTimeout(() => process.exit(0), 2000).unref?.();
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// ── import ──────────────────────────────────────────────────

async function importCommand() {
  // First-run entry point: the file has to exist (and the egress proxy be
  // applied) before anything reaches the network. The list is not written back
  // from this copy — upsertOAuthAccount re-reads the file when it saves.
  await loadOrCreateConfigOrExit();

  let name = argValue('--name');
  const jsonStr = argValue('--json');

  let creds;
  if (jsonStr) {
    // Accept raw JSON: --json '{"claudeAiOauth":{"accessToken":"...","refreshToken":"...","expiresAt":...}}'
    // or flat: --json '{"accessToken":"...","refreshToken":"...","expiresAt":...}'
    try {
      const raw = JSON.parse(jsonStr);
      const data = raw.claudeAiOauth || raw;
      if (!data.accessToken) {
        console.error('JSON must contain "accessToken" (directly or under "claudeAiOauth")');
        process.exit(1);
      }
      creds = {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
      };
    } catch (err) {
      console.error(`Failed to parse --json: ${err.message}`);
      process.exit(1);
    }
  } else {
    const fromPath = argValue('--from') || '~/.claude/.credentials.json';
    try {
      creds = await importCredentials(fromPath);
    } catch (err) {
      console.error(`Failed to import from ${fromPath}: ${err.message}`);
      process.exit(1);
    }
  }

  await upsertOAuthAccount(name, creds, 'import');
}

// ── login ───────────────────────────────────────────────────

/**
 * `agentlb login --codex` — browser OAuth against OpenAI, then store the
 * account.
 *
 * Deliberately simpler than the Anthropic path: that one calls the profile
 * endpoint to discover identity, whereas a Codex id_token already carries the
 * email and the ChatGPT account id, so there is nothing further to fetch.
 */
async function loginCodexCommand() {
  // loadOrCreateConfig, not loadConfig: `login` is a first-run entry point and
  // must work before any config file exists. This copy is not what gets
  // written — see the atomicConfigUpdate below.
  await loadOrCreateConfigOrExit();
  let creds;
  try {
    if (args.includes('--device-auth')) {
      creds = await loginCodexDeviceCode();
    } else {
      creds = await loginCodex({ noBrowser: args.includes('--no-browser') });
    }
  } catch (err) {
    console.error(`Codex login failed: ${err.message}`);
    console.error('');
    console.error('Alternative: sign in with the Codex CLI and import that login instead —');
    console.error('  CODEX_HOME=~/.codex-second codex login');
    console.error('  then add: { "name": "...", "type": "oauth", "provider": "codex", "importFrom": "~/.codex-second/auth.json" }');
    process.exit(1);
  }

  // The browser flow above can take minutes, and a running server may have
  // rotated another account's refresh token on disk in the meantime. Writing
  // the copy loaded before the flow would put the dead token back, and that
  // account would fail on its next restart. So the upsert runs against a fresh
  // read of the file, and only this account's row is touched.
  await atomicConfigUpdate(config => {
    const name = argValue('--name') || creds.email
      || `codex-${config.accounts.filter(a => a.provider === 'codex').length + 1}`;

    const account = {
      name,
      type: 'oauth',
      provider: 'codex',
      source: 'login',
      accountId: creds.accountId,
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
    };

    // Identity for a Codex account is its ChatGPT account id; fall back to the
    // display name when upstream did not supply one.
    const idx = config.accounts.findIndex(a => (
      a.provider === 'codex' && (
        (account.accountId && a.accountId === account.accountId) || a.name === account.name
      )
    ));
    if (idx >= 0) {
      const prev = config.accounts[idx];
      config.accounts[idx] = { ...prev, ...account, name: prev.name };
      console.log(`Updated account "${prev.name}"`);
    } else {
      config.accounts.push(account);
      console.log(`Added account "${account.name}"${creds.planType ? ` (${creds.planType})` : ''}`);
    }
  });
  console.log(`Saved to ${getConfigPath()}`);
}

async function loginCommand() {
  if (args.includes('--api')) {
    await loginApiCommand();
    return;
  }
  if (args.includes('--token')) {
    await loginOAuthCommand({ pasteOnly: true });
    return;
  }
  if (args.includes('--oauth')) {
    await loginOAuthCommand();
    return;
  }
  if (args.includes('--codex')) {
    await loginCodexCommand();
    return;
  }

  // Default to OAuth if not a TTY
  if (!process.stdout.isTTY) {
    await loginOAuthCommand();
    return;
  }

  // Interactive menu
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  console.log('Select login method:\n');
  console.log('  1. Claude subscription  (Pro, Max, Team, Enterprise)');
  console.log('  2. Anthropic API key    (Console API billing)');
  console.log('  3. Codex subscription   (ChatGPT Plus, Pro, Team)');
  console.log('  4. Codex device code    (headless / SSH)');
  console.log('');
  const choice = await new Promise(resolve => rl.question('Choice [1]: ', resolve));
  rl.close();

  switch (choice.trim() || '1') {
    case '3': await loginCodexCommand(); break;
    case '4': args.push('--device-auth'); await loginCodexCommand(); break;
    case '1': await loginOAuthCommand(); break;
    case '2': await loginApiCommand(); break;
    default:
      console.error(`Invalid choice: ${choice.trim()}`);
      process.exit(1);
  }
}

async function loginApiCommand() {
  const config = await loadOrCreateConfigOrExit();
  let name = argValue('--name');

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const apiKey = await new Promise(resolve => rl.question('Anthropic API key: ', resolve));
  rl.close();

  if (!apiKey.trim()) {
    console.error('No API key provided');
    process.exit(1);
  }

  if (!name) {
    const n = config.accounts.filter(a => a.name.startsWith('api-')).length + 1;
    name = `api-${n}`;
  }

  config.accounts.push({ name, type: 'apikey', apiKey: apiKey.trim() });
  await saveConfig(config);
  console.log(`Added API key account "${name}"`);
  console.log(`Saved to ${getConfigPath()}`);
}

async function loginOAuthCommand({ pasteOnly = false } = {}) {
  await loadOrCreateConfigOrExit(); // first run: create the file; the save re-reads it
  let name = argValue('--name');

  console.log('Starting OAuth login...');
  let creds;
  try {
    creds = pasteOnly ? await loginOAuthWithPastedCode() : await loginOAuth();
  } catch (err) {
    console.error(`OAuth login failed: ${err.message}`);
    console.error('');
    console.error('Alternatives:');
    console.error('  agentlb import        Import from existing Claude Code credentials');
    console.error('  agentlb login --api   Add an API key instead');
    process.exit(1);
  }

  await upsertOAuthAccount(name, creds, 'login');
}

// ── env ─────────────────────────────────────────────────────

// `agentlb env [--no-mitm]` — print the export lines that point Claude Code
// at the proxy, for `eval "$(agentlb env)"`. Mirrors `agentlb run`'s
// environment (MITM forward-proxy by default; --no-mitm for base-URL only) so a
// tool that spawns claude itself — an agent multiplexer, a CI job, a manual
// shell — gets the same routing without going through `run`. Only the export
// lines go to stdout; all guidance goes to stderr so the output stays eval-safe.
async function envCommand() {
  // Use loadConfig (not loadOrCreateConfig): a query command must never write to
  // stdout — creating a config prints "Created config at …", which would poison
  // `eval "$(agentlb env)"` — nor silently create config as a side effect.
  let config;
  try {
    config = await loadConfig();
  } catch (err) {
    if (err?.code === AGENTLB_INVALID_CONFIG) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
  if (!config) {
    process.stderr.write(`No config found at ${getConfigPath()}. Add an account first: agentlb login\n`);
    process.exit(1);
  }
  const port = config.proxy.port;
  const useMitm = !args.slice(1).includes('--no-mitm');

  let caPath = null;
  // The leaf has to name every host MITM will intercept, or the CONNECT for
  // a second provider fails the handshake instead of being served.
  if (useMitm) ({ caPath } = await ensureCerts(mitmHosts(config)));

  // Same pin as `agentlb run`, so `eval "$(agentlb env)"` and `run` agree.
  const account = (process.env.TC_ACCT || '').trim();
  let lines;
  try {
    lines = buildClaudeEnvLines({
      port, useMitm, caPath, holdSeconds: config.holdSeconds,
      account, proxyApiKey: config.proxy?.apiKey || '',
    });
  } catch (err) {
    // A bad proxy.port. Nothing reaches stdout: the shell is eval'ing it.
    process.stderr.write(`agentlb env: ${err.message} (in ${getConfigPath()})\n`);
    process.exit(1);
  }
  process.stdout.write(`${lines.join('\n')}\n`);

  const mode = useMitm ? 'MITM forward-proxy' : 'base-URL';
  process.stderr.write(`# AgentLB env: ${mode} mode, localhost:${port}\n`);
  if (account) {
    process.stderr.write(`# pinned to account "${account}" (TC_ACCT)\n`);
    // Warn, don't fail: the account list can change before the shell is used,
    // and this command must stay eval-safe.
    if (!(config.accounts || []).some((a, i) => a.name === account || String(i) === account)) {
      process.stderr.write(`# warning: no account named "${account}" in the config — the proxy will refuse this pin\n`);
    }
  }
  process.stderr.write(`# apply to this shell:  eval "$(agentlb env${useMitm ? '' : ' --no-mitm'})"\n`);
  if (!(await isProxyUp(port))) {
    process.stderr.write(`# note: proxy not running on port ${port} — start it with: agentlb server\n`);
  }
  if (config.proxy?.apiKey) {
    process.stderr.write(`# remote (non-loopback) clients must also present the proxy key: ANTHROPIC_API_KEY=<proxy.apiKey> (base-URL), or http://<key>@host:${port} (MITM)\n`);
  }
}

// ── run ─────────────────────────────────────────────────────

async function runCommand() {
  const config = await loadOrCreateConfigOrExit();

  // Args after 'run'. agentlb flags (e.g. --no-mitm) are recognized only
  // before an optional `--` separator; everything after `--` goes verbatim to
  // claude. MITM forward-proxy mode is the default so hardcoded api.anthropic.com
  // endpoints are intercepted too; --no-mitm opts back into base-URL-only routing.
  // --mitm is still accepted (now a no-op) for backward compatibility.
  const rest = args.slice(1);
  const sep = rest.indexOf('--');
  const tcFlags = sep >= 0 ? rest.slice(0, sep) : rest;
  const useMitm = !tcFlags.includes('--no-mitm');
  const autoFallback = tcFlags.includes('--auto-fallback');
  const claudeArgs = sep >= 0
    ? rest.slice(sep + 1)
    : rest.filter(a => a !== '--mitm' && a !== '--no-mitm' && a !== '--auto-fallback');

  // Route through the proxy when it's up. When it's down we refuse by default —
  // silently launching claude directly hides that requests are bypassing the
  // proxy (no rotation, spending the user's own quota). Pass --auto-fallback to
  // opt back into the transparent direct launch (e.g. for a dumb shell alias).
  const port = config.proxy.port;
  const env = { ...process.env };
  // TC_ACCT pins this session to one account, in either mode. It is agentlb's
  // own knob, so it never reaches the child: claude has no use for it, and an
  // account name is not something to leak into a subprocess environment that
  // gets inherited by every tool and MCP server claude spawns.
  const tcAcct = (process.env.TC_ACCT || '').trim();
  delete env.TC_ACCT;
  // Legacy: a caller-supplied ANTHROPIC_BASE_URL of http://<this proxy>/tc-acct/…
  // also pins (shipped in 1.1.10). TC_ACCT is the supported way now — it works in
  // MITM mode too, and keeps the pin out of the API path.
  const pinnedBase = isLocalAccountPin(process.env.ANTHROPIC_BASE_URL, port);
  if (await isProxyUp(port)) {
    if (useMitm) {
      // Route ALL of claude's traffic through us as an HTTPS forward proxy, so
      // even hardcoded api.anthropic.com endpoints (e.g. the design MCP) get the
      // real token injected. claude trusts our MITM leaf via NODE_EXTRA_CA_CERTS.
      const { caPath } = await ensureCerts(mitmHosts(config));
      // The pin rides in the proxy URL's userinfo, which the client forwards as
      // `Proxy-Authorization: Basic <acct>:<key>` on each CONNECT — the only pin
      // channel an HTTPS_PROXY env var can express. The password slot keeps the
      // proxy apiKey, matching the existing `--proxy http://<key>@host:port`
      // form, so auth and pinning coexist in one URL.
      const userinfo = tcAcct
        ? `${encodePinComponent(tcAcct)}:${encodePinComponent(config.proxy?.apiKey || '')}@`
        : '';
      const proxyUrl = `http://${userinfo}127.0.0.1:${port}`;
      env.HTTPS_PROXY = env.HTTP_PROXY = env.https_proxy = env.http_proxy = proxyUrl;
      env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1,::1';
      env.NODE_EXTRA_CA_CERTS = caPath;
      if (tcAcct) console.error(`[AgentLB] Pinned to account "${tcAcct}" (TC_ACCT)`);
      else if (pinnedBase) {
        console.error('[AgentLB] Account pin in ANTHROPIC_BASE_URL ignored: MITM mode does not use a base URL.');
        console.error('[AgentLB] Use TC_ACCT=<account> instead — it pins in both modes.');
      }
      delete env.ANTHROPIC_BASE_URL;
    } else {
      // Only set ANTHROPIC_BASE_URL — Claude Code keeps its own OAuth token
      // which the proxy accepts from localhost. Not setting ANTHROPIC_API_KEY
      // lets Claude Code stay in subscription mode (full model access).
      // TC_ACCT wins; agentlb builds the pinned URL itself rather than making
      // the caller hand-write one. Otherwise an existing /tc-acct/ base URL
      // pointing at this proxy is preserved for configs written against 1.1.10.
      if (tcAcct) {
        env.ANTHROPIC_BASE_URL = `http://localhost:${port}/tc-acct/${encodePinComponent(tcAcct)}`;
        console.error(`[AgentLB] Pinned to account "${tcAcct}" (TC_ACCT)`);
      } else if (!pinnedBase) {
        env.ANTHROPIC_BASE_URL = `http://localhost:${port}`;
      }
    }
  } else if (autoFallback) {
    console.error(`[AgentLB] Proxy not running on port ${port} — launching claude directly (--auto-fallback; start it with: agentlb server)`);
  } else {
    console.error(`[AgentLB] Proxy not running on port ${port}.`);
    console.error('Start it with: agentlb server');
    console.error('Or pass --auto-fallback to launch claude directly (bypassing the proxy) when it is down.');
    process.exit(1);
  }

  // If holdSeconds is set, ensure API_TIMEOUT_MS on the Claude Code side is
  // large enough for the hold to complete. Add 60s padding (one extra poll
  // cycle) so the client doesn't time out while we're still waiting.
  // Claude Code defaults API_TIMEOUT_MS to 600000ms (10 min) when unset, so
  // use that as the baseline to avoid accidentally lowering the timeout.
  const holdMs = (config.holdSeconds || 0) * 1000;
  if (holdMs > 0) {
    const needed = holdMs + 60_000;
    const API_TIMEOUT_DEFAULT_MS = 600_000;
    const current = parseInt(env.API_TIMEOUT_MS || '0', 10) || API_TIMEOUT_DEFAULT_MS;
    if (current < needed) env.API_TIMEOUT_MS = String(needed);
  }

  // Use spawnSync so the Node process blocks entirely — behaves like execvp.
  const result = spawnSync('claude', claudeArgs, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env,
  });

  if (result.error) {
    if (result.error.code === 'ENOENT') {
      console.error('Claude Code not found in PATH. Install it first.');
    } else {
      console.error(`Failed to start claude: ${result.error.message}`);
    }
    process.exit(1);
  }

  // Session over — check for a newer agentlb and (for a global npm install)
  // self-update. Throttled to once/day, so this is a no-op on almost every run;
  // it applies to the NEXT launch, never the session that just ran.
  await autoUpdate({ config }).catch(() => {});

  process.exit(result.status ?? 1);
}

// ── status ──────────────────────────────────────────────────

async function statusCommand() {
  const rest = args.slice(1);
  const json = rest.includes('--json');
  const colorArg = argValue('--color') || rest.find(arg => arg.startsWith('--color='))?.slice('--color='.length);
  const color = colorArg === 'always'
    || (colorArg !== 'never' && process.stdout.isTTY);

  // A connection that is accepted and then never answered is a different
  // failure from a refused one — a stalled or overloaded server rather than a
  // stopped one — and without a deadline this command would just hang on it.
  const configuredTimeout = Number(process.env.AGENT_LB_STATUS_TIMEOUT_MS);
  const timeoutMs = configuredTimeout > 0 ? configuredTimeout : 5_000;

  try {
    assertNoArgvSecret(rest);
    const remoteUrl = parseFlagValue(rest, '--url');
    const config = await loadConfigQuiet();
    const client = await createRemoteClient({
      url: remoteUrl,
      config,
      configPath: getConfigPath(),
      argv: rest,
      json,
      timeoutMs,
    });
    const data = await client.request('GET', '/agent-lb/status', { timeoutMs });
    if (json) {
      writeJson(data);
      return;
    }
    console.log(renderStatus(data, { color }));
  } catch (err) {
    const msg = safeLine(err?.message || String(err), 240);
    const code = err?.code || 'STATUS_ERROR';
    if (json) {
      writeJson({ ok: false, error: msg, code });
    }
    if (err?.code === 'TIMEOUT' || err?.name === 'TimeoutError') {
      writeDiag(`Proxy did not answer status within ${timeoutMs}ms.`);
      writeDiag('The process may be overloaded or its event loop may be stalled.');
      writeDiag(`Check the service log: ${logPath()}`);
      process.exit(1);
    }
    writeDiag(`[AgentLB] status failed: ${msg}`);
    if (err?.code === 'NETWORK_ERROR') {
      writeDiag('Is the server running? Start with: agentlb server');
    }
    process.exit(1);
  }
}

// ── attach ──────────────────────────────────────────────────

// The interactive dashboard against a server that is ALREADY running. A proxy
// installed as a background service has no foreground TUI, so this is the only
// way to watch and steer it live; it renders from polled status and can only do
// what the control plane exposes (switch, reload).
async function attachCommand() {
  const config = await loadOrCreateConfigOrExit();
  const port = config.proxy.port;
  // Reach the server where it actually binds (see serverCommand): a host set in
  // the config or the environment is not reachable as localhost, and reporting
  // "not running" for a server that is plainly up is the worst of the answers.
  // A wildcard bind is not an address to dial, so dial this machine instead.
  const bound = process.env.AGENT_LB_HOST || config.proxy.host || '127.0.0.1';
  const host = (bound === '0.0.0.0' || bound === '::') ? '127.0.0.1' : bound;

  // Checked before connecting: the dashboard needs raw-mode input, and failing
  // on that after a successful poll would be a confusing order to report it in.
  if (!process.stdin.isTTY) {
    console.error('agentlb attach needs a terminal. For a one-shot readout use: agentlb status');
    process.exit(1);
  }

  const control = new RemoteControl({ port, host, apiKey: config.proxy.apiKey });
  let first;
  try {
    first = await control.status(); // fail here, with a usable message, not inside the TUI
  } catch (err) {
    console.error(`Cannot connect to proxy at ${host}:${port}`);
    console.error('Is the server running? Start with: agentlb server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }

  await new Promise(resolve => {
    const session = createAttachSession({ control, config, onQuit: resolve });
    // The status just fetched is the first frame: without it the alt-screen opens
    // on a disconnected, empty dashboard until the first poll lands.
    session.am.applyStatus(first);
    session.start();
  });
}

// ── switch ──────────────────────────────────────────────────

// Manual account switch against a RUNNING server — the headless equivalent of
// pressing 's' in the TUI, which is unreachable when the proxy runs as a
// background service. Nothing is written to the config: like the TUI's switch
// this is a runtime preference that dies with the process, so the server is the
// only place that can answer or apply it.
async function switchCommand() {
  const rest = args.slice(1);
  const json = rest.includes('--json');

  try {
    assertNoArgvSecret(rest);
    const remoteUrl = parseFlagValue(rest, '--url');
    const name = firstPositional(rest, ['--url']);
    const config = await loadConfigQuiet();
    const client = await createRemoteClient({
      url: remoteUrl,
      config,
      configPath: getConfigPath(),
      argv: rest,
      json,
    });

    if (!name) {
      const data = await client.request('GET', '/agent-lb/status');
      if (!data || !Array.isArray(data.accounts)) {
        const msg = `Unexpected reply from ${client.baseUrl} — no account list in it.`;
        if (json) writeJson({ ok: false, error: msg, code: 'INVALID_RESPONSE' });
        writeDiag(msg);
        writeDiag('Something is listening there, but it does not answer like this agentlb version.');
        process.exit(1);
      }
      if (json) {
        writeJson({ ok: true, currentAccount: data.currentAccount ?? null, accounts: data.accounts });
        return;
      }
      if (!data.accounts.length) {
        console.log('No accounts configured.');
        return;
      }
      for (const a of data.accounts) {
        const state = a.disabled ? 'disabled' : (a.status && a.status !== 'active' ? a.status : null);
        console.log(`${a.name === data.currentAccount ? '*' : ' '} ${a.name}${state ? `  (${state})` : ''}`);
      }
      console.log('\nSwitch with: agentlb switch <name>');
      return;
    }

    const data = await client.request('POST', '/agent-lb/switch', { body: { account: name } });
    if (json) {
      writeJson({ ok: true, ...data });
      return;
    }
    console.log(`Switched to "${data.account}"`);
    if (data.eligible === false) {
      writeDiag(`Warning: "${data.account}" is ${data.reason || 'not currently eligible'}, so requests will not route to it until that changes.`);
    }
  } catch (err) {
    const msg = safeLine(err?.message || String(err), 240);
    const code = err?.code || 'SWITCH_ERROR';
    if (json) {
      writeJson({ ok: false, error: msg, code });
    }
    writeDiag(`[AgentLB] switch failed: ${msg}`);
    if (err?.details?.accounts?.length) {
      writeDiag('Known accounts:');
      for (const n of err.details.accounts) writeDiag(`  ${n}`);
    } else if (err?.code === 'NETWORK_ERROR') {
      writeDiag('Is the server running? Start with: agentlb server');
    }
    process.exit(1);
  }
}

// ── accounts ────────────────────────────────────────────────

async function accountsCommand() {
  const rest = args.slice(1);
  const firstSubIdx = firstPositionalIndex(rest, ['--url', '--accounts', '--value', '--family', '--reason']);
  if (firstSubIdx >= 0 && rest[firstSubIdx] === 'bulk') {
    const bulkArgs = [...rest.slice(0, firstSubIdx), ...rest.slice(firstSubIdx + 1)];
    process.exit(await runAccountsBulkCommand(bulkArgs));
  }

  const json = rest.includes('--json');
  const hasUrl = rest.some(a => a === '--url' || a.startsWith('--url='));
  try {
    assertNoArgvSecret(rest);
  } catch (err) {
    const msg = safeLine(err?.message || String(err), 240);
    if (json) writeJson({ ok: false, error: msg, code: err?.code || 'ARGV_SECRET_FORBIDDEN' });
    writeDiag(`[AgentLB] accounts failed: ${msg}`);
    process.exit(1);
  }

  if (hasUrl) {
    try {
      const remoteUrl = parseFlagValue(rest, '--url');
      const config = await loadConfigQuiet();
      const client = await createRemoteClient({
        url: remoteUrl,
        config,
        configPath: getConfigPath(),
        argv: rest,
        json,
      });
      const data = await client.request('GET', '/agent-lb/status');
      const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
      if (json) {
        writeJson({ ok: true, accounts });
        return;
      }
      if (!accounts.length) {
        console.log('No accounts configured.');
        return;
      }
      for (const [i, a] of accounts.entries()) {
        const state = a.disabled ? 'disabled' : (a.status || 'active');
        console.log(`  [${i + 1}] ${a.name} (${a.type || 'unknown'}, ${state})`);
      }
      return;
    } catch (err) {
      const msg = safeLine(err?.message || String(err), 240);
      if (json) writeJson({ ok: false, error: msg, code: err?.code || 'ACCOUNTS_ERROR' });
      writeDiag(`[AgentLB] accounts failed: ${msg}`);
      process.exit(1);
    }
  }

  if (json) {
    try {
      const config = (await loadConfigQuiet()) || { accounts: [] };
      const accounts = (Array.isArray(config.accounts) ? config.accounts : []).map((a, index) => ({
        index: index + 1,
        id: a.id || null,
        name: a.name,
        type: a.type,
        provider: a.provider || 'anthropic',
        priority: a.priority || 0,
        disabled: Boolean(a.disabled),
        source: a.source || null,
        accountUuid: a.accountUuid || null,
        orgUuid: a.orgUuid || null,
        orgName: a.orgName || null,
        hasCredential: Boolean(a.accessToken || a.apiKey || a.importFrom),
        expiresAt: a.expiresAt || null,
      }));
      writeJson({ ok: true, accounts });
      return;
    } catch (err) {
      const msg = safeLine(err?.message || String(err), 240);
      writeJson({ ok: false, error: msg, code: err?.code || 'ACCOUNTS_ERROR' });
      writeDiag(`[AgentLB] accounts failed: ${msg}`);
      process.exit(1);
    }
  }

  const config = await loadOrCreateConfigOrExit();
  const verbose = args.includes('-v') || args.includes('--verbose');

  if (config.accounts.length === 0) {
    console.log('No accounts configured.');
    console.log('Add one with: agentlb import, agentlb login, or agentlb login --api');
    return;
  }

  // Both writes below pair rows by entry id against a fresh read of the file,
  // so a file written before ids existed needs its ids on disk first.
  await persistMintedAccountIds(config);

  // Refresh expired tokens before fetching profiles
  const refreshed = [];
  await Promise.all(config.accounts.map(async (a) => {
    if (a.type !== 'oauth' || !a.refreshToken) return;
    if (!isTokenExpiringSoon(a.expiresAt)) return;
    try {
      const newTokens = await refreshAccessToken(a.refreshToken);
      a.accessToken = newTokens.accessToken;
      a.refreshToken = newTokens.refreshToken;
      a.expiresAt = newTokens.expiresAt;
      refreshed.push(a);
    } catch {
      // refresh failed — fetchProfile will report the specific error
    }
  }));
  // Only the refreshed rows are written, each onto the on-disk row with its id.
  // Saving the whole in-memory list here would put back whatever a running
  // server rotated on disk since the load — a refresh token that is now dead,
  // and an account lost on its next restart.
  if (refreshed.length > 0) {
    await atomicConfigUpdate(disk => {
      for (const a of refreshed) {
        const i = findConfigAccount(disk, a);
        if (i < 0) continue; // no row of its own; any other row would be another account's
        disk.accounts[i].accessToken = a.accessToken;
        disk.accounts[i].refreshToken = a.refreshToken;
        disk.accounts[i].expiresAt = a.expiresAt;
        delete disk.accounts[i].refreshRejected;
      }
    });
  }

  // Fetch profiles in parallel for all OAuth accounts
  const profiles = await Promise.all(
    config.accounts.map(a =>
      a.type === 'oauth' && a.accessToken ? fetchProfile(a.accessToken) : null
    )
  );

  // Backfill account+org identity from profiles, then deduplicate by
  // (accountUuid, org): the same person in a different org is a distinct
  // account, not a duplicate. Keep the last (most recently added) entry.
  const seen = new Map();
  let removed = 0;
  // Which entries changed, by id, so the write below touches only those rows.
  const touchedIds = new Set();
  const removedIds = new Set();
  for (let i = config.accounts.length - 1; i >= 0; i--) {
    const a = config.accounts[i];
    const p = profiles[i];
    if (p && !p.error) {
      if (p.accountUuid && a.accountUuid !== p.accountUuid) { a.accountUuid = p.accountUuid; touchedIds.add(a.id); }
      if (p.orgUuid && a.orgUuid !== p.orgUuid) { a.orgUuid = p.orgUuid; touchedIds.add(a.id); }
      if (p.orgName && a.orgName !== p.orgName) { a.orgName = p.orgName; touchedIds.add(a.id); }
      for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro']) {
        if (p[field] != null && a[field] !== p[field]) { a[field] = p[field]; touchedIds.add(a.id); }
      }
    }
    const uuid = a.accountUuid;
    if (!uuid) continue;
    const key = `${uuid}::${orgKey(a) || ''}`;
    if (seen.has(key)) {
      config.accounts.splice(i, 1);
      profiles.splice(i, 1);
      removed++;
      removedIds.add(a.id);
    } else {
      seen.set(key, i);
    }
  }

  // Name accounts from their email: plain when the person has a single org,
  // "email (Org)" when the same person spans multiple orgs. Names must stay
  // unique — they are the user-facing key for remove/api/selection.
  const orgCount = new Map();
  for (const a of config.accounts) {
    if (a.accountUuid) orgCount.set(a.accountUuid, (orgCount.get(a.accountUuid) || 0) + 1);
  }
  for (const [i, a] of config.accounts.entries()) {
    const p = profiles[i];
    const email = (p && !p.error && p.email) ? p.email : null;
    if (!email) continue;
    const newName = orgCount.get(a.accountUuid) > 1 ? `${email} (${orgLabel(a)})` : email;
    if (a.name !== newName) { a.name = newName; touchedIds.add(a.id); }
  }

  // Same discipline as the token write: drop the duplicates by id and copy the
  // profile fields onto the touched rows only, leaving every other row — and
  // every other field of these rows — as it is on disk.
  if (touchedIds.size > 0 || removedIds.size > 0) {
    const fields = ['name', 'accountUuid', 'orgUuid', 'orgName', 'organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro'];
    await atomicConfigUpdate(disk => {
      disk.accounts = disk.accounts.filter(d => !removedIds.has(d?.id));
      for (const a of config.accounts) {
        if (!touchedIds.has(a.id)) continue;
        const i = findConfigAccount(disk, a);
        if (i < 0) continue;
        for (const f of fields) if (a[f] !== undefined) disk.accounts[i][f] = a[f];
      }
    });
  }
  if (removed > 0) console.log(`Removed ${removed} duplicate account(s)\n`);

  for (const [i, a] of config.accounts.entries()) {
    const p = profiles[i];

    if (a.type === 'apikey') {
      // The status command is often captured in terminal logs and shared in
      // support bundles.  Even a prefix is unnecessary credential material.
      console.log(`  [${i + 1}] ${a.name} (apikey)  key configured`);
      continue;
    }

    // OAuth account
    const hasProfile = p && !p.error;
    const tier = hasProfile ? (p.hasClaudeMax ? 'Max' : p.hasClaudePro ? 'Pro' : 'subscription') : null;
    const status = hasProfile ? `Claude ${tier}` : `unknown (${p?.error || 'no token'})`;
    const src = a.source ? `, ${a.source}` : '';
    console.log(`  [${i + 1}] ${a.name} (${status}${src})`);
    if (hasProfile && p.email && p.email !== a.name) console.log(`       Email: ${p.email}`);
    if (hasProfile && p.orgName) console.log(`       Org:   ${p.orgName}`);
    // The stable pin identity (TC_ACCT), unlike the display name above.
    if (a.accountUuid) console.log(`       ID:    ${a.accountUuid}`);
    if (verbose && a.expiresAt) {
      const remaining = a.expiresAt - Date.now();
      if (remaining <= 0) {
        console.log(`       Token: expired`);
      } else {
        const mins = Math.floor(remaining / 60000);
        const hrs = Math.floor(mins / 60);
        const expiry = hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins}m`;
        console.log(`       Token: expires in ${expiry}`);
      }
    }
  }
}

// ── api ─────────────────────────────────────────────────────

async function apiCommand() {
  const config = await loadOrCreateConfigOrExit();
  const path = args[1];

  if (!path) {
    console.error('Usage: agentlb api <path> [--account NAME] [--method POST] [--data JSON]');
    console.error('Example: agentlb api /api/oauth/claude_cli/roles');
    process.exit(1);
  }

  // Find account to use
  const accountName = argValue('--account');
  const method = (argValue('--method') || 'GET').toUpperCase();
  const data = argValue('--data');

  const accounts = await resolveAccounts(config);
  let account;
  if (accountName) {
    account = resolveAccount(accounts, accountName, argValue('--org'));
    if (!account) { console.error(`Account "${accountName}" not found`); process.exit(1); }
  } else {
    account = accounts.find(a => a.type === 'oauth') || accounts[0];
    if (!account) { console.error('No accounts configured'); process.exit(1); }
  }

  const credential = account.accessToken || account.apiKey;
  const isOAuth = account.type === 'oauth';
  const upstream = config.upstream || 'https://api.anthropic.com';
  const url = path.startsWith('http') ? path : `${upstream}${path}`;

  const headers = isOAuth
    ? { 'Authorization': `Bearer ${credential}` }
    : { 'x-api-key': credential };

  const fetchOpts = { method, headers };
  if (data) {
    headers['Content-Type'] = 'application/json';
    fetchOpts.body = data;
  }

  const res = await fetch(url, fetchOpts);

  // Print response headers to stderr
  console.error(`${res.status} ${res.statusText}`);
  for (const [k, v] of res.headers.entries()) {
    console.error(`  ${k}: ${v}`);
  }
  console.error('');

  // Print body to stdout
  const body = await res.text();
  try {
    console.log(JSON.stringify(JSON.parse(body), null, 2));
  } catch {
    console.log(body);
  }
}

// ── alias ───────────────────────────────────────────────────

function aliasCommand() {
  const shell = argValue('--shell') || undefined;
  if (args.includes('--uninstall')) {
    alias.uninstallAlias({ shell });
  } else if (args.includes('--install')) {
    alias.installAlias({ shell });
  } else {
    alias.printAlias({ shell });
  }
}

// ── service ─────────────────────────────────────────────────

async function serviceCommand() {
  const rawRest = args.slice(1);
  const json = rawRest.includes('--json');
  try {
    assertNoArgvSecret(rawRest);
  } catch (err) {
    const msg = safeLine(err?.message || String(err), 240);
    if (json) writeJson({ ok: false, error: msg, code: err?.code || 'ARGV_SECRET_FORBIDDEN' });
    writeDiag(`[AgentLB] service failed: ${msg}`);
    process.exit(1);
  }

  const rest = rawRest.filter(a => a !== '--json');
  const sub = rest[0] || 'status';
  const kind = serviceKind();
  if (!kind) {
    const msg = `agentlb service: no service integration for ${process.platform}`;
    if (json) writeJson({ ok: false, error: msg, platform: process.platform });
    writeDiag(msg);
    writeDiag('Run the proxy yourself with: agentlb server --headless');
    process.exit(1);
  }
  // Carry an explicit config path into the unit: a service started by launchd or
  // systemd does not inherit the shell's AGENT_LB_CONFIG, so a non-default
  // config would silently be ignored and the service would serve a different
  // (or empty) account list than the CLI does.
  const configPath = process.env.AGENT_LB_CONFIG || null;

  switch (sub) {
    case 'install': {
      const res = await installService({ configPath });
      if (json) {
        writeJson({ ok: Boolean(res.ok), action: 'install', kind, ...res });
        if (!res.ok) {
          writeDiag(`agentlb service install failed: ${res.error}`);
          process.exit(1);
        }
        break;
      }
      if (!res.ok) { console.error(`agentlb service install failed: ${res.error}`); process.exit(1); }
      break;
    }
    case 'uninstall': {
      const res = await uninstallService();
      if (json) {
        writeJson({ ok: Boolean(res.ok), action: 'uninstall', kind, ...res });
        if (!res.ok) {
          writeDiag(`agentlb service uninstall failed: ${res.error}`);
          process.exit(1);
        }
        break;
      }
      if (!res.ok) { console.error(`agentlb service uninstall failed: ${res.error}`); process.exit(1); }
      break;
    }
    case 'print': {
      const unit = renderService({ configPath });
      if (json) {
        writeJson({ ok: true, kind, unit });
      } else {
        process.stdout.write(unit);
      }
      break;
    }
    case 'status': {
      const s = await serviceStatus();
      const logs = kind === 'launchd' ? logPath() : 'journalctl --user --unit agentlb.service';
      if (json) {
        writeJson({ ok: true, kind, ...s, logs });
        break;
      }
      console.log(`Service:   ${s.installed ? s.file : 'not installed'}`);
      console.log(`State:     ${s.running ? `running${s.pid ? ` (pid ${s.pid})` : ''}` : s.detail}`);
      if (kind === 'launchd') console.log(`Logs:      ${logPath()}`);
      else console.log('Logs:      journalctl --user --unit agentlb.service');
      break;
    }
    default: {
      const usage = 'Usage: agentlb service <install|uninstall|status|print>';
      if (json) writeJson({ ok: false, error: usage, code: 'UNKNOWN_SUBCOMMAND' });
      writeDiag(usage);
      process.exit(1);
    }
  }
}

// ── probe ───────────────────────────────────────────────────

async function probeCommand() {
  const config = await loadOrCreateConfigOrExit();
  const arg = args[1];

  if (arg === undefined) {
    const cur = config.quotaProbeSeconds || 0;
    console.log(cur > 0 ? `Quota probe: every ${cur}s` : 'Quota probe: off (passive only)');
    console.log('Set with: agentlb probe <off|seconds>   e.g. agentlb probe 300');
    return;
  }

  let seconds;
  if (arg === 'off' || arg === '0') {
    seconds = 0;
  } else {
    seconds = parseInt(arg, 10);
    if (Number.isNaN(seconds) || seconds < 0) {
      console.error('Usage: agentlb probe <off|seconds>');
      process.exit(1);
    }
    if (seconds > 0 && seconds < 30) {
      console.error('Minimum probe interval is 30s (to avoid hammering the usage endpoint).');
      process.exit(1);
    }
    // Past the ceiling the interval would overflow into a 1 ms probe storm.
    if (seconds > MAX_PROBE_SECONDS) {
      console.error(`Maximum probe interval is ${MAX_PROBE_SECONDS}s (7 days).`);
      process.exit(1);
    }
  }

  config.quotaProbeSeconds = seconds;
  await saveConfig(config);
  console.log(seconds > 0
    ? `Quota probe set to every ${seconds}s (reads /api/oauth/usage; does not spend quota).`
    : 'Quota probe disabled (passive only).');
  await notifyRunningServer(config);
}

// ── warmup ──────────────────────────────────────────────────

async function warmupCommand() {
  const config = await loadOrCreateConfigOrExit();
  const arg = args[1];

  if (arg === undefined) {
    if (config.warmupSchedule) {
      console.log(formatWarmupScheduleConfirmation(config.warmupSchedule));
      return;
    }
    const cur = config.warmupSeconds || 0;
    console.log(cur > 0 ? `Keep-warm: every ${cur}s` : 'Keep-warm: off');
    console.log('Set with: agentlb warmup <off|seconds>');
    console.log('          agentlb warmup reset HH:MM --timezone Area/City');
    console.log('          agentlb warmup rolling HH:MM --timezone Area/City');
    console.log('Note: warming spawns a minimal `claude` per idle account and DOES spend a little quota');
    console.log('(unlike the passive quota probe). It only warms accounts whose 5h window is idle.');
    return;
  }

  if (arg === 'reset' || arg === 'rolling') {
    const resetTime = args[2];
    const timezoneFlag = args.indexOf('--timezone', 3);
    const timezone = timezoneFlag >= 0 ? args[timezoneFlag + 1] : null;
    if (!resetTime || !timezone || args.length !== 5 || timezoneFlag !== 3) {
      console.error(`Usage: agentlb warmup ${arg} HH:MM --timezone Area/City`);
      process.exit(1);
    }
    const schedule = { resetTime, timezone };
    try {
      if (arg === 'rolling') {
        config.warmupSchedule = createRollingWarmupSchedule(schedule);
      } else {
        const resolved = resolveWarmupSchedule(schedule);
        config.warmupSchedule = {
          resetTime: resolved.resetTime,
          timezone: resolved.timezone,
        };
      }
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
    config.warmupSeconds = 0;
    await saveConfig(config);
    console.log(formatWarmupScheduleConfirmation(config.warmupSchedule));
    await notifyRunningServer(config);
    return;
  }

  let seconds;
  if (arg === 'off' || arg === '0') {
    seconds = 0;
  } else {
    seconds = parseInt(arg, 10);
    if (Number.isNaN(seconds) || seconds < 0) {
      console.error('Usage: agentlb warmup <off|seconds>');
      process.exit(1);
    }
    if (seconds > 0 && seconds < 60) {
      console.error('Minimum keep-warm interval is 60s.');
      process.exit(1);
    }
  }

  config.warmupSeconds = seconds;
  delete config.warmupSchedule;
  await saveConfig(config);
  console.log(seconds > 0
    ? `Keep-warm set to every ${seconds}s (spawns a minimal \`claude\` per idle account; spends a little quota).`
    : 'Keep-warm disabled.');
  await notifyRunningServer(config);
}

// ── threshold ───────────────────────────────────────────────

/** The stored form of a percentage: a 0–1 ratio quantised to tenths of a
 *  percent, so a value set here reads back identically on the settings screen
 *  (tui.js quantises the same way). Returns null when the input is not a
 *  percentage this setting accepts. */
function thresholdRatio(text) {
  const pct = Number(text);
  if (!Number.isFinite(pct) || pct < 1 || pct > 100) return null;
  return Math.round(pct * 10) / 1000;
}

/** The threshold table as `{ default, ...buckets }`, whatever shape it is
 *  stored in — a bare number is the default with no bucket overrides. */
function thresholdTable(value) {
  if (value && typeof value === 'object') {
    return { default: DEFAULT_SWITCH_THRESHOLD, ...value };
  }
  return { default: typeof value === 'number' ? value : DEFAULT_SWITCH_THRESHOLD };
}

function printThresholds(value) {
  const table = thresholdTable(value);
  console.log(`Switch threshold: ${formatPercent(table.default)}`);
  for (const [bucket, ratio] of Object.entries(table)) {
    if (bucket !== 'default' && typeof ratio === 'number') {
      console.log(`  ${bucket}: ${formatPercent(ratio)}`);
    }
  }
}

async function thresholdCommand() {
  const rawRest = args.slice(1);
  const json = rawRest.includes('--json');
  try {
    assertNoArgvSecret(rawRest);
  } catch (err) {
    const msg = safeLine(err?.message || String(err), 240);
    if (json) writeJson({ ok: false, error: msg, code: err?.code || 'ARGV_SECRET_FORBIDDEN' });
    writeDiag(`[AgentLB] threshold failed: ${msg}`);
    process.exit(1);
  }

  const rest = rawRest.filter(a => a !== '--json');
  const config = json
    ? ((await loadConfigQuiet()) || createDefaultConfig())
    : await loadOrCreateConfigOrExit();

  if (!rest.length) {
    if (json) {
      writeJson({
        ok: true,
        switchThreshold: config.switchThreshold ?? DEFAULT_SWITCH_THRESHOLD,
        table: thresholdTable(config.switchThreshold),
      });
      return;
    }
    printThresholds(config.switchThreshold);
    console.log('Set with: agentlb threshold <1-100>   e.g. agentlb threshold 90');
    console.log('Per bucket: agentlb threshold unified7d=90   (=default drops it again)');
    return;
  }

  const keyed = rest.filter(arg => arg.includes('='));
  if (keyed.length && keyed.length !== rest.length) {
    if (json) writeJson({ ok: false, error: 'Invalid threshold arguments', code: 'INVALID_ARGUMENT' });
    writeDiag(THRESHOLD_USAGE);
    process.exit(1);
  }

  // One number: the plain form the setting has always had, and it replaces any
  // per-bucket table rather than hiding one behind the number now in effect.
  if (!keyed.length) {
    if (rest.length > 1) {
      if (json) writeJson({ ok: false, error: 'Too many threshold arguments', code: 'INVALID_ARGUMENT' });
      writeDiag(THRESHOLD_USAGE);
      process.exit(1);
    }
    const ratio = thresholdRatio(rest[0]);
    if (ratio === null) {
      if (json) writeJson({ ok: false, error: 'Threshold must be a number between 1 and 100', code: 'INVALID_ARGUMENT' });
      writeDiag(THRESHOLD_USAGE);
      process.exit(1);
    }
    const dropped = Object.keys(thresholdTable(config.switchThreshold)).filter(b => b !== 'default');
    config.switchThreshold = ratio;
    await saveConfig(config);
    await notifyRunningServer(config, { silent: json });
    if (json) {
      writeJson({
        ok: true,
        switchThreshold: config.switchThreshold,
        table: thresholdTable(config.switchThreshold),
        droppedBuckets: dropped,
      });
      return;
    }
    if (dropped.length) {
      console.log(`Dropped the per-bucket thresholds (${dropped.join(', ')}) — one number governs every bucket.`);
    }
    console.log(`Switch threshold set to ${formatPercent(ratio)}.`);
    return;
  }

  const table = thresholdTable(config.switchThreshold);
  for (const pair of keyed) {
    const at = pair.indexOf('=');
    const bucket = pair.slice(0, at);
    const value = pair.slice(at + 1);
    if (bucket !== 'default' && !QUOTA_BUCKETS.includes(bucket)) {
      const msg = `Unknown quota bucket "${bucket}" — expected one of: default, ${QUOTA_BUCKETS.join(', ')}`;
      if (json) writeJson({ ok: false, error: msg, code: 'INVALID_ARGUMENT' });
      writeDiag(msg);
      process.exit(1);
    }
    if (value === 'default') {
      if (bucket === 'default') {
        const msg = 'The default threshold is the fallback — set it to a number instead of dropping it.';
        if (json) writeJson({ ok: false, error: msg, code: 'INVALID_ARGUMENT' });
        writeDiag(msg);
        process.exit(1);
      }
      delete table[bucket];
      continue;
    }
    const ratio = thresholdRatio(value);
    if (ratio === null) {
      if (json) writeJson({ ok: false, error: 'Threshold must be a number between 1 and 100', code: 'INVALID_ARGUMENT' });
      writeDiag(THRESHOLD_USAGE);
      process.exit(1);
    }
    table[bucket] = ratio;
  }

  // Back to the plain form once the last override is gone: an object holding
  // only `default` is the same setting written the long way.
  const overrides = Object.keys(table).filter(b => b !== 'default');
  config.switchThreshold = overrides.length ? table : table.default;
  await saveConfig(config);
  await notifyRunningServer(config, { silent: json });
  if (json) {
    writeJson({
      ok: true,
      switchThreshold: config.switchThreshold,
      table: thresholdTable(config.switchThreshold),
    });
    return;
  }
  printThresholds(config.switchThreshold);
}

// ── distribute ──────────────────────────────────────────────


async function distributeCommand() {
  const rawRest = args.slice(1);
  const json = rawRest.includes('--json');
  try {
    assertNoArgvSecret(rawRest);
  } catch (err) {
    const msg = safeLine(err?.message || String(err), 240);
    if (json) writeJson({ ok: false, error: msg, code: err?.code || 'ARGV_SECRET_FORBIDDEN' });
    writeDiag(`[AgentLB] distribute failed: ${msg}`);
    process.exit(1);
  }

  const rest = rawRest.filter(a => a !== '--json');
  const config = json
    ? ((await loadConfigQuiet()) || createDefaultConfig())
    : await loadOrCreateConfigOrExit();
  const arg = rest[0];
  // The mode, not a boolean: `!!` would report "adaptive" as a plain "on" and,
  // worse, write `true` back over it on the next set.
  const current = distributionMode(config.distributeSessions);

  if (arg === undefined) {
    if (json) {
      writeJson({
        ok: true,
        mode: current,
        value: DISTRIBUTE_MODES[current]?.value ?? config.distributeSessions,
      });
      return;
    }
    console.log(`Session distribution: ${current}`);
    console.log('Set with: agentlb distribute <on|off|adaptive>');
    console.log('On: each session stays on its account for cache reuse, and new sessions spread');
    console.log('across equal-priority accounts by load. Off: quota-driven rotation only.');
    console.log('Adaptive: spread by remaining weekly credit and load rather than evenly, so the');
    console.log('most-spent account is finished off first without being run into its threshold.');
    return;
  }

  let next = null;
  if (['on', 'true', 'yes', '1'].includes(arg)) next = 'even';
  else if (['off', 'false', 'no', '0'].includes(arg)) next = 'off';
  else if (arg === 'adaptive') next = 'adaptive';
  if (!next) {
    if (json) writeJson({ ok: false, error: DISTRIBUTE_USAGE, code: 'INVALID_ARGUMENT' });
    writeDiag(DISTRIBUTE_USAGE);
    process.exit(1);
  }

  // An unchanged setting is not rewritten — the config file is a
  // read-modify-write shared with the running server — but the server is still
  // notified, so a config that already says `on` can be made to take effect.
  if (next !== current) {
    config.distributeSessions = DISTRIBUTE_MODES[next].value;
    await saveConfig(config);
  }
  await notifyRunningServer(config, { silent: json });
  if (json) {
    writeJson({
      ok: true,
      mode: next,
      value: DISTRIBUTE_MODES[next].value,
      changed: next !== current,
    });
    return;
  }
  console.log(DISTRIBUTE_MODES[next].said);
}

// ── update ──────────────────────────────────────────────────

async function updateCommand() {
  const cur = currentVersion();
  console.log(`Current version: ${cur || 'unknown'}`);

  const kind = installKind();
  if (kind === 'git') {
    console.log('This is a git checkout — update it with `git pull`, not npm.');
    return;
  }

  const info = await checkForUpdate({ force: true });
  if (!info) {
    console.error('Could not reach the npm registry to check for updates.');
    process.exitCode = 1;
    return;
  }
  if (!info.updateAvailable) {
    console.log(`Already up to date (latest is ${info.latest}).`);
    return;
  }

  console.log(`Updating ${info.current} → ${info.latest} …`);
  const ok = runUpdate(info.latest);
  if (ok) {
    console.log(`Updated to ${info.latest}. Restart agentlb to use the new version.`);
  } else {
    console.error(`Update failed. Try manually: npm install -g ${PKG_NAME}@latest`);
    process.exitCode = 1;
  }
}

// ── remove ──────────────────────────────────────────────────

/**
 * Resolve a single account from a name-or-email query.
 *
 * An exact display-name match wins. Otherwise match by email (the part before a
 * " (org)" suffix), optionally narrowed by --org. If still ambiguous across
 * orgs, print the candidates and exit so the caller can disambiguate with --org.
 * Returns the matched account, or null if nothing matched.
 */
function resolveAccount(accounts, query, orgFilter) {
  const matches = matchAccounts(accounts, query, orgFilter);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) return null;
  console.error(`"${query}" matches ${matches.length} accounts — disambiguate with --org <name|uuid>:`);
  for (const a of matches) {
    console.error(`  - ${a.name}${a.orgName ? `  (org: ${a.orgName})` : ''}`);
  }
  process.exit(1);
}

async function removeCommand() {
  const config = await loadOrCreateConfigOrExit();
  const name = args[1];

  if (!name) {
    console.error('Usage: agentlb remove <account-name|email> [--org <name|uuid>]');
    process.exit(1);
  }

  const account = resolveAccount(config.accounts, name, argValue('--org'));
  if (!account) {
    console.error(`Account "${name}" not found`);
    process.exit(1);
  }

  config.accounts.splice(config.accounts.indexOf(account), 1);
  await saveConfig(config);
  console.log(`Removed account "${account.name}"`);
}

// ── route ───────────────────────────────────────────────────

function splitList(value) {
  return (value || '').split(',').map(s => s.trim()).filter(Boolean);
}

async function routeCommand() {
  const rest = args.slice(1);
  const hasUrl = rest.some(a => a === '--url' || a.startsWith('--url='));
  const sub = firstPositional(rest, ['--url', '--match', '--accounts', '--bucket', '--color']) || 'list';
  if (sub === 'trace' || sub === 'rules' || hasUrl) {
    process.exit(await runRouteRemote(rest));
  }

  const json = rest.includes('--json');
  try {
    assertNoArgvSecret(rest);
  } catch (err) {
    const msg = safeLine(err?.message || String(err), 240);
    if (json) writeJson({ ok: false, error: msg, code: err?.code || 'ARGV_SECRET_FORBIDDEN' });
    writeDiag(`[AgentLB] route failed: ${msg}`);
    process.exit(1);
  }

  const config = json
    ? ((await loadConfigQuiet()) || createDefaultConfig())
    : await loadOrCreateConfigOrExit();
  config.routes = Array.isArray(config.routes) ? config.routes : [];

  if (sub === 'list') {
    if (json) {
      writeJson({ ok: true, routes: config.routes });
      return;
    }
    if (!config.routes.length) { console.log('No routes configured.'); return; }
    for (const r of config.routes) {
      const match = (Array.isArray(r.match) ? r.match : [r.match]).join(', ');
      const accts = (r.accounts && r.accounts.length) ? r.accounts.join(', ') : '(all accounts)';
      const bucket = r.bucket ? `  bucket=${r.bucket}` : '';
      const color = r.color ? `  color=${r.color}` : '';
      console.log(`${r.name || '(unnamed)'}: ${match} → ${accts}${bucket}${color}`);
    }
    return;
  }

  if (sub === 'add') {
    const subIdx = rest.indexOf(sub);
    const name = firstPositional(rest.slice(subIdx + 1), ['--match', '--accounts', '--bucket', '--color']);
    const match = splitList(argValue('--match'));
    const accounts = splitList(argValue('--accounts'));
    const bucket = argValue('--bucket');
    const color = argValue('--color');
    if (!name || !match.length) {
      if (json) writeJson({ ok: false, error: 'route add requires <name> and --match "<glob>"', code: 'MISSING_ARGUMENT' });
      writeDiag(ROUTE_USAGE);
      process.exit(1);
    }
    if (color && !ROUTE_COLORS.includes(color.toLowerCase())) {
      const msg = `Unknown color "${color}" — expected one of: ${ROUTE_COLORS.join(', ')}`;
      if (json) writeJson({ ok: false, error: msg, code: 'INVALID_ARGUMENT' });
      writeDiag(msg);
      process.exit(1);
    }
    const known = new Set(config.accounts.map(a => a.name));
    for (const a of accounts) {
      if (!known.has(a) && !/^\d+$/.test(a)) writeDiag(`Warning: no account named "${a}" (yet)`);
    }
    const route = { name, match };
    if (accounts.length) route.accounts = accounts;
    if (bucket) route.bucket = bucket;
    if (color) route.color = color.toLowerCase();
    const at = config.routes.findIndex(r => r.name === name);
    const action = at >= 0 ? 'updated' : 'added';
    if (at >= 0) { config.routes[at] = route; }
    else { config.routes.push(route); }
    await saveConfig(config);
    await notifyRunningServer(config, { silent: json });
    if (json) {
      writeJson({ ok: true, action, route, routes: config.routes });
      return;
    }
    console.log(`${action === 'updated' ? 'Updated' : 'Added'} route "${name}"`);
    return;
  }

  if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
    const subIdx = rest.indexOf(sub);
    const name = firstPositional(rest.slice(subIdx + 1));
    const before = config.routes.length;
    config.routes = config.routes.filter(r => r.name !== name);
    if (config.routes.length === before) {
      const msg = `Route "${name}" not found`;
      if (json) writeJson({ ok: false, error: msg, code: 'NOT_FOUND' });
      writeDiag(msg);
      process.exit(1);
    }
    await saveConfig(config);
    await notifyRunningServer(config, { silent: json });
    if (json) {
      writeJson({ ok: true, action: 'removed', name, routes: config.routes });
      return;
    }
    console.log(`Removed route "${name}"`);
    return;
  }

  if (json) writeJson({ ok: false, error: `Unknown route subcommand: ${safeLine(sub, 32)}`, code: 'UNKNOWN_SUBCOMMAND' });
  writeDiag(ROUTE_USAGE);
  process.exit(1);
}

// ── priority ────────────────────────────────────────────────

async function priorityCommand() {
  const config = await loadOrCreateConfigOrExit();
  const name = args[1];

  if (!name) {
    console.error('Usage: agentlb priority <account-name|email> <n> [--org <name|uuid>]');
    console.error('       agentlb priority <account-name|email> --first | --last');
    console.error('Lower priority is preferred for rotation (default 0).');
    process.exit(1);
  }

  const account = resolveAccount(config.accounts, name, argValue('--org'));
  if (!account) {
    console.error(`Account "${name}" not found`);
    process.exit(1);
  }

  const priorities = config.accounts.map(a => a.priority || 0);
  let priority;
  if (args.includes('--first')) {
    priority = Math.min(0, ...priorities) - 1;
  } else if (args.includes('--last')) {
    priority = Math.max(0, ...priorities) + 1;
  } else {
    // Accept the integer in any position (e.g. after --org) — first int-looking token.
    const numTok = args.slice(2).find(t => /^-?\d+$/.test(t));
    priority = numTok != null ? parseInt(numTok, 10) : NaN;
    if (Number.isNaN(priority)) {
      console.error('Provide an integer priority, or --first / --last.');
      process.exit(1);
    }
  }

  account.priority = priority;
  await saveConfig(config);
  console.log(`Set priority of "${account.name}" to ${priority} (lower = preferred)`);
  await notifyRunningServer(config);
}

// ── enable / disable ────────────────────────────────────────

async function setDisabledCommand(disabled) {
  const config = await loadOrCreateConfigOrExit();
  const name = args[1];
  const verb = disabled ? 'disable' : 'enable';

  if (!name) {
    console.error(`Usage: agentlb ${verb} <account-name|email> [--org <name|uuid>]`);
    process.exit(1);
  }

  const account = resolveAccount(config.accounts, name, argValue('--org'));
  if (!account) {
    console.error(`Account "${name}" not found`);
    process.exit(1);
  }

  if (disabled) {
    account.disabled = true;
  } else {
    delete account.disabled;
  }
  await saveConfig(config);
  console.log(`${disabled ? 'Disabled' : 'Enabled'} account "${account.name}"`);
  await notifyRunningServer(config);
}

// ── help ────────────────────────────────────────────────────

function showHelp() {
  console.log(`AgentLB - Multi-account Claude proxy

Usage: agentlb [command] [options]

Commands:
  server              Start the proxy server (default; --headless to skip the TUI)
  headless            Start the proxy server in headless mode (recommended for servers/Docker)
  import              Import credentials from Claude Code
  login               OAuth login via browser
  login --token       OAuth login via copy/paste (no local callback; for headless/remote)
  login --api         Add an API key account
  env [--no-mitm]     Print export lines to point Claude Code at the proxy, for
                      'eval "$(agentlb env)"' (MITM forward-proxy by default;
                      --no-mitm for base-URL only). Handy for agent multiplexers
                      that spawn claude themselves instead of via 'agentlb run'
  run [--no-mitm] [--auto-fallback] [-- args...]
                      Run Claude Code through the proxy (errors if it's down,
                      unless --auto-fallback launches claude directly instead).
                      Routes via an HTTPS forward proxy + local CA by default, so
                      even hardcoded api.anthropic.com endpoints are intercepted;
                      --no-mitm uses base-URL routing only. Set TC_ACCT to pin
                      the session to one account (see Environment below)
  alias               Print a shell alias so plain 'claude' routes via the proxy
                      (--install to write it to your shell rc; --uninstall to remove)
  service <sub>       Run the proxy as a user service that starts at login and
                      restarts on its own: install | uninstall | status | print
                      (LaunchAgent on macOS, systemd --user unit on Linux;
                      'print' writes the unit to stdout without touching anything)
  status [--url URL] [--json]
                      Show rich proxy/account/probe status (live)
                      Use --color=always|never to control ANSI colors
  attach              Open the live dashboard against a running server; s
                      switches account, R reloads config, q leaves it running
  accounts [list|bulk ...]
                      List configured accounts (--json, --url) or run bulk ops:
                      accounts bulk <enable|disable|drain|undrain|reset-cb|probe|priority> --accounts <a,b>
  switch [NAME] [--url URL] [--json]
                      Make the running server prefer one account (as 's' in the
                      TUI does); with no NAME, list accounts and mark the current
  remove <name>       Remove an account (by name or email; --org to disambiguate)
  disable <name>      Temporarily exclude an account from rotation
  enable <name>       Re-enable a disabled account (also clears a stuck error)
  priority <name> <n> Set rotation priority (lower = preferred; --first/--last)
  route [list|add|rm|rules|trace] [--url URL] [--json]
                      Per-model routing and dry-run trace (--model <m>)
                      (add <name> --match "<glob>" [--accounts "<name>"] [--bucket <b>])
  doctor [--url URL] [--skip-upstream] [--json]
                      Run local & remote diagnostics (runtime, config, auth, TLS, service, upstream, AGY)
  logs | tail [--url URL] [--model M] [--account A] [--status S] [--failover-only] [--no-follow] [--json]
                      Stream live filtered inspector logs (NDJSON with --json)
  completions <bash|zsh>
                      Emit static shell completion script for agent-lb / agentlb / claude-lb
  keys <list|create|policy|permissions|rotate|delete> [--url URL] [--json]
                      Manage delegated client API keys, policies, and relay opt-in
  agy <status|accounts|quota|export|enable|disable|pin|clear-quota|clear-health> [--url URL] [--json]
                      Inspect AGY quota/accounts, export refresh_token (export <id|email|name> [--raw] [--out FILE]), and control pins
  drain <status|set|unset|margin> [--url URL] [--json]
                      Inspect or control account draining and pre-quota auto-drain margin
  workstation <status|sync-manifest> [--url URL] [--json]
                      Inspect multi-workstation status and generate safe read-only sync manifests
  mcp [--url URL]     Start a strictly read-only MCP stdio server for AI coding agents
                      (fleet_status, quota_summary, recommend_model, account_health)
  threshold [pct]     Utilization at which rotation leaves an account (1-100);
                      per bucket with 'unified7d=90', and '=default' drops one
  distribute [on|off|adaptive]
                      Spread new sessions across equal-priority accounts, each
                      pinned to its own for cache reuse (off by default);
                      'adaptive' spreads by remaining weekly credit and load
  probe [off|secs]    Opt-in background quota refresh for idle accounts
                      (off by default; reads usage endpoint, spends no quota)
  warmup [off|secs]   Opt-in: keep idle accounts' 5h timers running by sending
                      a minimal claude request to each (spends a little quota)
  warmup reset HH:MM --timezone Area/City
                      Schedule daily warm-up for a target reset in an IANA zone
  warmup rolling HH:MM --timezone Area/City
                      Anchor a continuous five-hour reset cadence in an IANA zone
  api <path>          Call an API endpoint with account credentials
  update              Check npm for a newer agentlb and install it
  version             Print the installed version
  help                Show this help

Options:
  --url URL           Target a remote AgentLB server (HTTPS required for non-loopback hosts)
  --json              Emit pure machine-readable JSON on stdout (diagnostics on stderr);
                      for 'import', accepts inline credentials JSON payload
  --name NAME         Set account name (import/login)
  --org NAME|UUID     Disambiguate when an email spans multiple orgs (remove/priority/api)
  --from PATH         Credentials path (import, default: ~/.claude/.credentials.json;
                      on macOS the default falls back to the Keychain)
  --log-to DIR        Log requests/responses to DIR (server, one file per request)
  --activity-log FILE Append TUI activity lines to FILE (server; works in headless mode too)
  --headless          Run the server without the interactive TUI (for backgrounding)
  --no-mitm           (run) skip the forward proxy; route via ANTHROPIC_BASE_URL only
  --auto-fallback     (run) if the proxy is down, launch claude directly instead
                      of erroring out (bypasses the proxy: no rotation)

Environment:
  AGENT_LB_API_KEY    API key for remote --url control commands (preferred over argv;
                      CLI refuses --api-key/--token in argv; local fallback uses 0600 config)
  TC_ACCT             Pin a session to ONE account, bypassing rotation. Works in
                      both modes. Accepts accountUuid, orgUuid,
                      accountUuid/orgUuid, or a display name/email:
                        TC_ACCT=me@example.com agentlb run
                      Prefer a UUID for anything scripted: display names are
                      rewritten when an email gains a second org. Read by 'run'
                      and 'env', then removed from the environment so it never
                      reaches claude or the tools it spawns. An unknown account
                      is refused rather than silently rotated.
  AGENT_LB_CONFIG   Path to the config file (default below)
  AGENT_LB_DISABLE_AUTOUPDATE=1
                      Skip the background self-update check

The server always accepts both base-URL and proxy/CONNECT clients, so instances
launched with and without --no-mitm can share one server.

A running server re-syncs accounts from config on POST /agent-lb/reload
(local only). add/login/enable/disable/priority trigger it automatically.
POST /agent-lb/switch {"account": "<name>"} makes one account the preferred
one, which is what 'agentlb switch' calls.

Upstream proxy. On a host with no direct route to the internet, set
"upstreamProxy": "http://user:pass@host:3128" (or just "host:3128") and every
outbound connection — request forwarding, OAuth login, token refresh, profile
and usage — is CONNECT-tunneled through it, TLS end to end. HTTPS_PROXY /
ALL_PROXY are honored when the config says nothing, NO_PROXY exempts hosts, and
"upstreamProxy": false ignores the environment entirely. Settable live in the
TUI settings screen. Distinct from "proxy" (the local port Claude Code talks to)
and from sx.org (a specific residential-egress provider with its own policy).

Egress pin (opt-in, off unless configured). Set "egress": { "pin": "auto" } to
hold requests whenever the exit IP is not the pinned one — a VPN that dropped
mid-session otherwise sends the request from an unexpected region, and upstream
answers 403, which Claude Code reports as a dead session and demands a re-login.
"auto" pins whatever address the server sees first; an explicit IP (or a list of
them) pins those. Held requests wait up to holdSeconds (default 120), then get a
503. See config.example.json.

Background update checks default to notify-only (checked once/day; run
agentlb update to install). Opt into automatic global npm installs with
"autoUpdate": "install" in the config or AGENT_LB_AUTOUPDATE=install. Disable
checks with AGENT_LB_DISABLE_AUTOUPDATE=1 or "autoUpdate": false.

Config: ${getConfigPath()}
Crash log: ${getCrashLogPath()} (server; written when the process dies unexpectedly)
`);
}

// ── shared account upsert ────────────────────────────────────

/** Short human label for an account's organization, for disambiguating names. */
function orgLabel(a) {
  return a.orgName || (a.orgUuid ? a.orgUuid.slice(0, 8) : 'org');
}

async function upsertOAuthAccount(name, creds, source = 'unknown') {
  // Fetch profile to auto-name and deduplicate by account+org identity.
  const userNamed = !!name;
  const profile = await fetchProfile(creds.accessToken);
  const profileOk = profile && !profile.error;

  if (!canUpsertOAuthAccount(profile, userNamed)) {
    console.error(`Could not identify OAuth account — ${profile?.error || 'profile unavailable'}`);
    console.error('Retry with valid credentials, or pass --name to add the account without profile detection.');
    process.exit(1);
  }

  if (!profileOk) {
    console.error(`Warning: importing named account without profile detection — ${profile?.error || 'profile unavailable'}`);
  }
  if (!name && profile?.email) {
    name = profile.email;
    const tier = profile.hasClaudeMax ? 'Max' : profile.hasClaudePro ? 'Pro' : null;
    if (tier) console.log(`Detected Claude ${tier} account: ${profile.email}`);
  }
  // The login or import that produced `creds` ran between the caller's config
  // load and this save — a browser flow can take minutes — and a running server
  // may have rotated another account's refresh token on disk meanwhile. Saving
  // a copy loaded before that would put the dead token back, and the account
  // would fail on its next restart. So the whole upsert runs against a fresh
  // read of the file: only this account's row (and, in the multi-org case, the
  // display name of its namesakes) changes; every other row stays as it is on
  // disk.
  const config = await atomicConfigUpdate(config => {
    if (!name) {
      const n = config.accounts.filter(a => a.name.startsWith('account-')).length + 1;
      name = `account-${n}`;
    }

    const account = {
      name,
      type: 'oauth',
      source,
      ...oauthIdentityFields(profile),
      organizationType: profile?.organizationType || null,
      rateLimitTier: profile?.rateLimitTier || creds.rateLimitTier || null,
      seatTier: profile?.seatTier || null,
      hasClaudeMax: profile?.hasClaudeMax ?? null,
      hasClaudePro: profile?.hasClaudePro ?? null,
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
    };

    // Deduplicate by account+org identity (same email in a different org is a
    // distinct account), then by name — but only where the name is not standing in
    // for a different account+org, which is exactly the multi-org case below.
    const idx = findUpsertTarget(config.accounts, account);

    if (idx >= 0) {
      // Same account+org: refresh credentials and org info, but keep the existing
      // display name, entry id, and any disk-only fields (e.g. importFrom).
      const prev = config.accounts[idx];
      config.accounts[idx] = updateAccountEntry(prev, account);
      console.log(`Updated account "${prev.name}"`);
    } else {
      // New org for this person: if another entry shares the accountUuid, the bare
      // email name would collide — disambiguate both with " (org)".
      if (!userNamed && account.accountUuid) {
        const collisions = config.accounts.filter(
          a => a.accountUuid === account.accountUuid && !sameIdentity(a, account)
        );
        if (collisions.length > 0) {
          for (const c of collisions) {
            if (!c.name.includes(' (')) c.name = `${c.name} (${orgLabel(c)})`;
          }
          account.name = `${name} (${orgLabel(account)})`;
        }
      }
      config.accounts.push(account);
      console.log(`Added account "${account.name}"`);
    }
  });
  console.log(`Saved to ${getConfigPath()}`);
  await notifyRunningServer(config);
}

// ── config sync helpers ─────────────────────────────────────

/**
 * Find the config entry a running account came from, by entry id only; -1 when
 * no row carries its id.
 *
 * There is deliberately no identity fallback (mirroring syncRefreshedTokens).
 * sameIdentity is not one-to-one: it compares organization only when BOTH
 * records carry one and falls back to the name otherwise, so for one person
 * holding accounts in two organizations — the case the identity module exists
 * for — both rows match and the first one wins. Resolving a token write that way
 * records one account's refresh-token family against another account's row
 * (#203), and on a fleet holding other people's accounts that is a credential
 * crossing. A -1 means the write is skipped: an account the file no longer
 * describes has no row of its own, and any row picked for it would be another
 * account's.
 *
 * The id is exact and survives the refresh that rewrites the credential. A file
 * written before the field existed gets its ids persisted at startup
 * (persistMintedAccountIds), so the in-memory ids are the on-disk ids.
 */
function findConfigAccount(diskConfig, account) {
  if (!account?.id) return -1;
  return diskConfig.accounts.findIndex(a => a?.id === account.id);
}

/**
 * Persist the entry ids loadConfig just minted, if the file did not carry them.
 *
 * Every later token write pairs its row by id and re-reads the file to do it. A
 * config written before the field existed has ids in memory only, and the
 * re-read would mint a second, different set — nothing would pair until the
 * next start, and refreshed tokens would never reach disk. One save up front
 * makes the in-memory ids the on-disk ids. A file that already carries a
 * complete, unique set is left alone.
 */
async function persistMintedAccountIds(config) {
  let raw;
  try {
    raw = JSON.parse(await readFile(getConfigPath(), 'utf-8'));
  } catch {
    return; // nothing on disk to reconcile with (or unreadable — the next save will tell)
  }
  const ids = (Array.isArray(raw?.accounts) ? raw.accounts : []).map(a => a?.id);
  const complete = ids.every(id => typeof id === 'string' && id !== '') && new Set(ids).size === ids.length;
  if (!complete) await saveConfig(config);
}

// ── helpers ─────────────────────────────────────────────────

// Is `url` a /tc-acct/<name> account pin aimed at OUR proxy? Parsed rather than
// prefix-matched so every local spelling counts (localhost, 127.0.0.1, [::1]),
// while a pin URL for a different host/port is not ours to honour.
function isLocalAccountPin(url, port) {
  if (!url) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  // An omitted port means the scheme default, which still matches a proxy that
  // happens to run on 80/443.
  const urlPort = u.port || (u.protocol === 'https:' ? '443' : '80');
  return isLocal && urlPort === String(port) && u.pathname.startsWith('/tc-acct/');
}

function argValue(flag) {
  const i = args.indexOf(flag);
  return (i >= 0 && args[i + 1]) ? args[i + 1] : null;
}

function firstPositionalIndex(argv, valueFlags = []) {
  const vset = new Set(valueFlags);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (typeof a !== 'string') continue;
    if (a.startsWith('--')) {
      if (!a.includes('=') && vset.has(a)) i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    return i;
  }
  return -1;
}

function firstPositional(argv, valueFlags = []) {
  const idx = firstPositionalIndex(argv, valueFlags);
  return idx >= 0 ? argv[idx] : null;
}

async function loadConfigQuiet() {
  try {
    return (await loadConfig({ applyProxy: false })) || null;
  } catch (err) {
    if (
      err?.code === AGENTLB_INVALID_CONFIG ||
      err?.code === 'AGENTLB_CONFIG_DECRYPT_ERROR' ||
      err?.code === 'AGENTLB_CONFIG_KEY_ERROR'
    ) {
      throw err;
    }
    return null;
  }
}

// Keep the terminal title in sync with the active account (e.g. "agentlb 2/4
// work") so a backgrounded or tabbed `agentlb server` is glanceable. TTY-only
// — never emit escapes into a pipe, a `--log-to` redirect, or a systemd journal;
// opt out entirely with AGENT_LB_NO_TITLE. Polls (rather than hooking every
// currentIndex mutation) and writes only when the title actually changes.
// Returns an idempotent stop() that restores the shell's previous title.
function startTerminalTitleUpdater(accountManager) {
  const out = process.stdout;
  if (!out.isTTY || process.env.AGENT_LB_NO_TITLE) return () => {};

  let last = null;
  const render = () => {
    const total = accountManager.accounts.length;
    const index = Math.min(accountManager.currentIndex || 0, Math.max(0, total - 1));
    const name = accountManager.accounts[index]?.name || null;
    const title = formatTerminalTitle({ index, total, name });
    if (title !== last) { last = title; out.write(titleSequence(title)); }
  };

  out.write(TITLE_STACK_PUSH); // save whatever title the shell had
  render();
  const timer = setInterval(render, 2000);
  timer.unref?.();

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try { out.write(TITLE_STACK_POP); } catch { /* terminal gone */ }
  };
  process.on('exit', stop); // backstop for exits that bypass shutdown()
  return stop;
}

// Best-effort: tell a running server (if any) to re-sync accounts from config so
// CLI changes take effect without a restart. A closed local port refuses the
// connection immediately, so this is a no-op (and near-instant) when nothing is
// running. Reload picks up new accounts, credential, priority, and enable/disable
// changes; account removals still need a restart.
async function notifyRunningServer(config, { silent = false } = {}) {
  const port = config?.proxy?.port;
  if (!port) return;
  try {
    const res = await fetch(`http://localhost:${port}/agent-lb/reload`, {
      method: 'POST',
      headers: { 'x-api-key': config.proxy?.apiKey || '' },
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (!silent) {
        console.log(`Reloaded running server${data.added ? ` (+${data.added} new account)` : ''}.`);
      }
    }
  } catch { /* no server running — nothing to notify */ }
}

// Quick liveness probe: is something listening on the local proxy port?
// A successful TCP connect is enough (the proxy is local). Times out fast so a
// down proxy doesn't add noticeable latency to `claude` launches via the alias.
function isProxyUp(port, timeout = 600) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = up => { socket.destroy(); resolve(up); };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => resolve(false));
  });
}

function handleServerListenError(err, port) {
  if (err.code === 'EADDRINUSE') {
    console.error(`[AgentLB] Port ${port} is already in use.`);
    console.error('Another AgentLB proxy may already be running.');
    console.error('Check the existing server with: agentlb status');
    console.error(`Find the listener with: lsof -nP -iTCP:${port} -sTCP:LISTEN`);
  } else if (err.code === 'EACCES') {
    console.error(`[AgentLB] Permission denied while listening on port ${port}.`);
    console.error('Choose a non-privileged port in the AgentLB config.');
  } else {
    console.error(`[AgentLB] Failed to listen on port ${port}: ${err.message}`);
  }
  process.exit(1);
}

// ── mcp (MCP-32-03 read-only stdio server) ──────────────────

async function mcpCommand(subArgs = []) {
  try {
    assertNoArgvSecret(subArgs);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }

  let rawUrl = null;
  try {
    rawUrl = parseFlagValue(subArgs, '--url');
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }

  let localCfg = null;
  try {
    localCfg = await loadConfig({ applyProxy: false });
  } catch {
    localCfg = null;
  }

  let baseUrl;
  const envKey = process.env.AGENT_LB_API_KEY || process.env.AGENTLB_API_KEY || null;
  let apiKey = envKey;

  if (rawUrl) {
    try {
      baseUrl = normalizeRemoteUrl(rawUrl);
      const parsedBase = new URL(baseUrl);
      const isLoopback = parsedBase.hostname === '127.0.0.1' || parsedBase.hostname === '::1' || parsedBase.hostname === '[::1]' || parsedBase.hostname === 'localhost';
      if (!apiKey && isLoopback) {
        apiKey = localCfg?.proxy?.apiKey || null;
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }
  } else {
    const port = parseEnvPort(process.env) ?? localCfg?.proxy?.port ?? 3456;
    baseUrl = `http://127.0.0.1:${port}`;
    if (!apiKey) {
      apiKey = localCfg?.proxy?.apiKey || null;
    }
  }

  if (apiKey && /[\r\n]/.test(apiKey)) {
    console.error('Invalid AGENT_LB_API_KEY: CR/LF control characters are not permitted');
    process.exit(2);
  }

  const handler = createRemoteMcpHandler({ baseUrl, apiKey });
  const srv = startMcpStdioServer({
    input: process.stdin,
    output: process.stdout,
    handler,
  });
  await srv.done;
}
