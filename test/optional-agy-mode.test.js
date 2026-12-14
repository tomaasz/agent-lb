import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { isExecutableCommand, resolveAgyAvailability } from '../src/agy-accounts.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { renderDashboardHtml } from '../src/dashboard.js';

describe('Phase 17 optional AGY mode (UX-01)', () => {
  it('isExecutableCommand and resolveAgyAvailability cover disabled, explicit, and auto modes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-agy-bin-'));
    try {
      const fakeBin = path.join(tmpDir, 'agy');
      fs.writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', { mode: 0o700 });
      const nonExec = path.join(tmpDir, 'agybridge');
      fs.writeFileSync(nonExec, '#!/bin/sh\necho no\n', { mode: 0o644 });

      assert.equal(isExecutableCommand('agy', { PATH: tmpDir }), true);
      assert.equal(isExecutableCommand(fakeBin, { PATH: '' }), true);
      if (process.platform !== 'win32') {
        assert.equal(isExecutableCommand('agybridge', { PATH: tmpDir }), false);
      }
      assert.equal(isExecutableCommand('missing-bin', { PATH: tmpDir }), false);
      assert.equal(isExecutableCommand('', { PATH: tmpDir }), false);

      // Explicit disabled
      assert.deepEqual(
        resolveAgyAvailability({ agy: { enabled: false, command: fakeBin } }, { env: { PATH: tmpDir } }),
        { enabled: false, available: false, visible: false, reason: 'disabled' },
      );

      // Explicit enabled even without binaries
      assert.deepEqual(
        resolveAgyAvailability(
          { agy: { enabled: true, command: path.join(tmpDir, 'nope'), bridgeCommand: path.join(tmpDir, 'nope2') } },
          { env: { PATH: '' } },
        ),
        { enabled: true, available: false, visible: true, reason: 'enabled_no_binary' },
      );

      // Auto mode: no binaries, no accounts, no hooks -> hidden
      assert.deepEqual(
        resolveAgyAvailability(
          { agy: { command: path.join(tmpDir, 'nope'), bridgeCommand: path.join(tmpDir, 'nope2') } },
          { store: { list: () => [] }, env: { PATH: '' } },
        ),
        { enabled: true, available: false, visible: false, reason: 'unavailable' },
      );

      // Auto mode: no binaries, but 1 existing account -> visible
      assert.deepEqual(
        resolveAgyAvailability(
          { agy: { command: path.join(tmpDir, 'nope'), bridgeCommand: path.join(tmpDir, 'nope2') } },
          { store: { list: () => [{ id: 'a1' }] }, env: { PATH: '' } },
        ),
        { enabled: true, available: false, visible: true, reason: 'accounts_present' },
      );

      // Auto mode: executable binary present -> available & visible
      assert.deepEqual(
        resolveAgyAvailability(
          { agy: { command: fakeBin, bridgeCommand: path.join(tmpDir, 'nope2') } },
          { store: { list: () => [] }, env: { PATH: '' } },
        ),
        { enabled: true, available: true, visible: true, reason: 'available' },
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('server with agy.enabled: false starts cleanly, skips disk/scheduler, and enforces disabled routes + RBAC', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-agy-srv-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const accountsPath = path.join(tmpDir, 'never-created-agy.json');
    const adminKey = 'tc-admin-optional-agy-test';

    const server = createProxyServer(
      new AccountManager([]),
      {
        proxy: { apiKey: adminKey },
        agy: { enabled: false, accountsPath },
        autoHealthCheck: { enabled: false },
      },
    );
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    t.after(async () => {
      server.closeAllConnections?.();
      await new Promise((res) => server.close(res));
    });
    const base = `http://127.0.0.1:${server.address().port}`;

    // Wait a tick for server.once('listening') hook
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(fs.existsSync(accountsPath), false, 'disabled AGY must not touch accountsPath on disk');

    const accRes = await fetch(`${base}/agent-lb/api/agy/accounts`, {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(accRes.status, 200);
    const accBody = await accRes.json();
    assert.equal(accBody.ok, true);
    assert.equal(accBody.enabled, false);
    assert.equal(accBody.available, false);
    assert.equal(accBody.visible, false);
    assert.deepEqual(accBody.accounts, []);
    assert.deepEqual(accBody.models, []);

    const histRes = await fetch(`${base}/agent-lb/api/agy/history`, {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(histRes.status, 200);
    assert.deepEqual(await histRes.json(), { ok: true, enabled: false, batches: [] });

    const loginRes = await fetch(`${base}/agent-lb/api/agy/login/start`, {
      method: 'POST',
      headers: { 'x-api-key': adminKey, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(loginRes.status, 400);
    const loginBody = await loginRes.json();
    assert.equal(loginBody.ok, false);
    assert.match(loginBody.error, /disabled/i);

    const modelsRes = await fetch(`${base}/v1/models`, {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(modelsRes.status, 200);
    const modelsBody = await modelsRes.json();
    assert.ok(!(modelsBody.data || []).some((m) => String(m.id).startsWith('gemini-')));

    // /agy/quota-status must still enforce auth/RBAC even when disabled
    const unauthQuota = await fetch(`${base}/agy/quota-status`);
    assert.equal(unauthQuota.status, 401);
    const adminQuota = await fetch(`${base}/agy/quota-status`, {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(adminQuota.status, 200);
    const quotaBody = await adminQuota.json();
    assert.equal(quotaBody.enabled, false);
    assert.equal(quotaBody.visible, false);

    // Unknown /agy/* subpath must return 404 without falling through to ensureAgy()
    const unknownAgy = await fetch(`${base}/agy/unknown-subpath`, {
      headers: { 'x-api-key': adminKey },
    });
    assert.equal(unknownAgy.status, 404);
    assert.equal(fs.existsSync(accountsPath), false, 'disabled AGY must still never create accountsPath');
  });

  it('dashboard CSS and 04-agy.js collapse AGY column and keep Claude, Codex and Grok and stop polling when AGY is hidden/disabled', async () => {
    const html = renderDashboardHtml();
    assert.match(html, /\.dashboard-grid\.dashboard-grid-no-agy\s*\{[\s\S]*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
    assert.match(html, /\.dashboard-grid\.dashboard-grid-no-agy\s+#colAgy\s*\{\s*display:\s*none;\s*\}/);

    const agyModule = fs.readFileSync(path.resolve(import.meta.dirname, '../src/dashboard/client/04-agy.js'), 'utf8');
    assert.ok(!agyModule.includes('innerHTML'), '04-agy.js must keep zero innerHTML');
    assert.ok(!agyModule.includes('eslint-disable'), '04-agy.js must keep zero eslint-disable');

    const gridClasses = new Set();
    const colAttrs = {};
    const clearedTimers = [];
    let nextTimerId = 100;
    let fetchCalls = 0;
    let intervalCalls = 0;
    let fetchPayload = null;

    const fakeNode = () => ({
      textContent: '',
      className: '',
      style: {},
      children: [],
      appendChild(c) { this.children.push(c); return c; },
      addEventListener() {},
      setAttribute() {},
      removeAttribute() {},
    });

    const gridEl = {
      classList: {
        add: (c) => gridClasses.add(c),
        remove: (c) => gridClasses.delete(c),
      },
    };
    const colEl = {
      setAttribute: (k, v) => { colAttrs[k] = String(v); },
      removeAttribute: (k) => { delete colAttrs[k]; },
    };

    const ctx = vm.createContext({
      dashboardAuthed: true,
      pollGeneration: 1,
      currentLang: 'pl',
      lastStatus: null,
      draggedCard: null,
      accountDetails: null,
      el: () => fakeNode(),
      t: (k) => k,
      note: () => {},
      renderRoutes: () => {},
      showKeybox: () => {},
      clearVolatileSecrets: () => {},
      apiCall: () => Promise.resolve({ ok: true }),
      attachCardDragListeners: () => {},
      attachListDropTarget: () => {},
      bindAccountDetailsCard: () => {},
      emitDashboardHook: () => {},
      registerModalDismissHandler: () => {},
      openModal: () => {},
      closeModal: () => {},
      svgIcon: () => fakeNode(),
      fmtAgo: () => '',
      fmtClock: () => '',
      fmtIn: () => '',
      fmtNum: (n) => String(n),
      document: {
        getElementById: (id) => {
          if (id === 'accountsGrid') return gridEl;
          if (id === 'colAgy') return colEl;
          if (id === 'keybox') return { style: { display: 'none' } };
          if (id === 'listAgy' || id === 'countAgy') return fakeNode();
          return null;
        },
        createElement: () => fakeNode(),
      },
      fetch: () => {
        fetchCalls++;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(fetchPayload) });
      },
      setInterval: () => {
        intervalCalls++;
        return ++nextTimerId;
      },
      clearInterval: (id) => clearedTimers.push(id),
      setTimeout: () => 0,
      clearTimeout: () => {},
    });

    vm.runInContext(agyModule, ctx);

    // 1. Disabled payload hides column, adds 2-col class, sets aria-hidden, and clears polling timer
    fetchPayload = { ok: true, enabled: false, available: false, visible: false, accounts: [], models: [] };
    ctx.startAgyPolling();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(gridClasses.has('dashboard-grid-no-agy'), true, 'grid switches to 2-column mode');
    assert.equal(colAttrs['aria-hidden'], 'true', '#colAgy marked aria-hidden');
    assert.ok(clearedTimers.length >= 1, '15s AGY polling timer stopped when AGY is disabled');
    assert.equal(ctx.agyRouteRow(), null, 'Gemini route row hidden when AGY is hidden');

    // Subsequent poll() calls to startAgyPolling() must stay no-op while agyData.enabled === false
    const callsAfterDisable = fetchCalls;
    const intervalsAfterDisable = intervalCalls;
    ctx.startAgyPolling();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fetchCalls, callsAfterDisable, 'startAgyPolling must not re-fetch while AGY is disabled');
    assert.equal(intervalCalls, intervalsAfterDisable, 'startAgyPolling must not recreate timer while AGY is disabled');

    // Logout (stopAgyPolling(true)) resets enabled flag so next login probes once again
    ctx.stopAgyPolling(true);
    assert.equal(gridClasses.has('dashboard-grid-no-agy'), false, 'logout resets grid class');

    // 2. Legacy mock payload without visible/enabled fields restores 3-column layout
    fetchPayload = { ok: true, accounts: [], models: [] };
    await ctx.loadAgyAccounts();
    assert.equal(gridClasses.has('dashboard-grid-no-agy'), false, 'grid restores 3-column mode when visible');
    assert.equal(colAttrs['aria-hidden'], undefined, '#colAgy aria-hidden removed when visible');
  });
});
