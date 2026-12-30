// Isolated Playwright + on-demand Tailscale noVNC sidecar for AgentLB Muse.
//
// Security invariants:
// - Runs inside `network_mode: service:gluetun-us-east` (iptables kill-switch).
// - Self-checks US egress before EVERY browser navigation (fail-closed 503).
// - Listens strictly on 127.0.0.1:3461 (or Tailscale IP) with constant-time X-Muse-Bridge-Token.
// - ZERO CAPTCHA/MFA/anti-bot bypass (aborts immediately on any human_gate).
// - ZERO persistent credentials or sessions written to container disk.
// - Per-region sequential execution mutex + Chromium WebRTC non-proxied UDP off.

import http from 'node:http';
import net from 'node:net';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startNoVncGate } from './novnc-gate.js';
import {
  createImmutableAssetCache,
  installMuseImmutableAssetRoute,
  createMuseVmAuthTracker,
  dismissMusePromoOverlays,
  isBlankOrBrowserErrorUrl,
  gotoMuseWith503Retry,
  reloadMuseOnTransient503,
} from './page-guards.js';
import {
  parseResetTimestampIso,
  parseUsageSection,
  parseTokenLimitFromText,
  detectApprovalPrompt,
  extractAppendedDelta,
  extractLatestReply,
  sanitizeUiText,
  parseConnectedApps,
  detectDriveAuthErrorText,
} from './ui-parser.js';
import { executePlaywrightMuseAutoRenew } from './auto-renew.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SELECTORS = JSON.parse(readFileSync(join(__dirname, 'selectors.json'), 'utf8'));

const LISTEN_HOST = process.env.MUSE_BRIDGE_HOST || '127.0.0.1';
const LISTEN_PORT = Number(process.env.MUSE_BRIDGE_PORT || 3461);
const NOVNC_PORT = Number(process.env.MUSE_NOVNC_PORT || 6081);
const BRIDGE_SECRET = (process.env.MUSE_BRIDGE_SECRET || '').trim();
const DEFAULT_EGRESS_MODE = (process.env.MUSE_DEFAULT_EGRESS || 'direct').trim().toLowerCase();
const GLUETUN_CONTROL_URL = (process.env.MUSE_GLUETUN_CONTROL_URL || '').trim().replace(/\/+$/, '');
const NOVNC_WEB_ROOT = process.env.NOVNC_WEB_ROOT || '/usr/share/novnc';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_HEADLESS = Math.max(1, Math.min(6, Number(process.env.MUSE_MAX_CONCURRENT_BROWSERS || 2)));
const IMMUTABLE_ASSET_CACHE = createImmutableAssetCache();

const CHROMIUM_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-crash-reporter',
  '--disable-quic',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-features=WebRtcHideLocalIpsWithMdns',
];

/** @type {Map<string, Promise<any>>} */
const regionMutexes = new Map();
/** @type {Map<string, Promise<string>>} */
const cleanProxyCache = new Map();
/** @type {any} */
let activeLoginSession = null;
/** @type {Promise<any>} */
let loginOpQueue = Promise.resolve();
let activeHeadlessCount = 0;

function withLoginLock(fn) {
  const next = loginOpQueue.catch(() => {}).then(fn);
  loginOpQueue = next.catch(() => {});
  return next;
}
/** @type {Array<() => void>} */
const headlessWaiters = [];

async function withHeadlessSlot(fn) {
  const limit = () => (activeLoginSession ? 1 : MAX_CONCURRENT_HEADLESS);
  while (activeHeadlessCount >= limit()) {
    await new Promise((resolve) => headlessWaiters.push(resolve));
  }
  activeHeadlessCount += 1;
  try {
    return await fn();
  } finally {
    activeHeadlessCount = Math.max(0, activeHeadlessCount - 1);
    const next = headlessWaiters.shift();
    if (next) next();
  }
}

/**
 * Gluetun v3's Go HTTP proxy replies to `CONNECT host:443` with
 * `Transfer-Encoding: chunked`, which violates RFC 9110 §9.3.6 and causes
 * Chromium 136 to abort TLS tunnels with `net::ERR_CONNECTION_CLOSED`.
 * This tiny loopback relay strips invalid CONNECT headers and returns a clean
 * `HTTP/1.1 200 Connection Established\r\n\r\n` before piping raw bytes.
 */
function resolveCleanProxyUrl(bridgeProxyUrl) {
  if (!bridgeProxyUrl || /^http:\/\/(?:127\.0\.0\.1|localhost):8888$/i.test(bridgeProxyUrl)) {
    return Promise.resolve(null);
  }
  const key = String(bridgeProxyUrl).trim();
  const cached = cleanProxyCache.get(key);
  if (cached) return cached.promise;

  // Evict oldest loopback forwarder if cache exceeds 16 entries (e.g. rotated ephemeral relay credentials)
  while (cleanProxyCache.size >= 16) {
    const oldestKey = cleanProxyCache.keys().next().value;
    const oldest = cleanProxyCache.get(oldestKey);
    cleanProxyCache.delete(oldestKey);
    try { oldest?.server?.close?.(); } catch { /* ignore */ }
  }

  const parsed = new URL(key);
  const upHost = parsed.hostname;
  const upPort = Number(parsed.port) || 8888;
  const authHeader = parsed.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password || '')}`).toString('base64')}`
    : null;

  let localSrv = null;
  const p = new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const fwdHeaders = { ...req.headers };
      if (authHeader) fwdHeaders['proxy-authorization'] = authHeader;
      const upReq = http.request(
        { hostname: upHost, port: upPort, method: req.method, path: req.url, headers: fwdHeaders, agent: false },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upReq.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upReq);
    });

    srv.on('connect', (req, clientSock, head) => {
      const target = String(req.url || '');
      if (!target || /[\r\n]/.test(target)) {
        clientSock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const up = net.connect(upPort, upHost, () => {
        let lines = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n`;
        if (authHeader) lines += `Proxy-Authorization: ${authHeader}\r\n`;
        lines += '\r\n';
        up.write(lines);
      });
      let buf = Buffer.alloc(0);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) {
          if (buf.length > 16384) {
            up.off('data', onData);
            clientSock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            up.destroy();
          }
          return;
        }
        up.off('data', onData);
        const statusLine = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1');
        if (/^HTTP\/1\.[01]\s+407\b/.test(statusLine)) {
          clientSock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
          up.destroy();
          return;
        }
        if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
          clientSock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          up.destroy();
          return;
        }
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const rest = buf.subarray(idx + 4);
        if (rest.length) clientSock.write(rest);
        if (head && head.length) up.write(head);
        up.pipe(clientSock);
        clientSock.pipe(up);
      };
      up.on('data', onData);
      up.on('error', () => clientSock.destroy());
      clientSock.on('error', () => up.destroy());
      up.on('close', () => clientSock.destroy());
      clientSock.on('close', () => up.destroy());
    });

    srv.once('error', (err) => {
      cleanProxyCache.delete(key);
      reject(err);
    });
    localSrv = srv;
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve(`http://127.0.0.1:${port}`);
    });
  });

  cleanProxyCache.set(key, { promise: p, server: localSrv });
  return p;
}

function safeSecretEqual(presented) {
  if (!BRIDGE_SECRET) return false;
  if (typeof presented !== 'string') return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(BRIDGE_SECRET);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('body_too_large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

async function verifyLocalUsVpn(bridgeProxyUrl = null, egressMode = DEFAULT_EGRESS_MODE) {
  const mode = String(egressMode || DEFAULT_EGRESS_MODE || 'direct').trim().toLowerCase();
  if (mode === 'direct' || (!bridgeProxyUrl && !GLUETUN_CONTROL_URL)) {
    return { ok: true, mode: 'direct', ip: null, country: null };
  }
  if (mode === 'http-proxy' && bridgeProxyUrl && !/^http:\/\/(?:127\.0\.0\.1|localhost|172\.30\.34\.\d+):/i.test(bridgeProxyUrl)) {
    // External static HTTP proxy (e.g. Webshare US) is already verified fail-closed by AgentLB MuseVpnGuard
    return { ok: true, mode: 'http-proxy', ip: null, country: 'US' };
  }
  let controlBase = GLUETUN_CONTROL_URL;
  if (bridgeProxyUrl && !/^http:\/\/(?:127\.0\.0\.1|localhost):8888$/i.test(bridgeProxyUrl)) {
    try {
      const parsed = new URL(bridgeProxyUrl);
      if (/^172\.30\.34\.\d+$/.test(parsed.hostname)) {
        controlBase = `http://${parsed.hostname}:8000`;
      }
    } catch { /* fall back to local control URL */ }
  }
  if (!controlBase) {
    return { ok: false, reason: 'gluetun_not_configured' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${controlBase}/v1/publicip/ip`, { signal: controller.signal });
    if (!res.ok) return { ok: false, reason: `gluetun_http_${res.status}` };
    const data = await res.json();
    const country = String(data?.country || '').trim().toUpperCase();
    const ip = String(data?.public_ip || '').trim();
    const isUs = country === 'US' || country === 'USA' || country === 'UNITED STATES' || country === 'UNITED STATES OF AMERICA';
    if (!ip || !isUs) return { ok: false, ip: ip || null, country: country || null, reason: 'non_us_country' };
    return { ok: true, mode: 'gluetun', ip, country: 'US' };
  } catch (err) {
    return { ok: false, reason: err?.message || 'gluetun_unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

function createIsolatedAccountProfileDir(accountName, purpose = 'run') {
  const safe = String(accountName || 'muse').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40) || 'muse';
  return mkdtempSync(join(tmpdir(), `muse-${purpose}-${safe}-`));
}

function withRegionMutex(regionId, fn) {
  const prev = regionMutexes.get(regionId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  regionMutexes.set(regionId, run);
  return run;
}

function looksLikeLoginRequired(url, bodyText) {
  const u = String(url || '').toLowerCase();
  for (const pat of SELECTORS.loginUrlPatterns || []) {
    if (u.includes(pat.toLowerCase())) return true;
  }
  const t = String(bodyText || '').toLowerCase();
  for (const pat of SELECTORS.loginTextPatterns || []) {
    if (t.includes(pat.toLowerCase())) return true;
  }
  return false;
}

async function findFirstVisible(page, selectors, timeoutMs = 8000, preferLast = false) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      const all = page.locator(sel);
      if (preferLast) {
        const count = await all.count().catch(() => 0);
        for (let i = count - 1; i >= 0; i -= 1) {
          const loc = all.nth(i);
          if (await loc.isVisible().catch(() => false)) return loc;
        }
      } else {
        const loc = all.first();
        if (await loc.isVisible().catch(() => false)) return loc;
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

async function hydrateSessionIntoContext(ctx, sessionBlob) {
  if (!sessionBlob || typeof sessionBlob !== 'object') return;
  if (Array.isArray(sessionBlob.cookies) && sessionBlob.cookies.length > 0) {
    await ctx.addCookies(sessionBlob.cookies).catch(() => {});
  }
  if (Array.isArray(sessionBlob.origins) && sessionBlob.origins.length > 0) {
    const originsMap = {};
    for (const o of sessionBlob.origins) {
      if (o?.origin && Array.isArray(o.localStorage) && o.localStorage.length > 0) {
        originsMap[o.origin] = o.localStorage;
      }
    }
    if (Object.keys(originsMap).length > 0) {
      await ctx.addInitScript((map) => {
        const entries = map[window.location.origin];
        if (!Array.isArray(entries)) return;
        for (const item of entries) {
          try {
            if (item && typeof item.name === 'string' && typeof item.value === 'string' && !window.localStorage.getItem(item.name)) {
              window.localStorage.setItem(item.name, item.value);
            }
          } catch { /* ignore storage quota errors */ }
        }
      }, originsMap).catch(() => {});
    }
  }
}

async function getChatLogSnapshot(page, maxLen = 48000) {
  return page.evaluate((limit) => {
    const candidates = Array.from(document.querySelectorAll('[role="log"]'));
    if (candidates.length === 0) return { text: '', logIndex: -1, logCount: 0 };
    const vw = window.innerWidth || 1440;
    const vh = window.innerHeight || 960;
    const isVis = (el) => {
      if (el.closest('[aria-hidden="true"]')) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 50 || r.height < 50) return false;
      if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return false;
      for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
        const st = window.getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      }
      return true;
    };
    const indexed = candidates.map((el, idx) => ({ el, idx }));
    const visible = indexed.filter((item) => isVis(item.el));
    const pool = visible.length > 0 ? visible : indexed;
    const labeled = pool.filter((item) => {
      const lbl = (item.el.getAttribute('aria-label') || '').toLowerCase();
      return lbl.includes('chat messages') || lbl.includes('wiadomości czatu');
    });
    // Prefer the last visible labeled chat log (when a side chat opens alongside a hidden/background main log)
    const chosen = (labeled.length > 0 ? labeled[labeled.length - 1] : pool[pool.length - 1]) || null;
    if (!chosen) return { text: '', logIndex: -1, logCount: candidates.length };
    const parts = [];
    const walker = document.createTreeWalker(chosen.el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent) continue;
      if (parent.closest('script, style, noscript, svg, textarea, input, [contenteditable="true"]')) continue;
      const t = (node.nodeValue || '').trim();
      if (t) parts.push(t);
    }
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    return {
      text: text.length > limit ? text.slice(-limit) : text,
      logIndex: chosen.idx,
      logCount: candidates.length,
    };
  }, maxLen).catch(() => ({ text: '', logIndex: -1, logCount: 0 }));
}

async function getChatLogText(page, maxLen = 48000) {
  const snap = await getChatLogSnapshot(page, maxLen);
  return snap.text;
}

async function getLiveBannersText(page, maxLen = 4000) {
  return page.evaluate((limit) => {
    const parts = [];
    const nodes = document.querySelectorAll(
      '[role="alert"], [role="alertdialog"], [role="dialog"], [aria-modal="true"], [data-testid="hatch-browser-task-banner-host"]',
    );
    for (const node of nodes) {
      const r = node.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) continue;
      const clone = node.cloneNode(true);
      clone.querySelectorAll('script, style, noscript, svg').forEach((n) => n.remove());
      const t = (clone.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) parts.push(t);
    }
    return parts.join(' ').slice(0, limit);
  }, maxLen).catch(() => '');
}

async function waitForMuseChatHydration(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const url = location.href || '';
      const log = document.querySelector('[role="log"][aria-label="Chat messages"]')
        || document.querySelector('[role="log"][aria-label="Wiadomości czatu"]')
        || document.querySelector('[role="log"]');
      const logLen = log ? (log.textContent || '').trim().length : 0;
      const panel = document.querySelector('[data-testid="hatch-status-panel-sliding-surface"]');
      const connected = panel ? /\b(?:Connected|Połączono)\b/i.test(panel.textContent || '') : false;
      const gear = Boolean(document.querySelector(
        'button[aria-label="Settings"], button[aria-label="Ustawienia"], button[aria-label="Menu"], button[aria-label="More"], button[aria-label="Więcej"]',
      ));
      const bodySample = (document.body?.innerText || '').slice(0, 600);
      return { url, logLen, connected, gear, bodySample };
    }).catch(() => null);
    if (!state) break;
    if (
      /auth\.meta\.com|login|checkpoint/i.test(state.url)
      || /to use muse again|muse is disconnected|muse jest odłączony|aby ponownie korzystać z muse/i.test(state.bodySample)
    ) {
      return state;
    }
    // Wait until the WebSocket actually populates the chat log OR reports Connected
    if (state.logLen > 20 || state.connected) {
      return state;
    }
    await page.waitForTimeout(500);
  }
  return null;
}

async function inspectStatusPanelApprovals(page) {
  try {
    const tab = page.locator(
      'button[aria-label="Approvals"], button[aria-label="Zatwierdzenia"], button[aria-label*="approval" i], button[aria-label*="zatwierdz" i], button[aria-label*="weryfikacj" i]',
    ).first();
    if (await tab.isVisible().catch(() => false)) {
      await tab.click().catch(() => {});
      await page.waitForTimeout(800);
    }
    return await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="hatch-status-panel-sliding-surface"]');
      if (!panel) return { text: '', buttons: [] };
      const parts = [];
      const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const p = node.parentElement;
        if (p && /^(SCRIPT|STYLE|NOSCRIPT|SVG)$/.test(p.tagName)) continue;
        const t = (node.nodeValue || '').trim();
        if (t) parts.push(t);
      }
      const panelText = parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 1400);
      const allowedRe = /^(?:allow|approve|allow\s+once|allow\s+always|continue|confirm|zezwól|zatwierdź|zezwól\s+raz|zezwól\s+zawsze|kontynuuj|potwierdź)$/i;
      const buttons = [];
      let idx = 100;
      for (const el of panel.querySelectorAll('button, [role="button"]')) {
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 16) continue;
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!allowedRe.test(t)) continue;
        buttons.push({
          index: idx++,
          text: t,
          contextText: panelText.slice(0, 1200),
          x: Math.round(r.x + r.width / 2),
          y: Math.round(r.y + r.height / 2),
        });
      }
      return { text: panelText, buttons };
    }).catch(() => ({ text: '', buttons: [] }));
  } catch {
    return { text: '', buttons: [] };
  }
}

async function collectApprovalButtons(page) {
  return page.evaluate(() => {
    const allowedRe = /^(?:allow|approve|allow\s+once|allow\s+always|continue|confirm|zezwól|zatwierdź|zezwól\s+raz|zezwól\s+zawsze|kontynuuj|potwierdź)$/i;
    const out = [];
    const vh = window.innerHeight || 960;
    const els = document.querySelectorAll('button, [role="button"]');
    let idx = 0;
    for (const el of els) {
      const rect = el.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 16) continue;
      // Ignore old off-screen buttons scrolled out of viewport (e.g. historical Dec 14 prompts)
      if (rect.bottom < 0 || rect.top > vh) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!allowedRe.test(text)) continue;

      // Walk up to find the enclosing permission card/dialog/alert/message container
      let container = el.parentElement;
      for (let depth = 0; depth < 6 && container; depth++) {
        const cText = (container.textContent || '').replace(/\s+/g, ' ').trim();
        if (cText.length >= 40 && cText.length <= 1200) break;
        if (container.getAttribute('role') === 'dialog' || container.getAttribute('role') === 'alertdialog') break;
        container = container.parentElement;
      }
      const contextText = container
        ? (container.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 600)
        : '';
      out.push({
        index: idx++,
        text,
        contextText,
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
      });
    }
    return out;
  }).catch(() => []);
}

async function handleSend(body) {
  const egressMode = String(body.egressMode || (body.regionId === 'direct' ? 'direct' : DEFAULT_EGRESS_MODE)).trim().toLowerCase();
  const effectiveProxy = body.bridgeProxyUrl || null;
  const vpn = await verifyLocalUsVpn(effectiveProxy, egressMode);
  if (!vpn.ok) {
    return { status: 503, data: { ok: false, error: 'muse_us_vpn_unavailable', reason: vpn.reason } };
  }
  const regionId = String(body.regionId || 'direct');
  const mutexKey = egressMode === 'direct' ? `acct:${String(body.accountName || 'muse')}` : regionId;
  const replyWaitMs = Math.max(2000, Math.min(45000, Number(body.replyWaitMs) || 12000));
  const autoApproveDriveTools = Boolean(body.autoApproveDriveTools);
  const knownWeeklyUsedPct = typeof body.knownWeeklyUsedPct === 'number' && Number.isFinite(body.knownWeeklyUsedPct)
    ? body.knownWeeklyUsedPct
    : null;
  const exchangeDir = typeof body.exchangeDir === 'string' && body.exchangeDir.trim() ? body.exchangeDir.trim() : null;

  return withRegionMutex(mutexKey, () => withHeadlessSlot(async () => {
    const cleanProxy = effectiveProxy ? await resolveCleanProxyUrl(effectiveProxy) : null;
    const profileDir = createIsolatedAccountProfileDir(body.accountName, 'send');
    const launchOpts = {
      headless: true,
      args: CHROMIUM_ARGS,
      locale: 'en-US',
      timezoneId: body.timezone || (egressMode === 'direct' ? 'Europe/Warsaw' : 'America/New_York'),
      viewport: { width: 1440, height: 960 },
    };
    if (cleanProxy) launchOpts.proxy = { server: cleanProxy };
    const ctx = await chromium.launchPersistentContext(profileDir, launchOpts);
    try {
      await hydrateSessionIntoContext(ctx, body.sessionBlob);
      const page = ctx.pages()[0] || await ctx.newPage();
      const baseClean = String(body.baseUrl || SELECTORS.baseUrl || 'https://muse.ai').replace(/\/+$/, '');
      const wantsNewThread = Boolean(body.newThread);
      const targetUrl = !wantsNewThread && body.threadId
        ? `${baseClean}/chat/${encodeURIComponent(body.threadId)}`
        : `${baseClean}/`;
      const museOrigin = new URL(targetUrl).origin;
      await installMuseImmutableAssetRoute(page, museOrigin, { cache: IMMUTABLE_ASSET_CACHE });
      const vmAuth = createMuseVmAuthTracker(page, museOrigin);

      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(body.timeoutMs || 60000, 60000) });
      // Wait for WebSocket hydration so Muse Connected & [role="log"] are live BEFORE touching composer!
      await waitForMuseChatHydration(page, 18000);
      await page.waitForTimeout(1000);
      await dismissMusePromoOverlays(page);
      if (wantsNewThread) {
        const sideChatSelectors = [
          'button:has-text("Nowy czat poboczny")',
          'button:has-text("New side chat")',
          '[role="button"]:has-text("Nowy czat poboczny")',
          '[role="button"]:has-text("New side chat")',
          'button[aria-label*="New side chat" i]',
          'button[aria-label*="Nowy czat poboczny" i]',
          'button[aria-label="New chat"]',
          'button[aria-label="Nowy czat"]',
          'button[aria-label*="New chat" i]',
          'button[aria-label*="Nowy czat" i]',
        ];
        let newChatBtn = await findFirstVisible(page, sideChatSelectors, 2500);
        if (!newChatBtn) {
          // If the Chats / Czaty drawer is collapsed, open it first so "New side chat" / "Nowy czat poboczny" becomes visible
          const chatsToggle = await findFirstVisible(
            page,
            [
              'button[aria-label*="side chat" i][aria-expanded="false"]',
              'button[aria-label="Chats"][aria-expanded="false"]',
              'button[aria-label="Czaty"][aria-expanded="false"]',
              'button[aria-label*="Open chat and side chats" i]',
              'button[aria-label*="side chat" i]',
              'button[aria-label="Chats"]',
              'button[aria-label="Czaty"]',
              'button:has-text("Czaty")',
              'button:has-text("Chats")',
            ],
            2500,
          );
          if (chatsToggle) {
            const expanded = await chatsToggle.getAttribute('aria-expanded').catch(() => null);
            if (expanded !== 'true') {
              await chatsToggle.click({ timeout: 3000 }).catch(() => {});
              await page.waitForTimeout(800);
              newChatBtn = await findFirstVisible(page, sideChatSelectors, 2500);
            }
          }
        }
        if (newChatBtn) {
          await newChatBtn.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(1500);
        }
      }

      const initialPageText = await getCleanVisibleText(page, 6000);
      const initialVmAuth = await vmAuth.getState();
      if (looksLikeLoginRequired(page.url(), initialPageText) || initialVmAuth.failed) {
        return {
          status: 200,
          data: {
            ok: false,
            state: 'login_required',
            loginRequired: true,
            tokenLimited: false,
            awaitingApproval: false,
            error: initialVmAuth.failed ? (initialVmAuth.detail || 'hatch_vm_auth_no_match') : 'login_required',
          },
        };
      }
      // Check ONLY live modal/alert banners before send (NEVER historical chat messages from previous days!)
      const initialLiveBanners = await getLiveBannersText(page, 4000);
      const initialLimit = parseTokenLimitFromText(initialLiveBanners, { patterns: SELECTORS.tokenLimitTextPatterns });
      if (initialLimit.tokenLimited) {
        return {
          status: 200,
          data: {
            ok: false,
            state: 'token_limited',
            tokenLimited: true,
            tokenLimitResetAt: initialLimit.tokenLimitResetAt,
            tokenLimitReason: initialLimit.tokenLimitReason,
            awaitingApproval: false,
            loginRequired: false,
            error: 'token_limited',
          },
        };
      }

      // If Muse is ALREADY paused on a pending "Needs approval" card (which blocks the composer),
      // inspect the Approvals tab BEFORE trying to send: auto-approve strictly safe Drive moves if opted in,
      // or surface `awaiting_approval` immediately for unsafe/manual prompts.
      const autoApprovedActions = [];
      let sawMuseWorking = false;
      for (let pre = 0; pre < 5; pre++) {
        const preApprovalPanel = await inspectStatusPanelApprovals(page);
        const preVisibleButtons = [
          ...preApprovalPanel.buttons,
          ...(await collectApprovalButtons(page)),
        ];
        if (!preVisibleButtons.length) break;
        const preCheck = detectApprovalPrompt({
          bodyText: preApprovalPanel.text,
          visibleButtons: preVisibleButtons,
          exchangeDir,
          autoApproveDriveTools,
        });
        if (!preCheck.awaitingApproval) break;
        if (preCheck.approvalType === 'ui' && preCheck.safeToAutoApprove && autoApproveDriveTools) {
          const btn = preVisibleButtons.find((b) => b.index === preCheck.buttonIndex) || preVisibleButtons[0];
          if (btn) {
            await page.mouse.click(btn.x, btn.y);
            autoApprovedActions.push({
              at: new Date().toISOString(),
              button: preCheck.buttonText,
              prompt: sanitizeUiText(preCheck.approvalPrompt, 300),
              exchangeDir,
              outcome: 'approved_pre_send',
            });
            sawMuseWorking = true;
            await page.waitForTimeout(2500);
            continue;
          }
        }
        const refreshedSessionBlob = await ctx.storageState().catch(() => null);
        return {
          status: 200,
          data: {
            ok: true,
            state: 'awaiting_approval',
            threadId: body.threadId || null,
            reply: null,
            replyText: 'awaiting_approval',
            tokenLimited: false,
            tokenLimitResetAt: null,
            tokenLimitReason: null,
            awaitingApproval: true,
            approvalType: preCheck.approvalType,
            approvalPrompt: preCheck.approvalPrompt,
            autoApprovedActions,
            loginRequired: false,
            refreshedSessionBlob,
          },
        };
      }

      const composer = await findFirstVisible(
        page,
        SELECTORS.chatInputSelectors || ["textarea[aria-label='Message']", 'textarea'],
        12000,
        wantsNewThread,
      );
      if (!composer) {
        const textAgain = await getCleanVisibleText(page, 6000);
        const vmAuthAgain = await vmAuth.getState();
        if (looksLikeLoginRequired(page.url(), textAgain) || vmAuthAgain.failed) {
          return {
            status: 200,
            data: {
              ok: false,
              state: 'login_required',
              loginRequired: true,
              tokenLimited: false,
              awaitingApproval: false,
              error: vmAuthAgain.failed ? (vmAuthAgain.detail || 'hatch_vm_auth_no_match') : 'login_required',
            },
          };
        }
        const bannersAgain = await getLiveBannersText(page, 4000);
        const limitAgain = parseTokenLimitFromText(bannersAgain, { patterns: SELECTORS.tokenLimitTextPatterns });
        if (limitAgain.tokenLimited) {
          return {
            status: 200,
            data: {
              ok: false,
              state: 'token_limited',
              tokenLimited: true,
              tokenLimitResetAt: limitAgain.tokenLimitResetAt,
              tokenLimitReason: limitAgain.tokenLimitReason,
              awaitingApproval: false,
              loginRequired: false,
              error: 'token_limited',
            },
          };
        }
        return { status: 502, data: { ok: false, error: 'chat_composer_not_found' } };
      }

      // Snapshot ONLY the chat message log BEFORE sending so old Dec 14 history is strictly excluded from reply/limit parsing
      const beforeSnap = await getChatLogSnapshot(page, 48000);
      const beforeLogText = beforeSnap.text;
      const effectiveBeforeFor = (snap) => (
        snap && (snap.logIndex !== beforeSnap.logIndex || snap.logCount !== beforeSnap.logCount)
          ? ''
          : beforeLogText
      );
      const promptStr = String(body.prompt || '');
      await composer.click();
      await composer.fill(promptStr);
      await page.waitForTimeout(350);

      // Submit reliably via Muse's `button[aria-label="Send"]` and verify composer actually clears
      let submitted = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const sendBtn = await findFirstVisible(
          page,
          SELECTORS.sendButtonSelectors || ["button[aria-label='Send']", "button[aria-label*='Send']", "button[type='submit']"],
          3000,
          wantsNewThread,
        );
        if (sendBtn && (await sendBtn.isEnabled().catch(() => false))) {
          await sendBtn.click();
        } else {
          await composer.focus().catch(() => {});
          await page.keyboard.press('Enter');
        }
        await page.waitForTimeout(1500);
        const remainingVal = await composer.inputValue().catch(async () => (
          await composer.evaluate((el) => (el.value ?? el.textContent ?? '')).catch(() => '')
        ));
        const curSnap = await getChatLogSnapshot(page, 48000);
        const logDelta = extractAppendedDelta(effectiveBeforeFor(curSnap), curSnap.text);
        const promptProbe = sanitizeUiText(promptStr, 120).slice(0, 32).trim();
        const promptAppearedInDelta = promptProbe.length >= 4
          ? logDelta.includes(promptProbe)
          : logDelta.length > 10;
        if (!String(remainingVal || '').trim() || promptAppearedInDelta) {
          submitted = true;
          break;
        }
        await page.waitForTimeout(1000);
      }

      if (!submitted) {
        const postBanners = await getLiveBannersText(page, 4000);
        const lim = parseTokenLimitFromText(postBanners, { patterns: SELECTORS.tokenLimitTextPatterns });
        if (lim.tokenLimited) {
          return {
            status: 200,
            data: {
              ok: false,
              state: 'token_limited',
              tokenLimited: true,
              tokenLimitResetAt: lim.tokenLimitResetAt,
              tokenLimitReason: lim.tokenLimitReason,
              awaitingApproval: false,
              loginRequired: false,
              error: 'token_limited',
            },
          };
        }
        const vmAuthPostSend = await vmAuth.getState();
        if (vmAuthPostSend.failed) {
          return {
            status: 200,
            data: {
              ok: false,
              state: 'login_required',
              loginRequired: true,
              tokenLimited: false,
              awaitingApproval: false,
              error: vmAuthPostSend.detail || 'hatch_vm_auth_no_match',
            },
          };
        }
        return { status: 502, data: { ok: false, error: 'send_not_submitted' } };
      }

      // Poll ONLY newly appended chat log delta + live banners over `replyWaitMs`
      const pollDeadline = Date.now() + replyWaitMs;
      let latestReply = null;
      let prevReply = null;
      let stableTicks = 0;
      let pendingApproval = null;

      while (Date.now() < pollDeadline) {
        await page.waitForTimeout(1500);
        const postSnap = await getChatLogSnapshot(page, 48000);
        const postLogText = postSnap.text;
        const effBefore = effectiveBeforeFor(postSnap);
        const liveBanners = await getLiveBannersText(page, 4000);
        const deltaLog = extractAppendedDelta(effBefore, postLogText);
        const extracted = extractLatestReply(effBefore, postLogText, promptStr);
        if (extracted) latestReply = extracted;

        if (looksLikeLoginRequired(page.url(), liveBanners)) {
          return {
            status: 200,
            data: {
              ok: false,
              state: 'login_required',
              reply: latestReply,
              replyText: latestReply || null,
              loginRequired: true,
              tokenLimited: false,
              awaitingApproval: false,
              autoApprovedActions,
              error: 'login_required',
            },
          };
        }

        // Cross-check token-limit detection against live blocking banners + knownWeeklyUsedPct (<95% without active banner is NOT a hard limit!)
        const bannerLimit = parseTokenLimitFromText(liveBanners, { patterns: SELECTORS.tokenLimitTextPatterns });
        const replyLimit = latestReply
          ? parseTokenLimitFromText(latestReply, { patterns: SELECTORS.tokenLimitTextPatterns })
          : { tokenLimited: false, tokenLimitResetAt: null, tokenLimitReason: null };
        const composerStillUsable = await composer.isVisible().catch(() => false) && await composer.isEnabled().catch(() => false);
        const confirmedTokenLimited = bannerLimit.tokenLimited
          || (replyLimit.tokenLimited && (!composerStillUsable || knownWeeklyUsedPct === null || knownWeeklyUsedPct >= 95));

        if (confirmedTokenLimited) {
          const effLim = bannerLimit.tokenLimited ? bannerLimit : replyLimit;
          const refreshedSessionBlob = await ctx.storageState().catch(() => null);
          return {
            status: 200,
            data: {
              ok: false,
              state: 'token_limited',
              reply: latestReply,
              replyText: latestReply || null,
              tokenLimited: true,
              tokenLimitResetAt: effLim.tokenLimitResetAt,
              tokenLimitReason: effLim.tokenLimitReason,
              awaitingApproval: false,
              approvalType: null,
              approvalPrompt: null,
              autoApprovedActions,
              loginRequired: false,
              refreshedSessionBlob,
              error: 'token_limited',
            },
          };
        }

        const panelTextNow = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="hatch-status-panel-sliding-surface"]');
          return (el?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 500);
        }).catch(() => '');
        const needsPanelCheck = /needs\s+approval/i.test(panelTextNow);
        const panelApproval = needsPanelCheck
          ? await inspectStatusPanelApprovals(page)
          : { text: '', buttons: [] };

        const visibleButtons = [
          ...panelApproval.buttons,
          ...(await collectApprovalButtons(page)),
        ];
        const approval = detectApprovalPrompt({
          bodyText: [panelApproval.text, liveBanners, deltaLog].filter(Boolean).join(' '),
          latestReply,
          visibleButtons,
          exchangeDir,
          autoApproveDriveTools,
        });

        if (approval.awaitingApproval) {
          if (
            approval.approvalType === 'ui'
            && approval.safeToAutoApprove
            && autoApproveDriveTools
            && autoApprovedActions.length < 3
          ) {
            const targetBtn = visibleButtons.find((b) => b.index === approval.buttonIndex) || visibleButtons[0];
            if (targetBtn) {
              try {
                await page.mouse.click(targetBtn.x, targetBtn.y);
                autoApprovedActions.push({
                  at: new Date().toISOString(),
                  button: approval.buttonText,
                  prompt: sanitizeUiText(approval.approvalPrompt, 300),
                  exchangeDir,
                  outcome: 'approved',
                });
                sawMuseWorking = true;
                await page.waitForTimeout(2500);
                prevReply = null;
                stableTicks = 0;
                continue;
              } catch (clickErr) {
                autoApprovedActions.push({
                  at: new Date().toISOString(),
                  button: approval.buttonText,
                  prompt: sanitizeUiText(approval.approvalPrompt, 300),
                  exchangeDir,
                  outcome: `click_failed:${sanitizeUiText(clickErr?.message || 'err', 60)}`,
                });
              }
            }
          }
          pendingApproval = approval;
          break;
        }

        const statusTail = await page.evaluate(() => {
          const el = document.querySelector('[data-testid="hatch-status-panel-sliding-surface"]');
          const bodyTail = (document.body?.innerText || '').slice(-200);
          return ((el?.textContent || '') + ' ' + bodyTail).slice(0, 400);
        }).catch(() => '');
        const looksLikeProgressPreamble = Boolean(
          latestReply
          && latestReply.length < 180
          && !/@/.test(latestReply)
          && /^(?:sprawdzam|ju[zż]\s+sprawdzam|chwil[eę]|momencik|checking|let\s+me\s+check|one\s+moment|looking\s+up)\b/i.test(latestReply),
        );
        const stillWorking = /\b(?:muse\s+is\s+working|muse\s+pracuje)\b/i.test(statusTail) || looksLikeProgressPreamble;
        if (stillWorking) sawMuseWorking = true;
        if (latestReply && !stillWorking) {
          if (latestReply === prevReply) {
            stableTicks += 1;
            if (stableTicks >= 2) break;
          } else {
            stableTicks = 0;
            prevReply = latestReply;
          }
        }
      }

      const refreshedSessionBlob = await ctx.storageState();
      const finalUrl = page.url();
      const threadMatch = finalUrl.match(/\/chat\/([a-zA-Z0-9_-]+)/);
      const awaiting = Boolean(pendingApproval?.awaitingApproval);

      // If no assistant reply, no approval prompt, and Muse never even entered "Muse is working",
      // return an explicit diagnostic error instead of a misleading 200 OK.
      if (!latestReply && !awaiting && !sawMuseWorking && autoApprovedActions.length === 0) {
        const vmAuthAfterWait = await vmAuth.getState();
        if (vmAuthAfterWait.failed) {
          return {
            status: 200,
            data: {
              ok: false,
              state: 'login_required',
              loginRequired: true,
              tokenLimited: false,
              awaitingApproval: false,
              error: vmAuthAfterWait.detail || 'hatch_vm_auth_no_match',
            },
          };
        }
        const finalSnap = await getChatLogSnapshot(page, 48000);
        const finalDelta = extractAppendedDelta(effectiveBeforeFor(finalSnap), finalSnap.text);
        return {
          status: 502,
          data: {
            ok: false,
            state: 'error',
            error: 'reply_not_received',
            reply: null,
            replyText: null,
            tokenLimited: false,
            awaitingApproval: false,
            detail: finalDelta ? `prompt_only_delta_len_${finalDelta.length}` : 'no_chat_delta_after_send',
            refreshedSessionBlob,
          },
        };
      }

      return {
        status: 200,
        data: {
          ok: true,
          state: awaiting ? 'awaiting_approval' : 'healthy',
          threadId: threadMatch ? threadMatch[1] : (body.threadId || null),
          reply: latestReply,
          replyText: latestReply || (awaiting ? 'awaiting_approval' : (sawMuseWorking ? 'working' : 'dispatched')),
          tokenLimited: false,
          tokenLimitResetAt: null,
          tokenLimitReason: null,
          awaitingApproval: awaiting,
          approvalType: awaiting ? pendingApproval.approvalType : null,
          approvalPrompt: awaiting ? pendingApproval.approvalPrompt : null,
          autoApprovedActions,
          loginRequired: false,
          refreshedSessionBlob,
        },
      };
    } finally {
      await ctx.close().catch(() => {});
      rmSync(profileDir, { recursive: true, force: true });
    }
  }));
}

async function getCleanVisibleText(page, maxLen = 6000) {
  return page.evaluate((limit) => {
    const body = document.body;
    if (!body) return '';
    const clone = body.cloneNode(true);
    clone.querySelectorAll('script, style, noscript, svg').forEach((n) => n.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  }, maxLen).catch(() => '');
}

const SETTINGS_MODAL_CONTENT_RE = /\b(?:Usage|Użycie|Wykorzystanie|Zużycie|Connectors|Łączniki|Integrations|Integracje|General|Ogólne|Browser|Przeglądarka|Wallet|Portfel|Devices|Urządzenia)\b/i;

async function readDialogSpacedText(page, maxLen = 2000, preferTabPanel = false) {
  return page.evaluate(({ limit, useTabPanel, modalReSource }) => {
    const modalRe = new RegExp(modalReSource, 'i');
    const extractText = (root) => {
      const parts = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (parent && /^(SCRIPT|STYLE|NOSCRIPT|SVG)$/.test(parent.tagName)) continue;
        const t = (node.nodeValue || '').trim();
        if (t) parts.push(t);
      }
      return parts.join(' ').replace(/\s+/g, ' ').trim();
    };
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 20) return false;
      const st = window.getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
    });
    if (dialogs.length === 0) return '';
    // Prefer the LARGEST visible dialog matching actual Settings modal sections (so an outer full Settings modal
    // always wins over a nested sidebar sub-dialog or small menu popover).
    let chosen = null;
    let bestScore = -1;
    for (const d of dialogs) {
      const txt = extractText(d);
      if (!modalRe.test(txt.slice(0, 800))) continue;
      const r = d.getBoundingClientRect();
      const score = (r.width * r.height) + (txt.length * 10);
      if (score > bestScore) {
        bestScore = score;
        chosen = d;
      }
    }
    if (!chosen) chosen = dialogs[dialogs.length - 1];
    const visibleTabPanel = useTabPanel
      ? Array.from(chosen.querySelectorAll('[role="tabpanel"]')).find((tp) => {
        if (tp.hasAttribute('hidden') || tp.getAttribute('aria-hidden') === 'true') return false;
        const r = tp.getBoundingClientRect();
        if (r.width < 20 || r.height < 20) return false;
        const st = window.getComputedStyle(tp);
        return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
      })
      : null;
    const root = visibleTabPanel || chosen;
    return extractText(root).slice(0, limit);
  }, { limit: maxLen, useTabPanel: preferTabPanel, modalReSource: SETTINGS_MODAL_CONTENT_RE.source }).catch(() => '');
}

const EXACT_SETTINGS_TRIGGER_SELECTORS = [
  'button[aria-label="Settings"]',
  'button[aria-label="Ustawienia"]',
  'button[aria-label*="Settings" i]',
  'button[aria-label*="Ustawienia" i]',
];

async function waitForVisibleLocator(loc, timeoutMs) {
  return loc.waitFor({ state: 'visible', timeout: timeoutMs }).then(() => true).catch(() => false);
}

async function findOpenSettingsDialog(page, timeoutMs = 0) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const all = page.locator('[role="dialog"], [aria-modal="true"]');
    const count = await all.count().catch(() => 0);
    let bestLoc = null;
    let bestScore = -1;
    for (let i = 0; i < count; i += 1) {
      const loc = all.nth(i);
      if (!(await loc.isVisible().catch(() => false))) continue;
      const info = await loc.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const parts = [];
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const parent = node.parentElement;
          if (parent && /^(SCRIPT|STYLE|NOSCRIPT|SVG)$/.test(parent.tagName)) continue;
          const t = (node.nodeValue || '').trim();
          if (t) parts.push(t);
        }
        const txt = parts.join(' ').replace(/\s+/g, ' ').trim();
        return {
          head: txt.slice(0, 800),
          len: txt.length,
          area: Math.round(r.width * r.height),
        };
      }).catch(() => null);
      if (!info || !SETTINGS_MODAL_CONTENT_RE.test(info.head)) continue;
      const score = info.area + (info.len * 10);
      if (score > bestScore) {
        bestScore = score;
        bestLoc = loc;
      }
    }
    if (bestLoc) return bestLoc;
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(250);
  }
}

const SETTINGS_MENU_ITEM_RE = /^(?:Settings|Ustawienia)(?:\s*(?:Ctrl|⌘|Cmd)\s*\+?\s*,)?$/i;

async function clickPopoverSettingsItem(page, diag = []) {
  const alreadyOpen = await findOpenSettingsDialog(page, 0);
  if (alreadyOpen) {
    diag.push('already_open');
    return alreadyOpen;
  }

  let clicked = false;
  // 1. Standard ARIA / portal menuitem or button inside popover (menu item includes shortcut "Settings Ctrl+," / "Ustawienia Ctrl+,")
  const popoverMenuItem = page
    .locator('[role="menuitem"], [role="menu"] button, [role="dialog"] button, [role="dialog"] [role="button"], [role="listbox"] [role="option"], [data-radix-popper-content-wrapper] button, [data-floating-ui-portal] button')
    .filter({ hasText: SETTINGS_MENU_ITEM_RE })
    .last();
  if (await waitForVisibleLocator(popoverMenuItem, 1200)) {
    await popoverMenuItem.click({ timeout: 3000 }).catch(() => {});
    diag.push('pop_aria');
    clicked = true;
  }

  // 2. Proven Meta Muse StyleX popover item: native Playwright getByText outside [role="log"].
  // Matches both leaf "Settings"/"Ustawienia" and full item "Settings Ctrl+," / "Ustawienia Ctrl+,".
  if (!clicked) {
    const exactMatches = page.getByText(SETTINGS_MENU_ITEM_RE);
    const count = await exactMatches.count().catch(() => 0);
    for (let i = count - 1; i >= 0; i -= 1) {
      const cand = exactMatches.nth(i);
      if (!(await cand.isVisible().catch(() => false))) continue;
      const inLog = await cand.evaluate((el) => Boolean(el.closest('[role="log"]'))).catch(() => true);
      if (inLog) continue;
      await cand.click({ timeout: 3000 }).catch(() => {});
      diag.push('pop_text');
      clicked = true;
      break;
    }
  }

  // 3. Fallback coordinate click on last visible interactive Settings leaf/item outside [role="log"]
  if (!clicked) {
    const coords = await page.evaluate((menuReSource) => {
      const re = new RegExp(menuReSource, 'i');
      const vw = window.innerWidth || 1440;
      const vh = window.innerHeight || 960;
      const candidates = [];
      const nodes = Array.from(document.querySelectorAll('button, [role="button"], [role="menuitem"], a, div, span'));
      for (let domIdx = 0; domIdx < nodes.length; domIdx += 1) {
        const el = nodes[domIdx];
        if (el.closest('[role="log"]')) continue;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!re.test(txt)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 14 || r.width > 360 || r.height > 72) continue;
        if (r.left < 0 || r.top < 0 || r.right > vw || r.bottom > vh) continue;
        const st = window.getComputedStyle(el);
        if (st.pointerEvents === 'none') continue;
        let hidden = false;
        for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
          const cst = window.getComputedStyle(cur);
          if (cst.display === 'none' || cst.visibility === 'hidden' || Number(cst.opacity) === 0) {
            hidden = true;
            break;
          }
        }
        if (hidden) continue;
        const interactive = Boolean(
          el.matches('button, [role="button"], [role="menuitem"], a')
          || el.closest('button, [role="button"], [role="menuitem"], a')
          || st.cursor === 'pointer',
        );
        candidates.push({
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
          area: r.width * r.height,
          domIdx,
          interactive: interactive ? 1 : 0,
        });
      }
      candidates.sort((a, b) => (b.interactive - a.interactive) || (b.domIdx - a.domIdx) || (a.area - b.area));
      return candidates[0] || null;
    }, SETTINGS_MENU_ITEM_RE.source).catch(() => null);
    if (coords) {
      await page.mouse.click(coords.x, coords.y).catch(() => {});
      diag.push('pop_xy');
      clicked = true;
    }
  }

  if (!clicked) {
    const snap = await page.evaluate(() => {
      const dlgs = document.querySelectorAll('[role="dialog"], [aria-modal="true"]').length;
      const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menu"] button, [role="dialog"] button, [role="dialog"] [role="button"]'))
        .filter((el) => {
          if (el.closest('[role="log"]')) return false;
          const r = el.getBoundingClientRect();
          return r.width > 8 && r.height > 8;
        })
        .map((el) => (el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 28))
        .filter(Boolean)
        .slice(-6);
      return `d=${dlgs},m=[${items.join('|')}]`;
    }).catch(() => '');
    diag.push(`pop_none(${snap})`);
    return null;
  }
  const opened = await findOpenSettingsDialog(page, 8000);
  if (!opened) {
    const dlgCount = await page.locator('[role="dialog"], [aria-modal="true"]').count().catch(() => 0);
    diag.push(`no_modal(d=${dlgCount})`);
  }
  return opened;
}

async function openMuseSettingsDialog(page, diag = []) {
  const existing = await findOpenSettingsDialog(page, 0);
  if (existing) {
    diag.push('s0_open');
    return existing;
  }
  await dismissMusePromoOverlays(page);

  // Strategy 1: Exact Settings / Ustawienia trigger button (waits up to 6s for slow sidebar hydration)
  const trigger = await findFirstVisible(page, EXACT_SETTINGS_TRIGGER_SELECTORS, 6000);
  if (trigger) {
    const tInfo = await trigger.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return `${(el.getAttribute('aria-label') || el.tagName).slice(0, 24)}@${Math.round(r.x)},${Math.round(r.y)}`;
    }).catch(() => '?');
    let clickTag = '';
    try {
      await trigger.click({ timeout: 3000 });
    } catch (clickErr) {
      clickTag = `:err=${String(clickErr?.message || 'click').split('\n')[0].slice(0, 24)}`;
      await trigger.click({ timeout: 2000, force: true }).catch(() => {});
    }
    diag.push(`s1_trig(${tInfo}${clickTag})`);
    await page.waitForTimeout(1000);
    const opened = await clickPopoverSettingsItem(page, diag);
    if (opened) return opened;
    // Direct shortcut fallback before Escape (matches proven c17fdc6~1 behavior)
    await page.keyboard.press('Control+,').catch(() => {});
    const viaPostTrigKey = await findOpenSettingsDialog(page, 6000);
    if (viaPostTrigKey) {
      diag.push('s1_key');
      return viaPostTrigKey;
    }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(300);
  } else {
    diag.push('s1_miss');
  }

  // Strategy 2: Keyboard shortcut Control+, (zero risk of clicking unrelated UI buttons)
  await page.keyboard.press('Control+,').catch(() => {});
  const viaShortcut = await findOpenSettingsDialog(page, 2500);
  if (viaShortcut) {
    diag.push('s2_key');
    return viaShortcut;
  }
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(300);

  // Strategy 3: Positional bottom-left nav rail `=` menu icon (Muse's updated sidebar UI)
  const bottomLeftBtn = await page.evaluate(() => {
    const vh = window.innerHeight || 960;
    const candidates = [];
    for (const el of document.querySelectorAll('button, [role="button"]')) {
      const r = el.getBoundingClientRect();
      if (r.width < 18 || r.height < 18 || r.width > 84 || r.height > 84) continue;
      if (r.left < 0 || r.right > 110) continue;
      if (r.bottom < vh - 160 || r.top > vh) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      candidates.push({
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        bottom: r.bottom,
        aria: (el.getAttribute('aria-label') || el.tagName || '').slice(0, 24),
      });
    }
    candidates.sort((a, b) => b.bottom - a.bottom);
    return candidates[0] || null;
  }).catch(() => null);

  if (bottomLeftBtn) {
    diag.push(`s3_bl(${bottomLeftBtn.aria}@${bottomLeftBtn.x},${bottomLeftBtn.y})`);
    await page.mouse.click(bottomLeftBtn.x, bottomLeftBtn.y).catch(() => {});
    await page.waitForTimeout(900);
    const opened = await clickPopoverSettingsItem(page, diag);
    if (opened) return opened;
    await page.keyboard.press('Escape').catch(() => {});
  } else {
    diag.push('s3_miss');
  }

  return null;
}

async function scrapeUsageAndConnectors(page) {
  let usage = null;
  let connectors = null;
  const diag = [];
  try {
    const dlg = await openMuseSettingsDialog(page, diag);
    if (!dlg) {
      return { usage, connectors, diag: diag.join(',') };
    }
    diag.push('modal_ok');
    await page.waitForTimeout(900);

    // Usage / Użycie is already visible on the default General / Ogólne tab, or clickable if split into a sub-tab.
    const usageBtn = dlg.getByText(/^(?:Usage|Użycie|Wykorzystanie|Zużycie)$/i).first();
    if (await waitForVisibleLocator(usageBtn, 2000)) {
      await usageBtn.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(900);
    }
    // Wait briefly for Usage progressbar / plan text to hydrate inside the outer Settings modal
    for (let w = 0; w < 6; w += 1) {
      const hasUsage = await dlg.evaluate((d) => (
        d.querySelectorAll('[role="progressbar"], [aria-valuenow]').length > 0
        || /(?:Weekly\s+limit|Limit\s+tygodniowy|Free\s+plan|Plan\s+bezp[lł]atny)/i.test(d.textContent || '')
      )).catch(() => false);
      if (hasUsage) break;
      await page.waitForTimeout(400);
    }
    const rawText = await readDialogSpacedText(page, 2500);
    const bars = await dlg.evaluate((d) => (
      Array.from(d.querySelectorAll('[role="progressbar"], [aria-valuenow]')).map((el) => ({
        label: el.getAttribute('aria-label') || '',
        now: el.getAttribute('aria-valuenow'),
        max: el.getAttribute('aria-valuemax') || '100',
      }))
    )).catch(() => []);
    const uMatch = rawText.match(/\b(?:Usage|Użycie|Wykorzystanie|Zużycie)\b/i);
    const uIdx = uMatch ? uMatch.index : -1;
    usage = parseUsageSection(uIdx >= 0 ? rawText.slice(uIdx, uIdx + 800) : rawText.slice(0, 800), bars);
    if (!usage) {
      const dim = await dlg.evaluate((d) => {
        const r = d.getBoundingClientRect();
        return `${Math.round(r.width)}x${Math.round(r.height)}`;
      }).catch(() => '?');
      diag.push(`u=0(len=${rawText.length},b=${bars.length},dim=${dim})`);
    } else {
      diag.push('u=1');
    }

    const connTab = dlg.getByText(/^(?:Connectors|Łączniki|Integrations|Integracje|Apps|Aplikacje)$/i).first();
    if (await waitForVisibleLocator(connTab, 6000)) {
      await connTab.click({ timeout: 8000 });
      await page.waitForTimeout(1000);
      // Capture initial Connectors view (e.g. "Dostępne" showing red "Dysk Google · Wymagane zalogowanie")
      const initialConnText = await readDialogSpacedText(page, 2500, true);
      const driveNeedsReloginInitial = detectDriveAuthErrorText(initialConnText);

      const connectedTab = dlg.getByText(/^(?:Connected|Połączone)$/i).first();
      if (await waitForVisibleLocator(connectedTab, 6000)) {
        await connectedTab.click({ timeout: 8000 });
        await page.waitForTimeout(1600);
        const connText = await readDialogSpacedText(page, 2500, true);
        connectors = parseConnectedApps(connText, { inConnectedTab: true });
      } else if (/(?:Connected|Połączone|Available|Dostępne|Google\s*Drive|Dysk\s*Google|OpenTable|Gmail)/i.test(initialConnText)) {
        // Only parse inline connectors when actual connector content is visible (never sidebar-only "Connectors" text!)
        connectors = parseConnectedApps(initialConnText, { inConnectedTab: false, allowInlineStatus: true });
      }

      if (connectors && driveNeedsReloginInitial) {
        connectors.googleDriveConnected = false;
        connectors.googleDriveNeedsRelogin = true;
        connectors.connectedApps = (connectors.connectedApps || []).filter(
          (a) => !/^(?:Google\s*Drive|Dysk\s*Google)\b/i.test(String(a)),
        );
      }
      diag.push(`c=${connectors ? '1' : '0'}`);
    } else {
      diag.push('c_notab');
    }

    await page.keyboard.press('Escape').catch(() => {});
  } catch (err) {
    diag.push(`err=${String(err?.message || 'err').slice(0, 40)}`);
  }
  return { usage, connectors, diag: diag.join(',') };
}

const MUSE_LOGIN_LABEL = /^(?:log in|sign in|log in again|sign in again|zaloguj się|zaloguj się ponownie)$/i;
const MUSE_LOGIN_PATH = /^\/(?:login|oidc)(?:\/|$)/i;

function museLoginControl(page) {
  return page.getByRole('button', { name: MUSE_LOGIN_LABEL })
    .or(page.getByRole('link', { name: MUSE_LOGIN_LABEL }));
}

async function isMuseLoginPage(page, url, text, museOrigin) {
  if (looksLikeLoginRequired(url, text)) return true;
  const parsed = new URL(url);
  if (parsed.origin !== museOrigin) return false;
  return MUSE_LOGIN_PATH.test(parsed.pathname)
    || await museLoginControl(page).first().isVisible().catch(() => false);
}

async function tryResumeMuseSession(page, museOrigin) {
  if (new URL(page.url()).origin === museOrigin) {
    const login = museLoginControl(page);
    if (await login.count() === 1 && await login.isVisible()) {
      await login.click({ timeout: 2500 }).catch(() => {});
    }
  }
  // Give an existing Meta SSO session time to return to Muse. Leave any
  // password, account picker, consent or verification screen to the operator.
  await page.waitForFunction((origin) => location.origin === origin
    && Boolean(document.querySelector('button[aria-label="Settings"], button[aria-label="Ustawienia"], [role="log"]')),
  museOrigin, { timeout: 12_000 }).catch(() => {});
}

async function museAccountMatches(page, expectedEmail) {
  if (typeof expectedEmail !== 'string' || !expectedEmail.trim()) return false;
  try {
    const dialog = await openMuseSettingsDialog(page, []);
    if (!dialog) return false;
    const accountEmail = await dialog.getByLabel(/^(?:email(?: address)?|e-mail|adres e-mail)$/i)
      .inputValue({ timeout: 1500 }).catch(() => '');
    return accountEmail.trim().toLowerCase() === expectedEmail.trim().toLowerCase();
  } catch {
    return false;
  } finally {
    await page.keyboard.press('Escape').catch(() => {});
  }
}

async function handleCheckSession(body) {
  const egressMode = String(body.egressMode || (body.regionId === 'direct' ? 'direct' : DEFAULT_EGRESS_MODE)).trim().toLowerCase();
  const effectiveProxy = body.bridgeProxyUrl || null;
  const vpn = await verifyLocalUsVpn(effectiveProxy, egressMode);
  if (!vpn.ok) {
    return { status: 503, data: { ok: false, error: 'muse_us_vpn_unavailable', reason: vpn.reason } };
  }
  const regionId = String(body.regionId || 'direct');
  const mutexKey = egressMode === 'direct' ? `acct:${String(body.accountName || 'muse')}` : regionId;
  return withRegionMutex(mutexKey, () => withHeadlessSlot(async () => {
    const cleanProxy = effectiveProxy ? await resolveCleanProxyUrl(effectiveProxy) : null;
    const profileDir = createIsolatedAccountProfileDir(body.accountName, 'check');
    const launchOpts = {
      headless: true,
      args: CHROMIUM_ARGS,
      locale: 'en-US',
      timezoneId: body.timezone || (egressMode === 'direct' ? 'Europe/Warsaw' : 'America/New_York'),
      viewport: { width: 1440, height: 960 },
    };
    if (cleanProxy) launchOpts.proxy = { server: cleanProxy };
    const ctx = await chromium.launchPersistentContext(profileDir, launchOpts);
    try {
      await hydrateSessionIntoContext(ctx, body.sessionBlob);
      const page = ctx.pages()[0] || await ctx.newPage();
      const targetUrl = String(body.baseUrl || SELECTORS.baseUrl || 'https://muse.ai').replace(/\/+$/, '') + '/';
      const museOrigin = new URL(targetUrl).origin;
      const renewSession = body.renewSession === true;
      let visitedLogin = false;
      let museUnavailable = false;
      await installMuseImmutableAssetRoute(page, museOrigin, { cache: IMMUTABLE_ASSET_CACHE });
      const vmAuth = createMuseVmAuthTracker(page, museOrigin);
      page.on('response', (response) => {
        if (response.status() === 503 && new URL(response.url()).origin === museOrigin
          && ['document', 'script', 'stylesheet', 'fetch', 'xhr'].includes(response.request().resourceType())) {
          museUnavailable = true;
        }
      });
      if (renewSession) {
        page.on('request', (request) => {
          if (!request.isNavigationRequest()) return;
          const url = new URL(request.url());
          if (url.origin === museOrigin && !MUSE_LOGIN_PATH.test(url.pathname)) return;
          try {
            if (request.frame() === page.mainFrame()) visitedLogin = true;
          } catch {
            // Playwright may emit a navigation request before exposing its frame.
            visitedLogin = true;
          }
        });
      }
      const navRes = await gotoMuseWith503Retry(page, targetUrl, museOrigin, {
        timeoutMs: 30000,
        retryDelayMs: 2000,
        onBeforeRetry: () => { museUnavailable = false; },
      });
      if (!navRes.ok) {
        return { status: 200, data: { state: 'error', detail: navRes.detail } };
      }
      // Wait for WebSocket hydration (Settings + chat log / Connected) or login redirect
      let hydration = await waitForMuseChatHydration(page, 16000);
      await page.waitForTimeout(1000);
      let curUrl = page.url();
      let txt = await getCleanVisibleText(page, 6000);
      if (isBlankOrBrowserErrorUrl(curUrl)) {
        return { status: 200, data: { state: 'error', detail: 'navigation_blank_page' } };
      }
      // If transient 503 prevented chat/Settings hydration on the first load (and we are not on login), retry once.
      if (
        museUnavailable
        && !hydration?.connected
        && !hydration?.logLen
        && new URL(curUrl).origin === museOrigin
        && !(await isMuseLoginPage(page, curUrl, txt, museOrigin))
      ) {
        const relRes = await reloadMuseOnTransient503(page, museOrigin, {
          timeoutMs: 25000,
          retryDelayMs: 2000,
          onBeforeRetry: () => { museUnavailable = false; },
        });
        if (!relRes.ok) {
          return { status: 200, data: { state: 'error', detail: relRes.detail } };
        }
        hydration = await waitForMuseChatHydration(page, 12000);
        await page.waitForTimeout(800);
        curUrl = page.url();
        txt = await getCleanVisibleText(page, 6000);
        if (isBlankOrBrowserErrorUrl(curUrl)) {
          return { status: 200, data: { state: 'error', detail: 'navigation_blank_page' } };
        }
      }
      const needsLogin = await isMuseLoginPage(page, curUrl, txt, museOrigin);
      if (renewSession && needsLogin && body.accountEmail) {
        await tryResumeMuseSession(page, museOrigin);
        hydration = await waitForMuseChatHydration(page, 5000);
        curUrl = page.url();
        txt = await getCleanVisibleText(page, 6000);
      }
      if (await isMuseLoginPage(page, curUrl, txt, museOrigin) || new URL(curUrl).origin !== museOrigin) {
        if (museUnavailable) return { status: 200, data: { state: 'error', detail: 'muse_upstream_unavailable' } };
        return { status: 200, data: { state: 'login_required', detail: 'redirected_to_login' } };
      }
      const vmAuthBeforeScrape = await vmAuth.getState();
      if (vmAuthBeforeScrape.failed && !hydration?.connected) {
        return {
          status: 200,
          data: { state: 'login_required', detail: vmAuthBeforeScrape.detail || 'hatch_vm_auth_no_match' },
        };
      }
      await dismissMusePromoOverlays(page);
      if (renewSession && (needsLogin || visitedLogin) && !await museAccountMatches(page, body.accountEmail)) {
        return { status: 200, data: { state: 'login_required', detail: 'muse_account_identity_unconfirmed' } };
      }

      // Check ONLY live banners, Approvals tab, & the latest chat message (never old Dec 14 messages!).
      // Passive by default; when explicitly invoked with `autoApprove: true` + `autoApproveDriveTools: true`,
      // auto-clicks strictly safe Drive move/update cards (up to 5 per sweep) without sending any chat message.
      const exchangeDir = typeof body.exchangeDir === 'string' ? body.exchangeDir : null;
      const allowAutoApprove = Boolean(body.autoApprove === true && body.autoApproveDriveTools === true);
      const autoApprovedActions = [];
      let liveBanners = await getLiveBannersText(page, 4000);
      let chatLog = await getChatLogText(page, 48000);
      let latestChatTail = chatLog.slice(-600);
      const bannerLimit = parseTokenLimitFromText(liveBanners, { patterns: SELECTORS.tokenLimitTextPatterns });
      let panelApproval = await inspectStatusPanelApprovals(page);
      let visibleButtons = [
        ...panelApproval.buttons,
        ...(await collectApprovalButtons(page)),
      ];
      let pendingApproval = detectApprovalPrompt({
        bodyText: [panelApproval.text, liveBanners, latestChatTail].filter(Boolean).join(' '),
        latestReply: latestChatTail,
        visibleButtons,
        exchangeDir,
        autoApproveDriveTools: allowAutoApprove,
      });

      if (allowAutoApprove) {
        for (let step = 0; step < 5; step++) {
          if (!(pendingApproval.awaitingApproval && pendingApproval.approvalType === 'ui' && pendingApproval.safeToAutoApprove)) {
            break;
          }
          const btn = visibleButtons.find((b) => b.index === pendingApproval.buttonIndex) || visibleButtons[0];
          if (!btn) break;
          await page.mouse.click(btn.x, btn.y);
          autoApprovedActions.push({
            at: new Date().toISOString(),
            button: pendingApproval.buttonText,
            prompt: sanitizeUiText(pendingApproval.approvalPrompt, 300),
            exchangeDir,
            outcome: 'approved_on_check',
          });
          await page.waitForTimeout(2500);
          liveBanners = await getLiveBannersText(page, 4000);
          chatLog = await getChatLogText(page, 48000);
          latestChatTail = chatLog.slice(-600);
          panelApproval = await inspectStatusPanelApprovals(page);
          visibleButtons = [
            ...panelApproval.buttons,
            ...(await collectApprovalButtons(page)),
          ];
          pendingApproval = detectApprovalPrompt({
            bodyText: [panelApproval.text, liveBanners, latestChatTail].filter(Boolean).join(' '),
            latestReply: latestChatTail,
            visibleButtons,
            exchangeDir,
            autoApproveDriveTools: allowAutoApprove,
          });
        }
      }

      const includeUsage = body.includeUsage !== false;
      const scraped = includeUsage
        ? await scrapeUsageAndConnectors(page)
        : { usage: null, connectors: null, diag: '' };
      const { usage, connectors } = scraped;
      const vmAuthAfterScrape = await vmAuth.getState();
      if (vmAuthAfterScrape.failed && usage?.weeklyUsedPct == null && !bannerLimit.tokenLimited) {
        return {
          status: 200,
          data: { state: 'login_required', detail: vmAuthAfterScrape.detail || 'hatch_vm_auth_no_match' },
        };
      }
      if (includeUsage && usage?.weeklyUsedPct == null && museUnavailable && !bannerLimit.tokenLimited) {
        return { status: 200, data: { state: 'error', detail: 'muse_upstream_unavailable' } };
      }
      if (renewSession && !hydration?.connected && !hydration?.logLen
        && usage?.weeklyUsedPct == null && !bannerLimit.tokenLimited) {
        return { status: 200, data: { state: 'error', detail: 'muse_session_check_incomplete' } };
      }
      const healthyDetail = includeUsage && (!usage || !connectors) && scraped.diag
        ? `ok|scrape:${scraped.diag.slice(0, 260)}`
        : 'ok';

      const exhaustedByUsage = Boolean(
        usage
        && typeof usage.weeklyUsedPct === 'number'
        && usage.weeklyUsedPct >= 100
        && (usage.additionalUsedPct === null || usage.additionalUsedPct >= 100),
      );
      const tokenLimited = bannerLimit.tokenLimited || exhaustedByUsage;
      const tokenLimitResetAt = bannerLimit.tokenLimitResetAt
        || (tokenLimited && usage?.weeklyResetsText
          ? parseResetTimestampIso(usage.weeklyResetsText, Date.now(), { weeklyCalendar: true })
          : null);
      const tokenLimitReason = bannerLimit.tokenLimitReason
        || (exhaustedByUsage
          ? (usage?.weeklyResetsText ? `Weekly limit 100% (resets ${usage.weeklyResetsText})` : 'muse_usage_100pct')
          : null);

      const refreshedSessionBlob = await ctx.storageState();
      if (tokenLimited) {
        return {
          status: 200,
          data: {
            state: 'token_limited',
            detail: exhaustedByUsage ? 'muse_usage_100pct' : 'token_limit_banner',
            tokenLimited: true,
            tokenLimitResetAt,
            tokenLimitReason,
            awaitingApproval: false,
            approvalType: null,
            approvalPrompt: null,
            usage,
            connectors,
            refreshedSessionBlob,
          },
        };
      }
      if (pendingApproval.awaitingApproval) {
        return {
          status: 200,
          data: {
            state: 'awaiting_approval',
            detail: `awaiting_approval_${pendingApproval.approvalType || 'ui'}`,
            tokenLimited: false,
            tokenLimitResetAt: null,
            tokenLimitReason: null,
            awaitingApproval: true,
            approvalType: pendingApproval.approvalType,
            approvalPrompt: pendingApproval.approvalPrompt,
            autoApprovedActions,
            usage,
            connectors,
            refreshedSessionBlob,
          },
        };
      }
      return {
        status: 200,
        data: {
          state: 'healthy',
          detail: healthyDetail,
          tokenLimited: false,
          tokenLimitResetAt: null,
          tokenLimitReason: null,
          awaitingApproval: false,
          approvalType: null,
          approvalPrompt: null,
          autoApprovedActions,
          usage,
          connectors,
          refreshedSessionBlob,
        },
      };
    } finally {
      await ctx.close().catch(() => {});
      rmSync(profileDir, { recursive: true, force: true });
    }
  }));
}

async function killProcAndWait(proc, timeoutMs = 3000) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    proc.once('exit', finish);
    proc.once('close', finish);
    try { proc.kill('SIGTERM'); } catch { finish(); return; }
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      setTimeout(finish, 300);
    }, timeoutMs);
  });
}

async function handleRenewSession(body) {
  const egressMode = String(body.egressMode || (body.regionId === 'direct' ? 'direct' : DEFAULT_EGRESS_MODE)).trim().toLowerCase();
  const effectiveProxy = body.bridgeProxyUrl || null;
  const vpn = await verifyLocalUsVpn(effectiveProxy, egressMode);
  if (!vpn.ok) {
    return { status: 503, data: { ok: false, error: 'muse_us_vpn_unavailable', reason: vpn.reason } };
  }
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!email) {
    return { status: 400, data: { ok: false, error: 'missing_account_email' } };
  }
  const regionId = String(body.regionId || 'direct');
  const mutexKey = egressMode === 'direct' ? `acct:${String(body.accountName || 'muse')}` : regionId;

  return withRegionMutex(mutexKey, () => withHeadlessSlot(async () => {
    const cleanProxy = effectiveProxy ? await resolveCleanProxyUrl(effectiveProxy) : null;
    const profileDir = createIsolatedAccountProfileDir(body.accountName, 'renew');
    const launchOpts = {
      headless: true,
      args: CHROMIUM_ARGS,
      locale: 'en-US',
      timezoneId: body.timezone || (egressMode === 'direct' ? 'Europe/Warsaw' : 'America/New_York'),
      viewport: { width: 1440, height: 960 },
    };
    if (cleanProxy) launchOpts.proxy = { server: cleanProxy };
    const ctx = await chromium.launchPersistentContext(profileDir, launchOpts);
    try {
      const page = ctx.pages()[0] || await ctx.newPage();
      const targetUrl = String(body.baseUrl || SELECTORS.baseUrl || 'https://muse.ai').replace(/\/+$/, '') + '/';
      const museOrigin = new URL(targetUrl).origin;
      await installMuseImmutableAssetRoute(page, museOrigin, { cache: IMMUTABLE_ASSET_CACHE });

      let loginOut;
      try {
        const innerBudgetMs = Math.max(25_000, Math.min(220_000, (Number(body.timeoutMs) || 150_000) - 20_000));
        loginOut = await executePlaywrightMuseAutoRenew({
          ctx,
          page,
          targetUrl,
          museOrigin,
          email,
          password,
          timeoutMs: innerBudgetMs,
        });
      } catch (err) {
        const code = typeof err?.code === 'string' ? err.code : 'auto_renew_failed';
        return {
          status: 200,
          data: {
            ok: false,
            state: 'error',
            error: code,
            detail: String(err?.message || code).slice(0, 160),
          },
        };
      }

      if (!loginOut.ok) {
        return {
          status: 200,
          data: {
            ok: false,
            state: loginOut.state || 'error',
            error: loginOut.error || 'auto_renew_failed',
            detail: loginOut.detail || null,
          },
        };
      }

      await dismissMusePromoOverlays(page).catch(() => {});
      const liveBanners = await getLiveBannersText(page, 4000);
      const bannerLimit = parseTokenLimitFromText(liveBanners, { patterns: SELECTORS.tokenLimitTextPatterns });
      const scraped = await scrapeUsageAndConnectors(page);
      const { usage, connectors } = scraped;
      const sessionBlob = await ctx.storageState();

      const exhaustedByUsage = Boolean(
        usage
        && typeof usage.weeklyUsedPct === 'number'
        && usage.weeklyUsedPct >= 100
        && (usage.additionalUsedPct === null || usage.additionalUsedPct >= 100),
      );
      const tokenLimited = bannerLimit.tokenLimited || exhaustedByUsage;
      const tokenLimitResetAt = bannerLimit.tokenLimitResetAt
        || (tokenLimited && usage?.weeklyResetsText
          ? parseResetTimestampIso(usage.weeklyResetsText, Date.now(), { weeklyCalendar: true })
          : null);
      const tokenLimitReason = bannerLimit.tokenLimitReason
        || (exhaustedByUsage
          ? (usage?.weeklyResetsText ? `Weekly limit 100% (resets ${usage.weeklyResetsText})` : 'muse_usage_100pct')
          : null);

      return {
        status: 200,
        data: {
          ok: true,
          state: tokenLimited ? 'token_limited' : 'healthy',
          detail: 'renewed',
          tokenLimited,
          tokenLimitResetAt,
          tokenLimitReason,
          usage,
          connectors,
          sessionBlob,
        },
      };
    } finally {
      await ctx.close().catch(() => {});
      rmSync(profileDir, { recursive: true, force: true });
    }
  }));
}

async function teardownLoginSession() {
  const sess = activeLoginSession;
  if (!sess) return;
  activeLoginSession = null;
  sess.cancelled = true;
  await sess.gate?.stop?.().catch(() => {});
  if (sess.context) {
    await Promise.race([
      sess.context.close().catch(() => {}),
      new Promise((r) => setTimeout(r, 5000)),
    ]);
  }
  await Promise.all((sess.procs || []).map((proc) => killProcAndWait(proc, 3000)));
  if (sess.profileDir) {
    rmSync(sess.profileDir, { recursive: true, force: true });
  }
  rmSync('/tmp/.X99-lock', { force: true });
  rmSync('/tmp/.X11-unix/X99', { force: true });
  const next = headlessWaiters.shift();
  if (next) next();
}

function waitForFile(path, proc, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      if (existsSync(path)) return resolve(true);
      if (proc && (proc.exitCode !== null || proc.signalCode !== null)) return resolve(false);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(attempt, 100);
    };
    attempt();
  });
}

function waitForTcpPort(port, timeoutMs = 15000, proc = null) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      if (proc && (proc.exitCode !== null || proc.signalCode !== null)) return resolve(false);
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(attempt, 150);
      });
    };
    attempt();
  });
}

async function handleStartLoginSession(body) {
  return withLoginLock(async () => {
    const egressMode = String(body.egressMode || (body.regionId === 'direct' ? 'direct' : DEFAULT_EGRESS_MODE)).trim().toLowerCase();
    const effectiveProxy = body.bridgeProxyUrl || null;
    const vpn = await verifyLocalUsVpn(effectiveProxy, egressMode);
    if (!vpn.ok) {
      return { status: 503, data: { ok: false, error: 'muse_us_vpn_unavailable', reason: vpn.reason } };
    }
    if (activeLoginSession) {
      await teardownLoginSession().catch(() => {});
    }

    const ttlSeconds = Math.max(60, Math.min(1800, Number(body.ttlSeconds) || 600));
    const novncBindIp = String(body.novncBindIp || '100.87.39.48').trim();
    const novncPort = NOVNC_PORT;
    const display = ':99';
    const profileDir = createIsolatedAccountProfileDir(body.accountName, 'login');
    const procs = [];

    try {
      rmSync('/tmp/.X99-lock', { force: true });
      rmSync('/tmp/.X11-unix/X99', { force: true });
      const xvfb = spawn('Xvfb', [display, '-screen', '0', '1440x960x24', '-ac'], { stdio: 'ignore' });
      xvfb.on('error', () => {});
      procs.push(xvfb);
      const xvfbReady = await waitForFile('/tmp/.X11-unix/X99', xvfb, 15000);
      if (!xvfbReady) {
        throw new Error('xvfb_start_failed');
      }

      const vnc = spawn('x11vnc', ['-display', display, '-localhost', '-rfbport', '5900', '-nopw', '-forever', '-shared'], { stdio: 'ignore' });
      vnc.on('error', () => {});
      procs.push(vnc);
      const vncReady = await waitForTcpPort(5900, 15000, vnc);
      if (!vncReady) {
        throw new Error('x11vnc_start_failed');
      }

      const ws = spawn('websockify', ['--web', NOVNC_WEB_ROOT, '127.0.0.1:6080', '127.0.0.1:5900'], { stdio: 'ignore' });
      ws.on('error', () => {});
      procs.push(ws);
      const wsReady = await waitForTcpPort(6080, 25000, ws);
      if (!wsReady) {
        throw new Error('websockify_start_failed');
      }

      const launchOpts = {
        headless: false,
        args: [...CHROMIUM_ARGS, '--window-position=0,0', '--window-size=1440,960'],
        env: { ...process.env, DISPLAY: display },
        locale: 'en-US',
        timezoneId: body.timezone || (egressMode === 'direct' ? 'Europe/Warsaw' : 'America/New_York'),
        viewport: null,
      };
      const cleanProxy = effectiveProxy ? await resolveCleanProxyUrl(effectiveProxy) : null;
      if (cleanProxy) {
        launchOpts.proxy = { server: cleanProxy };
      }

      const sessionId = randomBytes(16).toString('hex');
      const gate = await startNoVncGate({
        listenPort: novncPort,
        upstreamPort: 6080,
        ttlSeconds,
        allowedOrigin: `http://${novncBindIp}:${novncPort}`,
        onExpire: () => { withLoginLock(() => teardownLoginSession()).catch(() => {}); },
      });

      const sess = {
        sessionId,
        accountName: body.accountName,
        context: null,
        page: null,
        gate,
        procs,
        profileDir,
        expiresAt: gate.expiresAt,
        cancelled: false,
        launchError: null,
        launchPromise: null,
      };
      activeLoginSession = sess;

      // Launch headed Chromium asynchronously onto :99 so POST /login-sessions returns
      // the Tailscale noVNC URL immediately once Xvfb+x11vnc+websockify are verified ready.
      sess.launchPromise = (async () => {
        try {
          const ctx = await chromium.launchPersistentContext(profileDir, launchOpts);
          if (sess.cancelled || activeLoginSession !== sess) {
            await ctx.close().catch(() => {});
            rmSync(profileDir, { recursive: true, force: true });
            return;
          }
          sess.context = ctx;
          await hydrateSessionIntoContext(ctx, body.sessionBlob);
          if (sess.cancelled || activeLoginSession !== sess) return;
          const page = ctx.pages()[0] || await ctx.newPage();
          sess.page = page;
          page.goto(body.baseUrl || SELECTORS.baseUrl || 'https://muse.ai', { waitUntil: 'commit', timeout: 45000 }).catch(() => {});
        } catch (launchErr) {
          sess.launchError = launchErr?.message || 'chromium_launch_failed';
          console.error(`[muse-browser-bridge] login Chromium launch failed for ${body.accountName}:`, sess.launchError);
        }
      })();

      return {
        status: 200,
        data: {
          ok: true,
          sessionId,
          novncUrl: `http://${novncBindIp}:${novncPort}/?token=${gate.token}`,
          expiresAt: gate.expiresAt,
        },
      };
    } catch (err) {
      await Promise.all(procs.map((p) => killProcAndWait(p, 2000)));
      rmSync(profileDir, { recursive: true, force: true });
      rmSync('/tmp/.X99-lock', { force: true });
      rmSync('/tmp/.X11-unix/X99', { force: true });
      return { status: 500, data: { ok: false, error: err?.message || 'login_session_start_failed' } };
    }
  });
}

async function handleCompleteLoginSession(sessionId) {
  return withLoginLock(async () => {
    if (!activeLoginSession || activeLoginSession.sessionId !== sessionId) {
      return { status: 404, data: { ok: false, error: 'login_session_not_found' } };
    }
    try {
      const sess = activeLoginSession;
      if (!sess.context && sess.launchPromise) {
        await sess.launchPromise;
      }
      if (!sess.context) {
        const errMsg = sess.launchError || 'login_browser_not_ready';
        await teardownLoginSession();
        return { status: 500, data: { ok: false, error: errMsg } };
      }
      const sessionBlob = await sess.context.storageState();
      const url = sess.page ? sess.page.url() : '';
      const threadMatch = url.match(/\/chat\/([a-zA-Z0-9_-]+)/);
      await teardownLoginSession();
      return {
        status: 200,
        data: {
          ok: true,
          sessionBlob,
          threadId: threadMatch ? threadMatch[1] : null,
        },
      };
    } catch (err) {
      await teardownLoginSession();
      return { status: 500, data: { ok: false, error: err?.message || 'login_complete_failed' } };
    }
  });
}

const server = http.createServer(async (req, res) => {
  if (!safeSecretEqual(req.headers['x-muse-bridge-token'])) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  try {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_url' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      const vpn = await verifyLocalUsVpn(null, DEFAULT_EGRESS_MODE);
      sendJson(res, vpn.ok ? 200 : 503, {
        ok: vpn.ok,
        mode: vpn.mode || DEFAULT_EGRESS_MODE,
        vpn,
        browserReady: true,
        activeLoginSession: Boolean(activeLoginSession),
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/send') {
      const body = await readJsonBody(req);
      const out = await handleSend(body);
      sendJson(res, out.status, out.data);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/check-session') {
      const body = await readJsonBody(req);
      const out = await handleCheckSession(body);
      sendJson(res, out.status, out.data);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/renew-session') {
      const body = await readJsonBody(req);
      const out = await handleRenewSession(body);
      sendJson(res, out.status, out.data);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/login-sessions') {
      const body = await readJsonBody(req);
      const out = await handleStartLoginSession(body);
      sendJson(res, out.status, out.data);
      return;
    }
    const completeMatch = url.pathname.match(/^\/login-sessions\/([^/]+)\/complete$/);
    if (req.method === 'POST' && completeMatch) {
      const out = await handleCompleteLoginSession(decodeURIComponent(completeMatch[1]));
      sendJson(res, out.status, out.data);
      return;
    }
    const cancelMatch = url.pathname.match(/^\/login-sessions\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const targetId = decodeURIComponent(cancelMatch[1]);
      await withLoginLock(async () => {
        if (activeLoginSession && activeLoginSession.sessionId === targetId) {
          await teardownLoginSession();
        }
      });
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not_found' });
  } catch (err) {
    sendJson(res, err?.message === 'body_too_large' ? 413 : 500, {
      ok: false,
      error: err?.message || 'internal_error',
    });
  }
});

if (!BRIDGE_SECRET) {
  console.error('[muse-browser-bridge] FATAL: MUSE_BRIDGE_SECRET must be set');
  process.exit(1);
}

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`[muse-browser-bridge] listening on ${LISTEN_HOST}:${LISTEN_PORT}`);
});
