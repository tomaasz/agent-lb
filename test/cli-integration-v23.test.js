import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AccountManager } from '../src/account-manager.js';
import { AgyAccountStore } from '../src/agy-accounts.js';
import { ClientUsageTracker } from '../src/client-usage.js';
import { RequestInspector } from '../src/request-inspector.js';
import { createProxyServer } from '../src/server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'index.js');

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function makeAgyToken(email) {
  return {
    token: {
      access_token: `ya29.NEVER-LEAK-${email}`,
      token_type: 'Bearer',
      refresh_token: `1//NEVER-LEAK-REFRESH-${email}`,
      expiry: '2027-01-01T00:00:00Z',
    },
    auth_method: 'consumer',
    id_token: `hdr.${b64url({ email, sub: `sub-${email}` })}.sig`,
  };
}

function runCli(cliArgs, { env = {}, timeoutMs = 15_000 } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...cliArgs], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        AGENT_LB_DISABLE_AUTOUPDATE: '1',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      rejectRun(new Error(`CLI timed out after ${timeoutMs}ms: ${cliArgs.join(' ')}`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectRun(err);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

async function startLiveFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-cli-int-v23-'));
  const prevConfigEnv = process.env.AGENT_LB_CONFIG;
  const configPath = join(dir, 'agent-lb.json');
  const agyPath = join(dir, 'agy-accounts.json');

  const adminKey = 'sk-admin-CLI-INT-SECRET-9999';
  const relayKey = 'sk-station-CLI-INT-RELAY-1111';
  const apiOnlyKey = 'sk-station-CLI-INT-API-2222';
  const acctToken = 'sk-ant-oat01-SECRET-ACCT-TOKEN-7777';
  const acctApiKey = 'sk-ant-api03-SECRET-API-KEY-8888';

  const now = Date.now();
  const agyStore = new AgyAccountStore(agyPath, () => now);
  const agyVerified = agyStore.upsert(makeAgyToken('verified@example.com'));
  agyStore.rename(agyVerified.id, 'Alpha Verified');
  agyStore.recordEvent({
    accountId: agyVerified.id,
    client: 'ws-relay',
    model: 'gemini-3.8-flash',
    outcome: 'success',
    durationMs: 95,
  });
  // Seed telemetry for all 5 sections without making any Google network calls
  const verifiedRaw = agyStore.data.accounts.find((a) => a.id === agyVerified.id);
  verifiedRaw.diagnostics = {
    status: 'available',
    checkedAt: now - 30_000,
    telemetry: {
      models: {
        observedAt: now - 30_000,
        stale: false,
        data: [
          { id: 'gemini-3.8-flash-high', remainingFraction: 0.9, resetAt: now + 3_600_000 },
          { id: 'gemini-4-argon-high', remainingFraction: 0.7, resetAt: now + 3_600_000 },
          { id: 'gemini-4-carbon-low', remainingFraction: 0.6, resetAt: now + 3_600_000 },
          { id: 'claude-sonnet-4-5-high', remainingFraction: 0.85, resetAt: now + 7_200_000 },
          { id: 'claude-opus-4-6-medium', remainingFraction: 0.5, resetAt: now + 7_200_000 },
        ],
      },
      quotaSummary: {
        observedAt: now - 30_000,
        stale: false,
        data: [
          { id: 'gemini-5h', groupName: 'Gemini', remainingFraction: 0.9, resetAt: now + 3_600_000 },
          { id: 'claude-5h', groupName: 'Claude', remainingFraction: 0.8, resetAt: now + 3_600_000 },
        ],
      },
    },
  };

  const agyUnverified = agyStore.upsert(makeAgyToken('unverified@example.com'));
  agyStore.rename(agyUnverified.id, 'Beta Unverified');
  await agyStore.flush();

  const accounts = [
    {
      id: 'acct-id-1',
      name: 'acct-alpha',
      type: 'apikey',
      provider: 'anthropic',
      priority: 0,
      apiKey: acctApiKey,
    },
    {
      id: 'acct-id-2',
      name: 'acct-beta',
      type: 'oauth',
      provider: 'anthropic',
      priority: 1,
      accessToken: acctToken,
      refreshToken: 'rt-SECRET-REFRESH-5555',
      expiresAt: now + 3_600_000,
    },
  ];

  const config = {
    proxy: {
      port: 0,
      host: '127.0.0.1',
      apiKey: adminKey,
      trustLoopback: false,
      clientKeys: [
        { name: 'ws-relay', key: relayKey, allowCredentialRelay: true },
        { name: 'ws-apionly', key: apiOnlyKey, allowCredentialRelay: false },
      ],
    },
    upstream: 'https://api.anthropic.com',
    switchThreshold: 0.95,
    routes: [
      { name: 'sonnet-pool', match: ['claude-sonnet-*'], accounts: ['acct-alpha', 'acct-beta'] },
    ],
    accounts,
    agy: { accountsPath: agyPath },
  };

  const am = new AccountManager(accounts, 0.95, { routes: config.routes });
  const clientUsage = new ClientUsageTracker();
  clientUsage.record('ws-relay', { requests: 3, inputTokens: 200, outputTokens: 80 });
  const inspector = new RequestInspector();
  inspector.record({
    provider: 'anthropic',
    account: 'acct-alpha',
    requestedModel: 'claude-sonnet-4-5',
    finalModel: 'claude-sonnet-4-5',
    client: 'ws-relay',
    status: 200,
    durationMs: 120,
    ttftMs: 35,
    inputTokens: 100,
    outputTokens: 40,
    failoverCount: 0,
  });
  inspector.record({
    provider: 'anthropic',
    account: 'acct-beta',
    requestedModel: 'claude-sonnet-4-5',
    finalModel: 'claude-sonnet-4-5',
    client: 'ws-relay',
    status: 200,
    durationMs: 240,
    ttftMs: 70,
    inputTokens: 150,
    outputTokens: 60,
    failoverCount: 1,
    failoverReason: 'rate-limit',
  });

  const probedAccounts = [];
  const server = createProxyServer(
    am,
    config,
    {
      requestInspector: inspector,
      probeAccount: async (acct) => {
        probedAccounts.push(acct.name);
        return { ok: true, account: acct.name, status: 'ok' };
      },
    },
    null,
    clientUsage,
    null,
  );

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const port = server.address().port;
  config.proxy.port = port;

  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(configPath, 0o600);
  process.env.AGENT_LB_CONFIG = configPath;

  t.after(async () => {
    if (prevConfigEnv === undefined) {
      delete process.env.AGENT_LB_CONFIG;
    } else {
      process.env.AGENT_LB_CONFIG = prevConfigEnv;
    }
    server.healthChecker?.stop?.();
    server.closeAllConnections?.();
    await new Promise((resolveClose) => server.close(resolveClose));
    await rm(dir, { recursive: true, force: true });
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    configPath,
    adminKey,
    relayKey,
    apiOnlyKey,
    acctToken,
    acctApiKey,
    am,
    inspector,
    probedAccounts,
    env: {
      AGENT_LB_CONFIG: configPath,
      AGENT_LB_API_KEY: adminKey,
    },
  };
}

describe('Phase 10 Plan 10-04: Real subprocess CLI integration against live createProxyServer()', () => {
  it('doctor, status, accounts, switch, threshold, and distribute emit strictly pure JSON without leaking secrets', async (t) => {
    const fx = await startLiveFixture(t);

    // 1. doctor --url ... --skip-upstream --json
    const docRes = await runCli(
      ['doctor', '--url', fx.baseUrl, '--skip-upstream', '--json'],
      { env: fx.env },
    );
    assert.equal(docRes.code, 0, `doctor stderr: ${docRes.stderr}\nstdout: ${docRes.stdout}`);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.ok, true);
    assert.equal(docJson.mode, 'remote');
    const categories = new Set(docJson.checks.map((c) => c.category));
    for (const cat of ['runtime', 'config', 'auth', 'tls', 'service', 'upstream', 'agy']) {
      assert.ok(categories.has(cat), `doctor report missing category "${cat}"`);
    }
    const combinedDoc = `${docRes.stdout}\n${docRes.stderr}`;
    for (const secret of [fx.adminKey, fx.relayKey, fx.apiOnlyKey, fx.acctToken, fx.acctApiKey, 'NEVER-LEAK']) {
      assert.ok(!combinedDoc.includes(secret), `doctor leaked secret material: ${secret.slice(0, 12)}`);
    }

    // 2. status --url ... --json
    const statusRes = await runCli(['status', '--url', fx.baseUrl, '--json'], { env: fx.env });
    assert.equal(statusRes.code, 0, `status stderr: ${statusRes.stderr}`);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.ok(Array.isArray(statusJson.accounts));
    assert.equal(statusJson.accounts.length, 2);

    // 3. accounts --json (local config pure JSON, zero secrets)
    const acctsRes = await runCli(['accounts', '--json'], { env: fx.env });
    assert.equal(acctsRes.code, 0, `accounts stderr: ${acctsRes.stderr}`);
    const acctsJson = JSON.parse(acctsRes.stdout);
    assert.equal(acctsJson.ok, true);
    assert.equal(acctsJson.accounts.length, 2);
    assert.ok(!acctsRes.stdout.includes(fx.acctToken));
    assert.ok(!acctsRes.stdout.includes(fx.acctApiKey));

    // 4. switch --url ... --json
    const swRes = await runCli(['switch', 'acct-beta', '--url', fx.baseUrl, '--json'], { env: fx.env });
    assert.equal(swRes.code, 0, `switch stderr: ${swRes.stderr}`);
    const swJson = JSON.parse(swRes.stdout);
    assert.equal(swJson.ok, true);
    assert.equal(swJson.account, 'acct-beta');

    // 5. threshold --json and distribute --json
    const thRes = await runCli(['threshold', '--json'], { env: fx.env });
    assert.equal(thRes.code, 0, `threshold stderr: ${thRes.stderr}`);
    const thJson = JSON.parse(thRes.stdout);
    assert.equal(thJson.ok, true);
    assert.equal(thJson.switchThreshold, 0.95);

    const distRes = await runCli(['distribute', '--json'], { env: fx.env });
    assert.equal(distRes.code, 0, `distribute stderr: ${distRes.stderr}`);
    const distJson = JSON.parse(distRes.stdout);
    assert.equal(distJson.ok, true);
    assert.ok(typeof distJson.mode === 'string');
  });

  it('completions bash & zsh pass bash -n, cover all 3 aliases, and contain zero eval calls', async () => {
    const bashRes = await runCli(['completions', 'bash']);
    assert.equal(bashRes.code, 0, `completions bash stderr: ${bashRes.stderr}`);
    assert.ok(bashRes.stdout.length > 200);
    for (const bin of ['agent-lb', 'agentlb', 'claude-lb']) {
      assert.ok(bashRes.stdout.includes(bin), `bash completion missing ${bin}`);
    }
    assert.doesNotMatch(bashRes.stdout, /\beval\b/);

    const syntaxCheck = spawnSync('bash', ['-n'], {
      input: bashRes.stdout,
      encoding: 'utf8',
    });
    assert.equal(syntaxCheck.status, 0, `bash -n failed: ${syntaxCheck.stderr}`);

    const zshRes = await runCli(['completions', 'zsh']);
    assert.equal(zshRes.code, 0, `completions zsh stderr: ${zshRes.stderr}`);
    assert.ok(zshRes.stdout.length > 200);
    for (const bin of ['agent-lb', 'agentlb', 'claude-lb']) {
      assert.ok(zshRes.stdout.includes(bin), `zsh completion missing ${bin}`);
    }
    assert.doesNotMatch(zshRes.stdout, /\beval\b/);
  });

  it('logs --no-follow --json emits valid NDJSON and live SSE logs --failover-only --json streams & exits 0 on SIGINT', async (t) => {
    const fx = await startLiveFixture(t);

    // 1. Snapshot mode (--no-follow --json)
    const snapRes = await runCli(
      ['logs', '--url', fx.baseUrl, '--no-follow', '--json'],
      { env: fx.env },
    );
    assert.equal(snapRes.code, 0, `logs snapshot stderr: ${snapRes.stderr}`);
    const snapLines = snapRes.stdout.trim().split('\n').filter(Boolean);
    assert.equal(snapLines.length, 2);
    const parsedSnap = snapLines.map((line) => JSON.parse(line));
    assert.ok(parsedSnap.some((r) => r.account === 'acct-alpha'));
    assert.ok(parsedSnap.some((r) => r.account === 'acct-beta' && r.failoverCount === 1));

    // 2. Live SSE mode (--failover-only --json) with real SIGINT teardown
    const child = spawn(
      process.execPath,
      [CLI_ENTRY, 'logs', '--url', fx.baseUrl, '--failover-only', '--json'],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          AGENT_LB_DISABLE_AUTOUPDATE: '1',
          ...fx.env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const stdoutLines = [];
    let stdoutBuf = '';
    let stderrText = '';
    let receivedLiveEvent = false;
    let resolveLive;
    const liveEventPromise = new Promise((r) => { resolveLive = r; });

    child.stderr.on('data', (chunk) => {
      stderrText += chunk.toString('utf8');
    });
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const parts = stdoutBuf.split('\n');
      stdoutBuf = parts.pop() || '';
      for (const line of parts) {
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        stdoutLines.push(obj);
        if (obj.failoverReason === 'live-sse-probe') {
          receivedLiveEvent = true;
          resolveLive();
        }
      }
    });

    const exitPromise = new Promise((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectExit(new Error(`live logs subprocess timed out; stderr=${stderrText}`));
      }, 20_000);
      timer.unref?.();
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
    });

    // Deterministically wait until the server has registered the child SSE subscriber
    const waitReadyStart = Date.now();
    while (fx.inspector.stats().subscribers < 1 && Date.now() - waitReadyStart < 10_000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(
      fx.inspector.stats().subscribers >= 1,
      `Live logs subprocess did not subscribe to SSE within 10s; stderr=${stderrText}`,
    );

    fx.inspector.record({
      provider: 'anthropic',
      account: 'acct-alpha',
      requestedModel: 'claude-sonnet-4-5',
      finalModel: 'claude-sonnet-4-5',
      client: 'ws-relay',
      status: 200,
      durationMs: 40,
      ttftMs: 12,
      failoverCount: 0,
    });
    fx.inspector.record({
      provider: 'anthropic',
      account: 'acct-beta',
      requestedModel: 'claude-opus-4-6',
      finalModel: 'claude-opus-4-6',
      client: 'ws-relay',
      status: 200,
      durationMs: 310,
      ttftMs: 90,
      failoverCount: 2,
      failoverReason: 'live-sse-probe',
    });

    await Promise.race([
      liveEventPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`Did not receive live SSE failover record; stderr=${stderrText}`)), 10_000)),
    ]);
    assert.equal(receivedLiveEvent, true);
    assert.ok(stdoutLines.every((r) => (r.failoverCount || 0) > 0), 'Non-failover record leaked into --failover-only stream');
    assert.ok(stderrText.includes('streaming inspector logs'), 'Diagnostics must appear on stderr');

    child.kill('SIGINT');
    const exitResult = await exitPromise;
    assert.equal(exitResult.code, 0, `Expected exit 0 on SIGINT, got code=${exitResult.code} signal=${exitResult.signal}`);
  });

  it('remote --url control commands succeed end-to-end: route, keys, agy, drain, accounts bulk, workstation', async (t) => {
    const fx = await startLiveFixture(t);

    // 1. route trace (pure dry-run, zero counter mutation) & route rules
    const beforeRequests = fx.am.accounts.map((a) => a.totalRequests || 0);
    const traceRes = await runCli(
      ['route', 'trace', '--model', 'claude-sonnet-4-5', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(traceRes.code, 0, `route trace stderr: ${traceRes.stderr}`);
    const traceJson = JSON.parse(traceRes.stdout);
    assert.ok(traceJson.selected || traceJson.selectedAccount || traceJson.account || traceJson.ok !== false);
    const afterRequests = fx.am.accounts.map((a) => a.totalRequests || 0);
    assert.deepEqual(afterRequests, beforeRequests, 'route trace must NOT mutate live account counters');

    // 1a. Human-mode route trace must display selected.name (not 'none') and candidate skip reasons (INT-03)
    const traceHuman = await runCli(
      ['route', 'trace', '--model', 'claude-sonnet-4-5', '--url', fx.baseUrl],
      { env: fx.env },
    );
    assert.equal(traceHuman.code, 0, `route trace human stderr: ${traceHuman.stderr}`);
    assert.match(traceHuman.stdout, /selected=acct-(?:alpha|beta)/);
    assert.ok(!traceHuman.stdout.includes('selected=none'), `expected selected account name, got: ${traceHuman.stdout}`);

    const rulesRes = await runCli(['route', 'rules', '--url', fx.baseUrl, '--json'], { env: fx.env });
    assert.equal(rulesRes.code, 0, `route rules stderr: ${rulesRes.stderr}`);
    const rulesJson = JSON.parse(rulesRes.stdout);
    assert.ok(Array.isArray(rulesJson.routes));
    assert.equal(rulesJson.routes.length, 1);

    // 1b. Remote route add (both local-style and shorthand) & route rm against live POST /api/routing/rules
    const routeAddLocal = await runCli(
      ['route', 'add', 'opus-tier', '--match', 'claude-opus-*', '--accounts', 'acct-alpha', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(routeAddLocal.code, 0, `route add (local-style) stderr: ${routeAddLocal.stderr}\nstdout: ${routeAddLocal.stdout}`);
    const routeAddLocalJson = JSON.parse(routeAddLocal.stdout);
    assert.equal(routeAddLocalJson.ok, true);
    assert.ok(routeAddLocalJson.routes.some((r) => r.name === 'opus-tier' && Array.isArray(r.match) && r.match.includes('claude-opus-*')));

    const routeAddShort = await runCli(
      ['route', 'add', 'claude-haiku-*', 'acct-beta', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(routeAddShort.code, 0, `route add (shorthand) stderr: ${routeAddShort.stderr}\nstdout: ${routeAddShort.stdout}`);
    const routeAddShortJson = JSON.parse(routeAddShort.stdout);
    assert.equal(routeAddShortJson.ok, true);
    assert.equal(routeAddShortJson.routes.length, 3);

    const routeRmByName = await runCli(
      ['route', 'rm', 'opus-tier', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(routeRmByName.code, 0, `route rm by name stderr: ${routeRmByName.stderr}`);
    assert.equal(JSON.parse(routeRmByName.stdout).routes.length, 2);

    const routeRmByPattern = await runCli(
      ['route', 'rm', 'claude-haiku-*', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(routeRmByPattern.code, 0, `route rm by pattern stderr: ${routeRmByPattern.stderr}`);
    assert.equal(JSON.parse(routeRmByPattern.stdout).routes.length, 1);

    // 2. keys create (allowCredentialRelay: false by default!), policy, list, delete
    const createRes = await runCli(
      ['keys', 'create', 'cli-station', '--max-rpm', '60', '--max-concurrent', '4', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(createRes.code, 0, `keys create stderr: ${createRes.stderr}\nstdout: ${createRes.stdout}`);
    const createJson = JSON.parse(createRes.stdout);
    assert.equal(createJson.ok, true);
    const createdEntry = createJson.entry || createJson.keyEntry || createJson;
    assert.notEqual(createdEntry.allowCredentialRelay, true, 'keys create MUST default allowCredentialRelay to false');

    const policyRes = await runCli(
      ['keys', 'policy', 'cli-station', '--max-rpm', '120', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(policyRes.code, 0, `keys policy stderr: ${policyRes.stderr}`);
    const policyJson = JSON.parse(policyRes.stdout);
    assert.equal(policyJson.ok, true);

    const listRes = await runCli(['keys', 'list', '--url', fx.baseUrl, '--json'], { env: fx.env });
    assert.equal(listRes.code, 0, `keys list stderr: ${listRes.stderr}`);
    const listJson = JSON.parse(listRes.stdout);
    const cliStation = (listJson.keys || []).find((k) => k.name === 'cli-station');
    assert.ok(cliStation, 'cli-station must appear in keys list');
    assert.equal(cliStation.allowCredentialRelay, false);
    assert.equal(cliStation.maxRpm, 120);
    assert.equal(cliStation.maxConcurrentStreams, 4);

    const delRes = await runCli(
      ['keys', 'delete', 'cli-station', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(delRes.code, 0, `keys delete stderr: ${delRes.stderr}`);
    assert.equal(JSON.parse(delRes.stdout).ok, true);

    // 3. agy status & agy quota (all 5 sections + Ostatnio działało / Niezweryfikowane + zero paid probes)
    const agyStatusRes = await runCli(['agy', 'status', '--url', fx.baseUrl, '--json'], { env: fx.env });
    assert.equal(agyStatusRes.code, 0, `agy status stderr: ${agyStatusRes.stderr}`);
    const agyStatusJson = JSON.parse(agyStatusRes.stdout);
    assert.equal(agyStatusJson.accounts.length, 2);

    const agyQuotaRes = await runCli(['agy', 'quota', '--url', fx.baseUrl, '--json'], { env: fx.env });
    assert.equal(agyQuotaRes.code, 0, `agy quota stderr: ${agyQuotaRes.stderr}`);
    const agyQuotaJson = JSON.parse(agyQuotaRes.stdout);
    assert.equal(agyQuotaJson.ok, true);
    assert.equal(agyQuotaJson.readOnly, true);
    assert.deepEqual(
      agyQuotaJson.sectionOrder.map((s) => s.prefix),
      ['gemini-3.8-flash', 'gemini-4-argon', 'gemini-4-carbon', 'claude-sonnet', 'claude-opus'],
    );
    const labelsPl = agyQuotaJson.accounts.map((a) => a.labelPl);
    assert.ok(labelsPl.includes('Ostatnio działało'), `Expected Ostatnio działało in ${JSON.stringify(labelsPl)}`);
    assert.ok(labelsPl.includes('Niezweryfikowane'), `Expected Niezweryfikowane in ${JSON.stringify(labelsPl)}`);
    assert.ok(!agyQuotaRes.stdout.includes('NEVER-LEAK'), 'AGY quota must never expose tokens');

    // 4. drain set / status / unset
    const drainSetRes = await runCli(
      ['drain', 'set', 'acct-alpha', '--reason', 'maintenance', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(drainSetRes.code, 0, `drain set stderr: ${drainSetRes.stderr}`);
    assert.equal(JSON.parse(drainSetRes.stdout).ok, true);

    const drainStatusRes = await runCli(['drain', 'status', '--url', fx.baseUrl, '--json'], { env: fx.env });
    assert.equal(drainStatusRes.code, 0, `drain status stderr: ${drainStatusRes.stderr}`);
    const drainStatusJson = JSON.parse(drainStatusRes.stdout);
    const alphaDrain = Object.values(drainStatusJson.accounts || {}).find(
      (entry) => entry?.name === 'acct-alpha' || entry?.key === 'acct-id-1',
    );
    assert.ok(alphaDrain, `Expected acct-alpha in drain status: ${drainStatusRes.stdout}`);
    assert.equal(alphaDrain.draining, true);
    assert.equal(alphaDrain.reason, 'maintenance');

    const drainUnsetRes = await runCli(
      ['drain', 'unset', 'acct-alpha', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(drainUnsetRes.code, 0, `drain unset stderr: ${drainUnsetRes.stderr}`);
    assert.equal(JSON.parse(drainUnsetRes.stdout).ok, true);

    // 5. accounts bulk probe (including flags before `bulk` subcommand)
    const bulkRes = await runCli(
      ['accounts', '--url', fx.baseUrl, 'bulk', 'probe', '--accounts', 'acct-alpha', '--json'],
      { env: fx.env },
    );
    assert.equal(bulkRes.code, 0, `accounts bulk probe stderr: ${bulkRes.stderr}`);
    const bulkJson = JSON.parse(bulkRes.stdout);
    assert.equal(bulkJson.ok, true);
    assert.deepEqual(fx.probedAccounts, ['acct-alpha']);

    // 6. workstation status & sync-manifest (zero master key, refusal of primary/__primary__)
    const wsStatusRes = await runCli(['workstation', 'status', '--url', fx.baseUrl, '--json'], { env: fx.env });
    assert.equal(wsStatusRes.code, 0, `workstation status stderr: ${wsStatusRes.stderr}`);
    const wsStatusJson = JSON.parse(wsStatusRes.stdout);
    assert.equal(wsStatusJson.ok, true);
    assert.equal(wsStatusJson.summary.total, 2);
    assert.ok(!wsStatusRes.stdout.includes(fx.adminKey));
    assert.ok(!wsStatusRes.stdout.includes(fx.relayKey));

    const wsManifestRes = await runCli(
      ['workstation', 'sync-manifest', '--url', fx.baseUrl, '--json'],
      { env: fx.env },
    );
    assert.equal(wsManifestRes.code, 0, `workstation sync-manifest stderr: ${wsManifestRes.stderr}`);
    const wsManifestJson = JSON.parse(wsManifestRes.stdout);
    assert.equal(wsManifestJson.ok, true);
    assert.equal(wsManifestJson.readOnly, true);
    assert.ok(!wsManifestRes.stdout.includes(fx.adminKey));
    assert.ok(!wsManifestRes.stdout.includes(fx.relayKey));

    for (const forbiddenTarget of ['primary', '__primary__']) {
      const refuseRes = await runCli(
        ['workstation', 'sync-manifest', '--names', forbiddenTarget, '--url', fx.baseUrl, '--json'],
        { env: fx.env },
      );
      assert.notEqual(refuseRes.code, 0, `sync-manifest must refuse ${forbiddenTarget}`);
      const refuseJson = JSON.parse(refuseRes.stdout);
      assert.equal(refuseJson.ok, false);
    }
  });

  it('enforces security refusals: non-loopback HTTP, argv secrets (no echo), and import --json <payload> compatibility', async (t) => {
    const fx = await startLiveFixture(t);

    // 1. Non-loopback HTTP refusal
    const httpRefuse = await runCli(
      ['status', '--url', 'http://remote.example.com', '--json'],
      { env: fx.env },
    );
    assert.notEqual(httpRefuse.code, 0);
    const httpErrJson = JSON.parse(httpRefuse.stdout);
    assert.equal(httpErrJson.ok, false);
    assert.equal(httpErrJson.code, 'HTTPS_REQUIRED');
    assert.match(httpRefuse.stderr, /HTTPS/i);

    // 2. Argv secret refusal (zero echo of secret value on stdout or stderr)
    const secretVal = 'secret-leak-NEVER-ECHO-4242';
    const argvRefuse = await runCli(
      ['keys', 'list', '--url', fx.baseUrl, '--api-key', secretVal],
      { env: fx.env },
    );
    assert.notEqual(argvRefuse.code, 0);
    assert.ok(!argvRefuse.stdout.includes(secretVal), 'stdout must never echo argv secret');
    assert.ok(!argvRefuse.stderr.includes(secretVal), 'stderr must never echo argv secret');
    assert.match(argvRefuse.stderr, /Refusing secret in CLI arguments/i);

    // 3. import --json '{"invalid":true}' preserves legacy input-payload semantics
    const importRes = await runCli(['import', '--json', '{"invalid":true}'], { env: fx.env });
    assert.notEqual(importRes.code, 0);
    assert.match(importRes.stderr, /accessToken/i);
  });
});
