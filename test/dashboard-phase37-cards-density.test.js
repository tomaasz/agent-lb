import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { renderDashboardHtml } from "../src/dashboard.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const UI_EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/gu;

function createPhase37Sandbox({ lang = "pl", role = "admin", initialDensity = null } = {}) {
  const byId = new Map();
  const storage = new Map();
  if (initialDensity !== null) storage.set("agentlb-accounts-density", initialDensity);
  const apiCalls = [];
  const notes = [];

  function matchesSelector(node, sel) {
    if (!node || !node.classList || !sel) return false;
    if (sel === ".card.draggable") return node.classList.contains("card") && node.classList.contains("draggable");
    if (sel === ".drag-over-top, .drag-over-bottom") {
      return node.classList.contains("drag-over-top") || node.classList.contains("drag-over-bottom");
    }
    if (sel === "details[data-details-id]") {
      return node.tagName === "DETAILS" && node.getAttribute("data-details-id") !== null;
    }
    if (sel === "[data-focus-id]") return node.getAttribute("data-focus-id") !== null;
    if (sel === '[role="menu"]') return node.getAttribute("role") === "menu";
    if (sel === '[role="tab"]') return node.getAttribute("role") === "tab";
    if (sel === "[data-status-filter]") return node.getAttribute("data-status-filter") !== null;
    if (sel.startsWith(".")) return node.classList.contains(sel.slice(1));
    if (sel.startsWith("#")) return node.getAttribute("id") === sel.slice(1);
    if (/^[a-z0-9-]+$/i.test(sel)) return node.tagName === sel.toUpperCase();
    return false;
  }

  function matchesAnySelector(node, selectorList) {
    for (const rawPart of String(selectorList || "").split(",")) {
      const part = rawPart.trim();
      if (!part) continue;
      if (node.tagName === part.toUpperCase()) return true;
      if (matchesSelector(node, part)) return true;
    }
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
      closest(selectorList) {
        let cur = node;
        while (cur) {
          if (matchesAnySelector(cur, selectorList)) return cur;
          cur = cur.parentNode || null;
        }
        return null;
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

  const btnDensityCompact = makeNode("button", "btnDensityCompact");
  btnDensityCompact.classList.add("density-btn");
  btnDensityCompact.setAttribute("data-density", "compact");
  btnDensityCompact.setAttribute("aria-pressed", "false");
  const btnDensityDetailed = makeNode("button", "btnDensityDetailed");
  btnDensityDetailed.classList.add("density-btn");
  btnDensityDetailed.classList.add("active");
  btnDensityDetailed.setAttribute("data-density", "detailed");
  btnDensityDetailed.setAttribute("aria-pressed", "true");
  tabAccounts.appendChild(btnDensityCompact);
  tabAccounts.appendChild(btnDensityDetailed);

  const accountsGrid = makeNode("div", "accountsGrid");
  const colClaude = makeNode("div", "colClaude");
  const listClaude = makeNode("div", "listClaude");
  listClaude.setAttribute("data-provider", "anthropic");
  colClaude.appendChild(listClaude);
  const colCodex = makeNode("div", "colCodex");
  const listCodex = makeNode("div", "listCodex");
  listCodex.setAttribute("data-provider", "codex");
  colCodex.appendChild(listCodex);
  const colAgy = makeNode("div", "colAgy");
  const listAgy = makeNode("div", "listAgy");
  listAgy.setAttribute("data-provider", "agy");
  colAgy.appendChild(listAgy);
  const colGrok = makeNode("div", "colGrok");
  const listGrok = makeNode("div", "listGrok");
  listGrok.setAttribute("data-provider", "grok");
  colGrok.appendChild(listGrok);
  accountsGrid.appendChild(colClaude);
  accountsGrid.appendChild(colCodex);
  accountsGrid.appendChild(colAgy);
  accountsGrid.appendChild(colGrok);
  tabAccounts.appendChild(accountsGrid);

  const museSection = makeNode("section", "museFleetSection");
  const listMuse = makeNode("div", "listMuse");
  const countMuse = makeNode("span", "countMuse");
  const museVpnPills = makeNode("div", "museVpnPills");
  const museLoginBanner = makeNode("div", "museLoginBanner");
  museSection.appendChild(countMuse);
  museSection.appendChild(museVpnPills);
  museSection.appendChild(museLoginBanner);
  museSection.appendChild(listMuse);
  tabAccounts.appendChild(museSection);

  for (const id of [
    "countClaude",
    "countCodex",
    "countAgy",
    "countGrok",
    "colActiveClaude",
    "colActiveCodex",
    "colActiveAgy",
    "selAgyTierRouting",
    "btnAgyLiveVerifyPool",
    "btnAgyRemoveBanned",
    "btnAgyRemoveBannedLabel",
    "accountsSearchInput",
    "btnAccountsSearchClear",
    "accountsStatusFilters",
    "accountsFilterEmpty",
    "accountsDragHint",
  ]) {
    tabAccounts.appendChild(makeNode("div", id));
  }

  const hooks = new Map();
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
    isFinite,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    confirm: () => true,
    localStorage: {
      getItem(k) {
        return storage.has(k) ? storage.get(k) : null;
      },
      setItem(k, v) {
        storage.set(k, String(v));
      },
      removeItem(k) {
        storage.delete(k);
      },
    },
    document: doc,
    window: { prompt: () => null, confirm: () => true },
    navigator: {},
    POLL_MS: 5000,
    UNAVAILABLE_TEXT: { error: "Error", quota: "Quota" },
    accountDetails: { open() {}, refresh() {} },
    accountTokens: (u) => (u && u.totalTokens) || 0,
    agyRouteRow: () => null,
    apiCall: (url, method, body) => {
      apiCalls.push({ url, method, body });
      return Promise.resolve({ ok: true });
    },
    bindAccountDetailsCard() {},
    copyToClipboard() {},
    currentLang: lang,
    dashboardAuthed: true,
    dashboardRole: role,
    doConsumeResetCredit() {},
    doExportAccount() {},
    doProbeAccountQuota() {},
    doRemoveAccount() {},
    doTestFleet: () => Promise.resolve(),
    doToggleDisabled() {},
    emitDashboardHook(ev, payload) {
      for (const fn of hooks.get(ev) || []) fn(payload);
    },
    registerDashboardHook(ev, fn) {
      if (!hooks.has(ev)) hooks.set(ev, []);
      hooks.get(ev).push(fn);
    },
    filterSessionRows: () => [],
    isQuickAccountTestRunning: () => false,
    lastStatus: { accounts: [], currentByProvider: {} },
    loadTestModels() {},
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
    setBtnIconLabel() {},
    sortRows: (r) => r,
    sortState: {},
    startReLogin() {},
    uniqSorted: (a) => a,
    updateTestModelsAndAccounts() {},
    updateFixAllExpiredButton() {},
    clearVolatileSecrets() {},
    showKeybox() {},
    openModal() {},
    closeModal() {},
    registerModalDismissHandler() {},
    pollGeneration: 1,
    advanceReloginQueue() {},
    clearReloginQueue() {},
    getReloginQueueToken: () => null,
    isReloginQueueAdvancing: () => false,
  };
  sandbox.window.document = doc;
  sandbox.window.localStorage = sandbox.localStorage;

  vm.createContext(sandbox);
  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const accountsUiSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/02-accounts-ui.js"), "utf8");
  const agySrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/04-agy.js"), "utf8");
  const museSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/09b-muse.js"), "utf8");

  vm.runInContext(
    `${i18nSrc}\n${accountsUiSrc}\n${agySrc}\n${museSrc}\nthis.__museMod = museFleetModule;`,
    sandbox,
  );

  return {
    sandbox,
    doc,
    byId,
    storage,
    apiCalls,
    notes,
    tabAccounts,
    listClaude,
    listCodex,
    listAgy,
    listGrok,
    listMuse,
  };
}

function collectAll(root, pred, out = []) {
  if (!root) return out;
  if (pred(root)) out.push(root);
  for (const ch of root.children || []) collectAll(ch, pred, out);
  return out;
}

test("Phase 37 static: template, CSS tokens/breakpoints/viewer-hide, I18N parity & zero emoji, and 04-agy routing marker", () => {
  const html = renderDashboardHtml();
  const templateHtml = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");
  const stylesCss = fs.readFileSync(path.join(ROOT, "src/dashboard/styles.css"), "utf8");
  const agySrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/04-agy.js"), "utf8");
  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");

  assert.match(templateHtml, /id="accountsDensityToggle"/);
  assert.match(templateHtml, /id="btnDensityCompact"[^>]*data-density="compact"/);
  assert.match(templateHtml, /id="btnDensityDetailed"[^>]*data-density="detailed"/);
  assert.equal(UI_EMOJI_RE.test(templateHtml), false, "template.html must contain zero raw Unicode UI emojis");
  UI_EMOJI_RE.lastIndex = 0;

  assert.ok(stylesCss.includes(".is-viewer-mode .card-more-menu"), "styles.css must hide .card-more-menu in viewer mode");
  assert.ok(stylesCss.includes(".card-more-menu"), "styles.css must style .card-more-menu");
  assert.ok(stylesCss.includes(".accounts-density-compact"), "styles.css must style .accounts-density-compact");
  assert.ok(stylesCss.includes(".badge-source"), "styles.css must style .badge-source");
  assert.ok(agySrc.includes("// The routing table"), "04-agy.js must preserve '// The routing table' marker");
  assert.ok(html.includes("accountsDensityToggle"));

  const i18nCtx = vm.createContext({
    document: { documentElement: { setAttribute() {}, lang: "" }, querySelectorAll: () => [], getElementById: () => null },
    localStorage: { getItem: () => null, setItem() {} },
  });
  vm.runInContext(`${i18nSrc}\nthis.__I18N = I18N;`, i18nCtx);
  const plKeys = Object.keys(i18nCtx.__I18N.pl).sort();
  const enKeys = Object.keys(i18nCtx.__I18N.en).sort();
  assert.deepEqual(plKeys, enKeys, "I18N.pl and I18N.en must have 100% key parity");
  for (const lang of ["pl", "en"]) {
    for (const k of plKeys) {
      assert.equal(UI_EMOJI_RE.test(i18nCtx.__I18N[lang][k]), false, `I18N.${lang}.${k} must contain zero emojis`);
      UI_EMOJI_RE.lastIndex = 0;
    }
  }
});

test("CARD-37-01 (Pool cards): Claude/Codex/Grok move secondary actions to <details class='card-more-menu'>, keep primary on top, preserve .btn-usage-chip first in .card-meta, block dragstart, and survive poll", () => {
  const { sandbox, doc, listClaude, listCodex } = createPhase37Sandbox({ lang: "pl", role: "admin" });

  const renderSample = () => {
    sandbox.renderAccountsGrid({
      currentByProvider: { anthropic: "claude-ok", codex: "codex-auth-err" },
      accounts: [
        {
          name: "claude-ok",
          provider: "anthropic",
          type: "oauth",
          priority: 1,
          status: "ok",
          hasBackendQuota: true,
          quotaUrl: "https://api.mwapi.dev/usage",
          usage: { totalRequests: 12, totalTokens: 4500 },
        },
        {
          name: "claude-second",
          provider: "anthropic",
          type: "oauth",
          priority: 2,
          status: "ok",
          usage: { totalRequests: 3, totalTokens: 900 },
        },
        {
          name: "codex-auth-err",
          provider: "codex",
          type: "oauth",
          priority: 1,
          status: "error",
          unavailable: "error",
          lastError: { status: 401, reason: "unauthorized", error: "401 Unauthorized" },
          usage: { totalRequests: 1, totalTokens: 100 },
        },
      ],
    });
  };
  renderSample();

  const claudeOkCard = listClaude.children[0];
  const claudeSecondCard = listClaude.children[1];
  const codexErrCard = listCodex.children[0];

  // Top-level .card-actions on healthy rank-0 card: Test, Toggle, More menu (no Re-login/Export/Delete/Probe on top)
  const okActs = claudeOkCard.querySelector(".card-actions");
  const okDirectBtns = okActs.children.filter((c) => c.tagName === "BUTTON");
  assert.equal(okDirectBtns.length, 2, "Healthy rank-0 card must show strictly Test and Toggle on top");
  const okMore = okActs.children.find((c) => c.tagName === "DETAILS" && c.classList.contains("card-more-menu"));
  assert.ok(okMore, "Healthy card must include <details class='card-more-menu'>");
  assert.equal(okMore.getAttribute("data-details-id"), "anthropic:claude-ok:more");
  const okMoreBody = okMore.querySelector(".card-more-body");
  assert.ok(okMoreBody, "More menu must contain .card-more-body");
  const okMoreLabels = okMoreBody.children.map((c) => c.textContent);
  assert.ok(okMoreLabels.some((t) => t.includes("Zaloguj")), "Healthy OAuth Re-login moves into More menu");
  assert.ok(okMoreLabels.some((t) => t.includes("Sprawdź limit")), "hasBackendQuota probe moves into More menu");
  assert.ok(okMoreLabels.some((t) => t.includes("Panel")), "quotaUrl portal link moves into More menu");
  assert.ok(okMoreLabels.some((t) => t.includes("Eksportuj")), "Export moves into More menu");
  assert.ok(okMoreLabels.some((t) => t.includes("Usuń")), "Delete moves into More menu for admin");

  // Rank >= 1 keeps Move to top on top
  const secondActs = claudeSecondCard.querySelector(".card-actions");
  assert.ok(
    secondActs.children.some((c) => c.tagName === "BUTTON" && c.textContent.includes("Na górę")),
    "Rank >= 1 card must keep 'Na górę' directly in .card-actions",
  );

  // Auth-error card keeps Re-login on top and omits duplicate Re-login from More menu
  const codexActs = codexErrCard.querySelector(".card-actions");
  assert.ok(
    codexActs.children.some((c) => c.tagName === "BUTTON" && c.textContent.includes("Zaloguj")),
    "Auth-error card must keep Re-login visible in .card-actions",
  );
  const codexMoreLabels = codexErrCard.querySelector(".card-more-body").children.map((c) => c.textContent);
  assert.equal(
    codexMoreLabels.some((t) => t.includes("Zaloguj")),
    false,
    "Auth-error card must not duplicate Re-login inside More menu",
  );

  // .btn-usage-chip contract for dashboard-v23-e2e
  const firstMetaBtn = claudeOkCard.querySelector(".card-meta").querySelector("button");
  assert.ok(firstMetaBtn && firstMetaBtn.classList.contains("btn-usage-chip"), "First <button> in .card-meta must be .btn-usage-chip");

  // dragstart blocked on details, summary, .card-more-menu, [role="menu"]
  const summaryNode = okMore.querySelector("summary");
  const evOnSummary = claudeOkCard.dispatchEvent({ type: "dragstart", target: summaryNode });
  assert.equal(evOnSummary.defaultPrevented, true, "dragstart on <summary> must be prevented");
  const evOnMenu = claudeOkCard.dispatchEvent({ type: "dragstart", target: okMoreBody });
  assert.equal(evOnMenu.defaultPrevented, true, "dragstart on [role='menu'] must be prevented");
  const evOnCard = claudeOkCard.dispatchEvent({ type: "dragstart", target: claudeOkCard });
  assert.equal(evOnCard.defaultPrevented, false, "dragstart on card itself must remain allowed");

  // Open More drawer and focus survive polling re-render
  okMore.open = true;
  summaryNode.focus();
  assert.equal(doc.activeElement, summaryNode);
  renderSample();
  const rerenderedMore = listClaude.children[0].querySelector(".card-more-menu");
  assert.equal(rerenderedMore.open, true, "Open .card-more-menu must survive polling re-render");
  assert.equal(doc.activeElement, rerenderedMore.querySelector("summary"), "Focus on More summary must survive polling re-render");
});

test("CARD-37-01 (AGY & RBAC): AGY moves secondary actions to <details class='card-more-menu'>, preserves 3-child #listAgy & survival across polling, and hides menu for viewer", () => {
  const { sandbox, listAgy } = createPhase37Sandbox({ lang: "pl", role: "admin" });
  const sampleAgy = [
    {
      id: "agy-1",
      email: "agy1@example.com",
      enabled: true,
      pinned: false,
      quotaUntil: Date.now() + 60000,
      modelQuotas: {},
      usedBy: [],
    },
  ];
  sandbox.renderAgyAccounts(sampleAgy);

  assert.equal(listAgy.children.length, 3, "Idle #listAgy must preserve strictly 3 direct children");
  const agyCard = listAgy.children[2];
  const agyActs = agyCard.querySelector(".card-actions");
  assert.ok(agyActs.querySelector('[data-agy-check-account]') || agyActs.children.some((c) => c.getAttribute("data-agy-check-account") === "agy-1"));

  const directButtons = agyActs.children.filter((c) => c.tagName === "BUTTON");
  assert.equal(directButtons.length, 3, "AGY card-actions must keep strictly 3 primary buttons on top (Test, Pin, Toggle)");

  const agyMore = agyActs.children.find((c) => c.tagName === "DETAILS" && c.classList.contains("card-more-menu"));
  assert.ok(agyMore, "AGY card must render <details class='card-more-menu'>");
  assert.equal(agyMore.getAttribute("data-details-id"), "agy:agy-1:more");
  const agyMoreLabels = agyMore.querySelector(".card-more-body").children.map((c) => c.textContent);
  assert.ok(agyMoreLabels.includes("Wyczyść limit"));
  assert.ok(agyMoreLabels.includes("Kopiuj token"));
  assert.ok(agyMoreLabels.includes("Eksportuj"));
  assert.ok(agyMoreLabels.includes("Usuń"));

  // Open state survives renderAgyAccounts poll
  agyMore.open = true;
  agyMore.dispatchEvent({ type: "toggle" });
  sandbox.renderAgyAccounts(sampleAgy);
  const rerenderedAgyMore = listAgy.children[2].querySelector(".card-more-menu");
  assert.equal(rerenderedAgyMore.open, true, "AGY .card-more-menu open state must survive polling");

  // Operator hides admin-only Relogin/Export/Delete in pool cards and copy/export in AGY cards
  const opBox = createPhase37Sandbox({ lang: "pl", role: "operator" });
  opBox.sandbox.renderAccountsGrid({
    currentByProvider: {},
    accounts: [
      { name: "c1", provider: "anthropic", type: "oauth", status: "ok", usage: {} },
      { name: "byok1", provider: "codex", type: "apikey", upstream: "https://openrouter.ai", hasBackendQuota: true, status: "ok", usage: {} },
    ],
  });
  assert.equal(opBox.listClaude.children[0].querySelector(".card-more-menu"), null, "Operator must not see empty More menu or admin-only Relogin/Export/Delete on OAuth pool card");
  const opByokLabels = opBox.listCodex.children[0].querySelector(".card-more-body").children.map((c) => c.textContent);
  assert.equal(opByokLabels.some((t) => t.includes("Usuń") || t.includes("Eksport")), false, "Operator must not see Export or Delete in More menu");

  opBox.sandbox.renderAgyAccounts(sampleAgy);
  const opAgyMore = opBox.listAgy.children[2].querySelector(".card-more-menu");
  assert.equal(
    collectAll(opAgyMore, (n) => Boolean(n.classList && (n.classList.contains("agy-copy-token-btn") || n.classList.contains("agy-export-btn")))).length,
    0,
    "Operator must not see copy/export token buttons on AGY card",
  );

  // Viewer sees zero .card-more-menu on Claude & AGY
  const viewerBox = createPhase37Sandbox({ lang: "pl", role: "viewer" });
  viewerBox.sandbox.renderAccountsGrid({
    currentByProvider: {},
    accounts: [{ name: "c1", provider: "anthropic", type: "oauth", status: "ok", usage: {} }],
  });
  assert.equal(viewerBox.listClaude.children[0].querySelector(".card-more-menu"), null, "Viewer must not render .card-more-menu on pool card");
  viewerBox.sandbox.renderAgyAccounts(sampleAgy);
  assert.equal(viewerBox.listAgy.children[2].querySelector(".card-more-menu"), null, "Viewer must not render .card-more-menu on AGY card");
});

test("CARD-37-02 & CARD-37-03: density toggle persists agentlb-accounts-density, Muse tags .muse-meta-secondary, and BYOK/Local badges render accurately", async () => {
  // Default is 'detailed' when storage has no entry
  const box = createPhase37Sandbox({ lang: "pl", role: "admin", initialDensity: null });
  assert.equal(box.tabAccounts.classList.contains("accounts-density-compact"), false);
  assert.equal(box.byId.get("btnDensityDetailed").getAttribute("aria-pressed"), "true");
  assert.equal(box.byId.get("btnDensityCompact").getAttribute("aria-pressed"), "false");

  // Click Compact -> toggles class & persists localStorage
  box.byId.get("btnDensityCompact").click();
  assert.equal(box.tabAccounts.classList.contains("accounts-density-compact"), true);
  assert.equal(box.storage.get("agentlb-accounts-density"), "compact");
  assert.equal(box.byId.get("btnDensityCompact").getAttribute("aria-pressed"), "true");
  assert.equal(box.byId.get("btnDensityDetailed").getAttribute("aria-pressed"), "false");

  // Reloading with stored 'compact' restores .accounts-density-compact automatically
  const reloaded = createPhase37Sandbox({ lang: "en", role: "admin", initialDensity: "compact" });
  assert.equal(reloaded.tabAccounts.classList.contains("accounts-density-compact"), true);
  assert.equal(reloaded.byId.get("btnDensityCompact").getAttribute("aria-pressed"), "true");

  // BYOK / Local badges on API/custom-upstream cards, no false badge on Grok OAuth
  reloaded.sandbox.renderAccountsGrid({
    currentByProvider: {},
    accounts: [
      { name: "mwapi-1", provider: "anthropic", type: "api", upstream: "https://api.mwapi.dev", upstreamLabel: "MWAPI", usage: {} },
      { name: "ollama-1", provider: "codex", type: "api", upstream: "http://127.0.0.1:11434/v1", preset: "ollama", usage: {} },
      { name: "grok-oauth-1", provider: "grok", type: "oauth", preset: "grok", usage: {} },
    ],
  });
  const byokBadges = reloaded.listClaude.children[0].querySelectorAll(".badge-source").map((b) => b.textContent);
  assert.deepEqual(byokBadges, ["BYOK"]);
  const localBadges = reloaded.listCodex.children[0].querySelectorAll(".badge-source").map((b) => b.textContent);
  assert.deepEqual(localBadges, ["Local"]);
  const grokSourceBadges = reloaded.listGrok.children[0].querySelectorAll(".badge-source");
  assert.equal(grokSourceBadges.length, 0, "Grok OAuth must not be mislabeled as BYOK/Local");

  // Muse cards keep .muse-more-menu & primary actions intact and tag secondary metadata rows with .muse-meta-secondary
  reloaded.sandbox.apiCall = (url) => {
    if (url.includes("/api/muse/accounts")) {
      return Promise.resolve({
        ok: true,
        enabled: true,
        regions: {},
        accounts: [
          {
            name: "muse-1",
            email: "m1@example.com",
            state: "healthy",
            hasSession: true,
            hasPassword: true,
            googleDriveConnected: true,
            exchangeDir: "/tmp/muse-1",
            egress: { mode: "direct", country: "PL", ip: "1.2.3.4" },
          },
        ],
      });
    }
    return Promise.resolve({ ok: true });
  };
  await reloaded.sandbox.__museMod.loadMuseFleet();
  const museCard = reloaded.listMuse.children[0];
  assert.ok(museCard.querySelector(".muse-card-actions"), "Muse card must keep .muse-card-actions");
  assert.ok(museCard.querySelector(".muse-more-menu"), "Muse card must keep .muse-more-menu");
  const secondaryTexts = museCard.querySelectorAll(".muse-meta-secondary").map((n) => n.textContent);
  assert.ok(secondaryTexts.some((t) => t.includes("/tmp/muse-1")), "Muse exchangeDir must have .muse-meta-secondary");
  assert.ok(secondaryTexts.some((t) => t.includes("Egress:")), "Muse Egress row must have .muse-meta-secondary");
});
