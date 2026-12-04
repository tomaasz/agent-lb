import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  estimateTokenCostUsd,
  formatUsd,
  resolveModelRate,
  validateBudgetWarnPercent,
  validateUsdBudgetLimit,
} from '../src/cost-estimator.js';
import { estimateTokenCostUsd as billingEstimateUsd } from '../src/billing-export.js';
import { forecastAccountQuota } from '../src/quota-forecast.js';
import { ClientUsageTracker, createUsageRecorder } from '../src/client-usage.js';
import { AlertEngine } from '../src/alert-engine.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { saveConfig, atomicConfigUpdate } from '../src/config.js';
import { relayPolicyAllowed } from '../src/access-control.js';
import { stationCanUseAgylb } from '../src/dashboard.js';
import { traceRoute } from '../src/routing-tracer.js';

function httpRequest(server, path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method,
        headers: body ? { 'content-type': 'application/json', ...headers } : headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-json */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

describe('Phase 25 COST-01: Shared model cost estimator & per-client USD budgets', () => {
  it('shares exact pricing table with billing-export and validates USD budget inputs fail-closed', () => {
    assert.strictEqual(estimateTokenCostUsd, billingEstimateUsd);
    assert.equal(resolveModelRate('claude-opus-4-6').input, 15.0);
    assert.equal(resolveModelRate('claude-sonnet-4-6').output, 15.0);
    assert.equal(resolveModelRate('gpt-5.6-sol').input, 2.5);
    assert.equal(resolveModelRate('gemini-2.5-pro').input, 1.25);

    // 1M input + 1M output on Sonnet = $3 + $15 = $18
    assert.equal(estimateTokenCostUsd('claude-sonnet-4-6', { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 18);
    assert.equal(formatUsd(12.345), '$12.35');
    assert.equal(formatUsd(-1), '$0.00');

    assert.deepEqual(validateUsdBudgetLimit(25.5, 'maxDailyUsd'), { ok: true, value: 25.5 });
    assert.deepEqual(validateUsdBudgetLimit(null, 'maxDailyUsd'), { ok: true, value: null });
    assert.equal(validateUsdBudgetLimit(0, 'maxDailyUsd').ok, false);
    assert.equal(validateUsdBudgetLimit(0.004, 'maxDailyUsd').ok, false, 'sub-cent values must fail closed');
    assert.equal(validateUsdBudgetLimit(true, 'maxDailyUsd').ok, false, 'booleans must fail closed');
    assert.equal(validateUsdBudgetLimit([10], 'maxDailyUsd').ok, false, 'arrays must fail closed');
    assert.equal(validateUsdBudgetLimit(-5, 'maxDailyUsd').ok, false);
    assert.equal(validateUsdBudgetLimit('abc', 'maxDailyUsd').ok, false);

    assert.deepEqual(validateBudgetWarnPercent(85), { ok: true, value: 85 });
    assert.equal(validateBudgetWarnPercent(true).ok, false);
    assert.equal(validateBudgetWarnPercent([80]).ok, false);
    assert.equal(validateBudgetWarnPercent(0).ok, false);
    assert.equal(validateBudgetWarnPercent(101).ok, false);
  });

  it('tracks USD spend per client, enforces daily/monthly 429 limits, rolls over UTC days, and persists/restores cleanly', () => {
    let clock = Date.parse('2026-12-04T12:00:00Z');
    const tracker = new ClientUsageTracker({ now: () => clock });
    const keyCfg = { name: 'team-alpha', maxDailyUsd: 10.0, maxMonthlyUsd: 25.0, budgetWarnPercent: 80 };

    const rec = createUsageRecorder({ client: 'team-alpha', clientUsage: tracker, model: 'claude-sonnet-4-6' });
    rec.recordRequest();
    // 500k output tokens on Sonnet = $7.50 (75% of $10 daily -> ok)
    rec.onUsage(0, 500_000);
    assert.equal(tracker.checkQuota('team-alpha', keyCfg).allowed, true);
    let budgets = tracker.evaluateBudgets([keyCfg], clock);
    assert.equal(budgets[0].state, 'ok');
    assert.equal(budgets[0].dailyCostUsd, 7.5);

    // +$1.00 -> $8.50 (85% >= 80% warnPercent -> warning, still allowed)
    tracker.record('team-alpha', { costUsd: 1.0 });
    assert.equal(tracker.checkQuota('team-alpha', keyCfg).allowed, true);
    budgets = tracker.evaluateBudgets([keyCfg], clock);
    assert.equal(budgets[0].state, 'warning');

    // +$2.00 -> $10.50 (>= $10 daily -> 429 exceeded with Retry-After)
    tracker.record('team-alpha', { costUsd: 2.0 });
    const deniedDaily = tracker.checkQuota('team-alpha', keyCfg);
    assert.equal(deniedDaily.allowed, false);
    assert.equal(deniedDaily.status, 429);
    assert.ok(deniedDaily.retryAfter > 0);
    assert.match(deniedDaily.error, /\$10\.00/);
    assert.equal(tracker.evaluateBudgets([keyCfg], clock)[0].state, 'exceeded');

    // Export + restore into fresh tracker preserves USD counters
    const exported = tracker.export();
    const restored = new ClientUsageTracker({ now: () => clock });
    restored.restore(exported);
    assert.equal(restored.getClient('team-alpha').dailyCostUsd, 10.5);
    assert.equal(restored.getClient('team-alpha').monthlyCostUsd, 10.5);

    // Next UTC day resets dailyCostUsd while preserving monthlyCostUsd
    clock = Date.parse('2026-12-05T00:05:00Z');
    assert.equal(tracker.checkQuota('team-alpha', keyCfg).allowed, true);
    assert.equal(tracker.getClient('team-alpha').dailyCostUsd, 0);
    assert.equal(tracker.getClient('team-alpha').monthlyCostUsd, 10.5);

    // Exceed monthly ($25) across two days -> 429
    tracker.record('team-alpha', { costUsd: 15.0 });
    const deniedMonthly = tracker.checkQuota('team-alpha', { ...keyCfg, maxDailyUsd: 50 });
    assert.equal(deniedMonthly.allowed, false);
    assert.equal(deniedMonthly.status, 429);
    assert.match(deniedMonthly.error, /\$25\.00/);

    // Cache tokens are metered into USD spend through createUsageRecorder
    const cacheTracker = new ClientUsageTracker({ now: () => clock });
    const cacheRec = createUsageRecorder({ client: 'cached-ws', clientUsage: cacheTracker, model: 'claude-sonnet-4-6' });
    // 1M cacheRead ($0.30) + 1M cacheCreation ($3.75) = $4.05
    cacheRec.onUsage(0, 0, 1_000_000, 1_000_000);
    assert.equal(cacheTracker.getClient('cached-ws').dailyCostUsd, 4.05);

    // USD-budgeted keys are treated as restricted by relayPolicyAllowed & stationCanUseAgylb
    const budgetedEntry = { name: 'budgeted', allowCredentialRelay: true, maxDailyUsd: 10 };
    assert.equal(relayPolicyAllowed({ ok: true, client: 'budgeted', entry: budgetedEntry }, cacheTracker), false);
    assert.equal(stationCanUseAgylb(budgetedEntry), false);

    // Dry-run routing tracer reflects USD budget exhaustion
    const traceAm = new AccountManager([
      { name: 'claude-t', type: 'oauth', provider: 'anthropic', accessToken: 't', refreshToken: 'r', expiresAt: clock + 3600_000 },
    ]);
    const traced = traceRoute(traceAm, {
      clientEntry: { name: 'cached-ws', maxDailyUsd: 4.0 },
      clientUsage: cacheTracker,
      model: 'claude-sonnet-4-6',
      clientName: 'cached-ws',
      now: clock,
    });
    assert.equal(traced.selected, null);
    assert.equal(traced.blockedBy?.reason, 'daily-usd-budget');
    assert.equal(traced.reason, 'daily-usd-budget');
  });
});

describe('Phase 25 COST-02: Per-account 5h/7d quota exhaustion ETA forecasting', () => {
  it('computes deterministic ETA, willExhaustBeforeReset, atRisk, and exposes quotaForecast in AccountManager.getStatus()', () => {
    const now = Date.parse('2026-12-04T10:00:00Z');
    // 1h elapsed in 5h window (4h remaining), already at 50% -> rate = 50%/h -> remaining 48% takes ~57.6 min -> critical!
    const fastBurn = forecastAccountQuota(
      {
        quota: {
          unified5h: 0.50,
          unified5hReset: now + 4 * 3600_000,
          unified7d: 0.20,
          unified7dReset: now + 6 * 24 * 3600_000,
        },
      },
      { now, threshold: 0.98 },
    );
    assert.equal(fastBurn.atRisk, true);
    assert.equal(fastBurn.window5h.willExhaustBeforeReset, true);
    assert.equal(fastBurn.window5h.status, 'critical');
    assert.ok(fastBurn.window5h.etaToLimitMs > 50 * 60_000 && fastBurn.window5h.etaToLimitMs < 65 * 60_000);
    assert.equal(fastBurn.soonestEtaMs, fastBurn.window5h.etaToLimitMs);

    // Slow burn: 4h elapsed in 5h window (1h left), only 20% used -> will NOT exhaust before reset -> ok
    const slowBurn = forecastAccountQuota(
      {
        quota: {
          unified5h: 0.20,
          unified5hReset: now + 1 * 3600_000,
        },
      },
      { now, threshold: 0.98 },
    );
    assert.equal(slowBurn.atRisk, false);
    assert.equal(slowBurn.window5h.willExhaustBeforeReset, false);
    assert.equal(slowBurn.window5h.status, 'ok');
    assert.equal(slowBurn.soonestEtaMs, null);

    // Already at threshold -> exhausted (eta 0)
    const spent = forecastAccountQuota({ quota: { unified5h: 0.99, unified5hReset: now + 3600_000 } }, { now, threshold: 0.98 });
    assert.equal(spent.window5h.status, 'exhausted');
    assert.equal(spent.window5h.etaToLimitMs, 0);

    // AccountManager.getStatus() attaches quotaForecast per account
    const am = new AccountManager([
      { name: 'claude-fc', type: 'oauth', provider: 'anthropic', accessToken: 't', refreshToken: 'r', expiresAt: now + 3600_000 },
    ]);
    am.accounts[0].quota.unified5h = 0.60;
    am.accounts[0].quota.unified5hReset = Date.now() + 4 * 3600_000;
    const status = am.getStatus({ compact: true });
    assert.ok(status.accounts[0].quotaForecast);
    assert.equal(status.accounts[0].quotaForecast.window5h.willExhaustBeforeReset, true);
  });
});

describe('Phase 25 COST-03: Client USD budget policy API & AlertEngine rule', () => {
  it('persists maxDailyUsd/maxMonthlyUsd/budgetWarnPercent via /api/keys/policy and fires client_budget_status alert', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentlb-cost03-'));
    const cfgPath = join(dir, 'agent-lb.json');
    const prevCfg = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = cfgPath;

    const adminKey = 'tc-cost03-admin-12345';
    const clientKey = 'tc-cost03-station-12345';
    const config = {
      proxy: {
        apiKey: adminKey,
        upstream: 'http://127.0.0.1:1',
        clientKeys: [{ name: 'ws-budget', key: clientKey }],
      },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      accounts: [
        { name: 'claude-cost', type: 'oauth', provider: 'anthropic', accessToken: 'tok-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3600_000 },
      ],
    };
    await saveConfig(config);

    const clientUsage = new ClientUsageTracker();
    const am = new AccountManager(config.accounts);
    const server = createProxyServer(am, config, { atomicConfigUpdate, clientUsage });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      // Invalid USD budget rejected fail-closed with 400
      const badPolicy = await httpRequest(server, '/agent-lb/api/keys/policy', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { name: 'ws-budget', maxDailyUsd: -10 },
      });
      assert.equal(badPolicy.status, 400);

      // Valid USD budget persisted via /api/keys/policy
      const okPolicy = await httpRequest(server, '/agent-lb/api/keys/policy', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { name: 'ws-budget', maxDailyUsd: 5.0, maxMonthlyUsd: 50.0, budgetWarnPercent: 80 },
      });
      assert.equal(okPolicy.status, 200);
      assert.equal(okPolicy.json.policy.maxDailyUsd, 5);
      assert.equal(okPolicy.json.policy.maxMonthlyUsd, 50);
      assert.equal(okPolicy.json.policy.budgetWarnPercent, 80);

      // Simulate $4.50 spend (90% of $5 -> warning alert)
      clientUsage.record('ws-budget', { costUsd: 4.5 });
      const warnAlerts = await httpRequest(server, '/agent-lb/api/alerts', {
        headers: { 'x-api-key': adminKey },
      });
      const budgetRuleWarn = warnAlerts.json.alerts.find((a) => a.name === 'client_budget_status');
      assert.ok(budgetRuleWarn);
      assert.equal(budgetRuleWarn.firing, true);
      assert.equal(budgetRuleWarn.severity, 'warning');

      // Simulate additional $1.00 ($5.50 >= $5 -> critical alert + 429 on /v1/messages)
      clientUsage.record('ws-budget', { costUsd: 1.0 });
      const critAlerts = await httpRequest(server, '/agent-lb/api/alerts', {
        headers: { 'x-api-key': adminKey },
      });
      const budgetRuleCrit = critAlerts.json.alerts.find((a) => a.name === 'client_budget_status');
      assert.equal(budgetRuleCrit.firing, true);
      assert.equal(budgetRuleCrit.severity, 'critical');

      const blockedReq = await httpRequest(server, '/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': clientKey },
        body: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }] },
      });
      assert.equal(blockedReq.status, 429);
      assert.match(blockedReq.text, /\$5\.00/);

      // Direct AlertEngine unit check without getClientUsage preserves exact 8 rules
      const legacyEngine = new AlertEngine({ getConfig: () => config });
      assert.equal(legacyEngine.evaluate().length, 8);
    } finally {
      server.healthChecker?.stop();
      server.alertNotifier?.stop();
      await new Promise((resolve) => server.close(resolve));
      if (prevCfg === undefined) delete process.env.AGENT_LB_CONFIG; else process.env.AGENT_LB_CONFIG = prevCfg;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
