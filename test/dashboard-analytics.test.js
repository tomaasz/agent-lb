import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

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
} from "../src/dashboard-analytics.js";
import { renderDashboardHtml, dashboardCsp } from "../src/dashboard.js";

test("computeChartScale handles empty, all-zero, single-point, negative/NaN, and clamped bounds", () => {
  const empty = computeChartScale([]);
  assert.equal(empty.min, 0);
  assert.equal(empty.max, 1);
  assert.equal(empty.span, 1);
  assert.equal(empty.ticks.length, 4);

  const emptyClamped = computeChartScale(null, { clampMin: 0, clampMax: 100, tickCount: 5 });
  assert.deepEqual(emptyClamped, { min: 0, max: 100, span: 100, ticks: [0, 25, 50, 75, 100] });

  const allZero = computeChartScale([0, 0, null, undefined, NaN, true, ""]);
  assert.equal(allZero.min, 0);
  assert.equal(allZero.max, 1);

  const single = computeChartScale([42]);
  assert.equal(single.min, 0);
  assert.equal(single.max, 42);
  assert.equal(single.span, 42);

  const noZero = computeChartScale([10, 20, 30], { includeZero: false, tickCount: 3 });
  assert.deepEqual(noZero, { min: 10, max: 30, span: 20, ticks: [10, 20, 30] });

  const clamped = computeChartScale([-10, 50, 150], { clampMin: 0, clampMax: 100, includeZero: false });
  assert.equal(clamped.min, 0);
  assert.equal(clamped.max, 100);

  const degenerateClamped = computeChartScale([0], { clampMin: 0, clampMax: 100 });
  assert.equal(degenerateClamped.min, 0);
  assert.equal(degenerateClamped.max, 100);

  const invertedClamp = computeChartScale([5], { clampMin: 10, clampMax: 5, includeZero: false });
  assert.equal(invertedClamp.min, 10);
  assert.equal(invertedClamp.max, 11);

  const allSameNoZero = computeChartScale([5, 5], { includeZero: false, tickCount: 1 });
  assert.equal(allSameNoZero.min, 5);
  assert.equal(allSameNoZero.max, 6);
  assert.equal(allSameNoZero.ticks.length, 4);
});

test("buildSvgPolylinePoints splits cleanly across null/NaN gaps and handles edge geometries", () => {
  assert.deepEqual(buildSvgPolylinePoints([], (x) => x), []);
  assert.deepEqual(buildSvgPolylinePoints([1, 2], null), []);

  const series = [
    { v: 0 },
    { v: 50 },
    { v: null },
    { v: NaN },
    { v: 100 },
    { v: 25 },
  ];
  const segments = buildSvgPolylinePoints(series, (d) => d.v, {
    width: 500,
    height: 200,
    padLeft: 50,
    padRight: 50,
    padTop: 20,
    padBottom: 20,
    min: 0,
    max: 100,
  });
  assert.equal(segments.length, 2);
  assert.equal(segments[0], "50,180 130,100");
  assert.equal(segments[1], "370,20 450,140");

  // Single-point series and default geom
  const single = buildSvgPolylinePoints([{ v: 10 }], (d) => d.v);
  assert.equal(single.length, 1);
  assert.match(single[0], /^\d+(\.\d+)?,\d+(\.\d+)?$/);

  // All-null series
  assert.deepEqual(buildSvgPolylinePoints([{ v: null }, { v: undefined }, { v: "" }, { v: false }], (d) => d.v), []);
});

test("buildSvgAreaPath generates closed SVG paths per contiguous segment", () => {
  assert.equal(buildSvgAreaPath([], (x) => x), "");
  assert.equal(buildSvgAreaPath([{ v: null }], (d) => d.v), "");

  const path = buildSvgAreaPath(
    [{ v: 10 }, { v: 20 }, { v: null }, { v: 30 }],
    (d) => d.v,
    { width: 200, height: 100, padLeft: 10, padRight: 10, padTop: 10, padBottom: 10, min: 0, max: 40 },
  );
  const closedSegments = path.match(/M[^Z]+Z/g) || [];
  assert.equal(closedSegments.length, 2);
  assert.ok(path.includes(",90"));

  // Default geometry fallback
  const defPath = buildSvgAreaPath([{ v: 5 }, { v: 10 }], (d) => d.v);
  assert.ok(defPath.startsWith("M") && defPath.endsWith("Z"));
});

test("buildSvgBarRects computes finite clamped bar rectangles and preserves timestamps", () => {
  assert.deepEqual(buildSvgBarRects([], (x) => x), []);
  assert.deepEqual(buildSvgBarRects([1], null), []);

  const rects = buildSvgBarRects(
    [
      { ts: 1000, requests: 10 },
      { ts: 2000, requests: null },
      { ts: 3000, requests: 50 },
      { ts: "bad", requests: 0 },
    ],
    (d) => d.requests,
    { width: 440, height: 120, padLeft: 20, padRight: 20, padTop: 10, padBottom: 10, min: 0, max: 50, barGap: 4 },
  );
  assert.equal(rects.length, 3);
  assert.equal(rects[0].index, 0);
  assert.equal(rects[0].ts, 1000);
  assert.equal(rects[0].height, 20);
  assert.equal(rects[0].y, 90);
  assert.equal(rects[1].index, 2);
  assert.equal(rects[1].height, 100);
  assert.equal(rects[1].y, 10);
  assert.equal(rects[2].index, 3);
  assert.equal(rects[2].ts, null);
  assert.equal(rects[2].height, 0);

  // Default geom and dense series (slotW <= 4 -> gap 0)
  const dense = Array.from({ length: 288 }, (_, i) => ({ ts: 1700000000000 + i * 300000, v: i }));
  const denseRects = buildSvgBarRects(dense, (d) => d.v);
  assert.equal(denseRects.length, 288);
  assert.ok(denseRects.every((r) => Number.isFinite(r.x) && Number.isFinite(r.y) && r.width >= 1 && r.height >= 0));
});

test("formatChartAxisTime formats 24h and 7d timestamps and rejects invalid inputs", () => {
  assert.equal(formatChartAxisTime(null, "24h"), "");
  assert.equal(formatChartAxisTime("", "24h"), "");
  assert.equal(formatChartAxisTime(false, "24h"), "");
  assert.equal(formatChartAxisTime(0, "24h"), "");
  assert.equal(formatChartAxisTime(-100, "24h"), "");
  assert.equal(formatChartAxisTime(NaN, "7d"), "");
  assert.equal(formatChartAxisTime(1e20, "24h"), "");

  const early = new Date(2026, 3, 5, 7, 4).getTime();
  assert.equal(formatChartAxisTime(early, "24h"), "07:04");
  assert.equal(formatChartAxisTime(early, "7d"), "04-05 07:00");

  const late = new Date(2026, 10, 23, 19, 45).getTime();
  assert.equal(formatChartAxisTime(late, "24h"), "19:45");
  assert.equal(formatChartAxisTime(late, "7d"), "11-23 19:00");
});

test("computeAnalyticsBreakdownRows computes token totals, shares, error rates, and sorting safely", () => {
  assert.deepEqual(computeAnalyticsBreakdownRows(null), []);
  assert.deepEqual(computeAnalyticsBreakdownRows([]), []);

  const map = {
    beta: {
      requests: 10,
      errors: 2,
      failovers: 1,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 250,
      cacheCreationTokens: 100,
      ttftP50Ms: 120,
      ttftP95Ms: 450,
      avgQuotaUtil: 0.42,
    },
    alpha: {
      requests: 40,
      errors: 0,
      failovers: 0,
      inputTokens: 500,
      outputTokens: 500,
      cacheReadTokens: 500,
      cacheCreationTokens: 0,
      ttftP50Ms: null,
      ttftP95Ms: undefined,
    },
    badEntry: null,
  };
  const rows = computeAnalyticsBreakdownRows(map);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, "alpha");
  assert.equal(rows[0].totalTokens, 1500);
  assert.equal(rows[0].sharePct, 75);
  assert.equal(rows[0].errorRate, 0);
  assert.equal(rows[1].name, "beta");
  assert.equal(rows[1].totalTokens, 500);
  assert.equal(rows[1].sharePct, 25);
  assert.equal(rows[1].errorRate, 20);
  assert.equal(rows[1].ttftP50Ms, 120);
  assert.equal(rows[1].ttftP95Ms, 450);
  assert.equal(rows[1].avgQuotaUtil, 0.42);

  // Sort by name and by ttftP95Ms with null handling + tie-break
  const byName = computeAnalyticsBreakdownRows(map, "name");
  assert.deepEqual(byName.map((r) => r.name), ["alpha", "beta"]);
  const byP95 = computeAnalyticsBreakdownRows(map, "ttftP95Ms");
  assert.deepEqual(byP95.map((r) => r.name), ["beta", "alpha"]);

  // Zero-token fallback to request share + equal-value tie-break
  const reqOnly = computeAnalyticsBreakdownRows({
    z: { requests: 1, errors: 0 },
    a: { requests: 1, errors: 0 },
  });
  assert.deepEqual(reqOnly.map((r) => r.name), ["a", "z"]);
  assert.equal(reqOnly[0].sharePct, 50);

  // Zero-everything sharePct remains 0
  const allEmpty = computeAnalyticsBreakdownRows({
    a: { requests: 0 },
    b: { requests: 0 },
  }, "name");
  assert.equal(allEmpty[0].sharePct, 0);
  assert.deepEqual(allEmpty.map((r) => r.name), ["a", "b"]);
});

test("buildInspectorQueryString serializes supported non-empty params cleanly", () => {
  assert.equal(buildInspectorQueryString(null), "");
  assert.equal(buildInspectorQueryString({ model: "  ", minTtftMs: -5, limit: 0, lastEventId: -1 }), "");

  const qs = buildInspectorQueryString({
    model: "claude-sonnet-4-5",
    account: "work/1",
    status: "5xx",
    statusClass: "5xx",
    minLatencyMs: 1200.4,
    minTtftMs: 500,
    failoverReason: "rate_limit",
    failoverOnly: true,
    client: "cli-dev",
    provider: "anthropic",
    q: "foo bar",
    limit: 2500,
    lastEventId: 10,
  }, 42);

  assert.equal(
    qs,
    "model=claude-sonnet-4-5&account=work%2F1&status=5xx&statusClass=5xx&failoverReason=rate_limit&client=cli-dev&provider=anthropic&q=foo%20bar&minLatencyMs=1200&minTtftMs=500&failoverOnly=1&limit=1000&lastEventId=42",
  );

  // Falls back to filters.lastEventId when 2nd arg omitted
  assert.equal(buildInspectorQueryString({ failoverOnly: "1", lastEventId: 7 }), "failoverOnly=1&lastEventId=7");
});

test("matchesClientInspectorFilter mirrors server-side request-inspector filtering", () => {
  const rec = {
    id: 10,
    requestedModel: "claude-sonnet-4-5",
    finalModel: "claude-sonnet-4-5-20250929",
    account: "acct-alpha",
    accountId: "id-alpha",
    status: 502,
    durationMs: 1400,
    ttftMs: 420,
    failoverCount: 1,
    failoverReason: "upstream_5xx",
    client: "dev-laptop",
    provider: "anthropic",
    path: "/v1/messages",
    attempts: [{ account: "acct-0", reason: "rate_limit_429", status: 429 }],
  };

  assert.equal(matchesClientInspectorFilter(null, {}), false);
  assert.equal(matchesClientInspectorFilter(rec, null), true);
  assert.equal(matchesClientInspectorFilter(rec, { model: "sonnet" }), true);
  assert.equal(matchesClientInspectorFilter(rec, { model: "gpt-5" }), false);
  assert.equal(matchesClientInspectorFilter(rec, { account: "id-alpha" }), true);
  assert.equal(matchesClientInspectorFilter(rec, { account: "other" }), false);
  assert.equal(matchesClientInspectorFilter(rec, { status: "5xx" }), true);
  assert.equal(matchesClientInspectorFilter(rec, { status: "2xx" }), false);
  assert.equal(matchesClientInspectorFilter(rec, { status: 502 }), true);
  assert.equal(matchesClientInspectorFilter(rec, { status: 200 }), false);
  assert.equal(matchesClientInspectorFilter(rec, { statusClass: "5xx" }), true);
  assert.equal(matchesClientInspectorFilter(rec, { statusClass: "4xx" }), false);
  assert.equal(matchesClientInspectorFilter(rec, { minLatencyMs: 1400 }), true);
  assert.equal(matchesClientInspectorFilter(rec, { minLatencyMs: 1500 }), false);
  assert.equal(matchesClientInspectorFilter(rec, { minTtftMs: 420 }), true);
  assert.equal(matchesClientInspectorFilter(rec, { minTtftMs: 500 }), false);
  assert.equal(matchesClientInspectorFilter({ ...rec, ttftMs: null }, { minTtftMs: 1 }), false);
  assert.equal(matchesClientInspectorFilter(rec, { failoverReason: "rate_limit" }), true);
  assert.equal(matchesClientInspectorFilter(rec, { failoverReason: "quota_exhausted" }), false);
  assert.equal(matchesClientInspectorFilter(rec, { failoverOnly: true }), true);
  assert.equal(matchesClientInspectorFilter({ ...rec, failoverCount: 0, failoverReason: null }, { failoverOnly: "1" }), false);
  assert.equal(matchesClientInspectorFilter(rec, { client: "laptop" }), true);
  assert.equal(matchesClientInspectorFilter(rec, { client: "ci" }), false);
  assert.equal(matchesClientInspectorFilter(rec, { provider: "anthropic" }), true);
  assert.equal(matchesClientInspectorFilter(rec, { provider: "codex" }), false);
  assert.equal(matchesClientInspectorFilter(rec, { q: "/v1/messages" }), true);
  assert.equal(matchesClientInspectorFilter(rec, { q: "nomatch-xyz" }), false);
});

test("summarizeInspectorEvent classifies ok/warn/bad records, totals, failover chain, and session prefix", () => {
  assert.deepEqual(summarizeInspectorEvent(null), {
    badgeKind: "bad",
    totalTokens: 0,
    failoverSummary: "",
    sessionShort: "",
  });

  const ok = summarizeInspectorEvent({
    status: 200,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 1000,
    cacheCreationTokens: 200,
    sessionIdPrefix: "abcdef123456",
  });
  assert.deepEqual(ok, {
    badgeKind: "ok",
    totalTokens: 1350,
    failoverSummary: "",
    sessionShort: "abcdef12",
  });

  const warnFailover = summarizeInspectorEvent({
    status: 200,
    failoverCount: 2,
    failoverReason: "rate_limit",
  });
  assert.equal(warnFailover.badgeKind, "warn");
  assert.equal(warnFailover.failoverSummary, "2x (rate_limit)");

  const reasonOnly = summarizeInspectorEvent({
    status: 429,
    failoverReason: "throttled",
  });
  assert.equal(reasonOnly.badgeKind, "warn");
  assert.equal(reasonOnly.failoverSummary, "1x (throttled)");

  const attemptsOnly = summarizeInspectorEvent({
    status: 503,
    attempts: [{ account: "a" }, { account: "b" }],
  });
  assert.equal(attemptsOnly.badgeKind, "bad");
  assert.equal(attemptsOnly.failoverSummary, "2 attempts");
});

test("reorderArrayItem immutably reorders elements and guards out-of-bounds indices", () => {
  assert.deepEqual(reorderArrayItem(null, 0, 1), []);
  const src = ["a", "b", "c"];
  const moved = reorderArrayItem(src, 2, 0);
  assert.deepEqual(moved, ["c", "a", "b"]);
  assert.deepEqual(src, ["a", "b", "c"]);
  assert.deepEqual(reorderArrayItem(src, 1, 1), ["a", "b", "c"]);
  assert.deepEqual(reorderArrayItem(src, -1, 2), ["a", "b", "c"]);
  assert.deepEqual(reorderArrayItem(src, 0, 9), ["a", "b", "c"]);
  assert.deepEqual(reorderArrayItem(src, 0.5, 1), ["a", "b", "c"]);
});

test("isAgyModelPattern detects gemini/agy patterns case-insensitively", () => {
  assert.equal(isAgyModelPattern("gemini-2.5-pro"), true);
  assert.equal(isAgyModelPattern("GEMINI-*"), true);
  assert.equal(isAgyModelPattern("agy"), true);
  assert.equal(isAgyModelPattern("agy*"), true);
  assert.equal(isAgyModelPattern("agy-flash"), true);
  assert.equal(isAgyModelPattern("agy/pro"), true);
  assert.equal(isAgyModelPattern("claude-sonnet-4-5"), false);
  assert.equal(isAgyModelPattern("gpt-5"), false);
  assert.equal(isAgyModelPattern(""), false);
  assert.equal(isAgyModelPattern(null), false);
});

test("validateFallbackPolicyDraft mirrors model-substitution validation and AGY isolation", () => {
  assert.deepEqual(validateFallbackPolicyDraft(null), { ok: true, errors: [] });
  assert.equal(validateFallbackPolicyDraft([]).ok, false);
  assert.equal(validateFallbackPolicyDraft({ mode: "auto", rules: "bad" }).ok, false);

  const valid = validateFallbackPolicyDraft({
    mode: "explicit",
    rules: [
      { fromModel: "claude-sonnet-4-5", toProvider: "codex", toModel: "gpt-5" },
      { fromModel: "claude-sonnet-4-5", toProvider: "anthropic", toModel: "claude-opus-4-5" },
    ],
  });
  assert.deepEqual(valid, { ok: true, errors: [] });

  const invalid = validateFallbackPolicyDraft({
    mode: "legacy",
    rules: [
      null,
      { fromModel: "", toProvider: "agy", toModel: "" },
      { fromModel: "gemini-2.5-pro", toProvider: "codex", toModel: "gpt-5" },
      { fromModel: "claude-sonnet-4-5", toProvider: "codex", toModel: "gemini-2.5-flash" },
      { fromModel: "claude-opus-4-5", toProvider: "codex", toModel: "gpt-5" },
      { fromModel: "claude-opus-4-5", toProvider: "codex", toModel: "gpt-5-mini" },
    ],
  });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => e.includes("must be an object")));
  assert.ok(invalid.errors.some((e) => e.includes("fromModel must be a non-empty")));
  assert.ok(invalid.errors.some((e) => e.includes("toProvider must be")));
  assert.ok(invalid.errors.some((e) => e.includes("fromModel cannot target AGY")));
  assert.ok(invalid.errors.some((e) => e.includes("toModel cannot target AGY")));
  assert.ok(invalid.errors.some((e) => e.includes("duplicates")));
});

test("validateRouteDraft enforces route schema, uniqueness, latencyWeight, fallbackPools, and AGY isolation", () => {
  assert.equal(validateRouteDraft(null).ok, false);
  assert.equal(validateRouteDraft([]).ok, false);

  const okRoute = validateRouteDraft(
    {
      name: "sonnet-fast",
      match: ["claude-sonnet-*"],
      latencyWeight: 1.5,
      fallbackPools: [{ provider: "codex", accounts: ["codex-1"] }],
      fallbackPolicy: {
        mode: "explicit",
        rules: [{ fromModel: "claude-sonnet-4-5", toProvider: "codex", toModel: "gpt-5" }],
      },
    },
    ["opus-route"],
  );
  assert.deepEqual(okRoute, { ok: true, errors: [] });

  // String match + AGY isolation rejection
  const agyBad = validateRouteDraft({
    name: "gemini-route",
    match: "gemini-*",
    fallbackPools: [{ provider: "codex" }],
    fallbackPolicy: { mode: "legacy", rules: [] },
  });
  assert.equal(agyBad.ok, false);
  assert.ok(agyBad.errors.some((e) => e.includes("AGY/Gemini")));

  // Duplicate name, empty/oversized match, bad latencyWeight, bad fallbackPools
  const multiBad = validateRouteDraft(
    {
      name: "dup",
      match: ["", "x".repeat(201)],
      latencyWeight: 9,
      fallbackPools: [null, { provider: "agy" }, { provider: "openai" }, {}],
      fallbackPolicy: { mode: "wrong", rules: [] },
    },
    ["dup"],
  );
  assert.equal(multiBad.ok, false);
  assert.ok(multiBad.errors.some((e) => e.includes("duplicate route name")));
  assert.ok(multiBad.errors.some((e) => e.includes("route.match[0]")));
  assert.ok(multiBad.errors.some((e) => e.includes("latencyWeight")));
  assert.ok(multiBad.errors.some((e) => e.includes('cannot target "agy"')));
  assert.ok(multiBad.errors.some((e) => e.includes('must be "anthropic" or "codex"')));
  assert.ok(multiBad.errors.some((e) => e.includes("must specify provider or non-empty accounts")));

  // Missing match and non-array fallbackPools
  const missingMatch = validateRouteDraft({ name: "", match: [], fallbackPools: "nope" });
  assert.equal(missingMatch.ok, false);
  assert.ok(missingMatch.errors.some((e) => e.includes("route.name")));
  assert.ok(missingMatch.errors.some((e) => e.includes("at least one glob")));
  assert.ok(missingMatch.errors.some((e) => e.includes("must be an array")));
});

test("detectRouteConflicts catches shadowed globs, blocked routes, empty pools, and duplicate fallback rules", () => {
  const warnings = detectRouteConflicts(
    [
      null,
      { name: "broad", match: "claude-*", accounts: ["a1"] },
      { name: "specific", match: ["claude-opus-*"], accounts: [] },
      { name: "blocked", match: ["gpt-legacy"], accounts: ["c1"] },
      { name: "catchall", match: ["*"] },
      { name: "", match: ["gpt-5"] },
    ],
    ["gpt-legacy"],
    {
      mode: "explicit",
      rules: [
        null,
        { fromModel: "", toProvider: "codex", toModel: "gpt-5" },
        { fromModel: "claude-sonnet-4-5", toProvider: "codex", toModel: "gpt-5" },
        { fromModel: "claude-sonnet-4-5", toProvider: "codex", toModel: "gpt-5-mini" },
      ],
    },
  );

  assert.ok(warnings.some((w) => w.code === "shadowed_glob" && w.routeName === "specific"));
  assert.ok(warnings.some((w) => w.code === "empty_pool" && w.routeName === "specific"));
  assert.ok(warnings.some((w) => w.code === "blocked_route" && w.routeName === "blocked"));
  assert.ok(warnings.some((w) => w.code === "shadowed_glob" && w.routeName === "route#5"));
  assert.ok(warnings.some((w) => w.code === "duplicate_fallback"));

  assert.deepEqual(detectRouteConflicts([], [], null), []);
});

test("validateKeyPolicyDraft validates RPM, concurrency, token caps, latencyWeight, and routingPolicy", () => {
  assert.equal(validateKeyPolicyDraft(null).ok, false);
  assert.equal(validateKeyPolicyDraft([]).ok, false);

  const ok = validateKeyPolicyDraft({
    maxRpm: 120,
    maxConcurrentStreams: 8,
    maxDailyTokens: 1000000,
    maxMonthlyTokens: 20000000,
    latencyWeight: 0.75,
    routingPolicy: {
      latencyWeight: 1,
      fallbackPools: [{ provider: "anthropic" }, { accounts: ["acc-1"] }],
      fallbackPolicy: { mode: "explicit", rules: [] },
    },
  });
  assert.deepEqual(ok, { ok: true, errors: [] });

  const bad = validateKeyPolicyDraft({
    maxRpm: 0,
    maxConcurrentStreams: 20000,
    maxDailyTokens: -1,
    maxMonthlyTokens: 1.5,
    latencyWeight: -0.1,
    routingPolicy: {
      latencyWeight: 8,
      fallbackPools: [null, { provider: "agy" }, { provider: "other" }, {}],
      fallbackPolicy: { mode: "bad", rules: [] },
    },
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("maxRpm")));
  assert.ok(bad.errors.some((e) => e.includes("maxConcurrentStreams")));
  assert.ok(bad.errors.some((e) => e.includes("maxDailyTokens")));
  assert.ok(bad.errors.some((e) => e.includes("maxMonthlyTokens")));
  assert.ok(bad.errors.some((e) => e.includes("latencyWeight")));
  assert.ok(bad.errors.some((e) => e.includes("routingPolicy.latencyWeight")));
  assert.ok(bad.errors.some((e) => e.includes('cannot target "agy"')));
  assert.ok(bad.errors.some((e) => e.includes('must be "anthropic" or "codex"')));
  assert.ok(bad.errors.some((e) => e.includes("must specify provider or non-empty accounts")));

  const badShapes = validateKeyPolicyDraft({ routingPolicy: [] });
  assert.equal(badShapes.ok, false);
  const badPoolsShape = validateKeyPolicyDraft({ routingPolicy: { fallbackPools: "nope" } });
  assert.equal(badPoolsShape.ok, false);
});

test("classifyBulkSelection enforces AGY read-only guard on mutating actions and annotates probe", () => {
  const empty = classifyBulkSelection(null, "disable");
  assert.deepEqual(empty, {
    poolTargets: [],
    agyTargets: [],
    blockedAgyTargets: [],
    allowed: false,
    agyReadOnlyNote: false,
  });

  const mixedMutate = classifyBulkSelection(
    [
      null,
      { target: "acc-1", provider: "anthropic" },
      { target: "acc-1", provider: "anthropic" },
      { id: "agy-1", provider: "agy" },
      { id: "agy-1", provider: "agy" },
      "acc-2",
      { name: "  " },
    ],
    "disable",
  );
  assert.deepEqual(mixedMutate, {
    poolTargets: ["acc-1", "acc-2"],
    agyTargets: ["agy-1"],
    blockedAgyTargets: ["agy-1"],
    allowed: false,
    agyReadOnlyNote: false,
  });

  const mixedProbe = classifyBulkSelection(
    [
      { name: "acc-1", provider: "codex" },
      { name: "agy-1", provider: "AGY" },
    ],
    "probe",
  );
  assert.deepEqual(mixedProbe, {
    poolTargets: ["acc-1"],
    agyTargets: ["agy-1"],
    blockedAgyTargets: [],
    allowed: true,
    agyReadOnlyNote: true,
  });

  const poolOnly = classifyBulkSelection([{ id: "acc-1", provider: "anthropic" }], "drain");
  assert.equal(poolOnly.allowed, true);
  assert.equal(poolOnly.agyReadOnlyNote, false);
});

test("buildBulkActionPayload deduplicates targets and attaches action-specific fields", () => {
  assert.deepEqual(buildBulkActionPayload(null, null), { accounts: [], action: "" });
  assert.deepEqual(
    buildBulkActionPayload(
      [" acc-1 ", { target: "acc-2" }, { id: "acc-1" }, { name: "acc-3" }, "", null],
      "priority",
      { value: 5 },
    ),
    { accounts: ["acc-1", "acc-2", "acc-3"], action: "priority", value: 5 },
  );
  assert.deepEqual(
    buildBulkActionPayload(["acc-1"], "reset-cb", { family: " sonnet " }),
    { accounts: ["acc-1"], action: "reset-cb", family: "sonnet" },
  );
  assert.deepEqual(
    buildBulkActionPayload(["acc-1"], "drain", { reason: " maintenance " }),
    { accounts: ["acc-1"], action: "drain", reason: "maintenance" },
  );
  assert.deepEqual(
    buildBulkActionPayload(["acc-1"], "priority", { value: 1.5 }),
    { accounts: ["acc-1"], action: "priority" },
  );
});

test("renderDashboardHtml serializes all 17 dashboard-analytics helpers cleanly into CSP-hashed script", () => {
  const html = renderDashboardHtml();
  const csp = dashboardCsp(html);
  assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'/);

  const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>"));
  assert.doesNotThrow(() => new vm.Script(script));

  // Extract only the serialized SHARED_HELPERS block and run it in an isolated VM context
  // proving zero module-scope closures or DOM assumptions.
  const startIdx = script.indexOf("  function computeChartScale(");
  const endIdx = script.indexOf("  function installAccountDetails(");
  assert.ok(startIdx > 0 && endIdx > startIdx, "expected analytics helpers serialized before installAccountDetails");
  const helpersSlice = script.slice(startIdx, endIdx);

  const sandbox = {};
  vm.runInNewContext(
    `${helpersSlice}\nthis.exports = { computeChartScale, buildSvgPolylinePoints, buildSvgAreaPath, buildSvgBarRects, formatChartAxisTime, computeAnalyticsBreakdownRows, buildInspectorQueryString, matchesClientInspectorFilter, summarizeInspectorEvent, reorderArrayItem, isAgyModelPattern, validateRouteDraft, detectRouteConflicts, validateFallbackPolicyDraft, validateKeyPolicyDraft, classifyBulkSelection, buildBulkActionPayload };`,
    sandbox,
  );
  const exp = sandbox.exports;
  assert.equal(Object.keys(exp).length, 17);
  assert.equal(exp.isAgyModelPattern("gemini-2.5-pro"), true);
  assert.equal(exp.buildSvgAreaPath([{ v: 1 }, { v: 2 }], (d) => d.v).startsWith("M"), true);
  assert.equal(exp.validateRouteDraft({ name: "g", match: "gemini-*", fallbackPools: [{ provider: "codex" }] }).ok, false);
  assert.equal(exp.classifyBulkSelection([{ id: "agy-1", provider: "agy" }], "probe").agyReadOnlyNote, true);
});
