import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { ClientUsageTracker } from '../src/client-usage.js';
import { sanitizeStatusForViewer, sanitizeAgyForViewer } from '../src/viewer-sanitizer.js';
import { renderDashboardHtml } from '../src/dashboard.js';

function extractCookie(res) {
  const raw = res.headers.get('set-cookie') || '';
  return raw.split(';')[0];
}

test('viewer sanitizers strip all PII, raw error text, other clients, URLs, and fleet totals', () => {
  const clientUsage = new ClientUsageTracker();
  clientUsage.record('stacja-janka', { inputTokens: 1200, outputTokens: 300 });
  clientUsage.record('other-station', { inputTokens: 99999, outputTokens: 88888 });

  const rawStatus = {
    currentAccount: 'real-codex@private.example',
    currentByProvider: {
      anthropic: 'real-claude@private.example',
      codex: 'real-codex@private.example',
    },
    defaultTarget: 'real-codex@private.example',
    sessions: { active: 3, known: 10, items: [{ id: 'sess-secret', client: 'other-station' }] },
    server: { uptimeSeconds: 420 },
    clients: { 'other-station': { requests: 50 }, 'stacja-janka': { requests: 1 } },
    usageDimensions: { project: { 'secret-repo': { requests: 9 } } },
    accounts: [
      {
        id: 'acc-1',
        name: 'real-claude@private.example',
        provider: 'anthropic',
        type: 'oauth',
        email: 'real-claude@private.example',
        orgName: 'Secret Org LLC',
        priority: 0,
        unavailable: 'entitlement',
        lastError: { reason: 'entitlement', status: 403, error: 'Org block for real-claude@private.example' },
        lastTest: { ok: false, durationMs: 123, error: 'Failed for real-claude@private.example' },
        quota: { unified5h: 0.4, unified7d: 0.8, spend: { usedMinor: 12345, limitMinor: 50000 } },
        usage: { totalRequests: 500, totalInputTokens: 999999 },
      },
      {
        id: 'acc-2',
        name: 'real-codex@private.example',
        provider: 'codex',
        type: 'oauth',
        email: 'real-codex@private.example',
        priority: 0,
        unavailable: null,
        quota: { unified5h: 0.2, unified7d: 0.5 },
        usage: { totalRequests: 300 },
      },
    ],
  };

  const config = {
    proxy: {
      clientKeys: [
        { name: 'stacja-janka', key: 'tc-secret-janek-key', maxDailyTokens: 250000, maxMonthlyTokens: 5000000, allowedProviders: ['codex', 'agy'] },
        { name: 'other-station', key: 'tc-secret-other-key' },
      ],
    },
  };

  const out = sanitizeStatusForViewer(rawStatus, {
    clientUsage,
    config,
    viewerUser: { username: 'janek', clientName: 'stacja-janka' },
  });
  const serialized = JSON.stringify(out);

  assert.equal(out.viewerMode, true);
  assert.equal(out.currentAccount, 'Codex #1');
  assert.deepEqual(out.currentByProvider, { anthropic: 'Claude #1', codex: 'Codex #1' });
  assert.equal(out.accounts[0].name, 'Claude #1');
  assert.equal(out.accounts[1].name, 'Codex #1');
  assert.equal(out.viewerUsage.linked, true);
  assert.equal(out.viewerUsage.clientName, 'stacja-janka');
  assert.equal(out.viewerUsage.totalTokens, 1500);
  assert.equal(out.viewerUsage.dailyTokens, 1500);
  assert.equal(out.viewerUsage.monthlyTokens, 1500);
  assert.equal(out.viewerUsage.limits.maxDailyTokens, 250000);
  assert.equal(out.viewerUsage.limits.maxMonthlyTokens, 5000000);
  assert.doesNotMatch(serialized, /real-claude@private\.example/);
  assert.doesNotMatch(serialized, /real-codex@private\.example/);
  assert.doesNotMatch(serialized, /Secret Org LLC/);
  assert.doesNotMatch(serialized, /other-station/);
  assert.doesNotMatch(serialized, /tc-secret-/);
  assert.doesNotMatch(serialized, /sess-secret/);
  assert.doesNotMatch(serialized, /secret-repo/);
  assert.doesNotMatch(serialized, /12345/);

  const agyOut = sanitizeAgyForViewer({
    enabled: true,
    visible: true,
    pinned: 'agy-111111111111',
    models: ['gemini-4-neon-low'],
    events: [{ accountId: 'agy-111111111111', client: 'other-station' }],
    queue: [{ accountId: 'agy-111111111111', clients: ['other-station'] }],
    accounts: [
      {
        id: 'agy-111111111111',
        email: 'secret-agy@private.example',
        name: 'My Private AGY',
        enabled: true,
        pinned: true,
        usedBy: ['other-station'],
        busy: 1,
        stats: { requests: 4200, inputTokens: 100000, outputTokens: 50000 },
        subscription: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
        health: { reason: 'validation_required', validationUrl: 'https://accounts.google.com/secret-verify' },
        diagnostics: {
          status: 'available',
          validationUrl: 'https://accounts.google.com/secret-verify',
          telemetry: {
            plan: { data: { label: 'ultra', credits: [{ type: 'GOOGLE_ONE_AI', amount: '99999' }] } },
            quotaSummary: { observedAt: Date.now(), data: [{ id: 'gemini-5h', groupName: 'Gemini', remainingFraction: 0.9 }] },
          },
        },
      },
    ],
  });
  const agySerialized = JSON.stringify(agyOut);
  assert.equal(agyOut.accounts[0].name, 'AGY #1');
  assert.equal(agyOut.accounts[0].email, '');
  assert.equal(agyOut.pinned, 'viewer-agy-1');
  assert.deepEqual(agyOut.accounts[0].usedBy, []);
  assert.equal(agyOut.accounts[0].stats.requests, 0);
  assert.doesNotMatch(agySerialized, /secret-agy@private\.example/);
  assert.doesNotMatch(agySerialized, /My Private AGY/);
  assert.doesNotMatch(agySerialized, /other-station/);
  assert.doesNotMatch(agySerialized, /secret-verify/);
  assert.doesNotMatch(agySerialized, /99999/);
});

test('viewer role end-to-end: admin CRUD, login, anonymized reads, strict 403 RBAC, and instant revocation', async () => {
  const prevConfigEnv = process.env.AGENT_LB_CONFIG;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlb-viewer-test-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  process.env.AGENT_LB_CONFIG = cfgPath;
  const config = {
    proxy: {
      apiKey: 'tc-admin-master-secret',
      webAuth: { username: 'admin', users: [] },
      clientKeys: [
        { name: 'stacja-janka', key: 'tc-janek-api-key', maxTokens: 1000000 },
        { name: 'stacja-inna', key: 'tc-inna-api-key' },
      ],
    },
    agy: { enabled: true, checksEnabled: false },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2));

  const clientUsage = new ClientUsageTracker();
  clientUsage.record('stacja-janka', { inputTokens: 400, outputTokens: 100 });
  clientUsage.record('stacja-inna', { inputTokens: 77777, outputTokens: 11111 });

  const am = new AccountManager([
    { name: 'claude-secret@example.invalid', provider: 'anthropic', type: 'oauth', accessToken: 'tok-c', priority: 0 },
    { name: 'codex-secret@example.invalid', provider: 'codex', type: 'oauth', accessToken: 'tok-x', priority: 0 },
  ], 0.98);

  const mockAgyStore = {
    data: { pinned: 'agy-111111111111' },
    list: () => [{
      id: 'agy-111111111111',
      email: 'agy-secret@example.invalid',
      enabled: true,
      pinned: true,
      usedBy: ['stacja-inna'],
      stats: { requests: 1234, inputTokens: 50000, outputTokens: 10000 },
    }],
  };
  const mockAgyCatalog = {
    list: async () => [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low' }],
    accountSummary: () => ({ models: ['gemini-4-neon-low'], available: true, stale: false }),
  };

  const server = createProxyServer(
    am,
    config,
    {
      agyStore: mockAgyStore,
      agyPool: { busy: () => 0, stopAll: () => {} },
      agyModels: mockAgyCatalog,
      agyChecks: { start() {}, stop() {} },
    },
    null,
    clientUsage,
    null,
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'x-api-key': 'tc-admin-master-secret', 'content-type': 'application/json' };

  try {
    // 1. Admin creates a viewer account linked to stacja-janka
    const createWeak = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'janek', password: 'short', clientName: 'stacja-janka' }),
    });
    assert.equal(createWeak.status, 400);

    const createReserved = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'admin', password: 'StrongViewerPassword123!' }),
    });
    assert.equal(createReserved.status, 409);

    const createRes = await fetch(`${base}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'janek', password: 'StrongViewerPassword123!', clientName: 'stacja-janka' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.ok, true);
    assert.equal(created.user.username, 'janek');
    assert.equal(created.user.clientName, 'stacja-janka');
    assert.equal(created.user.passwordHash, undefined, 'never expose passwordHash');
    assert.equal(created.user.loginCount, 0);
    assert.equal(created.user.lastLoginAt, null);

    const listRes = await fetch(`${base}/api/users`, { headers: { 'x-api-key': 'tc-admin-master-secret' } });
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    assert.equal(listed.users.length, 1);
    assert.equal(listed.users[0].passwordHash, undefined);
    assert.equal(listed.users[0].loginCount, 0);
    assert.equal(listed.users[0].lastLoginAt, null);

    // Failed login must NOT increment loginCount or set lastLoginAt
    const badLoginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'janek', password: 'WrongViewerPassword123!' }),
    });
    assert.equal(badLoginRes.status, 401);
    const listAfterBad = await (await fetch(`${base}/api/users`, { headers: { 'x-api-key': 'tc-admin-master-secret' } })).json();
    assert.equal(listAfterBad.users[0].loginCount, 0);
    assert.equal(listAfterBad.users[0].lastLoginAt, null);

    // 2. Viewer logs in with username + password
    const beforeFirstLogin = Date.now();
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'janek', password: 'StrongViewerPassword123!' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.equal(loginJson.role, 'viewer');
    assert.equal(loginJson.username, 'janek');
    assert.equal(loginJson.clientName, 'stacja-janka');
    const viewerCookie = extractCookie(loginRes);
    assert.ok(viewerCookie.startsWith('agentlb_session='));

    const listAfterFirst = await (await fetch(`${base}/api/users`, { headers: { 'x-api-key': 'tc-admin-master-secret' } })).json();
    assert.equal(listAfterFirst.users[0].loginCount, 1);
    assert.equal(typeof listAfterFirst.users[0].lastLoginAt, 'number');
    assert.ok(listAfterFirst.users[0].lastLoginAt >= beforeFirstLogin);
    const firstLoginAt = listAfterFirst.users[0].lastLoginAt;
    const diskAfterFirst = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(diskAfterFirst.proxy.webAuth.users[0].loginCount, 1);
    assert.equal(diskAfterFirst.proxy.webAuth.users[0].lastLoginAt, firstLoginAt);

    // 3. /api/auth/verify respects viewer role even on 127.0.0.1 loopback
    const verifyRes = await fetch(`${base}/api/auth/verify`, { headers: { cookie: viewerCookie } });
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.role, 'viewer');
    assert.equal(verifyJson.username, 'janek');

    // 4. Viewer reads anonymized /agent-lb/status, /agent-lb/api/status, and /agent-lb/api/agy/accounts
    const statusRes = await fetch(`${base}/agent-lb/status?compact=1`, { headers: { cookie: viewerCookie } });
    assert.equal(statusRes.status, 200);
    const statusText = await statusRes.text();
    const statusJson = JSON.parse(statusText);
    assert.equal(statusJson.viewerMode, true);
    assert.equal(statusJson.viewerUsage.clientName, 'stacja-janka');
    assert.equal(statusJson.viewerUsage.totalTokens, 500);
    assert.doesNotMatch(statusText, /claude-secret@example\.invalid/);
    assert.doesNotMatch(statusText, /codex-secret@example\.invalid/);
    assert.doesNotMatch(statusText, /stacja-inna/);
    assert.doesNotMatch(statusText, /tc-janek-api-key/);

    const prefixedStatusRes = await fetch(`${base}/agent-lb/api/status`, { headers: { cookie: viewerCookie } });
    assert.equal(prefixedStatusRes.status, 200);
    const prefixedStatusJson = await prefixedStatusRes.json();
    assert.equal(prefixedStatusJson.viewerMode, true);

    const agyRes = await fetch(`${base}/agent-lb/api/agy/accounts`, { headers: { cookie: viewerCookie } });
    assert.equal(agyRes.status, 200);
    const agyText = await agyRes.text();
    const agyJson = JSON.parse(agyText);
    assert.equal(agyJson.viewerMode, true);
    assert.equal(agyJson.accounts[0].name, 'AGY #1');
    assert.doesNotMatch(agyText, /agy-secret@example\.invalid/);
    assert.doesNotMatch(agyText, /stacja-inna/);

    // 5. Hard RBAC: viewer cookie gets 403 on ALL admin & data-plane endpoints
    const forbiddenChecks = [
      ['GET', '/api/keys'],
      ['GET', '/api/users'],
      ['POST', '/api/users'],
      ['POST', '/api/accounts/reorder'],
      ['POST', '/api/test/chat'],
      ['POST', '/api/system/reboot'],
      ['POST', '/api/agy/accounts/pin'],
      ['GET', '/api/workstations/status'],
      ['GET', '/api/alerts'],
      ['POST', '/v1/messages'],
      ['GET', '/agy/credential'],
    ];
    for (const [method, urlPath] of forbiddenChecks) {
      const r = await fetch(`${base}${urlPath}`, {
        method,
        headers: { cookie: viewerCookie, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      assert.equal(r.status, 403, `viewer must receive 403 on ${method} ${urlPath}, got ${r.status}`);
    }

    // 6. Instant revocation on password rotation
    const rotRes = await fetch(`${base}/api/users/update`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'janek', password: 'RotatedViewerPassword999!' }),
    });
    assert.equal(rotRes.status, 200);
    const rotJson = await rotRes.json();
    assert.equal(rotJson.user.loginCount, 1, 'update must preserve loginCount');
    assert.equal(rotJson.user.lastLoginAt, firstLoginAt, 'update must preserve lastLoginAt');

    // Old viewer cookie is IMMEDIATELY invalidated (401 + logout cookie), even on 127.0.0.1 loopback
    const verifyAfterRot = await fetch(`${base}/api/auth/verify`, {
      headers: { cookie: viewerCookie },
    });
    assert.equal(verifyAfterRot.status, 401, 'old viewer cookie must return 401 after password change even on loopback');
    assert.match(verifyAfterRot.headers.get('set-cookie') || '', /agentlb_session=;/);

    // Login with new password works and increments loginCount to 2
    const loginNew = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'janek', password: 'RotatedViewerPassword999!' }),
    });
    assert.equal(loginNew.status, 200);
    const newViewerCookie = extractCookie(loginNew);

    const listAfterSecond = await (await fetch(`${base}/api/users`, { headers: { 'x-api-key': 'tc-admin-master-secret' } })).json();
    assert.equal(listAfterSecond.users[0].loginCount, 2);
    assert.ok(listAfterSecond.users[0].lastLoginAt >= firstLoginAt);
    const diskAfterSecond = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(diskAfterSecond.proxy.webAuth.users[0].loginCount, 2);
    assert.equal(diskAfterSecond.proxy.webAuth.users[0].lastLoginAt, listAfterSecond.users[0].lastLoginAt);

    // Disabling viewer revokes cookie and blocks login
    const disableRes = await fetch(`${base}/api/users/update`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'janek', disabled: true }),
    });
    assert.equal(disableRes.status, 200);

    const loginDisabled = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'janek', password: 'RotatedViewerPassword999!' }),
    });
    assert.equal(loginDisabled.status, 401);
    const verifyDisabled = await fetch(`${base}/api/auth/verify`, {
      headers: { cookie: newViewerCookie },
    });
    assert.equal(verifyDisabled.status, 401);

    // Deleting viewer removes from list
    const delRes = await fetch(`${base}/api/users/delete`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ username: 'janek' }),
    });
    assert.equal(delRes.status, 200);
    const listAfterDel = await (await fetch(`${base}/api/users`, { headers: { 'x-api-key': 'tc-admin-master-secret' } })).json();
    assert.equal(listAfterDel.users.length, 0);

    // Dashboard HTML contains viewer UI elements & admin viewer section
    const html = renderDashboardHtml();
    assert.ok(html.includes('id="viewerRoleBadge"'));
    assert.ok(html.includes('id="viewerStatsCard"'));
    assert.ok(html.includes('id="viewerUsersSection"'));
    assert.ok(html.includes('id="viewerUserAddForm"'));
  } finally {
    server.close();
    if (prevConfigEnv === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = prevConfigEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
