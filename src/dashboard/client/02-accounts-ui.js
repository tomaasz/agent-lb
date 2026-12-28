/* global POLL_MS:readonly, UNAVAILABLE_TEXT:readonly, accountDetails:readonly, accountTokens:readonly, agyData:readonly, agyNextId:readonly, agyReorder:readonly, agyRouteRow:readonly, apiCall:readonly, bindAccountDetailsCard:readonly, copyToClipboard:readonly, currentLang:readonly, dashboardRole:readonly, doConsumeResetCredit:readonly, doExportAccount:readonly, doProbeAccountQuota:readonly, doRemoveAccount:readonly, doTestFleet:readonly, doToggleDisabled:readonly, emitDashboardHook:readonly, filterSessionRows:readonly, isQuickAccountTestRunning:readonly, lastStatus:writable, openAccountUsageModal:readonly, openEditApiKeyModal:readonly, poll:readonly, problems:readonly, registerDashboardHook:readonly, renderClientKeys:readonly, routeRetryPending:readonly, routeRows:readonly, runQuickAccountTest:readonly, scopedWeeklyRows:readonly, sessionFilters:readonly, sessionRows:readonly, setBtnIconLabel:readonly, sortRows:readonly, sortState:readonly, startReLogin:readonly, t:readonly, uniqSorted:readonly, updateTestModelsAndAccounts:readonly */
/* global openAccountAccessModal:readonly */
/* exported el, svgIcon, statusDot, fmtNum, parseTs, fmtAgo, activeRenameAccount, draggedCard, attachCardDragListeners, attachListDropTarget, setSessionPage, renderRoutes, renderActiveProviders, render, updateFleetRouting, resetFleetRoutingDefaults, toggleDrain, restartServer, note, getAddedAccountEntries, populateAccountSelect, createAccountMultiPicker, captureListUiState, restoreListUiState, isPoolAccountAuthOrBlocked, isPoolAccountLimit100, computeProviderSubtabStats, isMuseTabVisible, selectProviderSubTab, syncProviderSubTabs, isAccountsFilterActive, applyAccountsFilters */
  function stampFocusId(node, id) {
    if (node && typeof node.setAttribute === 'function' && id) {
      node.setAttribute('data-focus-id', id);
    }
    return node;
  }

  function stampFilterAttrs(node, filterText, filterFlags) {
    if (!node) return node;
    var textVal = String(filterText || '');
    var flagsVal = String(filterFlags || '');
    if (typeof node.setAttribute === 'function') {
      node.setAttribute('data-filter-text', textVal);
      node.setAttribute('data-filter-flags', flagsVal);
    } else if (node.dataset) {
      node.dataset.filterText = textVal;
      node.dataset.filterFlags = flagsVal;
    }
    return node;
  }

  function captureListUiState(container) {
    if (!container) return null;
    var snap = { focusId: null, openDetailsIds: [] };
    if (typeof container.querySelectorAll === 'function') {
      var openNodes = container.querySelectorAll('details[data-details-id]');
      for (var i = 0; i < openNodes.length; i++) {
        if (openNodes[i] && openNodes[i].open && typeof openNodes[i].getAttribute === 'function') {
          var did = openNodes[i].getAttribute('data-details-id');
          if (did) snap.openDetailsIds.push(did);
        }
      }
    }
    if (
      typeof document !== 'undefined'
      && document.activeElement
      && typeof container.contains === 'function'
      && container.contains(document.activeElement)
      && typeof document.activeElement.getAttribute === 'function'
    ) {
      snap.focusId = document.activeElement.getAttribute('data-focus-id') || null;
    }
    return snap;
  }

  function restoreListUiState(container, snap) {
    if (!container || !snap) return;
    if (snap.openDetailsIds && snap.openDetailsIds.length && typeof container.querySelectorAll === 'function') {
      var detailsNodes = container.querySelectorAll('details[data-details-id]');
      for (var i = 0; i < detailsNodes.length; i++) {
        var d = detailsNodes[i];
        if (d && typeof d.getAttribute === 'function') {
          var did = d.getAttribute('data-details-id');
          if (did && snap.openDetailsIds.indexOf(did) >= 0) {
            d.open = true;
          }
        }
      }
    }
    if (snap.focusId && typeof container.querySelectorAll === 'function') {
      var focusNodes = container.querySelectorAll('[data-focus-id]');
      for (var j = 0; j < focusNodes.length; j++) {
        var node = focusNodes[j];
        if (node && typeof node.getAttribute === 'function' && node.getAttribute('data-focus-id') === snap.focusId) {
          if (typeof node.focus === 'function') {
            try {
              node.focus({ preventScroll: true });
            } catch (_e) {
              try { node.focus(); } catch (_e2) {}
            }
          }
          break;
        }
      }
    }
  }

  if (typeof window !== 'undefined') {
    window.__agentLbFocusGuard = {
      capture: captureListUiState,
      restore: restoreListUiState,
    };
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function svgIcon(name, cls) {
    if (typeof document === 'undefined' || typeof document.createElementNS !== 'function') {
      return el('span', 'ico-fallback', '');
    }
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'ico' + (cls ? ' ' + cls : ''));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    var use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '#ico-' + name);
    svg.appendChild(use);
    return svg;
  }

  function statusDot(variant) {
    var dot = el('span', 'status-dot' + (variant ? ' status-dot-' + variant : ''));
    if (dot.setAttribute) dot.setAttribute('aria-hidden', 'true');
    return dot;
  }

  function fmtNum(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'm';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
    return String(n);
  }

  // Status timestamps arrive in both shapes: epoch milliseconds (account
  // quota resets, account usage.lastUsed) and ISO strings (client lastUsed).
  // Date.parse() only handles strings, so numbers must pass through as-is —
  // feeding it a number silently yields NaN and the field just never renders.
  function parseTs(v) {
    if (v == null) return NaN;
    if (typeof v === 'number') return v;
    return Date.parse(v);
  }

  function fmtAgo(ts) {
    var tsMs = parseTs(ts);
    if (isNaN(tsMs)) return '';
    var s = Math.max(0, Math.round((Date.now() - tsMs) / 1000));
    var hasT = typeof t === 'function';
    if (s < 60) return hasT ? t('agoSec', { n: s }) : (s + 's ago');
    var m = Math.round(s / 60);
    if (s < 3600) return hasT ? t('agoMin', { n: m }) : (m + 'm ago');
    var h = Math.round(s / 3600);
    if (s < 86400) return hasT ? t('agoHour', { n: h }) : (h + 'h ago');
    var d = Math.round(s / 86400);
    return hasT ? t('agoDay', { n: d }) : (d + 'd ago');
  }

  function fmtIn(sec) {
    if (sec == null) return '';
    var s = Math.max(0, Math.round(sec));
    if (s < 3600) return Math.round(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + ':' + String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + ':' + String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  }

  // Absolute wall-clock of a future timestamp: "17:30" today, "Wed 09:00"
  // beyond 24h — the countdown says how long, this says when.
  function fmtClock(ts) {
    var d = new Date(ts);
    var time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (ts - Date.now() >= 86400000) {
      return d.toLocaleDateString([], { weekday: 'short' }) + ' ' + time;
    }
    return time;
  }

  function fmtMoneyVal(minor, currency, exponent) {
    if (minor == null) return null;
    var exp = exponent != null ? exponent : 2;
    var v = minor / Math.pow(10, exp);
    var text = v.toFixed(exp);
    var cur = (currency || '').toUpperCase();
    var sym = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', PLN: 'zł' }[cur];
    if (sym === 'zł') return text + ' zł';
    if (sym) return sym + text;
    return text + (cur ? ' ' + cur : '');
  }

  function spendQuotaRow(label, ratio, detailText) {
    var row = el('div', 'quota');
    row.appendChild(el('span', 'lbl', label));
    var bar = el('div', 'bar');
    var fill = el('i');
    var pct = ratio == null ? null : Math.max(0, Math.min(1, Number(ratio)));
    fill.style.width = (pct == null ? 0 : pct * 100) + '%';
    if (pct != null && pct >= 0.9) fill.className = 'bad';
    else if (pct != null && pct >= 0.7) fill.className = 'warn';
    bar.appendChild(fill);
    row.appendChild(bar);
    row.appendChild(el('span', 'val', detailText));
    return row;
  }

  function quotaRow(label, ratio, resetAt) {
    var row = el('div', 'quota');
    row.appendChild(el('span', 'lbl', label));
    var bar = el('div', 'bar');
    var fill = el('i');
    var pct = ratio == null ? null : Math.max(0, Math.min(1, Number(ratio)));
    fill.style.width = (pct == null ? 0 : pct * 100) + '%';
    if (pct != null && pct >= 0.9) fill.className = 'bad';
    else if (pct != null && pct >= 0.7) fill.className = 'warn';
    bar.appendChild(fill);
    row.appendChild(bar);
    var resetTs = parseTs(resetAt);
    var reset = !isNaN(resetTs) && resetTs > Date.now()
      ? ' · ' + fmtIn((resetTs - Date.now()) / 1000) + ' · ' + fmtClock(resetTs)
      : '';
    row.appendChild(el('span', 'val', (pct == null ? '?' : Math.round(pct * 100) + '%') + reset));
    return row;
  }

  var draggedCard = null;
  var activeRenameAccount = null;

  function attachCardDragListeners(card) {
    card.addEventListener('dragstart', function (e) {
      if (isAccountsFilterActive()) {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        return;
      }
      if (e.target && (
        e.target.tagName === 'BUTTON'
        || e.target.tagName === 'INPUT'
        || e.target.tagName === 'A'
        || e.target.tagName === 'SELECT'
        || e.target.tagName === 'DETAILS'
        || e.target.tagName === 'SUMMARY'
        || (e.target.closest && e.target.closest('button, input, a, select, details, summary, .card-more-menu, [role="menu"]'))
      )) {
        e.preventDefault();
        return;
      }
      draggedCard = card;
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', card.dataset.accountName || '');
    });

    card.addEventListener('dragend', function () {
      card.classList.remove('dragging');
      draggedCard = null;
      var indicators = document.querySelectorAll('.drag-over-top, .drag-over-bottom');
      for (var i = 0; i < indicators.length; i++) {
        indicators[i].classList.remove('drag-over-top', 'drag-over-bottom');
      }
    });

    card.addEventListener('dragover', function (e) {
      if (!draggedCard || draggedCard === card) return;
      if (draggedCard.dataset.provider !== card.dataset.provider) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';

      var rect = card.getBoundingClientRect();
      var midY = rect.top + rect.height / 2;
      if (e.clientY < midY) {
        card.classList.add('drag-over-top');
        card.classList.remove('drag-over-bottom');
      } else {
        card.classList.add('drag-over-bottom');
        card.classList.remove('drag-over-top');
      }
    });

    card.addEventListener('dragleave', function (e) {
      if (e.relatedTarget && card.contains(e.relatedTarget)) return;
      card.classList.remove('drag-over-top', 'drag-over-bottom');
    });

    card.addEventListener('drop', function (e) {
      if (!draggedCard || draggedCard === card) return;
      if (draggedCard.dataset.provider !== card.dataset.provider) return;
      e.preventDefault();
      e.stopPropagation();

      var isTop = card.classList.contains('drag-over-top');
      card.classList.remove('drag-over-top', 'drag-over-bottom');

      var parent = card.parentNode;
      if (!parent) return;
      if (isTop) {
        parent.insertBefore(draggedCard, card);
      } else {
        parent.insertBefore(draggedCard, card.nextSibling);
      }
      saveReorderedList(parent);
    });
  }

  function attachListDropTarget(listEl) {
    if (!listEl || listEl._dndAttached) return;
    listEl._dndAttached = true;

    listEl.addEventListener('dragover', function (e) {
      if (!draggedCard) return;
      if (draggedCard.dataset.provider !== listEl.dataset.provider) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    });

    listEl.addEventListener('drop', function (e) {
      if (!draggedCard) return;
      if (draggedCard.dataset.provider !== listEl.dataset.provider) return;
      e.preventDefault();
      if (e.target === listEl) {
        listEl.appendChild(draggedCard);
        saveReorderedList(listEl);
      }
    });
  }

  function saveReorderedList(listEl) {
    if (isAccountsFilterActive()) {
      note('warn', t('reorderBlockedByFilter'));
      return;
    }
    var cards = Array.prototype.slice.call(listEl.querySelectorAll('.card.draggable'));
    var names = cards.map(function (c) { return c.dataset.accountName; }).filter(Boolean);
    if (!names.length) return;

    // Optimistically update badges in the DOM
    cards.forEach(function (c, idx) {
      var pb = c.querySelector('.prio-badge');
      if (pb) {
        pb.textContent = '#' + (idx + 1);
        if (idx === 0) {
          pb.classList.add('prio-badge-top');
          pb.title = t('prioBadgeTopTitle');
        } else {
          pb.classList.remove('prio-badge-top');
          pb.title = t('prioBadgeOtherTitle', { rank: idx + 1 });
        }
      }
      var prioTag = c.querySelector('.card-prio-tag');
      if (prioTag) {
        var typeStr = c.dataset.accountType || '';
        prioTag.textContent = (typeStr ? typeStr + ' · ' : '') + 'prio ' + idx;
      }
      var prioBtn = c.querySelector('.btn-prio');
      if (prioBtn) prioBtn.textContent = 'prio ' + idx;
    });

    if (listEl.dataset.provider === 'agy') { agyReorder(names); return; }

    note('ok', t('reorderSaving'));
    apiCall('/agent-lb/api/accounts/reorder', 'POST', { order: names })
      .then(function (res) {
        if (res && res.ok) {
          note('ok', t('reorderSaved', { n: names.length }));
          poll();
        } else {
          note('error', t('reorderError', { error: res && res.error ? res.error : t('errUnknown') }));
          poll();
        }
      })
      .catch(function (e) {
        note('error', t('errGenericPrefix') + e.message);
        poll();
      });
  }

  function moveToTop(name, card) {
    if (isAccountsFilterActive()) {
      note('warn', t('reorderBlockedByFilter'));
      return;
    }
    var parent = card.parentNode;
    if (!parent) return;
    parent.insertBefore(card, parent.firstChild);
    saveReorderedList(parent);
  }

  function startInlineRename(currentName, nameRow, nameDisplay, card) {
    activeRenameAccount = currentName;
    nameRow.textContent = '';
    var form = el('form', 'card-rename-form');
    var input = el('input', 'card-rename-input');
    input.type = 'text';
    input.value = currentName;
    input.placeholder = currentLang === 'pl' ? 'Wpisz nową nazwę konta...' : 'Enter new account name...';
    input.required = true;

    var btnCopyInput = el('button', 'btn btn-xs btn-outline');
    btnCopyInput.type = 'button';
    btnCopyInput.title = t('btnCopyName');
    btnCopyInput.setAttribute('aria-label', btnCopyInput.title);
    btnCopyInput.appendChild(svgIcon('copy', 'ico-sm'));
    btnCopyInput.addEventListener('click', function (e) {
      e.stopPropagation();
      copyToClipboard(input.value || currentName, currentLang === 'pl' ? 'nazwa konta' : 'Account name');
      btnCopyInput.textContent = '';
      btnCopyInput.appendChild(svgIcon('check', 'ico-sm'));
      setTimeout(function () {
        btnCopyInput.textContent = '';
        btnCopyInput.appendChild(svgIcon('copy', 'ico-sm'));
      }, 1500);
    });

    var btnSave = el('button', 'btn btn-xs btn-accent');
    btnSave.type = 'submit';
    btnSave.title = currentLang === 'pl' ? 'Zapisz nową nazwę konta' : 'Save new account name';
    btnSave.appendChild(svgIcon('check', 'ico-sm'));
    btnSave.appendChild(document.createTextNode(currentLang === 'pl' ? 'Zapisz' : 'Save'));

    var btnCancel = el('button', 'btn btn-xs btn-outline');
    btnCancel.type = 'button';
    btnCancel.title = t('btnCancelRename');
    btnCancel.setAttribute('aria-label', btnCancel.title);
    btnCancel.appendChild(svgIcon('x', 'ico-sm'));

    form.appendChild(input);
    form.appendChild(btnCopyInput);
    form.appendChild(btnSave);
    form.appendChild(btnCancel);
    nameRow.appendChild(form);

    input.focus();
    input.select();

    function cancel() {
      activeRenameAccount = null;
      nameRow.textContent = '';
      nameRow.appendChild(nameDisplay);
    }

    btnCancel.addEventListener('click', function (e) {
      e.stopPropagation();
      cancel();
    });

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        cancel();
      }
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var val = input.value.trim();
      if (!val) {
        note('warn', currentLang === 'pl' ? 'Nazwa konta nie może być pusta' : 'Account name cannot be empty');
        input.focus();
        return;
      }
      if (val === currentName) {
        cancel();
        return;
      }
      btnSave.disabled = true;
      btnCancel.disabled = true;
      btnCopyInput.disabled = true;
      input.disabled = true;

      apiCall('/agent-lb/api/accounts/rename', 'POST', { oldName: currentName, newName: val })
        .then(function (res) {
          if (!res) {
            cancel();
            return;
          }
          if (res.ok) {
            activeRenameAccount = null;
            note('ok', (currentLang === 'pl' ? 'Zmieniono nazwę konta z "' : 'Renamed account from "') + currentName + (currentLang === 'pl' ? '" na "' : '" to "') + res.newName + '"');
            if (card) {
              card.dataset.accountName = res.newName;
            }
            nameRow.textContent = '';
            poll();
          } else {
            note('error', (currentLang === 'pl' ? 'Błąd zmiany nazwy: ' : 'Rename error: ') + (res.error || (currentLang === 'pl' ? 'nieznany błąd' : 'unknown error')));
            btnSave.disabled = false;
            btnCancel.disabled = false;
            btnCopyInput.disabled = false;
            input.disabled = false;
            input.focus();
          }
        })
        .catch(function (err) {
          note('error', (currentLang === 'pl' ? 'Błąd: ' : 'Error: ') + err.message);
          btnSave.disabled = false;
          btnCancel.disabled = false;
          btnCopyInput.disabled = false;
          input.disabled = false;
          input.focus();
        });
    });
  }

  function isPoolAccountAuthOrBlocked(a) {
    if (!a) return false;
    var le = a.lastError;
    var lt = a.lastTest;
    var entActive = Boolean(a.entitlementDeniedUntil && parseTs(a.entitlementDeniedUntil) > Date.now());
    var idVerActive = Boolean(a.identityVerificationUntil && parseTs(a.identityVerificationUntil) > Date.now());
    var unavail = String(a.unavailable || '').toLowerCase();
    var st = String(a.status || '').toLowerCase();
    var leReason = le && le.reason ? String(le.reason).toLowerCase() : '';
    var ltReason = lt && !lt.ok && lt.reason ? String(lt.reason).toLowerCase() : '';
    var authReasons = ['error', 'auth', 'unauthorized', 'entitlement', 'blocked', 'org_disabled', 'forbidden', 'forbidden-403', 'identity-verification'];
    if (a.deadRefreshToken) return true;
    if (authReasons.indexOf(st) !== -1 || authReasons.indexOf(unavail) !== -1) return true;
    if (entActive || idVerActive) return true;
    if (le && (le.status === 401 || le.status === 403 || le.code === 'org_disabled' || authReasons.indexOf(leReason) !== -1)) return true;
    if (le && typeof le.error === 'string' && /\b40[13]\b|org_disabled|organization.*disabled|entitlement/i.test(le.error)) return true;
    if (lt && !lt.ok && (lt.status === 401 || lt.status === 403 || authReasons.indexOf(ltReason) !== -1)) return true;
    return false;
  }

  function isPoolAccountLimit100(a) {
    if (!a || a.disabled) return false;
    var q = (a.quota && typeof a.quota === 'object') ? a.quota : a;
    var u5 = q.unified5h != null ? Number(q.unified5h) : (a.unified5h != null ? Number(a.unified5h) : NaN);
    var u7 = q.unified7d != null ? Number(q.unified7d) : (a.unified7d != null ? Number(a.unified7d) : NaN);
    var tLim = q.tokensLimit != null ? Number(q.tokensLimit) : (a.tokensLimit != null ? Number(a.tokensLimit) : NaN);
    var tRem = q.tokensRemaining != null ? Number(q.tokensRemaining) : (a.tokensRemaining != null ? Number(a.tokensRemaining) : NaN);
    return (
      a.unavailable === 'quota'
      || a.unavailable === 'spend-limit'
      || a.unavailable === 'exhausted'
      || a.unavailable === 'upstream-rejected'
      || a.unavailable === 'capped'
      || a.unavailable === 'advisor-capped'
      || (Number.isFinite(u5) && u5 >= 0.999)
      || (Number.isFinite(u7) && u7 >= 0.999)
      || (Number.isFinite(tLim) && tLim > 0 && Number.isFinite(tRem) && tRem === 0)
    );
  }

  function renderAccount(a, current, rankIndex) {
    var prov = (a.provider || 'anthropic').toLowerCase();
    var focusPrefix = prov + ':' + (a.name || a.id || '');
    var card = el('div', 'card draggable');
    card.draggable = true;
    card.dataset.accountName = a.name || '';
    card.dataset.provider = prov;
    card.dataset.accountType = a.type || '';

    var head = el('div', 'card-header');
    var titleGroup = el('div', 'card-title-group');

    // Bulk selection checkbox (survives 5s poll via window.__bulkSelectedTargets)
    var bulkChk = el('input', 'bulk-account-chk');
    bulkChk.type = 'checkbox';
    stampFocusId(bulkChk, focusPrefix + ':bulk');
    var acctTarget = a.id || a.name || '';
    bulkChk.dataset.accountTarget = acctTarget;
    bulkChk.dataset.accountName = a.name || '';
    bulkChk.dataset.provider = prov;
    bulkChk.setAttribute('aria-label', t('bulkSelectAccountLabel', { name: a.name || acctTarget }));
    if (typeof window !== 'undefined' && window.__bulkSelectedTargets && typeof window.__bulkSelectedTargets.has === 'function') {
      bulkChk.checked = window.__bulkSelectedTargets.has(acctTarget);
    }
    bulkChk.addEventListener('click', function (e) { e.stopPropagation(); });
    bulkChk.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    bulkChk.addEventListener('change', function (e) {
      e.stopPropagation();
      if (typeof emitDashboardHook === 'function') {
        emitDashboardHook('bulkSelection', {
          target: acctTarget,
          name: a.name || acctTarget,
          provider: prov,
          checked: !!bulkChk.checked,
        });
      }
    });
    titleGroup.appendChild(bulkChk);

    // Drag handle
    var dragHandle = el('span', 'drag-handle');
    dragHandle.appendChild(svgIcon('grip', 'ico-sm'));
    dragHandle.title = t('dragHandleTitle');
    titleGroup.appendChild(dragHandle);

    // Rank badge (#1, #2, #3...)
    var isViewerCard = typeof dashboardRole !== 'undefined' && dashboardRole === 'viewer';
    if (rankIndex != null) {
      var isTop = rankIndex === 0;
      var prioBadge = el('span', 'prio-badge' + (isTop ? ' prio-badge-top' : ''), '#' + (rankIndex + 1));
      if (!isViewerCard) {
        prioBadge.title = isTop
          ? t('prioBadgeTopTitle')
          : t('prioBadgeOtherTitle', { rank: rankIndex + 1 });
        if (!isTop) {
          prioBadge.classList.add('is-clickable');
          prioBadge.addEventListener('click', function (e) {
            e.stopPropagation();
            moveToTop(a.name, card);
          });
        }
      }
      titleGroup.appendChild(prioBadge);
    }

    // Subscription plan badge
    var planName = a.hasClaudeMax ? 'Claude Max' : (a.hasClaudePro || a.organizationType === 'claude_pro' ? 'Pro' : (a.planType ? (a.planType.toLowerCase() === 'plus' ? 'Plus' : a.planType.toUpperCase()) : (a.organizationType ? a.organizationType.replace(/_/g, ' ') : null)));
    if (planName) {
      titleGroup.appendChild(el('span', 'badge badge-plan', planName));
    }

    // Custom upstream provider badge (e.g. MWAPI / api.mwapi.dev)
    var upText = '';
    if (a.upstreamLabel || a.upstream) {
      upText = a.upstreamLabel || '';
      if (!upText && a.upstream) {
        try { upText = new URL(a.upstream).host; } catch (_u) { upText = a.upstream; }
      }
      if (upText) {
        var upBadge = el('span', 'badge badge-plan', upText);
        if (a.upstream) upBadge.title = a.upstream;
        titleGroup.appendChild(upBadge);
      }
    }

    // Explicit BYOK / Local badge for API-key and custom upstream accounts
    var acctTypeHeader = String(a.type || '').toLowerCase();
    var isApiKeyHeader = acctTypeHeader === 'api' || acctTypeHeader === 'apikey' || acctTypeHeader === 'api-key' || acctTypeHeader === 'api_key';
    var isCustomUpstreamHeader = Boolean(a.upstream || a.upstreamLabel || (a.preset && a.preset !== 'grok'));
    if (isApiKeyHeader || isCustomUpstreamHeader) {
      var sourceTokens = [a.upstream, a.upstreamLabel, a.preset].filter(Boolean).join(' ').toLowerCase();
      var isLocalEndpoint = Boolean(
        a.preset === 'ollama'
        || /\b(localhost|127\.0\.0\.1|0\.0\.0\.0|ollama|vllm|lmstudio|lm-studio|llama\.cpp|local)\b/.test(sourceTokens)
      );
      var sourceLabel = isLocalEndpoint ? t('badgeSourceLocal') : t('badgeSourceByok');
      var existingTagText = (upText || planName || '').toLowerCase();
      var hasExplicitTag = isLocalEndpoint
        ? existingTagText.indexOf('local') !== -1
        : existingTagText.indexOf('byok') !== -1;
      if (!hasExplicitTag) {
        var sourceBadge = el('span', 'badge badge-source', sourceLabel);
        sourceBadge.title = isLocalEndpoint ? t('badgeSourceLocalTitle') : t('badgeSourceByokTitle');
        titleGroup.appendChild(sourceBadge);
      }
    }

    if (a.name === current) {
      var isTopActive = rankIndex === 0;
      titleGroup.appendChild(el('span', 'badge current', isTopActive ? t('badgeActive') : t('badgeActiveRotation')));
    } else if (a.sessions > 0) {
      var inUseBadge = el('span', 'badge badge-healthy');
      inUseBadge.appendChild(statusDot('ok'));
      inUseBadge.appendChild(document.createTextNode(t('badgeInUseSessions', { n: a.sessions })));
      titleGroup.appendChild(inUseBadge);
    }
    var hasFailedTest = Boolean(a.lastTest && !a.lastTest.ok);
    var hasActiveError = Boolean(a.lastError && a.lastError.reason);
    var isUnavail = Boolean(a.unavailable || hasActiveError || hasFailedTest);

    if (a.disabled) {
      var badgeDisabled = el('span', 'badge bad');
      badgeDisabled.appendChild(statusDot('dim'));
      badgeDisabled.appendChild(document.createTextNode(t('badgeDisabled')));
      titleGroup.appendChild(badgeDisabled);
      card.classList.add('account-disabled');
    } else if (isUnavail) {
      var unavailKey = a.unavailable
        || (a.lastError ? a.lastError.reason : null)
        || (hasFailedTest ? (a.lastTest.reason || 'error') : null);
      var badgeText = UNAVAILABLE_TEXT[unavailKey] || unavailKey;
      var badgeClass = 'throttled';
      var badgeTone = 'alert';
      var cardClass = 'card-quota-exhausted';

      if (unavailKey === 'identity-verification') {
        badgeText = currentLang === 'pl' ? 'Wymagana weryfikacja SMS' : 'SMS Verification Required';
        badgeClass = 'error';
        badgeTone = 'bad';
        cardClass = 'card-unhealthy';
      } else if (unavailKey === 'entitlement' || unavailKey === 'org_disabled' || unavailKey === 'blocked') {
        badgeText = currentLang === 'pl' ? 'Blokada organizacji (OAuth 403)' : 'Org Block (OAuth 403)';
        badgeClass = 'error';
        badgeTone = 'bad';
        cardClass = 'card-unhealthy';
      } else if (unavailKey === 'auth' || unavailKey === 'unauthorized' || unavailKey === 'forbidden' || unavailKey === 'forbidden-403') {
        badgeText = currentLang === 'pl' ? 'Błąd autoryzacji (401/403)' : 'Auth Error (401/403)';
        badgeClass = 'error';
        badgeTone = 'bad';
        cardClass = 'card-unhealthy';
      } else if (unavailKey === 'circuit-breaker') {
        badgeText = t('badgeUnavailCb');
        badgeClass = 'error';
        badgeTone = 'bad';
        cardClass = 'card-unhealthy';
      } else if (unavailKey === 'overloaded') {
        badgeText = currentLang === 'pl' ? 'Przeciążenie upstream (503)' : 'Upstream Overloaded (503)';
        badgeClass = 'throttled';
        badgeTone = 'alert';
        cardClass = 'card-quota-exhausted';
      } else if (unavailKey === 'error' || a.status === 'error' || unavailKey === 'server_error' || (typeof unavailKey === 'string' && unavailKey.startsWith('http_'))) {
        badgeText = currentLang === 'pl' ? 'Błąd konta / upstream' : 'Account / Upstream Error';
        badgeClass = 'error';
        badgeTone = 'bad';
        cardClass = 'card-unhealthy';
      } else if (unavailKey === 'quota' || unavailKey === 'upstream-rejected' || unavailKey === 'exhausted') {
        badgeText = currentLang === 'pl' ? 'Quota 100% (Wyczerpany)' : 'Quota 100% (Exhausted)';
        badgeClass = 'throttled';
        badgeTone = 'warn';
        cardClass = 'card-quota-exhausted';
      } else if (unavailKey === 'throttled' || unavailKey === 'rate-limit') {
        var rlHoldSec = a.rateLimitedUntil ? Math.max(0, Math.round((parseTs(a.rateLimitedUntil) - Date.now()) / 1000)) : 0;
        badgeText = rlHoldSec > 0 ? t('badgeUnavailRateLimitIn', { time: fmtIn(rlHoldSec) }) : t('badgeUnavailRateLimit429');
        badgeClass = 'throttled';
        badgeTone = 'warn';
        cardClass = 'card-quota-exhausted';
      } else if (unavailKey === 'capped' || unavailKey === 'advisor-capped') {
        badgeText = currentLang === 'pl' ? 'Przekroczono limit użycia' : 'Usage limit capped';
        badgeClass = 'throttled';
        badgeTone = 'warn';
        cardClass = 'card-quota-exhausted';
      }

      var unavailBadge = el('span', 'badge ' + badgeClass);
      unavailBadge.appendChild(badgeTone === 'alert' ? svgIcon('alert', 'ico-sm') : statusDot(badgeTone));
      unavailBadge.appendChild(document.createTextNode(badgeText));
      unavailBadge.title = 'Status: ' + (UNAVAILABLE_TEXT[unavailKey] || unavailKey);
      titleGroup.appendChild(unavailBadge);
      card.classList.add(cardClass);
    } else {
      // Fully healthy and operational account
      var healthyBadge = el('span', 'badge badge-healthy');
      healthyBadge.appendChild(statusDot('ok'));
      healthyBadge.appendChild(document.createTextNode(t('badgeHealthy')));
      healthyBadge.title = t('badgeHealthyTitle');
      titleGroup.appendChild(healthyBadge);
      card.classList.add('card-healthy');
    }

    if (a.circuitBreaker && (a.circuitBreaker.state === 'open' || a.circuitBreaker.state === 'half-open' || a.circuitBreaker.state === 'half_open')) {
      var cbOpen = a.circuitBreaker.state === 'open';
      titleGroup.appendChild(el('span', 'badge ' + (cbOpen ? 'v23-badge-cb-open' : 'v23-badge-cb-half'), cbOpen ? t('badgeCbOpen') : t('badgeCbHalfOpen')));
    }
    if (a.drain && a.drain.draining) {
      var isPreQuota = a.drain.mode === 'pre-quota';
      var drainBadge = el('span', 'badge v23-badge-drain', isPreQuota ? t('badgeDrainingPreQuota') : t('badgeDrainingManual'));
      if (a.drain.reason) drainBadge.title = a.drain.reason;
      titleGroup.appendChild(drainBadge);
    }
    if (a.latency && typeof a.latency.ttftP95Ms === 'number' && a.latency.ttftP95Ms > 0) {
      titleGroup.appendChild(el('span', 'badge v23-badge-latency', t('badgeLatencyTtft', { ms: Math.round(a.latency.ttftP95Ms) })));
    }

    head.appendChild(titleGroup);

    // Action buttons group (right aligned in header)
    var acts = el('div', 'card-actions');

    // Unified Test & Quota Refresh button
    var quickTestBusy = typeof isQuickAccountTestRunning === 'function' && isQuickAccountTestRunning(a.name);
    var btnQuickTest = el('button', 'btn btn-xs btn-outline');
    btnQuickTest.type = 'button';
    stampFocusId(btnQuickTest, focusPrefix + ':test');
    if (quickTestBusy) {
      btnQuickTest.disabled = true;
      btnQuickTest.setAttribute('aria-busy', 'true');
      btnQuickTest.appendChild(svgIcon('clock', 'ico-sm'));
      btnQuickTest.appendChild(document.createTextNode('...'));
      btnQuickTest.title = currentLang === 'pl' ? 'Odświeżanie sald i testowanie konta…' : 'Refreshing quotas and testing account…';
    } else if (a.lastTest) {
      btnQuickTest.setAttribute('aria-busy', 'false');
      if (a.lastTest.ok) {
        btnQuickTest.appendChild(statusDot('ok'));
        btnQuickTest.appendChild(document.createTextNode(a.lastTest.durationMs ? a.lastTest.durationMs + 'ms' : 'OK'));
        btnQuickTest.title = (currentLang === 'pl' ? 'Ostatni test: SUKCES (' : 'Last test: SUCCESS (') + (a.lastTest.durationMs || 0) + (currentLang === 'pl' ? 'ms). Kliknij, aby odświeżyć salda i przetestować ponownie.' : 'ms). Click to refresh quotas and test again.');
        btnQuickTest.classList.remove('btn-test-bad');
        btnQuickTest.classList.add('btn-test-ok');
      } else {
        btnQuickTest.appendChild(statusDot('bad'));
        btnQuickTest.appendChild(document.createTextNode(currentLang === 'pl' ? 'Błąd' : 'Error'));
        btnQuickTest.title = (currentLang === 'pl' ? 'Ostatni test: BŁĄD (' : 'Last test: ERROR (') + (a.lastTest.status || a.lastTest.error || '') + (currentLang === 'pl' ? '). Kliknij, aby odświeżyć salda i przetestować ponownie.' : '). Click to refresh quotas and test again.');
        btnQuickTest.classList.remove('btn-test-ok');
        btnQuickTest.classList.add('btn-test-bad');
      }
    } else {
      btnQuickTest.setAttribute('aria-busy', 'false');
      btnQuickTest.appendChild(svgIcon('zap', 'ico-sm'));
      btnQuickTest.appendChild(document.createTextNode(t('btnQuickTest')));
      btnQuickTest.title = currentLang === 'pl' ? 'Odśwież salda i limity oraz przetestuj to konto zapytaniem próbnym' : 'Refresh quotas and balances and test this account with a probe query';
    }
    btnQuickTest.addEventListener('click', function (e) {
      e.stopPropagation();
      runQuickAccountTest(a.name, (a.preset === 'grok' ? 'grok' : prov), btnQuickTest, a.defaultModel || '');
    });
    if (!a.restrictedAccess) acts.appendChild(btnQuickTest);

    if (rankIndex > 0 && !a.disabled) {
      var btnMoveTop = el('button', 'btn btn-xs btn-accent', t('btnMoveTop'));
      btnMoveTop.type = 'button';
      stampFocusId(btnMoveTop, focusPrefix + ':top');
      btnMoveTop.title = t('btnMoveTopTitle');
      btnMoveTop.addEventListener('click', function (e) {
        e.stopPropagation();
        moveToTop(a.name, card);
      });
      acts.appendChild(btnMoveTop);
    }

    var isAdminCard = typeof dashboardRole === 'undefined' || dashboardRole === 'admin';
    var moreBody = el('div', 'card-more-body');
    if (typeof moreBody.setAttribute === 'function') moreBody.setAttribute('role', 'menu');

    if (isApiKeyHeader && !isViewerCard && isAdminCard && typeof openEditApiKeyModal === 'function') {
      var btnEditApi = el('button', 'btn btn-xs');
      btnEditApi.type = 'button';
      stampFocusId(btnEditApi, focusPrefix + ':edit');
      btnEditApi.appendChild(svgIcon('edit', 'ico-sm'));
      btnEditApi.appendChild(document.createTextNode(t('btnEditAccount')));
      btnEditApi.title = t('btnEditAccountTitle');
      btnEditApi.setAttribute('aria-label', t('btnEditAccountTitle') + ': ' + (a.name || ''));
      btnEditApi.addEventListener('click', function (e) {
        e.stopPropagation();
        openEditApiKeyModal(a, btnEditApi);
      });
      acts.appendChild(btnEditApi);
    }

    if (a.type === 'oauth' && !isViewerCard && isAdminCard) {
      var isErr = a.status === 'error' || a.unavailable === 'error' || isPoolAccountAuthOrBlocked(a);
      if (isErr) {
        var btnRelogin = el('button', 'btn btn-xs btn-accent');
        btnRelogin.type = 'button';
        stampFocusId(btnRelogin, focusPrefix + ':relogin');
        btnRelogin.appendChild(svgIcon('lock', 'ico-sm'));
        btnRelogin.appendChild(document.createTextNode(t('btnRelogin')));
        btnRelogin.title = (currentLang === 'pl' ? 'Odnów sesję przez ' : 'Renew session via ') + (prov === 'codex' ? 'OpenAI Codex' : (prov === 'grok' ? 'Grok' : 'Claude')) + ' OAuth';
        btnRelogin.addEventListener('click', function () { startReLogin(a.name, a.priority, a.provider, { deadRefreshToken: !!a.deadRefreshToken }); });
        acts.appendChild(btnRelogin);
      } else {
        var btnReloginMenu = el('button', 'btn btn-xs');
        btnReloginMenu.type = 'button';
        stampFocusId(btnReloginMenu, focusPrefix + ':relogin');
        btnReloginMenu.appendChild(svgIcon('lock', 'ico-sm'));
        btnReloginMenu.appendChild(document.createTextNode(t('btnRelogin')));
        btnReloginMenu.title = currentLang === 'pl' ? 'Zaloguj ponownie konto przez OAuth' : 'Re-login account via OAuth';
        btnReloginMenu.setAttribute('aria-label', btnReloginMenu.title);
        if (typeof btnReloginMenu.setAttribute === 'function') btnReloginMenu.setAttribute('role', 'menuitem');
        btnReloginMenu.addEventListener('click', function (e) {
          e.stopPropagation();
          startReLogin(a.name, a.priority, a.provider, { deadRefreshToken: !!a.deadRefreshToken });
        });
        moreBody.appendChild(btnReloginMenu);
      }
    }

    var btnToggle = el('button', 'btn-icon');
    btnToggle.type = 'button';
    stampFocusId(btnToggle, focusPrefix + ':toggle');
    btnToggle.appendChild(svgIcon(a.disabled ? 'play' : 'pause', 'ico-sm'));
    btnToggle.title = a.disabled ? t('btnEnable') : t('btnDisable');
    btnToggle.setAttribute('aria-label', btnToggle.title);
    btnToggle.addEventListener('click', function () { doToggleDisabled(a.name, !!a.disabled, btnToggle); });
    acts.appendChild(btnToggle);

    if (!isViewerCard && a.hasBackendQuota) {
      var btnProbeQuota = el('button', 'btn btn-xs');
      btnProbeQuota.type = 'button';
      stampFocusId(btnProbeQuota, focusPrefix + ':probe');
      btnProbeQuota.appendChild(svgIcon('activity', 'ico-sm'));
      btnProbeQuota.appendChild(document.createTextNode(t('badgeCheckQuota')));
      btnProbeQuota.title = t('badgeCheckQuota');
      if (typeof btnProbeQuota.setAttribute === 'function') btnProbeQuota.setAttribute('role', 'menuitem');
      btnProbeQuota.addEventListener('click', function (e) {
        e.stopPropagation();
        doProbeAccountQuota(a.id || a.name, a.name, btnProbeQuota);
      });
      moreBody.appendChild(btnProbeQuota);
    }

    if (!isViewerCard && a.quotaUrl && /^https:\/\//i.test(a.quotaUrl)) {
      var resolvedQuotaUrl = a.quotaUrl.replace(/^https:\/\/api\.mwapi\.dev\/reseller\/?$/i, 'https://api.mwapi.dev/usage');
      var quotaLink = el('a', 'btn btn-xs');
      stampFocusId(quotaLink, focusPrefix + ':portal');
      quotaLink.appendChild(svgIcon('external', 'ico-sm'));
      quotaLink.appendChild(document.createTextNode(a.hasBackendQuota ? t('btnOpenQuotaPortal') : t('badgeCheckQuota')));
      quotaLink.href = resolvedQuotaUrl;
      quotaLink.target = '_blank';
      quotaLink.rel = 'noopener noreferrer';
      quotaLink.title = resolvedQuotaUrl;
      if (typeof quotaLink.setAttribute === 'function') quotaLink.setAttribute('role', 'menuitem');
      quotaLink.addEventListener('click', function (e) { e.stopPropagation(); });
      moreBody.appendChild(quotaLink);
    }

    if (!isViewerCard && isAdminCard && a.id && typeof openAccountAccessModal === 'function') {
      var btnAccess = el('button', 'btn btn-xs');
      btnAccess.type = 'button';
      stampFocusId(btnAccess, focusPrefix + ':access');
      btnAccess.appendChild(svgIcon('lock', 'ico-sm'));
      btnAccess.appendChild(document.createTextNode(t('accountAccessTitle')));
      btnAccess.setAttribute('role', 'menuitem');
      btnAccess.addEventListener('click', function (e) {
        e.stopPropagation();
        openAccountAccessModal(a, btnAccess);
      });
      moreBody.appendChild(btnAccess);
    }

    if (!isViewerCard && isAdminCard && !a.restrictedAccess) {
      var btnExport = el('button', 'btn btn-xs');
      btnExport.type = 'button';
      stampFocusId(btnExport, focusPrefix + ':export');
      btnExport.appendChild(svgIcon('save', 'ico-sm'));
      btnExport.appendChild(document.createTextNode(t('agyExportLabel')));
      btnExport.title = t('btnExport');
      btnExport.setAttribute('aria-label', btnExport.title);
      if (typeof btnExport.setAttribute === 'function') btnExport.setAttribute('role', 'menuitem');
      btnExport.addEventListener('click', function (e) {
        e.stopPropagation();
        doExportAccount(a.name);
      });
      moreBody.appendChild(btnExport);
    }

    if (!isViewerCard && isAdminCard) {
      var btnDel = el('button', 'btn btn-xs btn-icon-del');
      btnDel.type = 'button';
      stampFocusId(btnDel, focusPrefix + ':delete');
      btnDel.appendChild(svgIcon('trash', 'ico-sm'));
      btnDel.appendChild(document.createTextNode(t('agyRemoveLabel')));
      btnDel.title = t('btnDelete');
      btnDel.setAttribute('aria-label', btnDel.title);
      if (typeof btnDel.setAttribute === 'function') btnDel.setAttribute('role', 'menuitem');
      btnDel.addEventListener('click', function (e) {
        e.stopPropagation();
        doRemoveAccount(a.id || a.name, a.name, btnDel);
      });
      moreBody.appendChild(btnDel);
    }

    if (!isViewerCard && moreBody.children && moreBody.children.length > 0) {
      var moreDetails = el('details', 'card-more-menu');
      if (typeof moreDetails.setAttribute === 'function') {
        moreDetails.setAttribute('data-details-id', focusPrefix + ':more');
      }
      var moreSummary = el('summary', 'btn btn-xs card-more-summary');
      stampFocusId(moreSummary, focusPrefix + ':more-summary');
      moreSummary.title = t('cardMoreMenuTitle');
      if (typeof moreSummary.setAttribute === 'function') {
        moreSummary.setAttribute('aria-label', t('cardMoreMenuTitle'));
      }
      moreSummary.appendChild(svgIcon('chevron-down', 'ico-sm'));
      moreSummary.appendChild(document.createTextNode(t('cardMoreBtn')));
      moreDetails.appendChild(moreSummary);
      moreDetails.appendChild(moreBody);
      acts.appendChild(moreDetails);
    }

    head.appendChild(acts);
    card.appendChild(head);
    if (isViewerCard) {
      card.draggable = false;
    } else {
      attachCardDragListeners(card);
    }

    // Account name row (dedicated row with inline edit capability)
    var nameRow = el('div', 'card-name-row');
    var nameDisplay = el('div', 'card-name-display');
    var nameText = el('button', 'card-name-text account-details-trigger', a.name || (currentLang === 'pl' ? '(bez nazwy)' : '(unnamed)'));
    nameText.type = 'button';
    stampFocusId(nameText, focusPrefix + ':details');
    if (isViewerCard) {
      nameText.disabled = true;
    } else {
      nameText.title = currentLang === 'pl' ? 'Otwórz szczegóły konta' : 'Open account details';
      nameText.setAttribute('aria-haspopup', 'dialog');
      nameText.addEventListener('click', function (e) {
        e.stopPropagation();
        accountDetails.open(prov, a.id || a.name, nameText);
      });
    }
    nameDisplay.appendChild(nameText);

    if (a.name && !isViewerCard) {
      var btnCopy = el('button', 'btn-rename btn-copy-name');
      btnCopy.type = 'button';
      stampFocusId(btnCopy, focusPrefix + ':copy');
      btnCopy.appendChild(svgIcon('copy', 'ico-sm'));
      btnCopy.title = t('btnCopyName');
      btnCopy.setAttribute('aria-label', t('btnCopyName') + ' ' + a.name);
      btnCopy.addEventListener('click', function (e) {
        e.stopPropagation();
        copyToClipboard(a.name, currentLang === 'pl' ? 'nazwa konta' : 'Account name');
        btnCopy.textContent = '';
        btnCopy.appendChild(svgIcon('check', 'ico-sm'));
        setTimeout(function () {
          btnCopy.textContent = '';
          btnCopy.appendChild(svgIcon('copy', 'ico-sm'));
        }, 1500);
      });
      nameDisplay.appendChild(btnCopy);

      var btnRename = el('button', 'btn-rename');
      btnRename.type = 'button';
      stampFocusId(btnRename, focusPrefix + ':rename');
      btnRename.appendChild(svgIcon('edit', 'ico-sm'));
      btnRename.title = t('renameAccount');
      btnRename.setAttribute('aria-label', t('renameAccount') + ' ' + a.name);
      btnRename.addEventListener('click', function (e) {
        e.stopPropagation();
        startInlineRename(a.name, nameRow, nameDisplay, card);
      });
      nameDisplay.appendChild(btnRename);
    }
    nameRow.appendChild(nameDisplay);
    card.appendChild(nameRow);

    if (!isViewerCard) bindAccountDetailsCard(card, nameText, prov, a.id || a.name);

    // Body: quota rows
    var qBody = el('div', 'card-body');
    var q = a.quota || {};
    if (q.unified5h != null || q.unified7d != null) {
      if (q.unified5h != null) qBody.appendChild(quotaRow(t('quotaSession'), q.unified5h, q.unified5hReset));
      if (q.unified7d != null) qBody.appendChild(quotaRow(t('quotaWeekly'), q.unified7d, q.unified7dReset));
      scopedWeeklyRows(q).forEach(function (r) { qBody.appendChild(quotaRow(r.label, r.utilization, r.resetAt)); });
    } else if (q.tokensLimit != null && q.tokensRemaining != null) {
      qBody.appendChild(quotaRow(t('quotaTokens'), 1 - q.tokensRemaining / q.tokensLimit, q.resetsAt));
    } else if (q.backend && q.backend.text) {
      var bLbl = q.backend.label === 'Balance' ? t('quotaBalanceLabel') : (q.backend.label || t('quotaSpendLabel'));
      qBody.appendChild(spendQuotaRow(bLbl, q.backend.utilization, q.backend.text));
    } else {
      qBody.appendChild(el('div', 'usage', t('quotaUnknown')));
    }

    // Saldo / Spend quota bar if limits exist
    if (q.spend && q.spend.limitMinor != null && q.spend.limitMinor > 0) {
      var sp = q.spend;
      var ratio = (sp.usedMinor || 0) / sp.limitMinor;
      var usedStr = fmtMoneyVal(sp.usedMinor || 0, sp.currency, sp.exponent);
      var limitStr = fmtMoneyVal(sp.limitMinor, sp.currency, sp.exponent);
      var remMinor = Math.max(0, sp.limitMinor - (sp.usedMinor || 0));
      var remStr = fmtMoneyVal(remMinor, sp.currency, sp.exponent);
      qBody.appendChild(spendQuotaRow(
        t('quotaSpendLabel'),
        ratio,
        t('quotaSpendDetail', { pct: Math.round(ratio * 100), used: usedStr, limit: limitStr, rem: remStr })
      ));
    }
    card.appendChild(qBody);

    var activeError = (a.lastError && a.lastError.error) ? a.lastError : (hasFailedTest && a.lastTest.error ? a.lastTest : null);
    if (activeError && activeError.error) {
      var isWarn = activeError.reason === 'rate-limit' || activeError.reason === 'throttled';
      var errDiv = el('div', 'card-error-box ' + (isWarn ? 'is-warn' : 'is-bad'));
      errDiv.appendChild(svgIcon(isWarn ? 'clock' : 'alert', 'ico-sm'));
      errDiv.appendChild(el('span', '', activeError.error));
      card.appendChild(errDiv);
    }

    // Footer meta
    var meta = el('div', 'card-meta');
    function metaItem(cls, iconName, text) {
      var item = el('span', 'card-meta-item' + (cls ? ' ' + cls : ''));
      item.appendChild(svgIcon(iconName, 'ico-sm'));
      item.appendChild(document.createTextNode(text));
      return item;
    }

    var acctType = String(a.type || '').toLowerCase();
    var isApiKeyAcct = acctType === 'api' || acctType === 'apikey' || acctType === 'api-key' || acctType === 'api_key';

    // Saldo text if no limit progress bar
    if (q.spend && !(q.spend.limitMinor != null && q.spend.limitMinor > 0)) {
      var sp2 = q.spend;
      var usedVal = sp2.usedMinor ? fmtMoneyVal(sp2.usedMinor, sp2.currency, sp2.exponent) : null;
      if (sp2.disabledReason === 'out_of_credits') {
        meta.appendChild(metaItem('bad', 'alert', currentLang === 'pl' ? 'Brak środków' : 'Out of credits'));
      } else if (sp2.disabledReason) {
        meta.appendChild(metaItem('warn', 'alert', sp2.disabledReason));
      } else if (sp2.enabled) {
        meta.appendChild(metaItem('ok', 'credit-card', t('cardExtraOk') + (usedVal ? ' · ' + usedVal : '')));
      } else if (planName) {
        meta.appendChild(metaItem('', 'credit-card', planName + (usedVal ? ' · ' + usedVal : '')));
      } else {
        meta.appendChild(metaItem('', 'credit-card', (currentLang === 'pl' ? 'Nielimitowany' : 'Unlimited') + (usedVal ? ' · ' + usedVal : '')));
      }
    } else if (q.backend && (q.backend.text || q.backend.label)) {
      var bMetaLbl = q.backend.label === 'Balance' ? t('quotaBalanceLabel') : (q.backend.label || t('quotaSpendLabel'));
      meta.appendChild(metaItem('', 'credit-card', bMetaLbl + ': ' + q.backend.text));
    } else if (isApiKeyAcct) {
      var apiKeyLabel = upText
        ? t('cardApiKeyProviderLabel', { name: upText })
        : (prov === 'codex' ? t('cardApiKeyCodexLabel') : t('cardApiKeyLabel'));
      meta.appendChild(metaItem('', 'credit-card', apiKeyLabel));
    }

    // Codex Reset Credits (OAuth Codex accounts only; never BYOK/API accounts)
    if (prov === 'codex' && acctType === 'oauth' && !a.upstream && !a.preset) {
      var rc = q.resetCredits;
      var rcAvail = rc && typeof rc.available === 'number' ? rc.available : 0;
      if (rcAvail > 0) {
        var rcSpan = el('span', 'card-meta-item ok');
        var expStr = rc.nearestExpiresAt ? ' (' + fmtAgo(rc.nearestExpiresAt) + ')' : '';
        rcSpan.appendChild(svgIcon('zap', 'ico-sm'));
        rcSpan.appendChild(el('span', '', t('cardReset5hLabel', { n: rcAvail }) + expStr + ' '));
        var btnReset = el('button', 'btn-xs btn-accent btn-reset-mini');
        btnReset.type = 'button';
        stampFocusId(btnReset, focusPrefix + ':reset');
        btnReset.appendChild(svgIcon('refresh', 'ico-sm'));
        btnReset.appendChild(document.createTextNode(t('btnResetCredit')));
        btnReset.title = currentLang === 'pl' ? 'Zużyj kredyt resetu OpenAI i natychmiast wyzeruj limit 5h' : 'Consume OpenAI reset credit and immediately clear 5h limit';
        btnReset.addEventListener('click', function () { doConsumeResetCredit(a.name, btnReset); });
        rcSpan.appendChild(btnReset);
        meta.appendChild(rcSpan);
      } else {
        meta.appendChild(metaItem('dim', 'zap', t('cardReset5hLabel', { n: 0 })));
      }
    }

    // Token status
    if (a.type === 'oauth' && !isViewerCard && isAdminCard) {
      var tokenParts = [];
      if (a.expiresAt) {
        var msLeft = a.expiresAt - Date.now();
        var daysLeft = Math.round(msLeft / 86400000);
        if (daysLeft > 1) tokenParts.push(t('cardTokenDays', { d: daysLeft }));
        else if (msLeft > 0) tokenParts.push(t('cardTokenUnder24h'));
        else tokenParts.push(currentLang === 'pl' ? 'Wygasł' : 'Expired');
      }
      if (a.hasRefreshToken) tokenParts.push(t('cardTokenRefreshOk'));
      if (tokenParts.length) {
        meta.appendChild(metaItem('', 'key', tokenParts.join(' · ')));
      }
    }

    if (a.circuitBreakerUntil && parseTs(a.circuitBreakerUntil) > Date.now()) {
      var cbSec = (parseTs(a.circuitBreakerUntil) - Date.now()) / 1000;
      meta.appendChild(metaItem('bad', 'zap', t('cardCbCooldown', { time: fmtIn(cbSec) })));
    }

    if (a.identityVerificationUntil && parseTs(a.identityVerificationUntil) > Date.now()) {
      var idSec = (parseTs(a.identityVerificationUntil) - Date.now()) / 1000;
      meta.appendChild(metaItem('bad', 'alert', t('cardVerifyCooldown', { time: fmtIn(idSec) })));
    } else if (a.entitlementDeniedUntil && parseTs(a.entitlementDeniedUntil) > Date.now()) {
      var entSec = (parseTs(a.entitlementDeniedUntil) - Date.now()) / 1000;
      meta.appendChild(metaItem('warn', 'clock', t('cardEntitlementCooldown', { time: fmtIn(entSec) })));
    } else if (a.rateLimitedUntil && parseTs(a.rateLimitedUntil) > Date.now()) {
      var rlSec = (parseTs(a.rateLimitedUntil) - Date.now()) / 1000;
      meta.appendChild(metaItem('warn', 'clock', t('cardRateLimitHold', { time: fmtIn(rlSec) })));
    }

    if (a.sessions) {
      var sessLabel = a.sessions === 1 ? t('cardSessionsOne') : t('cardSessionsMany', { n: a.sessions });
      meta.appendChild(metaItem('', 'server', sessLabel));
      meta.appendChild(metaItem('ok', 'zap', t('cardSessionsCache', { label: sessLabel })));
    }

    // Usage & request counts (pushed to right, interactive inspect modal)
    var u = a.usage || {};
    var last = u.lastUsed ? ' · ' + fmtAgo(u.lastUsed) : '';
    var usageBtn = el('button', 'btn btn-xs card-meta-item btn-usage-chip ml-auto');
    usageBtn.type = 'button';
    stampFocusId(usageBtn, focusPrefix + ':usage');
    usageBtn.appendChild(svgIcon('bar-chart', 'ico-sm'));
    usageBtn.appendChild(document.createTextNode(t('cardUsageChip', { req: u.totalRequests || 0, tok: fmtNum(accountTokens(u)) }) + last));
    usageBtn.title = currentLang === 'pl'
      ? 'Kliknij, aby sprawdzić KTO i NA CO zużył limity tego konta'
      : 'Click to inspect WHO and WHAT spent limits on this account';
    usageBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      openAccountUsageModal(a);
    });
    meta.appendChild(usageBtn);

    card.appendChild(meta);

    var isAuthBlocked = isPoolAccountAuthOrBlocked(a);
    var isLimit100 = isPoolAccountLimit100(a);
    var isHealthyFilter = !a.disabled && !isAuthBlocked && !isLimit100 && !a.unavailable && !(a.lastError && a.lastError.reason) && !(a.lastTest && !a.lastTest.ok);
    var filterFlags = [];
    if (a.disabled) {
      filterFlags.push('disabled');
    } else {
      if (isAuthBlocked) filterFlags.push('expired');
      if (isLimit100) filterFlags.push('limit');
      if (isHealthyFilter) filterFlags.push('healthy');
    }
    var filterText = [
      a.name,
      a.email,
      a.upstreamLabel,
      a.upstream,
      a.preset,
      a.vpnRegion,
      a.egress && a.egress.country,
      a.egress && a.egress.region,
      prov === 'anthropic' ? 'claude anthropic' : prov,
      planName,
    ].filter(Boolean).join(' ').toLowerCase().replace(/\s+/g, ' ').trim();
    stampFilterAttrs(card, filterText, filterFlags.join(' '));

    return card;
  }

  function renderClients(clients) {
    var wrap = document.getElementById('clientsWrap');
    if (!wrap) return;
    var names = Object.keys(clients || {});
    if (!names.length) { wrap.style.display = 'none'; return; }
    wrap.style.display = '';
    names.sort(function (a, b) {
      var ca = clients[a], cb = clients[b];
      return ((cb.inputTokens || 0) + (cb.outputTokens || 0)) - ((ca.inputTokens || 0) + (ca.outputTokens || 0));
    });
    var table = document.getElementById('clients');
    if (!table) return;
    table.textContent = '';
    var hr = el('tr');
    [
      t('inspectorColClient'),
      t('thRequests'),
      t('colWebSockets'),
      t('colInputTok'),
      t('colOutputTok'),
      t('colLastUsed'),
    ].forEach(function (h, i) {
      hr.appendChild(el('th', i ? 'num' : '', h));
    });
    table.appendChild(hr);
    names.forEach(function (n) {
      var c = clients[n];
      var tr = el('tr');
      tr.appendChild(el('td', '', n));
      tr.appendChild(el('td', 'num', fmtNum(c.requests)));
      tr.appendChild(el('td', 'num', fmtNum(c.connections || 0)));
      tr.appendChild(el('td', 'num', fmtNum(c.inputTokens)));
      tr.appendChild(el('td', 'num', fmtNum(c.outputTokens)));
      tr.appendChild(el('td', 'num', c.lastUsed ? fmtAgo(c.lastUsed) : '—'));
      table.appendChild(tr);
    });
  }

  // Header cells that re-sort in place. The sort is state, not a re-fetch, so
  // it survives the 5s poll: re-rendering re-reads sortState below.
  function addSortableHeader(tr, table, label, key, numeric) {
    var th = el('th', (numeric ? 'num ' : '') + 'sortable', label + (sortState[table].key === key ? (sortState[table].dir === 'asc' ? ' ▲' : ' ▼') : ''));
    th.addEventListener('click', function () {
      var st = sortState[table];
      if (st.key === key) st.dir = st.dir === 'asc' ? 'desc' : 'asc';
      else { st.key = key; st.dir = numeric ? 'desc' : 'asc'; }
      if (lastStatus) render(lastStatus);
    });
    tr.appendChild(th);
  }

  var SESSION_COLUMNS = [
    { key: 'id', labelKey: 'thSession' },
    { key: 'client', labelKey: 'inspectorColClient' },
    { key: 'project', labelKey: 'thProject' },
    { key: 'accounts', labelKey: 'colAccounts' },
    { key: 'requests', labelKey: 'thRequests', num: true },
    { key: 'cacheRead', labelKey: 'colCacheRead', num: true },
    { key: 'cacheCreation', labelKey: 'colCacheWrite', num: true },
    { key: 'input', labelKey: 'colInputTok', num: true },
    { key: 'output', labelKey: 'colOutputTok', num: true },
    { key: 'context', labelKey: 'colContext', num: true },
    { key: 'lastSeen', labelKey: 'colLastUsed', num: true },
  ];

  var sessionPage = 0;
  var sessionPageSize = 100;
  function renderSessions(sessions) {
    var wrap = document.getElementById('sessionsWrap');
    // Absent unless proxy.sessionDetail is on — the aggregate counts in the
    // summary line stay either way.
    if (!sessions || !sessions.items) { wrap.style.display = 'none'; return; }
    wrap.style.display = '';

    var all = sessionRows(sessions);
    var projectSel = document.getElementById('fProject');
    var clientSel = document.getElementById('fClient');
    fillFilter(projectSel, uniqSorted(all.map(function (r) { return r.project; })), sessionFilters.project);
    fillFilter(clientSel, uniqSorted(all.map(function (r) { return r.client; })), sessionFilters.client);
    sessionFilters.project = projectSel.value;
    sessionFilters.client = clientSel.value;

    var rows = sortRows(filterSessionRows(all, sessionFilters), sortState.sessions.key, sortState.sessions.dir);
    sessionPage = Math.max(0, Math.min(sessionPage, Math.ceil(rows.length / sessionPageSize) - 1));
    var offset = sessionPage * sessionPageSize;
    var count = document.getElementById('sessionCount');
    count.textContent = (rows.length ? offset + 1 : 0) + '–' + Math.min(offset + sessionPageSize, rows.length) + ' / ' + rows.length + ' (' + all.length + ') ';
    [{ label: '←', step: -1 }, { label: '→', step: 1 }].forEach(function (nav) {
      var btn = el('button', '', nav.label);
      btn.type = 'button';
      var navAria = typeof t === 'function' ? t(nav.step < 0 ? 'btnPrevPage' : 'btnNextPage') : (nav.step < 0 ? 'Previous page' : 'Next page');
      btn.title = navAria;
      if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-label', navAria);
      btn.disabled = nav.step < 0 ? sessionPage === 0 : offset + sessionPageSize >= rows.length;
      btn.addEventListener('click', function () { sessionPage += nav.step; renderSessions(lastStatus.sessions); });
      count.appendChild(btn);
    });
    rows = rows.slice(offset, offset + sessionPageSize);

    var table = document.getElementById('sessions');
    table.textContent = '';
    var hr = el('tr');
    SESSION_COLUMNS.forEach(function (c) { addSortableHeader(hr, 'sessions', t(c.labelKey), c.key, !!c.num); });
    table.appendChild(hr);
    rows.forEach(function (r) {
      var tr = el('tr');
      tr.appendChild(el('td', r.active ? '' : 'dim', r.id));
      tr.appendChild(el('td', '', r.client || '—'));
      tr.appendChild(el('td', '', r.project || '—'));
      tr.appendChild(el('td', '', r.accounts || '—'));
      ['requests', 'cacheRead', 'cacheCreation', 'input', 'output', 'context'].forEach(function (k) {
        tr.appendChild(el('td', 'num', fmtNum(r[k])));
      });
      tr.appendChild(el('td', 'num', r.lastSeen ? fmtAgo(r.lastSeen) : '—'));
      table.appendChild(tr);
    });
  }

  function fillFilter(select, values, value) {
    select.textContent = '';
    var all = el('option', '', t('analyticsFilterAll'));
    all.value = '';
    select.appendChild(all);
    values.forEach(function (v) {
      var option = el('option', '', v);
      option.value = v;
      select.appendChild(option);
    });
    select.value = values.indexOf(value) === -1 ? '' : value;
  }

  // One table per configured usage dimension (proxy.usageDimensions).
  function renderDimensions(dimensions) {
    var wrap = document.getElementById('dimensionsWrap');
    wrap.textContent = '';
    Object.keys(dimensions || {}).forEach(function (name) {
      var entries = dimensions[name] || {};
      var rows = Object.keys(entries).map(function (key) {
        var e = entries[key] || {};
        return {
          name: key,
          requests: e.requests || 0,
          inputTokens: e.inputTokens || 0,
          outputTokens: e.outputTokens || 0,
          lastUsed: e.lastUsed ? Date.parse(e.lastUsed) : 0,
        };
      });
      if (!rows.length) return;
      sortState[name] = sortState[name] || { key: 'inputTokens', dir: 'desc' };
      rows = sortRows(rows, sortState[name].key, sortState[name].dir);

      wrap.appendChild(el('h2', '', name.charAt(0).toUpperCase() + name.slice(1)));
      var card = el('div', 'card card-table-wrap');
      var table = el('table');
      var hr = el('tr');
      [{ key: 'name', label: name.charAt(0).toUpperCase() + name.slice(1) },
        { key: 'requests', label: t('thRequests'), num: true },
        { key: 'inputTokens', label: t('colInputTok'), num: true },
        { key: 'outputTokens', label: t('colOutputTok'), num: true },
        { key: 'lastUsed', label: t('colLastUsed'), num: true }].forEach(function (c) {
        addSortableHeader(hr, name, c.label, c.key, !!c.num);
      });
      table.appendChild(hr);
      rows.forEach(function (r) {
        var tr = el('tr');
        tr.appendChild(el('td', '', r.name));
        tr.appendChild(el('td', 'num', fmtNum(r.requests)));
        tr.appendChild(el('td', 'num', fmtNum(r.inputTokens)));
        tr.appendChild(el('td', 'num', fmtNum(r.outputTokens)));
        tr.appendChild(el('td', 'num', r.lastUsed ? fmtAgo(r.lastUsed) : '—'));
        table.appendChild(tr);
      });
      card.appendChild(table);
      wrap.appendChild(card);
    });
  }

  // Where each metered family goes right now, and which accounts could take
  // it. The last row is the default: everything without its own route lands
  // on the current account.
  function renderRoutes(s) {
    var wrap = document.getElementById('routesWrap');
    var chips = document.getElementById('routesSummaryChips');
    var rows = routeRows(s);
    var gemRow = agyRouteRow();
    if (!rows.length && !gemRow) {
      if (chips) chips.textContent = '';
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = '';
    if (chips) {
      chips.textContent = '';
      rows.forEach(function (r) {
        if (r.kind === 'default') return;
        var chipCls = 'routes-chip' + (r.blocked ? ' routes-chip-blocked' : '');
        chips.appendChild(el('span', chipCls, r.label + ' → ' + (r.blocked ? t('routesBlocked') : (r.target || '—'))));
      });
      if (gemRow) {
        var gemStatusEl = gemRow.querySelector
          ? gemRow.querySelector('td:last-child span')
          : (gemRow.children && gemRow.children[2] && gemRow.children[2].children ? gemRow.children[2].children[0] : null);
        var gemBlocked = !!(gemStatusEl && gemStatusEl.className === 'no');
        var gemSummary = gemStatusEl ? gemStatusEl.textContent : '';
        var gemChipCls = 'routes-chip' + (gemBlocked ? ' routes-chip-blocked' : '');
        chips.appendChild(el('span', gemChipCls, 'Gemini → ' + (gemSummary || '—')));
      }
    }
    var table = document.getElementById('routes');
    table.textContent = '';
    var hr = el('tr');
    [t('routesColFamily'), t('routesColTarget'), t('routesColEligible')].forEach(function (h) { hr.appendChild(el('th', '', h)); });
    table.appendChild(hr);
    var gemShown = false;
    rows.forEach(function (r) {
      if (r.kind === 'default' && gemRow && !gemShown) { table.appendChild(gemRow); gemShown = true; }
      var tr = el('tr');
      var fam = el('td', '', r.label + (r.match ? ' ' : ''));
      if (r.match) fam.appendChild(el('span', 'tag', r.match));
      tr.appendChild(fam);
      var to = el('td', r.blocked ? 'badt' : '', r.blocked ? t('routesBlocked') : (r.target || '—'));
      if (r.pinned) to.appendChild(el('span', 'pin', t('routesPinnedTo', { name: r.pinned })));
      if (r.pinMismatch) to.appendChild(el('span', 'warnt', t('routesPinNotEligible')));
      if (r.kind === 'default' && r.target !== r.current) {
        to.appendChild(el('span', 'warnt', r.currentUnavailable
          ? t('routesCurrentBlocked', { name: r.current, reason: UNAVAILABLE_TEXT[r.currentUnavailable] || r.currentUnavailable })
          : t('routesOutranksCurrent', { name: r.current })));
      }
      tr.appendChild(to);
      var can = el('td', r.kind === 'default' ? 'dim' : '');
      if (r.kind === 'default') can.textContent = t('routesNoDedicatedRoute');
      else if (r.blocked) can.textContent = '—';
      else if (!r.eligible.length && !r.ineligible.length) can.textContent = '—';
      else {
        can.appendChild(el('span', 'ok', t('routesEligibleOf', { ok: r.eligible.length, total: r.eligible.length + r.ineligible.length }) + (r.ineligible.length ? ' ' : '')));
        if (r.ineligible.length) can.appendChild(el('span', 'no', r.ineligible.join(', ')));
      }
      tr.appendChild(can);
      table.appendChild(tr);
    });
    if (gemRow && !gemShown) table.appendChild(gemRow);
  }

  // Top of the page and only when something is wrong: a banner that is always
  // on is a banner nobody reads.
  function renderProblems(s) {
    var wrap = document.getElementById('problems');
    if (!wrap) return;
    var list = problems(s);
    var lang = typeof currentLang !== 'undefined' ? currentLang : 'pl';
    var sig = lang + '|' + JSON.stringify(list.map(function (p) {
      return [p.severity || '', p.kind || '', p.reason || '', p.accountName || '', p.priority != null ? p.priority : '', p.provider || '', !!p.deadRefreshToken, p.text || ''];
    }));
    var expectedDisplay = list.length ? 'block' : 'none';
    if (sig === renderProblems._lastSig && wrap.style.display === expectedDisplay) {
      return;
    }
    renderProblems._lastSig = sig;
    wrap.textContent = '';
    if (!list.length) { wrap.style.display = 'none'; return; }
    wrap.style.display = 'block';
    list.forEach(function (p) {
      var box = el('div', 'problem-row ' + p.severity);

      var msgText = p.text || '';
      if (p.kind === 'account' && p.deadRefreshToken) {
        msgText += t('problemDeadRefreshSuffix');
      }
      var msg = el('span', '', msgText);
      box.appendChild(msg);

      if (p.kind === 'account' && (p.reason === 'error' || p.deadRefreshToken || (p.text && p.text.indexOf('needs a re-login') !== -1))) {
        var btn = el('button', 'btn btn-sm btn-accent nowrap');
        btn.type = 'button';
        btn.appendChild(svgIcon('lock', 'ico-sm'));
        btn.appendChild(document.createTextNode(t('btnReloginProblem')));
        btn.title = t('btnReloginProblemTitle', { name: p.accountName || '' });
        btn.addEventListener('click', function () {
          startReLogin(p.accountName, p.priority, p.provider, { deadRefreshToken: !!p.deadRefreshToken });
        });
        box.appendChild(btn);
      } else if (p.kind === 'account' && p.reason === 'disabled') {
        var enableBtn = el('button', 'btn btn-sm btn-ok nowrap');
        enableBtn.type = 'button';
        enableBtn.appendChild(svgIcon('play', 'ico-sm'));
        enableBtn.appendChild(document.createTextNode(currentLang === 'pl' ? 'Włącz konto' : 'Enable account'));
        enableBtn.addEventListener('click', function () {
          doToggleDisabled(p.accountName, true, enableBtn);
        });
        box.appendChild(enableBtn);
      }
      wrap.appendChild(box);
    });
  }

  function resolveProviderActiveAccount(s, provider, providerList) {
    if (s && s.currentByProvider && Object.prototype.hasOwnProperty.call(s.currentByProvider, provider)) {
      return s.currentByProvider[provider] || null;
    }
    if (s && s.currentAccount && providerList.some(function (a) { return a.name === s.currentAccount; })) {
      return s.currentAccount;
    }
    var firstOk = providerList.find(function (a) { return !a.disabled && !a.unavailable; });
    return firstOk ? firstOk.name : null;
  }

  function formatProviderSessionTag(n) {
    return n === 1 ? t('activeProviderSessionOne') : t('activeProviderSessionMany', { n: n });
  }

  function buildProviderActiveSummary(s, provider, list) {
    if (!list.length) {
      return { text: t('activeProviderEmpty'), state: 'empty', title: '' };
    }
    var primary = resolveProviderActiveAccount(s, provider, list);
    var byName = {};
    list.forEach(function (a) { byName[a.name] = a; });
    var sessionAccts = list.filter(function (a) { return a.sessions > 0; });
    var parts = [];
    if (primary) {
      var pAcct = byName[primary];
      parts.push(pAcct && pAcct.sessions > 0
        ? (primary + ' (' + formatProviderSessionTag(pAcct.sessions) + ')')
        : primary);
    } else {
      parts.push(t('activeProviderNone'));
    }
    sessionAccts.forEach(function (a) {
      if (a.name === primary) return;
      parts.push('+ ' + a.name + ' (' + formatProviderSessionTag(a.sessions) + ')');
    });
    var joined = parts.join(' · ');
    return { text: joined, state: primary ? 'active' : 'blocked', title: joined };
  }

  function buildAgyActiveSummary() {
    var list = (typeof agyData !== 'undefined' && agyData && Array.isArray(agyData.accounts)) ? agyData.accounts : [];
    if (!list.length) {
      return { text: t('activeProviderEmpty'), state: 'empty', title: '' };
    }
    var nextId = typeof agyNextId !== 'undefined' ? agyNextId : null;
    var activeItems = [];
    var seen = {};
    function pushAccount(a) {
      if (!a || seen[a.id]) return;
      seen[a.id] = true;
      var label = a.name || a.email || a.id;
      var tags = [];
      if (a.pinned) tags.push(t('activeProviderPinnedTag'));
      if (a.busy > 0) tags.push(t('agyBusy', { n: a.busy }));
      if (a.usedBy && a.usedBy.length) tags.push(a.usedBy.join(', '));
      activeItems.push(tags.length ? (label + ' (' + tags.join(' · ') + ')') : label);
    }
    if (nextId) {
      var nextAcct = list.find(function (a) { return a.id === nextId; });
      if (nextAcct) pushAccount(nextAcct);
    }
    list.forEach(function (a) {
      if ((a.busy > 0) || (a.usedBy && a.usedBy.length)) pushAccount(a);
    });
    if (!activeItems.length) {
      return { text: t('activeProviderNone'), state: 'blocked', title: '' };
    }
    var joined = activeItems.join(' · ');
    return { text: joined, state: 'active', title: joined };
  }

  function renderActiveProviders(s) {
    var bar = document.getElementById('activeProvidersBar');
    if (!bar) return;
    var status = s || lastStatus;
    var agyVisible = !(typeof agyData !== 'undefined' && agyData && agyData.visible === false);
    if (!status && (!agyVisible || !(typeof agyData !== 'undefined' && agyData && agyData.accounts && agyData.accounts.length))) {
      bar.style.display = 'none';
      return;
    }
    var accts = (status && Array.isArray(status.accounts)) ? status.accounts : [];
    var claudeAccts = [];
    var codexAccts = [];
    var grokAccts = [];
    accts.forEach(function (a) {
      var prov = (a.provider || '').toLowerCase();
      if (prov === 'codex') codexAccts.push(a);
      else if (prov === 'grok') grokAccts.push(a);
      else claudeAccts.push(a);
    });
    claudeAccts.sort(function (a, b) { return (a.priority || 0) - (b.priority || 0); });
    codexAccts.sort(function (a, b) { return (a.priority || 0) - (b.priority || 0); });
    grokAccts.sort(function (a, b) { return (a.priority || 0) - (b.priority || 0); });

    var items = [
      { key: 'claude', colId: 'colActiveClaude', dot: 'claude', label: t('activeProviderClaude'), info: buildProviderActiveSummary(status, 'anthropic', claudeAccts) },
      { key: 'codex', colId: 'colActiveCodex', dot: 'codex', label: t('activeProviderCodex'), info: buildProviderActiveSummary(status, 'codex', codexAccts) },
    ];
    if (grokAccts.length) {
      items.push({ key: 'grok', colId: 'colActiveGrok', dot: 'ok', label: 'Grok', info: buildProviderActiveSummary(status, 'grok', grokAccts) });
    }
    if (agyVisible) {
      items.push({ key: 'agy', colId: 'colActiveAgy', dot: 'agy', label: t('activeProviderAgy'), info: buildAgyActiveSummary() });
    } else {
      var agyColStrip = document.getElementById('colActiveAgy');
      if (agyColStrip) {
        agyColStrip.textContent = '';
        agyColStrip.style.display = 'none';
      }
    }

    bar.textContent = '';
    bar.style.display = '';
    bar.appendChild(el('span', 'active-providers-label', t('activeProvidersTitle')));
    var listEl = el('div', 'active-providers-list');
    items.forEach(function (item) {
      var stateCls = item.info.state === 'blocked' ? ' is-blocked' : item.info.state === 'empty' ? ' is-empty' : '';
      var pill = el('span', 'active-provider-pill is-' + item.key + stateCls);
      if (item.info.title) pill.title = item.label + ': ' + item.info.title;
      pill.setAttribute('data-active-provider', item.key);
      pill.appendChild(statusDot(item.dot));
      pill.appendChild(el('span', 'active-provider-name', item.label + ':'));
      pill.appendChild(el('span', 'active-provider-val', item.info.text));
      listEl.appendChild(pill);

      var colStrip = document.getElementById(item.colId);
      if (colStrip) {
        colStrip.className = 'col-active-strip is-' + item.key + stateCls;
        colStrip.textContent = '';
        colStrip.style.display = '';
        colStrip.title = item.info.title ? (item.label + ': ' + item.info.title) : '';
        colStrip.appendChild(statusDot(item.info.state === 'blocked' ? 'bad' : item.info.state === 'empty' ? 'dim' : 'ok'));
        colStrip.appendChild(el('span', 'col-active-label', t('colActivePrefix')));
        colStrip.appendChild(el('span', 'col-active-val', item.info.text));
      }
    });
    bar.appendChild(listEl);
  }

  function renderAccountsGrid(s) {
    var listClaude = document.getElementById('listClaude');
    var listCodex = document.getElementById('listCodex');
    var listGrok = document.getElementById('listGrok');
    if (!listClaude || !listCodex) return;

    if (activeRenameAccount || document.querySelector('.card-rename-input')) {
      return; // Do not replace account cards while inline renaming is active
    }

    attachListDropTarget(listClaude);
    attachListDropTarget(listCodex);
    if (listGrok) attachListDropTarget(listGrok);

    var snapClaude = captureListUiState(listClaude);
    var snapCodex = captureListUiState(listCodex);
    var snapGrok = captureListUiState(listGrok);

    listClaude.textContent = '';
    listCodex.textContent = '';
    if (listGrok) listGrok.textContent = '';

    var accts = s.accounts || [];
    var claudeAccts = [];
    var codexAccts = [];
    var grokAccts = [];

    accts.forEach(function (a) {
      var prov = (a.provider || '').toLowerCase();
      if (prov === 'codex') codexAccts.push(a);
      else if (prov === 'grok') grokAccts.push(a);
      else claudeAccts.push(a);
    });

    // Sort by priority ascending (0 = highest priority)
    claudeAccts.sort(function (a, b) {
      return (a.priority || 0) - (b.priority || 0);
    });
    codexAccts.sort(function (a, b) {
      return (a.priority || 0) - (b.priority || 0);
    });
    grokAccts.sort(function (a, b) {
      return (a.priority || 0) - (b.priority || 0);
    });

    // Column counters
    var countClaude = document.getElementById('countClaude');
    if (countClaude) {
      countClaude.textContent = claudeAccts.length + (claudeAccts.length === 1 ? (currentLang === 'pl' ? ' konto' : ' account') : (currentLang === 'pl' ? ' kont' : ' accounts'));
    }
    var bAcc = document.getElementById('tabBadgeAccounts');
    if (bAcc) {
      bAcc.textContent = accts.length;
    }
    var countCodex = document.getElementById('countCodex');
    if (countCodex) {
      countCodex.textContent = codexAccts.length + (codexAccts.length === 1 ? (currentLang === 'pl' ? ' konto' : ' account') : (currentLang === 'pl' ? ' kont' : ' accounts'));
    }

    var claudeCurrent = resolveProviderActiveAccount(s, 'anthropic', claudeAccts);
    var codexCurrent = resolveProviderActiveAccount(s, 'codex', codexAccts);

    // Render Claude accounts
    if (claudeAccts.length === 0) {
      var emptyC = el('div', 'empty-list-box', t('emptyNoAccountsClaude'));
      listClaude.appendChild(emptyC);
    } else {
      claudeAccts.forEach(function (a, idx) {
        listClaude.appendChild(renderAccount(a, claudeCurrent, idx));
      });
    }

    // Render Codex accounts
    if (codexAccts.length === 0) {
      var emptyX = el('div', 'empty-list-box', t('emptyNoAccountsCodex'));
      listCodex.appendChild(emptyX);
    } else {
      codexAccts.forEach(function (a, idx) {
        listCodex.appendChild(renderAccount(a, codexCurrent, idx));
      });
    }

    var countGrok = document.getElementById('countGrok');
    if (countGrok) {
      countGrok.textContent = grokAccts.length + (grokAccts.length === 1 ? (currentLang === 'pl' ? ' konto' : ' account') : (currentLang === 'pl' ? ' kont' : ' accounts'));
    }
    if (listGrok) {
      var grokCurrent = resolveProviderActiveAccount(s, 'grok', grokAccts);
      if (grokAccts.length === 0) {
        listGrok.appendChild(el('div', 'empty-list-box', currentLang === 'pl' ? 'Brak kont Grok. Kliknij Dodaj konto i zaloguj się.' : 'No Grok accounts yet. Click Add account and sign in.'));
      } else {
        grokAccts.forEach(function (a, idx) {
          listGrok.appendChild(renderAccount(a, grokCurrent, idx));
        });
      }
    }

    restoreListUiState(listClaude, snapClaude);
    restoreListUiState(listCodex, snapCodex);
    if (listGrok) restoreListUiState(listGrok, snapGrok);
    applyAccountsFilters();
  }

  function renderViewerStats(s) {
    var box = document.getElementById('viewerStatsCard');
    if (!box) return;
    if (!s || !s.viewerMode) {
      box.textContent = '';
      box.style.display = 'none';
      return;
    }
    var vu = s.viewerUsage || {};
    box.textContent = '';
    box.style.display = '';
    var head = el('div', 'viewer-stats-head');
    head.appendChild(el('h3', '', t('viewerStatsTitle')));
    if (vu.linked && vu.clientName) {
      head.appendChild(el('span', 'badge', t('viewerStatsStation', { name: vu.clientName })));
    }
    box.appendChild(head);

    if (!vu.linked) {
      box.appendChild(el('p', 'col-hint', t('viewerStatsUnlinked')));
      return;
    }

    var grid = el('div', 'viewer-stats-grid');
    [
      [t('viewerStatRequests'), fmtNum(vu.requests || 0)],
      [t('viewerStatTotalTokens'), fmtNum(vu.totalTokens || 0)],
      [t('viewerStatInputOutput'), fmtNum(vu.inputTokens || 0) + ' / ' + fmtNum(vu.outputTokens || 0)],
      [t('viewerStatLastUsed'), vu.lastUsed ? fmtAgo(vu.lastUsed) : '—'],
    ].forEach(function (pair) {
      var item = el('div', 'viewer-stat-item');
      item.appendChild(el('div', 'viewer-stat-label', pair[0]));
      item.appendChild(el('div', 'viewer-stat-val', pair[1]));
      grid.appendChild(item);
    });
    box.appendChild(grid);

    if (vu.limits) {
      var lim = el('div', 'viewer-limits-bar');
      if (vu.limits.disabled) {
        lim.appendChild(el('span', 'badge error', t('viewerLimitDisabled')));
      }
      if (vu.limits.maxDailyTokens != null && vu.limits.maxDailyTokens > 0) {
        lim.appendChild(el('span', 'badge', t('viewerLimitDailyTokens', { used: fmtNum(vu.dailyTokens || 0), max: fmtNum(vu.limits.maxDailyTokens) })));
      }
      if (vu.limits.maxMonthlyTokens != null && vu.limits.maxMonthlyTokens > 0) {
        lim.appendChild(el('span', 'badge', t('viewerLimitMonthlyTokens', { used: fmtNum(vu.monthlyTokens || 0), max: fmtNum(vu.limits.maxMonthlyTokens) })));
      }
      if (vu.limits.maxTokens != null && vu.limits.maxTokens > 0) {
        lim.appendChild(el('span', 'badge', t('viewerLimitTokens', { used: fmtNum(vu.totalTokens || 0), max: fmtNum(vu.limits.maxTokens) })));
      }
      if (Array.isArray(vu.limits.allowedProviders) && vu.limits.allowedProviders.length) {
        lim.appendChild(el('span', 'badge', t('viewerLimitProviders', { list: vu.limits.allowedProviders.join(', ') })));
      }
      if (vu.limits.expiresAt) {
        lim.appendChild(el('span', 'badge', t('viewerLimitExpires', { date: new Date(vu.limits.expiresAt).toLocaleDateString() })));
      }
      if (lim.children.length) box.appendChild(lim);
    }
  }

  function render(s) {
    if (draggedCard) return; // Prevent DOM replacement during drag
    lastStatus = s;
    if (accountDetails) accountDetails.refresh();
    if (typeof routeRetryPending === 'function') routeRetryPending();
    var sess = s.sessions || {};
    var up = s.server && s.server.uptimeSeconds != null ? t('summaryUptime', { time: fmtIn(s.server.uptimeSeconds) }) : '';
    var sum = document.getElementById('summary');
    sum.textContent = '';
    sum.appendChild(el('span', '', t('summarySessionsOnly', { active: sess.active || 0, known: sess.known || 0 }) + (up ? ' · ' + up : '')));
    renderActiveProviders(s);
    renderViewerStats(s);
    var acc = document.getElementById('accounts');
    if (acc) acc.textContent = '';

    renderFleetPolicy(s);
    renderAccountsGrid(s);
    syncProviderSubTabs();
    renderProblems(s);
    renderRoutes(s);
    renderClientKeys(s.clientKeys, s.clients);
    renderClients(s.clients);
    renderDimensions(s.usageDimensions);
    renderSessions(s.sessions);
    var foot = document.getElementById('foot');
    if (foot) {
      foot.textContent = t('summaryRefreshes', { sec: (POLL_MS / 1000), time: new Date().toLocaleTimeString() });
    }
    if (typeof updateTestModelsAndAccounts === 'function') {
      var chatModal = document.getElementById('modalTestChat');
      if (chatModal && chatModal.style.display !== 'none') {
        updateTestModelsAndAccounts();
      }
    }
    if (typeof emitDashboardHook === 'function') emitDashboardHook('accountsUpdated', s);
  }

  function renderFleetPolicy(s) {
    var sel = document.getElementById('selDistributeSessions');
    if (sel && document.activeElement !== sel) {
      sel.value = (s.sessions && (s.sessions.mode || (s.sessions.distribute ? 'even' : 'off'))) || 'adaptive';
    }
    var chkExp = document.getElementById('chkExpiryRouting');
    if (chkExp && document.activeElement !== chkExp) {
      chkExp.checked = !!(s.expiryRouting && s.expiryRouting.enabled);
    }
    var chkFb = document.getElementById('chkCrossProviderFallback');
    if (chkFb && document.activeElement !== chkFb) {
      chkFb.checked = !!s.crossProviderFallback;
    }
    var chkHealth = document.getElementById('chkAutoHealthCheck');
    var badgeHealth = document.getElementById('autoHealthBadge');
    var ah = s.autoHealthCheck;
    if (chkHealth && document.activeElement !== chkHealth) {
      chkHealth.checked = !ah || ah.enabled !== false;
    }
    if (badgeHealth && ah) {
      if (ah.enabled) {
        badgeHealth.style.display = '';
        badgeHealth.className = 'badge ok';
        var nextMin = ah.nextRunAt ? Math.max(0, Math.round((ah.nextRunAt - Date.now()) / 60000)) : null;
        badgeHealth.textContent = t('autoHealthActive') + (nextMin != null ? ' (~' + nextMin + 'm)' : '');
        badgeHealth.title = currentLang === 'pl' ? 'Sprawdzanie co ' + (ah.intervalSeconds || 900) + 's (0 tokenów dla aktywnych, 1 token dla bezczynnych)' : 'Checking every ' + (ah.intervalSeconds || 900) + 's (0 tokens for active, 1 token for idle)';
      } else {
        badgeHealth.style.display = '';
        badgeHealth.className = 'badge dim';
        badgeHealth.textContent = t('autoHealthDisabled');
        badgeHealth.title = currentLang === 'pl' ? 'Automatyczna diagnostyka w tle jest wyłączona' : 'Automatic background diagnostics are disabled';
      }
    }

    var recSummary = document.getElementById('autoRecoverySummary');
    var recDetails = document.getElementById('autoRecoveryHistoryDetails');
    var recList = document.getElementById('autoRecoveryHistoryList');
    if (recSummary && ah) {
      var stats = ah.recoveryStats || null;
      if (stats && stats.attempts > 0) {
        recSummary.textContent = t('autoRecoveryStats', {
          recovered: stats.recovered || 0,
          failed: stats.failed || 0,
          dead: stats.deadRefreshTokens || 0,
        });
      } else {
        recSummary.textContent = t('autoRecoveryNone');
      }
      var history = Array.isArray(ah.recoveryHistory) ? ah.recoveryHistory : [];
      if (recDetails && recList) {
        if (!history.length) {
          recDetails.classList.add('is-hidden');
          recList.textContent = '';
        } else {
          recDetails.classList.remove('is-hidden');
          recList.textContent = '';
          history.slice(0, 10).forEach(function (ev) {
            var row = el('div', 'recovery-history-row');
            var left = el('span', 'mono', (ev.account || '?') + ' (' + (ev.provider || 'anthropic') + ')');
            var badgeCls = ev.outcome === 'recovered' ? 'badge ok' : (ev.outcome === 'dead_refresh_token' ? 'badge bad' : 'badge warn');
            var outcomeLabel = ev.outcome === 'recovered'
              ? t('autoRecoveryOutcomeRecovered')
              : (ev.outcome === 'dead_refresh_token' ? t('autoRecoveryOutcomeDeadRefresh') : t('autoRecoveryOutcomeFailed'));
            var right = el('span', 'recovery-history-meta');
            right.appendChild(el('span', badgeCls, outcomeLabel));
            if (ev.timestamp) {
              right.appendChild(document.createTextNode(' ' + fmtAgo(ev.timestamp)));
            }
            row.appendChild(left);
            row.appendChild(right);
            recList.appendChild(row);
          });
        }
      }
    }

    var btnDrain = document.getElementById('btnDrainToggle');
    var badgeDrain = document.getElementById('drainStatusBadge');
    if (btnDrain && badgeDrain) {
      if (s.draining) {
        setBtnIconLabel(btnDrain, 'play', t('btnDrainCancel'));
        btnDrain.className = 'btn btn-sm btn-bad';
        badgeDrain.style.display = '';
        badgeDrain.textContent = '';
        badgeDrain.appendChild(svgIcon('oct-stop', 'ico-sm'));
        badgeDrain.appendChild(document.createTextNode(t('drainActive', { count: s.activeRequests || 0 })));
      } else {
        setBtnIconLabel(btnDrain, 'oct-stop', t('btnDrainMode'));
        btnDrain.className = 'btn btn-sm';
        btnDrain.title = t('btnDrainModeTitle');
        badgeDrain.style.display = 'none';
      }
    }

    var pillsWrap = document.getElementById('fleetPolicySummaryPills');
    if (pillsWrap) {
      pillsWrap.textContent = '';
      var affMode = (s.sessions && (s.sessions.mode || (s.sessions.distribute ? 'even' : 'off'))) || 'adaptive';
      var affModeKey = affMode === 'even'
        ? 'policyPillAffinityEven'
        : (affMode === 'off' ? 'policyPillAffinityOff' : 'policyPillAffinityAdaptive');
      pillsWrap.appendChild(el(
        'span',
        'policy-pill' + (affMode !== 'off' ? ' is-on' : ''),
        t('policyPillAffinity', { mode: t(affModeKey) })
      ));
      var resetOn = !!(s.expiryRouting && s.expiryRouting.enabled);
      pillsWrap.appendChild(el(
        'span',
        'policy-pill' + (resetOn ? ' is-on' : ''),
        t('policyPillReset', { state: t(resetOn ? 'policyPillOn' : 'policyPillOff') })
      ));
      var fbOn = !!s.crossProviderFallback;
      pillsWrap.appendChild(el(
        'span',
        'policy-pill' + (fbOn ? ' is-on' : ''),
        t('policyPillFallback', { state: t(fbOn ? 'policyPillOn' : 'policyPillOff') })
      ));
      var healthOn = !ah || ah.enabled !== false;
      pillsWrap.appendChild(el(
        'span',
        'policy-pill' + (healthOn ? ' is-on' : ''),
        t('policyPillHealth', { state: t(healthOn ? 'policyPillOn' : 'policyPillOff') })
      ));
    }
  }

  function updateFleetRouting() {
    var sel = document.getElementById('selDistributeSessions');
    var chkExp = document.getElementById('chkExpiryRouting');
    var chkFb = document.getElementById('chkCrossProviderFallback');
    var payload = {
      distributeSessions: sel ? sel.value : 'adaptive',
      expiryRouting: {
        enabled: chkExp ? chkExp.checked : true,
        tolerance: 1.5,
        preempt: true,
      },
      crossProviderFallback: chkFb ? chkFb.checked : false,
    };
    apiCall('/agent-lb/api/routing', 'POST', payload)
      .then(function (res) {
        if (res && res.ok) {
          note('ok', currentLang === 'pl' ? 'Zaktualizowano politykę floty (Routing / Cache)' : 'Updated fleet policy (Routing / Cache)');
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd zapisu polityki: ' : 'Error saving policy: ') + (res && res.error ? res.error : (currentLang === 'pl' ? 'nieznany' : 'unknown')));
        }
      })
      .catch(function (e) {
        note('error', (currentLang === 'pl' ? 'Błąd zapisu polityki: ' : 'Error saving policy: ') + e.message);
      });
  }

  function resetFleetRoutingDefaults() {
    apiCall('/agent-lb/api/routing', 'POST', { resetDefaults: true })
      .then(function (res) {
        if (res && res.ok) {
          var sel = document.getElementById('selDistributeSessions');
          var chkExp = document.getElementById('chkExpiryRouting');
          var chkFb = document.getElementById('chkCrossProviderFallback');
          var chkHealth = document.getElementById('chkAutoHealthCheck');
          if (sel) sel.value = 'adaptive';
          if (chkExp) chkExp.checked = true;
          if (chkFb) chkFb.checked = true;
          if (chkHealth) chkHealth.checked = true;
          note('ok', t('msgFleetDefaultsRestored'));
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd przywracania ustawień domyślnych: ' : 'Error restoring defaults: ') + ((res && res.error) || (currentLang === 'pl' ? 'Nieznany błąd' : 'Unknown error')));
        }
      })
      .catch(function (e) {
        note('error', (currentLang === 'pl' ? 'Błąd komunikacji z serwerem: ' : 'Server communication error: ') + e.message);
      });
  }

  function toggleDrain() {
    var isDraining = lastStatus && lastStatus.draining;
    var endpoint = isDraining ? '/agent-lb/api/drain/cancel' : '/agent-lb/api/drain';
    apiCall(endpoint, 'POST')
      .then(function (res) {
        if (res && res.ok) {
          note('ok', isDraining ? (currentLang === 'pl' ? 'Wznowiono normalną pracę floty (anulowano drain)' : 'Resumed normal fleet operation (drain canceled)') : (currentLang === 'pl' ? 'Włączono tryb Drain (dokańczanie aktywnych zapytań)' : 'Drain mode enabled (finishing active requests)'));
          poll();
        } else {
          note('error', (currentLang === 'pl' ? 'Błąd przełączania drain: ' : 'Error toggling drain: ') + (res && res.error ? res.error : (currentLang === 'pl' ? 'nieznany' : 'unknown')));
        }
      })
      .catch(function (e) {
        note('error', t('errGenericPrefix') + e.message);
      });
  }

  function restartServer() {
    var inFlight = (lastStatus && lastStatus.activeRequests) || 0;
    if (!window.confirm(t('restartConfirm', { count: inFlight }))) return;
    apiCall('/agent-lb/api/restart', 'POST')
      .then(function (res) {
        if (!res || !res.ok) {
          if (res) note('error', (currentLang === 'pl' ? 'Błąd restartu: ' : 'Restart error: ') + (res.error || t('errUnknown')));
          return;
        }
        note('ok', t('restartWaiting'));
        var tries = 0;
        (function waitForServer() {
          tries++;
          fetch(window.location.pathname, { cache: 'no-store' })
            .then(function (r) { if (r.ok) window.location.reload(); else throw new Error('down'); })
            .catch(function () { if (tries < 40) setTimeout(waitForServer, 1500); });
        })();
      })
      .catch(function (e) {
        note('error', t('errGenericPrefix') + e.message);
      });
  }

  function setSessionPage(p) {
    sessionPage = p;
  }

  function note(kind, text) {
    var n = document.getElementById('note');
    n.className = kind;
    n.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' · ' + text;
    n.style.display = 'block';
  }

  function getAddedAccountEntries(opts) {
    var cfg = opts && typeof opts === 'object' ? opts : {};
    var includeAgy = Boolean(cfg.includeAgy);
    var providerFilter = typeof cfg.provider === 'string' ? cfg.provider.trim().toLowerCase() : '';
    var useAgyId = Boolean(cfg.useAgyId);
    var entries = [];
    var seenValues = Object.create(null);

    var poolAccounts = (lastStatus && Array.isArray(lastStatus.accounts)) ? lastStatus.accounts : [];
    for (var i = 0; i < poolAccounts.length; i++) {
      var a = poolAccounts[i];
      if (!a || !a.name) continue;
      var prov = String(a.provider || 'anthropic').toLowerCase();
      if (providerFilter && prov !== providerFilter) continue;
      var val = String(a.name);
      if (seenValues[val]) continue;
      seenValues[val] = true;
      var provLabel = prov === 'codex' ? 'Codex' : (prov === 'anthropic' ? 'Claude' : (prov === 'grok' ? 'Grok' : prov));
      var statusNote = a.disabled ? (currentLang === 'pl' ? 'wyłączone' : 'disabled') : '';
      entries.push({
        value: val,
        id: a.id ? String(a.id) : val,
        name: val,
        provider: prov,
        providerLabel: provLabel,
        label: val + ' (' + provLabel + (statusNote ? ', ' + statusNote : '') + ')',
        disabled: Boolean(a.disabled),
        statusNote: statusNote,
      });
    }

    var agyVisible = typeof agyData !== 'undefined' && agyData && agyData.visible !== false && agyData.enabled !== false;
    if (includeAgy && agyVisible && (!providerFilter || providerFilter === 'agy') && Array.isArray(agyData.accounts)) {
      for (var j = 0; j < agyData.accounts.length; j++) {
        var ga = agyData.accounts[j];
        if (!ga) continue;
        var displayName = String(ga.name || ga.email || ga.id || '').trim();
        if (!displayName) continue;
        var gaVal = useAgyId ? String(ga.id || displayName) : displayName;
        if (seenValues[gaVal]) continue;
        seenValues[gaVal] = true;
        var gaNote = ga.enabled === false ? (currentLang === 'pl' ? 'wyłączone' : 'disabled') : '';
        entries.push({
          value: gaVal,
          id: ga.id ? String(ga.id) : displayName,
          name: displayName,
          provider: 'agy',
          providerLabel: 'AGY',
          label: displayName + ' (AGY' + (gaNote ? ', ' + gaNote : '') + ')',
          disabled: ga.enabled === false,
          statusNote: gaNote,
        });
      }
    }

    return entries;
  }

  function populateAccountSelect(selectEl, opts) {
    if (!selectEl) return;
    var cfg = opts && typeof opts === 'object' ? opts : {};
    var currentVal = cfg.currentValue !== undefined ? String(cfg.currentValue || '') : String(selectEl.value || '');
    var entries = getAddedAccountEntries(cfg);
    var placeholderText = cfg.placeholder !== undefined
      ? String(cfg.placeholder)
      : (entries.length === 0 ? t('acctPickerEmpty') : t('acctSelectPlaceholder'));

    selectEl.textContent = '';
    var emptyOpt = el('option', '', placeholderText);
    emptyOpt.value = '';
    selectEl.appendChild(emptyOpt);

    var matchedValue = '';
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var optVal = entry.value;
      if (cfg.matchById && currentVal && (currentVal === entry.id || currentVal === entry.value)) {
        optVal = currentVal;
        matchedValue = currentVal;
      } else if (currentVal && currentVal === entry.value) {
        matchedValue = currentVal;
      }
      var opt = el('option', '', entry.label);
      opt.value = optVal;
      selectEl.appendChild(opt);
    }

    if (currentVal && !matchedValue) {
      var fallbackOpt = el('option', '', currentVal + ' (' + t('acctUnknownTag') + ')');
      fallbackOpt.value = currentVal;
      selectEl.appendChild(fallbackOpt);
      matchedValue = currentVal;
    }

    selectEl.value = matchedValue;
  }

  function createAccountMultiPicker(opts) {
    var cfg = opts && typeof opts === 'object' ? opts : {};
    var root = cfg.containerEl || el('div', 'acct-picker');
    var chipsBox = cfg.chipsEl || el('div', 'acct-picker-chips');
    var sel = cfg.selectEl || el('select', 'v23-select acct-picker-select');
    if (!cfg.chipsEl && chipsBox.parentNode !== root) root.appendChild(chipsBox);
    if (!cfg.selectEl && sel.parentNode !== root) root.appendChild(sel);

    function readList() {
      var raw = typeof cfg.getSelected === 'function' ? cfg.getSelected() : [];
      if (!Array.isArray(raw)) return [];
      var out = [];
      var seen = Object.create(null);
      for (var i = 0; i < raw.length; i++) {
        var item = String(raw[i] || '').trim();
        if (!item || seen[item]) continue;
        seen[item] = true;
        out.push(item);
      }
      return out;
    }

    function writeList(next) {
      if (typeof cfg.setSelected === 'function') cfg.setSelected(next);
      refresh();
      if (typeof cfg.onChange === 'function') cfg.onChange(next);
    }

    function refresh() {
      var selected = readList();
      var selectedMap = Object.create(null);
      for (var i = 0; i < selected.length; i++) {
        selectedMap[selected[i]] = true;
      }

      var prov = typeof cfg.getProviderFilter === 'function' ? cfg.getProviderFilter() : (cfg.provider || '');
      var allEntries = getAddedAccountEntries({ includeAgy: Boolean(cfg.includeAgy) });
      var entryByKey = Object.create(null);
      for (var k = 0; k < allEntries.length; k++) {
        entryByKey[allEntries[k].value] = allEntries[k];
        if (allEntries[k].id) entryByKey[allEntries[k].id] = allEntries[k];
      }

      chipsBox.textContent = '';
      selected.forEach(function (val) {
        var matched = entryByKey[val] || null;
        var chipCls = matched ? 'acct-chip' : 'acct-chip acct-chip-unknown';
        var chip = el('span', chipCls);
        var labelText = matched ? matched.name : (val + ' (' + t('acctUnknownTag') + ')');
        chip.appendChild(el('span', '', labelText));

        var removeBtn = el('button', 'acct-chip-remove', '\u00d7');
        removeBtn.type = 'button';
        var removeLabel = t('acctPickerRemove', { name: matched ? matched.name : val });
        removeBtn.title = removeLabel;
        removeBtn.setAttribute('aria-label', removeLabel);
        removeBtn.addEventListener('click', function () {
          var next = readList().filter(function (item) { return item !== val; });
          writeList(next);
        });
        chip.appendChild(removeBtn);
        chipsBox.appendChild(chip);
      });

      var filteredEntries = getAddedAccountEntries({
        includeAgy: Boolean(cfg.includeAgy),
        provider: prov,
      });
      var available = filteredEntries.filter(function (entry) {
        return !selectedMap[entry.value] && !selectedMap[entry.id];
      });

      sel.textContent = '';
      var placeholderKey = 'acctPickerPlaceholder';
      if (filteredEntries.length === 0) {
        placeholderKey = 'acctPickerEmpty';
      } else if (available.length === 0) {
        placeholderKey = 'acctPickerAllSelected';
      }
      var placeholderOpt = el('option', '', t(placeholderKey));
      placeholderOpt.value = '';
      sel.appendChild(placeholderOpt);

      for (var j = 0; j < available.length; j++) {
        var opt = el('option', '', available[j].label);
        opt.value = available[j].value;
        sel.appendChild(opt);
      }
      sel.value = '';
      sel.disabled = available.length === 0;
    }

    sel.addEventListener('change', function () {
      var val = String(sel.value || '').trim();
      if (!val) return;
      var current = readList();
      if (current.indexOf(val) === -1) {
        current.push(val);
        writeList(current);
      } else {
        sel.value = '';
      }
    });

    refresh();
    return {
      el: root,
      selectEl: sel,
      refresh: refresh,
    };
  }

  var PROVIDER_TAB_STORAGE_KEY = 'agentlb-accounts-provider';
  var VALID_PROVIDER_TABS = ['all', 'claude', 'codex', 'agy', 'grok', 'muse'];
  var lastMuseSubtabSnapshot = null;
  var agySubtabVisible = true;
  var activeProviderTab = (function () {
    try {
      var saved = localStorage.getItem(PROVIDER_TAB_STORAGE_KEY);
      return VALID_PROVIDER_TABS.indexOf(saved) !== -1 ? saved : 'all';
    } catch (_e) {
      return 'all';
    }
  })();

  function isMuseTabVisible() {
    return Boolean(
      lastMuseSubtabSnapshot
      && (lastMuseSubtabSnapshot.enabled
        || (Array.isArray(lastMuseSubtabSnapshot.accounts) && lastMuseSubtabSnapshot.accounts.length > 0))
    );
  }

  function computeProviderSubtabStats(status, agySnapshot, museSnapshot) {
    var st = status !== undefined ? status : (typeof lastStatus !== 'undefined' ? lastStatus : null);
    var agySnap = agySnapshot !== undefined ? agySnapshot : (typeof agyData !== 'undefined' ? agyData : null);
    var museSnap = museSnapshot !== undefined ? museSnapshot : lastMuseSubtabSnapshot;

    function emptyStat() {
      return { count: 0, issues: 0, auth401: 0, limit100: 0, missingGd: 0, tosBan: 0 };
    }
    var stats = {
      all: emptyStat(),
      claude: emptyStat(),
      codex: emptyStat(),
      agy: emptyStat(),
      grok: emptyStat(),
      muse: emptyStat(),
    };

    var poolAccts = (st && Array.isArray(st.accounts)) ? st.accounts : [];
    for (var i = 0; i < poolAccts.length; i++) {
      var a = poolAccts[i];
      if (!a) continue;
      var rawProv = String(a.provider || 'anthropic').toLowerCase();
      var key = rawProv === 'codex' ? 'codex' : (rawProv === 'grok' ? 'grok' : 'claude');
      var bucket = stats[key];
      bucket.count += 1;

      var isAuth401 = isPoolAccountAuthOrBlocked(a);
      var isLimit100 = isPoolAccountLimit100(a);
      if (isAuth401) bucket.auth401 += 1;
      if (isLimit100) bucket.limit100 += 1;
      if (isAuth401 || isLimit100) bucket.issues += 1;
    }

    var agyAccts = (agySnap && Array.isArray(agySnap.accounts)) ? agySnap.accounts : [];
    for (var j = 0; j < agyAccts.length; j++) {
      var ag = agyAccts[j];
      if (!ag) continue;
      stats.agy.count += 1;
      var diagSt = ag.diagnostics ? (ag.diagnostics.routingStatus || ag.diagnostics.status) : null;
      var agSt = ag.routingStatus || ag.status || diagSt || null;
      var hReason = ag.health ? ag.health.reason : null;
      var isTosBan = agSt === 'tos_violation' || diagSt === 'tos_violation' || hReason === 'tos_violation';
      var isAgyAuth = !isTosBan && (
        agSt === 'auth_invalid'
        || agSt === 'forbidden'
        || agSt === 'validation_required'
        || diagSt === 'auth_invalid'
        || diagSt === 'forbidden'
        || diagSt === 'validation_required'
        || hReason === 'auth_required'
        || hReason === 'access_denied'
      );
      var isAgyLimit = ag.enabled !== false && (
        ag.status === 'quota'
        || ag.routingStatus === 'quota'
        || (typeof ag.quotaUntil === 'number' && ag.quotaUntil > Date.now())
        || Boolean(ag.modelQuotas && Object.keys(ag.modelQuotas).length > 0 && ag.available === false)
        || Boolean(ag.quotaSummary && ag.quotaSummary.exhausted === true)
      );
      if (isTosBan) stats.agy.tosBan += 1;
      if (isAgyAuth) stats.agy.auth401 += 1;
      if (isAgyLimit) stats.agy.limit100 += 1;
      if (isTosBan || isAgyAuth || isAgyLimit) stats.agy.issues += 1;
    }

    var museAccts = (museSnap && Array.isArray(museSnap.accounts)) ? museSnap.accounts : [];
    for (var m = 0; m < museAccts.length; m++) {
      var ma = museAccts[m];
      if (!ma) continue;
      stats.muse.count += 1;
      var isMuseAuth = ma.state === 'login_required' || ma.state === 'vpn_unavailable' || ma.state === 'awaiting_approval';
      var isMissingGd = ma.googleDriveConnected === false;
      var isMuseLimit = ma.state !== 'disabled' && (
        ma.state === 'token_limited'
        || Boolean(ma.usage && typeof ma.usage.weeklyUsedPct === 'number' && ma.usage.weeklyUsedPct >= 100)
      );
      if (isMuseAuth) stats.muse.auth401 += 1;
      if (isMissingGd) stats.muse.missingGd += 1;
      if (isMuseLimit) stats.muse.limit100 += 1;
      if (isMuseAuth || isMissingGd || isMuseLimit) stats.muse.issues += 1;
    }

    var agyIsVisible = agySubtabVisible && !(agySnap && agySnap.visible === false);
    var museIsVisible = Boolean(museSnap && (museSnap.enabled || museAccts.length > 0));
    var visibleBuckets = ['claude', 'codex', 'grok'];
    if (agyIsVisible) visibleBuckets.push('agy');
    if (museIsVisible) visibleBuckets.push('muse');
    visibleBuckets.forEach(function (k) {
      var src = stats[k];
      stats.all.count += src.count;
      stats.all.issues += src.issues;
      stats.all.auth401 += src.auth401;
      stats.all.limit100 += src.limit100;
      stats.all.missingGd += src.missingGd;
      stats.all.tosBan += src.tosBan;
    });

    return stats;
  }

  function formatProviderIssueTitle(stat) {
    if (!stat || !stat.issues) return '';
    var parts = [];
    if (stat.auth401 > 0) parts.push(t('providerIssueAuth401', { n: stat.auth401 }));
    if (stat.limit100 > 0) parts.push(t('providerIssueLimit100', { n: stat.limit100 }));
    if (stat.missingGd > 0) parts.push(t('providerIssueMissingGd', { n: stat.missingGd }));
    if (stat.tosBan > 0) parts.push(t('providerIssueTosBan', { n: stat.tosBan }));
    return t('providerIssueSummaryTitle', { n: stat.issues, details: parts.join(', ') });
  }

  function selectProviderSubTab(nextTab, opts) {
    var target = VALID_PROVIDER_TABS.indexOf(nextTab) !== -1 ? nextTab : 'all';
    if (target === 'agy' && !agySubtabVisible) target = 'all';
    if (target === 'muse' && lastMuseSubtabSnapshot !== null && !isMuseTabVisible()) target = 'all';

    activeProviderTab = target;
    if (!(opts && opts.skipPersist)) {
      try { localStorage.setItem(PROVIDER_TAB_STORAGE_KEY, target); } catch (_e) {}
    }

    var tabAccounts = document.getElementById('tabAccounts');
    if (tabAccounts) {
      if (tabAccounts.setAttribute) tabAccounts.setAttribute('data-active-provider', target);
      if (tabAccounts.classList) {
        if (target === 'all') tabAccounts.classList.remove('provider-view-single');
        else tabAccounts.classList.add('provider-view-single');
      }
    }

    var grid = document.getElementById('accountsGrid');
    if (grid && grid.classList) {
      if (target === 'muse') grid.classList.add('provider-filter-hidden');
      else grid.classList.remove('provider-filter-hidden');
    }

    var museSec = document.getElementById('museFleetSection');
    if (museSec && museSec.classList) {
      if (target !== 'all' && target !== 'muse') museSec.classList.add('provider-filter-hidden');
      else museSec.classList.remove('provider-filter-hidden');
    }

    var bar = document.getElementById('providerSubTabs');
    if (bar && typeof bar.querySelectorAll === 'function') {
      var btns = bar.querySelectorAll('[role="tab"]');
      for (var i = 0; i < btns.length; i++) {
        var btn = btns[i];
        var p = btn.getAttribute ? btn.getAttribute('data-provider-tab') : '';
        var selected = p === target;
        if (btn.classList) {
          if (selected) btn.classList.add('active');
          else btn.classList.remove('active');
        }
        if (btn.setAttribute) {
          btn.setAttribute('aria-selected', selected ? 'true' : 'false');
          btn.setAttribute('tabindex', selected ? '0' : '-1');
        }
      }
    }
    applyAccountsFilters();
  }

  function syncProviderSubTabs() {
    var agyBtn = document.getElementById('subtabProviderAgy');
    if (agyBtn && agyBtn.classList) {
      if (agySubtabVisible) agyBtn.classList.remove('is-hidden');
      else agyBtn.classList.add('is-hidden');
    }

    var museBtn = document.getElementById('subtabProviderMuse');
    if (museBtn && museBtn.classList) {
      var hideMuse = lastMuseSubtabSnapshot !== null ? !isMuseTabVisible() : activeProviderTab !== 'muse';
      if (hideMuse) museBtn.classList.add('is-hidden');
      else museBtn.classList.remove('is-hidden');
    }

    if (activeProviderTab === 'agy' && !agySubtabVisible) {
      selectProviderSubTab('all', { skipPersist: false });
    } else if (activeProviderTab === 'muse' && lastMuseSubtabSnapshot !== null && !isMuseTabVisible()) {
      selectProviderSubTab('all', { skipPersist: false });
    } else {
      selectProviderSubTab(activeProviderTab, { skipPersist: true });
    }

    var stats = computeProviderSubtabStats();
    var mappings = [
      ['all', 'subtabCountAll', 'subtabIssueAll'],
      ['claude', 'subtabCountClaude', 'subtabIssueClaude'],
      ['codex', 'subtabCountCodex', 'subtabIssueCodex'],
      ['agy', 'subtabCountAgy', 'subtabIssueAgy'],
      ['grok', 'subtabCountGrok', 'subtabIssueGrok'],
      ['muse', 'subtabCountMuse', 'subtabIssueMuse'],
    ];
    for (var i = 0; i < mappings.length; i++) {
      var key = mappings[i][0];
      var countEl = document.getElementById(mappings[i][1]);
      var issueEl = document.getElementById(mappings[i][2]);
      var st = stats[key];
      if (countEl) countEl.textContent = String(st.count);
      if (issueEl) {
        if (st.issues > 0) {
          issueEl.textContent = String(st.issues);
          issueEl.title = formatProviderIssueTitle(st);
          if (issueEl.classList) issueEl.classList.remove('is-hidden');
        } else {
          issueEl.textContent = '';
          issueEl.title = '';
          if (issueEl.classList) issueEl.classList.add('is-hidden');
        }
      }
    }
  }

  var VALID_STATUS_FILTERS = ['all', 'healthy', 'expired', 'limit', 'no_gd', 'disabled'];
  var accountsSearchQuery = '';
  var accountsStatusFilter = 'all';

  (function initProviderSubTabs() {
    var bar = document.getElementById('providerSubTabs');
    if (bar && typeof bar.querySelectorAll === 'function') {
      var btns = bar.querySelectorAll('[role="tab"]');
      var getVisibleBtns = function () {
        var visible = [];
        for (var j = 0; j < btns.length; j++) {
          var b = btns[j];
          if (!b) continue;
          if (b.hidden || (b.classList && b.classList.contains('is-hidden'))) continue;
          if (b.style && b.style.display === 'none') continue;
          visible.push(b);
        }
        return visible;
      };
      for (var i = 0; i < btns.length; i++) {
        (function (btn) {
          if (typeof btn.addEventListener !== 'function') return;
          btn.addEventListener('click', function () {
            var prov = btn.getAttribute ? btn.getAttribute('data-provider-tab') : 'all';
            selectProviderSubTab(prov);
          });
          btn.addEventListener('keydown', function (e) {
            var key = e && e.key;
            if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') return;
            var visible = getVisibleBtns();
            if (!visible.length) return;
            var idx = visible.indexOf(btn);
            if (idx === -1) idx = 0;
            var nextIdx = idx;
            if (key === 'ArrowRight') nextIdx = (idx + 1) % visible.length;
            else if (key === 'ArrowLeft') nextIdx = (idx - 1 + visible.length) % visible.length;
            else if (key === 'Home') nextIdx = 0;
            else if (key === 'End') nextIdx = visible.length - 1;
            if (typeof e.preventDefault === 'function') e.preventDefault();
            var nextBtn = visible[nextIdx];
            var nextProv = nextBtn && nextBtn.getAttribute ? nextBtn.getAttribute('data-provider-tab') : 'all';
            selectProviderSubTab(nextProv);
            if (nextBtn && typeof nextBtn.focus === 'function') nextBtn.focus();
          });
        })(btns[i]);
      }
    }
    syncProviderSubTabs();
    if (typeof registerDashboardHook === 'function') {
      registerDashboardHook('accountsUpdated', function () { syncProviderSubTabs(); });
      registerDashboardHook('agyVisibility', function (p) {
        agySubtabVisible = !(p && p.visible === false);
        syncProviderSubTabs();
      });
      registerDashboardHook('museUpdated', function (d) {
        lastMuseSubtabSnapshot = d || { enabled: false, accounts: [] };
        syncProviderSubTabs();
      });
      registerDashboardHook('langChange', function () { syncProviderSubTabs(); });
      registerDashboardHook('logout', function () {
        lastMuseSubtabSnapshot = null;
        agySubtabVisible = true;
        accountsSearchQuery = '';
        accountsStatusFilter = 'all';
        var sIn = document.getElementById('accountsSearchInput');
        if (sIn) sIn.value = '';
        syncProviderSubTabs();
      });
    }
  })();

  function isAccountsFilterActive() {
    var q = typeof accountsSearchQuery === 'string' ? accountsSearchQuery : '';
    var st = typeof accountsStatusFilter === 'string' ? accountsStatusFilter : 'all';
    return Boolean(q.trim() !== '' || st !== 'all');
  }

  function getCardAttr(node, attr, datasetKey) {
    if (!node) return '';
    if (typeof node.getAttribute === 'function') {
      var v = node.getAttribute(attr);
      if (v != null) return String(v);
    }
    if (node.dataset && node.dataset[datasetKey] != null) {
      return String(node.dataset[datasetKey]);
    }
    return '';
  }

  function isFilterCardNode(node) {
    if (!node) return false;
    if (node.classList && typeof node.classList.contains === 'function') {
      return node.classList.contains('card') || node.classList.contains('muse-card');
    }
    return typeof node.className === 'string' && /(?:^|\s)(?:card|muse-card)(?:\s|$)/.test(node.className);
  }

  function collectListCards(listEl) {
    var out = [];
    if (!listEl) return out;
    var kids = listEl.children || [];
    for (var i = 0; i < kids.length; i++) {
      if (isFilterCardNode(kids[i])) out.push(kids[i]);
    }
    return out;
  }

  function applyAccountsFilters() {
    var searchInput = document.getElementById('accountsSearchInput');
    if (searchInput && typeof searchInput.value === 'string' && searchInput.value !== accountsSearchQuery) {
      accountsSearchQuery = searchInput.value;
    }
    var curQuery = typeof accountsSearchQuery === 'string' ? accountsSearchQuery : '';
    var clearSearchBtn = document.getElementById('btnAccountsSearchClear');
    if (clearSearchBtn && clearSearchBtn.classList) {
      clearSearchBtn.classList.toggle('is-hidden', curQuery.length === 0);
    }

    var filterBar = document.getElementById('accountsStatusFilters');
    if (filterBar && typeof filterBar.querySelectorAll === 'function') {
      var chips = filterBar.querySelectorAll('[data-status-filter]');
      for (var ci = 0; ci < chips.length; ci++) {
        var chip = chips[ci];
        var chipVal = chip.getAttribute ? chip.getAttribute('data-status-filter') : '';
        var isChipActive = chipVal === accountsStatusFilter;
        if (chip.classList) chip.classList.toggle('active', isChipActive);
        if (chip.setAttribute) chip.setAttribute('aria-pressed', isChipActive ? 'true' : 'false');
      }
    }

    var rawQuery = curQuery.trim().toLowerCase().replace(/\s+/g, ' ');
    var queryTokens = rawQuery ? rawQuery.split(' ') : [];
    var agyOk = agySubtabVisible && !(typeof agyData !== 'undefined' && agyData && agyData.visible === false);
    var museOk = isMuseTabVisible();

    var providerLists = [
      { prov: 'claude', el: document.getElementById('listClaude'), inScope: activeProviderTab === 'all' || activeProviderTab === 'claude' },
      { prov: 'codex', el: document.getElementById('listCodex'), inScope: activeProviderTab === 'all' || activeProviderTab === 'codex' },
      { prov: 'grok', el: document.getElementById('listGrok'), inScope: activeProviderTab === 'all' || activeProviderTab === 'grok' },
      { prov: 'agy', el: document.getElementById('listAgy'), inScope: activeProviderTab === 'agy' || (activeProviderTab === 'all' && agyOk) },
      { prov: 'muse', el: document.getElementById('listMuse'), inScope: activeProviderTab === 'muse' || (activeProviderTab === 'all' && museOk) },
    ];

    var counts = { all: 0, healthy: 0, expired: 0, limit: 0, no_gd: 0, disabled: 0 };
    var visibleScopeCount = 0;

    for (var li = 0; li < providerLists.length; li++) {
      var entry = providerLists[li];
      var cards = collectListCards(entry.el);
      for (var k = 0; k < cards.length; k++) {
        var card = cards[k];
        var filterText = getCardAttr(card, 'data-filter-text', 'filterText').toLowerCase();
        var rawFlags = getCardAttr(card, 'data-filter-flags', 'filterFlags');
        var flags = rawFlags ? rawFlags.split(/\s+/).filter(Boolean) : [];

        var matchesSearch = true;
        for (var ti = 0; ti < queryTokens.length; ti++) {
          if (filterText.indexOf(queryTokens[ti]) === -1) {
            matchesSearch = false;
            break;
          }
        }
        var matchesStatus = accountsStatusFilter === 'all' || flags.indexOf(accountsStatusFilter) !== -1;
        var isVisible = matchesSearch && matchesStatus;

        if (card.classList) {
          card.classList.toggle('accounts-filter-hidden', !isVisible);
        }

        if (entry.inScope) {
          if (matchesSearch) {
            counts.all += 1;
            if (flags.indexOf('healthy') !== -1) counts.healthy += 1;
            if (flags.indexOf('expired') !== -1) counts.expired += 1;
            if (flags.indexOf('limit') !== -1) counts.limit += 1;
            if (flags.indexOf('no_gd') !== -1) counts.no_gd += 1;
            if (flags.indexOf('disabled') !== -1) counts.disabled += 1;
          }
          if (isVisible) visibleScopeCount += 1;
        }
      }
    }

    var countIds = [
      ['all', 'filterCountAll'],
      ['healthy', 'filterCountHealthy'],
      ['expired', 'filterCountExpired'],
      ['limit', 'filterCountLimit'],
      ['no_gd', 'filterCountNoGd'],
      ['disabled', 'filterCountDisabled'],
    ];
    for (var m = 0; m < countIds.length; m++) {
      var cNode = document.getElementById(countIds[m][1]);
      if (cNode) cNode.textContent = String(counts[countIds[m][0]]);
    }

    var filterActive = isAccountsFilterActive();
    var emptyBanner = document.getElementById('accountsFilterEmpty');
    if (emptyBanner && emptyBanner.classList) {
      emptyBanner.classList.toggle('is-hidden', !(filterActive && visibleScopeCount === 0));
    }

    var tabAccounts = document.getElementById('tabAccounts');
    if (tabAccounts && tabAccounts.classList) {
      tabAccounts.classList.toggle('is-filter-active', filterActive);
    }
    var dragHint = document.getElementById('accountsDragHint');
    if (dragHint) {
      dragHint.textContent = t(filterActive ? 'accountsHintFilterLocked' : 'accountsHint');
    }
  }

  var ACCOUNTS_DENSITY_KEY = 'agentlb-accounts-density';
  var accountsDensity = (function () {
    try {
      var saved = typeof localStorage !== 'undefined' && localStorage ? localStorage.getItem(ACCOUNTS_DENSITY_KEY) : null;
      return saved === 'compact' ? 'compact' : 'detailed';
    } catch (_e) {
      return 'detailed';
    }
  })();

  function applyAccountsDensity(mode, opts) {
    var next = mode === 'compact' ? 'compact' : 'detailed';
    accountsDensity = next;
    if (!opts || opts.persist !== false) {
      try {
        if (typeof localStorage !== 'undefined' && localStorage) {
          localStorage.setItem(ACCOUNTS_DENSITY_KEY, next);
        }
      } catch (_e) {}
    }
    var tabAccounts = document.getElementById('tabAccounts');
    if (tabAccounts && tabAccounts.classList) {
      tabAccounts.classList.toggle('accounts-density-compact', next === 'compact');
    }
    var btnCompact = document.getElementById('btnDensityCompact');
    if (btnCompact) {
      if (btnCompact.classList) btnCompact.classList.toggle('active', next === 'compact');
      if (typeof btnCompact.setAttribute === 'function') btnCompact.setAttribute('aria-pressed', next === 'compact' ? 'true' : 'false');
    }
    var btnDetailed = document.getElementById('btnDensityDetailed');
    if (btnDetailed) {
      if (btnDetailed.classList) btnDetailed.classList.toggle('active', next === 'detailed');
      if (typeof btnDetailed.setAttribute === 'function') btnDetailed.setAttribute('aria-pressed', next === 'detailed' ? 'true' : 'false');
    }
  }

  if (typeof window !== 'undefined') {
    window.__agentLbApplyAccountsFilters = applyAccountsFilters;
    window.__agentLbIsAccountsFilterActive = isAccountsFilterActive;
    window.__agentLbSetAccountsDensity = applyAccountsDensity;
    window.__agentLbGetAccountsDensity = function () { return accountsDensity; };
  }

  (function initAccountsQuickToolbar() {
    var searchInput = document.getElementById('accountsSearchInput');
    if (searchInput && typeof searchInput.addEventListener === 'function') {
      searchInput.addEventListener('input', function () {
        accountsSearchQuery = searchInput.value || '';
        applyAccountsFilters();
      });
    }

    var clearSearchBtn = document.getElementById('btnAccountsSearchClear');
    if (clearSearchBtn && typeof clearSearchBtn.addEventListener === 'function') {
      clearSearchBtn.addEventListener('click', function () {
        accountsSearchQuery = '';
        if (searchInput) {
          searchInput.value = '';
          if (typeof searchInput.focus === 'function') searchInput.focus();
        }
        applyAccountsFilters();
      });
    }

    var filterBar = document.getElementById('accountsStatusFilters');
    if (filterBar && typeof filterBar.querySelectorAll === 'function') {
      var chips = filterBar.querySelectorAll('[data-status-filter]');
      for (var i = 0; i < chips.length; i++) {
        (function (chip) {
          if (typeof chip.addEventListener !== 'function') return;
          chip.addEventListener('click', function () {
            var next = chip.getAttribute ? chip.getAttribute('data-status-filter') : 'all';
            accountsStatusFilter = VALID_STATUS_FILTERS.indexOf(next) !== -1 ? next : 'all';
            applyAccountsFilters();
          });
        })(chips[i]);
      }
    }

    var clearAllBtn = document.getElementById('btnClearAccountsFilters');
    if (clearAllBtn && typeof clearAllBtn.addEventListener === 'function') {
      clearAllBtn.addEventListener('click', function () {
        accountsSearchQuery = '';
        accountsStatusFilter = 'all';
        if (searchInput) searchInput.value = '';
        applyAccountsFilters();
      });
    }

    var quickAddBtn = document.getElementById('btnQuickAddAccount');
    if (quickAddBtn && typeof quickAddBtn.addEventListener === 'function') {
      quickAddBtn.addEventListener('click', function () {
        var targetMap = {
          claude: 'btnAddClaudeCol',
          codex: 'btnAddCodexCol',
          agy: 'btnAgyLogin',
          grok: 'btnAddGrokCol',
          muse: 'btnMuseAdd',
          all: 'btnAddClaudeCol',
        };
        var btnId = targetMap[activeProviderTab] || 'btnAddClaudeCol';
        var targetBtn = document.getElementById(btnId);
        if (targetBtn && typeof targetBtn.click === 'function') targetBtn.click();
      });
    }

    var quickCheckBtn = document.getElementById('btnQuickCheckLimits');
    if (quickCheckBtn && typeof quickCheckBtn.addEventListener === 'function') {
      quickCheckBtn.addEventListener('click', function () {
        if (activeProviderTab === 'agy') {
          var agyBox = document.getElementById('listAgy');
          var agyPoolBtn = agyBox && typeof agyBox.querySelector === 'function'
            ? agyBox.querySelector('.agy-pool-check')
            : null;
          if (agyPoolBtn && typeof agyPoolBtn.click === 'function') agyPoolBtn.click();
          return;
        }
        if (activeProviderTab === 'muse') {
          var museBtn = document.getElementById('btnMuseCheckAll');
          if (museBtn && typeof museBtn.click === 'function') museBtn.click();
          return;
        }
        if (typeof doTestFleet === 'function') {
          quickCheckBtn.disabled = true;
          if (quickCheckBtn.setAttribute) quickCheckBtn.setAttribute('aria-busy', 'true');
          Promise.resolve(doTestFleet(null)).finally(function () {
            quickCheckBtn.disabled = false;
            if (quickCheckBtn.setAttribute) quickCheckBtn.setAttribute('aria-busy', 'false');
          });
        }
      });
    }

    var btnCompact = document.getElementById('btnDensityCompact');
    if (btnCompact && typeof btnCompact.addEventListener === 'function') {
      btnCompact.addEventListener('click', function () {
        applyAccountsDensity('compact');
      });
    }
    var btnDetailed = document.getElementById('btnDensityDetailed');
    if (btnDetailed && typeof btnDetailed.addEventListener === 'function') {
      btnDetailed.addEventListener('click', function () {
        applyAccountsDensity('detailed');
      });
    }
    applyAccountsDensity(accountsDensity, { persist: false });

    if (typeof registerDashboardHook === 'function') {
      registerDashboardHook('langChange', function () { applyAccountsFilters(); });
    }
    applyAccountsFilters();

    function isNodeVisible(node) {
      if (!node || node.hidden) return false;
      if (node.classList && node.classList.contains('is-hidden')) return false;
      if (node.style && node.style.display === 'none') return false;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          var cs = window.getComputedStyle(node);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
        } catch (_e) {}
      }
      return true;
    }

    function isAnyAccountShortcutBlockerOpen() {
      var keybox = document.getElementById('keybox');
      if (keybox && isNodeVisible(keybox)) return true;
      var appEl = document.getElementById('app');
      if (appEl && !isNodeVisible(appEl)) return true;
      if (typeof document.querySelector === 'function') {
        if (document.querySelector('.modal.open, .modal.show, dialog[open], #accountDetailsDialog[open]')) return true;
      }
      var detailsBackdrop = document.getElementById('accountDetailsBackdrop');
      if (detailsBackdrop && !detailsBackdrop.hidden && isNodeVisible(detailsBackdrop)) return true;
      if (typeof document.querySelectorAll === 'function') {
        var backdrops = document.querySelectorAll('.modal-backdrop');
        for (var bi = 0; bi < backdrops.length; bi++) {
          if (isNodeVisible(backdrops[bi])) return true;
        }
      }
      return false;
    }

    function closeDetailsMenu(menu) {
      if (!menu) return;
      menu.open = false;
      if (typeof menu.removeAttribute === 'function') menu.removeAttribute('open');
      if (typeof Event === 'function' && typeof menu.dispatchEvent === 'function') {
        try { menu.dispatchEvent(new Event('toggle')); } catch (_e) {}
      }
    }

    function isDetailsMenuOpen(menu) {
      return Boolean(menu && (menu.open || (typeof menu.hasAttribute === 'function' && menu.hasAttribute('open'))));
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', function (e) {
        if (!e || e.defaultPrevented) return;
        var tabAccounts = document.getElementById('tabAccounts');
        if (!tabAccounts || !isNodeVisible(tabAccounts)) return;
        if (isAnyAccountShortcutBlockerOpen()) return;

        if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
          var activeEl = document.activeElement;
          var activeTag = activeEl && activeEl.tagName ? String(activeEl.tagName).toUpperCase() : '';
          var isEditable = Boolean(
            activeTag === 'INPUT'
            || activeTag === 'TEXTAREA'
            || activeTag === 'SELECT'
            || (activeEl && (
              activeEl.isContentEditable
              || (typeof activeEl.getAttribute === 'function' && activeEl.getAttribute('contenteditable') === 'true')
            ))
          );
          if (isEditable) return;
          var sInput = document.getElementById('accountsSearchInput');
          if (sInput && !sInput.disabled) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            if (typeof sInput.focus === 'function') sInput.focus();
            if (sInput.value && typeof sInput.select === 'function') sInput.select();
          }
          return;
        }

        if (e.key === 'Escape') {
          var openMenus = [];
          if (typeof tabAccounts.querySelectorAll === 'function') {
            var candidates = tabAccounts.querySelectorAll('details.card-more-menu, details.muse-more-menu');
            for (var mi = 0; mi < candidates.length; mi++) {
              if (isDetailsMenuOpen(candidates[mi])) openMenus.push(candidates[mi]);
            }
          }
          if (openMenus.length > 0) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            var focusTargetMenu = openMenus[openMenus.length - 1];
            var curActive = document.activeElement;
            for (var fi = 0; fi < openMenus.length; fi++) {
              if (curActive && typeof openMenus[fi].contains === 'function' && openMenus[fi].contains(curActive)) {
                focusTargetMenu = openMenus[fi];
                break;
              }
            }
            for (var ci = 0; ci < openMenus.length; ci++) {
              closeDetailsMenu(openMenus[ci]);
            }
            var summary = focusTargetMenu && typeof focusTargetMenu.querySelector === 'function'
              ? focusTargetMenu.querySelector('summary')
              : null;
            if (summary && typeof summary.focus === 'function') {
              try {
                summary.focus({ preventScroll: true });
              } catch (_fErr) {
                try { summary.focus(); } catch (_fErr2) {}
              }
            }
            return;
          }

          var curSearch = document.getElementById('accountsSearchInput');
          if (curSearch) {
            var hasValue = Boolean(accountsSearchQuery || (curSearch.value && curSearch.value.length > 0));
            var hasFocus = document.activeElement === curSearch;
            if (hasValue) {
              if (typeof e.preventDefault === 'function') e.preventDefault();
              accountsSearchQuery = '';
              curSearch.value = '';
              applyAccountsFilters();
            } else if (hasFocus) {
              if (typeof e.preventDefault === 'function') e.preventDefault();
              if (typeof curSearch.blur === 'function') curSearch.blur();
            }
          }
        }
      });

      document.addEventListener('click', function (e) {
        var tabAccounts = document.getElementById('tabAccounts');
        if (!tabAccounts || typeof tabAccounts.querySelectorAll !== 'function') return;
        var target = e && e.target ? e.target : null;
        var menus = tabAccounts.querySelectorAll('details.card-more-menu');
        for (var i = 0; i < menus.length; i++) {
          var menu = menus[i];
          if (!isDetailsMenuOpen(menu)) continue;
          if (target && typeof menu.contains === 'function' && menu.contains(target)) continue;
          closeDetailsMenu(menu);
        }
      });
    }
  })();
