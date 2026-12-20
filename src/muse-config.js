// @ts-check
// Pure fail-closed configuration validator and redactor for Phase 34 Muse provider.
// MUST NOT import `src/config.js` (to avoid circular dependencies).

import net from 'node:net';
import { isLoopbackAddr, isTailnetAddr, maskSecret } from './access-control.js';
import { classifyConnectIp, isForbiddenConnectHost } from './vault-provider.js';

export const ALLOWED_MUSE_EGRESS_COUNTRIES = new Set(['US', 'CA']);

export const DEFAULT_MUSE_REGION_IDS = Object.freeze(['direct', 'us-east', 'us-central', 'us-west']);

export const DEFAULT_MUSE_REGIONS = Object.freeze({
  direct: Object.freeze({
    id: 'direct',
    label: 'Direct',
    egressType: 'direct',
    controlUrl: null,
    proxyUrl: null,
    bridgeProxyUrl: null,
    timezone: 'Europe/Warsaw',
    requiredCountry: null,
  }),
  'us-east': Object.freeze({
    id: 'us-east',
    label: 'US East',
    egressType: 'gluetun',
    controlUrl: 'http://127.0.0.1:8011',
    proxyUrl: 'http://127.0.0.1:8881',
    bridgeProxyUrl: 'http://127.0.0.1:8888',
    timezone: 'America/New_York',
    requiredCountry: 'US',
  }),
  'us-central': Object.freeze({
    id: 'us-central',
    label: 'US Central',
    egressType: 'gluetun',
    controlUrl: 'http://127.0.0.1:8012',
    proxyUrl: 'http://127.0.0.1:8882',
    bridgeProxyUrl: 'http://172.30.34.12:8888',
    timezone: 'America/Chicago',
    requiredCountry: 'US',
  }),
  'us-west': Object.freeze({
    id: 'us-west',
    label: 'US West',
    egressType: 'gluetun',
    controlUrl: 'http://127.0.0.1:8013',
    proxyUrl: 'http://127.0.0.1:8883',
    bridgeProxyUrl: 'http://172.30.34.13:8888',
    timezone: 'America/Los_Angeles',
    requiredCountry: 'US',
  }),
});

export const DEFAULT_MUSE_CONFIG = Object.freeze({
  enabled: false,
  transport: 'browser-bridge',
  baseUrl: 'https://muse.ai',
  bridgeUrl: 'http://127.0.0.1:3461',
  bridgeSecret: null,
  novncBindIp: '100.87.39.48',
  novncPort: 6081,
  loginSessionTtlSeconds: 600,
  defaultRegion: 'direct',
  vpnCheckTtlMs: 30_000,
  vpnGeoCrossCheckIntervalMs: 300_000,
  vpnProbeTimeoutMs: 5_000,
  geoIpCheckUrl: 'https://api.country.is/',
  storagePath: null,
  encryptionKeyPath: null,
  rateLimitPerAccountRpm: 6,
  maxPromptBytes: 64 * 1024,
  sendTimeoutMs: 120_000,
  replyWaitMs: 10_000,
  periodicCheckIntervalMs: 1_800_000,
  broadcastDelayRangeMs: Object.freeze([15_000, 30_000]),
  regions: Object.freeze({
    direct: DEFAULT_MUSE_REGIONS.direct,
  }),
  aktaSync: Object.freeze({
    enabled: false,
    baseUrl: null,
    allowPrivateTarget: true,
    timeoutMs: 5_000,
  }),
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TOP_LEVEL_KEYS = new Set([
  'enabled',
  'transport',
  'baseUrl',
  'bridgeUrl',
  'bridgeSecret',
  'novncBindIp',
  'novncPort',
  'loginSessionTtlSeconds',
  'defaultRegion',
  'vpnCheckTtlMs',
  'vpnGeoCrossCheckIntervalMs',
  'vpnProbeTimeoutMs',
  'geoIpCheckUrl',
  'storagePath',
  'encryptionKeyPath',
  'rateLimitPerAccountRpm',
  'maxPromptBytes',
  'sendTimeoutMs',
  'replyWaitMs',
  'periodicCheckIntervalMs',
  'broadcastDelayRangeMs',
  'regions',
  'aktaSync',
]);
const REGION_KEYS = new Set([
  'id',
  'label',
  'egressType',
  'controlUrl',
  'controlToken',
  'proxyUrl',
  'bridgeProxyUrl',
  'timezone',
  'requiredCountry',
]);
const VALID_EGRESS_TYPES = new Set(['direct', 'gluetun', 'http-proxy']);
const AKTA_SYNC_KEYS = new Set(['enabled', 'baseUrl', 'allowPrivateTarget', 'timeoutMs']);
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const REGION_ID_RE = /^[a-z0-9][a-z0-9-]{1,23}$/;
const VALID_TRANSPORTS = new Set(['browser-bridge', 'http-api']);

/**
 * @param {any} value
 * @param {string} path
 */
function assertPlainObject(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} must be a plain object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`${path} must be a plain object`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`${path} contains forbidden prototype key "${key}"`);
    }
  }
}

/**
 * @param {Record<string, any>} obj
 * @param {Set<string>} allowed
 * @param {string} path
 */
function assertAllowedKeys(obj, allowed, path) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`${path} contains unknown key "${key}"`);
    }
  }
}

/**
 * @param {any} value
 * @param {number} min
 * @param {number} max
 * @param {string} path
 * @returns {number}
 */
function assertIntRange(value, min, max, path) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${path} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * Validate a strict loopback HTTP URL (`http://127.0.0.1:<port>` or `http://localhost:<port>`).
 *
 * @param {any} raw
 * @param {string} path
 * @returns {string}
 */
export function validateLoopbackHttpUrl(raw, path) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${path} must be a non-empty loopback http:// URL`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > 256 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`${path} contains invalid characters`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${path} must be a valid URL`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`${path} must use http:// on loopback`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${path} must not embed credentials`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host !== 'localhost' && !isLoopbackAddr(host)) {
    throw new Error(`${path} must target loopback (127.0.0.1, ::1, or localhost)`);
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${path} has an invalid port`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * Validate muse.bridgeUrl: loopback (127.0.0.1, ::1, localhost) OR Tailscale CGNAT (100.64.0.0/10).
 * Rejects public IPs, LAN IPs, 0.0.0.0, metadata 100.100.100.200, non-http schemes, and embedded creds.
 *
 * @param {any} raw
 * @param {string} path
 * @returns {string}
 */
export function validateBridgeHttpUrl(raw, path) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${path} must be a non-empty loopback or Tailscale http:// URL`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > 256 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`${path} contains invalid characters`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${path} must be a valid URL`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`${path} must use http:// on loopback or Tailscale`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${path} must not embed credentials`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isAllowedTailscale = net.isIPv4(host) && isTailnetAddr(host) && host !== '100.100.100.200';
  if (host !== 'localhost' && !isLoopbackAddr(host) && !isAllowedTailscale) {
    throw new Error(`${path} must target loopback or Tailscale (127.0.0.1, ::1, localhost, or 100.64.0.0/10)`);
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${path} has an invalid port`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * Validate an internal Docker/loopback HTTP proxy URL used inside `muse-browser-bridge`.
 *
 * @param {any} raw
 * @param {string} path
 * @returns {string}
 */
function validateInternalBridgeProxyUrl(raw, path) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${path} must be a non-empty http:// URL`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > 256 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`${path} contains invalid characters`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${path} must be a valid URL`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`${path} must use http://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${path} must not embed credentials`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isInternalServiceName = /^[a-z0-9][a-z0-9-]{0,62}$/.test(host);
  const isPrivateIp = net.isIP(host) !== 0 && classifyConnectIp(host) === 'private';
  if (host !== 'localhost' && !isLoopbackAddr(host) && !isPrivateIp && !isInternalServiceName) {
    throw new Error(`${path} must target loopback, a private Docker subnet IP, or an internal service hostname`);
  }
  return parsed.origin;
}

/**
 * Validate an external HTTP proxy URL (e.g. Webshare US static proxy) for `egressType: "http-proxy"`.
 * Allows embedded Basic auth credentials (`http://user:pass@host:port`) while refusing metadata/link-local hosts.
 *
 * @param {any} raw
 * @param {string} path
 * @returns {string}
 */
function validateExternalHttpProxyUrl(raw, path) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${path} must be a non-empty http:// proxy URL`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`${path} contains invalid characters`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${path} must be a valid URL`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`${path} must use http://`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    throw new Error(`${path} must include a hostname or IP`);
  }
  const loopback = host === 'localhost' || isLoopbackAddr(host);
  if (!loopback && isForbiddenConnectHost(host, { allowPrivateConnect: false })) {
    throw new Error(`${path} host is forbidden`);
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${path} must include a valid port`);
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Strip embedded user:pass credentials from a proxy URL before logging or export.
 *
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
function redactProxyUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw);
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Validate an HTTPS URL (for `baseUrl` or `geoIpCheckUrl`), allowing loopback `http://` only for tests.
 *
 * @param {any} raw
 * @param {string} path
 * @param {{ allowLoopbackHttp?: boolean }} [opts]
 * @returns {string}
 */
function validatePublicHttpsUrl(raw, path, { allowLoopbackHttp = false } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${path} must be a non-empty URL`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`${path} contains invalid characters`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${path} must be a valid URL`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${path} must not embed credentials`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || isLoopbackAddr(host);
  if (parsed.protocol === 'https:') {
    if (!loopback && isForbiddenConnectHost(host, { allowPrivateConnect: false })) {
      throw new Error(`${path} host is forbidden`);
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  }
  if (allowLoopbackHttp && parsed.protocol === 'http:' && loopback) {
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  }
  throw new Error(`${path} must use https://`);
}

/**
 * Validate Tailscale-only IPv4 CGNAT (`100.64.0.0/10`) bind IP for noVNC.
 *
 * @param {any} raw
 * @param {string} path
 * @returns {string}
 */
export function validateTailscaleBindIp(raw, path) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`${path} must be a Tailscale IPv4 address (100.64.0.0/10)`);
  }
  const ip = raw.trim();
  if (net.isIPv4(ip) === false) {
    throw new Error(`${path} must be a literal Tailscale IPv4 address (100.64.0.0/10)`);
  }
  if (isLoopbackAddr(ip) || !isTailnetAddr(ip)) {
    throw new Error(`${path} must be within Tailscale CGNAT 100.64.0.0/10 (never 0.0.0.0, LAN, or public IP)`);
  }
  // Explicitly exclude Alibaba metadata 100.100.100.200
  if (ip === '100.100.100.200') {
    throw new Error(`${path} cannot be metadata IP 100.100.100.200`);
  }
  return ip;
}

/**
 * Validate `muse.aktaSync` block.
 *
 * @param {any} raw
 */
function validateAktaSyncBlock(raw) {
  if (raw === undefined || raw === null) {
    return { ...DEFAULT_MUSE_CONFIG.aktaSync };
  }
  assertPlainObject(raw, 'muse.aktaSync');
  assertAllowedKeys(raw, AKTA_SYNC_KEYS, 'muse.aktaSync');
  const enabled = raw.enabled === undefined ? false : Boolean(raw.enabled);
  const allowPrivateTarget = raw.allowPrivateTarget === undefined ? true : Boolean(raw.allowPrivateTarget);
  const timeoutMs = raw.timeoutMs === undefined
    ? DEFAULT_MUSE_CONFIG.aktaSync.timeoutMs
    : assertIntRange(raw.timeoutMs, 500, 30_000, 'muse.aktaSync.timeoutMs');

  let baseUrl = null;
  if (raw.baseUrl !== undefined && raw.baseUrl !== null && String(raw.baseUrl).trim() !== '') {
    if (typeof raw.baseUrl !== 'string') {
      throw new Error('muse.aktaSync.baseUrl must be a string');
    }
    const trimmed = raw.baseUrl.trim();
    if (trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) {
      throw new Error('muse.aktaSync.baseUrl contains invalid characters');
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('muse.aktaSync.baseUrl must be a valid http(s) URL');
    }
    if (parsed.username || parsed.password) {
      throw new Error('muse.aktaSync.baseUrl must not embed credentials');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('muse.aktaSync.baseUrl must use http:// or https://');
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (isForbiddenConnectHost(host, { allowPrivateConnect: allowPrivateTarget })) {
      throw new Error('muse.aktaSync.baseUrl host is forbidden');
    }
    if (parsed.protocol === 'http:') {
      if (!allowPrivateTarget) {
        throw new Error('muse.aktaSync.baseUrl requires https:// unless allowPrivateTarget is true');
      }
      if (net.isIP(host) !== 0 && classifyConnectIp(host) === 'public') {
        throw new Error('muse.aktaSync.baseUrl refuses plaintext http:// for public IP addresses');
      }
    }
    baseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
  }
  if (enabled && !baseUrl) {
    throw new Error('muse.aktaSync.baseUrl is required when muse.aktaSync.enabled is true');
  }
  return { enabled, baseUrl, allowPrivateTarget, timeoutMs };
}

/**
 * Validate and normalize `config.muse` fail-closed.
 *
 * @param {any} raw
 */
export function validateMuseConfig(raw) {
  if (raw === undefined || raw === null) return undefined;
  assertPlainObject(raw, 'muse');
  assertAllowedKeys(raw, TOP_LEVEL_KEYS, 'muse');

  const enabled = raw.enabled === undefined ? false : Boolean(raw.enabled);
  const transport = raw.transport === undefined || raw.transport === ''
    ? DEFAULT_MUSE_CONFIG.transport
    : String(raw.transport).trim().toLowerCase();
  if (!VALID_TRANSPORTS.has(transport)) {
    throw new Error(`muse.transport must be one of: ${[...VALID_TRANSPORTS].join(', ')}`);
  }

  const baseUrl = raw.baseUrl === undefined || raw.baseUrl === null || String(raw.baseUrl).trim() === ''
    ? DEFAULT_MUSE_CONFIG.baseUrl
    : validatePublicHttpsUrl(raw.baseUrl, 'muse.baseUrl', { allowLoopbackHttp: true });

  const bridgeUrl = raw.bridgeUrl === undefined || raw.bridgeUrl === null || String(raw.bridgeUrl).trim() === ''
    ? DEFAULT_MUSE_CONFIG.bridgeUrl
    : validateBridgeHttpUrl(raw.bridgeUrl, 'muse.bridgeUrl');

  let bridgeSecret = null;
  if (raw.bridgeSecret !== undefined && raw.bridgeSecret !== null && String(raw.bridgeSecret).trim() !== '') {
    if (typeof raw.bridgeSecret !== 'string') {
      throw new Error('muse.bridgeSecret must be a string');
    }
    const clean = raw.bridgeSecret.trim();
    if (clean.length < 16 || clean.length > 512 || CONTROL_CHAR_RE.test(clean)) {
      throw new Error('muse.bridgeSecret must be 16..512 characters without control characters');
    }
    bridgeSecret = clean;
  }

  const novncBindIp = raw.novncBindIp === undefined || raw.novncBindIp === null || String(raw.novncBindIp).trim() === ''
    ? DEFAULT_MUSE_CONFIG.novncBindIp
    : validateTailscaleBindIp(raw.novncBindIp, 'muse.novncBindIp');

  const novncPort = raw.novncPort === undefined
    ? DEFAULT_MUSE_CONFIG.novncPort
    : assertIntRange(raw.novncPort, 1024, 65535, 'muse.novncPort');

  const loginSessionTtlSeconds = raw.loginSessionTtlSeconds === undefined
    ? DEFAULT_MUSE_CONFIG.loginSessionTtlSeconds
    : assertIntRange(raw.loginSessionTtlSeconds, 60, 1800, 'muse.loginSessionTtlSeconds');

  const vpnCheckTtlMs = raw.vpnCheckTtlMs === undefined
    ? DEFAULT_MUSE_CONFIG.vpnCheckTtlMs
    : assertIntRange(raw.vpnCheckTtlMs, 1_000, 300_000, 'muse.vpnCheckTtlMs');

  const vpnGeoCrossCheckIntervalMs = raw.vpnGeoCrossCheckIntervalMs === undefined
    ? DEFAULT_MUSE_CONFIG.vpnGeoCrossCheckIntervalMs
    : assertIntRange(raw.vpnGeoCrossCheckIntervalMs, 10_000, 3_600_000, 'muse.vpnGeoCrossCheckIntervalMs');

  const vpnProbeTimeoutMs = raw.vpnProbeTimeoutMs === undefined
    ? DEFAULT_MUSE_CONFIG.vpnProbeTimeoutMs
    : assertIntRange(raw.vpnProbeTimeoutMs, 500, 30_000, 'muse.vpnProbeTimeoutMs');

  const geoIpCheckUrl = raw.geoIpCheckUrl === undefined || raw.geoIpCheckUrl === null || String(raw.geoIpCheckUrl).trim() === ''
    ? DEFAULT_MUSE_CONFIG.geoIpCheckUrl
    : validatePublicHttpsUrl(raw.geoIpCheckUrl, 'muse.geoIpCheckUrl', { allowLoopbackHttp: true });

  const rateLimitPerAccountRpm = raw.rateLimitPerAccountRpm === undefined
    ? DEFAULT_MUSE_CONFIG.rateLimitPerAccountRpm
    : assertIntRange(raw.rateLimitPerAccountRpm, 1, 120, 'muse.rateLimitPerAccountRpm');

  const maxPromptBytes = raw.maxPromptBytes === undefined
    ? DEFAULT_MUSE_CONFIG.maxPromptBytes
    : assertIntRange(raw.maxPromptBytes, 256, 256 * 1024, 'muse.maxPromptBytes');

  const sendTimeoutMs = raw.sendTimeoutMs === undefined
    ? DEFAULT_MUSE_CONFIG.sendTimeoutMs
    : assertIntRange(raw.sendTimeoutMs, 2_000, 600_000, 'muse.sendTimeoutMs');

  let broadcastDelayRangeMs = [...DEFAULT_MUSE_CONFIG.broadcastDelayRangeMs];
  if (raw.broadcastDelayRangeMs !== undefined) {
    if (!Array.isArray(raw.broadcastDelayRangeMs) || raw.broadcastDelayRangeMs.length !== 2) {
      throw new Error('muse.broadcastDelayRangeMs must be a [minMs, maxMs] tuple');
    }
    const minMs = assertIntRange(raw.broadcastDelayRangeMs[0], 0, 300_000, 'muse.broadcastDelayRangeMs[0]');
    const maxMs = assertIntRange(raw.broadcastDelayRangeMs[1], 0, 300_000, 'muse.broadcastDelayRangeMs[1]');
    if (minMs > maxMs) {
      throw new Error('muse.broadcastDelayRangeMs[0] must be <= muse.broadcastDelayRangeMs[1]');
    }
    broadcastDelayRangeMs = [minMs, maxMs];
  }

  const replyWaitMs = raw.replyWaitMs === undefined
    ? DEFAULT_MUSE_CONFIG.replyWaitMs
    : assertIntRange(raw.replyWaitMs, 2_000, 30_000, 'muse.replyWaitMs');
  const periodicCheckIntervalMs = raw.periodicCheckIntervalMs === undefined
    ? DEFAULT_MUSE_CONFIG.periodicCheckIntervalMs
    : assertIntRange(raw.periodicCheckIntervalMs, 300_000, 7_200_000, 'muse.periodicCheckIntervalMs');

  let storagePath = null;
  if (raw.storagePath !== undefined && raw.storagePath !== null && String(raw.storagePath).trim() !== '') {
    if (typeof raw.storagePath !== 'string' || CONTROL_CHAR_RE.test(raw.storagePath) || raw.storagePath.length > 512) {
      throw new Error('muse.storagePath must be a valid path string');
    }
    storagePath = raw.storagePath.trim();
  }

  let encryptionKeyPath = null;
  if (raw.encryptionKeyPath !== undefined && raw.encryptionKeyPath !== null && String(raw.encryptionKeyPath).trim() !== '') {
    if (typeof raw.encryptionKeyPath !== 'string' || CONTROL_CHAR_RE.test(raw.encryptionKeyPath) || raw.encryptionKeyPath.length > 512) {
      throw new Error('muse.encryptionKeyPath must be a valid path string');
    }
    encryptionKeyPath = raw.encryptionKeyPath.trim();
  }

  /** @type {Record<string, any>} */
  const regions = {};
  if (raw.regions === undefined) {
    regions.direct = { ...DEFAULT_MUSE_REGIONS.direct, controlToken: null };
  } else {
    assertPlainObject(raw.regions, 'muse.regions');
    const keys = Object.keys(raw.regions);
    if (keys.length === 0 || keys.length > 25) {
      throw new Error('muse.regions must define between 1 and 25 egress regions');
    }
    for (const regionId of keys) {
      if (!REGION_ID_RE.test(regionId)) {
        throw new Error(`muse.regions key "${regionId}" is invalid (use lowercase a-z, 0-9, hyphens)`);
      }
      const entry = raw.regions[regionId];
      assertPlainObject(entry, `muse.regions.${regionId}`);
      assertAllowedKeys(entry, REGION_KEYS, `muse.regions.${regionId}`);
      const preset = DEFAULT_MUSE_REGIONS[regionId];
      const label = typeof entry.label === 'string' && entry.label.trim()
        ? entry.label.trim().slice(0, 64)
        : (preset?.label || regionId);
      const egressType = entry.egressType === undefined || entry.egressType === ''
        ? (preset?.egressType || (regionId === 'direct' ? 'direct' : 'gluetun'))
        : String(entry.egressType).trim().toLowerCase();
      if (!VALID_EGRESS_TYPES.has(egressType)) {
        throw new Error(`muse.regions.${regionId}.egressType must be one of: ${[...VALID_EGRESS_TYPES].join(', ')}`);
      }
      let controlUrl = null;
      let proxyUrl = null;
      let bridgeProxyUrl = null;
      if (egressType === 'direct') {
        controlUrl = null;
        proxyUrl = null;
        bridgeProxyUrl = null;
      } else if (egressType === 'http-proxy') {
        if (entry.controlUrl !== undefined && entry.controlUrl !== null && String(entry.controlUrl).trim() !== '') {
          controlUrl = validateLoopbackHttpUrl(entry.controlUrl, `muse.regions.${regionId}.controlUrl`);
        }
        proxyUrl = validateExternalHttpProxyUrl(entry.proxyUrl, `muse.regions.${regionId}.proxyUrl`);
        bridgeProxyUrl = entry.bridgeProxyUrl !== undefined && entry.bridgeProxyUrl !== null && String(entry.bridgeProxyUrl).trim() !== ''
          ? validateExternalHttpProxyUrl(entry.bridgeProxyUrl, `muse.regions.${regionId}.bridgeProxyUrl`)
          : proxyUrl;
      } else {
        controlUrl = validateLoopbackHttpUrl(
          entry.controlUrl ?? preset?.controlUrl,
          `muse.regions.${regionId}.controlUrl`,
        );
        proxyUrl = validateLoopbackHttpUrl(
          entry.proxyUrl ?? preset?.proxyUrl,
          `muse.regions.${regionId}.proxyUrl`,
        );
        bridgeProxyUrl = validateInternalBridgeProxyUrl(
          entry.bridgeProxyUrl ?? preset?.bridgeProxyUrl ?? 'http://127.0.0.1:8888',
          `muse.regions.${regionId}.bridgeProxyUrl`,
        );
      }
      const timezone = typeof entry.timezone === 'string' && entry.timezone.trim()
        ? entry.timezone.trim().slice(0, 64)
        : (preset?.timezone || (egressType === 'direct' ? 'Europe/Warsaw' : 'America/New_York'));
      if (CONTROL_CHAR_RE.test(timezone)) {
        throw new Error(`muse.regions.${regionId}.timezone contains invalid characters`);
      }
      let requiredCountry = null;
      if (egressType === 'direct') {
        requiredCountry = entry.requiredCountry === undefined || entry.requiredCountry === null || entry.requiredCountry === ''
          ? null
          : String(entry.requiredCountry).trim().toUpperCase().slice(0, 8);
      } else {
        requiredCountry = entry.requiredCountry === undefined
          ? 'US'
          : String(entry.requiredCountry).trim().toUpperCase();
        if (!ALLOWED_MUSE_EGRESS_COUNTRIES.has(requiredCountry)) {
          throw new Error(`muse.regions.${regionId}.requiredCountry must be "US" or "CA" (fail-closed policy)`);
        }
      }
      let controlToken = null;
      if (entry.controlToken !== undefined && entry.controlToken !== null && String(entry.controlToken).trim() !== '') {
        if (typeof entry.controlToken !== 'string' || CONTROL_CHAR_RE.test(entry.controlToken) || entry.controlToken.length > 512) {
          throw new Error(`muse.regions.${regionId}.controlToken must be a valid string`);
        }
        controlToken = entry.controlToken.trim();
      }
      regions[regionId] = {
        id: regionId,
        label,
        egressType,
        controlUrl,
        controlToken,
        proxyUrl,
        bridgeProxyUrl,
        timezone,
        requiredCountry,
      };
    }
  }

  const defaultRegion = raw.defaultRegion === undefined || raw.defaultRegion === ''
    ? Object.keys(regions)[0]
    : String(raw.defaultRegion).trim().toLowerCase();
  if (!regions[defaultRegion]) {
    throw new Error(`muse.defaultRegion "${defaultRegion}" must match a configured key in muse.regions`);
  }

  const aktaSync = validateAktaSyncBlock(raw.aktaSync);

  return {
    enabled,
    transport,
    baseUrl,
    bridgeUrl,
    bridgeSecret,
    novncBindIp,
    novncPort,
    loginSessionTtlSeconds,
    defaultRegion,
    vpnCheckTtlMs,
    vpnGeoCrossCheckIntervalMs,
    vpnProbeTimeoutMs,
    geoIpCheckUrl,
    storagePath,
    encryptionKeyPath,
    rateLimitPerAccountRpm,
    maxPromptBytes,
    sendTimeoutMs,
    replyWaitMs,
    periodicCheckIntervalMs,
    broadcastDelayRangeMs,
    regions,
    aktaSync,
  };
}

/**
 * Redact secrets before returning `config.muse` to UI or logs.
 *
 * @param {any} museConfig
 */
export function redactMuseConfig(museConfig) {
  if (!museConfig || typeof museConfig !== 'object') return null;
  /** @type {Record<string, any>} */
  const regions = {};
  for (const [id, r] of Object.entries(museConfig.regions || {})) {
    let hasProxyAuth = false;
    try {
      const pu = r.proxyUrl ? new URL(r.proxyUrl) : null;
      const bu = r.bridgeProxyUrl ? new URL(r.bridgeProxyUrl) : null;
      hasProxyAuth = Boolean(pu?.username || pu?.password || bu?.username || bu?.password);
    } catch { /* ignore */ }
    regions[id] = {
      id: r.id || id,
      label: r.label || id,
      egressType: r.egressType || 'gluetun',
      controlUrl: r.controlUrl || null,
      hasControlToken: Boolean(r.controlToken),
      hasProxyAuth,
      proxyUrl: redactProxyUrl(r.proxyUrl),
      bridgeProxyUrl: redactProxyUrl(r.bridgeProxyUrl),
      timezone: r.timezone,
      requiredCountry: r.egressType === 'direct' ? null : (r.requiredCountry || 'US'),
    };
  }
  return {
    enabled: Boolean(museConfig.enabled),
    transport: museConfig.transport || DEFAULT_MUSE_CONFIG.transport,
    baseUrl: museConfig.baseUrl || DEFAULT_MUSE_CONFIG.baseUrl,
    bridgeUrl: museConfig.bridgeUrl || DEFAULT_MUSE_CONFIG.bridgeUrl,
    hasBridgeSecret: Boolean(museConfig.bridgeSecret),
    bridgeSecretMasked: museConfig.bridgeSecret ? maskSecret(museConfig.bridgeSecret) : null,
    novncBindIp: museConfig.novncBindIp || DEFAULT_MUSE_CONFIG.novncBindIp,
    novncPort: museConfig.novncPort || DEFAULT_MUSE_CONFIG.novncPort,
    loginSessionTtlSeconds: museConfig.loginSessionTtlSeconds || DEFAULT_MUSE_CONFIG.loginSessionTtlSeconds,
    defaultRegion: museConfig.defaultRegion || DEFAULT_MUSE_CONFIG.defaultRegion,
    vpnCheckTtlMs: museConfig.vpnCheckTtlMs || DEFAULT_MUSE_CONFIG.vpnCheckTtlMs,
    vpnGeoCrossCheckIntervalMs: museConfig.vpnGeoCrossCheckIntervalMs || DEFAULT_MUSE_CONFIG.vpnGeoCrossCheckIntervalMs,
    vpnProbeTimeoutMs: museConfig.vpnProbeTimeoutMs || DEFAULT_MUSE_CONFIG.vpnProbeTimeoutMs,
    rateLimitPerAccountRpm: museConfig.rateLimitPerAccountRpm || DEFAULT_MUSE_CONFIG.rateLimitPerAccountRpm,
    maxPromptBytes: museConfig.maxPromptBytes || DEFAULT_MUSE_CONFIG.maxPromptBytes,
    sendTimeoutMs: museConfig.sendTimeoutMs || DEFAULT_MUSE_CONFIG.sendTimeoutMs,
    broadcastDelayRangeMs: Array.isArray(museConfig.broadcastDelayRangeMs)
      ? [...museConfig.broadcastDelayRangeMs]
      : [...DEFAULT_MUSE_CONFIG.broadcastDelayRangeMs],
    regions,
    aktaSync: museConfig.aktaSync
      ? {
          enabled: Boolean(museConfig.aktaSync.enabled),
          baseUrl: museConfig.aktaSync.baseUrl || null,
          allowPrivateTarget: Boolean(museConfig.aktaSync.allowPrivateTarget),
          timeoutMs: museConfig.aktaSync.timeoutMs || DEFAULT_MUSE_CONFIG.aktaSync.timeoutMs,
        }
      : { ...DEFAULT_MUSE_CONFIG.aktaSync },
  };
}

/**
 * Preserve existing secrets when saving a partial Muse config update.
 *
 * @param {any} prev
 * @param {any} next
 */
export function mergeMuseConfigSecrets(prev, next) {
  if (!next || typeof next !== 'object') return next;
  const merged = { ...next };
  if ((merged.bridgeSecret === undefined || merged.bridgeSecret === null || merged.bridgeSecret === '') && prev?.bridgeSecret) {
    merged.bridgeSecret = prev.bridgeSecret;
  }
  if (merged.regions && typeof merged.regions === 'object' && !Array.isArray(merged.regions) && prev?.regions && typeof prev.regions === 'object') {
    const outRegions = Object.create(null);
    for (const [id, r] of Object.entries(merged.regions)) {
      if (FORBIDDEN_KEYS.has(id) || !r || typeof r !== 'object' || Array.isArray(r)) continue;
      const prevRegion = prev.regions[id];
      const restoreProxyAuth = (nextUrl, prevUrl) => {
        if (!nextUrl || !prevUrl) return nextUrl;
        try {
          const nu = new URL(nextUrl);
          const pu = new URL(prevUrl);
          if (!nu.username && !nu.password && (pu.username || pu.password) && nu.host === pu.host) {
            return prevUrl;
          }
        } catch { /* ignore */ }
        return nextUrl;
      };
      outRegions[id] = {
        ...r,
        proxyUrl: restoreProxyAuth(r.proxyUrl, prevRegion?.proxyUrl),
        bridgeProxyUrl: restoreProxyAuth(r.bridgeProxyUrl, prevRegion?.bridgeProxyUrl),
        controlToken: (r.controlToken === undefined || r.controlToken === null || r.controlToken === '') && prevRegion?.controlToken
          ? prevRegion.controlToken
          : r.controlToken,
      };
    }
    merged.regions = outRegions;
  }
  return merged;
}
