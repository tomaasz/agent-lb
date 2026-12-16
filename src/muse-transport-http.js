// @ts-check
// Phase 34 (MUSE-34-03): Zero-dependency HTTP/HTTPS `MuseTransport` adapter.
// Tunneled strictly through Gluetun's loopback HTTP CONNECT proxy using
// `connectThroughProxy` + `handshakeOverTunnel` (src/sx.js), guarded by
// fail-closed `MuseVpnGuard.assertUsEgress(regionId)`.
//
// Intended for future official Meta Muse personal-agent OAuth/REST APIs or
// verified session-API endpoints without touching AgentLB core orchestration.

import http from 'node:http';
import { connectThroughProxy, handshakeOverTunnel } from './sx.js';
import { parseProxyUrl } from './upstream-proxy.js';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Send a JSON POST request over an HTTP CONNECT proxy (end-to-end TLS for https:).
 *
 * @param {string} targetUrlStr
 * @param {string} proxyUrlStr
 * @param {{ headers?: Record<string, string>, body: any, timeoutMs?: number, tlsOptions?: Record<string, any> }} opts
 */
async function proxiedJsonPost(targetUrlStr, proxyUrlStr, { headers = {}, body, timeoutMs = 60_000, tlsOptions = {} }) {
  const target = new URL(targetUrlStr);
  const proxy = parseProxyUrl(proxyUrlStr);
  if (!proxy) throw new Error('missing region proxyUrl');

  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  const isHttps = target.protocol === 'https:';
  const targetPort = target.port ? Number(target.port) : (isHttps ? 443 : 80);

  if (!isHttps) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: proxy.host,
          port: proxy.port,
          method: 'POST',
          path: target.href,
          headers: {
            host: target.host,
            'content-type': 'application/json',
            'content-length': payload.length,
            accept: 'application/json',
            ...headers,
          },
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size > MAX_RESPONSE_BYTES) req.destroy(new Error('response too large'));
            else chunks.push(c);
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try { json = JSON.parse(text); } catch { json = null; }
            resolve({ status: res.statusCode || 0, json, text });
          });
        },
      );
      const timer = setTimeout(() => req.destroy(new Error(`http-api timeout after ${timeoutMs}ms`)), timeoutMs);
      req.on('close', () => clearTimeout(timer));
      req.on('error', (err) => { clearTimeout(timer); reject(err); });
      req.write(payload);
      req.end();
    });
  }

  const sock = await connectThroughProxy({
    proxyHost: proxy.host,
    proxyPort: proxy.port,
    auth: proxy.username ? `${proxy.username}:${proxy.password || ''}` : null,
    targetHost: target.hostname,
    targetPort,
    timeout: timeoutMs,
    label: 'muse-http-api proxy',
  });
  const tlsSock = await handshakeOverTunnel(sock, {
    servername: target.hostname,
    tlsOptions,
    timeout: timeoutMs,
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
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
    const timer = setTimeout(() => finish(new Error(`http-api timeout after ${timeoutMs}ms`)), timeoutMs);
    const reqPath = `${target.pathname || '/'}${target.search || ''}`;
    const hdrLines = [
      `POST ${reqPath} HTTP/1.1`,
      `Host: ${target.host}`,
      'Content-Type: application/json',
      `Content-Length: ${payload.length}`,
      'Accept: application/json',
      'Connection: close',
    ];
    for (const [k, v] of Object.entries(headers)) {
      if (!/[\r\n]/.test(k) && !/[\r\n]/.test(String(v))) {
        hdrLines.push(`${k}: ${v}`);
      }
    }
    hdrLines.push('', '');
    let buf = Buffer.alloc(0);
    tlsSock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_RESPONSE_BYTES) finish(new Error('response too large'));
    });
    tlsSock.on('end', () => {
      const headerSep = Buffer.from('\r\n\r\n');
      const idx = buf.indexOf(headerSep);
      if (idx < 0) {
        finish(new Error('malformed upstream HTTP response'));
        return;
      }
      const headerBlock = buf.subarray(0, idx).toString('latin1');
      const statusLine = headerBlock.split('\r\n')[0] || '';
      const m = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      if (!m) {
        finish(new Error('malformed upstream HTTP status line'));
        return;
      }
      const status = Number(m[1]);
      let bodyBuf = buf.subarray(idx + 4);
      if (/^transfer-encoding:\s*[^\r\n]*chunked/im.test(headerBlock)) {
        try {
          bodyBuf = decodeChunkedBuffer(bodyBuf);
        } catch (err) {
          finish(err);
          return;
        }
      }
      const text = bodyBuf.toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      finish(null, { status, json, text });
    });
    tlsSock.on('close', () => finish(new Error('upstream TLS socket closed prematurely')));
    tlsSock.on('error', (err) => finish(err));
    tlsSock.write(Buffer.concat([Buffer.from(hdrLines.join('\r\n'), 'utf8'), payload]));
  });
}

/**
 * Byte-accurate RFC 7230 chunked transfer decoder.
 *
 * @param {Buffer} raw
 * @returns {Buffer}
 */
export function decodeChunkedBuffer(raw) {
  const parts = [];
  const crlfBuf = Buffer.from('\r\n');
  let offset = 0;
  while (offset < raw.length) {
    const crlf = raw.indexOf(crlfBuf, offset);
    if (crlf < 0) throw new Error('truncated chunked header');
    const lenHex = raw.subarray(offset, crlf).toString('ascii').split(';')[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(lenHex)) {
      throw new Error('invalid chunk size');
    }
    const len = parseInt(lenHex, 16);
    if (len === 0) break;
    const dataStart = crlf + 2;
    const dataEnd = dataStart + len;
    if (dataEnd > raw.length) throw new Error('truncated chunked body');
    parts.push(raw.subarray(dataStart, dataEnd));
    offset = dataEnd + 2;
  }
  return Buffer.concat(parts);
}

export class HttpApiMuseTransport {
  /**
   * @param {{ config: any, vpnGuard: any }} opts
   */
  constructor({ config, vpnGuard }) {
    this.kind = 'http-api';
    this._config = config;
    this._vpnGuard = vpnGuard;
  }

  /** @param {any} nextConfig */
  updateConfig(nextConfig) {
    this._config = nextConfig;
  }

  /** @param {string} regionId */
  async health(regionId) {
    const vpn = await this._vpnGuard.assertUsEgress(regionId);
    return { ok: true, vpnIp: vpn.ip, country: vpn.country, browserReady: false };
  }

  /**
   * @param {{ account: any, sessionBlob: any, prompt: string, threadId?: string | null, timeoutMs?: number }} params
   */
  async sendMessage({ account, sessionBlob, prompt, threadId = null, timeoutMs = undefined }) {
    const regionId = account.vpnRegion || this._config?.defaultRegion || 'us-east';
    const region = this._config?.regions?.[regionId];
    if (!region) throw new Error(`Unknown Muse VPN region "${regionId}"`);
    const vpn = await this._vpnGuard.assertUsEgress(regionId);

    const token = sessionBlob?.accessToken || sessionBlob?.bearerToken || null;
    if (!token) {
      return {
        ok: false,
        status: 401,
        error: 'missing_oauth_token',
        replyText: null,
        threadId: null,
        tokenLimited: false,
        loginRequired: true,
        refreshedSessionBlob: null,
        egressIp: vpn.ip,
        egressCountry: vpn.country,
        latencyMs: 0,
      };
    }

    const startedAt = Date.now();
    const endpoint = `${(this._config?.baseUrl || 'https://muse.ai').replace(/\/+$/, '')}/api/v1/messages`;
    const res = await proxiedJsonPost(endpoint, region.proxyUrl, {
      timeoutMs: timeoutMs || this._config?.sendTimeoutMs || 60_000,
      headers: { Authorization: `Bearer ${token}` },
      body: { prompt, threadId: threadId || account.defaultThreadId || null },
    });

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: res.status,
        error: 'login_required',
        replyText: null,
        threadId: null,
        tokenLimited: false,
        loginRequired: true,
        refreshedSessionBlob: null,
        egressIp: vpn.ip,
        egressCountry: vpn.country,
        latencyMs: Date.now() - startedAt,
      };
    }
    if (res.status === 429) {
      return {
        ok: false,
        status: 429,
        error: 'token_limited',
        replyText: null,
        threadId: null,
        tokenLimited: true,
        loginRequired: false,
        refreshedSessionBlob: null,
        egressIp: vpn.ip,
        egressCountry: vpn.country,
        latencyMs: Date.now() - startedAt,
      };
    }
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      error: res.status >= 200 && res.status < 300 ? null : `upstream_http_${res.status}`,
      replyText: res.json?.replyText || res.json?.text || null,
      threadId: res.json?.threadId || threadId || null,
      tokenLimited: Boolean(res.json?.tokenLimited),
      loginRequired: Boolean(res.json?.loginRequired),
      refreshedSessionBlob: null,
      egressIp: vpn.ip,
      egressCountry: vpn.country,
      latencyMs: Date.now() - startedAt,
    };
  }

  /** @param {{ account: any, sessionBlob: any }} params */
  async checkSession({ account, sessionBlob }) {
    const regionId = account.vpnRegion || this._config?.defaultRegion || 'us-east';
    await this._vpnGuard.assertUsEgress(regionId);
    if (!sessionBlob?.accessToken && !sessionBlob?.bearerToken) {
      return { state: 'login_required', detail: 'missing_oauth_token' };
    }
    return { state: 'healthy', detail: null };
  }

  async startLoginSession() {
    throw new Error('http-api MuseTransport does not support interactive noVNC login; use browser-bridge');
  }
}
