import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Readable } from 'node:stream';

import {
  startMuseCodeDeviceFlow,
  pollMuseCodeDeviceToken,
  mintMuseCodeApiKey,
  resolveMuseCodeApiKey,
  normalizeMuseCodeAuthImport,
  resolveMuseCodeUpstreamModel,
  translateAnthropicToOpenAiChat,
  translateOpenAiChatToAnthropic,
  parseRetryAfterToIso,
  MUSE_CODE_CLIENT_ID,
} from '../src/muse-code-oauth.js';
import { MuseAccountStore } from '../src/muse-accounts.js';
import { createMuseControlHandler, isMuseAgentAllowedPath } from '../src/control-muse.js';
import { handleMuseOpenAiRequest, listAvailableMuseModels } from '../src/muse-openai-adapter.js';
import { sanitizeMuseForViewer } from '../src/viewer-sanitizer.js';
import { isOperatorAllowedPath } from '../src/viewer-users-admin.js';

function makeJsonResponse(status, body, headers = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function makeSseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-oauth-test-'));
  const keyPath = path.join(dir, 'keys', 'muse.key');
  const storagePath = path.join(dir, 'accounts', 'muse-accounts.json.enc');
  const store = new MuseAccountStore({
    storagePath,
    encryptionKeyPath: keyPath,
    regions: ['direct'],
    defaultRegion: 'direct',
  });
  return { dir, keyPath, storagePath, store };
}

function makeMockReqRes({ method = 'POST', url = '/', headers = {}, body = null } = {}) {
  const raw = body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
  req.method = method;
  req.url = url;
  req.headers = headers;

  let statusCode = 0;
  let respHeaders = {};
  const chunks = [];
  const res = {
    headersSent: false,
    writeHead(code, hdrs = {}) {
      statusCode = code;
      respHeaders = hdrs;
      res.headersSent = true;
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    },
    end(chunk) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    },
    getStatus: () => statusCode,
    getHeaders: () => respHeaders,
    getText: () => Buffer.concat(chunks).toString('utf8'),
    getJson: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
  };
  return { req, res };
}

test('startMuseCodeDeviceFlow validates Meta auth URL and rejects redirects/non-Meta domains', async () => {
  const seen = [];
  const res = await startMuseCodeDeviceFlow({
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return makeJsonResponse(200, {
        device_code: 'dev-code-123',
        user_code: 'ABCD-1234',
        verification_uri: 'https://auth.meta.com/oauth/device/',
        verification_uri_complete: 'https://auth.meta.com/oauth/device/?code=ABCD-1234',
        expires_in: 600,
        interval: 2,
      });
    },
    now: () => 1_700_000_000_000,
  });

  assert.equal(seen[0].url, 'https://auth.meta.com/oidc/device/authorization/');
  assert.equal(seen[0].init.redirect, 'manual');
  assert.ok(seen[0].init.body.includes(`client_id=${MUSE_CODE_CLIENT_ID}`));
  assert.equal(res.userCode, 'ABCD-1234');
  assert.equal(res.verificationUriComplete, 'https://auth.meta.com/oauth/device/?code=ABCD-1234');
  assert.equal(res.intervalSec, 2);

  // Fail-closed on 3xx redirect
  await assert.rejects(
    () => startMuseCodeDeviceFlow({ fetchImpl: async () => new Response('', { status: 302 }) }),
    /redirected/i,
  );

  // Reject non-Meta phishing verification_uri
  await assert.rejects(
    () => startMuseCodeDeviceFlow({
      fetchImpl: async () => makeJsonResponse(200, {
        device_code: 'dev',
        user_code: 'XXXX',
        verification_uri: 'https://evil.example.com/phish',
      }),
    }),
    /incomplete/i,
  );
});

test('pollMuseCodeDeviceToken handles pending, slow_down, denied, expired, and authorized', async () => {
  const pending = await pollMuseCodeDeviceToken({
    deviceCode: 'd1',
    fetchImpl: async () => makeJsonResponse(400, { error: 'authorization_pending' }),
  });
  assert.equal(pending.status, 'pending');

  const slow = await pollMuseCodeDeviceToken({
    deviceCode: 'd1',
    fetchImpl: async () => makeJsonResponse(400, { error: 'slow_down' }),
  });
  assert.equal(slow.status, 'slow_down');

  const denied = await pollMuseCodeDeviceToken({
    deviceCode: 'd1',
    fetchImpl: async () => makeJsonResponse(400, { error: 'access_denied' }),
  });
  assert.equal(denied.status, 'denied');

  const expired = await pollMuseCodeDeviceToken({
    deviceCode: 'd1',
    fetchImpl: async () => makeJsonResponse(400, { error: 'expired_token' }),
  });
  assert.equal(expired.status, 'expired');

  const authed = await pollMuseCodeDeviceToken({
    deviceCode: 'd1',
    fetchImpl: async () => makeJsonResponse(200, {
      access_token: 'dca:secret-token-xyz',
      refresh_token: 'ref-xyz',
      expires_in: 3600,
    }),
    now: () => 1_700_000_000_000,
  });
  assert.equal(authed.status, 'authorized');
  assert.equal(authed.accessToken, 'dca:secret-token-xyz');
  assert.equal(authed.refreshToken, 'ref-xyz');
  assert.equal(authed.tokenExpiresAt, new Date(1_700_003_600_000).toISOString());
});

test('mintMuseCodeApiKey & resolveMuseCodeApiKey deduplicate concurrent mints and encrypt at rest', async () => {
  const { dir, storagePath, keyPath, store } = createTempStore();
  try {
    await store.addAccount({ name: 'muse-1', vpnRegion: 'direct' });
    await store.saveMuseCodeAuth('muse-1', {
      accessToken: 'dca:durable-token-001',
      apiKey: null,
      apiKeyExpiresAt: null,
    });

    let mintCalls = 0;
    const mockFetch = async (url, init) => {
      assert.equal(url, 'https://api.meta.ai/muse-code/key');
      assert.equal(init.headers.Authorization, 'Bearer dca:durable-token-001');
      mintCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return makeJsonResponse(200, {
        api_key: 'LLM|minted-subscription-key-001',
        expires_in: 3600,
        tier: 'free',
      });
    };

    // Concurrent calls share a single in-flight mint
    const [r1, r2] = await Promise.all([
      resolveMuseCodeApiKey({ accountName: 'muse-1', store, fetchImpl: mockFetch }),
      resolveMuseCodeApiKey({ accountName: 'muse-1', store, fetchImpl: mockFetch }),
    ]);
    assert.equal(mintCalls, 1);
    assert.equal(r1.ok, true);
    assert.equal(r1.apiKey, 'LLM|minted-subscription-key-001');
    assert.equal(r2.apiKey, 'LLM|minted-subscription-key-001');

    // Subsequent call uses cached key without hitting /muse-code/key
    const r3 = await resolveMuseCodeApiKey({ accountName: 'muse-1', store, fetchImpl: mockFetch });
    assert.equal(mintCalls, 1);
    assert.equal(r3.minted, false);

    // Public view & viewer sanitizer NEVER leak accessToken or apiKey
    const pub = store.getPublic('muse-1');
    assert.equal(pub.hasMuseCodeAuth, true);
    assert.equal(pub.museCodeConnected, true);
    assert.equal(pub.museCodeTier, 'free');
    assert.equal(JSON.stringify(pub).includes('dca:durable-token-001'), false);
    assert.equal(JSON.stringify(pub).includes('LLM|minted-subscription-key-001'), false);

    const viewer = sanitizeMuseForViewer({ enabled: true, accounts: [pub], regions: {} });
    assert.equal(viewer.accounts[0].museCodeConnected, true);
    assert.equal(JSON.stringify(viewer).includes('LLM|'), false);
    assert.equal(JSON.stringify(viewer).includes('dca:'), false);

    // Encrypted disk file must not contain plaintext tokens
    const rawDisk = fs.readFileSync(storagePath, 'utf8');
    assert.equal(rawDisk.includes('dca:durable-token-001'), false);
    assert.equal(rawDisk.includes('LLM|minted-subscription-key-001'), false);

    // Reloading from disk preserves encrypted museCodeAuth
    const reloaded = new MuseAccountStore({ storagePath, encryptionKeyPath: keyPath, regions: ['direct'], defaultRegion: 'direct' });
    assert.equal(reloaded.getInternalAccount('muse-1').museCodeAuth.apiKey, 'LLM|minted-subscription-key-001');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Muse control API enforces admin/operator RBAC on /oauth/* and completes full device flow', async () => {
  const { dir, store } = createTempStore();
  try {
    await store.addAccount({ name: 'muse-8', vpnRegion: 'direct' });
    let pollCount = 0;
    const mockFetch = async (url) => {
      if (url.includes('/oidc/device/authorization/')) {
        return makeJsonResponse(200, {
          device_code: 'dev-secret-999',
          user_code: 'MUSE-2026',
          verification_uri: 'https://auth.meta.com/oauth/device/',
          verification_uri_complete: 'https://auth.meta.com/oauth/device/?code=MUSE-2026',
          expires_in: 600,
          interval: 2,
        });
      }
      if (url.includes('/oidc/device/token/')) {
        pollCount += 1;
        if (pollCount === 1) return makeJsonResponse(400, { error: 'authorization_pending' });
        return makeJsonResponse(200, { access_token: 'dca:meta-user-token-8', expires_in: 86400 });
      }
      if (url.includes('/muse-code/key')) {
        return makeJsonResponse(200, { api_key: 'LLM|sub-key-muse-8', expires_in: 3600, tier: 'standard' });
      }
      if (url.endsWith('/models')) {
        return makeJsonResponse(200, { data: [{ id: 'muse-spark-1.3' }, { id: 'muse-wonder-1.0' }] });
      }
      return makeJsonResponse(404, { error: 'not found' });
    };

    const handler = createMuseControlHandler({
      getMuseConfig: () => ({ enabled: true, defaultRegion: 'direct', regions: { direct: { mode: 'direct' } } }),
      getMuseStore: () => store,
      getMuseVpnGuard: () => ({ probeAllRegions: async () => ({ direct: { ok: true, mode: 'direct' } }) }),
      getMuseTransport: () => ({}),
      fetchImpl: mockFetch,
    });

    // Client key paths NEVER include /oauth/*
    assert.equal(isMuseAgentAllowedPath('POST', '/api/muse/accounts/muse-8/oauth/start'), false);
    assert.equal(isMuseAgentAllowedPath('POST', '/api/muse/accounts/muse-8/oauth/poll'), false);

    // Viewer gets 403
    {
      const { req, res } = makeMockReqRes({ method: 'POST', url: '/api/muse/accounts/muse-8/oauth/start', body: {} });
      await handler({ req, res, normApiPath: '/api/muse/accounts/muse-8/oauth/start', isAdmin: false, isOperator: false, isViewer: true, clientEntry: null });
      assert.equal(res.getStatus(), 403);
    }

    // Admin starts flow (device_code NEVER returned to client)
    let flowId;
    {
      const { req, res } = makeMockReqRes({ method: 'POST', url: '/api/muse/accounts/muse-8/oauth/start', body: {} });
      await handler({ req, res, normApiPath: '/api/muse/accounts/muse-8/oauth/start', isAdmin: true, isOperator: false, isViewer: false, clientEntry: null });
      assert.equal(res.getStatus(), 200);
      const j = res.getJson();
      assert.equal(j.ok, true);
      assert.equal(j.userCode, 'MUSE-2026');
      assert.equal(j.deviceCode, undefined);
      assert.equal(JSON.stringify(j).includes('dev-secret-999'), false);
      flowId = j.flowId;
    }

    // First poll -> pending
    {
      const { req, res } = makeMockReqRes({ method: 'POST', body: { flowId } });
      await handler({ req, res, normApiPath: '/api/muse/accounts/muse-8/oauth/poll', isAdmin: true, isOperator: false, isViewer: false, clientEntry: null });
      assert.equal(res.getStatus(), 200);
      assert.equal(res.getJson().status, 'pending');
    }

    // Second poll -> authorized, mints key, probes models, NEVER leaks secrets
    {
      const { req, res } = makeMockReqRes({ method: 'POST', body: { flowId } });
      await handler({ req, res, normApiPath: '/api/muse/accounts/muse-8/oauth/poll', isAdmin: true, isOperator: false, isViewer: false, clientEntry: null });
      assert.equal(res.getStatus(), 200);
      const j = res.getJson();
      assert.equal(j.ok, true);
      assert.equal(j.status, 'authorized');
      assert.equal(j.minted, true);
      assert.deepEqual(j.models, ['muse-spark-1.3', 'muse-wonder-1.0']);
      assert.equal(j.account.museCodeConnected, true);
      assert.equal(JSON.stringify(j).includes('LLM|sub-key-muse-8'), false);
      assert.equal(JSON.stringify(j).includes('dca:meta-user-token-8'), false);
    }

    // listAvailableMuseModels now exposes full native catalog + muse-spark
    const models = listAvailableMuseModels(store.listPublic());
    assert.ok(models.some((m) => m.id === 'muse-spark-1.3'));
    assert.ok(models.some((m) => m.id === 'muse-wonder-1.0'));
    assert.ok(models.some((m) => m.id === 'muse-spark'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('handleMuseOpenAiRequest uses native Muse Code OAuth fast-path with 401 auto-remint, 429 failover, SSE, and Anthropic translation', async () => {
  const { dir, store } = createTempStore();
  try {
    await store.addAccount({ name: 'muse-1', vpnRegion: 'direct' });
    await store.addAccount({ name: 'muse-2', vpnRegion: 'direct' });
    await store.saveMuseCodeAuth('muse-1', {
      accessToken: 'dca:tok-1',
      apiKey: 'LLM|stale-key-1',
      apiKeyExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    await store.saveMuseCodeAuth('muse-2', {
      accessToken: 'dca:tok-2',
      apiKey: 'LLM|fresh-key-2',
      apiKeyExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    // 1. 401 on stale cached key triggers single automatic re-mint & succeeds on muse-1
    let remintCount = 0;
    const fetchRemint = async (url, init) => {
      if (url.includes('/muse-code/key')) {
        remintCount += 1;
        return makeJsonResponse(200, { api_key: 'LLM|reminted-key-1', expires_in: 3600 });
      }
      if (init.headers.Authorization === 'Bearer LLM|stale-key-1') {
        return makeJsonResponse(401, { error: { message: 'token expired' } });
      }
      assert.equal(init.headers.Authorization, 'Bearer LLM|reminted-key-1');
      const reqBody = JSON.parse(init.body);
      assert.equal(reqBody.model, 'muse-spark-1.3'); // muse-spark alias mapped to muse-spark-1.3
      return makeJsonResponse(200, {
        id: 'chatcmpl-1',
        object: 'chat.completion',
        model: 'muse-spark-1.3',
        choices: [{ index: 0, message: { role: 'assistant', content: 'PONG-NATIVE' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      });
    };

    {
      const { req, res } = makeMockReqRes({ headers: { 'x-muse-account': 'muse-1' } });
      let completed = null;
      await handleMuseOpenAiRequest(req, res, {
        body: { model: 'muse-spark', messages: [{ role: 'user', content: 'ping' }] },
        model: 'muse-spark',
        pathname: '/v1/chat/completions',
        getMuseConfig: () => ({ enabled: true }),
        getMuseStore: () => store,
        getMuseVpnGuard: () => ({ probeAllRegions: async () => ({}) }),
        getMuseTransport: () => ({ sendMessage: async () => { throw new Error('browser-bridge must not be called'); } }),
        fetchImpl: fetchRemint,
        onComplete: (m) => { completed = m; },
      });
      assert.equal(remintCount, 1);
      assert.equal(res.getStatus(), 200);
      assert.equal(res.getHeaders()['X-Muse-Transport'], 'muse-code-oauth');
      assert.equal(res.getHeaders()['X-Muse-Account'], 'muse-1');
      assert.equal(res.getJson().choices[0].message.content, 'PONG-NATIVE');
      assert.equal(completed.inputTokens, 12);
      assert.equal(completed.outputTokens, 4);
    }

    // 2. 429 on first picked account marks token_limited and fails over to second account with Anthropic SSE translation!
    const fetchFailoverSse = async (url, init) => {
      if (init.headers.Authorization === 'Bearer LLM|fresh-key-2') {
        return makeJsonResponse(429, { error: { message: 'weekly quota reached' } }, { 'retry-after': '120' });
      }
      return makeSseResponse([
        'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Hel"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"index":0,"delta":{"content":"lo!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
        'data: [DONE]\n\n',
      ]);
    };

    {
      const { req, res } = makeMockReqRes();
      await handleMuseOpenAiRequest(req, res, {
        body: {
          model: 'muse-wonder-1.0',
          stream: true,
          system: 'Be concise',
          messages: [{ role: 'user', content: 'Say hi' }],
        },
        model: 'muse-wonder-1.0',
        pathname: '/v1/messages',
        getMuseConfig: () => ({ enabled: true }),
        getMuseStore: () => store,
        getMuseVpnGuard: () => ({ probeAllRegions: async () => ({}) }),
        getMuseTransport: () => ({ sendMessage: async () => { throw new Error('browser-bridge must not be called'); } }),
        fetchImpl: fetchFailoverSse,
      });
      assert.equal(res.getStatus(), 200);
      assert.equal(res.getHeaders()['X-Muse-Transport'], 'muse-code-oauth');
      assert.equal(res.getHeaders()['X-Muse-Account'], 'muse-1');
      const sseText = res.getText();
      assert.ok(sseText.includes('event: message_start'));
      assert.ok(sseText.includes('"text":"Hel"'));
      assert.ok(sseText.includes('"text":"lo!"'));
      assert.ok(sseText.includes('event: message_stop'));
      // muse-2 should now be marked token_limited
      assert.equal(store.getPublic('muse-2').state, 'token_limited');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('helpers: normalizeMuseCodeAuthImport, model alias, Anthropic translation, and Retry-After', async () => {
  const imported = normalizeMuseCodeAuthImport({
    providers: {
      meta: {
        mechanism: 'oauth',
        access_token: 'dca:from-cli-auth-json',
        expires_at: 1800000000,
      },
    },
  });
  assert.equal(imported.accessToken, 'dca:from-cli-auth-json');
  assert.equal(imported.tokenExpiresAt, new Date(1800000000 * 1000).toISOString());

  assert.equal(resolveMuseCodeUpstreamModel('muse-spark'), 'muse-spark-1.3');
  assert.equal(resolveMuseCodeUpstreamModel('muse-wonder-1.0'), 'muse-wonder-1.0');

  const oa = translateAnthropicToOpenAiChat({
    system: 'Sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Check weather' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'weather', input: { city: 'Warsaw' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '20C' }] },
    ],
    tools: [{ name: 'weather', description: 'Get weather', input_schema: { type: 'object' } }],
  }, 'muse-spark-1.3');
  assert.equal(oa.messages[0].role, 'system');
  assert.equal(oa.messages[2].tool_calls[0].function.name, 'weather');
  assert.equal(oa.messages[3].role, 'tool');
  assert.equal(oa.tools[0].function.name, 'weather');

  const anth = translateOpenAiChatToAnthropic({
    choices: [{
      message: {
        content: 'Calling tool',
        tool_calls: [{ id: 'c1', function: { name: 'weather', arguments: '{"city":"Warsaw"}' } }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 50, completion_tokens: 15 },
  }, 'muse-spark-1.3');
  assert.equal(anth.stop_reason, 'tool_use');
  assert.equal(anth.content[1].type, 'tool_use');
  assert.deepEqual(anth.content[1].input, { city: 'Warsaw' });

  const iso = parseRetryAfterToIso('60', 1_700_000_000_000);
  assert.equal(iso, new Date(1_700_000_060_000).toISOString());

  // Direct mintMuseCodeApiKey checks: 401 authExpired + 3xx fail-closed
  const rejected = await mintMuseCodeApiKey({
    accessToken: 'dca:revoked',
    fetchImpl: async () => makeJsonResponse(401, { detail: 'revoked' }),
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.authExpired, true);

  const redirected = await mintMuseCodeApiKey({
    accessToken: 'dca:ok',
    fetchImpl: async () => new Response('', { status: 302 }),
  });
  assert.equal(redirected.ok, false);
  assert.equal(redirected.error, 'muse_code_key_redirected');

  // Operator RBAC alignment for Muse Code OAuth
  assert.equal(isOperatorAllowedPath('POST', '/api/muse/accounts/muse-8/oauth/start'), true);
  assert.equal(isOperatorAllowedPath('POST', '/api/muse/accounts/muse-8/oauth/poll'), true);
  assert.equal(isOperatorAllowedPath('POST', '/api/muse/accounts/muse-8/oauth/refresh'), true);
  assert.equal(isOperatorAllowedPath('DELETE', '/api/muse/accounts/muse-8/oauth'), false);

  // Malformed X-Muse-Account header returns 400 cleanly instead of throwing
  const { dir, store } = createTempStore();
  try {
    const { req, res } = makeMockReqRes({ headers: { 'x-muse-account': '../bad name!' } });
    await handleMuseOpenAiRequest(req, res, {
      body: { model: 'muse-spark-1.3', messages: [{ role: 'user', content: 'hi' }] },
      model: 'muse-spark-1.3',
      pathname: '/v1/chat/completions',
      getMuseConfig: () => ({ enabled: true }),
      getMuseStore: () => store,
      getMuseVpnGuard: () => ({ probeAllRegions: async () => ({}) }),
      getMuseTransport: () => ({}),
    });
    assert.equal(res.getStatus(), 400);
    assert.equal(res.getJson().error.type, 'invalid_request_error');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
