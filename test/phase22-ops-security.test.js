import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  CONFIG_ENVELOPE_SCHEMA,
  decryptConfigEnvelope,
  encryptConfigEnvelope,
  isEncryptedConfigEnvelope,
  parseConfigKeyMaterial,
  resolveConfigEncryptionKey,
} from '../src/config-crypto.js';
import { loadConfig, saveConfig, atomicConfigUpdate } from '../src/config.js';
import { AccountManager } from '../src/account-manager.js';
import { ClientUsageTracker } from '../src/client-usage.js';
import { createProxyServer } from '../src/server.js';
import { isOperatorAllowedPath } from '../src/viewer-users-admin.js';
import { runBackupRestoreDrill } from '../src/backup-drill.js';

const execFileAsync = promisify(execFile);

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

describe('Phase 22 OPS-03: AES-256-GCM envelope encryption for agent-lb.json', () => {
  it('encrypts/decrypts with hex and base64 KEKs, hides secrets in ciphertext, and fails closed on wrong key or tamper', () => {
    const hexKey = randomBytes(32).toString('hex');
    const b64Key = randomBytes(32).toString('base64');
    assert.equal(parseConfigKeyMaterial(hexKey).length, 32);
    assert.equal(parseConfigKeyMaterial(b64Key).length, 32);
    assert.throws(() => parseConfigKeyMaterial('too-short'), (err) => err.code === 'AGENTLB_CONFIG_KEY_ERROR');

    const sample = {
      proxy: { apiKey: 'tc-super-secret-admin-key-12345' },
      accounts: [{ name: 'claude-1', accessToken: 'sk-ant-oat01-SECRETTOKEN99999' }],
    };

    const env1 = encryptConfigEnvelope(sample, hexKey);
    const env2 = encryptConfigEnvelope(sample, hexKey);
    assert.equal(env1.schema, CONFIG_ENVELOPE_SCHEMA);
    assert.ok(isEncryptedConfigEnvelope(env1));
    assert.notEqual(env1.iv, env2.iv, 'fresh IV per encryption');
    assert.notEqual(env1.wrappedDek, env2.wrappedDek, 'fresh DEK per encryption');
    assert.ok(!JSON.stringify(env1).includes('tc-super-secret-admin-key-12345'));
    assert.ok(!JSON.stringify(env1).includes('sk-ant-oat01-SECRETTOKEN99999'));

    assert.deepEqual(decryptConfigEnvelope(env1, hexKey), sample);

    // Fail-closed checks
    assert.throws(() => decryptConfigEnvelope(env1, null), (err) => err.code === 'AGENTLB_CONFIG_DECRYPT_ERROR');
    assert.throws(() => decryptConfigEnvelope(env1, b64Key), (err) => err.code === 'AGENTLB_CONFIG_DECRYPT_ERROR');

    const tamperedTag = { ...env1 };
    const tb = Buffer.from(tamperedTag.tag, 'base64');
    tb[0] ^= 0xff;
    tamperedTag.tag = tb.toString('base64');
    assert.throws(() => decryptConfigEnvelope(tamperedTag, hexKey), (err) => err.code === 'AGENTLB_CONFIG_DECRYPT_ERROR');

    const tamperedDek = { ...env1 };
    const db = Buffer.from(tamperedDek.dekTag, 'base64');
    db[0] ^= 0xff;
    tamperedDek.dekTag = db.toString('base64');
    assert.throws(() => decryptConfigEnvelope(tamperedDek, hexKey), (err) => err.code === 'AGENTLB_CONFIG_DECRYPT_ERROR');
  });

  it('rejects insecure POSIX permissions on AGENT_LB_CONFIG_KEY_FILE and migrates plaintext config seamlessly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentlb-ops03-'));
    const cfgPath = join(dir, 'agent-lb.json');
    const keyPath = join(dir, 'agent-lb.key');
    const prevCfg = process.env.AGENT_LB_CONFIG;
    const prevKey = process.env.AGENT_LB_CONFIG_KEY;
    const prevKeyFile = process.env.AGENT_LB_CONFIG_KEY_FILE;

    try {
      const hexKey = randomBytes(32).toString('hex');
      await writeFile(keyPath, `${hexKey}\n`, { mode: 0o644 });
      await chmod(keyPath, 0o644);

      if (process.platform !== 'win32') {
        await assert.rejects(
          () => resolveConfigEncryptionKey({ env: { AGENT_LB_CONFIG_KEY_FILE: keyPath }, checkPermissions: true }),
          (err) => err.code === 'AGENTLB_CONFIG_KEY_ERROR',
        );
      }

      await chmod(keyPath, 0o600);
      if (process.platform !== 'win32') {
        const keyLinkPath = join(dir, 'agent-lb.key.link');
        await symlink(keyPath, keyLinkPath);
        await assert.rejects(
          () => resolveConfigEncryptionKey({ env: { AGENT_LB_CONFIG_KEY_FILE: keyLinkPath }, checkPermissions: true }),
          (err) => err.code === 'AGENTLB_CONFIG_KEY_ERROR',
        );
      }
      const resolved = await resolveConfigEncryptionKey({ env: { AGENT_LB_CONFIG_KEY_FILE: keyPath } });
      assert.equal(resolved.source, 'file');
      assert.equal(resolved.key.length, 32);

      // Start with plaintext config on disk
      process.env.AGENT_LB_CONFIG = cfgPath;
      delete process.env.AGENT_LB_CONFIG_KEY;
      delete process.env.AGENT_LB_CONFIG_KEY_FILE;

      const plain = {
        proxy: { apiKey: 'tc-plaintext-migration-key-1234' },
        accounts: [{ name: 'claude-mig', type: 'oauth', provider: 'anthropic', accessToken: 'sk-ant-oat01-MIGRATETOKEN123' }],
      };
      await saveConfig(plain);
      const rawPlain = JSON.parse(await readFile(cfgPath, 'utf8'));
      assert.equal(isEncryptedConfigEnvelope(rawPlain), false);

      // Opt into encryption via key file: loads plaintext, next save writes encrypted envelope
      process.env.AGENT_LB_CONFIG_KEY_FILE = keyPath;
      const loadedPlain = await loadConfig({ applyProxy: false });
      assert.equal(loadedPlain.proxy.apiKey, 'tc-plaintext-migration-key-1234');
      await saveConfig(loadedPlain);

      const rawEncrypted = await readFile(cfgPath, 'utf8');
      assert.equal(isEncryptedConfigEnvelope(JSON.parse(rawEncrypted)), true);
      assert.ok(!rawEncrypted.includes('tc-plaintext-migration-key-1234'));
      assert.ok(!rawEncrypted.includes('sk-ant-oat01-MIGRATETOKEN123'));

      // Transparent load with key file
      const decrypted = await loadConfig({ applyProxy: false });
      assert.equal(decrypted.proxy.apiKey, 'tc-plaintext-migration-key-1234');
      assert.equal(decrypted.accounts[0].accessToken, 'sk-ant-oat01-MIGRATETOKEN123');

      // Fail-closed load without key file (never wipes or falls back)
      delete process.env.AGENT_LB_CONFIG_KEY_FILE;
      await assert.rejects(
        () => loadConfig({ applyProxy: false }),
        (err) => err.code === 'AGENTLB_CONFIG_DECRYPT_ERROR',
      );
      // CLI command using loadConfigQuiet() MUST fail closed and never overwrite encrypted config
      await assert.rejects(
        () => execFileAsync(
          process.execPath,
          ['src/index.js', 'threshold', '80', '--json'],
          {
            cwd: process.cwd(),
            env: { ...process.env, AGENT_LB_CONFIG: cfgPath, AGENT_LB_CONFIG_KEY: '', AGENT_LB_CONFIG_KEY_FILE: '' },
            timeout: 10_000,
          },
        ),
        (err) => err.code !== 0,
      );
      assert.equal(isEncryptedConfigEnvelope(JSON.parse(await readFile(cfgPath, 'utf8'))), true);
    } finally {
      if (prevCfg === undefined) delete process.env.AGENT_LB_CONFIG; else process.env.AGENT_LB_CONFIG = prevCfg;
      if (prevKey === undefined) delete process.env.AGENT_LB_CONFIG_KEY; else process.env.AGENT_LB_CONFIG_KEY = prevKey;
      if (prevKeyFile === undefined) delete process.env.AGENT_LB_CONFIG_KEY_FILE; else process.env.AGENT_LB_CONFIG_KEY_FILE = prevKeyFile;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 22 OPS-02: Scoped multi-admin RBAC, per-user revocation & audit trail', () => {
  it('enforces admin/operator/viewer boundaries, instant session revocation, self-protection, and audit logging', async () => {
    assert.equal(isOperatorAllowedPath('GET', '/api/status'), true);
    assert.equal(isOperatorAllowedPath('POST', '/api/accounts/toggle'), true);
    assert.equal(isOperatorAllowedPath('POST', '/api/drain'), true);
    assert.equal(isOperatorAllowedPath('POST', '/api/test/chat'), true);
    assert.equal(isOperatorAllowedPath('POST', '/api/agy/accounts/check'), true);
    assert.equal(isOperatorAllowedPath('POST', '/api/test'), false);
    assert.equal(isOperatorAllowedPath('POST', '/api/chat'), false);
    assert.equal(isOperatorAllowedPath('POST', '/api/agy/check'), false);
    assert.equal(isOperatorAllowedPath('GET', '/api/users'), false);
    assert.equal(isOperatorAllowedPath('GET', '/api/system/backup'), false);
    assert.equal(isOperatorAllowedPath('GET', '/api/accounts/export'), false);
    assert.equal(isOperatorAllowedPath('GET', '/api/analytics/export'), false);
    assert.equal(isOperatorAllowedPath('POST', '/api/system/reboot'), false);
    assert.equal(isOperatorAllowedPath('POST', '/api/keys'), false);

    const dir = await mkdtemp(join(tmpdir(), 'agentlb-ops02-'));
    const cfgPath = join(dir, 'agent-lb.json');
    const prevCfg = process.env.AGENT_LB_CONFIG;
    process.env.AGENT_LB_CONFIG = cfgPath;

    const adminKey = 'tc-primary-admin-rbac-12345';
    const config = {
      proxy: {
        apiKey: adminKey,
        upstream: 'http://127.0.0.1:1',
        webAuth: { username: 'admin', users: [] },
      },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      accounts: [
        { name: 'claude-ops', type: 'oauth', provider: 'anthropic', accessToken: 'tok-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3600_000 },
      ],
    };
    await saveConfig(config);

    const am = new AccountManager(config.accounts);
    const clientUsage = new ClientUsageTracker();
    const server = createProxyServer(am, config, { atomicConfigUpdate, clientUsage });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      // 1. Primary admin creates named admin, operator, and viewer accounts
      const createAdmin = await httpRequest(server, '/agent-lb/api/users', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'alice-admin', password: 'StrongAdminPassword123!', role: 'admin' },
      });
      assert.equal(createAdmin.status, 201);
      assert.equal(createAdmin.json.user.role, 'admin');

      const createOp = await httpRequest(server, '/agent-lb/api/users', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'bob-ops', password: 'StrongOperatorPass123!', role: 'operator' },
      });
      assert.equal(createOp.status, 201);
      assert.equal(createOp.json.user.role, 'operator');

      const createInvalidRole = await httpRequest(server, '/agent-lb/api/users', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'bad-role', password: 'StrongPassword1234!', role: 'superroot' },
      });
      assert.equal(createInvalidRole.status, 400);

      // 2. Operator login + scoped permission enforcement
      const opLogin = await httpRequest(server, '/agent-lb/api/auth/login', {
        method: 'POST',
        body: { username: 'bob-ops', password: 'StrongOperatorPass123!' },
      });
      assert.equal(opLogin.status, 200);
      assert.equal(opLogin.json.role, 'operator');
      const opCookie = extractSessionCookie(opLogin);
      assert.ok(opCookie);

      // Operator allowed: verify, status, health-check, drain
      const opVerify = await httpRequest(server, '/agent-lb/api/auth/verify', { headers: { cookie: opCookie } });
      assert.equal(opVerify.status, 200);
      assert.equal(opVerify.json.role, 'operator');

      const opStatus = await httpRequest(server, '/agent-lb/api/status', { headers: { cookie: opCookie } });
      assert.equal(opStatus.status, 200);

      const opDrain = await httpRequest(server, '/agent-lb/api/drain', { method: 'POST', headers: { cookie: opCookie } });
      assert.equal(opDrain.status, 200);
      await httpRequest(server, '/agent-lb/api/drain/cancel', { method: 'POST', headers: { cookie: opCookie } });

      // Operator DENIED (403) on privileged endpoints, data plane, and forward-proxy relay
      for (const [method, path] of [
        ['GET', '/agent-lb/api/users'],
        ['GET', '/agent-lb/api/system/backup'],
        ['GET', '/agent-lb/api/analytics/export?format=csv&window=24h'],
        ['GET', '/agent-lb/api/accounts/export?account=claude-ops'],
        ['POST', '/agent-lb/api/system/reboot'],
        ['POST', '/agent-lb/api/test'],
        ['POST', '/v1/messages'],
        ['POST', '/v1/chat/completions'],
        ['GET', 'http://example.com/status'],
      ]) {
        const denied = await httpRequest(server, path, { method, headers: { cookie: opCookie } });
        assert.equal(denied.status, 403, `Expected operator 403 on ${method} ${path}, got ${denied.status}`);
      }

      // 3. Named admin login + full access + self-delete/self-demote guard
      const aliceLogin = await httpRequest(server, '/agent-lb/api/auth/login', {
        method: 'POST',
        body: { username: 'alice-admin', password: 'StrongAdminPassword123!' },
      });
      assert.equal(aliceLogin.status, 200);
      assert.equal(aliceLogin.json.role, 'admin');
      assert.equal(aliceLogin.json.isPrimary, false);
      const aliceCookie = extractSessionCookie(aliceLogin);
      assert.ok(aliceCookie);

      const aliceBackup = await httpRequest(server, '/agent-lb/api/system/backup', { headers: { cookie: aliceCookie } });
      assert.equal(aliceBackup.status, 200);
      assert.equal(aliceBackup.json.redacted, true);

      const selfDelete = await httpRequest(server, '/agent-lb/api/users/delete', {
        method: 'POST',
        headers: { cookie: aliceCookie },
        body: { username: 'alice-admin' },
      });
      assert.equal(selfDelete.status, 400);

      const selfDemote = await httpRequest(server, '/agent-lb/api/users/update', {
        method: 'POST',
        headers: { cookie: aliceCookie },
        body: { username: 'alice-admin', role: 'viewer' },
      });
      assert.equal(selfDemote.status, 400);

      // 4. Instant per-user session revocation
      const revokeOp = await httpRequest(server, '/agent-lb/api/users/revoke', {
        method: 'POST',
        headers: { cookie: aliceCookie },
        body: { username: 'bob-ops' },
      });
      assert.equal(revokeOp.status, 200);
      assert.equal(revokeOp.json.sessionEpoch, 1);

      const opAfterRevoke = await httpRequest(server, '/agent-lb/api/status', { headers: { cookie: opCookie } });
      assert.equal(opAfterRevoke.status, 401);

      // Primary admin revokes named admin alice-admin -> instant 401
      const revokeAlice = await httpRequest(server, '/agent-lb/api/users/revoke', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'alice-admin' },
      });
      assert.equal(revokeAlice.status, 200);

      const aliceAfterRevoke = await httpRequest(server, '/agent-lb/api/users', { headers: { cookie: aliceCookie } });
      assert.equal(aliceAfterRevoke.status, 401);

      // 5. Audit trail records actions without password hashes and preserves exact disk timestamps
      const auditRes = await httpRequest(server, '/agent-lb/api/users/audit', {
        headers: { 'x-api-key': adminKey },
      });
      assert.equal(auditRes.status, 200);
      assert.ok(auditRes.json.auditLog.some((e) => e.action === 'user.create' && e.target === 'alice-admin'));
      assert.ok(auditRes.json.auditLog.some((e) => e.action === 'user.login' && e.target === 'alice-admin' && e.actor === 'alice-admin'));
      assert.ok(auditRes.json.auditLog.some((e) => e.action === 'user.login' && e.target === 'bob-ops' && e.actor === 'bob-ops'));
      assert.ok(auditRes.json.auditLog.some((e) => e.action === 'user.revoke_sessions' && e.target === 'bob-ops' && e.actor === 'alice-admin'));
      assert.ok(!auditRes.text.includes('StrongAdminPassword123!'));
      assert.ok(!auditRes.text.includes('scrypt$'));
      const diskCfg = JSON.parse(await readFile(cfgPath, 'utf8'));
      assert.deepEqual(auditRes.json.auditLog, diskCfg.proxy.webAuth.auditLog);

      // 6. GET /api/users exposes per-user tokenUsage for users linked to a client workstation
      const createStation = await httpRequest(server, '/agent-lb/api/keys/create', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { name: 'Kuba' },
      });
      assert.equal(createStation.status, 200);
      clientUsage.record('Kuba', { requests: 1, inputTokens: 1200, outputTokens: 300, costUsd: 0.05 });
      const createLinked = await httpRequest(server, '/agent-lb/api/users', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'kuba-view', password: 'StrongViewerPass123!', role: 'viewer', clientName: 'Kuba' },
      });
      assert.equal(createLinked.status, 201);
      const listUsers = await httpRequest(server, '/agent-lb/api/users', {
        headers: { 'x-api-key': adminKey },
      });
      assert.equal(listUsers.status, 200);
      const kubaEntry = listUsers.json.users.find((u) => u.username === 'kuba-view');
      assert.ok(kubaEntry);
      assert.equal(kubaEntry.tokenUsage.clientName, 'Kuba');
      assert.equal(kubaEntry.tokenUsage.totalTokens, 1500);
      assert.equal(kubaEntry.tokenUsage.dailyTokens, 1500);
      assert.equal(kubaEntry.tokenUsage.last7dTokens, 1500);
      assert.equal(kubaEntry.tokenUsage.requests, 1);
      assert.equal(kubaEntry.tokenUsage.totalCostUsd, 0.05);
      assert.equal(Array.isArray(kubaEntry.tokenUsage.daily7d), true);
      assert.equal(kubaEntry.tokenUsage.daily7d.length, 7);
      assert.equal(kubaEntry.tokenUsage.daily7d[6].tokens, 1500);
      const aliceEntry = listUsers.json.users.find((u) => u.username === 'alice-admin');
      assert.equal(aliceEntry.tokenUsage, null);

      // API-key admin is never blocked by scoped self-protection even if a user is literally named 'admin-key'
      const createLiteral = await httpRequest(server, '/agent-lb/api/users', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'admin-key', password: 'StrongLiteralPass123!', role: 'viewer' },
      });
      assert.equal(createLiteral.status, 201);
      const deleteLiteral = await httpRequest(server, '/agent-lb/api/users/delete', {
        method: 'POST',
        headers: { 'x-api-key': adminKey },
        body: { username: 'admin-key' },
      });
      assert.equal(deleteLiteral.status, 200);
    } finally {
      server.healthChecker?.stop();
      server.alertNotifier?.stop();
      await new Promise((resolve) => server.close(resolve));
      if (prevCfg === undefined) delete process.env.AGENT_LB_CONFIG; else process.env.AGENT_LB_CONFIG = prevCfg;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 22 OPS-01: Automated backup/restore drill CLI', () => {
  it('verifies redacted backup zero-leak and AES-256-GCM round-trip + fail-closed checks via function and CLI', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentlb-drill-'));
    const cfgPath = join(dir, 'agent-lb.json');
    try {
      const cfg = {
        proxy: {
          apiKey: 'tc-drill-admin-secret-99999',
          clientKeys: [{ name: 'dev', key: 'tc-drill-client-secret-88888' }],
          webAuth: {
            passwordHash: 'scrypt$16384$8$1$saltsalt$hashhashhash',
            smtp: { host: 'smtp.example.com', port: 587, pass: 'smtp-drill-secret-777' },
          },
        },
        accounts: [
          { name: 'claude-drill', type: 'oauth', provider: 'anthropic', accessToken: 'sk-ant-oat01-DRILLTOKEN99999', refreshToken: 'sk-ant-ort01-DRILLREFRESH999' },
        ],
      };
      await writeFile(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });

      const report = await runBackupRestoreDrill({ configPath: cfgPath });
      assert.equal(report.ok, true);
      assert.equal(report.secretLeaks, 0);
      assert.equal(report.checks.length, 4);
      assert.ok(report.checks.every((c) => c.ok));

      const { stdout } = await execFileAsync(
        process.execPath,
        ['src/index.js', 'backup-drill', '--config', cfgPath, '--json'],
        { cwd: process.cwd(), timeout: 10_000 },
      );
      const cliReport = JSON.parse(stdout);
      assert.equal(cliReport.ok, true);
      assert.equal(cliReport.secretLeaks, 0);
      assert.ok(!stdout.includes('tc-drill-admin-secret-99999'));
      assert.ok(!stdout.includes('DRILLTOKEN99999'));

      // Missing key on encrypted config returns structured JSON report & non-zero exit code
      const encPath = join(dir, 'agent-lb-encrypted.json');
      const kek = randomBytes(32).toString('hex');
      await writeFile(encPath, JSON.stringify(encryptConfigEnvelope(cfg, kek), null, 2), { mode: 0o600 });
      let failedStdout = '';
      let failedCode = 0;
      try {
        await execFileAsync(
          process.execPath,
          ['src/index.js', 'backup-drill', '--config', encPath, '--json'],
          {
            cwd: process.cwd(),
            env: { ...process.env, AGENT_LB_CONFIG_KEY: '', AGENT_LB_CONFIG_KEY_FILE: '' },
            timeout: 10_000,
          },
        );
      } catch (err) {
        failedCode = err.code;
        failedStdout = err.stdout || '';
      }
      assert.equal(failedCode, 1);
      const failedReport = JSON.parse(failedStdout);
      assert.equal(failedReport.ok, false);
      assert.equal(failedReport.checks[0].id, 'load_config');
      assert.equal(failedReport.checks[0].ok, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
