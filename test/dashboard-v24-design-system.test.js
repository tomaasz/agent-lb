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
import { ACCOUNT_DETAILS_CSS } from "../src/dashboard-account-details.js";
import { findChromeBinary, launchBrowser } from "./support/cdp-browser.js";

const ROOT = new URL("..", import.meta.url).pathname;
const MASTER_KEY = "dsys-v24-master-secret";
const STATION_KEY = "dsys-v24-station-secret";

const PRESERVED_27_TOKENS = [
  "--bg",
  "--panel",
  "--card-bg",
  "--card-hover-border",
  "--card-col-bg",
  "--line",
  "--line-subtle",
  "--text",
  "--heading",
  "--dim",
  "--accent",
  "--accent-glow",
  "--ok",
  "--warn",
  "--bad",
  "--input-bg",
  "--input-border",
  "--policy-card-bg",
  "--policy-card-border",
  "--shadow",
  "--modal-backdrop",
  "--chip-bg",
  "--chart-area-fill",
  "--chart-grid",
  "--chart-p50",
  "--chart-p95",
  "--chart-quota-max",
];

const LAYER1_PRIMITIVE_TOKENS = [
  "--font-sans",
  "--font-mono",
  "--mono",
  "--fs-xs",
  "--fs-sm",
  "--fs-md",
  "--fs-lg",
  "--fw-regular",
  "--fw-semibold",
  "--lh-tight",
  "--lh-heading",
  "--lh-ui",
  "--lh-label",
  "--lh-body",
  "--space-1",
  "--space-2",
  "--space-3",
  "--space-4",
  "--space-6",
  "--space-8",
  "--space-12",
  "--space-16",
  "--radius-xs",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
  "--radius-pill",
  "--z-sticky",
  "--z-modal",
  "--z-drawer",
  "--z-overlay",
];

const LAYER2_SEMANTIC_TOKENS = [
  "--card",
  "--fg",
  "--err",
  "--surface-hover",
  "--surface-subtle",
  "--accent-fg",
  "--accent-border",
  "--focus-ring",
  "--ok-bg",
  "--ok-border",
  "--warn-bg",
  "--warn-border",
  "--bad-bg",
  "--bad-border",
  "--provider-claude",
  "--provider-claude-bg",
  "--provider-claude-border",
  "--provider-codex",
  "--provider-codex-bg",
  "--provider-codex-border",
  "--provider-agy",
  "--provider-agy-bg",
  "--provider-agy-border",
];

const FORBIDDEN_DARK_HEX_IN_JS = [
  "#22c55e",
  "#ef4444",
  "#eab308",
  "#60a5fa",
  "#58a6ff",
  "#f85149",
  "#d29922",
  "#f0f6fc",
];

const LEGACY_OFF_GRID_SPACING_PX = new Set([3, 5, 6, 7, 9, 10, 14, 18, 22, 50]);

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractRuleBlocksBySelector(css, selector) {
  const cleaned = stripCssComments(css);
  const blocks = [];
  let idx = 0;
  while (idx < cleaned.length) {
    const pos = cleaned.indexOf(selector, idx);
    if (pos === -1) break;
    const before = pos === 0 ? "\n" : cleaned[pos - 1];
    const openBrace = cleaned.indexOf("{", pos + selector.length);
    if (openBrace === -1) break;
    const between = cleaned.slice(pos + selector.length, openBrace).trim();
    if (/[\s;}]/.test(before) && between === "") {
      const closeBrace = cleaned.indexOf("}", openBrace + 1);
      if (closeBrace === -1) break;
      blocks.push({
        start: pos,
        end: closeBrace + 1,
        body: cleaned.slice(openBrace + 1, closeBrace),
      });
      idx = closeBrace + 1;
    } else {
      idx = pos + selector.length;
    }
  }
  return blocks;
}

function parseCustomProperties(blockBody) {
  const props = new Map();
  for (const match of blockBody.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    props.set(match[1], match[2].trim());
  }
  return props;
}

function stripTokenThemeBlocks(css) {
  const cleaned = stripCssComments(css);
  const rootBlocks = extractRuleBlocksBySelector(cleaned, ":root");
  const lightBlocks = extractRuleBlocksBySelector(cleaned, '[data-theme="light"]');
  const ranges = [...rootBlocks, ...lightBlocks].sort((a, b) => b.start - a.start);
  let stripped = cleaned;
  for (const range of ranges) {
    stripped = `${stripped.slice(0, range.start)}\n${stripped.slice(range.end)}`;
  }
  return stripped;
}

function extractCssDeclarations(css) {
  const cleaned = stripCssComments(css);
  const decls = [];
  let depth = 0;
  let inAtRuleHeader = false;
  let buf = "";
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === "@") {
      inAtRuleHeader = true;
    }
    if (ch === "{") {
      if (inAtRuleHeader) {
        inAtRuleHeader = false;
      } else {
        depth += 1;
        buf = "";
      }
      continue;
    }
    if (ch === "}") {
      if (depth > 0) {
        for (const rawDecl of buf.split(";")) {
          const colon = rawDecl.indexOf(":");
          if (colon === -1) continue;
          const prop = rawDecl.slice(0, colon).trim().toLowerCase();
          const val = rawDecl.slice(colon + 1).trim();
          if (prop && val) decls.push({ prop, val });
        }
        buf = "";
        depth -= 1;
      }
      continue;
    }
    if (depth > 0) {
      buf += ch;
    }
  }
  return decls;
}

function extractMaxWidthBreakpoints(css) {
  const cleaned = stripCssComments(css);
  const list = [];
  for (const match of cleaned.matchAll(/@media\s*\(\s*max-width\s*:\s*([^)]+)\)/gi)) {
    list.push(match[1].trim());
  }
  return list;
}

// Pure WCAG 2.1 relative luminance & alpha-compositing contrast math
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
      a = rgbaMatch[4].endsWith("%")
        ? parseFloat(rgbaMatch[4]) / 100
        : parseFloat(rgbaMatch[4]);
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
  // bgStackColorStrs is ordered outermost -> innermost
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

async function startDesignSystemHarness(t, chromeBin) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "agentlb-v24-dsys-"));
  const configPath = path.join(tmpDir, "config.json");
  const prevConfigEnv = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = configPath;

  const now = Date.now();
  const initialConfig = {
    accounts: [
      {
        id: "acct-claude-long",
        name: "production-anthropic-enterprise-primary-team-alpha@example.com",
        provider: "anthropic",
        type: "api",
        apiKey: "sk-ant-v24-dsys-dummy-1",
        priority: 1,
        hasClaudeMax: true,
      },
      {
        id: "acct-codex-long",
        name: "codex-workstation-shared-overflow-account@example.com",
        provider: "codex",
        type: "api",
        apiKey: "sk-proj-v24-dsys-dummy-2",
        priority: 1,
        planType: "plus",
      },
    ],
    autoHealthCheck: { enabled: false },
    routes: [
      {
        name: "claude-default",
        model: "claude-*",
        provider: "anthropic",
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

  // Seed quotas so BOTH long-name cards show:
  // #1 priority + plan badge (Claude Max / Plus) + Active + SPRAWNE + PRE-QUOTA DRAIN
  // (0.94 >= 0.98 - 0.05 = 0.93 triggers pre-quota drain while staying healthy < 0.98)
  const claudeAcct = accountManager.accounts[0];
  const codexAcct = accountManager.accounts[1];

  claudeAcct.hasClaudeMax = true;
  claudeAcct.quota = {
    unified5h: 0.94,
    unified5hReset: now + 3 * 3600_000,
    unified7d: 0.42,
    unified7dReset: now + 4 * 24 * 3600_000,
    updatedAt: now,
  };

  codexAcct.planType = "plus";
  codexAcct.quota = {
    unified5h: 0.95,
    unified5hReset: now + 2 * 3600_000,
    unified7d: 0.55,
    unified7dReset: now + 3 * 24 * 3600_000,
    updatedAt: now,
  };

  accountManager.updateUsage(0, 2400, 900);
  accountManager.recordTokenUsage(
    0,
    "sess-dsys-001",
    "claude-sonnet-4-5",
    { input_tokens: 2400, output_tokens: 900, cache_read_input_tokens: 3000 },
    { client: "workstation-alpha", sessionTitle: "Design system audit", project: "agent-lb" },
  );
  accountManager.updateUsage(1, 1100, 450);
  accountManager.recordTokenUsage(
    1,
    "sess-dsys-002",
    "gpt-5.3-codex",
    { input_tokens: 1100, output_tokens: 450 },
    { client: "workstation-alpha", sessionTitle: "Codex contrast check", project: "agent-lb" },
  );

  const analyticsStore = new AnalyticsStore();
  for (let i = 1; i <= 6; i += 1) {
    const ts = now - i * 20 * 60_000;
    analyticsStore.recordRequest({
      ts,
      account: claudeAcct.name,
      client: "workstation-alpha",
      provider: "anthropic",
      status: 200,
      ttftMs: 260 + i * 30,
      inputTokens: 1500 * i,
      outputTokens: 500 * i,
    });
    analyticsStore.recordQuota({
      ts,
      account: claudeAcct.name,
      utilization: 0.5 + i * 0.05,
    });
  }

  const requestInspector = new RequestInspector({ heartbeatMs: 10_000 });
  requestInspector.record({
    reqId: "req-dsys-1",
    method: "POST",
    path: "/v1/messages",
    client: "workstation-alpha",
    provider: "anthropic",
    requestedModel: "claude-sonnet-4-5",
    finalModel: "claude-sonnet-4-5",
    account: claudeAcct.name,
    status: 200,
    ttftMs: 240,
    durationMs: 920,
    inputTokens: 420,
    outputTokens: 180,
  });

  const agyAccount = {
    id: "agy-dsys-1",
    email: "design-system-verification-agy-account@example.com",
    name: "AGY Design System Primary",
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
            { id: "gemini-3.8-flash-high", displayName: "Gemini 3.8 Flash High", remainingFraction: 0.85, resetAt: now + 3 * 3600_000 },
            { id: "gemini-4-argon-medium", displayName: "Gemini 4 Argon Medium", remainingFraction: 0.72, resetAt: now + 3 * 3600_000 },
            { id: "gemini-4-carbon-low", displayName: "Gemini 4 Carbon Low", remainingFraction: 0.64, resetAt: now + 3 * 3600_000 },
            { id: "claude-sonnet-4-5-high", displayName: "Claude Sonnet 4.5", remainingFraction: 0.9, resetAt: now + 4 * 3600_000 },
            { id: "claude-opus-4-6-high", displayName: "Claude Opus 4.6", remainingFraction: 0.8, resetAt: now + 4 * 3600_000 },
          ],
        },
        quotaSummary: {
          observedAt: now,
          stale: false,
          data: [
            { id: "gemini-weekly", groupName: "Gemini", displayName: "Weekly Limit Remaining", remainingFraction: 0.82, resetAt: now + 5 * 24 * 3600_000 },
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
// PART 1: Static Design System Contract Audits (DSYS-01, DSYS-02, DSYS-03)
// ============================================================================

test("DSYS-01 static: styles.css declares all Layer 1 primitives, 27 preserved tokens, semantic/provider tokens, and 4 fixed aliases in both dark and light themes", () => {
  const stylesCss = fs.readFileSync(path.join(ROOT, "src/dashboard/styles.css"), "utf8");

  assert.equal(/@import\b/i.test(stylesCss), false, "styles.css must not use @import");
  assert.equal(/url\(\s*['"]?https?:/i.test(stylesCss), false, "styles.css must not reference external http(s) URLs");
  assert.equal(/@import\b/i.test(ACCOUNT_DETAILS_CSS), false, "ACCOUNT_DETAILS_CSS must not use @import");
  assert.equal(/url\(\s*['"]?https?:/i.test(ACCOUNT_DETAILS_CSS), false, "ACCOUNT_DETAILS_CSS must not reference external URLs");

  const rootBlocks = extractRuleBlocksBySelector(stylesCss, ":root");
  const lightBlocks = extractRuleBlocksBySelector(stylesCss, '[data-theme="light"]');
  assert.ok(rootBlocks.length >= 2, `Expected >= 2 :root blocks (Layer 1 + Layer 2 dark), got ${rootBlocks.length}`);
  assert.equal(lightBlocks.length, 1, `Expected exactly 1 [data-theme="light"] block, got ${lightBlocks.length}`);

  const darkAllProps = new Map();
  for (const blk of rootBlocks) {
    for (const [k, v] of parseCustomProperties(blk.body)) {
      darkAllProps.set(k, v);
    }
  }
  const lightProps = parseCustomProperties(lightBlocks[0].body);

  for (const token of LAYER1_PRIMITIVE_TOKENS) {
    assert.ok(darkAllProps.has(token), `Missing Layer 1 primitive token in :root: ${token}`);
  }
  for (const token of [...PRESERVED_27_TOKENS, ...LAYER2_SEMANTIC_TOKENS]) {
    assert.ok(darkAllProps.has(token), `Missing dark Layer 2 token in :root: ${token}`);
    assert.ok(lightProps.has(token), `Missing light Layer 2 token in [data-theme="light"]: ${token}`);
  }

  // Verify the 4 fixed undefined-var aliases
  assert.equal(darkAllProps.get("--mono"), "var(--font-mono)");
  assert.equal(darkAllProps.get("--card"), "var(--panel)");
  assert.equal(darkAllProps.get("--fg"), "var(--heading)");
  assert.equal(darkAllProps.get("--err"), "var(--bad)");
  assert.equal(lightProps.get("--card"), "var(--panel)");
  assert.equal(lightProps.get("--fg"), "var(--heading)");
  assert.equal(lightProps.get("--err"), "var(--bad)");
});

test("DSYS-01 static: zero hardcoded hex/rgb/rgba colors outside Layer 2 token blocks in styles.css and ACCOUNT_DETAILS_CSS, and zero dark-only hex colors in client JS 02..05", () => {
  const stylesCss = fs.readFileSync(path.join(ROOT, "src/dashboard/styles.css"), "utf8");
  const layer3Css = stripTokenThemeBlocks(stylesCss);

  const colorLiteralRe = /(?:#[0-9a-f]{3,8}\b|rgba?\s*\()/i;

  for (const [label, cssText] of [
    ["styles.css (Layer 3)", layer3Css],
    ["ACCOUNT_DETAILS_CSS", ACCOUNT_DETAILS_CSS],
  ]) {
    const violations = [];
    for (const { prop, val } of extractCssDeclarations(cssText)) {
      if (colorLiteralRe.test(val)) {
        violations.push(`${prop}: ${val}`);
      }
    }
    assert.deepEqual(
      violations,
      [],
      `${label} must have 0 hardcoded hex/rgb/rgba color literals outside Layer 2 token definitions`,
    );
  }

  const clientFiles = [
    "src/dashboard/client/02-accounts-ui.js",
    "src/dashboard/client/03-auth-and-actions.js",
    "src/dashboard/client/04-agy.js",
    "src/dashboard/client/05-usage-and-chat.js",
  ];
  for (const rel of clientFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8").toLowerCase();
    for (const hex of FORBIDDEN_DARK_HEX_IN_JS) {
      assert.equal(
        src.includes(hex),
        false,
        `${rel} must not contain hardcoded dark-only color literal ${hex}`,
      );
    }
  }
});

test("DSYS-02 static: strictly 4 font sizes (12/14/18/24px), 2 font weights (400/600), and 0 sub-12px declarations across styles.css and ACCOUNT_DETAILS_CSS", () => {
  const stylesCss = fs.readFileSync(path.join(ROOT, "src/dashboard/styles.css"), "utf8");
  const rootBlocks = extractRuleBlocksBySelector(stylesCss, ":root");
  const layer1Props = parseCustomProperties(rootBlocks[0].body);

  const declaredFsTokens = [
    layer1Props.get("--fs-xs"),
    layer1Props.get("--fs-sm"),
    layer1Props.get("--fs-md"),
    layer1Props.get("--fs-lg"),
  ];
  assert.deepEqual(declaredFsTokens, ["12px", "14px", "18px", "24px"]);
  assert.equal(layer1Props.get("--fw-regular"), "400");
  assert.equal(layer1Props.get("--fw-semibold"), "600");

  const allowedSizes = new Set([12, 14, 18, 24]);
  const allowedWeights = new Set([400, 600]);

  for (const [label, cssText] of [
    ["styles.css", stylesCss],
    ["ACCOUNT_DETAILS_CSS", ACCOUNT_DETAILS_CSS],
  ]) {
    const badSizes = [];
    const badWeights = [];
    for (const { prop, val } of extractCssDeclarations(cssText)) {
      if (prop === "font-size" || prop.startsWith("--fs-")) {
        for (const match of val.matchAll(/(\d+(?:\.\d+)?)px/gi)) {
          const px = Number(match[1]);
          if (px < 12 || !allowedSizes.has(px)) {
            badSizes.push(`${prop}: ${val}`);
          }
        }
      }
      if (prop === "font-weight" || prop.startsWith("--fw-")) {
        for (const match of val.matchAll(/\b(\d{3})\b/g)) {
          const weight = Number(match[1]);
          if (!allowedWeights.has(weight)) {
            badWeights.push(`${prop}: ${val}`);
          }
        }
      }
    }
    assert.deepEqual(badSizes, [], `${label} must only declare 12/14/18/24px font sizes (0 sub-12px)`);
    assert.deepEqual(badWeights, [], `${label} must only declare 400 and 600 font weights`);
  }
});

test("DSYS-03 & DSYS-04 static: 4px spacing grid, 3 consolidated breakpoints (1280/1024/640), zero visual inline styles in template.html, and Blocker Fix 1 & 2 rules", () => {
  const stylesCss = fs.readFileSync(path.join(ROOT, "src/dashboard/styles.css"), "utf8");
  const templateHtml = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");
  const agyClientJs = fs.readFileSync(path.join(ROOT, "src/dashboard/client/04-agy.js"), "utf8");

  // 1. Spacing properties must contain zero off-grid legacy literals and all px lengths must be multiples of 4
  const spacingPropRe = /^(?:padding|margin)(?:-(?:top|right|bottom|left|inline|block))?$|^gap$|^row-gap$|^column-gap$/;
  for (const [label, cssText] of [
    ["styles.css (Layer 3)", stripTokenThemeBlocks(stylesCss)],
    ["ACCOUNT_DETAILS_CSS", ACCOUNT_DETAILS_CSS],
  ]) {
    const offGrid = [];
    for (const { prop, val } of extractCssDeclarations(cssText)) {
      if (!spacingPropRe.test(prop)) continue;
      for (const match of val.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)px\b/gi)) {
        const px = Number(match[1]);
        if (LEGACY_OFF_GRID_SPACING_PX.has(px) || (px !== 0 && px % 4 !== 0)) {
          offGrid.push(`${prop}: ${val}`);
        }
      }
    }
    assert.deepEqual(offGrid, [], `${label} must not contain off-grid px values in padding/margin/gap`);
  }

  // 2. Consolidated responsive breakpoints
  assert.deepEqual(
    extractMaxWidthBreakpoints(stylesCss),
    ["1280px", "1024px", "640px"],
    "styles.css must declare strictly 3 consolidated max-width breakpoints: 1280px, 1024px, 640px",
  );
  assert.deepEqual(
    extractMaxWidthBreakpoints(ACCOUNT_DETAILS_CSS),
    ["640px"],
    "ACCOUNT_DETAILS_CSS must declare strictly the 640px mobile breakpoint",
  );

  // 3. template.html inline-style & hardcoded color audit
  const nonDisplayNoneStyles = [];
  for (const match of templateHtml.matchAll(/\bstyle\s*=\s*"([^"]*)"/gi)) {
    const val = match[1].trim();
    if (val !== "display:none" && val !== "display:none;") {
      nonDisplayNoneStyles.push(val);
    }
  }
  assert.deepEqual(
    nonDisplayNoneStyles,
    [],
    "template.html must have 0 visual/mixed inline style attributes (only display:none runtime hooks allowed)",
  );
  assert.ok(
    templateHtml.includes('id="clientsWrap" style="display:none;"'),
    'template.html must preserve id="clientsWrap" style="display:none;"',
  );
  for (const forbidden of ["#e6edf3", "#79c0ff", "rgba("]) {
    assert.equal(
      templateHtml.toLowerCase().includes(forbidden),
      false,
      `template.html must not contain hardcoded color literal ${forbidden}`,
    );
  }

  // 4. Blocker Fix 1 (.card-title-group) & Blocker Fix 2 (.agy-pool-check)
  const titleGroupBlocks = extractRuleBlocksBySelector(stylesCss, ".card-title-group");
  assert.ok(titleGroupBlocks.length >= 1, "styles.css must define .card-title-group");
  const titleGroupBody = titleGroupBlocks.map((b) => b.body).join("\n");
  assert.match(titleGroupBody, /flex-wrap\s*:\s*wrap\b/i, ".card-title-group must wrap badges cleanly");
  assert.match(titleGroupBody, /overflow\s*:\s*visible\b/i, ".card-title-group must not clip badges");

  assert.match(stylesCss, /\.agy-pool-check\s*\{[\s\S]*white-space\s*:\s*nowrap/i, "styles.css must style .agy-pool-check with white-space: nowrap");
  assert.match(agyClientJs, /poolCheck\.className\s*=\s*['"]btn btn-xs agy-pool-check['"]/, "04-agy.js must style poolCheck as btn btn-xs agy-pool-check");
});

// ============================================================================
// PART 2: Headless Chromium CDP Backstop Suite (all 6 UI-SPEC backstops)
// ============================================================================

test("dashboard-v24-design-system: headless Chromium CDP verifies all 6 UI-SPEC backstops, Blocker Fix 1 & 2, dark/light WCAG AA contrast, and 0 CSP/console/page errors", async (t) => {
  const chromeBin = resolveChromeOrSkip(t);
  if (!chromeBin) return;

  const harness = await startDesignSystemHarness(t, chromeBin);
  const { base, page } = harness;

  await setViewport(page, 1440, 900);
  await page.goto(`${base}/dashboard`);
  await loginViaApiKey(page);
  await page.waitFor("Boolean(document.querySelector('#listClaude .card'))");
  await page.waitFor("Boolean(document.querySelector('#listCodex .card'))");
  await page.waitFor("Boolean(document.querySelector('#listAgy .agy-card'))");
  await page.waitFor("Boolean(document.querySelector('#listAgy .btn.btn-xs.agy-pool-check'))");

  await t.test("Backstop 1 & 2 (E1) + Blocker Fix 2 (E2): .card-title-group badge wrapping & non-overlap with .card-actions at 1440/1024/640px, plus .agy-pool-check bounds and 3-child #listAgy invariant", async () => {
    for (const [width, height] of [
      [1440, 900],
      [1024, 768],
      [640, 800],
    ]) {
      await setViewport(page, width, height);

      const audit = await page.evaluate(`(() => {
        const cards = Array.from(document.querySelectorAll('#accountsGrid .card'));
        const badgeChecks = [];
        let sawHealthy = false;
        let sawPreQuotaDrain = false;
        let sawPlanBadge = false;

        for (const card of cards) {
          const cardRect = card.getBoundingClientRect();
          const titleGroup = card.querySelector('.card-title-group');
          const actions = card.querySelector('.card-actions');
          if (!titleGroup) continue;
          const actionsRect = actions ? actions.getBoundingClientRect() : null;
          const badges = Array.from(titleGroup.querySelectorAll('.badge'));

          for (const badge of badges) {
            const rect = badge.getBoundingClientRect();
            const text = (badge.textContent || '').trim();
            if (/SPRAWNE|HEALTHY/i.test(text)) sawHealthy = true;
            if (/PRE-QUOTA DRAIN|OPRÓŻNIANIE PRZED LIMITEM/i.test(text)) sawPreQuotaDrain = true;
            if (badge.classList.contains('badge-plan')) sawPlanBadge = true;

            const clipped = badge.scrollWidth > badge.clientWidth + 1;
            const overflowsCard = rect.left < cardRect.left - 1 || rect.right > cardRect.right + 1;
            let overlapsActions = false;
            if (actionsRect && actionsRect.width > 0 && actionsRect.height > 0) {
              const verticalOverlap = rect.bottom > actionsRect.top + 1 && rect.top < actionsRect.bottom - 1;
              const horizontalOverlap = rect.right > actionsRect.left + 1 && rect.left < actionsRect.right - 1;
              overlapsActions = verticalOverlap && horizontalOverlap;
            }
            badgeChecks.push({
              text,
              clipped,
              overflowsCard,
              overlapsActions,
              scrollWidth: badge.scrollWidth,
              clientWidth: badge.clientWidth,
            });
          }
        }

        const listAgy = document.getElementById('listAgy');
        const colAgy = document.getElementById('colAgy');
        const poolBtn = document.querySelector('#listAgy .btn.btn-xs.agy-pool-check');
        const poolRect = poolBtn ? poolBtn.getBoundingClientRect() : null;
        const colRect = colAgy ? colAgy.getBoundingClientRect() : null;
        const poolStyle = poolBtn ? getComputedStyle(poolBtn) : null;

        return {
          cardCount: cards.length,
          badgeChecks,
          sawHealthy,
          sawPreQuotaDrain,
          sawPlanBadge,
          listAgyChildren: listAgy ? listAgy.children.length : -1,
          poolBtn: poolBtn ? {
            text: (poolBtn.textContent || '').trim(),
            whiteSpace: poolStyle.whiteSpace,
            borderTopWidth: parseFloat(poolStyle.borderTopWidth) || 0,
            height: poolRect.height,
            left: poolRect.left,
            right: poolRect.right,
            colLeft: colRect.left,
            colRight: colRect.right,
          } : null,
        };
      })()`);

      assert.ok(audit.cardCount >= 3, `${width}px: expected >= 3 cards across Claude/Codex/AGY, got ${audit.cardCount}`);
      assert.equal(audit.sawHealthy, true, `${width}px: fixture must render SPRAWNE/HEALTHY badge`);
      assert.equal(audit.sawPreQuotaDrain, true, `${width}px: fixture must render PRE-QUOTA DRAIN badge`);
      assert.equal(audit.sawPlanBadge, true, `${width}px: fixture must render plan badge (Claude Max / Plus)`);

      for (const b of audit.badgeChecks) {
        assert.equal(
          b.clipped,
          false,
          `${width}px: badge "${b.text}" clipped horizontally (scrollWidth=${b.scrollWidth}, clientWidth=${b.clientWidth})`,
        );
        assert.equal(b.overflowsCard, false, `${width}px: badge "${b.text}" overflows its .card container`);
        assert.equal(b.overlapsActions, false, `${width}px: badge "${b.text}" overlaps .card-actions`);
      }

      // Blocker Fix 2 (.agy-pool-check + 3-child #listAgy invariant)
      assert.equal(audit.listAgyChildren, 3, `${width}px: #listAgy idle DOM must keep strictly 3 direct children`);
      assert.ok(audit.poolBtn, `${width}px: .btn.btn-xs.agy-pool-check must render inside #listAgy`);
      assert.equal(audit.poolBtn.whiteSpace, "nowrap", `${width}px: .agy-pool-check must have white-space: nowrap`);
      assert.ok(audit.poolBtn.borderTopWidth >= 1, `${width}px: .agy-pool-check must have >= 1px border`);
      const maxSingleLineHeight = width <= 640 ? 40 : 34;
      assert.ok(audit.poolBtn.height <= maxSingleLineHeight, `${width}px: .agy-pool-check must remain single-line (height=${audit.poolBtn.height}px)`);
      assert.ok(
        audit.poolBtn.left >= audit.poolBtn.colLeft - 1 && audit.poolBtn.right <= audit.poolBtn.colRight + 1,
        `${width}px: .agy-pool-check (${audit.poolBtn.left}..${audit.poolBtn.right}) must lie strictly inside #colAgy (${audit.poolBtn.colLeft}..${audit.poolBtn.colRight})`,
      );
    }

    await setViewport(page, 1440, 900);
    await assertCleanBrowserSecurityState(page, "Backstop 1 & 2 + Blocker Fix 2");
  });

  await t.test("Backstop 3 & 4 (E4): consolidated breakpoints keep overflowX <= 0 across all 7 tabs, and PL/EN #mainNavTabs labels + badges have zero overlap at 1440/768/375px", async () => {
    const tabButtonIds = [
      "#tabBtnAccounts",
      "#tabBtnWorkstations",
      "#tabBtnSetup",
      "#tabBtnInspector",
      "#tabBtnAnalytics",
      "#tabBtnRouting",
      "#tabBtnAlerts",
    ];

    for (const [width, height] of [
      [1440, 900],
      [1280, 800],
      [1024, 768],
      [768, 1024],
      [640, 800],
      [375, 812],
    ]) {
      await setViewport(page, width, height);
      for (const tabBtnId of tabButtonIds) {
        await page.click(tabBtnId);
        await page.waitFor(`document.querySelector(${JSON.stringify(tabBtnId)})?.classList.contains('active')`);
        const overflow = await page.evaluate(
          "({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })",
        );
        assert.ok(
          overflow.scrollWidth <= overflow.innerWidth,
          `${width}px ${tabBtnId}: horizontal overflow detected (scrollWidth=${overflow.scrollWidth} > innerWidth=${overflow.innerWidth})`,
        );
      }
    }

    // Return to Accounts tab before checking PL/EN nav tab legibility & zero collisions
    await page.click("#tabBtnAccounts");
    await page.waitFor("document.getElementById('tabBtnAccounts')?.classList.contains('active')");

    const checkNavTabs = async (langLabel, width, height) => {
      await setViewport(page, width, height);
      const navAudit = await page.evaluate(`(() => {
        const tabs = Array.from(document.querySelectorAll('#mainNavTabs .main-nav-tab')).filter((el) => {
          const st = getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden';
        });
        const rects = tabs.map((el) => {
          const r = el.getBoundingClientRect();
          const badge = el.querySelector('.main-nav-badge:not(.is-hidden)');
          const label = el.querySelector('[data-i18n]');
          const br = badge && getComputedStyle(badge).display !== 'none' ? badge.getBoundingClientRect() : null;
          const lr = label ? label.getBoundingClientRect() : null;
          return {
            id: el.id,
            text: (el.textContent || '').trim(),
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            labelBadgeOverlap: Boolean(
              br && lr && br.width > 0 && lr.width > 0 &&
              lr.right > br.left + 1 && lr.left < br.right - 1 &&
              lr.bottom > br.top + 1 && lr.top < br.bottom - 1
            ),
          };
        });

        const collisions = [];
        for (let i = 0; i < rects.length; i += 1) {
          for (let j = i + 1; j < rects.length; j += 1) {
            const a = rects[i];
            const b = rects[j];
            const xOverlap = a.right > b.left + 1 && a.left < b.right - 1;
            const yOverlap = a.bottom > b.top + 1 && a.top < b.bottom - 1;
            if (xOverlap && yOverlap) {
              collisions.push(a.id + ' <-> ' + b.id);
            }
          }
        }
        return {
          tabCount: rects.length,
          rects,
          collisions,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
        };
      })()`);

      assert.equal(navAudit.tabCount, 7, `${langLabel} ${width}px: expected 7 visible nav tabs`);
      assert.deepEqual(navAudit.collisions, [], `${langLabel} ${width}px: #mainNavTabs buttons must not overlap`);
      assert.ok(navAudit.overflowX <= 0, `${langLabel} ${width}px: overflowX must be <= 0, got ${navAudit.overflowX}`);
      for (const tab of navAudit.rects) {
        assert.equal(tab.labelBadgeOverlap, false, `${langLabel} ${width}px: label and badge overlapped inside ${tab.id}`);
        assert.ok(tab.text.length > 0, `${langLabel} ${width}px: empty label in ${tab.id}`);
        assert.ok(
          tab.scrollWidth <= tab.clientWidth + 1,
          `${langLabel} ${width}px: nav tab ${tab.id} clipped text (${tab.scrollWidth} > ${tab.clientWidth})`,
        );
      }
    };

    for (const [w, h] of [[1440, 900], [768, 1024], [375, 812]]) {
      await checkNavTabs("PL", w, h);
    }

    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");
    for (const [w, h] of [[1440, 900], [768, 1024], [375, 812]]) {
      await checkNavTabs("EN", w, h);
    }

    // Restore PL and 1440x900
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");
    await setViewport(page, 1440, 900);
    await assertCleanBrowserSecurityState(page, "Backstop 3 & 4");
  });

  await t.test("Backstop 5 & 6 (E5): monotonic typography H1 > H2 > H3 > H4, zero sub-12px text, code-block horizontal scroll, and >= 4.5:1 WCAG AA contrast in dark and light themes", async () => {
    const collectColorSampleExpr = `(selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return null;
      const bgLayers = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const bg = getComputedStyle(cur).backgroundColor;
        if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
          bgLayers.push(bg);
        }
        cur = cur.parentElement;
      }
      bgLayers.reverse();
      return {
        selector,
        text: (el.textContent || '').trim().slice(0, 60),
        color: st.color,
        bgLayers,
        fontSize: parseFloat(st.fontSize) || 0,
        fontWeight: parseInt(st.fontWeight, 10) || 400,
      };
    }`;

    const verifyTheme = async (expectedTheme) => {
      await setViewport(page, 1440, 900);
      await page.click("#tabBtnAccounts");
      await page.waitFor("document.getElementById('tabBtnAccounts')?.classList.contains('active')");

      const fallbackBg = expectedTheme === "light" ? "rgb(246, 248, 250)" : "rgb(13, 17, 23)";

      // 1. Check Accounts view typography, sub-12px scan, and contrast samples
      const accountsSamples = await page.evaluate(`(() => {
        const sample = ${collectColorSampleExpr};
        const sub12 = [];
        const walker = document.createTreeWalker(document.getElementById('app'), NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (!node.nodeValue || !node.nodeValue.trim()) continue;
          const el = node.parentElement;
          if (!el) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') continue;
          const fs = parseFloat(st.fontSize) || 0;
          if (fs > 0 && fs < 12) {
            sub12.push({ tag: el.tagName, cls: el.className, fs, text: node.nodeValue.trim().slice(0, 40) });
          }
        }
        return {
          theme: document.documentElement.getAttribute('data-theme') || 'dark',
          sub12,
          h1: sample('#app h1'),
          h2: sample('#tabAccounts h2'),
          h3: sample('#tabAccounts h3.policy-title'),
          body: sample('body'),
          dimSub: sample('#app .sub'),
          colHint: sample('#colClaude .col-hint'),
          btnAccent: sample('#btnAddClaudeCol'),
          badgeCurrent: sample('#listClaude .badge.current'),
          badgeHealthy: sample('#listClaude .badge-healthy'),
          badgeDrain: sample('#listClaude .v23-badge-drain'),
          badgePlan: sample('#listClaude .badge-plan'),
          colClaude: sample('.col-title.claude'),
          colCodex: sample('.col-title.codex'),
          colAgy: sample('.col-title.agy'),
        };
      })()`);

      assert.equal(accountsSamples.theme, expectedTheme, `Expected active theme=${expectedTheme}`);
      assert.deepEqual(
        accountsSamples.sub12,
        [],
        `${expectedTheme}: zero visible text elements may have computed font-size < 12px`,
      );

      // 2. Check H4 on Analytics tab (.v23-section-title)
      await page.click("#tabBtnAnalytics");
      await page.waitFor("!document.getElementById('tabAnalytics').classList.contains('is-hidden')");
      const h4Sample = await page.evaluate(`(${collectColorSampleExpr})('#tabAnalytics h4')`);

      // Verify monotonic heading scale H1 (24) > H2 (18) > H3 (14/600) > H4 (12/600)
      assert.ok(accountsSamples.h1 && accountsSamples.h2 && accountsSamples.h3 && h4Sample, `${expectedTheme}: H1..H4 must be present and visible`);
      assert.equal(accountsSamples.h1.fontSize, 24, `${expectedTheme}: H1 computed font-size must be 24px`);
      assert.equal(accountsSamples.h2.fontSize, 18, `${expectedTheme}: H2 computed font-size must be 18px`);
      assert.equal(accountsSamples.h3.fontSize, 14, `${expectedTheme}: H3 computed font-size must be 14px`);
      assert.equal(accountsSamples.h3.fontWeight, 600, `${expectedTheme}: H3 computed font-weight must be 600`);
      assert.equal(h4Sample.fontSize, 12, `${expectedTheme}: H4 computed font-size must be 12px`);
      assert.equal(h4Sample.fontWeight, 600, `${expectedTheme}: H4 computed font-weight must be 600`);
      assert.ok(
        accountsSamples.h1.fontSize > accountsSamples.h2.fontSize &&
          accountsSamples.h2.fontSize > accountsSamples.h3.fontSize &&
          accountsSamples.h3.fontSize > h4Sample.fontSize,
        `${expectedTheme}: expected monotonic H1 > H2 > H3 > H4`,
      );

      // 3. Check Setup tab code blocks (.code-block / .code-pre / #cmdSetupBashMain) contrast & horizontal scrolling
      await page.click("#tabBtnSetup");
      await page.waitFor("getComputedStyle(document.getElementById('tabSetup')).display !== 'none'");

      const setupCodeSample = await page.evaluate(`(() => {
        const sample = ${collectColorSampleExpr};
        const codeEl = document.getElementById('cmdSetupBashMain');
        const st = codeEl ? getComputedStyle(codeEl) : null;
        return {
          cmdMain: sample('#cmdSetupBashMain'),
          overflowXStyle: st ? st.overflowX : '',
          docOverflow1440: document.documentElement.scrollWidth - window.innerWidth,
        };
      })()`);

      assert.ok(setupCodeSample.cmdMain, `${expectedTheme}: #cmdSetupBashMain must be visible on Setup tab`);
      assert.ok(
        setupCodeSample.overflowXStyle === "auto" || setupCodeSample.overflowXStyle === "scroll",
        `${expectedTheme}: #cmdSetupBashMain must scroll horizontally inside container (got overflow-x: ${setupCodeSample.overflowXStyle})`,
      );
      assert.ok(
        setupCodeSample.docOverflow1440 <= 0,
        `${expectedTheme}: Setup code blocks must not expand viewport at 1440px (overflowX=${setupCodeSample.docOverflow1440})`,
      );

      // Also verify Setup code block stays contained and scrolls internally at narrow 375px mobile viewport
      await setViewport(page, 375, 812);
      const setupMobileAudit = await page.evaluate(`(() => {
        const codeEl = document.getElementById('cmdSetupBashMain');
        const rect = codeEl.getBoundingClientRect();
        return {
          docOverflow375: document.documentElement.scrollWidth - window.innerWidth,
          scrollWidth: codeEl.scrollWidth,
          clientWidth: codeEl.clientWidth,
          rightEdge: rect.right,
          innerWidth: window.innerWidth,
        };
      })()`);
      assert.ok(
        setupMobileAudit.docOverflow375 <= 0,
        `${expectedTheme}: Setup code block must not expand 375px viewport (overflowX=${setupMobileAudit.docOverflow375})`,
      );
      assert.ok(
        setupMobileAudit.rightEdge <= setupMobileAudit.innerWidth + 1,
        `${expectedTheme}: #cmdSetupBashMain right edge (${setupMobileAudit.rightEdge}) must stay inside 375px viewport`,
      );

      // 4. Verify WCAG 2.1 AA contrast (>= 4.5:1) on every required surface in this theme
      const contrastTargets = [
        ["h1", accountsSamples.h1],
        ["h2", accountsSamples.h2],
        ["h3", accountsSamples.h3],
        ["h4", h4Sample],
        ["body", accountsSamples.body],
        [".sub (--dim)", accountsSamples.dimSub],
        [".col-hint (--dim)", accountsSamples.colHint],
        [".btn-accent", accountsSamples.btnAccent],
        [".badge.current", accountsSamples.badgeCurrent],
        [".badge-healthy", accountsSamples.badgeHealthy],
        [".v23-badge-drain", accountsSamples.badgeDrain],
        [".badge-plan", accountsSamples.badgePlan],
        [".col-title.claude", accountsSamples.colClaude],
        [".col-title.codex", accountsSamples.colCodex],
        [".col-title.agy", accountsSamples.colAgy],
        ["#cmdSetupBashMain (.code-block)", setupCodeSample.cmdMain],
      ];

      for (const [label, sample] of contrastTargets) {
        assert.ok(sample, `${expectedTheme}: missing computed sample for ${label}`);
        const ratio = computeContrastRatio(sample.color, sample.bgLayers, fallbackBg);
        assert.ok(
          ratio >= 4.5,
          `${expectedTheme} WCAG AA failure on ${label}: ratio=${ratio.toFixed(2)}:1 (< 4.5:1) [fg=${sample.color}, bgLayers=${JSON.stringify(sample.bgLayers)}]`,
        );
      }
    };

    // Verify default Dark theme
    await verifyTheme("dark");

    // Toggle to Light theme via #btnThemeToggle and wait for body's 0.15s background-color transition to settle
    await setViewport(page, 1440, 900);
    await page.click("#btnThemeToggle");
    await page.waitFor(
      "document.documentElement.getAttribute('data-theme') === 'light' && getComputedStyle(document.body).backgroundColor === 'rgb(246, 248, 250)'",
    );
    await verifyTheme("light");

    // Toggle back to Dark theme cleanly
    await setViewport(page, 1440, 900);
    await page.click("#btnThemeToggle");
    await page.waitFor(
      "document.documentElement.getAttribute('data-theme') !== 'light' && getComputedStyle(document.body).backgroundColor === 'rgb(13, 17, 23)'",
    );

    await assertCleanBrowserSecurityState(page, "Backstop 5 & 6");
  });

  // Final teardown gate: zero leaked Chromium PID or userDataDir
  const closedMeta = await harness.closeBrowser();
  assert.ok(closedMeta, "Expected browser metadata on teardown");
  assert.equal(fs.existsSync(closedMeta.userDataDir), false, "userDataDir must be removed after browser.close()");
  assertProcessGone(closedMeta.pid);
});
