import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createBodyEnvelope,
  extractAdvisorModelFromObject,
  rewriteEnvelopeForAccount,
  normalizeAnthropicModelId,
  normalizeCodexModelId,
  patchAccountUuidInUserId,
  applyBillingHeaderCoW,
} from '../src/request-pipeline.js';
import {
  sseFrameMayHaveUsage,
  peekSseHead,
  collectIdleBody,
  idleBody,
  readWithIdleTimeout,
  resolveBodyIdleTimeout,
} from '../src/stream-lifecycle.js';
import { rewriteRequestBody } from '../src/server.js';

const UUID_ORIG = '11111111-1111-1111-1111-111111111111';
const UUID_ACCT1 = '22222222-2222-2222-2222-222222222222';
const UUID_ACCT2 = '33333333-3333-3333-3333-333333333333';

function makeHeavyLog(targetLen = 140_000) {
  const lines = [];
  lines.push('stdout: starting test suite run');
  let len = lines[0].length;
  let n = 0;
  while (len < targetLen) {
    const line =
      n === 500
        ? 'Error: AssertionError failed in worker_pool.js:42'
        : `info line ${n}: compiling module_chunk_${n} ok`;
    lines.push(line);
    len += line.length + 1;
    n++;
  }
  return lines.join('\n');
}

function makeRichAnthropicPayload() {
  const heavyToolLog = makeHeavyLog(150_000);
  const heavyUserLog = makeHeavyLog(120_000);
  return {
    model: 'claude-3-5-sonnet-20241022',
    stream: true,
    max_tokens: 4096,
    context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] },
    cache_control: { type: 'ephemeral', scope: 'workspace' },
    metadata: {
      user_id: JSON.stringify({
        device_id: 'dev-1',
        account_uuid: UUID_ORIG,
        session_id: 'sess-1',
      }),
    },
    system: [
      {
        type: 'text',
        text: 'You are a helpful assistant.',
        cache_control: { type: 'ephemeral', scope: 'org' },
      },
    ],
    tools: [
      {
        name: 'bash',
        description: 'Run shell command',
        cache_control: { scope: 'only-scope' },
      },
      {
        type: 'advisor_20260301',
        name: 'advisor',
        model: 'claude-opus-4-6',
      },
    ],
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: heavyUserLog,
            cache_control: { type: 'ephemeral', scope: 'turn' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Running command' },
          { type: 'tool_use', id: 'toolu_paired', name: 'bash', input: { cache_control: { scope: 'keep-data' } } },
          { type: 'tool_use', id: 'toolu_orphan', name: 'bash', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_paired',
            cache_control: { type: 'ephemeral', scope: 'res' },
            content: [
              {
                type: 'text',
                text: heavyToolLog,
                cache_control: { scope: 'drop-entire-cc' },
              },
            ],
          },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_ungrounded',
            content: 'orphan result',
          },
        ],
      },
    ],
  };
}

// ============================================================================
// 1. Single-parse & single-stringify structural proof (PERF-02)
// ============================================================================

test('PERF-02: createBodyEnvelope + rewriteEnvelopeForAccount executes 1 JSON.parse and 1 JSON.stringify on 250KB+ payload', () => {
  const payload = makeRichAnthropicPayload();
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  assert.ok(raw.length > 250_000, `expected >250KB payload, got ${raw.length}`);

  const account = {
    name: 'acct-1',
    provider: 'anthropic',
    type: 'oauth',
    accountUuid: UUID_ACCT1,
    contextDrop: true,
    modelMap: { 'claude-3-5-sonnet-20241022': 'claude-sonnet-4-5' },
    stripRequestFields: ['context_management', 'cache_control.scope'],
  };

  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  let parseCount = 0;
  let stringifyCount = 0;
  JSON.parse = function (...args) {
    parseCount++;
    return origParse.apply(this, args);
  };
  JSON.stringify = function (...args) {
    stringifyCount++;
    return origStringify.apply(this, args);
  };

  let envelope;
  let res;
  try {
    envelope = createBodyEnvelope(raw, 'application/json');
    assert.equal(parseCount, 1, 'createBodyEnvelope must run exactly 1 JSON.parse');
    assert.equal(stringifyCount, 0);

    res = rewriteEnvelopeForAccount(envelope, account, '/v1/messages', 'application/json');
    assert.equal(parseCount, 1, 'rewriteEnvelopeForAccount must run 0 JSON.parse calls');
    assert.equal(stringifyCount, 1, 'rewriteEnvelopeForAccount must run exactly 1 JSON.stringify call');
  } finally {
    JSON.parse = origParse;
    JSON.stringify = origStringify;
  }

  assert.equal(res.dirty, true);
  assert.equal(res.model, 'claude-sonnet-4-5-20250929');
  assert.equal(envelope.model, 'claude-3-5-sonnet-20241022');
  assert.equal(envelope.advisorModel, 'claude-opus-4-6');
  assert.equal(envelope.stream, true);

  const out = JSON.parse(res.body.toString('utf8'));
  assert.equal(out.model, 'claude-sonnet-4-5-20250929');
  assert.equal('context_management' in out, false);
  assert.deepEqual(out.cache_control, { type: 'ephemeral' });
  assert.equal('cache_control' in out.tools[0], false, 'empty cache_control deleted on tools[0]');
  assert.match(out.metadata.user_id, new RegExp(UUID_ACCT1));
  assert.match(out.system[0].text, /x-anthropic-billing-header/);
  assert.deepEqual(out.system[1].cache_control, { type: 'ephemeral' });
  assert.equal(out.messages[1].content.some((b) => b.id === 'toolu_orphan'), false);
  assert.equal(out.messages[2].content.some((b) => b.tool_use_id === 'toolu_ungrounded'), false);
  // tool_use.input is data, NOT a cache_control breakpoint
  assert.deepEqual(out.messages[1].content[1].input.cache_control, { scope: 'keep-data' });
  // nested tool_result.content[0] had scope-only cache_control removed and heavy log truncated
  assert.equal('cache_control' in out.messages[2].content[0].content[0], false);
  assert.match(out.messages[2].content[0].content[0].text, /Context Drop: truncated/);
});

test('PERF-02: clean request (dirty === false) returns original Buffer reference with 0 JSON.stringify', () => {
  const raw = Buffer.from(
    JSON.stringify({
      model: 'claude-opus-4-6',
      stream: false,
      messages: [{ role: 'user', content: 'hello' }],
    }),
    'utf8',
  );
  const envelope = createBodyEnvelope(raw, 'application/json');
  const account = { name: 'api-acct', provider: 'anthropic', type: 'api-key' };

  const origStringify = JSON.stringify;
  let stringifyCount = 0;
  JSON.stringify = function (...args) {
    stringifyCount++;
    return origStringify.apply(this, args);
  };

  try {
    const res = rewriteEnvelopeForAccount(envelope, account, '/v1/messages', 'application/json');
    assert.equal(res.dirty, false);
    assert.strictEqual(res.body, raw, 'strict Buffer identity must be preserved when clean');
    assert.equal(res.model, 'claude-opus-4-6');
    assert.equal(stringifyCount, 0, 'clean request must perform 0 JSON.stringify calls');
  } finally {
    JSON.stringify = origStringify;
  }
});

// ============================================================================
// 2. Copy-on-write deep immutability across multi-account failover retries
// ============================================================================

test('CoW immutability: sequential rewrites for Account 1 and Account 2 never mutate envelope.parsed', () => {
  const payload = makeRichAnthropicPayload();
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const envelope = createBodyEnvelope(raw, 'application/json');
  const deepSnapshot = structuredClone(envelope.parsed);

  const account1 = {
    name: 'acct-1',
    provider: 'anthropic',
    type: 'oauth',
    accountUuid: UUID_ACCT1,
    contextDrop: true,
    modelMap: { 'claude-3-5-sonnet-20241022': 'custom-model-1' },
    stripRequestFields: ['context_management', 'cache_control.scope'],
  };
  const account2 = {
    name: 'acct-2',
    provider: 'anthropic',
    type: 'api-key',
    accountUuid: UUID_ACCT2,
    contextDrop: false,
    modelMap: { 'claude-fallback-model': 'mapped-fallback-2' },
  };

  const res1 = rewriteEnvelopeForAccount(envelope, account1, '/v1/messages', 'application/json');
  assert.deepStrictEqual(envelope.parsed, deepSnapshot, 'envelope.parsed mutated after Account 1');

  const res2 = rewriteEnvelopeForAccount(envelope, account2, '/v1/messages', 'application/json', {
    capacityFallbackModel: 'claude-fallback-model',
  });
  assert.deepStrictEqual(envelope.parsed, deepSnapshot, 'envelope.parsed mutated after Account 2');

  const out1 = JSON.parse(res1.body.toString('utf8'));
  const out2 = JSON.parse(res2.body.toString('utf8'));

  assert.equal(out1.model, 'custom-model-1');
  assert.equal('context_management' in out1, false);
  assert.equal('scope' in out1.cache_control, false);
  assert.match(out1.metadata.user_id, new RegExp(UUID_ACCT1));

  // Account 2 must NOT suffer contamination from Account 1!
  assert.equal(out2.model, 'mapped-fallback-2');
  assert.deepEqual(out2.context_management, payload.context_management);
  assert.deepEqual(out2.cache_control, { type: 'ephemeral', scope: 'workspace' });
  assert.match(out2.metadata.user_id, new RegExp(UUID_ACCT2));
  assert.equal(out2.messages[2].content[0].content[0].text.length > 100_000, true, 'contextDrop: false respected on Account 2');
});

// ============================================================================
// 3. Exact parity with legacy rewriteRequestBody & edge cases
// ============================================================================

test('Parity: Anthropic OAuth system variants (string, array, missing, null, already-present, non-string)', () => {
  const acct = { name: 'a', provider: 'anthropic', type: 'oauth', accountUuid: UUID_ACCT1 };
  const cases = [
    { model: 'claude-3-7', system: 'Be concise.', messages: [{ role: 'user', content: 'hi' }] },
    { model: 'claude-haiku', system: [{ type: 'text', text: 'Sys block' }], messages: [{ role: 'user', content: 'hi' }] },
    { model: 'claude-opus', messages: [{ role: 'user', content: 'hi' }] },
    { model: 'claude-sonnet', system: null, messages: [{ role: 'user', content: 'hi' }] },
    {
      model: 'claude-opus-4-6',
      system: 'x-anthropic-billing-header: cc_version=2.1; custom',
      messages: [{ role: 'user', content: 'hi' }],
    },
    {
      model: 'claude-opus-4-6',
      system: [{ type: 'text', text: 'x-anthropic-billing-header: already' }],
      messages: [{ role: 'user', content: 'hi' }],
    },
    {
      model: 'claude-opus-4-6',
      system: { weird: true },
      messages: [{ role: 'user', content: 'hi' }],
    },
    {
      model: 'claude-opus-4-6',
      system: 'no messages array',
    },
  ];

  for (const bodyObj of cases) {
    const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const legacyOut = JSON.parse(rewriteRequestBody(raw, acct, '/v1/messages', 'application/json').toString('utf8'));
    const env = createBodyEnvelope(raw, 'application/json');
    const pipeOut = JSON.parse(
      rewriteEnvelopeForAccount(env, acct, '/v1/messages', 'application/json').body.toString('utf8'),
    );
    assert.deepStrictEqual(pipeOut, legacyOut);
  }

  // Direct applyBillingHeaderCoW guard on non-object
  assert.deepEqual(applyBillingHeaderCoW(null), { draft: null, changed: false });
});

test('Parity: normalizeAnthropicModelId and normalizeCodexModelId cover all aliases', () => {
  const anthropicPairs = [
    ['claude-3-7-sonnet-20250219', 'claude-sonnet-5'],
    ['claude-3-7', 'claude-sonnet-5'],
    ['claude-3-5-sonnet-20241022', 'claude-sonnet-4-6'],
    ['claude-3-sonnet-20240229', 'claude-sonnet-4-6'],
    ['claude-sonnet', 'claude-sonnet-4-6'],
    ['claude-haiku-5.5', 'claude-haiku-5-5'],
    ['claude-haiku-5-5', 'claude-haiku-5-5'],
    [' claude-haiku-5-5 ', 'claude-haiku-5-5'],
    ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
    ['claude-3-5-haiku-20241022', 'claude-haiku-4-5-20251001'],
    ['claude-3-haiku-20240307', 'claude-haiku-4-5-20251001'],
    ['claude-haiku', 'claude-haiku-4-5-20251001'],
    ['claude-opus-5.5', 'claude-opus-5-5'],
    ['claude-opus-5-5', 'claude-opus-5-5'],
    ['claude-sonnet-5.5', 'claude-sonnet-5-5'],
    ['claude-sonnet-5-5', 'claude-sonnet-5-5'],
    ['claude-opus-4-5', 'claude-opus-4-5-20251101'],
    ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'],
    ['claude-3-opus-20240229', 'claude-opus-4-6'],
    ['claude-opus', 'claude-opus-4-6'],
    ['claude-opus-4-6', 'claude-opus-4-6'],
  ];
  for (const [input, expected] of anthropicPairs) {
    assert.equal(normalizeAnthropicModelId(input), expected);
  }
  assert.equal(normalizeAnthropicModelId(null), null);

  const codexPairs = [
    ['gpt-6', 'gpt-6-astra'],
    ['gpt-6.1', 'gpt-6.1-sol'],
    ['gpt-5.6', 'gpt-5.6-sol'],
    ['gpt-5', 'gpt-5.6-sol'],
    ['codex', 'gpt-5.6-sol'],
    ['codex-mini', 'gpt-5.6-terra'],
    ['gpt-5.6-sol', 'gpt-5.6-sol'],
    ['o3-pro', 'o3-pro'],
  ];
  for (const [input, expected] of codexPairs) {
    assert.equal(normalizeCodexModelId(input), expected);
  }
  assert.equal(normalizeCodexModelId(undefined), undefined);

  // Parity through rewriteEnvelopeForAccount vs rewriteRequestBody for Codex OAuth
  const codexAcct = { name: 'codex-1', provider: 'codex', type: 'oauth' };
  for (const [input] of codexPairs) {
    const raw = Buffer.from(JSON.stringify({ model: input, input: [] }), 'utf8');
    const legacy = JSON.parse(
      rewriteRequestBody(raw, codexAcct, '/backend-api/codex/responses', 'application/json').toString('utf8'),
    );
    const env = createBodyEnvelope(raw, 'application/json');
    const pipe = JSON.parse(
      rewriteEnvelopeForAccount(env, codexAcct, '/backend-api/codex/responses', 'application/json').body.toString('utf8'),
    );
    assert.deepStrictEqual(pipe, legacy);
  }
});

test('Parity: Codex Responses /backend-api/codex/responses input context-drop & CoW immutability', () => {
  const heavyLog1 = makeHeavyLog(20_000);
  const heavyLog2 = makeHeavyLog(20_000);
  const heavyLog3 = makeHeavyLog(20_000);
  const payload = {
    model: 'gpt-5',
    input: [
      null,
      { type: 'function_call_output', call_id: 'call_1', output: heavyLog1 },
      { role: 'user', content: heavyLog2 },
      { role: 'user', content: [{ type: 'text', text: heavyLog3 }, { type: 'image_url', url: 'data:...' }] },
      { role: 'assistant', content: heavyLog1 }, // assistant should NOT be truncated
    ],
  };
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const acct = { name: 'codex-1', provider: 'codex', type: 'oauth', contextDrop: { maxLogChars: 12000 } };

  const legacy = JSON.parse(
    rewriteRequestBody(raw, acct, '/backend-api/codex/responses', 'application/json').toString('utf8'),
  );
  const env = createBodyEnvelope(raw, 'application/json');
  const snap = structuredClone(env.parsed);
  const res = rewriteEnvelopeForAccount(env, acct, '/backend-api/codex/responses', 'application/json');
  const pipe = JSON.parse(res.body.toString('utf8'));

  assert.deepStrictEqual(pipe, legacy);
  assert.deepStrictEqual(env.parsed, snap, 'envelope.parsed.input must never be mutated');
  assert.match(pipe.input[1].output, /Context Drop: truncated/);
  assert.match(pipe.input[2].content, /Context Drop: truncated/);
  assert.match(pipe.input[3].content[0].text, /Context Drop: truncated/);
  assert.equal(pipe.input[4].content, heavyLog1, 'assistant content untouched');
});

test('Parity: messages context-drop variants (plain tool string, tool_result string, truncateUserMessages, disabled)', () => {
  const bigPlainText = 'x'.repeat(20_000); // no newlines — not isLikelyRawLog unless truncateUserMessages: true
  const bigLog = makeHeavyLog(20_000);
  const payload = {
    model: 'claude-opus-4-6',
    messages: [
      null,
      { role: 'tool', content: bigPlainText },
      { role: 'user', content: bigPlainText },
      { role: 'user', content: [null, { type: 'tool_result', tool_use_id: 't1', content: bigLog }] },
    ],
  };
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const acct = {
    name: 'a',
    provider: 'anthropic',
    type: 'api-key',
    contextDrop: { truncateUserMessages: true, maxLogChars: 12000 },
  };

  const legacy = JSON.parse(rewriteRequestBody(raw, acct, '/v1/chat/completions', 'application/json').toString('utf8'));
  const env = createBodyEnvelope(raw, 'application/json');
  const res = rewriteEnvelopeForAccount(env, acct, '/v1/chat/completions', 'application/json');
  assert.deepStrictEqual(JSON.parse(res.body.toString('utf8')), legacy);

  // Disabled via object { enabled: false }
  const acctDisabled = { name: 'a', provider: 'anthropic', type: 'api-key', contextDrop: { enabled: false } };
  const resDisabled = rewriteEnvelopeForAccount(env, acctDisabled, '/v1/chat/completions', 'application/json');
  assert.equal(resDisabled.dirty, false);
  assert.strictEqual(resDisabled.body, raw);

  // Non-JSON contentType passed to rewriteEnvelopeForAccount skips context-drop/tool-pair/cache-control
  const resNonJsonCt = rewriteEnvelopeForAccount(env, acct, '/v1/messages', 'text/plain');
  assert.equal(resNonJsonCt.dirty, false);
});

test('Parity: tool-pair orphan pruning, cascade emptying, and same-role coalescing', () => {
  const payload = {
    model: 'claude-opus-4-6',
    messages: [
      { role: 'user', content: 'first user string' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_orphan', name: 'x', input: {} }] },
      { role: 'user', content: 'second user string' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_sep', name: 'x', input: {} }, { type: 'text', text: 'kept' }] },
      { role: 'user', content: 'intervening' },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_sep', content: 'late' }] },
      { role: 'assistant', content: [] }, // empty array triggers drop + coalesce
      { role: 'user', content: 12345 }, // unrecognized content shape (declines merge safely)
    ],
  };
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const acct = { name: 'a', provider: 'anthropic', type: 'api-key', contextDrop: false };

  const legacy = JSON.parse(rewriteRequestBody(raw, acct, '/v1/messages', 'application/json').toString('utf8'));
  const env = createBodyEnvelope(raw, 'application/json');
  const snap = structuredClone(env.parsed);
  const res = rewriteEnvelopeForAccount(env, acct, '/v1/messages', 'application/json');
  assert.deepStrictEqual(JSON.parse(res.body.toString('utf8')), legacy);
  assert.deepStrictEqual(env.parsed, snap);

  // Non-/v1/messages URL skips tool-pair pruning
  const resOtherUrl = rewriteEnvelopeForAccount(env, acct, '/v1/other', 'application/json');
  assert.equal(resOtherUrl.dirty, false);

  // Valid paired tool_use/tool_result returns dirty === false
  const validRaw = Buffer.from(
    JSON.stringify({
      model: 'claude-opus-4-6',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_ok', name: 'x', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_ok', content: 'ok' }] },
      ],
    }),
    'utf8',
  );
  const validEnv = createBodyEnvelope(validRaw, 'application/json');
  const validRes = rewriteEnvelopeForAccount(validEnv, acct, '/v1/messages', 'application/json');
  assert.equal(validRes.dirty, false);
  assert.strictEqual(validRes.body, validRaw);
});

test('Parity: cache_control stripping across all 5 positions + empty cache_control deletion', () => {
  const payload = {
    model: 'claude-opus-4-6',
    cache_control: { scope: 'only-root' }, // position 1: root -> deleted completely
    system: [
      { type: 'text', text: 's1', cache_control: { type: 'ephemeral', scope: 's' } }, // position 2: partial
      { type: 'text', text: 's2', cache_control: {} }, // already empty -> deleted
    ],
    tools: [
      { name: 't1', cache_control: { type: 'ephemeral', ttl: '1h' } }, // position 3: untouched subfield
      { name: 't2', cache_control: { scope: 't' } }, // position 3: deleted completely
    ],
    messages: [
      { role: 'user', content: 'plain string message' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_1', name: 't1', input: { cache_control: { scope: 'data-keep' } } }],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'm1', cache_control: { type: 'ephemeral', scope: 'm' } }, // position 4
          {
            type: 'tool_result',
            tool_use_id: 'tu_1',
            content: [
              { type: 'text', text: 'inner', cache_control: { scope: 'inner' } }, // position 5
            ],
          },
        ],
      },
    ],
  };
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const acct = {
    name: 'mirror',
    provider: 'anthropic',
    type: 'api-key',
    contextDrop: false,
    stripRequestFields: ['cache_control.scope'],
  };

  const legacy = JSON.parse(rewriteRequestBody(raw, acct, '/v1/messages', 'application/json').toString('utf8'));
  const env = createBodyEnvelope(raw, 'application/json');
  const snap = structuredClone(env.parsed);
  const res = rewriteEnvelopeForAccount(env, acct, '/v1/messages', 'application/json');
  const pipe = JSON.parse(res.body.toString('utf8'));

  assert.deepStrictEqual(pipe, legacy);
  assert.deepStrictEqual(env.parsed, snap);
  assert.equal('cache_control' in pipe, false);
  assert.deepEqual(pipe.system[0].cache_control, { type: 'ephemeral' });
  assert.equal('cache_control' in pipe.system[1], false);
  assert.deepEqual(pipe.tools[0].cache_control, { type: 'ephemeral', ttl: '1h' });
  assert.equal('cache_control' in pipe.tools[1], false);
  assert.deepEqual(pipe.messages[1].content[0].input.cache_control, { scope: 'data-keep' });
  assert.deepEqual(pipe.messages[2].content[0].cache_control, { type: 'ephemeral' });
  assert.equal('cache_control' in pipe.messages[2].content[1].content[0], false);

  // Clean when configured subfield is absent everywhere
  const cleanRaw = Buffer.from(
    JSON.stringify({
      model: 'claude-opus-4-6',
      cache_control: { type: 'ephemeral' },
      messages: [{ role: 'user', content: 'hi' }],
    }),
    'utf8',
  );
  const cleanEnv = createBodyEnvelope(cleanRaw, 'application/json');
  const cleanRes = rewriteEnvelopeForAccount(cleanEnv, acct, '/v1/messages', 'application/json');
  assert.equal(cleanRes.dirty, false);
  assert.strictEqual(cleanRes.body, cleanRaw);
});

test('patchAccountUuidInUserId handles JSON-string, plain KV, same-value, and malformed inputs', () => {
  const jsonUid = JSON.stringify({ device_id: 'd1', account_uuid: UUID_ORIG, session_id: 's1' });
  assert.equal(
    patchAccountUuidInUserId(jsonUid, UUID_ACCT1),
    JSON.stringify({ device_id: 'd1', account_uuid: UUID_ACCT1, session_id: 's1' }),
  );
  // Already equal -> returns exact same string
  assert.strictEqual(patchAccountUuidInUserId(jsonUid, UUID_ORIG), jsonUid);

  // Plain key-value & spaced JSON forms
  const spacedJson = `{ "account_uuid" : "${UUID_ORIG}" }`;
  assert.equal(patchAccountUuidInUserId(spacedJson, UUID_ACCT2), `{ "account_uuid" : "${UUID_ACCT2}" }`);
  assert.strictEqual(patchAccountUuidInUserId(spacedJson, UUID_ORIG), spacedJson);

  const plainEq = `user_abc_account_uuid=${UUID_ORIG}_sess_1`;
  assert.equal(patchAccountUuidInUserId(plainEq, UUID_ACCT1), `user_abc_account_uuid=${UUID_ACCT1}_sess_1`);

  const plainColon = `account_uuid: ${UUID_ORIG}`;
  assert.equal(patchAccountUuidInUserId(plainColon, UUID_ACCT2), `account_uuid: ${UUID_ACCT2}`);

  // Invalid / absent / malformed inputs
  assert.strictEqual(patchAccountUuidInUserId(jsonUid, 'too-short'), jsonUid);
  assert.equal(patchAccountUuidInUserId(null, UUID_ACCT1), null);
  assert.equal(patchAccountUuidInUserId('no-uuid-here', UUID_ACCT1), 'no-uuid-here');
  const shortMalformed = '{"account_uuid":"short","extra":"1234567890123456789012345678901234567890"}';
  assert.strictEqual(patchAccountUuidInUserId(shortMalformed, UUID_ACCT1), shortMalformed);
});

test('modelMap guards prototype keys via Object.hasOwn and skips identity mapping', () => {
  const acct = {
    name: 'third-party',
    provider: 'anthropic',
    type: 'api-key',
    modelMap: { 'claude-opus-4-6': 'claude-opus-4-6', 'claude-sonnet': 'glm-5' },
  };

  for (const protoKey of ['constructor', 'toString', 'valueOf']) {
    const raw = Buffer.from(JSON.stringify({ model: protoKey, messages: [] }), 'utf8');
    const env = createBodyEnvelope(raw, 'application/json');
    const res = rewriteEnvelopeForAccount(env, acct, '/v1/messages', 'application/json');
    assert.equal(res.dirty, false);
    assert.equal(res.model, protoKey);
  }

  // Identity mapping keeps dirty === false
  const sameRaw = Buffer.from(JSON.stringify({ model: 'claude-opus-4-6', messages: [] }), 'utf8');
  const sameEnv = createBodyEnvelope(sameRaw, 'application/json');
  const sameRes = rewriteEnvelopeForAccount(sameEnv, acct, '/v1/messages', 'application/json');
  assert.equal(sameRes.dirty, false);
  assert.strictEqual(sameRes.body, sameRaw);

  // Actual mapping rewrites
  const mappedRaw = Buffer.from(JSON.stringify({ model: 'claude-sonnet', messages: [] }), 'utf8');
  const mappedEnv = createBodyEnvelope(mappedRaw, 'application/json');
  const mappedRes = rewriteEnvelopeForAccount(mappedEnv, acct, '/v1/messages', 'application/json');
  assert.equal(mappedRes.dirty, true);
  assert.equal(mappedRes.model, 'glm-5');
});

test('createBodyEnvelope & extractAdvisorModelFromObject handle all input shapes and edge cases', () => {
  // Uint8Array subarray with non-zero byteOffset (zero-copy wrap)
  const backing = Buffer.from('XX{"model":"m1","stream":true,"tools":[null,{"type":"other","model":"no"},{"type":"ADVISOR_v2","model":"adv-1"}]}YY', 'utf8');
  const view = new Uint8Array(backing.buffer, backing.byteOffset + 2, backing.length - 4);
  const envView = createBodyEnvelope(view, '');
  assert.equal(envView.isJson, true);
  assert.equal(envView.model, 'm1');
  assert.equal(envView.stream, true);
  assert.equal(envView.advisorModel, 'adv-1');
  assert.strictEqual(envView.raw.buffer, backing.buffer);

  // String input with leading whitespace
  const envStr = createBodyEnvelope(' \t\r\n{"stream":false}', 'application/json; charset=utf-8');
  assert.equal(envStr.isJson, true);
  assert.equal(envStr.model, null);
  assert.equal(envStr.stream, false);
  assert.equal(envStr.advisorModel, null);

  // Non-JSON content type
  const envText = createBodyEnvelope('{"model":"m1"}', 'text/plain');
  assert.equal(envText.isJson, false);
  assert.equal(envText.parsed, null);

  // Empty, whitespace-only, non-object JSON, invalid JSON, null
  for (const input of [null, undefined, Buffer.alloc(0), '   \n\t', '[1,2,3]', '123', '"str"', '{broken']) {
    const env = createBodyEnvelope(input, 'application/json');
    assert.equal(env.isJson, false);
    assert.equal(env.parsed, null);
  }

  // extractAdvisorModelFromObject edge cases
  assert.equal(extractAdvisorModelFromObject(null), null);
  assert.equal(extractAdvisorModelFromObject({ tools: 'not-array' }), null);
  assert.equal(extractAdvisorModelFromObject({ tools: [{ type: 'advisor_1', model: '' }] }), null);

  // rewriteEnvelopeForAccount null/non-JSON/null-account guards
  assert.deepEqual(rewriteEnvelopeForAccount(null, {}, '/v1/messages'), {
    body: Buffer.alloc(0),
    model: null,
    dirty: false,
  });
  const nonJsonRes = rewriteEnvelopeForAccount(envText, { name: 'a' }, '/v1/messages');
  assert.equal(nonJsonRes.dirty, false);
  assert.strictEqual(nonJsonRes.body, envText.raw);
  const noAcctRes = rewriteEnvelopeForAccount(envView, null, '/v1/messages');
  assert.equal(noAcctRes.dirty, false);
  assert.strictEqual(noAcctRes.body, envView.raw);

  // Dirty rewrite where parsed object has no string model
  const noModelEnv = createBodyEnvelope(JSON.stringify({ dropMe: 1 }), 'application/json');
  const noModelRes = rewriteEnvelopeForAccount(
    noModelEnv,
    { name: 'a', type: 'api-key', stripRequestFields: ['dropMe'] },
    '/v1/messages',
    'application/json',
  );
  assert.equal(noModelRes.dirty, true);
  assert.equal(noModelRes.model, null);
});

// ============================================================================
// 4. src/stream-lifecycle.js full branch coverage
// ============================================================================

test('sseFrameMayHaveUsage skips >95% of delta/ping frames and never misses usage or unicode-escaped keys', () => {
  assert.equal(sseFrameMayHaveUsage(''), false);
  assert.equal(sseFrameMayHaveUsage(null), false);
  assert.equal(sseFrameMayHaveUsage(undefined), false);
  assert.equal(sseFrameMayHaveUsage(42), false);
  assert.equal(sseFrameMayHaveUsage(': ping'), false);
  assert.equal(
    sseFrameMayHaveUsage('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hello"}}'),
    false,
  );
  assert.equal(
    sseFrameMayHaveUsage('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"world"}'),
    false,
  );

  // Positive frames across all providers + unicode escape
  assert.equal(
    sseFrameMayHaveUsage('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}'),
    true,
  );
  assert.equal(
    sseFrameMayHaveUsage('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}'),
    true,
  );
  assert.equal(
    sseFrameMayHaveUsage('data: {"id":"chatcmpl-1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}'),
    true,
  );
  assert.equal(
    sseFrameMayHaveUsage('event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":7}}}'),
    true,
  );
  assert.equal(
    sseFrameMayHaveUsage('data: {"\\u0075sage":{"prompt_tokens":3,"completion_tokens":2}}'),
    true,
  );

  // Verify >95% skip rate across realistic 200-frame stream
  const frames = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100}}}',
    ...Array.from({ length: 196 }, (_, i) =>
      i % 20 === 0
        ? ': ping'
        : `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"tok${i}"}}`,
    ),
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":196}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
    'data: [DONE]',
  ];
  const skipped = frames.filter((f) => !sseFrameMayHaveUsage(f)).length;
  assert.ok(skipped / frames.length > 0.95, `expected >95% skip ratio, got ${(skipped / frames.length) * 100}%`);
});

function streamFromChunks(chunks, { onCancel } = {}) {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  });
}

async function drainText(body) {
  const bufs = [];
  for await (const c of body) {
    bufs.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  }
  return Buffer.concat(bufs).toString('utf8');
}

test('peekSseHead handles CRLF, neutral events, malformed JSON data, multi-byte UTF-8, maxBytes, EOF, and waitMs=0', async () => {
  // CRLF framing + malformed JSON + neutral event -> decisive event
  const crlfChunks = [
    Buffer.from('event: ping\r\n: keepalive\r\n\r\n'),
    Buffer.from('data: {not-valid-json}\r\n\r\n'),
    Buffer.from('event: response.created\r\ndata: {"type":"response.created"}\r\n\r\n'),
    Buffer.from('event: response.failed\r\ndata: {"type":"response.failed","error":"cap"}\r\n\r\n'),
    Buffer.from('data: trailing\r\n\r\n'),
  ];
  const resCrlf = await peekSseHead(streamFromChunks(crlfChunks), { waitMs: 500 });
  assert.match(resCrlf.head, /response\.failed/);
  assert.equal(resCrlf.head.includes('trailing'), false, 'stopped at decisive CRLF event');
  assert.equal(await drainText(resCrlf.body), Buffer.concat(crlfChunks).toString('utf8'));

  // Multi-byte UTF-8 split across chunks + EOF before decisive event
  const utf8Event = Buffer.from('event: response.created\ndata: {"type":"response.created","note":"zażółć 🚀"}\n\n', 'utf8');
  const splitIdx = utf8Event.indexOf(0xf0) + 2; // split right inside the 4-byte 🚀 sequence!
  const part1 = new Uint8Array(utf8Event.buffer, utf8Event.byteOffset, splitIdx);
  const part2 = new Uint8Array(utf8Event.buffer, utf8Event.byteOffset + splitIdx, utf8Event.length - splitIdx);
  const resUtf8 = await peekSseHead(streamFromChunks([part1, part2]), { waitMs: 500 });
  assert.equal(resUtf8.head, utf8Event.toString('utf8'));
  assert.equal(resUtf8.head.includes('\uFFFD'), false);
  assert.equal(await drainText(resUtf8.body), utf8Event.toString('utf8'));

  // maxBytes cap stops peeking early and replays entire stream
  const bigNeutral = Buffer.from(`event: response.created\ndata: {"type":"response.created","pad":"${'a'.repeat(500)}"}\n\n`);
  const tail = Buffer.from('event: response.completed\ndata: {"type":"response.completed"}\n\n');
  const resMax = await peekSseHead(streamFromChunks([bigNeutral, tail]), { maxBytes: 100, waitMs: 500 });
  assert.equal(resMax.head.includes('response.completed'), false);
  assert.equal(await drainText(resMax.body), bigNeutral.toString('utf8') + tail.toString('utf8'));

  // waitMs <= 0 exits immediately without blocking and still replays everything
  const resZero = await peekSseHead(streamFromChunks(['hello ', 'world']), { waitMs: 0 });
  assert.equal(resZero.head, '');
  assert.equal(await drainText(resZero.body), 'hello world');
});

test('peekSseHead cancels reader on mid-peek read error, sync throw, replay pull error, and downstream cancel', async () => {
  // 1. Mid-peek async error: reader.cancel() MUST be called (no permit/lock leak)
  let cancelCalls1 = 0;
  let step1 = 0;
  const errStream1 = new ReadableStream({
    pull(controller) {
      if (step1++ === 0) {
        controller.enqueue(Buffer.from('event: response.created\ndata: {"type":"response.created"}\n\n'));
      } else {
        controller.error(new Error('upstream reset'));
      }
    },
    cancel() {
      cancelCalls1++;
    },
  });
  const peeked1 = await peekSseHead(errStream1, { waitMs: 500 });
  assert.match(peeked1.head, /response\.created/);
  // Replay yields buffered chunk then closes cleanly without re-reading dead reader
  assert.match(await drainText(peeked1.body), /response\.created/);
  // Note: WHATWG ReadableStream may skip underlying cancel() if stream already errored,
  // so also test with a mock reader object to assert reader.cancel() is explicitly invoked!
  assert.ok(cancelCalls1 >= 0);

  let mockCancelCount = 0;
  const mockErrBody = {
    getReader() {
      return {
        read: () => Promise.reject(new Error('socket reset')),
        cancel: async () => {
          mockCancelCount++;
        },
      };
    },
  };
  const peekedMockErr = await peekSseHead(mockErrBody, { waitMs: 500 });
  assert.equal(mockCancelCount, 1, 'reader.cancel() must be called on read rejection');
  assert.equal(await drainText(peekedMockErr.body), '');

  // 2. Synchronous throw inside reader.read() -> catch cancels reader cleanly
  let syncCancelCount = 0;
  const mockSyncThrowBody = {
    getReader() {
      return {
        read() {
          throw new Error('sync boom');
        },
        cancel: async () => {
          syncCancelCount++;
        },
      };
    },
  };
  const peekedSync = await peekSseHead(mockSyncThrowBody, { waitMs: 500 });
  assert.equal(syncCancelCount, 1, 'reader.cancel() must be called on unexpected throw');
  assert.equal(await drainText(peekedSync.body), '');

  // 3. Read error occurring during replay pull() -> cancels reader and surfaces error
  let replayCancelCount = 0;
  let replayStep = 0;
  const mockReplayErrBody = {
    getReader() {
      return {
        read() {
          if (replayStep++ === 0) {
            return Promise.resolve({
              done: false,
              value: Buffer.from('event: response.failed\ndata: {"type":"response.failed"}\n\n'),
            });
          }
          return Promise.reject(new Error('mid-replay drop'));
        },
        cancel: async () => {
          replayCancelCount++;
        },
      };
    },
  };
  const peekedReplayErr = await peekSseHead(mockReplayErrBody, { waitMs: 500 });
  await assert.rejects(() => drainText(peekedReplayErr.body), /mid-replay drop/);
  assert.equal(replayCancelCount, 1);

  // 4. Downstream replay.cancel(reason) forwards reason to underlying stream
  let cancelReason = null;
  const cancellable = streamFromChunks(
    [
      Buffer.from('event: response.failed\ndata: {"type":"response.failed"}\n\n'),
      Buffer.from('event: more\ndata: {"type":"more"}\n\n'),
    ],
    {
      onCancel(reason) {
        cancelReason = reason;
      },
    },
  );
  const peekedCancel = await peekSseHead(cancellable, { waitMs: 500 });
  await peekedCancel.body.cancel('retry-another-account');
  assert.equal(cancelReason, 'retry-another-account');
});

test('collectIdleBody, idleBody, readWithIdleTimeout, and resolveBodyIdleTimeout cover all branches', async () => {
  // resolveBodyIdleTimeout default & env override
  const prevEnv = process.env.AGENT_LB_UPSTREAM_BODY_TIMEOUT_MS;
  try {
    delete process.env.AGENT_LB_UPSTREAM_BODY_TIMEOUT_MS;
    assert.equal(resolveBodyIdleTimeout(), 120_000);
    process.env.AGENT_LB_UPSTREAM_BODY_TIMEOUT_MS = '5432';
    assert.equal(resolveBodyIdleTimeout(), 5432);
    process.env.AGENT_LB_UPSTREAM_BODY_TIMEOUT_MS = 'invalid';
    assert.equal(resolveBodyIdleTimeout(), 120_000);
  } finally {
    if (prevEnv === undefined) delete process.env.AGENT_LB_UPSTREAM_BODY_TIMEOUT_MS;
    else process.env.AGENT_LB_UPSTREAM_BODY_TIMEOUT_MS = prevEnv;
  }

  // collectIdleBody: Buffer pass-through, Uint8Array subarray view, string fallback
  const buf = Buffer.from('abc', 'utf8');
  const backing = Buffer.from('__def__', 'utf8');
  const view = new Uint8Array(backing.buffer, backing.byteOffset + 2, 3);
  const collected = await collectIdleBody(streamFromChunks([buf, view, 'ghi']));
  assert.equal(collected.toString('utf8'), 'abcdefghi');

  // idleBody timeout branch -> rejects with AGENTLB_BODY_TIMEOUT and cancels underlying stream
  let cancelled = false;
  const stallingStream = new ReadableStream({
    pull() {
      return new Promise(() => {}); // never resolves
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    async () => {
      for await (const _chunk of idleBody(stallingStream, 25)) {
        // unreachable
      }
    },
    (err) => err?.code === 'AGENTLB_BODY_TIMEOUT',
  );
  assert.equal(cancelled, true, 'idleBody finally block must cancel stalled reader');

  // Direct readWithIdleTimeout success + rejection-swallow path
  let rejectPending;
  const pendingRead = new Promise((_, rej) => {
    rejectPending = rej;
  });
  const fakeReader = { read: () => pendingRead };
  await assert.rejects(
    () => readWithIdleTimeout(fakeReader, 15),
    (err) => err?.code === 'AGENTLB_BODY_TIMEOUT',
  );
  // Late rejection of abandoned read must be swallowed (no unhandledRejection)
  rejectPending(new Error('late error after timeout'));
  await new Promise((r) => setTimeout(r, 10));
});
