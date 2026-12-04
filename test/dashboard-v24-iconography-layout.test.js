import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { AccountManager } from "../src/account-manager.js";
import { AnalyticsStore } from "../src/analytics-store.js";
import { RequestInspector } from "../src/request-inspector.js";
import { createProxyServer } from "../src/server.js";
import { findChromeBinary, launchBrowser } from "./support/cdp-browser.js";

const ROOT = new URL("..", import.meta.url).pathname;
const MASTER_KEY = "v24-icon-layout-master-secret";
const STATION_KEY = "v24-icon-layout-station-secret";
const XSS_PROBE_ACCOUNT_NAME = "<b>xss-probe</b><img src=x onerror=\"window.__xssTriggered=1\">";

const CLIENT_FILES = [
  "src/dashboard/client/01-i18n.js",
  "src/dashboard/client/02-accounts-ui.js",
  "src/dashboard/client/03-auth-and-actions.js",
  "src/dashboard/client/04-agy.js",
  "src/dashboard/client/05-usage-and-chat.js",
  "src/dashboard/client/06-inspector.js",
  "src/dashboard/client/07-analytics.js",
  "src/dashboard/client/08-routing-editor.js",
  "src/dashboard/client/09-alerts-and-bulk.js",
  "src/dashboard/client/10-router-and-boot.js",
];

// All 52 canonical symbols from 12-UI-SPEC.md + ico-save = 53 symbols
const EXPECTED_53_SYMBOLS = [
  "ico-sun",
  "ico-moon",
  "ico-globe",
  "ico-activity",
  "ico-message",
  "ico-zap",
  "ico-refresh",
  "ico-bar-chart",
  "ico-power",
  "ico-log-out",
  "ico-bot",
  "ico-monitor",
  "ico-settings",
  "ico-search",
  "ico-trending-up",
  "ico-compass",
  "ico-bell",
  "ico-scale",
  "ico-info",
  "ico-sparkles",
  "ico-oct-stop",
  "ico-clock",
  "ico-plus",
  "ico-key",
  "ico-lock",
  "ico-book",
  "ico-copy",
  "ico-external",
  "ico-terminal",
  "ico-grid",
  "ico-rocket",
  "ico-check",
  "ico-x",
  "ico-pause",
  "ico-play",
  "ico-trash",
  "ico-edit",
  "ico-pin",
  "ico-broom",
  "ico-alert",
  "ico-credit-card",
  "ico-user",
  "ico-target",
  "ico-list",
  "ico-server",
  "ico-folder",
  "ico-mail",
  "ico-flask",
  "ico-chevron-down",
  "ico-grip",
  "ico-calc",
  "ico-cpu",
  "ico-save",
];

const UI_EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/gu;

function extractDefinedSymbolIds(templateHtml) {
  const ids = new Set();
  for (const match of templateHtml.matchAll(/<symbol\b([^>]*)>/gi)) {
    const attrs = match[1];
    const idMatch = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
    if (idMatch) ids.add(idMatch[1]);
  }
  return ids;
}

function loadI18nDictionary() {
  const i18nSource = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const sandbox = {
    document: {
      documentElement: {
        setAttribute() {},
        lang: "",
      },
      querySelectorAll() {
        return [];
      },
      getElementById() {
        return null;
      },
    },
    localStorage: {
      getItem() {
        return null;
      },
      setItem() {},
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${i18nSource}\nthis.__I18N = I18N;`, sandbox);
  return sandbox.__I18N;
}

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
  const xssTriggered = await page.evaluate("Boolean(window.__xssTriggered)");
  assert.equal(xssTriggered, false, `${contextLabel}: XSS payload must never execute`);
}

async function setViewport(page, width, height) {
  await page.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 640,
  });
  await page.waitFor(`window.innerWidth === ${width}`);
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

async function startIconographyHarness(t, chromeBin) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agentlb-v24-icon-"));
  const configPath = path.join(tmpDir, "config.json");
  const prevConfigEnv = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = configPath;

  const now = Date.now();
  const initialConfig = {
    accounts: [
      {
        id: "acct-claude-primary",
        name: "claude-primary",
        provider: "anthropic",
        type: "api",
        apiKey: "sk-ant-v24-icon-dummy-1",
        priority: 0,
        hasClaudeMax: true,
      },
      {
        id: "acct-claude-xss",
        name: XSS_PROBE_ACCOUNT_NAME,
        provider: "anthropic",
        type: "api",
        apiKey: "sk-ant-v24-icon-dummy-2",
        priority: 1,
      },
      {
        id: "acct-codex-primary",
        name: "codex-primary",
        provider: "codex",
        type: "api",
        apiKey: "sk-proj-v24-icon-dummy-3",
        priority: 0,
        planType: "plus",
      },
    ],
    autoHealthCheck: { enabled: false },
    routes: [
      {
        name: "sonnet",
        match: ["claude-sonnet-*"],
      },
      {
        name: "opus",
        match: ["claude-opus-*"],
      },
    ],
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
          name: "workstation-alpha",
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
    },
  };

  await fsp.writeFile(configPath, JSON.stringify(initialConfig, null, 2), "utf8");

  const accountManager = new AccountManager(
    initialConfig.accounts.map((a) => ({ ...a })),
    0.98,
  );
  accountManager.setAutoDrainMargin(0.05);
  accountManager.setRoutes(initialConfig.routes);

  const claudePrimary = accountManager.accounts[0];
  const codexPrimary = accountManager.accounts[2];

  claudePrimary.hasClaudeMax = true;
  claudePrimary.quota = {
    unified5h: 0.34,
    unified5hReset: now + 3 * 3600_000,
    unified7d: 0.28,
    unified7dReset: now + 4 * 24 * 3600_000,
    updatedAt: now,
  };

  codexPrimary.planType = "plus";
  codexPrimary.quota = {
    unified5h: 0.42,
    unified5hReset: now + 2 * 3600_000,
    unified7d: 0.31,
    unified7dReset: now + 3 * 24 * 3600_000,
    updatedAt: now,
  };

  accountManager.updateUsage(0, 1800, 620);
  accountManager.recordTokenUsage(
    0,
    "sess-icon-001",
    "claude-sonnet-4-5",
    { input_tokens: 1800, output_tokens: 620, cache_read_input_tokens: 1500 },
    { client: "workstation-alpha", sessionTitle: "SVG iconography audit", project: "agent-lb" },
  );
  accountManager.updateUsage(2, 950, 380);
  accountManager.recordTokenUsage(
    2,
    "sess-icon-002",
    "gpt-5.3-codex",
    { input_tokens: 950, output_tokens: 380 },
    { client: "workstation-alpha", sessionTitle: "Mobile layout audit", project: "agent-lb" },
  );

  const analyticsStore = new AnalyticsStore();
  for (let i = 1; i <= 4; i += 1) {
    const ts = now - i * 15 * 60_000;
    analyticsStore.recordRequest({
      ts,
      account: claudePrimary.name,
      client: "workstation-alpha",
      provider: "anthropic",
      status: 200,
      ttftMs: 220 + i * 25,
      inputTokens: 1200 * i,
      outputTokens: 400 * i,
    });
    analyticsStore.recordQuota({
      ts,
      account: claudePrimary.name,
      utilization: 0.3 + i * 0.04,
    });
  }

  const requestInspector = new RequestInspector({ heartbeatMs: 10_000 });
  requestInspector.record({
    reqId: "req-icon-1",
    method: "POST",
    path: "/v1/messages",
    client: "workstation-alpha",
    provider: "anthropic",
    requestedModel: "claude-sonnet-4-5",
    finalModel: "claude-sonnet-4-5",
    account: claudePrimary.name,
    status: 200,
    ttftMs: 210,
    durationMs: 740,
    inputTokens: 320,
    outputTokens: 140,
  });

  const agyAccount = {
    id: "agy-icon-1",
    email: "icon-verification-agy@example.com",
    name: "AGY Iconography Primary",
    enabled: true,
    modelCatalog: {
      available: true,
      stale: false,
      models: ["gemini-3.8-flash-high", "gemini-4-argon-medium", "gemini-4-carbon-low"],
    },
    diagnostics: {
      status: "available",
      checkedAt: now,
      telemetry: {
        plan: { observedAt: now, stale: false, data: { label: "Google AI Pro", tierId: "pro" } },
        models: {
          observedAt: now,
          stale: false,
          data: [
            { id: "gemini-3.8-flash-high", displayName: "Gemini 3.8 Flash High", remainingFraction: 0.88, resetAt: now + 3 * 3600_000 },
            { id: "gemini-4-argon-medium", displayName: "Gemini 4 Argon Medium", remainingFraction: 0.76, resetAt: now + 3 * 3600_000 },
            { id: "gemini-4-carbon-low", displayName: "Gemini 4 Carbon Low", remainingFraction: 0.65, resetAt: now + 3 * 3600_000 },
          ],
        },
        quotaSummary: {
          observedAt: now,
          stale: false,
          data: [
            { id: "gemini-weekly", groupName: "Gemini", displayName: "Weekly Limit Remaining", remainingFraction: 0.84, resetAt: now + 5 * 24 * 3600_000 },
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
        [agyAccount.id, { available: true, stale: false, models: ["gemini-3.8-flash-high", "gemini-4-argon-medium", "gemini-4-carbon-low"] }],
      ]),
  };
  const agyChecks = {
    async run() {
      return { busy: false, checked: 1, discarded: 0, failed: 0 };
    },
  };

  const server = createProxyServer(accountManager, initialConfig, {
    agyStore,
    agyPool,
    agyModels,
    agyChecks,
    requestInspector,
    analyticsStore,
    allowLoopbackAlertWebhooks: true,
    probeAccount: async () => ({ ok: true, mocked: true }),
    sendAlertMail: async () => ({ ok: true }),
    sendAlertWebhook: async () => ({ ok: true, status: 200 }),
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
      page,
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

// ============================================================================
// GROUP A: Static Iconography, Sprite, Favicon, Emoji & i18n Audits
// ============================================================================

test("UIX-01 static: template.html defines >= 53 inline SVG symbols (52 UI-SPEC + ico-save), hidden sprite without style=, zero xlink:href, and zero external URLs", () => {
  const templateHtml = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");

  const spriteMatch = templateHtml.match(/<svg\b[^>]*class="ico-sprite"[^>]*>/i);
  assert.ok(spriteMatch, 'template.html must declare <svg class="ico-sprite" hidden aria-hidden="true">');
  assert.match(spriteMatch[0], /\bhidden\b/i, "ico-sprite must use hidden attribute");
  assert.match(spriteMatch[0], /\baria-hidden="true"/i, 'ico-sprite must set aria-hidden="true"');
  assert.doesNotMatch(spriteMatch[0], /\bstyle\s*=/i, "ico-sprite must not use inline style= attribute");

  const definedSymbols = extractDefinedSymbolIds(templateHtml);
  assert.ok(
    definedSymbols.size >= 53,
    `Expected >= 53 SVG <symbol id="ico-..."> definitions in template.html, got ${definedSymbols.size}`,
  );
  for (const symbolId of EXPECTED_53_SYMBOLS) {
    assert.ok(definedSymbols.has(symbolId), `Missing canonical SVG symbol definition: #${symbolId}`);
  }

  for (const match of templateHtml.matchAll(/<symbol\b[^>]*>([\s\S]*?)<\/symbol>/gi)) {
    assert.match(match[0], /viewBox="0 0 24 24"/, `Expected viewBox="0 0 24 24" on ${match[0].slice(0, 80)}`);
    assert.doesNotMatch(match[0], /(?:https?:|\/\/|data:)/i, `External or data URL forbidden inside <symbol>: ${match[0].slice(0, 80)}`);
  }

  assert.equal(templateHtml.includes("xlink:href"), false, "template.html must not use deprecated xlink:href");
  for (const match of templateHtml.matchAll(/<use\b([^>]*)>/gi)) {
    const attrs = match[1];
    assert.doesNotMatch(attrs, /(?:https?:|\/\/|data:)/i, `External or data URL forbidden inside <use>: ${match[0]}`);
    assert.match(attrs, /\bhref="#ico-[a-z0-9-]+"/, `<use> must reference same-document #ico-* fragment: ${match[0]}`);
  }

  for (const rel of CLIENT_FILES) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(src.includes("xlink:href"), false, `${rel} must not use deprecated xlink:href`);
  }
});

test("UIX-01 static: zero broken <use href='#ico-...'> in template.html and zero broken svgIcon()/setBtnIconLabel()/agyIconButton() refs in client modules 01..10", () => {
  const templateHtml = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");
  const definedSymbols = extractDefinedSymbolIds(templateHtml);

  const brokenTemplateRefs = [];
  for (const match of templateHtml.matchAll(/<use\b[^>]*\bhref="#(ico-[a-z0-9-]+)"/gi)) {
    const refId = match[1];
    if (!definedSymbols.has(refId)) {
      brokenTemplateRefs.push(refId);
    }
  }
  assert.deepEqual(brokenTemplateRefs, [], `Broken <use href> symbol references in template.html: ${brokenTemplateRefs.join(", ")}`);

  const brokenClientRefs = [];
  const checkIconName = (rel, rawName, context) => {
    const symId = rawName.startsWith("ico-") ? rawName : `ico-${rawName}`;
    if (!definedSymbols.has(symId)) {
      brokenClientRefs.push(`${rel}: ${context} -> #${symId}`);
    }
  };

  for (const rel of CLIENT_FILES) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");

    // Direct svgIcon('name', ...) or svgIcon(cond ? 'a' : 'b', ...)
    for (const match of src.matchAll(/\bsvgIcon\s*\(\s*([^,)\n]+)/g)) {
      const firstArg = match[1].trim();
      for (const lit of firstArg.matchAll(/['"]([a-z0-9-]+)['"]/g)) {
        checkIconName(rel, lit[1], `svgIcon(${firstArg})`);
      }
    }

    // setBtnIconLabel(btn, 'name', ...) or setBtnIconLabel(btn, cond ? 'a' : 'b', ...)
    for (const match of src.matchAll(/\bsetBtnIconLabel\s*\(\s*[^,]+,\s*([^,)\n]+)/g)) {
      const iconArg = match[1].trim();
      for (const lit of iconArg.matchAll(/['"]([a-z0-9-]+)['"]/g)) {
        checkIconName(rel, lit[1], `setBtnIconLabel(..., ${iconArg})`);
      }
    }

    // agyIconButton(label, title, onClick, extraClass, 'iconName')
    for (const match of src.matchAll(/\bagyIconButton\s*\(([^;]+)\)/g)) {
      const args = match[1];
      const trailingIcon = args.match(/,\s*['"]([a-z0-9-]+)['"]\s*$/);
      if (trailingIcon) {
        checkIconName(rel, trailingIcon[1], `agyIconButton(..., '${trailingIcon[1]}')`);
      }
    }

    // Direct #ico-... fragment strings
    for (const match of src.matchAll(/['"]#(ico-[a-z0-9-]+)['"]/g)) {
      checkIconName(rel, match[1], `literal #${match[1]}`);
    }
  }

  assert.deepEqual(brokenClientRefs, [], `Broken client SVG icon references:\n${brokenClientRefs.join("\n")}`);
});

test("UIX-01 static: geometric data:image/svg+xml favicon has zero emoji glyphs, and zero data-i18n attributes sit directly on SVG or .status-dot parent elements", () => {
  const templateHtml = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");

  const faviconMatch = templateHtml.match(/<link\s+rel="icon"\s+href="([^"]+)"/i);
  assert.ok(faviconMatch, 'template.html must define <link rel="icon" href="...">');
  const faviconHref = faviconMatch[1];
  assert.ok(faviconHref.startsWith("data:image/svg+xml,"), "Favicon must use inline data:image/svg+xml");
  assert.match(faviconHref, /%3Cpath\b|<path\b/i, "Favicon must contain geometric SVG <path> vectors");
  assert.equal(faviconHref.includes("\u2696"), false, "Favicon must not contain raw scale emoji U+2696");
  assert.equal(faviconHref.includes("\uFE0F"), false, "Favicon must not contain emoji variation selector U+FE0F");
  assert.equal(UI_EMOJI_RE.test(decodeURIComponent(faviconHref)), false, "Decoded favicon must contain zero emoji glyphs");
  UI_EMOJI_RE.lastIndex = 0;

  // Verify zero elements place data-i18n="..." directly on an element containing <svg> or status-dot
  const collisions = [];
  const openTagRe = /<([a-z0-9]+)\b([^>]*\bdata-i18n="([^"]+)"[^>]*)>/gi;
  for (const match of templateHtml.matchAll(openTagRe)) {
    const tag = match[1].toLowerCase();
    const key = match[3];
    const startIdx = match.index + match[0].length;
    if (["input", "img", "br", "hr", "meta", "link"].includes(tag)) continue;

    // Scan balanced tags of the same tagName to extract innerHTML of this element
    const nestedRe = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi");
    nestedRe.lastIndex = startIdx;
    let depth = 1;
    let endIdx = -1;
    let innerMatch;
    while ((innerMatch = nestedRe.exec(templateHtml)) !== null) {
      if (innerMatch[0].startsWith("</")) {
        depth -= 1;
        if (depth === 0) {
          endIdx = innerMatch.index;
          break;
        }
      } else if (!innerMatch[0].endsWith("/>")) {
        depth += 1;
      }
    }
    assert.ok(endIdx >= startIdx, `Could not find closing </${tag}> for data-i18n="${key}"`);
    const inner = templateHtml.slice(startIdx, endIdx);
    if (/<svg\b/i.test(inner) || /\bstatus-dot\b/.test(inner)) {
      collisions.push(`<${tag} data-i18n="${key}">`);
    }
  }
  assert.deepEqual(
    collisions,
    [],
    `data-i18n must never sit directly on a parent containing <svg> or .status-dot (would wipe icons on language toggle): ${collisions.join(", ")}`,
  );
});

test("UIX-01 & UIX-02 static: 01-i18n.js enforces 100% PL/EN key parity with Phase 12 keys and zero raw UI emojis in I18N values or template.html", () => {
  const I18N = loadI18nDictionary();
  assert.ok(I18N && I18N.pl && I18N.en, "01-i18n.js must expose I18N.pl and I18N.en");

  const plKeys = Object.keys(I18N.pl).sort();
  const enKeys = Object.keys(I18N.en).sort();
  assert.deepEqual(plKeys, enKeys, "I18N.pl and I18N.en must have 100% key parity");

  const requiredPhase12Keys = [
    "routesShowTable",
    "routesHideTable",
    "headerGroupPrimary",
    "headerGroupOps",
    "headerGroupUtility",
  ];
  for (const key of requiredPhase12Keys) {
    assert.ok(typeof I18N.pl[key] === "string" && I18N.pl[key].trim().length > 0, `Missing I18N.pl.${key}`);
    assert.ok(typeof I18N.en[key] === "string" && I18N.en[key].trim().length > 0, `Missing I18N.en.${key}`);
  }

  const emojiHits = [];
  for (const lang of ["pl", "en"]) {
    for (const key of plKeys) {
      const val = I18N[lang][key];
      const matches = val.match(UI_EMOJI_RE);
      if (matches && matches.length > 0) {
        emojiHits.push(`I18N.${lang}.${key}: ${matches.join(" ")} (${val.slice(0, 60)})`);
      }
    }
  }
  assert.deepEqual(emojiHits, [], `Raw UI emoji glyphs found in 01-i18n.js:\n${emojiHits.join("\n")}`);

  const templateHtml = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");
  const templateEmojiHits = [];
  templateHtml.split("\n").forEach((line, idx) => {
    const matches = line.match(UI_EMOJI_RE);
    if (matches && matches.length > 0) {
      templateEmojiHits.push(`template.html:${idx + 1}: ${matches.join(" ")}`);
    }
  });
  assert.deepEqual(templateEmojiHits, [], `Raw UI emoji glyphs found in template.html:\n${templateEmojiHits.join("\n")}`);
});

// ============================================================================
// GROUP B: Headless Chromium CDP Backstops (All 7 UI-SPEC Backstops)
// ============================================================================

test("dashboard-v24-iconography-layout: headless Chromium CDP verifies all 7 UI-SPEC Phase 12 backstops (SVG icons, 3-cluster header, collapsed ROUTING, mobile 1-row nav, 44px touch targets, XSS-safe DOM, 0 CSP/console errors)", async (t) => {
  const chromeBin = resolveChromeOrSkip(t);
  if (!chromeBin) return;

  const harness = await startIconographyHarness(t, chromeBin);
  const { base, page } = harness;

  await setViewport(page, 1440, 900);
  await page.goto(`${base}/dashboard`);
  await loginViaApiKey(page);
  await page.waitFor("Boolean(document.querySelector('#listClaude .card'))");
  await page.waitFor("Boolean(document.querySelector('#listCodex .card'))");
  await page.waitFor("Boolean(document.querySelector('#listAgy .agy-card'))");
  await page.waitFor("document.querySelectorAll('#routesSummaryChips .routes-chip').length >= 1");

  // --------------------------------------------------------------------------
  // Backstop 1 (E1 populated): SVG non-zero bbox, currentColor stroke, zero
  // tofu emoji glyphs, PL/EN toggle icon survival, and icon-only aria-labels
  // --------------------------------------------------------------------------
  await t.test("Backstop 1 (E1 populated): dark/light themes + PL/EN toggles render non-zero currentColor SVG icons, zero UI emojis, icon survival across toggles, and aria-label on all icon-only buttons", async () => {
    await setViewport(page, 1440, 900);

    const auditIconSurface = async (label) => {
      const result = await page.evaluate(`(() => {
        const emojiRe = /[\\p{Extended_Pictographic}\\u{1F1E6}-\\u{1F1FF}]/gu;
        const regions = {
          tabs: document.getElementById('mainNavTabs'),
          header: document.querySelector('.header-actions'),
          policy: document.getElementById('fleetPolicyPanel'),
          cards: document.getElementById('accountsGrid'),
        };

        const regionStats = {};
        const zeroBboxSvgs = [];
        const badStrokeSvgs = [];
        const emojiFound = [];

        for (const [name, root] of Object.entries(regions)) {
          if (!root) {
            regionStats[name] = { svgCount: 0, textLen: 0 };
            continue;
          }
          const svgs = Array.from(root.querySelectorAll('svg.ico')).filter((svg) => {
            const st = getComputedStyle(svg);
            if (st.display === 'none' || st.visibility === 'hidden') return false;
            let p = svg.parentElement;
            while (p) {
              const pst = getComputedStyle(p);
              if (pst.display === 'none' || pst.visibility === 'hidden') return false;
              p = p.parentElement;
            }
            return true;
          });

          for (const svg of svgs) {
            const r = svg.getBoundingClientRect();
            const st = getComputedStyle(svg);
            if (r.width < 12 || r.height < 12) {
              zeroBboxSvgs.push({ region: name, w: r.width, h: r.height, href: svg.querySelector('use')?.getAttribute('href') || '' });
            }
            if (!st.stroke || st.stroke === 'none' || st.stroke !== st.color) {
              badStrokeSvgs.push({ region: name, stroke: st.stroke, color: st.color, href: svg.querySelector('use')?.getAttribute('href') || '' });
            }
          }

          const visibleText = (root.innerText || root.textContent || '');
          const matches = visibleText.match(emojiRe);
          if (matches && matches.length > 0) {
            emojiFound.push({ region: name, matches: Array.from(new Set(matches)) });
          }

          regionStats[name] = { svgCount: svgs.length, textLen: visibleText.trim().length };
        }

        const statusDots = Array.from(document.querySelectorAll('#accountsGrid .status-dot')).map((dot) => {
          const r = dot.getBoundingClientRect();
          return { w: r.width, h: r.height, bg: getComputedStyle(dot).backgroundColor };
        });

        const unnamedIconOnlyButtons = [];
        const visibleButtons = Array.from(document.querySelectorAll('#app button')).filter((btn) => {
          const r = btn.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          let p = btn;
          while (p) {
            const st = getComputedStyle(p);
            if (st.display === 'none' || st.visibility === 'hidden') return false;
            p = p.parentElement;
          }
          return true;
        });

        for (const btn of visibleButtons) {
          const hasSvg = Boolean(btn.querySelector('svg.ico'));
          const text = (btn.textContent || '').trim();
          if (hasSvg && text.length === 0) {
            const aria = (btn.getAttribute('aria-label') || '').trim();
            if (!aria) {
              unnamedIconOnlyButtons.push({ id: btn.id || '', cls: btn.className || '', title: btn.title || '' });
            }
          }
        }

        return {
          theme: document.documentElement.getAttribute('data-theme') || 'dark',
          lang: document.documentElement.lang || '',
          tabAccountsLabel: (document.querySelector('#tabBtnAccounts [data-i18n]')?.textContent || '').trim(),
          regionStats,
          zeroBboxSvgs,
          badStrokeSvgs,
          emojiFound,
          statusDots,
          unnamedIconOnlyButtons,
        };
      })()`);

      assert.ok(result.regionStats.tabs.svgCount >= 7, `${label}: expected >= 7 visible SVGs in #mainNavTabs, got ${result.regionStats.tabs.svgCount}`);
      assert.ok(result.regionStats.header.svgCount >= 8, `${label}: expected >= 8 visible SVGs in .header-actions, got ${result.regionStats.header.svgCount}`);
      assert.ok(result.regionStats.policy.svgCount >= 5, `${label}: expected >= 5 visible SVGs in #fleetPolicyPanel, got ${result.regionStats.policy.svgCount}`);
      assert.ok(result.regionStats.cards.svgCount >= 6, `${label}: expected >= 6 visible SVGs in #accountsGrid, got ${result.regionStats.cards.svgCount}`);
      assert.deepEqual(result.zeroBboxSvgs, [], `${label}: all visible <svg class="ico"> must have >= 12×12 bbox`);
      assert.deepEqual(result.badStrokeSvgs, [], `${label}: all visible <svg class="ico"> must inherit currentColor stroke`);
      assert.deepEqual(result.emojiFound, [], `${label}: zero raw UI emojis may remain in visible UI text`);
      assert.ok(result.statusDots.length >= 3, `${label}: expected >= 3 provider .status-dot indicators`);
      for (const dot of result.statusDots) {
        assert.ok(dot.w >= 8 && dot.h >= 8, `${label}: .status-dot must be >= 8×8, got ${dot.w}×${dot.h}`);
        assert.notEqual(dot.bg, "rgba(0, 0, 0, 0)", `${label}: .status-dot must have resolved semantic background color`);
      }
      assert.deepEqual(
        result.unnamedIconOnlyButtons,
        [],
        `${label}: every visible icon-only button must have a non-empty aria-label`,
      );
      return result;
    };

    const darkPl = await auditIconSurface("dark/PL");

    // Toggle PL -> EN and confirm label updates while preserving all SVG icons
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");
    const darkEn = await auditIconSurface("dark/EN");
    assert.notEqual(darkEn.tabAccountsLabel, darkPl.tabAccountsLabel, "PL->EN toggle must update <span data-i18n> label");
    assert.equal(darkEn.regionStats.tabs.svgCount, darkPl.regionStats.tabs.svgCount, "PL->EN toggle must not wipe tab SVGs");
    assert.equal(darkEn.regionStats.header.svgCount, darkPl.regionStats.header.svgCount, "PL->EN toggle must not wipe header SVGs");
    assert.equal(darkEn.regionStats.policy.svgCount, darkPl.regionStats.policy.svgCount, "PL->EN toggle must not wipe policy SVGs");

    // Toggle Dark -> Light in EN
    await page.click("#btnThemeToggle");
    await page.waitFor("document.documentElement.getAttribute('data-theme') === 'light'");
    await auditIconSurface("light/EN");

    // Toggle EN -> PL in Light
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");
    const lightPl = await auditIconSurface("light/PL");
    assert.equal(lightPl.tabAccountsLabel, darkPl.tabAccountsLabel, "EN->PL toggle must restore Polish <span data-i18n> label");

    // Restore Dark theme cleanly
    await page.click("#btnThemeToggle");
    await page.waitFor("document.documentElement.getAttribute('data-theme') !== 'light'");
    await assertCleanBrowserSecurityState(page, "Backstop 1 (E1 populated)");
  });

  // --------------------------------------------------------------------------
  // Backstop 2 (E2 overflow): 3-cluster .header-actions, .header-sep hiding at
  // <= 1024px, zero horizontal overflow, >= 36px desktop / >= 44px mobile btns
  // --------------------------------------------------------------------------
  await t.test("Backstop 2 (E2 overflow): 3-cluster .header-actions renders cleanly at 1440/768/375px with .header-sep hidden <= 1024px and 36px/44px button touch targets", async () => {
    for (const [width, height] of [
      [1440, 900],
      [768, 1024],
      [375, 812],
    ]) {
      await setViewport(page, width, height);
      const headerAudit = await page.evaluate(`(() => {
        const primary = document.querySelector('.header-actions .header-group-primary');
        const ops = document.querySelector('.header-actions .header-group-ops');
        const utility = document.querySelector('.header-actions .header-group-utility');
        const seps = Array.from(document.querySelectorAll('.header-actions .header-sep')).map((s) => ({
          display: getComputedStyle(s).display,
          width: s.getBoundingClientRect().width,
        }));
        const buttons = Array.from(document.querySelectorAll('.header-actions .btn')).map((b) => {
          const r = b.getBoundingClientRect();
          return { id: b.id, height: r.height, width: r.width, right: r.right };
        });
        return {
          hasClusters: Boolean(primary && ops && utility),
          primaryAria: primary?.getAttribute('aria-label') || '',
          opsAria: ops?.getAttribute('aria-label') || '',
          utilityAria: utility?.getAttribute('aria-label') || '',
          seps,
          buttons,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          innerWidth: window.innerWidth,
        };
      })()`);

      assert.equal(headerAudit.hasClusters, true, `${width}px: expected all 3 .header-group clusters`);
      assert.ok(headerAudit.primaryAria.length > 0 && headerAudit.opsAria.length > 0 && headerAudit.utilityAria.length > 0, `${width}px: header clusters must have aria-label`);
      assert.equal(headerAudit.seps.length, 2, `${width}px: expected 2 .header-sep dividers`);
      assert.ok(headerAudit.overflowX <= 0, `${width}px: expected overflowX <= 0, got ${headerAudit.overflowX}`);
      assert.equal(headerAudit.buttons.length, 8, `${width}px: expected 8 buttons in .header-actions`);

      if (width > 1024) {
        for (const sep of headerAudit.seps) {
          assert.notEqual(sep.display, "none", `${width}px: .header-sep must be visible at > 1024px`);
        }
      } else {
        for (const sep of headerAudit.seps) {
          assert.equal(sep.display, "none", `${width}px: .header-sep must be hidden (display:none) at <= 1024px`);
        }
      }

      const minHeight = width <= 640 ? 44 : 36;
      for (const btn of headerAudit.buttons) {
        assert.ok(
          btn.height >= minHeight - 0.5,
          `${width}px: header button #${btn.id} height ${btn.height.toFixed(1)}px < ${minHeight}px`,
        );
        assert.ok(
          btn.right <= headerAudit.innerWidth + 1,
          `${width}px: header button #${btn.id} right edge ${btn.right.toFixed(1)}px overflows viewport ${headerAudit.innerWidth}px`,
        );
      }
    }

    await setViewport(page, 1440, 900);
    await assertCleanBrowserSecurityState(page, "Backstop 2 (E2 overflow)");
  });

  // --------------------------------------------------------------------------
  // Backstop 3 (E3 populated): #routesDetails collapsed by default on 1440 &
  // 768 with live #routesSummaryChips, #mainNavTabs + #tabAccounts above the
  // fold, and clicking summary expands #routes and swaps toggle label
  // --------------------------------------------------------------------------
  await t.test("Backstop 3 (E3 populated): #routesDetails defaults collapsed (~36-44px bar) with live chips, keeps tabs & accounts above the fold at 1440/768px, and toggles #routes cleanly", async () => {
    for (const [width, height] of [
      [1440, 900],
      [768, 1024],
    ]) {
      await setViewport(page, width, height);
      await page.evaluate("window.scrollTo(0, 0)");

      const collapsed = await page.evaluate(`(() => {
        const wrap = document.getElementById('routesWrap');
        const details = document.getElementById('routesDetails');
        const summary = details ? details.querySelector('summary') : null;
        const chips = Array.from(document.querySelectorAll('#routesSummaryChips .routes-chip')).map((c) => (c.textContent || '').trim());
        const toggleLabel = (document.querySelector('#routesDetails .routes-toggle-label')?.textContent || '').trim();
        const detailsRect = details ? details.getBoundingClientRect() : null;
        const navRect = document.getElementById('mainNavTabs')?.getBoundingClientRect() || null;
        const tabAccountsRect = document.getElementById('tabAccounts')?.getBoundingClientRect() || null;
        const gridRect = document.getElementById('accountsGrid')?.getBoundingClientRect() || null;
        const routesEl = document.getElementById('routes');
        const routesVisible = routesEl
          ? (typeof routesEl.checkVisibility === 'function'
            ? routesEl.checkVisibility({ contentVisibilityAuto: true })
            : routesEl.getBoundingClientRect().height > 0)
          : false;
        return {
          wrapDisplay: wrap ? getComputedStyle(wrap).display : 'none',
          isOpen: Boolean(details && details.open),
          detailsHeight: detailsRect ? detailsRect.height : 0,
          summaryHeight: summary ? summary.getBoundingClientRect().height : 0,
          chips,
          toggleLabel,
          navTop: navRect ? navRect.top : 9999,
          tabAccountsTop: tabAccountsRect ? tabAccountsRect.top : 9999,
          gridTop: gridRect ? gridRect.top : 9999,
          routesVisible,
          viewportHeight: window.innerHeight,
        };
      })()`);

      assert.notEqual(collapsed.wrapDisplay, "none", `${width}px: #routesWrap should be visible when accounts exist`);
      assert.equal(collapsed.isOpen, false, `${width}px: #routesDetails must be collapsed by default`);
      assert.ok(collapsed.chips.length >= 2, `${width}px: expected >= 2 live chips in #routesSummaryChips, got ${JSON.stringify(collapsed.chips)}`);
      const maxBarHeight = width >= 1440 ? 52 : 84;
      assert.ok(
        collapsed.detailsHeight >= 32 && collapsed.detailsHeight <= maxBarHeight,
        `${width}px: collapsed #routesDetails height ${collapsed.detailsHeight.toFixed(1)}px expected within 32..${maxBarHeight}px`,
      );
      assert.equal(collapsed.routesVisible, false, `${width}px: #routes table must be hidden while collapsed`);
      assert.ok(
        collapsed.navTop < collapsed.viewportHeight,
        `${width}px: #mainNavTabs (top=${collapsed.navTop}) must appear above the fold (< ${collapsed.viewportHeight})`,
      );
      assert.ok(
        collapsed.tabAccountsTop < collapsed.viewportHeight && collapsed.gridTop < collapsed.viewportHeight,
        `${width}px: #tabAccounts (top=${collapsed.tabAccountsTop}) and #accountsGrid (top=${collapsed.gridTop}) must appear above the fold (< ${collapsed.viewportHeight})`,
      );

      // Click summary to expand and wait for Chromium to flush ::details-content layout
      await page.click("#routesDetails > summary");
      await page.waitFor(
        "document.getElementById('routesDetails')?.open === true && document.getElementById('routesDetails').getBoundingClientRect().height > 100 && (typeof document.getElementById('routes')?.checkVisibility !== 'function' || document.getElementById('routes').checkVisibility({ contentVisibilityAuto: true }) === true)",
      );

      const expanded = await page.evaluate(`(() => {
        const details = document.getElementById('routesDetails');
        const toggleLabel = (document.querySelector('#routesDetails .routes-toggle-label')?.textContent || '').trim();
        const rows = document.querySelectorAll('#routes tr').length;
        const routesEl = document.getElementById('routes');
        const routesVisible = routesEl
          ? (typeof routesEl.checkVisibility === 'function'
            ? routesEl.checkVisibility({ contentVisibilityAuto: true })
            : routesEl.getBoundingClientRect().height > 0)
          : false;
        const detailsRect = details ? details.getBoundingClientRect() : { height: 0 };
        const tableRect = routesEl ? routesEl.getBoundingClientRect() : { height: 0, width: 0 };
        return {
          isOpen: Boolean(details && details.open),
          toggleLabel,
          rows,
          routesVisible,
          detailsHeight: detailsRect.height,
          tableHeight: tableRect.height,
        };
      })()`);

      assert.equal(expanded.isOpen, true, `${width}px: clicking summary must expand #routesDetails`);
      assert.equal(expanded.routesVisible, true, `${width}px: #routes table must become visible when expanded`);
      assert.ok(expanded.rows >= 2, `${width}px: expanded #routes table must show >= 2 rows, got ${expanded.rows}`);
      assert.ok(expanded.tableHeight > 40, `${width}px: expanded #routes table must have visible height`);
      assert.ok(
        expanded.detailsHeight > collapsed.detailsHeight + 40,
        `${width}px: expanded #routesDetails (${expanded.detailsHeight.toFixed(1)}px) must grow beyond collapsed height (${collapsed.detailsHeight.toFixed(1)}px)`,
      );
      assert.notEqual(
        expanded.toggleLabel,
        collapsed.toggleLabel,
        `${width}px: .routes-toggle-label must swap on expand (${collapsed.toggleLabel} -> ${expanded.toggleLabel})`,
      );

      // Collapse again cleanly for next viewport
      await page.click("#routesDetails > summary");
      await page.waitFor("document.getElementById('routesDetails')?.open === false");
    }

    await setViewport(page, 1440, 900);
    await assertCleanBrowserSecurityState(page, "Backstop 3 (E3 populated)");
  });

  // --------------------------------------------------------------------------
  // Backstop 4 (E3 overflow): Expanded #routesDetails on tablet (768) and
  // mobile (375) scrolls inside .routes-table-body with overflowX <= 0
  // --------------------------------------------------------------------------
  await t.test("Backstop 4 (E3 overflow): expanded #routesDetails on 768×1024 and 375×812 scrolls inside .routes-table-body while document overflowX <= 0", async () => {
    const alreadyOpen = await page.evaluate("Boolean(document.getElementById('routesDetails')?.open)");
    if (!alreadyOpen) {
      await page.click("#routesDetails > summary");
    }
    await page.waitFor("document.getElementById('routesDetails')?.open === true");

    for (const [width, height] of [
      [768, 1024],
      [375, 812],
    ]) {
      await setViewport(page, width, height);
      const scrollAudit = await page.evaluate(`(() => {
        const body = document.querySelector('#routesDetails .routes-table-body');
        const table = document.getElementById('routes');
        const st = body ? getComputedStyle(body) : null;
        const rect = body ? body.getBoundingClientRect() : null;
        return {
          hasContainer: Boolean(body && table && body.contains(table)),
          overflowXStyle: st ? st.overflowX : '',
          bodyScrollWidth: body ? body.scrollWidth : 0,
          bodyClientWidth: body ? body.clientWidth : 0,
          bodyRight: rect ? rect.right : 0,
          docScrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      })()`);

      assert.equal(scrollAudit.hasContainer, true, `${width}px: .routes-table-body must wrap #routes`);
      assert.ok(
        scrollAudit.overflowXStyle === "auto" || scrollAudit.overflowXStyle === "scroll",
        `${width}px: .routes-table-body must have overflow-x: auto|scroll (got ${scrollAudit.overflowXStyle})`,
      );
      assert.ok(
        scrollAudit.docScrollWidth <= scrollAudit.innerWidth,
        `${width}px: document overflowX detected with expanded #routesDetails (${scrollAudit.docScrollWidth} > ${scrollAudit.innerWidth})`,
      );
      assert.ok(
        scrollAudit.bodyRight <= scrollAudit.innerWidth + 1,
        `${width}px: .routes-table-body right edge (${scrollAudit.bodyRight}) exceeds viewport (${scrollAudit.innerWidth})`,
      );
    }

    // Restore collapsed state cleanly
    await page.click("#routesDetails > summary");
    await page.waitFor("document.getElementById('routesDetails')?.open === false");
    await assertCleanBrowserSecurityState(page, "Backstop 4 (E3 overflow)");
  });

  // --------------------------------------------------------------------------
  // Backstop 5 (E4 overflow): Single-row #mainNavTabs on 375 & 768, internal
  // horizontal scroll on 375, and overflowX <= 0 across all 7 tabs
  // --------------------------------------------------------------------------
  await t.test("Backstop 5 (E4 overflow): all 7 .main-nav-tab items share a single horizontal row on 375×812 and 768×1024, #mainNavTabs scrolls internally on 375px, and overflowX <= 0 across all 7 views", async () => {
    const tabIds = [
      "#tabBtnAccounts",
      "#tabBtnWorkstations",
      "#tabBtnSetup",
      "#tabBtnInspector",
      "#tabBtnAnalytics",
      "#tabBtnRouting",
      "#tabBtnAlerts",
    ];

    for (const [width, height] of [
      [375, 812],
      [768, 1024],
    ]) {
      await setViewport(page, width, height);

      const stripAudit = await page.evaluate(`(() => {
        const nav = document.getElementById('mainNavTabs');
        const navStyle = getComputedStyle(nav);
        const tabs = Array.from(nav.querySelectorAll('.main-nav-tab')).map((el) => {
          const r = el.getBoundingClientRect();
          return { id: el.id, top: Math.round(r.top), height: r.height };
        });
        return {
          flexWrap: navStyle.flexWrap,
          overflowXStyle: navStyle.overflowX,
          scrollWidth: nav.scrollWidth,
          clientWidth: nav.clientWidth,
          tabs,
        };
      })()`);

      assert.equal(stripAudit.tabs.length, 7, `${width}px: expected 7 .main-nav-tab items`);
      assert.equal(stripAudit.flexWrap, "nowrap", `${width}px: #mainNavTabs must enforce flex-wrap: nowrap`);
      assert.ok(
        stripAudit.overflowXStyle === "auto" || stripAudit.overflowXStyle === "scroll",
        `${width}px: #mainNavTabs must have overflow-x: auto|scroll`,
      );

      const baselineTop = stripAudit.tabs[0].top;
      for (const tab of stripAudit.tabs) {
        assert.ok(
          Math.abs(tab.top - baselineTop) <= 1,
          `${width}px: ${tab.id} wrapped onto another row (top=${tab.top} vs baseline=${baselineTop})`,
        );
      }

      if (width === 375) {
        assert.ok(
          stripAudit.scrollWidth > stripAudit.clientWidth,
          `375px: #mainNavTabs must scroll horizontally inside its own box (scrollWidth=${stripAudit.scrollWidth} <= clientWidth=${stripAudit.clientWidth})`,
        );
      }

      for (const tabId of tabIds) {
        await page.click(tabId);
        await page.waitFor(`document.querySelector(${JSON.stringify(tabId)})?.classList.contains('active')`);
        const docOverflow = await page.evaluate(
          "({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })",
        );
        assert.ok(
          docOverflow.scrollWidth <= docOverflow.innerWidth,
          `${width}px ${tabId}: horizontal overflow detected (${docOverflow.scrollWidth} > ${docOverflow.innerWidth})`,
        );
      }
    }

    await page.click("#tabBtnAccounts");
    await page.waitFor("document.getElementById('tabBtnAccounts')?.classList.contains('active')");
    await assertCleanBrowserSecurityState(page, "Backstop 5 (E4 overflow)");
  });

  // --------------------------------------------------------------------------
  // Backstop 6 (E4 long-text): Mobile 375×812 in PL & EN — nowrap tabs,
  // >= 44px tab/header/form/modal button touch targets, zero icon/label/badge overlap
  // --------------------------------------------------------------------------
  await t.test("Backstop 6 (E4 long-text): mobile 375×812 in both PL and EN enforces nowrap + >= 44px touch targets on tabs, header, policy, and modal buttons with zero text/badge overlap", async () => {
    await setViewport(page, 375, 812);

    const checkMobileLang = async (langLabel) => {
      const mobileAudit = await page.evaluate(`(() => {
        const tabs = Array.from(document.querySelectorAll('#mainNavTabs .main-nav-tab')).map((el) => {
          const st = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          const ico = el.querySelector('svg.ico');
          const lbl = el.querySelector('[data-i18n]');
          const badge = el.querySelector('.main-nav-badge:not(.is-hidden)');
          const ir = ico ? ico.getBoundingClientRect() : null;
          const lr = lbl ? lbl.getBoundingClientRect() : null;
          const br = badge && getComputedStyle(badge).display !== 'none' ? badge.getBoundingClientRect() : null;
          const overlaps = (a, b) => Boolean(
            a && b && a.width > 0 && b.width > 0 &&
            a.right > b.left + 1 && a.left < b.right - 1 &&
            a.bottom > b.top + 1 && a.top < b.bottom - 1
          );
          return {
            id: el.id,
            whiteSpace: st.whiteSpace,
            height: r.height,
            icoLblOverlap: overlaps(ir, lr),
            lblBadgeOverlap: overlaps(lr, br),
            icoBadgeOverlap: overlaps(ir, br),
          };
        });

        const primaryBtns = [
          ...Array.from(document.querySelectorAll('.header-actions .btn')),
          document.getElementById('btnSetDefaults'),
          document.getElementById('btnDrainToggle'),
          document.getElementById('btnRestartServer'),
        ].filter(Boolean).map((b) => ({
          id: b.id,
          height: b.getBoundingClientRect().height,
        }));

        return { tabs, primaryBtns };
      })()`);

      assert.equal(mobileAudit.tabs.length, 7, `${langLabel} 375px: expected 7 tabs`);
      for (const tab of mobileAudit.tabs) {
        assert.equal(tab.whiteSpace, "nowrap", `${langLabel} 375px: ${tab.id} must have white-space: nowrap`);
        assert.ok(tab.height >= 43.5, `${langLabel} 375px: ${tab.id} height ${tab.height.toFixed(1)}px < 44px`);
        assert.equal(tab.icoLblOverlap, false, `${langLabel} 375px: icon/label overlap in ${tab.id}`);
        assert.equal(tab.lblBadgeOverlap, false, `${langLabel} 375px: label/badge overlap in ${tab.id}`);
        assert.equal(tab.icoBadgeOverlap, false, `${langLabel} 375px: icon/badge overlap in ${tab.id}`);
      }
      for (const btn of mobileAudit.primaryBtns) {
        assert.ok(btn.height >= 43.5, `${langLabel} 375px: primary button #${btn.id} height ${btn.height.toFixed(1)}px < 44px`);
      }

      // Open #modalAddAccount and verify primary modal/form/tab button touch targets >= 44px
      await page.click("#btnAddClaudeCol");
      await page.waitFor("getComputedStyle(document.getElementById('modalAddAccount')).display !== 'none'");
      const modalBtns = await page.evaluate(`(() => {
        const els = [
          document.getElementById('btnSubmitApiKey'),
          document.getElementById('btnCloseAddAccount'),
          ...Array.from(document.querySelectorAll('#modalAddAccount .tab-btn')).filter((b) => getComputedStyle(b).display !== 'none'),
        ].filter(Boolean);
        return els.map((el) => ({ id: el.id, height: el.getBoundingClientRect().height }));
      })()`);
      assert.ok(modalBtns.length >= 4, `${langLabel} 375px: expected visible buttons inside #modalAddAccount`);
      for (const btn of modalBtns) {
        assert.ok(btn.height >= 43.5, `${langLabel} 375px: modal button #${btn.id} height ${btn.height.toFixed(1)}px < 44px`);
      }
      await page.click("#btnCloseAddAccount");
      await page.waitFor("getComputedStyle(document.getElementById('modalAddAccount')).display === 'none'");
    };

    await checkMobileLang("PL");

    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");
    await checkMobileLang("EN");

    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");
    await setViewport(page, 1440, 900);
    await assertCleanBrowserSecurityState(page, "Backstop 6 (E4 long-text)");
  });

  // --------------------------------------------------------------------------
  // Backstop 7 (E5 error/security): Inline rename, OAuth help (#pOAuthHelp),
  // Test Chat dropdowns XSS-safe textContent + 0 CSP/console/page errors
  // --------------------------------------------------------------------------
  await t.test("Backstop 7 (E5 error/security): inline rename, OAuth help <code> node, and Test Chat dropdowns render XSS payload safely as textContent with 0 emojis and 0 CSP/console/page errors", async () => {
    await setViewport(page, 1440, 900);

    // 1. Verify XSS-probe account name renders safely as literal text in card & inline rename
    const xssCardIndex = await page.evaluate(`(() => {
      const cards = Array.from(document.querySelectorAll('#listClaude .card'));
      return cards.findIndex((c) => c.dataset.accountName === ${JSON.stringify(XSS_PROBE_ACCOUNT_NAME)});
    })()`);
    assert.ok(xssCardIndex >= 0, "Expected XSS-probe card to be rendered in #listClaude");
    const xssCardSel = `#listClaude .card:nth-of-type(${xssCardIndex + 1})`;

    const cardBefore = await page.evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(xssCardSel)});
      const nameEl = card ? card.querySelector('.card-name-text') : null;
      return {
        text: nameEl ? nameEl.textContent : '',
        injectedNodes: card ? card.querySelectorAll('.card-name-row img, .card-name-row b, .card-name-row script').length : -1,
      };
    })()`);
    assert.equal(cardBefore.text, XSS_PROBE_ACCOUNT_NAME, "Card name must display exact XSS payload as literal textContent");
    assert.equal(cardBefore.injectedNodes, 0, "Card name must contain 0 injected HTML elements");

    await page.click(`${xssCardSel} .btn-rename:not(.btn-copy-name)`);
    await page.waitFor(`Boolean(document.querySelector(${JSON.stringify(`${xssCardSel} .card-rename-form`)}))`);
    const renameOpen = await page.evaluate(`(() => {
      const form = document.querySelector(${JSON.stringify(`${xssCardSel} .card-rename-form`)});
      const input = form ? form.querySelector('.card-rename-input') : null;
      const btns = form ? Array.from(form.querySelectorAll('button')) : [];
      const iconOnlyMissingAria = btns
        .filter((b) => b.querySelector('svg.ico') && !(b.textContent || '').trim() && !(b.getAttribute('aria-label') || '').trim())
        .length;
      return {
        inputValue: input ? input.value : '',
        injectedNodes: form ? form.querySelectorAll('img, b, script').length : -1,
        iconOnlyMissingAria,
      };
    })()`);
    assert.equal(renameOpen.inputValue, XSS_PROBE_ACCOUNT_NAME, "Inline rename input must preserve literal XSS payload string");
    assert.equal(renameOpen.injectedNodes, 0, "Inline rename form must contain 0 injected HTML elements");
    assert.equal(renameOpen.iconOnlyMissingAria, 0, "Inline rename icon-only buttons must have aria-label");

    // Cancel inline rename via cancel button (last button in form)
    await page.click(`${xssCardSel} .card-rename-form button:last-of-type`);
    await page.waitFor(`!document.querySelector(${JSON.stringify(`${xssCardSel} .card-rename-form`)})`);

    const cardAfterCancel = await page.evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(xssCardSel)});
      const nameEl = card ? card.querySelector('.card-name-text') : null;
      return {
        text: nameEl ? nameEl.textContent : '',
        injectedNodes: card ? card.querySelectorAll('.card-name-row img, .card-name-row b, .card-name-row script').length : -1,
      };
    })()`);
    assert.equal(cardAfterCancel.text, XSS_PROBE_ACCOUNT_NAME, "Canceling inline rename must restore literal account name");
    assert.equal(cardAfterCancel.injectedNodes, 0, "Canceling inline rename must not inject HTML nodes");

    // 2. Verify #modalAddAccount OAuth help (#pOAuthHelp) builds safe <code> child on Claude <-> Codex switch
    await page.click("#btnAddClaudeCol");
    await page.waitFor("getComputedStyle(document.getElementById('modalAddAccount')).display !== 'none'");
    await page.click("#tabBtnOAuth");
    await page.waitFor("getComputedStyle(document.getElementById('tabContentOAuth')).display !== 'none'");

    const oauthClaude = await page.evaluate(`(() => {
      const p = document.getElementById('pOAuthHelp');
      const code = p ? p.querySelector('code') : null;
      return {
        codeText: code ? code.textContent : '',
        fullText: p ? p.textContent : '',
        childCodeCount: p ? p.querySelectorAll('code').length : 0,
      };
    })()`);
    assert.equal(oauthClaude.childCodeCount, 1, "#pOAuthHelp must render a <code> child node for Claude");
    assert.equal(oauthClaude.codeText, "~/.claude/.credentials.json", "#pOAuthHelp <code> must show Claude credentials path");

    await page.click("#radioProvCodex");
    await page.waitFor("document.querySelector('#pOAuthHelp code')?.textContent === '~/.codex/auth.json'");
    const oauthCodex = await page.evaluate(`(() => {
      const p = document.getElementById('pOAuthHelp');
      const code = p ? p.querySelector('code') : null;
      return {
        codeText: code ? code.textContent : '',
        fullText: p ? p.textContent : '',
        childCodeCount: p ? p.querySelectorAll('code').length : 0,
      };
    })()`);
    assert.equal(oauthCodex.childCodeCount, 1, "#pOAuthHelp must render a <code> child node for Codex");
    assert.equal(oauthCodex.codeText, "~/.codex/auth.json", "#pOAuthHelp <code> must show Codex auth.json path");
    assert.equal(oauthCodex.fullText.includes("<code>"), false, "#pOAuthHelp must not leak raw <code> markup as text");

    await page.click("#btnCloseAddAccount");
    await page.waitFor("getComputedStyle(document.getElementById('modalAddAccount')).display === 'none'");

    // 3. Verify #modalTestChat dropdowns have 0 UI emojis and render XSS-probe account safely as option text
    await page.click("#btnOpenTestChat");
    await page.waitFor("getComputedStyle(document.getElementById('modalTestChat')).display !== 'none'");
    await page.waitFor("document.querySelectorAll('#selTestAccount option').length >= 2");

    const chatDropdownAudit = await page.evaluate(`(() => {
      const emojiRe = /[\\p{Extended_Pictographic}\\u{1F1E6}-\\u{1F1FF}]/gu;
      const selects = ['selTestProvider', 'selTestModel', 'selTestEffort', 'selTestAccount'];
      const optionEmojis = [];
      for (const id of selects) {
        const sel = document.getElementById(id);
        if (!sel) continue;
        for (const opt of Array.from(sel.options)) {
          const m = (opt.textContent || '').match(emojiRe);
          if (m && m.length > 0) {
            optionEmojis.push({ select: id, text: opt.textContent, matches: m });
          }
        }
      }
      const accountOptions = Array.from(document.getElementById('selTestAccount').options).map((o) => ({
        value: o.value,
        text: o.textContent,
      }));
      const modal = document.getElementById('modalTestChat');
      const injectedInModal = modal ? modal.querySelectorAll('img, b, script').length : -1;
      return { optionEmojis, accountOptions, injectedInModal };
    })()`);

    assert.deepEqual(chatDropdownAudit.optionEmojis, [], "Test Chat <select> options must contain 0 raw UI emojis");
    assert.equal(chatDropdownAudit.injectedInModal, 0, "#modalTestChat must contain 0 injected HTML elements");
    assert.ok(
      chatDropdownAudit.accountOptions.some((o) => o.value === XSS_PROBE_ACCOUNT_NAME && o.text.includes(XSS_PROBE_ACCOUNT_NAME)),
      `Expected XSS-probe account to render literally in #selTestAccount options, got: ${JSON.stringify(chatDropdownAudit.accountOptions)}`,
    );

    await page.click("#btnCloseTestChat");
    await page.waitFor("getComputedStyle(document.getElementById('modalTestChat')).display === 'none'");

    await assertCleanBrowserSecurityState(page, "Backstop 7 (E5 error/security)");
  });

  // Final teardown gate: zero leaked Chromium PID or userDataDir
  const closedMeta = await harness.closeBrowser();
  assert.ok(closedMeta, "Expected browser metadata on teardown");
  assert.equal(fs.existsSync(closedMeta.userDataDir), false, "userDataDir must be removed after browser.close()");
  assertProcessGone(closedMeta.pid);
});
