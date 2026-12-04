import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, parseSSEUsage } from '../src/server.js';
import { ClientUsageTracker, UsageDimensionTracker } from '../src/client-usage.js';
import { createCodexResponsesToOpenAITransformStream } from '../src/provider-translator.js';
import { upstreamPoolStatus, destroyUpstreamAgents } from '../src/upstream-fetch.js';
import { StateWriter } from '../src/state-writer.js';

async function serve(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function waitForPoolIdle(timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (upstreamPoolStatus().active === 0) return;
    await new Promise((r) => setTimeout(r, 15));
  }
}

const sseFrame = (payload) => `data: ${JSON.stringify(payload)}\n\n`;

test('ADR-001 (a): Anthropic native SSE books usage once with cache tokens, flushes split UTF-8 at EOF, and skips JSON.parse on text deltas', async (t) => {
  const upstream = await serve(t, http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      sseFrame({
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 120,
            cache_read_input_tokens: 45,
            cache_creation_input_tokens: 15,
            output_tokens: 0,
          },
        },
      }),
    );
    for (let i = 0; i < 25; i++) {
      res.write(
        sseFrame({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: `tok-${i} ` },
        }),
      );
    }
    // Emit final message_delta WITHOUT trailing \n\n and split a 4-byte UTF-8 emoji across the last two chunks
    const finalFrame = Buffer.from(
      `data: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', note: '🚀' },
        usage: { output_tokens: 64 },
      })}`,
      'utf8',
    );
    const rocketIdx = finalFrame.indexOf(Buffer.from('🚀', 'utf8'));
    assert.ok(rocketIdx > 0);
    res.write(finalFrame.subarray(0, rocketIdx + 2));
    await new Promise((r) => setTimeout(r, 10));
    res.end(finalFrame.subarray(rocketIdx + 2));
  }));

  const manager = new AccountManager(
    [{ name: 'anth-1', provider: 'anthropic', type: 'api-key', apiKey: 'sk-ant-real', upstream }],
    0.98,
  );
  const config = { upstream, proxy: {}, autoHealthCheck: { enabled: false } };
  const base = await serve(t, createProxyServer(manager, config));

  // Count JSON.parse calls containing "content_block_delta" during the streaming relay.
  // firstTokenObserver parses at most 1 delta frame to record TTFT and then short-circuits;
  // parseSSEUsage must parse 0 of all 25 content_block_delta frames via sseFrameMayHaveUsage.
  let deltaParseCount = 0;
  const origParse = JSON.parse;
  JSON.parse = function wrappedParse(text, reviver) {
    if (typeof text === 'string' && text.includes('content_block_delta')) {
      deltaParseCount += 1;
    }
    return origParse.call(this, text, reviver);
  };
  t.after(() => {
    JSON.parse = origParse;
  });

  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-claude-code-session-id': 'sess-anth-native' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      stream: true,
      max_tokens: 128,
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes('🚀'), 'split multi-byte UTF-8 sequence preserved in client output');

  assert.ok(
    deltaParseCount <= 1,
    `expected <= 1 delta parse (firstTokenObserver only) across 25 delta frames, got ${deltaParseCount}`,
  );
  // Also prove parseSSEUsage itself performs strictly 0 JSON.parse calls across all 25 text deltas
  deltaParseCount = 0;
  for (let i = 0; i < 25; i++) {
    parseSSEUsage(
      sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `tok-${i}` } }),
      0,
      manager,
    );
  }
  assert.equal(deltaParseCount, 0, 'parseSSEUsage must skip JSON.parse on all 25 text-delta frames');

  assert.equal(manager.accounts[0].usage.recent.length, 1, 'exact-once recordTokenUsage');
  assert.equal(manager.accounts[0].usage.totalInputTokens, 120);
  assert.equal(manager.accounts[0].usage.totalOutputTokens, 64);
  assert.equal(manager.accounts[0].usage.totalCacheReadTokens, 45);
  assert.equal(manager.accounts[0].usage.totalCacheCreationTokens, 15);
  assert.equal(manager.accounts[0].usage.recent[0].cacheTokens, 60);
  assert.equal(manager.accounts[0].usage.bySession['sess-anth-native'].cacheReadTokens, 45);
  assert.equal(manager.accounts[0].usage.bySession['sess-anth-native'].cacheCreationTokens, 15);
});

test('ADR-001 (b): Anthropic mid-stream abort after message_start still books partial input/cache usage once in finally', async (t) => {
  const upstream = await serve(t, http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      sseFrame({
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 210,
            cache_read_input_tokens: 80,
            cache_creation_input_tokens: 20,
            output_tokens: 0,
          },
        },
      }),
    );
    res.write(sseFrame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } }));
    setTimeout(() => {
      // Abruptly sever the upstream socket before message_delta
      res.socket?.destroy();
    }, 25);
  }));

  const manager = new AccountManager(
    [{ name: 'anth-abort', provider: 'anthropic', type: 'api-key', apiKey: 'sk-ant-real', upstream }],
    0.98,
  );
  const config = { upstream, proxy: {}, autoHealthCheck: { enabled: false } };
  const base = await serve(t, createProxyServer(manager, config));

  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-claude-code-session-id': 'sess-abort' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        stream: true,
        max_tokens: 128,
        messages: [{ role: 'user', content: 'cut off' }],
      }),
    });
    await res.text();
  } catch {
    // Expected truncated stream / socket reset from proxy destroying client res
  }

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(manager.accounts[0].usage.recent.length, 1, 'partial usage booked exactly once');
  assert.equal(manager.accounts[0].usage.totalInputTokens, 210);
  assert.equal(manager.accounts[0].usage.totalCacheReadTokens, 80);
  assert.equal(manager.accounts[0].usage.totalCacheCreationTokens, 20);
  assert.equal(manager.accounts[0].usage.totalOutputTokens, 0);
});

test('ADR-001 (c): OpenAI -> Anthropic cross-provider SSE books pre-translation usage once and strips proxy credentials', async (t) => {
  let receivedHeaders = null;
  const upstream = await serve(t, http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    receivedHeaders = { ...req.headers };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sseFrame({ choices: [{ delta: { content: 'hello from openai' }, finish_reason: null }] }));
    res.write(
      sseFrame({
        choices: [],
        usage: {
          prompt_tokens: 180,
          completion_tokens: 42,
          prompt_tokens_details: { cached_tokens: 60 },
        },
      }),
    );
    res.write(sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.end('data: [DONE]\n\n');
  }));

  const manager = new AccountManager(
    [{ name: 'oai-1', provider: 'codex', type: 'api-key', apiKey: 'sk-oai-upstream', upstream }],
    0.98,
    { crossProviderFallback: true },
  );
  const usage = new ClientUsageTracker();
  const config = {
    upstream,
    proxy: {
      apiKey: 'admin-secret',
      clientKeys: [{ name: 'dev-key', key: 'proxy-client-secret' }],
    },
    autoHealthCheck: { enabled: false },
  };
  const base = await serve(t, createProxyServer(manager, config, {}, null, usage));

  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': 'proxy-client-secret',
      'x-claude-code-session-id': 'sess-oai-to-anth',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      stream: true,
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(res.status, 200);
  const sse = await res.text();
  assert.ok(sse.includes('hello from openai'));
  assert.ok(sse.includes('message_stop'));

  // Proxy credential must NEVER reach upstream
  assert.equal(receivedHeaders['x-api-key'], undefined, 'proxy x-api-key stripped');
  assert.equal(receivedHeaders['authorization'], 'Bearer sk-oai-upstream', 'upstream account key injected');

  // Pre-translation usage booked exactly once with cached_tokens preserved
  assert.equal(manager.accounts[0].usage.recent.length, 1);
  assert.equal(manager.accounts[0].usage.totalInputTokens, 180);
  assert.equal(manager.accounts[0].usage.totalOutputTokens, 42);
  assert.equal(manager.accounts[0].usage.totalCacheReadTokens, 60);
});

test('ADR-001 (d): Anthropic -> OpenAI cross-provider SSE preserves pre-translation cache tokens and books once', async (t) => {
  const upstream = await serve(t, http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      sseFrame({
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 150,
            cache_read_input_tokens: 75,
            cache_creation_input_tokens: 25,
            output_tokens: 0,
          },
        },
      }),
    );
    res.write(sseFrame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello from claude' } }));
    res.write(sseFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 33 } }));
    res.end(sseFrame({ type: 'message_stop' }));
  }));

  const manager = new AccountManager(
    [{ name: 'anth-cross', provider: 'anthropic', type: 'api-key', apiKey: 'sk-ant-upstream', upstream }],
    0.98,
    { crossProviderFallback: true },
  );
  const config = { upstream, proxy: {}, autoHealthCheck: { enabled: false } };
  const base = await serve(t, createProxyServer(manager, config));

  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-claude-code-session-id': 'sess-anth-to-oai' },
    body: JSON.stringify({
      model: 'gpt-4o',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes('hello from claude'));
  assert.ok(body.includes('data: [DONE]'));

  assert.equal(manager.accounts[0].usage.recent.length, 1);
  assert.equal(manager.accounts[0].usage.totalInputTokens, 150);
  assert.equal(manager.accounts[0].usage.totalOutputTokens, 33);
  assert.equal(manager.accounts[0].usage.totalCacheReadTokens, 75);
  assert.equal(manager.accounts[0].usage.totalCacheCreationTokens, 25);
});

test('ADR-001 (e): Codex Responses -> OpenAI SSE, Codex Responses -> Anthropic SSE, and Native Codex omitted content-type all book usage once', async (t) => {
  const codexSse = [
    sseFrame({ type: 'response.created', response: { id: 'resp_1' } }),
    sseFrame({ type: 'response.output_text.delta', delta: 'codex-ok' }),
    sseFrame({
      type: 'response.completed',
      response: {
        id: 'resp_1',
        status: 'completed',
        usage: {
          input_tokens: 90,
          output_tokens: 28,
          input_tokens_details: { cached_tokens: 30 },
        },
      },
    }),
  ].join('');

  let omitContentType = false;
  const upstream = await serve(t, http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    if (omitContentType) {
      res.writeHead(200, {});
    } else {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    }
    res.end(codexSse);
  }));

  const makeAccount = (name) => ({
    name,
    provider: 'codex',
    type: 'oauth',
    accessToken: 'codex-oauth-token',
    expiresAt: Date.now() + 3600_000,
    upstream,
  });

  // 1. Codex Responses -> OpenAI SSE
  {
    const manager = new AccountManager([makeAccount('codex-oai')], 0.98, { crossProviderFallback: true });
    const base = await serve(t, createProxyServer(manager, { upstream, proxy: {}, autoHealthCheck: { enabled: false } }));
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('codex-ok'));
    assert.equal(manager.accounts[0].usage.recent.length, 1, 'Codex->OpenAI booked once');
    assert.equal(manager.accounts[0].usage.totalInputTokens, 90);
    assert.equal(manager.accounts[0].usage.totalOutputTokens, 28);
  }

  // 2. Codex Responses -> Anthropic SSE (2-stage transform chain must NOT double-book)
  {
    const manager = new AccountManager([makeAccount('codex-anth')], 0.98, { crossProviderFallback: true });
    const base = await serve(t, createProxyServer(manager, { upstream, proxy: {}, autoHealthCheck: { enabled: false } }));
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, max_tokens: 128, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('codex-ok'));
    assert.ok(body.includes('message_stop'));
    assert.equal(manager.accounts[0].usage.recent.length, 1, 'Codex->Anthropic 2-stage transform must book once');
    assert.equal(manager.accounts[0].usage.totalInputTokens, 90);
    assert.equal(manager.accounts[0].usage.totalOutputTokens, 28);
  }

  // 3. Native Codex /backend-api/codex/responses with OMITTED content-type header
  {
    omitContentType = true;
    const manager = new AccountManager([makeAccount('codex-native')], 0.98);
    const base = await serve(t, createProxyServer(manager, { upstream, proxy: {}, autoHealthCheck: { enabled: false } }));
    const res = await fetch(`${base}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', stream: true, input: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    const body = await res.text();
    assert.ok(body.includes('response.completed'));
    assert.equal(manager.accounts[0].usage.recent.length, 1, 'Native Codex omitted content-type booked once');
    assert.equal(manager.accounts[0].usage.totalInputTokens, 90);
    assert.equal(manager.accounts[0].usage.totalOutputTokens, 28);
  }
});

test('PERF-02: Single-parse CoW failover retry preserves immutable bodyEnvelope across accounts with different stripRequestFields and accountUuid', async (t) => {
  const uuidOrig = '00000000-0000-4000-8000-000000000000';
  const uuid1 = '11111111-1111-4111-8111-111111111111';
  const uuid2 = '22222222-2222-4222-8222-222222222222';
  const seen = [];

  const upstream = await serve(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.push({ auth: req.headers['x-api-key'], body: parsed });

    if (seen.length === 1) {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'retry-after': '120',
        'anthropic-ratelimit-unified-5h-status': 'rejected',
      });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'quota exhausted' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_ok', type: 'message', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5 } }));
  }));

  const manager = new AccountManager(
    [
      {
        name: 'acct-1',
        provider: 'anthropic',
        type: 'api-key',
        apiKey: 'key-1',
        accountUuid: uuid1,
        stripRequestFields: ['context_management'],
        upstream,
      },
      {
        name: 'acct-2',
        provider: 'anthropic',
        type: 'api-key',
        apiKey: 'key-2',
        accountUuid: uuid2,
        upstream,
      },
    ],
    0.98,
  );
  const base = await serve(t, createProxyServer(manager, { upstream, proxy: {}, autoHealthCheck: { enabled: false } }));

  const largePadding = 'x'.repeat(32_000);
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 64,
      context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] },
      metadata: { user_id: `{"account_uuid":"${uuidOrig}","session_id":"s1"}` },
      messages: [{ role: 'user', content: largePadding }],
    }),
  });
  assert.equal(res.status, 200);
  await res.text();

  assert.equal(seen.length, 2, 'failed over from acct-1 to acct-2');
  assert.equal(seen[0].auth, 'key-1');
  assert.ok(seen[0].body.metadata.user_id.includes(uuid1), 'acct-1 received uuid1');
  assert.equal(seen[0].body.context_management, undefined, 'acct-1 stripped context_management');

  assert.equal(seen[1].auth, 'key-2');
  assert.ok(seen[1].body.metadata.user_id.includes(uuid2), 'acct-2 received uuid2');
  assert.deepEqual(
    seen[1].body.context_management,
    { edits: [{ type: 'clear_tool_uses_20250919' }] },
    'acct-2 kept context_management intact (CoW immutability)',
  );
});

test('PERF-04: /agent-lb/status caching, ETag/304, ?compact=1, Cache-Control: no-store, admin/client isolation, and 0ms mutation invalidation', async (t) => {
  const manager = new AccountManager(
    [
      { name: 'acct-a', provider: 'anthropic', type: 'api-key', apiKey: 'k-a' },
      { name: 'acct-b', provider: 'anthropic', type: 'api-key', apiKey: 'k-b' },
    ],
    0.98,
  );
  // Seed usage/session data so full vs compact differs clearly
  manager.beginSession('sess-1', { client: 'dev' });
  manager.recordTokenUsage(0, 'sess-1', 'claude-sonnet-4-6', { input_tokens: 500, output_tokens: 120 });

  let getStatusCalls = 0;
  const origGetStatus = manager.getStatus.bind(manager);
  manager.getStatus = (opts) => {
    getStatusCalls += 1;
    return origGetStatus(opts);
  };

  const config = {
    proxy: {
      apiKey: 'admin-key-123',
      clientKeys: [{ name: 'worker', key: 'client-key-456' }],
    },
    autoHealthCheck: { enabled: false },
  };
  const base = await serve(t, createProxyServer(manager, config));

  // 1. Cold miss (admin)
  const r1 = await fetch(`${base}/agent-lb/status`, {
    headers: { 'x-api-key': 'admin-key-123' },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('cache-control'), 'no-store');
  assert.ok((r1.headers.get('vary') || '').includes('Authorization'));
  const etag1 = r1.headers.get('etag');
  assert.ok(etag1 && etag1.startsWith('W/"'), `expected weak ETag, got ${etag1}`);
  const fullText = await r1.text();
  const body1 = JSON.parse(fullText);
  assert.equal(typeof body1.statusEpoch, 'string');
  assert.equal(typeof body1.statusRevision, 'number');
  assert.equal(getStatusCalls, 1);

  // 2. Cache hit without If-None-Match (getStatus NOT re-invoked)
  const r2 = await fetch(`${base}/agent-lb/status`, {
    headers: { 'x-api-key': 'admin-key-123' },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('etag'), etag1);
  assert.equal(await r2.text(), fullText);
  assert.equal(getStatusCalls, 1, 'cached hit must not rebuild status payload');

  // 3. Conditional GET with matching If-None-Match -> 304 Not Modified
  const r3 = await fetch(`${base}/agent-lb/status`, {
    headers: { 'x-api-key': 'admin-key-123', 'if-none-match': etag1 },
  });
  assert.equal(r3.status, 304);
  assert.equal(r3.headers.get('cache-control'), 'no-store');
  assert.equal(r3.headers.get('etag'), etag1);
  assert.equal(await r3.text(), '');
  assert.equal(getStatusCalls, 1);

  // 4. Compact mode (?compact=1) gets distinct ETag, strips heavy arrays, and is smaller
  const rCompact = await fetch(`${base}/agent-lb/status?compact=1`, {
    headers: { 'x-api-key': 'admin-key-123' },
  });
  assert.equal(rCompact.status, 200);
  const etagCompact = rCompact.headers.get('etag');
  assert.notEqual(etagCompact, etag1);
  const compactText = await rCompact.text();
  const compactBody = JSON.parse(compactText);
  assert.equal(compactBody.accounts[0].usage.bySession, undefined);
  assert.equal(compactBody.accounts[0].usage.recent, undefined);
  assert.equal(compactBody.sessions.items, undefined);
  assert.ok(compactText.length < fullText.length, 'compact JSON must be smaller than full JSON');

  // 5. Delegated client key gets isolated cache slot + distinct ETag
  const rClient = await fetch(`${base}/agent-lb/status`, {
    headers: { 'x-api-key': 'client-key-456' },
  });
  assert.equal(rClient.status, 200);
  const etagClient = rClient.headers.get('etag');
  assert.notEqual(etagClient, etag1, 'admin and client scopes must have distinct ETags');
  await rClient.text();

  // 6. Control-plane mutation (POST /agent-lb/switch) immediately invalidates cache (0ms staleness)
  const sw = await fetch(`${base}/agent-lb/switch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'admin-key-123' },
    body: JSON.stringify({ account: 'acct-b' }),
  });
  assert.equal(sw.status, 200);
  await sw.text();

  const rAfterSwitch = await fetch(`${base}/agent-lb/status`, {
    headers: { 'x-api-key': 'admin-key-123', 'if-none-match': etag1 },
  });
  assert.equal(rAfterSwitch.status, 200, 'stale ETag must miss immediately after switch');
  const bodyAfterSwitch = await rAfterSwitch.json();
  assert.ok(bodyAfterSwitch.statusRevision > body1.statusRevision);
  assert.equal(bodyAfterSwitch.currentAccount, 'acct-b');

  // 7. Direct AccountManager mutation (markRateLimited) also invalidates immediately via onStateChange
  const etagAfterSwitch = rAfterSwitch.headers.get('etag');
  manager.markRateLimited(1, 120);
  const rAfterRateLimit = await fetch(`${base}/agent-lb/status`, {
    headers: { 'x-api-key': 'admin-key-123', 'if-none-match': etagAfterSwitch },
  });
  assert.equal(rAfterRateLimit.status, 200, 'stale ETag must miss immediately after markRateLimited');
  const bodyAfterRateLimit = await rAfterRateLimit.json();
  assert.ok(bodyAfterRateLimit.statusRevision > bodyAfterSwitch.statusRevision);
});

test('PERF-03: AdmissionGate returns to active === 0 after mid-stream client abort, 429 failover, and Codex 200 peekSseHead quota failover', async (t) => {
  t.after(() => destroyUpstreamAgents());

  // Scenario 1: Mid-stream client abort
  {
    const upstream = await serve(t, http.createServer(async (req, res) => {
      for await (const _chunk of req) { /* consume */ }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(sseFrame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'start' } }));
      // Keep open until client aborts
      const timer = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 20);
      req.on('close', () => clearInterval(timer));
      res.on('close', () => clearInterval(timer));
    }));

    const manager = new AccountManager(
      [{ name: 'abort-a', provider: 'anthropic', type: 'api-key', apiKey: 'k1', upstream }],
      0.98,
    );
    const base = await serve(t, createProxyServer(manager, { upstream, proxy: {}, autoHealthCheck: { enabled: false } }));

    const ac = new AbortController();
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
      signal: ac.signal,
    });
    const reader = res.body.getReader();
    await reader.read(); // read first chunk
    ac.abort();
    await reader.cancel().catch(() => {});
    await waitForPoolIdle();
    assert.equal(upstreamPoolStatus().active, 0, 'pool active must return to 0 after client abort');
  }

  // Scenario 2: 429 quota failover
  {
    let calls = 0;
    const upstream = await serve(t, http.createServer(async (req, res) => {
      for await (const _chunk of req) { /* consume */ }
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'retry-after': '60',
          'anthropic-ratelimit-unified-5h-status': 'rejected',
        });
        res.end(JSON.stringify({ error: { message: 'quota rejected' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'ok', usage: { input_tokens: 10, output_tokens: 5 } }));
    }));

    const manager = new AccountManager(
      [
        { name: 'rl-1', provider: 'anthropic', type: 'api-key', apiKey: 'k1', upstream },
        { name: 'rl-2', provider: 'anthropic', type: 'api-key', apiKey: 'k2', upstream },
      ],
      0.98,
    );
    const base = await serve(t, createProxyServer(manager, { upstream, proxy: {}, autoHealthCheck: { enabled: false } }));
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    await res.text();
    await waitForPoolIdle();
    assert.equal(upstreamPoolStatus().active, 0, 'pool active must return to 0 after 429 failover');
  }

  // Scenario 3: Codex 200 peekSseHead usage_limit_reached failover
  {
    let calls = 0;
    const upstream = await serve(t, http.createServer(async (req, res) => {
      for await (const _chunk of req) { /* consume */ }
      calls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (calls === 1) {
        res.write(sseFrame({ type: 'response.created', response: { id: 'r1' } }));
        res.end(
          sseFrame({
            type: 'response.failed',
            response: {
              error: {
                code: 'usage_limit_reached',
                message: 'Usage limit reached',
                resets_in_seconds: 600,
              },
            },
          }),
        );
        return;
      }
      res.write(sseFrame({ type: 'response.created', response: { id: 'r2' } }));
      res.write(sseFrame({ type: 'response.output_text.delta', delta: 'recovered' }));
      res.end(
        sseFrame({
          type: 'response.completed',
          response: { id: 'r2', status: 'completed', usage: { input_tokens: 20, output_tokens: 8 } },
        }),
      );
    }));

    const manager = new AccountManager(
      [
        { name: 'c1', provider: 'codex', type: 'oauth', accessToken: 't1', expiresAt: Date.now() + 3600_000, upstream },
        { name: 'c2', provider: 'codex', type: 'oauth', accessToken: 't2', expiresAt: Date.now() + 3600_000, upstream },
      ],
      0.98,
    );
    const base = await serve(t, createProxyServer(manager, { upstream, proxy: {}, autoHealthCheck: { enabled: false } }));
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('recovered'));
    assert.equal(calls, 2);
    await waitForPoolIdle();
    assert.equal(upstreamPoolStatus().active, 0, 'pool active must return to 0 after peekSseHead failover');
  }
});

test('PERF-04: StateWriter coalesces runtime mutations with 0 idle writes and performs exactly 1 write on double shutdown flush', async (t) => {
  const upstream = await serve(t, http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'm1', usage: { input_tokens: 40, output_tokens: 10 } }));
  }));

  const manager = new AccountManager(
    [
      { name: 'sw-1', provider: 'anthropic', type: 'api-key', apiKey: 'k1', upstream },
      { name: 'sw-2', provider: 'anthropic', type: 'api-key', apiKey: 'k2', upstream },
    ],
    0.98,
  );
  const clientUsage = new ClientUsageTracker();
  const writtenSnapshots = [];
  const stateWriter = new StateWriter({
    snapshotFn: () => ({
      quota: manager.exportQuotaState(),
      clients: clientUsage.export(),
    }),
    writeFn: async (snapshot) => {
      writtenSnapshots.push(snapshot);
    },
    debounceMs: 60_000,
    maxDelayMs: 120_000,
  });
  t.after(() => stateWriter.stop());

  const hooks = {
    markStateDirty: () => stateWriter.markDirty(),
    saveState: () => stateWriter.flush(),
  };
  const server = createProxyServer(manager, { upstream, proxy: {}, autoHealthCheck: { enabled: false } }, hooks, null, clientUsage);
  const base = await serve(t, server);

  // Idle safety flush writes 0 times
  await stateWriter.flush();
  assert.equal(writtenSnapshots.length, 0, '0 writes when idle');

  // Multiple proxy requests + control mutation coalesce into pending dirty state
  for (let i = 0; i < 3; i++) {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 32, messages: [{ role: 'user', content: `msg-${i}` }] }),
    });
    assert.equal(res.status, 200);
    await res.text();
  }
  const sw = await fetch(`${base}/agent-lb/switch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'sw-2' }),
  });
  assert.equal(sw.status, 200);
  await sw.text();

  assert.equal(writtenSnapshots.length, 0, 'coalesced prior to debounce/flush');
  assert.equal(stateWriter.stats().dirty, true);
  assert.ok(stateWriter.stats().coalesced > 0, 'multiple mutations coalesced');

  // Graceful shutdown double-flush path (identical to src/index.js shutdown())
  stateWriter.stop();
  await stateWriter.flush({ force: true });
  await server.flushPendingState();

  assert.equal(writtenSnapshots.length, 1, 'shutdown must perform exactly ONE atomic state write');
  assert.equal(stateWriter.stats().writes, 1);
  assert.equal(stateWriter.stats().dirty, false);
});

test('Review fix #1: prober/policy/cooldown AccountManager mutations and clientUsage/dimensionUsage recording dirty StateWriter (after writes >= 1) and invalidate StatusCache', async (t) => {
  const upstream = await serve(t, http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    // Return 500 with no quota headers so accountManager.recordTokenUsage does NOT run
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'upstream failed' } }));
  }));

  const manager = new AccountManager(
    [{ name: 'probe-acct', provider: 'anthropic', type: 'oauth', accessToken: 't1', expiresAt: Date.now() + 3600_000, upstream }],
    0.98,
  );
  const clientUsage = new ClientUsageTracker();
  const dimensionUsage = new UsageDimensionTracker();
  const snapshots = [];
  const stateWriter = new StateWriter({
    snapshotFn: () => ({
      quota: manager.exportQuotaState(),
      clients: clientUsage.export(),
      usageDimensions: dimensionUsage.export(),
    }),
    writeFn: async (snap) => {
      snapshots.push(snap);
    },
    debounceMs: 60_000,
    maxDelayMs: 120_000,
  });
  t.after(() => stateWriter.stop());

  const config = {
    upstream,
    proxy: {
      apiKey: 'admin-key',
      clientKeys: [{ name: 'ci-bot', key: 'ci-secret' }],
      usageDimensions: [{ name: 'project', header: 'x-project' }],
    },
    autoHealthCheck: { enabled: false },
  };
  const hooks = {
    markStateDirty: () => stateWriter.markDirty(),
    saveState: () => stateWriter.flush(),
  };
  const server = createProxyServer(manager, config, hooks, null, clientUsage, dimensionUsage);
  const base = await serve(t, server);

  // Establish baseline writes === 1, dirty === false (simulates post-initial-flush steady state)
  await stateWriter.flush({ force: true });
  assert.equal(stateWriter.stats().writes, 1);
  assert.equal(stateWriter.stats().dirty, false);

  const getStatus = async (ifNoneMatch = null) => {
    const headers = { 'x-api-key': 'admin-key' };
    if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;
    const res = await fetch(`${base}/agent-lb/status`, { headers });
    const text = await res.text();
    return { status: res.status, etag: res.headers.get('etag'), body: text ? JSON.parse(text) : null };
  };

  const mutations = [
    ['applyUsageData', () => manager.applyUsageData(0, { fiveHour: { utilization: 0.42, resetAt: Date.now() + 3600_000 } })],
    ['applyProfileData', () => manager.applyProfileData(0, { organizationType: 'claude_max', seatTier: '20x' })],
    ['applyBackendQuota', () => manager.applyBackendQuota(0, { provider: 'glm', remaining: 80 })],
    ['setRoutingPolicy', () => manager.setRoutingPolicy(0, 'burn-first')],
    ['pauseAccount', () => manager.pauseAccount(0, 15)],
    ['markEntitlementDenied', () => manager.markEntitlementDenied(0, 60)],
    ['markIdentityVerificationRequired', () => manager.markIdentityVerificationRequired(0, 60)],
    ['clearIdentityVerification', () => manager.clearIdentityVerification(0)],
  ];

  for (const [label, mutate] of mutations) {
    const before = await getStatus();
    assert.equal(before.status, 200);
    const writesBefore = stateWriter.stats().writes;
    assert.equal(stateWriter.stats().dirty, false, `${label}: clean before mutation`);

    mutate();

    assert.equal(stateWriter.stats().dirty, true, `${label}: must dirty StateWriter`);
    const after = await getStatus(before.etag);
    assert.equal(after.status, 200, `${label}: must invalidate StatusCache immediately`);
    assert.ok(after.body.statusRevision > before.body.statusRevision, `${label}: revision bumped`);

    await stateWriter.flush();
    assert.equal(stateWriter.stats().writes, writesBefore + 1, `${label}: flushed to disk`);
    assert.equal(stateWriter.stats().dirty, false);
  }

  // Clear cooldowns so request is forwarded, then verify clientUsage + dimensionUsage dirty StateWriter & invalidate StatusCache
  manager.accounts[0].entitlementDeniedUntil = null;
  manager.accounts[0].pausedUntil = null;
  const beforeReq = await getStatus();
  const writesBeforeReq = stateWriter.stats().writes;
  assert.equal(stateWriter.stats().dirty, false);

  const reqRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': 'ci-secret',
      'x-project': 'alpha-repo',
    },
    body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(reqRes.status, 500);
  await reqRes.text();

  assert.equal(stateWriter.stats().dirty, true, 'clientUsage/dimensionUsage recording must dirty StateWriter even on failed upstream');
  const afterReq = await getStatus(beforeReq.etag);
  assert.equal(afterReq.status, 200, 'clientUsage/dimensionUsage recording must invalidate StatusCache');
  assert.ok(afterReq.body.statusRevision > beforeReq.body.statusRevision);

  await stateWriter.flush({ force: true });
  assert.equal(stateWriter.stats().writes, writesBeforeReq + 1);
  const lastSnap = snapshots[snapshots.length - 1];
  assert.equal(lastSnap.clients['ci-bot'].requests, 1);
  assert.equal(lastSnap.usageDimensions.project['alpha-repo'].requests, 1);
});

test('Review fix #2: Codex HTTP 200 SSE usage_limit_reached fails over via peekSseHead even when upstream omits content-type', async (t) => {
  t.after(() => destroyUpstreamAgents());

  for (const mode of ['native-codex', 'codex-to-openai']) {
    let calls = 0;
    const upstream = await serve(t, http.createServer(async (req, res) => {
      for await (const _chunk of req) { /* consume */ }
      calls += 1;
      // Deliberately OMIT Content-Type header (as chatgpt.com Codex backend does)
      res.writeHead(200, {});
      if (calls === 1) {
        res.write(sseFrame({ type: 'response.created', response: { id: 'r_limit' } }));
        res.end(
          sseFrame({
            type: 'response.failed',
            response: {
              error: {
                code: 'usage_limit_reached',
                message: 'Usage limit reached',
                resets_in_seconds: 900,
              },
            },
          }),
        );
        return;
      }
      res.write(sseFrame({ type: 'response.created', response: { id: 'r_ok' } }));
      res.write(sseFrame({ type: 'response.output_text.delta', delta: 'omitted-ct-recovered' }));
      res.end(
        sseFrame({
          type: 'response.completed',
          response: { id: 'r_ok', status: 'completed', usage: { input_tokens: 18, output_tokens: 7 } },
        }),
      );
    }));

    const manager = new AccountManager(
      [
        { name: `${mode}-1`, provider: 'codex', type: 'oauth', accessToken: 't1', expiresAt: Date.now() + 3600_000, upstream },
        { name: `${mode}-2`, provider: 'codex', type: 'oauth', accessToken: 't2', expiresAt: Date.now() + 3600_000, upstream },
      ],
      0.98,
    );
    const base = await serve(t, createProxyServer(manager, { upstream, proxy: {}, autoHealthCheck: { enabled: false } }));

    const url = mode === 'native-codex' ? `${base}/backend-api/codex/responses` : `${base}/v1/chat/completions`;
    const body =
      mode === 'native-codex'
        ? { model: 'gpt-5.6-sol', stream: true, input: [{ role: 'user', content: 'hi' }] }
        : { model: 'gpt-5.6-sol', stream: true, messages: [{ role: 'user', content: 'hi' }] };

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, `${mode}: status 200 after failover`);
    const text = await res.text();
    assert.ok(text.includes('omitted-ct-recovered'), `${mode}: received recovered stream from account 2`);
    assert.equal(calls, 2, `${mode}: peekSseHead triggered failover across omitted content-type`);
    assert.equal(manager.accounts[0].status, 'throttled', `${mode}: spent account held`);
    assert.equal(manager.accounts[1].usage.recent.length, 1, `${mode}: usage booked once on account 2`);
    await waitForPoolIdle();
    assert.equal(upstreamPoolStatus().active, 0, `${mode}: zero leaked permits`);
  }
});

test('Review fix #3: createCodexResponsesToOpenAITransformStream flushes trailing line without newline and books response.incomplete usage', async () => {
  const runStream = async (chunks) => {
    const usages = [];
    const transform = createCodexResponsesToOpenAITransformStream('gpt-5.6-sol', (u) => usages.push(u));
    const out = [];
    transform.on('data', (c) => out.push(c.toString('utf8')));
    const done = new Promise((resolve, reject) => {
      transform.on('end', resolve);
      transform.on('error', reject);
    });
    for (const c of chunks) transform.write(c);
    transform.end();
    await done;
    return { output: out.join(''), usages };
  };

  // Case A: trailing response.completed WITHOUT final '\n' (with split multi-byte UTF-8)
  const completedFrame = Buffer.from(
    `data: ${JSON.stringify({
      type: 'response.completed',
      response: {
        id: 'resp_eof',
        status: 'completed',
        note: '🎉',
        usage: { input_tokens: 44, output_tokens: 16 },
      },
    })}`,
    'utf8',
  );
  const splitAt = completedFrame.indexOf(Buffer.from('🎉', 'utf8')) + 2;
  const resA = await runStream([
    Buffer.from(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hello' })}\n\n`),
    completedFrame.subarray(0, splitAt),
    completedFrame.subarray(splitAt),
  ]);
  assert.equal(resA.usages.length, 1, 'trailing response.completed without newline must invoke onUsage once');
  assert.deepEqual(resA.usages[0], { input_tokens: 44, output_tokens: 16 });
  assert.ok(resA.output.includes('"finish_reason":"stop"'));
  assert.ok(resA.output.includes('data: [DONE]'));
  assert.ok(!resA.output.includes('stream_truncated'), 'must not falsely emit stream_truncated');

  // Case B: response.incomplete WITH usage (and without trailing '\n')
  const resB = await runStream([
    Buffer.from(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'partial' })}\n\n`),
    Buffer.from(
      `data: ${JSON.stringify({
        type: 'response.incomplete',
        response: {
          incomplete_details: { reason: 'max_output_tokens' },
          usage: { input_tokens: 77, output_tokens: 19 },
        },
      })}`,
    ),
  ]);
  assert.equal(resB.usages.length, 1, 'response.incomplete with usage must invoke onUsage once');
  assert.deepEqual(resB.usages[0], { input_tokens: 77, output_tokens: 19 });
  assert.ok(resB.output.includes('"finish_reason":"length"'));
  assert.ok(resB.output.includes('"total_tokens":96'));
  assert.ok(resB.output.includes('data: [DONE]'));
  assert.ok(!resB.output.includes('stream_truncated'));
});
