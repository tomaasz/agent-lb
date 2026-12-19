// @ts-check
// Phase 34+: Secure browser cookie / Playwright storageState importer for Muse accounts.
//
// Security invariants:
// - Strictly filters cookies to `muse.ai`, `auth.meta.com`, and `meta.ai` domains only;
//   unrelated browser cookies are dropped so third-party sessions never enter AgentLB storage.
// - Rejects payloads without at least one `muse.ai` session cookie.
// - Caps cookie count and string lengths; never logs raw cookie values.

const ALLOWED_COOKIE_DOMAINS = new Set([
  'muse.ai',
  '.muse.ai',
  'auth.meta.com',
  '.auth.meta.com',
  'meta.ai',
  '.meta.ai',
]);

const ALLOWED_ORIGINS = new Set([
  'https://muse.ai',
  'https://www.muse.ai',
  'https://auth.meta.com',
  'https://meta.ai',
]);

const MAX_COOKIES = 200;
const MAX_ORIGINS = 10;
const MAX_LS_ENTRIES = 200;

const STRICT_COOKIE_DOMAIN_RE = /^\.?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

/**
 * @param {any} rawDomain
 * @returns {string | null}
 */
function normalizeAllowedDomain(rawDomain) {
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

/**
 * Normalize Chrome/Edge/Cookie-Editor/Playwright `sameSite` values to Playwright's enum.
 *
 * @param {any} raw
 * @returns {'Strict' | 'Lax' | 'None'}
 */
function normalizeSameSite(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'strict') return 'Strict';
  if (s === 'none' || s === 'no_restriction') return 'None';
  return 'Lax';
}

/**
 * Normalize a single cookie object from Chrome `chrome.cookies`, Cookie-Editor, or Playwright.
 *
 * @param {any} raw
 */
function normalizeCookie(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const value = typeof raw.value === 'string' ? raw.value : '';
  if (!name || name.length > 256 || value.length > 16384) return null;
  const domain = normalizeAllowedDomain(raw.domain);
  if (!domain) return { skippedOtherDomain: true };

  const rawPath = typeof raw.path === 'string' && raw.path.startsWith('/') ? raw.path.slice(0, 256) : '/';
  const path = (rawPath.includes('?') || rawPath.includes('#') || CONTROL_CHAR_RE.test(rawPath)) ? '/' : rawPath;
  const rawExp = raw.expires !== undefined ? raw.expires : raw.expirationDate;
  let expires = -1;
  if (typeof rawExp === 'number' && Number.isFinite(rawExp) && rawExp > 0) {
    // Convert millisecond timestamps if someone pasted JS ms instead of seconds
    expires = rawExp > 1e12 ? Math.floor(rawExp / 1000) : Math.floor(rawExp);
  }
  const sameSite = normalizeSameSite(raw.sameSite);
  const secure = sameSite === 'None' ? true : Boolean(raw.secure);

  return {
    cookie: {
      name,
      value,
      domain,
      path,
      expires,
      httpOnly: Boolean(raw.httpOnly),
      secure,
      sameSite,
    },
  };
}

/**
 * Parse and sanitize an imported Muse session payload into Playwright `storageState` format.
 *
 * Accepts:
 * - Playwright storageState: `{ cookies: [...], origins?: [...] }`
 * - Raw cookie array (Chrome extension / Cookie-Editor): `[ { name, value, domain, ... } ]`
 * - Wrapped `{ sessionBlob: ... }`
 *
 * @param {any} rawInput
 * @returns {{
 *   sessionBlob: { cookies: any[], origins: any[] },
 *   cookieCount: number,
 *   museCookieCount: number,
 *   strippedOtherDomains: number,
 *   domains: string[],
 * }}
 */
export function normalizeImportedMuseSession(rawInput) {
  let payload = rawInput;
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (!trimmed) throw new Error('Imported session payload is empty');
    try {
      payload = JSON.parse(trimmed);
    } catch {
      throw new Error('Imported session must be valid JSON');
    }
  }
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && payload.sessionBlob) {
    payload = payload.sessionBlob;
  }

  let rawCookies = null;
  let rawOrigins = [];
  if (Array.isArray(payload)) {
    rawCookies = payload;
  } else if (payload && typeof payload === 'object' && Array.isArray(payload.cookies)) {
    rawCookies = payload.cookies;
    if (Array.isArray(payload.origins)) rawOrigins = payload.origins;
  } else {
    throw new Error('Expected a cookies array or Playwright storageState object ({ cookies: [...] })');
  }

  if (rawCookies.length === 0) {
    throw new Error('Cookie list is empty');
  }

  const cookies = [];
  const seenKeys = new Set();
  let strippedOtherDomains = 0;
  let museCookieCount = 0;

  for (const item of rawCookies) {
    if (cookies.length >= MAX_COOKIES) break;
    const norm = normalizeCookie(item);
    if (!norm) continue;
    if (norm.skippedOtherDomain) {
      strippedOtherDomains += 1;
      continue;
    }
    const c = norm.cookie;
    const dedupKey = `${c.domain}|${c.path}|${c.name}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    cookies.push(c);
    if (c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai')) {
      museCookieCount += 1;
    }
  }

  if (museCookieCount === 0) {
    throw new Error('No muse.ai session cookies found (ensure you are logged into https://muse.ai before exporting)');
  }

  const origins = [];
  for (const o of rawOrigins) {
    if (origins.length >= MAX_ORIGINS) break;
    if (!o || typeof o !== 'object') continue;
    const origin = typeof o.origin === 'string' ? o.origin.trim().replace(/\/+$/, '') : '';
    if (!ALLOWED_ORIGINS.has(origin)) continue;
    const localStorage = [];
    if (Array.isArray(o.localStorage)) {
      for (const entry of o.localStorage) {
        if (localStorage.length >= MAX_LS_ENTRIES) break;
        if (!entry || typeof entry.name !== 'string' || typeof entry.value !== 'string') continue;
        if (entry.name.length > 256 || entry.value.length > 32768) continue;
        localStorage.push({ name: entry.name, value: entry.value });
      }
    }
    origins.push({ origin, localStorage });
  }

  const domains = [...new Set(cookies.map((c) => c.domain))];
  return {
    sessionBlob: { cookies, origins },
    cookieCount: cookies.length,
    museCookieCount,
    strippedOtherDomains,
    domains,
  };
}
