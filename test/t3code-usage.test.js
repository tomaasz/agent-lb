import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildT3CodeUsageResponse } from '../src/t3code-usage.js';
import { AccountManager } from '../src/account-manager.js';
import { AgyAccountStore } from '../src/agy-accounts.js';
import { createProxyServer } from '../src/server.js';

const PROVIDER_INSTANCE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const ALLOWED_KINDS = new Set(['session', 'weekly', 'monthly', 'other']);

function assertValidT3CodeQuotaPayload(payload) {
  assert.equal(payload.version, 1);
  assert.ok(Array.isArray(payload.accounts));
  for (const acc of payload.accounts) {
    assert.equal(typeof acc.id, 'string');
    assert.ok(acc.id.trim().length > 0);
    assert.equal(typeof acc.label, 'string');
    assert.ok(acc.label.trim().length > 0);
    if (acc.providerInstanceId !== undefined) {
      assert.match(acc.providerInstanceId, PROVIDER_INSTANCE_ID_RE);
    }
    assert.ok(Array.isArray(acc.windows));
    assert.ok(acc.windows.length > 0);
    for (const w of acc.windows) {
      assert.equal(typeof w.id, 'string');
      assert.ok(w.id.trim().length > 0);
      assert.ok(ALLOWED_KINDS.has(w.kind), `unexpected window kind: ${w.kind}`);
      assert.equal(typeof w.label, 'string');
      assert.ok(w.label.trim().length > 0);
      assert.equal(typeof w.usedPercent, 'number');
      assert.ok(w.usedPercent >= 0 && w.usedPercent <= 100, `usedPercent out of range: ${w.usedPercent}`);
      if (w.resetsAt !== undefined) {
        assert.equal(typeof w.resetsAt, 'string');
        assert.ok(!Number.isNaN(Date.parse(w.resetsAt)), `invalid ISO date: ${w.resetsAt}`);
      }
    }
  }
}

async function startServer(t, accounts, config, hooks = {}) {
  const am = new AccountManager(accounts);
  for (let i = 0; i < accounts.length; i++) {
    if (accounts[i]?.quota) {
      Object.assign(am.accounts[i].quota, accounts[i].quota);
    }
  }
  const server = createProxyServer(am, {
    agy: { enabled: false },
    autoHealthCheck: { enabled: false },
    ...config,
  }, hooks);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { server, port: server.address().port, base: `http://127.0.0.1:${server.address().port}` };
}

function httpRequest({ port, path, method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('src/t3code-usage.js unit behavior', () => {
  it('aggregates Claude (tier-weighted), Codex, AGY, and client USD budgets without leaking PII', () => {
    const now = Date.parse('2026-12-06T12:00:00.000Z');
    const reset5hEarly = Date.parse('2026-12-06T15:00:00.000Z');
    const reset5hLate = Date.parse('2026-12-06T16:30:00.000Z');
    const reset7d = Date.parse('2026-12-12T00:00:00.000Z');

    const payload = buildT3CodeUsageResponse({
      now,
      accountStatus: {
        accounts: [
          {
            name: 'secret-claude-max',
            email: 'alice@private.example',
            provider: 'anthropic',
            type: 'oauth',
            rateLimitTier: 'default_claude_max_20x',
            disabled: false,
            status: 'active',
            unavailable: null,
            quota: {
              unified5h: 0.5,
              unified5hReset: reset5hLate,
              unified7d: 0.2,
              unified7dReset: reset7d,
            },
          },
          {
            name: 'secret-claude-pro',
            email: 'bob@private.example',
            provider: 'anthropic',
            type: 'oauth',
            rateLimitTier: 'default_claude_ai',
            disabled: false,
            status: 'idle',
            unavailable: 'quota',
            quota: {
              unified5h: 1.0,
              unified5hReset: reset5hEarly,
              unified7d: 0.8,
              unified7dReset: reset7d,
            },
          },
          {
            name: 'disabled-claude',
            email: 'disabled@private.example',
            provider: 'anthropic',
            disabled: true,
            status: 'idle',
            quota: { unified5h: 0.0, unified5hReset: reset5hEarly },
          },
          {
            name: 'codex-1',
            email: 'codex@private.example',
            provider: 'codex',
            type: 'oauth',
            disabled: false,
            status: 'active',
            unavailable: null,
            quota: {
              unified5h: 0.3,
              unified5hReset: reset5hEarly,
              unified7d: 0.1,
              unified7dReset: reset7d,
            },
          },
        ],
      },
      agyAccounts: [
        {
          id: 'agy-1',
          email: 'gemini@private.example',
          enabled: true,
          status: 'active',
          quotaGroups: [
            {
              id: 'gemini',
              readings: [
                { slot: 'fiveHour', remaining: 0.6, resetAt: reset5hEarly, stale: false },
                { slot: 'weekly', remaining: 0.75, resetAt: reset7d, stale: false },
              ],
            },
          ],
        },
      ],
      clientBudget: {
        name: 'workstation-1',
        dailyCostUsd: 2.5,
        maxDailyUsd: 10,
        monthlyCostUsd: 45,
        maxMonthlyUsd: 100,
      },
    });

    assertValidT3CodeQuotaPayload(payload);
    const serialized = JSON.stringify(payload);
    assert.ok(!serialized.includes('alice@private.example'));
    assert.ok(!serialized.includes('bob@private.example'));
    assert.ok(!serialized.includes('codex@private.example'));
    assert.ok(!serialized.includes('gemini@private.example'));
    assert.ok(!serialized.includes('secret-claude-max'));

    assert.equal(payload.accounts.length, 4);

    const claude = payload.accounts.find((a) => a.id === 'agentlb-claude');
    assert.ok(claude);
    assert.equal(claude.providerInstanceId, 'claudeAgent');
    assert.equal(claude.label, 'AgentLB · Claude (1/2 ready)');
    // Weighted 5h: (20*0.5 + 1*1.0) / 21 = 11/21 = 52.38% -> 52.4%
    assert.equal(claude.windows[0].id, 'session-5h');
    assert.equal(claude.windows[0].kind, 'session');
    assert.equal(claude.windows[0].usedPercent, 52.4);
    assert.equal(claude.windows[0].resetsAt, new Date(reset5hEarly).toISOString());
    // Weighted 7d: (20*0.2 + 1*0.8) / 21 = 4.8/21 = 22.857% -> 22.9%
    assert.equal(claude.windows[1].id, 'weekly-7d');
    assert.equal(claude.windows[1].usedPercent, 22.9);

    const codex = payload.accounts.find((a) => a.id === 'agentlb-codex');
    assert.ok(codex);
    assert.equal(codex.providerInstanceId, 'codex');
    assert.equal(codex.windows[0].usedPercent, 30);
    assert.equal(codex.windows[1].usedPercent, 10);

    const agy = payload.accounts.find((a) => a.id === 'agentlb-agy');
    assert.ok(agy);
    assert.equal(agy.providerInstanceId, 'antigravity');
    assert.equal(agy.windows[0].usedPercent, 40);
    assert.equal(agy.windows[1].usedPercent, 25);

    const budget = payload.accounts.find((a) => a.id === 'agentlb-budget');
    assert.ok(budget);
    assert.equal(budget.providerInstanceId, undefined);
    assert.equal(budget.windows[0].usedPercent, 25);
    assert.equal(budget.windows[0].resetsAt, '2026-12-07T00:00:00.000Z');
    assert.equal(budget.windows[1].kind, 'monthly');
    assert.equal(budget.windows[1].usedPercent, 45);
    assert.equal(budget.windows[1].resetsAt, '2027-01-01T00:00:00.000Z');
  });

  it('enforces allowedProviders and validates custom providerInstanceId query params', () => {
    const now = Date.parse('2026-12-06T12:00:00.000Z');
    const reset = Date.parse('2026-12-06T15:00:00.000Z');
    const query = new URLSearchParams({
      claudeInstanceId: 'agentlb-claude',
      codexInstanceId: 'none',
      agyInstanceId: 'invalid id with spaces!',
    });

    const payload = buildT3CodeUsageResponse({
      now,
      query,
      clientEntry: { name: 'codex-only', allowedProviders: ['codex'] },
      accountStatus: {
        accounts: [
          {
            provider: 'anthropic',
            disabled: false,
            status: 'active',
            unavailable: null,
            quota: { unified5h: 0.5, unified5hReset: reset },
          },
          {
            provider: 'codex',
            disabled: false,
            status: 'active',
            unavailable: null,
            quota: { unified5h: 0.25, unified5hReset: reset },
          },
        ],
      },
      agyAccounts: [
        {
          enabled: true,
          status: 'active',
          quotaGroups: [{ id: 'gemini', readings: [{ slot: 'fiveHour', remaining: 0.5, resetAt: reset, stale: false }] }],
        },
      ],
    });

    assertValidT3CodeQuotaPayload(payload);
    assert.equal(payload.accounts.length, 1);
    assert.equal(payload.accounts[0].id, 'agentlb-codex');
    assert.equal(payload.accounts[0].providerInstanceId, undefined);

    // Invalid agyInstanceId falls back to 'antigravity' when permitted
    const payloadAll = buildT3CodeUsageResponse({
      now,
      query,
      accountStatus: {
        accounts: [
          {
            provider: 'anthropic',
            disabled: false,
            status: 'active',
            unavailable: null,
            quota: { unified5h: 0.5, unified5hReset: reset },
          },
        ],
      },
      agyAccounts: [
        {
          enabled: true,
          status: 'active',
          quotaGroups: [{ id: 'gemini', readings: [{ slot: 'fiveHour', remaining: 0.5, resetAt: reset, stale: false }] }],
        },
      ],
    });
    assertValidT3CodeQuotaPayload(payloadAll);
    assert.equal(payloadAll.accounts.find((a) => a.id === 'agentlb-claude').providerInstanceId, 'agentlb-claude');
    assert.equal(payloadAll.accounts.find((a) => a.id === 'agentlb-agy').providerInstanceId, 'antigravity');
  });
});

describe('T3 Code HTTP endpoints & setup asset serving', () => {
  it('serves GET/HEAD /api/t3code/usage and /t3code/usage with auth enforcement and provider scoping', async (t) => {
    const futureReset = Date.now() + 3_600_000;
    const claudeAccount = {
      name: 'claude-main',
      email: 'claude-secret@example.com',
      provider: 'anthropic',
      type: 'oauth',
      rateLimitTier: 'default_claude_max_5x',
      quota: { unified5h: 0.4, unified5hReset: futureReset },
    };
    const codexAccount = {
      name: 'codex-main',
      email: 'codex-secret@example.com',
      provider: 'codex',
      type: 'oauth',
      quota: { unified5h: 0.65, unified5hReset: futureReset },
    };

    const { port } = await startServer(t, [claudeAccount, codexAccount], {
      proxy: {
        apiKey: 'tc-admin-master',
        clientKeys: [
          {
            name: 't3-claude-station',
            key: 'tc-claude-only',
            allowedProviders: ['anthropic'],
            maxDailyUsd: 25,
          },
        ],
      },
    });

    // Reject invalid Bearer even on loopback
    const bad = await httpRequest({
      port,
      path: '/api/t3code/usage',
      headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer tc-wrong-key' },
    });
    assert.equal(bad.status, 401);

    // Valid restricted station key sees only Claude + its own budget
    const scoped = await httpRequest({
      port,
      path: '/api/t3code/usage?claudeInstanceId=t3-work',
      headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer tc-claude-only' },
    });
    assert.equal(scoped.status, 200);
    assert.equal(scoped.headers['cache-control'], 'no-store');
    const scopedJson = JSON.parse(scoped.body);
    assertValidT3CodeQuotaPayload(scopedJson);
    assert.deepEqual(
      scopedJson.accounts.map((a) => a.id),
      ['agentlb-claude', 'agentlb-budget'],
    );
    assert.equal(scopedJson.accounts[0].providerInstanceId, 't3-work');
    assert.ok(!scoped.body.includes('claude-secret@example.com'));

    // Alias /t3code/usage with admin key returns both pools
    const alias = await httpRequest({
      port,
      path: '/t3code/usage',
      headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer tc-admin-master' },
    });
    assert.equal(alias.status, 200);
    const aliasJson = JSON.parse(alias.body);
    assertValidT3CodeQuotaPayload(aliasJson);
    assert.deepEqual(
      aliasJson.accounts.map((a) => a.id),
      ['agentlb-claude', 'agentlb-codex'],
    );

    // HEAD returns 200 with empty body
    const head = await httpRequest({
      port,
      path: '/api/t3code/usage',
      method: 'HEAD',
      headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer tc-admin-master' },
    });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
  });

  it('includes live AGY pool quotas in GET /api/t3code/usage via buildAgyQuotaStatus when AGY is enabled', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-agy-usage-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const accountsPath = path.join(tmpDir, 'agy-accounts.json');
    const now = Date.now();
    const reset5h = now + 2 * 3_600_000;
    const reset7d = now + 5 * 86_400_000;

    const jwtPayload = Buffer.from(JSON.stringify({ email: 'agy-secret@example.com', sub: 'sub-1' })).toString('base64url');
    const agyStore = new AgyAccountStore(accountsPath, () => now);
    const added = agyStore.upsert({
      token: { access_token: 'secret-tok', refresh_token: 'secret-ref' },
      id_token: `eyJhbGciOiJub25lIn0.${jwtPayload}.sig`,
    });
    const snap = agyStore.snapshot(added.id);
    assert.ok(snap);
    agyStore.applyDiagnostics(snap.id, snap.version, {
      status: 'available',
      checkedAt: now,
      telemetry: {
        quotaSummary: {
          observedAt: now,
          data: [
            { id: 'gemini-5h', groupName: 'Gemini 5h', remainingFraction: 0.6, resetAt: reset5h },
            { id: 'gemini-7d', groupName: 'Gemini Weekly', remainingFraction: 0.85, resetAt: reset7d },
          ],
        },
      },
    });

    const { port } = await startServer(
      t,
      [],
      {
        proxy: { apiKey: 'tc-agy-admin' },
        agy: { enabled: true, accountsPath },
      },
      { agyStore },
    );

    const res = await httpRequest({
      port,
      path: '/api/t3code/usage?agyInstanceId=my-agy',
      headers: { Host: `127.0.0.1:${port}`, Authorization: 'Bearer tc-agy-admin' },
    });
    assert.equal(res.status, 200);
    assert.ok(!res.body.includes('agy-secret@example.com'));
    assert.ok(!res.body.includes('secret-tok'));
    const body = JSON.parse(res.body);
    assertValidT3CodeQuotaPayload(body);
    const agyEntry = body.accounts.find((a) => a.id === 'agentlb-agy');
    assert.ok(agyEntry, 'live /api/t3code/usage must include agentlb-agy when AGY store has quota telemetry');
    assert.equal(agyEntry.providerInstanceId, 'my-agy');
    assert.equal(agyEntry.label, 'AgentLB · Antigravity (1/1 ready)');
    assert.equal(agyEntry.windows.find((w) => w.kind === 'session').usedPercent, 40);
    assert.equal(agyEntry.windows.find((w) => w.kind === 'weekly').usedPercent, 15);
  });

  it('serves /t3code-setup.{sh,ps1} and /t3-setup.{sh,ps1} with origin baked & common inlined, rejects .js, and wires dashboard UI', async (t) => {
    const { port } = await startServer(t, [], {
      proxy: { apiKey: 'tc-admin-setup' },
    });
    const host = `127.0.0.1:${port}`;

    for (const p of ['/t3code-setup.sh', '/t3-setup.sh']) {
      const res = await httpRequest({ port, path: p, headers: { Host: host } });
      assert.equal(res.status, 200, `${p} must return 200`);
      assert.ok(res.body.includes(`http://${host}`), `${p} must bake origin`);
      assert.ok(!res.body.includes('__AGENT_LB_URL__'), `${p} must replace __AGENT_LB_URL__`);
      assert.ok(res.body.includes('agentlb_require_url'), `${p} must inline common.sh`);
    }

    for (const p of ['/t3code-setup.ps1', '/t3-setup.ps1']) {
      const res = await httpRequest({ port, path: p, headers: { Host: host } });
      assert.equal(res.status, 200, `${p} must return 200`);
      assert.ok(res.body.includes(`http://${host}`), `${p} must bake origin`);
      assert.ok(res.body.includes('Resolve-AgentLbUrl'), `${p} must inline common.ps1`);
    }

    // PowerShell User-Agent without extension gets .ps1
    const psAuto = await httpRequest({
      port,
      path: '/t3code-setup',
      headers: { Host: host, 'User-Agent': 'Mozilla/5.0 WindowsPowerShell/5.1.19041' },
    });
    assert.equal(psAuto.status, 200);
    assert.ok(psAuto.body.includes('Resolve-AgentLbUrl'));

    // Unsupported extension returns 404
    const jsRes = await httpRequest({ port, path: '/t3code-setup.js', headers: { Host: host } });
    assert.equal(jsRes.status, 404);

    // Dashboard includes T3 Code quick tool and setup modal entries
    const dash = await httpRequest({ port, path: '/dashboard', headers: { Host: host } });
    assert.equal(dash.status, 200);
    assert.ok(dash.body.includes('btnQuickToolT3Code'));
    assert.ok(dash.body.includes('cmdSetupT3Code'));
    assert.ok(dash.body.includes('cmdSetupT3CodePs'));
    assert.ok(dash.body.includes("t3code: '/t3code-setup'"));
  });
});
