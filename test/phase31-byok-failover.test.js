import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { PROVIDER_PRESETS, validateByokUpstreamUrl } from '../src/provider.js';
import { fetchBackendQuota, hasBackendQuota } from '../src/backend-quota.js';
import {
  estimateAccountUnitCostUsd,
  rankByokCandidates,
  resolveFailoverChainHop,
  validateByokPricing,
} from '../src/byok-routing.js';
import {
  validateFailoverChain,
  validateRoutingPolicies,
  resolveEffectivePolicy,
} from '../src/routing-policy.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { RequestInspector } from '../src/request-inspector.js';
import { stableAccountKey } from '../src/account-id.js';

function startHttpServer(t, handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      t.after(() => {
        srv.closeAllConnections?.();
        return new Promise((done) => srv.close(done));
      });
      resolve({ server: srv, port: srv.address().port, url: `http://127.0.0.1:${srv.address().port}` });
    });
  });
}

describe('Phase 31 — BYOK-31-01: Built-in BYOK presets, egress guard & live probes', () => {
  it('exposes all built-in cloud and local BYOK presets and enforces SSRF/private opt-in URL validation', () => {
    for (const id of ['mwapi', 'openrouter', 'deepseek', 'groq', 'cerebras', 'ollama', 'vllm', 'lmstudio']) {
      assert.ok(PROVIDER_PRESETS[id], `preset "${id}" must exist`);
    }
    assert.equal(PROVIDER_PRESETS.ollama.isLocal, true);
    assert.equal(PROVIDER_PRESETS.ollama.requiresApiKey, false);
    assert.equal(PROVIDER_PRESETS.openrouter.isLocal, false);

    // Unconditionally blocks cloud metadata (AWS, GCP, Alibaba Cloud) even with allowPrivateUpstream: true
    assert.throws(() => validateByokUpstreamUrl('http://169.254.169.254/latest/meta-data', { allowPrivateUpstream: true }), /forbidden/i);
    assert.throws(() => validateByokUpstreamUrl('http://100.100.100.200/latest/meta-data', { allowPrivateUpstream: true }), /forbidden/i);
    assert.throws(() => validateByokUpstreamUrl('http://metadata.google.internal', { allowPrivateUpstream: true }), /forbidden/i);
    assert.throws(() => validateByokUpstreamUrl('http://[fd00:ec2::254]', { allowPrivateUpstream: true }), /forbidden/i);

    // Local/LAN blocked unless allowPrivateUpstream: true
    assert.throws(() => validateByokUpstreamUrl('http://127.0.0.1:11434', { allowPrivateUpstream: false }), /allowPrivateUpstream/i);
    assert.equal(validateByokUpstreamUrl('http://127.0.0.1:11434/', { allowPrivateUpstream: true }), 'http://127.0.0.1:11434');
    assert.equal(validateByokUpstreamUrl('http://192.168.1.50:8000/', { allowPrivateUpstream: true }), 'http://192.168.1.50:8000');

    // Public plaintext HTTP always refused even with allowPrivateUpstream: true
    assert.throws(() => validateByokUpstreamUrl('http://8.8.8.8/v1', { allowPrivateUpstream: true }), /plaintext http/i);
    assert.throws(() => validateByokUpstreamUrl('http://openrouter.ai/api', { allowPrivateUpstream: true }), /plaintext http/i);

    // Embedded credentials and query strings refused
    assert.throws(() => validateByokUpstreamUrl('https://user:pass@openrouter.ai/api'), /credentials/i);
    assert.throws(() => validateByokUpstreamUrl('https://openrouter.ai/api?key=leak'), /query/i);

    // Pricing validation
    assert.deepEqual(validateByokPricing({ input: 0.25, output: 1.5 }), { input: 0.25, output: 1.5 });
    assert.throws(() => validateByokPricing({ input: -1, output: 1 }));
  });

  it('probes OpenRouter balance, Groq/Cerebras models, and local Ollama models with SSRF and redirect guards', async (t) => {
    // OpenRouter credits
    const orReading = await fetchBackendQuota(
      { upstream: 'https://openrouter.ai/api', credential: 'sk-or-test' },
      {
        fetchImpl: async (url) => {
          assert.equal(url, 'https://openrouter.ai/api/v1/credits');
          return new Response(JSON.stringify({ data: { total_credits: 20, total_usage: 5.5 } }), { status: 200 });
        },
      },
    );
    assert.equal(orReading.balance, 14.5);
    assert.equal(orReading.currency, 'USD');
    assert.equal(orReading.text, '$14.50');

    // Groq model probe
    const groqReading = await fetchBackendQuota(
      { upstream: 'https://api.groq.com/openai', credential: 'gsk_test' },
      {
        fetchImpl: async (url) => {
          assert.equal(url, 'https://api.groq.com/openai/v1/models');
          return new Response(JSON.stringify({ data: [{ id: 'llama-3.3-70b' }, { id: 'mixtral-8x7b' }] }), { status: 200 });
        },
      },
    );
    assert.equal(groqReading.modelCount, 2);
    assert.equal(groqReading.text, '2 models');

    // Local Ollama probe (requires allowPrivateUpstream: true; skips Authorization for local-no-key)
    let authHeaderSeen = 'unset';
    const ollamaSrv = await startHttpServer(t, (req, res) => {
      authHeaderSeen = req.headers.authorization || null;
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen2.5-coder:32b' }] }));
        return;
      }
      res.writeHead(302, { Location: 'http://169.254.169.254/' });
      res.end();
    });

    assert.equal(hasBackendQuota({ upstream: ollamaSrv.url, preset: 'ollama' }), true);
    const blockedNoOptIn = await fetchBackendQuota({ upstream: ollamaSrv.url, preset: 'ollama', credential: 'local-no-key', allowPrivateUpstream: false });
    assert.match(blockedNoOptIn.error, /allowPrivateUpstream/i);

    const ollamaReading = await fetchBackendQuota({ upstream: ollamaSrv.url, preset: 'ollama', credential: 'local-no-key', allowPrivateUpstream: true });
    assert.equal(ollamaReading.modelCount, 1);
    assert.equal(ollamaReading.text, '1 models');
    assert.equal(authHeaderSeen, null);

    // Redirect refusal
    const redirReading = await fetchBackendQuota(
      { upstream: 'https://openrouter.ai/api', credential: 'sk-or-test' },
      { fetchImpl: async () => new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/' } }) },
    );
    assert.match(redirReading.error, /redirect HTTP 302/);
  });
});

describe('Phase 31 — BYOK-31-02: Cost-aware (cheapest) and latency-aware (fastest) routing', () => {
  it('ranks candidates deterministically by cost or observed TTFT while preserving existing sticky sessions', () => {
    const mgr = new AccountManager([
      { name: 'expensive-or', type: 'apikey', apiKey: 'sk-1', priority: 1, provider: 'codex', preset: 'openrouter', byokPricing: { input: 5.0, output: 20.0 } },
      { name: 'cheap-ds', type: 'apikey', apiKey: 'sk-2', priority: 2, provider: 'codex', preset: 'deepseek', byokPricing: { input: 0.27, output: 1.1 } },
      { name: 'free-ollama', type: 'apikey', apiKey: 'local-no-key', priority: 3, provider: 'codex', preset: 'ollama', allowPrivateUpstream: true },
    ], 0.98, { distributeSessions: true });

    const exp = mgr.accounts[0];
    const cheap = mgr.accounts[1];
    const free = mgr.accounts[2];

    assert.equal(estimateAccountUnitCostUsd(free), 0);
    assert.ok(estimateAccountUnitCostUsd(cheap) < estimateAccountUnitCostUsd(exp));

    // Cheapest mode routes new session to free-ollama despite priority 3
    const pickedCheap = mgr.getActiveAccount(null, 'gpt-5-codex', null, 'sess-cost-new', 'codex', {}, { byokSelection: 'cheapest' });
    assert.equal(pickedCheap?.name, 'free-ollama');

    // Existing sticky session on expensive-or stays pinned (warm prompt-cache preserved)
    mgr.recordSession('sess-sticky-exp', exp.index, 'gpt-5-codex');
    const pickedSticky = mgr.getActiveAccount(null, 'gpt-5-codex', null, 'sess-sticky-exp', 'codex', {}, { byokSelection: 'cheapest' });
    assert.equal(pickedSticky?.name, 'expensive-or');

    // Fastest mode uses LatencyTracker EWMA TTFT
    const now = Date.now();
    mgr.latencyTracker.observeLatency(stableAccountKey(exp), 'codex', 800, now);
    mgr.latencyTracker.observeLatency(stableAccountKey(cheap), 'codex', 140, now);
    mgr.latencyTracker.observeLatency(stableAccountKey(free), 'codex', 450, now);

    const rankedFast = rankByokCandidates([exp, cheap, free], { mode: 'fastest', latencyTracker: mgr.latencyTracker, now });
    assert.equal(rankedFast[0].name, 'cheap-ds');
    assert.equal(rankedFast[1].name, 'free-ollama');
    assert.equal(rankedFast[2].name, 'expensive-or');

    const pickedFast = mgr.getActiveAccount(null, 'gpt-5-codex', null, 'sess-fast-new', 'codex', {}, { byokSelection: 'fastest' });
    assert.equal(pickedFast?.name, 'cheap-ds');
  });
});

describe('Phase 31 — FAIL-31-03: Client Cross-Provider Failover chains, validation & Inspector E2E', () => {
  it('validates failoverChain fail-closed (max hops, anti-loop, allowed targets) and enforces allowedProviders & blockedModels', () => {
    assert.doesNotThrow(() => validateFailoverChain([
      { target: 'anthropic' },
      { target: 'agy', model: 'gemini-3-flash-low' },
      { target: 'codex', model: 'gpt-5-codex' },
      { target: 'openrouter', model: 'anthropic/claude-sonnet-4' },
      { target: 'ollama', model: 'qwen2.5-coder:32b' },
    ]));

    // Loop prevention
    assert.throws(() => validateFailoverChain([
      { target: 'openrouter', model: 'm1' },
      { target: 'openrouter', model: 'm1' },
    ]), /loop prevented/i);

    // Unknown target, non-AGY target with AGY model, & > 8 hops rejected
    assert.throws(() => validateFailoverChain([{ target: 'unknown-vendor' }]), /not a supported failover target/i);
    assert.throws(() => validateFailoverChain([{ target: 'openrouter', model: 'gemini-3-flash-low' }]), /AGY\/Gemini/i);
    assert.throws(() => validateFailoverChain(
      Array.from({ length: 9 }, (_, i) => ({ target: 'codex', model: `m-${i}` })),
    ), /at most 8 hops/i);

    // validateRoutingPolicies rejects private BYOK preset & LAN acct.upstream without allowPrivateUpstream
    assert.throws(() => validateRoutingPolicies({
      accounts: [{ name: 'bad-priv', type: 'apikey', apiKey: 'k', preset: 'ollama', upstream: 'http://127.0.0.1:11434' }],
    }), /allowPrivateUpstream/i);
    assert.throws(() => validateRoutingPolicies({
      accounts: [{ name: 'bad-lan', type: 'apikey', apiKey: 'k', upstream: 'http://192.168.1.50:8000' }],
    }), /allowPrivateUpstream/i);
    assert.throws(() => validateRoutingPolicies({
      accounts: [{ name: 'bad-imds', type: 'apikey', apiKey: 'k', allowPrivateUpstream: true, upstream: 'http://100.100.100.200/latest' }],
    }), /forbidden/i);

    // AGY-isolated models clear failoverChain cleanly
    const agyEff = resolveEffectivePolicy({
      clientEntry: { name: 'st1', routingPolicy: { failoverChain: [{ target: 'ollama', model: 'qwen2.5-coder:32b' }] } },
      model: 'gemini-3-flash-low',
      provider: 'agy',
    });
    assert.deepEqual(agyEff.failoverChain, []);

    // Unavailable AGY hop (allowAgyHop: false) skips past AGY to subsequent hops, even with primary accountPool + legacy models
    const mgrLegacy = new AccountManager([
      { name: 'prim-1', type: 'apikey', apiKey: 'sk-p', priority: 1, provider: 'anthropic', models: ['claude-*'] },
      { name: 'ol-2', type: 'apikey', apiKey: 'local-no-key', priority: 2, provider: 'codex', preset: 'ollama', allowPrivateUpstream: true },
    ]);
    mgrLegacy.accounts[0].disabled = true;
    const skipAgyPick = mgrLegacy.getActiveAccount(
      null,
      'claude-sonnet-4-5',
      null,
      null,
      'anthropic',
      {},
      {
        accountPool: ['prim-1'],
        failoverChain: [
          { target: 'agy', model: 'gemini-3-flash-low' },
          { target: 'ollama', model: 'qwen2.5-coder:32b' },
        ],
      },
    );
    assert.equal(skipAgyPick?.name, 'ol-2');

    // Policy validation via validateRoutingPolicies
    assert.doesNotThrow(() => validateRoutingPolicies({
      proxy: {
        clientKeys: [{
          name: 'dev-1',
          key: 'tc-dev-1',
          routingPolicy: {
            byokSelection: 'cheapest',
            failoverChain: [{ target: 'openrouter', model: 'anthropic/claude-sonnet-4' }],
          },
        }],
      },
    }));
    assert.throws(() => validateRoutingPolicies({
      proxy: {
        clientKeys: [{
          name: 'dev-bad',
          key: 'tc-dev-bad',
          routingPolicy: { byokSelection: 'magic' },
        }],
      },
    }), /priority, cheapest, fastest/i);

    // Runtime hop resolution respects allowedProviders, blockedModels, and visitedHops
    const mgr = new AccountManager([
      { name: 'or-1', type: 'apikey', apiKey: 'sk-or', priority: 1, provider: 'codex', preset: 'openrouter' },
      { name: 'ol-1', type: 'apikey', apiKey: 'local-no-key', priority: 2, provider: 'codex', preset: 'ollama', allowPrivateUpstream: true },
    ]);
    const chain = [
      { target: 'agy', model: 'gemini-3-flash-low' },
      { target: 'openrouter', model: 'blocked-model-x' },
      { target: 'ollama', model: 'qwen2.5-coder:32b' },
    ];
    // allowedProviders excludes 'agy'; 'blocked-model-x' is blocked -> lands cleanly on 'ollama' hop 2
    const res = resolveFailoverChainHop({
      chain,
      accountManager: mgr,
      policy: { allowedProviders: ['codex'] },
      blockedModels: ['blocked-model-*'],
      visitedHops: new Set(),
      model: 'claude-sonnet-4-5',
    });
    assert.equal(res.matched, true);
    assert.equal(res.target, 'ollama');
    assert.equal(res.hopIndex, 2);
    assert.equal(res.account.name, 'ol-1');

    // Anti-loop: once hop 2 is in visitedHops, chain finishes cleanly without looping
    const resAgain = resolveFailoverChainHop({
      chain,
      accountManager: mgr,
      policy: { allowedProviders: ['codex'] },
      blockedModels: ['blocked-model-*'],
      visitedHops: new Set([2]),
      model: 'claude-sonnet-4-5',
    });
    assert.equal(resAgain.matched, false);

    // resolveEffectivePolicy surfaces byokSelection + failoverChain
    const eff = resolveEffectivePolicy({
      clientEntry: {
        name: 'st1',
        routingPolicy: {
          byokSelection: 'fastest',
          failoverChain: [{ target: 'ollama', model: 'qwen2.5-coder:32b' }],
        },
      },
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
    });
    assert.equal(eff.byokSelection, 'fastest');
    assert.equal(eff.failoverChain.length, 1);
  });

  it('executes E2E cross-provider failover chain through server, rewrites model, and exposes hops in Request Inspector', async (t) => {
    let primaryHits = 0;
    let fallbackReceivedModel = null;

    const primaryUpstream = await startHttpServer(t, (_req, res) => {
      primaryHits += 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'primary down' } }));
    });

    const fallbackUpstream = await startHttpServer(t, (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}');
        fallbackReceivedModel = parsed.model;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_chain_ok',
          type: 'message',
          role: 'assistant',
          model: parsed.model,
          content: [{ type: 'text', text: 'served by fallback chain' }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }));
      });
    });

    const ADMIN_KEY = 'tc-admin-phase31-key';
    const CLIENT_KEY = 'tc-client-phase31-chain';
    const config = {
      proxy: {
        apiKey: ADMIN_KEY,
        clientKeys: [
          {
            name: 'chain-client',
            key: CLIENT_KEY,
            routingPolicy: {
              accountPool: ['claude-primary'],
              failoverChain: [
                { target: 'deepseek', model: 'deepseek-chat-fallback' },
              ],
            },
          },
        ],
      },
      accounts: [
        { name: 'claude-primary', type: 'apikey', apiKey: 'sk-ant-prim', provider: 'anthropic', priority: 1, upstream: primaryUpstream.url, allowPrivateUpstream: true },
        { name: 'ds-fallback', type: 'apikey', apiKey: 'sk-ds-secret-fallback', provider: 'anthropic', preset: 'deepseek', priority: 2, upstream: fallbackUpstream.url, allowPrivateUpstream: true },
      ],
      agy: { enabled: false },
    };

    const am = new AccountManager(config.accounts, 0.98);
    const inspector = new RequestInspector();

    const server = createProxyServer(am, config, {
      requestInspector: inspector,
      atomicConfigUpdate: async (fn) => {
        fn(config);
        return config;
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((done) => {
      server.closeAllConnections?.();
      server.close(done);
    }));
    const base = `http://127.0.0.1:${server.address().port}`;

    // 1. Admin /api/accounts/add validates local BYOK opt-in
    const noOptInRes = await fetch(`${base}/agent-lb/api/accounts/add`, {
      method: 'POST',
      headers: { 'x-api-key': ADMIN_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'api', preset: 'ollama', name: 'local-fail' }),
    });
    assert.equal(noOptInRes.status, 400);

    const optInRes = await fetch(`${base}/agent-lb/api/accounts/add`, {
      method: 'POST',
      headers: { 'x-api-key': ADMIN_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'api', preset: 'ollama', allowPrivateUpstream: true, name: 'local-ok' }),
    });
    assert.equal(optInRes.status, 200);

    // 2. Proxy request hits primary (503) then executes failoverChain -> deepseek with mapped model
    const proxyRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': CLIENT_KEY, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'SECRET_PROMPT_MUST_NOT_APPEAR_IN_INSPECTOR' }],
      }),
    });
    assert.equal(proxyRes.status, 200);
    assert.equal(primaryHits, 1);
    assert.equal(fallbackReceivedModel, 'deepseek-chat-fallback');

    // 3. Request Inspector shows failover target/model and attempt hops without leaking prompt or secret
    const inspRes = await fetch(`${base}/agent-lb/api/inspector/requests`, {
      headers: { 'x-api-key': ADMIN_KEY },
    });
    assert.equal(inspRes.status, 200);
    const inspJson = await inspRes.json();
    const list = inspJson.items || inspJson.requests || [];
    const rec = list.find((r) => r.client === 'chain-client');
    assert.ok(rec, 'inspector must record failover request');
    assert.equal(rec.requestedModel, 'claude-sonnet-4-5');
    assert.equal(rec.finalModel, 'deepseek-chat-fallback');
    assert.equal(rec.account, 'ds-fallback');
    assert.ok(rec.failoverCount >= 1);
    const serialized = JSON.stringify(inspJson);
    assert.equal(serialized.includes('SECRET_PROMPT_MUST_NOT_APPEAR_IN_INSPECTOR'), false);
    assert.equal(serialized.includes('sk-ds-secret-fallback'), false);
  });

  it('never routes non-Grok codex failover hops to Grok accounts and skips accounts whose modelMap hits blockedModels', () => {
    const mgr = new AccountManager([
      { name: 'grok-xai', type: 'apikey', apiKey: 'xai-secret', priority: 1, provider: 'codex', preset: 'grok', upstream: 'https://api.x.ai' },
      { name: 'codex-blocked-map', type: 'apikey', apiKey: 'sk-c1', priority: 2, provider: 'codex', modelMap: { '*': 'forbidden-model-x' } },
      { name: 'codex-clean', type: 'apikey', apiKey: 'sk-c2', priority: 3, provider: 'codex' },
    ]);
    const res = resolveFailoverChainHop({
      chain: [{ target: 'codex', model: 'gpt-5-codex' }],
      accountManager: mgr,
      model: 'claude-sonnet-4-5',
      blockedModels: ['forbidden-*'],
    });
    assert.equal(res.matched, true);
    assert.equal(res.account?.name, 'codex-clean');
  });

  it('preserves failoverChain targetModel on cross-provider Anthropic -> Codex-protocol hop under fallbackPolicy explicit', async (t) => {
    let receivedModel = null;
    const primaryUpstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }));
    });
    const ollamaUpstream = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || '{}');
      receivedModel = parsed.model;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl_1',
        object: 'chat.completion',
        model: parsed.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok-from-ollama' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
      }));
    });
    await new Promise((r) => primaryUpstream.listen(0, '127.0.0.1', r));
    await new Promise((r) => ollamaUpstream.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((done) => primaryUpstream.close(done)));
    t.after(() => new Promise((done) => ollamaUpstream.close(done)));

    const pPort = primaryUpstream.address().port;
    const oPort = ollamaUpstream.address().port;
    const config = {
      proxy: {
        apiKey: 'admin-cross-key-1234',
        fallbackPolicy: { mode: 'explicit' },
        clientKeys: [{
          name: 'cross-chain-client',
          key: 'client-cross-key-1234',
          routingPolicy: {
            failoverChain: [{ target: 'ollama', model: 'qwen2.5-coder:32b' }],
          },
        }],
      },
      accounts: [
        {
          id: 'acc-p-cross',
          name: 'claude-primary',
          type: 'apikey',
          provider: 'anthropic',
          apiKey: 'sk-ant-primary',
          priority: 1,
          upstream: `http://127.0.0.1:${pPort}`,
          allowPrivateUpstream: true,
        },
        {
          id: 'acc-ol-cross',
          name: 'local-ollama',
          type: 'apikey',
          provider: 'codex',
          preset: 'ollama',
          apiKey: 'local-no-key',
          priority: 2,
          upstream: `http://127.0.0.1:${oPort}`,
          allowPrivateUpstream: true,
        },
      ],
    };
    const am = new AccountManager(config.accounts, 0.98);
    const server = createProxyServer(am, config);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((done) => {
      server.closeAllConnections?.();
      server.close(done);
    }));

    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': 'client-cross-key-1234',
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(receivedModel, 'qwen2.5-coder:32b');
  });
});
