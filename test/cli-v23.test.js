import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { generateCertChainAsync } from '../src/x509.js';
import {
  CliClientError,
  MAX_RESPONSE_BYTES,
  normalizeRemoteUrl,
  assertNoArgvSecret,
  resolveRemoteAuth,
  redactSecret,
  writeJson,
  writeDiag,
  parseFlagValue,
  RemoteCliClient,
  createRemoteClient,
} from '../src/cli/remote-client.js';
import { runDoctor, formatDoctorReport, doctorCommand } from '../src/cli/doctor.js';
import { parseLogsArgs, formatLogEvent, runLogs, logsCommand } from '../src/cli/logs.js';
import {
  generateBashCompletion,
  generateZshCompletion,
  completionsCommand,
} from '../src/cli/completions.js';
import {
  runRouteRemote,
  runKeysCommand,
  runAgyCommand,
  runDrainCommand,
  runAccountsBulkCommand,
  runWorkstationCommand,
} from '../src/cli/remote-control.js';

function makeIo() {
  let out = '';
  let err = '';
  return {
    io: {
      stdout: { write(chunk) { out += String(chunk); } },
      stderr: { write(chunk) { err += String(chunk); } },
    },
    get stdout() { return out; },
    get stderr() { return err; },
  };
}

function makeStreamResponse(chunks, { status = 200, headers = {} } = {}) {
  const hdrs = new Headers(headers);
  let idx = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: hdrs,
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { done: true, value: undefined };
            const item = chunks[idx++];
            if (item instanceof Error) throw item;
            const value = item instanceof Uint8Array ? item : new TextEncoder().encode(String(item));
            return { done: false, value };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
      async cancel() {},
    },
    async text() {
      return chunks.map((c) => (typeof c === 'string' ? c : Buffer.from(c).toString('utf8'))).join('');
    },
  };
}

function makeJsonResponse(payload, { status = 200, headers = {} } = {}) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return makeStreamResponse([raw], {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

// ── 1. src/cli/remote-client.js ──────────────────────────────────────────────

describe('cli/remote-client', () => {
  it('normalizeRemoteUrl enforces HTTPS for non-loopback and allows loopback HTTP', () => {
    assert.equal(normalizeRemoteUrl('https://lb.example.com/'), 'https://lb.example.com');
    assert.equal(normalizeRemoteUrl('https://lb.example.com:8443/prefix///'), 'https://lb.example.com:8443/prefix');
    assert.equal(normalizeRemoteUrl('http://127.0.0.1:3456'), 'http://127.0.0.1:3456');
    assert.equal(normalizeRemoteUrl('http://localhost:3456/'), 'http://localhost:3456');
    assert.equal(normalizeRemoteUrl('http://[::1]:3456'), 'http://[::1]:3456');

    assert.throws(() => normalizeRemoteUrl(''), { code: 'INVALID_URL' });
    assert.throws(() => normalizeRemoteUrl('not a url'), { code: 'INVALID_URL' });
    assert.throws(() => normalizeRemoteUrl('ftp://lb.example.com'), { code: 'INVALID_URL_SCHEME' });
    assert.throws(() => normalizeRemoteUrl('http://example.com:3456'), { code: 'HTTPS_REQUIRED' });
    assert.throws(() => normalizeRemoteUrl('http://10.0.0.5:3456'), { code: 'HTTPS_REQUIRED' });
    assert.throws(() => normalizeRemoteUrl('https://user:pass@lb.example.com'), { code: 'URL_USERINFO_FORBIDDEN' });
    assert.throws(() => normalizeRemoteUrl('https://lb.example.com?foo=bar'), { code: 'INVALID_URL' });
    assert.throws(() => normalizeRemoteUrl('https://lb.example.com#frag'), { code: 'INVALID_URL' });
  });

  it('assertNoArgvSecret rejects secret flags without leaking values', () => {
    assert.doesNotThrow(() => assertNoArgvSecret(['status', '--url', 'https://lb.example.com', '--json']));
    assert.doesNotThrow(() => assertNoArgvSecret(null));

    const secret = 'tc-super-secret-value-999';
    for (const bad of [
      ['--api-key', secret],
      [`--api-key=${secret}`],
      ['--key', secret],
      [`--key=${secret}`],
      ['--token', secret],
      [`--token=${secret}`],
    ]) {
      assert.throws(
        () => assertNoArgvSecret(bad),
        (err) => {
          assert.equal(err.code, 'ARGV_SECRET_FORBIDDEN');
          assert.ok(!err.message.includes(secret), 'secret must never be echoed');
          assert.match(err.message, /AGENT_LB_API_KEY/);
          return true;
        },
      );
    }
  });

  it('redactSecret strips plain and URL-encoded secrets', () => {
    assert.equal(redactSecret('failed with tc-a/b+c', 'tc-a/b+c'), 'failed with [REDACTED]');
    assert.equal(redactSecret(`err ${encodeURIComponent('tc-a/b+c')}`, 'tc-a/b+c'), 'err [REDACTED]');
    assert.equal(redactSecret('no secret', ''), 'no secret');
    assert.equal(redactSecret(null, 'abc'), '');
  });

  it('parseFlagValue parses both forms and rejects missing values', () => {
    assert.equal(parseFlagValue(['--url', 'https://a.test'], '--url'), 'https://a.test');
    assert.equal(parseFlagValue(['--url=https://b.test'], '--url'), 'https://b.test');
    assert.equal(parseFlagValue(['status'], '--url'), null);
    assert.equal(parseFlagValue(null, '--url'), null);
    assert.throws(() => parseFlagValue(['--url'], '--url'), { code: 'MISSING_FLAG_VALUE' });
    assert.throws(() => parseFlagValue(['--url', '--json'], '--url'), { code: 'MISSING_FLAG_VALUE' });
    assert.throws(() => parseFlagValue(['--url='], '--url'), { code: 'MISSING_FLAG_VALUE' });
  });

  it('resolveRemoteAuth respects precedence, rejects CR/LF, warns on loose config mode, and supports TTY prompt', async () => {
    const buf1 = makeIo();
    const fromEnv = await resolveRemoteAuth({
      env: { AGENT_LB_API_KEY: 'tc-env-key' },
      config: { proxy: { apiKey: 'tc-cfg-key', port: 3456 } },
      io: buf1.io,
    });
    assert.deepEqual(fromEnv, { apiKey: 'tc-env-key', source: 'env' });

    await assert.rejects(
      () => resolveRemoteAuth({ env: { AGENT_LB_API_KEY: 'bad\r\nkey' } }),
      { code: 'INVALID_API_KEY' },
    );

    const buf2 = makeIo();
    const fromCfg = await resolveRemoteAuth({
      url: 'http://localhost:3456',
      config: { proxy: { apiKey: 'tc-cfg-key', port: 3456, host: '127.0.0.1' } },
      configPath: '/tmp/agent-lb.json',
      env: {},
      io: buf2.io,
      statFn: async () => ({ mode: 0o100644 }),
      platform: 'linux',
    });
    assert.deepEqual(fromCfg, { apiKey: 'tc-cfg-key', source: 'config' });
    assert.match(buf2.stderr, /expected 0600/);
    assert.equal(buf2.stdout, '');

    // Tight 0600 mode produces no stderr warning
    const buf3 = makeIo();
    const fromCfgTight = await resolveRemoteAuth({
      url: null,
      config: { proxy: { apiKey: 'tc-cfg-key', port: 3456 } },
      configPath: '/tmp/agent-lb.json',
      env: {},
      io: buf3.io,
      statFn: async () => ({ mode: 0o100600 }),
      platform: 'linux',
    });
    assert.equal(fromCfgTight.source, 'config');
    assert.equal(buf3.stderr, '');

    // Remote URL ignores local config key and prompts on TTY when not --json
    const fromPrompt = await resolveRemoteAuth({
      url: 'https://remote.example.com',
      config: { proxy: { apiKey: 'tc-cfg-key', port: 3456 } },
      env: {},
      isTTY: true,
      json: false,
      promptFn: async () => 'tc-prompt-key',
    });
    assert.deepEqual(fromPrompt, { apiKey: 'tc-prompt-key', source: 'prompt' });

    // Non-TTY or --json skips prompt and returns none
    const fallback = await resolveRemoteAuth({
      url: 'https://remote.example.com',
      config: { proxy: { apiKey: 'tc-cfg-key', port: 3456 } },
      env: {},
      isTTY: true,
      json: true,
      promptFn: async () => 'should-not-be-called',
    });
    assert.deepEqual(fallback, { apiKey: null, source: 'none' });

    // stat error does not fail local config resolution
    const cfgStatErr = await resolveRemoteAuth({
      url: 'http://127.0.0.1:3456',
      config: { proxy: { apiKey: 'tc-local', port: 3456, host: '0.0.0.0' } },
      configPath: '/nonexistent',
      env: {},
      statFn: async () => { throw new Error('ENOENT'); },
      platform: 'linux',
    });
    assert.equal(cfgStatErr.apiKey, 'tc-local');

    // Port mismatch, invalid URL, win32 skip, matching non-loopback host, and blank prompt
    const portMismatch = await resolveRemoteAuth({
      url: 'http://127.0.0.1:9999',
      config: { proxy: { apiKey: 'tc-local', port: 3456 } },
      env: {},
      isTTY: true,
      json: false,
      promptFn: async () => '   ',
    });
    assert.deepEqual(portMismatch, { apiKey: null, source: 'none' });

    const invalidUrlAuth = await resolveRemoteAuth({
      url: 'not-a-valid-url',
      config: { proxy: { apiKey: 'tc-local', port: 3456 } },
      env: {},
      isTTY: false,
    });
    assert.equal(invalidUrlAuth.apiKey, null);

    const exactHost = await resolveRemoteAuth({
      url: 'https://lb.internal:3456',
      config: { proxy: { apiKey: 'tc-local', port: 3456, host: 'lb.internal' } },
      configPath: '/tmp/cfg.json',
      env: {},
      platform: 'win32',
    });
    assert.equal(exactHost.source, 'config');
  });

  it('RemoteCliClient enforces redirect:manual, caps 4 MiB responses, redacts secrets, and handles errors', async () => {
    const calls = [];
    const secret = 'tc-my-secret-token';
    const client = new RemoteCliClient({
      baseUrl: 'https://lb.example.com',
      apiKey: secret,
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        if (url.includes('/redirect')) return makeJsonResponse({}, { status: 302 });
        if (url.includes('/too-big-header')) {
          return makeStreamResponse(['x'], {
            status: 200,
            headers: { 'content-length': String(MAX_RESPONSE_BYTES + 10) },
          });
        }
        if (url.includes('/too-big-stream')) {
          return makeStreamResponse([new Uint8Array(256), new Uint8Array(256)], { status: 200 });
        }
        if (url.includes('/too-big-text')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: null,
            async text() { return 'a'.repeat(500); },
          };
        }
        if (url.includes('/auth-err')) {
          return makeJsonResponse({ ok: false, error: `denied for ${secret}` }, { status: 403 });
        }
        if (url.includes('/api-fail')) {
          return makeJsonResponse({ ok: false, error: 'bad policy' }, { status: 200 });
        }
        if (url.includes('/net-err')) {
          throw new Error(`ECONNREFUSED ${secret}`);
        }
        if (url.includes('/timeout')) {
          const err = new Error('timed out');
          err.name = 'TimeoutError';
          throw err;
        }
        if (url.includes('/text-500')) {
          return makeStreamResponse(['Internal Server Error'], { status: 500 });
        }
        return makeJsonResponse({ ok: true, value: 42 });
      },
      timeoutMs: 2000,
      maxBytes: 300,
    });

    const ok = await client.request('POST', 'api/test', {
      body: { hello: 'world' },
      query: { a: '1', b: null, c: '' },
    });
    assert.deepEqual(ok, { ok: true, value: 42 });
    assert.equal(calls[0].url, 'https://lb.example.com/api/test?a=1');
    assert.equal(calls[0].init.redirect, 'manual');
    assert.equal(calls[0].init.headers['x-api-key'], secret);
    assert.equal(calls[0].init.headers['X-Requested-With'], 'agent-lb-cli');

    await assert.rejects(() => client.request('GET', '/redirect'), { code: 'REDIRECT_REFUSED', status: 302 });
    await assert.rejects(() => client.request('GET', '/too-big-header'), { code: 'RESPONSE_TOO_LARGE' });
    await assert.rejects(() => client.request('GET', '/too-big-stream'), { code: 'RESPONSE_TOO_LARGE' });
    await assert.rejects(() => client.request('GET', '/too-big-text'), { code: 'RESPONSE_TOO_LARGE' });
    await assert.rejects(
      () => client.request('GET', '/auth-err'),
      (err) => err.code === 'AUTH_FAILED' && !err.message.includes(secret) && err.message.includes('[REDACTED]'),
    );
    await assert.rejects(() => client.request('GET', '/api-fail'), { code: 'API_ERROR' });
    await assert.rejects(
      () => client.request('GET', '/net-err'),
      (err) => err.code === 'NETWORK_ERROR' && !err.message.includes(secret),
    );
    await assert.rejects(() => client.request('GET', '/timeout'), { code: 'TIMEOUT' });
    await assert.rejects(() => client.request('GET', '/text-500'), { code: 'HTTP_ERROR', status: 500 });

    // External signal combination (Node >= 20.0 manual abort relay, zero AbortSignal.any)
    const ac = new AbortController();
    const withSig = await client.request('GET', '/ok', { signal: ac.signal });
    assert.equal(withSig.ok, true);

    const preAborted = new AbortController();
    preAborted.abort(new DOMException('pre-aborted', 'AbortError'));
    const abortAwareClient = new RemoteCliClient({
      baseUrl: 'https://lb.example.com',
      timeoutMs: 2000,
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        if (init.signal?.aborted) {
          reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
          return;
        }
        init.signal?.addEventListener('abort', () => {
          reject(init.signal.reason || new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      }),
    });
    await assert.rejects(() => abortAwareClient.request('GET', '/slow', { signal: preAborted.signal }), { code: 'TIMEOUT' });
    const liveAc = new AbortController();
    const liveReq = abortAwareClient.request('GET', '/slow', { signal: liveAc.signal });
    setTimeout(() => liveAc.abort(), 10);
    await assert.rejects(() => liveReq, { code: 'TIMEOUT' });
    await assert.rejects(() => abortAwareClient.request('GET', '/slow', { signal: new AbortController().signal, timeoutMs: 25 }), { code: 'TIMEOUT' });

    const noTimeoutClient = new RemoteCliClient({
      baseUrl: 'https://lb.example.com',
      timeoutMs: 0,
      fetchImpl: async () => ({
        ok: true,
        status: 204,
        headers: new Headers(),
        body: null,
        async text() { return ''; },
      }),
    });
    assert.equal(await noTimeoutClient.request('GET', '/empty'), null);
  });

  it('RemoteCliClient.openSse decodes split multi-byte UTF-8 SSE frames and rejects redirects/non-SSE', async () => {
    // Split a 3-byte Polish character ('ł' = 0xC5 0x82) across two chunks
    const frameBytes = Buffer.from(':comment\nid: 7\nevent: request\ndata: {"msg":"dzia\u0142a"}\n\nevent:\nignored-no-colon\ndata: line1\ndata: line2\n\ndata: trailing', 'utf8');
    const splitIdx = frameBytes.indexOf(0xc5) + 1;
    const chunk1 = frameBytes.subarray(0, splitIdx);
    const chunk2 = frameBytes.subarray(splitIdx);

    let capturedHeaders = null;
    const client = new RemoteCliClient({
      baseUrl: 'https://lb.example.com',
      apiKey: 'tc-sse-key',
      fetchImpl: async (url, init) => {
        capturedHeaders = init.headers;
        assert.equal(init.redirect, 'manual');
        if (url.includes('/redir')) return makeStreamResponse([], { status: 307 });
        if (url.includes('/unauth')) return makeJsonResponse({ error: 'forbidden' }, { status: 401 });
        if (url.includes('/err500')) return makeStreamResponse(['plain fail'], { status: 500 });
        if (url.includes('/neterr')) throw new Error('socket closed');
        if (url.includes('/wrong-ct')) return makeJsonResponse({ ok: true }, { status: 200 });
        if (url.includes('/no-stream')) {
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/event-stream' }), body: null };
        }
        if (url.includes('/abort')) {
          const e = new Error('aborted');
          e.name = 'AbortError';
          throw e;
        }
        return makeStreamResponse([chunk1, chunk2], {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
    });

    const frames = [];
    for await (const f of client.openSse('/api/inspector/stream', { lastEventId: 6 })) {
      frames.push(f);
    }
    assert.equal(capturedHeaders['Last-Event-ID'], '6');
    assert.equal(frames.length, 3);
    assert.equal(frames[0].id, '7');
    assert.equal(frames[0].event, 'request');
    assert.equal(JSON.parse(frames[0].data).msg, 'działa');
    assert.equal(frames[1].event, 'message');
    assert.equal(frames[1].data, 'line1\nline2');
    assert.equal(frames[2].data, 'trailing');

    const consume = async (p) => {
      for await (const _ of client.openSse(p)) { /* drain */ }
    };
    await assert.rejects(() => consume('/redir'), { code: 'REDIRECT_REFUSED' });
    await assert.rejects(() => consume('/unauth'), { code: 'AUTH_FAILED' });
    await assert.rejects(() => consume('/err500'), { code: 'HTTP_ERROR', status: 500 });
    await assert.rejects(() => consume('/neterr'), { code: 'NETWORK_ERROR' });
    await assert.rejects(() => consume('/wrong-ct'), { code: 'INVALID_CONTENT_TYPE' });
    await assert.rejects(() => consume('/no-stream'), { code: 'STREAM_UNSUPPORTED' });
    await assert.rejects(() => consume('/abort'), { code: 'ABORTED' });
  });

  it('createRemoteClient + writeJson + writeDiag work cleanly', async () => {
    const buf = makeIo();
    writeJson({ a: 1 }, buf.io, { compact: true });
    writeDiag('hello diag', buf.io);
    assert.equal(buf.stdout, '{"a":1}\n');
    assert.equal(buf.stderr, 'hello diag\n');

    const client = await createRemoteClient({
      config: { proxy: { port: 4567, apiKey: 'tc-key' } },
      env: {},
      io: buf.io,
      statFn: async () => ({ mode: 0o100600 }),
    });
    assert.equal(client.baseUrl, 'http://127.0.0.1:4567');
    assert.equal(client.authSource, 'config');
    assert.ok(new CliClientError('boom') instanceof Error);
  });
});

// ── 2. src/cli/doctor.js ─────────────────────────────────────────────────────

describe('cli/doctor', () => {
  it('runDoctor returns pass across all 7 checks in a healthy local environment', async () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const chain = await generateCertChainAsync(['api.anthropic.com'], {
      caDays: 365,
      leafDays: 180,
      now: new Date(nowMs - 86_400_000),
    });

    const cfg = {
      proxy: { port: 3456, host: '127.0.0.1', apiKey: 'tc-doctor-key', clientKeys: [] },
      upstream: 'https://api.anthropic.com',
      adaptiveDistribution: { burnAlpha: 0.3 },
      accounts: [{ id: 'a1', name: 'acct-1', expiresAt: nowMs + 3600_000 }],
    };

    const report = await runDoctor({
      now: () => nowMs,
      nodeVersion: '22.10.0',
      configLoader: async () => cfg,
      configPath: '/tmp/agent-lb.json',
      caPath: '/tmp/agentlb-ca.pem',
      agyPath: '/tmp/agent-lb.agy-accounts.json',
      serviceProbe: async () => ({ installed: true, running: true }),
      commandExists: () => true,
      statImpl: async () => ({ mode: 0o100600 }),
      fsImpl: {
        async readFile(p) {
          if (p.endsWith('agentlb-ca.pem')) return chain.caCertPem;
          if (p.endsWith('agentlb-leaf.pem')) return chain.leafCertPem;
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      },
      fetchImpl: async (url, init) => {
        if (init.method === 'HEAD') return makeStreamResponse([], { status: 404 });
        if (url.includes('/agent-lb/status')) return makeJsonResponse({ ok: true, accounts: [{ name: 'acct-1' }] });
        if (url.includes('/api/alerts')) return makeJsonResponse({ ok: true, active: [] });
        if (url.includes('/agy/quota-status')) return makeJsonResponse({ ok: true, accounts: [{ id: 'agy-1' }], summary: { total: 1, available: 1 } });
        return makeJsonResponse({ ok: true });
      },
      env: {},
    });

    assert.equal(report.ok, true);
    assert.equal(report.status, 'pass');
    assert.equal(report.mode, 'local');
    assert.equal(report.checks.length, 7);
    for (const c of report.checks) {
      assert.equal(c.status, 'pass', `${c.id} expected pass, got ${c.status}: ${c.summary}`);
    }

    const plain = formatDoctorReport(report, { color: false });
    assert.match(plain, /\[PASS\]/);
    const colored = formatDoctorReport({
      mode: 'local',
      status: 'fail',
      checks: [
        { id: 'c1', status: 'pass', summary: 'ok' },
        { id: 'c2', status: 'warn', summary: 'heads up' },
        { id: 'c3', status: 'fail', summary: 'broken' },
      ],
    }, { color: true });
    assert.match(colored, /\x1b\[32m/);
    assert.match(colored, /\x1b\[33m/);
    assert.match(colored, /\x1b\[31m/);

    // Exercise defaultCommandExists with real PATH + absolute binary + nonexistent binary
    const rDefaultCmd = await runDoctor({
      skipUpstream: true,
      configLoader: async () => ({
        proxy: { port: 3456, apiKey: 'tc-key' },
        agy: { command: process.execPath },
        accounts: [],
      }),
      fsImpl: { async readFile() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
      statImpl: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      serviceProbe: async () => ({ installed: false, running: false }),
      fetchImpl: async () => makeJsonResponse({ ok: true, accounts: [] }),
      platform: 'win32',
    });
    assert.equal(rDefaultCmd.checks.find((c) => c.id === 'agy.readiness').details.binaryFound, true);

    const rPathCmd = await runDoctor({
      skipUpstream: true,
      configLoader: async () => ({
        proxy: { port: 3456, apiKey: 'tc-key' },
        agy: { command: 'definitely-not-a-real-binary-xyz-999' },
        accounts: [],
      }),
      fsImpl: { async readFile() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
      statImpl: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      serviceProbe: async () => ({ installed: false, running: false }),
      fetchImpl: async () => makeJsonResponse({ ok: true, accounts: [] }),
      env: { PATH: '/nonexistent-dir-1:/nonexistent-dir-2' },
    });
    assert.equal(rPathCmd.checks.find((c) => c.id === 'agy.readiness').details.binaryFound, false);
  });

  it('runDoctor reports warn and fail states accurately and never probes googleapis.com', async () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const expiredChain = await generateCertChainAsync(['api.anthropic.com'], {
      caDays: 10,
      leafDays: 5,
      now: new Date(nowMs - 20 * 86_400_000),
    });

    let googleProbed = false;
    const cfg = {
      proxy: {
        port: 3456,
        host: '0.0.0.0',
        apiKey: '',
        clientKeys: [
          { name: 'old-key', key: 'tc-secret-raw-1', expiresAt: new Date(nowMs - 1000).toISOString() },
          { name: 'soon-key', key: 'tc-secret-raw-2', expiresAt: new Date(nowMs + 2 * 86_400_000).toISOString() },
        ],
      },
      upstream: 'https://cloudcode-pa.googleapis.com',
      accounts: [{ id: 'a1', name: 'acct-1', expiresAt: nowMs - 1000 }],
    };

    const report = await runDoctor({
      url: 'https://remote.example.com',
      now: () => nowMs,
      nodeVersion: '18.19.0',
      configLoader: async () => cfg,
      configPath: '/tmp/agent-lb.json',
      caPath: '/tmp/agentlb-ca.pem',
      agyPath: '/tmp/agent-lb.agy-accounts.json',
      commandExists: () => false,
      statImpl: async () => ({ mode: 0o100644 }),
      fsImpl: {
        async readFile(p) {
          if (p.endsWith('agentlb-ca.pem')) return expiredChain.caCertPem;
          return expiredChain.leafCertPem;
        },
      },
      fetchImpl: async (url) => {
        if (url.includes('googleapis.com')) googleProbed = true;
        throw new Error('ECONNREFUSED');
      },
      env: {},
    });

    assert.equal(googleProbed, false, 'doctor must NEVER call *.googleapis.com');
    assert.equal(report.ok, false);
    assert.equal(report.status, 'fail');
    assert.equal(report.mode, 'remote');
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId['runtime.node'].status, 'fail');
    assert.equal(byId['config.validity'].status, 'warn');
    assert.equal(byId['auth.health'].status, 'warn');
    assert.equal(byId['tls.mitm'].status, 'fail');
    assert.equal(byId['service.port'].status, 'fail');
    assert.equal(byId['upstream.reachability'].status, 'warn');
    assert.equal(byId['agy.readiness'].status, 'warn');
    // Raw client keys must never appear in doctor report JSON
    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes('tc-secret-raw-1'));
    assert.ok(!serialized.includes('tc-secret-raw-2'));
  });

  it('runDoctor handles config failures, TLS edge states, open breakers, firing alerts, and --skip-upstream', async () => {
    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const shortChain = await generateCertChainAsync(['other.example.com'], {
      caDays: 365,
      leafDays: 10,
      now: new Date(nowMs - 86_400_000),
    });

    // 1. Config load failure + missing MITM certs + skipUpstream
    const r1 = await runDoctor({
      now: () => nowMs,
      skipUpstream: true,
      configLoader: async () => { throw new Error('syntax error'); },
      fsImpl: { async readFile() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
      statImpl: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      serviceProbe: async () => { throw new Error('no systemd'); },
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      commandExists: () => false,
      env: {},
    });
    const m1 = Object.fromEntries(r1.checks.map((c) => [c.id, c]));
    assert.equal(m1['config.validity'].status, 'fail');
    assert.equal(m1['auth.health'].status, 'warn');
    assert.equal(m1['tls.mitm'].status, 'warn');
    assert.equal(m1['service.port'].status, 'warn');
    assert.equal(m1['upstream.reachability'].status, 'pass');
    assert.match(m1['upstream.reachability'].summary, /--skip-upstream/);

    // 2. Expiring cert + open breaker + firing alert + invalid upstream
    const r2 = await runDoctor({
      now: () => nowMs,
      configLoader: async () => ({
        proxy: { port: 3456, apiKey: 'tc-key' },
        upstream: 'not-a-url',
        accounts: [],
      }),
      fsImpl: {
        async readFile(p) {
          if (p.endsWith('agentlb-ca.pem')) return shortChain.caCertPem;
          return shortChain.leafCertPem;
        },
      },
      statImpl: async () => ({ mode: 0o100600 }),
      serviceProbe: async () => ({ installed: false, running: false }),
      commandExists: () => true,
      fetchImpl: async (url) => {
        if (url.includes('/agent-lb/status')) {
          return makeJsonResponse({ ok: true, accounts: [{ circuitBreaker: { state: 'open' } }] });
        }
        if (url.includes('/api/alerts')) {
          return makeJsonResponse({ ok: true, alerts: [{ state: 'firing' }] });
        }
        if (url.includes('/agy/quota-status')) {
          return makeJsonResponse({ ok: false, error: 'forbidden' }, { status: 403 });
        }
        return makeJsonResponse({ ok: true });
      },
      env: {},
    });
    const m2 = Object.fromEntries(r2.checks.map((c) => [c.id, c]));
    assert.equal(m2['tls.mitm'].status, 'warn');
    assert.equal(m2['service.port'].status, 'warn');
    assert.equal(m2['upstream.reachability'].status, 'fail');

    // 3. Corrupt PEM + invalid config schema + uncovered SAN + partial cert + read error
    const r3 = await runDoctor({
      now: () => nowMs,
      configLoader: async () => ({ proxy: 'not-an-object' }),
      fsImpl: { async readFile() { return 'not-a-valid-pem'; } },
      statImpl: async () => ({ mode: 0o100600 }),
      serviceProbe: async () => ({ installed: false, running: false }),
      commandExists: () => true,
      fetchImpl: async () => { throw new Error('network down'); },
      env: {},
    });
    const m3 = Object.fromEntries(r3.checks.map((c) => [c.id, c]));
    assert.equal(m3['config.validity'].status, 'fail');
    assert.equal(m3['tls.mitm'].status, 'fail');
    assert.equal(m3['upstream.reachability'].status, 'warn');

    const longWrongSan = await generateCertChainAsync(['wrong.example.com'], {
      caDays: 365,
      leafDays: 180,
      now: new Date(nowMs - 86_400_000),
    });
    const r4 = await runDoctor({
      now: () => nowMs,
      skipUpstream: true,
      configLoader: async () => ({ proxy: { port: 3456, apiKey: 'tc-key' }, upstream: 'https://api.anthropic.com', accounts: [] }),
      fsImpl: {
        async readFile(p) {
          if (p.endsWith('agentlb-ca.pem')) return longWrongSan.caCertPem;
          return longWrongSan.leafCertPem;
        },
      },
      statImpl: async () => ({ mode: 0o100600 }),
      fetchImpl: async () => makeJsonResponse({ ok: true, accounts: [] }),
      commandExists: () => true,
      env: {},
    });
    assert.equal(r4.checks.find((c) => c.id === 'tls.mitm').status, 'warn');

    const r5 = await runDoctor({
      now: () => nowMs,
      skipUpstream: true,
      configLoader: async () => ({ proxy: { port: 3456, apiKey: 'tc-key' }, accounts: [] }),
      fsImpl: {
        async readFile(p) {
          if (p.endsWith('agentlb-ca.pem')) return longWrongSan.caCertPem;
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      },
      statImpl: async () => ({ mode: 0o100600 }),
      fetchImpl: async () => makeJsonResponse({ ok: true, accounts: [] }),
      commandExists: () => true,
      env: {},
    });
    assert.match(r5.checks.find((c) => c.id === 'tls.mitm').summary, /Incomplete MITM/);

    const r6 = await runDoctor({
      now: () => nowMs,
      skipUpstream: true,
      configLoader: async () => ({ proxy: { port: 3456, apiKey: 'tc-key' }, accounts: [] }),
      fsImpl: { async readFile() { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } },
      statImpl: async () => ({ mode: 0o100600 }),
      fetchImpl: async () => makeJsonResponse({ ok: true, accounts: [] }),
      commandExists: () => true,
      env: {},
    });
    assert.equal(r6.checks.find((c) => c.id === 'tls.mitm').status, 'fail');
  });

  it('doctorCommand outputs pure JSON on stdout and enforces zero-argv-secret', async () => {
    const bufOk = makeIo();
    const codeOk = await doctorCommand(['--json', '--skip-upstream'], {
      io: bufOk.io,
      configLoader: async () => ({ proxy: { port: 3456, apiKey: 'tc-key' }, accounts: [] }),
      fsImpl: { async readFile() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
      statImpl: async () => ({ mode: 0o100600 }),
      serviceProbe: async () => ({ installed: false, running: false }),
      fetchImpl: async () => makeJsonResponse({ ok: true, accounts: [] }),
      commandExists: () => true,
      env: {},
    });
    assert.equal(codeOk, 0);
    const parsed = JSON.parse(bufOk.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(bufOk.stderr, '');

    const bufHuman = makeIo();
    const codeHuman = await doctorCommand(['--skip-upstream', '--color'], {
      io: bufHuman.io,
      configLoader: async () => ({ proxy: { port: 3456, apiKey: 'tc-key' }, accounts: [] }),
      fsImpl: { async readFile() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
      statImpl: async () => ({ mode: 0o100600 }),
      serviceProbe: async () => ({ installed: false, running: false }),
      fetchImpl: async () => makeJsonResponse({ ok: true, accounts: [] }),
      commandExists: () => true,
      env: {},
    });
    assert.equal(codeHuman, 0);
    assert.match(bufHuman.stdout, /AgentLB Doctor/);

    const bufErr = makeIo();
    const codeErr = await doctorCommand(['--api-key', 'tc-secret', '--json'], { io: bufErr.io });
    assert.equal(codeErr, 1);
    const errPayload = JSON.parse(bufErr.stdout);
    assert.equal(errPayload.ok, false);
    assert.equal(errPayload.code, 'ARGV_SECRET_FORBIDDEN');
    assert.match(bufErr.stderr, /doctor failed/);

    // Plain human error path, failing report exit code 1, /api/alerts 403 tolerance, loopback no-key, and PATH lookup hit
    const bufPlainErr = makeIo();
    assert.equal(await doctorCommand(['--token=secret'], { io: bufPlainErr.io }), 1);
    assert.equal(bufPlainErr.stdout, '');

    const bufFailReport = makeIo();
    const codeFail = await doctorCommand(['--skip-upstream'], {
      io: bufFailReport.io,
      nodeVersion: '18.0.0',
      configLoader: async () => ({
        proxy: { port: 3456, host: '127.0.0.1', clientKeys: [{ name: 'k1' }, { name: 'k2', expiresAt: 'invalid-date' }] },
        agy: { command: 'node' },
        accounts: [{ id: 'a1' }],
      }),
      fsImpl: {
        async readFile(p) {
          if (p.endsWith('agentlb-leaf.pem')) return 'dummy-leaf-only';
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      },
      statImpl: async () => ({ mode: 0o100600 }),
      serviceProbe: async () => ({ installed: false, running: false }),
      fetchImpl: async (url) => {
        if (url.includes('/api/alerts')) return makeJsonResponse({ error: 'forbidden' }, { status: 403 });
        if (url.includes('/agy/quota-status')) return makeJsonResponse({ ok: true, summary: { total: 0 } });
        return makeJsonResponse({ ok: true, accounts: [{ circuitState: 'open' }] });
      },
      env: { PATH: process.execPath.slice(0, process.execPath.lastIndexOf('/')) },
    });
    assert.equal(codeFail, 1);
    assert.match(bufFailReport.stdout, /\[FAIL\]/);
  });
});

// ── 3. src/cli/logs.js ───────────────────────────────────────────────────────

describe('cli/logs', () => {
  it('parseLogsArgs maps all filter flags and validates inputs', () => {
    const parsed = parseLogsArgs([
      '--url=https://lb.example.com',
      '--model', 'sonnet',
      '--account=acct-1',
      '--status', '4xx',
      '--client', 'station-a',
      '--provider', 'anthropic',
      '--failover-only',
      '--failover-reason', 'rate-limit',
      '--min-ttft', '100',
      '--min-latency=250',
      '--q', 'needle',
      '--limit', '20',
      '--since', '15',
      '--no-follow',
      '--json',
      '--color',
    ]);
    assert.equal(parsed.url, 'https://lb.example.com');
    assert.equal(parsed.follow, false);
    assert.equal(parsed.json, true);
    assert.equal(parsed.color, true);
    assert.equal(parsed.since, 15);
    assert.deepEqual(parsed.query, {
      model: 'sonnet',
      account: 'acct-1',
      status: '4xx',
      client: 'station-a',
      provider: 'anthropic',
      failoverOnly: '1',
      failoverReason: 'rate-limit',
      minTtftMs: 100,
      minLatencyMs: 250,
      q: 'needle',
      limit: 20,
    });

    assert.equal(parseLogsArgs(['--no-follow']).query.limit, 50);
    assert.equal(parseLogsArgs(['-h']).help, true);
    assert.throws(() => parseLogsArgs(['--min-ttft', '-5']), { code: 'INVALID_FLAG_VALUE' });
    assert.throws(() => parseLogsArgs(['--limit', '0']), { code: 'INVALID_FLAG_VALUE' });
    assert.throws(() => parseLogsArgs(['--since', 'abc']), { code: 'INVALID_FLAG_VALUE' });
    assert.throws(() => parseLogsArgs(['--model']), { code: 'MISSING_FLAG_VALUE' });
    assert.throws(() => parseLogsArgs(['--model=']), { code: 'MISSING_FLAG_VALUE' });
    assert.throws(() => parseLogsArgs(['--bogus']), { code: 'UNKNOWN_FLAG' });
    assert.throws(() => parseLogsArgs(['--token', 'secret']), { code: 'ARGV_SECRET_FORBIDDEN' });
  });

  it('formatLogEvent sanitizes ANSI escapes and renders human lines', () => {
    const line = formatLogEvent({
      ts: Date.UTC(2026, 5, 1, 14, 5, 9),
      status: 200,
      durationMs: 142.4,
      ttftMs: 38.2,
      provider: 'anthropic',
      account: 'acct-1\x1b[31m\nforged',
      finalModel: 'claude-sonnet-4-6',
      client: 'ws-1',
      inputTokens: 120,
      outputTokens: 42,
      failoverCount: 1,
      failoverReason: 'rate-limit',
    });
    assert.ok(!line.includes('\x1b'));
    assert.ok(!line.includes('\n'));
    assert.match(line, /14:05:09/);
    assert.match(line, /142ms \(ttft 38ms\)/);
    assert.match(line, /\[ws-1\]/);
    assert.match(line, /tok:120\/42/);
    assert.match(line, /\(failover: rate-limit x1\)/);

    const colored400 = formatLogEvent({ status: 429, durationMs: 10 }, { color: true });
    assert.match(colored400, /\x1b\[33m/);
    const colored500 = formatLogEvent({ status: 502 }, { color: true });
    assert.match(colored500, /\x1b\[31m/);
    const colored200 = formatLogEvent({ status: 200 }, { color: true });
    assert.match(colored200, /\x1b\[32m/);
    const colored101 = formatLogEvent({ status: 101, ts: 'bad' }, { color: true });
    assert.match(colored101, /\x1b\[36m/);
    assert.match(formatLogEvent(null), /--:--:--/);
  });

  it('runLogs supports --help and --no-follow snapshot in human and NDJSON modes', async () => {
    const helpBuf = makeIo();
    assert.equal(await runLogs(['--help'], { io: helpBuf.io }), 0);
    assert.match(helpBuf.stdout, /Usage: agent-lb logs/);

    let requestedUrl = '';
    const fetchImpl = async (url) => {
      requestedUrl = url;
      return makeJsonResponse({
        ok: true,
        requests: [
          { id: 10, ts: 1700000000000, status: 200, durationMs: 50, provider: 'anthropic', account: 'a1', finalModel: 'm1' },
          { id: 11, ts: 1700000001000, status: 429, durationMs: 80, provider: 'codex', account: 'a2', requestedModel: 'm2' },
        ],
      });
    };

    const jsonBuf = makeIo();
    const code1 = await runLogs(['--no-follow', '--json', '--since', '9', '--model', 'm'], {
      io: jsonBuf.io,
      fetchImpl,
      configLoader: async () => ({ proxy: { port: 3456 } }),
      env: {},
    });
    assert.equal(code1, 0);
    assert.match(requestedUrl, /\/api\/inspector\/requests/);
    assert.match(requestedUrl, /lastEventId=9/);
    const lines = jsonBuf.stdout.trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).id, 10);
    assert.equal(JSON.parse(lines[1]).id, 11);
    assert.equal(jsonBuf.stderr, '');

    const humanBuf = makeIo();
    const code2 = await runLogs(['--no-follow'], {
      io: humanBuf.io,
      fetchImpl: async () => makeJsonResponse({
        items: [{ id: 12, ts: 1700000002000, status: 200, durationMs: 30, provider: 'agy', account: 'g1', finalModel: 'gemini' }],
      }),
      configLoader: async () => { throw new Error('missing'); },
      env: {},
    });
    assert.equal(code2, 0);
    assert.match(humanBuf.stdout, /gemini/);
  });

  it('runLogs live follow mode streams NDJSON, reconnects with Last-Event-ID, and exits 0 on abort', async () => {
    const seenLastIds = [];
    let attempt = 0;
    const ac = new AbortController();

    const fetchImpl = async (_url, init) => {
      attempt += 1;
      seenLastIds.push(init.headers['Last-Event-ID'] || null);
      if (attempt === 1) {
        return makeStreamResponse([
          'event: snapshot\ndata: {"requests":[{"id":1,"ts":1700000000000,"status":200,"durationMs":15,"provider":"anthropic","account":"a1","finalModel":"sonnet"}]}\n\n',
          'event: heartbeat\ndata: {"ts":1}\n\n',
          'id: 2\nevent: request\ndata: {"record":{"id":2,"ts":1700000001000,"status":200,"durationMs":25,"provider":"anthropic","account":"a1","finalModel":"sonnet"}}\n\n',
          new Error('connection reset'),
        ], { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (attempt === 2) {
        return makeStreamResponse([
          'id: 3\nevent: request\ndata: {"id":3,"ts":1700000002000,"status":200,"durationMs":35,"provider":"anthropic","account":"a2","finalModel":"opus"}\n\n',
        ], { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      ac.abort();
      return makeStreamResponse([], { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const buf = makeIo();
    const sleeps = [];
    const code = await runLogs(['--json'], {
      io: buf.io,
      fetchImpl,
      signal: ac.signal,
      configLoader: async () => ({ proxy: { port: 3456 } }),
      env: {},
      sleepFn: async (ms) => { sleeps.push(ms); },
      maxReconnects: 5,
    });

    assert.equal(code, 0);
    assert.deepEqual(seenLastIds.slice(0, 2), [null, '2']);
    assert.ok(sleeps.length >= 1);
    const emitted = buf.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(emitted.map((r) => r.id), [1, 2, 3]);
    assert.match(buf.stderr, /streaming inspector logs/);
    assert.match(buf.stderr, /reconnecting/);

    // Exercise snapshot array/items/malformed payloads, defaultSleep abort, and maxReconnects=0
    const ac2 = new AbortController();
    let tries = 0;
    const bufDefaultSleep = makeIo();
    const codeSleep = await runLogs([], {
      io: bufDefaultSleep.io,
      signal: ac2.signal,
      configLoader: async () => ({ proxy: { port: 3456 } }),
      env: {},
      fetchImpl: async () => {
        tries += 1;
        if (tries === 1) {
          setTimeout(() => ac2.abort(), 15);
          return makeStreamResponse([
            'event: snapshot\ndata: [{"id":20,"ts":1700000000000,"status":200,"durationMs":5,"provider":"anthropic","account":"a1","finalModel":"m1"}]\n\n',
            'event: snapshot\ndata: {"items":[{"id":21,"ts":1700000001000,"status":200,"durationMs":6,"provider":"anthropic","account":"a1","finalModel":"m1"}]}\n\n',
            'event: snapshot\ndata: {"empty":true}\n\n',
            'event: request\ndata: not-json\n\n',
            'event: request\ndata: 123\n\n',
          ], { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        throw new Error('transient');
      },
    });
    assert.equal(codeSleep, 0);
    assert.match(bufDefaultSleep.stdout, /m1/);

    // Exercise default signal attachment + maxReconnects: 0 on transient error
    const codeMax0 = await runLogs([], {
      io: makeIo().io,
      configLoader: async () => ({ proxy: { port: 3456 } }),
      env: {},
      maxReconnects: 0,
      fetchImpl: async () => { throw new Error('temporary network drop'); },
    });
    assert.equal(codeMax0, 0);
  });

  it('logsCommand fails cleanly on non-retryable auth errors and outputs JSON error when --json', async () => {
    const buf = makeIo();
    const code = await logsCommand(['--json'], {
      io: buf.io,
      fetchImpl: async () => makeJsonResponse({ error: 'unauthorized' }, { status: 401 }),
      configLoader: async () => ({ proxy: { port: 3456 } }),
      env: {},
      attachSignals: false,
    });
    assert.equal(code, 1);
    const errObj = JSON.parse(buf.stdout.trim());
    assert.equal(errObj.ok, false);
    assert.equal(errObj.code, 'AUTH_FAILED');
    assert.match(buf.stderr, /logs failed/);

    const buf2 = makeIo();
    const code2 = await logsCommand(['--api-key=secret'], { io: buf2.io });
    assert.equal(code2, 1);
    assert.equal(buf2.stdout, '');
    assert.match(buf2.stderr, /Refusing secret/);
  });
});

// ── 4. src/cli/completions.js ────────────────────────────────────────────────

describe('cli/completions', () => {
  it('generates valid bash completion passing bash -n with zero eval occurrences', () => {
    const bash = generateBashCompletion();
    assert.match(bash, /complete -F _agent_lb_completions agent-lb agentlb claude-lb/);
    for (const cmd of ['doctor', 'logs', 'tail', 'completions', 'keys', 'agy', 'drain', 'workstation', 'workstations', 'route']) {
      assert.ok(bash.includes(cmd), `bash completion missing ${cmd}`);
    }
    assert.doesNotMatch(bash, /eval/i);

    // Verify source file itself also has zero eval occurrences
    const src = readFileSync(new URL('../src/cli/completions.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /eval/i);

    const check = spawnSync('bash', ['-n'], { input: bash, encoding: 'utf8' });
    assert.equal(check.status, 0, `bash -n failed: ${check.stderr}`);
  });

  it('generates static zsh completion covering all 3 bin aliases with zero eval', () => {
    const zsh = generateZshCompletion();
    assert.match(zsh, /^#compdef agent-lb agentlb claude-lb/m);
    assert.match(zsh, /_describe/);
    assert.match(zsh, /_arguments/);
    assert.doesNotMatch(zsh, /eval/i);
  });

  it('completionsCommand writes bash/zsh to stdout and rejects invalid shell or secret flags', () => {
    const b1 = makeIo();
    assert.equal(completionsCommand(['bash'], { io: b1.io }), 0);
    assert.match(b1.stdout, /_agent_lb_completions/);
    assert.equal(b1.stderr, '');

    const b2 = makeIo();
    assert.equal(completionsCommand(['ZSH'], { io: b2.io }), 0);
    assert.match(b2.stdout, /#compdef/);

    const b3 = makeIo();
    assert.equal(completionsCommand(['fish'], { io: b3.io }), 1);
    assert.equal(b3.stdout, '');
    assert.match(b3.stderr, /unsupported shell: fish/);

    const b4 = makeIo();
    assert.equal(completionsCommand([], { io: b4.io }), 1);
    assert.match(b4.stderr, /Usage: agent-lb completions/);

    const b5 = makeIo();
    assert.equal(completionsCommand(['bash', '--api-key=abc'], { io: b5.io }), 1);
    assert.match(b5.stderr, /Refusing secret/);

    const b6 = makeIo();
    assert.equal(completionsCommand(null, { io: b6.io }), 1);
    assert.match(b6.stderr, /Usage: agent-lb completions/);
  });
});

// ── 5. src/cli/remote-control.js ─────────────────────────────────────────────

describe('cli/remote-control', () => {
  function makeMockClient(handler) {
    const requests = [];
    const client = {
      baseUrl: 'https://lb.example.com',
      async request(method, path, opts = {}) {
        requests.push({ method, path, opts });
        return handler(method, path, opts);
      },
    };
    return { client, requests };
  }

  it('runRouteRemote supports trace, rules, list, add, rm, and error cases', async () => {
    const { client, requests } = makeMockClient((method, path, opts) => {
      if (path === '/api/routing/trace') {
        return {
          ok: true,
          selected: { account: 'acct-1' },
          reason: 'adaptive',
          candidates: [
            { account: 'acct-1', status: 'selected', reason: 'best score' },
            { account: 'acct-2', eligible: false, reason: 'draining' },
          ],
        };
      }
      if (path === '/api/routing/rules' && method === 'GET') {
        return {
          ok: true,
          routes: [{ name: 'opus-pool', match: ['claude-opus*'], accounts: ['acct-1'] }],
          fallbackPolicy: { mode: 'explicit' },
          blockedModels: ['bad-model'],
        };
      }
      if (path === '/api/routing/rules' && method === 'POST') {
        return { ok: true, routes: opts.body.routes };
      }
      return { ok: true };
    });

    const b1 = makeIo();
    assert.equal(await runRouteRemote([
      'trace', '--model', 'claude-sonnet-4-6', '--provider', 'anthropic',
      '--client', 'ws-1', '--session', 's1', '--advisor', 'opus', '--exclude', 'a2,a3',
    ], { client, io: b1.io }), 0);
    assert.match(b1.stdout, /selected=acct-1/);
    assert.deepEqual(requests[0].opts.body, {
      model: 'claude-sonnet-4-6',
      provider: 'anthropic',
      client: 'ws-1',
      sessionId: 's1',
      advisorModel: 'opus',
      exclude: ['a2', 'a3'],
    });

    const b2 = makeIo();
    assert.equal(await runRouteRemote(['rules'], { client, io: b2.io }), 0);
    assert.match(b2.stdout, /opus-pool: claude-opus\* -> acct-1/);
    assert.match(b2.stdout, /Fallback policy: explicit/);
    assert.match(b2.stdout, /Blocked models: bad-model/);

    // Shorthand route add <pattern> <account> derives canonical { name, match: [...], accounts: [...] }
    const b3 = makeIo();
    assert.equal(await runRouteRemote(['add', 'claude-haiku*', 'acct-2', '--json'], { client, io: b3.io }), 0);
    const shorthandRoutes = JSON.parse(b3.stdout).routes;
    assert.equal(shorthandRoutes.length, 2);
    assert.deepEqual(shorthandRoutes[1], {
      name: 'claude-haiku',
      match: ['claude-haiku*'],
      accounts: ['acct-2'],
    });

    // Local-style route add <name> --match "<glob>" [--accounts "..."] [--bucket ...] [--color ...]
    const b3Local = makeIo();
    assert.equal(await runRouteRemote([
      'add', 'fast-tier', '--match', 'claude-haiku*,claude-sonnet*',
      '--accounts', 'acct-1,acct-2', '--bucket', 'unified7dSonnet', '--color', 'Cyan',
    ], { client, io: b3Local.io }), 0);
    assert.match(b3Local.stdout, /Route added: fast-tier/);
    const localPost = requests[requests.length - 1].opts.body;
    assert.deepEqual(localPost.routes[1], {
      name: 'fast-tier',
      match: ['claude-haiku*', 'claude-sonnet*'],
      accounts: ['acct-1', 'acct-2'],
      bucket: 'unified7dSonnet',
      color: 'cyan',
    });

    // Local-style route add without --accounts (routes to all accounts)
    const b3All = makeIo();
    assert.equal(await runRouteRemote(['add', 'all-tier', '--match', 'claude-*'], { client, io: b3All.io }), 0);
    assert.match(b3All.stdout, /\(all accounts\)/);

    // route rm removes by name OR by pattern
    const b4 = makeIo();
    assert.equal(await runRouteRemote(['rm', 'claude-opus*'], { client, io: b4.io }), 0);
    assert.match(b4.stdout, /Route removed/);
    assert.deepEqual(requests[requests.length - 1].opts.body.routes, []);

    const b4ByName = makeIo();
    assert.equal(await runRouteRemote(['rm', 'opus-pool'], { client, io: b4ByName.io }), 0);
    assert.deepEqual(requests[requests.length - 1].opts.body.routes, []);

    const bErr1 = makeIo();
    assert.equal(await runRouteRemote(['trace', '--json'], { client, io: bErr1.io }), 1);
    assert.equal(JSON.parse(bErr1.stdout).code, 'MISSING_ARGUMENT');

    const bErr2 = makeIo();
    assert.equal(await runRouteRemote(['add', 'only-pattern'], { client, io: bErr2.io }), 1);
    const bErr2b = makeIo();
    assert.equal(await runRouteRemote(['add', '--match', 'claude-*'], { client, io: bErr2b.io }), 1);
    const bErr3 = makeIo();
    assert.equal(await runRouteRemote(['rm'], { client, io: bErr3.io }), 1);
    const bErr4 = makeIo();
    assert.equal(await runRouteRemote(['unknown'], { client, io: bErr4.io }), 1);

    // Empty rules, default subcommand, and fallback trace fields
    const { client: emptyClient } = makeMockClient((_m, path) => {
      if (path === '/api/routing/trace') return { ok: true, selectedAccount: 'acct-x', routingReason: 'pin' };
      return { ok: true, routes: [] };
    });
    const bEmptyRules = makeIo();
    assert.equal(await runRouteRemote([], { client: emptyClient, io: bEmptyRules.io }), 0);
    assert.match(bEmptyRules.stdout, /\(none\)/);
    const bFallbackTrace = makeIo();
    assert.equal(await runRouteRemote(['trace', '--model=sonnet'], { client: emptyClient, io: bFallbackTrace.io }), 0);
    assert.match(bFallbackTrace.stdout, /selected=acct-x/);
  });

  it('runKeysCommand handles list, create (default relay=false + nested routingPolicy), policy, permissions, rotate, delete', async () => {
    const { client, requests } = makeMockClient((method, path, opts) => {
      if (path === '/api/keys') {
        return {
          ok: true,
          keys: [{
            name: 'ws-1',
            maskedKey: 'tc-12***89',
            allowCredentialRelay: false,
            maxRpm: 60,
            maxConcurrentStreams: 4,
            expiresAt: '2027-01-01T00:00:00Z',
          }],
        };
      }
      return { ok: true, echo: opts.body };
    });

    const bList = makeIo();
    assert.equal(await runKeysCommand(['list'], { client, io: bList.io }), 0);
    assert.match(bList.stdout, /ws-1.*tc-12\*\*\*89.*relay:no.*rpm:60/);

    const bCreate = makeIo();
    assert.equal(await runKeysCommand([
      'create', 'ws-new',
      '--max-rpm', '120',
      '--max-concurrent', '8',
      '--max-daily', '500000',
      '--max-monthly', '5000000',
      '--allowed-models', 'claude-sonnet*',
      '--allowed-providers', 'anthropic',
      '--account-pool', 'acct-1,acct-2',
      '--preferred', 'acct-1',
      '--fallback-mode', 'auto',
      '--expires', '2027-06-01T00:00:00Z',
    ], { client, io: bCreate.io }), 0);
    const createBody = requests[1].opts.body;
    assert.equal(createBody.allowCredentialRelay, false);
    assert.deepEqual(createBody.routingPolicy, {
      accountPool: ['acct-1', 'acct-2'],
      preferredAccounts: ['acct-1'],
      fallbackPolicy: { mode: 'auto' },
    });

    // Explicit opt-in --allow-credential-relay
    const bCreateRelay = makeIo();
    assert.equal(await runKeysCommand(['create', 'ws-relay', '--allow-credential-relay'], { client, io: bCreateRelay.io }), 0);
    assert.equal(requests[2].opts.body.allowCredentialRelay, true);

    // Policy clear with `none` clears routingPolicy to null
    const bPolicy = makeIo();
    assert.equal(await runKeysCommand([
      'policy', 'ws-new',
      '--max-rpm', 'none',
      '--allowed-models', 'none',
      '--account-pool', 'none',
      '--preferred', 'none',
      '--fallback-mode', 'none',
      '--expires', 'none',
      '--json',
    ], { client, io: bPolicy.io }), 0);
    const policyBody = requests[3].opts.body;
    assert.equal(policyBody.maxRpm, null);
    assert.equal(policyBody.allowedModels, null);
    assert.equal(policyBody.routingPolicy, null);
    assert.equal(policyBody.expiresAt, null);

    // Permissions, rotate, delete
    assert.equal(await runKeysCommand(['permissions', 'ws-new', '--allow-credential-relay', 'true'], { client, io: makeIo().io }), 0);
    assert.deepEqual(requests[4].opts.body, { name: 'ws-new', allowCredentialRelay: true });

    assert.equal(await runKeysCommand(['rotate', 'ws-new'], { client, io: makeIo().io }), 0);
    assert.equal(requests[5].path, '/api/keys/rotate');

    assert.equal(await runKeysCommand(['delete', 'ws-new'], { client, io: makeIo().io }), 0);
    assert.equal(requests[6].path, '/api/keys/delete');

    // Validation failures + empty list + explicit relay=false & empty CSV edge cases
    assert.equal(await runKeysCommand(['create', 'ws-no-relay', '--allow-credential-relay=false', '--fallback-mode', 'explicit'], { client, io: makeIo().io }), 0);
    assert.equal(await runKeysCommand(['create', 'ws-flag-true', '--allow-credential-relay=true'], { client, io: makeIo().io }), 0);
    assert.equal(await runKeysCommand(['create', 'ws-flag-false', '--allow-credential-relay', 'false'], { client, io: makeIo().io }), 0);
    assert.equal(await runKeysCommand([
      'policy', 'ws-new', '--max-concurrent', '2', '--max-daily', '100', '--max-monthly', '1000',
      '--allowed-providers', 'anthropic', '--account-pool', 'a1', '--preferred', 'a1', '--fallback-mode', 'explicit',
    ], { client, io: makeIo().io }), 0);
    assert.equal(await runKeysCommand(['create'], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['create', 'x', '--allowed-models', ','], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['create', 'x', '--account-pool', ','], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['create', 'x', '--preferred', ','], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['policy', 'ws-new'], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['policy', 'ws-new', '--max-rpm', '0'], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['policy', 'ws-new', '--fallback-mode', 'bogus'], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['permissions', 'ws-new', '--allow-credential-relay', 'maybe'], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['rotate'], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['delete'], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['bogus'], { client, io: makeIo().io }), 1);

    const { client: emptyKeysClient } = makeMockClient(() => ({ ok: true, keys: [] }));
    const bEmptyKeys = makeIo();
    assert.equal(await runKeysCommand([], { client: emptyKeysClient, io: bEmptyKeys.io }), 0);
    assert.match(bEmptyKeys.stdout, /\(none\)/);
  });

  it('runAgyCommand renders 5-section quota with Niezweryfikowane/Ostatnio działało and supports mutations', async () => {
    const { client, requests } = makeMockClient((_method, path) => {
      if (path === '/api/agy/accounts') {
        return {
          ok: true,
          pinned: 'agy-1',
          accounts: [
            { id: 'agy-1', email: 'one@example.com', enabled: true },
            { id: 'agy-2', email: 'two@example.com', enabled: false },
          ],
        };
      }
      if (path === '/agy/quota-status') {
        return {
          ok: true,
          sections: [
            { prefix: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', available: 1, total: 2 },
            { prefix: 'gemini-4-argon', label: 'Gemini 4 Argon', available: 1, total: 2 },
            { prefix: 'gemini-4-carbon', label: 'Gemini 4 Carbon', available: 1, total: 2 },
            { prefix: 'claude-sonnet', label: 'Claude Sonnet', available: 1, total: 2 },
            { prefix: 'claude-opus', label: 'Claude Opus', available: 1, total: 2 },
          ],
          accounts: [
            { id: 'agy-1', email: 'one@example.com', status: 'verified' },
            { id: 'agy-2', email: 'two@example.com', status: 'unknown' },
          ],
        };
      }
      return { ok: true };
    });

    const bStatus = makeIo();
    assert.equal(await runAgyCommand(['status'], { client, io: bStatus.io }), 0);
    assert.match(bStatus.stdout, /agy-1.*\[PINNED\]/);

    const bQuota = makeIo();
    assert.equal(await runAgyCommand(['quota'], { client, io: bQuota.io }), 0);
    for (const label of ['Gemini 3.8 Flash', 'Gemini 4 Argon', 'Gemini 4 Carbon', 'Claude Sonnet', 'Claude Opus', 'Ostatnio działało', 'Niezweryfikowane']) {
      assert.ok(bQuota.stdout.includes(label), `quota output missing "${label}"`);
    }

    assert.equal(await runAgyCommand(['enable', 'agy-2'], { client, io: makeIo().io }), 0);
    assert.deepEqual(requests[2].opts.body, { id: 'agy-2', enabled: true });

    assert.equal(await runAgyCommand(['disable', 'agy-1'], { client, io: makeIo().io }), 0);
    assert.deepEqual(requests[3].opts.body, { id: 'agy-1', enabled: false });

    assert.equal(await runAgyCommand(['pin', 'agy-1'], { client, io: makeIo().io }), 0);
    assert.deepEqual(requests[4].opts.body, { id: 'agy-1' });

    assert.equal(await runAgyCommand(['pin', 'none'], { client, io: makeIo().io }), 0);
    assert.deepEqual(requests[5].opts.body, { id: null });

    assert.equal(await runAgyCommand(['clear-quota', 'agy-1'], { client, io: makeIo().io }), 0);
    assert.equal(requests[6].path, '/api/agy/accounts/clear-quota');

    assert.equal(await runAgyCommand(['clear-health', 'agy-1'], { client, io: makeIo().io }), 0);
    assert.equal(requests[7].path, '/api/agy/accounts/clear-health');

    assert.equal(await runAgyCommand(['enable'], { client, io: makeIo().io }), 1);
    assert.equal(await runAgyCommand(['pin'], { client, io: makeIo().io }), 1);
    assert.equal(await runAgyCommand(['clear-quota'], { client, io: makeIo().io }), 1);
    assert.equal(await runAgyCommand(['clear-health'], { client, io: makeIo().io }), 1);
    assert.equal(await runAgyCommand(['unknown'], { client, io: makeIo().io }), 1);

    // Empty AGY accounts + quota fallback sections & custom status
    const { client: emptyAgyClient } = makeMockClient((_m, p) => (
      p === '/agy/quota-status'
        ? { ok: true, accounts: [{ id: 'a3', name: 'three', status: 'cooldown' }] }
        : { ok: true, accounts: [] }
    ));
    const bAgyEmpty = makeIo();
    assert.equal(await runAgyCommand([], { client: emptyAgyClient, io: bAgyEmpty.io }), 0);
    assert.match(bAgyEmpty.stdout, /\(none\)/);
    const bAgyFallbackQ = makeIo();
    assert.equal(await runAgyCommand(['quota'], { client: emptyAgyClient, io: bAgyFallbackQ.io }), 0);
    assert.match(bAgyFallbackQ.stdout, /Gemini 3\.8 Flash/);
    assert.match(bAgyFallbackQ.stdout, /cooldown/);

    // Canonical server /agy/quota-status payload (sectionOrder + accounts[].sections + labelPl)
    const { client: canonicalAgyClient } = makeMockClient(() => ({
      ok: true,
      sectionOrder: [
        { prefix: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', quotaOnly: false },
        { prefix: 'gemini-4-argon', label: 'Gemini 4 Argon', quotaOnly: false },
        { prefix: 'gemini-4-carbon', label: 'Gemini 4 Carbon', quotaOnly: false },
        { prefix: 'claude-sonnet', label: 'Claude Sonnet', quotaOnly: true },
        { prefix: 'claude-opus', label: 'Claude Opus', quotaOnly: true },
      ],
      accounts: [
        {
          id: 'agy-v',
          name: 'Verified',
          enabled: true,
          available: true,
          status: 'verified',
          labelPl: 'Ostatnio działało',
          sections: [
            { prefix: 'gemini-3.8-flash', supported: true, readings: [{ remaining: 0.9 }], blocks: [] },
            { prefix: 'gemini-4-argon', supported: false, readings: [], blocks: [] },
            { prefix: 'gemini-4-carbon', supported: true, readings: [{ remaining: 0 }], blocks: [] },
            { prefix: 'claude-sonnet', supported: null, readings: [{ remaining: 0.5 }], blocks: [{ id: 'claude-sonnet-4-5' }] },
            { prefix: 'claude-opus', supported: null, readings: [{ remaining: 0.8 }], blocks: [] },
          ],
        },
        {
          id: 'agy-c',
          name: 'CatalogOnly',
          enabled: true,
          available: true,
          status: 'unknown',
          labelPl: 'Dostęp do katalogu',
          sections: [
            { prefix: 'gemini-3.8-flash', supported: true, readings: [], blocks: [] },
            { prefix: 'gemini-4-argon', supported: true, readings: [], blocks: [] },
          ],
        },
        {
          id: 'agy-u',
          name: 'DisabledAcct',
          enabled: false,
          available: false,
          status: 'unknown',
          labelPl: 'Niezweryfikowane',
          sections: [],
        },
      ],
    }));
    const bCanonicalQ = makeIo();
    assert.equal(await runAgyCommand(['quota'], { client: canonicalAgyClient, io: bCanonicalQ.io }), 0);
    assert.match(bCanonicalQ.stdout, /\[Gemini 3\.8 Flash\] available: 2\/3/);
    assert.match(bCanonicalQ.stdout, /\[Gemini 4 Argon\] available: 1\/3/);
    assert.match(bCanonicalQ.stdout, /\[Gemini 4 Carbon\] available: 1\/3/);
    assert.match(bCanonicalQ.stdout, /\[Claude Sonnet\] available: 1\/3/);
    assert.match(bCanonicalQ.stdout, /\[Claude Opus\] available: 2\/3/);
    assert.match(bCanonicalQ.stdout, /Ostatnio działało/);
    assert.match(bCanonicalQ.stdout, /Dostęp do katalogu/);
    assert.match(bCanonicalQ.stdout, /Niezweryfikowane/);

    // Empty account list -> 0/0 counts
    const { client: zeroAgyClient } = makeMockClient(() => ({
      ok: true,
      sectionOrder: [{ prefix: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' }],
      accounts: [],
    }));
    const bZeroQ = makeIo();
    assert.equal(await runAgyCommand(['quota'], { client: zeroAgyClient, io: bZeroQ.io }), 0);
    assert.match(bZeroQ.stdout, /\[Gemini 3\.8 Flash\] available: 0\/0/);
  });

  it('runDrainCommand handles status, set, unset, margin, and validation errors', async () => {
    const { client, requests } = makeMockClient((method) => {
      if (method === 'GET') {
        return {
          ok: true,
          autoDrainMargin: 0.08,
          accounts: {
            'acct-1': { draining: true, reason: 'maintenance' },
            'acct-2': { draining: false },
          },
        };
      }
      return { ok: true };
    });

    const b1 = makeIo();
    assert.equal(await runDrainCommand([], { client, io: b1.io }), 0);
    assert.match(b1.stdout, /DRAINING \(maintenance\)/);

    assert.equal(await runDrainCommand(['set', 'acct-1', '--reason', 'maint'], { client, io: makeIo().io }), 0);
    assert.deepEqual(requests[1].opts.body, { account: 'acct-1', draining: true, reason: 'maint' });

    assert.equal(await runDrainCommand(['unset', 'acct-1'], { client, io: makeIo().io }), 0);
    assert.deepEqual(requests[2].opts.body, { account: 'acct-1', draining: false });

    assert.equal(await runDrainCommand(['margin', '0.15'], { client, io: makeIo().io }), 0);
    assert.deepEqual(requests[3].opts.body, { autoDrainMargin: 0.15 });

    assert.equal(await runDrainCommand(['set'], { client, io: makeIo().io }), 1);
    assert.equal(await runDrainCommand(['margin', '0.9'], { client, io: makeIo().io }), 1);
    assert.equal(await runDrainCommand(['bogus'], { client, io: makeIo().io }), 1);

    const { client: emptyDrain } = makeMockClient(() => ({ ok: true, accounts: {} }));
    const bEmptyDrain = makeIo();
    assert.equal(await runDrainCommand(['status'], { client: emptyDrain, io: bEmptyDrain.io }), 0);
    assert.match(bEmptyDrain.stdout, /\(no accounts\)/);
  });

  it('runAccountsBulkCommand dispatches bulk actions and validates parameters', async () => {
    const { client, requests } = makeMockClient((_m, _p, opts) => ({
      ok: true,
      results: opts.body.accounts.map((a) => ({ account: a, ok: true })),
    }));

    const b1 = makeIo();
    assert.equal(await runAccountsBulkCommand([
      'priority', '--accounts', 'a1,a2', '--value', '5',
    ], { client, io: b1.io }), 0);
    assert.deepEqual(requests[0].opts.body, { action: 'priority', accounts: ['a1', 'a2'], value: 5 });
    assert.match(b1.stdout, /Bulk action "priority" completed for 2/);

    assert.equal(await runAccountsBulkCommand([
      'reset-cb', '--accounts', 'a1', '--family', 'sonnet',
    ], { client, io: makeIo().io }), 0);
    assert.deepEqual(requests[1].opts.body, { action: 'reset-cb', accounts: ['a1'], family: 'sonnet' });

    assert.equal(await runAccountsBulkCommand([
      'drain', '--accounts', 'a1', '--reason', 'upgrade', '--json',
    ], { client, io: makeIo().io }), 0);
    assert.deepEqual(requests[2].opts.body, { action: 'drain', accounts: ['a1'], reason: 'upgrade' });

    assert.equal(await runAccountsBulkCommand(['invalid', '--accounts', 'a1'], { client, io: makeIo().io }), 1);
    assert.equal(await runAccountsBulkCommand(['enable'], { client, io: makeIo().io }), 1);
    assert.equal(await runAccountsBulkCommand(['priority', '--accounts', 'a1', '--value', 'nope'], { client, io: makeIo().io }), 1);
  });

  it('runWorkstationCommand supports status and sync-manifest while refusing primary and relay escalation', async () => {
    const { client, requests } = makeMockClient((_m, path) => {
      if (path === '/api/workstations/status') {
        return {
          ok: true,
          summary: { total: 1, active: 1, idle: 0, expired: 0, agyRelayAllowed: 1 },
          workstations: [{ name: 'ws-1', state: 'active', agyRelayMode: 'allowed', maskedKey: 'tc-1***9' }],
        };
      }
      return {
        ok: true,
        stations: [
          { name: 'ws-1', canUseAgylb: true },
          { name: 'ws-2', canUseAgylb: false, agylbSkipReason: 'maxRpm set' },
        ],
      };
    });

    const b1 = makeIo();
    assert.equal(await runWorkstationCommand(['status'], { client, io: b1.io }), 0);
    assert.match(b1.stdout, /Workstations: total=1/);
    assert.match(b1.stdout, /ws-1.*active.*allowed/);

    const b2 = makeIo();
    assert.equal(await runWorkstationCommand(['sync-manifest', '--names', 'ws-1,ws-2', '--origin', 'https://lb.example.com'], {
      client,
      io: b2.io,
    }), 0);
    assert.deepEqual(requests[1].opts.body, { names: ['ws-1', 'ws-2'], origin: 'https://lb.example.com' });
    assert.match(b2.stdout, /agylb:ready/);
    assert.match(b2.stdout, /agylb:skip\(maxRpm set\)/);

    const bRelay = makeIo();
    assert.equal(await runWorkstationCommand(['sync-manifest', '--allow-credential-relay', '--json'], {
      client,
      io: bRelay.io,
    }), 1);
    assert.equal(JSON.parse(bRelay.stdout).code, 'FORBIDDEN_FLAG');

    const bPrimary = makeIo();
    assert.equal(await runWorkstationCommand(['sync-manifest', '--names', 'primary', '--json'], {
      client,
      io: bPrimary.io,
    }), 1);
    assert.equal(JSON.parse(bPrimary.stdout).code, 'FORBIDDEN_TARGET');

    const bDunderPrimary = makeIo();
    assert.equal(await runWorkstationCommand(['sync-manifest', '--names', '__primary__'], {
      client,
      io: bDunderPrimary.io,
    }), 1);

    assert.equal(await runWorkstationCommand(['unknown'], { client, io: makeIo().io }), 1);

    // Empty stations fallback + sync-manifest without optional flags
    const { client: emptyWs } = makeMockClient((_m, p) => (
      p === '/api/workstations/status'
        ? { ok: true, stations: [] }
        : { ok: true, workstations: [{ name: 'ws-only', canUseAgylb: false }] }
    ));
    const bEmptyWs = makeIo();
    assert.equal(await runWorkstationCommand([], { client: emptyWs, io: bEmptyWs.io }), 0);
    assert.match(bEmptyWs.stdout, /\(no workstations\)/);
    const bSyncNoArgs = makeIo();
    assert.equal(await runWorkstationCommand(['sync-manifest'], { client: emptyWs, io: bSyncNoArgs.io }), 0);
    assert.match(bSyncNoArgs.stdout, /agylb:skip\(restricted\)/);

    // Argv secret rejected even via default client resolution path
    const bSec = makeIo();
    assert.equal(await runWorkstationCommand(['status', '--api-key', 'tc-secret', '--json'], {
      io: bSec.io,
      fetchImpl: async () => makeJsonResponse({ ok: true }),
      configLoader: async () => ({ proxy: { port: 3456 } }),
      env: {},
    }), 1);
    assert.equal(JSON.parse(bSec.stdout).code, 'ARGV_SECRET_FORBIDDEN');
  });

  it('remote-control resolves client via fetchImpl when deps.client is omitted', async () => {
    const buf = makeIo();
    const code = await runDrainCommand(['status', '--url', 'https://lb.example.com', '--json'], {
      io: buf.io,
      env: { AGENT_LB_API_KEY: 'tc-env-key' },
      configLoader: async () => { throw new Error('no local cfg'); },
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://lb.example.com/api/accounts/drain');
        assert.equal(init.headers['x-api-key'], 'tc-env-key');
        return makeJsonResponse({ ok: true, autoDrainMargin: 0.05, accounts: {} });
      },
    });
    assert.equal(code, 0);
    assert.equal(JSON.parse(buf.stdout).autoDrainMargin, 0.05);
  });

  it('remote-control formatter and validation edge branches', async () => {
    const { client } = makeMockClient((_m, path) => {
      if (path === '/api/routing/rules') {
        return { ok: true, routes: [{ pattern: 'gpt-*', provider: 'codex' }] };
      }
      if (path === '/api/routing/trace') {
        return { ok: true, account: 'acct-z', candidates: [{ name: 'acct-z', eligible: true }] };
      }
      if (path === '/api/keys') {
        return { ok: true, keys: [{ name: 'open-ws', key: 'tc-x***y', allowCredentialRelay: true }] };
      }
      if (path === '/agy/quota-status') {
        return {
          ok: true,
          accounts: [
            { id: 'a1', email: 'a@b.c', statusLabel: 'Dostęp do katalogu' },
            { id: 'a2', email: 'd@e.f' },
          ],
        };
      }
      if (path === '/api/accounts/drain') {
        return { ok: true, accounts: { a1: { draining: false } } };
      }
      if (path === '/api/accounts/bulk') {
        return { ok: true };
      }
      if (path === '/api/workstations/status') {
        return { ok: true, stations: [{ name: 'ws-min', canUseAgylb: false }] };
      }
      return { ok: true };
    });

    const bRules = makeIo();
    assert.equal(await runRouteRemote(['list'], { client, io: bRules.io }), 0);
    assert.match(bRules.stdout, /gpt-\* -> codex/);

    const bTrace = makeIo();
    assert.equal(await runRouteRemote(['trace', '--model', 'm1'], { client, io: bTrace.io }), 0);
    assert.match(bTrace.stdout, /acct-z: eligible/);

    const bKeys = makeIo();
    assert.equal(await runKeysCommand(['list'], { client, io: bKeys.io }), 0);
    assert.match(bKeys.stdout, /relay:yes.*rpm:unlim.*conc:unlim.*exp:never/);
    assert.equal(await runKeysCommand(['policy'], { client, io: makeIo().io }), 1);
    assert.equal(await runKeysCommand(['policy', 'ws', '--expires', '2028-01-01T00:00:00Z'], { client, io: makeIo().io }), 0);

    const bQuota = makeIo();
    assert.equal(await runAgyCommand(['quota'], { client, io: bQuota.io }), 0);
    assert.match(bQuota.stdout, /Dostęp do katalogu/);
    assert.match(bQuota.stdout, /Niezweryfikowane/);

    const bDrain = makeIo();
    assert.equal(await runDrainCommand(['status'], { client, io: bDrain.io }), 0);
    assert.match(bDrain.stdout, /Auto-drain margin: 0/);

    const bBulk = makeIo();
    assert.equal(await runAccountsBulkCommand(['enable', '--accounts', 'a1'], { client, io: bBulk.io }), 0);
    assert.match(bBulk.stdout, /completed for 1/);

    const bWs = makeIo();
    assert.equal(await runWorkstationCommand(['status'], { client, io: bWs.io }), 0);
    assert.match(bWs.stdout, /ws-min.*idle.*api-only/);
  });
});
