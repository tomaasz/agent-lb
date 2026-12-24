import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  PROVIDER_PRESETS,
  applyAuthHeaders,
  resolveHealthCheckModel,
  upstreamFor,
} from '../src/provider.js';
import { AccountManager } from '../src/account-manager.js';
import { fetchBackendQuota, hasBackendQuota, providerFor } from '../src/backend-quota.js';
import { ProviderModelCatalog } from '../src/provider-models.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';
import { createProxyServer } from '../src/server.js';

describe('MiraiAPI built-in provider support', () => {
  it('exposes MiraiAPI preset matching the Anthropic/OpenAI-compatible guide', () => {
    const preset = PROVIDER_PRESETS.miraiapi;
    assert.ok(preset, 'miraiapi preset must exist');
    assert.equal(preset.id, 'miraiapi');
    assert.equal(preset.label, 'MiraiAPI');
    assert.equal(preset.upstream, 'https://api.miraiapi.com');
    assert.equal(preset.quotaUrl, 'https://miraiapi.com/usage/');
    assert.equal(preset.authMode, 'bearer');
    assert.equal(preset.defaultModel, 'deepseek-v4.1-flash-1214');
    assert.equal(preset.provider, 'anthropic');
    assert.equal(preset.isLocal, false);
    assert.equal(preset.requiresApiKey, true);

    const headers = {};
    applyAuthHeaders(headers, {
      provider: 'anthropic',
      type: 'apikey',
      authMode: preset.authMode,
      credential: 'sk-mirai-demo',
    });
    assert.equal(headers.authorization, 'Bearer sk-mirai-demo');
    assert.equal(headers['x-api-key'], undefined);

    assert.equal(
      upstreamFor({ provider: 'anthropic', type: 'apikey', preset: 'miraiapi', upstream: preset.upstream }),
      'https://api.miraiapi.com',
    );
    assert.equal(
      resolveHealthCheckModel({ preset: 'miraiapi', defaultModel: preset.defaultModel }, 'claude-haiku-4-5'),
      'deepseek-v4.1-flash-1214',
    );
  });

  it('adds MiraiAPI accounts through the API with preset defaults', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlb-miraiapi-'));
    const configPath = path.join(tmpDir, 'agent-lb.json');
    const adminKey = 'tc-admin-test-key-miraiapi';
    const initialConfig = {
      proxy: { port: 0, apiKey: adminKey, trustLoopback: true },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      fallbackPolicy: { mode: 'explicit', rules: [] },
      upstream: 'https://api.anthropic.com',
      accounts: [],
    };
    fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2));
    const prevEnvPath = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = configPath;

    let proxyServer = null;
    try {
      const config = structuredClone(initialConfig);
      const accountManager = new AccountManager(config.accounts, { saveConfig: () => {} });
      proxyServer = createProxyServer(accountManager, config, { configPath });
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

      const added = await postAdd({
        type: 'api',
        preset: 'miraiapi',
        apiKey: 'sk-mirai-secret-key',
        mapAllModels: true,
      });
      assert.equal(added.status, 200, JSON.stringify(added.body));
      assert.equal(added.body.ok, true);
      assert.equal(added.body.account, 'miraiapi-1');
      assert.equal(added.body.provider, 'anthropic');
      assert.equal(added.body.upstream, 'https://api.miraiapi.com');
      assert.equal(added.body.quotaUrl, 'https://miraiapi.com/usage/');

      const diskAfter = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(diskAfter.accounts.length, 1);
      assert.equal(diskAfter.accounts[0].preset, 'miraiapi');
      assert.equal(diskAfter.accounts[0].upstream, 'https://api.miraiapi.com');
      assert.equal(diskAfter.accounts[0].upstreamLabel, 'MiraiAPI');
      assert.equal(diskAfter.accounts[0].authMode, 'bearer');
      assert.equal(diskAfter.accounts[0].defaultModel, 'deepseek-v4.1-flash-1214');
      assert.deepEqual(diskAfter.accounts[0].modelMap, { '*': 'deepseek-v4.1-flash-1214' });
      assert.equal(diskAfter.accounts[0].quotaUrl, 'https://miraiapi.com/usage/');

      const addedCodex = await postAdd({
        type: 'api',
        preset: 'miraiapi',
        provider: 'codex',
        apiKey: 'sk-mirai-openai-key',
        name: 'miraiapi-openai',
      });
      assert.equal(addedCodex.status, 200, JSON.stringify(addedCodex.body));
      assert.equal(addedCodex.body.provider, 'codex');
      const diskFinal = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const codexAcct = diskFinal.accounts.find((a) => a.name === 'miraiapi-openai');
      assert.equal(codexAcct.preset, 'miraiapi');
      assert.equal(codexAcct.provider, 'codex');
      assert.equal(codexAcct.upstream, 'https://api.miraiapi.com');
    } finally {
      if (prevEnvPath === undefined) delete process.env.AGENT_LB_CONFIG;
      else process.env.AGENT_LB_CONFIG = prevEnvPath;
      if (proxyServer) await new Promise((r) => proxyServer.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fetches and parses MiraiAPI /api/usage/check token quota balance with POST body auth', async () => {
    const acct = {
      name: 'miraiapi-1',
      type: 'apikey',
      provider: 'anthropic',
      preset: 'miraiapi',
      upstream: 'https://api.miraiapi.com',
      credential: 'sk-mirai-live-secret',
    };
    assert.ok(providerFor(acct.upstream, acct.preset));
    assert.equal(hasBackendQuota(acct), true);

    let captured = null;
    const reading = await fetchBackendQuota(acct, {
      fetchImpl: async (url, opts) => {
        captured = { url, opts };
        return new Response(JSON.stringify({
          success: true,
          data: {
            quota_total: 100000000,
            quota_remaining: 99999685,
            requests_24h: 1,
            error_rate_24h: 0,
            success_rate_24h: 1,
            expires_at: 1798320511,
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });
    assert.equal(captured.url, 'https://api.miraiapi.com/api/usage/check');
    assert.equal(captured.opts.method, 'POST');
    assert.equal(captured.opts.headers['Content-Type'], 'application/json');
    assert.equal(captured.opts.headers.Authorization, undefined);
    assert.equal(captured.opts.headers['Content-Length'], String(Buffer.byteLength(captured.opts.body)));
    assert.deepEqual(JSON.parse(captured.opts.body), { api_key: 'sk-mirai-live-secret' });

    assert.equal(reading.label, 'Balance');
    assert.equal(reading.text, '99,999,685 / 100,000,000 tokens · exp 2026-12-26');
    assert.equal(reading.balance, 99999685);
    assert.equal(reading.currency, 'TOKENS');
    assert.ok(reading.utilization > 0 && reading.utilization < 0.001);
    assert.ok(Number.isFinite(reading.at));

    const exhausted = await fetchBackendQuota(acct, {
      fetchImpl: async () => new Response(JSON.stringify({
        success: true,
        data: { quota_total: 100000000, quota_remaining: 0, expires_at: 1798320511 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    assert.equal(exhausted.utilization, 1);
    assert.match(exhausted.text, /0 \/ 100,000,000 tokens · exp 2026-12-26 \(exhausted\)$/);

    const rejected = await fetchBackendQuota(acct, {
      fetchImpl: async () => new Response(JSON.stringify({ success: false, message: 'invalid key' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    assert.deepEqual(rejected, { error: 'unrecognized response' });
  });

  it('exposes MiraiAPI provider option and usage portal link in dashboard template and i18n', () => {
    const html = fs.readFileSync(path.resolve('src/dashboard/template.html'), 'utf8');
    const i18n = fs.readFileSync(path.resolve('src/dashboard/client/01-i18n.js'), 'utf8');
    const client = fs.readFileSync(path.resolve('src/dashboard/client/03-auth-and-actions.js'), 'utf8');
    assert.ok(html.includes('value="miraiapi" id="radioProvMiraiapi"'));
    assert.ok(html.includes('https://miraiapi.com/usage/'));
    assert.ok(html.includes('<option value="miraiapi">'));
    assert.ok(i18n.includes('provMiraiapiOption'));
    assert.ok(i18n.includes('lblApiKeyMiraiapi'));
    assert.ok(i18n.includes('miraiapiResellerLink'));
    assert.ok(i18n.includes('cardApiKeyProviderLabel'));
    assert.ok(client.includes("miraiapi: { provider: 'anthropic', upstream: 'https://api.miraiapi.com'"));
    assert.ok(html.includes('id="modalEditApiKey"'));
    assert.ok(client.includes('function openEditApiKeyModal('));
    assert.ok(client.includes('function doSaveEditApiKey('));
    const accountsUi = fs.readFileSync(path.resolve('src/dashboard/client/02-accounts-ui.js'), 'utf8');
    assert.ok(accountsUi.includes("t('cardApiKeyProviderLabel', { name: upText })"));
    assert.ok(accountsUi.includes('openEditApiKeyModal(a, btnEditApi)'));
  });

  it('edits MWAPI and MiraiAPI accounts (defaultModel, apiKey rotation, mapAllModels, SSRF/duplicate guards) without leaking secrets', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlb-edit-api-'));
    const configPath = path.join(tmpDir, 'agent-lb.json');
    const adminKey = 'tc-admin-test-key-edit';
    const initialConfig = {
      proxy: { port: 0, apiKey: adminKey, trustLoopback: true },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      fallbackPolicy: { mode: 'explicit', rules: [] },
      upstream: 'https://api.anthropic.com',
      accounts: [
        {
          id: 'acct-oauth-1',
          name: 'claude-oauth',
          type: 'oauth',
          provider: 'anthropic',
          accessToken: 'tok-oauth-1',
          refreshToken: 'ref-oauth-1',
          priority: 0,
        },
        {
          id: 'acct-mwapi-1',
          name: 'Pandora Order #37781',
          type: 'apikey',
          provider: 'anthropic',
          preset: 'mwapi',
          apiKey: 'sk-mwapi-initial-secret',
          upstream: 'https://api.mwapi.dev',
          upstreamLabel: 'MWAPI',
          authMode: 'bearer',
          defaultModel: 'claude-sonnet-5',
          modelMap: { '*': 'claude-sonnet-5' },
          quotaUrl: 'https://api.mwapi.dev/usage',
          priority: 1,
        },
        {
          id: 'acct-mirai-1',
          name: 'Spider store',
          type: 'apikey',
          provider: 'anthropic',
          preset: 'miraiapi',
          apiKey: 'sk-mirai-initial-secret',
          upstream: 'https://api.miraiapi.com',
          upstreamLabel: 'MiraiAPI',
          authMode: 'bearer',
          defaultModel: 'deepseek-v4.1-flash-1214',
          modelMap: { '*': 'deepseek-v4.1-flash-1214' },
          quotaUrl: 'https://miraiapi.com/usage/',
          priority: 0,
        },
      ],
    };
    fs.writeFileSync(configPath, JSON.stringify(initialConfig, null, 2));
    const prevEnvPath = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = configPath;

    let proxyServer = null;
    try {
      const config = structuredClone(initialConfig);
      const accountManager = new AccountManager(config.accounts, { saveConfig: () => {} });
      const reload = async () => {
        const disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        await syncAccountsFromDisk(disk, config, accountManager);
      };
      proxyServer = createProxyServer(accountManager, config, { configPath, reload });
      await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
      const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;

      const postEdit = async (payload) => {
        const r = await fetch(`${proxyUrl}/agent-lb/api/accounts/edit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': adminKey },
          body: JSON.stringify(payload),
        });
        const raw = await r.text();
        return { status: r.status, raw, body: JSON.parse(raw) };
      };

      // 1. Change MiraiAPI defaultModel without passing apiKey -> keeps secret key, updates modelMap['*']
      const editedModel = await postEdit({
        account: 'acct-mirai-1',
        name: 'Spider store',
        preset: 'miraiapi',
        provider: 'anthropic',
        defaultModel: 'kimi-k3.1-pro',
        mapAllModels: true,
      });
      assert.equal(editedModel.status, 200, editedModel.raw);
      assert.ok(!editedModel.raw.includes('sk-mirai-initial-secret'), 'edit response must never leak API key');
      assert.equal(editedModel.body.defaultModel, 'kimi-k3.1-pro');

      let disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      let miraiDisk = disk.accounts.find((a) => a.id === 'acct-mirai-1');
      assert.equal(miraiDisk.apiKey, 'sk-mirai-initial-secret');
      assert.equal(miraiDisk.defaultModel, 'kimi-k3.1-pro');
      assert.deepEqual(miraiDisk.modelMap, { '*': 'kimi-k3.1-pro' });

      // 2. Rotate MWAPI apiKey, rename, and disable wildcard modelMap
      const editedMwapi = await postEdit({
        account: 'Pandora Order #37781',
        name: 'Pandora MWAPI Pro',
        apiKey: 'sk-mwapi-rotated-secret-777',
        defaultModel: 'claude-opus-4-6',
        mapAllModels: false,
        priority: 2,
      });
      assert.equal(editedMwapi.status, 200, editedMwapi.raw);
      assert.ok(!editedMwapi.raw.includes('sk-mwapi-rotated-secret-777'));
      disk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const mwapiDisk = disk.accounts.find((a) => a.id === 'acct-mwapi-1');
      assert.equal(mwapiDisk.name, 'Pandora MWAPI Pro');
      assert.equal(mwapiDisk.apiKey, 'sk-mwapi-rotated-secret-777');
      assert.equal(mwapiDisk.defaultModel, 'claude-opus-4-6');
      assert.equal(mwapiDisk.modelMap, undefined);
      assert.equal(mwapiDisk.priority, 2);

      // Verify /status never leaks rotated key and exposes updated modelMap/defaultModel
      const statusRes = await fetch(`${proxyUrl}/agent-lb/status`, {
        headers: { 'x-api-key': adminKey },
      });
      const statusRaw = await statusRes.text();
      assert.ok(!statusRaw.includes('sk-mwapi-rotated-secret-777'));
      assert.ok(!statusRaw.includes('sk-mirai-initial-secret'));
      const statusJson = JSON.parse(statusRaw);
      assert.equal(statusJson.accounts.length, 3);
      assert.equal(statusJson.accounts.filter((a) => a.id === 'acct-mwapi-1').length, 1);
      assert.ok(!statusJson.accounts.some((a) => a.name === 'Pandora Order #37781'));
      assert.equal(statusJson.accounts.find((a) => a.id === 'acct-mirai-1').defaultModel, 'kimi-k3.1-pro');
      assert.deepEqual(statusJson.accounts.find((a) => a.id === 'acct-mirai-1').modelMap, { '*': 'kimi-k3.1-pro' });

      // 3. Rejects duplicate name (409), SSRF private upstream without allowPrivateUpstream (400), and OAuth account edit (400)
      const dup = await postEdit({ account: 'acct-mirai-1', name: 'Pandora MWAPI Pro' });
      assert.equal(dup.status, 409);

      const ssrf = await postEdit({ account: 'acct-mirai-1', upstream: 'http://127.0.0.1:11434', allowPrivateUpstream: false });
      assert.equal(ssrf.status, 400);

      const oauthEdit = await postEdit({ account: 'claude-oauth', defaultModel: 'claude-sonnet-4-6' });
      assert.equal(oauthEdit.status, 400);
    } finally {
      if (prevEnvPath === undefined) delete process.env.AGENT_LB_CONFIG;
      else process.env.AGENT_LB_CONFIG = prevEnvPath;
      if (proxyServer) await new Promise((r) => proxyServer.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('routes MiraiAPI models across Claude Code (/v1/messages), Codex (/backend-api/codex/responses), and Grok (/v1/chat/completions) alongside OAuth accounts', async () => {
    const seenRequests = [];
    const mockMirai = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsedBody = rawBody ? JSON.parse(rawBody) : null;
      seenRequests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: parsedBody,
      });

      if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          data: [
            { id: 'deepseek-v4.1-flash-1214', object: 'model', owned_by: 'openai' },
            { id: 'kimi-k3.1-pro', object: 'model', owned_by: 'openai' },
          ],
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_mirai_1',
          type: 'message',
          role: 'assistant',
          model: parsedBody.model,
          content: [{ type: 'text', text: `reply:${parsedBody.model}` }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 8, output_tokens: 4 },
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/responses') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.end([
          `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_mirai_1', model: parsedBody.model, status: 'in_progress', output: [] } })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: `codex:${parsedBody.model}` })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_mirai_1', model: parsedBody.model, status: 'completed', usage: { input_tokens: 6, output_tokens: 3 } } })}\n\n`,
        ].join(''));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockMirai.listen(0, '127.0.0.1', r));
    const miraiUrl = `http://127.0.0.1:${mockMirai.address().port}`;

    // Separate OAuth upstream that would 400 if a DeepSeek/Kimi model ever leaked to it
    const oauthUpstream = http.createServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'OAuth upstream should not receive MiraiAPI models' } }));
    });
    await new Promise((r) => oauthUpstream.listen(0, '127.0.0.1', r));
    const oauthUrl = `http://127.0.0.1:${oauthUpstream.address().port}`;

    const adminKey = 'tc-admin-multi-client';
    const config = {
      proxy: { port: 0, apiKey: adminKey, trustLoopback: true },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      fallbackPolicy: { mode: 'explicit', rules: [] },
      upstream: oauthUrl,
      accounts: [
        {
          id: 'claude-seat-1',
          name: 'claude-max-seat',
          type: 'oauth',
          provider: 'anthropic',
          accessToken: 'tok-claude-seat',
          expiresAt: Date.now() + 3600_000,
          priority: 0,
        },
        {
          id: 'codex-seat-1',
          name: 'codex-plus-seat',
          type: 'oauth',
          provider: 'codex',
          accessToken: 'tok-codex-seat',
          upstream: oauthUrl,
          allowPrivateUpstream: true,
          expiresAt: Date.now() + 3600_000,
          priority: 0,
        },
        {
          id: 'spider-mirai-1',
          name: 'Spider store',
          type: 'apikey',
          provider: 'anthropic',
          preset: 'miraiapi',
          apiKey: 'sk-mirai-spider',
          upstream: miraiUrl,
          allowPrivateUpstream: true,
          authMode: 'bearer',
          defaultModel: 'deepseek-v4.1-flash-1214',
          modelMap: { '*': 'deepseek-v4.1-flash-1214' },
          priority: 1,
        },
      ],
    };

    let proxyServer = null;
    try {
      const accountManager = new AccountManager(config.accounts, { saveConfig: () => {} });
      const providerModels = new ProviderModelCatalog({
        accounts: () => accountManager.accounts,
        config,
        fetch: (url, opts) => fetch(url, opts),
      });
      proxyServer = createProxyServer(accountManager, config, { providerModels });
      await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
      const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;

      // 1. Claude Code (/v1/messages) with secondary catalog model kimi-k3.1-pro -> auto-discovers catalog, skips Claude OAuth, and preserves kimi-k3.1-pro despite wildcard modelMap
      const claudeRes = await fetch(`${proxyUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': adminKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'kimi-k3.1-pro',
          max_tokens: 32,
          messages: [{ role: 'user', content: 'hi from claude code' }],
        }),
      });
      assert.equal(claudeRes.status, 200);
      const claudeJson = await claudeRes.json();
      assert.equal(claudeJson.model, 'kimi-k3.1-pro');
      assert.equal(claudeJson.content[0].text, 'reply:kimi-k3.1-pro');

      // 2. Codex CLI (/backend-api/codex/responses) with deepseek-v4.1-flash-1214 -> skips Codex OAuth, forwards natively to /v1/responses SSE
      const codexRes = await fetch(`${proxyUrl}/backend-api/codex/responses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminKey}`,
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash-1214',
          input: 'hi from codex',
          stream: true,
        }),
      });
      assert.equal(codexRes.status, 200);
      const codexSse = await codexRes.text();
      assert.match(codexSse, /codex:deepseek-v4\.1-flash-1214/);
      assert.ok(seenRequests.some((r) => r.url === '/v1/responses' && r.body?.model === 'deepseek-v4.1-flash-1214'));

      // 3. Grok CLI (/v1/chat/completions) with deepseek-v4.1-flash-1214 -> skips Codex OAuth, translates via /v1/messages preserving deepseek-v4.1-flash-1214
      const grokCliRes = await fetch(`${proxyUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminKey}`,
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash-1214',
          messages: [{ role: 'user', content: 'hi from grok cli' }],
        }),
      });
      assert.equal(grokCliRes.status, 200);
      const grokCliJson = await grokCliRes.json();
      assert.equal(grokCliJson.choices[0].message.content, 'reply:deepseek-v4.1-flash-1214');
    } finally {
      if (proxyServer) await new Promise((r) => proxyServer.close(r));
      await new Promise((r) => mockMirai.close(r));
      await new Promise((r) => oauthUpstream.close(r));
    }
  });
});
