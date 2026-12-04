#!/usr/bin/env node
// Zero-dependency performance benchmark & 10k-request memory-soak harness for AgentLB.
// Compatible with Node >= 20.0.0 ESM; uses only Node built-ins and local src/ modules.

import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

// Isolate AGENT_LB_CONFIG to a throwaway temp dir if not already set so
// running benchmarks never touches the operator's live ~/.config files.
let autoTempDir = null;
if (!process.env.AGENT_LB_CONFIG) {
  autoTempDir = mkdtempSync(join(tmpdir(), 'agent-lb-bench-'));
  process.env.AGENT_LB_CONFIG = join(autoTempDir, 'agent-lb.json');
}

const [{ AccountManager }, { createProxyServer, rewriteRequestBody }] = await Promise.all([
  import('../src/account-manager.js'),
  import('../src/server.js'),
]);

function round3(n) {
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarizeLatencies(samplesMs, totalElapsedMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const count = sorted.length;
  const elapsedSec = totalElapsedMs > 0 ? totalElapsedMs / 1000 : 0;
  return {
    count,
    minMs: round3(sorted[0] ?? 0),
    p50Ms: round3(percentile(sorted, 50)),
    p95Ms: round3(percentile(sorted, 95)),
    p99Ms: round3(percentile(sorted, 99)),
    maxMs: round3(sorted[count - 1] ?? 0),
    meanMs: round3(count ? sum / count : 0),
    opsPerSec: round3(elapsedSec > 0 ? count / elapsedSec : 0),
  };
}

function parseArgs(argv) {
  const opts = {
    json: false,
    quick: false,
    soakRequests: null,
    out: null,
    compare: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--quick') {
      opts.quick = true;
    } else if (arg.startsWith('--soak-requests=')) {
      const raw = arg.slice('--soak-requests='.length);
      opts.soakRequests = parsePositiveInt(raw, '--soak-requests');
    } else if (arg === '--soak-requests') {
      opts.soakRequests = parsePositiveInt(argv[++i], '--soak-requests');
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice('--out='.length);
    } else if (arg === '--out') {
      opts.out = argv[++i] || null;
    } else if (arg.startsWith('--compare=')) {
      opts.compare = arg.slice('--compare='.length);
    } else if (arg === '--compare') {
      opts.compare = argv[++i] || null;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/bench.mjs [--json] [--quick] [--soak-requests=<N>] [--out=<path>] [--compare=<baseline.json>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return opts;
}

function parsePositiveInt(raw, flagName) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new Error(`${flagName} requires a positive integer`);
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 1 || n > 10_000_000) {
    throw new Error(`${flagName} out of range (1..10000000): ${raw}`);
  }
  return n;
}

function listenServer(server) {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      resolveListen(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
}

function closeServer(server) {
  return new Promise((resolveClose) => {
    try {
      server.closeAllConnections?.();
    } catch { /* ignore */ }
    try {
      server.close(() => resolveClose());
    } catch {
      resolveClose();
    }
  });
}

function httpRequest({ port, method = 'GET', path, headers = {}, body = null, agent }) {
  return new Promise((resolveReq, rejectReq) => {
    const start = performance.now();
    let ttftMs = null;
    let totalBytes = 0;

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path,
      headers,
      agent,
    }, (res) => {
      res.on('data', (chunk) => {
        if (ttftMs === null) {
          ttftMs = performance.now() - start;
        }
        totalBytes += chunk.length;
      });
      res.on('end', () => {
        const totalMs = performance.now() - start;
        if (ttftMs === null) ttftMs = totalMs;
        resolveReq({
          statusCode: res.statusCode || 0,
          headers: res.headers,
          ttftMs,
          totalMs,
          bytes: totalBytes,
        });
      });
      res.on('error', rejectReq);
    });

    req.on('error', rejectReq);
    if (body) req.end(body);
    else req.end();
  });
}

function buildAnthropicSsePayload() {
  const frames = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_bench","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"usage":{"input_tokens":120,"cache_creation_input_tokens":16,"cache_read_input_tokens":400,"output_tokens":1}}}\n\n',
  ];
  for (let i = 0; i < 10; i += 1) {
    frames.push(
      `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"chunk-${i} "}}\n\n`,
    );
  }
  frames.push(
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}\n\n',
  );
  frames.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  return Buffer.from(frames.join(''), 'utf8');
}

function buildOpenAiSsePayload() {
  const frames = [];
  for (let i = 0; i < 10; i += 1) {
    frames.push(
      `data: {"id":"chatcmpl_bench","object":"chat.completion.chunk","model":"gpt-4o","choices":[{"index":0,"delta":{"content":"tok-${i} "},"finish_reason":null}]}\n\n`,
    );
  }
  frames.push(
    'data: {"id":"chatcmpl_bench","object":"chat.completion.chunk","model":"gpt-4o","choices":[],"usage":{"prompt_tokens":150,"completion_tokens":35,"total_tokens":185}}\n\n',
  );
  frames.push('data: [DONE]\n\n');
  return Buffer.from(frames.join(''), 'utf8');
}

async function benchProxyTtft({ iterations, warmup }) {
  const anthropicSse = buildAnthropicSsePayload();
  const openaiSse = buildOpenAiSsePayload();

  const upstreamServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url && req.url.startsWith('/v1/chat/completions')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        });
        res.end(openaiSse);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      res.end(anthropicSse);
    });
  });

  const upstreamPort = await listenServer(upstreamServer);
  const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;

  const am = new AccountManager([
    {
      name: 'bench-anthropic',
      provider: 'anthropic',
      type: 'api-key',
      credential: 'sk-ant-bench-key',
      upstream: upstreamUrl,
      models: ['claude-*'],
    },
    {
      name: 'bench-openai',
      provider: 'codex',
      type: 'api-key',
      credential: 'sk-openai-bench-key',
      upstream: upstreamUrl,
      models: ['gpt-*'],
    },
  ]);

  const proxyServer = createProxyServer(am, {
    upstream: upstreamUrl,
    autoHealthCheck: { enabled: false },
    agy: { checksEnabled: false },
  });

  const proxyPort = await listenServer(proxyServer);
  const clientAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });

  const anthropicReqBody = Buffer.from(JSON.stringify({
    model: 'claude-sonnet-4-6',
    max_tokens: 64,
    stream: true,
    messages: [{ role: 'user', content: 'Say hello' }],
  }), 'utf8');

  const openaiReqBody = Buffer.from(JSON.stringify({
    model: 'gpt-4o',
    max_tokens: 64,
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'Say hello' }],
  }), 'utf8');

  try {
    const runSeries = async (path, body, extraHeaders) => {
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': String(body.length),
        ...extraHeaders,
      };
      for (let i = 0; i < warmup; i += 1) {
        const r = await httpRequest({ port: proxyPort, method: 'POST', path, headers, body, agent: clientAgent });
        if (r.statusCode !== 200) {
          throw new Error(`Warmup request to ${path} returned HTTP ${r.statusCode}`);
        }
      }
      const ttftSamples = [];
      const totalStart = performance.now();
      for (let i = 0; i < iterations; i += 1) {
        const r = await httpRequest({ port: proxyPort, method: 'POST', path, headers, body, agent: clientAgent });
        if (r.statusCode !== 200) {
          throw new Error(`Benchmark request to ${path} returned HTTP ${r.statusCode}`);
        }
        ttftSamples.push(r.ttftMs);
      }
      const totalElapsedMs = performance.now() - totalStart;
      return summarizeLatencies(ttftSamples, totalElapsedMs);
    };

    const anthropic = await runSeries('/v1/messages', anthropicReqBody, {
      'anthropic-version': '2023-06-01',
      'x-claude-code-session-id': 'bench-session-anth',
    });
    const openai = await runSeries('/v1/chat/completions', openaiReqBody, {
      'x-claude-code-session-id': 'bench-session-oai',
    });

    return { anthropic, openai };
  } finally {
    clientAgent.destroy();
    await closeServer(proxyServer);
    await closeServer(upstreamServer);
  }
}

function build1MBClaudePayload() {
  const paddingBlock = 'The quick brown fox jumps over the lazy dog while testing Claude Code multi-turn context payloads. '.repeat(120);
  const messages = [];
  for (let i = 0; i < 40; i += 1) {
    const toolId = `toolu_bench_${String(i).padStart(4, '0')}`;
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: `Turn ${i}: ${paddingBlock}` },
      ],
    });
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: `Inspecting turn ${i}` },
        { type: 'tool_use', id: toolId, name: 'read_file', input: { path: `/workspace/src/file-${i}.js` } },
      ],
    });
    messages.push({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolId,
          content: `File ${i} contents:\n${paddingBlock}`,
          cache_control: i % 10 === 0 ? { type: 'ephemeral', ttl: '1h', scope: 'workspace' } : undefined,
        },
      ],
    });
  }

  const payload = {
    model: 'claude-sonnet-4-6',
    max_tokens: 4096,
    stream: true,
    context_management: { edits: [] },
    metadata: {
      user_id: 'user_bench_account_11111111-1111-4111-8111-111111111111_session_bench-1mb',
    },
    system: [
      {
        type: 'text',
        text: `System prompt baseline:\n${paddingBlock.repeat(4)}`,
        cache_control: { type: 'ephemeral', ttl: '1h', scope: 'workspace' },
      },
    ],
    tools: [
      {
        name: 'read_file',
        description: 'Read file content from disk',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
        cache_control: { type: 'ephemeral', scope: 'workspace' },
      },
    ],
    messages,
  };

  return Buffer.from(JSON.stringify(payload), 'utf8');
}

async function benchBodyRewrite1MB({ iterations, warmup }) {
  const payloadBuf = build1MBClaudePayload();
  const account = {
    name: 'anthropic-oauth-bench',
    provider: 'anthropic',
    type: 'oauth',
    accountUuid: '22222222-2222-4222-8222-222222222222',
    stripRequestFields: ['context_management', 'cache_control.scope'],
    modelMap: null,
  };

  let outputBytes = 0;
  for (let i = 0; i < warmup; i += 1) {
    const out = rewriteRequestBody(payloadBuf, account, '/v1/messages', 'application/json');
    outputBytes = out.length;
  }

  const samples = [];
  const totalStart = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    const out = rewriteRequestBody(payloadBuf, account, '/v1/messages', 'application/json');
    samples.push(performance.now() - t0);
    outputBytes = out.length;
  }
  const totalElapsedMs = performance.now() - totalStart;
  const result = {
    payloadBytes: payloadBuf.length,
    outputBytes,
    ...summarizeLatencies(samples, totalElapsedMs),
  };

  // Optional Phase 6 envelope-reuse path if src/request-pipeline.js is present.
  let pipeline = null;
  try {
    pipeline = await import('../src/request-pipeline.js');
  } catch { /* baseline does not have src/request-pipeline.js yet */ }

  if (pipeline?.createBodyEnvelope && pipeline?.rewriteEnvelopeForAccount) {
    const env = pipeline.createBodyEnvelope(payloadBuf, 'application/json');
    for (let i = 0; i < warmup; i += 1) {
      pipeline.rewriteEnvelopeForAccount(env, account, '/v1/messages', 'application/json');
    }
    const envSamples = [];
    const envStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const t0 = performance.now();
      pipeline.rewriteEnvelopeForAccount(env, account, '/v1/messages', 'application/json');
      envSamples.push(performance.now() - t0);
    }
    result.envelopeReuse = summarizeLatencies(envSamples, performance.now() - envStart);
  }

  return result;
}

async function benchStatusSerialization({ iterations, warmup }) {
  const accounts = [];
  for (let i = 0; i < 12; i += 1) {
    accounts.push({
      name: `acct-${String(i).padStart(2, '0')}`,
      provider: i % 3 === 0 ? 'codex' : 'anthropic',
      type: 'oauth',
      credential: `tok-bench-${i}`,
      planType: 'max',
      priority: i,
    });
  }
  const am = new AccountManager(accounts);
  const now = Date.now();
  for (let s = 0; s < 200; s += 1) {
    const acctIdx = s % 12;
    const sessionId = `sess-status-${s}`;
    const model = `claude-sonnet-${s % 12}`;
    am.sessionTracker.touch(sessionId, acctIdx, 'unified7d', now - (s * 100));
    am.updateUsage(acctIdx, 1200, 300);
    am.recordTokenUsage(
      acctIdx,
      sessionId,
      model,
      {
        input_tokens: 1200,
        output_tokens: 300,
        cache_read_input_tokens: 8000,
        cache_creation_input_tokens: 500,
      },
      { client: `client-${s % 8}`, project: `proj-${s % 5}`, sessionTitle: `Session ${s}` },
    );
  }

  const server = createProxyServer(am, {
    upstream: 'http://127.0.0.1:9',
    autoHealthCheck: { enabled: false },
    agy: { checksEnabled: false },
    proxy: { sessionDetail: true },
  });
  const port = await listenServer(server);
  const clientAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });

  try {
    // 1. Cold miss
    const coldRes = await httpRequest({ port, path: '/agent-lb/status', agent: clientAgent });
    if (coldRes.statusCode !== 200) {
      throw new Error(`Cold /agent-lb/status returned HTTP ${coldRes.statusCode}`);
    }
    const etag = coldRes.headers.etag || null;

    // 2. Repeated cached hits (or repeated uncached reads on baseline)
    for (let i = 0; i < warmup; i += 1) {
      await httpRequest({ port, path: '/agent-lb/status', agent: clientAgent });
    }
    const hitSamples = [];
    let hitBytes = 0;
    const hitStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const r = await httpRequest({ port, path: '/agent-lb/status', agent: clientAgent });
      hitSamples.push(r.totalMs);
      hitBytes += r.bytes;
    }
    const cachedHit = {
      avgBytes: Math.round(hitBytes / iterations),
      ...summarizeLatencies(hitSamples, performance.now() - hitStart),
    };

    // 3. Conditional GET (If-None-Match -> 304 when ETag supported)
    const inmHeader = etag || 'W/"bench-missing"';
    for (let i = 0; i < warmup; i += 1) {
      await httpRequest({ port, path: '/agent-lb/status', headers: { 'If-None-Match': inmHeader }, agent: clientAgent });
    }
    const condSamples = [];
    let condBytes = 0;
    let condStatus = 0;
    const condStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const r = await httpRequest({
        port,
        path: '/agent-lb/status',
        headers: { 'If-None-Match': inmHeader },
        agent: clientAgent,
      });
      condSamples.push(r.totalMs);
      condBytes += r.bytes;
      condStatus = r.statusCode;
    }
    const notModified304 = {
      supported: Boolean(etag) && condStatus === 304,
      statusCode: condStatus,
      avgBytes: Math.round(condBytes / iterations),
      ...summarizeLatencies(condSamples, performance.now() - condStart),
    };

    // 4. Compact mode (?compact=1)
    for (let i = 0; i < warmup; i += 1) {
      await httpRequest({ port, path: '/agent-lb/status?compact=1', agent: clientAgent });
    }
    const compactSamples = [];
    let compactBytes = 0;
    const compactStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const r = await httpRequest({ port, path: '/agent-lb/status?compact=1', agent: clientAgent });
      compactSamples.push(r.totalMs);
      compactBytes += r.bytes;
    }
    const compact = {
      avgBytes: Math.round(compactBytes / iterations),
      ...summarizeLatencies(compactSamples, performance.now() - compactStart),
    };

    return {
      coldMiss: {
        latencyMs: round3(coldRes.totalMs),
        bytes: coldRes.bytes,
        hasEtag: Boolean(etag),
        cacheControl: coldRes.headers['cache-control'] || null,
      },
      cachedHit,
      notModified304,
      compact,
    };
  } finally {
    clientAgent.destroy();
    await closeServer(server);
  }
}

function benchSoak10k({ soakRequests }) {
  const accounts = [
    { name: 'soak-0', provider: 'anthropic', type: 'oauth', credential: 'tok-soak-0' },
    { name: 'soak-1', provider: 'anthropic', type: 'oauth', credential: 'tok-soak-1' },
    { name: 'soak-2', provider: 'anthropic', type: 'oauth', credential: 'tok-soak-2' },
    { name: 'soak-3', provider: 'anthropic', type: 'oauth', credential: 'tok-soak-3' },
  ];
  const am = new AccountManager(accounts);

  if (typeof globalThis.gc === 'function') globalThis.gc();
  const memStart = process.memoryUsage();
  const t0 = performance.now();
  const baseNow = Date.now();

  for (let i = 0; i < soakRequests; i += 1) {
    const acctIdx = i % accounts.length;
    const perAcctTurn = Math.floor(i / accounts.length);
    const now = baseNow + i;
    const model = `model-${perAcctTurn % 500}`;
    const client = `client-${perAcctTurn % 300}`;
    const routeKey = `route-${i % 600}`;
    const rolloverKey = `${i % 400}:5h:ranks-best`;
    const sessionId = i % 5 === 0 ? String(i % 12000) : `sess-${i % 12000}`;

    am.sessionTracker.beginRequest(sessionId, now);
    am.sessionTracker.touch(sessionId, acctIdx, 'unified7d', now);
    am.updateUsage(acctIdx, 100, 40);
    am.recordTokenUsage(
      acctIdx,
      sessionId,
      model,
      {
        input_tokens: 100,
        output_tokens: 40,
        cache_read_input_tokens: 250,
        cache_creation_input_tokens: 10,
      },
      { client },
    );
    am.sessionTracker.endRequest(sessionId, now + 1);

    // Every 5th cycle also touches an extra distinct session ID so a 10k-cycle
    // soak exercises 12,000 unique sessions and triggers MAX_SESSIONS eviction.
    if (i % 5 === 0) {
      const extraSessionId = `sess-overflow-${i}`;
      am.sessionTracker.beginRequest(extraSessionId, now);
      am.sessionTracker.touch(extraSessionId, acctIdx, 'unified7d', now);
      am.sessionTracker.endRequest(extraSessionId, now + 1);
    }

    if (typeof am._setRouteCursor === 'function') {
      am._setRouteCursor(routeKey, acctIdx);
    } else {
      am.routeCursors.set(routeKey, acctIdx);
    }

    if (typeof am._recordRolloverLog === 'function') {
      am._recordRolloverLog(rolloverKey, now + 60_000, now);
    } else {
      am._rolloverHeldLogAt.set(rolloverKey, now + 60_000);
    }
  }

  const elapsedMs = performance.now() - t0;
  if (typeof globalThis.gc === 'function') globalThis.gc();
  const memEnd = process.memoryUsage();

  let maxByModel = 0;
  let maxByClient = 0;
  let maxBySession = 0;
  let maxRecent = 0;
  for (const a of am.accounts) {
    maxByModel = Math.max(maxByModel, Object.keys(a.usage.byModel || {}).length);
    maxByClient = Math.max(maxByClient, Object.keys(a.usage.byClient || {}).length);
    maxBySession = Math.max(maxBySession, Object.keys(a.usage.bySession || {}).length);
    maxRecent = Math.max(maxRecent, Array.isArray(a.usage.recent) ? a.usage.recent.length : 0);
  }

  const toMB = (bytes) => round3(bytes / (1024 * 1024));
  const heapUsedStartMB = toMB(memStart.heapUsed);
  const heapUsedEndMB = toMB(memEnd.heapUsed);

  return {
    requests: soakRequests,
    elapsedMs: round3(elapsedMs),
    opsPerSec: round3(elapsedMs > 0 ? (soakRequests * 1000) / elapsedMs : 0),
    heapUsedStartMB,
    heapUsedEndMB,
    heapUsedDeltaMB: round3(heapUsedEndMB - heapUsedStartMB),
    rssMB: toMB(memEnd.rss),
    mapSizes: {
      byModel: maxByModel,
      byClient: maxByClient,
      bySession: maxBySession,
      recent: maxRecent,
      routeCursors: am.routeCursors.size,
      _rolloverHeldLogAt: am._rolloverHeldLogAt.size,
      sessions: am.sessionTracker.sessions.size,
    },
  };
}

function buildComparison(current, baseline) {
  const delta = (currVal, baseVal) => {
    if (typeof currVal !== 'number' || typeof baseVal !== 'number') return null;
    const diff = round3(currVal - baseVal);
    const pct = baseVal !== 0 ? round3(((currVal - baseVal) / baseVal) * 100) : null;
    return { baseline: baseVal, current: currVal, diff, pct };
  };
  const bm = baseline?.metrics || {};
  const cm = current.metrics;
  return {
    baselineTimestamp: baseline?.timestamp || null,
    baselineNodeVersion: baseline?.nodeVersion || null,
    proxyTtftAnthropicP50Ms: delta(cm.proxyTtft.anthropic.p50Ms, bm.proxyTtft?.anthropic?.p50Ms),
    proxyTtftOpenAiP50Ms: delta(cm.proxyTtft.openai.p50Ms, bm.proxyTtft?.openai?.p50Ms),
    bodyRewrite1MBP50Ms: delta(cm.bodyRewrite1MB.p50Ms, bm.bodyRewrite1MB?.p50Ms),
    statusCachedHitP50Ms: delta(cm.statusSerialization.cachedHit.p50Ms, bm.statusSerialization?.cachedHit?.p50Ms),
    statusCompactAvgBytes: delta(cm.statusSerialization.compact.avgBytes, bm.statusSerialization?.compact?.avgBytes),
    soakElapsedMs: delta(cm.soak10k.elapsedMs, bm.soak10k?.elapsedMs),
    soakHeapDeltaMB: delta(cm.soak10k.heapUsedDeltaMB, bm.soak10k?.heapUsedDeltaMB),
    soakByModel: delta(cm.soak10k.mapSizes.byModel, bm.soak10k?.mapSizes?.byModel),
    soakByClient: delta(cm.soak10k.mapSizes.byClient, bm.soak10k?.mapSizes?.byClient),
    soakRouteCursors: delta(cm.soak10k.mapSizes.routeCursors, bm.soak10k?.mapSizes?.routeCursors),
    soakRolloverLogs: delta(cm.soak10k.mapSizes._rolloverHeldLogAt, bm.soak10k?.mapSizes?._rolloverHeldLogAt),
  };
}

function printHumanSummary(report) {
  const { metrics } = report;
  const lines = [
    `AgentLB Benchmark (${report.mode}, ${report.nodeVersion}, ${report.timestamp})`,
    '------------------------------------------------------------------------',
    `1. proxyTtft (Anthropic SSE): p50=${metrics.proxyTtft.anthropic.p50Ms}ms p95=${metrics.proxyTtft.anthropic.p95Ms}ms p99=${metrics.proxyTtft.anthropic.p99Ms}ms (${metrics.proxyTtft.anthropic.opsPerSec} req/s)`,
    `   proxyTtft (OpenAI SSE):    p50=${metrics.proxyTtft.openai.p50Ms}ms p95=${metrics.proxyTtft.openai.p95Ms}ms p99=${metrics.proxyTtft.openai.p99Ms}ms (${metrics.proxyTtft.openai.opsPerSec} req/s)`,
    `2. bodyRewrite1MB (${metrics.bodyRewrite1MB.payloadBytes} B): p50=${metrics.bodyRewrite1MB.p50Ms}ms p95=${metrics.bodyRewrite1MB.p95Ms}ms p99=${metrics.bodyRewrite1MB.p99Ms}ms (${metrics.bodyRewrite1MB.opsPerSec} ops/s)`,
    `3. statusSerialization:`,
    `   coldMiss=${metrics.statusSerialization.coldMiss.latencyMs}ms (${metrics.statusSerialization.coldMiss.bytes} B, etag=${metrics.statusSerialization.coldMiss.hasEtag})`,
    `   cachedHit p50=${metrics.statusSerialization.cachedHit.p50Ms}ms p95=${metrics.statusSerialization.cachedHit.p95Ms}ms (${metrics.statusSerialization.cachedHit.avgBytes} B)`,
    `   notModified304 supported=${metrics.statusSerialization.notModified304.supported} status=${metrics.statusSerialization.notModified304.statusCode} p50=${metrics.statusSerialization.notModified304.p50Ms}ms (${metrics.statusSerialization.notModified304.avgBytes} B)`,
    `   compact p50=${metrics.statusSerialization.compact.p50Ms}ms (${metrics.statusSerialization.compact.avgBytes} B)`,
    `4. soak10k (${metrics.soak10k.requests} cycles in ${metrics.soak10k.elapsedMs}ms, ${metrics.soak10k.opsPerSec} ops/s):`,
    `   heapUsed: ${metrics.soak10k.heapUsedStartMB}MB -> ${metrics.soak10k.heapUsedEndMB}MB (delta ${metrics.soak10k.heapUsedDeltaMB}MB), rss=${metrics.soak10k.rssMB}MB`,
    `   maps: byModel=${metrics.soak10k.mapSizes.byModel} byClient=${metrics.soak10k.mapSizes.byClient} bySession=${metrics.soak10k.mapSizes.bySession} recent=${metrics.soak10k.mapSizes.recent} routeCursors=${metrics.soak10k.mapSizes.routeCursors} rolloverLogs=${metrics.soak10k.mapSizes._rolloverHeldLogAt} sessions=${metrics.soak10k.mapSizes.sessions}`,
  ];
  if (report.comparison) {
    lines.push('------------------------------------------------------------------------');
    lines.push(`Comparison vs baseline (${report.comparison.baselineTimestamp || 'unknown'}):`);
    for (const [key, entry] of Object.entries(report.comparison)) {
      if (entry && typeof entry === 'object' && 'current' in entry) {
        const pctStr = entry.pct !== null ? ` (${entry.pct > 0 ? '+' : ''}${entry.pct}%)` : '';
        lines.push(`   ${key}: ${entry.baseline} -> ${entry.current}${pctStr}`);
      }
    }
  }
  console.log(lines.join('\n'));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const proxyIterations = opts.quick ? 20 : 100;
  const rewriteIterations = opts.quick ? 20 : 100;
  const statusIterations = opts.quick ? 50 : 200;
  const soakRequests = opts.soakRequests ?? (opts.quick ? 2000 : 10000);
  const warmup = opts.quick ? 3 : 5;

  const origConsoleLog = console.log;
  if (opts.json) {
    // Keep stdout strictly valid JSON even if proxy/account modules emit info logs.
    console.log = () => {};
  }

  let proxyTtft;
  let bodyRewrite1MB;
  let statusSerialization;
  let soak10k;
  try {
    proxyTtft = await benchProxyTtft({ iterations: proxyIterations, warmup });
    bodyRewrite1MB = await benchBodyRewrite1MB({ iterations: rewriteIterations, warmup: Math.min(3, warmup) });
    statusSerialization = await benchStatusSerialization({ iterations: statusIterations, warmup });
    soak10k = benchSoak10k({ soakRequests });
  } finally {
    console.log = origConsoleLog;
  }

  const report = {
    nodeVersion: process.version,
    timestamp: new Date().toISOString(),
    mode: opts.quick ? 'quick' : 'full',
    metrics: {
      proxyTtft,
      bodyRewrite1MB,
      statusSerialization,
      soak10k,
    },
  };

  if (opts.compare) {
    const baselineRaw = readFileSync(resolve(opts.compare), 'utf8');
    const baseline = JSON.parse(baselineRaw);
    report.comparison = buildComparison(report, baseline);
  }

  if (opts.out) {
    const outPath = resolve(opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printHumanSummary(report);
  }
}

try {
  await main();
} finally {
  if (autoTempDir) {
    try { rmSync(autoTempDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
