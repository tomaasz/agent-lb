/* global chrome, document, window, navigator, AgentLbOnboardUtils */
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
  const btnMaxPerms = document.getElementById('btnMaxPerms');
  const optAutoRenew = document.getElementById('optAutoRenew');
  const elAutoRenewInterval = document.getElementById('autoRenewInterval');
  const btnRenewExpired = document.getElementById('btnRenewExpired');
  const btnRenewCancel = document.getElementById('btnRenewCancel');
  const elAutoRenewStatus = document.getElementById('autoRenewStatus');

  // Self-updater controls
  const elUpdateBanner = document.getElementById('updateBanner');
  const elUpdateBannerText = document.getElementById('updateBannerText');
  const btnUpdateNow = document.getElementById('btnUpdateNow');
  const btnCopyInstallerBanner = document.getElementById('btnCopyInstallerBanner');
  const elUpdaterStatus = document.getElementById('updaterStatus');
  const btnCheckUpdate = document.getElementById('btnCheckUpdate');
  const btnCopyInstaller = document.getElementById('btnCopyInstaller');
  const btnDownloadZip = document.getElementById('btnDownloadZip');
  const btnReloadExt = document.getElementById('btnReloadExt');

  // Tabs
  const tabBtnSessions = document.getElementById('tabBtnSessions');
  const tabBtnOnboard = document.getElementById('tabBtnOnboard');
  const panelSessions = document.getElementById('panelSessions');
  const panelOnboard = document.getElementById('panelOnboard');

  // Auto-onboard controls
  const elCredInput = document.getElementById('credInput');
  const elParsedPreview = document.getElementById('parsedPreview');
  const elOnboardRegion = document.getElementById('onboardRegion');
  const optAutoLogin = document.getElementById('optAutoLogin');
  const optSkipActive = document.getElementById('optSkipActive');
  const optAutoApproveGd = document.getElementById('optAutoApproveGd');
  const optMaxPermissions = document.getElementById('optMaxPermissions');
  const btnStartOnboard = document.getElementById('btnStartOnboard');
  const btnFetchOtp = document.getElementById('btnFetchOtp');

  const elJobPanel = document.getElementById('jobPanel');
  const elJobStepPill = document.getElementById('jobStepPill');
  const elJobOtpBox = document.getElementById('jobOtpBox');
  const elJobOtpMeta = document.getElementById('jobOtpMeta');
  const elJobOtpCode = document.getElementById('jobOtpCode');
  const btnCopyOtp = document.getElementById('btnCopyOtp');
  const elJobItems = document.getElementById('jobItems');
  const elJobControls = document.getElementById('jobControls');
  const btnJobResume = document.getElementById('btnJobResume');
  const btnJobForceImport = document.getElementById('btnJobForceImport');
  const btnJobSkip = document.getElementById('btnJobSkip');
  const btnJobCancel = document.getElementById('btnJobCancel');
  const elJobLog = document.getElementById('jobLog');

  let activeAgentLbTab = null;
  let cachedAccounts = [];
  let parsedPlan = [];
  let pollTimer = null;
  let lastRenderedJobState = null;
  let nativeUpdaterState = { installed: false, extensionId: '', version: '2.6.2' };
  let renewPollTimer = null;
  let savedOnboardRegion = '';
  let latestServerExt = null;
  let selfUpdateInFlight = false;

  function setStatus(text, kind) {
    elStatus.textContent = text || '';
    elStatus.className = kind || '';
  }

  function switchTab(name) {
    const isOnboard = name === 'onboard';
    tabBtnSessions.classList.toggle('active', !isOnboard);
    tabBtnOnboard.classList.toggle('active', isOnboard);
    panelSessions.classList.toggle('active', !isOnboard);
    panelOnboard.classList.toggle('active', isOnboard);
  }

  function sendBg(payload) {
    return new Promise((resolve) => {
      try {
        if (!chrome?.runtime?.id) {
          resolve({ ok: false, invalidated: true, error: 'Extension context invalidated.' });
          return;
        }
        chrome.runtime.sendMessage(payload, (res) => {
          if (chrome.runtime.lastError) {
            const msg = chrome.runtime.lastError.message || 'runtime_error';
            resolve({
              ok: false,
              invalidated: /context invalidated|message port closed/i.test(msg),
              error: msg,
            });
            return;
          }
          resolve(res || { ok: false, error: 'no_response' });
        });
      } catch (err) {
        const msg = err?.message || 'runtime_error';
        resolve({
          ok: false,
          invalidated: /context invalidated/i.test(msg),
          error: msg,
        });
      }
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
    candidates.sort((a, b) => {
      const aPref = a.url.startsWith('https://agentlb.gotova.pl') ? 0 : 1;
      const bPref = b.url.startsWith('https://agentlb.gotova.pl') ? 0 : 1;
      return aPref - bPref;
    });
    for (const tab of candidates) {
      let pong = await sendToTab(tab.id, { type: 'AGENTLB_TAB_PING' });
      if (pong && pong.ok && pong.origin) {
        return { id: tab.id, origin: pong.origin };
      }
      // After an extension reload/update, existing AgentLB tabs have an orphaned content script;
      // re-inject content-bridge.js automatically so no manual F5 is needed.
      if (chrome?.scripting?.executeScript) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['content-bridge.js'],
          });
          pong = await sendToTab(tab.id, { type: 'AGENTLB_TAB_PING' });
          if (pong && pong.ok && pong.origin) {
            return { id: tab.id, origin: pong.origin };
          }
        } catch { /* ignore tabs that are not AgentLB dashboard */ }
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
    if (method === 'POST' || method === 'PATCH') {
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
    return (elSelect.value || '').trim().toLowerCase();
  }

  function formatAccountDisplayName(acc) {
    if (!acc) return '';
    const name = String(acc.name || '').trim();
    const label = String(acc.label || '').trim();
    if (label && label !== name) return label;
    const m = name.match(/^muse-(\d+)$/i);
    if (m) return `#${m[1]}`;
    return name || label;
  }

  function sortMuseAccounts(accounts) {
    return accounts.slice().sort((a, b) => {
      const an = String(a?.name || '');
      const bn = String(b?.name || '');
      const am = an.match(/^muse-(\d+)$/i);
      const bm = bn.match(/^muse-(\d+)$/i);
      if (am && bm) return Number(am[1]) - Number(bm[1]);
      if (am && !bm) return -1;
      if (!am && bm) return 1;
      return an.localeCompare(bn, undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  function populateAccountSelect(accounts, preferred) {
    elSelect.innerHTML = '';
    if (!Array.isArray(accounts) || accounts.length === 0) {
      elSelect.style.display = 'none';
      return;
    }
    const sorted = sortMuseAccounts(accounts);
    for (const acc of sorted) {
      if (!acc || !acc.name) continue;
      const opt = document.createElement('option');
      opt.value = acc.name;
      const disp = formatAccountDisplayName(acc);
      const tags = [];
      if (acc.email && acc.email !== acc.name) tags.push(acc.email);
      if (acc.state) tags.push(acc.state);
      if (acc.hasSession) tags.push('sesja');
      opt.textContent = tags.length ? `${disp} (${tags.join(' · ')})` : disp;
      elSelect.appendChild(opt);
    }
    elSelect.style.display = 'block';
    const pref = (preferred || elAccount.value || '').trim().toLowerCase();
    const matched = sorted.find((a) => a.name === pref);
    if (matched) {
      elSelect.value = matched.name;
      elAccount.value = matched.name;
    } else if (!elAccount.value.trim() && sorted[0]?.name) {
      elSelect.value = sorted[0].name;
      elAccount.value = sorted[0].name;
    }
  }

  function populateRegionSelect(regions, defaultRegion) {
    if (!elOnboardRegion) return;
    const prev = (elOnboardRegion.value || savedOnboardRegion || '').trim();
    elOnboardRegion.innerHTML = '';
    const map = regions && typeof regions === 'object' ? regions : {};
    const defKey = typeof defaultRegion === 'string' ? defaultRegion.trim() : '';
    const defMeta = defKey && map[defKey] ? map[defKey] : null;
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = defMeta
      ? `Domyślne (${defMeta.label || defKey})`
      : (defKey ? `Domyślne (${defKey})` : 'Domyślne (wg AgentLB)');
    elOnboardRegion.appendChild(defOpt);

    const ids = Object.keys(map);
    ids.sort((a, b) => {
      if (a === 'direct') return -1;
      if (b === 'direct') return 1;
      return a.localeCompare(b);
    });
    for (const rid of ids) {
      const r = map[rid] || {};
      const opt = document.createElement('option');
      opt.value = rid;
      const isDirect = r.mode === 'direct' || rid === 'direct';
      const country = r.country || r.requiredCountry || (isDirect ? 'PL' : 'US');
      const ok = isDirect ? (r.ok !== false) : Boolean(r.ok && r.country === (r.requiredCountry || 'US'));
      const statusTag = ok ? `${country} OK` : `${country} niedostępny`;
      opt.textContent = `${r.label || rid} (${statusTag})`;
      elOnboardRegion.appendChild(opt);
    }

    if (prev && ids.includes(prev)) {
      elOnboardRegion.value = prev;
    } else {
      elOnboardRegion.value = '';
    }
  }

  async function refreshAccounts(preferred) {
    const res = await agentLbApi('/accounts', 'GET');
    if (res.ok && Array.isArray(res.data?.accounts)) {
      cachedAccounts = res.data.accounts;
      populateAccountSelect(cachedAccounts, preferred);
      populateRegionSelect(res.data.regions, res.data.defaultRegion);
      updateParsedPreview();
      return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Auto-onboard preview & live job UI
  // -------------------------------------------------------------------------

  function updateParsedPreview() {
    const raw = elCredInput.value || '';
    const parsed = AgentLbOnboardUtils.parseCredentialBlocks(raw);
    parsedPlan = AgentLbOnboardUtils.assignAccountNames(parsed, cachedAccounts);

    elParsedPreview.innerHTML = '';
    if (parsedPlan.length === 0) {
      elParsedPreview.style.display = 'none';
      btnStartOnboard.disabled = true;
      btnStartOnboard.textContent = optAutoLogin.checked ? 'Dodaj i zaloguj (0)' : 'Dodaj rekordy (0)';
      btnFetchOtp.disabled = true;
      return;
    }

    elParsedPreview.style.display = 'block';
    let actionableCount = 0;
    for (const item of parsedPlan) {
      const row = document.createElement('div');
      row.className = 'preview-row';

      const left = document.createElement('div');
      left.style.overflow = 'hidden';
      left.style.textOverflow = 'ellipsis';
      left.style.whiteSpace = 'nowrap';
      const strong = document.createElement('strong');
      strong.textContent = item.accountName;
      const emailSpan = document.createElement('span');
      emailSpan.style.color = '#8b949e';
      emailSpan.textContent = ` · ${item.email}`;
      left.appendChild(strong);
      left.appendChild(emailSpan);

      const badge = document.createElement('span');
      if (item.existsInAgentLb && item.existingHasSession && optSkipActive.checked) {
        badge.className = 'badge';
        badge.textContent = 'pomiń (ma sesję)';
      } else if (item.existsInAgentLb) {
        actionableCount += 1;
        badge.className = 'badge exists';
        badge.textContent = item.existingHasSession ? 'istnieje · odśwież' : 'istnieje · brak sesji';
      } else if (!item.tmailSupported) {
        actionableCount += 1;
        badge.className = 'badge warn';
        badge.textContent = 'nowe · brak OTP';
      } else if (item.mailProvider === 'tuan89') {
        actionableCount += 1;
        badge.className = 'badge new';
        badge.textContent = item.password ? 'nowe · tuan89 OK' : 'nowe · tuan89 (OTP)';
      } else {
        actionableCount += 1;
        badge.className = 'badge new';
        badge.textContent = item.password ? 'nowe · Tmail OK' : 'nowe · brak hasła';
      }

      row.appendChild(left);
      row.appendChild(badge);
      elParsedPreview.appendChild(row);
    }

    btnStartOnboard.disabled = actionableCount === 0;
    btnStartOnboard.textContent = optAutoLogin.checked
      ? `Dodaj i zaloguj (${actionableCount})`
      : `Dodaj rekordy (${actionableCount})`;
    btnFetchOtp.disabled = !parsedPlan.some((it) => it.tmailSupported && (it.password || it.mailProvider === 'tuan89'));
  }

  function renderJobSnapshot(job) {
    if (!job || (!job.active && !job.finishedAt)) {
      elJobPanel.style.display = 'none';
      return;
    }

    elJobPanel.style.display = 'block';
    elJobStepPill.textContent = job.pauseReason || job.currentStep || job.state || '';
    if (job.state === 'paused') {
      elJobStepPill.className = 'pill warn';
    } else if (job.state === 'done') {
      elJobStepPill.className = 'pill ok';
    } else {
      elJobStepPill.className = 'pill';
    }

    if (job.lastOtp && job.lastOtp.code) {
      elJobOtpBox.style.display = 'flex';
      elJobOtpMeta.textContent = `Kod OTP · ${job.lastOtp.email || ''}`;
      elJobOtpCode.textContent = job.lastOtp.code;
    } else {
      elJobOtpBox.style.display = 'none';
    }

    elJobItems.innerHTML = '';
    for (const r of (job.results || [])) {
      const row = document.createElement('div');
      row.className = 'job-row';

      const left = document.createElement('div');
      left.style.overflow = 'hidden';
      left.style.textOverflow = 'ellipsis';
      left.style.whiteSpace = 'nowrap';
      let stIcon = '○ ';
      if (r.status === 'done') stIcon = '✓ ';
      else if (r.status === 'running') stIcon = '▶ ';
      else if (r.status === 'error') stIcon = '✗ ';
      else if (r.status === 'skipped') stIcon = '↷ ';
      left.textContent = `${stIcon}${r.accountName} (${r.email})`;

      const badge = document.createElement('span');
      let badgeCls = 'badge';
      if (r.status === 'done') badgeCls += ' new';
      else if (r.status === 'running') badgeCls += ' exists';
      else if (r.status === 'error') badgeCls += ' err';
      badge.className = badgeCls;
      badge.textContent = r.detail || r.status;

      row.appendChild(left);
      row.appendChild(badge);
      elJobItems.appendChild(row);
    }

    const isActive = Boolean(job.active);
    elJobControls.style.display = isActive ? 'flex' : 'none';
    btnJobResume.style.display = job.state === 'paused' ? 'block' : 'none';
    btnJobForceImport.style.display = isActive ? 'block' : 'none';
    btnStartOnboard.disabled = isActive || parsedPlan.length === 0;

    elJobLog.textContent = (job.logs || []).join('\n');
    elJobLog.scrollTop = elJobLog.scrollHeight;

    if (lastRenderedJobState && lastRenderedJobState !== job.state && !isActive) {
      refreshAccounts();
    }
    lastRenderedJobState = job.state;
  }

  function startJobPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      const res = await sendBg({ type: 'AGENTLB_MUSE_AUTO_ONBOARD_STATUS' });
      if (res && res.ok && res.job) {
        renderJobSnapshot(res.job);
        if (!res.job.active) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }
    }, 1200);
  }

  function buildInstallerCommand() {
    const extId = nativeUpdaterState.extensionId || chrome.runtime.id || '';
    const idArg = extId ? ` -ExtensionId ${extId}` : '';
    return `& "$env:USERPROFILE\\muse-session-exporter\\native-updater\\install-windows.ps1"${idArg}`;
  }

  async function copyInstallerCommand() {
    const cmd = buildInstallerCommand();
    try {
      await navigator.clipboard.writeText(cmd);
      setStatus('Skopiowano 1-razową komendę instalacji auto-aktualizacji. Wklej ją raz w PowerShell.', 'ok');
    } catch (err) {
      setStatus(`Nie udało się skopiować: ${err.message}`, 'err');
    }
  }

  function compareSemver(a, b) {
    const pa = String(a || '').split('-')[0].split('.').map((n) => Number(n) || 0);
    const pb = String(b || '').split('-')[0].split('.').map((n) => Number(n) || 0);
    for (let i = 0; i < 3; i += 1) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
  }

  async function checkExtensionUpdate({ notifyIfCurrent = false } = {}) {
    const updater = await sendBg({ type: 'AGENTLB_MUSE_CHECK_NATIVE_UPDATER' });
    if (updater && updater.ok) {
      nativeUpdaterState = updater;
      if (updater.installed) {
        elUpdaterStatus.textContent = `✓ Native Updater gotowy (v${updater.hostVersion || '1.0'}) → ${updater.targetDir || 'muse-session-exporter'}`;
        elUpdaterStatus.style.color = '#3fb950';
      } else {
        elUpdaterStatus.textContent = `Nie zainstalowano hosta 1-klik (ID: ${updater.extensionId || chrome.runtime.id}). Kliknij „Kopiuj 1x instalator” i uruchom raz w PowerShell.`;
        elUpdaterStatus.style.color = '#d29922';
      }
    }

    const verRes = await agentLbApi('/extension/version', 'GET');
    if (!verRes || !verRes.ok || !verRes.data?.version) {
      if (notifyIfCurrent) setStatus('Nie udało się sprawdzić wersji wtyczki na serwerze AgentLB.', 'err');
      return null;
    }
    latestServerExt = verRes.data;
    const saved = await chrome.storage.local.get(['installedBundleSha256', 'installedBundleVersion']);
    const localVersion = nativeUpdaterState.version || '2.6.2';
    const verCmp = compareSemver(latestServerExt.version, localVersion);
    const shaChanged = Boolean(
      verCmp === 0
      && saved.installedBundleVersion === localVersion
      && saved.installedBundleSha256
      && latestServerExt.sha256
      && saved.installedBundleSha256 !== latestServerExt.sha256,
    );

    if (verCmp > 0 || shaChanged) {
      elUpdateBanner.style.display = 'block';
      elUpdateBannerText.textContent = verCmp > 0
        ? `Dostępna aktualizacja wtyczki: v${localVersion} → v${latestServerExt.version}`
        : `Dostępna nowa kompilacja wtyczki (v${latestServerExt.version}, nowy hash)`;
      btnUpdateNow.textContent = nativeUpdaterState.installed
        ? `Aktualizuj 1-klik (v${latestServerExt.version})`
        : 'Pobierz .zip';
      btnCopyInstallerBanner.style.display = nativeUpdaterState.installed ? 'none' : 'block';
    } else {
      elUpdateBanner.style.display = 'none';
      if (notifyIfCurrent) {
        setStatus(`Wtyczka jest aktualna (v${localVersion}).`, 'ok');
      }
    }
    return latestServerExt;
  }

  function openZipDownload() {
    const base = activeAgentLbTab
      ? `${activeAgentLbTab.origin}/agent-lb/api/muse/extension/bundle.zip`
      : `${(elServer.value.trim() || 'https://agentlb.gotova.pl').replace(/\/+$/, '')}/agent-lb/api/muse/extension/bundle.zip`;
    chrome.tabs.create({ url: base, active: true });
  }

  async function runOneClickSelfUpdate() {
    if (selfUpdateInFlight) return;
    if (!nativeUpdaterState.installed) {
      openZipDownload();
      setStatus('Pobrano .zip. Aby włączyć automatyczną aktualizację 1-klik, uruchom raz instalator z sekcji „Auto-aktualizacja 1-klik”.', 'ok');
      return;
    }
    selfUpdateInFlight = true;
    let reloadingNow = false;
    btnUpdateNow.disabled = true;
    btnCheckUpdate.disabled = true;
    setStatus('Pobieranie i weryfikacja paczki (SHA-256) z AgentLB…', '');
    try {
      const upd = await sendBg({
        type: 'AGENTLB_MUSE_SELF_UPDATE',
        agentLbTabId: activeAgentLbTab ? activeAgentLbTab.id : null,
        serverUrl: elServer.value.trim().replace(/\/+$/, ''),
        apiKey: elKey.value.trim(),
      });
      if (upd && upd.invalidated) {
        reloadingNow = true;
        setStatus('Wtyczka została już przeładowana — zamykam okienko, otwórz ikonę ponownie.', 'ok');
        setTimeout(() => { try { window.close(); } catch { /* ignore */ } }, 600);
        return;
      }
      if (!upd || !upd.ok) {
        setStatus(`Błąd aktualizacji: ${(upd && upd.error) || 'native_update_failed'}`, 'err');
        return;
      }
      reloadingNow = true;
      elUpdateBanner.style.display = 'none';
      setStatus(`Zaktualizowano ${upd.updatedCount} plików do v${upd.version} — przeładowuję wtyczkę…`, 'ok');
      setTimeout(() => { try { window.close(); } catch { /* ignore */ } }, 550);
    } catch (err) {
      if (/context invalidated/i.test(String(err?.message || ''))) {
        reloadingNow = true;
        setStatus('Wtyczka została już przeładowana — zamykam okienko, otwórz ikonę ponownie.', 'ok');
        setTimeout(() => { try { window.close(); } catch { /* ignore */ } }, 600);
        return;
      }
      setStatus(`Błąd aktualizacji: ${err.message}`, 'err');
    } finally {
      if (!reloadingNow) {
        selfUpdateInFlight = false;
        btnUpdateNow.disabled = false;
        btnCheckUpdate.disabled = false;
      }
    }
  }

  async function init() {
    const saved = await chrome.storage.local.get(['serverUrl', 'apiKey', 'accountName', 'onboardRegion']);
    if (saved.serverUrl) elServer.value = saved.serverUrl;
    if (saved.apiKey) elKey.value = saved.apiKey;
    if (saved.accountName) elAccount.value = saved.accountName;
    if (typeof saved.onboardRegion === 'string') savedOnboardRegion = saved.onboardRegion;

    const ping = await sendBg({ type: 'AGENTLB_MUSE_PING' });
    if (ping && ping.ok) {
      elSummary.textContent = ping.museCookieCount
        ? `Wykryto ${ping.cookieCount} cookies (w tym ${ping.museCookieCount} dla muse.ai).`
        : 'Brak cookies z muse.ai w tej przeglądarce — zaloguj się najpierw na muse.ai.';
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

    await checkExtensionUpdate({ notifyIfCurrent: false });

    const st = await sendBg({ type: 'AGENTLB_MUSE_AUTO_ONBOARD_STATUS' });
    if (st && st.ok && st.job && (st.job.active || st.job.finishedAt)) {
      renderJobSnapshot(st.job);
      if (st.job.active) {
        switchTab('onboard');
        startJobPolling();
      }
    }
  }

  tabBtnSessions.addEventListener('click', () => switchTab('sessions'));
  tabBtnOnboard.addEventListener('click', () => switchTab('onboard'));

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

  btnMaxPerms.addEventListener('click', async () => {
    btnMaxPerms.disabled = true;
    setStatus('Ustawianie maksymalnych uprawnień (Przeglądarka + Dysk Google → Zezwól)…', '');
    try {
      const res = await sendBg({
        type: 'AGENTLB_MUSE_APPLY_MAX_PERMISSIONS',
        triggerDriveConnect: false,
      });
      if (!res || !res.ok) {
        setStatus(`Nie udało się ustawić uprawnień: ${(res && res.error) || 'unknown'}`, 'err');
        return;
      }
      if (res.status === 'configured') {
        setStatus(
          `✓ Uprawnienia MAX gotowe (Przeglądarka: +${res.browserChanged || 0}, Dysk Google: +${res.driveChanged || 0}).`,
          'ok',
        );
      } else if (res.status === 'drive_not_connected') {
        setStatus(
          `✓ Przeglądarka (+${res.browserChanged || 0}). Dysk Google nie jest połączony — kliknij „Połącz” w otwartym oknie Łączników, wybierz konto robocze, a potem kliknij ponownie „Ustaw uprawnienia MAX”.`,
          'ok',
        );
      } else {
        setStatus(`Zakończono (${res.status}): Przeglądarka +${res.browserChanged || 0}, Dysk Google +${res.driveChanged || 0}.`, 'ok');
      }
    } finally {
      btnMaxPerms.disabled = false;
    }
  });

  btnPush.addEventListener('click', async () => {
    const accountName = getSelectedAccountName();
    if (!isValidMuseAccountName(accountName)) {
      setStatus('Podaj poprawną nazwę / login konta Muse (np. muse-10 lub jan@gmail.com).', 'err');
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
    const acc = cachedAccounts.find((a) => a && a.name === accountName) || null;
    const needsFreshLogin = Boolean(!acc || !acc.hasSession || acc.state === 'login_required');
    setStatus(needsFreshLogin ? `Otwieranie ${accountName} w oknie prywatnym…` : `Pobieranie sesji ${accountName} z AgentLB…`, '');
    try {
      let cookies = [];
      let baseUrl = 'https://muse.ai/';
      if (!needsFreshLogin) {
        const exp = await agentLbApi(`/accounts/${encodeURIComponent(accountName)}/export-session`, 'POST', {});
        if (!exp.ok || !Array.isArray(exp.data?.cookies)) {
          setStatus(`Błąd (${exp.status || 'net'}): ${exp.data?.error || exp.error || 'brak zapisanej sesji'}`, 'err');
          return;
        }
        cookies = exp.data.cookies;
        baseUrl = exp.data.baseUrl || baseUrl;
      }
      const opened = await sendBg({
        type: 'AGENTLB_MUSE_OPEN_SESSION',
        accountName,
        email: acc?.email || '',
        hasPassword: Boolean(acc?.hasPassword),
        freshLogin: needsFreshLogin || cookies.length === 0,
        cookies,
        baseUrl,
        agentLbTabId: activeAgentLbTab?.id || null,
        serverUrl: activeAgentLbTab ? '' : (elServer.value || '').trim(),
        apiKey: activeAgentLbTab ? '' : (elKey.value || '').trim(),
      });
      if (!opened || !opened.ok) {
        setStatus(`Nie udało się otworzyć sesji: ${(opened && opened.error) || 'unknown'}`, 'err');
        return;
      }
      const detail = opened.freshLogin
        ? (opened.autofillStarted ? 'czyste logowanie + autowypełnianie' : 'czyste logowanie')
        : `${opened.appliedCount || 0} cookies`;
      setStatus(`Otwarto ${accountName} w oknie prywatnym (${detail}).`, 'ok');
    } catch (err) {
      setStatus(`Błąd: ${err.message}`, 'err');
    } finally {
      btnOpen.disabled = false;
    }
  });

  elCredInput.addEventListener('input', updateParsedPreview);
  optAutoLogin.addEventListener('change', updateParsedPreview);
  optSkipActive.addEventListener('change', updateParsedPreview);
  if (elOnboardRegion) {
    elOnboardRegion.addEventListener('change', () => {
      savedOnboardRegion = (elOnboardRegion.value || '').trim();
      chrome.storage.local.set({ onboardRegion: savedOnboardRegion }).catch(() => {});
    });
  }

  btnFetchOtp.addEventListener('click', async () => {
    const first = parsedPlan.find((it) => it.tmailSupported && (it.password || it.mailProvider === 'tuan89'));
    if (!first) {
      setStatus('Wklej dane z obsługiwaną skrzynką (tmailgo.com / tmail.pk / tuan89.site).', 'err');
      return;
    }
    btnFetchOtp.disabled = true;
    setStatus(`Pobieranie najnowszego kodu OTP dla ${first.email}…`, '');
    try {
      const res = await sendBg({
        type: 'AGENTLB_MUSE_TMAIL_LATEST_OTP',
        email: first.email,
        password: first.password,
        accessUrl: first.accessUrl,
      });
      if (!res || !res.ok || !res.otp?.code) {
        setStatus(`Brak kodu: ${(res && res.error) || 'nie znaleziono'}`, 'err');
        return;
      }
      elJobPanel.style.display = 'block';
      elJobOtpBox.style.display = 'flex';
      elJobOtpMeta.textContent = `Ostatni kod · ${first.email}`;
      elJobOtpCode.textContent = res.otp.code;
      try {
        await navigator.clipboard.writeText(res.otp.code);
        setStatus(`Skopiowano kod ${res.otp.code} (${res.otp.subject || first.email}).`, 'ok');
      } catch {
        setStatus(`Pobrano kod ${res.otp.code} (${res.otp.subject || first.email}).`, 'ok');
      }
    } finally {
      btnFetchOtp.disabled = false;
    }
  });

  btnCopyOtp.addEventListener('click', async () => {
    const code = (elJobOtpCode.textContent || '').trim();
    if (!/^\d{6}$/.test(code)) return;
    try {
      await navigator.clipboard.writeText(code);
      setStatus(`Skopiowano kod ${code} do schowka.`, 'ok');
    } catch (err) {
      setStatus(`Błąd kopiowania: ${err.message}`, 'err');
    }
  });

  btnStartOnboard.addEventListener('click', async () => {
    activeAgentLbTab = await findOpenAgentLbTab();
    await refreshAccounts();
    updateParsedPreview();

    if (!activeAgentLbTab && (!elServer.value.trim() || !elKey.value.trim())) {
      setStatus('Otwórz zalogowany panel https://agentlb.gotova.pl w karcie obok LUB podaj adres i klucz admina.', 'err');
      elManualCfg.open = true;
      return;
    }
    if (parsedPlan.length === 0) {
      setStatus('Nie rozpoznano żadnego poprawnego bloku Email / Password.', 'err');
      return;
    }

    const res = await sendBg({
      type: 'AGENTLB_MUSE_AUTO_ONBOARD_START',
      items: parsedPlan,
      agentLbTabId: activeAgentLbTab?.id || null,
      serverUrl: elServer.value.trim(),
      apiKey: elKey.value.trim(),
      options: {
        autoLogin: Boolean(optAutoLogin.checked),
        skipExistingWithSession: Boolean(optSkipActive.checked),
        autoApproveDriveTools: Boolean(optAutoApproveGd.checked),
        configureMaxPermissions: Boolean(optMaxPermissions && optMaxPermissions.checked),
        verifyOnImport: Boolean(elVerify.checked),
        vpnRegion: (elOnboardRegion && elOnboardRegion.value) ? elOnboardRegion.value.trim() : '',
      },
    });
    if (!res || !res.ok) {
      setStatus(`Nie udało się uruchomić: ${(res && res.error) || 'unknown'}`, 'err');
      return;
    }
    setStatus('Uruchomiono automatyczne dodawanie w tle — możesz kliknąć kartę muse.ai, zadanie nie przerwie się.', 'ok');
    renderJobSnapshot(res.job);
    startJobPolling();
  });

  btnJobResume.addEventListener('click', async () => {
    const res = await sendBg({ type: 'AGENTLB_MUSE_AUTO_ONBOARD_CONTROL', action: 'resume' });
    if (res?.job) renderJobSnapshot(res.job);
  });

  btnJobForceImport.addEventListener('click', async () => {
    const res = await sendBg({ type: 'AGENTLB_MUSE_AUTO_ONBOARD_CONTROL', action: 'force_import' });
    if (res?.job) renderJobSnapshot(res.job);
  });

  btnJobSkip.addEventListener('click', async () => {
    const res = await sendBg({ type: 'AGENTLB_MUSE_AUTO_ONBOARD_CONTROL', action: 'skip' });
    if (res?.job) renderJobSnapshot(res.job);
  });

  btnJobCancel.addEventListener('click', async () => {
    const res = await sendBg({ type: 'AGENTLB_MUSE_AUTO_ONBOARD_CONTROL', action: 'cancel' });
    if (res?.job) renderJobSnapshot(res.job);
  });

  btnUpdateNow.addEventListener('click', runOneClickSelfUpdate);
  btnCopyInstallerBanner.addEventListener('click', copyInstallerCommand);
  btnCopyInstaller.addEventListener('click', copyInstallerCommand);
  btnDownloadZip.addEventListener('click', openZipDownload);
  btnReloadExt.addEventListener('click', async () => {
    setStatus('Przeładowywanie wtyczki…', '');
    await sendBg({ type: 'AGENTLB_MUSE_RELOAD' });
    setTimeout(() => { try { window.close(); } catch { /* ignore */ } }, 250);
  });
  btnCheckUpdate.addEventListener('click', async () => {
    setStatus('Sprawdzanie aktualizacji na serwerze AgentLB…', '');
    const latest = await checkExtensionUpdate({ notifyIfCurrent: true });
    if (latest && nativeUpdaterState.installed && elUpdateBanner.style.display === 'block') {
      await runOneClickSelfUpdate();
    }
  });

  async function refreshAutoRenewStatus() {
    if (!elAutoRenewStatus) return;
    const res = await sendBg({ type: 'AGENTLB_MUSE_AUTO_RENEW_STATUS' });
    if (!res || !res.ok) return;
    if (optAutoRenew && res.config) optAutoRenew.checked = res.config.enabled !== false;
    if (elAutoRenewInterval && res.config && document.activeElement !== elAutoRenewInterval) {
      elAutoRenewInterval.value = String(res.config.intervalMin || 60);
    }
    if (res.running) {
      if (btnRenewExpired) btnRenewExpired.disabled = true;
      if (btnRenewCancel) btnRenewCancel.style.display = 'inline-block';
      elAutoRenewStatus.textContent = `⏳ Odnawianie ${res.done + 1}/${res.total}: ${res.currentAccount || '…'} (OK: ${res.renewed})`;
      if (!renewPollTimer) {
        renewPollTimer = setInterval(refreshAutoRenewStatus, 2500);
      }
    } else {
      if (btnRenewExpired) btnRenewExpired.disabled = false;
      if (btnRenewCancel) btnRenewCancel.style.display = 'none';
      if (renewPollTimer) {
        clearInterval(renewPollTimer);
        renewPollTimer = null;
      }
      if (res.config?.lastSummary) {
        const at = res.config.lastRunAt
          ? new Date(res.config.lastRunAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : '';
        elAutoRenewStatus.textContent = (at ? `[${at}] ` : '') + res.config.lastSummary;
      } else {
        elAutoRenewStatus.textContent = res.config?.enabled !== false
          ? `Aktywne co ${res.config?.intervalMin || 60} min (odświeża wygasłe i < ${res.config?.leadHours || 6}h)`
          : 'Auto-odnawianie wyłączone.';
      }
    }
  }

  async function saveAutoRenewConfig() {
    const enabled = optAutoRenew ? Boolean(optAutoRenew.checked) : true;
    const intervalMin = elAutoRenewInterval ? Number(elAutoRenewInterval.value) || 60 : 60;
    await sendBg({ type: 'AGENTLB_MUSE_AUTO_RENEW_CONFIG', enabled, intervalMin });
    await refreshAutoRenewStatus();
  }

  if (optAutoRenew) optAutoRenew.addEventListener('change', saveAutoRenewConfig);
  if (elAutoRenewInterval) elAutoRenewInterval.addEventListener('change', saveAutoRenewConfig);
  if (btnRenewExpired) {
    btnRenewExpired.addEventListener('click', async () => {
      btnRenewExpired.disabled = true;
      setStatus('Uruchamianie odnawiania wygasłych kont Muse…', '');
      const res = await sendBg({
        type: 'AGENTLB_MUSE_RENEW_EXPIRED',
        agentLbTabId: activeAgentLbTab?.id || null,
        serverUrl: activeAgentLbTab ? '' : (elServer.value || '').trim(),
        apiKey: activeAgentLbTab ? '' : (elKey.value || '').trim(),
      });
      if (!res || !res.ok) {
        btnRenewExpired.disabled = false;
        setStatus(`Nie udało się uruchomić odnawiania: ${(res && res.error) || 'unknown'}`, 'err');
      } else if (res.started) {
        setStatus(`Uruchomiono odnawianie ${res.total || 0} kont w oknie prywatnym.`, 'ok');
      } else {
        btnRenewExpired.disabled = false;
        setStatus('Wszystkie konta Tmail są aktualne.', 'ok');
      }
      await refreshAutoRenewStatus();
    });
  }
  if (btnRenewCancel) {
    btnRenewCancel.addEventListener('click', async () => {
      await sendBg({ type: 'AGENTLB_MUSE_RENEW_CANCEL' });
      await refreshAutoRenewStatus();
    });
  }

  init().then(() => refreshAutoRenewStatus()).catch(() => {});
})();
