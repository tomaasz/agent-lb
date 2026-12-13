/* global agyData:readonly, apiCall:readonly, buildSvgAreaPath:readonly, buildSvgBarRects:readonly, buildSvgPolylinePoints:readonly, computeAnalyticsBreakdownRows:readonly, computeChartScale:readonly, dashboardAuthed:readonly, el:readonly, fmtNum:readonly, formatChartAxisTime:readonly, lastStatus:readonly, note:readonly, pollGeneration:readonly, registerDashboardHook:readonly, t:readonly */
/* exported startAnalyticsView, stopAnalyticsPolling */
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var ANALYTICS_POLL_MS = 30000;
  var ANALYTICS_GEOM = {
    width: 640,
    height: 210,
    padLeft: 52,
    padRight: 14,
    padTop: 14,
    padBottom: 28,
  };

  var analyticsRange = '24h';
  var analyticsFilter = { account: '', client: '', provider: '' };
  var analyticsCacheDim = 'clients';
  var analyticsTimer = null;
  var analyticsAbort = null;
  var analyticsActiveTab = false;
  var lastAnalyticsPayload = null;

  function svgEl(tag, attrs, text) {
    var node = document.createElementNS(SVG_NS, tag);
    if (attrs && typeof attrs === 'object') {
      var keys = Object.keys(attrs);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var val = attrs[key];
        if (val !== null && val !== undefined) {
          node.setAttribute(key, String(val));
        }
      }
    }
    if (text !== null && text !== undefined) {
      node.textContent = String(text);
    }
    return node;
  }

  function isAnalyticsTabVisible() {
    if (analyticsActiveTab) return true;
    var pane = document.getElementById('tabAnalytics');
    if (pane && !pane.classList.contains('is-hidden')) {
      analyticsActiveTab = true;
      return true;
    }
    return false;
  }

  function bucketTotalTokens(pt) {
    if (!pt || typeof pt !== 'object') return 0;
    return (Number(pt.inputTokens) || 0)
      + (Number(pt.outputTokens) || 0)
      + (Number(pt.cacheReadTokens) || 0)
      + (Number(pt.cacheCreationTokens) || 0);
  }

  function formatMsLabel(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return '0ms';
    if (n >= 1000) return (Math.round((n / 1000) * 10) / 10) + 's';
    return Math.round(n) + 'ms';
  }

  function formatPctLabel(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return '0%';
    return Math.round(n) + '%';
  }

  function syncRangeButtons() {
    var b24 = document.getElementById('btnAnalytics24h');
    var b7d = document.getElementById('btnAnalytics7d');
    if (b24) {
      if (analyticsRange === '24h') {
        b24.classList.add('active');
        b24.classList.add('btn-accent');
      } else {
        b24.classList.remove('active');
        b24.classList.remove('btn-accent');
      }
    }
    if (b7d) {
      if (analyticsRange === '7d') {
        b7d.classList.add('active');
        b7d.classList.add('btn-accent');
      } else {
        b7d.classList.remove('active');
        b7d.classList.remove('btn-accent');
      }
    }
  }

  function syncFilterSelectValues() {
    var selAcct = document.getElementById('selAnalyticsAccount');
    var selClient = document.getElementById('selAnalyticsClient');
    var selProv = document.getElementById('selAnalyticsProvider');
    if (selAcct && selAcct.value !== analyticsFilter.account) selAcct.value = analyticsFilter.account;
    if (selClient && selClient.value !== analyticsFilter.client) selClient.value = analyticsFilter.client;
    if (selProv && selProv.value !== analyticsFilter.provider) selProv.value = analyticsFilter.provider;
  }

  function fillSelectOptions(selectId, labelPrefix, keys, currentVal) {
    var sel = document.getElementById(selectId);
    if (!sel) return;
    sel.textContent = '';

    var optAll = el('option', null, labelPrefix + ': ' + t('analyticsFilterAll'));
    optAll.value = '';
    sel.appendChild(optAll);

    var unique = [];
    var seen = Object.create(null);
    for (var i = 0; i < keys.length; i++) {
      var k = String(keys[i] || '').trim();
      if (!k || seen[k]) continue;
      seen[k] = true;
      unique.push(k);
    }
    if (currentVal && !seen[currentVal]) {
      unique.push(currentVal);
    }
    unique.sort();

    for (var j = 0; j < unique.length; j++) {
      var opt = el('option', null, unique[j]);
      opt.value = unique[j];
      sel.appendChild(opt);
    }
    sel.value = currentVal || '';
  }

  function populateFilterSelects(payload) {
    var acctKeys = payload && payload.byAccount && typeof payload.byAccount === 'object'
      ? Object.keys(payload.byAccount)
      : [];
    if (lastStatus && Array.isArray(lastStatus.accounts)) {
      for (var i = 0; i < lastStatus.accounts.length; i++) {
        var a = lastStatus.accounts[i];
        if (a && a.name) acctKeys.push(String(a.name));
      }
    }
    if (typeof agyData !== 'undefined' && agyData && agyData.visible !== false && agyData.enabled !== false && Array.isArray(agyData.accounts)) {
      for (var j = 0; j < agyData.accounts.length; j++) {
        var ga = agyData.accounts[j];
        var gaLabel = ga && (ga.email || ga.id);
        if (gaLabel) acctKeys.push(String(gaLabel));
      }
    }
    var clientKeys = payload && payload.byClient && typeof payload.byClient === 'object'
      ? Object.keys(payload.byClient)
      : [];
    var provKeys = payload && payload.byProvider && typeof payload.byProvider === 'object'
      ? Object.keys(payload.byProvider)
      : [];

    fillSelectOptions('selAnalyticsAccount', t('analyticsFilterAccount'), acctKeys, analyticsFilter.account);
    fillSelectOptions('selAnalyticsClient', t('analyticsFilterClient'), clientKeys, analyticsFilter.client);
    fillSelectOptions('selAnalyticsProvider', t('analyticsFilterProvider'), provKeys, analyticsFilter.provider);
  }

  function buildChartLegend(items) {
    var legend = el('div', 'chart-legend');
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      var entry = el('span');
      var swatch = svgEl('svg', {
        width: '14',
        height: '10',
        viewBox: '0 0 14 10',
        class: 'chart-legend-swatch',
        'aria-hidden': 'true',
      });
      if (item.kind === 'bar') {
        swatch.appendChild(svgEl('rect', { x: '1', y: '1', width: '12', height: '8', rx: '1', class: item.cls }));
      } else {
        swatch.appendChild(svgEl('line', { x1: '0', y1: '5', x2: '14', y2: '5', class: item.cls }));
      }
      entry.appendChild(swatch);
      entry.appendChild(el('span', null, item.label));
      legend.appendChild(entry);
    }
    return legend;
  }

  function createBaseChartSvg(titleText, scale, series, range, formatYLabel) {
    var g = ANALYTICS_GEOM;
    var plotW = g.width - g.padLeft - g.padRight;
    var plotH = g.height - g.padTop - g.padBottom;
    var svg = svgEl('svg', {
      class: 'svg-chart',
      viewBox: '0 0 ' + g.width + ' ' + g.height,
      role: 'img',
      'aria-label': titleText,
    });
    svg.appendChild(svgEl('title', null, titleText));

    var ticks = Array.isArray(scale.ticks) ? scale.ticks : [];
    var span = scale.span > 0 ? scale.span : 1;
    for (var i = 0; i < ticks.length; i++) {
      var tickVal = ticks[i];
      var norm = Math.max(0, Math.min(1, (tickVal - scale.min) / span));
      var y = Math.round((g.padTop + (1 - norm) * plotH) * 10) / 10;
      svg.appendChild(svgEl('line', {
        class: 'chart-grid-line',
        x1: g.padLeft,
        y1: y,
        x2: g.width - g.padRight,
        y2: y,
      }));
      svg.appendChild(svgEl('text', {
        class: 'chart-axis-text',
        x: g.padLeft - 6,
        y: Math.round((y + 3) * 10) / 10,
        'text-anchor': 'end',
      }, formatYLabel(tickVal)));
    }

    var n = Array.isArray(series) ? series.length : 0;
    if (n > 0) {
      var xTickCount = Math.min(5, n);
      for (var k = 0; k < xTickCount; k++) {
        var idx = xTickCount === 1 ? 0 : Math.round((k * (n - 1)) / (xTickCount - 1));
        var pt = series[idx];
        var label = pt ? formatChartAxisTime(pt.ts, range) : '';
        if (!label) continue;
        var x = n <= 1 ? g.padLeft + plotW / 2 : g.padLeft + (idx / (n - 1)) * plotW;
        var anchor = k === 0 ? 'start' : (k === xTickCount - 1 ? 'end' : 'middle');
        svg.appendChild(svgEl('text', {
          class: 'chart-axis-text',
          x: Math.round(x * 10) / 10,
          y: g.height - 8,
          'text-anchor': anchor,
        }, label));
      }
    }

    return svg;
  }

  function appendSampledTooltips(svg, series, valueFn, scale, range, circleClass, formatTooltip) {
    var g = ANALYTICS_GEOM;
    var plotW = g.width - g.padLeft - g.padRight;
    var plotH = g.height - g.padTop - g.padBottom;
    var span = scale.span > 0 ? scale.span : 1;
    var n = series.length;
    var validIndices = [];

    for (var i = 0; i < n; i++) {
      var raw = valueFn(series[i], i);
      if (raw !== null && raw !== undefined && typeof raw !== 'boolean' && raw !== '') {
        var num = Number(raw);
        if (Number.isFinite(num)) validIndices.push(i);
      }
    }
    if (validIndices.length === 0) return;

    var maxDots = 12;
    var chosen = [];
    if (validIndices.length <= maxDots) {
      chosen = validIndices;
    } else {
      for (var j = 0; j < maxDots; j++) {
        var pick = Math.round((j * (validIndices.length - 1)) / (maxDots - 1));
        chosen.push(validIndices[pick]);
      }
    }

    for (var c = 0; c < chosen.length; c++) {
      var idx = chosen[c];
      var pt = series[idx];
      var v = Number(valueFn(pt, idx));
      var x = n <= 1 ? g.padLeft + plotW / 2 : g.padLeft + (idx / (n - 1)) * plotW;
      var norm = Math.max(0, Math.min(1, (v - scale.min) / span));
      var y = g.padTop + (1 - norm) * plotH;
      var dot = svgEl('circle', {
        class: circleClass,
        cx: Math.round(x * 10) / 10,
        cy: Math.round(y * 10) / 10,
        r: '2.5',
      });
      dot.appendChild(svgEl('title', null, formatTooltip(pt, v, range)));
      svg.appendChild(dot);
    }
  }

  function selectBoundedBars(rects, maxCount) {
    var nonZero = [];
    for (var i = 0; i < rects.length; i++) {
      if (rects[i].value > 0 && rects[i].height > 0) {
        nonZero.push(rects[i]);
      }
    }
    if (nonZero.length <= maxCount) return nonZero;
    var step = nonZero.length / maxCount;
    var out = [];
    for (var j = 0; j < maxCount; j++) {
      var start = Math.floor(j * step);
      var end = Math.min(nonZero.length, Math.floor((j + 1) * step));
      var best = nonZero[start];
      for (var k = start + 1; k < end; k++) {
        if (nonZero[k].value > best.value) best = nonZero[k];
      }
      out.push(best);
    }
    return out;
  }

  function renderEmptyChart(container) {
    container.textContent = '';
    container.appendChild(el('div', 'v23-empty-state', t('analyticsNoData')));
  }

  function renderUsageChart(series, range) {
    var wrap = document.getElementById('analyticsChartUsage');
    if (!wrap) return;

    var tokenVals = [];
    var hasAnyActivity = false;
    for (var i = 0; i < series.length; i++) {
      var tok = bucketTotalTokens(series[i]);
      tokenVals.push(tok);
      if (tok > 0 || (series[i].requests || 0) > 0 || (series[i].errors || 0) > 0 || (series[i].failovers || 0) > 0) {
        hasAnyActivity = true;
      }
    }

    if (!hasAnyActivity) {
      renderEmptyChart(wrap);
      return;
    }

    var scale = computeChartScale(tokenVals, { includeZero: true, tickCount: 5 });
    var geomWithScale = Object.assign({}, ANALYTICS_GEOM, { min: scale.min, max: scale.max });
    var svg = createBaseChartSvg(t('analyticsChartUsageTitle'), scale, series, range, function (v) {
      return fmtNum(Math.round(v));
    });

    var areaPath = buildSvgAreaPath(series, bucketTotalTokens, geomWithScale);
    if (areaPath) {
      svg.appendChild(svgEl('path', { class: 'chart-area-primary', d: areaPath }));
    }

    var segments = buildSvgPolylinePoints(series, bucketTotalTokens, geomWithScale);
    for (var s = 0; s < segments.length; s++) {
      svg.appendChild(svgEl('polyline', { class: 'chart-line-primary', points: segments[s] }));
    }

    var overlayVals = [];
    for (var j = 0; j < series.length; j++) {
      overlayVals.push(Number(series[j].errors) || 0);
      overlayVals.push(Number(series[j].failovers) || 0);
    }
    var overlayScale = computeChartScale(overlayVals, { includeZero: true, tickCount: 4 });
    var overlayGeom = Object.assign({}, ANALYTICS_GEOM, { min: overlayScale.min, max: overlayScale.max });

    var failoverBars = selectBoundedBars(buildSvgBarRects(series, function (pt) {
      return Number(pt.failovers) || 0;
    }, overlayGeom), 16);
    for (var f = 0; f < failoverBars.length; f++) {
      var fb = failoverBars[f];
      var fRect = svgEl('rect', {
        class: 'chart-bar-failover',
        x: fb.x,
        y: fb.y,
        width: Math.max(2, fb.width),
        height: Math.max(2, fb.height),
      });
      fRect.appendChild(svgEl('title', null, t('analyticsTipFailovers', {
        time: formatChartAxisTime(fb.ts, range),
        n: fb.value,
      })));
      svg.appendChild(fRect);
    }

    var errorBars = selectBoundedBars(buildSvgBarRects(series, function (pt) {
      return Number(pt.errors) || 0;
    }, overlayGeom), 16);
    for (var e = 0; e < errorBars.length; e++) {
      var eb = errorBars[e];
      var eRect = svgEl('rect', {
        class: 'chart-bar-err',
        x: eb.x,
        y: eb.y,
        width: Math.max(2, eb.width),
        height: Math.max(2, eb.height),
      });
      eRect.appendChild(svgEl('title', null, t('analyticsTipErrors', {
        time: formatChartAxisTime(eb.ts, range),
        n: eb.value,
      })));
      svg.appendChild(eRect);
    }

    appendSampledTooltips(svg, series, bucketTotalTokens, scale, range, 'chart-bar-req', function (pt, val, rng) {
      return t('analyticsTipUsage', {
        time: formatChartAxisTime(pt.ts, rng),
        tok: fmtNum(val),
        req: pt.requests || 0,
        err: pt.errors || 0,
        fo: pt.failovers || 0,
      });
    });

    wrap.textContent = '';
    wrap.appendChild(svg);
    wrap.appendChild(buildChartLegend([
      { label: t('analyticsTotalTokens'), kind: 'line', cls: 'chart-line-primary' },
      { label: t('analyticsLegendErrors'), kind: 'bar', cls: 'chart-bar-err' },
      { label: t('analyticsLegendFailovers'), kind: 'bar', cls: 'chart-bar-failover' },
    ]));
  }

  function quotaAvgPct(pt) {
    if (!pt || pt.avgQuotaUtil === null || pt.avgQuotaUtil === undefined) return null;
    var n = Number(pt.avgQuotaUtil);
    return Number.isFinite(n) ? Math.round(n * 1000) / 10 : null;
  }

  function quotaMaxPct(pt) {
    if (!pt || pt.maxQuotaUtil === null || pt.maxQuotaUtil === undefined) return null;
    var n = Number(pt.maxQuotaUtil);
    return Number.isFinite(n) ? Math.round(n * 1000) / 10 : null;
  }

  function renderQuotaChart(series, range) {
    var wrap = document.getElementById('analyticsChartQuota');
    if (!wrap) return;

    var hasQuota = false;
    for (var i = 0; i < series.length; i++) {
      if (quotaAvgPct(series[i]) !== null || quotaMaxPct(series[i]) !== null) {
        hasQuota = true;
        break;
      }
    }
    if (!hasQuota) {
      renderEmptyChart(wrap);
      return;
    }

    var scale = computeChartScale([0, 100], { clampMin: 0, clampMax: 100, tickCount: 5 });
    var geomWithScale = Object.assign({}, ANALYTICS_GEOM, { min: 0, max: 100 });
    var svg = createBaseChartSvg(t('analyticsChartQuotaTitle'), scale, series, range, formatPctLabel);

    var avgArea = buildSvgAreaPath(series, quotaAvgPct, geomWithScale);
    if (avgArea) {
      svg.appendChild(svgEl('path', { class: 'chart-area-primary', d: avgArea }));
    }

    var avgSegs = buildSvgPolylinePoints(series, quotaAvgPct, geomWithScale);
    for (var a = 0; a < avgSegs.length; a++) {
      svg.appendChild(svgEl('polyline', { class: 'chart-line-quota-avg', points: avgSegs[a] }));
    }

    var maxSegs = buildSvgPolylinePoints(series, quotaMaxPct, geomWithScale);
    for (var m = 0; m < maxSegs.length; m++) {
      svg.appendChild(svgEl('polyline', { class: 'chart-line-quota-max', points: maxSegs[m] }));
    }

    appendSampledTooltips(svg, series, quotaAvgPct, scale, range, 'chart-bar-req', function (pt, val, rng) {
      var mx = quotaMaxPct(pt);
      return t('analyticsTipQuotaAvg', {
        time: formatChartAxisTime(pt.ts, rng),
        avg: val,
      }) + (mx !== null ? t('analyticsTipQuotaMax', { max: mx }) : '');
    });

    wrap.textContent = '';
    wrap.appendChild(svg);
    wrap.appendChild(buildChartLegend([
      { label: t('analyticsLegendQuotaAvg'), kind: 'line', cls: 'chart-line-quota-avg' },
      { label: t('analyticsLegendQuotaPeak'), kind: 'line', cls: 'chart-line-quota-max' },
    ]));
  }

  function latencyP50(pt) {
    if (!pt || pt.ttftP50Ms === null || pt.ttftP50Ms === undefined) return null;
    var n = Number(pt.ttftP50Ms);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function latencyP95(pt) {
    if (!pt || pt.ttftP95Ms === null || pt.ttftP95Ms === undefined) return null;
    var n = Number(pt.ttftP95Ms);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function renderLatencyChart(series, range) {
    var wrap = document.getElementById('analyticsChartLatency');
    if (!wrap) return;

    var combined = [];
    var hasPositive = false;
    for (var i = 0; i < series.length; i++) {
      var p50 = latencyP50(series[i]);
      var p95 = latencyP95(series[i]);
      if (p50 !== null) {
        combined.push(p50);
        if (p50 > 0) hasPositive = true;
      }
      if (p95 !== null) {
        combined.push(p95);
        if (p95 > 0) hasPositive = true;
      }
    }

    if (combined.length === 0 || !hasPositive) {
      renderEmptyChart(wrap);
      return;
    }

    var scale = computeChartScale(combined, { includeZero: true, tickCount: 5 });
    var geomWithScale = Object.assign({}, ANALYTICS_GEOM, { min: scale.min, max: scale.max });
    var svg = createBaseChartSvg(t('analyticsChartLatencyTitle'), scale, series, range, formatMsLabel);

    var p95Segs = buildSvgPolylinePoints(series, latencyP95, geomWithScale);
    for (var j = 0; j < p95Segs.length; j++) {
      svg.appendChild(svgEl('polyline', { class: 'chart-line-p95', points: p95Segs[j] }));
    }

    var p50Segs = buildSvgPolylinePoints(series, latencyP50, geomWithScale);
    for (var k = 0; k < p50Segs.length; k++) {
      svg.appendChild(svgEl('polyline', { class: 'chart-line-p50', points: p50Segs[k] }));
    }

    appendSampledTooltips(svg, series, latencyP95, scale, range, 'chart-bar-err', function (pt, val, rng) {
      var p50v = latencyP50(pt);
      return t('analyticsTipLatency', {
        time: formatChartAxisTime(pt.ts, rng),
        p50: p50v !== null ? (p50v + 'ms') : '—',
        p95: val + 'ms',
      });
    });

    wrap.textContent = '';
    wrap.appendChild(svg);
    wrap.appendChild(buildChartLegend([
      { label: t('analyticsLegendP50'), kind: 'line', cls: 'chart-line-p50' },
      { label: t('analyticsLegendP95'), kind: 'line', cls: 'chart-line-p95' },
    ]));
  }

  function renderAnalyticsKpis(payload) {
    var totals = payload && payload.totals && typeof payload.totals === 'object' ? payload.totals : {};
    var reqs = Number(totals.requests) || 0;
    var errs = Number(totals.errors) || 0;
    var totalTokens = bucketTotalTokens(totals);
    var errRate = reqs > 0 ? (Math.round((errs / reqs) * 1000) / 10) + '%' : '0%';
    var p50 = totals.ttftP50Ms != null ? Math.round(Number(totals.ttftP50Ms)) + 'ms' : '—';
    var p95 = totals.ttftP95Ms != null ? Math.round(Number(totals.ttftP95Ms)) + 'ms' : '—';

    var kpiReq = document.getElementById('analyticsKpiRequests');
    var kpiTok = document.getElementById('analyticsKpiTokens');
    var kpiErr = document.getElementById('analyticsKpiErrorRate');
    var kpiTtft = document.getElementById('analyticsKpiTtft');

    if (kpiReq) kpiReq.textContent = fmtNum(reqs);
    if (kpiTok) kpiTok.textContent = fmtNum(totalTokens);
    if (kpiErr) kpiErr.textContent = errRate;
    if (kpiTtft) kpiTtft.textContent = (totals.ttftP50Ms != null || totals.ttftP95Ms != null) ? (p50 + ' / ' + p95) : '—';

    var pc = payload && payload.promptCache && typeof payload.promptCache === 'object' ? payload.promptCache : null;
    var hitPct = pc && Number.isFinite(Number(pc.cacheHitPct)) ? (Math.round(Number(pc.cacheHitPct) * 10) / 10) + '%' : '0%';
    var savingsUsd = pc && Number.isFinite(Number(pc.estimatedSavingsUsd)) ? '$' + Number(pc.estimatedSavingsUsd).toFixed(2) : '$0.00';
    var breaksCount = pc && Number.isFinite(Number(pc.cacheBreaks)) ? fmtNum(Number(pc.cacheBreaks)) : '0';

    var kpiHit = document.getElementById('analyticsKpiCacheHit');
    var kpiSav = document.getElementById('analyticsKpiCacheSavings');
    var kpiBrk = document.getElementById('analyticsKpiCacheBreaks');
    if (kpiHit) kpiHit.textContent = hitPct;
    if (kpiSav) kpiSav.textContent = savingsUsd;
    if (kpiBrk) kpiBrk.textContent = breaksCount;
  }

  function syncCacheDimButtons() {
    var btns = [
      { id: 'btnCacheDimClients', dim: 'clients' },
      { id: 'btnCacheDimProjects', dim: 'projects' },
      { id: 'btnCacheDimAccounts', dim: 'accounts' },
    ];
    for (var i = 0; i < btns.length; i++) {
      var b = document.getElementById(btns[i].id);
      if (!b) continue;
      if (analyticsCacheDim === btns[i].dim) {
        b.classList.add('active');
        b.classList.add('btn-accent');
      } else {
        b.classList.remove('active');
        b.classList.remove('btn-accent');
      }
    }
  }

  function renderPromptCacheTable(payload) {
    var container = document.getElementById('analyticsCacheTable');
    if (!container) return;
    container.textContent = '';

    var pc = payload && payload.promptCache && typeof payload.promptCache === 'object' ? payload.promptCache : null;
    var rows = [];
    if (pc) {
      if (analyticsCacheDim === 'projects' && Array.isArray(pc.byProject)) rows = pc.byProject;
      else if (analyticsCacheDim === 'accounts' && Array.isArray(pc.byAccount)) rows = pc.byAccount;
      else if (Array.isArray(pc.byClient)) rows = pc.byClient;
    }

    if (!rows.length) {
      container.appendChild(el('div', 'v23-empty-state', t('analyticsNoData')));
      return;
    }

    var table = el('table', 'v23-table');
    var thead = el('thead');
    var headRow = el('tr');
    headRow.appendChild(el('th', null, t('analyticsCacheColName')));
    headRow.appendChild(el('th', 'num', t('analyticsCacheColHitRatio')));
    headRow.appendChild(el('th', 'num', t('analyticsCacheColReadTokens')));
    headRow.appendChild(el('th', 'num', t('analyticsCacheColSavings')));
    headRow.appendChild(el('th', 'num', t('analyticsCacheColBreaks')));
    thead.appendChild(headRow);
    table.appendChild(thead);

    var tbody = el('tbody');
    var maxRows = Math.min(rows.length, 25);
    for (var i = 0; i < maxRows; i++) {
      var r = rows[i];
      if (!r) continue;
      var tr = el('tr');
      tr.appendChild(el('td', 'mono', String(r.name || '—')));
      var pct = Number.isFinite(Number(r.cacheHitPct)) ? (Math.round(Number(r.cacheHitPct) * 10) / 10) + '%' : '0%';
      tr.appendChild(el('td', 'num mono', pct));
      tr.appendChild(el('td', 'num mono', fmtNum(Number(r.cacheReadTokens) || 0)));
      var sav = Number.isFinite(Number(r.estimatedSavingsUsd)) ? '$' + Number(r.estimatedSavingsUsd).toFixed(2) : '$0.00';
      tr.appendChild(el('td', 'num mono', sav));
      tr.appendChild(el('td', 'num mono', fmtNum(Number(r.cacheBreaks) || 0)));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    container.appendChild(table);
  }

  function renderBreakdownTable(containerId, rows, dimension) {
    var container = document.getElementById(containerId);
    if (!container) return;
    container.textContent = '';

    if (!Array.isArray(rows) || rows.length === 0) {
      container.appendChild(el('div', 'v23-empty-state', t('analyticsNoData')));
      return;
    }

    var table = el('table', 'v23-table');
    var thead = el('thead');
    var headRow = el('tr');
    headRow.appendChild(el('th', null, dimension === 'account' ? t('thAccount') : t('thClient')));
    headRow.appendChild(el('th', 'num', t('thRequests')));
    headRow.appendChild(el('th', 'num', t('thTokens')));
    headRow.appendChild(el('th', 'num', t('thShare')));
    headRow.appendChild(el('th', 'num', t('analyticsColErrFo')));
    if (dimension === 'account') {
      headRow.appendChild(el('th', 'num', t('analyticsColTtft')));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    var tbody = el('tbody');
    var activeVal = dimension === 'account' ? analyticsFilter.account : analyticsFilter.client;

    for (var i = 0; i < rows.length; i++) {
      (function (row) {
        var tr = el('tr');
        if (activeVal && activeVal === row.name) {
          tr.classList.add('is-selected');
        }
        tr.appendChild(el('td', 'mono', row.name));
        tr.appendChild(el('td', 'num mono', fmtNum(row.requests)));
        tr.appendChild(el('td', 'num mono', fmtNum(row.totalTokens)));
        tr.appendChild(el('td', 'num mono', row.sharePct + '%'));
        tr.appendChild(el('td', 'num mono', row.errors + ' / ' + row.failovers));
        if (dimension === 'account') {
          var latTxt = (row.ttftP50Ms != null || row.ttftP95Ms != null)
            ? ((row.ttftP50Ms != null ? Math.round(row.ttftP50Ms) + 'ms' : '—')
              + ' / '
              + (row.ttftP95Ms != null ? Math.round(row.ttftP95Ms) + 'ms' : '—'))
            : '—';
          tr.appendChild(el('td', 'num mono', latTxt));
        }

        tr.addEventListener('click', function () {
          if (dimension === 'account') {
            analyticsFilter = {
              account: analyticsFilter.account === row.name ? '' : row.name,
              client: '',
              provider: '',
            };
          } else {
            analyticsFilter = {
              account: '',
              client: analyticsFilter.client === row.name ? '' : row.name,
              provider: '',
            };
          }
          syncFilterSelectValues();
          fetchAnalytics();
        });
        tbody.appendChild(tr);
      })(rows[i]);
    }

    table.appendChild(tbody);
    container.appendChild(table);
  }

  function renderAnalyticsPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    var series = Array.isArray(payload.series) ? payload.series : [];
    var range = payload.range === '7d' ? '7d' : analyticsRange;

    populateFilterSelects(payload);
    renderAnalyticsKpis(payload);
    renderUsageChart(series, range);
    renderQuotaChart(series, range);
    renderLatencyChart(series, range);

    var acctRows = computeAnalyticsBreakdownRows(payload.byAccount, 'totalTokens');
    var clientRows = computeAnalyticsBreakdownRows(payload.byClient, 'totalTokens');
    renderBreakdownTable('analyticsBreakdownAccounts', acctRows, 'account');
    renderBreakdownTable('analyticsBreakdownClients', clientRows, 'client');
    syncCacheDimButtons();
    renderPromptCacheTable(payload);
  }

  function fetchAnalytics() {
    if (!dashboardAuthed || !isAnalyticsTabVisible() || document.hidden) return;

    if (analyticsAbort) {
      try { analyticsAbort.abort(); } catch (_e) {}
      analyticsAbort = null;
    }

    var gen = pollGeneration;
    var abort = typeof AbortController === 'function' ? new AbortController() : null;
    analyticsAbort = abort;

    var params = ['range=' + encodeURIComponent(analyticsRange)];
    if (analyticsFilter.account) {
      params.push('account=' + encodeURIComponent(analyticsFilter.account));
    } else if (analyticsFilter.client) {
      params.push('client=' + encodeURIComponent(analyticsFilter.client));
    } else if (analyticsFilter.provider) {
      params.push('provider=' + encodeURIComponent(analyticsFilter.provider));
    }

    var url = '/agent-lb/api/analytics?' + params.join('&');
    apiCall(url, 'GET', null, abort ? abort.signal : undefined)
      .then(function (res) {
        if (analyticsAbort === abort) analyticsAbort = null;
        if (gen !== pollGeneration || !dashboardAuthed || !analyticsActiveTab || document.hidden) return;
        if (!res) return;
        if (!res.ok) {
          if (res.error) note('error', String(res.error));
          return;
        }
        lastAnalyticsPayload = res;
        renderAnalyticsPayload(res);
      })
      .catch(function (err) {
        if (analyticsAbort === abort) analyticsAbort = null;
        if (err && err.name === 'AbortError') return;
        if (gen === pollGeneration && dashboardAuthed && analyticsActiveTab && !document.hidden) {
          note('error', String(err && err.message ? err.message : t('analyticsReqFailed')));
        }
      });
  }

  function stopAnalyticsPolling(clearDom) {
    if (analyticsTimer) {
      clearInterval(analyticsTimer);
      analyticsTimer = null;
    }
    if (analyticsAbort) {
      try { analyticsAbort.abort(); } catch (_e) {}
      analyticsAbort = null;
    }

    if (clearDom === true) {
      lastAnalyticsPayload = null;
      analyticsFilter = { account: '', client: '', provider: '' };

      var idsToClear = [
        'analyticsChartUsage',
        'analyticsChartQuota',
        'analyticsChartLatency',
        'analyticsBreakdownAccounts',
        'analyticsBreakdownClients',
        'analyticsCacheTable',
        'analyticsKpiRequests',
        'analyticsKpiTokens',
        'analyticsKpiErrorRate',
        'analyticsKpiTtft',
        'analyticsKpiCacheHit',
        'analyticsKpiCacheSavings',
        'analyticsKpiCacheBreaks',
        'selAnalyticsAccount',
        'selAnalyticsClient',
        'selAnalyticsProvider',
      ];
      for (var i = 0; i < idsToClear.length; i++) {
        var node = document.getElementById(idsToClear[i]);
        if (node) node.textContent = '';
      }
    }
  }

  function startAnalyticsView() {
    if (!dashboardAuthed || !isAnalyticsTabVisible() || document.hidden) return;
    syncRangeButtons();
    if (lastAnalyticsPayload) {
      renderAnalyticsPayload(lastAnalyticsPayload);
    }
    fetchAnalytics();

    if (analyticsTimer) clearInterval(analyticsTimer);
    analyticsTimer = setInterval(function () {
      if (dashboardAuthed && analyticsActiveTab && !document.hidden) {
        fetchAnalytics();
      }
    }, ANALYTICS_POLL_MS);
  }

  (function bindAnalyticsControls() {
    var btn24h = document.getElementById('btnAnalytics24h');
    if (btn24h) {
      btn24h.addEventListener('click', function () {
        if (analyticsRange === '24h') return;
        analyticsRange = '24h';
        syncRangeButtons();
        fetchAnalytics();
      });
    }

    var btn7d = document.getElementById('btnAnalytics7d');
    if (btn7d) {
      btn7d.addEventListener('click', function () {
        if (analyticsRange === '7d') return;
        analyticsRange = '7d';
        syncRangeButtons();
        fetchAnalytics();
      });
    }

    var selAcct = document.getElementById('selAnalyticsAccount');
    if (selAcct) {
      selAcct.addEventListener('change', function () {
        analyticsFilter = { account: this.value || '', client: '', provider: '' };
        syncFilterSelectValues();
        fetchAnalytics();
      });
    }

    var selClient = document.getElementById('selAnalyticsClient');
    if (selClient) {
      selClient.addEventListener('change', function () {
        analyticsFilter = { account: '', client: this.value || '', provider: '' };
        syncFilterSelectValues();
        fetchAnalytics();
      });
    }

    var selProv = document.getElementById('selAnalyticsProvider');
    if (selProv) {
      selProv.addEventListener('change', function () {
        analyticsFilter = { account: '', client: '', provider: this.value || '' };
        syncFilterSelectValues();
        fetchAnalytics();
      });
    }

    var btnRefresh = document.getElementById('btnAnalyticsRefresh');
    if (btnRefresh) {
      btnRefresh.addEventListener('click', function () {
        fetchAnalytics();
      });
    }

    var cacheDimBtns = [
      { id: 'btnCacheDimClients', dim: 'clients' },
      { id: 'btnCacheDimProjects', dim: 'projects' },
      { id: 'btnCacheDimAccounts', dim: 'accounts' },
    ];
    for (var cdi = 0; cdi < cacheDimBtns.length; cdi++) {
      (function (item) {
        var btn = document.getElementById(item.id);
        if (!btn) return;
        btn.addEventListener('click', function () {
          if (analyticsCacheDim === item.dim) return;
          analyticsCacheDim = item.dim;
          syncCacheDimButtons();
          if (lastAnalyticsPayload) renderPromptCacheTable(lastAnalyticsPayload);
        });
      })(cacheDimBtns[cdi]);
    }

    function exportAnalytics(format, btn) {
      if (!dashboardAuthed) return;
      var fmt = format === 'json' ? 'json' : 'csv';
      if (btn) btn.disabled = true;
      var params = [
        'format=' + encodeURIComponent(fmt),
        'window=' + encodeURIComponent(analyticsRange),
      ];
      if (analyticsFilter.account) {
        params.push('account=' + encodeURIComponent(analyticsFilter.account));
      } else if (analyticsFilter.client) {
        params.push('client=' + encodeURIComponent(analyticsFilter.client));
      } else if (analyticsFilter.provider) {
        params.push('provider=' + encodeURIComponent(analyticsFilter.provider));
      }
      fetch('/agent-lb/api/analytics/export?' + params.join('&'), {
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
          a.download = 'agent-lb-usage-' + analyticsRange + '-' + stamp + '.' + fmt;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(function () { URL.revokeObjectURL(blobUrl); }, 1000);
          note('ok', t('analyticsExportOk', { format: fmt.toUpperCase(), window: analyticsRange }));
        })
        .catch(function (err) {
          note('error', t('analyticsExportErr') + (err && err.message ? err.message : 'error'));
        })
        .finally(function () {
          if (btn) btn.disabled = false;
        });
    }

    var btnExportCsv = document.getElementById('btnAnalyticsExportCsv');
    if (btnExportCsv) {
      btnExportCsv.addEventListener('click', function () {
        exportAnalytics('csv', btnExportCsv);
      });
    }
    var btnExportJson = document.getElementById('btnAnalyticsExportJson');
    if (btnExportJson) {
      btnExportJson.addEventListener('click', function () {
        exportAnalytics('json', btnExportJson);
      });
    }
  })();

  if (typeof registerDashboardHook === 'function') {
    registerDashboardHook('logout', function () {
      analyticsActiveTab = false;
      stopAnalyticsPolling(true);
    });

    registerDashboardHook('tabChange', function (payload) {
      var entering = Boolean(payload && payload.nextTab === 'tabAnalytics');
      analyticsActiveTab = entering;
      if (entering) {
        if (dashboardAuthed && !document.hidden) {
          startAnalyticsView();
        }
      } else {
        stopAnalyticsPolling(false);
      }
    });

    registerDashboardHook('authed', function () {
      if (analyticsActiveTab && !document.hidden) {
        startAnalyticsView();
      }
    });

    registerDashboardHook('visibility', function (payload) {
      if (payload && payload.hidden) {
        stopAnalyticsPolling(false);
      } else if (dashboardAuthed && analyticsActiveTab) {
        startAnalyticsView();
      }
    });

    registerDashboardHook('langChange', function () {
      if (lastAnalyticsPayload) {
        renderAnalyticsPayload(lastAnalyticsPayload);
      }
    });

    registerDashboardHook('accountsUpdated', function () {
      if (analyticsActiveTab && lastAnalyticsPayload) {
        populateFilterSelects(lastAnalyticsPayload);
      }
    });
  }
