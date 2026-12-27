// Resilient page guards for Muse Playwright checks and sends:
// 1. Bounded in-memory cache + 503/502/504 retry for public immutable Next.js assets
//    (`/_next/static/immutable/**`), strictly in-memory (never on disk, never caching Set-Cookie).
// 2. Gateway VM auth failure tracker for `401` on `/api/hatch/token` (`hatch_vm_auth_no_match`),
//    which otherwise leaves Muse in a half-logged-in SSR shell without WebSocket or Usage UI.

const DEFAULT_MAX_CACHE_BYTES = 48 * 1024 * 1024;
const DEFAULT_MAX_CACHE_ENTRIES = 400;
const DEFAULT_MAX_ITEM_BYTES = 4 * 1024 * 1024;
const RETRYABLE_ASSET_STATUSES = new Set([502, 503, 504]);
const SAFE_ASSET_HEADER_NAMES = [
  'content-type',
  'cache-control',
  'etag',
  'last-modified',
  'access-control-allow-origin',
];
const SAFE_ERROR_CODE_RE = /^[a-z0-9_:-]{1,64}$/i;
const VM_AUTH_TEXT_RE = /hatch_vm_auth_no_match|Gateway VM auth token unavailable/i;

export function isImmutableAssetUrl(urlStr, museOrigin) {
  try {
    const parsed = new URL(urlStr);
    return parsed.origin === museOrigin && parsed.pathname.startsWith('/_next/static/immutable/');
  } catch {
    return false;
  }
}

export function pickSafeAssetHeaders(headers = {}) {
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(headers || {})) {
    const key = String(rawKey).toLowerCase();
    if (!SAFE_ASSET_HEADER_NAMES.includes(key)) continue;
    if (typeof rawVal === 'string' && rawVal) out[key] = rawVal;
  }
  return out;
}

export function isCacheableImmutableAsset(urlStr, museOrigin, method, status, headers = {}) {
  if (String(method || '').toUpperCase() !== 'GET') return false;
  if (status !== 200) return false;
  if (!isImmutableAssetUrl(urlStr, museOrigin)) return false;

  let cacheControl = '';
  for (const [rawKey, rawVal] of Object.entries(headers || {})) {
    const key = String(rawKey).toLowerCase();
    if (key === 'set-cookie' && rawVal) return false;
    if (key === 'cache-control' && typeof rawVal === 'string') cacheControl = rawVal;
  }
  if (!/\bimmutable\b/i.test(cacheControl)) return false;
  if (/\b(?:private|no-store)\b/i.test(cacheControl)) return false;
  return true;
}

export function createImmutableAssetCache({
  maxBytes = DEFAULT_MAX_CACHE_BYTES,
  maxEntries = DEFAULT_MAX_CACHE_ENTRIES,
  maxItemBytes = DEFAULT_MAX_ITEM_BYTES,
} = {}) {
  /** @type {Map<string, { headers: Record<string, string>, body: Buffer, size: number }>} */
  const entries = new Map();
  let totalBytes = 0;

  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit) return null;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set(key, { headers, body }) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
      const size = buf.length;
      if (size <= 0 || size > maxItemBytes || size > maxBytes) return false;
      const existing = entries.get(key);
      if (existing) {
        totalBytes -= existing.size;
        entries.delete(key);
      }
      while ((totalBytes + size > maxBytes || entries.size >= maxEntries) && entries.size > 0) {
        const oldestKey = entries.keys().next().value;
        const oldest = entries.get(oldestKey);
        entries.delete(oldestKey);
        totalBytes -= oldest ? oldest.size : 0;
      }
      entries.set(key, { headers: pickSafeAssetHeaders(headers), body: buf, size });
      totalBytes += size;
      return true;
    },
    get size() {
      return entries.size;
    },
    get bytes() {
      return totalBytes;
    },
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function installMuseImmutableAssetRoute(page, museOrigin, {
  cache = null,
  maxRetries = 4,
  retryBaseDelayMs = 250,
  sleep = defaultSleep,
} = {}) {
  const normalizedOrigin = new URL(museOrigin).origin;
  const pattern = `${normalizedOrigin}/_next/static/immutable/**`;

  await page.route(pattern, async (route) => {
    const req = route.request();
    const reqUrl = req.url();
    if (req.method() !== 'GET' || !isImmutableAssetUrl(reqUrl, normalizedOrigin)) {
      await route.continue().catch(() => {});
      return;
    }

    const cached = cache?.get(reqUrl);
    if (cached) {
      await route.fulfill({
        status: 200,
        headers: cached.headers,
        body: cached.body,
      }).catch(() => {});
      return;
    }

    let lastResp = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (page.isClosed?.()) return;
      try {
        const resp = await route.fetch({ maxRedirects: 0 });
        lastResp = resp;
        const status = resp.status();
        if (RETRYABLE_ASSET_STATUSES.has(status) && attempt < maxRetries) {
          await sleep(retryBaseDelayMs * (attempt + 1));
          continue;
        }
        if (status === 200) {
          const headers = resp.headers();
          const finalUrl = typeof resp.url === 'function' ? resp.url() : reqUrl;
          if (cache
            && isImmutableAssetUrl(finalUrl, normalizedOrigin)
            && isCacheableImmutableAsset(reqUrl, normalizedOrigin, 'GET', status, headers)) {
            const safeHeaders = pickSafeAssetHeaders(headers);
            const body = await resp.body();
            cache.set(reqUrl, { headers: safeHeaders, body });
            await route.fulfill({ status: 200, headers: safeHeaders, body }).catch(() => {});
            return;
          }
          await route.fulfill({ response: resp }).catch(() => {});
          return;
        }
        await route.fulfill({ response: resp }).catch(() => {});
        return;
      } catch {
        if (attempt < maxRetries && !page.isClosed?.()) {
          await sleep(retryBaseDelayMs * (attempt + 1));
          continue;
        }
      }
    }

    if (page.isClosed?.()) return;
    if (lastResp) {
      await route.fulfill({ response: lastResp }).catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });
}

export function extractMuseVmAuthCode(bodyText) {
  const safe = String(bodyText || '').trim();
  if (!safe) return null;
  try {
    const parsed = JSON.parse(safe);
    if (typeof parsed?.code === 'string' && SAFE_ERROR_CODE_RE.test(parsed.code.trim())) {
      return parsed.code.trim();
    }
    if (typeof parsed?.error === 'string' && VM_AUTH_TEXT_RE.test(parsed.error)) {
      return 'hatch_vm_auth_no_match';
    }
  } catch {
    if (VM_AUTH_TEXT_RE.test(safe)) return 'hatch_vm_auth_no_match';
  }
  return null;
}

export function createMuseVmAuthTracker(page, museOrigin) {
  const normalizedOrigin = new URL(museOrigin).origin;
  let failed = false;
  let detail = null;
  let seq = 0;
  /** @type {Set<Promise<void>>} */
  const pendingReads = new Set();

  page.on('response', (response) => {
    let url;
    try {
      url = new URL(response.url());
    } catch {
      return;
    }
    if (url.origin !== normalizedOrigin || url.pathname !== '/api/hatch/token') return;

    const status = response.status();
    if (status >= 200 && status < 300) {
      seq += 1;
      failed = false;
      detail = null;
      return;
    }
    if (status !== 401 && status !== 403) return;

    const mySeq = ++seq;
    if (status === 401) {
      failed = true;
      detail = 'muse_vm_auth_unavailable';
    }
    const readPromise = new Promise((resolve) => resolve(response.text()))
      .then((text) => {
        if (mySeq !== seq) return;
        const code = extractMuseVmAuthCode(text);
        if (status === 401 && code) {
          detail = code;
        } else if (status === 403 && code && VM_AUTH_TEXT_RE.test(text)) {
          failed = true;
          detail = code;
        }
      })
      .catch(() => {})
      .finally(() => {
        pendingReads.delete(readPromise);
      });
    pendingReads.add(readPromise);
  });

  return {
    async getState(timeoutMs = 250) {
      if (pendingReads.size > 0) {
        await Promise.race([
          Promise.allSettled([...pendingReads]),
          defaultSleep(timeoutMs),
        ]);
      }
      return { failed, detail };
    },
  };
}
