const DEFAULT_ANDROID_GITHUB_REPO = 'tomaasz/agent-lb';
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const ANDROID_TAG_RE = /^android-v(\d+)\.(\d+)\.(\d+)$/;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_FAILURE_BACKOFF_MS = 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 3000;

export function isValidGithubRepo(repo) {
  if (typeof repo !== 'string') return false;
  const trimmed = repo.trim();
  if (!GITHUB_REPO_RE.test(trimmed)) return false;
  const [owner, name] = trimmed.split('/');
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..';
}

export function resolveAndroidGithubRepo(config = {}, env = process.env) {
  const candidate = String(
    config?.android?.githubRepo || env?.ANDROID_GITHUB_REPO || DEFAULT_ANDROID_GITHUB_REPO,
  ).trim();
  return isValidGithubRepo(candidate) ? candidate : DEFAULT_ANDROID_GITHUB_REPO;
}

export function fallbackAndroidReleasesUrl(repo) {
  const safeRepo = isValidGithubRepo(repo) ? repo.trim() : DEFAULT_ANDROID_GITHUB_REPO;
  return `https://github.com/${safeRepo}/releases`;
}

export function parseTrustedAndroidDownloadUrl(url, repo) {
  if (typeof url !== 'string' || !url.startsWith('https://github.com/')) return null;
  if (/[\x00-\x20\x7f]/.test(url)) return null;
  if (!isValidGithubRepo(repo)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return null;
    if (parsed.username || parsed.password || parsed.port) return null;
    const prefix = `/${repo.trim()}/releases/download/`;
    if (!parsed.pathname.startsWith(prefix) || !parsed.pathname.endsWith('.apk')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function isTrustedAndroidDownloadUrl(url, repo) {
  return parseTrustedAndroidDownloadUrl(url, repo) !== null;
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function pickLatestAndroidApkUrl(releases, repo) {
  if (!Array.isArray(releases) || !isValidGithubRepo(repo)) return null;
  let best = null;
  for (const rel of releases) {
    if (!rel || rel.draft === true || rel.prerelease === true) continue;
    const tag = typeof rel.tag_name === 'string' ? rel.tag_name.trim() : '';
    const match = ANDROID_TAG_RE.exec(tag);
    if (!match) continue;
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const releaseAsset = assets.find(
      (a) => a && a.name === 'app-release.apk' && parseTrustedAndroidDownloadUrl(a.browser_download_url, repo),
    );
    const debugAsset = assets.find(
      (a) => a && a.name === 'app-debug.apk' && parseTrustedAndroidDownloadUrl(a.browser_download_url, repo),
    );
    const chosen = releaseAsset || debugAsset;
    const safeUrl = chosen ? parseTrustedAndroidDownloadUrl(chosen.browser_download_url, repo) : null;
    if (!safeUrl) continue;
    const version = [Number(match[1]), Number(match[2]), Number(match[3])];
    const isSignedRelease = Boolean(releaseAsset);
    // Prefer signed app-release.apk over debug-only releases (matching Android updater signing rules).
    const better =
      !best ||
      (isSignedRelease && !best.isSignedRelease) ||
      (isSignedRelease === best.isSignedRelease && compareSemver(version, best.version) > 0);
    if (better) {
      best = { version, isSignedRelease, url: safeUrl };
    }
  }
  return best ? best.url : null;
}

export function createAndroidDownloadResolver({
  repo = DEFAULT_ANDROID_GITHUB_REPO,
  getRepo = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  ttlMs = DEFAULT_CACHE_TTL_MS,
  failureBackoffMs = DEFAULT_FAILURE_BACKOFF_MS,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
} = {}) {
  let cachedRepo = null;
  let cachedUrl = null;
  let cachedAt = 0;
  let failedAt = 0;
  let inflight = null;

  return async function resolveDownloadUrl() {
    const rawRepo = typeof getRepo === 'function' ? getRepo() : repo;
    const safeRepo = isValidGithubRepo(rawRepo) ? rawRepo.trim() : DEFAULT_ANDROID_GITHUB_REPO;
    const fallbackUrl = fallbackAndroidReleasesUrl(safeRepo);
    if (cachedRepo !== safeRepo) {
      cachedRepo = safeRepo;
      cachedUrl = null;
      cachedAt = 0;
      failedAt = 0;
      inflight = null;
    }
    const t = now();
    if (cachedUrl && t - cachedAt < ttlMs) return cachedUrl;
    if (failedAt && t - failedAt < failureBackoffMs) return cachedUrl || fallbackUrl;
    if (typeof fetchImpl !== 'function') return cachedUrl || fallbackUrl;
    if (!inflight) {
      const targetRepo = safeRepo;
      const run = (async () => {
        try {
          const res = await fetchImpl(
            `https://api.github.com/repos/${targetRepo}/releases?per_page=20`,
            {
              headers: {
                Accept: 'application/vnd.github+json',
                'User-Agent': 'AgentLB-Dashboard',
              },
              signal: AbortSignal.timeout(timeoutMs),
            },
          );
          if (!res || !res.ok) {
            if (cachedRepo === targetRepo) failedAt = now();
            return (cachedRepo === targetRepo && cachedUrl) || fallbackUrl;
          }
          const payload = await res.json();
          const apkUrl = pickLatestAndroidApkUrl(payload, targetRepo);
          if (apkUrl) {
            if (cachedRepo === targetRepo) {
              cachedUrl = apkUrl;
              cachedAt = now();
              failedAt = 0;
            }
            return apkUrl;
          }
          if (cachedRepo === targetRepo) failedAt = now();
          return (cachedRepo === targetRepo && cachedUrl) || fallbackUrl;
        } catch {
          if (cachedRepo === targetRepo) failedAt = now();
          return (cachedRepo === targetRepo && cachedUrl) || fallbackUrl;
        } finally {
          if (inflight === run) inflight = null;
        }
      })();
      inflight = run;
    }
    return inflight;
  };
}
