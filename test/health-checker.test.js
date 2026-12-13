import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { mergeAccountsForSave } from '../src/account-pairing.js';
import { updateAccountEntry } from '../src/identity.js';
import { FleetHealthChecker } from '../src/health-checker.js';
import { createProxyServer } from '../src/server.js';

describe('FleetHealthChecker Intelligent Auto Diagnostics', () => {
  it('correctly evaluates skip rules to preserve tokens', () => {
    const am = new AccountManager([], 0.98);
    const hc = new FleetHealthChecker(am, {
      trafficGracePeriodMs: 15 * 60 * 1000,
      errorBackoffMs: 60 * 60 * 1000,
    });
    const now = 1000000;

    // 1. Disabled account -> skip
    const accDisabled = { name: 'acc1', disabled: true };
    assert.deepEqual(hc.evaluateAccount(accDisabled, now), { shouldProbe: false, reason: 'disabled' });

    // 2. Recent user traffic -> skip (0 tokens)
    const accActive = { name: 'acc2', lastSuccess: now - (5 * 60 * 1000) };
    const evalActive = hc.evaluateAccount(accActive, now);
    assert.equal(evalActive.shouldProbe, false);
    assert.equal(evalActive.reason, 'recent_traffic');

    // 3. Active quota 5h reset in future -> skip (0 tokens)
    const accQuota = { name: 'acc3', quota: { unified5hReset: now + (60 * 60 * 1000) } };
    const evalQuota = hc.evaluateAccount(accQuota, now);
    assert.equal(evalQuota.shouldProbe, false);
    assert.equal(evalQuota.reason, 'quota_hold_active');

    // 4. Rate limited until future -> skip (0 tokens)
    const accThrottled = { name: 'acc4', rateLimitedUntil: now + 30000 };
    const evalThrottled = hc.evaluateAccount(accThrottled, now);
    assert.equal(evalThrottled.shouldProbe, false);
    assert.equal(evalThrottled.reason, 'rate_limited');

    // 5. Hard error backoff (403 entitlement) -> skip
    const acc403 = {
      name: 'acc5',
      lastError: { reason: 'entitlement', timestamp: now - (10 * 60 * 1000) }
    };
    const eval403 = hc.evaluateAccount(acc403, now);
    assert.equal(eval403.shouldProbe, false);
    assert.equal(eval403.reason, 'error_backoff');

    // 6. Hard error backoff expired -> needs probe
    const acc403Expired = {
      name: 'acc6',
      lastError: { reason: 'entitlement', timestamp: now - (70 * 60 * 1000) }
    };
    const evalExpired = hc.evaluateAccount(acc403Expired, now);
    assert.equal(evalExpired.shouldProbe, true);
    assert.equal(evalExpired.reason, 'needs_probe');

    // 7. Idle account with no recent traffic and no hold -> needs probe
    const accIdle = { name: 'acc7' };
    const evalIdle = hc.evaluateAccount(accIdle, now);
    assert.equal(evalIdle.shouldProbe, true);
    assert.equal(evalIdle.reason, 'needs_probe');
  });

  it('runs micro-ping with max_tokens: 1 and updates account state', async () => {
    let capturedBody = null;
    let mockServerHit = 0;

    const mockUpstream = http.createServer(async (req, res) => {
      mockServerHit++;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        content: [{ type: 'text', text: '1' }],
        usage: { input_tokens: 1, output_tokens: 1 }
      }));
    });

    await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;

    const accounts = [
      { name: 'acc-haiku', provider: 'anthropic', type: 'oauth', accessToken: 'token-h', upstream: upstreamUrl }
    ];
    const am = new AccountManager(accounts, 0.98);
    const hc = new FleetHealthChecker(am, {
      enabled: false, // manual check
      staggerMs: 0
    });

    try {
      const summary = await hc.runCheckCycle();
      assert.equal(summary.totalAccounts, 1);
      assert.equal(summary.probed, 1);
      assert.equal(summary.ok, 1);
      assert.equal(summary.tokensUsed, 2, 'Burned minimal 2 tokens (1 input, 1 output)');
      assert.equal(mockServerHit, 1);

      // Verify captured body has max_tokens: 1
      assert.equal(capturedBody.max_tokens, 1);
      assert.equal(capturedBody.model, 'claude-haiku-4-5-20251001');

      // Verify account state
      const acc = am.accounts[0];
      assert.equal(acc.lastTest?.ok, true);
      assert.equal(acc.lastTest?.source, 'auto-health-check');
      assert.equal(acc.lastTest?.tokensUsed, 2);
      assert.ok(acc.lastSuccess > 0, 'Recorded lastSuccess timestamp');
    } finally {
      mockUpstream.close();
      hc.stop();
    }
  });

  it('skips accounts with recent traffic and only checks idle accounts during cycle', async () => {
    let mockHits = 0;
    const mockUpstream = http.createServer((req, res) => {
      mockHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        content: [{ type: 'text', text: '1' }],
        usage: { input_tokens: 1, output_tokens: 1 }
      }));
    });
    await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;

    const accounts = [
      { name: 'acc-active', provider: 'anthropic', type: 'oauth', accessToken: 'tok1', upstream: upstreamUrl, lastSuccess: Date.now() },
      { name: 'acc-idle', provider: 'anthropic', type: 'oauth', accessToken: 'tok2', upstream: upstreamUrl, lastSuccess: 0 }
    ];
    const am = new AccountManager(accounts, 0.98);
    const hc = new FleetHealthChecker(am, {
      enabled: false,
      staggerMs: 0,
      trafficGracePeriodMs: 15 * 60 * 1000
    });

    try {
      const summary = await hc.runCheckCycle();
      assert.equal(summary.totalAccounts, 2);
      assert.equal(summary.skipped, 1, 'Active account skipped with 0 tokens');
      assert.equal(summary.probed, 1, 'Idle account probed');
      assert.equal(summary.ok, 1);
      assert.equal(mockHits, 1, 'Only 1 HTTP request made to upstream');
    } finally {
      mockUpstream.close();
      hc.stop();
    }
  });

  it('exposes /api/health-check/status, /run, and /config endpoints via proxy server', async () => {
    const accounts = [
      { name: 'acc-srv', provider: 'anthropic', type: 'oauth', accessToken: 'token-s', lastSuccess: Date.now() }
    ];
    const am = new AccountManager(accounts, 0.98);
    const server = createProxyServer(am, {
      proxy: { apiKey: 'tc-test-admin' },
      autoHealthCheck: { enabled: true, intervalSeconds: 600 }
    }, {}, null, null, null);

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      // 1. GET /api/health-check/status
      const resStatus = await fetch(`http://127.0.0.1:${port}/api/health-check/status`, {
        headers: { 'x-api-key': 'tc-test-admin' }
      });
      assert.equal(resStatus.status, 200);
      const jsonStatus = await resStatus.json();
      assert.equal(jsonStatus.ok, true);
      assert.equal(jsonStatus.healthCheck.enabled, true);
      assert.equal(jsonStatus.healthCheck.intervalSeconds, 600);

      // 2. POST /api/health-check/run (force: false)
      const resRun = await fetch(`http://127.0.0.1:${port}/api/health-check/run`, {
        method: 'POST',
        headers: { 'x-api-key': 'tc-test-admin', 'content-type': 'application/json' },
        body: JSON.stringify({ force: false })
      });
      assert.equal(resRun.status, 200);
      const jsonRun = await resRun.json();
      assert.equal(jsonRun.ok, true);
      assert.equal(jsonRun.summary.totalAccounts, 1);
      assert.equal(jsonRun.summary.skipped, 1, 'Skipped due to recent traffic');
      assert.equal(jsonRun.summary.probed, 0);
      assert.equal(jsonRun.summary.tokensUsed, 0);

      // 2b. POST /api/health-check/run (force: true)
      const resRunForce = await fetch(`http://127.0.0.1:${port}/api/health-check/run`, {
        method: 'POST',
        headers: { 'x-api-key': 'tc-test-admin', 'content-type': 'application/json' },
        body: JSON.stringify({ force: true })
      });
      assert.equal(resRunForce.status, 200);
      const jsonRunForce = await resRunForce.json();
      assert.equal(jsonRunForce.ok, true);
      assert.equal(jsonRunForce.summary.totalAccounts, 1);
      assert.equal(jsonRunForce.summary.probed, 1, 'Probed because force was true');
      assert.equal(jsonRunForce.summary.skipped, 0);

      // 3. POST /api/health-check/config
      const resConfig = await fetch(`http://127.0.0.1:${port}/api/health-check/config`, {
        method: 'POST',
        headers: { 'x-api-key': 'tc-test-admin', 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false, intervalSeconds: 1200 })
      });
      assert.equal(resConfig.status, 200);
      const jsonConfig = await resConfig.json();
      assert.equal(jsonConfig.ok, true);
      assert.equal(jsonConfig.healthCheck.enabled, false);
      assert.equal(jsonConfig.healthCheck.intervalSeconds, 1200);

      // 4. Verify /api/status contains autoHealthCheck
      const resOverall = await fetch(`http://127.0.0.1:${port}/api/status`, {
        headers: { 'x-api-key': 'tc-test-admin' }
      });
      const jsonOverall = await resOverall.json();
      assert.ok(jsonOverall.autoHealthCheck, 'autoHealthCheck is present in /api/status');
      assert.equal(jsonOverall.autoHealthCheck.enabled, false);
    } finally {
      server.close();
    }
  });

  it('correctly executes health check for Codex OAuth accounts with store: false and stream: true', async () => {
    let capturedBody = null;
    const mockUpstream = http.createServer((req, res) => {
      if (req.url.endsWith('/backend-api/codex/responses')) {
        let buf = '';
        req.on('data', c => { buf += c; });
        req.on('end', () => {
          capturedBody = JSON.parse(buf);
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"prompt_tokens":1,"completion_tokens":1}}}\n\n');
          res.end('data: [DONE]\n\n');
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;

    const accounts = [
      { name: 'codex-hc-test', provider: 'codex', type: 'oauth', accessToken: 'token-hc', upstream: upstreamUrl }
    ];
    const am = new AccountManager(accounts, 0.98);
    const hc = new FleetHealthChecker(am, { enabled: false, staggerMs: 0 });

    try {
      const summary = await hc.runCheckCycle();
      assert.equal(summary.totalAccounts, 1);
      assert.equal(summary.probed, 1);
      assert.equal(summary.ok, 1);
      assert.equal(summary.errors, 0);

      assert.equal(capturedBody.model, 'gpt-5.6-sol');
      assert.equal(capturedBody.store, false, 'store must be false for Codex OAuth');
      assert.equal(capturedBody.stream, true, 'stream must be true for Codex OAuth');
      assert.deepEqual(capturedBody.input, [{ role: 'user', content: [{ type: 'input_text', text: '1' }] }]);

      const acc = am.accounts[0];
      assert.equal(acc.lastTest?.ok, true);
      assert.equal(acc.lastTest?.source, 'auto-health-check');
      assert.equal(acc.lastError, null);
      assert.equal(acc.status, 'active');
    } finally {
      mockUpstream.close();
      hc.stop();
    }
  });

  it('auto-recovers Codex and Anthropic OAuth accounts on 401 by force-refreshing token and retrying once', async () => {
    let codexAuthHeaders = [];
    let anthropicAuthHeaders = [];
    const mockUpstream = http.createServer((req, res) => {
      if (req.url.endsWith('/backend-api/codex/responses')) {
        codexAuthHeaders.push(req.headers.authorization);
        if (req.headers.authorization === 'Bearer stale-codex-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Encountered invalidated oauth token for user, failing request' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"prompt_tokens":1,"completion_tokens":1}}}\n\n');
        res.end('data: [DONE]\n\n');
        return;
      }
      if (req.url.endsWith('/v1/messages')) {
        anthropicAuthHeaders.push(req.headers.authorization);
        if (req.headers.authorization === 'Bearer stale-claude-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid_token' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: 'claude-haiku-4-5-20251001',
          content: [{ type: 'text', text: '1' }],
          usage: { input_tokens: 1, output_tokens: 1 }
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;

    const accounts = [
      {
        name: 'codex-stale',
        provider: 'codex',
        type: 'oauth',
        accessToken: 'stale-codex-token',
        refreshToken: 'rt-codex',
        expiresAt: Date.now() + 9 * 24 * 3600_000,
        upstream: upstreamUrl,
        lastError: { reason: 'auth', status: 401, error: 'old 401', timestamp: Date.now() - 60_000 },
      },
      {
        name: 'claude-stale',
        provider: 'anthropic',
        type: 'oauth',
        accessToken: 'stale-claude-token',
        refreshToken: 'rt-claude',
        expiresAt: Date.now() + 24 * 3600_000,
        upstream: upstreamUrl,
        lastError: { reason: 'auth', status: 401, error: 'old 401', timestamp: Date.now() - 60_000 },
      },
    ];
    const am = new AccountManager(accounts, 0.98);
    const forceCalls = [];
    am.ensureTokenFresh = async (idx, force = false) => {
      forceCalls.push({ idx, force });
      if (!force) return;
      if (idx === 0) am.accounts[0].credential = 'fresh-codex-token';
      if (idx === 1) am.accounts[1].credential = 'fresh-claude-token';
    };

    const hc = new FleetHealthChecker(am, { enabled: false, staggerMs: 0 });
    try {
      const summary = await hc.runRecoveryCycle();
      assert.equal(summary.probed, 2);
      assert.equal(summary.recovered, 2);
      assert.equal(summary.errors, 0);
      assert.deepEqual(codexAuthHeaders, ['Bearer stale-codex-token', 'Bearer fresh-codex-token']);
      assert.deepEqual(anthropicAuthHeaders, ['Bearer stale-claude-token', 'Bearer fresh-claude-token']);
      assert.ok(forceCalls.some(c => c.idx === 0 && c.force === true));
      assert.ok(forceCalls.some(c => c.idx === 1 && c.force === true));
      assert.equal(am.accounts[0].lastError, null);
      assert.equal(am.accounts[0].status, 'active');
      assert.equal(am.accounts[1].lastError, null);
      assert.equal(am.accounts[1].status, 'active');
    } finally {
      mockUpstream.close();
      hc.stop();
    }
  });

  it('does not skip errored accounts as recent_traffic, skips dead refresh tokens, and applies recovery backoff', async () => {
    const now = 10_000_000;
    const am = new AccountManager([], 0.98);
    const hc = new FleetHealthChecker(am, {
      enabled: false,
      staggerMs: 0,
      trafficGracePeriodMs: 15 * 60 * 1000,
      errorBackoffMs: 60 * 60 * 1000,
    });

    // Account served traffic 3 min ago, then got a 401 error 1 min ago -> must NOT be skipped as recent_traffic
    const recentErr = {
      name: 'err-after-success',
      type: 'oauth',
      lastSuccess: now - 3 * 60_000,
      lastError: { reason: 'auth', status: 401, timestamp: now - 60_000 },
    };
    assert.equal(hc.isAccountErrored(recentErr), true);
    assert.equal(hc.evaluateAccount(recentErr, now).shouldProbe, true);

    // Account with confirmed dead refresh token -> skipped until refreshToken rotates on re-login
    const deadTokenAcc = {
      name: 'dead-rt',
      type: 'oauth',
      refreshToken: 'rt-dead',
      _deadRefreshToken: 'rt-dead',
      status: 'error',
    };
    assert.deepEqual(hc.evaluateAccount(deadTokenAcc, now), { shouldProbe: false, reason: 'dead_refresh_token' });
    deadTokenAcc.refreshToken = 'rt-new-after-relogin';
    assert.equal(hc.evaluateAccount(deadTokenAcc, now).shouldProbe, true);

    // Recovery cycle only probes errored accounts, skips healthy ones with 0 requests, and sets exponential backoff on failure
    let hits = 0;
    const mockUpstream = http.createServer((_req, res) => {
      hits++;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'still unauthorized' } }));
    });
    await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;

    const am2 = new AccountManager([
      { name: 'healthy-idle', provider: 'anthropic', type: 'oauth', accessToken: 'ok', upstream: upstreamUrl },
      {
        name: 'failing-auth',
        provider: 'anthropic',
        type: 'oauth',
        accessToken: 'bad',
        refreshToken: 'rt-unchanged',
        upstream: upstreamUrl,
        lastError: { reason: 'auth', status: 401, error: 'prev', timestamp: Date.now() - 10_000 },
      },
    ], 0.98);
    am2.ensureTokenFresh = async () => {}; // refresh produces no new token
    const hc2 = new FleetHealthChecker(am2, { enabled: false, staggerMs: 0 });
    try {
      const run1 = await hc2.runRecoveryCycle();
      assert.equal(run1.totalCandidates, 1, 'healthy idle account must not be touched by recovery cycle');
      assert.equal(run1.probed, 1);
      assert.equal(run1.errors, 1);
      assert.equal(hits, 1);
      assert.equal(am2.accounts[1].lastError.reason, 'auth');
      assert.match(am2.accounts[1].lastError.error, /still unauthorized/, '401 response body must remain readable when refresh does not replace token');
      assert.ok(am2.accounts[1]._recoveryBackoffUntil > Date.now(), 'failed recovery probe sets exponential backoff');

      // Immediate second recovery cycle skips the backed-off account
      const run2 = await hc2.runRecoveryCycle();
      assert.equal(run2.probed, 0);
      assert.equal(hits, 1);
    } finally {
      mockUpstream.close();
      hc2.stop();
    }
  });

  it('ensureTokenFresh clears stale auth error and restores active status when a new token is minted', async () => {
    const am = new AccountManager([
      {
        name: 'codex-refresh-heal',
        provider: 'codex',
        type: 'oauth',
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
        expiresAt: Date.now() + 9 * 24 * 3600_000,
      },
    ], 0.98);
    am.accounts[0].status = 'error';
    am.accounts[0].lastError = { reason: 'auth', status: 401, error: 'invalidated oauth token', timestamp: Date.now() };
    am._codexRefreshFn = async () => ({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      expiresAt: Date.now() + 10 * 24 * 3600_000,
    });

    await am.ensureTokenFresh(0, true);
    assert.equal(am.accounts[0].credential, 'new-access');
    assert.equal(am.accounts[0].lastError, null);
    assert.equal(am.accounts[0].status, 'active');

    // Also clears 'unauthorized' set by proxy failover path when refreshed again
    am.accounts[0].status = 'error';
    am.accounts[0].lastError = { reason: 'unauthorized', status: 401, error: 'proxy 401', timestamp: Date.now() };
    am.accounts[0]._lastRefreshAt = null;
    am._codexRefreshFn = async () => ({
      accessToken: 'newer-access',
      refreshToken: 'newer-refresh',
      expiresAt: Date.now() + 10 * 24 * 3600_000,
    });
    await am.ensureTokenFresh(0, true);
    assert.equal(am.accounts[0].lastError, null);
    assert.equal(am.accounts[0].status, 'active');
  });

  it('remembers rejected refresh tokens across restarts and clears the flag on re-enable or re-login', async () => {
    let calls = 0;
    const remembered = new AccountManager([
      {
        id: 'dead-codex',
        name: 'codex-dead',
        provider: 'codex',
        type: 'oauth',
        accessToken: 'old-access',
        refreshToken: 'dead-refresh',
        expiresAt: Date.now() - 1000,
        refreshRejected: true,
      },
    ], 0.98, {
      codexRefreshFn: async () => {
        calls += 1;
        throw Object.assign(new Error('nope'), { status: 401 });
      },
    });
    assert.equal(remembered.accounts[0].status, 'error');
    assert.equal(remembered.accounts[0]._deadRefreshToken, 'dead-refresh');
    await remembered.ensureTokenFresh(0, true);
    assert.equal(calls, 0);

    const notes = [];
    const fresh = new AccountManager([
      {
        id: 'soon-dead',
        name: 'codex-soon',
        provider: 'codex',
        type: 'oauth',
        accessToken: 'access',
        refreshToken: 'refresh',
        expiresAt: Date.now() - 1000,
      },
    ], 0.98, {
      codexRefreshFn: async () => {
        throw Object.assign(new Error('invalid'), { status: 401 });
      },
    });
    fresh.onRefreshRejected((idx) => notes.push(idx));
    await fresh.ensureTokenFresh(0);
    await fresh.ensureTokenFresh(0, true);
    assert.deepEqual(notes, [0]);
    assert.equal(fresh.accounts[0].refreshRejected, true);
    assert.equal(fresh.accounts[0].status, 'error');

    fresh.setDisabled(0, false);
    assert.equal(fresh.accounts[0].refreshRejected, false);
    assert.equal(fresh.accounts[0]._deadRefreshToken, null);
    assert.equal(notes.length, 2);

    // Re-login upsert clears refreshRejected so the account is not locked out on restart
    const updatedEntry = updateAccountEntry(
      { id: 'dead-codex', name: 'codex-dead', provider: 'codex', type: 'oauth', refreshToken: 'dead-refresh', refreshRejected: true },
      { provider: 'codex', type: 'oauth', accessToken: 'fresh-access', refreshToken: 'fresh-refresh', expiresAt: Date.now() + 3600_000 },
    );
    assert.equal('refreshRejected' in updatedEntry, false);

    // updateAccountTokens clears refreshRejected and mergeAccountsForSave propagates the cleared flag over stale disk state
    remembered.updateAccountTokens(0, {
      accessToken: 'relogin-access',
      refreshToken: 'dead-refresh',
      expiresAt: Date.now() + 3600_000,
    });
    assert.equal(remembered.accounts[0].refreshRejected, false);
    assert.equal(remembered.accounts[0]._deadRefreshToken, null);
    const saved = mergeAccountsForSave(
      [{ id: 'dead-codex', name: 'codex-dead', provider: 'codex', type: 'oauth', accessToken: 'old-access', refreshToken: 'dead-refresh', refreshRejected: true }],
      remembered.accounts,
      [{ id: 'dead-codex', name: 'codex-dead', provider: 'codex', type: 'oauth', accessToken: 'old-access', refreshToken: 'dead-refresh', refreshRejected: true }],
    );
    assert.equal('refreshRejected' in saved[0], false);
  });

  it('retries 401 when a concurrent refresh rotated the token mid-flight and backs off on unhandled 4xx', async () => {
    const auths = [];
    const mockUpstream = http.createServer((req, res) => {
      auths.push(req.headers.authorization);
      if (req.url.endsWith('/v1/messages') && req.headers.authorization === 'Bearer old-concurrent-token') {
        // Simulate another path refreshing the token while this 401 was in flight
        am.accounts[0].credential = 'refreshed-by-peer';
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'expired' } }));
        return;
      }
      if (req.url.endsWith('/v1/messages') && req.headers.authorization === 'Bearer refreshed-by-peer') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: 'claude-haiku-4-5-20251001', content: [{ type: 'text', text: '1' }], usage: { input_tokens: 1, output_tokens: 1 } }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
    await new Promise(resolve => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;

    const am = new AccountManager([
      {
        name: 'concurrent-acc',
        provider: 'anthropic',
        type: 'oauth',
        accessToken: 'old-concurrent-token',
        refreshToken: 'rt-c',
        upstream: upstreamUrl,
        lastError: { reason: 'auth', status: 401, error: 'stale', timestamp: Date.now() - 1000 },
      },
      {
        name: 'bad-404-acc',
        provider: 'anthropic',
        type: 'oauth',
        accessToken: 'other-tok',
        upstream: upstreamUrl,
        lastError: { reason: 'http_404', status: 404, error: 'not found', timestamp: Date.now() - 1000 },
      },
    ], 0.98);
    // Simulate _forcedRefreshFloorMs short-circuiting ensureTokenFresh to a no-op
    am.ensureTokenFresh = async () => {};
    const hc = new FleetHealthChecker(am, { enabled: false, staggerMs: 0 });
    try {
      const summary = await hc.runRecoveryCycle();
      assert.equal(summary.probed, 2);
      assert.equal(summary.recovered, 1);
      assert.deepEqual(auths.slice(0, 2), ['Bearer old-concurrent-token', 'Bearer refreshed-by-peer']);
      assert.equal(am.accounts[0].lastError, null);
      assert.ok(am.accounts[1]._recoveryBackoffUntil > Date.now(), 'unhandled 4xx must set exponential recovery backoff');
    } finally {
      mockUpstream.close();
      hc.stop();
    }
  });
});

