import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAndroidDownloadResolver,
  fallbackAndroidReleasesUrl,
  isTrustedAndroidDownloadUrl,
  pickLatestAndroidApkUrl,
  resolveAndroidGithubRepo,
} from '../src/android-release.js';
import { renderDashboardHtml } from '../src/dashboard.js';
import { createProxyServer } from '../src/server.js';
import { AccountManager } from '../src/account-manager.js';

describe('Android APK download resolver & dashboard link', () => {
  it('picks newest non-draft android-v* release APK, ignores server tags and untrusted URLs', () => {
    const repo = 'example-org/agent-lb';
    const releases = [
      {
        tag_name: 'v2.9.0',
        draft: false,
        prerelease: false,
        assets: [{ name: 'app-release.apk', browser_download_url: `https://github.com/${repo}/releases/download/v2.9.0/app-release.apk` }],
      },
      {
        tag_name: 'android-v1.5.0',
        draft: true,
        prerelease: false,
        assets: [{ name: 'app-release.apk', browser_download_url: `https://github.com/${repo}/releases/download/android-v1.5.0/app-release.apk` }],
      },
      {
        tag_name: 'android-v1.4.0',
        draft: false,
        prerelease: false,
        assets: [
          { name: 'app-debug.apk', browser_download_url: `https://github.com/${repo}/releases/download/android-v1.4.0/app-debug.apk` },
          { name: 'app-release.apk', browser_download_url: `https://github.com/${repo}/releases/download/android-v1.4.0/app-release.apk` },
        ],
      },
      {
        tag_name: 'android-v1.3.0',
        draft: false,
        prerelease: false,
        assets: [{ name: 'app-release.apk', browser_download_url: `https://github.com/${repo}/releases/download/android-v1.3.0/app-release.apk` }],
      },
      {
        tag_name: 'android-v9.9.9',
        draft: false,
        prerelease: false,
        assets: [{ name: 'app-release.apk', browser_download_url: 'https://evil.example/releases/download/android-v9.9.9/app-release.apk' }],
      },
    ];

    assert.equal(
      pickLatestAndroidApkUrl(releases, repo),
      `https://github.com/${repo}/releases/download/android-v1.4.0/app-release.apk`,
    );
    assert.equal(isTrustedAndroidDownloadUrl(`https://github.com/${repo}/releases/download/android-v1.4.0/app-release.apk`, repo), true);
    assert.equal(isTrustedAndroidDownloadUrl(`https://github.com/${repo}/releases/download/android-v1.4.0/app\r\n-release.apk`, repo), false);
    assert.equal(isTrustedAndroidDownloadUrl('https://github.com/other/repo/releases/download/android-v1.4.0/app-release.apk', repo), false);
    assert.equal(isTrustedAndroidDownloadUrl('http://github.com/example-org/agent-lb/releases/download/android-v1.4.0/app-release.apk', repo), false);
    assert.equal(resolveAndroidGithubRepo({ android: { githubRepo: 'invalid repo!' } }, {}), 'tomaasz/agent-lb');
    assert.equal(resolveAndroidGithubRepo({ android: { githubRepo: '../evil' } }, {}), 'tomaasz/agent-lb');
    // Prefer signed app-release.apk over a newer debug-only release.
    const mixed = [
      {
        tag_name: 'android-v1.6.0',
        draft: false,
        prerelease: false,
        assets: [{ name: 'app-debug.apk', browser_download_url: `https://github.com/${repo}/releases/download/android-v1.6.0/app-debug.apk` }],
      },
      {
        tag_name: 'android-v1.4.0',
        draft: false,
        prerelease: false,
        assets: [{ name: 'app-release.apk', browser_download_url: `https://github.com/${repo}/releases/download/android-v1.4.0/app-release.apk` }],
      },
    ];
    assert.equal(
      pickLatestAndroidApkUrl(mixed, repo),
      `https://github.com/${repo}/releases/download/android-v1.4.0/app-release.apk`,
    );
  });

  it('caches resolved APK URL for ttlMs and falls back cleanly on GitHub API failure', async () => {
    let time = 1_000_000;
    let calls = 0;
    let mode = 'ok';
    const repo = 'example-org/agent-lb';
    const resolve = createAndroidDownloadResolver({
      repo,
      now: () => time,
      ttlMs: 60_000,
      fetchImpl: async () => {
        calls++;
        if (mode === 'fail') throw new Error('network down');
        return {
          ok: true,
          json: async () => [
            {
              tag_name: 'android-v1.4.0',
              draft: false,
              prerelease: false,
              assets: [{ name: 'app-release.apk', browser_download_url: `https://github.com/${repo}/releases/download/android-v1.4.0/app-release.apk` }],
            },
          ],
        };
      },
    });

    const first = await resolve();
    assert.equal(first, `https://github.com/${repo}/releases/download/android-v1.4.0/app-release.apk`);
    assert.equal(calls, 1);

    // Cached within TTL
    time += 30_000;
    assert.equal(await resolve(), first);
    assert.equal(calls, 1);

    // Transient failure after TTL keeps last valid URL and respects failure backoff.
    time += 40_000;
    mode = 'fail';
    assert.equal(await resolve(), first);
    assert.equal(calls, 2);
    // Repeated request within failure backoff does not hit GitHub API again.
    time += 5_000;
    assert.equal(await resolve(), first);
    assert.equal(calls, 2);

    // Cold HTTP 503 failure returns public GitHub Releases page and backs off.
    let coldCalls = 0;
    let coldNow = 10_000;
    const coldFail = createAndroidDownloadResolver({
      repo,
      now: () => coldNow,
      failureBackoffMs: 60_000,
      fetchImpl: async () => { coldCalls++; return { ok: false, status: 503 }; },
    });
    assert.equal(await coldFail(), fallbackAndroidReleasesUrl(repo));
    assert.equal(await coldFail(), fallbackAndroidReleasesUrl(repo));
    assert.equal(coldCalls, 1);
  });

  it('serves 302 redirect on /download/android and /agent-lb/download/android and renders dashboard download buttons', async () => {
    const html = renderDashboardHtml();
    assert.match(html, /id="btnDownloadAndroid"[^>]*href="\/download\/android"/);
    assert.match(html, /id="btnLoginDownloadAndroid"[^>]*href="\/download\/android"/);

    const expected = 'https://github.com/example-org/agent-lb/releases/download/android-v1.4.0/app-release.apk';
    const server = createProxyServer(
      new AccountManager([], 0.98),
      { proxy: { apiKey: 'admin-key' }, agy: { enabled: false } },
      { resolveAndroidDownload: async () => expected },
      null,
      null,
      null,
    );
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      for (const p of ['/download/android', '/agent-lb/download/android']) {
        const res = await fetch(`${base}${p}`, { redirect: 'manual' });
        assert.equal(res.status, 302);
        assert.equal(res.headers.get('location'), expected);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      }
      const headRes = await fetch(`${base}/download/android`, { method: 'HEAD', redirect: 'manual' });
      assert.equal(headRes.status, 302);
      assert.equal(headRes.headers.get('location'), expected);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
