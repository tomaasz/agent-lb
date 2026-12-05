import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  accountTokens,
  dashboardCsp,
  filterSessionRows,
  problems,
  renderDashboardHtml,
  routeRows,
  scopedWeeklyRows,
  sessionRows,
  sortRows,
  stationCanUseAgylb,
  switchOutcome,
  switchRequest,
  uniqSorted,
  workstationSetupCommand,
} from '../src/dashboard.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';
import { AccountUuidPatcher, patchAccountUuid } from '../src/account-uuid-rewrite.js';
import { cacheControlSubfieldsToStrip, sanitizeCacheControl } from '../src/cache-control-sanitize.js';
import { fetchBackendQuota, hasBackendQuota, providerFor } from '../src/backend-quota.js';
import { AdmissionGate } from '../src/admission-gate.js';
import {
  bypassesProxy,
  describeProxy,
  describeSelfProxy,
  getUpstreamProxy,
  isSelfProxy,
  localListener,
  parseProxyUrl,
  proxyForHost,
  proxyToUrl,
  resetUpstreamProxy,
  resolveUpstreamProxy,
  setUpstreamProxy,
} from '../src/upstream-proxy.js';
import { evaluateCoverage, parseLcov } from '../scripts/check-coverage.mjs';

describe('dashboard pure exported helpers', () => {
  it('renders HTML and computes SHA-256 CSP header', () => {
    const html = renderDashboardHtml();
    assert.ok(html.includes('<script>'));
    const csp = dashboardCsp(html);
    assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
    assert.match(csp, /frame-ancestors 'none'/);
  });

  it('scopedWeeklyRows, accountTokens, sessionRows, filterSessionRows, sortRows & uniqSorted handle populated and edge inputs', () => {
    assert.deepEqual(scopedWeeklyRows(null), []);
    const weekly = scopedWeeklyRows({
      scopedWeekly: { opus: { utilization: 0.3, resetAt: 100 }, sonnet: { utilization: 0.4, resetAt: 200 } },
      unified7dFable: 0.15,
      unified7dFableReset: 300,
      unified7dSonnet: 0.99, // must not duplicate scopedWeekly.sonnet
    });
    assert.deepEqual(weekly.map((r) => r.family), ['fable', 'opus', 'sonnet']);
    assert.equal(weekly[0].label, 'Fable');
    assert.equal(weekly[2].utilization, 0.4);

    assert.equal(accountTokens(null), 0);
    assert.equal(accountTokens({
      totalInputTokens: 10,
      totalOutputTokens: 20,
      totalCacheReadTokens: 300,
      totalCacheCreationTokens: 40,
    }), 370);

    assert.deepEqual(sessionRows(null), []);
    const rows = sessionRows({
      items: [
        {
          id: 's1',
          client: 'alice',
          dimensions: { project: 'proj-a' },
          active: true,
          requests: 5,
          starved: 1,
          pins: { shared: 'acct-1', sonnet: 'acct-2' },
          tokens: {
            shared: { cacheRead: 100, cacheCreation: 10, input: 5, output: 15, context: 50 },
            sonnet: { cacheRead: 20, input: 2 },
          },
          lastSeen: 1000,
        },
        { id: 's2' },
      ],
    });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].total, 152);
    assert.equal(rows[0].accounts, 'acct-1, acct-2');
    assert.equal(rows[1].client, '');
    assert.equal(rows[1].total, 0);

    assert.deepEqual(filterSessionRows(null, null), []);
    assert.equal(filterSessionRows(rows, { project: 'proj-a' }).length, 1);
    assert.equal(filterSessionRows(rows, { client: 'bob' }).length, 0);
    assert.equal(filterSessionRows(rows, {}).length, 2);

    assert.deepEqual(sortRows(null, 'id', 'asc'), []);
    const sortedStr = sortRows([{ k: 'b' }, { k: null }, { k: 'a' }], 'k', 'asc');
    assert.deepEqual(sortedStr.map((r) => r.k), [null, 'a', 'b']);
    const sortedNum = sortRows([{ n: 2 }, { n: undefined }, { n: 10 }], 'n', 'desc');
    assert.deepEqual(sortedNum.map((r) => r.n), [10, 2, undefined]);

    assert.deepEqual(uniqSorted(null), []);
    assert.deepEqual(uniqSorted(['b', '', null, 'a', 'b']), ['a', 'b']);
  });

  it('switchRequest, switchOutcome, routeRows, problems, stationCanUseAgylb & workstationSetupCommand cover all branches', () => {
    const reqWithKey = switchRequest('acct-1', 'k1');
    assert.equal(reqWithKey.url, '/agent-lb/switch');
    assert.equal(reqWithKey.init.headers['x-api-key'], 'k1');
    const reqNoKey = switchRequest('acct-1');
    assert.equal(reqNoKey.init.headers['x-api-key'], undefined);

    assert.deepEqual(switchOutcome(null), { kind: 'error', text: 'switch failed' });
    assert.deepEqual(switchOutcome({ ok: false, error: 'not found' }), { kind: 'error', text: 'switch failed: not found' });
    assert.deepEqual(switchOutcome({ ok: true, account: 'a1', eligible: false, reason: 'quota' }), {
      kind: 'warn',
      text: 'switched to a1, but rotation will not use it: quota',
    });
    assert.deepEqual(switchOutcome({ ok: true, account: 'a1', eligible: false }), {
      kind: 'warn',
      text: 'switched to a1, but rotation will not use it',
    });
    assert.deepEqual(switchOutcome({ ok: true, account: 'a1', eligible: true }), {
      kind: 'ok',
      text: 'switched to a1',
    });

    assert.deepEqual(routeRows(null), []);
    const rRows = routeRows({
      currentAccount: 'a1',
      defaultTarget: 'a2',
      blockedModels: ['claude-opus-*'],
      accounts: [{ name: 'a1', unavailable: 'quota' }],
      routes: [
        {
          name: 'opus',
          match: ['claude-opus-*'],
          target: 'a2',
          pinned: 'a1',
          autocreated: true,
          accounts: [{ name: 'a2', eligible: true }, { name: 'a1', eligible: false }],
        },
      ],
    });
    assert.equal(rRows.length, 2);
    assert.equal(rRows[0].pinMismatch, true);
    assert.equal(rRows[0].blocked, true);
    assert.deepEqual(rRows[0].eligible, ['a2']);
    assert.deepEqual(rRows[0].ineligible, ['a1']);
    assert.equal(rRows[1].kind, 'default');
    assert.equal(rRows[1].target, 'a2');
    assert.equal(rRows[1].currentUnavailable, 'quota');

    // problems: all-quota, all-throttled, mixed, >STARVED_LIST_MAX, starvedMax fallback, attention accounts
    const probsMany = problems({
      accounts: [
        { name: 'a1', unavailable: 'quota' },
        { name: 'a2', unavailable: 'throttled' },
      ],
      sessions: {
        items: [
          { id: '11111111aa', client: 'c1', dimensions: { project: 'p1' }, active: true, starved: 8 },
          { id: '22222222bb', active: true, starved: 7 },
          { id: '33333333cc', active: true, starved: 6 },
          { id: '44444444dd', active: true, starved: 5 },
        ],
      },
    });
    assert.equal(probsMany.filter((p) => p.kind === 'starved-session').length, 3);
    assert.ok(probsMany.some((p) => p.kind === 'starved-more' && p.text.includes('1 more')));
    assert.ok(probsMany[0].text.includes('over its quota threshold or in a rate-limit hold'));

    const probsQuota = problems({
      accounts: [{ name: 'a1', unavailable: 'quota' }],
      sessions: { items: [{ id: '1', active: true, starved: 5 }] },
    });
    assert.ok(probsQuota[0].text.includes('over its quota threshold.'));

    const probsThrot = problems({
      accounts: [{ name: 'a1', unavailable: 'throttled' }],
      sessions: { items: [{ id: '1', active: true, starved: 5 }] },
    });
    assert.ok(probsThrot[0].text.includes('in a rate-limit hold.'));

    const probsAggAndAttn = problems({
      accounts: [
        { name: 'bad1', unavailable: 'error', type: 'oauth', priority: 1 },
        { name: 'dis1', unavailable: 'disabled', type: 'apikey' },
        { name: 'idv1', unavailable: 'identity-verification', type: 'oauth' },
      ],
      sessions: { starvedMax: 6 },
    });
    assert.ok(probsAggAndAttn.some((p) => p.kind === 'starved-session' && p.text.includes('proxy.sessionDetail')));
    assert.equal(probsAggAndAttn.filter((p) => p.kind === 'account').length, 3);

    // stationCanUseAgylb & workstationSetupCommand
    assert.equal(stationCanUseAgylb(null), false);
    assert.equal(stationCanUseAgylb({ allowCredentialRelay: true }), true);
    assert.equal(stationCanUseAgylb({ allowCredentialRelay: true, expiresAt: '2020-01-01T00:00:00Z' }, Date.parse('2026-01-01T00:00:00Z')), false);
    assert.match(workstationSetupCommand("https://lb.example's", '/setup.sh', 'bash', true), /--with-agylb/);
    assert.match(workstationSetupCommand('https://lb.example', '/setup.js', 'node', false), /node -/);
    assert.match(workstationSetupCommand("https://lb.example's", '/setup.ps1', 'ps', true), /-WithAgylb/);
  });
});

describe('sync-accounts disk-to-memory synchronization', () => {
  it('adds new accounts, re-admits known config rows, backfills org/settings, guards stale tokens, and prunes deleted accounts', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-acct-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const credFile = join(dir, 'creds.json');
    writeFileSync(credFile, JSON.stringify({
      claudeAiOauth: { accessToken: 'imp-new', refreshToken: 'imp-rt', expiresAt: 9_000_000_000_000 },
    }));

    const events = { added: [], updated: [], disabled: [], removed: [] };
    const memConfig = {
      accounts: [
        { id: 'id-known-drop', type: 'oauth', name: 'DroppedPreviously' },
        { id: 'id-oauth', type: 'oauth', name: 'OAuthOld', accountUuid: 'u-1', upstream: 'https://old.up', modelMap: { a: 'b' }, maxUsage: 0.8 },
        { id: 'id-imp', type: 'oauth', name: 'Imported', accountUuid: 'u-2', importFrom: credFile },
        { id: 'id-imp-err', type: 'oauth', name: 'ImportErr', accountUuid: 'u-3', importFrom: join(dir, 'missing.json') },
        { id: 'id-key', type: 'apikey', name: 'KeyAcct' },
        { id: 'id-stale', type: 'oauth', name: 'StaleAcct', accountUuid: 'u-4' },
        { id: 'id-nocred', type: 'oauth', name: 'NoCredAcct', accountUuid: 'u-5' },
      ],
    };

    const managerAccounts = [
      { index: 0, id: 'id-oauth', type: 'oauth', name: 'OAuthOld', accountUuid: 'u-1', credential: 'old-at', refreshToken: 'old-rt', expiresAt: 1000, disabled: false, priority: 1 },
      { index: 1, id: 'id-imp', type: 'oauth', name: 'Imported', accountUuid: 'u-2', credential: 'imp-old', refreshToken: 'imp-rt-old', expiresAt: 1000, disabled: false },
      { index: 2, id: 'id-imp-err', type: 'oauth', name: 'ImportErr', accountUuid: 'u-3', credential: 'keep', disabled: false },
      { index: 3, id: 'id-key', type: 'apikey', name: 'KeyAcct', credential: 'sk-old', status: 'error', disabled: false },
      { index: 4, id: 'id-stale', type: 'oauth', name: 'StaleAcct', accountUuid: 'u-4', credential: 'fresh-mem', refreshToken: 'rt-mem', expiresAt: 9_999_999, disabled: false },
      { index: 5, id: 'id-nocred', type: 'oauth', name: 'NoCredAcct', accountUuid: 'u-5', credential: 'keep-nc', disabled: false },
      { index: 6, id: 'id-prune', type: 'apikey', name: 'ToDelete', credential: 'del', disabled: false },
    ];

    const accountManager = {
      accounts: managerAccounts,
      addAccount(a) {
        events.added.push(a.name);
        managerAccounts.push({ index: managerAccounts.length, ...a });
      },
      setDisabled(idx, val) {
        events.disabled.push([idx, val]);
        managerAccounts[idx].disabled = val;
      },
      updateAccountTokens(idx, cred) {
        events.updated.push([idx, cred]);
        managerAccounts[idx].credential = cred.accessToken;
        managerAccounts[idx].refreshToken = cred.refreshToken;
        managerAccounts[idx].expiresAt = cred.expiresAt;
      },
      removeAccount(idx) {
        events.removed.push(managerAccounts[idx].name);
        managerAccounts.splice(idx, 1);
      },
    };

    const diskConfig = {
      accounts: [
        // Genuinely new
        { type: 'apikey', name: 'BrandNew', apiKey: 'sk-new' },
        // Known in memConfig, absent in manager -> re-admitted without duplicating memConfig
        { type: 'oauth', name: 'DroppedPreviously', accessToken: 'healed' },
        // Existing oauth: org backfill, rename, priority, disabled toggle, clear upstream/modelMap/maxUsage, fresher token
        {
          type: 'oauth',
          name: 'OAuthRenamed',
          accountUuid: 'u-1',
          orgUuid: 'org-1',
          orgName: 'Acme',
          organizationType: 'team',
          rateLimitTier: 't5',
          seatTier: 'pro',
          hasClaudeMax: true,
          hasClaudePro: false,
          priority: 9,
          disabled: true,
          accessToken: 'new-at',
          refreshToken: 'new-rt',
          expiresAt: 5000,
        },
        // importFrom success + sets upstream/modelMap/maxUsage on cfgAcct
        {
          type: 'oauth',
          name: 'Imported',
          accountUuid: 'u-2',
          importFrom: credFile,
          upstream: 'https://custom.up',
          modelMap: { x: 'y' },
          maxUsage: 0.7,
        },
        // importFrom missing file -> catches error cleanly
        { type: 'oauth', name: 'ImportErr', accountUuid: 'u-3', importFrom: join(dir, 'missing.json') },
        // API key rotation recovers status === 'error'
        { type: 'apikey', name: 'KeyAcct', apiKey: 'sk-rotated' },
        // Staler disk token MUST NOT overwrite fresher memory token
        { type: 'oauth', name: 'StaleAcct', accountUuid: 'u-4', accessToken: 'stale-disk', refreshToken: 'rt-old', expiresAt: 500 },
        // No usable credential -> skipped
        { type: 'oauth', name: 'NoCredAcct', accountUuid: 'u-5' },
      ],
    };

    const added = await syncAccountsFromDisk(diskConfig, memConfig, accountManager);
    assert.equal(added, 2);
    assert.deepEqual(events.added, ['BrandNew', 'DroppedPreviously']);
    // memConfig did NOT duplicate DroppedPreviously
    assert.equal(memConfig.accounts.filter((a) => a.name === 'DroppedPreviously').length, 1);
    assert.ok(memConfig.accounts.find((a) => a.name === 'BrandNew')?.id);

    // Org backfill, rename, priority, disabled toggle, cleared fields on memConfig
    assert.equal(managerAccounts[0].orgUuid, 'org-1');
    assert.equal(managerAccounts[0].orgName, 'Acme');
    assert.equal(managerAccounts[0].name, 'OAuthRenamed');
    assert.equal(managerAccounts[0].priority, 9);
    assert.equal(managerAccounts[0].disabled, true);
    assert.equal(managerAccounts[0].credential, 'new-at');
    const cfgOauth = memConfig.accounts.find((a) => a.id === 'id-oauth');
    assert.ok(!('upstream' in cfgOauth));
    assert.ok(!('modelMap' in cfgOauth));
    assert.ok(!('maxUsage' in cfgOauth));

    // importFrom updated tokens & mirrored config fields
    assert.equal(managerAccounts[1].credential, 'imp-new');
    const cfgImp = memConfig.accounts.find((a) => a.id === 'id-imp');
    assert.equal(cfgImp.upstream, 'https://custom.up');
    assert.deepEqual(cfgImp.modelMap, { x: 'y' });
    assert.equal(cfgImp.maxUsage, 0.7);

    // API key rotated and status healed from 'error' to 'active'
    assert.equal(managerAccounts[3].credential, 'sk-rotated');
    assert.equal(managerAccounts[3].status, 'active');

    // Stale disk token did NOT overwrite fresher memory token
    assert.equal(managerAccounts[4].credential, 'fresh-mem');

    // Deleted account was pruned
    assert.deepEqual(events.removed, ['ToDelete']);
  });
});

describe('account-uuid-rewrite streaming JSON state machine', () => {
  const OLD_UUID = '11111111-1111-1111-1111-111111111111';
  const NEW_UUID = '22222222-2222-2222-2222-222222222222';

  it('rewrites metadata.user_id account_uuid across 1-byte chunks while ignoring stray account_uuid elsewhere', () => {
    const bodyObj = {
      model: 'claude-sonnet-4-6',
      'k\\"escaped': [1, { nested: 'val\\"quote' }],
      messages: [
        { role: 'user', content: `ignored {"account_uuid":"${OLD_UUID}"}` },
      ],
      metadata: {
        other: 'abc',
        user_id: JSON.stringify({ device_id: 'dev\\1', account_uuid: OLD_UUID, session_id: 's1' }),
      },
      tail: 'unchanged',
    };
    const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');

    // Byte-by-byte streaming push exercises every chunk-boundary transition & prefix reset
    const patcher = new AccountUuidPatcher(NEW_UUID);
    const outChunks = [];
    for (let i = 0; i < raw.length; i++) {
      outChunks.push(patcher.push(raw.subarray(i, i + 1)));
    }
    const patched = Buffer.concat(outChunks);
    assert.equal(patched.length, raw.length);
    assert.equal(patcher.changed, true);
    assert.equal(patcher.done, true);

    const parsed = JSON.parse(patched.toString('utf8'));
    assert.equal(JSON.parse(parsed.metadata.user_id).account_uuid, NEW_UUID);
    // Stray account_uuid in messages MUST remain untouched!
    assert.ok(parsed.messages[0].content.includes(OLD_UUID));

    // Subsequent chunk after done returns identical buffer
    const extra = Buffer.from('after');
    assert.equal(patcher.push(extra), extra);
  });

  it('patchAccountUuid returns identical Buffer when invalid UUID, already matching, or missing account_uuid', () => {
    const raw = Buffer.from(JSON.stringify({
      metadata: { user_id: JSON.stringify({ account_uuid: NEW_UUID }) },
    }));
    assert.equal(patchAccountUuid(raw, 'too-short'), raw);
    assert.equal(patchAccountUuid(raw, null), raw);
    assert.equal(patchAccountUuid(raw, NEW_UUID), raw);

    const noAcct = Buffer.from(JSON.stringify({
      metadata: { user_id: 'no-uuid-here-a-account' },
    }));
    assert.equal(patchAccountUuid(noAcct, NEW_UUID), noAcct);
  });
});

describe('cache-control-sanitize breakpoint subfield stripping', () => {
  it('extracts cache_control.<subfield> names and strips only documented breakpoint positions', () => {
    assert.deepEqual([...cacheControlSubfieldsToStrip(null)], []);
    assert.deepEqual(
      [...cacheControlSubfieldsToStrip(['topLevel', 'cache_control.', 'cache_control.scope', 'cache_control.ttl', 123])],
      ['scope', 'ttl'],
    );

    // Fast paths return identical Buffer reference
    const plain = Buffer.from(JSON.stringify({ messages: [] }));
    assert.equal(sanitizeCacheControl(plain, '/v1/messages', 'application/json', []), plain);
    assert.equal(sanitizeCacheControl(null, '/v1/messages', 'application/json', ['scope']), null);
    const empty = Buffer.alloc(0);
    assert.equal(sanitizeCacheControl(empty, '/v1/messages', 'application/json', ['scope']), empty);
    assert.equal(sanitizeCacheControl(plain, '/v1/other', 'application/json', ['scope']), plain);
    assert.equal(sanitizeCacheControl(plain, '/v1/messages', 'text/plain', ['scope']), plain);
    assert.equal(sanitizeCacheControl(plain, '/v1/messages', 'application/json', ['scope']), plain);

    const badJson = Buffer.from('{"cache_control": broken');
    assert.equal(sanitizeCacheControl(badJson, '/v1/messages', 'application/json', ['scope']), badJson);
    const arrJson = Buffer.from('[{"cache_control":{"scope":"org"}}]');
    assert.equal(sanitizeCacheControl(arrJson, '/v1/messages', 'application/json', ['scope']), arrJson);

    // Nothing to strip -> identical Buffer
    const untouched = Buffer.from(JSON.stringify({
      metadata: { cache_control: { scope: 'keep-me' } },
      messages: [{ role: 'assistant', content: [{ type: 'tool_use', input: { cache_control: { scope: 'keep-me' } } }] }],
    }));
    assert.equal(sanitizeCacheControl(untouched, '/v1/messages', 'application/json', new Set(['scope'])), untouched);

    // Strip across root, system, tools, messages, and nested tool_result content; drop empty cache_control
    const full = Buffer.from(JSON.stringify({
      cache_control: { scope: 'only-field' },
      system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', scope: 'global', ttl: '1h' } }],
      tools: [{ name: 't1', cache_control: { type: 'ephemeral', scope: 'global' } }],
      metadata: { cache_control: { scope: 'data-not-hint' } },
      messages: [
        { role: 'user', content: 'string-content-skipped' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'hi', cache_control: { type: 'ephemeral', scope: 's' } },
            {
              type: 'tool_result',
              tool_use_id: 'tu_1',
              content: [{ type: 'text', text: 'res', cache_control: { type: 'ephemeral', scope: 's' } }],
            },
          ],
        },
      ],
    }));

    const out = JSON.parse(sanitizeCacheControl(full, '/v1/messages', 'application/json', ['scope']).toString('utf8'));
    assert.equal('cache_control' in out, false); // empty object deleted
    assert.deepEqual(out.system[0].cache_control, { type: 'ephemeral', ttl: '1h' });
    assert.deepEqual(out.tools[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(out.messages[1].content[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(out.messages[1].content[1].content[0].cache_control, { type: 'ephemeral' });
    // Metadata untouched
    assert.deepEqual(out.metadata.cache_control, { scope: 'data-not-hint' });
  });
});

describe('backend-quota DeepSeek balance & bounded JSON reader', () => {
  it('matches providers, parses USD/CNY/custom/unavailable balances, enforces 64KB limit, and handles errors', async (t) => {
    assert.equal(providerFor(null), null);
    assert.equal(providerFor('not-a-url'), null);
    assert.equal(providerFor('https://api.anthropic.com'), null);
    assert.ok(providerFor('https://api.deepseek.com/anthropic'));
    assert.ok(providerFor('https://eu.api.deepseek.com/v1'));
    assert.equal(hasBackendQuota({ upstream: 'https://api.deepseek.com/anthropic' }), true);
    assert.equal(hasBackendQuota({ upstream: 'https://api.anthropic.com' }), false);

    assert.equal(await fetchBackendQuota({ upstream: 'https://api.anthropic.com', credential: 'k' }), null);
    assert.equal(await fetchBackendQuota({ upstream: 'https://api.deepseek.com' }), null);

    // Loopback server via fetchImpl redirecting host
    let nextRes = { status: 200, headers: { 'Content-Type': 'application/json' }, body: '' };
    const srv = http.createServer((_req, res) => {
      res.writeHead(nextRes.status, nextRes.headers);
      res.end(nextRes.body);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((done) => srv.close(() => done())));
    const localFetch = (url, opts) => {
      const u = new URL(url);
      return fetch(`http://127.0.0.1:${srv.address().port}${u.pathname}`, opts);
    };

    const acct = { upstream: 'https://api.deepseek.com/anthropic', credential: 'sk-ds' };

    // USD available
    nextRes = {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '12.5' }] }),
    };
    const rUsd = await fetchBackendQuota(acct, { fetchImpl: localFetch });
    assert.equal(rUsd.label, 'Balance');
    assert.equal(rUsd.text, '$12.50');

    // CNY unavailable
    nextRes.body = JSON.stringify({ is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '50' }] });
    const rCny = await fetchBackendQuota(acct, { fetchImpl: localFetch });
    assert.equal(rCny.text, '¥50.00 (unavailable)');

    // Custom currency with control characters sanitized
    nextRes.body = JSON.stringify({ is_available: true, balance_infos: [{ currency: 'eur\n\x1b[31m', total_balance: '7.1' }] });
    const rCustom = await fetchBackendQuota(acct, { fetchImpl: localFetch });
    assert.match(rCustom.text, /^7\.10 EUR/);

    // Unrecognized shapes
    nextRes.body = JSON.stringify({ balance_infos: [] });
    assert.deepEqual(await fetchBackendQuota(acct, { fetchImpl: localFetch }), { error: 'unrecognized response' });
    nextRes.body = JSON.stringify({ balance_infos: [{ total_balance: 'NaN' }] });
    assert.deepEqual(await fetchBackendQuota(acct, { fetchImpl: localFetch }), { error: 'unrecognized response' });

    // HTTP error
    nextRes = { status: 401, headers: {}, body: 'unauthorized' };
    assert.deepEqual(await fetchBackendQuota(acct, { fetchImpl: localFetch }), { error: 'HTTP 401' });

    // Oversized declared Content-Length (>64KB)
    nextRes = { status: 200, headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(70 * 1024) };
    assert.deepEqual(await fetchBackendQuota(acct, { fetchImpl: localFetch }), { error: 'response too large' });

    // Oversized streaming body WITHOUT Content-Length
    const hugeStreamFetch = async () => new Response(new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(40 * 1024));
        ctrl.enqueue(new Uint8Array(30 * 1024));
        ctrl.close();
      },
    }), { status: 200 });
    assert.deepEqual(await fetchBackendQuota(acct, { fetchImpl: hugeStreamFetch }), { error: 'response too large' });

    // Response without body.getReader falls back to res.json()
    const doubleFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '3.00' }] }),
    });
    const rDouble = await fetchBackendQuota(acct, { fetchImpl: doubleFetch });
    assert.equal(rDouble.text, '$3.00');

    // Network throw
    assert.deepEqual(
      await fetchBackendQuota(acct, { fetchImpl: async () => { throw new Error('conn refused'); } }),
      { error: 'conn refused' },
    );
  });
});

describe('AdmissionGate FIFO semaphore & upstream-proxy helpers', () => {
  it('enforces limit, FIFO permit handoff, queue full, abort while queued, and timeout expiry', async () => {
    const gate = new AdmissionGate(1, 2);
    const defaultGate = new AdmissionGate(-5, 'bad');
    assert.equal(defaultGate.status().limit, 1);

    // Pre-aborted signal
    const pre = new AbortController();
    pre.abort();
    assert.equal(await gate.enter({ signal: pre.signal }), false);

    // Acquire 1st permit
    assert.equal(await gate.enter(), true);
    assert.deepEqual(gate.status(), { active: 1, queued: 0, limit: 1, maxQueue: 2 });

    // Enqueue 2 waiters; 3rd exceeds maxQueue and fails immediately
    const abortCtrl = new AbortController();
    const w1 = gate.enter({ timeoutMs: 5000 });
    const w2 = gate.enter({ signal: abortCtrl.signal, timeoutMs: 5000 });
    assert.equal(await gate.enter({ timeoutMs: 5000 }), false); // queue full

    // Abort w2 while queued -> leaves queue immediately
    abortCtrl.abort();
    assert.equal(await w2, false);
    assert.equal(gate.status().queued, 1);

    // Waiter w3 now fits and times out quickly (keep event loop ref'd while unref'd gate timer fires on Node 22)
    const keepAlive = setTimeout(() => {}, 500);
    try {
      const w3 = gate.enter({ timeoutMs: 25 });
      assert.equal(await w3, false);
    } finally {
      clearTimeout(keepAlive);
    }

    // leave() hands permit directly to w1 (active stays 1)
    gate.leave();
    assert.equal(await w1, true);
    assert.equal(gate.status().active, 1);

    // Final leave decrements active to 0; extra leave does not underflow
    gate.leave();
    gate.leave();
    assert.equal(gate.status().active, 0);
  });

  it('covers upstream-proxy URL parsing, masking, NO_PROXY bypass, self-proxy detection & resolution', (t) => {
    t.after(() => resetUpstreamProxy());

    assert.equal(parseProxyUrl(null), null);
    assert.equal(parseProxyUrl('   '), null);
    assert.deepEqual(parseProxyUrl('proxy.corp:3128'), { host: 'proxy.corp', port: 3128, username: null, password: null });
    assert.deepEqual(parseProxyUrl('http://alice:p%40ss@proxy.corp'), {
      host: 'proxy.corp',
      port: 8080,
      username: 'alice',
      password: 'p@ss',
    });
    assert.throws(() => parseProxyUrl('https://proxy.corp:443'), /unsupported proxy protocol "https"/);
    assert.throws(() => parseProxyUrl('socks5://proxy.corp:1080'), /unsupported proxy protocol "socks5"/);
    assert.throws(() => parseProxyUrl('http://:bad:url:://'), /invalid proxy URL/);

    const p = { host: 'proxy.corp', port: 3128, username: 'alice', password: 'p@ss' };
    assert.equal(proxyToUrl(null), null);
    assert.equal(proxyToUrl(p), 'http://alice:p%40ss@proxy.corp:3128');
    assert.equal(proxyToUrl({ host: 'proxy.corp', port: 3128, username: 'bob', password: null }), 'http://bob@proxy.corp:3128');
    assert.equal(describeProxy(null), 'none');
    assert.equal(describeProxy(p), 'http://alice:***@proxy.corp:3128');
    assert.equal(describeProxy({ host: 'proxy.corp', port: 3128 }), 'http://proxy.corp:3128');

    assert.equal(bypassesProxy('api.anthropic.com', null), false);
    assert.equal(bypassesProxy('api.anthropic.com', '*'), true);
    assert.equal(bypassesProxy('api.anthropic.com', '.anthropic.com:443'), true);
    assert.equal(bypassesProxy('api.anthropic.com', ' ,example.com,api.anthropic.com.'), true);
    assert.equal(bypassesProxy('api.anthropic.com', 'other.com'), false);

    assert.equal(localListener({}), null);
    assert.deepEqual(localListener({ proxy: { port: 3456 } }, {}), { host: '127.0.0.1', port: 3456 });
    assert.equal(isSelfProxy(null, null), false);
    assert.equal(isSelfProxy({ host: '127.0.0.1', port: 3456 }, { host: '0.0.0.0', port: 3456 }), true);
    assert.equal(isSelfProxy({ host: '127.0.0.2', port: 3456 }, { host: 'localhost', port: 3456 }), true);
    assert.equal(isSelfProxy({ host: '10.0.0.5', port: 3456 }, { host: '127.0.0.1', port: 3456 }), false);
    assert.equal(isSelfProxy({ host: '127.0.0.1', port: 9999 }, { host: '127.0.0.1', port: 3456 }), false);

    assert.equal(resolveUpstreamProxy({ upstreamProxy: false }).source, 'disabled');
    assert.equal(resolveUpstreamProxy({}, {}).source, 'none');
    const envRes = resolveUpstreamProxy({}, { HTTPS_PROXY: 'http://corp:8080', NO_PROXY: 'internal.local' });
    assert.equal(envRes.source, 'env:HTTPS_PROXY');
    assert.equal(envRes.proxy.host, 'corp');
    const selfRes = resolveUpstreamProxy({ proxy: { port: 3456 }, upstreamProxy: 'http://localhost:3456' }, {});
    assert.equal(selfRes.source, 'self');
    assert.match(describeSelfProxy(selfRes), /ignored http:\/\/localhost:3456 from the config/);
    const selfEnv = resolveUpstreamProxy({ proxy: { port: 3456 } }, { HTTPS_PROXY: 'http://127.0.0.1:3456' });
    assert.match(describeSelfProxy(selfEnv), /from HTTPS_PROXY/);
    assert.equal(describeSelfProxy(envRes), null);

    setUpstreamProxy({ proxy: { host: 'corp', port: 8080 }, source: 'config', noProxy: 'bypass.local' });
    assert.equal(proxyForHost('bypass.local'), null);
    assert.equal(proxyForHost('api.anthropic.com').host, 'corp');
    resetUpstreamProxy();
    assert.ok(getUpstreamProxy());
  });
});

describe('scripts/check-coverage.mjs LCOV parser & threshold gate contract', () => {
  it('merges duplicate SF records accurately including Windows paths and enforces FNH > 0, critical bars, and aggregate bars', () => {
    const lcov = [
      'TN:',
      'SF:src\\oauth.js',
      'FN:1,fnA',
      'FN:10,fnB',
      'FNDA:1,fnA',
      'FNDA:0,fnB',
      'FNF:2',
      'FNH:1',
      'DA:1,1',
      'DA:2,0',
      'LF:2',
      'LH:1',
      'BRDA:1,0,0,1',
      'BRDA:1,0,1,0',
      'BRF:2',
      'BRH:1',
      'end_of_record',
      // Second record for same file hits line 2, fnB, and branch 1 -> union should be 100%!
      'SF:src/oauth.js',
      'FN:1,fnA',
      'FN:10,fnB',
      'FNDA:0,fnA',
      'FNDA:3,fnB',
      'FNF:2',
      'FNH:1',
      'DA:1,0',
      'DA:2,2',
      'LF:2',
      'LH:1',
      'BRDA:1,0,0,0',
      'BRDA:1,0,1,2',
      'BRF:2',
      'BRH:1',
      'end_of_record',
      // Unexecuted module: FNH === 0 with BRF === 0 (V8 100% branch illusion!)
      'SF:src/forward-target.js',
      'FNF:5',
      'FNH:0',
      'LF:100',
      'LH:90',
      'BRF:0',
      'BRH:0',
      'end_of_record',
      // Excluded interactive entrypoint (low coverage, must NOT fail serverSummary, must appear in rawSummary)
      'SF:src/index.js',
      'FNF:10',
      'FNH:1',
      'LF:1000',
      'LH:100',
      'BRF:10',
      'BRH:2',
      'end_of_record',
    ].join('\n');

    const map = parseLcov(lcov, process.cwd());
    const oauthRec = map.get('src/oauth.js');
    assert.equal(oauthRec.lf, 2);
    assert.equal(oauthRec.lh, 2);
    assert.equal(oauthRec.brf, 2);
    assert.equal(oauthRec.brh, 2);
    assert.equal(oauthRec.fnh, 2);

    // 1. FNH === 0 MUST FAIL even when lines=90% and branches=0/0 (100%)
    const resFnh = evaluateCoverage(map, {
      criticalModules: ['src/oauth.js', 'src/forward-target.js'],
      checkOverall: true,
    });
    assert.equal(resFnh.ok, false);
    assert.ok(resFnh.violations.some((v) => v.includes('src/forward-target.js') && v.includes('FNH=0')));
    // Server summary excludes src/index.js while raw summary includes it
    assert.deepEqual(resFnh.serverSummary.excludedFiles, ['src/index.js']);
    assert.ok(resFnh.serverSummary.linesPct > 85);
    assert.ok(resFnh.rawSummary.linesPct < 30);

    // 2. Critical module below 80% lines or 70% branches fails
    const lowMap = new Map([
      ['src/a.js', { file: 'src/a.js', lf: 1000, lh: 799, brf: 100, brh: 80, fnf: 5, fnh: 4 }],
      ['src/b.js', { file: 'src/b.js', lf: 1000, lh: 900, brf: 1000, brh: 699, fnf: 5, fnh: 4 }],
    ]);
    const resLow = evaluateCoverage(lowMap, {
      criticalModules: ['src/a.js', 'src/b.js', 'src/missing.js'],
      checkOverall: false,
    });
    assert.equal(resLow.ok, false);
    assert.ok(resLow.violations.some((v) => v.includes('src/a.js') && v.includes('lines 79.90%')));
    assert.ok(resLow.violations.some((v) => v.includes('src/b.js') && v.includes('branches 69.90%')));
    assert.ok(resLow.violations.some((v) => v.includes('src/missing.js') && v.includes('missing')));

    // 3. Aggregate below 80% lines or 70% branches fails
    const aggLow = new Map([
      ['src/ok.js', { file: 'src/ok.js', lf: 100, lh: 90, brf: 100, brh: 90, fnf: 2, fnh: 2 }],
      ['src/other.js', { file: 'src/other.js', lf: 1000, lh: 500, brf: 1000, brh: 400, fnf: 2, fnh: 1 }],
    ]);
    const resAgg = evaluateCoverage(aggLow, { criticalModules: ['src/ok.js'], checkOverall: true });
    assert.equal(resAgg.ok, false);
    assert.ok(resAgg.violations.some((v) => v.includes('Overall loaded server/library src/: lines')));
    assert.ok(resAgg.violations.some((v) => v.includes('Overall loaded server/library src/: branches')));
  });
});
