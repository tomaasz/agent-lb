/* global chrome, document, navigator */
(function () {
  'use strict';

  const elTabStatus = document.getElementById('tabStatus');
  const elSummary = document.getElementById('cookieSummary');
  const elSelect = document.getElementById('accountSelect');
  const elAccount = document.getElementById('accountName');
  const elVerify = document.getElementById('verifyCheck');
  const elManualCfg = document.getElementById('manualCfg');
  const elServer = document.getElementById('serverUrl');
  const elKey = document.getElementById('apiKey');
  const elStatus = document.getElementById('status');
  const btnPush = document.getElementById('btnPush');
  const btnOpen = document.getElementById('btnOpen');
  const btnCopy = document.getElementById('btnCopy');
  const btnRefresh = document.getElementById('btnRefresh');

  let activeAgentLbTab = null;

  function setStatus(text, kind) {
    elStatus.textContent = text || '';
    elStatus.className = kind || '';
  }

  function sendBg(payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(payload, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false, error: 'no_response' });
      });
    });
  }

  function sendToTab(tabId, payload) {
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, payload, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false, error: 'no_response' });
      });
    });
  }

  const MUSE_ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9._+-]{0,63}(?:@[a-z0-9][a-z0-9.-]{0,62})?$/;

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

  function isAllowedAgentLbTabUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    try {
      const u = new URL(rawUrl);
      if (u.username || u.password) return false;
      const h = u.hostname.toLowerCase();
      if (u.protocol === 'https:') return h === 'agentlb.gotova.pl';
      if (u.protocol === 'http:') return h === 'localhost' || isPrivateOrTailscaleIpv4(h);
      return false;
    } catch {
      return false;
    }
  }

  function isValidMuseAccountName(name) {
    return Boolean(name && name.length <= 128 && !name.includes('..') && MUSE_ACCOUNT_NAME_RE.test(name));
  }

  async function findOpenAgentLbTab() {
    const tabs = await chrome.tabs.query({});
    const candidates = tabs.filter((t) => Boolean(t && t.id && isAllowedAgentLbTabUrl(t.url)));
    // Prefer https://agentlb.gotova.pl first
    candidates.sort((a, b) => {
      const aPref = a.url.startsWith('https://agentlb.gotova.pl') ? 0 : 1;
      const bPref = b.url.startsWith('https://agentlb.gotova.pl') ? 0 : 1;
      return aPref - bPref;
    });
    for (const tab of candidates) {
      const pong = await sendToTab(tab.id, { type: 'AGENTLB_TAB_PING' });
      if (pong && pong.ok && pong.origin) {
        return { id: tab.id, origin: pong.origin };
      }
    }
    return null;
  }

  async function agentLbApi(pathSuffix, method, body) {
    const cleanSuffix = pathSuffix.startsWith('/') ? pathSuffix : `/${pathSuffix}`;
    if (activeAgentLbTab) {
      const res = await sendToTab(activeAgentLbTab.id, {
        type: 'AGENTLB_TAB_API',
        path: `/agent-lb/api/muse${cleanSuffix}`,
        method: method || 'GET',
        body: body || {},
      });
      if (res && (res.status > 0 || res.ok)) {
        return res;
      }
    }

    const serverUrl = elServer.value.trim().replace(/\/+$/, '');
    const apiKey = elKey.value.trim();
    if (!serverUrl || !apiKey) {
      return {
        ok: false,
        status: 0,
        error: 'Otwórz zalogowany panel https://agentlb.gotova.pl w karcie obok LUB podaj adres i klucz admina w ustawieniach ręcznych.',
      };
    }
    await chrome.storage.local.set({ serverUrl, apiKey });
    const fetchOpts = {
      method: method || 'GET',
      headers: {
        'x-api-key': apiKey,
        Accept: 'application/json',
      },
    };
    if (method === 'POST') {
      fetchOpts.headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify(body || {});
    }
    const res = await fetch(`${serverUrl}/api/muse${cleanSuffix}`, fetchOpts);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok && data?.ok !== false, status: res.status, data };
  }

  function getSelectedAccountName() {
    const typed = elAccount.value.trim().toLowerCase();
    if (typed) return typed;
    if (elSelect.style.display !== 'none' && elSelect.value) {
      return elSelect.value.trim().toLowerCase();
    }
    return '';
  }

  function renderAccountSelect(accounts, preferredName) {
    while (elSelect.firstChild) elSelect.removeChild(elSelect.firstChild);
    if (!Array.isArray(accounts) || accounts.length === 0) {
      elSelect.style.display = 'none';
      return;
    }
    accounts.forEach((acc) => {
      const opt = document.createElement('option');
      opt.value = acc.name;
      const badge = acc.hasSession ? '✓ sesja' : (acc.museCodeConnected ? 'OAuth' : 'brak sesji');
      opt.textContent = `${acc.name} (${badge})`;
      elSelect.appendChild(opt);
    });
    elSelect.style.display = 'block';
    const match = preferredName && accounts.some((a) => a.name === preferredName)
      ? preferredName
      : accounts[0].name;
    elSelect.value = match;
    elAccount.value = match;
  }

  async function refreshAccounts(preferredName) {
    const res = await agentLbApi('/accounts', 'GET');
    if (res && res.ok && res.data && Array.isArray(res.data.accounts)) {
      renderAccountSelect(res.data.accounts, preferredName);
      return true;
    }
    return false;
  }

  async function init() {
    const saved = await chrome.storage.local.get(['serverUrl', 'apiKey', 'accountName']);
    elServer.value = saved.serverUrl || 'https://agentlb.gotova.pl';
    if (saved.apiKey) elKey.value = saved.apiKey;
    if (saved.accountName) elAccount.value = saved.accountName;

    const ping = await sendBg({ type: 'AGENTLB_MUSE_PING' });
    if (ping && ping.ok) {
      elSummary.textContent = ping.museCookieCount > 0
        ? `W przeglądarce: ${ping.cookieCount} cookies (${ping.museCookieCount} z muse.ai)`
        : 'Brak aktywnych cookies muse.ai w tej przeglądarce';
    } else {
      elSummary.textContent = `Błąd odczytu cookies: ${(ping && ping.error) || 'unknown'}`;
    }

    activeAgentLbTab = await findOpenAgentLbTab();
    if (activeAgentLbTab) {
      elTabStatus.textContent = `Połączono z otwartą kartą: ${activeAgentLbTab.origin} (bez klucza)`;
      elTabStatus.className = 'pill ok';
      await refreshAccounts(saved.accountName);
    } else {
      elTabStatus.textContent = 'Brak otwartej karty AgentLB — tryb ręczny (adres + klucz)';
      elTabStatus.className = 'pill';
      elManualCfg.open = true;
      if (saved.serverUrl && saved.apiKey) {
        await refreshAccounts(saved.accountName);
      }
    }
  }

  elSelect.addEventListener('change', () => {
    elAccount.value = elSelect.value;
    chrome.storage.local.set({ accountName: elSelect.value });
  });

  btnRefresh.addEventListener('click', async () => {
    setStatus('Odświeżanie listy kont…', '');
    activeAgentLbTab = await findOpenAgentLbTab();
    const ok = await refreshAccounts(getSelectedAccountName());
    setStatus(ok ? 'Lista kont odświeżona.' : 'Nie udało się pobrać listy kont (sprawdź zalogowanie w AgentLB).', ok ? 'ok' : 'err');
  });

  btnCopy.addEventListener('click', async () => {
    setStatus('Eksportowanie…', '');
    const res = await sendBg({ type: 'AGENTLB_MUSE_GET_COOKIES' });
    if (!res || !res.ok || !res.museCookieCount) {
      setStatus('Brak cookies z muse.ai — zaloguj się najpierw na https://muse.ai.', 'err');
      return;
    }
    try {
      await navigator.clipboard.writeText(JSON.stringify({ cookies: res.cookies, origins: [] }));
      setStatus(`Skopiowano ${res.cookieCount} cookies do schowka.`, 'ok');
    } catch (err) {
      setStatus(`Błąd kopiowania: ${err.message}`, 'err');
    }
  });

  btnPush.addEventListener('click', async () => {
    const accountName = getSelectedAccountName();
    if (!isValidMuseAccountName(accountName)) {
      setStatus('Podaj poprawną nazwę / login konta Muse (np. jan@gmail.com).', 'err');
      return;
    }
    await chrome.storage.local.set({ accountName });
    btnPush.disabled = true;
    setStatus(`Wysyłanie sesji do ${accountName}…`, '');
    try {
      const cookieRes = await sendBg({ type: 'AGENTLB_MUSE_GET_COOKIES' });
      if (!cookieRes || !cookieRes.ok || !cookieRes.museCookieCount) {
        setStatus('Brak cookies z muse.ai — zaloguj się najpierw na https://muse.ai.', 'err');
        return;
      }
      const res = await agentLbApi(
        `/accounts/${encodeURIComponent(accountName)}/import-session`,
        'POST',
        { cookies: cookieRes.cookies, verify: Boolean(elVerify.checked) },
      );
      if (!res.ok) {
        setStatus(`Błąd (${res.status || 'net'}): ${res.data?.error || res.error || 'import failed'}`, 'err');
        return;
      }
      const gd = res.data?.probe?.googleDriveConnected === true
        ? 'GD OK'
        : (res.data?.probe?.googleDriveConnected === false ? 'brak GD' : '');
      const pct = typeof res.data?.probe?.usage?.weeklyUsedPct === 'number'
        ? `${res.data.probe.usage.weeklyUsedPct}%`
        : '';
      const extra = [res.data?.probe?.state, pct, gd].filter(Boolean).join(' · ');
      setStatus(`Zapisano ${res.data?.imported?.cookieCount || cookieRes.cookieCount} cookies dla ${accountName}${extra ? `\n${extra}` : ''}`, 'ok');
      await refreshAccounts(accountName);
    } catch (err) {
      setStatus(`Błąd połączenia: ${err.message}`, 'err');
    } finally {
      btnPush.disabled = false;
    }
  });

  btnOpen.addEventListener('click', async () => {
    const accountName = getSelectedAccountName();
    if (!isValidMuseAccountName(accountName)) {
      setStatus('Wybierz poprawne konto Muse do otwarcia.', 'err');
      return;
    }
    await chrome.storage.local.set({ accountName });
    btnOpen.disabled = true;
    setStatus(`Pobieranie sesji ${accountName} z AgentLB…`, '');
    try {
      const exp = await agentLbApi(`/accounts/${encodeURIComponent(accountName)}/export-session`, 'POST', {});
      if (!exp.ok || !Array.isArray(exp.data?.cookies)) {
        setStatus(`Błąd (${exp.status || 'net'}): ${exp.data?.error || exp.error || 'brak zapisanej sesji'}`, 'err');
        return;
      }
      const opened = await sendBg({
        type: 'AGENTLB_MUSE_OPEN_SESSION',
        cookies: exp.data.cookies,
        baseUrl: exp.data.baseUrl || 'https://muse.ai/',
      });
      if (!opened || !opened.ok) {
        setStatus(`Nie udało się otworzyć sesji: ${(opened && opened.error) || 'unknown'}`, 'err');
        return;
      }
      setStatus(`Otwarto ${accountName} w nowej karcie (${opened.appliedCount} cookies).`, 'ok');
    } catch (err) {
      setStatus(`Błąd: ${err.message}`, 'err');
    } finally {
      btnOpen.disabled = false;
    }
  });

  init();
})();
