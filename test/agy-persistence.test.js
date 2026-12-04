import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readAgyStorage,
  writeAgyStorage,
  readAgyStorageAsync,
  writeAgyStorageAsync,
  prepareAgyStorageWriteAsync,
  syncAgyDirAsync,
} from '../src/agy-storage.js';
import { AgyAccountStore } from '../src/agy-accounts.js';
import { handleAgyCompletion } from '../src/agy-gateway.js';

function agyToken(email) {
  return {
    token: { refresh_token: `refresh-${email}` },
    id_token: `h.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.s`,
  };
}

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-persistence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const accountsDir = join(root, 'accounts');
  const keysDir = join(root, 'keys');
  const file = join(accountsDir, 'agy-accounts.json');
  const keyPath = join(keysDir, 'agy.key');
  return { root, accountsDir, keysDir, file, keyPath };
}

test('writeAgyStorageAsync and readAgyStorageAsync round-trip with fail-closed AES-256-GCM integrity', async (t) => {
  const { accountsDir, file, keyPath } = makeFixture(t);
  const payload = { pinned: null, accounts: [{ id: 'agy-1234567890ab', email: 'a@example.com' }], events: [] };

  assert.equal(await readAgyStorageAsync(file, keyPath), undefined);

  await writeAgyStorageAsync(file, payload, keyPath);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);

  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(raw.format, 'agentlb-agy-encrypted');
  assert.equal(raw.version, 1);
  assert.equal(raw.algorithm, 'aes-256-gcm');
  assert.equal(Buffer.from(raw.iv, 'base64').length, 12);
  assert.equal(Buffer.from(raw.tag, 'base64').length, 16);
  assert.doesNotMatch(JSON.stringify(raw), /a@example\.com/);

  // Async and sync readers are mutually compatible
  assert.deepEqual(await readAgyStorageAsync(file, keyPath), payload);
  assert.deepEqual(readAgyStorage(file, keyPath), payload);

  // Sync writer -> async reader
  const updated = { ...payload, pinned: 'agy-1234567890ab' };
  writeAgyStorage(file, updated, keyPath);
  assert.deepEqual(await readAgyStorageAsync(file, keyPath), updated);

  // Tampered auth tag fails closed
  const tampered = { ...JSON.parse(readFileSync(file, 'utf8')) };
  const badTag = Buffer.from(tampered.tag, 'base64');
  badTag[0] ^= 0xff;
  tampered.tag = badTag.toString('base64');
  const tamperedFile = join(accountsDir, 'tampered.json');
  writeFileSync(tamperedFile, JSON.stringify(tampered), { mode: 0o600 });
  await assert.rejects(
    readAgyStorageAsync(tamperedFile, keyPath),
    /Cannot decrypt or parse AGY account storage/,
  );

  // Key inside accounts dir is rejected
  await assert.rejects(
    writeAgyStorageAsync(file, payload, join(accountsDir, 'inside.key')),
    /outside the accounts directory/,
  );

  // Symlinked directory pointing into accounts dir is rejected
  const symlinkDir = join(accountsDir, '..', 'link-accounts-dir');
  symlinkSync(accountsDir, symlinkDir);
  await assert.rejects(
    writeAgyStorageAsync(file, payload, join(symlinkDir, 'nested.key')),
    /outside the accounts directory/,
  );

  // Symlink key file is rejected as non-regular file
  const symlinkKey = join(accountsDir, '..', 'link-key.key');
  symlinkSync(keyPath, symlinkKey);
  await assert.rejects(
    writeAgyStorageAsync(file, payload, symlinkKey),
    /AGY key must be a private regular file/,
  );

  // Overly permissive key mode (0644) is rejected on both read and write
  chmodSync(keyPath, 0o644);
  await assert.rejects(
    readAgyStorageAsync(file, keyPath),
    /Cannot decrypt or parse AGY account storage/,
  );
  await assert.rejects(
    writeAgyStorageAsync(file, payload, keyPath),
    /AGY key must be a private regular file/,
  );
  chmodSync(keyPath, 0o600);

  // Missing key for an existing encrypted file is refused and preserves ciphertext
  const originalCiphertext = readFileSync(file, 'utf8');
  unlinkSync(keyPath);
  await assert.rejects(
    writeAgyStorageAsync(file, { wiped: true }, keyPath),
    /Missing AGY encryption key/,
  );
  assert.equal(readFileSync(file, 'utf8'), originalCiphertext);

  // prepareAgyStorageWriteAsync + syncAgyDirAsync work directly
  const freshFile = join(accountsDir, 'prepared.json');
  const freshKey = join(accountsDir, '..', 'fresh.key');
  const prepared = await prepareAgyStorageWriteAsync(freshFile, payload, freshKey);
  assert.equal(statSync(prepared.tmpPath).mode & 0o777, 0o600);
  await syncAgyDirAsync(prepared.dirPath);
  unlinkSync(prepared.tmpPath);
});

test('recordSuccess is a zero-I/O no-op for healthy accounts and transactional for unhealthy accounts', (t) => {
  const { file, keyPath } = makeFixture(t);
  let now = 10_000;
  const store = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath });
  const a = store.upsert(agyToken('healthy@example.com'));

  const beforeStat = statSync(file);
  let lockCalls = 0;
  let saveCalls = 0;
  const origLock = store._lock.bind(store);
  const origSave = store._save.bind(store);
  store._lock = (...args) => { lockCalls++; return origLock(...args); };
  store._save = (...args) => { saveCalls++; return origSave(...args); };

  // Healthy account (health == null): zero lock acquisitions, zero saves, same inode
  assert.equal(store.recordSuccess(a.id), false);
  assert.equal(lockCalls, 0);
  assert.equal(saveCalls, 0);
  assert.equal(statSync(file).ino, beforeStat.ino);

  // Unknown account: zero lock acquisitions, zero saves
  assert.equal(store.recordSuccess('agy-000000000000'), false);
  assert.equal(lockCalls, 0);
  assert.equal(saveCalls, 0);

  // Mark unhealthy -> recordSuccess MUST clear health transactionally and persist immediately
  store.markFailure(a.id, 'transport', 60);
  const afterFailure = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath });
  assert.equal(afterFailure.list()[0].health.reason, 'transport');

  lockCalls = 0;
  saveCalls = 0;
  assert.equal(store.recordSuccess(a.id), true);
  assert.equal(lockCalls, 1);
  assert.equal(saveCalls, 1);

  const afterRecovery = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath });
  assert.equal(afterRecovery.list()[0].health, null);
});

test('deferred events and recordRequest stats coalesce asynchronously and flush durably with concurrent delta preservation', async (t) => {
  const { file, keyPath } = makeFixture(t);
  let now = 1000;
  const store = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath, eventFlushMs: 5000 });
  t.after(() => {
    clearTimeout(store.statsSaveTimer);
    clearTimeout(store.eventsSaveTimer);
  });
  const a = store.upsert(agyToken('batch@example.com'));

  const initialIno = statSync(file).ino;
  for (let i = 0; i < 25; i++) {
    now += 10;
    store.recordRequest(a.id, { inputTokens: 10, outputTokens: 20 });
    store.recordEvent({ accountId: a.id, client: 'c1', model: 'gemini-pro', outcome: 'success', status: 200, durationMs: i }, { defer: true });
  }

  // Nothing synchronously written to disk yet
  assert.equal(statSync(file).ino, initialIno);
  assert.equal(store.pendingEvents.length, 25);
  assert.equal(store.pendingStats.get(a.id).requests, 25);

  // Trigger flush and inject concurrent deltas while async prepare is in flight
  let injected = false;
  const origPrepare = store._statFingerprintAsync.bind(store);
  store._statFingerprintAsync = async (p) => {
    const fp = await origPrepare(p);
    if (!injected) {
      injected = true;
      now += 10;
      store.recordRequest(a.id, { inputTokens: 5, outputTokens: 7 });
      store.recordEvent({ accountId: a.id, client: 'c1', model: 'gemini-pro', outcome: 'success', status: 200, durationMs: 999 }, { defer: true });
    }
    return fp;
  };

  await store.flush();
  assert.equal(store.pendingStats.size, 0);
  assert.equal(store.pendingEvents.length, 0);

  const restored = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath });
  const restoredAccount = restored.list().find((x) => x.id === a.id);
  assert.equal(restoredAccount.stats.requests, 26);
  assert.equal(restoredAccount.stats.inputTokens, 255);
  assert.equal(restoredAccount.stats.outputTokens, 507);
  assert.equal(restored.data.events.length, 26);
  assert.equal(restored.data.events[25].durationMs, 999);
});

test('synchronous markQuota and setEnabled mid-flush succeed without busy error and preserve all mutations', async (t) => {
  const { file, keyPath } = makeFixture(t);
  let now = 2000;
  const store = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath, eventFlushMs: 5000 });
  t.after(() => {
    clearTimeout(store.statsSaveTimer);
    clearTimeout(store.eventsSaveTimer);
  });
  const a = store.upsert(agyToken('midflush@example.com'));

  store.recordRequest(a.id, { inputTokens: 11, outputTokens: 22 });
  store.recordEvent({ accountId: a.id, client: 'c1', model: 'gemini-pro', outcome: 'success', status: 200, durationMs: 42 }, { defer: true });

  // Pause inside _statFingerprintAsync (between start of async prepare and sync commit)
  // and run synchronous markQuota() + setEnabled() while flush() is in flight.
  let ranSyncMutations = false;
  const origFp = store._statFingerprintAsync.bind(store);
  store._statFingerprintAsync = async (p) => {
    const fp = await origFp(p);
    if (!ranSyncMutations) {
      ranSyncMutations = true;
      // Must NOT throw "AGY account storage busy; retry later"
      assert.equal(store.markQuota(a.id, 300, 'quota hit'), true);
      assert.equal(store.setEnabled(a.id, false), true);
      // Also enqueue one more deferred event + request AFTER the sync mutations
      store.recordRequest(a.id, { inputTokens: 3, outputTokens: 4 });
      store.recordEvent({ accountId: a.id, client: 'c1', model: 'gemini-pro', outcome: 'quota', status: 429, durationMs: 55 }, { defer: true });
    }
    return fp;
  };

  await store.flush();
  assert.equal(ranSyncMutations, true);

  const restored = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath });
  const restoredAccount = restored.list().find((x) => x.id === a.id);
  assert.equal(restoredAccount.enabled, false);
  assert.equal(restoredAccount.quotaMessage, 'quota hit');
  assert.ok(restoredAccount.quotaUntil > now);
  // Zero double-counting: 1 + 1 = 2 requests, 11 + 3 = 14 inputTokens, 22 + 4 = 26 outputTokens
  assert.equal(restoredAccount.stats.requests, 2);
  assert.equal(restoredAccount.stats.inputTokens, 14);
  assert.equal(restoredAccount.stats.outputTokens, 26);
  assert.equal(restored.data.events.length, 2);
  assert.deepEqual(restored.data.events.map((e) => e.durationMs), [42, 55]);
});

test('sequence-safe pendingEvents cleanup preserves newly arrived events at the 100-item cap during in-flight flush', async (t) => {
  const { file, keyPath } = makeFixture(t);
  let now = 5000;
  const store = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath, eventFlushMs: 5000 });
  t.after(() => {
    clearTimeout(store.statsSaveTimer);
    clearTimeout(store.eventsSaveTimer);
  });
  const a = store.upsert(agyToken('cap@example.com'));

  // Enqueue 100 deferred events (reaching the 100-item cap)
  for (let i = 0; i < 100; i++) {
    store.recordEvent({ accountId: a.id, outcome: 'success', status: 200, durationMs: i }, { defer: true });
  }
  assert.equal(store.pendingEvents.length, 100);

  // Inject 5 new events mid-flight while flush() is running (pushing older entries off the 100-item slice)
  let injected = false;
  const origFp = store._statFingerprintAsync.bind(store);
  store._statFingerprintAsync = async (p) => {
    const fp = await origFp(p);
    if (!injected) {
      injected = true;
      for (let i = 100; i < 105; i++) {
        store.recordEvent({ accountId: a.id, outcome: 'success', status: 200, durationMs: i }, { defer: true });
      }
      assert.equal(store.pendingEvents.length, 100);
    }
    return fp;
  };

  await store.flush();
  await store.flush();
  assert.equal(injected, true);
  assert.equal(store.pendingEvents.length, 0);

  const restored = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath });
  assert.equal(restored.data.events.length, 100);
  // Events 5..104 must all be present, specifically all 5 newly arrived events (100..104)
  assert.deepEqual(restored.data.events.slice(-5).map((e) => e.durationMs), [100, 101, 102, 103, 104]);
  assert.equal(restored.data.events[0].durationMs, 5);
});

test('handleAgyCompletion defers event recording and performs zero sync recordSuccess writes on healthy account', async (t) => {
  const { file, keyPath } = makeFixture(t);
  let now = 1000;
  const store = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath, eventFlushMs: 5000 });
  t.after(() => {
    clearTimeout(store.statsSaveTimer);
    clearTimeout(store.eventsSaveTimer);
  });
  const a = store.upsert(agyToken('gw@example.com'));

  const worker = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 7, completion_tokens: 9 } }));
  });
  await new Promise((r) => worker.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => worker.close(r)));

  const recordedEventOpts = [];
  const origRecordEvent = store.recordEvent.bind(store);
  store.recordEvent = (ev, opts) => {
    recordedEventOpts.push(opts);
    return origRecordEvent(ev, opts);
  };

  let syncLockCalls = 0;
  const origLock = store._lock.bind(store);
  store._lock = (...args) => { syncLockCalls++; return origLock(...args); };

  const req = new EventEmitter();
  req.destroyed = false;
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.statusCode = 200;
  res.headers = {};
  res.chunks = [];
  res.writeHead = (status, headers = {}) => { res.statusCode = status; res.headers = headers; res.headersSent = true; };
  res.write = (chunk) => { res.headersSent = true; res.chunks.push(Buffer.from(chunk)); return true; };
  res.end = (chunk) => { if (chunk) res.write(chunk); res.writableEnded = true; res.emit('finish'); };
  res.destroy = () => { res.destroyed = true; res.emit('close'); };

  const pool = {
    async acquire() { return { port: worker.address().port, token: 'worker-secret', release() {} }; },
    busy() { return 0; },
  };
  const catalog = { resolveAlias: () => 'gemini-pro' };

  await handleAgyCompletion(req, res, {
    body: Buffer.from(JSON.stringify({ model: 'agy', stream: false })),
    model: 'agy',
    client: 'hermes',
    store,
    pool,
    catalog,
    usageRecorder: { onUsage() {} },
    hooks: {},
  });

  // Gateway passed { defer: true } and caused ZERO synchronous lock/fsync calls
  assert.deepEqual(recordedEventOpts, [{ defer: true }]);
  assert.equal(syncLockCalls, 0);

  await store.flush();
  const restored = new AgyAccountStore(file, () => now, { encryptionKeyPath: keyPath });
  assert.equal(restored.list()[0].stats.requests, 1);
  assert.equal(restored.list()[0].stats.inputTokens, 7);
  assert.equal(restored.list()[0].stats.outputTokens, 9);
  assert.equal(restored.data.events.length, 1);
  assert.equal(restored.data.events[0].accountId, a.id);
  assert.equal(restored.data.events[0].outcome, 'success');
});
