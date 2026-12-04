// Shared Node.js installer core for setup/setup.js and setup/codexlb-setup.js (Phase 23, MOD-02).
// Automatically inlined into an IIFE by src/setup-assets.js when scripts are served over HTTP.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UNSET_URL_MARKER = '__AGENT_LB' + '_URL__';

function normalizeServerUrl(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\/+$/, '');
}

function isUnsetServerUrl(url) {
  const norm = normalizeServerUrl(url);
  return !norm || norm === UNSET_URL_MARKER;
}

function isValidServerUrl(url) {
  const norm = normalizeServerUrl(url);
  if (!norm || norm === UNSET_URL_MARKER || /[\r\n]/.test(norm)) return false;
  try {
    const parsed = new URL(norm);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function hasInvalidKeyChars(key) {
  return typeof key !== 'string' || !key.trim() || /[\r\n]/.test(key);
}

function detectWsl() {
  if (process.platform !== 'linux') return false;
  if (process.env.WSL_INTEROP || process.env.WSL_DISTRO_NAME) return true;
  try {
    return fs.readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');
  } catch {
    return false;
  }
}

function backupFileSecure(filePath, suffix = null) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const backupPath = `${filePath}.bak-${suffix || Date.now()}`;
  fs.copyFileSync(filePath, backupPath);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(backupPath, 0o600); } catch { /* ignore */ }
  }
  return backupPath;
}

function writeFileAtomicSecure(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmpPath, content, { mode });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(tmpPath, mode); } catch { /* ignore */ }
  }
  fs.renameSync(tmpPath, filePath);
}

module.exports = {
  UNSET_URL_MARKER,
  normalizeServerUrl,
  isUnsetServerUrl,
  isValidServerUrl,
  hasInvalidKeyChars,
  detectWsl,
  backupFileSecure,
  writeFileAtomicSecure,
};
