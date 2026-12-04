import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { AccountManager } from '../src/account-manager.js';
import { AnalyticsStore } from '../src/analytics-store.js';
import {
  buildBillingExport,
  estimateTokenCostUsd,
  formatBillingCsv,
  formatBillingJson,
  formatCsvCell,
  neutralizeCsvFormula,
} from '../src/billing-export.js';
import { createProxyServer } from '../src/server.js';

function rawRequest(server, path, { method = 'GET', headers = {} } = {}) {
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
          try { json = JSON.parse(text); } catch { /* CSV or plain text */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Phase 21 BILL-02: CSV formula-injection neutralization & bounded export', () => {
  it('neutralizes all spreadsheet formula triggers including leading whitespace and NUL bypasses', () => {
    for (const payload of [
      '=SUM(A1:A2)',
      '+CMD|\' /C calc\'!A0',
      '-2+3+cmd|\' /C calc\'!A0',
      '@SUM(1+1)*cmd|\' /C calc\'!A0',
      '\t=1+1',
      '\r=1+1',
      '   =HYPERLINK("http://evil.example")',
      '\uFEFF=CMD|\' /C calc\'!A0',
      '\u00A0+1+1',
      '\u200B@SUM(1+1)',
      '\0=1+1',
      '\x01+2+2',
    ]) {
      const neutralized = neutralizeCsvFormula(payload);
      assert.ok(neutralized.startsWith("'"), `Expected leading quote for payload: ${JSON.stringify(payload)}, got: ${JSON.stringify(neutralized)}`);
      assert.ok(!neutralized.includes('\0'), 'NUL bytes must be stripped');
    }

    assert.equal(neutralizeCsvFormula('normal-client_01'), 'normal-client_01');
    assert.equal(formatCsvCell(42), '42');
    assert.equal(formatCsvCell(null), '');
    assert.equal(formatCsvCell('alpha, "beta"'), '"alpha, ""beta"""');
    assert.equal(formatCsvCell('=1+1,2'), '"\'=1+1,2"');
  });

  it('enforces maxRows and maxBytes bounds on CSV and JSON exports', () => {
    const store = new AnalyticsStore({ now: () => 1_800_000_000_000 });
    for (let i = 0; i < 12; i += 1) {
      store.recordRequest({
        client: `client-${i}`,
        account: `acc-${i}`,
        provider: 'anthropic',
        finalModel: `claude-sonnet-4-${i}`,
        inputTokens: 1000 * (i + 1),
        outputTokens: 500,
        status: 200,
      });
    }
    const snap = store.query({ window: '24h' });
    const limited = buildBillingExport({ analyticsSnapshot: snap, maxRows: 5 });
    assert.equal(limited.truncated, true);
    assert.equal(limited.rows.length, 5);
    assert.ok(limited.totalRowCount > 5);

    const full = buildBillingExport({ analyticsSnapshot: snap });
    const boundedCsv = formatBillingCsv(full, { maxBytes: 1024 });
    assert.ok(Buffer.byteLength(boundedCsv, 'utf8') <= 1024);

    assert.throws(
      () => formatBillingJson(full, { maxBytes: 1024 }),
      RangeError,
    );
  });
});

describe('Phase 21 BILL-01: AnalyticsStore byModel rollups & billing cost allocation math', () => {
  it('tracks byModel rollups, persists/restores backward-compatibly, and calculates allocation shares & USD equivalents', () => {
    const fixedNow = 1_800_000_000_000;
    const store = new AnalyticsStore({ now: () => fixedNow });
    store.recordRequest({
      client: 'workstation-a',
      account: 'claude-pro-1',
      provider: 'anthropic',
      finalModel: 'claude-opus-4-6',
      inputTokens: 100_000,
      outputTokens: 20_000,
      cacheReadTokens: 50_000,
      status: 200,
      ttftMs: 420,
    });
    store.recordRequest({
      client: 'workstation-b',
      account: 'codex-1',
      provider: 'codex',
      finalModel: 'gpt-5.6-sol',
      inputTokens: 150_000,
      outputTokens: 30_000,
      status: 200,
      ttftMs: 250,
    });

    const exportedState = store.exportState(fixedNow);
    const restored = new AnalyticsStore({ now: () => fixedNow });
    restored.restoreState(exportedState, fixedNow);

    // Backward compatibility: restoring v1 state without byModel succeeds cleanly
    const legacyState = structuredClone(exportedState);
    delete legacyState.r24h[0].byModel;
    const restoredLegacy = new AnalyticsStore({ now: () => fixedNow });
    assert.equal(restoredLegacy.restoreState(legacyState, fixedNow).restored24h, 1);

    const snap = restored.query({ window: '24h' });
    assert.equal(snap.byModel['claude-opus-4-6'].requests, 1);
    assert.equal(snap.byModel['gpt-5.6-sol'].requests, 1);

    const billing = buildBillingExport({ analyticsSnapshot: snap });
    assert.equal(billing.breakdown.byClient.length, 2);
    assert.equal(billing.breakdown.byModel.length, 2);
    const totalClientShare = billing.breakdown.byClient.reduce((acc, r) => acc + r.allocationSharePct, 0);
    assert.ok(Math.abs(totalClientShare - 100) <= 0.1, `Expected ~100% allocation share, got ${totalClientShare}`);

    // Opus 100k in ($1.50) + 20k out ($1.50) + 50k cacheRead ($0.075) = $3.075
    assert.equal(
      estimateTokenCostUsd('claude-opus-4-6', { inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 50_000 }),
      3.075,
    );
    assert.ok(billing.totals.estimatedCostUsd > 3.0);

    // Client filter scopes rows, breakdown, and totals.estimatedCostUsd strictly to the filtered client
    const filteredSnap = restored.query({ window: '24h', client: 'workstation-a' });
    const filtered = buildBillingExport({
      analyticsSnapshot: filteredSnap,
      filters: { client: 'workstation-a' },
    });
    assert.equal(filtered.rows.length, 1);
    assert.equal(filtered.rows[0].dimension, 'client');
    assert.equal(filtered.rows[0].key, 'workstation-a');
    assert.deepEqual(filtered.breakdown.byAccount, []);
    assert.deepEqual(filtered.breakdown.byModel, []);
    assert.equal(filtered.totals.totalTokens, 170_000);
    assert.ok(filtered.totals.estimatedCostUsd < billing.totals.estimatedCostUsd);
  });

  it('serves GET /api/analytics/export with admin RBAC, CSRF check, no-store/nosniff headers, and neutralized CSV', async () => {
    const adminKey = 'tc-admin-billing-key-12345';
    const clientKey = 'tc-client-billing-key-67890';
    const analyticsStore = new AnalyticsStore();
    analyticsStore.recordRequest({
      client: '=HYPERLINK("http://evil.example","click")',
      account: 'claude-1',
      provider: 'anthropic',
      finalModel: 'claude-sonnet-4-6',
      inputTokens: 50_000,
      outputTokens: 10_000,
      status: 200,
      ttftMs: 300,
    });

    const am = new AccountManager([
      {
        name: 'claude-1',
        type: 'oauth',
        provider: 'anthropic',
        accessToken: 'tok-1',
        refreshToken: 'rt-1',
        expiresAt: Date.now() + 3600_000,
      },
    ]);
    const config = {
      proxy: {
        apiKey: adminKey,
        clientKeys: [{ name: 'dev', key: clientKey }],
        upstream: 'http://127.0.0.1:1',
      },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
    };

    const server = createProxyServer(am, config, { analyticsStore });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      // 1. Client key forbidden (admin-only)
      const clientRes = await rawRequest(server, '/agent-lb/api/analytics/export?format=csv&window=24h', {
        headers: { 'x-api-key': clientKey },
      });
      assert.equal(clientRes.status, 403);

      // 2. Cross-origin CSRF forbidden even with admin key
      const csrfRes = await rawRequest(server, '/agent-lb/api/analytics/export?format=csv&window=24h', {
        headers: { 'x-api-key': adminKey, origin: 'https://evil.example' },
      });
      assert.equal(csrfRes.status, 403);

      // 3. Invalid format / window rejected with 400
      const badFmt = await rawRequest(server, '/agent-lb/api/analytics/export?format=xlsx&window=24h', {
        headers: { 'x-api-key': adminKey },
      });
      assert.equal(badFmt.status, 400);
      const badWin = await rawRequest(server, '/agent-lb/api/analytics/export?format=csv&window=90d', {
        headers: { 'x-api-key': adminKey },
      });
      assert.equal(badWin.status, 400);

      // 4. Valid CSV export neutralizes formula payload & sends hardened headers
      const csvRes = await rawRequest(server, '/agent-lb/api/analytics/export?format=csv&window=24h', {
        headers: { 'x-api-key': adminKey },
      });
      assert.equal(csvRes.status, 200);
      assert.equal(csvRes.headers['content-type'], 'text/csv; charset=utf-8');
      assert.equal(csvRes.headers['cache-control'], 'no-store');
      assert.equal(csvRes.headers['x-content-type-options'], 'nosniff');
      assert.match(csvRes.headers['content-disposition'] || '', /^attachment; filename="agent-lb-usage-24h-\d{4}-\d{2}-\d{2}\.csv"$/);
      assert.ok(csvRes.text.includes('"\'=HYPERLINK(""http://evil.example"",""click"")"'), `Expected neutralized CSV formula cell in:\n${csvRes.text}`);
      assert.ok(csvRes.text.includes(',model,claude-sonnet-4-6,'));

      // 5. Valid JSON export for 7d window
      const jsonRes = await rawRequest(server, '/agent-lb/api/analytics/export?format=json&window=7d', {
        headers: { 'x-api-key': adminKey },
      });
      assert.equal(jsonRes.status, 200);
      assert.equal(jsonRes.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(jsonRes.headers['cache-control'], 'no-store');
      assert.equal(jsonRes.json.ok, true);
      assert.equal(jsonRes.json.window, '7d');
      assert.equal(jsonRes.json.breakdown.byModel[0].key, 'claude-sonnet-4-6');
      assert.equal(jsonRes.json.totals.totalTokens, 60_000);
    } finally {
      server.healthChecker?.stop();
      server.alertNotifier?.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
