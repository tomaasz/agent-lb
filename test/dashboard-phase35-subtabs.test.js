import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { renderDashboardHtml } from "../src/dashboard.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const UI_EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/gu;

function createDomSandbox({ initialProvider = null, lang = "pl" } = {}) {
  const byId = new Map();
  const storage = new Map();
  if (initialProvider !== null) storage.set("agentlb-accounts-provider", initialProvider);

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
      click() {
        for (const fn of listeners.get("click") || []) fn({ stopPropagation() {}, preventDefault() {}, currentTarget: node, target: node });
      },
      dispatchKey(key) {
        let prevented = false;
        const ev = {
          key,
          target: node,
          currentTarget: node,
          preventDefault() { prevented = true; },
          stopPropagation() {},
        };
        for (const fn of listeners.get("keydown") || []) fn(ev);
        return prevented;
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
            if (
              (sel.startsWith(".") && ch.classList.contains(sel.slice(1)))
              || (sel.startsWith("#") && ch.getAttribute("id") === sel.slice(1))
              || (sel === '[role="tab"]' && ch.getAttribute("role") === "tab")
              || (sel === "details[data-details-id]" && ch.tagName === "DETAILS" && ch.getAttribute("data-details-id") !== null)
            ) {
              out.push(ch);
            }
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
        if (node.children.length === 0) return node._text;
        return node._text + node.children.map((c) => c.textContent || c.nodeValue || "").join("");
      },
      set textContent(v) {
        node._text = String(v ?? "");
        node.children = [];
      },
    };
    if (id) node.setAttribute("id", id);
    return node;
  }

  const doc = {
    activeElement: null,
    documentElement: { lang, setAttribute() {}, dataset: {} },
    body: makeNode("body"),
    createElement(tag) { return makeNode(tag); },
    createTextNode(text) {
      return { nodeType: 3, nodeValue: String(text ?? ""), textContent: String(text ?? ""), parentNode: null };
    },
    getElementById(id) { return byId.get(id) || null; },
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
  const subtabsBar = makeNode("div", "providerSubTabs");
  subtabsBar.setAttribute("role", "tablist");
  const providers = [
    ["all", "subtabProviderAll", "subtabCountAll", "subtabIssueAll"],
    ["claude", "subtabProviderClaude", "subtabCountClaude", "subtabIssueClaude"],
    ["codex", "subtabProviderCodex", "subtabCountCodex", "subtabIssueCodex"],
    ["agy", "subtabProviderAgy", "subtabCountAgy", "subtabIssueAgy"],
    ["grok", "subtabProviderGrok", "subtabCountGrok", "subtabIssueGrok"],
    ["muse", "subtabProviderMuse", "subtabCountMuse", "subtabIssueMuse"],
  ];
  const tabButtons = {};
  for (const [prov, btnId, countId, issueId] of providers) {
    const btn = makeNode("button", btnId);
    btn.classList.add("provider-subtab");
    btn.setAttribute("role", "tab");
    btn.setAttribute("data-provider-tab", prov);
    btn.setAttribute("aria-selected", prov === "all" ? "true" : "false");
    btn.setAttribute("tabindex", prov === "all" ? "0" : "-1");
    if (prov === "all") btn.classList.add("active");
    const cnt = makeNode("span", countId);
    cnt.classList.add("provider-subtab-count");
    cnt.textContent = "0";
    const iss = makeNode("span", issueId);
    iss.classList.add("provider-subtab-issue");
    iss.classList.add("is-hidden");
    btn.appendChild(cnt);
    btn.appendChild(iss);
    subtabsBar.appendChild(btn);
    tabButtons[prov] = btn;
  }

  const accountsGrid = makeNode("div", "accountsGrid");
  accountsGrid.classList.add("dashboard-grid");
  const colAgy = makeNode("div", "colAgy");
  accountsGrid.appendChild(colAgy);
  const listClaude = makeNode("div", "listClaude");
  const listCodex = makeNode("div", "listCodex");
  const listAgy = makeNode("div", "listAgy");
  const listGrok = makeNode("div", "listGrok");
  accountsGrid.appendChild(listClaude);
  accountsGrid.appendChild(listCodex);
  accountsGrid.appendChild(listAgy);
  accountsGrid.appendChild(listGrok);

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

  const summary = makeNode("div", "summary");
  const activeProvidersBar = makeNode("div", "activeProvidersBar");
  const keybox = makeNode("div", "keybox");
  keybox.style.display = "none";
  const accountsHeadingTitle = makeNode("h2", "accountsHeadingTitle");
  const fProject = makeNode("select", "fProject");
  const fClient = makeNode("select", "fClient");
  const routesWrap = makeNode("div", "routesWrap");
  const routes = makeNode("tbody", "routes");
  const routesSummaryChips = makeNode("div", "routesSummaryChips");
  const routesDetails = makeNode("details", "routesDetails");
  const clients = makeNode("div", "clients");
  const usageDimensions = makeNode("div", "usageDimensions");
  const sessionsWrap = makeNode("div", "sessionsWrap");
  const sessions = makeNode("tbody", "sessions");
  const sessionCount = makeNode("span", "sessionCount");
  const dimensionsWrap = makeNode("div", "dimensionsWrap");

  tabAccounts.appendChild(subtabsBar);
  tabAccounts.appendChild(accountsGrid);
  tabAccounts.appendChild(museFleetSection);
  doc.body.appendChild(summary);
  doc.body.appendChild(activeProvidersBar);
  doc.body.appendChild(keybox);
  doc.body.appendChild(accountsHeadingTitle);
  doc.body.appendChild(fProject);
  doc.body.appendChild(fClient);
  doc.body.appendChild(routesWrap);
  doc.body.appendChild(routes);
  doc.body.appendChild(routesSummaryChips);
  doc.body.appendChild(routesDetails);
  doc.body.appendChild(clients);
  doc.body.appendChild(usageDimensions);
  doc.body.appendChild(dimensionsWrap);
  doc.body.appendChild(sessionsWrap);
  doc.body.appendChild(sessions);
  doc.body.appendChild(sessionCount);
  doc.body.appendChild(tabAccounts);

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
    Promise,
    Set,
    Map,
    RegExp,
    encodeURIComponent,
    setTimeout(_fn) { return 0; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    document: doc,
    window: {
      __agentLbFocusGuard: null,
      confirm() { return true; },
      prompt() { return null; },
      addEventListener() {},
      location: { pathname: "/agent-lb/dashboard" },
    },
    navigator: {},
    localStorage: {
      getItem(k) { return storage.has(k) ? storage.get(k) : null; },
      setItem(k, v) { storage.set(k, String(v)); },
      removeItem(k) { storage.delete(k); },
    },
    fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, accounts: [], models: [] }) }),
    POLL_MS: 5000,
    UNAVAILABLE_TEXT: { error: "error", auth: "auth", quota: "quota" },
    dashboardAuthed: true,
    dashboardRole: "admin",
    pollGeneration: 1,
    lastStatus: null,
    draggedCard: null,
    timer: null,
    accountDetails: { refresh() {} },
    problems() { return []; },
    routeRows() { return []; },
    scopedWeeklyRows() { return []; },
    accountTokens() { return {}; },
    sessionRows() { return []; },
    filterSessionRows(r) { return r; },
    sortRows(r) { return r; },
    uniqSorted() { return []; },
    bindAccountDetailsCard() {},
    copyToClipboard() {},
    doConsumeResetCredit() {},
    doExportAccount() {},
    doProbeAccountQuota() {},
    doRemoveAccount() {},
    doToggleDisabled() {},
    isQuickAccountTestRunning() { return false; },
    openAccountUsageModal() {},
    poll() {},
    renderClientKeys() {},
    routeRetryPending() {},
    runQuickAccountTest() {},
    startReLogin() {},
    updateTestModelsAndAccounts() {},
    agyStartLogin() {},
    loadTestModels() {},
    showKeybox() {},
    switchMainTab() {},
    selectTab() {},
    routeModalOpened() {},
    routeModalClosed() {},
    stationCanUseAgylb() { return false; },
    workstationSetupCommand() { return ""; },
    apiCall() { return Promise.resolve({ ok: true }); },
  };
  sandbox.window.document = doc;

  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const accSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/02-accounts-ui.js"), "utf8");
  const authSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/03-auth-and-actions.js"), "utf8");
  const agySrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/04-agy.js"), "utf8");
  const museSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/09b-muse.js"), "utf8");

  vm.createContext(sandbox);
  // Load in exact browser order: 01 -> 02 -> 03 -> 04 -> 09b
  vm.runInContext(`${i18nSrc}\n${accSrc}\n${authSrc}\n${agySrc}\n${museSrc}\nthis.__museMod = museFleetModule;`, sandbox);
  sandbox.dashboardAuthed = true;

  return {
    sandbox,
    doc,
    byId,
    storage,
    tabAccounts,
    subtabsBar,
    tabButtons,
    accountsGrid,
    museFleetSection,
  };
}

test("ACC-35-02 static: template.html renders #providerSubTabs tablist above #bulkActionsBar and #accountsGrid without touching #accountsGrid columns", () => {
  const tpl = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");
  const html = renderDashboardHtml();

  const tabAccountsIdx = tpl.indexOf('id="tabAccounts"');
  const subtabsIdx = tpl.indexOf('id="providerSubTabs"');
  const bulkIdx = tpl.indexOf('id="bulkActionsBar"');
  const gridIdx = tpl.indexOf('id="accountsGrid"');
  assert.ok(tabAccountsIdx > 0 && subtabsIdx > tabAccountsIdx, "#providerSubTabs must sit inside #tabAccounts");
  assert.ok(subtabsIdx < bulkIdx && bulkIdx < gridIdx, "#providerSubTabs must sit above #bulkActionsBar and #accountsGrid");

  const block = tpl.slice(subtabsIdx - 40, bulkIdx);
  assert.match(block, /role="tablist"/);
  assert.match(block, /data-i18n-aria-label="providerSubTabsAriaLabel"/);
  assert.ok(!/style\s*=/i.test(block), "#providerSubTabs must have zero inline style=");
  assert.ok(!/<form\b/i.test(block), "#providerSubTabs must have zero <form>");
  assert.equal(block.match(UI_EMOJI_RE), null, "#providerSubTabs must have zero raw Unicode emoji");

  for (const [prov, btnId, countId, issueId] of [
    ["all", "subtabProviderAll", "subtabCountAll", "subtabIssueAll"],
    ["claude", "subtabProviderClaude", "subtabCountClaude", "subtabIssueClaude"],
    ["codex", "subtabProviderCodex", "subtabCountCodex", "subtabIssueCodex"],
    ["agy", "subtabProviderAgy", "subtabCountAgy", "subtabIssueAgy"],
    ["grok", "subtabProviderGrok", "subtabCountGrok", "subtabIssueGrok"],
    ["muse", "subtabProviderMuse", "subtabCountMuse", "subtabIssueMuse"],
  ]) {
    assert.match(block, new RegExp(`id="${btnId}"[^>]*data-provider-tab="${prov}"`));
    assert.match(block, new RegExp(`id="${countId}"`));
    assert.match(block, new RegExp(`id="${issueId}"`));
  }

  // Preserved #accountsGrid column order and #listAgy structure
  const colClaude = html.indexOf('id="colClaude"');
  const colCodex = html.indexOf('id="colCodex"');
  const colAgy = html.indexOf('id="colAgy"');
  const colGrok = html.indexOf('id="colGrok"');
  assert.ok(colClaude < colCodex && colCodex < colAgy && colAgy < colGrok);
  assert.match(html, /<div class="account-list" id="listAgy" data-provider="agy"><\/div>/);
});

test("ACC-35-02 static: styles.css implements tokenized #providerSubTabs, single-provider grid, .provider-filter-hidden, and <=1024/<=640 rules", () => {
  const css = fs.readFileSync(path.join(ROOT, "src/dashboard/styles.css"), "utf8");
  assert.match(css, /\.status-dot-grok\s*\{\s*background:\s*var\(--provider-grok\);\s*\}/);
  assert.match(css, /\.status-dot-muse\s*\{\s*background:\s*var\(--accent\);\s*\}/);
  assert.match(css, /\.provider-subtabs\b/);
  assert.match(css, /\.provider-subtab\b/);
  assert.match(css, /\.provider-filter-hidden\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(css, /#tabAccounts\.provider-view-single\s+#accountsGrid[\s\S]*grid-template-columns:\s*1fr;/);
  assert.match(css, /#tabAccounts\.provider-view-single\s+\.account-list\s*\{[\s\S]*repeat\(auto-fill,\s*minmax\(320px,\s*1fr\)\)/);
  assert.match(css, /#tabAccounts\.provider-view-single\s+#listAgy\s*>\s*\.agy-pool-check\s*\{\s*justify-self:\s*start;\s*\}/);

  const mqMatches = css.match(/@media\s*\(\s*max-width:\s*(\d+)px\s*\)/g) || [];
  assert.deepEqual(mqMatches.map((m) => m.match(/\d+/)[0]), ["1280", "1024", "640"]);

  const mq640 = css.slice(css.indexOf("@media (max-width: 640px)"));
  assert.match(mq640, /\.provider-subtab\s*\{\s*min-height:\s*44px;\s*\}/);
  assert.match(mq640, /#tabAccounts\.provider-view-single\s+\.account-list\s*\{\s*grid-template-columns:\s*1fr;\s*\}/);
});

test("ACC-35-02 static: 01-i18n.js has PL/EN parity for provider sub-tab keys with zero emoji", () => {
  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const sb = {
    document: { documentElement: { setAttribute() {}, lang: "pl" }, querySelectorAll() { return []; }, getElementById() { return null; } },
    localStorage: { getItem() { return null; }, setItem() {} },
  };
  vm.createContext(sb);
  vm.runInContext(`${i18nSrc}\nthis.__I18N = I18N;`, sb);
  const plKeys = Object.keys(sb.__I18N.pl).sort();
  const enKeys = Object.keys(sb.__I18N.en).sort();
  assert.deepEqual(plKeys, enKeys);

  for (const k of [
    "providerSubTabsAriaLabel",
    "providerSubTabAll",
    "providerSubTabClaude",
    "providerSubTabCodex",
    "providerSubTabAgy",
    "providerSubTabGrok",
    "providerSubTabMuse",
    "providerIssueSummaryTitle",
    "providerIssueAuth401",
    "providerIssueLimit100",
    "providerIssueMissingGd",
    "providerIssueTosBan",
  ]) {
    assert.ok(sb.__I18N.pl[k] && sb.__I18N.en[k], `Missing i18n key ${k}`);
    assert.equal(sb.__I18N.pl[k].match(UI_EMOJI_RE), null, `PL key ${k} has emoji`);
    assert.equal(sb.__I18N.en[k].match(UI_EMOJI_RE), null, `EN key ${k} has emoji`);
  }
});

test("ACC-35-02 runtime: selectProviderSubTab persists to localStorage, toggles classes without clobbering .is-hidden, and supports keyboard arrows", () => {
  const { sandbox, storage, tabAccounts, tabButtons, accountsGrid, museFleetSection } = createDomSandbox({ initialProvider: "invalid-value" });

  // Invalid stored value defaults to 'all'
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "all");
  assert.equal(tabAccounts.classList.contains("provider-view-single"), false);
  assert.equal(tabButtons.all.getAttribute("aria-selected"), "true");
  assert.equal(tabButtons.all.getAttribute("tabindex"), "0");

  // Select 'claude' -> hides #museFleetSection via .provider-filter-hidden, leaves .is-hidden untouched
  tabButtons.claude.click();
  assert.equal(storage.get("agentlb-accounts-provider"), "claude");
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "claude");
  assert.equal(tabAccounts.classList.contains("provider-view-single"), true);
  assert.equal(tabButtons.claude.getAttribute("aria-selected"), "true");
  assert.equal(tabButtons.claude.getAttribute("tabindex"), "0");
  assert.equal(tabButtons.all.getAttribute("aria-selected"), "false");
  assert.equal(tabButtons.all.getAttribute("tabindex"), "-1");
  assert.equal(accountsGrid.classList.contains("provider-filter-hidden"), false);
  assert.equal(museFleetSection.classList.contains("provider-filter-hidden"), true);
  assert.equal(museFleetSection.classList.contains("is-hidden"), true);

  // Select 'muse' -> hides #accountsGrid via .provider-filter-hidden
  sandbox.selectProviderSubTab("muse");
  assert.equal(storage.get("agentlb-accounts-provider"), "muse");
  assert.equal(accountsGrid.classList.contains("provider-filter-hidden"), true);
  assert.equal(museFleetSection.classList.contains("provider-filter-hidden"), false);

  // ArrowLeft from 'muse' skips hidden tabs if any, lands on 'grok'
  tabButtons.muse.dispatchKey("ArrowLeft");
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "grok");
  assert.equal(storage.get("agentlb-accounts-provider"), "grok");

  // Select 'all' -> restores clean default
  tabButtons.all.click();
  assert.equal(storage.get("agentlb-accounts-provider"), "all");
  assert.equal(tabAccounts.classList.contains("provider-view-single"), false);
  assert.equal(accountsGrid.classList.contains("provider-filter-hidden"), false);
  assert.equal(museFleetSection.classList.contains("provider-filter-hidden"), false);
});

test("ACC-35-02 runtime: boot persistence keeps 'muse' until museUpdated arrives, then falls back only if disabled+empty", () => {
  const { sandbox, storage, tabAccounts, tabButtons, accountsGrid } = createDomSandbox({ initialProvider: "muse" });

  // Before first museUpdated snapshot, 'muse' MUST survive without premature fallback
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "muse");
  assert.equal(storage.get("agentlb-accounts-provider"), "muse");
  assert.equal(accountsGrid.classList.contains("provider-filter-hidden"), true);
  assert.equal(tabButtons.muse.classList.contains("is-hidden"), false);

  // Calling render() before museUpdated arrives still preserves 'muse'
  sandbox.render({ accounts: [{ name: "c1", provider: "anthropic" }], sessions: {} });
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "muse");
  assert.equal(storage.get("agentlb-accounts-provider"), "muse");

  // Now Muse reports disabled with 0 accounts -> hides #subtabProviderMuse and falls back to 'all'
  sandbox.emitDashboardHook("museUpdated", { enabled: false, accounts: [] });
  assert.equal(tabButtons.muse.classList.contains("is-hidden"), true);
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "all");
  assert.equal(storage.get("agentlb-accounts-provider"), "all");
  assert.equal(accountsGrid.classList.contains("provider-filter-hidden"), false);
});

test("ACC-35-02 runtime: computeProviderSubtabStats and live badges aggregate 401, 100%, missing GD, and ToS ban across all 5 providers", () => {
  const { sandbox, byId } = createDomSandbox();

  const status = {
    accounts: [
      { name: "c1", provider: "anthropic", status: "error", lastError: { status: 401 } },
      { name: "c2", provider: "anthropic", quota: { unified5h: 1.0 } },
      { name: "c3", provider: "anthropic", quota: { unified5h: 0.2 } },
      { name: "x1", provider: "codex", deadRefreshToken: true },
      { name: "x2", provider: "codex", unavailable: "spend-limit" },
      { name: "g1", provider: "grok", quota: { tokensLimit: 100, tokensRemaining: 0 } },
    ],
    sessions: {},
  };

  sandbox.agyData = {
    visible: true,
    enabled: true,
    accounts: [
      { id: "a1", email: "ban@g.co", enabled: true, diagnostics: { routingStatus: "tos_violation" } },
      { id: "a2", email: "lim@g.co", enabled: true, status: "quota", quotaSummary: { exhausted: true } },
      { id: "a3", email: "ok@g.co", enabled: true },
    ],
  };

  const musePayload = {
    enabled: true,
    accounts: [
      { name: "m1", state: "login_required", googleDriveConnected: false },
      { name: "m2", state: "token_limited", usage: { weeklyUsedPct: 100 } },
      { name: "m3", state: "healthy", googleDriveConnected: true },
    ],
  };

  sandbox.render(status);
  sandbox.emitDashboardHook("museUpdated", musePayload);

  assert.equal(byId.get("subtabCountClaude").textContent, "3");
  assert.equal(byId.get("subtabIssueClaude").textContent, "2");
  assert.equal(byId.get("subtabIssueClaude").classList.contains("is-hidden"), false);

  assert.equal(byId.get("subtabCountCodex").textContent, "2");
  assert.equal(byId.get("subtabIssueCodex").textContent, "2");

  assert.equal(byId.get("subtabCountAgy").textContent, "3");
  assert.equal(byId.get("subtabIssueAgy").textContent, "2");
  assert.match(byId.get("subtabIssueAgy").title, /ban ToS/);

  assert.equal(byId.get("subtabCountGrok").textContent, "1");
  assert.equal(byId.get("subtabIssueGrok").textContent, "1");

  assert.equal(byId.get("subtabCountMuse").textContent, "3");
  assert.equal(byId.get("subtabIssueMuse").textContent, "2");
  assert.match(byId.get("subtabIssueMuse").title, /brak GD/);

  assert.equal(byId.get("subtabCountAll").textContent, "12");
  assert.equal(byId.get("subtabIssueAll").textContent, "9");

  // Language switch updates tooltips in EN
  sandbox.setLang("en");
  assert.match(byId.get("subtabIssueMuse").title, /missing GD/);
  assert.match(byId.get("subtabIssueAgy").title, /ToS ban/);
});

test("ACC-35-02 runtime: applyAgyVisibility(false) and renderMusePayload branches emit hooks and handle no-agy / empty Muse fallbacks", async () => {
  const { sandbox, storage, tabAccounts, tabButtons, byId } = createDomSandbox({ initialProvider: "agy" });

  assert.equal(tabAccounts.getAttribute("data-active-provider"), "agy");

  // 1. no-agy via applyAgyVisibility(false)
  sandbox.applyAgyVisibility(false);
  assert.equal(tabButtons.agy.classList.contains("is-hidden"), true);
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "all");
  assert.equal(storage.get("agentlb-accounts-provider"), "all");

  // Restoring AGY visibility un-hides #subtabProviderAgy
  sandbox.applyAgyVisibility(true);
  assert.equal(tabButtons.agy.classList.contains("is-hidden"), false);

  // 2. renderMusePayload in all 3 branches:
  // Branch A: enabled + populated -> shows Muse tab & counts
  sandbox.apiCall = () => Promise.resolve({
    ok: true,
    enabled: true,
    regions: {},
    accounts: [{ name: "m1", state: "vpn_unavailable", googleDriveConnected: false }],
  });
  sandbox.loadMuseFleet();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(tabButtons.muse.classList.contains("is-hidden"), false);
  assert.equal(byId.get("subtabCountMuse").textContent, "1");
  assert.equal(byId.get("subtabIssueMuse").textContent, "1");

  // Switch to muse tab
  sandbox.selectProviderSubTab("muse");
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "muse");

  // Branch B: enabled + 0 accounts -> keeps Muse tab visible, clears count/issue to 0
  sandbox.apiCall = () => Promise.resolve({
    ok: true,
    enabled: true,
    regions: {},
    accounts: [],
  });
  sandbox.loadMuseFleet();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(tabButtons.muse.classList.contains("is-hidden"), false);
  assert.equal(byId.get("subtabCountMuse").textContent, "0");
  assert.equal(byId.get("subtabIssueMuse").classList.contains("is-hidden"), true);
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "muse");

  // Branch C: !enabled && 0 accounts -> hides Muse tab and falls back to 'all'
  sandbox.apiCall = () => Promise.resolve({
    ok: true,
    enabled: false,
    regions: {},
    accounts: [],
  });
  sandbox.loadMuseFleet();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(tabButtons.muse.classList.contains("is-hidden"), true);
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "all");
  assert.equal(storage.get("agentlb-accounts-provider"), "all");
});

test("ACC-35-02 runtime: logout hook resets transient AGY/Muse snapshots without wiping localStorage, and 02-accounts-ui.js runs standalone", () => {
  const { sandbox, storage, tabButtons, tabAccounts } = createDomSandbox({ initialProvider: "claude" });

  sandbox.emitDashboardHook("agyVisibility", { visible: false });
  assert.equal(tabButtons.agy.classList.contains("is-hidden"), true);
  sandbox.emitDashboardHook("museUpdated", { enabled: true, accounts: [{ name: "m1", state: "healthy" }] });
  assert.equal(tabButtons.muse.classList.contains("is-hidden"), false);

  // Logout resets transient visibility state while keeping user's saved tab preference
  sandbox.emitDashboardHook("logout");
  assert.equal(tabButtons.agy.classList.contains("is-hidden"), false);
  assert.equal(tabButtons.muse.classList.contains("is-hidden"), true);
  assert.equal(tabAccounts.getAttribute("data-active-provider"), "claude");
  assert.equal(storage.get("agentlb-accounts-provider"), "claude");

  // Standalone 02-accounts-ui.js (without 03/04/09b) computes AGY stats inline without agyAvailable
  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const accSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/02-accounts-ui.js"), "utf8");
  const sb = {
    document: {
      documentElement: { lang: "pl", setAttribute() {}, dataset: {} },
      getElementById() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      createElement() { return { className: "", style: {}, children: [], appendChild() {}, setAttribute() {}, addEventListener() {} }; },
      createTextNode(t) { return { textContent: t }; },
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    POLL_MS: 5000,
    UNAVAILABLE_TEXT: {},
    lastStatus: null,
    agyData: null,
    accountDetails: null,
  };
  vm.createContext(sb);
  vm.runInContext(`${i18nSrc}\n${accSrc}`, sb);
  const stats = sb.computeProviderSubtabStats(
    { accounts: [] },
    { visible: true, accounts: [{ id: "a1", enabled: true, modelQuotas: { "gemini-pro": 9999999999999 }, available: false }] },
    null,
  );
  assert.equal(stats.agy.count, 1);
  assert.equal(stats.agy.limit100, 1);
  assert.equal(stats.agy.issues, 1);
});
