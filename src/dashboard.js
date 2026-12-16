// The status dashboard: a single self-contained HTML page served at
// GET /agent-lb/dashboard, rendering /agent-lb/status for humans.
//
// The page itself contains NO data — it is a static asset whose script fetches
// /agent-lb/status (same origin) using an HttpOnly session cookie and re-renders
// every few seconds. That split is what lets the asset be served without auth
// while every byte of actual status stays behind the server auth gate; a 401
// brings the login prompt back.
//
// Self-contained on purpose: no external scripts, styles, or fonts, so the
// page works on air-gapped deployments and adds no third-party surface. All
// rendering uses textContent — status fields (account names, client names) are
// operator/OAuth-derived, but they still never reach innerHTML.
//
// CSS, HTML shell, and browser JS modules live in src/dashboard/ and are
// assembled deterministically once at module load with zero build step.

import { ACCOUNT_DETAILS_CSS, ACCOUNT_DETAILS_HTML, installAccountDetails } from "./dashboard-account-details.js";
import {
  computeChartScale,
  buildSvgPolylinePoints,
  buildSvgAreaPath,
  buildSvgBarRects,
  formatChartAxisTime,
  computeAnalyticsBreakdownRows,
  buildInspectorQueryString,
  matchesClientInspectorFilter,
  summarizeInspectorEvent,
  reorderArrayItem,
  isAgyModelPattern,
  validateRouteDraft,
  detectRouteConflicts,
  validateFallbackPolicyDraft,
  validateKeyPolicyDraft,
  classifyBulkSelection,
  buildBulkActionPayload,
} from "./dashboard-analytics.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { UNAVAILABLE_TEXT } from "./status-renderer.js";

export function renderDashboardHtml() {
  return PAGE;
}

/**
 * Content-Security-Policy for the dashboard, sent by the server with the page.
 *
 * The policy is the backstop for a script that should never run there: nothing
 * loads from anywhere (`default-src 'none'`), the one inline script is admitted
 * by its SHA-256 hash rather than by `'unsafe-inline'` — the page is static, so
 * the hash is stable — and the only network the script may touch is this
 * origin, for status and switch. Styles need `'unsafe-inline'` because the
 * layout uses `style=` attributes, which hashes do not cover; CSSOM writes
 * (`el.style.width = …`) are not governed by CSP at all. `frame-ancestors
 * 'none'` keeps the page out of another site's iframe, where a click on
 * "switch" could be overlaid.
 */
export function dashboardCsp(html = PAGE) {
  const script = html.slice(
    html.indexOf("<script>") + 8,
    html.indexOf("</script>"),
  );
  const hash = createHash("sha256").update(script, "utf8").digest("base64");
  return [
    "default-src 'none'",
    `script-src 'sha256-${hash}'`,
    "style-src 'unsafe-inline'",
    "img-src data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

// The page's pure logic lives here, not in the script string: these functions
// close over nothing and touch no DOM, so they are serialized into the page
// with toString() below AND exported for the test suite. One implementation,
// tested and served — a test against the string would only be a source grep.

// Model-scoped weekly buckets, one row per family upstream actually metered.
// `scopedWeekly` is learned from the usage payload's `limits` array, so it is
// the complete list when present; the two dedicated fields are the fallback for
// a payload that reported `seven_day_sonnet` without a `limits` array.
export function scopedWeeklyRows(quota) {
  var q = quota || {};
  var scoped = q.scopedWeekly || {};
  var rows = [];
  Object.keys(scoped).forEach(function (family) {
    var b = scoped[family] || {};
    rows.push({
      family: family,
      label: family.charAt(0).toUpperCase() + family.slice(1),
      utilization: b.utilization,
      resetAt: b.resetAt,
    });
  });
  [
    {
      family: "fable",
      label: "Fable",
      u: q.unified7dFable,
      r: q.unified7dFableReset,
    },
    {
      family: "sonnet",
      label: "Sonnet",
      u: q.unified7dSonnet,
      r: q.unified7dSonnetReset,
    },
  ].forEach(function (f) {
    if (Object.prototype.hasOwnProperty.call(scoped, f.family) || f.u == null)
      return;
    rows.push({
      family: f.family,
      label: f.label,
      utilization: f.u,
      resetAt: f.r,
    });
  });
  rows.sort(function (a, b) {
    return a.family < b.family ? -1 : a.family > b.family ? 1 : 0;
  });
  return rows;
}

// What an account has spent, cache included. `totalInputTokens` counts uncached
// input only, which on Claude Code traffic is ~0.05% of the input side — a
// total without the cache fields understates the account by orders of magnitude.
export function accountTokens(usage) {
  var u = usage || {};
  return (
    (u.totalInputTokens || 0) +
    (u.totalOutputTokens || 0) +
    (u.totalCacheReadTokens || 0) +
    (u.totalCacheCreationTokens || 0)
  );
}

// One row per session, from `sessions.items` (proxy.sessionDetail). The token
// columns are #192's numbers — what each response actually reported, cache
// included — summed across the weekly buckets the session touched. `pins` is a
// bucket→account map rather than one index, because a session spending two
// model families is served by two accounts at the same time.
export function sessionRows(sessions) {
  var items = (sessions && sessions.items) || [];
  return items.map(function (s) {
    var buckets = s.tokens || {};
    var row = {
      id: s.id,
      client: s.client || "",
      project: (s.dimensions || {}).project || "",
      active: !!s.active,
      requests: s.requests || 0,
      starved: s.starved || 0,
      cacheRead: 0,
      cacheCreation: 0,
      input: 0,
      output: 0,
      context: 0,
      accounts: Object.keys(s.pins || {})
        .map(function (b) {
          return s.pins[b];
        })
        .join(", "),
      lastSeen: s.lastSeen || 0,
    };
    Object.keys(buckets).forEach(function (b) {
      var t = buckets[b] || {};
      row.cacheRead += t.cacheRead || 0;
      row.cacheCreation += t.cacheCreation || 0;
      row.input += t.input || 0;
      row.output += t.output || 0;
      row.context += t.context || 0;
    });
    row.total = row.cacheRead + row.cacheCreation + row.input + row.output;
    return row;
  });
}

export function filterSessionRows(rows, filters) {
  var f = filters || {};
  return (rows || []).filter(function (r) {
    if (f.project && r.project !== f.project) return false;
    if (f.client && r.client !== f.client) return false;
    return true;
  });
}

// Text sorts alphabetically, numbers numerically. A missing value sorts as
// empty/zero rather than dropping the row.
export function sortRows(rows, key, dir) {
  var sign = dir === "asc" ? 1 : -1;
  return (rows || []).slice().sort(function (a, b) {
    var x = a[key],
      y = b[key];
    if (typeof x === "string" || typeof y === "string") {
      return (
        sign *
        String(x == null ? "" : x).localeCompare(String(y == null ? "" : y))
      );
    }
    return sign * ((x || 0) - (y || 0));
  });
}

export function uniqSorted(values) {
  var seen = Object.create(null);
  (values || []).forEach(function (v) {
    if (v) seen[v] = true;
  });
  return Object.keys(seen).sort();
}

// The request the switch button sends: POST /agent-lb/switch with the same
// key the status poll uses. Pure, so the test suite can send exactly this
// through a real proxy and prove the same-origin CSRF gate lets the page in.
export function switchRequest(name, key) {
  const headers = { "content-type": "application/json" };
  if (key) headers["x-api-key"] = key;
  return {
    url: "/agent-lb/switch",
    init: {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify({ account: name }),
    },
  };
}

// What to tell the operator afterwards. The endpoint answers `ok` for the choice
// being recorded and `eligible` for whether traffic will actually follow it —
// two different things, and a bare "done" would be a lie for a spent target.
export function switchOutcome(res) {
  if (!res || !res.ok)
    return {
      kind: "error",
      text: "switch failed" + (res && res.error ? ": " + res.error : ""),
    };
  if (res.eligible === false)
    return {
      kind: "warn",
      text:
        "switched to " +
        res.account +
        ", but rotation will not use it" +
        (res.reason ? ": " + res.reason : ""),
    };
  return { kind: "ok", text: "switched to " + res.account };
}

// One row per route the server reports — each model family the fleet meters
// separately, autocreated or configured — plus a trailing row for everything
// else, which goes to the current account. `target` is the server's own answer
// to "where does a request for this family land right now", so the page does
// not re-derive routing from quota bars; the eligible split says why a family
// is where it is.
export function routeRows(status) {
  var s = status || {};
  var blockedModels = s.blockedModels || [];
  var rows = (s.routes || []).map(function (r) {
    var accounts = r.accounts || [];
    var name = r.name || "";
    var match = r.match || [];
    var target = r.target || null;
    var pinned = r.pinned || null;
    return {
      kind: "route",
      name: name,
      label: name.charAt(0).toUpperCase() + name.slice(1),
      match: match.join(", "),
      target: target,
      pinned: pinned,
      // A pin the server is not honouring (its account cannot serve the
      // family right now): routing went elsewhere, and the row must say so
      // rather than let "pinned" read as "this is the pin".
      pinMismatch: !!pinned && pinned !== target,
      // The blocklist answers 400 before selection, so a route whose every
      // glob is blocked has a target no request will reach. A literal glob
      // comparison covers the common case; the server's overlap logic is not
      // shipped to the page.
      blocked:
        match.length > 0 &&
        match.every(function (g) {
          return blockedModels.indexOf(g) !== -1;
        }),
      autocreated: !!r.autocreated,
      eligible: accounts
        .filter(function (a) {
          return a.eligible;
        })
        .map(function (a) {
          return a.name;
        }),
      ineligible: accounts
        .filter(function (a) {
          return !a.eligible;
        })
        .map(function (a) {
          return a.name;
        }),
    };
  });
  if (rows.length) {
    // The default row is the server's answer too (`defaultTarget`), not an
    // assumption that unrouted traffic lands on the current account: a
    // blocked or outranked current account is skipped by the next request.
    var current = s.currentAccount || null;
    var cur = (s.accounts || []).filter(function (a) {
      return a.name === current;
    })[0];
    rows.push({
      kind: "default",
      name: "",
      label: "Everything else",
      match: "",
      target: s.defaultTarget || current,
      current: current,
      currentUnavailable: (cur && cur.unavailable) || null,
      pinned: null,
      pinMismatch: false,
      blocked: false,
      autocreated: false,
      eligible: [],
      ineligible: [],
    });
  }
  return rows;
}

// Consecutive client requests that ended with nothing usable. Claude Code has
// its own retry loop, so two or three in a row are ordinary during a seconds-long
// upstream wobble; five with no success in between is past any blip and past the
// client's own budget. No age floor is needed — unlike a token-based guess, a
// streak of five is true of no healthy session at any age, so a floor would only
// delay a true positive.
export var STARVED_MIN = 5;
// The failure that makes this fire is usually fleet-wide, so every active
// session starves at once. Naming all of them would bury the dashboard at the
// moment it matters most; the count carries the scale, three names carry enough
// to go and ask someone.
export var STARVED_LIST_MAX = 3;

/**
 * What is wrong right now, worst first, or an empty list. Only states that are
 * actionable and not ordinary operation: a spent weekly bucket, a rate-limit
 * back-off and an upstream refusal are rotation and back-off working, and
 * saying so every day would teach the reader to ignore the banner on the day it
 * matters.
 */
export function problems(status) {
  var s = status || {};
  var out = [];

  // Named when proxy.sessionDetail is on; otherwise the aggregate still says
  // that something is starving, which is the half that must not be opt-in.
  // When nothing can serve, every session starves and "it is failing" sends the
  // operator hunting for a broken token. Say which, if the fleet agrees on why.
  var accounts = s.accounts || [];
  var stalled = accounts.filter(function (a) {
    return a.unavailable === "quota" || a.unavailable === "throttled";
  });
  var reasons = {};
  stalled.forEach(function (a) {
    reasons[a.unavailable] = true;
  });
  var why =
    accounts.length && stalled.length === accounts.length
      ? " — every account is " +
        (reasons.quota && reasons.throttled
          ? "over its quota threshold or in a rate-limit hold"
          : reasons.quota
            ? "over its quota threshold"
            : "in a rate-limit hold") +
        "."
      : " — it is failing, not idle.";

  var sessions = s.sessions || {};
  var named = (sessions.items ? sessionRows(sessions) : [])
    .filter(function (r) {
      return r.active && r.starved >= STARVED_MIN;
    })
    .sort(function (a, b) {
      return b.starved - a.starved;
    });
  named.slice(0, STARVED_LIST_MAX).forEach(function (r) {
    out.push({
      severity: "bad",
      kind: "starved-session",
      text:
        (r.client ? r.client + "'s session " : "Session ") +
        String(r.id || "").slice(0, 8) +
        " has had " +
        r.starved +
        " requests in a row come back with nothing" +
        (r.project ? " (" + r.project + ")" : "") +
        why,
    });
  });
  if (named.length > STARVED_LIST_MAX) {
    out.push({
      severity: "bad",
      kind: "starved-more",
      text:
        "and " +
        (named.length - STARVED_LIST_MAX) +
        " more sessions are getting nothing back.",
    });
  }
  if (!named.length && (sessions.starvedMax || 0) >= STARVED_MIN) {
    out.push({
      severity: "bad",
      kind: "starved-session",
      text:
        "A session has had " +
        sessions.starvedMax +
        " requests in a row come back with nothing." +
        " Turn on proxy.sessionDetail to see which.",
    });
  }

  // Only the states that do not clear themselves or require human attention.
  // `entitlement` is a short cooldown and `upstream-rejected` indicates a spent
  // shared bucket — both expire on their own. `identity-verification` requires
  // human action in the browser, and `error` needs re-login.
  var ATTENTION = {
    error: "needs a re-login",
    disabled: "is disabled",
    "identity-verification": "requires identity verification in browser",
  };
  (s.accounts || []).forEach(function (a) {
    var why = ATTENTION[a.unavailable];
    if (why)
      out.push({
        severity: "warn",
        kind: "account",
        text: "Account " + a.name + " " + why + ".",
        accountName: a.name,
        reason: a.unavailable,
        type: a.type,
        provider: a.provider || "anthropic",
        deadRefreshToken: !!a.deadRefreshToken,
        priority: a.priority || 0,
      });
  });

  // Deliberately no spend line. `usedMinor` is month-to-date overage, so on a
  // fleet that has overage switched on it is non-zero for most of the month —
  // an always-lit banner, which is the thing this is trying not to be. The
  // account card and `agentlb status` both carry it, with the amount.

  return out;
}

export function stationCanUseAgylb(station, now = Date.now()) {
  return !!station && station.allowCredentialRelay === true &&
    !station.allowedModels?.length && !station.allowedProviders?.length &&
    !station.maxDailyTokens && !station.maxMonthlyTokens &&
    !station.maxDailyUsd && !station.maxMonthlyUsd &&
    !station.maxRpm && !station.maxConcurrentStreams &&
    !station.routingPolicy &&
    (!station.expiresAt || Date.parse(station.expiresAt) > now);
}

// Commands contain no credential; the shell reads it directly from the user.
export function workstationSetupCommand(origin, script, platform = "bash", withAgylb = false) {
  function quote(value) { return "'" + value.replace(/'/g, "'\\''") + "'"; }
  if (platform === "ps") {
    function psQuote(value) { return "'" + value.replace(/'/g, "''") + "'"; }
    return '& { $previousKey = $env:AGENT_LB_API_KEY; try { $existing = $previousKey; if (-not $existing) { foreach ($n in @(\'AGENT_LB_API_KEY\',\'CODEX_LB_API_KEY\',\'CLAUDE_LB_API_KEY\',\'ANTHROPIC_API_KEY\')) { $v = [Environment]::GetEnvironmentVariable($n,\'User\'); if ($v) { $existing = $v; break } } }; if ($existing -and $existing -notmatch \'^<.*>$\') { $m = if ($existing.Length -gt 9) { $existing.Substring(0,5) + \'...\' + $existing.Substring($existing.Length-4) } else { \'****\' }; $secret = Read-Host "Wykryto klucz ($m) - Enter aby zachowac lub wklej nowy" -AsSecureString; $entered = [System.Net.NetworkCredential]::new("", $secret).Password.Trim(); $env:AGENT_LB_API_KEY = if ($entered) { $entered } else { $existing } } else { $secret = Read-Host "Klucz stacji" -AsSecureString; $env:AGENT_LB_API_KEY = [System.Net.NetworkCredential]::new("", $secret).Password.Trim() }; & ([scriptblock]::Create((irm ' + psQuote(origin + script) + '))) -Url ' + psQuote(origin) + (withAgylb ? " -WithAgylb" : "") + ' } finally { $env:AGENT_LB_API_KEY = $previousKey } }';
  }
  var runner = platform === "node" ? "node -" : "bash -s --";
  var inner =
    'set -o pipefail; _k="${AGENT_LB_API_KEY:-}"; ' +
    'if [ -z "$_k" ]; then for _f in "$HOME/.config/agent-lb.env" "$HOME/.config/claude-lb.env"; do ' +
    '[ -f "$_f" ] && [ ! -L "$_f" ] && [ -r "$_f" ] || continue; ' +
    '_k="$(sed -n -e "s/^export AGENT_LB_API_KEY=//p" -e "s/^export CODEX_LB_API_KEY=//p" -e "s/^export ANTHROPIC_API_KEY=//p" "$_f" | head -1 | sed -e "s/^\'//" -e "s/\'$//" -e \'s/^"//\' -e \'s/"$//\')"; ' +
    '[ -n "$_k" ] && break; done; fi; ' +
    'case "$_k" in \\<*\\>) _k="" ;; esac; ' +
    'if [ -n "$_k" ]; then ' +
    'if [ ${#_k} -gt 9 ]; then _m="${_k:0:5}...${_k: -4}"; else _m="****"; fi; ' +
    'read -rsp "Wykryto klucz ($_m) — Enter aby zachowac lub wklej nowy: " _n < /dev/tty || exit 1; ' +
    'AGENT_LB_API_KEY="${_n:-$_k}"; ' +
    'else read -rsp "Klucz stacji: " AGENT_LB_API_KEY < /dev/tty || exit 1; fi; ' +
    'printf "\\n"; export AGENT_LB_API_KEY; curl -fsSL ' + quote(origin + script) + " | " + runner + " --url " + quote(origin) + (withAgylb ? " --with-agylb" : "");
  return "bash -c " + quote(inner);
}

const SHARED_HELPERS = [
  stationCanUseAgylb,
  workstationSetupCommand,
  scopedWeeklyRows,
  accountTokens,
  sessionRows,
  filterSessionRows,
  sortRows,
  uniqSorted,
  switchRequest,
  switchOutcome,
  routeRows,
  problems,
  computeChartScale,
  buildSvgPolylinePoints,
  buildSvgAreaPath,
  buildSvgBarRects,
  formatChartAxisTime,
  computeAnalyticsBreakdownRows,
  buildInspectorQueryString,
  matchesClientInspectorFilter,
  summarizeInspectorEvent,
  reorderArrayItem,
  isAgyModelPattern,
  validateRouteDraft,
  detectRouteConflicts,
  validateFallbackPolicyDraft,
  validateKeyPolicyDraft,
  classifyBulkSelection,
  buildBulkActionPayload,
]
  .map((fn) => fn.toString())
  .join("\n\n");

// The threshold rides along: `problems` closes over it, so a page without it
// would ReferenceError on first render.
const SHARED_CONSTS = `var STARVED_MIN = ${STARVED_MIN};\nvar STARVED_LIST_MAX = ${STARVED_LIST_MAX};`;

const CLIENT_FILES = [
  "01-i18n.js",
  "02-accounts-ui.js",
  "03-auth-and-actions.js",
  "04-agy.js",
  "05-usage-and-chat.js",
  "06-inspector.js",
  "07-analytics.js",
  "08-routing-editor.js",
  "09-alerts-and-bulk.js",
  "09b-muse.js",
  "10-router-and-boot.js",
];

function readDashboardAsset(relativePath) {
  return readFileSync(new URL(`./dashboard/${relativePath}`, import.meta.url), "utf8");
}

function indentBlock(text) {
  return text
    .split("\n")
    .map((line) => (line ? `  ${line}` : line))
    .join("\n");
}

function buildDashboardHtml() {
  const styles = readDashboardAsset("styles.css").replace(
    "/*__ACCOUNT_DETAILS_CSS__*/",
    () => ACCOUNT_DETAILS_CSS,
  );
  const preamble = [
    "  'use strict';",
    `  var UNAVAILABLE_TEXT = ${JSON.stringify(UNAVAILABLE_TEXT)};`,
    indentBlock(SHARED_CONSTS),
    indentBlock(SHARED_HELPERS),
    indentBlock(installAccountDetails.toString()),
  ].join("\n\n");
  const clientParts = CLIENT_FILES.map((file) => readDashboardAsset(`client/${file}`).trimEnd());
  const script = [
    "",
    "(function () {",
    preamble,
    ...clientParts,
    "})();",
    "",
  ].join("\n");
  return readDashboardAsset("template.html")
    .replace("/*__DASHBOARD_STYLES__*/", () => styles.trimEnd())
    .replace("<!--__ACCOUNT_DETAILS_HTML__-->", () => ACCOUNT_DETAILS_HTML)
    .replace("/*__DASHBOARD_SCRIPT__*/", () => script);
}

const PAGE = buildDashboardHtml();
