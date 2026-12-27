import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMuseControlHandler } from '../src/control-muse.js';
import { MuseAccountStore } from '../src/muse-accounts.js';
import { getMuseResetTime } from '../src/muse-reset-date.js';
import { MuseUsVpnUnavailableError } from '../src/muse-vpn-guard.js';
import { sanitizeMuseForViewer } from '../src/viewer-sanitizer.js';

test('calendar reset labels use the year of the recorded usage', () => {
  const reset = (weeklyResetsText, checkedAt) => getMuseResetTime({ usage: { weeklyResetsText, checkedAt } });
  assert.equal(reset('Dec 23', '2026-12-27T12:00:00Z'), Date.UTC(2026, 11, 23));
  assert.equal(reset('24 gru', '2026-12-27T12:00:00Z'), Date.UTC(2026, 11, 24));
  assert.equal(reset('Jan 5', '2026-12-27T12:00:00Z'), Date.UTC(2027, 0, 5));
  assert.equal(reset('Dec 31', '2027-01-03T12:00:00Z'), Date.UTC(2026, 11, 31));
  assert.equal(getMuseResetTime({
    tokenLimitResetAt: '2027-12-23T10:00:00Z',
    usage: { weeklyResetsText: 'Dec 23', checkedAt: '2026-12-27T12:00:00Z' },
  }), Date.UTC(2026, 11, 23, 10));
  assert.ok(Number.isNaN(reset('Feb 30', '2026-02-25T12:00:00Z')));
});

test('marks a weekly reset day as past only after it has elapsed', async () => {
  let time = Date.parse('2026-12-24T12:00:00Z');
  const store = new MuseAccountStore({ now: () => time });
  await store.addAccount({ name: 'muse-5' });
  await store.saveSession('muse-5', { cookies: [] });
  await store.recordProbeResult('muse-5', {
    state: 'token_limited',
    tokenLimitResetAt: '2027-12-24T10:00:00Z',
    usage: { weeklyUsedPct: 100, weeklyResetsText: '24 gru', checkedAt: '2026-12-23T12:00:00Z' },
  });
  await store.addAccount({ name: 'muse-6' });
  await store.saveSession('muse-6', { cookies: [] });
  await store.recordProbeResult('muse-6', {
    state: 'token_limited',
    tokenLimitResetAt: '2026-12-24T00:00:00Z',
    tokenLimitReason: 'Weekly limit 100% (resets 24 gru)',
    usage: { weeklyUsedPct: 100, weeklyResetsText: '24 gru', checkedAt: '2026-12-23T12:00:00Z' },
  });
  time = Date.parse('2026-12-25T02:00:00Z');
  assert.equal(store.getPublic('muse-5').usage.resetDatePassed, false);
  assert.equal(store.getPublic('muse-5').tokenLimitResetDatePassed, true);
  assert.equal(store.getPublic('muse-6').tokenLimitResetDatePassed, false);
  time = Date.parse('2026-12-27T12:00:00Z');
  const accounts = store.listPublic();
  assert.equal(accounts[0].usage.resetDatePassed, true);
  assert.equal(accounts[0].tokenLimitResetDatePassed, true);
  assert.equal(accounts[1].tokenLimitResetDatePassed, true);
  const viewerAccount = sanitizeMuseForViewer({ accounts }).accounts[0];
  assert.equal(viewerAccount.usage.resetDatePassed, true);
  assert.equal(viewerAccount.tokenLimitResetDatePassed, true);
});

test('periodic Muse checks prioritize due resets and store confirmed quota and renewed sessions', async () => {
  const minute = 60_000;
  let time = Date.parse('2026-12-24T11:00:00Z');
  const now = () => time;
  const store = new MuseAccountStore({ now });
  const oldUsage = { weeklyUsedPct: 100, weeklyResetsText: '24 gru', checkedAt: '2026-12-23T12:00:00Z' };
  for (const name of ['muse-1', 'muse-2', 'muse-3', 'muse-4']) {
    await store.addAccount({ name, enabled: name !== 'muse-4' });
    await store.saveSession(name, { cookies: [{ name: 'sid', value: 'old' }] });
  }
  await store.recordProbeResult('muse-2', {
    state: 'token_limited',
    tokenLimitResetAt: new Date(time - minute).toISOString(),
    usage: oldUsage,
  });
  await store.recordProbeResult('muse-3', { state: 'healthy', usage: { ...oldUsage, additionalUsedPct: 1 } });
  await store.recordProbeResult('muse-4', { state: 'healthy', usage: oldUsage });

  const checks = [];
  const syncs = [];
  const renewed = { cookies: [{ name: 'sid', value: 'renewed' }] };
  let vpnUp = false;
  let result = { state: 'healthy', usage: { plan: 'Free plan', additionalUsedPct: 0 } };
  const handler = createMuseControlHandler({
    now,
    getMuseConfig: () => ({ enabled: true, periodicCheckIntervalMs: 30 * minute }),
    getMuseStore: () => store,
    getMuseVpnGuard: () => ({
      assertUsEgress() {
        if (!vpnUp) throw new MuseUsVpnUnavailableError('test VPN down');
      },
      statusSnapshot: () => ({}),
    }),
    getMuseTransport: () => ({
      checkSession: async ({ account, renewSession, autoApprove }) => {
        checks.push([account.name, renewSession]);
        assert.equal(autoApprove, false);
        return account.name === 'muse-1' ? { state: 'healthy' } : result;
      },
    }),
    syncToAkta: async ({ workerName, action }) => { syncs.push([workerName, action]); },
  });
  await handler.runPeriodicUsageProbe();
  assert.deepEqual(checks, []);
  assert.deepEqual(store.getPublic('muse-2').lastUsageCheck, {
    result: 'vpn_unavailable', automatic: true, at: new Date(time).toISOString(),
  });
  time += 5 * minute;
  vpnUp = true;
  await handler.runPeriodicUsageProbe();
  assert.deepEqual(checks, [['muse-2', true], ['muse-3', true]]);
  assert.equal(store.getPublic('muse-2').state, 'token_limited');
  assert.equal(store.getPublic('muse-2').usage.weeklyUsedPct, 100);
  assert.equal(store.getPublic('muse-3').usage.weeklyUsedPct, 100);
  assert.equal(store.getPublic('muse-2').lastUsageCheck.result, 'no_reading');
  assert.deepEqual(syncs, []);

  time += 4 * minute;
  await handler.runPeriodicUsageProbe();
  assert.equal(checks.length, 2);

  time += minute;
  result = { state: 'login_required' };
  await handler.runPeriodicUsageProbe();
  assert.equal(store.getPublic('muse-2').state, 'login_required');
  assert.equal(store.getPublic('muse-2').lastUsageCheck.result, 'login_required');
  assert.equal(store.getPublic('muse-2').usage.weeklyUsedPct, 100);

  time += 30 * minute;
  result = {
    state: 'healthy', usage: { weeklyUsedPct: 0, weeklyResetsText: 'Dec 31' }, refreshedSessionBlob: renewed,
  };
  checks.length = 0;
  await handler.runPeriodicUsageProbe();
  assert.deepEqual(checks, [['muse-2', true], ['muse-3', true], ['muse-1', false]]);
  assert.deepEqual(syncs, [['muse-2', 'clear'], ['muse-3', 'clear']]);
  assert.equal(store.getPublic('muse-2').state, 'healthy');
  assert.equal(store.getPublic('muse-2').usage.weeklyUsedPct, 0);
  assert.equal(store.getPublic('muse-2').tokenLimitResetAt, null);
  assert.equal(store.getPublic('muse-2').lastUsageCheck.result, 'read');
  assert.deepEqual(store.getInternalAccount('muse-2').sessionBlob, renewed);
});

test('a late periodic probe cannot overwrite a session just saved by the user', async () => {
  const store = new MuseAccountStore({});
  await store.addAccount({ name: 'muse-1' });
  await store.saveSession('muse-1', { cookies: [{ name: 'sid', value: 'old' }] });
  const manual = { cookies: [{ name: 'sid', value: 'manual' }] };
  const handler = createMuseControlHandler({
    getMuseConfig: () => ({ enabled: true }),
    getMuseStore: () => store,
    getMuseVpnGuard: () => ({ assertUsEgress() {}, statusSnapshot: () => ({}) }),
    getMuseTransport: () => ({
      checkSession: async () => {
        await store.saveSession('muse-1', manual);
        return { state: 'login_required' };
      },
    }),
  });
  await handler.runPeriodicUsageProbe();
  assert.equal(store.getPublic('muse-1').state, 'healthy');
  assert.deepEqual(store.getInternalAccount('muse-1').sessionBlob, manual);
});

test('exposes vmAuthExpiresAt and vmAuthExpiringSoon from hatch_vml cookie without leaking values', async () => {
  const nowMs = Date.parse('2026-12-27T12:00:00Z');
  const store = new MuseAccountStore({ now: () => nowMs });
  await store.addAccount({ name: 'muse-fresh' });
  await store.saveSession('muse-fresh', {
    cookies: [{ name: 'hatch_vml', value: 'secret-tok', domain: '.muse.ai', expires: Math.floor(Date.parse('2026-12-28T22:00:00Z') / 1000) }],
  });
  await store.addAccount({ name: 'muse-soon' });
  await store.saveSession('muse-soon', {
    cookies: [{ name: 'hatch_vml', value: 'secret-tok-2', domain: '.muse.ai', expires: Math.floor(Date.parse('2026-12-27T15:00:00Z') / 1000) }],
  });
  await store.addAccount({ name: 'muse-missing' });
  await store.saveSession('muse-missing', {
    cookies: [{ name: 'hatch_sess', value: 'secret-sess', domain: '.muse.ai', expires: Math.floor(Date.parse('2027-01-26T12:00:00Z') / 1000) }],
  });

  const fresh = store.getPublic('muse-fresh');
  assert.equal(fresh.vmAuthExpiresAt, '2026-12-28T22:00:00.000Z');
  assert.equal(fresh.vmAuthExpiringSoon, false);

  const soon = store.getPublic('muse-soon');
  assert.equal(soon.vmAuthExpiresAt, '2026-12-27T15:00:00.000Z');
  assert.equal(soon.vmAuthExpiringSoon, true);

  const missing = store.getPublic('muse-missing');
  assert.equal(missing.vmAuthExpiresAt, null);
  assert.equal(missing.vmAuthExpiringSoon, true);

  const sanitized = sanitizeMuseForViewer({ accounts: [fresh, soon, missing] }).accounts;
  assert.equal(sanitized[0].vmAuthExpiresAt, '2026-12-28T22:00:00.000Z');
  assert.equal(sanitized[0].vmAuthExpiringSoon, false);
  assert.equal(sanitized[1].vmAuthExpiringSoon, true);
  assert.equal(sanitized[2].vmAuthExpiresAt, null);
  assert.equal(sanitized[2].vmAuthExpiringSoon, true);
});
