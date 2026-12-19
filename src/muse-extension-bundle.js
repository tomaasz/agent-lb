// @ts-check
// Zero-dependency packager & manifest verifier for `clients/muse-session-exporter/`.
// Produces deterministic SHA-256 metadata, JSON file payloads (for the Native Messaging
// 1-click self-updater), and standard STORED ZIP archives (for manual download).

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MUSE_EXTENSION_DIR = fileURLToPath(
  new URL('../clients/muse-session-exporter', import.meta.url),
);

const ALLOWED_EXT_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}\.(?:json|js|html|md|css|png|svg)$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const MAX_SINGLE_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;

/** @type {Uint32Array | null} */
let crcTable = null;

function getCrcTable() {
  if (crcTable) return crcTable;
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  crcTable = tbl;
  return tbl;
}

/**
 * Compute standard IEEE 802.3 CRC-32 for ZIP headers.
 *
 * @param {Buffer} buf
 * @returns {number}
 */
function crc32(buf) {
  const tbl = getCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = tbl[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Validate a flat extension filename (no subdirectories, no traversal, safe extensions only).
 *
 * @param {any} name
 * @returns {boolean}
 */
export function isAllowedExtensionFilename(name) {
  if (typeof name !== 'string') return false;
  if (!name || name.includes('..') || name.includes('/') || name.includes('\\')) return false;
  return ALLOWED_EXT_FILE_RE.test(name);
}

/**
 * Build a deterministic, standard STORED (uncompressed, method 0) ZIP buffer
 * compatible with Windows PowerShell `Expand-Archive`, Chrome/OS unzip, and `unzip`.
 *
 * @param {Array<{ name: string, data: Buffer }>} entries
 * @returns {Buffer}
 */
export function buildStoredZip(entries) {
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;
  // Deterministic DOS time/date (2026-01-01 00:00:00)
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = entry.data;
    const sum = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(0, 8); // Compression: STORED
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(sum, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field len
    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(0, 10); // STORED
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(sum, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra len
    centralHeader.writeUInt16LE(0, 32); // Comment len
    centralHeader.writeUInt16LE(0, 34); // Disk number
    centralHeader.writeUInt16LE(0, 36); // Internal attrs
    centralHeader.writeUInt32LE(0, 38); // External attrs
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Central dir start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // Comment len

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/**
 * Read and verify all whitelisted extension files from `extDir`.
 *
 * @param {string} [extDir]
 */
export function loadMuseExtensionBundle(extDir = DEFAULT_MUSE_EXTENSION_DIR) {
  const dirEntries = readdirSync(extDir).sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
  /** @type {Array<{ name: string, size: number, sha256: string, contentBase64: string, data: Buffer }>} */
  const rawFiles = [];
  let totalBytes = 0;

  for (const name of dirEntries) {
    if (!isAllowedExtensionFilename(name)) continue;
    const fullPath = join(extDir, name);
    const stat = lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    if (stat.size > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`Extension file "${name}" exceeds size limit`);
    }
    const data = readFileSync(fullPath);
    totalBytes += data.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error('Extension bundle exceeds total size limit');
    }
    const fileSha = createHash('sha256').update(data).digest('hex');
    rawFiles.push({
      name,
      size: data.length,
      sha256: fileSha,
      contentBase64: data.toString('base64'),
      data,
    });
  }

  const manifestEntry = rawFiles.find((f) => f.name === 'manifest.json');
  if (!manifestEntry) {
    throw new Error('Extension manifest.json not found');
  }
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  const version = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  if (manifest?.manifest_version !== 3 || !SEMVER_RE.test(version)) {
    throw new Error('Invalid MV3 manifest.json version');
  }

  const bundleHash = createHash('sha256');
  for (const f of rawFiles) {
    bundleHash.update(`${f.name}\0${f.sha256}\n`, 'utf8');
  }
  const sha256 = bundleHash.digest('hex');

  return {
    version,
    sha256,
    fileCount: rawFiles.length,
    totalBytes,
    files: rawFiles.map(({ name, size, sha256: fileSha, contentBase64 }) => ({
      name,
      size,
      sha256: fileSha,
      contentBase64,
    })),
    _rawEntries: rawFiles.map(({ name, data }) => ({ name, data })),
  };
}

/**
 * Build a downloadable ZIP archive of `clients/muse-session-exporter/`.
 *
 * @param {string} [extDir]
 */
export function buildMuseExtensionZip(extDir = DEFAULT_MUSE_EXTENSION_DIR) {
  const bundle = loadMuseExtensionBundle(extDir);
  const buffer = buildStoredZip(
    bundle._rawEntries.map((e) => ({ name: `muse-session-exporter/${e.name}`, data: e.data })),
  );
  return {
    version: bundle.version,
    sha256: bundle.sha256,
    filename: `agentlb-muse-extension-v${bundle.version}.zip`,
    buffer,
  };
}
