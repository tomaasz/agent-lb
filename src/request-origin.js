// @ts-check
// Request path normalization, same-origin CSRF checks, Host validation, and
// trusted setup-script origin resolution extracted from src/server.js (Phase 23, MOD-01).

import {
  isLoopbackAddr,
  isTailnetAddr,
  isTailnetHostName,
} from './access-control.js';

const LOCAL_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
]);
const WILDCARD_BINDS = new Set(['0.0.0.0', '::', '']);
const VALID_SETUP_PROTO_RE = /^https?$/i;
const VALID_SETUP_HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(?::([1-9]\d{0,4}))?$/i;

/**
 * Reject URLs containing literal or percent-encoded `.` or `..` segments
 * (including backslash separators) to prevent path traversal across prefix boundaries.
 *
 * @param {string | null | undefined} url
 * @returns {boolean}
 */
export function hasDotSegment(url) {
  const path = String(url || '')
    .split('?')[0]
    .split('#')[0];
  for (const seg of path.split(/[/\\]/)) {
    let s = seg;
    try {
      s = decodeURIComponent(seg);
    } catch {
      /* keep raw */
    }
    if (s === '.' || s === '..') return true;
  }
  return false;
}

/**
 * Browser same-origin guard for control-plane requests.
 * Non-browser callers (curl, CLI) send neither Sec-Fetch-Site nor Origin.
 *
 * @param {{ headers: Record<string, any> }} req
 * @returns {boolean}
 */
export function isSameOriginControlRequest(req) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  return !req.headers.origin;
}

/**
 * Extract the lowercased hostname from a Host header or bind address.
 *
 * @param {string} host
 * @returns {string | null}
 */
export function hostnameOf(host) {
  const h = String(host).trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end < 0 ? null : h.slice(1, end);
  }
  const colon = h.indexOf(':');
  if (colon >= 0 && h.indexOf(':', colon + 1) >= 0) return h;
  return colon >= 0 ? h.slice(0, colon) : h;
}

/**
 * Normalize a comma-separated string or array of allowed hosts.
 *
 * @param {string | string[] | null | undefined} raw
 * @returns {string[]}
 */
export function normalizeAllowedHosts(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const out = [];
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const hh = hostnameOf(trimmed);
    if (!hh || WILDCARD_BINDS.has(hh)) continue;
    out.push(hh);
  }
  return out;
}

/**
 * Whether a request's Host header names this proxy (DNS-rebinding protection).
 *
 * @param {string | null | undefined} host
 * @param {string | null} [bindHost]
 * @param {string[] | string} [allowedHosts]
 * @param {Record<string, any> | null} [proxyConfig]
 * @returns {boolean}
 */
export function isLocalHostHeader(
  host,
  bindHost = null,
  allowedHosts = [],
  proxyConfig = null,
) {
  if (host == null || host === '') return true;
  const name = hostnameOf(host);
  if (name == null) return false;
  if (LOCAL_HOSTNAMES.has(name)) return true;
  if (isTailnetHostName(name, proxyConfig)) return true;
  if (isTailnetAddr(name)) return true;
  const envHosts = [
    process.env.AGENT_LB_ALLOWED_HOSTS,
    process.env.AGENT_LB_HOST,
    process.env.AGENTLB_HOST,
    process.env.CLAUDE_LB_HOST,
  ].flatMap((h) => normalizeAllowedHosts(h));
  if (envHosts.some((hh) => name === hh)) return true;
  const configuredHosts = [
    ...normalizeAllowedHosts(allowedHosts),
    ...normalizeAllowedHosts(proxyConfig?.allowedHosts),
  ];
  if (configuredHosts.some((hh) => name === hh)) return true;
  const bound = typeof bindHost === 'string' ? hostnameOf(bindHost) : null;
  return bound != null && !WILDCARD_BINDS.has(bound) && bound === name;
}

/**
 * Strict validator for host[:port] values in Host / X-Forwarded-Host headers.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidHostPort(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > 255) return false;
  const match = VALID_SETUP_HOST_RE.exec(trimmed);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  if (trimmed.startsWith('[')) {
    try {
      const parsed = new URL(`http://${trimmed}`);
      if (!parsed.hostname) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Resolve the trusted origin (`scheme://host[:port]`) to substitute into
 * unauthenticated `/setup/*` installer scripts.
 *
 * @param {{ headers?: Record<string, any>, socket?: { encrypted?: boolean, remoteAddress?: string } }} req
 * @param {Record<string, any>} [config]
 * @returns {{ ok: true, origin: string | null } | { ok: false, status: number, error: string }}
 */
export function resolveSetupOrigin(req, config = {}) {
  const webAuthPublicUrl =
    typeof config?.proxy?.webAuth?.publicUrl === 'string'
      ? config.proxy.webAuth.publicUrl.trim()
      : config?.proxy?.webAuth?.publicUrl;
  const proxyPublicUrl =
    typeof config?.proxy?.publicUrl === 'string'
      ? config.proxy.publicUrl.trim()
      : config?.proxy?.publicUrl;
  const envPublicUrl =
    typeof process.env.AGENT_LB_PUBLIC_URL === 'string'
      ? process.env.AGENT_LB_PUBLIC_URL.trim()
      : undefined;
  const rawPublicUrl =
    webAuthPublicUrl !== undefined &&
    webAuthPublicUrl !== null &&
    webAuthPublicUrl !== ''
      ? webAuthPublicUrl
      : proxyPublicUrl !== undefined &&
          proxyPublicUrl !== null &&
          proxyPublicUrl !== ''
        ? proxyPublicUrl
        : envPublicUrl;
  if (rawPublicUrl != null && String(rawPublicUrl).trim() !== '') {
    if (typeof rawPublicUrl !== 'string') {
      return { ok: false, status: 500, error: 'Invalid configured publicUrl' };
    }
    let parsed;
    try {
      parsed = new URL(rawPublicUrl.trim());
    } catch {
      return { ok: false, status: 500, error: 'Invalid configured publicUrl' };
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      !isValidHostPort(parsed.host)
    ) {
      return { ok: false, status: 500, error: 'Invalid configured publicUrl' };
    }
    return { ok: true, origin: parsed.origin };
  }

  const headers = req?.headers || {};
  const rawFwdProto = headers['x-forwarded-proto'];
  let fwdProto = null;
  if (rawFwdProto !== undefined) {
    if (
      typeof rawFwdProto !== 'string' ||
      !VALID_SETUP_PROTO_RE.test(rawFwdProto)
    ) {
      return {
        ok: false,
        status: 400,
        error: 'Invalid X-Forwarded-Proto header',
      };
    }
    fwdProto = rawFwdProto.toLowerCase();
  }

  const rawFwdHost = headers['x-forwarded-host'];
  let fwdHost = null;
  if (rawFwdHost !== undefined) {
    if (typeof rawFwdHost !== 'string' || !isValidHostPort(rawFwdHost)) {
      return {
        ok: false,
        status: 400,
        error: 'Invalid X-Forwarded-Host header',
      };
    }
    fwdHost = rawFwdHost;
  }

  const socketProto = req?.socket?.encrypted ? 'https' : 'http';
  if (fwdHost !== null) {
    if (
      !isLocalHostHeader(
        fwdHost,
        config?.proxy?.host,
        config?.proxy?.allowedHosts,
        config?.proxy,
      )
    ) {
      return {
        ok: false,
        status: 400,
        error: 'Untrusted X-Forwarded-Host header',
      };
    }
    return { ok: true, origin: `${fwdProto || socketProto}://${fwdHost}` };
  }

  const rawHost = headers.host;
  if (rawHost === undefined || rawHost === '') {
    return { ok: true, origin: null };
  }
  if (typeof rawHost !== 'string' || !isValidHostPort(rawHost)) {
    return { ok: false, status: 400, error: 'Invalid Host header' };
  }
  const hasExplicitHostPolicy =
    normalizeAllowedHosts(config?.proxy?.allowedHosts).length > 0 ||
    normalizeAllowedHosts(config?.proxy?.host).length > 0 ||
    normalizeAllowedHosts(config?.proxy?.tailnetDomains).length > 0 ||
    [
      process.env.AGENT_LB_ALLOWED_HOSTS,
      process.env.AGENT_LB_HOST,
      process.env.AGENTLB_HOST,
      process.env.CLAUDE_LB_HOST,
    ].some((v) => normalizeAllowedHosts(v).length > 0);
  const hostAuthorized = isLocalHostHeader(
    rawHost,
    config?.proxy?.host,
    config?.proxy?.allowedHosts,
    config?.proxy,
  );
  if (hasExplicitHostPolicy && !hostAuthorized) {
    return { ok: false, status: 400, error: 'Untrusted Host header' };
  }
  const proto =
    fwdProto && isLoopbackAddr(req?.socket?.remoteAddress) && hostAuthorized
      ? fwdProto
      : socketProto;
  return { ok: true, origin: `${proto}://${rawHost}` };
}
