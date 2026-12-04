import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import * as dashboard from "../src/dashboard.js";

const ROOT = new URL("..", import.meta.url).pathname;

const EXPECTED_ASSETS = [
  "src/dashboard/styles.css",
  "src/dashboard/template.html",
  "src/dashboard/client/01-i18n.js",
  "src/dashboard/client/02-accounts-ui.js",
  "src/dashboard/client/03-auth-and-actions.js",
  "src/dashboard/client/04-agy.js",
  "src/dashboard/client/05-usage-and-chat.js",
  "src/dashboard/client/06-inspector.js",
  "src/dashboard/client/07-analytics.js",
  "src/dashboard/client/08-routing-editor.js",
  "src/dashboard/client/09-alerts-and-bulk.js",
  "src/dashboard/client/10-router-and-boot.js",
];

const STRICT_DOM_CLIENT_FILES = [
  "src/dashboard/client/02-accounts-ui.js",
  "src/dashboard/client/03-auth-and-actions.js",
  "src/dashboard/client/04-agy.js",
  "src/dashboard/client/05-usage-and-chat.js",
  "src/dashboard/client/06-inspector.js",
  "src/dashboard/client/07-analytics.js",
  "src/dashboard/client/08-routing-editor.js",
  "src/dashboard/client/09-alerts-and-bulk.js",
  "src/dashboard/client/10-router-and-boot.js",
];

const EXPECTED_FUNCTION_EXPORTS = [
  "renderDashboardHtml",
  "dashboardCsp",
  "scopedWeeklyRows",
  "accountTokens",
  "sessionRows",
  "filterSessionRows",
  "sortRows",
  "uniqSorted",
  "switchRequest",
  "switchOutcome",
  "routeRows",
  "problems",
  "stationCanUseAgylb",
  "workstationSetupCommand",
];

const EXPECTED_ANALYTICS_HELPERS = [
  "computeChartScale",
  "buildSvgPolylinePoints",
  "buildSvgAreaPath",
  "buildSvgBarRects",
  "formatChartAxisTime",
  "computeAnalyticsBreakdownRows",
  "buildInspectorQueryString",
  "matchesClientInspectorFilter",
  "summarizeInspectorEvent",
  "reorderArrayItem",
  "isAgyModelPattern",
  "validateRouteDraft",
  "detectRouteConflicts",
  "validateFallbackPolicyDraft",
  "validateKeyPolicyDraft",
  "classifyBulkSelection",
  "buildBulkActionPayload",
];

function extractSingleScript(html) {
  const openMatches = html.match(/<script>/g) || [];
  const closeMatches = html.match(/<\/script>/g) || [];
  assert.equal(openMatches.length, 1, "expected exactly one <script> tag");
  assert.equal(closeMatches.length, 1, "expected exactly one </script> tag");
  const start = html.indexOf("<script>") + 8;
  const end = html.indexOf("</script>");
  assert.ok(end > start, "expected non-empty <script> payload");
  return html.slice(start, end);
}

function extractBalancedDivById(html, id) {
  const marker = `id="${id}"`;
  const idIdx = html.indexOf(marker);
  assert.ok(idIdx >= 0, `expected element ${marker} in template.html`);
  const start = html.lastIndexOf("<div", idIdx);
  assert.ok(start >= 0, `expected opening <div for ${marker}`);
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = start;
  let depth = 0;
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    if (match[0].startsWith("</")) {
      depth--;
      if (depth === 0) {
        return html.slice(start, tagRe.lastIndex);
      }
    } else {
      depth++;
    }
  }
  assert.fail(`unclosed <div id="${id}"> block in template.html`);
}

test("modular dashboard source files exist under src/dashboard/ (01..10) and legacy 06-router-and-boot.js is removed", () => {
  for (const rel of EXPECTED_ASSETS) {
    const abs = path.join(ROOT, rel);
    assert.equal(fs.existsSync(abs), true, `missing expected asset: ${rel}`);
    assert.ok(fs.statSync(abs).size > 0, `expected non-empty asset: ${rel}`);
  }
  assert.equal(
    fs.existsSync(path.join(ROOT, "src/dashboard/client/06-router-and-boot.js")),
    false,
    "legacy src/dashboard/client/06-router-and-boot.js must be removed after rename to 10-router-and-boot.js",
  );
});

test("renderDashboardHtml returns deterministic cached self-contained HTML with valid script and all 17 analytics helpers", () => {
  const first = dashboard.renderDashboardHtml();
  const second = dashboard.renderDashboardHtml();
  assert.equal(first, second, "renderDashboardHtml() should return cached HTML");

  for (const placeholder of [
    "/*__DASHBOARD_STYLES__*/",
    "/*__ACCOUNT_DETAILS_CSS__*/",
    "<!--__ACCOUNT_DETAILS_HTML__-->",
    "/*__DASHBOARD_SCRIPT__*/",
  ]) {
    assert.equal(first.includes(placeholder), false, `unresolved placeholder: ${placeholder}`);
  }

  assert.doesNotMatch(first, /<script\s+src=/i, "must not load external scripts");
  assert.doesNotMatch(first, /<link[^>]+rel=["']stylesheet["'][^>]+href=["']https?:/i, "must not load external stylesheets");

  const script = extractSingleScript(first);
  assert.doesNotThrow(() => new vm.Script(script), "assembled client script must compile cleanly");

  for (const helperName of EXPECTED_ANALYTICS_HELPERS) {
    assert.ok(
      script.includes(`function ${helperName}(`),
      `expected serialized dashboard-analytics helper in assembled script: ${helperName}`,
    );
  }

  // Proves function replacers were used during assembly (literal "$&" was not mangled into the marker)
  assert.ok(
    script.includes('keeps "$&" and friends in a value literal'),
    "template assembly must preserve literal $& patterns via function replacers",
  );
  assert.equal(
    script.includes("/*__DASHBOARD_SCRIPT__*/"),
    false,
    "marker text must not appear inside assembled script",
  );
});

test("dashboardCsp hashes exact assembled <script> payload with strict directives and zero unsafe-inline scripts", () => {
  const html = dashboard.renderDashboardHtml();
  const script = extractSingleScript(html);
  const expectedHash = createHash("sha256").update(script, "utf8").digest("base64");
  const csp = dashboard.dashboardCsp();
  const directives = csp.split(";").map((d) => d.trim());

  assert.ok(csp.startsWith("default-src 'none'"), "CSP must start with default-src 'none'");
  assert.ok(directives.includes("form-action 'none'"), "CSP must include form-action 'none'");
  assert.ok(directives.includes("frame-ancestors 'none'"), "CSP must include frame-ancestors 'none'");
  const scriptSrc = directives.find((d) => d.startsWith("script-src "));
  assert.ok(scriptSrc, "CSP must declare script-src");
  assert.equal(scriptSrc, `script-src 'sha256-${expectedHash}'`);
  assert.equal(scriptSrc.includes("'unsafe-inline'"), false, "script-src must not allow unsafe-inline");
});

test("src/dashboard.js preserves all 14 named ESM function exports", () => {
  for (const name of EXPECTED_FUNCTION_EXPORTS) {
    assert.equal(typeof dashboard[name], "function", `missing or non-function export: ${name}`);
  }
});

test("I18N dictionary enforces 100% PL/EN key parity with non-empty strings", () => {
  const i18nSource = fs.readFileSync(path.join(ROOT, "src/dashboard/client/01-i18n.js"), "utf8");
  const sandbox = {
    document: {
      documentElement: {
        setAttribute() {},
        lang: "",
      },
      querySelectorAll() { return []; },
      getElementById() { return null; },
    },
    localStorage: {
      getItem() { return null; },
      setItem() {},
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${i18nSource}\nthis.__I18N = I18N;`, sandbox);

  const I18N = sandbox.__I18N;
  assert.ok(I18N && I18N.pl && I18N.en, "I18N must define pl and en dictionaries");

  const plKeys = Object.keys(I18N.pl).sort();
  const enKeys = Object.keys(I18N.en).sort();
  assert.deepEqual(plKeys, enKeys, "PL and EN I18N key sets must match 100%");
  assert.ok(plKeys.length >= 420, `expected >= 420 I18N keys after Phase 9 extensions, got ${plKeys.length}`);

  for (const key of plKeys) {
    assert.equal(typeof I18N.pl[key], "string", `I18N.pl.${key} must be a string`);
    assert.ok(I18N.pl[key].trim().length > 0, `I18N.pl.${key} must be non-empty`);
    assert.equal(typeof I18N.en[key], "string", `I18N.en.${key} must be a string`);
    assert.ok(I18N.en[key].trim().length > 0, `I18N.en.${key} must be non-empty`);
  }
});

test("fallbackCopy hoisting collision is fixed and doRenameAccount is preserved", () => {
  const script = extractSingleScript(dashboard.renderDashboardHtml());
  const fallbackDecls = script.match(/\bfunction fallbackCopy\s*\(/g) || [];
  assert.equal(fallbackDecls.length, 1, "must have exactly one function fallbackCopy declaration");
  assert.ok(script.includes("function fallbackCopyTestChat("), "Test Chat copy helper must be renamed to fallbackCopyTestChat");
  assert.ok(script.includes("function doRenameAccount("), "doRenameAccount must remain preserved");
});

test("Phase 9 and AGY client modules plus new template panes enforce strict DOM/CSP safety invariants", () => {
  const clientFiles = EXPECTED_ASSETS.filter((p) => p.startsWith("src/dashboard/client/"));
  const dynamicEvalRe = /(?:^|[^.\w$])(?:eval\s*\(|new\s+Function\s*\()/;
  const unsafeGlobalHtmlSinkRe = /(?:\bdocument\s*\.\s*write(?:ln)?\s*\(|\.\s*(?:outerHTML\s*=|insertAdjacentHTML\s*\())/;
  const secretStorageRe = /localStorage\.setItem\s*\(\s*["'][^"']*(?:api[_-]?key|token|secret|password|auth)[^"']*["']/i;

  for (const rel of clientFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(src.includes("eslint-disable"), false, `${rel} must not use eslint-disable pragmas`);
    assert.equal(dynamicEvalRe.test(src), false, `${rel} must not use dynamic eval or Function constructor`);
    assert.equal(unsafeGlobalHtmlSinkRe.test(src), false, `${rel} must not use document.write/outerHTML/insertAdjacentHTML`);
    assert.equal(secretStorageRe.test(src), false, `${rel} must not store secret-like keys in localStorage`);
  }

  for (const rel of STRICT_DOM_CLIENT_FILES) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(src.includes("innerHTML"), false, `${rel} must never use innerHTML`);
    assert.equal(src.includes("outerHTML"), false, `${rel} must never use outerHTML`);
    assert.equal(src.includes("insertAdjacentHTML"), false, `${rel} must never use insertAdjacentHTML`);
    assert.equal(src.includes("document.write"), false, `${rel} must never use document.write`);
  }

  const templateHtml = fs.readFileSync(path.join(ROOT, "src/dashboard/template.html"), "utf8");
  const strictBlocks = [
    "bulkActionsBar",
    "tabInspector",
    "tabAnalytics",
    "tabRouting",
    "tabAlerts",
    "modalBulkConfirm",
  ];
  for (const blockId of strictBlocks) {
    const block = extractBalancedDivById(templateHtml, blockId);
    assert.doesNotMatch(block, /<form\b/i, `#${blockId} must not contain native <form> tags`);
    assert.doesNotMatch(block, /\son[a-z]+\s*=/i, `#${blockId} must not contain inline on* event handlers`);
    assert.doesNotMatch(block, /\sstyle\s*=/i, `#${blockId} must not contain inline style= attributes`);
  }

  const eslintConfig = fs.readFileSync(path.join(ROOT, "eslint.config.js"), "utf8");
  assert.ok(eslintConfig.includes("src/dashboard/client/**/*.js"), "eslint.config.js must lint src/dashboard/client/**/*.js");
  assert.ok(eslintConfig.includes("globals.browser"), "eslint.config.js must enable globals.browser for client scripts");
  assert.ok(eslintConfig.includes('"script"') || eslintConfig.includes("'script'"), "eslint.config.js must configure sourceType: script");
});

test("stationCanUseAgylb stays aligned with relayPolicyAllowed for Phase 7 limits (INT-05)", () => {
  assert.equal(dashboard.stationCanUseAgylb({ allowCredentialRelay: true }), true);
  assert.equal(dashboard.stationCanUseAgylb({ allowCredentialRelay: false }), false);
  assert.equal(dashboard.stationCanUseAgylb({ allowCredentialRelay: true, maxRpm: 60 }), false);
  assert.equal(dashboard.stationCanUseAgylb({ allowCredentialRelay: true, maxConcurrentStreams: 4 }), false);
  assert.equal(dashboard.stationCanUseAgylb({ allowCredentialRelay: true, routingPolicy: { accountPool: ["a"] } }), false);
});
