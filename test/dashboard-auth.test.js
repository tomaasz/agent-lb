import { describe, it } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  renderDashboardHtml,
  dashboardCsp,
  switchRequest,
} from "../src/dashboard.js";
import {
  resolveClientAuth,
  safeKeyEqual,
  isLocalHostHeader,
  createProxyServer,
  isTrustedProxy,
  resolveClientIp,
} from "../src/server.js";
import { hashPassword, requestPasswordReset } from "../src/web-auth.js";

describe("Dashboard Authentication and Layout", () => {
  it("renders modern login card and auth elements in dashboard HTML", () => {
    const html = renderDashboardHtml();
    assert.ok(html.includes('id="keybox"'), "contains #keybox");
    assert.ok(
      html.includes("login-card-head"),
      "contains modern login card header",
    );
    assert.ok(html.includes("login-card-icon"), "contains login card icon");
    assert.ok(
      html.includes('id="keyboxErr"'),
      "contains error message container",
    );
    assert.ok(
      html.includes('id="keyboxInfo"'),
      "contains info/logout message container",
    );
    assert.ok(
      html.includes('id="btnLogout"'),
      "contains logout button in header actions",
    );
    assert.ok(
      html.includes("checkAuthAndStart()"),
      "initializes with checkAuthAndStart",
    );
  });

  it("merges probe into Test Fleet in header, removes per-card probe button, and updates accounts heading", () => {
    const html = renderDashboardHtml();
    const testFleetMatches = (html.match(/id="btnTestFleet"/g) || []).length;
    assert.equal(testFleetMatches, 1, "exactly one btnTestFleet button in HTML");
    assert.ok(
      !html.includes('id="btnProbeQuota"'),
      "btnProbeQuota merged into btnTestFleet",
    );
    assert.ok(
      !html.includes('id="btnProbeQuotaSec"'),
      "no duplicate btnProbeQuotaSec in HTML",
    );
    assert.ok(
      !html.includes("function doProbeSingle("),
      "per-card doProbeSingle merged into runQuickAccountTest",
    );
    assert.ok(
      !html.includes("function doProbeQuota("),
      "header doProbeQuota merged into doTestFleet",
    );
    assert.ok(
      html.includes("Konta Claude, Codex, AGY i Grok") ||
        html.includes("Konta Claude, Codex &amp; AGY") ||
        html.includes("Konta Claude, Codex & AGY"),
      "accounts header mentions Claude, Codex, AGY, and Grok",
    );
  });

  it("unified runQuickAccountTest and doTestFleet combine quota probe with testing and guard against duplicates/stale sessions", async () => {
    const html = renderDashboardHtml();
    const quickSrc = html.slice(
      html.indexOf("  var quickTestTokens ="),
      html.indexOf("  function doConsumeResetCredit("),
    );
    const fleetSrc = html.slice(
      html.indexOf("  var fleetTestToken ="),
      html.indexOf("  function doReloadFleet("),
    );
    assert.ok(quickSrc.length > 0 && fleetSrc.length > 0);

    function createActionCtx(handler) {
      const calls = [];
      const notices = [];
      let polls = 0;
      let agyLoads = 0;
      let renders = 0;
      const ctx = vm.createContext({
        currentLang: "pl",
        pollGeneration: 1,
        dashboardAuthed: true,
        lastStatus: { accounts: [] },
        agyData: { accounts: [{ id: "agy-1" }] },
        document: { createTextNode: (txt) => ({ textContent: txt }) },
        svgIcon: (name) => ({ icon: name }),
        statusDot: (tone) => ({ dot: tone }),
        setBtnIconLabel: (btn, icon, label) => {
          btn.icon = icon;
          btn.label = label;
        },
        t: (k) => k,
        note: (kind, msg) => notices.push({ kind, msg }),
        render: () => {
          renders++;
        },
        poll: () => {
          polls++;
        },
        loadAgyAccounts: () => {
          agyLoads++;
        },
        setTimeout: () => 0,
        apiCall: (url, method, body) => {
          calls.push({ url, method, body });
          return handler(url, method, body);
        },
      });
      vm.runInContext(quickSrc + "\n" + fleetSrc, ctx);
      return { ctx, calls, notices, stats: () => ({ polls, agyLoads, renders }) };
    }

    function makeBtn() {
      return {
        disabled: false,
        textContent: "",
        className: "",
        attrs: {},
        children: [],
        setAttribute(k, v) {
          this.attrs[k] = String(v);
        },
        appendChild(n) {
          this.children.push(n);
        },
      };
    }

    // 1. Unified Claude/Codex quick test: probes single account then sends test chat; suppresses duplicate clicks
    let releaseProbe;
    const f1 = createActionCtx((url) => {
      if (url === "/agent-lb/api/accounts/probe-single") {
        return new Promise((r) => {
          releaseProbe = r;
        });
      }
      if (url === "/api/test/chat") {
        return Promise.resolve({ ok: true, durationMs: 180, model: "gpt-5.6-sol" });
      }
      throw new Error("unexpected " + url);
    });
    const btn1 = makeBtn();
    const p1 = f1.ctx.runQuickAccountTest("codex-a", "codex", btn1);
    await f1.ctx.runQuickAccountTest("codex-a", "codex", btn1);
    assert.equal(f1.calls.length, 1, "duplicate click must be suppressed while probe-single is in flight");
    assert.equal(btn1.attrs["aria-busy"], "true");
    releaseProbe({ ok: true });
    await p1;
    assert.deepEqual(
      f1.calls.map((c) => c.url),
      ["/agent-lb/api/accounts/probe-single", "/api/test/chat"],
    );
    assert.equal(f1.notices.at(-1).kind, "ok");
    assert.match(f1.notices.at(-1).msg, /Odświeżono salda/);
    assert.equal(f1.stats().polls, 1);

    // 2. Partial probe failure still runs /api/test/chat and warns cleanly
    const f2 = createActionCtx(async (url) => {
      if (url === "/agent-lb/api/accounts/probe-single") return { ok: false, error: "upstream 502" };
      if (url === "/api/test/chat") return { ok: true, durationMs: 95, model: "claude-haiku-4-5-20251001" };
    });
    await f2.ctx.runQuickAccountTest("claude-a", "anthropic", makeBtn());
    assert.equal(f2.notices.at(-1).kind, "warn");
    assert.match(f2.notices.at(-1).msg, /upstream 502/);

    // 3. Top-bar doTestFleet combines /agent-lb/probe + AGY pool check + /agent-lb/api/health-check/run
    let releaseFleetProbe;
    const f3 = createActionCtx((url) => {
      if (url === "/agent-lb/probe") {
        return new Promise((r) => {
          releaseFleetProbe = r;
        });
      }
      if (url === "/agent-lb/api/agy/accounts/check") return Promise.resolve({ ok: true, checked: 1, failed: 0 });
      if (url === "/agent-lb/api/health-check/run") {
        return Promise.resolve({ ok: true, summary: { ok: 2, errors: 0, skipped: 0, tokensUsed: 12 } });
      }
      throw new Error("unexpected " + url);
    });
    const fleetBtn = makeBtn();
    const p3 = f3.ctx.doTestFleet(fleetBtn);
    await f3.ctx.doTestFleet(fleetBtn);
    assert.deepEqual(
      f3.calls.map((c) => c.url),
      ["/agent-lb/probe", "/agent-lb/api/agy/accounts/check"],
      "phase 1 runs fleet probe and AGY pool check in parallel and suppresses duplicate clicks",
    );
    releaseFleetProbe({ ok: true });
    await p3;
    assert.deepEqual(
      f3.calls.map((c) => c.url),
      ["/agent-lb/probe", "/agent-lb/api/agy/accounts/check", "/agent-lb/api/health-check/run"],
    );
    assert.equal(f3.notices.at(-1).kind, "ok");
    assert.equal(f3.stats().polls, 1);
    assert.equal(f3.stats().agyLoads, 1);
    assert.equal(fleetBtn.disabled, false);
    assert.equal(fleetBtn.attrs["aria-busy"], "false");

    // 4. Auth failure (null from apiCall) aborts before phase 2 without bogus error toast
    const f4 = createActionCtx(async () => null);
    await f4.ctx.doTestFleet(makeBtn());
    assert.equal(f4.calls.length, 2, "must not run health-check after auth failure in phase 1");
    assert.equal(f4.stats().polls, 0);

    // 5. Detached quick-test button (re-rendered by poll() mid-flight) stays tracked by isQuickAccountTestRunning and re-renders lastStatus on finish
    let releaseDetached;
    const f5 = createActionCtx((url) => {
      if (url === "/agent-lb/api/accounts/probe-single") {
        return new Promise((r) => {
          releaseDetached = r;
        });
      }
      return Promise.reject(new Error("socket hang up"));
    });
    const detachedBtn = makeBtn();
    detachedBtn.isConnected = true;
    const p5 = f5.ctx.runQuickAccountTest("claude-det", "anthropic", detachedBtn);
    assert.equal(f5.ctx.isQuickAccountTestRunning("claude-det"), true);
    detachedBtn.isConnected = false; // simulated periodic poll() replacing card DOM
    releaseDetached({ ok: true });
    await p5;
    assert.equal(f5.ctx.isQuickAccountTestRunning("claude-det"), false);
    assert.equal(f5.stats().renders, 1, "detached button triggers render(lastStatus) to clear busy state");
    assert.equal(f5.stats().polls, 1, "network catch still refreshes status via poll()");

    // 6. doTestFleet reports res.ok === false from /agent-lb/api/health-check/run as error toast (not green 0-summary)
    const f6 = createActionCtx(async (url) => {
      if (url === "/agent-lb/probe") return { ok: true };
      if (url === "/agent-lb/api/agy/accounts/check") return { ok: true, checked: 1, failed: 0 };
      if (url === "/agent-lb/api/health-check/run") return { ok: false, status: 500, error: "health check boom" };
    });
    await f6.ctx.doTestFleet(makeBtn());
    assert.equal(f6.notices.at(-1).kind, "error");
    assert.match(f6.notices.at(-1).msg, /health check boom/);

    // 7. Logout + quick re-login + second doTestFleet click: stale run A must not unlock #btnTestFleet owned by run B
    const fleetResolvers = [];
    const f7 = createActionCtx((url) => {
      if (url === "/agent-lb/probe") {
        return new Promise((r) => {
          fleetResolvers.push(r);
        });
      }
      if (url === "/agent-lb/api/agy/accounts/check") return Promise.resolve({ ok: true, checked: 1, failed: 0 });
      return Promise.resolve({ ok: true, summary: { ok: 1, errors: 0, skipped: 0, tokensUsed: 5 } });
    });
    const sharedBtn = makeBtn();
    const runA = f7.ctx.doTestFleet(sharedBtn);
    // Simulate logout clearing token and restoring button, then quick re-login starting run B
    f7.ctx.pollGeneration++;
    f7.ctx.fleetTestToken = null;
    sharedBtn.disabled = false;
    const runB = f7.ctx.doTestFleet(sharedBtn);
    assert.equal(sharedBtn.disabled, true);
    assert.equal(sharedBtn.attrs["aria-busy"], "true");
    fleetResolvers[0]({ ok: true });
    await runA;
    assert.equal(sharedBtn.disabled, true, "stale run A finally must not unlock active run B");
    assert.equal(sharedBtn.attrs["aria-busy"], "true");
    fleetResolvers[1]({ ok: true });
    await runB;
    assert.equal(sharedBtn.disabled, false);
    assert.equal(sharedBtn.attrs["aria-busy"], "false");
  });

  it("embedded dashboard script has valid syntax and compiles cleanly", () => {
    const html = renderDashboardHtml();
    const scriptStart = html.indexOf("<script>") + 8;
    const scriptEnd = html.indexOf("</script>");
    assert.ok(
      scriptStart > 8 && scriptEnd > scriptStart,
      "found <script> block",
    );
    const script = html.slice(scriptStart, scriptEnd);
    assert.doesNotThrow(() => {
      new vm.Script(script);
    }, "embedded dashboard script must compile without syntax errors");
  });

  it("computes valid Content-Security-Policy with sha256 hash", () => {
    const csp = dashboardCsp();
    assert.ok(
      csp.startsWith("default-src 'none'"),
      "starts with default-src none",
    );
    assert.ok(
      csp.includes("script-src 'sha256-"),
      "includes sha256 script hash",
    );
    assert.ok(csp.includes("connect-src 'self'"), "allows connect-src self");
  });

  it("safely verifies admin keys", () => {
    const adminKey = "tc-secret-key-12345";
    assert.ok(
      safeKeyEqual(adminKey, "tc-secret-key-12345"),
      "matches identical key",
    );
    assert.ok(!safeKeyEqual(adminKey, "wrong-key"), "rejects mismatched key");
    assert.ok(!safeKeyEqual(null, adminKey), "rejects null");
    assert.ok(!safeKeyEqual("", adminKey), "rejects empty string");

    const auth = resolveClientAuth({ apiKey: adminKey }, adminKey);
    assert.equal(auth.ok, true);

    const badAuth = resolveClientAuth({ apiKey: adminKey }, "bad-key");
    assert.equal(badAuth.ok, false);
  });

  it("renders both Claude and Codex setup commands and scripts in setup directory", async () => {
    const fs = await import("node:fs");
    const html = renderDashboardHtml();
    assert.ok(
      html.includes('id="cmdSetupCodexBash"'),
      "contains Codex bash command element",
    );
    assert.ok(
      html.includes('id="cmdSetupCodexPowershell"'),
      "contains Codex powershell command element",
    );
    assert.ok(
      html.includes("btnCopySetupCodexBash"),
      "contains copy button for Codex bash",
    );
    assert.ok(
      html.includes("btnCopySetupCodexPowershell"),
      "contains copy button for Codex powershell",
    );
    assert.ok(
      html.includes('id="cmdSetupAgentBash"'),
      "contains Agent bash command element",
    );
    assert.ok(
      html.includes("btnCopySetupAgentBash"),
      "contains copy button for Agent bash",
    );

    assert.ok(
      fs.existsSync("setup/claude-setup.sh"),
      "setup/claude-setup.sh exists",
    );
    assert.ok(
      fs.existsSync("setup/codex-setup.sh"),
      "setup/codex-setup.sh exists",
    );
    assert.ok(
      fs.existsSync("setup/agent-setup.sh"),
      "setup/agent-setup.sh exists",
    );
    assert.ok(
      fs.existsSync("setup/codexlb-setup.sh"),
      "setup/codexlb-setup.sh exists",
    );
    assert.ok(
      fs.existsSync("setup/codexlb-setup.ps1"),
      "setup/codexlb-setup.ps1 exists",
    );
    assert.ok(
      fs.existsSync("setup/codexlb-setup.js"),
      "setup/codexlb-setup.js exists",
    );
  });

  it("validates host header strictly without hardcoded third-party defaults", () => {
    assert.ok(isLocalHostHeader("localhost:3456"), "localhost accepted");
    assert.ok(isLocalHostHeader("127.0.0.1:3456"), "127.0.0.1 accepted");
    assert.ok(isLocalHostHeader("[::1]:3456"), "::1 accepted");
    assert.ok(
      !isLocalHostHeader("proxy.example.com"),
      "proxy.example.com rejected by default",
    );
    assert.ok(
      !isLocalHostHeader("agent-lb.example.com"),
      "agent-lb.example.com rejected by default",
    );
    assert.ok(
      isLocalHostHeader("proxy.example.com", null, ["proxy.example.com"]),
      "proxy.example.com accepted when explicitly passed in allowedHosts",
    );
    assert.ok(
      isLocalHostHeader("agent-lb.example.com", null, [], {
        allowedHosts: ["agent-lb.example.com"],
      }),
      "agent-lb.example.com accepted when explicitly passed in proxyConfig.allowedHosts array",
    );
    assert.ok(
      isLocalHostHeader("custom.internal:8443", null, [], {
        allowedHosts: "other.internal, custom.internal",
      }),
      "comma-separated proxyConfig.allowedHosts accepted",
    );
    assert.ok(
      !isLocalHostHeader("sub.custom.internal", null, [], {
        allowedHosts: ["custom.internal"],
      }),
      "unanchored subdomain of allowedHosts rejected",
    );
    assert.ok(
      isLocalHostHeader("node-a.tail0000.ts.net:3456"),
      "tailscale host accepted",
    );
    assert.ok(
      !isLocalHostHeader("malicious-site.com"),
      "malicious host rejected",
    );

    const prevHost = process.env.AGENT_LB_HOST;
    process.env.AGENT_LB_HOST = "custom1.example.com, custom2.example.com";
    try {
      assert.ok(
        isLocalHostHeader("custom1.example.com"),
        "custom1 in AGENT_LB_HOST accepted",
      );
      assert.ok(
        isLocalHostHeader("custom2.example.com:8443"),
        "custom2 in AGENT_LB_HOST accepted",
      );
      assert.ok(
        !isLocalHostHeader("sub.custom1.example.com"),
        "subdomain of AGENT_LB_HOST entry rejected",
      );
      assert.ok(
        !isLocalHostHeader("unauthorized.example.com"),
        "unauthorized host rejected",
      );
    } finally {
      if (prevHost === undefined) delete process.env.AGENT_LB_HOST;
      else process.env.AGENT_LB_HOST = prevHost;
    }

    process.env.AGENT_LB_HOST = "0.0.0.0, ::, , [invalid";
    try {
      assert.ok(
        !isLocalHostHeader("0.0.0.0"),
        "wildcard 0.0.0.0 in AGENT_LB_HOST never authorized",
      );
      assert.ok(
        !isLocalHostHeader("[::]:3456"),
        "wildcard :: in AGENT_LB_HOST never authorized",
      );
      assert.ok(
        !isLocalHostHeader("evil.null"),
        "malformed env host never authorizes .null",
      );
    } finally {
      if (prevHost === undefined) delete process.env.AGENT_LB_HOST;
      else process.env.AGENT_LB_HOST = prevHost;
    }
  });

  it("enforces config.proxy.allowedHosts at runtime on trustLoopback HTTP gate", async () => {
    const dummyAccountManager = {
      accounts: [],
      getStatus() {
        return { accounts: [], sessions: {} };
      },
    };
    const server = createProxyServer(dummyAccountManager, {
      proxy: {
        apiKey: "admin-secret",
        trustLoopback: true,
        allowedHosts: ["custom.internal"],
      },
      autoHealthCheck: { enabled: false },
    });
    await new Promise((res) => server.listen(0, "127.0.0.1", res));
    const port = server.address().port;

    const sendWithHost = (hostHeader) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path: "/agent-lb/status",
            method: "GET",
            headers: { Host: hostHeader },
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("end", () => resolve({ status: res.statusCode, body }));
          },
        );
        req.on("error", reject);
        req.end();
      });

    try {
      const allowed = await sendWithHost("custom.internal");
      assert.notEqual(
        allowed.status,
        403,
        "configured config.proxy.allowedHosts host is permitted",
      );
      assert.equal(allowed.status, 200);

      const unconfigured = await sendWithHost("proxy.example.com");
      assert.equal(
        unconfigured.status,
        403,
        "unconfigured public host proxy.example.com is refused with 403",
      );

      const attacker = await sendWithHost("attacker.example");
      assert.equal(
        attacker.status,
        403,
        "unconfigured Host is refused with 403",
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise((res) => server.close(res));
    }
  });

  it("renders valid JavaScript without syntax errors in dashboard script", () => {
    const html = renderDashboardHtml();
    const sStart = html.indexOf("<script>") + 8;
    const sEnd = html.indexOf("</script>");
    assert.ok(
      sStart > 7 && sEnd > sStart,
      "script tags found in rendered HTML",
    );
    const script = html.slice(sStart, sEnd);
    assert.doesNotThrow(() => {
      new vm.Script(script);
    }, "dashboard script must compile without syntax errors");
  });

  it("renders 2-column layout and drag-and-drop elements for Claude and Codex accounts", () => {
    const html = renderDashboardHtml();
    assert.ok(html.includes('id="accountsGrid"'), "contains #accountsGrid");
    assert.ok(html.includes('id="colClaude"'), "contains #colClaude");
    assert.ok(html.includes('id="colCodex"'), "contains #colCodex");
    assert.ok(html.includes('id="listClaude"'), "contains #listClaude");
    assert.ok(html.includes('id="listCodex"'), "contains #listCodex");
    assert.ok(
      html.includes('data-provider="anthropic"'),
      "listClaude has data-provider anthropic",
    );
    assert.ok(
      html.includes('data-provider="codex"'),
      "listCodex has data-provider codex",
    );
    assert.ok(
      html.includes("renderAccountsGrid"),
      "script defines renderAccountsGrid",
    );
    assert.ok(
      html.includes("/api/accounts/reorder"),
      "script targets accounts reorder endpoint",
    );
    assert.ok(
      html.includes("function moveToTop"),
      "script defines moveToTop for 1-click priority promotion",
    );
    assert.ok(!html.includes("⚡ Aktywuj"), "removed confusing Aktywuj button");
    assert.ok(
      !html.includes("Polityka Burn-first"),
      "removed confusing Burn-first button",
    );
    assert.ok(
      html.includes("card-name-row"),
      "dashboard defines card-name-row for dedicated account name line",
    );
    assert.ok(
      html.includes("btn-rename"),
      "dashboard contains account rename button",
    );
    assert.ok(
      html.includes("btn-copy-name"),
      "dashboard contains account name copy button",
    );
    assert.ok(
      html.includes("activeRenameAccount"),
      "dashboard defines activeRenameAccount guard to protect editing state from polling",
    );
    assert.ok(
      html.includes("function startInlineRename"),
      "script defines inline account renaming",
    );
    assert.ok(
      html.includes("function doRenameAccount"),
      "script defines fallback rename helper",
    );
    assert.ok(
      !html.includes("#1 Główny"),
      "rank badge does not contain confusing Główny label",
    );
    assert.ok(
      html.includes("function doStartOAuth"),
      "script defines doStartOAuth",
    );
    assert.ok(
      html.includes("function doCompleteOAuth"),
      "script defines doCompleteOAuth",
    );
    assert.ok(
      html.includes("function updateAddAccountProviderUI"),
      "script defines updateAddAccountProviderUI",
    );
    assert.ok(
      html.includes('id="btnAddClaudeCol"'),
      "contains column btnAddClaudeCol",
    );
    assert.ok(
      html.includes('id="btnAddCodexCol"'),
      "contains column btnAddCodexCol",
    );
    assert.ok(
      !html.includes('id="btnShowAddClaude"'),
      "no duplicate section btnShowAddClaude",
    );
    assert.ok(
      !html.includes('id="btnShowAddCodex"'),
      "no duplicate section btnShowAddCodex",
    );
    assert.ok(
      html.includes("function openAddAccountModal"),
      "script defines openAddAccountModal",
    );
  });

  it("renders spacious policy panel with explanations, PL/EN dual-language support, and dark/light themes", () => {
    const html = renderDashboardHtml();

    // Theme toggles
    assert.ok(
      html.includes('id="btnThemeToggle"'),
      "header contains #btnThemeToggle",
    );
    assert.ok(
      html.includes('id="btnLoginThemeToggle"'),
      "login card contains #btnLoginThemeToggle",
    );
    assert.ok(
      html.includes('[data-theme="light"]'),
      'styles include [data-theme="light"] overrides',
    );

    // Language toggles
    assert.ok(
      html.includes('id="btnLangToggle"'),
      "header contains #btnLangToggle",
    );
    assert.ok(
      html.includes('id="btnLoginLangToggle"'),
      "login card contains #btnLoginLangToggle",
    );

    // Policy Panel & Grid
    assert.ok(
      html.includes('id="fleetPolicyPanel"'),
      "contains #fleetPolicyPanel",
    );
    assert.ok(html.includes('class="policy-panel"'), "contains .policy-panel");
    assert.ok(html.includes('class="policy-grid"'), "contains .policy-grid");
    const cardCount = (html.match(/class="policy-card"/g) || []).length;
    assert.equal(
      cardCount,
      4,
      "contains exactly 4 policy cards for routing features",
    );

    // Required control IDs preserved
    assert.ok(
      html.includes('id="selDistributeSessions"'),
      "contains #selDistributeSessions",
    );
    assert.ok(
      html.includes('id="chkExpiryRouting"'),
      "contains #chkExpiryRouting",
    );
    assert.ok(
      html.includes('id="chkCrossProviderFallback"'),
      "contains #chkCrossProviderFallback",
    );
    assert.ok(
      html.includes('id="chkAutoHealthCheck"'),
      "contains #chkAutoHealthCheck",
    );
    assert.ok(html.includes('id="btnDrainToggle"'), "contains #btnDrainToggle");
    assert.ok(html.includes('id="btnRestartServer"'), "contains #btnRestartServer");
    assert.ok(html.includes("/agent-lb/api/restart"), "restart button calls the restart endpoint");
    assert.ok(
      html.includes('id="btnTogglePolicyHelp"'),
      "contains #btnTogglePolicyHelp",
    );

    // Explanations present
    assert.ok(
      html.includes('id="descAffinity"'),
      "contains prompt cache explanation",
    );
    assert.ok(
      html.includes('id="descReset"'),
      "contains earliest-reset explanation",
    );
    assert.ok(
      html.includes('id="descFallback"'),
      "contains cross-provider fallback explanation",
    );
    assert.ok(
      html.includes('id="descHealth"'),
      "contains auto-health explanation",
    );

    // i18n dictionary and functions in script
    assert.ok(html.includes("var I18N = {"), "script contains I18N dictionary");
    assert.ok(
      html.includes("function t("),
      "script defines t() translation helper",
    );
    assert.ok(
      html.includes("function updateI18nDOM()"),
      "script defines updateI18nDOM()",
    );
    assert.ok(html.includes("function setLang("), "script defines setLang()");
    assert.ok(html.includes("function setTheme("), "script defines setTheme()");
  });

  it("renders redesigned workstations section with dedicated master banner and integrated cards", () => {
    const html = renderDashboardHtml();
    assert.ok(
      html.includes('id="selQuickStation"'),
      "contains workstation quick selector #selQuickStation",
    );
    assert.ok(
      html.includes('id="btnShowWorkstationGuide"'),
      "contains guide button #btnShowWorkstationGuide",
    );
    assert.ok(
      html.includes("master-key-banner"),
      "styles define .master-key-banner",
    );
    assert.ok(
      html.includes("workstation-card"),
      "styles define .workstation-card",
    );
    assert.ok(
      html.includes("workstation-metrics"),
      "styles define .workstation-metrics",
    );
    assert.ok(
      html.includes('id="clientsWrap" style="display:none;'),
      "clientsWrap table is hidden by default",
    );
    assert.ok(
      html.includes("Podłącz nową stację roboczą"),
      "modalAddClientKey contains updated workstation header",
    );
    assert.ok(
      html.includes("Konfiguracja stacji roboczej"),
      "modalKeyCreated contains updated workstation setup header",
    );
    assert.ok(
      html.includes("Klucz Master Administratora"),
      "translations include Master Administrator Key",
    );
    assert.ok(
      html.includes("Stacje robocze"),
      "translations include Workstations title",
    );
  });

  it("updates account priority and persists order on POST /api/accounts/reorder", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-lb-test-"));
    const tmpCfg = path.join(tmpDir, "config.json");

    const initialConfig = {
      accounts: [
        {
          name: "konto-a",
          type: "apikey",
          apiKey: "sk-ant-test-a",
          priority: 0,
        },
        {
          name: "konto-b",
          type: "apikey",
          apiKey: "sk-ant-test-b",
          priority: 1,
        },
      ],
      proxy: {
        apiKey: "admin-secret",
        clientKeys: [
          {
            name: "worker",
            key: "worker-secret-1234",
            created: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    };
    await fs.writeFile(tmpCfg, JSON.stringify(initialConfig, null, 2));
    process.env.AGENT_LB_CONFIG = tmpCfg;

    const dummyAccountManager = {
      accounts: [
        { name: "konto-a", priority: 0 },
        { name: "konto-b", priority: 1 },
      ],
      getStatus() {
        return { accounts: [], sessions: {} };
      },
    };

    const server = createProxyServer(dummyAccountManager, initialConfig);
    await new Promise((res) => server.listen(0, "127.0.0.1", res));
    const port = server.address().port;

    try {
      // Reorder accounts
      const reorderRes = await fetch(
        `http://127.0.0.1:${port}/api/accounts/reorder`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "admin-secret",
          },
          body: JSON.stringify({ order: ["konto-b", "konto-a"] }),
        },
      );
      assert.equal(reorderRes.status, 200);
      const reorderData = await reorderRes.json();
      assert.equal(reorderData.ok, true);

      // In-memory dummyAccountManager updated
      assert.equal(
        dummyAccountManager.accounts.find((a) => a.name === "konto-b").priority,
        0,
      );
      assert.equal(
        dummyAccountManager.accounts.find((a) => a.name === "konto-a").priority,
        1,
      );

      // Disk config updated
      const disk = JSON.parse(await fs.readFile(tmpCfg, "utf8"));
      assert.equal(disk.accounts.find((a) => a.name === "konto-b").priority, 0);
      assert.equal(disk.accounts.find((a) => a.name === "konto-a").priority, 1);

      // Rename account via POST /api/accounts/rename
      const renameRes = await fetch(
        `http://127.0.0.1:${port}/api/accounts/rename`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "admin-secret",
          },
          body: JSON.stringify({ oldName: "konto-a", newName: "konto-glówne" }),
        },
      );
      assert.equal(renameRes.status, 200);
      const renameData = await renameRes.json();
      assert.equal(renameData.ok, true);
      assert.equal(renameData.oldName, "konto-a");
      assert.equal(renameData.newName, "konto-glówne");

      // In-memory dummyAccountManager and disk updated
      assert.ok(
        dummyAccountManager.accounts.find((a) => a.name === "konto-glówne"),
        "in-memory name updated",
      );
      const diskAfterRename = JSON.parse(await fs.readFile(tmpCfg, "utf8"));
      assert.ok(
        diskAfterRename.accounts.find((a) => a.name === "konto-glówne"),
        "disk config name updated",
      );

      // Duplicate rename rejected with 409
      const dupRes = await fetch(
        `http://127.0.0.1:${port}/api/accounts/rename`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "admin-secret",
          },
          body: JSON.stringify({ oldName: "konto-glówne", newName: "konto-b" }),
        },
      );
      assert.equal(dupRes.status, 409);

      // Nonexistent account returns 404
      const nonExistentRes = await fetch(
        `http://127.0.0.1:${port}/api/accounts/rename`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "admin-secret",
          },
          body: JSON.stringify({ oldName: "nonexistent", newName: "anything" }),
        },
      );
      assert.equal(nonExistentRes.status, 404);

      const statusRes = await fetch(
        `http://127.0.0.1:${port}/agent-lb/status`,
        {
          headers: { "x-api-key": "admin-secret" },
        },
      );
      assert.equal(statusRes.status, 200);
      const statusText = await statusRes.text();
      assert.ok(
        !statusText.includes("admin-secret"),
        "status must not expose the admin credential",
      );
      assert.ok(
        !statusText.includes("worker-secret-1234"),
        "status must not expose raw client credentials",
      );
      assert.ok(
        statusText.includes("work...1234"),
        "status may expose only a masked client key",
      );

      // Unauthenticated external request on /api/keys must be rejected
      const unauthKeysRes = await fetch(
        `http://127.0.0.1:${port}/agent-lb/api/keys`,
        {
          headers: { "x-forwarded-for": "203.0.113.195" },
        },
      );
      assert.equal(unauthKeysRes.status, 401);

      // Invalid key on /api/keys must be rejected (401)
      const wrongKeysRes = await fetch(
        `http://127.0.0.1:${port}/agent-lb/api/keys`,
        {
          headers: {
            "x-forwarded-for": "203.0.113.195",
            "x-api-key": "wrong-secret",
          },
        },
      );
      assert.equal(wrongKeysRes.status, 401);

      // A client key must never gain access to key administration
      const clientKeysRes = await fetch(
        `http://127.0.0.1:${port}/agent-lb/api/keys`,
        {
          headers: {
            "x-forwarded-for": "203.0.113.195",
            "x-api-key": "worker-secret-1234",
          },
        },
      );
      assert.equal(clientKeysRes.status, 403);
      const clientKeysData = await clientKeysRes.json();
      assert.equal(clientKeysData.ok, false);
      assert.equal(clientKeysData.primaryKey, undefined);

      // Admin lists masked credentials; secrets are returned only on creation/rotation
      const adminKeysRes = await fetch(
        `http://127.0.0.1:${port}/agent-lb/api/keys`,
        {
          headers: { "x-api-key": "admin-secret" },
        },
      );
      assert.equal(adminKeysRes.status, 200);
      const adminKeysData = await adminKeysRes.json();
      assert.equal(adminKeysData.ok, true);
      assert.equal(adminKeysData.primaryKey, undefined);
      assert.equal(adminKeysData.keys.length, 1);
      assert.equal(adminKeysData.keys[0].name, "worker");
      assert.equal(adminKeysData.keys[0].key, "work...1234");
      assert.equal(adminKeysData.keys[0].rawKey, undefined);
      assert.equal(adminKeysData.keys[0].maskedKey, "work...1234");

      // /api/auth/verify: Admin key succeeds as primary admin
      const authAdminRes = await fetch(
        `http://127.0.0.1:${port}/agent-lb/api/auth/verify`,
        {
          headers: { "x-api-key": "admin-secret" },
        },
      );
      assert.equal(authAdminRes.status, 200);
      const authAdminData = await authAdminRes.json();
      assert.equal(authAdminData.ok, true);
      assert.equal(authAdminData.role, "admin");
      assert.equal(authAdminData.isPrimary, true);

      // /api/auth/verify: Client key cannot open the administrative dashboard
      const authClientRes = await fetch(
        `http://127.0.0.1:${port}/agent-lb/api/auth/verify`,
        {
          headers: {
            "x-forwarded-for": "203.0.113.195",
            "x-api-key": "worker-secret-1234",
          },
        },
      );
      assert.equal(authClientRes.status, 403);
      const authClientData = await authClientRes.json();
      assert.equal(authClientData.ok, false);
      assert.equal(authClientData.role, undefined);
      assert.equal(authClientData.clientName, undefined);

      // /api/auth/verify: Invalid key returns 401
      const authInvalidRes = await fetch(
        `http://127.0.0.1:${port}/agent-lb/api/auth/verify`,
        {
          headers: {
            "x-forwarded-for": "203.0.113.195",
            "x-api-key": "totally-wrong",
          },
        },
      );
      assert.equal(authInvalidRes.status, 401);
    } finally {
      delete process.env.AGENT_LB_CONFIG;
      await new Promise((res) => server.close(res));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders Reboot button and handles POST /api/system/reboot", async () => {
    const html = renderDashboardHtml();
    assert.ok(
      html.includes('id="btnRebootServer"'),
      "contains reboot button element",
    );
    assert.ok(
      html.includes('data-i18n="btnReboot"'),
      "contains i18n attribute for reboot",
    );

    let rebootCalled = false;
    const testConfig = { proxy: { apiKey: "admin-secret" } };
    const fakeAccountManager = { accounts: [], distributionMode: "adaptive" };
    const hooks = {
      reboot: () => {
        rebootCalled = true;
      },
    };

    const server = createProxyServer(fakeAccountManager, testConfig, hooks);
    await new Promise((res) => server.listen(0, "127.0.0.1", res));
    const port = server.address().port;

    try {
      // Unauthenticated request should fail with 401
      const unauthRes = await fetch(
        `http://127.0.0.1:${port}/api/system/reboot`,
        {
          method: "POST",
          headers: {
            "x-forwarded-for": "203.0.113.195",
          },
        },
      );
      assert.equal(unauthRes.status, 401);
      assert.equal(rebootCalled, false);

      // Authenticated with admin key should succeed
      const authRes = await fetch(
        `http://127.0.0.1:${port}/api/system/reboot`,
        {
          method: "POST",
          headers: {
            "x-forwarded-for": "203.0.113.195",
            "x-api-key": "admin-secret",
          },
        },
      );
      assert.equal(authRes.status, 200);
      const data = await authRes.json();
      assert.equal(data.ok, true);
      assert.equal(rebootCalled, true);
    } finally {
      await new Promise((res) => server.close(res));
    }
  });
});

describe("Dashboard login error text", () => {
  const html = renderDashboardHtml();
  const src = html.match(
    /function keyboxErrorText\(err, lang\) \{[\s\S]*?\n {2}\}\n/,
  )[0];
  const keyboxErrorText = vm.runInNewContext(
    `(${src.replace("function keyboxErrorText", "function")})`,
  );

  it('never renders an error object as "[object Object]"', () => {
    const gate = {
      type: "authentication_error",
      message: "Invalid proxy API key",
    };
    assert.match(keyboxErrorText(gate, "pl"), /Nieprawidłowy klucz/);
    assert.match(keyboxErrorText(gate, "en"), /Invalid key/);
    assert.equal(
      keyboxErrorText({ type: "x", message: "Coś innego" }, "pl"),
      "Coś innego",
    );
    assert.match(keyboxErrorText({}, "pl"), /Nieprawidłowy klucz/);
    assert.equal(
      keyboxErrorText("Wymagana autoryzacja", "pl"),
      "Wymagana autoryzacja",
    );
    assert.equal(keyboxErrorText(null, "pl"), "");
  });
});

describe("Account deletion and re-login upsert targeting", () => {
  it("removes specifically by id without deleting accounts with same name", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "agent-lb-remove-test-"),
    );
    const tmpCfg = path.join(tmpDir, "agent-lb.json");
    const initialConfig = {
      accounts: [
        {
          id: "acc-1",
          name: "duplicate-name",
          type: "apikey",
          apiKey: "sk-ant-1",
          priority: 0,
        },
        {
          id: "acc-2",
          name: "duplicate-name",
          type: "apikey",
          apiKey: "sk-ant-2",
          priority: 1,
        },
      ],
      proxy: { apiKey: "admin-secret" },
    };
    await fs.writeFile(tmpCfg, JSON.stringify(initialConfig, null, 2));
    process.env.AGENT_LB_CONFIG = tmpCfg;

    const dummyAccountManager = {
      accounts: [
        { id: "acc-1", name: "duplicate-name", priority: 0 },
        { id: "acc-2", name: "duplicate-name", priority: 1 },
      ],
      removeAccount(idx) {
        this.accounts.splice(idx, 1);
      },
      getStatus() {
        return { accounts: [], sessions: {} };
      },
    };

    const server = createProxyServer(dummyAccountManager, initialConfig);
    await new Promise((res) => server.listen(0, "127.0.0.1", res));
    const port = server.address().port;

    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/agent-lb/api/accounts/remove`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "admin-secret",
          },
          body: JSON.stringify({ id: "acc-1", name: "duplicate-name" }),
        },
      );
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);

      assert.equal(dummyAccountManager.accounts.length, 1);
      assert.equal(dummyAccountManager.accounts[0].id, "acc-2");

      const disk = JSON.parse(await fs.readFile(tmpCfg, "utf8"));
      assert.equal(disk.accounts.length, 1);
      assert.equal(disk.accounts[0].id, "acc-2");
    } finally {
      delete process.env.AGENT_LB_CONFIG;
      await new Promise((res) => server.close(res));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("re-login upsert replaces existing account by name even if accountUuid changes", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "agent-lb-relogin-test-"),
    );
    const tmpCfg = path.join(tmpDir, "agent-lb.json");
    const initialConfig = {
      accounts: [
        {
          id: "acc-old",
          name: "target-account",
          type: "oauth",
          accountUuid: "uuid-1111",
          accessToken: "old-token",
          priority: 0,
        },
      ],
      proxy: { apiKey: "admin-secret" },
    };
    await fs.writeFile(tmpCfg, JSON.stringify(initialConfig, null, 2));
    process.env.AGENT_LB_CONFIG = tmpCfg;

    const dummyAccountManager = {
      accounts: [
        {
          id: "acc-old",
          name: "target-account",
          accountUuid: "uuid-1111",
          priority: 0,
          lastError: "blocked",
          status: "error",
        },
      ],
      getStatus() {
        return { accounts: [], sessions: {} };
      },
    };

    const server = createProxyServer(dummyAccountManager, initialConfig);
    await new Promise((res) => server.listen(0, "127.0.0.1", res));
    const port = server.address().port;

    try {
      const res = await fetch(
        `http://127.0.0.1:${port}/agent-lb/api/accounts/add`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": "admin-secret",
          },
          body: JSON.stringify({
            name: "target-account",
            type: "oauth",
            accountUuid: "uuid-2222",
            accessToken: "new-token",
            refreshToken: "new-refresh",
          }),
        },
      );
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);

      const disk = JSON.parse(await fs.readFile(tmpCfg, "utf8"));
      assert.equal(
        disk.accounts.length,
        1,
        "must update in-place, not create duplicate",
      );
      assert.equal(disk.accounts[0].name, "target-account");
      assert.equal(disk.accounts[0].accountUuid, "uuid-2222");
      assert.equal(disk.accounts[0].accessToken, "new-token");
    } finally {
      delete process.env.AGENT_LB_CONFIG;
      await new Promise((res) => server.close(res));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Phase 2 server auth wiring: scrypt migration, dynamic Secure cookies, trustedProxies, neutral defaults", () => {
  // Precomputed valid $2b$04$ hash for "LegacyPass123!"
  const LEGACY_BCRYPT_PASSWORD = "LegacyPass123!";
  const LEGACY_BCRYPT_HASH =
    "$2b$04$OvXRRbiTmL6.Sv/Jvosv5uI6vEpWxg2qwZ51GxG4eCTeoiT6TN4Ey";

  function makeDummyAccountManager() {
    return {
      accounts: [],
      getStatus() {
        return { accounts: [], sessions: {} };
      },
    };
  }

  async function withTempServer(configObj, fn) {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "agent-lb-auth-p2-"),
    );
    const tmpCfg = path.join(tmpDir, "agent-lb.json");
    const prevCfg = process.env.AGENT_LB_CONFIG;
    await fs.writeFile(tmpCfg, JSON.stringify(configObj, null, 2));
    process.env.AGENT_LB_CONFIG = tmpCfg;
    const server = createProxyServer(makeDummyAccountManager(), configObj);
    await new Promise((res) => server.listen(0, "127.0.0.1", res));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      await fn({ base, tmpDir, tmpCfg, server, config: configObj });
    } finally {
      if (prevCfg === undefined) delete process.env.AGENT_LB_CONFIG;
      else process.env.AGENT_LB_CONFIG = prevCfg;
      server.closeAllConnections?.();
      await new Promise((res) => server.close(res));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  it("re-exports isTrustedProxy and resolveClientIp from src/server.js", () => {
    assert.equal(typeof isTrustedProxy, "function");
    assert.equal(typeof resolveClientIp, "function");
    assert.equal(isTrustedProxy("10.0.0.5", ["10.0.0.0/8"]), true);
  });

  it("auto-migrates legacy $2b$ passwordHash to scrypt$ on login BEFORE minting session cookie", async () => {
    const cfg = {
      accounts: [],
      proxy: {
        apiKey: "master-secret-key",
        trustLoopback: false,
        webAuth: {
          username: "operator",
          passwordHash: LEGACY_BCRYPT_HASH,
        },
      },
    };
    await withTempServer(cfg, async ({ base, tmpCfg, config }) => {
      const loginRes = await fetch(`${base}/agent-lb/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "operator",
          password: LEGACY_BCRYPT_PASSWORD,
        }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get("set-cookie");
      assert.ok(setCookie && setCookie.includes("agentlb_session="));
      assert.ok(setCookie.includes("HttpOnly"));
      const cookiePair = setCookie.split(";")[0];
      await loginRes.arrayBuffer();

      // In-memory and on-disk hashes must now be native scrypt$16384$8$1$...
      assert.match(config.proxy.webAuth.passwordHash, /^scrypt\$16384\$8\$1\$/);
      const disk = JSON.parse(await fs.readFile(tmpCfg, "utf8"));
      assert.equal(
        disk.proxy.webAuth.passwordHash,
        config.proxy.webAuth.passwordHash,
      );

      // The cookie returned from the migrating login MUST immediately authenticate /api/keys
      const keysRes = await fetch(`${base}/agent-lb/api/keys`, {
        headers: { cookie: cookiePair },
      });
      assert.equal(keysRes.status, 200);
      await keysRes.arrayBuffer();

      // Subsequent login verifies against migrated scrypt$ hash
      const secondLogin = await fetch(`${base}/agent-lb/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "operator",
          password: LEGACY_BCRYPT_PASSWORD,
        }),
      });
      assert.equal(secondLogin.status, 200);
      await secondLogin.arrayBuffer();
    });
  });

  it("does not lock out operator when atomicConfigUpdate fails during legacy $2b$ migration", async () => {
    const cfg = {
      accounts: [],
      proxy: {
        apiKey: "master-secret-key",
        trustLoopback: false,
        webAuth: {
          username: "operator",
          passwordHash: LEGACY_BCRYPT_HASH,
        },
      },
    };
    await withTempServer(cfg, async ({ base, tmpDir, config }) => {
      // Point AGENT_LB_CONFIG at a directory so atomicConfigUpdate fails cleanly
      process.env.AGENT_LB_CONFIG = tmpDir;
      const warnings = [];
      const origWarn = console.warn;
      console.warn = (...args) => warnings.push(args.join(" "));
      try {
        const loginRes = await fetch(`${base}/agent-lb/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            username: "operator",
            password: LEGACY_BCRYPT_PASSWORD,
          }),
        });
        assert.equal(loginRes.status, 200);
        const cookiePair = loginRes.headers.get("set-cookie").split(";")[0];
        await loginRes.arrayBuffer();

        assert.equal(config.proxy.webAuth.passwordHash, LEGACY_BCRYPT_HASH);
        assert.ok(
          warnings.some((w) => w.includes("scrypt password migration")),
          "logs warning when migration persistence fails",
        );

        const keysRes = await fetch(`${base}/agent-lb/api/keys`, {
          headers: { cookie: cookiePair },
        });
        assert.equal(keysRes.status, 200);
        await keysRes.arrayBuffer();
      } finally {
        console.warn = origWarn;
      }
    });
  });

  it("never overwrites legacy $2b$ passwordHash when logging in with master proxy.apiKey", async () => {
    const cfg = {
      accounts: [],
      proxy: {
        apiKey: "master-secret-key",
        trustLoopback: false,
        webAuth: {
          username: "operator",
          passwordHash: LEGACY_BCRYPT_HASH,
        },
      },
    };
    await withTempServer(cfg, async ({ base, tmpCfg, config }) => {
      const loginRes = await fetch(`${base}/agent-lb/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "master-secret-key" }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get("set-cookie");
      assert.ok(setCookie && setCookie.includes("HttpOnly"));
      const cookiePair = setCookie.split(";")[0];
      await loginRes.arrayBuffer();

      // Hash must remain untouched in memory and on disk
      assert.equal(config.proxy.webAuth.passwordHash, LEGACY_BCRYPT_HASH);
      const disk = JSON.parse(await fs.readFile(tmpCfg, "utf8"));
      assert.equal(disk.proxy.webAuth.passwordHash, LEGACY_BCRYPT_HASH);

      // Session cookie must work immediately
      const keysRes = await fetch(`${base}/agent-lb/api/keys`, {
        headers: { cookie: cookiePair },
      });
      assert.equal(keysRes.status, 200);
      await keysRes.arrayBuffer();
    });
  });

  it("emits Secure cookie dynamically across /login, /reset-password, and /logout", async () => {
    // 1. Plain HTTP loopback without HTTPS publicUrl -> omits Secure
    await withTempServer(
      {
        accounts: [],
        proxy: {
          apiKey: "master-secret-key",
          trustLoopback: false,
          webAuth: { username: "admin", email: "admin@example.test" },
        },
      },
      async ({ base }) => {
        const loginRes = await fetch(`${base}/agent-lb/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "master-secret-key" }),
        });
        assert.equal(loginRes.status, 200);
        const loginCookie = loginRes.headers.get("set-cookie");
        assert.ok(loginCookie.includes("HttpOnly"));
        assert.ok(!/;\s*Secure\b/i.test(loginCookie), "plain HTTP omits Secure");
        await loginRes.arrayBuffer();

        const logoutRes = await fetch(`${base}/agent-lb/api/auth/logout`, {
          method: "POST",
        });
        assert.equal(logoutRes.status, 200);
        const logoutCookie = logoutRes.headers.get("set-cookie");
        assert.ok(logoutCookie.includes("HttpOnly"));
        assert.ok(
          !/;\s*Secure\b/i.test(logoutCookie),
          "plain HTTP logout omits Secure",
        );
        await logoutRes.arrayBuffer();
      },
    );

    // 2. HTTPS publicUrl -> emits Secure on login, reset-password, and logout
    await withTempServer(
      {
        accounts: [],
        proxy: {
          apiKey: "master-secret-key",
          trustLoopback: false,
          webAuth: {
            email: "admin@example.test",
            publicUrl: "https://lb.example.test",
          },
        },
      },
      async ({ base, config }) => {
        const loginRes = await fetch(`${base}/agent-lb/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: "master-secret-key" }),
        });
        assert.equal(loginRes.status, 200);
        assert.match(loginRes.headers.get("set-cookie"), /;\s*Secure\b/i);
        await loginRes.arrayBuffer();

        let resetToken = null;
        const reqRes = await requestPasswordReset("admin", config, {
          send: async (_to, _subject, body) => {
            resetToken = body.match(/reset_token=([0-9a-f]+)/)?.[1] || null;
            return true;
          },
        });
        assert.equal(reqRes.ok, true);
        assert.ok(resetToken, "reset token generated for default admin user");

        const resetRes = await fetch(`${base}/agent-lb/api/auth/reset-password`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            token: resetToken,
            newPassword: "NewSecurePassword123!",
          }),
        });
        assert.equal(resetRes.status, 200);
        assert.match(resetRes.headers.get("set-cookie"), /;\s*Secure\b/i);
        await resetRes.arrayBuffer();

        const logoutRes = await fetch(`${base}/agent-lb/api/auth/logout`, {
          method: "POST",
        });
        assert.equal(logoutRes.status, 200);
        assert.match(logoutRes.headers.get("set-cookie"), /;\s*Secure\b/i);
        await logoutRes.arrayBuffer();
      },
    );

    // 3. Trusted proxy sending x-forwarded-proto: https -> emits Secure on login & logout
    await withTempServer(
      {
        accounts: [],
        proxy: {
          apiKey: "master-secret-key",
          trustLoopback: false,
          trustedProxies: ["127.0.0.1/32"],
        },
      },
      async ({ base }) => {
        const loginRes = await fetch(`${base}/agent-lb/api/auth/login`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({ key: "master-secret-key" }),
        });
        assert.equal(loginRes.status, 200);
        assert.match(loginRes.headers.get("set-cookie"), /;\s*Secure\b/i);
        await loginRes.arrayBuffer();

        const logoutRes = await fetch(`${base}/agent-lb/api/auth/logout`, {
          method: "POST",
          headers: { "x-forwarded-proto": "https" },
        });
        assert.equal(logoutRes.status, 200);
        assert.match(logoutRes.headers.get("set-cookie"), /;\s*Secure\b/i);
        await logoutRes.arrayBuffer();
      },
    );
  });

  it("isolates AuthAttemptLimiter buckets behind proxy.trustedProxies while ignoring untrusted X-Forwarded-For", async () => {
    // Behind trustedProxies: 203.0.113.10 is locked out after 10 failures; 203.0.113.20 still succeeds
    await withTempServer(
      {
        accounts: [],
        proxy: {
          apiKey: "master-secret-key",
          trustLoopback: false,
          trustedProxies: ["127.0.0.1/32"],
        },
      },
      async ({ base }) => {
        for (let i = 0; i < 10; i++) {
          const failRes = await fetch(`${base}/agent-lb/api/auth/login`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": "203.0.113.10",
            },
            body: JSON.stringify({ key: "wrong-key" }),
          });
          assert.equal(failRes.status, 401);
          await failRes.arrayBuffer();
        }
        const blockedRes = await fetch(`${base}/agent-lb/api/auth/login`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "203.0.113.10",
          },
          body: JSON.stringify({ key: "master-secret-key" }),
        });
        assert.equal(blockedRes.status, 429);
        await blockedRes.arrayBuffer();

        const otherClientRes = await fetch(`${base}/agent-lb/api/auth/login`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "203.0.113.20",
          },
          body: JSON.stringify({ key: "master-secret-key" }),
        });
        assert.equal(otherClientRes.status, 200);
        await otherClientRes.arrayBuffer();
      },
    );

    // Without trustedProxies: spoofed X-Forwarded-For collapses into the loopback peer bucket
    await withTempServer(
      {
        accounts: [],
        proxy: {
          apiKey: "master-secret-key",
          trustLoopback: false,
        },
      },
      async ({ base }) => {
        for (let i = 0; i < 10; i++) {
          const failRes = await fetch(`${base}/agent-lb/api/auth/login`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": `198.51.100.${i + 1}`,
            },
            body: JSON.stringify({ key: "wrong-key" }),
          });
          assert.equal(failRes.status, 401);
          await failRes.arrayBuffer();
        }
        const blockedRes = await fetch(`${base}/agent-lb/api/auth/login`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "198.51.100.99",
          },
          body: JSON.stringify({ key: "master-secret-key" }),
        });
        assert.equal(blockedRes.status, 429);
        await blockedRes.arrayBuffer();
      },
    );
  });

  it("defaults unconfigured webAuth.username to 'admin' and fails closed on unconfigured forgot-password", async () => {
    const scryptHash = await hashPassword("AdminPassword123!");
    await withTempServer(
      {
        accounts: [],
        proxy: {
          apiKey: "master-secret-key",
          trustLoopback: false,
          webAuth: {
            passwordHash: scryptHash,
            email: "admin@example.test",
          },
        },
      },
      async ({ base }) => {
        const legacyUserRes = await fetch(`${base}/agent-lb/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            username: "tomaasz",
            password: "AdminPassword123!",
          }),
        });
        assert.equal(legacyUserRes.status, 401);
        await legacyUserRes.arrayBuffer();

        const adminUserRes = await fetch(`${base}/agent-lb/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            username: "admin",
            password: "AdminPassword123!",
          }),
        });
        assert.equal(adminUserRes.status, 200);
        await adminUserRes.arrayBuffer();

        // forgot-password without SMTP/publicUrl must fail closed with HTTP 400 JSON
        const forgotRes = await fetch(
          `${base}/agent-lb/api/auth/forgot-password`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ target: "admin" }),
          },
        );
        assert.equal(forgotRes.status, 400);
        const forgotJson = await forgotRes.json();
        assert.equal(forgotJson.ok, false);
      },
    );
  });
});

describe("Phase 2 dashboard cookie-only auth & zero localStorage master key persistence", () => {
  it("contains zero localStorage master key writes/reads and uses neutral login/forgot inputs", () => {
    const html = renderDashboardHtml();
    assert.ok(
      !html.includes("localStorage.setItem(KEY"),
      "must never persist master key via localStorage.setItem(KEY",
    );
    assert.ok(
      !html.includes("localStorage.getItem(KEY"),
      "must never read master key via localStorage.getItem(KEY",
    );
    assert.ok(
      !/localStorage\.setItem\(\s*['"](?:agentlb-dashboard-key|agentlb_api_key|agent_lb_api_key)['"]/.test(
        html,
      ),
      "must never persist master key under any legacy localStorage key name",
    );
    assert.ok(
      html.includes("function purgeLegacyStoredKeys()"),
      "must define purgeLegacyStoredKeys helper",
    );
    assert.ok(
      html.includes('id="loginUser"') &&
        html.includes('placeholder="admin" value=""'),
      "loginUser uses neutral placeholder and empty value",
    );
    assert.ok(
      html.includes('id="forgotTarget"') &&
        html.includes('placeholder="admin / admin@example.com" value=""'),
      "forgotTarget uses neutral placeholder and empty value",
    );
    assert.ok(
      !html.includes('value="tomaasz"'),
      "must not prefill personal username in dashboard inputs",
    );
  });

  it("switchRequest includes credentials: 'same-origin' and omits x-api-key when no key is given", () => {
    const cookieReq = switchRequest("acc-1");
    assert.equal(cookieReq.url, "/agent-lb/switch");
    assert.equal(cookieReq.init.method, "POST");
    assert.equal(cookieReq.init.credentials, "same-origin");
    assert.equal("x-api-key" in cookieReq.init.headers, false);
    assert.equal(cookieReq.init.headers["content-type"], "application/json");
    assert.equal(cookieReq.init.body, JSON.stringify({ account: "acc-1" }));

    const explicitReq = switchRequest("acc-1", "explicit-secret");
    assert.equal(explicitReq.init.credentials, "same-origin");
    assert.equal(explicitReq.init.headers["x-api-key"], "explicit-secret");
  });

  it("purges legacy localStorage keys, exchanges API key for HttpOnly cookie, reveals __primary__ only on demand, and wipes volatile state on logout", async () => {
    const html = renderDashboardHtml();

    // Extract key helper blocks from dashboard script to execute in isolated VM
    const helpersStart = html.indexOf("  var revealedKeys = Object.create(null);");
    const helpersEnd = html.indexOf("  function copyToClipboard(", helpersStart);
    assert.ok(helpersStart > 0 && helpersEnd > helpersStart, "found apiCall/helper block");

    const revealStart = html.indexOf("  function revealPrimaryAdminKey(");
    const revealEnd = html.indexOf("\n  }", revealStart) + 4;
    assert.ok(revealStart > 0 && revealEnd > revealStart, "found revealPrimaryAdminKey");

    const goKeyStart = html.indexOf("  // API Key login alternative");
    const goKeyEnd = html.indexOf("  ['fProject', 'fClient']", goKeyStart);
    assert.ok(goKeyStart > 0 && goKeyEnd > goKeyStart, "found goKey and btnLogout handlers");

    const store = new Map([
      ["agentlb-dashboard-key", "stale-master-key"],
      ["agentlb_api_key", "stale-alt-key"],
      ["agent_lb_api_key", "stale-underscore-key"],
      ["agentlb_cached_keys", '{"station":"secret"}'],
      ["agentlb-theme", "dark"],
    ]);
    const setCalls = [];
    const localStorageMock = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => {
        setCalls.push([k, v]);
        store.set(k, String(v));
      },
      removeItem: (k) => {
        store.delete(k);
      },
    };

    function makeEl(id, extra = {}) {
      const listeners = {};
      return {
        id,
        value: "",
        textContent: "",
        disabled: false,
        style: {},
        ...extra,
        addEventListener(evt, fn) {
          listeners[evt] = fn;
        },
        click() {
          if (listeners.click) return listeners.click();
        },
      };
    }

    const elements = {
      key: makeEl("key", { value: "master-admin-secret" }),
      goKey: makeEl("goKey"),
      btnLogout: makeEl("btnLogout"),
      keybox: makeEl("keybox"),
      app: makeEl("app"),
      err: makeEl("err"),
    };

    const fetchLog = [];
    const fetchMock = async (url, init = {}) => {
      fetchLog.push({ url, init });
      if (url === "/agent-lb/api/auth/login") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === "/agent-lb/api/keys/reveal") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, name: "__primary__", key: "revealed-master-secret" }),
        };
      }
      if (url === "/agent-lb/api/auth/logout") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const ctx = {
      KEY: "agentlb-dashboard-key",
      currentLang: "en",
      pollGeneration: 0,
      currentQuickKey: "",
      localStorage: localStorageMock,
      fetch: fetchMock,
      document: { getElementById: (id) => elements[id] || null },
      showKeybox: () => {},
      started: 0,
      start: () => {
        ctx.started++;
      },
      Promise,
    };

    vm.createContext(ctx);
    vm.runInContext(
      [
        html.slice(helpersStart, helpersEnd),
        html.slice(revealStart, revealEnd),
        html.slice(goKeyStart, goKeyEnd),
      ].join("\n"),
      ctx,
    );

    // 1. Startup saveCachedKeys() -> purgeLegacyStoredKeys() removes all legacy keys while preserving UI prefs
    assert.equal(store.has("agentlb-dashboard-key"), false);
    assert.equal(store.has("agentlb_api_key"), false);
    assert.equal(store.has("agent_lb_api_key"), false);
    assert.equal(store.has("agentlb_cached_keys"), false);
    assert.equal(store.get("agentlb-theme"), "dark");

    // 2. API key login exchanges key via POST /login with credentials: 'same-origin' and zero localStorage writes
    store.set("agentlb-dashboard-key", "reseeded-legacy");
    elements.goKey.click();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(fetchLog.length, 1);
    assert.equal(fetchLog[0].url, "/agent-lb/api/auth/login");
    assert.equal(fetchLog[0].init.method, "POST");
    assert.equal(fetchLog[0].init.credentials, "same-origin");
    assert.deepEqual(JSON.parse(fetchLog[0].init.body), {
      key: "master-admin-secret",
    });
    assert.equal(setCalls.length, 0, "goKey must never write to localStorage");
    assert.equal(store.has("agentlb-dashboard-key"), false);
    assert.equal(elements.key.value, "", "clears API key input after login");
    assert.equal(ctx.started, 1);

    // 3. Explicit on-demand reveal of __primary__ populates volatile primaryAdminKey without touching localStorage
    ctx.primaryKeyMasked = "mast...cret";
    const revealed = await ctx.revealPrimaryAdminKey();
    assert.equal(revealed, "revealed-master-secret");
    assert.equal(ctx.primaryAdminKey, "revealed-master-secret");
    assert.equal(fetchLog[1].url, "/agent-lb/api/keys/reveal");
    assert.equal(fetchLog[1].init.credentials, "same-origin");
    assert.equal("x-api-key" in (fetchLog[1].init.headers || {}), false);
    assert.deepEqual(JSON.parse(fetchLog[1].init.body), { name: "__primary__" });
    assert.equal(setCalls.length, 0);

    // 4. Logout wipes all volatile key state, increments pollGeneration, purges legacy localStorage, and posts with credentials: 'same-origin'
    ctx.cachedClientKeys.station1 = "station-secret";
    ctx.revealedKeys.__primary__ = true;
    ctx.currentQuickKey = "revealed-master-secret";
    ctx.modalStationKey = "revealed-master-secret";
    store.set("agent_lb_api_key", "legacy-again");

    elements.btnLogout.click();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(ctx.pollGeneration, 1);
    assert.equal(ctx.primaryAdminKey, "");
    assert.equal(ctx.primaryKeyMasked, "");
    assert.equal(ctx.currentQuickKey, "");
    assert.equal(ctx.modalStationKey, "");
    assert.deepEqual(Object.keys(ctx.cachedClientKeys), []);
    assert.deepEqual(Object.keys(ctx.revealedKeys), []);
    assert.equal(store.has("agent_lb_api_key"), false);
    const logoutCall = fetchLog.find((c) => c.url === "/agent-lb/api/auth/logout");
    assert.ok(logoutCall);
    assert.equal(logoutCall.init.method, "POST");
    assert.equal(logoutCall.init.credentials, "same-origin");
  });
});
