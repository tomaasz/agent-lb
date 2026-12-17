import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { hashPassword } from '../src/web-auth.js';
import { validateMuseConfig } from '../src/muse-config.js';
import { MuseVpnGuard } from '../src/muse-vpn-guard.js';
import { MuseAccountStore } from '../src/muse-accounts.js';

async function startTestServer({ vpnHealthy = true, rateLimitPerAccountRpm = 6, maxPromptBytes = 1024 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'muse-api-'));
  const sessionSecret = 'test-session-secret-0123456789abcdef';
  const adminHash = await hashPassword('AdminPassword1234!');
  const operatorHash = await hashPassword('OperatorPassword1234!');
  const viewerHash = await hashPassword('ViewerPassword1234!');

  const museCfg = validateMuseConfig({
    enabled: true,
    rateLimitPerAccountRpm,
    maxPromptBytes,
    broadcastDelayRangeMs: [0, 0],
    regions: {
      'us-east': { controlUrl: 'http://127.0.0.1:8011', proxyUrl: 'http://127.0.0.1:8881' },
      'us-central': { controlUrl: 'http://127.0.0.1:8012', proxyUrl: 'http://127.0.0.1:8882' },
    },
  });

  let vpnIsUp = vpnHealthy;
  const vpnGuard = new MuseVpnGuard({
    config: museCfg,
    controlProbe: async (region) => {
      if (!vpnIsUp) throw new Error('ECONNREFUSED');
      return {
        public_ip: region.id === 'us-east' ? '198.51.100.11' : '198.51.100.12',
        country: 'United States',
        city: region.id === 'us-east' ? 'New York' : 'Dallas',
      };
    },
    geoIpProbe: async (region) => ({
      ip: region.id === 'us-east' ? '198.51.100.11' : '198.51.100.12',
      country: vpnIsUp ? 'US' : 'PL',
    }),
  });

  const museStore = new MuseAccountStore({
    storagePath: join(root, 'accounts', 'muse.json'),
    encryptionKeyPath: join(root, 'keys', 'muse.key'),
    regions: ['us-east', 'us-central'],
    defaultRegion: 'us-east',
  });
  await museStore.addAccount({ name: 'muse-1', email: 'm1@secret.example', vpnRegion: 'us-east', exchangeDir: '_akta_trans_exchange' });
  await museStore.saveSession('muse-1', { cookies: [{ name: 'sid', value: 'cookie-m1' }] });
  await museStore.addAccount({ name: 'muse-2', email: 'm2@secret.example', vpnRegion: 'us-central', exchangeDir: '_akta_trans_exchange_muse-2' });
  await museStore.saveSession('muse-2', { cookies: [{ name: 'sid', value: 'cookie-m2' }] });
  await museStore.addAccount({ name: 'muse-3', email: 'm3@secret.example', vpnRegion: 'us-east', exchangeDir: '_akta_trans_exchange_muse-3' });
  // muse-3 stays login_required

  const sentLog = [];
  const aktaSyncLog = [];
  const transport = {
    async sendMessage({ account, prompt }) {
      const vpn = await vpnGuard.assertUsEgress(account.vpnRegion);
      sentLog.push({ account: account.name, prompt });
      return {
        ok: true,
        status: 200,
        replyText: `ack:${account.name}`,
        threadId: `thr-${account.name}`,
        tokenLimited: false,
        loginRequired: false,
        refreshedSessionBlob: { cookies: [{ name: 'sid', value: `refreshed-${account.name}` }] },
        egressIp: vpn.ip,
        egressCountry: vpn.country,
        latencyMs: 12,
      };
    },
    async startLoginSession({ account }) {
      const vpn = await vpnGuard.assertUsEgress(account.vpnRegion);
      return {
        ok: true,
        sessionId: 'guided-sess-1',
        novncUrl: 'http://100.87.39.48:6081/?token=onetime123',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        regionId: account.vpnRegion,
        egressIp: vpn.ip,
        egressCountry: vpn.country,
      };
    },
    async completeLoginSession() {
      return {
        ok: true,
        sessionBlob: { cookies: [{ name: 'sid', value: 'new-guided-cookie' }] },
        accountEmail: 'm3@secret.example',
        threadId: null,
      };
    },
    async cancelLoginSession() {},
    async checkSession({ account }) {
      const vpn = await vpnGuard.assertUsEgress(account.vpnRegion);
      const isExhausted = account.name === 'muse-2';
      return {
        state: isExhausted ? 'token_limited' : 'healthy',
        detail: isExhausted ? 'muse_usage_100pct' : 'ok',
        usage: {
          plan: 'Free plan',
          weeklyUsedPct: isExhausted ? 100 : 15,
          weeklyResetsText: 'Dec 23',
          additionalUsedPct: isExhausted ? 100 : 0,
          additionalRemainingText: isExhausted ? '0 left' : '4B tokens left',
          additionalNeverExpires: true,
        },
        connectors: {
          googleDriveConnected: account.name === 'muse-1',
          connectedApps: account.name === 'muse-1' ? ['Google Drive', 'Fever'] : ['Fever'],
        },
        egressIp: vpn.ip,
        egressCountry: vpn.country,
      };
    },
  };

  const opUser = { username: 'op1', role: 'operator', passwordHash: operatorHash, enabled: true, sessionEpoch: 1 };
  const viewerUser = { username: 'view1', role: 'viewer', passwordHash: viewerHash, enabled: true, sessionEpoch: 1 };
  const config = {
    accounts: [],
    proxy: {
      port: 0,
      apiKey: 'master-admin-key-123456',
      trustLoopback: false,
      clientKeys: [
        { name: 'akta-agent', key: 'key-muse-only-123456', allowedProviders: ['muse'] },
        { name: 'claude-agent', key: 'key-claude-only-123456', allowedProviders: ['anthropic'] },
      ],
      webAuth: {
        enabled: true,
        username: 'admin',
        passwordHash: adminHash,
        sessionSecret,
        users: [opUser, viewerUser],
      },
    },
    agy: { enabled: false },
    autoHealthCheck: { enabled: false },
    muse: museCfg,
  };

  const am = new AccountManager(config.accounts, config);
  const srv = createProxyServer(am, config, {
    museVpnGuard: vpnGuard,
    museStore,
    museTransport: transport,
    museSleep: async () => {},
    museSyncToAkta: async (p) => {
      aktaSyncLog.push(p);
      return { synced: true, status: 303 };
    },
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function loginCookie(username, password) {
    const r = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(r.status, 200, `login failed for ${username}`);
    const setCookie = r.headers.get('set-cookie') || '';
    return setCookie.split(';')[0];
  }
  const opCookie = await loginCookie('op1', 'OperatorPassword1234!');
  const viewerCookie = await loginCookie('view1', 'ViewerPassword1234!');

  return {
    baseUrl,
    sentLog,
    aktaSyncLog,
    museStore,
    setVpnUp: (val) => {
      vpnIsUp = val;
      vpnGuard.updateConfig(museCfg);
    },
    opCookie,
    viewerCookie,
    close: () => new Promise((resolve) => srv.close(() => resolve())),
  };
}

describe('/api/muse/* REST API, RBAC, allowedProviders, rate limits & fail-closed US VPN', () => {
  it('enforces allowedProviders:["muse"] for agent keys and rejects login-session/CRUD on client keys', async () => {
    const env = await startTestServer();
    try {
      // Muse-allowed key can list accounts, send, broadcast, and report token-limit
      const rList = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { 'x-api-key': 'key-muse-only-123456' },
      });
      assert.equal(rList.status, 200);
      const listJson = await rList.json();
      assert.equal(listJson.accounts.length, 3);
      assert.ok(!JSON.stringify(listJson).includes('cookie-m1'));

      // Claude-only key is rejected 403 on all /api/muse/* endpoints
      const rDenied = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { 'x-api-key': 'key-claude-only-123456' },
      });
      assert.equal(rDenied.status, 403);

      const rDeniedSend = await fetch(`${env.baseUrl}/api/muse/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-claude-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello' }),
      });
      assert.equal(rDeniedSend.status, 403);

      // Even a muse-allowed client key is FORBIDDEN (403) from starting guided login or creating accounts
      const rLoginDenied = await fetch(`${env.baseUrl}/api/muse/accounts/muse-3/login-session`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rLoginDenied.status, 403);

      const rCrudDenied = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'muse-9' }),
      });
      assert.equal(rCrudDenied.status, 403);
    } finally {
      await env.close();
    }
  });

  it('allows operator guided login-session lifecycle, sanitizes viewer GET, and blocks viewer writes', async () => {
    const env = await startTestServer();
    try {
      // Viewer GET returns anonymized Muse #1..3 with zero emails or exchangeDirs
      const rViewer = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { cookie: env.viewerCookie },
      });
      assert.equal(rViewer.status, 200);
      const vj = await rViewer.json();
      assert.equal(vj.viewerMode, true);
      assert.equal(vj.accounts[0].name, 'Muse #1');
      assert.ok(!JSON.stringify(vj).includes('m1@secret.example'));
      assert.ok(!JSON.stringify(vj).includes('_akta_trans_exchange'));

      // Viewer POST is 403
      const rViewerWrite = await fetch(`${env.baseUrl}/api/muse/send`, {
        method: 'POST',
        headers: { cookie: env.viewerCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'test' }),
      });
      assert.equal(rViewerWrite.status, 403);

      // Operator can start + complete guided login for muse-3, transitioning it to healthy
      const rStart = await fetch(`${env.baseUrl}/api/muse/accounts/muse-3/login-session`, {
        method: 'POST',
        headers: { cookie: env.opCookie, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rStart.status, 200);
      const sj = await rStart.json();
      assert.equal(sj.sessionId, 'guided-sess-1');
      assert.ok(sj.novncUrl.startsWith('http://100.87.39.48:6081/'));

      const rComplete = await fetch(`${env.baseUrl}/api/muse/accounts/muse-3/login-session/complete`, {
        method: 'POST',
        headers: { cookie: env.opCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sj.sessionId }),
      });
      assert.equal(rComplete.status, 200);
      const cj = await rComplete.json();
      assert.equal(cj.account.state, 'healthy');

      // Operator still cannot create new accounts (admin only)
      const rOpCrud = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        method: 'POST',
        headers: { cookie: env.opCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'muse-4' }),
      });
      assert.equal(rOpCrud.status, 403);
    } finally {
      await env.close();
    }
  });

  it('supports /send auto-pick, /broadcast staggered order, /token-limit sync, RPM 429, payload 413, and 503 VPN fail-closed', async () => {
    const env = await startTestServer({ rateLimitPerAccountRpm: 2, maxPromptBytes: 256 });
    try {
      // Oversized prompt -> 413
      const rBig = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'x'.repeat(400) }),
      });
      assert.equal(rBig.status, 413);

      // Report token-limit on muse-1 -> /api/muse/send auto-picks muse-2
      const rLim = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/token-limit`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'report', source: 'dashboard' }),
      });
      assert.equal(rLim.status, 200);
      assert.equal(env.aktaSyncLog.length, 1);

      const rAuto = await fetch(`${env.baseUrl}/api/muse/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'Sprawdź inbox/' }),
      });
      assert.equal(rAuto.status, 200);
      const autoJson = await rAuto.json();
      assert.equal(autoJson.account, 'muse-2');
      assert.equal(autoJson.egressCountry, 'US');

      // Clear muse-1 limit and broadcast -> hits both muse-1 and muse-2 (skips muse-3 login_required)
      await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/token-limit`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'clear', source: 'akta-trans' }),
      });
      const rBc = await fetch(`${env.baseUrl}/api/muse/broadcast`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'Wake up' }),
      });
      assert.equal(rBc.status, 200);
      const bcJson = await rBc.json();
      assert.equal(bcJson.total, 2);
      assert.equal(bcJson.succeeded, 2);

      // muse-2 already received 2 requests within 60s -> 3rd hits 429 RPM limit
      const r429 = await fetch(`${env.baseUrl}/api/muse/accounts/muse-2/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'third' }),
      });
      assert.equal(r429.status, 429);
      assert.ok(Number(r429.headers.get('retry-after')) >= 1);

      // Fail-closed US VPN down -> 503 muse_us_vpn_unavailable
      env.setVpnUp(false);
      const r503 = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'must block' }),
      });
      assert.equal(r503.status, 503);
      const j503 = await r503.json();
      assert.equal(j503.error, 'muse_us_vpn_unavailable');

      // Edge cases: negative timeoutMs -> 400, prototype pollution -> 400, traversal -> 403/400
      const rNegTo = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'ok', timeoutMs: -1 }),
      });
      assert.equal(rNegTo.status, 400);

      const rProto = await fetch(`${env.baseUrl}/api/muse/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: '{"prompt":"ok","__proto__":{"polluted":true}}',
      });
      assert.equal(rProto.status, 400);

      const rTrav = await fetch(`${env.baseUrl}/api/muse/accounts/..%2Fetc/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'ok' }),
      });
      assert.ok(rTrav.status === 400 || rTrav.status === 403);

      // Admin PATCH & DELETE account CRUD + unknown sessionId complete -> 404
      const rPatch = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1`, {
        method: 'PATCH',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Muse Primary' }),
      });
      assert.equal(rPatch.status, 200);
      assert.equal((await rPatch.json()).account.label, 'Muse Primary');

      const rUnknownComplete = await fetch(`${env.baseUrl}/api/muse/accounts/muse-3/login-session/complete`, {
        method: 'POST',
        headers: { cookie: env.opCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'nonexistent-sid' }),
      });
      assert.equal(rUnknownComplete.status, 404);
    } finally {
      await env.close();
    }
  });

  it('probes Muse usage & Google Drive via /check and /check-all with strict RBAC and viewer redaction', async () => {
    const env = await startTestServer();
    try {
      // Station client key and viewer cannot invoke /check or /check-all (403)
      const rClientCheck = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/check`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rClientCheck.status, 403);

      const rViewerCheck = await fetch(`${env.baseUrl}/api/muse/check-all`, {
        method: 'POST',
        headers: { cookie: env.viewerCookie, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rViewerCheck.status, 403);

      // Account without session -> 409 muse_login_required
      const rNoSess = await fetch(`${env.baseUrl}/api/muse/accounts/muse-3/check`, {
        method: 'POST',
        headers: { cookie: env.opCookie, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rNoSess.status, 409);

      // Operator probes muse-1 -> persists usage (15%) & Google Drive connected
      const rCheck1 = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/check`, {
        method: 'POST',
        headers: { cookie: env.opCookie, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rCheck1.status, 200);
      const j1 = await rCheck1.json();
      assert.equal(j1.ok, true);
      assert.equal(j1.account.usage.weeklyUsedPct, 15);
      assert.equal(j1.account.usage.additionalRemainingText, '4B tokens left');
      assert.equal(j1.account.googleDriveConnected, true);

      // /check-all probes muse-1 and muse-2 (skips muse-3 without session) and syncs muse-2 token_limited
      const rAll = await fetch(`${env.baseUrl}/api/muse/check-all`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rAll.status, 200);
      const jAll = await rAll.json();
      assert.equal(jAll.total, 2);
      assert.equal(jAll.succeeded, 2);
      assert.equal(env.museStore.getPublic('muse-2').state, 'token_limited');
      assert.ok(env.aktaSyncLog.some((x) => x.workerName === 'muse-2' && x.action === 'report'));

      // Viewer sees anonymized usage % & googleDriveConnected, zero email / exchangeDir / connectedApps
      const rViewerGet = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { cookie: env.viewerCookie },
      });
      assert.equal(rViewerGet.status, 200);
      const jv = await rViewerGet.json();
      assert.equal(jv.accounts[0].usage.weeklyUsedPct, 15);
      assert.equal(jv.accounts[0].googleDriveConnected, true);
      assert.equal(jv.accounts[0].email, null);
      assert.equal(jv.accounts[0].connectedApps, undefined);

      // Fail-closed 503 when US VPN is down
      env.setVpnUp(false);
      const r503 = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/check`, {
        method: 'POST',
        headers: { cookie: env.opCookie, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(r503.status, 503);
      assert.equal((await r503.json()).error, 'muse_us_vpn_unavailable');
    } finally {
      await env.close();
    }
  });
});
