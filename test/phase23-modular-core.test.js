import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as serverMod from '../src/server.js';
import * as accountMgrMod from '../src/account-manager.js';
import * as upstreamErrors from '../src/upstream-errors.js';
import * as requestRewrite from '../src/request-rewrite.js';
import * as requestOrigin from '../src/request-origin.js';
import * as accountUsage from '../src/account-usage.js';
import { inlineSetupCommon, resolveSetupAssetCandidates } from '../src/setup-assets.js';

const require = createRequire(import.meta.url);
const setupCommonJs = require('../setup/lib/common.js');

describe('Phase 23 MOD-01: Extracted ESM modules & re-export parity', () => {
  it('re-exports every extracted symbol from src/server.js and src/account-manager.js identically', () => {
    for (const key of [
      'isOAuthIdentityVerificationRequired',
      'isOAuthEntitlementDenied',
      'codexUsageLimit',
      'isModelCapacityError',
      'isTransientUpstreamError',
      'exhaustedMessage',
    ]) {
      assert.strictEqual(serverMod[key], upstreamErrors[key], `server.js must re-export ${key}`);
    }

    for (const key of [
      'extractPromptSummary',
      'clientSessionId',
      'parseSSEUsage',
      'normalizeAnthropicModelForOAuth',
      'ensureAnthropicBillingHeader',
      'rewriteRequestBody',
      'stripBodyFields',
      'rewriteModel',
      'normalizeCodexModelForOAuth',
    ]) {
      assert.strictEqual(serverMod[key], requestRewrite[key], `server.js must re-export ${key}`);
    }

    for (const key of [
      'hasDotSegment',
      'isSameOriginControlRequest',
      'isLocalHostHeader',
      'resolveSetupOrigin',
    ]) {
      assert.strictEqual(serverMod[key], requestOrigin[key], `server.js must re-export ${key}`);
    }

    for (const key of [
      'distributionMode',
      'DEFAULT_SWITCH_THRESHOLD',
      'MAX_SESSIONS_PER_ACCOUNT',
      'MAX_RECENT_USAGE_PER_ACCOUNT',
      'MAX_MODELS_PER_ACCOUNT',
      'MAX_CLIENTS_PER_ACCOUNT',
      'MAX_ROUTE_CURSORS',
      'MAX_ROLLOVER_LOG_KEYS',
      'OVERFLOW_KEY',
    ]) {
      assert.strictEqual(accountMgrMod[key], accountUsage[key], `account-manager.js must re-export ${key}`);
    }
  });

  it('validates extracted helpers in upstream-errors, request-rewrite, request-origin, and account-usage', () => {
    // upstream-errors
    assert.equal(upstreamErrors.isOAuthIdentityVerificationRequired('{"error":{"message":"Identity verification is required to continue"}}'), true);
    assert.equal(upstreamErrors.isOAuthEntitlementDenied('{"error":{"details":{"error_code":"oauth_not_allowed_for_organization"}}}'), true);
    assert.deepEqual(upstreamErrors.codexUsageLimit({ error: { type: 'usage_limit_reached', resets_in_seconds: 120 } }), { resetSeconds: 120 });
    assert.equal(upstreamErrors.isModelCapacityError({ error: { message: 'Selected model is at capacity' } }), true);
    assert.equal(upstreamErrors.isTransientUpstreamError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
    assert.equal(upstreamErrors.computeRetryAfter([{ quota: {} }]), 60);

    // request-rewrite
    assert.equal(
      requestRewrite.extractPromptSummary({ messages: [{ role: 'user', content: '  Hello\n  world  ' }] }),
      'Hello world',
    );
    assert.equal(requestRewrite.clientSessionId({ 'x-session-id': 'sess_123.ok' }), 'sess_123.ok');
    assert.equal(requestRewrite.clientSessionId({ 'x-session-id': 'bad\nheader' }), null);
    const normClaude = JSON.parse(requestRewrite.normalizeAnthropicModelForOAuth(Buffer.from('{"model":"claude-3-5-sonnet-latest"}')).toString());
    assert.equal(normClaude.model, 'claude-sonnet-4-6');
    const normCodex = JSON.parse(requestRewrite.normalizeCodexModelForOAuth(Buffer.from('{"model":"gpt-5"}')).toString());
    assert.equal(normCodex.model, 'gpt-5.6-sol');
    const billed = JSON.parse(requestRewrite.ensureAnthropicBillingHeader(Buffer.from('{"messages":[{"role":"user","content":"hi"}]}')).toString());
    assert.ok(billed.system[0].text.includes('x-anthropic-billing-header'));
    const stripped = JSON.parse(requestRewrite.stripBodyFields(Buffer.from('{"a":1,"b":2}'), ['a']).toString());
    assert.deepEqual(stripped, { b: 2 });
    const rewritten = JSON.parse(requestRewrite.rewriteModel(Buffer.from('{"model":"fast"}'), { fast: 'claude-haiku-4-5-20251001' }).toString());
    assert.equal(rewritten.model, 'claude-haiku-4-5-20251001');

    // request-origin
    assert.equal(requestOrigin.hasDotSegment('/v1/%2e%2e/secret'), true);
    assert.equal(requestOrigin.hasDotSegment('/v1/messages'), false);
    assert.equal(requestOrigin.isSameOriginControlRequest({ headers: { 'sec-fetch-site': 'cross-site' } }), false);
    assert.equal(requestOrigin.hostnameOf('[::1]:3456'), '::1');
    assert.equal(requestOrigin.isValidHostPort('proxy.example.com:8443'), true);
    assert.equal(requestOrigin.isValidHostPort('bad/host'), false);

    // account-usage
    assert.equal(accountUsage.distributionMode('adaptive'), 'adaptive');
    assert.equal(accountUsage.distributionMode(false), 'off');
    assert.equal(accountUsage.resetHeaderMs('1700000000'), 1700000000000);
    assert.equal(accountUsage.resetTimestamp('2026-12-04T00:00:00Z'), '2026-12-04T00:00:00Z');
    assert.equal(accountUsage.safeMapKey('__proto__'), accountUsage.OVERFLOW_KEY);
    const ring = new accountUsage.FixedRecentRing(2);
    ring.pushFront({ id: 1 });
    ring.pushFront({ id: 2 });
    ring.pushFront({ id: 3 });
    assert.deepEqual(ring.toArrayNewestFirst(), [{ id: 3 }, { id: 2 }]);

    const acct = {};
    const usage = accountUsage.makeUsageObject(acct);
    accountUsage.addBoundedUsageBucket(
      usage.byModel,
      'claude-sonnet-4-6',
      1,
      { requests: 1, inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 30 },
      '2026-12-04T00:00:00Z',
    );
    accountUsage.addBoundedUsageBucket(
      usage.byModel,
      'gpt-5.6-sol',
      1,
      { requests: 1, inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 10 },
      '2026-12-04T00:00:01Z',
    );
    assert.ok(usage.byModel[accountUsage.OVERFLOW_KEY]);
    const snap = accountUsage.copyUsage(usage, { compact: true });
    assert.equal(snap.bySession, undefined);
  });

  it('passes static @ts-check and tsconfig.checkjs.json verification script', () => {
    const out = execFileSync(process.execPath, ['scripts/check-js-types.mjs'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.match(out, /\[typecheck\]/);
  });
});

describe('Phase 23 MOD-02: Shared cross-platform setup installer core', () => {
  it('validates setup/lib/common.js helpers and bash syntax of shared shell installers', async () => {
    assert.equal(setupCommonJs.normalizeServerUrl('https://lb.example.com///'), 'https://lb.example.com');
    assert.equal(setupCommonJs.isUnsetServerUrl('__AGENT_LB_URL__'), true);
    assert.equal(setupCommonJs.isValidServerUrl('https://lb.example.com:8443'), true);
    assert.equal(setupCommonJs.isValidServerUrl('https://user:pass@lb.example.com'), false);
    assert.equal(setupCommonJs.hasInvalidKeyChars('tc-ok-key'), false);
    assert.equal(setupCommonJs.hasInvalidKeyChars('tc-bad\nkey'), true);

    const tmp = await mkdtemp(join(tmpdir(), 'agentlb-mod02-common-'));
    try {
      const target = join(tmp, 'secret.json');
      setupCommonJs.writeFileAtomicSecure(target, '{"ok":true}\n', 0o600);
      const bak = setupCommonJs.backupFileSecure(target, 'test');
      assert.equal(bak, `${target}.bak-test`);
      if (process.platform !== 'win32') {
        const st = await stat(bak);
        assert.equal(st.mode & 0o077, 0, 'backup file must be private 0600');
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }

    for (const rel of [
      'setup/lib/common.sh',
      'setup/claw-setup.sh',
      'setup/opencode-setup.sh',
      'setup/hermes-setup.sh',
      'setup/jcode-setup.sh',
      'setup/orca-setup.sh',
      'setup/t3code-setup.sh',
      'setup/termux-setup.sh',
    ]) {
      const res = spawnSync('bash', ['-n', rel], { cwd: process.cwd(), encoding: 'utf8' });
      assert.equal(res.status, 0, `bash -n failed for ${rel}: ${res.stderr}`);
    }

    assert.deepEqual(resolveSetupAssetCandidates('claw-setup', 'sh'), {
      ext: 'sh',
      possibleNames: ['claw-setup.sh', 'openclaw-setup.sh'],
    });
    const untouched = await inlineSetupCommon('plain text', 'md', join(process.cwd(), 'setup'));
    assert.equal(untouched, 'plain text');
  });

  it('inlines setup/lib/common.{sh,js,ps1} when served over HTTP so piped execution is 100% standalone', async () => {
    const config = {
      proxy: { apiKey: 'tc-setup-inline-test', upstream: 'http://127.0.0.1:1' },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      accounts: [],
    };
    const am = new accountMgrMod.AccountManager([]);
    const server = serverMod.createProxyServer(am, config);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const fetchText = (urlPath) =>
      new Promise((resolve, reject) => {
        http.get(`${base}${urlPath}`, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        }).on('error', reject);
      });

    try {
      // 1. Bash script served over HTTP is self-contained and executes cleanly when piped via stdin
      const clawRes = await fetchText('/claw-setup.sh');
      assert.equal(clawRes.status, 200);
      assert.ok(!clawRes.text.includes('__AGENTLB_COMMON_SH_BEGIN__'), 'HTTP claw-setup.sh must inline common.sh');
      assert.ok(clawRes.text.includes('agentlb_require_url()'), 'inlined common.sh must define agentlb_require_url');
      assert.ok(clawRes.text.includes(base), 'origin must be baked into claw-setup.sh');

      const fakeHome = await mkdtemp(join(tmpdir(), 'agentlb-standalone-claw-'));
      try {
        const pipeRun = spawnSync('bash', ['-s', '--', '--key', 'tc-piped-key-123'], {
          cwd: fakeHome,
          env: { PATH: process.env.PATH, HOME: fakeHome },
          input: clawRes.text,
          encoding: 'utf8',
          timeout: 10_000,
        });
        assert.equal(pipeRun.status, 0, `standalone piped claw-setup.sh failed: ${pipeRun.stderr}`);
        const written = JSON.parse(await readFile(join(fakeHome, '.openclaw', 'openclaw.json'), 'utf8'));
        assert.equal(written.models.providers.agentlb.baseUrl, `${base}/v1`);
        assert.equal(written.models.providers.agentlb.apiKey, 'tc-piped-key-123');
      } finally {
        await rm(fakeHome, { recursive: true, force: true });
      }

      // 2. Node.js installer served over HTTP inlines common.js and runs via stdin without repo files
      const codexJsRes = await fetchText('/codexlb-setup.js');
      assert.equal(codexJsRes.status, 200);
      assert.ok(!codexJsRes.text.includes('__AGENTLB_COMMON_JS_BEGIN__'), 'HTTP codexlb-setup.js must inline common.js');
      assert.ok(!codexJsRes.text.includes("require('./lib/common.js')"), 'HTTP codexlb-setup.js must not require local common.js');
      const nodeRun = spawnSync(process.execPath, ['-', '--help'], {
        cwd: tmpdir(),
        input: codexJsRes.text,
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.equal(nodeRun.status, 0, `standalone piped codexlb-setup.js --help failed: ${nodeRun.stderr}`);
      assert.ok(nodeRun.stdout.includes(base), 'codexlb-setup.js --help should show baked origin');

      // 3. PowerShell installer served over HTTP inlines common.ps1 after param() without BOM
      const ps1Res = await fetchText('/codexlb-setup.ps1');
      assert.equal(ps1Res.status, 200);
      assert.ok(!ps1Res.text.startsWith('\uFEFF'), 'no UTF-8 BOM');
      assert.ok(!ps1Res.text.includes('__AGENTLB_COMMON_PS1_BEGIN__'), 'HTTP codexlb-setup.ps1 must inline common.ps1');
      assert.ok(ps1Res.text.includes('function Resolve-AgentLbUrl'), 'inlined common.ps1 must define Resolve-AgentLbUrl');
      assert.ok(ps1Res.text.indexOf('param(') < ps1Res.text.indexOf('function Resolve-AgentLbUrl'), 'param() must remain before inlined functions');
    } finally {
      server.healthChecker?.stop();
      server.alertNotifier?.stop();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
