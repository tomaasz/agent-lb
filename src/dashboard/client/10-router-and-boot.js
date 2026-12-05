/* global accountTokens:readonly, activeRenameAccount:readonly, agyData:readonly, agyRenaming:readonly, cachedClientKeys:readonly, checkAuthAndStart:readonly, closeModal:readonly, currentLang:readonly, dashboardRole:readonly, draggedCard:readonly, emitDashboardHook:readonly, fmtAgo:readonly, fmtNum:readonly, installAccountDetails:readonly, lastStatus:readonly, openAccountUsageModal:readonly, openInspectorFiltered:readonly, openWorkstationSetup:readonly, primaryAdminKey:readonly, registerDashboardHook:readonly, scopedWeeklyRows:readonly, setModalKeyVisible:readonly, t:readonly */
/* exported switchMainTab, routeModalOpened, routeModalClosed, routeRetryPending, bindAccountDetailsCard, accountDetails */
  // Main navigation tabs.
  var LEGACY_MAIN_TABS = ['Accounts', 'Workstations', 'Setup'];
  var PHASE9_MAIN_TABS = ['Inspector', 'Analytics', 'Routing', 'Alerts'];
  var ALL_MAIN_TABS = LEGACY_MAIN_TABS.concat(PHASE9_MAIN_TABS);
  var TAB_TO_ROUTE = {
    tabAccounts: 'accounts',
    tabWorkstations: 'workstations',
    tabSetup: 'setup',
    tabInspector: 'inspector',
    tabAnalytics: 'analytics',
    tabRouting: 'routing',
    tabAlerts: 'alerts',
  };
  var activeMainTab = 'tabAccounts';

  function prefersReducedMotion() {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function switchMainTab(tabId) {
    if (!Object.prototype.hasOwnProperty.call(TAB_TO_ROUTE, tabId)) {
      tabId = 'tabAccounts';
    }
    if (typeof dashboardRole !== 'undefined') {
      if (dashboardRole === 'viewer') {
        tabId = 'tabAccounts';
      } else if (
        dashboardRole === 'operator' &&
        (tabId === 'tabWorkstations' || tabId === 'tabSetup' || tabId === 'tabRouting')
      ) {
        tabId = 'tabAccounts';
      }
    }
    var prevTab = activeMainTab;
    activeMainTab = tabId;

    LEGACY_MAIN_TABS.forEach(function (name) {
      var active = tabId === 'tab' + name;
      var pane = document.getElementById('tab' + name);
      if (pane) pane.style.display = active ? 'block' : 'none';
    });
    PHASE9_MAIN_TABS.forEach(function (name) {
      var active = tabId === 'tab' + name;
      var pane = document.getElementById('tab' + name);
      if (pane) pane.classList.toggle('is-hidden', !active);
    });
    ALL_MAIN_TABS.forEach(function (name) {
      var active = tabId === 'tab' + name;
      var btn = document.getElementById('tabBtn' + name);
      if (btn) {
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
        btn.setAttribute('tabindex', active ? '0' : '-1');
        if (active && typeof btn.scrollIntoView === 'function') {
          btn.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest', inline: 'nearest' });
        }
      }
    });

    if (tabId !== 'tabSetup') {
      setModalKeyVisible(false);
      var keyEl = document.getElementById('createdClientKey');
      if (keyEl) keyEl.textContent = '••••••••••••';
      var toggleBtn = document.getElementById('btnToggleCreatedKey');
      if (toggleBtn) toggleBtn.textContent = t('btnShowStationKey');
    }
    try { localStorage.setItem('agentlb-active-tab', tabId); } catch (_e) {}
    routeTo(TAB_TO_ROUTE[tabId] || 'accounts');
    if (typeof emitDashboardHook === 'function') {
      emitDashboardHook('tabChange', { prevTab: prevTab, nextTab: tabId });
    }
    if (typeof window.onDashboardTabChange === 'function') {
      window.onDashboardTabChange(tabId, prevTab);
    }
  }

  ['Accounts', 'Workstations', 'Inspector', 'Analytics', 'Routing', 'Alerts'].forEach(function (name) {
    var btn = document.getElementById('tabBtn' + name);
    if (btn) {
      btn.addEventListener('click', function () {
        switchMainTab('tab' + name);
      });
    }
  });

  var btnTabSetup = document.getElementById('tabBtnSetup');
  if (btnTabSetup) {
    btnTabSetup.addEventListener('click', function () {
      var sel = document.getElementById('selModalStation');
      var name = sel ? sel.value : '';
      openWorkstationSetup(name, name === '__primary__' ? primaryAdminKey : cachedClientKeys[name]);
    });
  }

  var mainNavTabsEl = document.getElementById('mainNavTabs');
  if (mainNavTabsEl) {
    mainNavTabsEl.addEventListener('keydown', function (e) {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      var key = e.key;
      if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') return;
      var tabs = Array.prototype.slice.call(mainNavTabsEl.querySelectorAll('[role="tab"]:not([disabled])'));
      if (!tabs.length) return;
      var currentTab = (e.target && typeof e.target.closest === 'function' ? e.target.closest('[role="tab"]') : null) || document.activeElement;
      var idx = tabs.indexOf(currentTab);
      if (idx === -1) return;
      var nextIdx = idx;
      if (key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
      else if (key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (key === 'Home') nextIdx = 0;
      else if (key === 'End') nextIdx = tabs.length - 1;
      e.preventDefault();
      var nextBtn = tabs[nextIdx];
      nextBtn.click();
      if (typeof nextBtn.focus === 'function') nextBtn.focus();
    });
  }

  var routesDetailsEl = document.getElementById('routesDetails');
  if (routesDetailsEl) {
    routesDetailsEl.addEventListener('toggle', function () {
      var toggleLbl = routesDetailsEl.querySelector ? routesDetailsEl.querySelector('.routes-toggle-label') : null;
      if (toggleLbl && typeof t === 'function') {
        toggleLbl.textContent = routesDetailsEl.open ? t('routesHideTable') : t('routesShowTable');
      }
    });
  }

  // --- Addresses for every view ----------------------------------------------
  // /dashboard/<view> opens that view directly; the address follows the tab or
  // dialog on screen, so a view can be bookmarked, shared and reached with
  // Back/Forward. The server answers every /dashboard/... path with this page.
  var ROUTES = {
    'accounts': { tab: 'tabAccounts', title: ['Konta & Flota', 'Accounts & Fleet'] },
    'accounts/agy': { tab: 'tabAccounts', scroll: 'colAgy', title: ['Konta AGY', 'AGY accounts'] },
    'accounts/add': { tab: 'tabAccounts', modal: 'modalAddAccount', open: 'btnAddClaudeCol', title: ['Dodaj konto', 'Add account'] },
    'workstations': { tab: 'tabWorkstations', title: ['Stacje robocze', 'Workstations'] },
    'workstations/new': { tab: 'tabWorkstations', modal: 'modalAddClientKey', open: 'btnShowAddClientKey', title: ['Podłącz stację', 'Connect workstation'] },
    'setup': { tab: 'tabSetup', title: ['Konfiguracja stacji', 'Workstation Setup'] },
    'usage': { tab: 'tabAccounts', modal: 'modalFleetUsage', open: 'btnOpenFleetUsage', title: ['Kto i na co?', 'Fleet usage'] },
    'chat': { tab: 'tabAccounts', modal: 'modalTestChat', open: 'btnOpenTestChat', title: ['Czat testowy', 'Test Chat'] },
    'inspector': { tab: 'tabInspector', title: ['Inspektor zapytań', 'Request Inspector'] },
    'analytics': { tab: 'tabAnalytics', title: ['Analityka 24h / 7d', '24h / 7d Analytics'] },
    'routing': { tab: 'tabRouting', title: ['Edytor routingu', 'Routing Editor'] },
    'alerts': { tab: 'tabAlerts', title: ['Alerty i akcje masowe', 'Alerts & Bulk Actions'] }
  };
  var routeBase = (function () {
    var m = /^(.*\/dashboard)(?:\/|$)/.exec(location.pathname);
    return m ? m[1] : '/dashboard';
  })();
  var routeApplying = false;
  var currentRoute = null;
  var routePendingModal = null; // a view whose dialog needs the first status
  var routeModalPushed = false; // the open dialog added its own history entry

  function routeFromPath() {
    var rest = location.pathname.slice(routeBase.length).replace(/^\/+|\/+$/g, '');
    return Object.prototype.hasOwnProperty.call(ROUTES, rest) ? rest : null;
  }
  function routeTitle(name) {
    var r = Object.prototype.hasOwnProperty.call(ROUTES, name) ? ROUTES[name] : null;
    document.title = r ? ('Agent LB · ' + r.title[currentLang === 'pl' ? 0 : 1]) : 'Agent LB';
  }
  function routeTo(name, replace) {
    if (routeApplying || !Object.prototype.hasOwnProperty.call(ROUTES, name)) return;
    currentRoute = name;
    routeTitle(name);
    var url = routeBase + '/' + name + location.search;
    if (location.pathname + location.search === url) return;
    try {
      if (replace) history.replaceState({ route: name }, '', url);
      else history.pushState({ route: name }, '', url);
    } catch (_e) {}
  }
  function tabRouteName() {
    if (Object.prototype.hasOwnProperty.call(TAB_TO_ROUTE, activeMainTab)) {
      return TAB_TO_ROUTE[activeMainTab];
    }
    var setup = document.getElementById('tabSetup');
    if (setup && setup.style.display === 'block') return 'setup';
    var ws = document.getElementById('tabWorkstations');
    if (ws && ws.style.display === 'block') return 'workstations';
    for (var i = 0; i < PHASE9_MAIN_TABS.length; i++) {
      var name = PHASE9_MAIN_TABS[i];
      var pane = document.getElementById('tab' + name);
      if (pane && !pane.classList.contains('is-hidden')) {
        return TAB_TO_ROUTE['tab' + name];
      }
    }
    return 'accounts';
  }
  function routeModalOpened(id) {
    for (var name in ROUTES) {
      if (ROUTES[name].modal === id) {
        if (!routeApplying && currentRoute !== name) routeModalPushed = true;
        routeTo(name);
        return;
      }
    }
  }
  function routeModalClosed(id) {
    if (routeApplying || !currentRoute || !Object.prototype.hasOwnProperty.call(ROUTES, currentRoute) || ROUTES[currentRoute].modal !== id) return;
    if (routeModalPushed) {
      // The dialog pushed its address: step back to the view underneath.
      routeModalPushed = false;
      history.back();
    } else {
      routeTo(tabRouteName(), true);
    }
  }
  function routeRetryPending() {
    var name = routePendingModal;
    if (!name || currentRoute !== name) { routePendingModal = null; return; }
    routePendingModal = null;
    var r = ROUTES[name];
    var btn = r.open && document.getElementById(r.open);
    routeApplying = true;
    try { if (btn) btn.click(); } finally { routeApplying = false; }
  }
  function applyRoute(name) {
    var r = Object.prototype.hasOwnProperty.call(ROUTES, name) ? ROUTES[name] : null;
    if (!r) return;
    routeApplying = true;
    try {
      // Dialogs of other views are closed so the screen matches the address.
      for (var other in ROUTES) {
        var mid = ROUTES[other].modal;
        if (mid && mid !== r.modal) {
          if (typeof closeModal === 'function') {
            closeModal(mid, { skipRoute: true, restoreFocus: false });
          } else {
            var el = document.getElementById(mid);
            if (el) el.style.display = 'none';
          }
        }
      }
      switchMainTab(r.tab);
      if (r.tab === 'tabSetup') {
        var selected = document.getElementById('selModalStation').value;
        openWorkstationSetup(selected, selected === '__primary__' ? primaryAdminKey : cachedClientKeys[selected]);
      }
      routeModalPushed = false;
      if (r.modal) {
        var dlg = document.getElementById(r.modal);
        var btn = r.open && document.getElementById(r.open);
        if (btn && (!dlg || dlg.style.display !== 'flex')) btn.click();
        // Some dialogs (fleet usage) need data that the first poll brings.
        if (dlg && dlg.style.display !== 'flex') routePendingModal = name;
      }
      if (r.scroll) {
        var target = document.getElementById(r.scroll);
        if (target && target.scrollIntoView) {
          setTimeout(function () {
            target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
          }, 150);
        }
      }
    } finally {
      routeApplying = false;
    }
    currentRoute = name;
    routeTitle(name);
  }
  window.addEventListener('popstate', function () {
    applyRoute(routeFromPath() || tabRouteName());
  });

  (function startRouter() {
    var initial = routeFromPath();
    if (!initial) {
      // Bare /dashboard (or an unknown view): the last tab, then its address.
      var saved = null;
      try { saved = localStorage.getItem('agentlb-active-tab'); } catch (_e) {}
      initial = (saved && Object.prototype.hasOwnProperty.call(TAB_TO_ROUTE, saved))
        ? TAB_TO_ROUTE[saved]
        : 'accounts';
    }
    applyRoute(initial);
    routeTo(initial, true);
  })();

  if (typeof registerDashboardHook === 'function') {
    registerDashboardHook('langChange', function () {
      routeTitle(currentRoute || tabRouteName());
      if (routesDetailsEl && typeof routesDetailsEl.querySelector === 'function') {
        var toggleLbl = routesDetailsEl.querySelector('.routes-toggle-label');
        if (toggleLbl && typeof t === 'function') {
          toggleLbl.textContent = routesDetailsEl.open ? t('routesHideTable') : t('routesShowTable');
        }
      }
    });
  }

  function bindAccountDetailsCard(card, trigger, provider, key) {
    trigger.dataset.detailsProvider = provider;
    trigger.dataset.detailsKey = String(key);
    var dragged = false;
    card.addEventListener('dragstart', function () { dragged = true; });
    card.addEventListener('dragend', function () { setTimeout(function () { dragged = false; }, 0); });
    card.addEventListener('click', function (e) {
      if (dragged || draggedCard || activeRenameAccount || (provider === 'agy' && agyRenaming)) return;
      if (e.target.closest('button, a, input, select, textarea, details, summary, form, .drag-handle, .prio-badge, [role="button"]')) return;
      if (window.getSelection && window.getSelection().toString()) return;
      accountDetails.open(provider, key, trigger);
    });
  }

  var accountDetails = installAccountDetails({
    document: document,
    getAccounts: function (provider) {
      return provider === 'agy' ? agyData.accounts : ((lastStatus && lastStatus.accounts) || []).filter(function (a) { return (a.provider || 'anthropic') === provider; });
    },
    getLanguage: function () { return currentLang; },
    getAgyEvents: function () { return agyData.events || []; },
    getAgyQueue: function () { return agyData.queue || []; },
    formatNumber: fmtNum, formatAgo: fmtAgo, accountTokens: accountTokens,
    scopedWeeklyRows: scopedWeeklyRows,
    accountError: function (a) { return a.lastError && a.lastError.error ? a.lastError : a.lastTest && !a.lastTest.ok ? a.lastTest : null; },
    openHistory: openAccountUsageModal,
    openInspector: function (filter) {
      if (typeof dashboardRole !== 'undefined' && dashboardRole === 'viewer') return;
      if (typeof openInspectorFiltered === 'function') openInspectorFiltered(filter);
    },
    canOpenInspector: function () {
      return typeof dashboardRole === 'undefined' || dashboardRole !== 'viewer';
    },
  });

  checkAuthAndStart();
