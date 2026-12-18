import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isMuseModelName,
  buildMusePromptFromApiBody,
  parseEmulatedToolCalls,
  handleMuseOpenAiRequest,
} from '../src/muse-openai-adapter.js';
import { MuseAccountStore } from '../src/muse-accounts.js';

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    chunks: [],
    ended: false,
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = headers;
    },
    write(chunk) {
      this.chunks.push(String(chunk));
    },
    end(chunk) {
      if (chunk !== undefined) this.chunks.push(String(chunk));
      this.ended = true;
    },
    text() {
      return this.chunks.join('');
    },
    json() {
      return JSON.parse(this.text());
    },
  };
  return res;
}

describe('Muse OpenAI / Anthropic /v1 gateway adapter', () => {
  it('recognizes muse model names strictly', () => {
    assert.equal(isMuseModelName('muse'), true);
    assert.equal(isMuseModelName('muse-spark'), true);
    assert.equal(isMuseModelName('muse-agent'), true);
    assert.equal(isMuseModelName('Muse-Spark-1.2'), true);
    assert.equal(isMuseModelName('gpt-5.6'), false);
    assert.equal(isMuseModelName('claude-sonnet-4-5'), false);
    assert.equal(isMuseModelName('gemini-4-hydrogen'), false);
    assert.equal(isMuseModelName(''), false);
    assert.equal(isMuseModelName(null), false);
  });

  it('builds clean prompts and parses emulated tool_call blocks safely', () => {
    const { prompt, tools } = buildMusePromptFromApiBody({
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Check weather in Warsaw.' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Fetch weather',
            parameters: { type: 'object', properties: { city: { type: 'string' } } },
          },
        },
      ],
    });
    assert.match(prompt, /System instructions:/);
    assert.match(prompt, /Check weather in Warsaw/);
    assert.match(prompt, /get_weather/);
    assert.equal(tools.length, 1);

    const fromBuf = buildMusePromptFromApiBody(Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'Ping from Buffer' }] }), 'utf8'));
    assert.equal(fromBuf.prompt, 'Ping from Buffer');

    const parsed = parseEmulatedToolCalls(
      'Checking...\n```tool_call\n{"name":"get_weather","arguments":{"city":"Warsaw"}}\n```\n```tool_call\n{"name":"unauthorized_tool","arguments":{}}\n```',
      tools,
    );
    assert.equal(parsed.toolCalls.length, 1);
    assert.equal(parsed.toolCalls[0].name, 'get_weather');
    assert.deepEqual(parsed.toolCalls[0].argumentsObj, { city: 'Warsaw' });
    assert.equal(parsed.text, 'Checking...');
  });

  it('handles /v1/chat/completions (sync + SSE), /v1/responses (SSE), /v1/messages (tool_use), and fails over across accounts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muse-oai-test-'));
    const keyDir = mkdtempSync(join(tmpdir(), 'muse-oai-key-'));
    try {
      const store = new MuseAccountStore({
        storagePath: join(dir, 'accounts.json'),
        encryptionKeyPath: join(keyDir, 'muse.key'),
        regions: ['direct'],
        defaultRegion: 'direct',
      });
      await store.addAccount({ name: 'muse-1', vpnRegion: 'direct' });
      await store.saveSession('muse-1', { cookies: [{ name: 'hatch_sess', value: 'x', domain: '.muse.ai' }], origins: [] }, { threadId: 'akta-thread-1' });
      await store.addAccount({ name: 'muse-2', vpnRegion: 'direct' });
      await store.saveSession('muse-2', { cookies: [{ name: 'hatch_sess', value: 'y', domain: '.muse.ai' }], origins: [] }, { threadId: 'akta-thread-2' });

      const sendCalls = [];
      const transport = {
        async sendMessage(params) {
          sendCalls.push({ account: params.account.name, newThread: params.newThread, threadId: params.threadId });
          if (params.account.name === 'muse-1' && sendCalls.length === 1) {
            return { ok: false, status: 429, tokenLimited: true, tokenLimitReason: 'weekly limit' };
          }
          if (params.prompt.includes('get_weather')) {
            return {
              ok: true,
              status: 200,
              state: 'healthy',
              reply: '```tool_call\n{"name":"get_weather","arguments":{"city":"Krakow"}}\n```',
              threadId: 'transient-api-thread',
            };
          }
          return {
            ok: true,
            status: 200,
            state: 'healthy',
            reply: 'Hello from Muse Spark!',
            threadId: 'transient-api-thread',
          };
        },
      };
      const vpnGuard = {
        async probeAllRegions() {
          return { direct: { ok: true, mode: 'direct', country: 'PL', ip: '203.0.113.10' } };
        },
      };
      const baseOpts = {
        getMuseConfig: () => ({ enabled: true, maxPromptBytes: 64 * 1024, rateLimitPerAccountRpm: 10 }),
        getMuseStore: () => store,
        getMuseVpnGuard: () => vpnGuard,
        getMuseTransport: () => transport,
      };

      // 1. OpenAI sync chat completion with automatic failover from muse-1 -> muse-2
      const res1 = createMockRes();
      let meta1 = null;
      await handleMuseOpenAiRequest({ headers: {} }, res1, {
        ...baseOpts,
        body: { model: 'muse-spark', messages: [{ role: 'user', content: 'Say hi' }] },
        model: 'muse-spark',
        pathname: '/v1/chat/completions',
        onComplete: (m) => { meta1 = m; },
      });
      assert.equal(res1.statusCode, 200);
      assert.equal(res1.headers['X-Muse-Account'], 'muse-2');
      const json1 = res1.json();
      assert.equal(json1.object, 'chat.completion');
      assert.equal(json1.choices[0].message.content, 'Hello from Muse Spark!');
      assert.equal(meta1.failoverCount, 1);
      // Verify newThread isolation and preserved akta-trans defaultThreadId
      assert.equal(sendCalls[1].newThread, true);
      assert.equal(sendCalls[1].threadId, null);
      assert.equal(store.getPublic('muse-2').defaultThreadId, 'akta-thread-2');

      // 2. OpenAI SSE streaming /v1/chat/completions
      const res2 = createMockRes();
      await handleMuseOpenAiRequest({ headers: {} }, res2, {
        ...baseOpts,
        body: { model: 'muse-spark', stream: true, messages: [{ role: 'user', content: 'Stream hi' }] },
        model: 'muse-spark',
        pathname: '/v1/chat/completions',
      });
      assert.equal(res2.statusCode, 200);
      assert.equal(res2.headers['Content-Type'], 'text/event-stream');
      assert.match(res2.text(), /chat\.completion\.chunk/);
      assert.match(res2.text(), /Hello from Muse Spark!/);
      assert.match(res2.text(), /data: \[DONE\]/);

      // 3. OpenAI /v1/responses SSE
      const res3 = createMockRes();
      await handleMuseOpenAiRequest({ headers: {} }, res3, {
        ...baseOpts,
        body: { model: 'muse-spark', stream: true, input: 'Respond briefly' },
        model: 'muse-spark',
        pathname: '/v1/responses',
      });
      assert.equal(res3.statusCode, 200);
      assert.match(res3.text(), /event: response\.output_text\.delta/);
      assert.match(res3.text(), /event: response\.completed/);

      // 4. Anthropic /v1/messages with emulated tool_use
      const res4 = createMockRes();
      await handleMuseOpenAiRequest({ headers: {} }, res4, {
        ...baseOpts,
        body: {
          model: 'muse-spark',
          messages: [{ role: 'user', content: 'Use get_weather for Krakow' }],
          tools: [{ name: 'get_weather', description: 'Weather', input_schema: { type: 'object' } }],
        },
        model: 'muse-spark',
        pathname: '/v1/messages',
      });
      assert.equal(res4.statusCode, 200);
      const json4 = res4.json();
      assert.equal(json4.type, 'message');
      assert.equal(json4.stop_reason, 'tool_use');
      assert.equal(json4.content[0].type, 'tool_use');
      assert.equal(json4.content[0].name, 'get_weather');
      assert.deepEqual(json4.content[0].input, { city: 'Krakow' });

      // 5. Explicit X-Muse-Account header works against internal account (which has sessionBlob, not hasSession)
      const res5 = createMockRes();
      await handleMuseOpenAiRequest({ headers: { 'x-muse-account': 'muse-2' } }, res5, {
        ...baseOpts,
        body: { model: 'muse-spark', messages: [{ role: 'user', content: 'Explicit ping' }] },
        model: 'muse-spark',
        pathname: '/v1/chat/completions',
      });
      assert.equal(res5.statusCode, 200);
      assert.equal(res5.headers['X-Muse-Account'], 'muse-2');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(keyDir, { recursive: true, force: true });
    }
  });
});
