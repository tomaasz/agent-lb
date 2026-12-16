import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, symlinkSync, unlinkSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MUSE_STORAGE_FORMAT,
  readMuseStorage,
  readMuseStorageAsync,
  writeMuseStorage,
  writeMuseStorageAsync,
} from '../src/muse-storage.js';

describe('muse-storage AES-256-GCM hardening', () => {
  it('encrypts and decrypts round-trip with 0600 permissions and zero plaintext leakage on disk', async () => {
    const root = mkdtempSync(join(tmpdir(), 'muse-store-'));
    const dataPath = join(root, 'accounts', 'muse-accounts.json');
    const keyPath = join(root, 'keys', 'muse.key');

    const payload = {
      version: 1,
      accounts: [{ name: 'muse-1', sessionBlob: { cookies: [{ name: 'c_user', value: 'super-secret-cookie-12345' }] } }],
    };
    await writeMuseStorageAsync(dataPath, payload, keyPath);

    const rawOnDisk = readFileSync(dataPath, 'utf8');
    assert.ok(!rawOnDisk.includes('super-secret-cookie-12345'));
    const envelope = JSON.parse(rawOnDisk);
    assert.equal(envelope.format, MUSE_STORAGE_FORMAT);
    assert.equal(envelope.algorithm, 'aes-256-gcm');

    assert.equal(statSync(dataPath).mode & 0o077, 0);
    assert.equal(statSync(keyPath).mode & 0o077, 0);

    const decodedSync = readMuseStorage(dataPath, keyPath);
    const decodedAsync = await readMuseStorageAsync(dataPath, keyPath);
    assert.deepEqual(decodedSync, payload);
    assert.deepEqual(decodedAsync, payload);
  });

  it('rejects key inside the accounts directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'muse-store-same-'));
    const dataPath = join(root, 'accounts', 'muse-accounts.json');
    const badKeyPath = join(root, 'accounts', 'muse.key');

    assert.throws(
      () => writeMuseStorage(dataPath, { accounts: [] }, badKeyPath),
      /outside the accounts directory/i,
    );
    await assert.rejects(
      () => writeMuseStorageAsync(dataPath, { accounts: [] }, badKeyPath),
      /outside the accounts directory/i,
    );
  });

  it('rejects symlink keys and non-0600 key files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'muse-store-perm-'));
    const dataPath = join(root, 'accounts', 'muse-accounts.json');
    const keyPath = join(root, 'keys', 'muse.key');

    await writeMuseStorageAsync(dataPath, { accounts: [{ name: 'muse-1' }] }, keyPath);

    chmodSync(keyPath, 0o644);
    assert.throws(() => readMuseStorage(dataPath, keyPath), /cannot decrypt/i);
    await assert.rejects(() => writeMuseStorageAsync(dataPath, { accounts: [] }, keyPath), /private regular file/i);
    chmodSync(keyPath, 0o600);

    const symKey = join(root, 'keys', 'muse-link.key');
    symlinkSync(keyPath, symKey);
    await assert.rejects(() => writeMuseStorageAsync(dataPath, { accounts: [] }, symKey), /private regular file/i);
  });

  it('refuses to regenerate a lost key when encrypted storage already exists', async () => {
    const root = mkdtempSync(join(tmpdir(), 'muse-store-lost-'));
    const dataPath = join(root, 'accounts', 'muse-accounts.json');
    const keyPath = join(root, 'keys', 'muse.key');

    await writeMuseStorageAsync(dataPath, { accounts: [{ name: 'muse-1' }] }, keyPath);
    unlinkSync(keyPath);

    await assert.rejects(
      () => writeMuseStorageAsync(dataPath, { accounts: [{ name: 'muse-2' }] }, keyPath),
      /Missing Muse encryption key/i,
    );
  });

  it('fails decryption cleanly when ciphertext or auth tag is tampered', async () => {
    const root = mkdtempSync(join(tmpdir(), 'muse-store-tamper-'));
    const dataPath = join(root, 'accounts', 'muse-accounts.json');
    const keyPath = join(root, 'keys', 'muse.key');

    await writeMuseStorageAsync(dataPath, { accounts: [{ name: 'muse-1' }] }, keyPath);
    const env = JSON.parse(readFileSync(dataPath, 'utf8'));
    env.tag = Buffer.alloc(16, 0xaa).toString('base64');
    writeFileSync(dataPath, JSON.stringify(env));

    await assert.rejects(() => readMuseStorageAsync(dataPath, keyPath), /cannot decrypt/i);
  });
});
