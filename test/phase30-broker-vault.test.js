import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  validateBrokerBridgeConfig,
  mergeBrokerBridgeSecrets,
  redactBrokerBridgeConfig,
  guardedBrokerRequest,
  listBrokerCandidates,
  refreshGoogleOAuthInMemory,
  importBrokerAgyAccount,
  buildSecretFreeCandidateSummary,
  formatCandidateSummaryCsv,
} from '../src/broker-bridge.js';
import { matchCandidateInPool } from '../src/vault-discovery.js';
import { buildRedactedBackup } from '../src/backup-export.js';
import { AgyAccountStore } from '../src/agy-accounts.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makeAgyToken(email, sub = email) {
  return {
    token: {
      access_token: `ya29.fresh-${sub}`,
      token_type: 'Bearer',
      refresh_token: `1//refresh-${sub}`,
      expiry: '2028-12-31T12:00:00Z',
    },
    auth_method: 'consumer',
    id_token: `h.${b64url({ email, sub })}.s`,
  };
}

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

describe('Phase 30 — VAULT-30-01: Broker Bridge config validation, SSRF guards & candidate normalization', () => {
  it('validates brokerBridge config fail-closed and blocks SSRF / metadata / unknown keys / plaintext public HTTP', () => {
    // Cloud metadata always forbidden even when allowPrivate: true
    assert.throws(() => validateBrokerBridgeConfig({
      enabled: true,
      baseUrl: 'http://169.254.169.254/latest/meta-data',
      allowPrivate: true,
    }), /forbidden/i);
    assert.throws(() => validateBrokerBridgeConfig({
      enabled: true,
      baseUrl: 'http://metadata.google.internal/computeMetadata/v1/',
      allowPrivate: true,
    }), /forbidden/i);

    // Loopback / private blocked unless allowPrivate: true
    assert.throws(() => validateBrokerBridgeConfig({
      enabled: true,
      baseUrl: 'http://127.0.0.1:8787',
      allowPrivate: false,
    }), /forbidden/i);

    const privOk = validateBrokerBridgeConfig({
      enabled: true,
      baseUrl: 'http://127.0.0.1:8787/',
      allowPrivate: true,
      apiToken: 'brk-secret-token-123456',
    });
    assert.equal(privOk.baseUrl, 'http://127.0.0.1:8787');
    assert.equal(privOk.allowBanWriteback, false);

    // Plaintext HTTP to public IP refused even with allowPrivate: true
    assert.throws(() => validateBrokerBridgeConfig({
      enabled: true,
      baseUrl: 'http://8.8.8.8:8787',
      allowPrivate: true,
    }), /refuses plaintext http/i);

    // Embedded credentials, unknown keys, prototype pollution, missing URL when enabled
    assert.throws(() => validateBrokerBridgeConfig({
      enabled: true,
      baseUrl: 'https://user:pass@broker.example.com',
    }), /credentials/i);
    assert.throws(() => validateBrokerBridgeConfig({ enabled: true, unknownKey: 1 }), /unknown key/i);
    assert.throws(() => validateBrokerBridgeConfig({ enabled: true }), /baseUrl is required/i);
    assert.throws(() => validateBrokerBridgeConfig(JSON.parse('{"__proto__":{"polluted":true}}')), /forbidden keys/i);
  });

  it('merges & redacts brokerBridge secrets without leaking raw apiToken (including in redacted backups)', () => {
    const existing = validateBrokerBridgeConfig({
      enabled: true,
      baseUrl: 'https://broker.example.com/v1?secret=nope',
      apiToken: 'brk-super-secret-value-999',
      allowBanWriteback: false,
    });
    const mergedKeep = mergeBrokerBridgeSecrets({ enabled: true, baseUrl: 'https://broker.example.com/v1', apiToken: '' }, existing);
    assert.equal(mergedKeep.apiToken, 'brk-super-secret-value-999');

    const mergedClear = mergeBrokerBridgeSecrets({ enabled: true, baseUrl: 'https://broker.example.com/v1', clearApiToken: true }, existing);
    assert.equal(mergedClear.apiToken, null);

    const redacted = redactBrokerBridgeConfig(existing, { env: {} });
    assert.equal(redacted.hasApiToken, true);
    assert.equal(redacted.apiTokenSource, 'config');
    assert.equal(redacted.baseUrl, 'https://broker.example.com/v1');
    assert.equal(JSON.stringify(redacted).includes('brk-super-secret-value-999'), false);

    const envRedacted = redactBrokerBridgeConfig({}, {
      env: { GEMINI_BROKER_URL: 'https://broker.env.example.com', GEMINI_BROKER_API_TOKEN: 'brk-env-secret-777' },
    });
    assert.equal(envRedacted.baseUrlSource, 'env');
    assert.equal(envRedacted.apiTokenSource, 'env');
    assert.equal(JSON.stringify(envRedacted).includes('brk-env-secret-777'), false);

    const backup = buildRedactedBackup({
      config: { brokerBridge: existing },
      accounts: [],
      agyAccounts: [],
    });
    assert.equal(backup.config.brokerBridge.hasApiToken, true);
    assert.equal(JSON.stringify(backup).includes('brk-super-secret-value-999'), false);
  });

  it('refuses HTTP 3xx redirects and strips any rogue secret fields returned by broker candidates endpoint', async (t) => {
    const redirectSrv = await startHttpServer(t, (_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' });
      res.end();
    });
    await assert.rejects(
      () => guardedBrokerRequest(`${redirectSrv.url}/api/candidates`, { allowPrivate: true, token: 'tok-secret-abc' }),
      /redirect HTTP 302/,
    );

    const brokerSrv = await startHttpServer(t, (req, res) => {
      if (req.url === '/api/candidates') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [
            {
              id: 'prof-1',
              email: 'PlusUser@Example.com',
              sub_tier: 'g1-plus-tier',
              ag_banned: 0,
              validation_required: 0,
              available: true,
              password: 'ROGUE_PASSWORD_LEAK',
              refresh_token: '1//ROGUE_REFRESH_LEAK',
              access_token: 'ya29.ROGUE_ACCESS_LEAK',
              cookies: 'SID=ROGUE_COOKIE',
            },
            {
              id: 'prof-2',
              email: 'already@example.com',
              sub_tier: 'g1-ultra-tier',
              ag_banned: 0,
              available: true,
            },
            {
              id: 'prof-3',
              email: 'banned@example.com',
              sub_tier: 'g1-pro-tier',
              ag_banned: 1,
              available: true,
            },
          ],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const report = await listBrokerCandidates(
      { enabled: true, baseUrl: brokerSrv.url, allowPrivate: true, apiToken: 'tok-live-123' },
      {
        agyAccounts: [{ id: 'agy-1', email: 'already@example.com', enabled: true }],
        poolAccounts: [],
      },
    );

    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes('ROGUE_PASSWORD_LEAK'), false);
    assert.equal(serialized.includes('ROGUE_REFRESH_LEAK'), false);
    assert.equal(serialized.includes('ROGUE_ACCESS_LEAK'), false);
    assert.equal(serialized.includes('ROGUE_COOKIE'), false);
    assert.equal(serialized.includes('tok-live-123'), false);

    assert.equal(report.counts.total, 3);
    assert.equal(report.counts.available, 1);
    assert.equal(report.counts.alreadyInPool, 1);
    assert.equal(report.counts.agBanned, 1);

    const c1 = report.candidates.find((c) => c.id === 'prof-1');
    assert.equal(c1.email, 'plususer@example.com');
    assert.equal(c1.canImport, true);
    const c2 = report.candidates.find((c) => c.id === 'prof-2');
    assert.equal(c2.alreadyInPool, true);
    assert.equal(c2.canImport, false);
    const c3 = report.candidates.find((c) => c.id === 'prof-3');
    assert.equal(c3.agBanned, true);
    assert.equal(c3.canImport, false);
  });
});

describe('Phase 30 — VAULT-30-02: Controlled 1-click AGY import with mandatory live ToS verification', () => {
  it('refreshes expired OAuth tokens strictly in memory and strips client_secret', async () => {
    let oauthCalled = false;
    const refreshed = await refreshGoogleOAuthInMemory(
      {
        email: 'plus@example.com',
        client_id: 'cid-test',
        client_secret: 'csec-must-not-persist',
        token: {
          access_token: 'ya29.expired',
          refresh_token: '1//rt-memory',
          expiry: '2020-01-01T00:00:00Z',
        },
      },
      {
        fetchFn: async (url, init) => {
          oauthCalled = true;
          assert.equal(url, 'https://oauth2.googleapis.com/token');
          assert.match(String(init.body), /grant_type=refresh_token/);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: 'ya29.refreshed-in-mem',
              expires_in: 3600,
              token_type: 'Bearer',
              id_token: `h.${b64url({ email: 'plus@example.com', sub: 'sub-plus' })}.s`,
            }),
          };
        },
      },
    );
    assert.equal(oauthCalled, true);
    assert.equal(refreshed.token.access_token, 'ya29.refreshed-in-mem');
    assert.equal(refreshed.token.client_secret, undefined);
    assert.equal(refreshed.token.client_id, undefined);

    // Without id_token: id_token_email is populated so AgyAccountStore.upsert / parseAgyToken succeeds
    const noJwt = await refreshGoogleOAuthInMemory({
      email: 'nojwt-plus@example.com',
      token: {
        access_token: 'ya29.fresh-nojwt',
        refresh_token: '1//rt-nojwt',
        expiry: '2029-01-01T00:00:00Z',
      },
    });
    assert.equal(noJwt.id_token_email, 'nojwt-plus@example.com');
  });

  it('persists verified accounts ONLY after live ToS probe passes, and enforces double opt-in for ag_banned writeback', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase30-broker-import-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new AgyAccountStore(path.join(dir, 'agy.json'));

    const banCalls = [];
    const brokerSrv = await startHttpServer(t, (req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/api/candidates/cand-good/oauth-token') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            email: 'good-plus@example.com',
            sub_tier: 'g1-plus-tier',
            ...makeAgyToken('good-plus@example.com', 'sub-good'),
          }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/candidates/cand-tos/oauth-token') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            email: 'banned-tos@example.com',
            sub_tier: 'g1-pro-tier',
            ...makeAgyToken('banned-tos@example.com', 'sub-tos'),
          }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/candidates/cand-tos/ban') {
          banCalls.push(JSON.parse(body || '{}'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    // 1. ToS banned candidate with allowBanWriteback: false -> rejected, NOT persisted, NO ban writeback, secrets scrubbed
    const tosRejectedNoWriteback = await importBrokerAgyAccount({
      brokerConfig: { enabled: true, baseUrl: brokerSrv.url, allowPrivate: true, allowBanWriteback: false },
      candidateId: 'cand-tos',
      reportBanOnTos: true,
      agyStore: store,
      verifyLiveAgyToken: async () => ({
        ok: false,
        error: 'AGY exited with status 3: violation of Terms of Service GOCSPX-secret123456 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig',
      }),
    });
    assert.equal(tosRejectedNoWriteback.ok, false);
    assert.equal(tosRejectedNoWriteback.reason, 'tos_violation');
    assert.equal(tosRejectedNoWriteback.persisted, false);
    assert.equal(tosRejectedNoWriteback.banWriteback.attempted, false);
    assert.equal(tosRejectedNoWriteback.error.includes('GOCSPX-secret123456'), false);
    assert.equal(tosRejectedNoWriteback.error.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.equal(store.list().length, 0);
    assert.equal(banCalls.length, 0);

    // Explicit enabled: false blocks broker requests even when baseUrl is set
    await assert.rejects(
      () => listBrokerCandidates({ enabled: false, baseUrl: brokerSrv.url, allowPrivate: true }),
      /disabled/i,
    );

    // 2. ToS banned candidate with double opt-in (allowBanWriteback: true AND reportBanOnTos: true) -> NOT persisted + ban writeback posted
    const tosRejectedWithWriteback = await importBrokerAgyAccount({
      brokerConfig: { enabled: true, baseUrl: brokerSrv.url, allowPrivate: true, allowBanWriteback: true },
      candidateId: 'cand-tos',
      reportBanOnTos: true,
      agyStore: store,
      verifyLiveAgyToken: async () => ({ ok: false, tosViolation: true, error: 'tos_violation' }),
    });
    assert.equal(tosRejectedWithWriteback.ok, false);
    assert.equal(tosRejectedWithWriteback.persisted, false);
    assert.equal(tosRejectedWithWriteback.banWriteback.attempted, true);
    assert.equal(tosRejectedWithWriteback.banWriteback.ok, true);
    assert.equal(banCalls.length, 1);
    assert.equal(banCalls[0].ag_banned, true);
    assert.equal(store.list().length, 0);

    // 3. Verified clean candidate -> persisted to AgyAccountStore with zero tokens returned
    const imported = await importBrokerAgyAccount({
      brokerConfig: { enabled: true, baseUrl: brokerSrv.url, allowPrivate: true },
      candidateId: 'cand-good',
      agyStore: store,
      verifyLiveAgyToken: async ({ token }) => {
        assert.ok(token.token.access_token);
        return { ok: true, model: 'gemini-3-flash-low', elapsedMs: 1200 };
      },
    });
    assert.equal(imported.ok, true);
    assert.equal(imported.persisted, true);
    assert.equal(imported.account.email, 'good-plus@example.com');
    assert.equal(imported.account.subTier, 'g1-plus-tier');
    assert.equal(JSON.stringify(imported).includes('ya29.'), false);
    assert.equal(JSON.stringify(imported).includes('1//refresh'), false);
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0].email, 'good-plus@example.com');
  });
});

describe('Phase 30 — VAULT-30-03: Deduplication, secret-free JSON/CSV export & server RBAC/CSRF E2E', () => {
  it('deduplicates across AGY/Claude/Codex pools and exports formula-safe, secret-free CSV & JSON', () => {
    // Unknown provider vault item matches AGY pool by email
    const agyMatch = matchCandidateInPool(
      { summary: { provider: 'unknown', email: 'User@Gmail.com', itemId: 'i1' }, secret: {} },
      [],
      [{ id: 'agy-1', email: 'user@gmail.com', enabled: true }],
    );
    assert.equal(agyMatch.inPool, true);
    assert.equal(agyMatch.poolType, 'agy');

    // Codex pool account with email only in account.name
    const codexMatch = matchCandidateInPool(
      { summary: { provider: 'codex', email: 'dev@example.com', itemId: 'i2' }, secret: {} },
      [{ id: 'c1', name: 'dev@example.com', provider: 'codex' }],
      [],
    );
    assert.equal(codexMatch.inPool, true);
    assert.equal(codexMatch.poolType, 'codex');

    const summary = buildSecretFreeCandidateSummary({
      vaultReport: {
        candidates: [
          {
            itemId: 'item-1',
            title: '=HYPERLINK("http://evil")',
            vaultName: 'AI-Pool',
            provider: 'anthropic',
            email: 'claude@example.com',
            credentialKind: 'api_key',
            maskedSecret: 'sk-ant-***',
            recommendation: 'recommended',
            score: 90,
            reasons: ['live_probe_passed'],
            apiKey: 'sk-ant-SHOULD-NEVER-APPEAR',
          },
        ],
      },
      brokerReport: {
        candidates: [
          {
            id: 'b-1',
            email: 'plus@example.com',
            subTier: 'g1-plus-tier',
            status: 'available',
            recommendation: 'recommended',
            alreadyInPool: false,
            agBanned: false,
            validationRequired: false,
            reasons: ['ready_for_verified_import'],
            refresh_token: '1//SHOULD-NEVER-APPEAR',
          },
        ],
      },
      agyAccounts: [{ id: 'agy-1', email: 'plus@example.com', enabled: true }],
    });

    assert.equal(summary.secretFree, true);
    assert.equal(summary.counts.total, 2);
    assert.equal(summary.counts.fromVault, 1);
    assert.equal(summary.counts.fromBroker, 1);
    assert.equal(summary.counts.alreadyInPool, 1);
    const jsonOut = JSON.stringify(summary);
    assert.equal(jsonOut.includes('SHOULD-NEVER-APPEAR'), false);
    assert.equal(jsonOut.includes('sk-ant-***'), false);

    const csv = formatCandidateSummaryCsv(summary);
    assert.match(csv, /^source,provider,email,title,/);
    assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil""\)"/);
    assert.equal(csv.includes('SHOULD-NEVER-APPEAR'), false);

    // Leading-space formula injection & bare CR neutralization
    const edgeCsv = formatCandidateSummaryCsv({
      candidates: [
        { source: '1password', provider: 'anthropic', email: 'a@b.com', title: '  =SUM(1,2)', vaultName: 'v1\r=evil' },
      ],
    });
    assert.match(edgeCsv, /' {2}=SUM\(1,2\)/);
    assert.equal(edgeCsv.includes('\r=evil'), false);
  });

  it('enforces admin RBAC, Sec-Fetch-Site CSRF, Cache-Control: no-store, and end-to-end broker/export routes on server', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase30-e2e-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const agyStore = new AgyAccountStore(path.join(dir, 'agy.json'));
    agyStore.upsert(makeAgyToken('existing@example.com', 'sub-exist'));

    const brokerSrv = await startHttpServer(t, (req, res) => {
      if (req.url === '/api/candidates') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          candidates: [
            { id: 'c-exist', email: 'existing@example.com', sub_tier: 'g1-ultra-tier', available: true },
            { id: 'c-new', email: 'newplus@example.com', sub_tier: 'g1-plus-tier', available: true },
            { id: 'c-ban', email: 'tosban@example.com', sub_tier: 'g1-pro-tier', available: true },
          ],
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/candidates/c-new/oauth-token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ email: 'newplus@example.com', sub_tier: 'g1-plus-tier', ...makeAgyToken('newplus@example.com', 'sub-new') }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/candidates/c-ban/oauth-token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ email: 'tosban@example.com', sub_tier: 'g1-pro-tier', ...makeAgyToken('tosban@example.com', 'sub-ban') }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const ADMIN_KEY = 'tc-admin-phase30-test-key';
    const CLIENT_KEY = 'tc-client-phase30-test-key';
    const config = {
      proxy: {
        apiKey: ADMIN_KEY,
        clientKeys: [{ name: 'station-1', key: CLIENT_KEY }],
      },
      accounts: [],
      agy: { enabled: true, accountsPath: path.join(dir, 'agy.json'), checksEnabled: false },
    };
    const am = new AccountManager([]);

    const server = createProxyServer(am, config, {
      agyStore,
      atomicConfigUpdate: async (fn) => {
        fn(config);
        return config;
      },
      vault: {
        verifyLiveAgyToken: async ({ email }) => {
          if (email === 'tosban@example.com') {
            return { ok: false, tosViolation: true, error: 'violation of Terms of Service' };
          }
          return { ok: true, model: 'gemini-3-flash-low', elapsedMs: 420 };
        },
      },
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((done) => {
      server.closeAllConnections?.();
      server.close(done);
    }));
    const base = `http://127.0.0.1:${server.address().port}`;

    // 1. Delegated client key gets 403 on all new broker & export endpoints
    for (const [method, ep] of [
      ['GET', '/agent-lb/api/vault/broker/config'],
      ['POST', '/agent-lb/api/vault/broker/config'],
      ['POST', '/agent-lb/api/vault/broker/candidates'],
      ['POST', '/agent-lb/api/vault/broker/import'],
      ['POST', '/agent-lb/api/vault/export'],
    ]) {
      const r = await fetch(`${base}${ep}`, {
        method,
        headers: { 'x-api-key': CLIENT_KEY, 'Content-Type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      assert.equal(r.status, 403, `${method} ${ep} must reject non-admin with 403`);
    }

    // 2. Cross-site CSRF gets 403 even with admin key
    const csrfRes = await fetch(`${base}/agent-lb/api/vault/broker/config`, {
      method: 'POST',
      headers: {
        'x-api-key': ADMIN_KEY,
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ enabled: true, baseUrl: brokerSrv.url, allowPrivate: true }),
    });
    assert.equal(csrfRes.status, 403);

    // 3. Admin saves broker config -> redacted response, Cache-Control: no-store
    const saveRes = await fetch(`${base}/agent-lb/api/vault/broker/config`, {
      method: 'POST',
      headers: { 'x-api-key': ADMIN_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        baseUrl: brokerSrv.url,
        allowPrivate: true,
        apiToken: 'brk-secret-e2e-xyz',
      }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.headers.get('cache-control'), 'no-store');
    const saveJson = await saveRes.json();
    assert.equal(saveJson.ok, true);
    assert.equal(saveJson.config.hasApiToken, true);
    assert.equal(JSON.stringify(saveJson).includes('brk-secret-e2e-xyz'), false);

    // 4. Admin fetches broker candidates -> deduplicated against live agyStore
    const candRes = await fetch(`${base}/agent-lb/api/vault/broker/candidates`, {
      method: 'POST',
      headers: { 'x-api-key': ADMIN_KEY, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(candRes.status, 200);
    const candJson = await candRes.json();
    assert.equal(candJson.counts.total, 3);
    assert.equal(candJson.counts.alreadyInPool, 1);

    // 5. Admin imports ToS-banned candidate -> 422, NOT persisted
    const banImpRes = await fetch(`${base}/agent-lb/api/vault/broker/import`, {
      method: 'POST',
      headers: { 'x-api-key': ADMIN_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId: 'c-ban' }),
    });
    assert.equal(banImpRes.status, 422);
    const banImpJson = await banImpRes.json();
    assert.equal(banImpJson.reason, 'tos_violation');
    assert.equal(agyStore.list().length, 1);

    // 6. Admin imports verified candidate -> 200, persisted in agyStore
    const okImpRes = await fetch(`${base}/agent-lb/api/vault/broker/import`, {
      method: 'POST',
      headers: { 'x-api-key': ADMIN_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ candidateId: 'c-new' }),
    });
    assert.equal(okImpRes.status, 200);
    const okImpJson = await okImpRes.json();
    assert.equal(okImpJson.ok, true);
    assert.equal(okImpJson.account.email, 'newplus@example.com');
    assert.equal(agyStore.list().length, 2);

    // 7. Admin exports secret-free JSON and CSV summaries
    const expJsonRes = await fetch(`${base}/agent-lb/api/vault/export`, {
      method: 'POST',
      headers: { 'x-api-key': ADMIN_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'json', includeVault: false, includeBroker: true }),
    });
    assert.equal(expJsonRes.status, 200);
    assert.equal(expJsonRes.headers.get('cache-control'), 'no-store');
    const expJson = await expJsonRes.json();
    assert.equal(expJson.secretFree, true);
    assert.equal(expJson.counts.fromBroker, 3);
    assert.equal(expJson.counts.alreadyInPool, 2);

    const expCsvRes = await fetch(`${base}/agent-lb/api/vault/export`, {
      method: 'POST',
      headers: { 'x-api-key': ADMIN_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'csv', includeVault: false, includeBroker: true }),
    });
    assert.equal(expCsvRes.status, 200);
    assert.match(expCsvRes.headers.get('content-type') || '', /text\/csv/);
    const csvText = await expCsvRes.text();
    assert.match(csvText, /newplus@example\.com/);
    assert.equal(csvText.includes('brk-secret-e2e-xyz'), false);
  });
});
