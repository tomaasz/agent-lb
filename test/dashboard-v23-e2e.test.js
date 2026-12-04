import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { AccountManager } from "../src/account-manager.js";
import { AnalyticsStore } from "../src/analytics-store.js";
import { RequestInspector } from "../src/request-inspector.js";
import { createProxyServer } from "../src/server.js";
import { findChromeBinary, launchBrowser } from "./support/cdp-browser.js";

const MASTER_KEY = "e2e-master-secret";
const STATION_KEY = "e2e-station-secret";
const SMTP_SECRET = "e2e-smtp-secret-value-123";
const WEBHOOK_SECRET = "e2e-webhook-secret-value-456";
const LEGACY_STORAGE_KEYS = [
  "agentlb-dashboard-key",
  "agentlb_api_key",
  "agent_lb_api_key",
  "agentlb_cached_keys",
];

function resolveChromeOrSkip(t) {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    if (process.env.REQUIRE_BROWSER_TESTS === "1") {
      assert.fail("REQUIRE_BROWSER_TESTS=1 set but no Chromium/Chrome binary was found");
    }
    t.skip("No Chromium/Chrome binary available on host");
    return null;
  }
  return chromeBin;
}

function assertProcessGone(pid) {
  assert.throws(
    () => process.kill(pid, 0),
    (err) => err && err.code === "ESRCH",
    `Expected Chromium PID ${pid} to have exited (ESRCH)`,
  );
}

function assertNoLocalStorageSecrets(rawStorage, contextLabel) {
  const serialized = String(rawStorage || "{}");
  for (const secret of [MASTER_KEY, STATION_KEY, SMTP_SECRET, WEBHOOK_SECRET]) {
    assert.equal(
      serialized.includes(secret),
      false,
      `${contextLabel}: localStorage must not contain secret`,
    );
  }
  for (const legacyKey of LEGACY_STORAGE_KEYS) {
    assert.equal(
      serialized.includes(legacyKey),
      false,
      `${contextLabel}: localStorage must not contain legacy key ${legacyKey}`,
    );
  }
}

async function assertCleanBrowserSecurityState(page, contextLabel) {
  const cspViolations = await page.getCspViolations();
  assert.equal(
    cspViolations.length,
    0,
    `${contextLabel}: expected 0 CSP violations, got: ${JSON.stringify(cspViolations)}`,
  );

  const pageErrors = page.getPageErrors();
  assert.equal(
    pageErrors.length,
    0,
    `${contextLabel}: expected 0 uncaught page errors, got: ${JSON.stringify(pageErrors)}`,
  );

  const consoleErrors = page.getConsoleErrors();
  assert.equal(
    consoleErrors.length,
    0,
    `${contextLabel}: expected 0 console errors, got: ${JSON.stringify(consoleErrors)}`,
  );
}

async function loginViaApiKey(page) {
  await page.waitFor("getComputedStyle(document.getElementById('keybox')).display === 'block'");
  const apiKeyVisible = await page.evaluate(
    "getComputedStyle(document.getElementById('apiKeyView')).display === 'block'",
  );
  if (!apiKeyVisible) {
    await page.click("#linkToggleApiKey");
    await page.waitFor("getComputedStyle(document.getElementById('apiKeyView')).display === 'block'");
  }
  await page.fill("#key", MASTER_KEY);
  await page.click("#goKey");
  await page.waitFor(
    "getComputedStyle(document.getElementById('app')).display !== 'none' && getComputedStyle(document.getElementById('keybox')).display === 'none'",
  );
}

async function startE2eHarness(t, chromeBin) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agentlb-v23-e2e-"));
  const configPath = path.join(tmpDir, "config.json");
  const prevConfigEnv = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = configPath;

  const now = Date.now();
  const initialConfig = {
    accounts: [
      {
        id: "acct-claude-main",
        name: "claude-main",
        provider: "anthropic",
        type: "api",
        apiKey: "sk-ant-e2e-main-dummy-key",
        priority: 1,
      },
      {
        id: "acct-codex-backup",
        name: "codex-backup",
        provider: "codex",
        type: "api",
        apiKey: "sk-proj-e2e-backup-dummy-key",
        priority: 2,
      },
    ],
    autoHealthCheck: { enabled: false },
    routes: [],
    blockedModels: [],
    routing: {
      autoDrainMargin: 0.05,
      latencyWeight: 0.4,
    },
    proxy: {
      apiKey: MASTER_KEY,
      trustLoopback: false,
      clientKeys: [
        {
          name: "e2e-station",
          key: STATION_KEY,
          role: "client",
        },
      ],
    },
    alerts: {
      enabled: true,
      cooldownSeconds: 300,
      evalIntervalSeconds: 30,
      thresholds: {
        poolQuota: 0.9,
        ttftSpikeMs: 15000,
        ttftMinSamples: 3,
        eventLoopLagMs: 500,
        agyQueueSaturation: 0.75,
        oauthExpiryWarnSeconds: 3600,
        clientKeyExpiryWarnSeconds: 604800,
      },
      smtp: {
        enabled: true,
        useWebAuthSmtp: false,
        to: ["ops@example.com"],
        host: "smtp.example.com",
        port: 587,
        tls: "starttls",
        from: "agentlb@example.com",
        user: "alert-user",
        pass: SMTP_SECRET,
      },
      webhooks: [
        {
          id: "ops-hook",
          name: "Ops Webhook",
          enabled: true,
          url: "https://hooks.example.com/agentlb",
          minSeverity: "warning",
          timeoutMs: 5000,
          secret: WEBHOOK_SECRET,
        },
      ],
    },
  };

  await fsp.writeFile(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const accountManager = new AccountManager(
    initialConfig.accounts.map((a) => ({ ...a })),
    0.98,
  );

  // Seed usage (byClient, bySession, recent), quota, and latency telemetry.
  // Set codex-backup quota >= 0.90 so AlertEngine fires `pool_quota_high` organically
  // while claude-main remains completely healthy for routing dry-run trace.
  const claudeMain = accountManager.accounts.find((a) => a.name === "claude-main");
  const codexBackup = accountManager.accounts.find((a) => a.name === "codex-backup");

  claudeMain.quota = {
    unified5h: 0.22,
    unified5hReset: now + 3 * 3600_000,
    unified7d: 0.18,
    unified7dReset: now + 4 * 24 * 3600_000,
    updatedAt: now,
  };
  codexBackup.quota = {
    unified5h: 0.95,
    unified5hReset: now + 2 * 3600_000,
    unified7d: 0.94,
    unified7dReset: now + 3 * 24 * 3600_000,
    updatedAt: now,
  };

  accountManager.updateUsage(0, 1800, 650);
  accountManager.recordTokenUsage(
    0,
    "sess-e2e-001",
    "claude-sonnet-4-5",
    {
      input_tokens: 1800,
      output_tokens: 650,
      cache_read_input_tokens: 4200,
      cache_creation_input_tokens: 300,
    },
    {
      client: "e2e-station",
      sessionTitle: "Refactor routing engine",
      project: "agent-lb",
    },
  );
  accountManager.updateUsage(1, 900, 400);
  accountManager.recordTokenUsage(
    1,
    "sess-e2e-002",
    "gpt-5.3-codex",
    {
      input_tokens: 900,
      output_tokens: 400,
    },
    {
      client: "e2e-station",
      sessionTitle: "Codex fallback test",
      project: "agent-lb",
    },
  );

  // Seed AnalyticsStore with non-zero 24h and 7d samples across accounts and client keys.
  const analyticsStore = new AnalyticsStore();
  for (let i = 1; i <= 8; i += 1) {
    const ts24 = now - i * 15 * 60_000;
    analyticsStore.recordRequest({
      ts: ts24,
      account: "claude-main",
      client: "e2e-station",
      provider: "anthropic",
      status: i === 3 ? 429 : 200,
      failoverCount: i === 3 ? 1 : 0,
      ttftMs: 280 + i * 35,
      inputTokens: 1200 * i,
      outputTokens: 450 * i,
      cacheReadTokens: 2500 * i,
      cacheCreationTokens: 200,
    });
    analyticsStore.recordQuota({
      ts: ts24,
      account: "claude-main",
      utilization: 0.15 + i * 0.03,
    });
    analyticsStore.recordRequest({
      ts: ts24,
      account: "codex-backup",
      client: "ci-runner",
      provider: "codex",
      status: 200,
      failoverCount: 0,
      ttftMs: 420 + i * 40,
      inputTokens: 800 * i,
      outputTokens: 300 * i,
    });
    analyticsStore.recordQuota({
      ts: ts24,
      account: "codex-backup",
      utilization: 0.72 + i * 0.025,
    });
  }
  for (let d = 1; d <= 5; d += 1) {
    const ts7d = now - d * 24 * 3600_000;
    analyticsStore.recordRequest({
      ts: ts7d,
      account: "claude-main",
      client: "e2e-station",
      provider: "anthropic",
      status: 200,
      ttftMs: 310 + d * 25,
      inputTokens: 14000,
      outputTokens: 4200,
      cacheReadTokens: 22000,
    });
    analyticsStore.recordQuota({
      ts: ts7d,
      account: "claude-main",
      utilization: 0.35 + d * 0.05,
    });
  }

  const requestInspector = new RequestInspector({ heartbeatMs: 10_000 });

  // One AGY account with all 5 model sections populated + no recent event so "Niezweryfikowane" renders
  const agyAccount = {
    id: "agy-e2e-1",
    email: "e2e@example.com",
    name: "AGY E2E",
    enabled: true,
    modelCatalog: {
      available: true,
      stale: false,
      models: [
        "gemini-3.8-flash-high",
        "gemini-4-argon-medium",
        "gemini-4-carbon-low",
      ],
    },
    diagnostics: {
      status: "available",
      checkedAt: now,
      telemetry: {
        plan: {
          observedAt: now,
          stale: false,
          data: { label: "Google AI Pro", tierId: "pro" },
        },
        models: {
          observedAt: now,
          stale: false,
          data: [
            {
              id: "gemini-3.8-flash-high",
              displayName: "Gemini 3.8 Flash High",
              remainingFraction: 0.88,
              resetAt: now + 3 * 3600_000,
            },
            {
              id: "gemini-4-argon-medium",
              displayName: "Gemini 4 Argon Medium",
              remainingFraction: 0.76,
              resetAt: now + 3 * 3600_000,
            },
            {
              id: "gemini-4-carbon-low",
              displayName: "Gemini 4 Carbon Low",
              remainingFraction: 0.64,
              resetAt: now + 3 * 3600_000,
            },
            {
              id: "claude-sonnet-4-5-high",
              displayName: "Claude Sonnet 4.5",
              remainingFraction: 0.91,
              resetAt: now + 4 * 3600_000,
            },
            {
              id: "claude-opus-4-6-high",
              displayName: "Claude Opus 4.6",
              remainingFraction: 0.82,
              resetAt: now + 4 * 3600_000,
            },
          ],
        },
        quotaSummary: {
          observedAt: now,
          stale: false,
          data: [
            {
              id: "gemini-weekly",
              groupName: "Gemini",
              displayName: "Weekly Limit Remaining",
              remainingFraction: 0.84,
              resetAt: now + 5 * 24 * 3600_000,
            },
          ],
        },
      },
    },
  };

  const agyStore = {
    data: { pinned: null, events: [] },
    catalogAccounts: () => [agyAccount],
    flush: () => {},
    list: () => [agyAccount],
    snapshot: (id) => (id === agyAccount.id ? { ...agyAccount } : null),
    history: () => ({ batches: [] }),
    events: () => [],
    models: () => [],
  };

  const agyPool = {
    busy: () => 0,
    snapshot: () => [],
    ensureHome: () => tmpDir,
    stopAll() {},
  };

  const agyModels = {
    async list() {
      return [
        { id: "gemini-3.8-flash-high", name: "Flash 3.8" },
        { id: "gemini-4-argon-medium", name: "Argon" },
        { id: "gemini-4-carbon-low", name: "Carbon" },
      ];
    },
    accountCatalogs: () =>
      new Map([
        [
          agyAccount.id,
          {
            available: true,
            stale: false,
            models: [
              "gemini-3.8-flash-high",
              "gemini-4-argon-medium",
              "gemini-4-carbon-low",
            ],
          },
        ],
      ]),
  };

  const agyChecks = {
    calls: 0,
    async run() {
      this.calls += 1;
      return { busy: false, checked: 1, discarded: 0, failed: 0 };
    },
  };

  const alertDeliveries = { mail: [], webhook: [] };
  const probeCalls = [];

  const server = createProxyServer(accountManager, initialConfig, {
    agyStore,
    agyPool,
    agyModels,
    agyChecks,
    requestInspector,
    analyticsStore,
    allowLoopbackAlertWebhooks: true,
    probeAccount: async (acct) => {
      probeCalls.push(acct.name);
      return { ok: true, mocked: true };
    },
    sendAlertMail: async (smtp, mail) => {
      alertDeliveries.mail.push({ smtp, mail });
      return { ok: true };
    },
    sendAlertWebhook: async (url, payload, opts) => {
      alertDeliveries.webhook.push({ url, payload, opts });
      return { ok: true, status: 200 };
    },
  });

  const serverCounters = {
    compactStatusRequests: 0,
    status304Responses: 0,
    routingConfigGets: 0,
    routingRulesPosts: 0,
    keyPolicyPosts: 0,
    routeTracePosts: 0,
    alertsConfigPosts: 0,
    alertsTestPosts: 0,
    bulkPosts: [],
  };

  server.on("request", (req, res) => {
    const reqUrl = String(req.url || "");
    const method = req.method || "GET";
    res.on("finish", () => {
      if (method === "GET" && reqUrl.includes("/agent-lb/status") && reqUrl.includes("compact=1")) {
        serverCounters.compactStatusRequests += 1;
        if (req.headers["if-none-match"] && res.statusCode === 304) {
          serverCounters.status304Responses += 1;
        }
      } else if (method === "GET" && reqUrl.includes("/api/routing") && !reqUrl.includes("/trace")) {
        serverCounters.routingConfigGets += 1;
      } else if (method === "POST" && reqUrl.includes("/api/routing/rules")) {
        serverCounters.routingRulesPosts += 1;
      } else if (method === "POST" && reqUrl.includes("/api/keys/policy")) {
        serverCounters.keyPolicyPosts += 1;
      } else if (method === "POST" && reqUrl.includes("/api/routing/trace")) {
        serverCounters.routeTracePosts += 1;
      } else if (method === "POST" && reqUrl.includes("/api/alerts/config")) {
        serverCounters.alertsConfigPosts += 1;
      } else if (method === "POST" && reqUrl.includes("/api/alerts/test")) {
        serverCounters.alertsTestPosts += 1;
      } else if (method === "POST" && reqUrl.includes("/api/accounts/bulk")) {
        serverCounters.bulkPosts.push({ statusCode: res.statusCode });
      }
    });
  });

  let browser = null;
  let serverListening = false;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    requestInspector.closeAll();
    const browserToClose = browser;
    browser = null;
    if (browserToClose) {
      await browserToClose.close();
    }
    if (serverListening) {
      serverListening = false;
      await new Promise((resolve) => server.close(resolve));
    }
    if (prevConfigEnv === undefined) {
      delete process.env.AGENT_LB_CONFIG;
    } else {
      process.env.AGENT_LB_CONFIG = prevConfigEnv;
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  };

  t.after(cleanup);

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        serverListening = true;
        resolve();
      });
    });

    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    browser = await launchBrowser({ chromeBin });
    const page = await browser.openPage();

    return {
      base,
      configPath,
      page,
      accountManager,
      requestInspector,
      analyticsStore,
      agyChecks,
      alertDeliveries,
      probeCalls,
      serverCounters,
      closeBrowser: async () => {
        const b = browser;
        browser = null;
        if (!b) return null;
        const meta = { pid: b.pid, userDataDir: b.userDataDir };
        await b.close();
        return meta;
      },
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

test("dashboard-v23-e2e: all 5 Phase 9 (DASH-05..DASH-09) real headless Chromium flows pass cleanly", async (t) => {
  const chromeBin = resolveChromeOrSkip(t);
  if (!chromeBin) return;

  const harness = await startE2eHarness(t, chromeBin);
  const {
    base,
    configPath,
    page,
    accountManager,
    requestInspector,
    agyChecks,
    alertDeliveries,
    probeCalls,
    serverCounters,
  } = harness;

  await t.test("Flow 1 (DASH-09): logged-out gate, compact ETag/304 polling, Account Usage lazy hydration & PL/EN toggle", async () => {
    await page.goto(`${base}/dashboard`);
    await page.waitFor(
      "getComputedStyle(document.getElementById('keybox')).display === 'block' && getComputedStyle(document.getElementById('app')).display === 'none'",
    );

    await new Promise((r) => setTimeout(r, 500));

    const loggedOutReqs = page.getRequests();
    for (const forbidden of [
      "/api/inspector/stream",
      "/api/analytics",
      "/api/alerts",
      "/api/agy/accounts",
    ]) {
      const hits = loggedOutReqs.filter((r) => r.url.includes(forbidden));
      assert.equal(
        hits.length,
        0,
        `Logged-out load must issue 0 requests to ${forbidden}, got: ${JSON.stringify(hits)}`,
      );
    }

    await assertCleanBrowserSecurityState(page, "Flow 1 (logged-out)");

    // Log in via HttpOnly cookie API-key login
    page.clearRequests();
    await loginViaApiKey(page);
    await page.waitFor("Boolean(document.querySelector('#listClaude .card'))");
    await page.waitFor("Boolean(document.querySelector('#listAgy .agy-card'))");

    assert.ok(
      serverCounters.compactStatusRequests >= 1,
      `Expected >= 1 compact status request, got ${serverCounters.compactStatusRequests}`,
    );

    // Wait for automatic 5s poll cycle to issue If-None-Match and receive HTTP 304
    const etagDeadline = Date.now() + 8000;
    while (serverCounters.status304Responses < 1 && Date.now() < etagDeadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(
      serverCounters.status304Responses >= 1,
      `Expected >= 1 HTTP 304 compact status poll with If-None-Match, got ${serverCounters.status304Responses}`,
    );

    // Open Account Usage modal on claude-main and verify lazy GET /agent-lb/api/accounts/usage hydration
    page.clearRequests();
    await page.evaluate(`(() => {
      const card = document.querySelector('#listClaude .card[data-account-name="claude-main"]');
      if (!card) throw new Error('claude-main card not found');
      const btn = card.querySelector('.card-meta button');
      if (!btn) throw new Error('usage button not found on claude-main');
      btn.click();
    })()`);

    await page.waitFor("getComputedStyle(document.getElementById('modalAccountUsage')).display === 'flex'");
    await page.waitFor("Boolean(document.querySelector('#tblUsageSessions')?.textContent?.includes('Refactor routing engine'))");
    await page.waitFor("Boolean(document.querySelector('#tblUsageRecent')?.textContent?.includes('claude-sonnet-4-5'))");

    const usageReqs = page.getRequests().filter((r) => r.url.includes("/agent-lb/api/accounts/usage"));
    assert.ok(usageReqs.length >= 1, "Expected lazy GET /agent-lb/api/accounts/usage when opening usage modal");

    await page.click("#btnCloseAccountUsage");
    await page.waitFor("getComputedStyle(document.getElementById('modalAccountUsage')).display === 'none'");

    // Toggle PL <-> EN and verify all 4 new tab labels translate cleanly
    const plTabLabels = await page.evaluate(`(() => ({
      inspector: document.querySelector('#tabBtnInspector [data-i18n="tabInspectorTitle"]')?.textContent || '',
      analytics: document.querySelector('#tabBtnAnalytics [data-i18n="tabAnalyticsTitle"]')?.textContent || '',
      routing: document.querySelector('#tabBtnRouting [data-i18n="tabRoutingTitle"]')?.textContent || '',
      alerts: document.querySelector('#tabBtnAlerts [data-i18n="tabAlertsTitle"]')?.textContent || '',
    }))()`);
    assert.equal(plTabLabels.inspector, "Inspektor");
    assert.equal(plTabLabels.analytics, "Analityka");
    assert.equal(plTabLabels.routing, "Routing");
    assert.equal(plTabLabels.alerts, "Alerty");

    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");
    const enTabLabels = await page.evaluate(`(() => ({
      inspector: document.querySelector('#tabBtnInspector [data-i18n="tabInspectorTitle"]')?.textContent || '',
      analytics: document.querySelector('#tabBtnAnalytics [data-i18n="tabAnalyticsTitle"]')?.textContent || '',
      routing: document.querySelector('#tabBtnRouting [data-i18n="tabRoutingTitle"]')?.textContent || '',
      alerts: document.querySelector('#tabBtnAlerts [data-i18n="tabAlertsTitle"]')?.textContent || '',
      inspectorH3: document.querySelector('#tabInspector h3')?.textContent || '',
      analyticsH3: document.querySelector('#tabAnalytics h3')?.textContent || '',
      routingH3: document.querySelector('#tabRouting h3')?.textContent || '',
      alertsH3: document.querySelector('#tabAlerts h3')?.textContent || '',
    }))()`);
    assert.equal(enTabLabels.inspector, "Inspector");
    assert.equal(enTabLabels.analytics, "Analytics");
    assert.equal(enTabLabels.routing, "Routing");
    assert.equal(enTabLabels.alerts, "Alerts");
    assert.ok(enTabLabels.inspectorH3 && !enTabLabels.inspectorH3.includes("inspectorHeading"));
    assert.ok(enTabLabels.analyticsH3 && !enTabLabels.analyticsH3.includes("analyticsHeading"));
    assert.ok(enTabLabels.routingH3 && !enTabLabels.routingH3.includes("routingEditorHeading"));
    assert.ok(enTabLabels.alertsH3 && !enTabLabels.alertsH3.includes("alertsHeading"));

    // Toggle back to PL
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");

    const storageAfterFlow1 = await page.evaluate("JSON.stringify(localStorage)");
    assertNoLocalStorageSecrets(storageAfterFlow1, "Flow 1");
    await assertCleanBrowserSecurityState(page, "Flow 1");
  });

  await t.test("Flow 2 (DASH-05): Live Request/Failover Inspector SSE, XSS-safe detail drawer, filters, pause/resume/clear, tab-leave & logout teardown", async () => {
    await page.click("#tabBtnInspector");
    await page.waitFor("!document.getElementById('tabInspector').classList.contains('is-hidden')");
    await page.waitFor("document.getElementById('inspectorConnBadge')?.classList.contains('active')");

    const subDeadline = Date.now() + 5000;
    while (requestInspector.stats().subscribers < 1 && Date.now() < subDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(requestInspector.stats().subscribers >= 1, "Inspector SSE subscriber must connect when tab is active");

    // Emit live normal + failover records including XSS payload in failoverReason
    const xssPayload = "<img src=x onerror=alert(1)>";
    requestInspector.record({
      reqId: "req-normal-1",
      method: "POST",
      path: "/v1/messages",
      client: "e2e-station",
      sessionIdPrefix: "sess-e2e",
      provider: "anthropic",
      requestedModel: "claude-sonnet-4-5",
      finalModel: "claude-sonnet-4-5",
      account: "claude-main",
      status: 200,
      ttftMs: 240,
      durationMs: 1120,
      inputTokens: 500,
      outputTokens: 250,
    });
    const failoverRec = requestInspector.record({
      reqId: "req-failover-2",
      method: "POST",
      path: "/v1/messages",
      client: "e2e-station",
      sessionIdPrefix: "sess-e2e",
      provider: "codex",
      requestedModel: "claude-sonnet-4-5",
      finalModel: "gpt-5.3-codex",
      account: "codex-backup",
      status: 200,
      ttftMs: 510,
      durationMs: 1890,
      inputTokens: 600,
      outputTokens: 320,
      failoverCount: 1,
      failoverReason: xssPayload,
      attempts: [
        { account: "claude-main", provider: "anthropic", status: 429, reason: xssPayload, durationMs: 120 },
        { account: "codex-backup", provider: "codex", status: 200, reason: null, durationMs: 1770 },
      ],
    });

    await page.waitFor("document.querySelectorAll('#inspectorTableBody tr').length >= 2");

    // Click failover row and verify sanitized textContent rendering with 0 injected <img> nodes
    await page.click(`#inspectorTableBody tr[data-record-id="${failoverRec.id}"]`);
    await page.waitFor("!document.getElementById('inspectorDetailPanel').classList.contains('is-hidden')");

    const detailAudit = await page.evaluate(`(() => {
      const body = document.getElementById('inspectorDetailBody');
      const table = document.getElementById('inspectorTableBody');
      return {
        detailText: body ? body.textContent : '',
        injectedImgsInDetail: body ? body.querySelectorAll('img').length : -1,
        injectedImgsInTable: table ? table.querySelectorAll('img').length : -1,
      };
    })()`);
    assert.ok(detailAudit.detailText.includes(xssPayload), "XSS payload must render verbatim as safe textContent");
    assert.ok(detailAudit.detailText.includes("claude-main") && detailAudit.detailText.includes("codex-backup"));
    assert.equal(detailAudit.injectedImgsInDetail, 0, "Zero <img> elements may be injected into #inspectorDetailBody");
    assert.equal(detailAudit.injectedImgsInTable, 0, "Zero <img> elements may be injected into #inspectorTableBody");

    // Test Failover-only filter
    await page.click("#inspFilterFailoverOnly");
    await page.waitFor("document.querySelectorAll('#inspectorTableBody tr').length === 1");
    await page.click("#inspFilterFailoverOnly");
    await page.waitFor("document.querySelectorAll('#inspectorTableBody tr').length === 2");

    // Test Pause -> emit event -> stays queued -> Resume -> renders
    await page.click("#btnInspPause");
    await page.waitFor("document.getElementById('inspectorConnBadge')?.classList.contains('throttled')");
    requestInspector.record({
      reqId: "req-paused-3",
      method: "POST",
      path: "/v1/messages",
      client: "e2e-station",
      provider: "anthropic",
      requestedModel: "claude-haiku-4-5",
      finalModel: "claude-haiku-4-5",
      account: "claude-main",
      status: 200,
      ttftMs: 150,
      durationMs: 400,
    });
    await page.waitFor("(document.getElementById('inspectorConnBadge')?.textContent || '').includes('+1')");
    assert.equal(
      await page.evaluate("document.querySelectorAll('#inspectorTableBody tr').length"),
      2,
      "Paused stream must buffer incoming events without mutating table rows",
    );
    await page.click("#btnInspPause");
    await page.waitFor("document.querySelectorAll('#inspectorTableBody tr').length === 3");

    // Test Clear button
    await page.click("#btnInspClear");
    await page.waitFor("document.querySelectorAll('#inspectorTableBody tr').length === 0");
    assert.equal(
      await page.evaluate("document.getElementById('inspectorDetailBody')?.textContent || ''"),
      "",
    );

    // Switch away to Accounts tab -> EventSource must close immediately (subscribers === 0)
    await page.click("#tabBtnAccounts");
    await page.waitFor("document.getElementById('tabInspector').classList.contains('is-hidden')");
    const leaveDeadline = Date.now() + 5000;
    while (requestInspector.stats().subscribers > 0 && Date.now() < leaveDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(
      requestInspector.stats().subscribers,
      0,
      "Leaving Inspector tab must immediately close EventSource (subscribers === 0)",
    );

    // Return to Inspector, wait for reconnect, then Logout -> verify complete teardown
    await page.click("#tabBtnInspector");
    await page.waitFor("document.getElementById('inspectorConnBadge')?.classList.contains('active')");
    const reconnectDeadline = Date.now() + 5000;
    while (requestInspector.stats().subscribers < 1 && Date.now() < reconnectDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(requestInspector.stats().subscribers >= 1, "Inspector SSE must reconnect on returning to tab");

    page.clearRequests();
    await page.click("#btnLogout");
    await page.waitFor(
      "getComputedStyle(document.getElementById('keybox')).display === 'block' && getComputedStyle(document.getElementById('app')).display === 'none'",
    );

    const logoutSubDeadline = Date.now() + 5000;
    while (requestInspector.stats().subscribers > 0 && Date.now() < logoutSubDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(requestInspector.stats().subscribers, 0, "Logout must close Inspector SSE stream");

    const postLogoutInspector = await page.evaluate(`(() => ({
      tableBody: document.getElementById('inspectorTableBody')?.textContent || '',
      detailBody: document.getElementById('inspectorDetailBody')?.textContent || '',
      localStorage: JSON.stringify(localStorage),
    }))()`);
    assert.equal(postLogoutInspector.tableBody, "", "#inspectorTableBody must be wiped on Logout");
    assert.equal(postLogoutInspector.detailBody, "", "#inspectorDetailBody must be wiped on Logout");
    assertNoLocalStorageSecrets(postLogoutInspector.localStorage, "Flow 2 (post-logout)");

    await new Promise((r) => setTimeout(r, 600));
    const leakedAfterLogout = page
      .getRequests()
      .filter((r) => r.url.includes("/api/inspector/stream") || r.url.includes("/agent-lb/status"));
    assert.equal(
      leakedAfterLogout.length,
      0,
      `Expected 0 post-logout inspector/status requests, got: ${JSON.stringify(leakedAfterLogout)}`,
    );

    await assertCleanBrowserSecurityState(page, "Flow 2");
  });

  await t.test("Flow 3 (DASH-06): 24h / 7d inline-SVG charts, account filter, and dark/light theme switching", async () => {
    await loginViaApiKey(page);
    await page.click("#tabBtnAnalytics");
    await page.waitFor("!document.getElementById('tabAnalytics').classList.contains('is-hidden')");
    await page.waitFor(
      "Boolean(document.querySelector('#analyticsChartUsage svg') && document.querySelector('#analyticsChartQuota svg') && document.querySelector('#analyticsChartLatency svg'))",
    );

    const charts24h = await page.evaluate(`(() => {
      const check = (id) => {
        const svg = document.querySelector('#' + id + ' svg');
        return {
          hasSvg: Boolean(svg),
          shapes: svg ? svg.querySelectorAll('path, polyline, rect').length : 0,
          texts: svg ? svg.querySelectorAll('text').length : 0,
        };
      };
      return {
        usage: check('analyticsChartUsage'),
        quota: check('analyticsChartQuota'),
        latency: check('analyticsChartLatency'),
        acctRows: document.querySelectorAll('#analyticsBreakdownAccounts tbody tr').length,
        clientRows: document.querySelectorAll('#analyticsBreakdownClients tbody tr').length,
      };
    })()`);

    assert.ok(charts24h.usage.hasSvg && charts24h.usage.shapes > 0 && charts24h.usage.texts > 0);
    assert.ok(charts24h.quota.hasSvg && charts24h.quota.shapes > 0 && charts24h.quota.texts > 0);
    assert.ok(charts24h.latency.hasSvg && charts24h.latency.shapes > 0 && charts24h.latency.texts > 0);
    assert.ok(charts24h.acctRows >= 2, `Expected >= 2 account breakdown rows, got ${charts24h.acctRows}`);
    assert.ok(charts24h.clientRows >= 2, `Expected >= 2 client breakdown rows, got ${charts24h.clientRows}`);

    // Switch 24h -> 7d and filter by account
    page.clearRequests();
    await page.click("#btnAnalytics7d");
    await page.waitFor("document.getElementById('btnAnalytics7d')?.classList.contains('active')");
    await page.waitFor(
      "Boolean(document.querySelector('#analyticsChartUsage svg') && document.querySelector('#analyticsChartLatency svg'))",
    );

    await page.evaluate(`(() => {
      const sel = document.getElementById('selAnalyticsAccount');
      sel.value = 'claude-main';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 300));

    const analyticsReqs = page.getRequests().filter((r) => r.url.includes("/agent-lb/api/analytics"));
    assert.ok(
      analyticsReqs.some((r) => r.url.includes("range=7d")),
      `Expected GET /agent-lb/api/analytics?range=7d, got: ${JSON.stringify(analyticsReqs)}`,
    );
    assert.ok(
      analyticsReqs.some((r) => r.url.includes("account=claude-main")),
      `Expected account=claude-main filter request, got: ${JSON.stringify(analyticsReqs)}`,
    );

    // Toggle dark <-> light theme and verify computed SVG colors update cleanly
    const themeBefore = await page.evaluate(`(() => {
      const line = document.querySelector('#analyticsChartUsage svg .chart-line-primary');
      const axis = document.querySelector('#analyticsChartUsage svg .chart-axis-text');
      return {
        theme: document.documentElement.getAttribute('data-theme'),
        stroke: line ? getComputedStyle(line).stroke : '',
        axisFill: axis ? getComputedStyle(axis).fill : '',
      };
    })()`);

    await page.click("#btnThemeToggle");
    await page.waitFor(`document.documentElement.getAttribute('data-theme') !== ${JSON.stringify(themeBefore.theme)}`);

    const themeAfter = await page.evaluate(`(() => {
      const line = document.querySelector('#analyticsChartUsage svg .chart-line-primary');
      const axis = document.querySelector('#analyticsChartUsage svg .chart-axis-text');
      return {
        theme: document.documentElement.getAttribute('data-theme'),
        stroke: line ? getComputedStyle(line).stroke : '',
        axisFill: axis ? getComputedStyle(axis).fill : '',
      };
    })()`);

    assert.notEqual(themeAfter.theme, themeBefore.theme, "Theme attribute must toggle dark <-> light");
    assert.ok(
      themeAfter.stroke !== themeBefore.stroke || themeAfter.axisFill !== themeBefore.axisFill,
      "Computed SVG stroke/axis colors must adapt to dark/light CSS variables",
    );

    // Toggle theme back to dark
    await page.click("#btnThemeToggle");
    await assertCleanBrowserSecurityState(page, "Flow 3");
  });

  await t.test("Flow 4 (DASH-07): Visual routing editor validation, conflict warning, save, per-key policy & inline dry-run trace", async () => {
    await page.click("#tabBtnRouting");
    await page.waitFor("!document.getElementById('tabRouting').classList.contains('is-hidden')");
    await page.waitFor("Boolean(document.querySelector('#selKeyPolicyTarget option[value=\"e2e-station\"]'))");

    // 1) Add an invalid AGY/Gemini fallback rule -> fail-closed error must block POST /api/routing/rules
    const postsBeforeInvalid = serverCounters.routingRulesPosts;
    await page.click("#btnRoutingAddRule");
    await page.waitFor("document.querySelectorAll('#routingRulesList .routing-rule-card').length === 1");

    await page.evaluate(`(() => {
      const card = document.querySelector('#routingRulesList .routing-rule-card');
      const inputs = card.querySelectorAll('input');
      inputs[0].value = 'bad-agy-rule';
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      inputs[1].value = 'gemini-*';
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
      const addPoolBtn = Array.from(card.querySelectorAll('button')).find((b) => b.dataset.action === 'add-pool' || b.textContent.includes('+ Pool') || b.textContent.includes('+ Pula'));
      addPoolBtn.click();
    })()`);

    await page.waitFor("!document.getElementById('routingValidationErrors').classList.contains('is-hidden')");
    const errText = await page.evaluate("document.getElementById('routingValidationErrors').textContent");
    assert.match(errText, /AGY|Gemini/i, `Expected AGY isolation error, got: ${errText}`);

    await page.click("#btnRoutingSaveRules");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      serverCounters.routingRulesPosts,
      postsBeforeInvalid,
      "Fail-closed validation must block POST /api/routing/rules for invalid AGY fallback rule",
    );

    // 2) Convert rule #1 to broad `claude-*` (removing fallback pool) and add shadowed `claude-sonnet-*` rule -> conflict warning
    await page.evaluate(`(() => {
      const card = document.querySelector('#routingRulesList .routing-rule-card');
      const poolDelBtn = Array.from(card.querySelectorAll('button')).find((b) => b.textContent === '✕');
      if (poolDelBtn) poolDelBtn.click();
    })()`);
    await page.evaluate(`(() => {
      const card = document.querySelector('#routingRulesList .routing-rule-card');
      const inputs = card.querySelectorAll('input');
      inputs[0].value = 'claude-all';
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      inputs[1].value = 'claude-*';
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    await page.click("#btnRoutingAddRule");
    await page.waitFor("document.querySelectorAll('#routingRulesList .routing-rule-card').length === 2");
    await page.evaluate(`(() => {
      const cards = document.querySelectorAll('#routingRulesList .routing-rule-card');
      const inputs = cards[1].querySelectorAll('input');
      inputs[0].value = 'claude-sonnet';
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      inputs[1].value = 'claude-sonnet-*';
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    await page.waitFor("!document.getElementById('routingConflictWarnings').classList.contains('is-hidden')");
    const warnText = await page.evaluate("document.getElementById('routingConflictWarnings').textContent");
    assert.match(warnText, /claude-sonnet|shadow/i, `Expected shadowed glob warning, got: ${warnText}`);

    // 3) Move rule #2 (`claude-sonnet-*`) UP above `claude-*`, resolving shadow conflict, then Save
    await page.evaluate(`(() => {
      const cards = document.querySelectorAll('#routingRulesList .routing-rule-card');
      const upBtn = cards[1].querySelector('.v23-toolbar button');
      upBtn.click();
    })()`);
    await page.waitFor("document.getElementById('routingConflictWarnings').classList.contains('is-hidden')");
    await page.waitFor("document.getElementById('routingValidationErrors').classList.contains('is-hidden')");

    const postsBeforeValid = serverCounters.routingRulesPosts;
    const routingGetsBeforeSave = serverCounters.routingConfigGets;
    await page.click("#btnRoutingSaveRules");
    const saveDeadline = Date.now() + 5000;
    while (
      (serverCounters.routingRulesPosts <= postsBeforeValid ||
        serverCounters.routingConfigGets <= routingGetsBeforeSave) &&
      Date.now() < saveDeadline
    ) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(serverCounters.routingRulesPosts > postsBeforeValid, "Valid rules must POST /api/routing/rules");
    await page.waitFor("!document.getElementById('btnRoutingSaveRules').disabled");
    await page.waitFor("Boolean(document.querySelector('#selKeyPolicyTarget option[value=\"e2e-station\"]'))");

    // Verify persisted order in config.json
    const savedCfg = JSON.parse(await fsp.readFile(configPath, "utf8"));
    assert.equal(savedCfg.routes?.[0]?.name, "claude-sonnet");
    assert.equal(savedCfg.routes?.[1]?.name, "claude-all");

    // 4) Per-key policy: set maxRpm = 60, maxConcurrentStreams = 4 on e2e-station
    await page.evaluate(`(() => {
      const sel = document.getElementById('selKeyPolicyTarget');
      sel.value = 'e2e-station';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await page.fill("#inKeyMaxRpm", "60");
    await page.fill("#inKeyMaxStreams", "4");

    const keyPostsBefore = serverCounters.keyPolicyPosts;
    await page.click("#btnSaveKeyPolicy");
    const keySaveDeadline = Date.now() + 5000;
    while (serverCounters.keyPolicyPosts <= keyPostsBefore && Date.now() < keySaveDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(serverCounters.keyPolicyPosts > keyPostsBefore, "Expected POST /api/keys/policy");
    await page.waitFor("!document.getElementById('btnSaveKeyPolicy').disabled");

    const savedAfterKey = JSON.parse(await fsp.readFile(configPath, "utf8"));
    const stationEntry = savedAfterKey.proxy.clientKeys.find((k) => k.name === "e2e-station");
    assert.equal(stationEntry.maxRpm, 60);
    assert.equal(stationEntry.maxConcurrentStreams, 4);

    // 5) Inline dry-run route trace without mutating account request counts
    const claudeReqsBeforeTrace = accountManager.accounts[0].usage.totalRequests;
    await page.fill("#inTraceModel", "claude-sonnet-4-5");
    await page.evaluate(`(() => {
      const sel = document.getElementById('selTraceClient');
      sel.value = 'e2e-station';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await page.click("#btnRunRouteTrace");

    await page.waitFor("Boolean(document.getElementById('routeTraceResult')?.textContent?.includes('claude-main'))");
    assert.ok(serverCounters.routeTracePosts >= 1, "Expected POST /api/routing/trace");
    const traceInfo = await page.evaluate(`(() => ({
      text: document.getElementById('routeTraceResult')?.textContent || '',
      rows: document.querySelectorAll('#routeTraceResult tbody tr').length,
    }))()`);
    assert.ok(traceInfo.text.includes("claude-main"), "Route trace must show claude-main as winner");
    assert.ok(traceInfo.rows >= 1, "Route trace must render candidate score rows");
    assert.equal(
      accountManager.accounts[0].usage.totalRequests,
      claudeReqsBeforeTrace,
      "Dry-run trace must not mutate account request counts",
    );

    await assertCleanBrowserSecurityState(page, "Flow 4");
  });

  await t.test("Flow 5 (DASH-08): Operational alerts, secret-preserving config, test delivery & confirmed AGY-safe bulk actions", async () => {
    await page.click("#tabBtnAlerts");
    await page.waitFor("!document.getElementById('tabAlerts').classList.contains('is-hidden')");
    await page.waitFor("document.querySelectorAll('#alertsActiveList .alert-card').length >= 1");

    const alertsState = await page.evaluate(`(() => ({
      badgeText: document.getElementById('tabBadgeAlerts')?.textContent || '',
      badgeHidden: document.getElementById('tabBadgeAlerts')?.classList.contains('is-hidden'),
      activeText: document.getElementById('alertsActiveList')?.textContent || '',
      smtpPassVal: document.getElementById('inAlertsSmtpPass')?.value || '',
    }))()`);
    assert.equal(alertsState.badgeHidden, false, "#tabBadgeAlerts must be visible when an alert is firing");
    assert.ok(Number(alertsState.badgeText) >= 1, `Expected firing alert count >= 1, got: ${alertsState.badgeText}`);
    assert.equal(
      alertsState.smtpPassVal.includes(SMTP_SECRET),
      false,
      "SMTP password input must receive redacted/masked value, never raw secret",
    );

    // Save alerts config without editing password -> server must preserve raw SMTP_SECRET & WEBHOOK_SECRET on disk
    const cfgPostsBefore = serverCounters.alertsConfigPosts;
    await page.fill("#inAlertsCooldown", "420");
    await page.click("#btnAlertsSaveConfig");
    const cfgDeadline = Date.now() + 5000;
    while (serverCounters.alertsConfigPosts <= cfgPostsBefore && Date.now() < cfgDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(serverCounters.alertsConfigPosts > cfgPostsBefore, "Expected POST /api/alerts/config");
    await new Promise((r) => setTimeout(r, 200));

    const persistedAlertsCfg = JSON.parse(await fsp.readFile(configPath, "utf8")).alerts;
    assert.equal(persistedAlertsCfg.cooldownSeconds, 420);
    assert.equal(persistedAlertsCfg.smtp.pass, SMTP_SECRET, "Saving alerts config must preserve masked SMTP password");
    assert.equal(
      persistedAlertsCfg.webhooks[0].secret,
      WEBHOOK_SECRET,
      "Saving alerts config must preserve masked webhook secret",
    );

    // Trigger test alert delivery via injected hooks
    const testPostsBefore = serverCounters.alertsTestPosts;
    await page.click("#btnAlertsTestAll");
    await page.waitFor("!document.getElementById('alertsTestResults').classList.contains('is-hidden')");
    assert.ok(serverCounters.alertsTestPosts > testPostsBefore, "Expected POST /api/alerts/test");
    assert.ok(alertDeliveries.mail.length >= 1, "Expected mocked SMTP test alert delivery");
    assert.ok(alertDeliveries.webhook.length >= 1, "Expected mocked webhook test alert delivery");

    // Return to Accounts tab -> verify 5-section AGY card & Niezweryfikowane semantics preserved
    await page.click("#tabBtnAccounts");
    await page.waitFor("getComputedStyle(document.getElementById('tabAccounts')).display === 'block'");
    await page.waitFor("Boolean(document.querySelector('#listAgy .agy-card'))");

    const agyCardText = await page.evaluate("document.querySelector('#listAgy .agy-card')?.textContent || ''");
    for (const label of ["Gemini", "Claude/GPT", "16%", "18%"]) {
      assert.ok(agyCardText.includes(label), `AGY card must render compact quota label/pct "${label}", got: ${agyCardText}`);
    }
    assert.match(
      agyCardText,
      /SPRAWNE|HEALTHY|Niezweryfikowane/,
      `AGY card must preserve unified status vocabulary, got: ${agyCardText.slice(0, 200)}`,
    );

    // Check bulk checkboxes on both claude-main and agy-e2e-1
    await page.click('#listClaude .bulk-account-chk[data-account-name="claude-main"]');
    await page.click('#listAgy .bulk-account-chk[data-provider="agy"]');
    await page.waitFor("!document.getElementById('bulkActionsBar').classList.contains('is-hidden')");

    const mixedBulkState = await page.evaluate(`(() => ({
      disableDisabled: Boolean(document.getElementById('btnBulkDisable')?.disabled),
      drainDisabled: Boolean(document.getElementById('btnBulkDrain')?.disabled),
      probeDisabled: Boolean(document.getElementById('btnBulkProbe')?.disabled),
      agyNoticeHidden: document.getElementById('bulkAgyNotice')?.classList.contains('is-hidden'),
    }))()`);
    assert.equal(mixedBulkState.disableDisabled, true, "#btnBulkDisable must be disabled when AGY is selected");
    assert.equal(mixedBulkState.drainDisabled, true, "#btnBulkDrain must be disabled when AGY is selected");
    assert.equal(mixedBulkState.probeDisabled, false, "#btnBulkProbe must stay enabled for read-only AGY probe");
    assert.equal(mixedBulkState.agyNoticeHidden, false, "#bulkAgyNotice must be visible when AGY is selected");

    // Click Probe -> confirm in #modalBulkConfirm with #bulkConfirmAgyWarning visible -> 0 live AGY checks
    agyChecks.calls = 0;
    probeCalls.length = 0;
    await page.click("#btnBulkProbe");
    await page.waitFor("getComputedStyle(document.getElementById('modalBulkConfirm')).display === 'flex'");
    assert.equal(
      await page.evaluate("document.getElementById('bulkConfirmAgyWarning').classList.contains('is-hidden')"),
      false,
      "#bulkConfirmAgyWarning must be visible when probing AGY selection",
    );

    await page.click("#btnBulkConfirmProceed");
    await page.waitFor("getComputedStyle(document.getElementById('modalBulkConfirm')).display === 'none'");
    await page.waitFor("!document.getElementById('bulkResultBanner').classList.contains('is-hidden')");

    const probeBannerText = await page.evaluate("document.getElementById('bulkResultBanner').textContent");
    assert.match(probeBannerText, /AGY (?:read-only|tylko odczyt)/i, `Expected AGY read-only result badge, got: ${probeBannerText}`);
    assert.equal(agyChecks.calls, 0, "Bulk probe must NEVER trigger live Google agyChecks.run()");
    assert.deepEqual(probeCalls, ["claude-main"], "Pool account claude-main must be probed normally");

    // Clear selection, select claude-main only, click Drain, confirm -> drain badge renders on card
    await page.click("#btnBulkClear");
    await page.click('#listClaude .bulk-account-chk[data-account-name="claude-main"]');
    await page.waitFor("!document.getElementById('btnBulkDrain').disabled");
    await page.click("#btnBulkDrain");
    await page.waitFor("getComputedStyle(document.getElementById('modalBulkConfirm')).display === 'flex'");
    await page.fill("#inBulkDrainReason", "planned-maintenance");
    await page.click("#btnBulkConfirmProceed");
    await page.waitFor("getComputedStyle(document.getElementById('modalBulkConfirm')).display === 'none'");

    await page.waitFor(
      "Boolean(document.querySelector('#listClaude .card[data-account-name=\"claude-main\"] .v23-badge-drain'))",
    );
    const claudeStatus = accountManager.getStatus().accounts.find((a) => a.name === "claude-main");
    assert.equal(claudeStatus?.drain?.draining, true, "claude-main must be in draining state after bulk drain");
    assert.equal(claudeStatus?.drain?.reason, "planned-maintenance");

    const finalStorage = await page.evaluate("JSON.stringify(localStorage)");
    assertNoLocalStorageSecrets(finalStorage, "Flow 5 (final)");
    await assertCleanBrowserSecurityState(page, "Flow 5 (entire v2.3 E2E session)");
  });

  // Final teardown gate: zero leaked Chromium PID or userDataDir
  const closedMeta = await harness.closeBrowser();
  assert.ok(closedMeta, "Expected browser metadata on teardown");
  assert.equal(fs.existsSync(closedMeta.userDataDir), false, "userDataDir must be removed after browser.close()");
  assertProcessGone(closedMeta.pid);
});
