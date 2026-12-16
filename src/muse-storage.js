// @ts-check
// Phase 34 (MUSE-34-02): Encrypted central storage for Muse accounts & sessions.
// Mirrors `src/agy-storage.js` hardening invariants with a distinct AAD domain
// (`agentlb-muse-encrypted:1`) so AGY and Muse stores cannot be cross-decrypted.
//
// Security invariants:
// - AES-256-GCM with random 12-byte IV, 16-byte auth tag, domain-separated AAD.
// - 32-byte key MUST reside strictly outside the accounts directory (`realpath`).
// - Key file MUST be a regular private file (`lstat`, rejects symlinks & mode & 0o077).
// - Never overwrites a lost key for an existing encrypted store (fail-closed).
// - Atomic write: temp (`wx`, `0o600`) -> fsync -> chmod `0o600` -> rename -> dir fsync.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  readFileSync,
  writeFileSync,
  chmodSync,
  lstatSync,
  realpathSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  openSync,
  closeSync,
  fsyncSync,
} from 'node:fs';
import {
  readFile,
  writeFile,
  chmod,
  lstat,
  realpath,
  mkdir,
  rename,
  unlink,
  open,
} from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute, basename } from 'node:path';

export const MUSE_STORAGE_FORMAT = 'agentlb-muse-encrypted';
const AAD = Buffer.from('agentlb-muse-encrypted:1');

/**
 * @param {any} data
 * @param {Buffer} key
 */
function encryptMuseEnvelope(data, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return {
    format: MUSE_STORAGE_FORMAT,
    version: 1,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

/**
 * @param {any} parsed
 * @param {Buffer} key
 */
function decryptMuseEnvelope(parsed, key) {
  const iv = Buffer.from(parsed.iv, 'base64');
  const tag = Buffer.from(parsed.tag, 'base64');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid Muse envelope parameters');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(AAD);
  decipher.setAuthTag(tag);
  return JSON.parse(
    Buffer.concat([decipher.update(Buffer.from(parsed.ciphertext, 'base64')), decipher.final()]).toString('utf8'),
  );
}

/**
 * @param {string} accountsDirCanonical
 * @param {string} keyCanonical
 */
function validateKeyOutsideAccountsDir(accountsDirCanonical, keyCanonical) {
  const keyRelative = relative(accountsDirCanonical, keyCanonical);
  if (!keyRelative || (!keyRelative.startsWith('../') && keyRelative !== '..' && !isAbsolute(keyRelative))) {
    throw new Error('Muse encryption key must be outside the accounts directory');
  }
}

/** @param {string} keyPath */
function readKey(keyPath) {
  const stat = lstatSync(keyPath);
  if (!stat.isFile() || (stat.mode & 0o077)) {
    throw new Error('Muse key must be a private regular file');
  }
  const key = readFileSync(keyPath);
  if (key.length !== 32) throw new Error('Invalid Muse encryption key');
  return key;
}

/** @param {string} keyPath */
async function readKeyAsync(keyPath) {
  const stat = await lstat(keyPath);
  if (!stat.isFile() || (stat.mode & 0o077)) {
    throw new Error('Muse key must be a private regular file');
  }
  const key = await readFile(keyPath);
  if (key.length !== 32) throw new Error('Invalid Muse encryption key');
  return key;
}

/**
 * @param {string} p
 * @returns {string}
 */
function canonicalPath(p) {
  try {
    return realpathSync(p);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    const parent = dirname(p);
    if (parent === p) return p;
    return resolve(canonicalPath(parent), basename(p));
  }
}

/**
 * @param {string} p
 * @returns {Promise<string>}
 */
async function canonicalPathAsync(p) {
  try {
    return await realpath(p);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    const parent = dirname(p);
    if (parent === p) return p;
    return resolve(await canonicalPathAsync(parent), basename(p));
  }
}

/**
 * @param {string} filePath
 * @param {string | null | undefined} keyPath
 */
export function readMuseStorage(filePath, keyPath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (e) {
    if (e?.code === 'ENOENT') return undefined;
    throw new Error('Cannot read Muse account storage');
  }
  try {
    const data = JSON.parse(raw);
    if (data?.format !== MUSE_STORAGE_FORMAT) return data;
    if (!keyPath || data.version !== 1 || data.algorithm !== 'aes-256-gcm') {
      throw new Error('Unsupported Muse encrypted envelope');
    }
    const key = readKey(keyPath);
    return decryptMuseEnvelope(data, key);
  } catch {
    throw new Error('Cannot decrypt or parse Muse account storage; original file preserved');
  }
}

/**
 * @param {string} filePath
 * @param {string | null | undefined} keyPath
 */
export async function readMuseStorageAsync(filePath, keyPath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (e) {
    if (e?.code === 'ENOENT') return undefined;
    throw new Error('Cannot read Muse account storage');
  }
  try {
    const data = JSON.parse(raw);
    if (data?.format !== MUSE_STORAGE_FORMAT) return data;
    if (!keyPath || data.version !== 1 || data.algorithm !== 'aes-256-gcm') {
      throw new Error('Unsupported Muse encrypted envelope');
    }
    const key = await readKeyAsync(keyPath);
    return decryptMuseEnvelope(data, key);
  } catch {
    throw new Error('Cannot decrypt or parse Muse account storage; original file preserved');
  }
}

/**
 * @param {string} filePath
 * @param {any} data
 * @param {string | null | undefined} keyPath
 */
export function writeMuseStorage(filePath, data, keyPath) {
  let output = data;
  if (keyPath) {
    validateKeyOutsideAccountsDir(canonicalPath(dirname(filePath)), canonicalPath(keyPath));
    let key;
    try {
      key = readKey(keyPath);
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
      let existing;
      try {
        existing = JSON.parse(readFileSync(filePath, 'utf8'));
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      if (existing?.format === MUSE_STORAGE_FORMAT) {
        throw new Error('Missing Muse encryption key');
      }
      mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
      key = randomBytes(32);
      try {
        writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 });
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        key = readKey(keyPath);
      }
    }
    output = encryptMuseEnvelope(data, key);
  }
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    chmodSync(tmp, 0o600);
    const fd = openSync(tmp, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, filePath);
    const dir = openSync(dirname(filePath), 'r');
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch { /* preserve original error */ }
  }
}

/**
 * @param {string} filePath
 * @param {any} data
 * @param {string | null | undefined} keyPath
 */
export async function writeMuseStorageAsync(filePath, data, keyPath) {
  let output = data;
  if (keyPath) {
    const [accountsDirCanonical, keyCanonical] = await Promise.all([
      canonicalPathAsync(dirname(filePath)),
      canonicalPathAsync(keyPath),
    ]);
    validateKeyOutsideAccountsDir(accountsDirCanonical, keyCanonical);
    let key;
    try {
      key = await readKeyAsync(keyPath);
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
      let existing;
      try {
        existing = JSON.parse(await readFile(filePath, 'utf8'));
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      if (existing?.format === MUSE_STORAGE_FORMAT) {
        throw new Error('Missing Muse encryption key');
      }
      await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
      key = randomBytes(32);
      try {
        await writeFile(keyPath, key, { flag: 'wx', mode: 0o600 });
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        key = await readKeyAsync(keyPath);
      }
    }
    output = encryptMuseEnvelope(data, key);
  }

  const dirPath = dirname(filePath);
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fh;
  try {
    fh = await open(tmpPath, 'wx', 0o600);
    await fh.writeFile(JSON.stringify(output, null, 2) + '\n');
    await fh.sync();
    await fh.close();
    fh = null;
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, filePath);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }

  let dirFh;
  try {
    dirFh = await open(dirPath, 'r');
    await dirFh.sync();
  } catch (err) {
    if (!['EINVAL', 'EPERM', 'EBADF'].includes(err?.code)) throw err;
  } finally {
    if (dirFh) await dirFh.close().catch(() => {});
  }
}
