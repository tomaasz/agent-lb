import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AccountManager,
  DEFAULT_OAUTH_PROACTIVE_REFRESH_MARGIN_MS,
} from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { FleetHealthChecker } from '../src/health-checker.js';
import { Prober } from '../src/prober.js';
import { anthropicStreamFailure } from '../src/provider-translator.js';
import { tryRecoverGrokAccountFromLocalAuth } from '../src/grok-auth.js';
import { tryRecoverAnthropicAccountFromLocalAuth } from '../src/oauth.js';
import { isBackendQuotaExhausted } from '../src/backend-quota.js';
import { handleAgyCompletion } from '../src/agy-gateway.js';

const sse = (...events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

function responseCapture() {
  const res = new EventEmitter();
  res.headers = {};
  res.chunks = [];
  res.headersSent = false;
  res.writableEnded = false;
  res.writeHead = (code, h = {}) => {
    res.statusCode = code;
    res.headersSent = true;
    for (const [k, v] of Object.entries(h)) res.headers[k.toLowerCase()] = String(v);
  };
  res.write = (c) => { res.chunks.push(Buffer.from(c)); return true; };
  res.end = (c) => { if (c) res.chunks.push(Buffer.from(c)); res.writableEnded = true; res.emit('finish'); };
  return res;
}

describe('Grok resilience: health-check 401/overload recovery, usage probe pass, and local auth sync', () => {
  it('_probeGrok auto-recovers on 401 by re-minting/refreshing and retries once on 503/529 without CB trip', async () => {
    const auths = [];
    let attempt = 0;
    const am = new AccountManager([
      {
        name: 'grok-401',
        provider: 'grok',
        type: 'oauth',
        accessToken: 'cursor-sess-1',
        refreshToken: 'cursor-sess-1',
        oidcIssuer: 'https://cursor.com',
      },
      {
        name: 'grok-overloaded',
        provider: 'grok',
        type: 'oauth',
        accessToken: 'cursor-sess-2',
        refreshToken: 'cursor-sess-2',
        oidcIssuer: 'https://cursor.com',
      },
    ], 0.98, {
      forcedRefreshFloorMs: 0,
      grokMintFn: async (sess) => {
        if (sess === 'cursor-sess-1') {
          const n = auths.length;
          return { accessToken: n === 0 ? 'xai-stale-token-0123456789' : 'xai-fresh-token-0123456789', expiresAt: Date.now() + 3600_000 };
        }
        return { accessToken: 'xai-busy-token-0123456789', expiresAt: Date.now() + 3600_000 };
      },
    });
    am.accounts[0].lastError = { reason: 'auth', status: 401, error: 'old', timestamp: Date.now() - 10_000 };

    const hc = new FleetHealthChecker(am, {
      enabled: false,
      staggerMs: 0,
      overloadRetryDelayMs: 1,
      fetchFn: async (_url, opts) => {
        auths.push(opts.headers.authorization);
        if (opts.headers.authorization === 'Bearer xai-stale-token-0123456789') {
          return { ok: false, status: 401, body: { cancel: async () => {} } };
        }
        if (opts.headers.authorization === 'Bearer xai-fresh-token-0123456789') {
          return { ok: true, status: 200, body: { cancel: async () => {} } };
        }
        attempt++;
        return { ok: false, status: 503, body: { cancel: async () => {} } };
      },
    });

    try {
      const r0 = await hc.probeAccount(am.accounts[0]);
      assert.equal(r0.ok, true);
      assert.equal(r0.recoveredFrom401, true);
      assert.equal(am.accounts[0].lastError, null);
      assert.equal(am.accounts[0].status, 'active');

      const r1 = await hc.probeAccount(am.accounts[1]);
      assert.equal(r1.ok, false);
      assert.equal(r1.status, 503);
      assert.equal(r1.reason, 'overloaded');
      assert.equal(attempt, 2, 'must retry once on 503');
      assert.equal(am.accounts[1].consecutiveErrors || 0, 0, 'overload must not trip circuit breaker');
      assert.ok(am.accounts[1]._recoveryBackoffUntil > Date.now(), 'failed probe sets recovery backoff');
    } finally {
      hc.stop();
    }
  });

  it('applyGrokUsageData auto-recovers quota holds and enables zero-token recent_usage_probe skip', () => {
    const am = new AccountManager([
      { name: 'grok-1', provider: 'grok', type: 'oauth', accessToken: 's', refreshToken: 's', oidcIssuer: 'https://cursor.com' },
    ], 0.98);
    am.markRateLimited(0, 3600);
    am.accounts[0].lastError = { reason: 'quota', status: 429, error: 'spent', timestamp: Date.now() };

    am.applyGrokUsageData(0, { period: 'weekly', utilization: 0.12, resetAt: Date.now() + 86400_000 });
    assert.equal(am.accounts[0].status, 'active');
    assert.equal(am.accounts[0].rateLimitedUntil, null);
    assert.equal(am.accounts[0].lastError, null);

    const hc = new FleetHealthChecker(am, { trafficGracePeriodMs: 15 * 60_000 });
    const ev = hc.evaluateAccount(am.accounts[0]);
    assert.equal(ev.shouldProbe, false);
    assert.equal(ev.reason, 'recent_usage_probe');
  });

  it('tryRecoverGrokAccountFromLocalAuth matches strictly and _mintGrokAccess heals inline on 401', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentlb-grok-rec-'));
    try {
      const authPath = join(dir, 'auth.json');
      await writeFile(authPath, JSON.stringify({
        access_token: 'new-cursor-session-token-0123456789',
        refresh_token: 'new-cursor-session-token-0123456789',
        email: 'grok@example.com',
        user_id: 'grok-uid-1',
      }));

      const ok = await tryRecoverGrokAccountFromLocalAuth({
        provider: 'grok',
        type: 'oauth',
        accountId: 'grok-uid-1',
        email: 'grok@example.com',
        credential: 'old-token',
        refreshToken: 'dead-sess',
        _deadRefreshToken: 'dead-sess',
      }, { authPaths: [authPath] });
      assert.equal(ok.recovered, true);
      assert.equal(ok.tokens.refreshToken, 'new-cursor-session-token-0123456789');

      // Known accountId must NOT fall back to bare email when file has different user_id
      const mismatch = await tryRecoverGrokAccountFromLocalAuth({
        provider: 'grok',
        type: 'oauth',
        accountId: 'grok-uid-other',
        email: 'grok@example.com',
        credential: 'old-token',
        refreshToken: 'dead-sess',
      }, { authPaths: [authPath] });
      assert.equal(mismatch.recovered, false);

      // Inline recovery during _mintGrokAccess 401 must immediately mint a ready xAI token
      let mintCalls = 0;
      const am = new AccountManager([
        {
          name: 'grok-inline',
          provider: 'grok',
          type: 'oauth',
          accountId: 'grok-uid-1',
          accessToken: 'dead-sess',
          refreshToken: 'dead-sess',
          oidcIssuer: 'https://cursor.com',
        },
      ], 0.98, {
        grokMintFn: async (sess) => {
          mintCalls++;
          if (sess === 'dead-sess') throw Object.assign(new Error('rejected'), { status: 401 });
          return { accessToken: 'xai-minted-after-recovery-0123456789', expiresAt: Date.now() + 3600_000 };
        },
        grokLocalRecoveryFn: async () => ({
          recovered: true,
          source: authPath,
          tokens: {
            accessToken: 'new-cursor-session-token-0123456789',
            refreshToken: 'new-cursor-session-token-0123456789',
            expiresAt: Date.now() + 86400_000,
          },
        }),
      });
      await am.ensureTokenFresh(0);
      assert.equal(mintCalls, 2);
      assert.equal(am.accounts[0].status, 'active');
      assert.equal(am.accounts[0].refreshRejected, false);
      assert.equal(am.accounts[0].refreshToken, 'new-cursor-session-token-0123456789');
      assert.equal(am.accounts[0].credential, 'xai-minted-after-recovery-0123456789');
      assert.equal(am.accounts[0]._grokMint?.accessToken, 'xai-minted-after-recovery-0123456789');

      // Shared default importFrom with stored accountId must still enforce identity matching
      const sharedMismatch = await tryRecoverGrokAccountFromLocalAuth({
        provider: 'grok',
        type: 'oauth',
        accountId: 'grok-uid-other',
        importFrom: authPath,
        credential: 'old-token',
        refreshToken: 'dead-sess',
      }, { authPaths: [authPath] });
      assert.equal(sharedMismatch.recovered, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Anthropic resilience: 200 SSE overloaded failover, 529 health-check retry, usage auto-recovery, and proactive refresh', () => {
  it('anthropicStreamFailure classifies overloaded_error/api_error and ignores client/content events', () => {
    const ov = anthropicStreamFailure(sse(
      { type: 'ping' },
      { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
    ));
    assert.ok(ov);
    assert.equal(ov.isOverloaded, true);
    assert.equal(ov.type, 'overloaded_error');

    assert.equal(anthropicStreamFailure(sse(
      { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } },
    )), null);
    assert.equal(anthropicStreamFailure(sse(
      { type: 'message_start', message: { id: 'm1' } },
    )), null);
  });

  it('end-to-end: fails over to sibling Anthropic account when 200 SSE stream starts with overloaded_error', async () => {
    const seen = [];
    const mockUpstream = http.createServer((req, res) => {
      seen.push(req.headers['x-api-key'] || req.headers.authorization);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      if (req.headers['x-api-key'] === 'key-overloaded') {
        res.end(sse(
          { type: 'ping' },
          { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
        ));
        return;
      }
      res.end(sse(
        { type: 'message_start', message: { id: 'msg_ok', usage: { input_tokens: 5, output_tokens: 0 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anthropic sibling OK' } },
        { type: 'message_stop' },
      ));
    });
    await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;
    const am = new AccountManager([
      { name: 'anth-busy', provider: 'anthropic', type: 'apikey', apiKey: 'key-overloaded', priority: 0, upstream: upstreamUrl },
      { name: 'anth-ok', provider: 'anthropic', type: 'apikey', apiKey: 'key-ok', priority: 1, upstream: upstreamUrl },
    ], 0.98);
    const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test-key' } }, {}, null, null, null);
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = proxy.address().port;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'tc-test-key' },
        body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.match(text, /Anthropic sibling OK/);
      assert.deepEqual(seen, ['key-overloaded', 'key-ok']);
    } finally {
      proxy.close();
      mockUpstream.close();
    }
  });

  it('FleetHealthChecker retries once on Anthropic 529 and does not trip circuit breaker on persistent 529', async () => {
    let calls = 0;
    const am = new AccountManager([
      { name: 'anth-529', provider: 'anthropic', type: 'apikey', apiKey: 'k1' },
    ], 0.98);
    const hc = new FleetHealthChecker(am, {
      enabled: false,
      staggerMs: 0,
      overloadRetryDelayMs: 1,
      fetchFn: async () => {
        calls++;
        return {
          ok: false,
          status: 529,
          headers: new Headers(),
          json: async () => ({ error: { type: 'overloaded_error', message: 'Overloaded' } }),
          body: { cancel: async () => {} },
        };
      },
    });
    try {
      const res = await hc.probeAccount(am.accounts[0]);
      assert.equal(calls, 2);
      assert.equal(res.ok, false);
      assert.equal(res.status, 529);
      assert.equal(res.reason, 'overloaded');
      assert.equal(am.accounts[0].consecutiveErrors || 0, 0);
    } finally {
      hc.stop();
    }
  });

  it('applyUsageData auto-recovers quota holds, enables recent_usage_probe, and supports proactive refresh + local auth recovery', async () => {
    const now = 1_800_000_000_000;
    assert.equal(DEFAULT_OAUTH_PROACTIVE_REFRESH_MARGIN_MS, 30 * 60 * 1000);

    let refreshed = 0;
    const am = new AccountManager([
      {
        name: 'claude-proactive',
        provider: 'anthropic',
        type: 'oauth',
        accountUuid: 'uuid-claude-1',
        accessToken: 'old-a',
        refreshToken: 'old-r',
        expiresAt: now + 15 * 60_000,
      },
    ], 0.98, {
      refreshFn: async () => {
        refreshed++;
        return { accessToken: 'new-a', refreshToken: 'new-r', expiresAt: now + 8 * 3600_000 };
      },
    });

    assert.equal(am.isTokenDueForProactiveRefresh(am.accounts[0], now), true);

    am.markRateLimited(0, 3600);
    am.accounts[0].lastError = { reason: 'rate-limit', status: 429, error: 'quota 100%', timestamp: Date.now() };
    am.applyUsageData(0, { fiveHour: { utilization: 0.1 }, sevenDay: { utilization: 0.2 } });
    assert.equal(am.accounts[0].status, 'active');
    assert.equal(am.accounts[0].rateLimitedUntil, null);

    const hc = new FleetHealthChecker(am, { trafficGracePeriodMs: 15 * 60_000 });
    assert.equal(hc.evaluateAccount(am.accounts[0]).reason, 'recent_usage_probe');

    // Prober triggers proactive refresh when within 30m window
    am.accounts[0].expiresAt = Date.now() + 10 * 60_000;
    const prober = new Prober(am, {
      probeFn: async () => ({ fiveHour: { utilization: 0.1 }, sevenDay: { utilization: 0.2 } }),
    });
    await prober.probeAccount(am.accounts[0]);
    assert.equal(refreshed, 1);
    assert.equal(am.accounts[0].credential, 'new-a');

    // Local auth recovery verifies accountUuid on shared ~/.claude/.credentials.json
    const okRec = await tryRecoverAnthropicAccountFromLocalAuth({
      provider: 'anthropic',
      type: 'oauth',
      accountUuid: 'uuid-claude-1',
      credential: 'stale',
      refreshToken: 'dead-r',
      _deadRefreshToken: 'dead-r',
    }, {
      authPaths: ['/fake/.credentials.json'],
      importFn: async () => ({ accessToken: 'fresh-a', refreshToken: 'fresh-r', expiresAt: Date.now() + 3600_000 }),
      profileFn: async () => ({ accountUuid: 'uuid-claude-1', email: 'c@example.com' }),
    });
    assert.equal(okRec.recovered, true);

    const badRec = await tryRecoverAnthropicAccountFromLocalAuth({
      provider: 'anthropic',
      type: 'oauth',
      accountUuid: 'uuid-claude-other',
      importFrom: '~/.claude/.credentials.json',
      credential: 'stale',
      refreshToken: 'dead-r',
    }, {
      authPaths: ['~/.claude/.credentials.json'],
      importFn: async () => ({ accessToken: 'fresh-a', refreshToken: 'fresh-r', expiresAt: Date.now() + 3600_000 }),
      profileFn: async () => ({ accountUuid: 'uuid-claude-1', email: 'c@example.com' }),
    });
    assert.equal(badRec.recovered, false);
  });
});

describe('AGY queue_busy failover for non-sticky requests', () => {
  it('fails over to an idle sibling AGY account when the picked account rejects with AGY_QUEUE_FULL without sticky session', async () => {
    const workerB = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'ok-b', choices: [{ message: { content: 'served-by-b' } }] }));
    });
    await new Promise((resolve) => workerB.listen(0, '127.0.0.1', resolve));
    const portB = workerB.address().port;

    const accounts = [{ id: 'agy-a', name: 'A' }, { id: 'agy-b', name: 'B' }];
    const failures = [];
    const store = {
      pick(excluded) { return accounts.find((a) => !excluded.has(a.id)) || null; },
      markFailure(id, reason) { failures.push({ id, reason }); },
      markQuota() {},
      recordSuccess() {},
      recordRequest() {},
      recordEvent() {},
    };
    const pool = {
      busy() { return 0; },
      async acquire(id) {
        if (id === 'agy-a') throw Object.assign(new Error('full'), { code: 'AGY_QUEUE_FULL' });
        return { port: portB, token: 'tok-b', release() {} };
      },
    };
    const catalog = {
      resolveAlias(m) { return m; },
      async list() { return [{ id: 'agy-fast' }]; },
      supportsAccount() { return true; },
    };

    try {
      const req = new EventEmitter();
      req.headers = {};
      const res = responseCapture();
      await handleAgyCompletion(req, res, {
        body: Buffer.from(JSON.stringify({ model: 'agy-fast', stream: false, messages: [{ role: 'user', content: 'hi' }] })),
        model: 'agy-fast',
        store,
        pool,
        catalog,
        client: 'akta-trans',
      });
      assert.equal(res.statusCode, 200);
      assert.match(Buffer.concat(res.chunks).toString('utf8'), /served-by-b/);
      assert.equal(failures.length, 0, 'queue_busy must not penalize agy-a health');
    } finally {
      workerB.close();
    }
  });
});

describe('BYOK / Backend-Quota exhausted balance gating and automatic recovery', () => {
  it('gates exhausted negative/zero backend balance and auto-recovers when balance is restored', () => {
    assert.equal(isBackendQuotaExhausted({ label: 'Balance', text: '$-0.13 (exhausted)', balance: -0.13 }), true);
    assert.equal(isBackendQuotaExhausted({ label: 'Balance', text: '$0.00 (exhausted)', balance: 0 }), true);
    assert.equal(isBackendQuotaExhausted({ label: 'Balance', text: '$12.50', balance: 12.5 }), false);
    assert.equal(isBackendQuotaExhausted({ label: 'Saldo', text: 'Abonament ChatGPT PLUS (nielimitowany kwotowo)' }), false);

    const am = new AccountManager([
      { name: 'Pandora', provider: 'anthropic', type: 'apikey', apiKey: 'sk-p', upstream: 'https://api.mwapi.dev' },
    ], 0.98);
    am.applyBackendQuota(0, { label: 'Balance', text: '$-0.13 (exhausted)', utilization: 1, balance: -0.13, currency: 'USD' });
    assert.equal(am.unavailableReason(am.accounts[0]), 'exhausted');
    assert.equal(am._isProbeable(am.accounts[0]), false);

    const hc = new FleetHealthChecker(am, { enabled: false });
    assert.deepEqual(hc.evaluateAccount(am.accounts[0]), { shouldProbe: false, reason: 'backend_quota_exhausted' });

    // Top-up detected by Prober restores account automatically (even if prior 403 entitlement cooldown was armed)
    am.markEntitlementDenied(0);
    am.accounts[0].lastError = { reason: 'entitlement', status: 403, error: 'Insufficient account balance', timestamp: Date.now() };
    am.applyBackendQuota(0, { label: 'Balance', text: '$25.00', utilization: 0, balance: 25, currency: 'USD' });
    assert.equal(am.unavailableReason(am.accounts[0]), null);
    assert.equal(am.accounts[0].entitlementDeniedUntil, null);
    assert.equal(am.accounts[0].lastError, null);
    assert.equal(am.accounts[0].status, 'active');
  });
});
