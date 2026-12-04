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
const XSS_PAYLOAD_ACCOUNT = "<img src=x onerror=window.__xss=1>";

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
  const xssValue = await page.evaluate("window.__xss");
  assert.equal(xssValue, undefined, `${contextLabel}: XSS payload must never execute (window.__xss must be undefined)`);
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

function buildAlertsPayload(mode, nowMs) {
  const evaluatedAt = new Date(nowMs - 15000).toISOString();
  const sinceIso = new Date(nowMs - 180000).toISOString();

  const allOk = [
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
      id: "open_circuit_breakers",
      name: "Open circuit breakers",
      i18nKey: "alert.open_circuit_breakers",
      severity: "critical",
      firing: false,
      summary: "All account circuit breakers closed (0 half-open)",
      details: { openCount: 0, halfOpenCount: 0, accounts: [] },
    },
    {
      id: "pool_quota_high",
      name: "High pool quota utilization",
      i18nKey: "alert.pool_quota_high",
      severity: "critical",
      firing: false,
      summary: "Pool quota utilization within threshold (< 90%)",
      details: {
        threshold: 0.9,
        byProvider: {
          anthropic: { avg: 0.42, highCount: 0, count: 2, firing: false },
          codex: { avg: 0.25, highCount: 0, count: 1, firing: false },
        },
        highAccounts: [],
      },
    },
    {
      id: "ttft_spike",
      name: "TTFT p95 spike",
      i18nKey: "alert.ttft_spike",
      severity: "warning",
      firing: false,
      summary: "TTFT p95 within threshold (< 15000ms)",
      details: { maxP95TtftMs: 420, thresholdMs: 15000, minSamples: 5, affected: [] },
    },
    {
      id: "event_loop_lag",
      name: "Event loop lag",
      i18nKey: "alert.event_loop_lag",
      severity: "warning",
      firing: false,
      summary: "Event loop lag normal: p99 12ms, last 4ms",
      details: { p99LagMs: 12, lastLagMs: 4, maxLagMs: 18, stallCount: 0, thresholdMs: 500 },
    },
    {
      id: "agy_queue_saturation",
      name: "AGY queue saturation",
      i18nKey: "alert.agy_queue_saturation",
      severity: "warning",
      firing: false,
      summary: "AGY queue healthy: 0/32 (1/1 healthy accounts)",
      details: {
        initialized: true,
        queued: 0,
        maxQueued: 32,
        saturationRatio: 0,
        healthyAccounts: 1,
        enabledAccounts: 1,
        quotaBlockedAccounts: 0,
        healthBlockedAccounts: 0,
      },
    },
    {
      id: "expiring_oauth_tokens",
      name: "Expiring OAuth tokens",
      i18nKey: "alert.expiring_oauth_tokens",
      severity: "warning",
      firing: false,
      summary: "All OAuth tokens valid beyond warning threshold",
      details: { count: 0, thresholdSeconds: 86400, accounts: [] },
    },
    {
      id: "expiring_client_keys",
      name: "Expiring client API keys",
      i18nKey: "alert.expiring_client_keys",
      severity: "info",
      firing: false,
      summary: "All client API keys valid beyond warning threshold",
      details: { count: 0, thresholdSeconds: 604800, keys: [] },
    },
  ];

  if (mode !== "mixed") {
    return {
      ok: true,
      evaluatedAt,
      firingCount: 0,
      alerts: allOk,
    };
  }

  const mixed = allOk.map((rule) => {
    if (rule.id === "pool_quota_high") {
      return {
        ...rule,
        firing: true,
        since: sinceIso,
        summary: "High pool quota utilization (>= 90%) on providers: anthropic",
        details: {
          threshold: 0.9,
          byProvider: {
            anthropic: { avg: 0.94, highCount: 2, count: 2, firing: true },
            codex: { avg: 0.35, highCount: 0, count: 1, firing: false },
          },
          highAccounts: [
            { name: XSS_PAYLOAD_ACCOUNT, utilization: 0.96 },
            { name: "claude-alpha", utilization: 0.92 },
          ],
        },
      };
    }
    if (rule.id === "ttft_spike") {
      return {
        ...rule,
        firing: true,
        since: sinceIso,
        summary: "TTFT p95 spike detected: 18400ms across 1 model family stream(s)",
        details: {
          maxP95TtftMs: 18400,
          thresholdMs: 15000,
          minSamples: 5,
          affected: [{ name: "claude-alpha", family: "sonnet", p95TtftMs: 18400 }],
        },
      };
    }
    return rule;
  });

  return {
    ok: true,
    evaluatedAt,
    firingCount: 2,
    alerts: mixed,
  };
}

function buildStatusPayload(nowMs) {
  return {
    ok: true,
    version: "2.4.0",
    uptimeSeconds: 7260,
    currentAccount: "claude-alpha",
    policy: {
      affinity: "adaptive",
      earliestReset: true,
      crossProviderFallback: true,
      autoHealthCheck: true,
    },
    drain: {
      draining: false,
      inFlight: 0,
    },
    accounts: [
      {
        id: "acct-claude-alpha",
        name: "claude-alpha",
        provider: "anthropic",
        type: "oauth",
        priority: 0,
        disabled: false,
        hasClaudeMax: true,
        healthy: true,
        available: true,
        activeSessions: 2,
        lastUsedAt: nowMs - 90000,
        drain: {
          draining: true,
          mode: "pre-quota",
          reason: "pre-quota-auto-drain",
        },
        quota: {
          unified5h: 0.42,
          unified5hReset: Math.floor((nowMs + 3600000) / 1000),
          unified7d: 0.65,
          unified7dReset: Math.floor((nowMs + 86400000 * 3) / 1000),
          scopedWeekly: {
            sonnet: { utilization: 0.31, resetAt: Math.floor((nowMs + 86400000 * 3) / 1000) },
          },
        },
        usage: {
          totalRequests: 120,
          totalTokens: 84000,
          inputTokens: 60000,
          outputTokens: 24000,
          lastUsed: nowMs - 90000,
        },
      },
      {
        id: "acct-claude-beta",
        name: "claude-beta",
        provider: "anthropic",
        type: "api",
        priority: 1,
        disabled: false,
        healthy: true,
        available: true,
        activeSessions: 1,
        lastUsedAt: nowMs - 300000,
        quota: {
          unified5h: 0.15,
          unified5hReset: Math.floor((nowMs + 5400000) / 1000),
          unified7d: 0.2,
          unified7dReset: Math.floor((nowMs + 86400000 * 4) / 1000),
        },
        usage: {
          totalRequests: 45,
          totalTokens: 31000,
          inputTokens: 22000,
          outputTokens: 9000,
          lastUsed: nowMs - 300000,
        },
      },
      {
        id: "acct-codex-alpha",
        name: "codex-alpha",
        provider: "codex",
        type: "oauth",
        priority: 0,
        disabled: false,
        planType: "plus",
        healthy: true,
        available: true,
        activeSessions: 1,
        lastUsedAt: nowMs - 180000,
        quota: {
          unified5h: 0.25,
          unified5hReset: Math.floor((nowMs + 7200000) / 1000),
          unified7d: 0.3,
          unified7dReset: Math.floor((nowMs + 86400000 * 5) / 1000),
        },
        usage: {
          totalRequests: 30,
          totalTokens: 19000,
          inputTokens: 12000,
          outputTokens: 7000,
          lastUsed: nowMs - 180000,
        },
      },
    ],
    routes: [
      {
        name: "sonnet",
        match: ["claude-sonnet-*"],
        target: "claude-alpha",
        accounts: [
          { name: "claude-alpha", eligible: true },
          { name: "claude-beta", eligible: true },
        ],
      },
    ],
    defaultTarget: "claude-alpha",
    blockedModels: [],
    sessions: [],
    clients: [],
  };
}

function buildAnalyticsPayload(nowMs) {
  const series = [];
  for (let i = 0; i < 8; i += 1) {
    series.push({
      ts: nowMs - (7 - i) * 3600000,
      requests: 15 + i * 4,
      tokens: 12000 + i * 3500,
      errors: i % 3 === 0 ? 1 : 0,
      failovers: i % 4 === 0 ? 1 : 0,
      avgQuotaUtil: 0.35 + i * 0.05,
      maxQuotaUtil: 0.5 + i * 0.06,
      ttftP50Ms: 280 + i * 25,
      ttftP95Ms: 640 + i * 55,
    });
  }
  return {
    ok: true,
    range: "24h",
    summary: {
      requests: 232,
      totalTokens: 194000,
      errors: 3,
      failovers: 2,
      errorRate: 0.013,
      ttftP50Ms: 365,
      ttftP95Ms: 880,
    },
    series,
    byAccount: {
      "claude-alpha": {
        requests: 150,
        totalTokens: 128000,
        errors: 2,
        failovers: 1,
        ttftP50Ms: 340,
        ttftP95Ms: 820,
      },
      "codex-alpha": {
        requests: 82,
        totalTokens: 66000,
        errors: 1,
        failovers: 1,
        ttftP50Ms: 410,
        ttftP95Ms: 910,
      },
    },
    byClient: {
      "workstation-1": {
        requests: 232,
        totalTokens: 194000,
        errors: 3,
        failovers: 2,
      },
    },
    filters: {
      accounts: ["claude-alpha", "claude-beta", "codex-alpha"],
      clients: ["workstation-1"],
      providers: ["anthropic", "codex"],
    },
  };
}

async function startMockDashboardServer(t) {
  const html = renderDashboardHtml();
  const csp = dashboardCsp(html);
  const nowMs = Date.now();
  const state = {
    alertsMode: "mixed",
  };
  const openStreams = new Set();

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    const sendJson = (obj, status = 200, extraHeaders = {}) => {
      const payload = JSON.stringify(obj);
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...extraHeaders,
      });
      res.end(payload);
    };

    if (pathname === "/dashboard" || pathname === "/agent-lb/dashboard") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": csp,
        "cache-control": "no-store",
      });
      res.end(html);
      return;
    }

    if (pathname === "/agent-lb/api/auth/verify") {
      sendJson({ ok: true, authenticated: true, webAuthEnabled: false, role: "admin" });
      return;
    }

    if (pathname === "/agent-lb/api/auth/login" && req.method === "POST") {
      sendJson(
        { ok: true },
        200,
        { "set-cookie": "agentlb_session=mock-session; HttpOnly; SameSite=Strict; Path=/" },
      );
      return;
    }

    if (pathname === "/agent-lb/api/auth/logout" && req.method === "POST") {
      sendJson({ ok: true });
      return;
    }

    if (pathname === "/agent-lb/status") {
      sendJson(buildStatusPayload(nowMs));
      return;
    }

    if (pathname === "/agent-lb/api/agy/accounts") {
      sendJson({
        ok: true,
        accounts: [
          {
            id: "agy-1",
            email: "agy-demo@example.com",
            label: "agy-demo",
            enabled: true,
            healthy: true,
            requests: 12,
            models: [],
          },
        ],
        routing: { pinned: null },
      });
      return;
    }

    if (pathname === "/agent-lb/api/agy/history") {
      sendJson({ ok: true, entries: [] });
      return;
    }

    if (pathname === "/agent-lb/api/keys") {
      sendJson({
        ok: true,
        keys: [
          {
            name: "workstation-1",
            maskedKey: "tc-***mock",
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
        routes: [],
        fallbackPolicy: { mode: "explicit", rules: [] },
        blockedModels: [],
        accountModelMaps: [],
        routing: { autoDrainMargin: 0.05, latencyWeight: 0.4 },
        accounts: [
          { id: "acct-claude-alpha", name: "claude-alpha", provider: "anthropic" },
          { id: "acct-claude-beta", name: "claude-beta", provider: "anthropic" },
          { id: "acct-codex-alpha", name: "codex-alpha", provider: "codex" },
        ],
        clientKeys: [{ name: "workstation-1" }],
      });
      return;
    }

    if (pathname === "/agent-lb/api/routing/rules" && req.method === "POST") {
      sendJson({ ok: true });
      return;
    }

    if (pathname === "/agent-lb/api/alerts") {
      sendJson(buildAlertsPayload(state.alertsMode, nowMs));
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
          webhooks: [],
        },
      });
      return;
    }

    if (pathname === "/agent-lb/api/accounts/bulk" && req.method === "POST") {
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
// PART 1: Static PL/EN Purity, Parity & Template Contract (no browser needed)
// ============================================================================

test("COPY-01 & COPY-02 static: 100% PL/EN key parity, zero empty strings, zero UI emojis, zero bare Anuluj/Cancel, and zero legacy untranslated English labels in I18N.pl", () => {
  const dict = loadI18nDictionary();
  assert.ok(dict && dict.pl && dict.en, "I18N.pl and I18N.en must both be defined");

  const plKeys = Object.keys(dict.pl).sort();
  const enKeys = Object.keys(dict.en).sort();
  assert.deepEqual(plKeys, enKeys, "I18N.pl and I18N.en must have 100% identical key sets");

  const emptyEntries = [];
  const emojiEntries = [];
  for (const lang of ["pl", "en"]) {
    for (const key of Object.keys(dict[lang])) {
      const val = dict[lang][key];
      if (typeof val !== "string" || val.trim().length === 0) {
        emptyEntries.push(`${lang}.${key}`);
        continue;
      }
      if (UI_EMOJI_RE.test(val)) {
        UI_EMOJI_RE.lastIndex = 0;
        emojiEntries.push(`${lang}.${key}=${val}`);
      }
      UI_EMOJI_RE.lastIndex = 0;
    }
  }
  assert.deepEqual(emptyEntries, [], "I18N dictionary must have 0 empty values");
  assert.deepEqual(emojiEntries, [], "I18N dictionary must have 0 raw Unicode UI emojis");

  // Context-specific modal/rename dismiss copy (zero bare Anuluj / Cancel)
  const dismissKeys = [
    "btnCancelDeviceCode",
    "btnCancelOAuth",
    "bulkConfirmCancel",
    "btnCancelRename",
  ];
  for (const key of dismissKeys) {
    assert.notEqual(dict.pl[key].trim().toLowerCase(), "anuluj", `I18N.pl.${key} must not be bare "Anuluj"`);
    assert.notEqual(dict.en[key].trim().toLowerCase(), "cancel", `I18N.en.${key} must not be bare "Cancel"`);
  }
  assert.equal(dict.pl.btnCancelDeviceCode, "Przerwij logowanie");
  assert.equal(dict.en.btnCancelDeviceCode, "Cancel Sign-In");
  assert.equal(dict.pl.btnCancelOAuth, "Wróć do wyboru metody");
  assert.equal(dict.en.btnCancelOAuth, "Back to Method Selection");
  assert.equal(dict.pl.bulkConfirmCancel, "Zamknij bez zmian");
  assert.equal(dict.en.bulkConfirmCancel, "Close Without Changes");
  assert.equal(dict.pl.btnCancelRename, "Anuluj zmianę nazwy");
  assert.equal(dict.en.btnCancelRename, "Cancel Rename");

  // Zero legacy untranslated English UI labels on targeted PL keys
  const forbiddenPlLiterals = [
    ["btnOpenTestChat", "Test Chat"],
    ["btnDrainMode", "Drain Mode"],
    ["badgeDrainingPreQuota", "PRE-QUOTA DRAIN"],
    ["bulkActionResetCb", "Reset CB"],
    ["bulkActionProbe", "Probe"],
    ["bulkActionUndrain", "Undrain"],
    ["bulkActionDrain", "Drain"],
    ["btnReboot", "Reboot Server"],
  ];
  for (const [key, forbidden] of forbiddenPlLiterals) {
    assert.notEqual(
      dict.pl[key].toLowerCase(),
      forbidden.toLowerCase(),
      `I18N.pl.${key} must be localized in Polish (not "${forbidden}")`,
    );
  }
});

test("COPY-01, COPY-02 & COPY-03 static: zero dangling data-i18n* keys in template.html, hydrated #bulkSelectedSummary, and incident-first #alertsHealthyDetails markup", () => {
  const dict = loadI18nDictionary();
  const templateHtml = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");

  assert.equal(UI_EMOJI_RE.test(templateHtml), false, "template.html must contain 0 raw Unicode UI emojis");
  UI_EMOJI_RE.lastIndex = 0;

  const missingPl = [];
  const missingEn = [];
  const attrRe = /\bdata-i18n(?:-(?:html|title|placeholder|aria-label))?\s*=\s*"([^"]+)"/g;
  const seenKeys = new Set();
  for (const match of templateHtml.matchAll(attrRe)) {
    const key = match[1].trim();
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (!Object.prototype.hasOwnProperty.call(dict.pl, key)) missingPl.push(key);
    if (!Object.prototype.hasOwnProperty.call(dict.en, key)) missingEn.push(key);
  }
  assert.ok(seenKeys.size > 50, `Expected > 50 data-i18n* keys in template.html, found ${seenKeys.size}`);
  assert.deepEqual(missingPl, [], `template.html contains dangling data-i18n* keys missing from I18N.pl: ${missingPl.join(", ")}`);
  assert.deepEqual(missingEn, [], `template.html contains dangling data-i18n* keys missing from I18N.en: ${missingEn.join(", ")}`);

  // Hydrated #bulkSelectedSummary (never bare "0" and no data-i18n on it)
  const bulkSummaryMatch = templateHtml.match(/<span\b([^>]*\bid="bulkSelectedSummary"[^>]*)>([^<]*)<\/span>/);
  assert.ok(bulkSummaryMatch, "template.html must contain #bulkSelectedSummary");
  assert.equal(bulkSummaryMatch[2].trim(), "Zaznaczono: 0", "#bulkSelectedSummary must render hydrated 'Zaznaczono: 0' instead of bare '0'");
  assert.equal(/\bdata-i18n\b/.test(bulkSummaryMatch[1]), false, "#bulkSelectedSummary must not carry data-i18n (managed by syncBulkToolbar)");

  // Incident-first <details id="alertsHealthyDetails"> inside #tabAlerts
  const tabAlertsIdx = templateHtml.indexOf('id="tabAlerts"');
  const detailsIdx = templateHtml.indexOf('id="alertsHealthyDetails"');
  const healthyListIdx = templateHtml.indexOf('id="alertsHealthyList"');
  assert.ok(tabAlertsIdx !== -1 && detailsIdx > tabAlertsIdx && healthyListIdx > detailsIdx,
    "template.html must define #alertsHealthyDetails and #alertsHealthyList inside #tabAlerts");
});

// ============================================================================
// PART 2: Headless Chromium CDP Suite (all 5 Phase 13 UI-SPEC backstops)
// ============================================================================

test("dashboard-v24-localization-alerts: headless Chromium CDP verifies all 5 UI-SPEC backstops, XSS safety, WCAG AA contrast, and 0 CSP/console/page errors", async (t) => {
  const chromeBin = resolveChromeOrSkip(t);
  if (!chromeBin) return;

  const { base, state } = await startMockDashboardServer(t);
  const browser = await launchBrowser({ executablePath: chromeBin });
  const browserPid = browser.pid;
  let browserClosed = false;

  t.after(async () => {
    if (!browserClosed) {
      browserClosed = true;
      await browser.close();
      assertProcessGone(browserPid);
    }
  });

  const page = await browser.openPage();
  await setViewport(page, 1440, 900);
  await page.goto(`${base}/dashboard`);

  await page.waitFor("getComputedStyle(document.getElementById('app')).display !== 'none'");
  await page.waitFor("Boolean(document.querySelector('#listClaude .card'))");
  await page.waitFor("Boolean(document.querySelector('#listCodex .card'))");
  await page.waitFor("document.documentElement.lang === 'pl'");

  await t.test("Backstop 1 (COPY-01): PL↔EN toggle across Accounts, Routing, Analytics, Alerts + SVG theme switch + overflowX <= 0", async () => {
    // --- 1) Accounts view in PL ---
    await page.click("#routesDetails > summary");
    await page.waitFor("Boolean(document.getElementById('routesDetails')?.open)");

    const accountsPl = await page.evaluate(`(() => {
      const routeHeaders = Array.from(document.querySelectorAll('#routes th')).map((th) => th.textContent.trim());
      const claudeCardText = document.querySelector('#listClaude .card')?.textContent || '';
      const bulkTexts = [
        document.getElementById('btnBulkDrain')?.textContent?.trim(),
        document.getElementById('btnBulkUndrain')?.textContent?.trim(),
        document.getElementById('btnBulkResetCb')?.textContent?.trim(),
        document.getElementById('btnBulkProbe')?.textContent?.trim(),
      ];
      return {
        lang: document.documentElement.lang,
        routeHeaders,
        claudeCardText,
        bulkTexts,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);

    assert.equal(accountsPl.lang, "pl");
    assert.deepEqual(accountsPl.routeHeaders, ["Rodzina modelu", "Aktywne konto", "Dostępne w puli"]);
    assert.match(accountsPl.claudeCardText, /Sesja/, `Expected PL 'Sesja' in card telemetry: ${accountsPl.claudeCardText}`);
    assert.match(accountsPl.claudeCardText, /Tydzień/, `Expected PL 'Tydzień' in card telemetry: ${accountsPl.claudeCardText}`);
    assert.match(accountsPl.claudeCardText, /Opróżnianie przed limitem/i, `Expected PL 'Opróżnianie przed limitem' badge: ${accountsPl.claudeCardText}`);
    assert.match(accountsPl.claudeCardText, /zap\./, `Expected PL 'zap.' chip: ${accountsPl.claudeCardText}`);
    assert.match(accountsPl.claudeCardText, /tok\./, `Expected PL 'tok.' chip: ${accountsPl.claudeCardText}`);
    assert.deepEqual(accountsPl.bulkTexts, [
      "Wstrzymaj ruch",
      "Wznów ruch",
      "Resetuj bezpiecznik",
      "Sprawdź limity",
    ]);
    assert.ok(accountsPl.overflowX <= 0, `Accounts PL overflowX must be <= 0, got ${accountsPl.overflowX}`);

    // --- 2) Analytics view in PL + dark/light SVG theme switch ---
    await page.click("#tabBtnAnalytics");
    await page.waitFor("!document.getElementById('tabAnalytics').classList.contains('is-hidden')");
    await page.waitFor("Boolean(document.querySelector('#analyticsChartUsage svg .chart-line-primary'))");

    const analyticsPl = await page.evaluate(`(() => {
      const text = document.getElementById('tabAnalytics')?.textContent || '';
      const line = document.querySelector('#analyticsChartUsage svg .chart-line-primary');
      const axis = document.querySelector('#analyticsChartUsage svg .chart-axis-text');
      return {
        text,
        darkStroke: line ? getComputedStyle(line).stroke : '',
        darkAxisFill: axis ? getComputedStyle(axis).fill : '',
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);

    for (const label of ["Błędy", "Przełączenia", "Śr. limit %", "Szczyt limitu %", "Błędy / Przeł."]) {
      assert.ok(analyticsPl.text.includes(label), `Analytics PL must contain "${label}"`);
    }
    assert.ok(analyticsPl.overflowX <= 0, `Analytics PL overflowX must be <= 0, got ${analyticsPl.overflowX}`);

    // Switch dark -> light theme and prove SVG classes adapt
    await page.click("#btnThemeToggle");
    await page.waitFor("document.documentElement.getAttribute('data-theme') === 'light'");
    const analyticsLightSvg = await page.evaluate(`(() => {
      const line = document.querySelector('#analyticsChartUsage svg .chart-line-primary');
      const axis = document.querySelector('#analyticsChartUsage svg .chart-axis-text');
      return {
        lightStroke: line ? getComputedStyle(line).stroke : '',
        lightAxisFill: axis ? getComputedStyle(axis).fill : '',
      };
    })()`);
    assert.notEqual(
      analyticsLightSvg.lightStroke,
      analyticsPl.darkStroke,
      ".chart-line-primary stroke must update on dark↔light theme switch",
    );
    assert.notEqual(
      analyticsLightSvg.lightAxisFill,
      analyticsPl.darkAxisFill,
      ".chart-axis-text fill must update on dark↔light theme switch",
    );
    // Restore dark theme
    await page.click("#btnThemeToggle");
    await page.waitFor("document.documentElement.getAttribute('data-theme') === 'dark'");

    // --- 3) Routing view in PL: validation error (AGY/Gemini) + shadowed conflict warning (claude-sonnet) ---
    await page.click("#tabBtnRouting");
    await page.waitFor("!document.getElementById('tabRouting').classList.contains('is-hidden')");
    await page.waitFor("Boolean(document.getElementById('btnRoutingAddRule'))");

    await page.click("#btnRoutingAddRule");
    await page.waitFor("document.querySelectorAll('#routingRulesList .routing-rule-card').length === 1");
    await page.evaluate(`(() => {
      const card = document.querySelector('#routingRulesList .routing-rule-card');
      const inputs = card.querySelectorAll('input');
      inputs[0].value = 'bad-agy-rule';
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      inputs[1].value = 'gemini-*';
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
      const addPoolBtn = Array.from(card.querySelectorAll('button')).find((b) => b.dataset.action === 'add-pool');
      addPoolBtn.click();
    })()`);
    await page.waitFor("!document.getElementById('routingValidationErrors').classList.contains('is-hidden')");
    const routingErrPl = await page.evaluate("document.getElementById('routingValidationErrors').textContent");
    assert.match(routingErrPl, /Reguła #1/, `Expected PL routing validation prefix, got: ${routingErrPl}`);
    assert.match(routingErrPl, /AGY\/Gemini/, `Expected AGY/Gemini in PL routing error, got: ${routingErrPl}`);

    // Toggle PL -> EN directly on Routing tab to verify reactive langChange re-render of validation errors
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");
    const routingErrEn = await page.evaluate("document.getElementById('routingValidationErrors').textContent");
    assert.match(routingErrEn, /Rule #1/, `Expected EN routing validation prefix after toggle, got: ${routingErrEn}`);
    assert.match(routingErrEn, /AGY\/Gemini/, `Expected AGY/Gemini in EN routing error, got: ${routingErrEn}`);

    // Toggle back to PL and replace rule #1 with claude-all + shadowed claude-sonnet
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");
    await page.evaluate(`(() => {
      const card = document.querySelector('#routingRulesList .routing-rule-card');
      const delPool = Array.from(card.querySelectorAll('button')).find((b) => b.textContent === '✕');
      if (delPool) delPool.click();
      const card2 = document.querySelector('#routingRulesList .routing-rule-card');
      const inputs = card2.querySelectorAll('input');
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
    const routingWarnPl = await page.evaluate("document.getElementById('routingConflictWarnings').textContent");
    assert.match(routingWarnPl, /claude-sonnet/, `Expected claude-sonnet in PL conflict warning, got: ${routingWarnPl}`);
    assert.match(routingWarnPl, /przesłonięta/i, `Expected PL conflict copy 'przesłonięta', got: ${routingWarnPl}`);

    // Toggle PL -> EN directly on Routing tab to verify reactive langChange re-render of conflict warning
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");
    const routingWarnEn = await page.evaluate("document.getElementById('routingConflictWarnings').textContent");
    assert.match(routingWarnEn, /claude-sonnet/, `Expected claude-sonnet in EN conflict warning, got: ${routingWarnEn}`);
    assert.match(routingWarnEn, /shadowed by earlier route/i, `Expected EN conflict copy after toggle, got: ${routingWarnEn}`);

    // Toggle back to PL and check Alerts view in PL, then switch to EN on Alerts and verify Alerts/Analytics/Accounts
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");

    // --- 4) Alerts view in PL ---
    state.alertsMode = "mixed";
    await page.click("#tabBtnAlerts");
    await page.waitFor("!document.getElementById('tabAlerts').classList.contains('is-hidden')");
    await page.waitFor("document.querySelectorAll('#alertsActiveList .alert-card').length === 2");
    const alertsPlText = await page.evaluate("document.getElementById('alertsActiveList').textContent");
    assert.match(alertsPlText, /Wysokie wykorzystanie limitów puli/, `Expected PL pool_quota_high desc, got: ${alertsPlText}`);
    assert.match(alertsPlText, /Wykryto skok opóźnienia TTFT p95/, `Expected PL ttft_spike desc, got: ${alertsPlText}`);

    // --- 5) Toggle PL -> EN (zero reload!) and verify Alerts, Analytics, and Accounts update cleanly ---
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");

    const alertsEnText = await page.evaluate("document.getElementById('alertsActiveList').textContent");
    assert.match(alertsEnText, /High pool quota utilization/, `Expected EN pool_quota_high desc after toggle, got: ${alertsEnText}`);
    assert.match(alertsEnText, /TTFT p95 spike detected/, `Expected EN ttft_spike desc after toggle, got: ${alertsEnText}`);

    await page.click("#tabBtnAnalytics");
    await page.waitFor("!document.getElementById('tabAnalytics').classList.contains('is-hidden')");
    const analyticsEn = await page.evaluate(`(() => ({
      text: document.getElementById('tabAnalytics')?.textContent || '',
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    }))()`);
    for (const label of ["Errors", "Failovers", "Avg quota %", "Peak quota %", "Err / FO"]) {
      assert.ok(analyticsEn.text.includes(label), `Analytics EN must contain "${label}" after toggle`);
    }
    assert.ok(analyticsEn.overflowX <= 0, `Analytics EN overflowX must be <= 0, got ${analyticsEn.overflowX}`);

    await page.click("#tabBtnAccounts");
    await page.waitFor("getComputedStyle(document.getElementById('tabAccounts')).display !== 'none'");
    const accountsEn = await page.evaluate(`(() => {
      const routeHeaders = Array.from(document.querySelectorAll('#routes th')).map((th) => th.textContent.trim());
      const claudeCardText = document.querySelector('#listClaude .card')?.textContent || '';
      const bulkTexts = [
        document.getElementById('btnBulkDrain')?.textContent?.trim(),
        document.getElementById('btnBulkUndrain')?.textContent?.trim(),
        document.getElementById('btnBulkResetCb')?.textContent?.trim(),
        document.getElementById('btnBulkProbe')?.textContent?.trim(),
      ];
      return {
        routeHeaders,
        claudeCardText,
        bulkTexts,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);

    assert.deepEqual(accountsEn.routeHeaders, ["Model Family", "Active Account", "Eligible Pool"]);
    assert.match(accountsEn.claudeCardText, /Session/, `Expected EN 'Session' in card telemetry: ${accountsEn.claudeCardText}`);
    assert.match(accountsEn.claudeCardText, /Weekly/, `Expected EN 'Weekly' in card telemetry: ${accountsEn.claudeCardText}`);
    assert.match(accountsEn.claudeCardText, /Pre-Quota Drain/i, `Expected EN 'Pre-Quota Drain' badge: ${accountsEn.claudeCardText}`);
    assert.match(accountsEn.claudeCardText, /req/, `Expected EN 'req' chip: ${accountsEn.claudeCardText}`);
    assert.match(accountsEn.claudeCardText, /tok/, `Expected EN 'tok' chip: ${accountsEn.claudeCardText}`);
    assert.deepEqual(accountsEn.bulkTexts, ["Drain", "Undrain", "Reset CB", "Probe"]);
    assert.ok(accountsEn.overflowX <= 0, `Accounts EN overflowX must be <= 0, got ${accountsEn.overflowX}`);

    // Restore PL
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");
    await assertCleanBrowserSecurityState(page, "Backstop 1");
  });

  await t.test("Backstop 2 (COPY-02): #bulkSelectedSummary renders 'Zaznaczono: 0' / 'Selected: 0' and context-specific modal/rename dismiss labels with zero bare Anuluj/Cancel", async () => {
    await page.click("#tabBtnAccounts");
    await page.waitFor("getComputedStyle(document.getElementById('tabAccounts')).display !== 'none'");

    const checkDismissAndBulkCopy = async (expectedLang) => {
      const isPl = expectedLang === "pl";
      const summaryText = await page.evaluate("document.getElementById('bulkSelectedSummary')?.textContent?.trim() || ''");
      assert.equal(
        summaryText,
        isPl ? "Zaznaczono: 0" : "Selected: 0",
        `${expectedLang}: #bulkSelectedSummary at 0 selections must not render bare '0'`,
      );

      // Select 1 account and open #modalBulkConfirm to inspect buttons
      await page.click('#listClaude .bulk-account-chk[data-account-name="claude-alpha"]');
      await page.waitFor("!document.getElementById('btnBulkDrain').disabled");
      await page.click("#btnBulkDrain");
      await page.waitFor("getComputedStyle(document.getElementById('modalBulkConfirm')).display === 'flex'");

      const modalLabels = await page.evaluate(`(() => ({
        bulkCancel: document.getElementById('btnBulkConfirmCancel')?.textContent?.trim() || '',
        bulkProceed: document.getElementById('btnBulkConfirmProceed')?.textContent?.trim() || '',
        deviceCancel: document.getElementById('btnCancelDeviceCode')?.textContent?.trim() || '',
        oauthCancel: document.getElementById('btnCancelOAuth')?.textContent?.trim() || '',
      }))()`);

      assert.equal(modalLabels.bulkCancel, isPl ? "Zamknij bez zmian" : "Close Without Changes");
      assert.equal(modalLabels.bulkProceed, isPl ? "Wykonaj akcję" : "Execute Action");
      assert.equal(modalLabels.deviceCancel, isPl ? "Przerwij logowanie" : "Cancel Sign-In");
      assert.equal(modalLabels.oauthCancel, isPl ? "Wróć do wyboru metody" : "Back to Method Selection");

      for (const [k, v] of Object.entries(modalLabels)) {
        assert.notEqual(v.toLowerCase(), "anuluj", `${expectedLang}.${k} must never be bare 'Anuluj'`);
        assert.notEqual(v.toLowerCase(), "cancel", `${expectedLang}.${k} must never be bare 'Cancel'`);
      }

      // Close modal & clear selection
      await page.click("#btnBulkConfirmCancel");
      await page.waitFor("getComputedStyle(document.getElementById('modalBulkConfirm')).display === 'none'");
      await page.click("#btnBulkClear");
      await page.waitFor(`document.getElementById('bulkSelectedSummary')?.textContent?.trim() === ${JSON.stringify(isPl ? "Zaznaczono: 0" : "Selected: 0")}`);

      // Trigger inline rename on claude-alpha and verify rename cancel button title & aria-label
      await page.evaluate(`(() => {
        const card = document.querySelector('#listClaude .card[data-account-name="claude-alpha"]');
        const renameBtn = card?.querySelector('.btn-rename:not(.btn-copy-name)');
        if (!renameBtn) throw new Error('Account rename button not found');
        renameBtn.click();
      })()`);
      await page.waitFor("Boolean(document.querySelector('#listClaude .card-rename-form'))");

      const renameCancelInfo = await page.evaluate(`(() => {
        const form = document.querySelector('#listClaude .card-rename-form');
        const btns = Array.from(form.querySelectorAll('button[type="button"]'));
        const cancelBtn = btns[btns.length - 1];
        return {
          title: cancelBtn?.title || '',
          ariaLabel: cancelBtn?.getAttribute('aria-label') || '',
        };
      })()`);
      assert.equal(renameCancelInfo.title, isPl ? "Anuluj zmianę nazwy" : "Cancel Rename");
      assert.equal(renameCancelInfo.ariaLabel, isPl ? "Anuluj zmianę nazwy" : "Cancel Rename");

      // Cancel inline rename cleanly
      await page.evaluate(`(() => {
        const form = document.querySelector('#listClaude .card-rename-form');
        const btns = Array.from(form.querySelectorAll('button[type="button"]'));
        btns[btns.length - 1].click();
      })()`);
      await page.waitFor("!document.querySelector('#listClaude .card-rename-form')");
    };

    await checkDismissAndBulkCopy("pl");
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");
    await checkDismissAndBulkCopy("en");
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");
    await assertCleanBrowserSecurityState(page, "Backstop 2");
  });

  await t.test("Backstop 3 (COPY-03): 0 firing alerts renders positive empty-incidents banner above collapsed <details id='alertsHealthyDetails'>", async () => {
    state.alertsMode = "all-ok";
    await page.click("#tabBtnAlerts");
    await page.waitFor("!document.getElementById('tabAlerts').classList.contains('is-hidden')");
    await page.click("#btnAlertsRefresh");
    await page.waitFor("Boolean(document.querySelector('#alertsActiveList .alerts-all-ok-banner'))");

    const okStatePl = await page.evaluate(`(() => ({
      bannerText: document.querySelector('#alertsActiveList .alerts-all-ok-banner')?.textContent?.trim() || '',
      firingCards: document.querySelectorAll('#alertsActiveList .alert-card').length,
      detailsHidden: document.getElementById('alertsHealthyDetails')?.classList.contains('is-hidden'),
      detailsOpen: Boolean(document.getElementById('alertsHealthyDetails')?.open),
      summaryText: document.getElementById('alertsHealthySummaryText')?.textContent?.trim() || '',
      badgeHidden: document.getElementById('tabBadgeAlerts')?.classList.contains('is-hidden'),
    }))()`);

    assert.equal(okStatePl.bannerText, "Brak aktywnych incydentów — wszystkie reguły sprawne");
    assert.equal(okStatePl.firingCards, 0);
    assert.equal(okStatePl.detailsHidden, false);
    assert.equal(okStatePl.detailsOpen, false, "#alertsHealthyDetails must be collapsed by default");
    assert.equal(okStatePl.summaryText, "Sprawne kontrole (OK): 8");
    assert.equal(okStatePl.badgeHidden, true, "#tabBadgeAlerts must be hidden when 0 alerts are firing");

    // Toggle to EN and verify live reactive update
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");
    const okStateEn = await page.evaluate(`(() => ({
      bannerText: document.querySelector('#alertsActiveList .alerts-all-ok-banner')?.textContent?.trim() || '',
      detailsOpen: Boolean(document.getElementById('alertsHealthyDetails')?.open),
      summaryText: document.getElementById('alertsHealthySummaryText')?.textContent?.trim() || '',
    }))()`);

    assert.equal(okStateEn.bannerText, "No active incidents — all checks healthy");
    assert.equal(okStateEn.detailsOpen, false);
    assert.equal(okStateEn.summaryText, "Healthy checks (OK): 8");

    // Restore PL
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");
    await assertCleanBrowserSecurityState(page, "Backstop 3");
  });

  await t.test("Backstop 4 (COPY-03 + T-13-04 XSS): Firing alerts with formatted metadata chips & semantic pills, collapsed muted OK rules, and zero XSS execution", async () => {
    state.alertsMode = "mixed";
    await page.click("#btnAlertsRefresh");
    await page.waitFor("document.querySelectorAll('#alertsActiveList .alert-card').length === 2");

    const mixedAudit = await page.evaluate(`(() => {
      const activeCards = Array.from(document.querySelectorAll('#alertsActiveList .alert-card'));
      const activeTitles = Array.from(document.querySelectorAll('#alertsActiveList .alert-card strong')).map((s) => s.textContent.trim());
      const activeChips = Array.from(document.querySelectorAll('#alertsActiveList .alert-meta-chip')).map((c) => c.textContent.trim());
      const activeDescs = Array.from(document.querySelectorAll('#alertsActiveList .alert-card-desc')).map((d) => d.textContent.trim());
      const healthyDetails = document.getElementById('alertsHealthyDetails');
      const healthyCards = Array.from(document.querySelectorAll('#alertsHealthyList .alert-card'));
      const healthyOkCards = document.querySelectorAll('#alertsHealthyList .alert-card.alert-card-ok').length;
      const healthyMutedSevs = document.querySelectorAll('#alertsHealthyList .badge.v23-alert-sev-muted').length;
      const healthyLoudSevs = document.querySelectorAll('#alertsHealthyList .badge.error, #alertsHealthyList .badge.throttled').length;
      const allTabText = document.getElementById('tabAlerts')?.textContent || '';
      const injectedImgs = document.querySelectorAll('#tabAlerts img').length;
      return {
        activeCount: activeCards.length,
        activeTitles,
        activeHasCritical: activeCards.some((c) => c.classList.contains('alert-card-critical') && Boolean(c.querySelector('.badge.error'))),
        activeHasWarning: activeCards.some((c) => c.classList.contains('alert-card-warning') && Boolean(c.querySelector('.badge.throttled'))),
        activeChips,
        activeDescs,
        detailsOpen: Boolean(healthyDetails?.open),
        detailsHidden: healthyDetails?.classList.contains('is-hidden'),
        summaryText: document.getElementById('alertsHealthySummaryText')?.textContent?.trim() || '',
        healthyCount: healthyCards.length,
        healthyOkCards,
        healthyMutedSevs,
        healthyLoudSevs,
        allTabText,
        injectedImgs,
        xssVar: window.__xss,
      };
    })()`);

    assert.equal(mixedAudit.activeCount, 2, "Only the 2 firing alerts should render inside #alertsActiveList");
    assert.deepEqual(
      mixedAudit.activeTitles,
      ["Wysokie wykorzystanie limitów puli", "Skok opóźnienia TTFT"],
      "Firing alert titles must resolve real AlertEngine i18nKey strings in PL",
    );
    assert.equal(mixedAudit.activeHasCritical, true, "Firing critical alert must use .alert-card-critical + .badge.error");
    assert.equal(mixedAudit.activeHasWarning, true, "Firing warning alert must use .alert-card-warning + .badge.throttled");
    assert.ok(mixedAudit.activeDescs.length === 2, "Each firing alert must render a localized .alert-card-desc");
    assert.ok(mixedAudit.activeChips.length >= 4, `Expected formatted .alert-meta-chip elements, got ${mixedAudit.activeChips.length}`);

    // Toggle to EN and verify firing alert titles resolve real AlertEngine i18nKeys in EN too
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'en'");
    const activeTitlesEn = await page.evaluate(
      "Array.from(document.querySelectorAll('#alertsActiveList .alert-card strong')).map((s) => s.textContent.trim())",
    );
    assert.deepEqual(
      activeTitlesEn,
      ["High pool quota utilization", "TTFT latency spike"],
      "Firing alert titles must resolve real AlertEngine i18nKey strings in EN",
    );
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");

    // Zero raw JSON dumps anywhere in #tabAlerts
    for (const forbiddenRaw of ["byProvider:", "entries", "highAccounts:", "items", "maxP95TtftMs:"]) {
      assert.equal(
        mixedAudit.allTabText.includes(forbiddenRaw),
        false,
        `#tabAlerts must never leak raw metadata dump "${forbiddenRaw}"`,
      );
    }

    // Verify human-readable formatted chips + XSS payload safely escaped as text
    const joinedChips = mixedAudit.activeChips.join(" | ");
    assert.match(joinedChips, /anthropic:\s*śr\.\s*94%\s*\(2\/2 >= progu\)/, `Expected formatted provider quota chip, got: ${joinedChips}`);
    assert.ok(joinedChips.includes(XSS_PAYLOAD_ACCOUNT), "XSS probe account name must be safely rendered as textContent in chip");
    assert.equal(mixedAudit.injectedImgs, 0, "Zero <img> nodes may be injected into #tabAlerts by XSS payload");
    assert.equal(mixedAudit.xssVar, undefined, "window.__xss must remain undefined");

    // Collapsed healthy checks with muted severity pills
    assert.equal(mixedAudit.detailsHidden, false);
    assert.equal(mixedAudit.detailsOpen, false, "#alertsHealthyDetails must remain collapsed");
    assert.equal(mixedAudit.summaryText, "Sprawne kontrole (OK): 6");
    assert.equal(mixedAudit.healthyCount, 6);
    assert.equal(mixedAudit.healthyOkCards, 6, "All 6 healthy rules must use .alert-card.alert-card-ok");
    assert.equal(mixedAudit.healthyMutedSevs, 6, "All 6 healthy rules must use muted .badge.v23-alert-sev-muted pills");
    assert.equal(mixedAudit.healthyLoudSevs, 0, "Zero loud .badge.error / .badge.throttled pills allowed inside #alertsHealthyList");

    await assertCleanBrowserSecurityState(page, "Backstop 4");
  });

  await t.test("Backstop 5 (COPY-03): Expanded healthy details persistence, 1440px/375px PL/EN overflowX <= 0, and >= 4.5:1 WCAG AA contrast in dark & light themes", async () => {
    // Expand <details id="alertsHealthyDetails">
    await page.click("#alertsHealthyDetails > summary");
    await page.waitFor("Boolean(document.getElementById('alertsHealthyDetails')?.open)");

    // Verify expanded state persists across PL -> EN -> PL toggles and check overflow at 1440px & 375px
    for (const lang of ["pl", "en"]) {
      const curLang = await page.evaluate("document.documentElement.lang");
      if (curLang !== lang) {
        await page.click("#btnLangToggle");
        await page.waitFor(`document.documentElement.lang === '${lang}'`);
      }
      const stillOpen = await page.evaluate("Boolean(document.getElementById('alertsHealthyDetails')?.open)");
      assert.equal(stillOpen, true, `${lang}: #alertsHealthyDetails.open must persist across language toggle`);

      for (const [w, h] of [[1440, 900], [375, 812]]) {
        await setViewport(page, w, h);
        const overflowX = await page.evaluate("document.documentElement.scrollWidth - window.innerWidth");
        assert.ok(
          overflowX <= 0,
          `${lang} ${w}x${h} (expanded healthy alerts): overflowX must be <= 0, got ${overflowX}`,
        );
      }
    }

    // Restore 1440x900 & PL for WCAG AA contrast measurements in dark & light themes
    await setViewport(page, 1440, 900);
    await page.click("#btnLangToggle");
    await page.waitFor("document.documentElement.lang === 'pl'");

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
      };
    }`;

    const verifyAlertsContrastForTheme = async (expectedTheme) => {
      const curTheme = await page.evaluate("document.documentElement.getAttribute('data-theme') || 'dark'");
      if (curTheme !== expectedTheme) {
        await page.click("#btnThemeToggle");
        await page.waitFor(`(document.documentElement.getAttribute('data-theme') || 'dark') === '${expectedTheme}'`);
      }
      const fallbackBg = expectedTheme === "light" ? "rgb(246, 248, 250)" : "rgb(13, 17, 23)";

      // Sample mixed mode (firing + expanded healthy details)
      state.alertsMode = "mixed";
      await page.click("#btnAlertsRefresh");
      await page.waitFor("document.querySelectorAll('#alertsActiveList .alert-card').length === 2");
      const mixedSamples = await page.evaluate(`(() => {
        const sample = ${collectColorSampleExpr};
        return {
          mutedSev: sample('#alertsHealthyList .v23-alert-sev-muted'),
          healthyDesc: sample('#alertsHealthyList .alert-card-desc'),
          firingDesc: sample('#alertsActiveList .alert-card-desc'),
          metaChip: sample('#alertsHealthyList .alert-meta-chip'),
          healthySummary: sample('#alertsHealthyDetails .alerts-healthy-summary'),
        };
      })()`);

      // Sample all-ok positive banner
      state.alertsMode = "all-ok";
      await page.click("#btnAlertsRefresh");
      await page.waitFor("Boolean(document.querySelector('#alertsActiveList .alerts-all-ok-banner'))");
      const okBannerSample = await page.evaluate(`(${collectColorSampleExpr})('#alertsActiveList .alerts-all-ok-banner')`);

      const allSamples = { ...mixedSamples, okBanner: okBannerSample };
      for (const [name, sample] of Object.entries(allSamples)) {
        assert.ok(sample, `${expectedTheme}: sample '${name}' must be present and visible`);
        const ratio = computeContrastRatio(sample.color, sample.bgLayers, fallbackBg);
        assert.ok(
          ratio >= 4.5,
          `${expectedTheme}: WCAG AA contrast for ${name} (${sample.selector}, text="${sample.text}") must be >= 4.5:1, got ${ratio.toFixed(2)}:1 (fg=${sample.color}, bg=${JSON.stringify(sample.bgLayers)})`,
        );
      }
    };

    await verifyAlertsContrastForTheme("dark");
    await verifyAlertsContrastForTheme("light");
    // Restore dark theme
    await page.click("#btnThemeToggle");
    await page.waitFor("document.documentElement.getAttribute('data-theme') === 'dark'");

    await assertCleanBrowserSecurityState(page, "Backstop 5 (final)");
  });

  browserClosed = true;
  await browser.close();
  assertProcessGone(browserPid);
});
