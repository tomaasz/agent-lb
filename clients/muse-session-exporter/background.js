/* global chrome, importScripts, AgentLbOnboardUtils, document, window, HTMLInputElement, KeyboardEvent */
'use strict';

importScripts('onboard-utils.js');

const EXT_VERSION = '2.6.2';
const NATIVE_UPDATER_HOST = 'com.agentlb.muse_updater';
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPrivateOrTailscaleIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 127 && b === 0 && c === 0 && d === 1) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 10) return true;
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
  if (!sender.tab) return true;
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

const ALLOWED_AUTOFILL_HOSTS_RE = /(?:^|\.)(?:muse\.ai|auth\.meta\.com|accountscenter\.meta\.com|meta\.ai)$/i;
const TMAIL_AUTO_OTP_DOMAINS = new Set(['wapium.com', 'tmailgo.com', 'tmail.pk']);
const TUAN89_AUTO_OTP_DOMAINS = new Set(['tuan89.site', 'shoptoolgiare.com']);
const AUTO_RENEW_ALARM = 'agentlb_muse_auto_renew';
const DEFAULT_AUTO_RENEW_INTERVAL_MIN = 60;
const DEFAULT_AUTO_RENEW_LEAD_HOURS = 6;
const RENEW_ACCOUNT_COOLDOWN_MS = 30 * 60_000;
const activeTabAutofills = new Map();
const renewAccountCooldowns = new Map();
let activeRenewJob = null;

function resolveAutoOtpProviderForEmail(email) {
  if (typeof email !== 'string') return null;
  const at = email.lastIndexOf('@');
  if (at <= 0) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  if (TUAN89_AUTO_OTP_DOMAINS.has(domain)) return 'tuan89';
  if (TMAIL_AUTO_OTP_DOMAINS.has(domain)) return 'tmail';
  return null;
}

function defaultAccessUrlForEmail(email) {
  return resolveAutoOtpProviderForEmail(email) === 'tuan89'
    ? (AgentLbOnboardUtils.TUAN89_ACCESS_URL || 'https://tuan89.site/')
    : AgentLbOnboardUtils.DEFAULT_TMAIL_ACCESS_URL;
}
let lastOpenedMuseSession = null;

async function isIncognitoAllowed() {
  if (!chrome.extension || typeof chrome.extension.isAllowedIncognitoAccess !== 'function') {
    return false;
  }
  return new Promise((resolve) => {
    try {
      chrome.extension.isAllowedIncognitoAccess((allowed) => resolve(Boolean(allowed)));
    } catch {
      resolve(false);
    }
  });
}

async function resolveCookieStoreIdForTab(tabId, fallbackTab = null) {
  if (fallbackTab && typeof fallbackTab.cookieStoreId === 'string' && fallbackTab.cookieStoreId) {
    return fallbackTab.cookieStoreId;
  }
  if (!tabId || !chrome.cookies || typeof chrome.cookies.getAllCookieStores !== 'function') {
    return null;
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const stores = await chrome.cookies.getAllCookieStores();
      if (Array.isArray(stores)) {
        const hit = stores.find((s) => s && Array.isArray(s.tabIds) && s.tabIds.includes(tabId));
        if (hit && typeof hit.id === 'string' && hit.id) {
          return hit.id;
        }
      }
    } catch { /* retry briefly */ }
    await sleep(80);
  }
  return null;
}

async function collectMuseCookiesFromStore(storeId = null) {
  const all = [];
  const seen = new Set();
  for (const domain of MUSE_DOMAINS) {
    const query = storeId ? { domain, storeId } : { domain };
    const list = await chrome.cookies.getAll(query);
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

async function findIncognitoMuseStoreInfo() {
  if (!chrome.cookies || typeof chrome.cookies.getAllCookieStores !== 'function') return null;
  try {
    const stores = await chrome.cookies.getAllCookieStores();
    if (!Array.isArray(stores) || stores.length === 0) return null;

    if (lastOpenedMuseSession?.storeId && lastOpenedMuseSession?.tabId) {
      const tracked = stores.find(
        (s) => s && s.id === lastOpenedMuseSession.storeId
          && Array.isArray(s.tabIds) && s.tabIds.includes(lastOpenedMuseSession.tabId),
      );
      if (tracked) {
        return {
          storeId: tracked.id,
          isTrackedFreshSession: Boolean(lastOpenedMuseSession.freshLogin),
        };
      }
    }

    if (chrome.tabs && typeof chrome.tabs.query === 'function') {
      const allTabs = await chrome.tabs.query({}).catch(() => []);
      const incognitoMuseTabs = (Array.isArray(allTabs) ? allTabs : []).filter(
        (t) => t && t.incognito === true && t.id
          && !(activeRenewJob?.windowId && t.windowId === activeRenewJob.windowId)
          && /^https:\/\/([^/]*\.)?(?:muse\.ai|meta\.com|meta\.ai)\//i.test(String(t.url || '')),
      );
      for (const tab of incognitoMuseTabs) {
        if (typeof tab.cookieStoreId === 'string' && tab.cookieStoreId) {
          return { storeId: tab.cookieStoreId, isTrackedFreshSession: false };
        }
        const hit = stores.find((s) => s && Array.isArray(s.tabIds) && s.tabIds.includes(tab.id));
        if (hit && typeof hit.id === 'string' && hit.id) {
          return { storeId: hit.id, isTrackedFreshSession: false };
        }
      }
    }
  } catch { /* fall back to default store */ }
  return null;
}

async function collectMuseCookies(explicitStoreId = null) {
  if (explicitStoreId) {
    return collectMuseCookiesFromStore(explicitStoreId);
  }
  const incog = await findIncognitoMuseStoreInfo();
  if (incog?.storeId) {
    const incogCookies = await collectMuseCookiesFromStore(incog.storeId);
    const hasMuse = incogCookies.some((c) => c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai'));
    if (hasMuse || incog.isTrackedFreshSession) return incogCookies;
  }
  return collectMuseCookiesFromStore(null);
}

async function clearExistingMuseCookies(storeId = null) {
  for (const domain of MUSE_DOMAINS) {
    const query = storeId ? { domain, storeId } : { domain };
    const existing = await chrome.cookies.getAll(query);
    for (const c of existing) {
      const safeDomain = normalizeAllowedCookieDomain(c.domain);
      if (!safeDomain) continue;
      const host = safeDomain.replace(/^\./, '');
      const proto = c.secure ? 'https' : 'http';
      const url = `${proto}://${host}${normalizeCookiePath(c.path)}`;
      const effStoreId = storeId || c.storeId || null;
      try {
        await chrome.cookies.remove({
          url,
          name: c.name,
          ...(effStoreId ? { storeId: effStoreId } : {}),
        });
      } catch { /* best effort */ }
    }
  }
}

function isAllowedAutofillUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && ALLOWED_AUTOFILL_HOSTS_RE.test(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isMuseAuthOrLoginUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    if (host === 'auth.meta.com' || host.endsWith('.auth.meta.com') || host === 'accountscenter.meta.com') {
      return true;
    }
    if (host === 'muse.ai' || host.endsWith('.muse.ai')) {
      return path.includes('/login') || path.includes('/oidc') || path.includes('/auth') || u.searchParams.has('aymh_complete');
    }
    return false;
  } catch {
    return false;
  }
}

async function revealAccountPasswordInBg(accountName, conn) {
  if (!accountName || !conn) return '';
  try {
    const rev = await agentLbApiBg(`/accounts/${encodeURIComponent(accountName)}/password/reveal`, 'POST', {}, conn);
    if (rev && rev.ok && typeof rev.data?.password === 'string' && !CONTROL_CHAR_RE.test(rev.data.password)) {
      return rev.data.password;
    }
  } catch { /* proceed without password */ }
  return '';
}

function setAutofillBadge(text, color, clearAfterMs = 0) {
  if (activeJob && (activeJob.state === 'running' || activeJob.state === 'paused')) return;
  setBadge(text, color);
  if (clearAfterMs > 0) {
    setTimeout(() => {
      if (!activeJob || (activeJob.state !== 'running' && activeJob.state !== 'paused')) {
        setBadge('', '#1f6feb');
      }
    }, clearAfterMs);
  }
}

function hasMuseVmAuthCookie(cookies) {
  if (!Array.isArray(cookies)) return false;
  return cookies.some((c) => c && (c.domain === 'muse.ai' || String(c.domain || '').endsWith('.muse.ai')) && c.name === 'hatch_vml');
}

async function waitForFreshMuseCookiesInStore(storeId, token, {
  tabId = null,
  maxAttempts = 22,
  delayMs = 1500,
  reloadAtAttempt = 10,
} = {}) {
  let latestCookies = [];
  let reloadedOnce = false;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (token?.cancelled) return [];
    const cookies = await collectMuseCookiesFromStore(storeId);
    const museCookies = cookies.filter((c) => c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai'));
    if (museCookies.length > 0) {
      latestCookies = cookies;
      if (hasMuseVmAuthCookie(museCookies)) {
        return cookies;
      }
      // If Muse finished OIDC login (`hatch_sess` present) but VM auth cookie (`hatch_vml`) hasn't arrived
      // after ~15s (e.g. waking a cold VM or transient 503), trigger one gentle tab reload to force `/api/hatch/token`.
      if (
        !reloadedOnce
        && attempt >= reloadAtAttempt
        && tabId
        && chrome.tabs
        && typeof chrome.tabs.reload === 'function'
      ) {
        reloadedOnce = true;
        try {
          await chrome.tabs.reload(tabId);
        } catch { /* non-fatal */ }
      }
    }
    if (attempt + 1 < maxAttempts) {
      await sleep(delayMs);
    }
  }
  return latestCookies;
}

async function notifyAgentLbTabMuseRefresh(conn, payload) {
  try {
    const tab = await findOpenAgentLbTabBg(conn?.agentLbTabId || null);
    if (!tab?.id) return;
    await sendToTabAsync(tab.id, { type: 'AGENTLB_TAB_MUSE_REFRESH', ...payload });
  } catch { /* non-fatal */ }
}

async function notifyAgentLbTabRenewDone(conn, payload) {
  try {
    const tab = await findOpenAgentLbTabBg(conn?.agentLbTabId || null);
    if (!tab?.id) return;
    await sendToTabAsync(tab.id, { type: 'AGENTLB_TAB_MUSE_RENEW_DONE', ...payload });
  } catch { /* non-fatal */ }
}

function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

async function readAutoRenewConfig() {
  const defaults = {
    enabled: true,
    intervalMin: DEFAULT_AUTO_RENEW_INTERVAL_MIN,
    leadHours: DEFAULT_AUTO_RENEW_LEAD_HOURS,
    lastRunAt: null,
    lastSummary: null,
  };
  if (!chrome.storage?.local?.get) return defaults;
  try {
    const stored = await chrome.storage.local.get([
      'autoRenewEnabled',
      'autoRenewIntervalMin',
      'autoRenewLeadHours',
      'autoRenewLastRunAt',
      'autoRenewLastSummary',
    ]);
    return {
      enabled: stored.autoRenewEnabled !== false,
      intervalMin: clampInt(stored.autoRenewIntervalMin, 15, 720, DEFAULT_AUTO_RENEW_INTERVAL_MIN),
      leadHours: clampInt(stored.autoRenewLeadHours, 1, 24, DEFAULT_AUTO_RENEW_LEAD_HOURS),
      lastRunAt: typeof stored.autoRenewLastRunAt === 'string' ? stored.autoRenewLastRunAt : null,
      lastSummary: typeof stored.autoRenewLastSummary === 'string' ? stored.autoRenewLastSummary : null,
    };
  } catch {
    return defaults;
  }
}

async function syncAutoRenewAlarm() {
  if (!chrome.alarms || typeof chrome.alarms.create !== 'function') return;
  const cfg = await readAutoRenewConfig();
  if (!cfg.enabled) {
    try { await chrome.alarms.clear(AUTO_RENEW_ALARM); } catch { /* ignore */ }
    return;
  }
  try {
    const existing = typeof chrome.alarms.get === 'function' ? await chrome.alarms.get(AUTO_RENEW_ALARM) : null;
    if (!existing || existing.periodInMinutes !== cfg.intervalMin) {
      await chrome.alarms.create(AUTO_RENEW_ALARM, {
        delayInMinutes: Math.min(cfg.intervalMin, 5),
        periodInMinutes: cfg.intervalMin,
      });
    }
  } catch { /* ignore */ }
}

function selectMuseAccountsForRenewal(accounts, {
  nowMs = Date.now(),
  leadHours = DEFAULT_AUTO_RENEW_LEAD_HOURS,
  cooldownMap = null,
  ignoreCooldown = false,
} = {}) {
  if (!Array.isArray(accounts)) return [];
  const leadMs = clampInt(leadHours, 1, 24, DEFAULT_AUTO_RENEW_LEAD_HOURS) * 3_600_000;
  const out = [];
  for (const acc of accounts) {
    if (!acc || !acc.name || acc.enabled === false) continue;
    const provider = resolveAutoOtpProviderForEmail(acc.email);
    if (!provider) continue;
    if (provider !== 'tuan89' && !acc.hasPassword) continue;
    if (acc.state === 'vpn_unavailable' || (acc.egress && acc.egress.ok === false)) continue;
    if (!ignoreCooldown && cooldownMap) {
      const lastAttempt = cooldownMap.get(acc.name);
      if (lastAttempt && (nowMs - lastAttempt) < RENEW_ACCOUNT_COOLDOWN_MS) continue;
    }
    const vmMs = acc.vmAuthExpiresAt ? Date.parse(acc.vmAuthExpiresAt) : NaN;
    const needsRenew = acc.state === 'login_required'
      || !acc.hasSession
      || acc.vmAuthExpiringSoon === true
      || !Number.isFinite(vmMs)
      || (vmMs - nowMs) <= leadMs;
    if (needsRenew) out.push(acc);
  }
  out.sort((a, b) => {
    const aLogin = a.state === 'login_required' || !a.hasSession ? 0 : 1;
    const bLogin = b.state === 'login_required' || !b.hasSession ? 0 : 1;
    if (aLogin !== bLogin) return aLogin - bLogin;
    return String(a.name).localeCompare(String(b.name), undefined, { numeric: true, sensitivity: 'base' });
  });
  return out;
}

async function runIncognitoSingleAccountLogin({
  tabId,
  storeId,
  accountName,
  email,
  password,
  conn,
  isCancelled,
}) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  let secretPassword = String(password || '');
  const tmailTabContext = { tabId: null };
  let tmailToken = '';
  let tmailApiBase = null;
  const seenEmailIds = new Set();
  const loginStartedAtMs = Date.now();
  let emailSubmitted = false;
  let passwordSubmitted = false;
  let lastSubmittedOtp = '';
  let lastClickAt = 0;

  try {
    const mailProvider = resolveAutoOtpProviderForEmail(cleanEmail);
    if (mailProvider === 'tuan89') {
      try {
        const baseline = await tmailListEmails(
          cleanEmail,
          '',
          AgentLbOnboardUtils.TUAN89_API_BASE || 'https://tuan89.site',
          null,
        );
        for (const m of baseline) {
          if (m && m.id != null) seenEmailIds.add(String(m.id));
        }
      } catch { /* retry on OTP screen */ }
    }
    await clearExistingMuseCookies(storeId);
    await chrome.tabs.update(tabId, { url: 'https://muse.ai/', active: true });
    await waitForTabReady(tabId, 15000);

    const deadline = Date.now() + 120_000;
    while (!isCancelled() && Date.now() < deadline) {
      await sleep(1100);
      if (isCancelled()) return { ok: false, reason: 'cancelled' };
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        return { ok: false, reason: 'tab_closed' };
      }
      if (!tab) return { ok: false, reason: 'tab_closed' };
      const tabUrl = String(tab.url || '');
      if (!tabUrl || tabUrl === 'about:blank' || tab.status === 'loading') continue;
      if (!isAllowedAutofillUrl(tabUrl)) continue;

      let res = null;
      try {
        const exec = await chrome.scripting.executeScript({
          target: { tabId },
          func: inspectAndActOnLoginPage,
          args: [{
            email: cleanEmail,
            password: secretPassword,
            otpCode: '',
            emailSubmitted,
            passwordSubmitted,
            lastSubmittedOtp,
            canClickButton: (Date.now() - lastClickAt) > 2500,
          }],
        });
        res = exec?.[0]?.result || null;
      } catch {
        continue;
      }
      if (!res || isCancelled()) continue;

      if (res.status === 'human_gate') {
        return { ok: false, reason: `human_gate:${res.reason || 'captcha'}` };
      }

      if (res.status === 'logged_in') {
        const fakeToken = { get cancelled() { return isCancelled(); } };
        const cookies = await waitForFreshMuseCookiesInStore(storeId, fakeToken, { tabId });
        const museCount = cookies.filter((c) => c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai')).length;
        if (isCancelled()) return { ok: false, reason: 'cancelled' };
        if (museCount === 0) return { ok: false, reason: 'no_muse_cookies' };
        if (!hasMuseVmAuthCookie(cookies)) {
          return { ok: false, reason: 'missing_vm_auth_cookie' };
        }
        const imp = await agentLbApiBg(
          `/accounts/${encodeURIComponent(accountName)}/import-session`,
          'POST',
          { cookies, verify: true },
          conn,
        );
        if (!imp || !imp.ok) {
          return { ok: false, reason: imp?.data?.error || imp?.error || `import_http_${imp?.status || 0}` };
        }
        await notifyAgentLbTabMuseRefresh(conn, {
          accountName,
          ok: true,
          cookieCount: imp.data?.imported?.cookieCount || cookies.length,
          state: imp.data?.probe?.state || null,
          weeklyUsedPct: typeof imp.data?.probe?.usage?.weeklyUsedPct === 'number'
            ? imp.data.probe.usage.weeklyUsedPct
            : null,
        });
        return { ok: true, cookieCount: imp.data?.imported?.cookieCount || cookies.length };
      }

      if (res.status === 'needs_otp') {
        const otpProvider = resolveAutoOtpProviderForEmail(cleanEmail);
        if (!cleanEmail || !otpProvider || (otpProvider !== 'tuan89' && !secretPassword)) {
          return { ok: false, reason: 'otp_unsupported' };
        }
        if (!tmailApiBase) {
          try {
            const sess = await tmailCreateSession(
              cleanEmail,
              secretPassword,
              defaultAccessUrlForEmail(cleanEmail),
              tmailTabContext,
            );
            tmailToken = sess.token || '';
            tmailApiBase = sess.apiBase;
          } catch (err) {
            return { ok: false, reason: err?.humanGate ? 'tmail_human_gate' : 'tmail_login_failed' };
          }
        }
        let foundOtp = null;
        const otpDeadline = Math.min(deadline, Date.now() + 75_000);
        while (!isCancelled() && Date.now() < otpDeadline) {
          try {
            const { otp } = await tmailFindOtpOnce({
              email: cleanEmail,
              token: tmailToken,
              apiBase: tmailApiBase,
              seenIds: seenEmailIds,
              minTimestampMs: loginStartedAtMs,
              tabContext: tmailTabContext,
            });
            if (otp && otp.code && otp.code !== lastSubmittedOtp) {
              foundOtp = otp;
              break;
            }
          } catch (err) {
            if (err?.humanGate) return { ok: false, reason: 'tmail_human_gate' };
            if (err?.status === 401) {
              try {
                const refreshed = await tmailCreateSession(
                  cleanEmail,
                  secretPassword,
                  defaultAccessUrlForEmail(cleanEmail),
                  tmailTabContext,
                );
                tmailToken = refreshed.token || '';
              } catch {
                return { ok: false, reason: 'tmail_auth_failed' };
              }
            }
          }
          await sleep(2500);
        }
        if (!foundOtp || isCancelled()) {
          return { ok: false, reason: isCancelled() ? 'cancelled' : 'otp_timeout' };
        }
        if (foundOtp.emailId) seenEmailIds.add(String(foundOtp.emailId));
        try {
          const fillExec = await chrome.scripting.executeScript({
            target: { tabId },
            func: inspectAndActOnLoginPage,
            args: [{
              email: cleanEmail,
              password: secretPassword,
              otpCode: foundOtp.code,
              emailSubmitted: true,
              passwordSubmitted,
              lastSubmittedOtp,
              canClickButton: true,
            }],
          });
          if (fillExec?.[0]?.result?.status === 'submitted_otp') {
            lastSubmittedOtp = foundOtp.code;
            lastClickAt = Date.now();
          }
        } catch { /* retry next tick */ }
        await closeTabSafe(tmailTabContext.tabId);
        tmailTabContext.tabId = null;
        await sleep(2000);
        continue;
      }

      if (res.status === 'submitted_email') {
        emailSubmitted = true;
        lastClickAt = Date.now();
        await sleep(1200);
        continue;
      }
      if (res.status === 'submitted_password') {
        passwordSubmitted = true;
        lastClickAt = Date.now();
        await sleep(1500);
        continue;
      }
      if (
        res.status === 'clicked_login'
        || res.status === 'clicked_continue'
        || res.status === 'clicked_switch_account'
        || res.status === 'clicked_email_code'
      ) {
        lastClickAt = Date.now();
        await sleep(1000);
      }
    }
    return { ok: false, reason: 'timeout' };
  } finally {
    secretPassword = '';
    tmailToken = '';
    await closeTabSafe(tmailTabContext.tabId);
    tmailTabContext.tabId = null;
  }
}

async function resolveBackgroundAgentLbConn(inputConn = null) {
  if (inputConn && (inputConn.agentLbTabId || (inputConn.serverUrl && inputConn.apiKey))) {
    return inputConn;
  }
  const openTab = await findOpenAgentLbTabBg(null);
  if (openTab?.id) {
    return { agentLbTabId: openTab.id, serverUrl: '', apiKey: '' };
  }
  if (chrome.storage?.local?.get) {
    try {
      const saved = await chrome.storage.local.get(['serverUrl', 'apiKey']);
      if (saved?.serverUrl && saved?.apiKey) {
        return { agentLbTabId: null, serverUrl: String(saved.serverUrl), apiKey: String(saved.apiKey) };
      }
    } catch { /* ignore */ }
  }
  return null;
}

async function persistAutoRenewSummary(summary) {
  if (!chrome.storage?.local?.set) return;
  try {
    await chrome.storage.local.set({
      autoRenewLastRunAt: new Date().toISOString(),
      autoRenewLastSummary: String(summary || '').slice(0, 240),
    });
  } catch { /* ignore */ }
}

async function hasOpenManualPrivateMuseSession() {
  if (activeTabAutofills.size > 0) return true;
  if (!lastOpenedMuseSession?.tabId) return false;
  if (!chrome.tabs || typeof chrome.tabs.get !== 'function') return true;
  try {
    const tab = await chrome.tabs.get(lastOpenedMuseSession.tabId);
    if (tab && tab.id) return true;
  } catch { /* tab already closed */ }
  lastOpenedMuseSession = null;
  return false;
}

async function runMuseAutoRenew({ trigger = 'alarm', conn = null } = {}) {
  if (activeRenewJob) {
    return { ok: false, error: 'Odnawianie kont Muse już trwa.' };
  }
  if (activeJob && (activeJob.state === 'running' || activeJob.state === 'paused')) {
    return { ok: false, error: 'Trwa zadanie Auto-dodaj — poczekaj na zakończenie.' };
  }
  const job = {
    trigger,
    cancelled: false,
    total: 0,
    done: 0,
    renewed: 0,
    failed: 0,
    currentAccount: null,
    windowId: null,
  };
  activeRenewJob = job;
  let runnerStarted = false;

  try {
    if (await hasOpenManualPrivateMuseSession()) {
      const busyMsg = 'Otwarte jest ręczne okno prywatne Muse — zamknij je przed automatycznym odnawianiem.';
      if (trigger === 'manual') await persistAutoRenewSummary(busyMsg);
      return { ok: false, error: busyMsg };
    }
    if (!(await isIncognitoAllowed())) {
      const err = 'Włącz „Zezwalaj w trybie incognito” dla wtyczki AgentLB Muse Bridge (chrome://extensions).';
      await persistAutoRenewSummary(`Błąd: ${err}`);
      return { ok: false, error: err };
    }
    const effConn = await resolveBackgroundAgentLbConn(conn);
    if (!effConn) {
      const msg = 'Brak otwartej karty AgentLB ani zapisanego klucza API.';
      if (trigger === 'manual') await persistAutoRenewSummary(msg);
      return { ok: false, error: msg };
    }

    const cfg = await readAutoRenewConfig();
    const listRes = await agentLbApiBg('/accounts', 'GET', null, effConn);
    if (!listRes || !listRes.ok || !Array.isArray(listRes.data?.accounts)) {
      const err = listRes?.data?.error || listRes?.error || `HTTP ${listRes?.status || 0}`;
      await persistAutoRenewSummary(`Błąd pobierania kont: ${err}`);
      return { ok: false, error: err };
    }

    const targets = selectMuseAccountsForRenewal(listRes.data.accounts, {
      nowMs: Date.now(),
      leadHours: cfg.leadHours,
      cooldownMap: renewAccountCooldowns,
      ignoreCooldown: trigger === 'manual',
    });
    if (targets.length === 0) {
      await persistAutoRenewSummary('Wszystkie konta Tmail aktualne (0 do odnowienia)');
      return { ok: true, started: false, total: 0, renewed: 0, failed: 0 };
    }

    if (!chrome.windows || typeof chrome.windows.create !== 'function') {
      return { ok: false, error: 'Brak API chrome.windows.create.' };
    }

    job.total = targets.length;
    job.currentAccount = targets[0].name;
    runnerStarted = true;

    const runner = (async () => {
      let win = null;
      try {
        win = await chrome.windows.create({
          url: 'about:blank',
          incognito: true,
          focused: trigger === 'manual',
        });
        job.windowId = win?.id ?? null;
        const tab = win?.tabs?.[0] || null;
        const tabId = tab?.id ?? null;
        const storeId = await resolveCookieStoreIdForTab(tabId, tab);
        if (!tabId || !storeId) {
          throw new Error('Nie udało się uzyskać izolowanego sklepu cookies Incognito.');
        }

        for (let i = 0; i < targets.length; i += 1) {
          if (job.cancelled) break;
          const acc = targets[i];
          job.currentAccount = acc.name;
          setAutofillBadge(`${i + 1}/${targets.length}`, '#1f6feb');

          const accProvider = resolveAutoOtpProviderForEmail(acc.email);
          let pwd = acc.hasPassword ? await revealAccountPasswordInBg(acc.name, effConn) : '';
          if (!pwd && accProvider !== 'tuan89') {
            job.failed += 1;
            job.done += 1;
            renewAccountCooldowns.set(acc.name, Date.now());
            continue;
          }
          try {
            const outcome = await runIncognitoSingleAccountLogin({
              tabId,
              storeId,
              accountName: acc.name,
              email: acc.email,
              password: pwd,
              conn: effConn,
              isCancelled: () => job.cancelled,
            });
            if (outcome.ok) {
              job.renewed += 1;
              renewAccountCooldowns.delete(acc.name);
            } else if (outcome.reason === 'tab_closed' || outcome.reason === 'cancelled') {
              job.cancelled = true;
              break;
            } else {
              job.failed += 1;
              renewAccountCooldowns.set(acc.name, Date.now());
            }
          } finally {
            pwd = '';
          }
          job.done += 1;
          if (i + 1 < targets.length && !job.cancelled) {
            await sleep(3000);
          }
        }

        const summary = job.cancelled
          ? `Przerwano: odnowiono ${job.renewed}/${job.total}`
          : `Odnowiono ${job.renewed}/${job.total}${job.failed > 0 ? ` (błędy: ${job.failed})` : ''}`;
        await persistAutoRenewSummary(summary);
        setAutofillBadge(job.failed === 0 ? 'OK' : 'ERR', job.failed === 0 ? '#2ea043' : '#d29922', 6000);
        await notifyAgentLbTabRenewDone(effConn, {
          ok: true,
          total: job.total,
          renewed: job.renewed,
          failed: job.failed,
        });
      } catch (err) {
        const errMsg = err?.message || 'auto_renew_failed';
        await persistAutoRenewSummary(`Błąd: ${errMsg}`);
        setAutofillBadge('ERR', '#f85149', 8000);
        await notifyAgentLbTabRenewDone(effConn, {
          ok: false,
          total: job.total,
          renewed: job.renewed,
          failed: job.failed,
          error: errMsg,
        });
      } finally {
        if (win?.id && typeof chrome.windows.remove === 'function') {
          chrome.windows.remove(win.id).catch(() => {});
        }
        if (activeRenewJob === job) {
          activeRenewJob = null;
        }
      }
    })();

    if (trigger === 'alarm') {
      await runner;
      return { ok: true, started: true, total: job.total, renewed: job.renewed, failed: job.failed };
    }
    runner.catch(() => {});
    return { ok: true, started: true, total: targets.length };
  } finally {
    if (!runnerStarted && activeRenewJob === job) {
      activeRenewJob = null;
    }
  }
}

function startTabLoginAutofill({
  tabId,
  storeId = null,
  email,
  password = '',
  freshLogin = true,
  accountName = '',
  hasPassword = false,
  conn = null,
}) {
  const cleanEmail = typeof email === 'string' && !CONTROL_CHAR_RE.test(email) ? email.trim().toLowerCase().slice(0, 160) : '';
  let secretPassword = typeof password === 'string' && !CONTROL_CHAR_RE.test(password) ? password : '';
  const canAutoSave = Boolean(accountName && conn && storeId);
  if (!tabId || (!cleanEmail && !secretPassword && !hasPassword && !canAutoSave)) return false;
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') return false;

  const prev = activeTabAutofills.get(tabId);
  if (prev) prev.cancelled = true;
  const token = { cancelled: false };
  activeTabAutofills.set(tabId, token);

  (async () => {
    let emailSubmitted = false;
    let passwordSubmitted = false;
    let passwordRevealAttempted = Boolean(secretPassword);
    let lastSubmittedOtp = '';
    let lastClickAt = 0;
    let manualHandoff = false;
    const loginStartedAtMs = Date.now();
    const seenEmailIds = new Set();
    const tmailTabContext = { tabId: null };
    let tmailToken = '';
    let tmailApiBase = null;
    let tmailInitFailed = false;
    if (resolveAutoOtpProviderForEmail(cleanEmail) === 'tuan89') {
      try {
        const baseline = await tmailListEmails(
          cleanEmail,
          '',
          AgentLbOnboardUtils.TUAN89_API_BASE || 'https://tuan89.site',
          null,
        );
        for (const m of baseline) {
          if (m && m.id != null) seenEmailIds.add(String(m.id));
        }
      } catch { /* retry on OTP screen */ }
    }
    let deadline = Date.now() + (freshLogin ? 150_000 : 15_000);
    let redirectedToLogin = freshLogin;
    try {
      while (!token.cancelled && Date.now() < deadline) {
        await sleep(manualHandoff ? 2000 : 1100);
        if (token.cancelled) break;
        let tab;
        try {
          tab = await chrome.tabs.get(tabId);
        } catch {
          break;
        }
        if (!tab) break;
        const tabUrl = String(tab.url || '');
        if (!tabUrl || tabUrl === 'about:blank') continue;
        if (!isAllowedAutofillUrl(tabUrl)) {
          if (emailSubmitted || passwordSubmitted) break;
          continue;
        }
        if (!redirectedToLogin) {
          if (!isMuseAuthOrLoginUrl(tabUrl)) {
            continue;
          }
          redirectedToLogin = true;
          deadline = Date.now() + 150_000;
        }
        if (tab.status === 'loading') continue;

        if (!manualHandoff && !passwordRevealAttempted && hasPassword && accountName && conn) {
          passwordRevealAttempted = true;
          secretPassword = await revealAccountPasswordInBg(accountName, conn);
          if (token.cancelled) break;
        }

        let res = null;
        try {
          const exec = await chrome.scripting.executeScript({
            target: { tabId },
            func: inspectAndActOnLoginPage,
            args: [manualHandoff
              ? {
                passive: true,
                email: '',
                password: '',
                otpCode: '',
                emailSubmitted: true,
                passwordSubmitted: true,
                lastSubmittedOtp: '',
                canClickButton: false,
              }
              : {
                email: cleanEmail,
                password: secretPassword,
                otpCode: '',
                emailSubmitted,
                passwordSubmitted,
                lastSubmittedOtp,
                canClickButton: (Date.now() - lastClickAt) > 2500,
              }],
          });
          res = exec?.[0]?.result || null;
        } catch {
          continue;
        }
        if (!res || token.cancelled) continue;

        if (res.status === 'logged_in') {
          if (canAutoSave && redirectedToLogin && lastOpenedMuseSession?.tabId === tabId) {
            setAutofillBadge('SAVE', '#1f6feb');
            const cookies = await waitForFreshMuseCookiesInStore(storeId, token, { tabId });
            const museCount = cookies.filter((c) => c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai')).length;
            if (!token.cancelled && lastOpenedMuseSession?.tabId === tabId && museCount > 0) {
              try {
                const imp = await agentLbApiBg(
                  `/accounts/${encodeURIComponent(accountName)}/import-session`,
                  'POST',
                  { cookies, verify: true },
                  conn,
                );
                if (imp && imp.ok) {
                  setAutofillBadge('OK', '#2ea043', 6000);
                  await notifyAgentLbTabMuseRefresh(conn, {
                    accountName,
                    ok: true,
                    cookieCount: imp.data?.imported?.cookieCount || cookies.length,
                    state: imp.data?.probe?.state || null,
                    weeklyUsedPct: typeof imp.data?.probe?.usage?.weeklyUsedPct === 'number'
                      ? imp.data.probe.usage.weeklyUsedPct
                      : null,
                  });
                } else {
                  setAutofillBadge('ERR', '#f85149', 8000);
                  await notifyAgentLbTabMuseRefresh(conn, {
                    accountName,
                    ok: false,
                    error: imp?.data?.error || imp?.error || `HTTP ${imp?.status || 0}`,
                  });
                }
              } catch (saveErr) {
                setAutofillBadge('ERR', '#f85149', 8000);
                await notifyAgentLbTabMuseRefresh(conn, {
                  accountName,
                  ok: false,
                  error: saveErr?.message || 'auto_save_failed',
                });
              }
            } else {
              setAutofillBadge('', '#1f6feb');
            }
          }
          break;
        }
        if (manualHandoff) {
          continue;
        }
        if (res.status === 'human_gate') {
          manualHandoff = true;
          secretPassword = '';
          tmailToken = '';
          await closeTabSafe(tmailTabContext.tabId);
          tmailTabContext.tabId = null;
          setAutofillBadge('WAIT', '#d29922');
          if (!canAutoSave) break;
          continue;
        }
        if (res.status === 'needs_otp') {
          const otpProvider = resolveAutoOtpProviderForEmail(cleanEmail);
          if (!cleanEmail || !otpProvider || (otpProvider !== 'tuan89' && !secretPassword) || tmailInitFailed) {
            manualHandoff = true;
            secretPassword = '';
            tmailToken = '';
            await closeTabSafe(tmailTabContext.tabId);
            tmailTabContext.tabId = null;
            setAutofillBadge('OTP', '#d29922');
            if (!canAutoSave) break;
            continue;
          }
          setAutofillBadge('OTP', '#d29922');
          if (!tmailApiBase) {
            try {
              const sess = await tmailCreateSession(
                cleanEmail,
                secretPassword,
                defaultAccessUrlForEmail(cleanEmail),
                tmailTabContext,
              );
              tmailToken = sess.token || '';
              tmailApiBase = sess.apiBase;
            } catch {
              tmailInitFailed = true;
              manualHandoff = true;
              secretPassword = '';
              tmailToken = '';
              await closeTabSafe(tmailTabContext.tabId);
              tmailTabContext.tabId = null;
              if (!canAutoSave) break;
              continue;
            }
          }
          let foundOtp = null;
          const otpDeadline = Math.min(deadline, Date.now() + 75_000);
          while (!token.cancelled && Date.now() < otpDeadline) {
            try {
              const aliveTab = await chrome.tabs.get(tabId);
              if (!aliveTab) break;
            } catch {
              break;
            }
            try {
              const { otp } = await tmailFindOtpOnce({
                email: cleanEmail,
                token: tmailToken,
                apiBase: tmailApiBase,
                seenIds: seenEmailIds,
                minTimestampMs: loginStartedAtMs,
                tabContext: tmailTabContext,
              });
              if (otp && otp.code && otp.code !== lastSubmittedOtp) {
                foundOtp = otp;
                break;
              }
            } catch (err) {
              if (err?.humanGate) {
                tmailInitFailed = true;
                break;
              }
              if (err?.status === 401) {
                try {
                  const refreshed = await tmailCreateSession(
                    cleanEmail,
                    secretPassword,
                    defaultAccessUrlForEmail(cleanEmail),
                    tmailTabContext,
                  );
                  tmailToken = refreshed.token || '';
                } catch {
                  tmailInitFailed = true;
                  break;
                }
              }
            }
            await sleep(2500);
          }
          if (!foundOtp || token.cancelled) {
            manualHandoff = true;
            secretPassword = '';
            tmailToken = '';
            await closeTabSafe(tmailTabContext.tabId);
            tmailTabContext.tabId = null;
            if (!canAutoSave) break;
            continue;
          }
          if (foundOtp.emailId) seenEmailIds.add(String(foundOtp.emailId));
          try {
            const fillExec = await chrome.scripting.executeScript({
              target: { tabId },
              func: inspectAndActOnLoginPage,
              args: [{
                email: cleanEmail,
                password: secretPassword,
                otpCode: foundOtp.code,
                emailSubmitted: true,
                passwordSubmitted,
                lastSubmittedOtp,
                canClickButton: true,
              }],
            });
            if (fillExec?.[0]?.result?.status === 'submitted_otp') {
              lastSubmittedOtp = foundOtp.code;
              lastClickAt = Date.now();
              deadline = Math.max(deadline, Date.now() + 45_000);
            }
          } catch { /* retry next tick */ }
          await closeTabSafe(tmailTabContext.tabId);
          tmailTabContext.tabId = null;
          await sleep(2000);
          continue;
        }
        if (res.status === 'submitted_email') {
          emailSubmitted = true;
          lastClickAt = Date.now();
          await sleep(1200);
          continue;
        }
        if (res.status === 'submitted_password') {
          passwordSubmitted = true;
          lastClickAt = Date.now();
          await sleep(1500);
          continue;
        }
        if (
          res.status === 'clicked_login'
          || res.status === 'clicked_continue'
          || res.status === 'clicked_switch_account'
          || res.status === 'clicked_email_code'
        ) {
          lastClickAt = Date.now();
          await sleep(1000);
        }
      }
    } finally {
      secretPassword = '';
      tmailToken = '';
      await closeTabSafe(tmailTabContext.tabId);
      tmailTabContext.tabId = null;
      if (activeTabAutofills.get(tabId) === token) {
        activeTabAutofills.delete(tabId);
      }
    }
  })().catch(() => {});

  return true;
}

async function applyMuseCookiesAndOpen(rawCookiesOrOpts, rawTargetUrl) {
  const opts = rawCookiesOrOpts && !Array.isArray(rawCookiesOrOpts) && typeof rawCookiesOrOpts === 'object'
    ? rawCookiesOrOpts
    : { cookies: rawCookiesOrOpts, baseUrl: rawTargetUrl };
  const rawCookies = Array.isArray(opts.cookies) ? opts.cookies : [];
  const freshLogin = Boolean(opts.freshLogin) || rawCookies.length === 0;
  const accountName = typeof opts.accountName === 'string' ? opts.accountName.trim().toLowerCase() : '';
  const email = typeof opts.email === 'string' ? opts.email.trim().toLowerCase() : '';
  let password = typeof opts.password === 'string' ? opts.password : '';

  if (activeRenewJob) {
    throw new Error('Trwa automatyczne odnawianie kont Muse — poczekaj chwilę lub kliknij Zatrzymaj w popupie.');
  }
  if (!(await isIncognitoAllowed())) {
    throw new Error('Włącz „Zezwalaj w trybie incognito” dla wtyczki AgentLB Muse Bridge w ustawieniach rozszerzeń (chrome://extensions), aby otwierać konta w oknie prywatnym.');
  }

  const sanitized = [];
  if (!freshLogin) {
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
  }

  // Reveal encrypted password strictly inside background worker via authenticated AgentLB API (never via DOM postMessage).
  // For healthy sessions (`!freshLogin`), defer reveal so password is only fetched if the session actually redirects to login.
  if (freshLogin && !password && accountName && opts.hasPassword && opts.conn) {
    password = await revealAccountPasswordInBg(accountName, opts.conn);
  }

  if (!chrome.windows || typeof chrome.windows.create !== 'function') {
    throw new Error('Brak API chrome.windows.create do otwarcia okna prywatnego.');
  }

  const win = await chrome.windows.create({ url: 'about:blank', incognito: true, focused: true });
  let tabId = null;
  let storeId = null;
  let appliedCount = 0;
  const targetUrl = normalizeMuseTargetUrl(opts.baseUrl);
  try {
    const tab = win?.tabs?.[0] || null;
    tabId = tab?.id ?? null;
    storeId = await resolveCookieStoreIdForTab(tabId, tab);
    if (!tabId || !storeId) {
      throw new Error('Nie udało się uzyskać izolowanego sklepu cookies dla okna prywatnego.');
    }

    await clearExistingMuseCookies(storeId);

    if (!freshLogin) {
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
          storeId,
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
        } catch { /* skip incompatible cookie */ }
      }
      if (appliedCount === 0) {
        throw new Error('Nie udało się zapisać cookies muse.ai w oknie prywatnym.');
      }
    }

    lastOpenedMuseSession = {
      tabId,
      windowId: win?.id ?? null,
      storeId,
      accountName,
      freshLogin,
      openedAt: Date.now(),
    };

    await chrome.tabs.update(tabId, { url: targetUrl, active: true });
  } catch (err) {
    password = '';
    if (win?.id && typeof chrome.windows.remove === 'function') {
      chrome.windows.remove(win.id).catch(() => {});
    }
    throw err;
  }

  const autofillStarted = Boolean(
    (email || password || opts.hasPassword || (freshLogin && accountName && opts.conn))
    && startTabLoginAutofill({
      tabId,
      storeId,
      email,
      password,
      freshLogin,
      accountName,
      hasPassword: Boolean(opts.hasPassword),
      conn: opts.conn || null,
    }),
  );
  password = '';

  return {
    ok: true,
    incognito: true,
    freshLogin,
    appliedCount,
    totalCookies: sanitized.length,
    autofillStarted,
    tabId,
    windowId: win?.id ?? null,
    url: targetUrl,
  };
}

// ---------------------------------------------------------------------------
// Tmailgo.com / Tmail.pk API client (same-origin tab fetch, zero header spoofing)
// ---------------------------------------------------------------------------

function isAllowedTmailTabUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    return host === 'tmailgo.com' || host === 'www.tmailgo.com';
  } catch {
    return false;
  }
}

async function closeTabSafe(tabId) {
  if (!tabId || typeof chrome === 'undefined' || !chrome?.tabs?.remove) return;
  try {
    await chrome.tabs.remove(tabId);
  } catch { /* tab may already be closed */ }
}

async function ensureTmailTab(apiBase, tabContext) {
  const resolved = AgentLbOnboardUtils.resolveTmailApiBase(apiBase);
  if (!resolved.ok || !resolved.apiBase) {
    throw new Error(resolved.error || 'Nieobsługiwany adres poczty.');
  }
  const existingId = tabContext?.tabId || null;
  if (existingId) {
    let tabStillExists = false;
    try {
      const existing = await chrome.tabs.get(existingId);
      if (existing && existing.id) {
        tabStillExists = true;
        if (isAllowedTmailTabUrl(existing.url)) {
          if (existing.status !== 'complete') {
            const ready = await waitForTabReady(existing.id, 10000);
            if (ready && isAllowedTmailTabUrl(ready.url)) return existing.id;
          } else {
            return existing.id;
          }
        }
      }
    } catch { /* tab was closed; recreate below */ }
    if (tabStillExists) {
      await closeTabSafe(existingId);
    }
    if (tabContext) tabContext.tabId = null;
  }

  const created = await chrome.tabs.create({
    url: `${resolved.apiBase}/login`,
    active: false,
  });
  if (!created || !created.id) {
    throw new Error('Nie udało się otworzyć karty pomocniczej tmailgo.com.');
  }
  if (tabContext) tabContext.tabId = created.id;
  const readyTab = await waitForTabReady(created.id, 15000);
  const finalUrl = readyTab?.url || created.url || '';
  if (!isAllowedTmailTabUrl(finalUrl)) {
    await closeTabSafe(created.id);
    if (tabContext) tabContext.tabId = null;
    throw new Error(`Karta tmailgo.com przekierowała na nieoczekiwany adres (${finalUrl || 'nieznany'}).`);
  }
  return created.id;
}

// Executed inside the genuine https://tmailgo.com tab (ISOLATED world) so Chrome sends
// the natural same-origin Origin header without any header spoofing or DNR overrides.
async function tmailFetchInPage(req) {
  const origin = String(window.location.origin || '').toLowerCase();
  const host = String(window.location.hostname || '').toLowerCase();
  if (!origin.startsWith('https://') || (host !== 'tmailgo.com' && host !== 'www.tmailgo.com')) {
    return { ok: false, status: 0, error: 'unexpected_tmail_origin' };
  }

  const hasCaptcha = Boolean(document.querySelector(
    'iframe[src*="captcha" i], iframe[src*="turnstile" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], [data-sitekey], #challenge-form, .cf-turnstile',
  ));
  const title = String(document.title || '');
  const bodySample = String(document.body?.innerText || '').slice(0, 2000);
  if (
    hasCaptcha
    || /just a moment|attention required|verify you are human/i.test(title)
    || /verify you are human|potwierd[zź],? [zż]e jeste[sś] cz[lł]owiekiem|checking your browser/i.test(bodySample)
  ) {
    return { ok: false, status: 0, humanGate: true, error: 'human_gate' };
  }

  const reqPath = typeof req?.path === 'string' ? req.path : '';
  const allowedPath = (
    reqPath === '/api/auth/login'
    || reqPath === '/api/mailbox/session'
    || reqPath.startsWith('/api/emails/list?')
    || reqPath.startsWith('/api/emails/detail?')
  );
  if (!allowedPath || reqPath.includes('..') || reqPath.includes('//') || /[\u0000-\u001F\u007F]/.test(reqPath)) {
    return { ok: false, status: 0, error: 'disallowed_tmail_path' };
  }

  const method = req?.method === 'POST' ? 'POST' : 'GET';
  const headers = { Accept: 'application/json' };
  if (req?.headers && typeof req.headers === 'object') {
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string' && v) headers[k] = v;
    }
  }
  const fetchOpts = {
    method,
    credentials: 'include',
    cache: 'no-store',
    headers,
  };
  if (method === 'POST' && typeof req?.body === 'string') {
    fetchOpts.body = req.body;
  }

  try {
    const res = await fetch(reqPath, fetchOpts);
    const json = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, json };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'page_fetch_failed' };
  }
}

async function tmailRequest({ apiBase, path, method, headers, body, tabContext }) {
  const canUseTab = Boolean(
    typeof chrome !== 'undefined'
    && chrome?.tabs?.create
    && chrome?.scripting?.executeScript,
  );
  if (!canUseTab) {
    const fetchOpts = {
      method: method || 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: { Accept: 'application/json', ...(headers || {}) },
    };
    if (method === 'POST' && typeof body === 'string') {
      fetchOpts.body = body;
    }
    const res = await fetch(`${apiBase}${path}`, fetchOpts);
    const json = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, json };
  }

  const ownTempTab = !tabContext;
  const ctx = tabContext || { tabId: null };
  try {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const tabId = await ensureTmailTab(apiBase, ctx);
      try {
        const injected = await chrome.scripting.executeScript({
          target: { tabId },
          func: tmailFetchInPage,
          args: [{
            path,
            method: method || 'GET',
            headers: headers || {},
            body: typeof body === 'string' ? body : null,
          }],
        });
        const out = injected?.[0]?.result;
        if (out && typeof out === 'object') {
          if (out.humanGate) {
            const gateErr = new Error('tmailgo.com wymaga weryfikacji ręcznej (CAPTCHA/Cloudflare) — otwórz https://tmailgo.com/login ręcznie.');
            gateErr.humanGate = true;
            throw gateErr;
          }
          if (out.status > 0 || out.ok) {
            return out;
          }
          lastErr = new Error(out.error || 'tmail_page_fetch_failed');
        } else {
          lastErr = new Error('Brak odpowiedzi z karty tmailgo.com.');
        }
      } catch (err) {
        if (err?.humanGate) throw err;
        lastErr = err;
      }
      if (attempt === 0) {
        await closeTabSafe(ctx.tabId);
        ctx.tabId = null;
        await sleep(500);
      }
    }
    throw lastErr || new Error('Nie udało się wykonać zapytania do tmailgo.com.');
  } finally {
    if (ownTempTab && ctx.tabId) {
      await closeTabSafe(ctx.tabId);
      ctx.tabId = null;
    }
  }
}

async function tmailCreateSession(email, password, rawAccessUrl, tabContext) {
  const resolved = AgentLbOnboardUtils.resolveTmailApiBase(rawAccessUrl, email);
  if (!resolved.ok || !resolved.apiBase) {
    throw new Error(resolved.error || 'Nieobsługiwany adres poczty.');
  }
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) {
    throw new Error('Brak adresu email do skrzynki pocztowej.');
  }
  if (resolved.provider === 'tuan89' || AgentLbOnboardUtils.isTuan89ApiBase(resolved.apiBase)) {
    const res = await fetch(
      `${resolved.apiBase}/api/temp-mail/inbox?email=${encodeURIComponent(normalizedEmail)}`,
      { method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' } },
    );
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.success !== true) {
      const msg = (json && typeof json.message === 'string' && json.message) || `HTTP ${res.status}`;
      throw new Error(`tuan89.site odrzucił skrzynkę (${msg}).`);
    }
    return {
      token: '',
      cookieAuth: false,
      provider: 'tuan89',
      apiBase: resolved.apiBase,
      authEndpoint: '/api/temp-mail/inbox',
    };
  }
  if (!password) {
    throw new Error('Brak adresu email lub hasła do tmailgo.com.');
  }
  const payload = JSON.stringify({ email: normalizedEmail, password });
  const endpoints = ['/api/auth/login', '/api/mailbox/session'];
  let lastStatus = 0;
  let lastError = null;

  for (const ep of endpoints) {
    const res = await tmailRequest({
      apiBase: resolved.apiBase,
      path: ep,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      tabContext,
    });
    lastStatus = res.status;
    const json = res.json;
    const token = (typeof json?.token === 'string' && json.token)
      || (typeof json?.data?.token === 'string' && json.data.token)
      || (typeof json?.session?.token === 'string' && json.session.token)
      || '';
    if (res.ok && (token || (json && (json.ok === true || json.success === true || json.email || json.user)))) {
      return { token, cookieAuth: !token, provider: 'tmail', apiBase: resolved.apiBase, authEndpoint: ep };
    }
    if (json && typeof json.error === 'string' && json.error) {
      lastError = json.error;
    }
    // If endpoint returned 401/403/404, try the next auth endpoint before failing.
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      continue;
    }
    throw new Error(`tmailgo.com (${ep}) zwrócił HTTP ${res.status}${lastError ? `: ${lastError}` : ''}.`);
  }

  if (lastStatus === 401 || lastStatus === 403) {
    throw new Error(`tmailgo.com odrzucił email/hasło (${lastStatus}${lastError ? `: ${lastError}` : ''}).`);
  }
  throw new Error(`tmailgo.com nie zwrócił tokena sesji (HTTP ${lastStatus || 'net'}).`);
}

async function tmailListEmails(email, token, apiBase, tabContext) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (AgentLbOnboardUtils.isTuan89ApiBase(apiBase)) {
    const res = await fetch(
      `${apiBase}/api/temp-mail/inbox?email=${encodeURIComponent(normalizedEmail)}`,
      { method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' } },
    );
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || json.success !== true) {
      throw new Error(`Błąd pobierania skrzynki tuan89.site (HTTP ${res.status}).`);
    }
    return Array.isArray(json.messages) ? json.messages : [];
  }
  const path = `/api/emails/list?recipient=${encodeURIComponent(normalizedEmail)}`;
  const res = await tmailRequest({
    apiBase,
    path,
    method: 'GET',
    headers: token ? { Authorization: `Bearer ${token}`, 'x-mailbox-token': token } : {},
    tabContext,
  });
  if (res.status === 401) {
    const err = new Error('Sesja tmailgo.com wygasła (401).');
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    throw new Error(`Błąd pobierania skrzynki tmailgo.com (HTTP ${res.status}).`);
  }
  const json = res.json || {};
  return Array.isArray(json?.emails) ? json.emails : [];
}

async function tmailFetchEmailDetail(email, id, token, apiBase, tabContext) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (AgentLbOnboardUtils.isTuan89ApiBase(apiBase)) {
    const qs = new URLSearchParams({
      id: String(id),
      email: normalizedEmail,
    });
    const res = await fetch(
      `${apiBase}/api/temp-mail/message?${qs.toString()}`,
      { method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' } },
    );
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    return json?.success && json?.message && typeof json.message === 'object' ? json.message : null;
  }
  const qs = new URLSearchParams({
    recipient: normalizedEmail,
    id: String(id),
  });
  const res = await tmailRequest({
    apiBase,
    path: `/api/emails/detail?${qs.toString()}`,
    method: 'GET',
    headers: token ? { Authorization: `Bearer ${token}`, 'x-mailbox-token': token } : {},
    tabContext,
  });
  if (!res.ok) return null;
  const json = res.json;
  return json?.email && typeof json.email === 'object' ? json.email : null;
}

async function tmailFindOtpOnce({ email, token, apiBase, seenIds, minTimestampMs, tabContext }) {
  const emails = await tmailListEmails(email, token, apiBase, tabContext);
  const direct = AgentLbOnboardUtils.extractMetaOtpFromEmails(emails, { seenIds, minTimestampMs });
  if (direct) return { otp: direct, emails };

  // Fallback: list endpoint sometimes omits full body — inspect up to 2 newest unseen Meta/Muse emails.
  const seenSet = seenIds instanceof Set ? seenIds : new Set(seenIds || []);
  const unseenMeta = emails
    .filter((e) => e && e.id != null && !seenSet.has(String(e.id)) && AgentLbOnboardUtils.isLikelyMetaOrMuseEmail(e))
    .slice(0, 2);

  for (const metaMail of unseenMeta) {
    const detail = await tmailFetchEmailDetail(email, metaMail.id, token, apiBase, tabContext).catch(() => null);
    if (!detail) continue;
    const hit = AgentLbOnboardUtils.extractMetaOtpFromEmails([detail], { seenIds: seenSet, minTimestampMs });
    if (hit) return { otp: hit, emails };
  }
  return { otp: null, emails };
}

// ---------------------------------------------------------------------------
// AgentLB API helper callable directly from background.js (works with popup closed)
// ---------------------------------------------------------------------------

function sendToTabAsync(tabId, payload) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, payload, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, status: 0, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || { ok: false, status: 0, error: 'no_response' });
    });
  });
}

async function ensureBridgeOnTab(tabId) {
  let pong = await sendToTabAsync(tabId, { type: 'AGENTLB_TAB_PING' });
  if (pong && pong.ok && pong.origin) {
    return { id: tabId, origin: pong.origin };
  }
  if (!chrome?.scripting?.executeScript) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !isAllowedAgentLbUrl(tab.url)) return null;
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content-bridge.js'],
    });
    pong = await sendToTabAsync(tabId, { type: 'AGENTLB_TAB_PING' });
    if (pong && pong.ok && pong.origin) {
      return { id: tabId, origin: pong.origin };
    }
  } catch { /* tab may not be ready or not an AgentLB dashboard */ }
  return null;
}

async function reinjectAgentLbTabs() {
  if (!chrome?.tabs?.query || !chrome?.scripting?.executeScript) return 0;
  const tabs = await chrome.tabs.query({});
  let injectedCount = 0;
  for (const tab of tabs) {
    if (!tab || !tab.id || !isAllowedAgentLbUrl(tab.url)) continue;
    try {
      const pong = await sendToTabAsync(tab.id, { type: 'AGENTLB_TAB_PING' });
      if (pong && pong.ok && pong.version === EXT_VERSION) continue;
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content-bridge.js'],
      });
      injectedCount += 1;
    } catch { /* ignore tabs that cannot be scripted */ }
  }
  return injectedCount;
}

async function findOpenAgentLbTabBg(preferredTabId) {
  if (preferredTabId) {
    const hit = await ensureBridgeOnTab(preferredTabId);
    if (hit) return hit;
  }
  const tabs = await chrome.tabs.query({});
  const candidates = tabs.filter((t) => Boolean(t && t.id && isAllowedAgentLbUrl(t.url)));
  candidates.sort((a, b) => {
    const aPref = a.url.startsWith('https://agentlb.gotova.pl') ? 0 : 1;
    const bPref = b.url.startsWith('https://agentlb.gotova.pl') ? 0 : 1;
    return aPref - bPref;
  });
  for (const tab of candidates) {
    const hit = await ensureBridgeOnTab(tab.id);
    if (hit) return hit;
  }
  return null;
}

async function agentLbApiBg(pathSuffix, method, body, conn) {
  const cleanSuffix = pathSuffix.startsWith('/') ? pathSuffix : `/${pathSuffix}`;
  const tab = await findOpenAgentLbTabBg(conn?.agentLbTabId);
  if (tab) {
    if (conn) conn.agentLbTabId = tab.id;
    const res = await sendToTabAsync(tab.id, {
      type: 'AGENTLB_TAB_API',
      path: `/agent-lb/api/muse${cleanSuffix}`,
      method: method || 'GET',
      body: body || {},
    });
    if (res && (res.status > 0 || res.ok)) return res;
  }

  const stored = await chrome.storage.local.get(['serverUrl', 'apiKey']);
  const serverUrl = String(conn?.serverUrl || stored.serverUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(conn?.apiKey || stored.apiKey || '').trim();
  if (!serverUrl || !apiKey) {
    return {
      ok: false,
      status: 0,
      error: 'Brak otwartej karty https://agentlb.gotova.pl oraz brak ręcznego klucza API.',
    };
  }
  const fetchOpts = {
    method: method || 'GET',
    headers: {
      'x-api-key': apiKey,
      Accept: 'application/json',
    },
  };
  if (method === 'POST' || method === 'PATCH') {
    fetchOpts.headers['Content-Type'] = 'application/json';
    fetchOpts.body = JSON.stringify(body || {});
  }
  const res = await fetch(`${serverUrl}/api/muse${cleanSuffix}`, fetchOpts);
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && data?.ok !== false, status: res.status, data };
}

// ---------------------------------------------------------------------------
// In-page login helper injected strictly into the active onboarding tab
// ---------------------------------------------------------------------------

function inspectAndActOnLoginPage(stepInput) {
  const url = String(window.location.href || '');
  const host = String(window.location.hostname || '').toLowerCase();
  const pathname = String(window.location.pathname || '').toLowerCase();
  const title = String(document.title || '');
  const bodyText = String(document.body?.innerText || '').slice(0, 6000);

  function isVisible(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  }

  function setNativeInputValue(input, val) {
    try {
      input.focus();
      const proto = Object.getPrototypeOf(input);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value')
        || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      if (desc && typeof desc.set === 'function') {
        desc.set.call(input, val);
      } else {
        input.value = val;
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch { /* ignore */ }
  }

  function getLabelText(el) {
    const raw = (el.innerText && el.innerText.trim())
      || (el.textContent && el.textContent.trim())
      || (el.getAttribute && el.getAttribute('aria-label'))
      || (el.getAttribute && el.getAttribute('title'))
      || el.value
      || '';
    return String(raw).replace(/\s+/g, ' ').trim();
  }

  function findVisibleClickables() {
    const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex="0"], input[type="submit"]'));
    return nodes.filter((el) => isVisible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
  }

  function findSwitchAccountControl() {
    const switchRe = /^(u[zż]yj innego konta|use another account|switch account|log in(?:to)? another account|sign in with another account|zaloguj si[eę] na inne konto|not you\?|to nie ty\?)$/i;
    const candidates = Array.from(document.querySelectorAll('button, a, [role="button"], [tabindex="0"], span, div'));
    for (const el of candidates) {
      if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const tag = (el.tagName || '').toLowerCase();
      if ((tag === 'div' || tag === 'span') && el.children && el.children.length > 1) continue;
      const lbl = getLabelText(el);
      if (!lbl || lbl.length > 60) continue;
      if (switchRe.test(lbl)) {
        const target = (el.closest && el.closest('button, a, [role="button"], [tabindex]')) || el;
        return { el: target, label: lbl };
      }
    }
    return null;
  }

  function clickPrimarySubmit(preferRe) {
    const clickables = findVisibleClickables();
    const excludeRe = /privacy|terms|cookie|facebook|instagram|google|apple|create account|sign up|forgot|nie pami[eę]tam|resend|wy[sś]lij ponownie|back|wstecz|cancel|anuluj/i;
    if (preferRe) {
      for (const el of clickables) {
        const lbl = getLabelText(el);
        if (!lbl || lbl.length > 80 || excludeRe.test(lbl)) continue;
        if (preferRe.test(lbl)) {
          el.click();
          return lbl;
        }
      }
    }
    const submitBtn = clickables.find((el) => el.type === 'submit' && !excludeRe.test(getLabelText(el)));
    if (submitBtn) {
      submitBtn.click();
      return getLabelText(submitBtn) || 'submit';
    }
    return null;
  }

  // 1. STRICT HUMAN-GATE / CAPTCHA DETECTOR (never touch or bypass!)
  const hasCaptchaFrame = Boolean(document.querySelector(
    'iframe[src*="captcha" i], iframe[src*="turnstile" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="arkoselabs" i], [data-sitekey]',
  ));
  const humanGateRe = /verify you are human|confirm you'?re human|are you a robot|i'?m not a robot|complete the security check|security check|enter the characters|solve this puzzle|captcha|cloudflare turnstile|potwierd[zź],? [zż]e jeste[sś] cz[lł]owiekiem|nie jestem robotem|kontrola bezpiecze[nń]stwa|wpisz znaki z obrazka|wybierz wszystkie obrazy|suspicious login|account has been suspended|account disabled/i;
  if (hasCaptchaFrame || humanGateRe.test(bodyText)) {
    return { status: 'human_gate', reason: hasCaptchaFrame ? 'captcha_widget' : 'security_check_text', url, title };
  }

  // 2. Check if already logged into muse.ai
  const isMuseHost = host === 'muse.ai' || host.endsWith('.muse.ai');
  const isLoggedOutPath = pathname.includes('/oidc/') || pathname.includes('/login') || pathname.includes('/auth');
  const hasComposer = Boolean(
    Array.from(document.querySelectorAll('textarea, [contenteditable="true"]')).find((el) => isVisible(el)),
  );
  const hasLoggedInNav = /\b(New chat|Chats|Settings|Nowy czat|Czaty|Ustawienia|Wiadomo[sś][cć]|Message Muse)\b/i.test(bodyText);
  const hasLandingLoginBtn = findVisibleClickables().some((el) => /^(log in|sign in|zaloguj si[eę])$/i.test(getLabelText(el)));

  if (isMuseHost && !isLoggedOutPath && (hasComposer || (hasLoggedInNav && !hasLandingLoginBtn))) {
    return { status: 'logged_in', url, title };
  }

  if (stepInput && stepInput.passive) {
    return { status: 'waiting', url, title };
  }

  // 3. Collect visible text-like inputs
  const visibleInputs = Array.from(document.querySelectorAll('input')).filter((el) => {
    const t = (el.type || 'text').toLowerCase();
    return isVisible(el) && !el.disabled && !el.readOnly && !['hidden', 'checkbox', 'radio', 'submit', 'button', 'file'].includes(t);
  });

  // 3a. OTP / 6-digit verification code detection
  const singleCharInputs = visibleInputs.filter((el) => {
    const maxLen = Number(el.getAttribute('maxlength'));
    const r = el.getBoundingClientRect();
    return maxLen === 1 || (r.width > 18 && r.width < 85 && visibleInputs.length === 6);
  });
  const otpContextRe = /enter(?:\s+the)?\s+(?:6-digit\s+)?code|verification\s+code|login\s+code|one-time\s+code|check\s+your\s+email|sent\s+(?:a|you\s+a)\s+code|wpisz\s+kod|wprowad[zź]\s+kod|kod\s+logowania|kod\s+weryfikacyjny|wysłaliśmy\s+kod|sprawdź\s+pocztę/i;
  const singleOtpInput = visibleInputs.find((el) => {
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    const nm = (el.name || '').toLowerCase();
    const ph = (el.placeholder || '').toLowerCase();
    const al = (el.getAttribute('aria-label') || '').toLowerCase();
    const im = (el.getAttribute('inputmode') || '').toLowerCase();
    if (ac === 'one-time-code' || /code|otp|pin|token/.test(nm) || /code|kod|otp/.test(ph) || /code|kod|otp/.test(al)) {
      return true;
    }
    return (im === 'numeric' || el.type === 'tel' || el.type === 'number') && otpContextRe.test(bodyText);
  });

  const isOtpScreen = singleCharInputs.length === 6 || Boolean(singleOtpInput);
  if (isOtpScreen) {
    const currentOtpVal = singleCharInputs.length === 6
      ? singleCharInputs.map((el) => String(el.value || '').trim()).join('')
      : String(singleOtpInput?.value || '').trim();
    const otpCode = String(stepInput.otpCode || '').trim();
    if (!/^\d{6}$/.test(otpCode)) {
      if (stepInput.lastSubmittedOtp && currentOtpVal === stepInput.lastSubmittedOtp) {
        const clickedAfter = stepInput.canClickButton
          ? clickPrimarySubmit(/^(continue|next|verify|log in|sign in|confirm|submit|dalej|kontynuuj|potwierd[zź]|zweryfikuj|zaloguj)/i)
          : null;
        if (clickedAfter) {
          return { status: 'clicked_continue', clicked: clickedAfter, url, title };
        }
        return { status: 'waiting', detail: 'otp_already_submitted', url, title };
      }
      return { status: 'needs_otp', url, title };
    }
    if (stepInput.lastSubmittedOtp === otpCode) {
      return { status: 'waiting', detail: 'otp_already_submitted', url, title };
    }
    if (singleCharInputs.length === 6) {
      for (let i = 0; i < 6; i += 1) {
        setNativeInputValue(singleCharInputs[i], otpCode[i]);
        singleCharInputs[i].dispatchEvent(new KeyboardEvent('keyup', { key: otpCode[i], bubbles: true }));
      }
    } else if (singleOtpInput) {
      setNativeInputValue(singleOtpInput, otpCode);
      singleOtpInput.dispatchEvent(new KeyboardEvent('keyup', { key: otpCode[5], bubbles: true }));
    }
    const clicked = clickPrimarySubmit(/^(continue|next|verify|log in|sign in|confirm|submit|dalej|kontynuuj|potwierd[zź]|zweryfikuj|zaloguj)/i);
    return { status: 'submitted_otp', code: otpCode, clicked, url, title };
  }

  // 3b. Email input detection
  const emailInput = visibleInputs.find((el) => {
    const t = (el.type || '').toLowerCase();
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    const nm = (el.name || '').toLowerCase();
    const ph = (el.placeholder || '').toLowerCase();
    const al = (el.getAttribute('aria-label') || '').toLowerCase();
    return t === 'email'
      || ac.includes('email')
      || ac === 'username'
      || /email|e-mail|username|login/.test(nm)
      || /email|e-mail|adres e-mail/.test(ph)
      || /email|e-mail|adres e-mail/.test(al);
  });

  if (emailInput && !stepInput.emailSubmitted && stepInput.email) {
    setNativeInputValue(emailInput, stepInput.email);
    const clicked = clickPrimarySubmit(/^(continue|next|log in|sign in|send code|send login code|dalej|kontynuuj|zaloguj|wy[sś]lij kod)/i);
    return { status: 'submitted_email', clicked, url, title };
  }

  // 3c. Password input detection
  const passwordInput = visibleInputs.find((el) => (el.type || '').toLowerCase() === 'password');
  if (passwordInput) {
    const codeAltRe = /(log in with code|use a? ?login code|email.*code|one-time code|send.*code|try another way|zaloguj si[eę](?: za pomoc[aą])? kod|u[zż]yj kodu|wy[sś]lij kod|spr[oó]buj u[zż]y[cć] innego sposobu)/i;
    if (stepInput.passwordSubmitted) {
      // If password was already tried, look for an email-code alternative button
      const codeAlt = clickPrimarySubmit(codeAltRe);
      if (codeAlt) {
        return { status: 'clicked_email_code', clicked: codeAlt, url, title };
      }
      return { status: 'human_gate', reason: 'password_step_needs_attention', url, title };
    }
    if (stepInput.password) {
      setNativeInputValue(passwordInput, stepInput.password);
      const clicked = clickPrimarySubmit(/^(log in|sign in|continue|next|dalej|kontynuuj|zaloguj)/i);
      return { status: 'submitted_password', clicked, url, title };
    }
    const codeAlt = clickPrimarySubmit(codeAltRe);
    if (codeAlt) {
      return { status: 'clicked_email_code', clicked: codeAlt, url, title };
    }
    return { status: 'human_gate', reason: 'password_required_no_password', url, title };
  }

  // 4. Remembered-account switcher ("Użyj innego konta" / "Use another account")
  // MUST run before clicking "Zaloguj się" / "Continue as" so we never log into the wrong remembered account!
  const targetEmail = String(stepInput.email || '').trim().toLowerCase();
  const bodyLower = bodyText.toLowerCase();
  const targetEmailShown = Boolean(targetEmail && bodyLower.includes(targetEmail));
  const shownEmails = bodyLower.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) || [];
  const wrongRememberedEmailShown = Boolean(
    targetEmail
    && !stepInput.emailSubmitted
    && shownEmails.length > 0
    && !targetEmailShown,
  );
  const switchCtrl = !stepInput.emailSubmitted ? findSwitchAccountControl() : null;

  if (stepInput.canClickButton && switchCtrl && (!targetEmailShown || wrongRememberedEmailShown)) {
    switchCtrl.el.click();
    return { status: 'clicked_switch_account', clicked: switchCtrl.label, url, title };
  }

  // 5. Landing / method picker / consent buttons (if allowed by cooldown)
  if (stepInput.canClickButton && !wrongRememberedEmailShown) {
    const clicked = clickPrimarySubmit(
      /^(log in|sign in|zaloguj si[eę]|continue with email|log in with email|email|send login code|send code|continue with meta|continue as\b|kontynuuj jako\b|kontynuuj za pomoc[aą] adresu e-mail|kontynuuj|continue|next|dalej|allow|zezw[oó]l)$/i,
    );
    if (clicked) {
      return { status: isMuseHost ? 'clicked_login' : 'clicked_continue', clicked, url, title };
    }
  }

  return { status: 'waiting', url, title, snippet: bodyText.slice(0, 160) };
}

// ---------------------------------------------------------------------------
// In-page Muse Settings permission automator (Browser + Google Drive -> Allow)
// Runs strictly on https://muse.ai/*; NEVER touches accounts.google.com consent.
// ---------------------------------------------------------------------------

async function configureMusePermissionsInPage(opts) {
  const host = String(window.location.hostname || '').toLowerCase();
  if (host !== 'muse.ai' && !host.endsWith('.muse.ai')) {
    return { ok: false, status: 'wrong_origin', error: 'Otwórz najpierw zalogowaną kartę https://muse.ai/.' };
  }

  const triggerDriveConnect = Boolean(opts && opts.triggerDriveConnect);
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));

  function isVis(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  }

  function normLabel(el) {
    const raw = (el.innerText && el.innerText.trim())
      || (el.textContent && el.textContent.trim())
      || (el.getAttribute && el.getAttribute('aria-label'))
      || '';
    return String(raw).replace(/\s+/g, ' ').trim();
  }

  const SETTINGS_MODAL_RE = /\b(?:Przegl[aą]darka|Browser|[LŁ][aą]czniki|Connectors|Og[oó]lne|General|Portfel|Wallet|Urz[aą]dzenia|Devices|U[zż]ycie|Usage)\b/i;
  const SETTINGS_MENU_ITEM_RE = /^(?:ustawienia|settings)(?:\s*(?:ctrl|⌘|cmd)\s*\+?\s*,)?$/i;

  function findSettingsDialog() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter(isVis);
    let best = null;
    let bestScore = -1;
    for (const d of dialogs) {
      const txt = String(d.innerText || d.textContent || '').replace(/\s+/g, ' ').trim();
      if (!SETTINGS_MODAL_RE.test(txt.slice(0, 800))) continue;
      const r = d.getBoundingClientRect();
      const score = (r.width * r.height) + (txt.length * 10);
      if (score > bestScore) {
        bestScore = score;
        best = d;
      }
    }
    return best;
  }

  async function clickSettingsPopoverItem() {
    let dlg = findSettingsDialog();
    if (dlg) return dlg;
    const menuItems = Array.from(document.querySelectorAll(
      '[role="menuitem"], [role="menu"] button, [role="dialog"] button, [role="dialog"] [role="button"], [role="listbox"] [role="option"], [data-radix-popper-content-wrapper] button, [data-floating-ui-portal] button',
    )).filter((el) => isVis(el) && !el.closest('[role="log"]'));
    const settingsItem = menuItems.find((el) => SETTINGS_MENU_ITEM_RE.test(normLabel(el)));
    if (!settingsItem) return null;
    settingsItem.click();
    for (let i = 0; i < 8; i += 1) {
      await pause(400);
      dlg = findSettingsDialog();
      if (dlg) return dlg;
    }
    return null;
  }

  async function ensureSettingsDialogOpen() {
    let dlg = findSettingsDialog();
    if (dlg) return dlg;

    // 1. Direct Settings / Ustawienia aria-label button (opens either Settings modal or bottom-left popover menu)
    const directBtn = document.querySelector(
      'button[aria-label="Settings"], button[aria-label="Ustawienia"], button[aria-label*="Settings" i], button[aria-label*="Ustawienia" i]',
    );
    if (directBtn && isVis(directBtn)) {
      directBtn.click();
      await pause(700);
      dlg = await clickSettingsPopoverItem();
      if (dlg) return dlg;
    }

    // 2. Bottom-left nav rail `=` menu icon (skip if identical to directBtn so we don't toggle the popover closed)
    const vh = window.innerHeight || 960;
    const railBtns = Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter((el) => {
        if (!isVis(el) || el === directBtn) return false;
        const r = el.getBoundingClientRect();
        return r.left >= 0 && r.right <= 110 && r.bottom >= vh - 160 && r.top <= vh && r.width <= 84 && r.height <= 84;
      })
      .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);

    if (railBtns.length > 0) {
      railBtns[0].click();
      await pause(700);
      dlg = await clickSettingsPopoverItem();
      if (dlg) return dlg;
    }

    // 3. Keyboard shortcut Control+,
    document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', ctrlKey: true, bubbles: true }));
    for (let i = 0; i < 6; i += 1) {
      await pause(400);
      dlg = findSettingsDialog();
      if (dlg) return dlg;
    }
    return null;
  }

  function clickLeftNavTab(dlg, pattern) {
    const dlgRect = dlg.getBoundingClientRect();
    function findIn(selector) {
      return Array.from(dlg.querySelectorAll(selector)).filter((el) => {
        if (!isVis(el)) return false;
        const r = el.getBoundingClientRect();
        // Left sidebar sits in the left ~40% of the Settings dialog
        if (r.left > dlgRect.left + Math.max(240, dlgRect.width * 0.4)) return false;
        if ((el.tagName === 'DIV' || el.tagName === 'SPAN') && el.children && el.children.length > 2) return false;
        return pattern.test(normLabel(el));
      });
    }
    const primary = findIn('button, [role="tab"], [role="button"], a');
    const candidates = primary.length > 0 ? primary : findIn('div, span');
    if (candidates.length === 0) return false;
    const target = (candidates[0].closest && candidates[0].closest('button, [role="tab"], [role="button"], a')) || candidates[0];
    target.click();
    return true;
  }

  function findRightScrollPane(dlg) {
    const dlgRect = dlg.getBoundingClientRect();
    const panes = Array.from(dlg.querySelectorAll('div, section, main')).filter((el) => {
      if (!isVis(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.left < dlgRect.left + 120) return false;
      if (r.width < 220 || r.height < 180) return false;
      return el.scrollHeight > el.clientHeight + 24;
    });
    panes.sort((a, b) => b.scrollHeight - a.scrollHeight);
    return panes[0] || null;
  }

  async function setAllDropdownsToAllow(dlg) {
    const NON_ALLOW_RE = /^(?:zapytaj|ask|zablokuj|block|nie\s+zezw[aą]laj|deny|never|nigdy|ask\s+every\s+time|pytaj\s+za\s+ka[zż]dym\s+razem)$/i;
    const ALLOW_OPT_RE = /^(?:zezw[oó]l|zawsze\s+zezw[oó]l|allow|always\s+allow)$/i;
    const attempted = new WeakSet();
    let changed = 0;

    async function sweepVisible() {
      const dlgRect = dlg.getBoundingClientRect();
      // Native <select> fallback
      for (const sel of Array.from(dlg.querySelectorAll('select')).filter(isVis)) {
        if (attempted.has(sel)) continue;
        const r = sel.getBoundingClientRect();
        if (r.left < dlgRect.left + 120) continue;
        attempted.add(sel);
        const curText = sel.options?.[sel.selectedIndex]?.textContent?.trim() || '';
        if (!NON_ALLOW_RE.test(curText)) continue;
        const allowOpt = Array.from(sel.options || []).find((o) => ALLOW_OPT_RE.test(String(o.textContent || '').trim()));
        if (allowOpt) {
          sel.value = allowOpt.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          changed += 1;
          await pause(250);
        }
      }

      // Custom button / combobox dropdowns (Radix / Meta UI)
      for (let guard = 0; guard < 20; guard += 1) {
        const triggers = Array.from(dlg.querySelectorAll('button, [role="combobox"], [role="button"]')).filter((el) => {
          if (!isVis(el) || attempted.has(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
          const r = el.getBoundingClientRect();
          if (r.left < dlgRect.left + 120) return false;
          if (r.width > 240 || r.height > 64) return false;
          return NON_ALLOW_RE.test(normLabel(el));
        });
        if (triggers.length === 0) break;
        const trig = triggers[0];
        attempted.add(trig);
        try { trig.scrollIntoView({ block: 'center' }); } catch { /* ignore */ }
        await pause(120);
        trig.click();
        await pause(350);

        const menuNodes = Array.from(document.querySelectorAll(
          '[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"], [role="menu"] button, [role="listbox"] [role="option"], [data-radix-popper-content-wrapper] [role="menuitem"], [data-radix-popper-content-wrapper] [role="menuitemradio"], [data-radix-popper-content-wrapper] [role="option"], [data-radix-popper-content-wrapper] button, [data-floating-ui-portal] [role="menuitem"], [data-floating-ui-portal] [role="option"], [data-floating-ui-portal] button',
        )).filter(isVis);
        const allowItem = menuNodes.find((el) => ALLOW_OPT_RE.test(normLabel(el)));
        if (allowItem) {
          allowItem.click();
          changed += 1;
          await pause(350);
        } else {
          // Close stray popover without closing the Settings dialog
          trig.click();
          await pause(200);
        }
      }
    }

    const scrollPane = findRightScrollPane(dlg);
    if (scrollPane) {
      scrollPane.scrollTop = 0;
      await pause(200);
      await sweepVisible();
      for (let step = 0; step < 5; step += 1) {
        const prevTop = scrollPane.scrollTop;
        scrollPane.scrollTop = Math.min(scrollPane.scrollHeight, prevTop + 340);
        await pause(250);
        await sweepVisible();
        if (scrollPane.scrollTop === prevTop) break;
      }
    } else {
      await sweepVisible();
    }
    return changed;
  }

  function findGoogleDriveRowInfo(dlg) {
    const dlgRect = dlg.getBoundingClientRect();
    const driveNodes = Array.from(dlg.querySelectorAll('div, span, p, h3, h4, button')).filter((el) => {
      if (!isVis(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.left < dlgRect.left + 120) return false;
      if (el.children && el.children.length > 2) return false;
      return /^(?:dysk\s+google|google\s+drive)$/i.test(normLabel(el));
    });
    for (const node of driveNodes) {
      let cur = node.parentElement;
      for (let depth = 0; depth < 6 && cur && cur !== dlg; depth += 1) {
        const r = cur.getBoundingClientRect();
        if (r.height > 180) break;
        const btns = Array.from(cur.querySelectorAll('button, a, [role="button"]')).filter(isVis);
        const connectBtn = btns.find((b) => /^(?:po[lł][aą]cz|connect|zaloguj\s+si[eę]|sign\s*in|reconnect|po[lł][aą]cz\s+ponownie)$/i.test(normLabel(b)));
        const viewBtn = btns.find((b) => /^(?:wy[sś]wietl|view|zarz[aą]dzaj|manage)$/i.test(normLabel(b)));
        if (connectBtn || viewBtn) {
          const rowText = String(cur.innerText || cur.textContent || '');
          const needsRelogin = /wymagane\s+(?:ponowne\s+)?zalogowanie|wymaga\s+(?:ponownego\s+)?(?:zalogowania|po[lł][aą]czenia)|sign\s*in\s+required|log\s*in\s+required|login\s+required|reconnect\s+required/i.test(rowText);
          return { row: cur, connectBtn: connectBtn || null, viewBtn: viewBtn || null, needsRelogin };
        }
        cur = cur.parentElement;
      }
    }
    return null;
  }

  function closeDialog(dlg) {
    const closeBtn = dlg.querySelector('button[aria-label="Close"], button[aria-label="Zamknij"]');
    if (closeBtn && isVis(closeBtn)) {
      closeBtn.click();
      return;
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
  }

  const dlg = await ensureSettingsDialogOpen();
  if (!dlg) {
    return { ok: false, status: 'settings_not_found', error: 'Nie udało się otworzyć okna Ustawień na muse.ai.' };
  }
  await pause(500);

  // 1. Browser / Przeglądarka permissions -> set all dropdowns to Zezwól / Allow
  let browserChanged = 0;
  if (clickLeftNavTab(dlg, /^(?:przegl[aą]darka|browser)$/i)) {
    await pause(700);
    browserChanged = await setAllDropdownsToAllow(dlg);
  }

  // 2. Connectors / Łączniki -> Google Drive / Dysk Google
  let driveChanged = 0;
  if (!clickLeftNavTab(dlg, /^(?:[lł][aą]czniki|connectors|integrations|integracje)$/i)) {
    closeDialog(dlg);
    return {
      ok: true,
      status: 'connectors_not_found',
      driveConnected: null,
      browserChanged,
      driveChanged: 0,
    };
  }
  await pause(900);

  // Check current tab (usually Dostępne/Available — shows red "Wymagane zalogowanie" if revoked!),
  // then check Połączone/Connected tab if Google Drive wasn't visible yet.
  let rowInfo = findGoogleDriveRowInfo(dlg);
  if (!rowInfo) {
    const subTabs = Array.from(dlg.querySelectorAll('button, [role="tab"]')).filter(isVis);
    const connSub = subTabs.find((el) => /^(?:po[lł][aą]czone|connected)$/i.test(normLabel(el)));
    if (connSub) {
      connSub.click();
      await pause(900);
      rowInfo = findGoogleDriveRowInfo(dlg);
    }
  }
  if (!rowInfo) {
    const scrollPane = findRightScrollPane(dlg);
    if (scrollPane) {
      scrollPane.scrollTop = 300;
      await pause(400);
      rowInfo = findGoogleDriveRowInfo(dlg);
    }
  }

  if (!rowInfo) {
    if (triggerDriveConnect) closeDialog(dlg);
    return {
      ok: true,
      status: 'drive_row_not_found',
      driveConnected: null,
      browserChanged,
      driveChanged: 0,
    };
  }

  const isDriveReady = Boolean(rowInfo.viewBtn && !rowInfo.connectBtn && !rowInfo.needsRelogin);
  if (isDriveReady) {
    rowInfo.viewBtn.click();
    await pause(900);
    driveChanged = await setAllDropdownsToAllow(dlg);
    closeDialog(dlg);
    return {
      ok: true,
      status: 'configured',
      driveConnected: true,
      browserChanged,
      driveChanged,
    };
  }

  // Google Drive is not connected or requires re-login ("Wymagane zalogowanie")
  if (triggerDriveConnect) {
    if (rowInfo.connectBtn) {
      rowInfo.connectBtn.click();
    } else if (rowInfo.viewBtn) {
      rowInfo.viewBtn.click();
      await pause(800);
      const dlgRect = dlg.getBoundingClientRect();
      const detailConnectBtn = Array.from(dlg.querySelectorAll('button, a, [role="button"]')).find((el) => {
        if (!isVis(el)) return false;
        if (el.getBoundingClientRect().left < dlgRect.left + 120) return false;
        return /^(?:po[lł][aą]cz|connect|zaloguj\s+si[eę]|sign\s*in|reconnect|po[lł][aą]cz\s+ponownie)$/i.test(normLabel(el));
      });
      if (detailConnectBtn) {
        detailConnectBtn.click();
      }
    }
    return {
      ok: true,
      status: 'needs_drive_oauth',
      driveConnected: false,
      browserChanged,
      driveChanged: 0,
    };
  }

  // Standalone button mode: leave Connectors open so user can click Połącz immediately
  return {
    ok: true,
    status: 'drive_not_connected',
    driveConnected: false,
    browserChanged,
    driveChanged: 0,
  };
}

async function configureMusePermissionsOnTab(tabId, opts) {
  const tab = await chrome.tabs.get(tabId);
  const tabUrl = String(tab?.url || '');
  if (!/^https:\/\/([^/]*\.)?muse\.ai\//i.test(tabUrl)) {
    return { ok: false, status: 'wrong_origin', error: 'Karta nie jest na https://muse.ai/.' };
  }
  const injected = await chrome.scripting.executeScript({
    target: { tabId },
    func: configureMusePermissionsInPage,
    args: [{ triggerDriveConnect: Boolean(opts && opts.triggerDriveConnect) }],
  });
  return injected?.[0]?.result || { ok: false, status: 'no_result', error: 'Brak odpowiedzi ze skryptu uprawnień.' };
}

// ---------------------------------------------------------------------------
// Background Auto-Onboard Queue & State Machine
// ---------------------------------------------------------------------------

let activeJob = null;

function setBadge(text, color) {
  try {
    chrome.action.setBadgeText({ text: text || '' });
    if (color) chrome.action.setBadgeBackgroundColor({ color });
  } catch { /* ignore */ }
}

function addJobLog(job, msg) {
  const ts = new Date().toLocaleTimeString('pl-PL', { hour12: false });
  job.logs.push(`[${ts}] ${msg}`);
  if (job.logs.length > 60) job.logs.splice(0, job.logs.length - 60);
}

function publicJobSnapshot(job) {
  if (!job) return { active: false };
  return {
    active: job.state === 'running' || job.state === 'paused',
    id: job.id,
    state: job.state,
    currentIndex: job.currentIndex,
    total: job.items.length,
    currentStep: job.currentStep,
    pauseReason: job.pauseReason,
    lastOtp: job.lastOtp,
    tabId: job.tabId,
    results: job.items.map((it) => ({
      accountName: it.accountName,
      email: it.email,
      status: it.status,
      detail: it.detail,
    })),
    logs: job.logs.slice(-25),
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

function persistJobSnapshot(job) {
  try {
    if (chrome.storage?.session) {
      chrome.storage.session.set({ lastOnboardSnapshot: publicJobSnapshot(job) }).catch(() => {});
    }
  } catch { /* ignore */ }
}

async function waitForTabReady(tabId, maxWaitMs) {
  const deadline = Date.now() + (maxWaitMs || 15000);
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && tab.status === 'complete' && tab.url && !tab.url.startsWith('about:')) {
        return tab;
      }
    } catch {
      return null;
    }
    await sleep(400);
  }
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function waitWhilePaused(job) {
  while (job.state === 'paused' && !job.cancelRequested && !job.skipRequested && !job.forceImportRequested) {
    // Passively check if user finished logging in manually on the tab!
    // Skip login auto-resume when paused specifically for Google Drive OAuth consent.
    if (job.tabId && job.pauseMode !== 'drive_oauth') {
      try {
        const tab = await chrome.tabs.get(job.tabId);
        if (tab?.url && /^https:\/\/([^/]*\.)?muse\.ai\//i.test(tab.url) && !/\/(oidc|login|auth)/i.test(tab.url)) {
          const tabStoreId = await resolveCookieStoreIdForTab(job.tabId, tab);
          const cookies = await collectMuseCookiesFromStore(tabStoreId);
          const museCount = cookies.filter((c) => c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai')).length;
          if (museCount > 0) {
            const [{ result } = {}] = await chrome.scripting.executeScript({
              target: { tabId: job.tabId },
              func: inspectAndActOnLoginPage,
              args: [{ passive: true, canClickButton: false, emailSubmitted: true, passwordSubmitted: true }],
            });
            if (result?.status === 'logged_in') {
              addJobLog(job, 'Wykryto ręczne dokończenie logowania na muse.ai — wznawiam zapis sesji.');
              job.state = 'running';
              job.pauseReason = null;
              return 'logged_in';
            }
          }
        }
      } catch { /* ignore */ }
    }
    await sleep(2000);
  }
  job.pauseMode = null;
  return 'resumed';
}

async function importCurrentSessionForItem(job, item, conn, verifyOnImport) {
  job.currentStep = `Zapisywanie sesji ${item.accountName} w AgentLB…`;
  persistJobSnapshot(job);
  const tabStoreId = job.tabId ? await resolveCookieStoreIdForTab(job.tabId) : null;
  const cookies = await collectMuseCookiesFromStore(tabStoreId);
  const museCount = cookies.filter((c) => c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai')).length;
  if (museCount === 0) {
    throw new Error('Brak cookies muse.ai w przeglądarce.');
  }
  const imp = await agentLbApiBg(
    `/accounts/${encodeURIComponent(item.accountName)}/import-session`,
    'POST',
    { cookies, verify: Boolean(verifyOnImport) },
    conn,
  );
  if (!imp.ok) {
    throw new Error(`import-session HTTP ${imp.status || 'net'}: ${imp.data?.error || imp.error || 'failed'}`);
  }
  const gd = imp.data?.probe?.googleDriveConnected === true
    ? 'GD OK'
    : (imp.data?.probe?.googleDriveConnected === false ? 'brak GD' : '');
  const pct = typeof imp.data?.probe?.usage?.weeklyUsedPct === 'number'
    ? `${imp.data.probe.usage.weeklyUsedPct}%`
    : '';
  const extra = [imp.data?.probe?.state, pct, gd].filter(Boolean).join(' · ');
  const count = imp.data?.imported?.cookieCount || cookies.length;
  item.status = 'done';
  item.detail = `Zapisano ${count} cookies${extra ? ` (${extra})` : ''}`;
  addJobLog(job, `✓ ${item.accountName}: ${item.detail}`);
}

async function runSingleAccountOnboard(job, item, conn, options) {
  item.status = 'running';
  item.detail = 'Tworzenie konta w AgentLB…';
  job.currentStep = `[${job.currentIndex + 1}/${job.items.length}] ${item.accountName}: rejestracja w AgentLB`;
  setBadge(`${job.currentIndex + 1}/${job.items.length}`, '#1f6feb');
  persistJobSnapshot(job);

  if (options.skipExistingWithSession && item.existsInAgentLb && item.existingHasSession) {
    item.status = 'skipped';
    item.detail = 'Już istnieje i ma aktywną sesję';
    addJobLog(job, `↷ ${item.accountName} (${item.email}): pominięto (ma już sesję).`);
    return;
  }

  // 1. Create or update account record in AgentLB
  const chosenRegion = typeof options.vpnRegion === 'string' && options.vpnRegion.trim()
    ? options.vpnRegion.trim().toLowerCase()
    : '';
  if (!item.existsInAgentLb) {
    const createBody = {
      name: item.accountName,
      email: item.email,
      exchangeDir: item.exchangeDir,
      batchPrefix: item.batchPrefix,
      autoApproveDriveTools: options.autoApproveDriveTools !== false,
      enabled: true,
    };
    if (chosenRegion) createBody.vpnRegion = chosenRegion;
    if (item.password) createBody.password = item.password;
    const created = await agentLbApiBg('/accounts', 'POST', createBody, conn);
    if (!created.ok) {
      throw new Error(`POST /accounts HTTP ${created.status || 'net'}: ${created.data?.error || created.error || 'create_failed'}`);
    }
    const regNote = chosenRegion ? `, region ${chosenRegion}` : '';
    addJobLog(job, `+ Utworzono konto ${item.accountName} (${item.email}, folder ${item.exchangeDir}${regNote}).`);
  } else {
    const patchBody = {
      email: item.email,
      autoApproveDriveTools: options.autoApproveDriveTools !== false,
    };
    if (chosenRegion) patchBody.vpnRegion = chosenRegion;
    if (item.password) patchBody.password = item.password;
    const updated = await agentLbApiBg(`/accounts/${encodeURIComponent(item.accountName)}`, 'PATCH', patchBody, conn);
    if (!updated.ok) {
      addJobLog(job, `⚠ ${item.accountName}: ostrzeżenie przy aktualizacji rekordu (${updated.data?.error || updated.error || updated.status}).`);
    } else {
      addJobLog(job, `↻ Zaktualizowano istniejące konto ${item.accountName} (${item.email}).`);
    }
  }

  if (!options.autoLogin) {
    item.status = 'done';
    item.detail = 'Rekord zapisany w AgentLB (bez logowania)';
    return;
  }

  // 2. Capture baseline of existing emails in tmailgo.com BEFORE triggering Meta login
  let tmailToken = '';
  let tmailApiBase = null;
  let tmailReady = false;
  const seenEmailIds = new Set();
  const loginStartedAtMs = Date.now();
  if (!job.tmailTabContext) job.tmailTabContext = { tabId: null };

  const mailHostLabel = item.mailProvider === 'tuan89' || AgentLbOnboardUtils.isTuan89ApiBase(item.accessUrl)
    ? 'tuan89.site'
    : 'tmailgo.com';
  const canConnectMailbox = item.tmailSupported && (item.password || mailHostLabel === 'tuan89.site');

  if (canConnectMailbox) {
    job.currentStep = `[${job.currentIndex + 1}/${job.items.length}] ${item.accountName}: łączenie z ${mailHostLabel}…`;
    persistJobSnapshot(job);
    try {
      const sess = await tmailCreateSession(item.email, item.password, item.accessUrl, job.tmailTabContext);
      tmailToken = sess.token || '';
      tmailApiBase = sess.apiBase;
      tmailReady = true;
      const existingMails = await tmailListEmails(item.email, tmailToken, tmailApiBase, job.tmailTabContext);
      for (const m of existingMails) {
        if (m && m.id != null) seenEmailIds.add(String(m.id));
      }
      addJobLog(job, `✉ ${mailHostLabel} gotowe dla ${item.email} (istniejących maili: ${seenEmailIds.size}).`);
    } catch (err) {
      tmailReady = false;
      addJobLog(job, `⚠ ${mailHostLabel}: ${err.message} (możesz dokończyć OTP ręcznie).`);
    }
  }

  // 3. Clear muse/meta cookies & open https://muse.ai/
  job.currentStep = `[${job.currentIndex + 1}/${job.items.length}] ${item.accountName}: czyszczenie cookies i otwieranie muse.ai…`;
  persistJobSnapshot(job);
  const onboardStoreId = job.tabId ? await resolveCookieStoreIdForTab(job.tabId) : null;
  await clearExistingMuseCookies(onboardStoreId);

  if (job.tabId) {
    try {
      await chrome.tabs.update(job.tabId, { url: 'https://muse.ai/', active: true });
    } catch {
      const tab = await chrome.tabs.create({ url: 'https://muse.ai/', active: true });
      job.tabId = tab?.id ?? null;
    }
  } else {
    const tab = await chrome.tabs.create({ url: 'https://muse.ai/', active: true });
    job.tabId = tab?.id ?? null;
  }
  if (!job.tabId) throw new Error('Nie udało się otworzyć karty muse.ai.');
  await waitForTabReady(job.tabId, 15000);

  // 4. Interactive login state machine
  let emailSubmitted = false;
  let passwordSubmitted = false;
  let lastSubmittedOtp = null;
  let lastButtonClickAt = 0;
  let lastProgressAt = Date.now();
  let loggedIn = false;
  const maxDeadline = Date.now() + 240_000;

  while (Date.now() < maxDeadline && !job.cancelRequested && !job.skipRequested) {
    if (job.forceImportRequested) {
      job.forceImportRequested = false;
      loggedIn = true;
      break;
    }

    if (job.state === 'paused') {
      const pauseOutcome = await waitWhilePaused(job);
      if (pauseOutcome === 'logged_in') {
        loggedIn = true;
        break;
      }
      lastProgressAt = Date.now();
      continue;
    }

    let tab;
    try {
      tab = await chrome.tabs.get(job.tabId);
    } catch {
      throw new Error('Karta logowania została zamknięta.');
    }

    const tabUrl = String(tab.url || '');
    const canInject = /^https:\/\/([^/]*\.)?(muse\.ai|auth\.meta\.com|meta\.ai|accountscenter\.meta\.com)\//i.test(tabUrl);
    if (!canInject) {
      await sleep(1500);
      continue;
    }

    let stepRes = null;
    try {
      const injected = await chrome.scripting.executeScript({
        target: { tabId: job.tabId },
        func: inspectAndActOnLoginPage,
        args: [{
          email: item.email,
          password: item.password || '',
          emailSubmitted,
          passwordSubmitted,
          otpCode: '',
          lastSubmittedOtp,
          canClickButton: Date.now() - lastButtonClickAt > 3500,
        }],
      });
      stepRes = injected?.[0]?.result || null;
    } catch {
      // Tab may be mid-navigation; retry shortly
      await sleep(1200);
      continue;
    }

    if (!stepRes) {
      await sleep(1200);
      continue;
    }

    if (stepRes.status === 'logged_in') {
      const tabStoreId = job.tabId ? await resolveCookieStoreIdForTab(job.tabId) : null;
      const cookies = await collectMuseCookiesFromStore(tabStoreId);
      const museCount = cookies.filter((c) => c.domain === 'muse.ai' || c.domain.endsWith('.muse.ai')).length;
      if (museCount > 0) {
        addJobLog(job, `✓ Zalogowano na muse.ai (${item.accountName}).`);
        loggedIn = true;
        break;
      }
    }

    if (stepRes.status === 'human_gate') {
      job.state = 'paused';
      job.pauseReason = `Wymagana ręczna akcja (${stepRes.reason || 'weryfikacja'}) w otwartej karcie. Dokończ ten krok ręcznie — automat wznowi po zalogowaniu lub po kliknięciu Wznów.`;
      job.currentStep = `PAUZA (${item.accountName}): ręczna weryfikacja`;
      setBadge('WAIT', '#d29922');
      addJobLog(job, `⏸ ${item.accountName}: wykryto ${stepRes.reason} — pauza dla ręcznej interwencji.`);
      persistJobSnapshot(job);
      try { await chrome.tabs.update(job.tabId, { active: true }); } catch { /* ignore */ }
      continue;
    }

    if (stepRes.status === 'clicked_switch_account' || stepRes.status === 'clicked_login' || stepRes.status === 'clicked_continue') {
      lastButtonClickAt = Date.now();
      lastProgressAt = Date.now();
      job.currentStep = `[${job.currentIndex + 1}/${job.items.length}] ${item.accountName}: kliknięto "${stepRes.clicked}"`;
      addJobLog(job, `→ ${item.accountName}: kliknięto "${stepRes.clicked}".`);
      persistJobSnapshot(job);
      await sleep(2500);
      continue;
    }

    if (stepRes.status === 'submitted_email') {
      emailSubmitted = true;
      lastButtonClickAt = Date.now();
      lastProgressAt = Date.now();
      job.currentStep = `[${job.currentIndex + 1}/${job.items.length}] ${item.accountName}: wpisano email`;
      addJobLog(job, `→ ${item.accountName}: wpisano email ${item.email}.`);
      persistJobSnapshot(job);
      await sleep(3000);
      continue;
    }

    if (stepRes.status === 'submitted_password') {
      passwordSubmitted = true;
      lastButtonClickAt = Date.now();
      lastProgressAt = Date.now();
      job.currentStep = `[${job.currentIndex + 1}/${job.items.length}] ${item.accountName}: wpisano hasło`;
      addJobLog(job, `→ ${item.accountName}: wpisano hasło.`);
      persistJobSnapshot(job);
      await sleep(3000);
      continue;
    }

    if (stepRes.status === 'clicked_email_code') {
      lastButtonClickAt = Date.now();
      lastProgressAt = Date.now();
      addJobLog(job, `→ ${item.accountName}: przełączono na logowanie kodem email.`);
      persistJobSnapshot(job);
      await sleep(2500);
      continue;
    }

    if (stepRes.status === 'needs_otp') {
      if (!tmailReady || !tmailApiBase) {
        job.state = 'paused';
        job.pauseReason = 'Ekran kodu OTP, ale brak połączenia z tmailgo.com — wpisz kod ręcznie w karcie.';
        setBadge('OTP', '#d29922');
        persistJobSnapshot(job);
        continue;
      }

      job.currentStep = `[${job.currentIndex + 1}/${job.items.length}] ${item.accountName}: czekam na kod OTP z tmailgo.com…`;
      setBadge('OTP', '#d29922');
      addJobLog(job, `⏳ ${item.accountName}: wykryto pole kodu — odpytuję tmailgo.com…`);
      persistJobSnapshot(job);

      let foundOtp = null;
      const otpDeadline = Date.now() + 90_000;
      while (Date.now() < otpDeadline && !job.cancelRequested && !job.skipRequested && job.state === 'running') {
        try {
          const { otp } = await tmailFindOtpOnce({
            email: item.email,
            token: tmailToken,
            apiBase: tmailApiBase,
            seenIds: seenEmailIds,
            minTimestampMs: loginStartedAtMs,
            tabContext: job.tmailTabContext,
          });
          if (otp && otp.code && otp.code !== lastSubmittedOtp) {
            foundOtp = otp;
            break;
          }
        } catch (err) {
          if (err?.humanGate) {
            job.state = 'paused';
            job.pauseReason = err.message || 'tmailgo.com wymaga ręcznej weryfikacji (CAPTCHA/Cloudflare) — wpisz kod OTP ręcznie.';
            setBadge('WAIT', '#d29922');
            addJobLog(job, `⏸ ${item.accountName}: ${job.pauseReason}`);
            persistJobSnapshot(job);
            break;
          }
          if (err?.status === 401) {
            try {
              const refreshed = await tmailCreateSession(item.email, item.password, item.accessUrl, job.tmailTabContext);
              tmailToken = refreshed.token || '';
            } catch (refreshErr) {
              if (refreshErr?.humanGate) {
                job.state = 'paused';
                job.pauseReason = refreshErr.message || 'tmailgo.com wymaga ręcznej weryfikacji (CAPTCHA/Cloudflare) — wpisz kod OTP ręcznie.';
                setBadge('WAIT', '#d29922');
                addJobLog(job, `⏸ ${item.accountName}: ${job.pauseReason}`);
                persistJobSnapshot(job);
                break;
              }
            }
          }
        }
        await sleep(3000);
      }

      if (!foundOtp) {
        if (job.cancelRequested || job.skipRequested) break;
        if (job.state === 'paused') continue;
        job.state = 'paused';
        job.pauseReason = 'Nie przyszedł nowy kod OTP z tmailgo.com w ciągu 90 s. Wpisz kod ręcznie lub kliknij Wznów, aby spróbować ponownie.';
        setBadge('WAIT', '#d29922');
        addJobLog(job, `⏸ ${item.accountName}: timeout oczekiwania na kod OTP (90 s).`);
        persistJobSnapshot(job);
        continue;
      }

      if (foundOtp.emailId) seenEmailIds.add(String(foundOtp.emailId));
      job.lastOtp = {
        code: foundOtp.code,
        email: item.email,
        subject: foundOtp.subject,
        at: new Date().toISOString(),
      };
      addJobLog(job, `🔑 ${item.accountName}: pobrano kod OTP ${foundOtp.code} (${foundOtp.subject || 'Meta'}).`);
      persistJobSnapshot(job);

      try {
        const fillRes = await chrome.scripting.executeScript({
          target: { tabId: job.tabId },
          func: inspectAndActOnLoginPage,
          args: [{
            email: item.email,
            password: item.password || '',
            emailSubmitted: true,
            passwordSubmitted,
            otpCode: foundOtp.code,
            lastSubmittedOtp,
            canClickButton: true,
          }],
        });
        if (fillRes?.[0]?.result?.status === 'submitted_otp') {
          lastSubmittedOtp = foundOtp.code;
          lastProgressAt = Date.now();
          setBadge(`${job.currentIndex + 1}/${job.items.length}`, '#1f6feb');
          job.currentStep = `[${job.currentIndex + 1}/${job.items.length}] ${item.accountName}: wpisano kod ${foundOtp.code}, czekam na muse.ai…`;
          persistJobSnapshot(job);
        }
      } catch { /* retry next tick */ }
      await sleep(3500);
      continue;
    }

    // Waiting / unknown screen timeout -> clean pause for human handoff
    if (Date.now() - lastProgressAt > 45_000) {
      job.state = 'paused';
      job.pauseReason = `Brak postępu przez 45 s (${tabUrl}). Dokończ krok ręcznie w otwartej karcie — automat wykryje zalogowanie lub wznowi po kliknięciu Wznów.`;
      setBadge('WAIT', '#d29922');
      addJobLog(job, `⏸ ${item.accountName}: pauza (ekran nierozpoznany przez 45 s).`);
      persistJobSnapshot(job);
      try { await chrome.tabs.update(job.tabId, { active: true }); } catch { /* ignore */ }
      continue;
    }

    await sleep(2000);
  }

  if (job.cancelRequested) {
    item.status = 'cancelled';
    item.detail = 'Przerwano przez użytkownika';
    return;
  }
  if (job.skipRequested) {
    job.skipRequested = false;
    item.status = 'skipped';
    item.detail = 'Pominięto przez użytkownika';
    addJobLog(job, `↷ Pominięto ${item.accountName}.`);
    return;
  }
  if (!loggedIn) {
    throw new Error('Przekroczono limit czasu logowania do muse.ai.');
  }

  // 5. Configure max permissions (Browser + Google Drive -> Allow) & optional Google Drive OAuth handoff
  await sleep(2200);
  if (options.configureMaxPermissions !== false && job.tabId && !job.cancelRequested && !job.skipRequested) {
    job.currentStep = `[${job.currentIndex + 1}/${job.items.length}] ${item.accountName}: ustawianie uprawnień MAX (Przeglądarka + GD)…`;
    persistJobSnapshot(job);
    try {
      const permRes = await configureMusePermissionsOnTab(job.tabId, { triggerDriveConnect: true });
      if (permRes && permRes.ok && permRes.status === 'configured') {
        addJobLog(
          job,
          `⚙ ${item.accountName}: uprawnienia MAX gotowe (Przeglądarka: +${permRes.browserChanged || 0}, Dysk Google: +${permRes.driveChanged || 0}).`,
        );
      } else if (permRes && permRes.ok && permRes.status === 'needs_drive_oauth') {
        addJobLog(
          job,
          `⚙ ${item.accountName}: Przeglądarka (+${permRes.browserChanged || 0}). Otwarto łączenie z Google Drive — wybierz robocze konto Google i kliknij Wznów.`,
        );
        job.state = 'paused';
        job.pauseMode = 'drive_oauth';
        job.pauseReason = 'Wybierz robocze konto Google (np. gotovalues@gmail.com) i zatwierdź dostęp do Google Drive, a po powrocie na muse.ai kliknij Wznów (ustawię wtedy uprawnienia Dysku Google na MAX i zapiszę sesję).';
        job.currentStep = `PAUZA (${item.accountName}): zatwierdź Google Drive i kliknij Wznów`;
        setBadge('GD', '#d29922');
        persistJobSnapshot(job);
        await waitWhilePaused(job);

        if (job.cancelRequested) {
          item.status = 'cancelled';
          item.detail = 'Przerwano przez użytkownika';
          return;
        }
        if (job.skipRequested) {
          job.skipRequested = false;
          item.status = 'skipped';
          item.detail = 'Pominięto przez użytkownika';
          addJobLog(job, `↷ Pominięto ${item.accountName}.`);
          return;
        }
        if (!job.forceImportRequested) {
          await sleep(1500);
          try {
            const afterOauth = await configureMusePermissionsOnTab(job.tabId, { triggerDriveConnect: false });
            if (afterOauth && afterOauth.ok && afterOauth.driveConnected) {
              addJobLog(job, `✓ ${item.accountName}: uprawnienia Dysku Google ustawione na MAX (+${afterOauth.driveChanged || 0}).`);
            } else {
              addJobLog(job, `⚠ ${item.accountName}: Dysk Google nadal niepołączony — zapisuję sesję mimo to.`);
            }
          } catch (permErr) {
            addJobLog(job, `⚠ ${item.accountName}: nie udało się dokończyć uprawnień GD (${permErr?.message || 'err'}).`);
          }
        }
      } else if (permRes && !permRes.ok) {
        addJobLog(job, `⚠ ${item.accountName}: uprawnienia MAX pominięte (${permRes.error || permRes.status}).`);
      } else if (permRes && permRes.ok) {
        addJobLog(
          job,
          `⚠ ${item.accountName}: Przeglądarka (+${permRes.browserChanged || 0}), Dysk Google nieznaleziony (${permRes.status}).`,
        );
      }
    } catch (permErr) {
      addJobLog(job, `⚠ ${item.accountName}: błąd ustawiania uprawnień (${permErr?.message || 'err'}).`);
    }
  }

  // 6. Let auth cookies settle briefly, then import session into AgentLB
  await sleep(1500);
  await importCurrentSessionForItem(job, item, conn, options.verifyOnImport !== false);
}

async function runOnboardJob(job, conn, options) {
  job.tmailTabContext = { tabId: null };
  try {
    for (let i = 0; i < job.items.length; i += 1) {
      if (job.cancelRequested) break;
      job.currentIndex = i;
      job.skipRequested = false;
      job.forceImportRequested = false;
      const item = job.items[i];
      try {
        await runSingleAccountOnboard(job, item, conn, options);
      } catch (err) {
        item.status = 'error';
        item.detail = err?.message || 'Błąd onboardingu';
        addJobLog(job, `✗ ${item.accountName}: ${item.detail}`);
      }
      persistJobSnapshot(job);
    }

    job.state = job.cancelRequested ? 'cancelled' : 'done';
    job.finishedAt = new Date().toISOString();
    const okCount = job.items.filter((x) => x.status === 'done').length;
    const errCount = job.items.filter((x) => x.status === 'error').length;
    job.currentStep = job.cancelRequested
      ? `Zatrzymano (gotowe: ${okCount}/${job.items.length})`
      : `Zakończono: ${okCount}/${job.items.length} OK${errCount ? `, błędów: ${errCount}` : ''}`;
    setBadge(errCount > 0 ? 'ERR' : 'OK', errCount > 0 ? '#da3633' : '#238636');
    persistJobSnapshot(job);
    setTimeout(() => {
      if (!activeJob || activeJob.id === job.id) setBadge('');
    }, 15000);
  } catch (fatal) {
    job.state = 'error';
    job.currentStep = `Błąd krytyczny: ${fatal?.message || 'unknown'}`;
    setBadge('ERR', '#da3633');
    persistJobSnapshot(job);
  } finally {
    // Wipe passwords from memory and close any temporary tmailgo.com background tab
    for (const it of job.items) {
      it.password = '';
    }
    if (job.tmailTabContext?.tabId) {
      await closeTabSafe(job.tmailTabContext.tabId);
      job.tmailTabContext.tabId = null;
    }
  }
}

function sendNativeUpdater(payload) {
  return new Promise((resolve) => {
    if (!chrome.runtime || typeof chrome.runtime.sendNativeMessage !== 'function') {
      resolve({ ok: false, error: 'native_messaging_unavailable' });
      return;
    }
    try {
      chrome.runtime.sendNativeMessage(NATIVE_UPDATER_HOST, payload, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message || 'native_host_unavailable' });
          return;
        }
        resolve(res && typeof res === 'object' ? res : { ok: false, error: 'empty_native_response' });
      });
    } catch (err) {
      resolve({ ok: false, error: err?.message || 'native_message_failed' });
    }
  });
}

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------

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
    const conn = {
      agentLbTabId: sender.tab ? sender.tab.id : (message.agentLbTabId || null),
      serverUrl: sender.tab ? '' : (message.serverUrl || ''),
      apiKey: sender.tab ? '' : (message.apiKey || ''),
    };
    applyMuseCookiesAndOpen({
      cookies: message.cookies,
      baseUrl: message.baseUrl,
      accountName: message.accountName,
      email: message.email,
      hasPassword: Boolean(message.hasPassword),
      freshLogin: Boolean(message.freshLogin),
      conn,
    })
      .then((out) => sendResponse(out))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'open_session_failed' }));
    return true;
  }

  if (type === 'AGENTLB_MUSE_APPLY_MAX_PERMISSIONS') {
    (async () => {
      let targetTabId = typeof message.tabId === 'number' ? message.tabId : null;
      if (!targetTabId) {
        const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const activeMuse = activeTabs.find((t) => t && t.id && /^https:\/\/([^/]*\.)?muse\.ai\//i.test(String(t.url || '')));
        if (activeMuse) {
          targetTabId = activeMuse.id;
        } else {
          const allTabs = await chrome.tabs.query({});
          const anyMuse = allTabs.find((t) => t && t.id && /^https:\/\/([^/]*\.)?muse\.ai\//i.test(String(t.url || '')));
          if (anyMuse) targetTabId = anyMuse.id;
        }
      }
      if (!targetTabId) {
        return { ok: false, error: 'Brak otwartej karty https://muse.ai/ — otwórz najpierw konto Muse w karcie.' };
      }
      return configureMusePermissionsOnTab(targetTabId, {
        triggerDriveConnect: Boolean(message.triggerDriveConnect),
      });
    })()
      .then((out) => sendResponse(out))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'apply_permissions_failed' }));
    return true;
  }

  if (type === 'AGENTLB_MUSE_TMAIL_LATEST_OTP') {
    (async () => {
      const tabContext = { tabId: null };
      try {
        const { token, apiBase } = await tmailCreateSession(message.email, message.password, message.accessUrl, tabContext);
        const { otp, emails } = await tmailFindOtpOnce({
          email: message.email,
          token,
          apiBase,
          seenIds: new Set(),
          minTimestampMs: 0,
          tabContext,
        });
        if (!otp) {
          return { ok: false, error: `Brak 6-cyfrowego kodu w skrzynce (${emails.length} wiadomości).` };
        }
        return { ok: true, otp, emailCount: emails.length };
      } finally {
        await closeTabSafe(tabContext.tabId);
      }
    })()
      .then((out) => sendResponse(out))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'tmail_otp_failed' }));
    return true;
  }

  if (type === 'AGENTLB_MUSE_AUTO_ONBOARD_STATUS') {
    if (activeJob) {
      sendResponse({ ok: true, job: publicJobSnapshot(activeJob) });
      return false;
    }
    if (chrome.storage?.session) {
      chrome.storage.session.get(['lastOnboardSnapshot'])
        .then((res) => sendResponse({ ok: true, job: res?.lastOnboardSnapshot || { active: false } }))
        .catch(() => sendResponse({ ok: true, job: { active: false } }));
      return true;
    }
    sendResponse({ ok: true, job: { active: false } });
    return false;
  }

  if (type === 'AGENTLB_MUSE_AUTO_ONBOARD_CONTROL') {
    if (!activeJob) {
      sendResponse({ ok: false, error: 'Brak aktywnego zadania.' });
      return false;
    }
    const action = String(message.action || '');
    if (action === 'resume') {
      if (activeJob.state === 'paused') {
        activeJob.state = 'running';
        activeJob.pauseReason = null;
        addJobLog(activeJob, '▶ Wznowiono zadanie.');
        setBadge(`${activeJob.currentIndex + 1}/${activeJob.items.length}`, '#1f6feb');
        persistJobSnapshot(activeJob);
      }
    } else if (action === 'skip') {
      activeJob.skipRequested = true;
      if (activeJob.state === 'paused') {
        activeJob.state = 'running';
        activeJob.pauseReason = null;
      }
    } else if (action === 'force_import') {
      activeJob.forceImportRequested = true;
      if (activeJob.state === 'paused') {
        activeJob.state = 'running';
        activeJob.pauseReason = null;
      }
    } else if (action === 'cancel') {
      activeJob.cancelRequested = true;
      if (activeJob.state === 'paused') {
        activeJob.state = 'running';
        activeJob.pauseReason = null;
      }
      addJobLog(activeJob, '⏹ Zatrzymywanie zadania…');
      persistJobSnapshot(activeJob);
    }
    sendResponse({ ok: true, job: publicJobSnapshot(activeJob) });
    return false;
  }

  if (type === 'AGENTLB_MUSE_AUTO_ONBOARD_START') {
    if (activeJob && (activeJob.state === 'running' || activeJob.state === 'paused')) {
      sendResponse({ ok: false, error: 'Zadanie auto-dodawania już trwa — zatrzymaj je najpierw.', job: publicJobSnapshot(activeJob) });
      return false;
    }
    const rawItems = Array.isArray(message.items) ? message.items : [];
    if (rawItems.length === 0) {
      sendResponse({ ok: false, error: 'Brak poprawnych kont na liście.' });
      return false;
    }

    const job = {
      id: `onb_${Date.now()}`,
      state: 'running',
      currentIndex: 0,
      currentStep: 'Uruchamianie…',
      pauseReason: null,
      pauseMode: null,
      lastOtp: null,
      tabId: null,
      cancelRequested: false,
      skipRequested: false,
      forceImportRequested: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      logs: [],
      items: rawItems.map((it) => ({
        accountName: String(it.accountName || '').trim().toLowerCase(),
        email: String(it.email || '').trim().toLowerCase(),
        password: String(it.password || ''),
        accessUrl: String(it.accessUrl || defaultAccessUrlForEmail(it.email)),
        mailProvider: String(it.mailProvider || resolveAutoOtpProviderForEmail(it.email) || ''),
        tmailSupported: Boolean(it.tmailSupported),
        exchangeDir: String(it.exchangeDir || `_akta_trans_exchange_${String(it.accountName || '').trim().toLowerCase()}`),
        batchPrefix: String(it.batchPrefix || `batch_${String(it.accountName || '').trim().toLowerCase()}`),
        existsInAgentLb: Boolean(it.existsInAgentLb),
        existingHasSession: Boolean(it.existingHasSession),
        status: 'pending',
        detail: 'Oczekuje',
      })),
    };
    activeJob = job;
    addJobLog(job, `Start auto-dodawania: ${job.items.length} kont(a).`);
    persistJobSnapshot(job);

    const conn = {
      agentLbTabId: message.agentLbTabId || null,
      serverUrl: message.serverUrl || '',
      apiKey: message.apiKey || '',
    };
    const options = message.options && typeof message.options === 'object' ? message.options : {};
    runOnboardJob(job, conn, options);

    sendResponse({ ok: true, job: publicJobSnapshot(job) });
    return false;
  }

  if (type === 'AGENTLB_MUSE_CHECK_NATIVE_UPDATER') {
    sendNativeUpdater({ action: 'ping' })
      .then((res) => {
        sendResponse({
          ok: true,
          installed: Boolean(res && res.ok),
          hostVersion: res?.hostVersion || null,
          targetDir: res?.targetDir || null,
          error: res && res.ok ? null : (res?.error || null),
          extensionId: chrome.runtime.id,
          version: EXT_VERSION,
        });
      });
    return true;
  }

  if (type === 'AGENTLB_MUSE_SELF_UPDATE') {
    // Never trust caller-supplied files/hashes from page postMessage; always fetch the bundle
    // directly from the authenticated AgentLB server (tab same-origin session or saved admin key).
    (async () => {
      const conn = {
        agentLbTabId: sender.tab ? sender.tab.id : (message.agentLbTabId || null),
        serverUrl: sender.tab ? '' : (message.serverUrl || ''),
        apiKey: sender.tab ? '' : (message.apiKey || ''),
      };
      const bundleRes = await agentLbApiBg('/extension/bundle.json', 'GET', null, conn);
      if (!bundleRes || !bundleRes.ok || !bundleRes.data || !Array.isArray(bundleRes.data.files)) {
        sendResponse({
          ok: false,
          error: bundleRes?.data?.error || bundleRes?.error || `bundle_fetch_failed_${bundleRes?.status || 0}`,
        });
        return;
      }
      const version = typeof bundleRes.data.version === 'string' ? bundleRes.data.version.trim() : '';
      const sha256 = typeof bundleRes.data.sha256 === 'string' ? bundleRes.data.sha256.trim().toLowerCase() : '';
      const files = bundleRes.data.files;
      if (!version || !sha256 || files.length === 0) {
        sendResponse({ ok: false, error: 'invalid_server_update_bundle' });
        return;
      }
      const res = await sendNativeUpdater({ action: 'update', version, sha256, files });
      if (!res || !res.ok) {
        sendResponse({ ok: false, error: res?.error || 'native_update_failed' });
        return;
      }
      try {
        await chrome.storage.local.set({
          installedBundleSha256: res.sha256 || sha256,
          installedBundleVersion: res.version || version,
        });
      } catch { /* ignore */ }
      sendResponse({
        ok: true,
        version: res.version || version,
        sha256: res.sha256 || sha256,
        updatedCount: res.updatedCount || files.length,
        reloading: true,
      });
      setTimeout(() => {
        try { chrome.runtime.reload(); } catch { /* ignore */ }
      }, 450);
    })().catch((err) => {
      sendResponse({ ok: false, error: err?.message || 'self_update_failed' });
    });
    return true;
  }

  if (type === 'AGENTLB_MUSE_RENEW_EXPIRED') {
    const conn = {
      agentLbTabId: sender.tab ? sender.tab.id : (message.agentLbTabId || null),
      serverUrl: sender.tab ? '' : (message.serverUrl || ''),
      apiKey: sender.tab ? '' : (message.apiKey || ''),
    };
    runMuseAutoRenew({ trigger: 'manual', conn })
      .then((out) => sendResponse(out))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'renew_expired_failed' }));
    return true;
  }

  if (type === 'AGENTLB_MUSE_RENEW_CANCEL') {
    if (activeRenewJob) {
      activeRenewJob.cancelled = true;
      sendResponse({ ok: true, cancelled: true });
    } else {
      sendResponse({ ok: true, cancelled: false });
    }
    return false;
  }

  if (type === 'AGENTLB_MUSE_AUTO_RENEW_STATUS') {
    readAutoRenewConfig()
      .then((config) => {
        sendResponse({
          ok: true,
          config,
          running: Boolean(activeRenewJob),
          currentAccount: activeRenewJob?.currentAccount || null,
          done: activeRenewJob?.done || 0,
          total: activeRenewJob?.total || 0,
          renewed: activeRenewJob?.renewed || 0,
          failed: activeRenewJob?.failed || 0,
        });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'auto_renew_status_failed' }));
    return true;
  }

  if (type === 'AGENTLB_MUSE_AUTO_RENEW_CONFIG') {
    (async () => {
      const patch = {};
      if (typeof message.enabled === 'boolean') patch.autoRenewEnabled = message.enabled;
      if (message.intervalMin !== undefined) {
        patch.autoRenewIntervalMin = clampInt(message.intervalMin, 15, 720, DEFAULT_AUTO_RENEW_INTERVAL_MIN);
      }
      if (message.leadHours !== undefined) {
        patch.autoRenewLeadHours = clampInt(message.leadHours, 1, 24, DEFAULT_AUTO_RENEW_LEAD_HOURS);
      }
      if (chrome.storage?.local?.set && Object.keys(patch).length > 0) {
        await chrome.storage.local.set(patch);
      }
      await syncAutoRenewAlarm();
      const config = await readAutoRenewConfig();
      return { ok: true, config };
    })()
      .then((out) => sendResponse(out))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'auto_renew_config_failed' }));
    return true;
  }

  if (type === 'AGENTLB_MUSE_RELOAD') {
    sendResponse({ ok: true, reloading: true });
    setTimeout(() => {
      try { chrome.runtime.reload(); } catch { /* ignore */ }
    }, 200);
    return false;
  }

  return false;
});

if (chrome.tabs?.onRemoved?.addListener) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    const af = activeTabAutofills.get(tabId);
    if (af) {
      af.cancelled = true;
      activeTabAutofills.delete(tabId);
    }
    if (lastOpenedMuseSession?.tabId === tabId) {
      lastOpenedMuseSession = null;
    }
  });
}

if (chrome.alarms?.onAlarm?.addListener) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || alarm.name !== AUTO_RENEW_ALARM) return;
    readAutoRenewConfig()
      .then((cfg) => {
        if (!cfg.enabled) return;
        return runMuseAutoRenew({ trigger: 'alarm' });
      })
      .catch(() => {});
  });
}

if (chrome.runtime?.onInstalled?.addListener) {
  chrome.runtime.onInstalled.addListener(() => {
    reinjectAgentLbTabs().catch(() => {});
    syncAutoRenewAlarm().catch(() => {});
  });
}

if (chrome.runtime?.onStartup?.addListener) {
  chrome.runtime.onStartup.addListener(() => {
    reinjectAgentLbTabs().catch(() => {});
    syncAutoRenewAlarm().catch(() => {});
  });
}

syncAutoRenewAlarm().catch(() => {});
