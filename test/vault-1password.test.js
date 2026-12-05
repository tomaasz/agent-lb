import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { saveConfig, atomicConfigUpdate } from '../src/config.js';
import { buildRedactedBackup } from '../src/backup-export.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { renderDashboardHtml } from '../src/dashboard.js';
import {
  classifyVaultItem,
  mergeVaultConfigSecrets,
  redactVaultConfig,
  validateConnectUrl,
  validateVaultConfig,
} from '../src/vault-provider.js';
import {
  buildOpChildEnv,
  createConnectLookup,
  createOnePasswordAdapter,
  probeOpCliAvailable,
} from '../src/vault-1password.js';
import {
  buildImportedAccountFromVaultItem,
  discoverVaultCandidates,
  evaluateVaultRecommendation,
  matchCandidateInPool,
  probeVaultCandidate,
} from '../src/vault-discovery.js';

function httpRequest(server, path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path,
        method,
        headers: body ? { 'content-type': 'application/json', ...headers } : headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-json */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

function extractSessionCookie(res) {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const match = list.find((c) => c.startsWith('agentlb_session='));
  return match ? match.split(';')[0] : null;
}

describe('VaultProvider validation, redaction, and item classification', () => {
  it('validates CLI and Connect configs fail-closed and blocks SSRF/metadata Connect URLs', async () => {
    assert.doesNotThrow(() => validateVaultConfig({
      enabled: true,
      provider: '1password',
      mode: 'cli',
      vaults: ['AgentLB-Pool'],
      tag: 'agent-lb',
      opBinary: 'op',
      serviceAccountToken: 'ops_test_token_12345678901234567890',
    }));

    assert.doesNotThrow(() => validateVaultConfig({
      enabled: true,
      provider: '1password',
      mode: 'connect',
      connectUrl: 'https://connect.example.com:8443/',
      connectToken: 'eyJhbGciOiJIUzI1NiJ9.connect-token',
    }));

    assert.throws(() => validateVaultConfig({ provider: 'bitwarden' }), /vault\.provider must be one of/);
    assert.throws(() => validateVaultConfig({ provider: '1password', mode: 'ssh' }), /cli.*connect/);
    assert.throws(() => validateVaultConfig({ provider: '1password', opBinary: 'op; rm -rf /' }), /opBinary/);

    // SSRF & metadata guards (including IPv6-mapped IPv4, AWS IPv6 IMDSv2, trailing dot, 0.0.0.0/8, public HTTP)
    assert.throws(() => validateConnectUrl('http://169.254.169.254/latest/meta-data', { allowPrivateConnect: true }), /forbidden/i);
    assert.throws(() => validateConnectUrl('http://[::ffff:169.254.169.254]', { allowPrivateConnect: true }), /forbidden/i);
    assert.throws(() => validateConnectUrl('http://[fd00:ec2::254]', { allowPrivateConnect: true }), /forbidden/i);
    assert.throws(() => validateConnectUrl('http://0.1.2.3:8080', { allowPrivateConnect: true }), /forbidden/i);
    assert.throws(() => validateConnectUrl('http://metadata.google.internal.', { allowPrivateConnect: true }), /forbidden/i);
    assert.throws(() => validateConnectUrl('https://10.0.0.5:8080', { allowPrivateConnect: false }), /forbidden/i);
    assert.throws(() => validateConnectUrl('http://93.184.216.34:8080', { allowPrivateConnect: true }), /plaintext http/i);
    assert.throws(() => validateConnectUrl('https://user:pass@connect.example.com'), /credentials/i);
    assert.throws(() => validateConnectUrl('http://connect.internal:8080', { allowPrivateConnect: false }), /forbidden|HTTPS/i);
    assert.equal(validateConnectUrl('http://127.0.0.1:8080/', { allowPrivateConnect: true }), 'http://127.0.0.1:8080');
    assert.equal(validateConnectUrl('https://10.0.0.5:8443/', { allowPrivateConnect: true }), 'https://10.0.0.5:8443');

    // DNS rebinding & lookup pinning guard
    const lookupCheck = (addr, { allowPrivateConnect, protocol }) => new Promise((resolve, reject) => {
      const fn = createConnectLookup({
        allowPrivateConnect,
        protocol,
        lookup: (_h, _o, cb) => cb(null, [{ address: addr, family: addr.includes(':') ? 6 : 4 }]),
      });
      fn('connect.example.com', {}, (err, resolved) => (err ? reject(err) : resolve(resolved)));
    });
    await assert.rejects(() => lookupCheck('169.254.169.254', { allowPrivateConnect: true, protocol: 'https:' }), /forbidden/i);
    await assert.rejects(() => lookupCheck('::ffff:169.254.169.254', { allowPrivateConnect: true, protocol: 'https:' }), /forbidden/i);
    await assert.rejects(() => lookupCheck('fd00:ec2::254', { allowPrivateConnect: true, protocol: 'https:' }), /forbidden/i);
    await assert.rejects(() => lookupCheck('10.0.0.12', { allowPrivateConnect: false, protocol: 'https:' }), /private/i);
    await assert.rejects(() => lookupCheck('93.184.216.34', { allowPrivateConnect: true, protocol: 'http:' }), /plaintext http/i);
    assert.equal(await lookupCheck('10.0.0.12', { allowPrivateConnect: true, protocol: 'http:' }), '10.0.0.12');
    assert.equal(await lookupCheck('93.184.216.34', { allowPrivateConnect: false, protocol: 'https:' }), '93.184.216.34');
  });

  it('preserves saved secrets on partial updates and redacts all tokens cleanly', () => {
    const existing = {
      enabled: true,
      provider: '1password',
      mode: 'cli',
      vaults: ['AgentLB-Pool'],
      serviceAccountToken: 'ops_secret_service_token_999999999999',
      connectToken: 'eyJ-secret-connect-token-888888',
    };

    const merged = mergeVaultConfigSecrets({ vaults: ['AgentLB-Pool', 'AI-Backup'] }, existing);
    assert.equal(merged.serviceAccountToken, existing.serviceAccountToken);
    assert.equal(merged.connectToken, existing.connectToken);
    assert.deepEqual(merged.vaults, ['AgentLB-Pool', 'AI-Backup']);

    const cleared = mergeVaultConfigSecrets({ clearServiceAccountToken: true, clearConnectToken: true }, existing);
    assert.equal(cleared.serviceAccountToken, null);
    assert.equal(cleared.connectToken, null);

    const redacted = redactVaultConfig(existing, { env: {} });
    assert.equal(redacted.hasServiceAccountToken, true);
    assert.equal(redacted.serviceAccountTokenSource, 'config');
    assert.equal(redacted.hasConnectToken, true);
    assert.equal(redacted.connectTokenSource, 'config');
    assert.ok(!JSON.stringify(redacted).includes('ops_secret'));
    assert.ok(!JSON.stringify(redacted).includes('eyJ-secret'));

    const envRedacted = redactVaultConfig({ provider: '1password', mode: 'cli' }, {
      env: { OP_SERVICE_ACCOUNT_TOKEN: 'ops_from_env_12345678901234567890' },
    });
    assert.equal(envRedacted.hasServiceAccountToken, true);
    assert.equal(envRedacted.serviceAccountTokenSource, 'env');
    assert.ok(!JSON.stringify(envRedacted).includes('ops_from_env'));
  });

  it('classifies Anthropic API key, Anthropic OAuth, OpenAI/Codex API & OAuth, Google/AGY, and login-only entries without leaking secrets in summary', () => {
    const claudeApiSecret = 'sk-ant-api03-TESTCLAUDEKEY1234567890abcdef';
    const claudeApi = classifyVaultItem({
      id: 'item-claude-api',
      vaultId: 'v-1',
      vaultName: 'AgentLB-Pool',
      title: 'Claude Prod Key',
      urls: ['https://console.anthropic.com'],
      fields: [{ label: 'api_key', type: 'CONCEALED', value: claudeApiSecret }],
    });
    assert.equal(claudeApi.summary.provider, 'anthropic');
    assert.equal(claudeApi.summary.credentialKind, 'api_key');
    assert.ok(claudeApi.summary.maskedSecret);
    assert.ok(!JSON.stringify(claudeApi.summary).includes(claudeApiSecret));

    const claudeOAuth = classifyVaultItem({
      id: 'item-claude-oauth',
      vaultId: 'v-1',
      vaultName: 'AgentLB-Pool',
      title: 'Claude Max Team',
      fields: [
        { label: 'email', value: 'claude-team@example.com' },
        { label: 'access_token', value: 'sk-ant-oat01-TESTCLAUDEOAUTH1234567890' },
        { label: 'refresh_token', value: 'sk-ant-ort01-TESTCLAUDEREFRESH123456' },
      ],
    });
    assert.equal(claudeOAuth.summary.provider, 'anthropic');
    assert.equal(claudeOAuth.summary.credentialKind, 'oauth_token');
    assert.equal(claudeOAuth.summary.email, 'claude-team@example.com');
    assert.equal(claudeOAuth.summary.hasRefreshToken, true);
    assert.ok(!JSON.stringify(claudeOAuth.summary).includes('sk-ant-oat01'));

    const openaiApi = classifyVaultItem({
      id: 'item-openai-api',
      vaultId: 'v-1',
      vaultName: 'AgentLB-Pool',
      title: 'OpenAI Codex API',
      urls: ['https://platform.openai.com'],
      fields: [{ label: 'credential', value: 'sk-proj-TESTOPENAIKEY1234567890abcdef' }],
    });
    assert.equal(openaiApi.summary.provider, 'codex');
    assert.equal(openaiApi.summary.credentialKind, 'api_key');

    const googleLogin = classifyVaultItem({
      id: 'item-google-login',
      vaultId: 'v-1',
      vaultName: 'AgentLB-Pool',
      title: 'Google Antigravity Account',
      urls: ['https://accounts.google.com'],
      fields: [
        { purpose: 'USERNAME', value: 'dev-pool@gmail.com' },
        { purpose: 'PASSWORD', value: 'SuperSecretGooglePassword!99' },
      ],
    });
    assert.equal(googleLogin.summary.provider, 'agy');
    assert.equal(googleLogin.summary.credentialKind, 'login_only');
    assert.equal(googleLogin.summary.maskedSecret, null);
    assert.ok(!JSON.stringify(googleLogin.summary).includes('SuperSecretGooglePassword'));

    // Dedicated per-provider vaults infer provider from vaultName when title/URL are generic
    const codexByVault = classifyVaultItem({
      id: 'item-codex-vault',
      vaultId: 'v-codex',
      vaultName: 'Codex-Accounts',
      title: 'dev-02@example.com',
      fields: [{ purpose: 'USERNAME', value: 'dev-02@example.com' }, { purpose: 'PASSWORD', value: 'pw123' }],
    });
    assert.equal(codexByVault.summary.provider, 'codex');
    assert.equal(codexByVault.summary.credentialKind, 'login_only');

    const googleByVault = classifyVaultItem({
      id: 'item-google-vault',
      vaultId: 'v-google',
      vaultName: 'Google-Pool',
      title: 'pool-03@example.com',
      fields: [{ purpose: 'USERNAME', value: 'pool-03@example.com' }, { purpose: 'PASSWORD', value: 'pw456' }],
    });
    assert.equal(googleByVault.summary.provider, 'agy');
    assert.equal(googleByVault.summary.credentialKind, 'login_only');
  });
});

describe('1Password CLI and Connect adapters', () => {
  it('builds a minimal child env and never leaks OP_SERVICE_ACCOUNT_TOKEN into argv or stderr', async () => {
    const childEnv = buildOpChildEnv('ops_secret_token_abcdefgh12345678', {
      PATH: '/usr/bin',
      HOME: '/home/tester',
      AGENT_LB_CONFIG_KEY: 'deadbeef',
      ANTHROPIC_API_KEY: 'sk-ant-api03-should-never-leak',
    });
    assert.equal(childEnv.OP_SERVICE_ACCOUNT_TOKEN, 'ops_secret_token_abcdefgh12345678');
    assert.equal(childEnv.AGENT_LB_CONFIG_KEY, undefined);
    assert.equal(childEnv.ANTHROPIC_API_KEY, undefined);

    const calls = [];
    const adapter = createOnePasswordAdapter({
      provider: '1password',
      mode: 'cli',
      serviceAccountToken: 'ops_secret_token_abcdefgh12345678',
      vaults: ['AgentLB-Pool'],
      tag: 'agent-lb',
    }, {
      execFileFn: async (bin, args, opts) => {
        calls.push({ bin, args, env: opts.env });
        assert.ok(!args.join(' ').includes('ops_secret_token'), 'token must never be passed in argv');
        if (args[0] === 'vault' && args[1] === 'list') {
          return { stdout: JSON.stringify([{ id: 'v-pool', name: 'AgentLB-Pool' }, { id: 'v-other', name: 'Personal' }]) };
        }
        if (args[0] === 'item' && args[1] === 'list') {
          return { stdout: JSON.stringify([{ id: 'it-1', title: 'Claude Key' }]) };
        }
        if (args[0] === 'item' && args[1] === 'get') {
          return {
            stdout: JSON.stringify({
              id: 'it-1',
              title: 'Claude Key',
              vault: { id: 'v-pool', name: 'AgentLB-Pool' },
              fields: [{ label: 'api_key', value: 'sk-ant-api03-MOCKCLIKEY1234567890' }],
            }),
          };
        }
        throw new Error('unexpected op call');
      },
    });

    const result = await adapter.listDetailedItems();
    assert.equal(result.vaults.length, 1);
    assert.equal(result.vaults[0].name, 'AgentLB-Pool');
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].id, 'it-1');
    assert.equal(calls.length, 3);

    // Rejects leading-dash flag injection
    await assert.rejects(() => adapter.getItem('--evil-flag', 'v-pool'), /Invalid itemId/);

    // Scrubs accidental token echo from CLI stderr
    const failingAdapter = createOnePasswordAdapter({
      provider: '1password',
      mode: 'cli',
      serviceAccountToken: 'ops_secret_token_abcdefgh12345678',
    }, {
      execFileFn: async () => {
        const err = new Error('boom');
        err.stderr = 'auth failed for token ops_secret_token_abcdefgh12345678';
        throw err;
      },
    });
    await assert.rejects(
      () => failingAdapter.listVaults(),
      (err) => !String(err.message).includes('ops_secret_token') && String(err.message).includes('[REDACTED]'),
    );

    const cliCheck = await probeOpCliAvailable('op', {
      execFileFn: async () => ({ stdout: '2.30.0\n' }),
    });
    assert.deepEqual(cliCheck, { available: true, version: '2.30.0' });
  });

  it('reads vaults and tag-filtered items via 1Password Connect REST API with redirect: error', async () => {
    const requests = [];
    const adapter = createOnePasswordAdapter({
      provider: '1password',
      mode: 'connect',
      connectUrl: 'http://127.0.0.1:8080',
      connectToken: 'connect-bearer-xyz',
      allowPrivateConnect: true,
      vaults: ['AgentLB-Pool'],
      tag: 'agent-lb',
    }, {
      fetchFn: async (url, init) => {
        requests.push({ url, init });
        assert.equal(init.redirect, 'error');
        assert.equal(init.headers.Authorization, 'Bearer connect-bearer-xyz');
        if (url.endsWith('/v1/vaults')) {
          return new Response(JSON.stringify([{ id: 'v1', name: 'AgentLB-Pool' }]), { status: 200 });
        }
        if (url.endsWith('/v1/vaults/v1/items')) {
          return new Response(JSON.stringify([
            { id: 'i1', title: 'Tagged', tags: ['agent-lb'] },
            { id: 'i2', title: 'Untagged', tags: ['other'] },
          ]), { status: 200 });
        }
        if (url.endsWith('/v1/vaults/v1/items/i1')) {
          return new Response(JSON.stringify({
            id: 'i1',
            title: 'Tagged OpenAI',
            tags: ['agent-lb'],
            vault: { id: 'v1', name: 'AgentLB-Pool' },
            fields: [{ label: 'api_key', value: 'sk-proj-CONNECTKEY1234567890abcdef' }],
          }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const out = await adapter.listDetailedItems();
    assert.equal(out.items.length, 1);
    assert.equal(out.items[0].id, 'i1');
    assert.equal(requests.length, 3);

    // Path traversal rejection in Connect getItem
    await assert.rejects(() => adapter.getItem('..', 'v1'), /Invalid itemId/);
    await assert.rejects(() => adapter.getItem('i1', '../other'), /Invalid vaultId/);
  });
});

describe('Vault discovery probing, pool matching, and recommendation ranking', () => {
  it('live-probes API keys safely, never sends HTTP for login_only items, and ranks recommendations properly', async () => {
    let fetchCalls = 0;
    const mockFetch = async (url, init) => {
      fetchCalls += 1;
      if (url.includes('anthropic.com')) {
        if (init.headers['x-api-key']?.includes('VALID')) {
          return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4' }] }), {
            status: 200,
            headers: { 'anthropic-ratelimit-requests-remaining': '95', 'anthropic-ratelimit-requests-limit': '100' },
          });
        }
        if (init.headers['x-api-key']?.includes('LIMIT')) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '120' } });
        }
        return new Response('unauthorized', { status: 401 });
      }
      if (url.includes('openai.com')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-5' }] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const loginOnly = classifyVaultItem({
      id: 'l1',
      title: 'ChatGPT Plus Account',
      urls: ['https://chatgpt.com'],
      fields: [{ purpose: 'USERNAME', value: 'plus@example.com' }, { purpose: 'PASSWORD', value: 'secret123' }],
    });
    const loginProbe = await probeVaultCandidate(loginOnly, { fetchFn: mockFetch });
    assert.equal(loginProbe.tested, false);
    assert.equal(loginProbe.reason, 'login_only_requires_oauth');
    assert.equal(fetchCalls, 0);

    const validClaude = classifyVaultItem({
      id: 'c1',
      title: 'Claude Valid',
      fields: [{ label: 'api_key', value: 'sk-ant-api03-VALIDCLAUDEKEY1234567890' }],
    });
    const probeOk = await probeVaultCandidate(validClaude, { fetchFn: mockFetch });
    assert.equal(probeOk.tested, true);
    assert.equal(probeOk.ok, true);
    assert.equal(probeOk.status, 200);

    const poolMatchNone = matchCandidateInPool(validClaude, [], []);
    const rec = evaluateVaultRecommendation({ summary: validClaude.summary, poolMatch: poolMatchNone, probeResult: probeOk });
    assert.equal(rec.recommendation, 'recommended');
    assert.ok(rec.score >= 90);

    // Full discovery report ranking
    const report = await discoverVaultCandidates({
      vaultConfig: { provider: '1password', mode: 'cli', serviceAccountToken: 'ops_mock_token_1234567890123456' },
      poolAccounts: [
        { id: 'acc-existing', name: 'claude-broken', provider: 'anthropic', type: 'apikey', apiKey: 'sk-ant-api03-OLDKEY', email: 'team@example.com', deadRefreshToken: true },
      ],
      probe: true,
      hooks: {
        execFileFn: async (_bin, args) => {
          if (args[0] === 'vault') return { stdout: JSON.stringify([{ id: 'v1', name: 'AgentLB-Pool' }]) };
          if (args[1] === 'list') {
            return {
              stdout: JSON.stringify([
                { id: 'i-invalid' },
                { id: 'i-login' },
                { id: 'i-new-ok' },
                { id: 'i-update' },
                { id: 'i-limit' },
              ]),
            };
          }
          const id = args[2];
          const map = {
            'i-invalid': { id: 'i-invalid', title: 'Bad Key', fields: [{ label: 'api_key', value: 'sk-ant-api03-BADKEY123456789012345' }] },
            'i-login': { id: 'i-login', title: 'Google Pool', urls: ['https://accounts.google.com'], fields: [{ purpose: 'USERNAME', value: 'g@gmail.com' }, { purpose: 'PASSWORD', value: 'pw123456' }] },
            'i-new-ok': { id: 'i-new-ok', title: 'Fresh Claude', fields: [{ label: 'api_key', value: 'sk-ant-api03-VALIDFRESH123456789012' }] },
            'i-update': { id: 'i-update', title: 'Refreshed Team', fields: [{ label: 'email', value: 'team@example.com' }, { label: 'api_key', value: 'sk-ant-api03-VALIDTEAM1234567890123' }] },
            'i-limit': { id: 'i-limit', title: 'Limited Claude', fields: [{ label: 'api_key', value: 'sk-ant-api03-LIMITCLAUDE12345678901' }] },
          };
          return { stdout: JSON.stringify(map[id]) };
        },
        fetchFn: mockFetch,
      },
    });

    assert.equal(report.counts.total, 5);
    assert.equal(report.candidates[0].recommendation, 'update_recommended');
    assert.equal(report.candidates[1].recommendation, 'recommended');
    assert.equal(report.candidates[2].recommendation, 'needs_oauth');
    assert.equal(report.candidates[3].recommendation, 'quota_limited');
    assert.equal(report.candidates[4].recommendation, 'invalid');
    assert.ok(!JSON.stringify(report).includes('sk-ant-api03-'));
    assert.ok(!JSON.stringify(report).includes('pw123456'));

    // Direct import rejects login_only and refresh-token-only OAuth items
    assert.throws(() => buildImportedAccountFromVaultItem({
      id: 'i-login',
      title: 'Google Pool',
      urls: ['https://accounts.google.com'],
      fields: [{ purpose: 'USERNAME', value: 'g@gmail.com' }, { purpose: 'PASSWORD', value: 'pw123456' }],
    }), /guided Google OAuth/i);
    assert.throws(() => buildImportedAccountFromVaultItem({
      id: 'i-refresh-only',
      title: 'Claude Refresh Only',
      fields: [{ label: 'refresh_token', value: 'sk-ant-ort01-ONLYREFRESH1234567890' }],
    }), /access token/i);

    // Live AccountManager.accounts shape (`credential`, `_deadRefreshToken`) matches properly
    const liveMatch = matchCandidateInPool(validClaude, [{
      id: 'am-1',
      name: 'claude-live',
      provider: 'anthropic',
      credential: 'sk-ant-api03-VALIDCLAUDEKEY1234567890',
      _deadRefreshToken: true,
    }], []);
    assert.equal(liveMatch.inPool, true);
    assert.equal(liveMatch.matchReason, 'secret_fingerprint');
    assert.equal(liveMatch.needsAttention, true);
  });
});

describe('HTTP /api/vault/* control plane, RBAC, CSRF, backup redaction, and Dashboard DOM', () => {
  it('enforces admin RBAC, CSRF, no-store, discovery, 1-click import/update, and zero-leak backup redaction', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentlb-vault-'));
    const cfgPath = join(dir, 'agent-lb.json');
    const prevCfg = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = cfgPath;

    const adminKey = 'tc-vault-admin-secret-99999';
    const clientKey = 'tc-vault-client-secret-11111';
    const config = {
      proxy: {
        apiKey: adminKey,
        upstream: 'http://127.0.0.1:1',
        webAuth: { username: 'admin', users: [] },
        clientKeys: [{ name: 'dev-box', key: clientKey }],
      },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      accounts: [],
    };
    await saveConfig(config);

    let discoverGateResolve = null;
    let holdNextDiscover = false;

    const vaultHooks = {
      execFileFn: async (_bin, args) => {
        if (args[0] === '--version') return { stdout: '2.30.0\n' };
        if (holdNextDiscover && args[0] === 'vault') {
          holdNextDiscover = false;
          await new Promise((r) => { discoverGateResolve = r; });
        }
        if (args[0] === 'vault') return { stdout: JSON.stringify([{ id: 'v-tech', name: 'AgentLB-Pool' }]) };
        if (args[1] === 'list') return { stdout: JSON.stringify([{ id: 'it-claude-1' }, { id: 'it-login-1' }]) };
        if (args[2] === 'it-claude-1') {
          return {
            stdout: JSON.stringify({
              id: 'it-claude-1',
              title: 'Claude API Vault',
              vault: { id: 'v-tech', name: 'AgentLB-Pool' },
              fields: [
                { label: 'email', value: 'claude-vault@example.com' },
                { label: 'api_key', value: 'sk-ant-api03-VAULTIMPORTED1234567890' },
              ],
            }),
          };
        }
        return {
          stdout: JSON.stringify({
            id: 'it-login-1',
            title: 'Google Login Only',
            vault: { id: 'v-tech', name: 'AgentLB-Pool' },
            urls: ['https://accounts.google.com'],
            fields: [
              { purpose: 'USERNAME', value: 'google-vault@gmail.com' },
              { purpose: 'PASSWORD', value: 'TopSecretPass!42' },
            ],
          }),
        };
      },
      fetchFn: async () => new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4' }] }), { status: 200 }),
    };

    const am = new AccountManager(config.accounts);
    const server = createProxyServer(am, config, { atomicConfigUpdate, vault: vaultHooks });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      // Create operator & viewer sessions
      await httpRequest(server, '/agent-lb/api/users', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'vault-op', password: 'StrongOperatorPass123!', role: 'operator' },
      });
      await httpRequest(server, '/agent-lb/api/users', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'vault-view', password: 'StrongViewerPass1234!', role: 'viewer' },
      });

      const opLogin = await httpRequest(server, '/agent-lb/api/auth/login', {
        method: 'POST',
        body: { username: 'vault-op', password: 'StrongOperatorPass123!' },
      });
      const opCookie = extractSessionCookie(opLogin);
      const viewLogin = await httpRequest(server, '/agent-lb/api/auth/login', {
        method: 'POST',
        body: { username: 'vault-view', password: 'StrongViewerPass1234!' },
      });
      const viewCookie = extractSessionCookie(viewLogin);

      // RBAC: operator, viewer, and client key are all 403
      for (const headers of [{ cookie: opCookie }, { cookie: viewCookie }, { 'x-api-key': clientKey }]) {
        const denyGet = await httpRequest(server, '/agent-lb/api/vault/config', { headers });
        assert.equal(denyGet.status, 403);
        const denyPost = await httpRequest(server, '/agent-lb/api/vault/discover', { method: 'POST', headers, body: {} });
        assert.equal(denyPost.status, 403);
      }

      // CSRF: cross-site denied even with admin key
      const csrfDeny = await httpRequest(server, '/agent-lb/api/vault/config', {
        method: 'POST',
        headers: { 'x-api-key': adminKey, 'sec-fetch-site': 'cross-site' },
        body: { enabled: true, provider: '1password', mode: 'cli' },
      });
      assert.equal(csrfDeny.status, 403);

      // Admin saves 1Password CLI config
      const secretSaToken = 'ops_super_secret_service_account_1234567890';
      const saveRes = await httpRequest(server, '/agent-lb/api/vault/config', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: {
          enabled: true,
          provider: '1password',
          mode: 'cli',
          vaults: ['AgentLB-Pool'],
          serviceAccountToken: secretSaToken,
        },
      });
      assert.equal(saveRes.status, 200);
      assert.equal(saveRes.headers['cache-control'], 'no-store');
      assert.equal(saveRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(saveRes.json.config.hasServiceAccountToken, true);
      assert.equal(saveRes.json.cli.available, true);
      assert.ok(!saveRes.text.includes(secretSaToken));

      // Test connection succeeds and lists accessible vaults
      const testConn = await httpRequest(server, '/agent-lb/api/vault/test-connection', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: {},
      });
      assert.equal(testConn.status, 200);
      assert.equal(testConn.json.vaults[0].name, 'AgentLB-Pool');

      // Test connection blocks metadata URL with 400
      const badConn = await httpRequest(server, '/agent-lb/api/vault/test-connection', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { mode: 'connect', connectUrl: 'http://169.254.169.254', connectToken: 'tok', allowPrivateConnect: true },
      });
      assert.equal(badConn.status, 400);

      // Single-flight 409 check on concurrent /api/vault/discover
      holdNextDiscover = true;
      const p1 = httpRequest(server, '/agent-lb/api/vault/discover', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { probe: true },
      });
      // Wait briefly until first request enters the held mock
      for (let i = 0; i < 40 && !discoverGateResolve; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const p2 = await httpRequest(server, '/agent-lb/api/vault/discover', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { probe: false },
      });
      assert.equal(p2.status, 409);
      discoverGateResolve();
      const discoverRes = await p1;
      assert.equal(discoverRes.status, 200);
      assert.equal(discoverRes.json.counts.total, 2);
      assert.equal(discoverRes.json.counts.recommended, 1);
      assert.equal(discoverRes.json.counts.needs_oauth, 1);
      assert.ok(!discoverRes.text.includes('VAULTIMPORTED1234567890'));
      assert.ok(!discoverRes.text.includes('TopSecretPass!42'));

      // 1-click import of API key item succeeds (created -> then updated on re-import)
      const imp1 = await httpRequest(server, '/agent-lb/api/vault/import', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { itemId: 'it-claude-1', vaultId: 'v-tech' },
      });
      assert.equal(imp1.status, 200);
      assert.equal(imp1.json.action, 'created');
      assert.equal(imp1.json.account.provider, 'anthropic');
      assert.equal(imp1.json.account.type, 'apikey');

      const imp2 = await httpRequest(server, '/agent-lb/api/vault/import', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { itemId: 'it-claude-1', vaultId: 'v-tech' },
      });
      assert.equal(imp2.status, 200);
      assert.equal(imp2.json.action, 'updated');

      // Invalid vaults/tag payload returns 400 (not 502)
      const badDiscover = await httpRequest(server, '/agent-lb/api/vault/discover', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { vaults: [123] },
      });
      assert.equal(badDiscover.status, 400);

      // Direct import of login-only entry is rejected (must use guided OAuth)
      const impLogin = await httpRequest(server, '/agent-lb/api/vault/import', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { itemId: 'it-login-1', vaultId: 'v-tech' },
      });
      assert.equal(impLogin.status, 400);

      // Audit trail recorded vault operations
      const auditRes = await httpRequest(server, '/agent-lb/api/users/audit', {
        headers: { 'x-api-key': adminKey },
      });
      assert.equal(auditRes.status, 200);
      const auditActions = (auditRes.json.auditLog || []).map((e) => e.action);
      assert.ok(auditActions.includes('vault.config.update'));
      assert.ok(auditActions.includes('vault.discover'));
      assert.ok(auditActions.includes('vault.import.created'));
      assert.ok(auditActions.includes('vault.import.updated'));

      // Redacted backup never leaks vault tokens
      const backup = buildRedactedBackup({ config });
      const backupJson = JSON.stringify(backup);
      assert.ok(!backupJson.includes(secretSaToken));
      assert.equal(backup.config.vault.provider, '1password');
      assert.equal(backup.config.vault.hasServiceAccountToken, true);
      assert.equal(backup.config.vault.serviceAccountToken, undefined);

      // Dashboard HTML includes #vaultIntegrationCard and preserves strictly 7 main tabs
      const html = renderDashboardHtml();
      assert.ok(html.includes('id="vaultIntegrationCard"'));
      assert.ok(html.includes('.is-operator-mode #vaultIntegrationCard'));
      const tabCount = (html.match(/class="main-nav-tab\b/g) || []).length;
      assert.equal(tabCount, 7);
    } finally {
      server.close();
      if (prevCfg === undefined) delete process.env.AGENT_LB_CONFIG;
      else process.env.AGENT_LB_CONFIG = prevCfg;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
