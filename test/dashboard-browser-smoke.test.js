import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { AccountManager } from "../src/account-manager.js";
import { createProxyServer } from "../src/server.js";
import { findChromeBinary, launchBrowser } from "./support/cdp-browser.js";

const MASTER_KEY = "smoke-master-secret-key";
const STATION_KEY = "smoke-station-secret-key";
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
  assert.equal(
    serialized.includes(MASTER_KEY),
    false,
    `${contextLabel}: localStorage must not contain the master API key`,
  );
  assert.equal(
    serialized.includes(STATION_KEY),
    false,
    `${contextLabel}: localStorage must not contain workstation API keys`,
  );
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

  const cspConsoleErrors = page
    .getConsoleErrors()
    .filter((entry) => /content security policy/i.test(entry.text || ""));
  assert.equal(
    cspConsoleErrors.length,
    0,
    `${contextLabel}: expected 0 CSP console errors, got: ${JSON.stringify(cspConsoleErrors)}`,
  );
}

async function startSmokeHarness(t, chromeBin) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agentlb-smoke-"));
  const prevConfigEnv = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = path.join(tmpDir, "config.json");

  const now = Date.now();
  const smokeAccount = {
    id: "agy-smoke-1",
    email: "smoke@example.com",
    enabled: true,
    modelCatalog: {
      available: true,
      stale: false,
      models: ["gemini-3.8-flash-high", "gemini-4-carbon-low"],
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
              remainingFraction: 0.85,
              resetAt: now + 3 * 3600_000,
            },
            {
              id: "gemini-4-carbon-low",
              displayName: "Gemini 4 Carbon Low",
              remainingFraction: 0.65,
              resetAt: now + 3 * 3600_000,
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
              remainingFraction: 0.8,
              resetAt: now + 5 * 24 * 3600_000,
            },
            {
              id: "claude-5h",
              groupName: "Claude",
              displayName: "Five Hour Limit Remaining",
              remainingFraction: 0.9,
              resetAt: now + 3 * 3600_000,
            },
          ],
        },
      },
    },
  };

  const historyBatches = [
    {
      startedAt: now - 120_000,
      status: "completed",
      checked: 1,
      failed: 0,
    },
  ];

  let listCalls = 0;
  const agyStore = {
    data: { pinned: null, events: [] },
    _find: (id) => (id === smokeAccount.id ? smokeAccount : null),
    catalogAccounts: () => [smokeAccount],
    flush: () => {},
    list: () => {
      listCalls += 1;
      return [smokeAccount];
    },
    snapshot: (id) => (id === smokeAccount.id ? { ...smokeAccount } : null),
    history: () => ({ batches: historyBatches.slice() }),
    events: () => [],
    models: () => [],
    recordEvent(ev) {
      this.data.events.push({ ...ev, at: Date.now() });
    },
    setSubscription(id, sub) {
      if (id !== smokeAccount.id) return false;
      smokeAccount.subscription = sub;
      return true;
    },
  };

  let mockWorkerPort = 0;
  const mockWorker = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve, reject) => {
    mockWorker.once("error", reject);
    mockWorker.listen(0, "127.0.0.1", () => {
      mockWorker.off("error", reject);
      mockWorkerPort = mockWorker.address().port;
      resolve();
    });
  });

  const agyPool = {
    busy: () => 0,
    snapshot: () => [],
    ensureHome: () => tmpDir,
    async acquire() {
      return { port: mockWorkerPort, token: "smoke-worker-token", release() {} };
    },
    stopAll() {},
  };

  const agyModels = {
    async list() {
      return [
        { id: "gemini-3.8-flash-high", name: "Flash" },
        { id: "gemini-4-carbon-low", name: "Carbon" },
      ];
    },
    async listForAccount() {
      return [
        { id: "gemini-3.8-flash-high", name: "Flash" },
        { id: "gemini-4-carbon-low", name: "Carbon" },
      ];
    },
    supportsAccount: () => true,
    accountCatalogs: () =>
      new Map([
        [
          smokeAccount.id,
          {
            available: true,
            stale: false,
            models: ["gemini-3.8-flash-high", "gemini-4-carbon-low"],
          },
        ],
      ]),
  };

  const agySubscriptionRefresh = async (id) => {
    if (id !== smokeAccount.id) return { ok: false, error: "no such AGY account" };
    return { ok: true };
  };

  let checkHandler = async () => ({ busy: false, checked: 1, discarded: 0, failed: 0 });
  const agyChecks = {
    calls: 0,
    lastOpts: [],
    setHandler(fn) {
      checkHandler = fn;
    },
    resetCalls() {
      this.calls = 0;
      this.lastOpts.length = 0;
    },
    async run(opts) {
      this.calls += 1;
      this.lastOpts.push(opts);
      return await checkHandler(opts);
    },
  };

  const config = {
    accounts: [{
      id: "codex-profile",
      name: "codex-profile",
      provider: "codex",
      type: "oauth",
      accessToken: "fake-upstream-oauth-token",
      allowedClients: ["retired-station"],
    }],
    autoHealthCheck: { enabled: false },
    proxy: {
      apiKey: MASTER_KEY,
      trustLoopback: false,
      clientKeys: [
        {
          name: "smoke-station",
          key: STATION_KEY,
          role: "client",
        },
        { name: "Żółw-2", key: "smoke-client-two", role: "client" },
        { name: "Żółw-10", key: "smoke-client-ten", role: "client" },
      ],
      clientGroups: [
        { name: "Serwery", clients: ["Żółw-2"] },
      ],
    },
  };

  await fsp.writeFile(process.env.AGENT_LB_CONFIG, JSON.stringify(config), { mode: 0o600 });
  const server = createProxyServer(new AccountManager(config.accounts, 0.98), config, {
    agyStore,
    agyPool,
    agyModels,
    agyChecks,
    agySubscriptionRefresh,
  });

  let browser = null;
  let serverListening = false;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    const browserToClose = browser;
    browser = null;
    if (browserToClose) {
      await browserToClose.close();
    }
    if (serverListening) {
      serverListening = false;
      await new Promise((resolve) => server.close(resolve));
    }
    await new Promise((resolve) => mockWorker.close(resolve));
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
      browser,
      page,
      agyChecks,
      smokeAccount,
      getListCalls: () => listCalls,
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

test("dashboard-browser-smoke: all 5 DASH-04 real-browser E2E flows pass against live createProxyServer()", async (t) => {
  const chromeBin = resolveChromeOrSkip(t);
  if (!chromeBin) return;

  const harness = await startSmokeHarness(t, chromeBin);
  const { base, page, agyChecks } = harness;

  await t.test("Flow 1 & 2: strict SHA-256 CSP incurs 0 violations and logged-out load issues 0 AGY account polls", async () => {
    await page.goto(`${base}/dashboard`);
    await page.waitFor(
      "getComputedStyle(document.getElementById('keybox')).display === 'block' && getComputedStyle(document.getElementById('app')).display === 'none'",
    );

    await new Promise((r) => setTimeout(r, 600));

    await assertCleanBrowserSecurityState(page, "Flow 1 (logged-out initial load)");

    const loggedOutAgyRequests = page
      .getRequests()
      .filter((r) => r.url.includes("/agent-lb/api/agy/accounts"));
    assert.equal(
      loggedOutAgyRequests.length,
      0,
      `Flow 2: logged-out tab must issue 0 /agent-lb/api/agy/accounts requests, got: ${JSON.stringify(loggedOutAgyRequests)}`,
    );
  });

  await t.test("Flow 3: HttpOnly cookie login hides session from document.cookie, stores 0 secrets in localStorage, and renders .agy-card", async () => {
    await page.click("#linkToggleApiKey");
    await page.waitFor("getComputedStyle(document.getElementById('apiKeyView')).display === 'block'");
    await page.fill("#key", MASTER_KEY);
    await page.click("#goKey");

    await page.waitFor(
      "getComputedStyle(document.getElementById('app')).display !== 'none' && getComputedStyle(document.getElementById('keybox')).display === 'none'",
    );
    await page.waitFor("Boolean(document.querySelector('#listAgy .agy-card'))");

    const loginRequests = page.getRequests();
    assert.ok(
      loginRequests.some((r) => r.method === "POST" && r.url.includes("/agent-lb/api/auth/login")),
      "Flow 3: expected POST /agent-lb/api/auth/login",
    );
    assert.ok(
      loginRequests.some((r) => r.method === "GET" && r.url.includes("/agent-lb/api/agy/accounts")),
      "Flow 3: expected authenticated GET /agent-lb/api/agy/accounts",
    );

    const documentCookie = await page.evaluate("document.cookie");
    assert.equal(
      String(documentCookie || "").includes("agentlb_session"),
      false,
      `Flow 3: HttpOnly agentlb_session cookie must NOT be readable from document.cookie (got: ${documentCookie})`,
    );

    const storageAfterLogin = await page.evaluate("JSON.stringify(localStorage)");
    assertNoLocalStorageSecrets(storageAfterLogin, "Flow 3 (post-login)");

    await assertCleanBrowserSecurityState(page, "Flow 3 (post-login)");
  });

  await t.test("Codex profile access filters and sorts without dropping hidden selections", async () => {
    await page.goto(`${base}/dashboard/accounts`);
    const menu = '#listCodex .card-more-summary';
    const access = '#listCodex [data-focus-id="codex:codex-profile:access"]';
    const modal = '#modalAccountAccess';
    await page.waitFor(`Boolean(document.querySelector('${menu}'))`);
    await page.click(menu);
    await page.click(access);
    await page.waitFor("!document.getElementById('btnSaveAccountAccess').disabled");
    const before = JSON.parse(await fsp.readFile(process.env.AGENT_LB_CONFIG, 'utf8'));
    const search = '#inAccountAccessSearch';
    const chip = (name) => `#accountAccessFilterGroup .account-access-chip[data-filter="${name}"]`;
    const visibleNames = () => page.evaluate(`Array.from(
      document.querySelectorAll('#accountAccessList .account-access-row:not(.is-hidden) input'),
      input => input.value
    )`);
    assert.equal(await page.evaluate("document.getElementById('accountAccessName').textContent"), "codex-profile");
    assert.equal(await page.evaluate("document.getElementById('accountAccessProviderBadge').textContent"), "Codex");
    // Default sort when selections exist places selected entries first
    assert.deepEqual(await visibleNames(), ['retired-station', 'smoke-station', 'Żółw-2', 'Żółw-10']);

    await page.click('#radAccountAccessAll');
    assert.equal(await page.evaluate("document.getElementById('accountAccessChoices').classList.contains('is-hidden')"), true);
    await page.click('#radAccountAccessSelected');
    await page.click(chip('unavailable'));
    assert.deepEqual(await visibleNames(), ['retired-station']);
    assert.equal(await page.evaluate("document.querySelector('#accountAccessList .badge-warn') !== null"), true);

    await page.click(chip('all'));
    await page.fill(search, 'ZOLW');
    assert.deepEqual(await visibleNames(), ['Żółw-2', 'Żółw-10']);
    // Bulk select & clear visible only affects filtered items and preserves hidden selections
    await page.click('#btnAccountAccessSelectVisible');
    assert.equal(await page.evaluate("document.querySelector('[data-filter-count=\"selected\"]').textContent"), '3');
    await page.click('#btnAccountAccessClearVisible');
    assert.equal(await page.evaluate("document.querySelector('[data-filter-count=\"selected\"]').textContent"), '1');

    await page.fill('#selAccountAccessSort', 'desc');
    assert.deepEqual(await visibleNames(), ['Żółw-10', 'Żółw-2']);
    assert.ok((await page.evaluate("document.getElementById('accountAccessLive').textContent")).length > 0);

    await page.click('#btnAccountAccessSearchClear');
    assert.equal(await page.evaluate("document.getElementById('inAccountAccessSearch').value"), '');
    await page.click(chip('unselected'));
    await page.click('#accountAccessList input[value="smoke-station"]');
    assert.deepEqual(await visibleNames(), ['Żółw-10', 'Żółw-2']);
    assert.equal(await page.evaluate("document.activeElement.getAttribute('data-filter')"), 'unselected');
    await page.click(chip('selected'));
    assert.deepEqual(await visibleNames(), ['smoke-station', 'retired-station']);

    await page.send("Emulation.setDeviceMetricsOverride", { width: 320, height: 568, deviceScaleFactor: 1, mobile: false });
    try {
      assert.equal(await page.evaluate(`(() => {
        const dialog = document.querySelector('#modalAccountAccess [role="dialog"]');
        const body = dialog.querySelector('.account-access-body');
        const save = document.getElementById('btnSaveAccountAccess').getBoundingClientRect();
        return dialog.scrollWidth <= dialog.clientWidth && body.scrollWidth <= body.clientWidth &&
          save.top >= 0 && save.bottom <= innerHeight && save.right <= innerWidth;
      })()`), true, "dialog fits a narrow screen and keeps Save visible");
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }

    await page.fill(search, 'no-match');
    assert.deepEqual(await visibleNames(), []);
    assert.equal(await page.evaluate("document.getElementById('accountAccessNoResults').classList.contains('is-hidden')"), false);
    assert.equal(await page.evaluate("document.getElementById('accountAccessEmpty').classList.contains('is-hidden')"), true);
    // Select live group 'Serwery' and verify it persists alongside hidden direct selections
    await page.click('#accountAccessGroupsList input[value="Serwery"]');
    await page.click('#btnAccountAccessSearchClear');
    await page.click(chip('all'));
    assert.equal(await page.evaluate("document.querySelector('#accountAccessList .account-access-via-badge:not(.is-hidden)') !== null"), true);
    await page.fill('#selAccountAccessGroupFilter', 'group:Serwery');
    assert.deepEqual(await visibleNames(), ['Żółw-2']);
    await page.click('#btnSaveAccountAccess');
    await page.waitFor(`document.querySelector('${modal}').classList.contains('is-hidden')`);

    const after = JSON.parse(await fsp.readFile(process.env.AGENT_LB_CONFIG, 'utf8'));
    assert.deepEqual(after.accounts[0].allowedClients, ["smoke-station", "retired-station"]);
    assert.deepEqual(after.accounts[0].allowedClientGroups, ["Serwery"]);
    assert.deepEqual(after.proxy.clientKeys, before.proxy.clientKeys);
    assert.equal(after.accounts[0].accessToken, before.accounts[0].accessToken);
    assert.equal((await fetch(`${base}/api/accounts/access?id=codex-profile`, {
      headers: { authorization: `Bearer ${STATION_KEY}` },
    })).status, 403);

    // Two-way direction: create a group in Workstations tab and assign codex-profile to it
    await page.click('#tabBtnWorkstations');
    await page.waitFor("document.querySelector('#clientGroupsList .client-group-card') !== null");
    await page.click('#btnAddClientGroup');
    await page.waitFor("!document.getElementById('btnSaveClientGroup').disabled");
    await page.fill('#inClientGroupName', 'Laptopy');
    await page.click('#clientGroupClientsList input[value="Żółw-10"]');
    await page.click('#clientGroupAccountsList input[value="codex-profile"]');
    await page.click('#btnSaveClientGroup');
    await page.waitFor("document.getElementById('modalClientGroup').classList.contains('is-hidden')");
    await page.waitFor("document.getElementById('clientGroupsList').textContent.includes('Laptopy')");
    const afterGroup = JSON.parse(await fsp.readFile(process.env.AGENT_LB_CONFIG, 'utf8'));
    assert.ok(afterGroup.proxy.clientGroups.some(g => g.name === 'Laptopy' && g.clients.includes('Żółw-10')));
    assert.deepEqual(afterGroup.accounts[0].allowedClientGroups, ["Serwery", "Laptopy"]);
    await assertCleanBrowserSecurityState(page, "profile access");
  });

  await t.test("Flow 4: manual AGY check busy UX, duplicate-click suppression, HTTP 409 & error feedback, and <details> persistence", async () => {
    // Open Historia sprawdzeń <details> first and verify history batch loads
    await page.click("#listAgy > details > summary");
    await page.waitFor("Boolean(document.querySelector('#listAgy > details')?.open)");
    await page.waitFor(
      "Boolean(document.querySelector('#listAgy > details div')?.textContent?.includes('completed'))",
    );

    // Pause single-account check on a controllable deferred Promise
    let resolveSingleCheck;
    const deferredSingleCheck = new Promise((resolve) => {
      resolveSingleCheck = resolve;
    });
    agyChecks.resetCalls();
    agyChecks.setHandler(() => deferredSingleCheck);
    page.clearRequests();

    // Dispatch rapid duplicate clicks on the single-account check button
    await page.evaluate(`(() => {
      const btn = document.querySelector('[data-agy-check-account="agy-smoke-1"]');
      if (!btn) throw new Error("Single-account AGY check button not found");
      btn.click();
      btn.click();
    })()`);

    await page.waitFor("Boolean(document.querySelector('.agy-card .agy-checking'))");

    // Attempt another programmatic click while in-flight
    await page.evaluate(`(() => {
      const btn = document.querySelector('[data-agy-check-account="agy-smoke-1"]');
      if (btn) btn.click();
    })()`);

    // Give the browser a brief tick to verify no duplicate POST escapes
    await new Promise((r) => setTimeout(r, 150));

    const busyState = await page.evaluate(`(() => {
      const acctBtn = document.querySelector('[data-agy-check-account="agy-smoke-1"]');
      const poolBtn = document.querySelector('[data-agy-check-pool="true"]');
      const checking = document.querySelector('.agy-card .agy-checking');
      const cardDetails = document.querySelector('.agy-card details.agy-details');
      return {
        acctDisabled: Boolean(acctBtn && acctBtn.disabled),
        acctAriaBusy: acctBtn ? acctBtn.getAttribute('aria-busy') : null,
        acctText: acctBtn ? acctBtn.textContent : null,
        poolDisabled: Boolean(poolBtn && poolBtn.disabled),
        poolAriaBusy: poolBtn ? poolBtn.getAttribute('aria-busy') : null,
        poolText: poolBtn ? poolBtn.textContent : null,
        checkingText: checking ? checking.textContent : null,
        checkingRole: checking ? checking.getAttribute('role') : null,
        cardDetailsOpen: Boolean(cardDetails && cardDetails.open),
      };
    })()`);

    assert.equal(busyState.acctDisabled, true, "Single-account unified test button must be disabled while in-flight");
    assert.equal(busyState.acctAriaBusy, "true", "Single-account unified test button must set aria-busy='true'");
    assert.match(
      String(busyState.acctText || ""),
      /Testuję…|Testing…/,
      `Expected unified test button busy label, got: ${busyState.acctText}`,
    );
    assert.equal(busyState.poolDisabled, true, "Full-pool check button must be disabled while in-flight");
    assert.equal(busyState.poolAriaBusy, "true", "Full-pool check button must set aria-busy='true'");
    assert.match(
      String(busyState.poolText || ""),
      /Sprawdzanie…|Checking…/,
      `Expected pool button busy label, got: ${busyState.poolText}`,
    );
    assert.match(
      String(busyState.checkingText || ""),
      /Sprawdzanie dostępu, subskrypcji i testowanie konta…|Checking access, subscription and testing account…/,
      `Expected card busy indicator text, got: ${busyState.checkingText}`,
    );
    assert.equal(busyState.checkingRole, "status", "Busy indicator must expose role='status'");
    assert.equal(busyState.cardDetailsOpen, true, "Card <details class='agy-details'> must open during manual check");

    const postCheckRequests = page
      .getRequests()
      .filter((r) => r.method === "POST" && r.url.includes("/agent-lb/api/agy/accounts/check"));
    assert.equal(
      postCheckRequests.length,
      1,
      `Rapid duplicate clicks must send strictly 1 POST /agent-lb/api/agy/accounts/check, got ${postCheckRequests.length}`,
    );
    const postSubRequests = page
      .getRequests()
      .filter((r) => r.method === "POST" && r.url.includes("/agent-lb/api/agy/accounts/subscription"));
    assert.equal(
      postSubRequests.length,
      1,
      `Rapid duplicate clicks must send strictly 1 POST /agent-lb/api/agy/accounts/subscription, got ${postSubRequests.length}`,
    );
    assert.equal(agyChecks.calls, 1, `Expected hooks.agyChecks.calls === 1, got ${agyChecks.calls}`);

    // Resolve the deferred single-account check and verify unified 3-in-1 completion + post-check refresh persistence
    const listCallsBeforeResolve = harness.getListCalls();
    resolveSingleCheck({ busy: false, checked: 1, discarded: 0, failed: 0 });

    await page.waitFor("!document.querySelector('.agy-card .agy-checking')");
    await page.waitFor("Boolean(document.querySelector('[data-agy-check-feedback-for=\"agy-smoke-1\"]'))");

    const postTestRequests = page
      .getRequests()
      .filter((r) => r.method === "POST" && r.url.includes("/agent-lb/api/agy/accounts/test"));
    assert.equal(
      postTestRequests.length,
      1,
      `Unified test button must also execute strictly 1 POST /agent-lb/api/agy/accounts/test, got ${postTestRequests.length}`,
    );

    // Wait for the post-check GET /agent-lb/api/agy/accounts refresh to complete on the server and re-render DOM
    const refreshDeadline = Date.now() + 5000;
    while (harness.getListCalls() <= listCallsBeforeResolve && Date.now() < refreshDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(
      harness.getListCalls() > listCallsBeforeResolve,
      "Expected a fresh GET /agent-lb/api/agy/accounts refresh after check completion",
    );
    // Allow final DOM commit after the refresh response
    await page.waitFor(
      "Boolean(document.querySelector('.agy-card details.agy-details')?.open && document.querySelector('#listAgy > details')?.open)",
    );

    const postSuccessState = await page.evaluate(`(() => {
      const fb = document.querySelector('[data-agy-check-feedback-for="agy-smoke-1"]');
      const cardDetails = document.querySelector('.agy-card details.agy-details');
      const historyDetails = document.querySelector('#listAgy > details');
      return {
        fbRole: fb ? fb.getAttribute('role') : null,
        fbText: fb ? fb.textContent : '',
        cardDetailsOpen: Boolean(cardDetails && cardDetails.open),
        historyDetailsOpen: Boolean(historyDetails && historyDetails.open),
        historyText: historyDetails ? historyDetails.textContent : '',
      };
    })()`);

    assert.equal(postSuccessState.fbRole, "status", "Success feedback must have role='status'");
    assert.match(
      postSuccessState.fbText,
      /Sprawdzenie zakończone|Check completed/,
      `Expected success feedback text, got: ${postSuccessState.fbText}`,
    );
    assert.equal(postSuccessState.cardDetailsOpen, true, "Card <details> must remain open after refresh");
    assert.equal(postSuccessState.historyDetailsOpen, true, "Historia sprawdzeń <details> must remain open after refresh");
    assert.ok(
      postSuccessState.historyText.includes("completed"),
      "Cached Historia sprawdzeń batches must remain rendered after refresh",
    );

    // Full-pool check returning { busy: true } -> real server HTTP 409 Conflict -> accessible role="alert" banner
    agyChecks.setHandler(async () => ({ busy: true, checked: 0, discarded: 0, failed: 0 }));
    await page.click('[data-agy-check-pool="true"]');
    await page.waitFor("Boolean(document.querySelector('[data-agy-check-feedback-for=\"__pool__\"]'))");

    const conflictState = await page.evaluate(`(() => {
      const fb = document.querySelector('[data-agy-check-feedback-for="__pool__"]');
      const cardDetails = document.querySelector('.agy-card details.agy-details');
      const historyDetails = document.querySelector('#listAgy > details');
      return {
        fbRole: fb ? fb.getAttribute('role') : null,
        fbText: fb ? fb.textContent : '',
        cardDetailsOpen: Boolean(cardDetails && cardDetails.open),
        historyDetailsOpen: Boolean(historyDetails && historyDetails.open),
      };
    })()`);

    assert.equal(conflictState.fbRole, "alert", "HTTP 409 conflict feedback must have role='alert'");
    assert.match(
      conflictState.fbText,
      /Inne sprawdzenie już trwa|Another check is already running/,
      `Expected HTTP 409 busy conflict message, got: ${conflictState.fbText}`,
    );
    assert.equal(conflictState.cardDetailsOpen, true, "Card <details> must remain open after HTTP 409");
    assert.equal(conflictState.historyDetailsOpen, true, "Historia sprawdzeń <details> must remain open after HTTP 409");

    // Upstream error thrown from hooks.agyChecks.run -> HTTP error response -> accessible role="alert" banner
    agyChecks.setHandler(async () => {
      throw new Error("upstream probe boom");
    });
    await page.click('[data-agy-check-account="agy-smoke-1"]');
    await page.waitFor(
      "document.querySelector('[data-agy-check-feedback-for=\"agy-smoke-1\"]')?.getAttribute('role') === 'alert'",
    );

    const errorState = await page.evaluate(`(() => {
      const fb = document.querySelector('[data-agy-check-feedback-for="agy-smoke-1"]');
      const cardDetails = document.querySelector('.agy-card details.agy-details');
      return {
        fbRole: fb ? fb.getAttribute('role') : null,
        fbText: fb ? fb.textContent : '',
        cardDetailsOpen: Boolean(cardDetails && cardDetails.open),
      };
    })()`);

    assert.equal(errorState.fbRole, "alert", "Upstream error feedback must have role='alert'");
    assert.ok(
      errorState.fbText.includes("upstream probe boom"),
      `Expected upstream error message in alert banner, got: ${errorState.fbText}`,
    );
    assert.equal(errorState.cardDetailsOpen, true, "Card <details> must remain open after upstream error");

    await assertCleanBrowserSecurityState(page, "Flow 4 (manual AGY checks)");
  });

  await t.test("Flow 5: explicit /api/keys/reveal stays volatile and Logout wipes DOM secrets + stops all polling", async () => {
    await page.click("#tabBtnWorkstations");
    await page.waitFor(
      "Boolean(document.querySelector('#clientKeysTable .master-key-bottom button[data-reveal-primary=\"true\"]'))",
    );

    const beforeRevealText = await page.evaluate(
      "document.getElementById('clientKeysTable')?.textContent || ''",
    );
    assert.equal(
      beforeRevealText.includes(MASTER_KEY),
      false,
      "Master key must stay masked before explicit /api/keys/reveal click",
    );

    page.clearRequests();
    await page.click('#clientKeysTable .master-key-bottom button[data-reveal-primary="true"]');
    await page.waitFor(
      `(document.getElementById('clientKeysTable')?.textContent || '').includes(${JSON.stringify(MASTER_KEY)})`,
    );

    const revealRequests = page.getRequests();
    assert.ok(
      revealRequests.some((r) => r.method === "POST" && r.url.includes("/agent-lb/api/keys/reveal")),
      "Flow 5: expected POST /agent-lb/api/keys/reveal",
    );

    const storageAfterReveal = await page.evaluate("JSON.stringify(localStorage)");
    assertNoLocalStorageSecrets(storageAfterReveal, "Flow 5 (after /api/keys/reveal)");

    // Clear requests right before Logout so we observe strictly post-logout network traffic
    page.clearRequests();
    await page.click("#btnLogout");

    await page.waitFor(
      "getComputedStyle(document.getElementById('keybox')).display === 'block' && getComputedStyle(document.getElementById('app')).display === 'none'",
    );

    // Wait for POST /agent-lb/api/auth/logout to complete and verify wiped DOM state
    await page.waitFor("getComputedStyle(document.getElementById('keyboxInfo')).display === 'block'");

    const postLogoutDom = await page.evaluate(`(() => {
      const read = (id) => document.getElementById(id)?.textContent || '';
      return {
        clientKeysTable: read('clientKeysTable'),
        createdClientKey: read('createdClientKey'),
        quickCmdText: read('quickCmdText'),
        listAgy: read('listAgy'),
        bodyInnerText: document.body ? document.body.innerText : '',
        localStorage: JSON.stringify(localStorage),
      };
    })()`);

    assert.equal(postLogoutDom.clientKeysTable, "", "#clientKeysTable must be wiped on Logout");
    assert.equal(postLogoutDom.createdClientKey, "", "#createdClientKey must be wiped on Logout");
    assert.equal(postLogoutDom.quickCmdText, "", "#quickCmdText must be wiped on Logout");
    assert.equal(postLogoutDom.listAgy, "", "#listAgy must be wiped on Logout");
    assert.equal(
      postLogoutDom.listAgy.includes("smoke@example.com"),
      false,
      "#listAgy must not retain account email after Logout",
    );
    assert.equal(
      postLogoutDom.bodyInnerText.includes(MASTER_KEY),
      false,
      "document.body.innerText must not contain the revealed master key after Logout",
    );
    assertNoLocalStorageSecrets(postLogoutDom.localStorage, "Flow 5 (post-logout)");

    // Observe 700ms post-logout to confirm all status and AGY polling timers stopped
    await new Promise((r) => setTimeout(r, 700));

    const postLogoutRequests = page.getRequests();
    assert.ok(
      postLogoutRequests.some((r) => r.method === "POST" && r.url.includes("/agent-lb/api/auth/logout")),
      "Flow 5: expected POST /agent-lb/api/auth/logout",
    );
    const leakedAgyPolls = postLogoutRequests.filter((r) =>
      r.url.includes("/agent-lb/api/agy/accounts"),
    );
    assert.equal(
      leakedAgyPolls.length,
      0,
      `Flow 5: expected 0 post-logout /agent-lb/api/agy/accounts requests, got: ${JSON.stringify(leakedAgyPolls)}`,
    );
    const leakedStatusPolls = postLogoutRequests.filter((r) =>
      r.url.includes("/agent-lb/status"),
    );
    assert.equal(
      leakedStatusPolls.length,
      0,
      `Flow 5: expected 0 post-logout /agent-lb/status requests, got: ${JSON.stringify(leakedStatusPolls)}`,
    );

    await assertCleanBrowserSecurityState(page, "Flow 5 (entire E2E browser session)");
  });

  // Final teardown assertion: zero leaked Chromium PID or userDataDir
  const closedMeta = await harness.closeBrowser();
  assert.ok(closedMeta, "Expected browser metadata on teardown");
  assert.equal(fs.existsSync(closedMeta.userDataDir), false, "userDataDir must be removed after browser.close()");
  assertProcessGone(closedMeta.pid);
});
