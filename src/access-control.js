import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { ClientUsageTracker } from './client-usage.js';
import { safeLine } from './safe-text.js';

// Constant-time proxy-API-key comparison (both the HTTP gate and the CONNECT
// gate use it). Returns false on any type/length mismatch without leaking timing.
export function safeKeyEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

// Credentials and session material must never be returned by status output or
// written to request logs.  The status endpoint is also available to a client
// key (not only the administrator key), so exposing a raw client key there
// would turn any delegated key into a fleet-wide credential dump.
export const SENSITIVE_HEADER_NAMES = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'cookie',
  'set-cookie', 'www-authenticate',
]);

export function maskSecret(value) {
  if (value == null || value === '') return '';
  const text = String(value);
  if (text.length <= 8) return '***';
  return `${text.slice(0, 4)}...${text.slice(-4)}`;
}

// True if a socket's remote address is loopback — the proxy-key gate exempts
// localhost on both the HTTP and CONNECT paths.
export function isLoopbackAddr(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

// Headers a forwarding proxy adds to name the caller it forwards for. Any of
// them on a loopback-sourced request says the socket's peer is a proxy on this
// host, not the caller.
const FORWARDED_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded'];

/** Whether the request carries a forwarding proxy's mark. */
export function isForwardedRequest(headers) {
  return FORWARDED_HEADERS.some(h => headers?.[h] != null && headers[h] !== '');
}

/**
 * Whether a key-less caller is admitted on the strength of its address alone.
 * All three gates — HTTP, CONNECT and the WebSocket upgrade — ask this one
 * question, so they cannot drift apart.
 *
 * The exemption is trying to answer "is this caller on this machine", and the
 * socket address stops answering that as soon as anything forwards. The
 * ordinary way this proxy is deployed on a public name is nginx or Caddy
 * terminating TLS in front of a listener bound to 127.0.0.1 — and then every
 * caller on the internet is loopback-sourced, the key gate never runs, and an
 * anonymous POST /v1/messages spends the fleet's quota (#324). The browser
 * checks that sit behind this one (Origin, Host) do not catch it: curl sends
 * neither, and the Host header is written by the operator's own reverse proxy,
 * so it reports the proxy's configuration rather than the request's provenance.
 *
 * Two answers, cheapest first:
 *   - A request carrying a forwarding header (X-Forwarded-For, X-Real-IP,
 *     Forwarded) is refused the exemption. Costs nothing to configure and fails
 *     closed on exactly the deployments that are exposed; a reverse proxy set
 *     up to send none of them is the case the setting below is for.
 *   - `proxy.trustLoopback: false` switches the exemption off outright. The CLI
 *     presents the proxy key on every call of its own, so a local install keeps
 *     working with it; documented as required behind a reverse proxy.
 */
export function loopbackExempt(headers, remoteAddress, proxyConfig) {
  if (proxyConfig?.trustLoopback !== true) return false;
  if (!isLoopbackAddr(remoteAddress)) return false;
  return !isForwardedRequest(headers);
}

export function isTailnetAddr(addr) {
  if (typeof addr !== 'string') return false;
  const clean = addr.replace(/^::ffff:/, '').trim().toLowerCase();
  if (clean === '127.0.0.1' || clean === '::1') return true;
  if (clean.startsWith('fd7a:115c:a1e0:')) return true;
  const parts = clean.split('.').map(Number);
  if (parts.length === 4 && !parts.some(n => isNaN(n) || n < 0 || n > 255)) {
    return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
  }
  return false;
}

// Explicit opt-in for direct Tailnet peers only; forwarded identity is never trusted.
export function tailnetExempt(headers, remoteAddress, proxyConfig) {
  // Forwarded headers are client-controlled unless a separately configured
  // trusted proxy verifies them. Address-only trust is direct and opt-in.
  if (proxyConfig?.trustTailnet !== true) return false;
  if (isLoopbackAddr(remoteAddress) || isForwardedRequest(headers)) return false;
  if (!isTailnetAddr(remoteAddress)) return false;
  // With `proxy.tailnetDomains` set, the caller must also be ADDRESSING this
  // proxy through the tailnet — by a tailnet IP or a MagicDNS name of one of
  // those tailnets. A request naming a public host (a reverse proxy on another
  // tailnet node that forgot its forwarding headers) is not tailnet traffic,
  // whatever address the socket came from.
  if (tailnetDomains(proxyConfig).length === 0) return true;
  const host = hostNameOf(headers?.host ?? headers?.[':authority']);
  return host != null && (isTailnetAddr(host) || isTailnetHostName(host, proxyConfig));
}

/**
 * The tailnets this proxy trusts, from `proxy.tailnetDomains` (a MagicDNS
 * suffix such as "tail1234.ts.net", or a list of them), normalised.
 */
export function tailnetDomains(proxyConfig) {
  const raw = proxyConfig?.tailnetDomains;
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : []);
  return list
    .filter(d => typeof d === 'string')
    .map(d => d.trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
    .filter(d => d.endsWith('.ts.net'));
}

/**
 * Whether a host name is a MagicDNS name of a trusted tailnet. Without
 * `proxy.tailnetDomains` any `*.ts.net` name counts, as it always has.
 */
export function isTailnetHostName(name, proxyConfig) {
  const host = String(name || '').toLowerCase().replace(/\.$/, '');
  const domains = tailnetDomains(proxyConfig);
  if (domains.length === 0) return host.endsWith('.ts.net');
  return domains.some(d => host === d || host.endsWith(`.${d}`));
}

// Host header → bare lowercase hostname (port and IPv6 brackets dropped).
function hostNameOf(host) {
  if (typeof host !== 'string' || host === '') return null;
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : null;
  }
  const colon = h.indexOf(':');
  return (colon >= 0 && h.indexOf(':', colon + 1) < 0 ? h.slice(0, colon) : h).replace(/\.$/, '');
}


/**
 * Which identity a presented key authenticates as, checked against the shared
 * `proxy.apiKey` and every `proxy.clientKeys` entry ({ name, key }).
 *
 * Returns { ok, client }: ok=false → reject; `client` is the matching entry's
 * name (per-client usage is booked against it), or null for the shared key —
 * the shared key predates client identities and stays unattributed rather than
 * inventing one. With no keys configured at all the gate is open (unchanged
 * behavior), also unattributed.
 *
 * Client keys are checked first so a clientKeys entry that duplicates the
 * shared key still yields its name. Every candidate uses the constant-time
 * compare; the key count is operator-controlled and small, so scanning all of
 * them leaks nothing useful.
 */
// Config arrays already checked for shape, so the warnings below fire once per
// loaded list (a reload hands over a new array) rather than once per request.
const checkedClientKeys = new WeakSet();
function usableClientKeys(clientKeys) {
  if (!checkedClientKeys.has(clientKeys)) {
    checkedClientKeys.add(clientKeys);
    const seen = new Set();
    for (const entry of clientKeys) {
      const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
      if (!name || !entry?.key) {
        console.error('[AgentLB] proxy.clientKeys: an entry without a name and a key is ignored (usage is attributed by name)');
      } else if (seen.has(name)) {
        console.error(`[AgentLB] proxy.clientKeys: duplicate name "${name}" — its keys share one usage counter`);
      }
      seen.add(name);
    }
  }
  return clientKeys.filter(e => typeof e?.name === 'string' && e.name.trim() && e.key);
}

export function resolveClientAuth(proxyConfig, presented) {
  const shared = proxyConfig?.apiKey;
  const clientKeys = Array.isArray(proxyConfig?.clientKeys) ? usableClientKeys(proxyConfig.clientKeys) : [];
  if (!shared && clientKeys.length === 0) return { ok: true, client: null, entry: null };
  for (const entry of clientKeys) {
    if (safeKeyEqual(presented, entry.key)) {
      return { ok: true, client: entry.name.trim(), entry };
    }
  }
  if (shared && safeKeyEqual(presented, shared)) return { ok: true, client: null, entry: null, primary: true };
  return { ok: false, client: null, entry: null };
}

// A restricted credential may only use metered inference requests: an opaque
// relay cannot enforce provider/model/token policies on the tunneled traffic.
export function relayPolicyAllowed(auth, tracker = new ClientUsageTracker()) {
  if (!auth.ok) return false;
  const entry = auth.entry;
  if (!entry) return true;
  if (entry.allowCredentialRelay !== true || !tracker.checkQuota(auth.client, entry).allowed) return false;
  return !entry.allowedProviders?.length && !entry.allowedModels?.length &&
    !entry.maxDailyTokens && !entry.maxMonthlyTokens &&
    !entry.maxDailyUsd && !entry.maxMonthlyUsd &&
    !entry.maxRpm && !entry.maxConcurrentStreams && !entry.routingPolicy;
}

// ---------------------------------------------------------------------------
// Trusted reverse-proxy CIDR matching and rightmost-untrusted X-Forwarded-For
// client IP resolution (used exclusively for AuthAttemptLimiter bucketing and
// dynamic Secure cookie detection — never for loopbackExempt / tailnetExempt).
// ---------------------------------------------------------------------------

const PARSED_CIDR = Symbol('parsedCidr');
const PARSED_CIDR_LIST = Symbol('parsedCidrList');
const IPV6_ZONE_RE = /^[A-Za-z0-9._-]+$/;

function formatIpv4(v4) {
  return [
    Number((v4 >> 24n) & 0xffn),
    Number((v4 >> 16n) & 0xffn),
    Number((v4 >> 8n) & 0xffn),
    Number(v4 & 0xffn),
  ].join('.');
}

// RFC 5952 canonical lowercase compressed IPv6 string so equivalent encodings
// (e.g. 2001:DB8::1 and 2001:0db8:0:0:0:0:0:1) map to the exact same key.
function formatIpv6(v6) {
  const groups = new Array(8);
  for (let i = 0; i < 8; i++) {
    groups[i] = Number((v6 >> BigInt((7 - i) * 16)) & 0xffffn);
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  const hex = groups.map(g => g.toString(16));
  if (bestLen >= 2) {
    const left = hex.slice(0, bestStart).join(':');
    const right = hex.slice(bestStart + bestLen).join(':');
    return `${left}::${right}`;
  }
  return hex.join(':');
}

function parseIpv4Value(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part[0] === '0') return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    val = (val << 8n) | BigInt(n);
  }
  return val;
}

function parseIpv6Value(ip) {
  let addr = ip;
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    if (lastColon < 0) return null;
    const tail = addr.slice(lastColon + 1);
    if (isIP(tail) !== 4) return null;
    const v4 = parseIpv4Value(tail);
    if (v4 === null) return null;
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  let groups;
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = addr.split(':');
  }
  if (groups.length !== 8) return null;

  let val = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    val = (val << 16n) | BigInt(parseInt(g, 16));
  }
  return val;
}

function parseIp(raw) {
  if (typeof raw !== 'string') return null;
  let clean = raw.trim();
  if (!clean) return null;

  if (clean.startsWith('[') && clean.endsWith(']')) {
    const inner = clean.slice(1, -1);
    if (!inner.includes(':')) return null;
    clean = inner;
  }

  if (clean.includes(':')) {
    const pct = clean.indexOf('%');
    if (pct >= 0) {
      const zone = clean.slice(pct + 1);
      if (!IPV6_ZONE_RE.test(zone)) return null;
      clean = clean.slice(0, pct);
    }
  }

  const family = isIP(clean);
  if (family === 4) {
    const value = parseIpv4Value(clean);
    if (value === null) return null;
    return { family: 4, value, canonical: formatIpv4(value), rawFamily: 4 };
  }
  if (family === 6) {
    const value = parseIpv6Value(clean);
    if (value === null) return null;
    // Canonicalize ::ffff:0:0/96 IPv4-mapped IPv6 addresses (dotted or hex) to IPv4.
    if ((value >> 32n) === 0xffffn) {
      const v4 = value & 0xffffffffn;
      return { family: 4, value: v4, canonical: formatIpv4(v4), rawFamily: 6, rawValue: value };
    }
    return { family: 6, value, canonical: formatIpv6(value), rawFamily: 6 };
  }
  return null;
}

function cidrMask(bits, prefix) {
  if (prefix === 0) return 0n;
  return ((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix);
}

function makeCidr(family, network, mask) {
  const entry = { family, network, mask };
  Object.defineProperty(entry, PARSED_CIDR, { value: true });
  return entry;
}

export function parseCidr(entry) {
  if (entry && typeof entry === 'object' && entry[PARSED_CIDR] === true) {
    return entry;
  }
  if (typeof entry !== 'string') return null;
  const trimmed = entry.trim();
  if (!trimmed) return null;

  const slashParts = trimmed.split('/');
  if (slashParts.length > 2) return null;

  const ipStr = slashParts[0];
  if (ipStr !== ipStr.trim()) return null;
  const parsed = parseIp(ipStr);
  if (!parsed) return null;

  if (slashParts.length === 1) {
    const bits = parsed.family === 4 ? 32 : 128;
    const mask = cidrMask(bits, bits);
    return makeCidr(parsed.family, parsed.value & mask, mask);
  }

  const prefixStr = slashParts[1];
  if (!/^\d{1,3}$/.test(prefixStr)) return null;
  const prefix = Number(prefixStr);

  if (parsed.rawFamily === 4) {
    if (prefix < 0 || prefix > 32) return null;
    const mask = cidrMask(32, prefix);
    return makeCidr(4, parsed.value & mask, mask);
  }

  if (prefix < 0 || prefix > 128) return null;

  // Map ::ffff:.../96..128 CIDRs cleanly to IPv4 space; preserve <96 in IPv6 space.
  if (parsed.family === 4) {
    if (prefix >= 96) {
      const v4Prefix = prefix - 96;
      const mask = cidrMask(32, v4Prefix);
      return makeCidr(4, parsed.value & mask, mask);
    }
    const mask = cidrMask(128, prefix);
    return makeCidr(6, parsed.rawValue & mask, mask);
  }

  const mask = cidrMask(128, prefix);
  return makeCidr(6, parsed.value & mask, mask);
}

function matchesAnyCidr(ip, cidrs) {
  return cidrs.some(cidr => ip.family === cidr.family && (ip.value & cidr.mask) === cidr.network);
}

/**
 * Parse a list (or comma-separated string) of trusted reverse-proxy IPs/CIDRs.
 * Invalid entries, out-of-range prefixes, and malformed IPs are ignored silently.
 */
export function parseTrustedProxies(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw) && raw[PARSED_CIDR_LIST] === true) return raw;
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : []);
  const parsed = [];
  for (const item of list) {
    const cidr = parseCidr(item);
    if (cidr) parsed.push(cidr);
  }
  Object.defineProperty(parsed, PARSED_CIDR_LIST, { value: true });
  return parsed;
}

/**
 * Resolve trusted proxy specification from `proxyConfig.trustedProxies`,
 * falling back to `env.AGENT_LB_TRUSTED_PROXIES`.
 */
export function resolveTrustedProxies(proxyConfig, env = process.env) {
  const configured = proxyConfig?.trustedProxies;
  if (Array.isArray(configured)) return configured;
  if (typeof configured === 'string' && configured.trim() !== '') return configured;
  const fromEnv = env?.AGENT_LB_TRUSTED_PROXIES;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv;
  return [];
}

/** Whether `addr` matches any configured trusted proxy IP or CIDR. */
export function isTrustedProxy(addr, trustedProxies) {
  const ip = parseIp(addr);
  if (!ip) return false;
  const cidrs = parseTrustedProxies(trustedProxies);
  return cidrs.length > 0 && matchesAnyCidr(ip, cidrs);
}

/**
 * Resolve the canonical client IP for rate-limiting (`AuthAttemptLimiter`).
 * - Never reads `X-Forwarded-For` when `trustedProxies` is empty or the direct
 *   socket peer does not match `trustedProxies`.
 * - Walks `X-Forwarded-For` right-to-left, returning the rightmost untrusted
 *   canonical IP so attacker-prepended leftmost entries are never honored.
 * - Fails closed to the canonical socket peer IP on any malformed hop.
 */
export function resolveClientIp(req, trustedProxies) {
  const rawPeer = req?.socket?.remoteAddress || '';
  const peer = parseIp(rawPeer);
  if (!peer) return rawPeer || 'unknown';

  const cidrs = parseTrustedProxies(trustedProxies);
  if (cidrs.length === 0 || !matchesAnyCidr(peer, cidrs)) {
    return peer.canonical;
  }

  const rawXff = req?.headers?.['x-forwarded-for'];
  const joined = Array.isArray(rawXff)
    ? rawXff.map(v => (typeof v === 'string' ? v : '')).join(',')
    : (typeof rawXff === 'string' ? rawXff : '');
  if (!joined.trim()) return peer.canonical;

  const parts = joined.split(',').map(s => s.trim());
  let leftmostValid = null;
  for (let i = parts.length - 1; i >= 0; i--) {
    const hop = parseIp(parts[i]);
    if (!hop) return peer.canonical;
    leftmostValid = hop;
    if (!matchesAnyCidr(hop, cidrs)) return hop.canonical;
  }
  return leftmostValid ? leftmostValid.canonical : peer.canonical;
}

export const CLIENT_METADATA_HEADERS = new Set([
  'x-agentlb-host',
  'x-agentlb-process',
  'x-agentlb-pid',
]);

export function sanitizeClientHost(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cleaned = safeLine(raw, 64);
  return /^[a-zA-Z0-9._-]{1,64}$/.test(cleaned) ? cleaned : null;
}

export function sanitizeClientProcess(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cleaned = safeLine(raw, 64);
  return cleaned || null;
}

export function sanitizeClientPid(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 1 && raw <= 2_147_483_647 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d{0,9}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num >= 1 && num <= 2_147_483_647 ? num : null;
}

/**
 * Extract sanitized server-observed + optional client-declared source metadata
 * (`ip`, `userAgent`, `host`, `processName`, `pid`) for per-account usage
 * attribution. Uses `resolveClientIp` so X-Forwarded-For is honored only behind
 * configured `trustedProxies`. Client-declared headers (`X-AgentLB-Host`,
 * `X-AgentLB-Process`, `X-AgentLB-Pid`) are strictly stripped before forwarding
 * upstream.
 */
export function extractRequestSource(req, trustedProxies = []) {
  const rawIp = resolveClientIp(req, trustedProxies);
  const ip = rawIp && rawIp !== 'unknown' ? safeLine(rawIp, 64) || null : null;
  const rawUa = req?.headers?.['user-agent'];
  const uaStr = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  const userAgent = typeof uaStr === 'string' && uaStr.trim() ? safeLine(uaStr, 80) || null : null;
  const host = sanitizeClientHost(req?.headers?.['x-agentlb-host']);
  const processName = sanitizeClientProcess(req?.headers?.['x-agentlb-process']);
  const pid = sanitizeClientPid(req?.headers?.['x-agentlb-pid']);
  return { ip, userAgent, host, processName, pid };
}
