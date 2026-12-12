import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createProxyServer } from '../src/server.js';
import { AccountManager } from '../src/account-manager.js';
import { AgyAccountStore, AgyLoginManager, withAccountChooser, parseAgyToken } from '../src/agy-accounts.js';
import { createAgyQuotaCliReader } from '../src/agy-quota-cli.js';

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function agyToken(email, sub = email) {
  return {
    token: { access_token: 'ya29.test', token_type: 'Bearer', refresh_token: `1//refresh-${sub}`, expiry: '2026-09-22T12:00:00Z' },
    auth_method: 'consumer',
    id_token: `h.${b64url({ email, sub })}.s`,
  };
}

// Stand-in for `agy --print`: prints Google's consent URL, reads the code and
// writes AGY's token file into $HOME/.gemini like the real CLI.
function fakeAgy(dir, email, token = agyToken(email)) {
  const script = path.join(dir, 'fake-agy.mjs');
  fs.writeFileSync(script, `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
console.log('Authentication required. Please visit the URL to log in:');
console.log('  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=x&prompt=consent&state=s');
console.log('Or, paste the authorization code here and press Enter:');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (code) => {
  if (code.trim() !== 'good-code-1234567890') {
    console.log('Error: authentication failed: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."');
    process.exit(1);
  }
  fs.mkdirSync(process.env.HOME + '/.gemini/antigravity-cli', { recursive: true });
  fs.writeFileSync(process.env.HOME + '/.gemini/antigravity-cli/antigravity-oauth-token', ${JSON.stringify(JSON.stringify(token))});
  setTimeout(() => process.exit(0), 5000); // AGY goes on to run the prompt
});
`, { mode: 0o755 });
  return script;
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-accounts-test-'));
}

it('reads exact Gemini buckets from an isolated CLI profile and removes that profile', async (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'fake-agy.mjs');
  const homeRecord = path.join(dir, 'home');
  fs.writeFileSync(script, `#!${process.execPath}
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
assert.deepEqual(process.argv.slice(2), ['usage', '--json']);
assert.equal(process.cwd(), process.env.HOME);
const tokenPath = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
assert.equal(fs.statSync(process.env.HOME).mode & 0o777, 0o700);
assert.equal(JSON.parse(fs.readFileSync(tokenPath, 'utf8')).token.access_token, 'ya29.test');
fs.writeFileSync(${JSON.stringify(homeRecord)}, process.env.HOME);
console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ buckets: [
  { id: 'gemini-5h', remaining_fraction: 0, reset_time: '2026-12-05T19:21:48Z' },
  { id: 'gemini-weekly', remaining_fraction: 0.14, reset_time: '1970-01-01T00:00:00Z' },
  { id: '3p-5h', remaining_fraction: 0.5 },
] }] } } }));
`, { mode: 0o755 });
  const readQuota = createAgyQuotaCliReader({ agy: { command: script } });
  assert.deepEqual(await readQuota(agyToken('quota@example.com')), [
    { id: 'gemini-5h', displayName: 'Five Hour Limit Remaining', remainingFraction: 0, resetAt: Date.parse('2026-12-05T19:21:48Z') },
    { id: 'gemini-weekly', displayName: 'Weekly Limit Remaining', remainingFraction: 0.14, resetAt: null },
  ]);
  assert.equal(fs.existsSync(fs.readFileSync(homeRecord, 'utf8')), false);
});

describe('AGY account store', () => {
  it('displays the Ultra variant from the exact tier ID in both public plan readings', (t) => {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const now = 1_800_000_000_000;
    const store = new AgyAccountStore(path.join(dir, 'agy.json'), () => now);
    for (const [tierId, name, displayName] of [
      ['g1-ultra-lite-tier', 'Google AI Ultra', 'Google AI Ultra 5x'],
      ['g1-ultra-tier', 'Google AI Ultra', 'Google AI Ultra 20x'],
      ['unknown-ultra-tier', 'Google AI Ultra', 'Google AI Ultra'],
      ['g1-pro-tier', 'Google AI Pro', 'Google AI Pro'],
    ]) {
      const { id } = store.upsert(agyToken(`${tierId}@example.com`, tierId));
      assert.ok(store.setSubscription(id, { id: tierId, name }));
      assert.equal(store.list().find(a => a.id === id).subscription.name, displayName);

      const credits = [{ type: 'GOOGLE_ONE_AI', amount: '25000' }];
      assert.ok(store.applyDiagnostics(id, store.snapshot(id).version, {
        status: 'available',
        checkedAt: now,
        telemetry: { plan: { observedAt: now, data: { tierId, name, credits } } },
      }));
      const account = store.list({ includeCliQuota: true }).find(a => a.id === id);
      assert.deepEqual(account.subscription, { id: tierId, name: displayName, updatedAt: now });
      assert.deepEqual(account.diagnostics.telemetry.plan.data, { tierId, name: displayName, credits });
      assert.equal(store.catalogAccounts().find(a => a.id === id).subscription.name, name);
    }
  });

  it('keeps the manual CLI reading for display across scheduled checks and drops it at reset', (t) => {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let now = 1_800_000_000_000;
    const store = new AgyAccountStore(path.join(dir, 'agy.json'), () => now);
    const { id } = store.upsert(agyToken('quota@example.com'));
    const weekly = { id: 'gemini-weekly', remainingFraction: 0.4 };
    const fiveHour = { id: 'gemini-5h', remainingFraction: 0.8, resetAt: now + 60_000 };
    const apply = (cliQuota, quota = [weekly]) => store.applyDiagnostics(id, store.snapshot(id).version, {
      status: 'available', checkedAt: now,
      telemetry: {
        plan: { observedAt: now, data: { tierId: 'g1-ultra-tier', projectId: 'project' } },
        ...(quota ? { quotaSummary: { observedAt: now, data: quota } } : {}),
        ...(cliQuota ? { cliQuota } : {}),
      },
    });
    const buckets = (includeCliQuota = true) => store.list({ includeCliQuota })[0].diagnostics.telemetry.quotaSummary.data;
    const expected = { ...fiveHour, source: 'cli', observedAt: now, stale: false };
    assert.ok(apply({ observedAt: now, data: [fiveHour] }));
    assert.deepEqual(buckets(), [weekly, expected]);
    assert.deepEqual(buckets(false), [weekly]);
    now += 1_000;
    assert.ok(apply(null));
    assert.deepEqual(buckets(), [weekly, expected]);
    assert.ok(apply(null, [weekly, { ...fiveHour, remainingFraction: 0.1 }]));
    assert.equal(buckets()[1].remainingFraction, 0.1);
    assert.ok(apply(null, null));
    assert.deepEqual(buckets(), [weekly, expected]);
    now = fiveHour.resetAt;
    assert.equal(buckets().some(bucket => bucket.source === 'cli'), false);
    assert.equal(store.list({ includeCliQuota: true })[0].diagnostics.telemetry.cliQuota, undefined);
  });

  it('discards a late CLI reading after the same account changed plan', (t) => {
    const dir = tmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const now = 1_800_000_000_000;
    const store = new AgyAccountStore(path.join(dir, 'agy.json'), () => now);
    const { id } = store.upsert(agyToken('quota@example.com'));
    const snapshot = store.snapshot(id);
    const newerPlan = { tierId: 'g1-pro-tier', projectId: 'new-project' };
    assert.ok(store.setSubscription(id, { id: newerPlan.tierId, name: 'Google AI Pro' }, newerPlan));
    assert.ok(store.applyDiagnostics(id, snapshot.version, {
      status: 'available', checkedAt: now,
      telemetry: {
        plan: { observedAt: now - 1_000, data: { tierId: 'g1-ultra-tier', projectId: 'old-project' } },
        cliQuota: { observedAt: now, data: [{ id: 'gemini-5h', remainingFraction: 0.8 }] },
      },
    }));
    assert.equal(store.list()[0].diagnostics.telemetry.cliQuota, undefined);
  });

  it('stores accounts privately and never lists their tokens', () => {
    const dir = tmpDir();
    const store = new AgyAccountStore(path.join(dir, 'agy.json'));
    const a = store.upsert(JSON.stringify(agyToken('A@example.com', 'sub-a')));
    assert.equal(a.email, 'a@example.com');
    assert.equal(fs.statSync(store.path).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(store.list()).includes('refresh'), 'list() leaks no token');
    // Logging the same account in again refreshes it instead of adding a copy.
    store.upsert(agyToken('a@example.com', 'sub-a'));
    assert.equal(store.list().length, 1);
    assert.throws(() => store.upsert({ token: {} }), /refresh token/);
    assert.throws(() => parseAgyToken({ token: { refresh_token: 'x' }, id_token: 'bad' }), /e-mail/);
  });

  it('a check showing quota in every window lifts a stale account-wide station block', () => {
    const store = new AgyAccountStore(path.join(tmpDir(), 'agy.json'));
    const { id } = store.upsert(JSON.stringify(agyToken('s@example.com', 'sub-s')));
    const apply = (at, fractions) => store.applyDiagnostics(id, store.snapshot(id).version, {
      status: 'available', checkedAt: at,
      telemetry: { quotaSummary: { observedAt: at, data: fractions.map((f, i) => ({ id: `w${i}`, remainingFraction: f, resetAt: null })) } },
    });
    const blocked = () => store.list().find(a => a.id === id).quotaUntil;
    store.markQuota(id, 3600, 'AGY quota exhausted');
    assert.ok(blocked());
    apply(Date.now() - 3600_000, [1, 1]); // older than the block: ignored
    assert.ok(blocked());
    apply(Date.now() + 1000, [1, 0]); // one window empty: block stays
    assert.ok(blocked());
    apply(Date.now() + 2000, [1, 0.4]);
    assert.equal(blocked(), null);
  });

  it('stores per-model usage reported by a station, keeping the most spent duplicate', () => {
    const store = new AgyAccountStore(path.join(tmpDir(), 'agy.json'));
    store.upsert(agyToken('a@example.com'));
    const ok = store.setUsage('A@example.com', [
      { label: 'Gemini Pro', remaining: 0.8, resetAt: 1000 },
      { label: 'Gemini Pro', remaining: 0.3, resetAt: 2000 },
      { label: 'bad', remaining: 'x' },
      { label: 'Over', remaining: 5 },
    ]);
    assert.equal(ok, true);
    const usage = store.list()[0].usage;
    assert.deepEqual(usage.models.map(m => [m.label, m.remaining]), [['Gemini Pro', 0.3], ['Over', 1]]);
    assert.equal(store.setUsage('nobody@example.com', []), false);
  });

  it('renames profiles without changing identity, routing or credentials', () => {
    const store = new AgyAccountStore(path.join(tmpDir(), 'agy.json'));
    const original = agyToken('a@example.com');
    const a = store.upsert(original);
    store.pin(a.id);
    assert.equal(store.rename(a.id, '  Prywatne Pro  '), true);
    assert.equal(new AgyAccountStore(store.path).list()[0].name, 'Prywatne Pro');
    assert.equal(store.list()[0].email, a.email);
    assert.equal(store.pick().id, a.id);
    assert.deepEqual(store.credentialFor('test').token, original);
    // Renewing the login preserves the custom profile name.
    store.upsert(original);
    assert.equal(store.list()[0].name, 'Prywatne Pro');
    assert.equal(store.rename(a.id, 'x'.repeat(101)), false);
    assert.equal(store.rename(a.id, {}), false);
    assert.equal(store.rename('missing', 'x'), false);
    assert.equal(store.rename(a.id, '  '), true);
    assert.equal(store.list()[0].name, null);
  });

  it('rotates to the next free account when a quota is spent', () => {
    let now = 1_000_000;
    const store = new AgyAccountStore(path.join(tmpDir(), 'agy.json'), () => now);
    const a = store.upsert(agyToken('a@example.com'));
    const b = store.upsert(agyToken('b@example.com'));
    assert.equal(store.credentialFor('1dtl1').account.id, a.id);
    const next = store.reportQuota('1dtl1', a.id, 3600, 'Individual quota reached. Resets in 1h.');
    assert.equal(next.account.id, b.id);
    assert.ok(next.token.token.refresh_token.includes('b@example.com'));
    assert.ok(store.list()[0].quotaUntil > now);
    assert.deepEqual(store.list()[1].usedBy, ['1dtl1']);
    // A station keeps its current account while it is free.
    now += 3601 * 1000;
    assert.equal(store.credentialFor('1dtl1', b.id).account.id, b.id);
    assert.equal(store.credentialFor('other').account.id, a.id);
    // Every account spent: nothing to hand out.
    store.reportQuota('x', a.id, 60);
    store.reportQuota('x', b.id, 60);
    assert.equal(store.credentialFor('x'), null);
  });

  it('select() deprioritizes accounts with active modelQuotas or measured 0% Gemini windows and falls back when all are partially blocked', () => {
    let now = 2_000_000;
    const store = new AgyAccountStore(path.join(tmpDir(), 'agy.json'), () => now);
    const a = store.upsert(agyToken('a@example.com'));
    const b = store.upsert(agyToken('b@example.com'));
    store.pin(a.id);

    // Per-model 429 on pinned account A routes stations to healthy account B.
    store.markQuota(a.id, 600, 'AGY quota exhausted', 'gemini-4-hydrogen-high');
    assert.equal(store.credentialFor('host-1', a.id).account.id, b.id);

    // If B also gets a per-model block, select() falls back to available pinned A rather than 404.
    store.markQuota(b.id, 600, 'AGY quota exhausted', 'gemini-4-hydrogen-high');
    assert.equal(store.credentialFor('host-1', a.id).account.id, a.id);

    // Clear modelQuotas; measured 0% Gemini 5h CLI quota on A routes stations to B.
    now += 700_000;
    assert.equal(store.credentialFor('host-1').account.id, a.id);
    const snapA = store.snapshot(a.id);
    store.applyDiagnostics(a.id, snapA.version, {
      status: 'available',
      checkedAt: now,
      checks: {},
      telemetry: {
        quotaSummary: { observedAt: now, data: [{ id: '3p-5h', groupName: 'Claude/GPT', remainingFraction: 1, resetAt: now + 3_600_000 }] },
        cliQuota: { observedAt: now, data: [{ id: 'gemini-5h', remainingFraction: 0, resetAt: now + 3_600_000 }] },
      },
    });
    assert.equal(store.credentialFor('host-1', a.id).account.id, b.id);

    // 0% on Claude/GPT (3p) alone does NOT mark Gemini exhausted.
    const snapB = store.snapshot(b.id);
    store.applyDiagnostics(b.id, snapB.version, {
      status: 'available',
      checkedAt: now,
      checks: {},
      telemetry: {
        quotaSummary: { observedAt: now, data: [{ id: '3p-5h', groupName: 'Claude/GPT', remainingFraction: 0, resetAt: now + 3_600_000 }] },
      },
    });
    assert.equal(store.credentialFor('host-1', a.id).account.id, b.id);

    // Once A's 5h window resets, pinned A is selected again.
    now += 3_601_000;
    assert.equal(store.credentialFor('host-1', b.id).account.id, a.id);

    // Fresh 0% cliQuota must still deprioritize A even when outer quotaSummary is stale.
    store.applyDiagnostics(a.id, store.snapshot(a.id).version, {
      status: 'available',
      checkedAt: now,
      checks: {},
      telemetry: {
        quotaSummary: { observedAt: now - 2_000_000, stale: true, data: [{ id: '3p-5h', groupName: 'Claude/GPT', remainingFraction: 1, resetAt: now + 3_600_000 }] },
        cliQuota: { observedAt: now, data: [{ id: 'gemini-5h', remainingFraction: 0, resetAt: now + 3_600_000 }] },
      },
    });
    assert.equal(store.credentialFor('host-1', a.id).account.id, b.id);

    // Fresh 0% in diagnostics.telemetry.models deprioritizes A when quotaSummary omits Gemini.
    now += 3_700_000;
    store.applyDiagnostics(a.id, store.snapshot(a.id).version, {
      status: 'available',
      checkedAt: now,
      checks: {},
      telemetry: {
        quotaSummary: { observedAt: now, data: [{ id: '3p-5h', groupName: 'Claude/GPT', remainingFraction: 1, resetAt: now + 3_600_000 }] },
        models: { observedAt: now, data: [{ id: 'gemini-4-hydrogen-high', remainingFraction: 0, resetAt: now + 3_600_000 }] },
      },
    });
    assert.equal(store.credentialFor('host-1', a.id).account.id, b.id);

    // Older 0% in a.usage.models does NOT override a newer fresh quotaSummary showing Gemini > 0%.
    store.setUsage(a.id, [{ label: 'gemini-4-hydrogen-high', remaining: 0, resetAt: now + 3_600_000 }]);
    now += 5_000;
    store.applyDiagnostics(a.id, store.snapshot(a.id).version, {
      status: 'available',
      checkedAt: now,
      checks: {},
      telemetry: {
        quotaSummary: { observedAt: now, data: [{ id: 'gemini-5h', groupName: 'Gemini', remainingFraction: 0.9, resetAt: now + 3_600_000 }] },
      },
    });
    assert.equal(store.credentialFor('host-1', b.id).account.id, a.id);
  });

  it('honours pin, enable and order', () => {
    const store = new AgyAccountStore(path.join(tmpDir(), 'agy.json'));
    const a = store.upsert(agyToken('a@example.com'));
    const b = store.upsert(agyToken('b@example.com'));
    assert.ok(store.pin(b.id));
    assert.equal(store.credentialFor('s', a.id).account.id, b.id, 'pinned wins over current');
    store.setEnabled(b.id, false);
    assert.equal(store.credentialFor('s').account.id, a.id, 'a disabled pin is skipped');
    store.pin(null);
    store.setEnabled(b.id, true);
    store.reorder([b.id, a.id]);
    assert.equal(store.credentialFor('new').account.id, b.id);
    assert.ok(store.remove(b.id));
    assert.equal(store.list().length, 1);
    assert.equal(store.pin('missing'), false);
  });

  it('a failing deferred stats save is logged briefly and never thrown into the process', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const warn = mock.method(console, 'warn', () => {});
    try {
      const dir = tmpDir();
      let now = 1000;
      const store = new AgyAccountStore(path.join(dir, 'agy.json'), () => now);
      const a = store.upsert(agyToken('a@example.com'));
      store._save = () => { throw Object.assign(new Error(`EACCES: permission denied, open '${dir}/agy.json.tmp'`), { code: 'EACCES' }); };
      assert.equal(store.recordRequest(a.id, { inputTokens: 1, outputTokens: 2 }), true);
      assert.doesNotThrow(() => mock.timers.tick(10_000));
      assert.equal(warn.mock.callCount(), 1);
      const logged = warn.mock.calls[0].arguments.join(' ');
      assert.match(logged, /AGY stats save failed: EACCES/);
      assert.ok(!logged.includes(dir), 'no path in the log line');
      assert.equal(store.statsSaveTimer, null, 'a later request can schedule the next save');
    } finally {
      warn.mock.restore();
      mock.timers.reset();
    }
  });

  it('asks Google for the account chooser', () => {
    const url = withAccountChooser('https://accounts.google.com/o/oauth2/auth?prompt=consent&state=s');
    assert.equal(new URL(url).searchParams.get('prompt'), 'select_account consent');
    assert.equal(new URL(url).searchParams.get('state'), 's');
  });
});

describe('AGY login through AGY itself', () => {
  for (const usePty of [true, false]) {
    it(`adds an account from the authorization code (${usePty ? 'pty via script' : 'pipes'})`, async () => {
      const dir = tmpDir();
      const store = new AgyAccountStore(path.join(dir, 'agy.json'));
      const logins = new AgyLoginManager({ command: fakeAgy(dir, 'new@example.com'), store, usePty });
      const started = await logins.start();
      assert.match(started.url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
      assert.equal(new URL(started.url).searchParams.get('prompt'), 'select_account consent');
      const account = await logins.submit(started.loginId, 'good-code-1234567890');
      assert.equal(account.email, 'new@example.com');
      assert.equal(store.list().length, 1);
      await assert.rejects(logins.submit(started.loginId, 'good-code-1234567890'), /ended/);
    });
  }

  for (const usePty of [true, false]) {
    it(`accepts AGY 1.4.6 identity without a JWT (${usePty ? 'pty' : 'pipes'})`, async () => {
      const dir = tmpDir();
      const store = new AgyAccountStore(path.join(dir, 'agy.json'));
      const original = store.upsert(agyToken('new@example.com'));
      store.pin(original.id);
      const token = { token: { refresh_token: 'fresh', access_token: 'access' }, id_token_email: 'New@Example.com', auth_method: 'consumer' };
      const logins = new AgyLoginManager({ command: fakeAgy(dir, 'new@example.com', token), store, usePty });
      const started = await logins.start();
      const home = logins.logins.get(started.loginId).home;
      const result = await logins.submit(started.loginId, 'good-code-1234567890');
      assert.equal(result.email, 'new@example.com');
      assert.equal(result.id, original.id);
      assert.equal(store.list().length, 1);
      assert.equal(store.data.pinned, original.id);
      assert.ok(!fs.existsSync(home));
      const reopened = new AgyAccountStore(store.path);
      assert.equal(reopened.list()[0].id, original.id);
      assert.deepEqual(reopened._find(original.id).token, token);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  }

  it('reports a wrong code and refuses junk before it reaches AGY', async () => {
    const dir = tmpDir();
    const store = new AgyAccountStore(path.join(dir, 'agy.json'));
    const logins = new AgyLoginManager({ command: fakeAgy(dir, 'x@example.com'), store, usePty: false });
    const first = await logins.start();
    await assert.rejects(logins.submit(first.loginId, 'bad\ncode'), /authorization code/);
    await assert.rejects(logins.submit(first.loginId, 'wrong-code-1234567890'), /invalid_grant/);
    assert.equal(store.list().length, 0);
  });

  it('leaves no AGY process behind when a login is cancelled (pty)', async () => {
    const dir = tmpDir();
    const store = new AgyAccountStore(path.join(dir, 'agy.json'));
    const command = fakeAgy(dir, 'z@example.com');
    const logins = new AgyLoginManager({ command, store, usePty: true });
    const started = await logins.start();
    const { execFileSync } = await import('node:child_process');
    const running = () => {
      try { return execFileSync('pgrep', ['-f', command]).toString().trim().split('\n').filter(Boolean).length; } catch { return 0; }
    };
    assert.ok(running() >= 1, 'fake AGY runs under script');
    logins.cancel(started.loginId);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(running(), 0, 'AGY was killed with script, not orphaned');
  });

  it('checks one code per login at a time', async () => {
    const dir = tmpDir();
    const store = new AgyAccountStore(path.join(dir, 'agy.json'));
    const logins = new AgyLoginManager({ command: fakeAgy(dir, 'w@example.com'), store, usePty: false });
    const started = await logins.start();
    const first = logins.submit(started.loginId, 'good-code-1234567890');
    await assert.rejects(logins.submit(started.loginId, 'good-code-1234567890'), /already being checked/);
    assert.equal((await first).email, 'w@example.com');
  });

  it('removes the throwaway HOME after the login', async () => {
    const dir = tmpDir();
    const store = new AgyAccountStore(path.join(dir, 'agy.json'));
    const logins = new AgyLoginManager({ command: fakeAgy(dir, 'y@example.com'), store, usePty: false });
    const started = await logins.start();
    const home = logins.logins.get(started.loginId).home;
    assert.ok(fs.existsSync(home));
    await logins.submit(started.loginId, 'good-code-1234567890');
    assert.ok(!fs.existsSync(home));
  });
});

describe('AGY routes on the proxy', () => {
  let server, base, dir;
  const admin = 'tc-admin-key';
  const station = 'tc-station-1dtl1';
  const restricted = 'tc-restricted';

  before(async () => {
    dir = tmpDir();
    const config = {
      proxy: {
        apiKey: admin,
        clientKeys: [
          { name: '1dtl1', key: station, allowCredentialRelay: true },
          { name: 'api-only', key: 'tc-api-only' },
          { name: 'limited', key: restricted, allowedModels: ['claude-haiku-4-5-20251001'] },
        ],
      },
      agy: { command: fakeAgy(dir, 'route@example.com'), accountsPath: path.join(dir, 'agy.json') },
    };
    server = createProxyServer(new AccountManager([], 0.98), config, {
      // Fakes keep the catalog and worker pool away from ~/.config/agy-homes and the real agy.
      agyPool: { busy: () => 0, ensureHome: () => dir, acquire: async () => { throw new Error('no workers in this test'); }, stopAll() {} },
      agyModels: { list: async () => [], resolveAlias: () => null },
      agySubscriptionRefresh: async () => ({ ok: true }),
    }, null, null, null);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  const call = (p, key, body) => fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  it('keeps account management for the administrator', async () => {
    assert.equal((await call('/api/agy/accounts', station)).status, 403);
    const res = await call('/api/agy/accounts', admin);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).accounts, []);
  });

  it('logs an account in from the dashboard and hands it to a station', async () => {
    const start = await (await call('/api/agy/login/start', admin, {})).json();
    assert.ok(start.ok, JSON.stringify(start));
    const submit = await (await call('/api/agy/login/submit', admin, { loginId: start.loginId, code: 'good-code-1234567890' })).json();
    assert.equal(submit.account.email, 'route@example.com');

    const listed = await (await call('/api/agy/accounts', admin)).json();
    assert.ok(!JSON.stringify(listed).includes('refresh'), 'dashboard never sees tokens');

    const cred = await call('/agy/credential', station);
    assert.equal(cred.status, 200);
    const body = await cred.json();
    assert.equal(body.account.email, 'route@example.com');
    assert.ok(body.token.token.refresh_token);

    const after = await (await call('/api/agy/accounts', admin)).json();
    assert.deepEqual(after.accounts[0].usedBy, ['1dtl1']);
  });

  it('refuses credentials to restricted or missing keys', async () => {
    assert.equal((await call('/agy/credential', restricted)).status, 403);
    assert.equal((await call('/agy/credential', null)).status, 401);
    assert.equal((await call('/agy/credential', 'tc-wrong')).status, 401);
    assert.equal((await call('/agy/credential', 'tc-api-only')).status, 403);
  });

  it('accepts station subscription reports but restricts refresh to administrators', async () => {
    const [account] = (await (await call('/api/agy/accounts', admin)).json()).accounts;
    const report = { accountId: account.id, models: [], subscription: { id: 'g1-pro-tier', name: 'Google AI Pro', token: 'must-not-leak' } };
    assert.equal((await call('/agy/usage', restricted, report)).status, 403);
    assert.equal((await call('/agy/usage', station, report)).status, 200);
    const listed = await (await call('/api/agy/accounts', admin)).json();
    assert.deepEqual(listed.accounts[0].subscription.id, 'g1-pro-tier');
    assert.ok(!JSON.stringify(listed).includes('must-not-leak'));
    assert.equal((await call('/api/agy/accounts/subscription', station, { id: account.id })).status, 403);
    assert.equal((await call('/api/agy/accounts/subscription', admin, { id: 'missing' })).status, 404);
    assert.equal((await (await call('/api/agy/accounts/subscription', admin, { id: account.id })).json()).ok, true);
  });

  it('allows only administrators to edit a Google profile name', async () => {
    const [account] = (await (await call('/api/agy/accounts', admin)).json()).accounts;
    const body = { id: account.id, name: 'Praca Ultra' };
    assert.equal((await call('/api/agy/accounts/rename', station, body)).status, 403);
    assert.equal((await call('/api/agy/accounts/rename', admin, { id: account.id, name: {} })).status, 400);
    assert.equal((await call('/api/agy/accounts/rename', admin, { id: 'missing', name: 'X' })).status, 404);
    assert.equal((await call('/api/agy/accounts/rename', admin, body)).status, 200);
    const [renamed] = (await (await call('/api/agy/accounts', admin)).json()).accounts;
    assert.equal(renamed.name, body.name);
    assert.equal(renamed.id, account.id);
    assert.equal(renamed.email, account.email);
  });

  it('rotates when a station reports a spent quota', async () => {
    const accounts = (await (await call('/api/agy/accounts', admin)).json()).accounts;
    const res = await call('/agy/quota', station, { accountId: accounts[0].id, resetSeconds: 3600, message: 'Individual quota reached.' });
    assert.equal(res.status, 404, 'only one account, now spent');
    const listed = (await (await call('/api/agy/accounts', admin)).json()).accounts;
    assert.ok(listed[0].quotaUntil);
    assert.equal((await call('/api/agy/accounts/clear-quota', admin, { id: listed[0].id })).status, 200);
    assert.equal((await call('/agy/credential', station)).status, 200);
  });
});

describe('AGY accounts in the dashboard', () => {
  it('has the AGY section and the login dialog', async () => {
    const { renderDashboardHtml } = await import('../src/dashboard.js');
    const html = renderDashboardHtml();
    for (const id of ['colAgy', 'listAgy', 'btnAgyLogin', 'modalAgyLogin', 'agyLoginLink', 'agyLoginCode', 'btnAgySubmitCode', 'agyLoginCountdown', 'btnAgyNewLink']) {
      assert.ok(html.includes(`id="${id}"`), `${id} present`);
    }
    assert.ok(html.includes("'/agent-lb/api/agy/login/start'"));
    // The account list is built with textContent, never innerHTML, so an e-mail cannot inject markup.
    const agyJs = html.slice(html.indexOf('function renderAgyAccounts'), html.indexOf('function agyEl'));
    assert.ok(agyJs.length > 0 && !agyJs.includes('innerHTML'));
  });
});

describe('AGY account cards: stats, busy and the Test button', () => {
  let server, base, dir, store, workers, hits, acquired, released, catalogMode;
  const admin = 'tc-admin-key';
  const station = 'tc-station-card';
  let idA, idB;

  const listen = (handler) => new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const call = (p, key, body) => fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const sse = (events) => (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      hits.push({ port: req.socket.localPort, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events);
    });
  };
  const OK_STREAM = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\ndata: [DONE]\n\n';

  before(async () => {
    dir = tmpDir();
    hits = []; acquired = []; released = []; catalogMode = 'ok';
    store = new AgyAccountStore(path.join(dir, 'agy.json'));
    idA = store.upsert(JSON.stringify(agyToken('a@example.com', 'sub-a'))).id;
    idB = store.upsert(JSON.stringify(agyToken('b@example.com', 'sub-b'))).id;
    store.recordRequest(idA, { inputTokens: 10, outputTokens: 5 });
    workers = { [idA]: await listen(sse(OK_STREAM)), [idB]: await listen(sse(OK_STREAM)) };
    const active = new Map();
    const pool = {
      busy: (id) => active.get(id) || 0,
      ensureHome: () => dir,
      stopAll() {},
      async acquire(id) {
        acquired.push(id);
        active.set(id, (active.get(id) || 0) + 1);
        return { port: workers[id].address().port, token: `worker-secret-${id}`, release: () => { released.push(id); active.set(id, active.get(id) - 1); } };
      },
    };
    const agyModels = {
      async list() {
        if (catalogMode === 'fail') throw new Error('agy models failed');
        return [{ id: 'gemini-x-high', name: 'X High' }, { id: 'gemini-x-low', name: 'X Low' }];
      },
      resolveAlias: (m) => m,
    };
    const config = { proxy: { apiKey: admin, clientKeys: [{ name: 'st', key: station }] }, agy: { accountsPath: path.join(dir, 'agy.json') } };
    server = createProxyServer(new AccountManager([], 0.98), config, { agyStore: store, agyPool: pool, agyModels }, null, null, null);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const w of Object.values(workers)) await new Promise((resolve) => { w.closeAllConnections?.(); w.close(resolve); });
  });

  it('lists stats, busy and the model ids without any token or seededAt', async () => {
    const body = await (await call('/api/agy/accounts', admin)).json();
    assert.equal(body.ok, true);
    const a = body.accounts.find((x) => x.id === idA);
    assert.deepEqual({ requests: a.stats.requests, in: a.stats.inputTokens, out: a.stats.outputTokens }, { requests: 1, in: 10, out: 5 });
    assert.equal(a.busy, 0);
    assert.deepEqual(body.models, ['gemini-x-high', 'gemini-x-low']);
    const text = JSON.stringify(body);
    assert.ok(!/refresh|ya29|seededAt|worker-secret/.test(text), 'no token material or seededAt in the list');
  });

  it('keeps the list working when the model catalog fails', async () => {
    catalogMode = 'fail';
    try {
      const res = await call('/api/agy/accounts', admin);
      assert.equal(res.status, 200);
      assert.equal((await res.json()).accounts.length, 2);
    } finally { catalogMode = 'ok'; }
  });

  it('tests only the chosen account on the first -low model and never leaks the worker token', async () => {
    hits.length = 0; acquired.length = 0; released.length = 0;
    const res = await call('/api/agy/accounts/test', admin, { id: idB });
    assert.equal(res.status, 200);
    const text = await res.text();
    const out = JSON.parse(text);
    assert.equal(out.ok, true);
    assert.equal(out.model, 'gemini-x-low');
    const listed = await (await call('/api/agy/accounts', admin)).json();
    assert.equal(listed.events.at(-1).accountId, idB);
    assert.equal(listed.events.at(-1).outcome, 'success');
    const reloaded = new AgyAccountStore(path.join(dir, 'agy.json'));
    assert.equal(reloaded.data.events.at(-1).outcome, 'success');
    assert.equal(typeof out.ms, 'number');
    assert.ok(!text.includes('worker-secret'), 'worker token is not returned');
    assert.deepEqual(acquired, [idB]);
    assert.deepEqual(released, [idB]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].port, workers[idB].address().port);
    assert.equal(hits[0].auth, `Bearer worker-secret-${idB}`);
    assert.equal(hits[0].body.model, 'gemini-x-low');
    assert.match(JSON.stringify(hits[0].body.messages), /Odpowiedz jednym słowem: OK/);
    // Test neither reorders nor pins.
    const after = await (await call('/api/agy/accounts', admin)).json();
    assert.deepEqual(after.accounts.map((x) => x.id), [idA, idB]);
    assert.equal(after.pinned, null);
  });

  it('reports an in-band SSE error event as a failure and still releases once', async () => {
    const original = workers[idA];
    workers[idA] = await listen(sse('data: {"error":{"message":"model overloaded worker-secret-leak"}}\n\n'));
    acquired.length = 0; released.length = 0;
    try {
      const out = await (await call('/api/agy/accounts/test', admin, { id: idA })).json();
      assert.equal(out.ok, false);
      assert.match(out.error, /overloaded/);
      const listed = await (await call('/api/agy/accounts', admin)).json();
      assert.equal(listed.events.at(-1).outcome, 'test_failed');
      assert.equal(new AgyAccountStore(path.join(dir, 'agy.json')).data.events.at(-1).outcome, 'test_failed');
      assert.ok(!JSON.stringify(listed.events).includes('worker-secret'));
      assert.deepEqual(acquired, [idA]);
      assert.deepEqual(released, [idA]);
    } finally {
      await new Promise((resolve) => workers[idA].close(resolve));
      workers[idA] = original;
    }
  });

  it('reports a dead worker as an error, releases once, and does not leak the token', async () => {
    const original = workers[idA];
    const dead = await listen(() => {});
    const port = dead.address().port;
    await new Promise((resolve) => dead.close(resolve));
    workers[idA] = { address: () => ({ port }) };
    acquired.length = 0; released.length = 0;
    try {
      const res = await call('/api/agy/accounts/test', admin, { id: idA });
      const text = await res.text();
      const out = JSON.parse(text);
      assert.equal(out.ok, false);
      assert.ok(out.error);
      assert.ok(!text.includes('worker-secret'));
      assert.deepEqual(released, [idA]);
    } finally { workers[idA] = original; }
  });

  it('refuses a disabled or quota-spent account without touching any worker', async () => {
    acquired.length = 0; released.length = 0;
    store.setEnabled(idA, false);
    let out = await (await call('/api/agy/accounts/test', admin, { id: idA })).json();
    assert.equal(out.ok, false);
    assert.match(out.error, /wyłączone|disabled/i);
    store.setEnabled(idA, true);
    store.markQuota(idA, 3600, 'AGY quota exhausted');
    out = await (await call('/api/agy/accounts/test', admin, { id: idA })).json();
    assert.equal(out.ok, false);
    assert.match(out.error, /limit|quota/i);
    store.clearQuota(idA);
    assert.deepEqual(acquired, [], 'no other account or worker was used');
  });

  it('reports a catalog failure as a test error only', async () => {
    catalogMode = 'fail';
    try {
      const out = await (await call('/api/agy/accounts/test', admin, { id: idB })).json();
      assert.equal(out.ok, false);
      assert.ok(out.error);
    } finally { catalogMode = 'ok'; }
  });

  it('rejects unknown ids and non-administrators', async () => {
    assert.equal((await call('/api/agy/accounts/test', admin, { id: 'nope' })).status, 404);
    assert.equal((await call('/api/agy/accounts/test', admin, {})).status, 400);
    assert.equal((await call('/api/agy/accounts/test', station, { id: idA })).status, 403);
  });
});

describe('AGY test isolation: no default config, accounts or homes are touched', () => {
  const savedEnv = {};
  let sandboxHome, dir, server, base;

  // A stand-in for `agy models` that records that it ran and which HOME it got.
  function modelsAgy(file, log) {
    fs.writeFileSync(file, `#!${process.execPath}
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(log)}, process.env.HOME + '\\n');
console.log('gemini-fake-low\\tFake Low');
`, { mode: 0o755 });
    return file;
  }

  async function start(accounts) {
    dir = tmpDir();
    const accountsPath = path.join(dir, 'agy.json');
    const log = path.join(dir, 'agy-calls.log');
    const store = new AgyAccountStore(accountsPath);
    for (const email of accounts) store.upsert(JSON.stringify(agyToken(email, email)));
    // The sandbox HOME stands in for the real one: anything written there is a leak.
    sandboxHome = tmpDir();
    for (const k of ['HOME', 'XDG_CONFIG_HOME', 'AGENT_LB_CONFIG', 'AGENTLB_CONFIG', 'CLAUDE_LB_CONFIG']) savedEnv[k] = process.env[k];
    process.env.HOME = sandboxHome;
    delete process.env.XDG_CONFIG_HOME; delete process.env.AGENT_LB_CONFIG; delete process.env.AGENTLB_CONFIG; delete process.env.CLAUDE_LB_CONFIG;
    const config = { proxy: { apiKey: 'tc-iso', trustLoopback: false, trustTailnet: false }, agy: { accountsPath, command: modelsAgy(path.join(dir, 'models-agy.mjs'), log) } };
    server = createProxyServer(new AccountManager([], 0.98), config, {}, null, null, null);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    return { log, accountsPath };
  }

  async function stop() {
    await new Promise((resolve) => server.close(resolve));
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }

  it('keeps homes next to the configured accounts file and never under the real HOME', async () => {
    const { log, accountsPath } = await start(['iso@example.com']);
    try {
      const res = await fetch(`${base}/v1/models`, { headers: { 'x-api-key': 'tc-iso' } });
      assert.equal(res.status, 200);
      assert.ok((await res.json()).data.some((m) => m.id === 'gemini-fake-low'));
      const homes = path.join(path.dirname(accountsPath), 'agy-homes');
      const entries = fs.readdirSync(homes);
      assert.equal(entries.length, 1, 'the account home is created beside the accounts file');
      assert.ok(fs.existsSync(path.join(homes, entries[0], '.gemini', 'antigravity-cli', 'antigravity-oauth-token')));
      assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [path.join(homes, entries[0])], 'agy models ran with the isolated HOME');
      assert.deepEqual(fs.readdirSync(sandboxHome), [], 'nothing was written under the default HOME/.config');
    } finally { await stop(); }
  });

  it('spawns nothing and seeds nothing while the store has no account', async () => {
    const { log, accountsPath } = await start([]);
    try {
      const res = await fetch(`${base}/v1/models`, { headers: { 'x-api-key': 'tc-iso' } });
      assert.equal(res.status, 200);
      assert.ok(!fs.existsSync(log), 'agy was never started');
      assert.ok(!fs.existsSync(path.join(path.dirname(accountsPath), 'agy-homes')), 'no home was created');
      assert.deepEqual(fs.readdirSync(sandboxHome), []);
    } finally { await stop(); }
  });

  it('honors an explicit config.agy.homesDir', async () => {
    const { resolveAgyHomesDir } = await import('../src/agy-workers.js');
    assert.equal(resolveAgyHomesDir({ agy: { accountsPath: '/x/y/agy.json' } }), '/x/y/agy-homes');
    assert.equal(resolveAgyHomesDir({ agy: { accountsPath: '/x/y/agy.json', homesDir: '/h' } }), '/h');
  });
});

describe('testAgyAccount acquire timeout', () => {
  const fakeStore = { list: () => [{ id: 'a', enabled: true, quotaUntil: null }] };
  const fakeCatalog = { list: async () => [{ id: 'gemini-x-low' }] };
  let listener;
  before(async () => {
    // In production the HTTP listener keeps the loop alive while unref'd timeouts run.
    listener = http.createServer();
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  });
  after(async () => { await new Promise(resolve => listener.close(resolve)); });

  it('gives up on a hanging acquire after the timeout and returns an error', async () => {
    const { testAgyAccount } = await import('../src/agy-gateway.js');
    const pool = { acquire: () => new Promise(() => {}) };
    const started = Date.now();
    const out = await testAgyAccount({ store: fakeStore, pool, catalog: fakeCatalog, id: 'a', timeoutMs: 50 });
    assert.equal(out.ok, false);
    assert.match(out.error, /timeout/i);
    assert.ok(Date.now() - started < 2000);
  });

  it('releases a lease that arrives after the timeout', async () => {
    const { testAgyAccount } = await import('../src/agy-gateway.js');
    let release = 0;
    const pool = { acquire: () => new Promise((resolve) => setTimeout(() => resolve({ port: 1, token: 't', release: () => { release++; } }), 120)) };
    const out = await testAgyAccount({ store: fakeStore, pool, catalog: fakeCatalog, id: 'a', timeoutMs: 40 });
    assert.equal(out.ok, false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(release, 1);
  });
});


describe('AGY token identity compatibility', () => {
  it('preserves identity across modern/legacy updates and refuses different subjects', () => {
    const dir = tmpDir();
    try {
      const store = new AgyAccountStore(path.join(dir, 'agy.json'));
      const modern = { token: { refresh_token: 'x' }, id_token_email: 'a@example.com' };
      const first = store.upsert(modern);
      store.rename(first.id, 'Profile');
      store.pin(first.id);
      const legacy = store.upsert(agyToken('a@example.com', 'subject-A'));
      assert.equal(legacy.id, first.id);
      const before = fs.readFileSync(store.path, 'utf8');
      assert.throws(() => store.upsert(agyToken('a@example.com', 'subject-B')), /subject mismatch/);
      assert.equal(fs.readFileSync(store.path, 'utf8'), before);
      assert.equal(store.list().length, 1);
      assert.equal(store.list()[0].name, 'Profile');
      assert.equal(store.data.pinned, first.id);
      assert.equal(new AgyAccountStore(store.path).list()[0].id, first.id);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('accepts legacy JWT and new remembered identity without mutating the token', () => {
    const legacy = agyToken('a@example.com');
    assert.equal(parseAgyToken(legacy).email, 'a@example.com');
    const modern = { token: { refresh_token: 'x' }, id_token_email: ' A@Example.com ' };
    assert.equal(parseAgyToken(modern).email, 'a@example.com');
    assert.equal(parseAgyToken(modern).sub, null);
    assert.equal(parseAgyToken(modern).data, modern);
    assert.equal(parseAgyToken({ ...legacy, id_token_email: 'A@Example.com' }).email, 'a@example.com');
  });
  it('rejects conflicting, missing and malformed identities without echoing input', () => {
    assert.throws(() => parseAgyToken({ ...agyToken('a@example.com'), id_token_email: 'b@example.com' }), /identity mismatch/);
    for (const value of [undefined, '', 'bad', 'bad\n@example.com', {}, 12]) {
      assert.throws(() => parseAgyToken({ token: { refresh_token: 'secret' }, id_token_email: value }), /e-mail/);
    }
    assert.throws(() => parseAgyToken({ token: { refresh_token: 'x' }, id_token: 'h.bnVsbA.s' }), /e-mail/);
  });
});

describe('AGY catalog invalidation metadata', () => {
  it('returns credential versions without tokens and updates them after re-login', () => {
    const store = new AgyAccountStore(path.join(tmpDir(), 'catalog.json'));
    const account = store.upsert(JSON.stringify(agyToken('catalog@example.com', 'catalog-sub')));
    const before = store.catalogAccounts()[0];
    assert.deepEqual(Object.keys(before).sort(), ['credentialVersion', 'enabled', 'id', 'subscription']);
    assert.equal(before.credentialVersion, store.snapshot(account.id).version);
    assert.doesNotMatch(JSON.stringify(before), /ya29|refresh|id_token|access_token|catalog@example/);
    const changed = agyToken('catalog@example.com', 'catalog-sub'); changed.token.access_token = 'rotated-synthetic';
    store.upsert(JSON.stringify(changed));
    assert.notEqual(store.catalogAccounts()[0].credentialVersion, before.credentialVersion);
    store.setEnabled(account.id, false);
    assert.equal(store.catalogAccounts()[0].enabled, false);
  });
});

describe('Google ban handling', () => {
  it('classifies a Terms of Service ban as access_denied so routing rotates and skips the account', async () => {
    const { classifyAgyFailure } = await import('../src/agy-failures.js');
    const msg = 'AGY exited with status 3: This service has been disabled in this account for violation of Terms of Service. {"short_error":"PERMISSION_DENIED"}';
    const out = classifyAgyFailure(500, JSON.stringify({ error: { message: msg } }));
    assert.equal(out.reason, 'access_denied');
    assert.equal(classifyAgyFailure(429, JSON.stringify({ error: { message: 'AGY quota exhausted' } })).reason, 'quota');
  });

  it('the Test button marks a banned account for review but leaves ordinary failures alone', async () => {
    const { testAgyAccount } = await import('../src/agy-gateway.js');
    const answer = text => http.createServer((_q, r) => { r.writeHead(200); r.end(`data: ${JSON.stringify({ error: { message: text } })}\n\n`); });
    const run = async text => {
      const server = answer(text);
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const marked = [];
      const store = { list: () => [{ id: 'a', enabled: true, quotaUntil: null }], markFailure: (id, reason, _sec, meta) => marked.push([id, reason, meta]) };
      const pool = { acquire: async () => ({ port: server.address().port, token: 't', release() {} }) };
      try { await testAgyAccount({ store, pool, catalog: { list: async () => [{ id: 'gemini-x-low' }] }, id: 'a', timeoutMs: 2000 }); }
      finally { await new Promise(resolve => server.close(resolve)); }
      return marked;
    };
    assert.deepEqual(await run('disabled for violation of Terms of Service (PERMISSION_DENIED)'), [['a', 'tos_violation', { appealUrl: null, validationUrl: null }]]);
    assert.deepEqual(await run('PERMISSION_DENIED'), [['a', 'access_denied', { appealUrl: null, validationUrl: null }]]);
    assert.equal((await run('something else broke')).length, 0);
  });
});
