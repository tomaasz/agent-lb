import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadConfig, getConfigPath } from '../config.js';
import { safeLine } from '../safe-text.js';
import {
  CliClientError,
  assertNoArgvSecret,
  createRemoteClient,
  parseFlagValue,
  writeDiag,
  writeJson,
} from './remote-client.js';

const BULK_ACTIONS = new Set([
  'enable',
  'disable',
  'drain',
  'undrain',
  'reset-cb',
  'probe',
  'priority',
]);

const AGY_QUOTA_SECTIONS = [
  { prefix: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
  { prefix: 'gemini-4-argon', label: 'Gemini 4 Argon' },
  { prefix: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
  { prefix: 'claude-sonnet', label: 'Claude Sonnet' },
  { prefix: 'claude-opus', label: 'Claude Opus' },
];

const VALUE_FLAG_SET = new Set([
  '--url',
  '--model',
  '--match',
  '--name',
  '--bucket',
  '--color',
  '--provider',
  '--client',
  '--session',
  '--advisor',
  '--exclude',
  '--max-rpm',
  '--max-concurrent',
  '--max-daily',
  '--max-monthly',
  '--allowed-models',
  '--allowed-providers',
  '--account-pool',
  '--preferred',
  '--fallback-mode',
  '--expires',
  '--accounts',
  '--value',
  '--family',
  '--reason',
  '--names',
  '--origin',
  '--out',
]);

function extractPositionals(argv) {
  const pos = [];
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i]);
    if (arg === '--allow-credential-relay') {
      const next = list[i + 1];
      if (next === 'true' || next === 'false') i += 1;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq < 0 && VALUE_FLAG_SET.has(arg)) i += 1;
      continue;
    }
    pos.push(arg);
  }
  return pos;
}

function splitCsv(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseOptionalIntOrNone(raw, flag, { min = 1 } = {}) {
  if (raw === null) return undefined;
  if (raw.toLowerCase() === 'none') return null;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < min) {
    throw new CliClientError(`${flag} must be an integer >= ${min} or "none"`, {
      code: 'INVALID_FLAG_VALUE',
    });
  }
  return num;
}

function parseOptionalListOrNone(raw) {
  if (raw === null) return undefined;
  if (raw.toLowerCase() === 'none') return null;
  const items = splitCsv(raw);
  if (items.length === 0) {
    throw new CliClientError('List value cannot be empty (use "none" to clear)', {
      code: 'INVALID_FLAG_VALUE',
    });
  }
  return items;
}

function buildRoutingPolicyPatch(argv, { allowNone = false } = {}) {
  const poolRaw = parseFlagValue(argv, '--account-pool');
  const prefRaw = parseFlagValue(argv, '--preferred');
  const modeRaw = parseFlagValue(argv, '--fallback-mode');
  if (poolRaw === null && prefRaw === null && modeRaw === null) return undefined;

  const rp = {};
  if (poolRaw !== null) {
    if (allowNone && poolRaw.toLowerCase() === 'none') {
      // Cleared below if no other routingPolicy keys remain
    } else {
      const list = splitCsv(poolRaw);
      if (!list.length) {
        throw new CliClientError('--account-pool must be a comma-separated list', {
          code: 'INVALID_FLAG_VALUE',
        });
      }
      rp.accountPool = list;
    }
  }
  if (prefRaw !== null) {
    if (allowNone && prefRaw.toLowerCase() === 'none') {
      // Cleared below if no other routingPolicy keys remain
    } else {
      const list = splitCsv(prefRaw);
      if (!list.length) {
        throw new CliClientError('--preferred must be a comma-separated list', {
          code: 'INVALID_FLAG_VALUE',
        });
      }
      rp.preferredAccounts = list;
    }
  }
  if (modeRaw !== null) {
    const lower = modeRaw.toLowerCase();
    if (allowNone && lower === 'none') {
      // Cleared below if no other routingPolicy keys remain
    } else if (lower === 'explicit' || lower === 'auto') {
      rp.fallbackPolicy = { mode: lower };
    } else {
      throw new CliClientError('--fallback-mode must be "explicit", "auto", or "none"', {
        code: 'INVALID_FLAG_VALUE',
      });
    }
  }

  return Object.keys(rp).length > 0 ? rp : null;
}

async function resolveClient(argv, deps, json) {
  if (deps.client) return deps.client;
  const io = deps.io || process;
  const url = parseFlagValue(argv, '--url');
  let cfg = null;
  try {
    const loader = deps.configLoader || (() => loadConfig({ applyProxy: false }));
    cfg = await loader();
  } catch {
    cfg = {};
  }
  return createRemoteClient({
    url,
    config: cfg,
    configPath: deps.configPath ?? getConfigPath(),
    env: deps.env || process.env,
    argv,
    fetchImpl: deps.fetchImpl || globalThis.fetch,
    promptFn: deps.promptFn || null,
    isTTY: deps.isTTY,
    json,
    io,
    statFn: deps.statFn,
  });
}

async function executeControlCommand(argv, deps, label, fn) {
  const io = deps.io || process;
  const json = Array.isArray(argv) && argv.includes('--json');
  try {
    assertNoArgvSecret(argv);
    const client = await resolveClient(argv, deps, json);
    const result = await fn({ client, json, io, positionals: extractPositionals(argv) });
    if (json) {
      writeJson(result.payload, io);
    } else if (typeof result.text === 'string' && result.text.length > 0) {
      io.stdout.write(result.text.endsWith('\n') ? result.text : `${result.text}\n`);
    }
    return 0;
  } catch (err) {
    const message = safeLine(err?.message || String(err), 240);
    const code = err?.code || 'CONTROL_ERROR';
    if (json) {
      writeJson({ ok: false, error: message, code }, io);
    }
    writeDiag(`[AgentLB] ${label} failed: ${message}`, io);
    return 1;
  }
}

function normalizeRouteMatchList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s || '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [raw.trim()];
  }
  return [];
}

function deriveRouteName(pattern) {
  const cleaned = String(pattern || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'route';
}

function formatRouteRules(data) {
  const routes = Array.isArray(data?.routes) ? data.routes : [];
  const lines = [`Routes (${routes.length}):`];
  if (routes.length === 0) {
    lines.push('  (none)');
  } else {
    for (const r of routes) {
      const namePrefix = r?.name ? `${safeLine(r.name, 48)}: ` : '';
      const patterns = normalizeRouteMatchList(r?.match ?? r?.pattern);
      const patternText = patterns.length > 0
        ? patterns.map((p) => safeLine(p, 64)).join(', ')
        : '*';
      const acctList = Array.isArray(r?.accounts)
        ? r.accounts.map((a) => safeLine(a, 48)).filter(Boolean)
        : [];
      const target = acctList.length > 0
        ? acctList.join(', ')
        : safeLine(r?.account || r?.provider || '(all accounts)', 64);
      lines.push(`  ${namePrefix}${patternText} -> ${target}`);
    }
  }
  if (data?.fallbackPolicy?.mode) {
    lines.push(`Fallback policy: ${safeLine(data.fallbackPolicy.mode, 32)}`);
  }
  const blocked = Array.isArray(data?.blockedModels) ? data.blockedModels : [];
  if (blocked.length > 0) {
    lines.push(`Blocked models: ${blocked.map((m) => safeLine(m, 48)).join(', ')}`);
  }
  return lines.join('\n');
}

function formatRouteTrace(data) {
  const selected = data?.selected?.name || data?.selected?.account || data?.selectedAccount || data?.account || 'none';
  const reason = data?.reason || data?.routingReason || 'n/a';
  const lines = [
    `Route trace: selected=${safeLine(selected, 64)}  reason=${safeLine(reason, 64)}`,
  ];
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  for (const c of candidates) {
    const name = safeLine(c?.name || c?.account || '-', 48);
    const status = safeLine(c?.status || (c?.eligible ? 'eligible' : 'skipped'), 32);
    const skipReason = c?.unavailableReason || c?.reason;
    const detail = skipReason ? ` (${safeLine(skipReason, 80)})` : '';
    lines.push(`  - ${name}: ${status}${detail}`);
  }
  return lines.join('\n');
}

/** Remote `agent-lb route` controller (`trace`, `rules`, `list`, `add`, `rm`). */
export async function runRouteRemote(argv = [], deps = {}) {
  return executeControlCommand(argv, deps, 'route', async ({ client, positionals }) => {
    const sub = String(positionals[0] || 'list').toLowerCase();

    if (sub === 'trace') {
      const model = parseFlagValue(argv, '--model');
      if (!model) {
        throw new CliClientError('route trace requires --model <model>', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const body = { model };
      const provider = parseFlagValue(argv, '--provider');
      const clientName = parseFlagValue(argv, '--client');
      const sessionId = parseFlagValue(argv, '--session');
      const advisorModel = parseFlagValue(argv, '--advisor');
      const excludeRaw = parseFlagValue(argv, '--exclude');
      if (provider) body.provider = provider;
      if (clientName) body.client = clientName;
      if (sessionId) body.sessionId = sessionId;
      if (advisorModel) body.advisorModel = advisorModel;
      if (excludeRaw) body.exclude = splitCsv(excludeRaw);

      const payload = await client.request('POST', '/api/routing/trace', { body });
      return { payload, text: formatRouteTrace(payload) };
    }

    if (sub === 'rules' || sub === 'list') {
      const payload = await client.request('GET', '/api/routing/rules');
      return { payload, text: formatRouteRules(payload) };
    }

    if (sub === 'add') {
      const matchFlag = parseFlagValue(argv, '--match');
      const accountsFlag = parseFlagValue(argv, '--accounts');
      const explicitName = parseFlagValue(argv, '--name');
      const bucket = parseFlagValue(argv, '--bucket');
      const color = parseFlagValue(argv, '--color');

      let name;
      let match;
      let accounts;
      if (matchFlag !== null) {
        name = (positionals[1] || explicitName || '').trim();
        match = splitCsv(matchFlag);
        accounts = accountsFlag !== null ? splitCsv(accountsFlag) : [];
        if (!name || match.length === 0) {
          throw new CliClientError(
            'Usage: agent-lb route add <name> --match "<glob>[,...]" [--accounts "<acct>[,...]"] [--url URL]',
            { code: 'MISSING_ARGUMENT' },
          );
        }
      } else {
        const pattern = positionals[1];
        const account = positionals[2];
        if (!pattern || !account) {
          throw new CliClientError(
            'Usage: agent-lb route add <name> --match "<glob>" [--accounts "<acct>"] | agent-lb route add <pattern> <account> [--name <name>] [--url URL]',
            { code: 'MISSING_ARGUMENT' },
          );
        }
        name = (explicitName || deriveRouteName(pattern)).trim();
        match = splitCsv(pattern);
        accounts = splitCsv(account);
      }

      const entry = { name, match };
      if (accounts.length > 0) entry.accounts = accounts;
      if (bucket) entry.bucket = bucket;
      if (color) entry.color = color.toLowerCase();

      const current = await client.request('GET', '/api/routing/rules');
      const routes = Array.isArray(current?.routes) ? [...current.routes] : [];
      const nextRoutes = routes.filter((r) => r?.name !== entry.name);
      nextRoutes.push(entry);
      const payload = await client.request('POST', '/api/routing/rules', {
        body: { routes: nextRoutes },
      });
      const targetLabel = accounts.length > 0 ? accounts.join(', ') : '(all accounts)';
      return {
        payload,
        text: `Route added: ${safeLine(entry.name, 48)} (${safeLine(match.join(', '), 64)}) -> ${safeLine(targetLabel, 64)}`,
      };
    }

    if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
      const target = positionals[1];
      if (!target) {
        throw new CliClientError('Usage: agent-lb route rm <name-or-pattern> [--url URL]', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const current = await client.request('GET', '/api/routing/rules');
      const routes = Array.isArray(current?.routes) ? current.routes : [];
      const nextRoutes = routes.filter((r) => {
        if (r?.name === target) return false;
        const patterns = normalizeRouteMatchList(r?.match ?? r?.pattern);
        return !patterns.includes(target);
      });
      const payload = await client.request('POST', '/api/routing/rules', {
        body: { routes: nextRoutes },
      });
      return { payload, text: `Route removed: ${safeLine(target, 64)}` };
    }

    throw new CliClientError(`Unknown route subcommand: ${safeLine(sub, 32)}`, {
      code: 'UNKNOWN_SUBCOMMAND',
    });
  });
}

function formatKeysList(data) {
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  const lines = [`Client keys (${keys.length}):`];
  if (keys.length === 0) {
    lines.push('  (none)');
    return lines.join('\n');
  }
  for (const k of keys) {
    const name = safeLine(k?.name || '-', 32);
    const masked = safeLine(k?.maskedKey || k?.key || '***', 32);
    const relay = k?.allowCredentialRelay === true ? 'relay:yes' : 'relay:no';
    const rpm = k?.maxRpm != null ? `rpm:${k.maxRpm}` : 'rpm:unlim';
    const conc = k?.maxConcurrentStreams != null ? `conc:${k.maxConcurrentStreams}` : 'conc:unlim';
    const exp = k?.expiresAt ? `exp:${safeLine(k.expiresAt, 32)}` : 'exp:never';
    lines.push(`  ${name}  ${masked}  ${relay}  ${rpm}  ${conc}  ${exp}`);
  }
  return lines.join('\n');
}

function parseRelayOptInForCreate(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--allow-credential-relay') {
      const next = argv[i + 1];
      if (next === 'false') return false;
      return true;
    }
    if (arg === '--allow-credential-relay=true') return true;
    if (arg === '--allow-credential-relay=false') return false;
  }
  return false;
}

/** Remote `agent-lb keys` controller (`list`, `create`, `policy`, `permissions`, `rotate`, `delete`). */
export async function runKeysCommand(argv = [], deps = {}) {
  return executeControlCommand(argv, deps, 'keys', async ({ client, positionals }) => {
    const sub = String(positionals[0] || 'list').toLowerCase();

    if (sub === 'list') {
      const payload = await client.request('GET', '/api/keys');
      return { payload, text: formatKeysList(payload) };
    }

    if (sub === 'create') {
      const name = positionals[1];
      if (!name) {
        throw new CliClientError('Usage: agent-lb keys create <name> [options]', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const body = {
        name,
        allowCredentialRelay: parseRelayOptInForCreate(argv),
      };
      const maxRpm = parseOptionalIntOrNone(parseFlagValue(argv, '--max-rpm'), '--max-rpm');
      const maxConc = parseOptionalIntOrNone(
        parseFlagValue(argv, '--max-concurrent'),
        '--max-concurrent',
      );
      const maxDaily = parseOptionalIntOrNone(parseFlagValue(argv, '--max-daily'), '--max-daily');
      const maxMonthly = parseOptionalIntOrNone(
        parseFlagValue(argv, '--max-monthly'),
        '--max-monthly',
      );
      const allowedModels = parseOptionalListOrNone(parseFlagValue(argv, '--allowed-models'));
      const allowedProviders = parseOptionalListOrNone(parseFlagValue(argv, '--allowed-providers'));
      const expiresAt = parseFlagValue(argv, '--expires');
      const routingPolicy = buildRoutingPolicyPatch(argv, { allowNone: false });

      if (maxRpm != null) body.maxRpm = maxRpm;
      if (maxConc != null) body.maxConcurrentStreams = maxConc;
      if (maxDaily != null) body.maxDailyTokens = maxDaily;
      if (maxMonthly != null) body.maxMonthlyTokens = maxMonthly;
      if (allowedModels != null) body.allowedModels = allowedModels;
      if (allowedProviders != null) body.allowedProviders = allowedProviders;
      if (expiresAt != null) body.expiresAt = expiresAt;
      if (routingPolicy !== undefined) body.routingPolicy = routingPolicy;

      const payload = await client.request('POST', '/api/keys/create', { body });
      return {
        payload,
        text: `Created key "${safeLine(name, 64)}" (allowCredentialRelay=${body.allowCredentialRelay})`,
      };
    }

    if (sub === 'policy') {
      const name = positionals[1];
      if (!name) {
        throw new CliClientError('Usage: agent-lb keys policy <name> [policy flags]', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const body = { name };
      const maxRpm = parseOptionalIntOrNone(parseFlagValue(argv, '--max-rpm'), '--max-rpm');
      const maxConc = parseOptionalIntOrNone(
        parseFlagValue(argv, '--max-concurrent'),
        '--max-concurrent',
      );
      const maxDaily = parseOptionalIntOrNone(parseFlagValue(argv, '--max-daily'), '--max-daily');
      const maxMonthly = parseOptionalIntOrNone(
        parseFlagValue(argv, '--max-monthly'),
        '--max-monthly',
      );
      const allowedModels = parseOptionalListOrNone(parseFlagValue(argv, '--allowed-models'));
      const allowedProviders = parseOptionalListOrNone(parseFlagValue(argv, '--allowed-providers'));
      const expiresRaw = parseFlagValue(argv, '--expires');
      const routingPolicy = buildRoutingPolicyPatch(argv, { allowNone: true });

      if (maxRpm !== undefined) body.maxRpm = maxRpm;
      if (maxConc !== undefined) body.maxConcurrentStreams = maxConc;
      if (maxDaily !== undefined) body.maxDailyTokens = maxDaily;
      if (maxMonthly !== undefined) body.maxMonthlyTokens = maxMonthly;
      if (allowedModels !== undefined) body.allowedModels = allowedModels;
      if (allowedProviders !== undefined) body.allowedProviders = allowedProviders;
      if (expiresRaw !== null) {
        body.expiresAt = expiresRaw.toLowerCase() === 'none' ? null : expiresRaw;
      }
      if (routingPolicy !== undefined) body.routingPolicy = routingPolicy;

      if (Object.keys(body).length <= 1) {
        throw new CliClientError('keys policy requires at least one policy option to update', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const payload = await client.request('POST', '/api/keys/policy', { body });
      return { payload, text: `Updated policy for key "${safeLine(name, 64)}"` };
    }

    if (sub === 'permissions') {
      const name = positionals[1];
      const relayRaw = parseFlagValue(argv, '--allow-credential-relay');
      if (!name || (relayRaw !== 'true' && relayRaw !== 'false')) {
        throw new CliClientError(
          'Usage: agent-lb keys permissions <name> --allow-credential-relay <true|false>',
          { code: 'MISSING_ARGUMENT' },
        );
      }
      const allowCredentialRelay = relayRaw === 'true';
      const payload = await client.request('POST', '/api/keys/permissions', {
        body: { name, allowCredentialRelay },
      });
      return {
        payload,
        text: `Updated permissions for "${safeLine(name, 64)}": allowCredentialRelay=${allowCredentialRelay}`,
      };
    }

    if (sub === 'rotate') {
      const name = positionals[1];
      if (!name) {
        throw new CliClientError('Usage: agent-lb keys rotate <name>', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const payload = await client.request('POST', '/api/keys/rotate', { body: { name } });
      return { payload, text: `Rotated key "${safeLine(name, 64)}"` };
    }

    if (sub === 'delete' || sub === 'rm' || sub === 'remove') {
      const name = positionals[1];
      if (!name) {
        throw new CliClientError('Usage: agent-lb keys delete <name>', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const payload = await client.request('POST', '/api/keys/delete', { body: { name } });
      return { payload, text: `Deleted key "${safeLine(name, 64)}"` };
    }

    throw new CliClientError(`Unknown keys subcommand: ${safeLine(sub, 32)}`, {
      code: 'UNKNOWN_SUBCOMMAND',
    });
  });
}

function formatAgyAccounts(data) {
  const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
  const pinned = data?.pinned ? safeLine(data.pinned, 48) : 'none';
  const lines = [`AGY accounts (${accounts.length}, pinned: ${pinned}):`];
  if (accounts.length === 0) {
    lines.push('  (none)');
    return lines.join('\n');
  }
  for (const a of accounts) {
    const id = safeLine(a?.id || '-', 24);
    const label = safeLine(a?.name || a?.email || '-', 48);
    const state = a?.enabled === false ? 'disabled' : 'enabled';
    const pinMark = data?.pinned && data.pinned === a?.id ? ' [PINNED]' : '';
    lines.push(`  ${id}  ${label}  ${state}${pinMark}`);
  }
  return lines.join('\n');
}

function accountSectionAvailable(account, prefix) {
  if (!account || account.enabled === false || account.available === false) return false;
  const list = Array.isArray(account.sections) ? account.sections : null;
  if (!list) return false;
  const sec = list.find((s) => s?.prefix === prefix);
  if (!sec) return true;
  if (sec.supported === false) return false;
  if (Array.isArray(sec.blocks) && sec.blocks.length > 0) return false;
  if (Array.isArray(sec.readings) && sec.readings.some((r) => r?.remaining === 0)) return false;
  return true;
}

function formatAgyQuotaStatus(data) {
  const accounts = Array.isArray(data?.accounts) ? data.accounts : [];
  const sections = Array.isArray(data?.sectionOrder) && data.sectionOrder.length > 0
    ? data.sectionOrder
    : Array.isArray(data?.sections) && data.sections.length > 0
      ? data.sections
      : AGY_QUOTA_SECTIONS;
  const hasPerAccountSections = accounts.some((a) => Array.isArray(a?.sections));
  const lines = [`AGY Quota Status (${accounts.length} account(s)):`];

  for (const sec of sections) {
    const secLabel = safeLine(sec?.label || sec?.prefix || 'Section', 48);
    let avail;
    if (sec?.available != null) {
      avail = `${sec.available}`;
    } else if (accounts.length === 0) {
      avail = '0';
    } else if (hasPerAccountSections) {
      avail = `${accounts.filter((a) => accountSectionAvailable(a, sec?.prefix)).length}`;
    } else {
      avail = '-';
    }
    const total = sec?.total != null ? `${sec.total}` : `${accounts.length}`;
    lines.push(`  [${secLabel}] available: ${avail}/${total}`);
  }

  for (const a of accounts) {
    const id = safeLine(a?.id || '-', 24);
    const label = safeLine(a?.name || a?.email || '-', 48);
    const statusLabel = safeLine(
      a?.labelPl
        || a?.statusLabel
        || (a?.status === 'verified'
          ? 'Ostatnio działało'
          : a?.status === 'unknown'
            ? 'Niezweryfikowane'
            : a?.status || 'Niezweryfikowane'),
      48,
    );
    lines.push(`  - ${id} (${label}): ${statusLabel}`);
  }
  return lines.join('\n');
}

function writeSecretFileAtomic(outPath, content) {
  let existing = null;
  try {
    existing = lstatSync(outPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (existing?.isSymbolicLink()) {
    throw new CliClientError('Refusing to write secret to a symlink path', {
      code: 'UNSAFE_OUTPUT_PATH',
    });
  }
  if (existing?.isDirectory()) {
    throw new CliClientError('Output path is a directory', {
      code: 'INVALID_FLAG_VALUE',
    });
  }
  const tmpPath = join(
    dirname(outPath),
    `.${basename(outPath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, outPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

/** Remote `agent-lb agy` controller (`status`, `accounts`, `quota`, `export`, `enable`, `disable`, `pin`, `clear-quota`, `clear-health`). */
export async function runAgyCommand(argv = [], deps = {}) {
  return executeControlCommand(argv, deps, 'agy', async ({ client, json, positionals }) => {
    const sub = String(positionals[0] || 'status').toLowerCase();

    if (sub === 'status' || sub === 'accounts') {
      const payload = await client.request('GET', '/api/agy/accounts');
      return { payload, text: formatAgyAccounts(payload) };
    }

    if (sub === 'quota') {
      const payload = await client.request('GET', '/agy/quota-status');
      return { payload, text: formatAgyQuotaStatus(payload) };
    }

    if (sub === 'export') {
      const target = positionals[1];
      if (!target) {
        throw new CliClientError('Usage: agent-lb agy export <account-id|email|name> [--raw] [--out <file>]', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const raw = argv.includes('--raw');
      const outFile = parseFlagValue(argv, '--out');
      if (raw && json) {
        throw new CliClientError('Cannot combine --raw and --json', {
          code: 'INVALID_FLAG_COMBINATION',
        });
      }
      const payload = await client.request('GET', '/api/agy/accounts/export', {
        query: { id: target },
      });
      if (typeof payload?.refresh_token !== 'string' || !payload.refresh_token) {
        throw new CliClientError('Exported AGY account did not include a refresh_token', {
          code: 'INVALID_RESPONSE',
        });
      }
      if (outFile !== null) {
        if (!outFile.trim()) {
          throw new CliClientError('--out requires a file path', {
            code: 'INVALID_FLAG_VALUE',
          });
        }
        const outPath = resolve(outFile);
        const content = raw
          ? `${payload.refresh_token}\n`
          : `${JSON.stringify(payload, null, 2)}\n`;
        writeSecretFileAtomic(outPath, content);
        return {
          payload: {
            ok: true,
            id: payload.id || null,
            email: payload.email || null,
            out: outPath,
            format: raw ? 'raw' : 'json',
          },
          text: `Exported AGY ${raw ? 'refresh_token' : 'credentials'} for ${safeLine(payload.email || payload.id || target, 80)} to ${safeLine(outPath, 160)} (mode 0600)`,
        };
      }
      return {
        payload,
        text: raw ? payload.refresh_token : JSON.stringify(payload, null, 2),
      };
    }

    if (sub === 'enable' || sub === 'disable') {
      const id = positionals[1];
      if (!id) {
        throw new CliClientError(`Usage: agent-lb agy ${sub} <account-id>`, {
          code: 'MISSING_ARGUMENT',
        });
      }
      const enabled = sub === 'enable';
      const payload = await client.request('POST', '/api/agy/accounts/enable', {
        body: { id, enabled },
      });
      return { payload, text: `AGY account ${safeLine(id, 48)} ${enabled ? 'enabled' : 'disabled'}` };
    }

    if (sub === 'pin') {
      const target = positionals[1];
      if (!target) {
        throw new CliClientError('Usage: agent-lb agy pin <account-id|none>', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const id = target.toLowerCase() === 'none' ? null : target;
      const payload = await client.request('POST', '/api/agy/accounts/pin', { body: { id } });
      return {
        payload,
        text: id ? `Pinned AGY account ${safeLine(id, 48)}` : 'Cleared AGY account pin',
      };
    }

    if (sub === 'clear-quota') {
      const id = positionals[1];
      if (!id) {
        throw new CliClientError('Usage: agent-lb agy clear-quota <account-id>', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const payload = await client.request('POST', '/api/agy/accounts/clear-quota', {
        body: { id },
      });
      return { payload, text: `Cleared AGY quota for ${safeLine(id, 48)}` };
    }

    if (sub === 'clear-health') {
      const id = positionals[1];
      if (!id) {
        throw new CliClientError('Usage: agent-lb agy clear-health <account-id>', {
          code: 'MISSING_ARGUMENT',
        });
      }
      const payload = await client.request('POST', '/api/agy/accounts/clear-health', {
        body: { id },
      });
      return { payload, text: `Cleared AGY health cooldown for ${safeLine(id, 48)}` };
    }

    throw new CliClientError(`Unknown agy subcommand: ${safeLine(sub, 32)}`, {
      code: 'UNKNOWN_SUBCOMMAND',
    });
  });
}

function formatDrainStatus(data) {
  const margin = data?.autoDrainMargin != null ? data.autoDrainMargin : 0;
  const accounts = data?.accounts && typeof data.accounts === 'object' ? data.accounts : {};
  const entries = Object.entries(accounts);
  const lines = [`Auto-drain margin: ${margin} (${entries.length} account(s))`];
  if (entries.length === 0) {
    lines.push('  (no accounts)');
    return lines.join('\n');
  }
  for (const [name, info] of entries) {
    const state = info?.draining ? 'DRAINING' : 'active';
    const reason = info?.reason ? ` (${safeLine(info.reason, 80)})` : '';
    lines.push(`  ${safeLine(name, 48)}  ${state}${reason}`);
  }
  return lines.join('\n');
}

/** Remote `agent-lb drain` controller (`status`, `set`, `unset`, `margin`). */
export async function runDrainCommand(argv = [], deps = {}) {
  return executeControlCommand(argv, deps, 'drain', async ({ client, positionals }) => {
    const sub = String(positionals[0] || 'status').toLowerCase();

    if (sub === 'status') {
      const payload = await client.request('GET', '/api/accounts/drain');
      return { payload, text: formatDrainStatus(payload) };
    }

    if (sub === 'set' || sub === 'unset') {
      const account = positionals[1];
      if (!account) {
        throw new CliClientError(`Usage: agent-lb drain ${sub} <account> [--reason text]`, {
          code: 'MISSING_ARGUMENT',
        });
      }
      const body = { account, draining: sub === 'set' };
      const reason = parseFlagValue(argv, '--reason');
      if (sub === 'set' && reason) body.reason = reason;
      const payload = await client.request('POST', '/api/accounts/drain', { body });
      return {
        payload,
        text: `Account "${safeLine(account, 48)}" drain ${sub === 'set' ? 'enabled' : 'cleared'}`,
      };
    }

    if (sub === 'margin') {
      const raw = positionals[1];
      const num = Number(raw);
      if (raw === undefined || !Number.isFinite(num) || num < 0 || num > 0.5) {
        throw new CliClientError('Usage: agent-lb drain margin <0..0.5>', {
          code: 'INVALID_FLAG_VALUE',
        });
      }
      const payload = await client.request('POST', '/api/accounts/drain', {
        body: { autoDrainMargin: num },
      });
      return { payload, text: `Auto-drain margin set to ${num}` };
    }

    throw new CliClientError(`Unknown drain subcommand: ${safeLine(sub, 32)}`, {
      code: 'UNKNOWN_SUBCOMMAND',
    });
  });
}

/** Remote `agent-lb accounts bulk` controller (`POST /api/accounts/bulk`). */
export async function runAccountsBulkCommand(argv = [], deps = {}) {
  return executeControlCommand(argv, deps, 'accounts bulk', async ({ client, positionals }) => {
    const action = String(positionals[0] || '').toLowerCase();
    if (!BULK_ACTIONS.has(action)) {
      throw new CliClientError(
        'Usage: agent-lb accounts bulk <enable|disable|drain|undrain|reset-cb|probe|priority> --accounts <a,b,...>',
        { code: 'INVALID_ACTION' },
      );
    }
    const accountsRaw = parseFlagValue(argv, '--accounts');
    const accounts = accountsRaw ? splitCsv(accountsRaw) : [];
    if (accounts.length === 0) {
      throw new CliClientError('accounts bulk requires --accounts <a,b,...>', {
        code: 'MISSING_ARGUMENT',
      });
    }

    const body = { action, accounts };
    if (action === 'priority') {
      const valRaw = parseFlagValue(argv, '--value');
      const val = Number(valRaw);
      if (valRaw === null || !Number.isSafeInteger(val)) {
        throw new CliClientError('accounts bulk priority requires integer --value <N>', {
          code: 'INVALID_FLAG_VALUE',
        });
      }
      body.value = val;
    }
    const family = parseFlagValue(argv, '--family');
    const reason = parseFlagValue(argv, '--reason');
    if (family) body.family = family;
    if (reason) body.reason = reason;

    const payload = await client.request('POST', '/api/accounts/bulk', { body });
    const affected = Array.isArray(payload?.results) ? payload.results.length : accounts.length;
    return {
      payload,
      text: `Bulk action "${action}" completed for ${affected} account(s)`,
    };
  });
}

function formatWorkstationsStatus(data) {
  const summary = data?.summary || {};
  const stations = Array.isArray(data?.workstations)
    ? data.workstations
    : Array.isArray(data?.stations)
      ? data.stations
      : [];
  const lines = [
    `Workstations: total=${summary.total ?? stations.length}  active=${summary.active ?? 0}  idle=${summary.idle ?? 0}  expired=${summary.expired ?? 0}  agyRelay=${summary.agyRelayAllowed ?? 0}`,
  ];
  if (stations.length === 0) {
    lines.push('  (no workstations)');
    return lines.join('\n');
  }
  for (const ws of stations) {
    const name = safeLine(ws?.name || '-', 32);
    const state = safeLine(ws?.state || 'idle', 16);
    const relay = safeLine(ws?.agyRelayMode || (ws?.canUseAgylb ? 'allowed' : 'api-only'), 16);
    const masked = safeLine(ws?.maskedKey || '***', 24);
    lines.push(`  ${name}  ${state}  ${relay}  ${masked}`);
  }
  return lines.join('\n');
}

function formatSyncManifest(data) {
  const entries = Array.isArray(data?.stations)
    ? data.stations
    : Array.isArray(data?.workstations)
      ? data.workstations
      : [];
  const lines = [`Workstation sync manifest (${entries.length} station(s)):`];
  for (const st of entries) {
    const name = safeLine(st?.name || '-', 32);
    const canAgylb = st?.canUseAgylb ? 'agylb:ready' : `agylb:skip(${safeLine(st?.agylbSkipReason || 'restricted', 48)})`;
    lines.push(`  ${name}  ${canAgylb}`);
  }
  return lines.join('\n');
}

/** Remote `agent-lb workstation` / `workstations` controller (`status`, `sync-manifest`). */
export async function runWorkstationCommand(argv = [], deps = {}) {
  return executeControlCommand(argv, deps, 'workstation', async ({ client, positionals }) => {
    const sub = String(positionals[0] || 'status').toLowerCase();

    if (sub === 'status') {
      const payload = await client.request('GET', '/api/workstations/status');
      return { payload, text: formatWorkstationsStatus(payload) };
    }

    if (sub === 'sync-manifest') {
      const list = Array.isArray(argv) ? argv : [];
      if (list.some((a) => a === '--allow-credential-relay' || String(a).startsWith('--allow-credential-relay='))) {
        throw new CliClientError(
          'sync-manifest cannot enable or modify allowCredentialRelay; use explicit admin key permissions.',
          { code: 'FORBIDDEN_FLAG' },
        );
      }
      const namesRaw = parseFlagValue(argv, '--names');
      const origin = parseFlagValue(argv, '--origin');
      const body = {};
      if (namesRaw !== null) {
        const names = splitCsv(namesRaw);
        if (names.some((n) => n === 'primary' || n === '__primary__')) {
          throw new CliClientError(
            'Refusing primary/__primary__: master proxy.apiKey cannot be distributed to workstations.',
            { code: 'FORBIDDEN_TARGET' },
          );
        }
        body.names = names;
      }
      if (origin !== null) body.origin = origin;

      const payload = await client.request('POST', '/api/workstations/sync-manifest', { body });
      return { payload, text: formatSyncManifest(payload) };
    }

    throw new CliClientError(`Unknown workstation subcommand: ${safeLine(sub, 32)}`, {
      code: 'UNKNOWN_SUBCOMMAND',
    });
  });
}
