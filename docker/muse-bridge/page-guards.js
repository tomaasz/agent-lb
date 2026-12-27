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

// Never dismiss approval dialogs, Settings modals, login prompts, or token-limit warnings.
// Use Unicode letter/digit boundaries (`iu`) so Polish diacritics (e.g. "Zaloguj się", "Łączniki", "Zatwierdź") match reliably.
const PROTECTED_OVERLAY_RE = /(?<![\p{L}\p{N}_])(?:allow|approve|deny|reject|confirm|continue|permission|zezw[oó]l|zatwierd[zź]|odm[oó]w|odrzu[cć]|potwierd[zź]|kontynuuj|zgoda|zgod[eę]|needs\s+approval|wymaga\s+zatwierdzenia|google\s*drive|dysk\s+google|settings|ustawienia|general|og[oó]lne|usage|u[zż]ycie|wykorzystanie|zu[zż]ycie|connectors|[lł][aą]czniki|integrations|integracje|browser|przegl[aą]darka|wallet|portfel|devices|urz[aą]dzenia|free\s+plan|plan\s+bezp[lł]atny|data\s+controls|kontrola\s+danych|log\s+in|sign\s+in|zaloguj|muse\s+is\s+disconnected|muse\s+jest\s+od[lł][aą]czony|to\s+use\s+muse\s+again|aby\s+ponownie\s+korzysta[cć]\s+z\s+muse|create\s+an\s+account|utw[oó]rz\s+konto|password|has[lł]o|two-factor|token\s+limit|usage\s+limit|message\s+limit|daily\s+limit|weekly\s+limit|limit\s+token[oó]w|limit\s+u[zż]ycia|limit\s+wiadomo[sś]ci|limit\s+dzienny|limit\s+tygodniowy|out\s+of\s+(?:credits|tokens)|quota\s+exceeded|too\s+many\s+requests|try\s+again\s+later|spr[oó]buj\s+ponownie\s+p[oó][zź]niej|reached\s+your\s+limit|osi[aą]gni[eę]to\s+limit)(?![\p{L}\p{N}_])/iu;

const PROMO_OVERLAY_RULES = [
  {
    kind: 'muse_network_promo',
    re: /(?:tw[oó]j\s+muse\.\s*ich\s+muse|your\s+muse\.\s*their\s+muse|przejd[zź]\s+do\s+muse\s+network|go\s+to\s+muse\s+network|po[lł][aą]czy[cć]\s+swojego\s+muse\s+z\s+muse\s+innych|connect\s+your\s+muse\s+with\s+other|introducing\s+muse\s+network|przedstawiamy\s+muse\s+network)/iu,
  },
  {
    kind: 'desktop_app_promo',
    re: /(?:poznaj\s+aplikacj[eę]\s+muse|pobierz\s+(?:aplikacj[eę]\s+muse\s+)?dla\s+systemu\s+(?:windows|macos|mac|linux)|get\s+the\s+muse\s+app|meet\s+the\s+muse\s+app|download\s+(?:muse\s+)?for\s+(?:windows|macos|mac|linux)|muse\s+(?:desktop|windows|mac)\s+app)/iu,
  },
  {
    kind: 'whats_new_promo',
    re: /(?:what['’]?s\s+new\s+in\s+muse|co\s+nowego\s+w\s+muse|introducing\s+shared\s+spaces|przedstawiamy\s+wsp[oó]lne\s+przestrzenie|try\s+shared\s+spaces|wypr[oó]buj\s+wsp[oó]lne\s+przestrzenie)/iu,
  },
];

export function classifyMusePromoOverlayText(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  if (normalized.length < 12 || normalized.length > 1400) return null;
  if (PROTECTED_OVERLAY_RE.test(normalized)) return null;
  for (const rule of PROMO_OVERLAY_RULES) {
    if (rule.re.test(normalized)) return rule.kind;
  }
  return null;
}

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

export async function dismissMusePromoOverlays(page, {
  maxPasses = 4,
  waitMs = 300,
  sleep = defaultSleep,
} = {}) {
  const dismissedKinds = [];
  if (!page || typeof page.evaluate !== 'function') {
    return { dismissed: 0, kinds: dismissedKinds };
  }

  const ruleSpecs = PROMO_OVERLAY_RULES.map((r) => ({ kind: r.kind, source: r.re.source, flags: r.re.flags }));
  const protectedSource = PROTECTED_OVERLAY_RE.source;
  const protectedFlags = PROTECTED_OVERLAY_RE.flags;
  const attempted = new Set();

  for (let pass = 0; pass < maxPasses; pass += 1) {
    if (page.isClosed?.()) break;
    const rawResult = await page.evaluate(({ protectedSrc, protectedFlg, rules }) => {
      const protectedRe = new RegExp(protectedSrc, protectedFlg || 'iu');
      const compiledRules = rules.map((r) => ({ kind: r.kind, re: new RegExp(r.source, r.flags || 'iu') }));
      const closeLabelRe = /^(?:close|dismiss|zamknij|odrzu[cć]|hide|ukryj|not\s+now|nie\s+teraz|skip|pomi[nń]|got\s+it|rozumiem)$/iu;
      const closeAriaPartRe = /(?<![\p{L}\p{N}_])(?:close|dismiss|zamknij)(?![\p{L}\p{N}_])/iu;
      const closeGlyphRe = /^[×✕✖xX]$/;
      const vw = window.innerWidth || 1440;
      const vh = window.innerHeight || 960;

      const isVisibleEl = (el) => {
        if (!el || el.closest('[aria-hidden="true"]')) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 12 || r.height < 12) return false;
        if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return false;
        for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
          const st = window.getComputedStyle(cur);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        }
        return true;
      };

      const extractCleanText = (root) => {
        const parts = [];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const p = node.parentElement;
          if (p && /^(SCRIPT|STYLE|NOSCRIPT|SVG)$/.test(p.tagName)) continue;
          const t = (node.nodeValue || '').trim();
          if (t) parts.push(t);
        }
        return parts.join(' ').replace(/\s+/g, ' ').trim();
      };

      const classifyText = (raw) => {
        const text = String(raw || '').replace(/\s+/g, ' ').trim();
        if (text.length < 12 || text.length > 1400) return null;
        if (protectedRe.test(text)) return null;
        for (const r of compiledRules) {
          if (r.re.test(text)) return r.kind;
        }
        return null;
      };

      const resolveCardRectForButton = (btn, outerContainer) => {
        const outerRect = outerContainer.getBoundingClientRect();
        if (outerRect.width <= vw * 0.85 && outerRect.height <= vh * 0.85) return outerRect;
        // Full-viewport dialog wrapper: find the inner centered modal card containing this button
        let cur = btn.parentElement;
        while (cur && cur !== outerContainer) {
          const r = cur.getBoundingClientRect();
          if (r.width >= 200 && r.height >= 140 && r.width <= vw * 0.85 && r.height <= vh * 0.85) {
            return r;
          }
          cur = cur.parentElement;
        }
        return outerRect;
      };

      const findCloseButtonIn = (container) => {
        const buttons = Array.from(container.querySelectorAll('button, [role="button"]'));
        const scored = [];
        for (const btn of buttons) {
          if (!isVisibleEl(btn)) continue;
          const br = btn.getBoundingClientRect();
          const box = resolveCardRectForButton(btn, container);
          const aria = ((btn.getAttribute('aria-label') || '') + ' ' + (btn.getAttribute('title') || '')).trim();
          const txt = (btn.textContent || '').replace(/\s+/g, ' ').trim();
          const hasSvg = Boolean(btn.querySelector('svg'));
          const inTopRight = br.right >= box.right - 72 && br.top <= box.top + 72;

          let score = 0;
          if (closeLabelRe.test(aria) || closeAriaPartRe.test(aria)) score = 100;
          else if (closeGlyphRe.test(txt) || closeLabelRe.test(txt)) score = 90;
          else if (!txt && hasSvg && br.width <= 48 && br.height <= 48 && inTopRight) score = 70;
          else continue;

          if (inTopRight) score += 15;
          scored.push({
            score,
            x: Math.round(br.left + br.width / 2),
            y: Math.round(br.top + br.height / 2),
          });
        }
        scored.sort((a, b) => b.score - a.score);
        return scored[0] || null;
      };

      const candidates = [];

      // 1. Check explicit modal/dialog overlays first (reverse DOM order so top-most portal modal wins)
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], [role="alertdialog"]'));
      for (let i = dialogs.length - 1; i >= 0; i -= 1) {
        const dlg = dialogs[i];
        if (!isVisibleEl(dlg)) continue;
        if (dlg.querySelector('[role="log"], textarea')) continue;
        const kind = classifyText(extractCleanText(dlg));
        if (!kind) continue;
        const closeBtn = findCloseButtonIn(dlg);
        if (closeBtn) {
          candidates.push({ kind, isModal: true, explicitClose: true, area: 0, domOrder: i, method: 'click', x: closeBtn.x, y: closeBtn.y });
        }
        // Always append Escape as secondary fallback for modal overlays in case the click did not close it
        candidates.push({ kind, isModal: true, explicitClose: false, area: 0, domOrder: i, method: 'escape', x: 0, y: 0 });
      }

      // 2. Check non-dialog floating promo cards (e.g. bottom-left "Poznaj aplikację Muse dla systemu Windows")
      const floating = [];
      const allButtons = Array.from(document.querySelectorAll('button, [role="button"]'));
      for (let bIdx = 0; bIdx < allButtons.length; bIdx += 1) {
        const btn = allButtons[bIdx];
        if (btn.closest('[role="log"], nav, [role="navigation"]') || !isVisibleEl(btn)) continue;
        const br = btn.getBoundingClientRect();
        const aria = ((btn.getAttribute('aria-label') || '') + ' ' + (btn.getAttribute('title') || '')).trim();
        const txt = (btn.textContent || '').replace(/\s+/g, ' ').trim();
        const hasSvg = Boolean(btn.querySelector('svg'));
        const explicitClose = closeLabelRe.test(aria)
          || closeAriaPartRe.test(aria)
          || closeGlyphRe.test(txt)
          || closeLabelRe.test(txt);
        const iconOnlyClose = !txt && hasSvg && br.width <= 48 && br.height <= 48;
        if (!explicitClose && !iconOnlyClose) continue;

        let cur = btn.parentElement;
        for (let depth = 0; depth < 7 && cur && cur !== document.body && cur !== document.documentElement; depth += 1) {
          if (cur.querySelector('[role="log"], textarea, nav, [role="navigation"]')) break;
          const cr = cur.getBoundingClientRect();
          if (cr.width > vw * 0.85 && cr.height > vh * 0.85) break;
          const kind = classifyText(extractCleanText(cur));
          if (kind) {
            const inTopRight = br.right >= cr.right - 72 && br.top <= cr.top + 72;
            if (explicitClose || inTopRight) {
              floating.push({
                kind,
                isModal: false,
                explicitClose,
                area: Math.round(cr.width * cr.height),
                domOrder: bIdx,
                method: 'click',
                x: Math.round(br.left + br.width / 2),
                y: Math.round(br.top + br.height / 2),
              });
              break;
            }
          }
          cur = cur.parentElement;
        }
      }
      // Prefer explicit close labels, then smallest matching card container (tightest promo card over outer wrappers)
      floating.sort((a, b) => (Number(b.explicitClose) - Number(a.explicitClose)) || (a.area - b.area) || (b.domOrder - a.domOrder));
      candidates.push(...floating);

      return candidates;
    }, { protectedSrc: protectedSource, protectedFlg: protectedFlags, rules: ruleSpecs }).catch(() => []);

    const list = Array.isArray(rawResult) ? rawResult : (rawResult ? [rawResult] : []);
    const target = list.find((c) => c && !attempted.has(`${c.kind}:${c.method}:${c.x},${c.y}`));
    if (!target) break;
    attempted.add(`${target.kind}:${target.method}:${target.x},${target.y}`);

    if (target.method === 'escape') {
      await page.keyboard?.press?.('Escape').catch(() => {});
    } else {
      await page.mouse?.click?.(target.x, target.y).catch(() => {});
    }
    dismissedKinds.push(target.kind);
    await sleep(waitMs);
  }

  return { dismissed: dismissedKinds.length, kinds: dismissedKinds };
}

export function isBlankOrBrowserErrorUrl(urlStr) {
  const u = String(urlStr || '').trim();
  return !u || u === 'about:blank' || u.startsWith('chrome-error://');
}

export async function gotoMuseWith503Retry(page, targetUrl, museOrigin, {
  timeoutMs = 30000,
  retryDelayMs = 2000,
  sleep = defaultSleep,
  onBeforeRetry = null,
} = {}) {
  try {
    let doc = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    if (doc?.status?.() === 503 && new URL(doc.url()).origin === museOrigin) {
      await sleep(retryDelayMs);
      if (typeof onBeforeRetry === 'function') onBeforeRetry();
      doc = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      if (doc?.status?.() === 503 && new URL(doc.url()).origin === museOrigin) {
        return { ok: false, detail: 'muse_upstream_unavailable' };
      }
    }
    return { ok: true, doc };
  } catch (navErr) {
    return { ok: false, detail: `navigation_failed: ${String(navErr?.message || navErr).slice(0, 120)}` };
  }
}

export async function reloadMuseOnTransient503(page, museOrigin, {
  timeoutMs = 25000,
  retryDelayMs = 2000,
  sleep = defaultSleep,
  onBeforeRetry = null,
} = {}) {
  try {
    await sleep(retryDelayMs);
    if (typeof onBeforeRetry === 'function') onBeforeRetry();
    const doc = await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
    const curUrl = typeof page.url === 'function' ? page.url() : '';
    if (isBlankOrBrowserErrorUrl(curUrl)) {
      return { ok: false, detail: 'navigation_blank_page' };
    }
    if (doc?.status?.() === 503 && new URL(doc.url()).origin === museOrigin) {
      return { ok: false, detail: 'muse_upstream_unavailable' };
    }
    return { ok: true, doc, url: curUrl };
  } catch (reloadErr) {
    return { ok: false, detail: `reload_failed: ${String(reloadErr?.message || reloadErr).slice(0, 120)}` };
  }
}
