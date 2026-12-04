import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_CLIENT_ID,
  exchangeCodeForTokens,
  fetchProfile,
  fetchUsage,
  findScopedWeeklyLimit,
  formatMoney,
  importCredentials,
  isTokenExpired,
  isTokenExpiringSoon,
  normalizeExpiresAt,
  normalizeProfile,
  normalizeSpend,
  normalizeUsageBucket,
  normalizeUsagePayload,
  openBrowser,
  parseAuthCode,
  readKeychainCredentials,
  refreshAccessToken,
  scopedWeeklyLimits,
  startCallbackServer,
  tokenPairFromResponse,
} from '../src/oauth.js';

function startHttpServer(handler, t) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => server.close(() => done())));
      const { port } = server.address();
      resolve({ server, port, url: `http://127.0.0.1:${port}` });
    });
  });
}

describe('oauth Keychain & credential import', () => {
  it('readKeychainCredentials uses user-specific lookup first when it carries a token', async () => {
    const calls = [];
    const exec = async (cmd, args) => {
      calls.push([cmd, args]);
      return { stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'tok-user' } }) };
    };
    const res = await readKeychainCredentials({ exec, username: 'alice' });
    assert.equal(res.claudeAiOauth.accessToken, 'tok-user');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], ['security', ['find-generic-password', '-s', 'Claude Code-credentials', '-a', 'alice', '-w']]);
  });

  it('readKeychainCredentials falls back past stray token-less payload to service-only lookup', async () => {
    const calls = [];
    const exec = async (_cmd, args) => {
      calls.push(args);
      if (args.includes('-a')) {
        return { stdout: JSON.stringify({ mcpOAuth: { server: 'only' } }) };
      }
      return { stdout: JSON.stringify({ accessToken: 'tok-fallback' }) };
    };
    const res = await readKeychainCredentials({ exec, username: 'alice' });
    assert.equal(res.accessToken, 'tok-fallback');
    assert.equal(calls.length, 2);
  });

  it('readKeychainCredentials returns first blank parsed payload when neither lookup carries a token', async () => {
    const exec = async (_cmd, args) => {
      if (args.includes('-a')) return { stdout: JSON.stringify({ claudeAiOauth: {} }) };
      return { stdout: JSON.stringify({ mcpOAuth: {} }) };
    };
    const res = await readKeychainCredentials({ exec, username: 'alice' });
    assert.deepEqual(res, { claudeAiOauth: {} });
  });

  it('readKeychainCredentials recovers if first lookup fails and second succeeds', async () => {
    let n = 0;
    const exec = async () => {
      n++;
      if (n === 1) throw new Error('item not found for user');
      return { stdout: JSON.stringify({ claudeAiOauth: { accessToken: 'tok-second' } }) };
    };
    const res = await readKeychainCredentials({ exec, username: 'alice' });
    assert.equal(res.claudeAiOauth.accessToken, 'tok-second');
  });

  it('readKeychainCredentials throws first error when every lookup fails', async () => {
    const firstErr = new Error('security exit 44');
    let n = 0;
    const exec = async () => {
      n++;
      throw n === 1 ? firstErr : new Error('second err');
    };
    await assert.rejects(() => readKeychainCredentials({ exec, username: 'alice' }), (err) => err === firstErr);
  });

  it('readKeychainCredentials performs single service-only lookup when username is null', async () => {
    const calls = [];
    const exec = async (_cmd, args) => {
      calls.push(args);
      return { stdout: JSON.stringify({ accessToken: 'tok-only' }) };
    };
    const res = await readKeychainCredentials({ exec, username: null });
    assert.equal(res.accessToken, 'tok-only');
    assert.equal(calls.length, 1);
    assert.ok(!calls[0].includes('-a'));
  });

  it('readKeychainCredentials resolves default username when omitted', async () => {
    const exec = async () => ({ stdout: JSON.stringify({ accessToken: 'tok-default-user' }) });
    const res = await readKeychainCredentials({ exec });
    assert.equal(res.accessToken, 'tok-default-user');
  });

  it('importCredentials reads nested and flat files on non-darwin platforms', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'oauth-import-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const nestedPath = join(dir, 'nested.json');
    writeFileSync(nestedPath, JSON.stringify({
      claudeAiOauth: {
        accessToken: 'at-1',
        refreshToken: 'rt-1',
        expiresAt: 1_900_000_000_000,
        refreshTokenExpiresAt: 1_950_000_000_000,
        subscriptionType: 'max',
        rateLimitTier: 'tier-5x',
      },
    }));

    const nested = await importCredentials(nestedPath, { platform: 'linux', home: dir });
    assert.deepEqual(nested, {
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAt: 1_900_000_000_000,
      refreshTokenExpiresAt: 1_950_000_000_000,
      subscriptionType: 'max',
      rateLimitTier: 'tier-5x',
    });

    const flatPath = join(dir, 'flat.json');
    writeFileSync(flatPath, JSON.stringify({
      accessToken: 'at-2',
      refreshToken: 'rt-2',
      expiresAt: 1_900_000_000_000,
    }));
    const flat = await importCredentials(flatPath, { platform: 'linux', home: dir });
    assert.equal(flat.accessToken, 'at-2');
    assert.ok(!('refreshTokenExpiresAt' in flat));

    await assert.rejects(
      () => importCredentials(join(dir, 'missing.json'), { platform: 'linux', home: dir }),
      { code: 'ENOENT' },
    );
  });

  it('importCredentials handles darwin Keychain hit, blank fallback, error fallback, and ENOENT combinations', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'oauth-darwin-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // 1. Keychain hit on default path -> does not need file
    const kcHit = await importCredentials('~/.claude/.credentials.json', {
      home: dir,
      platform: 'darwin',
      readKeychain: async () => ({ claudeAiOauth: { accessToken: 'kc-tok', refreshToken: 'kc-rt', expiresAt: 12345 } }),
    });
    assert.equal(kcHit.accessToken, 'kc-tok');

    // 2. Keychain blank + file ENOENT -> returns blank payload instead of throwing
    const blankOnly = await importCredentials('~/.claude/.credentials.json', {
      home: dir,
      platform: 'darwin',
      readKeychain: async () => ({ claudeAiOauth: {} }),
    });
    assert.equal(blankOnly.accessToken, undefined);

    // 3. Keychain error + file ENOENT -> throws combined diagnostic error
    await assert.rejects(
      () => importCredentials('~/.claude/.credentials.json', {
        home: dir,
        platform: 'darwin',
        readKeychain: async () => { throw new Error('keychain locked'); },
      }),
      /macOS Keychain lookup for "Claude Code-credentials" also failed: keychain locked/,
    );

    // 4. Create fallback file under home/.claude/.credentials.json
    const claudeDir = join(dir, '.claude');
    const credFile = join(claudeDir, '.credentials.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { accessToken: 'file-tok', refreshToken: 'file-rt' } }));

    // 4a. Keychain blank -> falls back to file
    const fromBlank = await importCredentials('~/.claude/.credentials.json', {
      home: dir,
      platform: 'darwin',
      readKeychain: async () => ({ mcpOAuth: {} }),
    });
    assert.equal(fromBlank.accessToken, 'file-tok');

    // 4b. Keychain error -> falls back to file
    const fromErr = await importCredentials('~/.claude/.credentials.json', {
      home: dir,
      platform: 'darwin',
      readKeychain: async () => { throw new Error('sec error'); },
    });
    assert.equal(fromErr.accessToken, 'file-tok');

    // 5. Non-ENOENT file error (corrupt JSON) rethrows directly even on darwin default path
    writeFileSync(credFile, '{corrupt json');
    await assert.rejects(
      () => importCredentials('~/.claude/.credentials.json', {
        home: dir,
        platform: 'darwin',
        readKeychain: async () => { throw new Error('sec error'); },
      }),
      SyntaxError,
    );
  });
});

describe('oauth token refresh & exchange', () => {
  it('refreshAccessToken handles 200 rotation/preservation, 5xx retry success, 5xx exhaustion, 401 immediate fail, and network error', async (t) => {
    let mode = 'rotate';
    let hits = 0;
    let lastBody = null;

    const { url } = await startHttpServer((req, res) => {
      hits++;
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        try { lastBody = JSON.parse(raw); } catch { lastBody = raw; }
        if (mode === 'rotate') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'new-at', refresh_token: 'new-rt', expires_in: 1800 }));
        } else if (mode === 'preserve') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'new-at-2', expires_in: 900 }));
        } else if (mode === 'retry-then-ok') {
          if (hits === 1) {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            res.end('temporary gateway error');
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ access_token: 'recovered-at', expires_in: 600 }));
          }
        } else if (mode === 'always-503') {
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('service unavailable');
        } else if (mode === '401') {
          res.writeHead(401, { 'Content-Type': 'text/plain' });
          res.end('invalid_grant');
        }
      });
    }, t);

    // 200 rotated
    const r1 = await refreshAccessToken('orig-rt', url);
    assert.equal(r1.accessToken, 'new-at');
    assert.equal(r1.refreshToken, 'new-rt');
    assert.equal(lastBody.grant_type, 'refresh_token');
    assert.equal(lastBody.client_id, DEFAULT_CLIENT_ID);

    // 200 preserved refresh token
    mode = 'preserve';
    const r2 = await refreshAccessToken('keep-rt', url);
    assert.equal(r2.accessToken, 'new-at-2');
    assert.equal(r2.refreshToken, 'keep-rt');

    // 5xx retry succeeding on attempt 2
    mode = 'retry-then-ok';
    hits = 0;
    const r3 = await refreshAccessToken('rt-retry', url);
    assert.equal(r3.accessToken, 'recovered-at');
    assert.equal(hits, 2);

    // 401 non-retryable (single attempt)
    mode = '401';
    hits = 0;
    await assert.rejects(
      () => refreshAccessToken('dead-rt', url),
      (err) => err.status === 401 && err.message.includes('invalid_grant'),
    );
    assert.equal(hits, 1);

    // 503 exhausts retries (3 attempts total)
    mode = 'always-503';
    hits = 0;
    await assert.rejects(
      () => refreshAccessToken('rt-503', url),
      (err) => err.status === 503 && err.message.includes('service unavailable'),
    );
    assert.equal(hits, 3);

    // Network error (closed port -> ECONNREFUSED) retries then throws
    const closedSrv = http.createServer();
    await new Promise((r) => closedSrv.listen(0, '127.0.0.1', r));
    const deadPort = closedSrv.address().port;
    await new Promise((r) => closedSrv.close(r));
    await assert.rejects(
      () => refreshAccessToken('rt-net', `http://127.0.0.1:${deadPort}/token`),
      (err) => err instanceof Error,
    );
  });

  it('exchangeCodeForTokens handles 200 success and 400 error', async (t) => {
    let fail = false;
    const { url } = await startHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (fail) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('invalid_code');
          return;
        }
        const parsed = JSON.parse(body);
        assert.equal(parsed.grant_type, 'authorization_code');
        assert.equal(parsed.code, 'code-abc');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'ex-at', refresh_token: 'ex-rt', expires_in: 3600 }));
      });
    }, t);

    const tokens = await exchangeCodeForTokens('code-abc', 'st-1', 'ver-1', 'http://localhost:1234/callback', url);
    assert.equal(tokens.accessToken, 'ex-at');
    assert.equal(tokens.refreshToken, 'ex-rt');

    fail = true;
    await assert.rejects(
      () => exchangeCodeForTokens('bad', 'st-1', 'ver-1', 'http://localhost:1234/callback', url),
      /Token exchange failed \(400\): invalid_code/,
    );
  });
});

describe('oauth token helpers, profile, usage & spend formatting', () => {
  it('tokenPairFromResponse, normalizeExpiresAt, isTokenExpiringSoon, and isTokenExpired cover edge cases', () => {
    assert.throws(() => tokenPairFromResponse(null), /no access_token/);
    assert.throws(() => tokenPairFromResponse({ access_token: '' }), /no access_token/);

    const now = 1_700_000_000_000;
    const fromSec = tokenPairFromResponse(
      { access_token: 'a', expires_at: 1_800_000_000 },
      { previousRefreshToken: 'prev', now },
    );
    assert.equal(fromSec.expiresAt, 1_800_000_000_000);
    assert.equal(fromSec.refreshToken, 'prev');

    const fromMs = tokenPairFromResponse({ access_token: 'a', expires_at: 1_800_000_000_123 }, { now });
    assert.equal(fromMs.expiresAt, 1_800_000_000_123);

    const fromDefault = tokenPairFromResponse({ access_token: 'a', expires_in: 'bad' }, { now });
    assert.equal(fromDefault.expiresAt, now + 3600 * 1000);

    assert.equal(normalizeExpiresAt(null), null);
    assert.equal(normalizeExpiresAt(0), null);
    assert.equal(normalizeExpiresAt(-10), null);
    assert.equal(normalizeExpiresAt('not-a-number'), null);
    assert.equal(normalizeExpiresAt(1_750_000_000), 1_750_000_000_000);

    assert.equal(isTokenExpiringSoon(null), false);
    assert.equal(isTokenExpiringSoon('corrupt'), true);
    assert.equal(isTokenExpiringSoon(Date.now() + 60_000, 5 * 60_000), true);
    assert.equal(isTokenExpiringSoon(Date.now() + 60 * 60_000, 5 * 60_000), false);

    assert.equal(isTokenExpired(null), false);
    assert.equal(isTokenExpired('corrupt'), true);
    assert.equal(isTokenExpired(Date.now() - 1000), true);
    assert.equal(isTokenExpired(Date.now() + 60_000), false);
  });

  it('normalizeProfile and fetchProfile handle 200, JSON error, text error, and network failures', async (t) => {
    const origFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = origFetch; });

    const norm = normalizeProfile({
      account: { uuid: 'u-1', email: 'a@b.c', display_name: 'Alice', has_claude_max: true, has_claude_pro: false },
      organization: { uuid: 'o-1', name: 'Org', organization_type: 'team', rate_limit_tier: 't5', seat_tier: 'pro' },
    });
    assert.equal(norm.accountUuid, 'u-1');
    assert.equal(norm.orgName, 'Org');
    assert.equal(norm.hasClaudeMax, true);

    // 200 OK
    globalThis.fetch = async (_url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer at-ok');
      return new Response(JSON.stringify({ account: { email: 'ok@example.com' } }), { status: 200 });
    };
    const pOk = await fetchProfile('at-ok');
    assert.equal(pOk.email, 'ok@example.com');

    // 401 JSON with error.message
    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'token expired' } }), { status: 401 });
    assert.deepEqual(await fetchProfile('at-401'), { error: 'HTTP 401: token expired' });

    // 403 JSON without error.message
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 'forbidden' }), { status: 403 });
    assert.deepEqual(await fetchProfile('at-403'), { error: 'HTTP 403: {"code":"forbidden"}' });

    // 502 plain text (Response body already consumed by res.json() -> .text() rejects -> falls back to empty)
    globalThis.fetch = async () => new Response('upstream bad gateway', { status: 502 });
    assert.deepEqual(await fetchProfile('at-502'), { error: 'HTTP 502' });

    // 502 custom response where text() still resolves after json() throws
    globalThis.fetch = async () => ({
      ok: false,
      status: 502,
      json: async () => { throw new SyntaxError('invalid json'); },
      text: async () => 'upstream bad gateway',
    });
    assert.deepEqual(await fetchProfile('at-502b'), { error: 'HTTP 502: upstream bad gateway' });

    // 503 empty body
    globalThis.fetch = async () => new Response('', { status: 503 });
    assert.deepEqual(await fetchProfile('at-503'), { error: 'HTTP 503' });

    // Network throw
    globalThis.fetch = async () => { throw new Error('socket hang up'); };
    assert.deepEqual(await fetchProfile('at-net'), { error: 'socket hang up' });
  });

  it('findScopedWeeklyLimit, scopedWeeklyLimits, normalizeSpend, formatMoney, normalizeUsageBucket, normalizeUsagePayload, and fetchUsage cover all formats', async (t) => {
    const origFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = origFetch; });

    const payload = {
      five_hour: { used_percentage: 25, resets_at: 1_800_000_000 },
      seven_day: { utilization: '50', resetsAt: '1800000000000' },
      limits: [
        null,
        { group: 'daily', scope: { model: { display_name: 'Sonnet' } }, percent: 99 },
        { group: 'weekly', scope: { model: { display_name: '   ' } }, percent: 10 },
        { group: 'weekly', scope: { model: { display_name: 'Sonnet' } }, percent: 42, resets_at: '2026-12-01T00:00:00Z' },
        { group: 'weekly', scope: { model: { display_name: 'Fable' } }, percent: 15, resets_at: '1800000100' },
      ],
      extra_usage: { is_enabled: true, currency: 'EUR', decimal_places: 2, user_disabled: false, disabled_reason: null },
      spend: {
        used: { amount_minor: 1234, currency: 'USD', exponent: 2 },
        limit: { amount_minor: '1000000', currency: 'USD', exponent: 2 },
      },
    };

    assert.equal(findScopedWeeklyLimit(null, /sonnet/i), null);
    assert.deepEqual(findScopedWeeklyLimit(payload, /sonnet/i), {
      utilization: 42,
      resets_at: '2026-12-01T00:00:00Z',
    });
    assert.equal(findScopedWeeklyLimit(payload, /nonexistent/i), null);

    const scoped = scopedWeeklyLimits(payload);
    assert.equal(scoped.sonnet.utilization, 0.42);
    assert.equal(scoped.fable.utilization, 0.15);
    assert.equal(scoped.fable.resetAt, 1_800_000_100_000);

    const norm = normalizeUsagePayload(payload);
    assert.equal(norm.fiveHour.utilization, 0.25);
    assert.equal(norm.sevenDay.utilization, 0.5);
    assert.equal(norm.sevenDaySonnet.utilization, 0.42);
    assert.equal(norm.sevenDayFable.utilization, 0.15);
    assert.equal(norm.scopedWeeklyListed, true);
    assert.equal(norm.spend.enabled, true);
    assert.equal(norm.spend.usedMinor, 1234);
    assert.equal(norm.spend.limitMinor, 1_000_000);
    assert.equal(norm.spend.currency, 'USD');

    // normalizeSpend fallbacks and disabled metadata
    assert.equal(normalizeSpend({}), null);
    const spendFallback = normalizeSpend({
      extra_usage: { is_enabled: false, currency: 'CHF', decimal_places: 2, user_disabled: true, disabled_reason: 'member_off' },
      spend: { used: { amount_minor: 'bad' }, limit: null },
    });
    assert.equal(spendFallback.usedMinor, null);
    assert.equal(spendFallback.limitMinor, null);
    assert.equal(spendFallback.currency, 'CHF');
    assert.equal(spendFallback.userDisabled, true);
    assert.equal(spendFallback.disabledReason, 'member_off');

    // formatMoney across currencies and edge cases
    assert.equal(formatMoney(null), 'unknown');
    assert.equal(formatMoney({ currency: 'USD', exponent: 2, usedMinor: 1234, limitMinor: 1_000_000 }), '$12.34 of $10,000.00');
    assert.equal(formatMoney({ currency: 'EUR', exponent: 2, usedMinor: 500, limitMinor: null }), '\u20ac5.00');
    assert.equal(formatMoney({ currency: 'GBP', exponent: 2, usedMinor: null, limitMinor: 2500 }), 'cap \u00a325.00');
    assert.equal(formatMoney({ currency: 'JPY', exponent: 0, usedMinor: 1500, limitMinor: 5000 }), '\u00a51,500 of \u00a55,000');
    assert.equal(formatMoney({ currency: 'CHF', exponent: 2, usedMinor: 1250, limitMinor: null }), '12.50 CHF');
    assert.equal(formatMoney({ currency: null, usedMinor: 1250, limitMinor: null }), '12.50');
    assert.equal(formatMoney({ currency: 'USD', usedMinor: null, limitMinor: null }), 'unknown');

    // normalizeUsageBucket edge cases
    assert.equal(normalizeUsageBucket(null), null);
    assert.deepEqual(normalizeUsageBucket({ usedPercentage: 'bad', resetAt: 'not-a-date' }), { utilization: null, resetAt: null });
    assert.equal(normalizeUsageBucket({ utilization: 10, reset_at: 1_800_000_000_500 }).resetAt, 1_800_000_000_500);

    // fetchUsage: 200, JSON error, text error, network error
    globalThis.fetch = async () => new Response(JSON.stringify(payload), { status: 200 });
    const uOk = await fetchUsage('at-u');
    assert.equal(uOk.fiveHour.utilization, 0.25);

    globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 });
    assert.deepEqual(await fetchUsage('at-u'), { error: 'HTTP 429: rate limited', status: 429 });

    globalThis.fetch = async () => new Response('plain error', { status: 500 });
    assert.deepEqual(await fetchUsage('at-u'), { error: 'HTTP 500', status: 500 });

    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      json: async () => { throw new SyntaxError('invalid json'); },
      text: async () => 'plain error',
    });
    assert.deepEqual(await fetchUsage('at-u'), { error: 'HTTP 500: plain error', status: 500 });

    globalThis.fetch = async () => { throw new Error('network down'); };
    assert.deepEqual(await fetchUsage('at-u'), { error: 'network down', status: null });
  });
});

describe('oauth parseAuthCode, startCallbackServer & openBrowser', () => {
  it('parseAuthCode handles empty, callback URL, code#state, state mismatch, and bare code', () => {
    assert.equal(parseAuthCode('   ', 'exp'), null);

    // Full callback URL
    assert.deepEqual(
      parseAuthCode('http://localhost:1234/callback?code=c1&state=exp', 'exp'),
      { code: 'c1', state: 'exp' },
    );
    assert.throws(
      () => parseAuthCode('http://localhost:1234/callback?code=c1&state=wrong', 'exp'),
      /OAuth state mismatch/,
    );
    assert.deepEqual(
      parseAuthCode('http://localhost:1234/callback?code=c2', 'exp'),
      { code: 'c2', state: 'exp' },
    );

    // code#state format
    assert.deepEqual(parseAuthCode('c3#exp', 'exp'), { code: 'c3', state: 'exp' });
    assert.throws(() => parseAuthCode('c3#wrong', 'exp'), /OAuth state mismatch/);
    assert.deepEqual(parseAuthCode('c4#', 'exp'), { code: 'c4', state: 'exp' });

    // Bare code
    assert.deepEqual(parseAuthCode('raw-code-5', 'exp'), { code: 'raw-code-5', state: 'exp' });
  });

  it('startCallbackServer rejects wrong paths/mismatched state without settling and resolves valid code', async (t) => {
    const { port, codePromise, server } = await startCallbackServer('expected-state-123');
    t.after(() => new Promise((done) => server.close(() => done())));

    let settled = false;
    codePromise.then(() => { settled = true; }, () => { settled = true; });

    // Wrong path -> 404
    const r404 = await fetch(`http://127.0.0.1:${port}/wrong`);
    assert.equal(r404.status, 404);

    // Mismatched state with error -> 400 and MUST NOT settle promise
    const rBadState = await fetch(`http://127.0.0.1:${port}/callback?state=evil&error=access_denied`);
    assert.equal(rBadState.status, 400);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(settled, false);

    // Missing state -> 400 and MUST NOT settle promise
    const rNoState = await fetch(`http://127.0.0.1:${port}/callback?code=steal`);
    assert.equal(rNoState.status, 400);
    assert.equal(settled, false);

    // Valid state but neither code nor error -> 404
    const rEmpty = await fetch(`http://127.0.0.1:${port}/callback?state=expected-state-123`);
    assert.equal(rEmpty.status, 404);
    assert.equal(settled, false);

    // Valid state + code -> 302 redirect and resolves codePromise
    const rOk = await fetch(`http://127.0.0.1:${port}/callback?state=expected-state-123&code=real-code`, {
      redirect: 'manual',
    });
    assert.equal(rOk.status, 302);
    assert.equal(await codePromise, 'real-code');
  });

  it('startCallbackServer rejects codePromise on valid state with OAuth error', async (t) => {
    const { port, codePromise, server } = await startCallbackServer('st-err');
    t.after(() => new Promise((done) => server.close(() => done())));

    const rejection = assert.rejects(codePromise, /OAuth error: access_denied - user canceled/);
    const res = await fetch(`http://127.0.0.1:${port}/callback?state=st-err&error=access_denied&error_description=user%20canceled`);
    assert.equal(res.status, 200);
    await rejection;
  });

  it('openBrowser validates URL protocol and dispatches per platform', () => {
    assert.equal(openBrowser(''), false);
    assert.equal(openBrowser(null), false);
    assert.equal(openBrowser('not-a-url'), false);
    assert.equal(openBrowser('javascript:alert(1)'), false);

    const calls = [];
    const execFileImpl = (cmd, args, opts, cb) => {
      calls.push({ cmd, args, opts });
      cb?.(null);
    };

    assert.equal(openBrowser('https://claude.ai/oauth', { platform: 'darwin', execFileImpl }), true);
    assert.equal(calls.at(-1).cmd, 'open');

    assert.equal(openBrowser('https://claude.ai/oauth', { platform: 'win32', execFileImpl }), true);
    assert.equal(calls.at(-1).cmd, 'powershell.exe');
    assert.equal(calls.at(-1).opts.env.AGENT_LB_OPEN_URL, 'https://claude.ai/oauth');

    assert.equal(openBrowser('http://127.0.0.1:8080/cb', { platform: 'linux', execFileImpl }), true);
    assert.equal(calls.at(-1).cmd, 'xdg-open');
  });
});
