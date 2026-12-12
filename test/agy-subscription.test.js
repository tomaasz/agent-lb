import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { AgyAccountStore, TOKEN_PATH } from '../src/agy-accounts.js';
import { agySubscriptionFrom, createAgySubscriptionRefresh } from '../src/agy-subscription.js';
import { renderDashboardHtml } from '../src/dashboard.js';
import vm from 'node:vm';

test('Google paid tier takes precedence; unknown plans are preserved without guessing', () => {
  assert.deepEqual(agySubscriptionFrom({ paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra', secret: 'hidden' }, currentTier: { id: 'free-tier' } }), { id: 'g1-ultra-tier', name: 'Google AI Ultra' });
  assert.deepEqual(agySubscriptionFrom({ currentTier: { id: 'future-tier' } }), { id: 'future-tier', name: 'future-tier' });
  assert.equal(agySubscriptionFrom({ allowedTiers: [{ id: 'g1-pro-tier' }] }), null);
  assert.equal(agySubscriptionFrom({ currentTier: { id: 123, name: {} } }), null);
});

test('refresh reads the refreshed worker token, deduplicates requests and keeps old metadata on failures', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-subscription-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new AgyAccountStore(join(dir, 'accounts.json'), () => 1234);
  // No production credentials or files are involved.
  store.data.accounts.push({ id: 'agy-123456789abc', email: 'a@example.com', token: { token: { refresh_token: 'never-public' }, id_token: `h.${Buffer.from(JSON.stringify({email:'a@example.com'})).toString('base64url')}.s` } });
  store._save();
  const tokenFile = join(dir, ...TOKEN_PATH);
  let runs = 0, calls = 0, fail = false;
  const refresh = createAgySubscriptionRefresh({
    store, pool: { ensureHome: id => { assert.equal(id, 'agy-123456789abc'); return dir; } },
    run: async home => {
      assert.equal(home, dir);
      runs++;
      mkdirSync(dirname(tokenFile), { recursive: true });
      writeFileSync(tokenFile, JSON.stringify({ token: { access_token: 'fresh-secret' } }));
    },
    fetchImpl: async (url, options) => {
      calls++;
      assert.equal(url, 'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist');
      assert.equal(options.headers.Authorization, 'Bearer fresh-secret');
      assert.deepEqual(JSON.parse(options.body), { metadata: { ideType: 'ANTIGRAVITY' } });
      if (fail) throw new Error('upstream leaked fresh-secret');
      return new Response(JSON.stringify({ paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro', token: 'hidden' } }));
    },
  });
  const first = refresh('agy-123456789abc');
  assert.equal(refresh('agy-123456789abc'), first);
  assert.deepEqual(await first, { ok: true });
  assert.equal(runs, 1);
  assert.equal(calls, 1);
  const expected = { id: 'g1-pro-tier', name: 'Google AI Pro', updatedAt: 1234 };
  assert.deepEqual(store.list()[0].subscription, expected);
  assert.deepEqual(new AgyAccountStore(store.path).list()[0].subscription, expected);
  assert.ok(!JSON.stringify(store.list()).includes('secret'));
  // An old station omits the plan; a malformed update must not erase it either.
  store.setUsage('agy-123456789abc', [], undefined);
  store.setUsage('agy-123456789abc', [], { name: {} });
  assert.deepEqual(store.list()[0].subscription, expected);
  fail = true;
  const failure = await refresh('agy-123456789abc');
  assert.equal(failure.ok, false);
  assert.ok(!failure.error.includes('fresh-secret'));
  assert.deepEqual(store.list()[0].subscription, expected);
  assert.equal((await refresh('missing')).ok, false);
});

test('a synchronous worker error does not leave refresh stuck in flight', async () => {
  let runs = 0;
  const refresh = createAgySubscriptionRefresh({
    store: { _find: () => ({}) },
    pool: { ensureHome: () => { runs++; throw new Error('secret'); } },
  });
  assert.equal((await refresh('agy-123456789abc')).ok, false);
  assert.equal((await refresh('agy-123456789abc')).ok, false);
  assert.equal(runs, 2);
});

test('account cards render Google plan names as text and expose unified test/check/refresh button in both languages', () => {
  const html = renderDashboardHtml();
  assert.ok(html.includes("agyTestTitle: 'Sprawdź dostęp, limity, subskrypcję Google i wyślij zapytanie testowe'"));
  assert.ok(html.includes("agyTestTitle: 'Check access, quotas, Google subscription and send a test request'"));
  const code = html.slice(html.indexOf('function agyAccountStatus('), html.indexOf('function renderAgyAccounts('));
  function el(tag, className, textContent) {
    return { tag, className, textContent, children: [], dataset: {}, style: {}, attrs: {},
      appendChild(node) { this.children.push(node); }, addEventListener() {},
      setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k]; } };
  }
  function cardText(node) {
    return [node.textContent, ...node.children.map(cardText)].filter(Boolean).join(' ');
  }
  for (const lang of ['pl', 'en']) {
    const controls = [];
    const context = vm.createContext({
      el, currentLang: lang, accountDetails: { open() {} }, bindAccountDetailsCard() {},
      t: key => key, agyT: (pl, en) => lang === 'pl' ? pl : en,
      agyData: {queue:[],events:[]}, agyTests: {}, agyCheckPending: null, agyCheckExpanded: {}, attachCardDragListeners() {},
      agyIconButton: (label, title, action) => { const b = el('button', '', label); b.title = title; b.action = action; controls.push(b); return b; },
      agyUsageBlock: () => el('div'), fmtNum: String,
    });
    vm.runInContext(code, context);
    const account = { id: 'agy-123456789abc', email: 'a@example.com', enabled: true };
    const card = context.renderAgyCard(account, 0, ['agy-123456789abc']);
    const badges = card.children[0].children[0].children;
    const actions = card.children[0].children[1].children;
    assert.ok(badges.some(n => n.textContent === (lang === 'pl' ? 'Plan nieznany' : 'Unknown plan')));
    assert.ok(badges.some(n => n.textContent === (lang === 'pl' ? 'Niezweryfikowane' : 'Unverified')));
    const unified = actions.filter(n => n.getAttribute('data-agy-check-account') === account.id);
    assert.equal(unified.length, 1, 'card must render exactly one unified test/check/refresh button');
    assert.equal(unified[0].title, 'agyTestTitle');
    assert.ok(!controls.some(n => n.title === (lang === 'pl' ? 'Odśwież subskrypcję Google' : 'Refresh Google subscription')));
    assert.ok(!controls.some(n => n.title === (lang === 'pl' ? 'Sprawdź dostęp, plan i limity' : 'Check access, plan and quotas')));
    account.modelQuotas = { gemini: Date.now() + 60000 };
    context.agyLeft = () => '1m';
    const limited = context.renderAgyCard(account, 0, [account.id]);
    assert.ok(limited.children[0].children[0].children.some(n => n.textContent === (lang === 'pl' ? 'Limit' : 'Quota')));
    assert.ok(limited.className.includes('card-quota-exhausted'));
    account.modelQuotas = {};
    account.health = { requiresReview: true, reason: 'auth_required' };
    const blocked = context.renderAgyCard(account, 0, [account.id]);
    assert.ok(blocked.children[0].children[0].children.some(n => n.textContent === (lang === 'pl' ? 'Błąd' : 'Error')));
    account.health = null;
    account.diagnostics = { status: 'validation_required', checkedAt: Date.now(), validationUrl: 'https://accounts.google.com/verify' };
    const verify = context.renderAgyCard(account, 0, [account.id]);
    assert.ok(verify.children[0].children[0].children.some(n => n.textContent === (lang === 'pl' ? 'Wymaga weryfikacji' : 'Verification Needed')));
    account.diagnostics = {
      status: 'available',
      checkedAt: Date.now(),
      checks: { quotaSummary: { status: 'subscription_required', httpStatus: 403 } },
    };
    account.lastSuccessAt = Date.now() - 3_600_000;
    const diagnosticsOnly = context.renderAgyCard(account, 0, [account.id]);
    assert.ok(diagnosticsOnly.children[0].children[0].children.some(n => n.textContent === (lang === 'pl' ? 'Niezweryfikowane' : 'Unverified')));
    assert.ok(cardText(diagnosticsOnly).includes(lang === 'pl' ? 'Google nie udostępnił podsumowania limitów (HTTP 403)' : 'Google did not provide the quota summary (HTTP 403)'));
    context.agyData.events = [{ accountId: account.id, at: Date.now(), outcome: 'success' }];
    const healthy = context.renderAgyCard(account, 0, [account.id]);
    assert.ok(healthy.children[0].children[0].children.some(n => n.textContent === (lang === 'pl' ? 'SPRAWNE' : 'HEALTHY')));
    account.modelCatalog = { models: [], error: 'Account is not eligible for Antigravity' };
    const noCatalog = context.renderAgyCard(account, 0, [account.id]);
    const noCatalogBadges = noCatalog.children[0].children[0].children;
    assert.ok(noCatalogBadges.some(n => n.textContent === (lang === 'pl' ? 'Brak katalogu' : 'No catalog')));
    assert.ok(noCatalogBadges.every(n => n.textContent !== (lang === 'pl' ? 'SPRAWNE' : 'HEALTHY')));
    assert.ok(!cardText(noCatalog).includes(lang === 'pl' ? 'Kliknij Test, aby sprawdzić' : 'Click Test to check'));
    assert.ok(noCatalog.className.includes('card-unhealthy'));
    delete account.modelCatalog;
    context.agyData.events = [];
    account.diagnostics = null;
    account.subscription = { name: '<img src=x onerror=alert(1)>', id: 'future-tier' };
    const named = context.renderAgyCard(account, 0, ['agy-123456789abc']);
    const plan = named.children[0].children[0].children.find(n => n.textContent === account.subscription.name);
    assert.ok(plan);
    assert.equal(plan.children.length, 0);
    account.name = 'Profil testowy';
    const renamed = context.renderAgyCard(account, 0, ['agy-123456789abc']);
    assert.equal(renamed.children[1].children[0].children[0].textContent, 'Profil testowy');
    assert.equal(renamed.children[2].textContent, account.email);
    assert.ok(renamed.children[1].children[0].children.some(n => n.textContent === '✏️'));

    // Fresh Ultra subscription must NOT be overwritten by older or stale Pro diagnostics telemetry, and mismatched old credits are hidden.
    const freshSubAccount = {
      id: 'agy-upgrade',
      email: 'u@example.com',
      enabled: true,
      subscription: { id: 'g1-ultra-tier', name: 'Google AI Ultra', updatedAt: 2000 },
      diagnostics: {
        status: 'available',
        checkedAt: 1000,
        telemetry: {
          plan: {
            observedAt: 1000,
            stale: true,
            data: { tierId: 'g1-pro-tier', label: 'pro', credits: [{ type: 'GOOGLE_ONE_AI', amount: '100' }] },
          },
        },
      },
    };
    const freshSubCard = context.renderAgyCard(freshSubAccount, 0, [freshSubAccount.id]);
    const freshSubBadges = freshSubCard.children[0].children[0].children;
    assert.ok(freshSubBadges.some(n => n.textContent === 'Google AI Ultra'), 'fresh subscription must win over older/stale telemetry');
    assert.equal(context.agyFormatCredits(freshSubAccount), null, 'mismatched old-tier credits must be omitted');

    // Conversely, fresh Ultra telemetry must override an older Pro subscription.
    const freshDiagAccount = {
      id: 'agy-upgrade-2',
      email: 'u2@example.com',
      enabled: true,
      subscription: { id: 'g1-pro-tier', name: 'Google AI Pro', updatedAt: 1000 },
      diagnostics: {
        status: 'available',
        checkedAt: 2000,
        telemetry: {
          plan: {
            observedAt: 2000,
            stale: false,
            data: { tierId: 'g1-ultra-tier', name: 'Google AI Ultra', label: 'ultra' },
          },
        },
      },
    };
    const freshDiagCard = context.renderAgyCard(freshDiagAccount, 0, [freshDiagAccount.id]);
    const freshDiagBadges = freshDiagCard.children[0].children[0].children;
    assert.ok(freshDiagBadges.some(n => n.textContent === 'Google AI Ultra'), 'fresh telemetry must win over older subscription');
  }
});
