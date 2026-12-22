import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { AccountManager } from '../src/account-manager.js';
import { FleetHealthChecker } from '../src/health-checker.js';
import { createProxyServer } from '../src/server.js';

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function fakeJsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('BYOK 403 classification (no false OAuth organization block)', () => {
  it('MiraiAPI /api/test/chat 403 stays an auth refusal and exposes the upstream message', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlb-byok-403-'));
    const configPath = path.join(tmpDir, 'agent-lb.json');
    const adminKey = 'tc-admin-test-key-byok-403';
    let mockUpstream = null;
    let proxyServer = null;

    try {
      mockUpstream = await startHttpServer((req, res) => {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: { type: 'forbidden', message: 'MiraiAPI: key is not allowed for this model' },
        }));
      });

      const initialConfig = {
        proxy: { port: 0, apiKey: adminKey, trustLoopback: true },
        agy: { enabled: false },
        autoHealthCheck: { enabled: false },
        fallbackPolicy: { mode: 'explicit', rules: [] },
        upstream: 'https://api.anthropic.com',
        accounts: [{
          name: 'miraiapi-broken',
          type: 'apikey',
          provider: 'anthropic',
          preset: 'miraiapi',
          apiKey: 'sk-mirai-test',
          authMode: 'bearer',
          upstream: mockUpstream.url,
          allowPrivateUpstream: true,
          defaultModel: 'claude-opus-4.8',
        }],
      };
      fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2));
      const prevEnvPath = process.env.AGENT_LB_CONFIG;
      process.env.AGENT_LB_CONFIG = configPath;
      try {
        const config = structuredClone(initialConfig);
        const accountManager = new AccountManager(config.accounts, { saveConfig: () => {} });
        proxyServer = createProxyServer(accountManager, config, { configPath });
        await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
        const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;

        const res = await fetch(`${proxyUrl}/agent-lb/api/test/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': adminKey },
          body: JSON.stringify({
            provider: 'anthropic',
            account: 'miraiapi-broken',
            model: 'claude-haiku-4-5-20251001',
            message: 'ping',
          }),
        });
        const body = await res.json();
        assert.equal(body.ok, false);
        assert.match(String(body.error), /403/);
        assert.match(String(body.error), /MiraiAPI: key is not allowed for this model/);
        assert.doesNotMatch(String(body.error), /OAuth|Organization Block/i);

        const acct = accountManager.accounts[0];
        assert.equal(acct.entitlementDeniedUntil, null);
        assert.equal(acct.lastError?.reason, 'auth');
        assert.notEqual(acct.lastTest?.reason, 'entitlement');
        assert.equal(accountManager.unavailableReason(acct), 'auth');
      } finally {
        if (prevEnvPath === undefined) delete process.env.AGENT_LB_CONFIG;
        else process.env.AGENT_LB_CONFIG = prevEnvPath;
      }
    } finally {
      if (proxyServer) await new Promise((r) => proxyServer.close(r));
      if (mockUpstream) await mockUpstream.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('health-check probe keeps BYOK 403 as auth, but OAuth structured org denial still arms entitlement', async () => {
    const am = new AccountManager([
      {
        name: 'miraiapi-probe',
        type: 'apikey',
        provider: 'anthropic',
        preset: 'miraiapi',
        authMode: 'bearer',
        upstream: 'https://api.miraiapi.com',
        defaultModel: 'claude-opus-4.8',
        credential: 'sk-mirai-probe',
      },
      {
        name: 'oauth-org-blocked',
        type: 'oauth',
        provider: 'anthropic',
        credential: 'oauth-access-token',
      },
      {
        name: 'oauth-generic-403',
        type: 'oauth',
        provider: 'anthropic',
        credential: 'oauth-generic-token',
      },
    ], { saveConfig: () => {} });

    const hcByok = new FleetHealthChecker(am, {
      enabled: false,
      fetchFn: async () => fakeJsonResponse(403, {
        error: { type: 'forbidden', message: 'upstream key refused' },
      }),
    });
    const byokResult = await hcByok.probeAccount(am.accounts[0]);
    assert.equal(byokResult.ok, false);
    assert.equal(byokResult.status, 403);
    assert.equal(byokResult.reason, 'auth');
    assert.equal(am.accounts[0].entitlementDeniedUntil, null);
    assert.equal(am.accounts[0].lastError?.reason, 'auth');
    assert.match(am.accounts[0].lastError?.error || '', /upstream key refused/);
    assert.doesNotMatch(am.accounts[0].lastError?.error || '', /Organization Block/);

    const hcOauth = new FleetHealthChecker(am, {
      enabled: false,
      fetchFn: async () => fakeJsonResponse(403, {
        error: {
          message: 'OAuth not allowed for organization',
          details: { error_code: 'oauth_not_allowed_for_organization' },
        },
      }),
    });
    const oauthResult = await hcOauth.probeAccount(am.accounts[1]);
    assert.equal(oauthResult.ok, false);
    assert.equal(oauthResult.reason, 'entitlement');
    assert.ok(am.accounts[1].entitlementDeniedUntil > Date.now());
    assert.equal(am.accounts[1].lastError?.reason, 'entitlement');

    // A generic OAuth 403 without the structured organization-policy error
    // code must not arm the entitlement cooldown either.
    const hcOauthGeneric = new FleetHealthChecker(am, {
      enabled: false,
      fetchFn: async () => fakeJsonResponse(403, {
        error: { type: 'forbidden', message: 'generic permission refusal' },
      }),
    });
    const genericResult = await hcOauthGeneric.probeAccount(am.accounts[2]);
    assert.equal(genericResult.ok, false);
    assert.equal(genericResult.reason, 'forbidden-403');
    assert.equal(am.accounts[2].entitlementDeniedUntil, null);
    assert.equal(am.accounts[2].lastError?.reason, 'forbidden-403');
    assert.match(am.accounts[2].lastError?.error || '', /generic permission refusal/);
    assert.doesNotMatch(am.accounts[2].lastError?.error || '', /Organization Block/);
  });

  it('drops a legacy non-OAuth entitlement lastError restored from state', () => {
    const am = new AccountManager([
      {
        name: 'pandora-mwapi',
        type: 'apikey',
        provider: 'anthropic',
        upstream: 'https://api.mwapi.dev',
        credential: 'sk-mwapi-legacy',
      },
      {
        name: 'oauth-org',
        type: 'oauth',
        provider: 'anthropic',
        credential: 'oauth-token-legacy',
      },
    ], { saveConfig: () => {} });

    am.restoreQuotaState([
      {
        name: 'pandora-mwapi',
        lastError: {
          reason: 'entitlement',
          status: 403,
          error: 'Odmowa dostępu OAuth (403 Organization Block) dla organizacji konta "Pandora".',
          timestamp: Date.now(),
        },
      },
      {
        name: 'oauth-org',
        lastError: {
          reason: 'entitlement',
          status: 403,
          error: 'organization policy denial',
          timestamp: Date.now(),
        },
      },
    ]);

    assert.equal(am.accounts[0].lastError, null);
    assert.equal(am.accounts[1].lastError?.reason, 'entitlement');
  });
});
