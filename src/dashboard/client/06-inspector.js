/* global apiCall:readonly, buildInspectorQueryString:readonly, clearVolatileSecrets:readonly, dashboardAuthed:readonly, el:readonly, fmtNum:readonly, matchesClientInspectorFilter:readonly, note:readonly, pollGeneration:readonly, populateAccountSelect:readonly, registerDashboardHook:readonly, setBtnIconLabel:readonly, showKeybox:readonly, summarizeInspectorEvent:readonly, switchMainTab:readonly, t:readonly */
/* exported startInspectorView, stopInspectorStream, openInspectorFiltered */
  var INSPECTOR_MAX_EVENTS = 500;
  var inspectorSource = null;
  var inspectorAbort = null;
  var inspectorEvents = [];
  var inspectorPendingWhilePaused = [];
  var inspectorPaused = false;
  var inspectorLastEventId = 0;
  var inspectorSelectedId = null;
  var inspectorActiveTab = false;
  var inspectorStatsMeta = null;
  var inspectorAuthProbeInFlight = false;
  var inspectorLastConnState = 'disconnected';

  function padTwo(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatInspectorClock(ts) {
    if (ts === null || ts === undefined || ts === '') return '—';
    var num = Number(ts);
    if (!Number.isFinite(num) || num <= 0) return '—';
    var d = new Date(num);
    if (!Number.isFinite(d.getTime())) return '—';
    return padTwo(d.getHours()) + ':' + padTwo(d.getMinutes()) + ':' + padTwo(d.getSeconds());
  }

  function formatInspectorIso(ts) {
    if (ts === null || ts === undefined || ts === '') return '—';
    var num = Number(ts);
    if (!Number.isFinite(num) || num <= 0) return '—';
    var d = new Date(num);
    if (!Number.isFinite(d.getTime())) return '—';
    return d.toISOString();
  }

  function isInspectorTabVisible() {
    if (inspectorActiveTab) return true;
    var pane = document.getElementById('tabInspector');
    if (pane && !pane.classList.contains('is-hidden')) {
      inspectorActiveTab = true;
      return true;
    }
    return false;
  }

  function setInspectorConnBadge(state) {
    inspectorLastConnState = state || 'disconnected';
    var badge = document.getElementById('inspectorConnBadge');
    if (!badge) return;
    if (state === 'live') {
      badge.className = 'badge active';
      badge.textContent = t('inspectorLiveBadge');
    } else if (state === 'paused') {
      badge.className = 'badge throttled';
      var pendingCount = inspectorPendingWhilePaused.length;
      badge.textContent = t('inspectorPausedBadge') + (pendingCount > 0 ? ' (+' + pendingCount + ')' : '');
    } else {
      badge.className = 'badge';
      badge.textContent = t('inspectorDisconnectedBadge');
    }
  }

  function updateInspectorPauseButton() {
    var btn = document.getElementById('btnInspPause');
    if (!btn) return;
    setBtnIconLabel(btn, inspectorPaused ? 'play' : 'pause', inspectorPaused ? t('inspectorBtnResume') : t('inspectorBtnPause'));
    if (inspectorPaused) {
      btn.classList.add('btn-warn');
    } else {
      btn.classList.remove('btn-warn');
    }
  }

  function updateInspectorStatsSummary() {
    var node = document.getElementById('inspectorStatsSummary');
    if (!node) return;
    var parts = [inspectorEvents.length + ' / ' + INSPECTOR_MAX_EVENTS];
    if (inspectorStatsMeta && typeof inspectorStatsMeta.buffered === 'number') {
      parts.push('ring: ' + inspectorStatsMeta.buffered + '/' + (inspectorStatsMeta.capacity || 1000));
    }
    if (inspectorPaused && inspectorPendingWhilePaused.length > 0) {
      parts.push(t('inspectorPausedBadge') + ': +' + inspectorPendingWhilePaused.length);
    }
    node.textContent = parts.join(' · ');
  }

  function populateInspectorAccountSelect(preferredVal) {
    var sel = document.getElementById('inspFilterAccount');
    if (!sel || typeof populateAccountSelect !== 'function') return;
    var val = preferredVal !== undefined ? String(preferredVal || '') : String(sel.value || '');
    populateAccountSelect(sel, {
      includeAgy: true,
      placeholder: t('analyticsFilterAll'),
      currentValue: val,
      matchById: true,
    });
  }

  function readInspectorFilters() {
    var modelEl = document.getElementById('inspFilterModel');
    var accountEl = document.getElementById('inspFilterAccount');
    var statusEl = document.getElementById('inspFilterStatus');
    var minTtftEl = document.getElementById('inspFilterMinTtft');
    var minLatEl = document.getElementById('inspFilterMinLatency');
    var reasonEl = document.getElementById('inspFilterFailoverReason');
    var queryEl = document.getElementById('inspFilterQuery');
    var failoverOnlyEl = document.getElementById('inspFilterFailoverOnly');
    return {
      model: modelEl ? modelEl.value.trim() : '',
      account: accountEl ? accountEl.value.trim() : '',
      status: statusEl ? statusEl.value.trim() : '',
      minTtftMs: minTtftEl ? minTtftEl.value.trim() : '',
      minLatencyMs: minLatEl ? minLatEl.value.trim() : '',
      failoverReason: reasonEl ? reasonEl.value.trim() : '',
      q: queryEl ? queryEl.value.trim() : '',
      failoverOnly: Boolean(failoverOnlyEl && failoverOnlyEl.checked),
    };
  }

  function inspectorBadgeClass(kind) {
    if (kind === 'bad') return 'badge bad';
    if (kind === 'warn') return 'badge throttled';
    return 'badge active';
  }

  function formatModelFlow(record) {
    var req = record && record.requestedModel ? String(record.requestedModel) : '';
    var fin = record && record.finalModel ? String(record.finalModel) : '';
    if (req && fin && req !== fin) return req + ' → ' + fin;
    return fin || req || '—';
  }

  function formatAccountLabel(record) {
    var acct = record && record.account ? String(record.account) : '';
    var prov = record && record.provider && record.provider !== 'unknown' ? String(record.provider) : '';
    if (acct && prov) return acct + ' (' + prov + ')';
    return acct || prov || '—';
  }

  function appendMetaItem(container, label, value, isMono) {
    var item = el('div', 'ws-metric-item');
    item.appendChild(el('span', 'ws-metric-label', label));
    item.appendChild(el('span', isMono ? 'ws-metric-val mono' : 'ws-metric-val', value));
    container.appendChild(item);
  }

  function renderInspectorDetail(record) {
    var panel = document.getElementById('inspectorDetailPanel');
    var body = document.getElementById('inspectorDetailBody');
    if (!panel || !body) return;
    body.textContent = '';

    if (!record || typeof record !== 'object') {
      panel.classList.add('is-hidden');
      return;
    }

    panel.classList.remove('is-hidden');
    var sum = summarizeInspectorEvent(record);

    var metaGrid = el('div', 'v23-filter-grid');
    appendMetaItem(metaGrid, 'ID / Req', '#' + (record.id || 0) + (record.reqId ? ' (' + record.reqId + ')' : ''), true);
    appendMetaItem(metaGrid, t('inspectorColTime'), formatInspectorIso(record.ts), true);
    appendMetaItem(metaGrid, 'Route', (record.method || 'POST') + ' ' + (record.path || '/'), true);
    appendMetaItem(metaGrid, t('inspectorColClient'), (record.client || '—') + (sum.sessionShort ? ' · ' + sum.sessionShort : ''), false);
    appendMetaItem(metaGrid, t('inspectorColModel'), formatModelFlow(record), true);
    appendMetaItem(metaGrid, t('inspectorColAccount'), formatAccountLabel(record), false);
    appendMetaItem(metaGrid, t('inspectorColStatus'), record.status ? String(record.status) : 'ERR', true);
    appendMetaItem(metaGrid, t('inspectorColTtft'), record.ttftMs != null ? (record.ttftMs + ' ms') : '—', true);
    appendMetaItem(metaGrid, t('inspectorColDuration'), record.durationMs != null ? (record.durationMs + ' ms') : '—', true);

    var tokDetail = 'in ' + fmtNum(record.inputTokens || 0)
      + ' / out ' + fmtNum(record.outputTokens || 0)
      + ' / cr ' + fmtNum(record.cacheReadTokens || 0)
      + ' / cc ' + fmtNum(record.cacheCreationTokens || 0);
    appendMetaItem(metaGrid, t('inspectorColTokens'), fmtNum(sum.totalTokens) + ' (' + tokDetail + ')', true);

    if (record.routingReason) {
      appendMetaItem(metaGrid, 'Routing', String(record.routingReason), true);
    }
    if (record.failoverReason || sum.failoverSummary) {
      appendMetaItem(metaGrid, t('inspectorColFailover'), sum.failoverSummary || String(record.failoverReason), true);
    }
    body.appendChild(metaGrid);

    body.appendChild(el('div', 'v23-divider'));
    body.appendChild(el('h5', 'v23-section-title', t('inspectorAttemptsHeading')));

    var attempts = Array.isArray(record.attempts) ? record.attempts : [];
    if (attempts.length === 0) {
      body.appendChild(el('div', 'dim', t('inspectorNoAttempts')));
      return;
    }

    var stack = el('div', 'v23-stack');
    for (var i = 0; i < attempts.length; i++) {
      var att = attempts[i] || {};
      var card = el('div', 'routing-rule-card');
      var topRow = el('div', 'row');
      topRow.appendChild(el('span', 'badge current mono', '#' + (i + 1)));
      topRow.appendChild(el('span', 'name', att.account || '—'));
      if (att.provider && att.provider !== 'unknown') {
        topRow.appendChild(el('span', 'badge', String(att.provider)));
      }
      if (att.target && att.target !== att.provider) {
        topRow.appendChild(el('span', 'badge throttled mono', String(att.target)));
      }
      if (att.model) {
        topRow.appendChild(el('span', 'badge mono', String(att.model)));
      }
      var attStatus = att.status != null ? Number(att.status) : null;
      var attBadgeCls = (attStatus === null || attStatus === 0 || attStatus >= 500)
        ? 'badge bad'
        : (attStatus >= 400 ? 'badge throttled' : 'badge active');
      topRow.appendChild(el('span', attBadgeCls, attStatus != null ? String(attStatus) : 'ERR'));
      if (att.durationMs != null) {
        topRow.appendChild(el('span', 'tag mono', att.durationMs + ' ms'));
      }
      if (att.reason) {
        topRow.appendChild(el('span', 'warnt mono', String(att.reason)));
      }
      card.appendChild(topRow);
      stack.appendChild(card);
    }
    body.appendChild(stack);
  }

  function highlightSelectedRow() {
    var tbody = document.getElementById('inspectorTableBody');
    if (!tbody) return;
    var rows = tbody.querySelectorAll('tr');
    var targetId = inspectorSelectedId !== null ? String(inspectorSelectedId) : '';
    for (var i = 0; i < rows.length; i++) {
      if (targetId && rows[i].dataset && rows[i].dataset.recordId === targetId) {
        rows[i].classList.add('is-selected');
      } else {
        rows[i].classList.remove('is-selected');
      }
    }
  }

  function selectInspectorRecord(record) {
    inspectorSelectedId = record && record.id != null ? record.id : null;
    highlightSelectedRow();
    renderInspectorDetail(record);
  }

  function buildInspectorRow(record) {
    var sum = summarizeInspectorEvent(record);
    var tr = el('tr');
    tr.dataset.recordId = String(record.id != null ? record.id : '');
    if (inspectorSelectedId !== null && record.id === inspectorSelectedId) {
      tr.classList.add('is-selected');
    }

    tr.appendChild(el('td', 'mono', formatInspectorClock(record.ts)));
    tr.appendChild(el('td', null, record.client || '—'));
    tr.appendChild(el('td', 'mono', formatModelFlow(record)));
    tr.appendChild(el('td', null, formatAccountLabel(record)));

    var tdStatus = el('td');
    tdStatus.appendChild(el('span', inspectorBadgeClass(sum.badgeKind), record.status ? String(record.status) : 'ERR'));
    tr.appendChild(tdStatus);

    tr.appendChild(el('td', 'num mono', record.ttftMs != null ? (record.ttftMs + ' ms') : '—'));
    tr.appendChild(el('td', 'num mono', record.durationMs != null ? (record.durationMs + ' ms') : '—'));

    var tdTok = el('td', 'num mono', sum.totalTokens > 0 ? fmtNum(sum.totalTokens) : '0');
    tdTok.title = 'in: ' + (record.inputTokens || 0)
      + ', out: ' + (record.outputTokens || 0)
      + ', cacheRead: ' + (record.cacheReadTokens || 0)
      + ', cacheCreate: ' + (record.cacheCreationTokens || 0);
    tr.appendChild(tdTok);

    var tdFail = el('td');
    if (sum.failoverSummary) {
      tdFail.appendChild(el('span', 'badge throttled mono', sum.failoverSummary));
    } else {
      tdFail.textContent = '—';
    }
    tr.appendChild(tdFail);

    tr.addEventListener('click', function () {
      selectInspectorRecord(record);
    });
    return tr;
  }

  function syncInspectorEmptyState() {
    var empty = document.getElementById('inspectorEmptyState');
    if (!empty) return;
    if (inspectorEvents.length === 0) {
      empty.classList.remove('is-hidden');
    } else {
      empty.classList.add('is-hidden');
    }
  }

  function renderInspectorTable() {
    var tbody = document.getElementById('inspectorTableBody');
    if (!tbody) return;
    tbody.textContent = '';

    var frag = document.createDocumentFragment();
    var selectedRecord = null;
    for (var i = 0; i < inspectorEvents.length; i++) {
      var rec = inspectorEvents[i];
      if (inspectorSelectedId !== null && rec.id === inspectorSelectedId) {
        selectedRecord = rec;
      }
      frag.appendChild(buildInspectorRow(rec));
    }
    tbody.appendChild(frag);
    syncInspectorEmptyState();

    if (inspectorSelectedId !== null) {
      if (selectedRecord) {
        renderInspectorDetail(selectedRecord);
      } else {
        inspectorSelectedId = null;
        renderInspectorDetail(null);
      }
    }
  }

  function hasEventId(list, id) {
    if (!Number.isInteger(id) || id <= 0) return false;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) return true;
    }
    return false;
  }

  function recordEventId(id) {
    var num = Number(id);
    if (Number.isInteger(num) && num > inspectorLastEventId) {
      inspectorLastEventId = num;
    }
  }

  function prependLiveRecord(record) {
    inspectorEvents.unshift(record);
    if (inspectorEvents.length > INSPECTOR_MAX_EVENTS) {
      inspectorEvents.length = INSPECTOR_MAX_EVENTS;
    }

    var tbody = document.getElementById('inspectorTableBody');
    if (tbody) {
      var row = buildInspectorRow(record);
      if (tbody.firstChild) {
        tbody.insertBefore(row, tbody.firstChild);
      } else {
        tbody.appendChild(row);
      }
      while (tbody.childNodes.length > INSPECTOR_MAX_EVENTS) {
        tbody.removeChild(tbody.lastChild);
      }
    }
    syncInspectorEmptyState();
    updateInspectorStatsSummary();
  }

  function stopInspectorStream(clearDom) {
    if (inspectorSource) {
      try { inspectorSource.close(); } catch (_e) {}
      inspectorSource = null;
    }
    if (inspectorAbort) {
      try { inspectorAbort.abort(); } catch (_e) {}
      inspectorAbort = null;
    }
    inspectorAuthProbeInFlight = false;
    setInspectorConnBadge('disconnected');

    if (clearDom === true) {
      inspectorLastEventId = 0;
      inspectorEvents = [];
      inspectorPendingWhilePaused = [];
      inspectorPaused = false;
      inspectorSelectedId = null;
      inspectorStatsMeta = null;

      var tbody = document.getElementById('inspectorTableBody');
      if (tbody) tbody.textContent = '';
      var detailBody = document.getElementById('inspectorDetailBody');
      if (detailBody) detailBody.textContent = '';
      var detailPanel = document.getElementById('inspectorDetailPanel');
      if (detailPanel) detailPanel.classList.add('is-hidden');
      var statsNode = document.getElementById('inspectorStatsSummary');
      if (statsNode) statsNode.textContent = '';
      syncInspectorEmptyState();
      updateInspectorPauseButton();
    }
  }

  function connectInspectorStream() {
    if (!dashboardAuthed || !isInspectorTabVisible() || document.hidden) return;
    if (typeof EventSource !== 'function') return;

    if (inspectorSource) {
      try { inspectorSource.close(); } catch (_e) {}
      inspectorSource = null;
    }

    var gen = pollGeneration;
    var filters = readInspectorFilters();
    var qs = buildInspectorQueryString(filters, inspectorLastEventId > 0 ? inspectorLastEventId : null);
    var url = '/agent-lb/api/inspector/stream' + (qs ? '?' + qs : '');
    var es = new EventSource(url);
    inspectorSource = es;

    es.onopen = function () {
      if (gen !== pollGeneration || !dashboardAuthed || !inspectorActiveTab || inspectorSource !== es) {
        try { es.close(); } catch (_e) {}
        return;
      }
      setInspectorConnBadge(inspectorPaused ? 'paused' : 'live');
    };

    es.addEventListener('request', function onRequestEvent(ev) {
      if (gen !== pollGeneration || !dashboardAuthed || !inspectorActiveTab || inspectorSource !== es) {
        try { es.close(); } catch (_e) {}
        return;
      }
      var record = null;
      try {
        record = JSON.parse(ev && ev.data ? ev.data : '');
      } catch (_e) {
        return;
      }
      if (!record || typeof record !== 'object') return;

      if (record.id != null) {
        recordEventId(record.id);
      } else if (ev && ev.lastEventId) {
        recordEventId(ev.lastEventId);
      }

      var recId = Number(record.id);
      if (hasEventId(inspectorEvents, recId) || hasEventId(inspectorPendingWhilePaused, recId)) {
        return;
      }
      if (!matchesClientInspectorFilter(record, readInspectorFilters())) {
        return;
      }

      if (inspectorPaused) {
        inspectorPendingWhilePaused.push(record);
        if (inspectorPendingWhilePaused.length > INSPECTOR_MAX_EVENTS) {
          inspectorPendingWhilePaused.shift();
        }
        setInspectorConnBadge('paused');
        updateInspectorStatsSummary();
        return;
      }

      prependLiveRecord(record);
    });

    es.onerror = function () {
      if (gen !== pollGeneration || !dashboardAuthed || !inspectorActiveTab || inspectorSource !== es) {
        stopInspectorStream(!dashboardAuthed);
        return;
      }
      setInspectorConnBadge('disconnected');

      if (inspectorAuthProbeInFlight) return;
      inspectorAuthProbeInFlight = true;
      fetch('/agent-lb/api/auth/verify', { credentials: 'same-origin' })
        .then(function (res) {
          inspectorAuthProbeInFlight = false;
          if (gen !== pollGeneration || inspectorSource !== es) return;
          if (res.status === 401 || res.status === 403) {
            stopInspectorStream(true);
            clearVolatileSecrets();
            showKeybox();
          }
        })
        .catch(function () {
          inspectorAuthProbeInFlight = false;
        });
    };
  }

  function startInspectorView() {
    if (!dashboardAuthed || !isInspectorTabVisible() || document.hidden) return;

    if (inspectorSource) {
      try { inspectorSource.close(); } catch (_e) {}
      inspectorSource = null;
    }
    if (inspectorAbort) {
      try { inspectorAbort.abort(); } catch (_e) {}
      inspectorAbort = null;
    }

    var gen = pollGeneration;
    var abort = typeof AbortController === 'function' ? new AbortController() : null;
    inspectorAbort = abort;

    var filters = readInspectorFilters();
    populateInspectorAccountSelect(filters.account);
    var queryFilters = Object.assign({}, filters, { limit: 100 });
    var qs = buildInspectorQueryString(queryFilters);
    var url = '/agent-lb/api/inspector/requests' + (qs ? '?' + qs : '');

    apiCall(url, 'GET', null, abort ? abort.signal : undefined)
      .then(function (res) {
        if (inspectorAbort === abort) inspectorAbort = null;
        if (gen !== pollGeneration || !dashboardAuthed || !inspectorActiveTab || document.hidden) return;
        if (!res) return;
        if (!res.ok) {
          if (res.error) note('error', String(res.error));
          setInspectorConnBadge('disconnected');
          return;
        }

        var items = Array.isArray(res.items) ? res.items.slice(0, INSPECTOR_MAX_EVENTS) : [];
        inspectorEvents = items;
        inspectorPendingWhilePaused = [];
        inspectorStatsMeta = res.stats && typeof res.stats === 'object' ? res.stats : null;

        if (res.latestId != null) recordEventId(res.latestId);
        for (var i = 0; i < items.length; i++) {
          if (items[i] && items[i].id != null) recordEventId(items[i].id);
        }

        renderInspectorTable();
        updateInspectorPauseButton();
        updateInspectorStatsSummary();
        connectInspectorStream();
      })
      .catch(function (err) {
        if (inspectorAbort === abort) inspectorAbort = null;
        if (err && err.name === 'AbortError') return;
        if (gen === pollGeneration && dashboardAuthed && inspectorActiveTab && !document.hidden) {
          setInspectorConnBadge('disconnected');
        }
      });
  }

  function applyInspectorFilters() {
    inspectorLastEventId = 0;
    inspectorPendingWhilePaused = [];
    startInspectorView();
  }

  function openInspectorFiltered(opts) {
    var filter = opts && typeof opts === 'object' ? opts : {};
    populateInspectorAccountSelect(filter.account || '');
    var fieldMap = [
      ['inspFilterModel', filter.model || ''],
      ['inspFilterAccount', filter.account || ''],
      ['inspFilterStatus', filter.status || ''],
      ['inspFilterMinTtft', ''],
      ['inspFilterMinLatency', ''],
      ['inspFilterFailoverReason', ''],
      ['inspFilterQuery', filter.query || ''],
    ];
    for (var i = 0; i < fieldMap.length; i++) {
      var input = document.getElementById(fieldMap[i][0]);
      if (input) input.value = String(fieldMap[i][1]);
    }
    var fo = document.getElementById('inspFilterFailoverOnly');
    if (fo) fo.checked = false;
    inspectorLastEventId = 0;
    inspectorPendingWhilePaused = [];
    var wasVisible = isInspectorTabVisible();
    if (typeof switchMainTab === 'function') {
      switchMainTab('tabInspector');
    }
    if (wasVisible) {
      applyInspectorFilters();
    }
  }

  function toggleInspectorPause() {
    inspectorPaused = !inspectorPaused;
    if (!inspectorPaused && inspectorPendingWhilePaused.length > 0) {
      var pendingItems = inspectorPendingWhilePaused.slice();
      inspectorPendingWhilePaused = [];
      for (var i = 0; i < pendingItems.length; i++) {
        inspectorEvents.unshift(pendingItems[i]);
      }
      if (inspectorEvents.length > INSPECTOR_MAX_EVENTS) {
        inspectorEvents.length = INSPECTOR_MAX_EVENTS;
      }
      renderInspectorTable();
    }
    updateInspectorPauseButton();
    if (inspectorSource) {
      setInspectorConnBadge(inspectorPaused ? 'paused' : 'live');
    } else {
      setInspectorConnBadge('disconnected');
    }
    updateInspectorStatsSummary();
  }

  function clearInspectorBuffer() {
    inspectorEvents = [];
    inspectorPendingWhilePaused = [];
    inspectorSelectedId = null;

    var tbody = document.getElementById('inspectorTableBody');
    if (tbody) tbody.textContent = '';
    var detailBody = document.getElementById('inspectorDetailBody');
    if (detailBody) detailBody.textContent = '';
    var detailPanel = document.getElementById('inspectorDetailPanel');
    if (detailPanel) detailPanel.classList.add('is-hidden');
    syncInspectorEmptyState();
    if (inspectorPaused && inspectorSource) {
      setInspectorConnBadge('paused');
    }
    updateInspectorStatsSummary();
  }

  (function bindInspectorControls() {
    var btnApply = document.getElementById('btnInspApply');
    if (btnApply) {
      btnApply.addEventListener('click', function () {
        applyInspectorFilters();
      });
    }

    var filterInputIds = [
      'inspFilterModel',
      'inspFilterStatus',
      'inspFilterMinTtft',
      'inspFilterMinLatency',
      'inspFilterFailoverReason',
      'inspFilterQuery',
    ];
    for (var i = 0; i < filterInputIds.length; i++) {
      var inp = document.getElementById(filterInputIds[i]);
      if (inp) {
        inp.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            applyInspectorFilters();
          }
        });
      }
    }

    var selAcct = document.getElementById('inspFilterAccount');
    if (selAcct) {
      populateInspectorAccountSelect('');
      selAcct.addEventListener('change', function () {
        applyInspectorFilters();
      });
    }

    var chkFailoverOnly = document.getElementById('inspFilterFailoverOnly');
    if (chkFailoverOnly) {
      chkFailoverOnly.addEventListener('change', function () {
        applyInspectorFilters();
      });
    }

    var btnRefresh = document.getElementById('btnInspRefresh');
    if (btnRefresh) {
      btnRefresh.addEventListener('click', function () {
        startInspectorView();
      });
    }

    var btnPause = document.getElementById('btnInspPause');
    if (btnPause) {
      btnPause.addEventListener('click', function () {
        toggleInspectorPause();
      });
    }

    var btnClear = document.getElementById('btnInspClear');
    if (btnClear) {
      btnClear.addEventListener('click', function () {
        clearInspectorBuffer();
      });
    }
  })();

  if (typeof registerDashboardHook === 'function') {
    registerDashboardHook('logout', function () {
      inspectorActiveTab = false;
      populateInspectorAccountSelect('');
      stopInspectorStream(true);
    });

    registerDashboardHook('tabChange', function (payload) {
      var entering = Boolean(payload && payload.nextTab === 'tabInspector');
      inspectorActiveTab = entering;
      if (entering) {
        if (dashboardAuthed && !document.hidden) {
          startInspectorView();
        }
      } else {
        stopInspectorStream(false);
      }
    });

    registerDashboardHook('authed', function () {
      populateInspectorAccountSelect();
      if (inspectorActiveTab && !document.hidden) {
        startInspectorView();
      }
    });

    registerDashboardHook('accountsUpdated', function () {
      populateInspectorAccountSelect();
    });

    registerDashboardHook('visibility', function (payload) {
      if (payload && payload.hidden) {
        stopInspectorStream(false);
      } else if (dashboardAuthed && inspectorActiveTab) {
        connectInspectorStream();
      }
    });

    registerDashboardHook('langChange', function () {
      populateInspectorAccountSelect();
      setInspectorConnBadge(inspectorLastConnState);
      updateInspectorPauseButton();
      updateInspectorStatsSummary();
      if (inspectorEvents.length > 0 || inspectorSelectedId !== null) {
        renderInspectorTable();
      }
    });
  }
