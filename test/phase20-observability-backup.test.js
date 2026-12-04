import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { AccountManager } from '../src/account-manager.js';
import { FleetHealthChecker, MAX_RECOVERY_HISTORY } from '../src/health-checker.js';
import { buildRedactedBackup, redactSensitiveTree, redactUrl, scrubStringSecrets } from '../src/backup-export.js';
import { createProxyServer } from '../src/server.js';
import { problems } from '../src/dashboard.js';

function jsonRequest(server, path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* raw text */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

describe('Phase 20 REC-01: FleetHealthChecker bounded recovery audit history & counters', () => {
  it('records recovery cycle successes, failures, dead refresh tokens, and enforces MAX_RECOVERY_HISTORY bound', async () => {
    const am = new AccountManager([
      {
        name: 'claude-recover',
        type: 'oauth',
        provider: 'anthropic',
        accessToken: 'stale-token-1',
        refreshToken: 'rt-ok-1',
        expiresAt: Date.now() + 3600_000,
      },
      {
        name: 'codex-dead',
        type: 'oauth',
        provider: 'codex',
        accessToken: 'stale-token-2',
        refreshToken: 'rt-dead-2',
        expiresAt: Date.now() + 3600_000,
      },
    ]);

    am.accounts[0].status = 'error';
    am.accounts[0].lastError = { reason: 'auth', status: 401, error: 'expired', timestamp: Date.now() };
    am.accounts[1].status = 'error';
    am.accounts[1].lastError = { reason: 'auth', status: 401, error: 'expired', timestamp: Date.now() };

    am.ensureTokenFresh = async (idx, force) => {
      const acc = am.accounts[idx];
      if (!force) return;
      if (acc.name === 'claude-recover') {
        acc.credential = 'fresh-token-1';
        acc.status = 'active';
      } else {
        acc._deadRefreshToken = acc.refreshToken;
        acc.status = 'error';
      }
    };

    let claudeCalls = 0;
    const checker = new FleetHealthChecker(am, {
      enabled: false,
      staggerMs: 0,
      log: () => {},
      fetchFn: async (url) => {
        if (url.includes('anthropic') || url.includes('/v1/messages')) {
          claudeCalls++;
          if (claudeCalls === 1) {
            return new Response(JSON.stringify({ error: { message: 'invalid_token' } }), { status: 401 });
          }
          return new Response(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
        }
        return new Response(JSON.stringify({ detail: 'invalid_grant' }), { status: 401 });
      },
    });

    const summary = await checker.runRecoveryCycle();
    assert.equal(summary.probed, 2);
    assert.equal(summary.recovered, 1);
    assert.equal(summary.errors, 1);

    const status = checker.getStatus({ historyLimit: 50 });
    assert.equal(status.recoveryStats.attempts, 2);
    assert.equal(status.recoveryStats.recovered, 1);
    assert.equal(status.recoveryStats.failed, 1);
    assert.equal(status.recoveryStats.deadRefreshTokens, 1);
    assert.ok(status.recoveryStats.lastRecoveredAt > 0);
    assert.ok(status.recoveryStats.lastFailureAt > 0);
    assert.equal(status.recoveryHistory.length, 2);
    assert.equal(status.recoveryHistory[0].account, 'codex-dead');
    assert.equal(status.recoveryHistory[0].outcome, 'dead_refresh_token');
    assert.equal(status.recoveryHistory[1].account, 'claude-recover');
    assert.equal(status.recoveryHistory[1].outcome, 'recovered');
    assert.equal(status.recoveryHistory[1].source, 'token-refresh-401');

    // Push 60 external recovery events and verify history is strictly bounded to MAX_RECOVERY_HISTORY (50)
    for (let i = 0; i < 60; i++) {
      checker.recordExternalRecovery({
        account: `acct-${i}`,
        provider: i % 2 === 0 ? 'anthropic' : 'codex',
        outcome: 'recovered',
        status: 401,
        reason: 'token_refreshed',
      });
    }
    const bounded = checker.getStatus({ historyLimit: 100 });
    assert.equal(bounded.recoveryHistory.length, MAX_RECOVERY_HISTORY);
    assert.equal(bounded.recoveryHistoryTotal, MAX_RECOVERY_HISTORY);
    assert.equal(bounded.recoveryStats.attempts, 62);
    assert.equal(bounded.recoveryHistory[0].account, 'acct-59');

    // Compact historyLimit works cleanly for /api/status
    const compact = checker.getStatus({ historyLimit: 15 });
    assert.equal(compact.recoveryHistory.length, 15);
  });

  it('records dead_refresh_token during runCheckCycle for previously healthy accounts and scrubs error secrets', async () => {
    const am = new AccountManager([
      {
        name: 'healthy-goes-dead',
        type: 'oauth',
        provider: 'anthropic',
        accessToken: 'tok-ok',
        refreshToken: 'rt-will-die',
        expiresAt: Date.now() + 3600_000,
      },
    ]);
    am.ensureTokenFresh = async (idx, force) => {
      if (force) {
        am.accounts[idx]._deadRefreshToken = am.accounts[idx].refreshToken;
        am.accounts[idx].status = 'error';
      }
    };
    const checker = new FleetHealthChecker(am, {
      enabled: false,
      staggerMs: 0,
      log: () => {},
      fetchFn: async () => new Response(
        JSON.stringify({
          error: {
            message: 'Auth failed for tc-secretkey12345 ya29.googleAccessToken12345 1//0gGoogleRefreshToken12345 Basic dXNlcjpwYXNz https://u:p@host.example/cb?token=leak123',
          },
        }),
        { status: 401 },
      ),
    });

    await checker.runCheckCycle({ force: true });
    const status = checker.getStatus({ historyLimit: 10 });
    assert.equal(status.recoveryStats.deadRefreshTokens, 1);
    assert.equal(status.recoveryHistory[0].account, 'healthy-goes-dead');
    assert.equal(status.recoveryHistory[0].outcome, 'dead_refresh_token');
    for (const secret of ['tc-secretkey12345', 'ya29.googleAccessToken12345', '1//0gGoogleRefreshToken12345', 'dXNlcjpwYXNz', 'u:p@', 'leak123']) {
      assert.ok(!status.recoveryHistory[0].error.includes(secret), `recoveryHistory.error leaked ${secret}`);
    }
  });
});

describe('Phase 20 REC-02: deadRefreshToken exposure & provider-aware problem rows', () => {
  it('exposes deadRefreshToken and needsRelogin booleans in AccountManager.getStatus() and problems()', () => {
    const am = new AccountManager([
      {
        name: 'codex-broken',
        type: 'oauth',
        provider: 'codex',
        accessToken: 'tok-1',
        refreshToken: 'rt-dead',
        expiresAt: Date.now() + 3600_000,
      },
      {
        name: 'claude-ok',
        type: 'oauth',
        provider: 'anthropic',
        accessToken: 'tok-2',
        refreshToken: 'rt-good',
        expiresAt: Date.now() + 3600_000,
      },
    ]);
    am.accounts[0]._deadRefreshToken = 'rt-dead';
    am.accounts[0].status = 'error';

    const status = am.getStatus({ compact: true });
    const codexAcc = status.accounts.find((a) => a.name === 'codex-broken');
    const claudeAcc = status.accounts.find((a) => a.name === 'claude-ok');

    assert.equal(codexAcc.deadRefreshToken, true);
    assert.equal(codexAcc.needsRelogin, true);
    assert.equal(claudeAcc.deadRefreshToken, false);
    assert.equal(claudeAcc.needsRelogin, false);

    const probs = problems(status);
    assert.equal(probs.length, 1);
    assert.equal(probs[0].accountName, 'codex-broken');
    assert.equal(probs[0].provider, 'codex');
    assert.equal(probs[0].deadRefreshToken, true);

    // Replacing the refresh token clears deadRefreshToken automatically
    am.accounts[0].refreshToken = 'rt-fresh';
    am.accounts[0].status = 'active';
    const recoveredStatus = am.getStatus({ compact: true });
    const recoveredCodex = recoveredStatus.accounts.find((a) => a.name === 'codex-broken');
    assert.equal(recoveredCodex.deadRefreshToken, false);
    assert.equal(recoveredCodex.needsRelogin, false);
  });
});

describe('Phase 20 REC-03: Secret-safe redacted backup export & RBAC/CSRF enforcement', () => {
  it('scrubs all credentials, refresh tokens, password hashes, SMTP secrets, webhook queries, and embedded JWTs', () => {
    const fakeAdminKey = 'tc-admin-super-secret-value-99999';
    const fakeClientKey = 'tc-client-secret-key-88888';
    const fakeAccessToken = 'sk-ant-oat01-SECRETACCESSTOKEN1234567890';
    const fakeRefreshToken = 'sk-ant-ort01-SECRETREFRESHTOKEN1234567890';
    const fakeSmtpPass = 'smtp-super-secret-password-777';
    const fakePasswordHash = 'scrypt$salt123456$hashvalue987654321';
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

    const config = {
      proxy: {
        port: 3456,
        bind: '127.0.0.1',
        apiKey: fakeAdminKey,
        adminPasswordHash: fakePasswordHash,
        clientKeys: [
          { name: 'laptop', key: fakeClientKey, allowCredentialRelay: true },
        ],
        users: [
          { username: 'viewer1', role: 'viewer', passwordHash: fakePasswordHash, salt: 'somesalt' },
        ],
        smtp: {
          enabled: true,
          host: 'smtp.example.com',
          port: 587,
          user: 'alerts@example.com',
          pass: fakeSmtpPass,
        },
        notifications: {
          enabled: true,
          webhookUrl: 'https://hooks.example.com/notify?token=secret-webhook-tok',
        },
      },
      accounts: [
        {
          name: 'claude-1',
          type: 'oauth',
          provider: 'anthropic',
          accessToken: fakeAccessToken,
          refreshToken: fakeRefreshToken,
          lastError: { error: `Upstream failed with Bearer ${fakeJwt} and ${fakeAccessToken}` },
        },
      ],
    };

    const agyAccounts = [
      {
        id: 'agy-1',
        email: 'user@example.com',
        enabled: true,
        refreshToken: '1//0g-AGY-SECRET-REFRESH',
        accessToken: 'ya29.AGY-SECRET-ACCESS',
        healthError: `Rejected token ${fakeJwt}`,
      },
    ];

    const backup = buildRedactedBackup({ config, agyAccounts });
    const serialized = JSON.stringify(backup);

    assert.equal(backup.schemaVersion, 1);
    assert.equal(backup.redacted, true);
    assert.equal(backup.config.proxy.hasAdminApiKey, true);
    assert.equal(backup.config.proxy.smtp.hasPassword, true);
    assert.equal(backup.config.proxy.notifications.webhookUrl, 'https://hooks.example.com/notify?[REDACTED]');
    assert.equal(backup.accounts[0].hasCredential, true);
    assert.equal(backup.accounts[0].hasRefreshToken, true);

    for (const forbidden of [
      fakeAdminKey,
      fakeClientKey,
      fakeAccessToken,
      fakeRefreshToken,
      fakeSmtpPass,
      fakePasswordHash,
      fakeJwt,
      'secret-webhook-tok',
      '1//0g-AGY-SECRET-REFRESH',
      'ya29.AGY-SECRET-ACCESS',
    ]) {
      assert.ok(!serialized.includes(forbidden), `Backup JSON must never contain secret: ${forbidden}`);
    }

    assert.equal(redactUrl('https://user:pass@hooks.example.com/path?sig=abc'), 'https://hooks.example.com/path?[REDACTED]');
    assert.equal(scrubStringSecrets('Error sk-ant-secret12345678'), 'Error [REDACTED]');
    assert.deepEqual(redactSensitiveTree({ nested: { secret: 'xyz', ok: 'value' } }), { nested: { secret: '[REDACTED]', ok: 'value' } });
  });

  it('enforces admin-only RBAC, same-origin CSRF, and Cache-Control: no-store on GET /api/system/backup', async () => {
    const adminKey = 'tc-admin-backup-test-12345';
    const clientKey = 'tc-client-backup-test-67890';
    const am = new AccountManager([
      {
        name: 'claude-live',
        type: 'oauth',
        provider: 'anthropic',
        accessToken: 'sk-ant-oat01-LIVEACCESSTOKEN99999999',
        refreshToken: 'sk-ant-ort01-LIVEREFRESHTOKEN99999999',
        expiresAt: Date.now() + 3600_000,
      },
    ]);
    const config = {
      proxy: {
        apiKey: adminKey,
        host: '127.0.0.1',
        clientKeys: [{ name: 'dev-client', key: clientKey }],
        upstream: 'http://127.0.0.1:1',
        webAuth: {
          passwordHash: 'scrypt$salt$adminhash12345',
          users: [{ username: 'ops-viewer', role: 'viewer', passwordHash: 'scrypt$salt$viewerhash999' }],
          smtp: { host: 'smtp.example.com', port: 587, user: 'alerts@example.com', pass: 'smtp-live-secret-999' },
        },
      },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
    };

    const server = createProxyServer(am, config, {});
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      // 1. Client key must be refused with 403
      const clientRes = await jsonRequest(server, '/agent-lb/api/system/backup', {
        headers: { 'x-api-key': clientKey },
      });
      assert.equal(clientRes.status, 403);

      // 2. Cross-origin browser request even with admin key must be refused with 403
      const csrfRes = await jsonRequest(server, '/agent-lb/api/system/backup', {
        headers: {
          'x-api-key': adminKey,
          origin: 'https://evil.example',
        },
      });
      assert.equal(csrfRes.status, 403);

      // 3. Valid admin request succeeds with no-store, attachment header, and zero raw secrets
      const adminRes = await jsonRequest(server, '/agent-lb/api/system/backup', {
        headers: { 'x-api-key': adminKey },
      });
      assert.equal(adminRes.status, 200);
      assert.equal(adminRes.headers['cache-control'], 'no-store');
      assert.match(adminRes.headers['content-disposition'] || '', /^attachment; filename="agent-lb-backup-\d{4}-\d{2}-\d{2}\.json"$/);
      assert.equal(adminRes.json.redacted, true);
      assert.equal(adminRes.json.accounts.length, 1);
      assert.equal(adminRes.json.accounts[0].hasCredential, true);
      assert.equal(adminRes.json.accounts[0].hasRefreshToken, true);
      assert.equal(adminRes.json.config.proxy.bind, '127.0.0.1');
      assert.equal(adminRes.json.config.proxy.hasAdminPassword, true);
      assert.equal(adminRes.json.config.proxy.users.length, 1);
      assert.equal(adminRes.json.config.proxy.users[0].username, 'ops-viewer');
      assert.equal(adminRes.json.config.proxy.smtp.hasPassword, true);
      assert.ok(adminRes.json.operationalState.healthCheck.recoveryStats);
      assert.ok(!adminRes.text.includes(adminKey));
      assert.ok(!adminRes.text.includes(clientKey));
      assert.ok(!adminRes.text.includes('adminhash12345'));
      assert.ok(!adminRes.text.includes('viewerhash999'));
      assert.ok(!adminRes.text.includes('smtp-live-secret-999'));
      assert.ok(!adminRes.text.includes('LIVEACCESSTOKEN99999999'));
      assert.ok(!adminRes.text.includes('LIVEREFRESHTOKEN99999999'));

      // 4. GET /api/health-check/status exposes bounded recoveryStats & recoveryHistory
      server.healthChecker.recordExternalRecovery({
        account: 'claude-live',
        provider: 'anthropic',
        outcome: 'recovered',
        status: 401,
        reason: 'token_refreshed',
      });
      const hcRes = await jsonRequest(server, '/agent-lb/api/health-check/status', {
        headers: { 'x-api-key': adminKey },
      });
      assert.equal(hcRes.status, 200);
      assert.equal(hcRes.json.healthCheck.recoveryStats.recovered, 1);
      assert.equal(hcRes.json.healthCheck.recoveryHistory[0].account, 'claude-live');
    } finally {
      server.healthChecker?.stop();
      server.alertNotifier?.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
