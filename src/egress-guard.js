// Egress pinning — refuse to spend an account from the wrong exit IP.
//
// When a VPN drops mid-session, traffic silently continues from the machine's
// own address. Anthropic answers a request from an unexpected region with 403
// "Request not allowed", and Claude Code reads that 403 as a dead session and
// asks for a re-login — over a network event, with the token still valid. The
// account has already been used from the new address by then.
//
// So the check belongs BEFORE the request: if the exit IP is not the pinned
// one, hold the request until the tunnel is back rather than sending it. A held
// request looks like a slow response; a sent one can cost a re-login.
//
// Opt-in: without `egress.pin` in the config this is inert and nothing here runs.

import dns from 'node:dns';
import net from 'node:net';
import https from 'node:https';
import { createHmac } from 'node:crypto';
import { forbiddenAddressReason } from './forward-target.js';

const DEFAULT_CHECK_URL = 'https://api.ipify.org';
const DEFAULT_TTL_MS = 30_000;
const DEFAULT_HOLD_MS = 120_000;
const POLL_MS = 3_000;

export class EgressGuard {
  /**
   * @param {object} opts
   * @param {string|string[]} opts.pin  'auto' (pin whatever is seen first), or one or more allowed IPs
   */
  constructor({ pin, checkUrl = DEFAULT_CHECK_URL, ttlMs = DEFAULT_TTL_MS, holdMs = DEFAULT_HOLD_MS,
    fetchImpl = fetch, pollMs = POLL_MS, log = () => {} } = {}) {
    this.pin = pin || null;
    this.checkUrl = checkUrl;
    this.ttlMs = ttlMs;
    this.holdMs = holdMs;
    this.pollMs = pollMs;
    this._fetch = fetchImpl;
    this.log = log;
    this._ip = null;         // last observed exit IP
    this._checkedAt = 0;     // when it was observed
    this._auto = null;       // the address 'auto' latched onto
    this._inFlight = null;   // coalesces concurrent probes
  }

  enabled() { return !!this.pin; }

  /** The addresses considered correct, once known. */
  allowed() {
    if (this.pin === 'auto') return this._auto ? [this._auto] : [];
    return Array.isArray(this.pin) ? this.pin : [this.pin];
  }

  /**
   * Current exit IP, cached for ttlMs. Returns null when the probe fails — the
   * caller treats that as "unknown", never as "wrong": a probe that cannot
   * complete is usually the same outage that is about to fail the request
   * anyway, and blocking on it would turn a third-party hiccup into an outage
   * of our own.
   */
  async currentIp({ force = false } = {}) {
    if (!force && this._ip && Date.now() - this._checkedAt < this.ttlMs) return this._ip;
    if (this._inFlight) return this._inFlight;

    this._inFlight = (async () => {
      try {
        const res = await this._fetch(this.checkUrl, { signal: AbortSignal.timeout(5_000) });
        const ip = (await res.text()).trim();
        if (!ip) return null;
        this._ip = ip;
        this._checkedAt = Date.now();
        // 'auto' pins the first address it sees. The server starts with the
        // tunnel up in the normal case, so that address is the one to hold for.
        if (this.pin === 'auto' && !this._auto) {
          this._auto = ip;
          this.log(`[AgentLB] Egress pinned to ${ip}`);
        }
        return ip;
      } catch {
        return null;
      } finally {
        this._inFlight = null;
      }
    })();

    return this._inFlight;
  }

  /** Is `ip` one of the pinned addresses? Unknown (null) counts as allowed. */
  matches(ip) {
    if (!ip) return true;
    const allowed = this.allowed();
    return allowed.length === 0 || allowed.includes(ip);
  }

  /** One check against the pin: { ok, ip, expected }. */
  async check(opts) {
    const ip = await this.currentIp(opts);
    return { ok: this.matches(ip), ip, expected: this.allowed() };
  }

  /**
   * Block until the exit IP is the pinned one again, or the hold budget runs
   * out. Returns { ok, ip, expected, waitedMs } — ok:false means the caller
   * should refuse the request rather than send it from the wrong address.
   */
  async waitUntilPinned({ isAborted = () => false } = {}) {
    const started = Date.now();
    let state = await this.check();
    if (state.ok) return { ...state, waitedMs: 0 };

    this.log(`[AgentLB] Egress is ${state.ip}, not the pinned ${state.expected.join(', ')} — holding requests`);
    while (Date.now() - started < this.holdMs) {
      if (isAborted()) return { ...state, waitedMs: Date.now() - started };
      await new Promise(resolve => setTimeout(resolve, this.pollMs));
      state = await this.check({ force: true });
      if (state.ok) {
        const waitedMs = Date.now() - started;
        this.log(`[AgentLB] Egress back on ${state.ip} after ${Math.round(waitedMs / 1000)}s`);
        return { ...state, waitedMs };
      }
    }
    return { ...state, waitedMs: Date.now() - started };
  }
}

/** Build a guard from config, or null when the feature is not configured. */
export function createEgressGuard(config, log) {
  const cfg = config?.egress;
  if (!cfg?.pin) return null;
  return new EgressGuard({
    pin: cfg.pin,
    checkUrl: cfg.checkUrl,
    ttlMs: cfg.ttlSeconds != null ? cfg.ttlSeconds * 1000 : undefined,
    holdMs: cfg.holdSeconds != null ? cfg.holdSeconds * 1000 : undefined,
    log,
  });
}

// ── Webhook SSRF Guard ────────────────────────────────────────

export const FORBIDDEN_WEBHOOK = 'EFORBIDDENWEBHOOK';

const MAX_WEBHOOK_URL_LENGTH = 2048;
const MAX_WEBHOOK_RESPONSE_BYTES = 4096;
const URL_FORBIDDEN_CHARS_RE = /[\r\n\0\s]/;
const HEADER_CONTROL_RE = /[\r\n\0]/;
const HOP_BY_HOP_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection']);

function forbiddenWebhookError(message) {
  const err = new Error(message);
  err.code = FORBIDDEN_WEBHOOK;
  return err;
}

function parseIpv4Octets(ip) {
  return ip.split('.').map(Number);
}

function parseIpv6Groups(ip) {
  let s = ip.toLowerCase();
  let v4tail = [];
  if (s.includes('.')) {
    const lastColon = s.lastIndexOf(':');
    const o = parseIpv4Octets(s.slice(lastColon + 1));
    v4tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    s = s.slice(0, lastColon);
    if (s.endsWith(':')) s += ':';
  }
  const halves = s.split('::');
  const parsePart = (part) => (part ? part.split(':').map((g) => parseInt(g, 16)) : []);
  const head = parsePart(halves[0]);
  const rest = halves.length === 2 ? parsePart(halves[1]) : [];
  const missing = 8 - head.length - rest.length - v4tail.length;
  return [...head, ...new Array(missing).fill(0), ...rest, ...v4tail];
}

function embeddedIpv4(g) {
  return `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
}

/**
 * Return a non-null reason string when `ip` is disallowed for outbound webhook
 * delivery (loopback, unspecified, link-local, RFC1918, CGNAT/Tailnet,
 * reserved/documentation/benchmark, multicast, IPv6 ULA/site-local/multicast,
 * mapped IPv4, NAT64), or 'invalid-ip' for non-IP strings.
 * Returns null ONLY for valid public unicast IPv4/IPv6 addresses.
 */
export function forbiddenWebhookIpReason(ip) {
  if (typeof ip !== 'string') return 'invalid-ip';
  const clean = ip.trim().replace(/%.*$/, '');
  const family = net.isIP(clean);
  if (family === 0) return 'invalid-ip';

  const baseReason = forbiddenAddressReason(clean);
  if (baseReason) return baseReason;

  if (family === 4) {
    const [a, b, c] = parseIpv4Octets(clean);
    if (a === 10) return 'private-rfc1918';
    if (a === 172 && b >= 16 && b <= 31) return 'private-rfc1918';
    if (a === 192 && b === 168) return 'private-rfc1918';
    if (a === 100 && b >= 64 && b <= 127) return 'cgnat-tailnet';
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'reserved';
    if (a === 198 && (b === 18 || b === 19)) return 'reserved';
    if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return 'reserved';
    if (a >= 224 && a <= 239) return 'multicast';
    if (a >= 240) return 'reserved';
    return null;
  }

  const g = parseIpv6Groups(clean);
  if ((g[0] & 0xfe00) === 0xfc00) return 'unique-local';
  if ((g[0] & 0xff00) === 0xff00) return 'multicast';
  if ((g[0] & 0xffc0) === 0xfec0) return 'site-local';

  const zeroPrefix5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  if (zeroPrefix5 && (g[5] === 0xffff || g[5] === 0)) {
    return forbiddenWebhookIpReason(embeddedIpv4(g));
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return forbiddenWebhookIpReason(embeddedIpv4(g));
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
    return 'nat64-local';
  }
  return null;
}

/**
 * Validate an outbound webhook URL:
 * - HTTPS-only, <= 2048 chars, no control/whitespace chars, no credentials
 * - Rejects localhost/*.localhost/*.local/*.internal (except localhost when allowLoopbackForTests)
 * - Rejects forbidden IP literals (except loopback when allowLoopbackForTests)
 */
export function validateWebhookUrl(rawUrl, { allowLoopbackForTests = false } = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_WEBHOOK_URL_LENGTH) {
    throw forbiddenWebhookError('Webhook URL must be a non-empty string of at most 2048 characters');
  }
  if (URL_FORBIDDEN_CHARS_RE.test(rawUrl)) {
    throw forbiddenWebhookError('Webhook URL must not contain whitespace or control characters');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw forbiddenWebhookError('Invalid webhook URL');
  }

  if (parsed.protocol !== 'https:') {
    throw forbiddenWebhookError(`Webhook URL must use https: protocol (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw forbiddenWebhookError('Webhook URL must not contain embedded credentials');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  const isLocalhost = hostname === 'localhost' || hostname.endsWith('.localhost');
  const isInternal = hostname.endsWith('.local') || hostname.endsWith('.internal');
  if (isInternal || (isLocalhost && !(allowLoopbackForTests && hostname === 'localhost'))) {
    throw forbiddenWebhookError(`Webhook host ${hostname} is forbidden`);
  }

  if (net.isIP(hostname) !== 0) {
    const reason = forbiddenWebhookIpReason(hostname);
    if (reason && !(allowLoopbackForTests && reason === 'loopback')) {
      throw forbiddenWebhookError(`Webhook target ${hostname} is forbidden (${reason})`);
    }
  }

  return {
    url: parsed.toString(),
    hostname,
    port: parsed.port ? Number(parsed.port) : 443,
    path: `${parsed.pathname}${parsed.search}`,
    search: parsed.search,
  };
}

/**
 * DNS lookup wrapper for https.request that resolves ALL records ({ all: true })
 * and refuses the connection with FORBIDDEN_WEBHOOK if ANY returned IP is forbidden.
 */
export function createWebhookLookup({ lookup = dns.lookup, allowLoopbackForTests = false } = {}) {
  return (hostname, options, cb) => {
    let opts = options;
    let callback = cb;
    if (typeof opts === 'function') {
      callback = opts;
      opts = {};
    }
    lookup(hostname, { ...opts, all: true }, (err, addrs) => {
      if (err) return callback(err);
      const list = Array.isArray(addrs) ? addrs : (addrs ? [{ address: addrs, family: net.isIP(addrs) }] : []);
      if (list.length === 0) {
        return callback(forbiddenWebhookError(`Webhook host ${hostname} resolved to no addresses`));
      }
      for (const entry of list) {
        const reason = forbiddenWebhookIpReason(entry?.address);
        if (reason && !(allowLoopbackForTests && reason === 'loopback')) {
          return callback(forbiddenWebhookError(`Webhook host ${hostname} resolved to forbidden address (${reason})`));
        }
      }
      if (opts?.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

function scrubWebhookError(message, secret, search) {
  let clean = String(message || 'Webhook delivery failed');
  if (secret && clean.includes(secret)) {
    clean = clean.split(secret).join('[REDACTED]');
  }
  if (search && clean.includes(search)) {
    clean = clean.split(search).join('?[REDACTED]');
  }
  return clean;
}

/**
 * Send a JSON webhook payload over HTTPS with DNS-pinned SSRF protection,
 * TLSv1.2+ with strict certificate verification, optional HMAC-SHA256 signature,
 * explicit 3xx redirect refusal, bounded timeout, and 4 KB response cap.
 */
export async function sendGuardedWebhook(
  rawUrl,
  payload,
  {
    headers = {},
    secret = null,
    timeoutMs = 5000,
    lookup = dns.lookup,
    ca = undefined,
    allowLoopbackForTests = false,
  } = {},
) {
  const target = validateWebhookUrl(rawUrl, { allowLoopbackForTests });
  const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');

  const reqHeaders = {
    'Content-Type': 'application/json',
    'Content-Length': String(bodyBuf.length),
    'User-Agent': 'AgentLB-AlertNotifier',
  };

  if (headers && typeof headers === 'object') {
    for (const [key, val] of Object.entries(headers)) {
      if (typeof key !== 'string' || typeof val !== 'string' || !key.trim()) {
        throw new Error('Webhook header name and value must be non-empty strings');
      }
      if (HEADER_CONTROL_RE.test(key) || HEADER_CONTROL_RE.test(val)) {
        throw new Error(`Invalid webhook header "${key}": CR, LF, or NUL is forbidden`);
      }
      if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
        throw new Error(`Forbidden webhook header "${key}"`);
      }
      reqHeaders[key] = val;
    }
  }

  if (typeof secret === 'string' && secret.length > 0) {
    const digest = createHmac('sha256', secret).update(bodyBuf).digest('hex');
    reqHeaders['X-AgentLB-Signature'] = `sha256=${digest}`;
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const req = https.request({
      hostname: target.hostname,
      port: target.port,
      path: target.path,
      method: 'POST',
      headers: reqHeaders,
      lookup: createWebhookLookup({ lookup, allowLoopbackForTests }),
      servername: net.isIP(target.hostname) ? undefined : target.hostname,
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
      ...(ca ? { ca } : {}),
      agent: false,
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) {
        res.destroy();
        finish({
          ok: false,
          status,
          error: `webhook redirect refused (HTTP ${status})`,
        });
        return;
      }

      const chunks = [];
      let totalBytes = 0;
      let truncated = false;

      const completeResponse = () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (status >= 200 && status < 300) {
          finish({ ok: true, status, body, truncated });
        } else {
          finish({
            ok: false,
            status,
            body,
            truncated,
            error: scrubWebhookError(`Webhook returned HTTP ${status}`, secret, target.search),
          });
        }
      };

      res.on('data', (chunk) => {
        const remaining = MAX_WEBHOOK_RESPONSE_BYTES - totalBytes;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes = MAX_WEBHOOK_RESPONSE_BYTES;
          truncated = true;
          res.destroy();
          completeResponse();
          return;
        }
        chunks.push(chunk);
        totalBytes += chunk.length;
      });
      res.on('end', completeResponse);
      res.on('error', (err) => {
        finish({
          ok: false,
          status,
          error: scrubWebhookError(err?.message, secret, target.search),
        });
      });
    });

    timer = setTimeout(() => {
      req.destroy(new Error(`Webhook request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    req.on('error', (err) => {
      finish({
        ok: false,
        status: 0,
        ...(err?.code ? { code: err.code } : {}),
        error: scrubWebhookError(err?.message, secret, target.search),
      });
    });

    req.end(bodyBuf);
  });
}
