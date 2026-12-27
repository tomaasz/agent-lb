import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = new URL("..", import.meta.url).pathname;

function createMockElement(tagName) {
  const listeners = new Map();
  const classes = new Set();
  const attrs = new Map();
  const node = {
    tagName: String(tagName || "div").toUpperCase(),
    className: "",
    textContent: "",
    href: "",
    target: "",
    rel: "",
    type: "",
    title: "",
    value: "",
    disabled: false,
    selected: false,
    style: {},
    children: [],
    get firstChild() {
      return this.children[0] || null;
    },
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      return child;
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    click() {
      const fns = listeners.get("click") || [];
      for (const fn of fns) fn();
    },
    dispatchEvent(ev) {
      const fns = listeners.get(ev) || [];
      for (const fn of fns) fn();
    },
    querySelector() { return null; },
    scrollIntoView() {},
  };
  return node;
}

function collectNodes(root, predicate, out = []) {
  if (!root) return out;
  if (predicate(root)) out.push(root);
  for (const ch of root.children || []) {
    collectNodes(ch, predicate, out);
  }
  return out;
}

function loadMuseDashboardSandbox({ apiHandler, lang = "pl" }) {
  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const museSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/09b-muse.js"), "utf8");

  const nodesById = {
    museFleetSection: createMockElement("section"),
    listMuse: createMockElement("div"),
    museVpnPills: createMockElement("div"),
    countMuse: createMockElement("span"),
    museLoginBanner: createMockElement("div"),
  };
  const notes = [];
  const copied = [];
  const timers = [];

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
    encodeURIComponent,
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((item) => item.id === id);
      if (t) t.cleared = true;
    },
    localStorage: {
      getItem(k) { return k === "agentlb_lang" ? lang : null; },
      setItem() {},
    },
    document: {
      documentElement: { setAttribute() {}, lang },
      getElementById(id) { return nodesById[id] || null; },
      querySelectorAll() { return []; },
      createElement(tag) { return createMockElement(tag); },
    },
    window: {
      prompt() { return null; },
      confirm() { return true; },
    },
    navigator: {},
    dashboardAuthed: true,
    el(tag, cls, text) {
      const node = createMockElement(tag);
      if (cls) {
        node.className = cls;
        for (const c of String(cls).split(/\s+/).filter(Boolean)) node.classList.add(c);
      }
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    },
    note(kind, text) { notes.push({ kind, text }); },
    copyToClipboard(text, label) { copied.push({ text, label }); },
    apiCall(url, method, body) { return Promise.resolve(apiHandler(url, method, body)); },
    registerDashboardHook() {},
    loadTestModels() {},
  };

  vm.createContext(sandbox);
  vm.runInContext(`${i18nSrc}\n${museSrc}\nthis.__museFleetModule = museFleetModule;`, sandbox);
  return { sandbox, nodesById, notes, copied, timers };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

test("Muse cards replace an expired reset date with the last recorded usage", async () => {
  const { sandbox, nodesById, timers } = loadMuseDashboardSandbox({
    apiHandler: (url) => url === "/agent-lb/api/muse/accounts" ? {
      ok: true,
      enabled: true,
      accounts: [
        {
          name: "muse-5",
          state: "token_limited",
          enabled: true,
          hasSession: true,
          tokenLimitResetAt: "2027-12-24T00:00:00Z",
          tokenLimitResetDatePassed: true,
          tokenLimitReason: "Weekly limit 100% (resets Dec 24)",
          usage: { weeklyUsedPct: 100, weeklyResetsText: "24 gru", resetDatePassed: true },
          lastUsageCheck: { at: "2026-12-27T12:02:47Z", result: "muse_unavailable", automatic: true },
        },
        {
          name: "muse-10",
          state: "token_limited",
          hasSession: true,
          tokenLimitResetAt: "2026-12-31T12:00:00Z",
          usage: { weeklyUsedPct: 23, weeklyResetsText: "Dec 31", resetDatePassed: false },
        },
      ],
    } : { ok: true },
  });
  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();
  const allText = collectNodes(nodesById.listMuse, () => true).map((node) => node.textContent).join("\n");
  assert.match(allText, /Ostatni odczyt limitu/);
  assert.match(allText, /100%/);
  assert.match(allText, /Termin resetu minął/);
  assert.match(allText, /Próba automatu .*Muse nie załadował danych \(503\)/);
  const problemStatusNodes = collectNodes(
    nodesById.listMuse,
    (node) => node.classList.contains("muse-usage-check-problem"),
  );
  assert.equal(problemStatusNodes.length, 1);
  assert.equal(
    problemStatusNodes[0].classList.contains("muse-meta-secondary"),
    false,
    "failed usage check status must stay visible in compact view",
  );
  assert.ok(timers.some((timer) => timer.ms === 30000 && !timer.cleared));
  assert.doesNotMatch(allText, /24 gru|Dec 24|2027-12-24/);
  assert.match(allText, /reset: Dec 31/);
  assert.match(allText, /reset: 2026-12-31T12:00:00Z/);
});

test("Muse cards keep read confirmation secondary while showing failed usage checks in compact mode", async () => {
  const { sandbox, nodesById } = loadMuseDashboardSandbox({
    apiHandler: (url) => url === "/agent-lb/api/muse/accounts" ? {
      ok: true,
      enabled: true,
      accounts: [
        {
          name: "muse-4",
          state: "login_required",
          enabled: true,
          hasSession: true,
          usage: { weeklyUsedPct: 87, weeklyResetsText: "Dec 23", resetDatePassed: true },
          lastUsageCheck: { at: "2026-12-27T13:08:00Z", result: "login_required", automatic: false },
        },
        {
          name: "muse-10",
          state: "healthy",
          enabled: true,
          hasSession: true,
          usage: { weeklyUsedPct: 24, weeklyResetsText: "Dec 23", resetDatePassed: true },
          lastUsageCheck: { at: "2026-12-27T13:10:00Z", result: "read", automatic: true },
        },
      ],
    } : { ok: true },
  });
  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  const statusNodes = collectNodes(
    nodesById.listMuse,
    (node) => node.classList.contains("muse-usage-check-status"),
  );
  assert.equal(statusNodes.length, 2);
  const loginStatus = statusNodes.find((n) => /zaloguj konto ponownie/.test(n.textContent));
  const readStatus = statusNodes.find((n) => /odczytano limit z Muse/.test(n.textContent));
  assert.ok(loginStatus);
  assert.ok(readStatus);
  assert.equal(loginStatus.classList.contains("muse-usage-check-problem"), true);
  assert.equal(loginStatus.classList.contains("muse-meta-secondary"), false);
  assert.equal(readStatus.classList.contains("muse-usage-check-problem"), false);
  assert.equal(readStatus.classList.contains("muse-meta-secondary"), true);
});

test("Muse cards display vmAuthExpiresAt status and keep expiring-soon warning visible in compact mode", async () => {
  const { sandbox, nodesById } = loadMuseDashboardSandbox({
    apiHandler: (url) => url === "/agent-lb/api/muse/accounts" ? {
      ok: true,
      enabled: true,
      accounts: [
        {
          name: "muse-10",
          state: "healthy",
          enabled: true,
          hasSession: true,
          vmAuthExpiresAt: "2026-12-28T22:59:00.000Z",
          vmAuthExpiringSoon: false,
        },
        {
          name: "muse-5",
          state: "healthy",
          enabled: true,
          hasSession: true,
          vmAuthExpiresAt: "2026-12-27T17:00:00.000Z",
          vmAuthExpiringSoon: true,
        },
      ],
    } : { ok: true },
  });
  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  const vmNodes = collectNodes(
    nodesById.listMuse,
    (node) => node.classList.contains("muse-vm-auth-status"),
  );
  assert.equal(vmNodes.length, 2);
  const okNode = vmNodes.find((n) => /Token VM do:/.test(n.textContent));
  const warnNode = vmNodes.find((n) => /Token VM wygasa:/.test(n.textContent));
  assert.ok(okNode);
  assert.ok(warnNode);
  assert.equal(okNode.classList.contains("muse-meta-secondary"), true);
  assert.equal(warnNode.classList.contains("muse-meta-secondary"), false);
  assert.equal(warnNode.classList.contains("muse-vm-auth-problem"), true);
});

test("Muse card shows green API OAuth status without red missing-session error when OAuth-only", async () => {
  const { sandbox, nodesById } = loadMuseDashboardSandbox({
    lang: "pl",
    apiHandler: (url) => {
      if (url === "/agent-lb/api/muse/accounts") {
        return {
          ok: true,
          enabled: true,
          regions: { direct: { ok: true, mode: "direct", label: "Direct" } },
          accounts: [
            {
              name: "muse-1",
              state: "healthy",
              enabled: true,
              vpnRegion: "direct",
              hasSession: false,
              museCodeConnected: true,
              museCodeUpdatedAt: "2026-12-19T09:00:00.000Z",
              sendCount: 3,
            },
          ],
        };
      }
      return { ok: true };
    },
  });

  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  const missingNodes = collectNodes(nodesById.listMuse, (n) => n.classList.contains("muse-session-missing"));
  assert.equal(missingNodes.length, 0, "OAuth-only account must not render red missing-session line");

  const okNodes = collectNodes(nodesById.listMuse, (n) => n.classList.contains("muse-session-ok"));
  assert.equal(okNodes.length, 1);
  assert.match(okNodes[0].textContent, /API OAuth aktywne/);
  assert.match(okNodes[0].textContent, /wysłane: 3/);

  const allText = collectNodes(nodesById.listMuse, () => true).map((n) => n.textContent).join("\n");
  assert.match(allText, /Sesja web muse\.ai: brak/);
  assert.match(allText, /Odnów API OAuth/);
});

test("Active Muse Code OAuth renders inline card & banner link/copy/cancel controls and valid note() calls", async () => {
  const apiCalls = [];
  const { sandbox, nodesById, notes, copied } = loadMuseDashboardSandbox({
    lang: "pl",
    apiHandler: (url, method, body) => {
      apiCalls.push({ url, method, body });
      if (url === "/agent-lb/api/muse/accounts") {
        return {
          ok: true,
          enabled: true,
          regions: { direct: { ok: true, mode: "direct", label: "Direct" } },
          accounts: [
            {
              name: "muse-2",
              state: "login_required",
              enabled: true,
              vpnRegion: "direct",
              hasSession: false,
              museCodeConnected: false,
              sendCount: 0,
            },
          ],
        };
      }
      if (url === "/agent-lb/api/muse/accounts/muse-2/oauth/start") {
        return {
          ok: true,
          flowId: "flow-123",
          userCode: "ABCD-EFGH",
          verificationUri: "https://auth.meta.com/oauth/device/",
          verificationUriComplete: "https://auth.meta.com/oauth/device/?code=ABCD-EFGH",
          intervalSec: 5,
        };
      }
      if (url === "/agent-lb/api/muse/accounts/muse-2/oauth/cancel") {
        return { ok: true, cancelled: true };
      }
      return { ok: true };
    },
  });

  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  const oauthStartBtn = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "BUTTON" && n.textContent === "API OAuth (Muse Code)",
  )[0];
  assert.ok(oauthStartBtn, "expected API OAuth (Muse Code) button on card");
  oauthStartBtn.click();
  await flushMicrotasks();

  // Banner shows code, Copy code, Open auth.meta.com, Copy link, Cancel OAuth
  const bannerLinks = collectNodes(nodesById.museLoginBanner, (n) => n.tagName === "A");
  assert.equal(bannerLinks.length, 1);
  assert.equal(bannerLinks[0].href, "https://auth.meta.com/oauth/device/?code=ABCD-EFGH");

  const bannerCopyCodeBtn = collectNodes(
    nodesById.museLoginBanner,
    (n) => n.tagName === "BUTTON" && n.textContent === "Kopiuj kod",
  )[0];
  assert.ok(bannerCopyCodeBtn, "expected Copy code button in banner");
  bannerCopyCodeBtn.click();
  assert.equal(copied[0].text, "ABCD-EFGH");

  // Card itself also shows inline Open auth.meta.com, Copy link, Cancel OAuth
  const cardLinks = collectNodes(nodesById.listMuse, (n) => n.tagName === "A");
  assert.equal(cardLinks.length, 1);
  assert.equal(cardLinks[0].href, "https://auth.meta.com/oauth/device/?code=ABCD-EFGH");

  const cardCopyLinkBtn = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "BUTTON" && n.textContent === "Kopiuj link",
  )[0];
  assert.ok(cardCopyLinkBtn, "expected inline Copy link button on card");
  cardCopyLinkBtn.click();
  assert.equal(copied[1].text, "https://auth.meta.com/oauth/device/?code=ABCD-EFGH");

  // Cancel from card sends oauth/cancel and clears banner
  const cardCancelBtn = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "BUTTON" && n.textContent === "Anuluj OAuth",
  )[0];
  assert.ok(cardCancelBtn, "expected inline Cancel OAuth button on card");
  cardCancelBtn.click();
  await flushMicrotasks();

  assert.equal(
    apiCalls.some((c) => c.url === "/agent-lb/api/muse/accounts/muse-2/oauth/cancel" && c.body?.flowId === "flow-123"),
    true,
  );
  assert.equal(nodesById.museLoginBanner.classList.contains("is-hidden"), true);
  assert.equal(notes.length, 0);
});

test("09b-muse.js uses note(kind, text) signature via notifyMuse on OAuth errors", async () => {
  const { sandbox, nodesById, notes } = loadMuseDashboardSandbox({
    lang: "en",
    apiHandler: (url) => {
      if (url === "/agent-lb/api/muse/accounts") {
        return {
          ok: true,
          enabled: true,
          regions: { direct: { ok: true, mode: "direct", label: "Direct" } },
          accounts: [
            { name: "muse-3", state: "login_required", enabled: true, vpnRegion: "direct", hasSession: false, museCodeConnected: false },
          ],
        };
      }
      if (url === "/agent-lb/api/muse/accounts/muse-3/oauth/start") {
        return { ok: false, error: "meta_auth_down" };
      }
      return { ok: true };
    },
  });

  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  const btn = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "BUTTON" && n.textContent === "API OAuth (Muse Code)",
  )[0];
  assert.ok(btn);
  btn.click();
  await flushMicrotasks();

  assert.equal(notes.length, 1);
  assert.equal(notes[0].kind, "error");
  assert.equal(notes[0].text, "meta_auth_down");
});

test("Active OAuth rejects non-Meta verification URLs client-side (defense-in-depth)", async () => {
  const { sandbox, nodesById } = loadMuseDashboardSandbox({
    lang: "en",
    apiHandler: (url) => {
      if (url === "/agent-lb/api/muse/accounts") {
        return {
          ok: true,
          enabled: true,
          regions: { direct: { ok: true, mode: "direct", label: "Direct" } },
          accounts: [
            { name: "muse-4", state: "login_required", enabled: true, vpnRegion: "direct", hasSession: false, museCodeConnected: false },
          ],
        };
      }
      if (url === "/agent-lb/api/muse/accounts/muse-4/oauth/start") {
        return {
          ok: true,
          flowId: "flow-bad",
          userCode: "ZZZZ-1111",
          verificationUri: "https://evil.example/phish",
          verificationUriComplete: "https://evil.example/phish?code=ZZZZ-1111",
          intervalSec: 5,
        };
      }
      return { ok: true };
    },
  });

  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  const btn = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "BUTTON" && n.textContent === "API OAuth (Muse Code)",
  )[0];
  btn.click();
  await flushMicrotasks();

  assert.equal(collectNodes(nodesById.museLoginBanner, (n) => n.tagName === "A").length, 0);
  assert.equal(collectNodes(nodesById.listMuse, (n) => n.tagName === "A").length, 0);
});

test("Muse card supports copyable login, on-demand masked password reveal copy, and rename without leaking password into DOM", async () => {
  const apiCalls = [];
  const promptQueue = ["nowy@example.com"];
  const { sandbox, nodesById, copied, notes } = loadMuseDashboardSandbox({
    lang: "pl",
    apiHandler: (url, method, body) => {
      apiCalls.push({ url, method, body });
      if (url === "/agent-lb/api/muse/accounts") {
        return {
          ok: true,
          enabled: true,
          regions: { direct: { ok: true, mode: "direct", label: "Direct" } },
          accounts: [
            {
              name: "jan@gmail.com",
              email: "jan@gmail.com",
              state: "healthy",
              enabled: true,
              vpnRegion: "direct",
              hasSession: true,
              hasPassword: true,
              museCodeConnected: false,
            },
          ],
        };
      }
      if (url === `/agent-lb/api/muse/accounts/${encodeURIComponent("jan@gmail.com")}/password/reveal`) {
        return { ok: true, account: "jan@gmail.com", password: "SecretPassword!42" };
      }
      if (url === `/agent-lb/api/muse/accounts/${encodeURIComponent("jan@gmail.com")}` && method === "PATCH") {
        return { ok: true, account: { name: body.newName, email: body.newName, hasPassword: true } };
      }
      return { ok: true };
    },
  });
  sandbox.window.prompt = () => promptQueue.shift() ?? null;

  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  // Password must NOT be in DOM text before or after reveal
  const domTextBefore = collectNodes(nodesById.listMuse, () => true).map((n) => n.textContent).join("\n");
  assert.ok(!domTextBefore.includes("SecretPassword!42"));
  assert.match(domTextBefore, /Hasło: ••••••••/);

  // Copy login button copies full email
  const copyLoginBtn = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "BUTTON" && n.textContent === "Kopiuj login",
  )[0];
  assert.ok(copyLoginBtn);
  copyLoginBtn.click();
  assert.equal(copied[0].text, "jan@gmail.com");

  // Copy password calls admin /password/reveal and copies revealed password
  const copyPwdBtn = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "BUTTON" && n.textContent === "Kopiuj hasło",
  )[0];
  assert.ok(copyPwdBtn);
  copyPwdBtn.click();
  await flushMicrotasks();
  assert.equal(copied[1].text, "SecretPassword!42");

  const domTextAfter = collectNodes(nodesById.listMuse, () => true).map((n) => n.textContent).join("\n");
  assert.ok(!domTextAfter.includes("SecretPassword!42"));

  // Rename button sends PATCH { newName }
  const renameBtn = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "BUTTON" && n.textContent === "Zmień nazwę",
  )[0];
  assert.ok(renameBtn);
  renameBtn.click();
  await flushMicrotasks();
  assert.equal(
    apiCalls.some((c) => c.method === "PATCH" && c.body?.newName === "nowy@example.com"),
    true,
  );
  assert.equal(notes.some((n) => n.kind === "ok" && n.text.includes("nowy@example.com")), true);
});

test("Dashboard extension bridge renders Open in tab & Save from browser buttons and exchanges messages on same origin", async () => {
  const apiCalls = [];
  const winListeners = new Map();
  const postedToBridge = [];

  const i18nSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const museSrc = fs.readFileSync(path.join(ROOT, "src/dashboard/client/09b-muse.js"), "utf8");
  const nodesById = {
    museFleetSection: createMockElement("section"),
    listMuse: createMockElement("div"),
    museVpnPills: createMockElement("div"),
    countMuse: createMockElement("span"),
    museLoginBanner: createMockElement("div"),
  };
  const notes = [];

  const sandbox = {
    URL, Date, Math, Number, String, Boolean, Array, Object, JSON, Promise, encodeURIComponent,
    setTimeout(fn) { return fn; },
    clearTimeout() {},
    localStorage: { getItem(k) { return k === "agentlb_lang" ? "pl" : null; }, setItem() {} },
    document: {
      documentElement: { setAttribute() {}, lang: "pl", dataset: { agentlbMuseExt: "2.0.0" } },
      getElementById(id) { return nodesById[id] || null; },
      querySelectorAll() { return []; },
      createElement(tag) { return createMockElement(tag); },
    },
    window: null,
    navigator: {},
    dashboardAuthed: true,
    el(tag, cls, text) {
      const node = createMockElement(tag);
      if (cls) {
        node.className = cls;
        for (const c of String(cls).split(/\s+/).filter(Boolean)) node.classList.add(c);
      }
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    },
    note(kind, text) { notes.push({ kind, text }); },
    copyToClipboard() {},
    apiCall(url, method, body) {
      apiCalls.push({ url, method, body });
      if (url === "/agent-lb/api/muse/accounts") {
        return Promise.resolve({
          ok: true,
          enabled: true,
          regions: { direct: { ok: true, mode: "direct", label: "Direct" } },
          accounts: [
            { name: "jan@gmail.com", email: "jan@gmail.com", state: "healthy", enabled: true, vpnRegion: "direct", hasSession: true },
          ],
        });
      }
      if (url.endsWith("/export-session")) {
        return Promise.resolve({
          ok: true,
          account: "jan@gmail.com",
          baseUrl: "https://muse.ai",
          cookies: [{ name: "hatch_sess", value: "tok123", domain: ".muse.ai", path: "/", httpOnly: true, secure: true, sameSite: "Lax" }],
        });
      }
      if (url.endsWith("/import-session")) {
        return Promise.resolve({ ok: true, imported: { cookieCount: 2 } });
      }
      return Promise.resolve({ ok: true });
    },
    registerDashboardHook() {},
    loadTestModels() {},
  };

  const mockWin = {
    location: { origin: "https://agentlb.gotova.pl" },
    prompt() { return null; },
    confirm() { return true; },
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    postMessage(data, targetOrigin) {
      postedToBridge.push({ data, targetOrigin });
      if (data?.channel !== "agentlb-muse-ext-req") return;
      const result = data.action === "open_session"
        ? { ok: true, appliedCount: data.cookies.length, url: data.baseUrl }
        : { ok: true, museCookieCount: 1, cookieCount: 2, cookies: [{ name: "hatch_sess", value: "fresh", domain: ".muse.ai", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }] };
      for (const fn of winListeners.get("message") || []) {
        fn({
          source: mockWin,
          origin: "https://agentlb.gotova.pl",
          data: { channel: "agentlb-muse-ext-res", reqId: data.reqId, result },
        });
      }
    },
  };
  sandbox.window = mockWin;

  vm.createContext(sandbox);
  vm.runInContext(`${i18nSrc}\n${museSrc}\nthis.__museFleetModule = museFleetModule;`, sandbox);

  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  const btnOpen = collectNodes(nodesById.listMuse, (n) => n.tagName === "BUTTON" && n.textContent === "Otwórz prywatnie")[0];
  const btnSave = collectNodes(nodesById.listMuse, (n) => n.tagName === "BUTTON" && n.textContent === "Zapisz z przeglądarki")[0];
  assert.ok(btnOpen && btnOpen.classList.contains("muse-admin-only"), "expected admin-only Open private button");
  assert.ok(btnSave, "expected Save from browser button");

  btnOpen.click();
  await flushMicrotasks();
  const openMsg = postedToBridge.find((m) => m.data.action === "open_session" && m.targetOrigin === "https://agentlb.gotova.pl");
  assert.ok(openMsg, "expected open_session message to extension bridge");
  assert.equal(openMsg.data.accountName, "jan@gmail.com");
  assert.equal(openMsg.data.freshLogin, false);
  assert.equal(Object.hasOwn(openMsg.data, "password"), false, "plaintext password must never cross postMessage");
  assert.equal(notes.some((n) => n.kind === "ok" && n.text.includes("Otwarto jan@gmail.com w oknie prywatnym")), true);

  btnSave.click();
  await flushMicrotasks();
  assert.equal(apiCalls.some((c) => c.url.endsWith("/import-session") && c.body?.verify === true), true);
  assert.equal(notes.some((n) => n.kind === "ok" && n.text.includes("Zaimportowano sesję")), true);

  // Extension auto-save event notifies user and reloads Muse fleet automatically
  const loadsBeforeAuto = apiCalls.filter((c) => c.url === "/agent-lb/api/muse/accounts").length;
  for (const fn of winListeners.get("message") || []) {
    fn({
      source: mockWin,
      origin: "https://agentlb.gotova.pl",
      data: {
        channel: "agentlb-muse-ext-res",
        event: "session_auto_saved",
        accountName: "jan@gmail.com",
        ok: true,
        cookieCount: 12,
        state: "healthy",
        weeklyUsedPct: 21,
      },
    });
  }
  await flushMicrotasks();
  assert.equal(notes.some((n) => n.kind === "ok" && n.text.includes("Automatycznie zapisano sesję dla jan@gmail.com") && n.text.includes("21%")), true);
  assert.equal(apiCalls.filter((c) => c.url === "/agent-lb/api/muse/accounts").length, loadsBeforeAuto + 1);

  // Manifest includes https://agentlb.gotova.pl/* and MV3 service worker + bridge content script, with valid Chrome match patterns only
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "clients/muse-session-exporter/manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.host_permissions.includes("https://agentlb.gotova.pl/*"), true);
  assert.equal(manifest.background?.service_worker, "background.js");
  assert.equal(manifest.content_scripts?.[0]?.js?.includes("content-bridge.js"), true);
  for (const pat of [...(manifest.host_permissions || []), ...(manifest.content_scripts?.[0]?.matches || [])]) {
    assert.equal(/https?:\/\/[^/]+\*[^/]*\//.test(pat), false, `invalid mid-host wildcard in MV3 match pattern: ${pat}`);
  }

  // Compact card UX: primary row holds only Open in tab, Save from browser, Check limits/GD + collapsed More drawer;
  // API OAuth, noVNC, Import JSON, Rename, Delete, Set password live inside <details class="muse-more-menu">.
  const actionsBox = collectNodes(nodesById.listMuse, (n) => n.classList.contains("muse-card-actions"))[0];
  assert.ok(actionsBox);
  const directBtns = actionsBox.children.filter((c) => c.tagName === "BUTTON").map((c) => c.textContent);
  assert.deepEqual(directBtns, ["Otwórz prywatnie", "Zapisz z przeglądarki", "Sprawdź limity/GD"]);

  const moreDrawer = actionsBox.children.find((c) => c.tagName === "DETAILS" && c.className === "muse-more-menu");
  assert.ok(moreDrawer, "expected <details class=\"muse-more-menu\"> drawer");
  assert.equal(Boolean(moreDrawer.open), false, "More drawer should be collapsed by default");
  const drawerBtns = collectNodes(moreDrawer, (n) => n.tagName === "BUTTON").map((n) => n.textContent);
  for (const hiddenLabel of ["API OAuth (Muse Code)", "Odnów sesję (noVNC)", "Import sesji", "Wyślij prompt", "Zmień nazwę", "Ustaw hasło", "Usuń"]) {
    assert.equal(drawerBtns.includes(hiddenLabel), true, `expected "${hiddenLabel}" inside More drawer`);
  }

  // Opening the More drawer persists across periodic loadMuseFleet() re-renders
  moreDrawer.open = true;
  moreDrawer.dispatchEvent("toggle");
  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();
  const reRenderedDrawer = collectNodes(nodesById.listMuse, (n) => n.tagName === "DETAILS" && n.className === "muse-more-menu")[0];
  assert.ok(reRenderedDrawer);
  assert.equal(reRenderedDrawer.open, true, "More drawer open state should survive fleet refresh");
});

test("Muse card displays connected Google Drive email and supports Check GD account action inside More drawer", async () => {
  const apiCalls = [];
  const { sandbox, nodesById, notes } = loadMuseDashboardSandbox({
    lang: "pl",
    apiHandler: (url, method) => {
      apiCalls.push({ url, method });
      if (url === "/agent-lb/api/muse/accounts") {
        return {
          ok: true,
          enabled: true,
          regions: { direct: { ok: true, mode: "direct", label: "Direct" } },
          accounts: [
            {
              name: "muse-10",
              email: "hemant.dubey@wapium.com",
              state: "healthy",
              enabled: true,
              vpnRegion: "direct",
              hasSession: true,
              googleDriveConnected: true,
              googleDriveEmail: "gotovalues@gmail.com",
            },
          ],
        };
      }
      if (url === "/agent-lb/api/muse/accounts/muse-10/check-drive") {
        return {
          ok: true,
          driveCheck: { connected: true, email: "gotovalues@gmail.com" },
        };
      }
      return { ok: true };
    },
  });

  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  const gdBadge = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "SPAN" && n.textContent === "✓ GD: gotovalues@gmail.com",
  )[0];
  assert.ok(gdBadge, "expected GD badge with connected Google account email");

  const checkDriveBtn = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "BUTTON" && n.textContent === "Sprawdź konto GD",
  )[0];
  assert.ok(checkDriveBtn, "expected Check GD account button inside More drawer");
  checkDriveBtn.click();
  await flushMicrotasks();

  assert.equal(apiCalls.some((c) => c.url === "/agent-lb/api/muse/accounts/muse-10/check-drive" && c.method === "POST"), true);
  assert.equal(notes.some((n) => n.kind === "ok" && n.text.includes("gotovalues@gmail.com")), true);

  // Card header renders "#10" for technical ID "muse-10" with full ID in title tooltip
  const title10 = collectNodes(
    nodesById.listMuse,
    (n) => n.tagName === "STRONG" && n.textContent === "#10",
  )[0];
  assert.ok(title10, "expected #10 card heading for muse-10");
  assert.equal(title10.title, "muse-10");
});

test("Muse fleet sorts muse-N accounts numerically (#1, #4, #10) while keeping custom labels and email names", async () => {
  const { sandbox, nodesById } = loadMuseDashboardSandbox({
    lang: "pl",
    apiHandler: (url) => {
      if (url === "/agent-lb/api/muse/accounts") {
        return {
          ok: true,
          enabled: true,
          regions: { direct: { ok: true, mode: "direct", country: "PL", label: "Direct" } },
          accounts: [
            { name: "muse-10", state: "healthy", enabled: true, vpnRegion: "direct", hasSession: true },
            { name: "muse-4", state: "healthy", enabled: true, vpnRegion: "direct", hasSession: true },
            { name: "muse-1", state: "disabled", enabled: false, vpnRegion: "direct", hasSession: true },
            { name: "jan@example.com", state: "healthy", enabled: true, vpnRegion: "direct", hasSession: true },
          ],
        };
      }
      return { ok: true };
    },
  });

  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  const headings = collectNodes(nodesById.listMuse, (n) => n.tagName === "STRONG").map((n) => n.textContent);
  assert.deepEqual(headings, ["#1", "#4", "#10", "jan@example.com"]);
});

test("Muse header renders busy status pill during akta-trans check while keeping manual priority buttons clickable", async () => {
  const { sandbox, nodesById } = loadMuseDashboardSandbox({
    lang: "pl",
    apiHandler: (url) => {
      if (url === "/agent-lb/api/muse/accounts") {
        return {
          ok: true,
          enabled: true,
          bridgeBusy: true,
          bridgeBusyOp: "check",
          bridgeBusyAccount: "muse-5",
          bridgeBusySource: "client-key",
          regions: { direct: { ok: true, mode: "direct", country: "PL", label: "Direct" } },
          accounts: [
            { name: "muse-5", state: "healthy", enabled: true, vpnRegion: "direct", hasSession: true },
            { name: "muse-6", state: "healthy", enabled: true, vpnRegion: "direct", hasSession: true },
          ],
        };
      }
      return { ok: true };
    },
  });

  sandbox.__museFleetModule.loadMuseFleet();
  await flushMicrotasks();

  const busyPill = collectNodes(nodesById.museVpnPills, (n) => n.id === "museBridgeBusyPill")[0];
  assert.ok(busyPill, "expected header busy status pill");
  assert.equal(busyPill.textContent, "⏳ Sprawdzanie: #5 (akta-trans)");

  // Manual buttons stay clickable when only background akta-trans check is active (so admin can claim priority)
  const driveBtns = collectNodes(nodesById.listMuse, (n) => n.tagName === "BUTTON" && n.textContent === "Sprawdź konto GD");
  assert.equal(driveBtns.length, 2);
  assert.equal(driveBtns.every((b) => b.disabled === false), true);
});
