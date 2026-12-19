/* global chrome */
'use strict';

const EXT_VERSION = '2.0.0';
const MUSE_DOMAINS = ['muse.ai', 'auth.meta.com', 'meta.ai'];
const ALLOWED_COOKIE_DOMAINS = new Set([
  'muse.ai',
  '.muse.ai',
  'auth.meta.com',
  '.auth.meta.com',
  'meta.ai',
  '.meta.ai',
]);
const ALLOWED_AGENTLB_HTTPS_HOSTS = new Set(['agentlb.gotova.pl']);
const STRICT_COOKIE_DOMAIN_RE = /^\.?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

function isPrivateOrTailscaleIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 127 && b === 0 && c === 0 && d === 1) return true; // loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 10) return true; // RFC1918
  return false;
}

function isAllowedAgentLbUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'https:') {
      return ALLOWED_AGENTLB_HTTPS_HOSTS.has(host);
    }
    if (u.protocol === 'http:') {
      return host === 'localhost' || isPrivateOrTailscaleIpv4(host);
    }
    return false;
  } catch {
    return false;
  }
}

function isAllowedSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!sender.tab) return true; // Extension popup / internal page
  return isAllowedAgentLbUrl(sender.url);
}

function normalizeAllowedCookieDomain(rawDomain) {
  if (typeof rawDomain !== 'string') return null;
  const cleaned = rawDomain.trim().toLowerCase();
  if (!cleaned || cleaned.length > 128 || cleaned.includes('..') || !STRICT_COOKIE_DOMAIN_RE.test(cleaned)) {
    return null;
  }
  if (ALLOWED_COOKIE_DOMAINS.has(cleaned)) return cleaned;
  if (cleaned.endsWith('.muse.ai') || cleaned.endsWith('.auth.meta.com') || cleaned.endsWith('.meta.ai')) {
    return cleaned;
  }
  return null;
}

function normalizeCookiePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/')) return '/';
  const trimmed = rawPath.slice(0, 256);
  if (trimmed.includes('?') || trimmed.includes('#') || CONTROL_CHAR_RE.test(trimmed)) return '/';
  return trimmed;
}

function mapSameSiteToPlaywright(raw) {
  const s = String(raw || '').toLowerCase();
  if (s === 'strict') return 'Strict';
  if (s === 'no_restriction' || s === 'none') return 'None';
  return 'Lax';
}

function mapSameSiteToChrome(raw) {
  const s = String(raw || '').toLowerCase();
  if (s === 'strict') return 'strict';
  if (s === 'none' || s === 'no_restriction') return 'no_restriction';
  return 'lax';
}

function normalizeMuseTargetUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return 'https://muse.ai/';
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'https:' && !u.username && !u.password && (host === 'muse.ai' || host.endsWith('.muse.ai'))) {
      return u.href;
    }
  } catch { /* fall back */ }
  return 'https://muse.ai/';
}

async function collectMuseCookies() {
  const all = [];
  const seen = new Set();
  for (const domain of MUSE_DOMAINS) {
    const list = await chrome.cookies.getAll({ domain });
    for (const c of list) {
      const safeDomain = normalizeAllowedCookieDomain(c.domain);
      if (!safeDomain) continue;
      const safePath = normalizeCookiePath(c.path);
      const key = `${safeDomain}|${safePath}|${c.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const sameSite = mapSameSiteToPlaywright(c.sameSite);
      all.push({
        name: c.name,
        value: c.value,
        domain: safeDomain,
        path: safePath,
        expires: typeof c.expirationDate === 'number' ? Math.floor(c.expirationDate) : -1,
        httpOnly: Boolean(c.httpOnly),
        secure: sameSite === 'None' ? true : Boolean(c.secure),
        sameSite,
      });
    }
  }
  return all;
}

async function clearExistingMuseCookies() {
  for (const domain of MUSE_DOMAINS) {
    const existing = await chrome.cookies.getAll({ domain });
    for (const c of existing) {
      const safeDomain = normalizeAllowedCookieDomain(c.domain);
      if (!safeDomain) continue;
      const host = safeDomain.replace(/^\./, '');
      const proto = c.secure ? 'https' : 'http';
      const url = `${proto}://${host}${normalizeCookiePath(c.path)}`;
      try {
        await chrome.cookies.remove({
          url,
          name: c.name,
          ...(c.storeId ? { storeId: c.storeId } : {}),
        });
      } catch { /* best effort */ }
    }
  }
}

async function applyMuseCookiesAndOpen(rawCookies, rawTargetUrl) {
  if (!Array.isArray(rawCookies) || rawCookies.length === 0) {
    throw new Error('Brak cookies w sesji konta Muse.');
  }

  const sanitized = [];
  let museCount = 0;
  for (const item of rawCookies) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const value = typeof item.value === 'string' ? item.value : '';
    const domain = normalizeAllowedCookieDomain(item.domain);
    if (!name || CONTROL_CHAR_RE.test(name) || !domain) continue;
    const path = normalizeCookiePath(item.path);
    const sameSite = mapSameSiteToChrome(item.sameSite);
    const isHostPrefix = name.startsWith('__Host-');
    const isSecurePrefix = name.startsWith('__Secure-');
    const secure = isHostPrefix || isSecurePrefix || sameSite === 'no_restriction' ? true : Boolean(item.secure);
    const expires = Number(item.expires ?? item.expirationDate);
    sanitized.push({
      name,
      value,
      domain,
      path: isHostPrefix ? '/' : path,
      httpOnly: Boolean(item.httpOnly),
      secure,
      sameSite,
      isHostPrefix,
      expirationDate: Number.isFinite(expires) && expires > 0 ? expires : undefined,
    });
    if (domain === 'muse.ai' || domain.endsWith('.muse.ai')) museCount += 1;
  }

  if (museCount === 0) {
    throw new Error('Sesja nie zawiera cookies domeny muse.ai.');
  }

  await clearExistingMuseCookies();

  let appliedCount = 0;
  for (const c of sanitized) {
    const cleanHost = c.domain.replace(/^\./, '');
    const proto = c.secure ? 'https' : 'http';
    const details = {
      url: `${proto}://${cleanHost}${c.path}`,
      name: c.name,
      value: c.value,
      path: c.path,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    };
    if (!c.isHostPrefix && c.domain.startsWith('.')) {
      details.domain = c.domain;
    }
    if (c.expirationDate) {
      details.expirationDate = c.expirationDate;
    }
    try {
      const setRes = await chrome.cookies.set(details);
      if (setRes) appliedCount += 1;
    } catch { /* skip incompatible cookie while keeping others */ }
  }

  if (appliedCount === 0) {
    throw new Error('Nie udało się zapisać cookies muse.ai w przeglądarce.');
  }

  const targetUrl = normalizeMuseTargetUrl(rawTargetUrl);
  const tab = await chrome.tabs.create({ url: targetUrl, active: true });
  return {
    ok: true,
    appliedCount,
    totalCookies: sanitized.length,
    tabId: tab?.id ?? null,
    url: targetUrl,
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isAllowedSender(sender)) {
    sendResponse({ ok: false, error: 'unauthorized_sender' });
    return false;
  }
  const type = message && typeof message === 'object' ? message.type : null;
  if (type === 'AGENTLB_MUSE_PING') {
    collectMuseCookies()
      .then((cookies) => {
        const museCookieCount = cookies.filter((c) => c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai')).length;
        sendResponse({ ok: true, version: EXT_VERSION, cookieCount: cookies.length, museCookieCount });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'ping_failed' }));
    return true;
  }
  if (type === 'AGENTLB_MUSE_GET_COOKIES') {
    collectMuseCookies()
      .then((cookies) => {
        const museCookieCount = cookies.filter((c) => c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai')).length;
        sendResponse({ ok: true, version: EXT_VERSION, cookies, cookieCount: cookies.length, museCookieCount });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'get_cookies_failed' }));
    return true;
  }
  if (type === 'AGENTLB_MUSE_OPEN_SESSION') {
    applyMuseCookiesAndOpen(message.cookies, message.baseUrl)
      .then((out) => sendResponse(out))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'open_session_failed' }));
    return true;
  }
  return false;
});
