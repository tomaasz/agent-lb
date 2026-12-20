/* global agyData:readonly, apiCall:readonly, buildBulkActionPayload:readonly, classifyBulkSelection:readonly, closeModal:readonly, dashboardAuthed:readonly, el:readonly, fmtAgo:readonly, lastStatus:readonly, loadAgyAccounts:readonly, note:readonly, openModal:readonly, poll:readonly, pollGeneration:readonly, registerDashboardHook:readonly, registerModalDismissHandler:readonly, svgIcon:readonly, t:readonly */
/* exported loadAlertsCenter, stopAlertsAndBulk, syncBulkToolbar */
  var alertsAndBulkModule = (function () {
    var ALERTS_POLL_MS = 30000;
    var WEBHOOK_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
    var ALLOWED_THRESHOLDS = [
      'poolQuota',
      'ttftSpikeMs',
      'ttftMinSamples',
      'eventLoopLagMs',
      'agyQueueSaturation',
      'oauthExpiryWarnSeconds',
      'clientKeyExpiryWarnSeconds',
      'prepaidBalanceWarnUsd',
      'minHealthyAccountsPerProvider',
    ];
    var MUTATING_BULK_BTNS = [
      'btnBulkEnable',
      'btnBulkDisable',
      'btnBulkDrain',
      'btnBulkUndrain',
      'btnBulkResetCb',
    ];

    var alertsTimer = null;
    var alertsConfigSnapshot = null;
    var lastAlertsPayload = null;
    var alertsActiveTab = false;
    var draftWebhooks = [];
    var smtpPassDirty = false;
    var selectedBulkMap = new Map();
    var pendingBulkAction = null;

    if (typeof window !== 'undefined') {
      window.__bulkSelectedTargets = selectedBulkMap;
      window.__bulkSelectedCount = 0;
    }

    function bulkActionLabel(action) {
      switch (action) {
        case 'enable': return t('bulkActionEnable');
        case 'disable': return t('bulkActionDisable');
        case 'drain': return t('bulkActionDrain');
        case 'undrain': return t('bulkActionUndrain');
        case 'reset-cb': return t('bulkActionResetCb');
        case 'probe': return t('bulkActionProbe');
        default: return String(action || '');
      }
    }

    function byId(id) {
      return document.getElementById(id);
    }

    function isForbiddenKey(k) {
      return k === '__proto__' || k === 'constructor' || k === 'prototype';
    }

    function parseEmailList(raw) {
      if (typeof raw !== 'string') return [];
      var parts = raw.split(/[,\n;]+/);
      var out = [];
      for (var i = 0; i < parts.length; i++) {
        var addr = parts[i].trim();
        if (addr) out.push(addr);
      }
      return out;
    }

    function renderErrorsBox(box, errors) {
      if (!box) return;
      box.textContent = '';
      if (!errors || errors.length === 0) {
        box.classList.add('is-hidden');
        return;
      }
      box.classList.remove('is-hidden');
      var ul = el('ul');
      for (var i = 0; i < errors.length; i++) {
        ul.appendChild(el('li', '', String(errors[i])));
      }
      box.appendChild(ul);
    }

    function severityOrder(sev) {
      if (sev === 'critical') return 0;
      if (sev === 'warning') return 1;
      return 2;
    }

    function safeNum(v, fallback) {
      var n = Number(v);
      return Number.isFinite(n) ? n : (fallback !== undefined ? fallback : 0);
    }

    function formatAlertDuration(seconds) {
      var s = Number(seconds);
      if (!Number.isFinite(s) || s <= 0) return '0s';
      if (s % 86400 === 0 && s >= 86400) return Math.round(s / 86400) + 'd';
      if (s >= 86400) return (Math.round((s / 86400) * 10) / 10) + 'd';
      if (s % 3600 === 0 && s >= 3600) return Math.round(s / 3600) + 'h';
      if (s >= 3600) return (Math.round((s / 3600) * 10) / 10) + 'h';
      if (s >= 60) return Math.round(s / 60) + 'm';
      return Math.round(s) + 's';
    }

    function joinCappedList(items, limit) {
      if (!Array.isArray(items) || items.length === 0) return '';
      var cap = limit || 4;
      if (items.length <= cap) return items.join(', ');
      return items.slice(0, cap).join(', ') + ' (+' + (items.length - cap) + ')';
    }

    function formatDetailValue(val) {
      if (val === null || val === undefined) return '';
      if (typeof val === 'boolean' || typeof val === 'number' || typeof val === 'string') {
        return String(val);
      }
      if (Array.isArray(val)) {
        return val.length > 0 ? t('alertsDetailItems', { n: val.length }) : '';
      }
      if (typeof val === 'object') {
        var keys = Object.keys(val);
        return keys.length > 0 ? t('alertsDetailEntries', { n: keys.length }) : '';
      }
      return '';
    }

    function formatAlertSummary(alert) {
      if (!alert || typeof alert !== 'object') return '';
      var d = alert.details && typeof alert.details === 'object' && !Array.isArray(alert.details)
        ? alert.details
        : {};
      var firing = Boolean(alert.firing);

      switch (alert.id) {
        case 'high_error_rate': {
          var failures = safeNum(d.failures !== undefined ? d.failures : alert.failures, 0);
          var requests = safeNum(d.requests !== undefined ? d.requests : alert.requests, 0);
          var sec = safeNum(d.windowSeconds !== undefined ? d.windowSeconds : alert.windowSeconds, 300);
          var errRate = d.errorRate !== undefined
            ? safeNum(d.errorRate, 0)
            : (requests > 0 ? failures / requests : 0);
          var errPct = Math.round(errRate * 100);
          return firing
            ? t('alertDescHighErrorRateFiring', { failures: failures, requests: requests, pct: errPct, sec: sec })
            : t('alertDescHighErrorRateOk', { failures: failures, requests: requests, sec: sec });
        }
        case 'open_circuit_breakers': {
          var openCount = safeNum(d.openCount, 0);
          var halfOpenCount = safeNum(d.halfOpenCount, 0);
          return firing
            ? t('alertDescOpenCbFiring', { open: openCount, halfOpen: halfOpenCount })
            : t('alertDescOpenCbOk', { halfOpen: halfOpenCount });
        }
        case 'pool_quota_high': {
          var pqPct = Math.round(safeNum(d.threshold, 0.9) * 100);
          if (firing) {
            var firingProviders = [];
            if (d.byProvider && typeof d.byProvider === 'object' && !Array.isArray(d.byProvider)) {
              var bpKeys = Object.keys(d.byProvider);
              for (var pi = 0; pi < bpKeys.length; pi++) {
                var pk = bpKeys[pi];
                if (isForbiddenKey(pk) || !Object.prototype.hasOwnProperty.call(d.byProvider, pk)) continue;
                var pv = d.byProvider[pk];
                if (pv && pv.firing) firingProviders.push(pk);
              }
              if (firingProviders.length === 0) {
                for (var pj = 0; pj < bpKeys.length; pj++) {
                  if (!isForbiddenKey(bpKeys[pj])) firingProviders.push(bpKeys[pj]);
                }
              }
            }
            return t('alertDescPoolQuotaHighFiring', {
              pct: pqPct,
              providers: firingProviders.length > 0 ? firingProviders.join(', ') : '—',
            });
          }
          return t('alertDescPoolQuotaHighOk', { pct: pqPct });
        }
        case 'ttft_spike': {
          var ttftMaxMs = Math.round(safeNum(d.maxP95TtftMs, 0));
          var ttftThresholdMs = Math.round(safeNum(d.thresholdMs, 15000));
          var ttftCount = Array.isArray(d.affected) ? d.affected.length : 0;
          return firing
            ? t('alertDescTtftSpikeFiring', { maxMs: ttftMaxMs, count: ttftCount })
            : t('alertDescTtftSpikeOk', { thresholdMs: ttftThresholdMs });
        }
        case 'event_loop_lag': {
          var elP99 = Math.round(safeNum(d.p99LagMs, 0));
          var elLast = Math.round(safeNum(d.lastLagMs, 0));
          var elThreshold = Math.round(safeNum(d.thresholdMs, 500));
          return firing
            ? t('alertDescEventLoopLagFiring', { p99: elP99, last: elLast, threshold: elThreshold })
            : t('alertDescEventLoopLagOk', { p99: elP99, last: elLast });
        }
        case 'agy_queue_saturation': {
          if (d.initialized === false) {
            return t('alertDescAgyQueueUninit');
          }
          var agyQueued = safeNum(d.queued, 0);
          var agyMaxQueued = safeNum(d.maxQueued, 0);
          var agyEnabled = safeNum(d.enabledAccounts, 0);
          var agyHealthy = safeNum(d.healthyAccounts, 0);
          var agySatPct = Math.round(safeNum(d.saturationRatio, 0) * 100);
          if (firing) {
            if (agyEnabled > 0 && agyHealthy === 0) {
              return t('alertDescAgyQueueNoHealthy', {
                enabled: agyEnabled,
                queued: agyQueued,
                maxQueued: agyMaxQueued,
              });
            }
            return t('alertDescAgyQueueSaturated', {
              queued: agyQueued,
              maxQueued: agyMaxQueued,
              pct: agySatPct,
            });
          }
          return t('alertDescAgyQueueOk', {
            queued: agyQueued,
            maxQueued: agyMaxQueued,
            healthy: agyHealthy,
            enabled: agyEnabled,
          });
        }
        case 'expiring_oauth_tokens': {
          var oaList = Array.isArray(d.accounts) ? d.accounts : [];
          var oaCount = d.count !== undefined ? safeNum(d.count, oaList.length) : oaList.length;
          if (firing) {
            var hasExpiredOauth = oaList.some(function (a) { return Boolean(a && a.expired); });
            return hasExpiredOauth
              ? t('alertDescExpiringOauthExpired', { count: oaCount })
              : t('alertDescExpiringOauthSoon', { count: oaCount });
          }
          return t('alertDescExpiringOauthOk');
        }
        case 'expiring_client_keys': {
          var ckList = Array.isArray(d.keys) ? d.keys : [];
          var ckCount = d.count !== undefined ? safeNum(d.count, ckList.length) : ckList.length;
          if (firing) {
            var hasExpiredKey = ckList.some(function (k) { return Boolean(k && k.expired); });
            var ckDur = formatAlertDuration(safeNum(d.thresholdSeconds, 604800));
            return hasExpiredKey
              ? t('alertDescExpiringKeysExpired', { count: ckCount, dur: ckDur })
              : t('alertDescExpiringKeysSoon', { count: ckCount, dur: ckDur });
          }
          return t('alertDescExpiringKeysOk');
        }
        case 'client_budget_status': {
          var exCount = safeNum(d.exceededCount, 0);
          var warnCount = safeNum(d.warningCount, 0);
          if (firing) {
            return exCount > 0
              ? t('alertDescBudgetExceeded', { exceeded: exCount, warning: warnCount })
              : t('alertDescBudgetWarning', { warning: warnCount });
          }
          return t('alertDescBudgetOk');
        }
        case 'prepaid_balance_low': {
          var pbCount = safeNum(d.count, 0);
          var pbEx = safeNum(d.exhaustedCount, 0);
          var pbThr = '$' + safeNum(d.thresholdUsd, 1).toFixed(2);
          if (firing) {
            return pbEx > 0
              ? t('alertDescPrepaidExhausted', { exhausted: pbEx, count: pbCount, threshold: pbThr })
              : t('alertDescPrepaidLow', { count: pbCount, threshold: pbThr });
          }
          return t('alertDescPrepaidOk', { threshold: pbThr });
        }
        case 'provider_pool_degraded': {
          var degList = Array.isArray(d.providers) ? d.providers : [];
          var degEmpty = safeNum(d.emptyCount, 0);
          var minH = safeNum(d.minHealthy, 1);
          if (firing) {
            return degEmpty > 0
              ? t('alertDescPoolEmpty', { empty: degEmpty, count: degList.length })
              : t('alertDescPoolDegraded', { count: degList.length, min: minH });
          }
          return t('alertDescPoolOk');
        }
        case 'account_auth_or_tos_blocked': {
          var blkCount = safeNum(d.count, 0);
          var blkAuth = safeNum(d.authCount, 0);
          var blkTos = safeNum(d.tosCount, 0);
          if (firing) {
            return t('alertDescAuthTosBlocked', { count: blkCount, auth: blkAuth, tos: blkTos });
          }
          return t('alertDescAuthTosOk');
        }
        default:
          return alert.summary ? String(alert.summary) : '';
      }
    }

    function formatAlertChips(alert) {
      if (!alert || !alert.details || typeof alert.details !== 'object' || Array.isArray(alert.details)) {
        return [];
      }
      var d = alert.details;
      if (Object.keys(d).length === 0) return [];
      var chips = [];

      switch (alert.id) {
        case 'high_error_rate': {
          if (d.failures !== undefined || d.requests !== undefined) {
            chips.push(t('alertChipFailures', { f: safeNum(d.failures, 0), r: safeNum(d.requests, 0) }));
          }
          if (d.errorRate !== undefined) {
            chips.push(t('alertChipRate', { pct: Math.round(safeNum(d.errorRate, 0) * 100) }));
          }
          if (d.windowSeconds !== undefined) {
            chips.push(t('alertChipWindow', { sec: safeNum(d.windowSeconds, 0) }));
          }
          return chips;
        }
        case 'open_circuit_breakers': {
          if (d.openCount !== undefined) {
            chips.push(t('alertChipOpen', { open: safeNum(d.openCount, 0) }));
          }
          if (d.halfOpenCount !== undefined) {
            chips.push(t('alertChipHalfOpen', { halfOpen: safeNum(d.halfOpenCount, 0) }));
          }
          if (Array.isArray(d.accounts) && d.accounts.length > 0) {
            var cbNames = d.accounts.map(function (a) {
              return (a && (a.name || a.id)) ? String(a.name || a.id) : '';
            }).filter(Boolean);
            if (cbNames.length > 0) {
              chips.push(t('alertChipAccounts', { names: joinCappedList(cbNames, 4) }));
            }
          }
          return chips;
        }
        case 'pool_quota_high': {
          if (d.threshold !== undefined) {
            chips.push(t('alertChipThreshold', { val: Math.round(safeNum(d.threshold, 0) * 100) + '%' }));
          }
          if (d.byProvider && typeof d.byProvider === 'object' && !Array.isArray(d.byProvider)) {
            var bpKeys = Object.keys(d.byProvider);
            for (var bi = 0; bi < bpKeys.length; bi++) {
              var bp = bpKeys[bi];
              if (isForbiddenKey(bp) || !Object.prototype.hasOwnProperty.call(d.byProvider, bp)) continue;
              var info = d.byProvider[bp];
              if (!info || typeof info !== 'object') continue;
              chips.push(t('alertChipProviderQuota', {
                provider: bp,
                avg: Math.round(safeNum(info.avg, 0) * 100),
                high: safeNum(info.highCount, 0),
                count: safeNum(info.count, 0),
              }));
            }
          }
          if (Array.isArray(d.highAccounts) && d.highAccounts.length > 0) {
            var highNames = d.highAccounts.map(function (a) {
              if (!a) return '';
              var nm = String(a.name || a.id || '');
              if (!nm) return '';
              return nm + ' (' + Math.round(safeNum(a.utilization, 0) * 100) + '%)';
            }).filter(Boolean);
            if (highNames.length > 0) {
              chips.push(t('alertChipHighAccounts', { names: joinCappedList(highNames, 4) }));
            }
          }
          return chips;
        }
        case 'ttft_spike': {
          if (d.maxP95TtftMs !== undefined) {
            chips.push(t('alertChipMaxP95', { maxMs: Math.round(safeNum(d.maxP95TtftMs, 0)) }));
          }
          if (d.thresholdMs !== undefined) {
            chips.push(t('alertChipThreshold', { val: Math.round(safeNum(d.thresholdMs, 0)) + ' ms' }));
          }
          if (d.minSamples !== undefined) {
            chips.push(t('alertChipMinSamples', { minSamples: safeNum(d.minSamples, 0) }));
          }
          if (Array.isArray(d.affected) && d.affected.length > 0) {
            var affNames = d.affected.map(function (item) {
              if (!item) return '';
              var base = String(item.name || item.id || '');
              var fam = item.family ? '/' + String(item.family) : '';
              var ms = Math.round(safeNum(item.p95TtftMs, 0));
              return (base || fam) ? (base + fam + ' (' + ms + ' ms)') : '';
            }).filter(Boolean);
            if (affNames.length > 0) {
              chips.push(t('alertChipAffected', { names: joinCappedList(affNames, 4) }));
            }
          }
          return chips;
        }
        case 'event_loop_lag': {
          if (d.p99LagMs !== undefined) {
            chips.push(t('alertChipP99', { p99: Math.round(safeNum(d.p99LagMs, 0)) }));
          }
          if (d.lastLagMs !== undefined) {
            chips.push(t('alertChipLast', { last: Math.round(safeNum(d.lastLagMs, 0)) }));
          }
          if (d.maxLagMs !== undefined) {
            chips.push(t('alertChipMax', { max: Math.round(safeNum(d.maxLagMs, 0)) }));
          }
          if (d.stallCount !== undefined) {
            chips.push(t('alertChipStalls', { stalls: safeNum(d.stallCount, 0) }));
          }
          if (d.thresholdMs !== undefined) {
            chips.push(t('alertChipThreshold', { val: Math.round(safeNum(d.thresholdMs, 0)) + ' ms' }));
          }
          return chips;
        }
        case 'agy_queue_saturation': {
          if (d.initialized === false) {
            return [];
          }
          if (d.queued !== undefined || d.maxQueued !== undefined) {
            chips.push(t('alertChipQueue', { queued: safeNum(d.queued, 0), maxQueued: safeNum(d.maxQueued, 0) }));
          }
          if (d.saturationRatio !== undefined) {
            chips.push(t('alertChipSaturation', { pct: Math.round(safeNum(d.saturationRatio, 0) * 100) }));
          }
          if (d.healthyAccounts !== undefined || d.enabledAccounts !== undefined) {
            chips.push(t('alertChipHealthyAccounts', {
              healthy: safeNum(d.healthyAccounts, 0),
              enabled: safeNum(d.enabledAccounts, 0),
            }));
          }
          if (safeNum(d.quotaBlockedAccounts, 0) > 0) {
            chips.push(t('alertChipQuotaBlocked', { n: safeNum(d.quotaBlockedAccounts, 0) }));
          }
          if (safeNum(d.healthBlockedAccounts, 0) > 0) {
            chips.push(t('alertChipHealthBlocked', { n: safeNum(d.healthBlockedAccounts, 0) }));
          }
          return chips;
        }
        case 'expiring_oauth_tokens': {
          if (d.count !== undefined) {
            chips.push(t('alertChipAccounts', { names: String(safeNum(d.count, 0)) }));
          }
          if (d.thresholdSeconds !== undefined) {
            chips.push(t('alertChipThreshold', { val: formatAlertDuration(d.thresholdSeconds) }));
          }
          if (Array.isArray(d.accounts) && d.accounts.length > 0) {
            var oaNames = d.accounts.map(function (a) {
              if (!a) return '';
              var nm = String(a.name || a.id || '');
              if (!nm) return '';
              return a.expired ? (nm + ' (' + t('alertChipExpired') + ')') : nm;
            }).filter(Boolean);
            if (oaNames.length > 0) {
              chips.push(t('alertChipAffected', { names: joinCappedList(oaNames, 4) }));
            }
          }
          return chips;
        }
        case 'expiring_client_keys': {
          if (d.count !== undefined) {
            chips.push(t('alertChipKeys', { names: String(safeNum(d.count, 0)) }));
          }
          if (d.thresholdSeconds !== undefined) {
            chips.push(t('alertChipThreshold', { val: formatAlertDuration(d.thresholdSeconds) }));
          }
          if (Array.isArray(d.keys) && d.keys.length > 0) {
            var ckNames = d.keys.map(function (k) {
              if (!k) return '';
              var nm = String(k.name || '');
              if (!nm) return '';
              return k.expired ? (nm + ' (' + t('alertChipExpired') + ')') : nm;
            }).filter(Boolean);
            if (ckNames.length > 0) {
              chips.push(t('alertChipAffected', { names: joinCappedList(ckNames, 4) }));
            }
          }
          return chips;
        }
        case 'client_budget_status': {
          if (Array.isArray(d.clients) && d.clients.length > 0) {
            var bNames = d.clients.map(function (c) {
              if (!c || !c.name) return '';
              var pct = Math.max(safeNum(c.dailyPct, 0), safeNum(c.monthlyPct, 0));
              return String(c.name) + ' (' + Math.round(pct) + '%)';
            }).filter(Boolean);
            if (bNames.length > 0) {
              chips.push(t('alertChipAffected', { names: joinCappedList(bNames, 4) }));
            }
          }
          return chips;
        }
        case 'prepaid_balance_low': {
          if (Array.isArray(d.accounts) && d.accounts.length > 0) {
            var pbNames = d.accounts.map(function (a) {
              if (!a || !a.name) return '';
              return String(a.name) + ' ($' + safeNum(a.balanceUsd, 0).toFixed(2) + ')';
            }).filter(Boolean);
            if (pbNames.length > 0) chips.push(t('alertChipAffected', { names: joinCappedList(pbNames, 4) }));
          }
          return chips;
        }
        case 'provider_pool_degraded': {
          if (Array.isArray(d.providers) && d.providers.length > 0) {
            var prNames = d.providers.map(function (p) {
              if (!p || !p.provider) return '';
              return String(p.provider) + ' (' + safeNum(p.healthy, 0) + '/' + safeNum(p.enabled, 0) + ')';
            }).filter(Boolean);
            if (prNames.length > 0) chips.push(t('alertChipAffected', { names: joinCappedList(prNames, 4) }));
          }
          return chips;
        }
        case 'account_auth_or_tos_blocked': {
          if (Array.isArray(d.accounts) && d.accounts.length > 0) {
            var atNames = d.accounts.map(function (a) {
              if (!a || !a.name) return '';
              return String(a.name) + ' (' + String(a.reason || 'auth') + ')';
            }).filter(Boolean);
            if (atNames.length > 0) chips.push(t('alertChipAffected', { names: joinCappedList(atNames, 4) }));
          }
          return chips;
        }
        default: {
          var dKeys = Object.keys(d);
          for (var di = 0; di < dKeys.length; di++) {
            var dk = dKeys[di];
            if (isForbiddenKey(dk) || !Object.prototype.hasOwnProperty.call(d, dk)) continue;
            var dv = formatDetailValue(d[dk]);
            if (dv === '') continue;
            chips.push(dk + ': ' + dv);
          }
          return chips;
        }
      }
    }

    function buildAlertCard(alert, isHealthy) {
      var sev = alert.severity === 'critical'
        ? 'critical'
        : (alert.severity === 'warning' ? 'warning' : 'info');

      var cardCls = 'alert-card';
      if (isHealthy) {
        cardCls += ' alert-card-ok';
      } else if (sev === 'critical') {
        cardCls += ' alert-card-critical';
      } else if (sev === 'warning') {
        cardCls += ' alert-card-warning';
      }

      var card = el('div', cardCls);
      var head = el('div', 'v23-section-head');
      var left = el('div', 'row');

      var sevText = sev === 'critical'
        ? t('alertsSeverityCritical')
        : (sev === 'warning' ? t('alertsSeverityWarning') : t('alertsSeverityInfo'));
      var sevCls = isHealthy
        ? 'badge v23-alert-sev-muted'
        : (sev === 'critical' ? 'badge error' : (sev === 'warning' ? 'badge throttled' : 'badge'));
      left.appendChild(el('span', sevCls, sevText));

      var stateCls = isHealthy
        ? 'badge active'
        : (sev === 'critical' ? 'badge error' : (sev === 'warning' ? 'badge throttled' : 'badge current'));
      var stateTxt = isHealthy ? 'OK' : t('alertsFiringBadge');
      left.appendChild(el('span', stateCls, stateTxt));

      var titleText = alert.i18nKey ? t(alert.i18nKey) : (alert.name || alert.id || '');
      if (!titleText || titleText === alert.i18nKey) {
        titleText = alert.name || alert.id || titleText;
      }
      left.appendChild(el('strong', '', titleText));
      head.appendChild(left);

      if (alert.since) {
        var sinceAgo = fmtAgo(alert.since) || String(alert.since);
        head.appendChild(el('span', 'tag', t('alertsSince', { time: sinceAgo })));
      }
      card.appendChild(head);

      var descText = formatAlertSummary(alert);
      if (descText) {
        card.appendChild(el('div', 'alert-card-desc', descText));
      }

      var chipTexts = formatAlertChips(alert);
      if (chipTexts.length > 0) {
        var chips = el('div', 'alert-meta-chips v23-alert-meta');
        for (var ci = 0; ci < chipTexts.length; ci++) {
          chips.appendChild(el('span', 'alert-meta-chip', chipTexts[ci]));
        }
        card.appendChild(chips);
      }

      return card;
    }

    function renderAlertsList(data) {
      lastAlertsPayload = data;

      var listEl = byId('alertsActiveList');
      var healthyDetailsEl = byId('alertsHealthyDetails');
      var healthySummaryEl = byId('alertsHealthySummaryText');
      var healthyListEl = byId('alertsHealthyList');
      var badgeEl = byId('tabBadgeAlerts');
      var evalEl = byId('alertsEvaluatedAt');
      var alerts = Array.isArray(data && data.alerts) ? data.alerts : [];

      var firingAlerts = [];
      var healthyAlerts = [];
      for (var i = 0; i < alerts.length; i++) {
        var item = alerts[i];
        if (!item || typeof item !== 'object') continue;
        if (item.firing) firingAlerts.push(item);
        else healthyAlerts.push(item);
      }

      firingAlerts.sort(function (a, b) {
        return severityOrder(a.severity) - severityOrder(b.severity);
      });
      healthyAlerts.sort(function (a, b) {
        return severityOrder(a.severity) - severityOrder(b.severity);
      });

      var firingCount = typeof (data && data.firingCount) === 'number'
        ? data.firingCount
        : firingAlerts.length;

      if (badgeEl) {
        badgeEl.textContent = String(firingCount);
        badgeEl.classList.toggle('is-hidden', firingCount === 0);
      }

      if (evalEl) {
        if (data && data.evaluatedAt) {
          var ago = fmtAgo(data.evaluatedAt);
          evalEl.textContent = ago || String(data.evaluatedAt);
        } else {
          evalEl.textContent = '';
        }
      }

      if (listEl) {
        listEl.textContent = '';
        if (firingAlerts.length === 0) {
          var okBanner = el('div', 'alerts-all-ok-banner');
          okBanner.appendChild(svgIcon('check', 'ico-sm'));
          okBanner.appendChild(el('span', '', t('alertsNoneFiring')));
          listEl.appendChild(okBanner);
        } else {
          for (var fi = 0; fi < firingAlerts.length; fi++) {
            listEl.appendChild(buildAlertCard(firingAlerts[fi], false));
          }
        }
      }

      if (healthyListEl) {
        healthyListEl.textContent = '';
      }
      if (healthyAlerts.length === 0) {
        if (healthySummaryEl) healthySummaryEl.textContent = '';
        if (healthyDetailsEl) healthyDetailsEl.classList.add('is-hidden');
      } else {
        if (healthyDetailsEl) healthyDetailsEl.classList.remove('is-hidden');
        if (healthySummaryEl) {
          healthySummaryEl.textContent = t('alertsHealthySummary', { n: healthyAlerts.length });
        }
        if (healthyListEl) {
          for (var hi = 0; hi < healthyAlerts.length; hi++) {
            healthyListEl.appendChild(buildAlertCard(healthyAlerts[hi], true));
          }
        }
      }
    }

    function renderAlertsLoadError(message) {
      if (lastAlertsPayload !== null) return;
      var listEl = byId('alertsActiveList');
      if (listEl) {
        listEl.textContent = '';
        listEl.appendChild(el('div', 'v23-error-box', message || t('errUnknown')));
      }
      var healthyDetailsEl = byId('alertsHealthyDetails');
      if (healthyDetailsEl) {
        healthyDetailsEl.open = false;
        healthyDetailsEl.classList.add('is-hidden');
      }
    }

    function refreshAlertsList() {
      if (!dashboardAuthed) return Promise.resolve(null);
      var gen = pollGeneration;
      return apiCall('/agent-lb/api/alerts', 'GET')
        .then(function (res) {
          if (!res || gen !== pollGeneration || !dashboardAuthed) return null;
          if (res.ok) {
            renderAlertsList(res);
          } else {
            var errMsg = res.error ? (t('errGenericPrefix') + String(res.error)) : t('errUnknown');
            renderAlertsLoadError(errMsg);
          }
          return res;
        })
        .catch(function (err) {
          if (gen === pollGeneration && dashboardAuthed) {
            var msg = err && err.message ? (t('errGenericPrefix') + err.message) : t('errUnknown');
            renderAlertsLoadError(msg);
          }
          return null;
        });
    }

    function refreshAlertsBadge() {
      return refreshAlertsList();
    }

    function startAlertsPolling() {
      if (!dashboardAuthed) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (alertsTimer) return;
      alertsTimer = setInterval(function () {
        if (!dashboardAuthed || (typeof document !== 'undefined' && document.hidden)) return;
        refreshAlertsBadge();
      }, ALERTS_POLL_MS);
    }

    function makeField(labelText, controlEl) {
      var wrap = el('div', 'v23-field');
      wrap.appendChild(el('label', '', labelText));
      wrap.appendChild(controlEl);
      return wrap;
    }

    function renderWebhooksList() {
      var container = byId('alertsWebhooksList');
      if (!container) return;
      container.textContent = '';

      if (draftWebhooks.length === 0) {
        container.appendChild(el('div', 'v23-empty-state', t('alertsCfgWebhookAdd')));
        return;
      }

      draftWebhooks.forEach(function (wh, idx) {
        var card = el('div', 'routing-rule-card');
        var head = el('div', 'v23-section-head');

        var chkLabel = el('label', 'v23-check-label');
        var chkEnabled = el('input');
        chkEnabled.type = 'checkbox';
        chkEnabled.checked = Boolean(wh.enabled);
        chkEnabled.addEventListener('change', function () {
          wh.enabled = Boolean(chkEnabled.checked);
        });
        chkLabel.appendChild(chkEnabled);
        chkLabel.appendChild(el('span', '', wh.id || ('webhook-' + (idx + 1))));
        head.appendChild(chkLabel);

        var tools = el('div', 'v23-toolbar');
        var btnTest = el('button', 'btn btn-xs', t('alertsCfgTestWebhook'));
        btnTest.type = 'button';
        btnTest.addEventListener('click', function () {
          var whId = String(wh.id || '').trim();
          if (!whId) {
            renderErrorsBox(byId('alertsConfigErrors'), [t('alertsErrWebhookIdRequired')]);
            return;
          }
          runAlertTest('webhook', whId, btnTest);
        });

        var btnDel = el('button', 'btn btn-xs btn-bad', '✕');
        btnDel.type = 'button';
        var removeTitle = t('routingRemoveEntryTitle');
        btnDel.title = removeTitle;
        btnDel.setAttribute('aria-label', removeTitle);
        btnDel.addEventListener('click', function () {
          draftWebhooks.splice(idx, 1);
          renderWebhooksList();
        });

        tools.appendChild(btnTest);
        tools.appendChild(btnDel);
        head.appendChild(tools);
        card.appendChild(head);

        var grid = el('div', 'v23-filter-grid');

        var inId = el('input');
        inId.type = 'text';
        inId.autocomplete = 'off';
        inId.placeholder = 'ops-webhook';
        inId.value = wh.id || '';
        inId.addEventListener('input', function () {
          wh.id = inId.value;
        });
        grid.appendChild(makeField(t('alertsCfgWebhookId'), inId));

        var inName = el('input');
        inName.type = 'text';
        inName.autocomplete = 'off';
        inName.value = wh.name || '';
        inName.addEventListener('input', function () {
          wh.name = inName.value;
        });
        grid.appendChild(makeField(t('alertsCfgWebhookName'), inName));

        var inUrl = el('input');
        inUrl.type = 'text';
        inUrl.autocomplete = 'off';
        inUrl.placeholder = 'https://hooks.example.com/alerts';
        inUrl.value = wh.url || '';
        inUrl.addEventListener('input', function () {
          wh.url = inUrl.value;
        });
        grid.appendChild(makeField(t('alertsCfgWebhookUrl'), inUrl));

        var selSev = el('select', 'v23-select');
        [
          { value: 'info', label: t('alertsSeverityInfo') },
          { value: 'warning', label: t('alertsSeverityWarning') },
          { value: 'critical', label: t('alertsSeverityCritical') },
        ].forEach(function (sv) {
          var opt = el('option', '', sv.label);
          opt.value = sv.value;
          selSev.appendChild(opt);
        });
        selSev.value = wh.minSeverity === 'info' || wh.minSeverity === 'critical' ? wh.minSeverity : 'warning';
        selSev.addEventListener('change', function () {
          wh.minSeverity = selSev.value;
        });
        grid.appendChild(makeField(t('alertsCfgWebhookSeverity'), selSev));

        var inTimeout = el('input');
        inTimeout.type = 'number';
        inTimeout.min = '500';
        inTimeout.max = '30000';
        inTimeout.placeholder = '5000';
        inTimeout.value = wh.timeoutMs !== undefined && wh.timeoutMs !== null ? String(wh.timeoutMs) : '';
        inTimeout.addEventListener('input', function () {
          wh.timeoutMs = inTimeout.value;
        });
        grid.appendChild(makeField(t('alertsCfgWebhookTimeout'), inTimeout));

        var inSecret = el('input', 'webhook-secret-input');
        inSecret.type = 'password';
        inSecret.autocomplete = 'new-password';
        inSecret.value = wh.secret || '';
        if (wh._hasSecret && wh._origSecret) {
          inSecret.placeholder = wh._origSecret;
        }
        inSecret.addEventListener('input', function () {
          wh.secret = inSecret.value;
          wh._secretDirty = true;
        });
        grid.appendChild(makeField(t('alertsCfgWebhookSecret'), inSecret));

        card.appendChild(grid);
        container.appendChild(card);
      });
    }

    function applyAlertsConfigToDom(cfg) {
      var c = cfg && typeof cfg === 'object' ? cfg : {};
      var smtp = c.smtp && typeof c.smtp === 'object' ? c.smtp : {};

      var chkEnabled = byId('chkAlertsEnabled');
      if (chkEnabled) chkEnabled.checked = Boolean(c.enabled);

      var inCooldown = byId('inAlertsCooldown');
      if (inCooldown) inCooldown.value = c.cooldownSeconds != null ? String(c.cooldownSeconds) : '900';

      var inEval = byId('inAlertsEvalInterval');
      if (inEval) inEval.value = c.evalIntervalSeconds != null ? String(c.evalIntervalSeconds) : '30';

      var chkSmtp = byId('chkAlertsSmtpEnabled');
      if (chkSmtp) chkSmtp.checked = Boolean(smtp.enabled);

      var chkWebAuth = byId('chkAlertsSmtpUseWebAuth');
      if (chkWebAuth) chkWebAuth.checked = smtp.useWebAuthSmtp !== false;

      var inTo = byId('inAlertsSmtpTo');
      if (inTo) inTo.value = Array.isArray(smtp.to) ? smtp.to.join(', ') : '';

      var inHost = byId('inAlertsSmtpHost');
      if (inHost) inHost.value = typeof smtp.host === 'string' ? smtp.host : '';

      var inPort = byId('inAlertsSmtpPort');
      if (inPort) inPort.value = smtp.port != null ? String(smtp.port) : '';

      var selTls = byId('selAlertsSmtpTls');
      if (selTls) {
        var tlsVal = smtp.tls === 'implicit' || smtp.tls === 'none' || smtp.tls === 'starttls'
          ? smtp.tls
          : 'starttls';
        selTls.value = tlsVal;
      }

      var inFrom = byId('inAlertsSmtpFrom');
      if (inFrom) inFrom.value = typeof smtp.from === 'string' ? smtp.from : '';

      var inUser = byId('inAlertsSmtpUser');
      if (inUser) inUser.value = typeof smtp.user === 'string' ? smtp.user : '';

      smtpPassDirty = false;
      var inPass = byId('inAlertsSmtpPass');
      if (inPass) {
        var maskedPass = smtp.hasPass && typeof smtp.pass === 'string' ? smtp.pass : '';
        inPass.value = maskedPass;
        inPass.placeholder = smtp.hasPass ? (maskedPass || '••••••••') : '';
      }

      var rawWh = Array.isArray(c.webhooks) ? c.webhooks : [];
      draftWebhooks = rawWh.map(function (w) {
        var item = w && typeof w === 'object' ? w : {};
        var origSec = item.hasSecret && typeof item.secret === 'string' ? item.secret : '';
        return {
          id: typeof item.id === 'string' ? item.id : '',
          name: typeof item.name === 'string' ? item.name : '',
          enabled: Boolean(item.enabled),
          url: typeof item.url === 'string' ? item.url : '',
          minSeverity: item.minSeverity === 'info' || item.minSeverity === 'critical' ? item.minSeverity : 'warning',
          timeoutMs: item.timeoutMs != null ? String(item.timeoutMs) : '',
          secret: origSec,
          _hasSecret: Boolean(item.hasSecret),
          _origSecret: origSec,
          _secretDirty: false,
          _origHeaders: item.headers && typeof item.headers === 'object' ? item.headers : null,
        };
      });

      renderWebhooksList();
      renderErrorsBox(byId('alertsConfigErrors'), []);
    }

    function loadAlertsConfig() {
      if (!dashboardAuthed) return Promise.resolve(null);
      var gen = pollGeneration;
      return apiCall('/agent-lb/api/alerts/config', 'GET')
        .then(function (res) {
          if (!res || gen !== pollGeneration || !dashboardAuthed) return null;
          if (res.ok && res.config) {
            alertsConfigSnapshot = res.config;
            applyAlertsConfigToDom(res.config);
          }
          return res;
        })
        .catch(function () {
          return null;
        });
    }

    function copyPreservedThresholds(snapshot) {
      if (!snapshot || !snapshot.thresholds || typeof snapshot.thresholds !== 'object') {
        return null;
      }
      var out = {};
      var hasAny = false;
      for (var i = 0; i < ALLOWED_THRESHOLDS.length; i++) {
        var k = ALLOWED_THRESHOLDS[i];
        if (Object.prototype.hasOwnProperty.call(snapshot.thresholds, k) && snapshot.thresholds[k] !== undefined) {
          out[k] = snapshot.thresholds[k];
          hasAny = true;
        }
      }
      return hasAny ? out : null;
    }

    function buildAndValidateAlertsConfigPayload() {
      var errors = [];
      var snapSmtp = alertsConfigSnapshot && alertsConfigSnapshot.smtp && typeof alertsConfigSnapshot.smtp === 'object'
        ? alertsConfigSnapshot.smtp
        : {};

      var enabled = Boolean(byId('chkAlertsEnabled') && byId('chkAlertsEnabled').checked);
      var cooldownRaw = byId('inAlertsCooldown') ? String(byId('inAlertsCooldown').value || '').trim() : '';
      var evalRaw = byId('inAlertsEvalInterval') ? String(byId('inAlertsEvalInterval').value || '').trim() : '';

      var payload = { enabled: enabled };

      if (cooldownRaw !== '') {
        var cd = Number(cooldownRaw);
        if (!Number.isInteger(cd) || cd < 0 || cd > 86400) {
          errors.push(t('alertsErrCooldown'));
        } else {
          payload.cooldownSeconds = cd;
        }
      }

      if (evalRaw !== '') {
        var ev = Number(evalRaw);
        if (!Number.isInteger(ev) || ev < 5 || ev > 3600) {
          errors.push(t('alertsErrEvalInterval'));
        } else {
          payload.evalIntervalSeconds = ev;
        }
      }

      var preservedThresholds = copyPreservedThresholds(alertsConfigSnapshot);
      if (preservedThresholds) {
        payload.thresholds = preservedThresholds;
      }

      // SMTP block (strict allowlisted keys, zero hasPass)
      var smtpEnabled = Boolean(byId('chkAlertsSmtpEnabled') && byId('chkAlertsSmtpEnabled').checked);
      var smtpUseWebAuth = Boolean(byId('chkAlertsSmtpUseWebAuth') && byId('chkAlertsSmtpUseWebAuth').checked);
      var smtpTo = parseEmailList(byId('inAlertsSmtpTo') ? byId('inAlertsSmtpTo').value : '');
      var smtpHost = byId('inAlertsSmtpHost') ? String(byId('inAlertsSmtpHost').value || '').trim() : '';
      var smtpPortRaw = byId('inAlertsSmtpPort') ? String(byId('inAlertsSmtpPort').value || '').trim() : '';
      var smtpTlsSel = byId('selAlertsSmtpTls');
      var smtpTlsRaw = smtpTlsSel ? String(smtpTlsSel.value || '') : 'starttls';
      var smtpTls = smtpTlsRaw === 'starttls' || smtpTlsRaw === 'implicit' || smtpTlsRaw === 'none'
        ? smtpTlsRaw
        : 'starttls';
      if (smtpTlsSel && smtpTlsRaw && smtpTlsRaw !== 'starttls' && smtpTlsRaw !== 'implicit' && smtpTlsRaw !== 'none') {
        errors.push(t('alertsErrSmtpTls'));
      }
      var smtpFrom = byId('inAlertsSmtpFrom') ? String(byId('inAlertsSmtpFrom').value || '').trim() : '';
      var smtpUser = byId('inAlertsSmtpUser') ? String(byId('inAlertsSmtpUser').value || '').trim() : '';
      var smtpPassEl = byId('inAlertsSmtpPass');
      var smtpPassVal = smtpPassEl ? String(smtpPassEl.value || '') : '';

      if (smtpTo.length > 10) {
        errors.push(t('alertsErrSmtpToRequired') + ' (<= 10)');
      }
      for (var ti = 0; ti < smtpTo.length; ti++) {
        if (smtpTo[ti].indexOf('@') === -1) {
          errors.push(t('alertsErrSmtpToRequired') + ' (' + smtpTo[ti] + ')');
        }
      }
      if (smtpEnabled && smtpTo.length === 0) {
        errors.push(t('alertsErrSmtpToRequired'));
      }
      if (smtpEnabled && !smtpUseWebAuth && !smtpHost) {
        errors.push(t('alertsErrSmtpHostRequired'));
      }

      var smtpObj = {
        enabled: smtpEnabled,
        useWebAuthSmtp: smtpUseWebAuth,
        to: smtpTo,
        tls: smtpTls,
      };
      if (smtpHost) smtpObj.host = smtpHost;
      if (smtpPortRaw !== '') {
        var portNum = Number(smtpPortRaw);
        if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
          errors.push(t('alertsErrSmtpPort'));
        } else {
          smtpObj.port = portNum;
        }
      }
      if (smtpFrom) smtpObj.from = smtpFrom;

      // Preserve optional advanced SMTP keys from snapshot when present
      if (snapSmtp.timeoutMs !== undefined) smtpObj.timeoutMs = snapSmtp.timeoutMs;
      if (snapSmtp.rejectUnauthorized !== undefined) smtpObj.rejectUnauthorized = snapSmtp.rejectUnauthorized;
      if (snapSmtp.ehloDomain !== undefined && snapSmtp.ehloDomain !== '') smtpObj.ehloDomain = snapSmtp.ehloDomain;

      var origHasPass = Boolean(snapSmtp.hasPass);
      var origMaskedPass = typeof snapSmtp.pass === 'string' ? snapSmtp.pass : '';
      var effectiveHasPass = false;

      if (!smtpPassDirty && origHasPass) {
        if (origMaskedPass) {
          smtpObj.pass = origMaskedPass;
        }
        effectiveHasPass = true;
      } else if (origHasPass && origMaskedPass && smtpPassVal === origMaskedPass) {
        smtpObj.pass = origMaskedPass;
        effectiveHasPass = true;
      } else if (smtpPassVal !== '') {
        smtpObj.pass = smtpPassVal;
        effectiveHasPass = true;
      } else if (origHasPass && smtpPassDirty && smtpPassVal === '') {
        smtpObj.pass = '';
        effectiveHasPass = false;
      }

      if (smtpUser) smtpObj.user = smtpUser;
      var effectiveHasUser = Boolean(smtpUser);
      if (effectiveHasUser !== effectiveHasPass) {
        errors.push(t('alertsCfgSmtpUser') + ' + ' + t('alertsCfgSmtpPass'));
      }

      payload.smtp = smtpObj;

      // Webhooks array (strict allowlisted keys, zero hasSecret)
      if (draftWebhooks.length > 10) {
        errors.push(t('alertsCfgWebhooksHeading') + ' (<= 10)');
      }
      var seenWhIds = Object.create(null);
      var webhooksOut = [];
      for (var w = 0; w < draftWebhooks.length; w++) {
        var item = draftWebhooks[w];
        var whNum = w + 1;
        var whId = String(item.id || '').trim();
        var whUrl = String(item.url || '').trim();
        var whName = String(item.name || '').trim();
        var whTimeoutRaw = String(item.timeoutMs !== undefined && item.timeoutMs !== null ? item.timeoutMs : '').trim();
        var rawSev = item.minSeverity;
        if (rawSev && rawSev !== 'info' && rawSev !== 'warning' && rawSev !== 'critical') {
          errors.push(t('alertsErrWebhookSeverity', { n: whNum }));
        }
        var whSev = rawSev === 'info' || rawSev === 'critical' ? rawSev : 'warning';

        if (!WEBHOOK_ID_RE.test(whId)) {
          errors.push(t('alertsErrWebhookIdInvalid', { n: whNum }));
        } else if (seenWhIds[whId]) {
          errors.push(t('alertsErrWebhookDupId', { n: whNum, id: whId }));
        } else {
          seenWhIds[whId] = true;
        }

        if (!whUrl) {
          errors.push(t('alertsErrWebhookUrlRequired', { n: whNum }));
        } else if (whUrl.indexOf('https://') !== 0) {
          errors.push(t('alertsErrWebhookUrlHttps', { n: whNum }));
        }

        var whObj = {
          id: whId,
          enabled: Boolean(item.enabled),
          url: whUrl,
          minSeverity: whSev,
        };
        if (whName) whObj.name = whName;
        if (whTimeoutRaw !== '') {
          var tNum = Number(whTimeoutRaw);
          if (!Number.isInteger(tNum) || tNum < 500 || tNum > 30000) {
            errors.push(t('alertsErrWebhookTimeout', { n: whNum }));
          } else {
            whObj.timeoutMs = tNum;
          }
        }

        if (!item._secretDirty && item._hasSecret) {
          if (item._origSecret) {
            whObj.secret = item._origSecret;
          }
        } else if (item._hasSecret && item._origSecret && item.secret === item._origSecret) {
          whObj.secret = item._origSecret;
        } else if (item.secret !== '') {
          whObj.secret = item.secret;
        } else if (item._hasSecret && item._secretDirty && item.secret === '') {
          whObj.secret = '';
        }

        if (item._origHeaders && typeof item._origHeaders === 'object') {
          var hCopy = {};
          var hKeys = Object.keys(item._origHeaders);
          for (var hk = 0; hk < hKeys.length; hk++) {
            var keyName = hKeys[hk];
            if (!isForbiddenKey(keyName) && Object.prototype.hasOwnProperty.call(item._origHeaders, keyName)) {
              hCopy[keyName] = item._origHeaders[keyName];
            }
          }
          if (Object.keys(hCopy).length > 0) {
            whObj.headers = hCopy;
          }
        }

        webhooksOut.push(whObj);
      }
      payload.webhooks = webhooksOut;

      return { ok: errors.length === 0, errors: errors, payload: payload };
    }

    function saveAlertsConfig(btn) {
      if (!dashboardAuthed) return;
      var check = buildAndValidateAlertsConfigPayload();
      renderErrorsBox(byId('alertsConfigErrors'), check.errors);
      if (!check.ok) return;

      var gen = pollGeneration;
      if (btn) btn.disabled = true;

      apiCall('/agent-lb/api/alerts/config', 'POST', check.payload)
        .then(function (res) {
          if (gen !== pollGeneration || !dashboardAuthed || !res) return;
          if (!res.ok) {
            var errMsg = res.error || t('errUnknown');
            renderErrorsBox(byId('alertsConfigErrors'), [errMsg]);
            note('error', errMsg);
            return;
          }
          if (res.config) {
            alertsConfigSnapshot = res.config;
            applyAlertsConfigToDom(res.config);
          }
          note('ok', t('alertsSavedOk'));
        })
        .catch(function (err) {
          if (gen !== pollGeneration) return;
          var msg = err && err.message ? err.message : String(err);
          renderErrorsBox(byId('alertsConfigErrors'), [msg]);
          note('error', msg);
        })
        .finally(function () {
          if (btn) btn.disabled = false;
        });
    }

    function renderTestResults(res) {
      var box = byId('alertsTestResults');
      if (!box) return;
      box.textContent = '';
      if (!res) {
        box.classList.add('is-hidden');
        return;
      }
      box.classList.remove('is-hidden');

      var results = Array.isArray(res.results) ? res.results : [];
      if (results.length === 0) {
        var msg = res.error || (res.ok ? t('alertsTestOk') : t('alertsTestFail', { error: t('alertsTestNoTargets') }));
        box.appendChild(el('div', res.ok ? 'bulk-result-banner' : 'v23-error-box', msg));
        return;
      }

      for (var i = 0; i < results.length; i++) {
        var r = results[i];
        var row = el('div', 'row');
        row.appendChild(el('span', 'badge ' + (r.ok ? 'active' : 'error'), r.ok ? 'OK' : t('alertsTestFailBadge')));
        row.appendChild(el('span', 'mono', (r.channel || '') + ':' + (r.target || '')));
        if (r.status != null) {
          row.appendChild(el('span', 'badge', 'HTTP ' + r.status));
        }
        if (r.error) {
          row.appendChild(el('span', 'badt', String(r.error)));
        }
        box.appendChild(row);
      }
    }

    function runAlertTest(channel, webhookId, btn) {
      if (!dashboardAuthed) return;
      var payload = { channel: channel || 'all' };
      if (webhookId) payload.webhookId = webhookId;

      var gen = pollGeneration;
      if (btn) btn.disabled = true;

      apiCall('/agent-lb/api/alerts/test', 'POST', payload)
        .then(function (res) {
          if (gen !== pollGeneration || !dashboardAuthed || !res) return;
          renderTestResults(res);
          if (res.ok) {
            note('ok', t('alertsTestOk'));
          } else {
            var errDetail = res.error;
            if (!errDetail && Array.isArray(res.results)) {
              var failed = res.results.find(function (r) { return r && !r.ok; });
              errDetail = failed && failed.error ? failed.error : t('alertsTestDeliveryFailed');
            }
            note('error', t('alertsTestFail', { error: errDetail || t('alertsTestNoTargetsEnabled') }));
          }
        })
        .catch(function (err) {
          if (gen !== pollGeneration) return;
          var msg = err && err.message ? err.message : String(err);
          renderTestResults({ ok: false, error: msg });
          note('error', t('alertsTestFail', { error: msg }));
        })
        .finally(function () {
          if (btn) btn.disabled = false;
        });
    }

    function loadAlertsCenter() {
      if (!dashboardAuthed) return Promise.resolve(null);
      if (lastAlertsPayload === null) {
        var listEl = byId('alertsActiveList');
        if (listEl) {
          listEl.textContent = '';
          listEl.appendChild(el('div', 'v23-empty-state', t('alertsLoading')));
        }
        var healthyDetailsEl = byId('alertsHealthyDetails');
        if (healthyDetailsEl) {
          healthyDetailsEl.open = false;
          healthyDetailsEl.classList.add('is-hidden');
        }
      }
      startAlertsPolling();
      return Promise.all([refreshAlertsList(), loadAlertsConfig()]);
    }

    // --- Confirmed Transactional Bulk Account Actions ---

    function getSelectedItemsArray() {
      var list = [];
      selectedBulkMap.forEach(function (entry) {
        if (entry && entry.target) list.push(entry);
      });
      return list;
    }

    function resolveProviderFallback(target) {
      if (lastStatus && Array.isArray(lastStatus.accounts)) {
        for (var i = 0; i < lastStatus.accounts.length; i++) {
          var a = lastStatus.accounts[i];
          if (a && (a.id === target || a.name === target)) {
            return String(a.provider || 'anthropic').toLowerCase();
          }
        }
      }
      if (agyData && Array.isArray(agyData.accounts)) {
        for (var j = 0; j < agyData.accounts.length; j++) {
          var ag = agyData.accounts[j];
          if (ag && (ag.id === target || ag.email === target || ag.name === target)) {
            return 'agy';
          }
        }
      }
      return 'anthropic';
    }

    function syncBulkToolbar() {
      var bar = byId('bulkActionsBar');
      var summaryEl = byId('bulkSelectedSummary');
      var agyNotice = byId('bulkAgyNotice');
      var resultBanner = byId('bulkResultBanner');
      var items = getSelectedItemsArray();
      var count = items.length;
      var hasResultBanner = Boolean(resultBanner && !resultBanner.classList.contains('is-hidden') && resultBanner.childNodes.length > 0);

      if (typeof window !== 'undefined') {
        window.__bulkSelectedCount = count;
      }

      if (bar) {
        bar.classList.toggle('is-hidden', count === 0 && !hasResultBanner);
      }

      if (summaryEl) {
        summaryEl.textContent = t('bulkSelectedCount', { n: count, count: count });
      }

      var mutateCheck = classifyBulkSelection(items, 'disable');
      var probeCheck = classifyBulkSelection(items, 'probe');
      var agyBlocked = mutateCheck.blockedAgyTargets.length > 0;

      for (var i = 0; i < MUTATING_BULK_BTNS.length; i++) {
        var btn = byId(MUTATING_BULK_BTNS[i]);
        if (btn) btn.disabled = count === 0 || agyBlocked;
      }

      var btnProbe = byId('btnBulkProbe');
      if (btnProbe) {
        btnProbe.disabled = count === 0 || !probeCheck.allowed;
      }

      if (agyNotice) {
        if (agyBlocked || probeCheck.agyReadOnlyNote) {
          agyNotice.classList.remove('is-hidden');
          agyNotice.textContent = t('bulkAgyBlockedMutate', { action: t('bulkAgyMutateList') })
            + ' ' + t('bulkAgyReadOnlyWarning');
        } else {
          agyNotice.classList.add('is-hidden');
          agyNotice.textContent = '';
        }
      }
    }

    function clearBulkCheckboxes() {
      var boxes = document.querySelectorAll('.bulk-account-chk');
      for (var i = 0; i < boxes.length; i++) {
        boxes[i].checked = false;
      }
    }

    function isBulkCheckboxVisible(chk, listId) {
      if (!chk) return false;
      var tabAccounts = byId('tabAccounts');
      var activeProv = (tabAccounts && typeof tabAccounts.getAttribute === 'function')
        ? (tabAccounts.getAttribute('data-active-provider') || '')
        : '';
      if (activeProv && activeProv !== 'all') {
        if (activeProv === 'claude' && listId !== 'listClaude') return false;
        if (activeProv === 'codex' && listId !== 'listCodex') return false;
        if (activeProv === 'grok' && listId !== 'listGrok') return false;
        if (activeProv === 'agy' || activeProv === 'muse') return false;
      }
      var cur = chk;
      while (cur) {
        if (cur.classList && typeof cur.classList.contains === 'function') {
          if (cur.classList.contains('accounts-filter-hidden') || cur.classList.contains('provider-filter-hidden')) {
            return false;
          }
        }
        if (cur.style && cur.style.display === 'none') return false;
        if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && cur.nodeType === 1) {
          try {
            if (window.getComputedStyle(cur).display === 'none') return false;
          } catch (_e) {}
        }
        if (cur === tabAccounts) break;
        cur = cur.parentNode || null;
      }
      return true;
    }

    function selectAllPoolCheckboxes() {
      var listIds = ['listClaude', 'listCodex', 'listGrok'];
      for (var i = 0; i < listIds.length; i++) {
        var listId = listIds[i];
        var listNode = byId(listId);
        if (!listNode) continue;
        var boxes = listNode.querySelectorAll('.bulk-account-chk');
        for (var j = 0; j < boxes.length; j++) {
          var chk = boxes[j];
          if (!isBulkCheckboxVisible(chk, listId)) continue;
          var target = chk.dataset ? chk.dataset.accountTarget : '';
          var name = (chk.dataset && chk.dataset.accountName) || target;
          var provider = (chk.dataset && chk.dataset.provider) || resolveProviderFallback(target);
          if (!target || provider === 'agy') continue;
          chk.checked = true;
          selectedBulkMap.set(target, { target: target, name: name, provider: provider });
        }
      }
      var resultBanner = byId('bulkResultBanner');
      if (resultBanner) {
        resultBanner.textContent = '';
        resultBanner.classList.add('is-hidden');
      }
      syncBulkToolbar();
    }

    function renderBulkConfirmModalContent() {
      if (!pendingBulkAction) return;
      var action = pendingBulkAction.action;
      var items = pendingBulkAction.items;
      var cls = pendingBulkAction.classification;

      var titleEl = byId('bulkConfirmTitle');
      if (titleEl) titleEl.textContent = t('bulkConfirmTitle');

      var summaryEl = byId('bulkConfirmSummary');
      if (summaryEl) {
        summaryEl.textContent = t('bulkConfirmBody', { action: bulkActionLabel(action), count: items.length });
      }

      var targetsEl = byId('bulkConfirmTargets');
      if (targetsEl) {
        targetsEl.textContent = '';
        for (var i = 0; i < items.length; i++) {
          var it = items[i];
          var badgeCls = it.provider === 'agy' ? 'badge badge-plan' : 'badge';
          targetsEl.appendChild(el('span', badgeCls, (it.name || it.target) + ' (' + it.provider + ')'));
        }
      }

      var agyWarnEl = byId('bulkConfirmAgyWarning');
      if (agyWarnEl) {
        if (cls && cls.agyReadOnlyNote) {
          agyWarnEl.textContent = t('bulkAgyReadOnlyWarning');
          agyWarnEl.classList.remove('is-hidden');
        } else {
          agyWarnEl.textContent = '';
          agyWarnEl.classList.add('is-hidden');
        }
      }

      var proceedBtn = byId('btnBulkConfirmProceed');
      if (proceedBtn) proceedBtn.textContent = t('bulkConfirmProceed');
      var cancelBtn = byId('btnBulkConfirmCancel');
      if (cancelBtn) cancelBtn.textContent = t('bulkConfirmCancel');
    }

    function openBulkConfirmModal(action) {
      var items = getSelectedItemsArray();
      if (items.length === 0) return;

      var cls = classifyBulkSelection(items, action);
      if (!cls.allowed) {
        var blockedMsg = t('bulkAgyBlockedMutate', { action: bulkActionLabel(action) });
        note('warn', blockedMsg);
        var agyNotice = byId('bulkAgyNotice');
        if (agyNotice) {
          agyNotice.textContent = blockedMsg;
          agyNotice.classList.remove('is-hidden');
        }
        return;
      }

      pendingBulkAction = {
        action: action,
        items: items,
        classification: cls,
      };

      renderBulkConfirmModalContent();

      var reasonWrap = byId('bulkConfirmReasonWrap');
      var reasonInput = byId('inBulkDrainReason');
      if (reasonInput) reasonInput.value = '';
      if (reasonWrap) {
        reasonWrap.classList.toggle('is-hidden', action !== 'drain');
      }

      openModal('modalBulkConfirm');
    }

    function renderBulkResultBanner(action, res) {
      var banner = byId('bulkResultBanner');
      if (!banner) return;
      banner.textContent = '';

      if (!res || !res.ok) {
        banner.classList.remove('is-hidden');
        banner.appendChild(el('div', 'badt', t('bulkActionError', { error: (res && res.error) || t('errUnknown') })));
        return;
      }

      banner.classList.remove('is-hidden');
      banner.appendChild(el('div', '', t('bulkActionDone', { action: bulkActionLabel(action), count: res.count || 0 })));

      if (Array.isArray(res.results) && res.results.length > 0) {
        var row = el('div', 'row');
        for (var i = 0; i < res.results.length; i++) {
          var r = res.results[i];
          var label = (r.name || r.target || '—');
          if (r.provider === 'agy' || r.readOnly === true || r.skippedLiveProbe === true) {
            label += ' [' + t('bulkResultAgySkipped') + ']';
          } else if (!r.ok && r.error) {
            label += ' [ERR: ' + r.error + ']';
          } else {
            label += ' [OK]';
          }
          row.appendChild(el('span', 'badge ' + (r.ok ? 'active' : 'error'), label));
        }
        banner.appendChild(row);
      }
    }

    function executeConfirmedBulkAction(btn) {
      if (!dashboardAuthed || !pendingBulkAction) return;
      var current = pendingBulkAction;
      var check = classifyBulkSelection(current.items, current.action);
      if (!check.allowed) {
        closeModal('modalBulkConfirm');
        pendingBulkAction = null;
        note('warn', t('bulkAgyBlockedMutate', { action: bulkActionLabel(current.action) }));
        return;
      }

      var opts = {};
      if (current.action === 'drain') {
        var reasonEl = byId('inBulkDrainReason');
        if (reasonEl && String(reasonEl.value || '').trim()) {
          opts.reason = String(reasonEl.value).trim();
        }
      }

      var payload = buildBulkActionPayload(current.items, current.action, opts);
      var hadAgy = check.agyTargets.length > 0;
      var act = current.action;
      var gen = pollGeneration;

      if (btn) btn.disabled = true;

      apiCall('/agent-lb/api/accounts/bulk', 'POST', payload)
        .then(function (res) {
          closeModal('modalBulkConfirm');
          pendingBulkAction = null;
          if (gen !== pollGeneration || !dashboardAuthed) return;
          if (!res || !res.ok) {
            renderBulkResultBanner(act, res);
            note('error', t('bulkActionError', { error: (res && res.error) || t('errUnknown') }));
            syncBulkToolbar();
            return;
          }
          renderBulkResultBanner(act, res);
          note('ok', t('bulkActionDone', { action: bulkActionLabel(act), count: res.count || 0 }));
          selectedBulkMap.clear();
          clearBulkCheckboxes();
          syncBulkToolbar();
          poll(true);
          if (hadAgy && typeof loadAgyAccounts === 'function') {
            loadAgyAccounts();
          }
        })
        .catch(function (err) {
          closeModal('modalBulkConfirm');
          pendingBulkAction = null;
          if (gen !== pollGeneration) return;
          var msg = err && err.message ? err.message : String(err);
          renderBulkResultBanner(act, { ok: false, error: msg });
          note('error', t('bulkActionError', { error: msg }));
          syncBulkToolbar();
        })
        .finally(function () {
          if (btn) btn.disabled = false;
        });
    }

    function stopAlertsAndBulk(clearDom) {
      if (alertsTimer) {
        clearInterval(alertsTimer);
        alertsTimer = null;
      }
      if (!clearDom) return;

      alertsActiveTab = false;
      alertsConfigSnapshot = null;
      lastAlertsPayload = null;
      draftWebhooks = [];
      smtpPassDirty = false;
      pendingBulkAction = null;
      selectedBulkMap.clear();
      if (typeof window !== 'undefined') {
        window.__bulkSelectedTargets = selectedBulkMap;
      }

      // Explicitly wipe all secret/password inputs before clearing containers
      var passEl = byId('inAlertsSmtpPass');
      if (passEl) {
        passEl.value = '';
        passEl.placeholder = '';
      }
      var secretInputs = document.querySelectorAll('.webhook-secret-input');
      for (var i = 0; i < secretInputs.length; i++) {
        secretInputs[i].value = '';
        secretInputs[i].placeholder = '';
      }
      [
        'inAlertsSmtpTo',
        'inAlertsSmtpHost',
        'inAlertsSmtpPort',
        'inAlertsSmtpFrom',
        'inAlertsSmtpUser',
        'inAlertsCooldown',
        'inAlertsEvalInterval',
        'inBulkDrainReason',
      ].forEach(function (id) {
        var inp = byId(id);
        if (inp) inp.value = '';
      });

      [
        'alertsActiveList',
        'alertsHealthyList',
        'alertsHealthySummaryText',
        'alertsWebhooksList',
        'alertsTestResults',
        'alertsConfigErrors',
        'alertsEvaluatedAt',
        'tabBadgeAlerts',
        'bulkResultBanner',
        'bulkAgyNotice',
        'bulkConfirmTargets',
        'bulkConfirmSummary',
        'bulkConfirmAgyWarning',
      ].forEach(function (id) {
        var node = byId(id);
        if (node) node.textContent = '';
      });

      var healthyDetailsEl = byId('alertsHealthyDetails');
      if (healthyDetailsEl) {
        healthyDetailsEl.open = false;
        healthyDetailsEl.classList.add('is-hidden');
      }

      [
        'tabBadgeAlerts',
        'alertsConfigErrors',
        'alertsTestResults',
        'bulkActionsBar',
        'bulkAgyNotice',
        'bulkResultBanner',
        'bulkConfirmAgyWarning',
        'bulkConfirmReasonWrap',
      ].forEach(function (id) {
        var node = byId(id);
        if (node) node.classList.add('is-hidden');
      });

      clearBulkCheckboxes();
      closeModal('modalBulkConfirm');
      syncBulkToolbar();
    }

    function bindEvents() {
      var passEl = byId('inAlertsSmtpPass');
      if (passEl) {
        passEl.addEventListener('input', function () {
          smtpPassDirty = true;
        });
      }

      var btnRefresh = byId('btnAlertsRefresh');
      if (btnRefresh) {
        btnRefresh.addEventListener('click', function () {
          loadAlertsCenter();
        });
      }

      var btnSave = byId('btnAlertsSaveConfig');
      if (btnSave) {
        btnSave.addEventListener('click', function () {
          saveAlertsConfig(btnSave);
        });
      }

      var btnAddWh = byId('btnAlertsAddWebhook');
      if (btnAddWh) {
        btnAddWh.addEventListener('click', function () {
          draftWebhooks.push({
            id: 'webhook-' + (draftWebhooks.length + 1),
            name: '',
            enabled: true,
            url: '',
            minSeverity: 'warning',
            timeoutMs: '',
            secret: '',
            _hasSecret: false,
            _origSecret: '',
            _secretDirty: false,
            _origHeaders: null,
          });
          renderWebhooksList();
        });
      }

      var btnTestAll = byId('btnAlertsTestAll');
      if (btnTestAll) {
        btnTestAll.addEventListener('click', function () {
          runAlertTest('all', null, btnTestAll);
        });
      }

      var btnTestSmtp = byId('btnAlertsTestSmtp');
      if (btnTestSmtp) {
        btnTestSmtp.addEventListener('click', function () {
          runAlertTest('smtp', null, btnTestSmtp);
        });
      }

      var btnSelectAll = byId('btnBulkSelectAll');
      if (btnSelectAll) {
        btnSelectAll.addEventListener('click', function () {
          selectAllPoolCheckboxes();
        });
      }

      var btnClear = byId('btnBulkClear');
      if (btnClear) {
        btnClear.addEventListener('click', function () {
          selectedBulkMap.clear();
          clearBulkCheckboxes();
          var banner = byId('bulkResultBanner');
          if (banner) {
            banner.textContent = '';
            banner.classList.add('is-hidden');
          }
          syncBulkToolbar();
        });
      }

      var actionButtons = [
        { id: 'btnBulkEnable', action: 'enable' },
        { id: 'btnBulkDisable', action: 'disable' },
        { id: 'btnBulkDrain', action: 'drain' },
        { id: 'btnBulkUndrain', action: 'undrain' },
        { id: 'btnBulkResetCb', action: 'reset-cb' },
        { id: 'btnBulkProbe', action: 'probe' },
      ];
      actionButtons.forEach(function (cfg) {
        var b = byId(cfg.id);
        if (b) {
          b.addEventListener('click', function () {
            openBulkConfirmModal(cfg.action);
          });
        }
      });

      var btnConfirmProceed = byId('btnBulkConfirmProceed');
      if (btnConfirmProceed) {
        btnConfirmProceed.addEventListener('click', function () {
          executeConfirmedBulkAction(btnConfirmProceed);
        });
      }

      ['btnBulkConfirmCancel', 'btnCloseBulkConfirm'].forEach(function (id) {
        var b = byId(id);
        if (b) {
          b.addEventListener('click', function () {
            pendingBulkAction = null;
            closeModal('modalBulkConfirm', { skipOnClose: true });
          });
        }
      });

      if (typeof registerModalDismissHandler === 'function') {
        registerModalDismissHandler('modalBulkConfirm', function () {
          pendingBulkAction = null;
          closeModal('modalBulkConfirm', { skipOnClose: true });
        });
      }
    }

    bindEvents();
    syncBulkToolbar();

    if (typeof registerDashboardHook === 'function') {
      registerDashboardHook('logout', function () {
        stopAlertsAndBulk(true);
      });
      registerDashboardHook('authed', function () {
        syncBulkToolbar();
        refreshAlertsBadge();
        startAlertsPolling();
        if (alertsActiveTab) {
          loadAlertsCenter();
        }
      });
      registerDashboardHook('langChange', function () {
        syncBulkToolbar();
        var whListEl = byId('alertsWebhooksList');
        if (dashboardAuthed || (whListEl && whListEl.childNodes.length > 0)) {
          renderWebhooksList();
        }
        if (lastAlertsPayload) {
          renderAlertsList(lastAlertsPayload);
        }
        if (pendingBulkAction) {
          var modalEl = byId('modalBulkConfirm');
          if (modalEl && !modalEl.classList.contains('is-hidden')) {
            renderBulkConfirmModalContent();
          }
        }
      });
      registerDashboardHook('visibility', function (info) {
        if (info && info.hidden) {
          stopAlertsAndBulk(false);
        } else if (dashboardAuthed) {
          refreshAlertsBadge();
          startAlertsPolling();
        }
      });
      registerDashboardHook('tabChange', function (info) {
        var nextTab = typeof info === 'string'
          ? info
          : (info && (info.nextTab || info.tab || info.tabId)) || '';
        alertsActiveTab = nextTab === 'tabAlerts';
        if (alertsActiveTab && dashboardAuthed) {
          loadAlertsCenter();
        }
      });
      registerDashboardHook('bulkSelection', function (payload) {
        if (!payload || !payload.target) return;
        var target = String(payload.target).trim();
        if (!target) return;
        if (payload.checked) {
          selectedBulkMap.set(target, {
            target: target,
            name: payload.name || target,
            provider: String(payload.provider || resolveProviderFallback(target)).toLowerCase(),
          });
          var banner = byId('bulkResultBanner');
          if (banner) {
            banner.textContent = '';
            banner.classList.add('is-hidden');
          }
        } else {
          selectedBulkMap.delete(target);
        }
        syncBulkToolbar();
      });
    }

    return {
      loadAlertsCenter: loadAlertsCenter,
      stopAlertsAndBulk: stopAlertsAndBulk,
      syncBulkToolbar: syncBulkToolbar,
    };
  })();

  function loadAlertsCenter() {
    return alertsAndBulkModule.loadAlertsCenter();
  }

  function stopAlertsAndBulk(clearDom) {
    return alertsAndBulkModule.stopAlertsAndBulk(clearDom);
  }

  function syncBulkToolbar() {
    return alertsAndBulkModule.syncBulkToolbar();
  }
