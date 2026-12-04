// Optional AES-256-GCM envelope encryption at rest for agent-lb.json (OPS-03).
//
// Security properties:
// - Opt-in via AGENT_LB_CONFIG_KEY (hex or base64 32-byte KEK) or
//   AGENT_LB_CONFIG_KEY_FILE (0600 file containing raw/hex/base64 32-byte KEK).
// - Fail-closed: invalid keys, insecure POSIX permissions (group/world readable),
//   missing keys when reading an encrypted envelope, or tampered IV/tag/ciphertext
//   always throw structured errors and never fall back to plaintext or wipe data.
// - True envelope encryption: a fresh random 32-byte DEK encrypts the payload
//   (AAD: "agent-lb-config-v1:data"), and the KEK wraps the DEK
//   (AAD: "agent-lb-config-v1:dek"); DEK bytes are zeroed immediately after use.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

export const CONFIG_ENVELOPE_SCHEMA = 'agent-lb-config-envelope-v1';
const DATA_AAD = Buffer.from('agent-lb-config-v1:data', 'utf8');
const DEK_AAD = Buffer.from('agent-lb-config-v1:dek', 'utf8');
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

function cryptoError(code, message, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

/**
 * Parse a 32-byte key from 64-char hex, base64/base64url, or raw 32-byte Buffer.
 */
export function parseConfigKeyMaterial(raw) {
  if (Buffer.isBuffer(raw)) {
    if (raw.length === 32) return Buffer.from(raw);
    const asText = raw.toString('utf8').trim();
    return parseConfigKeyMaterial(asText);
  }
  if (typeof raw !== 'string') {
    throw cryptoError('AGENTLB_CONFIG_KEY_ERROR', 'config encryption key must be a 32-byte hex or base64 value');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw cryptoError('AGENTLB_CONFIG_KEY_ERROR', 'config encryption key is empty');
  }
  if (HEX_64_RE.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  // Standard or URL-safe base64 encoding of 32 bytes (43 or 44 chars)
  const normalizedB64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  if (/^[A-Za-z0-9+/]{43,44}={0,2}$/.test(normalizedB64)) {
    const decoded = Buffer.from(normalizedB64, 'base64');
    if (decoded.length === 32) return decoded;
  }
  throw cryptoError(
    'AGENTLB_CONFIG_KEY_ERROR',
    'invalid config encryption key: expected 32 bytes encoded as 64-char hex or base64',
  );
}

/**
 * Resolve optional KEK from environment (`AGENT_LB_CONFIG_KEY` or `AGENT_LB_CONFIG_KEY_FILE`).
 * Returns `null` when encryption is not opted into; throws fail-closed if configured
 * with invalid material or overly permissive POSIX file permissions.
 */
export async function resolveConfigEncryptionKey({ env = process.env, checkPermissions = process.platform !== 'win32' } = {}) {
  const inlineKey = env?.AGENT_LB_CONFIG_KEY;
  const keyFile = env?.AGENT_LB_CONFIG_KEY_FILE;

  if (inlineKey !== undefined && inlineKey !== '') {
    const key = parseConfigKeyMaterial(inlineKey);
    return { key, source: 'env', kekId: computeKekId(key) };
  }

  if (keyFile !== undefined && String(keyFile).trim() !== '') {
    const filePath = String(keyFile).trim();
    let lst;
    try {
      lst = await lstat(filePath);
    } catch (err) {
      throw cryptoError('AGENTLB_CONFIG_KEY_ERROR', `cannot read AGENT_LB_CONFIG_KEY_FILE (${filePath}): ${err.message}`, err);
    }
    if (lst.isSymbolicLink()) {
      throw cryptoError('AGENTLB_CONFIG_KEY_ERROR', `AGENT_LB_CONFIG_KEY_FILE must not be a symbolic link: ${filePath}`);
    }
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
    let fh;
    let raw;
    try {
      fh = await open(filePath, openFlags);
      const st = await fh.stat();
      if (!st.isFile()) {
        throw cryptoError('AGENTLB_CONFIG_KEY_ERROR', `AGENT_LB_CONFIG_KEY_FILE is not a regular file: ${filePath}`);
      }
      if (checkPermissions && (st.mode & 0o077) !== 0) {
        throw cryptoError(
          'AGENTLB_CONFIG_KEY_ERROR',
          `AGENT_LB_CONFIG_KEY_FILE (${filePath}) has insecure permissions (expected 0600, refusing group/world access)`,
        );
      }
      raw = await fh.readFile();
    } catch (err) {
      if (err?.code === 'AGENTLB_CONFIG_KEY_ERROR') throw err;
      throw cryptoError('AGENTLB_CONFIG_KEY_ERROR', `cannot read AGENT_LB_CONFIG_KEY_FILE (${filePath}): ${err.message}`, err);
    } finally {
      await fh?.close().catch(() => {});
    }
    const key = parseConfigKeyMaterial(raw);
    return { key, source: 'file', kekId: computeKekId(key) };
  }

  return null;
}

export function computeKekId(kek) {
  return createHash('sha256').update(kek).digest('hex').slice(0, 8);
}

/**
 * Synchronous, non-secret status summary of optional config-at-rest encryption.
 * Never returns raw key material or filesystem paths.
 */
export function getStorageEncryptionStatus({ env = process.env } = {}) {
  const inlineKey = env?.AGENT_LB_CONFIG_KEY;
  if (inlineKey !== undefined && inlineKey !== '') {
    let key = null;
    try {
      key = parseConfigKeyMaterial(inlineKey);
      return {
        enabled: true,
        source: 'env',
        algorithm: 'aes-256-gcm',
        kekId: computeKekId(key),
      };
    } catch {
      return {
        enabled: false,
        source: 'env',
        algorithm: null,
        kekId: null,
        error: 'invalid key configuration',
      };
    } finally {
      if (key) key.fill(0);
    }
  }
  const keyFile = env?.AGENT_LB_CONFIG_KEY_FILE;
  if (keyFile !== undefined && String(keyFile).trim() !== '') {
    return {
      enabled: true,
      source: 'file',
      algorithm: 'aes-256-gcm',
      kekId: null,
    };
  }
  return {
    enabled: false,
    source: null,
    algorithm: null,
    kekId: null,
  };
}

export function isEncryptedConfigEnvelope(obj) {
  return Boolean(
    obj
    && typeof obj === 'object'
    && !Array.isArray(obj)
    && obj.schema === CONFIG_ENVELOPE_SCHEMA,
  );
}

/**
 * Encrypts a config object into an AES-256-GCM envelope using a fresh random DEK.
 */
export function encryptConfigEnvelope(configObj, kek) {
  const kekBuf = parseConfigKeyMaterial(kek);
  const dek = randomBytes(32);
  try {
    const dataIv = randomBytes(12);
    const dataCipher = createCipheriv('aes-256-gcm', dek, dataIv);
    dataCipher.setAAD(DATA_AAD);
    const plaintext = Buffer.from(JSON.stringify(configObj), 'utf8');
    const ciphertext = Buffer.concat([dataCipher.update(plaintext), dataCipher.final()]);
    const dataTag = dataCipher.getAuthTag();

    const dekIv = randomBytes(12);
    const dekCipher = createCipheriv('aes-256-gcm', kekBuf, dekIv);
    dekCipher.setAAD(DEK_AAD);
    const wrappedDek = Buffer.concat([dekCipher.update(dek), dekCipher.final()]);
    const dekTag = dekCipher.getAuthTag();

    return {
      schema: CONFIG_ENVELOPE_SCHEMA,
      alg: 'aes-256-gcm',
      kdf: 'raw-kek-wrap',
      kekId: computeKekId(kekBuf),
      wrappedDek: wrappedDek.toString('base64'),
      dekIv: dekIv.toString('base64'),
      dekTag: dekTag.toString('base64'),
      iv: dataIv.toString('base64'),
      tag: dataTag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  } finally {
    dek.fill(0);
    kekBuf.fill(0);
  }
}

/**
 * Decrypts an AES-256-GCM config envelope. Throws fail-closed on missing key,
 * invalid fields, wrong key, or authentication tag mismatch.
 */
export function decryptConfigEnvelope(envelope, kek) {
  if (!isEncryptedConfigEnvelope(envelope)) {
    throw cryptoError('AGENTLB_CONFIG_DECRYPT_ERROR', 'not a valid encrypted config envelope');
  }
  if (envelope.alg !== 'aes-256-gcm') {
    throw cryptoError('AGENTLB_CONFIG_DECRYPT_ERROR', `unsupported config encryption algorithm: ${envelope.alg}`);
  }
  if (!kek) {
    throw cryptoError(
      'AGENTLB_CONFIG_DECRYPT_ERROR',
      'config file is encrypted (agent-lb-config-envelope-v1) but AGENT_LB_CONFIG_KEY / AGENT_LB_CONFIG_KEY_FILE is not set',
    );
  }

  const kekBuf = parseConfigKeyMaterial(kek);
  let dek = null;
  try {
    for (const field of ['wrappedDek', 'dekIv', 'dekTag', 'iv', 'tag', 'ciphertext']) {
      if (typeof envelope[field] !== 'string' || !envelope[field]) {
        throw cryptoError('AGENTLB_CONFIG_DECRYPT_ERROR', `encrypted config envelope missing field: ${field}`);
      }
    }
    const wrappedDek = Buffer.from(envelope.wrappedDek, 'base64');
    const dekIv = Buffer.from(envelope.dekIv, 'base64');
    const dekTag = Buffer.from(envelope.dekTag, 'base64');
    const dataIv = Buffer.from(envelope.iv, 'base64');
    const dataTag = Buffer.from(envelope.tag, 'base64');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

    if (dekIv.length !== 12 || dataIv.length !== 12 || dekTag.length !== 16 || dataTag.length !== 16) {
      throw cryptoError('AGENTLB_CONFIG_DECRYPT_ERROR', 'encrypted config envelope has invalid IV or GCM auth tag length');
    }

    const dekDecipher = createDecipheriv('aes-256-gcm', kekBuf, dekIv);
    dekDecipher.setAAD(DEK_AAD);
    dekDecipher.setAuthTag(dekTag);
    dek = Buffer.concat([dekDecipher.update(wrappedDek), dekDecipher.final()]);
    if (dek.length !== 32) {
      throw cryptoError('AGENTLB_CONFIG_DECRYPT_ERROR', 'unwrapped DEK has invalid length');
    }

    const dataDecipher = createDecipheriv('aes-256-gcm', dek, dataIv);
    dataDecipher.setAAD(DATA_AAD);
    dataDecipher.setAuthTag(dataTag);
    const plaintext = Buffer.concat([dataDecipher.update(ciphertext), dataDecipher.final()]).toString('utf8');

    const parsed = JSON.parse(plaintext);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw cryptoError('AGENTLB_CONFIG_DECRYPT_ERROR', 'decrypted config root must be a JSON object');
    }
    return parsed;
  } catch (err) {
    if (err?.code === 'AGENTLB_CONFIG_DECRYPT_ERROR' || err?.code === 'AGENTLB_CONFIG_KEY_ERROR') {
      throw err;
    }
    throw cryptoError(
      'AGENTLB_CONFIG_DECRYPT_ERROR',
      'failed to decrypt config envelope: wrong key or corrupted/tampered config file',
      err,
    );
  } finally {
    if (dek) dek.fill(0);
    kekBuf.fill(0);
  }
}
