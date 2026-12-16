import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager, DEFAULT_CODEX_PROACTIVE_REFRESH_MARGIN_MS } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { FleetHealthChecker, parseCodexHealthSse } from '../src/health-checker.js';
import { Prober } from '../src/prober.js';
import { codexStreamFailure } from '../src/provider-translator.js';
import { classifyCircuitFailure } from '../src/circuit-breaker.js';
import {
  importCodexCredentials,
  parseCodexResetCredits,
  tryRecoverCodexAccountFromLocalAuth,
} from '../src/codex-auth.js';
import {
  NO_CREDITS_COOLDOWN_MS,
  isCodexResetEligible,
  triggerCodexAutoReset,
} from '../src/codex-reset.js';

const sse = (...events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

function fakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

describe('Package A: Codex SSE failover, circuit breaker, and throttled auto-recovery', () => {
  it('codexStreamFailure detects retryable Codex SSE errors and ignores client/quota/capacity ones', () => {
    const overloaded = codexStreamFailure(sse(
      { type: 'response.created', response: {} },
      { type: 'response.failed', response: { error: { code: 'server_is_overloaded', message: 'Our servers are currently overloaded. Please try again later.' } } },
    ));
    assert.ok(overloaded);
    assert.equal(overloaded.code, 'server_is_overloaded');
    assert.equal(overloaded.isOverloaded, true);
    assert.equal(overloaded.isRateLimit, false);

    const rateLimited = codexStreamFailure(sse(
      { type: 'error', error: { code: 'rate_limit_exceeded', message: 'Too fast', resets_in_seconds: 45 } },
    ));
    assert.ok(rateLimited);
    assert.equal(rateLimited.isRateLimit, true);
    assert.equal(rateLimited.resetSeconds, 45);

    assert.equal(codexStreamFailure(sse(
      { type: 'response.failed', response: { error: { code: 'context_length_exceeded', message: 'too long' } } },
    )), null);
    assert.equal(codexStreamFailure(sse(
      { type: 'response.failed', response: { error: { code: 'usage_limit_reached', message: 'spent' } } },
    )), null);
    assert.equal(codexStreamFailure(sse(
      { type: 'response.failed', response: { error: { type: 'server_error', message: 'Selected model is at capacity' } } },
    )), null);
  });

  it('circuit breaker classifies server_is_overloaded and internal_error as tripping SSE signals', () => {
    assert.equal(classifyCircuitFailure({ sseErrorType: 'server_is_overloaded', provider: 'codex' }).trips, true);
    assert.equal(classifyCircuitFailure({ sseErrorType: 'internal_error', provider: 'codex' }).trips, true);
  });

  it('end-to-end: fails over to healthy sibling Codex account on server_is_overloaded (non-streaming and streaming)', async () => {
    const seenTokens = [];
    const mockUpstream = http.createServer((req, res) => {
      seenTokens.push(req.headers.authorization);
      if (req.url === '/backend-api/codex/responses') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        if (req.headers.authorization === 'Bearer tok-overloaded') {
          res.write(sse(
            { type: 'response.created', response: { id: 'resp_fail' } },
            { type: 'response.failed', response: { id: 'resp_fail', error: { code: 'server_is_overloaded', message: 'Our servers are currently overloaded. Please try again later.' } } },
          ));
          res.end();
          return;
        }
        res.write(sse(
          { type: 'response.created', response: { id: 'resp_ok', created_at: 1700000000 } },
          { type: 'response.output_text.delta', delta: 'Recovered on sibling!' },
          { type: 'response.completed', response: { id: 'resp_ok', usage: { input_tokens: 10, output_tokens: 4 } } },
        ));
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;
    const am = new AccountManager([
      { name: 'codex-overloaded', provider: 'codex', type: 'oauth', accessToken: 'tok-overloaded', priority: 0, upstream: upstreamUrl },
      { name: 'codex-healthy', provider: 'codex', type: 'oauth', accessToken: 'tok-healthy', priority: 1, upstream: upstreamUrl },
    ], 0.98);
    const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test-key' } }, {}, null, null, null);
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = proxy.address().port;

    try {
      // 1. Non-streaming failover
      const resNonStream = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tc-test-key' },
        body: JSON.stringify({ model: 'codex', messages: [{ role: 'user', content: 'hi' }], stream: false }),
      });
      assert.equal(resNonStream.status, 200);
      const bodyJson = await resNonStream.json();
      assert.equal(bodyJson.choices[0].message.content, 'Recovered on sibling!');
      assert.deepEqual(seenTokens.slice(0, 2), ['Bearer tok-overloaded', 'Bearer tok-healthy']);

      // 2. Streaming failover
      const resStream = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tc-test-key' },
        body: JSON.stringify({ model: 'codex', messages: [{ role: 'user', content: 'hi stream' }], stream: true }),
      });
      assert.equal(resStream.status, 200);
      const streamText = await resStream.text();
      assert.match(streamText, /Recovered on sibling!/);
    } finally {
      proxy.close();
      mockUpstream.close();
    }
  });

  it('applyCodexUsageData auto-recovers quota-throttled accounts when headroom returns but keeps brief RPM throttles', () => {
    const am = new AccountManager([
      { name: 'codex-usage-throttled', provider: 'codex', type: 'oauth', accessToken: 'tok-1' },
      { name: 'codex-burst-throttled', provider: 'codex', type: 'oauth', accessToken: 'tok-2' },
    ], 0.98);

    // Account 0: held for 1 hour after usage_limit_reached
    am.markRateLimited(0, 3600);
    am.accounts[0].lastError = { reason: 'usage-limit', status: 429, error: 'spent', timestamp: Date.now() };
    am.applyCodexUsageData(0, { fiveHour: { utilization: 0.05 }, sevenDay: { utilization: 0.20 } });
    assert.equal(am.accounts[0].status, 'active');
    assert.equal(am.accounts[0].rateLimitedUntil, null);
    assert.equal(am.accounts[0].lastError, null);
    assert.ok(am.accounts[0]._lastCodexUsageOkAt > 0);

    // Account 1: short 60s burst rate-limit should NOT be cleared early by wham/usage
    am.markRateLimited(1, 60);
    am.accounts[1].lastError = { reason: 'rate-limit', status: 429, error: 'slow down', timestamp: Date.now() };
    am.applyCodexUsageData(1, { fiveHour: { utilization: 0.10 }, sevenDay: { utilization: 0.10 } });
    assert.equal(am.accounts[1].status, 'throttled');
    assert.ok(am.accounts[1].rateLimitedUntil > Date.now());
  });

  it('single-account server_is_overloaded records CB failure once (non-stream) and keeps CB failure in finally (stream), and pinned requests never leak', async () => {
    const seenAuth = [];
    const mockUpstream = http.createServer((req, res) => {
      seenAuth.push(req.headers.authorization);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.end(sse(
        { type: 'response.created', response: { id: 'resp_fail' } },
        { type: 'response.failed', response: { id: 'resp_fail', error: { code: 'server_is_overloaded', message: 'Overloaded' } } },
      ));
    });
    await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;

    // Single-account test
    const am1 = new AccountManager([
      { id: 'single-codex', name: 'codex-only', provider: 'codex', type: 'oauth', accessToken: 'tok-only', upstream: upstreamUrl },
    ], 0.98);
    const proxy1 = createProxyServer(am1, { proxy: { apiKey: 'tc-test-key' } }, {}, null, null, null);
    await new Promise((resolve) => proxy1.listen(0, '127.0.0.1', resolve));
    const port1 = proxy1.address().port;

    // Pinned-request multi-account test
    const am2 = new AccountManager([
      { id: 'pin-1', name: 'codex-pinned', provider: 'codex', type: 'oauth', accessToken: 'tok-pin', upstream: upstreamUrl },
      { id: 'pin-2', name: 'codex-other', provider: 'codex', type: 'oauth', accessToken: 'tok-other', upstream: upstreamUrl },
    ], 0.98);
    const proxy2 = createProxyServer(am2, { proxy: { apiKey: 'tc-test-key' } }, {}, null, null, null);
    await new Promise((resolve) => proxy2.listen(0, '127.0.0.1', resolve));
    const port2 = proxy2.address().port;

    try {
      const rNonStream = await fetch(`http://127.0.0.1:${port1}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tc-test-key' },
        body: JSON.stringify({ model: 'codex', messages: [{ role: 'user', content: 'hi' }], stream: false }),
      });
      assert.equal(rNonStream.status, 502);
      const cbAfterNonStream = am1.circuitBreaker.statusForAccount('single-codex');
      assert.equal(cbAfterNonStream.byFamily.other.consecutiveFailures, 1, 'non-stream failure must be counted once, not twice');

      const rStream = await fetch(`http://127.0.0.1:${port1}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tc-test-key' },
        body: JSON.stringify({ model: 'codex', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      });
      assert.equal(rStream.status, 200);
      await rStream.text();
      const cbAfterStream = am1.circuitBreaker.statusForAccount('single-codex');
      assert.equal(cbAfterStream.byFamily.other.consecutiveFailures, 2, 'finally must not clear stream CB failure');

      // Pinned request must never fail over to codex-other
      seenAuth.length = 0;
      const rPinned = await fetch(`http://127.0.0.1:${port2}/tc-acct/codex-pinned/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tc-test-key' },
        body: JSON.stringify({ model: 'codex', messages: [{ role: 'user', content: 'hi' }], stream: false }),
      });
      assert.equal(rPinned.status, 502);
      assert.deepEqual(seenAuth, ['Bearer tok-pin']);
    } finally {
      proxy1.close();
      proxy2.close();
      mockUpstream.close();
    }
  });

  it('recordAccountSuccess clears stale failed lastTest so healthy live traffic clears error badges', () => {
    const am = new AccountManager([{ name: 'codex-1', provider: 'codex', type: 'oauth', accessToken: 'tok' }], 0.98);
    am.accounts[0].lastTest = { ok: false, status: 503, reason: 'overloaded', error: 'busy', timestamp: Date.now() };
    am.recordAccountSuccess(am.accounts[0]);
    assert.equal(am.accounts[0].lastTest, null);
  });
});

describe('Package B: Codex health-check diagnostics, overload retry, and zero-token usage pass', () => {
  it('parseCodexHealthSse classifies server_is_overloaded, usage_limit_reached, and response.incomplete', () => {
    const ov = parseCodexHealthSse(sse(
      { type: 'response.failed', response: { error: { code: 'server_is_overloaded', message: 'Busy right now' } } },
    ));
    assert.equal(ov.ok, false);
    assert.equal(ov.kind, 'overloaded');
    assert.equal(ov.code, 'server_is_overloaded');
    assert.match(ov.message, /Busy right now/);

    const quota = parseCodexHealthSse(sse(
      { type: 'response.failed', response: { error: { code: 'usage_limit_reached', message: 'Limit hit', resets_in_seconds: 1800 } } },
    ));
    assert.equal(quota.ok, false);
    assert.equal(quota.kind, 'quota');
    assert.equal(quota.resetSeconds, 1800);

    const inc = parseCodexHealthSse(sse(
      { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
    ));
    assert.equal(inc.ok, false);
    assert.equal(inc.kind, 'incomplete');
    assert.equal(inc.code, 'max_output_tokens');
  });

  it('retries once on server_is_overloaded and avoids tripping circuit breaker on persistent overload', async () => {
    let attempts = 0;
    const mockUpstream = http.createServer((_req, res) => {
      attempts++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (attempts === 1) {
        // First account: transient overload on attempt 1, succeeds on retry attempt 2
        res.end(sse({ type: 'response.failed', response: { error: { code: 'server_is_overloaded', message: 'Try again later' } } }));
        return;
      }
      if (attempts === 2) {
        res.end(sse({ type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } }));
        return;
      }
      // Second account: persistently overloaded on both attempts
      res.end(sse({ type: 'response.failed', response: { error: { code: 'server_is_overloaded', message: 'Servers overloaded' } } }));
    });
    await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;

    const am = new AccountManager([
      { name: 'codex-transient', provider: 'codex', type: 'oauth', accessToken: 'tok-1', upstream: upstreamUrl },
      { name: 'codex-busy', provider: 'codex', type: 'oauth', accessToken: 'tok-2', upstream: upstreamUrl },
    ], 0.98);
    const hc = new FleetHealthChecker(am, { enabled: false, staggerMs: 0, overloadRetryDelayMs: 1 });

    try {
      const summary = await hc.runCheckCycle();
      assert.equal(summary.ok, 1);
      assert.equal(summary.errors, 1);
      assert.equal(am.accounts[0].lastTest.ok, true);
      assert.equal(am.accounts[1].lastTest.ok, false);
      assert.equal(am.accounts[1].lastTest.status, 503);
      assert.equal(am.accounts[1].lastTest.reason, 'overloaded');
      assert.match(am.accounts[1].lastTest.error, /server_is_overloaded/);
      assert.equal(am.accounts[1].consecutiveErrors || 0, 0, 'transient overload probe must not trip circuit breaker');
      assert.equal(am.accounts[1].circuitBreakerUntil || null, null);
    } finally {
      hc.stop();
      mockUpstream.close();
    }
  });

  it('handles non-200 HTTP status returned on overload retry (e.g. 429 usage_limit_reached)', async () => {
    let attempts = 0;
    const mockUpstream = http.createServer((_req, res) => {
      attempts++;
      if (attempts === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(sse({ type: 'response.failed', response: { error: { code: 'server_is_overloaded', message: 'Busy' } } }));
        return;
      }
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'usage_limit_reached', resets_in_seconds: 1800, message: 'Quota spent' } }));
    });
    await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;
    const am = new AccountManager([
      { name: 'codex-retry-429', provider: 'codex', type: 'oauth', accessToken: 'tok-1', upstream: upstreamUrl },
    ], 0.98);
    const hc = new FleetHealthChecker(am, { enabled: false, staggerMs: 0, overloadRetryDelayMs: 1 });
    try {
      const summary = await hc.runCheckCycle();
      assert.equal(summary.errors, 1);
      assert.equal(am.accounts[0].lastTest.status, 429);
      assert.equal(am.accounts[0].lastTest.reason, 'quota');
      assert.equal(am.accounts[0].status, 'exhausted');
    } finally {
      hc.stop();
      mockUpstream.close();
    }
  });

  it('evaluateAccount skips healthy Codex OAuth accounts with recent wham/usage probe', () => {
    const now = 10_000_000;
    const am = new AccountManager([], 0.98);
    const hc = new FleetHealthChecker(am, { trafficGracePeriodMs: 15 * 60_000 });

    const healthyCodex = {
      name: 'codex-fresh-probe',
      provider: 'codex',
      type: 'oauth',
      _lastCodexUsageOkAt: now - 60_000,
    };
    assert.equal(hc.evaluateAccount(healthyCodex, now).shouldProbe, false);
    assert.equal(hc.evaluateAccount(healthyCodex, now).reason, 'recent_usage_probe');

    // Errored Codex account must still be probed even if usage probe was recent
    const erroredCodex = {
      ...healthyCodex,
      lastTest: { ok: false, reason: 'overloaded', timestamp: now - 30_000 },
    };
    assert.equal(hc.evaluateAccount(erroredCodex, now).shouldProbe, true);
  });
});

describe('Package C: Proactive Codex token keep-alive and local auth auto-recovery', () => {
  it('identifies Codex OAuth accounts due for proactive refresh within 48h margin', () => {
    const now = 1_800_000_000_000;
    const am = new AccountManager([
      { name: 'codex-soon', provider: 'codex', type: 'oauth', accessToken: 'a', refreshToken: 'r', expiresAt: now + 24 * 3600_000 },
      { name: 'codex-plenty', provider: 'codex', type: 'oauth', accessToken: 'a', refreshToken: 'r', expiresAt: now + 8 * 24 * 3600_000 },
      { name: 'claude-soon', provider: 'anthropic', type: 'oauth', accessToken: 'a', refreshToken: 'r', expiresAt: now + 24 * 3600_000 },
    ], 0.98);

    assert.equal(DEFAULT_CODEX_PROACTIVE_REFRESH_MARGIN_MS, 48 * 60 * 60 * 1000);
    assert.equal(am.isTokenDueForProactiveRefresh(am.accounts[0], now), true);
    assert.equal(am.isTokenDueForProactiveRefresh(am.accounts[1], now), false);
    assert.equal(am.isTokenDueForProactiveRefresh(am.accounts[2], now), false);
  });

  it('Prober triggers proactive Codex refresh when token enters the 48h window', async () => {
    let refreshed = 0;
    const am = new AccountManager([
      {
        name: 'codex-proactive',
        provider: 'codex',
        type: 'oauth',
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
        expiresAt: Date.now() + 12 * 3600_000,
      },
    ], 0.98, {
      codexRefreshFn: async () => {
        refreshed++;
        return {
          accessToken: 'new-access',
          refreshToken: 'new-refresh',
          expiresAt: Date.now() + 10 * 24 * 3600_000,
        };
      },
    });
    const prober = new Prober(am, {
      codexProbeFn: async () => ({ fiveHour: { utilization: 0.1 }, sevenDay: { utilization: 0.2 } }),
    });
    await prober.probeAccount(am.accounts[0]);
    assert.equal(refreshed, 1);
    assert.equal(am.accounts[0].credential, 'new-access');
  });

  it('tryRecoverCodexAccountFromLocalAuth reads ~/.codex/auth.json, matches identity strictly, and decodes JWT exp', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentlb-codex-rec-'));
    try {
      const authPath = join(dir, 'auth.json');
      const expSec = Math.floor(Date.now() / 1000) + 86400 * 9;
      await writeFile(authPath, JSON.stringify({
        tokens: {
          access_token: fakeJwt({ exp: expSec }),
          refresh_token: 'rt-fresh-from-cli',
          id_token: fakeJwt({
            email: 'user@example.com',
            'https://api.openai.com/auth': { chatgpt_account_id: 'acct-123', chatgpt_plan_type: 'plus' },
          }),
          account_id: 'acct-123',
        },
      }));

      const imported = await importCodexCredentials(authPath);
      assert.equal(imported.expiresAt, expSec * 1000);

      // Matching account recovers
      const matched = await tryRecoverCodexAccountFromLocalAuth({
        provider: 'codex',
        type: 'oauth',
        accountId: 'acct-123',
        email: 'user@example.com',
        credential: 'old-access',
        refreshToken: 'rt-dead',
        _deadRefreshToken: 'rt-dead',
      }, { authPaths: [authPath] });
      assert.equal(matched.recovered, true);
      assert.equal(matched.tokens.refreshToken, 'rt-fresh-from-cli');
      assert.equal(matched.tokens.expiresAt, expSec * 1000);

      // Different account must NOT adopt tokens
      const mismatched = await tryRecoverCodexAccountFromLocalAuth({
        provider: 'codex',
        type: 'oauth',
        accountId: 'acct-other',
        email: 'other@example.com',
        credential: 'old-access',
        refreshToken: 'rt-dead',
      }, { authPaths: [authPath] });
      assert.equal(mismatched.recovered, false);

      // Account with known accountId must NOT fall back to bare email if candidate has no accountId
      const authNoIdPath = join(dir, 'auth-no-id.json');
      await writeFile(authNoIdPath, JSON.stringify({
        tokens: {
          access_token: fakeJwt({ exp: expSec }),
          refresh_token: 'rt-other-workspace',
          id_token: fakeJwt({ email: 'user@example.com' }),
        },
      }));
      const noFallback = await tryRecoverCodexAccountFromLocalAuth({
        provider: 'codex',
        type: 'oauth',
        accountId: 'acct-123',
        email: 'user@example.com',
        credential: 'old-access',
        refreshToken: 'rt-dead',
      }, { authPaths: [authNoIdPath] });
      assert.equal(noFallback.recovered, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('ensureTokenFresh auto-heals from local auth on refresh_token_invalidated and Prober/HealthChecker recover dead tokens', async () => {
    const persisted = [];
    const am = new AccountManager([
      {
        id: 'acct-1',
        name: 'codex-heal-inline',
        provider: 'codex',
        type: 'oauth',
        accountId: 'uuid-1',
        email: 'a@example.com',
        accessToken: 'stale-access',
        refreshToken: 'dead-rt',
        expiresAt: Date.now() - 1000,
      },
    ], 0.98, {
      codexRefreshFn: async () => {
        throw Object.assign(new Error('refresh_token_invalidated'), { status: 401 });
      },
      codexLocalRecoveryFn: async () => ({
        recovered: true,
        source: '~/.codex/auth.json',
        tokens: {
          accessToken: 'healed-access',
          refreshToken: 'healed-rt',
          expiresAt: Date.now() + 9 * 24 * 3600_000,
        },
      }),
    });
    am.onTokenRefresh((idx, tokens) => persisted.push({ idx, tokens }));

    await am.ensureTokenFresh(0);
    assert.equal(am.accounts[0].status, 'active');
    assert.equal(am.accounts[0].refreshRejected, false);
    assert.equal(am.accounts[0]._deadRefreshToken, null);
    assert.equal(am.accounts[0].credential, 'healed-access');
    assert.equal(persisted.length, 1);

    // Dead-token account later healed during Prober.probeAll()
    let localAvailable = false;
    const am2 = new AccountManager([
      {
        id: 'acct-2',
        name: 'codex-dead-then-healed',
        provider: 'codex',
        type: 'oauth',
        accountId: 'uuid-2',
        accessToken: 'old-a',
        refreshToken: 'dead-rt-2',
        refreshRejected: true,
      },
    ], 0.98, {
      codexLocalRecoveryFn: async () => (localAvailable
        ? {
            recovered: true,
            source: '~/.codex/auth.json',
            tokens: { accessToken: 'cli-a', refreshToken: 'cli-rt', expiresAt: Date.now() + 9 * 24 * 3600_000 },
          }
        : { recovered: false }),
    });
    localAvailable = true;
    let probedWith = null;
    const prober = new Prober(am2, {
      codexProbeFn: async (acct) => {
        probedWith = acct.credential;
        return { fiveHour: { utilization: 0 }, sevenDay: { utilization: 0 } };
      },
    });
    await prober.probeAll();
    assert.equal(am2.accounts[0].status, 'active');
    assert.equal(am2.accounts[0].refreshRejected, false);
    assert.equal(probedWith, 'cli-a');
  });
});

describe('Package D: AutoReset zero-credit cooldown and skip behavior', () => {
  it('applyCodexUsageData stamps resetCredits.lastChecked so zero-credit accounts skip auto-reset cleanly', () => {
    const parsed = parseCodexResetCredits({ available_count: 0, credits: [] });
    assert.equal(parsed.available, 0);

    const am = new AccountManager([
      { name: 'codex-0', provider: 'codex', type: 'oauth', accessToken: 'tok' },
    ], 0.98, { autoResetCredits: false });
    am.applyCodexUsageData(0, { fiveHour: { utilization: 0.98 }, resetCredits: parsed });
    assert.ok(am.accounts[0].quota.resetCredits.lastChecked > 0);

    const elig = isCodexResetEligible(am.accounts[0]);
    assert.equal(elig.eligible, false);
    assert.equal(elig.reason, 'no_credits_available');
  });

  it('triggerCodexAutoReset uses >=60m cooldown aligned to 5h reset without escalating failure counter on 0 credits', async () => {
    const now = Date.now();
    const acct = {
      name: 'codex-no-credits-2',
      provider: 'codex',
      type: 'oauth',
      quota: { unified5h: 0.98, unified5hReset: now + 3 * 60 * 60_000 },
    };
    const am = { accounts: [acct] };
    const res = await triggerCodexAutoReset(am, 0, {
      consumeFn: async () => ({ ok: false, error: 'Brak dostępnych kredytów resetu dla tego konta.' }),
      log: () => {},
      warn: () => {},
    });
    assert.equal(res.ok, false);
    assert.ok(res.cooldownMs >= NO_CREDITS_COOLDOWN_MS);
    assert.ok(res.cooldownMs >= 2.9 * 60 * 60_000, 'aligns cooldown to upcoming 5h reset');
    assert.equal(acct._resetFailures || 0, 0, 'missing credits is not an account error');
    assert.equal(acct._lastResetError || null, null);
  });
});
