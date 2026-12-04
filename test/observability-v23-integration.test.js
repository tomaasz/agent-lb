// End-to-end Phase 8 integration, StateWriter persistence, passive AGY boundary,
// negative RBAC/CSRF/security-header matrix, SSRF/redirect refusal, and TLS SMTP +
// HTTPS webhook delivery verification suite (`OBS-01`..`OBS-05`).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { createHmac } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProxyServer } from "../src/server.js";
import { AccountManager } from "../src/account-manager.js";
import { ClientUsageTracker } from "../src/client-usage.js";
import { AnalyticsStore } from "../src/analytics-store.js";
import { RequestInspector } from "../src/request-inspector.js";
import { StateWriter } from "../src/state-writer.js";
import { saveState, loadState } from "../src/config.js";
import { getQueueStats } from "../src/agy-gateway.js";
import { handleObservabilityControl } from "../src/control-observability.js";
import { generateCertChain } from "../src/x509.js";
import { stableAccountKey } from "../src/account-id.js";

const ADMIN_KEY = "tc-admin-master-secret-0804";
const CLIENT_KEY_PLAIN = "tc-client-delegated-secret-0804";
const CLIENT_KEY_RPM = "tc-client-rpm-limited-0804";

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
    seen.push({
      url: req.url,
      method: req.method,
      auth: req.headers.authorization || null,
      apiKey: req.headers["x-api-key"] || null,
      body,
    });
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
        usage: {
          input_tokens: 120,
          output_tokens: 1,
          cache_read_input_tokens: 300,
          cache_creation_input_tokens: 50,
        },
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
      usage: { output_tokens: 45 },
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
    usage: {
      input_tokens: 80,
      output_tokens: 25,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 10,
    },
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
    autoListen = true,
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "agentlb-0804-"));
  const cfgPath = join(dir, "config.json");
  const prior = process.env.AGENT_LB_CONFIG;
  process.env.AGENT_LB_CONFIG = cfgPath;

  const config = {
    proxy: {
      apiKey: ADMIN_KEY,
      clientKeys: [
        { name: "workstation", key: CLIENT_KEY_PLAIN },
        { name: "rpm-client", key: CLIENT_KEY_RPM, maxRpm: 1 },
        ...clientKeys,
      ],
    },
    upstream,
    switchThreshold: 0.98,
    distributeSessions: amOpts.distributeSessions ?? "off",
    expiryRouting: amOpts.expiryRouting ?? {
      enabled: false,
      tolerance: 1.5,
      preempt: false,
    },
    crossProviderFallback: amOpts.crossProviderFallback ?? true,
    autoHealthCheck: { enabled: false },
    agy: {
      checksEnabled: false,
      accountsPath: join(dir, "agy-accounts.json"),
      homesDir: join(dir, "agy-homes"),
    },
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

  let base = null;
  const start = async () => {
    if (!base) base = await serve(t, server);
    return base;
  };
  if (autoListen) {
    await start();
  } else {
    t.after(async () => {
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      } else {
        server.requestInspector?.closeAll?.();
        server.alertNotifier?.stop?.();
        server.healthChecker?.stop?.();
      }
    });
  }

  t.after(async () => {
    if (prior === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = prior;
    await rm(dir, { recursive: true, force: true });
  });

  const adminCall = (path, { method, body, rawBody, headers = {} } = {}) => {
    const reqHeaders = {
      "x-api-key": ADMIN_KEY,
      ...headers,
    };
    let payload;
    if (rawBody !== undefined) {
      reqHeaders["content-type"] ||= "application/json";
      payload = rawBody;
    } else if (body !== undefined) {
      reqHeaders["content-type"] ||= "application/json";
      payload = JSON.stringify(body);
    }
    return fetch(`${base}${path}`, {
      method: method || (payload !== undefined ? "POST" : "GET"),
      headers: reqHeaders,
      body: payload,
    });
  };

  const clientCall = (
    path,
    { method, body, key = CLIENT_KEY_PLAIN, headers = {} } = {},
  ) =>
    fetch(`${base}${path}`, {
      method: method || (body !== undefined ? "POST" : "GET"),
      headers: {
        "x-api-key": key,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  return {
    dir,
    cfgPath,
    config,
    am,
    clientUsage,
    server,
    start,
    get base() {
      return base;
    },
    adminCall,
    clientCall,
  };
}

function openSseStream(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const events = [];
    let raw = "";
    let buf = "";
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
          buf += chunk;
          let sep;
          while ((sep = buf.indexOf("\n\n")) !== -1) {
            const frame = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            if (!frame || frame.startsWith(":")) continue;
            const parsed = { id: null, event: null, data: null };
            for (const line of frame.split("\n")) {
              if (line.startsWith("id:")) parsed.id = Number(line.slice(3).trim());
              else if (line.startsWith("event:")) parsed.event = line.slice(6).trim();
              else if (line.startsWith("data:")) parsed.data = JSON.parse(line.slice(5).trim());
            }
            events.push(parsed);
          }
        });
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          events,
          get raw() {
            return raw;
          },
          close: () => {
            req.destroy();
            res.destroy();
          },
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

function startHttpsServer(t, { cert, key }, handler) {
  return new Promise((resolve) => {
    const server = https.createServer({ cert, key }, handler);
    server.listen(0, "127.0.0.1", () => {
      t.after(() => {
        server.closeAllConnections?.();
        return new Promise((done) => server.close(done));
      });
      resolve({ server, port: server.address().port });
    });
  });
}

function startStarttlsSmtpServer(
  t,
  { cert, key, expectedUser = null, expectedPass = null } = {},
) {
  const messages = [];
  let tlsUpgraded = false;
  let authOk = false;

  return new Promise((resolve) => {
    const server = net.createServer((initialSock) => {
      let sock = initialSock;
      let secured = false;
      let inData = false;
      let dataBuf = "";
      let lineBuf = "";
      let current = { from: null, to: [], data: "" };

      sock.on("error", () => {});
      const write = (line) => {
        if (!sock.destroyed) sock.write(`${line}\r\n`);
      };

      const processLine = (line) => {
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO ")) {
          write("250-localhost mock SMTP");
          if (!secured) write("250-STARTTLS");
          if (secured && expectedUser) write("250-AUTH PLAIN");
          write("250 OK");
          return;
        }
        if (upper === "STARTTLS" && !secured) {
          write("220 Ready for TLS");
          sock.removeListener("data", onData);
          const tlsSock = new tls.TLSSocket(sock, { isServer: true, cert, key });
          tlsSock.on("error", () => {});
          sock = tlsSock;
          secured = true;
          tlsUpgraded = true;
          tlsSock.on("data", onData);
          return;
        }
        if (upper.startsWith("AUTH PLAIN ")) {
          const decoded = Buffer.from(line.slice(11).trim(), "base64").toString("utf8");
          const parts = decoded.split("\0");
          if (parts[1] === expectedUser && parts[2] === expectedPass) {
            authOk = true;
            write("235 2.7.0 Authentication successful");
          } else {
            write("535 5.7.8 Invalid credentials");
          }
          return;
        }
        if (upper.startsWith("MAIL FROM:")) {
          current = { from: line.slice(10).trim(), to: [], data: "" };
          write("250 OK");
          return;
        }
        if (upper.startsWith("RCPT TO:")) {
          current.to.push(line.slice(8).trim());
          write("250 OK");
          return;
        }
        if (upper === "DATA") {
          inData = true;
          dataBuf = "";
          write("354 End data with <CR><LF>.<CR><LF>");
          return;
        }
        if (upper === "QUIT") {
          write("221 Bye");
          sock.end();
          return;
        }
        write("250 OK");
      };

      const onData = (chunk) => {
        const text = chunk.toString("utf8");
        if (inData) {
          dataBuf += text;
          const endIdx = dataBuf.indexOf("\r\n.\r\n");
          if (endIdx !== -1) {
            inData = false;
            current.data = dataBuf.slice(0, endIdx);
            messages.push(current);
            dataBuf = "";
            write("250 OK queued");
          }
          return;
        }
        lineBuf += text;
        let idx;
        while ((idx = lineBuf.indexOf("\r\n")) !== -1) {
          const line = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 2);
          processLine(line);
          if (inData && lineBuf.length > 0) {
            const rem = lineBuf;
            lineBuf = "";
            onData(Buffer.from(rem, "utf8"));
            break;
          }
        }
      };

      sock.on("data", onData);
      write("220 localhost ESMTP mock");
    });

    server.listen(0, "127.0.0.1", () => {
      t.after(() => {
        server.closeAllConnections?.();
        return new Promise((done) => server.close(done));
      });
      resolve({
        port: server.address().port,
        messages,
        get tlsUpgraded() {
          return tlsUpgraded;
        },
        get authOk() {
          return authOk;
        },
      });
    });
  });
}

describe("Phase 8 Observability Backend E2E Integration", () => {
  test("OBS-01: live SSE inspector captures 503 failover, RPM 429, AGY completion, multi-field filters, Last-Event-ID resume, subscriber cap, and zero secrets/bodies", async (t) => {
    const upA = await mockUpstream(t, (_req, _body, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "transient 503 on A" } }));
    });
    const upB = await mockUpstream(t, (_req, _body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(anthropicOkSse("TOP_SECRET_REPLY_ABC", "claude-sonnet-4-5"));
    });

    // Local mock AGY worker (no child process spawned).
    const agyWorker = http.createServer(async (req, res) => {
      for await (const c of req) void c;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-agy-1",
          object: "chat.completion",
          model: "gemini-2.5-pro",
          choices: [{ index: 0, message: { role: "assistant", content: "AGY_SECRET_BODY" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 33, completion_tokens: 17 },
        }),
      );
    });
    await serve(t, agyWorker);
    const agyWorkerPort = agyWorker.address().port;

    const mockAgyStore = {
      data: {
        accounts: [
          { id: "agy-000000000001", email: "agy@example.com", name: "agy-one", enabled: true },
        ],
      },
      pick: (excluded) =>
        excluded.has("agy-000000000001")
          ? null
          : { id: "agy-000000000001", email: "agy@example.com", name: "agy-one", enabled: true },
      list: () => mockAgyStore.data.accounts,
      recordSuccess: () => {},
      recordRequest: () => {},
      recordEvent: () => {},
      flush: async () => {},
    };
    const mockAgyPool = {
      queued: 0,
      maxQueued: 16,
      busy: () => 0,
      acquire: async () => ({
        port: agyWorkerPort,
        token: "worker-secret-token-xyz",
        release: () => {},
      }),
      stopAll: () => {},
    };
    const mockAgyCatalog = {
      list: async () => [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
      resolveAlias: (m) => (m === "gemini-2.5-pro" ? "gemini-2.5-pro" : null),
      supportsAccount: () => true,
    };

    const h = await setupHarness(t, {
      accounts: [
        { id: "acc-a", name: "A", type: "api_key", apiKey: "sk-ant-secret-a", upstream: upA.base },
        { id: "acc-b", name: "B", type: "api_key", apiKey: "sk-ant-secret-b", upstream: upB.base },
      ],
      hooks: {
        agyStore: mockAgyStore,
        agyPool: mockAgyPool,
        agyModels: mockAgyCatalog,
        agyChecks: { stop: () => {} },
      },
    });

    // 1. Open live SSE inspector stream BEFORE traffic.
    const stream = await openSseStream(`${h.base}/api/inspector/stream`, {
      "x-api-key": ADMIN_KEY,
    });
    t.after(() => stream.close());

    assert.equal(stream.statusCode, 200);
    assert.match(stream.headers["content-type"], /text\/event-stream/i);
    assert.equal(stream.headers["cache-control"], "no-store");
    assert.equal(stream.headers["x-accel-buffering"], "no");

    // 2. Send a proxied request with sensitive prompt, cookie, and query string that fails over A -> B.
    const proxyRes = await h.clientCall(
      "/v1/messages?api_key=LEAKED_QUERY_SECRET&debug=1",
      {
        headers: {
          cookie: "aglb_session=SUPER_SECRET_COOKIE",
          "x-claude-code-session-id": "sess-1234567890-tail-secret",
        },
        body: {
          model: "claude-sonnet-4-5",
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "TOP_SECRET_PROMPT_XYZ" }],
        },
      },
    );
    assert.equal(proxyRes.status, 200);
    const proxyText = await proxyRes.text();
    assert.match(proxyText, /TOP_SECRET_REPLY_ABC/);

    // 3. Trigger RPM 429 (maxRpm: 1 -> 1st succeeds, 2nd returns 429).
    const rpmOk = await h.clientCall("/v1/messages", {
      key: CLIENT_KEY_RPM,
      body: { model: "claude-sonnet-4-5", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(rpmOk.status, 200);
    await rpmOk.text();

    const rpm429 = await h.clientCall("/v1/messages", {
      key: CLIENT_KEY_RPM,
      body: { model: "claude-sonnet-4-5", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi2" }] },
    });
    assert.equal(rpm429.status, 429);
    await rpm429.text();

    // 4. Trigger an AGY /v1/chat/completions completion.
    const agyRes = await h.clientCall("/v1/chat/completions", {
      body: {
        model: "gemini-2.5-pro",
        stream: false,
        messages: [{ role: "user", content: "AGY_PROMPT_SECRET" }],
      },
    });
    assert.equal(agyRes.status, 200);
    await agyRes.json();

    // Wait for all 4 events on the live SSE stream.
    await waitFor(() => stream.events.length >= 4);
    assert.equal(stream.events[0].event, "request");

    // 5. Verify HTTP query + multi-field filtering + bare alias.
    const allRes = await h.adminCall("/api/inspector/requests");
    assert.equal(allRes.status, 200);
    assert.equal(allRes.headers.get("cache-control"), "no-store");
    const allJson = await allRes.json();
    assert.equal(allJson.ok, true);
    assert.equal(allJson.items.length, 4);
    assert.equal(allJson.stats.totalRecorded, 4);

    // Check failover record details (filter by workstation client since items are newest-first).
    const failoverRec = allJson.items.find(
      (r) => r.failoverReason === "upstream-5xx" && r.client === "workstation",
    );
    assert.ok(failoverRec, "expected 503 failover record");
    assert.equal(failoverRec.account, "B");
    assert.equal(failoverRec.accountId, "acc-b");
    assert.equal(failoverRec.status, 200);
    assert.equal(failoverRec.path, "/v1/messages");
    assert.equal(failoverRec.client, "workstation");
    assert.equal(failoverRec.sessionIdPrefix, "sess-1234567");
    assert.equal(failoverRec.failoverCount, 1);
    assert.equal(failoverRec.attempts.length, 1);
    assert.equal(failoverRec.attempts[0].account, "A");
    assert.equal(failoverRec.attempts[0].status, 503);
    assert.equal(failoverRec.attempts[0].reason, "upstream-5xx");
    assert.equal(failoverRec.inputTokens, 120);
    assert.equal(failoverRec.outputTokens, 45);
    assert.equal(failoverRec.cacheReadTokens, 300);
    assert.equal(failoverRec.cacheCreationTokens, 50);
    assert.ok(failoverRec.ttftMs !== null && failoverRec.ttftMs >= 0);

    // Check RPM 429 record.
    const rpmRec = allJson.items.find((r) => r.failoverReason === "rpm-limit");
    assert.ok(rpmRec, "expected rpm-limit 429 record");
    assert.equal(rpmRec.status, 429);
    assert.equal(rpmRec.account, "(rpm-limited)");

    // Check AGY completion record.
    const agyRec = allJson.items.find((r) => r.provider === "agy");
    assert.ok(agyRec, "expected AGY completion record");
    assert.equal(agyRec.status, 200);
    assert.equal(agyRec.account, "agy-one");
    assert.equal(agyRec.finalModel, "gemini-2.5-pro");
    assert.equal(agyRec.inputTokens, 33);
    assert.equal(agyRec.outputTokens, 17);

    // Multi-field filters + bare alias.
    const filteredRes = await h.adminCall(
      "/inspector/requests?model=sonnet&account=B&client=workstation&statusClass=2xx&minLatencyMs=0&failoverReason=upstream-5xx&limit=10",
    );
    assert.equal(filteredRes.status, 200);
    const filtered = await filteredRes.json();
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0].id, failoverRec.id);

    // Last-Event-ID resume replays missed events in chronological order.
    const resumeStream = await openSseStream(`${h.base}/api/inspector/stream`, {
      "x-api-key": ADMIN_KEY,
      "Last-Event-ID": String(failoverRec.id),
    });
    t.after(() => resumeStream.close());
    await waitFor(() => resumeStream.events.length >= 3);
    assert.ok(resumeStream.events.every((e) => e.id > failoverRec.id));

    // Zero secrets / prompts / bodies leaked in HTTP JSON or SSE payloads.
    const combinedPayload = JSON.stringify(allJson) + stream.raw + resumeStream.raw;
    for (const forbidden of [
      "TOP_SECRET_PROMPT_XYZ",
      "TOP_SECRET_REPLY_ABC",
      "AGY_PROMPT_SECRET",
      "AGY_SECRET_BODY",
      "SUPER_SECRET_COOKIE",
      "LEAKED_QUERY_SECRET",
      "worker-secret-token-xyz",
      "sk-ant-secret-a",
      "sk-ant-secret-b",
      CLIENT_KEY_PLAIN,
      ADMIN_KEY,
    ]) {
      assert.ok(
        !combinedPayload.includes(forbidden),
        `inspector payload must never contain "${forbidden}"`,
      );
    }

    // Subscriber capacity cap returns 503 + Retry-After.
    const cappedHarness = await setupHarness(t, {
      hooks: { requestInspector: new RequestInspector({ maxSubscribers: 1 }) },
    });
    const firstSub = await openSseStream(`${cappedHarness.base}/api/inspector/stream`, {
      "x-api-key": ADMIN_KEY,
    });
    t.after(() => firstSub.close());
    assert.equal(firstSub.statusCode, 200);

    const cappedRes = await cappedHarness.adminCall("/api/inspector/stream");
    assert.equal(cappedRes.status, 503);
    assert.equal(cappedRes.headers.get("retry-after"), "5");
    const cappedJson = await cappedRes.json();
    assert.equal(cappedJson.ok, false);
  });

  test("OBS-02: live proxy traffic populates 24h/7d analytics rollups and survives restart via StateWriter + state.json", async (t) => {
    const up = await mockUpstream(t, (_req, _body, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "anthropic-ratelimit-unified-7d-utilization": "0.55",
      });
      res.end(anthropicOkJson("hello analytics"));
    });

    const analytics1 = new AnalyticsStore();
    let dirtyCount = 0;
    const h1 = await setupHarness(t, {
      accounts: [
        { id: "acc-1", name: "acct-alpha", type: "api_key", apiKey: "sk-ant-1", upstream: up.base },
      ],
      hooks: {
        analyticsStore: analytics1,
        markStateDirty: () => {
          dirtyCount += 1;
        },
      },
    });

    // Send 2 proxied requests (1 from workstation client key, 1 from admin key).
    const r1 = await h1.clientCall("/v1/messages", {
      body: { model: "claude-sonnet-4-5", max_tokens: 32, messages: [{ role: "user", content: "one" }] },
    });
    assert.equal(r1.status, 200);
    await r1.json();

    const r2 = await h1.adminCall("/v1/messages", {
      body: { model: "claude-sonnet-4-5", max_tokens: 32, messages: [{ role: "user", content: "two" }] },
    });
    assert.equal(r2.status, 200);
    await r2.json();

    assert.ok(dirtyCount >= 2, "expected hooks.markStateDirty to be called on analytics writes");

    const q24Res = await h1.adminCall("/api/analytics?range=24h");
    assert.equal(q24Res.status, 200);
    assert.equal(q24Res.headers.get("cache-control"), "no-store");
    const q24 = await q24Res.json();
    assert.equal(q24.ok, true);
    assert.equal(q24.range, "24h");
    assert.equal(q24.bucketMs, 300_000);
    assert.equal(q24.series.length, 288);
    assert.equal(q24.totals.requests, 2);
    assert.equal(q24.totals.inputTokens, 160);
    assert.equal(q24.totals.outputTokens, 50);
    assert.equal(q24.totals.cacheReadTokens, 80);
    assert.equal(q24.totals.cacheCreationTokens, 20);
    assert.ok(q24.totals.ttftP50Ms !== null && q24.totals.ttftP95Ms !== null && q24.totals.ttftP99Ms !== null);
    assert.equal(q24.totals.avgQuotaUtil, 0.55);
    assert.equal(q24.byAccount["acct-alpha"].requests, 2);
    assert.equal(q24.byClient.workstation.requests, 1);
    assert.equal(q24.byProvider.anthropic.requests, 2);

    const q7dRes = await h1.adminCall("/analytics?window=7d&account=acct-alpha");
    assert.equal(q7dRes.status, 200);
    const q7d = await q7dRes.json();
    assert.equal(q7d.range, "7d");
    assert.equal(q7d.bucketMs, 3_600_000);
    assert.equal(q7d.series.length, 168);
    assert.equal(q7d.totals.requests, 2);

    // Invalid range returns 400.
    const badRange = await h1.adminCall("/api/analytics?range=30d");
    assert.equal(badRange.status, 400);
    const badJson = await badRange.json();
    assert.equal(badJson.ok, false);

    // Persist via StateWriter -> saveState() and restore into a fresh AnalyticsStore + fresh server.
    const stateWriter = new StateWriter({
      snapshotFn: () => ({
        quota: h1.am.exportQuotaState(),
        clients: h1.clientUsage.export(),
        analytics: analytics1.exportState(),
      }),
      writeFn: (snap) => saveState(snap, { compact: true }),
    });
    stateWriter.markDirty();
    await stateWriter.flush({ force: true });
    stateWriter.stop();

    const saved = await loadState();
    assert.ok(saved?.analytics?.version === 1);

    const restoredAnalytics = new AnalyticsStore();
    const restoreCounts = restoredAnalytics.restoreState(saved.analytics);
    assert.ok(restoreCounts.restored24h >= 1);
    assert.ok(restoreCounts.restored7d >= 1);

    // Create a second server reusing the same isolated config directory (without wiping h1.dir yet).
    const am2 = new AccountManager(
      [{ id: "acc-1", name: "acct-alpha", type: "api_key", apiKey: "sk-ant-1", upstream: up.base }],
      0.98,
    );
    const srv2 = createProxyServer(am2, h1.config, { analyticsStore: restoredAnalytics });
    const base2 = await serve(t, srv2);

    const restored24 = await (
      await fetch(`${base2}/api/analytics?range=24h`, { headers: { "x-api-key": ADMIN_KEY } })
    ).json();
    assert.equal(restored24.totals.requests, 2);
    assert.equal(restored24.totals.inputTokens, 160);
    assert.equal(restored24.totals.cacheReadTokens, 80);
    assert.equal(restored24.byAccount["acct-alpha"].requests, 2);
    assert.equal(restored24.byClient.workstation.requests, 1);

    const restored7 = await (
      await fetch(`${base2}/api/analytics?range=7d`, { headers: { "x-api-key": ADMIN_KEY } })
    ).json();
    assert.equal(restored7.totals.requests, 2);
  });

  test("OBS-03: unified /api/alerts, /alerts (legacy index-0 compat), /metrics, and strictly passive AGY stats with zero secret leaks", async (t) => {
    // Passive unit verification of getQueueStats().
    assert.deepEqual(getQueueStats(), {
      initialized: false,
      queued: 0,
      maxQueued: 0,
      saturationRatio: 0,
      enabledAccounts: 0,
      healthyAccounts: 0,
      quotaBlockedAccounts: 0,
      healthBlockedAccounts: 0,
    });
    const now = Date.now();
    const passiveStats = getQueueStats({
      pool: { queued: 12, maxQueued: 16 },
      store: {
        data: {
          accounts: [
            { id: "agy-1", enabled: true },
            { id: "agy-2", enabled: true, quotaUntil: now + 60_000 },
            { id: "agy-3", enabled: true, health: { requiresReview: true } },
            { id: "agy-4", enabled: true, health: { until: now + 60_000 } },
            { id: "agy-5", enabled: true, diagnostics: { routingStatus: "auth_invalid" } },
            { id: "agy-6", enabled: true, health: { status: "error" } },
            { id: "agy-7", enabled: false },
          ],
        },
      },
      now,
    });
    assert.equal(passiveStats.initialized, true);
    assert.equal(passiveStats.queued, 12);
    assert.equal(passiveStats.maxQueued, 16);
    assert.equal(passiveStats.saturationRatio, 0.75);
    assert.equal(passiveStats.enabledAccounts, 6);
    assert.equal(passiveStats.healthyAccounts, 1);
    assert.equal(passiveStats.quotaBlockedAccounts, 1);
    assert.equal(passiveStats.healthBlockedAccounts, 4);

    const expClientKeySecret = "tc-expiring-client-secret-0804";
    const oauthAccessSecret = "oauth-access-secret-0804";
    const oauthRefreshSecret = "oauth-refresh-secret-0804";

    const h = await setupHarness(t, {
      autoListen: false,
      accounts: [
        {
          id: "acc-oauth-exp",
          name: "oauth-exp",
          type: "oauth",
          provider: "anthropic",
          accessToken: oauthAccessSecret,
          refreshToken: oauthRefreshSecret,
          expiresAt: Date.now() + 600_000, // 10 min (< 3600s warn threshold)
        },
      ],
      clientKeys: [
        {
          name: "expiring-ci",
          key: expClientKeySecret,
          expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), // 2d (< 7d warn)
        },
      ],
      amOpts: {
        circuitBreaker: { failureThreshold: 1, baseOpenMs: 60_000 },
      },
    });

    // BEFORE server.listen(): AGY is strictly uninitialized and AlertEngine must NOT initialize it.
    const preListenAlerts = h.server.alertEngine.evaluate();
    const preAgy = preListenAlerts.find((a) => a.name === "agy_queue_saturation");
    assert.ok(preAgy);
    assert.equal(preAgy.firing, false);
    assert.equal(preAgy.details.initialized, false);

    // Trip circuit breaker + set high quota utilization on the OAuth account.
    const acct = h.am.accounts[0];
    const acctKey = stableAccountKey(acct);
    const tripRes = h.am.circuitBreaker.recordFailure(acctKey, "sonnet", { status: 503 }, Date.now());
    assert.equal(tripRes.tripped, true);
    h.am.updateQuota(0, {
      "anthropic-ratelimit-unified-7d-utilization": "0.96",
      "anthropic-ratelimit-unified-7d-reset": String(Math.floor(Date.now() / 1000) + 3600),
    });

    await h.start();

    const [apiAlertsRes, legacyAlertsRes, metricsRes] = await Promise.all([
      h.adminCall("/api/alerts"),
      h.adminCall("/alerts"),
      h.adminCall("/metrics"),
    ]);

    assert.equal(apiAlertsRes.status, 200);
    assert.equal(legacyAlertsRes.status, 200);
    assert.equal(metricsRes.status, 200);
    assert.equal(apiAlertsRes.headers.get("cache-control"), "no-store");
    assert.equal(legacyAlertsRes.headers.get("cache-control"), "no-store");
    assert.equal(metricsRes.headers.get("cache-control"), "no-store");

    const apiAlerts = await apiAlertsRes.json();
    const legacyAlerts = await legacyAlertsRes.json();
    const metricsText = await metricsRes.text();

    // Backward-compatible index 0 `high_error_rate` with legacy fields.
    assert.equal(legacyAlerts.alerts[0].name, "high_error_rate");
    assert.equal(legacyAlerts.alerts[0].firing, false);
    assert.equal(typeof legacyAlerts.alerts[0].requests, "number");
    assert.equal(typeof legacyAlerts.alerts[0].failures, "number");
    assert.equal(typeof legacyAlerts.alerts[0].windowSeconds, "number");

    // Identical firing alert sets across /api/alerts and /alerts.
    const firingApi = apiAlerts.alerts.filter((a) => a.firing).map((a) => a.name).sort();
    const firingLegacy = legacyAlerts.alerts.filter((a) => a.firing).map((a) => a.name).sort();
    assert.deepEqual(firingApi, firingLegacy);
    assert.deepEqual(firingApi, [
      "expiring_client_keys",
      "expiring_oauth_tokens",
      "open_circuit_breakers",
      "pool_quota_high",
    ]);
    assert.equal(apiAlerts.firingCount, 4);

    // AGY queue saturation does not fire on an empty initialized AGY store.
    const agyAlert = apiAlerts.alerts.find((a) => a.name === "agy_queue_saturation");
    assert.equal(agyAlert.firing, false);

    // Unified Prometheus gauges match AlertEngine state.
    assert.match(metricsText, /agentlb_alert\{name="high_error_rate"\} 0/);
    assert.match(metricsText, /agentlb_alert\{name="open_circuit_breakers"\} 1/);
    assert.match(metricsText, /agentlb_alert\{name="pool_quota_high"\} 1/);
    assert.match(metricsText, /agentlb_alert\{name="expiring_oauth_tokens"\} 1/);
    assert.match(metricsText, /agentlb_alert\{name="expiring_client_keys"\} 1/);
    assert.match(metricsText, /agentlb_alert\{name="agy_queue_saturation"\} 0/);

    // Zero OAuth tokens or raw client keys in any alert/metrics response.
    const combined = JSON.stringify(apiAlerts) + JSON.stringify(legacyAlerts) + metricsText;
    for (const secret of [oauthAccessSecret, oauthRefreshSecret, expClientKeySecret, ADMIN_KEY, CLIENT_KEY_PLAIN]) {
      assert.ok(!combined.includes(secret), `alerts/metrics must never leak "${secret}"`);
    }
  });

  test("OBS-04: negative RBAC (403 delegated key), Sec-Fetch-Site CSRF (403), Cache-Control: no-store, and X-Accel-Buffering: no matrix across ALL v2.3 admin routes", async (t) => {
    let upstreamHits = 0;
    const up = await mockUpstream(t, (_req, _body, res) => {
      upstreamHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });

    const h = await setupHarness(t, {
      accounts: [
        { id: "acc-m1", name: "M1", type: "api_key", apiKey: "sk-ant-m1", upstream: up.base },
      ],
    });

    const matrix = [
      { method: "GET", path: "/api/inspector/requests", okStatus: 200 },
      { method: "GET", path: "/api/inspector/stream", sse: true, okStatus: 200 },
      { method: "GET", path: "/api/analytics", okStatus: 200 },
      { method: "GET", path: "/api/alerts", okStatus: 200 },
      { method: "GET", path: "/api/alerts/config", okStatus: 200 },
      { method: "POST", path: "/api/alerts/config", body: { enabled: false }, okStatus: 200 },
      { method: "POST", path: "/api/alerts/test", body: { channel: "all" }, okStatus: 200 },
      { method: "GET", path: "/api/routing", okStatus: 200 },
      { method: "POST", path: "/api/routing", body: { distributeSessions: "even" }, okStatus: 200 },
      { method: "GET", path: "/api/routing/rules", okStatus: 200 },
      { method: "POST", path: "/api/routing/rules", body: { routes: [] }, okStatus: 200 },
      { method: "POST", path: "/api/routing/trace", body: { model: "claude-sonnet-4-5" }, okStatus: 200 },
      { method: "GET", path: "/api/accounts/drain", okStatus: 200 },
      { method: "POST", path: "/api/accounts/drain", body: { account: "M1", draining: false }, okStatus: 200 },
      { method: "POST", path: "/api/accounts/bulk", body: { action: "enable", accounts: ["M1"] }, okStatus: 200 },
      { method: "GET", path: "/api/workstations/status", okStatus: 200 },
      { method: "GET", path: "/workstations/status", okStatus: 200 },
      { method: "POST", path: "/api/workstations/sync-manifest", body: {}, okStatus: 200 },
      { method: "POST", path: "/workstations/sync-manifest", body: {}, okStatus: 200 },
    ];

    for (const ep of matrix) {
      // 1. Delegated non-admin client key -> HTTP 403.
      const rbacRes = await h.clientCall(ep.path, {
        method: ep.method,
        body: ep.body,
      });
      assert.equal(
        rbacRes.status,
        403,
        `expected 403 for delegated key on ${ep.method} ${ep.path}, got ${rbacRes.status}`,
      );
      await rbacRes.text();

      // 2. Admin key + Sec-Fetch-Site: cross-site -> HTTP 403.
      const csrfRes = await h.adminCall(ep.path, {
        method: ep.method,
        body: ep.body,
        headers: { "sec-fetch-site": "cross-site" },
      });
      assert.equal(
        csrfRes.status,
        403,
        `expected 403 for Sec-Fetch-Site: cross-site on ${ep.method} ${ep.path}, got ${csrfRes.status}`,
      );
      await csrfRes.text();

      // 3. Authorized admin request -> expected status + Cache-Control: no-store (+ X-Accel-Buffering: no for SSE).
      if (ep.sse) {
        const s = await openSseStream(`${h.base}${ep.path}`, { "x-api-key": ADMIN_KEY });
        try {
          assert.equal(s.statusCode, ep.okStatus);
          assert.equal(s.headers["cache-control"], "no-store");
          assert.equal(s.headers["x-accel-buffering"], "no");
        } finally {
          s.close();
        }
      } else {
        const okRes = await h.adminCall(ep.path, {
          method: ep.method,
          body: ep.body,
        });
        assert.equal(
          okRes.status,
          ep.okStatus,
          `expected ${ep.okStatus} for admin on ${ep.method} ${ep.path}, got ${okRes.status}`,
        );
        assert.equal(
          okRes.headers.get("cache-control"),
          "no-store",
          `expected Cache-Control: no-store on ${ep.method} ${ep.path}`,
        );
        await okRes.text();
      }
    }

    // Confirm /api/workstations/* and /workstations/* NEVER forwarded upstream.
    assert.equal(upstreamHits, 0, "workstation control endpoints must respond locally (200) and never forward upstream");
  });

  test("OBS-05: fail-closed alert config validation, secret redaction & preservation, runtime enable without restart, SSRF/302 refusal, and TLS SMTP + HTTPS webhook delivery", async (t) => {
    const h = await setupHarness(t, {
      hooks: { allowLoopbackAlertWebhooks: true },
    });

    // Initially notifier is started lazily (timer NOT armed while enabled === false).
    const initialCfgRes = await h.adminCall("/api/alerts/config");
    assert.equal(initialCfgRes.status, 200);
    const initialCfg = await initialCfgRes.json();
    assert.equal(initialCfg.ok, true);
    assert.equal(initialCfg.config.enabled, false);
    assert.equal(initialCfg.notifier.running, false);

    // Fail-closed rejections: SSRF URLs, HTTP URL, prototype pollution, malformed SMTP, non-plain body, oversized body.
    const invalidPayloads = [
      { label: "http webhook", body: { enabled: true, webhooks: [{ id: "h1", enabled: true, url: "http://hooks.example.com/a" }] } },
      { label: "loopback 127.0.0.1", body: { enabled: true, webhooks: [{ id: "h2", enabled: true, url: "https://127.0.0.1/hook" }] } },
      { label: "AWS metadata IP", body: { enabled: true, webhooks: [{ id: "h3", enabled: true, url: "https://169.254.169.254/latest/meta-data" }] } },
      { label: "RFC1918 10.0.0.1", body: { enabled: true, webhooks: [{ id: "h4", enabled: true, url: "https://10.0.0.1/hook" }] } },
      { label: "IPv6 loopback ::1", body: { enabled: true, webhooks: [{ id: "h5", enabled: true, url: "https://[::1]/hook" }] } },
      { label: "SMTP enabled with empty to", body: { enabled: true, smtp: { enabled: true, to: [] } } },
      { label: "SMTP user without pass", body: { enabled: false, smtp: { enabled: false, user: "onlyuser" } } },
      { label: "prototype pollution", rawBody: '{"enabled":false,"__proto__":{"polluted":true}}' },
      { label: "malformed JSON", rawBody: "{not-json" },
      { label: "array body", rawBody: "[]" },
    ];

    for (const tc of invalidPayloads) {
      const res = await h.adminCall("/api/alerts/config", {
        method: "POST",
        body: tc.body,
        rawBody: tc.rawBody,
      });
      assert.equal(res.status, 400, `expected 400 for ${tc.label}, got ${res.status}`);
      const json = await res.json();
      assert.equal(json.ok, false);
    }

    // Oversized body (> 64 KB) returns 413.
    const bigRes = await h.adminCall("/api/alerts/config", {
      method: "POST",
      rawBody: JSON.stringify({ pad: "x".repeat(70 * 1024) }),
    });
    assert.equal(bigRes.status, 413);

    // Disk config and live notifier remain untouched after all rejections.
    const diskAfterBad = JSON.parse(await readFile(h.cfgPath, "utf8"));
    assert.equal(diskAfterBad.alerts, undefined);
    assert.equal(h.server.alertNotifier.stats().running, false);
    assert.equal(({}).polluted, undefined);

    // Valid POST /api/alerts/config with enabled: true persists atomically and arms notifier live without restart!
    const smtpPass = "SUPER_SMTP_PASS_0804";
    const hookSecret = "SUPER_WEBHOOK_SECRET_0804";
    const headerSecret = "Bearer HEADER_SECRET_0804";
    const urlQuerySecret = "URL_QUERY_SECRET_0804";

    const saveRes = await h.adminCall("/api/alerts/config", {
      body: {
        enabled: true,
        cooldownSeconds: 600,
        evalIntervalSeconds: 30,
        thresholds: { poolQuota: 0.85 },
        smtp: {
          enabled: true,
          useWebAuthSmtp: false,
          host: "smtp.example.com",
          port: 587,
          tls: "starttls",
          from: "alerts@example.com",
          to: ["ops@example.com"],
          user: "alertbot",
          pass: smtpPass,
        },
        webhooks: [
          {
            id: "ops-hook",
            name: "Ops Webhook",
            enabled: true,
            url: `https://hooks.example.com/notify?token=${urlQuerySecret}`,
            secret: hookSecret,
            headers: { Authorization: headerSecret, "X-Custom": "safe-val" },
          },
        ],
      },
    });
    assert.equal(saveRes.status, 200);
    const savedResp = await saveRes.json();
    assert.equal(savedResp.ok, true);
    assert.equal(savedResp.notifier.running, true);
    assert.equal(savedResp.notifier.enabled, true);
    assert.equal(savedResp.config.smtp.hasPass, true);
    assert.equal(savedResp.config.webhooks[0].hasSecret, true);

    // GET /api/alerts/config redacts all secrets cleanly.
    const getCfgRes = await h.adminCall("/alerts/config");
    assert.equal(getCfgRes.status, 200);
    const getCfgText = await getCfgRes.text();
    for (const secret of [smtpPass, hookSecret, headerSecret, urlQuerySecret]) {
      assert.ok(!getCfgText.includes(secret), `GET /api/alerts/config must redact "${secret}"`);
    }
    const getCfg = JSON.parse(getCfgText);
    assert.equal(getCfg.config.thresholds.poolQuota, 0.85);
    assert.equal(getCfg.config.webhooks[0].headers["X-Custom"], "safe-val");

    // Subsequent POST omitting secret fields preserves existing secrets on disk.
    const updateRes = await h.adminCall("/api/alerts/config", {
      body: {
        enabled: true,
        cooldownSeconds: 300,
        evalIntervalSeconds: 30,
        smtp: {
          enabled: true,
          useWebAuthSmtp: false,
          host: "smtp.example.com",
          port: 587,
          tls: "starttls",
          from: "alerts@example.com",
          to: ["ops@example.com"],
          user: "alertbot",
        },
        webhooks: [
          {
            id: "ops-hook",
            name: "Ops Webhook Updated",
            enabled: true,
            url: `https://hooks.example.com/notify?token=${urlQuerySecret}`,
          },
        ],
      },
    });
    assert.equal(updateRes.status, 200);
    const diskPreserved = JSON.parse(await readFile(h.cfgPath, "utf8"));
    assert.equal(diskPreserved.alerts.smtp.pass, smtpPass);
    assert.equal(diskPreserved.alerts.webhooks[0].secret, hookSecret);

    // Validate POST /api/alerts/test input errors.
    const badChan = await h.adminCall("/api/alerts/test", { body: { channel: "sms" } });
    assert.equal(badChan.status, 400);
    const badHookId = await h.adminCall("/api/alerts/test", { body: { webhookId: 123 } });
    assert.equal(badHookId.status, 400);
    const badProto = await h.adminCall("/api/alerts/test", {
      rawBody: '{"__proto__":{"polluted":true}}',
    });
    assert.equal(badProto.status, 400);

    // Real local TLS STARTTLS SMTP + real local HTTPS webhook + 302 redirect refusal via POST /api/alerts/test.
    const certs = generateCertChain("localhost");
    const smtpServer = await startStarttlsSmtpServer(t, {
      cert: certs.leafCertPem,
      key: certs.leafKeyPem,
      expectedUser: "alertbot",
      expectedPass: smtpPass,
    });

    const hookReceived = [];
    const okHookServer = await startHttpsServer(
      t,
      { cert: certs.leafCertPem, key: certs.leafKeyPem },
      async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const bodyBuf = Buffer.concat(chunks);
        hookReceived.push({
          method: req.method,
          url: req.url,
          sig: req.headers["x-agentlb-signature"],
          bodyBuf,
          body: JSON.parse(bodyBuf.toString("utf8")),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"received":true}');
      },
    );

    let redirectTargetHit = false;
    const redirHookServer = await startHttpsServer(
      t,
      { cert: certs.leafCertPem, key: certs.leafKeyPem },
      (req, res) => {
        if (req.url === "/followed") {
          redirectTargetHit = true;
          res.writeHead(200);
          res.end("should never be reached");
          return;
        }
        res.writeHead(302, { location: `https://localhost:${redirHookServer.port}/followed` });
        res.end();
      },
    );

    // Hot-apply in-memory loopback TLS test config with test CA (never weakens TLS verify).
    h.server.applyAlertsConfig({
      enabled: true,
      cooldownSeconds: 60,
      evalIntervalSeconds: 30,
      smtp: {
        enabled: true,
        useWebAuthSmtp: false,
        host: "localhost",
        port: smtpServer.port,
        tls: "starttls",
        from: "alerts@example.com",
        to: ["ops@example.com"],
        user: "alertbot",
        pass: smtpPass,
        ca: certs.caCertPem,
      },
      webhooks: [
        {
          id: "local-ok",
          enabled: true,
          url: `https://localhost:${okHookServer.port}/hook`,
          secret: hookSecret,
          ca: certs.caCertPem,
        },
        {
          id: "local-redir",
          enabled: true,
          url: `https://localhost:${redirHookServer.port}/redirect`,
          ca: certs.caCertPem,
        },
      ],
    });

    const smtpTestRes = await h.adminCall("/api/alerts/test", { body: { channel: "smtp" } });
    assert.equal(smtpTestRes.status, 200);
    const smtpTest = await smtpTestRes.json();
    assert.equal(smtpTest.ok, true);
    assert.equal(smtpServer.tlsUpgraded, true);
    assert.equal(smtpServer.authOk, true);
    assert.equal(smtpServer.messages.length, 1);
    assert.match(smtpServer.messages[0].data, /agentlb\.alert\.test/);
    assert.ok(!smtpServer.messages[0].data.includes(smtpPass));

    const hookTestRes = await h.adminCall("/api/alerts/test", {
      body: { channel: "webhook", webhookId: "local-ok" },
    });
    assert.equal(hookTestRes.status, 200);
    const hookTest = await hookTestRes.json();
    assert.equal(hookTest.ok, true);
    assert.equal(hookReceived.length, 1);
    assert.equal(hookReceived[0].body.event, "agentlb.alert.test");
    const expectedSig = `sha256=${createHmac("sha256", hookSecret).update(hookReceived[0].bodyBuf).digest("hex")}`;
    assert.equal(hookReceived[0].sig, expectedSig);
    assert.ok(!hookReceived[0].bodyBuf.toString("utf8").includes(hookSecret));

    const redirTestRes = await h.adminCall("/alerts/test", {
      body: { channel: "webhook", webhookId: "local-redir" },
    });
    assert.equal(redirTestRes.status, 200);
    const redirTest = await redirTestRes.json();
    assert.equal(redirTest.ok, false);
    assert.equal(redirTest.results[0].status, 302);
    assert.match(redirTest.results[0].error, /redirect/i);
    assert.equal(redirectTargetHit, false, "302 redirect must never be followed");
  });

  test("control-observability direct edge branches: unavailable dependencies (503) and unmatched paths (false)", async () => {
    const makeRes = () => {
      const out = { status: 0, headers: {}, body: "" };
      return {
        out,
        writeHead(status, headers) {
          out.status = status;
          out.headers = headers || {};
        },
        end(data) {
          out.body = data ? String(data) : "";
        },
      };
    };

    const r1 = makeRes();
    assert.equal(
      await handleObservabilityControl({
        req: { method: "GET", url: "/api/inspector/requests" },
        res: r1,
        normApiPath: "/api/inspector/requests",
      }),
      true,
    );
    assert.equal(r1.out.status, 503);

    const r2 = makeRes();
    assert.equal(
      await handleObservabilityControl({
        req: { method: "GET", url: "/api/inspector/stream" },
        res: r2,
        normApiPath: "/api/inspector/stream",
      }),
      true,
    );
    assert.equal(r2.out.status, 503);

    const r3 = makeRes();
    assert.equal(
      await handleObservabilityControl({
        req: { method: "GET", url: "/api/analytics" },
        res: r3,
        normApiPath: "/api/analytics",
      }),
      true,
    );
    assert.equal(r3.out.status, 503);

    const r4 = makeRes();
    assert.equal(
      await handleObservabilityControl({
        req: { method: "POST", url: "/api/alerts/test" },
        res: r4,
        normApiPath: "/api/alerts/test",
      }),
      true,
    );
    assert.equal(r4.out.status, 503);

    const r5 = makeRes();
    assert.equal(
      await handleObservabilityControl({
        req: { method: "GET", url: "/api/unknown" },
        res: r5,
        normApiPath: "/api/unknown",
      }),
      false,
    );
  });
});
