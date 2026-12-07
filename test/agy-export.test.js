import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { AccountManager } from '../src/account-manager.js';
import { AgyAccountStore, handleAgyRoute } from '../src/agy-accounts.js';
import { ClientUsageTracker } from '../src/client-usage.js';
import { atomicConfigUpdate, saveConfig } from '../src/config.js';
import { createProxyServer } from '../src/server.js';
import { isOperatorAllowedPath } from '../src/viewer-users-admin.js';
import { runAgyCommand } from '../src/cli/remote-control.js';
import { generateBashCompletion, generateZshCompletion } from '../src/cli/completions.js';
import { renderDashboardHtml } from '../src/dashboard.js';

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function makeAgyToken(email, refreshToken = `1//secret-refresh-${email}`, sub = `sub-${email}`) {
  return {
    token: {
      access_token: `ya29.access-${email}`,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: '2027-01-01T00:00:00Z',
    },
    auth_method: 'consumer',
    id_token: `hdr.${b64url({ email, sub })}.sig`,
  };
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-export-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function httpRequest(server, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: addr.port,
        path: reqPath,
        method,
        headers: {
          ...(payload != null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { json = null; }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (payload != null) req.end(payload);
    else req.end();
  });
}

function extractSessionCookie(res) {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const first = list.find((c) => c.startsWith('agentlb_session=') && !c.includes('Max-Age=0'));
  return first ? first.split(';')[0] : null;
}

function makeIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: { write(chunk) { stdout += String(chunk); } },
      stderr: { write(chunk) { stderr += String(chunk); } },
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

describe('AgyAccountStore.exportAccount', () => {
  it('resolves by id, email, and name, deep-clones token, and handles encrypted store + ambiguity', (t) => {
    const dir = makeTempDir(t);
    const file = path.join(dir, 'accounts', 'agy.json');
    const key = path.join(dir, 'keys', 'agy.key');
    const now = Date.UTC(2026, 11, 7, 22, 0, 0);
    const store = new AgyAccountStore(file, () => now, { encryptionKeyPath: key });

    const a1 = store.upsert(makeAgyToken('Alice@Example.com', '1//refresh-alice-token'));
    const a2 = store.upsert(makeAgyToken('bob@example.com', '1//refresh-bob-token'));
    store.rename(a1.id, 'Work Profile');
    store.rename(a2.id, 'Personal');

    // Public list() must never expose refresh_token or token
    const serializedList = JSON.stringify(store.list());
    assert.doesNotMatch(serializedList, /refresh-alice-token|refresh-bob-token/);

    // By id
    const byId = store.exportAccount(a1.id);
    assert.equal(byId.id, a1.id);
    assert.equal(byId.email, 'alice@example.com');
    assert.equal(byId.name, 'Work Profile');
    assert.equal(byId.provider, 'agy');
    assert.equal(byId.refresh_token, '1//refresh-alice-token');
    assert.equal(byId.token.token.refresh_token, '1//refresh-alice-token');
    assert.equal(byId.exportedAt, new Date(now).toISOString());

    // Mutating returned object must not affect stored token
    byId.token.token.refresh_token = 'tampered';
    assert.equal(store.exportAccount(a1.id).refresh_token, '1//refresh-alice-token');

    // Case-insensitive email and display name
    assert.equal(store.exportAccount('ALICE@example.com').id, a1.id);
    assert.equal(store.exportAccount('work profile').id, a1.id);
    assert.equal(store.exportAccount('personal').refresh_token, '1//refresh-bob-token');

    // Ambiguous display name
    store.rename(a2.id, 'Work Profile');
    assert.deepEqual(store.exportAccount('Work Profile'), { ambiguous: true });

    // Unknown / empty
    assert.equal(store.exportAccount('missing'), null);
    assert.equal(store.exportAccount('   '), null);
    assert.equal(store.exportAccount(null), null);
  });
});

describe('AGY refresh_token export HTTP endpoint & RBAC', () => {
  it('enforces admin-only RBAC, same-origin, no-store headers, filename sanitization, and error codes', async (t) => {
    const dir = makeTempDir(t);
    const agyStore = new AgyAccountStore(path.join(dir, 'agy-accounts.json'));
    const acct = agyStore.upsert(makeAgyToken('dev@example.com', '1//very-secret-agy-refresh'));
    agyStore.rename(acct.id, '../../evil"\r\nprofile');
    const acct2 = agyStore.upsert(makeAgyToken('other@example.com', '1//other-secret-refresh'));
    agyStore.rename(acct2.id, 'Shared Name');
    const acct3 = agyStore.upsert(makeAgyToken('third@example.com', '1//third-secret-refresh'));
    agyStore.rename(acct3.id, 'Shared Name');

    assert.equal(isOperatorAllowedPath('GET', '/api/agy/accounts/export'), false);

    // Direct handleAgyRoute defense-in-depth check when isAdmin=false (both GET and POST)
    for (const method of ['GET', 'POST']) {
      let statusCode = 0;
      let bodyText = '';
      const fakeRes = {
        writeHead(code) { statusCode = code; },
        end(data) { bodyText = String(data || ''); },
      };
      const handled = await handleAgyRoute(
        { method, url: `/api/agy/accounts/export?id=${acct.id}` },
        fakeRes,
        { normApiPath: '/api/agy/accounts/export', isAdmin: false, store: agyStore },
      );
      assert.equal(handled, true);
      assert.equal(statusCode, 403);
      assert.doesNotMatch(bodyText, /very-secret-agy-refresh/);
    }

    const prevCfg = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = path.join(dir, 'agent-lb.json');
    t.after(() => {
      if (prevCfg === undefined) delete process.env.AGENT_LB_CONFIG;
      else process.env.AGENT_LB_CONFIG = prevCfg;
    });

    const adminKey = 'sk-admin-export-test-key-0001';
    const relayKey = 'sk-station-relay-test-key-0002';
    const config = {
      proxy: {
        port: 0,
        host: '127.0.0.1',
        trustLoopback: false,
        apiKey: adminKey,
        webAuth: { username: 'admin', users: [] },
        clientKeys: [
          { name: 'workstation-relay', key: relayKey, allowCredentialRelay: true },
        ],
      },
      autoHealthCheck: { enabled: false },
      accounts: [],
      agy: { enabled: true },
    };
    await saveConfig(config);
    const accountManager = new AccountManager(config.accounts);
    const clientUsage = new ClientUsageTracker();
    const server = createProxyServer(accountManager, config, {
      atomicConfigUpdate,
      clientUsage,
      agyStore,
      agyPool: { busy: () => 0, snapshot: () => [], stopAll: () => {} },
      agyModels: { list: async () => [], accountCatalogs: () => new Map() },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));

    // Create operator & viewer sessions
    const opCreate = await httpRequest(server, '/agent-lb/api/users', {
      method: 'POST',
      headers: { 'x-api-key': adminKey },
      body: { username: 'ops-user', password: 'StrongOperatorPassword123!', role: 'operator' },
    });
    assert.equal(opCreate.status, 201);
    const viewerCreate = await httpRequest(server, '/agent-lb/api/users', {
      method: 'POST',
      headers: { 'x-api-key': adminKey },
      body: { username: 'view-user', password: 'StrongViewerPassword123!', role: 'viewer' },
    });
    assert.equal(viewerCreate.status, 201);

    const opLogin = await httpRequest(server, '/agent-lb/api/auth/login', {
      method: 'POST',
      body: { username: 'ops-user', password: 'StrongOperatorPassword123!' },
    });
    const opCookie = extractSessionCookie(opLogin);
    assert.ok(opCookie);

    const viewerLogin = await httpRequest(server, '/agent-lb/api/auth/login', {
      method: 'POST',
      body: { username: 'view-user', password: 'StrongViewerPassword123!' },
    });
    const viewerCookie = extractSessionCookie(viewerLogin);
    assert.ok(viewerCookie);

    // 1. Admin API key export succeeds with strict security headers and safe filename
    const okRes = await httpRequest(server, `/agent-lb/api/agy/accounts/export?id=${encodeURIComponent(acct.id)}`, {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers['cache-control'], 'no-store');
    assert.equal(okRes.headers.pragma, 'no-cache');
    assert.equal(okRes.headers['x-content-type-options'], 'nosniff');
    const disp = okRes.headers['content-disposition'];
    assert.match(disp, /^attachment; filename="[a-zA-Z0-9._-]+-agy-export\.json"$/);
    assert.doesNotMatch(disp, /\.\.|[\r\n]/);
    assert.equal(okRes.json.ok, true);
    assert.equal(okRes.json.id, acct.id);
    assert.equal(okRes.json.email, 'dev@example.com');
    assert.equal(okRes.json.provider, 'agy');
    assert.equal(okRes.json.refresh_token, '1//very-secret-agy-refresh');
    assert.equal(okRes.json.token.token.refresh_token, '1//very-secret-agy-refresh');

    // 2. Alias ?account=<email> works too
    const aliasRes = await httpRequest(server, '/api/agy/accounts/export?account=dev%40example.com', {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(aliasRes.status, 200);
    assert.equal(aliasRes.json.refresh_token, '1//very-secret-agy-refresh');

    // 3. Error codes: 400 missing id, 404 unknown, 409 ambiguous, 405 wrong method
    const missingId = await httpRequest(server, '/agent-lb/api/agy/accounts/export', {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(missingId.status, 400);

    const notFound = await httpRequest(server, '/agent-lb/api/agy/accounts/export?id=agy-000000000000', {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(notFound.status, 404);

    const ambiguous = await httpRequest(server, '/agent-lb/api/agy/accounts/export?id=Shared%20Name', {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(ambiguous.status, 409);

    const wrongMethod = await httpRequest(server, '/agent-lb/api/agy/accounts/export', {
      method: 'POST',
      headers: { 'x-api-key': adminKey },
      body: { id: acct.id },
    });
    assert.equal(wrongMethod.status, 405);

    // 4. Denied for station relay key, operator session, viewer session, and cross-origin browser request
    const stationDenied = await httpRequest(server, `/agent-lb/api/agy/accounts/export?id=${acct.id}`, {
      headers: { 'x-api-key': relayKey },
    });
    assert.equal(stationDenied.status, 403);
    assert.doesNotMatch(stationDenied.text, /very-secret-agy-refresh/);

    const opDenied = await httpRequest(server, `/agent-lb/api/agy/accounts/export?id=${acct.id}`, {
      headers: { cookie: opCookie },
    });
    assert.equal(opDenied.status, 403);
    assert.doesNotMatch(opDenied.text, /very-secret-agy-refresh/);

    const viewerDenied = await httpRequest(server, `/agent-lb/api/agy/accounts/export?id=${acct.id}`, {
      headers: { cookie: viewerCookie },
    });
    assert.equal(viewerDenied.status, 403);
    assert.doesNotMatch(viewerDenied.text, /very-secret-agy-refresh/);

    const crossOriginDenied = await httpRequest(server, `/agent-lb/api/agy/accounts/export?id=${acct.id}`, {
      headers: { 'x-api-key': adminKey, origin: 'https://evil.example' },
    });
    assert.equal(crossOriginDenied.status, 403);
    assert.doesNotMatch(crossOriginDenied.text, /very-secret-agy-refresh/);
  });

  it('returns 404 when AGY is disabled', async () => {
    let statusCode = 0;
    let bodyText = '';
    const fakeRes = {
      writeHead(code) { statusCode = code; },
      end(data) { bodyText = String(data || ''); },
    };
    const handled = await handleAgyRoute(
      { method: 'GET', url: '/api/agy/accounts/export?id=agy-123' },
      fakeRes,
      { normApiPath: '/api/agy/accounts/export', isAdmin: true, availability: { enabled: false } },
    );
    assert.equal(handled, true);
    assert.equal(statusCode, 404);
    assert.match(bodyText, /disabled/i);
  });
});

describe('CLI agentlb agy export & completions', () => {
  it('supports JSON stdout, --json, --raw, --out with mode 0600, and validates flags', async (t) => {
    const dir = makeTempDir(t);
    const calls = [];
    const client = {
      async request(method, reqPath, opts) {
        calls.push({ method, path: reqPath, opts });
        return {
          ok: true,
          id: 'agy-abc123def456',
          email: 'cli@example.com',
          name: 'CLI Acct',
          provider: 'agy',
          refresh_token: '1//cli-secret-refresh-token',
          token: { token: { refresh_token: '1//cli-secret-refresh-token' }, id_token_email: 'cli@example.com' },
          exportedAt: '2026-12-07T22:00:00.000Z',
        };
      },
    };

    // Default JSON output
    const outDefault = makeIo();
    assert.equal(await runAgyCommand(['export', 'cli@example.com'], { client, io: outDefault.io }), 0);
    assert.equal(calls.at(-1).method, 'GET');
    assert.equal(calls.at(-1).path, '/api/agy/accounts/export');
    assert.deepEqual(calls.at(-1).opts.query, { id: 'cli@example.com' });
    assert.equal(JSON.parse(outDefault.stdout).refresh_token, '1//cli-secret-refresh-token');

    // --json output
    const outJson = makeIo();
    assert.equal(await runAgyCommand(['export', 'agy-abc123def456', '--json'], { client, io: outJson.io }), 0);
    assert.equal(JSON.parse(outJson.stdout).refresh_token, '1//cli-secret-refresh-token');

    // --raw output prints bare refresh_token
    const outRaw = makeIo();
    assert.equal(await runAgyCommand(['export', 'agy-abc123def456', '--raw'], { client, io: outRaw.io }), 0);
    assert.equal(outRaw.stdout, '1//cli-secret-refresh-token\n');

    // --out writes JSON with mode 0600 without printing secret to stdout
    const jsonFile = path.join(dir, 'exported.json');
    const outFileRes = makeIo();
    assert.equal(await runAgyCommand(['export', 'agy-abc123def456', '--out', jsonFile], { client, io: outFileRes.io }), 0);
    assert.doesNotMatch(outFileRes.stdout, /cli-secret-refresh-token/);
    assert.equal(fs.statSync(jsonFile).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(jsonFile, 'utf8')).refresh_token, '1//cli-secret-refresh-token');

    // --raw --out writes raw token with mode 0600 without printing secret to stdout
    const rawFile = path.join(dir, 'refresh.txt');
    const outRawFile = makeIo();
    assert.equal(await runAgyCommand(['export', 'agy-abc123def456', '--raw', '--out', rawFile], { client, io: outRawFile.io }), 0);
    assert.doesNotMatch(outRawFile.stdout, /cli-secret-refresh-token/);
    assert.equal(fs.statSync(rawFile).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(rawFile, 'utf8'), '1//cli-secret-refresh-token\n');

    // --out refuses symlink targets without overwriting target file
    const realTarget = path.join(dir, 'victim.txt');
    const symlinkPath = path.join(dir, 'link.json');
    fs.writeFileSync(realTarget, 'untouched', { mode: 0o644 });
    fs.symlinkSync(realTarget, symlinkPath);
    const outSymlink = makeIo();
    assert.equal(await runAgyCommand(['export', 'agy-abc123def456', '--out', symlinkPath], { client, io: outSymlink.io }), 1);
    assert.equal(fs.readFileSync(realTarget, 'utf8'), 'untouched');
    assert.equal(fs.statSync(realTarget).mode & 0o777, 0o644);

    // --out atomically replaces pre-existing loose-permission file with 0600
    const looseFile = path.join(dir, 'existing-loose.json');
    fs.writeFileSync(looseFile, 'old', { mode: 0o644 });
    fs.chmodSync(looseFile, 0o644);
    assert.equal(await runAgyCommand(['export', 'agy-abc123def456', '--out', looseFile], { client, io: makeIo().io }), 0);
    assert.equal(fs.statSync(looseFile).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(looseFile, 'utf8')).refresh_token, '1//cli-secret-refresh-token');

    // Error cases
    assert.equal(await runAgyCommand(['export'], { client, io: makeIo().io }), 1);
    assert.equal(await runAgyCommand(['export', 'agy-abc123def456', '--raw', '--json'], { client, io: makeIo().io }), 1);

    // Completions include export, --raw, --out
    const bash = generateBashCompletion();
    const zsh = generateZshCompletion();
    assert.match(bash, /\bexport\b/);
    assert.match(bash, /--raw/);
    assert.match(bash, /--out/);
    assert.match(zsh, /--raw/);
    assert.match(zsh, /--out/);
  });
});

describe('Dashboard AGY export and copy refresh_token UI', () => {
  function makeDomNode(tag = 'div', className = '', textContent = '') {
    const listeners = Object.create(null);
    const attrs = Object.create(null);
    return {
      tag,
      className,
      _text: textContent == null ? '' : String(textContent),
      children: [],
      dataset: {},
      style: {},
      open: false,
      disabled: false,
      value: '',
      href: '',
      download: '',
      clicked: false,
      click() { this.clicked = true; },
      focus() {},
      get textContent() { return this._text; },
      set textContent(v) { this._text = v == null ? '' : String(v); this.children = []; },
      appendChild(child) { this.children.push(child); return child; },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        return child;
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
      addEventListener(evt, fn) { (listeners[evt] ||= []).push(fn); },
      dispatch(evt, eventObj = { stopPropagation() {} }) {
        for (const fn of listeners[evt] || []) fn(eventObj);
      },
    };
  }

  function findAll(node, pred, out = []) {
    if (!node) return out;
    if (pred(node)) out.push(node);
    for (const c of node.children || []) findAll(c, pred, out);
    return out;
  }

  it('renders copy & export buttons for admin only and invokes export endpoint', async () => {
    const html = renderDashboardHtml();
    assert.match(html, /\.is-operator-mode \.agy-copy-token-btn/);
    assert.match(html, /\.is-operator-mode \.agy-export-btn/);
    assert.match(html, /agyCopyRefreshTokenTitle/);
    assert.match(html, /agyExportTitle/);

    const agyScript = fs.readFileSync(new URL('../src/dashboard/client/04-agy.js', import.meta.url), 'utf8');
    const listAgy = makeDomNode('div');
    const agyCount = makeDomNode('span');
    const agySummary = makeDomNode('span');
    const bodyNode = makeDomNode('body');
    const copied = [];
    const notes = [];
    const fetched = [];
    const createdBlobs = [];
    const revokedUrls = [];

    const ctx = {
      currentLang: 'en',
      dashboardRole: 'admin',
      dashboardAuthed: true,
      pollGeneration: 1,
      draggedCard: null,
      lastStatus: { ok: true },
      t: (k) => k,
      el: (tag, cls, txt) => makeDomNode(tag, cls || '', txt == null ? '' : txt),
      svgIcon: (name) => makeDomNode('svg', `ico-${name}`),
      statusDot: () => makeDomNode('span', 'dot'),
      fmtAgo: () => '1m',
      fmtClock: () => '12:00',
      fmtIn: () => '5m',
      fmtNum: (n) => String(n),
      note: (kind, msg) => notes.push({ kind, msg }),
      copyToClipboard: (text, label) => copied.push({ text, label }),
      apiCall: () => Promise.resolve({ ok: true }),
      attachCardDragListeners: () => {},
      attachListDropTarget: () => {},
      bindAccountDetailsCard: () => {},
      clearVolatileSecrets: () => {},
      showKeybox: () => {},
      openModal: () => {},
      closeModal: () => {},
      registerModalDismissHandler: () => {},
      emitDashboardHook: () => {},
      renderActiveProviders: () => {},
      renderRoutes: () => {},
      updateTestModelsAndAccounts: () => {},
      accountDetails: { open: () => {}, refresh: () => {} },
      confirm: () => true,
      Blob: class MockBlob {
        constructor(parts, opts) {
          this.parts = parts;
          this.type = opts?.type || '';
          createdBlobs.push(this);
        }
      },
      URL: {
        createObjectURL: () => 'blob:mock-agy-export',
        revokeObjectURL: (u) => revokedUrls.push(u),
      },
      fetch: async (url, init) => {
        fetched.push({ url, init });
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              ok: true,
              id: 'agy-111111111111',
              email: 'admin@example.com',
              name: 'My AGY',
              provider: 'agy',
              refresh_token: '1//ui-secret-refresh-token',
              token: { token: { refresh_token: '1//ui-secret-refresh-token' } },
            };
          },
        };
      },
      document: {
        body: bodyNode,
        createElement: (tag) => makeDomNode(tag),
        createTextNode: (txt) => makeDomNode('#text', '', txt),
        getElementById: (id) => ({
          listAgy,
          agyCount,
          agySummary,
          sectionAgy: makeDomNode('section'),
        }[id] || null),
        addEventListener: () => {},
      },
      window: { addEventListener: () => {} },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };

    vm.runInNewContext(agyScript, ctx);

    const sampleAccount = {
      id: 'agy-111111111111',
      email: 'admin@example.com',
      name: 'My AGY',
      enabled: true,
      pinned: false,
      usedBy: [],
      modelQuotas: {},
    };

    // Admin sees both copy and export buttons
    ctx.dashboardRole = 'admin';
    ctx.renderAgyAccounts([sampleAccount]);
    const copyBtns = findAll(listAgy, (n) => String(n.className).includes('agy-copy-token-btn'));
    const exportBtns = findAll(listAgy, (n) => String(n.className).includes('agy-export-btn'));
    assert.equal(copyBtns.length, 1);
    assert.equal(exportBtns.length, 1);

    // Clicking copy fetches export endpoint and copies refresh_token
    copyBtns[0].dispatch('click');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(fetched[0].url, '/agent-lb/api/agy/accounts/export?id=agy-111111111111');
    assert.equal(copied.length, 1);
    assert.equal(copied[0].text, '1//ui-secret-refresh-token');

    // Clicking export downloads JSON blob and revokes object URL
    exportBtns[0].dispatch('click');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(createdBlobs.length, 1);
    assert.equal(JSON.parse(createdBlobs[0].parts.join('')).refresh_token, '1//ui-secret-refresh-token');
    assert.deepEqual(revokedUrls, ['blob:mock-agy-export']);
    assert.ok(notes.some((n) => n.kind === 'ok' && /Exported AGY account/.test(n.msg)));

    // Operator & viewer must NOT see copy or export buttons
    ctx.dashboardRole = 'operator';
    ctx.renderAgyAccounts([sampleAccount]);
    assert.equal(findAll(listAgy, (n) => String(n.className).includes('agy-copy-token-btn')).length, 0);
    assert.equal(findAll(listAgy, (n) => String(n.className).includes('agy-export-btn')).length, 0);

    ctx.dashboardRole = 'viewer';
    ctx.renderAgyAccounts([sampleAccount]);
    assert.equal(findAll(listAgy, (n) => String(n.className).includes('agy-copy-token-btn')).length, 0);
    assert.equal(findAll(listAgy, (n) => String(n.className).includes('agy-export-btn')).length, 0);
  });
});
