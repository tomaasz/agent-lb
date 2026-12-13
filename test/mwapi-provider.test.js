import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

import {
  PROVIDER_PRESETS,
  applyAuthHeaders,
  isApiKeyAccount,
  resolveHealthCheckModel,
  resolveMappedModel,
  upstreamFor,
} from '../src/provider.js';
import { fetchBackendQuota, hasBackendQuota } from '../src/backend-quota.js';
import { createBodyEnvelope, rewriteEnvelopeForAccount } from '../src/request-pipeline.js';
import { AccountManager } from '../src/account-manager.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';
import { createProxyServer } from '../src/server.js';

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('MWAPI & custom API-key provider support', () => {
  it('exposes MWAPI preset, bearer authMode, trailing-slash cleanup, and wildcard/glob modelMap helpers', () => {
    assert.equal(PROVIDER_PRESETS.mwapi.upstream, 'https://api.mwapi.dev');
    assert.equal(PROVIDER_PRESETS.mwapi.quotaUrl, 'https://api.mwapi.dev/usage');
    assert.equal(PROVIDER_PRESETS.mwapi.authMode, 'bearer');
    assert.equal(PROVIDER_PRESETS.mwapi.defaultModel, 'claude-sonnet-5');

    assert.equal(isApiKeyAccount({ type: 'apikey' }), true);
    assert.equal(isApiKeyAccount({ type: 'api-key' }), true);
    assert.equal(isApiKeyAccount({ type: 'oauth' }), false);

    // Bearer authMode on Anthropic API-key account (MWAPI ANTHROPIC_AUTH_TOKEN style)
    const bearerHeaders = {};
    applyAuthHeaders(bearerHeaders, {
      provider: 'anthropic',
      type: 'apikey',
      authMode: 'bearer',
      credential: 'sk-mwapi-demo',
    });
    assert.equal(bearerHeaders.authorization, 'Bearer sk-mwapi-demo');
    assert.equal(bearerHeaders['x-api-key'], undefined);

    // Default Anthropic API-key account still uses x-api-key
    const apiKeyHeaders = {};
    applyAuthHeaders(apiKeyHeaders, {
      provider: 'anthropic',
      type: 'apikey',
      credential: 'sk-ant-demo',
    });
    assert.equal(apiKeyHeaders['x-api-key'], 'sk-ant-demo');
    assert.equal(apiKeyHeaders.authorization, undefined);

    // Codex apikey with explicit x-api-key authMode honors x-api-key
    const codexApiKeyHeaders = {};
    applyAuthHeaders(codexApiKeyHeaders, {
      provider: 'codex',
      type: 'apikey',
      authMode: 'x-api-key',
      credential: 'sk-custom-codex',
    });
    assert.equal(codexApiKeyHeaders['x-api-key'], 'sk-custom-codex');
    assert.equal(codexApiKeyHeaders.authorization, undefined);

    // Codex apikey defaults to api.openai.com, custom upstream trims trailing slash
    assert.equal(upstreamFor({ provider: 'codex', type: 'apikey' }), 'https://api.openai.com');
    assert.equal(
      upstreamFor({ provider: 'anthropic', type: 'apikey', upstream: 'https://api.mwapi.dev///' }),
      'https://api.mwapi.dev',
    );

    // Model mapping priority: exact > glob > '*' wildcard; prototype keys ignored
    const map = {
      'claude-haiku-4-5-20251001': 'claude-haiku-custom',
      'claude-opus-*': 'claude-opus-custom',
      '*': 'claude-sonnet-5',
    };
    assert.equal(resolveMappedModel('claude-haiku-4-5-20251001', map), 'claude-haiku-custom');
    assert.equal(resolveMappedModel('claude-opus-4-6', map), 'claude-opus-custom');
    assert.equal(resolveMappedModel('claude-sonnet-4-6', map), 'claude-sonnet-5');
    assert.equal(resolveMappedModel('toString', { 'claude-sonnet-4': 'x' }), 'toString');

    assert.equal(
      resolveHealthCheckModel({ modelMap: { '*': 'claude-sonnet-5' } }, 'claude-haiku-4-5-20251001'),
      'claude-sonnet-5',
    );
    assert.equal(
      resolveHealthCheckModel({ defaultModel: 'claude-sonnet-5' }, 'claude-haiku-4-5-20251001'),
      'claude-sonnet-5',
    );
  });

  it('routes Grok models to xAI without sending GPT or Claude models there', () => {
    const mgr = new AccountManager([
      { name: 'openai', type: 'apikey', provider: 'codex', apiKey: 'openai-test' },
      { name: 'grok', type: 'apikey', provider: 'codex', preset: 'grok', apiKey: 'xai-test' },
      { name: 'claude', type: 'apikey', provider: 'anthropic', apiKey: 'anthropic-test' },
    ]);

    assert.equal(resolveHealthCheckModel(mgr.accounts[1], 'gpt-5.6-sol'), 'grok-4-1-fast-non-reasoning');
    assert.equal(mgr.getActiveAccount(null, 'grok-4-1-fast-non-reasoning', null, null, 'codex')?.name, 'grok');
    assert.equal(mgr.getActiveAccount(null, 'gpt-5.6-sol', null, null, 'codex')?.name, 'openai');
    assert.equal(mgr.pickAlternate(new Set([2]), 'claude-haiku-4-5', null, 'anthropic')?.name, 'openai');

    mgr.accounts[1].disabled = true;
    assert.equal(mgr.getActiveAccount(null, 'grok-4-1-fast-non-reasoning', null, null, 'codex'), null);

    const legacy = new AccountManager([{
      name: 'custom-xai',
      type: 'apikey',
      provider: 'codex',
      apiKey: 'xai-test',
      upstream: 'https://api.x.ai',
      modelMap: { 'custom-alias': 'grok-4-1-fast-non-reasoning' },
    }]);
    assert.equal(legacy.getActiveAccount(null, 'custom-alias', null, null, 'codex')?.name, 'custom-xai');
    legacy.accounts[0].models = ['grok-4-1-fast-non-reasoning'];
    legacy.addAccount({ name: 'grok', type: 'apikey', provider: 'codex', preset: 'grok', apiKey: 'xai-test' });
    assert.equal(legacy.getActiveAccount(null, 'grok-4-1-fast-non-reasoning', null, null, 'codex')?.name, 'custom-xai');
  });

  it('rewrites request body model via wildcard modelMap in request-pipeline without mutating original envelope', () => {
    const raw = Buffer.from(JSON.stringify({ model: 'claude-opus-4-6', messages: [{ role: 'user', content: 'hi' }] }));
    const envelope = createBodyEnvelope(raw, 'application/json');
    const out = rewriteEnvelopeForAccount(
      envelope,
      {
        provider: 'anthropic',
        type: 'apikey',
        upstream: 'https://api.mwapi.dev',
        modelMap: { '*': 'claude-sonnet-5' },
      },
      '/v1/messages',
      'application/json',
    );
    assert.equal(JSON.parse(out.body.toString('utf8')).model, 'claude-sonnet-5');
    assert.equal(envelope.parsed.model, 'claude-opus-4-6');
  });

  it('adds MWAPI and Grok accounts, validates URLs, and forwards inference with the account key', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlb-mwapi-'));
    const configPath = path.join(tmpDir, 'agent-lb.json');
    const adminKey = 'tc-admin-test-key-mwapi';
    const initialConfig = {
      proxy: { port: 0, apiKey: adminKey, trustLoopback: true },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      fallbackPolicy: { mode: 'explicit', rules: [] },
      upstream: 'https://api.anthropic.com',
      accounts: [],
    };
    fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2));

    let receivedReq = null;
    let mockUpstream = null;
    let proxyServer = null;
    const prevEnvPath = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = configPath;

    try {
      mockUpstream = await startHttpServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          receivedReq = {
            url: req.url,
            headers: req.headers,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (req.url === '/v1/chat/completions') {
            res.end(JSON.stringify({
              id: 'chatcmpl_grok',
              object: 'chat.completion',
              model: receivedReq.body.model,
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
            }));
            return;
          }
          if (req.url.startsWith('/v1/responses')) {
            res.end(JSON.stringify({ id: 'resp_grok', object: 'response', model: receivedReq.body.model, output: [] }));
            return;
          }
          res.end(JSON.stringify({
            id: 'msg_mwapi_1',
            type: 'message',
            role: 'assistant',
            model: receivedReq.body.model,
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 5, output_tokens: 2 },
          }));
        });
      });

      const config = structuredClone(initialConfig);
      const accountManager = new AccountManager(config.accounts, { saveConfig: () => {} });

      const reload = async () => {
        const disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        await syncAccountsFromDisk(disk, config, accountManager);
      };

      proxyServer = createProxyServer(accountManager, config, {
        reload,
        configPath,
      });
      await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
      const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;

      const postAdd = async (payload) => {
        const r = await fetch(`${proxyUrl}/agent-lb/api/accounts/add`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': adminKey },
          body: JSON.stringify(payload),
        });
        return { status: r.status, body: await r.json() };
      };

      // 1. Validation rejections (SSRF incl. IPv6 brackets, cleartext http, javascript: quotaUrl, unknown preset)
      for (const bad of [
        { type: 'api', apiKey: 'sk-1', upstream: 'http://api.mwapi.dev' },
        { type: 'api', apiKey: 'sk-1', upstream: 'https://127.0.0.1/v1' },
        { type: 'api', apiKey: 'sk-1', upstream: 'https://[::1]/v1' },
        { type: 'api', apiKey: 'sk-1', upstream: 'https://[fe80::1]/v1' },
        { type: 'api', apiKey: 'sk-1', upstream: 'https://169.254.169.254/latest' },
        { type: 'api', apiKey: 'sk-1', quotaUrl: 'javascript:alert(1)' },
        { type: 'api', apiKey: 'sk-1', quotaUrl: 'https://[::1]/reseller' },
        { type: 'api', apiKey: 'sk-1', preset: 'unknown-vendor' },
        { type: 'api', apiKey: 'sk-1', authMode: 'basic' },
      ]) {
        const res = await postAdd(bad);
        assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(bad)}, got ${res.status}`);
      }

      // 2. Valid MWAPI Anthropic-compatible preset addition
      const added = await postAdd({
        type: 'api',
        preset: 'mwapi',
        apiKey: 'sk-mwapi-secret-key-999',
        mapAllModels: true,
      });
      assert.equal(added.status, 200, JSON.stringify(added.body));
      assert.equal(added.body.ok, true);
      assert.equal(added.body.account, 'mwapi-1');
      assert.equal(added.body.upstream, 'https://api.mwapi.dev');
      assert.equal(added.body.quotaUrl, 'https://api.mwapi.dev/usage');

      const diskAfter = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(diskAfter.accounts.length, 1);
      assert.equal(diskAfter.accounts[0].upstream, 'https://api.mwapi.dev');
      assert.equal(diskAfter.accounts[0].upstreamLabel, 'MWAPI');
      assert.equal(diskAfter.accounts[0].authMode, 'bearer');
      assert.equal(diskAfter.accounts[0].defaultModel, 'claude-sonnet-5');
      assert.deepEqual(diskAfter.accounts[0].modelMap, { '*': 'claude-sonnet-5' });
      assert.equal(diskAfter.accounts[0].quotaUrl, 'https://api.mwapi.dev/usage');

      // Status exposes safe metadata and never leaks apiKey
      const statusRes = await fetch(`${proxyUrl}/agentlb/status`, {
        headers: { 'x-api-key': adminKey },
      });
      const statusRaw = await statusRes.text();
      assert.ok(!statusRaw.includes('sk-mwapi-secret-key-999'), 'status must never leak API key');
      const statusJson = JSON.parse(statusRaw);
      const acctStatus = statusJson.accounts.find((a) => a.name === 'mwapi-1');
      assert.equal(acctStatus.upstream, 'https://api.mwapi.dev');
      assert.equal(acctStatus.upstreamLabel, 'MWAPI');
      assert.equal(acctStatus.authMode, 'bearer');
      assert.equal(acctStatus.defaultModel, 'claude-sonnet-5');
      assert.equal(acctStatus.quotaUrl, 'https://api.mwapi.dev/usage');
      assert.equal(acctStatus.hasBackendQuota, true);

      // 3. OpenAI-compatible MWAPI account also works cleanly
      const addedCodex = await postAdd({
        type: 'api',
        preset: 'mwapi',
        provider: 'codex',
        apiKey: 'sk-mwapi-openai-key-888',
        name: 'mwapi-openai',
      });
      assert.equal(addedCodex.status, 200, JSON.stringify(addedCodex.body));
      assert.equal(addedCodex.body.provider, 'codex');

      assert.equal((await postAdd({ type: 'api', preset: 'grok', provider: 'anthropic', apiKey: 'xai-test-only' })).status, 400);
      const addedGrok = await postAdd({ type: 'api', preset: 'grok', apiKey: 'xai-test-only' });
      assert.equal(addedGrok.status, 200, JSON.stringify(addedGrok.body));
      assert.equal(addedGrok.body.account, 'grok-1');
      assert.equal(addedGrok.body.provider, 'codex');
      assert.equal(addedGrok.body.upstream, 'https://api.x.ai');
      const grok = accountManager.accounts.find(a => a.name === 'grok-1');
      assert.equal(grok.preset, 'grok');
      assert.equal(grok.upstreamLabel, 'Grok (xAI)');
      assert.equal(grok.authMode, 'bearer');
      assert.equal(resolveHealthCheckModel(grok, 'gpt-5.6-sol'), 'grok-4-1-fast-non-reasoning');
      assert.equal(grok.modelMap, null);
      const grokHeaders = {};
      applyAuthHeaders(grokHeaders, grok);
      assert.deepEqual(grokHeaders, { authorization: 'Bearer xai-test-only' });

      // 4. End-to-end proxy forwarding with Bearer auth + wildcard modelMap
      accountManager.accounts[0].upstream = mockUpstream.url;
      accountManager.accounts[0].allowPrivateUpstream = true;
      accountManager.accounts[1].disabled = true;
      const msgRes = await fetch(`${proxyUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': adminKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-opus-4-6',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });
      assert.equal(msgRes.status, 200);
      assert.equal(receivedReq.headers.authorization, 'Bearer sk-mwapi-secret-key-999');
      assert.equal(receivedReq.headers['x-api-key'], undefined);
      assert.equal(receivedReq.body.model, 'claude-sonnet-5');

      const requestHttps = https.request;
      t.mock.method(https, 'request', (url, options, callback) => {
        if (url.origin !== 'https://api.x.ai') return requestHttps(url, options, callback);
        return http.request(new URL(url.pathname + url.search, mockUpstream.url), { ...options, agent: false }, callback);
      });
      const grokModel = 'grok-4-1-fast-non-reasoning';
      const grokRes = await fetch(`${proxyUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminKey}` },
        body: JSON.stringify({ model: grokModel, messages: [{ role: 'user', content: 'ping' }] }),
      });
      assert.equal(grokRes.status, 200);
      assert.equal((await grokRes.json()).model, grokModel);
      assert.equal(receivedReq.url, '/v1/chat/completions');
      assert.equal(receivedReq.headers.authorization, 'Bearer xai-test-only');
      assert.equal(receivedReq.body.model, grokModel);

      const responses = await fetch(`${proxyUrl}/backend-api/codex/responses?test=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminKey}` },
        body: JSON.stringify({ model: grokModel, input: 'ping' }),
      });
      assert.equal(responses.status, 200);
      assert.equal((await responses.json()).id, 'resp_grok');
      assert.equal(receivedReq.url, '/v1/responses?test=1');

      const realFetch = globalThis.fetch;
      t.mock.method(globalThis, 'fetch', (url, opts) => {
        if (url !== 'https://api.x.ai/v1/chat/completions') return realFetch(url, opts);
        return realFetch(mockUpstream.url + '/v1/chat/completions', opts);
      });
      const testChat = async (payload) => {
        const response = await fetch(`${proxyUrl}/agent-lb/api/test/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': adminKey },
          body: JSON.stringify(payload),
        });
        return { status: response.status, body: await response.json() };
      };
      const targeted = await testChat({ provider: 'codex', account: 'grok-1' });
      assert.equal(targeted.body.ok, true, JSON.stringify(targeted.body));
      assert.equal(receivedReq.body.model, grokModel);

      const gpt = await testChat({ provider: 'codex', model: 'gpt-5.6-sol' });
      assert.equal(gpt.status, 503);
      assert.equal(receivedReq.body.model, grokModel);

      const mismatchedPin = await fetch(`${proxyUrl}/tc-acct/grok-1/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminKey}` },
        body: JSON.stringify({ model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'ping' }] }),
      });
      assert.equal(mismatchedPin.status, 400);
      assert.match((await mismatchedPin.json()).error.message, /requires a Grok model/);


    } finally {
      if (prevEnvPath === undefined) delete process.env.AGENT_LB_CONFIG;
      else process.env.AGENT_LB_CONFIG = prevEnvPath;
      if (proxyServer) await new Promise((r) => proxyServer.close(r));
      if (mockUpstream) await mockUpstream.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fetches and parses MWAPI /v1/usage in balance, subscription, and exhausted modes via backend-quota', async () => {
    const acct = { upstream: 'https://api.mwapi.dev', credential: 'sk-mwapi-live' };
    assert.equal(hasBackendQuota(acct), true);
    assert.equal(hasBackendQuota({ upstream: 'https://api.anthropic.com', credential: 'sk-ant' }), false);

    // 1. Wallet balance mode ($100.00)
    let capturedUrl = '';
    let capturedAuth = '';
    const rBalance = await fetchBackendQuota(acct, {
      fetchImpl: async (url, opts) => {
        capturedUrl = url;
        capturedAuth = opts.headers.Authorization;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ mode: 'unrestricted', isValid: true, remaining: 100, balance: 100, unit: 'USD' }),
        };
      },
    });
    assert.equal(capturedUrl, 'https://api.mwapi.dev/v1/usage');
    assert.equal(capturedAuth, 'Bearer sk-mwapi-live');
    assert.equal(rBalance.label, 'Balance');
    assert.equal(rBalance.text, '$100.00');
    assert.equal(rBalance.utilization, null);

    // 2. Subscription mode with monthly limit + expiry
    const rSub = await fetchBackendQuota(acct, {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          isValid: true,
          remaining: 75,
          unit: 'USD',
          subscription: {
            monthly_usage_usd: 25,
            monthly_limit_usd: 100,
            expires_at: '2027-01-05T00:00:00Z',
          },
        }),
      }),
    });
    assert.equal(rSub.label, 'Quota');
    assert.equal(rSub.utilization, 0.25);
    assert.equal(rSub.text, '$75.00 ($25.00 / $100.00) · exp 2027-01-05');

    // 3. Exhausted / invalid balance
    const rZero = await fetchBackendQuota(acct, {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ isValid: true, remaining: 0, balance: 0, unit: 'USD' }),
      }),
    });
    assert.equal(rZero.utilization, 1);
    assert.ok(rZero.text.includes('exhausted'));
  });

  it('exposes MWAPI provider option and usage portal link in dashboard template and i18n', () => {
    const html = fs.readFileSync(path.resolve('src/dashboard/template.html'), 'utf8');
    const i18n = fs.readFileSync(path.resolve('src/dashboard/client/01-i18n.js'), 'utf8');
    assert.ok(html.includes('id="radioProvMwapi"'));
    assert.ok(html.includes('name="addAccountProvider" value="grok" id="radioProvGrok"'));
    assert.ok(html.includes('https://api.mwapi.dev/usage'));
    assert.ok(html.includes('id="inApiKeyUpstream"'));
    assert.ok(html.includes('id="selApiKeyAuthMode"'));
    assert.ok(html.includes('id="inApiKeyDefaultModel"'));
    assert.ok(html.includes('id="chkApiKeyMapAll"'));
    assert.ok(html.includes('id="inApiKeyQuotaUrl"'));
    assert.ok(i18n.includes('provMwapiOption'));
    assert.ok(i18n.includes('badgeCheckQuota'));
    assert.ok(i18n.includes('btnOpenQuotaPortal'));
  });
});
