/* global apiCall:readonly, createAccountMultiPicker:readonly, dashboardAuthed:readonly, detectRouteConflicts:readonly, el:readonly, fmtNum:readonly, isAgyModelPattern:readonly, note:readonly, poll:readonly, pollGeneration:readonly, populateAccountSelect:readonly, registerDashboardHook:readonly, reorderArrayItem:readonly, t:readonly, validateFallbackPolicyDraft:readonly, validateKeyPolicyDraft:readonly, validateRouteDraft:readonly */
/* exported loadRoutingEditor, resetRoutingEditorState */
  var routingEditorModule = (function () {
  var ALLOWED_KEY_PROVIDERS = { anthropic: true, codex: true, agy: true, grok: true, muse: true };

  function isForbiddenKey(k) {
    return k === '__proto__' || k === 'constructor' || k === 'prototype';
  }

  var routingTabActive = false;
  var draftRoutes = [];
  var draftFallbackPolicy = { mode: 'legacy', rules: [] };
  var draftBlockedModels = [];
  var draftAccountModelMaps = [];
  var loadedModelMapAccounts = Object.create(null);
  var draftAutoDrainMargin = null;
  var initialAutoDrainMargin = null;
  var draftLatencyWeight = null;
  var initialLatencyWeight = null;
  var loadedClientKeys = [];
  var lastTraceResult = null;
  var lastKeyPolicyErrors = [];
  var draftKeyAccountPool = [];
  var draftKeyPreferredAccounts = [];
  var draftTraceExclude = [];
  var keyAccountPoolPicker = null;
  var keyPreferredAccountsPicker = null;
  var traceExcludePicker = null;
  var routePickers = [];
  var modelMapSelectRefs = [];

  function byId(id) {
    return document.getElementById(id);
  }

  function parseCsvList(raw) {
    if (typeof raw !== 'string') return [];
    var parts = raw.split(/[,\n]+/);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var item = parts[i].trim();
      if (item) out.push(item);
    }
    return out;
  }

  function formatCsvList(list) {
    if (!Array.isArray(list)) return '';
    return list.join(', ');
  }

  function cloneRouteEntry(r) {
    var src = r && typeof r === 'object' ? r : {};
    var matchArr = [];
    if (typeof src.match === 'string' && src.match.trim()) {
      matchArr = [src.match.trim()];
    } else if (Array.isArray(src.match)) {
      for (var i = 0; i < src.match.length; i++) {
        if (typeof src.match[i] === 'string' && src.match[i].trim()) {
          matchArr.push(src.match[i].trim());
        }
      }
    }

    var pools = [];
    if (Array.isArray(src.fallbackPools)) {
      for (var j = 0; j < src.fallbackPools.length; j++) {
        var p = src.fallbackPools[j];
        if (!p || typeof p !== 'object') continue;
        pools.push({
          provider: typeof p.provider === 'string' ? p.provider : '',
          accounts: Array.isArray(p.accounts) ? p.accounts.slice() : [],
          name: typeof p.name === 'string' ? p.name : '',
        });
      }
    }

    return {
      name: typeof src.name === 'string' ? src.name : '',
      match: matchArr,
      accounts: Array.isArray(src.accounts) ? src.accounts.slice() : [],
      preferredAccounts: Array.isArray(src.preferredAccounts) ? src.preferredAccounts.slice() : [],
      latencyWeight: src.latencyWeight !== undefined && src.latencyWeight !== null && src.latencyWeight !== ''
        ? String(src.latencyWeight)
        : '',
      fallbackPools: pools,
      fallbackPolicy: src.fallbackPolicy !== undefined ? src.fallbackPolicy : null,
      bucket: typeof src.bucket === 'string' ? src.bucket : '',
      color: typeof src.color === 'string' ? src.color : '',
    };
  }

  function cloneFallbackPolicy(fp) {
    var mode = fp && fp.mode === 'explicit' ? 'explicit' : 'legacy';
    var rules = [];
    if (fp && Array.isArray(fp.rules)) {
      for (var i = 0; i < fp.rules.length; i++) {
        var item = fp.rules[i];
        if (!item || typeof item !== 'object') continue;
        rules.push({
          fromModel: typeof item.fromModel === 'string' ? item.fromModel : '',
          toProvider: item.toProvider === 'anthropic' || item.toProvider === 'codex' ? item.toProvider : 'codex',
          toModel: typeof item.toModel === 'string' ? item.toModel : '',
        });
      }
    }
    return { mode: mode, rules: rules };
  }

  function flattenAccountModelMaps(mapObj) {
    var rows = [];
    loadedModelMapAccounts = Object.create(null);
    if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return rows;
    var acctKeys = Object.keys(mapObj);
    for (var i = 0; i < acctKeys.length; i++) {
      var acct = acctKeys[i];
      if (isForbiddenKey(acct) || !Object.prototype.hasOwnProperty.call(mapObj, acct)) continue;
      var inner = mapObj[acct];
      if (!inner || typeof inner !== 'object' || Array.isArray(inner)) continue;
      loadedModelMapAccounts[acct] = true;
      var fromKeys = Object.keys(inner);
      for (var j = 0; j < fromKeys.length; j++) {
        var fromModel = fromKeys[j];
        if (isForbiddenKey(fromModel) || !Object.prototype.hasOwnProperty.call(inner, fromModel)) continue;
        rows.push({
          account: acct,
          fromModel: fromModel,
          toModel: typeof inner[fromModel] === 'string' ? inner[fromModel] : '',
        });
      }
    }
    return rows;
  }

  function localizeRoutingMessage(raw) {
    var msg = raw == null ? '' : String(raw).trim();
    if (!msg) return t('errUnknown');
    if (msg === 'unknown error') return t('errUnknown');
    if (msg === 'Select a client key first') return t('routingErrSelectKey');
    if (msg.indexOf('autoDrainMargin must be') === 0) return t('routingErrAutoDrainMargin');
    if (msg.indexOf('latencyWeight must be') === 0 || msg.indexOf('routingPolicy.latencyWeight must be') === 0) {
      return t('routingErrLatencyWeight');
    }
    if (msg.indexOf('allowedProviders contains invalid provider') === 0) return t('routingErrKeyProvider');
    if (msg.indexOf('maxRpm must be') === 0) return t('routingErrKeyMaxRpm');
    if (msg.indexOf('maxConcurrentStreams must be') === 0) return t('routingErrKeyMaxStreams');
    if (msg.indexOf('maxDailyTokens must be') === 0) return t('routingErrKeyMaxDaily');
    if (msg.indexOf('maxMonthlyTokens must be') === 0) return t('routingErrKeyMaxMonthly');

    var bmMatch = /^blockedModels\[(\d+)\]/.exec(msg);
    if (bmMatch) {
      return t('routingErrBlockedModel', { n: Number(bmMatch[1]) + 1 });
    }

    var mapMatch = /^accountModelMaps\[(\d+)\]:\s*(.*)$/.exec(msg);
    if (mapMatch) {
      var mapIdx = Number(mapMatch[1]) + 1;
      var mapBody = mapMatch[2];
      if (mapBody.indexOf('account must be') === 0) return t('routingErrMapAccount', { n: mapIdx });
      if (mapBody.indexOf('source model must be') === 0) return t('routingErrMapFrom', { n: mapIdx });
      if (mapBody.indexOf('target model must be') === 0) return t('routingErrMapTo', { n: mapIdx });
      if (mapBody.indexOf('cannot remap AGY/Gemini model') === 0) return t('routingErrMapAgy', { n: mapIdx });
      var mapDup = /^duplicate mapping for \((.+), ([^)]+)\)$/.exec(mapBody);
      if (mapDup) {
        return t('routingErrMapDup', { n: mapIdx, account: mapDup[1], from: mapDup[2] });
      }
      return msg;
    }

    var fbMatch = /^fallbackPolicy\.rules\[(\d+)\](.*)$/.exec(msg);
    if (fbMatch) {
      var fbIdx = Number(fbMatch[1]) + 1;
      var fbRest = fbMatch[2];
      if (fbRest.indexOf('cannot target AGY/Gemini models') !== -1) {
        return t('routingErrFallbackAgy');
      }
      var fbDup = /duplicates \((.+), (anthropic|codex)\)$/.exec(fbRest);
      if (fbDup) {
        return t('routingErrFallbackDup', { n: fbIdx, from: fbDup[1], provider: fbDup[2] });
      }
      if (
        fbRest.indexOf('must be a non-empty string') !== -1 ||
        fbRest.indexOf('must be "anthropic" or "codex"') !== -1 ||
        fbRest.indexOf('must be an object') !== -1
      ) {
        return t('routingErrFallbackFields', { n: fbIdx });
      }
      return msg;
    }

    var routeIdxMatch = /^routes\[(\d+)\]:\s*(.*)$/.exec(msg);
    var routeIdx = routeIdxMatch ? (Number(routeIdxMatch[1]) + 1) : 1;
    var routeBody = routeIdxMatch ? routeIdxMatch[2] : msg;

    if (routeBody.indexOf('route.name must be') === 0) {
      return t('routingErrRouteName', { n: routeIdx });
    }
    var dupRouteMatch = /^duplicate route name "([^"]*)"$/.exec(routeBody);
    if (dupRouteMatch) {
      return t('routingErrRouteDupName', { n: routeIdx, name: dupRouteMatch[1] });
    }
    if (routeBody.indexOf('route.match must contain at least one glob pattern') === 0) {
      return t('routingErrRouteMatchEmpty', { n: routeIdx });
    }
    if (/^route\.match\[\d+\] must be a non-empty string/.test(routeBody)) {
      return t('routingErrRouteMatchInvalid', { n: routeIdx });
    }
    if (routeBody.indexOf('route.latencyWeight must be') === 0) {
      return t('routingErrLatencyWeight');
    }
    if (routeBody.indexOf('routes targeting AGY/Gemini models cannot configure fallbackPools or fallbackPolicy') !== -1) {
      return t('routingErrRouteAgyFallback', { n: routeIdx });
    }
    if (routeBody.indexOf('cannot target "agy"') !== -1) {
      return t('routingErrPoolAgy', { n: routeIdx });
    }
    if (routeBody.indexOf('fallbackPools[') !== -1 && routeBody.indexOf('must be "anthropic" or "codex"') !== -1) {
      return t('routingErrPoolProvider', { n: routeIdx });
    }
    if (routeBody.indexOf('fallbackPools[') !== -1 && routeBody.indexOf('must specify provider or non-empty accounts') !== -1) {
      return t('routingErrPoolEmpty', { n: routeIdx });
    }

    var nestedFbMatch = /^fallbackPolicy\.rules\[(\d+)\](.*)$/.exec(routeBody);
    if (nestedFbMatch) {
      return localizeRoutingMessage(routeBody);
    }

    return msg;
  }

  function localizeConflictWarning(w) {
    if (!w || typeof w !== 'object') return String(w || '');
    var rawMsg = w.message ? String(w.message) : String(w);
    if (w.code === 'blocked_route') {
      return t('routingWarnBlockedRoute', { route: w.routeName || '' });
    }
    if (w.code === 'empty_pool') {
      return t('routingWarnEmptyPool', { route: w.routeName || '' });
    }
    if (w.code === 'shadowed_glob') {
      var m = /^Route "([^"]*)" glob "([^"]*)" is shadowed by earlier route "([^"]*)" \("([^"]*)"\)$/.exec(rawMsg);
      if (m) {
        return t('routingWarnShadowedGlob', {
          route: m[1],
          glob: m[2],
          earlier: m[3],
          earlierGlob: m[4],
        });
      }
      if (w.routeName && w.glob && w.earlierRoute && w.earlierGlob) {
        return t('routingWarnShadowedGlob', {
          route: w.routeName,
          glob: w.glob,
          earlier: w.earlierRoute,
          earlierGlob: w.earlierGlob,
        });
      }
      return rawMsg;
    }
    if (w.code === 'duplicate_fallback') {
      var dm = /^Duplicate fallbackPolicy entry for \((.+), ([^)]+)\)$/.exec(rawMsg);
      if (dm) {
        return t('routingWarnDupFallback', { from: dm[1], provider: dm[2] });
      }
      return rawMsg;
    }
    return rawMsg;
  }

  function renderAlertList(container, headingKey, messages) {
    if (!container) return;
    container.textContent = '';
    if (!messages || messages.length === 0) {
      container.classList.add('is-hidden');
      return;
    }
    container.classList.remove('is-hidden');
    var heading = el('div', '', t(headingKey) + ' (' + messages.length + ')');
    container.appendChild(heading);
    var ul = el('ul');
    for (var i = 0; i < messages.length; i++) {
      ul.appendChild(el('li', '', String(messages[i])));
    }
    container.appendChild(ul);
  }

  function buildRouteForValidation(draft) {
    var out = {
      name: typeof draft.name === 'string' ? draft.name.trim() : '',
      match: Array.isArray(draft.match) ? draft.match.slice() : [],
    };
    if (Array.isArray(draft.accounts) && draft.accounts.length > 0) {
      out.accounts = draft.accounts.slice();
    }
    if (Array.isArray(draft.preferredAccounts) && draft.preferredAccounts.length > 0) {
      out.preferredAccounts = draft.preferredAccounts.slice();
    }
    if (draft.latencyWeight !== undefined && draft.latencyWeight !== null && String(draft.latencyWeight).trim() !== '') {
      out.latencyWeight = Number(draft.latencyWeight);
    }
    if (Array.isArray(draft.fallbackPools) && draft.fallbackPools.length > 0) {
      var pools = [];
      for (var i = 0; i < draft.fallbackPools.length; i++) {
        var p = draft.fallbackPools[i];
        var item = {};
        if (p && typeof p.provider === 'string' && p.provider.trim()) {
          item.provider = p.provider.trim();
        }
        if (p && Array.isArray(p.accounts) && p.accounts.length > 0) {
          item.accounts = p.accounts.slice();
        }
        if (p && typeof p.name === 'string' && p.name.trim()) {
          item.name = p.name.trim();
        }
        pools.push(item);
      }
      out.fallbackPools = pools;
    }
    if (draft.fallbackPolicy) {
      out.fallbackPolicy = draft.fallbackPolicy;
    }
    if (draft.bucket && draft.bucket.trim()) {
      out.bucket = draft.bucket.trim();
    }
    if (draft.color && draft.color.trim()) {
      out.color = draft.color.trim();
    }
    return out;
  }

  function validateAllRoutingDrafts() {
    var errors = [];
    var seenNames = [];
    var preparedRoutes = [];

    if (draftAutoDrainMargin !== null && draftAutoDrainMargin !== '') {
      var adm = Number(draftAutoDrainMargin);
      if (!Number.isFinite(adm) || adm < 0 || adm > 0.5) {
        errors.push('autoDrainMargin must be a finite number between 0 and 0.5');
      }
    }

    if (draftLatencyWeight !== null && draftLatencyWeight !== '') {
      var glw = Number(draftLatencyWeight);
      if (!Number.isFinite(glw) || glw < 0 || glw > 5) {
        errors.push('latencyWeight must be a finite number between 0 and 5');
      }
    }

    for (var i = 0; i < draftRoutes.length; i++) {
      var prepared = buildRouteForValidation(draftRoutes[i]);
      preparedRoutes.push(prepared);
      var rCheck = validateRouteDraft(prepared, seenNames);
      if (!rCheck.ok) {
        for (var e = 0; e < rCheck.errors.length; e++) {
          errors.push('routes[' + i + ']: ' + rCheck.errors[e]);
        }
      }
      if (prepared.name) seenNames.push(prepared.name);
    }

    var fbCheck = validateFallbackPolicyDraft(draftFallbackPolicy);
    if (!fbCheck.ok) {
      for (var f = 0; f < fbCheck.errors.length; f++) {
        errors.push(fbCheck.errors[f]);
      }
    }

    for (var b = 0; b < draftBlockedModels.length; b++) {
      var bm = draftBlockedModels[b];
      if (typeof bm !== 'string' || !bm.trim() || bm.length > 200) {
        errors.push('blockedModels[' + b + '] must be a non-empty string (<= 200 chars)');
      }
    }

    var seenMapPairs = Object.create(null);
    for (var m = 0; m < draftAccountModelMaps.length; m++) {
      var row = draftAccountModelMaps[m];
      var acct = row && typeof row.account === 'string' ? row.account.trim() : '';
      var fromM = row && typeof row.fromModel === 'string' ? row.fromModel.trim() : '';
      var toM = row && typeof row.toModel === 'string' ? row.toModel.trim() : '';
      var prefix = 'accountModelMaps[' + m + ']';
      if (!acct || isForbiddenKey(acct)) {
        errors.push(prefix + ': account must be a valid non-empty account name or ID');
      }
      if (!fromM || fromM.length > 200 || isForbiddenKey(fromM)) {
        errors.push(prefix + ': source model must be a non-empty string (<= 200 chars)');
      }
      if (!toM || toM.length > 200) {
        errors.push(prefix + ': target model must be a non-empty string (<= 200 chars)');
      }
      if (fromM && toM && isAgyModelPattern(fromM) && !isAgyModelPattern(toM)) {
        errors.push(prefix + ': cannot remap AGY/Gemini model "' + fromM + '" to non-AGY model "' + toM + '"');
      }
      if (acct && fromM) {
        var pairKey = acct + '\u0000' + fromM;
        if (seenMapPairs[pairKey]) {
          errors.push(prefix + ': duplicate mapping for (' + acct + ', ' + fromM + ')');
        } else {
          seenMapPairs[pairKey] = true;
        }
      }
    }

    var warnings = detectRouteConflicts(preparedRoutes, draftBlockedModels, draftFallbackPolicy);
    renderAlertList(byId('routingValidationErrors'), 'routingValidationErrors', errors.map(localizeRoutingMessage));
    var warningTexts = warnings.map(localizeConflictWarning);
    renderAlertList(byId('routingConflictWarnings'), 'routingConflictWarnings', warningTexts);

    return {
      ok: errors.length === 0,
      errors: errors,
      warnings: warnings,
      routes: preparedRoutes,
    };
  }

  function makeField(labelText, controlEl) {
    var wrap = el('div', 'v23-field');
    wrap.appendChild(el('label', '', labelText));
    wrap.appendChild(controlEl);
    return wrap;
  }

  function renderRoutingRulesList() {
    var container = byId('routingRulesList');
    if (!container) return;
    container.textContent = '';
    routePickers = [];

    if (draftRoutes.length === 0) {
      container.appendChild(el('div', 'v23-empty-state', t('routingBtnAddRule')));
      return;
    }

    draftRoutes.forEach(function (route, idx) {
      var card = el('div', 'routing-rule-card');

      var head = el('div', 'v23-section-head');
      var titleGroup = el('div', 'row');
      titleGroup.appendChild(el('span', 'badge', '#' + (idx + 1)));
      var titleSpan = el('span', 'name', route.name || ('route-' + (idx + 1)));
      titleGroup.appendChild(titleSpan);
      head.appendChild(titleGroup);

      var actions = el('div', 'v23-toolbar');
      var btnUp = el('button', 'btn btn-xs', t('routingRuleMoveUp'));
      btnUp.type = 'button';
      btnUp.disabled = idx === 0;
      btnUp.addEventListener('click', function () {
        draftRoutes = reorderArrayItem(draftRoutes, idx, idx - 1);
        renderRoutingRulesList();
        validateAllRoutingDrafts();
      });

      var btnDown = el('button', 'btn btn-xs', t('routingRuleMoveDown'));
      btnDown.type = 'button';
      btnDown.disabled = idx === draftRoutes.length - 1;
      btnDown.addEventListener('click', function () {
        draftRoutes = reorderArrayItem(draftRoutes, idx, idx + 1);
        renderRoutingRulesList();
        validateAllRoutingDrafts();
      });

      var btnDel = el('button', 'btn btn-xs btn-bad', t('routingRuleDelete'));
      btnDel.type = 'button';
      btnDel.addEventListener('click', function () {
        draftRoutes.splice(idx, 1);
        renderRoutingRulesList();
        validateAllRoutingDrafts();
      });

      actions.appendChild(btnUp);
      actions.appendChild(btnDown);
      actions.appendChild(btnDel);
      head.appendChild(actions);
      card.appendChild(head);

      var grid = el('div', 'v23-filter-grid');

      var inName = el('input');
      inName.type = 'text';
      inName.autocomplete = 'off';
      inName.value = route.name || '';
      inName.addEventListener('input', function () {
        route.name = inName.value;
        titleSpan.textContent = route.name || ('route-' + (idx + 1));
        validateAllRoutingDrafts();
      });
      grid.appendChild(makeField(t('routingRuleName'), inName));

      var inMatch = el('input');
      inMatch.type = 'text';
      inMatch.autocomplete = 'off';
      inMatch.placeholder = 'claude-*, gpt-*';
      inMatch.value = formatCsvList(route.match);
      inMatch.addEventListener('input', function () {
        route.match = parseCsvList(inMatch.value);
        validateAllRoutingDrafts();
      });
      grid.appendChild(makeField(t('routingRuleMatch'), inMatch));

      var acctsPicker = createAccountMultiPicker({
        getSelected: function () { return route.accounts; },
        setSelected: function (next) { route.accounts = next; },
        onChange: validateAllRoutingDrafts,
      });
      routePickers.push(acctsPicker);
      grid.appendChild(makeField(t('routingRuleAccounts'), acctsPicker.el));

      var prefPicker = createAccountMultiPicker({
        getSelected: function () { return route.preferredAccounts; },
        setSelected: function (next) { route.preferredAccounts = next; },
        onChange: validateAllRoutingDrafts,
      });
      routePickers.push(prefPicker);
      grid.appendChild(makeField(t('routingRulePreferred'), prefPicker.el));

      var inLw = el('input');
      inLw.type = 'number';
      inLw.min = '0';
      inLw.max = '5';
      inLw.step = '0.1';
      inLw.value = route.latencyWeight !== undefined && route.latencyWeight !== null ? String(route.latencyWeight) : '';
      inLw.addEventListener('input', function () {
        route.latencyWeight = inLw.value;
        validateAllRoutingDrafts();
      });
      grid.appendChild(makeField(t('routingRuleLatencyWeight'), inLw));

      card.appendChild(grid);

      // Ordered fallbackPools editor
      var poolsHead = el('div', 'v23-section-head');
      poolsHead.appendChild(el('span', 'tag', t('routingRuleFallbackPools')));
      var btnAddPool = el('button', 'btn btn-xs', t('routingBtnAddPool'));
      btnAddPool.type = 'button';
      btnAddPool.dataset.action = 'add-pool';
      btnAddPool.title = t('routingAddPoolTitle');
      btnAddPool.setAttribute('aria-label', btnAddPool.title);
      btnAddPool.addEventListener('click', function () {
        if (!Array.isArray(route.fallbackPools)) route.fallbackPools = [];
        route.fallbackPools.push({ provider: 'codex', accounts: [], name: '' });
        renderRoutingRulesList();
        validateAllRoutingDrafts();
      });
      poolsHead.appendChild(btnAddPool);
      card.appendChild(poolsHead);

      if (Array.isArray(route.fallbackPools) && route.fallbackPools.length > 0) {
        var poolsStack = el('div', 'v23-stack');
        route.fallbackPools.forEach(function (pool, pIdx) {
          var pRow = el('div', 'v23-filter-grid');

          var selProv = el('select', 'v23-select');
          ['', 'anthropic', 'codex'].forEach(function (pv) {
            var opt = el('option', '', pv || '—');
            opt.value = pv;
            selProv.appendChild(opt);
          });
          var poolPicker = createAccountMultiPicker({
            getSelected: function () { return pool.accounts; },
            setSelected: function (next) { pool.accounts = next; },
            getProviderFilter: function () { return pool.provider || ''; },
            onChange: validateAllRoutingDrafts,
          });
          routePickers.push(poolPicker);

          selProv.value = pool.provider || '';
          selProv.addEventListener('change', function () {
            pool.provider = selProv.value;
            poolPicker.refresh();
            validateAllRoutingDrafts();
          });
          pRow.appendChild(makeField(t('routingFallbackToProvider'), selProv));

          pRow.appendChild(makeField(t('routingRuleAccounts'), poolPicker.el));

          var poolBtns = el('div', 'v23-toolbar');
          var btnPoolUp = el('button', 'btn btn-xs', '↑');
          btnPoolUp.type = 'button';
          btnPoolUp.title = t('routingPoolMoveUpTitle');
          btnPoolUp.setAttribute('aria-label', btnPoolUp.title);
          btnPoolUp.disabled = pIdx === 0;
          btnPoolUp.addEventListener('click', function () {
            route.fallbackPools = reorderArrayItem(route.fallbackPools, pIdx, pIdx - 1);
            renderRoutingRulesList();
            validateAllRoutingDrafts();
          });

          var btnPoolDown = el('button', 'btn btn-xs', '↓');
          btnPoolDown.type = 'button';
          btnPoolDown.title = t('routingPoolMoveDownTitle');
          btnPoolDown.setAttribute('aria-label', btnPoolDown.title);
          btnPoolDown.disabled = pIdx === route.fallbackPools.length - 1;
          btnPoolDown.addEventListener('click', function () {
            route.fallbackPools = reorderArrayItem(route.fallbackPools, pIdx, pIdx + 1);
            renderRoutingRulesList();
            validateAllRoutingDrafts();
          });

          var btnPoolDel = el('button', 'btn btn-xs btn-bad', '✕');
          btnPoolDel.type = 'button';
          btnPoolDel.title = t('routingRemoveEntryTitle');
          btnPoolDel.setAttribute('aria-label', btnPoolDel.title);
          btnPoolDel.addEventListener('click', function () {
            route.fallbackPools.splice(pIdx, 1);
            renderRoutingRulesList();
            validateAllRoutingDrafts();
          });

          poolBtns.appendChild(btnPoolUp);
          poolBtns.appendChild(btnPoolDown);
          poolBtns.appendChild(btnPoolDel);
          pRow.appendChild(poolBtns);
          poolsStack.appendChild(pRow);
        });
        card.appendChild(poolsStack);
      }

      container.appendChild(card);
    });
  }

  function renderFallbackRulesList() {
    var container = byId('routingFallbackRulesList');
    if (!container) return;
    container.textContent = '';

    var rules = Array.isArray(draftFallbackPolicy.rules) ? draftFallbackPolicy.rules : [];
    if (rules.length === 0) {
      container.appendChild(el('div', 'v23-empty-state', t('routingFallbackAdd')));
      return;
    }

    rules.forEach(function (rule, idx) {
      var card = el('div', 'routing-rule-card');
      var grid = el('div', 'v23-filter-grid');

      var inFrom = el('input');
      inFrom.type = 'text';
      inFrom.autocomplete = 'off';
      inFrom.placeholder = 'claude-sonnet-4-5';
      inFrom.value = rule.fromModel || '';
      inFrom.addEventListener('input', function () {
        rule.fromModel = inFrom.value;
        validateAllRoutingDrafts();
      });
      grid.appendChild(makeField(t('routingFallbackFromModel'), inFrom));

      var selProv = el('select', 'v23-select');
      ['anthropic', 'codex'].forEach(function (pv) {
        var opt = el('option', '', pv);
        opt.value = pv;
        selProv.appendChild(opt);
      });
      selProv.value = rule.toProvider === 'anthropic' ? 'anthropic' : 'codex';
      selProv.addEventListener('change', function () {
        rule.toProvider = selProv.value;
        validateAllRoutingDrafts();
      });
      grid.appendChild(makeField(t('routingFallbackToProvider'), selProv));

      var inTo = el('input');
      inTo.type = 'text';
      inTo.autocomplete = 'off';
      inTo.placeholder = 'gpt-5.3-codex';
      inTo.value = rule.toModel || '';
      inTo.addEventListener('input', function () {
        rule.toModel = inTo.value;
        validateAllRoutingDrafts();
      });
      grid.appendChild(makeField(t('routingFallbackToModel'), inTo));

      var btnDel = el('button', 'btn btn-xs btn-bad', '✕');
      btnDel.type = 'button';
      btnDel.title = t('routingRemoveEntryTitle');
      btnDel.setAttribute('aria-label', btnDel.title);
      btnDel.addEventListener('click', function () {
        draftFallbackPolicy.rules.splice(idx, 1);
        renderFallbackRulesList();
        validateAllRoutingDrafts();
      });
      var delWrap = el('div', 'v23-toolbar');
      delWrap.appendChild(btnDel);
      grid.appendChild(delWrap);

      card.appendChild(grid);
      container.appendChild(card);
    });
  }

  function renderModelMapsList() {
    var container = byId('routingModelMapsList');
    if (!container) return;
    container.textContent = '';
    modelMapSelectRefs = [];

    if (draftAccountModelMaps.length === 0) {
      container.appendChild(el('div', 'v23-empty-state', t('routingBtnAddModelMap')));
      return;
    }

    draftAccountModelMaps.forEach(function (row, idx) {
      var card = el('div', 'routing-rule-card');
      var grid = el('div', 'v23-filter-grid');

      var selAcct = el('select', 'v23-select');
      populateAccountSelect(selAcct, {
        currentValue: row.account || '',
        matchById: true,
      });
      selAcct.addEventListener('change', function () {
        row.account = selAcct.value;
        validateAllRoutingDrafts();
      });
      modelMapSelectRefs.push({ selectEl: selAcct, row: row });
      grid.appendChild(makeField(t('routingModelMapAccount'), selAcct));

      var inFrom = el('input');
      inFrom.type = 'text';
      inFrom.autocomplete = 'off';
      inFrom.placeholder = 'claude-opus-4-6';
      inFrom.value = row.fromModel || '';
      inFrom.addEventListener('input', function () {
        row.fromModel = inFrom.value;
        validateAllRoutingDrafts();
      });
      grid.appendChild(makeField(t('routingModelMapFrom'), inFrom));

      var inTo = el('input');
      inTo.type = 'text';
      inTo.autocomplete = 'off';
      inTo.placeholder = 'claude-sonnet-4-5';
      inTo.value = row.toModel || '';
      inTo.addEventListener('input', function () {
        row.toModel = inTo.value;
        validateAllRoutingDrafts();
      });
      grid.appendChild(makeField(t('routingModelMapTo'), inTo));

      var btnDel = el('button', 'btn btn-xs btn-bad', '✕');
      btnDel.type = 'button';
      btnDel.title = t('routingRemoveEntryTitle');
      btnDel.setAttribute('aria-label', btnDel.title);
      btnDel.addEventListener('click', function () {
        draftAccountModelMaps.splice(idx, 1);
        renderModelMapsList();
        validateAllRoutingDrafts();
      });
      var delWrap = el('div', 'v23-toolbar');
      delWrap.appendChild(btnDel);
      grid.appendChild(delWrap);

      card.appendChild(grid);
      container.appendChild(card);
    });
  }

  function findClientKeyByName(name) {
    for (var i = 0; i < loadedClientKeys.length; i++) {
      if (loadedClientKeys[i] && loadedClientKeys[i].name === name) {
        return loadedClientKeys[i];
      }
    }
    return null;
  }

  function formatFailoverChainValue(chain) {
    if (!Array.isArray(chain) || chain.length === 0) return '';
    return chain.map(function (hop) {
      if (!hop || typeof hop !== 'object' || !hop.target) return '';
      return hop.model ? (String(hop.target) + ':' + String(hop.model)) : String(hop.target);
    }).filter(Boolean).join(', ');
  }

  function parseFailoverChainInput(raw, prevChain) {
    var parts = parseCsvList(raw);
    var prevList = Array.isArray(prevChain) ? prevChain : [];
    var usedPrev = Object.create(null);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var token = parts[i];
      var sep = token.indexOf(':');
      var tgt = sep > 0 ? token.slice(0, sep).trim().toLowerCase() : token.toLowerCase();
      var mdl = sep > 0 ? token.slice(sep + 1).trim() : '';
      if (!tgt) continue;
      var entry = mdl ? { target: tgt, model: mdl } : { target: tgt };
      for (var p = 0; p < prevList.length; p++) {
        if (usedPrev[p]) continue;
        var prev = prevList[p];
        if (!prev || typeof prev !== 'object') continue;
        var prevTgt = typeof prev.target === 'string' ? prev.target.trim().toLowerCase() : '';
        var prevMdl = typeof prev.model === 'string' ? prev.model.trim() : '';
        if (prevTgt === tgt && prevMdl === mdl) {
          usedPrev[p] = true;
          if (typeof prev.name === 'string' && prev.name.trim()) entry.name = prev.name.trim();
          if (Array.isArray(prev.accounts) && prev.accounts.length > 0) entry.accounts = prev.accounts.slice();
          if (prev.modelMap && typeof prev.modelMap === 'object') entry.modelMap = Object.assign({}, prev.modelMap);
          break;
        }
      }
      out.push(entry);
    }
    return out;
  }

  function populateKeyPolicyFields(name) {
    var entry = findClientKeyByName(name);
    var rp = entry && entry.routingPolicy && typeof entry.routingPolicy === 'object' ? entry.routingPolicy : {};

    var setVal = function (id, val) {
      var node = byId(id);
      if (node) node.value = val;
    };

    setVal('inKeyMaxRpm', entry && entry.maxRpm != null ? String(entry.maxRpm) : '');
    setVal('inKeyMaxStreams', entry && entry.maxConcurrentStreams != null ? String(entry.maxConcurrentStreams) : '');
    setVal('inKeyMaxDailyTokens', entry && entry.maxDailyTokens != null ? String(entry.maxDailyTokens) : '');
    setVal('inKeyMaxMonthlyTokens', entry && entry.maxMonthlyTokens != null ? String(entry.maxMonthlyTokens) : '');
    setVal('inKeyAllowedModels', entry && Array.isArray(entry.allowedModels) ? formatCsvList(entry.allowedModels) : '');
    setVal('inKeyAllowedProviders', entry && Array.isArray(entry.allowedProviders) ? formatCsvList(entry.allowedProviders) : '');
    draftKeyAccountPool = Array.isArray(rp.accountPool) ? rp.accountPool.slice() : [];
    draftKeyPreferredAccounts = Array.isArray(rp.preferredAccounts) ? rp.preferredAccounts.slice() : [];
    if (keyAccountPoolPicker) keyAccountPoolPicker.refresh();
    if (keyPreferredAccountsPicker) keyPreferredAccountsPicker.refresh();
    setVal('inKeyLatencyWeight', rp.latencyWeight != null ? String(rp.latencyWeight) : '');
    setVal('selKeyByokSelection', rp.byokSelection || 'priority');
    setVal('inKeyFailoverChain', formatFailoverChainValue(rp.failoverChain));
    lastKeyPolicyErrors = [];
    renderAlertList(byId('keyPolicyErrors'), 'routingValidationErrors', []);
  }

  function populateClientKeySelects() {
    var policySel = byId('selKeyPolicyTarget');
    var traceSel = byId('selTraceClient');
    var prevPolicy = policySel ? policySel.value : '';
    var prevTrace = traceSel ? traceSel.value : '';

    if (policySel) {
      policySel.textContent = '';
      if (loadedClientKeys.length === 0) {
        var emptyOpt = el('option', '', '—');
        emptyOpt.value = '';
        policySel.appendChild(emptyOpt);
      } else {
        for (var i = 0; i < loadedClientKeys.length; i++) {
          var kName = loadedClientKeys[i].name;
          var opt = el('option', '', kName);
          opt.value = kName;
          policySel.appendChild(opt);
        }
        policySel.value = findClientKeyByName(prevPolicy) ? prevPolicy : loadedClientKeys[0].name;
      }
      populateKeyPolicyFields(policySel.value);
    }

    if (traceSel) {
      traceSel.textContent = '';
      var noneOpt = el('option', '', '—');
      noneOpt.value = '';
      traceSel.appendChild(noneOpt);
      for (var j = 0; j < loadedClientKeys.length; j++) {
        var tName = loadedClientKeys[j].name;
        var tOpt = el('option', '', tName);
        tOpt.value = tName;
        traceSel.appendChild(tOpt);
      }
      traceSel.value = findClientKeyByName(prevTrace) ? prevTrace : '';
    }
  }

  function buildAccountModelMapsPayload() {
    var payload = Object.create(null);
    var loadedKeys = Object.keys(loadedModelMapAccounts);
    for (var i = 0; i < loadedKeys.length; i++) {
      payload[loadedKeys[i]] = null;
    }
    for (var j = 0; j < draftAccountModelMaps.length; j++) {
      var row = draftAccountModelMaps[j];
      var acct = row.account.trim();
      var fromM = row.fromModel.trim();
      var toM = row.toModel.trim();
      if (!acct || !fromM || !toM) continue;
      if (!payload[acct] || typeof payload[acct] !== 'object') {
        payload[acct] = {};
      }
      payload[acct][fromM] = toM;
    }
    var plain = {};
    var pKeys = Object.keys(payload);
    for (var k = 0; k < pKeys.length; k++) {
      plain[pKeys[k]] = payload[pKeys[k]];
    }
    return plain;
  }

  function saveRoutingConfiguration(btn) {
    if (!dashboardAuthed) return;
    var validation = validateAllRoutingDrafts();
    if (!validation.ok) return;

    var fbRules = [];
    for (var i = 0; i < draftFallbackPolicy.rules.length; i++) {
      var r = draftFallbackPolicy.rules[i];
      fbRules.push({
        fromModel: r.fromModel.trim(),
        toProvider: r.toProvider,
        toModel: r.toModel.trim(),
      });
    }

    var rulesPayload = {
      routes: validation.routes,
      fallbackPolicy: {
        mode: draftFallbackPolicy.mode,
        rules: fbRules,
      },
      blockedModels: draftBlockedModels.slice(),
      accountModelMaps: buildAccountModelMapsPayload(),
    };

    var routingPatch = {};
    var needRoutingPost = false;
    var nextAdm = draftAutoDrainMargin !== null && String(draftAutoDrainMargin).trim() !== ''
      ? Number(draftAutoDrainMargin)
      : null;
    if (nextAdm !== null && nextAdm !== initialAutoDrainMargin) {
      routingPatch.autoDrainMargin = nextAdm;
      needRoutingPost = true;
    }
    var nextLw = draftLatencyWeight !== null && String(draftLatencyWeight).trim() !== ''
      ? Number(draftLatencyWeight)
      : null;
    if (nextLw !== null && nextLw !== initialLatencyWeight) {
      routingPatch.latencyWeight = nextLw;
      needRoutingPost = true;
    }

    var gen = pollGeneration;
    if (btn) btn.disabled = true;

    apiCall('/agent-lb/api/routing/rules', 'POST', rulesPayload)
      .then(function (rulesRes) {
        if (gen !== pollGeneration || !dashboardAuthed || !rulesRes) return null;
        if (!rulesRes.ok) {
          var errMsg = localizeRoutingMessage(rulesRes.error || 'unknown error');
          renderAlertList(byId('routingValidationErrors'), 'routingValidationErrors', [errMsg]);
          note('error', t('routingSaveErr', { error: errMsg }));
          return null;
        }
        if (!needRoutingPost) return { ok: true };
        return apiCall('/agent-lb/api/routing', 'POST', routingPatch);
      })
      .then(function (routingRes) {
        if (gen !== pollGeneration || !dashboardAuthed || !routingRes) return;
        if (!routingRes.ok) {
          var errMsg = localizeRoutingMessage(routingRes.error || 'unknown error');
          renderAlertList(byId('routingValidationErrors'), 'routingValidationErrors', [errMsg]);
          note('error', t('routingSaveErr', { error: errMsg }));
          return;
        }
        note('ok', t('routingSavedOk'));
        loadRoutingEditor();
        poll(true);
      })
      .catch(function (err) {
        if (gen !== pollGeneration) return;
        var msg = localizeRoutingMessage(err && err.message ? err.message : String(err));
        renderAlertList(byId('routingValidationErrors'), 'routingValidationErrors', [msg]);
        note('error', t('routingSaveErr', { error: msg }));
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function readOptionalNumber(id) {
    var node = byId(id);
    if (!node) return null;
    var trimmed = String(node.value || '').trim();
    if (!trimmed) return null;
    return Number(trimmed);
  }

  function saveSelectedKeyPolicy(btn) {
    if (!dashboardAuthed) return;
    var sel = byId('selKeyPolicyTarget');
    var targetName = sel ? String(sel.value || '').trim() : '';
    if (!targetName) {
      lastKeyPolicyErrors = ['Select a client key first'];
      renderAlertList(byId('keyPolicyErrors'), 'routingValidationErrors', lastKeyPolicyErrors.map(localizeRoutingMessage));
      return;
    }

    var existing = findClientKeyByName(targetName);
    var prevRp = existing && existing.routingPolicy && typeof existing.routingPolicy === 'object'
      ? existing.routingPolicy
      : null;

    var maxRpm = readOptionalNumber('inKeyMaxRpm');
    var maxStreams = readOptionalNumber('inKeyMaxStreams');
    var maxDaily = readOptionalNumber('inKeyMaxDailyTokens');
    var maxMonthly = readOptionalNumber('inKeyMaxMonthlyTokens');
    var allowedModels = parseCsvList(byId('inKeyAllowedModels') ? byId('inKeyAllowedModels').value : '');
    var allowedProviders = parseCsvList(byId('inKeyAllowedProviders') ? byId('inKeyAllowedProviders').value : '');
    var accountPool = draftKeyAccountPool.slice();
    var preferredAccounts = draftKeyPreferredAccounts.slice();
    var latencyWeight = readOptionalNumber('inKeyLatencyWeight');
    var byokSelNode = byId('selKeyByokSelection');
    var byokSelection = byokSelNode ? String(byokSelNode.value || 'priority').trim().toLowerCase() : 'priority';
    var failoverChain = parseFailoverChainInput(byId('inKeyFailoverChain') ? byId('inKeyFailoverChain').value : '', prevRp ? prevRp.failoverChain : null);

    var rpObj = {};
    if (accountPool.length > 0) rpObj.accountPool = accountPool;
    if (preferredAccounts.length > 0) rpObj.preferredAccounts = preferredAccounts;
    if (latencyWeight !== null) rpObj.latencyWeight = latencyWeight;
    if (byokSelection && byokSelection !== 'priority') rpObj.byokSelection = byokSelection;
    if (failoverChain.length > 0) rpObj.failoverChain = failoverChain;
    if (prevRp && Array.isArray(prevRp.fallbackPools) && prevRp.fallbackPools.length > 0) {
      rpObj.fallbackPools = prevRp.fallbackPools;
    }
    if (prevRp && prevRp.fallbackPolicy) {
      rpObj.fallbackPolicy = prevRp.fallbackPolicy;
    }
    var routingPolicy = Object.keys(rpObj).length > 0 ? rpObj : null;

    var draftForCheck = {
      maxRpm: maxRpm,
      maxConcurrentStreams: maxStreams,
      maxDailyTokens: maxDaily,
      maxMonthlyTokens: maxMonthly,
      routingPolicy: routingPolicy,
    };

    var check = validateKeyPolicyDraft(draftForCheck);
    var errors = check.errors.slice();
    for (var i = 0; i < allowedProviders.length; i++) {
      if (!ALLOWED_KEY_PROVIDERS[allowedProviders[i]]) {
        errors.push('allowedProviders contains invalid provider "' + allowedProviders[i] + '" (use anthropic, codex, agy, grok, muse)');
      }
    }

    if (errors.length > 0) {
      lastKeyPolicyErrors = errors.slice();
      renderAlertList(byId('keyPolicyErrors'), 'routingValidationErrors', lastKeyPolicyErrors.map(localizeRoutingMessage));
      return;
    }

    var payload = {
      name: targetName,
      maxRpm: maxRpm,
      maxConcurrentStreams: maxStreams,
      maxDailyTokens: maxDaily,
      maxMonthlyTokens: maxMonthly,
      allowedModels: allowedModels.length > 0 ? allowedModels : null,
      allowedProviders: allowedProviders.length > 0 ? allowedProviders : null,
      routingPolicy: routingPolicy,
    };

    var gen = pollGeneration;
    if (btn) btn.disabled = true;

    apiCall('/agent-lb/api/keys/policy', 'POST', payload)
      .then(function (res) {
        if (gen !== pollGeneration || !dashboardAuthed || !res) return;
        if (!res.ok) {
          var rawErr = res.error || 'unknown error';
          var errMsg = localizeRoutingMessage(rawErr);
          lastKeyPolicyErrors = [rawErr];
          renderAlertList(byId('keyPolicyErrors'), 'routingValidationErrors', [errMsg]);
          note('error', t('routingSaveErr', { error: errMsg }));
          return;
        }
        lastKeyPolicyErrors = [];
        renderAlertList(byId('keyPolicyErrors'), 'routingValidationErrors', []);
        if (existing && res.policy) {
          existing.maxRpm = res.policy.maxRpm;
          existing.maxConcurrentStreams = res.policy.maxConcurrentStreams;
          existing.maxDailyTokens = res.policy.maxDailyTokens;
          existing.maxMonthlyTokens = res.policy.maxMonthlyTokens;
          existing.allowedModels = res.policy.allowedModels;
          existing.allowedProviders = res.policy.allowedProviders;
          existing.routingPolicy = res.policy.routingPolicy;
        }
        note('ok', t('routingSavedOk'));
        poll(true);
      })
      .catch(function (err) {
        if (gen !== pollGeneration) return;
        var rawMsg = err && err.message ? err.message : String(err);
        var msg = localizeRoutingMessage(rawMsg);
        lastKeyPolicyErrors = [rawMsg];
        renderAlertList(byId('keyPolicyErrors'), 'routingValidationErrors', [msg]);
        note('error', t('routingSaveErr', { error: msg }));
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function renderTraceResult(res) {
    var box = byId('routeTraceResult');
    if (!box) return;
    box.textContent = '';

    if (!res) {
      box.appendChild(el('div', 'v23-empty-state', t('routingTraceEmpty')));
      return;
    }

    if (!res.ok) {
      box.appendChild(el('div', 'v23-error-box', res.error ? localizeRoutingMessage(res.error) : t('routingTraceErr')));
      return;
    }

    var stack = el('div', 'v23-stack');

    // Winner / Blocked summary row
    var summaryRow = el('div', 'row');
    if (res.blockedBy) {
      summaryRow.appendChild(el('span', 'badge error', t('routingTraceBlocked')));
      var blkText = (res.blockedBy.stage || '') + ': ' + (res.blockedBy.reason || t('routesBlocked'));
      if (res.blockedBy.status) blkText += ' (HTTP ' + res.blockedBy.status + ')';
      summaryRow.appendChild(el('span', 'badt', blkText));
    } else if (res.selected) {
      summaryRow.appendChild(el('span', 'badge active', t('routingTraceWinner')));
      var acctLabel = res.selected.name || res.selected.account || '—';
      var winDesc = acctLabel + ' (' + (res.selected.provider || res.provider || '—') + ')';
      if (res.selected.targetModel) winDesc += ' → ' + res.selected.targetModel;
      summaryRow.appendChild(el('span', 'name', winDesc));
    } else {
      summaryRow.appendChild(el('span', 'badge throttled', res.reason || t('routingTraceNoEligible')));
    }
    if (res.reason) {
      summaryRow.appendChild(el('span', 'badge', t('routingTraceReason', { reason: res.reason })));
    }
    stack.appendChild(summaryRow);

    // Signals & policy badges
    var chips = el('div', 'row');
    if (res.policy && res.policy.matchedRule) {
      chips.appendChild(el('span', 'badge current', t('routingTraceRule', { rule: res.policy.matchedRule })));
    }
    if (res.agyIsolated) {
      chips.appendChild(el('span', 'badge badge-plan', t('routingTraceAgyIsolated')));
    }
    if (res.antiStarvationFallback) {
      chips.appendChild(el('span', 'badge throttled', t('routingTraceAntiStarvation')));
    }
    if (res.rpm) {
      var rpmTxt;
      if (res.rpm.limit != null) {
        rpmTxt = res.rpm.allowed
          ? t('routingTraceRpmOk', { rem: fmtNum(res.rpm.remaining) })
          : t('routingTraceRpmLimit', { rem: fmtNum(res.rpm.remaining) });
        rpmTxt += ' · ' + fmtNum(res.rpm.current) + '/' + fmtNum(res.rpm.limit);
      } else {
        rpmTxt = t('routingTraceRpmUnlimited');
      }
      chips.appendChild(el('span', 'badge ' + (res.rpm.allowed ? 'active' : 'error'), rpmTxt));
    }
    if (res.concurrency) {
      var concTxt = res.concurrency.admitted
        ? t('routingTraceConcurrencyAdmitted')
        : (t('routingTraceConcurrencyDenied') + (res.concurrency.limitReason ? ' (' + res.concurrency.limitReason + ')' : ''));
      chips.appendChild(el('span', 'badge ' + (res.concurrency.admitted ? 'active' : 'error'), concTxt));
    }
    if (res.bandSummary && res.bandSummary.kind && res.bandSummary.kind !== 'none') {
      chips.appendChild(el('span', 'badge', t('routingTraceBand', { band: res.bandSummary.kind })));
    }
    if (chips.childNodes.length > 0) {
      stack.appendChild(chips);
    }

    // Fallback trace steps
    if (Array.isArray(res.fallbackTrace) && res.fallbackTrace.length > 0) {
      var fbWrap = el('div', 'v23-stack');
      fbWrap.appendChild(el('span', 'tag', t('routingTraceFallbackSteps')));
      for (var f = 0; f < res.fallbackTrace.length; f++) {
        var step = res.fallbackTrace[f];
        var stepRow = el('div', 'row');
        stepRow.appendChild(el('span', 'badge ' + (step.matched ? 'active' : 'throttled'), step.pool || step.provider || ('step-' + (f + 1))));
        var stepInfo = (step.provider || '') + ' · ' + (step.reason || '');
        if (step.selectedAccount) stepInfo += ' → ' + step.selectedAccount;
        if (step.targetModel) stepInfo += ' (' + step.targetModel + ')';
        stepRow.appendChild(el('span', 'mono', stepInfo));
        fbWrap.appendChild(stepRow);
      }
      stack.appendChild(fbWrap);
    }

    // Candidates comparison table
    if (Array.isArray(res.candidates) && res.candidates.length > 0) {
      stack.appendChild(el('span', 'tag', t('routingTraceCandidates') + ' (' + res.candidates.length + ')'));
      var tblWrap = el('div', 'table-responsive');
      var tbl = el('table', 'v23-table');
      var thead = el('thead');
      var hr = el('tr');
      [
        t('routingTraceColAccount'),
        t('routingTraceColProvider'),
        t('routingTraceColPrio'),
        t('routingTraceColStatus'),
        t('routingTraceColCb'),
        t('routingTraceColDrain'),
        t('routingTraceColLatency'),
        t('routingTraceColScore'),
      ].forEach(function (col) {
        hr.appendChild(el('th', '', col));
      });
      thead.appendChild(hr);
      tbl.appendChild(thead);

      var tbody = el('tbody');
      for (var c = 0; c < res.candidates.length; c++) {
        var cand = res.candidates[c];
        var tr = el('tr');
        tr.appendChild(el('td', 'mono', cand.name || cand.accountKey || '—'));
        tr.appendChild(el('td', '', cand.provider || '—'));
        tr.appendChild(el('td', 'num', String(cand.priority != null ? cand.priority : 0)));

        var stTd = el('td');
        if (cand.eligible) {
          stTd.appendChild(el('span', 'badge active', t('routingTraceEligible')));
        } else {
          stTd.appendChild(el('span', 'badge error', cand.unavailableReason || t('routingTraceUnavailable')));
        }
        tr.appendChild(stTd);

        var cbState = cand.circuitBreaker && cand.circuitBreaker.state ? cand.circuitBreaker.state : 'closed';
        var cbLabel = cbState === 'open'
          ? t('routingCbOpen')
          : ((cbState === 'half-open' || cbState === 'half_open') ? t('routingCbHalfOpen') : t('routingCbClosed'));
        var cbTd = el('td');
        cbTd.appendChild(el('span', 'badge ' + (cbState === 'open' ? 'error' : (cbState === 'half-open' || cbState === 'half_open') ? 'throttled' : ''), cbLabel));
        tr.appendChild(cbTd);

        var drainMode = cand.drain && cand.drain.mode ? cand.drain.mode : 'none';
        var drainLabel = drainMode === 'manual'
          ? t('routingDrainManual')
          : (drainMode === 'pre-quota' ? t('routingDrainPreQuota') : (drainMode === 'none' ? t('routingDrainNone') : drainMode));
        tr.appendChild(el('td', '', drainLabel));

        var lat = cand.latency || {};
        var ewmaStr = typeof lat.ewmaTtftMs === 'number' ? Math.round(lat.ewmaTtftMs) + 'ms' : '—';
        var p95Str = typeof lat.p95TtftMs === 'number' ? Math.round(lat.p95TtftMs) + 'ms' : '—';
        var penStr = typeof lat.penalty === 'number' ? lat.penalty.toFixed(2) : '0.00';
        tr.appendChild(el('td', 'mono', ewmaStr + ' / ' + p95Str + ' / ' + penStr));

        var scoreStr = typeof cand.score === 'number' ? cand.score.toFixed(3) : '—';
        tr.appendChild(el('td', 'num mono', scoreStr));
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      tblWrap.appendChild(tbl);
      stack.appendChild(tblWrap);
    }

    box.appendChild(stack);
  }

  function runRouteTrace(btn) {
    if (!dashboardAuthed) return;
    var modelVal = byId('inTraceModel') ? String(byId('inTraceModel').value || '').trim() : '';
    var provVal = byId('selTraceProvider') ? String(byId('selTraceProvider').value || '').trim() : '';
    var clientVal = byId('selTraceClient') ? String(byId('selTraceClient').value || '').trim() : '';
    var sessionVal = byId('inTraceSession') ? String(byId('inTraceSession').value || '').trim() : '';
    var excludeArr = draftTraceExclude.slice();

    var payload = { model: modelVal || null };
    if (provVal) payload.provider = provVal;
    if (clientVal) payload.client = clientVal;
    if (sessionVal) payload.sessionId = sessionVal;
    if (excludeArr.length > 0) payload.exclude = excludeArr;

    var gen = pollGeneration;
    if (btn) btn.disabled = true;

    apiCall('/agent-lb/api/routing/trace', 'POST', payload)
      .then(function (res) {
        if (gen !== pollGeneration || !dashboardAuthed) return;
        lastTraceResult = res;
        renderTraceResult(res);
      })
      .catch(function (err) {
        if (gen !== pollGeneration) return;
        lastTraceResult = { ok: false, error: err && err.message ? err.message : String(err) };
        renderTraceResult(lastTraceResult);
      })
      .finally(function () {
        if (btn) btn.disabled = false;
      });
  }

  function loadRoutingEditor() {
    if (!dashboardAuthed) return Promise.resolve(null);
    var gen = pollGeneration;
    return Promise.all([
      apiCall('/agent-lb/api/routing', 'GET'),
      apiCall('/agent-lb/api/routing/rules', 'GET'),
      apiCall('/agent-lb/api/keys', 'GET'),
    ]).then(function (results) {
      if (gen !== pollGeneration || !dashboardAuthed) return null;
      var routingRes = results[0] || {};
      var rulesRes = results[1] || {};
      var keysRes = results[2] || {};

      var rawRoutes = Array.isArray(rulesRes.routes)
        ? rulesRes.routes
        : (Array.isArray(routingRes.routes) ? routingRes.routes : []);
      draftRoutes = rawRoutes.map(cloneRouteEntry);

      draftFallbackPolicy = cloneFallbackPolicy(rulesRes.fallbackPolicy || routingRes.fallbackPolicy || null);
      draftBlockedModels = Array.isArray(rulesRes.blockedModels)
        ? rulesRes.blockedModels.slice()
        : (Array.isArray(routingRes.blockedModels) ? routingRes.blockedModels.slice() : []);
      draftAccountModelMaps = flattenAccountModelMaps(rulesRes.accountModelMaps || {});

      var admVal = typeof routingRes.autoDrainMargin === 'number' && Number.isFinite(routingRes.autoDrainMargin)
        ? routingRes.autoDrainMargin
        : null;
      initialAutoDrainMargin = admVal;
      draftAutoDrainMargin = admVal !== null ? String(admVal) : '';

      var lwVal = routingRes.latencyRouting && typeof routingRes.latencyRouting.latencyWeight === 'number' && Number.isFinite(routingRes.latencyRouting.latencyWeight)
        ? routingRes.latencyRouting.latencyWeight
        : null;
      initialLatencyWeight = lwVal;
      draftLatencyWeight = lwVal !== null ? String(lwVal) : '';

      var rawKeys = Array.isArray(keysRes.keys)
        ? keysRes.keys
        : (Array.isArray(keysRes.clientKeys) ? keysRes.clientKeys : []);
      loadedClientKeys = rawKeys
        .filter(function (k) { return k && typeof k.name === 'string' && k.name.trim(); })
        .map(function (k) {
          return {
            name: k.name,
            maxRpm: k.maxRpm != null ? k.maxRpm : null,
            maxConcurrentStreams: k.maxConcurrentStreams != null ? k.maxConcurrentStreams : null,
            maxDailyTokens: k.maxDailyTokens != null ? k.maxDailyTokens : null,
            maxMonthlyTokens: k.maxMonthlyTokens != null ? k.maxMonthlyTokens : null,
            allowedModels: Array.isArray(k.allowedModels) ? k.allowedModels.slice() : null,
            allowedProviders: Array.isArray(k.allowedProviders) ? k.allowedProviders.slice() : null,
            routingPolicy: k.routingPolicy && typeof k.routingPolicy === 'object' ? k.routingPolicy : null,
          };
        });

      var admInput = byId('routingAutoDrainMargin');
      if (admInput) admInput.value = draftAutoDrainMargin;
      var lwInput = byId('routingLatencyWeight');
      if (lwInput) lwInput.value = draftLatencyWeight;
      var fbSel = byId('selFallbackMode');
      if (fbSel) fbSel.value = draftFallbackPolicy.mode;
      var blkInput = byId('inRoutingBlockedModels');
      if (blkInput) blkInput.value = formatCsvList(draftBlockedModels);

      renderRoutingRulesList();
      renderFallbackRulesList();
      renderModelMapsList();
      populateClientKeySelects();
      validateAllRoutingDrafts();

      var traceBox = byId('routeTraceResult');
      if (traceBox && traceBox.childNodes.length === 0) {
        traceBox.appendChild(el('div', 'v23-empty-state', t('routingTraceEmpty')));
      }
      return true;
    }).catch(function (err) {
      if (gen !== pollGeneration) return null;
      note('error', t('routingSaveErr', { error: err && err.message ? err.message : String(err) }));
      return null;
    });
  }

  function resetRoutingEditorState() {
    routingTabActive = false;
    draftRoutes = [];
    draftFallbackPolicy = { mode: 'legacy', rules: [] };
    draftBlockedModels = [];
    draftAccountModelMaps = [];
    loadedModelMapAccounts = Object.create(null);
    draftAutoDrainMargin = null;
    initialAutoDrainMargin = null;
    draftLatencyWeight = null;
    initialLatencyWeight = null;
    loadedClientKeys = [];
    lastTraceResult = null;
    lastKeyPolicyErrors = [];
    draftKeyAccountPool = [];
    draftKeyPreferredAccounts = [];
    draftTraceExclude = [];
    routePickers = [];
    modelMapSelectRefs = [];

    [
      'routingAutoDrainMargin',
      'routingLatencyWeight',
      'inRoutingBlockedModels',
      'inKeyMaxRpm',
      'inKeyMaxStreams',
      'inKeyMaxDailyTokens',
      'inKeyMaxMonthlyTokens',
      'inKeyAllowedModels',
      'inKeyAllowedProviders',
      'inKeyLatencyWeight',
      'inTraceModel',
      'inTraceSession',
    ].forEach(function (id) {
      var node = byId(id);
      if (node) node.value = '';
    });

    if (keyAccountPoolPicker) keyAccountPoolPicker.refresh();
    if (keyPreferredAccountsPicker) keyPreferredAccountsPicker.refresh();
    if (traceExcludePicker) traceExcludePicker.refresh();

    ['selKeyPolicyTarget', 'selTraceClient'].forEach(function (id) {
      var sel = byId(id);
      if (sel) sel.textContent = '';
    });

    [
      'routingRulesList',
      'routingFallbackRulesList',
      'routingModelMapsList',
      'routingValidationErrors',
      'routingConflictWarnings',
      'keyPolicyErrors',
      'routeTraceResult',
    ].forEach(function (id) {
      var box = byId(id);
      if (box) box.textContent = '';
    });

    ['routingValidationErrors', 'routingConflictWarnings', 'keyPolicyErrors'].forEach(function (id) {
      var box = byId(id);
      if (box) box.classList.add('is-hidden');
    });
  }

  function bindRoutingEditorEvents() {
    var btnAddRule = byId('btnRoutingAddRule');
    if (btnAddRule) {
      btnAddRule.addEventListener('click', function () {
        draftRoutes.push({
          name: 'route-' + (draftRoutes.length + 1),
          match: [],
          accounts: [],
          preferredAccounts: [],
          latencyWeight: '',
          fallbackPools: [],
          fallbackPolicy: null,
          bucket: '',
          color: '',
        });
        renderRoutingRulesList();
        validateAllRoutingDrafts();
      });
    }

    var btnAddFallback = byId('btnRoutingAddFallback');
    if (btnAddFallback) {
      btnAddFallback.addEventListener('click', function () {
        draftFallbackPolicy.rules.push({ fromModel: '', toProvider: 'codex', toModel: '' });
        renderFallbackRulesList();
        validateAllRoutingDrafts();
      });
    }

    var selFbMode = byId('selFallbackMode');
    if (selFbMode) {
      selFbMode.addEventListener('change', function () {
        draftFallbackPolicy.mode = selFbMode.value === 'explicit' ? 'explicit' : 'legacy';
        validateAllRoutingDrafts();
      });
    }

    var inBlocked = byId('inRoutingBlockedModels');
    if (inBlocked) {
      inBlocked.addEventListener('input', function () {
        draftBlockedModels = parseCsvList(inBlocked.value);
        validateAllRoutingDrafts();
      });
    }

    var inAdm = byId('routingAutoDrainMargin');
    if (inAdm) {
      inAdm.addEventListener('input', function () {
        draftAutoDrainMargin = inAdm.value;
        validateAllRoutingDrafts();
      });
    }

    var inLw = byId('routingLatencyWeight');
    if (inLw) {
      inLw.addEventListener('input', function () {
        draftLatencyWeight = inLw.value;
        validateAllRoutingDrafts();
      });
    }

    var btnAddMap = byId('btnRoutingAddModelMap');
    if (btnAddMap) {
      btnAddMap.addEventListener('click', function () {
        draftAccountModelMaps.push({ account: '', fromModel: '', toModel: '' });
        renderModelMapsList();
        validateAllRoutingDrafts();
      });
    }

    var btnSaveRules = byId('btnRoutingSaveRules');
    if (btnSaveRules) {
      btnSaveRules.addEventListener('click', function () {
        saveRoutingConfiguration(btnSaveRules);
      });
    }

    var btnReload = byId('btnRoutingReload');
    if (btnReload) {
      btnReload.addEventListener('click', function () {
        loadRoutingEditor();
      });
    }

    var selKeyTarget = byId('selKeyPolicyTarget');
    if (selKeyTarget) {
      selKeyTarget.addEventListener('change', function () {
        populateKeyPolicyFields(selKeyTarget.value);
      });
    }

    var btnSaveKey = byId('btnSaveKeyPolicy');
    if (btnSaveKey) {
      btnSaveKey.addEventListener('click', function () {
        saveSelectedKeyPolicy(btnSaveKey);
      });
    }

    var btnTrace = byId('btnRunRouteTrace');
    if (btnTrace) {
      btnTrace.addEventListener('click', function () {
        runRouteTrace(btnTrace);
      });
    }

    var poolWrap = byId('keyAccountPoolPicker');
    var poolSel = byId('selKeyAccountPool');
    if (poolWrap && poolSel) {
      keyAccountPoolPicker = createAccountMultiPicker({
        containerEl: poolWrap,
        chipsEl: byId('keyAccountPoolChips'),
        selectEl: poolSel,
        getSelected: function () { return draftKeyAccountPool; },
        setSelected: function (next) { draftKeyAccountPool = next; },
      });
    }

    var prefWrap = byId('keyPreferredAccountsPicker');
    var prefSel = byId('selKeyPreferredAccounts');
    if (prefWrap && prefSel) {
      keyPreferredAccountsPicker = createAccountMultiPicker({
        containerEl: prefWrap,
        chipsEl: byId('keyPreferredAccountsChips'),
        selectEl: prefSel,
        getSelected: function () { return draftKeyPreferredAccounts; },
        setSelected: function (next) { draftKeyPreferredAccounts = next; },
      });
    }

    var excWrap = byId('traceExcludePicker');
    var excSel = byId('selTraceExclude');
    if (excWrap && excSel) {
      traceExcludePicker = createAccountMultiPicker({
        containerEl: excWrap,
        chipsEl: byId('traceExcludeChips'),
        selectEl: excSel,
        getSelected: function () { return draftTraceExclude; },
        setSelected: function (next) { draftTraceExclude = next; },
      });
    }
  }

  function refreshAccountPickers() {
    for (var i = 0; i < routePickers.length; i++) {
      routePickers[i].refresh();
    }
    for (var j = 0; j < modelMapSelectRefs.length; j++) {
      var ref = modelMapSelectRefs[j];
      populateAccountSelect(ref.selectEl, {
        currentValue: ref.row.account || '',
        matchById: true,
      });
    }
    if (keyAccountPoolPicker) keyAccountPoolPicker.refresh();
    if (keyPreferredAccountsPicker) keyPreferredAccountsPicker.refresh();
    if (traceExcludePicker) traceExcludePicker.refresh();
  }

  bindRoutingEditorEvents();

  if (typeof registerDashboardHook === 'function') {
    registerDashboardHook('logout', function () {
      resetRoutingEditorState();
    });
    registerDashboardHook('tabChange', function (info) {
      var nextTab = typeof info === 'string'
        ? info
        : (info && (info.nextTab || info.tab || info.tabId)) || '';
      routingTabActive = nextTab === 'tabRouting';
      if (routingTabActive && dashboardAuthed) {
        loadRoutingEditor();
      }
    });
    registerDashboardHook('authed', function () {
      if (routingTabActive) {
        loadRoutingEditor();
      }
    });
    registerDashboardHook('accountsUpdated', function () {
      refreshAccountPickers();
    });
    registerDashboardHook('langChange', function () {
      renderRoutingRulesList();
      renderFallbackRulesList();
      renderModelMapsList();
      refreshAccountPickers();
      validateAllRoutingDrafts();
      if (lastKeyPolicyErrors.length > 0) {
        renderAlertList(byId('keyPolicyErrors'), 'routingValidationErrors', lastKeyPolicyErrors.map(localizeRoutingMessage));
      }
      if (lastTraceResult) {
        renderTraceResult(lastTraceResult);
      } else {
        var traceBox = byId('routeTraceResult');
        if (traceBox && traceBox.querySelector && traceBox.querySelector('.v23-empty-state')) {
          renderTraceResult(null);
        }
      }
    });
  }

    return {
      loadRoutingEditor: loadRoutingEditor,
      resetRoutingEditorState: resetRoutingEditorState,
    };
  })();

  function loadRoutingEditor() {
    return routingEditorModule.loadRoutingEditor();
  }

  function resetRoutingEditorState() {
    return routingEditorModule.resetRoutingEditorState();
  }
