/* global accountDetails:readonly, advanceReloginQueue:readonly, apiCall:readonly, attachCardDragListeners:readonly, attachListDropTarget:readonly, bindAccountDetailsCard:readonly, clearReloginQueue:readonly, clearVolatileSecrets:readonly, closeModal:readonly, copyToClipboard:readonly, currentLang:readonly, dashboardAuthed:readonly, dashboardRole:readonly, draggedCard:readonly, el:readonly, emitDashboardHook:readonly, fmtAgo:readonly, fmtClock:readonly, fmtIn:readonly, fmtNum:readonly, getReloginQueueToken:readonly, isReloginQueueAdvancing:readonly, lastStatus:readonly, note:readonly, openModal:readonly, pollGeneration:readonly, registerModalDismissHandler:readonly, renderActiveProviders:readonly, renderRoutes:readonly, showKeybox:readonly, statusDot:readonly, svgIcon:readonly, t:readonly, updateFixAllExpiredButton:readonly, updateTestModelsAndAccounts:readonly */
/* exported agyT, agyData, agyNextId, agyRenaming, agyFocusedQuotas, agyStartLogin, startAgyPolling, stopAgyPolling, loadAgyAccounts, agyReorder, renderAgyAccounts, agyRouteRow */
  // --- AGY (Google Antigravity) accounts ------------------------------------
  // Tokens never reach the page: the list carries e-mails and quota state only.
  var agyLogin = null;
  function agyT(pl, en) { return currentLang === 'pl' ? pl : en; }
  function agyLeft(ms) {
    var m = Math.max(1, Math.round(ms / 60000));
    var h = Math.floor(m / 60);
    return h ? (h + 'h ' + (m % 60) + 'm') : (m + 'm');
  }
  var agyData = { accounts: [], models: [], enabled: true, visible: true, tierRouting: 'list_order' };
  var agyTests = {}; // account id -> { running, ok, text }
  var agyCheckPending = null;
  var agyCheckExpanded = {};
  var agyCheckFeedback = Object.create(null);
  var agyHistoryBatches = null;
  var agyRenaming = null;
  function agyRenameAccount(a, row, card) {
    if (agyRenaming) return;
    agyRenaming = a.id;
    card.draggable = false;
    row.textContent = '';
    var form = el('form', 'card-rename-form');
    var input = el('input', 'card-rename-input');
    input.type = 'text';
    input.maxLength = 100;
    input.value = a.name || '';
    input.placeholder = a.email;
    input.title = agyT('Pusta nazwa przywraca adres e-mail', 'An empty name restores the email address');
    var save = el('button', 'btn btn-xs btn-accent', typeof svgIcon === 'function' ? '' : '✓');
    if (typeof svgIcon === 'function') save.appendChild(svgIcon('check', 'ico-sm'));
    save.type = 'submit';
    save.title = agyT('Zapisz nazwę', 'Save name');
    if (save.setAttribute) save.setAttribute('aria-label', save.title);
    var cancel = el('button', 'btn btn-xs btn-outline', typeof svgIcon === 'function' ? '' : '✕');
    if (typeof svgIcon === 'function') cancel.appendChild(svgIcon('x', 'ico-sm'));
    cancel.type = 'button';
    cancel.title = typeof t === 'function' ? t('btnCancelRename') : agyT('Anuluj zmianę nazwy', 'Cancel Rename');
    if (cancel.setAttribute) cancel.setAttribute('aria-label', cancel.title);
    form.appendChild(input); form.appendChild(save); form.appendChild(cancel);
    row.appendChild(form);
    input.focus(); input.select();
    function close() {
      agyRenaming = null;
      renderAgyAccounts(agyData.accounts);
    }
    cancel.addEventListener('click', close);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !input.disabled) { e.stopPropagation(); close(); }
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault(); e.stopPropagation();
      input.disabled = save.disabled = cancel.disabled = true;
      apiCall('/agent-lb/api/agy/accounts/rename', 'POST', { id: a.id, name: input.value.trim() }).then(function (d) {
        if (d && d.ok) { close(); return loadAgyAccounts(); }
        if (d) note('error', d.error || 'error');
      }).catch(function () { note('error', agyT('Nie udało się zapisać nazwy', 'Could not save name')); }).finally(function () {
        input.disabled = save.disabled = cancel.disabled = false;
      });
    });
  }
  var AGY_POLL_MS = 15000;
  var AGY_POLL_TIMEOUT_MS = 10000;
  var agyTimer = null;
  var agyPollPending = false;
  var agyPollAbort = null;
  function applyAgyVisibility(visible) {
    var show = visible !== false;
    var grid = document.getElementById('accountsGrid');
    if (grid && grid.classList) {
      if (show) grid.classList.remove('dashboard-grid-no-agy');
      else grid.classList.add('dashboard-grid-no-agy');
    }
    var col = document.getElementById('colAgy');
    if (col && col.setAttribute) {
      if (show) col.removeAttribute('aria-hidden');
      else col.setAttribute('aria-hidden', 'true');
    }
    var heading = document.getElementById('accountsHeadingTitle');
    if (heading) {
      var hKey = show ? 'accountsHeading' : 'accountsHeadingNoAgy';
      if (heading.setAttribute) heading.setAttribute('data-i18n', hKey);
      if (typeof t === 'function') heading.textContent = t(hKey);
    }
    if (typeof emitDashboardHook === 'function') {
      emitDashboardHook('agyVisibility', { visible: show });
    }
  }
  function startAgyPolling() {
    if (typeof dashboardAuthed !== 'undefined' && !dashboardAuthed) return;
    if (agyData && agyData.enabled === false) return;
    var kb = document.getElementById('keybox');
    if (kb && kb.style && kb.style.display === 'block') return;
    if (!agyTimer) {
      loadAgyAccounts();
      agyTimer = setInterval(loadAgyAccounts, AGY_POLL_MS);
    }
  }
  function stopAgyPolling(clearState) {
    if (agyTimer) {
      clearInterval(agyTimer);
      agyTimer = null;
    }
    if (agyPollAbort) {
      try { agyPollAbort.abort(); } catch (_e) {}
      agyPollAbort = null;
    }
    agyPollPending = false;
    if (clearState) {
      if (typeof agyStopTimer === 'function') agyStopTimer();
      agyLogin = null;
      agyNextId = null;
      agyData = { accounts: [], models: [], events: [], queue: [], enabled: true, visible: true };
      agyCheckPending = null;
      if (typeof agyCheckFeedback !== 'undefined') agyCheckFeedback = Object.create(null);
      if (typeof agyHistoryBatches !== 'undefined') agyHistoryBatches = null;
      agyTests = {};
      var listBox = document.getElementById('listAgy');
      if (listBox) listBox.textContent = '';
      applyAgyVisibility(true);
    }
  }
  function loadAgyAccounts() {
    if (typeof dashboardAuthed !== 'undefined' && !dashboardAuthed) return Promise.resolve(null);
    var kb = document.getElementById('keybox');
    if (kb && kb.style && kb.style.display === 'block') return Promise.resolve(null);
    if (typeof draggedCard !== 'undefined' && draggedCard) return Promise.resolve(null); // Never replace the DOM mid-drag
    if (agyPollPending) return Promise.resolve(null);
    var generation = typeof pollGeneration !== 'undefined' ? pollGeneration : 0;
    agyPollPending = true;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    agyPollAbort = controller;
    var timeout = controller ? setTimeout(function () { controller.abort(); }, AGY_POLL_TIMEOUT_MS) : null;
    var init = { credentials: 'same-origin' };
    if (controller) init.signal = controller.signal;
    return fetch('/agent-lb/api/agy/accounts', init)
      .then(function (r) {
        if (typeof pollGeneration !== 'undefined' && generation !== pollGeneration) return null;
        if (typeof dashboardAuthed !== 'undefined' && !dashboardAuthed) return null;
        if (r.status === 401 || r.status === 403) {
          if (typeof clearVolatileSecrets === 'function') clearVolatileSecrets();
          stopAgyPolling(true);
          if (typeof showKeybox === 'function') showKeybox();
          return null;
        }
        return r.ok ? r.json() : null;
      })
      .then(function (d) {
        if (typeof pollGeneration !== 'undefined' && generation !== pollGeneration) return null;
        if (typeof dashboardAuthed !== 'undefined' && !dashboardAuthed) return null;
        if (d && d.ok) {
          var agyEnabled = d.enabled !== false;
          var agyVisible = agyEnabled && d.visible !== false;
          agyData = {
            accounts: d.accounts || [],
            models: d.models || [],
            events: d.events || [],
            queue: d.queue || [],
            enabled: agyEnabled,
            visible: agyVisible,
            tierRouting: d.tierRouting || 'list_order',
          };
          applyAgyVisibility(agyVisible);
          if (!agyEnabled) {
            stopAgyPolling(false);
          }
          renderAgyAccounts(agyData.accounts);
          if (typeof updateFixAllExpiredButton === 'function') updateFixAllExpiredButton();
          if (agyRenaming && typeof renderActiveProviders === 'function') renderActiveProviders();
          if (typeof updateTestModelsAndAccounts === 'function') updateTestModelsAndAccounts();
          if (typeof emitDashboardHook === 'function') emitDashboardHook('accountsUpdated');
          if (accountDetails) accountDetails.refresh();
          if (lastStatus) renderRoutes(lastStatus);
        }
        return d || null;
      })
      .catch(function () { return null; })
      .finally(function () {
        if (timeout) clearTimeout(timeout);
        if (!controller || agyPollAbort === controller) {
          agyPollAbort = null;
          agyPollPending = false;
        }
      });
  }
  function agyAction(path, body, okMsg) {
    return apiCall('/agent-lb/api/agy/' + path, 'POST', body).then(function (d) {
      if (d && d.ok) { if (okMsg) note('ok', okMsg); }
      else if (d) note('error', d.error || 'error');
      return loadAgyAccounts();
    });
  }
  function agyCheckAccounts(account, opts) {
    if (agyCheckPending) return Promise.resolve();
    var verifyLive = Boolean(opts && opts.verifyLive);
    var generation = typeof pollGeneration !== 'undefined' ? pollGeneration : 0;
    var fbKey = account ? account.id : '__pool__';
    if (typeof agyCheckFeedback !== 'undefined' && agyCheckFeedback) delete agyCheckFeedback[fbKey];
    function setFeedback(kind, text, status) {
      if (typeof agyCheckFeedback !== 'undefined' && agyCheckFeedback) {
        agyCheckFeedback[fbKey] = { kind: kind, text: text, status: status || 0, at: Date.now() };
      }
    }
    function isStaleSession() {
      return (typeof pollGeneration !== 'undefined' && generation !== pollGeneration)
        || (typeof dashboardAuthed !== 'undefined' && !dashboardAuthed);
    }
    agyCheckPending = { id: account ? account.id : null, verifyLive: verifyLive };
    if (account) agyCheckExpanded[account.id] = true;
    else agyData.accounts.forEach(function (a) { agyCheckExpanded[a.id] = true; });
    renderAgyAccounts(agyData.accounts);
    var payload = account ? { id: account.id } : {};
    if (verifyLive) payload.verifyLive = true;
    return apiCall('/agent-lb/api/agy/accounts/check', 'POST', payload).then(function (d) {
      if (!d || isStaleSession()) return;
      if (!d.ok) {
        var isBusy = !!(d.busy || d.status === 409);
        var errMsg = isBusy
          ? agyT('Inne sprawdzenie już trwa. Spróbuj ponownie po jego zakończeniu.', 'Another check is already running. Try again when it finishes.')
          : (d.error || agyT('Nie udało się sprawdzić konta.', 'Could not check the account.'));
        setFeedback(isBusy ? 'busy' : 'error', errMsg, d.status || (isBusy ? 409 : 0));
        note('error', errMsg);
        return;
      }
      var restrictedLabels = {
        auth_invalid: agyT('Zaloguj konto ponownie', 'Log in again'),
        validation_required: agyT('Wymagana weryfikacja Google', 'Google verification required'),
        subscription_required: agyT('Wymagana subskrypcja', 'Subscription required'),
        forbidden: agyT('Odmowa dostępu Google', 'Google access denied'),
        tos_violation: agyT('Blokada regulaminowa', 'Terms restriction')
      };
      var restrictedLabel = d.diagnosticsStatus ? restrictedLabels[d.diagnosticsStatus] : null;
      var hasRestriction = !!(d.restricted || restrictedLabel);
      var okKind = (d.failed || hasRestriction) ? 'error' : 'ok';
      var liveSummary = d.liveVerification
        ? agyT(
            ' (test generacji: OK ' + d.liveVerification.passed + '/' + d.liveVerification.tested + (d.liveVerification.restricted ? ', blokady: ' + d.liveVerification.restricted : '') + ')',
            ' (live test: OK ' + d.liveVerification.passed + '/' + d.liveVerification.tested + (d.liveVerification.restricted ? ', restricted: ' + d.liveVerification.restricted : '') + ')'
          )
        : '';
      var okMsg = (d.failed
        ? agyT('Sprawdzenie zakończone z błędami. Zobacz szczegóły konta.', 'Check completed with errors. See account details.')
        : hasRestriction
          ? (restrictedLabel
            ? (agyT('Sprawdzenie wykryło ograniczenie konta: ', 'Check detected an account restriction: ') + restrictedLabel + '.')
            : agyT('Sprawdzenie wykryło ograniczenia konta. Zobacz szczegóły konta.', 'Check detected account restrictions. See account details.'))
          : agyT('Sprawdzenie zakończone. Wyniki są w szczegółach konta.', 'Check completed. Results are in the account details.')) + liveSummary;
      setFeedback(okKind, okMsg, 200);
      note(okKind, okMsg);
    }).catch(function () {
      if (isStaleSession()) return;
      var netMsg = agyT('Nie udało się połączyć z serwerem. Spróbuj ponownie.', 'Could not reach the server. Please try again.');
      setFeedback('error', netMsg, 0);
      note('error', netMsg);
    }).finally(function () {
      if (agyCheckPending && agyCheckPending.id === (account ? account.id : null)) {
        agyCheckPending = null;
      }
      if (isStaleSession()) return;
      renderAgyAccounts(agyData.accounts);
      return loadAgyAccounts();
    });
  }
  function agyReorder(ids) {
    return agyAction('accounts/reorder', { ids: ids });
  }
  function agyTestAccount(a) {
    if ((agyTests[a.id] && agyTests[a.id].running) || (typeof agyCheckPending !== 'undefined' && agyCheckPending)) return Promise.resolve();
    var generation = typeof pollGeneration !== 'undefined' ? pollGeneration : 0;
    var authFailed = false;
    function tr(pl, en) { return typeof agyT === 'function' ? agyT(pl, en) : pl; }
    function isStaleSession() {
      return (typeof pollGeneration !== 'undefined' && generation !== pollGeneration)
        || (typeof dashboardAuthed !== 'undefined' && !dashboardAuthed);
    }
    function setFeedback(kind, text, status) {
      if (typeof agyCheckFeedback !== 'undefined' && agyCheckFeedback) {
        agyCheckFeedback[a.id] = { kind: kind, text: text, status: status || 0, at: Date.now() };
      }
    }
    if (typeof agyCheckFeedback !== 'undefined' && agyCheckFeedback) delete agyCheckFeedback[a.id];
    var testToken = { running: true };
    var pendingToken = { id: a.id };
    agyTests[a.id] = testToken;
    if (typeof agyCheckPending !== 'undefined') agyCheckPending = pendingToken;
    if (typeof agyCheckExpanded !== 'undefined' && agyCheckExpanded) agyCheckExpanded[a.id] = true;
    renderAgyAccounts(agyData.accounts);

    function callPost(url, body) {
      try { return Promise.resolve(apiCall(url, 'POST', body)); } catch (err) { return Promise.reject(err); }
    }

    var checkPromise = callPost('/agent-lb/api/agy/accounts/check', { id: a.id }).then(function (d) {
      if (!d) return { ok: false, authFailed: true };
      if (!d.ok) {
        var isBusy = !!(d.busy || d.status === 409);
        return {
          ok: false,
          busy: isBusy,
          status: d.status || (isBusy ? 409 : 0),
          error: isBusy
            ? tr('Inne sprawdzenie już trwa. Spróbuj ponownie po jego zakończeniu.', 'Another check is already running. Try again when it finishes.')
            : (d.error || tr('Nie udało się sprawdzić konta.', 'Could not check the account.'))
        };
      }
      var restrictedLabels = {
        auth_invalid: tr('Zaloguj konto ponownie', 'Log in again'),
        validation_required: tr('Wymagana weryfikacja Google', 'Google verification required'),
        subscription_required: tr('Wymagana subskrypcja', 'Subscription required'),
        forbidden: tr('Odmowa dostępu Google', 'Google access denied'),
        tos_violation: tr('Blokada regulaminowa', 'Terms restriction')
      };
      var diagLabel = d.diagnosticsStatus ? restrictedLabels[d.diagnosticsStatus] : null;
      return {
        ok: true,
        failed: !!d.failed,
        restricted: !!(d.restricted || diagLabel),
        restrictedLabel: diagLabel || null,
        status: 200
      };
    }).catch(function () {
      return {
        ok: false,
        status: 0,
        error: tr('Nie udało się połączyć z serwerem. Spróbuj ponownie.', 'Could not reach the server. Please try again.')
      };
    });

    var subPromise = callPost('/agent-lb/api/agy/accounts/subscription', { id: a.id }).then(function (d) {
      if (!d) return { ok: false, authFailed: true };
      if (d.ok) return { ok: true };
      return { ok: false, error: d.error || tr('Nie udało się odświeżyć subskrypcji', 'Could not refresh subscription') };
    }).catch(function () {
      return { ok: false, error: tr('Nie udało się odświeżyć subskrypcji', 'Could not refresh subscription') };
    });

    return Promise.all([checkPromise, subPromise]).then(function (phase1) {
      var checkRes = phase1[0];
      var subRes = phase1[1];
      if (checkRes.authFailed || subRes.authFailed) {
        authFailed = true;
        return;
      }
      if (isStaleSession()) return;

      return callPost('/agent-lb/api/agy/accounts/test', { id: a.id }).then(function (d) {
        if (isStaleSession()) return;
        if (!d) {
          authFailed = true;
          return;
        }
        if (d.ok) {
          agyTests[a.id] = { ok: true, at: Date.now(), ms: d.ms, model: d.model, text: t('agyTestOk', { ms: d.ms, model: d.model }) };
          return { ok: true, ms: d.ms, model: d.model };
        }
        var errText = d.error || 'error';
        agyTests[a.id] = { ok: false, at: Date.now(), error: errText, text: t('agyTestFail', { error: errText }) };
        return { ok: false, error: errText };
      }, function (e) {
        if (isStaleSession()) return;
        var catchErr = (e && e.message) ? e.message : 'error';
        agyTests[a.id] = { ok: false, at: Date.now(), error: catchErr, text: t('agyTestFail', { error: catchErr }) };
        return { ok: false, error: catchErr };
      }).then(function (testRes) {
        if (isStaleSession() || authFailed || !testRes) return;
        var issues = [];
        if (!checkRes.ok) {
          issues.push(checkRes.busy ? checkRes.error : (tr('Dostęp: ', 'Access: ') + checkRes.error));
        } else if (checkRes.failed) {
          issues.push(tr('Dostęp: sprawdzenie zakończone z błędami (zobacz szczegóły konta)', 'Access: check completed with errors (see account details)'));
        } else if (checkRes.restricted) {
          issues.push(checkRes.restrictedLabel
            ? (tr('Dostęp: ', 'Access: ') + checkRes.restrictedLabel)
            : tr('Dostęp: wykryto ograniczenie konta (zobacz szczegóły konta)', 'Access: account restriction detected (see account details)'));
        }
        if (!subRes.ok) {
          issues.push(tr('Subskrypcja: ', 'Subscription: ') + subRes.error);
        }
        if (!testRes.ok) {
          issues.push(tr('Test: ', 'Test: ') + testRes.error);
        }
        if (!issues.length) {
          var okMsg = tr('Sprawdzenie zakończone: dostęp, subskrypcja i test OK', 'Check completed: access, subscription and test OK')
            + (testRes.ms != null ? ' (' + testRes.ms + ' ms)' : '') + '.';
          setFeedback('ok', okMsg, 200);
          if (typeof note === 'function') note('ok', okMsg);
        } else {
          var onlyBusy = checkRes.busy && subRes.ok && testRes.ok;
          var kind = onlyBusy ? 'busy' : 'error';
          var status = (!checkRes.ok && checkRes.status) ? checkRes.status : 0;
          var prefix = testRes.ok
            ? (tr('Test OK', 'Test OK') + (testRes.ms != null ? ' (' + testRes.ms + ' ms)' : '') + ' · ')
            : '';
          var errMsg = prefix + issues.join(' · ');
          setFeedback(kind, errMsg, status);
          if (typeof note === 'function') note('error', errMsg);
        }
      });
    }).finally(function () {
      if (typeof agyCheckPending !== 'undefined' && agyCheckPending === pendingToken) {
        agyCheckPending = null;
      }
      if (agyTests[a.id] === testToken) delete agyTests[a.id];
      if (isStaleSession() || authFailed) return;
      renderAgyAccounts(agyData.accounts);
      if (typeof loadAgyAccounts === 'function') return loadAgyAccounts();
    });
  }
  function agySafeExportFilename(a) {
    var base = String((a && (a.name || a.email || a.id)) || 'agy-account')
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/\.{2,}/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 80)
      .replace(/[.-]+$/g, '');
    return (base || (a && a.id) || 'agy-account') + '-agy-export.json';
  }
  function agyFetchExport(a) {
    var gen = typeof pollGeneration !== 'undefined' ? pollGeneration : 0;
    var url = '/agent-lb/api/agy/accounts/export?id=' + encodeURIComponent(a.id);
    return fetch(url, { credentials: 'same-origin' }).then(function (res) {
      if (typeof pollGeneration !== 'undefined' && gen !== pollGeneration) return null;
      if (res.status === 401) {
        if (typeof clearVolatileSecrets === 'function') clearVolatileSecrets();
        if (typeof showKeybox === 'function') showKeybox();
        return null;
      }
      return res.json().catch(function () { return null; }).then(function (data) {
        if (typeof pollGeneration !== 'undefined' && gen !== pollGeneration) return null;
        if (!res.ok) {
          throw new Error((data && data.error) ? data.error : ('HTTP ' + res.status));
        }
        if (!data || typeof data.refresh_token !== 'string' || !data.refresh_token) {
          throw new Error(agyT('Brak refresh_token dla konta AGY', 'AGY account has no refresh_token'));
        }
        return data;
      });
    });
  }
  function agyCopyRefreshToken(a, btn) {
    if (!a || !a.id) return;
    if (typeof dashboardRole !== 'undefined' && dashboardRole !== 'admin') return;
    if (btn) btn.disabled = true;
    return agyFetchExport(a)
      .then(function (data) {
        if (!data) return;
        var label = 'refresh_token (' + (a.name || a.email || a.id) + ')';
        copyToClipboard(data.refresh_token, label);
      })
      .catch(function (e) {
        note('error', agyT('Błąd eksportu refresh_token: ', 'Refresh token export error: ') + (e && e.message ? e.message : 'error'));
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }
  function agyExportAccount(a, btn) {
    if (!a || !a.id) return;
    if (typeof dashboardRole !== 'undefined' && dashboardRole !== 'admin') return;
    if (btn) btn.disabled = true;
    return agyFetchExport(a)
      .then(function (data) {
        if (!data) return;
        var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        var link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = agySafeExportFilename(a);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(link.href);
        note('ok', agyT('Wyeksportowano konto AGY "' + (a.name || a.email || a.id) + '"', 'Exported AGY account "' + (a.name || a.email || a.id) + '"'));
      })
      .catch(function (e) {
        note('error', agyT('Błąd eksportu: ', 'Export error: ') + (e && e.message ? e.message : 'error'));
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }
  function agyIconButton(label, title, onClick, extraClass, iconName) {
    var useSvg = Boolean(iconName && typeof svgIcon === 'function');
    var b = el('button', 'btn-icon' + (extraClass ? ' ' + extraClass : ''), useSvg ? '' : label);
    if (useSvg) b.appendChild(svgIcon(iconName, 'ico-sm'));
    b.type = 'button';
    if (title) {
      b.title = title;
      if (b.setAttribute) b.setAttribute('aria-label', title);
    }
    b.addEventListener('click', function (e) { e.stopPropagation(); onClick(b); });
    return b;
  }
  function agyAvailable(a) {
    return a.enabled && !a.quotaUntil && !(a.health && (a.health.requiresReview || a.health.until > Date.now())) && !agyDiagnosticRestricted(a);
  }
  function agyDiagnosticRestricted(a) {
    var d = a.diagnostics;
    return d && ['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation'].indexOf(d.routingStatus || d.status) >= 0;
  }
  function agyAccountStatus(a, events, test, now) {
    if (!a.enabled) return 'disabled';
    if (a.diagnostics && ['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation'].indexOf(a.diagnostics.routingStatus || a.diagnostics.status) >= 0) return 'error';
    if (a.health && a.health.requiresReview) return 'error';
    if (a.health && a.health.until > now) return 'cooldown'; // transient failure, clears itself
    if (a.quotaUntil > now) return 'quota';
    if (Object.keys(a.modelQuotas || {}).some(function (m) { return a.modelQuotas[m] > now; })) return 'modelQuota';
    if ((a.usage && a.usage.models || []).some(function (m) {
      return m.remaining === 0 && (m.resetAt > now || (!m.resetAt && a.usage.updatedAt > now - 900000));
    })) return 'modelQuota';
    var latest = (events || []).filter(function (e) { return e.accountId === a.id; }).slice(-1)[0];
    if (test && !test.running && (!latest || test.at >= latest.at)) {
      if (!test.ok) return 'error';
      if (test.at > now - 900000) return 'verified';
      return 'unknown';
    }
    if (latest && latest.at > now - 900000) return latest.outcome === 'success' ? 'verified' : 'error';
    return 'unknown';
  }
  var agyDetailExpanded = {};
  function agyRememberDetails(details, key) {
    details.open = !!agyDetailExpanded[key];
    details.addEventListener('toggle', function () { agyDetailExpanded[key] = details.open; });
  }
  function agyModelReadings(measurement, accountId) {
    function stampAttr(node, attr, val) {
      if (node && typeof node.setAttribute === 'function' && val) node.setAttribute(attr, val);
      return node;
    }
    var section = el('details', 'agy-model-readings');
    stampAttr(section, 'data-details-id', 'agy:' + accountId + ':models');
    agyRememberDetails(section, accountId + ':readings');
    var models = measurement.data || [];
    section.appendChild(stampAttr(el('summary', '', agyT('Odczyty techniczne Google', 'Technical Google readings') + ' (' + models.length + ')'), 'data-focus-id', 'agy:' + accountId + ':summary:models'));
    section.appendChild(el('div', 'dim', agyT('Sprawdzono: ', 'Checked: ') + new Date(measurement.observedAt).toLocaleString() + (measurement.stale ? agyT(' · dane mogą być nieaktualne', ' · data may be stale') : '')));
    section.appendChild(el('div', 'dim', agyT('Razem pokazujemy wpisy z takim samym zapasem i terminem odnowienia. Nie wiemy, czy korzystają ze wspólnego limitu.', 'Entries with the same remaining quota and reset time are shown together. We do not know whether they share a quota.')));
    var groups = {};
    models.forEach(function (m) {
      var key = JSON.stringify([m.remainingFraction, m.resetAt]);
      if (!groups[key]) groups[key] = [];
      groups[key].push(m);
    });
    Object.keys(groups).forEach(function (key) {
      var entries = groups[key], first = entries[0];
      var group = el('details');
      var stableGroupKey = entries.map(function (m) { return m.id; }).sort().join(',');
      stampAttr(group, 'data-details-id', 'agy:' + accountId + ':group:' + stableGroupKey);
      agyRememberDetails(group, accountId + ':group:' + JSON.stringify(entries.map(function (m) { return m.id; }).sort()));
      var names = [];
      entries.forEach(function (m) { var name = m.displayName || m.id; if (names.indexOf(name) < 0) names.push(name); });
      var left = typeof first.remainingFraction === 'number' ? Math.round(first.remainingFraction * 100) + '% ' + agyT('pozostało', 'left') : agyT('Zapas nieznany', 'Remaining quota unknown');
      group.appendChild(stampAttr(el('summary', '', left + ' · ' + agyT('wpisów: ', 'entries: ') + entries.length), 'data-focus-id', 'agy:' + accountId + ':summary:group:' + stableGroupKey));
      // The reset remains visible without expanding all of the model identifiers.
      var block = el('div', 'agy-model-group');
      block.appendChild(group);
      var preview = el('div', 'dim', names.slice(0, 2).join(', ') + (names.length > 2 ? ' …' : ''));
      preview.title = names.join(', ');
      block.appendChild(preview);
      block.appendChild(el('div', 'agy-quota-reset', first.resetAt ? agyT('Odnowienie: ', 'Resets: ') + new Date(first.resetAt).toLocaleString() : agyT('Termin odnowienia nieznany', 'Reset time unknown')));
      entries.forEach(function (m) {
        var row = el('div', 'agy-model-entry', m.displayName || m.id);
        if (m.displayName && m.displayName !== m.id) row.appendChild(el('code', 'dim agy-model-id', m.id));
        group.appendChild(row);
      });
      section.appendChild(block);
    });
    return section;
  }
  var agyNextId = null;
  function agySafeLink(url, appeal) {
    if (typeof url !== 'string' || url.length > 4096 || /[\s\x00-\x1f\x7f\\]/.test(url)) return null;
    var re = appeal
      ? /^https:\/\/(?:accounts|myaccount|support)\.google\.com(?::443)?(?:[/?#]|$)/i
      : /^https:\/\/(?:accounts|myaccount)\.google\.com(?::443)?(?:[/?#]|$)/i;
    return re.test(url) ? url : null;
  }
  function renderAgyCard(a, i, ids) {
    function stampAttr(node, attr, val) {
      if (node && typeof node.setAttribute === 'function' && val) node.setAttribute(attr, val);
      return node;
    }
    var now = Date.now();
    var status = agyAccountStatus(a, agyData.events, agyTests[a.id], now);
    var spent = a.quotaUntil > now;
    var diagStatus = a.diagnostics ? (a.diagnostics.routingStatus || a.diagnostics.status) : null;
    var isDiagRestricted = typeof agyDiagnosticRestricted === 'function'
      ? agyDiagnosticRestricted(a)
      : Boolean(diagStatus && ['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation'].indexOf(diagStatus) >= 0);
    var isRestricted = isDiagRestricted || Boolean(a.health && a.health.requiresReview);
    var catalogUnavailable = Boolean(a.modelCatalog && a.modelCatalog.error && !(a.modelCatalog.models || []).length);
    var activeModelBlocks = Object.keys(a.modelQuotas || {}).filter(function (m) { return a.modelQuotas[m] > now; });
    var isQuotaBlocked = spent || status === 'quota' || status === 'modelQuota' || activeModelBlocks.length > 0;
    var cardStateClass = !a.enabled
      ? ' account-disabled'
      : (isRestricted || status === 'error' || catalogUnavailable)
        ? ' card-unhealthy'
        : (isQuotaBlocked || status === 'cooldown')
          ? ' card-quota-exhausted'
          : '';
    var card = el('div', 'card draggable agy-card' + cardStateClass);
    card.draggable = true;
    card.dataset.accountName = a.id;
    card.dataset.provider = 'agy';

    var head = el('div', 'card-header');
    var titleGroup = el('div', 'card-title-group');
    var bulkChk = el('input', 'bulk-account-chk');
    bulkChk.type = 'checkbox';
    stampAttr(bulkChk, 'data-focus-id', 'agy:' + a.id + ':bulk');
    bulkChk.dataset.accountTarget = a.id;
    bulkChk.dataset.accountName = a.name || a.email || a.id;
    bulkChk.dataset.provider = 'agy';
    bulkChk.title = t('bulkAgyReadOnlyWarning');
    if (bulkChk.setAttribute) {
      bulkChk.setAttribute('aria-label', t('bulkSelectAccountLabel', { name: a.name || a.email || a.id }));
    }
    if (typeof window !== 'undefined' && window.__bulkSelectedTargets) {
      bulkChk.checked = typeof window.__bulkSelectedTargets.has === 'function'
        ? window.__bulkSelectedTargets.has(a.id)
        : Boolean(window.__bulkSelectedTargets[a.id]);
    }
    bulkChk.addEventListener('click', function (e) { e.stopPropagation(); });
    bulkChk.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    bulkChk.addEventListener('change', function (e) {
      e.stopPropagation();
      if (typeof emitDashboardHook === 'function') {
        emitDashboardHook('bulkSelection', {
          target: a.id,
          name: a.name || a.email || a.id,
          provider: 'agy',
          checked: !!bulkChk.checked,
        });
      }
    });
    titleGroup.appendChild(bulkChk);
    var handle = el('span', 'drag-handle', typeof svgIcon === 'function' ? '' : '⠿');
    if (typeof svgIcon === 'function') handle.appendChild(svgIcon('grip', 'ico-sm'));
    handle.title = t('dragHandleTitle');
    titleGroup.appendChild(handle);
    var isViewerAgy = typeof dashboardRole !== 'undefined' && dashboardRole === 'viewer';
    var prio = el('span', 'prio-badge' + (i === 0 ? ' prio-badge-top' : ''), '#' + (i + 1));
    if (i > 0 && !isViewerAgy) {
      prio.className = (prio.className ? prio.className + ' ' : '') + 'is-clickable';
      prio.addEventListener('click', function (e) {
        e.stopPropagation();
        if (typeof window !== 'undefined' && typeof window.__agentLbIsAccountsFilterActive === 'function' && window.__agentLbIsAccountsFilterActive()) {
          if (typeof note === 'function' && typeof t === 'function') note('warn', t('reorderBlockedByFilter'));
          return;
        }
        var next = ids.slice(); next.unshift(next.splice(i, 1)[0]);
        agyReorder(next);
      });
    }
    titleGroup.appendChild(prio);
    var planInfo = agyResolvePlan(a);
    var agyHealthReason = a.health ? a.health.reason : null;
    var isAgyAuthOrBlock = a.enabled !== false && (
      diagStatus === 'auth_invalid'
      || diagStatus === 'forbidden'
      || diagStatus === 'validation_required'
      || diagStatus === 'tos_violation'
      || agyHealthReason === 'auth_required'
      || agyHealthReason === 'access_denied'
      || agyHealthReason === 'tos_violation'
      || agyHealthReason === 'validation_required'
    );
    var isAgyLimit = a.enabled !== false && isQuotaBlocked;
    var isAgyHealthy = a.enabled !== false && !isRestricted && !isQuotaBlocked && !catalogUnavailable && status !== 'error' && status !== 'cooldown';
    var agyFilterFlags = [];
    if (!a.enabled) {
      agyFilterFlags.push('disabled');
    } else {
      if (isAgyAuthOrBlock) agyFilterFlags.push('expired');
      if (isAgyLimit) agyFilterFlags.push('limit');
      if (isAgyHealthy) agyFilterFlags.push('healthy');
    }
    var agyFilterText = [
      a.name,
      a.email,
      a.id,
      'agy',
      planInfo && planInfo.text,
      planInfo && planInfo.id,
      a.egress && a.egress.country,
      a.egress && a.egress.region,
    ].filter(Boolean).join(' ').toLowerCase().replace(/\s+/g, ' ').trim();
    if (typeof card.setAttribute === 'function') {
      card.setAttribute('data-filter-text', agyFilterText);
      card.setAttribute('data-filter-flags', agyFilterFlags.join(' '));
    } else if (card.dataset) {
      card.dataset.filterText = agyFilterText;
      card.dataset.filterFlags = agyFilterFlags.join(' ');
    }
    var plan = el('span', 'badge', planInfo.text);
    plan.title = agyT('Subskrypcja Google', 'Google subscription') + (planInfo.id ? ': ' + planInfo.id : '');
    titleGroup.appendChild(plan);
    if (!a.enabled) {
      titleGroup.appendChild(el('span', 'badge disabled', agyT('Wyłączone', 'Disabled')));
    } else if (isRestricted) {
      var healthReason = a.health ? a.health.reason : null;
      var isTos = healthReason === 'tos_violation' || diagStatus === 'tos_violation';
      var needsVerify = !isTos && (healthReason === 'validation_required' || diagStatus === 'validation_required');
      var restrBadge = isTos
        ? agyT('Blokada ToS', 'ToS Ban')
        : needsVerify
          ? agyT('Wymaga weryfikacji', 'Verification Needed')
          : agyT('Błąd', 'Error');
      titleGroup.appendChild(el('span', 'badge error', restrBadge));
    } else if (isQuotaBlocked) {
      titleGroup.appendChild(el('span', 'badge throttled', agyT('Limit', 'Quota')));
    } else if (status === 'cooldown') {
      titleGroup.appendChild(el('span', 'badge throttled', agyT('Błąd', 'Error')));
    } else if (status === 'error' || catalogUnavailable) {
      titleGroup.appendChild(el('span', 'badge error', agyT('Błąd', 'Error')));
    } else if (status === 'verified') {
      titleGroup.appendChild(el('span', 'badge active', agyT('SPRAWNE', 'HEALTHY')));
    } else {
      titleGroup.appendChild(el('span', 'badge', agyT('Niezweryfikowane', 'Unverified')));
    }
    if (a.pinned) {
      if (typeof svgIcon === 'function') {
        var pinBadge = el('span', 'badge current');
        pinBadge.appendChild(svgIcon('pin', 'ico-sm'));
        pinBadge.appendChild(document.createTextNode(t('agyPinnedBadge')));
        titleGroup.appendChild(pinBadge);
      } else {
        titleGroup.appendChild(el('span', 'badge current', t('agyPinnedBadge')));
      }
    }
    if (agyNextId === a.id) {
      var nextBadge = el('span', 'badge badge-healthy', '→ ' + agyT('następne', 'next'));
      nextBadge.title = agyT('Konto, które routing wybierze jako następne (szacunek z danych na dashboardzie)', 'Account routing will pick next (estimated from dashboard data)');
      titleGroup.appendChild(nextBadge);
    }
    if (a.enabled && !isRestricted && catalogUnavailable) {
      var noCatalogBadge = el('span', 'badge throttled', agyT('Brak katalogu', 'No catalog'));
      noCatalogBadge.title = agyT('Błąd odczytu katalogu modeli (proxy pomija konto): ', 'Model catalog error (proxy skips this account): ') + a.modelCatalog.error;
      titleGroup.appendChild(noCatalogBadge);
    }
    if ((a.busy > 0) || (a.usedBy && a.usedBy.length)) {
      var inUseParts = [];
      if (a.busy > 0) inUseParts.push(t('agyBusy', { n: a.busy }));
      if (a.usedBy && a.usedBy.length) inUseParts.push(t('agyUsedBy', { names: a.usedBy.join(', ') }));
      var agyInUseBadge;
      if (typeof statusDot === 'function' && typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
        agyInUseBadge = el('span', 'badge current');
        agyInUseBadge.appendChild(statusDot('ok'));
        agyInUseBadge.appendChild(document.createTextNode(t('agyInUseBadge')));
      } else {
        agyInUseBadge = el('span', 'badge current', t('agyInUseBadge'));
      }
      agyInUseBadge.title = t('agyInUseTitle') + ' (' + inUseParts.join(' · ') + ')';
      titleGroup.appendChild(agyInUseBadge);
    }
    head.appendChild(titleGroup);

    var testState = agyTests[a.id];
    var running = !!(testState && testState.running);
    var checkingAccess = !!(agyCheckPending && (!agyCheckPending.id || agyCheckPending.id === a.id));
    var testBusy = running || checkingAccess;
    if (testBusy) {
      var checkingLine = el('div', 'agy-state-line agy-checking', running
        ? agyT('Sprawdzanie dostępu, subskrypcji i testowanie konta…', 'Checking access, subscription and testing account…')
        : agyT('Sprawdzanie dostępu, planu i limitów…', 'Checking access, plan and quotas…'));
      if (checkingLine.setAttribute) {
        checkingLine.setAttribute('role', 'status');
        checkingLine.setAttribute('aria-live', 'polite');
      }
      card.appendChild(checkingLine);
    }
    // One collapsed "Details" block per card; problems stay visible on top.
    var more = el('details', 'agy-details');
    stampAttr(more, 'data-details-id', 'agy:' + a.id + ':details');
    more.open = !!agyCheckExpanded[a.id];
    more.addEventListener('toggle', function () { agyCheckExpanded[a.id] = more.open; });
    more.appendChild(stampAttr(el('summary', '', agyT('Szczegóły', 'Details')), 'data-focus-id', 'agy:' + a.id + ':summary:details'));
    if (a.diagnostics) {
      var diagnostic = el('div', 'agy-diag');
      var labels = {
        available: agyT('Lista diagnostyczna Google pobrana', 'Google diagnostic list retrieved'),
        forbidden: agyT('Odmowa dostępu Google', 'Google access denied'),
        validation_required: agyT('Wymagana weryfikacja Google', 'Google verification required'),
        subscription_required: agyT('Wymagana subskrypcja', 'Subscription required'),
        tos_violation: agyT('Blokada regulaminowa', 'Terms restriction'),
        auth_invalid: agyT('Zaloguj konto ponownie', 'Log in again'),
        configuration_error: agyT('Sprawdź konfigurację diagnostyki', 'Check diagnostics configuration'),
        error: agyT('Sprawdzenie nie powiodło się', 'Check failed')
      };
      diagnostic.appendChild(el('div', '', (labels[a.diagnostics.status] || a.diagnostics.status) + ' · ' + new Date(a.diagnostics.checkedAt).toLocaleString()));
      if (a.diagnostics.checks && typeof a.diagnostics.checks === 'object') {
        var stageLabels = {
          oauth: 'OAuth',
          metadata: agyT('Plan/uprawnienia Google', 'Google eligibility'),
          models: agyT('Lista modeli', 'Model list'),
          quotaSummary: agyT('Podsumowanie limitów', 'Quota summary')
        };
        ['oauth', 'metadata', 'models', 'quotaSummary'].forEach(function (stageKey) {
          var check = a.diagnostics.checks[stageKey];
          if (!check || !check.status || check.status === 'available') return;
          var statusText = stageKey === 'quotaSummary' && check.status === 'subscription_required'
            ? agyT('Google nie udostępnił podsumowania limitów', 'Google did not provide the quota summary')
            : labels[check.status] || check.status;
          var httpPart = typeof check.httpStatus === 'number' ? ' (HTTP ' + check.httpStatus + ')' : '';
          diagnostic.appendChild(el('div', 'dim agy-diag-stage', (stageLabels[stageKey] || stageKey) + ': ' + statusText + httpPart));
        });
      }
      if (a.diagnostics.status === 'available' && status === 'unknown' && !catalogUnavailable) {
        diagnostic.appendChild(el('div', 'dim', agyT('Kliknij Test, aby sprawdzić, czy model odpowiada.', 'Click Test to check whether a model responds.')));
      }
      var modelMeasurement = a.diagnostics.telemetry && a.diagnostics.telemetry.models;
      if (modelMeasurement) diagnostic.appendChild(agyModelReadings(modelMeasurement, a.id));
      var windows = a.diagnostics.telemetry && a.diagnostics.telemetry.quotaSummary;
      if (windows) {
        var windowBox = el('details');
        stampAttr(windowBox, 'data-details-id', 'agy:' + a.id + ':windows');
        agyRememberDetails(windowBox, a.id + ':windows');
        windowBox.appendChild(stampAttr(el('summary', '', agyT('Pozostałe limity Google (bez przypisania do modeli)', 'Other Google quotas (not mapped to models)')), 'data-focus-id', 'agy:' + a.id + ':summary:windows'));
        (windows.data || []).forEach(function (m) {
          if (m && typeof m.remainingFraction === 'number' && isFinite(m.remainingFraction)) {
            windowBox.appendChild(agyQuotaRow({
              groupName: m.groupName || '',
              label: m.displayName || m.id,
              remaining: m.remainingFraction,
              resetAt: m.resetAt,
              explicitUsed: true
            }));
          }
        });
        diagnostic.appendChild(windowBox);
      }
      [a.diagnostics.validationUrl, a.diagnostics.appealUrl].forEach(function (url) {
        if (!url) return;
        var link = el('a', 'agy-inline-link', agyT('Otwórz stronę Google', 'Open Google page'));
        link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        diagnostic.appendChild(link);
      });
      more.appendChild(diagnostic);
    }
    var acts = el('div', 'card-actions');
    var btnTestLabel = running
      ? t('agyTestRunning')
      : (checkingAccess
        ? agyT('Sprawdzanie…', 'Checking…')
        : (testState && !testState.running
          ? (testState.ok
            ? ('OK' + (testState.ms != null ? ' · ' + testState.ms + 'ms' : ''))
            : agyT('Błąd', 'Error'))
          : t('agyTest')));
    var btnTestCls = 'btn btn-xs btn-outline'
      + (!testBusy && testState && !testState.running ? (testState.ok ? ' btn-test-ok' : ' btn-test-bad') : '');
    var btnTest = el('button', btnTestCls, btnTestLabel);
    btnTest.type = 'button';
    btnTest.title = (!testBusy && testState && !testState.running && testState.text) ? testState.text : t('agyTestTitle');
    btnTest.disabled = running || !!agyCheckPending;
    if (btnTest.setAttribute) {
      btnTest.setAttribute('aria-busy', testBusy ? 'true' : 'false');
      btnTest.setAttribute('data-agy-check-account', a.id);
    }
    stampAttr(btnTest, 'data-focus-id', 'agy:' + a.id + ':test');
    btnTest.addEventListener('click', function (e) { e.stopPropagation(); agyTestAccount(a); });
    acts.appendChild(btnTest);
    acts.appendChild(stampAttr(a.pinned
      ? agyIconButton('📍', t('agyUnpinTitle'), function () { agyAction('accounts/pin', { id: null }); }, 'is-pinned', 'pin')
      : agyIconButton('📌', t('agyPinTitle'), function () { agyAction('accounts/pin', { id: a.id }, agyT('Przypięto ', 'Pinned ') + a.email); }, '', 'pin'), 'data-focus-id', 'agy:' + a.id + ':pin'));
    acts.appendChild(stampAttr(agyIconButton(a.enabled ? '⏸️' : '▶️', a.enabled ? t('btnDisable') : t('btnEnable'), function () {
      agyAction('accounts/enable', { id: a.id, enabled: !a.enabled });
    }, '', a.enabled ? 'pause' : 'play'), 'data-focus-id', 'agy:' + a.id + ':toggle'));
    function agyMenuLabel(key, pl, en) {
      var val = typeof t === 'function' ? t(key) : '';
      return (val && val !== key) ? val : agyT(pl, en);
    }
    function agyMenuBtn(label, title, onClick, extraClass, iconName) {
      var b = el('button', 'btn btn-xs' + (extraClass ? ' ' + extraClass : ''), '');
      if (iconName && typeof svgIcon === 'function') b.appendChild(svgIcon(iconName, 'ico-sm'));
      if (typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
        b.appendChild(document.createTextNode(label));
      } else {
        b.textContent = label;
      }
      b.type = 'button';
      if (title) {
        b.title = title;
        if (b.setAttribute) b.setAttribute('aria-label', title);
      }
      if (b.setAttribute) b.setAttribute('role', 'menuitem');
      b.addEventListener('click', function (e) { if (e && e.stopPropagation) e.stopPropagation(); onClick(b); });
      return b;
    }
    var isAdminAgy = typeof dashboardRole !== 'undefined' && dashboardRole === 'admin';
    var moreBody = el('div', 'card-more-body');
    if (moreBody.setAttribute) moreBody.setAttribute('role', 'menu');
    if (spent || activeModelBlocks.length) {
      moreBody.appendChild(stampAttr(agyMenuBtn(
        agyMenuLabel('agyClearQuotaLabel', 'Wyczyść limit', 'Clear quota'),
        t('agyClearQuotaTitle'),
        function () { agyAction('accounts/clear-quota', { id: a.id }); },
        '',
        'broom'
      ), 'data-focus-id', 'agy:' + a.id + ':clear-quota'));
    }
    if (isAdminAgy) {
      moreBody.appendChild(stampAttr(agyMenuBtn(
        agyMenuLabel('agyCopyRefreshTokenLabel', 'Kopiuj token', 'Copy token'),
        t('agyCopyRefreshTokenTitle'),
        function (btn) { agyCopyRefreshToken(a, btn); },
        'agy-copy-token-btn',
        'key'
      ), 'data-focus-id', 'agy:' + a.id + ':copy-token'));
      moreBody.appendChild(stampAttr(agyMenuBtn(
        agyMenuLabel('agyExportLabel', 'Eksportuj', 'Export'),
        t('agyExportTitle'),
        function (btn) { agyExportAccount(a, btn); },
        'agy-export-btn',
        'save'
      ), 'data-focus-id', 'agy:' + a.id + ':export'));
    }
    moreBody.appendChild(stampAttr(agyMenuBtn(
      agyMenuLabel('agyRemoveLabel', 'Usuń', 'Remove'),
      t('agyRemoveTitle'),
      function () {
        if (confirm(agyT('Usunąć konto ', 'Remove account ') + a.email + '?')) agyAction('accounts/remove', { id: a.id }, agyT('Usunięto ', 'Removed ') + a.email);
      },
      'btn-icon-del',
      'trash'
    ), 'data-focus-id', 'agy:' + a.id + ':remove'));
    if (!isViewerAgy && moreBody.children && moreBody.children.length > 0) {
      var moreMenu = el('details', 'card-more-menu');
      stampAttr(moreMenu, 'data-details-id', 'agy:' + a.id + ':more');
      agyRememberDetails(moreMenu, a.id + ':more');
      var moreSummary = el('summary', 'btn btn-xs card-more-summary', '');
      if (typeof svgIcon === 'function') moreSummary.appendChild(svgIcon('chevron-down', 'ico-sm'));
      var moreMenuTxt = agyMenuLabel('cardMoreBtn', 'Więcej', 'More');
      if (typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
        moreSummary.appendChild(document.createTextNode(moreMenuTxt));
      } else {
        moreSummary.textContent = moreMenuTxt;
      }
      var moreMenuTitle = agyMenuLabel('cardMoreMenuTitle', 'Dodatkowe akcje dla tego konta', 'More actions for this account');
      moreSummary.title = moreMenuTitle;
      if (moreSummary.setAttribute) moreSummary.setAttribute('aria-label', moreMenuTitle);
      stampAttr(moreSummary, 'data-focus-id', 'agy:' + a.id + ':more-summary');
      moreMenu.appendChild(moreSummary);
      moreMenu.appendChild(moreBody);
      acts.appendChild(moreMenu);
    }
    head.appendChild(acts);
    card.appendChild(head);
    var cardFb = (!testBusy && typeof agyCheckFeedback !== 'undefined' && agyCheckFeedback) ? agyCheckFeedback[a.id] : null;
    if (cardFb && cardFb.text) {
      var fbNode = el('div', 'agy-state-line agy-check-feedback ' + (cardFb.kind === 'ok' ? 'ok' : cardFb.kind === 'busy' ? 'warn' : 'spent'), cardFb.text);
      if (fbNode.setAttribute) {
        fbNode.setAttribute('role', cardFb.kind === 'ok' ? 'status' : 'alert');
        fbNode.setAttribute('aria-live', 'polite');
        fbNode.setAttribute('data-agy-check-feedback-for', a.id);
      }
      card.appendChild(fbNode);
    }
    if (isViewerAgy) {
      card.draggable = false;
    } else {
      attachCardDragListeners(card);
    }
    // The card is draggable, which blocks mouse text selection inside it. While the
    // pointer is down on text areas, turn dragging off so the text can be copied.
    card.addEventListener('mousedown', function (e) {
      if (!(e.target && e.target.closest && e.target.closest('.agy-details, .card-body'))) return;
      var was = card.draggable;
      card.draggable = false;
      document.addEventListener('mouseup', function () { card.draggable = was; }, { once: true });
    });

    var nameRow = el('div', 'card-name-row');
    var nameDisplay = el('div', 'card-name-display');
    var nameText = el('button', 'card-name-text account-details-trigger', a.name || a.email);
    nameText.type = 'button';
    stampAttr(nameText, 'data-focus-id', 'agy:' + a.id + ':details');
    if (isViewerAgy) {
      nameText.disabled = true;
    } else {
      nameText.title = currentLang === 'pl' ? 'Otwórz szczegóły konta' : 'Open account details';
      nameText.setAttribute('aria-haspopup', 'dialog');
      nameText.addEventListener('click', function (e) {
        e.stopPropagation();
        accountDetails.open('agy', a.id, nameText);
      });
    }
    nameDisplay.appendChild(nameText);
    var rename = el('button', 'btn-rename', typeof svgIcon === 'function' ? '' : '✏️');
    if (typeof svgIcon === 'function') rename.appendChild(svgIcon('edit', 'ico-sm'));
    rename.type = 'button';
    stampAttr(rename, 'data-focus-id', 'agy:' + a.id + ':rename');
    rename.title = t('renameAccount');
    if (rename.setAttribute) rename.setAttribute('aria-label', t('renameAccount'));
    function startRename(e) { e.stopPropagation(); agyRenameAccount(a, nameRow, card); }
    rename.addEventListener('click', startRename);

    nameDisplay.appendChild(rename);
    nameRow.appendChild(nameDisplay);
    card.appendChild(nameRow);
    if (!isViewerAgy) bindAccountDetailsCard(card, nameText, 'agy', a.id);
    if (a.name && a.email) card.appendChild(el('div', 'agy-state-line', a.email));

    if (a.modelCatalog) {
      var modelBox = el('details', 'agy-model-catalog');
      stampAttr(modelBox, 'data-details-id', 'agy:' + a.id + ':catalog');
      agyRememberDetails(modelBox, a.id + ':catalog');
      var modelIds = a.modelCatalog.models || [];
      modelBox.appendChild(stampAttr(el('summary', '', agyT('Modele do wysyłania zapytań', 'Models for sending requests') + ' (' + modelIds.length + ')' +
        (a.modelCatalog.stale ? agyT(' · ostatnia znana lista', ' · last known list') : '')), 'data-focus-id', 'agy:' + a.id + ':summary:catalog'));
      modelBox.appendChild(el('div', 'dim', agyT('Nazwy używane przy wyborze modelu. Mogą różnić się od nazw na liście limitów Google.', 'Names used when selecting a model. They may differ from names in Google’s quota list.')));
      if (modelIds.length) modelIds.forEach(function (id) { modelBox.appendChild(el('code', 'agy-model-id', id)); });
      else if (a.modelCatalog.error) modelBox.appendChild(el('div', 'agy-state-line spent', agyT('Błąd odczytu katalogu: ', 'Catalog error: ') + a.modelCatalog.error));
      else modelBox.appendChild(el('div', 'dim', agyT('Lista jeszcze niedostępna', 'Model list not available yet')));
      more.appendChild(modelBox);
    }
    if (activeModelBlocks.length) {
      var blockList = el('div', 'agy-state-line');
      blockList.appendChild(el('div', '', agyT('Aktywne blokady modeli', 'Active model blocks')));
      activeModelBlocks.forEach(function (modelId) {
        blockList.appendChild(el('div', 'agy-state-line spent', modelId + ' · ' + agyLeft(a.modelQuotas[modelId] - now)));
      });
      more.appendChild(blockList);
    }

    var body = el('div', 'card-body');
    var queue = (agyData.queue || []).find(function (q) { return q.accountId === a.id; });
    if (!a.enabled) {
      body.appendChild(agyUsageBlock(a));
    } else if (isRestricted) {
      var restrictedLabels = {
        auth_invalid: agyT('Zaloguj konto ponownie', 'Log in again'),
        validation_required: agyT('Wymagana weryfikacja Google', 'Google verification required'),
        subscription_required: agyT('Wymagana subskrypcja', 'Subscription required'),
        forbidden: agyT('Odmowa dostępu Google', 'Google access denied'),
        tos_violation: agyT('Blokada regulaminowa', 'Terms restriction')
      };
      var healthReasons = {
        auth_required: agyT('Zaloguj konto ponownie', 'Log in again'),
        access_denied: agyT('Odmowa dostępu Google', 'Google access denied'),
        tos_violation: agyT('Blokada regulaminowa Google (ToS)', 'Google Terms of Service ban'),
        validation_required: agyT('Wymagana weryfikacja Google', 'Google verification required'),
        bridge_auth: agyT('Błąd uwierzytelnienia mostka', 'Bridge authentication failed')
      };
      var errText = (diagStatus && restrictedLabels[diagStatus])
        || (a.health && healthReasons[a.health.reason])
        || agyT('Konto wymaga sprawdzenia', 'Account requires review');
      var errBox = el('div', 'card-error-box is-bad agy-error-row');
      if (typeof svgIcon === 'function') errBox.appendChild(svgIcon('alert', 'ico-sm'));
      errBox.appendChild(el('span', '', errText));
      var seenLinks = {};
      var restrictionLinks = [];
      var addRestrictionLink = function (url, isAppeal) {
        var safe = agySafeLink(url, isAppeal);
        if (!safe || seenLinks[safe]) return;
        seenLinks[safe] = true;
        restrictionLinks.push({ url: safe, isAppeal: isAppeal });
      };
      if (a.diagnostics) {
        addRestrictionLink(a.diagnostics.validationUrl, false);
        addRestrictionLink(a.diagnostics.appealUrl, true);
      }
      if (a.health) {
        addRestrictionLink(a.health.validationUrl, false);
        addRestrictionLink(a.health.appealUrl, true);
      }
      restrictionLinks.forEach(function (item) {
        var label = item.isAppeal
          ? agyT('Złóż odwołanie w Google', 'Submit Google appeal')
          : agyT('Zweryfikuj konto w Google', 'Verify Google account');
        var link = el('a', 'agy-inline-link', label);
        link.href = item.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        errBox.appendChild(link);
      });
      if (!isViewerAgy && (diagStatus === 'auth_invalid' || (a.health && a.health.reason === 'auth_required'))) {
        var reloginLabel = agyT('Zaloguj ponownie', 'Log in again');
        var reloginBtn;
        if (typeof svgIcon === 'function' && typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
          reloginBtn = el('button', 'btn btn-xs btn-accent agy-relogin-btn');
          reloginBtn.appendChild(svgIcon('key', 'ico-sm'));
          reloginBtn.appendChild(document.createTextNode(reloginLabel));
        } else {
          reloginBtn = el('button', 'btn btn-xs btn-accent agy-relogin-btn', reloginLabel);
        }
        reloginBtn.type = 'button';
        if (reloginBtn.setAttribute) reloginBtn.setAttribute('data-agy-relogin', a.id);
        stampAttr(reloginBtn, 'data-focus-id', 'agy:' + a.id + ':relogin');
        reloginBtn.addEventListener('click', function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          agyStartLogin(a.email || a.name || '');
        });
        errBox.appendChild(reloginBtn);
      }
      if (isAdminAgy && (diagStatus === 'tos_violation' || (a.health && a.health.reason === 'tos_violation'))) {
        var removeTosBtn = el('button', 'btn btn-xs btn-bad agy-tos-remove-btn', agyT('Usuń konto', 'Remove account'));
        removeTosBtn.type = 'button';
        if (removeTosBtn.setAttribute) removeTosBtn.setAttribute('data-agy-remove-tos', a.id);
        stampAttr(removeTosBtn, 'data-focus-id', 'agy:' + a.id + ':remove-tos');
        removeTosBtn.addEventListener('click', function (e) {
          if (e && e.stopPropagation) e.stopPropagation();
          agyAction('accounts/remove', { id: a.id }, agyT('Usunięto zbanowane konto: ', 'Removed banned account: ') + (a.email || a.id));
        });
        errBox.appendChild(removeTosBtn);
      }
      if (!isViewerAgy && a.health && a.health.requiresReview) {
        errBox.appendChild(stampAttr(agyIconButton('↻', agyT('Ponów po sprawdzeniu konta', 'Retry after reviewing account'), function () { agyAction('accounts/clear-health', { id: a.id }); }, '', 'refresh'), 'data-focus-id', 'agy:' + a.id + ':clear-health'));
      }
      body.appendChild(errBox);
    } else {
      var hasHealthCooldown = Boolean(a.health && a.health.until > now);
      if (spent || hasHealthCooldown) {
        var warnParts = [];
        if (spent) warnParts.push(t('agyResetsIn', { time: agyLeft(a.quotaUntil - now) }));
        if (hasHealthCooldown) {
          var cooldownReasons = {
            transport: agyT('Przerwa po błędzie połączenia', 'Connection failure cooldown'),
            timeout: agyT('Przekroczono czas odpowiedzi', 'Response timeout'),
            overloaded: agyT('Mostek przeciążony', 'Bridge overloaded')
          };
          warnParts.push((cooldownReasons[a.health.reason] || agyT('Przerwa', 'Cooldown')) + ' · ' + agyLeft(a.health.until - now));
        }
        if (queue && queue.queued) warnParts.push(agyT('W kolejce: ', 'Queued: ') + queue.queued);
        var warnBox = el('div', 'card-error-box is-warn agy-error-row');
        if (typeof svgIcon === 'function') warnBox.appendChild(svgIcon('clock', 'ico-sm'));
        warnBox.appendChild(el('span', '', warnParts.join(' · ')));
        if (spent && a.quotaMessage) warnBox.title = a.quotaMessage;
        body.appendChild(warnBox);
      } else if (status === 'error') {
        var latestErrEvent = (agyData.events || []).filter(function (e) { return e.accountId === a.id; }).slice(-1)[0];
        var errReason = (testState && !testState.running && !testState.ok && (!latestErrEvent || testState.at >= latestErrEvent.at) && (testState.text || testState.error))
          || (latestErrEvent && latestErrEvent.outcome !== 'success' && ((latestErrEvent.model ? latestErrEvent.model + ' · ' : '') + (latestErrEvent.error || latestErrEvent.outcome)))
          || (a.diagnostics && (a.diagnostics.error || (a.diagnostics.status && a.diagnostics.status !== 'available' ? a.diagnostics.status : '')))
          || agyT('Ostatnie zapytanie lub test nie powiodły się', 'Latest request or test failed');
        var nonRestrictedErrBox = el('div', 'card-error-box is-bad agy-error-row');
        if (typeof svgIcon === 'function') nonRestrictedErrBox.appendChild(svgIcon('alert', 'ico-sm'));
        nonRestrictedErrBox.appendChild(el('span', '', errReason));
        body.appendChild(nonRestrictedErrBox);
      } else if (queue && queue.queued) {
        body.appendChild(el('div', 'agy-state-line', agyT('W kolejce: ', 'Queued: ') + queue.queued));
      }
      body.appendChild(agyUsageBlock(a));
    }

    var events = (agyData.events || []).filter(function (e) { return e.accountId === a.id; }).slice(-5).reverse();
    if (events.length) {
      var history = el('div', 'agy-state-line');
      history.appendChild(el('div', '', agyT('Ostatnie zdarzenia', 'Recent events')));
      events.forEach(function (e) {
        history.appendChild(el('div', '', new Date(e.at).toLocaleTimeString() + ' · ' + (e.client || '—') + ' · ' + (e.model || '—') + ' · ' + e.outcome + ' · ' + Math.round(e.durationMs / 1000) + 's'));
      });
      more.appendChild(history);
    }
    card.appendChild(body);
    if (more.children.length > 1) card.appendChild(more);

    var meta = el('div', 'card-meta');
    if (isViewerAgy) {
      if (a.busy > 0) {
        if (typeof svgIcon === 'function') {
          var vBusyItem = el('span', 'card-meta-item ok');
          vBusyItem.appendChild(svgIcon('settings', 'ico-sm'));
          vBusyItem.appendChild(document.createTextNode(t('agyBusy', { n: a.busy })));
          meta.appendChild(vBusyItem);
        } else {
          meta.appendChild(el('span', 'card-meta-item ok', t('agyBusy', { n: a.busy })));
        }
      }
      if (meta.children.length) card.appendChild(meta);
      return card;
    }
    var creditsInfo = agyFormatCredits(a);
    if (creditsInfo) {
      var creditsItem;
      if (typeof svgIcon === 'function' && typeof document !== 'undefined' && typeof document.createTextNode === 'function') {
        creditsItem = el('span', 'card-meta-item');
        creditsItem.appendChild(svgIcon('credit-card', 'ico-sm'));
        creditsItem.appendChild(document.createTextNode(creditsInfo.text));
      } else {
        creditsItem = el('span', 'card-meta-item', creditsInfo.text);
      }
      if (creditsInfo.title) creditsItem.title = creditsInfo.title;
      meta.appendChild(creditsItem);
    }
    var st = a.stats || {};
    var tokens = (Number(st.inputTokens) || 0) + (Number(st.outputTokens) || 0);
    var last = st.lastAt ? ' · ' + fmtAgo(st.lastAt) : '';
    var statsItem;
    if (typeof svgIcon === 'function') {
      statsItem = el('span', 'card-meta-item');
      statsItem.appendChild(svgIcon('bar-chart', 'ico-sm'));
      statsItem.appendChild(document.createTextNode(t('agyReqs', { n: st.requests || 0 }) + ' · ' + fmtNum(tokens) + ' tok' + last));
    } else {
      statsItem = el('span', 'card-meta-item', t('agyReqs', { n: st.requests || 0 }) + ' · ' + fmtNum(tokens) + ' tok' + last);
    }
    statsItem.title = t('agyProxyStatsTitle');
    meta.appendChild(statsItem);
    if (a.busy > 0) {
      if (typeof svgIcon === 'function') {
        var busyItem = el('span', 'card-meta-item ok');
        busyItem.appendChild(svgIcon('settings', 'ico-sm'));
        busyItem.appendChild(document.createTextNode(t('agyBusy', { n: a.busy })));
        meta.appendChild(busyItem);
      } else {
        meta.appendChild(el('span', 'card-meta-item ok', t('agyBusy', { n: a.busy })));
      }
    }
    if (a.usedBy && a.usedBy.length) meta.appendChild(el('span', 'card-meta-item', t('agyUsedBy', { names: a.usedBy.join(', ') })));
    card.appendChild(meta);
    return card;
  }
  function agyResolvePlan(a) {
    var sub = a && a.subscription;
    var subName = (sub && typeof sub.name === 'string' && sub.name.trim()) ? sub.name.trim() : null;
    var subId = (sub && typeof sub.id === 'string' && sub.id.trim()) ? sub.id.trim() : null;
    var subTs = (sub && typeof sub.updatedAt === 'number' && isFinite(sub.updatedAt)) ? sub.updatedAt : 0;
    var obs = a && a.diagnostics && a.diagnostics.telemetry && a.diagnostics.telemetry.plan;
    var obsData = obs && obs.data ? obs.data : null;
    var obsId = (obsData && typeof obsData.tierId === 'string' && obsData.tierId.trim()) ? obsData.tierId.trim() : null;
    var obsName = (obsData && typeof obsData.name === 'string' && obsData.name.trim()) ? obsData.name.trim() : null;
    var obsLabel = obsData
      ? (obsName || (obsData.label && obsData.label !== 'unknown' ? obsData.label : (obsId || null)))
      : null;
    var obsTs = (obs && typeof obs.observedAt === 'number' && isFinite(obs.observedAt)) ? obs.observedAt : 0;
    var obsStale = Boolean(obs && obs.stale);
    if (obsData && !obsStale && obsLabel && (!subName || obsTs >= subTs)) {
      var text = obsName || (subName && subId && obsId && subId === obsId ? subName : obsLabel);
      return { text: text, id: obsId || subId, stale: false };
    }
    if (subName) return { text: subName, id: subId, stale: false };
    if (obsData && obsLabel) return { text: obsLabel + (obsStale ? ' (stale)' : ''), id: obsId, stale: obsStale };
    return { text: agyT('Plan nieznany', 'Unknown plan'), id: subId || obsId, stale: false };
  }
  function agyFormatCredits(a) {
    var plan = a && a.diagnostics && a.diagnostics.telemetry && a.diagnostics.telemetry.plan;
    var sub = a && a.subscription;
    var subTs = (sub && typeof sub.updatedAt === 'number' && isFinite(sub.updatedAt)) ? sub.updatedAt : 0;
    var planTs = (plan && typeof plan.observedAt === 'number' && isFinite(plan.observedAt)) ? plan.observedAt : 0;
    if (sub && sub.id && plan && plan.data && plan.data.tierId && sub.id !== plan.data.tierId && (plan.stale || subTs > planTs)) return null;
    var credits = plan && plan.data && plan.data.credits;
    if (!Array.isArray(credits) || !credits.length) return null;
    function parseNum(v) {
      if (typeof v === 'number') return isFinite(v) ? v : null;
      if (typeof v === 'string' && v.trim() !== '') {
        var n = Number(v);
        return isFinite(n) ? n : null;
      }
      return null;
    }
    function fmtAmount(n) {
      return n % 1 === 0 ? n.toLocaleString() : String(n);
    }
    function typeLabel(raw) {
      if (!raw || typeof raw !== 'string') return 'AI';
      if (raw === 'GOOGLE_ONE_AI') return 'AI';
      return raw.replace(/^GOOGLE_ONE_/, '').replace(/_/g, ' ');
    }
    var valid = [];
    credits.forEach(function (c) {
      if (!c) return;
      var num = parseNum(c.amount);
      if (num === null) return;
      var type = c.type || 'CREDITS';
      valid.push({
        type: type,
        label: typeLabel(type),
        formatted: fmtAmount(num),
        rawAmount: String(c.amount),
        minimum: c.minimum != null && c.minimum !== '' ? String(c.minimum) : null
      });
    });
    if (!valid.length) return null;
    var staleSuffix = plan.stale ? ' · ' + agyT('nieaktualne', 'stale') : '';
    var text = valid.length === 1
      ? agyT('Kredyty AI: ', 'AI Credits: ') + valid[0].formatted + staleSuffix
      : valid.map(function (c) { return c.label + ': ' + c.formatted; }).join(' · ') + staleSuffix;
    var title = valid.map(function (c) {
      return c.type + ': ' + c.rawAmount + (c.minimum ? ' (min ' + c.minimum + ')' : '');
    }).join(' · ');
    return { text: text, title: title };
  }
  function renderAgyAccounts(list) {
    if (agyRenaming) return; // Polling must not replace an active editor.
    var selTier = document.getElementById('selAgyTierRouting');
    if (selTier && typeof agyData !== 'undefined' && agyData && agyData.tierRouting) {
      selTier.value = agyData.tierRouting;
    }
    var liveBtn = document.getElementById('btnAgyLiveVerifyPool');
    if (liveBtn) liveBtn.disabled = !!agyCheckPending || !(list && list.length);
    var bannedCount = (list || []).filter(function (a) {
      var st = a && a.diagnostics ? (a.diagnostics.routingStatus || a.diagnostics.status) : null;
      return st === 'tos_violation' || Boolean(a && a.health && a.health.reason === 'tos_violation');
    }).length;
    var rmBtn = document.getElementById('btnAgyRemoveBanned');
    var rmLbl = document.getElementById('btnAgyRemoveBannedLabel');
    if (rmBtn && rmBtn.classList) {
      if (bannedCount > 0) rmBtn.classList.remove('is-hidden');
      else rmBtn.classList.add('is-hidden');
    }
    if (rmLbl) {
      var baseTxt = typeof t === 'function' ? t('agyRemoveBannedBtn') : agyT('Usuń zbanowane', 'Remove banned');
      rmLbl.textContent = bannedCount > 0 ? (baseTxt + ' (' + bannedCount + ')') : baseTxt;
    }
    var box = document.getElementById('listAgy');
    if (!box) return;
    var fg = (typeof window !== 'undefined' && window.__agentLbFocusGuard) ? window.__agentLbFocusGuard : null;
    var agyUiSnap = fg && typeof fg.capture === 'function' ? fg.capture(box) : null;
    attachListDropTarget(box);
    var count = document.getElementById('countAgy');
    if (count) count.textContent = t('agyCount', { n: list.length });
    box.textContent = '';
    var poolCheck = agyIconButton(agyCheckPending ? agyT('Sprawdzanie…', 'Checking…') : agyT('Sprawdź pulę', 'Check pool'), '', function () { agyCheckAccounts(null); });
    poolCheck.className = 'btn btn-xs agy-pool-check';
    poolCheck.disabled = !!agyCheckPending;
    if (poolCheck.setAttribute) {
      poolCheck.setAttribute('aria-busy', agyCheckPending ? 'true' : 'false');
      poolCheck.setAttribute('data-agy-check-pool', 'true');
      poolCheck.setAttribute('data-focus-id', 'agy:__pool__:check');
    }
    box.appendChild(poolCheck);
    var poolFb = (!agyCheckPending && typeof agyCheckFeedback !== 'undefined' && agyCheckFeedback) ? agyCheckFeedback.__pool__ : null;
    if (poolFb && poolFb.text) {
      var poolFbNode = el('div', 'agy-state-line agy-check-feedback ' + (poolFb.kind === 'ok' ? 'ok' : poolFb.kind === 'busy' ? 'warn' : 'spent'), poolFb.text);
      if (poolFbNode.setAttribute) {
        poolFbNode.setAttribute('role', poolFb.kind === 'ok' ? 'status' : 'alert');
        poolFbNode.setAttribute('aria-live', 'polite');
        poolFbNode.setAttribute('data-agy-check-feedback-for', '__pool__');
      }
      box.appendChild(poolFbNode);
    }
    var history = document.createElement('details');
    history.className = 'agy-details';
    if (history.setAttribute) history.setAttribute('data-details-id', 'agy:__history__');
    var historyTitle = document.createElement('summary');
    historyTitle.textContent = agyT('Historia sprawdzeń', 'Check history');
    if (historyTitle.setAttribute) historyTitle.setAttribute('data-focus-id', 'agy:__history__:toggle');
    history.appendChild(historyTitle);
    function renderHistoryEntries(batches) {
      var existing = history.querySelector ? history.querySelector('div') : null;
      var entries = existing || document.createElement('div');
      entries.textContent = '';
      (batches || []).slice().reverse().forEach(function (batch) {
        entries.appendChild(el('div', '', new Date(batch.startedAt).toLocaleString() + ' · ' + batch.status + ' · ' + agyT('sprawdzono: ', 'checked: ') + (batch.checked || 0) + ' · ' + agyT('błędy: ', 'errors: ') + (batch.failed || 0)));
      });
      if (!existing) history.appendChild(entries);
    }
    if (typeof agyDetailExpanded !== 'undefined' && agyDetailExpanded && agyDetailExpanded.__history__) {
      history.open = true;
      if (typeof agyHistoryBatches !== 'undefined' && agyHistoryBatches) {
        renderHistoryEntries(agyHistoryBatches);
      }
    }
    history.addEventListener('toggle', function () {
      if (typeof agyDetailExpanded !== 'undefined' && agyDetailExpanded) {
        agyDetailExpanded.__history__ = history.open;
      }
      if (!history.open) return;
      if (typeof agyHistoryBatches !== 'undefined' && agyHistoryBatches) {
        renderHistoryEntries(agyHistoryBatches);
      }
      apiCall('/agent-lb/api/agy/history', 'GET').then(function (d) {
        if (!d || !d.ok) return;
        var batches = d.batches || [];
        if (typeof agyHistoryBatches !== 'undefined') agyHistoryBatches = batches;
        renderHistoryEntries(batches);
      });
    });
    box.appendChild(history);
    if (!list.length) {
      agyNextId = null;
      var empty = el('div', 'empty-list-box', t('agyEmptyList'));
      box.appendChild(empty);
      if (fg && typeof fg.restore === 'function') fg.restore(box, agyUiSnap);
      if (typeof window !== 'undefined' && typeof window.__agentLbApplyAccountsFilters === 'function') window.__agentLbApplyAccountsFilters();
      if (typeof renderActiveProviders === 'function') renderActiveProviders();
      return;
    }
    var ids = list.map(function (a) { return a.id; });
    agyNextId = agyNextAccount(list);
    list.forEach(function (a, i) {
      box.appendChild(renderAgyCard(a, i, ids));
    });
    if (fg && typeof fg.restore === 'function') fg.restore(box, agyUiSnap);
    if (typeof window !== 'undefined' && typeof window.__agentLbApplyAccountsFilters === 'function') window.__agentLbApplyAccountsFilters();
    if (typeof renderActiveProviders === 'function') renderActiveProviders();
  }
  // Mirrors AgyAccounts.pick(): pinned first, else the available account whose quota resets soonest, then list order.
  // shortcut: ignores per-model quota and live busy counts the server uses, upgrade if the hint misleads.
  function agyNextAccount(list) {
    function catalogReady(a) {
      if (!a || !a.modelCatalog) return true;
      return Array.isArray(a.modelCatalog.models) && a.modelCatalog.models.length > 0;
    }
    var ready = list.filter(function (a) { return agyAvailable(a) && catalogReady(a); });
    var pool = ready.length
      ? ready
      : list.filter(function (a) { return agyAvailable(a) && !(a.modelCatalog && a.modelCatalog.error); });
    var pinned = pool.find(function (a) { return a.pinned && !agyBlocks(a).length; });
    if (pinned) return pinned.id;
    var best = null, bestReset = Infinity;
    // Prefer accounts with no active per-model block; use blocked ones only when nothing else is left.
    var clean = pool.filter(function (a) { return !agyBlocks(a).length; });
    (clean.length ? clean : pool).forEach(function (a) {
      var reset = Math.min.apply(null, (a.usage && a.usage.models || []).map(function (m) { return Number(m.resetAt); }).filter(isFinite).concat([Infinity]));
      if (!best || reset < bestReset) { best = a; bestReset = reset; }
    });
    return best ? best.id : null;
  }
  // The routing table's Gemini row: catalog ids and how many AGY accounts can serve them.
  function agyRouteRow() {
    var accounts = agyData.accounts || [];
    var models = agyData.models || [];
    if (agyData.visible === false && !accounts.length) return null;
    if (!accounts.length && !models.length) return null;
    var free = accounts.filter(agyAvailable).length;
    var tr = el('tr');
    var fam = el('td', '', 'Gemini ');
    fam.appendChild(el('span', 'tag', 'gemini-*'));
    tr.appendChild(fam);
    tr.appendChild(el('td', models.length ? '' : 'dim', models.length ? models.join(', ') : '—'));
    var can = el('td', '');
    can.appendChild(el('span', free ? 'ok' : 'no', free + ' ' + t('agyRouteOf') + ' ' + accounts.length));
    tr.appendChild(can);
    return tr;
  }
  // Explicit per-model blocks are separate from Google quota readings.
  function agyBlocks(a) {
    return Object.keys(a.modelQuotas || {}).filter(function (k) { return a.modelQuotas[k] > Date.now(); });
  }
  function agyFocusedQuotas(a) {
    return [
      { prefix: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
      { prefix: 'gemini-4-argon', label: 'Gemini 4 Argon' },
      { prefix: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
      { prefix: 'claude-sonnet', label: 'Claude Sonnet', quotaOnly: true },
      { prefix: 'claude-opus', label: 'Claude Opus', quotaOnly: true }
    ].map(function (family) {
      function matches(id) { return id === family.prefix || id.indexOf(family.prefix + '-') === 0; }
      function variant(id) {
        var suffix = id.slice(family.prefix.length).replace(/^-/, '');
        return ({ high: 'High', medium: 'Medium', low: 'Low', tiered: agyT('Odczyt grupy Flash 3.8', 'Flash 3.8 group reading') })[suffix] || suffix || family.label;
      }
      var byId = {};
      function put(id, remaining, resetAt, at, stale, name) {
        if (!matches(id) || typeof remaining !== 'number' || !isFinite(remaining)) return;
        if (!byId[id] || at > byId[id].at) byId[id] = { id: id, label: family.quotaOnly ? name || id : variant(id), variant: variant(id), remaining: remaining, resetAt: resetAt, at: at, stale: stale || at < Date.now() - 1800000 };
      }
      var measurement = a.diagnostics && a.diagnostics.telemetry && a.diagnostics.telemetry.models;
      if (measurement) (measurement.data || []).forEach(function (m) { put(m.id, m.remainingFraction, m.resetAt, measurement.observedAt || 0, measurement.stale, m.displayName); });
      if (a.usage) (a.usage.models || []).forEach(function (m) { put(m.label, m.remaining, m.resetAt, a.usage.updatedAt || 0, false); });
      var catalog = a.modelCatalog;
      var supported = !family.quotaOnly && catalog && catalog.available && !catalog.stale ? (catalog.models || []).some(matches) : null;
      var readings = Object.keys(byId).sort().map(function (id) { return byId[id]; });
      if (family.quotaOnly) {
        var grouped = {};
        readings.forEach(function (m) {
          var parts = m.id.split('-');
          var effort = parts[parts.length - 1];
          var hasEffort = ['high', 'medium', 'low'].indexOf(effort) >= 0;
          var versionId = hasEffort ? parts.slice(0, -1).join('-') : m.id;
          var key = JSON.stringify([versionId, m.remaining, m.resetAt, m.at, m.stale]);
          if (!grouped[key]) grouped[key] = { reading: m, variants: [] };
          if (hasEffort) grouped[key].variants.push(effort.charAt(0).toUpperCase() + effort.slice(1));
        });
        readings = Object.keys(grouped).map(function (key) {
          var g = grouped[key];
          if (g.variants.length > 1) g.reading.label = g.reading.label.split(' (')[0] + ' · ' + g.variants.join('/');
          return g.reading;
        });
      }
      return {
        label: family.label, supported: supported, quotaOnly: !!family.quotaOnly,
        readings: readings,
        blocks: agyBlocks(a).filter(matches).map(function (id) { return { label: variant(id), resetAt: a.modelQuotas[id] }; })
      };
    });
  }
  // Google reports quota per group (Gemini | Claude+GPT), each with a weekly and a 5-hour window;
  // when quotaSummary omits a group, fall back to telemetry.models / usage.models readings.
  function agyQuotaGroups(a) {
    var now = Date.now();
    var groups = {
      gemini: { id: 'gemini', label: 'Gemini', weekly: null, fiveHour: null },
      claude: { id: 'claude', label: agyT('Claude i GPT', 'Claude and GPT'), weekly: null, fiveHour: null }
    };
    var s = a && a.diagnostics && a.diagnostics.telemetry && a.diagnostics.telemetry.quotaSummary;
    if (s && s.data && s.data.length) {
      s.data.forEach(function (m) {
        if (!m || typeof m.remainingFraction !== 'number' || !isFinite(m.remainingFraction)) return;
        var text = [m.groupName, m.groupId, m.id].join(' ').toLowerCase();
        var g = groups[/claude|gpt|3p|third|anthropic|openai|oss/.test(text) ? 'claude' : 'gemini'];
        var slot = /week|7d|7-d|168/.test(text) ? 'weekly' : /5h|5-h|five|hour/.test(text) ? 'fiveHour'
          : (typeof m.resetAt === 'number' && isFinite(m.resetAt) && m.resetAt - now > 6 * 3600000 ? 'weekly' : 'fiveHour');
        var clamped = Math.min(1, Math.max(0, m.remainingFraction));
        var resetVal = (typeof m.resetAt === 'number' && isFinite(m.resetAt) && m.resetAt > 0) ? m.resetAt : null;
        var observedAt = m.observedAt ?? s.observedAt;
        var obsVal = (typeof observedAt === 'number' && isFinite(observedAt)) ? observedAt : null;
        var reading = {
          slot: slot,
          label: slot === 'weekly' ? agyT('Limit tygodniowy', 'Weekly limit') : agyT('Limit 5-godzinny', 'Five-hour limit'),
          remaining: clamped,
          resetAt: resetVal,
          at: obsVal,
          source: m.source,
          stale: Boolean(m.stale ?? s.stale) || (obsVal !== null && obsVal < now - 1800000)
        };
        if (!g[slot] || reading.remaining < g[slot].remaining) g[slot] = reading;
      });
    }

    var needGemini = !groups.gemini.weekly && !groups.gemini.fiveHour;
    var needClaude = !groups.claude.weekly && !groups.claude.fiveHour;
    if (needGemini || needClaude) {
      var byModel = {};
      var addModelReading = function (rawId, remaining, resetAt, at, srcStale) {
        if (typeof rawId !== 'string') return;
        var id = rawId.trim();
        if (!id || typeof remaining !== 'number' || !isFinite(remaining)) return;
        var key = id.toLowerCase();
        var ts = (typeof at === 'number' && isFinite(at)) ? at : 0;
        var clamped = Math.min(1, Math.max(0, remaining));
        if (!byModel[key] || ts > byModel[key].at) {
          byModel[key] = {
            id: id,
            remaining: clamped,
            resetAt: (typeof resetAt === 'number' && isFinite(resetAt) && resetAt > 0) ? resetAt : null,
            at: ts,
            stale: Boolean(srcStale) || ts < now - 1800000
          };
        }
      };
      var telemetryModels = a && a.diagnostics && a.diagnostics.telemetry && a.diagnostics.telemetry.models;
      if (telemetryModels && telemetryModels.data && telemetryModels.data.length) {
        telemetryModels.data.forEach(function (m) {
          if (m) addModelReading(m.id || m.displayName, m.remainingFraction, m.resetAt, telemetryModels.observedAt || 0, telemetryModels.stale);
        });
      }
      if (a && a.usage && a.usage.models && a.usage.models.length) {
        a.usage.models.forEach(function (m) {
          if (m) addModelReading(m.label || m.id, m.remaining, m.resetAt, a.usage.updatedAt || 0, false);
        });
      }
      var allModels = Object.keys(byModel).map(function (k) { return byModel[k]; });
      var pickRepresentative = function (candidates) {
        var best = null;
        candidates.forEach(function (c) {
          if (!best) { best = c; return; }
          if (c.remaining !== best.remaining) {
            if (c.remaining < best.remaining) best = c;
            return;
          }
          var cFuture = (c.resetAt && c.resetAt > now) ? c.resetAt : Infinity;
          var bFuture = (best.resetAt && best.resetAt > now) ? best.resetAt : Infinity;
          if (cFuture !== bFuture) {
            if (cFuture < bFuture) best = c;
            return;
          }
          if (c.at > best.at) best = c;
        });
        return best;
      };
      var toGroupReading = function (best) {
        var slot = (best.resetAt && best.resetAt - now > 6 * 3600000) ? 'weekly' : 'fiveHour';
        return {
          slot: slot,
          label: slot === 'weekly' ? agyT('Limit tygodniowy', 'Weekly limit') : agyT('Limit 5-godzinny', 'Five-hour limit'),
          remaining: best.remaining,
          resetAt: best.resetAt,
          at: best.at > 0 ? best.at : null,
          stale: best.stale
        };
      };
      if (needGemini) {
        var legacyGeminiRe = /^gemini[-\s](?:1\.|2\.|3\.[0-7](?:[-\s]|$))/i;
        var geminiAll = allModels.filter(function (r) { return /^gemini/i.test(r.id); });
        var geminiModern = geminiAll.filter(function (r) { return !legacyGeminiRe.test(r.id); });
        var bestGemini = pickRepresentative(geminiModern.length ? geminiModern : geminiAll);
        if (bestGemini) {
          var gReading = toGroupReading(bestGemini);
          groups.gemini[gReading.slot] = gReading;
        }
      }
      if (needClaude) {
        var claudeAll = allModels.filter(function (r) {
          return !/^gemini/i.test(r.id) && /claude|gpt|\b3p\b|third|anthropic|openai|\boss\b/i.test(r.id);
        });
        var bestClaude = pickRepresentative(claudeAll);
        if (bestClaude) {
          var cReading = toGroupReading(bestClaude);
          groups.claude[cReading.slot] = cReading;
        }
      }
    }

    var out = [groups.gemini, groups.claude].map(function (g) {
      return { id: g.id, label: g.label, readings: [g.weekly, g.fiveHour].filter(Boolean) };
    }).filter(function (g) { return g.readings.length > 0; });
    return out.length ? out : null;
  }
  function agyQuotaRow(m) {
    var baseLabel = ({
      'Weekly Limit Remaining': agyT('Limit tygodniowy', 'Weekly quota'),
      'Five Hour Limit Remaining': agyT('Limit na 5 godzin', '5-hour quota'),
      '3p-weekly': agyT('Limit tygodniowy', 'Weekly quota'),
      '3p-5h': agyT('Limit na 5 godzin', '5-hour quota')
    })[m.label] || m.label;
    var label = (m.groupName ? m.groupName + ' · ' : '') + baseLabel;
    var rem = Math.max(0, Math.min(1, (typeof m.remaining === 'number' && isFinite(m.remaining)) ? m.remaining : 0));
    var usedPct = Math.round((1 - rem) * 100);
    var leftPct = 100 - usedPct;
    var r = el('div', 'quota');
    r.title = usedPct + '% ' + agyT('zużyte', 'used') + ' · ' + leftPct + '% ' + agyT('pozostało', 'left');
    r.appendChild(el('span', 'lbl', label));
    var bar = el('div', 'bar');
    if (bar.setAttribute) {
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', label);
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(usedPct));
    }
    var fill = el('i', usedPct >= 90 ? 'bad' : usedPct >= 70 ? 'warn' : '');
    fill.style.width = usedPct + '%';
    bar.appendChild(fill);
    r.appendChild(bar);
    var now = Date.now();
    var resetStr = '';
    if (typeof m.resetAt === 'number' && isFinite(m.resetAt) && m.resetAt > now) {
      var sec = (m.resetAt - now) / 1000;
      var inStr = typeof fmtIn === 'function' ? fmtIn(sec) : agyLeft(m.resetAt - now);
      var clockStr = typeof fmtClock === 'function'
        ? fmtClock(m.resetAt)
        : new Date(m.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      resetStr = ' · ' + inStr + ' · ' + clockStr;
    }
    var valText = usedPct + '%' + (m.explicitUsed ? (' ' + agyT('zużyte', 'used')) : '') + resetStr;
    r.appendChild(el('span', 'val quota-val', valText));
    return r;
  }
  function agyUsageBlock(a) {
    var wrap = el('div', 'agy-usage');
    if (!a.enabled) {
      wrap.appendChild(el('div', 'usage', agyT('Konto wyłączone', 'Account disabled')));
      return wrap;
    }
    var diagSt = a.diagnostics ? (a.diagnostics.routingStatus || a.diagnostics.status) : null;
    var isDiagRestr = typeof agyDiagnosticRestricted === 'function'
      ? agyDiagnosticRestricted(a)
      : Boolean(diagSt && ['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation'].indexOf(diagSt) >= 0);
    if (isDiagRestr || (a.health && a.health.requiresReview)) {
      wrap.appendChild(el('div', 'card-error-box is-bad', agyT('Konto wymaga działania w Google', 'Account needs action at Google')));
      return wrap;
    }
    var quotaGroups = agyQuotaGroups(a);
    if (!quotaGroups) {
      wrap.appendChild(el('div', 'usage', agyT('Brak pomiaru limitów', 'No quota measurements yet')));
      return wrap;
    }
    quotaGroups.forEach(function (group) {
      var isGemini = group.id === 'gemini' || group.label === 'Gemini';
      var readings = group.readings || [];
      var r0 = readings[0], r1 = readings[1];
      var distinct = r0 && r1 && (r0.remaining !== r1.remaining || (r0.resetAt || null) !== (r1.resetAt || null));
      if (distinct || readings.some(function (m) { return m.source === 'cli'; })) {
        readings.slice().reverse().forEach(function (m) {
          var winLabel = isGemini
            ? (m.slot === 'fiveHour' ? 'Gemini 5h' : 'Gemini 7d')
            : (m.slot === 'fiveHour' ? 'Claude 5h' : 'Claude 7d');
          wrap.appendChild(agyQuotaRow({ label: winLabel, remaining: m.remaining, resetAt: m.resetAt }));
        });
        return;
      }
      var rep = readings[0];
      if (rep) {
        wrap.appendChild(agyQuotaRow({
          label: isGemini ? 'Gemini' : 'Claude/GPT',
          remaining: rep.remaining,
          resetAt: rep.resetAt
        }));
      }
    });
    return wrap;
  }
  var agyLoginTargetEmail = '';
  var agyLoginSeq = 0;
  function agyEl(id) { return document.getElementById(id); }
  function agyStopTimer() {
    if (agyLogin && agyLogin.timer) clearInterval(agyLogin.timer);
  }
  function agyShowResult(ok, text) {
    var r = agyEl('agyLoginResult');
    r.style.display = 'block';
    r.className = 'mt-3 ' + (ok ? 'agy-result-ok' : 'agy-result-err');
    r.textContent = text;
  }
  function agyExpired(text) {
    var staleLogin = agyLogin;
    agyStopTimer();
    agyLogin = null;
    if (staleLogin && staleLogin.loginId) {
      apiCall('/agent-lb/api/agy/login/cancel', 'POST', { loginId: staleLogin.loginId });
    }
    agyEl('agyLoginStep').style.display = 'none';
    agyShowResult(false, text);
    agyEl('agyLoginRetry').style.display = 'block';
  }
  function agyStartLogin(targetEmail) {
    var prevLogin = agyLogin;
    agyStopTimer();
    agyLogin = null;
    if (prevLogin && prevLogin.loginId) {
      apiCall('/agent-lb/api/agy/login/cancel', 'POST', { loginId: prevLogin.loginId });
    }
    agyLoginTargetEmail = typeof targetEmail === 'string' ? targetEmail.trim() : '';
    var hintEl = agyEl('agyLoginHint');
    if (hintEl) {
      if (agyLoginTargetEmail) {
        hintEl.textContent = agyT('Wybierz w Google konto: ', 'Select this Google account: ') + agyLoginTargetEmail;
        hintEl.style.display = 'block';
      } else {
        hintEl.textContent = '';
        hintEl.style.display = 'none';
      }
    }
    var seq = ++agyLoginSeq;
    agyEl('agyLoginWait').style.display = 'block';
    agyEl('agyLoginStep').style.display = 'none';
    agyEl('agyLoginResult').style.display = 'none';
    agyEl('agyLoginRetry').style.display = 'none';
    agyEl('agyLoginCode').value = '';
    agyEl('btnAgySubmitCode').disabled = false;
    openModal('modalAgyLogin');
    apiCall('/agent-lb/api/agy/login/start', 'POST', {}).then(function (d) {
      if (seq !== agyLoginSeq) {
        if (d && d.ok && d.loginId) apiCall('/agent-lb/api/agy/login/cancel', 'POST', { loginId: d.loginId });
        return;
      }
      if (!d) return;
      agyEl('agyLoginWait').style.display = 'none';
      if (!d.ok) { agyExpired(d.error || 'error'); return; }
      // The server's clock may differ from the browser's; count the window locally.
      var deadline = Date.now() + (d.expiresInMs || 58000);
      agyLogin = { loginId: d.loginId };
      agyEl('agyLoginLink').href = d.url;
      agyEl('agyLoginStep').style.display = 'block';
      agyEl('agyLoginCountdown').textContent = Math.round((deadline - Date.now()) / 1000);
      agyLogin.timer = setInterval(function () {
        var left = Math.round((deadline - Date.now()) / 1000);
        agyEl('agyLoginCountdown').textContent = Math.max(0, left);
        if (left <= 0) agyExpired(agyT('Link wygasł — AGY czeka na kod tylko 60 s. Kliknij „Nowy link”.', 'The link expired — AGY waits for the code only 60 s. Click “New link”.'));
      }, 1000);
    });
  }
  function agySubmitCode() {
    // Enter and the button can both fire; one code per login.
    if (!agyLogin || agyEl('btnAgySubmitCode').disabled) return;
    var code = agyEl('agyLoginCode').value.trim();
    if (!code) return;
    var chkLive = document.getElementById('chkAgyVerifyLive');
    var verifyLive = Boolean(chkLive && chkLive.checked);
    var submitSeq = agyLoginSeq;
    var queueToken = typeof getReloginQueueToken === 'function' ? getReloginQueueToken() : null;
    agyEl('btnAgySubmitCode').disabled = true;
    apiCall('/agent-lb/api/agy/login/submit', 'POST', { loginId: agyLogin.loginId, code: code, verifyLive: verifyLive }).then(function (d) {
      agyEl('btnAgySubmitCode').disabled = false;
      if (!d || submitSeq !== agyLoginSeq) return;
      agyStopTimer();
      agyLogin = null;
      agyEl('agyLoginStep').style.display = 'none';
      if (d.ok) {
        var lv = d.liveVerification;
        if (lv && !lv.ok) {
          var warnText = lv.restriction === 'tos_violation'
            ? agyT('Zalogowano: ' + d.account.email + ' — UWAGA: wykryto blokadę ToS (konto wykluczone z rotacji).', 'Logged in: ' + d.account.email + ' — WARNING: ToS ban detected (excluded from rotation).')
            : agyT('Zalogowano: ' + d.account.email + ' — test generacji nieudany: ' + (lv.error || 'błąd'), 'Logged in: ' + d.account.email + ' — live test failed: ' + (lv.error || 'error'));
          agyShowResult(false, warnText);
        } else if (lv && lv.ok) {
          agyShowResult(true, agyT('Zalogowano: ' + d.account.email + ' — test generacji OK (' + (lv.ms || 0) + ' ms)', 'Logged in: ' + d.account.email + ' — live test OK (' + (lv.ms || 0) + ' ms)'));
        } else {
          agyShowResult(true, agyT('Zalogowano: ', 'Logged in: ') + d.account.email);
        }
        agyEl('agyLoginRetry').style.display = 'block';
        loadAgyAccounts();
        if (queueToken != null && typeof advanceReloginQueue === 'function') advanceReloginQueue(queueToken);
      } else {
        agyExpired((d.error || 'error') + agyT(' — kliknij „Nowy link”, aby spróbować ponownie.', ' — click “New link” to try again.'));
      }
    });
  }
  function agyCloseLogin() {
    var activeLogin = agyLogin;
    agyLoginSeq++;
    agyLoginTargetEmail = '';
    agyStopTimer();
    agyLogin = null;
    if (activeLogin) apiCall('/agent-lb/api/agy/login/cancel', 'POST', { loginId: activeLogin.loginId });
    if (typeof clearReloginQueue === 'function' && !(typeof isReloginQueueAdvancing === 'function' && isReloginQueueAdvancing())) {
      clearReloginQueue(false);
    }
    closeModal('modalAgyLogin', { skipOnClose: true });
  }
  var bAgyLogin = document.getElementById('btnAgyLogin');
  if (bAgyLogin) bAgyLogin.addEventListener('click', function () { agyStartLogin(''); });
  var bAgyNew = document.getElementById('btnAgyNewLink');
  if (bAgyNew) bAgyNew.addEventListener('click', function () { agyStartLogin(agyLoginTargetEmail); });
  var bAgySubmit = document.getElementById('btnAgySubmitCode');
  if (bAgySubmit) bAgySubmit.addEventListener('click', agySubmitCode);
  var inAgyCode = document.getElementById('agyLoginCode');
  if (inAgyCode) inAgyCode.addEventListener('keydown', function (e) { if (e.key === 'Enter') agySubmitCode(); });
  var bAgyClose = document.getElementById('btnCloseAgyLogin');
  if (bAgyClose) bAgyClose.addEventListener('click', agyCloseLogin);
  var selAgyTier = document.getElementById('selAgyTierRouting');
  if (selAgyTier) {
    selAgyTier.addEventListener('change', function () {
      var mode = selAgyTier.value;
      agyAction('policy/tier-routing', { mode: mode }, agyT('Zapisano strategię routingu tierów AGY.', 'Saved AGY tier routing strategy.'));
    });
  }
  var bAgyLiveVerify = document.getElementById('btnAgyLiveVerifyPool');
  if (bAgyLiveVerify) {
    bAgyLiveVerify.addEventListener('click', function () {
      agyCheckAccounts(null, { verifyLive: true });
    });
  }
  var bAgyRemoveBanned = document.getElementById('btnAgyRemoveBanned');
  if (bAgyRemoveBanned) {
    bAgyRemoveBanned.addEventListener('click', function () {
      apiCall('/agent-lb/api/agy/accounts/remove-banned', 'POST', {}).then(function (d) {
        if (d && d.ok) {
          note('ok', agyT('Usunięto zbanowane konta AGY: ', 'Removed banned AGY accounts: ') + (d.count || 0));
          return loadAgyAccounts();
        }
        if (d) note('error', d.error || 'error');
      });
    });
  }
  var agyCliList = document.getElementById('agyCliList');
  if (agyCliList) {
    agyCliList.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-agy-cli-cmd]') : null;
      if (!btn) return;
      var cmd = btn.getAttribute('data-agy-cli-cmd') || '';
      if (!cmd) return;
      copyToClipboard(cmd, agyT('komenda CLI AGY', 'AGY CLI command'));
      if (btn._copyResetTimer) clearTimeout(btn._copyResetTimer);
      btn.textContent = '';
      btn.appendChild(svgIcon('check', 'ico-sm'));
      btn._copyResetTimer = setTimeout(function () {
        btn._copyResetTimer = null;
        btn.textContent = '';
        btn.appendChild(svgIcon('copy', 'ico-sm'));
      }, 1500);
    });
  }
  if (typeof registerModalDismissHandler === 'function') {
    registerModalDismissHandler('modalAgyLogin', agyCloseLogin);
  }
