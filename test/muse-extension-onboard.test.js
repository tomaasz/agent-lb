import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXT_DIR = path.join(ROOT, 'clients', 'muse-session-exporter');

function loadOnboardUtils() {
  const src = fs.readFileSync(path.join(EXT_DIR, 'onboard-utils.js'), 'utf8');
  const sandbox = { URL, Date, Set, Map, RegExp, Number, String, Array, Object, Boolean, Math };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: 'onboard-utils.js' });
  return sandbox.AgentLbOnboardUtils;
}

const onboardUtils = loadOnboardUtils();

test('parseCredentialBlocks parses multi-block Tmail credentials in exact user format', () => {
  const sample = `
Email: sawera_daher@wapium.com
Password: zzzzzzzzzzzzzzzz
Email Access: https://tmail.pk/login

Email: salwa.cheema@wapium.com
Password: vvvvvvvvvvvvvvvvvv
Email Access: https://tmail.pk/login

Email: zoha.rehman@wapium.com
Password: xxxxxxxxxxxxxx
Email Access: https://tmailgo.com/login
`;
  const parsed = onboardUtils.parseCredentialBlocks(sample);
  assert.equal(parsed.length, 3);
  assert.deepEqual(
    Array.from(parsed, (x) => ({
      email: x.email,
      password: x.password,
      tmailApiBase: x.tmailApiBase,
      tmailSupported: x.tmailSupported,
    })),
    [
      { email: 'sawera_daher@wapium.com', password: 'zzzzzzzzzzzzzzzz', tmailApiBase: 'https://tmailgo.com', tmailSupported: true },
      { email: 'salwa.cheema@wapium.com', password: 'vvvvvvvvvvvvvvvvvv', tmailApiBase: 'https://tmailgo.com', tmailSupported: true },
      { email: 'zoha.rehman@wapium.com', password: 'xxxxxxxxxxxxxx', tmailApiBase: 'https://tmailgo.com', tmailSupported: true },
    ],
  );
});

test('parseCredentialBlocks deduplicates emails, supports compact lines, and rejects untrusted Email Access hosts', () => {
  const sample = `
Email: Alice@Wapium.com
Password: pw1
Email Access: https://evil.example/login

Email: alice@wapium.com
Password: pw2
Email Access: https://tmail.pk/login

bob@wapium.com:pw3
`;
  const parsed = onboardUtils.parseCredentialBlocks(sample);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].email, 'alice@wapium.com');
  assert.equal(parsed[0].tmailSupported, false);
  assert.equal(parsed[0].tmailApiBase, null);
  assert.equal(parsed[1].email, 'bob@wapium.com');
  assert.equal(parsed[1].password, 'pw3');
  assert.equal(parsed[1].tmailSupported, true);
  assert.equal(parsed[1].tmailApiBase, 'https://tmailgo.com');
});

test('assignAccountNames matches existing accounts by email and allocates sequential muse-N names', () => {
  const existing = [
    { name: 'muse-1', email: 'tomaasz@gmail.com', hasSession: false, state: 'disabled' },
    { name: 'muse-7', email: 'sawera_daher@wapium.com', exchangeDir: '_akta_trans_exchange_muse-7', hasSession: true, state: 'healthy' },
    { name: 'muse-9', email: 'zoha.rehman@wapium.com', exchangeDir: '_akta_trans_exchange_muse-9', hasSession: true, state: 'healthy' },
  ];
  const entries = onboardUtils.parseCredentialBlocks(`
Email: sawera_daher@wapium.com
Password: p1
Email Access: https://tmail.pk/login

Email: new_one@wapium.com
Password: p2
Email Access: https://tmail.pk/login

Email: new_two@wapium.com
Password: p3
Email Access: https://tmail.pk/login
`);
  const plan = onboardUtils.assignAccountNames(entries, existing);
  assert.equal(plan.length, 3);
  assert.equal(plan[0].accountName, 'muse-7');
  assert.equal(plan[0].existsInAgentLb, true);
  assert.equal(plan[0].existingHasSession, true);

  assert.equal(plan[1].accountName, 'muse-10');
  assert.equal(plan[1].exchangeDir, '_akta_trans_exchange_muse-10');
  assert.equal(plan[1].batchPrefix, 'batch_muse-10');
  assert.equal(plan[1].existsInAgentLb, false);

  assert.equal(plan[2].accountName, 'muse-11');
  assert.equal(plan[2].exchangeDir, '_akta_trans_exchange_muse-11');
  assert.equal(plan[2].existsInAgentLb, false);
});

test('extractMetaOtpFromEmails ignores baseline seenIds and stale emails, preferring fresh Meta OTP', () => {
  const now = Date.parse('2026-12-19T12:00:00Z');
  const emails = [
    {
      id: 'old-1',
      from_address: 'security@mail.meta.com',
      subject: 'Use code 163500 to log in',
      code: '163500',
      received_at: '2026-12-19T11:50:00Z',
    },
    {
      id: 'other-2',
      from_address: 'noreply@promo.example',
      subject: 'Order 999999 confirmed',
      received_at: '2026-12-19T12:00:10Z',
    },
    {
      id: 'meta-3',
      from_address: 'security@mail.meta.com',
      subject: 'Use code 587075 to log in',
      received_at: '2026-12-19T12:00:08Z',
    },
  ];

  const hit = onboardUtils.extractMetaOtpFromEmails(emails, {
    seenIds: new Set(['old-1']),
    minTimestampMs: now,
  });
  assert.ok(hit);
  assert.equal(hit.code, '587075');
  assert.equal(hit.emailId, 'meta-3');
  assert.equal(hit.metaMatch, true);

  const none = onboardUtils.extractMetaOtpFromEmails(emails, {
    seenIds: new Set(['old-1', 'other-2', 'meta-3']),
    minTimestampMs: now,
  });
  assert.equal(none, null);
});

test('detectHumanGateText catches English and Polish CAPTCHA / human verification prompts', () => {
  assert.equal(onboardUtils.detectHumanGateText('Please verify you are human to continue'), true);
  assert.equal(onboardUtils.detectHumanGateText('Potwierdź, że jesteś człowiekiem'), true);
  assert.equal(onboardUtils.detectHumanGateText('Complete the security check / Cloudflare Turnstile'), true);
  assert.equal(onboardUtils.detectHumanGateText('Enter the 6-digit code sent to sawera_daher@wapium.com'), false);
});

test('MV3 manifest v2.4.0 includes valid match patterns, scripting & nativeMessaging permissions, and tmailgo host permissions', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '2.4.0');
  assert.equal(manifest.permissions.includes('scripting'), true);
  assert.equal(manifest.permissions.includes('nativeMessaging'), true);
  assert.equal(manifest.host_permissions.includes('https://tmailgo.com/*'), true);
  assert.equal(manifest.host_permissions.includes('https://tmail.pk/*'), true);
  assert.equal(manifest.host_permissions.includes('https://agentlb.gotova.pl/*'), true);
  for (const pat of [...(manifest.host_permissions || []), ...(manifest.content_scripts?.[0]?.matches || [])]) {
    assert.equal(/https?:\/\/[^/]+\*[^/]*\//.test(pat), false, `invalid mid-host wildcard: ${pat}`);
  }
});

test('content-bridge allows POST /accounts and PATCH /accounts/:name while blocking DELETE and traversal', async () => {
  const src = fs.readFileSync(path.join(EXT_DIR, 'content-bridge.js'), 'utf8');
  let runtimeListener = null;
  const fetchCalls = [];
  const sandbox = {
    window: {
      location: { origin: 'https://agentlb.gotova.pl' },
      addEventListener() {},
      dispatchEvent() {},
      postMessage() {},
    },
    document: {
      getElementById: (id) => (id === 'museFleetSection' ? {} : null),
      documentElement: { dataset: {} },
    },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    chrome: {
      runtime: {
        id: 'ext-1',
        sendMessage() {},
        onMessage: { addListener(fn) { runtimeListener = fn; } },
      },
    },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, method: opts.method, body: opts.body });
      return { ok: true, status: 201, json: async () => ({ ok: true }) };
    },
    decodeURIComponent,
  };
  vm.runInNewContext(src, sandbox, { filename: 'content-bridge.js' });
  assert.equal(typeof runtimeListener, 'function');

  const callBridge = (method, apiPath, body) => new Promise((resolve) => {
    runtimeListener(
      { type: 'AGENTLB_TAB_API', method, path: apiPath, body },
      { id: 'ext-1' },
      resolve,
    );
  });

  const postAcc = await callBridge('POST', '/agent-lb/api/muse/accounts', { name: 'muse-10' });
  assert.equal(postAcc.ok, true);

  const patchAcc = await callBridge('PATCH', '/agent-lb/api/muse/accounts/muse-10', { password: 'x' });
  assert.equal(patchAcc.ok, true);

  const badDel = await callBridge('DELETE', '/agent-lb/api/muse/accounts/muse-10');
  assert.equal(badDel.ok, false);
  assert.equal(badDel.status, 400);

  const badTrav = await callBridge('POST', '/agent-lb/api/muse/accounts/../admin', {});
  assert.equal(badTrav.ok, false);
  assert.equal(badTrav.status, 400);
});

test('inspectAndActOnLoginPage clicks "Użyj innego konta" on remembered wrong account and handles duplicate innerText/textContent', () => {
  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const fnStart = bgSrc.indexOf('function inspectAndActOnLoginPage(');
  const fnEnd = bgSrc.indexOf('// ---------------------------------------------------------------------------\n// Background Auto-Onboard Queue');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const fnSrc = bgSrc.slice(fnStart, fnEnd);

  function makeDomEl({ tagName = 'BUTTON', text = '', role = null, tabindex = null }) {
    const clicked = [];
    const el = {
      tagName,
      innerText: text,
      textContent: text,
      disabled: false,
      children: [],
      getAttribute(attr) {
        if (attr === 'role') return role;
        if (attr === 'tabindex') return tabindex;
        return null;
      },
      getBoundingClientRect() {
        return { width: 140, height: 36 };
      },
      closest() {
        return el;
      },
      click() {
        clicked.push(text);
      },
      clicked,
    };
    return el;
  }

  function runInspect({ bodyText, buttons, stepInput }) {
    const sandbox = {
      URL, Date, Set, Map, RegExp, Number, String, Array, Object, Boolean, Math,
      HTMLInputElement: { prototype: {} },
      Event: class {},
      KeyboardEvent: class {},
      window: {
        location: { href: 'https://muse.ai/', hostname: 'muse.ai', pathname: '/' },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      },
      document: {
        title: 'Muse',
        body: { innerText: bodyText },
        querySelector: () => null,
        querySelectorAll(sel) {
          if (sel === 'input' || sel.includes('textarea')) return [];
          return buttons;
        },
      },
    };
    vm.runInNewContext(`${fnSrc}\nthis.__run = inspectAndActOnLoginPage;`, sandbox);
    return sandbox.__run(stepInput);
  }

  // Case 1: Remembered wrong account (tomaasz@gmail.com) while onboarding hemant.dubey@wapium.com
  const loginBtn1 = makeDomEl({ tagName: 'BUTTON', text: 'Zaloguj się' });
  const switchBtn1 = makeDomEl({ tagName: 'SPAN', text: 'Użyj innego konta' });
  const res1 = runInspect({
    bodyText: 'Zaloguj do aplikacji Muse\nMuse\ntomaasz@gmail.com\nZaloguj się\nUżyj innego konta',
    buttons: [loginBtn1, switchBtn1],
    stepInput: { email: 'hemant.dubey@wapium.com', canClickButton: true, emailSubmitted: false },
  });
  assert.equal(res1.status, 'clicked_switch_account');
  assert.equal(res1.clicked, 'Użyj innego konta');
  assert.equal(switchBtn1.clicked.length, 1);
  assert.equal(loginBtn1.clicked.length, 0);

  // Case 2: Remembered account matches target email -> clicks Zaloguj się
  const loginBtn2 = makeDomEl({ tagName: 'BUTTON', text: 'Zaloguj się' });
  const switchBtn2 = makeDomEl({ tagName: 'A', text: 'Użyj innego konta' });
  const res2 = runInspect({
    bodyText: 'Zaloguj do aplikacji Muse\nMuse\ntomaasz@gmail.com\nZaloguj się\nUżyj innego konta',
    buttons: [loginBtn2, switchBtn2],
    stepInput: { email: 'tomaasz@gmail.com', canClickButton: true, emailSubmitted: false },
  });
  assert.equal(res2.status, 'clicked_login');
  assert.equal(res2.clicked, 'Zaloguj się');
  assert.equal(loginBtn2.clicked.length, 1);
  assert.equal(switchBtn2.clicked.length, 0);

  // Case 3: Clean landing page -> clicks Zaloguj się (verifying getLabelText no longer doubles text)
  const loginBtn3 = makeDomEl({ tagName: 'BUTTON', text: 'Zaloguj się' });
  const res3 = runInspect({
    bodyText: 'Muse\nZaloguj się',
    buttons: [loginBtn3],
    stepInput: { email: 'hemant.dubey@wapium.com', canClickButton: true, emailSubmitted: false },
  });
  assert.equal(res3.status, 'clicked_login');
  assert.equal(res3.clicked, 'Zaloguj się');
  assert.equal(loginBtn3.clicked.length, 1);
});

test('tmailCreateSession tries /api/auth/login first and falls back to /api/mailbox/session', async () => {
  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const fnStart = bgSrc.indexOf('function isAllowedTmailTabUrl(');
  const fnEnd = bgSrc.indexOf('// ---------------------------------------------------------------------------\n// AgentLB API helper callable directly from background.js');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const fnSrc = bgSrc.slice(fnStart, fnEnd);

  const calls = [];
  const sandbox = {
    AgentLbOnboardUtils: onboardUtils,
    URL,
    URLSearchParams,
    Set,
    JSON,
    Error,
    Object,
    String,
    Array,
    Boolean,
    sleep: async () => {},
    waitForTabReady: async () => null,
    fetch: async (url, opts) => {
      calls.push({ url, method: opts.method, credentials: opts.credentials });
      if (url.endsWith('/api/auth/login')) {
        return { ok: true, status: 200, json: async () => ({ token: 'tok-auth-login', email: 'a@wapium.com' }) };
      }
      return { ok: false, status: 401, json: async () => ({ error: 'Invalid' }) };
    },
  };
  vm.runInNewContext(`${fnSrc}\nthis.__tmailCreateSession = tmailCreateSession;`, sandbox);
  const out1 = await sandbox.__tmailCreateSession('a@wapium.com', 'pw123', 'https://tmail.pk/login');
  assert.equal(out1.token, 'tok-auth-login');
  assert.equal(out1.authEndpoint, '/api/auth/login');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://tmailgo.com/api/auth/login');

  // Fallback to /api/mailbox/session when /api/auth/login returns 401
  calls.length = 0;
  sandbox.fetch = async (url, opts) => {
    calls.push({ url, method: opts.method });
    if (url.endsWith('/api/auth/login')) {
      return { ok: false, status: 401, json: async () => ({ error: 'Invalid' }) };
    }
    return { ok: true, status: 200, json: async () => ({ token: 'tok-mailbox' }) };
  };
  const out2 = await sandbox.__tmailCreateSession('b@wapium.com', 'pw456', 'https://tmail.pk/login');
  assert.equal(out2.token, 'tok-mailbox');
  assert.equal(out2.authEndpoint, '/api/mailbox/session');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'https://tmailgo.com/api/mailbox/session');
});

test('tmail tab-scoped client runs same-origin fetch in background https://tmailgo.com/login tab, reuses tabContext, and enforces origin/path/CAPTCHA guards', async () => {
  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const fnStart = bgSrc.indexOf('function isAllowedTmailTabUrl(');
  const fnEnd = bgSrc.indexOf('// ---------------------------------------------------------------------------\n// AgentLB API helper callable directly from background.js');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const fnSrc = bgSrc.slice(fnStart, fnEnd);

  const tabs = new Map();
  let nextTabId = 100;
  const createdUrls = [];
  const removedIds = [];
  const inPageFetches = [];

  let pageOrigin = 'https://tmailgo.com';
  let pageHost = 'tmailgo.com';
  let pageHasCaptcha = false;

  const sandbox = {
    AgentLbOnboardUtils: onboardUtils,
    URL,
    URLSearchParams,
    Set,
    JSON,
    Error,
    Object,
    String,
    Array,
    Boolean,
    sleep: async () => {},
    waitForTabReady: async (tabId) => tabs.get(tabId) || null,
    window: {
      get location() {
        return { origin: pageOrigin, hostname: pageHost };
      },
    },
    document: {
      title: 'Tmail Login',
      body: { innerText: 'Sign in to your mailbox' },
      querySelector: () => (pageHasCaptcha ? {} : null),
    },
    fetch: async (reqPath, opts) => {
      inPageFetches.push({ reqPath, method: opts.method, headers: opts.headers, credentials: opts.credentials });
      if (reqPath === '/api/auth/login') {
        return { ok: true, status: 200, json: async () => ({ token: 'tok-same-origin', email: 'u@wapium.com' }) };
      }
      if (reqPath.startsWith('/api/emails/list?')) {
        return { ok: true, status: 200, json: async () => ({ emails: [{ id: 'm1', subject: 'Use code 654321 to log in', from_address: 'security@mail.meta.com' }] }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not_found' }) };
    },
    chrome: {
      tabs: {
        create: async ({ url, active }) => {
          createdUrls.push({ url, active });
          const id = nextTabId++;
          const tab = { id, url, status: 'complete' };
          tabs.set(id, tab);
          return tab;
        },
        get: async (id) => {
          const tab = tabs.get(id);
          if (!tab) throw new Error('No tab');
          return tab;
        },
        remove: async (id) => {
          removedIds.push(id);
          tabs.delete(id);
        },
      },
      scripting: {
        executeScript: async ({ target, func, args }) => {
          assert.ok(tabs.has(target.tabId));
          const result = await func(...args);
          return [{ result }];
        },
      },
    },
  };

  vm.runInNewContext(
    `${fnSrc}\nthis.__api = { tmailCreateSession, tmailListEmails, tmailFetchInPage, closeTabSafe };`,
    sandbox,
  );

  // 1. Reusable tabContext opens 1 background tab and reuses it for login + list
  const ctx = { tabId: null };
  const sess = await sandbox.__api.tmailCreateSession('u@wapium.com', 'secret', 'https://tmail.pk/login', ctx);
  assert.equal(sess.token, 'tok-same-origin');
  assert.equal(createdUrls.length, 1);
  assert.deepEqual(createdUrls[0], { url: 'https://tmailgo.com/login', active: false });
  assert.equal(ctx.tabId, 100);

  const emails = await sandbox.__api.tmailListEmails('u@wapium.com', sess.token, sess.apiBase, ctx);
  assert.equal(emails.length, 1);
  assert.equal(createdUrls.length, 1, 'should reuse open tmailgo.com tab');
  assert.equal(inPageFetches[0].reqPath, '/api/auth/login');
  assert.equal(inPageFetches[0].credentials, 'include');
  assert.equal(inPageFetches[1].reqPath, '/api/emails/list?recipient=u%40wapium.com');

  await sandbox.__api.closeTabSafe(ctx.tabId);
  assert.deepEqual(removedIds, [100]);

  // 2. Omitting tabContext closes temporary tab automatically
  const sessTemp = await sandbox.__api.tmailCreateSession('u@wapium.com', 'secret', 'https://tmail.pk/login');
  assert.equal(sessTemp.token, 'tok-same-origin');
  assert.equal(removedIds.includes(101), true);

  // 3. Disallowed path inside tmailFetchInPage is rejected without calling fetch
  const fetchCountBefore = inPageFetches.length;
  const badPathRes = await sandbox.__api.tmailFetchInPage({ path: '/api/admin/delete', method: 'POST' });
  assert.equal(badPathRes.ok, false);
  assert.equal(badPathRes.error, 'disallowed_tmail_path');
  assert.equal(inPageFetches.length, fetchCountBefore);

  // 4. Non-tmailgo origin is rejected without calling fetch
  pageOrigin = 'https://evil.example';
  pageHost = 'evil.example';
  const badOriginRes = await sandbox.__api.tmailFetchInPage({ path: '/api/auth/login', method: 'POST' });
  assert.equal(badOriginRes.ok, false);
  assert.equal(badOriginRes.error, 'unexpected_tmail_origin');
  assert.equal(inPageFetches.length, fetchCountBefore);

  // 5. CAPTCHA / human-gate pauses cleanly instead of bypassing
  pageOrigin = 'https://tmailgo.com';
  pageHost = 'tmailgo.com';
  pageHasCaptcha = true;
  await assert.rejects(
    () => sandbox.__api.tmailCreateSession('u@wapium.com', 'secret', 'https://tmailgo.com/login'),
    /CAPTCHA\/Cloudflare/i,
  );
  assert.equal(inPageFetches.length, fetchCountBefore);
});

test('content-bridge detaches superseded/orphaned instances cleanly and avoids duplicate registration', () => {
  const src = fs.readFileSync(path.join(EXT_DIR, 'content-bridge.js'), 'utf8');
  const sharedDataset = {};
  const sharedListeners = [];
  const posted = [];

  function mountBridge(runtimeId, sendMessageImpl) {
    const win = {
      location: { origin: 'https://agentlb.gotova.pl' },
      addEventListener(type, fn) { if (type === 'message') sharedListeners.push(fn); },
      removeEventListener(type, fn) {
        if (type !== 'message') return;
        const idx = sharedListeners.indexOf(fn);
        if (idx >= 0) sharedListeners.splice(idx, 1);
      },
      dispatchEvent() {},
      postMessage(msg) { posted.push(msg); },
    };
    const sandbox = {
      window: win,
      document: {
        getElementById: (id) => (id === 'museFleetSection' ? {} : null),
        documentElement: { dataset: sharedDataset },
      },
      CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
      chrome: {
        runtime: {
          id: runtimeId,
          sendMessage: sendMessageImpl,
          onMessage: { addListener() {} },
        },
      },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      decodeURIComponent,
    };
    vm.runInNewContext(src, sandbox, { filename: 'content-bridge.js' });
    // Re-running in the SAME isolated world must be a no-op
    vm.runInNewContext(src, sandbox, { filename: 'content-bridge.js' });
    return win;
  }

  let oldCalls = 0;
  let newCalls = 0;
  const oldWin = mountBridge('ext-1', () => { oldCalls += 1; });
  assert.equal(sharedListeners.length, 1);

  const newWin = mountBridge('ext-1', (_payload, cb) => {
    newCalls += 1;
    cb({ ok: true, version: '2.2.2' });
  });
  assert.equal(sharedListeners.length, 2);

  // Dispatching a page message should cause old instance to self-detach without calling sendMessage,
  // while the new instance answers cleanly.
  const snapshot = [...sharedListeners];
  for (const fn of snapshot) {
    const srcWin = fn === snapshot[0] ? oldWin : newWin;
    fn({
      source: srcWin,
      origin: 'https://agentlb.gotova.pl',
      data: { channel: 'agentlb-muse-ext-req', reqId: 'r1', action: 'ping' },
    });
  }
  assert.equal(oldCalls, 0);
  assert.equal(newCalls, 1);
  assert.equal(sharedListeners.length, 1);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].result.ok, true);
});

test('reinjectAgentLbTabs only injects content-bridge.js into allowed AgentLB tabs missing a live v2.4.0 bridge', async () => {
  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const start = bgSrc.indexOf('const EXT_VERSION =');
  const allowEnd = bgSrc.indexOf('function isAllowedSender(');
  const helpersStart = bgSrc.indexOf('function sendToTabAsync(');
  const helpersEnd = bgSrc.indexOf('async function agentLbApiBg(');
  assert.ok(start >= 0 && allowEnd > start && helpersStart > allowEnd && helpersEnd > helpersStart);

  const snippet = `${bgSrc.slice(start, allowEnd)}\n${bgSrc.slice(helpersStart, helpersEnd)}`;
  const injectedTabs = [];
  const pingResponses = {
    1: { ok: true, origin: 'https://agentlb.gotova.pl', version: '2.4.0' },
    2: null, // orphaned old content script on AgentLB tab -> needs re-injection
  };

  const sandbox = {
    URL,
    Set,
    Number,
    String,
    Boolean,
    Array,
    Promise,
    chrome: {
      runtime: { lastError: null },
      tabs: {
        query: async () => [
          { id: 1, url: 'https://agentlb.gotova.pl/' },
          { id: 2, url: 'https://agentlb.gotova.pl/#muse' },
          { id: 3, url: 'https://evil.example/' },
        ],
        get: async (id) => ({ id, url: id === 2 ? 'https://agentlb.gotova.pl/#muse' : 'https://evil.example/' }),
        sendMessage: (tabId, _msg, cb) => {
          cb(pingResponses[tabId] || { ok: false, error: 'no_receiver' });
        },
      },
      scripting: {
        executeScript: async ({ target, files }) => {
          injectedTabs.push({ tabId: target.tabId, files: Array.from(files) });
          pingResponses[target.tabId] = { ok: true, origin: 'https://agentlb.gotova.pl', version: '2.4.0' };
          return [];
        },
      },
    },
  };

  vm.runInNewContext(`${snippet}\nthis.__reinject = reinjectAgentLbTabs;`, sandbox);
  const count = await sandbox.__reinject();
  assert.equal(count, 1);
  assert.deepEqual(injectedTabs, [{ tabId: 2, files: ['content-bridge.js'] }]);
});

test('configureMusePermissionsInPage switches Browser + Google Drive dropdowns to Zezwól and pauses cleanly on Google Drive OAuth', async () => {
  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const start = bgSrc.indexOf('async function configureMusePermissionsInPage(');
  const end = bgSrc.indexOf('async function configureMusePermissionsOnTab(');
  assert.ok(start > 0 && end > start);
  const fnSrc = bgSrc.slice(start, end);

  // 1. Rejects non-muse.ai origin
  const badSandbox = {
    window: { location: { hostname: 'accounts.google.com' } },
    document: {},
    String, Boolean, Promise, Array, WeakSet, Set, Math, setTimeout: (fn) => fn(),
  };
  vm.runInNewContext(`${fnSrc}\nthis.__run = configureMusePermissionsInPage;`, badSandbox);
  const wrongOrigin = await badSandbox.__run({ triggerDriveConnect: true });
  assert.equal(wrongOrigin.ok, false);
  assert.equal(wrongOrigin.status, 'wrong_origin');

  // 2. Simulated Muse Settings DOM: Przeglądarka ("Zapytaj" -> "Zezwól") + Łączniki -> Dysk Google ("Wyświetl" -> "Zapytaj" -> "Zezwól")
  function makeMusePermHarness({ driveConnected }) {
    let activeTab = 'general';
    let inDriveDetail = false;
    let menuOpenFor = null;
    let connectClicked = false;
    let closed = false;

    function mkEl(props) {
      const el = {
        tagName: (props.tagName || 'BUTTON').toUpperCase(),
        innerText: props.text || '',
        textContent: props.text || '',
        disabled: false,
        children: props.children || [],
        parentElement: null,
        scrollHeight: 200,
        clientHeight: 200,
        scrollTop: 0,
        getAttribute(a) {
          if (a === 'aria-label') return props.ariaLabel || null;
          if (a === 'role') return props.role || null;
          return null;
        },
        getBoundingClientRect() {
          return props.rect || { left: 400, right: 520, top: 200, bottom: 236, width: 120, height: 36 };
        },
        closest() { return el; },
        scrollIntoView() {},
        click() { if (props.onClick) props.onClick(el); },
        querySelector(sel) { return props.querySelector ? props.querySelector(sel) : null; },
        querySelectorAll(sel) { return props.querySelectorAll ? props.querySelectorAll(sel) : []; },
      };
      for (const ch of el.children) ch.parentElement = el;
      return el;
    }

    const browserDropdown = mkEl({
      text: 'Zapytaj',
      rect: { left: 600, right: 690, top: 260, bottom: 292, width: 90, height: 32 },
      onClick() { menuOpenFor = browserDropdown; },
    });
    const driveDropdown = mkEl({
      text: 'Zapytaj',
      rect: { left: 600, right: 690, top: 320, bottom: 352, width: 90, height: 32 },
      onClick() { menuOpenFor = driveDropdown; },
    });
    const allowMenuOption = mkEl({
      text: 'Zezwól',
      role: 'menuitem',
      onClick() {
        if (menuOpenFor) {
          menuOpenFor.innerText = 'Zezwól';
          menuOpenFor.textContent = 'Zezwól';
          menuOpenFor = null;
        }
      },
    });
    const navBrowser = mkEl({
      text: 'Przeglądarka',
      rect: { left: 120, right: 240, top: 180, bottom: 212, width: 120, height: 32 },
      onClick() { activeTab = 'browser'; inDriveDetail = false; },
    });
    const navConnectors = mkEl({
      text: 'Łączniki',
      rect: { left: 120, right: 240, top: 220, bottom: 252, width: 120, height: 32 },
      onClick() { activeTab = 'connectors'; inDriveDetail = false; },
    });
    const driveTitle = mkEl({
      tagName: 'DIV',
      text: 'Dysk Google',
      rect: { left: 360, right: 480, top: 220, bottom: 244, width: 120, height: 24 },
    });
    const driveActionBtn = mkEl({
      text: driveConnected ? 'Wyświetl' : 'Połącz',
      rect: { left: 620, right: 700, top: 220, bottom: 250, width: 80, height: 30 },
      onClick() {
        if (driveConnected) inDriveDetail = true;
        else connectClicked = true;
      },
    });
    const driveRow = mkEl({
      tagName: 'DIV',
      text: driveConnected ? 'Dysk Google Wyświetl' : 'Dysk Google Połącz',
      rect: { left: 350, right: 710, top: 210, bottom: 266, width: 360, height: 56 },
      children: [driveTitle, driveActionBtn],
      querySelectorAll(sel) {
        if (sel.includes('button')) return [driveActionBtn];
        return [];
      },
    });
    const closeBtn = mkEl({
      ariaLabel: 'Close',
      rect: { left: 740, right: 772, top: 110, bottom: 142, width: 32, height: 32 },
      onClick() { closed = true; },
    });

    const dialog = mkEl({
      tagName: 'DIV',
      role: 'dialog',
      text: 'Ustawienia Przeglądarka Łączniki',
      rect: { left: 100, right: 780, top: 100, bottom: 680, width: 680, height: 580 },
      querySelector(sel) {
        if (sel.includes('Close')) return closeBtn;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'select') return [];
        if (sel.includes('[role="tab"]')) return [navBrowser, navConnectors];
        if (sel.includes('combobox')) {
          if (activeTab === 'browser') return [browserDropdown];
          if (activeTab === 'connectors' && inDriveDetail) return [driveDropdown];
          return [];
        }
        if (sel.includes('h3')) {
          return activeTab === 'connectors' && !inDriveDetail ? [driveTitle] : [];
        }
        return [];
      },
    });
    driveRow.parentElement = dialog;

    const sandbox = {
      String, Boolean, Promise, Array, WeakSet, Set, Math,
      Event: class {},
      KeyboardEvent: class {},
      setTimeout: (fn) => fn(),
      window: {
        location: { hostname: 'muse.ai' },
        innerHeight: 900,
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      },
      document: {
        dispatchEvent() {},
        querySelector: () => null,
        querySelectorAll(sel) {
          if (sel.includes('[role="dialog"]')) return closed ? [] : [dialog];
          if (sel.includes('[role="menuitem"]')) return menuOpenFor ? [allowMenuOption] : [];
          return [];
        },
      },
    };
    vm.runInNewContext(`${fnSrc}\nthis.__run = configureMusePermissionsInPage;`, sandbox);
    return {
      run: (opts) => sandbox.__run(opts),
      getState: () => ({
        browserVal: browserDropdown.textContent,
        driveVal: driveDropdown.textContent,
        connectClicked,
        closed,
      }),
    };
  }

  // Connected GD: configures both Browser and Google Drive to Zezwól and closes dialog
  const h1 = makeMusePermHarness({ driveConnected: true });
  const r1 = await h1.run({ triggerDriveConnect: true });
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'configured');
  assert.equal(r1.driveConnected, true);
  assert.equal(r1.browserChanged, 1);
  assert.equal(r1.driveChanged, 1);
  assert.equal(h1.getState().browserVal, 'Zezwól');
  assert.equal(h1.getState().driveVal, 'Zezwól');
  assert.equal(h1.getState().closed, true);

  // Disconnected GD with triggerDriveConnect: configures Browser, clicks Połącz, and hands off to human OAuth
  const h2 = makeMusePermHarness({ driveConnected: false });
  const r2 = await h2.run({ triggerDriveConnect: true });
  assert.equal(r2.ok, true);
  assert.equal(r2.status, 'needs_drive_oauth');
  assert.equal(r2.driveConnected, false);
  assert.equal(r2.browserChanged, 1);
  assert.equal(h2.getState().connectClicked, true);
});

test('extension v2.4.0 exposes egress region selector in Auto-dodaj and forwards vpnRegion to AgentLB', () => {
  const popupHtml = fs.readFileSync(path.join(EXT_DIR, 'popup.html'), 'utf8');
  const popupJs = fs.readFileSync(path.join(EXT_DIR, 'popup.js'), 'utf8');
  const bgJs = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');

  assert.match(popupHtml, /<select\s+id="onboardRegion">/);
  assert.match(popupJs, /function populateRegionSelect\(regions,\s*defaultRegion\)/);
  assert.match(popupJs, /populateRegionSelect\(res\.data\.regions,\s*res\.data\.defaultRegion\)/);
  assert.match(popupJs, /chrome\.storage\.local\.set\(\{\s*onboardRegion:\s*savedOnboardRegion\s*\}\)/);
  assert.match(popupJs, /vpnRegion:\s*\(elOnboardRegion && elOnboardRegion\.value\)/);
  assert.match(bgJs, /if \(chosenRegion\) createBody\.vpnRegion = chosenRegion;/);
  assert.match(bgJs, /if \(chosenRegion\) patchBody\.vpnRegion = chosenRegion;/);
});
