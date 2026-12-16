// One-time-token HTTP + WebSocket reverse proxy gate for on-demand noVNC.
//
// Security invariants:
// - Bound inside the Gluetun netns where ONLY Tailscale IP (100.87.39.48:6081)
//   is published to the host.
// - Accepts a single-use 256-bit `?token=...` on initial navigation, consumes
//   it immediately, and issues a short-lived HttpOnly SameSite=Lax cookie
//   so cross-site top-level redirects from the dashboard work while leaked
//   URLs cannot be replayed by a second client and cross-site CSRF is blocked.
// - Hard-closes every active HTTP/WebSocket tunnel on TTL expiry or teardown.

import http from 'node:http';
import net from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';

function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function parseCookie(header, name) {
  if (!header) return null;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function startNoVncGate({ listenPort = 6081, upstreamPort = 6080, ttlSeconds = 600, allowedOrigin = null, onExpire = null }) {
  let oneTimeToken = randomBytes(32).toString('hex');
  const sessionCookie = randomBytes(32).toString('hex');
  const expiresAtMs = Date.now() + ttlSeconds * 1000;
  let closed = false;
  /** @type {Set<net.Socket>} */
  const activeSockets = new Set();

  function authorizeRequest(req, { allowQueryToken = true } = {}) {
    if (closed || Date.now() >= expiresAtMs) return { ok: false, setCookie: false };
    const cookieVal = parseCookie(req.headers.cookie, 'muse_novnc_session');
    if (cookieVal && safeEq(cookieVal, sessionCookie)) {
      return { ok: true, setCookie: false };
    }
    if (!allowQueryToken) return { ok: false, setCookie: false };
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return { ok: false, setCookie: false };
    }
    const qTok = url.searchParams.get('token');
    if (req.method === 'GET' && oneTimeToken && qTok && safeEq(qTok, oneTimeToken)) {
      // Single-use: consume token immediately upon first valid GET navigation.
      oneTimeToken = '';
      return { ok: true, setCookie: true };
    }
    return { ok: false, setCookie: false };
  }

  function isAllowedWsOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const parsedOrigin = new URL(String(origin));
      if (allowedOrigin) {
        return parsedOrigin.origin === allowedOrigin;
      }
      const host = String(req.headers.host || '').trim().toLowerCase();
      return Boolean(host) && parsedOrigin.host.toLowerCase() === host;
    } catch {
      return false;
    }
  }

  const server = http.createServer((req, res) => {
    const auth = authorizeRequest(req);
    if (!auth.ok) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('Forbidden: invalid, already used, or expired one-time guided login token');
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('Bad Request');
      return;
    }
    if (auth.setCookie) {
      // Redirect to clean noVNC path with HttpOnly cookie so token leaves browser URL bar.
      const remainingSec = Math.max(1, Math.floor((expiresAtMs - Date.now()) / 1000));
      res.writeHead(302, {
        location: '/vnc.html?autoconnect=1&resize=scale&path=websockify',
        'set-cookie': `muse_novnc_session=${sessionCookie}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${remainingSec}`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end();
      return;
    }

    const fwdHeaders = { ...req.headers, host: `127.0.0.1:${upstreamPort}`, connection: 'close' };
    delete fwdHeaders['keep-alive'];
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: upstreamPort,
        method: req.method,
        path: `${url.pathname}${url.search}`,
        headers: fwdHeaders,
        agent: false,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, {
          ...proxyRes.headers,
          'cache-control': 'no-store',
          'x-frame-options': 'DENY',
        });
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('noVNC backend unavailable');
      }
    });
    req.pipe(proxyReq);
  });

  server.on('upgrade', (req, clientSocket, head) => {
    const auth = authorizeRequest(req, { allowQueryToken: false });
    if (!auth.ok || !isAllowedWsOrigin(req)) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(upstreamPort, '127.0.0.1', () => {
      const hdrs = [`GET ${req.url || '/websockify'} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        if (k.toLowerCase() === 'host') hdrs.push(`Host: 127.0.0.1:${upstreamPort}`);
        else hdrs.push(`${k}: ${v}`);
      }
      hdrs.push('', '');
      upstream.write(hdrs.join('\r\n'));
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    activeSockets.add(clientSocket);
    activeSockets.add(upstream);
    const cleanup = () => {
      activeSockets.delete(clientSocket);
      activeSockets.delete(upstream);
      clientSocket.destroy();
      upstream.destroy();
    };
    upstream.on('error', cleanup);
    upstream.on('close', cleanup);
    clientSocket.on('error', cleanup);
    clientSocket.on('close', cleanup);
  });

  const stop = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(ttlTimer);
    for (const sock of activeSockets) sock.destroy();
    activeSockets.clear();
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(() => resolve()));
  };

  const ttlTimer = setTimeout(() => {
    stop().then(() => {
      if (typeof onExpire === 'function') onExpire();
    }).catch(() => {});
  }, ttlSeconds * 1000);
  if (typeof ttlTimer.unref === 'function') ttlTimer.unref();

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '0.0.0.0', () => {
      resolve({
        token: oneTimeToken,
        expiresAt: new Date(expiresAtMs).toISOString(),
        stop,
      });
    });
  });
}
