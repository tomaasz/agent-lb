import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { parseGrokAuth, refreshGrokToken, mintGrokAccessToken, fetchGrokUsage, GrokLoginManager } from '../src/grok-auth.js';
import { applyAuthHeaders, isGrokAccount, upstreamFor } from '../src/provider.js';
import { AccountManager } from '../src/account-manager.js';
import { mergeAccountsForSave } from '../src/account-pairing.js';
import { Prober } from '../src/prober.js';
import { FleetHealthChecker } from '../src/health-checker.js';
import { ProviderModelCatalog } from '../src/provider-models.js';
import { Warmer } from '../src/warmer.js';
import { accountMatchesFailoverTarget } from '../src/byok-routing.js';

const TOKEN = 'grok-access-token-0123456789abcd';

describe('Grok subscription accounts', () => {
  it('reads the CLI session file without treating it as an API key', () => {
    const parsed = parseGrokAuth({
      'https://auth.x.ai::client': {
        key: TOKEN,
        email: 'person@example.com',
        refresh_token: 'refresh-token-value',
        expires_at: '2030-01-01T00:00:00Z',
        oidc_client_id: 'client-1',
        oidc_issuer: 'https://auth.x.ai',
        user_id: 'user-1',
      },
    });
    assert.equal(parsed.accessToken, TOKEN);
    assert.equal(parsed.email, 'person@example.com');
    assert.equal(parsed.clientId, 'client-1');
    assert.equal(parsed.issuer, 'https://auth.x.ai');
    assert.equal(parsed.expiresAt, Date.parse('2030-01-01T00:00:00Z'));
    assert.equal(parseGrokAuth({ key: 'short' }), null);
  });

  it('refuses to send a refresh token when the session has no xAI client', async () => {
    await assert.rejects(
      () => refreshGrokToken('refresh-token-value', { issuer: 'https://auth.x.ai' }),
      err => err.status === 400,
    );
    await assert.rejects(
      () => refreshGrokToken('refresh-token-value', { clientId: 'client-1', issuer: 'https://example.test' }),
      err => err.status === 400,
    );
  });

  it('sends a logged-in Grok account to the subscription proxy, not api.x.ai', () => {
    const account = {
      name: 'person@example.com',
      type: 'oauth',
      provider: 'grok',
      credential: TOKEN,
    };
    assert.equal(isGrokAccount(account), true);
    assert.equal(upstreamFor(account), 'https://cli-chat-proxy.grok.com');
    const headers = {};
    applyAuthHeaders(headers, account);
    assert.equal(headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(headers['x-grok-client-identifier'], 'xai-grok-cli');
    assert.equal(headers['x-xai-token-auth'], 'xai-grok-cli');
    assert.equal(headers['chatgpt-account-id'], undefined);
  });

  it('rotates grok-* models across Grok logins and keeps them off Claude and Codex', () => {
    const mgr = new AccountManager([
      { name: 'claude', type: 'oauth', provider: 'anthropic', accessToken: 'claude-token' },
      { name: 'codex', type: 'oauth', provider: 'codex', accessToken: 'codex-token' },
      { name: 'grok-a', type: 'oauth', provider: 'grok', accessToken: TOKEN, email: 'a@example.com' },
      { name: 'grok-b', type: 'oauth', provider: 'grok', accessToken: TOKEN, email: 'b@example.com' },
    ]);
    assert.equal(mgr.getActiveAccount(null, 'grok-4', null, null, 'codex')?.provider, 'grok');
    assert.equal(mgr.getActiveAccount(null, 'gpt-5.6-sol', null, null, 'codex')?.name, 'codex');
    assert.equal(mgr.getActiveAccount(null, 'claude-haiku-4-5', null, null, 'anthropic')?.name, 'claude');
    const first = mgr.getActiveAccount(null, 'grok-4', null, null, 'grok');
    first.disabled = true;
    assert.equal(mgr.getActiveAccount(null, 'grok-4', null, null, 'codex')?.name, first.name === 'grok-a' ? 'grok-b' : 'grok-a');
  });

  it('picks Sign in with Grok and returns the link', async () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    let written = '';
    child.stdin = { write(chunk) { written += chunk; }, end() {} };
    child.kill = () => {};
    const mgr = new GrokLoginManager({ binary: () => '/bin/grok', spawnImpl: () => child });
    const pending = mgr.start();
    child.stdout.emit('data', Buffer.from('Choose a sign-in method\nSign in with Grok\n'));
    assert.equal(written, '\x1b[B\r');
    child.stdout.emit('data', Buffer.from('https://cursor.com/api/auth/login?x=1\n'));
    const started = await pending;
    assert.equal(new URL(started.verificationUrl).host, 'cursor.com');
    assert.equal(started.userCode, null);
    mgr.cancel(started.loginId);
  });

  it('mints a short token with one GET and refuses a bad reply', async () => {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({
        url,
        method: opts.method,
        auth: opts.headers.Authorization,
        version: opts.headers['x-cursor-client-version'],
        type: opts.headers['x-cursor-client-type'],
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ outcome: 'token', accessToken: 'xai-access-token-0123456789abcd', expiresInSeconds: 3600 }),
      };
    };
    const minted = await mintGrokAccessToken('cursor-session-token-0123456789', { fetchImpl });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'https://api2.cursor.sh/auth/grok-build-xai-token');
    assert.equal(calls[0].auth, 'Bearer cursor-session-token-0123456789');
    assert.equal(calls[0].version, 'cli-2026.08.11');
    assert.equal(calls[0].type, 'cli');
    assert.equal(minted.accessToken, 'xai-access-token-0123456789abcd');
    assert.ok(minted.expiresAt > Date.now());

    const bad = async () => ({ ok: true, status: 200, json: async () => ({ outcome: 'no' }) });
    await assert.rejects(
      () => mintGrokAccessToken('cursor-session-token-0123456789', { fetchImpl: bad }),
      err => err.status === 502,
    );
    const denied = async () => ({ ok: false, status: 401, body: { cancel: async () => {} } });
    await assert.rejects(
      () => mintGrokAccessToken('cursor-session-token-0123456789', { fetchImpl: denied }),
      err => err.status === 401,
    );
  });

  it('keeps the Cursor login and uses a short token only in memory', async () => {
    const session = 'cursor-session-token-0123456789';
    const minted = 'xai-access-token-0123456789abcd';
    const expiresAt = Date.now() + 60 * 24 * 60 * 60 * 1000;
    let calls = 0;
    const mgr = new AccountManager([
      {
        id: 'grok-1',
        name: 'person@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: session,
        refreshToken: session,
        expiresAt,
        oidcIssuer: 'https://cursor.com',
      },
    ], 0.98, {
      grokMintFn: async (token) => {
        calls += 1;
        assert.equal(token, session);
        return { accessToken: minted, expiresAt: Date.now() + 3 * 60 * 60 * 1000 };
      },
    });
    let saved = null;
    mgr.onTokenRefresh((_idx, tokens) => { saved = tokens; });
    await mgr.ensureTokenFresh(0);
    const account = mgr.accounts[0];
    assert.equal(calls, 1);
    assert.equal(account.credential, minted);
    assert.equal(account.refreshToken, session);
    assert.equal(account.expiresAt, expiresAt);
    assert.equal(account.status, 'active');
    assert.equal(saved, null);
    await mgr.ensureTokenFresh(0);
    assert.equal(calls, 1);

    const merged = mergeAccountsForSave(
      [{ id: 'grok-1', name: 'person@example.com', type: 'oauth', provider: 'grok', accessToken: session, refreshToken: session, expiresAt, oidcIssuer: 'https://cursor.com' }],
      mgr.accounts,
      [{ id: 'grok-1', type: 'oauth', accessToken: session, refreshToken: session, expiresAt }],
    );
    assert.equal(merged[0].accessToken, session);
    assert.equal(merged[0].refreshToken, session);
  });

  it('marks only a rejected Cursor login as needing sign-in again', async () => {
    const session = 'cursor-session-token-0123456789';
    let calls = 0;
    const rejected = new AccountManager([
      {
        name: 'person@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: session,
        refreshToken: session,
        expiresAt: Date.now() + 60 * 24 * 60 * 60 * 1000,
        oidcIssuer: 'https://cursor.com',
      },
    ], 0.98, {
      grokMintFn: async () => {
        calls += 1;
        const err = new Error('no');
        err.status = 401;
        throw err;
      },
    });
    await rejected.ensureTokenFresh(0);
    assert.equal(rejected.accounts[0].status, 'error');
    assert.equal(rejected.accounts[0].refreshToken, session);
    await rejected.ensureTokenFresh(0);
    assert.equal(calls, 1);

    let retries = 0;
    const blip = new AccountManager([
      {
        name: 'person@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: session,
        refreshToken: session,
        expiresAt: Date.now() + 60 * 24 * 60 * 60 * 1000,
        oidcIssuer: 'https://cursor.com',
      },
    ], 0.98, {
      grokMintFn: async () => {
        retries += 1;
        const err = new Error('bad reply');
        err.status = 502;
        throw err;
      },
    });
    await blip.ensureTokenFresh(0);
    assert.equal(blip.accounts[0].status, 'active');
    assert.equal(blip.accounts[0]._deadRefreshToken, null);
    await blip.ensureTokenFresh(0);
    assert.equal(retries, 2);
  });

  it('still refreshes a real xAI session instead of minting one', async () => {
    let minted = 0;
    let refreshed = 0;
    const mgr = new AccountManager([
      {
        name: 'xai',
        type: 'oauth',
        provider: 'grok',
        accessToken: 'old-access-token-0123456789',
        refreshToken: 'refresh-token-value-012345',
        expiresAt: Date.now() - 1000,
        oidcIssuer: 'https://auth.x.ai',
        oidcClientId: 'client-1',
      },
    ], 0.98, {
      grokMintFn: async () => { minted += 1; throw new Error('should not mint'); },
      grokRefreshFn: async (token, opts) => {
        refreshed += 1;
        assert.equal(token, 'refresh-token-value-012345');
        assert.equal(opts.clientId, 'client-1');
        assert.equal(opts.issuer, 'https://auth.x.ai');
        return {
          accessToken: 'new-access-token-0123456789',
          refreshToken: 'refresh-token-value-012345',
          expiresAt: Date.now() + 3600_000,
        };
      },
    });
    await mgr.ensureTokenFresh(0);
    assert.equal(minted, 0);
    assert.equal(refreshed, 1);
    assert.equal(mgr.accounts[0].credential, 'new-access-token-0123456789');
  });

  it('does not send a Grok login to the Claude quota probe', async () => {
    let claude = 0;
    let usageCalls = 0;
    const mgr = new AccountManager([
      {
        name: 'person@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: TOKEN,
        refreshToken: TOKEN,
        expiresAt: Date.now() + 86400_000,
        oidcIssuer: 'https://cursor.com',
      },
    ], 0.98, {
      grokMintFn: async () => ({ accessToken: 'xai-access-token-0123456789abcd', expiresAt: Date.now() + 3600_000 }),
    });
    const prober = new Prober(mgr, {
      intervalMs: 0,
      probeFn: async () => { claude += 1; return { status: 401 }; },
      grokProbeFn: async (session, access) => {
        usageCalls += 1;
        assert.equal(session, TOKEN);
        assert.equal(access, 'xai-access-token-0123456789abcd');
        return {
          period: 'weekly',
          utilization: 0.06,
          resetAt: Date.parse('2026-12-17T13:04:38Z'),
          planType: 'Premium',
        };
      },
    });
    await prober.probeAll();
    assert.equal(claude, 0);
    assert.equal(usageCalls, 1);
    assert.equal(mgr.accounts[0].quota.unified7d, 0.06);
    assert.equal(mgr.accounts[0].quota.unified5h ?? null, null);
    assert.equal(mgr.accounts[0].quota.unified7dReset, Date.parse('2026-12-17T13:04:38Z'));
    assert.equal(mgr.accounts[0].planType, 'Premium');
    assert.notEqual(mgr.accounts[0].status, 'error');
    assert.equal(mgr.accounts[0].refreshToken, TOKEN);
  });

  it('keeps the Grok account active when the usage read fails', async () => {
    const mgr = new AccountManager([
      {
        name: 'person@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: TOKEN,
        refreshToken: TOKEN,
        expiresAt: Date.now() + 86400_000,
        oidcIssuer: 'https://cursor.com',
      },
    ], 0.98, {
      grokMintFn: async () => ({ accessToken: 'xai-access-token-0123456789abcd', expiresAt: Date.now() + 3600_000 }),
    });
    const prober = new Prober(mgr, {
      intervalMs: 0,
      grokProbeFn: async () => ({ error: 'Grok usage could not be read (502)', status: 502 }),
    });
    await prober.probeAccount(mgr.accounts[0]);
    assert.notEqual(mgr.accounts[0].status, 'error');
    assert.equal(mgr.accounts[0].quota.unified7d ?? null, null);
    assert.equal(prober.accountStatus.get('person@example.com').status, 'error');
  });

  it('puts a monthly Grok limit on its own row, not the week bar', () => {
    const mgr = new AccountManager([
      {
        name: 'person@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: TOKEN,
        refreshToken: TOKEN,
        expiresAt: Date.now() + 86400_000,
        oidcIssuer: 'https://cursor.com',
      },
    ]);
    mgr.applyGrokUsageData(0, { period: 'monthly', utilization: 0.2, resetAt: 1, planType: 'Super' });
    assert.equal(mgr.accounts[0].quota.unified7d ?? null, null);
    assert.equal(mgr.accounts[0].quota.unified5h ?? null, null);
    assert.equal(mgr.accounts[0].quota.backend.utilization, 0.2);
    assert.equal(mgr.accounts[0].planType, 'Super');
  });

  it('checks a Grok login against the Grok model list', async () => {
    const session = 'cursor-session-token-0123456789';
    const minted = 'xai-access-token-0123456789abcd';
    const mgr = new AccountManager([
      {
        name: 'person@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: session,
        refreshToken: session,
        expiresAt: Date.now() + 60 * 24 * 60 * 60 * 1000,
        oidcIssuer: 'https://cursor.com',
      },
    ], 0.98, {
      grokMintFn: async () => ({ accessToken: minted, expiresAt: Date.now() + 3600_000 }),
    });
    const calls = [];
    const checker = new FleetHealthChecker(mgr, {
      enabled: false,
      fetchFn: async (url, opts) => {
        calls.push({
          url,
          method: opts.method,
          auth: opts.headers.authorization,
          tokenAuth: opts.headers['x-xai-token-auth'],
        });
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
    });
    const result = await checker.probeAccount(mgr.accounts[0]);
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'https://cli-chat-proxy.grok.com/v1/models');
    assert.equal(calls[0].auth, `Bearer ${minted}`);
    assert.equal(calls[0].tokenAuth, 'xai-grok-cli');
    assert.equal(mgr.accounts[0].refreshToken, session);
    assert.equal(mgr.accounts[0].lastTest.ok, true);
  });

  it('reads the weekly Grok limit from billing and the plan name from the login', async () => {
    const calls = [];
    const usage = await fetchGrokUsage('cursor-session-token-0123456789', 'xai-access-token-0123456789abcd', {
      fetchImpl: async (url, opts) => {
        calls.push({
          url,
          method: opts.method,
          auth: opts.headers.authorization,
          tokenAuth: opts.headers['x-xai-token-auth'],
        });
        if (String(url).includes('/billing')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              config: {
                creditUsagePercent: 6,
                currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-12-17T13:04:38.711+00:00' },
                billingPeriodEnd: '2026-12-17T13:04:38.711+00:00',
              },
            }),
            body: { cancel: async () => {} },
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ planInfo: { planName: 'Premium' } }),
          body: { cancel: async () => {} },
        };
      },
    });
    assert.equal(usage.period, 'weekly');
    assert.equal(usage.utilization, 0.06);
    assert.equal(usage.planType, 'Premium');
    assert.equal(usage.resetAt, Date.parse('2026-12-17T13:04:38.711+00:00'));
    assert.equal(calls[0].url, 'https://cli-chat-proxy.grok.com/v1/billing?format=credits');
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].auth, 'Bearer xai-access-token-0123456789abcd');
    assert.equal(calls[0].tokenAuth, 'xai-grok-cli');
    const plan = calls.find(call => String(call.url).includes('GetPlanInfo'));
    assert.equal(plan.method, 'POST');
    assert.equal(plan.auth, 'Bearer cursor-session-token-0123456789');
    assert.equal(plan.tokenAuth, undefined);
  });

  it('does not ask for the plan name when billing rejects the token', async () => {
    let plans = 0;
    const usage = await fetchGrokUsage('cursor-session-token-0123456789', 'xai-access-token-0123456789abcd', {
      fetchImpl: async (url) => {
        if (String(url).includes('GetPlanInfo')) plans += 1;
        return { ok: false, status: 401, body: { cancel: async () => {} } };
      },
    });
    assert.equal(usage.status, 401);
    assert.equal(plans, 0);
  });

  it('never leaks an unminted Cursor session token to cli-chat-proxy.grok.com in models catalog or health check', async () => {
    const session = 'cursor-session-token-0123456789';
    const mgr = new AccountManager([
      {
        name: 'person@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: session,
        refreshToken: session,
        expiresAt: Date.now() + 60 * 24 * 60 * 60 * 1000,
        oidcIssuer: 'https://cursor.com',
      },
    ], 0.98, {
      grokMintFn: async () => {
        const err = new Error('mint unavailable');
        err.status = 502;
        throw err;
      },
    });
    const fetchCalls = [];
    const catalog = new ProviderModelCatalog({
      accounts: () => mgr.accounts,
      fetch: async (url, opts) => {
        fetchCalls.push({ url, auth: opts?.headers?.authorization });
        return { ok: true, status: 200, json: async () => ({ data: [] }) };
      },
    });
    assert.equal(catalog.entries('0.165.0').length, 0);
    await catalog.list('0.165.0');
    assert.equal(fetchCalls.length, 0);

    const checker = new FleetHealthChecker(mgr, {
      enabled: false,
      fetchFn: async (url, opts) => {
        fetchCalls.push({ url, auth: opts?.headers?.authorization });
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
    });
    const res = await checker.probeAccount(mgr.accounts[0]);
    assert.equal(res.ok, false);
    assert.equal(fetchCalls.length, 0);
  });

  it('strips ANSI escape codes when extracting the Grok sign-in URL from PTY output', async () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write() {}, end() {} };
    child.kill = () => {};
    const mgr = new GrokLoginManager({ binary: () => '/bin/grok', spawnImpl: () => child });
    const pending = mgr.start();
    child.stdout.emit('data', Buffer.from('\x1b[36mhttps://cursor.com/api/auth/login?code=abc\x1b[0m\r\n'));
    const started = await pending;
    assert.equal(started.verificationUrl, 'https://cursor.com/api/auth/login?code=abc');
    mgr.cancel(started.loginId);
  });

  it('excludes Grok OAuth accounts from Anthropic Claude warmer', () => {
    const mgr = new AccountManager([
      { name: 'grok-sub', type: 'oauth', provider: 'grok', accessToken: TOKEN },
      { name: 'claude-sub', type: 'oauth', provider: 'anthropic', accessToken: 'claude-token' },
    ]);
    const warmer = new Warmer(mgr, { intervalMs: 0, port: 4444 });
    assert.equal(warmer._isWarmCandidate(mgr.accounts[0]), false);
    assert.equal(warmer._isWarmCandidate(mgr.accounts[1]), true);
  });

  it('matches both Grok subscription and xAI API key accounts for failover target "grok"', () => {
    assert.equal(accountMatchesFailoverTarget({ provider: 'grok', type: 'oauth' }, 'grok'), true);
    assert.equal(accountMatchesFailoverTarget({ provider: 'codex', preset: 'grok', type: 'api_key' }, 'grok'), true);
    assert.equal(accountMatchesFailoverTarget({ provider: 'codex', type: 'oauth' }, 'grok'), false);
  });

  it('prober refuses to send unminted Cursor token even when accessToken differs from refreshToken', async () => {
    const mgr = new AccountManager([
      {
        name: 'split@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: 'cursor-access-token-0123456789',
        refreshToken: 'cursor-refresh-token-0123456789',
        expiresAt: Date.now() + 86400_000,
        oidcIssuer: 'https://cursor.com',
      },
    ], 0.98, {
      grokMintFn: async () => {
        const err = new Error('mint failed');
        err.status = 502;
        throw err;
      },
    });
    let probeCalled = 0;
    const prober = new Prober(mgr, {
      intervalMs: 0,
      grokProbeFn: async () => { probeCalled += 1; return { period: 'weekly', utilization: 0.1 }; },
    });
    await prober.probeAccount(mgr.accounts[0]);
    assert.equal(probeCalled, 0);
  });

  it('updates _grokSession and clears _grokMint when re-logging in a Cursor account without refreshToken', () => {
    const mgr = new AccountManager([
      {
        name: 'norefresh@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: 'old-cursor-session-0123456789',
        refreshToken: null,
        expiresAt: Date.now() + 86400_000,
        oidcIssuer: 'https://cursor.com',
      },
    ]);
    mgr.accounts[0]._grokMint = { accessToken: 'old-minted', expiresAt: Date.now() + 3600_000 };
    mgr.updateAccountTokens(0, {
      accessToken: 'new-cursor-session-0123456789',
      refreshToken: null,
      expiresAt: Date.now() + 86400_000,
    });
    assert.equal(mgr.accounts[0]._grokSession, 'new-cursor-session-0123456789');
    assert.equal(mgr.accounts[0]._grokMint, null);
  });

  it('health-checks a direct xAI OAuth session (https://auth.x.ai) without requiring a Cursor mint', async () => {
    const mgr = new AccountManager([
      {
        name: 'xai-direct@example.com',
        type: 'oauth',
        provider: 'grok',
        accessToken: 'direct-xai-token-0123456789abcd',
        refreshToken: 'direct-xai-refresh-0123456789',
        expiresAt: Date.now() + 86400_000,
        oidcIssuer: 'https://auth.x.ai',
        oidcClientId: 'client-1',
      },
    ]);
    let fetched = 0;
    const checker = new FleetHealthChecker(mgr, {
      enabled: false,
      fetchFn: async () => {
        fetched += 1;
        return { ok: true, status: 200, body: { cancel: async () => {} } };
      },
    });
    const res = await checker.probeAccount(mgr.accounts[0]);
    assert.equal(res.ok, true);
    assert.equal(fetched, 1);
  });
});
