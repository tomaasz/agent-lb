import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getStorageEncryptionStatus } from '../src/config-crypto.js';
import { saveConfig, atomicConfigUpdate } from '../src/config.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { renderDashboardHtml } from '../src/dashboard.js';
import { StatusCache } from '../src/status-cache.js';
import { findChromeBinary, launchBrowser } from './support/cdp-browser.js';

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

describe('Phase 24 OPSUI-01: Storage encryption status & POST /api/system/backup-drill', () => {
  it('getStorageEncryptionStatus reports safe metadata without leaking keys or file paths', () => {
    assert.deepEqual(getStorageEncryptionStatus({ env: {} }), {
      enabled: false,
      source: null,
      algorithm: null,
      kekId: null,
    });

    const hexKey = randomBytes(32).toString('hex');
    const envStatus = getStorageEncryptionStatus({ env: { AGENT_LB_CONFIG_KEY: hexKey } });
    assert.equal(envStatus.enabled, true);
    assert.equal(envStatus.source, 'env');
    assert.equal(envStatus.algorithm, 'aes-256-gcm');
    assert.match(envStatus.kekId, /^[0-9a-f]{8}$/);
    assert.ok(!JSON.stringify(envStatus).includes(hexKey));

    const fileStatus = getStorageEncryptionStatus({ env: { AGENT_LB_CONFIG_KEY_FILE: '/secret/path/kek.bin' } });
    assert.deepEqual(fileStatus, {
      enabled: true,
      source: 'file',
      algorithm: 'aes-256-gcm',
      kekId: null,
    });
    assert.ok(!JSON.stringify(fileStatus).includes('/secret/path'));

    const invalidStatus = getStorageEncryptionStatus({ env: { AGENT_LB_CONFIG_KEY: 'too-short' } });
    assert.equal(invalidStatus.enabled, false);
    assert.equal(invalidStatus.error, 'invalid key configuration');
  });

  it('enforces admin RBAC, CSRF, no-store, and zero path/secret leaks on /api/status and POST /api/system/backup-drill', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentlb-opsui-'));
    const cfgPath = join(dir, 'agent-lb.json');
    const prevCfg = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = cfgPath;

    const adminKey = 'tc-opsui-admin-secret-99999';
    const config = {
      proxy: {
        apiKey: adminKey,
        upstream: 'http://127.0.0.1:1',
        webAuth: { username: 'admin', users: [] },
      },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      accounts: [
        { name: 'claude-opsui', type: 'oauth', provider: 'anthropic', accessToken: 'sk-ant-oat01-OPSUITOKEN999', refreshToken: 'sk-ant-ort01-OPSUIREFRESH999', expiresAt: Date.now() + 3600_000 },
      ],
    };
    await saveConfig(config);

    const am = new AccountManager(config.accounts);
    const server = createProxyServer(am, config, { atomicConfigUpdate });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      // Create operator and viewer users
      const createOp = await httpRequest(server, '/agent-lb/api/users', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'ops-user', password: 'StrongOperatorPass123!', role: 'operator' },
      });
      assert.equal(createOp.status, 201);

      const createViewer = await httpRequest(server, '/agent-lb/api/users', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'view-user', password: 'StrongViewerPass1234!', role: 'viewer' },
      });
      assert.equal(createViewer.status, 201);

      const opLogin = await httpRequest(server, '/agent-lb/api/auth/login', {
        method: 'POST',
        body: { username: 'ops-user', password: 'StrongOperatorPass123!' },
      });
      const opCookie = extractSessionCookie(opLogin);

      const viewerLogin = await httpRequest(server, '/agent-lb/api/auth/login', {
        method: 'POST',
        body: { username: 'view-user', password: 'StrongViewerPass1234!' },
      });
      const viewerCookie = extractSessionCookie(viewerLogin);

      // Admin sees storageEncryption in /api/status; operator & viewer do NOT
      const adminStatus = await httpRequest(server, '/agent-lb/api/status?compact=1', {
        headers: { 'x-api-key': adminKey },
      });
      assert.equal(adminStatus.status, 200);
      assert.ok(adminStatus.json.storageEncryption && typeof adminStatus.json.storageEncryption.enabled === 'boolean');

      const opStatus = await httpRequest(server, '/agent-lb/api/status?compact=1', {
        headers: { cookie: opCookie },
      });
      assert.equal(opStatus.status, 200);
      assert.equal(opStatus.json.storageEncryption, undefined);

      const viewerStatus = await httpRequest(server, '/agent-lb/api/status?compact=1', {
        headers: { cookie: viewerCookie },
      });
      assert.equal(viewerStatus.status, 200);
      assert.equal(viewerStatus.json.storageEncryption, undefined);

      // Admin runs POST /api/system/backup-drill
      const drillRes = await httpRequest(server, '/agent-lb/api/system/backup-drill', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: {},
      });
      assert.equal(drillRes.status, 200);
      assert.equal(drillRes.headers['cache-control'], 'no-store');
      assert.equal(drillRes.headers['x-content-type-options'], 'nosniff');
      assert.equal(drillRes.json.ok, true);
      assert.equal(drillRes.json.secretLeaks, 0);
      assert.equal(drillRes.json.checks.length, 4);
      assert.equal(drillRes.json.configPath, undefined, 'must not leak server filesystem path');
      assert.ok(!drillRes.text.includes(adminKey));
      assert.ok(!drillRes.text.includes('OPSUITOKEN999'));
      assert.ok(!drillRes.text.includes(dir));

      // Cross-origin CSRF blocked
      const csrfBlocked = await httpRequest(server, '/agent-lb/api/system/backup-drill', {
        method: 'POST',
        headers: { 'x-api-key': adminKey, 'sec-fetch-site': 'cross-site' },
        body: {},
      });
      assert.equal(csrfBlocked.status, 403);

      // Operator and viewer denied (403)
      const opDrill = await httpRequest(server, '/agent-lb/api/system/backup-drill', {
        method: 'POST',
        headers: { cookie: opCookie },
        body: {},
      });
      assert.equal(opDrill.status, 403);

      const viewerDrill = await httpRequest(server, '/agent-lb/api/system/backup-drill', {
        method: 'POST',
        headers: { cookie: viewerCookie },
        body: {},
      });
      assert.equal(viewerDrill.status, 403);
    } finally {
      server.healthChecker?.stop();
      server.alertNotifier?.stop();
      await new Promise((resolve) => server.close(resolve));
      if (prevCfg === undefined) delete process.env.AGENT_LB_CONFIG; else process.env.AGENT_LB_CONFIG = prevCfg;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 24 OPSUI-02/03: Dashboard RBAC, Audit Trail & Operations Security DOM', () => {
  it('renders RBAC role selector, audit trail section, encryption badge, and backup-drill controls under strict CSP', () => {
    const html = renderDashboardHtml();
    for (const id of [
      'id="viewerUsersSection"',
      'id="selViewerRole"',
      'id="rbacAuditSection"',
      'id="btnRefreshRbacAudit"',
      'id="rbacAuditList"',
      'id="opsSecurityCard"',
      'id="opsEncryptionBadge"',
      'id="opsEncryptionHint"',
      'id="btnRunBackupDrill"',
      'id="btnOpsExportBackup"',
      'id="backupDrillResult"',
    ]) {
      assert.ok(html.includes(id), `Dashboard HTML must contain ${id}`);
    }
    assert.ok(html.includes('.is-operator-mode #btnRebootServer'), 'operator mode CSS must target real #btnRebootServer');
    assert.ok(!html.includes('.is-operator-mode #btnReboot,'), 'must not target nonexistent #btnReboot');

    // StatusCache distinguishes encKey changes
    const cache = new StatusCache({ ttlMs: 10_000 });
    const e1 = cache.getOrBuild({ isAdmin: true, encKey: 'false::' }, () => ({ storageEncryption: { enabled: false } }));
    const e2 = cache.getOrBuild({ isAdmin: true, encKey: 'true:env:12345678' }, () => ({ storageEncryption: { enabled: true } }));
    assert.notEqual(e1.etag, e2.etag);
  });

  it('headless Chromium E2E: operator login stays signed in without 403 loop and admin runs Backup Drill + RBAC audit', async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      if (process.env.REQUIRE_BROWSER_TESTS === '1') {
        assert.fail('REQUIRE_BROWSER_TESTS=1 set but no Chromium binary found');
      }
      t.skip('No Chromium/Chrome binary available on host');
      return;
    }

    const dir = await mkdtemp(join(tmpdir(), 'agentlb-opsui-e2e-'));
    const cfgPath = join(dir, 'agent-lb.json');
    const prevCfg = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = cfgPath;

    const adminKey = 'tc-opsui-e2e-admin-12345';
    const config = {
      proxy: {
        apiKey: adminKey,
        upstream: 'http://127.0.0.1:1',
        webAuth: { username: 'admin', users: [] },
      },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      accounts: [
        { name: 'claude-e2e', type: 'oauth', provider: 'anthropic', accessToken: 'sk-ant-oat01-E2ETOKEN999', refreshToken: 'sk-ant-ort01-E2EREFRESH', expiresAt: Date.now() + 3600_000 },
      ],
    };
    await saveConfig(config);

    const am = new AccountManager(config.accounts);
    const server = createProxyServer(am, config, { atomicConfigUpdate });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    let browser = null;
    try {
      // Seed an operator account via admin API
      const createOp = await httpRequest(server, '/agent-lb/api/users', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'e2e-ops', password: 'StrongOperatorE2E123!', role: 'operator' },
      });
      assert.equal(createOp.status, 201);

      browser = await launchBrowser({ chromeBin });
      const page = await browser.openPage();
      await page.goto(`${baseUrl}/dashboard`);
      await page.waitFor("document.getElementById('keybox')?.style.display === 'block'");

      // 1. Sign in as operator -> must stay logged in with .is-operator-mode and block admin tabs
      await page.evaluate(`(() => {
        document.getElementById('loginUser').value = 'e2e-ops';
        document.getElementById('loginPass').value = 'StrongOperatorE2E123!';
        document.getElementById('loginForm').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      })()`);
      await page.waitFor("document.getElementById('app')?.style.display !== 'none' && document.getElementById('app').classList.contains('is-operator-mode')");
      await new Promise((r) => setTimeout(r, 400));

      const opState = await page.evaluate(`(() => {
        if (typeof switchMainTab === 'function') switchMainTab('tabRouting');
        const app = document.getElementById('app');
        const routing = document.getElementById('tabRouting');
        const rebootStyle = getComputedStyle(document.getElementById('btnRebootServer')).display;
        const opsCardStyle = getComputedStyle(document.getElementById('opsSecurityCard')).display;
        return {
          authed: app.style.display !== 'none',
          keyboxHidden: document.getElementById('keybox').style.display === 'none',
          isOperatorMode: app.classList.contains('is-operator-mode'),
          badgeVisible: document.getElementById('viewerRoleBadge').style.display !== 'none',
          routingHidden: routing.classList.contains('is-hidden'),
          rebootHidden: rebootStyle === 'none',
          opsCardHidden: opsCardStyle === 'none',
        };
      })()`);
      assert.deepEqual(opState, {
        authed: true,
        keyboxHidden: true,
        isOperatorMode: true,
        badgeVisible: true,
        routingHidden: true,
        rebootHidden: true,
        opsCardHidden: true,
      });

      // Logout operator -> verify clean reset
      await page.evaluate("document.getElementById('btnLogout')?.click()");
      await page.waitFor("document.getElementById('keybox')?.style.display === 'block'");

      // 2. Sign in as admin -> run Backup Drill & verify RBAC audit trail
      await page.evaluate(`(() => {
        document.getElementById('loginUser').value = 'admin';
        document.getElementById('loginPass').value = ${JSON.stringify(adminKey)};
        document.getElementById('loginForm').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
      })()`);
      await page.waitFor("document.getElementById('app')?.style.display !== 'none' && !document.getElementById('app').classList.contains('is-operator-mode')");
      await page.evaluate("if (typeof switchMainTab === 'function') switchMainTab('tabWorkstations')");
      await page.waitFor("document.querySelectorAll('#viewerUsersList .viewer-user-row').length >= 1");

      await page.evaluate("document.getElementById('btnRunBackupDrill').click()");
      await page.waitFor("document.querySelectorAll('#backupDrillResult .ops-drill-row').length >= 5");

      const adminState = await page.evaluate(`(() => ({
        userRows: document.querySelectorAll('#viewerUsersList .viewer-user-row').length,
        auditRows: document.querySelectorAll('#rbacAuditList .rbac-audit-row').length,
        drillRows: document.querySelectorAll('#backupDrillResult .ops-drill-row').length,
        drillText: document.getElementById('backupDrillResult').textContent,
      }))()`);
      assert.ok(adminState.userRows >= 1);
      assert.ok(adminState.auditRows >= 1);
      assert.equal(adminState.drillRows, 5);
      assert.match(adminState.drillText, /PASS/);
    } finally {
      if (browser) await browser.close().catch(() => {});
      server.healthChecker?.stop();
      server.alertNotifier?.stop();
      await new Promise((resolve) => server.close(resolve));
      if (prevCfg === undefined) delete process.env.AGENT_LB_CONFIG; else process.env.AGENT_LB_CONFIG = prevCfg;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
