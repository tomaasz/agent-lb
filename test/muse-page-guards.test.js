import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import {
  createImmutableAssetCache,
  isCacheableImmutableAsset,
  installMuseImmutableAssetRoute,
  createMuseVmAuthTracker,
  classifyMusePromoOverlayText,
  dismissMusePromoOverlays,
  gotoMuseWith503Retry,
  reloadMuseOnTransient503,
} from '../docker/muse-bridge/page-guards.js';

function createFakePage() {
  const emitter = new EventEmitter();
  let routeEntry = null;
  return {
    on: (ev, fn) => emitter.on(ev, fn),
    emit: (ev, arg) => emitter.emit(ev, arg),
    async route(pattern, handler) {
      routeEntry = { pattern, handler };
    },
    getRoute: () => routeEntry,
  };
}

test('immutable asset cache enforces LRU eviction, byte bounds, and strips unsafe headers', () => {
  const cache = createImmutableAssetCache({ maxBytes: 10, maxEntries: 2, maxItemBytes: 8 });
  assert.equal(cache.set('a', {
    headers: {
      'content-type': 'application/javascript',
      'cache-control': 'public, max-age=31536000, immutable',
      'content-encoding': 'br',
      'content-length': '2',
      'set-cookie': 'bad=1',
    },
    body: Buffer.from('12345'),
  }), true);
  assert.equal(cache.set('b', {
    headers: { 'content-type': 'text/css' },
    body: Buffer.from('67890'),
  }), true);
  assert.equal(cache.size, 2);
  assert.equal(cache.bytes, 10);

  // Touch 'a' so 'b' becomes least-recently used
  const hitA = cache.get('a');
  assert.deepEqual(hitA.headers, {
    'content-type': 'application/javascript',
    'cache-control': 'public, max-age=31536000, immutable',
  });

  // Adding 'c' evicts 'b'
  assert.equal(cache.set('c', { headers: {}, body: Buffer.from('abcde') }), true);
  assert.equal(cache.get('b'), null);
  assert.ok(cache.get('a'));
  assert.ok(cache.get('c'));

  // Oversized or empty items are ignored
  assert.equal(cache.set('big', { headers: {}, body: Buffer.alloc(9, 1) }), false);
  assert.equal(cache.set('empty', { headers: {}, body: Buffer.alloc(0) }), false);
});

test('isCacheableImmutableAsset rejects non-immutable, private, non-GET, or Set-Cookie responses', () => {
  const origin = 'https://muse.ai';
  const url = 'https://muse.ai/_next/static/immutable/chunks/abc.js';
  assert.equal(isCacheableImmutableAsset(url, origin, 'GET', 200, {
    'cache-control': 'public,max-age=31536000,immutable',
  }), true);
  assert.equal(isCacheableImmutableAsset(url, origin, 'GET', 200, {
    'cache-control': 'public,max-age=31536000,immutable',
    'set-cookie': 'sid=1',
  }), false);
  assert.equal(isCacheableImmutableAsset(url, origin, 'GET', 200, {
    'cache-control': 'private, immutable',
  }), false);
  assert.equal(isCacheableImmutableAsset(url, origin, 'POST', 200, {
    'cache-control': 'public, immutable',
  }), false);
  assert.equal(isCacheableImmutableAsset('https://muse.ai/api/hatch/token', origin, 'GET', 200, {
    'cache-control': 'public, immutable',
  }), false);
  assert.equal(isCacheableImmutableAsset('https://evil.example/_next/static/immutable/a.js', origin, 'GET', 200, {
    'cache-control': 'public, immutable',
  }), false);
});

test('installMuseImmutableAssetRoute retries 503s, caches clean decoded body, and serves subsequent hits from memory', async () => {
  const page = createFakePage();
  const cache = createImmutableAssetCache();
  const delays = [];
  await installMuseImmutableAssetRoute(page, 'https://muse.ai', {
    cache,
    maxRetries: 3,
    retryBaseDelayMs: 10,
    sleep: async (ms) => { delays.push(ms); },
  });

  const url = 'https://muse.ai/_next/static/immutable/chunks/chunk1.js';
  assert.equal(page.getRoute().pattern, 'https://muse.ai/_next/static/immutable/**');

  let fetchCalls = 0;
  const fulfilled = [];
  const makeRoute = () => ({
    request: () => ({ method: () => 'GET', url: () => url }),
    async fetch() {
      fetchCalls += 1;
      if (fetchCalls <= 2) {
        return { status: () => 503, headers: () => ({}), body: async () => Buffer.from('') };
      }
      return {
        status: () => 200,
        headers: () => ({
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'public,max-age=31536000,immutable',
          'content-encoding': 'br',
          'content-length': '5',
        }),
        body: async () => Buffer.from('console.log("ok");'),
      };
    },
    async fulfill(payload) { fulfilled.push(payload); },
    async continue() {},
  });

  // First request retries twice on 503 then caches on 200 without content-encoding/content-length
  await page.getRoute().handler(makeRoute());
  assert.equal(fetchCalls, 3);
  assert.deepEqual(delays, [10, 20]);
  assert.equal(fulfilled.length, 1);
  assert.equal(fulfilled[0].status, 200);
  assert.equal(fulfilled[0].headers['content-encoding'], undefined);
  assert.equal(fulfilled[0].headers['content-length'], undefined);
  assert.equal(fulfilled[0].body.toString('utf8'), 'console.log("ok");');

  // Second request is served directly from cache with zero network fetches
  await page.getRoute().handler(makeRoute());
  assert.equal(fetchCalls, 3);
  assert.equal(fulfilled.length, 2);
  assert.equal(fulfilled[1].body.toString('utf8'), 'console.log("ok");');
});

test('installMuseImmutableAssetRoute passes persistent 503 through after exhausting retries', async () => {
  const page = createFakePage();
  const cache = createImmutableAssetCache();
  await installMuseImmutableAssetRoute(page, 'https://muse.ai', {
    cache,
    maxRetries: 2,
    retryBaseDelayMs: 1,
    sleep: async () => {},
  });

  const url = 'https://muse.ai/_next/static/immutable/chunks/down.js';
  let fetchCalls = 0;
  let fulfilled = null;
  const resp503 = { status: () => 503, headers: () => ({}), body: async () => Buffer.from('') };
  await page.getRoute().handler({
    request: () => ({ method: () => 'GET', url: () => url }),
    async fetch() {
      fetchCalls += 1;
      return resp503;
    },
    async fulfill(payload) { fulfilled = payload; },
    async continue() {},
  });

  assert.equal(fetchCalls, 3);
  assert.equal(fulfilled.response, resp503);
  assert.equal(cache.size, 0);
});

test('installMuseImmutableAssetRoute disables redirects, skips caching mismatched final URLs, and stops when page closes', async () => {
  let closed = false;
  const page = { ...createFakePage(), isClosed: () => closed };
  const cache = createImmutableAssetCache();
  await installMuseImmutableAssetRoute(page, 'https://muse.ai', {
    cache,
    maxRetries: 3,
    retryBaseDelayMs: 1,
    sleep: async () => { closed = true; },
  });

  const url = 'https://muse.ai/_next/static/immutable/chunks/redir.js';
  const fetchOpts = [];
  let fulfilled = null;
  await page.getRoute().handler({
    request: () => ({ method: () => 'GET', url: () => url }),
    async fetch(opts) {
      fetchOpts.push(opts);
      return {
        status: () => 200,
        url: () => 'https://muse.ai/login',
        headers: () => ({ 'cache-control': 'public, immutable', 'content-type': 'text/html' }),
        body: async () => Buffer.from('<html>login</html>'),
      };
    },
    async fulfill(payload) { fulfilled = payload; },
    async continue() {},
  });
  assert.deepEqual(fetchOpts, [{ maxRedirects: 0 }]);
  assert.equal(cache.size, 0);
  assert.ok(fulfilled?.response);

  // When page closes during retry sleep, no further fetches are attempted
  let retryFetches = 0;
  closed = false;
  await page.getRoute().handler({
    request: () => ({ method: () => 'GET', url: () => url }),
    async fetch() {
      retryFetches += 1;
      return { status: () => 503, headers: () => ({}), body: async () => Buffer.from('') };
    },
    async fulfill() { throw new Error('should not fulfill closed page'); },
    async continue() { throw new Error('should not continue closed page'); },
  });
  assert.equal(retryFetches, 1);
});

test('createMuseVmAuthTracker flags 401 hatch_vm_auth_no_match and ignores stale reads after a newer 200', async () => {
  const page = createFakePage();
  const tracker = createMuseVmAuthTracker(page, 'https://muse.ai');

  // Unrelated path or origin does not trigger failure
  page.emit('response', {
    url: () => 'https://muse.ai/api/other',
    status: () => 401,
    text: async () => '{"code":"hatch_vm_auth_no_match"}',
  });
  page.emit('response', {
    url: () => 'https://other.example/api/hatch/token',
    status: () => 401,
    text: async () => '{"code":"hatch_vm_auth_no_match"}',
  });
  assert.deepEqual(await tracker.getState(), { failed: false, detail: null });

  // 401 on /api/hatch/token flags login required with exact code
  page.emit('response', {
    url: () => 'https://muse.ai/api/hatch/token',
    status: () => 401,
    text: async () => JSON.stringify({
      error: 'Gateway VM auth token unavailable',
      code: 'hatch_vm_auth_no_match',
    }),
  });
  assert.deepEqual(await tracker.getState(), { failed: true, detail: 'hatch_vm_auth_no_match' });

  // Stale async 403/401 body read resolving after a newer 200 must not flip state back to failed
  let resolveSlowBody;
  page.emit('response', {
    url: () => 'https://muse.ai/api/hatch/token',
    status: () => 403,
    text: () => new Promise((r) => { resolveSlowBody = r; }),
  });
  page.emit('response', {
    url: () => 'https://muse.ai/api/hatch/token',
    status: () => 200,
    text: async () => '{"token":"ok"}',
  });
  resolveSlowBody(JSON.stringify({ code: 'hatch_vm_auth_no_match' }));
  assert.deepEqual(await tracker.getState(), { failed: false, detail: null });
});

test('classifyMusePromoOverlayText matches Muse Network & desktop promos while strictly protecting Settings, approvals, and limits', () => {
  // Real Polish promo overlays from Muse UI
  assert.equal(
    classifyMusePromoOverlayText(
      'Twój Muse. Ich Muse. W kontakcie. Dzięki Muse Network możesz połączyć swojego Muse z Muse innych osób, aby wspólnie wykonywać zadania, pracować nad projektami i uzgadniać plany. Przejdź do Muse Network',
    ),
    'muse_network_promo',
  );
  assert.equal(
    classifyMusePromoOverlayText(
      'Poznaj aplikację Muse dla systemu Windows Korzystaj z aplikacji Muse na komputerze – wystarczy kliknięcie lub skrót, a Twoje pliki i aplikacje będą zawsze pod ręką. Pobierz dla systemu Windows',
    ),
    'desktop_app_promo',
  );
  // English equivalents
  assert.equal(
    classifyMusePromoOverlayText('Your Muse. Their Muse. Connected. Go to Muse Network to collaborate.'),
    'muse_network_promo',
  );
  assert.equal(
    classifyMusePromoOverlayText('Get the Muse app for macOS. Download Muse for macOS for faster access.'),
    'desktop_app_promo',
  );

  // Protected UI surfaces must NEVER be classified as dismissible promos
  assert.equal(
    classifyMusePromoOverlayText('Ustawienia Ogólne Przejdź do Muse Network'),
    null,
  );
  assert.equal(
    classifyMusePromoOverlayText('Łączniki Przejdź do Muse Network'),
    null,
  );
  assert.equal(
    classifyMusePromoOverlayText('Zatwierdź połączenie lub Odrzuć — Przejdź do Muse Network'),
    null,
  );
  assert.equal(
    classifyMusePromoOverlayText('Wymaga zatwierdzenia: Dysk Google — Zezwól na zapis w folderze _akta_trans_exchange'),
    null,
  );
  assert.equal(
    classifyMusePromoOverlayText('Osiągnięto limit tygodniowy tokenów. Limit użycia zresetuje się 31 gru.'),
    null,
  );
  assert.equal(
    classifyMusePromoOverlayText('Limit wiadomości przekroczony — spróbuj ponownie później. Przejdź do Muse Network'),
    null,
  );
  assert.equal(
    classifyMusePromoOverlayText('Zaloguj się ponownie, aby przejść do Muse Network'),
    null,
  );
  assert.equal(
    classifyMusePromoOverlayText('Muse jest odłączony. Aby ponownie korzystać z Muse, zaloguj się.'),
    null,
  );
});

test('dismissMusePromoOverlays closes stacked modal and floating promo card sequentially, falls back to next candidate if first fails, and stops on repeat', async () => {
  const clicks = [];
  const keys = [];
  const queue = [
    [
      { kind: 'muse_network_promo', isModal: true, method: 'click', x: 650, y: 230 },
      { kind: 'muse_network_promo', isModal: true, method: 'escape', x: 0, y: 0 },
      { kind: 'desktop_app_promo', isModal: false, method: 'click', x: 318, y: 468 },
    ],
    [
      { kind: 'desktop_app_promo', isModal: false, method: 'click', x: 318, y: 468 },
    ],
    [],
  ];
  const fakePage = {
    isClosed: () => false,
    async evaluate() {
      return queue.shift() ?? [];
    },
    mouse: {
      async click(x, y) { clicks.push([x, y]); },
    },
    keyboard: {
      async press(k) { keys.push(k); },
    },
  };

  const res = await dismissMusePromoOverlays(fakePage, { waitMs: 1, sleep: async () => {} });
  assert.deepEqual(res, { dismissed: 2, kinds: ['muse_network_promo', 'desktop_app_promo'] });
  assert.deepEqual(clicks, [[650, 230], [318, 468]]);
  assert.deepEqual(keys, []);

  // If clicking modal fails to dismiss it, fallback tries Escape and then moves on to the floating card without looping
  const stuckClicks = [];
  const stuckKeys = [];
  const stuckPage = {
    isClosed: () => false,
    async evaluate() {
      return [
        { kind: 'muse_network_promo', isModal: true, method: 'click', x: 650, y: 230 },
        { kind: 'muse_network_promo', isModal: true, method: 'escape', x: 0, y: 0 },
        { kind: 'desktop_app_promo', isModal: false, method: 'click', x: 318, y: 468 },
      ];
    },
    mouse: { async click(x, y) { stuckClicks.push([x, y]); } },
    keyboard: { async press(k) { stuckKeys.push(k); } },
  };
  const stuckRes = await dismissMusePromoOverlays(stuckPage, { maxPasses: 5, waitMs: 1, sleep: async () => {} });
  assert.deepEqual(stuckRes, { dismissed: 3, kinds: ['muse_network_promo', 'muse_network_promo', 'desktop_app_promo'] });
  assert.deepEqual(stuckClicks, [[650, 230], [318, 468]]);
  assert.deepEqual(stuckKeys, ['Escape']);
});

test('gotoMuseWith503Retry retries transient 503 once and reloadMuseOnTransient503 maps reload errors/chrome-error to error state (never login_required)', async () => {
  // 1. gotoMuseWith503Retry recovers when second attempt returns 200
  let gotoCalls = 0;
  let resetCalls = 0;
  const recoveringPage = {
    async goto() {
      gotoCalls += 1;
      return gotoCalls === 1
        ? { status: () => 503, url: () => 'https://muse.ai/' }
        : { status: () => 200, url: () => 'https://muse.ai/' };
    },
  };
  const okNav = await gotoMuseWith503Retry(recoveringPage, 'https://muse.ai/', 'https://muse.ai', {
    retryDelayMs: 0,
    sleep: async () => {},
    onBeforeRetry: () => { resetCalls += 1; },
  });
  assert.equal(okNav.ok, true);
  assert.equal(gotoCalls, 2);
  assert.equal(resetCalls, 1);

  // 2. Persistent 503 returns muse_upstream_unavailable
  const downPage = {
    async goto() { return { status: () => 503, url: () => 'https://muse.ai/' }; },
  };
  const downNav = await gotoMuseWith503Retry(downPage, 'https://muse.ai/', 'https://muse.ai', {
    retryDelayMs: 0,
    sleep: async () => {},
  });
  assert.deepEqual(downNav, { ok: false, detail: 'muse_upstream_unavailable' });

  // 3. reloadMuseOnTransient503 returns explicit error when reload throws or lands on chrome-error://
  const errReloadPage = {
    async reload() { throw new Error('net::ERR_CONNECTION_RESET'); },
    url: () => 'chrome-error://chromewebdata/',
  };
  const errReload = await reloadMuseOnTransient503(errReloadPage, 'https://muse.ai', {
    retryDelayMs: 0,
    sleep: async () => {},
  });
  assert.equal(errReload.ok, false);
  assert.match(errReload.detail, /^reload_failed: net::ERR_CONNECTION_RESET/);

  const blankReloadPage = {
    async reload() { return { status: () => 200, url: () => 'chrome-error://chromewebdata/' }; },
    url: () => 'chrome-error://chromewebdata/',
  };
  const blankReload = await reloadMuseOnTransient503(blankReloadPage, 'https://muse.ai', {
    retryDelayMs: 0,
    sleep: async () => {},
  });
  assert.deepEqual(blankReload, { ok: false, detail: 'navigation_blank_page' });
});
