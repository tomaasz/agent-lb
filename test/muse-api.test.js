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
  let nextSendOverride = null;
  let nextCheckOverride = null;
  const transport = {
    async sendMessage({ account, prompt, threadId, replyWaitMs }) {
      const vpn = await vpnGuard.assertUsEgress(account.vpnRegion);
      sentLog.push({ account: account.name, prompt, threadId, replyWaitMs, autoApproveDriveTools: account.autoApproveDriveTools });
      if (nextSendOverride) {
        const res = typeof nextSendOverride === 'function' ? nextSendOverride({ account, prompt, vpn }) : nextSendOverride;
        nextSendOverride = null;
        return res;
      }
      return {
        ok: true,
        status: 200,
        state: 'healthy',
        reply: `ack:${account.name}`,
        replyText: `ack:${account.name}`,
        threadId: `thr-${account.name}`,
        tokenLimited: false,
        tokenLimitResetAt: null,
        tokenLimitReason: null,
        awaitingApproval: false,
        approvalType: null,
        approvalPrompt: null,
        autoApprovedActions: [],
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
      if (nextCheckOverride) {
        const res = typeof nextCheckOverride === 'function' ? nextCheckOverride({ account, vpn }) : nextCheckOverride;
        nextCheckOverride = null;
        return res;
      }
      const isExhausted = account.name === 'muse-2';
      return {
        state: isExhausted ? 'token_limited' : 'healthy',
        detail: isExhausted ? 'muse_usage_100pct' : 'ok',
        tokenLimited: isExhausted,
        tokenLimitResetAt: isExhausted ? '2026-12-23T00:00:00.000Z' : null,
        tokenLimitReason: isExhausted ? 'Weekly limit 100% (resets Dec 23)' : null,
        awaitingApproval: false,
        approvalType: null,
        approvalPrompt: null,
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
    setNextSend: (fn) => { nextSendOverride = fn; },
    setNextCheck: (fn) => { nextCheckOverride = fn; },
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
      // Non-muse client key and viewer cannot invoke /check or /check-all (403); muse station key cannot invoke /check-all (403)
      const rNonMuseCheck = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/check`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-claude-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rNonMuseCheck.status, 403);

      const rStationCheckAll = await fetch(`${env.baseUrl}/api/muse/check-all`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rStationCheckAll.status, 403);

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

      // Muse station key (akta-trans) CAN invoke single-account passive /check
      const rStationCheck1 = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/check`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rStationCheck1.status, 200);
      const j1 = await rStationCheck1.json();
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
      assert.equal(env.museStore.getPublic('muse-2').tokenLimitResetAt, '2026-12-23T00:00:00.000Z');
      assert.ok(env.aktaSyncLog.some((x) => x.workerName === 'muse-2' && x.action === 'report'));

      // Passive check returning healthy auto-clears token_limited and syncs clear to akta-trans
      env.setNextCheck(({ vpn }) => ({
        state: 'healthy',
        detail: 'ok',
        tokenLimited: false,
        awaitingApproval: false,
        usage: { plan: 'Free plan', weeklyUsedPct: 0, weeklyResetsText: 'Dec 30', additionalUsedPct: 0 },
        connectors: { googleDriveConnected: true, connectedApps: ['Google Drive'] },
        egressIp: vpn.ip,
        egressCountry: vpn.country,
      }));
      const rRecover = await fetch(`${env.baseUrl}/api/muse/accounts/muse-2/check`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rRecover.status, 200);
      assert.equal(env.museStore.getPublic('muse-2').state, 'healthy');
      assert.equal(env.museStore.getPublic('muse-2').tokenLimitResetAt, null);
      assert.ok(env.aktaSyncLog.some((x) => x.workerName === 'muse-2' && x.action === 'clear'));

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

  it('returns structured reply, tokenLimitResetAt, awaitingApproval, and audits auto-approved Drive actions on /send', async () => {
    const env = await startTestServer();
    try {
      // Enable autoApproveDriveTools via admin PATCH
      const rPatch = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1`, {
        method: 'PATCH',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ autoApproveDriveTools: true }),
      });
      assert.equal(rPatch.status, 200);
      assert.equal((await rPatch.json()).account.autoApproveDriveTools, true);

      // 1. /send returning awaiting_approval + autoApprovedActions
      env.setNextSend(({ vpn }) => ({
        ok: true,
        state: 'awaiting_approval',
        reply: 'Need confirmation to share file',
        replyText: 'Need confirmation to share file',
        threadId: 'thr-approval',
        tokenLimited: false,
        awaitingApproval: true,
        approvalType: 'ui',
        approvalPrompt: 'Allow Muse to share file publicly?',
        autoApprovedActions: [{ at: '2026-12-17T12:00:00.000Z', button: 'Allow', prompt: 'Read _akta_trans_exchange/inbox', outcome: 'approved' }],
        loginRequired: false,
        egressIp: vpn.ip,
        egressCountry: vpn.country,
        latencyMs: 35,
      }));
      const rAppr = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'Sprawdź inbox/', replyWaitMs: 8000 }),
      });
      assert.equal(rAppr.status, 200);
      const jAppr = await rAppr.json();
      assert.equal(jAppr.ok, true);
      assert.equal(jAppr.state, 'awaiting_approval');
      assert.equal(jAppr.reply, 'Need confirmation to share file');
      assert.equal(jAppr.awaitingApproval, true);
      assert.equal(jAppr.approvalType, 'ui');
      assert.equal(jAppr.approvalPrompt, 'Allow Muse to share file publicly?');
      assert.equal(jAppr.autoApprovedActions.length, 1);
      assert.equal(env.sentLog[0].replyWaitMs, 8000);

      // GET /api/muse/accounts reflects awaiting_approval & autoApprovalCount
      const rGet = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { 'x-api-key': 'key-muse-only-123456' },
      });
      const jGet = await rGet.json();
      const m1 = jGet.accounts.find((a) => a.name === 'muse-1');
      assert.equal(m1.state, 'awaiting_approval');
      assert.equal(m1.awaitingApproval, true);
      assert.equal(m1.autoApprovalCount, 1);

      // 2. /send hitting token limit banner with parsed resetAt -> 429 + store updated immediately
      env.setNextSend(({ vpn }) => ({
        ok: false,
        state: 'token_limited',
        reply: 'You reached your limit. Resets on Dec 24.',
        tokenLimited: true,
        tokenLimitResetAt: '2026-12-24T00:00:00.000Z',
        tokenLimitReason: 'You reached your limit. Resets on Dec 24.',
        awaitingApproval: false,
        loginRequired: false,
        egressIp: vpn.ip,
        egressCountry: vpn.country,
        latencyMs: 22,
      }));
      const rLim = await fetch(`${env.baseUrl}/api/muse/accounts/muse-2/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'Sprawdź inbox/' }),
      });
      assert.equal(rLim.status, 429);
      const jLim = await rLim.json();
      assert.equal(jLim.state, 'token_limited');
      assert.equal(jLim.tokenLimited, true);
      assert.equal(jLim.tokenLimitResetAt, '2026-12-24T00:00:00.000Z');
      assert.match(jLim.tokenLimitReason, /reached your limit/i);
      assert.equal(env.museStore.getPublic('muse-2').state, 'token_limited');
      assert.equal(env.museStore.getPublic('muse-2').tokenLimitResetAt, '2026-12-24T00:00:00.000Z');
    } finally {
      await env.close();
    }
  });

  it('supports full email names, PATCH rename, and strictly admin-only password reveal (403 for operator/viewer/station)', async () => {
    const env = await startTestServer();
    try {
      const secretPwd = 'Muse-Secret-Pass#99';

      // Admin creates full-email account with encrypted password
      const rAdd = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'jan.kowalski@gmail.com', password: secretPwd }),
      });
      assert.equal(rAdd.status, 201);
      const addJson = await rAdd.json();
      assert.equal(addJson.account.name, 'jan.kowalski@gmail.com');
      assert.equal(addJson.account.hasPassword, true);
      assert.ok(!JSON.stringify(addJson).includes(secretPwd));

      // Admin renames muse-1 -> full email keeping its session & exchangeDir
      const rRename = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1`, {
        method: 'PATCH',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ newName: 'anna@example.com', password: secretPwd }),
      });
      assert.equal(rRename.status, 200);
      const renJson = await rRename.json();
      assert.equal(renJson.account.name, 'anna@example.com');
      assert.equal(renJson.account.hasSession, true);
      assert.equal(renJson.account.hasPassword, true);
      assert.equal(renJson.account.exchangeDir, '_akta_trans_exchange');
      assert.equal(renJson.renamedFrom, 'muse-1');
      assert.ok(!JSON.stringify(renJson).includes(secretPwd));

      // Duplicate rename -> 409
      const rDup = await fetch(`${env.baseUrl}/api/muse/accounts/muse-2`, {
        method: 'PATCH',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ newName: 'anna@example.com' }),
      });
      assert.equal(rDup.status, 409);

      // Atomic combined PATCH { newName, invalidRegion } -> 400 and original name preserved
      const rBadCombo = await fetch(`${env.baseUrl}/api/muse/accounts/muse-2`, {
        method: 'PATCH',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ newName: 'never-saved@example.com', vpnRegion: 'invalid-region' }),
      });
      assert.equal(rBadCombo.status, 400);
      assert.ok(env.museStore.getPublic('muse-2'));
      assert.equal(env.museStore.getPublic('never-saved@example.com'), null);

      // Rename while inflight -> 409
      env.museStore.beginInflight('muse-2');
      try {
        const rBusy = await fetch(`${env.baseUrl}/api/muse/accounts/muse-2`, {
          method: 'PATCH',
          headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
          body: JSON.stringify({ newName: 'busy-rename@example.com' }),
        });
        assert.equal(rBusy.status, 409);
      } finally {
        env.museStore.endInflight('muse-2');
      }

      // Station key & operator can call /send on URL-encoded full email name
      const encAnna = encodeURIComponent('anna@example.com');
      const rSendAgent = await fetch(`${env.baseUrl}/api/muse/accounts/${encAnna}/send`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello email account' }),
      });
      assert.equal(rSendAgent.status, 200);

      const rCheckOp = await fetch(`${env.baseUrl}/api/muse/accounts/${encAnna}/check`, {
        method: 'POST',
        headers: { cookie: env.opCookie, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(rCheckOp.status, 200);

      // GET /api/muse/accounts NEVER exposes plaintext password (even to admin or station key)
      for (const headers of [
        { 'x-api-key': 'master-admin-key-123456' },
        { 'x-api-key': 'key-muse-only-123456' },
        { cookie: env.viewerCookie },
      ]) {
        const rList = await fetch(`${env.baseUrl}/api/muse/accounts`, { headers });
        assert.equal(rList.status, 200);
        const listTxt = await rList.text();
        assert.ok(!listTxt.includes(secretPwd));
      }

      // POST /password/reveal: 403 for operator, viewer, and muse-authorized station key
      const rRevOp = await fetch(`${env.baseUrl}/api/muse/accounts/${encAnna}/password/reveal`, {
        method: 'POST',
        headers: { cookie: env.opCookie, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rRevOp.status, 403);

      const rRevViewer = await fetch(`${env.baseUrl}/api/muse/accounts/${encAnna}/password/reveal`, {
        method: 'POST',
        headers: { cookie: env.viewerCookie, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rRevViewer.status, 403);

      const rRevStation = await fetch(`${env.baseUrl}/api/muse/accounts/${encAnna}/password/reveal`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rRevStation.status, 403);

      // POST /password/reveal: 200 for admin with Cache-Control: no-store
      const rRevAdmin = await fetch(`${env.baseUrl}/api/muse/accounts/${encAnna}/password/reveal`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rRevAdmin.status, 200);
      assert.equal(rRevAdmin.headers.get('cache-control'), 'no-store');
      const revJson = await rRevAdmin.json();
      assert.equal(revJson.ok, true);
      assert.equal(revJson.account, 'anna@example.com');
      assert.equal(revJson.password, secretPwd);

      // POST /export-session: strictly admin-only (403 for operator, viewer, station key)
      await env.museStore.saveSession('anna@example.com', {
        cookies: [
          { name: 'hatch_sess', value: 'muse-cookie-secret', domain: '.muse.ai', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' },
          { name: 'evil_third_party', value: 'must-strip', domain: '.evil.example', path: '/', secure: true, sameSite: 'Lax' },
        ],
      });
      for (const headers of [
        { cookie: env.opCookie, 'content-type': 'application/json' },
        { cookie: env.viewerCookie, 'content-type': 'application/json' },
        { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
      ]) {
        const rExpDeny = await fetch(`${env.baseUrl}/api/muse/accounts/${encAnna}/export-session`, {
          method: 'POST',
          headers,
          body: '{}',
        });
        assert.equal(rExpDeny.status, 403);
      }

      const rExpAdmin = await fetch(`${env.baseUrl}/api/muse/accounts/${encAnna}/export-session`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rExpAdmin.status, 200);
      assert.equal(rExpAdmin.headers.get('cache-control'), 'no-store');
      const expJson = await rExpAdmin.json();
      assert.equal(expJson.ok, true);
      assert.equal(expJson.baseUrl, 'https://muse.ai');
      assert.equal(expJson.cookies.length, 1);
      assert.equal(expJson.cookies[0].name, 'hatch_sess');
      assert.equal(expJson.cookies[0].value, 'muse-cookie-secret');

      // POST /check-drive: 403 for viewer and station key; 200 for operator & admin; preserves defaultThreadId; viewer GET strips googleDriveEmail
      await env.museStore.updateAccount('anna@example.com', { defaultThreadId: 'akta-main-thread-1' });
      for (const headers of [
        { cookie: env.viewerCookie, 'content-type': 'application/json' },
        { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
      ]) {
        const rDriveDeny = await fetch(`${env.baseUrl}/api/muse/accounts/${encAnna}/check-drive`, {
          method: 'POST',
          headers,
          body: '{}',
        });
        assert.equal(rDriveDeny.status, 403);
      }
      const rDriveOp = await fetch(`${env.baseUrl}/api/muse/accounts/${encAnna}/check-drive`, {
        method: 'POST',
        headers: { cookie: env.opCookie, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rDriveOp.status, 200);
      assert.equal(env.museStore.getPublic('anna@example.com').defaultThreadId, 'akta-main-thread-1');
      await env.museStore.recordDriveAccountCheck('anna@example.com', { connected: true, email: 'drive-owner@gmail.com' });
      const rViewerAfter = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { cookie: env.viewerCookie },
      });
      const viewerJson = await rViewerAfter.json();
      assert.equal(viewerJson.accounts[0].googleDriveConnected, true);
      assert.equal(viewerJson.accounts[0].googleDriveEmail, null);
      assert.ok(!JSON.stringify(viewerJson).includes('drive-owner@gmail.com'));
    } finally {
      await env.close();
    }
  });

  it('guards check-all, check, and check-drive with 409 muse_bridge_busy while another check is in-flight', async () => {
    const env = await startTestServer();
    try {
      let releaseProbe;
      let probeEntered;
      const enteredPromise = new Promise((resolve) => { probeEntered = resolve; });
      const gatePromise = new Promise((resolve) => { releaseProbe = resolve; });

      env.setNextCheck(({ vpn }) => {
        probeEntered();
        return gatePromise.then(() => ({
          state: 'healthy',
          detail: 'ok',
          tokenLimited: false,
          tokenLimitResetAt: null,
          tokenLimitReason: null,
          awaitingApproval: false,
          approvalType: null,
          approvalPrompt: null,
          usage: { plan: 'Free plan', weeklyUsedPct: 20, weeklyResetsText: 'Dec 24', additionalUsedPct: 0, additionalRemainingText: '4B tokens left', additionalNeverExpires: true },
          connectors: { googleDriveConnected: true, connectedApps: ['Google Drive'] },
          egressIp: vpn.ip,
          egressCountry: vpn.country,
        }));
      });

      const checkAllPromise = fetch(`${env.baseUrl}/api/muse/check-all`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      await enteredPromise;

      // Admin GET reflects bridgeBusy=true + op; viewer GET exposes boolean only (no account name leak)
      const adminSnap = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { 'x-api-key': 'master-admin-key-123456' },
      }).then((r) => r.json());
      assert.equal(adminSnap.bridgeBusy, true);
      assert.equal(adminSnap.bridgeBusyOp, 'check-all');

      const viewerSnap = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { cookie: env.viewerCookie },
      }).then((r) => r.json());
      assert.equal(viewerSnap.bridgeBusy, true);
      assert.equal(viewerSnap.bridgeBusyAccount, undefined);

      // Concurrent check-drive, check, and check-all all fail fast with 409 muse_bridge_busy
      const rBusyDrive = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/check-drive`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rBusyDrive.status, 409);
      assert.equal((await rBusyDrive.json()).error, 'muse_bridge_busy');

      const rBusyCheck = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/check`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rBusyCheck.status, 409);
      assert.equal((await rBusyCheck.json()).error, 'muse_bridge_busy');

      const rBusyAll = await fetch(`${env.baseUrl}/api/muse/check-all`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rBusyAll.status, 409);
      assert.equal((await rBusyAll.json()).error, 'muse_bridge_busy');

      // Release check-all -> bridgeBusy returns to false and check-drive succeeds
      releaseProbe();
      const checkAllRes = await checkAllPromise;
      assert.equal(checkAllRes.status, 200);

      const afterSnap = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { 'x-api-key': 'master-admin-key-123456' },
      }).then((r) => r.json());
      assert.equal(afterSnap.bridgeBusy, false);
      assert.equal(afterSnap.bridgeBusyOp, null);

      const rAfterDrive = await fetch(`${env.baseUrl}/api/muse/accounts/muse-1/check-drive`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rAfterDrive.status, 200);
    } finally {
      await env.close();
    }
  });

  it('gives manual admin check-drive priority right after an in-flight client-key (akta-trans) check while blocking further automated checks', async () => {
    const env = await startTestServer();
    try {
      let releaseClientCheck;
      let clientEntered;
      const enteredPromise = new Promise((resolve) => { clientEntered = resolve; });
      const gatePromise = new Promise((resolve) => { releaseClientCheck = resolve; });

      env.setNextCheck(({ vpn }) => {
        clientEntered();
        return gatePromise.then(() => ({
          state: 'healthy',
          detail: 'ok',
          tokenLimited: false,
          tokenLimitResetAt: null,
          tokenLimitReason: null,
          awaitingApproval: false,
          approvalType: null,
          approvalPrompt: null,
          usage: { plan: 'Free plan', weeklyUsedPct: 30, weeklyResetsText: 'Dec 24', additionalUsedPct: 0, additionalRemainingText: '4B tokens left', additionalNeverExpires: true },
          connectors: { googleDriveConnected: true, connectedApps: ['Google Drive'] },
          egressIp: vpn.ip,
          egressCountry: vpn.country,
        }));
      });

      const clientCheckPromise = fetch(`${env.baseUrl}/api/muse/accounts/muse-1/check`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      await enteredPromise;

      const snapAuto = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { 'x-api-key': 'master-admin-key-123456' },
      }).then((r) => r.json());
      assert.equal(snapAuto.bridgeBusy, true);
      assert.equal(snapAuto.bridgeBusySource, 'client-key');
      assert.equal(snapAuto.bridgeBusyAccount, 'muse-1');

      // Manual admin check-drive queues for priority instead of failing with 409
      const manualDrivePromise = fetch(`${env.baseUrl}/api/muse/accounts/muse-1/check-drive`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      // Give the event loop a tick so manualDrivePromise registers as manualPriorityWaiter
      await new Promise((r) => setTimeout(r, 30));

      const snapQueued = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { 'x-api-key': 'master-admin-key-123456' },
      }).then((r) => r.json());
      assert.equal(snapQueued.bridgeBusy, true);
      assert.equal(snapQueued.bridgeManualQueued, true);
      assert.equal(snapQueued.bridgeBusySource, 'manual');

      // A second manual request or another client-key check gets 409 immediately
      const rSecondManual = await fetch(`${env.baseUrl}/api/muse/check-all`, {
        method: 'POST',
        headers: { 'x-api-key': 'master-admin-key-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rSecondManual.status, 409);

      const rSecondClient = await fetch(`${env.baseUrl}/api/muse/accounts/muse-2/check`, {
        method: 'POST',
        headers: { 'x-api-key': 'key-muse-only-123456', 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rSecondClient.status, 409);

      // Release the client-key check -> manual check-drive immediately takes the slot and succeeds with 200
      releaseClientCheck();
      const [clientRes, manualRes] = await Promise.all([clientCheckPromise, manualDrivePromise]);
      assert.equal(clientRes.status, 200);
      assert.equal(manualRes.status, 200);

      const snapDone = await fetch(`${env.baseUrl}/api/muse/accounts`, {
        headers: { 'x-api-key': 'master-admin-key-123456' },
      }).then((r) => r.json());
      assert.equal(snapDone.bridgeBusy, false);
      assert.equal(snapDone.bridgeManualQueued, false);
    } finally {
      await env.close();
    }
  });
});
