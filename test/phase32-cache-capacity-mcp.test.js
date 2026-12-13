import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import {
  computeCacheEntryMetrics,
  computePromptCacheAnalytics,
  computeFleetCapacity,
} from '../src/fleet-capacity.js';
import { AnalyticsStore } from '../src/analytics-store.js';
import { ProxyMetrics } from '../src/metrics.js';
import {
  MCP_PROTOCOL_VERSION,
  MCP_READ_ONLY_TOOLS,
  buildSanitizedAccountHealth,
  recommendModelFromCapacity,
  createMcpHandler,
  createRemoteMcpHandler,
  startMcpStdioServer,
} from '../src/mcp-server.js';
import { createProxyServer } from '../src/server.js';
import { AccountManager } from '../src/account-manager.js';

function startServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

function httpRequest(baseUrl, path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const payload = body != null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const reqHeaders = { ...headers };
    if (payload != null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON response
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

// ── OBS-32-01: Prompt-Cache Analytics & Prometheus metrics ───

test('OBS-32-01: computeCacheEntryMetrics calculates hit ratio, USD savings, and breaks', () => {
  const m = computeCacheEntryMetrics({
    requests: 10,
    inputTokens: 100_000,
    cacheReadTokens: 800_000,
    cacheCreationTokens: 100_000,
    cacheBreaks: 2,
  });
  assert.equal(m.cacheHitRatio, 0.8);
  assert.equal(m.cacheHitPct, 80);
  assert.equal(m.cacheBreaks, 2);
  assert.ok(m.grossSavingsUsd > 0);
  assert.ok(m.estimatedSavingsUsd > 0);
  assert.ok(m.estimatedSavingsUsd <= m.grossSavingsUsd);

  const empty = computeCacheEntryMetrics(null);
  assert.equal(empty.cacheHitRatio, 0);
  assert.equal(empty.estimatedSavingsUsd, 0);
  assert.equal(empty.cacheBreaks, 0);
});

test('OBS-32-01: AnalyticsStore tracks byProject, cacheBreaks, and promptCache across export/restore', () => {
  const fixedNow = Date.UTC(2026, 5, 1, 12, 0, 0);
  const store = new AnalyticsStore({ now: () => fixedNow });

  store.recordRequest({
    ts: fixedNow - 60_000,
    account: 'claude-1',
    client: 'workstation-a',
    project: 'agent-lb',
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    status: 200,
    inputTokens: 200_000,
    outputTokens: 50_000,
    cacheReadTokens: 1_800_000,
    cacheCreationTokens: 0,
    failoverCount: 0,
    cacheBreak: false,
  });
  store.recordRequest({
    ts: fixedNow - 30_000,
    account: 'claude-2',
    client: 'workstation-a',
    project: 'agent-lb',
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    status: 200,
    inputTokens: 100_000,
    outputTokens: 20_000,
    cacheReadTokens: 400_000,
    cacheCreationTokens: 50_000,
    failoverCount: 1,
    cacheBreak: true,
  });

  const q = store.query({ range: '24h', now: fixedNow });
  assert.equal(q.totals.cacheBreaks, 1);
  assert.ok(q.byProject['agent-lb']);
  assert.equal(q.byProject['agent-lb'].cacheBreaks, 1);
  assert.equal(q.byProject['agent-lb'].cacheReadTokens, 2_200_000);
  assert.ok(q.promptCache);
  assert.equal(q.promptCache.cacheBreaks, 1);
  assert.ok(q.promptCache.cacheHitRatio > 0.8);
  assert.ok(q.promptCache.estimatedSavingsUsd > 0);
  assert.equal(q.promptCache.byProject.length, 1);
  assert.equal(q.promptCache.byProject[0].name, 'agent-lb');
  assert.equal(q.promptCache.byClient[0].name, 'workstation-a');
  assert.equal(q.promptCache.byAccount.length, 2);

  // Round-trip export/restore preserves byProject, cacheBreaks, and promptCache identically
  const exported = store.exportState(fixedNow);
  const restored = new AnalyticsStore({ now: () => fixedNow });
  restored.restoreState(exported, fixedNow);
  assert.deepEqual(restored.query({ range: '24h', now: fixedNow }), q);

  // Legacy snapshot without byProject/cacheBreaks restores cleanly
  const legacySnapshot = {
    version: 1,
    exportedAt: fixedNow,
    r24h: [
      {
        ts: Math.floor(fixedNow / 300_000) * 300_000,
        requests: 3,
        errors: 0,
        failovers: 2,
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 9000,
        cacheCreationTokens: 0,
        quotaUtilSum: 0,
        quotaUtilSamples: 0,
        quotaUtilMax: null,
        ttftHist: [],
        byAccount: {},
        byClient: {},
        byProvider: {},
        byModel: {},
      },
    ],
    r7d: [],
  };
  const legacyStore = new AnalyticsStore({ now: () => fixedNow });
  legacyStore.restoreState(legacySnapshot, fixedNow);
  const legacyQ = legacyStore.query({ range: '24h', now: fixedNow });
  assert.equal(legacyQ.totals.cacheBreaks, 2);
  assert.equal(legacyQ.promptCache.cacheHitRatio, 0.9);
});

test('OBS-32-01 & OBS-32-02: ProxyMetrics.render exports prompt-cache and fleet capacity metrics', () => {
  const pm = new ProxyMetrics();
  const promptCache = computePromptCacheAnalytics({
    totals: { requests: 5, inputTokens: 100_000, cacheReadTokens: 900_000, cacheCreationTokens: 0, cacheBreaks: 1 },
  });
  const fleetCapacity = computeFleetCapacity({
    accountManager: {
      accounts: [
        { name: 'c1', type: 'oauth', provider: 'claude', quota: { unified5h: 0.2, unified7d: 0.1 } },
      ],
    },
    agyAccounts: [],
    now: 1_700_000_000_000,
  });

  const text = pm.render({ promptCache, fleetCapacity });
  assert.match(text, /agentlb_prompt_cache_hit_ratio 0\.9/);
  assert.match(text, /agentlb_prompt_cache_savings_usd \d+(\.\d+)?/);
  assert.match(text, /agentlb_prompt_cache_breaks_total 1/);
  assert.match(text, /agentlb_fleet_capacity_ratio\{window="5h"\} 0\.8/);
  assert.match(text, /agentlb_fleet_capacity_ratio\{window="24h"\} 0\.9/);
  assert.match(text, /agentlb_fleet_tier_capacity_ratio\{tier="claude",window="5h"\} 0\.8/);
});

// ── OBS-32-02: Fleet Capacity Planner across all 5 tiers ─────

test('OBS-32-02: computeFleetCapacity aggregates Claude, Codex, AGY Ultra, AGY Plus, and BYOK tiers', () => {
  const now = 1_700_000_000_000;
  const accountManager = {
    accounts: [
      {
        name: 'claude-secret@example.com',
        type: 'oauth',
        provider: 'claude',
        accessToken: 'sk-ant-secret-token',
        quota: { unified5h: 0.25, unified7d: 0.4, unified5hReset: now + 3_600_000 },
      },
      {
        name: 'codex-1',
        type: 'oauth',
        provider: 'codex',
        quota: { unified5h: 0.5, unified7d: 0.2, unified5hReset: now + 1_800_000 },
      },
      {
        name: 'openrouter-byok',
        type: 'api-key',
        apiKey: 'sk-or-secret-123',
        upstream: 'https://openrouter.ai/api',
      },
      {
        name: 'disabled-claude',
        type: 'oauth',
        provider: 'claude',
        disabled: true,
      },
    ],
  };

  const agyAccounts = [
    {
      id: 'agy-u1',
      email: 'ultra@example.com',
      enabled: true,
      subscription: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
      diagnostics: {
        routingStatus: 'healthy',
        telemetry: {
          cliQuota: {
            stale: false,
            data: [
              { id: 'gemini-5h', remainingFraction: 0.7, resetAt: now + 900_000 },
              { id: 'gemini-7d', remainingFraction: 0.8 },
            ],
          },
        },
      },
    },
    {
      id: 'agy-p1',
      email: 'plus@example.com',
      enabled: true,
      subscription: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      diagnostics: {
        routingStatus: 'tos_violation',
      },
    },
  ];

  const cap = computeFleetCapacity({ accountManager, agyAccounts, now });
  assert.equal(cap.overall.enabledAccounts, 5);
  assert.equal(cap.overall.healthyAccounts, 4);
  assert.equal(cap.overall.status, 'degraded'); // 1 of 5 AGY Plus is ToS blocked
  assert.equal(cap.overall.nextResetAt, now + 900_000);

  assert.equal(cap.tiers.claude.enabled, 1);
  assert.equal(cap.tiers.claude.remaining5hPct, 75);
  assert.equal(cap.tiers.codex.enabled, 1);
  assert.equal(cap.tiers.codex.remaining5hPct, 50);
  assert.equal(cap.tiers.agy_ultra.enabled, 1);
  assert.equal(cap.tiers.agy_ultra.remaining5hPct, 70);
  assert.equal(cap.tiers.agy_plus.enabled, 1);
  assert.equal(cap.tiers.agy_plus.healthy, 0);
  assert.equal(cap.tiers.agy_plus.remaining5hPct, 0);
  assert.equal(cap.tiers.byok.enabled, 1);
  assert.equal(cap.tiers.byok.remaining5hPct, 100);

  // Zero secrets or PII in serialized capacity payload
  const serialized = JSON.stringify(cap);
  assert.doesNotMatch(serialized, /sk-ant-secret-token/);
  assert.doesNotMatch(serialized, /sk-or-secret-123/);
  assert.doesNotMatch(serialized, /@example\.com/);
});

// ── MCP-32-03: Read-only MCP Protocol, Tools & Stdio ─────────

test('MCP-32-03: MCP handler exposes exactly 4 read-only tools, rejects writes/unknowns, and leaks zero secrets', async () => {
  const now = 1_700_000_000_000;
  const accountManager = {
    accounts: [
      {
        name: 'claude-prod@corp.test',
        type: 'oauth',
        provider: 'claude',
        accessToken: 'sk-ant-super-secret',
        refreshToken: 'rt-super-secret',
        quota: { unified5h: 0.2, unified7d: 0.1 },
      },
      {
        name: 'codex-broken@corp.test',
        type: 'oauth',
        provider: 'codex',
        status: 'auth',
      },
    ],
  };
  const agyAccounts = [
    {
      id: 'agy-1',
      email: 'agy-secret@corp.test',
      enabled: true,
      subscription: { id: 'g1-ultra-tier' },
      diagnostics: { routingStatus: 'tos_violation' },
    },
  ];
  const analyticsStore = new AnalyticsStore({ now: () => now });
  analyticsStore.recordRequest({
    ts: now,
    account: 'claude-prod@corp.test',
    client: 'dev-box',
    project: 'core',
    provider: 'claude',
    status: 200,
    inputTokens: 50_000,
    cacheReadTokens: 450_000,
  });

  const handler = createMcpHandler({
    accountManager,
    getAgyAccounts: () => agyAccounts,
    analyticsStore,
    alertEngine: { evaluate: () => [{ name: 'test_alert', severity: 'warning', firing: true }] },
    getOperationalCounts: () => ({ openCircuitBreakers: 1, drainingAccounts: 0 }),
    version: '2.8.0-test',
    now: () => now,
  });

  // initialize
  const initRes = await handler({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initRes.result.protocolVersion, MCP_PROTOCOL_VERSION);
  assert.equal(initRes.result.serverInfo.name, 'agent-lb');

  // notification returns null
  const notifRes = await handler({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notifRes, null);

  // ping
  const pingRes = await handler({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(pingRes.result, {});

  // tools/list -> exactly 4 strictly read-only tools
  const listRes = await handler({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(listRes.result.tools.length, 4);
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    ['fleet_status', 'quota_summary', 'recommend_model', 'account_health'],
  );
  for (const tool of MCP_READ_ONLY_TOOLS) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }

  // tools/call: fleet_status
  const statusRes = await handler({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'fleet_status', arguments: {} } });
  assert.equal(statusRes.result.isError, false);
  const statusData = statusRes.result.structuredContent;
  assert.equal(statusData.enabledAccounts, 3);
  assert.equal(statusData.healthyAccounts, 1);
  assert.equal(statusData.openCircuitBreakers, 1);
  assert.equal(statusData.firingAlertCount, 1);
  assert.equal(statusData.promptCache.cacheHitRatio, 0.9);

  // tools/call: quota_summary
  const quotaRes = await handler({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'quota_summary', arguments: {} } });
  assert.equal(quotaRes.result.structuredContent.tiers.claude.remaining5hPct, 80);

  // tools/call: recommend_model
  const recRes = await handler({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'recommend_model', arguments: { task: 'coding' } },
  });
  assert.equal(recRes.result.structuredContent.provider, 'claude');
  assert.equal(recRes.result.structuredContent.recommendedModel, 'claude-sonnet-4-5');

  // tools/call: account_health
  const healthRes = await handler({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'account_health', arguments: {} } });
  const healthData = healthRes.result.structuredContent;
  assert.equal(healthData.providers.claude.healthy, 1);
  assert.equal(healthData.providers.codex.authBlocked, 1);
  assert.equal(healthData.providers.agy.tosBlocked, 1);

  // Zero secret or PII leakage across ALL 4 tool responses
  const combined = JSON.stringify([statusRes, quotaRes, recRes, healthRes]);
  assert.doesNotMatch(combined, /sk-ant-super-secret/);
  assert.doesNotMatch(combined, /rt-super-secret/);
  assert.doesNotMatch(combined, /@corp\.test/);

  // Unknown or write tool rejected
  const writeAttempt = await handler({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'delete_account', arguments: { name: 'claude-prod' } },
  });
  assert.equal(writeAttempt.error.code, -32602);
  assert.match(writeAttempt.error.message, /strictly read-only/i);

  // Unknown method rejected
  const badMethod = await handler({ jsonrpc: '2.0', id: 9, method: 'resources/write' });
  assert.equal(badMethod.error.code, -32601);

  // Prototype pollution key rejected
  const protoAttempt = await handler(JSON.parse('{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"__proto__":{"polluted":true}}}'));
  assert.equal(protoAttempt.error.code, -32600);
});

test('MCP-32-03: stdio transport processes newline-delimited JSON-RPC cleanly without stray output', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on('data', (chunk) => lines.push(chunk.toString('utf8')));

  const handler = createMcpHandler({
    accountManager: { accounts: [] },
    getAgyAccounts: () => [],
  });
  const srv = startMcpStdioServer({ input, output, handler });

  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  input.write('not-valid-json\n');
  input.end();

  await srv.done;

  const parsedLines = lines.join('').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(parsedLines.length, 3); // initialize + tools/list + parse error (notification emitted nothing)
  assert.equal(parsedLines[0].id, 1);
  assert.equal(parsedLines[0].result.serverInfo.name, 'agent-lb');
  assert.equal(parsedLines[1].id, 2);
  assert.equal(parsedLines[1].result.tools.length, 4);
  assert.equal(parsedLines[2].error.code, -32700);
});

test('MCP-32-03 & OBS-32-02: HTTP endpoints GET /api/fleet/capacity, /metrics, and POST /api/mcp enforce auth and no-store', async () => {
  const adminKey = 'tc-admin-phase32-secret-key';
  const stationKey = 'tc-station-phase32-secret-key';
  const config = {
    port: 0,
    accounts: [
      {
        name: 'claude-live@internal.test',
        type: 'oauth',
        provider: 'claude',
        accessToken: 'sk-ant-live-secret-xyz',
        quota: { unified5h: 0.3, unified7d: 0.2 },
      },
    ],
    proxy: {
      apiKey: adminKey,
      clientKeys: [{ name: 'workstation-1', key: stationKey }],
    },
    agy: { enabled: false },
  };
  const accountManager = new AccountManager(config.accounts);
  accountManager.accounts[0].quota = {
    unified5h: 0.3,
    unified7d: 0.2,
    unified5hReset: Date.now() + 3_600_000,
    unified7dReset: Date.now() + 7 * 86_400_000,
  };
  const analyticsStore = new AnalyticsStore();
  analyticsStore.recordRequest({
    account: 'claude-live@internal.test',
    client: 'workstation-1',
    project: 'roadmap-v28',
    provider: 'claude',
    status: 200,
    inputTokens: 100_000,
    cacheReadTokens: 900_000,
    cacheBreaks: 1,
  });

  const server = createProxyServer(accountManager, config, { analyticsStore });
  const { baseUrl } = await startServer(server);
  try {
    // 1. Unauthenticated POST /api/mcp rejected with 401
    const unauthMcp = await httpRequest(baseUrl, '/api/mcp', {
      method: 'POST',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.equal(unauthMcp.status, 401);

    // 2. Station key can call POST /api/mcp (read-only) and GET /api/fleet/capacity
    const capRes = await httpRequest(baseUrl, '/api/fleet/capacity', {
      headers: { Authorization: `Bearer ${stationKey}` },
    });
    assert.equal(capRes.status, 200);
    assert.equal(capRes.headers['cache-control'], 'no-store');
    assert.equal(capRes.json.ok, true);
    assert.equal(capRes.json.tiers.claude.remaining5hPct, 70);
    assert.doesNotMatch(capRes.text, /sk-ant-live-secret-xyz/);
    assert.doesNotMatch(capRes.text, /@internal\.test/);

    const mcpList = await httpRequest(baseUrl, '/api/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${stationKey}` },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.equal(mcpList.status, 200);
    assert.equal(mcpList.headers['cache-control'], 'no-store');
    assert.equal(mcpList.json.result.tools.length, 4);

    // 3. Remote MCP client handler works end-to-end against POST /api/mcp
    const remoteHandler = createRemoteMcpHandler({ baseUrl, apiKey: stationKey });
    const remoteStatus = await remoteHandler({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'fleet_status', arguments: {} },
    });
    assert.equal(remoteStatus.id, 42);
    assert.equal(remoteStatus.result.structuredContent.healthyAccounts, 1);
    assert.equal(remoteStatus.result.structuredContent.promptCache.cacheHitRatio, 0.9);
    assert.doesNotMatch(JSON.stringify(remoteStatus), /sk-ant-live-secret-xyz/);
    assert.doesNotMatch(JSON.stringify(remoteStatus), /@internal\.test/);

    // 4. Admin GET /metrics exposes prompt-cache and fleet-capacity Prometheus metrics
    const metricsRes = await httpRequest(baseUrl, '/metrics', {
      headers: { Authorization: `Bearer ${adminKey}` },
    });
    assert.equal(metricsRes.status, 200);
    assert.match(metricsRes.text, /agentlb_prompt_cache_hit_ratio 0\.9/);
    assert.match(metricsRes.text, /agentlb_prompt_cache_breaks_total 1/);
    assert.match(metricsRes.text, /agentlb_fleet_capacity_ratio\{window="5h"\} 0\.7/);

    // 5. Admin GET /api/analytics returns promptCache + byProject
    const analyticsRes = await httpRequest(baseUrl, '/api/analytics?range=24h', {
      headers: { Authorization: `Bearer ${adminKey}` },
    });
    assert.equal(analyticsRes.status, 200);
    assert.equal(analyticsRes.json.promptCache.cacheHitRatio, 0.9);
    assert.equal(analyticsRes.json.promptCache.byProject[0].name, 'roadmap-v28');

    // 6. Station key is still blocked from admin-only endpoints like /api/analytics
    const stationAnalytics = await httpRequest(baseUrl, '/api/analytics?range=24h', {
      headers: { Authorization: `Bearer ${stationKey}` },
    });
    assert.equal(stationAnalytics.status, 403);
  } finally {
    await closeServer(server);
  }
});

test('MCP-32-03: buildSanitizedAccountHealth and recommendModelFromCapacity handle exhausted fleet gracefully', () => {
  const health = buildSanitizedAccountHealth({ accountManager: { accounts: [] }, agyAccounts: [] });
  assert.equal(health.providers.claude.enabled, 0);
  assert.deepEqual(health.issues, []);

  const emptyCap = computeFleetCapacity({ accountManager: { accounts: [] }, agyAccounts: [] });
  const rec = recommendModelFromCapacity(emptyCap, { task: 'reasoning', preferProvider: 'claude' });
  assert.equal(rec.recommendedModel, null);
  assert.equal(rec.provider, null);
  assert.match(rec.rationale, /No healthy provider tier/i);
});

test('Phase 32 review regressions: unifiedStatus rejected, AGY weekly resetAt/stale, BYOK fallback penalty, and JSON-RPC notifications', async () => {
  const now = 1_700_000_000_000;
  const accountManager = {
    accounts: [
      {
        name: 'claude-rejected',
        type: 'oauth',
        provider: 'claude',
        quota: { unifiedStatus: 'rejected', unified5h: 0.2, unified7d: 0.2 },
      },
      {
        name: 'claude-ok',
        type: 'oauth',
        provider: 'claude',
        quota: { unified5h: 0.25, unified7d: 0.2 },
      },
      {
        name: 'byok-fallback',
        type: 'api-key',
        apiKey: 'sk-byok-secret',
        upstream: 'https://openrouter.ai/api',
      },
    ],
  };
  const agyAccounts = [
    {
      id: 'agy-1',
      enabled: true,
      subscription: { id: 'g1-ultra-tier' },
      diagnostics: {
        routingStatus: 'healthy',
        telemetry: {
          quotaSummary: {
            stale: false,
            data: [
              // Stale bucket must be ignored
              { id: 'stale-5h', remainingFraction: 0.0, stale: true },
              // Weekly bucket identified by resetAt > 6h without '7d' in id
              { id: 'gemini-3-pro', groupName: 'Gemini', remainingFraction: 0.4, resetAt: now + 48 * 3_600_000 },
              // 5h bucket
              { id: 'gemini-3-flash', groupName: 'Gemini 5h', remainingFraction: 0.9, resetAt: now + 2 * 3_600_000 },
            ],
          },
        },
      },
    },
  ];

  const cap = computeFleetCapacity({ accountManager, agyAccounts, now });
  assert.equal(cap.tiers.claude.enabled, 2);
  assert.equal(cap.tiers.claude.healthy, 1); // rejected account excluded from healthy
  assert.equal(cap.tiers.agy_ultra.remaining5hPct, 90); // stale 0.0 ignored; weekly 0.4 not counted as 5h
  assert.equal(cap.tiers.agy_ultra.remaining24hPct, 40); // bounded by weekly 0.4

  const health = buildSanitizedAccountHealth({ accountManager, agyAccounts, now });
  assert.equal(health.providers.claude.quotaExhausted, 1);
  assert.equal(health.providers.claude.healthy, 1);

  // Healthy Claude/AGY outranks BYOK fallback unless preferProvider === 'byok'
  const recCoding = recommendModelFromCapacity(cap, { task: 'coding' });
  assert.notEqual(recCoding.provider, 'byok');
  const recByok = recommendModelFromCapacity(cap, { task: 'coding', preferProvider: 'byok' });
  assert.equal(recByok.provider, 'byok');

  // JSON-RPC 2.0 notification (no id) returns null for ping/tools/list
  const handler = createMcpHandler({ accountManager, getAgyAccounts: () => agyAccounts, now: () => now });
  assert.equal(await handler({ jsonrpc: '2.0', method: 'ping' }), null);
  assert.equal(await handler({ jsonrpc: '2.0', method: 'tools/list' }), null);
});
