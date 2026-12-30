// @ts-check
// Tailscale-bound, SSRF-guarded HTTP CONNECT relay for remote `muse-browser-bridge`
// deployments so `direct` Muse accounts egress from the AgentLB host's own public IP
// (matching MuseVpnGuard's `Direct` GeoIP verification and avoiding cross-country
// Meta `hatch_vm_auth_no_match` / regional geo-blocks).
//
// Security invariants:
// - Binds strictly to the configured Tailscale IPv4 (`100.64.0.0/10`, never `0.0.0.0` or loopback).
// - Accepts connections ONLY from Tailnet peers (`100.64.0.0/10`, except explicit test hook).
// - Requires per-boot random 256-bit `Proxy-Authorization: Basic` verified with `safeKeyEqual`.
// - Allows `CONNECT <host>:443` ONLY; refuses plaintext HTTP, non-443 ports, and any
//   hostname resolving to a non-public IP (`classifyConnectIp(addr) !== 'public'`).

import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { isLoopbackAddr, isTailnetAddr, safeKeyEqual } from './access-control.js';
import { classifyConnectIp } from './vault-provider.js';

const HOST_HEADER_TARGET_RE = /^(\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+):(\d{1,5})$/;

/**
 * Return true strictly for Tailscale CGNAT IPv4 addresses (`100.64.0.0/10` excluding
 * loopback and Tailscale metadata `100.100.100.200`).
 * Note: `isTailnetAddr` in `access-control.js` intentionally includes `127.0.0.1`;
 * here loopback MUST be excluded unless `allowLoopbackForTests` is explicitly enabled.
 *
 * @param {string | null | undefined} rawIp
 * @returns {boolean}
 */
export function isStrictTailscaleIpv4(rawIp) {
  if (typeof rawIp !== 'string') return false;
  const clean = rawIp.trim().replace(/^::ffff:/i, '');
  if (!clean || isLoopbackAddr(clean) || clean === '100.100.100.200') return false;
  return net.isIPv4(clean) && isTailnetAddr(clean);
}

/**
 * Resolve the local Tailscale IPv4 address for this AgentLB host so a remote
 * `muse-browser-bridge` (whose `novncBindIp` points to the remote bridge host, e.g.
 * `100.96.24.39`, while this host's `tailscale0` is `100.87.39.48`) routes `direct`
 * accounts back through this host's public IP.
 *
 * Priority:
 * 1. Explicit `cfg.directRelayBindIp` (if strict Tailscale IPv4).
 * 2. Active local `tailscale*` / `utun*` (or other non-internal) interface with strict Tailscale IPv4.
 * 3. Fallback `cfg.novncBindIp` (for CI/test environments without a live `tailscale0` interface).
 *
 * @param {any} cfg
 * @param {typeof os.networkInterfaces} [networkInterfacesFn]
 * @returns {string | null}
 */
export function resolveLocalMuseRelayBindIp(cfg, networkInterfacesFn = os.networkInterfaces) {
  if (typeof cfg?.directRelayBindIp === 'string' && isStrictTailscaleIpv4(cfg.directRelayBindIp)) {
    return cfg.directRelayBindIp.trim();
  }
  let ifaces = null;
  try {
    ifaces = typeof networkInterfacesFn === 'function' ? networkInterfacesFn() : null;
  } catch {
    ifaces = null;
  }
  if (ifaces && typeof ifaces === 'object') {
    /** @type {string | null} */
    let fallbackTailnetIp = null;
    for (const [ifName, entries] of Object.entries(ifaces)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || entry.internal) continue;
        const fam = entry.family;
        if (fam !== 'IPv4' && fam !== 4) continue;
        if (!isStrictTailscaleIpv4(entry.address)) continue;
        if (/^(?:tailscale|ts|utun)/i.test(ifName)) {
          return entry.address.trim();
        }
        if (!fallbackTailnetIp) fallbackTailnetIp = entry.address.trim();
      }
    }
    if (fallbackTailnetIp) return fallbackTailnetIp;
  }
  if (typeof cfg?.novncBindIp === 'string' && isStrictTailscaleIpv4(cfg.novncBindIp)) {
    return cfg.novncBindIp.trim();
  }
  return null;
}

/**
 * Determine whether a local Tailscale direct-egress relay should be used so a remote
 * Tailscale `muse-browser-bridge` egresses via this AgentLB host for `direct` accounts.
 *
 * @param {{ bridgeUrl?: string | null, localBindIp?: string | null }} opts
 * @returns {boolean}
 */
export function shouldUseMuseDirectRelay({ bridgeUrl, localBindIp }) {
  if (typeof bridgeUrl !== 'string' || !bridgeUrl.trim()) return false;
  if (typeof localBindIp !== 'string' || !localBindIp.trim()) return false;
  const localHost = localBindIp.trim();
  if (!isStrictTailscaleIpv4(localHost)) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(bridgeUrl.trim());
  } catch {
    return false;
  }
  const bridgeHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!isStrictTailscaleIpv4(bridgeHost)) {
    return false;
  }
  return bridgeHost !== localHost;
}

/**
 * Build a `dns.lookup`-compatible resolver that resolves all records and fails closed
 * if ANY returned IP is non-public (blocks loopback, RFC1918 LAN, Tailnet CGNAT, link-local, metadata).
 *
 * @param {typeof dns.lookup} [lookupFn]
 */
export function createPublicOnlyLookup(lookupFn = dns.lookup) {
  /**
   * @param {string} hostname
   * @param {any} options
   * @param {any} [callback]
   */
  return function publicOnlyLookup(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    lookupFn(hostname, { ...opts, all: true }, (err, addrs) => {
      if (err) {
        cb(err);
        return;
      }
      const list = Array.isArray(addrs)
        ? addrs
        : [{ address: String(addrs || ''), family: net.isIP(String(addrs || '')) }];
      if (list.length === 0) {
        const emptyErr = /** @type {NodeJS.ErrnoException} */ (new Error(`DNS returned no addresses for ${hostname}`));
        emptyErr.code = 'ENOTFOUND';
        cb(emptyErr);
        return;
      }
      for (const entry of list) {
        if (classifyConnectIp(entry.address) !== 'public') {
          const blocked = /** @type {NodeJS.ErrnoException} */ (
            new Error(`Muse direct relay refused non-public target ${hostname} (${entry.address})`)
          );
          blocked.code = 'EFORBIDDENFORWARD';
          cb(blocked);
          return;
        }
      }
      if (opts && opts.all) {
        cb(null, list);
        return;
      }
      cb(null, list[0].address, list[0].family);
    });
  };
}

/**
 * Create a lifecycle-managed Tailscale HTTP CONNECT relay for `direct` Muse accounts.
 *
 * @param {{
 *   getMuseConfig: () => any,
 *   lookup?: typeof dns.lookup,
 *   networkInterfaces?: typeof os.networkInterfaces,
 *   allowLoopbackForTests?: boolean,
 *   maxTunnels?: number,
 *   idleTimeoutMs?: number,
 *   onWarn?: (msg: string) => void,
 * }} opts
 */
export function createMuseDirectRelay({
  getMuseConfig,
  lookup = dns.lookup,
  networkInterfaces = os.networkInterfaces,
  allowLoopbackForTests = false,
  maxTunnels = 128,
  idleTimeoutMs = 60_000,
  onWarn = (msg) => console.warn(msg),
}) {
  const publicLookup = createPublicOnlyLookup(lookup);
  /** @type {http.Server | null} */
  let server = null;
  /** @type {string | null} */
  let boundHost = null;
  /** @type {number} */
  let boundPort = 0;
  /** @type {string | null} */
  let proxyUrl = null;
  /** @type {Promise<string | null> | null} */
  let startingPromise = null;
  /** @type {Set<import('node:stream').Duplex>} */
  const activeSockets = new Set();

  /** @param {string | undefined | null} rawAddr */
  function isAllowedPeer(rawAddr) {
    const clean = String(rawAddr || '').trim().replace(/^::ffff:/i, '');
    if (isLoopbackAddr(clean)) return Boolean(allowLoopbackForTests);
    return isStrictTailscaleIpv4(clean);
  }

  /** @param {import('node:stream').Duplex} sock */
  function trackSocket(sock) {
    activeSockets.add(sock);
    sock.once('close', () => activeSockets.delete(sock));
  }

  async function startIfNeeded() {
    const cfg = getMuseConfig();
    if (!cfg?.enabled) {
      await stop();
      return null;
    }
    const targetBindHost = allowLoopbackForTests
      ? (cfg.directRelayBindIp || cfg.novncBindIp || '127.0.0.1')
      : (resolveLocalMuseRelayBindIp(cfg, networkInterfaces) || '');
    const needed = allowLoopbackForTests
      ? Boolean(cfg.bridgeUrl)
      : shouldUseMuseDirectRelay({ bridgeUrl: cfg.bridgeUrl, localBindIp: targetBindHost });
    if (!needed) {
      await stop();
      return null;
    }
    if (server && proxyUrl && boundHost === targetBindHost) {
      return proxyUrl;
    }
    if (startingPromise) return startingPromise;

    startingPromise = (async () => {
      await stop();
      const user = 'muse-direct';
      const secret = randomBytes(24).toString('hex');
      const expectedAuthHeader = `Basic ${Buffer.from(`${user}:${secret}`, 'utf8').toString('base64')}`;
      let instanceActiveTunnels = 0;

      const srv = http.createServer((_req, res) => {
        res.writeHead(405, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        res.end('CONNECT only');
      });

      srv.on('connection', (sock) => {
        if (!isAllowedPeer(sock.remoteAddress)) {
          sock.destroy();
          return;
        }
        trackSocket(sock);
        sock.setTimeout(idleTimeoutMs, () => sock.destroy());
      });

      srv.on('connect', (req, clientSock, head) => {
        if (!isAllowedPeer(req.socket?.remoteAddress)) {
          clientSock.destroy();
          return;
        }
        trackSocket(clientSock);
        clientSock.setTimeout(idleTimeoutMs, () => clientSock.destroy());

        const presentedAuth = typeof req.headers['proxy-authorization'] === 'string'
          ? req.headers['proxy-authorization'].trim()
          : '';
        if (!presentedAuth || !safeKeyEqual(presentedAuth, expectedAuthHeader)) {
          clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="muse-direct"\r\n\r\n');
          return;
        }
        if (instanceActiveTunnels >= maxTunnels) {
          clientSock.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
          return;
        }
        const m = HOST_HEADER_TARGET_RE.exec(String(req.url || '').trim());
        if (!m) {
          clientSock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
          return;
        }
        const rawHost = m[1].replace(/^\[|\]$/g, '').toLowerCase();
        const port = Number(m[2]);
        if (!rawHost || port !== 443 || rawHost === 'localhost' || rawHost.endsWith('.localhost')) {
          clientSock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
          return;
        }
        if (net.isIP(rawHost) && classifyConnectIp(rawHost) !== 'public') {
          clientSock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
          return;
        }

        instanceActiveTunnels += 1;
        let released = false;
        let established = false;
        const releaseTunnel = () => {
          if (!released) {
            released = true;
            instanceActiveTunnels = Math.max(0, instanceActiveTunnels - 1);
          }
        };

        const upstream = net.connect({ host: rawHost, port: 443, lookup: publicLookup }, () => {
          if (clientSock.destroyed) {
            upstream.destroy();
            return;
          }
          established = true;
          clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head && head.length > 0) upstream.write(head);
          upstream.pipe(clientSock);
          clientSock.pipe(upstream);
        });
        trackSocket(upstream);
        clientSock.setTimeout(idleTimeoutMs, () => {
          clientSock.destroy();
          upstream.destroy();
        });
        upstream.setTimeout(idleTimeoutMs, () => {
          upstream.destroy();
          clientSock.destroy();
        });
        upstream.on('error', (err) => {
          releaseTunnel();
          if (established) {
            clientSock.destroy();
            return;
          }
          const code = /** @type {any} */ (err)?.code;
          const statusLine = code === 'EFORBIDDENFORWARD'
            ? 'HTTP/1.1 403 Forbidden\r\n\r\n'
            : 'HTTP/1.1 502 Bad Gateway\r\n\r\n';
          if (!clientSock.destroyed && clientSock.writable) {
            try { clientSock.end(statusLine); } catch { clientSock.destroy(); }
          } else {
            clientSock.destroy();
          }
        });
        clientSock.on('error', () => {
          releaseTunnel();
          upstream.destroy();
        });
        upstream.once('close', () => {
          releaseTunnel();
          if (!clientSock.destroyed) clientSock.destroy();
        });
        clientSock.once('close', () => {
          releaseTunnel();
          if (!upstream.destroyed) upstream.destroy();
        });
      });

      try {
        await new Promise((resolve, reject) => {
          srv.once('error', reject);
          srv.listen(0, targetBindHost, () => {
            srv.off('error', reject);
            resolve(undefined);
          });
        });
        srv.unref?.();
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        server = srv;
        boundHost = targetBindHost;
        boundPort = port;
        proxyUrl = `http://${user}:${secret}@${targetBindHost}:${port}`;
        return proxyUrl;
      } catch (err) {
        try { srv.close(); } catch { /* ignore */ }
        onWarn(`[AgentLB Muse] Direct Tailscale relay disabled on ${targetBindHost}: ${err?.message || 'listen_failed'}`);
        return null;
      }
    })().finally(() => {
      startingPromise = null;
    });

    return startingPromise;
  }

  async function stop() {
    const srv = server;
    server = null;
    boundHost = null;
    boundPort = 0;
    proxyUrl = null;
    for (const sock of [...activeSockets]) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    activeSockets.clear();
    if (srv) {
      await new Promise((resolve) => {
        try {
          srv.close(() => resolve(undefined));
        } catch {
          resolve(undefined);
        }
      });
    }
  }

  return {
    startIfNeeded,
    stop,
    isAllowedPeer,
    getProxyUrl: () => proxyUrl,
    getPort: () => boundPort,
    isActive: () => Boolean(server && proxyUrl),
  };
}
