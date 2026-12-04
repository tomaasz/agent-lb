// End-to-end integration, RBAC/CSRF negative matrix, AGY isolation/read-only
// bulk probe, and Phase 7 smart-routing verification suite (ROUTE-01..ROUTE-06).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProxyServer } from "../src/server.js";
import { AccountManager } from "../src/account-manager.js";
import { ClientUsageTracker } from "../src/client-usage.js";
import { ProxyMetrics, RecentRingBuffer } from "../src/metrics.js";
import { stableAccountKey } from "../src/account-id.js";
import { DEFAULT_CB_OPTIONS, classifyCircuitFailure } from "../src/circuit-breaker.js";
import { ADAPTIVE_DEFAULTS } from "../src/adaptive-distribution.js";

const ADMIN_KEY = "tc-admin-master-secret-0704";
const CLIENT_KEY_PLAIN = "tc-client-delegated-secret-0704";

async function serve(t, server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function mockUpstream(t, handler) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString("utf8");
    const rec = {
      url: req.url,
      method: req.method,
      auth: req.headers.authorization || null,
      apiKey: req.headers["x-api-key"] || null,
      body,
    };
    seen.push(rec);
    await handler(req, body, res, seen.length);
  });
  return { base: await serve(t, server), seen };
}

const sse = (events) =>
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

function anthropicOkSse(text = "ok", model = "claude-sonnet-4-5") {
  return sse([
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model,
        content: [],
        usage: { input_tokens: 11, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 7 },
    },
    { type: "message_stop" },
  ]);
}

function anthropicOkJson(text = "ok", model = "claude-sonnet-4-5") {
  return JSON.stringify({
    id: "msg_json_1",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5 },
  });
}

async function setupHarness(
  t,
  {
    accounts = [],
    upstream = "http://127.0.0.1:1",
    clientKeys = [],
    configExtra = {},
    amOpts = {},
    hooks = {},
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "agentlb-0704-"));
  const cfgPath = join(dir, "config.json");
  const prior = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = cfgPath;

  const config = {
    proxy: {
      apiKey: ADMIN_KEY,
      clientKeys: [
        { name: "workstation", key: CLIENT_KEY_PLAIN },
        ...clientKeys,
      ],
    },
    upstream,
    switchThreshold: 0.98,
    distributeSessions: amOpts.distributeSessions ?? "adaptive",
    expiryRouting: amOpts.expiryRouting ?? {
      enabled: false,
      tolerance: 1.5,
      preempt: false,
    },
    crossProviderFallback: amOpts.crossProviderFallback ?? true,
    autoHealthCheck: { enabled: false },
    routes: [],
    blockedModels: [],
    accounts: structuredClone(accounts),
    ...configExtra,
  };
  await writeFile(cfgPath, JSON.stringify(config, null, 2));

  const am = new AccountManager(accounts, config.switchThreshold, {
    distributeSessions: config.distributeSessions,
    expiryRouting: config.expiryRouting,
    crossProviderFallback: config.crossProviderFallback,
    routes: config.routes,
    autoDrainMargin: config.autoDrainMargin,
    circuitBreaker: config.circuitBreaker,
    ...amOpts,
  });
  const clientUsage = new ClientUsageTracker();
  const server = createProxyServer(am, config, hooks, null, clientUsage);
  const base = await serve(t, server);

  t.after(async () => {
    if (prior === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = prior;
    await rm(dir, { recursive: true, force: true });
  });

  const adminCall = (path, { method, body, headers = {} } = {}) =>
    fetch(`${base}${path}`, {
      method: method || (body !== undefined ? "POST" : "GET"),
      headers: {
        authorization: `Bearer ${ADMIN_KEY}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined
        ? { body: typeof body === "string" ? body : JSON.stringify(body) }
        : {}),
    });

  const proxyMessages = ({
    model = "claude-sonnet-4-5",
    stream = true,
    key = ADMIN_KEY,
    sessionId = null,
    headers = {},
    path = "/v1/messages",
  } = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        ...(sessionId ? { "x-session-id": sessionId } : {}),
        ...headers,
      },
      body: JSON.stringify({
        model,
        max_tokens: 32,
        stream,
        messages: [{ role: "user", content: "ping" }],
      }),
    });

  return { base, cfgPath, config, am, clientUsage, server, adminCall, proxyMessages };
}

describe("Phase 7 Smart Routing E2E Integration", () => {
  test("ROUTE-01: circuit breaker trips per-(accountKey, modelFamily), ignores client 4xx/429, fails over half-open sibling, and closes on probe success", async (t) => {
    let failA503 = true;
    let holdAProbe = false;
    let releaseProbe = null;
    let probeReached = null;
    const probeReachedPromise = new Promise((resolve) => {
      probeReached = resolve;
    });

    const up = await mockUpstream(t, async (req, body, res) => {
      const parsed = JSON.parse(body || "{}");
      const key = req.headers["x-api-key"];

      if (parsed.model === "claude-sonnet-4-5" && key === "key-A" && failA503) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end('{"error":{"type":"overloaded_error","message":"boom"}}');
        return;
      }

      if (parsed.model === "claude-sonnet-4-5" && key === "key-A" && holdAProbe) {
        probeReached();
        await new Promise((resolve) => {
          releaseProbe = resolve;
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(anthropicOkJson("recovered-from-A", parsed.model));
        return;
      }

      if (parsed.model === "claude-haiku-4-5" && key === "key-A") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}');
        return;
      }

      if (parsed.model === "claude-sonnet-4-5" && req.headers["x-trigger-429"]) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"rate_limit_error","message":"req-scoped"}}');
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicOkJson(`served-by-${key}`, parsed.model));
    });

    const { am, proxyMessages, adminCall } = await setupHarness(t, {
      upstream: up.base,
      accounts: [
        { id: "acct-a", name: "A", type: "api-key", apiKey: "key-A", priority: 0 },
        { id: "acct-b", name: "B", type: "api-key", apiKey: "key-B", priority: 1 },
      ],
      amOpts: {
        distributeSessions: false,
        circuitBreaker: {
          failureThreshold: 2,
          baseOpenMs: 500,
          maxOpenMs: 1000,
          jitterFraction: 0,
        },
      },
    });

    // 1. Client 400 on A (haiku) NEVER trips the breaker even after 3 attempts
    for (let i = 0; i < 3; i++) {
      const r400 = await proxyMessages({ model: "claude-haiku-4-5", stream: false });
      assert.equal(r400.status, 400);
      await r400.text();
    }
    assert.equal(am.circuitBreaker.inspect("acct-a", "haiku").state, "closed");

    // 2. Two 503s on A for sonnet trip (acct-a, sonnet) breaker while failing over to B
    for (let i = 0; i < 2; i++) {
      const r = await proxyMessages({ model: "claude-sonnet-4-5", stream: false });
      assert.equal(r.status, 200);
      const data = await r.json();
      assert.equal(data.content[0].text, "served-by-key-B");
    }
    assert.equal(am.circuitBreaker.inspect("acct-a", "sonnet").state, "open");
    // Same account A remains closed for opus!
    assert.equal(am.circuitBreaker.inspect("acct-a", "opus").state, "closed");

    // Verify opus still serves from A (higher priority 0)
    const opusRes = await proxyMessages({ model: "claude-opus-4-6", stream: false });
    assert.equal(opusRes.status, 200);
    assert.equal((await opusRes.json()).content[0].text, "served-by-key-A");

    // Verify /metrics reports open circuit breaker gauge = 1
    const metricsRes = await adminCall("/agent-lb/metrics");
    assert.equal(metricsRes.status, 200);
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /agentlb_circuit_breakers_open 1/);

    // 3. Wait for (acct-a, sonnet) to become half-open; hold the single recovery probe on A
    await new Promise((r) => setTimeout(r, 560));
    assert.equal(am.circuitBreaker.inspect("acct-a", "sonnet").state, "half-open");
    failA503 = false;
    holdAProbe = true;

    const probeReq = proxyMessages({ model: "claude-sonnet-4-5", stream: false });
    await probeReachedPromise;

    // Concurrent request while A's half-open probe is in flight MUST fail over cleanly to healthy sibling B (200), NOT 503!
    const siblingReq = await proxyMessages({ model: "claude-sonnet-4-5", stream: false });
    assert.equal(siblingReq.status, 200);
    assert.equal((await siblingReq.json()).content[0].text, "served-by-key-B");

    // Explicitly pinned request to A during in-flight half-open probe returns 503 + Retry-After: 1
    const pinnedRes = await proxyMessages({
      model: "claude-sonnet-4-5",
      stream: false,
      path: "/tc-acct/A/v1/messages",
    });
    assert.equal(pinnedRes.status, 503);
    assert.equal(pinnedRes.headers.get("retry-after"), "1");
    await pinnedRes.text();

    // Release probe -> A succeeds and breaker closes!
    holdAProbe = false;
    releaseProbe();
    const probeRes = await probeReq;
    assert.equal(probeRes.status, 200);
    assert.equal((await probeRes.json()).content[0].text, "recovered-from-A");
    assert.equal(am.circuitBreaker.inspect("acct-a", "sonnet").state, "closed");

    // 4. Request-scoped 429 NEVER trips A's or B's breaker
    const r429 = await proxyMessages({
      model: "claude-sonnet-4-5",
      stream: false,
      headers: { "x-trigger-429": "1" },
    });
    assert.equal(r429.status, 429);
    await r429.text();
    assert.equal(am.circuitBreaker.inspect("acct-a", "sonnet").state, "closed");
    assert.equal(am.circuitBreaker.inspect("acct-b", "sonnet").state, "closed");
  });

  test("ROUTE-02: streaming & non-streaming TTFT feed LatencyTracker, shift adaptive routing to faster sibling, and preserve ADR-001 usage", async (t) => {
    const up = await mockUpstream(t, async (req, body, res) => {
      const parsed = JSON.parse(body || "{}");
      const key = req.headers["x-api-key"];
      if (key === "key-slow") {
        await new Promise((r) => setTimeout(r, 120));
      } else {
        await new Promise((r) => setTimeout(r, 5));
      }
      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(anthropicOkSse(`from-${key}`, parsed.model));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(anthropicOkJson(`from-${key}`, parsed.model));
      }
    });

    const { am, clientUsage, proxyMessages } = await setupHarness(t, {
      upstream: up.base,
      accounts: [
        { id: "acct-slow", name: "slow", type: "api-key", apiKey: "key-slow", priority: 0 },
        { id: "acct-fast", name: "fast", type: "api-key", apiKey: "key-fast", priority: 0 },
      ],
      amOpts: {
        distributeSessions: "adaptive",
        adaptive: { latencyWeight: 2.0 },
      },
    });
    // Equal weekly quota so adaptive score isolates latencyPenalty cleanly
    am.accounts[0].quota.unified7d = 0.2;
    am.accounts[1].quota.unified7d = 0.2;

    // Seed 3 streaming samples on each account (enough to exit cold-start minSamples=3)
    for (let i = 0; i < 3; i++) {
      const rSlow = await proxyMessages({
        path: "/tc-acct/slow/v1/messages",
        key: CLIENT_KEY_PLAIN,
        stream: true,
        sessionId: `seed-slow-${i}`,
      });
      assert.equal(rSlow.status, 200);
      await rSlow.text();

      const rFast = await proxyMessages({
        path: "/tc-acct/fast/v1/messages",
        key: CLIENT_KEY_PLAIN,
        stream: true,
        sessionId: `seed-fast-${i}`,
      });
      assert.equal(rFast.status, 200);
      await rFast.text();
    }

    // ADR-001 check: raw SSE usage tokens were still recorded accurately
    const clientStats = clientUsage.getClient("workstation");
    assert.ok(clientStats.inputTokens >= 66, "ADR-001 SSE input tokens recorded");
    assert.ok(clientStats.outputTokens >= 42, "ADR-001 SSE output tokens recorded");

    const slowStats = am.latencyTracker.stats("acct-slow", "sonnet");
    const fastStats = am.latencyTracker.stats("acct-fast", "sonnet");
    assert.equal(slowStats.samples, 3);
    assert.equal(fastStats.samples, 3);
    assert.ok(slowStats.ewmaTtftMs > fastStats.ewmaTtftMs, "slow TTFT > fast TTFT");

    // Subsequent unpinned new session in adaptive mode picks faster sibling
    const nextRes = await proxyMessages({
      stream: false,
      sessionId: "new-unpinned-session",
    });
    assert.equal(nextRes.status, 200);
    assert.equal((await nextRes.json()).content[0].text, "from-key-fast");
  });

  test("ROUTE-03: per-key routingPolicy, fallbackPools, maxConcurrentStreams, AGY isolation, and atomic fail-closed POST /api/routing & /api/routing/rules", async (t) => {
    let holdFast = false;
    let releaseFast = null;
    let fastEntered = null;
    const fastEnteredPromise = new Promise((resolve) => {
      fastEntered = resolve;
    });

    const up = await mockUpstream(t, async (req, body, res) => {
      const parsed = JSON.parse(body || "{}");
      const key = req.headers["x-api-key"] || req.headers.authorization;
      if (holdFast && key === "key-A") {
        fastEntered();
        await new Promise((resolve) => {
          releaseFast = resolve;
        });
      }
      if (req.url === "/v1/responses" || key === "Bearer codex-tok") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ type: "response.created", response: { id: "r1", created_at: 1 } })}\n\n` +
            `data: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, delta: "codex-fallback" })}\n\n` +
            `data: ${JSON.stringify({ type: "response.completed", response: { id: "r1", usage: { input_tokens: 2, output_tokens: 2 } } })}\n\n`,
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicOkJson(`served-${key}`, parsed.model));
    });

    const policyKey = "tc-policy-key-secret-0704";
    const { base, cfgPath, am, config, adminCall, proxyMessages } = await setupHarness(t, {
      upstream: up.base,
      accounts: [
        { id: "acct-a", name: "A", type: "api-key", apiKey: "key-A", priority: 0 },
        { id: "acct-b", name: "B", type: "api-key", apiKey: "key-B", priority: 0 },
        {
          id: "acct-c",
          name: "C-codex",
          type: "oauth",
          provider: "codex",
          accessToken: "codex-tok",
          accountId: "codex-1",
          upstream: up.base,
          priority: 0,
        },
      ],
      clientKeys: [
        {
          name: "scoped-team",
          key: policyKey,
          maxConcurrentStreams: 1,
          routingPolicy: {
            accountPool: ["A"],
            preferredAccounts: ["A"],
            fallbackPools: [{ name: "backup-anth", accounts: ["B"] }],
          },
        },
      ],
      amOpts: { distributeSessions: false },
    });

    // 1. Scoped key uses accountPool ["A"]
    const r1 = await proxyMessages({ key: policyKey, stream: false });
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).content[0].text, "served-key-A");

    // 2. maxConcurrentStreams: 1 rejects 2nd concurrent request with 429 + Retry-After: 2
    holdFast = true;
    const inflight = proxyMessages({ key: policyKey, stream: false });
    await fastEnteredPromise;
    const second = await proxyMessages({ key: policyKey, stream: false });
    assert.equal(second.status, 429);
    assert.equal(second.headers.get("retry-after"), "2");
    assert.match(await second.text(), /maxConcurrentStreams/);
    releaseFast();
    holdFast = false;
    assert.equal((await inflight).status, 200);

    // 3. When pool account A is disabled, ordered fallbackPools routes to B
    am.accounts[0].disabled = true;
    const rFallback = await proxyMessages({ key: policyKey, stream: false });
    assert.equal(rFallback.status, 200);
    assert.equal((await rFallback.json()).content[0].text, "served-key-B");
    am.accounts[0].disabled = false;

    // 4. gemini-* AGY isolation: NEVER silently falls back to Claude/Codex
    const agyRes = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "gemini-2.5-pro",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(agyRes.status, 400);
    const agyText = await agyRes.text();
    assert.match(agyText, /AGY/);

    // 5. GET /api/routing & POST /api/routing valid + invalid fail-closed checks
    const getRouting = await adminCall("/agent-lb/api/routing");
    assert.equal(getRouting.status, 200);
    const routingBefore = await getRouting.json();
    assert.equal(routingBefore.ok, true);

    const diskBefore = await readFile(cfgPath, "utf8");
    for (const badPayload of [
      { distributeSessions: "bogus" },
      { expiryRouting: "not-obj" },
      { crossProviderFallback: "yes" },
      { autoDrainMargin: 0.9 },
      { circuitBreaker: { failureThreshold: 0 } },
      { circuitBreaker: "bad" },
      { adaptiveDistribution: "bad" },
      { latencyWeight: 99 },
      '{"__proto__":{"polluted":true}}',
      "{not-json",
      "[]",
    ]) {
      const badRes = await adminCall("/agent-lb/api/routing", {
        method: "POST",
        body: badPayload,
      });
      assert.equal(badRes.status, 400, `expected 400 for ${JSON.stringify(badPayload)}`);
      await badRes.text();
    }
    // Zero mutation to config.json or live state!
    assert.equal(await readFile(cfgPath, "utf8"), diskBefore);
    assert.equal(am.distributionMode, routingBefore.distributeSessions);

    // Oversized body -> 413
    const hugeRes = await adminCall("/agent-lb/api/routing", {
      method: "POST",
      body: "x".repeat(70 * 1024),
    });
    assert.equal(hugeRes.status, 413);
    await hugeRes.text();

    // Valid POST /api/routing updates live & disk
    const postRouting = await adminCall("/agent-lb/api/routing", {
      method: "POST",
      body: {
        distributeSessions: "adaptive",
        expiryRouting: { enabled: true, tolerance: 2.0, preempt: false },
        crossProviderFallback: false,
        autoDrainMargin: 0.12,
        circuitBreaker: { failureThreshold: 4, baseOpenMs: 2000 },
        latencyWeight: 0.8,
      },
    });
    assert.equal(postRouting.status, 200);
    const routingAfter = await postRouting.json();
    assert.equal(routingAfter.autoDrainMargin, 0.12);
    assert.equal(routingAfter.circuitBreaker.failureThreshold, 4);
    assert.equal(routingAfter.latencyRouting.latencyWeight, 0.8);
    assert.equal(am.accountDrain.autoDrainMargin, 0.12);
    assert.equal(am.circuitBreaker.opts.failureThreshold, 4);

    // resetDefaults + null circuitBreaker & adaptiveDistribution reset cleanly to defaults
    const resetRes = await adminCall("/agent-lb/api/routing", {
      method: "POST",
      body: { resetDefaults: true, circuitBreaker: null, adaptiveDistribution: null },
    });
    assert.equal(resetRes.status, 200);
    const resetBody = await resetRes.json();
    assert.equal(resetBody.distributeSessions, "adaptive");
    assert.equal(resetBody.crossProviderFallback, true);
    assert.equal(am.circuitBreaker.opts.failureThreshold, DEFAULT_CB_OPTIONS.failureThreshold);
    assert.equal(am.adaptiveOpts.latencyWeight, ADAPTIVE_DEFAULTS.latencyWeight);
    assert.equal(am.latencyTracker.opts.latencyWeight, ADAPTIVE_DEFAULTS.latencyWeight);
    const savedResetDisk = JSON.parse(await readFile(cfgPath, "utf8"));
    assert.equal(savedResetDisk.circuitBreaker, undefined);
    assert.equal(savedResetDisk.adaptiveDistribution, undefined);

    // "even" and "off" modes accepted by POST /api/routing; nested forbidden keys rejected
    const evenRes = await adminCall("/agent-lb/api/routing", {
      method: "POST",
      body: { distributeSessions: "even" },
    });
    assert.equal(evenRes.status, 200);
    assert.equal(am.distributionMode, "even");
    const offRes = await adminCall("/agent-lb/api/routing", {
      method: "POST",
      body: { distributeSessions: "off" },
    });
    assert.equal(offRes.status, 200);
    assert.equal(am.distributionMode, "off");
    const nestedBad = await adminCall("/agent-lb/api/routing", {
      method: "POST",
      body: '{"expiryRouting":{"enabled":true,"nested":[{"__proto__":{"x":1}}]}}',
    });
    assert.equal(nestedBad.status, 400);
    await nestedBad.text();

    // 6. GET/POST /api/routing/rules valid & fail-closed checks
    const getRules = await adminCall("/agent-lb/api/routing/rules");
    assert.equal(getRules.status, 200);
    assert.equal((await getRules.json()).ok, true);

    const diskBeforeRules = await readFile(cfgPath, "utf8");
    for (const badRules of [
      { routes: [{ name: "dup", match: "claude-*" }, { name: "dup", match: "gpt-*" }] },
      { routes: [{ name: "agy-bad", match: "gemini-*", fallbackPools: [{ provider: "anthropic" }] }] },
      { fallbackPolicy: { mode: "explicit", rules: [{ fromModel: "gemini-2.5-pro", toProvider: "anthropic", toModel: "claude-sonnet-4-5" }] } },
      { accountModelMaps: { nonexistent: { "claude-a": "claude-b" } } },
      { accountModelMaps: { A: { "gemini-2.5-pro": "claude-sonnet-4-5" } } },
      { accountModelMaps: "not-object" },
      '{"__proto__":{"x":1}}',
    ]) {
      const badRuleRes = await adminCall("/agent-lb/api/routing/rules", {
        method: "POST",
        body: badRules,
      });
      assert.equal(badRuleRes.status, 400);
      await badRuleRes.text();
    }
    assert.equal(await readFile(cfgPath, "utf8"), diskBeforeRules);

    const okRulesRes = await adminCall("/agent-lb/api/routing/rules", {
      method: "POST",
      body: {
        routes: [{ name: "sonnet-pool", match: "claude-sonnet-*", accounts: ["A", "B"] }],
        fallbackPolicy: { mode: "explicit", rules: [{ fromModel: "claude-sonnet-4-5", toProvider: "codex", toModel: "gpt-5.4" }] },
        blockedModels: ["claude-blocked-*"],
        accountModelMaps: { A: { "claude-alias": "claude-sonnet-4-5" } },
      },
    });
    assert.equal(okRulesRes.status, 200);
    const rulesJson = await okRulesRes.json();
    assert.equal(rulesJson.routes.length, 1);
    assert.deepEqual(rulesJson.blockedModels, ["claude-blocked-*"]);
    assert.deepEqual(rulesJson.accountModelMaps["acct-a"], { "claude-alias": "claude-sonnet-4-5" });
    assert.equal(config.blockedModels[0], "claude-blocked-*");

    // Clear accountModelMaps & fallbackPolicy via null
    const clearRules = await adminCall("/agent-lb/api/routing/rules", {
      method: "POST",
      body: { fallbackPolicy: null, accountModelMaps: { A: null } },
    });
    assert.equal(clearRules.status, 200);
    assert.deepEqual((await clearRules.json()).accountModelMaps, {});

    // 7. POST /api/accounts/reorder invokes remapAfterReorder cleanly
    const sonnetBucket = am._weeklyBucketFor("claude-sonnet-4-5");
    am.beginSession("sess-reorder");
    am.recordSession("sess-reorder", 0, "claude-sonnet-4-5");
    const reorderRes = await adminCall("/agent-lb/api/accounts/reorder", {
      method: "POST",
      body: { order: ["B", "A", "C-codex"] },
    });
    assert.equal(reorderRes.status, 200);
    assert.equal(am.accounts[0].name, "B");
    assert.equal(am.accounts[1].name, "A");
    assert.equal(am.sessionTracker.pinnedAccount("sess-reorder", sonnetBucket), 1);
    am.endSession("sess-reorder", 1);
  });

  test("ROUTE-04: soft account drain preserves pinned sessions, diverts new sessions, engages anti-starvation fallback, and stays distinct from fleet /api/drain", async (t) => {
    const up = await mockUpstream(t, (_req, body, res) => {
      const parsed = JSON.parse(body || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicOkJson(`served-${_req.headers["x-api-key"]}`, parsed.model));
    });

    const { am, adminCall, proxyMessages } = await setupHarness(t, {
      upstream: up.base,
      accounts: [
        { id: "acct-a", name: "A", type: "api-key", apiKey: "key-A", priority: 0 },
        { id: "acct-b", name: "B", type: "api-key", apiKey: "key-B", priority: 0 },
      ],
      amOpts: { distributeSessions: true },
    });

    // Pin session-1 to A
    const first = await proxyMessages({ stream: false, sessionId: "session-1" });
    assert.equal(first.status, 200);
    const firstText = (await first.json()).content[0].text;
    const pinnedAcct = firstText === "served-key-A" ? "A" : "B";
    const otherAcct = pinnedAcct === "A" ? "B" : "A";

    // Soft-drain pinnedAcct + update autoDrainMargin via POST /api/accounts/drain
    const drainRes = await adminCall("/agent-lb/api/accounts/drain", {
      method: "POST",
      body: { account: pinnedAcct, draining: true, reason: "maintenance", autoDrainMargin: 0.1 },
    });
    assert.equal(drainRes.status, 200);
    const drainJson = await drainRes.json();
    assert.equal(drainJson.ok, true);
    assert.equal(drainJson.autoDrainMargin, 0.1);
    assert.equal(drainJson.drain.draining, true);

    // GET /api/accounts/drain reflects state
    const getDrain = await adminCall("/agent-lb/api/accounts/drain");
    assert.equal(getDrain.status, 200);
    const getDrainJson = await getDrain.json();
    assert.equal(getDrainJson.autoDrainMargin, 0.1);

    // Existing pinned session-1 STILL continues on draining pinnedAcct!
    const pinnedFollowup = await proxyMessages({ stream: false, sessionId: "session-1" });
    assert.equal(pinnedFollowup.status, 200);
    assert.equal((await pinnedFollowup.json()).content[0].text, `served-key-${pinnedAcct}`);

    // New session-2 is diverted to healthy otherAcct!
    const newSess = await proxyMessages({ stream: false, sessionId: "session-2" });
    assert.equal(newSess.status, 200);
    assert.equal((await newSess.json()).content[0].text, `served-key-${otherAcct}`);

    // Drain OTHER account too -> anti-starvation fallback STILL serves new session-3 (HTTP 200, NOT 429)
    am.accounts[0].quota.unified7d = 0.7;
    am.accounts[1].quota.unified7d = 0.2;
    const drainOther = await adminCall("/agent-lb/api/accounts/drain", {
      method: "POST",
      body: { account: otherAcct, draining: true },
    });
    assert.equal(drainOther.status, 200);

    const antiStarv = await proxyMessages({ stream: false, sessionId: "session-3" });
    assert.equal(antiStarv.status, 200);
    assert.equal((await antiStarv.json()).content[0].text, "served-key-B");

    // Verify /metrics reports draining gauge = 2
    const metricsText = await (await adminCall("/agent-lb/metrics")).text();
    assert.match(metricsText, /agentlb_accounts_draining 2/);

    // Invalid /api/accounts/drain payloads -> 400 / 404
    assert.equal((await adminCall("/agent-lb/api/accounts/drain", { method: "POST", body: {} })).status, 400);
    assert.equal((await adminCall("/agent-lb/api/accounts/drain", { method: "POST", body: { autoDrainMargin: 0.9 } })).status, 400);
    assert.equal((await adminCall("/agent-lb/api/accounts/drain", { method: "POST", body: { account: "missing", draining: true } })).status, 404);
    assert.equal((await adminCall("/agent-lb/api/accounts/drain", { method: "POST", body: { account: "A", draining: "yes" } })).status, 400);
    assert.equal((await adminCall("/agent-lb/api/accounts/drain", { method: "POST", body: { account: "A", draining: false, reason: 123 } })).status, 400);

    // Distinct from fleet shutdown POST /api/drain (which returns 503 for new proxy traffic)
    const fleetDrain = await adminCall("/agent-lb/api/drain", { method: "POST", body: {} });
    assert.equal(fleetDrain.status, 200);
    const blockedByFleet = await proxyMessages({ stream: false, sessionId: "session-4" });
    assert.equal(blockedByFleet.status, 503);
    await blockedByFleet.text();
  });

  test("ROUTE-05: 100 consecutive POST /api/routing/trace calls perform zero state mutations and leak zero secrets", async (t) => {
    const secretClientKey = "tc-top-secret-client-value-xyz";
    const { am, clientUsage, adminCall } = await setupHarness(t, {
      accounts: [
        { id: "acct-1", name: "A1", type: "api-key", apiKey: "sk-secret-account-1", priority: 0 },
        { id: "acct-2", name: "A2", type: "api-key", apiKey: "sk-secret-account-2", priority: 0 },
      ],
      clientKeys: [
        {
          name: "trace-client",
          key: secretClientKey,
          maxRpm: 5,
          routingPolicy: { preferredAccounts: ["A2"] },
        },
      ],
    });
    am.accounts[0].quota.unified7d = 0.4;
    am.accounts[1].quota.unified7d = 0.2;

    const snapshotState = () =>
      JSON.stringify({
        currentIndex: am.currentIndex,
        accounts: am.accounts.map((a) => ({
          index: a.index,
          disabled: a.disabled,
          quota: a.quota,
          inFlight: a.inFlight,
        })),
        sessions: [...am.sessionTracker.sessions.entries()],
        cb: am.accounts.map((a) => am.circuitBreaker.statusForAccount(stableAccountKey(a))),
        drain: am.accountDrain.manualKeys(),
        usage: clientUsage.export(),
      });

    const before = snapshotState();
    let lastTrace = null;
    for (let i = 0; i < 100; i++) {
      const res = await adminCall("/agent-lb/api/routing/trace", {
        method: "POST",
        body: {
          model: "claude-sonnet-4-5",
          provider: "anthropic",
          sessionId: "unseen-session",
          client: "trace-client",
          exclude: i % 2 === 0 ? [] : ["A1"],
        },
      });
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.ok(!raw.includes(secretClientKey), "must never leak client secret key");
      assert.ok(!raw.includes("sk-secret-account-1"), "must never leak account apiKey");
      assert.ok(!raw.includes(ADMIN_KEY), "must never leak admin key");
      lastTrace = JSON.parse(raw);
    }

    assert.equal(snapshotState(), before, "100 trace calls must produce zero state mutations");
    assert.equal(lastTrace.ok, true);
    assert.equal(lastTrace.dryRun, true);
    assert.equal(lastTrace.selected.name, "A2");
    assert.equal(lastTrace.rpm.limit, 5);
    assert.equal(lastTrace.rpm.current, 0);
  });

  test("ROUTE-06: per-key maxRpm enforces 429 + Retry-After before usage counters and surfaces in /metrics and /api/routing/trace", async (t) => {
    const up = await mockUpstream(t, (_req, body, res) => {
      const parsed = JSON.parse(body || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicOkJson("ok", parsed.model));
    });

    const rpmSecret = "tc-rpm-limited-secret-0704";
    const { base, clientUsage, adminCall, proxyMessages } = await setupHarness(t, {
      upstream: up.base,
      accounts: [{ id: "acct-a", name: "A", type: "api-key", apiKey: "key-A" }],
      clientKeys: [{ name: "bursty", key: rpmSecret, maxRpm: 2 }],
    });

    // First 2 requests succeed
    for (let i = 0; i < 2; i++) {
      const r = await proxyMessages({ key: rpmSecret, stream: false });
      assert.equal(r.status, 200);
      await r.text();
    }
    assert.equal(clientUsage.getClient("bursty").requests, 2);

    // 3rd request -> HTTP 429 + numeric Retry-After BEFORE usageRecorder.recordRequest()
    const r3 = await proxyMessages({ key: rpmSecret, stream: false });
    assert.equal(r3.status, 429);
    const retryAfter = Number(r3.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1);
    assert.match(await r3.text(), /rate_limit_error/);
    assert.equal(clientUsage.getClient("bursty").requests, 2, "RPM-denied request must not increment usageRecorder");

    // AGY gemini-* request from same RPM-exhausted key is ALSO gated before AGY handler!
    const rAgy = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rpmSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "gemini-2.5-pro", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rAgy.status, 429);
    await rAgy.text();

    // /metrics exposes agentlb_rpm_limited_total
    const metricsRes = await adminCall("/agent-lb/metrics");
    const metricsText = await metricsRes.text();
    assert.match(metricsText, /agentlb_rpm_limited_total\{client="bursty"\} 2/);

    // /api/routing/trace reports rpm blocked WITHOUT incrementing counter
    const traceRes = await adminCall("/agent-lb/api/routing/trace", {
      method: "POST",
      body: { model: "claude-sonnet-4-5", client: "bursty" },
    });
    const traceJson = await traceRes.json();
    assert.equal(traceJson.rpm.allowed, false);
    assert.equal(traceJson.blockedBy.stage, "rpmLimit");

    const metricsAfterTrace = await (await adminCall("/agent-lb/metrics")).text();
    assert.match(metricsAfterTrace, /agentlb_rpm_limited_total\{client="bursty"\} 2/);
  });

  test("Bulk transactional actions (enable, disable, priority, drain, undrain, reset-cb, probe) + rollback + strict read-only AGY probe", async (t) => {
    const probedAccounts = [];
    const fakeAgyStore = {
      list() {
        return [
          {
            id: "agy-0123456789ab",
            email: "agy-user@example.com",
            name: "agy-primary",
            enabled: true,
            diagnostics: {
              status: "available",
              routingStatus: "available",
              checkedAt: 1700000000000,
            },
            nextCheckAt: 1700000900000,
            failures: 0,
          },
        ];
      },
      flush() {},
    };

    const { cfgPath, am, adminCall } = await setupHarness(t, {
      accounts: [
        { id: "acct-a", name: "A", type: "api-key", apiKey: "key-A", priority: 0 },
        { id: "acct-b", name: "B", type: "api-key", apiKey: "key-B", priority: 0 },
      ],
      hooks: {
        agyStore: fakeAgyStore,
        agyChecks: { start() {}, stop() {} },
        probeAccount: async (acct) => {
          probedAccounts.push(acct.name);
          if (acct.name === "B") throw new Error("quota endpoint temporary 500");
          return { status: "ok" };
        },
      },
    });

    // 1. Atomic rollback: unknown target aborts with 404 and ZERO mutations
    const diskBefore = await readFile(cfgPath, "utf8");
    const badTarget = await adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: { action: "disable", accounts: ["A", "does-not-exist"] },
    });
    assert.equal(badTarget.status, 404);
    assert.equal(am.accounts[0].disabled, false);
    assert.equal(await readFile(cfgPath, "utf8"), diskBefore);

    // 2. AGY account rejected on non-probe mutating actions (400, zero mutations)
    const agyMutate = await adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: { action: "disable", accounts: ["A", "agy-0123456789ab"] },
    });
    assert.equal(agyMutate.status, 400);
    assert.equal(am.accounts[0].disabled, false);

    // 3. Invalid validation cases (bad action, empty list, >200 targets, bad priority, bad family/reason, malformed/huge body)
    for (const badBody of [
      { action: "nope", accounts: ["A"] },
      { action: "enable", accounts: [] },
      { action: "enable", accounts: Array.from({ length: 201 }, (_, i) => `a-${i}`) },
      { action: "enable", accounts: [""] },
      { action: "priority", accounts: ["A"], value: 1.5 },
      { action: "reset-cb", accounts: ["A"], family: "" },
      { action: "drain", accounts: ["A"], reason: 99 },
      "[]",
      "{bad",
    ]) {
      const r = await adminCall("/agent-lb/api/accounts/bulk", { method: "POST", body: badBody });
      assert.equal(r.status, 400);
      await r.text();
    }
    const huge = await adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: "a".repeat(70 * 1024),
    });
    assert.equal(huge.status, 413);
    await huge.text();

    // 4. Valid config-persisted actions: disable, enable, priority (with deduplication)
    const disRes = await adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: { action: "disable", accounts: ["A", "A", "B"] },
    });
    assert.equal(disRes.status, 200);
    assert.equal((await disRes.json()).count, 2);
    assert.equal(am.accounts[0].disabled, true);
    assert.equal(am.accounts[1].disabled, true);

    const enRes = await adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: { action: "enable", accounts: ["acct-a", "B"] },
    });
    assert.equal(enRes.status, 200);
    assert.equal(am.accounts[0].disabled, false);

    const prioRes = await adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: { action: "priority", accounts: ["A", "B"], value: 3 },
    });
    assert.equal(prioRes.status, 200);
    assert.equal(am.accounts[0].priority, 3);
    const savedDisk = JSON.parse(await readFile(cfgPath, "utf8"));
    assert.equal(savedDisk.accounts[0].priority, 3);

    // 5. Runtime actions: drain, undrain, reset-cb
    const drRes = await adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: { action: "drain", accounts: ["A", "B"], reason: "rolling" },
    });
    assert.equal(drRes.status, 200);
    assert.equal(am.accountDrain.inspect(am.accounts[0]).draining, true);

    const udrRes = await adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: { action: "undrain", accounts: ["A", "B"] },
    });
    assert.equal(udrRes.status, 200);
    assert.equal(am.accountDrain.inspect(am.accounts[0]).draining, false);

    am.recordCircuitFailure(am.accounts[0], "claude-sonnet-4-5", { status: 503 });
    am.recordCircuitFailure(am.accounts[0], "claude-sonnet-4-5", { status: 503 });
    am.recordCircuitFailure(am.accounts[0], "claude-sonnet-4-5", { status: 503 });
    assert.equal(am.circuitBreaker.inspect("acct-a", "sonnet").state, "open");
    const rcbRes = await adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: { action: "reset-cb", accounts: ["A"], family: "sonnet" },
    });
    assert.equal(rcbRes.status, 200);
    assert.equal(am.circuitBreaker.inspect("acct-a", "sonnet").state, "closed");

    // 6. Probe action: calls hooks.probeAccount for pool accounts, STRICTLY read-only for AGY (zero live probe!)
    const probeRes = await adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: { action: "probe", accounts: ["A", "B", "agy-0123456789ab"] },
    });
    assert.equal(probeRes.status, 200);
    const probeJson = await probeRes.json();
    assert.equal(probeJson.count, 3);
    assert.deepEqual(probedAccounts, ["A", "B"]);
    assert.equal(probeJson.results[0].ok, true);
    assert.equal(probeJson.results[1].ok, false);
    const agyResult = probeJson.results[2];
    assert.equal(agyResult.provider, "agy");
    assert.equal(agyResult.readOnly, true);
    assert.equal(agyResult.skippedLiveProbe, true);
    assert.equal(agyResult.diagnostics.status, "available");

    // 7. Probe without hooks.probeAccount + AGY account with null diagnostics
    const noProberHarness = await setupHarness(t, {
      accounts: [{ id: "acct-x", name: "X", type: "api-key", apiKey: "key-X" }],
      hooks: {
        agyStore: {
          list: () => [{ id: "agy-fedcba987654", email: "no-diag@example.com", name: null, diagnostics: null }],
          flush() {},
        },
        agyChecks: { start() {}, stop() {} },
      },
    });
    const noProberRes = await noProberHarness.adminCall("/agent-lb/api/accounts/bulk", {
      method: "POST",
      body: { action: "probe", accounts: ["X", "no-diag@example.com"] },
    });
    assert.equal(noProberRes.status, 200);
    const noProberJson = await noProberRes.json();
    assert.equal(noProberJson.results[0].reason, "prober-unavailable");
    assert.equal(noProberJson.results[1].readOnly, true);
    assert.equal(noProberJson.results[1].diagnostics, null);
  });

  test("T-07-13 & T-07-14 Negative RBAC/CSRF Matrix & Cache-Control: no-store across all 6 new control endpoints", async (t) => {
    const { base } = await setupHarness(t, {
      accounts: [{ id: "acct-a", name: "A", type: "api-key", apiKey: "key-A" }],
    });

    const matrix = [
      { method: "GET", path: "/agent-lb/api/routing" },
      { method: "POST", path: "/agent-lb/api/routing", body: { crossProviderFallback: true } },
      { method: "GET", path: "/agent-lb/api/routing/rules" },
      { method: "POST", path: "/agent-lb/api/routing/rules", body: { routes: [] } },
      { method: "POST", path: "/agent-lb/api/routing/trace", body: { model: "claude-sonnet-4-5" } },
      { method: "GET", path: "/agent-lb/api/accounts/drain" },
      { method: "POST", path: "/agent-lb/api/accounts/drain", body: { account: "A", draining: false } },
      { method: "POST", path: "/agent-lb/api/accounts/bulk", body: { action: "undrain", accounts: ["A"] } },
      { method: "POST", path: "/agent-lb/api/keys/policy", body: { name: "workstation", maxRpm: 60 } },
    ];

    for (const route of matrix) {
      // 1. Delegated non-admin client key MUST receive HTTP 403
      const nonAdmin = await fetch(`${base}${route.path}`, {
        method: route.method,
        headers: {
          authorization: `Bearer ${CLIENT_KEY_PLAIN}`,
          ...(route.body ? { "content-type": "application/json" } : {}),
        },
        ...(route.body ? { body: JSON.stringify(route.body) } : {}),
      });
      assert.equal(nonAdmin.status, 403, `delegated key must get 403 on ${route.method} ${route.path}`);
      await nonAdmin.text();

      // 2. Cross-site CSRF request MUST receive HTTP 403 even with admin master key
      const crossSite = await fetch(`${base}${route.path}`, {
        method: route.method,
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          "sec-fetch-site": "cross-site",
          ...(route.body ? { "content-type": "application/json" } : {}),
        },
        ...(route.body ? { body: JSON.stringify(route.body) } : {}),
      });
      assert.equal(crossSite.status, 403, `cross-site request must get 403 on ${route.method} ${route.path}`);
      await crossSite.text();

      // 3. Authorized same-origin admin call MUST set Cache-Control: no-store
      const authorized = await fetch(`${base}${route.path}`, {
        method: route.method,
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          "sec-fetch-site": "same-origin",
          ...(route.body ? { "content-type": "application/json" } : {}),
        },
        ...(route.body ? { body: JSON.stringify(route.body) } : {}),
      });
      assert.equal(authorized.status, 200, `admin must get 200 on ${route.method} ${route.path}`);
      assert.equal(
        authorized.headers.get("cache-control"),
        "no-store",
        `Cache-Control: no-store required on ${route.method} ${route.path}`,
      );
      await authorized.text();
    }
  });

  test("ProxyMetrics backward compatibility, label escaping, and bounded rpmLimited map", () => {
    const m = new ProxyMetrics();
    // Backward-compatible render() with no args omits extra gauges/counters when unused
    const plain = m.render();
    assert.ok(!plain.includes("agentlb_rpm_limited_total"));
    assert.ok(!plain.includes("agentlb_circuit_breakers_open"));
    assert.ok(!plain.includes("agentlb_accounts_draining"));

    // Label escaping & bounded cap (1000 keys)
    for (let i = 0; i < 1005; i++) {
      m.recordRpmLimit(`client-${i}`);
    }
    assert.equal(m.rpmLimited.size, 1000);
    m.recordRpmLimit('weird"name\\line\nbreak');
    const rendered = m.render({ openCircuitBreakers: 2, drainingAccounts: 1 });
    assert.match(rendered, /agentlb_rpm_limited_total\{client="weird\\"name\\\\line\\nbreak"\} 1/);
    assert.match(rendered, /agentlb_circuit_breakers_open 2/);
    assert.match(rendered, /agentlb_accounts_draining 1/);

    const ring = new RecentRingBuffer(2);
    assert.equal(ring.shift(), undefined);
    ring.push({ at: 1 });
    ring.push({ at: 2 });
    ring.push({ at: 3 });
    assert.equal(ring.length, 2);
    assert.deepEqual(ring.shift(), { at: 2 });
    ring.clear();
    assert.equal(ring.length, 0);
  });

  test("Review regressions: allowedProviders returns 403, _selectProbe/_selectNext enforce accountPool & CB, and classifyCircuitFailure traverses err.cause.errors", async (t) => {
    const up = await mockUpstream(t, (_req, body, res) => {
      const parsed = JSON.parse(body || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicOkJson("ok", parsed.model));
    });
    const codexOnlyKey = "tc-codex-only-key-0704";
    const { am, proxyMessages } = await setupHarness(t, {
      upstream: up.base,
      accounts: [
        { id: "acct-a", name: "A", type: "api-key", apiKey: "key-A", priority: 0 },
        { id: "acct-b", name: "B", type: "api-key", apiKey: "key-B", priority: 0 },
      ],
      clientKeys: [
        { name: "codex-only", key: codexOnlyKey, allowedProviders: ["codex"] },
      ],
      amOpts: { distributeSessions: false, crossProviderFallback: false },
    });

    // 1. Disallowed provider returns 403 (not 429)
    const deniedProv = await proxyMessages({
      key: codexOnlyKey,
      model: "claude-sonnet-4-5",
      stream: false,
    });
    assert.equal(deniedProv.status, 403);
    await deniedProv.text();

    // 2. _selectProbe enforces accountPool and circuitBreaker
    am.accounts[0].quota.unified7d = 0.99;
    am.accounts[1].quota.unified7d = 0.99;
    am._nextProbeAt = 0;
    am.recordCircuitFailure(am.accounts[0], "claude-sonnet-4-5", { status: 503 });
    am.recordCircuitFailure(am.accounts[0], "claude-sonnet-4-5", { status: 503 });
    am.recordCircuitFailure(am.accounts[0], "claude-sonnet-4-5", { status: 503 });
    const prevPolicy = am._activeRoutingPolicy;
    try {
      am._activeRoutingPolicy = { accountPool: ["A"] };
      assert.equal(am._selectProbe(null, "claude-sonnet-4-5"), null, "must not probe open-CB A or out-of-pool B");

      // 3. _selectNext soonest-reset fallback enforces accountPool, capExceeded, and circuitBreaker
      am.accounts[0].status = "throttled";
      am.accounts[0].rateLimitedUntil = Date.now() - 1000;
      am.accounts[1].status = "throttled";
      am.accounts[1].rateLimitedUntil = Date.now() - 1000;
      assert.equal(am._selectNext(null, "claude-sonnet-4-5"), null, "must not resurrect open-CB A or out-of-pool B");
    } finally {
      am._activeRoutingPolicy = prevPolicy;
    }

    // 4. classifyCircuitFailure traverses err.cause.errors (fetch AggregateError)
    const aggCause = new Error("fetch failed", {
      cause: { errors: [{ code: "ENOTFOUND" }] },
    });
    const hostResult = classifyCircuitFailure({
      err: aggCause,
      otherHostAvailable: false,
    });
    assert.equal(hostResult.trips, false);
    assert.equal(hostResult.reason, "host-transient");
  });
});
