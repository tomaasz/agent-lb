import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_QUOTA_PACING,
  normalizeQuotaPacingConfig,
  shouldPaceNewSession,
} from '../src/quota-forecast.js';
import { AccountManager } from '../src/account-manager.js';
import { AgyAccountStore } from '../src/agy-accounts.js';
import { providerFor } from '../src/backend-quota.js';
import { AlertEngine, DEFAULT_ALERT_THRESHOLDS } from '../src/alert-engine.js';
import { validateAlertsConfig, DEFAULT_ALERTS_CONFIG } from '../src/alert-notifier.js';
import { ProxyMetrics } from '../src/metrics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makeAgyToken(email) {
  return {
    token: {
      access_token: 'ya29.test',
      token_type: 'Bearer',
      refresh_token: `1//refresh-${email}`,
      expiry: '2026-12-31T12:00:00Z',
    },
    auth_method: 'consumer',
    id_token: `h.${b64url({ email, sub: email })}.s`,
  };
}

describe('Phase 29 — PACE-29-01: Preventive quota pacing', () => {
  it('normalizes quotaPacing config with safe defaults and boolean shorthand', () => {
    assert.deepEqual(normalizeQuotaPacingConfig(null), { ...DEFAULT_QUOTA_PACING });
    assert.deepEqual(normalizeQuotaPacingConfig(true), { ...DEFAULT_QUOTA_PACING, enabled: true });
    const custom = normalizeQuotaPacingConfig({
      enabled: true,
      utilizationThreshold: 0.75,
      minResetRemainingMs: 30 * 60_000,
      weeklyUtilizationThreshold: 0.85,
      minWeeklyResetRemainingMs: 4 * 3600_000,
    });
    assert.equal(custom.enabled, true);
    assert.equal(custom.utilizationThreshold, 0.75);
    assert.equal(custom.minResetRemainingMs, 30 * 60_000);
    assert.equal(custom.weeklyUtilizationThreshold, 0.85);
    assert.equal(custom.minWeeklyResetRemainingMs, 4 * 3600_000);

    const clamped = normalizeQuotaPacingConfig({
      enabled: true,
      utilizationThreshold: 5,
      minResetRemainingMs: -10,
    });
    assert.equal(clamped.utilizationThreshold, DEFAULT_QUOTA_PACING.utilizationThreshold);
    assert.equal(clamped.minResetRemainingMs, DEFAULT_QUOTA_PACING.minResetRemainingMs);
  });

  it('paces hot 5h/7d accounts with distant resets, and leaves near-reset or calm accounts unpaced', () => {
    const now = 1_700_000_000_000;

    // 84% 5h used, 2h30m until reset -> hot
    const hot5h = shouldPaceNewSession({
      quota: { unified5h: 0.84, unified5hReset: now + 150 * 60_000 },
    }, { now });
    assert.equal(hot5h.pace, true);
    assert.equal(hot5h.reason, '5h_utilization_hot');

    // 84% 5h used, only 20m until reset -> do NOT pace (reset is imminent)
    const nearReset = shouldPaceNewSession({
      quota: { unified5h: 0.84, unified5hReset: now + 20 * 60_000 },
    }, { now });
    assert.equal(nearReset.pace, false);

    // 68% 5h used after only 1h elapsed (4h remaining) -> ETA ~26m (critical)
    const criticalEta = shouldPaceNewSession({
      quota: { unified5h: 0.68, unified5hReset: now + 4 * 3600_000 },
    }, { now });
    assert.equal(criticalEta.pace, true);
    assert.equal(criticalEta.reason, '5h_eta_critical');

    // 92% 7d used with 3d remaining (elapsed 4d -> will exhaust before reset)
    const hot7d = shouldPaceNewSession({
      quota: { unified7d: 0.92, unified7dReset: now + 3 * 24 * 3600_000 },
    }, { now });
    assert.equal(hot7d.pace, true);
    assert.equal(hot7d.reason, '7d_burn_hot');

    // Calm account
    const calm = shouldPaceNewSession({
      quota: { unified5h: 0.25, unified5hReset: now + 3 * 3600_000 },
    }, { now });
    assert.equal(calm.pace, false);
  });

  it('AccountManager routes new sessions away from hot accounts, keeps sticky sessions pinned, and fails open', () => {
    const now = Date.now();
    const mgr = new AccountManager([
      { name: 'hot', type: 'api_key', apiKey: 'sk-ant-hot', priority: 1, provider: 'anthropic' },
      { name: 'cool', type: 'api_key', apiKey: 'sk-ant-cool', priority: 2, provider: 'anthropic' },
    ], 0.98, {
      distributeSessions: true,
      quotaPacing: { enabled: true },
    });

    const hotAcct = mgr.accounts.find((a) => a.name === 'hot');
    const coolAcct = mgr.accounts.find((a) => a.name === 'cool');
    hotAcct.quota = { unified5h: 0.86, unified5hReset: now + 3 * 3600_000, status: 'allowed', lastUpdated: now };
    coolAcct.quota = { unified5h: 0.15, unified5hReset: now + 3 * 3600_000, status: 'allowed', lastUpdated: now };

    // New session avoids hot account even though hot has higher priority (1 < 2)
    const newPick = mgr.getActiveAccount(null, 'claude-sonnet-4-5', null, 'sess-new', 'anthropic');
    assert.equal(newPick?.name, 'cool');

    // Existing sticky session already pinned to hot stays on hot (warm prompt-cache preserved)
    mgr.recordSession('sess-sticky', hotAcct.index, 'claude-sonnet-4-5');
    const stickyPick = mgr.getActiveAccount(null, 'claude-sonnet-4-5', null, 'sess-sticky', 'anthropic');
    assert.equal(stickyPick?.name, 'hot');

    // Fail-open when ALL candidates are hot: new session still gets an account
    coolAcct.quota = { unified5h: 0.88, unified5hReset: now + 3 * 3600_000, status: 'allowed', lastUpdated: now };
    const failOpenPick = mgr.getActiveAccount(null, 'claude-sonnet-4-5', null, 'sess-fail-open', 'anthropic');
    assert.ok(failOpenPick, 'must fail open when every candidate is hot');

    // Disabling quotaPacing restores normal least-loaded / priority selection
    mgr.setQuotaPacing({ enabled: false });
    coolAcct.quota = { unified5h: 0.10, unified5hReset: now + 3 * 3600_000, status: 'allowed', lastUpdated: now };
    const unpacedPick = mgr.getActiveAccount(null, 'claude-sonnet-4-5', null, null, 'anthropic');
    assert.equal(unpacedPick?.name, 'hot');
  });

  it('AgyAccountStore.pick paces new requests away from hot 5h AGY accounts while honoring pins and failing open', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase29-agy-pacing-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const now = Date.now();
    const store = new AgyAccountStore(path.join(dir, 'agy.json'), () => now, {
      quotaPacing: { enabled: true },
    });
    const aHot = store.upsert(makeAgyToken('hot@example.com'));
    const aCool = store.upsert(makeAgyToken('cool@example.com'));

    store.data.accounts.find((a) => a.id === aHot.id).diagnostics = {
      routingStatus: 'available',
      status: 'available',
      telemetry: {
        cliQuota: {
          stale: false,
          data: [
            { id: 'gemini-5h', remainingFraction: 0.12, resetAt: now + 3 * 3600_000 },
          ],
        },
      },
    };
    store.data.accounts.find((a) => a.id === aCool.id).diagnostics = {
      routingStatus: 'available',
      status: 'available',
      telemetry: {
        quotaSummary: {
          stale: false,
          data: [
            { id: 'gemini-5h', remainingFraction: 0.88, resetAt: now + 3 * 3600_000 },
          ],
        },
      },
    };
    store._save();

    // New request skips hot@example.com and picks cool@example.com
    const picked = store.pick();
    assert.equal(picked?.id, aCool.id);

    // Sticky idle preferredAccountId stays on hot@example.com
    const sticky = store.pick(new Set(), null, () => 0, aHot.id);
    assert.equal(sticky?.id, aHot.id);

    // Explicit pin stays on hot@example.com
    store.pin(aHot.id);
    assert.equal(store.pick()?.id, aHot.id);
    store.pin(null);

    // Fail-open when both AGY accounts are hot
    store.data.accounts.find((a) => a.id === aCool.id).diagnostics = {
      routingStatus: 'available',
      status: 'available',
      telemetry: {
        quotaSummary: {
          stale: false,
          data: [
            { id: 'gemini-5h', remainingFraction: 0.10, resetAt: now + 3 * 3600_000 },
          ],
        },
      },
    };
    store._save();
    const failOpen = store.pick();
    assert.equal(failOpen?.id, aHot.id);
  });
});

describe('Phase 29 — OPS-29-02: Extended alert rules & prepaid balance parsing', () => {
  it('backend-quota exposes numeric balance and currency for MWAPI and DeepSeek', () => {
    const mw = providerFor('https://api.mwapi.dev/v1');
    assert.ok(mw);
    const mwParsed = mw.parse({ remaining: -0.13, unit: 'USD' });
    assert.equal(mwParsed.balance, -0.13);
    assert.equal(mwParsed.currency, 'USD');
    assert.match(mwParsed.text, /exhausted/);

    const ds = providerFor('https://api.deepseek.com/anthropic');
    assert.ok(ds);
    const dsParsed = ds.parse({
      is_available: true,
      balance_infos: [{ currency: 'USD', total_balance: '0.45' }],
    });
    assert.equal(dsParsed.balance, 0.45);
    assert.equal(dsParsed.currency, 'USD');
  });

  it('preserves 8-rule legacy baseline when includeExtendedRules is not enabled', () => {
    const engine = new AlertEngine({
      getMetrics: () => new ProxyMetrics(),
      getAccountManager: () => ({ accounts: [], getQuotaUtilization: () => 0 }),
    });
    const rules = engine.evaluate(1_000_000);
    assert.equal(rules.length, 8);
  });

  it('evaluates prepaid_balance_low across calm, warning, critical, and legacy text readings', () => {
    const accounts = [
      {
        name: 'mwapi-ok',
        provider: 'anthropic',
        disabled: false,
        backendQuota: { label: 'Balance', text: '$12.50', balance: 12.5, currency: 'USD' },
      },
    ];
    const engine = new AlertEngine({
      getMetrics: () => new ProxyMetrics(),
      getAccountManager: () => ({ accounts, getQuotaUtilization: () => 0 }),
      includeExtendedRules: true,
    });
    assert.equal(DEFAULT_ALERT_THRESHOLDS.prepaidBalanceWarnUsd, 1.0);

    let rule = engine.evaluate(1_000_000).find((r) => r.id === 'prepaid_balance_low');
    assert.ok(rule);
    assert.equal(rule.firing, false);

    // Drop below $1.00 -> warning
    accounts[0].backendQuota = { label: 'Balance', text: '$0.42', balance: 0.42, currency: 'USD' };
    rule = engine.evaluate(1_005_000).find((r) => r.id === 'prepaid_balance_low');
    assert.equal(rule.firing, true);
    assert.equal(rule.severity, 'warning');
    assert.equal(rule.details.accounts[0].balanceUsd, 0.42);

    // Exhausted legacy text without numeric balance -> critical
    accounts[0].backendQuota = { label: 'Balance', text: '$-0.13 (exhausted)' };
    rule = engine.evaluate(1_010_000).find((r) => r.id === 'prepaid_balance_low');
    assert.equal(rule.firing, true);
    assert.equal(rule.severity, 'critical');
    assert.equal(rule.details.exhaustedCount, 1);

    // Custom threshold via configure()
    engine.configure({ prepaidBalanceWarnUsd: 5.0 });
    accounts[0].backendQuota = { label: 'Balance', text: '$3.50', balance: 3.5, currency: 'USD' };
    rule = engine.evaluate(1_015_000).find((r) => r.id === 'prepaid_balance_low');
    assert.equal(rule.firing, true);
    assert.equal(rule.severity, 'warning');

    // Non-USD exhausted account (CNY 0.00) still fires critical and counts unhealthy in pool
    accounts[0].backendQuota = { label: 'Balance', text: '¥0.00 (unavailable)', balance: 0, currency: 'CNY' };
    const evaluated = engine.evaluate(1_020_000);
    rule = evaluated.find((r) => r.id === 'prepaid_balance_low');
    assert.equal(rule.firing, true);
    assert.equal(rule.severity, 'critical');
    const poolRule = evaluated.find((r) => r.id === 'provider_pool_degraded');
    assert.equal(poolRule.firing, true);
    assert.equal(poolRule.severity, 'critical');

    // validateAlertsConfig accepts new thresholds and rejects invalid values
    assert.equal(DEFAULT_ALERTS_CONFIG.thresholds.prepaidBalanceWarnUsd, 1.0);
    assert.equal(DEFAULT_ALERTS_CONFIG.thresholds.minHealthyAccountsPerProvider, 1);
    assert.doesNotThrow(() => validateAlertsConfig({
      thresholds: { prepaidBalanceWarnUsd: 2.5, minHealthyAccountsPerProvider: 2 },
    }));
    assert.throws(() => validateAlertsConfig({ thresholds: { prepaidBalanceWarnUsd: -1 } }));
    assert.throws(() => validateAlertsConfig({ thresholds: { minHealthyAccountsPerProvider: -1 } }));
  });

  it('evaluates provider_pool_degraded across Claude, Codex, and read-only AGY pools', () => {
    const now = 2_000_000;
    const accounts = [
      { name: 'codex-1', provider: 'codex', disabled: false },
      { name: 'codex-2', provider: 'codex', disabled: false },
    ];
    let agyAccounts = [
      { id: 'agy-1', email: 'a@example.com', enabled: true, diagnostics: { routingStatus: 'usable' } },
      { id: 'agy-2', email: 'b@example.com', enabled: true, diagnostics: { routingStatus: 'usable' } },
    ];
    const engine = new AlertEngine({
      getMetrics: () => new ProxyMetrics(),
      getAccountManager: () => ({ accounts, getQuotaUtilization: () => 0 }),
      getAgyReadOnly: () => ({ accounts: agyAccounts }),
      includeExtendedRules: true,
    });

    // Calm: 2/2 Codex + 2/2 AGY healthy
    let rule = engine.evaluate(now).find((r) => r.id === 'provider_pool_degraded');
    assert.equal(rule.firing, false);

    // Drop Codex to 1/2 healthy -> warning
    accounts[1]._deadRefreshToken = true;
    rule = engine.evaluate(now + 1000).find((r) => r.id === 'provider_pool_degraded');
    assert.equal(rule.firing, true);
    assert.equal(rule.severity, 'warning');
    assert.equal(rule.details.providers.some((p) => p.provider === 'codex' && p.healthy === 1), true);

    // Drop all AGY accounts to restricted (0/2 healthy) -> critical
    agyAccounts = [
      { id: 'agy-1', email: 'a@example.com', enabled: true, diagnostics: { routingStatus: 'tos_violation' } },
      { id: 'agy-2', email: 'b@example.com', enabled: true, diagnostics: { routingStatus: 'auth_invalid' } },
    ];
    rule = engine.evaluate(now + 2000).find((r) => r.id === 'provider_pool_degraded');
    assert.equal(rule.firing, true);
    assert.equal(rule.severity, 'critical');
    assert.equal(rule.details.emptyCount, 1);
  });

  it('evaluates account_auth_or_tos_blocked for expired OAuth and AGY ToS/auth failures', () => {
    const now = 3_000_000;
    const accounts = [
      { name: 'codex-ok', provider: 'codex', disabled: false },
    ];
    let agyAccounts = [
      { id: 'agy-ok', email: 'ok@example.com', enabled: true, diagnostics: { routingStatus: 'usable' } },
    ];
    const engine = new AlertEngine({
      getMetrics: () => new ProxyMetrics(),
      getAccountManager: () => ({ accounts, getQuotaUtilization: () => 0 }),
      getAgyReadOnly: () => ({ accounts: agyAccounts }),
      includeExtendedRules: true,
    });

    let rule = engine.evaluate(now).find((r) => r.id === 'account_auth_or_tos_blocked');
    assert.equal(rule.firing, false);

    // Single expired OAuth account -> warning (live lastError object & matching _deadRefreshToken)
    accounts.push({
      name: 'codex-stale-dead',
      provider: 'codex',
      disabled: false,
      refreshToken: 'new-rt',
      _deadRefreshToken: 'old-rt',
    });
    rule = engine.evaluate(now + 500).find((r) => r.id === 'account_auth_or_tos_blocked');
    assert.equal(rule.firing, false, 'stale _deadRefreshToken after re-login must not trigger alert');

    accounts.push({
      name: 'codex-expired',
      provider: 'codex',
      disabled: false,
      lastError: { reason: 'unauthorized', status: 401, error: 'invalidated oauth token' },
    });
    rule = engine.evaluate(now + 1000).find((r) => r.id === 'account_auth_or_tos_blocked');
    assert.equal(rule.firing, true);
    assert.equal(rule.severity, 'warning');
    assert.equal(rule.details.authCount, 1);
    assert.equal(rule.details.tosCount, 0);

    // Add AGY ToS violation -> critical
    agyAccounts.push({
      id: 'agy-banned',
      email: 'banned@example.com',
      enabled: true,
      health: { reason: 'tos_violation' },
    });
    rule = engine.evaluate(now + 2000).find((r) => r.id === 'account_auth_or_tos_blocked');
    assert.equal(rule.firing, true);
    assert.equal(rule.severity, 'critical');
    assert.equal(rule.details.tosCount, 1);
    assert.equal(rule.details.count, 2);
  });
});

describe('Phase 29 — OPS-29-03: Sequential Fix All Expired re-login queue', () => {
  it('template.html, styles.css, and 01-i18n.js include RBAC-gated queue UI and PL/EN translations', () => {
    const html = fs.readFileSync(path.join(ROOT, 'src/dashboard/template.html'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'src/dashboard/styles.css'), 'utf8');
    const i18nSrc = fs.readFileSync(path.join(ROOT, 'src/dashboard/client/01-i18n.js'), 'utf8');

    assert.match(html, /id="btnFixAllExpired"/);
    assert.match(html, /id="reloginQueueBar"/);
    assert.match(html, /id="agyReloginQueueBar"/);
    assert.match(css, /\.is-operator-mode\s+#btnFixAllExpired/);
    assert.match(css, /\.is-viewer-mode\s+#btnFixAllExpired/);
    assert.match(i18nSrc, /btnFixAllExpired:/);
    assert.match(i18nSrc, /reloginQueueProgress:/);
    assert.match(i18nSrc, /'alert\.prepaid_balance_low':/);
    assert.match(i18nSrc, /'alert\.provider_pool_degraded':/);
    assert.match(i18nSrc, /'alert\.account_auth_or_tos_blocked':/);
  });

  it('collects expired Claude/Codex/AGY accounts, enforces admin-only visibility, and advances sequentially', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/dashboard/client/03-auth-and-actions.js'), 'utf8');
    const startIdx = src.indexOf('// --- Sequential "Fix all expired" re-login queue');
    const endIdx = src.indexOf('// Modals opening/closing');
    assert.ok(startIdx > 0 && endIdx > startIdx, 'relogin queue section must exist in 03-auth-and-actions.js');
    const snippet = src.slice(startIdx, endIdx);

    const makeEl = () => {
      const classes = new Set(['is-hidden']);
      const listeners = {};
      return {
        textContent: '',
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
        },
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
        listeners,
      };
    };

    const elements = {
      btnFixAllExpired: makeEl(),
      btnFixAllExpiredLabel: makeEl(),
      reloginQueueBar: makeEl(),
      reloginQueueText: makeEl(),
      agyReloginQueueBar: makeEl(),
      agyReloginQueueText: makeEl(),
      btnReloginQueueSkip: makeEl(),
      btnAgyReloginQueueSkip: makeEl(),
      btnReloginQueueStop: makeEl(),
      btnAgyReloginQueueStop: makeEl(),
    };

    const calls = [];
    const notes = [];
    const ctx = {
      document: { getElementById: (id) => elements[id] || null },
      dashboardRole: 'admin',
      lastStatus: {
        accounts: [
          { name: 'claude-ok', provider: 'anthropic', disabled: false, status: 'ok' },
          { name: 'codex-dead', provider: 'codex', priority: 2, disabled: false, deadRefreshToken: true },
          { name: 'claude-401-obj', provider: 'anthropic', priority: 3, disabled: false, status: 'active', lastError: { reason: 'unauthorized', status: 401, error: 'HTTP 401' } },
          { name: 'claude-500-err', provider: 'anthropic', priority: 4, disabled: false, status: 'error', needsRelogin: true, lastError: { reason: 'upstream', status: 503, error: 'service unavailable' } },
          { name: 'api-key-401', provider: 'anthropic', type: 'api_key', disabled: false, status: 'error', lastError: '401' },
          { name: 'disabled-dead', provider: 'codex', disabled: true, deadRefreshToken: true },
        ],
      },
      agyData: {
        accounts: [
          { id: 'a1', email: 'expired@gmail.com', enabled: true, diagnostics: { routingStatus: 'auth_invalid' } },
          { id: 'a2', email: 'tos@gmail.com', enabled: true, diagnostics: { routingStatus: 'tos_violation' } },
        ],
      },
      t: (key, vars) => {
        if (key === 'btnFixAllExpired') return 'Fix expired';
        if (key === 'reloginQueueProgress') return `Queue ${vars.pos}/${vars.total} (${vars.provider})`;
        return key;
      },
      note: (kind, msg) => notes.push({ kind, msg }),
      closeModal: (id) => calls.push({ fn: 'closeModal', id }),
      startReLogin: (name, prio, provider, opts) => calls.push({ fn: 'startReLogin', name, prio, provider, opts }),
      agyStartLogin: (email) => calls.push({ fn: 'agyStartLogin', email }),
      registerModalDismissHandler: () => {},
      registerDashboardHook: () => {},
    };
    vm.createContext(ctx);
    vm.runInContext(snippet, ctx);

    const collected = ctx.collectExpiredReloginAccounts(ctx.lastStatus, ctx.agyData.accounts);
    assert.equal(collected.length, 3);
    assert.equal(collected[0].name, 'codex-dead');
    assert.equal(collected[0].kind, 'oauth');
    assert.equal(collected[1].name, 'claude-401-obj');
    assert.equal(collected[1].kind, 'oauth');
    assert.equal(collected[2].email, 'expired@gmail.com');
    assert.equal(collected[2].kind, 'agy');

    // Admin sees button with count
    ctx.updateFixAllExpiredButton();
    assert.equal(elements.btnFixAllExpired.classList.contains('is-hidden'), false);
    assert.equal(elements.btnFixAllExpiredLabel.textContent, 'Fix expired (3)');

    // Operator and viewer do NOT see button and cannot start queue
    ctx.dashboardRole = 'operator';
    ctx.updateFixAllExpiredButton();
    assert.equal(elements.btnFixAllExpired.classList.contains('is-hidden'), true);
    ctx.startFixAllExpiredQueue();
    assert.equal(calls.length, 0);

    // Back to admin: start queue -> Codex modal -> stale token ignored -> Claude 401 -> AGY modal -> complete
    ctx.dashboardRole = 'admin';
    ctx.startFixAllExpiredQueue();
    const firstToken = ctx.getReloginQueueToken();
    assert.equal(calls.some((c) => c.fn === 'startReLogin' && c.name === 'codex-dead'), true);
    assert.equal(elements.reloginQueueBar.classList.contains('is-hidden'), false);
    assert.equal(elements.reloginQueueText.textContent, 'Queue 1/3 (OpenAI Codex)');

    ctx.advanceReloginQueue(firstToken);
    assert.equal(calls.some((c) => c.fn === 'startReLogin' && c.name === 'claude-401-obj'), true);
    assert.equal(elements.reloginQueueText.textContent, 'Queue 2/3 (Claude)');

    // Stale token from previous item must NOT double-advance
    ctx.advanceReloginQueue(firstToken);
    assert.equal(elements.reloginQueueText.textContent, 'Queue 2/3 (Claude)');

    ctx.advanceReloginQueue();
    assert.equal(calls.some((c) => c.fn === 'agyStartLogin' && c.email === 'expired@gmail.com'), true);
    assert.equal(elements.agyReloginQueueText.textContent, 'Queue 3/3 (AGY)');

    ctx.advanceReloginQueue();
    assert.equal(elements.reloginQueueBar.classList.contains('is-hidden'), true);
    assert.equal(elements.agyReloginQueueBar.classList.contains('is-hidden'), true);
    assert.equal(notes.some((n) => n.msg === 'reloginQueueDone'), true);
  });
});
