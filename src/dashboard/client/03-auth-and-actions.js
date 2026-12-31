/* global I18N:readonly, KEY:readonly, POLL_MS:readonly, accountDetails:readonly, agyData:readonly, agyStartLogin:readonly, agyT:readonly, currentLang:readonly, el:readonly, fmtAgo:readonly, fmtNum:readonly, lastStatus:writable, loadAgyAccounts:readonly, note:readonly, parseTs:readonly, render:readonly, routeModalClosed:readonly, routeModalOpened:readonly, selectTab:readonly, sessionFilters:readonly, setBtnIconLabel:readonly, setSessionPage:readonly, startAgyPolling:readonly, stationCanUseAgylb:readonly, statusDot:readonly, stopAgyPolling:readonly, svgIcon:readonly, switchMainTab:readonly, t:readonly, timer:writable, updateI18nDOM:readonly, workstationSetupCommand:readonly */
/* exported openAccountAccessModal */
/* exported registerDashboardHook, emitDashboardHook, lastStatusEtag, lastStatusEpoch, cachedClientKeys, setupStationPolicies, modalStationKey, modalKeyVisible, setModalKeyVisible, setSetupAgylbUserChoice, clearVolatileSecrets, saveCachedKeys, primaryAdminKey, primaryKeyMasked, apiCall, copyToClipboard, openModal, closeModal, dismissModal, registerModalDismissHandler, closeAllModals, doToggleDisabled, doRenameAccount, doRemoveAccount, doProbeAccountQuota, isQuickAccountTestRunning, runQuickAccountTest, doConsumeResetCredit, doExportAccount, doExportRedactedBackup, getSelectedAddProvider, updateAddAccountProviderUI, openAddAccountModal, openEditApiKeyModal, doSaveEditApiKey, doAddApiKey, doAddOAuth, doAddImportPath, doStartOAuth, deviceCodePollTimer, doStartDeviceCode, doCompleteOAuth, selectReloginTab, startReLogin, doStartReloginOAuth, doCompleteReloginOAuth, doSubmitReloginJson, doSubmitReloginImport, collectExpiredReloginAccounts, updateFixAllExpiredButton, startFixAllExpiredQueue, advanceReloginQueue, clearReloginQueue, isReloginQueueAdvancing, getReloginQueueToken, renderClientKeys, doAddClientKey, setCurrentQuickKey, setQuickTab, setQuickTool, updateQuickCmd, copyQuickCmd, setStationRelayPermission, selectSetupTab, updateModalCommands, openWorkstationSetup, doPullSetup, showKeybox, pollGeneration, dashboardAuthed, dashboardRole, applyDashboardRole, loadViewerUsers, poll, checkAuthAndStart */
  var revealedKeys = Object.create(null);
  var dashboardHooks = dashboardHooks || {};
  ['logout', 'authed', 'visibility', 'tabChange', 'bulkSelection', 'langChange', 'accountsUpdated', 'museUpdated', 'agyVisibility'].forEach(function (k) {
    if (!Array.isArray(dashboardHooks[k])) dashboardHooks[k] = [];
  });
  function registerDashboardHook(name, fn) {
    if (!name || typeof fn !== 'function') return;
    if (!dashboardHooks) dashboardHooks = {};
    if (!Array.isArray(dashboardHooks[name])) dashboardHooks[name] = [];
    if (dashboardHooks[name].indexOf(fn) === -1) dashboardHooks[name].push(fn);
  }
  function emitDashboardHook(name, payload) {
    if (!dashboardHooks || !Object.prototype.hasOwnProperty.call(dashboardHooks, name)) return;
    var list = dashboardHooks[name];
    if (!Array.isArray(list) || !list.length) return;
    list.slice().forEach(function (fn) {
      try { fn(payload); } catch (_e) {}
    });
  }
  var cachedClientKeys = Object.create(null);
  var setupStationPolicies = [];
  var modalStationKey = '';
  var modalKeyVisible = false;
  var setupAgylbUserChoice = null;
  // Purge credentials persisted by older versions; sessions use HttpOnly cookies
  // and revealed keys stay strictly in volatile JS memory.
  function purgeLegacyStoredKeys() {
    try { localStorage.removeItem(KEY); } catch (_e) {}
    try { localStorage.removeItem('agentlb_api_key'); } catch (_e) {}
    try { localStorage.removeItem('agent_lb_api_key'); } catch (_e) {}
    try { localStorage.removeItem('agentlb_cached_keys'); } catch (_e) {}
  }
  function clearVolatileSecrets() {
    pollGeneration++;
    if (typeof dashboardAuthed !== 'undefined') dashboardAuthed = false;
    if (typeof lastStatusEtag !== 'undefined') lastStatusEtag = null;
    if (typeof lastStatusEpoch !== 'undefined') lastStatusEpoch = null;
    if (typeof lastWorkstationsByName !== 'undefined') lastWorkstationsByName = {};
    if (typeof timer !== 'undefined' && timer) {
      clearInterval(timer);
      timer = null;
    }
    if (typeof pollAbort !== 'undefined' && pollAbort) {
      try { pollAbort.abort(); } catch (_e) {}
      pollAbort = null;
      if (typeof pollPending !== 'undefined') pollPending = false;
    }
    if (typeof stopAgyPolling === 'function') stopAgyPolling(true);
    if (typeof closeAllModals === 'function') closeAllModals({ skipRoute: true, restoreFocus: false });
    if (typeof emitDashboardHook === 'function') emitDashboardHook('logout');
    if (typeof window !== 'undefined' && typeof window.onDashboardLogout === 'function') {
      try { window.onDashboardLogout(); } catch (_e) {}
    }
    cachedClientKeys = Object.create(null);
    setupStationPolicies = [];
    revealedKeys = Object.create(null);
    primaryAdminKey = '';
    primaryKeyMasked = '';
    currentQuickKey = '';
    modalStationKey = '';
    modalKeyVisible = false;
    if (typeof quickTestTokens !== 'undefined') quickTestTokens = Object.create(null);
    if (typeof fleetTestToken !== 'undefined') fleetTestToken = null;
    var fleetBtnEl = typeof document !== 'undefined' ? document.getElementById('btnTestFleet') : null;
    if (fleetBtnEl) {
      fleetBtnEl.disabled = false;
      if (fleetBtnEl.setAttribute) fleetBtnEl.setAttribute('aria-busy', 'false');
      if (typeof setBtnIconLabel === 'function' && typeof t === 'function') setBtnIconLabel(fleetBtnEl, 'activity', t('btnTestFleet'));
    }
    purgeLegacyStoredKeys();
    ['createdClientKey', 'quickCmdText', 'clientKeysTable', 'cmdShellEnv', 'cmdVSCode', 'cmdSetupBash', 'cmdSetupPowershell', 'cmdSetupNode', 'vaultConnStatus', 'vaultSummaryBar', 'vaultCandidatesList'].forEach(function (id) {
      var node = document.getElementById(id);
      if (node) {
        node.textContent = '';
        if (node.dataset && node.dataset.fullCmd) delete node.dataset.fullCmd;
        if (node.removeAttribute) node.removeAttribute('data-full-cmd');
      }
    });
    ['inVaultSaToken', 'inVaultConnectToken', 'inVaultConnectUrl', 'inVaultNames', 'inVaultTag', 'inBrokerApiToken', 'inBrokerBaseUrl'].forEach(function (id) {
      var inp = document.getElementById(id);
      if (inp) inp.value = '';
    });
    ['chkBrokerAllowPrivate', 'chkBrokerAllowBanWriteback'].forEach(function (id) {
      var chk = document.getElementById(id);
      if (chk) chk.checked = false;
    });
    var opBinEl = document.getElementById('inVaultOpBin');
    var capBarEl = typeof document !== 'undefined' ? document.getElementById('fleetCapacityBar') : null;
    if (capBarEl) {
      capBarEl.textContent = '';
      if (capBarEl.classList) capBarEl.classList.add('is-hidden');
    }
    if (typeof lastFleetCapacity !== 'undefined') lastFleetCapacity = null;
    if (opBinEl) opBinEl.value = 'op';
    var privChk = document.getElementById('chkVaultAllowPrivate');
    if (privChk) privChk.checked = false;
    var summaryBarEl = document.getElementById('vaultSummaryBar');
    if (summaryBarEl) summaryBarEl.classList.add('is-hidden');
    var vStatusBadge = document.getElementById('vaultStatusBadge');
    if (vStatusBadge && typeof t === 'function') {
      vStatusBadge.textContent = t('vaultStatusUnconfigured');
      vStatusBadge.className = 'badge';
    }
    var vCliBadge = document.getElementById('vaultCliBadge');
    if (vCliBadge && typeof t === 'function') {
      vCliBadge.textContent = t('vaultCliUnknown');
      vCliBadge.className = 'badge';
    }
    if (typeof cachedVaultConfig !== 'undefined') cachedVaultConfig = null;
    if (typeof cachedVaultCli !== 'undefined') cachedVaultCli = null;
    if (typeof cachedVaultReport !== 'undefined') cachedVaultReport = null;
    if (typeof vaultScanBusy !== 'undefined') vaultScanBusy = false;
    if (typeof cachedBrokerConfig !== 'undefined') cachedBrokerConfig = null;
    if (typeof cachedBrokerReport !== 'undefined') cachedBrokerReport = null;
    if (typeof brokerBusy !== 'undefined') brokerBusy = false;
    ['brokerConnStatus', 'brokerSummaryBar', 'brokerCandidatesList'].forEach(function (id) {
      var node = document.getElementById(id);
      if (node) node.textContent = '';
    });
    var brokerSum = document.getElementById('brokerSummaryBar');
    if (brokerSum && brokerSum.classList) brokerSum.classList.add('is-hidden');
    var brokerBadge = document.getElementById('brokerStatusBadge');
    if (brokerBadge && typeof t === 'function') {
      brokerBadge.textContent = t('brokerStatusUnconfigured');
      brokerBadge.className = 'badge';
    }
  }
  function saveCachedKeys() {
    purgeLegacyStoredKeys();
  }
  saveCachedKeys();
  var primaryAdminKey = '';
  var primaryKeyMasked = '';
  var pendingOAuthState = null;

  function apiCall(url, method, body, signal) {
    var generation = pollGeneration;
    var headers = {
      'content-type': 'application/json',
    };
    var init = {
      method: method || 'GET',
      credentials: 'same-origin',
      headers: headers,
    };
    if (signal) init.signal = signal;
    if (body != null) init.body = JSON.stringify(body);
    return fetch(url, init).then(function (res) {
      if (generation !== pollGeneration) return null;
      if (res.status === 401 || res.status === 403) {
        if (typeof clearVolatileSecrets === 'function') clearVolatileSecrets();
        else if (typeof purgeLegacyStoredKeys === 'function') purgeLegacyStoredKeys();
        showKeybox(currentLang === 'pl' ? 'Wymagana autoryzacja administracyjna. Zaloguj się ponownie.' : 'Administrative authorization required. Please log in again.');
        return null;
      }
      var statusCode = res.status;
      return res.json().then(function (data) {
        if (data && typeof data === 'object' && data.status === undefined && statusCode >= 400) {
          data.status = statusCode;
        }
        return data;
      }).catch(function () {
        return { ok: false, status: statusCode, error: 'status ' + statusCode };
      });
    }).then(function (body) { return generation === pollGeneration ? body : null; });
  }

  function copyToClipboard(text, label) {
    function notifySuccess() {
      var msg = currentLang === 'pl'
        ? ('Skopiowano do schowka: ' + (label || 'tekst'))
        : ((label || 'Text') + ' copied to clipboard');
      note('ok', msg);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        notifySuccess();
      }).catch(function () {
        fallbackCopy(text, label);
      });
    } else {
      fallbackCopy(text, label);
    }
  }

  function revealPrimaryAdminKey() {
    if (primaryAdminKey) return Promise.resolve(primaryAdminKey);
    return apiCall('/agent-lb/api/keys/reveal', 'POST', { name: '__primary__' })
      .then(function (rev) {
        if (rev && rev.ok && rev.key) {
          primaryAdminKey = rev.key;
          return rev.key;
        }
        return null;
      })
      .catch(function () { return null; });
  }

  function fallbackCopy(text, label) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      var msg = currentLang === 'pl'
        ? ('Skopiowano do schowka: ' + (label || 'tekst'))
        : ((label || 'Text') + ' copied to clipboard');
      note('ok', msg);
    } catch (e) {
      note('error', (currentLang === 'pl' ? 'Nie udało się skopiować: ' : 'Could not copy to clipboard: ') + e.message);
    }
    document.body.removeChild(ta);
  }

  var MANAGED_MODAL_IDS = [
    'modalAccountUsage',
    'modalFleetUsage',
    'modalTestChat',
    'modalAddAccount',
    'modalRelogin',
    'modalAgyLogin',
    'modalAddClientKey',
    'modalBulkConfirm',
    'modalEditApiKey',
    'modalAccountAccess',
    'modalClientGroup',
  ];
  var FOCUSABLE_SELECTOR = 'a[href], area[href], button:not([disabled]):not([hidden]), input:not([disabled]):not([type="hidden"]):not([hidden]), select:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden]), summary, [tabindex]:not([tabindex="-1"]):not([hidden])';
  var openModalStack = [];
  var modalDismissHandlers = Object.create(null);
  var closingModalIds = Object.create(null);
  var modalSavedBodyOverflow = '';

  function registerModalDismissHandler(id, handler) {
    if (!id || typeof handler !== 'function') return;
    modalDismissHandlers[id] = handler;
  }

  function findModalStackIndex(id) {
    for (var i = 0; i < openModalStack.length; i++) {
      if (openModalStack[i].id === id) return i;
    }
    return -1;
  }

  function isModalVisibleEl(node, stopAt) {
    if (!node) return false;
    var cur = node;
    while (cur && cur !== stopAt && cur !== document && cur !== document.documentElement) {
      if (cur.hidden) return false;
      if (cur.classList && cur.classList.contains('is-hidden')) return false;
      if (cur.style && cur.style.display === 'none') return false;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          var cs = window.getComputedStyle(cur);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
        } catch (_e) {}
      }
      cur = cur.parentElement || cur.parentNode;
    }
    if (typeof node.getClientRects === 'function') {
      try {
        if (node.getClientRects().length === 0) return false;
      } catch (_e) {}
    }
    return true;
  }

  function getModalDialogEl(backdrop) {
    if (!backdrop) return null;
    if (typeof backdrop.querySelector === 'function') {
      return backdrop.querySelector('[role="dialog"]') || backdrop;
    }
    return backdrop;
  }

  function getFocusableInModal(dialog) {
    if (!dialog || typeof dialog.querySelectorAll !== 'function') return [];
    var candidates = Array.prototype.slice.call(dialog.querySelectorAll(FOCUSABLE_SELECTOR));
    return candidates.filter(function (node) {
      return isModalVisibleEl(node, dialog);
    });
  }

  function focusModalSafely(node) {
    if (!node || typeof node.focus !== 'function') return false;
    try {
      node.focus();
      return true;
    } catch (_e) {
      return false;
    }
  }

  function focusInitialInModal(backdrop, options) {
    var dialog = getModalDialogEl(backdrop);
    if (!dialog) return;
    var target = null;
    var initFocus = options && options.initialFocus;
    if (typeof initFocus === 'string' && initFocus && typeof dialog.querySelector === 'function') {
      var matched = dialog.querySelector(initFocus);
      if (matched && isModalVisibleEl(matched, dialog)) target = matched;
    } else if (initFocus && typeof initFocus.focus === 'function') {
      if ((!dialog.contains || dialog.contains(initFocus)) && isModalVisibleEl(initFocus, dialog)) {
        target = initFocus;
      }
    }
    if (!target) {
      var focusables = getFocusableInModal(dialog);
      target = focusables.length > 0 ? focusables[0] : dialog;
    }
    focusModalSafely(target);
  }

  function restoreOpenerFocus(entry) {
    if (openModalStack.length > 0) {
      var topEntry = openModalStack[openModalStack.length - 1];
      var topBackdrop = topEntry ? document.getElementById(topEntry.id) : null;
      if (topBackdrop) {
        focusInitialInModal(topBackdrop, null);
        return;
      }
    }
    if (entry && entry.opener && entry.opener !== document.body && entry.opener !== document.documentElement) {
      var connected = 'isConnected' in entry.opener ? entry.opener.isConnected : true;
      if (connected && typeof entry.opener.focus === 'function' && isModalVisibleEl(entry.opener, document.body)) {
        if (focusModalSafely(entry.opener)) return;
      }
    }
    if (entry && entry.openerId) {
      var byId = document.getElementById(entry.openerId);
      if (byId && isModalVisibleEl(byId, document.body)) {
        if (focusModalSafely(byId)) return;
      }
    }
    if (entry && entry.openerAccount && typeof document.querySelectorAll === 'function') {
      var cards = Array.prototype.slice.call(document.querySelectorAll('.card[data-account-name]'));
      for (var i = 0; i < cards.length; i++) {
        var card = cards[i];
        if (card && card.dataset && card.dataset.accountName === entry.openerAccount) {
          var cardBtn = null;
          if (typeof card.querySelector === 'function') {
            if (entry.openerSelector) {
              cardBtn = card.querySelector(entry.openerSelector);
            }
            if (!cardBtn) {
              cardBtn = card.querySelector('.account-details-trigger') || card.querySelector('button:not([disabled])');
            }
          }
          if (cardBtn && isModalVisibleEl(cardBtn, document.body)) {
            if (focusModalSafely(cardBtn)) return;
          }
          break;
        }
      }
    }
    if (typeof document.querySelector === 'function') {
      var activeTab = document.querySelector('#mainNavTabs .main-nav-tab.active');
      if (activeTab && isModalVisibleEl(activeTab, document.body)) {
        focusModalSafely(activeTab);
      }
    }
  }

  function openModal(id, optsOrTrigger) {
    var m = document.getElementById(id);
    if (!m) {
      if (typeof routeModalOpened === 'function') routeModalOpened(id);
      return;
    }
    var isTriggerEl = !!(optsOrTrigger && typeof optsOrTrigger.focus === 'function');
    var options = (!isTriggerEl && optsOrTrigger && typeof optsOrTrigger === 'object') ? optsOrTrigger : {};
    var existingIdx = findModalStackIndex(id);
    if (existingIdx === -1) {
      if (openModalStack.length === 0 && document.body && document.body.style) {
        modalSavedBodyOverflow = document.body.style.overflow || '';
        document.body.style.overflow = 'hidden';
      }
      var opener = isTriggerEl
        ? optsOrTrigger
        : ((options.opener && typeof options.opener.focus === 'function')
          ? options.opener
          : (typeof document !== 'undefined' ? document.activeElement : null));
      var openerId = (opener && opener.id) ? String(opener.id) : '';
      var openerCard = (opener && typeof opener.closest === 'function') ? opener.closest('.card') : null;
      var openerAccount = (openerCard && openerCard.dataset && openerCard.dataset.accountName)
        ? String(openerCard.dataset.accountName)
        : '';
      var openerSelector = '';
      if (openerCard && opener && opener.classList) {
        if (opener.classList.contains('btn-usage-chip')) {
          openerSelector = '.btn-usage-chip';
        } else if (opener.classList.contains('account-details-trigger')) {
          openerSelector = '.account-details-trigger';
        }
      }
      openModalStack.push({
        id: id,
        opener: opener || null,
        openerId: openerId,
        openerAccount: openerAccount,
        openerSelector: openerSelector,
      });
    } else {
      var existingEntry = openModalStack.splice(existingIdx, 1)[0];
      openModalStack.push(existingEntry);
    }
    if (m.classList) m.classList.remove('is-hidden');
    m.style.display = 'flex';
    if (typeof routeModalOpened === 'function') routeModalOpened(id);
    focusInitialInModal(m, options);
  }

  function closeModal(id, opts) {
    var options = (opts && typeof opts === 'object') ? opts : {};
    var m = document.getElementById(id);
    if (!m || closingModalIds[id]) return;
    var stackIdx = findModalStackIndex(id);
    var isShown = stackIdx !== -1 || (m.style.display !== 'none' && !(m.classList && m.classList.contains('is-hidden')));
    if (!isShown) return;
    closingModalIds[id] = true;
    var entry = null;
    try {
      if (stackIdx !== -1) {
        entry = openModalStack.splice(stackIdx, 1)[0];
      }
      if (m.classList) m.classList.add('is-hidden');
      m.style.display = 'none';
      if (openModalStack.length === 0 && document.body && document.body.style) {
        document.body.style.overflow = modalSavedBodyOverflow;
      }
      if (!options.skipOnClose && typeof modalDismissHandlers[id] === 'function') {
        modalDismissHandlers[id](options);
      }
      if (!options.skipRoute && typeof routeModalClosed === 'function') {
        routeModalClosed(id);
      }
      if (options.restoreFocus !== false) {
        restoreOpenerFocus(entry);
      }
    } finally {
      delete closingModalIds[id];
    }
  }

  function dismissModal(id, opts) {
    if (!id || closingModalIds[id]) return;
    if (typeof modalDismissHandlers[id] === 'function') {
      modalDismissHandlers[id](opts);
      var m = document.getElementById(id);
      var stillOpen = findModalStackIndex(id) !== -1 ||
        !!(m && m.style.display !== 'none' && !(m.classList && m.classList.contains('is-hidden')));
      if (stillOpen) {
        closeModal(id, Object.assign({ skipOnClose: true }, opts || {}));
      }
      return;
    }
    closeModal(id, opts);
  }

  function closeAllModals(opts) {
    if (typeof document === 'undefined') return;
    var ids = [];
    for (var i = openModalStack.length - 1; i >= 0; i--) {
      var sid = openModalStack[i] && openModalStack[i].id;
      if (sid && ids.indexOf(sid) === -1) ids.push(sid);
    }
    MANAGED_MODAL_IDS.forEach(function (mid) {
      if (ids.indexOf(mid) !== -1) return;
      var node = document.getElementById(mid);
      if (node && node.style.display !== 'none' && !(node.classList && node.classList.contains('is-hidden'))) {
        ids.push(mid);
      }
    });
    var closeOpts = Object.assign({ skipRoute: true, restoreFocus: false }, opts || {});
    ids.forEach(function (mid) {
      closeModal(mid, closeOpts);
    });
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', function (e) {
      if (!openModalStack.length) return;
      var detailsBackdrop = document.getElementById('accountDetailsBackdrop');
      if (detailsBackdrop && !detailsBackdrop.hidden) return;
      var top = openModalStack[openModalStack.length - 1];
      if (!top) return;
      var backdrop = document.getElementById(top.id);
      if (!backdrop || backdrop.style.display === 'none' || (backdrop.classList && backdrop.classList.contains('is-hidden'))) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dismissModal(top.id);
        return;
      }
      if (e.key === 'Tab') {
        var dialog = getModalDialogEl(backdrop);
        if (!dialog) return;
        var focusables = getFocusableInModal(dialog);
        if (!focusables.length) {
          e.preventDefault();
          focusModalSafely(dialog);
          return;
        }
        var first = focusables[0];
        var last = focusables[focusables.length - 1];
        var active = document.activeElement;
        if (!dialog.contains || !dialog.contains(active)) {
          e.preventDefault();
          focusModalSafely(e.shiftKey ? last : first);
          return;
        }
        if (e.shiftKey && (active === first || active === dialog)) {
          e.preventDefault();
          focusModalSafely(last);
        } else if (!e.shiftKey && (active === last || active === dialog)) {
          e.preventDefault();
          focusModalSafely(first);
        }
      }
    });

    MANAGED_MODAL_IDS.forEach(function (modalId) {
      var backdrop = document.getElementById(modalId);
      if (backdrop && typeof backdrop.addEventListener === 'function') {
        backdrop.addEventListener('click', function (e) {
          if (e.target === backdrop) dismissModal(modalId);
        });
      }
    });
  }

  function doProbeAccountQuota(accountTarget, accountName, btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = t('quotaProbeChecking');
    }
    apiCall('/agent-lb/api/accounts/probe-single', 'POST', { account: accountTarget })
      .then(function (res) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = t('badgeCheckQuota');
        }
        if (!res) return;
        if (res.ok) {
          var txt = (res.quota && res.quota.backend && res.quota.backend.text) || 'OK';
          note('ok', t('quotaProbeOk', { name: accountName || accountTarget, text: txt }));
          poll();
        } else {
          note('error', t('quotaProbeErr', { name: accountName || accountTarget, error: res.error || 'HTTP error' }));
        }
      })
      .catch(function (e) {
        if (btn) {
          btn.disabled = false;
          btn.textContent = t('badgeCheckQuota');
        }
        note('error', t('quotaProbeErr', { name: accountName || accountTarget, error: (e && e.message) || 'network error' }));
      });
  }

  function doToggleDisabled(name, currentDisabled, btn) {
    btn.disabled = true;
    apiCall('/agent-lb/api/accounts/toggle', 'POST', { id: name, account: name, disabled: !currentDisabled })
      .then(function (res) {
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Konto "' + name + '" ' + (res.disabled ? 'wyłączone' : 'włączone')) : ('Account "' + name + '" ' + (res.disabled ? 'disabled' : 'enabled')));
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd przełączania: ' : 'Toggle error: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
          btn.disabled = false;
        }
      })
      .catch(function (e) {
        note('error', 'Błąd: ' + e.message);
        btn.disabled = false;
      });
  }

  function doRenameAccount(oldName) {
    var input = prompt(currentLang === 'pl' ? ('Podaj nową nazwę dla konta "' + oldName + '":') : ('Enter new name for account "' + oldName + '":'), oldName);
    if (input == null) return;
    var newName = input.trim();
    if (!newName || newName === oldName) return;
    apiCall('/agent-lb/api/accounts/rename', 'POST', { oldName: oldName, newName: newName })
      .then(function (res) {
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Zmieniono nazwę konta z "' + oldName + '" na "' + res.newName + '"') : ('Renamed account from "' + oldName + '" to "' + res.newName + '"'));
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd zmiany nazwy: ' : 'Error renaming account: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        note('error', 'Błąd: ' + e.message);
      });
  }

  function doRemoveAccount(targetId, displayName, btn) {
    var nameToAsk = displayName || targetId;
    if (!confirm(currentLang === 'pl' ? ('Czy na pewno chcesz usunąć konto "' + nameToAsk + '" z konfiguracji Agent LB?') : ('Are you sure you want to remove account "' + nameToAsk + '" from Agent LB config?'))) return;
    if (btn) btn.disabled = true;
    apiCall('/agent-lb/api/accounts/remove', 'POST', { id: targetId, name: nameToAsk, account: nameToAsk })
      .then(function (res) {
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Usunięto konto "' + nameToAsk + '"') : ('Removed account "' + nameToAsk + '"'));
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd usuwania konta: ' : 'Error removing account: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
          if (btn) btn.disabled = false;
        }
      })
      .catch(function (e) {
        note('error', 'Błąd: ' + e.message);
        if (btn) btn.disabled = false;
      });
  }

  var quickTestTokens = Object.create(null);
  function isQuickAccountTestRunning(name) {
    return Boolean(name && quickTestTokens[name]);
  }
  function runQuickAccountTest(name, provider, btn, defaultModelOverride) {
    if (quickTestTokens[name]) return Promise.resolve();
    var generation = typeof pollGeneration !== 'undefined' ? pollGeneration : 0;
    var token = { name: name };
    var authFailed = false;
    quickTestTokens[name] = token;
    function isStaleSession() {
      return (typeof pollGeneration !== 'undefined' && generation !== pollGeneration)
        || (typeof dashboardAuthed !== 'undefined' && !dashboardAuthed);
    }
    if (btn) {
      btn.disabled = true;
      if (btn.setAttribute) btn.setAttribute('aria-busy', 'true');
      btn.textContent = '';
      btn.appendChild(svgIcon('clock', 'ico-sm'));
      btn.appendChild(document.createTextNode('...'));
    }
    var model = (typeof defaultModelOverride === 'string' && defaultModelOverride.trim())
      ? defaultModelOverride.trim()
      : (provider === 'grok' ? '' : (provider === 'codex' ? 'gpt-5.6-sol' : 'claude-haiku-4-5-20251001'));
    note('ok', currentLang === 'pl' ? ('Odświeżanie sald i testowanie konta "' + name + '"...') : ('Refreshing quotas and testing account "' + name + '"...'));

    function callPost(url, body) {
      try { return Promise.resolve(apiCall(url, 'POST', body)); } catch (err) { return Promise.reject(err); }
    }

    var probePromise = callPost('/agent-lb/api/accounts/probe-single', { account: name }).then(function (res) {
      if (!res) return { ok: false, authFailed: true };
      if (res.ok) return { ok: true };
      return { ok: false, error: res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error') };
    }).catch(function (e) {
      return { ok: false, error: (e && e.message) || (currentLang === 'pl' ? 'błąd sieci' : 'network error') };
    });

    return probePromise.then(function (probeRes) {
      if (probeRes.authFailed) {
        authFailed = true;
        return;
      }
      if (isStaleSession()) return;

      return callPost('/api/test/chat', {
        provider: provider,
        account: name,
        model: model,
        message: currentLang === 'pl' ? 'Ping test konta. Odpowiedz jednym słowem "OK".' : 'Ping test for account. Reply with single word "OK".'
      }).then(function (res) {
        if (isStaleSession()) return;
        if (!res) {
          authFailed = true;
          return;
        }
        if (res.ok) {
          if (btn && btn.isConnected !== false) {
            btn.textContent = '';
            btn.appendChild(statusDot('ok'));
            btn.appendChild(document.createTextNode('OK (' + (res.durationMs || 0) + 'ms)'));
            btn.className = 'btn btn-xs btn-success';
          }
          if (probeRes.ok) {
            note('ok', currentLang === 'pl'
              ? ('Konto "' + name + '" działa poprawnie! Odświeżono salda i limity · czas: ' + (res.durationMs || 0) + 'ms · model: ' + (res.model || model))
              : ('Account "' + name + '" is healthy! Quotas refreshed · time: ' + (res.durationMs || 0) + 'ms · model: ' + (res.model || model)));
          } else {
            note('warn', currentLang === 'pl'
              ? ('Konto "' + name + '" działa (' + (res.durationMs || 0) + 'ms), ale odświeżanie sald zwróciło błąd: ' + probeRes.error)
              : ('Account "' + name + '" responded (' + (res.durationMs || 0) + 'ms), but quota refresh failed: ' + probeRes.error));
          }
        } else {
          if (btn && btn.isConnected !== false) {
            btn.textContent = '';
            btn.appendChild(statusDot('bad'));
            btn.appendChild(document.createTextNode(currentLang === 'pl' ? 'Błąd' : 'Error'));
            btn.className = 'btn btn-xs btn-error';
          }
          var testErr = res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error');
          var errMsg = (currentLang === 'pl' ? ('Konto "' + name + '" zwróciło błąd: ') : ('Account "' + name + '" returned error: ')) + testErr
            + (probeRes.ok ? '' : (currentLang === 'pl' ? (' · Salda: ' + probeRes.error) : (' · Quotas: ' + probeRes.error)));
          note('error', errMsg);
        }
      }).catch(function (e) {
        if (isStaleSession()) return;
        if (btn && btn.isConnected !== false) {
          btn.textContent = '';
          btn.appendChild(statusDot('bad'));
          btn.appendChild(document.createTextNode(currentLang === 'pl' ? 'Błąd' : 'Error'));
          btn.className = 'btn btn-xs btn-error';
        }
        note('error', (currentLang === 'pl' ? 'Błąd sieci podczas testowania konta: ' : 'Network error testing account: ') + (e && e.message ? e.message : 'error'));
      });
    }).finally(function () {
      var isCurrent = quickTestTokens[name] === token;
      if (isCurrent) delete quickTestTokens[name];
      if (isStaleSession() || authFailed) {
        if (isCurrent && btn && btn.isConnected !== false) {
          btn.disabled = false;
          if (btn.setAttribute) btn.setAttribute('aria-busy', 'false');
        }
        return;
      }
      if (btn && btn.isConnected !== false && isCurrent) {
        if (btn.setAttribute) btn.setAttribute('aria-busy', 'false');
        setTimeout(function () {
          if (btn && btn.isConnected !== false && !quickTestTokens[name]) {
            btn.disabled = false;
            btn.textContent = '';
            btn.appendChild(svgIcon('zap', 'ico-sm'));
            btn.appendChild(document.createTextNode(t('btnQuickTest')));
            btn.className = 'btn btn-xs btn-outline';
          }
        }, 6000);
      } else if (isCurrent && typeof render === 'function' && typeof lastStatus !== 'undefined' && lastStatus) {
        render(lastStatus);
      }
      poll();
    });
  }

  function doConsumeResetCredit(name, btn) {
    if (!confirm(currentLang === 'pl' ? ('UWAGA: Czy na pewno chcesz zużyć 1 kredyt resetu OpenAI dla konta "' + name + '"?\n\nSpowoduje to natychmiastowe wyzerowanie okna 5h (blokady limitu) w ChatGPT. Ta operacja jest nieodwracalna.') : ('WARNING: Are you sure you want to consume 1 OpenAI reset credit for account "' + name + '"?\n\nThis will immediately clear the 5h limit window in ChatGPT. This action is irreversible.'))) return;
    if (btn) btn.disabled = true;

    note('ok', currentLang === 'pl' ? 'Wysyłanie żądania resetu limitu do OpenAI...' : 'Sending reset request to OpenAI...');
    apiCall('/agent-lb/api/accounts/consume-reset-credit', 'POST', { account: name })
      .then(function (res) {
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Pomyślnie zresetowano limit 5h dla konta "' + name + '"!') : ('Successfully reset 5h limit for account "' + name + '"!'));
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd resetowania: ' : 'Reset error: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        note('error', 'Błąd: ' + e.message);
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function doExportAccount(name) {
    var url = '/agent-lb/api/accounts/export?account=' + encodeURIComponent(name);
    fetch(url, { credentials: 'same-origin' })
      .then(function (res) {
        if (!res.ok) throw new Error('Status ' + res.status);
        return res.blob();
      })
      .then(function (blob) {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name + '-export.json';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(a.href);
        note('ok', currentLang === 'pl' ? ('Wyeksportowano konto "' + name + '"') : ('Exported account "' + name + '"'));
      })
      .catch(function (e) {
        note('error', (currentLang === 'pl' ? 'Błąd eksportu: ' : 'Export error: ') + e.message);
      });
  }

  function doExportRedactedBackup(btn) {
    if (btn) btn.disabled = true;
    return fetch('/agent-lb/api/system/backup', {
      credentials: 'same-origin',
    })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.blob();
      })
      .then(function (blob) {
        var stamp = new Date().toISOString().slice(0, 10);
        var blobUrl = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = blobUrl;
        a.download = 'agent-lb-backup-' + stamp + '.json';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 1000);
        note('ok', t('backupExportOk'));
      })
      .catch(function (e) {
        note('error', t('backupExportErr') + e.message);
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  var fleetTestToken = null;
  function doTestFleet(btn) {
    if (fleetTestToken) return Promise.resolve();
    var generation = typeof pollGeneration !== 'undefined' ? pollGeneration : 0;
    var token = {};
    fleetTestToken = token;
    function isStaleSession() {
      return (typeof pollGeneration !== 'undefined' && generation !== pollGeneration)
        || (typeof dashboardAuthed !== 'undefined' && !dashboardAuthed);
    }
    if (btn) {
      btn.disabled = true;
      if (btn.setAttribute) btn.setAttribute('aria-busy', 'true');
      setBtnIconLabel(btn, 'clock', currentLang === 'pl' ? 'Diagnozowanie...' : 'Diagnosing...');
    }
    note('ok', currentLang === 'pl'
      ? 'Odświeżanie sald i diagnostyka floty (weryfikacja wszystkich kont)...'
      : 'Refreshing quotas and running fleet diagnostics (verifying all accounts)...');

    function callPost(url, body) {
      try { return Promise.resolve(apiCall(url, 'POST', body)); } catch (err) { return Promise.reject(err); }
    }

    var probePromise = callPost('/agent-lb/probe').then(function (res) {
      if (!res) return { ok: false, authFailed: true };
      if (res.ok || res.status === 501) return { ok: true, unsupported: res.status === 501 };
      return { ok: false, error: res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error') };
    }).catch(function (e) {
      return { ok: false, error: (e && e.message) || (currentLang === 'pl' ? 'błąd sieci' : 'network error') };
    });

    var hasAgy = typeof agyData !== 'undefined' && agyData && agyData.enabled !== false && Array.isArray(agyData.accounts) && agyData.accounts.length > 0;
    var agyPromise = hasAgy
      ? callPost('/agent-lb/api/agy/accounts/check', {}).then(function (res) {
        if (!res) return { ok: false, authFailed: true, ran: true };
        if (res.ok) return { ok: true, ran: true, failed: !!res.failed };
        var isBusy = !!(res.busy || res.status === 409);
        return { ok: false, ran: true, busy: isBusy, error: res.error || (isBusy ? 'busy' : 'error') };
      }).catch(function () {
        return { ok: false, ran: true, error: currentLang === 'pl' ? 'błąd sieci' : 'network error' };
      })
      : Promise.resolve({ ok: true, ran: false });

    return Promise.all([probePromise, agyPromise]).then(function (phase1) {
      var probeRes = phase1[0];
      var agyRes = phase1[1];
      if (probeRes.authFailed || agyRes.authFailed || isStaleSession()) return;

      return callPost('/agent-lb/api/health-check/run', { force: true }).then(function (res) {
        if (isStaleSession() || !res) return;
        if (res.ok === false) {
          var errParts = [(currentLang === 'pl' ? 'Błąd podczas diagnostyki floty: ' : 'Error during fleet diagnostics: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error'))];
          if (!probeRes.ok) errParts.push((currentLang === 'pl' ? 'Salda: ' : 'Quotas: ') + probeRes.error);
          if (agyRes.ran && (!agyRes.ok || agyRes.failed)) {
            errParts.push(agyRes.busy
              ? (currentLang === 'pl' ? 'AGY: inne sprawdzenie już trwa' : 'AGY: another check already running')
              : (currentLang === 'pl' ? 'AGY: błędy sprawdzenia' : 'AGY: check errors'));
          }
          note('error', errParts.join(' · '));
          poll();
          if (agyRes.ran && typeof loadAgyAccounts === 'function') loadAgyAccounts();
          return;
        }
        var sum = res.summary || {};
        var parts = [];
        parts.push(currentLang === 'pl'
          ? ('Zakończono diagnostykę: ' + (sum.ok || 0) + ' sprawnych, ' + (sum.errors || 0) + ' z błędami, ' + (sum.skipped || 0) + ' pominiętych, zużyto łącznie ' + (sum.tokensUsed || 0) + ' tokenów.')
          : ('Diagnostics finished: ' + (sum.ok || 0) + ' healthy, ' + (sum.errors || 0) + ' errors, ' + (sum.skipped || 0) + ' skipped, ' + (sum.tokensUsed || 0) + ' tokens used.'));
        if (!probeRes.ok) {
          parts.push((currentLang === 'pl' ? 'Salda: ' : 'Quotas: ') + probeRes.error);
        }
        if (agyRes.ran && (!agyRes.ok || agyRes.failed)) {
          parts.push(agyRes.busy
            ? (currentLang === 'pl' ? 'AGY: inne sprawdzenie już trwa' : 'AGY: another check already running')
            : (currentLang === 'pl' ? 'AGY: błędy sprawdzenia' : 'AGY: check errors'));
        }
        var hasWarn = (sum.errors > 0) || !probeRes.ok || (agyRes.ran && (!agyRes.ok || agyRes.failed));
        note(hasWarn ? 'warn' : 'ok', parts.join(' · '));
        poll();
        if (agyRes.ran && typeof loadAgyAccounts === 'function') loadAgyAccounts();
      }).catch(function (e) {
        if (isStaleSession()) return;
        note('error', (currentLang === 'pl' ? 'Błąd podczas diagnostyki floty: ' : 'Error during fleet diagnostics: ') + (e && e.message ? e.message : 'error'));
        if (agyRes.ran && typeof loadAgyAccounts === 'function') loadAgyAccounts();
      });
    }).finally(function () {
      var isCurrent = fleetTestToken === token;
      if (isCurrent) fleetTestToken = null;
      if (btn && isCurrent) {
        btn.disabled = false;
        if (btn.setAttribute) btn.setAttribute('aria-busy', 'false');
        setBtnIconLabel(btn, 'activity', t('btnTestFleet'));
      }
    });
  }

  function doReloadFleet(btn) {

    if (btn) btn.disabled = true;
    apiCall('/agent-lb/reload', 'POST')
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Przeładowano flotę kont z dysku (' + (res.added || 0) + ' nowych kont)') : ('Reloaded account fleet from disk (' + (res.added || 0) + ' new accounts)'));
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd przeładowania: ' : 'Reload error: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        note('error', 'Błąd przeładowania: ' + e.message);
      });
  }

  function doRebootServer(btn) {
    var confirmMsg = (I18N[currentLang] && I18N[currentLang].rebootConfirm) || 'Czy na pewno chcesz zrestartować aplikację Agent-LB i wszystkie jej procesy?';
    if (!confirm(confirmMsg)) return;

    if (btn) btn.disabled = true;
    note('ok', (I18N[currentLang] && I18N[currentLang].rebootInitiated) || 'Inicjalizacja restartu... Ponowne łączenie...');

    apiCall('/agent-lb/api/system/reboot', 'POST', {})
      .then(function () {
        waitForServerReboot();
      })
      .catch(function () {
        waitForServerReboot();
      });
  }

  function waitForServerReboot() {
    var attempts = 0;
    var maxAttempts = 35;
    var overlay = el('div', 'reboot-overlay');
    overlay.id = 'rebootOverlay';
    var card = el('div', 'reboot-card');
    var rIcon = el('div', 'reboot-icon');
    rIcon.appendChild(svgIcon('power', 'ico-lg'));
    card.appendChild(rIcon);
    card.appendChild(el('div', 'reboot-title', 'Restartowanie Agent-LB...'));
    var sub = el('div', 'reboot-sub', 'Zatrzymywanie i ponowne uruchamianie procesów...');
    sub.id = 'rebootCountdown';
    card.appendChild(sub);
    card.appendChild(el('div', 'reboot-status', 'status: oczekiwanie na serwer...'));
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    setTimeout(function () {
      var checkTimer = setInterval(function () {
        attempts++;
        var elCd = document.getElementById('rebootCountdown');
        if (elCd) elCd.textContent = 'Próba ponownego połączenia (' + attempts + '/' + maxAttempts + ')...';

        fetch('/ready?t=' + Date.now(), { method: 'GET', cache: 'no-cache' })
          .then(function (r) {
            if (r.ok || r.status === 200 || r.status === 401 || r.status === 403) {
              clearInterval(checkTimer);
              if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
              note('ok', (I18N[currentLang] && I18N[currentLang].rebootSuccess) || 'Serwer Agent-LB został pomyślnie zrestartowany.');
              var btn = document.getElementById('btnRebootServer');
              if (btn) btn.disabled = false;
              poll();
            }
          })
          .catch(function () {
            if (attempts >= maxAttempts) {
              clearInterval(checkTimer);
              if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
              note('warn', 'Restart trwa dłużej niż zwykle. Odśwież stronę, aby sprawdzić stan.');
              var btn = document.getElementById('btnRebootServer');
              if (btn) btn.disabled = false;
            }
          });
      }, 1000);
    }, 1500);
  }

  function getSelectedAddProvider() {
    var grokRadio = document.getElementById('radioProvGrok');
    if (grokRadio && grokRadio.checked) return 'grok';
    var mwapiRadio = document.getElementById('radioProvMwapi');
    if (mwapiRadio && mwapiRadio.checked) return 'mwapi';
    var miraiapiRadio = document.getElementById('radioProvMiraiapi');
    if (miraiapiRadio && miraiapiRadio.checked) return 'miraiapi';
    var codexRadio = document.getElementById('radioProvCodex');
    return (codexRadio && codexRadio.checked) ? 'codex' : 'anthropic';
  }

  function resetAddApiKeyForm() {
    var ids = ['inApiKey', 'inApiKeyName', 'inApiKeyUpstream', 'inApiKeyDefaultModel', 'inApiKeyQuotaUrl'];
    ids.forEach(function (id) {
      var node = document.getElementById(id);
      if (node) {
        node.value = '';
        delete node.dataset.presetValue;
      }
    });
    var prioEl = document.getElementById('inApiKeyPrio');
    if (prioEl) prioEl.value = '0';
    var protoEl = document.getElementById('selApiKeyProtocol');
    if (protoEl) protoEl.value = 'anthropic';
    var mapAllEl = document.getElementById('chkApiKeyMapAll');
    if (mapAllEl) mapAllEl.checked = false;
    var presetSel = document.getElementById('selApiKeyPreset');
    if (presetSel) presetSel.value = '';
    var allowPrivEl = document.getElementById('chkApiKeyAllowPrivate');
    if (allowPrivEl) allowPrivEl.checked = false;
  }

  var BYOK_UI_PRESETS = {
    mwapi: { provider: 'anthropic', upstream: 'https://api.mwapi.dev', quotaUrl: 'https://api.mwapi.dev/usage', authMode: 'bearer', defaultModel: 'claude-sonnet-5', isLocal: false },
    miraiapi: { provider: 'anthropic', upstream: 'https://api.miraiapi.com', quotaUrl: 'https://miraiapi.com/usage/', authMode: 'bearer', defaultModel: 'deepseek-v4.1-flash-1214', isLocal: false },
    openrouter: { provider: 'codex', upstream: 'https://openrouter.ai/api', quotaUrl: 'https://openrouter.ai/credits', authMode: 'bearer', defaultModel: 'anthropic/claude-sonnet-4', isLocal: false },
    deepseek: { provider: 'anthropic', upstream: 'https://api.deepseek.com/anthropic', quotaUrl: 'https://platform.deepseek.com/usage', authMode: 'bearer', defaultModel: 'deepseek-chat', isLocal: false },
    groq: { provider: 'codex', upstream: 'https://api.groq.com/openai', quotaUrl: '', authMode: 'bearer', defaultModel: 'llama-3.3-70b-versatile', isLocal: false },
    cerebras: { provider: 'codex', upstream: 'https://api.cerebras.ai', quotaUrl: '', authMode: 'bearer', defaultModel: 'llama-3.3-70b', isLocal: false },
    ollama: { provider: 'codex', upstream: 'http://127.0.0.1:11434', quotaUrl: '', authMode: 'bearer', defaultModel: 'qwen2.5-coder:32b', isLocal: true },
    vllm: { provider: 'codex', upstream: 'http://127.0.0.1:8000', quotaUrl: '', authMode: 'bearer', defaultModel: 'default', isLocal: true },
    lmstudio: { provider: 'codex', upstream: 'http://127.0.0.1:1234', quotaUrl: '', authMode: 'bearer', defaultModel: 'local-model', isLocal: true },
  };

  function applyApiKeyPresetSelection(presetId) {
    var preset = presetId && Object.prototype.hasOwnProperty.call(BYOK_UI_PRESETS, presetId) ? BYOK_UI_PRESETS[presetId] : null;
    var upstreamEl = document.getElementById('inApiKeyUpstream');
    var authModeEl = document.getElementById('selApiKeyAuthMode');
    var defaultModelEl = document.getElementById('inApiKeyDefaultModel');
    var quotaUrlEl = document.getElementById('inApiKeyQuotaUrl');
    var protoEl = document.getElementById('selApiKeyProtocol');
    var allowPrivEl = document.getElementById('chkApiKeyAllowPrivate');
    if (!preset) {
      if (upstreamEl) upstreamEl.value = '';
      if (defaultModelEl) defaultModelEl.value = '';
      if (quotaUrlEl) quotaUrlEl.value = '';
      if (allowPrivEl) allowPrivEl.checked = false;
      return;
    }
    if (upstreamEl) upstreamEl.value = preset.upstream;
    if (authModeEl) authModeEl.value = preset.authMode;
    if (defaultModelEl) defaultModelEl.value = preset.defaultModel;
    if (quotaUrlEl) quotaUrlEl.value = preset.quotaUrl;
    if (protoEl) protoEl.value = preset.provider;
    if (allowPrivEl) allowPrivEl.checked = Boolean(preset.isLocal);
  }

  var selApiKeyPresetEl = document.getElementById('selApiKeyPreset');
  if (selApiKeyPresetEl) {
    selApiKeyPresetEl.addEventListener('change', function () {
      applyApiKeyPresetSelection(selApiKeyPresetEl.value);
    });
  }

  function doAddApiKey(btn) {
    var key = document.getElementById('inApiKey').value.trim();
    var name = document.getElementById('inApiKeyName').value.trim();
    var prio = parseInt(document.getElementById('inApiKeyPrio').value.trim(), 10) || 0;
    var selected = getSelectedAddProvider();
    var isMwapi = selected === 'mwapi';
    var isMiraiapi = selected === 'miraiapi';
    var isInlineProvider = isMwapi || isMiraiapi;
    var presetSel = document.getElementById('selApiKeyPreset');
    var chosenPreset = isInlineProvider ? selected : ((presetSel && presetSel.value) || '');
    var presetMeta = chosenPreset && Object.prototype.hasOwnProperty.call(BYOK_UI_PRESETS, chosenPreset) ? BYOK_UI_PRESETS[chosenPreset] : null;
    var protoEl = document.getElementById('selApiKeyProtocol');
    var upstreamEl = document.getElementById('inApiKeyUpstream');
    var authModeEl = document.getElementById('selApiKeyAuthMode');
    var defaultModelEl = document.getElementById('inApiKeyDefaultModel');
    var mapAllEl = document.getElementById('chkApiKeyMapAll');
    var allowPrivEl = document.getElementById('chkApiKeyAllowPrivate');
    var quotaUrlEl = document.getElementById('inApiKeyQuotaUrl');
    var allowPrivate = Boolean(allowPrivEl && allowPrivEl.checked);
    if (!key && !(presetMeta && presetMeta.isLocal && allowPrivate)) {
      note('error', currentLang === 'pl' ? 'Klucz API jest wymagany' : 'API key is required');
      return;
    }
    var payload = { type: 'api', apiKey: key, name: name, priority: prio };
    if (selected === 'grok') {
      payload.preset = 'grok';
    } else {
      payload.provider = isInlineProvider ? ((protoEl && protoEl.value) || 'anthropic') : (presetMeta ? presetMeta.provider : selected);
      if (chosenPreset) payload.preset = chosenPreset;
      if (allowPrivate) payload.allowPrivateUpstream = true;
      if (upstreamEl && upstreamEl.value.trim()) payload.upstream = upstreamEl.value.trim();
      if (authModeEl && authModeEl.value) payload.authMode = authModeEl.value;
      if (defaultModelEl && defaultModelEl.value.trim()) payload.defaultModel = defaultModelEl.value.trim();
      if (mapAllEl && mapAllEl.checked) payload.mapAllModels = true;
      if (quotaUrlEl && quotaUrlEl.value.trim()) payload.quotaUrl = quotaUrlEl.value.trim();
    }
    btn.disabled = true;
    apiCall('/agent-lb/api/accounts/add', 'POST', payload)
      .then(function (res) {
        btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Dodano konto API "' + res.account + '"') : ('Added API account "' + res.account + '"'));
          resetAddApiKeyForm();
          closeModal('modalAddAccount');
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd dodawania konta: ' : 'Error adding account: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        btn.disabled = false;
        note('error', 'Błąd dodawania konta: ' + e.message);
      });
  }

  var accountAccessModeField = document.getElementById('accountAccessModeField');
  var accountAccessModeAll = document.getElementById('radAccountAccessAll');
  var accountAccessModeSelected = document.getElementById('radAccountAccessSelected');
  var accountAccessGroupsList = document.getElementById('accountAccessGroupsList');
  var accountAccessGroupsEmpty = document.getElementById('accountAccessGroupsEmpty');
  var accountAccessGroupsSummary = document.getElementById('accountAccessGroupsSummary');
  var accountAccessManageGroups = document.getElementById('btnManageAccountAccessGroups');
  var accountAccessGroupFilterWrap = document.getElementById('accountAccessGroupFilterWrap');
  var accountAccessGroupFilter = document.getElementById('selAccountAccessGroupFilter');
  var accountAccessList = document.getElementById('accountAccessList');
  var accountAccessChoices = document.getElementById('accountAccessChoices');
  var accountAccessStatus = document.getElementById('accountAccessStatus');
  var accountAccessSave = document.getElementById('btnSaveAccountAccess');
  var accountAccessSearch = document.getElementById('inAccountAccessSearch');
  var accountAccessSearchClear = document.getElementById('btnAccountAccessSearchClear');
  var accountAccessFilterGroup = document.getElementById('accountAccessFilterGroup');
  var accountAccessSort = document.getElementById('selAccountAccessSort');
  var accountAccessSelectVisible = document.getElementById('btnAccountAccessSelectVisible');
  var accountAccessClearVisible = document.getElementById('btnAccountAccessClearVisible');
  var accountAccessReset = document.getElementById('btnResetAccountAccessFilters');
  var accountAccessLive = document.getElementById('accountAccessLive');
  var accountAccessProviderBadge = document.getElementById('accountAccessProviderBadge');
  var accountAccessFilterValue = 'all';
  var accountAccessBusy = false;
  var accountAccessStatusKey = null;
  var accountAccessRows = [];
  var accountAccessGroupRows = [];
  var accountAccessTarget = null;
  var accountAccessUrl = '/agent-lb/api/accounts/access';
  var clientGroupsUrl = '/agent-lb/api/client-groups';

  function setAccountAccessStatus(key, isError) {
    accountAccessStatusKey = key || null;
    accountAccessStatus.classList.toggle('has-error', Boolean(isError));
    accountAccessStatus.textContent = accountAccessStatusKey ? t(accountAccessStatusKey) : '';
  }

  function focusAccountAccessFallback() {
    var activeFilterChip = accountAccessFilterGroup ? accountAccessFilterGroup.querySelector('.account-access-chip.active') : null;
    if (activeFilterChip && !activeFilterChip.classList.contains('is-hidden')) {
      activeFilterChip.focus({ preventScroll: true });
    } else if (accountAccessSearch) {
      accountAccessSearch.focus({ preventScroll: true });
    }
  }

  function getAccountAccessMode() {
    return accountAccessModeSelected && accountAccessModeSelected.checked ? 'selected' : 'all';
  }

  function syncAccountAccessModeCards() {
    [accountAccessModeAll, accountAccessModeSelected].forEach(function (radio) {
      if (!radio || !radio.parentElement) return;
      radio.parentElement.classList.toggle('is-selected', radio.checked);
    });
  }

  function setAccountAccessMode(mode) {
    if (accountAccessModeAll) accountAccessModeAll.checked = mode !== 'selected';
    if (accountAccessModeSelected) accountAccessModeSelected.checked = mode === 'selected';
    syncAccountAccessModeCards();
  }

  function setAccountAccessModeDisabled(disabled) {
    if (accountAccessModeAll) accountAccessModeAll.disabled = disabled;
    if (accountAccessModeSelected) accountAccessModeSelected.disabled = disabled;
    if (accountAccessManageGroups) accountAccessManageGroups.disabled = disabled;
  }

  function setAccountAccessFilter(filterValue) {
    accountAccessFilterValue = filterValue || 'all';
    if (!accountAccessFilterGroup) return;
    accountAccessFilterGroup.querySelectorAll('.account-access-chip').forEach(function (btn) {
      var active = btn.getAttribute('data-filter') === accountAccessFilterValue;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function foldAccountAccessName(name) {
    return name.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l');
  }

  function populateAccountAccessGroupFilter(groups, previousValue) {
    if (!accountAccessGroupFilter || !accountAccessGroupFilterWrap) return;
    var list = Array.isArray(groups) ? groups : [];
    accountAccessGroupFilterWrap.classList.toggle('is-hidden', list.length === 0);
    accountAccessGroupFilter.textContent = '';
    var optAll = el('option', '', t('accountAccessGroupFilterAll'));
    optAll.value = 'all';
    optAll.setAttribute('data-i18n', 'accountAccessGroupFilterAll');
    accountAccessGroupFilter.appendChild(optAll);
    list.forEach(function (group) {
      var opt = el('option', '', group.name + ' (' + group.clients.length + ')');
      opt.value = 'group:' + group.name;
      accountAccessGroupFilter.appendChild(opt);
    });
    var optNone = el('option', '', t('accountAccessGroupFilterNone'));
    optNone.value = 'none';
    optNone.setAttribute('data-i18n', 'accountAccessGroupFilterNone');
    accountAccessGroupFilter.appendChild(optNone);
    var keep = previousValue && Array.from(accountAccessGroupFilter.options).some(function (o) { return o.value === previousValue; });
    accountAccessGroupFilter.value = keep ? previousValue : 'all';
  }

  function sortAccountAccessRows(announce) {
    var collator = new Intl.Collator(currentLang, { numeric: true, sensitivity: 'base' });
    var sortMode = accountAccessSort ? accountAccessSort.value : 'asc';
    var direction = sortMode === 'desc' ? -1 : 1;
    var sorted = accountAccessRows.slice().sort(function (a, b) {
      if (sortMode === 'selected') {
        var selDiff = (b.checkbox.checked ? 1 : 0) - (a.checkbox.checked ? 1 : 0);
        if (selDiff !== 0) return selDiff;
      }
      return direction * collator.compare(a.checkbox.value, b.checkbox.value);
    });
    var useMoveBefore = typeof accountAccessList.moveBefore === 'function';
    sorted.forEach(function (entry) {
      if (useMoveBefore) accountAccessList.moveBefore(entry.row, null);
      else accountAccessList.append(entry.row);
    });
    accountAccessList.scrollTop = 0;
    if (announce && accountAccessLive && accountAccessSort) {
      var visible = 0;
      accountAccessRows.forEach(function (entry) {
        if (!entry.row.classList.contains('is-hidden')) visible++;
      });
      var opt = accountAccessSort.options[accountAccessSort.selectedIndex];
      var sortLabel = opt ? opt.textContent : sortMode;
      accountAccessLive.textContent = t('accountAccessSortAnnounce', {
        sort: sortLabel,
        visible: visible,
        total: accountAccessRows.length,
      });
    }
  }

  function updateAccountAccessChoices() {
    syncAccountAccessModeCards();
    var restricted = getAccountAccessMode() === 'selected';
    accountAccessChoices.classList.toggle('is-hidden', !restricted);
    if (!restricted) return;

    var selectedGroups = 0;
    var activeGroupMembers = Object.create(null);
    accountAccessGroupRows.forEach(function (gEntry) {
      var gChecked = gEntry.checkbox.checked;
      gEntry.row.classList.toggle('is-selected', gChecked);
      if (gChecked) {
        selectedGroups++;
        gEntry.clients.forEach(function (clientName) {
          if (!activeGroupMembers[clientName]) activeGroupMembers[clientName] = [];
          activeGroupMembers[clientName].push(gEntry.name);
        });
      }
    });
    if (accountAccessGroupsSummary) {
      accountAccessGroupsSummary.textContent = accountAccessGroupRows.length
        ? t('accountAccessGroupsCount', { selected: selectedGroups, total: accountAccessGroupRows.length })
        : '';
    }
    if (accountAccessGroupsEmpty) {
      accountAccessGroupsEmpty.classList.toggle('is-hidden', accountAccessGroupRows.length > 0);
    }

    var rawQuery = accountAccessSearch.value;
    var query = foldAccountAccessName(rawQuery.trim());
    if (accountAccessSearchClear) accountAccessSearchClear.classList.toggle('is-hidden', !rawQuery);
    var groupFilter = accountAccessGroupFilter && !accountAccessGroupFilterWrap.classList.contains('is-hidden')
      ? accountAccessGroupFilter.value
      : 'all';
    var total = accountAccessRows.length;
    var selected = 0;
    var effectiveCount = 0;
    var unavailableCount = 0;
    accountAccessRows.forEach(function (entry) {
      var viaGroups = activeGroupMembers[entry.name] || [];
      if (entry.checkbox.checked) selected++;
      if (entry.checkbox.checked || viaGroups.length > 0) effectiveCount++;
      if (entry.unavailable) unavailableCount++;
    });
    var unselected = total - selected;
    if (accountAccessFilterValue === 'unavailable' && unavailableCount === 0) {
      setAccountAccessFilter('all');
    }
    if (accountAccessFilterGroup) {
      var counts = {
        all: total,
        selected: selected,
        unselected: unselected,
        unavailable: unavailableCount,
      };
      Object.keys(counts).forEach(function (key) {
        var badge = accountAccessFilterGroup.querySelector('[data-filter-count="' + key + '"]');
        if (badge) badge.textContent = String(counts[key]);
      });
      var unavailChip = accountAccessFilterGroup.querySelector('[data-filter="unavailable"]');
      if (unavailChip) unavailChip.classList.toggle('is-hidden', unavailableCount === 0 && accountAccessFilterValue !== 'unavailable');
    }

    var filter = accountAccessFilterValue;
    var visible = 0;
    var visibleChecked = 0;
    var visibleUnchecked = 0;
    var active = document.activeElement;
    var activeFilterChip = accountAccessFilterGroup ? accountAccessFilterGroup.querySelector('.account-access-chip.active') : null;
    accountAccessRows.forEach(function (entry) {
      var checked = entry.checkbox.checked;
      var viaGroups = activeGroupMembers[entry.name] || [];
      entry.row.classList.toggle('is-selected', checked);
      if (entry.viaBadge) {
        entry.viaBadge.classList.toggle('is-hidden', viaGroups.length === 0);
        if (viaGroups.length > 0) {
          entry.viaBadge.textContent = t('accountAccessViaGroup', { groups: viaGroups.join(', ') });
        }
      }
      if (entry.groupTagBadge) {
        var inactiveGroups = entry.groups.filter(function (gName) { return viaGroups.indexOf(gName) === -1; });
        entry.groupTagBadge.classList.toggle('is-hidden', inactiveGroups.length === 0);
        if (inactiveGroups.length > 0) {
          entry.groupTagBadge.textContent = inactiveGroups.join(', ');
        }
      }
      var matchesGroupFilter = groupFilter === 'all' ||
        (groupFilter === 'none' && entry.groups.length === 0) ||
        (groupFilter.indexOf('group:') === 0 && entry.groups.indexOf(groupFilter.slice(6)) !== -1);
      var show = matchesGroupFilter && entry.searchText.includes(query) && (
        filter === 'all' ||
        (filter === 'selected' && checked) ||
        (filter === 'unselected' && !checked) ||
        (filter === 'unavailable' && entry.unavailable)
      );
      if (show) {
        visible++;
        if (checked) visibleChecked++;
        else visibleUnchecked++;
      }
      entry.row.classList.toggle('is-hidden', !show);
      if (!show && active === entry.checkbox && activeFilterChip) {
        activeFilterChip.focus({ preventScroll: true });
      }
    });

    var count = document.getElementById('accountAccessCount');
    var summary = selectedGroups > 0
      ? t('accountAccessCountWithGroups', { visible: visible, total: total, groups: selectedGroups, selected: selected, effective: effectiveCount })
      : t('accountAccessCount', { visible: visible, total: total, selected: selected });
    if (count.textContent !== summary) count.textContent = summary;
    var empty = document.getElementById('accountAccessNoResults');
    empty.classList.toggle('is-hidden', visible > 0);
    if (!visible) empty.textContent = t(total ? 'accountAccessNoResults' : 'accountAccessNoChoices');
    document.getElementById('accountAccessEmpty').classList.toggle('is-hidden', selected !== 0 || selectedGroups !== 0);
    if (accountAccessSelectVisible) accountAccessSelectVisible.disabled = accountAccessBusy || visibleUnchecked === 0;
    if (accountAccessClearVisible) accountAccessClearVisible.disabled = accountAccessBusy || visibleChecked === 0;
    accountAccessReset.disabled = !rawQuery && filter === 'all' && groupFilter === 'all';
  }

  function formatAccountAccessProvider(provider) {
    if (!provider) return '';
    var map = { anthropic: 'Claude', codex: 'Codex', agy: 'AGY', muse: 'Muse', grok: 'Grok' };
    return map[String(provider).toLowerCase()] || String(provider).toUpperCase();
  }

  function populateAccountAccessModalData(data, preserveDraft) {
    var prevCheckedClients = preserveDraft
      ? new Set(accountAccessRows.filter(function (e) { return e.checkbox.checked; }).map(function (e) { return e.name; }))
      : new Set(data.allowedClients || []);
    var prevKnownGroups = new Set(accountAccessGroupRows.map(function (e) { return e.name; }));
    var prevCheckedGroups = preserveDraft
      ? new Set(accountAccessGroupRows.filter(function (e) { return e.checkbox.checked; }).map(function (e) { return e.name; }))
      : new Set(data.allowedClientGroups || []);
    if (preserveDraft && Array.isArray(data.allowedClientGroups)) {
      data.allowedClientGroups.forEach(function (gName) {
        if (!prevKnownGroups.has(gName)) prevCheckedGroups.add(gName);
      });
    }
    var prevGroupFilter = preserveDraft && accountAccessGroupFilter ? accountAccessGroupFilter.value : 'all';
    var prevMode = preserveDraft ? getAccountAccessMode() : (data.restricted || data.allowedClients !== null ? 'selected' : 'all');

    var groups = Array.isArray(data.groups) ? data.groups : [];
    var groupsByName = Object.create(null);
    var clientToGroups = Object.create(null);
    groups.forEach(function (g) {
      groupsByName[g.name] = g;
      (g.clients || []).forEach(function (c) {
        if (!clientToGroups[c]) clientToGroups[c] = [];
        clientToGroups[c].push(g.name);
      });
    });

    accountAccessGroupRows = [];
    if (accountAccessGroupsList) {
      accountAccessGroupsList.textContent = '';
      var groupNames = new Set(groups.map(function (g) { return g.name; }).concat(Array.from(prevCheckedGroups)));
      var collator = new Intl.Collator(currentLang, { numeric: true, sensitivity: 'base' });
      Array.from(groupNames).sort(function (a, b) { return collator.compare(a, b); }).forEach(function (gName) {
        var gObj = groupsByName[gName] || null;
        var gClients = gObj ? (gObj.clients || []) : [];
        var isUnlistedGroup = !gObj;
        var isChecked = prevCheckedGroups.has(gName);
        var row = el('label', 'account-access-group-card' + (isChecked ? ' is-selected' : ''));
        var checkbox = el('input');
        checkbox.type = 'checkbox';
        checkbox.value = gName;
        checkbox.checked = isChecked;
        row.appendChild(checkbox);
        row.appendChild(el('span', 'account-access-group-name', gName));
        var badges = el('span', 'account-access-row-badges');
        if (isUnlistedGroup) {
          var warn = el('span', 'badge badge-warn', t('accountAccessGroupUnavailable'));
          warn.setAttribute('data-i18n', 'accountAccessGroupUnavailable');
          badges.appendChild(warn);
        } else {
          badges.appendChild(el('span', 'badge', t('accountAccessGroupMembers', { count: gClients.length })));
        }
        row.appendChild(badges);
        accountAccessGroupsList.appendChild(row);
        accountAccessGroupRows.push({ row: row, checkbox: checkbox, name: gName, clients: gClients, unavailable: isUnlistedGroup });
      });
    }
    populateAccountAccessGroupFilter(groups, prevGroupFilter);

    accountAccessRows = [];
    accountAccessList.textContent = '';
    var available = new Set(data.clients || []);
    var names = new Set([].concat(data.clients || [], data.allowedClients || [], Array.from(prevCheckedClients)));
    names.forEach(function (name) {
      var unavailable = !available.has(name);
      var isChecked = prevCheckedClients.has(name);
      var memberGroups = clientToGroups[name] || [];
      var row = el('label', 'account-access-row' + (isChecked ? ' is-selected' : ''));
      var checkbox = el('input');
      checkbox.type = 'checkbox';
      checkbox.value = name;
      checkbox.checked = isChecked;
      row.appendChild(checkbox);
      row.appendChild(el('span', 'account-access-client-name', name));
      var badges = el('span', 'account-access-row-badges');
      var viaBadge = el('span', 'badge account-access-via-badge is-hidden', '');
      badges.appendChild(viaBadge);
      var groupTagBadge = null;
      if (memberGroups.length > 0) {
        groupTagBadge = el('span', 'badge account-access-group-tag', memberGroups.join(', '));
        badges.appendChild(groupTagBadge);
      }
      if (unavailable) {
        var warnBadge = el('span', 'badge badge-warn', t('accountAccessUnavailable'));
        warnBadge.setAttribute('data-i18n', 'accountAccessUnavailable');
        badges.appendChild(warnBadge);
      }
      var okBadge = el('span', 'badge badge-ok account-access-allowed-badge', t('accountAccessAllowedBadge'));
      okBadge.setAttribute('data-i18n', 'accountAccessAllowedBadge');
      badges.appendChild(okBadge);
      row.appendChild(badges);
      accountAccessList.appendChild(row);
      accountAccessRows.push({
        row: row,
        checkbox: checkbox,
        name: name,
        groups: memberGroups,
        viaBadge: viaBadge,
        groupTagBadge: groupTagBadge,
        searchText: foldAccountAccessName(name + ' ' + memberGroups.join(' ')),
        unavailable: unavailable,
      });
    });

    if (!preserveDraft) {
      accountAccessSort.value = prevCheckedClients.size > 0 ? 'selected' : 'asc';
    }
    sortAccountAccessRows(false);
    setAccountAccessMode(prevMode);
    accountAccessBusy = false;
    setAccountAccessModeDisabled(false);
    accountAccessModeField.classList.remove('is-hidden');
    accountAccessSave.disabled = false;
    setAccountAccessStatus(null, false);
    updateAccountAccessChoices();
  }

  async function refreshAccountAccessModalIfOpen() {
    var target = accountAccessTarget;
    if (!target || !target.id) return;
    var data = await apiCall(accountAccessUrl + '?id=' + encodeURIComponent(target.id))
      .catch(function () { return null; });
    if (accountAccessTarget !== target || !data || !data.ok) return;
    populateAccountAccessModalData(data, true);
  }

  async function openAccountAccessModal(account, trigger) {
    if (!accountAccessModeField || !account.id) return;
    var target = { id: account.id };
    accountAccessTarget = target;
    document.getElementById('accountAccessName').textContent = account.name;
    if (accountAccessProviderBadge) {
      var provLabel = formatAccountAccessProvider(account.provider);
      accountAccessProviderBadge.textContent = provLabel;
      accountAccessProviderBadge.classList.toggle('is-hidden', !provLabel);
    }
    accountAccessModeField.classList.add('is-hidden');
    setAccountAccessMode('all');
    accountAccessSearch.value = '';
    setAccountAccessFilter('all');
    if (accountAccessGroupFilter) accountAccessGroupFilter.value = 'all';
    accountAccessSort.value = 'asc';
    accountAccessBusy = true;
    setAccountAccessModeDisabled(true);
    accountAccessSave.disabled = true;
    accountAccessRows = [];
    accountAccessGroupRows = [];
    accountAccessList.textContent = '';
    if (accountAccessGroupsList) accountAccessGroupsList.textContent = '';
    if (accountAccessLive) accountAccessLive.textContent = '';
    setAccountAccessStatus('accountAccessLoading', false);
    updateAccountAccessChoices();
    openModal('modalAccountAccess', trigger);

    var data = await apiCall(accountAccessUrl + '?id=' + encodeURIComponent(account.id))
      .catch(function () { return null; });
    if (accountAccessTarget !== target) return;
    if (!data || !data.ok) {
      setAccountAccessStatus('accountAccessError', true);
      return;
    }
    populateAccountAccessModalData(data, false);
  }

  if (accountAccessModeField) {
    registerModalDismissHandler('modalAccountAccess', function () {
      accountAccessTarget = null;
      accountAccessBusy = false;
      accountAccessStatusKey = null;
    });
    if (typeof registerDashboardHook === 'function') {
      registerDashboardHook('langChange', function () {
        if (!accountAccessTarget) return;
        if (accountAccessStatusKey) {
          accountAccessStatus.textContent = t(accountAccessStatusKey);
        }
        if (accountAccessRows.length || accountAccessGroupRows.length) {
          sortAccountAccessRows(false);
          updateAccountAccessChoices();
        }
      });
    }
    [accountAccessModeAll, accountAccessModeSelected].forEach(function (radio) {
      if (radio) radio.addEventListener('change', updateAccountAccessChoices);
    });
    if (accountAccessGroupsList) {
      accountAccessGroupsList.addEventListener('change', updateAccountAccessChoices);
    }
    if (accountAccessGroupFilter) {
      accountAccessGroupFilter.addEventListener('change', updateAccountAccessChoices);
    }
    if (accountAccessManageGroups) {
      accountAccessManageGroups.addEventListener('click', function () {
        if (accountAccessBusy) return;
        openClientGroupModal(null, accountAccessManageGroups);
      });
    }
    accountAccessList.addEventListener('change', updateAccountAccessChoices);
    accountAccessSearch.addEventListener('input', updateAccountAccessChoices);
    accountAccessSearch.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && accountAccessSearch.value) {
        e.preventDefault();
        e.stopPropagation();
        accountAccessSearch.value = '';
        updateAccountAccessChoices();
      }
    });
    if (accountAccessSearchClear) {
      accountAccessSearchClear.addEventListener('click', function () {
        accountAccessSearch.value = '';
        accountAccessSearch.focus();
        updateAccountAccessChoices();
      });
    }
    if (accountAccessFilterGroup) {
      accountAccessFilterGroup.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('.account-access-chip') : null;
        if (!btn) return;
        setAccountAccessFilter(btn.getAttribute('data-filter'));
        updateAccountAccessChoices();
      });
    }
    accountAccessSort.addEventListener('change', function () { sortAccountAccessRows(true); });
    if (accountAccessSelectVisible) {
      accountAccessSelectVisible.addEventListener('click', function () {
        if (accountAccessBusy) return;
        accountAccessRows.forEach(function (entry) {
          if (!entry.row.classList.contains('is-hidden')) entry.checkbox.checked = true;
        });
        updateAccountAccessChoices();
        if (accountAccessSelectVisible.disabled) focusAccountAccessFallback();
      });
    }
    if (accountAccessClearVisible) {
      accountAccessClearVisible.addEventListener('click', function () {
        if (accountAccessBusy) return;
        accountAccessRows.forEach(function (entry) {
          if (!entry.row.classList.contains('is-hidden')) entry.checkbox.checked = false;
        });
        updateAccountAccessChoices();
        if (accountAccessClearVisible.disabled) focusAccountAccessFallback();
      });
    }
    accountAccessReset.addEventListener('click', function () {
      accountAccessSearch.value = '';
      setAccountAccessFilter('all');
      if (accountAccessGroupFilter) accountAccessGroupFilter.value = 'all';
      accountAccessSearch.focus();
      updateAccountAccessChoices();
    });
    ['btnCloseAccountAccess', 'btnCancelAccountAccess'].forEach(function (id) {
      document.getElementById(id).addEventListener('click', function () { dismissModal('modalAccountAccess'); });
    });
    accountAccessSave.addEventListener('click', async function () {
      var account = accountAccessTarget;
      if (!account || accountAccessSave.disabled || accountAccessBusy) return;
      accountAccessBusy = true;
      setAccountAccessModeDisabled(true);
      accountAccessSave.disabled = true;
      if (accountAccessSelectVisible) accountAccessSelectVisible.disabled = true;
      if (accountAccessClearVisible) accountAccessClearVisible.disabled = true;
      setAccountAccessStatus('accountAccessSaving', false);
      var isAll = getAccountAccessMode() === 'all';
      var selectedClients = isAll ? null :
        accountAccessRows.filter(function (entry) { return entry.checkbox.checked; })
          .map(function (entry) { return entry.checkbox.value; });
      var selectedGroups = isAll ? null :
        accountAccessGroupRows.filter(function (entry) { return entry.checkbox.checked; })
          .map(function (entry) { return entry.checkbox.value; });
      accountAccessRows.forEach(function (entry) { entry.checkbox.disabled = true; });
      accountAccessGroupRows.forEach(function (entry) { entry.checkbox.disabled = true; });
      var payload = isAll
        ? { id: account.id, allowedClients: null, allowedClientGroups: null }
        : { id: account.id, allowedClients: selectedClients, allowedClientGroups: selectedGroups };
      var data = await apiCall(accountAccessUrl, 'POST', payload)
        .catch(function () { return null; });
      if (accountAccessTarget !== account) return;
      if (!data || !data.ok) {
        accountAccessBusy = false;
        setAccountAccessModeDisabled(false);
        accountAccessSave.disabled = false;
        accountAccessRows.forEach(function (entry) { entry.checkbox.disabled = false; });
        accountAccessGroupRows.forEach(function (entry) { entry.checkbox.disabled = false; });
        setAccountAccessStatus('accountAccessError', true);
        updateAccountAccessChoices();
        return;
      }
      accountAccessTarget = null;
      accountAccessBusy = false;
      accountAccessStatusKey = null;
      closeModal('modalAccountAccess');
      note('ok', t('accountAccessSaved'));
      loadClientGroups();
      poll(true);
    });
  }

  // Client groups panel & group editor modal (two-way group -> profiles access)
  var clientGroupsListEl = document.getElementById('clientGroupsList');
  var btnAddClientGroup = document.getElementById('btnAddClientGroup');
  var modalClientGroup = document.getElementById('modalClientGroup');
  var modalClientGroupTitle = document.getElementById('modalClientGroupTitle');
  var clientGroupSubtitle = document.getElementById('clientGroupSubtitle');
  var inClientGroupName = document.getElementById('inClientGroupName');
  var inClientGroupClientSearch = document.getElementById('inClientGroupClientSearch');
  var btnClientGroupSelectClients = document.getElementById('btnClientGroupSelectClients');
  var btnClientGroupClearClients = document.getElementById('btnClientGroupClearClients');
  var clientGroupClientsList = document.getElementById('clientGroupClientsList');
  var clientGroupClientsEmpty = document.getElementById('clientGroupClientsEmpty');
  var clientGroupMembersCount = document.getElementById('clientGroupMembersCount');
  var inClientGroupAccountSearch = document.getElementById('inClientGroupAccountSearch');
  var selClientGroupProviderFilter = document.getElementById('selClientGroupProviderFilter');
  var btnClientGroupSelectAccounts = document.getElementById('btnClientGroupSelectAccounts');
  var btnClientGroupClearAccounts = document.getElementById('btnClientGroupClearAccounts');
  var clientGroupAccountsList = document.getElementById('clientGroupAccountsList');
  var clientGroupAccountsEmpty = document.getElementById('clientGroupAccountsEmpty');
  var clientGroupAccountsCount = document.getElementById('clientGroupAccountsCount');
  var clientGroupStatus = document.getElementById('clientGroupStatus');
  var btnSaveClientGroup = document.getElementById('btnSaveClientGroup');
  var cachedClientGroupsData = null;
  var clientGroupEditSession = null;
  var clientGroupBusy = false;
  var clientGroupStatusKey = null;
  var clientGroupClientRows = [];
  var clientGroupAccountRows = [];
  var clientGroupInitialAccountIds = new Set();

  function setClientGroupStatus(key, isError) {
    clientGroupStatusKey = key || null;
    if (!clientGroupStatus) return;
    clientGroupStatus.classList.toggle('has-error', Boolean(isError));
    clientGroupStatus.textContent = clientGroupStatusKey ? t(clientGroupStatusKey) : '';
  }

  function renderClientGroupsList(snapshot) {
    if (!clientGroupsListEl) return;
    clientGroupsListEl.textContent = '';
    var groups = (snapshot && Array.isArray(snapshot.groups)) ? snapshot.groups : [];
    if (!groups.length) {
      clientGroupsListEl.appendChild(el('p', 'account-access-groups-empty', t('clientGroupsEmpty')));
      return;
    }
    var collator = new Intl.Collator(currentLang, { numeric: true, sensitivity: 'base' });
    groups.slice().sort(function (a, b) { return collator.compare(a.name, b.name); }).forEach(function (group) {
      var card = el('div', 'client-group-card');
      var head = el('div', 'client-group-card-head');
      head.appendChild(el('span', 'client-group-card-name', group.name));
      var counts = el('span', 'client-group-card-counts');
      counts.appendChild(el('span', 'badge', t('clientGroupsMembersBadge', { count: group.clients.length })));
      counts.appendChild(el('span', 'badge badge-ok', t('clientGroupsProfilesBadge', { count: (group.accountIds || []).length })));
      head.appendChild(counts);
      card.appendChild(head);

      var membersWrap = el('div', 'client-group-card-members');
      if (!group.clients.length) {
        membersWrap.appendChild(el('span', 'account-access-groups-empty', t('clientGroupsNoMembers')));
      } else {
        var previewLimit = 6;
        group.clients.slice(0, previewLimit).forEach(function (clientName) {
          membersWrap.appendChild(el('span', 'badge account-access-group-tag', clientName));
        });
        if (group.clients.length > previewLimit) {
          membersWrap.appendChild(el('span', 'badge', '+' + (group.clients.length - previewLimit)));
        }
      }
      card.appendChild(membersWrap);

      var actions = el('div', 'client-group-card-actions');
      var btnEdit = el('button', 'btn btn-xs btn-accent', t('clientGroupsEditBtn'));
      btnEdit.type = 'button';
      btnEdit.addEventListener('click', function () {
        openClientGroupModal(group.name, btnEdit);
      });
      actions.appendChild(btnEdit);

      var btnDel = el('button', 'btn btn-xs btn-icon-del', t('clientGroupsDeleteBtn'));
      btnDel.type = 'button';
      btnDel.addEventListener('click', async function () {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm(t('clientGroupsDeleteConfirm', { name: group.name }))) return;
        }
        btnDel.disabled = true;
        var res = await apiCall(clientGroupsUrl, 'DELETE', { name: group.name }).catch(function () { return null; });
        if (!res || !res.ok) {
          btnDel.disabled = false;
          note('error', t('clientGroupError'));
          return;
        }
        note('ok', t('clientGroupsDeleted', { name: group.name }));
        loadClientGroups();
        refreshAccountAccessModalIfOpen();
        poll(true);
      });
      actions.appendChild(btnDel);
      card.appendChild(actions);
      clientGroupsListEl.appendChild(card);
    });
  }

  function loadClientGroups() {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return Promise.resolve(null);
    return apiCall(clientGroupsUrl, 'GET')
      .then(function (data) {
        if (data && data.ok) {
          cachedClientGroupsData = data;
          renderClientGroupsList(data);
        }
        return data || null;
      })
      .catch(function () { return null; });
  }

  function updateClientGroupEditorLists() {
    var clientQuery = foldAccountAccessName((inClientGroupClientSearch ? inClientGroupClientSearch.value : '').trim());
    var cSelected = 0;
    var cVisible = 0;
    var cVisChecked = 0;
    var cVisUnchecked = 0;
    clientGroupClientRows.forEach(function (entry) {
      var checked = entry.checkbox.checked;
      entry.row.classList.toggle('is-selected', checked);
      if (checked) cSelected++;
      var show = entry.searchText.includes(clientQuery);
      entry.row.classList.toggle('is-hidden', !show);
      if (show) {
        cVisible++;
        if (checked) cVisChecked++;
        else cVisUnchecked++;
      }
    });
    if (clientGroupMembersCount) {
      clientGroupMembersCount.textContent = t('clientGroupMembersCount', { selected: cSelected, total: clientGroupClientRows.length });
    }
    if (clientGroupClientsEmpty) {
      clientGroupClientsEmpty.classList.toggle('is-hidden', cVisible > 0);
      if (!cVisible) clientGroupClientsEmpty.textContent = t(clientGroupClientRows.length ? 'accountAccessNoResults' : 'accountAccessNoChoices');
    }
    if (btnClientGroupSelectClients) btnClientGroupSelectClients.disabled = clientGroupBusy || cVisUnchecked === 0;
    if (btnClientGroupClearClients) btnClientGroupClearClients.disabled = clientGroupBusy || cVisChecked === 0;

    var acctQuery = foldAccountAccessName((inClientGroupAccountSearch ? inClientGroupAccountSearch.value : '').trim());
    var providerFilter = selClientGroupProviderFilter ? selClientGroupProviderFilter.value : 'all';
    var aSelected = 0;
    var aVisible = 0;
    var aVisChecked = 0;
    var aVisUnchecked = 0;
    clientGroupAccountRows.forEach(function (entry) {
      var checked = entry.checkbox.checked;
      entry.row.classList.toggle('is-selected', checked);
      if (checked) aSelected++;
      var provMatch = providerFilter === 'all' || entry.provider === providerFilter;
      var show = provMatch && entry.searchText.includes(acctQuery);
      entry.row.classList.toggle('is-hidden', !show);
      if (show) {
        aVisible++;
        if (checked) aVisChecked++;
        else aVisUnchecked++;
      }
    });
    if (clientGroupAccountsCount) {
      clientGroupAccountsCount.textContent = t('clientGroupAccountsCount', { selected: aSelected, total: clientGroupAccountRows.length });
    }
    if (clientGroupAccountsEmpty) {
      clientGroupAccountsEmpty.classList.toggle('is-hidden', aVisible > 0);
      if (!aVisible) clientGroupAccountsEmpty.textContent = t(clientGroupAccountRows.length ? 'accountAccessNoResults' : 'clientGroupNoAccounts');
    }
    if (btnClientGroupSelectAccounts) btnClientGroupSelectAccounts.disabled = clientGroupBusy || aVisUnchecked === 0;
    if (btnClientGroupClearAccounts) btnClientGroupClearAccounts.disabled = clientGroupBusy || aVisChecked === 0;
  }

  async function openClientGroupModal(groupName, trigger) {
    if (!modalClientGroup || !inClientGroupName) return;
    var session = { previousName: groupName || null };
    clientGroupEditSession = session;
    clientGroupBusy = true;
    if (modalClientGroupTitle) {
      var titleKey = session.previousName ? 'clientGroupModalEditTitle' : 'clientGroupModalCreateTitle';
      modalClientGroupTitle.setAttribute('data-i18n', titleKey);
      modalClientGroupTitle.textContent = t(titleKey);
    }
    if (clientGroupSubtitle) clientGroupSubtitle.textContent = session.previousName || '';
    inClientGroupName.value = session.previousName || '';
    inClientGroupName.disabled = true;
    if (inClientGroupClientSearch) inClientGroupClientSearch.value = '';
    if (inClientGroupAccountSearch) inClientGroupAccountSearch.value = '';
    if (selClientGroupProviderFilter) selClientGroupProviderFilter.value = 'all';
    if (btnSaveClientGroup) btnSaveClientGroup.disabled = true;
    clientGroupClientRows = [];
    clientGroupAccountRows = [];
    clientGroupInitialAccountIds = new Set();
    if (clientGroupClientsList) clientGroupClientsList.textContent = '';
    if (clientGroupAccountsList) clientGroupAccountsList.textContent = '';
    setClientGroupStatus('clientGroupLoading', false);
    updateClientGroupEditorLists();
    openModal('modalClientGroup', trigger);

    var data = await apiCall(clientGroupsUrl, 'GET').catch(function () { return null; });
    if (clientGroupEditSession !== session) return;
    if (!data || !data.ok) {
      setClientGroupStatus('clientGroupError', true);
      return;
    }
    cachedClientGroupsData = data;
    var existingGroup = session.previousName
      ? (data.groups || []).find(function (g) { return g.name === session.previousName; })
      : null;
    if (session.previousName && !existingGroup) {
      setClientGroupStatus('clientGroupError', true);
      return;
    }

    var availableClients = new Set(data.clients || []);
    var selectedClients = new Set(existingGroup ? (existingGroup.clients || []) : []);
    var collator = new Intl.Collator(currentLang, { numeric: true, sensitivity: 'base' });
    var allClients = Array.from(new Set([].concat(data.clients || [], existingGroup ? (existingGroup.clients || []) : [])))
      .sort(function (a, b) {
        var selDiff = (selectedClients.has(b) ? 1 : 0) - (selectedClients.has(a) ? 1 : 0);
        return selDiff !== 0 ? selDiff : collator.compare(a, b);
      });
    allClients.forEach(function (name) {
      var checked = selectedClients.has(name);
      var unavailable = !availableClients.has(name);
      var row = el('label', 'account-access-row' + (checked ? ' is-selected' : ''));
      var checkbox = el('input');
      checkbox.type = 'checkbox';
      checkbox.value = name;
      checkbox.checked = checked;
      row.appendChild(checkbox);
      row.appendChild(el('span', 'account-access-client-name', name));
      var badges = el('span', 'account-access-row-badges');
      if (unavailable) {
        badges.appendChild(el('span', 'badge badge-warn', t('accountAccessUnavailable')));
      }
      badges.appendChild(el('span', 'badge badge-ok account-access-allowed-badge', t('accountAccessAllowedBadge')));
      row.appendChild(badges);
      clientGroupClientsList.appendChild(row);
      clientGroupClientRows.push({ row: row, checkbox: checkbox, name: name, searchText: foldAccountAccessName(name) });
    });

    clientGroupInitialAccountIds = new Set(existingGroup ? (existingGroup.accountIds || []) : []);
    var allAccounts = (data.accounts || []).slice().sort(function (a, b) {
      var selDiff = (clientGroupInitialAccountIds.has(b.id) ? 1 : 0) - (clientGroupInitialAccountIds.has(a.id) ? 1 : 0);
      return selDiff !== 0 ? selDiff : collator.compare(a.name, b.name);
    });
    allAccounts.forEach(function (acct) {
      var checked = clientGroupInitialAccountIds.has(acct.id);
      var row = el('label', 'account-access-row' + (checked ? ' is-selected' : ''));
      var checkbox = el('input');
      checkbox.type = 'checkbox';
      checkbox.value = acct.id;
      checkbox.checked = checked;
      row.appendChild(checkbox);
      row.appendChild(el('span', 'account-access-client-name', acct.name));
      var badges = el('span', 'account-access-row-badges');
      var provLabel = formatAccountAccessProvider(acct.provider);
      if (provLabel) badges.appendChild(el('span', 'badge', provLabel));
      if (!acct.restricted) {
        badges.appendChild(el('span', 'badge account-access-group-tag', t('clientGroupAccountAllBadge')));
      } else if (!checked) {
        badges.appendChild(el('span', 'badge', t('clientGroupAccountRestrictedBadge')));
      }
      badges.appendChild(el('span', 'badge badge-ok account-access-allowed-badge', t('accountAccessAllowedBadge')));
      row.appendChild(badges);
      clientGroupAccountsList.appendChild(row);
      clientGroupAccountRows.push({
        row: row,
        checkbox: checkbox,
        id: acct.id,
        provider: String(acct.provider || 'anthropic').toLowerCase(),
        searchText: foldAccountAccessName(acct.name + ' ' + provLabel),
      });
    });

    clientGroupBusy = false;
    inClientGroupName.disabled = false;
    if (btnSaveClientGroup) btnSaveClientGroup.disabled = false;
    setClientGroupStatus(null, false);
    updateClientGroupEditorLists();
    inClientGroupName.focus();
  }

  if (btnAddClientGroup) {
    btnAddClientGroup.addEventListener('click', function () {
      openClientGroupModal(null, btnAddClientGroup);
    });
  }
  if (modalClientGroup) {
    registerModalDismissHandler('modalClientGroup', function () {
      clientGroupEditSession = null;
      clientGroupBusy = false;
      clientGroupStatusKey = null;
    });
    if (typeof registerDashboardHook === 'function') {
      registerDashboardHook('langChange', function () {
        if (cachedClientGroupsData) renderClientGroupsList(cachedClientGroupsData);
        if (clientGroupEditSession) {
          if (clientGroupStatusKey && clientGroupStatus) {
            clientGroupStatus.textContent = t(clientGroupStatusKey);
          }
          updateClientGroupEditorLists();
        }
      });
    }
    if (clientGroupClientsList) clientGroupClientsList.addEventListener('change', updateClientGroupEditorLists);
    if (clientGroupAccountsList) clientGroupAccountsList.addEventListener('change', updateClientGroupEditorLists);
    if (inClientGroupClientSearch) inClientGroupClientSearch.addEventListener('input', updateClientGroupEditorLists);
    if (inClientGroupAccountSearch) inClientGroupAccountSearch.addEventListener('input', updateClientGroupEditorLists);
    if (selClientGroupProviderFilter) selClientGroupProviderFilter.addEventListener('change', updateClientGroupEditorLists);
    if (btnClientGroupSelectClients) {
      btnClientGroupSelectClients.addEventListener('click', function () {
        if (clientGroupBusy) return;
        clientGroupClientRows.forEach(function (e) { if (!e.row.classList.contains('is-hidden')) e.checkbox.checked = true; });
        updateClientGroupEditorLists();
      });
    }
    if (btnClientGroupClearClients) {
      btnClientGroupClearClients.addEventListener('click', function () {
        if (clientGroupBusy) return;
        clientGroupClientRows.forEach(function (e) { if (!e.row.classList.contains('is-hidden')) e.checkbox.checked = false; });
        updateClientGroupEditorLists();
      });
    }
    if (btnClientGroupSelectAccounts) {
      btnClientGroupSelectAccounts.addEventListener('click', function () {
        if (clientGroupBusy) return;
        clientGroupAccountRows.forEach(function (e) { if (!e.row.classList.contains('is-hidden')) e.checkbox.checked = true; });
        updateClientGroupEditorLists();
      });
    }
    if (btnClientGroupClearAccounts) {
      btnClientGroupClearAccounts.addEventListener('click', function () {
        if (clientGroupBusy) return;
        clientGroupAccountRows.forEach(function (e) { if (!e.row.classList.contains('is-hidden')) e.checkbox.checked = false; });
        updateClientGroupEditorLists();
      });
    }
    ['btnCloseClientGroup', 'btnCancelClientGroup'].forEach(function (id) {
      var btn = document.getElementById(id);
      if (btn) btn.addEventListener('click', function () { dismissModal('modalClientGroup'); });
    });
    if (btnSaveClientGroup) {
      btnSaveClientGroup.addEventListener('click', async function () {
        var session = clientGroupEditSession;
        if (!session || clientGroupBusy || btnSaveClientGroup.disabled) return;
        var name = inClientGroupName.value.trim();
        if (!name) {
          setClientGroupStatus('clientGroupNameRequired', true);
          inClientGroupName.focus();
          return;
        }
        clientGroupBusy = true;
        inClientGroupName.disabled = true;
        btnSaveClientGroup.disabled = true;
        updateClientGroupEditorLists();
        setClientGroupStatus('clientGroupSaving', false);
        var clients = clientGroupClientRows.filter(function (e) { return e.checkbox.checked; }).map(function (e) { return e.name; });
        var addAccountIds = [];
        var removeAccountIds = [];
        clientGroupAccountRows.forEach(function (e) {
          var wasAssigned = clientGroupInitialAccountIds.has(e.id);
          if (e.checkbox.checked && !wasAssigned) addAccountIds.push(e.id);
          else if (!e.checkbox.checked && wasAssigned) removeAccountIds.push(e.id);
        });
        clientGroupClientRows.forEach(function (e) { e.checkbox.disabled = true; });
        clientGroupAccountRows.forEach(function (e) { e.checkbox.disabled = true; });
        var payload = {
          name: name,
          previousName: session.previousName,
          clients: clients,
          addAccountIds: addAccountIds,
          removeAccountIds: removeAccountIds,
        };
        var res = await apiCall(clientGroupsUrl, 'POST', payload).catch(function () { return null; });
        if (clientGroupEditSession !== session) return;
        if (!res || !res.ok) {
          clientGroupBusy = false;
          inClientGroupName.disabled = false;
          btnSaveClientGroup.disabled = false;
          clientGroupClientRows.forEach(function (e) { e.checkbox.disabled = false; });
          clientGroupAccountRows.forEach(function (e) { e.checkbox.disabled = false; });
          setClientGroupStatus(res && res.status === 409 ? 'clientGroupDuplicateError' : 'clientGroupError', true);
          updateClientGroupEditorLists();
          return;
        }
        clientGroupEditSession = null;
        clientGroupBusy = false;
        closeModal('modalClientGroup');
        note('ok', t('clientGroupSaved', { name: name }));
        loadClientGroups();
        refreshAccountAccessModalIfOpen();
        poll(true);
      });
    }
  }

  var editingApiAccountTarget = null;

  function setEditApiKeyVisible(visible) {
    var inKey = document.getElementById('inEditApiKey');
    var btnToggle = document.getElementById('btnToggleEditApiKey');
    if (inKey) inKey.type = visible ? 'text' : 'password';
    if (btnToggle) {
      btnToggle.setAttribute('aria-pressed', visible ? 'true' : 'false');
      btnToggle.textContent = visible ? t('btnToggleEditApiKeyHide') : t('btnToggleEditApiKeyShow');
    }
  }

  function resetEditApiKeyModalState() {
    editingApiAccountTarget = null;
    var inKey = document.getElementById('inEditApiKey');
    if (inKey) inKey.value = '';
    setEditApiKeyVisible(false);
  }

  function inferEditPreset(acct) {
    if (!acct) return '';
    if (acct.preset && (Object.prototype.hasOwnProperty.call(BYOK_UI_PRESETS, acct.preset) || acct.preset === 'grok')) {
      return acct.preset;
    }
    var up = String(acct.upstream || '').toLowerCase();
    if (up.indexOf('api.miraiapi.com') !== -1) return 'miraiapi';
    if (up.indexOf('api.mwapi.dev') !== -1) return 'mwapi';
    if (up.indexOf('api.x.ai') !== -1) return 'grok';
    return '';
  }

  function openEditApiKeyModal(acct, triggerEl) {
    if (!acct) return;
    resetEditApiKeyModalState();
    editingApiAccountTarget = {
      id: acct.id || null,
      name: acct.name || '',
    };
    var presetId = inferEditPreset(acct);
    var titleEl = document.getElementById('modalEditApiKeyTitle');
    if (titleEl) {
      titleEl.textContent = t('modalEditApiKeyTitle') + (acct.name ? (': ' + acct.name) : '');
    }
    var nameEl = document.getElementById('inEditApiKeyName');
    if (nameEl) nameEl.value = acct.name || '';
    var prioEl = document.getElementById('inEditApiKeyPrio');
    if (prioEl) prioEl.value = String(acct.priority != null ? acct.priority : 0);
    var presetEl = document.getElementById('selEditApiKeyPreset');
    if (presetEl) presetEl.value = presetId;
    var protoEl = document.getElementById('selEditApiKeyProtocol');
    if (protoEl) {
      protoEl.value = (acct.provider === 'codex' || presetId === 'grok') ? 'codex' : 'anthropic';
      protoEl.disabled = presetId === 'grok';
    }
    var defaultModelEl = document.getElementById('inEditApiKeyDefaultModel');
    if (defaultModelEl) defaultModelEl.value = acct.defaultModel || '';
    var authModeEl = document.getElementById('selEditApiKeyAuthMode');
    if (authModeEl) {
      authModeEl.value = acct.authMode || ((acct.provider === 'codex' || presetId === 'mwapi' || presetId === 'miraiapi' || presetId === 'grok') ? 'bearer' : 'x-api-key');
    }
    var upstreamEl = document.getElementById('inEditApiKeyUpstream');
    if (upstreamEl) upstreamEl.value = acct.upstream || '';
    var quotaUrlEl = document.getElementById('inEditApiKeyQuotaUrl');
    if (quotaUrlEl) quotaUrlEl.value = acct.quotaUrl || '';
    var mapAllEl = document.getElementById('chkEditApiKeyMapAll');
    if (mapAllEl) {
      var hasWildcard = Boolean(acct.modelMap && typeof acct.modelMap === 'object' && acct.modelMap['*']);
      mapAllEl.checked = hasWildcard;
    }
    var allowPrivEl = document.getElementById('chkEditApiKeyAllowPrivate');
    if (allowPrivEl) allowPrivEl.checked = Boolean(acct.allowPrivateUpstream);
    openModal('modalEditApiKey', triggerEl || null);
  }

  function applyEditApiKeyPresetSelection(presetId) {
    var protoEl = document.getElementById('selEditApiKeyProtocol');
    var upstreamEl = document.getElementById('inEditApiKeyUpstream');
    var authModeEl = document.getElementById('selEditApiKeyAuthMode');
    var defaultModelEl = document.getElementById('inEditApiKeyDefaultModel');
    var quotaUrlEl = document.getElementById('inEditApiKeyQuotaUrl');
    var allowPrivEl = document.getElementById('chkEditApiKeyAllowPrivate');
    if (presetId === 'grok') {
      if (protoEl) {
        protoEl.value = 'codex';
        protoEl.disabled = true;
      }
      if (upstreamEl && !upstreamEl.value.trim()) upstreamEl.value = 'https://api.x.ai';
      if (authModeEl) authModeEl.value = 'bearer';
      if (defaultModelEl && !defaultModelEl.value.trim()) defaultModelEl.value = 'grok-4-1-fast-non-reasoning';
      if (allowPrivEl) allowPrivEl.checked = false;
      return;
    }
    if (protoEl) protoEl.disabled = false;
    var preset = presetId && Object.prototype.hasOwnProperty.call(BYOK_UI_PRESETS, presetId) ? BYOK_UI_PRESETS[presetId] : null;
    if (!preset) return;
    if (protoEl) protoEl.value = preset.provider;
    if (upstreamEl) upstreamEl.value = preset.upstream;
    if (authModeEl) authModeEl.value = preset.authMode;
    if (defaultModelEl && !defaultModelEl.value.trim()) defaultModelEl.value = preset.defaultModel;
    if (quotaUrlEl) quotaUrlEl.value = preset.quotaUrl;
    if (allowPrivEl) allowPrivEl.checked = Boolean(preset.isLocal);
  }

  function doSaveEditApiKey(btn) {
    if (!editingApiAccountTarget) return;
    var nameEl = document.getElementById('inEditApiKeyName');
    var prioEl = document.getElementById('inEditApiKeyPrio');
    var keyEl = document.getElementById('inEditApiKey');
    var presetEl = document.getElementById('selEditApiKeyPreset');
    var protoEl = document.getElementById('selEditApiKeyProtocol');
    var defaultModelEl = document.getElementById('inEditApiKeyDefaultModel');
    var authModeEl = document.getElementById('selEditApiKeyAuthMode');
    var upstreamEl = document.getElementById('inEditApiKeyUpstream');
    var quotaUrlEl = document.getElementById('inEditApiKeyQuotaUrl');
    var mapAllEl = document.getElementById('chkEditApiKeyMapAll');
    var allowPrivEl = document.getElementById('chkEditApiKeyAllowPrivate');

    var nextName = nameEl ? nameEl.value.trim() : '';
    if (!nextName) {
      note('warn', currentLang === 'pl' ? 'Nazwa konta nie może być pusta' : 'Account name cannot be empty');
      if (nameEl) nameEl.focus();
      return;
    }
    var presetVal = presetEl ? presetEl.value : '';
    var payload = {
      account: editingApiAccountTarget.id || editingApiAccountTarget.name,
      oldName: editingApiAccountTarget.name,
      name: nextName,
      priority: prioEl ? (parseInt(prioEl.value.trim(), 10) || 0) : 0,
      preset: presetVal,
      provider: presetVal === 'grok' ? 'codex' : ((protoEl && protoEl.value) || 'anthropic'),
      defaultModel: defaultModelEl ? defaultModelEl.value.trim() : '',
      authMode: (authModeEl && authModeEl.value) || 'bearer',
      upstream: upstreamEl ? upstreamEl.value.trim() : '',
      quotaUrl: quotaUrlEl ? quotaUrlEl.value.trim() : '',
      mapAllModels: Boolean(mapAllEl && mapAllEl.checked),
      allowPrivateUpstream: Boolean(allowPrivEl && allowPrivEl.checked),
    };
    var newKey = keyEl ? keyEl.value.trim() : '';
    if (newKey) {
      payload.apiKey = newKey;
    }

    if (btn) btn.disabled = true;
    apiCall('/agent-lb/api/accounts/edit', 'POST', payload)
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', t('editApiKeySaved', { name: res.account || nextName }));
          closeModal('modalEditApiKey');
          poll();
        } else {
          note('error', t('editApiKeyErr', { error: res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error') }));
        }
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        note('error', t('editApiKeyErr', { error: (e && e.message) || 'error' }));
      });
  }

  registerModalDismissHandler('modalEditApiKey', function () {
    resetEditApiKeyModalState();
  });

  var selEditApiKeyPresetEl = document.getElementById('selEditApiKeyPreset');
  if (selEditApiKeyPresetEl) {
    selEditApiKeyPresetEl.addEventListener('change', function () {
      applyEditApiKeyPresetSelection(selEditApiKeyPresetEl.value);
    });
  }
  var btnToggleEditApiKeyEl = document.getElementById('btnToggleEditApiKey');
  if (btnToggleEditApiKeyEl) {
    btnToggleEditApiKeyEl.addEventListener('click', function () {
      var inKey = document.getElementById('inEditApiKey');
      setEditApiKeyVisible(Boolean(inKey && inKey.type === 'password'));
    });
  }
  var btnSubmitEditApiKeyEl = document.getElementById('btnSubmitEditApiKey');
  if (btnSubmitEditApiKeyEl) {
    btnSubmitEditApiKeyEl.addEventListener('click', function () {
      doSaveEditApiKey(btnSubmitEditApiKeyEl);
    });
  }
  var btnCloseEditApiKeyEl = document.getElementById('btnCloseEditApiKey');
  if (btnCloseEditApiKeyEl) {
    btnCloseEditApiKeyEl.addEventListener('click', function () {
      dismissModal('modalEditApiKey');
    });
  }
  var btnCancelEditApiKeyEl = document.getElementById('btnCancelEditApiKey');
  if (btnCancelEditApiKeyEl) {
    btnCancelEditApiKeyEl.addEventListener('click', function () {
      dismissModal('modalEditApiKey');
    });
  }

  function doAddOAuth(btn) {
    var jsonStr = document.getElementById('inOAuthJson').value.trim();
    var access = document.getElementById('inOAuthAccess').value.trim();
    var refresh = document.getElementById('inOAuthRefresh').value.trim();
    var name = document.getElementById('inOAuthName').value.trim();
    var prio = parseInt(document.getElementById('inOAuthPrio').value.trim(), 10) || 0;

    if (!jsonStr && !access) {
      note('error', currentLang === 'pl' ? 'Podaj token AccessToken lub wklej JSON poświadczeń' : 'Provide AccessToken or paste credentials JSON');
      return;
    }
    btn.disabled = true;
    apiCall('/agent-lb/api/accounts/add', 'POST', {
      type: 'oauth',
      credentialsJson: jsonStr || null,
      accessToken: access || null,
      refreshToken: refresh || null,
      name: name,
      priority: prio,
      provider: getSelectedAddProvider(),
    })
      .then(function (res) {
        btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Dodano konto OAuth "' + res.account + '"') : ('Added OAuth account "' + res.account + '"'));
          document.getElementById('inOAuthJson').value = '';
          document.getElementById('inOAuthAccess').value = '';
          document.getElementById('inOAuthRefresh').value = '';
          document.getElementById('inOAuthName').value = '';
          closeModal('modalAddAccount');
          poll();
        } else {
          note('error', 'Błąd dodawania konta: ' + (res.error || 'nieznany błąd'));
        }
      })
      .catch(function (e) {
        btn.disabled = false;
        note('error', 'Błąd dodawania konta: ' + e.message);
      });
  }

  function doAddImportPath(btn) {
    var path = document.getElementById('inImportPath').value.trim();
    var name = document.getElementById('inImportPathName').value.trim();
    var prio = parseInt(document.getElementById('inImportPathPrio').value.trim(), 10) || 0;
    if (!path) {
      note('error', currentLang === 'pl' ? 'Ścieżka do pliku poświadczeń jest wymagana' : 'Credentials file path is required');
      return;
    }
    btn.disabled = true;
    apiCall('/agent-lb/api/accounts/add', 'POST', {
      type: 'import',
      importFrom: path,
      name: name,
      priority: prio,
      provider: getSelectedAddProvider(),
    })
      .then(function (res) {
        btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Zaimportowano konto "' + res.account + '" z pliku ' + path) : ('Imported account "' + res.account + '" from file ' + path));
          document.getElementById('inImportPathName').value = '';
          closeModal('modalAddAccount');
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd importu: ' : 'Import error: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        btn.disabled = false;
        note('error', 'Błąd importu: ' + e.message);
      });
  }

  function updateAddAccountProviderUI() {
    var selected = getSelectedAddProvider();
    var isCodex = selected === 'codex';
    var isMwapi = selected === 'mwapi';
    var isMiraiapi = selected === 'miraiapi';
    var isGrok = selected === 'grok';
    var apiKeyOnly = isMwapi || isMiraiapi;

    var titleEl = document.getElementById('modalAddAccountTitle');
    if (titleEl) {
      titleEl.textContent = isGrok
        ? t('modalAddGrokTitle')
        : isMwapi
        ? (currentLang === 'pl' ? 'Dodaj konto MWAPI (api.mwapi.dev)' : 'Add MWAPI Account (api.mwapi.dev)')
        : isMiraiapi
        ? (currentLang === 'pl' ? 'Dodaj konto MiraiAPI (api.miraiapi.com)' : 'Add MiraiAPI Account (api.miraiapi.com)')
        : isCodex
          ? (currentLang === 'pl' ? 'Dodaj konto OpenAI Codex' : 'Add OpenAI Codex Account')
          : (currentLang === 'pl' ? 'Dodaj konto Claude (Anthropic)' : 'Add Claude (Anthropic) Account');
    }

    var lblApiKey = document.getElementById('lblApiKey');
    if (lblApiKey) {
      lblApiKey.textContent = isGrok
        ? t('lblApiKeyGrok')
        : isMwapi
        ? t('lblApiKeyMwapi')
        : isMiraiapi
        ? t('lblApiKeyMiraiapi')
        : isCodex
          ? (currentLang === 'pl' ? 'Klucz API OpenAI (sk-...) *' : 'OpenAI Platform API Key (sk-...) *')
          : (currentLang === 'pl' ? 'Klucz API Anthropic Console (sk-ant-...) *' : 'Anthropic Console API Key (sk-ant-...) *');
    }
    var inApiKey = document.getElementById('inApiKey');
    if (inApiKey) inApiKey.placeholder = isGrok ? 'xai-...' : (isMwapi || isMiraiapi ? 'sk-...' : (isCodex ? 'sk-proj-...' : 'sk-ant-api03-...'));
    var inApiKeyName = document.getElementById('inApiKeyName');
    if (inApiKeyName) inApiKeyName.placeholder = isGrok ? 'grok-1' : (isMwapi ? 'np. mwapi-1' : (isMiraiapi ? 'np. miraiapi-1' : (isCodex ? 'np. codex-api-1' : 'np. api-console-1')));

    var mwapiHint = document.getElementById('mwapiHintBox');
    if (mwapiHint) mwapiHint.style.display = isMwapi ? 'block' : 'none';
    var miraiapiHint = document.getElementById('miraiapiHintBox');
    if (miraiapiHint) miraiapiHint.style.display = isMiraiapi ? 'block' : 'none';
    var protocolRow = document.getElementById('mwapiProtocolRow');
    if (protocolRow) protocolRow.style.display = (isMwapi || isMiraiapi) ? 'block' : 'none';
    var customBox = document.getElementById('apiKeyCustomBox');
    if (customBox) customBox.hidden = isGrok;
    var upstreamEl = document.getElementById('inApiKeyUpstream');
    var authModeEl = document.getElementById('selApiKeyAuthMode');
    var defaultModelEl = document.getElementById('inApiKeyDefaultModel');
    var mapAllEl = document.getElementById('chkApiKeyMapAll');
    var quotaUrlEl = document.getElementById('inApiKeyQuotaUrl');
    var isInlinePresetMarker = function (el) {
      var marker = el && el.dataset ? el.dataset.presetValue : '';
      return marker === 'mwapi' || marker === 'miraiapi';
    };
    var inlinePreset = isMwapi
      ? { id: 'mwapi', upstream: 'https://api.mwapi.dev', defaultModel: 'claude-sonnet-5', quotaUrl: 'https://api.mwapi.dev/usage' }
      : isMiraiapi
        ? { id: 'miraiapi', upstream: 'https://api.miraiapi.com', defaultModel: 'deepseek-v4.1-flash-1214', quotaUrl: 'https://miraiapi.com/usage/' }
        : null;
    if (inlinePreset) {
      if (customBox) customBox.open = true;
      if (upstreamEl && (!upstreamEl.value || isInlinePresetMarker(upstreamEl))) {
        upstreamEl.value = inlinePreset.upstream;
        upstreamEl.dataset.presetValue = inlinePreset.id;
      }
      if (authModeEl) authModeEl.value = 'bearer';
      if (defaultModelEl && (!defaultModelEl.value || isInlinePresetMarker(defaultModelEl))) {
        defaultModelEl.value = inlinePreset.defaultModel;
        defaultModelEl.dataset.presetValue = inlinePreset.id;
      }
      if (mapAllEl) mapAllEl.checked = true;
      if (quotaUrlEl && (!quotaUrlEl.value || isInlinePresetMarker(quotaUrlEl))) {
        quotaUrlEl.value = inlinePreset.quotaUrl;
        quotaUrlEl.dataset.presetValue = inlinePreset.id;
      }
    } else {
      if (customBox) customBox.open = false;
      if (upstreamEl && isInlinePresetMarker(upstreamEl)) {
        upstreamEl.value = '';
        delete upstreamEl.dataset.presetValue;
      }
      if (authModeEl) authModeEl.value = isCodex ? 'bearer' : 'x-api-key';
      if (defaultModelEl && isInlinePresetMarker(defaultModelEl)) {
        defaultModelEl.value = '';
        delete defaultModelEl.dataset.presetValue;
      }
      if (mapAllEl) mapAllEl.checked = false;
      if (quotaUrlEl && isInlinePresetMarker(quotaUrlEl)) {
        quotaUrlEl.value = '';
        delete quotaUrlEl.dataset.presetValue;
      }
    }

    ['tabBtnOAuth', 'tabBtnImport', 'tabBtnBrowserOAuth', 'tabBtnApiKey'].forEach(function (id) {
      var tabEl = document.getElementById(id);
      if (!tabEl) return;
      if (id === 'tabBtnApiKey') tabEl.style.display = '';
      else tabEl.style.display = (apiKeyOnly || isGrok) ? 'none' : '';
    });
    var tabsBar = document.getElementById('addAccountTabs');
    if (tabsBar) tabsBar.style.display = '';
    var dcBtn = document.getElementById('tabBtnDeviceCode');
    if (dcBtn) {
      dcBtn.style.display = (isCodex || isGrok) ? '' : 'none';
      dcBtn.textContent = isGrok
        ? (currentLang === 'pl' ? 'Konto z subskrypcją' : 'Subscription Sign-In')
        : t('tabBtnDeviceCode');
    }
    var deviceHelp = document.getElementById('pDeviceCodeHelp');
    if (deviceHelp) {
      deviceHelp.textContent = isGrok
        ? (currentLang === 'pl'
          ? 'Kliknij niebieski przycisk. Pojawi się link. Otwórz go i zaloguj się. Hasło zostaje u xAI. Strona może napisać Cursor. To normalne.'
          : 'Click the blue button. A link will appear. Open it and sign in. The password stays with xAI. The page may say Cursor. That is expected.')
        : (currentLang === 'pl'
          ? 'Zaloguj się na konto OpenAI Codex / ChatGPT za pomocą kodu urządzenia. Idealne dla serwerów i sesji SSH bez przeglądarki.'
          : 'Sign in to OpenAI Codex / ChatGPT with a device code. Useful on servers and SSH sessions without a browser.');
    }
    var startDc = document.getElementById('btnStartDeviceCode');
    if (startDc && !startDc.disabled) {
      startDc.textContent = isGrok
        ? (currentLang === 'pl' ? 'Pokaż link logowania' : 'Show the sign-in link')
        : (currentLang === 'pl' ? 'Rozpocznij logowanie kodem' : 'Start Device Code Login');
    }
    if (isGrok) {
      selectTab('DeviceCode');
    } else if (!isCodex && document.getElementById('tabContentDeviceCode') && document.getElementById('tabContentDeviceCode').style.display === 'block') {
      selectTab('ApiKey');
    }
    if (apiKeyOnly) {
      var apiKeyBtn = document.getElementById('tabBtnApiKey');
      if (apiKeyBtn) apiKeyBtn.click();
    }

    var pOAuth = document.getElementById('pOAuthHelp');
    if (pOAuth) {
      var credPath = isCodex ? '~/.codex/auth.json' : '~/.claude/.credentials.json';
      pOAuth.textContent = '';
      pOAuth.appendChild(document.createTextNode(currentLang === 'pl' ? 'Wklej zawartość pliku ' : 'Paste content of '));
      pOAuth.appendChild(el('code', '', credPath));
      pOAuth.appendChild(document.createTextNode(currentLang === 'pl' ? ' lub podaj tokeny z sesji OAuth:' : ' or OAuth session tokens:'));
    }
    var inOAuthJson = document.getElementById('inOAuthJson');
    if (inOAuthJson) {
      inOAuthJson.placeholder = isCodex
        ? '{"tokens":{"access_token":"...","refresh_token":"...","account_id":"..."}}'
        : '{"claudeAiOauth":{"accessToken":"...","refreshToken":"...","expiresAt":...}}';
    }

    var inImportPath = document.getElementById('inImportPath');
    if (inImportPath) {
      if (!inImportPath.dataset.customized) {
        inImportPath.value = isCodex ? '~/.codex/auth.json' : '~/.claude/.credentials.json';
      }
    }

    var pBrowser = document.getElementById('pBrowserOAuthHelp');
    if (pBrowser) {
      pBrowser.textContent = isCodex
        ? (currentLang === 'pl' ? 'Zaloguj się na konto OpenAI Codex / ChatGPT w przeglądarce za pomocą bezpiecznego przepływu PKCE.' : 'Sign in to OpenAI Codex / ChatGPT account in browser using PKCE flow.')
        : (currentLang === 'pl' ? 'Zaloguj się na konto Claude w przeglądarce za pomocą bezpiecznego przepływu PKCE.' : 'Sign in to Claude account in browser using secure PKCE flow.');
    }
    var btnStart = document.getElementById('btnStartOAuth');
    if (btnStart) {
      btnStart.textContent = isCodex ? (currentLang === 'pl' ? 'Rozpocznij logowanie OpenAI Codex' : 'Start OpenAI Codex Login') : (currentLang === 'pl' ? 'Rozpocznij logowanie Claude' : 'Start Claude Login');
    }
    var pStep2 = document.getElementById('pOAuthStep2Help');
    if (pStep2) {
      pStep2.textContent = isCodex
        ? (currentLang === 'pl' ? '2. Zaloguj się w OpenAI / ChatGPT i skopiuj kod autoryzacyjny lub adres URL (http://localhost:1455/auth/callback?code=...):' : '2. Sign in to OpenAI / ChatGPT and copy authorization code or callback URL:')
        : (currentLang === 'pl' ? '2. Zaloguj się w Claude.ai i skopiuj kod autoryzacyjny lub pełny adres URL:' : '2. Sign in to Claude.ai and copy authorization code or callback URL:');
    }
  }

  function doStartOAuth(btn) {
    if (btn) btn.disabled = true;
    var authWindow = null;
    try {
      authWindow = window.open('about:blank', '_blank');
    } catch (_e) {
      authWindow = null;
    }

    var prov = getSelectedAddProvider();
    note('ok', (currentLang === 'pl' ? 'Inicjowanie logowania w przeglądarce (' : 'Starting browser login (') + (prov === 'codex' ? 'OpenAI Codex' : 'Claude') + ')...');
    apiCall('/agent-lb/oauth/start?provider=' + encodeURIComponent(prov), 'GET')
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (!res || !res.ok) {
          if (authWindow) authWindow.close();
          note('error', (currentLang === 'pl' ? 'Nie można zainicjować logowania: ' : 'Cannot initiate login: ') + (res ? res.error : (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
          return;
        }
        pendingOAuthState = res.state;
        if (authWindow) {
          authWindow.location.href = res.authUrl;
        }
        var link = document.getElementById('oauthLink');
        if (link) link.href = res.authUrl;
        document.getElementById('oauthStep1').style.display = 'none';
        document.getElementById('oauthStep2').style.display = 'block';
        note('ok', (currentLang === 'pl' ? ('Otwarto stronę logowania ' + (prov === 'codex' ? 'OpenAI' : 'Claude') + '. Po zatwierdzeniu wklej kod poniżej.') : ('Opened ' + (prov === 'codex' ? 'OpenAI' : 'Claude') + ' login page. After approving, paste code below.')));
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        if (authWindow) authWindow.close();
        note('error', (currentLang === 'pl' ? 'Błąd logowania OAuth: ' : 'OAuth login error: ') + e.message);
      });
  }
  var deviceCodePollTimer = null;
  var pendingDeviceAuthId = null;

  function doStartDeviceCode(btn) {
    if (btn) btn.disabled = true;
    var loginProvider = getSelectedAddProvider() === 'grok' ? 'grok' : 'codex';
    var queueToken = getReloginQueueToken();
    var deviceHelp = document.getElementById('pDeviceCodeHelp');
    if (loginProvider === 'grok') {
      if (btn) btn.textContent = currentLang === 'pl' ? 'Szukam linku...' : 'Looking for the link...';
      if (deviceHelp) deviceHelp.textContent = currentLang === 'pl'
        ? 'Szukam linku. Za chwilę pokażę go w tym oknie.'
        : 'Looking for the link. It will show up in this window.';
    }
    note('ok', loginProvider === 'grok'
      ? (currentLang === 'pl' ? 'Przygotowuję link logowania Grok...' : 'Preparing the Grok sign-in link...')
      : (currentLang === 'pl' ? 'Inicjowanie logowania kodem urządzenia (Codex)...' : 'Starting device code login (Codex)...'));
    apiCall('/agent-lb/oauth/device-start', 'POST', { provider: loginProvider })
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (btn && loginProvider === 'grok') btn.textContent = currentLang === 'pl' ? 'Pokaż link logowania' : 'Show the sign-in link';
        if (!res || !res.ok) {
          var errText = 'Nie można zainicjować logowania: ' + (res ? res.error : 'nieznany błąd');
          if (deviceHelp && loginProvider === 'grok') deviceHelp.textContent = errText;
          note('error', errText);
          return;
        }
        pendingDeviceAuthId = res.deviceAuthId;
        var urlEl = document.getElementById('deviceCodeUrl');
        urlEl.href = res.verificationUrl || '#';
        urlEl.textContent = res.verificationUrl || (currentLang === 'pl' ? 'Czekam na link...' : 'Waiting for the link...');
        var codeBlock = document.getElementById('deviceCodeCodeBlock');
        if (codeBlock) codeBlock.style.display = res.userCode ? '' : 'none';
        var codeValue = document.getElementById('deviceCodeValue');
        if (codeValue) codeValue.textContent = res.userCode || '';
        document.getElementById('deviceCodeStep1').style.display = 'none';
        document.getElementById('deviceCodeStep2').style.display = 'block';
        var dcStatus = document.getElementById('deviceCodeStatus');
        if (dcStatus) {
          dcStatus.textContent = '';
          dcStatus.appendChild(svgIcon('clock', 'ico-sm'));
          dcStatus.appendChild(document.createTextNode(' ' + (currentLang === 'pl' ? 'Oczekiwanie na zatwierdzenie kodu...' : 'Waiting for code approval...')));
        }
        note('ok', res.userCode
          ? (currentLang === 'pl' ? ('Kod urządzenia: ' + res.userCode + '. Otwórz link i wpisz kod.') : ('Device code: ' + res.userCode + '. Open link and enter the code.'))
          : (currentLang === 'pl' ? 'Otwórz link i zaloguj konto Grok.' : 'Open the link and sign in to Grok.'));

        var interval = (res.interval || 5) * 1000;
        deviceCodePollTimer = setInterval(function () {
          var name = document.getElementById('inDeviceCodeName').value.trim();
          var prio = parseInt(document.getElementById('inDeviceCodePrio').value.trim(), 10) || 0;
          apiCall('/agent-lb/oauth/device-poll', 'POST', {
            deviceAuthId: pendingDeviceAuthId,
            userCode: res.userCode || '',
            name: name,
            priority: prio,
          })
            .then(function (pollRes) {
              if (!pollRes) return;
              if (pollRes.ok && pollRes.status === 'complete') {
                clearInterval(deviceCodePollTimer);
                deviceCodePollTimer = null;
                note('ok', (currentLang === 'pl' ? 'Zautoryzowano konto "' : 'Authorized account "') + pollRes.account + '"' + (pollRes.email ? ' (' + pollRes.email + ')' : ''));
                document.getElementById('deviceCodeStep1').style.display = 'block';
                document.getElementById('deviceCodeStep2').style.display = 'none';
                document.getElementById('inDeviceCodeName').value = '';
                pendingDeviceAuthId = null;
                poll();
                if (queueToken != null && reloginQueue.active) {
                  advanceReloginQueue(queueToken);
                } else {
                  closeModal('modalAddAccount');
                }
              } else if (!pollRes.ok) {
                clearInterval(deviceCodePollTimer);
                deviceCodePollTimer = null;
                var dcErrStatus = document.getElementById('deviceCodeStatus');
                if (dcErrStatus) {
                  dcErrStatus.textContent = '';
                  dcErrStatus.appendChild(svgIcon('alert', 'ico-sm'));
                  dcErrStatus.appendChild(document.createTextNode(' ' + (pollRes.error || (currentLang === 'pl' ? 'Błąd autoryzacji' : 'Authorization error'))));
                }
                note('error', pollRes.error || (currentLang === 'pl' ? 'Błąd autoryzacji kodem urządzenia' : 'Device code authorization error'));
              }
              // else status === 'pending' — keep polling
            })
            .catch(function () {
              // transient error, keep polling
            });
        }, interval);
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        if (btn && loginProvider === 'grok') btn.textContent = currentLang === 'pl' ? 'Pokaż link logowania' : 'Show the sign-in link';
        var errText = (currentLang === 'pl' ? 'Błąd logowania kodem urządzenia: ' : 'Device code login error: ') + e.message;
        if (deviceHelp && loginProvider === 'grok') deviceHelp.textContent = errText;
        note('error', errText);
      });
  }

  registerModalDismissHandler('modalAddAccount', function () {
    if (deviceCodePollTimer) {
      clearInterval(deviceCodePollTimer);
      deviceCodePollTimer = null;
    }
    pendingDeviceAuthId = null;
    var dc1 = document.getElementById('deviceCodeStep1');
    var dc2 = document.getElementById('deviceCodeStep2');
    if (dc1) dc1.style.display = 'block';
    if (dc2) dc2.style.display = 'none';
    if (!reloginQueue.advancing && reloginQueue.active) clearReloginQueue(false);
    closeModal('modalAddAccount', { skipOnClose: true });
  });


  function doCompleteOAuth(btn) {
    var code = document.getElementById('inOAuthCode').value.trim();
    var name = document.getElementById('inOAuthFlowName').value.trim();
    var prio = parseInt(document.getElementById('inOAuthFlowPrio').value.trim(), 10) || 0;
    if (!code) {
      note('error', currentLang === 'pl' ? 'Wklej kod autoryzacyjny lub pełny adres URL' : 'Paste authorization code or full callback URL');
      return;
    }
    if (!pendingOAuthState) {
      note('error', currentLang === 'pl' ? 'Brak aktywnej sesji logowania. Rozpocznij logowanie ponownie.' : 'No active login session. Start login again.');
      return;
    }
    btn.disabled = true;
    apiCall('/agent-lb/oauth/complete', 'POST', {
      code: code,
      state: pendingOAuthState,
      name: name,
      priority: prio,
      provider: getSelectedAddProvider(),
    })
      .then(function (res) {
        btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', 'Zautoryzowano konto "' + res.account + '"' + (res.email ? ' (' + res.email + ')' : ''));
          document.getElementById('inOAuthCode').value = '';
          document.getElementById('inOAuthFlowName').value = '';
          document.getElementById('oauthStep1').style.display = 'block';
          document.getElementById('oauthStep2').style.display = 'none';
          closeModal('modalAddAccount');
          pendingOAuthState = null;
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd autoryzacji: ' : 'Authorization error: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        btn.disabled = false;
        note('error', 'Błąd autoryzacji: ' + e.message);
      });
  }

  var currentReloginAccount = null;
  var currentReloginPriority = 0;
  var currentReloginProvider = 'anthropic';

  function selectReloginTab(tab) {
    var tabs = ['Browser', 'Json', 'Import'];
    tabs.forEach(function (t) {
      var btn = document.getElementById('tabBtnRelogin' + t);
      var content = document.getElementById('tabContentRelogin' + t);
      if (btn && content) {
        if (t === tab) {
          btn.className = 'tab-btn active';
          content.style.display = 'block';
        } else {
          btn.className = 'tab-btn';
          content.style.display = 'none';
        }
      }
    });
  }

  function startReLogin(accountName, priority, provider, opts) {
    currentReloginAccount = accountName || '';
    currentReloginPriority = priority != null ? priority : 0;
    currentReloginProvider = provider || 'anthropic';
    if (currentReloginProvider === 'grok') {
      openAddAccountModal('grok');
      var dcName = document.getElementById('inDeviceCodeName');
      if (dcName) dcName.value = accountName || '';
      var dcPrio = document.getElementById('inDeviceCodePrio');
      if (dcPrio) dcPrio.value = priority != null ? String(priority) : '0';
      return;
    }
    var isCodex = currentReloginProvider === 'codex';
    var isDeadRefresh = !!(opts && opts.deadRefreshToken);

    var titleEl = document.getElementById('reloginAccountTitle');
    if (titleEl) titleEl.textContent = accountName + (isCodex ? ' (OpenAI Codex)' : ' (Claude)');
    var descEl = document.getElementById('reloginDesc');
    if (descEl) descEl.textContent = isCodex ? t('reloginCodexDesc') : t('reloginDesc');
    var reasonBanner = document.getElementById('reloginReasonBanner');
    if (reasonBanner) {
      reasonBanner.textContent = isDeadRefresh ? t('reloginDeadRefreshBanner') : t('reloginExpiredBanner');
      reasonBanner.classList.remove('is-hidden');
      reasonBanner.classList.toggle('is-dead-refresh', isDeadRefresh);
    }
    var s1Title = document.getElementById('reloginStep1Title');
    if (s1Title) s1Title.textContent = isCodex ? t('reloginCodexStep1Title') : t('reloginStep1Title');
    var s1Desc = document.getElementById('reloginStep1Desc');
    if (s1Desc) {
      s1Desc.textContent = '';
      s1Desc.appendChild(document.createTextNode((isCodex ? t('reloginCodexStep1Desc') : t('reloginStep1Desc')) + ' ('));
      var emailBold = document.createElement('b');
      emailBold.id = 'reloginStep1Email';
      emailBold.textContent = accountName || '';
      s1Desc.appendChild(emailBold);
      s1Desc.appendChild(document.createTextNode(')'));
    }
    var s2Desc = document.getElementById('reloginStep2Desc');
    if (s2Desc) s2Desc.textContent = isCodex ? t('reloginCodexStep2Desc') : t('reloginStep2Desc');
    var email2 = document.getElementById('reloginStep2Email');
    if (email2) email2.textContent = accountName;

    var s1Btn = document.getElementById('btnStartReloginOAuth');
    if (s1Btn) setBtnIconLabel(s1Btn, 'globe', isCodex ? (currentLang === 'pl' ? 'Otwórz logowanie OpenAI Codex w nowej karcie' : 'Open OpenAI Codex login in new tab') : (currentLang === 'pl' ? 'Otwórz logowanie Claude.ai w nowej karcie' : 'Open Claude.ai login in new tab'));

    var inImportPath = document.getElementById('inReloginImportPath');
    if (inImportPath) inImportPath.value = isCodex ? '~/.codex/auth.json' : '~/.claude/.credentials.json';

    var inJson = document.getElementById('inReloginJson');
    if (inJson) {
      inJson.value = '';
      inJson.placeholder = isCodex ? '{"tokens":{"access_token":"...","refresh_token":"...","account_id":"..."}}' : '{"claudeAiOauth":{"accessToken":"...","refreshToken":"..."}}';
    }

    var inCode = document.getElementById('inReloginOAuthCode');
    if (inCode) {
      inCode.value = '';
      inCode.placeholder = isCodex ? (currentLang === 'pl' ? 'Wklej kod lub URL callback (http://localhost:1455/auth/callback?code=...)' : 'Paste code or callback URL (http://localhost:1455/auth/callback?code=...)') : (currentLang === 'pl' ? 'Wklej kod lub URL callback (https://claude.ai/oauth/callback?code=...)' : 'Paste code or callback URL (https://claude.ai/oauth/callback?code=...)');
    }

    var step1 = document.getElementById('reloginOAuthStep1');
    if (step1) step1.style.display = 'block';
    var step2 = document.getElementById('reloginOAuthStep2');
    if (step2) step2.style.display = 'none';

    selectReloginTab('Browser');
    openModal('modalRelogin');
  }

  function doStartReloginOAuth(btn) {
    if (btn) btn.disabled = true;
    var authWindow = null;
    try {
      authWindow = window.open('about:blank', '_blank');
    } catch {}

    var startUrl = '/agent-lb/oauth/start?provider=' + encodeURIComponent(currentReloginProvider || 'anthropic');
    apiCall(startUrl, 'GET')
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (!res || !res.ok) {
          if (authWindow) authWindow.close();
          note('error', 'Nie można zainicjować logowania: ' + (res ? res.error : 'nieznany błąd'));
          return;
        }
        pendingOAuthState = res.state;
        if (authWindow) {
          authWindow.location.href = res.authUrl;
        }
        var link = document.getElementById('reloginOAuthLink');
        if (link) link.href = res.authUrl;
        var step1 = document.getElementById('reloginOAuthStep1');
        if (step1) step1.style.display = 'none';
        var step2 = document.getElementById('reloginOAuthStep2');
        if (step2) step2.style.display = 'block';
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        if (authWindow) authWindow.close();
        note('error', 'Błąd logowania OAuth: ' + e.message);
      });
  }

  function doCompleteReloginOAuth(btn) {
    var code = document.getElementById('inReloginOAuthCode').value.trim();
    if (!code) {
      note('error', 'Wklej kod autoryzacyjny lub pełny adres URL');
      return;
    }
    if (!pendingOAuthState) {
      note('error', 'Brak aktywnej sesji logowania. Rozpocznij logowanie ponownie.');
      return;
    }
    if (btn) btn.disabled = true;
    var queueToken = getReloginQueueToken();
    apiCall('/agent-lb/oauth/complete', 'POST', {
      code: code,
      state: pendingOAuthState,
      name: currentReloginAccount,
      priority: currentReloginPriority,
      provider: currentReloginProvider,
    })
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Zalogowano pomyślnie! Sesja konta "' + res.account + '" została odnowiona.') : ('Logged in successfully! Session for account "' + res.account + '" has been renewed.'));
          pendingOAuthState = null;
          if (queueToken != null && reloginQueue.active) {
            advanceReloginQueue(queueToken);
          } else if (!reloginQueue.active) {
            closeModal('modalRelogin');
          }
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd logowania: ' : 'Login error: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        note('error', 'Błąd autoryzacji: ' + e.message);
      });
  }

  function doSubmitReloginJson(btn) {
    var raw = document.getElementById('inReloginJson').value.trim();
    if (!raw) {
      note('error', currentLang === 'pl' ? 'Wklej treść JSON poświadczeń' : 'Paste credentials JSON content');
      return;
    }
    if (btn) btn.disabled = true;
    var queueToken = getReloginQueueToken();
    apiCall('/agent-lb/api/accounts/add', 'POST', {
      type: 'oauth',
      credentialsJson: raw,
      name: currentReloginAccount,
      priority: currentReloginPriority,
      provider: currentReloginProvider,
    })
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Zaktualizowano poświadczenia dla konta "' + res.account + '"') : ('Updated credentials for account "' + res.account + '"'));
          if (queueToken != null && reloginQueue.active) {
            advanceReloginQueue(queueToken);
          } else if (!reloginQueue.active) {
            closeModal('modalRelogin');
          }
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd aktualizacji konta: ' : 'Error updating account: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        note('error', 'Błąd: ' + e.message);
      });
  }

  function doSubmitReloginImport(btn) {
    var path = document.getElementById('inReloginImportPath').value.trim();
    if (!path) {
      note('error', currentLang === 'pl' ? 'Podaj ścieżkę do pliku na serwerze' : 'Provide file path on server');
      return;
    }
    if (btn) btn.disabled = true;
    var queueToken = getReloginQueueToken();
    apiCall('/agent-lb/api/accounts/add', 'POST', {
      type: 'import',
      importFrom: path,
      name: currentReloginAccount,
      priority: currentReloginPriority,
      provider: currentReloginProvider,
    })
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Zaimportowano nowe poświadczenia dla konta "' + res.account + '"') : ('Imported new credentials for account "' + res.account + '"'));
          if (queueToken != null && reloginQueue.active) {
            advanceReloginQueue(queueToken);
          } else if (!reloginQueue.active) {
            closeModal('modalRelogin');
          }
          poll();
        } else {
          note('error', 'Błąd importu: ' + (res.error || 'nieznany błąd'));
        }
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        note('error', 'Błąd: ' + e.message);
      });
  }

  function updateModalCommands(name, key) {
    var realKey = (key && !key.includes('...')) ? key : (cachedClientKeys[name] || key || '');
    if (name === '__primary__' && primaryAdminKey) realKey = primaryAdminKey;
    var hostUrl = window.location.origin;
    var cmdKey = '$AGENT_LB_API_KEY';
    function keyedPipe(script, runner) {
      return workstationSetupCommand(hostUrl, script, runner === 'node -' ? 'node' : 'bash');
    }

    var station = setupStationPolicies.find(function (entry) { return entry.name === name; });
    var agylbAllowed = stationCanUseAgylb(station);
    var canEnableAgylb = !!station && !station.allowCredentialRelay && stationCanUseAgylb({ ...station, allowCredentialRelay: true });
    document.getElementById('btnEnableSetupAgylb').style.display = canEnableAgylb ? '' : 'none';
    var agylbCheckbox = document.getElementById('chkSetupAgylb');
    if (agylbCheckbox) {
      agylbCheckbox.disabled = !agylbAllowed;
      if (!agylbAllowed) agylbCheckbox.checked = false;
      else if (setupAgylbUserChoice === null) agylbCheckbox.checked = true;
      else agylbCheckbox.checked = setupAgylbUserChoice;
    }
    var includeAgylb = agylbAllowed && agylbCheckbox && agylbCheckbox.checked;
    document.getElementById('cmdSetupAgylb').textContent = agylbAllowed ? workstationSetupCommand(hostUrl, '/agylb-setup.sh') : '';
    document.getElementById('btnCopySetupAgylb').disabled = !agylbAllowed;
    var cmdAgylbPs = document.getElementById('cmdSetupAgylbPs');
    if (cmdAgylbPs) cmdAgylbPs.textContent = agylbAllowed ? workstationSetupCommand(hostUrl, '/agylb-setup.ps1', 'ps') : '';
    var btnCopyAgylbPs = document.getElementById('btnCopySetupAgylbPs');
    if (btnCopyAgylbPs) btnCopyAgylbPs.disabled = !agylbAllowed;
    var agylbStatus = document.getElementById('setupAgylbStatus');
    if (agylbStatus) agylbStatus.textContent = agylbAllowed
      ? 'Pula Google dostępna. Po instalacji: agylb doctor, agylb (standardowo), agylb-yolo (bez pytań o akceptację), agylb --continue.'
      : t(canEnableAgylb ? 'setupAgylbNoAccess' : 'setupAgylbRestricted');
    var included = document.getElementById('setupAgylbIncluded');
    if (included) included.style.display = includeAgylb ? '' : 'none';
    var includedPs = document.getElementById('setupAgylbIncludedPs');
    if (includedPs) includedPs.style.display = includeAgylb ? '' : 'none';

    var elName = document.getElementById('createdClientName');
    if (elName) elName.textContent = name || 'stacja';
    var elKey = document.getElementById('createdClientKey');
    modalStationKey = realKey && !realKey.includes('...') ? realKey : '';
    if (elKey) elKey.textContent = modalKeyVisible && modalStationKey ? modalStationKey : '••••••••••••';
    var copyKey = document.getElementById('btnCopyCreatedKey');
    if (copyKey) copyKey.disabled = !modalStationKey;

    var cmdBashMain = workstationSetupCommand(hostUrl, '/setup.sh', 'bash', includeAgylb);
    var cmdPsMain = workstationSetupCommand(hostUrl, '/setup.ps1', 'ps', includeAgylb);

    var elBashMain = document.getElementById('cmdSetupBashMain');
    if (elBashMain) elBashMain.textContent = cmdBashMain;

    // Prompt dla agenta AI: bez klucza w treści — agent czyta go z AGENT_LB_API_KEY.
    var elAgentPrompt = document.getElementById('cmdAgentPrompt');
    if (elAgentPrompt) {
      elAgentPrompt.textContent = [
        'Skonfiguruj ten host pod AgentLB (Claude Code, Codex, Grok, jcode w piaskownicy, VS Code' + (includeAgylb ? ', AGY przez agylb' : '') + ') dokładnie według instrukcji z ' + hostUrl + '/agent-prompt.md',
        '(pobierz ją: curl -fsSL ' + hostUrl + '/agent-prompt.md) i wykonaj wszystkie kroki z weryfikacją.',
        'Nazwa stacji w AgentLB: ' + (name && name !== '__primary__' ? name : '<nazwa stacji>') + '.',
        'Klucz stacji jest w zmiennej środowiskowej AGENT_LB_API_KEY — nigdy nie wypisuj jego wartości.',
        includeAgylb ? 'Użytkownik wybrał agylb: zainstaluj je i sprawdź dostęp do puli Google.' : 'agylb nie jest wybrane: nie instaluj go i nie zmieniaj uprawnień stacji.',
        'Na końcu zdaj mi raport prostym językiem po polsku.'
      ].join('\n');
    }
    var elJcodeSetup = document.getElementById('cmdJcodeSetupBash');
    if (elJcodeSetup) elJcodeSetup.textContent = keyedPipe('/jcode-setup.sh', 'bash');
    var lnkAgentPrompt = document.getElementById('lnkAgentPrompt');
    if (lnkAgentPrompt) lnkAgentPrompt.href = hostUrl + '/agent-prompt.md';
    var elPsMain = document.getElementById('cmdSetupPowershellMain');
    if (elPsMain) elPsMain.textContent = cmdPsMain;

    var cmdBash = keyedPipe('/claude-setup.sh', 'bash');
    var cmdCodexBash = keyedPipe('/codex-setup.sh', 'bash');
    var cmdAgentBash = [
      '# OpenCode, Hermes Agent, Aider (zmienne OpenAI / Anthropic):',
      'export OPENAI_BASE_URL="' + hostUrl + '/v1"',
      'export OPENAI_API_KEY="' + cmdKey + '"',
      'export ANTHROPIC_BASE_URL="' + hostUrl + '"',
      'export ANTHROPIC_API_KEY="' + cmdKey + '"',
      'export AGENT_LB_API_KEY="' + cmdKey + '"'
    ].join('\n');

    var cmdPs = workstationSetupCommand(hostUrl, '/claude-setup.ps1', 'ps');
    var cmdCodexPs = workstationSetupCommand(hostUrl, '/codex-setup.ps1', 'ps');
    var cmdAgentPs = workstationSetupCommand(hostUrl, '/agent-setup.ps1', 'ps');

    var cmdNode = keyedPipe('/claude-setup.js', 'node -');
    var cmdCodexNode = keyedPipe('/codex-setup.js', 'node -');
    var cmdGit = 'git clone https://github.com/tomaasz/agent-lb.git && cd agent-lb && ./setup/claude-setup.sh';
    var cmdCodexGit = 'git clone https://github.com/tomaasz/agent-lb.git && cd agent-lb && ./setup/codex-setup.sh';
    var manualText = [
      '# --- 1. Claude Code CLI (OAuth / subscription — zalecane) ---',
      'export ANTHROPIC_BASE_URL="' + hostUrl + '"',
      'unset ANTHROPIC_API_KEY  # zachowaj sesję OAuth Claude Code',
      'export ANTHROPIC_CUSTOM_HEADERS="x-api-key: ' + cmdKey + '"',
      '',
      '# --- 1b. Claude Code CLI (tryb direct API Key) ---',
      'export ANTHROPIC_BASE_URL="' + hostUrl + '"',
      'export ANTHROPIC_API_KEY="' + cmdKey + '"',
      'unset ANTHROPIC_CUSTOM_HEADERS',
      '',
      '# --- 2. OpenAI Codex CLI ---',
      'export CODEX_BASE_URL="' + hostUrl + '/backend-api/codex"',
      'export CODEX_LB_API_KEY="' + cmdKey + '"',
      '',
      '# --- 3. OpenCode, Hermes Agent, Aider & OpenAI Compatible ---',
      'export OPENAI_BASE_URL="' + hostUrl + '/v1"',
      'export OPENAI_API_KEY="' + cmdKey + '"',
      'export AGENT_LB_API_KEY="' + cmdKey + '"',
      '',
      '# Przykłady uruchomienia narzędzi:',
      '# opencode                        -> OpenCode CLI (model z proxy)',
      '# aider --model openai/gpt-5.6-sol -> Aider CLI z routingiem agent-lb',
      '# hermes                          -> Hermes Agent z modelem na proxy'
    ].join('\n');

    var elBash = document.getElementById('cmdSetupBash');
    if (elBash) elBash.textContent = cmdBash;
    var elCodexBash = document.getElementById('cmdSetupCodexBash');
    if (elCodexBash) elCodexBash.textContent = cmdCodexBash;
    var elAgentBash = document.getElementById('cmdSetupAgentBash');
    if (elAgentBash) elAgentBash.textContent = cmdAgentBash;

    var elPs = document.getElementById('cmdSetupPowershell');
    if (elPs) elPs.textContent = cmdPs;
    var elCodexPs = document.getElementById('cmdSetupCodexPowershell');
    if (elCodexPs) elCodexPs.textContent = cmdCodexPs;
    var elAgentPs = document.getElementById('cmdSetupAgentPowershell');
    if (elAgentPs) elAgentPs.textContent = cmdAgentPs;

    var elNode = document.getElementById('cmdSetupNode');
    if (elNode) elNode.textContent = cmdNode;
    var elCodexNode = document.getElementById('cmdSetupCodexNode');
    if (elCodexNode) elCodexNode.textContent = cmdCodexNode;

    var elGit = document.getElementById('cmdSetupGit');
    if (elGit) elGit.textContent = cmdGit;
    var elCodexGit = document.getElementById('cmdSetupCodexGit');
    if (elCodexGit) elCodexGit.textContent = cmdCodexGit;

    var elManual = document.getElementById('boxManualConfig');
    if (elManual) elManual.textContent = manualText;

    var cmdHermes = keyedPipe('/hermes-setup.sh', 'bash');
    var cmdOpenCode = keyedPipe('/opencode-setup.sh', 'bash');
    var cmdClaw = keyedPipe('/claw-setup.sh', 'bash');
    var cmdOrca = keyedPipe('/orca-setup.sh', 'bash');
    var cmdT3Code = workstationSetupCommand(hostUrl, '/t3code-setup.sh', 'bash');
    var cmdT3CodePs = workstationSetupCommand(hostUrl, '/t3code-setup.ps1', 'ps');
    var cmdAider = 'mkdir -p ~/.aider && printf "openai-api-base: ' + hostUrl + '/v1\nopenai-api-key: ' + cmdKey + '\nmodel: openai/gpt-5.6-sol\n" > ~/.aider.conf.yml';

    var elHermes = document.getElementById('cmdSetupHermes');
    if (elHermes) elHermes.textContent = cmdHermes;
    var elOpenCode = document.getElementById('cmdSetupOpenCode');
    if (elOpenCode) elOpenCode.textContent = cmdOpenCode;
    var elClaw = document.getElementById('cmdSetupClaw');
    if (elClaw) elClaw.textContent = cmdClaw;
    var elOrca = document.getElementById('cmdSetupOrca');
    if (elOrca) elOrca.textContent = cmdOrca;
    var elT3Code = document.getElementById('cmdSetupT3Code');
    if (elT3Code) elT3Code.textContent = cmdT3Code;
    var elT3CodePs = document.getElementById('cmdSetupT3CodePs');
    if (elT3CodePs) elT3CodePs.textContent = cmdT3CodePs;
    var elAider = document.getElementById('cmdSetupAider');
    if (elAider) elAider.textContent = cmdAider;
  }

  function populateSetupStations(name) {
    var list = setupStationPolicies;
    var select = document.getElementById('selModalStation');
    select.textContent = '';
    list.forEach(function (station) {
      var option = el('option', '', station.name);
      option.value = station.name;
      select.appendChild(option);
    });
    if (primaryAdminKey || primaryKeyMasked) {
      var admin = el('option', '', 'Admin (Master)');
      admin.value = '__primary__';
      select.appendChild(admin);
    }
    if (!select.options.length) {
      var empty = el('option', '', t('setupNoStations'));
      empty.value = '';
      select.appendChild(empty);
    }
    if (Array.from(select.options).some(function (option) { return option.value === name; })) select.value = name;
    return select.value;
  }

  function openWorkstationSetup(name, key) {
    modalKeyVisible = false;
    var toggleKey = document.getElementById('btnToggleCreatedKey');
    if (toggleKey) toggleKey.textContent = t('btnShowStationKey');
    var chosenName = populateSetupStations(name);
    var selModal = document.getElementById('selModalStation');
    var realKey = (name === chosenName && key && !key.includes('...')) ? key : (cachedClientKeys[chosenName] || '');
    if (chosenName === '__primary__' && primaryAdminKey) {
      realKey = primaryAdminKey;
    }

    if (realKey && !realKey.includes('...') && chosenName !== '__primary__') {
      cachedClientKeys[chosenName] = realKey;
      saveCachedKeys();
    }

    updateModalCommands(chosenName, realKey);

    // Asynchronously fetch key if missing
    if (!realKey && chosenName) {
      apiCall('/agent-lb/api/keys/reveal', 'POST', { name: chosenName })
        .then(function (rev) {
          if (rev && rev.ok && rev.key) {
            if (chosenName === '__primary__') {
              primaryAdminKey = rev.key;
            } else {
              cachedClientKeys[chosenName] = rev.key;
              saveCachedKeys();
            }
            if (selModal && selModal.value === chosenName) {
              updateModalCommands(chosenName, rev.key);
            }
            updateQuickCmd();
          }
        })
        .catch(function () {});
    }

    // Attach change listener to selModalStation
    if (selModal && !selModal._bound) {
      selModal._bound = true;
      selModal.addEventListener('change', function () {
        var st = this.value;
        var k = (st === '__primary__') ? primaryAdminKey : (cachedClientKeys[st] || '');
        openWorkstationSetup(st, k);
        var selQuick = document.getElementById('selQuickStation');
        if (selQuick && Array.from(selQuick.options).some(function (o) { return o.value === st; })) {
          selQuick.value = st;
          updateQuickCmd();
        }
      });
    }

    selectSetupTab('Bash');
    switchMainTab('tabSetup');
  }

  function selectSetupTab(tab) {
    var tabs = ['Bash', 'Powershell'];
    tabs.forEach(function (t) {
      var btn = document.getElementById('tabSetup' + t);
      var content = document.getElementById('contentSetup' + t);
      if (btn && content) {
        if (t === tab) {
          btn.classList.add('active');
          content.style.display = 'block';
        } else {
          btn.classList.remove('active');
          content.style.display = 'none';
        }
      }
    });
  }

  function doAddClientKey(btn) {
    var name = document.getElementById('inClientName').value.trim();
    var customKey = document.getElementById('inClientCustomKey').value.trim();
    var maxDailyStr = (document.getElementById('inClientDailyTokens')?.value || '').trim();
    var maxMonthlyStr = (document.getElementById('inClientMonthlyTokens')?.value || '').trim();
    var expiresAtStr = (document.getElementById('inClientExpiresAt')?.value || '').trim();
    var allowedModelsStr = (document.getElementById('inClientAllowedModels')?.value || '').trim();

    if (!name) {
      note('error', currentLang === 'pl' ? 'Nazwa klienta / urządzenia jest wymagana' : 'Workstation / device name is required');
      return;
    }
    var payload = { name: name, key: customKey };
    if (maxDailyStr) {
      var d = parseInt(maxDailyStr, 10);
      if (!isNaN(d) && d > 0) payload.maxDailyTokens = d;
    }
    if (maxMonthlyStr) {
      var m = parseInt(maxMonthlyStr, 10);
      if (!isNaN(m) && m > 0) payload.maxMonthlyTokens = m;
    }
    if (expiresAtStr) payload.expiresAt = expiresAtStr;
    if (allowedModelsStr) {
      payload.allowedModels = allowedModelsStr.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    }

    btn.disabled = true;
    apiCall('/agent-lb/api/keys/create', 'POST', payload)
      .then(function (res) {
        btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Utworzono klucz klienta dla "' + res.name + '"') : ('Created workstation key for "' + res.name + '"'));
          if (res.key) cachedClientKeys[res.name] = res.key;
          // Navigate straight to setup without scheduling a history.back().
          closeModal('modalAddClientKey', { skipRoute: true, restoreFocus: false });
          setupStationPolicies = setupStationPolicies.concat([{ ...payload, name: res.name, allowCredentialRelay: false }]);
          document.getElementById('inClientName').value = '';
          document.getElementById('inClientCustomKey').value = '';
          if (document.getElementById('inClientDailyTokens')) document.getElementById('inClientDailyTokens').value = '';
          if (document.getElementById('inClientMonthlyTokens')) document.getElementById('inClientMonthlyTokens').value = '';
          if (document.getElementById('inClientExpiresAt')) document.getElementById('inClientExpiresAt').value = '';
          if (document.getElementById('inClientAllowedModels')) document.getElementById('inClientAllowedModels').value = '';
          openWorkstationSetup(res.name, res.key);
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd tworzenia klucza: ' : 'Error creating key: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        btn.disabled = false;
        note('error', 'Błąd tworzenia klucza: ' + e.message);
      });
  }

  function doRemoveClientKey(name, btn) {
    if (!confirm(currentLang === 'pl' ? ('Czy na pewno chcesz unieważnić klucz klienta dla "' + name + '"? Ruch z tego urządzenia zostanie natychmiast odrzucony.') : ('Are you sure you want to revoke workstation key for "' + name + '"? Traffic from this device will be immediately rejected.'))) return;
    if (btn) btn.disabled = true;
    apiCall('/agent-lb/api/keys/delete', 'POST', { name: name })
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', currentLang === 'pl' ? ('Unieważniono klucz klienta "' + name + '"') : ('Revoked workstation key "' + name + '"'));
          delete cachedClientKeys[name];
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd unieważniania klucza: ' : 'Error revoking key: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        note('error', 'Błąd unieważniania klucza: ' + e.message);
      });
  }

  var currentQuickTab = 'bash';
  var currentQuickTool = 'all';
  var currentQuickKey = '';

  function updateQuickCmd(keys) {
    var hostUrl = window.location.origin;
    var list = keys || (lastStatus && lastStatus.clientKeys) || [];

    // Populate selQuickStation dropdown if available
    var sel = document.getElementById('selQuickStation');
    if (sel) {
      var prevVal = sel.value;
      sel.textContent = '';
      if (list.length) {
        list.forEach(function (k) {
          var opt = el('option', '', k.name);
          opt.value = k.name;
          sel.appendChild(opt);
        });
        if (primaryAdminKey || primaryKeyMasked) {
          var optAdmin = el('option', '', 'Admin (Master)');
          optAdmin.value = '__primary__';
          sel.appendChild(optAdmin);
        }
        if (prevVal && Array.from(sel.options).some(function (o) { return o.value === prevVal; })) {
          sel.value = prevVal;
        }
      } else if (primaryAdminKey || primaryKeyMasked) {
        var optAdminOnly = el('option', '', 'Admin (Master)');
        optAdminOnly.value = '__primary__';
        sel.appendChild(optAdminOnly);
      } else {
        var optNone = el('option', '', currentLang === 'pl' ? '(brak stacji)' : '(no stations)');
        optNone.value = '';
        sel.appendChild(optNone);
      }
    }

    var selectedStationName = sel ? sel.value : '';
    var key = '';

    if (selectedStationName === '__primary__' || (sel && sel.value === '__primary__')) {
      key = primaryAdminKey;
    } else if (selectedStationName && cachedClientKeys[selectedStationName]) {
      key = cachedClientKeys[selectedStationName];
    } else if (currentQuickKey && !currentQuickKey.includes('...')) {
      key = currentQuickKey;
    } else if (list.length) {
      for (var i = 0; i < list.length; i++) {
        var cand = cachedClientKeys[list[i].name] || ((list[i].rawKey && !list[i].rawKey.includes('...')) ? list[i].rawKey : '');
        if (cand) {
          key = cand;
          if (sel && !selectedStationName) sel.value = list[i].name;
          break;
        }
      }
    }

    if (!key && primaryAdminKey && !primaryAdminKey.includes('...')) {
      key = primaryAdminKey;
    }
    if (!key) key = '<KLUCZ_STACJI>';

    var chk = document.getElementById('chkIncludeKeyInCmd');
    var withKey = chk ? chk.checked : false;
    if (chk) chk.disabled = currentQuickTool !== 'agent';
    var cmd = '';
    if (currentQuickTool === 'agent') {
      cmd = currentQuickTab === 'ps'
        ? '$env:OPENAI_BASE_URL="' + hostUrl + '/v1"; $env:OPENAI_API_KEY="' + (withKey ? key : '<KLUCZ>') + '"; $env:ANTHROPIC_BASE_URL="' + hostUrl + '"; $env:ANTHROPIC_API_KEY="' + (withKey ? key : '<KLUCZ>') + '"'
        : 'export OPENAI_BASE_URL="' + hostUrl + '/v1" OPENAI_API_KEY="' + (withKey ? key : '<KLUCZ>') + '" ANTHROPIC_BASE_URL="' + hostUrl + '" ANTHROPIC_API_KEY="' + (withKey ? key : '<KLUCZ>') + '"';
    }

    var codeEl = document.getElementById('quickCmdText');
    var quickScripts = { all: '/setup', claude: '/claude-setup', codex: '/codex-setup', hermes: '/hermes-setup', opencode: '/opencode-setup', claw: '/claw-setup', orca: '/orca-setup', t3code: '/t3code-setup', agy: '/agylb-setup' };
    var selectedScript = quickScripts[currentQuickTool || 'all'];
    var selectedStation = setupStationPolicies.find(function (entry) { return entry.name === selectedStationName; });
    var quickCanUseAgylb = stationCanUseAgylb(selectedStation);
    var agyDenied = currentQuickTool === 'agy' && !quickCanUseAgylb;
    var includeQuickAgylb = (currentQuickTool || 'all') === 'all' && quickCanUseAgylb;
    var unsupportedPs = currentQuickTab === 'ps' && ['hermes', 'opencode', 'claw', 'orca'].includes(currentQuickTool);
    if (selectedScript && !unsupportedPs) {
      cmd = workstationSetupCommand(hostUrl, selectedScript + (currentQuickTab === 'ps' ? '.ps1' : '.sh'), currentQuickTab === 'ps' ? 'ps' : 'bash', includeQuickAgylb);
    }
    if (unsupportedPs) cmd = '# To narzędzie: wybierz Linux / macOS / WSL i uruchom instalator w WSL.';
    if (agyDenied) cmd = '# agylb: ta stacja nie ma dostępu do puli Google.';
    var quickCopy = document.getElementById('btnQuickCopyCmd');
    if (quickCopy) quickCopy.disabled = agyDenied || unsupportedPs;
    var quickPsHint = document.getElementById('quickPsHint');
    if (quickPsHint) quickPsHint.style.display = currentQuickTab === 'ps' ? '' : 'none';
    if (codeEl) {
      codeEl.textContent = cmd;
      codeEl.dataset.fullCmd = cmd;
    }
  }

  function setQuickTab(tab) {
    currentQuickTab = tab;
    var tabs = [
      { id: 'btnQuickTabBash', name: 'bash' },
      { id: 'btnQuickTabPS', name: 'ps' }
    ];
    tabs.forEach(function (t) {
      var btn = document.getElementById(t.id);
      if (btn) {
        if (t.name === tab) btn.classList.add('active');
        else btn.classList.remove('active');
      }
    });
    updateQuickCmd();
  }

  function setQuickTool(tool) {
    currentQuickTool = tool;
    var tools = [
      { id: 'btnQuickToolAll', name: 'all' },
      { id: 'btnQuickToolClaude', name: 'claude' },
      { id: 'btnQuickToolCodex', name: 'codex' },
      { id: 'btnQuickToolHermes', name: 'hermes' },
      { id: 'btnQuickToolOpenCode', name: 'opencode' },
      { id: 'btnQuickToolClaw', name: 'claw' },
      { id: 'btnQuickToolOrca', name: 'orca' },
      { id: 'btnQuickToolT3Code', name: 't3code' },
      { id: 'btnQuickToolAgy', name: 'agy' },
      { id: 'btnQuickToolAgent', name: 'agent' }
    ];
    tools.forEach(function (t) {
      var btn = document.getElementById(t.id);
      if (btn) {
        if (t.name === tool) btn.classList.add('active');
        else btn.classList.remove('active');
      }
    });
    updateQuickCmd();
  }

  function copyQuickCmd() {
    var codeEl = document.getElementById('quickCmdText');
    var cmd = (codeEl && codeEl.dataset.fullCmd) || (codeEl && codeEl.textContent) || '';
    if (!cmd) return;
    copyToClipboard(cmd, 'Polecenie instalatora stacji');
    var btn = document.getElementById('btnQuickCopyCmd');
    if (btn) {
      setBtnIconLabel(btn, 'check', currentLang === 'pl' ? 'Skopiowano!' : 'Copied!');
      setTimeout(function () { setBtnIconLabel(btn, 'copy', t('copyCmd')); }, 1800);
    }
  }

  function setStationRelayPermission(station, allowed, button) {
    if (allowed && !confirm(agyT('Zezwolić stacji „' + station.name + '” na pobieranie poświadczeń Google i używanie tuneli proxy?', 'Allow workstation “' + station.name + '” to retrieve Google credentials and use proxy tunnels?'))) return;
    button.disabled = true;
    return apiCall('/agent-lb/api/keys/permissions', 'POST', { name: station.name, allowCredentialRelay: allowed }).then(function (result) {
      if (result && result.ok) {
        // Apply only the acknowledged permission; keep every other restriction.
        setupStationPolicies = setupStationPolicies.map(function (entry) {
          return entry.name === station.name ? { ...entry, allowCredentialRelay: allowed } : entry;
        });
        var selected = document.getElementById('selModalStation').value;
        updateModalCommands(selected, selected === '__primary__' ? primaryAdminKey : cachedClientKeys[selected]);
        poll();
      } else note('error', (result && result.error) || 'Permission update failed');
    }).catch(function (error) { note('error', error.message); }).finally(function () { button.disabled = false; });
  }

  function renderClientKeys(keys, clients, workstationsByName) {
    var list = keys || [];
    var wsMap = (workstationsByName && typeof workstationsByName === 'object')
      ? workstationsByName
      : (typeof lastWorkstationsByName !== 'undefined' && lastWorkstationsByName ? lastWorkstationsByName : {});
    setupStationPolicies = list;
    var setupPane = document.getElementById('tabSetup');
    if (setupPane && setupPane.style.display !== 'none') {
      var previousName = document.getElementById('selModalStation').value;
      var setupName = populateSetupStations(previousName);
      if (setupName !== previousName) openWorkstationSetup(setupName, cachedClientKeys[setupName]);
      else updateModalCommands(setupName, setupName === '__primary__' ? primaryAdminKey : cachedClientKeys[setupName]);
    }
    list.forEach(function (k) {
      var unmasked = cachedClientKeys[k.name] || '';
      if (unmasked) {
        cachedClientKeys[k.name] = unmasked;
      }
    });

    var container = document.getElementById('clientKeysTable');
    if (!container) return;
    container.textContent = '';

    // Update workstation counter
    var countEl = document.getElementById('countClientKeys');
    if (countEl) {
      var wsCount = list.length;
      countEl.textContent = wsCount === 1
        ? (currentLang === 'pl' ? '1 stacja' : '1 workstation')
        : (wsCount + (currentLang === 'pl' ? ' stacji' : ' workstations'));
    }
    var bWork = document.getElementById('tabBadgeWorkstations');
    if (bWork) {
      bWork.textContent = list.length;
    }

    // 1. Dedicated Master Admin Key banner at top
    if (primaryAdminKey || primaryKeyMasked) {
      var pBanner = el('div', 'master-key-banner');
      var isPRevealed = !!revealedKeys['__primary__'];

      var pTop = el('div', 'master-key-top');
      var pTitleWrap = el('div', 'row row-tight');
      pTitleWrap.appendChild(svgIcon('key', 'ico-sm'));
      var pTitle = el('span', 'master-key-title', t('primaryAdminKeyName'));
      pTitleWrap.appendChild(pTitle);
      var pBadge = el('span', 'badge master-key-badge', 'Master / proxy.apiKey');
      pTitleWrap.appendChild(pBadge);
      pTop.appendChild(pTitleWrap);

      var pTopActs = el('div', 'card-actions');
      var btnPSetup = el('button', 'btn btn-xs');
      btnPSetup.type = 'button';
      btnPSetup.appendChild(document.createTextNode(currentLang === 'pl' ? 'Terminal CLI' : 'CLI Setup'));
      btnPSetup.appendChild(svgIcon('external', 'ico-sm'));
      btnPSetup.title = currentLang === 'pl' ? 'Pokaż komendy instalatora z kluczem administratora' : 'Show installer commands with administrator key';
      btnPSetup.addEventListener('click', function () {
        revealPrimaryAdminKey().then(function (revealed) {
          if (revealed) {
            currentQuickKey = revealed;
            updateQuickCmd();
          }
          openWorkstationSetup('__primary__', revealed || primaryAdminKey);
        });
      });
      pTopActs.appendChild(btnPSetup);
      pTop.appendChild(pTopActs);
      pBanner.appendChild(pTop);

      var pSub = el('div', 'master-key-sub', currentLang === 'pl' ? 'Dostęp administracyjny do panelu zarządzania i konfiguracji serwera' : 'Full administrative access to the dashboard and proxy server');
      pBanner.appendChild(pSub);

      var pBottom = el('div', 'master-key-bottom');
      var pKeyWrap = el('div', 'row row-tight');
      var pMasked = isPRevealed && primaryAdminKey
        ? primaryAdminKey
        : (primaryKeyMasked || (primaryAdminKey && primaryAdminKey.length > 8 ? primaryAdminKey.slice(0, 5) + '••••••••' + primaryAdminKey.slice(-4) : '••••••••'));
      var pKeySpan = el('span', 'mono master-key-val', pMasked);
      pKeyWrap.appendChild(pKeySpan);

      var btnPToggle = el('button', 'btn btn-xs', isPRevealed ? t('keyHide') : t('keyShow'));
      btnPToggle.type = 'button';
      if (btnPToggle.setAttribute) btnPToggle.setAttribute('data-reveal-primary', 'true');
      btnPToggle.addEventListener('click', function () {
        if (revealedKeys['__primary__']) {
          revealedKeys['__primary__'] = false;
          renderClientKeys(keys, clients);
          return;
        }
        btnPToggle.disabled = true;
        revealPrimaryAdminKey().then(function (revealed) {
          btnPToggle.disabled = false;
          if (!revealed) {
            note('error', currentLang === 'pl' ? 'Nie udało się odsłonić głównego klucza.' : 'Failed to reveal master key.');
            return;
          }
          revealedKeys['__primary__'] = true;
          renderClientKeys(keys, clients);
        });
      });
      pKeyWrap.appendChild(btnPToggle);

      var btnPCopy = el('button', 'btn btn-xs');
      btnPCopy.type = 'button';
      btnPCopy.appendChild(svgIcon('copy', 'ico-sm'));
      btnPCopy.appendChild(document.createTextNode(t('copyCmd')));
      btnPCopy.addEventListener('click', function () {
        btnPCopy.disabled = true;
        revealPrimaryAdminKey().then(function (revealed) {
          btnPCopy.disabled = false;
          if (!revealed) {
            note('error', currentLang === 'pl' ? 'Nie udało się pobrać głównego klucza.' : 'Failed to retrieve master key.');
            return;
          }
          copyToClipboard(revealed, currentLang === 'pl' ? 'Główny klucz administratora' : 'Master administrator key');
        });
      });
      pKeyWrap.appendChild(btnPCopy);
      pBottom.appendChild(pKeyWrap);
      pBanner.appendChild(pBottom);

      container.appendChild(pBanner);
    }

    // Update Quick Command box and selector
    updateQuickCmd(keys);

    // Empty state if no workstations configured
    if (!list.length) {
      var empty = el('div', 'empty-list-box mt-1', t('emptyNoKeys'));
      container.appendChild(empty);
      return;
    }

    // 2. Render each workstation card
    list.forEach(function (k) {
      var card = el('div', 'workstation-card client-key-card');
      var raw = cachedClientKeys[k.name] || '';
      if (raw && !raw.includes('...')) {
        cachedClientKeys[k.name] = raw;
      }
      var isRevealed = !!revealedKeys[k.name];
      var stat = (k.stats) || (clients && clients[k.name]) || {};
      var inT = stat.inputTokens || 0;
      var outT = stat.outputTokens || 0;
      var reqCount = stat.requests || 0;
      var lastUsedTs = stat.lastUsed ? parseTs(stat.lastUsed) : 0;
      var isRecentlyActive = lastUsedTs > 0 && (Date.now() - lastUsedTs < 24 * 3600 * 1000);

      if (isRecentlyActive) {
        card.classList.add('active-workstation');
      } else {
        card.classList.add('idle-workstation');
      }

      // Workstation Header
      var topRow = el('div', 'workstation-header');

      var nameWrap = el('div', 'workstation-identity');
      nameWrap.appendChild(svgIcon('monitor', 'ico-sm'));
      var nameEl = el('span', 'workstation-name', k.name);
      nameWrap.appendChild(nameEl);

      // Activity badge
      if (stat.lastUsed) {
        var actBadge = el('span', 'workstation-badge-live');
        actBadge.appendChild(statusDot('ok'));
        actBadge.appendChild(document.createTextNode(fmtAgo(stat.lastUsed)));
        actBadge.title = (currentLang === 'pl' ? 'Ostatnia aktywność: ' : 'Last activity: ') + new Date(stat.lastUsed).toLocaleString();
        nameWrap.appendChild(actBadge);
      } else if (reqCount > 0) {
        var actBadgeOld = el('span', 'workstation-badge-live');
        actBadgeOld.appendChild(statusDot('ok'));
        actBadgeOld.appendChild(document.createTextNode(currentLang === 'pl' ? 'Aktywna' : 'Active'));
        nameWrap.appendChild(actBadgeOld);
      } else {
        var idleBadge = el('span', 'workstation-badge-idle');
        idleBadge.appendChild(statusDot('dim'));
        idleBadge.appendChild(document.createTextNode(currentLang === 'pl' ? 'Oczekuje na ruch' : 'Idle (no requests)'));
        nameWrap.appendChild(idleBadge);
      }

      if (k.expiresAt) {
        var expMs = parseTs(k.expiresAt);
        var isExp = expMs < Date.now();
        var expBadge = el('span', 'badge ' + (isExp ? 'bad' : 'ok'));
        expBadge.appendChild(svgIcon(isExp ? 'alert' : 'clock', 'ico-sm'));
        expBadge.appendChild(document.createTextNode(isExp ? (currentLang === 'pl' ? 'Wygasł' : 'Expired') : (typeof k.expiresAt === 'string' ? k.expiresAt.split('T')[0] : new Date(k.expiresAt).toLocaleDateString())));
        nameWrap.appendChild(expBadge);
      }

      if (Array.isArray(k.allowedModels) && k.allowedModels.length) {
        var mBadge = el('span', 'badge ws-badge-subtle');
        mBadge.appendChild(svgIcon('target', 'ico-sm'));
        mBadge.appendChild(document.createTextNode(k.allowedModels.join(', ')));
        nameWrap.appendChild(mBadge);
      }

      topRow.appendChild(nameWrap);

      // Explicit privilege for local AGY credentials and unmetered relays.
      var relayBtn = el('button', 'btn btn-xs', k.allowCredentialRelay ? agyT('Poświadczenia: dostęp', 'Credentials: allowed') : agyT('Tylko API', 'API only'));
      relayBtn.type = 'button';
      relayBtn.title = agyT('Dostęp do tokenów Google i niekontrolowanych tuneli proxy', 'Access to Google tokens and unmetered proxy tunnels');
      relayBtn.addEventListener('click', function () {
        setStationRelayPermission(k, !k.allowCredentialRelay, relayBtn);
      });
      nameWrap.appendChild(relayBtn);

      var wsInfo = Object.prototype.hasOwnProperty.call(wsMap, k.name) ? wsMap[k.name] : null;
      if (wsInfo && wsInfo.agy && wsInfo.agy.assignedAccountLabel) {
        var agyAssignBadge = el('span', 'badge', 'AGY: ' + wsInfo.agy.assignedAccountLabel);
        agyAssignBadge.title = agyT('Przypisane konto AGY dla tej stacji', 'Assigned AGY account for this workstation');
        nameWrap.appendChild(agyAssignBadge);
      }

      // Actions: Setup and Revoke
      var acts = el('div', 'card-actions');

      var btnSetup = el('button', 'btn btn-xs btn-accent');
      btnSetup.type = 'button';
      btnSetup.appendChild(svgIcon('monitor', 'ico-sm'));
      btnSetup.appendChild(document.createTextNode(t('btnKeyConnect')));
      btnSetup.title = currentLang === 'pl' ? 'Pokaż gotowe komendy instalatora (Linux, Windows, VS Code) dla tej stacji' : 'Show installer commands (Linux, Windows, VS Code) for this workstation';
      btnSetup.addEventListener('click', function () {
        var kVal = cachedClientKeys[k.name] || raw || '';
        openWorkstationSetup(k.name, kVal);
      });
      acts.appendChild(btnSetup);

      var btnDel = el('button', 'btn btn-xs btn-bad', currentLang === 'pl' ? 'Unieważnij' : 'Revoke');
      btnDel.type = 'button';
      btnDel.title = currentLang === 'pl' ? 'Unieważnij i usuń tę stację' : 'Revoke and delete this workstation key';
      btnDel.addEventListener('click', function () {
        doRemoveClientKey(k.name, btnDel);
      });
      acts.appendChild(btnDel);

      topRow.appendChild(acts);
      card.appendChild(topRow);

      // Workstation Metrics Box (integrated stats)
      var metricsBox = el('div', 'workstation-metrics');

      var mReq = el('div', 'ws-metric-item');
      mReq.appendChild(el('span', 'ws-metric-label', currentLang === 'pl' ? 'Zapytania' : 'Requests'));
      mReq.appendChild(el('span', 'ws-metric-val', fmtNum(reqCount)));
      metricsBox.appendChild(mReq);

      var mIn = el('div', 'ws-metric-item');
      mIn.appendChild(el('span', 'ws-metric-label', currentLang === 'pl' ? 'Wejście (in)' : 'Input tok'));
      mIn.appendChild(el('span', 'ws-metric-val', inT ? fmtNum(inT) : '0'));
      metricsBox.appendChild(mIn);

      var mOut = el('div', 'ws-metric-item');
      mOut.appendChild(el('span', 'ws-metric-label', currentLang === 'pl' ? 'Wyjście (out)' : 'Output tok'));
      mOut.appendChild(el('span', 'ws-metric-val', outT ? fmtNum(outT) : '0'));
      metricsBox.appendChild(mOut);

      card.appendChild(metricsBox);

      // Optional Daily / Monthly token & USD budget progress bars
      if (k.maxDailyTokens || k.maxMonthlyTokens || k.maxDailyUsd || k.maxMonthlyUsd) {
        var limitWrap = el('div', 'workstation-limits');
        if (k.maxDailyTokens) {
          var dUsed = k.dailyTokens || 0;
          var dPct = Math.min(100, Math.round((dUsed / k.maxDailyTokens) * 100));
          var dCls = dPct >= 90 ? 'ws-limit-bad' : (dPct >= 70 ? 'ws-limit-warn' : 'ws-limit-ok');
          var dEl = el('span', '', (currentLang === 'pl' ? 'Dziś: ' : 'Today: '));
          var dVal = el('b', dCls, fmtNum(dUsed) + ' / ' + fmtNum(k.maxDailyTokens) + ' (' + dPct + '%)');
          dEl.appendChild(dVal);
          limitWrap.appendChild(dEl);
        }
        if (k.maxMonthlyTokens) {
          var mUsed = k.monthlyTokens || 0;
          var mPct = Math.min(100, Math.round((mUsed / k.maxMonthlyTokens) * 100));
          var mCls = mPct >= 90 ? 'ws-limit-bad' : (mPct >= 70 ? 'ws-limit-warn' : 'ws-limit-ok');
          var mEl = el('span', '', (currentLang === 'pl' ? 'Miesiąc: ' : 'Month: '));
          var mVal = el('b', mCls, fmtNum(mUsed) + ' / ' + fmtNum(k.maxMonthlyTokens) + ' (' + mPct + '%)');
          mEl.appendChild(mVal);
          limitWrap.appendChild(mEl);
        }
        if (k.maxDailyUsd) {
          var duUsed = Number(k.dailyCostUsd) || 0;
          var duPct = Math.min(100, Math.round((duUsed / k.maxDailyUsd) * 100));
          var duCls = duPct >= 100 ? 'ws-limit-bad' : (duPct >= (k.budgetWarnPercent || 80) ? 'ws-limit-warn' : 'ws-limit-ok');
          var duEl = el('span', '', (currentLang === 'pl' ? 'Budżet/d: ' : 'Budget/d: '));
          duEl.appendChild(el('b', duCls, '$' + duUsed.toFixed(2) + ' / $' + Number(k.maxDailyUsd).toFixed(2) + ' (' + duPct + '%)'));
          limitWrap.appendChild(duEl);
        }
        if (k.maxMonthlyUsd) {
          var muUsed = Number(k.monthlyCostUsd) || 0;
          var muPct = Math.min(100, Math.round((muUsed / k.maxMonthlyUsd) * 100));
          var muCls = muPct >= 100 ? 'ws-limit-bad' : (muPct >= (k.budgetWarnPercent || 80) ? 'ws-limit-warn' : 'ws-limit-ok');
          var muEl = el('span', '', (currentLang === 'pl' ? 'Budżet/m: ' : 'Budget/m: '));
          muEl.appendChild(el('b', muCls, '$' + muUsed.toFixed(2) + ' / $' + Number(k.maxMonthlyUsd).toFixed(2) + ' (' + muPct + '%)'));
          limitWrap.appendChild(muEl);
        }
        card.appendChild(limitWrap);
      }

      // Workstation Footer (Key + Show + Copy)
      var bottomRow = el('div', 'workstation-footer');
      var keyWrap = el('div', 'workstation-key-box');
      keyWrap.appendChild(svgIcon('key', 'ico-sm'));
      var masked = !raw ? (k.maskedKey || k.key || '***') : isRevealed ? raw : (raw.length > 8 ? raw.slice(0, 5) + '••••••••' + raw.slice(-4) : '••••••••');
      var keySpan = el('span', 'mono', masked);
      keyWrap.appendChild(keySpan);

      if (raw && raw !== masked) {
        var btnToggle = el('button', 'btn btn-xs', isRevealed ? t('keyHide') : t('keyShow'));
        btnToggle.type = 'button';
        btnToggle.addEventListener('click', function () {
          revealedKeys[k.name] = !revealedKeys[k.name];
          renderClientKeys(keys, clients);
        });
        keyWrap.appendChild(btnToggle);
      }

      var btnCopy = el('button', 'btn btn-xs');
      btnCopy.type = 'button';
      btnCopy.appendChild(svgIcon('copy', 'ico-sm'));
      btnCopy.appendChild(document.createTextNode(t('copyCmd')));
      btnCopy.addEventListener('click', function () {
        var toCopy = cachedClientKeys[k.name] || raw;
        if (toCopy) {
          copyToClipboard(toCopy, (currentLang === 'pl' ? 'Klucz stacji ' : 'Station key ') + k.name);
        } else {
          apiCall('/agent-lb/api/keys/reveal', 'POST', { name: k.name })
            .then(function (rev) {
              if (rev && rev.ok && rev.key) {
                cachedClientKeys[k.name] = rev.key;
                saveCachedKeys();
                copyToClipboard(rev.key, (currentLang === 'pl' ? 'Klucz stacji ' : 'Station key ') + k.name);
                renderClientKeys(keys, clients);
              }
            });
        }
      });
      keyWrap.appendChild(btnCopy);
      bottomRow.appendChild(keyWrap);

      // Active websocket badge if any
      if (stat.connections > 0) {
        var wsBadge = el('span', 'badge ws-badge-accent');
        wsBadge.appendChild(svgIcon('server', 'ico-sm'));
        wsBadge.appendChild(document.createTextNode(stat.connections + ' WS'));
        bottomRow.appendChild(wsBadge);
      }

      card.appendChild(bottomRow);
      container.appendChild(card);
    });

    // Also render any unmapped active clients (direct traffic)
    var knownNames = {};
    list.forEach(function (k) { knownNames[k.name] = true; });
    Object.keys(clients || {}).forEach(function (clientName) {
      if (knownNames[clientName]) return;
      var stat = clients[clientName] || {};
      var card = el('div', 'workstation-card idle-workstation');
      var topRow = el('div', 'workstation-header');
      var nameWrap = el('div', 'workstation-identity');
      nameWrap.appendChild(svgIcon('monitor', 'ico-sm'));
      nameWrap.appendChild(el('span', 'workstation-name', clientName));
      if (stat.lastUsed) {
        var b = el('span', 'workstation-badge-live');
        b.appendChild(statusDot('ok'));
        b.appendChild(document.createTextNode(fmtAgo(stat.lastUsed)));
        nameWrap.appendChild(b);
      }
      var unmappedBadge = el('span', 'badge ws-badge-subtle', currentLang === 'pl' ? 'Ruch bezpośredni' : 'Direct traffic');
      nameWrap.appendChild(unmappedBadge);
      topRow.appendChild(nameWrap);
      card.appendChild(topRow);

      var metricsBox = el('div', 'workstation-metrics');
      var mReq = el('div', 'ws-metric-item');
      mReq.appendChild(el('span', 'ws-metric-label', currentLang === 'pl' ? 'Zapytania' : 'Requests'));
      mReq.appendChild(el('span', 'ws-metric-val', fmtNum(stat.requests || 0)));
      metricsBox.appendChild(mReq);

      var mIn = el('div', 'ws-metric-item');
      mIn.appendChild(el('span', 'ws-metric-label', currentLang === 'pl' ? 'Wejście (in)' : 'Input tok'));
      mIn.appendChild(el('span', 'ws-metric-val', stat.inputTokens ? fmtNum(stat.inputTokens) : '0'));
      metricsBox.appendChild(mIn);

      var mOut = el('div', 'ws-metric-item');
      mOut.appendChild(el('span', 'ws-metric-label', currentLang === 'pl' ? 'Wyjście (out)' : 'Output tok'));
      mOut.appendChild(el('span', 'ws-metric-val', stat.outputTokens ? fmtNum(stat.outputTokens) : '0'));
      metricsBox.appendChild(mOut);
      card.appendChild(metricsBox);

      container.appendChild(card);
    });
  }

  function doPullSetup(btn) {
    if (btn) btn.disabled = true;
    note('ok', currentLang === 'pl' ? 'Pobieranie aktualizacji repozytorium agent-lb z GitHub...' : 'Pulling agent-lb repository updates from GitHub...');
    apiCall('/agent-lb/api/setup/pull', 'POST')
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (!res) return;
        if (res.ok) {
          note('ok', (currentLang === 'pl' ? 'Zaktualizowano repozytorium agent-lb: ' : 'Updated agent-lb repository: ') + (res.output || (currentLang === 'pl' ? 'Już aktualne.' : 'Already up to date.')));
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd git pull: ' : 'git pull error: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
        }
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        note('error', (currentLang === 'pl' ? 'Błąd aktualizacji repozytorium: ' : 'Repository update error: ') + e.message);
      });
  }

  // A login/verify refusal can be the proxy's own key gate, which answers in
  // the API error shape { error: { type, message } } rather than the auth
  // endpoints' { error: "text" }. Rendering that object verbatim showed
  // "[object Object]" — typically right after a key rotation, when the browser
  // still held the old key.
  function keyboxErrorText(err, lang) {
    if (err == null || err === '') return '';
    var text = typeof err === 'string' ? err : (err && typeof err.message === 'string' ? err.message : '');
    if (!text || text === 'Invalid proxy API key') {
      return lang === 'pl'
        ? 'Nieprawidłowy klucz. Jeśli klucz był niedawno zmieniany, wpisz nowy.'
        : 'Invalid key. If the key was changed recently, enter the new one.';
    }
    return text;
  }

  function showKeybox(errMsg, infoMsg) {
    if (typeof dashboardAuthed !== 'undefined') dashboardAuthed = false;
    if (accountDetails) accountDetails.close();
    if (typeof closeAllModals === 'function') closeAllModals({ skipRoute: true, restoreFocus: false });
    errMsg = keyboxErrorText(errMsg, currentLang);
    if (timer) { clearInterval(timer); timer = null; }
    if (typeof pollAbort !== 'undefined' && pollAbort) {
      try { pollAbort.abort(); } catch (_e) {}
      pollAbort = null;
    }
    if (typeof stopAgyPolling === 'function') stopAgyPolling(true);
    if (typeof lastStatus !== 'undefined') lastStatus = null;
    ['activeProvidersBar', 'colActiveClaude', 'colActiveCodex', 'colActiveAgy', 'viewerStatsCard'].forEach(function (id) {
      var strip = document.getElementById(id);
      if (strip) {
        strip.textContent = '';
        strip.style.display = 'none';
      }
    });
    if (typeof applyDashboardRole === 'function') applyDashboardRole('admin');
    cachedViewerUsers = [];
    cachedRbacAudit = [];
    lastStorageEncryption = null;
    lastBackupDrillReport = null;
    viewerUsersLoaded = false;
    viewerUsersLastFetch = 0;
    ['viewerUsersList', 'rbacAuditList', 'backupDrillResult'].forEach(function (id) {
      var box = document.getElementById(id);
      if (box) box.textContent = '';
    });
    renderStorageEncryption(null);
    var addUserForm = document.getElementById('viewerUserAddForm');
    if (addUserForm) {
      addUserForm.style.display = 'none';
      if (typeof addUserForm.reset === 'function') addUserForm.reset();
    }
    document.getElementById('app').style.display = 'none';
    document.getElementById('keybox').style.display = 'block';
    updateI18nDOM();
    var kErr = document.getElementById('keyboxErr');
    if (kErr) {
      if (errMsg) {
        kErr.textContent = errMsg;
        kErr.style.display = 'block';
      } else {
        kErr.style.display = 'none';
      }
    }
    var kInfo = document.getElementById('keyboxInfo');
    if (kInfo) {
      if (infoMsg) {
        kInfo.textContent = infoMsg;
        kInfo.style.display = 'block';
      } else {
        kInfo.style.display = 'none';
      }
    }
    var keyIn = document.getElementById('key');
    if (keyIn) {
      keyIn.value = '';
      setTimeout(function () { keyIn.focus(); }, 50);
    }
  }

  var pollPending = false;
  var pollGeneration = 0;
  var dashboardAuthed = false;
  var dashboardRole = 'admin';
  var cachedViewerUsers = [];
  var cachedRbacAudit = [];
  var lastStorageEncryption = null;
  var lastBackupDrillReport = null;
  var viewerUsersLoaded = false;
  var viewerUsersLastFetch = 0;
  var pollAbort = null;
  var lastStatusEtag = null;
  var lastStatusEpoch = null;
  var lastWorkstationsByName = {};

  function applyDashboardRole(role) {
    dashboardRole = role === 'viewer' ? 'viewer' : (role === 'operator' ? 'operator' : 'admin');
    var appEl = document.getElementById('app');
    if (appEl && appEl.classList) {
      appEl.classList.toggle('is-viewer-mode', dashboardRole === 'viewer');
      appEl.classList.toggle('is-operator-mode', dashboardRole === 'operator');
    }
    var badge = document.getElementById('viewerRoleBadge');
    if (badge) {
      if (dashboardRole === 'viewer') {
        badge.setAttribute('data-i18n', 'viewerRoleBadge');
        badge.textContent = t('viewerRoleBadge');
        badge.style.display = '';
      } else if (dashboardRole === 'operator') {
        badge.setAttribute('data-i18n', 'operatorRoleBadge');
        badge.textContent = t('operatorRoleBadge');
        badge.style.display = '';
      } else {
        badge.style.display = 'none';
      }
    }
    if (dashboardRole === 'viewer') {
      if (typeof closeAllModals === 'function') closeAllModals({ skipRoute: true, restoreFocus: false });
      if (typeof switchMainTab === 'function') switchMainTab('tabAccounts');
    } else if (dashboardRole === 'operator') {
      var wsPane = document.getElementById('tabWorkstations');
      var setupPane = document.getElementById('tabSetup');
      var routingPane = document.getElementById('tabRouting');
      var onAdminTab =
        (wsPane && wsPane.style && wsPane.style.display === 'block') ||
        (setupPane && setupPane.style && setupPane.style.display === 'block') ||
        (routingPane && routingPane.classList && !routingPane.classList.contains('is-hidden'));
      if (onAdminTab && typeof switchMainTab === 'function') {
        switchMainTab('tabAccounts');
      }
    }
  }

  function syncViewerClientSelect() {
    var sel = document.getElementById('selViewerClient');
    if (!sel) return;
    var prev = sel.value;
    sel.textContent = '';
    var noneOpt = el('option', '', t('viewerClientNone'));
    noneOpt.value = '';
    sel.appendChild(noneOpt);
    var names = (Array.isArray(setupStationPolicies) && setupStationPolicies.length)
      ? setupStationPolicies.map(function (k) { return k && k.name; }).filter(Boolean)
      : Object.keys(cachedClientKeys || {});
    names.forEach(function (name) {
      var opt = el('option', '', name);
      opt.value = name;
      sel.appendChild(opt);
    });
    if (prev) sel.value = prev;
  }

  function formatViewerLoginDate(ts) {
    if (typeof ts !== 'number' || !isFinite(ts) || ts <= 0) return t('viewerUserNeverLoggedIn');
    try {
      return new Date(ts).toLocaleString(currentLang === 'pl' ? 'pl-PL' : 'en-US', { dateStyle: 'short', timeStyle: 'short' });
    } catch (_e) {
      return new Date(ts).toLocaleString();
    }
  }

  function buildUserSparkline7d(username, daily7d) {
    var wrap = el('span', 'viewer-user-spark-wrap');
    var svgNs = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('class', 'viewer-user-spark-svg');
    svg.setAttribute('viewBox', '0 0 70 18');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', t('viewerUserSparkAria', { user: username }));

    var days = daily7d.slice(-7);
    var maxTok = 0;
    var maxReq = 0;
    var tipLines = [];
    days.forEach(function (d) {
      var tok = d && typeof d.tokens === 'number' && isFinite(d.tokens) ? d.tokens : 0;
      var reqs = d && typeof d.requests === 'number' && isFinite(d.requests) ? d.requests : 0;
      if (tok > maxTok) maxTok = tok;
      if (reqs > maxReq) maxReq = reqs;
      tipLines.push(t('viewerUserSparkDayTip', {
        date: (d && d.date) || '',
        tokens: fmtNum(tok),
        requests: fmtNum(reqs),
      }));
    });
    var useReqMetric = maxTok <= 0 && maxReq > 0;
    var maxVal = useReqMetric ? maxReq : maxTok;

    var svgTitle = document.createElementNS(svgNs, 'title');
    svgTitle.textContent = tipLines.join('\n');
    svg.appendChild(svgTitle);

    days.forEach(function (d, idx) {
      var val = useReqMetric
        ? (d && typeof d.requests === 'number' && isFinite(d.requests) ? d.requests : 0)
        : (d && typeof d.tokens === 'number' && isFinite(d.tokens) ? d.tokens : 0);
      var barH = val > 0 && maxVal > 0 ? Math.max(3, Math.round((val / maxVal) * 16)) : 2;
      var rect = document.createElementNS(svgNs, 'rect');
      rect.setAttribute('x', String(idx * 10 + 1));
      rect.setAttribute('y', String(17 - barH));
      rect.setAttribute('width', '8');
      rect.setAttribute('height', String(barH));
      rect.setAttribute('rx', '1');
      var isToday = idx === days.length - 1;
      var cls = val <= 0
        ? 'viewer-user-spark-bar-empty'
        : (isToday ? 'viewer-user-spark-bar-today' : 'viewer-user-spark-bar');
      rect.setAttribute('class', cls);
      var barTip = document.createElementNS(svgNs, 'title');
      barTip.textContent = tipLines[idx] || '';
      rect.appendChild(barTip);
      svg.appendChild(rect);
    });

    wrap.appendChild(svg);
    wrap.setAttribute('title', tipLines.join('\n'));
    return wrap;
  }

  function renderViewerUsers(users) {
    var box = document.getElementById('viewerUsersList');
    if (!box) return;
    box.textContent = '';
    var list = Array.isArray(users) ? users : [];
    if (!list.length) {
      box.appendChild(el('div', 'empty-list-box', t('viewerUsersEmpty')));
      return;
    }
    list.forEach(function (u) {
      var row = el('div', 'viewer-user-row');
      var meta = el('div', 'viewer-user-meta');
      meta.appendChild(el('strong', '', u.username));
      var roleVal = (u.role === 'admin' || u.role === 'operator') ? u.role : 'viewer';
      var roleBadgeClass = roleVal === 'admin' ? 'badge-healthy' : (roleVal === 'operator' ? 'throttled' : '');
      var roleLabelKey = roleVal === 'admin' ? 'rbacRoleShortAdmin' : (roleVal === 'operator' ? 'rbacRoleShortOperator' : 'rbacRoleShortViewer');
      meta.appendChild(el('span', 'badge ' + roleBadgeClass, t(roleLabelKey)));
      meta.appendChild(el('span', 'badge ' + (u.disabled ? 'bad' : 'badge-healthy'), u.disabled ? t('viewerUserStatusDisabled') : t('viewerUserStatusActive')));
      if (roleVal === 'viewer' || u.clientName) {
        meta.appendChild(el('span', 'badge', u.clientName ? (t('viewerUserStationPrefix') + u.clientName) : t('viewerUserNoStation')));
      }
      if (typeof u.sessionEpoch === 'number' && u.sessionEpoch > 0) {
        meta.appendChild(el('span', 'badge', t('rbacSessionEpoch', { epoch: u.sessionEpoch })));
      }
      var loginCount = (typeof u.loginCount === 'number' && isFinite(u.loginCount) && u.loginCount >= 0) ? Math.floor(u.loginCount) : 0;
      meta.appendChild(el('span', 'viewer-user-login-meta', t('viewerUserLoginStats', {
        count: loginCount,
        last: formatViewerLoginDate(u.lastLoginAt),
      })));
      if (u.tokenUsage && typeof u.tokenUsage === 'object') {
        var tu = u.tokenUsage;
        var totalTok = typeof tu.totalTokens === 'number' && isFinite(tu.totalTokens) ? tu.totalTokens : 0;
        var weekTok = typeof tu.last7dTokens === 'number' && isFinite(tu.last7dTokens) ? tu.last7dTokens : 0;
        var dailyTok = typeof tu.dailyTokens === 'number' && isFinite(tu.dailyTokens) ? tu.dailyTokens : 0;
        var reqCount = typeof tu.requests === 'number' && isFinite(tu.requests) ? tu.requests : 0;
        var totalUsd = typeof tu.totalCostUsd === 'number' && isFinite(tu.totalCostUsd) ? tu.totalCostUsd : 0;
        var usageText = totalUsd > 0
          ? t('viewerUserTokenUsageCost', {
              total: fmtNum(totalTok),
              week: fmtNum(weekTok),
              daily: fmtNum(dailyTok),
              requests: fmtNum(reqCount),
              cost: totalUsd.toFixed(2),
            })
          : t('viewerUserTokenUsage', {
              total: fmtNum(totalTok),
              week: fmtNum(weekTok),
              daily: fmtNum(dailyTok),
              requests: fmtNum(reqCount),
            });
        meta.appendChild(el('span', 'badge', usageText));
        if (Array.isArray(tu.daily7d) && tu.daily7d.length) {
          meta.appendChild(buildUserSparkline7d(u.username, tu.daily7d));
        }
      }
      row.appendChild(meta);

      var acts = el('div', 'viewer-user-actions');

      var roleSel = el('select', 'v23-select rbac-role-select');
      roleSel.setAttribute('aria-label', t('rbacRoleAriaLabel', { user: u.username }));
      [
        ['viewer', t('rbacRoleShortViewer')],
        ['operator', t('rbacRoleShortOperator')],
        ['admin', t('rbacRoleShortAdmin')],
      ].forEach(function (pair) {
        var opt = el('option', '', pair[1]);
        opt.value = pair[0];
        if (pair[0] === roleVal) opt.selected = true;
        roleSel.appendChild(opt);
      });
      roleSel.addEventListener('change', function () {
        var nextRole = roleSel.value;
        roleSel.disabled = true;
        apiCall('/agent-lb/api/users/update', 'POST', { username: u.username, role: nextRole })
          .then(function (d) {
            if (d && d.ok) {
              note('ok', t('rbacRoleUpdatedOk', { user: u.username, role: nextRole }));
              loadViewerUsers();
            } else {
              roleSel.value = roleVal;
              if (d) note('error', d.error || 'error');
            }
          })
          .finally(function () { roleSel.disabled = false; });
      });
      acts.appendChild(roleSel);

      var btnRevoke = el('button', 'btn btn-xs', t('btnRbacRevoke'));
      btnRevoke.type = 'button';
      btnRevoke.addEventListener('click', function () {
        if (!confirm(t('rbacRevokeConfirm', { user: u.username }))) return;
        btnRevoke.disabled = true;
        apiCall('/agent-lb/api/users/revoke', 'POST', { username: u.username })
          .then(function (d) {
            if (d && d.ok) {
              note('ok', t('rbacRevokedOk', { user: u.username, epoch: d.sessionEpoch || 1 }));
              loadViewerUsers();
            } else if (d) {
              note('error', d.error || 'error');
            }
          })
          .finally(function () { btnRevoke.disabled = false; });
      });
      acts.appendChild(btnRevoke);

      var btnPass = el('button', 'btn btn-xs', t('btnViewerChangePass'));
      btnPass.type = 'button';
      btnPass.addEventListener('click', function () {
        var nextPass = prompt(currentLang === 'pl' ? ('Nowe hasło (min. 12 znaków) dla "' + u.username + '":') : ('New password (min. 12 chars) for "' + u.username + '":'));
        if (!nextPass) return;
        apiCall('/agent-lb/api/users/update', 'POST', { username: u.username, password: nextPass }).then(function (d) {
          if (d && d.ok) {
            note('ok', currentLang === 'pl' ? ('Zmieniono hasło użytkownika ' + u.username) : ('Updated password for ' + u.username));
            loadViewerUsers();
          } else if (d) {
            note('error', d.error || 'error');
          }
        });
      });
      acts.appendChild(btnPass);

      var btnToggle = el('button', 'btn btn-xs', u.disabled ? t('btnViewerEnable') : t('btnViewerDisable'));
      btnToggle.type = 'button';
      btnToggle.addEventListener('click', function () {
        apiCall('/agent-lb/api/users/update', 'POST', { username: u.username, disabled: !u.disabled }).then(function (d) {
          if (d && d.ok) loadViewerUsers();
          else if (d) note('error', d.error || 'error');
        });
      });
      acts.appendChild(btnToggle);

      var btnDel = el('button', 'btn btn-xs btn-bad', t('btnViewerDelete'));
      btnDel.type = 'button';
      btnDel.addEventListener('click', function () {
        if (!confirm(currentLang === 'pl' ? ('Usunąć użytkownika "' + u.username + '"?') : ('Delete user "' + u.username + '"?'))) return;
        apiCall('/agent-lb/api/users/delete', 'POST', { username: u.username }).then(function (d) {
          if (d && d.ok) {
            note('ok', currentLang === 'pl' ? ('Usunięto użytkownika ' + u.username) : ('Deleted user ' + u.username));
            loadViewerUsers();
          } else if (d) {
            note('error', d.error || 'error');
          }
        });
      });
      acts.appendChild(btnDel);

      row.appendChild(acts);
      box.appendChild(row);
    });
  }

  function renderRbacAudit(entries) {
    var box = document.getElementById('rbacAuditList');
    if (!box) return;
    box.textContent = '';
    var list = Array.isArray(entries) ? entries.slice(0, 20) : [];
    if (!list.length) {
      box.appendChild(el('div', 'empty-list-box', t('rbacAuditEmpty')));
      return;
    }
    list.forEach(function (ev) {
      var row = el('div', 'rbac-audit-row');
      var left = el('div', 'viewer-user-meta');
      left.appendChild(el('span', 'badge', String(ev.action || 'event')));
      left.appendChild(el('strong', '', String(ev.target || '-')));
      if (ev.role) left.appendChild(el('span', 'badge', String(ev.role)));
      if (ev.details) left.appendChild(el('span', 'ops-drill-detail', String(ev.details)));
      row.appendChild(left);
      var right = el('span', 'viewer-user-login-meta', String(ev.actor || 'admin') + ' · ' + formatViewerLoginDate(ev.timestamp));
      row.appendChild(right);
      box.appendChild(row);
    });
  }

  function renderStorageEncryption(enc) {
    lastStorageEncryption = enc || null;
    var badge = document.getElementById('opsEncryptionBadge');
    var hint = document.getElementById('opsEncryptionHint');
    if (!badge) return;
    badge.className = 'badge';
    if (enc && enc.enabled) {
      badge.classList.add('badge-healthy');
      if (enc.source === 'env' && enc.kekId) {
        badge.textContent = t('opsEncEnabledEnv', { kekId: enc.kekId });
      } else {
        badge.textContent = t('opsEncEnabledFile');
      }
      if (hint) hint.textContent = t('opsEncHintActive');
    } else if (enc && enc.error) {
      badge.classList.add('bad');
      badge.textContent = t('opsEncError');
      if (hint) hint.textContent = t('opsEncHintPlain');
    } else {
      badge.textContent = t('opsEncDisabled');
      if (hint) hint.textContent = t('opsEncHintPlain');
    }
  }

  function renderBackupDrillResult(report) {
    lastBackupDrillReport = report || null;
    var box = document.getElementById('backupDrillResult');
    if (!box) return;
    box.textContent = '';
    if (!report) return;
    var summaryText = report.ok
      ? t('opsDrillSummaryPass', { secrets: report.secretsChecked || 0, leaks: report.secretLeaks || 0 })
      : t('opsDrillSummaryFail', { secrets: report.secretsChecked || 0, leaks: report.secretLeaks || 0 });
    var sumRow = el('div', 'ops-drill-row');
    sumRow.appendChild(el('strong', '', summaryText));
    sumRow.appendChild(el('span', 'badge ' + (report.ok ? 'badge-healthy' : 'bad'), report.ok ? t('opsDrillOk') : t('opsDrillFail')));
    box.appendChild(sumRow);
    var checks = Array.isArray(report.checks) ? report.checks : [];
    checks.forEach(function (chk) {
      var row = el('div', 'ops-drill-row');
      var left = el('div', 'viewer-user-meta');
      left.appendChild(el('span', 'badge ' + (chk.ok ? 'badge-healthy' : 'bad'), chk.ok ? t('opsDrillOk') : t('opsDrillFail')));
      left.appendChild(el('strong', '', String(chk.id || 'check')));
      row.appendChild(left);
      row.appendChild(el('span', 'ops-drill-detail', String(chk.detail || '')));
      box.appendChild(row);
    });
  }

  function doRunBackupDrill() {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return Promise.resolve(null);
    var btn = document.getElementById('btnRunBackupDrill');
    if (btn) {
      btn.disabled = true;
      btn.textContent = t('btnRunningBackupDrill');
    }
    return apiCall('/agent-lb/api/system/backup-drill', 'POST', {})
      .then(function (d) {
        if (d && Array.isArray(d.checks)) {
          renderBackupDrillResult(d);
          if (d.storageEncryption) renderStorageEncryption(d.storageEncryption);
          note(d.ok ? 'ok' : 'error', d.ok
            ? t('opsDrillSummaryPass', { secrets: d.secretsChecked || 0, leaks: d.secretLeaks || 0 })
            : t('opsDrillSummaryFail', { secrets: d.secretsChecked || 0, leaks: d.secretLeaks || 0 }));
        } else if (d) {
          note('error', d.error || 'Backup drill failed');
        }
        return d || null;
      })
      .finally(function () {
        if (btn) {
          btn.disabled = false;
          btn.textContent = t('btnRunBackupDrill');
        }
      });
  }

  function loadRbacAudit() {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return Promise.resolve(null);
    return apiCall('/agent-lb/api/users/audit', 'GET').then(function (d) {
      if (d && d.ok && Array.isArray(d.auditLog)) {
        cachedRbacAudit = d.auditLog;
        renderRbacAudit(cachedRbacAudit);
      }
      return d || null;
    }).catch(function () { return null; });
  }

  var cachedVaultConfig = null;
  var cachedVaultCli = null;
  var cachedVaultReport = null;
  var vaultScanBusy = false;
  var cachedBrokerConfig = null;
  var cachedBrokerReport = null;
  var brokerBusy = false;

  function syncVaultModeVisibility() {
    var modeSel = document.getElementById('selVaultMode');
    var cliGroup = document.getElementById('vaultCliGroup');
    var connGroup = document.getElementById('vaultConnectGroup');
    var isConnect = !!(modeSel && modeSel.value === 'connect');
    if (cliGroup) cliGroup.classList.toggle('is-hidden', isConnect);
    if (connGroup) connGroup.classList.toggle('is-hidden', !isConnect);
  }

  function renderVaultConfigState(cfg, cli) {
    var badge = document.getElementById('vaultStatusBadge');
    var cliBadge = document.getElementById('vaultCliBadge');
    if (badge) {
      if (cfg && (cfg.enabled || cfg.hasServiceAccountToken || cfg.hasConnectToken || cfg.connectUrl)) {
        var modeLabel = cfg.mode === 'connect' ? 'Connect' : 'CLI';
        var src = cfg.mode === 'connect' ? cfg.connectTokenSource : cfg.serviceAccountTokenSource;
        var tokState = src === 'config'
          ? t('vaultTokenSourceConfig')
          : (src === 'env' ? t('vaultTokenSourceEnv') : t('vaultTokenSourceNone'));
        badge.textContent = t('vaultStatusConfigured').replace('{mode}', modeLabel).replace('{tokenState}', tokState);
        badge.className = 'badge ' + (src === 'none' ? 'throttled' : 'active');
      } else {
        badge.textContent = t('vaultStatusUnconfigured');
        badge.className = 'badge';
      }
    }
    if (cliBadge) {
      if (cli && cli.available) {
        cliBadge.textContent = t('vaultCliReady').replace('{version}', cli.version || 'ok');
        cliBadge.className = 'badge active';
      } else if (cli && cli.available === false) {
        cliBadge.textContent = t('vaultCliMissing');
        cliBadge.className = 'badge throttled';
      } else {
        cliBadge.textContent = t('vaultCliUnknown');
        cliBadge.className = 'badge';
      }
    }
    if (!cfg) return;
    var selProv = document.getElementById('selVaultProvider');
    var selMode = document.getElementById('selVaultMode');
    var inVaults = document.getElementById('inVaultNames');
    var inTag = document.getElementById('inVaultTag');
    var inOpBin = document.getElementById('inVaultOpBin');
    var inConnUrl = document.getElementById('inVaultConnectUrl');
    var chkPriv = document.getElementById('chkVaultAllowPrivate');
    if (selProv && cfg.provider) selProv.value = cfg.provider;
    if (selMode && cfg.mode) selMode.value = cfg.mode;
    if (inVaults) inVaults.value = Array.isArray(cfg.vaults) ? cfg.vaults.join(', ') : '';
    if (inTag) inTag.value = cfg.tag || '';
    if (inOpBin) inOpBin.value = cfg.opBinary || 'op';
    if (inConnUrl) inConnUrl.value = cfg.connectUrl || '';
    if (chkPriv) chkPriv.checked = !!cfg.allowPrivateConnect;
    syncVaultModeVisibility();
  }

  function collectVaultFormPayload() {
    var selProv = document.getElementById('selVaultProvider');
    var selMode = document.getElementById('selVaultMode');
    var inVaults = document.getElementById('inVaultNames');
    var inTag = document.getElementById('inVaultTag');
    var inOpBin = document.getElementById('inVaultOpBin');
    var inSaTok = document.getElementById('inVaultSaToken');
    var inConnUrl = document.getElementById('inVaultConnectUrl');
    var inConnTok = document.getElementById('inVaultConnectToken');
    var chkPriv = document.getElementById('chkVaultAllowPrivate');
    var rawVaults = inVaults ? inVaults.value : '';
    var vaults = rawVaults.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    var mode = selMode ? selMode.value : 'cli';
    var payload = {
      enabled: true,
      provider: selProv ? selProv.value : '1password',
      mode: mode,
      vaults: vaults,
      tag: inTag && inTag.value.trim() ? inTag.value.trim() : null,
      opBinary: inOpBin && inOpBin.value.trim() ? inOpBin.value.trim() : 'op',
      connectUrl: inConnUrl && inConnUrl.value.trim() ? inConnUrl.value.trim() : null,
      allowPrivateConnect: !!(chkPriv && chkPriv.checked),
    };
    if (inSaTok && inSaTok.value.trim()) payload.serviceAccountToken = inSaTok.value.trim();
    if (inConnTok && inConnTok.value.trim()) payload.connectToken = inConnTok.value.trim();
    return payload;
  }

  function loadVaultConfig() {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return Promise.resolve(null);
    return apiCall('/agent-lb/api/vault/config', 'GET').then(function (d) {
      if (d && d.ok) {
        cachedVaultConfig = d.config || null;
        cachedVaultCli = d.cli || null;
        renderVaultConfigState(cachedVaultConfig, cachedVaultCli);
      }
      return d || null;
    }).catch(function () { return null; });
  }

  function saveVaultConfig() {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return;
    var btn = document.getElementById('btnSaveVaultConfig');
    var statusEl = document.getElementById('vaultConnStatus');
    if (btn) btn.disabled = true;
    var payload = collectVaultFormPayload();
    apiCall('/agent-lb/api/vault/config', 'POST', payload)
      .then(function (d) {
        if (d && d.ok) {
          cachedVaultConfig = d.config || null;
          cachedVaultCli = d.cli || null;
          ['inVaultSaToken', 'inVaultConnectToken'].forEach(function (id) {
            var inp = document.getElementById(id);
            if (inp) inp.value = '';
          });
          renderVaultConfigState(cachedVaultConfig, cachedVaultCli);
          if (statusEl) statusEl.textContent = t('vaultConfigSavedOk');
          note('ok', t('vaultConfigSavedOk'));
        } else if (d) {
          if (statusEl) statusEl.textContent = d.error || 'error';
          note('error', d.error || 'error');
        }
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function testVaultConnection() {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return;
    var btn = document.getElementById('btnTestVaultConn');
    var statusEl = document.getElementById('vaultConnStatus');
    if (btn) btn.disabled = true;
    var payload = collectVaultFormPayload();
    apiCall('/agent-lb/api/vault/test-connection', 'POST', payload)
      .then(function (d) {
        if (d && d.ok) {
          var names = Array.isArray(d.vaults) ? d.vaults.map(function (v) { return v.name || v.id; }) : [];
          var msg = names.length
            ? t('vaultConnOk').replace('{count}', String(names.length)).replace('{vaults}', names.join(', '))
            : t('vaultConnEmpty');
          if (statusEl) statusEl.textContent = msg;
          note('ok', msg);
        } else if (d) {
          if (statusEl) statusEl.textContent = d.error || 'error';
          note('error', d.error || 'error');
        }
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function vaultRecommendationLabel(rec) {
    if (rec === 'recommended') return { text: t('vaultRecRecommended'), cls: 'active' };
    if (rec === 'update_recommended') return { text: t('vaultRecUpdate'), cls: 'active' };
    if (rec === 'needs_oauth') return { text: t('vaultRecNeedsOAuth'), cls: 'throttled' };
    if (rec === 'quota_limited') return { text: t('vaultRecQuotaLimited'), cls: 'throttled' };
    if (rec === 'already_in_pool') return { text: t('vaultRecAlreadyInPool'), cls: '' };
    return { text: t('vaultRecInvalid'), cls: 'bad' };
  }

  function vaultCredentialLabel(credKind) {
    if (credKind === 'api_key') return t('vaultCredApiKey');
    if (credKind === 'oauth_token') return t('vaultCredOAuth');
    if (credKind === 'login_only') return t('vaultCredLoginOnly');
    return t('vaultCredUnknown');
  }

  function vaultProviderLabel(prov) {
    if (prov === 'anthropic') return 'Claude';
    if (prov === 'codex') return 'OpenAI / Codex';
    if (prov === 'agy') return 'Google / AGY';
    return t('vaultProviderUnknown');
  }

  function formatVaultReason(code) {
    if (code === 'live_probe_passed') return t('vaultReasonLiveProbePassed');
    if (code === 'not_probed_yet') return t('vaultReasonNotProbedYet');
    if (code === 'guided_oauth_required') return t('vaultReasonGuidedOAuth');
    if (code === 'missing_access_token_oauth_required') return t('vaultReasonMissingAccessToken');
    if (code === 'replaces_unhealthy_pool_account') return t('vaultReasonReplacesUnhealthy');
    if (code === 'pool_account_needs_attention' || code === 'pool_account_needs_relogin') return t('vaultReasonPoolNeedsAttention');
    if (code === 'upstream_429_quota_limited' || code === 'quota_limited') return t('vaultReasonQuotaLimited');
    if (code === 'high_quota_utilization') return t('vaultReasonHighQuota');
    if (code === 'auth_failed') return t('vaultReasonAuthFailed');
    if (code === 'unrecognized_item') return t('vaultReasonUnrecognized');
    if (String(code || '').indexOf('matched_in_pool:') === 0) return t('vaultReasonInPool');
    return String(code || '');
  }

  function launchVaultOAuth(item) {
    note('ok', t('vaultOAuthHint').replace('{title}', item.title || item.email || item.provider || 'account'));
    if (item.provider === 'agy') {
      var bAgy = document.getElementById('btnAgyLogin');
      if (bAgy) bAgy.click();
      return;
    }
    if (item.provider === 'codex') {
      openAddAccountModal('codex');
      return;
    }
    openAddAccountModal('anthropic');
  }

  function importVaultCandidate(item, btn) {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return;
    if (btn) btn.disabled = true;
    apiCall('/agent-lb/api/vault/import', 'POST', {
      itemId: item.itemId,
      vaultId: item.vaultId || null,
    })
      .then(function (d) {
        if (d && d.ok) {
          var actionLabel = d.action === 'updated' ? t('vaultActionUpdated') : t('vaultActionCreated');
          var msg = t('vaultImportOk')
            .replace('{name}', (d.account && d.account.name) || item.title || item.itemId)
            .replace('{action}', actionLabel);
          note('ok', msg);
          poll(true);
          runVaultDiscovery(false);
        } else if (d) {
          note('error', d.error || 'error');
        }
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function renderVaultDiscovery(report) {
    var summaryBar = document.getElementById('vaultSummaryBar');
    var listEl = document.getElementById('vaultCandidatesList');
    if (!summaryBar || !listEl) return;
    summaryBar.textContent = '';
    listEl.textContent = '';
    if (!report) {
      summaryBar.classList.add('is-hidden');
      return;
    }
    var counts = report.counts || {};
    summaryBar.classList.remove('is-hidden');
    [
      { label: t('vaultSummaryTotal').replace('{n}', String(counts.total || 0)), cls: 'badge' },
      { label: t('vaultSummaryRecommended').replace('{n}', String((counts.recommended || 0) + (counts.update_recommended || 0))), cls: 'badge active' },
      { label: t('vaultSummaryNeedsOAuth').replace('{n}', String(counts.needs_oauth || 0)), cls: 'badge throttled' },
      { label: t('vaultSummaryInPool').replace('{n}', String(counts.already_in_pool || 0)), cls: 'badge' },
      { label: t('vaultSummaryInvalid').replace('{n}', String((counts.invalid || 0) + (counts.quota_limited || 0))), cls: 'badge bad' },
    ].forEach(function (chip) {
      var span = document.createElement('span');
      span.className = chip.cls;
      span.textContent = chip.label;
      summaryBar.appendChild(span);
    });

    var candidates = Array.isArray(report.candidates) ? report.candidates : [];
    if (!candidates.length) {
      var empty = document.createElement('div');
      empty.className = 'col-hint';
      empty.textContent = t('vaultEmptyCandidates');
      listEl.appendChild(empty);
      return;
    }

    candidates.forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'vault-candidate-row';

      var main = document.createElement('div');
      main.className = 'vault-candidate-main';

      var head = document.createElement('div');
      head.className = 'vault-candidate-head';

      var title = document.createElement('span');
      title.className = 'vault-candidate-title';
      title.textContent = item.title || item.email || item.itemId;
      head.appendChild(title);

      var provBadge = document.createElement('span');
      provBadge.className = 'badge';
      provBadge.textContent = vaultProviderLabel(item.provider) + ' · ' + vaultCredentialLabel(item.credentialKind);
      head.appendChild(provBadge);

      var recInfo = vaultRecommendationLabel(item.recommendation);
      var recBadge = document.createElement('span');
      recBadge.className = 'badge ' + recInfo.cls;
      recBadge.textContent = recInfo.text + (typeof item.score === 'number' ? (' (' + item.score + ')') : '');
      head.appendChild(recBadge);

      main.appendChild(head);

      var meta = document.createElement('div');
      meta.className = 'vault-candidate-meta';
      var parts = [];
      if (item.vaultName) parts.push(item.vaultName);
      if (item.email) parts.push(item.email);
      if (item.maskedSecret) parts.push(item.maskedSecret);
      if (item.poolMatch && item.poolMatch.inPool && item.poolMatch.accountName) {
        parts.push(t('vaultPoolPrefix') + item.poolMatch.accountName);
      }
      if (item.probeResult && item.probeResult.tested) {
        var pInfo = item.probeResult.ok
          ? t('vaultProbeOk').replace('{status}', String(item.probeResult.status || 200))
          : t('vaultProbeFailed').replace('{reason}', formatVaultReason(item.probeResult.reason || 'failed'));
        if (typeof item.probeResult.utilization5h === 'number') {
          pInfo += ' · 5h ' + Math.round(item.probeResult.utilization5h * 100) + '%';
        }
        parts.push(pInfo);
      }
      if (Array.isArray(item.reasons) && item.reasons.length) {
        parts.push(item.reasons.map(formatVaultReason).filter(Boolean).join(', '));
      }
      meta.textContent = parts.join(' · ');
      main.appendChild(meta);

      row.appendChild(main);

      var actions = document.createElement('div');
      actions.className = 'vault-candidate-actions';

      if (item.canDirectImport && (item.recommendation === 'recommended' || item.recommendation === 'update_recommended' || item.recommendation === 'quota_limited')) {
        var btnImp = document.createElement('button');
        btnImp.type = 'button';
        btnImp.className = 'btn btn-xs btn-accent';
        btnImp.textContent = item.recommendation === 'update_recommended' ? t('btnVaultUpdate') : t('btnVaultImport');
        btnImp.addEventListener('click', function () { importVaultCandidate(item, btnImp); });
        actions.appendChild(btnImp);
      } else if (item.recommendation === 'needs_oauth') {
        var btnOAuth = document.createElement('button');
        btnOAuth.type = 'button';
        btnOAuth.className = 'btn btn-xs';
        btnOAuth.textContent = t('btnVaultStartOAuth');
        btnOAuth.addEventListener('click', function () { launchVaultOAuth(item); });
        actions.appendChild(btnOAuth);
      }

      row.appendChild(actions);
      listEl.appendChild(row);
    });
  }

  function runVaultDiscovery(probe) {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function' || vaultScanBusy) return;
    vaultScanBusy = true;
    var btnFast = document.getElementById('btnVaultScanFast');
    var btnProbe = document.getElementById('btnVaultScanProbe');
    var statusEl = document.getElementById('vaultConnStatus');
    if (btnFast) btnFast.disabled = true;
    if (btnProbe) btnProbe.disabled = true;
    if (statusEl) statusEl.textContent = t('vaultScanning');

    var inVaults = document.getElementById('inVaultNames');
    var inTag = document.getElementById('inVaultTag');
    var rawVaults = inVaults ? inVaults.value : '';
    var vaults = rawVaults.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    var body = { probe: !!probe };
    if (vaults.length) body.vaults = vaults;
    if (inTag && inTag.value.trim()) body.tag = inTag.value.trim();

    apiCall('/agent-lb/api/vault/discover', 'POST', body)
      .then(function (d) {
        if (d && d.ok) {
          cachedVaultReport = d;
          renderVaultDiscovery(d);
          if (statusEl) statusEl.textContent = '';
        } else if (d) {
          if (statusEl) statusEl.textContent = d.error || 'error';
          note('error', d.error || 'error');
        }
      })
      .finally(function () {
        vaultScanBusy = false;
        if (btnFast) btnFast.disabled = false;
        if (btnProbe) btnProbe.disabled = false;
      });
  }

  function renderBrokerConfigState(cfg) {
    var badge = document.getElementById('brokerStatusBadge');
    var inUrl = document.getElementById('inBrokerBaseUrl');
    var chkPrivate = document.getElementById('chkBrokerAllowPrivate');
    var chkBan = document.getElementById('chkBrokerAllowBanWriteback');
    if (cfg) {
      if (inUrl) inUrl.value = cfg.baseUrl || '';
      if (chkPrivate) chkPrivate.checked = Boolean(cfg.allowPrivate);
      if (chkBan) chkBan.checked = Boolean(cfg.allowBanWriteback);
    }
    if (badge) {
      if (cfg && cfg.baseUrl) {
        var tokState = cfg.apiTokenSource === 'env'
          ? t('vaultTokenSourceEnv')
          : (cfg.hasApiToken ? t('vaultTokenSourceConfig') : t('vaultTokenSourceNone'));
        badge.textContent = t('brokerStatusConfigured').replace('{tokenState}', tokState);
        badge.className = 'badge active';
      } else {
        badge.textContent = t('brokerStatusUnconfigured');
        badge.className = 'badge';
      }
    }
  }

  function collectBrokerFormPayload() {
    var inUrl = document.getElementById('inBrokerBaseUrl');
    var inTok = document.getElementById('inBrokerApiToken');
    var chkPrivate = document.getElementById('chkBrokerAllowPrivate');
    var chkBan = document.getElementById('chkBrokerAllowBanWriteback');
    var baseUrl = inUrl ? inUrl.value.trim() : '';
    var payload = {
      enabled: Boolean(baseUrl),
      baseUrl: baseUrl || null,
      allowPrivate: Boolean(chkPrivate && chkPrivate.checked),
      allowBanWriteback: Boolean(chkBan && chkBan.checked),
    };
    if (inTok && inTok.value.trim()) payload.apiToken = inTok.value.trim();
    return payload;
  }

  function loadBrokerConfig() {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return Promise.resolve(null);
    return apiCall('/agent-lb/api/vault/broker/config', 'GET').then(function (d) {
      if (d && d.ok) {
        cachedBrokerConfig = d.config || null;
        renderBrokerConfigState(cachedBrokerConfig);
      }
      return d || null;
    }).catch(function () { return null; });
  }

  function saveBrokerConfig() {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return;
    var btn = document.getElementById('btnSaveBrokerConfig');
    var statusEl = document.getElementById('brokerConnStatus');
    if (btn) btn.disabled = true;
    var payload = collectBrokerFormPayload();
    apiCall('/agent-lb/api/vault/broker/config', 'POST', payload)
      .then(function (d) {
        if (d && d.ok) {
          cachedBrokerConfig = d.config || null;
          var inTok = document.getElementById('inBrokerApiToken');
          if (inTok) inTok.value = '';
          renderBrokerConfigState(cachedBrokerConfig);
          if (statusEl) statusEl.textContent = t('brokerConfigSavedOk');
          note('ok', t('brokerConfigSavedOk'));
        } else if (d) {
          if (statusEl) statusEl.textContent = d.error || 'error';
          note('error', d.error || 'error');
        }
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function brokerStatusBadgeInfo(status) {
    if (status === 'available') return { text: t('brokerStatusAvailable'), cls: 'active' };
    if (status === 'in_pool') return { text: t('brokerStatusInPool'), cls: '' };
    if (status === 'ag_banned') return { text: t('brokerStatusBanned'), cls: 'bad' };
    if (status === 'validation_required') return { text: t('brokerStatusValidation'), cls: 'throttled' };
    return { text: t('brokerStatusUnavailable'), cls: '' };
  }

  function importBrokerCandidate(item, btn) {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return;
    var statusEl = document.getElementById('brokerConnStatus');
    var originalLabel = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = t('brokerImporting');
    }
    var allowBan = Boolean(cachedBrokerConfig && cachedBrokerConfig.allowBanWriteback);
    apiCall('/agent-lb/api/vault/broker/import', 'POST', {
      candidateId: item.id,
      reportBanOnTos: allowBan,
    })
      .then(function (d) {
        if (d && d.ok) {
          var okMsg = t('brokerImportOk').replace('{email}', (d.account && d.account.email) || item.email || item.id);
          if (statusEl) statusEl.textContent = okMsg;
          note('ok', okMsg);
          if (typeof loadAgyAccounts === 'function') loadAgyAccounts();
          loadBrokerCandidates();
        } else if (d) {
          var errMsg = d.reason === 'tos_violation'
            ? t('brokerImportTosRejected').replace('{email}', item.email || item.id)
            : t('brokerImportFailed').replace('{error}', d.error || 'error');
          if (statusEl) statusEl.textContent = errMsg;
          note('error', errMsg);
          if (d.reason === 'tos_violation' && d.banWriteback && d.banWriteback.ok) {
            loadBrokerCandidates();
          }
        }
      })
      .finally(function () {
        if (btn) {
          btn.disabled = false;
          btn.textContent = originalLabel || t('btnBrokerVerifiedImport');
        }
      });
  }

  function renderBrokerCandidates(report) {
    var summaryBar = document.getElementById('brokerSummaryBar');
    var listEl = document.getElementById('brokerCandidatesList');
    if (!summaryBar || !listEl) return;
    summaryBar.textContent = '';
    listEl.textContent = '';
    if (!report) {
      summaryBar.classList.add('is-hidden');
      return;
    }
    var counts = report.counts || {};
    summaryBar.classList.remove('is-hidden');
    [
      { label: t('brokerSummaryTotal').replace('{n}', String(counts.total || 0)), cls: 'badge' },
      { label: t('brokerSummaryAvailable').replace('{n}', String(counts.available || 0)), cls: 'badge active' },
      { label: t('brokerSummaryInPool').replace('{n}', String(counts.alreadyInPool || 0)), cls: 'badge' },
      { label: t('brokerSummaryBanned').replace('{n}', String(counts.agBanned || 0)), cls: 'badge bad' },
      { label: t('brokerSummaryValidation').replace('{n}', String(counts.validationRequired || 0)), cls: 'badge throttled' },
    ].forEach(function (chip) {
      var span = document.createElement('span');
      span.className = chip.cls;
      span.textContent = chip.label;
      summaryBar.appendChild(span);
    });

    var candidates = Array.isArray(report.candidates) ? report.candidates : [];
    if (!candidates.length) {
      var empty = document.createElement('div');
      empty.className = 'col-hint';
      empty.textContent = t('brokerEmptyCandidates');
      listEl.appendChild(empty);
      return;
    }

    candidates.forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'vault-candidate-row';

      var main = document.createElement('div');
      main.className = 'vault-candidate-main';

      var head = document.createElement('div');
      head.className = 'vault-candidate-head';

      var title = document.createElement('span');
      title.className = 'vault-candidate-title';
      title.textContent = item.email || item.id;
      head.appendChild(title);

      if (item.subTier && item.subTier !== 'unknown') {
        var tierBadge = document.createElement('span');
        tierBadge.className = 'badge';
        tierBadge.textContent = item.subTier;
        head.appendChild(tierBadge);
      }

      var stInfo = brokerStatusBadgeInfo(item.status);
      var stBadge = document.createElement('span');
      stBadge.className = 'badge ' + stInfo.cls;
      stBadge.textContent = stInfo.text;
      head.appendChild(stBadge);

      main.appendChild(head);

      var meta = document.createElement('div');
      meta.className = 'vault-candidate-meta';
      var parts = [];
      if (item.poolAccountName) parts.push(t('vaultPoolPrefix') + item.poolAccountName);
      if (Array.isArray(item.reasons) && item.reasons.length) parts.push(item.reasons.join(', '));
      meta.textContent = parts.join(' · ');
      main.appendChild(meta);

      row.appendChild(main);

      var actions = document.createElement('div');
      actions.className = 'vault-candidate-actions';
      if (item.canImport) {
        var btnImp = document.createElement('button');
        btnImp.type = 'button';
        btnImp.className = 'btn btn-xs btn-accent';
        btnImp.textContent = t('btnBrokerVerifiedImport');
        btnImp.addEventListener('click', function () { importBrokerCandidate(item, btnImp); });
        actions.appendChild(btnImp);
      }
      row.appendChild(actions);
      listEl.appendChild(row);
    });
  }

  function loadBrokerCandidates() {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function' || brokerBusy) return;
    brokerBusy = true;
    var btn = document.getElementById('btnBrokerLoadCandidates');
    var statusEl = document.getElementById('brokerConnStatus');
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = t('brokerLoading');
    apiCall('/agent-lb/api/vault/broker/candidates', 'POST', {})
      .then(function (d) {
        if (d && d.ok) {
          cachedBrokerReport = d;
          renderBrokerCandidates(d);
          if (statusEl) statusEl.textContent = '';
        } else if (d) {
          if (statusEl) statusEl.textContent = d.error || 'error';
          note('error', d.error || 'error');
        }
      })
      .finally(function () {
        brokerBusy = false;
        if (btn) btn.disabled = false;
      });
  }

  function exportVaultSummary(format) {
    if (dashboardRole !== 'admin') return;
    var fmt = format === 'csv' ? 'csv' : 'json';
    var btn = document.getElementById(fmt === 'csv' ? 'btnVaultExportCsv' : 'btnVaultExportJson');
    if (btn) btn.disabled = true;
    fetch('/agent-lb/api/vault/export', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: fmt, includeVault: true, includeBroker: true }),
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) {
          clearVolatileSecrets();
          if (typeof showKeybox === 'function') showKeybox();
          return null;
        }
        if (!res.ok) return res.json().catch(function () { return { error: 'HTTP ' + res.status }; }).then(function (e) { throw new Error(e.error || ('HTTP ' + res.status)); });
        return res.text();
      })
      .then(function (text) {
        if (text === null) return;
        var mime = fmt === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';
        var blob = new Blob([text], { type: mime });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'agentlb-vault-candidates.' + fmt;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        note('ok', t('vaultExportOk').replace('{format}', fmt.toUpperCase()));
      })
      .catch(function (err) {
        note('error', (err && err.message) || 'export error');
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function loadViewerUsers() {
    if (dashboardRole !== 'admin' || typeof apiCall !== 'function') return Promise.resolve(null);
    viewerUsersLastFetch = Date.now();
    return Promise.all([
      apiCall('/agent-lb/api/users', 'GET').catch(function () { return null; }),
      loadClientGroups(),
      loadRbacAudit(),
      loadVaultConfig(),
      loadBrokerConfig(),
    ]).then(function (results) {
      var d = results[0];
      if (d && d.ok && Array.isArray(d.users)) {
        cachedViewerUsers = d.users;
        viewerUsersLoaded = true;
        renderViewerUsers(cachedViewerUsers);
      }
      return d || null;
    }).catch(function () { return null; });
  }

  function maybeRefreshViewerUsers() {
    if (dashboardRole !== 'admin') return;
    var wsTab = document.getElementById('tabWorkstations');
    var wsVisible = !!(wsTab && wsTab.style && wsTab.style.display === 'block');
    if (!viewerUsersLoaded || (wsVisible && Date.now() - viewerUsersLastFetch >= 15000)) {
      loadViewerUsers();
    }
  }
  var lastFleetCapacity = null;
  function capacitySeverityClass(pct) {
    if (pct >= 40) return 'is-ok';
    if (pct >= 15) return 'is-warn';
    return 'is-bad';
  }
  function renderFleetCapacityBar(cap) {
    var bar = typeof document !== 'undefined' ? document.getElementById('fleetCapacityBar') : null;
    if (!bar) return;
    if (!cap || !cap.overall || !cap.overall.enabledAccounts) {
      bar.textContent = '';
      if (bar.classList) bar.classList.add('is-hidden');
      return;
    }
    lastFleetCapacity = cap;
    bar.textContent = '';
    if (bar.classList) bar.classList.remove('is-hidden');
    var lbl = el('span', 'fleet-capacity-label', typeof t === 'function' ? t('fleetCapacityLabel') : 'Fleet capacity:');
    bar.appendChild(lbl);

    var list = el('div', 'fleet-capacity-list');
    var ov = cap.overall;
    var p5 = Number.isFinite(ov.remaining5hPct) ? ov.remaining5hPct : 0;
    var p24 = Number.isFinite(ov.remaining24hPct) ? ov.remaining24hPct : 0;
    var lbl5h = typeof t === 'function' ? t('fleetCapacity5h') : '5h';
    var lbl24h = typeof t === 'function' ? t('fleetCapacity24h') : '24h';

    list.appendChild(el('span', 'fleet-capacity-pill ' + capacitySeverityClass(p5), lbl5h + ': ' + p5 + '%'));
    list.appendChild(el('span', 'fleet-capacity-pill ' + capacitySeverityClass(p24), lbl24h + ': ' + p24 + '%'));

    var tierOrder = ['claude', 'codex', 'agy_ultra', 'agy_plus', 'byok'];
    var tiers = cap.tiers && typeof cap.tiers === 'object' ? cap.tiers : {};
    for (var i = 0; i < tierOrder.length; i++) {
      var info = tiers[tierOrder[i]];
      if (!info || !info.enabled) continue;
      var tp5 = Number.isFinite(info.remaining5hPct) ? info.remaining5hPct : 0;
      var text = String(info.label || tierOrder[i]) + ' ' + tp5 + '% (' + (info.healthy || 0) + '/' + info.enabled + ')';
      list.appendChild(el('span', 'fleet-capacity-pill ' + capacitySeverityClass(tp5), text));
    }
    bar.appendChild(list);
  }
  function refreshFleetCapacityBar(gen, signal) {
    if (typeof fetch !== 'function') return;
    fetch('/agent-lb/api/fleet/capacity', { credentials: 'same-origin', signal: signal })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .then(function (data) {
        if (gen !== pollGeneration || !data || !data.ok) return;
        renderFleetCapacityBar(data);
      })
      .catch(function () {});
  }
  if (typeof registerDashboardHook === 'function') {
    registerDashboardHook('langChange', function () {
      if (lastFleetCapacity) renderFleetCapacityBar(lastFleetCapacity);
    });
  }
  function poll(forceRefresh) {
    if (pollPending) return;
    pollPending = true;
    var generation = pollGeneration;
    var controller = new AbortController();
    pollAbort = controller;
    var timeout = setTimeout(function () { controller.abort(); }, 10000);
    var fetchInit = { credentials: 'same-origin', signal: controller.signal };
    if (!forceRefresh && lastStatusEtag) {
      fetchInit.headers = { 'If-None-Match': lastStatusEtag };
    }
    return fetch('/agent-lb/status?compact=1', fetchInit)
      .then(function (res) {
        if (generation !== pollGeneration) return null;
        if (res.status === 401 || res.status === 403) {
          dashboardAuthed = false;
          if (typeof stopAgyPolling === 'function') stopAgyPolling(true);
          if (typeof clearVolatileSecrets === 'function') clearVolatileSecrets();
          else if (typeof purgeLegacyStoredKeys === 'function') purgeLegacyStoredKeys();
          showKeybox();
          return null;
        }
        if (res.status === 304) {
          var foot = document.getElementById('foot');
          if (foot && typeof t === 'function' && typeof POLL_MS !== 'undefined') {
            foot.textContent = t('summaryRefreshes', { sec: (POLL_MS / 1000), time: new Date().toLocaleTimeString() });
          }
          maybeRefreshViewerUsers();
          return null;
        }
        if (!res.ok) throw new Error('status ' + res.status);
        var etag = res.headers && typeof res.headers.get === 'function' ? res.headers.get('etag') : null;
        if (etag) lastStatusEtag = etag;
        return res.json();
      })
      .then(function (s) {
        if (!s || generation !== pollGeneration) return;
        var wasAuthed = dashboardAuthed;
        if (s.viewerMode) applyDashboardRole('viewer');
        var isViewerNow = dashboardRole === 'viewer' || Boolean(s.viewerMode);
        if (s.statusEpoch !== undefined) lastStatusEpoch = s.statusEpoch;
        document.getElementById('keybox').style.display = 'none';
        document.getElementById('app').style.display = '';
        document.getElementById('err').style.display = 'none';
        render(s);
        if (typeof updateFixAllExpiredButton === 'function') updateFixAllExpiredButton();
        if (s.storageEncryption) renderStorageEncryption(s.storageEncryption);
        dashboardAuthed = true;
        if (typeof startAgyPolling === 'function') startAgyPolling();
        if (typeof refreshFleetCapacityBar === 'function') refreshFleetCapacityBar(generation, controller.signal);
        if (isViewerNow) return;
        if (!wasAuthed && typeof emitDashboardHook === 'function') emitDashboardHook('authed', s);
        if (dashboardRole !== 'admin') return;
        maybeRefreshViewerUsers();

        // Also fetch masked client keys info with live stats (never auto-revealing secrets)
        var keysReq = fetch('/agent-lb/api/keys', { credentials: 'same-origin', signal: controller.signal })
          .then(function (kr) { return kr.ok ? kr.json() : null; });
        var wsReq = fetch('/agent-lb/api/workstations/status', { credentials: 'same-origin', signal: controller.signal })
          .then(function (wr) { return wr && wr.ok ? wr.json() : null; })
          .catch(function () { return null; });
        return Promise.all([keysReq, wsReq])
          .then(function (results) {
            var kd = results[0];
            var wd = results[1];
            if (generation !== pollGeneration) return;
            var wsByName = {};
            if (wd && wd.ok && Array.isArray(wd.workstations)) {
              wd.workstations.forEach(function (ws) {
                if (ws && typeof ws.name === 'string') wsByName[ws.name] = ws;
              });
              lastWorkstationsByName = wsByName;
            }
            if (kd) {
              if (typeof kd.primaryKeyMasked === 'string') primaryKeyMasked = kd.primaryKeyMasked;
              if (kd.primaryKey) primaryAdminKey = kd.primaryKey;
              if (Array.isArray(kd.keys)) {
                renderClientKeys(kd.keys, s.clients, Object.keys(wsByName).length ? wsByName : lastWorkstationsByName);
                syncViewerClientSelect();
              }
              updateQuickCmd();
            }
          })
          .catch(function () {
            if (generation === pollGeneration) note('error', currentLang === 'pl' ? 'Nie udało się odświeżyć listy kluczy.' : 'Could not refresh client keys.');
          });
      })
      .catch(function (e) {
        if (generation !== pollGeneration) return;
        var err = document.getElementById('err');
        err.style.display = 'block';
        err.textContent = 'Cannot reach the proxy: ' + e.message;
      }).finally(function () {
        clearTimeout(timeout);
        if (pollAbort === controller) {
          pollAbort = null;
          pollPending = false;
        }
      });
  }

  function start() {
    poll();
    if (!timer) timer = setInterval(poll, POLL_MS);
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        if (timer) { clearInterval(timer); timer = null; }
        emitDashboardHook('visibility', { hidden: true });
      } else if (dashboardAuthed) {
        if (!timer) timer = setInterval(poll, POLL_MS);
        poll();
        emitDashboardHook('visibility', { hidden: false });
      }
    });
  }

  function checkAuthAndStart() {
    purgeLegacyStoredKeys();
    fetch('/agent-lb/api/auth/verify', { credentials: 'same-origin' })
      .then(function (res) {
        if (res.status === 200) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            applyDashboardRole(data && data.role ? data.role : 'admin');
            document.getElementById('keybox').style.display = 'none';
            document.getElementById('app').style.display = '';
            start();
          });
        } else {
          showKeybox();
        }
      })
      .catch(function () {
        showKeybox();
      });
  }

  function hideKeyboxMessages() {
    var e = document.getElementById('keyboxErr');
    if (e) e.style.display = 'none';
    var i = document.getElementById('keyboxInfo');
    if (i) i.style.display = 'none';
  }

  // Handle URL reset_token parameter if present
  (function initResetTokenFromUrl() {
    try {
      var params = new URLSearchParams(window.location.search);
      var token = params.get('reset_token');
      if (token) {
        showKeybox();
        var lView = document.getElementById('loginView');
        var kView = document.getElementById('apiKeyView');
        var fView = document.getElementById('forgotView');
        var rFields = document.getElementById('resetFields');
        if (lView) lView.style.display = 'none';
        if (kView) kView.style.display = 'none';
        if (fView) fView.style.display = 'block';
        if (rFields) rFields.style.display = 'block';
        var rCode = document.getElementById('resetCode');
        if (rCode) rCode.value = token;
        var info = document.getElementById('keyboxInfo');
        if (info) {
          info.textContent = currentLang === 'pl'
            ? 'Wprowadź nowe hasło poniżej, aby dokończyć resetowanie.'
            : 'Enter your new password below to complete the reset.';
          info.style.display = 'block';
        }
      }
    } catch (_e) {}
  })();

  // View toggle event listeners
  var linkForgot = document.getElementById('linkForgotPassword');
  var linkApi = document.getElementById('linkToggleApiKey');
  var linkBackPass = document.getElementById('linkBackToPassword');
  var linkBackForgot = document.getElementById('linkBackFromForgot');

  if (linkForgot) {
    linkForgot.addEventListener('click', function (e) {
      e.preventDefault();
      document.getElementById('loginView').style.display = 'none';
      document.getElementById('apiKeyView').style.display = 'none';
      document.getElementById('forgotView').style.display = 'block';
      hideKeyboxMessages();
    });
  }
  if (linkApi) {
    linkApi.addEventListener('click', function (e) {
      e.preventDefault();
      document.getElementById('loginView').style.display = 'none';
      document.getElementById('forgotView').style.display = 'none';
      document.getElementById('apiKeyView').style.display = 'block';
      hideKeyboxMessages();
    });
  }
  if (linkBackPass) {
    linkBackPass.addEventListener('click', function (e) {
      e.preventDefault();
      document.getElementById('apiKeyView').style.display = 'none';
      document.getElementById('forgotView').style.display = 'none';
      document.getElementById('loginView').style.display = 'block';
      hideKeyboxMessages();
    });
  }
  if (linkBackForgot) {
    linkBackForgot.addEventListener('click', function (e) {
      e.preventDefault();
      document.getElementById('apiKeyView').style.display = 'none';
      document.getElementById('forgotView').style.display = 'none';
      document.getElementById('loginView').style.display = 'block';
      hideKeyboxMessages();
    });
  }

  // Standard Username & Password Form submit
  var loginForm = document.getElementById('loginForm');
  if (loginForm) {
    loginForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var btn = document.getElementById('go');
      var user = (document.getElementById('loginUser').value || '').trim();
      var pass = document.getElementById('loginPass').value || '';
      if (!pass) {
        showKeybox(currentLang === 'pl' ? 'Wprowadź hasło przed logowaniem.' : 'Please enter your password.');
        return;
      }
      btn.disabled = true;
      btn.textContent = currentLang === 'pl' ? 'Logowanie...' : 'Logging in...';

      fetch('/agent-lb/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: user, password: pass })
      })
        .then(function (res) {
          if (res.ok) {
            return res.json().catch(function () { return {}; }).then(function (data) {
              purgeLegacyStoredKeys();
              var lp = document.getElementById('loginPass');
              if (lp) lp.value = '';
              applyDashboardRole(data && data.role ? data.role : 'admin');
              document.getElementById('keybox').style.display = 'none';
              document.getElementById('app').style.display = '';
              start();
            });
          } else {
            return res.json().then(function (errData) {
              showKeybox(errData && errData.error ? errData.error : (currentLang === 'pl' ? 'Nieprawidłowy login lub hasło.' : 'Invalid username or password.'));
            }).catch(function () {
              showKeybox(currentLang === 'pl' ? 'Nieprawidłowy login lub hasło.' : 'Invalid username or password.');
            });
          }
        })
        .catch(function (err) {
          showKeybox((currentLang === 'pl' ? 'Błąd połączenia: ' : 'Connection error: ') + err.message);
        })
        .finally(function () {
          btn.disabled = false;
          btn.textContent = currentLang === 'pl' ? 'Zaloguj się' : 'Log In';
        });
    });
  }

  // Forgot password: send PIN & link
  var btnSendForgot = document.getElementById('btnSendForgot');
  if (btnSendForgot) {
    btnSendForgot.addEventListener('click', function () {
      var target = (document.getElementById('forgotTarget').value || '').trim();
      btnSendForgot.disabled = true;
      btnSendForgot.textContent = currentLang === 'pl' ? 'Wysyłanie...' : 'Sending...';

      fetch('/agent-lb/api/auth/forgot-password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: target })
      })
        .then(function (res) {
          return res.json().then(function (data) {
            if (res.ok && data.ok) {
              var kInfo = document.getElementById('keyboxInfo');
              if (kInfo) {
                kInfo.textContent = data.message || (currentLang === 'pl' ? 'Wysłano link i kod PIN na Twój adres e-mail.' : 'Link and PIN code sent to your email.');
                kInfo.style.display = 'block';
              }
              document.getElementById('resetFields').style.display = 'block';
            } else {
              showKeybox(data.error || (currentLang === 'pl' ? 'Błąd wysyłania kodu.' : 'Error sending reset code.'));
            }
          });
        })
        .catch(function (err) {
          showKeybox((currentLang === 'pl' ? 'Błąd połączenia: ' : 'Connection error: ') + err.message);
        })
        .finally(function () {
          btnSendForgot.disabled = false;
          btnSendForgot.textContent = currentLang === 'pl' ? 'Wyślij kod i link na e-mail' : 'Send code and link via email';
        });
    });
  }

  // Complete password reset
  var btnCompleteReset = document.getElementById('btnCompleteReset');
  if (btnCompleteReset) {
    btnCompleteReset.addEventListener('click', function () {
      var code = (document.getElementById('resetCode').value || '').trim();
      var newPass = document.getElementById('resetNewPass').value || '';
      if (!code || !newPass) {
        showKeybox(currentLang === 'pl' ? 'Wprowadź kod PIN oraz nowe hasło.' : 'Please enter the PIN code and new password.');
        return;
      }
      btnCompleteReset.disabled = true;
      btnCompleteReset.textContent = currentLang === 'pl' ? 'Zapisywanie...' : 'Saving...';

      fetch('/agent-lb/api/auth/reset-password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code, newPassword: newPass })
      })
        .then(function (res) {
          return res.json().then(function (data) {
            if (res.ok && data.ok) {
              purgeLegacyStoredKeys();
              var rc = document.getElementById('resetCode');
              if (rc) rc.value = '';
              var rnp = document.getElementById('resetNewPass');
              if (rnp) rnp.value = '';
              document.getElementById('keybox').style.display = 'none';
              document.getElementById('app').style.display = '';
              start();
            } else {
              showKeybox(data.error || (currentLang === 'pl' ? 'Błąd resetowania hasła.' : 'Error resetting password.'));
            }
          });
        })
        .catch(function (err) {
          showKeybox((currentLang === 'pl' ? 'Błąd połączenia: ' : 'Connection error: ') + err.message);
        })
        .finally(function () {
          btnCompleteReset.disabled = false;
          btnCompleteReset.textContent = currentLang === 'pl' ? 'Ustaw nowe hasło i zaloguj' : 'Set new password and log in';
        });
    });
  }

  // API Key login alternative
  var goKey = document.getElementById('goKey');
  if (goKey) {
    goKey.addEventListener('click', function () {
      var v = (document.getElementById('key').value || '').trim();
      v = v.replace(/^export\s+ANTHROPIC_API_KEY\s*=\s*/i, '')
           .replace(/^ANTHROPIC_API_KEY\s*=\s*/i, '')
           .replace(/^["']|["']$/g, '')
           .trim();
      if (!v) {
        showKeybox(currentLang === 'pl' ? 'Wprowadź klucz API przed logowaniem.' : 'Please enter an API key.');
        return;
      }
      goKey.disabled = true;
      goKey.textContent = currentLang === 'pl' ? 'Logowanie...' : 'Logging in...';

      fetch('/agent-lb/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: v })
      })
        .then(function (res) {
          if (res.ok) {
            purgeLegacyStoredKeys();
            var ki = document.getElementById('key');
            if (ki) ki.value = '';
            document.getElementById('keybox').style.display = 'none';
            document.getElementById('app').style.display = '';
            start();
          } else {
            showKeybox(currentLang === 'pl' ? 'Nieprawidłowy klucz administracyjny.' : 'Invalid administrative key.');
          }
        })
        .catch(function (err) {
          showKeybox(err.message);
        })
        .finally(function () {
          goKey.disabled = false;
          goKey.textContent = currentLang === 'pl' ? 'Zaloguj się' : 'Log In';
        });
    });
  }

  var keyInput = document.getElementById('key');
  if (keyInput) {
    keyInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        var g = document.getElementById('goKey');
        if (g) g.click();
      }
    });
  }

  var btnLogout = document.getElementById('btnLogout');
  if (btnLogout) {
    btnLogout.addEventListener('click', function () {
      clearVolatileSecrets();
      showKeybox();
      fetch('/agent-lb/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).then(function (res) {
        if (!res.ok) throw new Error('status ' + res.status);
        showKeybox(null, currentLang === 'pl' ? 'Zostałeś pomyślnie wylogowany.' : 'You have been logged out successfully.');
      }).catch(function () {
        showKeybox(currentLang === 'pl' ? 'Nie udało się zakończyć sesji na serwerze. Spróbuj ponownie.' : 'Could not end the server session. Please try again.');
      });
    });
  }

  ['fProject', 'fClient'].forEach(function (id) {
    document.getElementById(id).addEventListener('change', function () {
      setSessionPage(0);
      sessionFilters[id === 'fProject' ? 'project' : 'client'] = this.value;
      if (lastStatus) render(lastStatus);
    });
  });

  function setModalKeyVisible(v) { modalKeyVisible = !!v; }
  function setSetupAgylbUserChoice(v) { setupAgylbUserChoice = v; }
  function setCurrentQuickKey(v) { currentQuickKey = v; }

  // Header button: Test fleet
  var btnTestFleet = document.getElementById('btnTestFleet');
  if (btnTestFleet) {
    btnTestFleet.addEventListener('click', function () { doTestFleet(this); });
  }

  // Header button: Reload fleet
  var btnReloadFleet = document.getElementById('btnReloadFleet');
  if (btnReloadFleet) {
    btnReloadFleet.addEventListener('click', function () { doReloadFleet(this); });
  }

  // Header button: Reboot server
  var btnReboot = document.getElementById('btnRebootServer');
  if (btnReboot) {
    btnReboot.addEventListener('click', function () { doRebootServer(this); });
  }

  function openAddAccountModal(provider) {
    resetAddApiKeyForm();
    var isCodex = provider === 'codex';
    var isMwapi = provider === 'mwapi';
    var isMiraiapi = provider === 'miraiapi';
    var isGrok = provider === 'grok';
    var rAnthropic = document.getElementById('radioProvAnthropic');
    var rCodex = document.getElementById('radioProvCodex');
    var rMwapi = document.getElementById('radioProvMwapi');
    var rMiraiapi = document.getElementById('radioProvMiraiapi');
    var rGrok = document.getElementById('radioProvGrok');
    if (rAnthropic) rAnthropic.checked = !isCodex && !isMwapi && !isMiraiapi && !isGrok;
    if (rCodex) rCodex.checked = isCodex;
    if (rMwapi) rMwapi.checked = isMwapi;
    if (rMiraiapi) rMiraiapi.checked = isMiraiapi;
    if (rGrok) rGrok.checked = isGrok;

    updateAddAccountProviderUI();
    var dcNameInput = document.getElementById('inDeviceCodeName');
    if (dcNameInput) dcNameInput.value = '';
    var dcPrioInput = document.getElementById('inDeviceCodePrio');
    if (dcPrioInput) dcPrioInput.value = '0';
    document.getElementById('oauthStep1').style.display = 'block';
    document.getElementById('oauthStep2').style.display = 'none';
    openModal('modalAddAccount');
    if (isGrok) {
      var grokStart = document.getElementById('btnStartDeviceCode');
      if (grokStart) grokStart.focus();
    }
  }

  // --- Sequential "Fix all expired" re-login queue (OPS-29-03) ---
  var reloginQueue = { active: false, items: [], index: 0, advancing: false, token: 0 };

  function isReloginQueueAdvancing() {
    return Boolean(reloginQueue.advancing);
  }

  function getReloginQueueToken() {
    return reloginQueue.active ? reloginQueue.token : null;
  }

  function collectExpiredReloginAccounts(statusData, agyAccountsList) {
    var out = [];
    var statusAccounts = statusData && Array.isArray(statusData.accounts) ? statusData.accounts : [];
    for (var i = 0; i < statusAccounts.length; i++) {
      var a = statusAccounts[i];
      if (!a || a.disabled) continue;
      if (a.type === 'api_key' || a.authType === 'api_key') continue;
      var lastErrObj = a.lastError && typeof a.lastError === 'object' ? a.lastError : null;
      var lastErrReason = lastErrObj ? String(lastErrObj.reason || '') : '';
      var lastErrStatus = lastErrObj ? Number(lastErrObj.status) : 0;
      var errText = lastErrObj
        ? String(lastErrObj.error || lastErrObj.message || '')
        : String(a.lastError || a.error || '');
      var isExpired = Boolean(
        a.deadRefreshToken ||
        a.status === 'auth' ||
        a.unavailable === 'auth' ||
        a.unavailable === 'unauthorized' ||
        lastErrReason === 'auth' ||
        lastErrReason === 'unauthorized' ||
        lastErrStatus === 401 ||
        (a.status === 'error' && /\b401\b|invalidated|re-?login|unauthorized|oauth|refresh_token/i.test(errText)) ||
        (a.needsRelogin && a.status !== 'error')
      );
      if (!isExpired) continue;
      out.push({
        kind: 'oauth',
        name: a.name || '',
        priority: a.priority != null ? a.priority : 0,
        provider: a.provider || 'anthropic',
        deadRefreshToken: Boolean(a.deadRefreshToken),
      });
    }
    var agyList = Array.isArray(agyAccountsList) ? agyAccountsList : [];
    for (var j = 0; j < agyList.length; j++) {
      var ag = agyList[j];
      if (!ag || ag.enabled === false) continue;
      var diagStatus = ag.diagnostics ? (ag.diagnostics.routingStatus || ag.diagnostics.status) : null;
      var agExpired = diagStatus === 'auth_invalid' || Boolean(ag.health && ag.health.reason === 'auth_required');
      if (!agExpired) continue;
      out.push({
        kind: 'agy',
        id: ag.id || '',
        name: ag.name || ag.email || ag.id || '',
        email: ag.email || ag.name || '',
        provider: 'agy',
      });
    }
    return out;
  }

  function renderReloginQueueBars() {
    var bars = [
      { bar: document.getElementById('reloginQueueBar'), text: document.getElementById('reloginQueueText') },
      { bar: document.getElementById('agyReloginQueueBar'), text: document.getElementById('agyReloginQueueText') },
    ];
    var current = reloginQueue.active ? reloginQueue.items[reloginQueue.index] : null;
    for (var i = 0; i < bars.length; i++) {
      var bar = bars[i].bar;
      var txt = bars[i].text;
      if (!bar) continue;
      if (reloginQueue.active && current) {
        if (bar.classList) bar.classList.remove('is-hidden');
        if (txt) {
          var provLabel = current.provider === 'codex' ? 'OpenAI Codex' : (current.provider === 'agy' ? 'AGY' : (current.provider === 'grok' ? 'Grok' : 'Claude'));
          txt.textContent = typeof t === 'function'
            ? t('reloginQueueProgress', { pos: reloginQueue.index + 1, total: reloginQueue.items.length, provider: provLabel })
            : ('Queue ' + (reloginQueue.index + 1) + '/' + reloginQueue.items.length + ' (' + provLabel + ')');
        }
      } else if (bar.classList) {
        bar.classList.add('is-hidden');
      }
    }
  }

  function updateFixAllExpiredButton() {
    var btn = document.getElementById('btnFixAllExpired');
    var lbl = document.getElementById('btnFixAllExpiredLabel');
    if (!btn) return;
    var expired = collectExpiredReloginAccounts(
      typeof lastStatus !== 'undefined' ? lastStatus : null,
      typeof agyData !== 'undefined' && agyData ? agyData.accounts : []
    );
    var show = expired.length > 0 && dashboardRole === 'admin';
    if (btn.classList) {
      if (show) btn.classList.remove('is-hidden');
      else btn.classList.add('is-hidden');
    }
    if (lbl) {
      var base = typeof t === 'function' ? t('btnFixAllExpired') : 'Fix expired';
      lbl.textContent = expired.length > 0 ? (base + ' (' + expired.length + ')') : base;
    }
    if (reloginQueue.active) renderReloginQueueBars();
  }

  function clearReloginQueue(closeActiveModal) {
    reloginQueue.active = false;
    reloginQueue.items = [];
    reloginQueue.index = 0;
    reloginQueue.advancing = false;
    reloginQueue.token += 1;
    renderReloginQueueBars();
    if (closeActiveModal) {
      closeModal('modalRelogin');
      closeModal('modalAgyLogin');
      closeModal('modalAddAccount');
    }
  }

  function openReloginQueueItem(item) {
    if (!item) {
      clearReloginQueue(true);
      note('ok', typeof t === 'function' ? t('reloginQueueDone') : 'Finished expired accounts re-login queue.');
      return;
    }
    reloginQueue.advancing = true;
    try {
      if (item.kind === 'agy') {
        closeModal('modalRelogin');
        closeModal('modalAddAccount');
        if (typeof agyStartLogin === 'function') agyStartLogin(item.email || item.name || '');
      } else if (item.provider === 'grok') {
        closeModal('modalRelogin');
        closeModal('modalAgyLogin');
        startReLogin(item.name, item.priority, item.provider, { deadRefreshToken: Boolean(item.deadRefreshToken) });
      } else {
        closeModal('modalAgyLogin');
        closeModal('modalAddAccount');
        startReLogin(item.name, item.priority, item.provider, { deadRefreshToken: Boolean(item.deadRefreshToken) });
      }
      renderReloginQueueBars();
    } finally {
      reloginQueue.advancing = false;
    }
  }

  function startFixAllExpiredQueue() {
    if (dashboardRole !== 'admin') return;
    var items = collectExpiredReloginAccounts(
      typeof lastStatus !== 'undefined' ? lastStatus : null,
      typeof agyData !== 'undefined' && agyData ? agyData.accounts : []
    );
    if (!items.length) {
      note('ok', typeof t === 'function' ? t('reloginQueueEmpty') : 'No expired accounts need re-login.');
      updateFixAllExpiredButton();
      return;
    }
    reloginQueue.active = true;
    reloginQueue.items = items;
    reloginQueue.index = 0;
    reloginQueue.token += 1;
    openReloginQueueItem(items[0]);
  }

  function advanceReloginQueue(expectedToken) {
    if (!reloginQueue.active) return;
    if (expectedToken != null && expectedToken !== reloginQueue.token) return;
    reloginQueue.index += 1;
    reloginQueue.token += 1;
    if (reloginQueue.index >= reloginQueue.items.length) {
      clearReloginQueue(true);
      note('ok', typeof t === 'function' ? t('reloginQueueDone') : 'Finished expired accounts re-login queue.');
      return;
    }
    openReloginQueueItem(reloginQueue.items[reloginQueue.index]);
  }

  var btnFixAllExpiredEl = document.getElementById('btnFixAllExpired');
  if (btnFixAllExpiredEl) btnFixAllExpiredEl.addEventListener('click', startFixAllExpiredQueue);
  ['btnReloginQueueSkip', 'btnAgyReloginQueueSkip'].forEach(function (id) {
    var b = document.getElementById(id);
    if (b) b.addEventListener('click', function () { advanceReloginQueue(); });
  });
  ['btnReloginQueueStop', 'btnAgyReloginQueueStop'].forEach(function (id) {
    var b = document.getElementById(id);
    if (b) b.addEventListener('click', function () { clearReloginQueue(true); });
  });
  registerModalDismissHandler('modalRelogin', function () {
    if (!reloginQueue.advancing && reloginQueue.active) clearReloginQueue(false);
    closeModal('modalRelogin', { skipOnClose: true });
  });
  registerDashboardHook('langChange', updateFixAllExpiredButton);

  // Modals opening/closing
  ['btnShowAddClaude', 'btnAddClaudeCol'].forEach(function (id) {
    var b = document.getElementById(id);
    if (b) b.addEventListener('click', function () { openAddAccountModal('anthropic'); });
  });

  ['btnShowAddCodex', 'btnAddCodexCol'].forEach(function (id) {
    var b = document.getElementById(id);
    if (b) b.addEventListener('click', function () { openAddAccountModal('codex'); });
  });

  var btnAddGrokCol = document.getElementById('btnAddGrokCol');
  if (btnAddGrokCol) btnAddGrokCol.addEventListener('click', function () { openAddAccountModal('grok'); });

  (function wireViewerUsersAdminUI() {
    var btnToggleForm = document.getElementById('btnToggleAddViewerForm');
    var form = document.getElementById('viewerUserAddForm');
    var btnCancel = document.getElementById('btnCancelAddViewer');
    if (btnToggleForm && form) {
      btnToggleForm.addEventListener('click', function () {
        var open = form.style.display === 'none';
        form.style.display = open ? 'block' : 'none';
        if (open) {
          syncViewerClientSelect();
          var uIn = document.getElementById('inpViewerUsername');
          if (uIn) uIn.focus();
        }
      });
    }
    if (btnCancel && form) {
      btnCancel.addEventListener('click', function () {
        form.style.display = 'none';
      });
    }
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var uIn = document.getElementById('inpViewerUsername');
        var pIn = document.getElementById('inpViewerPassword');
        var rSel = document.getElementById('selViewerRole');
        var cSel = document.getElementById('selViewerClient');
        var btn = document.getElementById('btnCreateViewerUser');
        var username = uIn ? uIn.value.trim() : '';
        var password = pIn ? pIn.value : '';
        var role = rSel ? rSel.value : 'viewer';
        var clientName = cSel ? cSel.value : '';
        if (btn) btn.disabled = true;
        apiCall('/agent-lb/api/users', 'POST', { username: username, password: password, role: role, clientName: clientName || null })
          .then(function (d) {
            if (d && d.ok) {
              if (uIn) uIn.value = '';
              if (pIn) pIn.value = '';
              if (rSel) rSel.value = 'viewer';
              form.style.display = 'none';
              note('ok', currentLang === 'pl' ? ('Utworzono użytkownika ' + username + ' (' + role + ')') : ('Created user ' + username + ' (' + role + ')'));
              loadViewerUsers();
            } else if (d) {
              note('error', d.error || 'error');
            }
          })
          .finally(function () {
            if (btn) btn.disabled = false;
          });
      });
    }
    var btnRefreshAudit = document.getElementById('btnRefreshRbacAudit');
    if (btnRefreshAudit) {
      btnRefreshAudit.addEventListener('click', function () { loadRbacAudit(); });
    }
    var btnDrill = document.getElementById('btnRunBackupDrill');
    if (btnDrill) {
      btnDrill.addEventListener('click', function () { doRunBackupDrill(); });
    }
    var btnOpsExport = document.getElementById('btnOpsExportBackup');
    if (btnOpsExport) {
      btnOpsExport.addEventListener('click', function () {
        if (typeof doExportRedactedBackup === 'function') doExportRedactedBackup();
      });
    }
    var selVaultMode = document.getElementById('selVaultMode');
    if (selVaultMode) {
      selVaultMode.addEventListener('change', syncVaultModeVisibility);
      syncVaultModeVisibility();
    }
    var vaultForm = document.getElementById('vaultConfigForm');
    if (vaultForm) {
      vaultForm.addEventListener('submit', function (e) {
        e.preventDefault();
        saveVaultConfig();
      });
    }
    var btnTestVault = document.getElementById('btnTestVaultConn');
    if (btnTestVault) {
      btnTestVault.addEventListener('click', function () { testVaultConnection(); });
    }
    var btnVaultFast = document.getElementById('btnVaultScanFast');
    if (btnVaultFast) {
      btnVaultFast.addEventListener('click', function () { runVaultDiscovery(false); });
    }
    var btnVaultProbe = document.getElementById('btnVaultScanProbe');
    if (btnVaultProbe) {
      btnVaultProbe.addEventListener('click', function () { runVaultDiscovery(true); });
    }
    var btnVaultExportJson = document.getElementById('btnVaultExportJson');
    if (btnVaultExportJson) {
      btnVaultExportJson.addEventListener('click', function () { exportVaultSummary('json'); });
    }
    var btnVaultExportCsv = document.getElementById('btnVaultExportCsv');
    if (btnVaultExportCsv) {
      btnVaultExportCsv.addEventListener('click', function () { exportVaultSummary('csv'); });
    }
    var brokerForm = document.getElementById('brokerConfigForm');
    if (brokerForm) {
      brokerForm.addEventListener('submit', function (e) {
        e.preventDefault();
        saveBrokerConfig();
      });
    }
    var btnBrokerLoad = document.getElementById('btnBrokerLoadCandidates');
    if (btnBrokerLoad) {
      btnBrokerLoad.addEventListener('click', function () { loadBrokerCandidates(); });
    }
    if (typeof registerDashboardHook === 'function') {
      registerDashboardHook('langChange', function () {
        if (dashboardRole === 'admin') {
          syncViewerClientSelect();
          renderViewerUsers(cachedViewerUsers);
          renderRbacAudit(cachedRbacAudit);
          renderStorageEncryption(lastStorageEncryption);
          if (lastBackupDrillReport) renderBackupDrillResult(lastBackupDrillReport);
          renderVaultConfigState(cachedVaultConfig, cachedVaultCli);
          if (cachedVaultReport) renderVaultDiscovery(cachedVaultReport);
          renderBrokerConfigState(cachedBrokerConfig);
          if (cachedBrokerReport) renderBrokerCandidates(cachedBrokerReport);
        } else {
          applyDashboardRole(dashboardRole);
        }
      });
      registerDashboardHook('tabChange', function (ev) {
        if (dashboardRole === 'admin' && ev && ev.nextTab === 'tabWorkstations') {
          loadViewerUsers();
        }
      });
    }
  })();
