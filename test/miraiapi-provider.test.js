import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PROVIDER_PRESETS,
  applyAuthHeaders,
  resolveHealthCheckModel,
  upstreamFor,
} from '../src/provider.js';
import { AccountManager } from '../src/account-manager.js';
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
    const accountsUi = fs.readFileSync(path.resolve('src/dashboard/client/02-accounts-ui.js'), 'utf8');
    assert.ok(accountsUi.includes("t('cardApiKeyProviderLabel', { name: upText })"));
  });
});
