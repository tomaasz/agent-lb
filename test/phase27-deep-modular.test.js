import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as serverMod from '../src/server.js';
import * as accessMod from '../src/access-control.js';
import * as httpForwardMod from '../src/http-forward-relay.js';
import * as wsRelayMod from '../src/ws-relay.js';
import * as logMgrMod from '../src/request-log-manager.js';

describe('Phase 27 deep server decomposition & typecheck CI (ARCH-01..ARCH-03)', () => {
  it('re-exports every extracted symbol from src/server.js with 100% identity parity', () => {
    assert.strictEqual(serverMod.HOP_BY_HOP_HEADERS, httpForwardMod.HOP_BY_HOP_HEADERS);
    assert.strictEqual(serverMod.relayHttpForward, httpForwardMod.relayHttpForward);
    assert.strictEqual(serverMod.SENSITIVE_HEADER_NAMES, accessMod.SENSITIVE_HEADER_NAMES);

    assert.strictEqual(serverMod.resolveUpgradeAuth, wsRelayMod.resolveUpgradeAuth);
    assert.strictEqual(serverMod.refuseCodexWebSocket, wsRelayMod.refuseCodexWebSocket);
    assert.strictEqual(serverMod.relayUpgrade, wsRelayMod.relayUpgrade);

    assert.strictEqual(serverMod.DEFAULT_MAX_BODY_BYTES, logMgrMod.DEFAULT_MAX_BODY_BYTES);
    assert.strictEqual(serverMod.resolveLogLevel, logMgrMod.resolveLogLevel);
    assert.strictEqual(serverMod.resolveLogMaxBodyBytes, logMgrMod.resolveLogMaxBodyBytes);
    assert.strictEqual(serverMod.resolveMaxBodyBytes, logMgrMod.resolveMaxBodyBytes);
    assert.strictEqual(serverMod.resolveLogRetentionHours, logMgrMod.resolveLogRetentionHours);
    assert.strictEqual(serverMod.sweepRequestLogs, logMgrMod.sweepRequestLogs);
    assert.strictEqual(serverMod.formatHeaders, logMgrMod.formatHeaders);
    assert.strictEqual(serverMod.nonStreamHeadersTimeout, logMgrMod.nonStreamHeadersTimeout);
  });

  it('strips proxy session cookies and proxy bearer tokens in relayHeaderValue while keeping upstream auth', () => {
    const proxyConfig = {
      apiKey: 'admin-secret',
      clientKeys: [{ name: 'ws-1', key: 'client-secret' }],
    };
    assert.equal(
      httpForwardMod.relayHeaderValue('cookie', 'agentlb_session=tok; theme=dark', proxyConfig),
      'theme=dark',
    );
    assert.equal(
      httpForwardMod.relayHeaderValue('cookie', 'agentlb_session=tok', proxyConfig),
      undefined,
    );
    assert.equal(
      httpForwardMod.relayHeaderValue('authorization', 'Bearer admin-secret', proxyConfig),
      undefined,
    );
    assert.equal(
      httpForwardMod.relayHeaderValue('authorization', 'Bearer client-secret', proxyConfig),
      undefined,
    );
    assert.equal(
      httpForwardMod.relayHeaderValue('authorization', 'Bearer upstream-oauth-token', proxyConfig),
      'Bearer upstream-oauth-token',
    );
  });

  it('keeps the required @ts-check modules and checks every configured module', async () => {
    const tsconfig = JSON.parse(await readFile('tsconfig.checkjs.json', 'utf8'));
    for (const expected of [
      'src/http-forward-relay.js',
      'src/ws-relay.js',
      'src/request-log-manager.js',
      'src/cost-estimator.js',
      'src/quota-forecast.js',
    ]) {
      assert.ok(tsconfig.files.includes(expected), `tsconfig.checkjs.json must include ${expected}`);
    }
    assert.ok(tsconfig.files.length >= 10);

    const out = execFileSync(process.execPath, ['scripts/check-js-types.mjs'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.ok(out.includes(`PASS (${tsconfig.files.length} modules`), out);
  });

  it('wires blocking npm run typecheck into .github/workflows/ci.yml', async () => {
    const ci = await readFile('.github/workflows/ci.yml', 'utf8');
    assert.match(ci, /-\s+run:\s*npm run lint\s*\n\s*-\s+run:\s*npm run typecheck/);
  });

  it('writes 0600 bounded request logs and sweeps only expired log files', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'agentlb-p27-logs-'));
    try {
      const log = logMgrMod.openRequestLog(dir, 1, { level: 'body', maxBodyBytes: 40 });
      log.write('=== REQUEST ===\n');
      log.body('REQUEST BODY', Buffer.from('A'.repeat(120), 'utf8'), 'text/plain');
      log.end();
      await new Promise((r) => setTimeout(r, 50));

      const files = await readdir(dir);
      assert.equal(files.length, 1);
      const logPath = path.join(dir, files[0]);
      if (process.platform !== 'win32') {
        const st = await stat(logPath);
        assert.equal(st.mode & 0o777, 0o600);
      }
      const text = await readFile(logPath, 'utf8');
      assert.match(text, /truncated/i);

      const oldName = '20200101_000000.000_00001.log';
      const oldPath = path.join(dir, oldName);
      const keepPath = path.join(dir, 'notes.txt');
      await writeFile(oldPath, 'old', 'utf8');
      await writeFile(keepPath, 'keep', 'utf8');
      const oldDate = new Date(Date.now() - 100 * 3600_000);
      await utimes(oldPath, oldDate, oldDate);

      const removed = await logMgrMod.sweepRequestLogs(dir, 24);
      assert.equal(removed, 1);
      const remaining = await readdir(dir);
      assert.ok(remaining.includes('notes.txt'));
      assert.ok(!remaining.includes(oldName));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
