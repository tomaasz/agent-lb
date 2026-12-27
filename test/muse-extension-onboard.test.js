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

test('MV3 manifest v2.6.2 includes alarms permission, spanning incognito, valid match patterns, scripting & nativeMessaging permissions, and tmailgo/tuan89 host permissions', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '2.6.2');
  assert.equal(manifest.incognito, 'spanning');
  assert.ok(manifest.host_permissions.includes('https://tuan89.site/*'));
  assert.equal(manifest.permissions.includes('alarms'), true);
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

test('reinjectAgentLbTabs only injects content-bridge.js into allowed AgentLB tabs missing a live v2.6.2 bridge', async () => {
  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const start = bgSrc.indexOf('const EXT_VERSION =');
  const allowEnd = bgSrc.indexOf('function isAllowedSender(');
  const helpersStart = bgSrc.indexOf('function sendToTabAsync(');
  const helpersEnd = bgSrc.indexOf('async function agentLbApiBg(');
  assert.ok(start >= 0 && allowEnd > start && helpersStart > allowEnd && helpersEnd > helpersStart);

  const snippet = `${bgSrc.slice(start, allowEnd)}\n${bgSrc.slice(helpersStart, helpersEnd)}`;
  const injectedTabs = [];
  const pingResponses = {
    1: { ok: true, origin: 'https://agentlb.gotova.pl', version: '2.6.2' },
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
          pingResponses[target.tabId] = { ok: true, origin: 'https://agentlb.gotova.pl', version: '2.6.2' };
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

test('extension v2.6.2 exposes egress region selector in Auto-dodaj and forwards vpnRegion to AgentLB', () => {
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

test('private window open isolates incognito cookies, reveals password via background API, autofills login, and reads cookies back from incognito', async () => {
  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const onboardSrc = fs.readFileSync(path.join(EXT_DIR, 'onboard-utils.js'), 'utf8');

  let incognitoAllowed = false;
  const stores = {
    '0': [
      { name: 'hatch_sess', value: 'normal-sess', domain: '.muse.ai', path: '/', secure: true, httpOnly: true, sameSite: 'lax', storeId: '0' },
    ],
    '1': [
      { name: 'hatch_sess', value: 'old-incog', domain: '.muse.ai', path: '/', secure: true, httpOnly: true, sameSite: 'lax', storeId: '1' },
    ],
  };
  let nextWinId = 100;
  let nextTabId = 500;
  const openTabs = new Map([
    [1, { id: 1, windowId: 1, url: 'https://agentlb.gotova.pl/', incognito: false, status: 'complete' }],
  ]);
  const storeTabs = { '0': [1], '1': [] };
  const removedCookies = [];
  const setCookies = [];
  const execScripts = [];
  const revealedApiPaths = [];
  const autoImportedBodies = [];
  const refreshEvents = [];
  const closedTabIds = [];

  let messageListener = null;
  let tabRemovedListener = null;
  const sandbox = {
    URL,
    Date,
    Set,
    Map,
    RegExp,
    Number,
    String,
    Array,
    Object,
    Boolean,
    Math,
    JSON,
    Promise,
    encodeURIComponent,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
    importScripts() {
      vm.runInContext(onboardSrc, sandbox);
    },
    chrome: {
      extension: {
        isAllowedIncognitoAccess(cb) { cb(incognitoAllowed); },
      },
      runtime: {
        id: 'ext-incog',
        lastError: null,
        onMessage: { addListener(fn) { messageListener = fn; } },
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
      },
      windows: {
        async create(opts) {
          assert.equal(opts.incognito, true);
          const id = ++nextWinId;
          const tabId = ++nextTabId;
          const tab = { id: tabId, windowId: id, url: opts.url, incognito: true, status: 'complete' };
          openTabs.set(tabId, tab);
          storeTabs['1'].push(tabId);
          return { id, incognito: true, tabs: [tab] };
        },
        async remove(id) {
          for (const [tid, t] of openTabs.entries()) {
            if (t.windowId === id) {
              openTabs.delete(tid);
              storeTabs['1'] = storeTabs['1'].filter((x) => x !== tid);
            }
          }
        },
      },
      tabs: {
        onRemoved: { addListener(fn) { tabRemovedListener = fn; } },
        async create(opts) {
          const tabId = ++nextTabId;
          const tab = { id: tabId, windowId: 1, url: opts.url, incognito: false, status: 'complete' };
          openTabs.set(tabId, tab);
          return tab;
        },
        async remove(tabId) {
          closedTabIds.push(tabId);
          openTabs.delete(tabId);
        },
        async update(tabId, props) {
          const t = openTabs.get(tabId);
          if (!t) throw new Error('missing tab');
          Object.assign(t, props);
          return t;
        },
        async get(tabId) {
          return openTabs.get(tabId) || null;
        },
        async query() {
          return Array.from(openTabs.values());
        },
        sendMessage(tabId, msg, cb) {
          if (msg?.type === 'AGENTLB_TAB_PING') {
            cb({ ok: true, origin: 'https://agentlb.gotova.pl', version: '2.6.2' });
            return;
          }
          if (msg?.type === 'AGENTLB_TAB_MUSE_REFRESH') {
            refreshEvents.push(msg);
            cb({ ok: true });
            return;
          }
          if (msg?.type === 'AGENTLB_TAB_API') {
            if (String(msg.path || '').endsWith('/import-session')) {
              autoImportedBodies.push({ path: msg.path, body: msg.body });
              cb({
                ok: true,
                status: 200,
                data: {
                  ok: true,
                  imported: { cookieCount: msg.body?.cookies?.length || 0 },
                  probe: { state: 'healthy', usage: { weeklyUsedPct: 21 } },
                },
              });
              return;
            }
            revealedApiPaths.push(`${msg.method} ${msg.path}`);
            cb({ ok: true, status: 200, data: { ok: true, password: 'secret-muse-password' } });
            return;
          }
          cb({ ok: true });
        },
      },
      cookies: {
        async getAllCookieStores() {
          return Object.entries(storeTabs).map(([id, tabIds]) => ({ id, tabIds: [...tabIds] }));
        },
        async getAll({ domain, storeId }) {
          const sid = storeId || '0';
          return (stores[sid] || []).filter((c) => c.domain === domain || c.domain === `.${domain}`);
        },
        async remove(details) {
          removedCookies.push(details);
          const sid = details.storeId || '0';
          stores[sid] = (stores[sid] || []).filter((c) => c.name !== details.name);
        },
        async set(details) {
          setCookies.push(details);
          const sid = details.storeId || '0';
          if (!stores[sid]) stores[sid] = [];
          stores[sid].push({
            name: details.name,
            value: details.value,
            domain: details.domain || '.muse.ai',
            path: details.path || '/',
            secure: Boolean(details.secure),
            httpOnly: Boolean(details.httpOnly),
            sameSite: details.sameSite || 'lax',
            storeId: sid,
          });
          return details;
        },
      },
      scripting: {
        async executeScript({ target, func, args }) {
          if (func && func.name === 'tmailFetchInPage') {
            const req = args?.[0] || {};
            const reqPath = String(req.path || '');
            if (reqPath.includes('/api/auth/login')) {
              return [{ result: { ok: true, status: 200, json: { token: 'tmail-tok' } } }];
            }
            if (reqPath.includes('/api/emails/list')) {
              return [{
                result: {
                  ok: true,
                  status: 200,
                  json: {
                    emails: [{
                      id: 'mail-otp-1',
                      from_address: 'security@mail.meta.com',
                      subject: 'Use code 482915 to log in',
                      received_at: new Date().toISOString(),
                    }],
                  },
                },
              }];
            }
            return [{ result: { ok: true, status: 200, json: {} } }];
          }
          execScripts.push({ tabId: target.tabId, stepInput: args?.[0] });
          if (execScripts.length === 1) return [{ result: { status: 'submitted_email' } }];
          if (execScripts.length === 2) return [{ result: { status: 'needs_otp' } }];
          if (execScripts.length === 3 && args?.[0]?.otpCode === '482915') {
            // Simulate Muse setting fresh session cookies (including hatch_vml) in incognito store '1' on login completion
            stores['1'].push({
              name: 'hatch_vml',
              value: 'fresh-incog-vml',
              domain: '.muse.ai',
              path: '/',
              secure: true,
              httpOnly: true,
              sameSite: 'lax',
              storeId: '1',
            });
            return [{ result: { status: 'submitted_otp', code: '482915' } }];
          }
          return [{ result: { status: 'logged_in' } }];
        },
      },
      storage: { local: { async set() {}, async get() { return {}; } } },
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bgSrc, sandbox, { filename: 'background.js' });
  assert.ok(messageListener);

  const callBg = (message, senderTabId = 1) => new Promise((resolve) => {
    messageListener(
      message,
      { id: 'ext-incog', url: 'https://agentlb.gotova.pl/', tab: { id: senderTabId, url: 'https://agentlb.gotova.pl/' } },
      resolve,
    );
  });

  // 1. Fails closed with actionable guidance when incognito access is disabled
  const denied = await callBg({
    type: 'AGENTLB_MUSE_OPEN_SESSION',
    accountName: 'muse-4',
    email: 'user@wapium.com',
    hasPassword: true,
    freshLogin: true,
    cookies: [],
    baseUrl: 'https://muse.ai/',
  });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /incognito/i);
  assert.equal(stores['0'].length, 1, 'normal browser profile cookies must never be touched');

  // 2. With incognito allowed: opens private window, clears ONLY store 1, reveals password via API, autofills login
  incognitoAllowed = true;
  const opened = await callBg({
    type: 'AGENTLB_MUSE_OPEN_SESSION',
    accountName: 'muse-4',
    email: 'user@wapium.com',
    hasPassword: true,
    freshLogin: true,
    cookies: [],
    baseUrl: 'https://muse.ai/',
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.incognito, true);
  assert.equal(opened.freshLogin, true);
  assert.equal(opened.autofillStarted, true);
  assert.deepEqual(revealedApiPaths, ['POST /agent-lb/api/muse/accounts/muse-4/password/reveal']);
  assert.equal(stores['0'].length, 1, 'normal browser profile cookies remain untouched');
  assert.equal(removedCookies.every((c) => c.storeId === '1'), true);
  assert.equal(setCookies.length, 0, 'freshLogin does not inject stale cookies');

  // Flush microtask queue so the mocked autofill loop completes email -> needs_otp -> tmailgo OTP -> submitted_otp -> logged_in -> auto-import-session
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
  assert.ok(execScripts.length >= 4, 'autofill should execute email, needs_otp, OTP paste, and logged_in check');
  assert.equal(execScripts[0].stepInput.email, 'user@wapium.com');
  assert.equal(execScripts[0].stepInput.password, 'secret-muse-password');
  assert.equal(execScripts[2].stepInput.otpCode, '482915', 'autofill must paste 6-digit OTP fetched from tmailgo.com');
  assert.ok(closedTabIds.length >= 1, 'temporary tmailgo helper tab must be closed after OTP paste');
  assert.equal(autoImportedBodies.length, 1, 'logged_in must auto-save fresh incognito cookies to AgentLB');
  assert.equal(autoImportedBodies[0].path, '/agent-lb/api/muse/accounts/muse-4/import-session');
  assert.equal(autoImportedBodies[0].body.verify, true);
  assert.equal(autoImportedBodies[0].body.cookies.some((c) => c.name === 'hatch_vml' && c.value === 'fresh-incog-vml'), true);
  assert.equal(refreshEvents.length, 1, 'auto-save must notify dashboard tab to refresh Muse fleet');
  assert.equal(refreshEvents[0].accountName, 'muse-4');
  assert.equal(refreshEvents[0].ok, true);
  assert.equal(refreshEvents[0].weeklyUsedPct, 21);

  // 2b. AGENTLB_MUSE_GET_COOKIES reads from incognito store '1' first (never leaking store '0')
  const gotIncog = await callBg({ type: 'AGENTLB_MUSE_GET_COOKIES' });
  assert.equal(gotIncog.ok, true);
  assert.equal(gotIncog.cookies.some((c) => c.name === 'hatch_vml' && c.value === 'fresh-incog-vml'), true);

  // 2c. When private login tab is open with 0 cookies in store '1', GET_COOKIES must NOT leak normal-profile store '0' cookies
  stores['1'] = [];
  const beforeLogin = await callBg({ type: 'AGENTLB_MUSE_GET_COOKIES' });
  assert.equal(beforeLogin.ok, true);
  assert.equal(beforeLogin.museCookieCount, 0, 'must not silently fall back to normal profile while private login tab is open');

  // 4. After closing private tab, AGENTLB_MUSE_GET_COOKIES falls back to default store '0'
  openTabs.delete(opened.tabId);
  storeTabs['1'] = [];
  tabRemovedListener(opened.tabId);
  const gotDefault = await callBg({ type: 'AGENTLB_MUSE_GET_COOKIES' });
  assert.equal(gotDefault.ok, true);
  assert.equal(gotDefault.cookies.some((c) => c.name === 'hatch_sess' && c.value === 'normal-sess'), true);

  // 5. Healthy session (`freshLogin: false`) injects cookies into incognito store '1' WITHOUT calling /password/reveal upfront
  const revealCountBefore = revealedApiPaths.length;
  const openedHealthy = await callBg({
    type: 'AGENTLB_MUSE_OPEN_SESSION',
    accountName: 'muse-10',
    email: 'healthy@wapium.com',
    hasPassword: true,
    freshLogin: false,
    cookies: [{ name: 'hatch_sess', value: 'good-sess', domain: '.muse.ai', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
    baseUrl: 'https://muse.ai/',
  });
  assert.equal(openedHealthy.ok, true);
  assert.equal(openedHealthy.freshLogin, false);
  assert.equal(openedHealthy.appliedCount, 1);
  assert.equal(revealedApiPaths.length, revealCountBefore, 'healthy session must not reveal password upfront');
  assert.equal(setCookies.every((c) => c.storeId === '1'), true);
  openTabs.delete(openedHealthy.tabId);
  storeTabs['1'] = [];
  tabRemovedListener(openedHealthy.tabId);

  // 6. Non-Tmail account (e.g. @gmail.com) hitting needs_otp must NEVER send credentials to tmailgo.com
  //    and after manualHandoff stays strictly passive until the user finishes logging in (or closes the tab).
  let tmailCalledForGmail = false;
  let gmailChecks = 0;
  let passiveStepInput = null;
  const prevExec = sandbox.chrome.scripting.executeScript;
  sandbox.chrome.scripting.executeScript = async ({ target, func, args }) => {
    if (func && func.name === 'tmailFetchInPage') {
      tmailCalledForGmail = true;
      return [{ result: { ok: false, status: 500, json: {} } }];
    }
    execScripts.push({ tabId: target.tabId, stepInput: args?.[0] });
    gmailChecks += 1;
    if (gmailChecks === 1) return [{ result: { status: 'needs_otp' } }];
    passiveStepInput = args?.[0] || null;
    return [{ result: { status: 'logged_in' } }];
  };
  const openedGmail = await callBg({
    type: 'AGENTLB_MUSE_OPEN_SESSION',
    accountName: 'muse-1',
    email: 'personal@gmail.com',
    hasPassword: true,
    freshLogin: true,
    cookies: [],
    baseUrl: 'https://muse.ai/',
  });
  assert.equal(openedGmail.ok, true);
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(tmailCalledForGmail, false, 'must never send non-Tmail credentials to tmailgo.com');
  assert.equal(passiveStepInput?.passive, true, 'manualHandoff must pass passive: true');
  assert.equal(passiveStepInput?.password, '', 'manualHandoff must clear password');
  assert.equal(passiveStepInput?.canClickButton, false, 'manualHandoff must never click buttons');
  sandbox.chrome.scripting.executeScript = prevExec;
  openTabs.delete(openedGmail.tabId);
  storeTabs['1'] = [];
  tabRemovedListener(openedGmail.tabId);

  // 7. Regression: inspectAndActOnLoginPage with passive: true never clicks "Zaloguj się kodem" on password screen
  const fnStart = bgSrc.indexOf('function inspectAndActOnLoginPage(');
  const fnEnd = bgSrc.indexOf('\nasync function configureMusePermissionsInPage(');
  assert.ok(fnStart >= 0 && fnEnd > fnStart);
  let altCodeClicked = false;
  const pwdInput = {
    tagName: 'INPUT',
    type: 'password',
    disabled: false,
    readOnly: false,
    value: '',
    getAttribute: () => '',
    getBoundingClientRect: () => ({ width: 200, height: 36 }),
  };
  const codeAltBtn = {
    tagName: 'BUTTON',
    type: 'button',
    disabled: false,
    innerText: 'Zaloguj się kodem',
    textContent: 'Zaloguj się kodem',
    getAttribute: () => '',
    getBoundingClientRect: () => ({ width: 180, height: 36 }),
    click() { altCodeClicked = true; },
  };
  const passiveSandbox = {
    window: {
      location: { href: 'https://auth.meta.com/login', hostname: 'auth.meta.com', pathname: '/login' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    },
    document: {
      title: 'Log in',
      body: { innerText: 'Enter password or Zaloguj się kodem' },
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === 'input') return [pwdInput];
        if (sel.includes('button')) return [codeAltBtn];
        return [];
      },
    },
    Array,
    String,
    Boolean,
    Number,
    RegExp,
  };
  vm.runInNewContext(`${bgSrc.slice(fnStart, fnEnd)}\nthis.__inspect = inspectAndActOnLoginPage;`, passiveSandbox);
  const passiveOut = passiveSandbox.__inspect({
    passive: true,
    email: '',
    password: '',
    emailSubmitted: true,
    passwordSubmitted: true,
    canClickButton: false,
  });
  assert.equal(passiveOut.status, 'waiting');
  assert.equal(altCodeClicked, false, 'passive mode must never click alternative login buttons');
});

test('auto-renew selects only eligible due Tmail accounts, schedules alarms, renews in 1 private window, and closes it', async () => {
  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const onboardSrc = fs.readFileSync(path.join(EXT_DIR, 'onboard-utils.js'), 'utf8');

  const nowMs = Date.parse('2026-12-27T15:00:00Z');
  const createdAlarms = [];
  const clearedAlarms = [];
  const removedWindows = [];
  const renewDoneEvents = [];
  const importedAccounts = [];
  const storedState = { autoRenewEnabled: true, autoRenewIntervalMin: 60, autoRenewLeadHours: 6 };
  const openTabs = new Map([
    [1, { id: 1, windowId: 1, url: 'https://agentlb.gotova.pl/', incognito: false, status: 'complete' }],
  ]);
  const storeTabs = { '0': [1], '1': [] };
  const stores = { '0': [], '1': [] };
  let nextWinId = 200;
  let nextTabId = 600;
  let loginStep = 0;
  let messageListener = null;

  const mockAccounts = [
    { name: 'muse-1', enabled: true, email: 'me@gmail.com', hasPassword: true, hasSession: true, state: 'login_required', egress: { ok: true } },
    { name: 'muse-4', enabled: true, email: 'a@wapium.com', hasPassword: true, hasSession: true, state: 'login_required', vmAuthExpiresAt: null, vmAuthExpiringSoon: true, egress: { ok: true } },
    { name: 'muse-10', enabled: true, email: 'b@wapium.com', hasPassword: true, hasSession: true, state: 'healthy', vmAuthExpiresAt: '2026-12-29T15:00:00.000Z', vmAuthExpiringSoon: false, egress: { ok: true } },
    { name: 'muse-13', enabled: true, email: 'c@wapium.com', hasPassword: true, hasSession: true, state: 'vpn_unavailable', vmAuthExpiresAt: null, vmAuthExpiringSoon: true, egress: { ok: false } },
    { name: 'muse-off', enabled: false, email: 'd@wapium.com', hasPassword: true, hasSession: false, state: 'disabled', egress: { ok: true } },
  ];

  const sandbox = {
    URL,
    Date,
    Set,
    Map,
    RegExp,
    Number,
    String,
    Array,
    Object,
    Boolean,
    Math,
    JSON,
    Promise,
    encodeURIComponent,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
    importScripts() { vm.runInContext(onboardSrc, sandbox); },
    chrome: {
      extension: { isAllowedIncognitoAccess(cb) { cb(true); } },
      alarms: {
        onAlarm: { addListener() {} },
        async get() { return null; },
        async create(name, info) { createdAlarms.push({ name, info }); },
        async clear(name) { clearedAlarms.push(name); },
      },
      storage: {
        local: {
          async get(keys) {
            const out = {};
            for (const k of keys || []) if (k in storedState) out[k] = storedState[k];
            return out;
          },
          async set(patch) { Object.assign(storedState, patch); },
        },
      },
      runtime: {
        id: 'ext-renew',
        lastError: null,
        onMessage: { addListener(fn) { messageListener = fn; } },
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
      },
      windows: {
        async create(opts) {
          assert.equal(opts.incognito, true);
          const id = ++nextWinId;
          const tabId = ++nextTabId;
          const tab = { id: tabId, windowId: id, url: opts.url, incognito: true, status: 'complete' };
          openTabs.set(tabId, tab);
          storeTabs['1'].push(tabId);
          return { id, incognito: true, tabs: [tab] };
        },
        async remove(id) {
          removedWindows.push(id);
          for (const [tid, t] of openTabs.entries()) {
            if (t.windowId === id) {
              openTabs.delete(tid);
              storeTabs['1'] = storeTabs['1'].filter((x) => x !== tid);
            }
          }
        },
      },
      tabs: {
        onRemoved: { addListener() {} },
        async create(opts) {
          const tabId = ++nextTabId;
          const tab = { id: tabId, windowId: 1, url: opts.url, incognito: false, status: 'complete' };
          openTabs.set(tabId, tab);
          return tab;
        },
        async remove(tabId) { openTabs.delete(tabId); },
        async update(tabId, props) {
          const t = openTabs.get(tabId);
          Object.assign(t, props);
          return t;
        },
        async get(tabId) { return openTabs.get(tabId) || null; },
        async query() { return Array.from(openTabs.values()); },
        sendMessage(_tabId, msg, cb) {
          if (msg?.type === 'AGENTLB_TAB_PING') {
            cb({ ok: true, origin: 'https://agentlb.gotova.pl', version: '2.6.2' });
            return;
          }
          if (msg?.type === 'AGENTLB_TAB_MUSE_RENEW_DONE') {
            renewDoneEvents.push(msg);
            cb({ ok: true });
            return;
          }
          if (msg?.type === 'AGENTLB_TAB_API') {
            if (msg.method === 'GET' && msg.path === '/agent-lb/api/muse/accounts') {
              cb({ ok: true, status: 200, data: { ok: true, accounts: mockAccounts } });
              return;
            }
            if (msg.method === 'POST' && msg.path.endsWith('/password/reveal')) {
              cb({ ok: true, status: 200, data: { ok: true, password: 'pw-4' } });
              return;
            }
            if (msg.method === 'POST' && msg.path.endsWith('/import-session')) {
              importedAccounts.push(msg.path);
              cb({ ok: true, status: 200, data: { ok: true, imported: { cookieCount: msg.body.cookies.length }, probe: { state: 'healthy', usage: { weeklyUsedPct: 0 } } } });
              return;
            }
          }
          cb({ ok: true });
        },
      },
      cookies: {
        async getAllCookieStores() {
          return Object.entries(storeTabs).map(([id, tabIds]) => ({ id, tabIds: [...tabIds] }));
        },
        async getAll({ domain, storeId }) {
          const sid = storeId || '0';
          return (stores[sid] || []).filter((c) => c.domain === domain || c.domain === `.${domain}`);
        },
        async remove(details) {
          const sid = details.storeId || '0';
          stores[sid] = (stores[sid] || []).filter((c) => c.name !== details.name);
        },
      },
      scripting: {
        async executeScript({ func, args }) {
          if (func && func.name === 'tmailFetchInPage') {
            const reqPath = String(args?.[0]?.path || '');
            if (reqPath.includes('/api/auth/login')) return [{ result: { ok: true, status: 200, json: { token: 'tk' } } }];
            if (reqPath.includes('/api/emails/list')) {
              return [{
                result: {
                  ok: true,
                  status: 200,
                  json: { emails: [{ id: 'm1', from_address: 'security@mail.meta.com', subject: 'Use code 771122 to log in', received_at: new Date().toISOString() }] },
                },
              }];
            }
          }
          loginStep += 1;
          if (loginStep === 1) return [{ result: { status: 'submitted_email' } }];
          if (loginStep === 2) return [{ result: { status: 'needs_otp' } }];
          if (loginStep === 3) {
            stores['1'].push({ name: 'hatch_vml', value: 'new-vml', domain: '.muse.ai', path: '/', secure: true, httpOnly: true, sameSite: 'lax', storeId: '1' });
            return [{ result: { status: 'submitted_otp', code: '771122' } }];
          }
          return [{ result: { status: 'logged_in' } }];
        },
      },
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${bgSrc}\nthis.__selectRenew = selectMuseAccountsForRenewal;`, sandbox, { filename: 'background.js' });

  // 1. Selector filters strictly to enabled due Tmail accounts with healthy egress
  const picked = sandbox.__selectRenew(mockAccounts, { nowMs, leadHours: 6 });
  assert.deepEqual(Array.from(picked, (a) => a.name), ['muse-4']);

  // 2. Alarm config updates period cleanly and disables when enabled: false
  const callBg = (message) => new Promise((resolve) => {
    messageListener(
      message,
      { id: 'ext-renew', url: 'https://agentlb.gotova.pl/', tab: { id: 1, url: 'https://agentlb.gotova.pl/' } },
      resolve,
    );
  });
  const cfgRes = await callBg({ type: 'AGENTLB_MUSE_AUTO_RENEW_CONFIG', enabled: true, intervalMin: 45 });
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.config.intervalMin, 45);
  assert.equal(createdAlarms.some((a) => a.name === 'agentlb_muse_auto_renew' && a.info.periodInMinutes === 45), true);

  const offRes = await callBg({ type: 'AGENTLB_MUSE_AUTO_RENEW_CONFIG', enabled: false });
  assert.equal(offRes.config.enabled, false);
  assert.equal(clearedAlarms.includes('agentlb_muse_auto_renew'), true);

  // 3. Manual renew_expired runs in 1 incognito window, imports muse-4, emits renew_batch_done, and closes the window
  const started = await callBg({ type: 'AGENTLB_MUSE_RENEW_EXPIRED' });
  assert.equal(started.ok, true);
  assert.equal(started.started, true);
  assert.equal(started.total, 1);
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
  assert.deepEqual(importedAccounts, ['/agent-lb/api/muse/accounts/muse-4/import-session']);
  assert.equal(renewDoneEvents.length, 1);
  assert.equal(renewDoneEvents[0].renewed, 1);
  assert.equal(removedWindows.length, 1, 'batch renew must close temporary private window when finished');
});

test('content-bridge allows POST /password/reveal via AGENTLB_TAB_API and never forwards plaintext password from postMessage', async () => {
  const src = fs.readFileSync(path.join(EXT_DIR, 'content-bridge.js'), 'utf8');
  let runtimeListener = null;
  let pageListener = null;
  const sentToBg = [];
  const fetchCalls = [];
  const mockWin = {
    location: { origin: 'https://agentlb.gotova.pl' },
    addEventListener(ev, fn) { if (ev === 'message') pageListener = fn; },
    dispatchEvent() {},
    postMessage() {},
  };
  const sandbox = {
    window: mockWin,
    document: {
      getElementById: (id) => (id === 'museFleetSection' ? {} : null),
      documentElement: { dataset: {} },
    },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    Object,
    Array,
    String,
    Boolean,
    Date,
    Math,
    JSON,
    Promise,
    decodeURIComponent,
    fetch: async (url, opts) => {
      fetchCalls.push({ url, method: opts.method });
      return { ok: true, status: 200, json: async () => ({ ok: true, password: 'pw' }) };
    },
    chrome: {
      runtime: {
        id: 'ext-sec',
        lastError: null,
        sendMessage(payload, cb) {
          sentToBg.push(payload);
          cb({ ok: true });
        },
        onMessage: { addListener(fn) { runtimeListener = fn; } },
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'content-bridge.js' });

  // 1. Page postMessage open_session strips any rogue plaintext password field
  pageListener({
    source: mockWin,
    origin: 'https://agentlb.gotova.pl',
    data: {
      channel: 'agentlb-muse-ext-req',
      reqId: 'req-1',
      action: 'open_session',
      accountName: 'muse-4',
      email: 'user@wapium.com',
      hasPassword: true,
      freshLogin: true,
      password: 'must-not-forward',
      cookies: [],
      baseUrl: 'https://muse.ai/',
    },
  });
  assert.equal(sentToBg.length, 1);
  assert.equal(sentToBg[0].accountName, 'muse-4');
  assert.equal(sentToBg[0].hasPassword, true);
  assert.equal(sentToBg[0].freshLogin, true);
  assert.equal(Object.hasOwn(sentToBg[0], 'password'), false);

  // 2. AGENTLB_TAB_API allows POST /password/reveal strictly from extension sender
  const resp = await new Promise((resolve) => {
    runtimeListener(
      { type: 'AGENTLB_TAB_API', method: 'POST', path: '/agent-lb/api/muse/accounts/muse-4/password/reveal', body: {} },
      { id: 'ext-sec' },
      resolve,
    );
  });
  assert.equal(resp.ok, true);
  assert.equal(fetchCalls[0].url, '/agent-lb/api/muse/accounts/muse-4/password/reveal');
});

test('waitForFreshMuseCookiesInStore triggers one tab reload when hatch_vml is delayed and batch renew fails instead of importing without hatch_vml', async () => {
  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  let reloadedTabIds = [];
  let cookiePolls = 0;
  let deliverVmAuthAfterReload = true;
  const importedCalls = [];
  let messageListener = null;

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
    importScripts() {},
    AgentLbOnboardUtils: { DEFAULT_TMAIL_ACCESS_URL: 'https://tmailgo.com' },
    chrome: {
      runtime: {
        id: 'ext-vml',
        lastError: null,
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener(fn) { messageListener = fn; } },
      },
      alarms: { create() {}, clear() {}, onAlarm: { addListener() {} } },
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      storage: { local: { async get() { return {}; }, async set() {} } },
      extension: { isAllowedIncognitoAccess(cb) { cb(true); } },
      cookies: {
        async getAll({ domain }) {
          if (domain !== 'muse.ai') return [];
          cookiePolls += 1;
          const base = [{ name: 'hatch_sess', value: 's', domain: '.muse.ai', path: '/', secure: true, httpOnly: true, sameSite: 'lax', storeId: '1' }];
          if (deliverVmAuthAfterReload && reloadedTabIds.length > 0) {
            base.push({ name: 'hatch_vml', value: 'vml-after-reload', domain: '.muse.ai', path: '/', secure: true, httpOnly: true, sameSite: 'lax', storeId: '1' });
          }
          return base;
        },
        async remove() {},
        async getAllCookieStores() { return [{ id: '1', tabIds: [77] }]; },
      },
      windows: {
        async create() { return { id: 90, incognito: true, tabs: [{ id: 77, windowId: 90, incognito: true, cookieStoreId: '1', url: 'https://muse.ai/', status: 'complete' }] }; },
        async remove() {},
      },
      tabs: {
        async query() { return [{ id: 1, url: 'http://127.0.0.1:3456/' }]; },
        async get(id) { return { id, windowId: 90, incognito: true, cookieStoreId: '1', url: 'https://muse.ai/', status: 'complete' }; },
        async update(id) { return { id, url: 'https://muse.ai/' }; },
        async reload(id) { reloadedTabIds.push(id); },
        async remove() {},
        sendMessage(tabId, msg, cb) {
          if (msg.type === 'AGENTLB_TAB_PING') return cb({ ok: true, origin: 'http://127.0.0.1:3456', version: '2.6.2' });
          if (msg.type === 'AGENTLB_TAB_API') {
            if (msg.path.endsWith('/api/muse/accounts')) {
              return cb({
                ok: true,
                status: 200,
                data: {
                  accounts: [{
                    name: 'muse-7',
                    email: 'sawera@wapium.com',
                    enabled: true,
                    hasPassword: true,
                    hasSession: true,
                    state: 'healthy',
                    vmAuthExpiresAt: null,
                    vmAuthExpiringSoon: true,
                    egress: { ok: true },
                  }],
                },
              });
            }
            if (msg.path.endsWith('/password/reveal')) return cb({ ok: true, status: 200, data: { ok: true, password: 'pw' } });
            if (msg.path.endsWith('/import-session')) {
              importedCalls.push(msg.path);
              return cb({ ok: true, status: 200, data: { ok: true, imported: { cookieCount: 2 } } });
            }
          }
          return cb({ ok: true });
        },
      },
      scripting: {
        async executeScript() {
          return [{ result: { status: 'logged_in' } }];
        },
      },
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${bgSrc}\nthis.__waitFresh = waitForFreshMuseCookiesInStore;`, sandbox, { filename: 'background.js' });

  // 1. waitForFreshMuseCookiesInStore reloads tab once at reloadAtAttempt and captures hatch_vml once it arrives
  const got = await sandbox.__waitFresh('1', { cancelled: false }, { tabId: 77, maxAttempts: 15, delayMs: 0, reloadAtAttempt: 4 });
  assert.deepEqual(reloadedTabIds, [77]);
  assert.equal(got.some((c) => c.name === 'hatch_vml'), true);
  assert.ok(cookiePolls >= 5);

  // 2. If hatch_vml never arrives, batch auto-renew counts it as failed and does NOT import an incomplete session
  reloadedTabIds = [];
  deliverVmAuthAfterReload = false;
  const callBg = (message) => new Promise((resolve) => {
    messageListener(
      message,
      { id: 'ext-vml', url: 'http://127.0.0.1:3456/', tab: { id: 1, url: 'http://127.0.0.1:3456/' } },
      resolve,
    );
  });
  const res = await callBg({ type: 'AGENTLB_MUSE_RENEW_EXPIRED' });
  assert.equal(res.ok, true);
  for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r));
  assert.deepEqual(importedCalls, [], 'incomplete session without hatch_vml must not be imported by batch auto-renew');
  assert.deepEqual(reloadedTabIds, [77], 'tab should be reloaded once while waiting for hatch_vml');
});

test('parseCredentialBlocks and extractMetaOtpFromEmails support tuan89.site "Password: <url> | <pass>" format and direct API OTP', async () => {
  const entries = onboardUtils.parseCredentialBlocks(`
Email: demo.google.abc123@tuan89.site
Password: https://tuan89.site/?email=demo.google.abc123%40tuan89.site | DEMO99

Email: nopass.user@tuan89.site
Password: https://tuan89.site/?email=nopass.user%40tuan89.site

Email: reversed.user@shoptoolgiare.com
Password: REV777 | https://tuan89.site/?email=reversed.user%40shoptoolgiare.com

Email: pipepass@wapium.com
Password: secret|with|pipes
Email Access: https://tmail.pk/login
`);

  assert.equal(entries.length, 4);
  assert.deepEqual(
    {
      email: entries[0].email,
      password: entries[0].password,
      accessUrl: entries[0].accessUrl,
      mailProvider: entries[0].mailProvider,
      tmailApiBase: entries[0].tmailApiBase,
      tmailSupported: entries[0].tmailSupported,
    },
    {
      email: 'demo.google.abc123@tuan89.site',
      password: 'DEMO99',
      accessUrl: 'https://tuan89.site/',
      mailProvider: 'tuan89',
      tmailApiBase: 'https://tuan89.site',
      tmailSupported: true,
    },
  );
  assert.equal(entries[1].password, '');
  assert.equal(entries[1].mailProvider, 'tuan89');
  assert.equal(entries[1].tmailSupported, true);

  assert.equal(entries[2].password, 'REV777');
  assert.equal(entries[2].mailProvider, 'tuan89');
  assert.equal(entries[2].tmailSupported, true);

  assert.equal(entries[3].password, 'secret|with|pipes');
  assert.equal(entries[3].mailProvider, 'tmail');
  assert.equal(entries[3].tmailApiBase, 'https://tmailgo.com');

  // tuan89 JSON message schema with SQL received_at (no timezone) + otp_code
  const hit = onboardUtils.extractMetaOtpFromEmails(
    [
      {
        id: 101,
        from_email: 'security@mail.meta.com',
        sender_name: 'Meta',
        subject: 'Your Meta login code',
        snippet: 'Use 111222 to log in',
        otp_code: '111222',
        received_at: '2026-12-27 23:10:00',
      },
      {
        id: 102,
        from_email: 'security@mail.meta.com',
        sender_name: 'Meta',
        subject: 'Your Meta login code',
        snippet: 'Use 654321 to log in',
        otp_code: '654321',
        received_at: '2026-12-27 23:15:00',
      },
    ],
    { seenIds: new Set(['101']), minTimestampMs: Date.parse('2026-12-27T17:15:00Z') },
  );
  assert.ok(hit);
  assert.equal(hit.code, '654321');
  assert.equal(hit.emailId, '102');
  assert.equal(hit.metaMatch, true);

  // Direct background fetch to tuan89.site (no background tab needed) + passwordless renewal eligibility
  const bgSrc = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const fetchUrls = [];
  let messageListener = null;
  let tabCreates = 0;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
    importScripts() {},
    AgentLbOnboardUtils: onboardUtils,
    fetch: async (url) => {
      fetchUrls.push(String(url));
      if (String(url).includes('/api/temp-mail/inbox?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            messages: [{
              id: 505,
              from_email: 'security@mail.meta.com',
              sender_name: 'Meta',
              subject: 'Login code',
              snippet: 'Tap to see code',
              otp_code: '',
              received_at: '2026-12-27 23:20:00',
            }],
          }),
        };
      }
      if (String(url).includes('/api/temp-mail/message?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            message: {
              id: 505,
              from_email: 'security@mail.meta.com',
              sender_name: 'Meta',
              subject: 'Login code',
              body_text: 'Use code 482910 to log in to Meta.',
              received_at: '2026-12-27 23:20:00',
            },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
    chrome: {
      runtime: {
        id: 'ext-tuan89',
        lastError: null,
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener(fn) { messageListener = fn; } },
      },
      alarms: { create() {}, clear() {}, onAlarm: { addListener() {} } },
      action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
      storage: { local: { async get() { return {}; }, async set() {} } },
      tabs: {
        async create() { tabCreates += 1; return { id: 99 }; },
        async remove() {},
      },
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${bgSrc}\nthis.__selectRenew = selectMuseAccountsForRenewal;`, sandbox, { filename: 'background.js' });

  const otpRes = await new Promise((resolve) => {
    messageListener(
      {
        type: 'AGENTLB_MUSE_TMAIL_LATEST_OTP',
        email: 'demo.google.abc123@tuan89.site',
        password: '',
        accessUrl: 'https://tuan89.site/',
      },
      { id: 'ext-tuan89' },
      resolve,
    );
  });
  assert.equal(otpRes.ok, true);
  assert.equal(otpRes.otp.code, '482910');
  assert.equal(tabCreates, 0, 'tuan89.site direct API must not open a background tab');
  assert.equal(fetchUrls.some((u) => u.startsWith('https://tuan89.site/api/temp-mail/inbox?email=')), true);
  assert.equal(fetchUrls.some((u) => u.startsWith('https://tuan89.site/api/temp-mail/message?id=505&email=')), true);

  // selectMuseAccountsForRenewal includes passwordless tuan89.site account but still requires password for wapium.com
  const picked = sandbox.__selectRenew(
    [
      { name: 'muse-20', email: 'demo@tuan89.site', enabled: true, hasPassword: false, hasSession: true, state: 'login_required', egress: { ok: true } },
      { name: 'muse-21', email: 'demo@wapium.com', enabled: true, hasPassword: false, hasSession: true, state: 'login_required', egress: { ok: true } },
    ],
    { nowMs: Date.parse('2026-12-27T17:20:00Z'), leadHours: 6 },
  );
  assert.deepEqual(Array.from(picked, (a) => a.name), ['muse-20']);
});
