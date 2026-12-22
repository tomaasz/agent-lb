// Pure, DOM-free dashboard helpers for Phase 9:
// - SVG chart scales, polyline segments, area paths, bar rectangles, axis labels & breakdowns
// - Live request inspector query builders, client-side filters & event summaries
// - Visual routing, fallback policy, per-key policy validators & conflict detection
// - Transactional bulk action selection guards (preserving AGY read-only boundaries)
//
// IMPORTANT: Every exported function below is serialized into src/dashboard.js via
// `fn.toString()` inside `SHARED_HELPERS`. Therefore every export MUST be a named
// `export function ...` declaration and MUST NOT close over unserialized module-scope
// imports, constants, or private helpers.

export function computeChartScale(values, opts) {
  var o = opts && typeof opts === 'object' ? opts : {};
  var tickCount = typeof o.tickCount === 'number' && Number.isFinite(o.tickCount) && o.tickCount >= 2
    ? Math.floor(o.tickCount)
    : 4;
  var clampMin = typeof o.clampMin === 'number' && Number.isFinite(o.clampMin) ? o.clampMin : null;
  var clampMax = typeof o.clampMax === 'number' && Number.isFinite(o.clampMax) ? o.clampMax : null;
  var includeZero = o.includeZero !== false;

  var arr = Array.isArray(values) ? values : [];
  var min = Infinity;
  var max = -Infinity;
  var count = 0;

  for (var i = 0; i < arr.length; i++) {
    var raw = arr[i];
    if (raw === null || raw === undefined || typeof raw === 'boolean' || raw === '') continue;
    var n = Number(raw);
    if (!Number.isFinite(n)) continue;
    if (n < min) min = n;
    if (n > max) max = n;
    count++;
  }

  if (count === 0) {
    min = clampMin !== null ? clampMin : 0;
    max = clampMax !== null ? clampMax : min + 1;
  } else {
    if (includeZero && min > 0) min = 0;
    if (clampMin !== null && min < clampMin) min = clampMin;
    if (clampMax !== null && max > clampMax) max = clampMax;
  }

  if (max <= min) {
    if (clampMax !== null && clampMax > min) {
      max = clampMax;
    } else if (clampMin !== null && clampMax !== null && clampMax <= clampMin) {
      min = clampMin;
      max = clampMin + 1;
    } else {
      max = min + 1;
    }
  }

  var span = max - min;
  var ticks = [];
  for (var t = 0; t < tickCount; t++) {
    var v = min + (span * t) / (tickCount - 1);
    ticks.push(Math.round(v * 100) / 100);
  }
  return { min: min, max: max, span: span, ticks: ticks };
}

export function buildSvgPolylinePoints(series, valueFn, geom) {
  if (!Array.isArray(series) || series.length === 0 || typeof valueFn !== 'function') {
    return [];
  }
  var g = geom && typeof geom === 'object' ? geom : {};
  var width = typeof g.width === 'number' && Number.isFinite(g.width) && g.width > 0 ? g.width : 600;
  var height = typeof g.height === 'number' && Number.isFinite(g.height) && g.height > 0 ? g.height : 180;
  var padLeft = typeof g.padLeft === 'number' && Number.isFinite(g.padLeft) ? g.padLeft : 44;
  var padRight = typeof g.padRight === 'number' && Number.isFinite(g.padRight) ? g.padRight : 12;
  var padTop = typeof g.padTop === 'number' && Number.isFinite(g.padTop) ? g.padTop : 12;
  var padBottom = typeof g.padBottom === 'number' && Number.isFinite(g.padBottom) ? g.padBottom : 24;
  var plotW = Math.max(1, width - padLeft - padRight);
  var plotH = Math.max(1, height - padTop - padBottom);

  var n = series.length;
  var vals = new Array(n);
  for (var i = 0; i < n; i++) {
    var raw = valueFn(series[i], i);
    vals[i] = (raw === null || raw === undefined || typeof raw === 'boolean' || raw === '') ? NaN : Number(raw);
  }

  var hasExplicitBounds = typeof g.min === 'number' && Number.isFinite(g.min)
    && typeof g.max === 'number' && Number.isFinite(g.max) && g.max > g.min;
  var scale = hasExplicitBounds ? { min: g.min, max: g.max, span: g.max - g.min } : computeChartScale(vals, g);
  var span = scale.span > 0 ? scale.span : 1;

  var segments = [];
  var current = [];
  for (var j = 0; j < n; j++) {
    var v = vals[j];
    if (!Number.isFinite(v)) {
      if (current.length > 0) {
        segments.push(current.join(' '));
        current = [];
      }
      continue;
    }
    var x = n <= 1 ? padLeft + plotW / 2 : padLeft + (j / (n - 1)) * plotW;
    var norm = Math.max(0, Math.min(1, (v - scale.min) / span));
    var y = padTop + (1 - norm) * plotH;
    var rx = Math.round(x * 10) / 10;
    var ry = Math.round(y * 10) / 10;
    current.push(rx + ',' + ry);
  }
  if (current.length > 0) {
    segments.push(current.join(' '));
  }
  return segments;
}

export function buildSvgAreaPath(series, valueFn, geom) {
  var segments = buildSvgPolylinePoints(series, valueFn, geom);
  if (segments.length === 0) return '';
  var g = geom && typeof geom === 'object' ? geom : {};
  var height = typeof g.height === 'number' && Number.isFinite(g.height) && g.height > 0 ? g.height : 180;
  var padTop = typeof g.padTop === 'number' && Number.isFinite(g.padTop) ? g.padTop : 12;
  var padBottom = typeof g.padBottom === 'number' && Number.isFinite(g.padBottom) ? g.padBottom : 24;
  var plotH = Math.max(1, height - padTop - padBottom);
  var baseY = Math.round((padTop + plotH) * 10) / 10;

  var paths = [];
  for (var i = 0; i < segments.length; i++) {
    var pts = segments[i].split(' ');
    var firstX = pts[0].split(',')[0];
    var lastX = pts[pts.length - 1].split(',')[0];
    paths.push('M' + firstX + ',' + baseY + ' L' + pts.join(' L') + ' L' + lastX + ',' + baseY + ' Z');
  }
  return paths.join(' ');
}

export function buildSvgBarRects(series, valueFn, geom) {
  if (!Array.isArray(series) || series.length === 0 || typeof valueFn !== 'function') {
    return [];
  }
  var g = geom && typeof geom === 'object' ? geom : {};
  var width = typeof g.width === 'number' && Number.isFinite(g.width) && g.width > 0 ? g.width : 600;
  var height = typeof g.height === 'number' && Number.isFinite(g.height) && g.height > 0 ? g.height : 180;
  var padLeft = typeof g.padLeft === 'number' && Number.isFinite(g.padLeft) ? g.padLeft : 44;
  var padRight = typeof g.padRight === 'number' && Number.isFinite(g.padRight) ? g.padRight : 12;
  var padTop = typeof g.padTop === 'number' && Number.isFinite(g.padTop) ? g.padTop : 12;
  var padBottom = typeof g.padBottom === 'number' && Number.isFinite(g.padBottom) ? g.padBottom : 24;
  var plotW = Math.max(1, width - padLeft - padRight);
  var plotH = Math.max(1, height - padTop - padBottom);
  var baseY = padTop + plotH;

  var n = series.length;
  var vals = new Array(n);
  for (var i = 0; i < n; i++) {
    var raw = valueFn(series[i], i);
    vals[i] = (raw === null || raw === undefined || typeof raw === 'boolean' || raw === '') ? NaN : Number(raw);
  }

  var hasExplicitBounds = typeof g.min === 'number' && Number.isFinite(g.min)
    && typeof g.max === 'number' && Number.isFinite(g.max) && g.max > g.min;
  var scale = hasExplicitBounds ? { min: g.min, max: g.max, span: g.max - g.min } : computeChartScale(vals, g);
  var span = scale.span > 0 ? scale.span : 1;

  var slotW = plotW / n;
  var gap = typeof g.barGap === 'number' && Number.isFinite(g.barGap)
    ? Math.max(0, Math.min(slotW - 1, g.barGap))
    : (slotW > 4 ? 1 : 0);
  var barW = Math.round(Math.max(1, slotW - gap) * 10) / 10;

  var rects = [];
  for (var j = 0; j < n; j++) {
    var v = vals[j];
    if (!Number.isFinite(v)) continue;
    var norm = Math.max(0, Math.min(1, (v - scale.min) / span));
    var h = Math.round(norm * plotH * 10) / 10;
    var y = Math.round((baseY - h) * 10) / 10;
    var x = Math.round((padLeft + j * slotW + gap / 2) * 10) / 10;
    var item = series[j];
    rects.push({
      x: x,
      y: y,
      width: barW,
      height: h,
      index: j,
      value: v,
      ts: item && typeof item.ts === 'number' && Number.isFinite(item.ts) ? item.ts : null,
    });
  }
  return rects;
}

export function formatChartAxisTime(ts, range) {
  if (ts === null || ts === undefined || typeof ts === 'boolean' || ts === '') return '';
  var num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return '';
  var d = new Date(num);
  if (!Number.isFinite(d.getTime())) return '';
  var hh = d.getHours() < 10 ? '0' + d.getHours() : String(d.getHours());
  if (range === '7d') {
    var mo = d.getMonth() + 1;
    var da = d.getDate();
    return (mo < 10 ? '0' + mo : String(mo)) + '-' + (da < 10 ? '0' + da : String(da)) + ' ' + hh + ':00';
  }
  var mm = d.getMinutes() < 10 ? '0' + d.getMinutes() : String(d.getMinutes());
  return hh + ':' + mm;
}

export function computeAnalyticsBreakdownRows(mapObj, sortKey) {
  if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return [];
  var forbidden = Object.create(null);
  forbidden.__proto__ = true;
  forbidden.constructor = true;
  forbidden.prototype = true;

  var keys = Object.keys(mapObj);
  var rows = [];
  var grandTokens = 0;
  var grandRequests = 0;

  for (var i = 0; i < keys.length; i++) {
    var name = keys[i];
    if (forbidden[name] || !Object.prototype.hasOwnProperty.call(mapObj, name)) continue;
    var entry = mapObj[name];
    if (!entry || typeof entry !== 'object') continue;
    var requests = Number.isFinite(Number(entry.requests)) && Number(entry.requests) > 0 ? Number(entry.requests) : 0;
    var errors = Number.isFinite(Number(entry.errors)) && Number(entry.errors) > 0 ? Number(entry.errors) : 0;
    var failovers = Number.isFinite(Number(entry.failovers)) && Number(entry.failovers) > 0 ? Number(entry.failovers) : 0;
    var inputTokens = Number.isFinite(Number(entry.inputTokens)) && Number(entry.inputTokens) > 0 ? Number(entry.inputTokens) : 0;
    var outputTokens = Number.isFinite(Number(entry.outputTokens)) && Number(entry.outputTokens) > 0 ? Number(entry.outputTokens) : 0;
    var cacheReadTokens = Number.isFinite(Number(entry.cacheReadTokens)) && Number(entry.cacheReadTokens) > 0 ? Number(entry.cacheReadTokens) : 0;
    var cacheCreationTokens = Number.isFinite(Number(entry.cacheCreationTokens)) && Number(entry.cacheCreationTokens) > 0 ? Number(entry.cacheCreationTokens) : 0;
    var totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens;
    var errorRate = requests > 0 ? Math.round((errors / requests) * 10000) / 100 : 0;
    grandTokens += totalTokens;
    grandRequests += requests;
    rows.push({
      name: name,
      requests: requests,
      errors: errors,
      failovers: failovers,
      inputTokens: inputTokens,
      outputTokens: outputTokens,
      cacheReadTokens: cacheReadTokens,
      cacheCreationTokens: cacheCreationTokens,
      totalTokens: totalTokens,
      errorRate: errorRate,
      sharePct: 0,
      ttftP50Ms: typeof entry.ttftP50Ms === 'number' && Number.isFinite(entry.ttftP50Ms) ? entry.ttftP50Ms : null,
      ttftP95Ms: typeof entry.ttftP95Ms === 'number' && Number.isFinite(entry.ttftP95Ms) ? entry.ttftP95Ms : null,
      avgQuotaUtil: typeof entry.avgQuotaUtil === 'number' && Number.isFinite(entry.avgQuotaUtil) ? entry.avgQuotaUtil : null,
    });
  }

  for (var j = 0; j < rows.length; j++) {
    if (grandTokens > 0) {
      rows[j].sharePct = Math.round((rows[j].totalTokens / grandTokens) * 1000) / 10;
    } else if (grandRequests > 0) {
      rows[j].sharePct = Math.round((rows[j].requests / grandRequests) * 1000) / 10;
    }
  }

  var key = typeof sortKey === 'string' && sortKey ? sortKey : 'totalTokens';
  rows.sort(function (a, b) {
    if (key === 'name') {
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    }
    var av = typeof a[key] === 'number' && Number.isFinite(a[key]) ? a[key] : -1;
    var bv = typeof b[key] === 'number' && Number.isFinite(b[key]) ? b[key] : -1;
    if (bv !== av) return bv - av;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return rows;
}

export function buildInspectorQueryString(filters, lastEventId) {
  var f = filters && typeof filters === 'object' ? filters : {};
  var parts = [];
  var stringKeys = ['model', 'account', 'status', 'statusClass', 'failoverReason', 'client', 'provider', 'q'];
  for (var i = 0; i < stringKeys.length; i++) {
    var sk = stringKeys[i];
    if (Object.prototype.hasOwnProperty.call(f, sk) && f[sk] !== null && f[sk] !== undefined) {
      var trimmed = String(f[sk]).trim();
      if (trimmed) {
        parts.push(encodeURIComponent(sk) + '=' + encodeURIComponent(trimmed));
      }
    }
  }

  var nonNegKeys = ['minLatencyMs', 'minTtftMs'];
  for (var j = 0; j < nonNegKeys.length; j++) {
    var nk = nonNegKeys[j];
    if (Object.prototype.hasOwnProperty.call(f, nk) && f[nk] !== null && f[nk] !== undefined && f[nk] !== '') {
      var n = Number(f[nk]);
      if (Number.isFinite(n) && n >= 0) {
        parts.push(encodeURIComponent(nk) + '=' + encodeURIComponent(String(Math.round(n))));
      }
    }
  }

  if (f.failoverOnly === true || f.failoverOnly === 1 || String(f.failoverOnly).trim().toLowerCase() === 'true' || String(f.failoverOnly).trim() === '1') {
    parts.push('failoverOnly=1');
  }

  if (f.limit !== null && f.limit !== undefined && f.limit !== '') {
    var lim = Number(f.limit);
    if (Number.isFinite(lim) && lim >= 1) {
      parts.push('limit=' + encodeURIComponent(String(Math.min(1000, Math.floor(lim)))));
    }
  }

  var effectiveLastId = lastEventId !== undefined && lastEventId !== null && lastEventId !== ''
    ? lastEventId
    : f.lastEventId;
  if (effectiveLastId !== undefined && effectiveLastId !== null && effectiveLastId !== '') {
    var eid = Number(effectiveLastId);
    if (Number.isInteger(eid) && eid > 0) {
      parts.push('lastEventId=' + encodeURIComponent(String(eid)));
    }
  }

  return parts.join('&');
}

export function matchesClientInspectorFilter(record, filters) {
  if (!record || typeof record !== 'object') return false;
  if (!filters || typeof filters !== 'object') return true;

  function hasSub(haystack, needle) {
    return typeof haystack === 'string' && haystack.toLowerCase().indexOf(needle) !== -1;
  }

  if (filters.model) {
    var mNeedle = String(filters.model).trim().toLowerCase();
    if (mNeedle && !hasSub(record.requestedModel, mNeedle) && !hasSub(record.finalModel, mNeedle)) {
      return false;
    }
  }

  if (filters.account) {
    var aNeedle = String(filters.account).trim().toLowerCase();
    if (aNeedle && !hasSub(record.account, aNeedle) && !hasSub(record.accountId, aNeedle)) {
      return false;
    }
  }

  if (filters.status !== null && filters.status !== undefined && String(filters.status).trim() !== '') {
    var st = String(filters.status).trim().toLowerCase();
    if (/^[2-5]xx$/.test(st)) {
      if (Math.floor((Number(record.status) || 0) / 100) !== Number(st.charAt(0))) return false;
    } else if (/^\d{3}$/.test(st)) {
      if (Number(record.status) !== Number(st)) return false;
    }
  }

  if (filters.statusClass) {
    var sc = String(filters.statusClass).trim().toLowerCase();
    if (/^[2-5]xx$/.test(sc) && Math.floor((Number(record.status) || 0) / 100) !== Number(sc.charAt(0))) {
      return false;
    }
  }

  if (filters.minLatencyMs !== null && filters.minLatencyMs !== undefined && filters.minLatencyMs !== '') {
    var minLat = Number(filters.minLatencyMs);
    if (Number.isFinite(minLat) && minLat >= 0 && (typeof record.durationMs !== 'number' || record.durationMs < minLat)) {
      return false;
    }
  }

  if (filters.minTtftMs !== null && filters.minTtftMs !== undefined && filters.minTtftMs !== '') {
    var minTtft = Number(filters.minTtftMs);
    if (Number.isFinite(minTtft) && minTtft >= 0 && (typeof record.ttftMs !== 'number' || record.ttftMs < minTtft)) {
      return false;
    }
  }

  if (filters.failoverReason) {
    var frNeedle = String(filters.failoverReason).trim().toLowerCase();
    if (frNeedle) {
      var topMatch = hasSub(record.failoverReason, frNeedle);
      var attMatch = Array.isArray(record.attempts) && record.attempts.some(function (att) {
        return att && hasSub(att.reason, frNeedle);
      });
      if (!topMatch && !attMatch) return false;
    }
  }

  var fo = filters.failoverOnly;
  if (fo === true || fo === 1 || String(fo).trim().toLowerCase() === 'true' || String(fo).trim() === '1') {
    if (!((Number(record.failoverCount) || 0) > 0 || Boolean(record.failoverReason))) {
      return false;
    }
  }

  if (filters.client) {
    var cNeedle = String(filters.client).trim().toLowerCase();
    if (cNeedle && !hasSub(record.client, cNeedle)) return false;
  }

  if (filters.provider) {
    var pNeedle = String(filters.provider).trim().toLowerCase();
    if (pNeedle && String(record.provider || '').toLowerCase() !== pNeedle) return false;
  }

  if (filters.q) {
    var qNeedle = String(filters.q).trim().toLowerCase();
    if (qNeedle) {
      var qOk = hasSub(record.requestedModel, qNeedle)
        || hasSub(record.finalModel, qNeedle)
        || hasSub(record.account, qNeedle)
        || hasSub(record.client, qNeedle)
        || hasSub(record.failoverReason, qNeedle)
        || hasSub(record.path, qNeedle);
      if (!qOk) return false;
    }
  }

  return true;
}

export function summarizeInspectorEvent(record) {
  var r = record && typeof record === 'object' ? record : {};
  var status = Number(r.status) || 0;
  var failCount = Number.isFinite(Number(r.failoverCount)) && Number(r.failoverCount) > 0
    ? Math.floor(Number(r.failoverCount))
    : 0;
  var badgeKind = (status === 0 || status >= 500)
    ? 'bad'
    : (status >= 400 || failCount > 0 || Boolean(r.failoverReason))
      ? 'warn'
      : 'ok';

  var inp = Number.isFinite(Number(r.inputTokens)) && Number(r.inputTokens) > 0 ? Number(r.inputTokens) : 0;
  var out = Number.isFinite(Number(r.outputTokens)) && Number(r.outputTokens) > 0 ? Number(r.outputTokens) : 0;
  var cr = Number.isFinite(Number(r.cacheReadTokens)) && Number(r.cacheReadTokens) > 0 ? Number(r.cacheReadTokens) : 0;
  var cc = Number.isFinite(Number(r.cacheCreationTokens)) && Number(r.cacheCreationTokens) > 0 ? Number(r.cacheCreationTokens) : 0;
  var totalTokens = inp + out + cr + cc;

  var failoverSummary = '';
  if (failCount > 0 || r.failoverReason) {
    failoverSummary = (failCount > 0 ? failCount + 'x' : '1x')
      + (r.failoverReason ? ' (' + String(r.failoverReason) + ')' : '');
  } else if (Array.isArray(r.attempts) && r.attempts.length > 1) {
    failoverSummary = r.attempts.length + ' attempts';
  }

  var sessionShort = r.sessionIdPrefix ? String(r.sessionIdPrefix).slice(0, 8) : '';
  return {
    badgeKind: badgeKind,
    totalTokens: totalTokens,
    failoverSummary: failoverSummary,
    sessionShort: sessionShort,
  };
}

export function reorderArrayItem(list, fromIndex, toIndex) {
  if (!Array.isArray(list)) return [];
  var next = list.slice();
  if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) return next;
  if (fromIndex < 0 || fromIndex >= next.length || toIndex < 0 || toIndex >= next.length || fromIndex === toIndex) {
    return next;
  }
  var moved = next.splice(fromIndex, 1)[0];
  next.splice(toIndex, 0, moved);
  return next;
}

export function isAgyModelPattern(pattern) {
  var lower = String(pattern === null || pattern === undefined ? '' : pattern).trim().toLowerCase();
  if (!lower) return false;
  if (lower.indexOf('gemini') !== -1) return true;
  if (lower === 'agy' || lower === 'agy*' || lower.indexOf('agy-') === 0 || lower.indexOf('agy/') === 0) return true;
  return false;
}

export function validateFallbackPolicyDraft(policy) {
  var errors = [];
  if (policy === null || policy === undefined) {
    return { ok: true, errors: errors };
  }
  if (typeof policy !== 'object' || Array.isArray(policy)) {
    return { ok: false, errors: ['fallbackPolicy must be an object'] };
  }
  if (policy.mode !== 'explicit' && policy.mode !== 'legacy') {
    errors.push('fallbackPolicy.mode must be "explicit" or "legacy"');
  }
  if (policy.rules !== undefined && policy.rules !== null && !Array.isArray(policy.rules)) {
    errors.push('fallbackPolicy.rules must be an array');
    return { ok: false, errors: errors };
  }

  var rules = Array.isArray(policy.rules) ? policy.rules : [];
  var seen = Object.create(null);
  for (var i = 0; i < rules.length; i++) {
    var rule = rules[i];
    var prefix = 'fallbackPolicy.rules[' + i + ']';
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      errors.push(prefix + ' must be an object');
      continue;
    }
    var fromModel = typeof rule.fromModel === 'string' ? rule.fromModel.trim() : '';
    var toModel = typeof rule.toModel === 'string' ? rule.toModel.trim() : '';
    var toProvider = typeof rule.toProvider === 'string' ? rule.toProvider.trim() : '';
    if (!fromModel) errors.push(prefix + '.fromModel must be a non-empty string');
    if (!toModel) errors.push(prefix + '.toModel must be a non-empty string');
    if (toProvider !== 'anthropic' && toProvider !== 'codex') {
      errors.push(prefix + '.toProvider must be "anthropic" or "codex"');
    }
    if (fromModel && isAgyModelPattern(fromModel)) {
      errors.push(prefix + '.fromModel cannot target AGY/Gemini models');
    }
    if (toModel && isAgyModelPattern(toModel)) {
      errors.push(prefix + '.toModel cannot target AGY/Gemini models');
    }
    if (fromModel && (toProvider === 'anthropic' || toProvider === 'codex')) {
      var dupKey = fromModel + '\u0000' + toProvider;
      if (seen[dupKey]) {
        errors.push(prefix + ' duplicates (' + fromModel + ', ' + toProvider + ')');
      } else {
        seen[dupKey] = true;
      }
    }
  }
  return { ok: errors.length === 0, errors: errors };
}

export function validateRouteDraft(route, existingNames) {
  var errors = [];
  if (!route || typeof route !== 'object' || Array.isArray(route)) {
    return { ok: false, errors: ['route must be an object'] };
  }

  var name = typeof route.name === 'string' ? route.name.trim() : '';
  if (!name || name.length > 128) {
    errors.push('route.name must be a non-empty string (<= 128 chars)');
  } else if (Array.isArray(existingNames)) {
    var existingMap = Object.create(null);
    for (var e = 0; e < existingNames.length; e++) {
      if (typeof existingNames[e] === 'string') existingMap[existingNames[e].trim()] = true;
    }
    if (existingMap[name]) {
      errors.push('duplicate route name "' + name + '"');
    }
  }

  var patterns = [];
  if (typeof route.match === 'string') {
    patterns = [route.match];
  } else if (Array.isArray(route.match)) {
    patterns = route.match;
  }
  if (patterns.length === 0) {
    errors.push('route.match must contain at least one glob pattern');
  } else {
    for (var i = 0; i < patterns.length; i++) {
      var p = patterns[i];
      if (typeof p !== 'string' || !p.trim() || p.length > 200) {
        errors.push('route.match[' + i + '] must be a non-empty string (<= 200 chars)');
      }
    }
  }

  if (route.latencyWeight !== undefined && route.latencyWeight !== null && route.latencyWeight !== '') {
    var lw = Number(route.latencyWeight);
    if (!Number.isFinite(lw) || lw < 0 || lw > 5) {
      errors.push('route.latencyWeight must be a number between 0 and 5');
    }
  }

  var hasFallbackPools = false;
  if (route.fallbackPools !== undefined && route.fallbackPools !== null) {
    if (!Array.isArray(route.fallbackPools)) {
      errors.push('route.fallbackPools must be an array');
    } else {
      hasFallbackPools = route.fallbackPools.length > 0;
      for (var fp = 0; fp < route.fallbackPools.length; fp++) {
        var pool = route.fallbackPools[fp];
        var fpLabel = 'route.fallbackPools[' + fp + ']';
        if (!pool || typeof pool !== 'object' || Array.isArray(pool)) {
          errors.push(fpLabel + ' must be an object');
          continue;
        }
        var hasProv = pool.provider !== undefined && pool.provider !== null && pool.provider !== '';
        var hasAccts = Array.isArray(pool.accounts) && pool.accounts.length > 0;
        if (hasProv) {
          if (pool.provider === 'agy') {
            errors.push(fpLabel + '.provider cannot target "agy" (AGY isolation boundary)');
          } else if (pool.provider !== 'anthropic' && pool.provider !== 'codex') {
            errors.push(fpLabel + '.provider must be "anthropic" or "codex"');
          }
        }
        if (!hasProv && !hasAccts) {
          errors.push(fpLabel + ' must specify provider or non-empty accounts');
        }
      }
    }
  }

  var hasFallbackPolicy = route.fallbackPolicy !== undefined && route.fallbackPolicy !== null;
  if (hasFallbackPolicy) {
    var fpRes = validateFallbackPolicyDraft(route.fallbackPolicy);
    for (var k = 0; k < fpRes.errors.length; k++) {
      errors.push(fpRes.errors[k]);
    }
  }

  var matchesAgy = patterns.some(function (pat) {
    return typeof pat === 'string' && isAgyModelPattern(pat);
  });
  if (matchesAgy && (hasFallbackPools || hasFallbackPolicy)) {
    errors.push('routes targeting AGY/Gemini models cannot configure fallbackPools or fallbackPolicy');
  }

  return { ok: errors.length === 0, errors: errors };
}

export function detectRouteConflicts(routes, blockedModels, fallbackPolicy) {
  var warnings = [];
  var blockedSet = Object.create(null);
  if (Array.isArray(blockedModels)) {
    for (var b = 0; b < blockedModels.length; b++) {
      if (typeof blockedModels[b] === 'string' && blockedModels[b].trim()) {
        blockedSet[blockedModels[b].trim().toLowerCase()] = true;
      }
    }
  }

  function globSubsumes(earlier, later) {
    var e = earlier.toLowerCase();
    var l = later.toLowerCase();
    if (e === l || e === '*') return true;
    if (e.indexOf('*') === e.length - 1 && e.indexOf('*') !== -1) {
      var prefix = e.slice(0, -1);
      return l.indexOf(prefix) === 0;
    }
    return false;
  }

  var seenGlobs = [];
  var list = Array.isArray(routes) ? routes : [];
  for (var i = 0; i < list.length; i++) {
    var r = list[i];
    if (!r || typeof r !== 'object') continue;
    var rName = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : ('route#' + i);
    var globs = typeof r.match === 'string'
      ? [r.match]
      : (Array.isArray(r.match) ? r.match : []);
    var validGlobs = [];
    for (var g = 0; g < globs.length; g++) {
      if (typeof globs[g] === 'string' && globs[g].trim()) {
        validGlobs.push(globs[g].trim());
      }
    }

    if (validGlobs.length > 0 && validGlobs.every(function (pat) { return Boolean(blockedSet[pat.toLowerCase()]); })) {
      warnings.push({
        code: 'blocked_route',
        routeName: rName,
        message: 'Route "' + rName + '" matches only blockedModels entries',
      });
    }

    if (Array.isArray(r.accounts) && r.accounts.length === 0) {
      warnings.push({
        code: 'empty_pool',
        routeName: rName,
        message: 'Route "' + rName + '" has an empty accounts pool',
      });
    }

    for (var v = 0; v < validGlobs.length; v++) {
      var pat = validGlobs[v];
      for (var s = 0; s < seenGlobs.length; s++) {
        if (globSubsumes(seenGlobs[s].glob, pat)) {
          warnings.push({
            code: 'shadowed_glob',
            routeName: rName,
            message: 'Route "' + rName + '" glob "' + pat + '" is shadowed by earlier route "' + seenGlobs[s].routeName + '" ("' + seenGlobs[s].glob + '")',
          });
          break;
        }
      }
      seenGlobs.push({ glob: pat, routeName: rName });
    }
  }

  if (fallbackPolicy && typeof fallbackPolicy === 'object' && Array.isArray(fallbackPolicy.rules)) {
    var seenFb = Object.create(null);
    for (var f = 0; f < fallbackPolicy.rules.length; f++) {
      var rule = fallbackPolicy.rules[f];
      if (!rule || typeof rule !== 'object') continue;
      var fm = typeof rule.fromModel === 'string' ? rule.fromModel.trim() : '';
      var tp = typeof rule.toProvider === 'string' ? rule.toProvider.trim() : '';
      if (!fm || !tp) continue;
      var fk = fm + '\u0000' + tp;
      if (seenFb[fk]) {
        warnings.push({
          code: 'duplicate_fallback',
          message: 'Duplicate fallbackPolicy entry for (' + fm + ', ' + tp + ')',
        });
      } else {
        seenFb[fk] = true;
      }
    }
  }

  return warnings;
}

export function validateKeyPolicyDraft(draft) {
  var errors = [];
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    return { ok: false, errors: ['key policy draft must be an object'] };
  }

  if (draft.maxRpm !== undefined && draft.maxRpm !== null && draft.maxRpm !== '') {
    var rpm = Number(draft.maxRpm);
    if (!Number.isSafeInteger(rpm) || rpm < 1 || rpm > 1000000) {
      errors.push('maxRpm must be an integer between 1 and 1000000');
    }
  }

  if (draft.maxConcurrentStreams !== undefined && draft.maxConcurrentStreams !== null && draft.maxConcurrentStreams !== '') {
    var mcs = Number(draft.maxConcurrentStreams);
    if (!Number.isSafeInteger(mcs) || mcs < 1 || mcs > 10000) {
      errors.push('maxConcurrentStreams must be an integer between 1 and 10000');
    }
  }

  if (draft.maxDailyTokens !== undefined && draft.maxDailyTokens !== null && draft.maxDailyTokens !== '') {
    var mdt = Number(draft.maxDailyTokens);
    if (!Number.isSafeInteger(mdt) || mdt < 1) {
      errors.push('maxDailyTokens must be a positive integer');
    }
  }

  if (draft.maxMonthlyTokens !== undefined && draft.maxMonthlyTokens !== null && draft.maxMonthlyTokens !== '') {
    var mmt = Number(draft.maxMonthlyTokens);
    if (!Number.isSafeInteger(mmt) || mmt < 1) {
      errors.push('maxMonthlyTokens must be a positive integer');
    }
  }

  if (draft.latencyWeight !== undefined && draft.latencyWeight !== null && draft.latencyWeight !== '') {
    var lw = Number(draft.latencyWeight);
    if (!Number.isFinite(lw) || lw < 0 || lw > 5) {
      errors.push('latencyWeight must be a number between 0 and 5');
    }
  }

  if (draft.routingPolicy !== undefined && draft.routingPolicy !== null) {
    var rp = draft.routingPolicy;
    if (typeof rp !== 'object' || Array.isArray(rp)) {
      errors.push('routingPolicy must be an object');
    } else {
      if (rp.latencyWeight !== undefined && rp.latencyWeight !== null && rp.latencyWeight !== '') {
        var rlw = Number(rp.latencyWeight);
        if (!Number.isFinite(rlw) || rlw < 0 || rlw > 5) {
          errors.push('routingPolicy.latencyWeight must be a number between 0 and 5');
        }
      }
      if (rp.fallbackPools !== undefined && rp.fallbackPools !== null) {
        if (!Array.isArray(rp.fallbackPools)) {
          errors.push('routingPolicy.fallbackPools must be an array');
        } else {
          for (var i = 0; i < rp.fallbackPools.length; i++) {
            var pool = rp.fallbackPools[i];
            if (!pool || typeof pool !== 'object' || Array.isArray(pool)) {
              errors.push('routingPolicy.fallbackPools[' + i + '] must be an object');
              continue;
            }
            var hasProv = pool.provider !== undefined && pool.provider !== null && pool.provider !== '';
            var hasAccts = Array.isArray(pool.accounts) && pool.accounts.length > 0;
            if (hasProv) {
              if (pool.provider === 'agy') {
                errors.push('routingPolicy.fallbackPools[' + i + '].provider cannot target "agy"');
              } else if (pool.provider !== 'anthropic' && pool.provider !== 'codex') {
                errors.push('routingPolicy.fallbackPools[' + i + '].provider must be "anthropic" or "codex"');
              }
            }
            if (!hasProv && !hasAccts) {
              errors.push('routingPolicy.fallbackPools[' + i + '] must specify provider or non-empty accounts');
            }
          }
        }
      }
      if (rp.fallbackPolicy !== undefined && rp.fallbackPolicy !== null) {
        var fbRes = validateFallbackPolicyDraft(rp.fallbackPolicy);
        for (var j = 0; j < fbRes.errors.length; j++) {
          errors.push(fbRes.errors[j]);
        }
      }
      if (rp.byokSelection !== undefined && rp.byokSelection !== null && rp.byokSelection !== '') {
        var bSel = String(rp.byokSelection).trim().toLowerCase();
        if (bSel !== 'priority' && bSel !== 'cheapest' && bSel !== 'fastest') {
          errors.push('routingPolicy.byokSelection must be priority, cheapest, or fastest');
        }
      }
      if (rp.failoverChain !== undefined && rp.failoverChain !== null) {
        var allowedChainTargets = {
          anthropic: true,
          codex: true,
          agy: true,
          grok: true,
          mwapi: true,
          miraiapi: true,
          openrouter: true,
          deepseek: true,
          groq: true,
          cerebras: true,
          ollama: true,
          vllm: true,
          lmstudio: true,
        };
        if (!Array.isArray(rp.failoverChain)) {
          errors.push('routingPolicy.failoverChain must be an array');
        } else if (rp.failoverChain.length > 8) {
          errors.push('routingPolicy.failoverChain supports at most 8 hops');
        } else {
          var seenHops = Object.create(null);
          for (var cIdx = 0; cIdx < rp.failoverChain.length; cIdx++) {
            var hop = rp.failoverChain[cIdx];
            if (!hop || typeof hop !== 'object' || Array.isArray(hop)) {
              errors.push('routingPolicy.failoverChain[' + cIdx + '] must be an object');
              continue;
            }
            var hTarget = typeof hop.target === 'string' ? hop.target.trim().toLowerCase() : '';
            if (!hTarget || !allowedChainTargets[hTarget]) {
              errors.push('routingPolicy.failoverChain[' + cIdx + '].target is not supported');
              continue;
            }
            var hModel = typeof hop.model === 'string' ? hop.model.trim() : '';
            if (hTarget !== 'agy' && hModel && isAgyModelPattern(hModel)) {
              errors.push('routingPolicy.failoverChain[' + cIdx + '].model cannot target AGY/Gemini on non-AGY target');
            }
            var dedup = hTarget + '::' + hModel + '::' + (Array.isArray(hop.accounts) ? hop.accounts.join(',') : '');
            if (seenHops[dedup]) {
              errors.push('routingPolicy.failoverChain[' + cIdx + '] duplicates an earlier hop');
            }
            seenHops[dedup] = true;
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors: errors };
}

export function classifyBulkSelection(selectedItems, action) {
  var items = Array.isArray(selectedItems) ? selectedItems : [];
  var poolTargets = [];
  var agyTargets = [];
  var seenPool = Object.create(null);
  var seenAgy = Object.create(null);

  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    if (!item) continue;
    var isObj = typeof item === 'object';
    var target = String(isObj ? (item.target || item.id || item.name || '') : item).trim();
    if (!target) continue;
    var provider = isObj ? String(item.provider || '').trim().toLowerCase() : '';
    if (provider === 'agy') {
      if (!seenAgy[target]) {
        seenAgy[target] = true;
        agyTargets.push(target);
      }
    } else if (!seenPool[target]) {
      seenPool[target] = true;
      poolTargets.push(target);
    }
  }

  var act = String(action === null || action === undefined ? '' : action).trim();
  var isProbe = act === 'probe';
  var blockedAgyTargets = isProbe ? [] : agyTargets.slice();
  var allowed = (poolTargets.length + agyTargets.length) > 0 && blockedAgyTargets.length === 0;
  var agyReadOnlyNote = isProbe && agyTargets.length > 0;

  return {
    poolTargets: poolTargets,
    agyTargets: agyTargets,
    blockedAgyTargets: blockedAgyTargets,
    allowed: allowed,
    agyReadOnlyNote: agyReadOnlyNote,
  };
}

export function buildBulkActionPayload(targets, action, opts) {
  var list = Array.isArray(targets) ? targets : [];
  var seen = Object.create(null);
  var uniqueTargets = [];
  for (var i = 0; i < list.length; i++) {
    var raw = list[i];
    var target = raw && typeof raw === 'object'
      ? String(raw.target || raw.id || raw.name || '').trim()
      : String(raw === null || raw === undefined ? '' : raw).trim();
    if (target && !seen[target]) {
      seen[target] = true;
      uniqueTargets.push(target);
    }
  }

  var act = String(action === null || action === undefined ? '' : action).trim();
  var payload = { accounts: uniqueTargets, action: act };
  var o = opts && typeof opts === 'object' ? opts : {};

  if (act === 'priority' && o.value !== undefined && o.value !== null && o.value !== '') {
    var val = Number(o.value);
    if (Number.isSafeInteger(val)) payload.value = val;
  }
  if (act === 'reset-cb' && typeof o.family === 'string' && o.family.trim()) {
    payload.family = o.family.trim();
  }
  if (act === 'drain' && typeof o.reason === 'string' && o.reason.trim()) {
    payload.reason = o.reason.trim();
  }

  return payload;
}
