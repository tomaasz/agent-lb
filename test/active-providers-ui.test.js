import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

import { AccountManager } from "../src/account-manager.js";
import { renderDashboardHtml } from "../src/dashboard.js";

function makeAccount(overrides = {}) {
  return {
    name: overrides.name || "acct",
    type: overrides.type || "oauth",
    provider: overrides.provider || "anthropic",
    accessToken: "tok",
    refreshToken: "ref",
    expiresAt: Date.now() + 3600_000,
    priority: overrides.priority ?? 0,
    disabled: Boolean(overrides.disabled),
    ...overrides,
  };
}

function createFakeDom() {
  const byId = new Map();
  function makeNode(tag = "div") {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      style: {},
      dataset: {},
      children: [],
      get childNodes() {
        return this.children;
      },
      attributes: Object.create(null),
      title: "",
      _text: "",
      classList: {
        _set: new Set(),
        add(c) {
          this._set.add(c);
          node.className = Array.from(this._set).join(" ");
        },
        remove(c) {
          this._set.delete(c);
          node.className = Array.from(this._set).join(" ");
        },
        contains(c) {
          return this._set.has(c);
        },
        toggle(c, force) {
          const on = force === undefined ? !this._set.has(c) : Boolean(force);
          if (on) this._set.add(c);
          else this._set.delete(c);
          node.className = Array.from(this._set).join(" ");
          return on;
        },
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      addEventListener() {},
      setAttribute(k, v) {
        this.attributes[k] = String(v);
        if (k === "id") byId.set(String(v), node);
      },
      getAttribute(k) {
        return this.attributes[k] ?? null;
      },
      removeAttribute(k) {
        delete this.attributes[k];
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      get textContent() {
        if (this.children.length === 0) return this._text;
        return this.children.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
      },
      set textContent(val) {
        this.children = [];
        this._text = String(val ?? "");
      },
    };
    return node;
  }

  function register(id, tag = "div") {
    const n = makeNode(tag);
    n.setAttribute("id", id);
    return n;
  }

  const ids = [
    "activeProvidersBar",
    "summary",
    "accounts",
    "listClaude",
    "listCodex",
    "listAgy",
    "countClaude",
    "countCodex",
    "countAgy",
    "tabBadgeAccounts",
    "accountsGrid",
    "colAgy",
    "routesWrap",
    "routesSummaryChips",
    "routes",
    "problems",
    "clientsWrap",
    "clients",
    "sessionsWrap",
    "dimensionsWrap",
    "foot",
    "selDistributeSessions",
    "chkExpiryRouting",
    "chkCrossProviderFallback",
    "chkAutoHealthCheck",
    "autoHealthBadge",
    "drainStatusBadge",
    "btnDrainToggle",
    "keybox",
    "app",
  ];
  for (const id of ids) register(id);

  const document = {
    documentElement: {
      lang: "pl",
      setAttribute() {},
    },
    body: makeNode("body"),
    activeElement: null,
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, nodeValue: String(text), textContent: String(text) }),
    getElementById: (id) => {
      if (!byId.has(id)) register(id);
      return byId.get(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };

  return { document, byId };
}

function loadDashboardClientSandbox() {
  const html = renderDashboardHtml();
  const scriptStart = html.indexOf("<script>") + 8;
  const scriptEnd = html.indexOf("</script>");
  const script = html.slice(scriptStart, scriptEnd);

  const { document, byId } = createFakeDom();
  const sandbox = {
    window: {},
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: {
      _map: new Map([["agentlb-lang", "pl"]]),
      getItem(k) {
        return this._map.get(k) ?? null;
      },
      setItem(k, v) {
        this._map.set(k, String(v));
      },
      removeItem(k) {
        this._map.delete(k);
      },
    },
    location: { origin: "http://127.0.0.1:3456", pathname: "/", search: "", hash: "" },
    history: { replaceState() {}, pushState() {} },
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Error,
    Promise,
    Set,
    Map,
    isFinite,
    parseInt,
    parseFloat,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    fetch: () => Promise.resolve({ ok: false, status: 401, json: async () => ({}) }),
    AbortController,
    confirm: () => true,
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const closeIdx = script.lastIndexOf("})();");
  assert.ok(closeIdx > 0, "expected closing IIFE in assembled dashboard script");
  const instrumented = `${script.slice(0, closeIdx)}
globalThis.__TEST_EXPORTS__ = {
  render: typeof render === 'function' ? render : null,
  renderActiveProviders: typeof renderActiveProviders === 'function' ? renderActiveProviders : null,
  renderAgyAccounts: typeof renderAgyAccounts === 'function' ? renderAgyAccounts : null,
  showKeybox: typeof showKeybox === 'function' ? showKeybox : null,
  setLang: typeof setLang === 'function' ? setLang : null,
  getAgyData: () => agyData,
  setAgyData: (next) => { agyData = next; },
};
${script.slice(closeIdx)}`;

  vm.createContext(sandbox);
  vm.runInContext(instrumented, sandbox);
  return { exports: sandbox.__TEST_EXPORTS__, byId };
}

test("AccountManager.getStatus exposes independent currentByProvider with priority preemption and without mutating cursors", () => {
  const mgr = new AccountManager([
    makeAccount({ name: "claude-1", provider: "anthropic", priority: 0 }),
    makeAccount({ name: "claude-2", provider: "anthropic", priority: 0 }),
    makeAccount({ name: "codex-1", provider: "codex", priority: 0 }),
    makeAccount({ name: "codex-2", provider: "codex", priority: 1 }),
  ]);

  // Same-tier Claude cursor stays on claude-2; strictly higher-priority codex-1 preempts codex-2 cursor
  mgr.setCurrentAccount(3);
  mgr.providerCursors.set("anthropic", 1);

  const beforeIdx = mgr.currentIndex;
  const beforeAnthropicCursor = mgr.providerCursors.get("anthropic");
  const status1 = mgr.getStatus();

  assert.equal(status1.currentAccount, "codex-2");
  assert.deepEqual(status1.currentByProvider, {
    anthropic: "claude-2",
    codex: "codex-1",
  });
  assert.equal(mgr.currentIndex, beforeIdx, "getStatus must not mutate currentIndex");
  assert.equal(mgr.providerCursors.get("anthropic"), beforeAnthropicCursor, "getStatus must not mutate providerCursors");

  // Disable both Claude accounts and codex-1 -> anthropic becomes null, codex stays on codex-2
  mgr.accounts[0].disabled = true;
  mgr.accounts[1].disabled = true;
  mgr.accounts[2].disabled = true;
  const status2 = mgr.getStatus();
  assert.deepEqual(status2.currentByProvider, {
    anthropic: null,
    codex: "codex-2",
  });

  // Disable codex-2 as well -> both null without mutating currentIndex
  mgr.accounts[3].disabled = true;
  const status3 = mgr.getStatus();
  assert.deepEqual(status3.currentByProvider, {
    anthropic: null,
    codex: null,
  });
  assert.equal(mgr.currentIndex, beforeIdx);
});

test("Dashboard renders #activeProvidersBar across all 3 providers, highlights session & AGY in-use badges, and respects UX-01 AGY visibility", () => {
  const { exports, byId } = loadDashboardClientSandbox();

  const statusPayload = {
    currentAccount: "codex-rot@example.com",
    currentByProvider: {
      anthropic: null,
      codex: "codex-rot@example.com",
    },
    sessions: { active: 1, known: 1, mode: "adaptive" },
    server: { uptimeSeconds: 120 },
    accounts: [
      {
        name: "claude-blocked@example.com",
        provider: "anthropic",
        type: "oauth",
        priority: 0,
        unavailable: "entitlement",
        sessions: 0,
        quota: {},
        usage: {},
      },
      {
        name: "codex-rot@example.com",
        provider: "codex",
        type: "oauth",
        priority: 0,
        unavailable: null,
        sessions: 0,
        quota: {},
        usage: {},
      },
      {
        name: "codex-sess@example.com",
        provider: "codex",
        type: "oauth",
        priority: 1,
        unavailable: null,
        sessions: 1,
        quota: {},
        usage: {},
      },
    ],
  };

  exports.setAgyData({
    enabled: true,
    visible: true,
    models: ["gemini-3.8-flash"],
    events: [],
    queue: [],
    accounts: [
      {
        id: "agy-111111111111",
        email: "agy-user@example.com",
        enabled: true,
        pinned: true,
        busy: 0,
        usedBy: ["workstation-1"],
        stats: { requests: 0, inputTokens: 0, outputTokens: 0, lastAt: null },
      },
    ],
  });

  exports.renderAgyAccounts(exports.getAgyData().accounts);
  exports.render(statusPayload);

  const bar = byId.get("activeProvidersBar");
  assert.equal(bar.style.display, "", "#activeProvidersBar should be visible");
  const barText = bar.textContent;
  assert.match(barText, /Claude:brak dostępnego/);
  assert.match(barText, /Codex:codex-rot@example\.com · \+ codex-sess@example\.com \(1 sesja\)/);
  assert.match(barText, /AGY:agy-user@example\.com \(przypięte · workstation-1\)/);

  // Column header strips mirror each provider's active account
  assert.match(byId.get("colActiveClaude").textContent, /Aktywne:brak dostępnego/);
  assert.ok(byId.get("colActiveClaude").className.includes("is-blocked"));
  assert.match(byId.get("colActiveCodex").textContent, /Aktywne:codex-rot@example\.com · \+ codex-sess@example\.com \(1 sesja\)/);
  assert.match(byId.get("colActiveAgy").textContent, /Aktywne:agy-user@example\.com \(przypięte · workstation-1\)/);

  // Verify Codex non-cursor card with active session shows "W użyciu (1)"
  const codexCards = byId.get("listCodex").children;
  assert.equal(codexCards.length, 2);
  assert.match(codexCards[0].textContent, /Aktywne/);
  assert.match(codexCards[1].textContent, /W użyciu \(1\)/);

  // Verify AGY card shows "W użyciu" badge and proxy counter label + explanatory title
  const agyList = byId.get("listAgy");
  const agyCard = agyList.children.find((n) => (n.className || "").includes("agy-card"));
  assert.ok(agyCard, "expected rendered AGY card");
  assert.match(agyCard.textContent, /W użyciu/);
  assert.match(agyCard.textContent, /proxy: 0 zap\./);
  const metaNode = agyCard.children.find((n) => n.className === "card-meta");
  assert.ok(metaNode, "expected AGY card-meta");
  const statsNode = metaNode.children.find((n) => (n.textContent || "").includes("proxy: 0 zap."));
  assert.ok(statsNode, "expected AGY proxy stats item");
  assert.match(statsNode.title, /HTTP proxy \(agybridge\)/);

  // UX-01: When AGY is hidden (visible: false), AGY pill must be omitted from #activeProvidersBar
  exports.setAgyData({ enabled: false, visible: false, accounts: [], models: [], events: [], queue: [] });
  exports.render(statusPayload);
  assert.doesNotMatch(bar.textContent, /AGY:/);
  assert.match(bar.textContent, /Claude:/);
  assert.match(bar.textContent, /Codex:/);

  // Switch to EN and verify full English localization
  exports.setAgyData({
    enabled: true,
    visible: true,
    models: [],
    events: [],
    queue: [],
    accounts: [
      {
        id: "agy-111111111111",
        email: "agy-user@example.com",
        enabled: true,
        pinned: true,
        busy: 1,
        usedBy: [],
        stats: { requests: 0, inputTokens: 0, outputTokens: 0, lastAt: null },
      },
    ],
  });
  exports.renderAgyAccounts(exports.getAgyData().accounts);
  exports.setLang("en");
  assert.match(bar.textContent, /Currently active:/);
  assert.match(bar.textContent, /Claude:none available/);
  assert.match(bar.textContent, /Codex:codex-rot@example\.com · \+ codex-sess@example\.com \(1 session\)/);
  assert.match(bar.textContent, /AGY:agy-user@example\.com \(pinned · 1 in flight\)/);

  // Blocked provider that still holds a live session keeps blocked styling + shows both states
  const blockedWithSessionPayload = {
    ...statusPayload,
    accounts: statusPayload.accounts.map((a) =>
      a.provider === "anthropic" ? { ...a, sessions: 2 } : a
    ),
  };
  exports.render(blockedWithSessionPayload);
  const pillsWrap = bar.children[1];
  const claudePill = pillsWrap.children.find((n) => n.getAttribute("data-active-provider") === "claude");
  assert.ok(claudePill, "expected Claude pill");
  assert.ok(claudePill.className.includes("is-blocked"), "blocked provider with sessions must stay is-blocked");
  assert.match(claudePill.textContent, /Claude:none available · \+ claude-blocked@example\.com \(2 sessions\)/);

  // Logout (showKeybox) wipes lastStatus and active strips; toggling language must not repopulate them
  exports.showKeybox();
  assert.equal(bar.style.display, "none");
  assert.equal(bar.textContent, "");
  assert.equal(byId.get("colActiveClaude").style.display, "none");
  assert.equal(byId.get("colActiveCodex").style.display, "none");
  assert.equal(byId.get("colActiveAgy").style.display, "none");
  exports.setLang("pl");
  assert.equal(bar.style.display, "none");
  assert.equal(bar.textContent, "");
});
