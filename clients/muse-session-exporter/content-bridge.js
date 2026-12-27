/* global chrome, document, window */
(function () {
  'use strict';

  const EXT_VERSION = '2.6.1';
  const REQ_CHANNEL = 'agentlb-muse-ext-req';
  const RES_CHANNEL = 'agentlb-muse-ext-res';
  const ACTION_TO_MSG = Object.assign(Object.create(null), {
    ping: 'AGENTLB_MUSE_PING',
    get_cookies: 'AGENTLB_MUSE_GET_COOKIES',
    open_session: 'AGENTLB_MUSE_OPEN_SESSION',
    renew_expired: 'AGENTLB_MUSE_RENEW_EXPIRED',
    check_updater: 'AGENTLB_MUSE_CHECK_NATIVE_UPDATER',
    self_update: 'AGENTLB_MUSE_SELF_UPDATE',
    reload_extension: 'AGENTLB_MUSE_RELOAD',
  });
  const MUSE_ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9._+-]{0,63}(?:@[a-z0-9][a-z0-9.-]{0,62})?$/;
  const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

  function isValidDecodedName(rawSegment) {
    try {
      const decoded = decodeURIComponent(rawSegment).trim().toLowerCase();
      return Boolean(decoded && decoded.length <= 128 && !decoded.includes('..') && MUSE_ACCOUNT_NAME_RE.test(decoded));
    } catch {
      return false;
    }
  }

  function isValidTabApiRequest(method, apiPath) {
    if (method !== 'GET' && method !== 'POST' && method !== 'PATCH') return false;
    if (typeof apiPath !== 'string' || !apiPath || CONTROL_CHAR_RE.test(apiPath)) return false;
    if (apiPath.includes('..') || /%2e/i.test(apiPath) || apiPath.includes('\\') || apiPath.includes('?') || apiPath.includes('#')) {
      return false;
    }
    if (method === 'GET') {
      return apiPath === '/agent-lb/api/muse/accounts'
        || apiPath === '/agent-lb/api/muse/extension/version'
        || apiPath === '/agent-lb/api/muse/extension/bundle.json';
    }
    if (method === 'POST' && apiPath === '/agent-lb/api/muse/accounts') {
      return true;
    }
    if (method === 'PATCH') {
      const pm = /^\/agent-lb\/api\/muse\/accounts\/([^/]+)$/.exec(apiPath);
      return Boolean(pm && isValidDecodedName(pm[1]));
    }
    const m = /^\/agent-lb\/api\/muse\/accounts\/([^/]+)\/(import-session|export-session|password\/reveal)$/.exec(apiPath);
    return Boolean(m && isValidDecodedName(m[1]));
  }

  // Only activate once per live extension runtime on genuine AgentLB dashboard pages.
  if (window.__agentlbMuseBridgeActive === EXT_VERSION) return;
  if (!window.location || !window.location.origin || window.location.origin === 'null') return;
  if (!document.getElementById('museFleetSection')) return;

  window.__agentlbMuseBridgeActive = EXT_VERSION;
  const INSTANCE_ID = `${EXT_VERSION}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const pageOrigin = window.location.origin;
  document.documentElement.dataset.agentlbMuseExt = EXT_VERSION;
  document.documentElement.dataset.agentlbMuseExtInstance = INSTANCE_ID;
  try {
    window.dispatchEvent(new CustomEvent('agentlb-muse-ext-ready', { detail: { version: EXT_VERSION } }));
  } catch { /* ignore */ }

  function detachPageListener() {
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('message', onPageMessage);
    }
  }

  // 1. Page -> Extension bridge (strictly same-window, same-origin, whitelisted actions).
  function onPageMessage(event) {
    if (
      !chrome?.runtime?.id
      || document.documentElement.dataset.agentlbMuseExtInstance !== INSTANCE_ID
    ) {
      detachPageListener();
      return;
    }
    if (event.source !== window || event.origin !== pageOrigin) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.channel !== REQ_CHANNEL) return;
    const reqId = typeof data.reqId === 'string' ? data.reqId : '';
    const action = typeof data.action === 'string' ? data.action : '';
    const msgType = Object.hasOwn(ACTION_TO_MSG, action) ? ACTION_TO_MSG[action] : null;
    if (!reqId || !msgType) return;

    const payload = { type: msgType };
    if (action === 'open_session') {
      payload.cookies = Array.isArray(data.cookies) ? data.cookies : [];
      payload.baseUrl = typeof data.baseUrl === 'string' ? data.baseUrl : 'https://muse.ai/';
      if (typeof data.accountName === 'string' && data.accountName.trim()) {
        const cleanName = data.accountName.trim().toLowerCase();
        if (cleanName.length <= 128 && !cleanName.includes('..') && MUSE_ACCOUNT_NAME_RE.test(cleanName)) {
          payload.accountName = cleanName;
        }
      }
      if (typeof data.email === 'string' && data.email.trim()) {
        const cleanEmail = data.email.trim().toLowerCase();
        if (cleanEmail.length <= 160 && !CONTROL_CHAR_RE.test(cleanEmail)) {
          payload.email = cleanEmail;
        }
      }
      payload.hasPassword = Boolean(data.hasPassword);
      payload.freshLogin = Boolean(data.freshLogin);
    }
    // Note: `self_update` intentionally forwards NO untrusted file/hash payload from window.postMessage;
    // background.js fetches `/agent-lb/api/muse/extension/bundle.json` directly from the authenticated AgentLB origin.

    try {
      chrome.runtime.sendMessage(payload, (response) => {
        const runtimeErr = chrome.runtime.lastError ? chrome.runtime.lastError.message : null;
        if (runtimeErr && /context invalidated/i.test(runtimeErr)) {
          detachPageListener();
          return;
        }
        const result = runtimeErr
          ? { ok: false, error: runtimeErr }
          : (response || { ok: false, error: 'no_response' });
        window.postMessage(
          {
            channel: RES_CHANNEL,
            reqId,
            result,
          },
          pageOrigin,
        );
      });
    } catch {
      detachPageListener();
    }
  }
  window.addEventListener('message', onPageMessage);

  // 2. Extension popup/background -> Open AgentLB tab same-origin API proxy (strictly allowlisted Muse routes).
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!sender || sender.id !== chrome.runtime.id) return false;
    if (!message || typeof message !== 'object') return false;
    if (message.type === 'AGENTLB_TAB_PING') {
      sendResponse({ ok: true, origin: pageOrigin, version: EXT_VERSION });
      return false;
    }
    if (message.type === 'AGENTLB_TAB_MUSE_REFRESH') {
      window.postMessage(
        {
          channel: RES_CHANNEL,
          event: 'session_auto_saved',
          accountName: typeof message.accountName === 'string' ? message.accountName : '',
          ok: Boolean(message.ok),
          cookieCount: typeof message.cookieCount === 'number' ? message.cookieCount : 0,
          state: typeof message.state === 'string' ? message.state : null,
          weeklyUsedPct: typeof message.weeklyUsedPct === 'number' ? message.weeklyUsedPct : null,
          error: typeof message.error === 'string' ? message.error : null,
        },
        pageOrigin,
      );
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === 'AGENTLB_TAB_MUSE_RENEW_DONE') {
      window.postMessage(
        {
          channel: RES_CHANNEL,
          event: 'renew_batch_done',
          ok: Boolean(message.ok),
          total: typeof message.total === 'number' ? message.total : 0,
          renewed: typeof message.renewed === 'number' ? message.renewed : 0,
          failed: typeof message.failed === 'number' ? message.failed : 0,
          error: typeof message.error === 'string' ? message.error : null,
        },
        pageOrigin,
      );
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === 'AGENTLB_TAB_API') {
      const apiPath = typeof message.path === 'string' ? message.path : '';
      const method = typeof message.method === 'string' ? message.method.toUpperCase() : '';
      if (!isValidTabApiRequest(method, apiPath)) {
        sendResponse({ ok: false, status: 400, error: 'disallowed_path_or_method' });
        return false;
      }
      const fetchOpts = {
        method,
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      };
      if (method === 'POST' || method === 'PATCH') {
        fetchOpts.headers['Content-Type'] = 'application/json';
        fetchOpts.body = JSON.stringify(message.body || {});
      }
      fetch(apiPath, fetchOpts)
        .then(async (res) => {
          const json = await res.json().catch(() => ({}));
          sendResponse({ ok: res.ok && json?.ok !== false, status: res.status, data: json });
        })
        .catch((err) => {
          sendResponse({ ok: false, status: 0, error: err?.message || 'fetch_failed' });
        });
      return true;
    }
    return false;
  });
})();
