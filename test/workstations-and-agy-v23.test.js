import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { AccountManager } from '../src/account-manager.js';
import { AgyAccountStore, buildAgyQuotaStatus } from '../src/agy-accounts.js';
import { AgyWorkerPool } from '../src/agy-workers.js';
import { ClientUsageTracker } from '../src/client-usage.js';
import {
  buildWorkstationsStatus,
  buildWorkstationSyncManifest,
  computeWorkstationCanUseAgylb,
  handleWorkstationsControl,
} from '../src/control-workstations.js';
import { createProxyServer } from '../src/server.js';
import { renderStatus, renderWorkstationsSummary } from '../src/status-renderer.js';
import { RemoteAccountManager } from '../src/tui-remote.js';

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function makeAgyToken(email, access = 'ya29.secret-access-token') {
  return {
    token: {
      access_token: access,
      token_type: 'Bearer',
      refresh_token: `1//secret-refresh-${email}`,
      expiry: '2027-01-01T00:00:00Z',
    },
    auth_method: 'consumer',
    id_token: `hdr.${b64url({ email, sub: `sub-${email}` })}.sig`,
  };
}

describe('Phase 10 Plan 10-02: src/control-workstations.js unit coverage', () => {
  it('computeWorkstationCanUseAgylb matches relayPolicyAllowed across every policy dimension', () => {
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);

    assert.deepEqual(computeWorkstationCanUseAgylb(null, now), {
      canUseAgylb: false,
      agyRelayMode: 'api-only',
      skipReason: 'missing workstation entry',
    });

    assert.deepEqual(computeWorkstationCanUseAgylb({ name: 'ws-api', key: 'k-1234567890' }, now), {
      canUseAgylb: false,
      agyRelayMode: 'api-only',
      skipReason: 'allowCredentialRelay is not enabled',
    });

    const expiredRes = computeWorkstationCanUseAgylb({
      name: 'ws-exp',
      key: 'k-1234567890',
      allowCredentialRelay: true,
      expiresAt: new Date(now - 60_000).toISOString(),
    }, now);
    assert.equal(expiredRes.canUseAgylb, false);
    assert.equal(expiredRes.agyRelayMode, 'restricted');
    assert.match(expiredRes.skipReason, /expired/i);

    const restrictedCases = [
      { allowedModels: ['claude-sonnet-*'] },
      { allowedProviders: ['anthropic'] },
      { maxDailyTokens: 10000 },
      { maxMonthlyTokens: 50000 },
      { maxRpm: 30 },
      { maxConcurrentStreams: 2 },
      { routingPolicy: { accountPool: ['a1'] } },
    ];
    for (const policy of restrictedCases) {
      const res = computeWorkstationCanUseAgylb({
        name: 'ws-r',
        key: 'k-1234567890',
        allowCredentialRelay: true,
        ...policy,
      }, now);
      assert.equal(res.canUseAgylb, false, JSON.stringify(policy));
      assert.equal(res.agyRelayMode, 'restricted');
      assert.match(res.skipReason, /restricted by policy/i);
    }

    const okRes = computeWorkstationCanUseAgylb({
      name: 'ws-ok',
      key: 'k-1234567890',
      allowCredentialRelay: true,
      expiresAt: new Date(now + 86_400_000).toISOString(),
    }, now);
    assert.deepEqual(okRes, {
      canUseAgylb: true,
      agyRelayMode: 'allowed',
      skipReason: null,
    });
  });

  it('buildWorkstationsStatus joins usage, AGY station assignments, fleet summary, and never leaks secrets', () => {
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);
    const masterSecret = 'sk-master-SUPER-SECRET-9999';
    const rawWsKey1 = 'sk-ws1-RAW-SECRET-AAAA';
    const rawWsKey2 = 'sk-ws2-RAW-SECRET-BBBB';
    const rawWsKey3 = 'sk-ws3-RAW-SECRET-CCCC';

    const tracker = new ClientUsageTracker({ now: () => now - 10_000 });
    tracker.record('ws-active', { requests: 4, connections: 1, inputTokens: 100, outputTokens: 50 });

    const config = {
      proxy: {
        apiKey: masterSecret,
        clientKeys: [
          { name: '', key: 'ignored-no-name' },
          {
            name: 'ws-active',
            key: rawWsKey1,
            created: '2026-11-01T00:00:00Z',
            allowCredentialRelay: true,
          },
          {
            name: 'ws-agy-only',
            key: rawWsKey2,
            allowCredentialRelay: true,
            maxRpm: 15,
            allowedModels: ['claude-*'],
            allowedProviders: ['anthropic'],
            routingPolicy: { fallbackMode: 'auto' },
          },
          {
            name: 'ws-expired',
            key: rawWsKey3,
            allowCredentialRelay: true,
            expiresAt: now - 1000,
          },
          {
            name: 'ws-idle',
            key: 'sk-ws4-RAW-SECRET-DDDD',
            allowCredentialRelay: false,
          },
        ],
      },
    };

    const agyStoreStub = {
      stations: new Map([
        ['ws-active', { accountId: 'agy-111111111111', at: now - 5_000 }],
        ['ws-agy-only', { accountId: 'agy-missing', at: now - 1000 }],
      ]),
      list: () => [
        { id: 'agy-111111111111', email: 'one@example.com', name: 'AGY Alpha', enabled: true },
        { id: 'agy-222222222222', email: 'two@example.com', enabled: true, quotaUntil: now + 60_000 },
        { id: 'agy-333333333333', email: 'three@example.com', enabled: false },
        { id: 'agy-444444444444', email: 'four@example.com', enabled: true, diagnostics: { status: 'tos_violation' } },
        null,
      ],
    };

    const accountManagerStub = {
      accounts: [
        { id: 'a1', name: 'Active', status: 'active', disabled: false },
        { id: 'a2', name: 'Disabled', status: 'active', disabled: true },
        { id: 'a3', name: 'Draining', status: 'active', disabled: false, drain: { draining: true, manual: true } },
        { id: 'a4', name: 'CbOpen', status: 'active', disabled: false, circuitBreaker: { state: 'open', openFamilies: ['sonnet'] } },
        { id: 'a5', name: 'Errored', status: 'error', disabled: false, unavailable: 'error' },
        null,
      ],
    };

    const payload = buildWorkstationsStatus({
      config,
      clientUsage: tracker,
      accountManager: accountManagerStub,
      agyFactory: () => ({ store: agyStoreStub }),
      now,
    });

    assert.equal(payload.ok, true);
    const json = JSON.stringify(payload);
    assert.ok(!json.includes(masterSecret), 'master secret must never appear');
    assert.ok(!json.includes(rawWsKey1), 'raw ws1 key must never appear');
    assert.ok(!json.includes(rawWsKey2), 'raw ws2 key must never appear');
    assert.ok(!json.includes(rawWsKey3), 'raw ws3 key must never appear');

    assert.deepEqual(payload.summary, {
      total: 4,
      active: 2,
      idle: 1,
      expired: 1,
      agyRelayAllowed: 1,
      agyActiveStations: 2,
    });

    assert.deepEqual(payload.fleet.accounts, {
      total: 6,
      active: 2,
      disabled: 1,
      draining: 1,
      circuitOpen: 1,
      unavailable: 3,
    });
    assert.deepEqual(payload.fleet.agy, {
      total: 5,
      available: 1,
      unavailable: 4,
    });

    const activeWs = payload.workstations.find((w) => w.name === 'ws-active');
    assert.equal(activeWs.state, 'active');
    assert.equal(activeWs.canUseAgylb, true);
    assert.equal(activeWs.agyRelayMode, 'allowed');
    assert.equal(activeWs.agy.assignedAccountId, 'agy-111111111111');
    assert.equal(activeWs.agy.assignedAccountLabel, 'AGY Alpha');
    assert.equal(activeWs.usage.requests, 4);
    assert.equal(activeWs.usage.connections, 1);

    const agyOnlyWs = payload.workstations.find((w) => w.name === 'ws-agy-only');
    assert.equal(agyOnlyWs.state, 'active');
    assert.equal(agyOnlyWs.canUseAgylb, false);
    assert.equal(agyOnlyWs.agyRelayMode, 'restricted');
    assert.equal(agyOnlyWs.agy.assignedAccountLabel, 'agy-missing');

    // Graceful degradation when agyFactory throws and clientUsage only implements getClient
    const fallbackPayload = buildWorkstationsStatus({
      config: { proxy: { clientKeys: [{ name: 'ws-only', key: 'sk-only-123456' }] } },
      clientUsage: {
        getClient: (name) => (name === 'ws-only' ? { requests: 2, lastUsed: now - 500 } : null),
      },
      agyFactory: () => {
        throw new Error('agy unavailable');
      },
      now,
    });
    assert.equal(fallbackPayload.workstations[0].usage.requests, 2);
    assert.equal(fallbackPayload.workstations[0].state, 'active');
    assert.equal(fallbackPayload.fleet.agy.total, 0);

    // Graceful degradation when store.list() throws
    const brokenListPayload = buildWorkstationsStatus({
      config: { proxy: { clientKeys: [] } },
      agyFactory: { store: { list: () => { throw new Error('disk'); } } },
      now,
    });
    assert.equal(brokenListPayload.fleet.agy.total, 0);
  });

  it('buildWorkstationSyncManifest enforces fail-closed validation, SHA-256 caching, and zero mutation', () => {
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);
    const config = {
      proxy: {
        apiKey: 'sk-master-DO-NOT-DISTRIBUTE',
        clientKeys: [
          { name: 'dev-a', key: 'sk-deva-SECRET-1111', allowCredentialRelay: true },
          { name: 'dev-b', key: 'sk-devb-SECRET-2222', allowCredentialRelay: false },
        ],
      },
    };
    const before = structuredClone(config);

    // Prototype pollution & non-plain body rejections
    assert.equal(buildWorkstationSyncManifest({ body: null, config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: [], config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: JSON.parse('{"__proto__":{"polluted":true}}'), config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: { nested: [JSON.parse('{"constructor":{}}')] }, config }).status, 400);

    // Reject allowCredentialRelay mutations
    const relayErr = buildWorkstationSyncManifest({ body: { allowCredentialRelay: true }, config });
    assert.equal(relayErr.status, 400);
    assert.match(relayErr.payload.error, /allowCredentialRelay/);

    // Reject __primary__ and primary
    assert.equal(buildWorkstationSyncManifest({ body: { names: ['__primary__'] }, config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: { names: ['Primary'] }, config }).status, 400);

    // Reject malformed names & origins
    assert.equal(buildWorkstationSyncManifest({ body: { names: 'dev-a' }, config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: { names: [''] }, config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: { origin: 123 }, config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: { origin: 'not a url' }, config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: { origin: 'http://bad' + ' host' }, config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: { origin: 'ftp://example.com' }, config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: { origin: 'https://user:pass@example.com' }, config }).status, 400);
    assert.equal(buildWorkstationSyncManifest({ body: { origin: 'https://example.com?x=1' }, config }).status, 400);

    // Reject unknown workstation name with 404
    assert.equal(buildWorkstationSyncManifest({ body: { names: ['no-such-ws'] }, config }).status, 404);

    // Scoped success with origin and deduplicated names + SHA-256 digests (exercise cache hit on 2nd call)
    const first = buildWorkstationSyncManifest({
      body: { names: ['dev-a', 'dev-a'], origin: 'https://lb.example.com/' },
      config,
      now,
    });
    assert.equal(first.status, 200);
    assert.equal(first.payload.ok, true);
    assert.equal(first.payload.readOnly, true);
    assert.equal(first.payload.stations.length, 1);
    assert.equal(first.payload.stations[0].name, 'dev-a');
    assert.equal(first.payload.stations[0].canUseAgylb, true);
    assert.equal(first.payload.endpoints.agylbScript, 'https://lb.example.com/agylb.py');
    assert.equal(first.payload.endpoints.installScript, 'https://lb.example.com/agylb-install.py');
    assert.match(first.payload.artifacts['agylb.py'].sha256, /^[a-f0-9]{64}$/);
    assert.match(first.payload.artifacts['install_agylb.py'].sha256, /^[a-f0-9]{64}$/);

    const second = buildWorkstationSyncManifest({ body: {}, config, now });
    assert.equal(second.status, 200);
    assert.equal(second.payload.stations.length, 2);
    assert.equal(second.payload.artifacts['agylb.py'].sha256, first.payload.artifacts['agylb.py'].sha256);

    // Missing clientFilesDir gracefully returns null sha256
    const missingDir = buildWorkstationSyncManifest({
      body: {},
      config,
      clientFilesDir: path.join(os.tmpdir(), 'definitely-missing-clients-dir-' + Date.now()),
      now,
    });
    assert.equal(missingDir.status, 200);
    assert.equal(missingDir.payload.artifacts['agylb.py'].sha256, null);

    // Zero config mutations and zero secrets
    assert.deepEqual(config, before);
    const dumped = JSON.stringify(second.payload);
    assert.ok(!dumped.includes('sk-master-DO-NOT-DISTRIBUTE'));
    assert.ok(!dumped.includes('sk-deva-SECRET-1111'));
    assert.ok(!dumped.includes('sk-devb-SECRET-2222'));
  });

  it('handleWorkstationsControl returns false for unrelated paths', async () => {
    const handled = await handleWorkstationsControl({
      req: { method: 'GET' },
      res: {},
      normApiPath: '/api/other',
      config: {},
    });
    assert.equal(handled, false);
  });
});

describe('Phase 10 Plan 10-02: live HTTP /api/workstations/* and GET /agy/quota-status', () => {
  it('enforces RBAC, CSRF, no-store, method checks, and read-only guarantees on live proxy server', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlb-ws-agy-v23-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const agyPath = path.join(dir, 'agy-accounts.json');
    const now = Date.now();
    const store = new AgyAccountStore(agyPath, () => now);
    const agyAcct = store.upsert(makeAgyToken('alpha@example.com'));
    store.rename(agyAcct.id, 'Alpha Pool');
    store.recordEvent({ accountId: agyAcct.id, client: 'ws-relay', model: 'gemini-3.8-flash', outcome: 'success', durationMs: 120 });

    const adminKey = 'sk-admin-LIVE-KEY-9999';
    const relayKey = 'sk-station-RELAY-KEY-1111';
    const restrictedRelayKey = 'sk-station-RESTRICTED-2222';
    const apiOnlyKey = 'sk-station-APIONLY-3333';

    const config = {
      proxy: {
        apiKey: adminKey,
        trustLoopback: false,
        clientKeys: [
          { name: 'ws-relay', key: relayKey, allowCredentialRelay: true },
          { name: 'ws-restricted', key: restrictedRelayKey, allowCredentialRelay: true, maxRpm: 10 },
          { name: 'ws-apionly', key: apiOnlyKey, allowCredentialRelay: false },
        ],
      },
      agy: { accountsPath: agyPath },
    };

    const am = new AccountManager([], 0.98);
    const server = createProxyServer(am, config, {}, null, null, null);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      server.healthChecker?.stop?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    });

    const base = `http://127.0.0.1:${server.address().port}`;

    // Claim an AGY credential for ws-relay so stations map has a live assignment
    const credRes = await fetch(`${base}/agy/credential`, {
      headers: { 'x-api-key': relayKey },
    });
    assert.equal(credRes.status, 200);
    await credRes.json();

    // 1. GET /api/workstations/status (admin -> 200, no-store, no raw keys, live AGY join)
    const stRes = await fetch(`${base}/api/workstations/status`, {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(stRes.status, 200);
    assert.equal(stRes.headers.get('cache-control'), 'no-store');
    const stText = await stRes.text();
    assert.ok(!stText.includes(adminKey));
    assert.ok(!stText.includes(relayKey));
    assert.ok(!stText.includes(restrictedRelayKey));
    assert.ok(!stText.includes(apiOnlyKey));
    const st = JSON.parse(stText);
    assert.equal(st.ok, true);
    assert.equal(st.summary.total, 3);
    assert.equal(st.summary.agyRelayAllowed, 1);
    const wsRelay = st.workstations.find((w) => w.name === 'ws-relay');
    assert.equal(wsRelay.canUseAgylb, true);
    assert.equal(wsRelay.agy.assignedAccountId, agyAcct.id);
    assert.equal(wsRelay.agy.assignedAccountLabel, 'Alpha Pool');
    const wsRestricted = st.workstations.find((w) => w.name === 'ws-restricted');
    assert.equal(wsRestricted.canUseAgylb, false);
    assert.equal(wsRestricted.agyRelayMode, 'restricted');

    // Wrong methods & unknown subpath
    assert.equal((await fetch(`${base}/api/workstations/status`, { method: 'POST', headers: { 'x-api-key': adminKey } })).status, 405);
    assert.equal((await fetch(`${base}/api/workstations/sync-manifest`, { method: 'GET', headers: { 'x-api-key': adminKey } })).status, 405);
    const unkRes = await fetch(`${base}/api/workstations/does-not-exist`, { headers: { 'x-api-key': adminKey } });
    assert.equal(unkRes.status, 404);
    assert.equal(unkRes.headers.get('cache-control'), 'no-store');

    // POST /api/workstations/sync-manifest validation & 413 oversized body
    const manRes = await fetch(`${base}/api/workstations/sync-manifest`, {
      method: 'POST',
      headers: { 'x-api-key': adminKey, 'content-type': 'application/json' },
      body: JSON.stringify({ names: ['ws-relay'] }),
    });
    assert.equal(manRes.status, 200);
    assert.equal(manRes.headers.get('cache-control'), 'no-store');
    const man = await manRes.json();
    assert.equal(man.readOnly, true);
    assert.equal(man.stations.length, 1);
    assert.ok(man.endpoints.installScript.endsWith('/agylb-install.py'));
    assert.match(man.artifacts['agylb.py'].sha256, /^[a-f0-9]{64}$/);
    // Verify the advertised installScript endpoint actually resolves on the live server (INT-04)
    const liveInstallRes = await fetch(new URL(man.endpoints.installScript, base));
    assert.equal(liveInstallRes.status, 200);
    assert.ok((await liveInstallRes.text()).includes('Install a JSON bundle read on stdin'));

    const badJsonRes = await fetch(`${base}/api/workstations/sync-manifest`, {
      method: 'POST',
      headers: { 'x-api-key': adminKey, 'content-type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(badJsonRes.status, 400);

    const bigBodyStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        `${base}/api/workstations/sync-manifest`,
        {
          method: 'POST',
          headers: { 'x-api-key': adminKey, 'content-type': 'application/json' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') reject(err);
      });
      req.end(JSON.stringify({ pad: 'x'.repeat(70_000) }));
    });
    assert.equal(bigBodyStatus, 413);

    // 2. GET /agy/quota-status RBAC, CSRF, method guard, zero tokens, read-only
    const qAdmin = await fetch(`${base}/agy/quota-status`, {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(qAdmin.status, 200);
    assert.equal(qAdmin.headers.get('cache-control'), 'no-store');
    const qAdminText = await qAdmin.text();
    assert.ok(!qAdminText.includes('ya29.'), 'must never leak access token');
    assert.ok(!qAdminText.includes('secret-refresh'), 'must never leak refresh token');
    assert.ok(!qAdminText.includes('id_token'), 'must never leak id_token');
    const qAdminJson = JSON.parse(qAdminText);
    assert.equal(qAdminJson.ok, true);
    assert.equal(qAdminJson.readOnly, true);
    assert.equal(qAdminJson.freshnessWindowMs, 900_000);
    assert.deepEqual(
      qAdminJson.sectionOrder.map((s) => s.prefix),
      ['gemini-3.8-flash', 'gemini-4-argon', 'gemini-4-carbon', 'claude-sonnet', 'claude-opus'],
    );
    assert.equal(qAdminJson.accounts.length, 1);
    assert.equal(qAdminJson.accounts[0].status, 'verified');
    assert.equal(qAdminJson.accounts[0].labelPl, 'Ostatnio działało');

    // Unrestricted allowCredentialRelay station key -> 200
    const qRelay = await fetch(`${base}/agy/quota-status`, {
      headers: { 'x-api-key': relayKey },
    });
    assert.equal(qRelay.status, 200);
    assert.equal(qRelay.headers.get('cache-control'), 'no-store');

    // Restricted relay key -> 403
    const qRestricted = await fetch(`${base}/agy/quota-status`, {
      headers: { 'x-api-key': restrictedRelayKey },
    });
    assert.equal(qRestricted.status, 403);

    // API-only key -> 403
    const qApiOnly = await fetch(`${base}/agy/quota-status`, {
      headers: { 'x-api-key': apiOnlyKey },
    });
    assert.equal(qApiOnly.status, 403);

    // Cross-site CSRF on GET /agy/quota-status -> 403 + Cache-Control: no-store
    const qCsrf = await fetch(`${base}/agy/quota-status`, {
      headers: { 'x-api-key': adminKey, 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(qCsrf.status, 403);
    assert.equal(qCsrf.headers.get('cache-control'), 'no-store');

    // Wrong method -> 405
    const qPost = await fetch(`${base}/agy/quota-status`, {
      method: 'POST',
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(qPost.status, 405);
  });
});

describe('Phase 10 Plan 10-02: buildAgyQuotaStatus 5-section & 15-min dashboard parity', () => {
  it('mirrors 04-agy.js exact 5 sections, quotaGroups, 15-min freshness, and 30-min staleness', () => {
    const now = 5_000_000;
    const accounts = [
      {
        id: 'agy-1',
        email: 'verified@example.com',
        enabled: true,
        token: { access_token: 'ya29.NEVER_LEAK', refresh_token: '1//NEVER_LEAK' },
        diagnostics: {
          status: 'available',
          checkedAt: now - 60_000,
          telemetry: {
            models: {
              observedAt: now - 60_000,
              stale: false,
              data: [
                { id: 'gemini-3.8-flash-tiered', remainingFraction: 0.75, resetAt: now + 3_600_000 },
                { id: 'gemini-4-argon-high', remainingFraction: 0.5, resetAt: now + 3_600_000 },
                { id: 'claude-sonnet-4-5-high', displayName: 'Claude Sonnet 4.5 (High)', remainingFraction: 0.8, resetAt: now + 7_200_000 },
                { id: 'claude-sonnet-4-5-low', displayName: 'Claude Sonnet 4.5 (Low)', remainingFraction: 0.8, resetAt: now + 7_200_000 },
                { id: 'claude-opus-4-6-medium', displayName: 'Claude Opus 4.6', remainingFraction: 0.4, resetAt: now + 7_200_000 },
              ],
            },
            quotaSummary: {
              observedAt: now - 60_000,
              stale: false,
              data: [
                { id: 'gemini-weekly', groupName: 'Gemini', remainingFraction: 0.9, resetAt: now + 86_400_000 },
                { id: '3p-5h', groupName: 'Claude', remainingFraction: 0.6, resetAt: now + 3_600_000 },
              ],
            },
          },
        },
        modelCatalog: { available: true, stale: false, models: ['gemini-3.8-flash', 'gemini-4-argon'] },
      },
      {
        id: 'agy-2',
        email: 'stale@example.com',
        enabled: true,
        usage: {
          updatedAt: now - 2_000_000, // > 30 min -> stale reading
          models: [{ label: 'gemini-4-carbon-low', remaining: 0.5, resetAt: now + 60_000 }],
        },
      },
      {
        id: 'agy-3',
        email: 'catalog@example.com',
        enabled: true,
        diagnostics: { status: 'available', checkedAt: now - 10_000 },
      },
      { id: 'agy-4', email: 'disabled@example.com', enabled: false },
      { id: 'agy-5', email: 'quota@example.com', enabled: true, quotaUntil: now + 60_000 },
      { id: 'agy-6', email: 'modelquota@example.com', enabled: true, modelQuotas: { 'gemini-4-argon-low': now + 60_000 } },
      { id: 'agy-7', email: 'cooldown@example.com', enabled: true, health: { reason: 'timeout', failures: 1, until: now + 30_000 } },
      { id: 'agy-8', email: 'review@example.com', enabled: true, health: { reason: 'access_denied', failures: 1, requiresReview: true } },
    ];
    const events = [
      { accountId: 'agy-1', at: now - 60_000, outcome: 'success' },
      { accountId: 'agy-2', at: now - 900_001, outcome: 'success' }, // expired 15m window -> Niezweryfikowane
    ];

    const res = buildAgyQuotaStatus(accounts, events, {
      now,
      pinned: 'agy-1',
      queue: [{ accountId: 'agy-1', queued: 2 }],
    });

    assert.equal(JSON.stringify(res).includes('NEVER_LEAK'), false);
    const byId = Object.fromEntries(res.accounts.map((a) => [a.id, a]));

    assert.equal(byId['agy-1'].status, 'verified');
    assert.equal(byId['agy-1'].labelPl, 'Ostatnio działało');
    assert.equal(byId['agy-1'].pinned, true);
    assert.equal(byId['agy-1'].queued, 2);
    assert.equal(byId['agy-1'].sections.length, 5);
    assert.equal(byId['agy-1'].sections[3].quotaOnly, true);
    assert.equal(byId['agy-1'].sections[3].readings.length, 1);
    assert.match(byId['agy-1'].sections[3].readings[0].label, /High\/Low/);
    assert.equal(byId['agy-1'].quotaGroups.length, 2);

    assert.equal(byId['agy-2'].status, 'unknown');
    assert.equal(byId['agy-2'].labelPl, 'Niezweryfikowane');
    assert.equal(byId['agy-2'].stale, true);

    assert.equal(byId['agy-3'].status, 'unknown');
    assert.equal(byId['agy-3'].labelPl, 'Dostęp do katalogu');

    assert.equal(byId['agy-4'].status, 'disabled');
    assert.equal(byId['agy-4'].labelPl, 'Wyłączone');
    assert.equal(byId['agy-5'].status, 'quota');
    assert.equal(byId['agy-5'].labelPl, 'Limit konta');
    assert.equal(byId['agy-6'].status, 'modelQuota');
    assert.equal(byId['agy-6'].labelPl, 'Limit modelu');
    assert.equal(byId['agy-7'].status, 'cooldown');
    assert.equal(byId['agy-7'].labelPl, 'Przerwa');
    assert.equal(byId['agy-8'].status, 'error');
    assert.equal(byId['agy-8'].labelPl, 'Wymaga sprawdzenia');
  });

  it('includes Gemini in quotaGroups from telemetry.models when quotaSummary only contains 3P buckets', () => {
    const now = 10_000_000;
    const h = 3_600_000;
    const res = buildAgyQuotaStatus([
      {
        id: 'agy-partial-summary',
        email: 'neon@example.com',
        enabled: true,
        diagnostics: {
          status: 'available',
          checkedAt: now - 30_000,
          telemetry: {
            quotaSummary: {
              observedAt: now - 30_000,
              stale: false,
              data: [
                { id: '3p-weekly', remainingFraction: 1, resetAt: now + 100 * h },
                { id: '3p-5h', remainingFraction: 1, resetAt: now + 4 * h },
              ],
            },
            models: {
              observedAt: now - 30_000,
              stale: false,
              data: [
                { id: 'gemini-2.5-flash', remainingFraction: 0.9, resetAt: now + 2 * h },
                { id: 'gemini-4-neon-high', remainingFraction: 0.03, resetAt: now + 50 * h },
                { id: 'gemini-3.8-flash-tiered', remainingFraction: 0.5, resetAt: now + 3 * h },
              ],
            },
          },
        },
      },
    ], [], { now });

    assert.equal(res.accounts.length, 1);
    const groups = res.accounts[0].quotaGroups;
    assert.ok(Array.isArray(groups) && groups.length === 2);
    assert.equal(groups[0].id, 'gemini');
    assert.equal(groups[0].readings.length, 1);
    assert.equal(groups[0].readings[0].remaining, 0.03);
    assert.equal(groups[0].readings[0].remainingPct, 3);
    assert.equal(groups[0].readings[0].slot, 'weekly');
    assert.equal(groups[1].id, 'claude');
    assert.equal(groups[1].readings.length, 2);
  });
});

describe('Phase 10 Plan 10-02: AgyWorkerPool adaptive _waitHealth backoff', () => {
  it('detects a worker ready after ~25ms well under 500ms pollMs ceiling and rejects unreachable workers at readyMs', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-backoff-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const store = new AgyAccountStore(path.join(dir, 'accounts.json'));
    const acct = store.upsert(makeAgyToken('fast@example.com'));

    let childServer = null;
    const delayedSpawn = (_cmd, args) => {
      const child = new EventEmitter();
      const port = Number(args[args.indexOf('--port') + 1]);
      childServer = http.createServer((req, res) => {
        res.statusCode = req.url === '/health' ? 200 : 404;
        res.end('{}');
      });
      // Bind after 25ms — with fixed 500ms pollMs this took >=500ms; adaptive 20->40->80ms finishes well under 350ms.
      const bindTimer = setTimeout(() => childServer.listen(port, '127.0.0.1'), 25);
      child.kill = () => {
        clearTimeout(bindTimer);
        childServer?.close();
        childServer?.closeAllConnections?.();
        setImmediate(() => child.emit('exit', null, 'SIGTERM'));
        return true;
      };
      return child;
    };

    const pool = new AgyWorkerPool({
      store,
      baseDir: path.join(dir, 'homes'),
      spawn: delayedSpawn,
      portFrom: 23000 + Math.floor(Math.random() * 2000),
      pollMs: 500,
      readyMs: 3000,
    });
    t.after(() => pool.stopAll());

    const start = Date.now();
    const lease = await pool.acquire(acct.id);
    const elapsed = Date.now() - start;
    lease.release();

    assert.equal(pool.initialPollMs, 20);
    assert.ok(elapsed < 350, `expected adaptive backoff to detect ready worker well below 500ms pollMs, took ${elapsed}ms`);

    // Unreachable worker still respects readyMs deadline
    const deadPool = new AgyWorkerPool({
      store,
      baseDir: path.join(dir, 'homes-dead'),
      spawn: () => {
        const child = new EventEmitter();
        child.kill = () => {
          setImmediate(() => child.emit('exit', null, 'SIGTERM'));
          return true;
        };
        return child;
      },
      portFrom: 25000 + Math.floor(Math.random() * 2000),
      pollMs: 150,
      readyMs: 90,
    });
    t.after(() => deadPool.stopAll());
    await assert.rejects(() => deadPool.acquire(acct.id), /not ready in time/i);
  });
});

describe('Phase 10 Plan 10-02: CLI & TUI v2.3 status parity', () => {
  it('renderStatus and renderWorkstationsSummary render circuit-breaker, drain, latency, and workstation parity cleanly', () => {
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);
    const rendered = renderStatus({
      currentAccount: 'acct-a',
      switchThreshold: 0.95,
      accounts: [
        {
          name: 'acct-a',
          type: 'oauth',
          priority: 0,
          status: 'active',
          circuitBreaker: { state: 'open', openFamilies: ['sonnet'] },
          drain: { draining: true, manual: true, mode: 'manual' },
          latency: { ttftP95Ms: 412.6 },
          quota: {},
          usage: {},
        },
        {
          name: 'acct-b',
          type: 'oauth',
          priority: 1,
          status: 'active',
          circuitBreaker: { state: 'half-open' },
          drain: { draining: true, auto: true, mode: 'pre-quota' },
          latency: { ewmaTtftMs: 185.2 },
          quota: {},
          usage: {},
        },
      ],
      workstations: [
        {
          name: 'laptop-1',
          state: 'active',
          canUseAgylb: true,
          agyRelayMode: 'allowed',
          agy: { assignedAccountLabel: 'Alpha Pool' },
          usage: { lastUsed: new Date(now - 60_000).toISOString() },
        },
        {
          name: 'old-box',
          state: 'expired',
          canUseAgylb: false,
          agyRelayMode: 'restricted',
          agy: null,
          usage: { lastUsed: null },
        },
      ],
    }, { color: false, now });

    assert.ok(rendered.includes('[cb-open]'));
    assert.ok(rendered.includes('[cb-half]'));
    assert.ok(rendered.includes('[draining: manual]'));
    assert.ok(rendered.includes('[draining: pre-quota]'));
    assert.ok(rendered.includes('TTFT p95 413ms'));
    assert.ok(rendered.includes('TTFT 185ms'));
    assert.ok(rendered.includes('Workstations'));
    assert.ok(rendered.includes('laptop-1'));
    assert.ok(rendered.includes('AGY relay: allowed, AGY: Alpha Pool'));
    assert.ok(rendered.includes('old-box'));
    assert.ok(rendered.includes('expired (AGY relay: restricted)'));

    assert.equal(renderWorkstationsSummary({ workstations: [] }, { color: false }), '');
  });

  it('RemoteAccountManager.applyStatus preserves sanitized circuitBreaker, drain, latency, and workstations', () => {
    const rm = new RemoteAccountManager();
    rm.applyStatus({
      currentAccount: 'acct-1',
      accounts: [
        {
          name: 'acct-1',
          type: 'oauth',
          status: 'active',
          circuitBreaker: { state: 'open', openFamilies: ['sonnet\x1b[31m'] },
          drain: { draining: true, manual: true, mode: 'manual', reason: 'maintenance\nnow' },
          latency: { ttftP95Ms: 250, ewmaTtftMs: 120, samples: 12 },
          quota: {},
        },
      ],
      workstations: [
        {
          name: 'ws-1',
          state: 'active',
          canUseAgylb: true,
          agyRelayMode: 'allowed',
          agy: { assignedAccountId: 'agy-1', assignedAccountLabel: 'Alpha\x1b[0m' },
        },
      ],
    });

    assert.equal(rm.accounts[0].circuitBreaker.state, 'open');
    assert.deepEqual(rm.accounts[0].circuitBreaker.openFamilies, ['sonnet']);
    assert.equal(rm.accounts[0].drain.draining, true);
    assert.equal(rm.accounts[0].drain.reason, 'maintenance now');
    assert.equal(rm.accounts[0].latency.ttftP95Ms, 250);
    assert.equal(rm.workstations.length, 1);
    assert.equal(rm.workstations[0].agy.assignedAccountLabel, 'Alpha');
  });
});
