import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { sanitizeStatusForViewer } from "../src/viewer-sanitizer.js";
import { renderDashboardHtml } from "../src/dashboard.js";

const ROOT = path.resolve(import.meta.dirname, "..");

function createRichDom() {
  const byId = new Map();
  const doc = {
    activeElement: null,
    documentElement: { lang: "pl", setAttribute() {}, dataset: {} },
    body: null,
    createElement(tag) {
      return makeNode(tag);
    },
    createElementNS(_ns, tag) {
      return makeNode(tag);
    },
    createTextNode(text) {
      return {
        nodeType: 3,
        nodeValue: String(text ?? ""),
        textContent: String(text ?? ""),
        parentNode: null,
      };
    },
    getElementById(id) {
      return byId.get(id) || null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {},
  };

  function makeNode(tag = "div", id = null) {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      style: {},
      dataset: {},
      children: [],
      parentNode: null,
      open: false,
      disabled: false,
      checked: false,
      value: "",
      title: "",
      type: "",
      href: "",
      target: "",
      rel: "",
      draggable: false,
      _text: "",
      focusCalls: [],
      classList: {
        add(...cs) {
          for (const c of cs) if (c) classes.add(c);
          node.className = Array.from(classes).join(" ");
        },
        remove(...cs) {
          for (const c of cs) classes.delete(c);
          node.className = Array.from(classes).join(" ");
        },
        contains(c) {
          return classes.has(c);
        },
        toggle(c, force) {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c);
          else classes.delete(c);
          node.className = Array.from(classes).join(" ");
          return on;
        },
      },
      appendChild(child) {
        if (child) {
          child.parentNode = node;
          node.children.push(child);
        }
        return child;
      },
      removeChild(child) {
        const idx = node.children.indexOf(child);
        if (idx >= 0) {
          node.children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      setAttribute(k, v) {
        const sv = String(v);
        attrs.set(k, sv);
        if (k === "id") byId.set(sv, node);
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      click() {
        for (const fn of listeners.get("click") || []) fn({ stopPropagation() {}, preventDefault() {} });
      },
      contains(target) {
        if (!target) return false;
        let cur = target;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parentNode || null;
        }
        return false;
      },
      focus(opts) {
        node.focusCalls.push(opts || null);
        doc.activeElement = node;
      },
      querySelector(sel) {
        return node.querySelectorAll(sel)[0] || null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (cur) => {
          for (const ch of cur.children || []) {
            if (matchesSimpleSelector(ch, sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      get firstChild() {
        return node.children[0] || null;
      },
      get textContent() {
        if (!node.children.length) return node._text;
        return node.children.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
      },
      set textContent(val) {
        for (const c of node.children) c.parentNode = null;
        node.children = [];
        node._text = String(val ?? "");
      },
    };
    if (id) node.setAttribute("id", id);
    return node;
  }

  function matchesSimpleSelector(el, sel) {
    if (!el || el.nodeType === 3) return false;
    if (sel === "details[data-details-id]") {
      return el.tagName === "DETAILS" && el.getAttribute("data-details-id") != null;
    }
    if (sel === "[data-focus-id]") {
      return el.getAttribute("data-focus-id") != null;
    }
    if (sel === ".btn-label") {
      return el.classList.contains("btn-label") || String(el.className).split(/\s+/).includes("btn-label");
    }
    if (sel === "svg.ico use") {
      return el.tagName === "USE";
    }
    if (sel === "div") {
      return el.tagName === "DIV";
    }
    return false;
  }

  function register(id, tag = "div") {
    const n = makeNode(tag, id);
    return n;
  }

  doc.body = makeNode("body");
  return { doc, byId, makeNode, register };
}

function loadAccountsUiSandbox(customDom = null) {
  const { doc, byId, register } = customDom || createRichDom();
  for (const id of [
    "summary", "accounts", "foot",
    "listClaude", "listCodex", "listGrok", "countClaude", "countCodex", "countGrok",
    "tabBadgeAccounts", "fleetPolicyPanel", "fleetPolicySummaryPills",
    "selDistributeSessions", "chkExpiryRouting", "chkCrossProviderFallback",
    "chkAutoHealthCheck", "autoHealthBadge", "autoRecoverySummary",
    "autoRecoveryHistoryDetails", "autoRecoveryHistoryList",
    "btnDrainToggle", "drainStatusBadge",
    "routesWrap", "routesSummaryChips", "routes", "problems",
    "clientsWrap", "clients", "sessionsWrap", "dimensionsWrap",
  ]) {
    if (!byId.has(id)) register(id);
  }

  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const accountsSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/02-accounts-ui.js"), "utf8");

  const windowObj = {};
  const sandbox = {
    URL,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Set,
    Map,
    isFinite,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => "pl", setItem() {} },
    document: doc,
    window: windowObj,
    POLL_MS: 5000,
    UNAVAILABLE_TEXT: {},
    accountDetails: { open() {}, refresh() {} },
    accountTokens: () => 0,
    agyData: { accounts: [], models: [], events: [] },
    agyNextId: null,
    agyReorder() {},
    agyRouteRow: () => null,
    apiCall: async () => ({}),
    bindAccountDetailsCard() {},
    copyToClipboard() {},
    dashboardRole: "admin",
    doConsumeResetCredit() {},
    doExportAccount() {},
    doProbeAccountQuota() {},
    doRemoveAccount() {},
    doToggleDisabled() {},
    emitDashboardHook() {},
    filterSessionRows: () => [],
    isQuickAccountTestRunning: () => false,
    lastStatus: null,
    openAccountUsageModal() {},
    poll() {},
    problems: () => [],
    renderClientKeys() {},
    routeRetryPending: {},
    routeRows: () => [],
    runQuickAccountTest() {},
    scopedWeeklyRows: () => [],
    sessionFilters: {},
    sessionRows: () => [],
    sortRows: (r) => r,
    sortState: {},
    startReLogin() {},
    uniqSorted: (a) => a,
    updateTestModelsAndAccounts() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(i18nSrc, sandbox);
  vm.runInContext(accountsSrc, sandbox);
  return { sandbox, doc, byId, windowObj };
}

test("Test 1 (ACC-35-03): viewer-sanitizer labels Grok accounts Grok #N and maps currentByProvider.grok conditionally", () => {
  const withGrok = sanitizeStatusForViewer({
    currentAccount: "real-grok-1@example.com",
    currentByProvider: {
      anthropic: "real-claude@example.com",
      codex: "real-codex@example.com",
      grok: "real-grok-1@example.com",
    },
    accounts: [
      { name: "real-claude@example.com", provider: "anthropic", priority: 0, email: "secret1@x.com" },
      { name: "real-codex@example.com", provider: "codex", priority: 0, email: "secret2@x.com" },
      { name: "real-grok-2@example.com", provider: "grok", priority: 2, email: "secret4@x.com" },
      { name: "real-grok-1@example.com", provider: "grok", priority: 1, email: "secret3@x.com" },
    ],
  });

  const grokAccts = withGrok.accounts.filter((a) => a.provider === "grok");
  assert.equal(grokAccts.length, 2);
  assert.deepEqual(
    grokAccts.map((a) => ({ id: a.id, name: a.name, email: a.email })),
    [
      { id: "viewer-grok-1", name: "Grok #1", email: null },
      { id: "viewer-grok-2", name: "Grok #2", email: null },
    ],
  );
  assert.deepEqual(withGrok.currentByProvider, {
    anthropic: "Claude #1",
    codex: "Codex #1",
    grok: "Grok #1",
  });
  assert.equal(withGrok.currentAccount, "Grok #1");
  assert.doesNotMatch(JSON.stringify(withGrok), /secret\d@x\.com|real-grok/);

  const withoutGrok = sanitizeStatusForViewer({
    currentByProvider: { anthropic: "c1", codex: "x1" },
    accounts: [
      { name: "c1", provider: "anthropic", priority: 0 },
      { name: "x1", provider: "codex", priority: 0 },
    ],
  });
  assert.deepEqual(withoutGrok.currentByProvider, {
    anthropic: "Claude #1",
    codex: "Codex #1",
  });
  assert.equal("grok" in withoutGrok.currentByProvider, false);
});

test("Test 2 (ACC-35-03): BYOK/API accounts under codex show API key label and never render Reset 5h; OAuth Codex still renders Reset 5h", () => {
  const { sandbox, byId } = loadAccountsUiSandbox();
  for (const apiType of ["apikey", "api-key", "api_key", "api"]) {
    sandbox.render({
      accounts: [
        {
          name: `byok-${apiType}`,
          provider: "codex",
          type: apiType,
          priority: 0,
          quota: { resetCredits: { available: 0 } },
        },
      ],
      currentByProvider: {},
    });
    const text = byId.get("listCodex").textContent;
    assert.match(text, /Klucz API|API key/i, `Expected API key label for type=${apiType}`);
    assert.doesNotMatch(text, /Reset 5h/i, `BYOK type=${apiType} must never render Reset 5h`);
  }

  sandbox.render({
    accounts: [
      {
        name: "byok-upstream",
        provider: "codex",
        type: "oauth",
        upstream: "https://api.example.com",
        priority: 0,
      },
      {
        name: "real-oauth-codex",
        provider: "codex",
        type: "oauth",
        priority: 1,
        quota: { resetCredits: { available: 2 } },
      },
    ],
    currentByProvider: { codex: "real-oauth-codex" },
  });
  const cards = byId.get("listCodex").children;
  assert.equal(cards.length, 2);
  assert.doesNotMatch(cards[0].textContent, /Reset 5h/i);
  assert.match(cards[1].textContent, /Reset 5h/i);
});

test("Test 3 (ACC-35-03): styles.css hides #btnAddGrokCol for operator/viewer, fixes no-agy 1280/1024px specificity, and preserves design tokens", () => {
  const css = fs.readFileSync(path.join(ROOT, "src/dashboard/styles.css"), "utf8");
  assert.match(css, /\.is-operator-mode\s+#btnAddGrokCol[\s\S]*display:\s*none\s*!important/);
  assert.match(css, /\.is-viewer-mode\s+#btnAddGrokCol[\s\S]*display:\s*none\s*!important/);
  assert.match(css, /\.dashboard-grid\.dashboard-grid-no-agy\s*\{\s*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);

  const bp1280Start = css.indexOf("@media (max-width: 1280px)");
  const bp1024Start = css.indexOf("@media (max-width: 1024px)");
  const bp640Start = css.indexOf("@media (max-width: 640px)");
  assert.ok(bp1280Start > 0 && bp1024Start > bp1280Start && bp640Start > bp1024Start);

  const block1280 = css.slice(bp1280Start, bp1024Start);
  const block1024 = css.slice(bp1024Start, bp640Start);
  assert.match(block1280, /\.dashboard-grid\.dashboard-grid-no-agy\s*\{\s*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(block1280, /\.dashboard-grid\.dashboard-grid-no-agy\s+#colGrok\s*\{\s*grid-column:\s*auto;\s*\}/);
  assert.match(block1024, /\.dashboard-grid\.dashboard-grid-no-agy\s+#colGrok\s*\{\s*grid-column:\s*1\s*\/\s*2;\s*\}/);
});

test("Test 4 & Test 5 (ACC-35-03): 5s/15s polling preserves data-focus-id and open <details data-details-id> across all 5 provider lists without stealing outside focus", () => {
  const { sandbox, doc, byId, windowObj } = loadAccountsUiSandbox();
  const agySrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/04-agy.js"), "utf8");
  const museSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/09b-muse.js"), "utf8");

  Object.assign(sandbox, {
    attachCardDragListeners() {},
    attachListDropTarget() {},
    clearVolatileSecrets() {},
    closeModal() {},
    dashboardAuthed: true,
    draggedCard: null,
    fmtAgo: () => "1m",
    fmtClock: () => "12:00",
    fmtIn: () => "1m",
    fmtNum: String,
    getReloginQueueToken: () => null,
    isReloginQueueAdvancing: () => false,
    loadTestModels() {},
    note() {},
    openModal() {},
    pollGeneration: 0,
    registerDashboardHook() {},
    renderActiveProviders() {},
    renderRoutes() {},
    showKeybox() {},
    advanceReloginQueue() {},
    clearReloginQueue() {},
    updateFixAllExpiredButton() {},
    navigator: {},
    prompt: () => null,
    confirm: () => true,
  });

  for (const id of ["museFleetSection", "listMuse", "museVpnPills", "countMuse", "museLoginBanner", "listAgy", "countAgy"]) {
    if (!byId.has(id)) {
      const n = doc.createElement("div");
      n.setAttribute("id", id);
    }
  }

  vm.runInContext(agySrc, sandbox);
  vm.runInContext(museSrc, sandbox);
  assert.ok(windowObj.__agentLbFocusGuard);

  // Claude, Codex, Grok focus survival + outside focus non-stealing
  const statusPayload = {
    accounts: [
      { name: "c1", provider: "anthropic", type: "oauth", priority: 0 },
      { name: "x1", provider: "codex", type: "oauth", priority: 0 },
      { name: "g1", provider: "grok", type: "oauth", priority: 0 },
    ],
    currentByProvider: { anthropic: "c1", codex: "x1", grok: "g1" },
  };
  sandbox.render(statusPayload);
  for (const [listId, focusId] of [
    ["listClaude", "anthropic:c1:test"],
    ["listCodex", "codex:x1:toggle"],
    ["listGrok", "grok:g1:details"],
  ]) {
    const listEl = byId.get(listId);
    const target = listEl.querySelectorAll("[data-focus-id]").find((n) => n.getAttribute("data-focus-id") === focusId);
    assert.ok(target, `Expected ${focusId} in ${listId}`);
    doc.activeElement = target;
    sandbox.render(statusPayload);
    const rebuilt = byId.get(listId).querySelectorAll("[data-focus-id]").find((n) => n.getAttribute("data-focus-id") === focusId);
    assert.ok(rebuilt && rebuilt !== target, `Expected rebuilt node for ${focusId}`);
    assert.equal(doc.activeElement, rebuilt, `Focus must be restored to rebuilt ${focusId}`);
    assert.equal(rebuilt.focusCalls.length, 1, `Expected focus() call on ${focusId}`);
    assert.equal(rebuilt.focusCalls[0]?.preventScroll, true);
  }

  // Outside focus must not be stolen
  const outsideBtn = doc.createElement("button");
  doc.activeElement = outsideBtn;
  sandbox.render(statusPayload);
  assert.equal(doc.activeElement, outsideBtn, "Re-render must not steal focus from outside elements");

  // AGY open <details> restored BEFORE focus inside <details>
  const agyAccounts = [
    {
      id: "agy-1",
      email: "agy1@example.com",
      enabled: true,
      diagnostics: {
        status: "available",
        checkedAt: Date.now(),
        telemetry: {
          quotaSummary: {
            data: [{ id: "m1", displayName: "Model 1", remainingFraction: 0.8 }],
          },
        },
      },
    },
  ];
  sandbox.renderAgyAccounts(agyAccounts);
  const agyList = byId.get("listAgy");
  const agyMore = agyList.querySelectorAll("details[data-details-id]").find((d) => d.getAttribute("data-details-id") === "agy:agy-1:details");
  const agyWin = agyList.querySelectorAll("details[data-details-id]").find((d) => d.getAttribute("data-details-id") === "agy:agy-1:windows");
  const agyWinSummary = agyList.querySelectorAll("[data-focus-id]").find((n) => n.getAttribute("data-focus-id") === "agy:agy-1:summary:windows");
  assert.ok(agyMore && agyWin && agyWinSummary);
  agyMore.open = true;
  agyWin.open = true;
  let detailsOpenWhenFocused = false;
  doc.activeElement = agyWinSummary;

  const origRestore = windowObj.__agentLbFocusGuard.restore;
  windowObj.__agentLbFocusGuard.restore = function (container, snap) {
    origRestore(container, snap);
    if (container === agyList && doc.activeElement) {
      const rebuiltMore = agyList.querySelectorAll("details[data-details-id]").find((d) => d.getAttribute("data-details-id") === "agy:agy-1:details");
      const rebuiltWin = agyList.querySelectorAll("details[data-details-id]").find((d) => d.getAttribute("data-details-id") === "agy:agy-1:windows");
      detailsOpenWhenFocused = Boolean(rebuiltMore && rebuiltMore.open && rebuiltWin && rebuiltWin.open);
    }
  };
  sandbox.renderAgyAccounts(agyAccounts);
  windowObj.__agentLbFocusGuard.restore = origRestore;

  assert.equal(detailsOpenWhenFocused, true, "Open <details> must be restored before/with focus");
  assert.equal(doc.activeElement.getAttribute("data-focus-id"), "agy:agy-1:summary:windows");

  // Muse open <details> + focus survival
  const musePayload = {
    ok: true,
    enabled: true,
    regions: { us: { label: "US", ok: true, country: "US" } },
    accounts: [{ name: "m1", state: "logged_in", hasSession: true }],
  };
  sandbox.apiCall = () => Promise.resolve(musePayload);
  sandbox.loadMuseFleet();
  return Promise.resolve().then(() => {
    const listMuse = byId.get("listMuse");
    const museDetails = listMuse.querySelectorAll("details[data-details-id]").find((d) => d.getAttribute("data-details-id") === "muse:m1:more");
    const museWake = listMuse.querySelectorAll("[data-focus-id]").find((n) => n.getAttribute("data-focus-id") === "muse:m1:wake");
    assert.ok(museDetails && museWake);
    museDetails.open = true;
    doc.activeElement = museWake;
    let museRes = sandbox.loadMuseFleet();
    return Promise.resolve(museRes).then(() => {
      const rebuiltDetails = listMuse.querySelectorAll("details[data-details-id]").find((d) => d.getAttribute("data-details-id") === "muse:m1:more");
      const rebuiltWake = listMuse.querySelectorAll("[data-focus-id]").find((n) => n.getAttribute("data-focus-id") === "muse:m1:wake");
      assert.equal(rebuiltDetails.open, true, "Muse moreDetails must remain open across poll");
      assert.equal(doc.activeElement, rebuiltWake, "Muse focused button inside <details> must keep focus");
    });
  });
});

test("Test 6 (ACC-35-03): stripped vm sandboxes without window/contains/querySelectorAll/setAttribute/focus never throw", () => {
  const html = renderDashboardHtml();
  const bareNode = () => ({
    textContent: "",
    className: "",
    style: {},
    dataset: {},
    children: [],
    classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    appendChild(c) { this.children.push(c); return c; },
    addEventListener() {},
  });

  // 1. 02-accounts-ui.js stripped vm
  const accountsCode = fs.readFileSync(path.join(ROOT, "src/dashboard/client/02-accounts-ui.js"), "utf8");
  const strippedLists = new Map([["listClaude", bareNode()], ["listCodex", bareNode()], ["listGrok", bareNode()]]);
  const ctx02 = {
    URL, Date, Math, Number, String, Boolean, Array, Object, JSON, Set, Map, isFinite, setTimeout, clearTimeout,
    document: {
      createElement: bareNode,
      createTextNode: (t) => ({ nodeValue: String(t ?? ""), textContent: String(t ?? "") }),
      getElementById: (id) => strippedLists.get(id) || bareNode(),
      querySelector: () => null,
    },
    POLL_MS: 5000, UNAVAILABLE_TEXT: {}, accountDetails: { open() {}, refresh() {} }, accountTokens: () => 0,
    agyData: { accounts: [], models: [], events: [] }, agyNextId: null, agyReorder() {}, agyRouteRow: () => null,
    apiCall: async () => ({}), bindAccountDetailsCard() {}, copyToClipboard() {}, currentLang: "pl",
    dashboardRole: "admin", doConsumeResetCredit() {}, doExportAccount() {}, doProbeAccountQuota() {},
    doRemoveAccount() {}, doToggleDisabled() {}, emitDashboardHook() {}, filterSessionRows: () => [],
    isQuickAccountTestRunning: () => false, lastStatus: null, openAccountUsageModal() {}, poll() {},
    problems: () => [], renderClientKeys() {}, routeRetryPending: {}, routeRows: () => [],
    runQuickAccountTest() {}, scopedWeeklyRows: () => [], sessionFilters: {}, sessionRows: () => [],
    setBtnIconLabel() {}, sortRows: (r) => r, sortState: {}, startReLogin() {}, t: (k) => k,
    uniqSorted: (a) => a, updateTestModelsAndAccounts() {},
  };
  vm.runInContext(accountsCode, vm.createContext(ctx02));
  assert.doesNotThrow(() => ctx02.captureListUiState(bareNode()));
  assert.doesNotThrow(() => ctx02.restoreListUiState(bareNode(), { focusId: "x:1", openDetailsIds: ["d:1"] }));
  assert.doesNotThrow(() => ctx02.renderAccountsGrid({ accounts: [], currentByProvider: {} }));

  // 2. 04-agy.js sliced renderAgyAccounts in stripped vm
  const agySlice = html.slice(html.indexOf("function renderAgyAccounts("), html.indexOf("// The routing table", html.indexOf("function renderAgyAccounts(")));
  assert.ok(agySlice.length > 0, "04-agy.js must preserve '// The routing table' marker");
  const ctx04 = {
    document: { getElementById: () => bareNode(), createElement: bareNode },
    agyRenaming: false, agyCheckPending: null, agyAvailable: () => true, agyBlocks: () => [], agyCheckAccounts() {},
    attachListDropTarget() {}, el: bareNode, t: () => "", agyT: (pl) => pl, agyIconButton: () => bareNode(),
    agyAction() {}, renderAgyCard: () => bareNode(),
  };
  vm.runInContext(agySlice, vm.createContext(ctx04));
  assert.doesNotThrow(() => ctx04.renderAgyAccounts([{ id: "a" }]));
  assert.doesNotThrow(() => ctx04.renderAgyAccounts([]));

  // 3. 09b-muse.js in stripped vm
  const museCode = fs.readFileSync(path.join(ROOT, "src/dashboard/client/09b-muse.js"), "utf8");
  const ctx09 = {
    URL, Date, Math, Number, String, Boolean, Array, Object, JSON, Promise, encodeURIComponent,
    document: {
      documentElement: { dataset: {} },
      getElementById: () => bareNode(),
      createElement: bareNode,
      querySelectorAll: () => [],
    },
    apiCall: () => Promise.resolve({ ok: true, enabled: true, regions: {}, accounts: [{ name: "m1", hasSession: true }] }),
    copyToClipboard() {}, dashboardAuthed: true, el: bareNode, loadTestModels() {}, note() {},
    registerDashboardHook() {}, t: (k) => k,
  };
  vm.runInContext(museCode, vm.createContext(ctx09));
  assert.doesNotThrow(() => ctx09.loadMuseFleet());
});

test("Test 7 & Test 8 (ACC-35-01): #fleetPolicyPanel defaults collapsed, toggles via #btnTogglePolicyPanel, persists agentlb-policy-collapsed, and renders summary pills", () => {
  const templateHtml = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");
  assert.ok(templateHtml.includes('class="policy-panel"'), "template.html must keep literal class=\"policy-panel\"");
  assert.ok(templateHtml.includes('class="policy-grid" id="fleetPolicyBody"'), "template.html must add id=\"fleetPolicyBody\" on .policy-grid");
  assert.ok(templateHtml.includes('id="btnTogglePolicyPanel"'), "template.html must contain #btnTogglePolicyPanel");
  assert.ok(templateHtml.includes('aria-controls="fleetPolicyBody"'), "toggle button must control fleetPolicyBody");
  assert.ok(templateHtml.includes('id="fleetPolicySummaryPills"'), "template.html must contain #fleetPolicySummaryPills");

  // Count SVGs inside .policy-panel-head (excluding #btnTogglePolicyHelp which hides when collapsed)
  const headStart = templateHtml.indexOf('<div class="policy-panel-head">');
  const gridStart = templateHtml.indexOf('<div class="policy-grid" id="fleetPolicyBody">');
  const headHtml = templateHtml.slice(headStart, gridStart);
  const headWithoutHelp = headHtml.replace(/<button[^>]*id="btnTogglePolicyHelp"[\s\S]*?<\/button>/, "");
  const visibleCollapsedSvgs = (headWithoutHelp.match(/<svg class="ico\b/g) || []).length;
  assert.ok(visibleCollapsedSvgs >= 5, `Expected >= 5 visible SVGs in collapsed policy header, got ${visibleCollapsedSvgs}`);

  const bootWithStorage = (initialStored) => {
    const dom = createRichDom();
    const origGetEl = dom.doc.getElementById.bind(dom.doc);
    dom.doc.getElementById = (id) => origGetEl(id) || dom.register(id);
    const panel = dom.register("fleetPolicyPanel");
    panel.classList.add("policy-panel");
    const toggleBtn = dom.register("btnTogglePolicyPanel", "button");
    const toggleLbl = dom.makeNode("span");
    toggleLbl.classList.add("btn-label");
    toggleBtn.appendChild(toggleLbl);
    const helpBtn = dom.register("btnTogglePolicyHelp", "button");
    const helpLbl = dom.makeNode("span");
    helpLbl.classList.add("btn-label");
    helpBtn.appendChild(helpLbl);
    for (const id of [
      "fleetPolicySummaryPills", "btnLangToggle", "btnLoginLangToggle",
      "btnThemeToggle", "btnLoginThemeToggle",
      "listClaude", "listCodex", "listGrok", "countClaude", "countCodex", "countGrok",
      "tabBadgeAccounts", "selDistributeSessions", "chkExpiryRouting",
      "chkCrossProviderFallback", "chkAutoHealthCheck", "autoHealthBadge",
      "autoRecoverySummary", "autoRecoveryHistoryDetails", "autoRecoveryHistoryList",
      "btnDrainToggle", "drainStatusBadge",
    ]) {
      if (!dom.byId.has(id)) dom.register(id);
    }

    const storage = new Map();
    if (initialStored != null) storage.set("agentlb-policy-collapsed", initialStored);

    const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
    const accSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/02-accounts-ui.js"), "utf8");
    const usageChatSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/05-usage-and-chat.js"), "utf8");

    const sandbox = {
      URL, Date, Math, Number, String, Boolean, Array, Object, JSON, Set, Map, isFinite,
      setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
      },
      document: dom.doc,
      window: { location: { hash: "" } },
      POLL_MS: 5000, UNAVAILABLE_TEXT: {}, accountDetails: { open() {}, refresh() {} }, accountTokens: () => 0,
      agyData: { accounts: [], models: [], events: [] }, agyNextId: null, agyReorder() {}, agyRouteRow: () => null,
      apiCall: async () => ({}), bindAccountDetailsCard() {}, copyToClipboard() {}, dashboardRole: "admin",
      doConsumeResetCredit() {}, doExportAccount() {}, doProbeAccountQuota() {}, doRemoveAccount() {},
      doToggleDisabled() {}, emitDashboardHook() {}, filterSessionRows: () => [], isQuickAccountTestRunning: () => false,
      lastStatus: null, openAccountUsageModal() {}, poll() {}, problems: () => [], renderClientKeys() {},
      routeRetryPending: {}, routeRows: () => [], runQuickAccountTest() {}, scopedWeeklyRows: () => [],
      sessionFilters: {}, sessionRows: () => [], sortRows: (r) => r, sortState: {}, startReLogin() {},
      uniqSorted: (a) => a, updateTestModelsAndAccounts() {},
      registerModalDismissHandler() {}, openModal() {}, closeModal() {}, clearVolatileSecrets() {},
      note() {}, loadInspector() {}, loadAnalytics() {}, updateFleetRouting() {},
      resetFleetRoutingDefaults() {}, toggleDrain() {}, restartServer() {},
      renderAgyAccounts() {}, draggedCard: null,
      cachedClientKeys: [], copyQuickCmd() {}, deviceCodePollTimer: null,
      doAddApiKey() {}, doAddClientKey() {}, doAddImportPath() {}, doAddOAuth() {},
      doCompleteOAuth() {}, doCompleteReloginOAuth() {}, doExportRedactedBackup() {},
      doPullSetup() {}, doStartDeviceCode() {}, doStartOAuth() {}, doStartReloginOAuth() {},
      doSubmitReloginImport() {}, doSubmitReloginJson() {}, getSelectedAddProvider: () => "anthropic",
      modalKeyVisible: false, modalStationKey: null, museFleetModule: { loadMuseFleet() {} },
      openAddAccountModal() {}, openWorkstationSetup() {}, pollGeneration: 0,
      primaryAdminKey: "", primaryKeyMasked: "", saveCachedKeys() {},
      selectReloginTab() {}, selectSetupTab() {}, setCurrentQuickKey() {},
      setQuickTab() {}, setQuickTool() {}, setSetupAgylbUserChoice() {},
      setStationRelayPermission() {}, setupStationPolicies() {},
      stationCanUseAgylb: () => true, updateAddAccountProviderUI() {},
      updateModalCommands() {}, updateQuickCmd() {},
    };
    vm.createContext(sandbox);
    vm.runInContext(i18nSrc, sandbox);
    vm.runInContext(accSrc, sandbox);
    vm.runInContext(usageChatSrc, sandbox);
    return { dom, sandbox, storage, panel, toggleBtn };
  };

  // Default boot (no stored key) -> collapsed
  const boot1 = bootWithStorage(null);
  assert.equal(boot1.panel.classList.contains("policy-collapsed"), true);
  assert.equal(boot1.toggleBtn.getAttribute("aria-expanded"), "false");
  assert.equal(boot1.toggleBtn.textContent, "Rozwiń");

  // Populate summary pills via renderFleetPolicy
  boot1.sandbox.render({
    accounts: [],
    sessions: { mode: "adaptive" },
    expiryRouting: { enabled: true },
    crossProviderFallback: true,
    autoHealthCheck: { enabled: true },
  });
  const pillsText = boot1.dom.byId.get("fleetPolicySummaryPills").children.map((p) => p.textContent);
  assert.deepEqual(pillsText, [
    "Cache: Adaptacyjny",
    "Earliest-Reset: ON",
    "Fallback: ON",
    "Auto-Health: ON",
  ]);

  // Toggle expand -> persists 'false'
  boot1.toggleBtn.click();
  assert.equal(boot1.panel.classList.contains("policy-collapsed"), false);
  assert.equal(boot1.toggleBtn.getAttribute("aria-expanded"), "true");
  assert.equal(boot1.toggleBtn.textContent, "Zwiń");
  assert.equal(boot1.storage.get("agentlb-policy-collapsed"), "false");

  // Boot with agentlb-policy-collapsed = 'false' -> expanded on boot
  const boot2 = bootWithStorage("false");
  assert.equal(boot2.panel.classList.contains("policy-collapsed"), false);
  assert.equal(boot2.toggleBtn.getAttribute("aria-expanded"), "true");
  assert.equal(boot2.toggleBtn.textContent, "Zwiń");
});

test("Test 9 (ACC-35-01/03): I18N PL/EN parity, zero raw UI emoji, and zero forbidden DOM/lint patterns", () => {
  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const sandbox = {
    document: {
      documentElement: { setAttribute() {}, lang: "" },
      querySelectorAll: () => [],
      getElementById: () => null,
    },
    localStorage: { getItem: () => null, setItem() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${i18nSrc}\nthis.__I18N = I18N;`, sandbox);
  const { pl, en } = sandbox.__I18N;

  const newKeys = [
    "btnPolicyExpand",
    "btnPolicyCollapse",
    "btnPolicyToggleAriaExpand",
    "btnPolicyToggleAriaCollapse",
    "policyPillAffinity",
    "policyPillAffinityAdaptive",
    "policyPillAffinityEven",
    "policyPillAffinityOff",
    "policyPillReset",
    "policyPillFallback",
    "policyPillHealth",
    "policyPillOn",
    "policyPillOff",
  ];
  const emojiRe = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/gu;
  for (const k of newKeys) {
    assert.ok(typeof pl[k] === "string" && pl[k].length > 0, `Missing PL key: ${k}`);
    assert.ok(typeof en[k] === "string" && en[k].length > 0, `Missing EN key: ${k}`);
    assert.equal(emojiRe.test(pl[k]), false, `PL key ${k} must not contain emoji`);
    emojiRe.lastIndex = 0;
    assert.equal(emojiRe.test(en[k]), false, `EN key ${k} must not contain emoji`);
    emojiRe.lastIndex = 0;
  }

  for (const rel of [
    "src/dashboard/client/02-accounts-ui.js",
    "src/dashboard/client/04-agy.js",
    "src/dashboard/client/05-usage-and-chat.js",
    "src/dashboard/client/09b-muse.js",
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const forbidden of ["innerHTML", "outerHTML", "insertAdjacentHTML", "eslint-disable"]) {
      assert.equal(src.includes(forbidden), false, `${rel} must not contain ${forbidden}`);
    }
  }
});
