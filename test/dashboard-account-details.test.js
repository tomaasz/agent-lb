import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installAccountDetails } from '../src/dashboard-account-details.js';
import { accountTokens, scopedWeeklyRows, renderDashboardHtml, dashboardCsp } from '../src/dashboard.js';
import { AccountManager } from '../src/account-manager.js';
import { createHash } from 'node:crypto';

// Small DOM for controller behavior; visual/keyboard integration also checked in Chromium.
function harness() {
  let document;
  class Element {
    constructor() { this.children = []; this.style = {}; this.events = {}; this.hidden = false; this.attrs = {}; this.isConnected = true; this._text = ''; }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(' '); }
    appendChild(child) { this.children.push(child); return child; }
    setAttribute(key, value) { this.attrs[key] = value; }
    addEventListener(type, callback) { this.events[type] = callback; }
    focus() { document.activeElement = this; }
    querySelectorAll() { return [nodes.accountDetailsClose, ...(!nodes.accountDetailsHistory.hidden ? [nodes.accountDetailsHistory] : [])]; }
  }
  const nodes = Object.fromEntries(['accountDetailsBackdrop', 'accountDetailsDialog', 'accountDetailsBody', 'accountDetailsClose', 'accountDetailsHistory', 'accountDetailsTitle', 'accountDetailsUpdated'].map(id => [id, new Element()]));
  nodes.accountDetailsBackdrop.hidden = true;
  document = { body: new Element(), activeElement: null, querySelectorAll: () => [opener], getElementById: id => nodes[id], createElement: () => new Element() };
  const accounts = { anthropic: [], codex: [], agy: [] };
  let locale = 'pl';
  const history = [];
  const opener = new Element();
  const time = Date.parse('2026-10-28T20:00:00Z');
  const controller = installAccountDetails({ document, getAccounts: provider => accounts[provider], getLanguage: () => locale,
    getAgyEvents: () => [], formatNumber: n => String(n), formatAgo: () => 'przed chwilą',
    accountTokens, scopedWeeklyRows, accountError: a => a.lastError, openHistory: a => history.push(a), now: () => time });
  return { document, nodes, accounts, history, opener, controller, time, language: value => { locale = value; },
    text: () => nodes.accountDetailsBody.textContent,
    fire: (id, type, event = {}) => nodes[id].events[type](event) };
}

test('Claude details show measured limits, cache-inclusive usage and an honest missing-quota state', () => {
  const f = harness();
  f.accounts.anthropic = [{ id: 'a', name: 'Claude', provider: 'anthropic', hasClaudePro: true, sessions: 2,
    quota: { unified5h: .29, unified7d: .7, unified5hReset: f.time + 3600000 },
    usage: { totalRequests: 42, totalInputTokens: 10, totalOutputTokens: 20, totalCacheReadTokens: 70,
      recent: [{ model: 'claude-latest', timestamp: f.time }], byModel: { 'claude-latest': { totalTokens: 100 } } } }];
  f.controller.open('anthropic', 'a', f.opener);
  assert.match(f.text(), /29% zużyte/);
  assert.match(f.text(), /71% pozostało/);
  assert.match(f.text(), /100/);
  assert.match(f.text(), /Claude Pro/);
  assert.match(f.text(), /Odczyt cache/);
  assert.match(f.text(), /Historia ruchu, nie katalog/);
  assert.equal(f.nodes.accountDetailsHistory.hidden, false);
  f.accounts.anthropic[0].quota = {};
  f.controller.refresh();
  assert.match(f.text(), /Brak pomiaru limitów/);
  assert.doesNotMatch(f.text(), /29% zużyte/);
});

test('refresh tracks stable account ID through rename and removal instead of displaying another account', () => {
  const f = harness();
  f.accounts.codex = [{ id: 'a', name: 'same', usage: { totalRequests: 1 } }, { id: 'b', name: 'same', usage: { totalRequests: 999 } }];
  f.controller.open('codex', 'a', f.opener);
  f.accounts.codex[0].name = 'renamed';
  f.accounts.codex[0].quota = { unified5h: .42 };
  f.controller.refresh();
  assert.match(f.text(), /renamed/);
  assert.match(f.text(), /42% zużyte/);
  assert.doesNotMatch(f.text(), /999/);
  f.accounts.codex.shift(); f.controller.refresh();
  assert.match(f.text(), /usunięte/);
  assert.doesNotMatch(f.text(), /999/);
  assert.equal(f.nodes.accountDetailsHistory.hidden, true);
});

test('Gemini details use per-account model access and measured quota separately, including stale/expired readings', () => {
  const f = harness();
  f.accounts.agy = [{ id: 'pro', email: 'pro@example.invalid', enabled: true, subscription: { name: 'Google AI Pro' },
    modelCatalog: { models: ['gemini-flash-low'], updatedAt: f.time, stale: false },
    stats: { requests: 8, inputTokens: 100, outputTokens: 30 },
    diagnostics: { status: 'available', telemetry: { models: { observedAt: f.time - 600000, stale: true,
      data: [{ id: 'gemini-flash-low', remainingFraction: .25, resetAt: f.time - 1 }] } } } }];
  f.controller.open('agy', 'pro', f.opener);
  assert.match(f.text(), /Włączone do obsługi/);
  assert.doesNotMatch(f.text(), /Dostępność niepotwierdzona/);
  assert.match(f.text(), /75% zużyte/);
  assert.match(f.text(), /25% pozostało/);
  assert.match(f.text(), /dane mogą być nieaktualne/);
  assert.match(f.text(), /Termin resetu minął/);
  assert.match(f.text(), /gemini-flash-low/);
  assert.doesNotMatch(f.text(), /argon/);
  assert.equal(f.nodes.accountDetailsHistory.hidden, true);
  delete f.accounts.agy[0].diagnostics;
  f.controller.refresh();
  assert.match(f.text(), /Brak pomiaru limitów/);
  assert.doesNotMatch(f.text(), /0% zużyte/);
});

test('untrusted content is text, English locale works, and opening details never exposes credential fields', () => {
  const f = harness(); f.language('en');
  f.accounts.codex = [{ id: 'a', name: '<img src=x onerror=alert(1)>', status: 'error',
    credential: 'never-render-secret', refreshToken: 'never-render-refresh', lastError: { error: '<b>token revoked</b>' } }];
  f.controller.open('codex', 'a', f.opener);
  assert.match(f.text(), /<img src=x/);
  assert.match(f.text(), /<b>token revoked<\/b>/);
  assert.match(f.text(), /Needs attention/);
  assert.doesNotMatch(f.text(), /never-render/);
  assert.equal(f.nodes.accountDetailsTitle.textContent, 'Account details');
});

test('Escape, backdrop, focus trapping, scroll restoration and full history preserve predictable navigation', () => {
  const f = harness(); f.accounts.anthropic = [{ id: 'a', name: 'Claude' }];
  f.document.body.style.overflow = 'auto';
  f.controller.open('anthropic', 'a', f.opener);
  assert.equal(f.document.activeElement, f.nodes.accountDetailsClose);
  assert.equal(f.document.body.style.overflow, 'hidden');
  let prevented = false;
  f.fire('accountDetailsDialog', 'keydown', { key: 'Tab', shiftKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(f.document.activeElement, f.nodes.accountDetailsHistory);
  f.fire('accountDetailsDialog', 'keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(f.nodes.accountDetailsBackdrop.hidden, true);
  assert.equal(f.document.activeElement, f.opener);
  assert.equal(f.document.body.style.overflow, 'auto');
  f.controller.open('anthropic', 'a', f.opener);
  f.fire('accountDetailsHistory', 'click');
  assert.equal(f.history[0].id, 'a');
  assert.equal(f.nodes.accountDetailsBackdrop.hidden, true);
  f.controller.open('anthropic', 'a', f.opener);
  f.fire('accountDetailsBackdrop', 'click', { target: f.nodes.accountDetailsBackdrop });
  assert.equal(f.nodes.accountDetailsBackdrop.hidden, true);
});

test('Gemini selects the newest quota source and detects aged telemetry', () => {
  const f = harness();
  const account = { id: 'g', enabled: true,
    diagnostics: { status: 'available', routingStatus: 'available', telemetry: { models: {
      observedAt: f.time - 3600000, stale: false, data: [{ id: 'flash', remainingFraction: .8 }],
    } } }, usage: { updatedAt: f.time - 60000, models: [{ id: 'flash', remainingFraction: 0 }] } };
  f.accounts.agy = [account];
  f.controller.open('agy', 'g', f.opener);
  assert.match(f.text(), /100% zużyte/);
  assert.doesNotMatch(f.text(), /20% zużyte/);
  assert.doesNotMatch(f.text(), /dane mogą być nieaktualne/);
  account.usage = {};
  f.controller.refresh();
  assert.match(f.text(), /20% zużyte/);
  assert.match(f.text(), /dane mogą być nieaktualne/);
});

test('Gemini keeps both explicit CLI windows when they match and model usage is newer', () => {
  const f = harness();
  f.accounts.agy = [{ id: 'g', enabled: true,
    diagnostics: { status: 'available', telemetry: { quotaSummary: {
      observedAt: f.time - 3_600_000, stale: true, data: ['gemini-5h', 'gemini-weekly'].map(id => ({
        id, source: 'cli', observedAt: f.time - 2_000, stale: false, remainingFraction: 1,
      })),
    } } }, usage: { updatedAt: f.time - 1_000, models: [{ id: 'flash', remainingFraction: 0.1 }] } },
  ];
  f.controller.open('agy', 'g', f.opener);
  assert.match(f.text(), /Gemini 5h/);
  assert.match(f.text(), /Gemini 7d/);
  assert.doesNotMatch(f.text(), /dane mogą być nieaktualne/);
});

test('closing restores focus to the replacement trigger after account polling', () => {
  const f = harness();
  f.accounts.anthropic = [{ id: 'a', name: 'Account' }];
  f.controller.open('anthropic', 'a', f.opener);
  f.opener.isConnected = false;
  const replacement = { dataset: { detailsProvider: 'anthropic', detailsKey: 'a' }, focus: () => { f.document.activeElement = replacement; } };
  f.document.querySelectorAll = () => [replacement];
  f.controller.close();
  assert.equal(f.document.activeElement, replacement);
});

test('status exposes a stable non-secret account ID for selecting duplicate names', () => {
  const am = new AccountManager([{ id: 'one', name: 'duplicate', accessToken: 'synthetic-a' }, { id: 'two', name: 'duplicate', accessToken: 'synthetic-b' }]);
  const accounts = am.getStatus().accounts;
  assert.deepEqual(accounts.map(a => a.id), ['one', 'two']);
  assert.doesNotMatch(JSON.stringify(accounts), /synthetic-a|synthetic-b/);
});

test('AGY details display telemetry plan fallback and Google AI credits when present', () => {
  const f = harness();
  f.accounts.agy = [{
    id: 'ultra',
    email: 'ultra@example.invalid',
    enabled: true,
    diagnostics: {
      status: 'available',
      checkedAt: f.time,
      telemetry: {
        plan: {
          stale: false,
          data: {
            label: 'ultra',
            credits: [{ type: 'GOOGLE_ONE_AI', amount: '25000', minimum: '50' }]
          }
        }
      }
    }
  }];
  f.controller.open('agy', 'ultra', f.opener);
  assert.match(f.text(), /ultra/);
  assert.match(f.text(), /Kredyty Google AI/);
  assert.match(f.text(), /25[\s\u00a0,]?000 \(min 50\)/);
  f.language('en');
  f.controller.refresh();
  assert.match(f.text(), /Google AI Credits/);
  assert.match(f.text(), /25,000 \(min 50\)/);
  f.accounts.agy[0].diagnostics.telemetry.plan = { data: { label: 'unknown', credits: [] } };
  f.controller.refresh();
  assert.match(f.text(), /Unknown plan/);
  assert.doesNotMatch(f.text(), /Google AI Credits/);

  // Fresh telemetry Ultra overrides older Pro subscription; fresher Ultra subscription overrides stale Pro telemetry & hides old credits.
  f.accounts.agy[0].subscription = { id: 'g1-pro-tier', name: 'Google AI Pro', updatedAt: 1000 };
  f.accounts.agy[0].diagnostics.telemetry.plan = {
    observedAt: 2000,
    stale: false,
    data: { tierId: 'g1-ultra-tier', name: 'Google AI Ultra', label: 'ultra', credits: [{ type: 'GOOGLE_ONE_AI', amount: '25000' }] },
  };
  f.controller.refresh();
  assert.match(f.text(), /Google AI Ultra/);
  assert.match(f.text(), /25,000/);

  f.accounts.agy[0].subscription = { id: 'g1-ultra-tier', name: 'Google AI Ultra', updatedAt: 3000 };
  f.accounts.agy[0].diagnostics.telemetry.plan = {
    observedAt: 2000,
    stale: true,
    data: { tierId: 'g1-pro-tier', name: 'Google AI Pro', label: 'pro', credits: [{ type: 'GOOGLE_ONE_AI', amount: '50' }] },
  };
  f.controller.refresh();
  assert.match(f.text(), /Google AI Ultra/);
  assert.doesNotMatch(f.text(), /Google AI Credits/);

  // Fallback to telemetry.quotaSummary when telemetry.models is absent
  f.accounts.agy[0].diagnostics.telemetry.quotaSummary = {
    observedAt: f.time,
    stale: false,
    data: [{ id: 'gemini-5h', groupName: 'Gemini', remainingFraction: 0.98, resetAt: f.time + 3600000 }],
  };
  f.controller.refresh();
  assert.match(f.text(), /Gemini · gemini-5h/);
  assert.match(f.text(), /2% used/);
  assert.doesNotMatch(f.text(), /No quota measurement/);
});

test('AGY details collapse repetitive per-model readings into group meters with a collapsible technical breakdown', () => {
  const f = harness();
  const reset5h = f.time + 3 * 3600000;
  const reset7d = f.time + 6 * 24 * 3600000;
  const resetClaude = f.time + 4 * 3600000;
  f.accounts.agy = [{
    id: 'ultra-grouped',
    email: 'agy-user@example.com',
    enabled: true,
    subscription: { name: 'Google AI Ultra' },
    diagnostics: {
      status: 'available',
      checkedAt: f.time,
      telemetry: {
        quotaSummary: {
          observedAt: f.time,
          stale: false,
          data: [
            { id: 'gemini-5h', groupName: 'Gemini', remainingFraction: 0.99, resetAt: reset5h },
            { id: 'gemini-7d', groupName: 'Gemini', remainingFraction: 0.93, resetAt: reset7d },
          ],
        },
        models: {
          observedAt: f.time,
          stale: false,
          data: [
            { id: 'gemini-3-flash', displayName: 'Gemini 3 Flash', remainingFraction: 0.99, resetAt: reset5h },
            { id: 'gemini-3.8-flash-tiered', displayName: 'gemini-3.8-flash-tiered', remainingFraction: 0.99, resetAt: reset5h },
            { id: 'gemini-4-hydrogen-sonar', displayName: 'gemini-4-hydrogen-sonar', remainingFraction: 0.99, resetAt: reset5h },
            { id: 'claude-opus-5-5-low', displayName: 'Claude Opus 5.5 (Low)', remainingFraction: 1, resetAt: resetClaude },
            { id: 'claude-sonnet-5-5-high', displayName: 'Claude Sonnet 5.5 (High)', remainingFraction: 1, resetAt: resetClaude },
          ],
        },
      },
    },
  }];
  f.controller.open('agy', 'ultra-grouped', f.opener);

  const collect = (node, pred, out = []) => {
    if (pred(node)) out.push(node);
    for (const c of node.children || []) collect(c, pred, out);
    return out;
  };
  const meters = collect(f.nodes.accountDetailsBody, n => n.className === 'account-details-meter');
  assert.equal(meters.length, 3, 'expected exactly 3 group meters (Gemini 5h, Gemini 7d, Claude/GPT) instead of 7 raw entries');
  assert.match(meters[0].textContent, /Gemini 5h/);
  assert.match(meters[0].textContent, /1% zużyte/);
  assert.match(meters[1].textContent, /Gemini 7d/);
  assert.match(meters[1].textContent, /7% zużyte/);
  assert.match(meters[2].textContent, /Claude\/GPT/);
  assert.match(meters[2].textContent, /0% zużyte/);

  const rawBoxes = collect(f.nodes.accountDetailsBody, n => n.className === 'account-details-raw');
  assert.equal(rawBoxes.length, 1, 'expected collapsible raw technical readings section');
  assert.match(rawBoxes[0].textContent, /Odczyty techniczne per model \(7\)/);
  assert.match(rawBoxes[0].textContent, /Gemini 3 Flash/);
  assert.match(rawBoxes[0].textContent, /Claude Opus 5\.5 \(Low\)/);

  f.language('en');
  f.controller.refresh();
  const rawBoxesEn = collect(f.nodes.accountDetailsBody, n => n.className === 'account-details-raw');
  assert.match(rawBoxesEn[0].textContent, /Technical per-model readings \(7\)/);
});

test('embedded details controller remains covered by the dashboard CSP hash', () => {
  const html = renderDashboardHtml();
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  assert.ok(script.includes('function installAccountDetails'));
  const hash = createHash('sha256').update(script).digest('base64');
  assert.ok(dashboardCsp().includes(`'sha256-${hash}'`));
});

test('account details drawer renders per-client attribution, IPs, user agents, active AGY leases, and sessions', () => {
  let document;
  class Element {
    constructor() { this.children = []; this.style = {}; this.events = {}; this.hidden = false; this.attrs = {}; this.isConnected = true; this._text = ''; }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(' '); }
    appendChild(child) { this.children.push(child); return child; }
    setAttribute(key, value) { this.attrs[key] = value; }
    addEventListener(type, callback) { this.events[type] = callback; }
    focus() { document.activeElement = this; }
    querySelectorAll() { return [nodes.accountDetailsClose]; }
  }
  const nodes = Object.fromEntries(['accountDetailsBackdrop', 'accountDetailsDialog', 'accountDetailsBody', 'accountDetailsClose', 'accountDetailsHistory', 'accountDetailsTitle', 'accountDetailsUpdated'].map(id => [id, new Element()]));
  nodes.accountDetailsBackdrop.hidden = true;
  const opener = new Element();
  document = { body: new Element(), activeElement: null, querySelectorAll: () => [opener], getElementById: id => nodes[id], createElement: () => new Element() };
  const time = Date.parse('2026-12-05T15:00:00Z');
  const accounts = {
    agy: [{
      id: 'agy-1',
      email: 'gemini@example.invalid',
      enabled: true,
      busy: 1,
      stats: {
        requests: 12,
        inputTokens: 80000,
        outputTokens: 20000,
        lastAt: time - 60_000,
        byClient: {
          'jcode-workstation': {
            requests: 10,
            inputTokens: 7000,
            outputTokens: 1500,
            lastAt: time - 60_000,
            lastIp: '100.64.0.10',
            host: 'build-box-01',
            processName: 'jcode',
            pid: 4321,
            userAgent: 'jcode/0.6.0 (linux-x64)',
            source: 'gateway',
            sources: {
              'build-box-01|jcode': { requests: 6, tokens: 5500, ip: '100.64.0.10', host: 'build-box-01', processName: 'jcode', pid: 4321 },
              'build-box-01|OpenAI/Python': { requests: 4, tokens: 3000, ip: '100.64.0.10', host: 'build-box-01', userAgent: 'OpenAI/Python' },
            },
          },
          'ci-runner': {
            requests: 2,
            inputTokens: 1000,
            outputTokens: 500,
            lastAt: time - 120_000,
            lastIp: '100.64.0.22',
            userAgent: 'node/22.0',
            source: 'gateway',
          },
        },
        byModel: {
          'gemini-4-hydrogen-high': { requests: 10, inputTokens: 7000, outputTokens: 1500 },
        },
      },
      burnRate: {
        'jcode-workstation': { requests5m: 10, tokens5m: 8500, reqPerMin: 5, tokPerMin: 4250 },
      },
      activeLeases: [{ client: 'workstation-b', at: time - 30_000, ip: '100.64.0.99', host: 'workstation-b.lan', processName: 'agylb', pid: 8812, userAgent: 'Python-urllib/3.12' }],
    }],
    anthropic: [{
      id: 'claude-1',
      name: 'Claude Primary',
      provider: 'anthropic',
      usage: {
        totalRequests: 5,
        totalInputTokens: 300,
        totalOutputTokens: 200,
        byClient: {
          'dev-box': {
            requests: 5,
            totalTokens: 500,
            lastUsed: new Date(time - 60_000).toISOString(),
            lastIp: '10.0.1.5',
            userAgent: 'claude-cli/2.1.280 (external, sdk-cli)',
          },
        },
        bySession: {
          'sess-abcdef123456': {
            client: 'dev-box',
            project: 'agent-lb',
            title: 'Attribution UI',
            totalTokens: 500,
            lastIp: '10.0.1.5',
            lastUsed: new Date(time - 60_000).toISOString(),
          },
        },
        recent: [{
          timestamp: time - 60_000,
          client: 'dev-box',
          ip: '10.0.1.5',
          userAgent: 'claude-cli/2.1.280 (external, sdk-cli)',
          project: 'agent-lb',
          model: 'claude-sonnet-4-6',
          totalTokens: 500,
        }],
      },
    }],
    codex: [],
  };
  const agyEvents = [{
    accountId: 'agy-1',
    client: 'jcode-workstation',
    model: 'gemini-4-hydrogen-high',
    outcome: 'success',
    at: time - 60_000,
    durationMs: 8400,
    inputTokens: 1200,
    outputTokens: 300,
    summary: 'Summarize pull request changes',
    ip: '100.64.0.10',
    userAgent: 'jcode/0.6.0 (linux-x64)',
    source: 'gateway',
  }];
  const agyQueue = [{ accountId: 'agy-1', active: 1, queued: 2, clients: ['jcode-workstation'] }];
  const inspectorJumps = [];
  let locale = 'pl';
  const controller = installAccountDetails({
    document,
    getAccounts: p => accounts[p],
    getLanguage: () => locale,
    getAgyEvents: () => agyEvents,
    getAgyQueue: () => agyQueue,
    formatNumber: n => String(n),
    formatAgo: () => '1m temu',
    accountTokens,
    scopedWeeklyRows,
    accountError: () => null,
    openHistory: () => {},
    openInspector: f => inspectorJumps.push(f),
    now: () => time,
  });

  controller.open('agy', 'agy-1', opener);
  const agyText = nodes.accountDetailsBody.textContent;
  assert.match(agyText, /Kto zużywa to konto/);
  assert.match(agyText, /W toku \(1\), Kolejka \(2\): jcode-workstation/);
  assert.match(agyText, /agylb lease · workstation-b · workstation-b\.lan \(100\.64\.0\.99\) · agylb \(pid 8812\)/);
  assert.match(agyText, /jcode-workstation/);
  assert.match(agyText, /85% · 8500 tok · 10 zap\./);
  assert.match(agyText, /build-box-01 \(100\.64\.0\.10\)/);
  assert.match(agyText, /jcode \(pid 4321\)/);
  assert.match(agyText, /~4250 tok\/min · 5 zap\.\/min/);
  assert.match(agyText, /OpenAI\/Python/);
  assert.match(agyText, /Rozbicie obejmuje 10000 z 100000 tokenów/);
  assert.match(agyText, /Modele używane przez to konto/);
  assert.match(agyText, /1500 tok · 8\.4s · success/);
  assert.match(agyText, /Summarize pull request changes/);
  assert.match(agyText, /ci-runner/);
  assert.match(agyText, /15% · 1500 tok · 2 zap\./);
  assert.match(agyText, /Dzierżawy agylb łączą się bezpośrednio z Google/);

  // Clicking the first Inspector jump button closes the drawer and passes account + client filter
  const findButtons = (node, out = []) => {
    if (node.className === 'account-details-jump') out.push(node);
    for (const c of node.children || []) findButtons(c, out);
    return out;
  };
  const jumpButtons = findButtons(nodes.accountDetailsBody);
  assert.ok(jumpButtons.length >= 2);
  jumpButtons[0].events.click();
  assert.equal(nodes.accountDetailsBackdrop.hidden, true);
  assert.deepEqual(inspectorJumps[0], { account: 'gemini@example.invalid', query: 'jcode-workstation' });

  locale = 'en';
  controller.open('anthropic', 'claude-1', opener);
  const claudeText = nodes.accountDetailsBody.textContent;
  assert.match(claudeText, /Who uses this account/);
  assert.match(claudeText, /dev-box/);
  assert.match(claudeText, /100% · 500 tok · 5 req/);
  assert.match(claudeText, /10\.0\.1\.5/);
  assert.match(claudeText, /claude-cli\/2\.1\.280/);
  assert.match(claudeText, /Sessions on this account \(1\)/);
  assert.match(claudeText, /Attribution UI/);
  assert.match(claudeText, /agent-lb/);
});

test('AGY account details show catalog discovery error and proxy-skip hint when catalog is empty', () => {
  const f = harness();
  f.accounts.agy = [{
    id: 'agy-no-cat',
    email: 'pinned@example.invalid',
    enabled: true,
    pinned: true,
    subscription: { name: 'Google AI Ultra' },
    modelCatalog: {
      models: [],
      available: false,
      stale: false,
      updatedAt: null,
      error: 'Error: Please sign in to view available models.',
      failedAt: f.time,
    },
  }];
  f.controller.open('agy', 'agy-no-cat', f.opener);
  const textPl = f.nodes.accountDetailsBody.textContent;
  assert.match(textPl, /Błąd odczytu katalogu: Error: Please sign in to view available models\./);
  assert.match(textPl, /Proxy pomija to konto, dopóki katalog modeli jest pusty/);

  f.language('en');
  f.controller.refresh();
  const textEn = f.nodes.accountDetailsBody.textContent;
  assert.match(textEn, /Catalog discovery error: Error: Please sign in to view available models\./);
  assert.match(textEn, /Proxy skips this account while its model catalog is empty/);
});
