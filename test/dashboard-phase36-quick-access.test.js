import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { renderDashboardHtml } from "../src/dashboard.js";
import { classifyBulkSelection, buildBulkActionPayload } from "../src/dashboard-analytics.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const UI_EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/gu;

function createQuickAccessSandbox({ lang = "pl", role = "admin", initialProvider = "all" } = {}) {
  const byId = new Map();
  const storage = new Map();
  if (initialProvider) storage.set("agentlb-accounts-provider", initialProvider);
  const apiCalls = [];
  const notes = [];
  const buttonClicks = [];
  let testFleetCalls = 0;
  let agyReorderCalls = 0;

  function matchesSelector(node, sel) {
    if (!node || !node.classList || !sel) return false;
    if (sel === ".card.draggable") return node.classList.contains("card") && node.classList.contains("draggable");
    if (sel === ".drag-over-top, .drag-over-bottom") {
      return node.classList.contains("drag-over-top") || node.classList.contains("drag-over-bottom");
    }
    if (sel.startsWith(".")) return node.classList.contains(sel.slice(1));
    if (sel.startsWith("#")) return node.getAttribute("id") === sel.slice(1);
    if (sel === '[role="tab"]') return node.getAttribute("role") === "tab";
    if (sel === "[data-status-filter]") return node.getAttribute("data-status-filter") !== null;
    if (sel === "details[data-details-id]") {
      return node.tagName === "DETAILS" && node.getAttribute("data-details-id") !== null;
    }
    if (sel === "[data-focus-id]") return node.getAttribute("data-focus-id") !== null;
    return false;
  }

  function makeNode(tag = "div", id = null) {
    let classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      get className() {
        return Array.from(classes).join(" ");
      },
      set className(v) {
        classes = new Set(String(v || "").split(/\s+/).filter(Boolean));
      },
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
        },
        remove(...cs) {
          for (const c of cs) classes.delete(c);
        },
        contains(c) {
          return classes.has(c);
        },
        toggle(c, force) {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c);
          else classes.delete(c);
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
      insertBefore(newNode, refNode) {
        const curIdx = node.children.indexOf(newNode);
        if (curIdx >= 0) node.children.splice(curIdx, 1);
        newNode.parentNode = node;
        if (!refNode) {
          node.children.push(newNode);
        } else {
          const refIdx = node.children.indexOf(refNode);
          if (refIdx >= 0) node.children.splice(refIdx, 0, newNode);
          else node.children.push(newNode);
        }
        return newNode;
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
        if (k.startsWith("data-")) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          node.dataset[camel] = sv;
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k.startsWith("data-")) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          delete node.dataset[camel];
        }
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent(evObj) {
        const ev = {
          type: evObj.type,
          key: evObj.key || "",
          target: evObj.target || node,
          currentTarget: node,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
          dataTransfer: evObj.dataTransfer || { effectAllowed: "", setData() {} },
        };
        for (const fn of listeners.get(ev.type) || []) fn(ev);
        return ev;
      },
      click() {
        node.dispatchEvent({ type: "click" });
      },
      input(val) {
        node.value = val;
        node.dispatchEvent({ type: "input" });
      },
      dispatchKey(key) {
        return node.dispatchEvent({ type: "keydown", key });
      },
      contains(target) {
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
            if (matchesSelector(ch, sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      get id() {
        return attrs.get("id") || "";
      },
      set id(v) {
        node.setAttribute("id", v);
      },
      get firstChild() {
        return node.children[0] || null;
      },
      get textContent() {
        if (!node.children.length) return node._text;
        return node._text + node.children.map((c) => c.textContent || c.nodeValue || "").join("");
      },
      set textContent(v) {
        for (const c of node.children) c.parentNode = null;
        node.children = [];
        node._text = String(v ?? "");
      },
    };
    if (id) node.setAttribute("id", id);
    return node;
  }

  const doc = {
    activeElement: null,
    documentElement: { lang, setAttribute() {}, dataset: {} },
    body: makeNode("body"),
    createElement(tag) {
      return makeNode(tag);
    },
    createElementNS(_ns, tag) {
      return makeNode(tag);
    },
    createTextNode(text) {
      return { nodeType: 3, nodeValue: String(text ?? ""), textContent: String(text ?? ""), parentNode: null };
    },
    getElementById(id) {
      return byId.get(id) || null;
    },
    querySelector(sel) {
      if (sel === ".card-rename-input") return null;
      return doc.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.body.querySelectorAll(sel);
    },
    addEventListener() {},
  };

  const tabAccounts = makeNode("div", "tabAccounts");
  doc.body.appendChild(tabAccounts);

  const subtabsBar = makeNode("div", "providerSubTabs");
  subtabsBar.setAttribute("role", "tablist");
  for (const [prov, btnId, countId, issueId] of [
    ["all", "subtabProviderAll", "subtabCountAll", "subtabIssueAll"],
    ["claude", "subtabProviderClaude", "subtabCountClaude", "subtabIssueClaude"],
    ["codex", "subtabProviderCodex", "subtabCountCodex", "subtabIssueCodex"],
    ["agy", "subtabProviderAgy", "subtabCountAgy", "subtabIssueAgy"],
    ["grok", "subtabProviderGrok", "subtabCountGrok", "subtabIssueGrok"],
    ["muse", "subtabProviderMuse", "subtabCountMuse", "subtabIssueMuse"],
  ]) {
    const btn = makeNode("button", btnId);
    btn.classList.add("provider-subtab");
    btn.setAttribute("role", "tab");
    btn.setAttribute("data-provider-tab", prov);
    const cnt = makeNode("span", countId);
    const iss = makeNode("span", issueId);
    iss.classList.add("is-hidden");
    btn.appendChild(cnt);
    btn.appendChild(iss);
    subtabsBar.appendChild(btn);
  }
  tabAccounts.appendChild(subtabsBar);

  const btnQuickAddAccount = makeNode("button", "btnQuickAddAccount");
  const btnQuickCheckLimits = makeNode("button", "btnQuickCheckLimits");
  const btnFixAllExpired = makeNode("button", "btnFixAllExpired");
  btnFixAllExpired.classList.add("is-hidden");
  const btnFixAllExpiredLabel = makeNode("span", "btnFixAllExpiredLabel");
  btnFixAllExpired.appendChild(btnFixAllExpiredLabel);
  tabAccounts.appendChild(btnQuickAddAccount);
  tabAccounts.appendChild(btnQuickCheckLimits);
  tabAccounts.appendChild(btnFixAllExpired);

  const searchInput = makeNode("input", "accountsSearchInput");
  const btnSearchClear = makeNode("button", "btnAccountsSearchClear");
  btnSearchClear.classList.add("is-hidden");
  tabAccounts.appendChild(searchInput);
  tabAccounts.appendChild(btnSearchClear);

  const statusFilters = makeNode("div", "accountsStatusFilters");
  for (const [val, chipId, countId] of [
    ["all", "filterChipAll", "filterCountAll"],
    ["healthy", "filterChipHealthy", "filterCountHealthy"],
    ["expired", "filterChipExpired", "filterCountExpired"],
    ["limit", "filterChipLimit", "filterCountLimit"],
    ["no_gd", "filterChipNoGd", "filterCountNoGd"],
    ["disabled", "filterChipDisabled", "filterCountDisabled"],
  ]) {
    const chip = makeNode("button", chipId);
    chip.classList.add("status-filter-chip");
    chip.setAttribute("data-status-filter", val);
    const cSpan = makeNode("span", countId);
    cSpan.textContent = "0";
    chip.appendChild(cSpan);
    statusFilters.appendChild(chip);
  }
  tabAccounts.appendChild(statusFilters);

  const bulkBar = makeNode("div", "bulkActionsBar");
  bulkBar.classList.add("bulk-bar");
  bulkBar.classList.add("is-hidden");
  const bulkSummary = makeNode("span", "bulkSelectedSummary");
  const bulkAgyNotice = makeNode("div", "bulkAgyNotice");
  bulkAgyNotice.classList.add("is-hidden");
  const bulkResultBanner = makeNode("div", "bulkResultBanner");
  bulkResultBanner.classList.add("is-hidden");
  const btnBulkSelectAll = makeNode("button", "btnBulkSelectAll");
  const btnBulkClear = makeNode("button", "btnBulkClear");
  const btnBulkProbe = makeNode("button", "btnBulkProbe");
  for (const bId of ["btnBulkEnable", "btnBulkDisable", "btnBulkDrain", "btnBulkUndrain", "btnBulkResetCb"]) {
    bulkBar.appendChild(makeNode("button", bId));
  }
  bulkBar.appendChild(bulkSummary);
  bulkBar.appendChild(btnBulkSelectAll);
  bulkBar.appendChild(btnBulkClear);
  bulkBar.appendChild(btnBulkProbe);
  bulkBar.appendChild(bulkAgyNotice);
  bulkBar.appendChild(bulkResultBanner);
  tabAccounts.appendChild(bulkBar);

  const filterEmpty = makeNode("div", "accountsFilterEmpty");
  filterEmpty.classList.add("is-hidden");
  const btnClearAccountsFilters = makeNode("button", "btnClearAccountsFilters");
  filterEmpty.appendChild(btnClearAccountsFilters);
  tabAccounts.appendChild(filterEmpty);

  const accountsGrid = makeNode("div", "accountsGrid");
  const colClaude = makeNode("div", "colClaude");
  const colCodex = makeNode("div", "colCodex");
  const colAgy = makeNode("div", "colAgy");
  const colGrok = makeNode("div", "colGrok");
  const listClaude = makeNode("div", "listClaude");
  listClaude.setAttribute("data-provider", "anthropic");
  const listCodex = makeNode("div", "listCodex");
  listCodex.setAttribute("data-provider", "codex");
  const listAgy = makeNode("div", "listAgy");
  listAgy.setAttribute("data-provider", "agy");
  const listGrok = makeNode("div", "listGrok");
  listGrok.setAttribute("data-provider", "grok");
  colClaude.appendChild(listClaude);
  colCodex.appendChild(listCodex);
  colAgy.appendChild(listAgy);
  colGrok.appendChild(listGrok);
  accountsGrid.appendChild(colClaude);
  accountsGrid.appendChild(colCodex);
  accountsGrid.appendChild(colAgy);
  accountsGrid.appendChild(colGrok);
  tabAccounts.appendChild(accountsGrid);

  const museFleetSection = makeNode("section", "museFleetSection");
  museFleetSection.classList.add("is-hidden");
  const listMuse = makeNode("div", "listMuse");
  const museVpnPills = makeNode("div", "museVpnPills");
  const countMuse = makeNode("span", "countMuse");
  const museLoginBanner = makeNode("div", "museLoginBanner");
  museFleetSection.appendChild(museVpnPills);
  museFleetSection.appendChild(countMuse);
  museFleetSection.appendChild(museLoginBanner);
  museFleetSection.appendChild(listMuse);
  tabAccounts.appendChild(museFleetSection);

  for (const [id, tag] of [
    ["summary", "div"],
    ["activeProvidersBar", "div"],
    ["keybox", "div"],
    ["accountsHeadingTitle", "h2"],
    ["accountsDragHint", "span"],
    ["countClaude", "span"],
    ["countCodex", "span"],
    ["countGrok", "span"],
    ["countAgy", "span"],
    ["tabBadgeAccounts", "span"],
    ["fProject", "select"],
    ["fClient", "select"],
    ["routesWrap", "div"],
    ["routes", "tbody"],
    ["routesSummaryChips", "div"],
    ["routesDetails", "details"],
    ["clients", "div"],
    ["usageDimensions", "div"],
    ["dimensionsWrap", "div"],
    ["sessionsWrap", "div"],
    ["sessions", "tbody"],
    ["sessionCount", "span"],
    ["btnAgyLiveVerifyPool", "button"],
    ["btnAgyRemoveBanned", "button"],
    ["btnAgyRemoveBannedLabel", "span"],
    ["selAgyTierRouting", "select"],
    ["btnMuseCheckAll", "button"],
    ["btnMuseAdd", "button"],
    ["btnAddClaudeCol", "button"],
    ["btnAddCodexCol", "button"],
    ["btnAddGrokCol", "button"],
    ["btnAgyLogin", "button"],
  ]) {
    const n = makeNode(tag, id);
    if (id === "keybox") n.style.display = "none";
    doc.body.appendChild(n);
  }

  for (const triggerId of ["btnAddClaudeCol", "btnAddCodexCol", "btnAddGrokCol", "btnAgyLogin", "btnMuseAdd", "btnMuseCheckAll"]) {
    byId.get(triggerId).addEventListener("click", () => {
      buttonClicks.push(triggerId);
    });
  }

  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
    Map,
    Set,
    Promise,
    URL,
    RegExp,
    Error,
    isFinite,
    isNaN,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    document: doc,
    window: null,
    navigator: {},
    prompt: () => null,
    confirm: () => true,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
    },
    POLL_MS: 5000,
    dashboardRole: role,
    dashboardAuthed: true,
    lastStatus: null,
    agyData: { accounts: [], events: [], queue: [], routing: { pinned: null }, visible: true },
    agyTests: {},
    agyCheckPending: null,
    agyCheckExpanded: {},
    agyCheckFeedback: {},
    agyHistoryBatches: null,
    agyDetailExpanded: {},
    agyRenaming: false,
    agyNextId: null,
    agyReorder(next) {
      agyReorderCalls += 1;
      return next;
    },
    doTestFleet(btn) {
      testFleetCalls += 1;
      return Promise.resolve({ ok: true, btn });
    },
    UNAVAILABLE_TEXT: {},
    accountDetails: { refresh() {}, open() {} },
    accountTokens: (u) => ((u && (u.inputTokens || 0) + (u.outputTokens || 0)) || 0),
    agyRouteRow: () => null,
    bindAccountDetailsCard() {},
    copyToClipboard() {},
    doConsumeResetCredit() {},
    doExportAccount() {},
    doProbeAccountQuota() {},
    doRemoveAccount() {},
    doToggleDisabled() {},
    filterSessionRows: () => [],
    isQuickAccountTestRunning: () => false,
    openAccountUsageModal() {},
    poll() {},
    problems: null,
    renderClientKeys() {},
    routeRetryPending() {},
    routeRows: () => [],
    runQuickAccountTest() {},
    scopedWeeklyRows: () => [],
    sessionFilters: { project: "", client: "" },
    sessionRows: () => [],
    sortRows: (r) => r,
    sortState: {},
    startReLogin() {},
    uniqSorted: () => [],
    updateTestModelsAndAccounts() {},
    classifyBulkSelection,
    buildBulkActionPayload,
    closeModal() {},
    openModal() {},
    showKeybox() {},
    clearVolatileSecrets() {},
    pollGeneration: 0,
    getReloginQueueToken: () => null,
    isReloginQueueAdvancing: () => false,
    advanceReloginQueue() {},
    clearReloginQueue() {},
    updateFixAllExpiredButton() {},
    registerModalDismissHandler() {},
    apiCall(url, method, body) {
      apiCalls.push({ url, method, body });
      return Promise.resolve({ ok: true });
    },
    note(kind, text) {
      notes.push({ kind, text });
    },
    getApiCalls: () => apiCalls,
    getNotes: () => notes,
    getButtonClicks: () => buttonClicks,
    getTestFleetCalls: () => testFleetCalls,
    getAgyReorderCalls: () => agyReorderCalls,
  };
  sandbox.window = sandbox;
  sandbox.window.document = doc;
  sandbox.window.note = sandbox.note;

  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const accSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/02-accounts-ui.js"), "utf8");
  const authSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/03-auth-and-actions.js"), "utf8");
  const agySrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/04-agy.js"), "utf8");
  const bulkSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/09-alerts-and-bulk.js"), "utf8");
  const museSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/09b-muse.js"), "utf8");

  vm.createContext(sandbox);
  vm.runInContext(
    `${i18nSrc}\n${accSrc}\n${authSrc}\n${agySrc}\n${bulkSrc}\n${museSrc}\nthis.__bulkMod = alertsAndBulkModule;\nthis.__museMod = museFleetModule;`,
    sandbox,
  );
  // Restore test spies after 03-auth-and-actions.js defines real doTestFleet / note / apiCall
  sandbox.doTestFleet = (btn) => {
    testFleetCalls += 1;
    return Promise.resolve({ ok: true, btn });
  };
  sandbox.note = (kind, text) => {
    notes.push({ kind, text });
  };
  sandbox.apiCall = (url, method, body) => {
    apiCalls.push({ url, method, body });
    return Promise.resolve({ ok: true });
  };
  sandbox.openAddAccountModal = () => {};
  sandbox.agyStartLogin = () => {};
  sandbox.dashboardAuthed = true;

  async function loadMuseWithPayload(payload) {
    const prevApiCall = sandbox.apiCall;
    sandbox.apiCall = (url) => {
      if (url === "/agent-lb/api/muse/accounts") return Promise.resolve(payload);
      return prevApiCall(url);
    };
    sandbox.loadMuseFleet();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    sandbox.apiCall = prevApiCall;
  }

  return {
    sandbox,
    doc,
    byId,
    storage,
    apiCalls,
    notes,
    buttonClicks,
    getTestFleetCalls: () => testFleetCalls,
    getAgyReorderCalls: () => agyReorderCalls,
    loadMuseWithPayload,
  };
}

test("QACC-36-01/02/03 static: template.html, styles.css, and 01-i18n.js meet Phase 36 markup, .bulk-bar.is-hidden, RBAC, and I18N parity contracts", () => {
  const tpl = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "src/dashboard/styles.css"), "utf8");
  const html = renderDashboardHtml();

  for (const id of [
    "accountsStickyBar",
    "accountsQuickActions",
    "btnQuickAddAccount",
    "btnFixAllExpired",
    "btnFixAllExpiredLabel",
    "btnQuickCheckLimits",
    "accountsQuickToolbar",
    "accountsSearchInput",
    "btnAccountsSearchClear",
    "accountsStatusFilters",
    "filterChipAll",
    "filterChipHealthy",
    "filterChipExpired",
    "filterChipLimit",
    "filterChipNoGd",
    "filterChipDisabled",
    "filterCountAll",
    "filterCountHealthy",
    "filterCountExpired",
    "filterCountLimit",
    "filterCountNoGd",
    "filterCountDisabled",
    "accountsFilterEmpty",
    "btnClearAccountsFilters",
    "accountsDragHint",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Rendered dashboard HTML must include #${id}`);
  }

  // Sticky bar sits above #bulkActionsBar and #accountsGrid
  const stickyIdx = tpl.indexOf('id="accountsStickyBar"');
  const bulkIdx = tpl.indexOf('id="bulkActionsBar"');
  const emptyIdx = tpl.indexOf('id="accountsFilterEmpty"');
  const gridIdx = tpl.indexOf('id="accountsGrid"');
  assert.ok(stickyIdx > 0 && stickyIdx < bulkIdx && bulkIdx < emptyIdx && emptyIdx < gridIdx);

  // Clear search icon button has accessible aria-label + data-i18n-aria-label
  assert.match(tpl, /id="btnAccountsSearchClear"[^>]*aria-label="[^"]+"/);
  assert.match(tpl, /id="btnAccountsSearchClear"[^>]*data-i18n-aria-label="accountsSearchClearAriaLabel"/);

  // Zero inline style=, zero <form>, zero emoji in sticky bar + empty state
  const stickySlice = tpl.slice(stickyIdx, bulkIdx);
  const emptySlice = tpl.slice(emptyIdx, gridIdx);
  assert.equal(/style\s*=/i.test(stickySlice + emptySlice), false);
  assert.equal(/<form\b/i.test(stickySlice + emptySlice), false);
  assert.equal((stickySlice + emptySlice).match(UI_EMOJI_RE), null);

  // CSS specificity fix for .bulk-bar.is-hidden defined AFTER .bulk-bar
  const bulkRuleIdx = css.indexOf(".bulk-bar {");
  const bulkHiddenIdx = css.indexOf(".bulk-bar.is-hidden");
  assert.ok(bulkRuleIdx > 0 && bulkHiddenIdx > bulkRuleIdx, ".bulk-bar.is-hidden must come after .bulk-bar");
  assert.match(css, /\.bulk-bar\.is-hidden[\s\S]*display:\s*none;/);
  assert.match(css, /\.accounts-filter-empty\.is-hidden\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\.accounts-filter-hidden\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(css, /\.is-operator-mode\s+#btnQuickAddAccount/);
  assert.match(css, /\.is-viewer-mode\s+#btnQuickAddAccount/);
  assert.match(css, /\.is-viewer-mode\s+#btnQuickCheckLimits/);

  // Strict 3 breakpoints preserved
  const mqMatches = css.match(/@media\s*\(\s*max-width:\s*(\d+)px\s*\)/g) || [];
  assert.deepEqual(mqMatches.map((m) => m.match(/\d+/)[0]), ["1280", "1024", "640"]);

  // I18N parity and zero emoji
  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const sb = {
    document: { documentElement: { setAttribute() {}, lang: "pl" }, querySelectorAll() { return []; }, getElementById() { return null; } },
    localStorage: { getItem() { return null; }, setItem() {} },
  };
  vm.createContext(sb);
  vm.runInContext(`${i18nSrc}\nthis.__I18N = I18N;`, sb);
  assert.deepEqual(Object.keys(sb.__I18N.pl).sort(), Object.keys(sb.__I18N.en).sort());
  for (const k of [
    "quickAddAccountTitle",
    "quickCheckLimitsBtn",
    "quickCheckLimitsTitle",
    "accountsSearchPlaceholder",
    "accountsSearchAriaLabel",
    "accountsSearchClearAriaLabel",
    "accountsSearchClearTitle",
    "accountsStatusFiltersAriaLabel",
    "filterStatusAll",
    "filterStatusHealthy",
    "filterStatusExpired",
    "filterStatusLimit",
    "filterStatusNoGd",
    "filterStatusDisabled",
    "accountsFilterEmpty",
    "btnClearAccountsFilters",
    "accountsHintFilterLocked",
    "reorderBlockedByFilter",
  ]) {
    assert.ok(sb.__I18N.pl[k] && sb.__I18N.en[k], `Missing i18n key ${k}`);
    assert.equal(sb.__I18N.pl[k].match(UI_EMOJI_RE), null);
    assert.equal(sb.__I18N.en[k].match(UI_EMOJI_RE), null);
  }
});

test("QACC-36: computeProviderSubtabStats counts 403 / org_disabled / blocked / entitlement across Claude, Codex, and Grok", () => {
  const { sandbox, byId } = createQuickAccessSandbox();

  sandbox.render({
    accounts: [
      { name: "claude-entitlement", provider: "anthropic", unavailable: "entitlement" },
      { name: "claude-403", provider: "anthropic", lastError: { status: 403, error: "HTTP 403 Forbidden" } },
      { name: "claude-org-dis", provider: "anthropic", unavailable: "org_disabled" },
      { name: "claude-ok", provider: "anthropic", quota: { unified5h: 0.25 } },
      { name: "codex-blocked", provider: "codex", unavailable: "blocked" },
      { name: "codex-test-403", provider: "codex", lastTest: { ok: false, status: 403 } },
      { name: "grok-blocked", provider: "grok", status: "blocked" },
    ],
    sessions: {},
  });

  assert.equal(byId.get("subtabCountClaude").textContent, "4");
  assert.equal(byId.get("subtabIssueClaude").textContent, "3");
  assert.equal(byId.get("subtabIssueClaude").classList.contains("is-hidden"), false);

  assert.equal(byId.get("subtabCountCodex").textContent, "2");
  assert.equal(byId.get("subtabIssueCodex").textContent, "2");
  assert.equal(byId.get("subtabIssueCodex").classList.contains("is-hidden"), false);

  assert.equal(byId.get("subtabCountGrok").textContent, "1");
  assert.equal(byId.get("subtabIssueGrok").textContent, "1");
  assert.equal(byId.get("subtabIssueGrok").classList.contains("is-hidden"), false);
});

test("QACC-36-02: live search matches name, email, BYOK upstream, and Muse proxy region while preserving input focus across polling", async () => {
  const { sandbox, doc, byId, loadMuseWithPayload } = createQuickAccessSandbox();

  const statusPayload = {
    accounts: [
      { name: "claude-alpha", provider: "anthropic", email: "alpha@anth.test", quota: { unified5h: 0.2 } },
      { name: "byok-gw", provider: "codex", type: "api", upstreamLabel: "MWAPI Tokyo", upstream: "https://api.mwapi.dev", quota: {} },
      { name: "grok-main", provider: "grok", email: "grok@x.test", quota: {} },
    ],
    sessions: {},
  };
  sandbox.agyData = {
    visible: true,
    enabled: true,
    accounts: [{ id: "agy-1", email: "ops-agy@google.test", name: "AGY West", enabled: true }],
    events: [],
    queue: [],
  };
  const musePayload = {
    ok: true,
    enabled: true,
    regions: { "us-east": { label: "US East", ok: true, country: "US" } },
    accounts: [
      { name: "muse-1", email: "m1@meta.test", state: "healthy", vpnRegion: "us-east", googleDriveConnected: true },
    ],
  };

  sandbox.render(statusPayload);
  sandbox.renderAgyAccounts(sandbox.agyData.accounts);
  await loadMuseWithPayload(musePayload);

  const searchInput = byId.get("accountsSearchInput");
  const clearBtn = byId.get("btnAccountsSearchClear");
  searchInput.focus();
  assert.equal(doc.activeElement, searchInput);

  // Match BYOK upstream label
  searchInput.input("mwapi");
  assert.equal(clearBtn.classList.contains("is-hidden"), false);
  assert.equal(byId.get("listClaude").children[0].classList.contains("accounts-filter-hidden"), true);
  assert.equal(byId.get("listCodex").children[0].classList.contains("accounts-filter-hidden"), false);
  assert.equal(byId.get("listGrok").children[0].classList.contains("accounts-filter-hidden"), true);
  assert.equal(byId.get("listMuse").children[0].classList.contains("accounts-filter-hidden"), true);
  assert.equal(byId.get("filterCountAll").textContent, "1");

  // Simulate 5s/15s polling re-renders -> focus and query stay untouched, filter stays applied
  sandbox.render(statusPayload);
  sandbox.renderAgyAccounts(sandbox.agyData.accounts);
  await loadMuseWithPayload(musePayload);
  assert.equal(doc.activeElement, searchInput);
  assert.equal(searchInput.value, "mwapi");
  assert.equal(byId.get("listCodex").children[0].classList.contains("accounts-filter-hidden"), false);
  assert.equal(byId.get("listClaude").children[0].classList.contains("accounts-filter-hidden"), true);

  // Match Muse proxy/vpnRegion
  searchInput.input("us-east");
  assert.equal(byId.get("listMuse").children[0].classList.contains("accounts-filter-hidden"), false);
  assert.equal(byId.get("listCodex").children[0].classList.contains("accounts-filter-hidden"), true);

  // Match AGY email
  searchInput.input("ops-agy@google.test");
  const agyCards = byId.get("listAgy").children.filter((c) => c.classList.contains("agy-card"));
  assert.equal(agyCards.length, 1);
  assert.equal(agyCards[0].classList.contains("accounts-filter-hidden"), false);

  // 1-click clear restores all cards and keeps focus on search input
  clearBtn.click();
  assert.equal(searchInput.value, "");
  assert.equal(clearBtn.classList.contains("is-hidden"), true);
  assert.equal(doc.activeElement, searchInput);
  assert.equal(byId.get("listClaude").children[0].classList.contains("accounts-filter-hidden"), false);
  assert.equal(byId.get("listMuse").children[0].classList.contains("accounts-filter-hidden"), false);
});

test("QACC-36-03: status filter chips update counts, show #accountsFilterEmpty, and lock D&D while filtering", async () => {
  const { sandbox, byId, apiCalls, notes, getAgyReorderCalls, loadMuseWithPayload } = createQuickAccessSandbox();

  sandbox.render({
    accounts: [
      { name: "claude-ok", provider: "anthropic", priority: 0, quota: { unified5h: 0.1 } },
      { name: "claude-403", provider: "anthropic", priority: 1, unavailable: "entitlement" },
      { name: "claude-limit", provider: "anthropic", priority: 2, quota: { unified5h: 1.0 } },
      { name: "codex-dis", provider: "codex", priority: 0, disabled: true },
    ],
    sessions: {},
  });
  sandbox.agyData = {
    visible: true,
    enabled: true,
    accounts: [
      { id: "agy-ok", email: "agy-ok@g.co", enabled: true },
      { id: "agy-ban", email: "agy-ban@g.co", enabled: true, diagnostics: { routingStatus: "tos_violation" } },
    ],
    events: [],
    queue: [],
  };
  sandbox.renderAgyAccounts(sandbox.agyData.accounts);
  await loadMuseWithPayload({
    ok: true,
    enabled: true,
    regions: {},
    accounts: [
      { name: "muse-nogd", state: "healthy", googleDriveConnected: false },
    ],
  });

  // Live status chip counts across all 5 providers
  assert.equal(byId.get("filterCountAll").textContent, "7");
  assert.equal(byId.get("filterCountHealthy").textContent, "2");
  assert.equal(byId.get("filterCountExpired").textContent, "2");
  assert.equal(byId.get("filterCountLimit").textContent, "1");
  assert.equal(byId.get("filterCountNoGd").textContent, "1");
  assert.equal(byId.get("filterCountDisabled").textContent, "1");

  // Filter by Expired 401/403
  byId.get("filterChipExpired").click();
  assert.equal(byId.get("tabAccounts").classList.contains("is-filter-active"), true);
  assert.equal(byId.get("filterChipExpired").getAttribute("aria-pressed"), "true");
  assert.equal(byId.get("listClaude").children[0].classList.contains("accounts-filter-hidden"), true);
  assert.equal(byId.get("listClaude").children[1].classList.contains("accounts-filter-hidden"), false);
  assert.equal(byId.get("listClaude").children[2].classList.contains("accounts-filter-hidden"), true);

  // D&D lock: dragstart prevented, saveReorderedList & moveToTop & AGY prio click blocked
  const dragEv = byId.get("listClaude").children[1].dispatchEvent({ type: "dragstart", target: byId.get("listClaude").children[1] });
  assert.equal(dragEv.defaultPrevented, true);
  sandbox.saveReorderedList(byId.get("listClaude"));
  assert.equal(apiCalls.filter((c) => c.url === "/agent-lb/api/accounts/reorder").length, 0, "saveReorderedList must not send /reorder while filter is active");
  assert.ok(notes.some((n) => n.kind === "warn"));

  // Click AGY #2 prio badge while filter active -> blocked
  const agyCards = byId.get("listAgy").children.filter((c) => c.classList.contains("agy-card"));
  const agyPrio2 = agyCards[1].querySelector(".prio-badge");
  agyPrio2.click();
  assert.equal(getAgyReorderCalls(), 0);

  // Filter by No GD -> shows Muse card only
  byId.get("filterChipNoGd").click();
  assert.equal(byId.get("listMuse").children[0].classList.contains("accounts-filter-hidden"), false);
  assert.equal(byId.get("listClaude").children[1].classList.contains("accounts-filter-hidden"), true);

  // Empty state when search + status filter match 0 accounts
  byId.get("accountsSearchInput").input("nonexistent-account-xyz");
  assert.equal(byId.get("accountsFilterEmpty").classList.contains("is-hidden"), false);

  // Clear Filters restores everything and unlocks D&D
  byId.get("btnClearAccountsFilters").click();
  assert.equal(byId.get("accountsFilterEmpty").classList.contains("is-hidden"), true);
  assert.equal(byId.get("tabAccounts").classList.contains("is-filter-active"), false);
  assert.equal(byId.get("accountsSearchInput").value, "");
  assert.equal(byId.get("filterChipAll").getAttribute("aria-pressed"), "true");

  sandbox.saveReorderedList(byId.get("listClaude"));
  assert.equal(apiCalls.filter((c) => c.url === "/agent-lb/api/accounts/reorder").length, 1);
});

test("QACC-36-01: selectAllPoolCheckboxes includes #listGrok, skips filtered-out and hidden-provider cards, and quick actions are contextual", async () => {
  const { sandbox, byId, buttonClicks, getTestFleetCalls, loadMuseWithPayload } = createQuickAccessSandbox();

  sandbox.render({
    accounts: [
      { name: "c1", provider: "anthropic", quota: { unified5h: 0.1 } },
      { name: "c2", provider: "anthropic", unavailable: "auth" },
      { name: "x1", provider: "codex", quota: { unified5h: 0.1 } },
      { name: "g1", provider: "grok", quota: { unified5h: 0.1 } },
    ],
    sessions: {},
  });
  sandbox.agyData = {
    visible: true,
    enabled: true,
    accounts: [{ id: "a1", email: "a1@g.co", enabled: true }],
    events: [],
    queue: [],
  };
  sandbox.renderAgyAccounts(sandbox.agyData.accounts);
  await loadMuseWithPayload({
    ok: true,
    enabled: true,
    regions: {},
    accounts: [{ name: "m1", state: "healthy" }],
  });

  // Bulk bar starts hidden with 0 selected
  assert.equal(byId.get("bulkActionsBar").classList.contains("is-hidden"), true);

  // Filter by 'expired' (only c2 visible), then Select All -> only c2 selected!
  byId.get("filterChipExpired").click();
  byId.get("btnBulkSelectAll").click();
  assert.equal(byId.get("bulkActionsBar").classList.contains("is-hidden"), false);
  assert.equal(sandbox.__bulkSelectedCount, 1);
  assert.equal(byId.get("listClaude").children[0].querySelector(".bulk-account-chk").checked, false);
  assert.equal(byId.get("listClaude").children[1].querySelector(".bulk-account-chk").checked, true);
  assert.equal(byId.get("listGrok").children[0].querySelector(".bulk-account-chk").checked, false);

  // Clear filters and clear bulk selection -> Select All on 'all' selects c1, c2, x1, AND g1 (never AGY)
  byId.get("btnClearAccountsFilters").click();
  byId.get("btnBulkClear").click();
  assert.equal(byId.get("bulkActionsBar").classList.contains("is-hidden"), true);
  byId.get("btnBulkSelectAll").click();
  assert.equal(sandbox.__bulkSelectedCount, 4);
  assert.equal(byId.get("listGrok").children[0].querySelector(".bulk-account-chk").checked, true);
  const agyChk = byId.get("listAgy").querySelector(".bulk-account-chk");
  assert.equal(agyChk.checked, false);

  // Single-provider Grok sub-tab -> Select All only selects Grok (1 account)
  byId.get("btnBulkClear").click();
  byId.get("subtabProviderGrok").click();
  byId.get("btnBulkSelectAll").click();
  assert.equal(sandbox.__bulkSelectedCount, 1);

  // Contextual quick actions: Add & Check Limits follow active sub-tab
  byId.get("subtabProviderAll").click();
  byId.get("btnQuickAddAccount").click();
  byId.get("subtabProviderCodex").click();
  byId.get("btnQuickAddAccount").click();
  byId.get("subtabProviderAgy").click();
  byId.get("btnQuickAddAccount").click();
  byId.get("subtabProviderGrok").click();
  byId.get("btnQuickAddAccount").click();
  byId.get("subtabProviderMuse").click();
  byId.get("btnQuickAddAccount").click();
  assert.deepEqual(buttonClicks, ["btnAddClaudeCol", "btnAddCodexCol", "btnAgyLogin", "btnAddGrokCol", "btnMuseAdd"]);

  byId.get("btnQuickCheckLimits").click();
  assert.ok(buttonClicks.includes("btnMuseCheckAll"));
  byId.get("subtabProviderClaude").click();
  byId.get("btnQuickCheckLimits").click();
  await Promise.resolve();
  assert.equal(getTestFleetCalls(), 1);
});
