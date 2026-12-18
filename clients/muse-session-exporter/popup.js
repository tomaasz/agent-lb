/* global chrome, document, navigator */
(function () {
  'use strict';

  const DOMAINS = ['muse.ai', 'auth.meta.com', 'meta.ai'];

  const elSummary = document.getElementById('cookieSummary');
  const elServer = document.getElementById('serverUrl');
  const elKey = document.getElementById('apiKey');
  const elAccount = document.getElementById('accountName');
  const elVerify = document.getElementById('verifyCheck');
  const elStatus = document.getElementById('status');
  const btnCopy = document.getElementById('btnCopy');
  const btnPush = document.getElementById('btnPush');

  function setStatus(text, kind) {
    elStatus.textContent = text || '';
    elStatus.className = kind || '';
  }

  function mapSameSite(raw) {
    const s = String(raw || '').toLowerCase();
    if (s === 'strict') return 'Strict';
    if (s === 'no_restriction' || s === 'none') return 'None';
    return 'Lax';
  }

  async function collectMuseCookies() {
    const all = [];
    const seen = new Set();
    for (const domain of DOMAINS) {
      const list = await chrome.cookies.getAll({ domain });
      for (const c of list) {
        const key = `${c.domain}|${c.path}|${c.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const sameSite = mapSameSite(c.sameSite);
        all.push({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || '/',
          expires: typeof c.expirationDate === 'number' ? Math.floor(c.expirationDate) : -1,
          httpOnly: Boolean(c.httpOnly),
          secure: sameSite === 'None' ? true : Boolean(c.secure),
          sameSite,
        });
      }
    }
    return all;
  }

  async function init() {
    const saved = await chrome.storage.local.get(['serverUrl', 'apiKey', 'accountName']);
    if (saved.serverUrl) elServer.value = saved.serverUrl;
    if (saved.apiKey) elKey.value = saved.apiKey;
    if (saved.accountName) elAccount.value = saved.accountName;

    try {
      const cookies = await collectMuseCookies();
      const museCount = cookies.filter((c) => c.domain.endsWith('muse.ai')).length;
      elSummary.textContent = museCount > 0
        ? `Gotowe: ${cookies.length} cookies (${museCount} z muse.ai)`
        : 'Brak cookies muse.ai — zaloguj się najpierw na https://muse.ai';
    } catch (err) {
      elSummary.textContent = `Błąd odczytu cookies: ${err.message}`;
    }
  }

  btnCopy.addEventListener('click', async () => {
    setStatus('Eksportowanie…', '');
    try {
      const cookies = await collectMuseCookies();
      if (!cookies.some((c) => c.domain.endsWith('muse.ai'))) {
        setStatus('Brak cookies z muse.ai — zaloguj się najpierw na https://muse.ai.', 'err');
        return;
      }
      const payload = JSON.stringify({ cookies, origins: [] });
      await navigator.clipboard.writeText(payload);
      setStatus(`Skopiowano ${cookies.length} cookies do schowka.\nWklej w AgentLB → Flota Muse → Import sesji.`, 'ok');
    } catch (err) {
      setStatus(`Błąd kopiowania: ${err.message}`, 'err');
    }
  });

  btnPush.addEventListener('click', async () => {
    const serverUrl = elServer.value.trim().replace(/\/+$/, '');
    const apiKey = elKey.value.trim();
    const accountName = elAccount.value.trim().toLowerCase();
    if (!serverUrl || !apiKey || !accountName) {
      setStatus('Podaj adres AgentLB, klucz admina i nazwę konta (np. muse-9).', 'err');
      return;
    }
    await chrome.storage.local.set({ serverUrl, apiKey, accountName });
    btnPush.disabled = true;
    setStatus('Wysyłanie sesji do AgentLB…', '');
    try {
      const cookies = await collectMuseCookies();
      if (!cookies.some((c) => c.domain.endsWith('muse.ai'))) {
        setStatus('Brak cookies z muse.ai — zaloguj się najpierw na https://muse.ai.', 'err');
        return;
      }
      const res = await fetch(
        `${serverUrl}/api/muse/accounts/${encodeURIComponent(accountName)}/import-session`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
          },
          body: JSON.stringify({
            cookies,
            verify: Boolean(elVerify.checked),
          }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setStatus(`Błąd (${res.status}): ${data.error || 'import failed'}`, 'err');
        return;
      }
      const gd = data.probe?.googleDriveConnected === true
        ? 'GD OK'
        : (data.probe?.googleDriveConnected === false ? 'brak GD' : '');
      const pct = typeof data.probe?.usage?.weeklyUsedPct === 'number'
        ? `${data.probe.usage.weeklyUsedPct}%`
        : '';
      const extra = [data.probe?.state, pct, gd].filter(Boolean).join(' · ');
      setStatus(`Zapisano ${data.imported?.cookieCount || cookies.length} cookies dla ${accountName}${extra ? `\n${extra}` : ''}`, 'ok');
    } catch (err) {
      setStatus(`Błąd połączenia: ${err.message}`, 'err');
    } finally {
      btnPush.disabled = false;
    }
  });

  init();
})();
