// Encrypted central account storage. Native CLI login files remain private 0600.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync, lstatSync, realpathSync, mkdirSync, renameSync, unlinkSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { readFile, writeFile, chmod, lstat, realpath, mkdir, rename, unlink, open } from 'node:fs/promises';
import { dirname, resolve, relative, isAbsolute, basename } from 'node:path';

const AAD = Buffer.from('agentlb-agy-encrypted:1');

function encryptAgyEnvelope(data, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return {
    format: 'agentlb-agy-encrypted',
    version: 1,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptAgyEnvelope(parsed, key) {
  const iv = Buffer.from(parsed.iv, 'base64');
  const tag = Buffer.from(parsed.tag, 'base64');
  if (iv.length !== 12 || tag.length !== 16) throw new Error();
  const cipher = createDecipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  cipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([cipher.update(Buffer.from(parsed.ciphertext, 'base64')), cipher.final()]).toString('utf8'));
}

function validateKeyOutsideAccountsDir(accountsDirCanonical, keyCanonical) {
  const keyRelative = relative(accountsDirCanonical, keyCanonical);
  if (!keyRelative || (!keyRelative.startsWith('..' + '/') && keyRelative !== '..' && !isAbsolute(keyRelative))) {
    throw new Error('AGY encryption key must be outside the accounts directory');
  }
}

export function readAgyStorage(path, keyPath) {
  let raw;
  try { raw = readFileSync(path, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return undefined; throw new Error('Cannot read AGY account storage'); }
  try {
    const data = JSON.parse(raw);
    if (data?.format !== 'agentlb-agy-encrypted') return data;
    if (!keyPath || data.version !== 1 || data.algorithm !== 'aes-256-gcm') throw new Error();
    const key = readKey(keyPath);
    return decryptAgyEnvelope(data, key);
  } catch { throw new Error('Cannot decrypt or parse AGY account storage; original file preserved'); }
}

export async function readAgyStorageAsync(path, keyPath) {
  let raw;
  try { raw = await readFile(path, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return undefined; throw new Error('Cannot read AGY account storage'); }
  try {
    const data = JSON.parse(raw);
    if (data?.format !== 'agentlb-agy-encrypted') return data;
    if (!keyPath || data.version !== 1 || data.algorithm !== 'aes-256-gcm') throw new Error();
    const key = await readKeyAsync(keyPath);
    return decryptAgyEnvelope(data, key);
  } catch { throw new Error('Cannot decrypt or parse AGY account storage; original file preserved'); }
}

function readKey(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('AGY key must be a private regular file');
  const key = readFileSync(path);
  if (key.length !== 32) throw new Error('Invalid AGY encryption key');
  return key;
}

async function readKeyAsync(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('AGY key must be a private regular file');
  const key = await readFile(path);
  if (key.length !== 32) throw new Error('Invalid AGY encryption key');
  return key;
}

function canonicalPath(path) {
  try { return realpathSync(path); }
  catch (err) {
    if (err.code !== 'ENOENT') throw err;
    const parent = dirname(path);
    if (parent === path) return path;
    return resolve(canonicalPath(parent), basename(path));
  }
}

async function canonicalPathAsync(path) {
  try { return await realpath(path); }
  catch (err) {
    if (err.code !== 'ENOENT') throw err;
    const parent = dirname(path);
    if (parent === path) return path;
    return resolve(await canonicalPathAsync(parent), basename(path));
  }
}

export function writeAgyStorage(path, data, keyPath) {
  let output = data;
  if (keyPath) {
    validateKeyOutsideAccountsDir(canonicalPath(dirname(path)), canonicalPath(keyPath));
    let key;
    try { key = readKey(keyPath); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      // Never replace a lost key for an existing encrypted file.
      let existing;
      try { existing = JSON.parse(readFileSync(path, 'utf8')); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (existing?.format === 'agentlb-agy-encrypted') throw new Error('Missing AGY encryption key');
      mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
      key = randomBytes(32);
      try { writeFileSync(keyPath, key, { flag: 'wx', mode: 0o600 }); }
      catch (err) { if (err.code !== 'EEXIST') throw err; key = readKey(keyPath); }
    }
    output = encryptAgyEnvelope(data, key);
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    chmodSync(tmp, 0o600);
    const fd = openSync(tmp, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
    const dir = openSync(dirname(path), 'r');
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally { try { unlinkSync(tmp); } catch { /* preserve the original write error */ } }
}

export async function prepareAgyStorageWriteAsync(path, data, keyPath) {
  let output = data;
  if (keyPath) {
    const [accountsDirCanonical, keyCanonical] = await Promise.all([
      canonicalPathAsync(dirname(path)),
      canonicalPathAsync(keyPath),
    ]);
    validateKeyOutsideAccountsDir(accountsDirCanonical, keyCanonical);
    let key;
    try { key = await readKeyAsync(keyPath); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      // Never replace a lost key for an existing encrypted file.
      let existing;
      try { existing = JSON.parse(await readFile(path, 'utf8')); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (existing?.format === 'agentlb-agy-encrypted') throw new Error('Missing AGY encryption key');
      await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
      key = randomBytes(32);
      try { await writeFile(keyPath, key, { flag: 'wx', mode: 0o600 }); }
      catch (err) { if (err.code !== 'EEXIST') throw err; key = await readKeyAsync(keyPath); }
    }
    output = encryptAgyEnvelope(data, key);
  }
  const dirPath = dirname(path);
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const tmpPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fh;
  try {
    fh = await open(tmpPath, 'wx', 0o600);
    await fh.writeFile(JSON.stringify(output, null, 2) + '\n');
    await fh.sync();
    await fh.close();
    fh = null;
    await chmod(tmpPath, 0o600);
    return { tmpPath, dirPath };
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function syncAgyDirAsync(dirPath) {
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

export async function writeAgyStorageAsync(path, data, keyPath) {
  const { tmpPath, dirPath } = await prepareAgyStorageWriteAsync(path, data, keyPath);
  try {
    await rename(tmpPath, path);
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
  await syncAgyDirAsync(dirPath);
}
