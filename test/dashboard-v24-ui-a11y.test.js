import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import vm from "node:vm";

import { renderDashboardHtml, dashboardCsp } from "../src/dashboard.js";
import { findChromeBinary, launchBrowser } from "./support/cdp-browser.js";

const ROOT = new URL("..", import.meta.url).pathname;
const UI_EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/gu;

const TAB_DEFS = [
  { btnId: "tabBtnAccounts", paneId: "tabAccounts", legacy: true },
  { btnId: "tabBtnWorkstations", paneId: "tabWorkstations", legacy: true },
  { btnId: "tabBtnSetup", paneId: "tabSetup", legacy: true },
  { btnId: "tabBtnInspector", paneId: "tabInspector", legacy: false },
  { btnId: "tabBtnAnalytics", paneId: "tabAnalytics", legacy: false },
  { btnId: "tabBtnRouting", paneId: "tabRouting", legacy: false },
  { btnId: "tabBtnAlerts", paneId: "tabAlerts", legacy: false },
];

const MODAL_DEFS = [
  { id: "modalAccountUsage", titleId: "modalAccountUsageTitle", closeId: "btnCloseAccountUsage" },
  { id: "modalFleetUsage", titleId: "modalFleetUsageTitle", closeId: "btnCloseFleetUsage" },
  { id: "modalTestChat", titleId: "modalTestChatTitle", closeId: "btnCloseTestChat" },
  { id: "modalAddAccount", titleId: "modalAddAccountTitle", closeId: "btnCloseAddAccount" },
  { id: "modalRelogin", titleId: "modalReloginTitle", closeId: "btnCloseReloginModal" },
  { id: "modalAgyLogin", titleId: "modalAgyLoginTitle", closeId: "btnCloseAgyLogin" },
  { id: "modalAddClientKey", titleId: "modalAddClientKeyTitle", closeId: "btnCloseAddClientKey" },
  { id: "modalBulkConfirm", titleId: "bulkConfirmTitle", closeId: "btnCloseBulkConfirm" },
];

const STRICT_V23_BLOCKS = [
  "bulkActionsBar",
  "tabInspector",
  "tabAnalytics",
  "tabRouting",
  "tabAlerts",
  "modalBulkConfirm",
];

const KEY_SPECS = {
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
};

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
    if (ch === "@") inAtRuleHeader = true;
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
    if (depth > 0) buf += ch;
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

function extractBalancedElementById(html, id) {
  const openRe = new RegExp(`<([a-z0-9-]+)\\b[^>]*\\bid="${id}"[^>]*>`, "i");
  const m = openRe.exec(html);
  if (!m) return null;
  const tagName = m[1].toLowerCase();
  const start = m.index;
  const tagRe = new RegExp(`<(\\/?)${tagName}\\b[^>]*>`, "gi");
  tagRe.lastIndex = start;
  let depth = 0;
  let hit;
  while ((hit = tagRe.exec(html)) !== null) {
    if (hit[1] === "/") {
      depth -= 1;
      if (depth === 0) {
        return { tagName, openTag: m[0], html: html.slice(start, hit.index + hit[0].length) };
      }
    } else if (!hit[0].endsWith("/>")) {
      depth += 1;
    }
  }
  return null;
}

function loadI18nDictionary() {
  const i18nSource = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const sandbox = {
    document: {
      documentElement: { setAttribute() {}, lang: "" },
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

async function dispatchMouseClick(page, x, y) {
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: "none",
  });
  await page.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
}

async function clickBackdropEdge(page, backdropId) {
  const coords = await page.evaluate(`(() => {
    const bd = document.getElementById(${JSON.stringify(backdropId)});
    if (!bd) return null;
    const rect = bd.getBoundingClientRect();
    const x = Math.max(4, Math.floor(rect.left + 8));
    const y = Math.max(4, Math.floor(rect.top + 8));
    const hit = document.elementFromPoint(x, y);
    return { x, y, hitIsBackdrop: hit === bd };
  })()`);
  assert.ok(coords, `Backdrop #${backdropId} not found`);
  assert.equal(coords.hitIsBackdrop, true, `Expected edge (${coords.x},${coords.y}) to hit backdrop #${backdropId}`);
  await dispatchMouseClick(page, coords.x, coords.y);
}

async function focusViaTabToElement(page, targetSelector) {
  // Position keyboard focus on the focusable immediately preceding targetSelector
  // (or clear focus to body) and then send a genuine CDP Tab keystroke so Chromium
  // enters keyboard focus modality and applies :focus-visible natively.
  const prepared = await page.evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(targetSelector)});
    if (!target) return { found: false };
    target.scrollIntoView({ block: "center", inline: "center" });
    const selector = 'a[href], button:not([disabled]):not([hidden]), input:not([disabled]):not([type="hidden"]):not([hidden]), select:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden]), summary, [tabindex]:not([tabindex="-1"]):not([hidden])';
    const visible = Array.from(document.querySelectorAll(selector)).filter((node) => {
      let cur = node;
      while (cur && cur !== document.documentElement) {
        if (cur.hidden) return false;
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
        cur = cur.parentElement;
      }
      const r = node.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const idx = visible.indexOf(target);
    if (idx === -1) return { found: true, visible: false };
    if (idx > 0) {
      visible[idx - 1].focus();
      return { found: true, visible: true, direction: "forward" };
    }
    if (visible.length > 1) {
      visible[1].focus();
      return { found: true, visible: true, direction: "backward" };
    }
    return { found: true, visible: true, direction: "forward" };
  })()`);
  assert.equal(prepared.found, true, `Element not found for Tab focus: ${targetSelector}`);
  assert.equal(prepared.visible, true, `Element not visible for Tab focus: ${targetSelector}`);

  for (let step = 0; step < 8; step += 1) {
    await dispatchKey(page, "Tab", { shift: prepared.direction === "backward" });
    const matched = await page.evaluate(`(() => {
      const target = document.querySelector(${JSON.stringify(targetSelector)});
      return document.activeElement === target;
    })()`);
    if (matched) return;
  }
  const actual = await page.evaluate(
    "document.activeElement ? (document.activeElement.tagName + '#' + document.activeElement.id + '.' + document.activeElement.className) : 'null'",
  );
  assert.fail(`CDP Tab did not land on ${targetSelector} (activeElement was ${actual})`);
}

async function readFocusRingMetrics(page) {
  return page.evaluate(`(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    const cs = getComputedStyle(el);
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const parentBgStack = [];
    let cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      parentBgStack.unshift(getComputedStyle(cur).backgroundColor);
      cur = cur.parentElement;
    }
    const ownBgStack = [...parentBgStack, cs.backgroundColor];
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || "",
      className: typeof el.className === "string" ? el.className : "",
      matchesFocusVisible: el.matches(":focus-visible"),
      outlineStyle: cs.outlineStyle,
      outlineWidth: parseFloat(cs.outlineWidth) || 0,
      outlineOffset: parseFloat(cs.outlineOffset) || 0,
      outlineColor: cs.outlineColor,
      bodyBg,
      parentBgStack,
      ownBgStack,
    };
  })()`);
}

function buildStatusPayload(nowMs) {
  const sessionItems = [];
  for (let i = 0; i < 105; i += 1) {
    sessionItems.push({
      id: `sess-a11y-${String(i + 1).padStart(3, "0")}`,
      client: i % 2 === 0 ? "workstation-1" : "workstation-2",
      dimensions: { project: i % 3 === 0 ? "agent-lb" : "ops-cli" },
      active: i < 2,
      requests: 3 + (i % 7),
      starved: 0,
      pins: { sonnet: "production-anthropic-enterprise-primary-team-alpha@example.com" },
      tokens: {
        sonnet: { input: 1200 + i * 10, output: 450 + i * 5, cacheRead: 800, cacheCreation: 120, context: 2200 },
      },
      lastSeen: nowMs - i * 15000,
    });
  }

  return {
    ok: true,
    version: "2.4.0",
    server: { uptimeSeconds: 7260 },
    uptimeSeconds: 7260,
    currentAccount: "production-anthropic-enterprise-primary-team-alpha@example.com",
    draining: false,
    activeRequests: 0,
    crossProviderFallback: true,
    expiryRouting: { enabled: true },
    autoHealthCheck: { enabled: true, intervalSeconds: 900, nextRunAt: nowMs + 600000 },
    accounts: [
      {
        id: "acct-claude-primary",
        name: "production-anthropic-enterprise-primary-team-alpha@example.com",
        provider: "anthropic",
        type: "oauth",
        priority: 0,
        disabled: false,
        hasClaudeMax: true,
        healthy: true,
        available: true,
        sessions: 2,
        activeSessions: 2,
        lastUsedAt: nowMs - 60000,
        drain: { draining: true, mode: "pre-quota", reason: "pre-quota-auto-drain" },
        quota: {
          unified5h: 0.94,
          unified5hReset: Math.floor((nowMs + 3600000) / 1000),
          unified7d: 0.52,
          unified7dReset: Math.floor((nowMs + 86400000 * 3) / 1000),
          scopedWeekly: {
            sonnet: { utilization: 0.34, resetAt: Math.floor((nowMs + 86400000 * 3) / 1000) },
          },
        },
        usage: {
          totalRequests: 140,
          totalTokens: 96000,
          inputTokens: 64000,
          outputTokens: 32000,
          lastUsed: nowMs - 60000,
        },
      },
      {
        id: "acct-claude-api",
        name: "claude-api-backup",
        provider: "anthropic",
        type: "api",
        priority: 1,
        disabled: false,
        healthy: true,
        available: true,
        sessions: 1,
        activeSessions: 1,
        lastUsedAt: nowMs - 180000,
        quota: {
          unified5h: 0.18,
          unified5hReset: Math.floor((nowMs + 5400000) / 1000),
          unified7d: 0.21,
          unified7dReset: Math.floor((nowMs + 86400000 * 4) / 1000),
        },
        usage: {
          totalRequests: 48,
          totalTokens: 31000,
          inputTokens: 21000,
          outputTokens: 10000,
          lastUsed: nowMs - 180000,
        },
      },
      {
        id: "acct-claude-error",
        name: "claude-expired-oauth",
        provider: "anthropic",
        type: "oauth",
        priority: 2,
        disabled: false,
        healthy: false,
        available: false,
        unavailable: "error",
        lastError: { error: "OAuth token expired", at: nowMs - 30000 },
        usage: {
          totalRequests: 12,
          totalTokens: 8200,
          inputTokens: 5200,
          outputTokens: 3000,
          lastUsed: nowMs - 900000,
        },
      },
      {
        id: "acct-codex-primary",
        name: "codex-workstation-shared-overflow-account@example.com",
        provider: "codex",
        type: "oauth",
        priority: 0,
        disabled: false,
        planType: "plus",
        healthy: true,
        available: true,
        sessions: 1,
        activeSessions: 1,
        lastUsedAt: nowMs - 120000,
        drain: { draining: true, mode: "pre-quota", reason: "pre-quota-auto-drain" },
        quota: {
          unified5h: 0.95,
          unified5hReset: Math.floor((nowMs + 7200000) / 1000),
          unified7d: 0.44,
          unified7dReset: Math.floor((nowMs + 86400000 * 5) / 1000),
        },
        usage: {
          totalRequests: 36,
          totalTokens: 24000,
          inputTokens: 16000,
          outputTokens: 8000,
          lastUsed: nowMs - 120000,
        },
      },
      {
        id: "acct-codex-disabled",
        name: "codex-disabled-reserve",
        provider: "codex",
        type: "oauth",
        priority: 1,
        disabled: true,
        healthy: false,
        available: false,
        unavailable: "disabled",
        usage: {
          totalRequests: 4,
          totalTokens: 2100,
          inputTokens: 1400,
          outputTokens: 700,
          lastUsed: nowMs - 3600000,
        },
      },
    ],
    routes: [
      {
        name: "sonnet",
        match: ["claude-sonnet-*"],
        target: "production-anthropic-enterprise-primary-team-alpha@example.com",
        accounts: [
          { name: "production-anthropic-enterprise-primary-team-alpha@example.com", eligible: true },
          { name: "claude-api-backup", eligible: true },
        ],
      },
    ],
    defaultTarget: "production-anthropic-enterprise-primary-team-alpha@example.com",
    blockedModels: [],
    sessions: {
      mode: "adaptive",
      active: 2,
      known: sessionItems.length,
      items: sessionItems,
    },
    clientKeys: [
      {
        name: "workstation-1",
        maskedKey: "tc-***mock1",
        createdAt: nowMs - 86400000,
        permissions: {},
      },
    ],
    clients: {
      "workstation-1": {
        requests: 140,
        connections: 2,
        inputTokens: 64000,
        outputTokens: 32000,
        lastUsed: nowMs - 60000,
      },
    },
  };
}

function buildAnalyticsPayload(nowMs) {
  const series = [];
  for (let i = 0; i < 8; i += 1) {
    series.push({
      ts: nowMs - (7 - i) * 3600000,
      requests: 18 + i * 5,
      tokens: 14000 + i * 3200,
      errors: i % 3 === 0 ? 1 : 0,
      failovers: i % 4 === 0 ? 1 : 0,
      avgQuotaUtil: 0.35 + i * 0.05,
      maxQuotaUtil: 0.5 + i * 0.06,
      ttftP50Ms: 260 + i * 20,
      ttftP95Ms: 620 + i * 50,
    });
  }
  return {
    ok: true,
    range: "24h",
    summary: {
      requests: 284,
      totalTokens: 218000,
      errors: 3,
      failovers: 2,
      errorRate: 0.011,
      ttftP50Ms: 330,
      ttftP95Ms: 840,
    },
    series,
    byAccount: {
      "production-anthropic-enterprise-primary-team-alpha@example.com": {
        requests: 190,
        totalTokens: 148000,
        errors: 2,
        failovers: 1,
        ttftP50Ms: 310,
        ttftP95Ms: 790,
      },
      "codex-workstation-shared-overflow-account@example.com": {
        requests: 94,
        totalTokens: 70000,
        errors: 1,
        failovers: 1,
        ttftP50Ms: 380,
        ttftP95Ms: 880,
      },
    },
    byClient: {
      "workstation-1": { requests: 284, totalTokens: 218000, errors: 3, failovers: 2 },
    },
    filters: {
      accounts: [
        "production-anthropic-enterprise-primary-team-alpha@example.com",
        "claude-api-backup",
        "codex-workstation-shared-overflow-account@example.com",
      ],
      clients: ["workstation-1"],
      providers: ["anthropic", "codex"],
    },
  };
}

function buildAlertsPayload(nowMs) {
  const evaluatedAt = new Date(nowMs - 10000).toISOString();
  const sinceIso = new Date(nowMs - 180000).toISOString();
  return {
    ok: true,
    evaluatedAt,
    firingCount: 1,
    alerts: [
      {
        id: "pool_quota_high",
        name: "High pool quota utilization",
        i18nKey: "alert.pool_quota_high",
        severity: "critical",
        firing: true,
        since: sinceIso,
        summary: "High pool quota utilization (>= 90%) on providers: anthropic",
        details: {
          threshold: 0.9,
          byProvider: { anthropic: { avg: 0.94, highCount: 1, count: 3, firing: true } },
          highAccounts: [{ name: "production-anthropic-enterprise-primary-team-alpha@example.com", utilization: 0.94 }],
        },
      },
      {
        id: "high_error_rate",
        name: "High error rate",
        i18nKey: "alert.high_error_rate",
        severity: "warning",
        firing: false,
        summary: "Error rate normal (0/120 failures over 300s)",
        details: { failures: 0, requests: 120, errorRate: 0, windowSeconds: 300 },
      },
      {
        id: "event_loop_lag",
        name: "Event loop lag",
        i18nKey: "alert.event_loop_lag",
        severity: "warning",
        firing: false,
        summary: "Event loop lag normal: p99 11ms, last 3ms",
        details: { p99LagMs: 11, lastLagMs: 3, maxLagMs: 16, stallCount: 0, thresholdMs: 500 },
      },
    ],
  };
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

async function startMockA11yServer(t) {
  const html = renderDashboardHtml();
  const csp = dashboardCsp(html);
  const nowMs = Date.now();
  const state = {
    requireAuth: false,
    corruptNextStatus: false,
    agyLoginCounter: 0,
    agyCancelRequests: [],
  };
  const openStreams = new Set();

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    const sendJson = (obj, status = 200, extraHeaders = {}) => {
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...extraHeaders,
      });
      res.end(JSON.stringify(obj));
    };

    if (
      pathname === "/dashboard" ||
      pathname === "/agent-lb/dashboard" ||
      pathname.startsWith("/dashboard/") ||
      pathname.startsWith("/agent-lb/dashboard/")
    ) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": csp,
        "cache-control": "no-store",
      });
      res.end(html);
      return;
    }

    if (pathname === "/agent-lb/api/auth/verify") {
      if (state.requireAuth) {
        sendJson({ ok: false, authenticated: false, webAuthEnabled: false }, 401);
        return;
      }
      sendJson({ ok: true, authenticated: true, webAuthEnabled: false, role: "admin" });
      return;
    }

    if (pathname === "/agent-lb/api/auth/login" && req.method === "POST") {
      state.requireAuth = false;
      sendJson(
        { ok: true },
        200,
        { "set-cookie": "agentlb_session=a11y-session; HttpOnly; SameSite=Strict; Path=/" },
      );
      return;
    }

    if (pathname === "/agent-lb/reload" && req.method === "POST") {
      sendJson({ ok: true, added: 0 });
      return;
    }

    if (pathname === "/agent-lb/status") {
      if (state.corruptNextStatus) {
        state.corruptNextStatus = false;
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end("{invalid-json-for-err-live-region");
        return;
      }
      sendJson(buildStatusPayload(nowMs));
      return;
    }

    if (pathname === "/agent-lb/api/agy/accounts") {
      sendJson({
        ok: true,
        accounts: [
          {
            id: "agy-a11y-1",
            email: "agy-primary-a11y@example.com",
            name: "AGY Primary Ops",
            enabled: true,
            healthy: true,
            requests: 18,
            subscription: { id: "pro", name: "Google AI Pro" },
            modelCatalog: {
              available: true,
              stale: false,
              models: ["gemini-3.8-flash-high", "gemini-4-argon-medium"],
            },
            diagnostics: {
              status: "available",
              checkedAt: nowMs - 60000,
              telemetry: {
                plan: { observedAt: nowMs - 60000, stale: false, data: { label: "Google AI Pro", tierId: "pro" } },
                models: {
                  observedAt: nowMs - 60000,
                  stale: false,
                  data: [
                    { id: "gemini-3.8-flash-high", displayName: "Gemini 3.8 Flash High", remainingFraction: 0.85, resetAt: nowMs + 7200000 },
                  ],
                },
              },
            },
            stats: { requests: 18, inputTokens: 12000, outputTokens: 4000, lastAt: nowMs - 120000 },
          },
          {
            id: "agy-a11y-2",
            email: "agy-quota-blocked@example.com",
            name: "AGY Quota Blocked",
            enabled: true,
            healthy: true,
            quotaUntil: nowMs + 3600000,
            quotaMessage: "Quota exhausted until next window",
            subscription: { id: "free", name: "Free" },
            stats: { requests: 9, inputTokens: 5100, outputTokens: 1900, lastAt: nowMs - 400000 },
          },
        ],
        models: ["gemini-3.8-flash-high", "gemini-4-argon-medium"],
        events: [],
        queue: [],
        routing: { pinned: null },
      });
      return;
    }

    if (pathname === "/agent-lb/api/agy/history") {
      sendJson({ ok: true, batches: [] });
      return;
    }

    if (pathname === "/agent-lb/api/agy/login/start" && req.method === "POST") {
      state.agyLoginCounter += 1;
      sendJson({
        ok: true,
        loginId: `agy-login-test-${state.agyLoginCounter}`,
        url: "https://accounts.google.com/o/oauth2/auth",
        expiresInMs: 58000,
      });
      return;
    }

    if (pathname === "/agent-lb/api/agy/login/cancel" && req.method === "POST") {
      const body = await readJsonBody(req);
      state.agyCancelRequests.push(body.loginId || null);
      sendJson({ ok: true });
      return;
    }

    if (pathname === "/agent-lb/api/accounts/usage") {
      sendJson({
        ok: true,
        accounts: [
          {
            name: "production-anthropic-enterprise-primary-team-alpha@example.com",
            provider: "anthropic",
            totalRequests: 140,
            totalTokens: 96000,
            inputTokens: 64000,
            outputTokens: 32000,
            byClient: {
              "workstation-1": {
                requests: 140,
                inputTokens: 64000,
                outputTokens: 32000,
                cacheReadTokens: 12000,
                cacheCreationTokens: 2000,
                totalTokens: 96000,
                lastUsed: nowMs - 60000,
              },
            },
            bySession: {
              "sess-a11y-001": {
                sessionTitle: "A11Y audit session",
                project: "agent-lb",
                model: "claude-sonnet-4-5",
                client: "workstation-1",
                requests: 22,
                totalTokens: 18500,
                lastUsed: nowMs - 60000,
              },
            },
          },
        ],
      });
      return;
    }

    if (pathname === "/agent-lb/api/test/models" || pathname === "/api/test/models") {
      sendJson({
        ok: true,
        models: {
          anthropic: ["claude-sonnet-4-5", "claude-haiku-4-5-20251001"],
          codex: ["gpt-5.3-codex", "gpt-5.6-sol"],
        },
      });
      return;
    }

    if (pathname === "/agent-lb/api/keys") {
      sendJson({
        ok: true,
        keys: [
          {
            name: "workstation-1",
            maskedKey: "tc-***mock1",
            createdAt: nowMs - 86400000,
            permissions: {},
          },
        ],
        primaryKeyMasked: "tc-master***",
      });
      return;
    }

    if (pathname === "/agent-lb/api/workstations/status") {
      sendJson({ ok: true, workstations: [] });
      return;
    }

    if (pathname === "/agent-lb/api/analytics") {
      sendJson(buildAnalyticsPayload(nowMs));
      return;
    }

    if (pathname === "/agent-lb/api/routing") {
      sendJson({
        ok: true,
        routes: [
          {
            name: "claude-primary-route",
            match: ["claude-sonnet-*"],
            provider: "anthropic",
            accounts: ["production-anthropic-enterprise-primary-team-alpha@example.com"],
            fallbackPools: [
              { provider: "anthropic", accounts: ["claude-api-backup"] },
              { provider: "codex", accounts: ["codex-workstation-shared-overflow-account@example.com"] },
            ],
          },
        ],
        fallbackPolicy: {
          mode: "explicit",
          rules: [{ from: "anthropic", to: "codex", on: ["quota", "error"] }],
        },
        blockedModels: [],
        accountModelMaps: [],
        routing: { autoDrainMargin: 0.05, latencyWeight: 0.4 },
        accounts: [
          { id: "acct-claude-primary", name: "production-anthropic-enterprise-primary-team-alpha@example.com", provider: "anthropic" },
          { id: "acct-claude-api", name: "claude-api-backup", provider: "anthropic" },
          { id: "acct-codex-primary", name: "codex-workstation-shared-overflow-account@example.com", provider: "codex" },
        ],
        clientKeys: [{ name: "workstation-1" }],
      });
      return;
    }

    if (pathname === "/agent-lb/api/alerts") {
      sendJson(buildAlertsPayload(nowMs));
      return;
    }

    if (pathname === "/agent-lb/api/alerts/config") {
      sendJson({
        ok: true,
        config: {
          enabled: true,
          cooldownSeconds: 300,
          evalIntervalSeconds: 30,
          thresholds: {
            poolQuota: 0.9,
            ttftSpikeMs: 15000,
            ttftMinSamples: 5,
            eventLoopLagMs: 500,
            agyQueueSaturation: 0.8,
            oauthExpiryWarnSeconds: 86400,
            clientKeyExpiryWarnSeconds: 604800,
          },
          smtp: { enabled: false },
          webhooks: [
            {
              id: "ops-webhook-1",
              name: "Ops Alerts",
              enabled: true,
              url: "https://hooks.example.com/alerts",
              minSeverity: "warning",
              timeoutMs: 5000,
            },
          ],
        },
      });
      return;
    }

    if (
      (pathname === "/agent-lb/api/accounts/bulk" || pathname === "/agent-lb/api/bulk/accounts") &&
      req.method === "POST"
    ) {
      sendJson({ ok: true, results: [] });
      return;
    }

    if (pathname === "/agent-lb/api/inspector/requests") {
      sendJson({ ok: true, events: [], stats: { total: 0, errors: 0, failovers: 0 } });
      return;
    }

    if (pathname === "/agent-lb/api/inspector/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": ok\n\n");
      openStreams.add(res);
      req.on("close", () => openStreams.delete(res));
      return;
    }

    sendJson({ ok: true });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    for (const stream of openStreams) {
      try {
        stream.end();
      } catch {
        // Ignore already-closed streams.
      }
    }
    openStreams.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  });

  return { base, state };
}

// ============================================================================
// PART 1: Static WCAG 2.1 AA, ARIA, Motion, i18n & Client Module Audits
// ============================================================================

test("A11Y-01 static: styles.css defines global :focus-visible, reduced-motion query, zero unconditional outline:none, zero Layer 3 hardcoded colors, and strictly 3 max-width breakpoints", () => {
  const stylesCss = fs.readFileSync(path.join(ROOT, "src/dashboard/styles.css"), "utf8");
  const cleaned = stripCssComments(stylesCss);

  assert.match(cleaned, /:focus-visible\s*\{[^}]*outline\s*:\s*2px\s+solid\s+var\(--focus-ring\)/i);
  assert.match(cleaned, /:focus-visible\s*\{[^}]*outline-offset\s*:\s*2px/i);
  assert.match(cleaned, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/i);
  assert.match(cleaned, /animation-duration\s*:\s*0\.01ms\s*!important/i);
  assert.match(cleaned, /transition-duration\s*:\s*0\.01ms\s*!important/i);
  assert.match(cleaned, /\.agy-checking::before\s*\{[^}]*animation\s*:\s*none\s*!important/i);

  // Every outline: none in styles.css must be scoped strictly to :not(:focus-visible)
  const outlineNoneMatches = [...cleaned.matchAll(/([^{};]+)\{([^{}]*outline\s*:\s*none\s*;[^{}]*)\}/gi)];
  assert.ok(outlineNoneMatches.length >= 1, "Expected pointer-only :focus:not(:focus-visible) outline:none rule");
  for (const [, rawSelectors] of outlineNoneMatches) {
    const selectors = rawSelectors.split(",").map((s) => s.trim()).filter(Boolean);
    for (const sel of selectors) {
      assert.ok(
        sel.includes(":not(:focus-visible)"),
        `Unconditional outline:none selector forbidden in styles.css: "${sel}"`,
      );
    }
  }

  // Zero hardcoded colors outside Layer 2 :root and [data-theme="light"]
  const layer3Css = stripTokenThemeBlocks(stylesCss);
  const colorLiteralRe = /(?:#[0-9a-f]{3,8}\b|rgba?\s*\()/i;
  const colorViolations = [];
  for (const { prop, val } of extractCssDeclarations(layer3Css)) {
    if (colorLiteralRe.test(val)) colorViolations.push(`${prop}: ${val}`);
  }
  assert.deepEqual(colorViolations, [], "styles.css Layer 3 must have 0 hardcoded color literals");

  // Strictly 3 max-width breakpoints (1280px, 1024px, 640px)
  assert.deepEqual(extractMaxWidthBreakpoints(stylesCss), ["1280px", "1024px", "640px"]);

  // @media (max-width: 1024px) .main-nav-tabs keeps 4px vertical padding for focus-ring clearance
  const bp1024Idx = cleaned.indexOf("@media (max-width: 1024px)");
  const bp640Idx = cleaned.indexOf("@media (max-width: 640px)");
  assert.ok(bp1024Idx !== -1 && bp640Idx > bp1024Idx);
  const bp1024Block = cleaned.slice(bp1024Idx, bp640Idx);
  assert.match(
    bp1024Block,
    /\.main-nav-tabs\s*\{[^}]*padding\s*:\s*var\(--space-1\)\s+var\(--space-4\)\s+var\(--space-1\)\s+var\(--space-1\)/,
    "@media (max-width: 1024px) .main-nav-tabs must define 4px top/bottom padding via var(--space-1)",
  );
});

test("A11Y-02, A11Y-03 & A11Y-04 static: template.html wires WAI-ARIA tablist/tabs/tabpanels, 8 modal dialogs, live regions, lang toggle aria-label, and strict v2.3 zero-style blocks", () => {
  const html = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");

  // #mainNavTabs tablist
  const navMatch = html.match(/<nav\b[^>]*\bid="mainNavTabs"[^>]*>/);
  assert.ok(navMatch, "Missing #mainNavTabs in template.html");
  assert.match(navMatch[0], /\brole="tablist"/);
  assert.match(navMatch[0], /\baria-orientation="horizontal"/);
  assert.match(navMatch[0], /\bdata-i18n-aria-label="mainNavAriaLabel"/);

  // All 7 tabs + 7 tabpanels
  for (let i = 0; i < TAB_DEFS.length; i += 1) {
    const { btnId, paneId } = TAB_DEFS[i];
    const btnMatch = html.match(new RegExp(`<button\\b[^>]*\\bid="${btnId}"[^>]*>`));
    assert.ok(btnMatch, `Missing tab button #${btnId}`);
    assert.match(btnMatch[0], /\brole="tab"/);
    assert.match(btnMatch[0], new RegExp(`\\baria-controls="${paneId}"`));
    assert.match(btnMatch[0], new RegExp(`\\baria-selected="${i === 0 ? "true" : "false"}"`));
    assert.match(btnMatch[0], new RegExp(`\\btabindex="${i === 0 ? "0" : "-1"}"`));

    const paneMatch = html.match(new RegExp(`<div\\b[^>]*\\bid="${paneId}"[^>]*>`));
    assert.ok(paneMatch, `Missing tabpanel #${paneId}`);
    assert.match(paneMatch[0], /\brole="tabpanel"/);
    assert.match(paneMatch[0], new RegExp(`\\baria-labelledby="${btnId}"`));
  }

  // All 8 modal dialogs + close buttons
  for (const modal of MODAL_DEFS) {
    const block = extractBalancedElementById(html, modal.id);
    assert.ok(block, `Missing modal backdrop #${modal.id}`);
    assert.match(
      block.html,
      new RegExp(`<div\\b[^>]*class="[^"]*\\bmodal-box\\b[^"]*"[^>]*\\brole="dialog"[^>]*\\baria-modal="true"[^>]*\\baria-labelledby="${modal.titleId}"[^>]*\\btabindex="-1"`),
      `Modal #${modal.id} .modal-box must declare role="dialog" aria-modal="true" aria-labelledby="${modal.titleId}" tabindex="-1"`,
    );
    assert.match(
      block.html,
      new RegExp(`\\bid="${modal.titleId}"`),
      `Modal #${modal.id} must contain heading/title element #${modal.titleId}`,
    );
    const closeMatch = block.html.match(new RegExp(`<button\\b[^>]*\\bid="${modal.closeId}"[^>]*>`));
    assert.ok(closeMatch, `Modal #${modal.id} missing close button #${modal.closeId}`);
    assert.match(closeMatch[0], /\bclass="[^"]*\bmodal-close\b[^"]*"/);
    assert.match(closeMatch[0], /\bdata-i18n-aria-label="btnClose"/);
  }

  // Live regions
  const liveSpecs = [
    ["err", "alert", "assertive"],
    ["problems", "status", "polite"],
    ["note", "status", "polite"],
    ["keyboxErr", "alert", "assertive"],
    ["keyboxInfo", "status", "polite"],
    ["agyLoginResult", "status", "polite"],
  ];
  for (const [id, role, live] of liveSpecs) {
    const m = html.match(new RegExp(`<div\\b[^>]*\\bid="${id}"[^>]*>`));
    assert.ok(m, `Missing live region #${id}`);
    assert.match(m[0], new RegExp(`\\brole="${role}"`), `#${id} must carry role="${role}"`);
    assert.match(m[0], new RegExp(`\\baria-live="${live}"`), `#${id} must carry aria-live="${live}"`);
  }

  // Language toggles carry data-i18n-aria-label="btnLangToggleAria"
  for (const langBtnId of ["btnLangToggle", "btnLoginLangToggle"]) {
    const m = html.match(new RegExp(`<button\\b[^>]*\\bid="${langBtnId}"[^>]*>`));
    assert.ok(m, `Missing #${langBtnId}`);
    assert.match(m[0], /\bdata-i18n-aria-label="btnLangToggleAria"/);
  }

  // Strict v2.3 blocks preserve <div> root with zero style=, zero <form, zero on*=
  for (const blockId of STRICT_V23_BLOCKS) {
    const block = extractBalancedElementById(html, blockId);
    assert.ok(block, `Missing strict v2.3 block #${blockId}`);
    assert.equal(block.tagName, "div", `Strict v2.3 block #${blockId} must have a <div> root`);
    assert.equal(/\bstyle\s*=/i.test(block.html), false, `#${blockId} must contain 0 inline style= attributes`);
    assert.equal(/<form\b/i.test(block.html), false, `#${blockId} must contain 0 <form elements`);
    assert.equal(/\bon[a-z]+\s*=/i.test(block.html), false, `#${blockId} must contain 0 inline on*= handlers`);
  }
});

test("A11Y-02, A11Y-03 & A11Y-04 static: 01-i18n.js Phase 14 parity/zero-emoji and client modules 02..10 accessibility invariants", () => {
  const dict = loadI18nDictionary();
  assert.deepEqual(Object.keys(dict.pl).sort(), Object.keys(dict.en).sort(), "I18N.pl and I18N.en must have 100% key parity");

  const requiredKeys = [
    "mainNavAriaLabel",
    "routingPoolMoveUpTitle",
    "routingPoolMoveDownTitle",
    "btnLangToggleAria",
    "btnPrevPage",
    "btnNextPage",
    "btnCancelRename",
    "btnClose",
  ];
  for (const key of requiredKeys) {
    assert.ok(typeof dict.pl[key] === "string" && dict.pl[key].trim().length > 0, `Missing I18N.pl.${key}`);
    assert.ok(typeof dict.en[key] === "string" && dict.en[key].trim().length > 0, `Missing I18N.en.${key}`);
    assert.equal(UI_EMOJI_RE.test(dict.pl[key]), false, `Emoji forbidden in I18N.pl.${key}`);
    UI_EMOJI_RE.lastIndex = 0;
    assert.equal(UI_EMOJI_RE.test(dict.en[key]), false, `Emoji forbidden in I18N.en.${key}`);
    UI_EMOJI_RE.lastIndex = 0;
  }

  const client02 = fs.readFileSync(path.join(ROOT, "src/dashboard/client/02-accounts-ui.js"), "utf8");
  const client03 = fs.readFileSync(path.join(ROOT, "src/dashboard/client/03-auth-and-actions.js"), "utf8");
  const client04 = fs.readFileSync(path.join(ROOT, "src/dashboard/client/04-agy.js"), "utf8");
  const client08 = fs.readFileSync(path.join(ROOT, "src/dashboard/client/08-routing-editor.js"), "utf8");
  const client09 = fs.readFileSync(path.join(ROOT, "src/dashboard/client/09-alerts-and-bulk.js"), "utf8");
  const client10 = fs.readFileSync(path.join(ROOT, "src/dashboard/client/10-router-and-boot.js"), "utf8");

  assert.match(client02, /\bbtnPrevPage\b/);
  assert.match(client02, /\bbtnNextPage\b/);
  assert.match(client02, /renderProblems\._lastSig/);
  const usageBtnTypeMatches = client02.match(/usageBtn\.type\s*=\s*['"]button['"]/g) || [];
  assert.equal(usageBtnTypeMatches.length, 1, "02-accounts-ui.js must declare usageBtn.type = 'button' exactly once");

  assert.match(client03, /\bfunction\s+registerModalDismissHandler\b/);
  assert.match(client03, /\bfunction\s+dismissModal\b/);
  assert.match(client04, /\bbtnCancelRename\b/);
  assert.match(client04, /registerModalDismissHandler\(\s*['"]modalAgyLogin['"]\s*,\s*agyCloseLogin\s*\)/);
  assert.match(client08, /\broutingPoolMoveUpTitle\b/);
  assert.match(client08, /\broutingPoolMoveDownTitle\b/);
  assert.match(client09, /registerModalDismissHandler\(\s*['"]modalBulkConfirm['"]/);
  assert.match(client10, /prefers-reduced-motion:\s*reduce/);

  const strictClientFiles = [
    "02-accounts-ui.js",
    "03-auth-and-actions.js",
    "04-agy.js",
    "05-usage-and-chat.js",
    "06-inspector.js",
    "07-analytics.js",
    "08-routing-editor.js",
    "09-alerts-and-bulk.js",
    "10-router-and-boot.js",
  ];
  for (const file of strictClientFiles) {
    const src = fs.readFileSync(path.join(ROOT, "src/dashboard/client", file), "utf8");
    assert.equal(/\binnerHTML\b/.test(src), false, `${file} must contain 0 innerHTML references`);
  }
});

// ============================================================================
// PART 2: Headless Chromium CDP E2E Suite — ALL 14 UI-SPEC Backstops
// ============================================================================

test("Phase 14 Chromium CDP E2E: all 14 UI-SPEC backstops (A11Y-01..A11Y-05) with real keystrokes, reduced motion, 8 modals, AGY cancel, visual/responsive sign-off & clean teardown", async (t) => {
  const chromeBin = resolveChromeOrSkip(t);
  if (!chromeBin) return;

  const { base, state } = await startMockA11yServer(t);
  let browser = null;
  let browserPid = null;

  try {
    browser = await launchBrowser({ chromeBin });
    browserPid = browser.pid;
    const page = await browser.openPage();
    await setViewport(page, 1440, 900);

    // ------------------------------------------------------------------------
    // Subtest A (A11Y-01 — Backstops E1-1, E1-3, E1-4):
    // Real CDP Tab :focus-visible in dark & light themes (including #keybox input),
    // prefers-reduced-motion: reduce, and 768x1024 + 375x812 tab focus ring clearance.
    // ------------------------------------------------------------------------
    await t.test("Subtest A (A11Y-01): real CDP Tab :focus-visible contrast >= 3.0:1 (dark & light), prefers-reduced-motion, and 768/375 #mainNavTabs focus-ring clearance", async () => {
      // First load with auth required so we verify #keybox input & #goKey under real CDP Tab
      state.requireAuth = true;
      await page.goto(`${base}/dashboard`);
      await page.waitFor("getComputedStyle(document.getElementById('keybox')).display === 'block'");
      const apiKeyVisible = await page.evaluate(
        "getComputedStyle(document.getElementById('apiKeyView')).display === 'block'",
      );
      if (!apiKeyVisible) {
        await page.click("#linkToggleApiKey");
        await page.waitFor("getComputedStyle(document.getElementById('apiKeyView')).display === 'block'");
      }

      for (const theme of ["dark", "light"]) {
        await page.evaluate(`(() => {
          document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)});
        })()`);
        await focusViaTabToElement(page, "#key");
        const loginInputFocus = await readFocusRingMetrics(page);
        assert.ok(loginInputFocus, `Login #key focus metrics missing (${theme})`);
        assert.equal(loginInputFocus.matchesFocusVisible, true, `#key must match :focus-visible (${theme})`);
        assert.equal(loginInputFocus.outlineStyle, "solid", `#key outline must be solid (${theme})`);
        assert.ok(loginInputFocus.outlineWidth >= 2, `#key outlineWidth >= 2px (${theme})`);
        assert.ok(loginInputFocus.outlineOffset >= 2, `#key outlineOffset >= 2px (${theme})`);
        const ratio = computeContrastRatio(loginInputFocus.outlineColor, loginInputFocus.parentBgStack, loginInputFocus.bodyBg);
        assert.ok(ratio >= 3.0, `#key focus ring contrast ${ratio.toFixed(2)} must be >= 3.0 (${theme})`);
      }

      // Restore dark theme and authenticate into full dashboard
      await page.evaluate('document.documentElement.setAttribute("data-theme", "dark")');
      await page.fill("#key", "a11y-mock-key");
      await page.click("#goKey");
      await page.waitFor("getComputedStyle(document.getElementById('app')).display !== 'none' && document.querySelectorAll('#listClaude .card').length >= 3 && document.querySelectorAll('#listAgy .card').length >= 2");

      // Check real CDP Tab :focus-visible across diverse interactive controls in BOTH dark and light themes
      const controlSelectors = [
        "#btnOpenTestChat",
        "#tabBtnAccounts",
        "#routesDetails > summary",
        "#btnTogglePolicyPanel",
        "#selDistributeSessions",
        "#chkExpiryRouting",
        "#listClaude .card .btn-icon",
      ];

      let expandedPolicyForA11y = false;
      try {
        for (const theme of ["dark", "light"]) {
          await page.evaluate(`document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)})`);
          const expectedBodyBg = theme === "light" ? "rgb(246, 248, 250)" : "rgb(13, 17, 23)";
          await page.waitFor(`getComputedStyle(document.body).backgroundColor === ${JSON.stringify(expectedBodyBg)}`);

          expandedPolicyForA11y = await page.evaluate(`(() => {
            const p = document.getElementById("fleetPolicyPanel");
            const btn = document.getElementById("btnTogglePolicyPanel");
            if (p && p.classList.contains("policy-collapsed") && btn) {
              btn.click();
              return true;
            }
            return false;
          })()`);

          for (const selector of controlSelectors) {
            await focusViaTabToElement(page, selector);
            const metrics = await readFocusRingMetrics(page);
            assert.ok(metrics, `Expected focus metrics for ${selector} (${theme})`);
            assert.equal(metrics.matchesFocusVisible, true, `${selector} must match :focus-visible via CDP Tab (${theme})`);
            assert.equal(metrics.outlineStyle, "solid", `${selector} outlineStyle must be solid (${theme})`);
            assert.ok(metrics.outlineWidth >= 2, `${selector} outlineWidth must be >= 2px, got ${metrics.outlineWidth} (${theme})`);
            assert.ok(metrics.outlineOffset >= 2, `${selector} outlineOffset must be >= 2px, got ${metrics.outlineOffset} (${theme})`);
            const ringContrast = computeContrastRatio(metrics.outlineColor, metrics.parentBgStack, metrics.bodyBg);
            assert.ok(
              ringContrast >= 3.0,
              `${selector} focus-ring contrast ${ringContrast.toFixed(2)}:1 must be >= 3.0:1 in ${theme} theme`,
            );
          }

          if (expandedPolicyForA11y) {
            await page.evaluate(`(() => {
              const p = document.getElementById("fleetPolicyPanel");
              const btn = document.getElementById("btnTogglePolicyPanel");
              if (p && !p.classList.contains("policy-collapsed") && btn) {
                btn.click();
              }
            })()`);
            expandedPolicyForA11y = false;
          }

          // Also verify modal .modal-close + textarea (.chat-textarea) + link (a[href] inside #modalAgyLogin) via real CDP Tab
          await page.click("#btnOpenTestChat");
          await page.waitFor("getComputedStyle(document.getElementById('modalTestChat')).display === 'flex'");
          for (const modalSel of ["#modalTestChat .modal-close", "#testChatMessage"]) {
            await focusViaTabToElement(page, modalSel);
            const m = await readFocusRingMetrics(page);
            assert.equal(m.matchesFocusVisible, true, `${modalSel} must match :focus-visible (${theme})`);
            assert.equal(m.outlineStyle, "solid", `${modalSel} outlineStyle must be solid (${theme})`);
            assert.ok(m.outlineWidth >= 2 && m.outlineOffset >= 2, `${modalSel} outline >= 2px / offset >= 2px (${theme})`);
            const c = computeContrastRatio(m.outlineColor, m.parentBgStack, m.bodyBg);
            assert.ok(c >= 3.0, `${modalSel} focus ring contrast ${c.toFixed(2)} must be >= 3.0 (${theme})`);
          }
          await dispatchKey(page, "Escape");
          await page.waitFor("getComputedStyle(document.getElementById('modalTestChat')).display === 'none'");

          // Verify a[href] link inside #modalAgyLogin
          await page.click("#btnAgyLogin");
          await page.waitFor("getComputedStyle(document.getElementById('agyLoginStep')).display === 'block'");
          await focusViaTabToElement(page, "#agyLoginLink");
          const linkMetrics = await readFocusRingMetrics(page);
          assert.equal(linkMetrics.matchesFocusVisible, true, `#agyLoginLink must match :focus-visible (${theme})`);
          assert.equal(linkMetrics.outlineStyle, "solid", `#agyLoginLink outlineStyle must be solid (${theme})`);
          assert.ok(linkMetrics.outlineWidth >= 2 && linkMetrics.outlineOffset >= 2);
          const linkContrast = computeContrastRatio(linkMetrics.outlineColor, linkMetrics.parentBgStack, linkMetrics.bodyBg);
          assert.ok(linkContrast >= 3.0, `#agyLoginLink focus contrast ${linkContrast.toFixed(2)} must be >= 3.0 (${theme})`);
          await dispatchKey(page, "Escape");
          await page.waitFor("getComputedStyle(document.getElementById('modalAgyLogin')).display === 'none'");
        }
      } finally {
        if (expandedPolicyForA11y) {
          await page.evaluate(`(() => {
            const p = document.getElementById("fleetPolicyPanel");
            const btn = document.getElementById("btnTogglePolicyPanel");
            if (p && !p.classList.contains("policy-collapsed") && btn) {
              btn.click();
            }
          })()`).catch(() => {});
        }
        // Reset AGY cancel request tracker & counter after Subtest A link check so Subtest D starts clean
        state.agyCancelRequests.length = 0;
        state.agyLoginCounter = 0;

        // Restore dark theme and wait for body transition to settle
        await page.evaluate('document.documentElement.setAttribute("data-theme", "dark")');
        await page.waitFor('getComputedStyle(document.body).backgroundColor === "rgb(13, 17, 23)"');
      }

      // Backstop E1-3: Emulation.setEmulatedMedia prefers-reduced-motion: reduce
      await page.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
      const reducedMotion = await page.evaluate(`(() => {
        const parseSec = (raw) => {
          if (!raw || raw === "none") return 0;
          const first = String(raw).split(",")[0].trim();
          if (first.endsWith("ms")) return parseFloat(first) / 1000;
          if (first.endsWith("s")) return parseFloat(first);
          return parseFloat(first) || 0;
        };
        const probe = document.createElement("div");
        probe.className = "agy-state-line agy-checking";
        document.body.appendChild(probe);
        const bodyCs = getComputedStyle(document.body);
        const btnCs = getComputedStyle(document.getElementById("btnOpenTestChat"));
        const chev = document.querySelector(".routes-chevron");
        const chevCs = chev ? getComputedStyle(chev) : null;
        const agyBefore = getComputedStyle(probe, "::before");
        const res = {
          mediaMatches: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
          bodyTrans: parseSec(bodyCs.transitionDuration),
          btnTrans: parseSec(btnCs.transitionDuration),
          chevTrans: chevCs ? parseSec(chevCs.transitionDuration) : 0,
          agyBeforeAnimName: agyBefore.animationName,
          agyBeforeAnimDur: parseSec(agyBefore.animationDuration),
        };
        probe.remove();
        return res;
      })()`);
      assert.equal(reducedMotion.mediaMatches, true, "prefers-reduced-motion: reduce media query must match");
      assert.ok(reducedMotion.bodyTrans <= 0.001, `body transitionDuration ${reducedMotion.bodyTrans}s must be <= 0.001s`);
      assert.ok(reducedMotion.btnTrans <= 0.001, `.btn transitionDuration ${reducedMotion.btnTrans}s must be <= 0.001s`);
      assert.ok(reducedMotion.chevTrans <= 0.001, `.routes-chevron transitionDuration ${reducedMotion.chevTrans}s must be <= 0.001s`);
      assert.ok(
        reducedMotion.agyBeforeAnimName === "none" || reducedMotion.agyBeforeAnimDur <= 0.001,
        `Expected .agy-checking::before animation to collapse, got name=${reducedMotion.agyBeforeAnimName} dur=${reducedMotion.agyBeforeAnimDur}`,
      );
      await page.send("Emulation.setEmulatedMedia", { features: [] });

      // Backstop E1-4: Tablet 768x1024 and Mobile 375x812 #mainNavTabs focus ring non-clipping + overflowX <= 0
      for (const [w, h] of [[768, 1024], [375, 812]]) {
        await setViewport(page, w, h);
        await focusViaTabToElement(page, "#tabBtnAccounts");
        const navMetrics = await page.evaluate(`(() => {
          const nav = document.getElementById("mainNavTabs");
          const tab = document.getElementById("tabBtnAccounts");
          const navCs = getComputedStyle(nav);
          const tabCs = getComputedStyle(tab);
          const navRect = nav.getBoundingClientRect();
          const tabRect = tab.getBoundingClientRect();
          return {
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            paddingTop: parseFloat(navCs.paddingTop) || 0,
            paddingBottom: parseFloat(navCs.paddingBottom) || 0,
            matchesFocusVisible: tab.matches(":focus-visible"),
            outlineWidth: parseFloat(tabCs.outlineWidth) || 0,
            outlineOffset: parseFloat(tabCs.outlineOffset) || 0,
            topClearance: tabRect.top - navRect.top,
            bottomClearance: navRect.bottom - tabRect.bottom,
          };
        })()`);
        assert.ok(navMetrics.overflowX <= 0, `Viewport ${w}x${h} must have overflowX <= 0, got ${navMetrics.overflowX}`);
        assert.equal(navMetrics.matchesFocusVisible, true, `Tab must show :focus-visible at ${w}x${h}`);
        assert.ok(navMetrics.paddingTop >= 4 && navMetrics.paddingBottom >= 4, `#mainNavTabs padding-block must be >= 4px at ${w}x${h}`);
        const ringReach = navMetrics.outlineWidth + navMetrics.outlineOffset;
        assert.ok(
          navMetrics.topClearance >= ringReach - 0.5 && navMetrics.bottomClearance >= ringReach - 0.5,
          `Focus ring (${ringReach}px) clipped inside #mainNavTabs at ${w}x${h}: top=${navMetrics.topClearance}, bottom=${navMetrics.bottomClearance}`,
        );
      }

      await setViewport(page, 1440, 900);
      await assertCleanBrowserSecurityState(page, "Subtest A (A11Y-01)");
    });

    // ------------------------------------------------------------------------
    // Subtest B (A11Y-02 — Backstops E2-1, E2-2, E2-4):
    // 0 unlabeled icon/symbol buttons across all 7 tabs, card states, rename,
    // Routing ↑/↓/✕, Workstations ←/→, Alerts webhook ✕, and all 8 modals in PL & EN;
    // PL <-> EN toggle updates aria-label without removing <svg class="ico">;
    // live regions #err, #problems, #note + anti-chatter guard.
    // ------------------------------------------------------------------------
    await t.test("Subtest B (A11Y-02): 0 unlabeled icon/symbol buttons across all views/modals in PL & EN, PL<->EN aria-label & SVG preservation, and live regions", async () => {
      const collectUnlabeledButtons = async (surfaceLabel) => {
        const unlabeled = await page.evaluate(`(() => {
          const SYMBOL_ONLY_RE = /^[←→↑↓✕×✓…+•·-]+$/;
          const isVisible = (node) => {
            let cur = node;
            while (cur && cur !== document.documentElement) {
              if (cur.hidden) return false;
              const cs = getComputedStyle(cur);
              if (cs.display === "none" || cs.visibility === "hidden") return false;
              cur = cur.parentElement;
            }
            const r = node.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const out = [];
          for (const btn of document.querySelectorAll("button")) {
            if (!isVisible(btn)) continue;
            const txt = (btn.textContent || "").replace(/\\s+/g, " ").trim();
            const hasSvg = Boolean(btn.querySelector("svg.ico"));
            const iconOrSymbolOnly = (txt.length === 0 && hasSvg) || (txt.length > 0 && SYMBOL_ONLY_RE.test(txt));
            if (!iconOrSymbolOnly) continue;
            const aria = (btn.getAttribute("aria-label") || "").trim();
            if (!aria) {
              out.push({
                id: btn.id || "",
                cls: typeof btn.className === "string" ? btn.className : "",
                text: txt,
              });
            }
          }
          return out;
        })()`);
        assert.deepEqual(
          unlabeled,
          [],
          `Found unlabeled icon-only/symbol-only buttons on ${surfaceLabel}: ${JSON.stringify(unlabeled)}`,
        );
      };

      const verifyFullSurfaceForLang = async (expectedLang) => {
        // 1. Accounts tab + inline rename on Claude card & AGY card
        await page.click("#tabBtnAccounts");
        await page.waitFor("getComputedStyle(document.getElementById('tabAccounts')).display === 'block'");
        await collectUnlabeledButtons(`tabAccounts (${expectedLang})`);

        // Enter Claude inline rename
        await page.click("#listClaude .card .btn-rename:not(.btn-copy-name)");
        await page.waitFor("Boolean(document.querySelector('#listClaude .card-rename-form'))");
        await collectUnlabeledButtons(`tabAccounts Claude rename (${expectedLang})`);
        await page.click("#listClaude .card-rename-form button[type='button']:last-of-type");
        await page.waitFor("!document.querySelector('#listClaude .card-rename-form')");

        // Enter AGY inline rename and verify btnCancelRename aria-label matches active language
        await page.click("#listAgy .card .btn-rename");
        await page.waitFor("Boolean(document.querySelector('#listAgy .card-rename-form'))");
        await collectUnlabeledButtons(`tabAccounts AGY rename (${expectedLang})`);
        const agyCancelAria = await page.evaluate(`(() => {
          const btn = document.querySelector("#listAgy .card-rename-form button[type='button']");
          return btn ? { aria: btn.getAttribute("aria-label"), hasSvg: Boolean(btn.querySelector("svg.ico")) } : null;
        })()`);
        assert.ok(agyCancelAria && agyCancelAria.hasSvg, `AGY rename cancel must preserve <svg class="ico"> (${expectedLang})`);
        assert.equal(
          agyCancelAria.aria,
          expectedLang === "pl" ? "Anuluj zmianę nazwy" : "Cancel Rename",
          `AGY rename cancel aria-label mismatch in ${expectedLang}`,
        );
        await page.click("#listAgy .card-rename-form button[type='button']");
        await page.waitFor("!document.querySelector('#listAgy .card-rename-form')");

        // 2. Workstations tab (with >= 105 sessions -> ← / → pagination buttons)
        await page.click("#tabBtnWorkstations");
        await page.waitFor("getComputedStyle(document.getElementById('tabWorkstations')).display === 'block' && document.querySelectorAll('#sessionCount button').length === 2");
        await collectUnlabeledButtons(`tabWorkstations (${expectedLang})`);
        const pageBtns = await page.evaluate(`(() => {
          return Array.from(document.querySelectorAll("#sessionCount button")).map((b) => ({
            text: b.textContent.trim(),
            aria: b.getAttribute("aria-label") || "",
          }));
        })()`);
        assert.equal(pageBtns.length, 2);
        assert.equal(pageBtns[0].text, "←");
        assert.equal(pageBtns[1].text, "→");
        assert.ok(pageBtns[0].aria.length > 3 && pageBtns[1].aria.length > 3);
        if (expectedLang === "en") {
          assert.match(pageBtns[0].aria, /previous/i);
          assert.match(pageBtns[1].aria, /next/i);
        }

        // 3. Setup, Inspector, Analytics
        for (const [btnId, paneId, isLegacy] of [
          ["tabBtnSetup", "tabSetup", true],
          ["tabBtnInspector", "tabInspector", false],
          ["tabBtnAnalytics", "tabAnalytics", false],
        ]) {
          await page.click(`#${btnId}`);
          await page.waitFor(
            isLegacy
              ? `getComputedStyle(document.getElementById('${paneId}')).display === 'block'`
              : `!document.getElementById('${paneId}').classList.contains('is-hidden')`,
          );
          await collectUnlabeledButtons(`${paneId} (${expectedLang})`);
        }

        // 4. Routing Editor (with 2 fallback pools -> ↑, ↓, ✕)
        await page.click("#tabBtnRouting");
        await page.waitFor("!document.getElementById('tabRouting').classList.contains('is-hidden') && document.querySelectorAll('#tabRouting button').length > 0");
        await page.waitFor("Array.from(document.querySelectorAll('#tabRouting button')).some((b) => b.textContent.trim() === '↑')");
        await collectUnlabeledButtons(`tabRouting (${expectedLang})`);
        const routingArrows = await page.evaluate(`(() => {
          const btns = Array.from(document.querySelectorAll("#tabRouting button"));
          const up = btns.find((b) => b.textContent.trim() === "↑");
          const down = btns.find((b) => b.textContent.trim() === "↓");
          return {
            upAria: up ? up.getAttribute("aria-label") : "",
            downAria: down ? down.getAttribute("aria-label") : "",
          };
        })()`);
        assert.equal(
          routingArrows.upAria,
          expectedLang === "pl" ? "Przesuń pulę zapasową wyżej" : "Move fallback pool up",
        );
        assert.equal(
          routingArrows.downAria,
          expectedLang === "pl" ? "Przesuń pulę zapasową niżej" : "Move fallback pool down",
        );

        // 5. Alerts tab (with 1 webhook -> ✕)
        await page.click("#tabBtnAlerts");
        await page.waitFor("!document.getElementById('tabAlerts').classList.contains('is-hidden') && Array.from(document.querySelectorAll('#alertsWebhooksList button')).some((b) => b.textContent.trim() === '✕')");
        await collectUnlabeledButtons(`tabAlerts (${expectedLang})`);

        // Return to Accounts
        await page.click("#tabBtnAccounts");
        await page.waitFor("getComputedStyle(document.getElementById('tabAccounts')).display === 'block'");
      };

      // Audit PL first
      await verifyFullSurfaceForLang("pl");

      const plAriaSnapshot = await page.evaluate(`(() => ({
        navAria: document.getElementById("mainNavTabs").getAttribute("aria-label"),
        langAria: document.getElementById("btnLangToggle").getAttribute("aria-label"),
        langSvg: Boolean(document.getElementById("btnLangToggle").querySelector("svg.ico")),
        closeAria: document.getElementById("btnCloseTestChat").getAttribute("aria-label"),
        closeSvg: Boolean(document.getElementById("btnCloseTestChat").querySelector("svg.ico")),
      }))()`);
      assert.equal(plAriaSnapshot.navAria, "Widoki panelu");
      assert.equal(plAriaSnapshot.langAria, "Przełącz język interfejsu na angielski");
      assert.equal(plAriaSnapshot.langSvg, true);
      assert.equal(plAriaSnapshot.closeAria, "Zamknij");
      assert.equal(plAriaSnapshot.closeSvg, true);

      // Toggle PL -> EN via #btnLangToggle and verify all [data-i18n-aria-label] + dynamic controls + preserved <svg class="ico">
      await page.click("#btnLangToggle");
      await page.waitFor("document.documentElement.lang === 'en'");

      const enAriaSnapshot = await page.evaluate(`(() => {
        const closeButtons = ${JSON.stringify(MODAL_DEFS.map((m) => m.closeId))};
        return {
          navAria: document.getElementById("mainNavTabs").getAttribute("aria-label"),
          langAria: document.getElementById("btnLangToggle").getAttribute("aria-label"),
          langSvg: Boolean(document.getElementById("btnLangToggle").querySelector("svg.ico")),
          allCloseEn: closeButtons.every((id) => {
            const b = document.getElementById(id);
            return b && b.getAttribute("aria-label") === "Close" && Boolean(b.querySelector("svg.ico"));
          }),
          headerSvgsIntact: Array.from(document.querySelectorAll(".header-actions button")).every((b) => Boolean(b.querySelector("svg.ico"))),
        };
      })()`);
      assert.equal(enAriaSnapshot.navAria, "Dashboard views");
      assert.equal(enAriaSnapshot.langAria, "Switch interface language to Polish");
      assert.equal(enAriaSnapshot.langSvg, true);
      assert.equal(enAriaSnapshot.allCloseEn, true, "All 8 modal close buttons must update aria-label to 'Close' and preserve <svg class='ico'>");
      assert.equal(enAriaSnapshot.headerSvgsIntact, true, "Header buttons must preserve sibling <svg class='ico'> on PL->EN toggle");

      // Audit EN across all 7 tabs, rename, pagination, routing, alerts
      await verifyFullSurfaceForLang("en");

      // Toggle back EN -> PL
      await page.click("#btnLangToggle");
      await page.waitFor("document.documentElement.lang === 'pl'");

      // Backstop E2-4: Live regions #err, #problems, #note + anti-chatter guard check
      const liveCheck = await page.evaluate(`(() => {
        const err = document.getElementById("err");
        const problems = document.getElementById("problems");
        const noteEl = document.getElementById("note");
        return {
          errRole: err.getAttribute("role"),
          errLive: err.getAttribute("aria-live"),
          problemsRole: problems.getAttribute("role"),
          problemsLive: problems.getAttribute("aria-live"),
          problemsVisible: getComputedStyle(problems).display === "block",
          problemsText: problems.textContent.trim(),
          noteRole: noteEl.getAttribute("role"),
          noteLive: noteEl.getAttribute("aria-live"),
        };
      })()`);
      assert.equal(liveCheck.errRole, "alert");
      assert.equal(liveCheck.errLive, "assertive");
      assert.equal(liveCheck.problemsRole, "status");
      assert.equal(liveCheck.problemsLive, "polite");
      assert.equal(liveCheck.problemsVisible, true, "#problems must be visible for error/disabled fixture accounts");
      assert.ok(liveCheck.problemsText.includes("claude-expired-oauth"), "#problems must announce claude-expired-oauth");
      assert.equal(liveCheck.noteRole, "status");
      assert.equal(liveCheck.noteLive, "polite");

      // Snapshot #problems child node, click #btnReloadFleet -> updates #note visibly AND runs poll()/renderProblems() anti-chatter check
      await page.evaluate("window.__firstProblemNode = document.getElementById('problems').firstElementChild");
      await page.click("#btnReloadFleet");
      await page.waitFor("getComputedStyle(document.getElementById('note')).display === 'block' && document.getElementById('note').textContent.trim().length > 0");
      const noteAndAntiChatter = await page.evaluate(`(() => ({
        noteVisible: getComputedStyle(document.getElementById("note")).display === "block",
        noteText: document.getElementById("note").textContent.trim(),
        sameProblemNode: document.getElementById("problems").firstElementChild === window.__firstProblemNode,
      }))()`);
      assert.equal(noteAndAntiChatter.noteVisible, true);
      assert.ok(noteAndAntiChatter.noteText.length > 0, "#note must display non-empty confirmation text");
      assert.equal(
        noteAndAntiChatter.sameProblemNode,
        true,
        "renderProblems() anti-chatter guard must preserve DOM child node on identical status poll",
      );

      // Trigger #err update via clean 200-status JSON parse failure (0 browser network console errors)
      state.corruptNextStatus = true;
      await page.click("#btnReloadFleet");
      await page.waitFor("getComputedStyle(document.getElementById('err')).display === 'block'");
      const errText = await page.evaluate("document.getElementById('err').textContent.trim()");
      assert.ok(errText.includes("Cannot reach the proxy"), `Expected #err text to update, got "${errText}"`);
      // Recover #err cleanly via next reload poll
      await page.click("#btnReloadFleet");
      await page.waitFor("getComputedStyle(document.getElementById('err')).display === 'none'");

      await assertCleanBrowserSecurityState(page, "Subtest B (A11Y-02)");
    });

    // ------------------------------------------------------------------------
    // Subtest C (A11Y-03 — Backstops E3-1, E3-2):
    // #mainNavTabs role="tablist", 7 role="tab", 7 role="tabpanel", and real CDP
    // ArrowRight / ArrowLeft / Home / End navigation with wrap-around & Setup init.
    // ------------------------------------------------------------------------
    await t.test("Subtest C (A11Y-03): WAI-ARIA #mainNavTabs roles & real CDP ArrowRight/ArrowLeft/Home/End navigation with wrap-around and Setup init", async () => {
      const assertTabState = async (expectedBtnId, expectedPaneId, label) => {
        const st = await page.evaluate(`(() => {
          const nav = document.getElementById("mainNavTabs");
          const defs = ${JSON.stringify(TAB_DEFS)};
          const tabs = defs.map((d) => {
            const btn = document.getElementById(d.btnId);
            const pane = document.getElementById(d.paneId);
            return {
              btnId: d.btnId,
              paneId: d.paneId,
              legacy: d.legacy,
              role: btn.getAttribute("role"),
              controls: btn.getAttribute("aria-controls"),
              selected: btn.getAttribute("aria-selected"),
              tabindex: btn.getAttribute("tabindex"),
              paneRole: pane.getAttribute("role"),
              paneLabelledBy: pane.getAttribute("aria-labelledby"),
              paneVisible: d.legacy
                ? getComputedStyle(pane).display === "block"
                : !pane.classList.contains("is-hidden") && getComputedStyle(pane).display !== "none",
            };
          });
          return {
            navRole: nav.getAttribute("role"),
            navAria: nav.getAttribute("aria-label"),
            activeId: document.activeElement ? document.activeElement.id : "",
            tabs,
          };
        })()`);

        assert.equal(st.navRole, "tablist", `${label}: #mainNavTabs role must be tablist`);
        assert.ok(st.navAria && st.navAria.length > 0, `${label}: #mainNavTabs must have non-empty aria-label`);
        assert.equal(st.activeId, expectedBtnId, `${label}: expected activeElement #${expectedBtnId}, got #${st.activeId}`);

        const selectedTabs = st.tabs.filter((x) => x.selected === "true");
        assert.equal(selectedTabs.length, 1, `${label}: strictly 1 tab must have aria-selected="true"`);
        assert.equal(selectedTabs[0].btnId, expectedBtnId, `${label}: active tab mismatch`);

        for (const item of st.tabs) {
          assert.equal(item.role, "tab");
          assert.equal(item.controls, item.paneId);
          assert.equal(item.paneRole, "tabpanel");
          assert.equal(item.paneLabelledBy, item.btnId);
          const isTarget = item.btnId === expectedBtnId;
          assert.equal(item.tabindex, isTarget ? "0" : "-1", `${label}: ${item.btnId} tabindex mismatch`);
          assert.equal(item.selected, isTarget ? "true" : "false", `${label}: ${item.btnId} aria-selected mismatch`);
          assert.equal(item.paneVisible, item.paneId === expectedPaneId, `${label}: ${item.paneId} visibility mismatch`);
        }
      };

      await page.click("#tabBtnAccounts");
      await focusViaTabToElement(page, "#tabBtnAccounts");
      await assertTabState("tabBtnAccounts", "tabAccounts", "Initial Accounts");

      // ArrowRight x 7: walk every single tab including Setup initialization, wrapping Alerts -> Accounts
      for (let i = 1; i <= TAB_DEFS.length; i += 1) {
        const nextDef = TAB_DEFS[i % TAB_DEFS.length];
        await dispatchKey(page, "ArrowRight");
        await page.waitFor(`document.activeElement && document.activeElement.id === ${JSON.stringify(nextDef.btnId)}`);
        await assertTabState(nextDef.btnId, nextDef.paneId, `ArrowRight step ${i} -> ${nextDef.btnId}`);
        if (nextDef.btnId === "tabBtnSetup") {
          const setupInitialized = await page.evaluate(`(() => {
            const pane = document.getElementById("tabSetup");
            const cmd = document.getElementById("cmdSetupBash");
            return getComputedStyle(pane).display === "block" && Boolean(cmd && cmd.textContent.trim().length > 0);
          })()`);
          assert.equal(setupInitialized, true, "ArrowRight into #tabBtnSetup must initialize #tabSetup setup commands");
        }
      }

      // ArrowLeft from Accounts wraps to Alerts
      await dispatchKey(page, "ArrowLeft");
      await page.waitFor("document.activeElement && document.activeElement.id === 'tabBtnAlerts'");
      await assertTabState("tabBtnAlerts", "tabAlerts", "ArrowLeft wrap Accounts -> Alerts");

      // Home jumps to Accounts
      await dispatchKey(page, "Home");
      await page.waitFor("document.activeElement && document.activeElement.id === 'tabBtnAccounts'");
      await assertTabState("tabBtnAccounts", "tabAccounts", "Home -> Accounts");

      // End jumps to Alerts
      await dispatchKey(page, "End");
      await page.waitFor("document.activeElement && document.activeElement.id === 'tabBtnAlerts'");
      await assertTabState("tabBtnAlerts", "tabAlerts", "End -> Alerts");

      // Return to Accounts via Home
      await dispatchKey(page, "Home");
      await page.waitFor("document.activeElement && document.activeElement.id === 'tabBtnAccounts'");
      await assertCleanBrowserSecurityState(page, "Subtest C (A11Y-03)");
    });

    // ------------------------------------------------------------------------
    // Subtest D (A11Y-04 — Backstops E4-1, E4-2, E4-3, E4-4):
    // ALL 8 modals: ARIA role/modal/labelledby, body scroll lock/restore,
    // Tab/Shift+Tab focus trap, Escape/.modal-close/backdrop dismissal,
    // opener focus restore, #modalAgyLogin server /cancel count === 1 per dismiss,
    // and #accountDetailsDialog coexistence.
    // ------------------------------------------------------------------------
    await t.test("Subtest D (A11Y-04): all 8 accessible modal dialogs lifecycle, focus traps, Escape/backdrop/close, #modalAgyLogin /cancel, and #accountDetailsDialog coexistence", async () => {
      const verifyDialogAriaAndLock = async (modalId, expectedTitleId) => {
        const info = await page.evaluate(`(() => {
          const bd = document.getElementById(${JSON.stringify(modalId)});
          const dlg = bd ? bd.querySelector('[role="dialog"]') : null;
          const labelledBy = dlg ? dlg.getAttribute("aria-labelledby") : "";
          const titleEl = labelledBy ? document.getElementById(labelledBy) : null;
          const closeBtnsUnlabeled = Array.from(bd.querySelectorAll("button")).filter((b) => {
            const cs = getComputedStyle(b);
            if (cs.display === "none" || cs.visibility === "hidden" || b.getClientRects().length === 0) return false;
            const txt = (b.textContent || "").trim();
            const hasSvg = Boolean(b.querySelector("svg.ico"));
            return txt.length === 0 && hasSvg && !(b.getAttribute("aria-label") || "").trim();
          }).length;
          return {
            display: bd ? getComputedStyle(bd).display : "",
            hasDialog: Boolean(dlg),
            ariaModal: dlg ? dlg.getAttribute("aria-modal") : "",
            labelledBy,
            titleText: titleEl ? titleEl.textContent.trim() : "",
            bodyOverflow: document.body.style.overflow,
            activeInside: dlg ? dlg.contains(document.activeElement) : false,
            closeBtnsUnlabeled,
          };
        })()`);
        assert.equal(info.display, "flex", `${modalId} must open with computed display === 'flex'`);
        assert.equal(info.hasDialog, true, `${modalId} must contain [role="dialog"]`);
        assert.equal(info.ariaModal, "true", `${modalId} must declare aria-modal="true"`);
        assert.equal(info.labelledBy, expectedTitleId, `${modalId} aria-labelledby must be ${expectedTitleId}`);
        assert.ok(info.titleText.length > 0, `${modalId} aria-labelledby target #${expectedTitleId} must have non-empty text`);
        assert.equal(info.bodyOverflow, "hidden", `${modalId} must lock document.body.style.overflow === 'hidden'`);
        assert.equal(info.activeInside, true, `${modalId} must move focus inside dialog on open`);
        assert.equal(info.closeBtnsUnlabeled, 0, `${modalId} must have 0 unlabeled icon-only buttons`);
      };

      const verifyFocusTrapCycle = async (modalId) => {
        const findFocusablesSrc = `
          const findFocusables = (dlg) => {
            const sel = 'a[href], area[href], button:not([disabled]):not([hidden]), input:not([disabled]):not([type="hidden"]):not([hidden]), select:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden]), summary, [tabindex]:not([tabindex="-1"]):not([hidden])';
            return Array.from(dlg.querySelectorAll(sel)).filter((node) => {
              let cur = node;
              while (cur && cur !== dlg && cur !== document.documentElement) {
                if (cur.hidden || cur.classList.contains("is-hidden")) return false;
                const cs = getComputedStyle(cur);
                if (cs.display === "none" || cs.visibility === "hidden") return false;
                cur = cur.parentElement;
              }
              return node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden";
            });
          };
        `;
        const focusablesCount = await page.evaluate(`(() => {
          ${findFocusablesSrc}
          const bd = document.getElementById(${JSON.stringify(modalId)});
          const dlg = bd.querySelector('[role="dialog"]');
          return findFocusables(dlg).length;
        })()`);
        assert.ok(focusablesCount >= 2, `${modalId} expected >= 2 visible focusables for trap test, got ${focusablesCount}`);

        // Focus last visible focusable inside dialog, press real CDP Tab -> must wrap to first
        await page.evaluate(`(() => {
          ${findFocusablesSrc}
          const dlg = document.getElementById(${JSON.stringify(modalId)}).querySelector('[role="dialog"]');
          const nodes = findFocusables(dlg);
          nodes[nodes.length - 1].focus();
        })()`);
        await dispatchKey(page, "Tab");
        const wrappedForward = await page.evaluate(`(() => {
          ${findFocusablesSrc}
          const dlg = document.getElementById(${JSON.stringify(modalId)}).querySelector('[role="dialog"]');
          const nodes = findFocusables(dlg);
          return {
            contained: dlg.contains(document.activeElement),
            isFirst: document.activeElement === nodes[0],
          };
        })()`);
        assert.equal(wrappedForward.contained, true, `${modalId}: Tab escaped dialog`);
        assert.equal(wrappedForward.isFirst, true, `${modalId}: Tab from last focusable must wrap to first`);

        // Now activeElement is first focusable, press real CDP Shift+Tab -> must wrap to last
        await dispatchKey(page, "Tab", { shift: true });
        const wrappedBackward = await page.evaluate(`(() => {
          ${findFocusablesSrc}
          const dlg = document.getElementById(${JSON.stringify(modalId)}).querySelector('[role="dialog"]');
          const nodes = findFocusables(dlg);
          return {
            contained: dlg.contains(document.activeElement),
            isLast: document.activeElement === nodes[nodes.length - 1],
          };
        })()`);
        assert.equal(wrappedBackward.contained, true, `${modalId}: Shift+Tab escaped dialog`);
        assert.equal(wrappedBackward.isLast, true, `${modalId}: Shift+Tab from first focusable must wrap to last`);
      };

      const verifyClosedAndFocusRestored = async (modalId, expectedOpenerExpr) => {
        await page.waitFor(`getComputedStyle(document.getElementById(${JSON.stringify(modalId)})).display === 'none'`);
        const after = await page.evaluate(`(() => {
          const expected = ${expectedOpenerExpr};
          return {
            bodyOverflow: document.body.style.overflow,
            restored: document.activeElement === expected,
            activeDesc: document.activeElement ? (document.activeElement.tagName + "#" + document.activeElement.id + "." + document.activeElement.className) : "null",
            expectedDesc: expected ? (expected.tagName + "#" + expected.id + "." + expected.className) : "null",
          };
        })()`);
        assert.equal(after.bodyOverflow, "", `${modalId}: body.style.overflow must be restored after close`);
        assert.equal(
          after.restored,
          true,
          `${modalId}: opener focus must be restored (expected ${after.expectedDesc}, got ${after.activeDesc})`,
        );
      };

      // Prepare bulk selection once so we can open #modalBulkConfirm later
      const modalScenarios = [
        {
          id: "modalAccountUsage",
          titleId: "modalAccountUsageTitle",
          closeId: "btnCloseAccountUsage",
          openerExpr: "document.querySelector('#listClaude .card .btn-usage-chip')",
          open: async () => {
            await page.click("#tabBtnAccounts");
            await page.click("#listClaude .card .btn-usage-chip");
            await page.waitFor("getComputedStyle(document.getElementById('modalAccountUsage')).display === 'flex'");
          },
          trap: false,
          closeMethod: "escape",
        },
        {
          id: "modalFleetUsage",
          titleId: "modalFleetUsageTitle",
          closeId: "btnCloseFleetUsage",
          openerExpr: "document.getElementById('btnOpenFleetUsage')",
          open: async () => {
            await page.click("#btnOpenFleetUsage");
            await page.waitFor("getComputedStyle(document.getElementById('modalFleetUsage')).display === 'flex'");
          },
          trap: false,
          closeMethod: "closeBtn",
        },
        {
          id: "modalTestChat",
          titleId: "modalTestChatTitle",
          closeId: "btnCloseTestChat",
          openerExpr: "document.getElementById('btnOpenTestChat')",
          open: async () => {
            await page.click("#btnOpenTestChat");
            await page.waitFor("getComputedStyle(document.getElementById('modalTestChat')).display === 'flex'");
          },
          trap: true,
          closeMethod: "backdrop",
        },
        {
          id: "modalAddAccount",
          titleId: "modalAddAccountTitle",
          closeId: "btnCloseAddAccount",
          openerExpr: "document.getElementById('btnAddClaudeCol')",
          open: async () => {
            await page.click("#btnAddClaudeCol");
            await page.waitFor("getComputedStyle(document.getElementById('modalAddAccount')).display === 'flex'");
          },
          trap: true,
          closeMethod: "escape",
        },
        {
          id: "modalRelogin",
          titleId: "modalReloginTitle",
          closeId: "btnCloseReloginModal",
          openerExpr: "document.querySelector('#problems button')",
          open: async () => {
            await page.click("#problems button");
            await page.waitFor("getComputedStyle(document.getElementById('modalRelogin')).display === 'flex'");
          },
          trap: true,
          closeMethod: "closeBtn",
        },
        {
          id: "modalAddClientKey",
          titleId: "modalAddClientKeyTitle",
          closeId: "btnCloseAddClientKey",
          openerExpr: "document.getElementById('btnShowAddClientKey')",
          open: async () => {
            await page.click("#tabBtnWorkstations");
            await page.waitFor("getComputedStyle(document.getElementById('tabWorkstations')).display === 'block'");
            await page.click("#btnShowAddClientKey");
            await page.waitFor("getComputedStyle(document.getElementById('modalAddClientKey')).display === 'flex'");
          },
          trap: true,
          closeMethod: "backdrop",
        },
        {
          id: "modalBulkConfirm",
          titleId: "bulkConfirmTitle",
          closeId: "btnCloseBulkConfirm",
          openerExpr: "document.getElementById('btnBulkProbe')",
          open: async () => {
            await page.click("#tabBtnAccounts");
            await page.waitFor("getComputedStyle(document.getElementById('tabAccounts')).display === 'block'");
            await page.click("#listClaude .card .bulk-account-chk");
            await page.waitFor("!document.getElementById('bulkActionsBar').classList.contains('is-hidden')");
            await page.click("#btnBulkProbe");
            await page.waitFor("getComputedStyle(document.getElementById('modalBulkConfirm')).display === 'flex'");
          },
          trap: true,
          closeMethod: "escape",
        },
      ];

      for (const sc of modalScenarios) {
        await sc.open();
        await verifyDialogAriaAndLock(sc.id, sc.titleId);
        if (sc.trap) {
          await verifyFocusTrapCycle(sc.id);
        }
        if (sc.closeMethod === "escape") {
          await dispatchKey(page, "Escape");
        } else if (sc.closeMethod === "closeBtn") {
          await page.click(`#${sc.closeId}`);
        } else {
          await clickBackdropEdge(page, sc.id);
        }
        await verifyClosedAndFocusRestored(sc.id, sc.openerExpr);
      }

      // Uncheck bulk selection cleanly
      await page.click("#btnBulkClear");
      await page.waitFor("document.getElementById('bulkActionsBar').classList.contains('is-hidden')");

      // Backstop E4-4: #modalAgyLogin — Escape AND backdrop click both call POST /agent-lb/api/agy/login/cancel exactly once per dismiss!
      assert.deepEqual(state.agyCancelRequests, [], "agyCancelRequests should start empty before E4-4");

      // 1) Open from #btnAgyLogin -> agy-login-test-1 -> dismiss via real CDP Escape
      await page.click("#btnAgyLogin");
      await page.waitFor("getComputedStyle(document.getElementById('modalAgyLogin')).display === 'flex' && getComputedStyle(document.getElementById('agyLoginStep')).display === 'block'");
      await verifyDialogAriaAndLock("modalAgyLogin", "modalAgyLoginTitle");
      await verifyFocusTrapCycle("modalAgyLogin");
      await dispatchKey(page, "Escape");
      await verifyClosedAndFocusRestored("modalAgyLogin", "document.getElementById('btnAgyLogin')");
      await page.waitFor("true");
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(
        state.agyCancelRequests,
        ["agy-login-test-1"],
        "Escape on #modalAgyLogin must send POST /agent-lb/api/agy/login/cancel with agy-login-test-1 exactly once",
      );

      // 2) Re-open from #btnAgyLogin -> agy-login-test-2 -> dismiss via real backdrop edge click
      await page.click("#btnAgyLogin");
      await page.waitFor("getComputedStyle(document.getElementById('modalAgyLogin')).display === 'flex' && getComputedStyle(document.getElementById('agyLoginStep')).display === 'block'");
      await verifyDialogAriaAndLock("modalAgyLogin", "modalAgyLoginTitle");
      await clickBackdropEdge(page, "modalAgyLogin");
      await verifyClosedAndFocusRestored("modalAgyLogin", "document.getElementById('btnAgyLogin')");
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(
        state.agyCancelRequests,
        ["agy-login-test-1", "agy-login-test-2"],
        "Backdrop click on #modalAgyLogin must send POST /agent-lb/api/agy/login/cancel with agy-login-test-2 exactly once",
      );

      // 3) Coexistence with #accountDetailsDialog: open drawer, trap Tab inside drawer, close cleanly via Escape
      await page.click("#listClaude .card .account-details-trigger");
      await page.waitFor("!document.getElementById('accountDetailsBackdrop').hidden");
      const detailsOpen = await page.evaluate(`(() => {
        const dlg = document.getElementById("accountDetailsDialog");
        return {
          role: dlg.getAttribute("role"),
          modal: dlg.getAttribute("aria-modal"),
          activeInside: dlg.contains(document.activeElement),
        };
      })()`);
      assert.equal(detailsOpen.role, "dialog");
      assert.equal(detailsOpen.modal, "true");
      assert.equal(detailsOpen.activeInside, true);

      await dispatchKey(page, "Tab");
      const detailsStillTrapped = await page.evaluate(
        "document.getElementById('accountDetailsDialog').contains(document.activeElement)",
      );
      assert.equal(detailsStillTrapped, true, "Tab inside #accountDetailsDialog must remain trapped inside drawer");

      await dispatchKey(page, "Escape");
      await page.waitFor("document.getElementById('accountDetailsBackdrop').hidden");
      const detailsRestored = await page.evaluate(
        "document.activeElement === document.querySelector('#listClaude .card .account-details-trigger')",
      );
      assert.equal(detailsRestored, true, "Escape on #accountDetailsDialog must restore focus to triggering card button");

      await assertCleanBrowserSecurityState(page, "Subtest D (A11Y-04)");
    });

    // ------------------------------------------------------------------------
    // Subtest E (A11Y-05 — Backstops E5-1, E5-2):
    // Final v2.4 regression gate: 0 badge clipping at 1440x900, >= 4.5:1 text
    // contrast in dark & light themes + Analytics SVG theme update, mobile
    // 375x812 single-row scrollable #mainNavTabs + >= 44px touch targets +
    // overflowX <= 0, 0 CSP/console/page errors, clean Chromium PID ESRCH.
    // ------------------------------------------------------------------------
    await t.test("Subtest E (A11Y-05): v2.4 regression gate — 0 badge clipping, WCAG AA dark/light contrast & Analytics SVG theme, 375px touch targets, 0 browser errors", async () => {
      await setViewport(page, 1440, 900);
      await page.click("#tabBtnAccounts");
      await page.waitFor("getComputedStyle(document.getElementById('tabAccounts')).display === 'block'");

      // 1. Zero account-card badge clipping & zero overlap with .card-actions at 1440x900
      const badgeCheck = await page.evaluate(`(() => {
        const issues = [];
        const cards = Array.from(document.querySelectorAll("#listClaude .card, #listCodex .card, #listAgy .card"));
        for (const card of cards) {
          const cardRect = card.getBoundingClientRect();
          const actions = card.querySelector(".card-actions");
          const actionsRect = actions ? actions.getBoundingClientRect() : null;
          for (const badge of card.querySelectorAll(".card-title-group .badge")) {
            const br = badge.getBoundingClientRect();
            if (br.width === 0 || br.height === 0) continue;
            if (br.right > cardRect.right + 1 || br.left < cardRect.left - 1) {
              issues.push({ kind: "card-clip", text: badge.textContent.trim(), brRight: br.right, cardRight: cardRect.right });
            }
            if (actionsRect) {
              const verticalOverlap = br.top < actionsRect.bottom - 1 && br.bottom > actionsRect.top + 1;
              const horizOverlap = br.right > actionsRect.left + 1 && br.left < actionsRect.right - 1;
              if (verticalOverlap && horizOverlap) {
                issues.push({ kind: "actions-overlap", text: badge.textContent.trim() });
              }
            }
          }
        }
        return { cardCount: cards.length, issues };
      })()`);
      assert.ok(badgeCheck.cardCount >= 5, `Expected >= 5 rendered account cards, got ${badgeCheck.cardCount}`);
      assert.deepEqual(badgeCheck.issues, [], `Account-card badges must not clip or overlap .card-actions: ${JSON.stringify(badgeCheck.issues)}`);

      // 2. Dark & light WCAG 2.1 AA text contrast (>= 4.5:1) + Analytics SVG theme color switch
      await page.click("#tabBtnAnalytics");
      await page.waitFor("!document.getElementById('tabAnalytics').classList.contains('is-hidden') && Boolean(document.querySelector('#tabAnalytics .chart-line-primary'))");

      const svgColorsByTheme = {};
      for (const theme of ["dark", "light"]) {
        if (theme === "light") {
          await page.click("#btnThemeToggle");
          await page.waitFor("document.documentElement.getAttribute('data-theme') === 'light'");
        } else {
          const curTheme = await page.evaluate("document.documentElement.getAttribute('data-theme') || 'dark'");
          if (curTheme !== "dark") {
            await page.click("#btnThemeToggle");
            await page.waitFor("document.documentElement.getAttribute('data-theme') !== 'light'");
          }
        }
        const audit = await page.evaluate(`(() => {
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
            return {
              color: cs.color,
              bgStack,
              bodyBg: getComputedStyle(document.body).backgroundColor,
            };
          };
          const lineEl = document.querySelector("#tabAnalytics .chart-line-primary");
          const axisEl = document.querySelector("#tabAnalytics .chart-axis-text");
          return {
            bodyHeading: sample("h1"),
            kpiVal: sample("#tabAnalytics .v23-kpi-val"),
            kpiLabel: sample("#tabAnalytics .v23-kpi-label"),
            accentBtn: sample("#btnOpenTestChat"),
            chartLineStroke: lineEl ? getComputedStyle(lineEl).stroke : "",
            chartAxisFill: axisEl ? getComputedStyle(axisEl).fill : "",
          };
        })()`);

        for (const [label, item] of [
          ["h1", audit.bodyHeading],
          [".v23-kpi-val", audit.kpiVal],
          [".v23-kpi-label", audit.kpiLabel],
          ["#btnOpenTestChat", audit.accentBtn],
        ]) {
          assert.ok(item, `Missing contrast sample ${label} (${theme})`);
          const ratio = computeContrastRatio(item.color, item.bgStack, item.bodyBg);
          assert.ok(ratio >= 4.5, `${label} contrast ${ratio.toFixed(2)}:1 must be >= 4.5:1 in ${theme} theme`);
        }

        assert.ok(audit.chartLineStroke && audit.chartLineStroke !== "none");
        assert.ok(audit.chartAxisFill && audit.chartAxisFill !== "none");
        svgColorsByTheme[theme] = { stroke: audit.chartLineStroke, fill: audit.chartAxisFill };
      }
      assert.notEqual(
        svgColorsByTheme.dark.stroke,
        svgColorsByTheme.light.stroke,
        "Analytics .chart-line-primary stroke must update between dark and light themes",
      );
      assert.notEqual(
        svgColorsByTheme.dark.fill,
        svgColorsByTheme.light.fill,
        "Analytics .chart-axis-text fill must update between dark and light themes",
      );
      await page.click("#btnThemeToggle");
      await page.waitFor("document.documentElement.getAttribute('data-theme') !== 'light'");

      // 3. Mobile 375x812 single-row scrollable #mainNavTabs + >= 44px primary touch targets + >= 36px .btn-xs + >= 32px .btn-icon + overflowX <= 0
      await page.click("#tabBtnAccounts");
      await page.waitFor("getComputedStyle(document.getElementById('tabAccounts')).display === 'block'");
      await setViewport(page, 375, 812);

      const mobileAudit = await page.evaluate(`(() => {
        const nav = document.getElementById("mainNavTabs");
        const navTabs = Array.from(nav.querySelectorAll('[role="tab"]'));
        const tops = navTabs.map((b) => Math.round(b.getBoundingClientRect().top));
        const minTabHeight = Math.min(...navTabs.map((b) => b.getBoundingClientRect().height));
        const primaryBtnHeight = document.getElementById("btnOpenTestChat").getBoundingClientRect().height;
        const btnXsEl = document.querySelector("#listClaude .card .btn-xs");
        const btnIconEl = document.querySelector("#listClaude .card .btn-icon");
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          singleRowTabs: Math.max(...tops) - Math.min(...tops) <= 4,
          navScrollable: nav.scrollWidth > nav.clientWidth,
          minTabHeight,
          primaryBtnHeight,
          btnXsHeight: btnXsEl ? btnXsEl.getBoundingClientRect().height : 0,
          btnIconWidth: btnIconEl ? btnIconEl.getBoundingClientRect().width : 0,
          btnIconHeight: btnIconEl ? btnIconEl.getBoundingClientRect().height : 0,
        };
      })()`);
      assert.ok(mobileAudit.overflowX <= 0, `Mobile 375x812 must have overflowX <= 0, got ${mobileAudit.overflowX}`);
      assert.equal(mobileAudit.singleRowTabs, true, "Mobile 375x812 #mainNavTabs must stay on a single horizontal row");
      assert.equal(mobileAudit.navScrollable, true, "Mobile 375x812 #mainNavTabs must be horizontally scrollable");
      assert.ok(mobileAudit.minTabHeight >= 44, `Mobile tab height ${mobileAudit.minTabHeight}px must be >= 44px`);
      assert.ok(mobileAudit.primaryBtnHeight >= 44, `Mobile primary button height ${mobileAudit.primaryBtnHeight}px must be >= 44px`);
      assert.ok(mobileAudit.btnXsHeight >= 36, `Mobile .btn-xs height ${mobileAudit.btnXsHeight}px must be >= 36px`);
      assert.ok(
        mobileAudit.btnIconWidth >= 32 && mobileAudit.btnIconHeight >= 32,
        `Mobile .btn-icon must be >= 32x32, got ${mobileAudit.btnIconWidth}x${mobileAudit.btnIconHeight}`,
      );

      await assertCleanBrowserSecurityState(page, "Subtest E (A11Y-05)");
    });

    await assertCleanBrowserSecurityState(page, "Final Phase 14 CDP Session");
  } finally {
    if (browser) {
      await browser.close();
      browser = null;
    }
  }

  // Backstop E5-2: Clean Chromium PID teardown (ESRCH)
  assert.ok(Number.isInteger(browserPid) && browserPid > 0, "Expected valid Chromium PID");
  assertProcessGone(browserPid);
});
