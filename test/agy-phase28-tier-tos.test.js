import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import vm from 'node:vm';

import {
  AgyAccountStore,
  classifyAgyAccountTier,
  classifyAgyModelWeight,
  handleAgyRoute,
} from '../src/agy-accounts.js';
import { renderDashboardHtml } from '../src/dashboard.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentlb-p28-'));
}

function agyToken(email, sub = null) {
  return {
    token: {
      access_token: 'acc-test',
      token_type: 'Bearer',
      refresh_token: `ref-${email}`,
      expiry: new Date(Date.now() + 3600_000).toISOString(),
      expires_in: 3599,
    },
    auth_method: 'consumer',
    id_token_email: email,
    ...(sub ? { id_token: `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ email, sub })).toString('base64url')}.` } : {}),
  };
}

function mockRes() {
  let statusCode = 0;
  let body = '';
  return {
    writeHead(code) { statusCode = code; },
    end(chunk = '') { body += chunk; },
    get status() { return statusCode; },
    json() { return JSON.parse(body); },
  };
}

function mockReq(method, url, body = undefined) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

describe('Phase 28 AGY-28-01: tier classification & preserve_ultra routing', () => {
  let dir;
  before(() => { dir = tmpDir(); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('classifies model weights and account tiers deterministically', () => {
    assert.equal(classifyAgyModelWeight('gemini-3.8-flash-tiered'), 'light');
    assert.equal(classifyAgyModelWeight('gemini-4-hydrogen-low'), 'light');
    assert.equal(classifyAgyModelWeight('gemini-3.5-flash-lite'), 'light');
    assert.equal(classifyAgyModelWeight('claude-haiku-4-5'), 'light');
    assert.equal(classifyAgyModelWeight('gemini-4-neon-high'), 'heavy');
    assert.equal(classifyAgyModelWeight('gemini-4-carbon-medium'), 'heavy');
    assert.equal(classifyAgyModelWeight('claude-opus-5-5-high'), 'heavy');
    assert.equal(classifyAgyModelWeight('gemini-3.1-pro'), 'heavy');
    assert.equal(classifyAgyModelWeight('custom-model'), 'standard');
    assert.equal(classifyAgyModelWeight(null), 'standard');

    assert.equal(classifyAgyAccountTier({ subscription: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } }), 'ultra');
    assert.equal(classifyAgyAccountTier({ subscription: { id: 'g1-pro-tier', name: 'Google AI Pro' } }), 'pro');
    assert.equal(classifyAgyAccountTier({ subscription: { id: 'g1-plus-tier', name: 'Antigravity Starter Quota' } }), 'plus');
    assert.equal(classifyAgyAccountTier({ diagnostics: { telemetry: { plan: { data: { label: 'plus' } } } } }), 'plus');
    assert.equal(classifyAgyAccountTier({ subscription: { id: 'g1-pro-tier' }, diagnostics: { telemetry: { plan: { data: { label: 'ultra' } } } } }), 'pro');
    assert.equal(classifyAgyAccountTier({ subscription: { id: 'free-tier' } }), 'free');
    assert.equal(classifyAgyAccountTier({}), 'unknown');
  });

  it('preserve_ultra routes light models to Plus/Pro, protects Ultra for heavy models, and honors pin & sticky cache', () => {
    const file = path.join(dir, 'agy-tier.json');
    const store = new AgyAccountStore(file);
    const ultra = store.upsert(agyToken('ultra@example.com', 'sub-ultra'));
    const pro = store.upsert(agyToken('pro@example.com', 'sub-pro'));
    const plus = store.upsert(agyToken('plus@example.com', 'sub-plus'));

    store.setSubscription(ultra.id, { id: 'g1-ultra-tier', name: 'Google AI Ultra' });
    store.setSubscription(pro.id, { id: 'g1-pro-tier', name: 'Google AI Pro' });
    store.setSubscription(plus.id, { id: 'g1-plus-tier', name: 'Google AI Plus' });

    // Default list_order: Ultra is first in list -> picked for light model too.
    assert.equal(store.tierRouting(), 'list_order');
    assert.equal(store.pick(new Set(), 'gemini-3.8-flash-tiered')?.id, ultra.id);

    // Enable preserve_ultra and verify persistence across reload.
    assert.equal(store.setTierRouting('preserve_ultra'), 'preserve_ultra');
    assert.equal(store.setTierRouting('bogus_mode'), null);
    const reloaded = new AgyAccountStore(file);
    assert.equal(reloaded.tierRouting(), 'preserve_ultra');

    // Light models prefer Plus -> Pro -> Ultra.
    assert.equal(reloaded.pick(new Set(), 'gemini-3.8-flash-tiered')?.id, plus.id);
    assert.equal(reloaded.pick(new Set([plus.id]), 'gemini-4-hydrogen-low')?.id, pro.id);
    assert.equal(reloaded.pick(new Set([plus.id, pro.id]), 'gemini-4-hydrogen-low')?.id, ultra.id);

    // Heavy models prefer Ultra -> Pro -> Plus even if Plus is first in list.
    reloaded.reorder([plus.id, pro.id, ultra.id]);
    assert.equal(reloaded.pick(new Set(), 'gemini-4-neon-high')?.id, ultra.id);
    assert.equal(reloaded.pick(new Set([ultra.id]), 'claude-opus-5-5-high')?.id, pro.id);

    // Idle sticky affinity MUST beat tier preference (never break warm prompt cache).
    assert.equal(reloaded.pick(new Set(), 'gemini-3.8-flash-tiered', () => 0, ultra.id)?.id, ultra.id);

    // Busy Plus falls back to idle Pro/Ultra for light models.
    assert.equal(reloaded.pick(new Set(), 'gemini-3.8-flash-tiered', (id) => (id === plus.id ? 1 : 0))?.id, pro.id);

    // Explicit pin ALWAYS overrides tier routing.
    reloaded.pin(ultra.id);
    assert.equal(reloaded.pick(new Set(), 'gemini-3.8-flash-tiered')?.id, ultra.id);
    reloaded.pin(null);
  });
});

describe('Phase 28 AGY-28-02 & AGY-28-03: live ToS verification on add/check, remove-banned & policy routes', () => {
  let dir, store;
  before(() => {
    dir = tmpDir();
    store = new AgyAccountStore(path.join(dir, 'agy-routes.json'));
  });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  async function dispatch(method, url, body, extras = {}) {
    const req = mockReq(method, url, body);
    const res = mockRes();
    const sendJson = (r, code, data) => { r.writeHead(code); r.end(JSON.stringify(data)); };
    await handleAgyRoute(req, res, {
      normApiPath: url,
      store,
      logins: extras.logins || { submit: async () => store.upsert(agyToken('new-tos@example.com')) },
      checks: extras.checks || { run: async () => ({ busy: false, checked: 1, discarded: 0, failed: 0, restricted: 0 }) },
      catalog: { list: async () => [] },
      testAccount: extras.testAccount,
      sendJson,
      isAdmin: true,
    });
    return res;
  }

  it('POST /api/agy/login/submit with verifyLive=true catches silent ToS ban and marks account for review', async () => {
    const res = await dispatch('POST', '/api/agy/login/submit', { loginId: 'l1', code: '4/0A-ok', verifyLive: true }, {
      testAccount: async (id) => {
        store.markFailure(id, 'tos_violation', 60, { appealUrl: 'https://antigravity.google.com/appeal' });
        return {
          ok: false,
          ms: 1200,
          error: 'This service has been disabled in this account for violation of Terms of Service.',
          restriction: 'tos_violation',
          appealUrl: 'https://antigravity.google.com/appeal',
        };
      },
    });
    assert.equal(res.status, 200);
    const data = res.json();
    assert.equal(data.ok, true);
    assert.equal(data.liveVerification.ok, false);
    assert.equal(data.liveVerification.restriction, 'tos_violation');
    assert.equal(data.account.health.reason, 'tos_violation');
    assert.equal(data.account.health.requiresReview, true);
  });

  it('POST /api/agy/accounts/check with verifyLive=true probes eligible accounts and reports silent ToS bans', async () => {
    const okAcc = store.upsert(agyToken('good@example.com'));
    const silentBan = store.upsert(agyToken('silent-ban@example.com'));
    const testedIds = [];
    const res = await dispatch('POST', '/api/agy/accounts/check', { verifyLive: true }, {
      testAccount: async (id) => {
        testedIds.push(id);
        if (id === silentBan.id) {
          store.markFailure(id, 'tos_violation', 60);
          return { ok: false, ms: 900, error: 'ToS violation', restriction: 'tos_violation' };
        }
        return { ok: true, ms: 400, model: 'gemini-4-hydrogen-low' };
      },
    });
    assert.equal(res.status, 200);
    const data = res.json();
    assert.equal(data.ok, true);
    assert.ok(testedIds.includes(okAcc.id));
    assert.ok(testedIds.includes(silentBan.id));
    assert.equal(data.liveVerification.passed, 1);
    assert.equal(data.liveVerification.restricted, 1);
    assert.equal(data.restricted, 1);
  });

  it('POST /api/agy/accounts/remove-banned removes only ToS-banned accounts and preserves healthy & validation_required accounts', async () => {
    const valAcc = store.upsert(agyToken('val@example.com'));
    store.markFailure(valAcc.id, 'validation_required', 60);

    const beforeEmails = store.list().map(a => a.email);
    assert.ok(beforeEmails.includes('new-tos@example.com'));
    assert.ok(beforeEmails.includes('silent-ban@example.com'));

    const res = await dispatch('POST', '/api/agy/accounts/remove-banned', {});
    assert.equal(res.status, 200);
    const data = res.json();
    assert.equal(data.ok, true);
    assert.equal(data.count, 2);

    const afterEmails = store.list().map(a => a.email);
    assert.ok(!afterEmails.includes('new-tos@example.com'));
    assert.ok(!afterEmails.includes('silent-ban@example.com'));
    assert.ok(afterEmails.includes('good@example.com'));
    assert.ok(afterEmails.includes('val@example.com'));
  });

  it('POST /api/agy/policy/tier-routing updates mode and rejects invalid values', async () => {
    const okRes = await dispatch('POST', '/api/agy/policy/tier-routing', { mode: 'preserve_ultra' });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json().tierRouting, 'preserve_ultra');

    const listRes = await dispatch('GET', '/api/agy/accounts');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json().tierRouting, 'preserve_ultra');

    const badRes = await dispatch('POST', '/api/agy/policy/tier-routing', { mode: 'invalid' });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.json().ok, false);
  });
});

describe('Phase 28 AGY-28-03: Dashboard UI controls & ToS-banned card quick remove', () => {
  it('exposes tier routing selector, live pool verify button, remove-banned button, login verifyLive checkbox, and PL/EN i18n', () => {
    const html = renderDashboardHtml();
    for (const id of ['agyPoolToolbar', 'selAgyTierRouting', 'btnAgyLiveVerifyPool', 'btnAgyRemoveBanned', 'chkAgyVerifyLive']) {
      assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
    }
    assert.match(html, /agyTierModePreserveUltra:\s*'Chroń Ultra/);
    assert.match(html, /agyTierModePreserveUltra:\s*'Preserve Ultra/);
    assert.match(html, /agyLiveVerifyPoolBtn:\s*'Test puli \(ToS\)'/);
    assert.match(html, /agyLiveVerifyPoolBtn:\s*'Live pool test \(ToS\)'/);
  });

  it('renders 1-click remove button inside ToS-banned card error box for admin and hides it for viewer', () => {
    const html = renderDashboardHtml();
    const start = html.indexOf('function renderAgyCard(');
    const end = html.indexOf('function renderAgyAccounts(', start);
    const makeEl = (tag, className = '', textContent = '') => ({
      tag, className, textContent, children: [], attrs: {}, dataset: {}, style: {}, listeners: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k]; },
      appendChild(n) { this.children.push(n); return n; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
    });
    const findAll = (node, pred, acc = []) => {
      if (!node || typeof node !== 'object') return acc;
      if (pred(node)) acc.push(node);
      for (const ch of node.children || []) findAll(ch, pred, acc);
      return acc;
    };

    const runRender = (role) => {
      const removed = [];
      const ctx = vm.createContext({
        el: makeEl, currentLang: 'pl', dashboardRole: role,
        accountDetails: { open() {} }, bindAccountDetailsCard() {},
        t: k => k, agyT: pl => pl, agyData: { events: [], queue: [] }, agyTests: {},
        agyCheckPending: null, agyCheckExpanded: {}, agyNextId: null, agyCheckFeedback: {},
        attachCardDragListeners() {}, agyIconButton: () => makeEl('button'),
        agyTestAccount() {}, agyUsageBlock: () => makeEl('div'), fmtNum: String,
        agyAction: (p, b) => removed.push({ p, b }),
        agySafeLink: (u) => u,
        agyAccountStatus: () => 'error',
        agyDiagnosticRestricted: () => true,
        agyBlocks: () => [],
        agyModelReadings: () => makeEl('div'),
        agyQuotaRow: () => makeEl('div'),
        agyRememberDetails() {},
        agyResolvePlan: () => ({ text: 'Google AI Pro', id: 'g1-pro-tier' }),
        agyFormatCredits: () => null,
        Date,
      });
      vm.runInContext(html.slice(start, end), ctx);
      const card = ctx.renderAgyCard({
        id: 'agy-111122223333',
        email: 'banned@example.com',
        enabled: true,
        health: { reason: 'tos_violation', requiresReview: true },
      }, 0, ['agy-111122223333']);
      return { card, removed };
    };

    const adminView = runRender('admin');
    const rmBtns = findAll(adminView.card, n => n.attrs && n.attrs['data-agy-remove-tos'] === 'agy-111122223333');
    assert.equal(rmBtns.length, 1);
    rmBtns[0].listeners.click({ stopPropagation() {} });
    assert.equal(adminView.removed.length, 1);
    assert.equal(adminView.removed[0].p, 'accounts/remove');
    assert.equal(adminView.removed[0].b.id, 'agy-111122223333');

    const viewerView = runRender('viewer');
    const viewerBtns = findAll(viewerView.card, n => n.attrs && n.attrs['data-agy-remove-tos']);
    assert.equal(viewerBtns.length, 0);

    const operatorView = runRender('operator');
    const operatorBtns = findAll(operatorView.card, n => n.attrs && n.attrs['data-agy-remove-tos']);
    assert.equal(operatorBtns.length, 0);
  });
});
