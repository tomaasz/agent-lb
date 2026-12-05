// @ts-check
// 1Password VaultProvider adapter supporting:
// 1. 1Password CLI (`op`) with a read-only Service Account Token passed via
//    minimal child-process environment (`OP_SERVICE_ACCOUNT_TOKEN`), NEVER argv.
// 2. 1Password Connect Server REST API (`GET /v1/vaults`, `/items`, `/items/{id}`)
//    using zero-dependency Node fetch with strict redirect refusal & byte cap.

import { execFile } from 'node:child_process';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { promisify } from 'node:util';
import {
  classifyConnectIp,
  DEFAULT_VAULT_MAX_ITEMS,
  DEFAULT_VAULT_TIMEOUT_MS,
  validateConnectUrl,
} from './vault-provider.js';

const execFileAsync = promisify(execFile);
const MAX_CLI_BUFFER = 4 * 1024 * 1024;
const MAX_HTTP_BYTES = 2 * 1024 * 1024;
const CTRL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * Reject CLI flag injection (`--...` / `-...`), path traversal (`.`, `..`, `/`, `\`),
 * and control chars before passing user-controlled identifiers to `op` or Connect URLs.
 *
 * @param {string} value
 * @param {string} label
 */
function assertSafeVaultIdentifier(value, label) {
  const s = String(value ?? '').trim();
  if (!s) throw new Error(`${label} is required`);
  if (
    s === '.' ||
    s === '..' ||
    s.startsWith('-') ||
    s.includes('/') ||
    s.includes('\\') ||
    CTRL_CHAR_RE.test(s) ||
    s.length > 256
  ) {
    throw new Error(`Invalid ${label}`);
  }
  return s;
}

/**
 * DNS lookup wrapper for 1Password Connect requests that resolves ALL records
 * (`{ all: true }`), blocks cloud metadata / link-local / unspecified IPs
 * unconditionally, blocks private IPs when `allowPrivateConnect` is false, and
 * refuses plaintext `http:` to public IPs (mitigating DNS rebinding & token leaks).
 *
 * @param {{ allowPrivateConnect?: boolean, protocol: string, lookup?: typeof dns.lookup }} opts
 */
export function createConnectLookup({ allowPrivateConnect = false, protocol, lookup = dns.lookup }) {
  /**
   * @param {string} hostname
   * @param {any} options
   * @param {any} cb
   */
  return (hostname, options, cb) => {
    let opts = options;
    let callback = cb;
    if (typeof opts === 'function') {
      callback = opts;
      opts = {};
    }
    lookup(hostname, { ...opts, all: true }, (err, addrs) => {
      if (err) return callback(err);
      const list = Array.isArray(addrs)
        ? addrs
        : (addrs ? [{ address: String(addrs), family: net.isIP(String(addrs)) }] : []);
      if (list.length === 0) {
        return callback(new Error(`1Password Connect host ${hostname} resolved to no addresses`));
      }
      for (const entry of list) {
        const cls = classifyConnectIp(entry?.address);
        if (cls === 'forbidden') {
          return callback(new Error(`1Password Connect host ${hostname} resolved to forbidden address`));
        }
        if (cls === 'private' && !allowPrivateConnect) {
          return callback(new Error(`1Password Connect host ${hostname} resolved to private address (enable allowPrivateConnect)`));
        }
        if (cls === 'public' && protocol === 'http:') {
          return callback(new Error(`1Password Connect refuses plaintext http:// for public host ${hostname}`));
        }
      }
      if (opts?.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

/**
 * Execute a guarded HTTP/HTTPS GET against a 1Password Connect server using
 * pinned DNS lookup, explicit 3xx redirect refusal, TLSv1.2+, timeout, and
 * bounded response body cap.
 *
 * @param {string} fullUrl
 * @param {{ token: string, allowPrivateConnect: boolean, timeoutMs: number, lookup?: typeof dns.lookup }} opts
 */
async function guardedConnectGetText(fullUrl, { token, allowPrivateConnect, timeoutMs, lookup = dns.lookup }) {
  const parsed = new URL(fullUrl);
  const isHttps = parsed.protocol === 'https:';
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80);
  const reqPath = `${parsed.pathname}${parsed.search}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    /** @param {Error} err */
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    /** @param {{ status: number, text: string }} result */
    const succeed = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const reqOptions = {
      hostname: cleanHost,
      port,
      path: reqPath,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      lookup: createConnectLookup({ allowPrivateConnect, protocol: parsed.protocol, lookup }),
      agent: false,
      timeout: timeoutMs,
      ...(isHttps
        ? {
            servername: net.isIP(cleanHost) ? undefined : cleanHost,
            minVersion: 'TLSv1.2',
            rejectUnauthorized: true,
          }
        : {}),
    };

    const onResponse = (/** @type {import('node:http').IncomingMessage} */ res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) {
        res.destroy();
        fail(new Error(`1Password Connect unexpected redirect HTTP ${status}`));
        return;
      }
      const cl = Number(res.headers['content-length']);
      if (Number.isFinite(cl) && cl > MAX_HTTP_BYTES) {
        res.destroy();
        fail(new Error(`1Password Connect response exceeds ${MAX_HTTP_BYTES} bytes`));
        return;
      }
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_HTTP_BYTES) {
          res.destroy();
          fail(new Error(`1Password Connect response exceeds ${MAX_HTTP_BYTES} bytes`));
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        succeed({ status, text: Buffer.concat(chunks, total).toString('utf8') });
      });
      res.on('error', (err) => fail(err));
    };

    const req = isHttps
      ? https.request(reqOptions, onResponse)
      : http.request(reqOptions, onResponse);

    req.on('timeout', () => {
      req.destroy(new Error('1Password Connect request timed out'));
    });
    req.on('error', (err) => fail(err));
    req.end();
  });
}

/**
 * Redact accidental 1Password service-account or Connect tokens from stderr.
 *
 * @param {string} raw
 * @param {string} [token]
 */
function sanitizeCliErrorText(raw, token = '') {
  let text = String(raw || 'unknown error').trim();
  if (token) text = text.split(token).join('[REDACTED]');
  text = text.replace(/\bops_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]');
  return text.slice(0, 200);
}

/**
 * Build a minimal environment for the `op` child process so AgentLB secrets
 * (`AGENT_LB_*`, upstream keys, etc.) are never exposed to child processes.
 *
 * @param {string} serviceAccountToken
 * @param {Record<string, string | undefined>} [baseEnv]
 */
export function buildOpChildEnv(serviceAccountToken, baseEnv = process.env) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const key of ['PATH', 'HOME', 'USER', 'USERPROFILE', 'SYSTEMROOT', 'TEMP', 'TMP', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) {
    if (baseEnv?.[key]) env[key] = String(baseEnv[key]);
  }
  env.OP_SERVICE_ACCOUNT_TOKEN = serviceAccountToken;
  env.OP_FORMAT = 'json';
  return env;
}

/**
 * Read a bounded UTF-8 response body from fetch.
 *
 * @param {Response} res
 * @param {number} [maxBytes]
 */
async function readBoundedText(res, maxBytes = MAX_HTTP_BYTES) {
  const cl = Number(res.headers.get('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error(`1Password Connect response exceeds ${maxBytes} bytes`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`1Password Connect response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Normalize a 1Password item payload (identical shape across `op item get` and
 * Connect `GET /v1/vaults/{v}/items/{i}`) into the VaultProvider raw item form.
 *
 * @param {any} raw
 * @param {{ id?: string, name?: string } | null} [vaultMeta]
 */
export function normalizeOnePasswordItem(raw, vaultMeta = null) {
  const urls = Array.isArray(raw?.urls)
    ? raw.urls.map((u) => (typeof u === 'string' ? u : u?.href)).filter(Boolean)
    : [];
  const fields = Array.isArray(raw?.fields)
    ? raw.fields.map((f) => ({
        id: f?.id,
        label: f?.label,
        purpose: f?.purpose,
        type: f?.type,
        value: f?.value,
      }))
    : [];
  return {
    id: String(raw?.id || ''),
    vaultId: raw?.vault?.id ? String(raw.vault.id) : (vaultMeta?.id || null),
    vaultName: raw?.vault?.name ? String(raw.vault.name) : (vaultMeta?.name || null),
    title: typeof raw?.title === 'string' ? raw.title : '',
    category: raw?.category ? String(raw.category) : null,
    tags: Array.isArray(raw?.tags) ? raw.tags.map(String) : [],
    urls,
    fields,
    updatedAt: raw?.updated_at || raw?.updatedAt || null,
  };
}

/**
 * Check whether the `op` CLI binary is available on host.
 *
 * @param {string} [opBinary]
 * @param {{ execFileFn?: any }} [hooks]
 */
export async function probeOpCliAvailable(opBinary = 'op', hooks = {}) {
  const runner = hooks.execFileFn || execFileAsync;
  const pathEnv = hooks.env?.PATH || process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  try {
    const out = await runner(opBinary, ['--version'], {
      timeout: 5000,
      maxBuffer: 64 * 1024,
      env: { PATH: pathEnv },
    });
    const version = String(out?.stdout || '').trim();
    return { available: Boolean(version), version: version || null };
  } catch {
    return { available: false, version: null };
  }
}

/**
 * Create a 1Password VaultProvider adapter instance for `cli` or `connect` mode.
 *
 * @param {any} vaultConfig
 * @param {{ env?: Record<string, string | undefined>, execFileFn?: any, fetchFn?: typeof fetch }} [hooks]
 */
export function createOnePasswordAdapter(vaultConfig, hooks = {}) {
  const cfg = vaultConfig && typeof vaultConfig === 'object' ? vaultConfig : {};
  const env = hooks.env || process.env;
  const mode = cfg.mode === 'connect' ? 'connect' : 'cli';
  const timeoutMs = Number.isFinite(Number(cfg.timeoutMs)) ? Number(cfg.timeoutMs) : DEFAULT_VAULT_TIMEOUT_MS;
  const maxItems = Number.isInteger(Number(cfg.maxItems)) ? Number(cfg.maxItems) : DEFAULT_VAULT_MAX_ITEMS;

  if (mode === 'cli') {
    const opBinary = cfg.opBinary || 'op';
    const token = cfg.serviceAccountToken || (env?.OP_SERVICE_ACCOUNT_TOKEN ? String(env.OP_SERVICE_ACCOUNT_TOKEN).trim() : '');
    const runner = hooks.execFileFn || execFileAsync;

    /** @param {string[]} args */
    async function runOp(args) {
      if (!token) {
        throw new Error('1Password Service Account Token is not configured (set config.vault.serviceAccountToken or OP_SERVICE_ACCOUNT_TOKEN)');
      }
      const childEnv = buildOpChildEnv(token, env);
      let stdout;
      try {
        const res = await runner(opBinary, args, {
          env: childEnv,
          timeout: timeoutMs,
          maxBuffer: MAX_CLI_BUFFER,
          windowsHide: true,
        });
        stdout = String(res?.stdout || '');
      } catch (err) {
        const msg = err?.code === 'ENOENT'
          ? `1Password CLI ("${opBinary}") is not installed on server`
          : `1Password CLI failed: ${sanitizeCliErrorText(err?.stderr || err?.message || 'unknown error', token)}`;
        throw new Error(msg);
      }
      try {
        return JSON.parse(stdout || '[]');
      } catch {
        throw new Error('1Password CLI returned non-JSON output');
      }
    }

    return {
      provider: '1password',
      mode: 'cli',
      async listVaults() {
        const raw = await runOp(['vault', 'list', '--format=json']);
        if (!Array.isArray(raw)) return [];
        return raw.map((v) => ({ id: String(v?.id || ''), name: String(v?.name || '') })).filter((v) => v.id);
      },
      /**
       * @param {{ vaults?: string[], tag?: string | null, limit?: number }} [opts]
       */
      async listDetailedItems({ vaults = cfg.vaults || [], tag = cfg.tag || null, limit = maxItems } = {}) {
        const allVaults = await this.listVaults();
        const wanted = Array.isArray(vaults) && vaults.length > 0
          ? allVaults.filter((v) => vaults.some((w) => w.toLowerCase() === v.name.toLowerCase() || w === v.id))
          : allVaults;

        /** @type {any[]} */
        const detailed = [];
        const cap = Math.max(1, Math.min(Number(limit) || maxItems, maxItems));
        for (const v of wanted) {
          if (detailed.length >= cap) break;
          const safeVaultId = assertSafeVaultIdentifier(v.id, 'vaultId');
          const listArgs = ['item', 'list', '--vault', safeVaultId, '--format=json'];
          if (tag) listArgs.push('--tags', assertSafeVaultIdentifier(tag, 'tag'));
          const summaries = await runOp(listArgs);
          if (!Array.isArray(summaries)) continue;
          for (const sum of summaries) {
            if (detailed.length >= cap) break;
            if (!sum?.id) continue;
            const safeItemId = assertSafeVaultIdentifier(String(sum.id), 'itemId');
            const full = await runOp(['item', 'get', safeItemId, '--vault', safeVaultId, '--format=json']);
            detailed.push(normalizeOnePasswordItem(full, v));
          }
        }
        return { vaults: wanted, items: detailed };
      },
      /**
       * @param {string} itemId
       * @param {string | null} [vaultId]
       */
      async getItem(itemId, vaultId = null) {
        if (!itemId || typeof itemId !== 'string') throw new Error('itemId is required');
        const safeItemId = assertSafeVaultIdentifier(itemId, 'itemId');
        const args = ['item', 'get', safeItemId, '--format=json'];
        if (vaultId && typeof vaultId === 'string' && vaultId.trim()) {
          args.push('--vault', assertSafeVaultIdentifier(vaultId, 'vaultId'));
        }
        const full = await runOp(args);
        return normalizeOnePasswordItem(full, vaultId ? { id: vaultId.trim(), name: full?.vault?.name || '' } : null);
      },
    };
  }

  // Mode: 'connect' (1Password Connect REST API)
  const rawUrl = cfg.connectUrl || (env?.OP_CONNECT_HOST ? String(env.OP_CONNECT_HOST).trim() : '');
  const token = cfg.connectToken || (env?.OP_CONNECT_TOKEN ? String(env.OP_CONNECT_TOKEN).trim() : '');
  const customFetch = typeof hooks.fetchFn === 'function' ? hooks.fetchFn : null;
  const customLookup = hooks.lookup || dns.lookup;

  /** @param {string} path */
  async function connectGet(path) {
    if (!rawUrl) {
      throw new Error('1Password Connect URL is not configured (set config.vault.connectUrl or OP_CONNECT_HOST)');
    }
    if (!token) {
      throw new Error('1Password Connect token is not configured (set config.vault.connectToken or OP_CONNECT_TOKEN)');
    }
    const allowPrivateConnect = Boolean(cfg.allowPrivateConnect);
    const baseUrl = validateConnectUrl(rawUrl, { allowPrivateConnect });
    const fullUrl = `${baseUrl}${path}`;

    let status;
    let text;
    if (customFetch) {
      const res = await customFetch(fullUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      text = await readBoundedText(res, MAX_HTTP_BYTES);
    } else {
      const out = await guardedConnectGetText(fullUrl, {
        token,
        allowPrivateConnect,
        timeoutMs,
        lookup: customLookup,
      });
      status = out.status;
      text = out.text;
    }

    if (status < 200 || status >= 300) {
      throw new Error(`1Password Connect HTTP ${status}`);
    }
    try {
      return JSON.parse(text || '[]');
    } catch {
      throw new Error('1Password Connect returned invalid JSON');
    }
  }

  return {
    provider: '1password',
    mode: 'connect',
    async listVaults() {
      const raw = await connectGet('/v1/vaults');
      if (!Array.isArray(raw)) return [];
      return raw.map((v) => ({ id: String(v?.id || ''), name: String(v?.name || '') })).filter((v) => v.id);
    },
    /**
     * @param {{ vaults?: string[], tag?: string | null, limit?: number }} [opts]
     */
    async listDetailedItems({ vaults = cfg.vaults || [], tag = cfg.tag || null, limit = maxItems } = {}) {
      const allVaults = await this.listVaults();
      const wanted = Array.isArray(vaults) && vaults.length > 0
        ? allVaults.filter((v) => vaults.some((w) => w.toLowerCase() === v.name.toLowerCase() || w === v.id))
        : allVaults;

      /** @type {any[]} */
      const detailed = [];
      const cap = Math.max(1, Math.min(Number(limit) || maxItems, maxItems));
      const wantedTagLower = tag ? String(tag).trim().toLowerCase() : null;

      for (const v of wanted) {
        if (detailed.length >= cap) break;
        const safeVaultId = assertSafeVaultIdentifier(v.id, 'vaultId');
        const summaries = await connectGet(`/v1/vaults/${encodeURIComponent(safeVaultId)}/items`);
        if (!Array.isArray(summaries)) continue;
        for (const sum of summaries) {
          if (detailed.length >= cap) break;
          if (!sum?.id) continue;
          if (wantedTagLower) {
            const itemTags = Array.isArray(sum.tags) ? sum.tags.map((t) => String(t).toLowerCase()) : [];
            if (!itemTags.includes(wantedTagLower)) continue;
          }
          const safeItemId = assertSafeVaultIdentifier(String(sum.id), 'itemId');
          const full = await connectGet(`/v1/vaults/${encodeURIComponent(safeVaultId)}/items/${encodeURIComponent(safeItemId)}`);
          detailed.push(normalizeOnePasswordItem(full, v));
        }
      }
      return { vaults: wanted, items: detailed };
    },
    /**
     * @param {string} itemId
     * @param {string | null} [vaultId]
     */
    async getItem(itemId, vaultId = null) {
      if (!itemId || typeof itemId !== 'string') throw new Error('itemId is required');
      if (!vaultId || typeof vaultId !== 'string' || !vaultId.trim()) {
        throw new Error('vaultId is required in 1Password Connect mode');
      }
      const safeVaultId = assertSafeVaultIdentifier(vaultId, 'vaultId');
      const safeItemId = assertSafeVaultIdentifier(itemId, 'itemId');
      const full = await connectGet(`/v1/vaults/${encodeURIComponent(safeVaultId)}/items/${encodeURIComponent(safeItemId)}`);
      return normalizeOnePasswordItem(full, { id: safeVaultId, name: full?.vault?.name || '' });
    },
  };
}
