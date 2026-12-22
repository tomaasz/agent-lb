/* global accountTokens:readonly, agyData:readonly, apiCall:readonly, cachedClientKeys:readonly, closeModal:readonly, copyQuickCmd:readonly, copyToClipboard:readonly, currentLang:readonly, currentTheme:readonly, deviceCodePollTimer:writable, doAddApiKey:readonly, doAddClientKey:readonly, doAddImportPath:readonly, doAddOAuth:readonly, doCompleteOAuth:readonly, doCompleteReloginOAuth:readonly, doExportRedactedBackup:readonly, doPullSetup:readonly, doStartDeviceCode:readonly, doStartOAuth:readonly, doStartReloginOAuth:readonly, doSubmitReloginImport:readonly, doSubmitReloginJson:readonly, el:readonly, fmtAgo:readonly, fmtNum:readonly, getSelectedAddProvider:readonly, lastStatus:readonly, modalKeyVisible:writable, modalStationKey:writable, museFleetModule:readonly, note:readonly, openAddAccountModal:readonly, openModal:readonly, openWorkstationSetup:readonly, poll:readonly, pollGeneration:readonly, primaryAdminKey:writable, primaryKeyMasked:readonly, registerModalDismissHandler:readonly, resetFleetRoutingDefaults:readonly, restartServer:readonly, saveCachedKeys:readonly, selectReloginTab:readonly, selectSetupTab:readonly, setBtnIconLabel:readonly, setCurrentQuickKey:readonly, setLang:readonly, setQuickTab:readonly, setQuickTool:readonly, setSetupAgylbUserChoice:readonly, setStationRelayPermission:readonly, setTheme:readonly, setupStationPolicies:readonly, stationCanUseAgylb:readonly, statusDot:readonly, svgIcon:readonly, t:readonly, toggleDrain:readonly, updateAddAccountProviderUI:readonly, updateFleetRouting:readonly, updateI18nDOM:readonly, updateModalCommands:readonly, updateQuickCmd:readonly */
/* exported openAccountUsageModal, selectTab, updateTestModelsAndAccounts */
  var bGenericAdd = document.getElementById('btnShowAddAccount');
  if (bGenericAdd) {
    bGenericAdd.addEventListener('click', function () { openAddAccountModal(getSelectedAddProvider()); });
  }

  document.getElementById('btnCloseAddAccount').addEventListener('click', function () {
    closeModal('modalAddAccount');
  });

  ['radioProvAnthropic', 'radioProvCodex', 'radioProvMwapi', 'radioProvMiraiapi', 'radioProvGrok'].forEach(function (id) {
    var r = document.getElementById(id);
    if (r) {
      r.addEventListener('change', function () {
        updateAddAccountProviderUI();
      });
    }
  });

  ['inApiKeyUpstream', 'inApiKeyDefaultModel', 'inApiKeyQuotaUrl'].forEach(function (id) {
    var inp = document.getElementById(id);
    if (inp) {
      inp.addEventListener('input', function () {
        delete this.dataset.presetValue;
      });
    }
  });

  var inImportPath = document.getElementById('inImportPath');
  if (inImportPath) {
    inImportPath.addEventListener('input', function () {
      this.dataset.customized = 'true';
    });
  }

  document.getElementById('btnShowAddClientKey').addEventListener('click', function () {
    openModal('modalAddClientKey');
  });
  document.getElementById('btnCloseAddClientKey').addEventListener('click', function () {
    closeModal('modalAddClientKey');
  });

  // Account & Fleet Usage Modals (Kto i na co zużył limity)
  var currentUsageAccount = null;

  function switchUsageTab(activeBtnId, activeContentId, allBtnIds, allContentIds) {
    allBtnIds.forEach(function (id) {
      var b = document.getElementById(id);
      if (b) {
        if (id === activeBtnId) b.classList.add('active');
        else b.classList.remove('active');
      }
    });
    allContentIds.forEach(function (id) {
      var c = document.getElementById(id);
      if (c) c.style.display = id === activeContentId ? 'block' : 'none';
    });
  }

  function renderUsageClientsTable(table, byClient, totalTok) {
    if (!table) return;
    table.textContent = '';
    var thead = el('tr', 'usage-thead');
    (currentLang === 'pl' ? ['Klient / Stacja', 'Żądania', 'Input tok', 'Output tok', 'Cache tok', 'Razem tok', 'Udział w koncie', 'Ostatnio aktywny'] : ['Client / Station', 'Requests', 'Input tok', 'Output tok', 'Cache tok', 'Total tok', 'Account share', 'Last active']).forEach(function (h, i) {
      thead.appendChild(el('th', i >= 1 && i <= 5 ? 'num' : '', h));
    });
    table.appendChild(thead);

    var entries = Object.entries(byClient || {});
    if (!entries.length) {
      var trEmpty = el('tr');
      var tdEmpty = el('td', 'usage-empty-cell', currentLang === 'pl' ? 'Brak zarejestrowanego zużycia przez klientów na tym koncie.' : 'No recorded client usage for this account.');
      tdEmpty.colSpan = 8;
      trEmpty.appendChild(tdEmpty);
      table.appendChild(trEmpty);
      return;
    }

    entries.sort(function (a, b) {
      return (b[1].totalTokens || 0) - (a[1].totalTokens || 0);
    });

    entries.forEach(function (entry) {
      var name = entry[0];
      var c = entry[1] || {};
      var tr = el('tr');
      var tdName = el('td', 'mono fw-semibold', name);
      tr.appendChild(tdName);
      tr.appendChild(el('td', 'num', fmtNum(c.requests || 0)));
      tr.appendChild(el('td', 'num', fmtNum(c.inputTokens || 0)));
      tr.appendChild(el('td', 'num', fmtNum(c.outputTokens || 0)));
      tr.appendChild(el('td', 'num', fmtNum((c.cacheReadTokens || 0) + (c.cacheCreationTokens || 0))));
      var tdTotal = el('td', 'num fw-semibold text-accent', fmtNum(c.totalTokens || 0));
      tr.appendChild(tdTotal);

      var tdShare = el('td');
      var pct = totalTok > 0 ? Math.min(100, Math.round(((c.totalTokens || 0) / totalTok) * 100)) : 0;
      var barWrap = el('div', 'usage-share-wrap');
      var barBg = el('div', 'usage-share-track');
      var barFill = el('div', 'usage-share-fill');
      barFill.style.width = pct + '%';
      barBg.appendChild(barFill);
      barWrap.appendChild(barBg);
      barWrap.appendChild(el('span', 'mono', pct + '%'));
      tdShare.appendChild(barWrap);
      tr.appendChild(tdShare);

      tr.appendChild(el('td', '', c.lastUsed ? fmtAgo(c.lastUsed) : '—'));
      table.appendChild(tr);
    });
  }

  function renderUsageSessionsTable(table, bySession) {
    if (!table) return;
    table.textContent = '';
    var thead = el('tr', 'usage-thead');
    (currentLang === 'pl' ? ['Zadanie / Cel / Sesja', 'Projekt', 'Model', 'Klient', 'Żądania', 'Razem tok', 'Ostatnio'] : ['Task / Goal / Session', 'Project', 'Model', 'Client', 'Requests', 'Total tok', 'Last active']).forEach(function (h, i) {
      thead.appendChild(el('th', i === 4 || i === 5 ? 'num' : '', h));
    });
    table.appendChild(thead);

    var entries = Object.entries(bySession || {});
    if (!entries.length) {
      var trEmpty = el('tr');
      var tdEmpty = el('td', 'usage-empty-cell', currentLang === 'pl' ? 'Brak zarejestrowanych sesji dla tego konta.' : 'No recorded sessions for this account.');
      tdEmpty.colSpan = 7;
      trEmpty.appendChild(tdEmpty);
      table.appendChild(trEmpty);
      return;
    }

    entries.sort(function (a, b) {
      return (b[1].lastUsed || '').localeCompare(a[1].lastUsed || '');
    });

    entries.forEach(function (entry) {
      var id = entry[0];
      var s = entry[1] || {};
      var tr = el('tr');

      var tdTitle = el('td');
      var label = s.title || (id ? id.slice(0, 8) + '...' : 'Sesja');
      var sp = el('span', '', label);
      sp.title = 'Sesja: ' + id + (s.title ? '\nTytuł: ' + s.title : '');
      tdTitle.appendChild(sp);
      tr.appendChild(tdTitle);

      tr.appendChild(el('td', '', s.project || '—'));
      var tdModel = el('td', 'mono', s.model || '—');
      tr.appendChild(tdModel);

      var tdClient = el('td', 'mono', s.client || '—');
      tr.appendChild(tdClient);

      tr.appendChild(el('td', 'num', fmtNum(s.requests || 0)));
      var tdTok = el('td', 'num fw-semibold text-accent', fmtNum(s.totalTokens || 0));
      tr.appendChild(tdTok);

      tr.appendChild(el('td', '', s.lastUsed ? fmtAgo(s.lastUsed) : '—'));
      table.appendChild(tr);
    });
  }

  function renderUsageRecentTable(table, recent) {
    if (!table) return;
    table.textContent = '';
    var thead = el('tr', 'usage-thead');
    (currentLang === 'pl' ? ['Czas', 'Klient', 'Zadanie / Cel', 'Model', 'Tokeny (In / Out / Cache / Suma)'] : ['Time', 'Client', 'Task / Goal', 'Model', 'Tokens (In / Out / Cache / Total)']).forEach(function (h, i) {
      thead.appendChild(el('th', i === 4 ? 'num' : '', h));
    });
    table.appendChild(thead);

    var items = Array.isArray(recent) ? recent : [];
    if (!items.length) {
      var trEmpty = el('tr');
      var tdEmpty = el('td', 'usage-empty-cell', currentLang === 'pl' ? 'Brak historii ostatnich zapytań dla tego konta.' : 'No recent request history for this account.');
      tdEmpty.colSpan = 5;
      trEmpty.appendChild(tdEmpty);
      table.appendChild(trEmpty);
      return;
    }

    items.forEach(function (r) {
      var tr = el('tr');
      var tStr = r.timestamp ? (new Date(r.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' (' + fmtAgo(r.timestamp) + ')') : '—';
      tr.appendChild(el('td', '', tStr));

      var tdClient = el('td', 'mono fw-semibold', r.client || '—');
      tr.appendChild(tdClient);

      var tdTask = el('td');
      var taskDesc = r.sessionTitle || (r.sessionId ? r.sessionId.slice(0, 8) + '...' : 'Zapytanie API');
      var spanTask = el('span', '', taskDesc);
      if (r.sessionId) spanTask.title = 'Sesja ID: ' + r.sessionId + (r.sessionTitle ? '\n' + r.sessionTitle : '');
      tdTask.appendChild(spanTask);
      tr.appendChild(tdTask);

      var tdModel = el('td', 'mono', r.model || '—');
      tr.appendChild(tdModel);

      var tdTok = el('td', 'num mono fw-semibold text-accent', fmtNum(r.inputTokens || 0) + ' / ' + fmtNum(r.outputTokens || 0) + ' / ' + fmtNum(r.cacheTokens || 0) + ' → ' + fmtNum(r.totalTokens || 0));
      tr.appendChild(tdTok);

      table.appendChild(tr);
    });
  }

  function openAccountUsageModal(account) {
    if (!account) return;
    currentUsageAccount = account;
    var nameBadge = document.getElementById('accountUsageNameBadge');
    if (nameBadge) nameBadge.textContent = account.name;

    var u = account.usage || {};
    var totTok = accountTokens(u);
    var totReq = u.totalRequests || 0;

    var elTok = document.getElementById('accountUsageTotalTok');
    if (elTok) elTok.textContent = fmtNum(totTok);
    var elReq = document.getElementById('accountUsageTotalReq');
    if (elReq) elReq.textContent = fmtNum(totReq);

    var q = account.quota || {};
    var elSess = document.getElementById('accountUsageSessionPct');
    if (elSess) elSess.textContent = q.unified5h != null ? Math.round(q.unified5h * 100) + '%' : (q.requestsRemaining != null ? q.requestsRemaining + ' req' : '—');
    var elWk = document.getElementById('accountUsageWeeklyPct');
    if (elWk) elWk.textContent = q.unified7d != null ? Math.round(q.unified7d * 100) + '%' : (q.tokensRemaining != null ? fmtNum(q.tokensRemaining) + ' tok' : '—');
    var elLast = document.getElementById('accountUsageLastUsed');
    if (elLast) elLast.textContent = u.lastUsed ? fmtAgo(u.lastUsed) : '—';

    renderUsageClientsTable(document.getElementById('tblUsageClients'), u.byClient, totTok);
    renderUsageSessionsTable(document.getElementById('tblUsageSessions'), u.bySession);
    renderUsageRecentTable(document.getElementById('tblUsageRecent'), u.recent);

    switchUsageTab(
      'tabBtnUsageClients',
      'tabContentUsageClients',
      ['tabBtnUsageClients', 'tabBtnUsageSessions', 'tabBtnUsageRecent'],
      ['tabContentUsageClients', 'tabContentUsageSessions', 'tabContentUsageRecent']
    );

    openModal('modalAccountUsage');

    // Under ?compact=1 status polling, account.usage omits bySession and recent.
    // Lazily hydrate full per-account usage while verifying pollGeneration and active account.
    if (!u.bySession || !Array.isArray(u.recent)) {
      var gen = pollGeneration;
      var targetName = account.name;
      apiCall('/agent-lb/api/accounts/usage', 'GET')
        .then(function (res) {
          if (!res || !res.ok || !Array.isArray(res.accounts)) return;
          if (gen !== pollGeneration || !currentUsageAccount || currentUsageAccount.name !== targetName) return;
          var matched = res.accounts.find(function (item) { return item && item.name === targetName; });
          if (!matched || !matched.usage) return;
          var fullUsage = matched.usage;
          currentUsageAccount.usage = Object.assign({}, currentUsageAccount.usage || {}, fullUsage);
          var hydratedTok = accountTokens(fullUsage);
          var hydratedReq = fullUsage.totalRequests || 0;
          var tokNode = document.getElementById('accountUsageTotalTok');
          if (tokNode) tokNode.textContent = fmtNum(hydratedTok);
          var reqNode = document.getElementById('accountUsageTotalReq');
          if (reqNode) reqNode.textContent = fmtNum(hydratedReq);
          var lastNode = document.getElementById('accountUsageLastUsed');
          if (lastNode) lastNode.textContent = fullUsage.lastUsed ? fmtAgo(fullUsage.lastUsed) : '—';
          renderUsageClientsTable(document.getElementById('tblUsageClients'), fullUsage.byClient, hydratedTok);
          renderUsageSessionsTable(document.getElementById('tblUsageSessions'), fullUsage.bySession);
          renderUsageRecentTable(document.getElementById('tblUsageRecent'), fullUsage.recent);
        })
        .catch(function () {});
    }
  }

  function openFleetUsageModal() {
    if (!lastStatus || !Array.isArray(lastStatus.accounts)) return;
    var accounts = lastStatus.accounts;
    var totalTok = 0;
    var totalReq = 0;
    var clientMap = {};
    var modelMap = {};

    accounts.forEach(function (a) {
      var u = a.usage || {};
      totalTok += accountTokens(u);
      totalReq += u.totalRequests || 0;

      if (u.byClient) {
        Object.entries(u.byClient).forEach(function (e) {
          var cName = e[0];
          var st = e[1] || {};
          if (!clientMap[cName]) clientMap[cName] = { requests: 0, totalTokens: 0, accounts: {} };
          clientMap[cName].requests += st.requests || 0;
          clientMap[cName].totalTokens += st.totalTokens || 0;
          clientMap[cName].accounts[a.name] = (clientMap[cName].accounts[a.name] || 0) + (st.totalTokens || 0);
        });
      }

      if (u.byModel) {
        Object.entries(u.byModel).forEach(function (e) {
          var mName = e[0];
          var st = e[1] || {};
          if (!modelMap[mName]) modelMap[mName] = { requests: 0, totalTokens: 0 };
          modelMap[mName].requests += st.requests || 0;
          modelMap[mName].totalTokens += st.totalTokens || 0;
        });
      }
    });

    var elTok = document.getElementById('fleetUsageTotalTok');
    if (elTok) elTok.textContent = fmtNum(totalTok);
    var elReq = document.getElementById('fleetUsageTotalReq');
    if (elReq) elReq.textContent = fmtNum(totalReq);
    var elAcc = document.getElementById('fleetUsageTotalAccounts');
    if (elAcc) elAcc.textContent = accounts.length;
    var elCli = document.getElementById('fleetUsageTotalClients');
    if (elCli) elCli.textContent = Object.keys(clientMap).length;

    // Render Fleet Accounts Table
    var tblAcc = document.getElementById('tblFleetAccounts');
    if (tblAcc) {
      tblAcc.textContent = '';
      var thead = el('tr', 'usage-thead');
      (currentLang === 'pl' ? ['Konto', 'Dostawca', 'Stan limitu', 'Żądania', 'Tokeny razem', 'Główni klienci', 'Akcja'] : ['Account', 'Provider', 'Quota Status', 'Requests', 'Total Tokens', 'Top Clients', 'Action']).forEach(function (h, i) {
        thead.appendChild(el('th', i === 3 || i === 4 ? 'num' : '', h));
      });
      tblAcc.appendChild(thead);

      accounts.forEach(function (a) {
        var tr = el('tr');
        var tdName = el('td', 'mono fw-semibold', a.name);
        tr.appendChild(tdName);

        var tdProv = el('td');
        tdProv.appendChild(statusDot(a.provider === 'codex' ? 'codex' : 'claude'));
        tdProv.appendChild(document.createTextNode(' ' + (a.provider === 'codex' ? 'OpenAI' : 'Claude')));
        tr.appendChild(tdProv);

        var q = a.quota || {};
        var qStr = (q.unified5h != null ? 'Ses: ' + Math.round(q.unified5h * 100) + '%' : '') +
          (q.unified7d != null ? ' | Tyg: ' + Math.round(q.unified7d * 100) + '%' : '');
        tr.appendChild(el('td', '', qStr || '—'));

        var u = a.usage || {};
        tr.appendChild(el('td', 'num', fmtNum(u.totalRequests || 0)));
        var tdTok = el('td', 'num fw-semibold text-accent', fmtNum(accountTokens(u)));
        tr.appendChild(tdTok);

        var clientsList = Object.keys(u.byClient || {}).join(', ') || '—';
        var tdCli = el('td', 'mono', clientsList);
        tr.appendChild(tdCli);

        var tdAct = el('td');
        var btnInspect = el('button', 'btn btn-xs btn-outline');
        btnInspect.type = 'button';
        btnInspect.appendChild(svgIcon('search', 'ico-sm'));
        btnInspect.appendChild(document.createTextNode(currentLang === 'pl' ? 'Podgląd' : 'Inspect'));
        btnInspect.addEventListener('click', function () {
          closeModal('modalFleetUsage', { restoreFocus: false });
          openAccountUsageModal(a);
        });
        tdAct.appendChild(btnInspect);
        tr.appendChild(tdAct);

        tblAcc.appendChild(tr);
      });
    }

    // Render Fleet Clients Table
    var tblCli = document.getElementById('tblFleetClients');
    if (tblCli) {
      tblCli.textContent = '';
      var theadC = el('tr', 'usage-thead');
      (currentLang === 'pl' ? ['Klient (Stacja)', 'Żądania', 'Łącznie tokenów', 'Udział we flocie', 'Używane konta'] : ['Client (Station)', 'Requests', 'Total Tokens', 'Fleet Share', 'Used Accounts']).forEach(function (h, i) {
        theadC.appendChild(el('th', i === 1 || i === 2 ? 'num' : '', h));
      });
      tblCli.appendChild(theadC);

      var clientEntries = Object.entries(clientMap);
      if (!clientEntries.length) {
        var trE = el('tr');
        var tdE = el('td', 'usage-empty-cell', currentLang === 'pl' ? 'Brak aktywności klientów.' : 'No client activity recorded.');
        tdE.colSpan = 5;
        trE.appendChild(tdE);
        tblCli.appendChild(trE);
      } else {
        clientEntries.sort(function (a, b) { return b[1].totalTokens - a[1].totalTokens; });
        clientEntries.forEach(function (entry) {
          var cName = entry[0];
          var data = entry[1];
          var tr = el('tr');
          var tdName = el('td', 'mono fw-semibold', cName);
          tr.appendChild(tdName);

          tr.appendChild(el('td', 'num', fmtNum(data.requests)));
          var tdTok = el('td', 'num fw-semibold text-accent', fmtNum(data.totalTokens));
          tr.appendChild(tdTok);

          var pct = totalTok > 0 ? Math.min(100, Math.round((data.totalTokens / totalTok) * 100)) : 0;
          tr.appendChild(el('td', 'mono', pct + '%'));

          var accUsageDetails = Object.entries(data.accounts).map(function (acc) {
            return acc[0] + ' (' + fmtNum(acc[1]) + ')';
          }).join(', ');
          var tdAccs = el('td', 'mono', accUsageDetails || '—');
          tr.appendChild(tdAccs);

          tblCli.appendChild(tr);
        });
      }
    }

    // Render Fleet Models Table
    var tblMod = document.getElementById('tblFleetModels');
    if (tblMod) {
      tblMod.textContent = '';
      var theadM = el('tr', 'usage-thead');
      (currentLang === 'pl' ? ['Model', 'Żądania', 'Łącznie tokenów', 'Udział %'] : ['Model', 'Requests', 'Total Tokens', 'Share %']).forEach(function (h, i) {
        theadM.appendChild(el('th', i === 1 || i === 2 ? 'num' : '', h));
      });
      tblMod.appendChild(theadM);

      var modelEntries = Object.entries(modelMap);
      if (!modelEntries.length) {
        var trM = el('tr');
        var tdM = el('td', 'usage-empty-cell', currentLang === 'pl' ? 'Brak zarejestrowanych modeli.' : 'No recorded models.');
        tdM.colSpan = 4;
        trM.appendChild(tdM);
        tblMod.appendChild(trM);
      } else {
        modelEntries.sort(function (a, b) { return b[1].totalTokens - a[1].totalTokens; });
        modelEntries.forEach(function (entry) {
          var mName = entry[0];
          var data = entry[1];
          var tr = el('tr');
          var tdName = el('td', 'mono fw-semibold', mName);
          tr.appendChild(tdName);

          tr.appendChild(el('td', 'num', fmtNum(data.requests)));
          var tdTok = el('td', 'num fw-semibold text-accent', fmtNum(data.totalTokens));
          tr.appendChild(tdTok);

          var pct = totalTok > 0 ? Math.min(100, Math.round((data.totalTokens / totalTok) * 100)) : 0;
          tr.appendChild(el('td', 'mono', pct + '%'));

          tblMod.appendChild(tr);
        });
      }
    }

    switchUsageTab(
      'tabBtnFleetAccounts',
      'tabContentFleetAccounts',
      ['tabBtnFleetAccounts', 'tabBtnFleetClients', 'tabBtnFleetModels'],
      ['tabContentFleetAccounts', 'tabContentFleetClients', 'tabContentFleetModels']
    );

    openModal('modalFleetUsage');
  }

  // Hook up Account Usage modal buttons
  var btnCloseAccountUsage = document.getElementById('btnCloseAccountUsage');
  if (btnCloseAccountUsage) {
    btnCloseAccountUsage.addEventListener('click', function () {
      closeModal('modalAccountUsage');
    });
  }
  if (typeof registerModalDismissHandler === 'function') {
    registerModalDismissHandler('modalAccountUsage', function () {
      currentUsageAccount = null;
      closeModal('modalAccountUsage', { skipOnClose: true });
    });
  }

  var btnCloseFleetUsage = document.getElementById('btnCloseFleetUsage');
  if (btnCloseFleetUsage) {
    btnCloseFleetUsage.addEventListener('click', function () {
      closeModal('modalFleetUsage');
    });
  }

  var btnOpenFleetUsage = document.getElementById('btnOpenFleetUsage');
  if (btnOpenFleetUsage) {
    btnOpenFleetUsage.addEventListener('click', function () {
      openFleetUsageModal();
    });
  }

  // Tab switching inside modalAccountUsage
  ['tabBtnUsageClients', 'tabBtnUsageSessions', 'tabBtnUsageRecent'].forEach(function (bId) {
    var b = document.getElementById(bId);
    if (b) {
      b.addEventListener('click', function () {
        var contentMap = {
          tabBtnUsageClients: 'tabContentUsageClients',
          tabBtnUsageSessions: 'tabContentUsageSessions',
          tabBtnUsageRecent: 'tabContentUsageRecent'
        };
        switchUsageTab(
          bId,
          contentMap[bId],
          ['tabBtnUsageClients', 'tabBtnUsageSessions', 'tabBtnUsageRecent'],
          ['tabContentUsageClients', 'tabContentUsageSessions', 'tabContentUsageRecent']
        );
      });
    }
  });

  // Tab switching inside modalFleetUsage
  ['tabBtnFleetAccounts', 'tabBtnFleetClients', 'tabBtnFleetModels'].forEach(function (bId) {
    var b = document.getElementById(bId);
    if (b) {
      b.addEventListener('click', function () {
        var contentMap = {
          tabBtnFleetAccounts: 'tabContentFleetAccounts',
          tabBtnFleetClients: 'tabContentFleetClients',
          tabBtnFleetModels: 'tabContentFleetModels'
        };
        switchUsageTab(
          bId,
          contentMap[bId],
          ['tabBtnFleetAccounts', 'tabBtnFleetClients', 'tabBtnFleetModels'],
          ['tabContentFleetAccounts', 'tabContentFleetClients', 'tabContentFleetModels']
        );
      });
    }
  });

  // Reset usage button
  var btnResetAccUsage = document.getElementById('btnResetAccountUsage');
  if (btnResetAccUsage) {
    btnResetAccUsage.addEventListener('click', function () {
      if (!currentUsageAccount) return;
      if (!confirm(currentLang === 'pl' ? ('Czy na pewno chcesz zresetować statystyki zużycia dla konta "' + currentUsageAccount.name + '"?') : ('Are you sure you want to reset usage statistics for account "' + currentUsageAccount.name + '"?'))) return;
      apiCall('/api/accounts/usage/reset', 'POST', { account: currentUsageAccount.name })
        .then(function (res) {
          if (res && res.ok) {
            note('ok', currentLang === 'pl' ? ('Zresetowano liczniki zużycia dla konta ' + currentUsageAccount.name) : ('Reset usage counters for account ' + currentUsageAccount.name));
            closeModal('modalAccountUsage');
            poll();
          } else {
            note('bad', (currentLang === 'pl' ? 'Błąd resetowania liczników: ' : 'Error resetting counters: ') + (res && res.error ? res.error : (currentLang === 'pl' ? 'błąd serwera' : 'server error')));
          }
        })
        .catch(function (err) {
          note('bad', (currentLang === 'pl' ? 'Błąd połączenia: ' : 'Connection error: ') + err.message);
        });
    });
  }

  var btnWorkstationGuide = document.getElementById('btnShowWorkstationGuide');
  if (btnWorkstationGuide) {
    btnWorkstationGuide.addEventListener('click', function () {
      var sel = document.getElementById('selQuickStation');
      var list = (lastStatus && lastStatus.clientKeys) || [];
      var chosen = (sel && sel.value) ? sel.value : (list.length ? list[0].name : ((primaryAdminKey || primaryKeyMasked) ? '__primary__' : ''));
      var chosenKey = (chosen === '__primary__') ? primaryAdminKey : (cachedClientKeys[chosen] || '');
      openWorkstationSetup(chosen, chosenKey);
    });
  }

  var selQuick = document.getElementById('selQuickStation');
  if (selQuick) {
    selQuick.addEventListener('change', function () {
      var val = this.value;
      if (val === '__primary__' && primaryAdminKey) {
        setCurrentQuickKey(primaryAdminKey);
        updateQuickCmd();
      } else if (cachedClientKeys[val]) {
        setCurrentQuickKey(cachedClientKeys[val]);
        updateQuickCmd();
      } else {
        apiCall('/agent-lb/api/keys/reveal', 'POST', { name: val })
          .then(function (rev) {
            if (rev && rev.ok && rev.key) {
              if (val === '__primary__') primaryAdminKey = rev.key;
              else cachedClientKeys[val] = rev.key;
              saveCachedKeys();
              setCurrentQuickKey(rev.key);
              updateQuickCmd();
            }
          })
          .catch(function () {});
      }
      var selModal = document.getElementById('selModalStation');
      if (selModal && Array.from(selModal.options).some(function (o) { return o.value === val; })) {
        selModal.value = val;
      }
    });
  }

  // Tab switching in modalAddAccount
  function selectTab(tab) {
    var tabs = ['ApiKey', 'OAuth', 'Import', 'BrowserOAuth', 'DeviceCode'];
    tabs.forEach(function (t) {
      var btn = document.getElementById('tabBtn' + t);
      var content = document.getElementById('tabContent' + t);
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

  document.getElementById('tabBtnApiKey').addEventListener('click', function () { selectTab('ApiKey'); });
  document.getElementById('tabBtnOAuth').addEventListener('click', function () { selectTab('OAuth'); });
  document.getElementById('tabBtnImport').addEventListener('click', function () { selectTab('Import'); });
  document.getElementById('tabBtnBrowserOAuth').addEventListener('click', function () { selectTab('BrowserOAuth'); });
  document.getElementById('tabBtnDeviceCode').addEventListener('click', function () { selectTab('DeviceCode'); });

  // Add Account submissions
  document.getElementById('btnSubmitApiKey').addEventListener('click', function () { doAddApiKey(this); });
  document.getElementById('btnSubmitOAuth').addEventListener('click', function () { doAddOAuth(this); });
  document.getElementById('btnSubmitImportPath').addEventListener('click', function () { doAddImportPath(this); });
  document.getElementById('btnStartOAuth').addEventListener('click', function () { doStartOAuth(this); });
  document.getElementById('btnCompleteOAuth').addEventListener('click', function () { doCompleteOAuth(this); });
  document.getElementById('btnCancelOAuth').addEventListener('click', function () {
    document.getElementById('oauthStep1').style.display = 'block';
    document.getElementById('oauthStep2').style.display = 'none';
  });
  document.getElementById('btnStartDeviceCode').addEventListener('click', function () { doStartDeviceCode(this); });
  document.getElementById('btnCancelDeviceCode').addEventListener('click', function () {
    if (deviceCodePollTimer) { clearInterval(deviceCodePollTimer); deviceCodePollTimer = null; }
    document.getElementById('deviceCodeStep1').style.display = 'block';
    document.getElementById('deviceCodeStep2').style.display = 'none';
  });

  // Create Client Key submission
  document.getElementById('btnSubmitClientKey').addEventListener('click', function () { doAddClientKey(this); });

  // Setup tabs switching
  ['Bash', 'Powershell'].forEach(function (t) {
    var b = document.getElementById('tabSetup' + t);
    if (b) {
      b.addEventListener('click', function () {
        selectSetupTab(t);
      });
    }
  });

  // Setup commands copy actions
  var bindCopy = function (btnId, textId, labelKey) {
    var b = document.getElementById(btnId);
    if (b) {
      b.addEventListener('click', function () {
        var elNode = document.getElementById(textId);
        if (elNode) copyToClipboard(elNode.textContent, t(labelKey));
      });
    }
  };

  document.getElementById('btnCopyCreatedKey').addEventListener('click', function () {
    if (modalStationKey) copyToClipboard(modalStationKey, t('copyLabelStationKey'));
  });
  document.getElementById('btnToggleCreatedKey').addEventListener('click', function () {
    modalKeyVisible = !modalKeyVisible;
    document.getElementById('createdClientKey').textContent = modalKeyVisible && modalStationKey ? modalStationKey : '••••••••••••';
    this.textContent = modalKeyVisible ? t('btnHideStationKey') : t('btnShowStationKey');
  });
  document.getElementById('chkSetupAgylb').addEventListener('change', function () {
    setSetupAgylbUserChoice(this.checked);
    updateModalCommands(document.getElementById('selModalStation').value, modalStationKey);
  });
  document.getElementById('btnEnableSetupAgylb').addEventListener('click', function () {
    var name = document.getElementById('selModalStation').value;
    var station = setupStationPolicies.find(function (entry) { return entry.name === name; });
    if (!station || station.allowCredentialRelay || !stationCanUseAgylb({ ...station, allowCredentialRelay: true })) return;
    setStationRelayPermission(station, true, this);
  });
  bindCopy('btnCopySetupBashMain', 'cmdSetupBashMain', 'copyLabelInstallerLinux');
  bindCopy('btnCopySetupAgylb', 'cmdSetupAgylb', 'copyLabelAgylbUnix');
  bindCopy('btnCopySetupAgylbPs', 'cmdSetupAgylbPs', 'copyLabelAgylbPs');
  bindCopy('btnCopyAgentPrompt', 'cmdAgentPrompt', 'copyLabelAgentPrompt');
  bindCopy('btnCopyJcodeSetupBash', 'cmdJcodeSetupBash', 'copyLabelJcodeUnix');
  bindCopy('btnCopySetupPowershellMain', 'cmdSetupPowershellMain', 'copyLabelInstallerWin');
  bindCopy('btnCopySetupBash', 'cmdSetupBash', 'copyLabelClaudeBash');
  bindCopy('btnCopySetupCodexBash', 'cmdSetupCodexBash', 'copyLabelCodexBash');
  bindCopy('btnCopySetupAgentBash', 'cmdSetupAgentBash', 'copyLabelAgentBash');
  bindCopy('btnCopySetupPowershell', 'cmdSetupPowershell', 'copyLabelClaudePs');
  bindCopy('btnCopySetupCodexPowershell', 'cmdSetupCodexPowershell', 'copyLabelCodexPs');
  bindCopy('btnCopySetupAgentPowershell', 'cmdSetupAgentPowershell', 'copyLabelAgentPs');
  bindCopy('btnCopySetupHermesCmd', 'cmdSetupHermes', 'copyLabelHermes');
  bindCopy('btnCopySetupOpenCodeCmd', 'cmdSetupOpenCode', 'copyLabelOpenCode');
  bindCopy('btnCopySetupClawCmd', 'cmdSetupClaw', 'copyLabelClaw');
  bindCopy('btnCopySetupOrcaCmd', 'cmdSetupOrca', 'copyLabelOrca');
  bindCopy('btnCopySetupT3CodeCmd', 'cmdSetupT3Code', 'copyLabelT3Code');
  bindCopy('btnCopySetupT3CodePsCmd', 'cmdSetupT3CodePs', 'copyLabelT3CodePs');
  bindCopy('btnCopySetupAiderCmd', 'cmdSetupAider', 'copyLabelAider');
  bindCopy('btnCopySetupNode', 'cmdSetupNode', 'copyLabelClaudeNode');
  bindCopy('btnCopySetupCodexNode', 'cmdSetupCodexNode', 'copyLabelCodexNode');
  bindCopy('btnCopySetupGit', 'cmdSetupGit', 'copyLabelClaudeGit');
  bindCopy('btnCopySetupCodexGit', 'cmdSetupCodexGit', 'copyLabelCodexGit');

  var btnCopyShellEnv = document.getElementById('btnCopyShellEnv');
  if (btnCopyShellEnv) {
    btnCopyShellEnv.addEventListener('click', function () {
      var k = document.getElementById('createdClientKey').textContent;
      var hostUrl = window.location.origin;
      var shellText = [
        '# Claude Code CLI (OAuth / subscription):',
        'export ANTHROPIC_BASE_URL="' + hostUrl + '"',
        'unset ANTHROPIC_API_KEY',
        'export ANTHROPIC_CUSTOM_HEADERS="x-api-key: ' + k + '"',
        '',
        '# OpenAI Codex CLI:',
        'export CODEX_BASE_URL="' + hostUrl + '/backend-api/codex"',
        'export CODEX_LB_API_KEY="' + k + '"',
        '',
        '# OpenAI Compatible (OpenCode, Hermes Agent, Aider):',
        'export OPENAI_BASE_URL="' + hostUrl + '/v1"',
        'export OPENAI_API_KEY="' + k + '"',
        'export AGENT_LB_API_KEY="' + k + '"'
      ].join('\n');
      copyToClipboard(shellText, 'Shell env');
    });
  }

  var btnCopyVSCode = document.getElementById('btnCopyVSCode');
  if (btnCopyVSCode) {
    btnCopyVSCode.addEventListener('click', function () {
      var k = document.getElementById('createdClientKey').textContent;
      var hostUrl = window.location.origin;
      var snippet = JSON.stringify([
        { name: 'ANTHROPIC_BASE_URL', value: hostUrl },
        { name: 'ANTHROPIC_CUSTOM_HEADERS', value: 'x-api-key: ' + k }
      ], null, 2);
      copyToClipboard(snippet, 'VS Code JSON');
    });
  }

  // Pull setup repo button in Client Keys header
  var btnPullSetupRepo = document.getElementById('btnPullSetupRepo');
  if (btnPullSetupRepo) {
    btnPullSetupRepo.addEventListener('click', function () {
      doPullSetup(this);
    });
  }

  // Quick copy setup command listeners
  var btnQuickCopy = document.getElementById('btnQuickCopyCmd');
  if (btnQuickCopy) btnQuickCopy.addEventListener('click', copyQuickCmd);
  var quickCode = document.getElementById('quickCmdText');
  if (quickCode) quickCode.addEventListener('click', copyQuickCmd);
  ['Bash', 'PS'].forEach(function (t) {
    var b = document.getElementById('btnQuickTab' + t);
    if (b) {
      b.addEventListener('click', function () { setQuickTab(t.toLowerCase()); });
    }
  });
  ['All', 'Claude', 'Codex', 'Hermes', 'OpenCode', 'Claw', 'Orca', 'T3Code', 'Agy', 'Agent'].forEach(function (tool) {
    var b = document.getElementById('btnQuickTool' + tool);
    if (b) {
      b.addEventListener('click', function () { setQuickTool(tool.toLowerCase()); });
    }
  });
  var chkKey = document.getElementById('chkIncludeKeyInCmd');
  if (chkKey) {
    chkKey.addEventListener('change', function () {
      updateQuickCmd();
    });
  }

  // Re-login modal listeners
  var btnCloseRelogin = document.getElementById('btnCloseReloginModal');
  if (btnCloseRelogin) {
    btnCloseRelogin.addEventListener('click', function () { closeModal('modalRelogin'); });
  }
  ['Browser', 'Json', 'Import'].forEach(function (t) {
    var b = document.getElementById('tabBtnRelogin' + t);
    if (b) {
      b.addEventListener('click', function () { selectReloginTab(t); });
    }
  });
  var btnStartRelogin = document.getElementById('btnStartReloginOAuth');
  if (btnStartRelogin) {
    btnStartRelogin.addEventListener('click', function () { doStartReloginOAuth(this); });
  }
  var btnCompleteRelogin = document.getElementById('btnCompleteReloginOAuth');
  if (btnCompleteRelogin) {
    btnCompleteRelogin.addEventListener('click', function () { doCompleteReloginOAuth(this); });
  }
  var btnRestartRelogin = document.getElementById('btnRestartReloginOAuth');
  if (btnRestartRelogin) {
    btnRestartRelogin.addEventListener('click', function () {
      var s1 = document.getElementById('reloginOAuthStep1');
      var s2 = document.getElementById('reloginOAuthStep2');
      if (s1 && s2) { s1.style.display = 'block'; s2.style.display = 'none'; }
    });
  }
  var btnSubmitReloginJson = document.getElementById('btnSubmitReloginJson');
  if (btnSubmitReloginJson) {
    btnSubmitReloginJson.addEventListener('click', function () { doSubmitReloginJson(this); });
  }
  var btnSubmitReloginImport = document.getElementById('btnSubmitReloginImport');
  if (btnSubmitReloginImport) {
    btnSubmitReloginImport.addEventListener('click', function () { doSubmitReloginImport(this); });
  }

  // Fleet Policy Bar Listeners
  var selDist = document.getElementById('selDistributeSessions');
  if (selDist) selDist.addEventListener('change', updateFleetRouting);
  var chkExp = document.getElementById('chkExpiryRouting');
  if (chkExp) chkExp.addEventListener('change', updateFleetRouting);
  var chkFb = document.getElementById('chkCrossProviderFallback');
  if (chkFb) chkFb.addEventListener('change', updateFleetRouting);
  var chkHealth = document.getElementById('chkAutoHealthCheck');
  if (chkHealth) {
    chkHealth.addEventListener('change', function () {
      apiCall('/agent-lb/api/health-check/config', 'POST', { enabled: chkHealth.checked })
        .then(function () {
          note('ok', 'Zaktualizowano tryb auto-diagnostyki');
          poll();
        })
        .catch(function (e) {
          note('error', (currentLang === 'pl' ? 'Błąd konfiguracji auto-diagnostyki: ' : 'Auto-diagnostics config error: ') + e.message);
        });
    });
  }
  var btnDrain = document.getElementById('btnDrainToggle');
  if (btnDrain) btnDrain.addEventListener('click', toggleDrain);
  var btnRestart = document.getElementById('btnRestartServer');
  if (btnRestart) btnRestart.addEventListener('click', restartServer);
  var btnSetDefaults = document.getElementById('btnSetDefaults');
  if (btnSetDefaults) btnSetDefaults.addEventListener('click', resetFleetRoutingDefaults);
  var btnExportBackup = document.getElementById('btnExportBackup');
  if (btnExportBackup) {
    btnExportBackup.addEventListener('click', function () {
      doExportRedactedBackup(btnExportBackup);
    });
  }

  // --- Test Chat (Playground) ---
  var testModels = [];
  var testModelsPending = false;
  var testModelsUpdatedAt = 0;
  var testModelsGeneration = -1;
  function loadTestModels(force) {
    if (testModelsGeneration !== pollGeneration) {
      testModels = [];
      testModelsUpdatedAt = 0;
      testModelsGeneration = pollGeneration;
    }
    if (testModelsPending || (!force && Date.now() - testModelsUpdatedAt < 30000)) return;
    testModelsPending = true;
    var generation = pollGeneration;
    var controller = new AbortController();
    var timeout = setTimeout(function () { controller.abort(); }, 10000);
    return apiCall('/v1/models', 'GET', null, controller.signal).then(function (data) {
      if (generation !== pollGeneration) return;
      testModels = data && Array.isArray(data.data) ? data.data : [];
      testModelsUpdatedAt = Date.now();
    }).catch(function () {
      if (generation === pollGeneration) testModels = [];
    }).finally(function () {
      clearTimeout(timeout);
      testModelsPending = false;
      if (generation === pollGeneration) updateTestModelsAndAccounts();
    });
  }
  setInterval(function () {
    var modal = document.getElementById('modalTestChat');
    if (modal && modal.style.display !== 'none') loadTestModels(false);
  }, 30000);

  function updateTestModelsAndAccounts() {
    var provEl = document.getElementById('selTestProvider');
    var selModel = document.getElementById('selTestModel');
    var selAccount = document.getElementById('selTestAccount');
    if (!provEl || !selModel || !selAccount) return;

    var agyVisible = !(typeof agyData !== 'undefined' && agyData && agyData.visible === false);
    var optAgy = document.getElementById('optTestProviderAgy');
    if (optAgy) {
      optAgy.hidden = !agyVisible;
      optAgy.disabled = !agyVisible;
    }
    if (!agyVisible && provEl.value === 'agy') {
      provEl.value = 'anthropic';
    }

    var museData = (typeof museFleetModule !== 'undefined' && museFleetModule && typeof museFleetModule.getLastMuseData === 'function')
      ? museFleetModule.getLastMuseData()
      : null;
    var museVisible = Boolean(museData && (museData.enabled || (Array.isArray(museData.accounts) && museData.accounts.length > 0)))
      || testModels.some(function (m) { return m.provider === 'muse'; });
    var optMuse = document.getElementById('optTestProviderMuse');
    if (optMuse) {
      optMuse.hidden = !museVisible;
      optMuse.disabled = !museVisible;
    }
    if (!museVisible && provEl.value === 'muse') {
      provEl.value = 'anthropic';
    }

    var prov = provEl.value;
    var prevModel = selModel.value;
    var prevAccount = selAccount.value;

    var colEffort = document.getElementById('colTestEffort');
    if (colEffort) {
      colEffort.style.display = prov === 'codex' ? 'block' : 'none';
    }

    selModel.textContent = '';
    selAccount.textContent = '';
    var autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = typeof t === 'function'
      ? t('optTestAccountAuto')
      : (currentLang === 'pl' ? 'Auto (Polityka Agent-LB)' : 'Auto (Agent-LB Policy)');
    selAccount.appendChild(autoOpt);

    var agyAccounts = (typeof agyData !== 'undefined' && agyData && Array.isArray(agyData.accounts)) ? agyData.accounts : [];
    var selectedAgyAcct = (prov === 'agy' && prevAccount)
      ? agyAccounts.find(function (a) { return a.id === prevAccount; }) || null
      : null;

    var models = testModels.filter(function (m) { return m.provider === prov && m.visibility !== 'hide' && m.visibility !== 'hidden'; });
    if (prov === 'grok' && !models.length) {
      models = [{ id: 'grok-4-1-fast-non-reasoning', name: 'grok-4-1-fast-non-reasoning', provider: 'grok' }];
    }
    if (prov === 'muse' && !models.length) {
      models = [{ id: 'muse-spark', name: 'Meta Muse Spark', provider: 'muse' }];
    }
    if (prov === 'agy') {
      var modelNames = {};
      models.forEach(function (m) { modelNames[m.id] = m.name || m.id; });
      if (selectedAgyAcct && selectedAgyAcct.modelCatalog && Array.isArray(selectedAgyAcct.modelCatalog.models) && selectedAgyAcct.modelCatalog.models.length) {
        models = selectedAgyAcct.modelCatalog.models.map(function (id) {
          return { id: id, name: modelNames[id] || id, provider: 'agy' };
        });
      } else if (!models.length && typeof agyData !== 'undefined' && agyData && Array.isArray(agyData.models) && agyData.models.length) {
        models = agyData.models.map(function (id) {
          return { id: id, name: id, provider: 'agy' };
        });
      }
    }
    selModel.disabled = models.length === 0;
    if (!models.length) {
      var empty = document.createElement('option');
      empty.value = '';
      empty.textContent = currentLang === 'pl' ? 'Lista modeli niedostępna' : 'Model list unavailable';
      selModel.appendChild(empty);
    }
    models.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.name;
      selModel.appendChild(opt);
    });
    if (prevModel) {
      selModel.value = prevModel;
      if (!selModel.value && selModel.options.length > 0) selModel.selectedIndex = 0;
    }

    if (prov === 'agy') {
      var nowAgy = Date.now();
      agyAccounts.forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a.id;
        var tags = [];
        if (a.pinned) tags.push(currentLang === 'pl' ? 'przypięte' : 'pinned');
        if (a.enabled === false) tags.push(currentLang === 'pl' ? 'wyłączone' : 'disabled');
        else if (a.quotaUntil && a.quotaUntil > nowAgy) tags.push(currentLang === 'pl' ? 'Limit' : 'Quota');
        else if (a.diagnostics && ['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation'].indexOf(a.diagnostics.routingStatus || a.diagnostics.status) >= 0) {
          tags.push(currentLang === 'pl' ? 'Błąd' : 'Error');
        }
        var label = a.name || a.email || a.id;
        opt.textContent = tags.length ? (label + ' [' + tags.join(', ') + ']') : label;
        selAccount.appendChild(opt);
      });
    } else if (prov === 'muse') {
      var museAccounts = (museData && Array.isArray(museData.accounts)) ? museData.accounts : [];
      museAccounts.forEach(function (a) {
        var opt = document.createElement('option');
        opt.value = a.name;
        var tags = [];
        if (a.hasMuseCodeAuth) tags.push('API OAuth');
        if (a.enabled === false || a.state === 'disabled') tags.push(currentLang === 'pl' ? 'wyłączone' : 'disabled');
        else if (a.state === 'token_limited') tags.push(currentLang === 'pl' ? 'Limit' : 'Limit');
        else if (a.state === 'awaiting_approval' || a.awaitingApproval) tags.push(currentLang === 'pl' ? 'Zatwierdzenie' : 'Approval');
        else if (a.state === 'login_required' || (!a.hasSession && !a.hasMuseCodeAuth)) tags.push(currentLang === 'pl' ? 'Logowanie' : 'Login');
        else if (a.usage && typeof a.usage.weeklyUsedPct === 'number') tags.push(a.usage.weeklyUsedPct + '%');
        if (a.email) tags.push(a.email);
        opt.textContent = tags.length ? (a.name + ' [' + tags.join(' · ') + ']') : a.name;
        selAccount.appendChild(opt);
      });
    } else {
      var accounts = (lastStatus && lastStatus.accounts) || [];
      accounts.forEach(function (a) {
        var aProv = a.provider || 'anthropic';
        if (aProv === prov) {
          var opt = document.createElement('option');
          opt.value = a.name;
          var note = '';
          if (a.disabled) {
            note = currentLang === 'pl' ? ' [wyłączone]' : ' [disabled]';
          } else if (a.unavailable === 'identity-verification') {
            note = currentLang === 'pl' ? ' [Weryfikacja SMS]' : ' [SMS Verification]';
          } else if (a.unavailable === 'entitlement') {
            note = currentLang === 'pl' ? ' [Blokada 403]' : ' [Blocked 403]';
          } else if (a.unavailable === 'circuit-breaker') {
            note = ' [Circuit Breaker]';
          } else if (a.unavailable === 'error' || a.status === 'error') {
            note = currentLang === 'pl' ? ' [Błąd]' : ' [Error]';
          } else if (a.unavailable === 'quota' || a.unavailable === 'upstream-rejected') {
            note = ' [Quota 100%]';
          } else if (a.unavailable === 'throttled') {
            note = ' [Rate Limit]';
          } else if (a.unavailable) {
            note = ' [' + a.unavailable + ']';
          }
          opt.textContent = a.name + note;
          selAccount.appendChild(opt);
        }
      });
    }
    if (prevAccount) {
      selAccount.value = prevAccount;
      if (selAccount.value !== prevAccount) selAccount.value = '';
    }
  }

  var testChatLog = [];

  function copyTextToClipboard(text, cb) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        if (cb) cb(true);
      }).catch(function () {
        fallbackCopyTestChat(text, cb);
      });
    } else {
      fallbackCopyTestChat(text, cb);
    }
  }

  function fallbackCopyTestChat(text, cb) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (cb) cb(ok);
    } catch (_e) {
      if (cb) cb(false);
    }
  }

  function copyFullTestChat(btn) {
    if (!testChatLog || testChatLog.length === 0) {
      var statusEl = document.getElementById('testChatStatus');
      if (statusEl) {
        statusEl.textContent = currentLang === 'pl' ? 'Brak wiadomości do skopiowania.' : 'No messages to copy.';
        setTimeout(function () { statusEl.textContent = ''; }, 2000);
      }
      return;
    }

    var lines = [];
    testChatLog.forEach(function (m) {
      var timeStr = m.time ? ('[' + m.time.toLocaleTimeString() + '] ') : '';
      if (m.role === 'user') {
        lines.push(timeStr + (currentLang === 'pl' ? 'Użytkownik:\n' : 'User:\n') + m.text);
      } else {
        var details = [];
        if (m.meta) {
          if (m.meta.account) details.push('Konto: ' + m.meta.account);
          if (m.meta.model) details.push('Model: ' + m.meta.model);
          if (m.meta.durationMs != null) details.push('Czas: ' + m.meta.durationMs + ' ms');
          if (m.meta.error) details.push(currentLang === 'pl' ? 'Status: Błąd upstreamu' : 'Status: Upstream error');
        }
        var detStr = details.length > 0 ? (' (' + details.join(', ') + ')') : '';
        lines.push(timeStr + 'Asystent' + detStr + ':\n' + m.text);
      }
      lines.push('');
    });

    var fullText = lines.join('\n').trim();
    copyTextToClipboard(fullText, function (ok) {
      if (btn) {
        var origLblEl = btn.querySelector ? (btn.querySelector('.btn-label') || btn.querySelector('[data-i18n]')) : null;
        var origLabel = origLblEl ? origLblEl.textContent : btn.textContent;
        setBtnIconLabel(btn, ok ? 'check' : 'alert', ok ? (currentLang === 'pl' ? 'Skopiowano!' : 'Copied!') : (currentLang === 'pl' ? 'Błąd' : 'Error'));
        setTimeout(function () { setBtnIconLabel(btn, 'copy', origLabel); }, 2000);
      }
      var statusEl = document.getElementById('testChatStatus');
      if (statusEl) {
        statusEl.textContent = ok ? (currentLang === 'pl' ? 'Skopiowano historię do schowka' : 'Copied history to clipboard') : (currentLang === 'pl' ? 'Błąd dostępu do schowka' : 'Clipboard access error');
        setTimeout(function () { statusEl.textContent = ''; }, 2500);
      }
    });
  }

  function addTestChatBubble(role, text, meta) {
    testChatLog.push({ role: role, text: text, meta: meta, time: new Date() });
    var history = document.getElementById('testChatHistory');
    var placeholder = document.getElementById('testChatPlaceholder');
    if (placeholder) placeholder.style.display = 'none';

    var wrap = el('div', 'chat-msg-wrap ' + (role === 'user' ? 'chat-msg-user' : 'chat-msg-assistant'));
    var bubbleVariant = role === 'user'
      ? 'chat-bubble-user'
      : ((meta && meta.error) ? 'chat-bubble-error' : 'chat-bubble-assistant');
    var bubble = el('div', 'chat-bubble ' + bubbleVariant, text);
    wrap.appendChild(bubble);

    function chatMetaBadge(iconName, label) {
      var b = el('span', 'badge');
      b.appendChild(svgIcon(iconName, 'ico-sm'));
      b.appendChild(document.createTextNode(label));
      return b;
    }

    if (meta) {
      var metaRow = el('div', 'chat-meta-row');

      if (meta.account) {
        metaRow.appendChild(chatMetaBadge(meta.isFallback ? 'refresh' : 'user', (meta.isFallback ? 'Fallback: ' : 'Konto: ') + meta.account));
      }
      if (meta.model) {
        metaRow.appendChild(chatMetaBadge('bot', meta.model));
      }
      if (meta.effort) {
        metaRow.appendChild(chatMetaBadge('cpu', 'Effort: ' + meta.effort));
      }
      if (meta.durationMs != null) {
        metaRow.appendChild(chatMetaBadge('clock', meta.durationMs + ' ms'));
      }
      if (meta.usage) {
        var inTok = meta.usage.input_tokens || meta.usage.prompt_tokens || 0;
        var outTok = meta.usage.output_tokens || meta.usage.completion_tokens || 0;
        metaRow.appendChild(chatMetaBadge('zap', 'In: ' + inTok + ' | Out: ' + outTok));
      }

      var copySingleBtn = el('button', 'btn btn-xs btn-reset-mini ml-auto');
      copySingleBtn.type = 'button';
      copySingleBtn.appendChild(svgIcon('copy', 'ico-sm'));
      copySingleBtn.appendChild(el('span', 'btn-label', currentLang === 'pl' ? 'Kopiuj' : 'Copy'));
      copySingleBtn.title = currentLang === 'pl' ? 'Skopiuj tę odpowiedź do schowka' : 'Copy this response to clipboard';
      copySingleBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        copyTextToClipboard(text, function (ok) {
          setBtnIconLabel(copySingleBtn, ok ? 'check' : 'alert', ok ? (currentLang === 'pl' ? 'Skopiowano' : 'Copied') : (currentLang === 'pl' ? 'Błąd' : 'Error'));
          setTimeout(function () { setBtnIconLabel(copySingleBtn, 'copy', currentLang === 'pl' ? 'Kopiuj' : 'Copy'); }, 1500);
        });
      });
      metaRow.appendChild(copySingleBtn);
      wrap.appendChild(metaRow);
    } else if (role === 'user') {
      var userMetaRow = el('div', 'chat-meta-row');

      var copyUserBtn = el('button', 'btn btn-xs btn-reset-mini');
      copyUserBtn.type = 'button';
      copyUserBtn.appendChild(svgIcon('copy', 'ico-sm'));
      copyUserBtn.appendChild(el('span', 'btn-label', currentLang === 'pl' ? 'Kopiuj' : 'Copy'));
      copyUserBtn.title = currentLang === 'pl' ? 'Skopiuj treść zapytania' : 'Copy query text';
      copyUserBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        copyTextToClipboard(text, function (ok) {
          setBtnIconLabel(copyUserBtn, ok ? 'check' : 'alert', ok ? (currentLang === 'pl' ? 'Skopiowano' : 'Copied') : (currentLang === 'pl' ? 'Błąd' : 'Error'));
          setTimeout(function () { setBtnIconLabel(copyUserBtn, 'copy', currentLang === 'pl' ? 'Kopiuj' : 'Copy'); }, 1500);
        });
      });
      userMetaRow.appendChild(copyUserBtn);
      wrap.appendChild(userMetaRow);
    }

    history.appendChild(wrap);
    history.scrollTop = history.scrollHeight;
  }

  function sendTestChatMessage() {
    var ta = document.getElementById('testChatMessage');
    var msg = (ta.value || '').trim();
    if (!msg) return;

    var prov = document.getElementById('selTestProvider').value;
    var model = document.getElementById('selTestModel').value;
    if (!model) return;
    var account = document.getElementById('selTestAccount').value;
    var effortEl = document.getElementById('selTestEffort');
    var effort = (prov === 'codex' && effortEl && effortEl.value) ? effortEl.value : undefined;
    var btnSend = document.getElementById('btnTestChatSend');
    var statusEl = document.getElementById('testChatStatus');

    addTestChatBubble('user', msg);
    ta.value = '';
    ta.disabled = true;
    btnSend.disabled = true;
    var provLabel = prov === 'codex'
      ? 'Codex'
      : (prov === 'agy' ? 'AGY / Gemini' : (prov === 'grok' ? 'Grok' : (prov === 'muse' ? 'Muse.ai' : 'Claude')));
    statusEl.textContent = (currentLang === 'pl' ? 'Łączenie z upstreamem (' : 'Connecting to upstream (') + provLabel + ')...';

    apiCall('/api/test/chat', 'POST', {
      provider: prov,
      model: model,
      effort: effort,
      message: msg,
      account: account || undefined,
    }).then(function (res) {
      ta.disabled = false;
      btnSend.disabled = false;
      statusEl.textContent = '';
      ta.focus();

      if (!res) {
        addTestChatBubble('assistant', currentLang === 'pl' ? 'Brak odpowiedzi z serwera lub błąd autoryzacji.' : 'No response from server or authorization error.', { error: true });
        return;
      }

      if (res.ok) {
        addTestChatBubble('assistant', res.reply || (currentLang === 'pl' ? '(Pusta odpowiedź)' : '(Empty response)'), {
          account: res.account,
          model: res.model,
          effort: res.effort || effort,
          isFallback: res.isFallback,
          durationMs: res.durationMs,
          usage: res.usage,
        });
      } else {
        var errText = res.error || ((currentLang === 'pl' ? 'Błąd HTTP ' : 'HTTP Error ') + (res.status || '500'));
        addTestChatBubble('assistant', (currentLang === 'pl' ? 'Błąd upstreamu: ' : 'Upstream error: ') + errText, {
          error: true,
          account: res.account,
          model: res.model,
          durationMs: res.durationMs,
        });
      }
    }).catch(function (err) {
      ta.disabled = false;
      btnSend.disabled = false;
      statusEl.textContent = '';
      ta.focus();
      addTestChatBubble('assistant', (currentLang === 'pl' ? 'Błąd sieciowy klienta: ' : 'Client network error: ') + err.message, { error: true });
    });
  }

  var btnOpenTestChat = document.getElementById('btnOpenTestChat');
  if (btnOpenTestChat) {
    btnOpenTestChat.addEventListener('click', function () {
      loadTestModels(true);
      updateTestModelsAndAccounts();
      openModal('modalTestChat', { initialFocus: '#testChatMessage' });
    });
  }

  var btnCloseTestChat = document.getElementById('btnCloseTestChat');
  if (btnCloseTestChat) {
    btnCloseTestChat.addEventListener('click', function () {
      closeModal('modalTestChat');
    });
  }

  var selTestProv = document.getElementById('selTestProvider');
  if (selTestProv) {
    selTestProv.addEventListener('change', updateTestModelsAndAccounts);
  }
  var selTestAcct = document.getElementById('selTestAccount');
  if (selTestAcct) {
    selTestAcct.addEventListener('change', function () {
      var p = document.getElementById('selTestProvider');
      if (p && p.value === 'agy') updateTestModelsAndAccounts();
    });
  }

  var btnTestSend = document.getElementById('btnTestChatSend');
  if (btnTestSend) {
    btnTestSend.addEventListener('click', sendTestChatMessage);
  }

  var testChatTa = document.getElementById('testChatMessage');
  if (testChatTa) {
    testChatTa.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendTestChatMessage();
      }
    });
  }

  var btnTestClear = document.getElementById('btnTestChatClear');
  if (btnTestClear) {
    btnTestClear.addEventListener('click', function () {
      testChatLog = [];
      var history = document.getElementById('testChatHistory');
      if (history) {
        history.textContent = '';
        var ph = el('div', 'chat-placeholder');
        ph.id = 'testChatPlaceholder';
        var phIcon = el('div', 'chat-placeholder-icon');
        phIcon.appendChild(svgIcon('message', 'ico-lg'));
        ph.appendChild(phIcon);
        var phText = el('div');
        phText.id = 'testChatPlaceholderText';
        phText.setAttribute('data-i18n-html', 'testChatPlaceholder');
        String(t('testChatPlaceholder') || '').split(/<br\s*\/?>/i).forEach(function (part, idx) {
          if (idx > 0) phText.appendChild(document.createElement('br'));
          phText.appendChild(document.createTextNode(part));
        });
        ph.appendChild(phText);
        history.appendChild(ph);
      }
      var statusEl = document.getElementById('testChatStatus');
      if (statusEl) statusEl.textContent = '';
    });
  }

  var btnTestCopy = document.getElementById('btnTestChatCopy');
  if (btnTestCopy) {
    btnTestCopy.addEventListener('click', function () {
      copyFullTestChat(btnTestCopy);
    });
  }

  var btnTestHeaderCopy = document.getElementById('btnTestChatHeaderCopy');
  if (btnTestHeaderCopy) {
    btnTestHeaderCopy.addEventListener('click', function () {
      copyFullTestChat(btnTestHeaderCopy);
    });
  }

  document.querySelectorAll('.quick-prompt-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var prompt = this.getAttribute('data-prompt');
      var ta = document.getElementById('testChatMessage');
      if (ta && prompt) {
        ta.value = prompt;
        ta.focus();
      }
    });
  });

  // Language & theme switchers
  ['btnThemeToggle', 'btnLoginThemeToggle'].forEach(function (id) {
    var b = document.getElementById(id);
    if (b) {
      b.addEventListener('click', function () {
        setTheme(currentTheme === 'dark' ? 'light' : 'dark');
      });
    }
  });

  ['btnLangToggle', 'btnLoginLangToggle'].forEach(function (id) {
    var b = document.getElementById(id);
    if (b) {
      b.addEventListener('click', function () {
        setLang(currentLang === 'pl' ? 'en' : 'pl');
      });
    }
  });

  // Fleet policy panel collapse toggle (collapsed by default)
  var POLICY_COLLAPSED_KEY = 'agentlb-policy-collapsed';
  var policyPanelEl = document.getElementById('fleetPolicyPanel');
  var btnTogglePolicyPanel = document.getElementById('btnTogglePolicyPanel');
  function applyPolicyPanelCollapsed(collapsed) {
    if (!policyPanelEl) return;
    if (policyPanelEl.classList && typeof policyPanelEl.classList.toggle === 'function') {
      policyPanelEl.classList.toggle('policy-collapsed', collapsed);
    }
    if (btnTogglePolicyPanel) {
      if (typeof btnTogglePolicyPanel.setAttribute === 'function') {
        btnTogglePolicyPanel.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        btnTogglePolicyPanel.setAttribute('aria-label', t(collapsed ? 'btnPolicyToggleAriaExpand' : 'btnPolicyToggleAriaCollapse'));
      }
      var lbl = typeof btnTogglePolicyPanel.querySelector === 'function' ? btnTogglePolicyPanel.querySelector('.btn-label') : null;
      if (lbl) lbl.textContent = t(collapsed ? 'btnPolicyExpand' : 'btnPolicyCollapse');
    }
  }
  if (policyPanelEl) {
    var storedPolicyCollapsed = null;
    try { storedPolicyCollapsed = localStorage.getItem(POLICY_COLLAPSED_KEY); } catch (_e) {}
    applyPolicyPanelCollapsed(storedPolicyCollapsed !== 'false');
    if (btnTogglePolicyPanel) {
      btnTogglePolicyPanel.addEventListener('click', function () {
        var isCurrentlyCollapsed = policyPanelEl.classList && policyPanelEl.classList.contains('policy-collapsed');
        var nextCollapsed = !isCurrentlyCollapsed;
        applyPolicyPanelCollapsed(nextCollapsed);
        try { localStorage.setItem(POLICY_COLLAPSED_KEY, nextCollapsed ? 'true' : 'false'); } catch (_e) {}
      });
    }
  }

  // Fleet policy help / explanations toggle
  var btnTogglePolicyHelp = document.getElementById('btnTogglePolicyHelp');
  if (btnTogglePolicyHelp) {
    var panel = document.getElementById('fleetPolicyPanel');
    var isCompact = false;
    try { isCompact = localStorage.getItem('agentlb-policy-compact') === 'true'; } catch (_e) {}
    if (isCompact && panel) {
      panel.classList.add('policy-compact');
      setBtnIconLabel(btnTogglePolicyHelp, 'info', t('btnPolicyHelp'));
    } else {
      setBtnIconLabel(btnTogglePolicyHelp, 'info', t('btnPolicyHelpCompact'));
    }
    btnTogglePolicyHelp.addEventListener('click', function () {
      if (!panel) return;
      var nowCompact = panel.classList.toggle('policy-compact');
      try { localStorage.setItem('agentlb-policy-compact', nowCompact ? 'true' : 'false'); } catch (_e) {}
      setBtnIconLabel(btnTogglePolicyHelp, 'info', nowCompact ? t('btnPolicyHelp') : t('btnPolicyHelpCompact'));
    });
  }

  // Initial theme and i18n DOM update
  setTheme(currentTheme);
  updateI18nDOM();
