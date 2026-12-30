/* global apiCall:readonly, copyToClipboard:readonly, dashboardAuthed:readonly, el:readonly, emitDashboardHook:readonly, loadTestModels:readonly, note:readonly, registerDashboardHook:readonly, t:readonly */
/* exported loadMuseFleet */
var museFleetModule = (function () {
  var activeGuided = null;
  var activeOauth = null;
  var oauthPollTimer = null;
  var startingAccount = null;
  var checkingAccounts = {};
  var checkingDriveAccounts = Object.create(null);
  var checkingAll = false;
  var renewingExpired = false;
  var expandedMoreAccounts = Object.create(null);
  var loginRequestSeq = 0;
  var guidedStatusText = null;
  var guidedStatusIsError = false;
  var lastMuseData = null;
  var museFleetGeneration = 0;
  var museFleetRequestPending = false;
  var museFleetRefreshQueued = false;
  var recoveryRefreshTimer = null;
  var extBridgeVersion = (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.agentlbMuseExt) || null;
  var serverExtMeta = null;
  var serverExtChecked = false;
  var extReqSeq = 0;
  var extPending = Object.create(null);

  function stampMuseFocusId(node, id) {
    if (node && typeof node.setAttribute === 'function' && id) {
      node.setAttribute('data-focus-id', id);
    }
    return node;
  }

  function compareSemver(a, b) {
    var pa = String(a || '').split('-')[0].split('.').map(function (n) { return Number(n) || 0; });
    var pb = String(b || '').split('-')[0].split('.').map(function (n) { return Number(n) || 0; });
    for (var i = 0; i < 3; i += 1) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
  }

  function hasFreshCookielessVmCheck(acc) {
    if (!acc || acc.vmAuthExpiresAt || acc.state === 'login_required') return false;
    var candidates = [
      acc.connectorsCheckedAt,
      acc.lastUsageCheck && (acc.lastUsageCheck.result === 'read' || acc.lastUsageCheck.result === 'no_reading')
        ? acc.lastUsageCheck.at
        : null,
      !acc.lastError ? acc.lastReplyAt : null,
      (!acc.lastError && (acc.state === 'healthy' || acc.state === 'awaiting_approval'))
        ? acc.lastActivityAt
        : null,
    ];
    var ms = NaN;
    for (var i = 0; i < candidates.length; i += 1) {
      if (!candidates[i]) continue;
      var t = Date.parse(candidates[i]);
      if (isFinite(t) && (!isFinite(ms) || t > ms)) ms = t;
    }
    if (!isFinite(ms)) return false;
    var sessMs = acc.sessionUpdatedAt ? Date.parse(acc.sessionUpdatedAt) : 0;
    if (isFinite(sessMs) && ms < sessMs - 5000) return false;
    return (Date.now() - ms) < 42 * 3600000;
  }

  function countMuseRenewCandidates(data) {
    if (!data || !Array.isArray(data.accounts)) return 0;
    var n = 0;
    for (var i = 0; i < data.accounts.length; i += 1) {
      var a = data.accounts[i];
      if (!a || !a.enabled || a.transport === 'http-api') continue;
      if (a.state === 'vpn_unavailable' || (a.egress && a.egress.ok === false)) continue;
      var em = String(a.email || '').trim().toLowerCase();
      var isTuan89 = /@(?:tuan89\.site|shoptoolgiare\.com)$/.test(em);
      var isTmail = /@(?:wapium\.com|tmailgo\.com|tmail\.pk)$/.test(em);
      if (!isTuan89 && !isTmail) continue;
      if (!isTuan89 && !a.hasPassword) continue;
      var vmDue = Boolean(a.vmAuthExpiringSoon && !hasFreshCookielessVmCheck(a));
      if (a.state === 'login_required' || !a.hasSession || vmDue) {
        n += 1;
      }
    }
    return n;
  }

  function refreshExtRenewButton() {
    var btn = byId('btnMuseExtRenewExpired');
    if (!btn) return;
    var dueCount = countMuseRenewCandidates(lastMuseData);
    var bridgeRenewBusy = Boolean(
      lastMuseData
      && (lastMuseData.bridgeBusyOp === 'renew-expired'
        || lastMuseData.bridgeBusyOp === 'renew'
        || lastMuseData.bridgeBusyOp === 'auto-renew'),
    );
    var supported = Boolean(
      !(lastMuseData && lastMuseData.viewerMode)
      && (dueCount > 0 || renewingExpired || bridgeRenewBusy),
    );
    if (!supported) {
      btn.classList.add('is-hidden');
      return;
    }
    btn.classList.remove('is-hidden');
    btn.disabled = renewingExpired || isManualMuseCheckRunning(lastMuseData);
    var lbl = btn.querySelector('.btn-label');
    if (lbl) {
      lbl.textContent = (renewingExpired || bridgeRenewBusy)
        ? t('museExtRenewingBtn')
        : (t('museExtRenewExpiredBtn') + ' (' + dueCount + ')');
    }
  }

  function refreshExtUpdateButton() {
    var btn = byId('btnMuseExtUpdate');
    if (!btn) return;
    var hasUpdate = Boolean(
      extBridgeVersion
      && serverExtMeta
      && serverExtMeta.version
      && compareSemver(serverExtMeta.version, extBridgeVersion) > 0
      && !(lastMuseData && lastMuseData.viewerMode),
    );
    if (!hasUpdate) {
      btn.classList.add('is-hidden');
      refreshExtRenewButton();
      return;
    }
    btn.classList.remove('is-hidden');
    var lbl = btn.querySelector('.btn-label');
    if (lbl) lbl.textContent = t('museExtUpdateBtn') + ' (v' + serverExtMeta.version + ')';
    refreshExtRenewButton();
  }

  function checkServerExtVersion() {
    if (serverExtChecked) {
      refreshExtUpdateButton();
      return;
    }
    apiCall('/agent-lb/api/muse/extension/version', 'GET').then(function (r) {
      if (r && r.ok && r.version) {
        serverExtChecked = true;
        serverExtMeta = r;
        refreshExtUpdateButton();
      }
    }).catch(function () {});
  }

  function callMuseExtension(action, extra) {
    return new Promise(function (resolve) {
      var targetOrigin = (window.location && window.location.origin && window.location.origin !== 'null')
        ? window.location.origin
        : null;
      if (!extBridgeVersion || !targetOrigin || typeof window.postMessage !== 'function') {
        resolve({ ok: false, error: !targetOrigin ? 'invalid_origin' : 'AgentLB Muse browser extension not detected' });
        return;
      }
      var reqId = 'muse_ext_' + (++extReqSeq) + '_' + Date.now();
      var timer = setTimeout(function () {
        if (extPending[reqId]) {
          delete extPending[reqId];
          resolve({ ok: false, error: 'Extension bridge timed out' });
        }
      }, 15000);
      extPending[reqId] = { resolve: resolve, timer: timer };
      var payload = Object.assign({ channel: 'agentlb-muse-ext-req', reqId: reqId, action: action }, extra || {});
      window.postMessage(payload, targetOrigin);
    });
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('message', function (ev) {
      if (!ev || ev.source !== window) return;
      if (!window.location || !window.location.origin || window.location.origin === 'null' || ev.origin !== window.location.origin) return;
      var data = ev.data;
      if (!data || typeof data !== 'object' || data.channel !== 'agentlb-muse-ext-res') return;
      if (data.event === 'session_auto_saved') {
        var autoAcc = typeof data.accountName === 'string' && data.accountName ? data.accountName : 'Muse';
        if (data.ok) {
          var autoCnt = typeof data.cookieCount === 'number' && data.cookieCount > 0 ? String(data.cookieCount) : '?';
          var extraParts = [];
          if (typeof data.weeklyUsedPct === 'number') extraParts.push(data.weeklyUsedPct + '%');
          if (data.state === 'healthy') extraParts.push('OK');
          var autoMsg = t('museExtAutoSavedMsg').replace('{name}', autoAcc).replace('{count}', autoCnt)
            + (extraParts.length ? (' · ' + extraParts.join(' · ')) : '');
          notifyMuse(autoMsg);
          loadMuseFleet();
        } else {
          notifyMuse(
            t('museExtAutoSaveErr').replace('{name}', autoAcc).replace('{err}', data.error || 'save_failed'),
            true,
          );
        }
        return;
      }
      if (data.event === 'renew_batch_done') {
        renewingExpired = false;
        refreshExtRenewButton();
        if (data.ok) {
          var rTotal = typeof data.total === 'number' ? data.total : 0;
          var rOk = typeof data.renewed === 'number' ? data.renewed : 0;
          notifyMuse(
            rTotal === 0
              ? t('museExtRenewNoneMsg')
              : t('museExtRenewDoneMsg').replace('{ok}', String(rOk)).replace('{total}', String(rTotal)),
          );
        } else if (data.error) {
          notifyMuse(data.error, true);
        }
        loadMuseFleet();
        return;
      }
      var entry = data.reqId ? extPending[data.reqId] : null;
      if (!entry) return;
      delete extPending[data.reqId];
      clearTimeout(entry.timer);
      entry.resolve(data.result || { ok: false, error: 'empty_extension_response' });
    });
    window.addEventListener('agentlb-muse-ext-ready', function (ev) {
      var ver = (ev && ev.detail && ev.detail.version)
        || (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.agentlbMuseExt)
        || '2.0.0';
      if (ver !== extBridgeVersion) {
        extBridgeVersion = ver;
        refreshExtUpdateButton();
        if (lastMuseData) renderMusePayload(lastMuseData);
      }
    });
  }

  function notifyMuse(msg, isError) {
    if (typeof note === 'function') note(isError ? 'error' : 'ok', msg);
  }

  function safeMetaAuthUrl(raw) {
    try {
      var parsed = new URL(String(raw || ''));
      var host = parsed.hostname.toLowerCase();
      if (parsed.protocol === 'https:' && (host === 'auth.meta.com' || host.endsWith('.meta.com'))) {
        return parsed.href;
      }
    } catch { /* ignore */ }
    return null;
  }

  function copyMuseText(text, label) {
    if (!text) return;
    if (typeof copyToClipboard === 'function') {
      copyToClipboard(text, label);
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        notifyMuse((label || 'Text') + ' copied');
      }).catch(function () {});
    }
  }

  function cancelActiveOauth() {
    var cur = activeOauth;
    stopOauthPolling();
    activeOauth = null;
    guidedStatusText = null;
    guidedStatusIsError = false;
    renderLoginBanner();
    if (lastMuseData) renderMusePayload(lastMuseData);
    if (cur) {
      apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(cur.account) + '/oauth/cancel', 'POST', {
        flowId: cur.flowId,
      }).catch(function () {});
    }
  }

  function stopOauthPolling() {
    if (oauthPollTimer) {
      clearTimeout(oauthPollTimer);
      oauthPollTimer = null;
    }
  }

  function scheduleOauthPoll(flow) {
    stopOauthPolling();
    if (!flow || !activeOauth || activeOauth.flowId !== flow.flowId) return;
    var delayMs = Math.max(1500, Math.min(30000, (Number(flow.intervalSec) || 5) * 1000));
    oauthPollTimer = setTimeout(function () {
      if (!activeOauth || activeOauth.flowId !== flow.flowId) return;
      apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(flow.account) + '/oauth/poll', 'POST', {
        flowId: flow.flowId,
      }).then(function (r) {
        if (!activeOauth || activeOauth.flowId !== flow.flowId) return;
        if (r && r.status === 'authorized' && r.ok) {
          stopOauthPolling();
          var accName = flow.account;
          activeOauth = null;
          guidedStatusText = null;
          guidedStatusIsError = false;
          renderLoginBanner();
          loadMuseFleet();
          if (typeof loadTestModels === 'function') loadTestModels(true);
          var modelsSuffix = r.models && r.models.length ? (' (' + t('museModelsCount').replace('{n}', String(r.models.length)) + ')') : '';
          notifyMuse(t('museOauthConnected').replace('{name}', accName) + modelsSuffix);
          return;
        }
        if (r && r.status === 'pending') {
          if (r.intervalSec) flow.intervalSec = r.intervalSec;
          scheduleOauthPoll(flow);
          return;
        }
        stopOauthPolling();
        var accErr = flow.account;
        activeOauth = null;
        if (r && r.status === 'denied') {
          guidedStatusText = t('museOauthDenied').replace('{name}', accErr);
        } else if (r && r.status === 'expired') {
          guidedStatusText = t('museOauthExpired');
        } else {
          guidedStatusText = 'OAuth error (' + accErr + '): ' + ((r && r.error) || 'failed');
        }
        guidedStatusIsError = true;
        renderLoginBanner();
        if (lastMuseData) renderMusePayload(lastMuseData);
        notifyMuse(guidedStatusText, true);
      }).catch(function () {
        if (!activeOauth || activeOauth.flowId !== flow.flowId) return;
        flow.intervalSec = Math.min(15, (Number(flow.intervalSec) || 5) + 2);
        scheduleOauthPoll(flow);
      });
    }, delayMs);
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function clearEl(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function renderLoginBanner() {
    var banner = byId('museLoginBanner');
    if (!banner) return;
    clearEl(banner);
    if (!activeGuided && !activeOauth && !guidedStatusText) {
      banner.classList.add('is-hidden');
      return;
    }
    banner.classList.remove('is-hidden');
    if (activeOauth) {
      var oInfo = el('span', '', activeOauth.account + ' · Muse Code OAuth · ' + t('museOauthCodeLabel') + ': ');
      banner.appendChild(oInfo);
      banner.appendChild(el('strong', 'badge badge-ok', activeOauth.userCode || ''));
      if (activeOauth.userCode) {
        var btnCopyCode = el('button', 'btn btn-xs', t('museOauthCopyCode'));
        btnCopyCode.type = 'button';
        btnCopyCode.addEventListener('click', function () {
          copyMuseText(activeOauth.userCode, t('museOauthCodeLabel'));
        });
        banner.appendChild(btnCopyCode);
      }
      var safeOauthHref = safeMetaAuthUrl(activeOauth.verificationUriComplete || activeOauth.verificationUri);
      if (safeOauthHref) {
        var oLink = document.createElement('a');
        oLink.href = safeOauthHref;
        oLink.target = '_blank';
        oLink.rel = 'noopener noreferrer';
        oLink.className = 'btn btn-xs btn-accent';
        oLink.textContent = t('museOauthOpenLink');
        banner.appendChild(oLink);

        var btnCopyLink = el('button', 'btn btn-xs', t('museOauthCopyLink'));
        btnCopyLink.type = 'button';
        btnCopyLink.addEventListener('click', function () {
          copyMuseText(safeOauthHref, 'auth.meta.com');
        });
        banner.appendChild(btnCopyLink);
      }
      banner.appendChild(el('span', 'col-hint', t('museOauthWaiting')));
      var btnOauthCancel = el('button', 'btn btn-xs', t('museOauthCancelBtn'));
      btnOauthCancel.type = 'button';
      btnOauthCancel.addEventListener('click', cancelActiveOauth);
      banner.appendChild(btnOauthCancel);
      return;
    }
    if (!activeGuided && guidedStatusText) {
      var msg = el('span', guidedStatusIsError ? 'badge badge-bad' : 'col-hint', guidedStatusText);
      banner.appendChild(msg);
      return;
    }
    var info = el('span', '', activeGuided.account + ' (' + activeGuided.regionId + ' · ' + (activeGuided.egressCountry || 'US') + '): ');
    banner.appendChild(info);
    var safeHref = null;
    try {
      var u = new URL(String(activeGuided.novncUrl || ''));
      if (u.protocol === 'http:' || u.protocol === 'https:') safeHref = u.href;
    } catch { /* ignore */ }
    if (safeHref) {
      var link = document.createElement('a');
      link.href = safeHref;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.className = 'btn btn-xs btn-accent';
      link.textContent = 'noVNC (' + activeGuided.regionId + ')';
      banner.appendChild(link);
    }

    var btnDone = el('button', 'btn btn-xs btn-ok', t('museLoginComplete'));
    btnDone.type = 'button';
    btnDone.addEventListener('click', function () {
      var cur = activeGuided;
      if (!cur) return;
      btnDone.disabled = true;
      apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(cur.account) + '/login-session/complete', 'POST', {
        sessionId: cur.sessionId,
      }).then(function (r) {
        if (r && r.ok) {
          activeGuided = null;
          guidedStatusText = null;
          renderLoginBanner();
          loadMuseFleet();
          notifyMuse('Muse session saved');
        } else {
          btnDone.disabled = false;
          notifyMuse((r && r.error) || 'Failed to save Muse session', true);
        }
      });
    });
    banner.appendChild(btnDone);

    var btnCancel = el('button', 'btn btn-xs', t('museLoginCancel'));
    btnCancel.type = 'button';
    btnCancel.addEventListener('click', function () {
      var cur = activeGuided;
      if (!cur) return;
      activeGuided = null;
      guidedStatusText = null;
      renderLoginBanner();
      if (lastMuseData) renderMusePayload(lastMuseData);
      apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(cur.account) + '/login-session/cancel', 'POST', {
        sessionId: cur.sessionId,
      }).catch(function () {});
    });
    banner.appendChild(btnCancel);
  }

  function formatMuseDisplayName(acc) {
    if (!acc) return 'muse';
    var name = String(acc.name || '').trim();
    var label = String(acc.label || '').trim();
    if (label && label !== name) return label;
    var m = name.match(/^muse-(\d+)$/i);
    if (m) return '#' + m[1];
    return name || label || 'muse';
  }

  function sortMuseAccounts(list) {
    return list.slice().sort(function (a, b) {
      var an = String((a && a.name) || '');
      var bn = String((b && b.name) || '');
      var am = an.match(/^muse-(\d+)$/i);
      var bm = bn.match(/^muse-(\d+)$/i);
      if (am && bm) return Number(am[1]) - Number(bm[1]);
      if (am && !bm) return -1;
      if (!am && bm) return 1;
      return an.localeCompare(bn, undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  function isManualMuseCheckRunning(data) {
    return Boolean(
      checkingAll
      || Object.keys(checkingAccounts).length > 0
      || Object.keys(checkingDriveAccounts).length > 0
      || (data && data.bridgeBusy && (!data.bridgeBusySource || data.bridgeBusySource === 'manual'))
    );
  }

  function isAutoMuseCheckRunning(data) {
    return Boolean(
      !isManualMuseCheckRunning(data)
      && data
      && data.bridgeBusy
      && (data.bridgeBusySource === 'client-key' || data.bridgeBusySource === 'periodic')
    );
  }

  function formatBusyPillText(data) {
    var op = (data && data.bridgeBusyOp) || null;
    var acct = (data && data.bridgeBusyAccount) || null;
    if (!op) {
      if (checkingAll) op = 'check-all';
      else if (Object.keys(checkingDriveAccounts).length > 0) {
        op = 'check-drive';
        acct = Object.keys(checkingDriveAccounts)[0];
      } else if (Object.keys(checkingAccounts).length > 0) {
        op = 'check';
        acct = Object.keys(checkingAccounts)[0];
      }
    }
    var isRenewOp = op === 'auto-renew' || op === 'renew' || op === 'renew-expired';
    var opLabel = isRenewOp
      ? String(t('museExtRenewingBtn') || 'Odnawianie').replace(/\.+$/, '')
      : (op === 'check-drive'
        ? t('museBusyOpDrive')
        : (op === 'check-all'
          ? t('museBusyOpAll')
          : (op === 'periodic-check' ? t('museBusyOpBg') : t('museBusyOpCheck'))));
    var target = acct ? (': ' + formatMuseDisplayName({ name: acct })) : '';
    var extras = [];
    if (data && data.bridgeBusySource === 'client-key') extras.push('akta-trans');
    if (data && data.bridgeManualQueued) extras.push(t('museBusyManualQueued'));
    return '⏳ ' + opLabel + target + (extras.length ? (' (' + extras.join(' · ') + ')') : '');
  }

  function renderMusePayload(data) {
    lastMuseData = data;
    var sec = byId('museFleetSection');
    var listEl = byId('listMuse');
    var pillsEl = byId('museVpnPills');
    var countEl = byId('countMuse');
    if (!sec || !listEl || !pillsEl) return;

    var manualBusyNow = isManualMuseCheckRunning(data);
    var autoBusyNow = isAutoMuseCheckRunning(data);
    var anyBusyNow = manualBusyNow || autoBusyNow;
    var btnCheckAllTop = byId('btnMuseCheckAll');
    if (btnCheckAllTop) {
      btnCheckAllTop.disabled = manualBusyNow;
      btnCheckAllTop.title = manualBusyNow
        ? t('museBridgeBusyHint')
        : (autoBusyNow ? t('museBridgeAutoPriorityHint') : '');
      var topLbl = btnCheckAllTop.querySelector('.btn-label');
      if (topLbl) {
        var fleetCheckingNow = checkingAll || Boolean(data && data.bridgeBusyOp === 'check-all');
        topLbl.textContent = fleetCheckingNow ? t('museCheckingBtn') : t('museCheckAllBtn');
      }
    }

    var accounts = sortMuseAccounts((data && Array.isArray(data.accounts)) ? data.accounts : []);
    var enabled = Boolean(data && data.enabled);
    if (!enabled && accounts.length === 0) {
      sec.classList.add('is-hidden');
      if (typeof emitDashboardHook === 'function') emitDashboardHook('museUpdated', data);
      return;
    }
    sec.classList.remove('is-hidden');
    if (countEl) countEl.textContent = String(accounts.length);
    refreshExtRenewButton();

    clearEl(pillsEl);
    var regions = (data && data.regions && typeof data.regions === 'object') ? data.regions : {};
    var regionIds = Object.keys(regions);
    regionIds.forEach(function (rid) {
      var r = regions[rid] || {};
      var isDirect = r.mode === 'direct' || rid === 'direct';
      var expectedCountry = r.requiredCountry || 'US';
      var ok = isDirect ? (r.ok !== false) : Boolean(r.ok && r.country === expectedCountry);
      var statusTxt = isDirect
        ? (t('museDirectOk') + (r.country ? ' (' + r.country + ')' : ''))
        : (ok
          ? (expectedCountry === 'US' ? t('museVpnOk') : String(t('museVpnOk')).replace(/\bUS\b/, expectedCountry))
          : (expectedCountry === 'US' ? t('museVpnDown') : String(t('museVpnDown')).replace(/\bUS\b/, expectedCountry)));
      var pill = el('span', 'badge ' + (ok ? 'badge-ok' : 'badge-bad'), (r.label || rid) + ': ' + statusTxt);
      pillsEl.appendChild(pill);
    });
    if (anyBusyNow) {
      var busyPill = el('span', 'badge badge-warn', formatBusyPillText(data));
      busyPill.id = 'museBridgeBusyPill';
      pillsEl.appendChild(busyPill);
    }

    var fg = (typeof window !== 'undefined' && window.__agentLbFocusGuard) ? window.__agentLbFocusGuard : null;
    var museUiSnap = fg && typeof fg.capture === 'function' ? fg.capture(listEl) : null;
    clearEl(listEl);
    if (accounts.length === 0) {
      listEl.appendChild(el('div', 'col-hint', t('museNoAccounts')));
      if (fg && typeof fg.restore === 'function') fg.restore(listEl, museUiSnap);
      if (typeof window !== 'undefined' && typeof window.__agentLbApplyAccountsFilters === 'function') window.__agentLbApplyAccountsFilters();
      if (typeof emitDashboardHook === 'function') emitDashboardHook('museUpdated', data);
      return;
    }

    function stateLabel(st) {
      if (st === 'healthy') return t('museStateHealthy');
      if (st === 'login_required') return t('museStateLoginRequired');
      if (st === 'token_limited') return t('museStateTokenLimited');
      if (st === 'awaiting_approval') return t('museStateAwaitingApproval');
      if (st === 'vpn_unavailable') return t('museStateVpnDown');
      if (st === 'disabled') return t('museStateDisabled');
      return st || 'unknown';
    }

    function fmtTime(iso) {
      if (!iso) return '';
      try {
        var d = new Date(iso);
        if (isNaN(d.getTime())) return '';
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      } catch (_e) {
        return '';
      }
    }

    function fmtFutureOrDate(iso) {
      if (!iso) return '';
      try {
        var d = new Date(iso);
        if (isNaN(d.getTime())) return '';
        var sameDay = d.toDateString() === new Date().toDateString();
        return sameDay
          ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : (d.toLocaleDateString([], { day: '2-digit', month: '2-digit' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      } catch (_e) {
        return '';
      }
    }

    function fmtReplyTimestamp(iso) {
      if (!iso) return '';
      try {
        var d = new Date(iso);
        if (isNaN(d.getTime())) return '';
        var diffMs = Math.max(0, Date.now() - d.getTime());
        var diffMin = Math.floor(diffMs / 60000);
        var rel;
        if (diffMin < 1) rel = t('museJustNow');
        else if (diffMin < 60) rel = t('museMinAgo').replace('{n}', String(diffMin));
        else if (diffMin < 1440) rel = t('museHrAgo').replace('{n}', String(Math.floor(diffMin / 60)));
        else rel = t('museDayAgo').replace('{n}', String(Math.floor(diffMin / 1440)));
        var sameDay = d.toDateString() === new Date().toDateString();
        var clock = sameDay
          ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : (d.toLocaleDateString([], { day: '2-digit', month: '2-digit' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        return clock + ' (' + rel + ')';
      } catch (_e) {
        return '';
      }
    }

    accounts.forEach(function (acc) {
      var cardCls = 'muse-card ' + (
        acc.state === 'disabled' ? 'is-disabled'
          : (acc.state === 'healthy' ? 'is-logged-in'
            : ((acc.state === 'token_limited' || acc.state === 'awaiting_approval') ? 'is-limited' : 'is-login-required'))
      );
      var card = el('div', cardCls);
      var head = el('div', 'row-wrap');
      var displayName = formatMuseDisplayName(acc);
      var isMuseAuth = acc.state === 'login_required' || acc.state === 'vpn_unavailable' || acc.state === 'awaiting_approval';
      var isMuseLimit = acc.state !== 'disabled' && (
        acc.state === 'token_limited'
        || Boolean(acc.usage && typeof acc.usage.weeklyUsedPct === 'number' && acc.usage.weeklyUsedPct >= 100)
      );
      var isMuseNoGd = acc.googleDriveConnected === false;
      var isMuseHealthy = acc.state === 'healthy' && !isMuseNoGd;
      var museFlags = [];
      if (acc.state === 'disabled') {
        museFlags.push('disabled');
      } else {
        if (isMuseAuth) museFlags.push('expired');
        if (isMuseLimit) museFlags.push('limit');
        if (isMuseNoGd) museFlags.push('no_gd');
        if (isMuseHealthy) museFlags.push('healthy');
      }
      var museFilterText = [
        acc.name,
        acc.email,
        displayName,
        acc.vpnRegion || 'direct',
        acc.egress && acc.egress.country,
        acc.egress && acc.egress.region,
        acc.egress && acc.egress.ip,
        acc.googleDriveEmail,
        acc.exchangeDir,
        'muse',
      ].filter(Boolean).join(' ').toLowerCase().replace(/\s+/g, ' ').trim();
      if (typeof card.setAttribute === 'function') {
        card.setAttribute('data-filter-text', museFilterText);
        card.setAttribute('data-filter-flags', museFlags.join(' '));
      } else if (card.dataset) {
        card.dataset.filterText = museFilterText;
        card.dataset.filterFlags = museFlags.join(' ');
      }
      var titleEl = el('strong', '', displayName);
      if (acc.name && displayName !== acc.name) titleEl.title = acc.name;
      head.appendChild(titleEl);
      var stateCls = acc.state === 'disabled'
        ? ''
        : (acc.state === 'healthy'
          ? 'badge-ok'
          : ((acc.state === 'token_limited' || acc.state === 'awaiting_approval') ? 'badge-warn' : 'badge-bad'));
      head.appendChild(el('span', 'badge ' + stateCls, stateLabel(acc.state)));
      head.appendChild(el('span', 'badge', acc.vpnRegion || 'direct'));
      if (acc.museCodeConnected) {
        var oauthBadge = el('span', 'badge badge-ok', '⚡ ' + t('museOauthBadge'));
        if (acc.museCodeTier || acc.museCodeKeyExpiresAt) {
          oauthBadge.title = [acc.museCodeTier, acc.museCodeKeyExpiresAt ? ('Key exp: ' + acc.museCodeKeyExpiresAt) : ''].filter(Boolean).join(' · ');
        }
        head.appendChild(oauthBadge);
      }
      card.appendChild(head);

      if (!data.viewerMode) {
        var loginVal = acc.email || acc.name || '';
        var loginRow = el('div', 'muse-cred-row');
        loginRow.appendChild(el('span', 'muse-account-email' + (loginVal ? '' : ' is-unset'), t('museEmailLabel') + ': ' + (loginVal || t('museEmailUnset'))));
        if (loginVal) {
          var btnCopyLogin = el('button', 'btn btn-xs', t('museCopyLoginBtn'));
          btnCopyLogin.type = 'button';
          btnCopyLogin.addEventListener('click', function () {
            copyMuseText(loginVal, t('museEmailLabel'));
          });
          loginRow.appendChild(btnCopyLogin);
        }
        card.appendChild(loginRow);

        if (acc.hasPassword) {
          var pwdRow = el('div', 'muse-cred-row muse-admin-only muse-meta-secondary');
          pwdRow.appendChild(el(
            'span',
            'muse-account-email',
            t('musePasswordLabel') + ': ••••••••',
          ));
          var btnCopyPwd = el('button', 'btn btn-xs', t('museCopyPasswordBtn'));
          btnCopyPwd.type = 'button';
          btnCopyPwd.addEventListener('click', function () {
            btnCopyPwd.disabled = true;
            apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/password/reveal', 'POST', {})
              .then(function (r) {
                btnCopyPwd.disabled = false;
                if (r && r.ok && typeof r.password === 'string' && r.password.length > 0) {
                  copyMuseText(r.password, t('musePasswordLabel'));
                } else {
                  notifyMuse((r && r.error) || t('musePasswordRevealErr'), true);
                }
              })
              .catch(function (err) {
                btnCopyPwd.disabled = false;
                notifyMuse((err && err.message) || t('musePasswordRevealErr'), true);
              });
          });
          pwdRow.appendChild(btnCopyPwd);
          card.appendChild(pwdRow);
        }
      }

      if (acc.hasSession) {
        var ts = fmtTime(acc.sessionUpdatedAt);
        var sentPart = acc.sendCount > 0 ? ' · ' + t('museSentCount').replace('{n}', String(acc.sendCount)) : '';
        card.appendChild(el('div', 'col-hint muse-session-ok', '✓ ' + t('museSessionSaved') + (ts ? ' (' + ts + ')' : '') + sentPart));
        if (acc.transport !== 'http-api') {
          if (acc.vmAuthExpiresAt) {
            var vmTs = fmtFutureOrDate(acc.vmAuthExpiresAt);
            if (acc.vmAuthExpiringSoon) {
              card.appendChild(el('div', 'col-hint muse-vm-auth-problem muse-vm-auth-status', t('museVmAuthExpiringSoon').replace('{at}', vmTs)));
            } else {
              card.appendChild(el('div', 'col-hint muse-meta-secondary muse-vm-auth-status', t('museVmAuthValidUntil').replace('{at}', vmTs)));
            }
          } else if (acc.vmAuthExpiringSoon === true && acc.state !== 'login_required' && !hasFreshCookielessVmCheck(acc)) {
            card.appendChild(el('div', 'col-hint muse-vm-auth-problem muse-vm-auth-status', t('museVmAuthMissing')));
          }
        }
      }
      if (acc.museCodeConnected) {
        var oauthTs = fmtTime(acc.museCodeUpdatedAt);
        var oauthSentPart = !acc.hasSession && acc.sendCount > 0 ? ' · ' + t('museSentCount').replace('{n}', String(acc.sendCount)) : '';
        card.appendChild(el('div', 'col-hint muse-session-ok', '✓ ' + t('museOauthActiveLine') + (oauthTs ? ' (' + oauthTs + ')' : '') + oauthSentPart));
        if (!acc.hasSession) {
          card.appendChild(el('div', 'col-hint muse-meta-secondary', t('museWebSessionOptionalHint')));
        }
      }
      if (!acc.hasSession && !acc.museCodeConnected) {
        card.appendChild(el('div', 'col-hint muse-session-missing', '✗ ' + t('museSessionMissing')));
      }

      var replyIso = acc.lastReplyAt || (acc.lastReply ? acc.lastActivityAt : null);
      if (replyIso) {
        var replyRow = el('div', 'col-hint muse-meta-secondary', t('museLastReplyLabel') + ': ' + fmtReplyTimestamp(replyIso));
        if (acc.lastReply) {
          replyRow.title = String(acc.lastReply).slice(0, 280);
        }
        card.appendChild(replyRow);
      } else if (acc.hasSession) {
        card.appendChild(el('div', 'col-hint muse-meta-secondary', t('museLastReplyLabel') + ': ' + t('museLastReplyNone')));
      }

      if (acc.exchangeDir || typeof acc.googleDriveConnected === 'boolean') {
        var gdRow = el('div', 'muse-gd-row');
        if (acc.googleDriveConnected === true) {
          var gdLabel = acc.googleDriveEmail
            ? ('✓ GD: ' + acc.googleDriveEmail)
            : ('✓ ' + t('museGdConnected'));
          var gdBadge = el('span', 'badge badge-ok', gdLabel);
          if (acc.googleDriveEmail) {
            gdBadge.title = t('museGdConnected') + ' (' + acc.googleDriveEmail + ')';
          }
          gdRow.appendChild(gdBadge);
        } else if (acc.googleDriveConnected === false) {
          gdRow.appendChild(el('span', 'badge badge-warn', '✗ ' + t('museGdDisconnected')));
        } else if (acc.hasSession) {
          gdRow.appendChild(el('span', 'badge', t('museGdUnknown')));
        }
        if (acc.exchangeDir) {
          gdRow.appendChild(el('span', 'col-hint muse-meta-secondary', acc.exchangeDir));
        }
        card.appendChild(gdRow);
      }

      if (acc.usage && (typeof acc.usage.weeklyUsedPct === 'number' || typeof acc.usage.additionalUsedPct === 'number' || acc.usage.plan)) {
        var uBox = el('div', 'muse-usage-box');
        var pct = typeof acc.usage.weeklyUsedPct === 'number' ? Math.max(0, Math.min(100, acc.usage.weeklyUsedPct)) : null;
        var uHead = el('div', 'muse-usage-head');
        var usageLabel = t(acc.usage.resetDatePassed ? 'museUsageLastRead' : 'museWeeklyLimitLabel');
        var planLabel = acc.usage.plan ? (usageLabel + ' (' + acc.usage.plan + ')') : usageLabel;
        uHead.appendChild(el('span', '', planLabel));
        uHead.appendChild(el('strong', '', pct !== null ? (pct + '%') : '—'));
        uBox.appendChild(uHead);

        if (pct !== null) {
          var bar = el('div', 'muse-usage-bar');
          var fillCls = pct >= 95 ? 'is-bad' : (pct >= 70 ? 'is-warn' : 'is-ok');
          var fill = el('div', 'muse-usage-fill ' + fillCls);
          fill.style.width = pct + '%';
          bar.appendChild(fill);
          uBox.appendChild(bar);
        }

        var metaParts = [];
        if (acc.usage.resetDatePassed) {
          metaParts.push(t('museUsageResetUnconfirmed'));
        } else if (acc.usage.weeklyResetsText) {
          metaParts.push(t('museUsageReset') + ': ' + acc.usage.weeklyResetsText);
        }
        if (typeof acc.usage.additionalUsedPct === 'number' || acc.usage.additionalRemainingText) {
          var addStr = t('museAdditionalTokensLabel') + ': '
            + (typeof acc.usage.additionalUsedPct === 'number' ? (acc.usage.additionalUsedPct + '%') : '')
            + (acc.usage.additionalRemainingText ? (' (' + acc.usage.additionalRemainingText + ')') : '');
          metaParts.push(addStr.trim());
        }
        var checkedTs = acc.usage.resetDatePassed
          ? fmtReplyTimestamp(acc.usage.checkedAt)
          : fmtTime(acc.usage.checkedAt || acc.lastCheckedAt);
        if (metaParts.length > 0 || checkedTs) {
          var metaEl = el('div', 'muse-usage-meta');
          metaEl.appendChild(el('span', '', metaParts.join(' · ')));
          if (checkedTs) metaEl.appendChild(el('span', '', checkedTs));
          uBox.appendChild(metaEl);
        }
        card.appendChild(uBox);
      } else if (acc.hasSession) {
        card.appendChild(el('div', 'col-hint muse-meta-secondary', t('museUsageUnknown')));
      }

      if (acc.state === 'token_limited' && (acc.tokenLimitReason || acc.tokenLimitResetAt)) {
        var limParts = [];
        if (acc.tokenLimitResetDatePassed) {
          if (!acc.usage || !acc.usage.resetDatePassed) limParts.push(t('museUsageResetUnconfirmed'));
        } else {
          if (acc.tokenLimitReason) limParts.push(acc.tokenLimitReason);
          if (acc.tokenLimitResetAt) limParts.push(t('museUsageReset') + ': ' + acc.tokenLimitResetAt);
        }
        if (limParts.length) card.appendChild(el('div', 'col-hint muse-session-missing', limParts.join(' · ')));
      }

      if (acc.enabled && acc.lastUsageCheck
        && (acc.usage?.resetDatePassed || acc.tokenLimitResetDatePassed || acc.lastUsageCheck.result !== 'read')) {
        var usageCheckLabels = {
          read: 'museUsageCheckRead',
          no_reading: 'museUsageCheckNoReading',
          login_required: 'museUsageCheckLogin',
          vpn_unavailable: 'museUsageCheckVpn',
          muse_unavailable: 'museUsageCheckUnavailable',
        };
        var check = acc.lastUsageCheck;
        var checkLabel = t(check.automatic ? 'museUsageLastAutomaticCheck' : 'museUsageLastCheck')
          .replace('{at}', fmtReplyTimestamp(check.at));
        if (usageCheckLabels[check.result]) {
          var checkCls = check.result === 'read'
            ? 'col-hint muse-meta-secondary muse-usage-check-status'
            : 'col-hint muse-usage-check-status muse-usage-check-problem';
          card.appendChild(el('div', checkCls, checkLabel + ' · ' + t(usageCheckLabels[check.result])));
        }
      }

      if ((acc.state === 'awaiting_approval' || acc.awaitingApproval) && (acc.approvalPrompt || acc.approvalType)) {
        var apText = t('museApprovalTitle') + (acc.approvalType ? ' (' + acc.approvalType + ')' : '')
          + (acc.approvalPrompt ? ': ' + acc.approvalPrompt : '');
        card.appendChild(el('div', 'muse-approval-box', apText));
      }

      if (acc.egress) {
        var isDirectEgress = acc.egress.mode === 'direct' || acc.vpnRegion === 'direct';
        var egParts = [];
        if (isDirectEgress) egParts.push('Direct');
        if (acc.egress.country) egParts.push(acc.egress.country);
        if (acc.egress.ip) egParts.push(acc.egress.ip);
        if (egParts.length > 0) {
          card.appendChild(el('div', 'col-hint muse-meta-secondary', 'Egress: ' + egParts.join(' · ')));
        }
      }

      if (!data.viewerMode) {
        var actions = el('div', 'muse-card-actions');
        var moreDetails = document.createElement('details');
        moreDetails.className = 'muse-more-menu';
        if (typeof moreDetails.setAttribute === 'function') {
          moreDetails.setAttribute('data-details-id', 'muse:' + acc.name + ':more');
        }
        if (expandedMoreAccounts[acc.name]) {
          moreDetails.open = true;
        }
        moreDetails.addEventListener('toggle', function () {
          if (moreDetails.open) expandedMoreAccounts[acc.name] = true;
          else delete expandedMoreAccounts[acc.name];
        });
        var moreSummary = document.createElement('summary');
        moreSummary.className = 'btn btn-xs muse-more-summary';
        moreSummary.textContent = t('museMoreBtn');
        stampMuseFocusId(moreSummary, 'muse:' + acc.name + ':more-summary');
        moreDetails.appendChild(moreSummary);
        var moreActions = el('div', 'muse-more-body');
        moreDetails.appendChild(moreActions);

        var isStartingThis = startingAccount === acc.name;
        var isActiveThis = Boolean(activeGuided && activeGuided.account === acc.name);
        var isOauthActiveThis = Boolean(activeOauth && activeOauth.account === acc.name);

        // Active in-progress noVNC or OAuth controls stay visible in primary actions
        if (isActiveThis) {
          var cardSafeHref = null;
          try {
            var cu = new URL(String(activeGuided.novncUrl || ''));
            if (cu.protocol === 'http:' || cu.protocol === 'https:') cardSafeHref = cu.href;
          } catch { /* ignore */ }
          if (cardSafeHref) {
            var cardLink = document.createElement('a');
            cardLink.href = cardSafeHref;
            cardLink.target = '_blank';
            cardLink.rel = 'noopener noreferrer';
            cardLink.className = 'btn btn-xs btn-accent';
            cardLink.textContent = 'Otwórz noVNC (' + activeGuided.regionId + ')';
            stampMuseFocusId(cardLink, 'muse:' + acc.name + ':novnc-open');
            actions.appendChild(cardLink);
          }
          var cardSave = el('button', 'btn btn-xs btn-ok', t('museLoginComplete'));
          cardSave.type = 'button';
          stampMuseFocusId(cardSave, 'muse:' + acc.name + ':novnc-save');
          cardSave.addEventListener('click', function () {
            var cur = activeGuided;
            if (!cur) return;
            cardSave.disabled = true;
            apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(cur.account) + '/login-session/complete', 'POST', {
              sessionId: cur.sessionId,
            }).then(function (r) {
              if (r && r.ok) {
                activeGuided = null;
                guidedStatusText = null;
                renderLoginBanner();
                loadMuseFleet();
                notifyMuse('Muse session saved');
              } else {
                cardSave.disabled = false;
                notifyMuse((r && r.error) || 'Failed to save Muse session', true);
              }
            });
          });
          actions.appendChild(cardSave);
        }

        if (isOauthActiveThis) {
          if (activeOauth.userCode) {
            actions.appendChild(el('strong', 'badge badge-ok', activeOauth.userCode));
          }
          var cardOauthHref = safeMetaAuthUrl(activeOauth.verificationUriComplete || activeOauth.verificationUri);
          if (cardOauthHref) {
            var cardOauthLink = document.createElement('a');
            cardOauthLink.href = cardOauthHref;
            cardOauthLink.target = '_blank';
            cardOauthLink.rel = 'noopener noreferrer';
            cardOauthLink.className = 'btn btn-xs btn-accent';
            cardOauthLink.textContent = t('museOauthOpenLink');
            stampMuseFocusId(cardOauthLink, 'muse:' + acc.name + ':oauth-open');
            actions.appendChild(cardOauthLink);

            var cardCopyOauth = el('button', 'btn btn-xs', t('museOauthCopyLink'));
            cardCopyOauth.type = 'button';
            stampMuseFocusId(cardCopyOauth, 'muse:' + acc.name + ':oauth-copy');
            cardCopyOauth.addEventListener('click', function () {
              copyMuseText(cardOauthHref, 'auth.meta.com');
            });
            actions.appendChild(cardCopyOauth);
          }
          var cardCancelOauth = el('button', 'btn btn-xs', t('museOauthCancelBtn'));
          cardCancelOauth.type = 'button';
          stampMuseFocusId(cardCancelOauth, 'muse:' + acc.name + ':oauth-cancel');
          cardCancelOauth.addEventListener('click', cancelActiveOauth);
          actions.appendChild(cardCancelOauth);
        }

        // Primary row: browser extension actions (or JSON import fallback) + Check limits/GD
        if (extBridgeVersion) {
          if (acc.hasSession || acc.email || acc.hasPassword) {
            var btnExtOpen = el('button', 'btn btn-xs btn-accent muse-admin-only', t('museExtOpenTabBtn'));
            btnExtOpen.type = 'button';
            btnExtOpen.title = t('museExtOpenTabTitle');
            stampMuseFocusId(btnExtOpen, 'muse:' + acc.name + ':ext-open');
            btnExtOpen.addEventListener('click', function () {
              btnExtOpen.disabled = true;
              btnExtOpen.textContent = t('museExtOpeningTabBtn');
              var needsFreshLogin = !acc.hasSession || acc.state === 'login_required';
              var sessionPromise = needsFreshLogin
                ? Promise.resolve({ ok: true, cookies: [], baseUrl: 'https://muse.ai/' })
                : apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/export-session', 'POST', {});
              sessionPromise
                .then(function (r) {
                  if (!needsFreshLogin && (!r || !r.ok || !Array.isArray(r.cookies))) {
                    throw new Error((r && r.error) || 'Failed to export Muse session');
                  }
                  var exportedCookies = (!needsFreshLogin && Array.isArray(r.cookies)) ? r.cookies : [];
                  return callMuseExtension('open_session', {
                    accountName: acc.name,
                    email: acc.email || '',
                    hasPassword: Boolean(acc.hasPassword),
                    freshLogin: needsFreshLogin || exportedCookies.length === 0,
                    cookies: exportedCookies,
                    baseUrl: (r && r.baseUrl) || 'https://muse.ai/',
                  });
                })
                .then(function (opened) {
                  btnExtOpen.disabled = false;
                  btnExtOpen.textContent = t('museExtOpenTabBtn');
                  if (opened && opened.ok) {
                    var msg = (opened.freshLogin || opened.autofillStarted)
                      ? t('museExtOpenedLoginMsg').replace('{name}', acc.name)
                      : t('museExtOpenedMsg').replace('{name}', acc.name).replace('{count}', String(opened.appliedCount || 0));
                    notifyMuse(msg);
                  } else {
                    notifyMuse((opened && opened.error) || 'Failed to open Muse session in private window', true);
                  }
                })
                .catch(function (err) {
                  btnExtOpen.disabled = false;
                  btnExtOpen.textContent = t('museExtOpenTabBtn');
                  notifyMuse((err && err.message) || 'Failed to open Muse session in private window', true);
                });
            });
            actions.appendChild(btnExtOpen);
          }

          var btnExtSave = el('button', 'btn btn-xs btn-ok', t('museExtSaveBrowserBtn'));
          btnExtSave.type = 'button';
          stampMuseFocusId(btnExtSave, 'muse:' + acc.name + ':ext-save');
          btnExtSave.addEventListener('click', function () {
            btnExtSave.disabled = true;
            btnExtSave.textContent = t('museExtSavingBrowserBtn');
            callMuseExtension('get_cookies')
              .then(function (res) {
                if (!res || !res.ok || !Array.isArray(res.cookies) || !res.museCookieCount) {
                  throw new Error(t('museExtNoCookiesErr'));
                }
                return apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/import-session', 'POST', {
                  cookies: res.cookies,
                  verify: true,
                });
              })
              .then(function (r) {
                btnExtSave.disabled = false;
                btnExtSave.textContent = t('museExtSaveBrowserBtn');
                if (r && r.ok) {
                  var cnt = (r.imported && r.imported.cookieCount) ? r.imported.cookieCount : '?';
                  notifyMuse(t('museImportSessionOk').replace('{name}', acc.name).replace('{count}', String(cnt)));
                  loadMuseFleet();
                } else {
                  notifyMuse((r && r.error) || 'Session import failed', true);
                }
              })
              .catch(function (err) {
                btnExtSave.disabled = false;
                btnExtSave.textContent = t('museExtSaveBrowserBtn');
                notifyMuse((err && err.message) || 'Session import failed', true);
              });
          });
          actions.appendChild(btnExtSave);
        }

        if (acc.hasSession) {
          var isCheckingThis = Boolean(checkingAccounts[acc.name])
            || checkingAll
            || Boolean(data && data.bridgeBusy && data.bridgeBusyAccount === acc.name && (data.bridgeBusyOp === 'check' || data.bridgeBusyOp === 'check-all' || data.bridgeBusyOp === 'periodic-check'));
          var btnCheck = el('button', 'btn btn-xs', isCheckingThis ? t('museCheckingBtn') : t('museCheckBtn'));
          btnCheck.type = 'button';
          stampMuseFocusId(btnCheck, 'muse:' + acc.name + ':check');
          btnCheck.disabled = manualBusyNow || isCheckingThis;
          if (manualBusyNow && !isCheckingThis) btnCheck.title = t('museBridgeBusyHint');
          else if (autoBusyNow && !isCheckingThis) btnCheck.title = t('museBridgeAutoPriorityHint');
          btnCheck.addEventListener('click', function () {
            if (isManualMuseCheckRunning(lastMuseData)) {
              notifyMuse(t('museBridgeBusyErr'), true);
              return;
            }
            checkingAccounts[acc.name] = true;
            if (lastMuseData) renderMusePayload(lastMuseData);
            apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/check', 'POST', {}).then(function (r) {
              if (!r || !r.ok) {
                delete checkingAccounts[acc.name];
                var errTxt = (r && r.error === 'muse_bridge_busy') ? t('museBridgeBusyErr') : (acc.name + ': ' + ((r && r.error) || 'check failed'));
                notifyMuse(errTxt, true);
                loadMuseFleet();
                return null;
              }
              var pctTxt = r.probe && r.probe.usage && typeof r.probe.usage.weeklyUsedPct === 'number'
                ? ('limit ' + r.probe.usage.weeklyUsedPct + '%')
                : (r.probe && r.probe.state ? r.probe.state : 'OK');
              if (r.probe && r.probe.googleDriveConnected === true) {
                return apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/check-drive', 'POST', {})
                  .catch(function () { return null; })
                  .then(function (dr) {
                    delete checkingAccounts[acc.name];
                    var gdEmail = dr && dr.ok && dr.driveCheck && dr.driveCheck.connected === true && dr.driveCheck.email
                      ? dr.driveCheck.email
                      : null;
                    var gdDisconnected = Boolean(dr && dr.ok && dr.driveCheck && dr.driveCheck.connected === false);
                    var gdTxt = gdEmail
                      ? (', GD: ' + gdEmail)
                      : (gdDisconnected ? ', brak Google Drive' : ', Google Drive OK');
                    notifyMuse(acc.name + ': ' + pctTxt + gdTxt);
                    loadMuseFleet();
                  });
              }
              delete checkingAccounts[acc.name];
              var gdTxtFallback = (r.probe && r.probe.googleDriveConnected === false) ? ', brak Google Drive' : '';
              notifyMuse(acc.name + ': ' + pctTxt + gdTxtFallback);
              loadMuseFleet();
              return null;
            }).catch(function () {
              delete checkingAccounts[acc.name];
              if (lastMuseData) renderMusePayload(lastMuseData);
            });
          });
          actions.appendChild(btnCheck);
        }

        var btnImport = el('button', 'btn btn-xs', t('museImportSessionBtn'));
        btnImport.type = 'button';
        stampMuseFocusId(btnImport, 'muse:' + acc.name + ':import');
        btnImport.addEventListener('click', function () {
          var raw = window.prompt(t('museImportSessionPrompt').replace('{name}', acc.name), '');
          if (raw === null || !raw.trim()) return;
          var parsed;
          try {
            parsed = JSON.parse(raw.trim());
          } catch {
            notifyMuse('Invalid JSON payload', true);
            return;
          }
          btnImport.disabled = true;
          var payload = Array.isArray(parsed)
            ? { cookies: parsed, verify: true }
            : Object.assign({ verify: true }, parsed);
          apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/import-session', 'POST', payload)
            .then(function (r) {
              btnImport.disabled = false;
              if (r && r.ok) {
                var cnt = (r.imported && r.imported.cookieCount) ? r.imported.cookieCount : '?';
                notifyMuse(t('museImportSessionOk').replace('{name}', acc.name).replace('{count}', String(cnt)));
                loadMuseFleet();
              } else {
                notifyMuse((r && r.error) || 'Session import failed', true);
              }
            })
            .catch(function (err) {
              btnImport.disabled = false;
              notifyMuse((err && err.message) || 'Session import failed', true);
            });
        });
        if (extBridgeVersion) {
          moreActions.appendChild(btnImport);
        } else {
          actions.appendChild(btnImport);
        }

        // Secondary actions inside "Więcej ▾" drawer
        if (!isOauthActiveThis) {
          var btnOauth = el('button', 'btn btn-xs btn-accent', acc.museCodeConnected ? t('museOauthReconnectBtn') : t('museOauthBtn'));
          btnOauth.type = 'button';
          stampMuseFocusId(btnOauth, 'muse:' + acc.name + ':oauth-start');
          btnOauth.disabled = Boolean(startingAccount);
          btnOauth.addEventListener('click', function () {
            if (startingAccount) return;
            var seq = ++loginRequestSeq;
            stopOauthPolling();
            activeGuided = null;
            activeOauth = null;
            startingAccount = acc.name;
            guidedStatusText = t('museOauthStarting').replace('{name}', acc.name);
            guidedStatusIsError = false;
            renderLoginBanner();
            if (lastMuseData) renderMusePayload(lastMuseData);
            apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/oauth/start', 'POST', {}).then(function (r) {
              if (seq !== loginRequestSeq) return;
              startingAccount = null;
              if (r && r.ok && r.flowId && r.userCode) {
                guidedStatusText = null;
                guidedStatusIsError = false;
                activeOauth = {
                  account: acc.name,
                  flowId: r.flowId,
                  userCode: r.userCode,
                  verificationUri: r.verificationUri,
                  verificationUriComplete: r.verificationUriComplete,
                  intervalSec: r.intervalSec || 5,
                };
                renderLoginBanner();
                if (lastMuseData) renderMusePayload(lastMuseData);
                var b = byId('museLoginBanner');
                if (b && typeof b.scrollIntoView === 'function') b.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                scheduleOauthPoll(activeOauth);
              } else {
                guidedStatusText = 'OAuth error (' + acc.name + '): ' + ((r && r.error) || 'start_failed');
                guidedStatusIsError = true;
                renderLoginBanner();
                if (lastMuseData) renderMusePayload(lastMuseData);
                notifyMuse((r && r.error) || 'OAuth start failed', true);
              }
            }).catch(function (err) {
              if (seq !== loginRequestSeq) return;
              startingAccount = null;
              guidedStatusText = 'OAuth error: ' + (err && err.message ? err.message : 'unknown');
              guidedStatusIsError = true;
              renderLoginBanner();
              if (lastMuseData) renderMusePayload(lastMuseData);
            });
          });
          moreActions.appendChild(btnOauth);
        }

        if (acc.museCodeConnected) {
          var btnRefreshOauth = el('button', 'btn btn-xs', t('museOauthRefreshBtn'));
          btnRefreshOauth.type = 'button';
          stampMuseFocusId(btnRefreshOauth, 'muse:' + acc.name + ':oauth-refresh');
          btnRefreshOauth.addEventListener('click', function () {
            btnRefreshOauth.disabled = true;
            apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/oauth/refresh', 'POST', {}).then(function (r) {
              btnRefreshOauth.disabled = false;
              if (r && r.ok) {
                var cnt = r.models && r.models.length ? (' (' + t('museModelsCount').replace('{n}', String(r.models.length)) + ')') : '';
                notifyMuse(t('museOauthRefreshed').replace('{name}', acc.name) + cnt);
                loadMuseFleet();
                if (typeof loadTestModels === 'function') loadTestModels(true);
              } else {
                notifyMuse(acc.name + ': ' + ((r && r.error) || 'refresh failed'), true);
                loadMuseFleet();
              }
            }).catch(function () {
              btnRefreshOauth.disabled = false;
            });
          });
          moreActions.appendChild(btnRefreshOauth);
        }

        if (!isActiveThis) {
          var btnLogin = el('button', 'btn btn-xs', isStartingThis ? 'Uruchamianie noVNC...' : (acc.hasSession ? t('museReloginBtn') : t('museLoginBtn')));
          btnLogin.type = 'button';
          stampMuseFocusId(btnLogin, 'muse:' + acc.name + ':login');
          btnLogin.disabled = Boolean(startingAccount);
          btnLogin.addEventListener('click', function () {
            if (startingAccount) return;
            var seq = ++loginRequestSeq;
            startingAccount = acc.name;
            stopOauthPolling();
            activeOauth = null;
            activeGuided = null;
            guidedStatusText = 'Uruchamianie sesji noVNC dla ' + acc.name + '...';
            guidedStatusIsError = false;
            renderLoginBanner();
            if (lastMuseData) renderMusePayload(lastMuseData);
            apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/login-session', 'POST', {}).then(function (r) {
              if (seq !== loginRequestSeq) return;
              startingAccount = null;
              if (r && r.ok && r.novncUrl) {
                guidedStatusText = null;
                guidedStatusIsError = false;
                activeGuided = r;
                renderLoginBanner();
                if (lastMuseData) renderMusePayload(lastMuseData);
                var b = byId('museLoginBanner');
                if (b && typeof b.scrollIntoView === 'function') b.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              } else {
                guidedStatusText = 'Błąd logowania ' + acc.name + ': ' + ((r && r.error) || 'Guided login unavailable');
                guidedStatusIsError = true;
                renderLoginBanner();
                if (lastMuseData) renderMusePayload(lastMuseData);
                notifyMuse((r && r.error) || 'Guided login unavailable', true);
              }
            }).catch(function (err) {
              if (seq !== loginRequestSeq) return;
              startingAccount = null;
              guidedStatusText = 'Błąd połączenia: ' + (err && err.message ? err.message : 'unknown');
              guidedStatusIsError = true;
              renderLoginBanner();
              if (lastMuseData) renderMusePayload(lastMuseData);
            });
          });
          moreActions.appendChild(btnLogin);
        }

        if (acc.hasSession) {
          var isCheckingDriveThis = Boolean(checkingDriveAccounts[acc.name])
            || Boolean(data && data.bridgeBusy && data.bridgeBusyOp === 'check-drive' && data.bridgeBusyAccount === acc.name);
          var btnCheckDrive = el('button', 'btn btn-xs', isCheckingDriveThis ? t('museCheckingDriveBtn') : t('museCheckDriveBtn'));
          btnCheckDrive.type = 'button';
          stampMuseFocusId(btnCheckDrive, 'muse:' + acc.name + ':check-drive');
          btnCheckDrive.disabled = manualBusyNow;
          if (manualBusyNow && !isCheckingDriveThis) btnCheckDrive.title = t('museBridgeBusyHint');
          else if (autoBusyNow) btnCheckDrive.title = t('museBridgeAutoPriorityHint');
          btnCheckDrive.addEventListener('click', function () {
            if (isManualMuseCheckRunning(lastMuseData)) {
              notifyMuse(t('museBridgeBusyErr'), true);
              return;
            }
            checkingDriveAccounts[acc.name] = true;
            if (lastMuseData) renderMusePayload(lastMuseData);
            apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/check-drive', 'POST', {}).then(function (r) {
              delete checkingDriveAccounts[acc.name];
              if (r && r.ok && r.driveCheck) {
                if (r.driveCheck.connected === true && r.driveCheck.email) {
                  notifyMuse(t('museCheckDriveOk').replace('{name}', acc.name).replace('{email}', r.driveCheck.email));
                } else if (r.driveCheck.connected === false) {
                  notifyMuse(t('museCheckDriveDisconnected').replace('{name}', acc.name), true);
                } else {
                  notifyMuse(t('museCheckDriveInconclusive').replace('{name}', acc.name), true);
                }
                loadMuseFleet();
              } else {
                var errTxt = (r && r.error === 'muse_bridge_busy') ? t('museBridgeBusyErr') : (acc.name + ': ' + ((r && r.error) || 'drive check failed'));
                notifyMuse(errTxt, true);
                loadMuseFleet();
              }
            }).catch(function () {
              delete checkingDriveAccounts[acc.name];
              if (lastMuseData) renderMusePayload(lastMuseData);
            });
          });
          moreActions.appendChild(btnCheckDrive);
        }

        var btnWake = el('button', 'btn btn-xs', t('museWakeBtn'));
        btnWake.type = 'button';
        stampMuseFocusId(btnWake, 'muse:' + acc.name + ':wake');
        btnWake.addEventListener('click', function () {
          var promptText = window.prompt('Prompt for ' + acc.name + ':', 'Sprawdź inbox/ i przerób nowe paczki.');
          if (!promptText || !promptText.trim()) return;
          apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/send', 'POST', { prompt: promptText.trim() }).then(function (r) {
            if (r && r.ok) {
              notifyMuse(acc.name + ': sent (' + (r.egressCountry || 'US') + ')');
              loadMuseFleet();
            } else {
              notifyMuse(acc.name + ': ' + ((r && r.error) || 'send failed'), true);
              loadMuseFleet();
            }
          });
        });
        moreActions.appendChild(btnWake);

        var isLimited = acc.state === 'token_limited';
        var btnLimit = el('button', 'btn btn-xs', isLimited ? t('museTokenLimitClear') : t('museTokenLimitReport'));
        btnLimit.type = 'button';
        stampMuseFocusId(btnLimit, 'muse:' + acc.name + ':token-limit');
        btnLimit.addEventListener('click', function () {
          apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name) + '/token-limit', 'POST', {
            action: isLimited ? 'clear' : 'report',
            source: 'dashboard',
          }).then(function (r) {
            if (r && r.ok) loadMuseFleet();
            else notifyMuse((r && r.error) || 'Failed to update token limit', true);
          });
        });
        moreActions.appendChild(btnLimit);

        var btnAutoDrive = el(
          'button',
          'btn btn-xs muse-admin-only' + (acc.autoApproveDriveTools ? ' btn-ok' : ''),
          acc.autoApproveDriveTools ? t('museAutoDriveOn') : t('museAutoDriveOff'),
        );
        btnAutoDrive.type = 'button';
        stampMuseFocusId(btnAutoDrive, 'muse:' + acc.name + ':auto-drive');
        btnAutoDrive.addEventListener('click', function () {
          var nextVal = !acc.autoApproveDriveTools;
          apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name), 'PATCH', {
            autoApproveDriveTools: nextVal,
          }).then(function (r) {
            if (r && r.ok) {
              notifyMuse(acc.name + ': ' + (nextVal ? t('museAutoDriveOn') : t('museAutoDriveOff')));
              loadMuseFleet();
            } else {
              notifyMuse((r && r.error) || 'Failed to update auto-approve setting', true);
            }
          });
        });
        moreActions.appendChild(btnAutoDrive);

        if (regionIds.length > 1) {
          var selEgress = document.createElement('select');
          selEgress.className = 'btn btn-xs muse-admin-only';
          stampMuseFocusId(selEgress, 'muse:' + acc.name + ':egress');
          selEgress.title = t('museEgressChangeBtn');
          selEgress.setAttribute('aria-label', t('museEgressChangeBtn') + ' ' + acc.name);
          regionIds.forEach(function (rid) {
            var opt = document.createElement('option');
            opt.value = rid;
            opt.textContent = (regions[rid] && regions[rid].label) ? regions[rid].label : rid;
            if (rid === acc.vpnRegion) opt.selected = true;
            selEgress.appendChild(opt);
          });
          selEgress.addEventListener('change', function () {
            var chosenReg = selEgress.value;
            apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name), 'PATCH', {
              vpnRegion: chosenReg,
            }).then(function (r) {
              if (r && r.ok) {
                notifyMuse(acc.name + ': egress → ' + chosenReg);
                loadMuseFleet();
              } else {
                notifyMuse((r && r.error) || 'Failed to update egress', true);
                loadMuseFleet();
              }
            });
          });
          moreActions.appendChild(selEgress);
        }

        var btnRename = el('button', 'btn btn-xs muse-admin-only', t('museRenameBtn'));
        btnRename.type = 'button';
        stampMuseFocusId(btnRename, 'muse:' + acc.name + ':rename');
        btnRename.addEventListener('click', function () {
          var nextName = window.prompt(t('museRenamePrompt').replace('{name}', acc.name), acc.email || acc.name);
          if (nextName === null) return;
          var trimmedName = nextName.trim().toLowerCase();
          if (!trimmedName || trimmedName === acc.name) return;
          btnRename.disabled = true;
          apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name), 'PATCH', {
            newName: trimmedName,
          }).then(function (r) {
            btnRename.disabled = false;
            if (r && r.ok && r.account) {
              if (expandedMoreAccounts[acc.name]) {
                delete expandedMoreAccounts[acc.name];
                expandedMoreAccounts[r.account.name] = true;
              }
              if (activeGuided && activeGuided.account === acc.name) {
                activeGuided.account = r.account.name;
                renderLoginBanner();
              }
              if (activeOauth && activeOauth.account === acc.name) {
                activeOauth.account = r.account.name;
                renderLoginBanner();
              }
              notifyMuse(t('museRenamedMsg').replace('{old}', acc.name).replace('{next}', r.account.name));
              loadMuseFleet();
            } else {
              notifyMuse((r && r.error) || 'Failed to rename Muse account', true);
            }
          }).catch(function (err) {
            btnRename.disabled = false;
            notifyMuse((err && err.message) || 'Failed to rename Muse account', true);
          });
        });
        moreActions.appendChild(btnRename);

        var btnEmail = el('button', 'btn btn-xs muse-admin-only', t('museEmailEditBtn'));
        btnEmail.type = 'button';
        stampMuseFocusId(btnEmail, 'muse:' + acc.name + ':email');
        btnEmail.addEventListener('click', function () {
          var nextEmail = window.prompt(t('museEmailLabel') + ' (' + acc.name + '):', acc.email || '');
          if (nextEmail === null) return;
          var trimmed = nextEmail.trim();
          apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name), 'PATCH', {
            email: trimmed || null,
          }).then(function (r) {
            if (r && r.ok) {
              notifyMuse(acc.name + ': ' + (trimmed || t('museEmailUnset')));
              loadMuseFleet();
            } else {
              notifyMuse((r && r.error) || 'Failed to update email', true);
            }
          });
        });
        moreActions.appendChild(btnEmail);

        var btnEditPwd = el('button', 'btn btn-xs muse-admin-only', acc.hasPassword ? t('museEditPasswordBtn') : t('museSetPasswordBtn'));
        btnEditPwd.type = 'button';
        stampMuseFocusId(btnEditPwd, 'muse:' + acc.name + ':password');
        btnEditPwd.addEventListener('click', function () {
          var nextPwd = window.prompt(t('musePasswordPrompt').replace('{name}', acc.name), '');
          if (nextPwd === null) return;
          apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name), 'PATCH', {
            password: nextPwd === '' ? null : nextPwd,
          }).then(function (r) {
            if (r && r.ok) {
              notifyMuse(t(nextPwd === '' ? 'musePasswordClearedMsg' : 'musePasswordSavedMsg').replace('{name}', acc.name));
              loadMuseFleet();
            } else {
              notifyMuse((r && r.error) || 'Failed to update password', true);
            }
          }).catch(function (err) {
            notifyMuse((err && err.message) || 'Failed to update password', true);
          });
        });
        moreActions.appendChild(btnEditPwd);

        var isEnabled = acc.enabled !== false && acc.state !== 'disabled';
        var btnToggleEnable = el(
          'button',
          'btn btn-xs muse-admin-only' + (isEnabled ? '' : ' btn-ok'),
          isEnabled ? t('museDisableBtn') : t('museEnableBtn'),
        );
        btnToggleEnable.type = 'button';
        stampMuseFocusId(btnToggleEnable, 'muse:' + acc.name + ':toggle');
        btnToggleEnable.addEventListener('click', function () {
          var nextEnabled = !isEnabled;
          btnToggleEnable.disabled = true;
          apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name), 'PATCH', {
            enabled: nextEnabled,
          }).then(function (r) {
            if (r && r.ok) {
              notifyMuse(t(nextEnabled ? 'museEnabledMsg' : 'museDisabledMsg').replace('{name}', acc.name));
              loadMuseFleet();
            } else {
              btnToggleEnable.disabled = false;
              notifyMuse((r && r.error) || 'Failed to update account state', true);
            }
          }).catch(function () {
            btnToggleEnable.disabled = false;
          });
        });
        moreActions.appendChild(btnToggleEnable);

        var btnDelete = el('button', 'btn btn-xs btn-bad muse-admin-only', t('museDeleteBtn'));
        btnDelete.type = 'button';
        stampMuseFocusId(btnDelete, 'muse:' + acc.name + ':delete');
        btnDelete.addEventListener('click', function () {
          var confirmMsg = t('museDeleteConfirm').replace('{name}', acc.name);
          if (!window.confirm(confirmMsg)) return;
          btnDelete.disabled = true;
          apiCall('/agent-lb/api/muse/accounts/' + encodeURIComponent(acc.name), 'DELETE').then(function (r) {
            if (r && r.ok) {
              delete expandedMoreAccounts[acc.name];
              if (activeGuided && activeGuided.account === acc.name) {
                activeGuided = null;
                guidedStatusText = null;
                renderLoginBanner();
              }
              if (activeOauth && activeOauth.account === acc.name) {
                stopOauthPolling();
                activeOauth = null;
                guidedStatusText = null;
                renderLoginBanner();
              }
              notifyMuse(t('museDeletedMsg').replace('{name}', acc.name));
              loadMuseFleet();
            } else {
              btnDelete.disabled = false;
              notifyMuse((r && r.error) || 'Failed to delete Muse account', true);
            }
          }).catch(function () {
            btnDelete.disabled = false;
          });
        });
        moreActions.appendChild(btnDelete);

        actions.appendChild(moreDetails);
        card.appendChild(actions);
      }
      listEl.appendChild(card);
    });
    if (fg && typeof fg.restore === 'function') fg.restore(listEl, museUiSnap);
    if (typeof window !== 'undefined' && typeof window.__agentLbApplyAccountsFilters === 'function') window.__agentLbApplyAccountsFilters();
    if (typeof emitDashboardHook === 'function') emitDashboardHook('museUpdated', data);
  }

  function loadMuseFleet() {
    if (typeof dashboardAuthed !== 'undefined' && !dashboardAuthed) return;
    if (museFleetRequestPending) {
      museFleetRefreshQueued = true;
      return;
    }
    museFleetRequestPending = true;
    var generation = museFleetGeneration;
    apiCall('/agent-lb/api/muse/accounts', 'GET').then(function (data) {
      if (generation === museFleetGeneration && data && data.ok) {
        renderMusePayload(data);
        if (!data.viewerMode) checkServerExtVersion();
      }
    }).catch(function () {}).finally(function () {
      if (generation !== museFleetGeneration) return;
      museFleetRequestPending = false;
      if (museFleetRefreshQueued) {
        museFleetRefreshQueued = false;
        loadMuseFleet();
      } else {
        refreshMuseRecoveryStatus();
      }
    });
  }

  function refreshMuseRecoveryStatus() {
    if (recoveryRefreshTimer || document.hidden
      || (typeof dashboardAuthed !== 'undefined' && !dashboardAuthed)) return;
    if (!lastMuseData || !lastMuseData.enabled || !Array.isArray(lastMuseData.accounts)) return;
    if (!lastMuseData.accounts.some(function (acc) {
      return acc.enabled && (acc.usage?.weeklyResetsText || acc.tokenLimitResetAt);
    })) return;
    recoveryRefreshTimer = setTimeout(function () {
      recoveryRefreshTimer = null;
      if (!document.hidden) loadMuseFleet();
    }, 30000);
  }

  function bindEvents() {
    var btnExtUpd = byId('btnMuseExtUpdate');
    if (btnExtUpd) {
      btnExtUpd.addEventListener('click', function () {
        if (!serverExtMeta || !serverExtMeta.version) return;
        btnExtUpd.disabled = true;
        var lbl = btnExtUpd.querySelector('.btn-label');
        if (lbl) lbl.textContent = t('museExtUpdatingBtn');
        callMuseExtension('check_updater')
          .then(function (chk) {
            if (!chk || !chk.ok || !chk.installed) {
              if (typeof window.open === 'function') {
                window.open('/agent-lb/api/muse/extension/bundle.zip', '_blank', 'noopener');
              }
              notifyMuse(t('museExtZipFallbackMsg').replace('{ver}', serverExtMeta.version));
              return null;
            }
            return callMuseExtension('self_update');
          })
          .then(function (res) {
            btnExtUpd.disabled = false;
            if (!res) {
              refreshExtUpdateButton();
              return;
            }
            if (res.ok) {
              extBridgeVersion = res.version || serverExtMeta.version;
              refreshExtUpdateButton();
              notifyMuse(t('museExtUpdatedMsg').replace('{ver}', String(res.version || serverExtMeta.version)).replace('{count}', String(res.updatedCount || 0)));
            } else {
              refreshExtUpdateButton();
              notifyMuse((res && res.error) || 'Extension self-update failed', true);
            }
          })
          .catch(function (err) {
            btnExtUpd.disabled = false;
            refreshExtUpdateButton();
            notifyMuse((err && err.message) || 'Extension self-update failed', true);
          });
      });
    }

    var btnExtRenew = byId('btnMuseExtRenewExpired');
    if (btnExtRenew) {
      btnExtRenew.addEventListener('click', function () {
        if (renewingExpired) return;
        if (isManualMuseCheckRunning(lastMuseData)) {
          notifyMuse(t('museBridgeBusyErr'), true);
          return;
        }
        renewingExpired = true;
        refreshExtRenewButton();
        notifyMuse(t('museExtRenewStartedMsg'));
        apiCall('/agent-lb/api/muse/renew-expired', 'POST', { async: true })
          .then(function (res) {
            renewingExpired = false;
            refreshExtRenewButton();
            if (!res || !res.ok) {
              var errTxt = (res && res.error === 'muse_bridge_busy')
                ? t('museBridgeBusyErr')
                : ((res && res.error) || 'Failed to renew Muse accounts');
              notifyMuse(errTxt, true);
              loadMuseFleet();
              return;
            }
            if (!res.started || !res.total) {
              notifyMuse(t('museExtRenewNoneMsg'));
            } else if (!res.async) {
              notifyMuse(
                t('museExtRenewDoneMsg')
                  .replace('{ok}', String(res.renewed || 0))
                  .replace('{total}', String(res.total || 0)),
                (res.renewed || 0) === 0 && (res.failed || 0) > 0,
              );
            }
            loadMuseFleet();
          })
          .catch(function (err) {
            renewingExpired = false;
            refreshExtRenewButton();
            notifyMuse((err && err.message) || 'Failed to renew Muse accounts', true);
          });
      });
    }

    var btnCheckAll = byId('btnMuseCheckAll');
    if (btnCheckAll) {
      btnCheckAll.addEventListener('click', function () {
        if (isManualMuseCheckRunning(lastMuseData)) {
          notifyMuse(t('museBridgeBusyErr'), true);
          return;
        }
        checkingAll = true;
        btnCheckAll.disabled = true;
        var lbl = btnCheckAll.querySelector('.btn-label');
        if (lbl) lbl.textContent = t('museCheckingBtn');
        if (lastMuseData) renderMusePayload(lastMuseData);
        apiCall('/agent-lb/api/muse/check-all', 'POST', {}).then(function (r) {
          checkingAll = false;
          if (r && r.ok) {
            notifyMuse('Muse check: ' + (r.succeeded || 0) + '/' + (r.total || 0) + ' OK');
          } else {
            var errTxt = (r && r.error === 'muse_bridge_busy') ? t('museBridgeBusyErr') : ((r && r.error) || 'Muse check failed');
            notifyMuse(errTxt, true);
          }
          loadMuseFleet();
        }).catch(function () {
          checkingAll = false;
          if (lastMuseData) renderMusePayload(lastMuseData);
        });
      });
    }

    var btnRef = byId('btnMuseRefresh');
    if (btnRef) btnRef.addEventListener('click', loadMuseFleet);

    var btnAdd = byId('btnMuseAdd');
    if (btnAdd) {
      btnAdd.addEventListener('click', function () {
        var name = window.prompt(t('museAddNamePrompt'), '');
        if (!name || !name.trim()) return;
        var cleanName = name.trim();
        var email = cleanName.indexOf('@') >= 0
          ? cleanName
          : window.prompt(t('museAddEmailPrompt').replace('{name}', cleanName), '');
        if (email === null) email = '';
        var password = window.prompt(t('museAddPasswordPrompt').replace('{name}', cleanName), '');
        var payload = { name: cleanName };
        if (email && email.trim()) payload.email = email.trim();
        if (password && password.length > 0) payload.password = password;
        apiCall('/agent-lb/api/muse/accounts', 'POST', payload).then(function (r) {
          if (r && r.ok) {
            notifyMuse('Added ' + r.account.name + ' (' + r.account.vpnRegion + ')');
            loadMuseFleet();
          } else {
            notifyMuse((r && r.error) || 'Failed to add Muse account', true);
          }
        });
      });
    }
  }

  bindEvents();
  if (typeof registerDashboardHook === 'function') {
    registerDashboardHook('authed', function () { loadMuseFleet(); });
    registerDashboardHook('accountsUpdated', function () { loadMuseFleet(); });
    registerDashboardHook('visibility', function (state) {
      if (!state.hidden) loadMuseFleet();
    });
    registerDashboardHook('langChange', function () {
      renderLoginBanner();
      loadMuseFleet();
    });
    registerDashboardHook('logout', function () {
      if (recoveryRefreshTimer) clearTimeout(recoveryRefreshTimer);
      recoveryRefreshTimer = null;
      museFleetGeneration += 1;
      museFleetRequestPending = false;
      museFleetRefreshQueued = false;
      loginRequestSeq += 1;
      startingAccount = null;
      checkingDriveAccounts = Object.create(null);
      expandedMoreAccounts = Object.create(null);
      stopOauthPolling();
      activeOauth = null;
      activeGuided = null;
      guidedStatusText = null;
      renderLoginBanner();
      var sec = byId('museFleetSection');
      if (sec) sec.classList.add('is-hidden');
    });
  }

  return {
    loadMuseFleet: loadMuseFleet,
    getLastMuseData: function () { return lastMuseData; },
  };
})();
var loadMuseFleet = museFleetModule.loadMuseFleet;
