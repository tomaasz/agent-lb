import { stat } from 'node:fs/promises';
import { safeLine } from '../safe-text.js';

export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const FORBIDDEN_SECRET_FLAGS = new Set(['--api-key', '--key', '--token']);

export class CliClientError extends Error {
  constructor(message, { code = 'CLI_CLIENT_ERROR', status = null, details = null, cause } = {}) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'CliClientError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function stripBrackets(hostname) {
  const s = String(hostname || '').trim().toLowerCase();
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
}

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(stripBrackets(hostname));
}

function defaultPortFor(protocol) {
  return protocol === 'https:' ? 443 : 80;
}

function effectivePort(urlObj) {
  return urlObj.port ? Number(urlObj.port) : defaultPortFor(urlObj.protocol);
}

/**
 * Validate and normalize a remote CLI `--url` target.
 * Enforces `https://` for every non-loopback host, permitting `http://` strictly
 * for `127.0.0.1`, `::1`, and `localhost`. Refuses userinfo, query strings, and fragments.
 */
export function normalizeRemoteUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new CliClientError('Remote --url must be a non-empty URL string', { code: 'INVALID_URL' });
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (err) {
    throw new CliClientError(`Invalid --url value: ${safeLine(rawUrl, 120)}`, {
      code: 'INVALID_URL',
      cause: err,
    });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CliClientError(
      `Unsupported URL scheme "${parsed.protocol.replace(/:$/, '')}" (only https:// or loopback http:// is allowed)`,
      { code: 'INVALID_URL_SCHEME' },
    );
  }
  if (parsed.username || parsed.password) {
    throw new CliClientError(
      'Embedded credentials in --url are forbidden; use AGENT_LB_API_KEY, config.json (0600), or an interactive TTY prompt.',
      { code: 'URL_USERINFO_FORBIDDEN' },
    );
  }
  if (parsed.search || parsed.hash) {
    throw new CliClientError('Query strings and fragments are not permitted in --url', {
      code: 'INVALID_URL',
    });
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new CliClientError(
      'HTTPS is required for non-loopback --url targets (http:// is permitted strictly for 127.0.0.1, ::1, or localhost)',
      { code: 'HTTPS_REQUIRED' },
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Refuse secret-bearing CLI flags (`--api-key`, `--key`, `--token`) so keys
 * never appear in `/proc/<pid>/cmdline` or shell history. Never echoes the value.
 */
export function assertNoArgvSecret(argv) {
  if (!Array.isArray(argv)) return;
  for (const arg of argv) {
    if (typeof arg !== 'string') continue;
    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    if (FORBIDDEN_SECRET_FLAGS.has(flagName)) {
      throw new CliClientError(
        `Refusing secret in CLI arguments (${flagName} is visible in process list). `
          + 'Use AGENT_LB_API_KEY, config.json (0600), or an interactive TTY prompt.',
        { code: 'ARGV_SECRET_FORBIDDEN' },
      );
    }
  }
}

/**
 * Strip any occurrence of `secret` (plain or URL-encoded) from diagnostic text.
 */
export function redactSecret(text, secret) {
  let out = String(text ?? '');
  if (!secret || typeof secret !== 'string') return out;
  out = out.split(secret).join('[REDACTED]');
  const encoded = encodeURIComponent(secret);
  if (encoded && encoded !== secret) {
    out = out.split(encoded).join('[REDACTED]');
  }
  return out;
}

function assertValidApiKey(apiKey, sourceLabel) {
  if (/[\r\n]/.test(apiKey)) {
    throw new CliClientError(`API key from ${sourceLabel} must not contain CR/LF characters`, {
      code: 'INVALID_API_KEY',
    });
  }
  return apiKey.trim();
}

function targetsLocalServer(url, config) {
  if (!url) return true;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const cfgPort = Number(config?.proxy?.port) || 3456;
  if (effectivePort(parsed) !== cfgPort) return false;
  const targetHost = stripBrackets(parsed.hostname);
  const cfgHost = stripBrackets(config?.proxy?.host || '127.0.0.1');
  if (targetHost === cfgHost) return true;
  return isLoopbackHost(targetHost) && (isLoopbackHost(cfgHost) || cfgHost === '0.0.0.0' || cfgHost === '::');
}

/**
 * Resolve remote API credentials in strict precedence order:
 * 1. `env.AGENT_LB_API_KEY` (rejecting CR/LF)
 * 2. Local `config.proxy.apiKey` when targeting the local server (warning on stderr if POSIX mode is looser than 0o600)
 * 3. Interactive masked TTY prompt (`promptFn`) when `isTTY && !json`
 * 4. `null` (loopback fallback)
 */
export async function resolveRemoteAuth({
  url = null,
  config = null,
  configPath = null,
  env = process.env,
  promptFn = null,
  isTTY = Boolean(process.stdin?.isTTY && process.stderr?.isTTY),
  json = false,
  io = process,
  statFn = stat,
  platform = process.platform,
} = {}) {
  const envKeyRaw = env?.AGENT_LB_API_KEY;
  if (typeof envKeyRaw === 'string' && envKeyRaw.trim().length > 0) {
    return { apiKey: assertValidApiKey(envKeyRaw, 'AGENT_LB_API_KEY'), source: 'env' };
  }

  const localKeyRaw = config?.proxy?.apiKey;
  if (targetsLocalServer(url, config) && typeof localKeyRaw === 'string' && localKeyRaw.trim().length > 0) {
    const apiKey = assertValidApiKey(localKeyRaw, 'config.json');
    if (platform !== 'win32' && configPath && typeof statFn === 'function') {
      try {
        const st = await statFn(configPath);
        if (st && typeof st.mode === 'number' && (st.mode & 0o077) !== 0) {
          writeDiag(
            `[AgentLB] Warning: config file permissions on ${safeLine(configPath, 160)} are too open (expected 0600)`,
            io,
          );
        }
      } catch {
        // Ignore stat failures when checking optional local permissions
      }
    }
    return { apiKey, source: 'config' };
  }

  if (isTTY && !json && typeof promptFn === 'function') {
    const entered = await promptFn('AgentLB API key: ');
    if (typeof entered === 'string' && entered.trim().length > 0) {
      return { apiKey: assertValidApiKey(entered, 'interactive prompt'), source: 'prompt' };
    }
  }

  return { apiKey: null, source: 'none' };
}

/** Write pure JSON strictly to stdout. */
export function writeJson(data, io = process, { compact = false } = {}) {
  const payload = compact ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  io.stdout.write(`${payload}\n`);
}

/** Write diagnostic/warning/error messages strictly to stderr. */
export function writeDiag(message, io = process) {
  io.stderr.write(`${message}\n`);
}

/**
 * Parse a `--flag value` or `--flag=value` CLI argument.
 * Returns `null` if absent, or throws `CliClientError` when present without a value.
 */
export function parseFlagValue(argv, flag) {
  if (!Array.isArray(argv)) return null;
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === flag) {
      const next = argv[i + 1];
      if (next === undefined || next === '' || next.startsWith('--')) {
        throw new CliClientError(`Missing value for ${flag}`, { code: 'MISSING_FLAG_VALUE' });
      }
      return next;
    }
    if (typeof arg === 'string' && arg.startsWith(prefix)) {
      const val = arg.slice(prefix.length);
      if (!val) {
        throw new CliClientError(`Missing value for ${flag}`, { code: 'MISSING_FLAG_VALUE' });
      }
      return val;
    }
  }
  return null;
}

function createRequestSignal(timeoutMs, externalSignal) {
  if (!(timeoutMs > 0) && !externalSignal) {
    return { signal: undefined, cleanup() {} };
  }
  if (!externalSignal) {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup() {} };
  }
  if (!(timeoutMs > 0)) {
    return { signal: externalSignal, cleanup() {} };
  }
  const controller = new AbortController();
  let timer = null;
  const onExternalAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(externalSignal.reason || new DOMException('Aborted', 'AbortError'));
    }
  };
  if (externalSignal.aborted) {
    onExternalAbort();
  } else {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
      }
    }, timeoutMs);
  }
  return {
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      externalSignal.removeEventListener('abort', onExternalAbort);
    },
  };
}

function parseSseFrame(rawFrame) {
  let id = null;
  let event = 'message';
  const dataLines = [];
  for (const rawLine of rawFrame.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colon = rawLine.indexOf(':');
    const field = colon >= 0 ? rawLine.slice(0, colon) : rawLine;
    let value = colon >= 0 ? rawLine.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') {
      id = value;
    } else if (field === 'event') {
      event = value || 'message';
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) return null;
  return { id, event, data: dataLines.join('\n') };
}

export class RemoteCliClient {
  constructor({
    baseUrl,
    apiKey = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = MAX_RESPONSE_BYTES,
  } = {}) {
    this.baseUrl = normalizeRemoteUrl(baseUrl);
    this.apiKey = apiKey != null && String(apiKey).trim()
      ? assertValidApiKey(String(apiKey), 'client')
      : null;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
  }

  buildUrl(path, query = null) {
    const cleanPath = String(path || '/').startsWith('/') ? String(path) : `/${path}`;
    const urlObj = new URL(`${this.baseUrl}${cleanPath}`);
    if (query && typeof query === 'object') {
      for (const [key, val] of Object.entries(query)) {
        if (val === undefined || val === null || val === '') continue;
        urlObj.searchParams.set(key, String(val));
      }
    }
    return urlObj.toString();
  }

  async _readBoundedText(res) {
    const declared = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > this.maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      throw new CliClientError(`Response body exceeds ${this.maxBytes} byte limit (${declared} bytes)`, {
        code: 'RESPONSE_TOO_LARGE',
        status: res.status ?? null,
      });
    }
    if (typeof res.body?.getReader !== 'function') {
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > this.maxBytes) {
        throw new CliClientError(`Response body exceeds ${this.maxBytes} byte limit`, {
          code: 'RESPONSE_TOO_LARGE',
          status: res.status ?? null,
        });
      }
      return text;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(String(value), 'utf8');
        total += buf.byteLength;
        if (total > this.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new CliClientError(`Response body exceeds ${this.maxBytes} byte limit`, {
            code: 'RESPONSE_TOO_LARGE',
            status: res.status ?? null,
          });
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async request(method, path, { body, headers = {}, query, timeoutMs = this.timeoutMs, signal } = {}) {
    const targetUrl = this.buildUrl(path, query);
    const reqHeaders = {
      Accept: 'application/json',
      'X-Requested-With': 'agent-lb-cli',
      ...headers,
    };
    if (this.apiKey) reqHeaders['x-api-key'] = this.apiKey;
    if (body !== undefined) reqHeaders['content-type'] = 'application/json';

    const { signal: reqSignal, cleanup } = createRequestSignal(timeoutMs, signal);
    let res;
    try {
      res = await this.fetchImpl(targetUrl, {
        method,
        headers: reqHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
        signal: reqSignal,
      });
    } catch (err) {
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      const msg = isTimeout
        ? `Request timed out after ${timeoutMs}ms`
        : redactSecret(safeLine(err?.message || String(err), 240), this.apiKey);
      throw new CliClientError(msg, {
        code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
        cause: err,
      });
    } finally {
      cleanup();
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw new CliClientError(
        `Refusing HTTP redirect (${res.status}) to protect credentials`,
        { code: 'REDIRECT_REFUSED', status: res.status },
      );
    }

    const raw = await this._readBoundedText(res);
    let payload = null;
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }
    }

    if (!res.ok) {
      const serverMsg = typeof payload?.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : `HTTP ${res.status}`;
      const safeMsg = redactSecret(safeLine(serverMsg, 240), this.apiKey);
      const code = res.status === 401 || res.status === 403 ? 'AUTH_FAILED' : 'HTTP_ERROR';
      throw new CliClientError(safeMsg, { code, status: res.status, details: payload });
    }

    if (payload && payload.ok === false) {
      const safeMsg = redactSecret(safeLine(payload.error || 'request rejected', 240), this.apiKey);
      throw new CliClientError(safeMsg, { code: 'API_ERROR', status: res.status, details: payload });
    }

    return payload;
  }

  async *openSse(path, { query, lastEventId = null, signal } = {}) {
    const targetUrl = this.buildUrl(path, query);
    const reqHeaders = {
      Accept: 'text/event-stream',
      'X-Requested-With': 'agent-lb-cli',
    };
    if (this.apiKey) reqHeaders['x-api-key'] = this.apiKey;
    if (lastEventId !== null && lastEventId !== undefined && String(lastEventId).trim() !== '') {
      reqHeaders['Last-Event-ID'] = String(lastEventId).trim();
    }

    let res;
    try {
      res = await this.fetchImpl(targetUrl, {
        method: 'GET',
        headers: reqHeaders,
        redirect: 'manual',
        signal,
      });
    } catch (err) {
      const isAbort = err?.name === 'AbortError' || err?.name === 'TimeoutError';
      const msg = redactSecret(safeLine(err?.message || String(err), 240), this.apiKey);
      throw new CliClientError(msg, {
        code: isAbort ? 'ABORTED' : 'NETWORK_ERROR',
        cause: err,
      });
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw new CliClientError(
        `Refusing HTTP redirect (${res.status}) to protect credentials`,
        { code: 'REDIRECT_REFUSED', status: res.status },
      );
    }

    if (!res.ok) {
      const raw = await this._readBoundedText(res).catch(() => '');
      let payload = null;
      try {
        payload = raw ? JSON.parse(raw) : null;
      } catch {
        payload = null;
      }
      const msg = redactSecret(
        safeLine(payload?.error || `HTTP ${res.status}`, 240),
        this.apiKey,
      );
      throw new CliClientError(msg, {
        code: res.status === 401 || res.status === 403 ? 'AUTH_FAILED' : 'HTTP_ERROR',
        status: res.status,
        details: payload,
      });
    }

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      await res.body?.cancel?.().catch(() => {});
      throw new CliClientError(
        `Expected text/event-stream response, got "${safeLine(contentType || 'none', 80)}"`,
        { code: 'INVALID_CONTENT_TYPE', status: res.status },
      );
    }

    if (typeof res.body?.getReader !== 'function') {
      throw new CliClientError('SSE response body is not a readable stream', {
        code: 'STREAM_UNSUPPORTED',
        status: res.status,
      });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const bytes = value instanceof Uint8Array ? value : Buffer.from(String(value), 'utf8');
        buffer += decoder.decode(bytes, { stream: true });
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() || '';
        for (const rawFrame of parts) {
          const parsed = parseSseFrame(rawFrame);
          if (parsed) yield parsed;
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const trailing = parseSseFrame(buffer);
        if (trailing) yield trailing;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock?.();
    }
  }
}

export async function createRemoteClient({
  url = null,
  config = null,
  configPath = null,
  env = process.env,
  argv = [],
  fetchImpl = globalThis.fetch,
  promptFn = null,
  isTTY = Boolean(process.stdin?.isTTY && process.stderr?.isTTY),
  json = false,
  io = process,
  statFn = stat,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  platform = process.platform,
} = {}) {
  assertNoArgvSecret(argv);
  const port = Number(config?.proxy?.port) || 3456;
  const baseUrl = url ? normalizeRemoteUrl(url) : `http://127.0.0.1:${port}`;
  const { apiKey, source } = await resolveRemoteAuth({
    url: url ? baseUrl : null,
    config,
    configPath,
    env,
    promptFn,
    isTTY,
    json,
    io,
    statFn,
    platform,
  });
  const client = new RemoteCliClient({ baseUrl, apiKey, fetchImpl, timeoutMs });
  client.authSource = source;
  return client;
}
