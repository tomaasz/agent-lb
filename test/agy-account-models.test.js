import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgyAccountModelCatalog, isAgySignInError, sanitizeCatalogError } from '../src/agy-models.js';

const flash = 'gemini-flash-low\tFlash Low\ngemini-flash-high\tFlash High\n';
const ultra = 'gemini-argon-low\tArgon Low\n' + flash;
function fixture() {
  let time = 0;
  const accounts = [{ id: 'pro', enabled: true, subscription: { id: 'pro' }, credentialVersion: 'a' },
    { id: 'ultra', enabled: true, subscription: { id: 'ultra' }, credentialVersion: 'b' }];
  const output = { pro: flash, ultra };
  const calls = [];
  const catalog = new AgyAccountModelCatalog({ accounts: () => accounts, homeFor: id => id,
    run: async id => { calls.push(id); if (output[id] instanceof Error) throw output[id]; return output[id]; },
    now: () => time, ttlMs: 100, maxAgeMs: 300, retryMs: 10 });
  return { accounts, output, calls, catalog, tick: ms => { time += ms; } };
}

test('discovers each account and advertises their union without borrowing Ultra entitlements for Pro', async () => {
  const { catalog, calls } = fixture();
  assert.deepEqual((await catalog.list()).map(m => m.id), ['gemini-flash-low', 'gemini-flash-high', 'gemini-argon-low']);
  assert.deepEqual(calls.sort(), ['pro', 'ultra']);
  assert.equal(catalog.supportsAccount('pro', 'gemini-argon-low'), false);
  assert.equal(catalog.supportsAccount('ultra', 'gemini-argon-low'), true);
  assert.equal(catalog.supportsAccount('pro', 'gemini-flash-low'), true);
  assert.deepEqual((await catalog.listForAccount('pro')).map(m => m.id), ['gemini-flash-low', 'gemini-flash-high']);
  assert.equal(catalog.forAccount('pro').models.length, 2);
});

test('model availability follows provider output rather than a hard-coded subscription name', async () => {
  const f = fixture();
  f.output.pro = ultra;
  await f.catalog.list();
  assert.equal(f.catalog.supportsAccount('pro', 'gemini-argon-low'), true);
});

test('changes of credentials or subscription invalidate an account catalog immediately', async () => {
  const f = fixture(); await f.catalog.list();
  f.accounts[1].subscription.id = 'pro'; f.output.ultra = flash;
  assert.equal(f.catalog.supportsAccount('ultra', 'gemini-argon-low'), false);
  assert.equal((await f.catalog.listForAccount('ultra')).length, 2);
  f.accounts[0].credentialVersion = 'new-token';
  assert.equal(f.catalog.forAccount('pro').available, false);
  await f.catalog.listForAccount('pro');
  assert.equal(f.calls.filter(id => id === 'pro').length, 2);
});

test('disabled or removed accounts immediately lose their unique models', async () => {
  const f = fixture(); await f.catalog.list();
  f.accounts[1].enabled = false;
  assert.equal(f.catalog.models.some(m => m.id === 'gemini-argon-low'), false);
  assert.deepEqual(await f.catalog.listForAccount('ultra'), []);
  f.accounts.splice(0);
  assert.deepEqual(f.catalog.models, []);
});

test('failures are isolated per account and stale entries expire rather than granting old access forever', async () => {
  const f = fixture(); await f.catalog.list(); f.tick(101); f.output.ultra = new Error('unavailable');
  await f.catalog.list();
  await f.catalog.catalogs.get('ultra').catalog.inflight;
  assert.equal(f.catalog.forAccount('ultra').stale, true);
  assert.equal(f.catalog.supportsAccount('ultra', 'gemini-argon-low'), true);
  f.tick(200); await f.catalog.list();
  assert.equal(f.catalog.supportsAccount('ultra', 'gemini-argon-low'), false);
  assert.equal(f.catalog.forAccount('pro').available, true);
});

test('downgrading an account during in-flight discovery does not publish the old result', async () => {
  const f = fixture();
  let finish;
  f.catalog.run = id => id === 'ultra' ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(flash);
  const pending = f.catalog.listForAccount('ultra');
  f.accounts[1].subscription.id = 'pro';
  finish(ultra);
  assert.deepEqual(await pending, []);
  assert.equal(f.catalog.supportsAccount('ultra', 'gemini-argon-low'), false);
});

test('an account home failure does not hide healthy account models and respects retry backoff', async () => {
  const f = fixture(); let calls = 0;
  f.catalog.homeFor = id => { if (id === 'ultra') { calls++; throw new Error('storage unavailable'); } return id; };
  assert.deepEqual((await f.catalog.list()).map(m => m.id), ['gemini-flash-low', 'gemini-flash-high']);
  assert.equal(f.catalog.forAccount('ultra').available, false);
  assert.deepEqual(await f.catalog.listForAccount('ultra'), []);
  assert.equal(calls, 1);
  assert.equal(f.catalog.accountCatalogs().get('pro').models.length, 2);
});

test('self-heals a stale agy-homes token once when agy models reports a sign-in error', async () => {
  let time = 0;
  const accounts = [{ id: 'a1', enabled: true, subscription: { id: 'ultra' }, credentialVersion: 'v1' }];
  const reseeded = [];
  let signedIn = false;
  let runCalls = 0;
  const catalog = new AgyAccountModelCatalog({
    accounts: () => accounts,
    homeFor: (id, opts) => {
      if (opts?.force) {
        reseeded.push(id);
        signedIn = true;
      }
      return `/tmp/${id}`;
    },
    run: async () => {
      runCalls++;
      if (!signedIn) {
        const err = new Error('Command failed: agy models');
        err.detail = 'Error: Please sign in to view available models. Launch the CLI without arguments to sign in.';
        throw err;
      }
      return ultra;
    },
    now: () => time,
    ttlMs: 100,
    maxAgeMs: 300,
    retryMs: 30_000,
  });

  const models = await catalog.listForAccount('a1');
  assert.deepEqual(models.map(m => m.id), ['gemini-argon-low', 'gemini-flash-low', 'gemini-flash-high']);
  assert.deepEqual(reseeded, ['a1']);
  assert.equal(runCalls, 2);
  const st = catalog.forAccount('a1');
  assert.equal(st.available, true);
  assert.equal(st.error, null);
  assert.equal(st.failedAt, null);
});

test('non-auth errors do not trigger re-seed, expose sanitized error, and force: true bypasses retry backoff', async () => {
  let time = 1000;
  const accounts = [{ id: 'a1', enabled: true, subscription: { id: 'ultra' }, credentialVersion: 'v1' }];
  let reseedCalls = 0;
  let runCalls = 0;
  let shouldFail = true;
  const catalog = new AgyAccountModelCatalog({
    accounts: () => accounts,
    homeFor: (id, opts) => {
      if (opts?.force) reseedCalls++;
      return `/tmp/${id}`;
    },
    run: async () => {
      runCalls++;
      if (shouldFail) throw new Error('network timeout Bearer secret-tok ya29.abc123456789');
      return flash;
    },
    now: () => time,
    ttlMs: 100,
    maxAgeMs: 300,
    retryMs: 30_000,
  });

  assert.deepEqual(await catalog.listForAccount('a1'), []);
  assert.equal(reseedCalls, 0);
  assert.equal(runCalls, 1);
  const failed = catalog.forAccount('a1');
  assert.equal(failed.available, false);
  assert.equal(failed.failedAt, 1000);
  assert.match(failed.error, /network timeout/);
  assert.ok(!failed.error.includes('secret-tok'));
  assert.ok(!failed.error.includes('ya29.abc'));

  // Without force, backoff blocks immediate retry.
  shouldFail = false;
  time += 1000;
  assert.deepEqual(await catalog.listForAccount('a1'), []);
  assert.equal(runCalls, 1);

  // With force: true (e.g. clicking Test), backoff is reset and discovery succeeds immediately.
  const recovered = await catalog.listForAccount('a1', { force: true });
  assert.equal(runCalls, 2);
  assert.deepEqual(recovered.map(m => m.id), ['gemini-flash-low', 'gemini-flash-high']);
  assert.equal(catalog.forAccount('a1').error, null);
});

test('sanitizeCatalogError and isAgySignInError handle CLI banner, ANSI, and token redaction', () => {
  const raw = '\x1b[31mFetching available models...\nError: Please sign in to view available models. Bearer tok123\x1b[0m\n';
  const clean = sanitizeCatalogError(raw);
  assert.equal(clean, 'Error: Please sign in to view available models. Bearer [redacted]');
  assert.equal(isAgySignInError(clean), true);
  assert.equal(isAgySignInError('ETIMEDOUT connecting to upstream'), false);
});

test('failing forced refresh preserves exponential backoff and inspects multi-line stderr for sign-in self-heal', async () => {
  let time = 0;
  const accounts = [{ id: 'a1', enabled: true, subscription: { id: 'ultra' }, credentialVersion: 'v1' }];
  let reseeded = 0;
  let calls = 0;
  const catalog = new AgyAccountModelCatalog({
    accounts: () => accounts,
    homeFor: (id, opts) => {
      if (opts?.force) reseeded++;
      return `/tmp/${id}`;
    },
    run: async () => {
      calls++;
      if (calls === 1) {
        const err = new Error('exit 1');
        err.detail = 'Warning: deprecated flag';
        err.stderr = 'Warning: deprecated flag\nPlease sign in to view available models.\n';
        throw err;
      }
      throw new Error('still failing');
    },
    now: () => time,
    retryMs: 30_000,
  });

  // First attempt detects sign-in in multi-line stderr and triggers one re-seed retry.
  await catalog.listForAccount('a1');
  assert.equal(reseeded, 1);
  assert.equal(calls, 2);

  // Forced refresh that also fails increments failures to 2 (60s backoff) rather than resetting to 1 (30s).
  time += 1_000;
  await catalog.listForAccount('a1', { force: true });
  assert.equal(calls, 3);
  time += 35_000;
  await catalog.listForAccount('a1');
  assert.equal(calls, 3, 'non-forced retry must still respect doubled 60s backoff');
});
