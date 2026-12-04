import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { renderDashboardHtml } from "../src/dashboard.js";

const ROOT = new URL("..", import.meta.url).pathname;

function makeDomNode(tag = "div", className = "", textContent = "") {
  const listeners = Object.create(null);
  const attrs = Object.create(null);
  const node = {
    tag,
    className,
    _text: textContent == null ? "" : String(textContent),
    children: [],
    dataset: {},
    style: {},
    open: false,
    disabled: false,
    value: "",
    focus() {},
    get textContent() {
      return this._text;
    },
    set textContent(v) {
      this._text = v == null ? "" : String(v);
      this.children = [];
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    addEventListener(evt, fn) {
      if (!listeners[evt]) listeners[evt] = [];
      listeners[evt].push(fn);
    },
    dispatch(evt, eventObj = { stopPropagation() {} }) {
      for (const fn of listeners[evt] || []) fn(eventObj);
    },
    querySelector(sel) {
      return this.children.find((c) => c.tag === sel || c.className === sel) || null;
    },
  };
  return node;
}

function createAgyPollingContext(overrides = {}) {
  const html = renderDashboardHtml();
  const start = html.indexOf("  var AGY_POLL_MS = 15000;");
  const end = html.indexOf("  function agyAction(", start);
  assert.ok(start > 0 && end > start, "found AGY polling lifecycle block");

  const keybox = makeDomNode("div");
  keybox.style.display = "none";
  const listAgy = makeDomNode("div");
  listAgy.textContent = "initial-agy-dom";

  let nextIntervalId = 1;
  const intervals = new Map();
  const timeouts = new Map();
  let nextTimeoutId = 1;
  const calls = {
    fetches: [],
    renders: 0,
    clearVolatileSecrets: 0,
    showKeybox: 0,
    agyStopTimer: 0,
    routesRefreshed: 0,
    detailsRefreshed: 0,
  };

  const ctx = {
    dashboardAuthed: false,
    pollGeneration: 0,
    draggedCard: null,
    lastStatus: { ok: true },
    accountDetails: {
      refresh() {
        calls.detailsRefreshed++;
      },
    },
    agyLogin: { loginId: "l1" },
    agyData: { accounts: [{ id: "pre" }], models: ["m1"], events: [], queue: [] },
    agyCheckPending: { id: "pre" },
    agyCheckFeedback: { pre: { kind: "ok", text: "old" } },
    agyHistoryBatches: [{ startedAt: 1, status: "ok" }],
    agyTests: { pre: { ok: true } },
    agyStopTimer() {
      calls.agyStopTimer++;
    },
    clearVolatileSecrets() {
      calls.clearVolatileSecrets++;
      ctx.dashboardAuthed = false;
      ctx.pollGeneration++;
    },
    showKeybox() {
      calls.showKeybox++;
      ctx.dashboardAuthed = false;
    },
    renderAgyAccounts() {
      calls.renders++;
    },
    renderRoutes() {
      calls.routesRefreshed++;
    },
    document: {
      getElementById(id) {
        if (id === "keybox") return keybox;
        if (id === "listAgy") return listAgy;
        return null;
      },
    },
    AbortController,
    Promise,
    setInterval(fn, ms) {
      const id = nextIntervalId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    setTimeout(fn, ms) {
      const id = nextTimeoutId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    fetch(url, init) {
      calls.fetches.push({ url, init });
      return Promise.resolve({
        status: 200,
        ok: true,
        json: async () => ({ ok: true, accounts: [{ id: "a1" }], models: ["gemini-3.8-flash"] }),
      });
    },
    ...overrides,
  };

  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end), ctx);
  return { ctx, calls, intervals, timeouts, keybox, listAgy };
}

test("DASH-01/02 static invariants: no unconditional startup AGY polling, zero innerHTML in 04-agy.js, and pure-CSS feedback styles", () => {
  const html = renderDashboardHtml();
  const scriptStart = html.indexOf("<script>") + 8;
  const scriptEnd = html.indexOf("</script>");
  const script = html.slice(scriptStart, scriptEnd);

  assert.equal(
    script.includes("setInterval(loadAgyAccounts, 15000)"),
    false,
    "unconditional setInterval(loadAgyAccounts, 15000) must be removed",
  );
  const agySource = fs.readFileSync(path.join(ROOT, "src/dashboard/client/04-agy.js"), "utf8");
  assert.equal(agySource.includes("innerHTML"), false, "04-agy.js must never use innerHTML");
  assert.equal(agySource.includes("eslint-disable"), false, "04-agy.js must never use eslint-disable");
  assert.equal(
    /^\s*loadAgyAccounts\(\);\s*$/m.test(agySource.slice(agySource.indexOf("function agyCloseLogin"))),
    false,
    "04-agy.js must not invoke loadAgyAccounts() unconditionally at startup",
  );

  const css = fs.readFileSync(path.join(ROOT, "src/dashboard/styles.css"), "utf8");
  assert.ok(css.includes(".agy-checking"), "styles.css defines .agy-checking");
  assert.ok(css.includes(".agy-check-feedback"), "styles.css defines .agy-check-feedback");

  const authSource = fs.readFileSync(path.join(ROOT, "src/dashboard/client/03-auth-and-actions.js"), "utf8");
  assert.ok(authSource.includes("data-reveal-primary"), "renderClientKeys tags btnPToggle with data-reveal-primary");
});

test("DASH-01: logged-out tabs and visible #keybox never poll /agent-lb/api/agy/accounts", async () => {
  const { ctx, calls, intervals, keybox } = createAgyPollingContext();

  // Logged out -> zero fetches, zero timers
  assert.equal(await ctx.loadAgyAccounts(), null);
  ctx.startAgyPolling();
  assert.equal(calls.fetches.length, 0);
  assert.equal(intervals.size, 0);

  // Authenticated, but #keybox still visible -> zero fetches, zero timers
  ctx.dashboardAuthed = true;
  keybox.style.display = "block";
  assert.equal(await ctx.loadAgyAccounts(), null);
  ctx.startAgyPolling();
  assert.equal(calls.fetches.length, 0);
  assert.equal(intervals.size, 0);

  // Authenticated & #keybox hidden -> idempotent start creates strictly 1 timer and fetches once
  keybox.style.display = "none";
  ctx.startAgyPolling();
  ctx.startAgyPolling();
  await new Promise((r) => setImmediate(r));
  assert.equal(intervals.size, 1);
  assert.equal(calls.fetches.length, 1);
  assert.equal(calls.fetches[0].url, "/agent-lb/api/agy/accounts");
  assert.equal(calls.fetches[0].init.credentials, "same-origin");
  assert.equal(calls.renders, 1);
});

test("DASH-01: loadAgyAccounts coalesces overlapping calls, aborts on stopAgyPolling(true), and discards stale generations", async () => {
  let resolveFetch;
  const { ctx, calls, intervals, listAgy } = createAgyPollingContext({
    dashboardAuthed: true,
    fetch(url, init) {
      calls.fetches.push({ url, init });
      return new Promise((r) => {
        resolveFetch = r;
      });
    },
  });

  ctx.startAgyPolling();
  assert.equal(intervals.size, 1);
  // Second overlapping call coalesces into the single in-flight request
  const coalesced = ctx.loadAgyAccounts();
  assert.equal(await coalesced, null);
  assert.equal(calls.fetches.length, 1);

  const signal = calls.fetches[0].init.signal;
  assert.ok(signal && signal.aborted === false, "fetch carries active AbortSignal");

  // Logout/stop aborts in-flight fetch, clears timer, resets state and wipes #listAgy
  ctx.pollGeneration++;
  ctx.dashboardAuthed = false;
  ctx.stopAgyPolling(true);
  assert.equal(signal.aborted, true, "stopAgyPolling(true) aborts in-flight AGY fetch");
  assert.equal(intervals.size, 0, "stopAgyPolling(true) clears interval");
  assert.equal(listAgy.textContent, "", "stopAgyPolling(true) wipes #listAgy DOM");
  assert.deepEqual(Array.from(ctx.agyData.accounts), []);
  assert.deepEqual(Object.keys(ctx.agyCheckFeedback), []);
  assert.equal(ctx.agyHistoryBatches, null);
  assert.equal(calls.agyStopTimer, 1);

  // Stale response arriving later must be silently discarded
  resolveFetch({
    status: 200,
    ok: true,
    json: async () => ({ ok: true, accounts: [{ id: "leaked" }] }),
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(Array.from(ctx.agyData.accounts), [], "stale payload must not mutate agyData");
  assert.equal(calls.renders, 0, "stale payload must not re-render AGY DOM");
});

test("DASH-01: HTTP 401 and 403 from /agent-lb/api/agy/accounts tear down polling and return to keybox", async () => {
  for (const status of [401, 403]) {
    const { ctx, calls, intervals, listAgy } = createAgyPollingContext({
      dashboardAuthed: true,
      fetch(url, init) {
        calls.fetches.push({ url, init });
        return Promise.resolve({
          status,
          ok: false,
          json: async () => ({ ok: false, error: "unauthorized" }),
        });
      },
    });

    ctx.startAgyPolling();
    assert.equal(intervals.size, 1);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.equal(calls.clearVolatileSecrets, 1, `HTTP ${status} clears volatile secrets`);
    assert.equal(calls.showKeybox, 1, `HTTP ${status} shows keybox`);
    assert.equal(intervals.size, 0, `HTTP ${status} stops AGY polling timer`);
    assert.equal(listAgy.textContent, "", `HTTP ${status} wipes #listAgy`);
    assert.equal(ctx.agyPollPending, false);
  }
});

test("DASH-01: poll() starts AGY polling only on authenticated 200, and clearVolatileSecrets() wipes all secret DOM nodes + aborts pollAbort", async () => {
  const html = renderDashboardHtml();
  const helpersStart = html.indexOf("  var revealedKeys = Object.create(null);");
  const helpersEnd = html.indexOf("  function copyToClipboard(", helpersStart);
  const keyboxStart = html.indexOf("  function keyboxErrorText(");
  const pollEnd = html.indexOf("  function start() {", keyboxStart);
  assert.ok(helpersStart > 0 && helpersEnd > helpersStart);
  assert.ok(keyboxStart > 0 && pollEnd > keyboxStart);

  const secretIds = [
    "createdClientKey",
    "quickCmdText",
    "clientKeysTable",
    "cmdShellEnv",
    "cmdVSCode",
    "cmdSetupBash",
    "cmdSetupPowershell",
    "cmdSetupNode",
  ];
  const elements = Object.fromEntries(
    [...secretIds, "keybox", "app", "err", "keyboxErr", "keyboxInfo", "key"].map((id) => [
      id,
      makeDomNode("div", "", secretIds.includes(id) ? `secret-in-${id}` : ""),
    ]),
  );

  let startAgyCalls = 0;
  let stopAgyCalls = 0;
  let clearedTimer = null;
  let resolveStatus;
  let statusSignal = null;
  let fetchMode = "200";

  const ctx = {
    KEY: "agentlb-dashboard-key",
    currentLang: "en",
    currentQuickKey: "quick-secret",
    timer: 99,
    accountDetails: { close() {} },
    localStorage: { removeItem() {} },
    document: { getElementById: (id) => elements[id] || null },
    updateI18nDOM() {},
    render() {},
    renderClientKeys() {},
    updateQuickCmd() {},
    note() {},
    startAgyPolling() {
      startAgyCalls++;
    },
    stopAgyPolling(clearState) {
      if (clearState) stopAgyCalls++;
    },
    AbortController,
    Promise,
    setTimeout() {
      return 1;
    },
    clearTimeout() {},
    clearInterval(id) {
      clearedTimer = id;
    },
    fetch(url, init) {
      if (url.startsWith("/agent-lb/status")) {
        statusSignal = init.signal;
        if (fetchMode === "pending") {
          return new Promise((r) => {
            resolveStatus = r;
          });
        }
        if (fetchMode === "401") {
          return Promise.resolve({ status: 401, ok: false, json: async () => ({}) });
        }
        return Promise.resolve({ status: 200, ok: true, json: async () => ({ clients: [] }) });
      }
      return Promise.resolve({ status: 200, ok: true, json: async () => ({ keys: [] }) });
    },
  };

  vm.createContext(ctx);
  vm.runInContext([html.slice(helpersStart, helpersEnd), html.slice(keyboxStart, pollEnd)].join("\n"), ctx);

  // 1. 401 does NOT start AGY polling and tears down state
  fetchMode = "401";
  await ctx.poll();
  assert.equal(startAgyCalls, 0);
  assert.ok(stopAgyCalls >= 1);
  assert.equal(ctx.dashboardAuthed, false);

  // 2. Authenticated 200 sets dashboardAuthed = true and calls startAgyPolling()
  fetchMode = "200";
  await ctx.poll();
  assert.equal(ctx.dashboardAuthed, true);
  assert.equal(startAgyCalls, 1);

  // 3. Seed secret DOM nodes, launch an in-flight poll(), then clearVolatileSecrets()
  for (const id of secretIds) elements[id].textContent = `secret-in-${id}`;
  fetchMode = "pending";
  const pendingPoll = ctx.poll();
  assert.equal(statusSignal.aborted, false);

  const stopsBefore = stopAgyCalls;
  ctx.clearVolatileSecrets();

  assert.equal(ctx.dashboardAuthed, false);
  assert.equal(statusSignal.aborted, true, "clearVolatileSecrets aborts in-flight pollAbort");
  assert.equal(stopAgyCalls, stopsBefore + 1, "clearVolatileSecrets calls stopAgyPolling(true)");
  for (const id of secretIds) {
    assert.equal(elements[id].textContent, "", `clearVolatileSecrets wipes #${id}`);
  }

  resolveStatus({ status: 200, ok: true, json: async () => ({}) });
  await pendingPoll;
  assert.equal(startAgyCalls, 1, "aborted/stale poll never restarts AGY polling");

  // 4. showKeybox clears timer and stops AGY polling
  ctx.timer = 77;
  ctx.showKeybox();
  assert.equal(clearedTimer, 77);
  assert.equal(ctx.timer, null);
});

test("DASH-09: poll() uses ?compact=1 with If-None-Match/304 fast path, fires lifecycle hooks, and clearVolatileSecrets() resets ETag", async () => {
  const html = renderDashboardHtml();
  const helpersStart = html.indexOf("  var revealedKeys = Object.create(null);");
  const helpersEnd = html.indexOf("  function copyToClipboard(", helpersStart);
  const keyboxStart = html.indexOf("  function keyboxErrorText(");
  const pollEnd = html.indexOf("  function start() {", keyboxStart);
  assert.ok(helpersStart > 0 && helpersEnd > helpersStart);
  assert.ok(keyboxStart > 0 && pollEnd > keyboxStart);

  const elements = Object.fromEntries(
    ["keybox", "app", "err", "keyboxErr", "keyboxInfo", "key", "foot"].map((id) => [
      id,
      makeDomNode("div"),
    ]),
  );

  const statusRequests = [];
  let renderCount = 0;
  let statusMode = "200";
  let jsonCalledOn304 = false;
  let authedHooks = 0;
  let logoutHooks = 0;

  const ctx = {
    KEY: "agentlb-dashboard-key",
    POLL_MS: 5000,
    currentLang: "en",
    currentQuickKey: "",
    timer: null,
    accountDetails: { close() {} },
    localStorage: { removeItem() {} },
    document: { getElementById: (id) => elements[id] || null },
    t: (k, params) => `${k}:${params ? params.sec : ""}`,
    updateI18nDOM() {},
    render() {
      renderCount++;
    },
    renderClientKeys() {},
    updateQuickCmd() {},
    note() {},
    startAgyPolling() {},
    stopAgyPolling() {},
    AbortController,
    Promise,
    setTimeout: () => 1,
    clearTimeout() {},
    clearInterval() {},
    fetch(url, init) {
      if (url.startsWith("/agent-lb/status")) {
        statusRequests.push({ url, headers: init && init.headers ? { ...init.headers } : null });
        if (statusMode === "304") {
          return Promise.resolve({
            status: 304,
            ok: false,
            json: async () => {
              jsonCalledOn304 = true;
              return {};
            },
          });
        }
        return Promise.resolve({
          status: 200,
          ok: true,
          headers: { get: (h) => (h.toLowerCase() === "etag" ? 'W/"ep1-2-1:0:1:0:100:0"' : null) },
          json: async () => ({ statusEpoch: "ep1", clients: [] }),
        });
      }
      return Promise.resolve({ status: 200, ok: true, json: async () => ({ keys: [] }) });
    },
  };

  vm.createContext(ctx);
  vm.runInContext([html.slice(helpersStart, helpersEnd), html.slice(keyboxStart, pollEnd)].join("\n"), ctx);

  ctx.registerDashboardHook("authed", () => {
    authedHooks++;
  });
  ctx.registerDashboardHook("logout", () => {
    logoutHooks++;
  });

  // 1. First poll requests ?compact=1 without If-None-Match, captures ETag & statusEpoch, and emits authed hook once
  await ctx.poll();
  assert.equal(statusRequests.length, 1);
  assert.equal(statusRequests[0].url, "/agent-lb/status?compact=1");
  assert.equal(statusRequests[0].headers, null);
  assert.equal(ctx.lastStatusEtag, 'W/"ep1-2-1:0:1:0:100:0"');
  assert.equal(ctx.lastStatusEpoch, "ep1");
  assert.equal(renderCount, 1);
  assert.equal(authedHooks, 1);

  // 2. Second poll sends If-None-Match and handles 304 without parsing JSON or calling render()
  statusMode = "304";
  await ctx.poll();
  assert.equal(statusRequests.length, 2);
  assert.deepEqual(statusRequests[1].headers, { "If-None-Match": 'W/"ep1-2-1:0:1:0:100:0"' });
  assert.equal(jsonCalledOn304, false);
  assert.equal(renderCount, 1);
  assert.match(elements.foot.textContent, /^summaryRefreshes:5/);

  // 3. forceRefresh=true omits If-None-Match even when ETag is cached
  statusMode = "200";
  await ctx.poll(true);
  assert.equal(statusRequests[2].headers, null);
  assert.equal(renderCount, 2);
  assert.equal(authedHooks, 1, "authed hook only fires on false -> true transition");

  // 4. clearVolatileSecrets resets lastStatusEtag & lastStatusEpoch and fires logout hook
  ctx.clearVolatileSecrets();
  assert.equal(ctx.lastStatusEtag, null);
  assert.equal(ctx.lastStatusEpoch, null);
  assert.equal(logoutHooks, 1);
});

test("DASH-02: apiCall preserves HTTP >= 400 status on JSON and non-JSON payloads without breaking status: 200 mocks", async () => {
  const html = renderDashboardHtml();
  const start = html.indexOf("  function apiCall(");
  const end = html.indexOf("  function copyToClipboard(", start);
  assert.ok(start > 0 && end > start);

  let nextResponse;
  const ctx = {
    pollGeneration: 0,
    currentLang: "en",
    fetch: async () => nextResponse,
    showKeybox() {},
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end), ctx);

  // 409 Conflict JSON without status field gets status: 409
  nextResponse = { status: 409, json: async () => ({ ok: false, error: "AGY check already running" }) };
  assert.deepEqual(await ctx.apiCall("/agent-lb/api/agy/accounts/check", "POST", {}), {
    ok: false,
    error: "AGY check already running",
    status: 409,
  });

  // 500 non-JSON fallback includes status: 500
  nextResponse = { status: 500, json: async () => { throw new Error("bad json"); } };
  assert.deepEqual({ ...(await ctx.apiCall("/agent-lb/api/agy/accounts/check", "POST", {})) }, {
    ok: false,
    status: 500,
    error: "status 500",
  });

  // 200 mock without res.ok resolves unchanged
  nextResponse = { status: 200, json: async () => ({ ok: true, key: "secret" }) };
  const okRes = await ctx.apiCall("/agent-lb/api/keys/reveal", "POST", { name: "w" });
  assert.deepEqual(okRes, { ok: true, key: "secret" });
  assert.equal("status" in okRes, false);
});

test("DASH-02: manual AGY check suppresses duplicate clicks, persists 409/error/network/ok feedback via textContent, and preserves Historia sprawdzeń + card details across refreshes", async () => {
  const html = renderDashboardHtml();
  const checkSlice = html.slice(html.indexOf("  function agyCheckAccounts("), html.indexOf("  function agyReorder("));
  const uiSlice = html.slice(html.indexOf("  function agyAccountStatus("), html.indexOf("  // Mirrors AgyAccounts.pick()"));
  assert.ok(checkSlice.length > 0 && uiSlice.length > 0);

  const listAgy = makeDomNode("div");
  const countAgy = makeDomNode("span");
  const apiRequests = [];
  const notices = [];
  let apiHandler = async () => ({ ok: true, checked: 1, failed: 0 });
  let refreshes = 0;

  const ctx = {
    currentLang: "pl",
    Date,
    Promise,
    document: {
      getElementById(id) {
        if (id === "listAgy") return listAgy;
        if (id === "countAgy") return countAgy;
        return null;
      },
      createElement(tag) {
        return makeDomNode(tag);
      },
    },
    el: makeDomNode,
    t: (k) => k,
    agyT: (pl, en) => (ctx.currentLang === "pl" ? pl : en),
    agyData: { accounts: [{ id: "acc-1", email: "one@example.com", enabled: true }], events: [], queue: [] },
    agyTests: {},
    agyCheckPending: null,
    agyCheckExpanded: {},
    agyCheckFeedback: Object.create(null),
    agyHistoryBatches: null,
    agyRenaming: null,
    agyNextAccount: () => "acc-1",
    agyDiagnosticRestricted: () => false,
    agyUsageBlock: () => makeDomNode("div", "agy-usage"),
    agyQuotaRow: () => makeDomNode("div", "agy-quota-item"),
    agyAction: () => Promise.resolve(),
    agyTestAccount: () => {},
    agyRenameAccount: () => {},
    agyReorder: () => {},
    attachCardDragListeners: () => {},
    attachListDropTarget: () => {},
    bindAccountDetailsCard: () => {},
    accountDetails: { open() {} },
    fmtNum: String,
    fmtAgo: () => "1m",
    note: (kind, msg) => notices.push({ kind, msg }),
    agyIconButton(label, title, onClick) {
      const b = makeDomNode("button", "btn-icon", label);
      b.title = title;
      b.addEventListener("click", () => onClick(b));
      return b;
    },
    apiCall(url, method, body) {
      apiRequests.push({ url, method, body });
      return apiHandler(url, method, body);
    },
    loadAgyAccounts: async () => {
      refreshes++;
      return null;
    },
  };

  vm.createContext(ctx);
  vm.runInContext([checkSlice, uiSlice].join("\n"), ctx);

  // 1. Idle render has exactly 3 children in #listAgy (poolCheck, history, card)
  ctx.renderAgyAccounts(ctx.agyData.accounts);
  assert.equal(listAgy.children.length, 3, "idle render preserves box.children.length === 3");
  const idlePoolBtn = listAgy.children[0];
  assert.equal(idlePoolBtn.getAttribute("aria-busy"), "false");
  assert.equal(idlePoolBtn.getAttribute("data-agy-check-pool"), "true");

  // 2. Rapid double-click sends strictly 1 POST, exposes aria-busy="true", and handles HTTP 409 without busy flag
  let resolveCheck;
  apiHandler = () => new Promise((r) => { resolveCheck = r; });
  const firstRun = ctx.agyCheckAccounts({ id: "acc-1" });
  const duplicateRun = ctx.agyCheckAccounts({ id: "acc-1" });
  await duplicateRun;
  assert.equal(apiRequests.length, 1, "rapid duplicate click sends strictly 1 POST");
  assert.equal(apiRequests[0].url, "/agent-lb/api/agy/accounts/check");

  // While pending, card displays accessible busy banner and aria-busy="true"
  const pendingCard = listAgy.children.find((c) => c.className.includes("agy-card"));
  const checkingBanner = pendingCard.children.find((n) => n.className.includes("agy-checking"));
  assert.ok(checkingBanner, "renders .agy-checking banner while pending");
  assert.equal(checkingBanner.textContent, "Sprawdzanie dostępu, planu i limitów…");
  assert.equal(checkingBanner.getAttribute("role"), "status");
  assert.equal(checkingBanner.getAttribute("aria-live"), "polite");
  const pendingCheckBtn = pendingCard.children
    .find((n) => n.className === "card-header")
    .children[1].children.find((n) => n.getAttribute("data-agy-check-account") === "acc-1");
  assert.equal(pendingCheckBtn.getAttribute("aria-busy"), "true");
  assert.equal(pendingCheckBtn.disabled, true);
  assert.equal(listAgy.children[0].getAttribute("aria-busy"), "true");

  // Resolve with HTTP 409 Conflict (status: 409, no busy flag)
  resolveCheck({ ok: false, status: 409, error: "AGY check already running" });
  await firstRun;
  assert.equal(ctx.agyCheckPending, null);
  assert.equal(ctx.agyCheckFeedback["acc-1"].kind, "busy");
  assert.equal(ctx.agyCheckFeedback["acc-1"].status, 409);

  const after409Card = listAgy.children.find((c) => c.className.includes("agy-card"));
  assert.equal(after409Card.children[0].className, "card-header", "card.children[0] remains .card-header");
  const alert409 = after409Card.children.find((n) => n.getAttribute("data-agy-check-feedback-for") === "acc-1");
  assert.ok(alert409, "renders persistent per-account feedback element");
  assert.equal(alert409.getAttribute("role"), "alert");
  assert.match(alert409.textContent, /Inne sprawdzenie już trwa/);

  // 3. Upstream 500 error & network failure persist role="alert" feedback; ok persists role="status"
  apiHandler = async () => ({ ok: false, status: 500, error: "<img src=x> boom" });
  await ctx.agyCheckAccounts({ id: "acc-1" });
  assert.equal(ctx.agyCheckFeedback["acc-1"].kind, "error");
  const alert500 = listAgy.children
    .find((c) => c.className.includes("agy-card"))
    .children.find((n) => n.getAttribute("data-agy-check-feedback-for") === "acc-1");
  assert.equal(alert500.getAttribute("role"), "alert");
  assert.equal(alert500.textContent, "<img src=x> boom");
  assert.equal(alert500.children.length, 0, "feedback text rendered strictly via textContent");

  apiHandler = async () => { throw new Error("offline"); };
  await ctx.agyCheckAccounts(null);
  assert.equal(ctx.agyCheckFeedback.__pool__.kind, "error");
  const poolAlert = listAgy.children.find((n) => n.getAttribute("data-agy-check-feedback-for") === "__pool__");
  assert.ok(poolAlert, "renders pool-level error feedback");
  assert.equal(poolAlert.getAttribute("role"), "alert");

  apiHandler = async () => ({ ok: true, checked: 1, failed: 0 });
  await ctx.agyCheckAccounts({ id: "acc-1" });
  assert.equal(ctx.agyCheckFeedback["acc-1"].kind, "ok");
  const statusOk = listAgy.children
    .find((c) => c.className.includes("agy-card"))
    .children.find((n) => n.getAttribute("data-agy-check-feedback-for") === "acc-1");
  assert.equal(statusOk.getAttribute("role"), "status");
  assert.ok(refreshes >= 4);

  // 4. Historia sprawdzeń <details> open state and cached batches survive periodic re-renders
  apiHandler = async (url) => {
    if (url === "/agent-lb/api/agy/history") {
      return { ok: true, batches: [{ startedAt: Date.now(), status: "completed", checked: 1, failed: 0 }] };
    }
    return { ok: true };
  };
  const historyDetails = listAgy.children.find((n) => n.tag === "details");
  assert.ok(historyDetails, "renders Historia sprawdzeń <details>");
  historyDetails.open = true;
  historyDetails.dispatch("toggle");
  await new Promise((r) => setImmediate(r));
  assert.equal(ctx.agyDetailExpanded.__history__, true);
  assert.equal(ctx.agyHistoryBatches.length, 1);

  // Periodic refresh re-creates DOM: history stays open with cached batch already rendered
  ctx.renderAgyAccounts(ctx.agyData.accounts);
  const refreshedHistory = listAgy.children.find((n) => n.tag === "details");
  assert.equal(refreshedHistory.open, true, "Historia sprawdzeń remains open after refresh");
  const entriesDiv = refreshedHistory.children.find((n) => n.tag === "div");
  assert.ok(entriesDiv && entriesDiv.children.length === 1, "cached history entries survive refresh");

  // 5. Card <details class="agy-details"> remains open across refreshes when diagnostics exist
  ctx.agyData.accounts[0].diagnostics = { status: "available", checkedAt: Date.now(), telemetry: {} };
  ctx.agyCheckExpanded["acc-1"] = true;
  ctx.renderAgyAccounts(ctx.agyData.accounts);
  const cardWithDetails = listAgy.children.find((c) => c.className.includes("agy-card"));
  const cardDetails = cardWithDetails.children.find((n) => n.className === "agy-details");
  assert.ok(cardDetails && cardDetails.open === true, "card agy-details stays open across refresh");
});
