import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { renderDashboardHtml } from '../src/dashboard.js';

function select(value = '') {
  return {
    value, options: [], disabled: false,
    set innerHTML(_value) { this.options = []; this.value = ''; },
    set textContent(_value) { this.options = []; this.value = ''; },
    appendChild(option) { this.options.push(option); if (!this.value) this.value = option.value; },
  };
}
function harness() {
  const elements = { selTestProvider: select('anthropic'), selTestModel: select(), selTestAccount: select(), colTestEffort: { style: {} } };
  let data = { data: [{ id: 'claude-live', provider: 'anthropic', name: 'Claude Live' },
    { id: 'gpt-future', provider: 'codex', name: '<b>literal name</b>' },
    { id: 'gpt-internal', provider: 'codex', name: 'Hidden', visibility: 'hide' }] };
  const calls = [];
  const context = vm.createContext({ pollGeneration: 0, currentLang: 'pl', lastStatus: { accounts: [] },
    Date, AbortController, setTimeout, clearTimeout, setInterval() {},
    document: { getElementById: id => elements[id], createElement: () => ({}) },
    apiCall: async url => { calls.push(url); if (data instanceof Error) throw data; return data; },
  });
  const html = renderDashboardHtml();
  vm.runInContext(html.slice(html.indexOf('  var testModels = []'), html.indexOf('  var testChatLog = []')), context);
  return { context, elements, calls, setData: d => { data = d; },
    load: async () => { context.loadTestModels(true); await new Promise(resolve => setImmediate(resolve)); } };
}

test('playground uses the live catalog for both providers, hides internal models and renders names as text', async () => {
  const h = harness(); await h.load();
  assert.deepEqual(h.calls, ['/v1/models']);
  assert.deepEqual(h.elements.selTestModel.options.map(o => o.value), ['claude-live']);
  h.elements.selTestProvider.value = 'codex'; h.context.updateTestModelsAndAccounts();
  assert.deepEqual(h.elements.selTestModel.options.map(o => o.value), ['gpt-future']);
  assert.equal(h.elements.selTestModel.options[0].textContent, '<b>literal name</b>');
  h.setData({ data: [{ id: 'gpt-newer', provider: 'codex', name: 'Newer' }] }); await h.load();
  assert.deepEqual(h.elements.selTestModel.options.map(o => o.value), ['gpt-newer']);
});

test('failed refresh clears the playground list instead of retaining retired models indefinitely', async () => {
  const h = harness(); await h.load();
  h.setData(new Error('network unavailable')); await h.load();
  assert.equal(h.elements.selTestModel.disabled, true);
  assert.equal(h.elements.selTestModel.options[0].value, '');
});

test('a hung catalog request is aborted and a later refresh can recover', async () => {
  const h = harness();
  let timeout;
  h.context.setTimeout = callback => { timeout = callback; return 1; };
  h.context.clearTimeout = () => {};
  h.context.apiCall = (_url, _method, _body, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const pending = h.context.loadTestModels(true);
  timeout(); await pending;
  assert.equal(h.context.testModelsPending, false);
  assert.equal(h.elements.selTestModel.disabled, true);
  h.context.apiCall = async () => ({ data: [{ id: 'claude-recovered', provider: 'anthropic', name: 'Recovered' }] });
  await h.context.loadTestModels(true);
  assert.equal(h.elements.selTestModel.options[0].value, 'claude-recovered');
});

test('playground supports AGY (Google Gemini) accounts, per-account models, and hides AGY option when UX-01 disables it', async () => {
  const h = harness();
  const optAgy = { hidden: false, disabled: false };
  h.elements.optTestProviderAgy = optAgy;
  h.context.agyData = {
    enabled: true,
    visible: true,
    models: ['gemini-4-neon-high', 'gemini-4-neon-low'],
    accounts: [
      { id: 'agy-111111111111', email: 'valenzo@example.invalid', enabled: true, pinned: true, modelCatalog: { models: ['gemini-4-neon-high', 'gemini-4-neon-low'] } },
      { id: 'agy-222222222222', email: 'pro@example.invalid', enabled: true, pinned: false, modelCatalog: { models: ['gemini-4-neon-low'] } },
    ],
  };
  h.setData({
    data: [
      { id: 'claude-live', provider: 'anthropic', name: 'Claude Live' },
      { id: 'gemini-4-neon-high', provider: 'agy', name: 'Gemini 4 Neon High' },
      { id: 'gemini-4-neon-low', provider: 'agy', name: 'Gemini 4 Neon Low' },
    ],
  });
  await h.load();

  h.elements.selTestProvider.value = 'agy';
  h.context.updateTestModelsAndAccounts();
  assert.equal(optAgy.hidden, false);
  assert.equal(h.elements.colTestEffort.style.display, 'none');
  assert.deepEqual(h.elements.selTestModel.options.map(o => o.value), ['gemini-4-neon-high', 'gemini-4-neon-low']);
  assert.deepEqual(h.elements.selTestAccount.options.map(o => o.value), ['', 'agy-111111111111', 'agy-222222222222']);
  assert.match(h.elements.selTestAccount.options[1].textContent, /valenzo@example\.invalid \[przypięte\]/);

  // Selecting specific AGY account filters models to that account's catalog
  h.elements.selTestAccount.value = 'agy-222222222222';
  h.context.updateTestModelsAndAccounts();
  assert.deepEqual(h.elements.selTestModel.options.map(o => o.value), ['gemini-4-neon-low']);

  // UX-01: hiding AGY disables option and falls back to anthropic
  h.context.agyData = { enabled: false, visible: false, models: [], accounts: [] };
  h.context.updateTestModelsAndAccounts();
  assert.equal(optAgy.hidden, true);
  assert.equal(optAgy.disabled, true);
  assert.equal(h.elements.selTestProvider.value, 'anthropic');
});
