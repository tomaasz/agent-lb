import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { AccountManager } from "../src/account-manager.js";
import { ClientUsageTracker } from "../src/client-usage.js";
import { MuseAccountStore } from "../src/muse-accounts.js";
import { createProxyServer } from "../src/server.js";
import { findChromeBinary, launchBrowser } from "./support/cdp-browser.js";

const MASTER_KEY = "v29-e2e-master-secret";
const STATION_KEY = "v29-e2e-station-secret";
const VIEWER_USER = "viewer-v29";
const VIEWER_PASS = "StrongV29ViewerPass!2026";

const KEY_SPECS = {
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  Slash: { key: "/", code: "Slash", vk: 191, text: "/" },
};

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

async function setViewport(page, width, height) {
  await page.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 640,
  });
  await page.waitFor("Boolean(document.body)");
  const dims = await page.evaluate("({ innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth })");
  if (dims.innerWidth !== width) {
    // Allow one animation frame for Chromium layout metrics to settle
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function dispatchKey(page, keyName, { shift = false } = {}) {
  const spec = KEY_SPECS[keyName];
  assert.ok(spec, `Unsupported CDP keyName: ${keyName}`);
  const modifiers = shift ? 8 : 0;
  await page.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk,
    ...(spec.text ? { text: spec.text } : {}),
    modifiers,
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk,
    modifiers,
  });
}

function parseCssColor(raw) {
  if (!raw || typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const rgbaMatch = s.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/,
  );
  if (rgbaMatch) {
    let a = 1;
    if (rgbaMatch[4] !== undefined) {
      a = rgbaMatch[4].endsWith("%") ? parseFloat(rgbaMatch[4]) / 100 : parseFloat(rgbaMatch[4]);
    }
    return {
      r: Number(rgbaMatch[1]),
      g: Number(rgbaMatch[2]),
      b: Number(rgbaMatch[3]),
      a: Number.isFinite(a) ? Math.min(1, Math.max(0, a)) : 1,
    };
  }
  return null;
}

function compositeOver(fg, bg) {
  const alpha = fg.a;
  const outA = alpha + bg.a * (1 - alpha);
  if (outA <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (fg.r * alpha + bg.r * bg.a * (1 - alpha)) / outA,
    g: (fg.g * alpha + bg.g * bg.a * (1 - alpha)) / outA,
    b: (fg.b * alpha + bg.b * bg.a * (1 - alpha)) / outA,
    a: outA,
  };
}

function relativeLuminance({ r, g, b }) {
  const toLinear = (channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function computeContrastRatio(fgColorStr, bgStackColorStrs, fallbackBgStr) {
  const fallback = parseCssColor(fallbackBgStr) || { r: 13, g: 17, b: 23, a: 1 };
  let effectiveBg = { ...fallback, a: 1 };
  for (const layerStr of bgStackColorStrs) {
    const parsed = parseCssColor(layerStr);
    if (parsed && parsed.a > 0) {
      effectiveBg = compositeOver(parsed, effectiveBg);
    }
  }
  const fgParsed = parseCssColor(fgColorStr);
  assert.ok(fgParsed, `Could not parse foreground color: ${fgColorStr}`);
  const effectiveFg = fgParsed.a < 1 ? compositeOver(fgParsed, effectiveBg) : fgParsed;
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(effectiveBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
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

async function waitForAccountsReady(page) {
  await page.waitFor(
    "document.querySelectorAll('#listClaude .card').length >= 2 && document.querySelectorAll('#listCodex .card').length >= 3 && document.querySelectorAll('#listGrok .card').length >= 1 && document.querySelectorAll('#listAgy .agy-card').length >= 1 && document.querySelectorAll('#listMuse .muse-card').length >= 1",
  );
}

async function startV29E2eHarness(t, chromeBin) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agentlb-v29-e2e-"));
  const configPath = path.join(tmpDir, "config.json");
  const prevConfigEnv = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = configPath;

  const now = Date.now();
  const museStoragePath = path.join(tmpDir, "muse-accounts", "muse.json");
  const museKeyPath = path.join(tmpDir, "muse-keys", "muse.key");

  const initialConfig = {
    accounts: [
      {
        id: "acct-claude-alpha",
        name: "claude-alpha",
        provider: "anthropic",
        type: "oauth",
        email: "alpha@anth.test",
        accessToken: "sk-ant-oat01-v29-alpha",
        priority: 0,
      },
      {
        id: "acct-claude-expired",
        name: "claude-expired",
        provider: "anthropic",
        type: "oauth",
        email: "expired@anth.test",
        accessToken: "sk-ant-oat01-v29-expired",
        priority: 1,
      },
      {
        id: "acct-codex-byok",
        name: "codex-byok",
        provider: "codex",
        type: "api",
        apiKey: "sk-proj-v29-byok-dummy",
        upstream: "https://api.mwapi.example",
        upstreamLabel: "MWAPI Tokyo",
        priority: 0,
      },
      {
        id: "acct-codex-limit",
        name: "codex-limit",
        provider: "codex",
        type: "oauth",
        email: "limit@codex.test",
        accessToken: "codex-v29-limit-tok",
        priority: 1,
      },
      {
        id: "acct-codex-disabled",
        name: "codex-disabled",
        provider: "codex",
        type: "oauth",
        email: "disabled@codex.test",
        accessToken: "codex-v29-dis-tok",
        disabled: true,
        priority: 2,
      },
      {
        id: "acct-grok-secret",
        name: "grok-enterprise@private.test",
        provider: "grok",
        type: "oauth",
        email: "grok-secret@x.test",
        accessToken: "grok-v29-secret-tok",
        priority: 0,
      },
    ],
    autoHealthCheck: { enabled: false },
    agy: { enabled: true, checksEnabled: false },
    muse: {
      enabled: true,
      storagePath: museStoragePath,
      encryptionKeyPath: museKeyPath,
      regions: {
        "us-east": { label: "US East", egressType: "direct" },
      },
      defaultRegion: "us-east",
    },
    proxy: {
      apiKey: MASTER_KEY,
      trustLoopback: false,
      webAuth: { username: "admin", users: [] },
      clientKeys: [
        { name: "v29-station", key: STATION_KEY, role: "client" },
      ],
    },
  };

  await fsp.writeFile(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const accountManager = new AccountManager(
    initialConfig.accounts.map((a) => ({ ...a })),
    0.98,
    { crossProviderFallback: true },
  );

  const claudeAlpha = accountManager.accounts.find((a) => a.name === "claude-alpha");
  const claudeExpired = accountManager.accounts.find((a) => a.name === "claude-expired");
  const codexLimit = accountManager.accounts.find((a) => a.name === "codex-limit");
  const codexDisabled = accountManager.accounts.find((a) => a.name === "codex-disabled");
  const grokPrimary = accountManager.accounts.find((a) => a.name === "grok-enterprise@private.test");

  claudeAlpha.quota = {
    unified5h: 0.22,
    unified5hReset: now + 3 * 3600_000,
    unified7d: 0.18,
    unified7dReset: now + 4 * 86400_000,
    updatedAt: now,
  };
  claudeExpired.status = "auth";
  claudeExpired.unavailable = "auth";
  claudeExpired.lastError = { reason: "auth", status: 401, error: "HTTP 401 Unauthorized", at: now - 30_000 };
  codexLimit.quota = {
    unified5h: 1.0,
    unified5hReset: now + 2 * 3600_000,
    unified7d: 0.45,
    unified7dReset: now + 3 * 86400_000,
    updatedAt: now,
  };
  codexDisabled.status = "disabled";
  codexDisabled.unavailable = "disabled";
  grokPrimary.quota = { unified5h: 0.12, unified5hReset: now + 3600_000, updatedAt: now };

  const agyAccounts = [
    {
      id: "agy-v29-1",
      email: "agy-ops@google.test",
      name: "AGY Ops Primary",
      enabled: true,
      pinned: false,
      stats: { requests: 12, inputTokens: 2000, outputTokens: 800 },
      diagnostics: {
        routingStatus: "available",
        telemetry: {
          quotaSummary: {
            observedAt: now - 120_000,
            data: [
              { id: "gemini-2.5-pro", displayName: "Gemini 2.5 Pro", groupName: "Gemini", remainingFraction: 0.85, resetAt: now + 3600_000 },
            ],
          },
        },
      },
    },
    {
      id: "agy-v29-2",
      email: "agy-ban@google.test",
      name: "AGY Banned",
      enabled: true,
      pinned: false,
      stats: { requests: 2, inputTokens: 100, outputTokens: 50 },
      diagnostics: {
        routingStatus: "tos_violation",
      },
    },
  ];
  const mockAgyStore = {
    data: { pinned: null },
    list: () => agyAccounts.map((a) => ({ ...a })),
    get: (id) => agyAccounts.find((a) => a.id === id) || null,
    reorder: (order) => {
      const byId = new Map(agyAccounts.map((a) => [a.id, a]));
      const next = order.map((id) => byId.get(id)).filter(Boolean);
      for (const item of agyAccounts) {
        if (!next.includes(item)) next.push(item);
      }
      agyAccounts.splice(0, agyAccounts.length, ...next);
      return true;
    },
  };
  const mockAgyCatalog = {
    list: async () => [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
    accountSummary: () => ({ models: ["gemini-2.5-pro"], available: true, stale: false }),
  };

  const museStore = new MuseAccountStore({
    storagePath: museStoragePath,
    encryptionKeyPath: museKeyPath,
    regions: ["us-east"],
    defaultRegion: "us-east",
  });
  await museStore.addAccount({
    name: "muse-nogd-1",
    email: "muse1@meta.test",
    vpnRegion: "us-east",
  });
  await museStore.saveSession("muse-nogd-1", { cookies: [{ name: "sid", value: "v29-cookie" }] });
  await museStore.recordProbeResult("muse-nogd-1", {
    ok: true,
    state: "healthy",
    connectors: { googleDriveConnected: false },
  });

  const mockMuseVpnGuard = {
    start() {},
    stop() {},
    statusSnapshot: () => ({
      "us-east": { label: "US East", ok: true, country: "US", ip: "198.51.100.10" },
    }),
    probeAllRegions: async () => ({
      "us-east": { label: "US East", ok: true, country: "US", ip: "198.51.100.10" },
    }),
  };

  const clientUsage = new ClientUsageTracker();
  clientUsage.record("v29-station", { inputTokens: 1200, outputTokens: 450 });

  const server = createProxyServer(
    accountManager,
    initialConfig,
    {
      agyStore: mockAgyStore,
      agyPool: { busy: () => 0, stopAll: () => {} },
      agyModels: mockAgyCatalog,
      agyChecks: { start() {}, stop() {}, run: async () => ({ ok: true }) },
      museStore,
      museVpnGuard: mockMuseVpnGuard,
    },
    null,
    clientUsage,
    null,
  );

  let statusRequestCount = 0;
  server.on("request", (req) => {
    if (req.url && req.url.includes("/status")) {
      statusRequestCount += 1;
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let browser = null;
  let browserPid = null;

  t.after(async () => {
    try {
      if (browser) {
        await browser.close();
        browser = null;
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      if (prevConfigEnv === undefined) delete process.env.AGENT_LB_CONFIG;
      else process.env.AGENT_LB_CONFIG = prevConfigEnv;
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  // Seed viewer user via real API before browser starts
  const createViewerRes = await fetch(`${baseUrl}/api/users`, {
    method: "POST",
    headers: { "x-api-key": MASTER_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      username: VIEWER_USER,
      password: VIEWER_PASS,
      clientName: "v29-station",
    }),
  });
  const createViewerBody = await createViewerRes.text();
  assert.equal(createViewerRes.status, 201, `Expected viewer user creation to succeed, got ${createViewerRes.status}: ${createViewerBody}`);

  browser = await launchBrowser({ chromeBin });
  browserPid = browser.pid;
  const browserUserDataDir = browser.userDataDir;
  const page = await browser.openPage();

  return {
    baseUrl,
    page,
    accountManager,
    getStatusRequestCount() {
      return statusRequestCount;
    },
    async waitForNextLivePoll(timeoutMs = 10_000) {
      // Slightly bump quota and invalidate server status cache so the 5s poll() receives 200 (not 304) and re-renders
      claudeAlpha.quota.unified5h = claudeAlpha.quota.unified5h === 0.22 ? 0.23 : 0.22;
      claudeAlpha.quota.updatedAt = Date.now();
      server.invalidateStatusCache?.();
      const startCount = statusRequestCount;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (statusRequestCount > startCount) {
          await new Promise((r) => setTimeout(r, 200));
          return statusRequestCount;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`Timed out waiting for live background poll() after ${timeoutMs}ms`);
    },
    async closeBrowser() {
      if (browser) {
        await browser.close();
        browser = null;
      }
      return { pid: browserPid, userDataDir: browserUserDataDir };
    },
    getBrowserPid() {
      return browserPid;
    },
  };
}

test("dashboard-v29-accounts-e2e: all 4 Phase 38 Chromium CDP E2E flows pass across viewports, themes, keyboard UX, and viewer mode", async (t) => {
  const chromeBin = resolveChromeOrSkip(t);
  if (!chromeBin) return;

  const harness = await startV29E2eHarness(t, chromeBin);
  const { baseUrl, page } = harness;

  await setViewport(page, 1440, 900);
  await page.goto(`${baseUrl}/dashboard`);
  await loginViaApiKey(page);
  await waitForAccountsReady(page);

  // --------------------------------------------------------------------------
  // Flow 1: Collapsed #fleetPolicyPanel + persistence, hidden #bulkActionsBar,
  //         Provider sub-tabs (mouse + CDP Arrow/Home/End + single-provider grid + reload persistence)
  // --------------------------------------------------------------------------
  await t.test("Flow 1: collapsed #fleetPolicyPanel persistence, hidden #bulkActionsBar at 0 selected, and #providerSubTabs mouse + keyboard + persistence", async () => {
    const initial = await page.evaluate(`(() => {
      const panel = document.getElementById("fleetPolicyPanel");
      const body = document.getElementById("fleetPolicyBody");
      const toggleBtn = document.getElementById("btnTogglePolicyPanel");
      const pills = document.getElementById("fleetPolicySummaryPills");
      const bulkBar = document.getElementById("bulkActionsBar");
      return {
        collapsedClass: panel.classList.contains("policy-collapsed"),
        bodyDisplay: getComputedStyle(body).display,
        ariaExpanded: toggleBtn.getAttribute("aria-expanded"),
        pillCount: pills.children.length,
        bulkHiddenClass: bulkBar.classList.contains("is-hidden"),
        bulkDisplay: getComputedStyle(bulkBar).display,
      };
    })()`);
    assert.equal(initial.collapsedClass, true, "#fleetPolicyPanel must start collapsed by default");
    assert.equal(initial.bodyDisplay, "none", "#fleetPolicyBody must be hidden when collapsed");
    assert.equal(initial.ariaExpanded, "false");
    assert.ok(initial.pillCount >= 3, "Collapsed policy panel must show summary pills");
    assert.equal(initial.bulkHiddenClass, true);
    assert.equal(initial.bulkDisplay, "none", "#bulkActionsBar must be display:none when 0 selected");

    // Expand policy panel -> persists across reload -> collapse back -> persists across reload
    await page.click("#btnTogglePolicyPanel");
    await page.waitFor("!document.getElementById('fleetPolicyPanel').classList.contains('policy-collapsed')");
    const expanded = await page.evaluate(`(() => ({
      ariaExpanded: document.getElementById("btnTogglePolicyPanel").getAttribute("aria-expanded"),
      bodyDisplay: getComputedStyle(document.getElementById("fleetPolicyBody")).display,
      ls: localStorage.getItem("agentlb-policy-collapsed"),
    }))()`);
    assert.equal(expanded.ariaExpanded, "true");
    assert.notEqual(expanded.bodyDisplay, "none");
    assert.equal(expanded.ls, "false");

    await page.goto(`${baseUrl}/dashboard`);
    await waitForAccountsReady(page);
    const persistedExpanded = await page.evaluate(`(() => ({
      collapsed: document.getElementById("fleetPolicyPanel").classList.contains("policy-collapsed"),
      ariaExpanded: document.getElementById("btnTogglePolicyPanel").getAttribute("aria-expanded"),
    }))()`);
    assert.equal(persistedExpanded.collapsed, false, "Expanded #fleetPolicyPanel must persist across reload");
    assert.equal(persistedExpanded.ariaExpanded, "true");

    await page.click("#btnTogglePolicyPanel");
    await page.waitFor("document.getElementById('fleetPolicyPanel').classList.contains('policy-collapsed')");

    // Verify provider sub-tab counts & issue badges
    const subtabStats = await page.evaluate(`(() => ({
      allCount: document.getElementById("subtabCountAll").textContent,
      claudeCount: document.getElementById("subtabCountClaude").textContent,
      claudeIssue: document.getElementById("subtabIssueClaude").textContent,
      codexCount: document.getElementById("subtabCountCodex").textContent,
      codexIssue: document.getElementById("subtabIssueCodex").textContent,
      agyCount: document.getElementById("subtabCountAgy").textContent,
      agyIssue: document.getElementById("subtabIssueAgy").textContent,
      grokCount: document.getElementById("subtabCountGrok").textContent,
      museCount: document.getElementById("subtabCountMuse").textContent,
      museIssue: document.getElementById("subtabIssueMuse").textContent,
    }))()`);
    assert.equal(subtabStats.allCount, "9");
    assert.equal(subtabStats.claudeCount, "2");
    assert.equal(subtabStats.claudeIssue, "1");
    assert.equal(subtabStats.codexCount, "3");
    assert.equal(subtabStats.codexIssue, "1");
    assert.equal(subtabStats.agyCount, "2");
    assert.equal(subtabStats.agyIssue, "1");
    assert.equal(subtabStats.grokCount, "1");
    assert.equal(subtabStats.museCount, "1");
    assert.equal(subtabStats.museIssue, "1");

    // Click Codex sub-tab -> full-width single-provider grid & persistence across reload
    await page.click("#subtabProviderCodex");
    await page.waitFor("document.getElementById('tabAccounts').getAttribute('data-active-provider') === 'codex'");
    const codexView = await page.evaluate(`(() => {
      const tab = document.getElementById("tabAccounts");
      const listCodex = document.getElementById("listCodex");
      const colClaude = document.getElementById("colClaude");
      const colCodex = document.getElementById("colCodex");
      return {
        singleClass: tab.classList.contains("provider-view-single"),
        listDisplay: getComputedStyle(listCodex).display,
        colClaudeDisplay: getComputedStyle(colClaude).display,
        colCodexWidth: colCodex.getBoundingClientRect().width,
        gridWidth: document.getElementById("accountsGrid").getBoundingClientRect().width,
        ls: localStorage.getItem("agentlb-accounts-provider"),
      };
    })()`);
    assert.equal(codexView.singleClass, true);
    assert.equal(codexView.listDisplay, "grid", "Single-provider card list must switch to CSS grid");
    assert.equal(codexView.colClaudeDisplay, "none");
    assert.ok(codexView.colCodexWidth >= codexView.gridWidth - 2, "Single-provider column must span full grid width");
    assert.equal(codexView.ls, "codex");

    await page.goto(`${baseUrl}/dashboard`);
    await waitForAccountsReady(page);
    assert.equal(
      await page.evaluate("document.getElementById('tabAccounts').getAttribute('data-active-provider')"),
      "codex",
      "Active provider sub-tab must persist across reload",
    );

    // Real CDP keyboard navigation on #providerSubTabs (ArrowRight / ArrowLeft / Home / End)
    await page.evaluate("document.getElementById('subtabProviderCodex').focus()");
    await dispatchKey(page, "ArrowRight");
    await page.waitFor("document.activeElement && document.activeElement.id === 'subtabProviderAgy'");
    assert.equal(await page.evaluate("document.getElementById('tabAccounts').getAttribute('data-active-provider')"), "agy");

    await dispatchKey(page, "ArrowLeft");
    await page.waitFor("document.activeElement && document.activeElement.id === 'subtabProviderCodex'");
    assert.equal(await page.evaluate("document.getElementById('tabAccounts').getAttribute('data-active-provider')"), "codex");

    await dispatchKey(page, "End");
    await page.waitFor("document.activeElement && document.activeElement.id === 'subtabProviderMuse'");
    assert.equal(await page.evaluate("document.getElementById('tabAccounts').getAttribute('data-active-provider')"), "muse");

    // Wrap around from last visible tab -> All
    await dispatchKey(page, "ArrowRight");
    await page.waitFor("document.activeElement && document.activeElement.id === 'subtabProviderAll'");
    assert.equal(await page.evaluate("document.getElementById('tabAccounts').getAttribute('data-active-provider')"), "all");

    // Verify ArrowRight skips .is-hidden sub-tabs (temporarily mark AGY hidden and step Codex -> Grok)
    await page.evaluate(`(() => {
      document.getElementById("subtabProviderAgy").classList.add("is-hidden");
      document.getElementById("subtabProviderCodex").focus();
    })()`);
    await dispatchKey(page, "ArrowRight");
    await page.waitFor("document.activeElement && document.activeElement.id === 'subtabProviderGrok'");
    await dispatchKey(page, "Home");
    await page.waitFor("document.activeElement && document.activeElement.id === 'subtabProviderAll'");
    await page.evaluate("document.getElementById('subtabProviderAgy').classList.remove('is-hidden')");

    await assertCleanBrowserSecurityState(page, "Flow 1");
  });

  // --------------------------------------------------------------------------
  // Flow 2: '/' shortcut -> search -> focus survival across live poll() ->
  //         status chips + #accountsFilterEmpty + D&D lock (.is-filter-active) -> Escape clear
  // --------------------------------------------------------------------------
  await t.test("Flow 2: '/' shortcut, live search focus survival across poll(), status chips, empty state, D&D lock, and Escape clear", async () => {
    await page.click("#subtabProviderAll");
    await page.waitFor("document.getElementById('tabAccounts').getAttribute('data-active-provider') === 'all'");

    // Focus neutral button, press real CDP '/' -> focuses #accountsSearchInput
    await page.evaluate("document.getElementById('subtabProviderAll').focus()");
    await dispatchKey(page, "Slash");
    await page.waitFor("document.activeElement && document.activeElement.id === 'accountsSearchInput'");

    // Type 'mwapi' via CDP Input.insertText; also confirm '/' inside an <input> is NOT intercepted
    const slashInsideInputAllowed = await page.evaluate(`(() => {
      const ev = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
      return document.getElementById("accountsSearchInput").dispatchEvent(ev);
    })()`);
    assert.equal(slashInsideInputAllowed, true, "'/' inside #accountsSearchInput must not call preventDefault()");
    await page.send("Input.insertText", { text: "mwapi" });
    await page.waitFor("document.getElementById('accountsSearchInput').value === 'mwapi'");

    // Confirm '/' and 'Escape' are ignored by accounts shortcut handler when a modal is open
    await page.click("#btnQuickAddAccount");
    await page.waitFor("getComputedStyle(document.getElementById('modalAddAccount')).display === 'flex'");
    await dispatchKey(page, "Slash");
    assert.notEqual(
      await page.evaluate("document.activeElement ? document.activeElement.id : ''"),
      "accountsSearchInput",
      "'/' must not steal focus to #accountsSearchInput while a modal is open",
    );
    await dispatchKey(page, "Escape");
    await page.waitFor("getComputedStyle(document.getElementById('modalAddAccount')).display === 'none'");
    assert.equal(
      await page.evaluate("document.getElementById('accountsSearchInput').value"),
      "mwapi",
      "Closing a modal with Escape must not clear #accountsSearchInput",
    );
    await page.evaluate("document.getElementById('accountsSearchInput').focus()");

    const filteredBySearch = await page.evaluate(`(() => ({
      clearVisible: !document.getElementById("btnAccountsSearchClear").classList.contains("is-hidden"),
      byokVisible: !document.querySelector('#listCodex .card[data-account-name="codex-byok"]').classList.contains("accounts-filter-hidden"),
      claudeHidden: document.querySelector('#listClaude .card[data-account-name="claude-alpha"]').classList.contains("accounts-filter-hidden"),
      filterActiveClass: document.getElementById("tabAccounts").classList.contains("is-filter-active"),
    }))()`);
    assert.equal(filteredBySearch.clearVisible, true);
    assert.equal(filteredBySearch.byokVisible, true, "BYOK card matching upstreamLabel 'MWAPI Tokyo' must stay visible");
    assert.equal(filteredBySearch.claudeHidden, true);
    assert.equal(filteredBySearch.filterActiveClass, true);

    // Wait for genuine 5s background poll() cycle -> focus & value must survive
    await harness.waitForNextLivePoll();
    const afterPoll = await page.evaluate(`(() => ({
      focusedId: document.activeElement ? document.activeElement.id : "",
      val: document.getElementById("accountsSearchInput").value,
      byokVisible: !document.querySelector('#listCodex .card[data-account-name="codex-byok"]').classList.contains("accounts-filter-hidden"),
      claudeHidden: document.querySelector('#listClaude .card[data-account-name="claude-alpha"]').classList.contains("accounts-filter-hidden"),
    }))()`);
    assert.equal(afterPoll.focusedId, "accountsSearchInput", "Live poll() must never steal focus from #accountsSearchInput");
    assert.equal(afterPoll.val, "mwapi");
    assert.equal(afterPoll.byokVisible, true);
    assert.equal(afterPoll.claudeHidden, true);

    // Press Escape -> clears active search and restores all cards
    await dispatchKey(page, "Escape");
    await page.waitFor("document.getElementById('accountsSearchInput').value === ''");
    assert.equal(
      await page.evaluate("document.getElementById('tabAccounts').classList.contains('is-filter-active')"),
      false,
    );

    // Click status chip #filterChipExpired -> shows expired accounts, locks D&D
    await page.click("#filterChipExpired");
    await page.waitFor("document.getElementById('tabAccounts').classList.contains('is-filter-active')");
    const expiredState = await page.evaluate(`(() => {
      const alpha = document.querySelector('#listClaude .card[data-account-name="claude-alpha"]');
      const expired = document.querySelector('#listClaude .card[data-account-name="claude-expired"]');
      const dragEv = new Event("dragstart", { bubbles: true, cancelable: true });
      const allowed = expired.dispatchEvent(dragEv);
      return {
        pressed: document.getElementById("filterChipExpired").getAttribute("aria-pressed"),
        alphaHidden: alpha.classList.contains("accounts-filter-hidden"),
        expiredVisible: !expired.classList.contains("accounts-filter-hidden"),
        dragAllowed: allowed,
        dragPrevented: dragEv.defaultPrevented,
      };
    })()`);
    assert.equal(expiredState.pressed, "true");
    assert.equal(expiredState.alphaHidden, true);
    assert.equal(expiredState.expiredVisible, true);
    assert.equal(expiredState.dragAllowed, false, "D&D dragstart must be canceled when .is-filter-active");
    assert.equal(expiredState.dragPrevented, true);

    // Search nonexistent text -> #accountsFilterEmpty visible -> click #btnClearAccountsFilters
    await page.fill("#accountsSearchInput", "no-such-account-xyz");
    await page.waitFor("!document.getElementById('accountsFilterEmpty').classList.contains('is-hidden')");
    await page.click("#btnClearAccountsFilters");
    await page.waitFor("document.getElementById('accountsFilterEmpty').classList.contains('is-hidden')");
    assert.equal(await page.evaluate("document.getElementById('tabAccounts').classList.contains('is-filter-active')"), false);

    await assertCleanBrowserSecurityState(page, "Flow 2");
  });

  // --------------------------------------------------------------------------
  // Flow 3: Compact/Detailed density toggle + persistence, unified <details class="card-more-menu">,
  //         polling survival, Escape close returning focus to <summary>, click-outside close
  // --------------------------------------------------------------------------
  await t.test("Flow 3: Compact/Detailed density persistence + unified card-more-menu poll survival, Escape focus return & click-outside", async () => {
    const initialDensity = await page.evaluate(`(() => ({
      compactClass: document.getElementById("tabAccounts").classList.contains("accounts-density-compact"),
      detailedPressed: document.getElementById("btnDensityDetailed").getAttribute("aria-pressed"),
    }))()`);
    assert.equal(initialDensity.compactClass, false);
    assert.equal(initialDensity.detailedPressed, "true");

    await page.click("#btnDensityCompact");
    await page.waitFor("document.getElementById('tabAccounts').classList.contains('accounts-density-compact')");
    assert.equal(await page.evaluate("localStorage.getItem('agentlb-accounts-density')"), "compact");

    // Reload and confirm Compact density persists
    await page.goto(`${baseUrl}/dashboard`);
    await waitForAccountsReady(page);
    const persistedCompact = await page.evaluate(`(() => ({
      compactClass: document.getElementById("tabAccounts").classList.contains("accounts-density-compact"),
      compactPressed: document.getElementById("btnDensityCompact").getAttribute("aria-pressed"),
    }))()`);
    assert.equal(persistedCompact.compactClass, true, "Compact density mode must persist across reload");
    assert.equal(persistedCompact.compactPressed, "true");

    // Switch back to Detailed
    await page.click("#btnDensityDetailed");
    await page.waitFor("!document.getElementById('tabAccounts').classList.contains('accounts-density-compact')");

    // Open <details class="card-more-menu"> on claude-alpha (and verify details modal does NOT open)
    await page.click('#listClaude .card[data-account-name="claude-alpha"] .card-more-summary');
    await page.waitFor("Boolean(document.querySelector('#listClaude .card[data-account-name=\"claude-alpha\"] .card-more-menu[open]'))");
    assert.equal(await page.evaluate("document.getElementById('accountDetailsBackdrop').hidden"), true);

    // Focus an item inside .card-more-body, then wait for genuine 5s background poll() -> menu stays open!
    await page.evaluate(`(() => {
      const btn = document.querySelector('#listClaude .card[data-account-name="claude-alpha"] .card-more-body button');
      if (btn) btn.focus();
    })()`);
    await harness.waitForNextLivePoll();
    const menuAfterPoll = await page.evaluate(`(() => {
      const menu = document.querySelector('#listClaude .card[data-account-name="claude-alpha"] .card-more-menu');
      return { open: Boolean(menu && menu.open) };
    })()`);
    assert.equal(menuAfterPoll.open, true, "<details class='card-more-menu'> must survive live poll()");

    // Press Escape -> closes .card-more-menu and returns focus to its <summary>
    await dispatchKey(page, "Escape");
    await page.waitFor("!document.querySelector('#listClaude .card[data-account-name=\"claude-alpha\"] .card-more-menu').open");
    const focusAfterEsc = await page.evaluate(`(() => {
      const sum = document.querySelector('#listClaude .card[data-account-name="claude-alpha"] .card-more-summary');
      return document.activeElement === sum;
    })()`);
    assert.equal(focusAfterEsc, true, "Escape on open .card-more-menu must return focus to its <summary>");

    // Open again, then click outside (#accountsHeadingTitle) -> closes defensively
    await page.click('#listClaude .card[data-account-name="claude-alpha"] .card-more-summary');
    await page.waitFor("Boolean(document.querySelector('#listClaude .card[data-account-name=\"claude-alpha\"] .card-more-menu[open]'))");
    await page.click("#accountsHeadingTitle");
    await page.waitFor("!document.querySelector('#listClaude .card[data-account-name=\"claude-alpha\"] .card-more-menu').open");

    await assertCleanBrowserSecurityState(page, "Flow 3");
  });

  // --------------------------------------------------------------------------
  // Flow 4: 5 viewports (overflowX <= 0), 375px touch targets >= 44px,
  //         dark/light WCAG AA contrast >= 4.5:1, PL/EN toggle, viewer isolation
  // --------------------------------------------------------------------------
  await t.test("Flow 4: 5 viewports, 375px touch targets >= 44px, dark/light WCAG AA contrast >= 4.5:1, PL/EN parity, and viewer isolation", async () => {
    // 1. 5 viewports overflowX <= 0 + 375px touch targets >= 44px
    for (const [w, h] of [[1440, 900], [1280, 800], [1024, 768], [640, 800], [375, 812]]) {
      await setViewport(page, w, h);
      const vpInfo = await page.evaluate(`(() => {
        const targetW = ${w};
        const sw = document.documentElement.scrollWidth;
        const iw = window.innerWidth;
        const offenders = [];
        for (const node of document.querySelectorAll("*")) {
          const r = node.getBoundingClientRect();
          if (r.width > 0 && r.right > targetW + 1) {
            offenders.push({ tag: node.tagName, id: node.id, cls: typeof node.className === "string" ? node.className : "", right: Math.round(r.right), width: Math.round(r.width) });
            if (offenders.length >= 15) break;
          }
        }
        return { innerWidth: iw, scrollWidth: sw, overflowX: sw - iw, offenders };
      })()`);
      assert.equal(vpInfo.innerWidth, w, `Viewport ${w}x${h} expected innerWidth=${w}, got ${vpInfo.innerWidth} (scrollWidth=${vpInfo.scrollWidth}, offenders=${JSON.stringify(vpInfo.offenders)})`);
      assert.ok(vpInfo.overflowX <= 0, `Viewport ${w}x${h} must have overflowX <= 0, got ${vpInfo.overflowX} (offenders=${JSON.stringify(vpInfo.offenders)})`);
    }

    const mobileTargets = await page.evaluate(`(() => {
      const heights = (sel) => Array.from(document.querySelectorAll(sel))
        .filter((n) => getComputedStyle(n).display !== "none" && n.getBoundingClientRect().width > 0)
        .map((n) => ({ id: n.id || n.className, h: n.getBoundingClientRect().height, w: n.getBoundingClientRect().width }));
      return {
        subtabs: heights("#providerSubTabs .provider-subtab"),
        quickActions: heights("#accountsQuickActions .btn"),
        searchInput: heights("#accountsSearchInput"),
        statusChips: heights("#accountsStatusFilters .status-filter-chip"),
        densityBtns: heights("#accountsDensityToggle .density-btn"),
        policyToggle: heights("#btnTogglePolicyPanel"),
      };
    })()`);
    for (const [group, items] of Object.entries(mobileTargets)) {
      assert.ok(items.length > 0, `Expected visible mobile items in ${group}`);
      for (const item of items) {
        assert.ok(item.h >= 44, `Mobile 375px ${group} (${item.id}) height ${item.h}px must be >= 44px`);
      }
    }

    // 2. Dark & Light WCAG AA contrast >= 4.5:1 on v2.9 controls
    await setViewport(page, 1440, 900);
    for (const theme of ["dark", "light"]) {
      if (theme === "light") {
        await page.click("#btnThemeToggle");
        await page.waitFor("document.documentElement.getAttribute('data-theme') === 'light' && getComputedStyle(document.body).backgroundColor === 'rgb(246, 248, 250)'");
        await new Promise((r) => setTimeout(r, 200));
      } else {
        const cur = await page.evaluate("document.documentElement.getAttribute('data-theme') || 'dark'");
        if (cur !== "dark") {
          await page.click("#btnThemeToggle");
          await page.waitFor("document.documentElement.getAttribute('data-theme') !== 'light' && getComputedStyle(document.body).backgroundColor === 'rgb(13, 17, 23)'");
          await new Promise((r) => setTimeout(r, 200));
        }
      }
      const samples = await page.evaluate(`(() => {
        const sample = (sel) => {
          const node = document.querySelector(sel);
          if (!node) return null;
          const cs = getComputedStyle(node);
          const bgStack = [];
          let cur = node;
          while (cur && cur !== document.documentElement) {
            bgStack.unshift(getComputedStyle(cur).backgroundColor);
            cur = cur.parentElement;
          }
          return { color: cs.color, bgStack, bodyBg: getComputedStyle(document.body).backgroundColor };
        };
        return {
          subtabActive: sample("#subtabProviderAll.active"),
          subtabCountActive: sample("#subtabProviderAll.active .provider-subtab-count"),
          subtabInactive: sample("#subtabProviderClaude"),
          chipActive: sample("#filterChipAll.active"),
          chipCountActive: sample("#filterChipAll.active .status-filter-count"),
          chipInactive: sample("#filterChipHealthy"),
          densityActive: sample("#btnDensityDetailed.active"),
          densityInactive: sample("#btnDensityCompact"),
          searchInput: sample("#accountsSearchInput"),
          quickAddBtn: sample("#btnQuickAddAccount"),
          policyToggle: sample("#btnTogglePolicyPanel"),
          policyPillOn: sample("#fleetPolicySummaryPills .policy-pill.is-on"),
        };
      })()`);
      for (const [name, item] of Object.entries(samples)) {
        assert.ok(item, `Missing contrast sample ${name} in ${theme} theme`);
        const ratio = computeContrastRatio(item.color, item.bgStack, item.bodyBg);
        assert.ok(ratio >= 4.5, `${name} contrast ${ratio.toFixed(2)}:1 must be >= 4.5:1 (${theme})`);
      }
    }
    await page.click("#btnThemeToggle");
    await page.waitFor("document.documentElement.getAttribute('data-theme') !== 'light'");

    // 3. PL <-> EN toggle parity on v2.9 controls
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");
    const enLabels = await page.evaluate(`(() => ({
      subtabAll: document.querySelector("#subtabProviderAll .provider-subtab-label").textContent.trim(),
      compactBtn: document.querySelector("#btnDensityCompact").textContent.trim(),
      detailedBtn: document.querySelector("#btnDensityDetailed").textContent.trim(),
      searchPh: document.getElementById("accountsSearchInput").getAttribute("placeholder"),
    }))()`);
    assert.equal(enLabels.subtabAll, "All");
    assert.equal(enLabels.compactBtn, "Compact");
    assert.equal(enLabels.detailedBtn, "Detailed");
    assert.match(enLabels.searchPh, /Search/i);

    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");

    // 4. Viewer mode isolation: logout admin, log in as viewer user via #loginForm
    await page.click("#btnLogout");
    await page.waitFor("getComputedStyle(document.getElementById('keybox')).display === 'block'");
    const loginViewVisible = await page.evaluate("getComputedStyle(document.getElementById('loginView')).display !== 'none'");
    if (!loginViewVisible) {
      await page.click("#linkBackToPassword");
      await page.waitFor("getComputedStyle(document.getElementById('loginView')).display !== 'none'");
    }
    await page.fill("#loginUser", VIEWER_USER);
    await page.fill("#loginPass", VIEWER_PASS);
    await page.click("#go");
    await page.waitFor(
      "getComputedStyle(document.getElementById('app')).display !== 'none' && document.getElementById('app').classList.contains('is-viewer-mode')",
    );
    await page.waitFor("document.querySelectorAll('#listGrok .card').length >= 1");

    const viewerAudit = await page.evaluate(`(() => {
      const hiddenSelectors = [
        "#fleetPolicyPanel",
        "#bulkActionsBar",
        "#accountsQuickActions",
        "#btnAddClaudeCol",
        "#btnAddCodexCol",
        "#btnAddGrokCol",
        "#btnAgyLogin",
        "#listClaude .card .card-actions",
        "#listClaude .card .card-more-menu",
        "#listClaude .card .drag-handle",
        "#listClaude .card .bulk-account-chk",
        "#listClaude .card .btn-rename",
      ];
      const hiddenOk = hiddenSelectors.every((sel) => {
        const el = document.querySelector(sel);
        return !el || getComputedStyle(el).display === "none";
      });
      const grokName = document.querySelector("#listGrok .card .card-name-text")?.textContent?.trim() || "";
      const bodyText = document.body.textContent || "";
      return {
        hiddenOk,
        grokName,
        leaksSecretName: bodyText.includes("grok-enterprise@private.test") || bodyText.includes("grok-secret@x.test"),
      };
    })()`);
    assert.equal(viewerAudit.hiddenOk, true, "All admin/operator controls must be hidden in viewer mode");
    assert.equal(viewerAudit.grokName, "Grok #1", "Viewer mode must sanitize Grok account label as 'Grok #1'");
    assert.equal(viewerAudit.leaksSecretName, false, "Viewer mode must never leak real account names or emails");

    // Viewer can still switch provider sub-tabs and toggle compact density read-only
    await page.click("#subtabProviderGrok");
    await page.waitFor("document.getElementById('tabAccounts').getAttribute('data-active-provider') === 'grok'");
    await page.click("#btnDensityCompact");
    await page.waitFor("document.getElementById('tabAccounts').classList.contains('accounts-density-compact')");
    await page.click("#btnDensityDetailed");
    await page.click("#subtabProviderAll");
    await page.waitFor("document.getElementById('tabAccounts').getAttribute('data-active-provider') === 'all'");

    await assertCleanBrowserSecurityState(page, "Flow 4 (viewer mode)");
  });

  await assertCleanBrowserSecurityState(page, "Final v2.9 E2E session");

  const closedMeta = await harness.closeBrowser();
  assert.ok(closedMeta, "Expected browser metadata on teardown");
  assert.equal(fs.existsSync(closedMeta.userDataDir), false, "userDataDir must be removed after browser.close()");
  assertProcessGone(harness.getBrowserPid());
});
