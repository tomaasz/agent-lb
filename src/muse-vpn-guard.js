// @ts-check
// Phase 34 (MUSE-34-01): Strictly fail-closed US VPN egress verifier for Muse.
//
// Security invariants:
// - NEVER falls back to direct host egress.
// - Any unreachable Gluetun control server, timeout, malformed payload, empty IP,
//   or country !== 'US' rejects with `MuseUsVpnUnavailableError` (HTTP 503,
//   code 'muse_us_vpn_unavailable').
// - Periodically cross-checks Gluetun's reported public IP/country via an
//   independent HTTPS GeoIP probe tunneled strictly through Gluetun's loopback
//   HTTP CONNECT proxy (`connectThroughProxy` + `handshakeOverTunnel`).

import http from 'node:http';
import net from 'node:net';
import { connectThroughProxy, handshakeOverTunnel } from './sx.js';
import { parseProxyUrl } from './upstream-proxy.js';
import { decodeChunkedBuffer } from './muse-transport-http.js';

export const MUSE_US_VPN_ERROR_CODE = 'muse_us_vpn_unavailable';

/**
 * Canonicalize an IPv4, IPv6, or IPv4-mapped IPv6 address for reliable comparison
 * (e.g. `::ffff:198.51.100.1` -> `198.51.100.1`, `2001:0db8::1` -> full 8-hextet lowercase).
 *
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
export function canonicalizeIp(raw) {
  if (typeof raw !== 'string') return null;
  let clean = raw.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  if (!clean) return null;
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice(7);
    if (net.isIPv4(mapped)) return mapped;
  }
  const kind = net.isIP(clean);
  if (kind === 4) return clean;
  if (kind !== 6) return null;
  // Expand IPv6 into 8 canonical 4-hex-digit groups
  const [head, tail] = clean.split('::');
  const headParts = head ? head.split(':').filter(Boolean) : [];
  const tailParts = tail !== undefined ? (tail ? tail.split(':').filter(Boolean) : []) : null;
  let groups;
  if (tailParts !== null) {
    const missing = 8 - (headParts.length + tailParts.length);
    if (missing < 0) return clean;
    groups = [...headParts, ...Array(missing).fill('0'), ...tailParts];
  } else {
    groups = headParts;
  }
  if (groups.length !== 8) return clean;
  return groups.map((g) => g.padStart(4, '0')).join(':');
}

const MAX_RESPONSE_BYTES = 64 * 1024;
const US_COUNTRY_NAMES = new Set([
  'US',
  'USA',
  'UNITED STATES',
  'UNITED STATES OF AMERICA',
]);
const CA_COUNTRY_NAMES = new Set([
  'CA',
  'CAN',
  'CANADA',
]);

export class MuseUsVpnUnavailableError extends Error {
  /**
   * @param {string} message
   * @param {{ regionId?: string, reason?: string, country?: string | null, ip?: string | null }} [details]
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'MuseUsVpnUnavailableError';
    this.code = MUSE_US_VPN_ERROR_CODE;
    this.statusCode = 503;
    this.regionId = details.regionId || null;
    this.reason = details.reason || 'vpn_unavailable';
    this.country = details.country ?? null;
    this.ip = details.ip ?? null;
  }
}

/**
 * Normalize country string (`"United States"`, `"US"`, `"Poland"`, etc.) to ISO-2 when US,
 * or uppercase trimmed string / null.
 *
 * @param {any} raw
 * @returns {string | null}
 */
export function normalizeCountryCode(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toUpperCase();
  if (!clean) return null;
  if (US_COUNTRY_NAMES.has(clean)) return 'US';
  if (CA_COUNTRY_NAMES.has(clean)) return 'CA';
  return clean;
}

/**
 * Return true when a verified Muse region snapshot is healthy for its configured egress mode/country.
 *
 * @param {any} regionStatus
 * @returns {boolean}
 */
export function isMuseRegionHealthy(regionStatus) {
  if (!regionStatus || !regionStatus.ok) return false;
  if (regionStatus.mode === 'direct') return true;
  const expected = normalizeCountryCode(regionStatus.requiredCountry) || 'US';
  return regionStatus.country === expected;
}

/**
 * Fetch JSON from a loopback HTTP endpoint (Gluetun control server).
 *
 * @param {string} urlStr
 * @param {{ timeoutMs?: number, token?: string | null }} [opts]
 * @returns {Promise<any>}
 */
function fetchLoopbackJson(urlStr, { timeoutMs = 5_000, token = null } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      reject(new Error('invalid control URL'));
      return;
    }
    /** @type {Record<string, string>} */
    const headers = { accept: 'application/json' };
    if (token) headers['x-api-key'] = token;

    const req = http.request(
      {
        protocol: 'http:',
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        agent: false,
        headers,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy(new Error('control response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            reject(new Error(`control HTTP ${status}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error('invalid control JSON'));
          }
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error(`control timeout after ${timeoutMs}ms`)), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

/**
 * Perform an independent HTTPS (or loopback-HTTP in tests) GeoIP JSON GET
 * tunneled strictly through Gluetun's HTTP CONNECT proxy (NEVER direct host egress).
 *
 * @param {string} targetUrlStr
 * @param {string} proxyUrlStr
 * @param {{ timeoutMs?: number, tlsOptions?: Record<string, any> }} [opts]
 * @returns {Promise<{ ip: string | null, country: string | null }>}
 */
export async function probeGeoIpViaHttpProxy(targetUrlStr, proxyUrlStr, { timeoutMs = 5_000, tlsOptions = {} } = {}) {
  const target = new URL(targetUrlStr);
  const proxy = parseProxyUrl(proxyUrlStr);
  if (!proxy) throw new Error('missing region proxyUrl');

  const isHttps = target.protocol === 'https:';
  const targetPort = target.port ? Number(target.port) : (isHttps ? 443 : 80);

  let rawBody;
  if (isHttps) {
    const tunnelSock = await connectThroughProxy({
      proxyHost: proxy.host,
      proxyPort: proxy.port,
      auth: proxy.username ? `${proxy.username}:${proxy.password || ''}` : null,
      targetHost: target.hostname,
      targetPort,
      timeout: timeoutMs,
      label: 'muse-us-vpn proxy',
    });
    const tlsSock = await handshakeOverTunnel(tunnelSock, {
      servername: target.hostname,
      tlsOptions,
      timeout: timeoutMs,
    });
    rawBody = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          tlsSock.destroy();
          reject(err);
        } else {
          tlsSock.end();
          resolve(val);
        }
      };
      const timer = setTimeout(() => done(new Error(`geoip probe timeout after ${timeoutMs}ms`)), timeoutMs);
      const path = `${target.pathname || '/'}${target.search || ''}`;
      const reqLines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${target.host}`,
        'Accept: application/json',
        'User-Agent: AgentLB-MuseVpnGuard/1.0',
        'Connection: close',
        '',
        '',
      ];
      let buf = Buffer.alloc(0);
      tlsSock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length > MAX_RESPONSE_BYTES) done(new Error('geoip response too large'));
      });
      tlsSock.on('end', () => {
        const sep = Buffer.from('\r\n\r\n');
        const split = buf.indexOf(sep);
        if (split < 0) {
          done(new Error('malformed geoip HTTP response'));
          return;
        }
        const headerBlock = buf.subarray(0, split).toString('latin1');
        const statusLine = headerBlock.split('\r\n')[0] || '';
        const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        if (!m || Number(m[1]) < 200 || Number(m[1]) >= 300) {
          done(new Error(`geoip HTTP ${m ? m[1] : 'unknown'}`));
          return;
        }
        let bodyBuf = buf.subarray(split + 4);
        if (/^transfer-encoding:\s*[^\r\n]*chunked/im.test(headerBlock)) {
          try {
            bodyBuf = decodeChunkedBuffer(bodyBuf);
          } catch (err) {
            done(err);
            return;
          }
        }
        done(null, bodyBuf.toString('utf8'));
      });
      tlsSock.on('close', () => done(new Error('geoip TLS socket closed prematurely')));
      tlsSock.on('error', (err) => done(err));
      tlsSock.write(reqLines.join('\r\n'));
    });
  } else {
    // Plain HTTP proxy forward request (only for local mock tests)
    rawBody = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: proxy.host,
          port: proxy.port,
          method: 'GET',
          path: target.href,
          headers: { host: target.host, accept: 'application/json' },
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size > MAX_RESPONSE_BYTES) req.destroy(new Error('geoip response too large'));
            else chunks.push(c);
          });
          res.on('end', () => {
            if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
              reject(new Error(`geoip HTTP ${res.statusCode || 0}`));
              return;
            }
            resolve(Buffer.concat(chunks).toString('utf8'));
          });
        },
      );
      const timer = setTimeout(() => req.destroy(new Error(`geoip probe timeout after ${timeoutMs}ms`)), timeoutMs);
      req.on('close', () => clearTimeout(timer));
      req.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      req.end();
    });
  }

  let json;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw new Error('invalid geoip JSON');
  }
  const ip = typeof json?.ip === 'string' && net.isIP(json.ip.trim()) ? json.ip.trim() : null;
  const country = normalizeCountryCode(json?.country || json?.country_code || json?.countryCode);
  return { ip, country };
}

async function probeDirectGeoIp(geoUrl, { timeoutMs = 5_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(geoUrl, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return null;
    const ip = typeof data.ip === 'string' && net.isIP(data.ip.trim()) ? data.ip.trim() : null;
    const country = normalizeCountryCode(data.country || data.country_code || data.countryCode);
    return { ip, country };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export class MuseVpnGuard {
  /**
   * @param {{
   *   config: any,
   *   now?: () => number,
   *   controlProbe?: (region: any) => Promise<any>,
   *   geoIpProbe?: (region: any) => Promise<{ ip: string | null, country: string | null }>,
   *   disallowedHostIp?: string | null,
   * }} opts
   */
  constructor({ config, now = () => Date.now(), controlProbe = null, geoIpProbe = null, disallowedHostIp = null }) {
    this._config = config;
    this._now = now;
    this._controlProbe = controlProbe;
    this._geoIpProbe = geoIpProbe;
    this._disallowedHostIp = canonicalizeIp(disallowedHostIp);
    /** @type {Map<string, any>} */
    this._cache = new Map();
    /** @type {Map<string, number>} */
    this._lastCrossCheckAt = new Map();
    /** @type {Map<string, Promise<any>>} */
    this._inflight = new Map();
    /** @type {NodeJS.Timeout | null} */
    this._timer = null;
  }

  /** @param {any} nextConfig */
  updateConfig(nextConfig) {
    this._config = nextConfig;
    this._cache.clear();
    this._lastCrossCheckAt.clear();
  }

  /** @returns {Record<string, any>} */
  _regions() {
    return (this._config && this._config.regions && typeof this._config.regions === 'object')
      ? this._config.regions
      : {};
  }

  /**
   * Read-only cached status snapshot for all configured regions (NEVER triggers network I/O).
   */
  statusSnapshot() {
    const ts = this._now();
    const ttlMs = this._config?.vpnCheckTtlMs ?? 30_000;
    /** @type {Record<string, any>} */
    const out = {};
    for (const [id, region] of Object.entries(this._regions())) {
      const cached = this._cache.get(id);
      const mode = region.egressType || (id === 'direct' ? 'direct' : 'gluetun');
      if (mode === 'direct') {
        out[id] = {
          regionId: id,
          label: region.label || 'Direct',
          mode: 'direct',
          ok: true,
          stale: false,
          ip: cached?.ip || null,
          country: cached?.country || null,
          city: cached?.city || 'Direct',
          reason: null,
          verifiedAt: cached?.verifiedAt || new Date(ts).toISOString(),
        };
        continue;
      }
      const regionTtlMs = (mode === 'http-proxy' || !region.controlUrl)
        ? Math.max(ttlMs, 180_000)
        : ttlMs;
      const expectedCountry = mode === 'direct' ? null : (normalizeCountryCode(region.requiredCountry) || 'US');
      if (!cached) {
        out[id] = {
          regionId: id,
          label: region.label || id,
          mode,
          requiredCountry: expectedCountry,
          ok: false,
          stale: true,
          ip: null,
          country: null,
          city: null,
          reason: 'not_verified',
          verifiedAt: null,
        };
      } else {
        const stale = (ts - cached.checkedAtMs) > regionTtlMs;
        out[id] = {
          regionId: id,
          label: region.label || id,
          mode,
          requiredCountry: expectedCountry,
          ok: Boolean(cached.ok && !stale && cached.country === expectedCountry),
          stale,
          ip: cached.ip,
          country: cached.country,
          city: cached.city,
          reason: stale ? 'verification_stale' : cached.reason,
          verifiedAt: cached.verifiedAt,
        };
      }
    }
    return out;
  }

  /**
   * Verify a specific US VPN region. Never throws; returns structured `{ ok, ... }`.
   *
   * @param {string} regionId
   * @param {{ forceRefresh?: boolean }} [opts]
   */
  async verifyRegion(regionId, { forceRefresh = false } = {}) {
    const regions = this._regions();
    const region = regions[regionId];
    if (!region) {
      return {
        ok: false,
        regionId,
        ip: null,
        country: null,
        city: null,
        reason: 'unknown_region',
        verifiedAt: null,
      };
    }

    const ts = this._now();
    const baseTtlMs = this._config?.vpnCheckTtlMs ?? 30_000;
    const mode = region.egressType || (regionId === 'direct' ? 'direct' : 'gluetun');
    const ttlMs = (mode === 'direct' || mode === 'http-proxy' || !region.controlUrl)
      ? Math.max(baseTtlMs, 180_000)
      : baseTtlMs;
    const cached = this._cache.get(regionId);
    if (!forceRefresh && cached && (ts - cached.checkedAtMs) <= ttlMs) {
      return {
        ok: cached.ok,
        mode: cached.mode || mode,
        regionId,
        requiredCountry: cached.requiredCountry !== undefined
          ? cached.requiredCountry
          : (mode === 'direct' ? null : (normalizeCountryCode(region.requiredCountry) || 'US')),
        ip: cached.ip,
        country: cached.country,
        city: cached.city,
        reason: cached.reason,
        verifiedAt: cached.verifiedAt,
      };
    }

    const existing = this._inflight.get(regionId);
    if (existing) return existing;

    const promise = this._runVerification(regionId, region, forceRefresh)
      .finally(() => this._inflight.delete(regionId));
    this._inflight.set(regionId, promise);
    return promise;
  }

  /**
   * @param {string} regionId
   * @param {any} region
   * @param {boolean} forceRefresh
   */
  async _runVerification(regionId, region, forceRefresh) {
    const timeoutMs = this._config?.vpnProbeTimeoutMs ?? 5_000;
    const crossCheckIntervalMs = this._config?.vpnGeoCrossCheckIntervalMs ?? 300_000;
    const prev = this._cache.get(regionId);

    const recordFailure = (reason, { ip = null, country = null, city = null } = {}) => {
      const checkedAtMs = this._now();
      const entry = {
        ok: false,
        mode: region.egressType || (regionId === 'direct' ? 'direct' : 'gluetun'),
        regionId,
        requiredCountry: region.egressType === 'direct' ? null : (normalizeCountryCode(region.requiredCountry) || 'US'),
        ip,
        country,
        city,
        reason,
        checkedAtMs,
        verifiedAt: new Date(checkedAtMs).toISOString(),
      };
      this._cache.set(regionId, entry);
      return entry;
    };

    // 0a. Direct host egress (no VPN / no proxy): always available, best-effort GeoIP metadata only.
    if (region.egressType === 'direct') {
      const geo = this._geoIpProbe
        ? await this._geoIpProbe(region).catch(() => null)
        : await probeDirectGeoIp(this._config?.geoIpCheckUrl || 'https://api.country.is/', { timeoutMs });
      const checkedAtMs = this._now();
      const okEntry = {
        ok: true,
        mode: 'direct',
        regionId,
        ip: (geo?.ip && net.isIP(geo.ip)) ? geo.ip : (prev?.ip || null),
        country: normalizeCountryCode(geo?.country) || prev?.country || null,
        city: region.label || 'Direct',
        reason: null,
        checkedAtMs,
        verifiedAt: new Date(checkedAtMs).toISOString(),
      };
      this._cache.set(regionId, okEntry);
      return okEntry;
    }

    const expectedCountry = region.egressType === 'direct'
      ? null
      : (normalizeCountryCode(region.requiredCountry) || 'US');

    // 0b. Direct external HTTP proxy regions (e.g. Webshare US/CA static proxies):
    //     No Gluetun control URL — verify strictly fail-closed via proxied GeoIP probe.
    if (region.egressType === 'http-proxy' || !region.controlUrl) {
      let geo;
      try {
        geo = this._geoIpProbe
          ? await this._geoIpProbe(region)
          : await probeGeoIpViaHttpProxy(
              this._config?.geoIpCheckUrl || 'https://api.country.is/',
              region.proxyUrl,
              { timeoutMs },
            );
      } catch (err) {
        return recordFailure(`proxy_geoip_failed:${err?.message || 'unreachable'}`);
      }
      const geoCountry = normalizeCountryCode(geo?.country);
      const geoIp = geo?.ip && net.isIP(geo.ip) ? geo.ip : null;
      const canonGeoIp = canonicalizeIp(geoIp);
      if (!geoIp || !canonGeoIp) {
        return recordFailure('proxy_geoip_empty_ip', { country: geoCountry });
      }
      if (this._disallowedHostIp && canonGeoIp === this._disallowedHostIp) {
        return recordFailure('proxy_host_ip_leak_detected', { ip: geoIp, country: geoCountry });
      }
      if (geoCountry !== expectedCountry) {
        const reason = expectedCountry === 'US'
          ? `proxy_non_us_country:${geoCountry || 'unknown'}`
          : `proxy_wrong_country:${geoCountry || 'unknown'}:expected_${expectedCountry}`;
        return recordFailure(reason, { ip: geoIp, country: geoCountry });
      }
      const checkedAtMs = this._now();
      this._lastCrossCheckAt.set(regionId, checkedAtMs);
      const okEntry = {
        ok: true,
        mode: 'http-proxy',
        regionId,
        requiredCountry: expectedCountry,
        ip: geoIp,
        country: expectedCountry,
        city: region.label || null,
        reason: null,
        checkedAtMs,
        verifiedAt: new Date(checkedAtMs).toISOString(),
      };
      this._cache.set(regionId, okEntry);
      return okEntry;
    }

    // 1. Primary Gluetun control check (/v1/publicip/ip)
    let ctrlData;
    try {
      ctrlData = this._controlProbe
        ? await this._controlProbe(region)
        : await fetchLoopbackJson(`${region.controlUrl}/v1/publicip/ip`, {
            timeoutMs,
            token: region.controlToken || null,
          });
    } catch (err) {
      return recordFailure(`gluetun_control_failed:${err?.message || 'unreachable'}`);
    }

    const ip = typeof ctrlData?.public_ip === 'string' && net.isIP(ctrlData.public_ip.trim())
      ? ctrlData.public_ip.trim()
      : null;
    const country = normalizeCountryCode(ctrlData?.country);
    const city = typeof ctrlData?.city === 'string' && ctrlData.city.trim() ? ctrlData.city.trim() : null;

    const canonIp = canonicalizeIp(ip);
    if (!ip || !canonIp) {
      return recordFailure('empty_public_ip', { country, city });
    }
    if (this._disallowedHostIp && canonIp === this._disallowedHostIp) {
      return recordFailure('host_ip_leak_detected', { ip, country, city });
    }
    if (country !== expectedCountry) {
      const reason = expectedCountry === 'US'
        ? `non_us_country:${country || 'unknown'}`
        : `wrong_country:${country || 'unknown'}:expected_${expectedCountry}`;
      return recordFailure(reason, { ip, country, city });
    }

    // 2. Independent proxied GeoIP cross-check (on first verify, IP change, forceRefresh, or interval)
    const lastCrossAt = this._lastCrossCheckAt.get(regionId) || 0;
    const nowMs = this._now();
    const needsCrossCheck =
      forceRefresh ||
      !prev ||
      prev.ip !== ip ||
      (nowMs - lastCrossAt) >= crossCheckIntervalMs;

    if (needsCrossCheck) {
      let geo;
      try {
        geo = this._geoIpProbe
          ? await this._geoIpProbe(region)
          : await probeGeoIpViaHttpProxy(
              this._config?.geoIpCheckUrl || 'https://api.country.is/',
              region.proxyUrl,
              { timeoutMs },
            );
      } catch (err) {
        return recordFailure(`geoip_crosscheck_failed:${err?.message || 'unreachable'}`, { ip, country, city });
      }
      const geoCountry = normalizeCountryCode(geo?.country);
      const geoIp = geo?.ip && net.isIP(geo.ip) ? geo.ip : null;
      const canonGeoIp = canonicalizeIp(geoIp);
      if (!geoIp || !canonGeoIp) {
        return recordFailure('geoip_crosscheck_empty_ip', { ip, country: geoCountry, city });
      }
      if (geoCountry !== expectedCountry) {
        const reason = expectedCountry === 'US'
          ? `geoip_crosscheck_non_us:${geoCountry || 'unknown'}`
          : `geoip_crosscheck_wrong_country:${geoCountry || 'unknown'}:expected_${expectedCountry}`;
        return recordFailure(reason, {
          ip: geoIp,
          country: geoCountry,
          city,
        });
      }
      if (this._disallowedHostIp && canonGeoIp === this._disallowedHostIp) {
        return recordFailure('geoip_crosscheck_host_ip_leak', { ip: geoIp, country: geoCountry, city });
      }
      this._lastCrossCheckAt.set(regionId, this._now());
    }

    const checkedAtMs = this._now();
    const okEntry = {
      ok: true,
      mode: 'gluetun',
      regionId,
      requiredCountry: expectedCountry,
      ip,
      country: expectedCountry,
      city,
      reason: null,
      checkedAtMs,
      verifiedAt: new Date(checkedAtMs).toISOString(),
    };
    this._cache.set(regionId, okEntry);
    return okEntry;
  }

  /**
   * Egress gate:
   * - For `direct` regions: allows direct host egress without VPN requirement.
   * - For `gluetun` / `http-proxy` regions: hard fail-closed 503 unless verified as configured country (`US` or `CA`).
   *
   * @param {string} regionId
   * @param {{ forceRefresh?: boolean }} [opts]
   */
  async assertUsEgress(regionId, opts = {}) {
    const region = this._regions()[regionId];
    const result = await this.verifyRegion(regionId, opts);
    if (region?.egressType === 'direct' || result.mode === 'direct') {
      return result;
    }
    const expectedCountry = normalizeCountryCode(region?.requiredCountry) || 'US';
    if (!result.ok || result.country !== expectedCountry || !result.ip) {
      throw new MuseUsVpnUnavailableError(
        `${expectedCountry} VPN/proxy egress unavailable for region "${regionId}" (${result.reason || 'unverified'})`,
        {
          regionId,
          reason: result.reason || 'unverified',
          country: result.country,
          ip: result.ip,
        },
      );
    }
    return result;
  }

  /**
   * Probe all configured regions concurrently (safe for background refresh).
   *
   * @param {{ forceRefresh?: boolean }} [opts]
   */
  async probeAllRegions(opts = {}) {
    const ids = Object.keys(this._regions());
    const results = await Promise.all(ids.map((id) => this.verifyRegion(id, opts)));
    /** @type {Record<string, any>} */
    const map = {};
    for (const r of results) map[r.regionId] = r;
    return map;
  }

  /** Start background periodic refresh so AlertEngine/MCP always see fresh cached VPN status. */
  start() {
    if (this._timer) return;
    const intervalMs = Math.max(5_000, Math.floor((this._config?.vpnCheckTtlMs ?? 30_000) * 0.8));
    this.probeAllRegions().catch(() => {});
    this._timer = setInterval(() => {
      const regions = this._regions();
      const ts = this._now();
      for (const [id, region] of Object.entries(regions)) {
        const isDirectProxy = region.egressType === 'http-proxy' || !region.controlUrl;
        const cached = this._cache.get(id);
        const proxyRefreshDue = !cached || (ts - cached.checkedAtMs) >= 120_000;
        const shouldForce = !isDirectProxy || proxyRefreshDue;
        if (shouldForce) {
          this.verifyRegion(id, { forceRefresh: true }).catch(() => {});
        }
      }
    }, intervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
