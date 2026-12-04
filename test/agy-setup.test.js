import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createProxyServer } from '../src/server.js';
import { AccountManager } from '../src/account-manager.js';
import { renderDashboardHtml } from '../src/dashboard.js';

const AGY_MODELS = ['gemini-3.8-flash-high', 'gemini-3.8-flash-low'];

async function withProxy(fn) {
  const am = new AccountManager([], 0.98);
  const hooks = { agyModels: { list: async () => AGY_MODELS.map(id => ({ id, name: id })), resolveAlias: () => null } };
  // Temp AGY paths: never the real accounts file or ~/.config/agy-homes.
  const agyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-setup-test-'));
  const server = createProxyServer(am, { proxy: { apiKey: 'tc-test-admin' }, agy: { accountsPath: path.join(agyDir, 'agy.json') } }, hooks, null, null, null);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

describe('agybridge setup (real AGY runs locally, not through the proxy)', () => {
  it('serves agy-setup.sh without auth and never falls back to the generic installer', async () => {
    await withProxy(async (base) => {
      const res = await fetch(`${base}/agy-setup.sh`);
      assert.equal(res.status, 200);
      const body = await res.text();
      assert.ok(body.includes('agy-setup.sh — instalator agybridge'), 'returns the agybridge installer');
      assert.ok(!body.includes('agent-lb client setup script'), 'not the Claude/Codex installer');

      const alias = await fetch(`${base}/agybridge-setup.sh`);
      assert.equal(alias.status, 200);
      assert.ok((await alias.text()).includes('instalator agybridge'));
    });
  });

  it('advertises live Gemini models but keeps legacy aliases hidden', async () => {
    await withProxy(async (base) => {
      const res = await fetch(`${base}/v1/models`, { headers: { 'x-api-key': 'tc-test-admin' } });
      assert.equal(res.status, 200);
      const ids = (await res.json()).data.map(m => m.id);
      for (const id of AGY_MODELS) assert.ok(ids.includes(id), `${id} listed`);
      assert.ok(!ids.includes('agy') && !ids.includes('agy-fast'), 'legacy aliases stay hidden');
      assert.ok(!ids.some(id => id.startsWith('claude-')), 'no Claude models advertised without a Claude account');
    });
  });

  it('keeps AGY out of the agentlb provider in client installers', () => {
    const opencode = fs.readFileSync('setup/opencode-setup.sh', 'utf8');
    assert.ok(!/"agy(-fast)?":/.test(opencode), 'opencode agentlb provider has no agy models');

    const hermes = fs.readFileSync('setup/hermes-setup.sh', 'utf8');
    assert.ok(!hermes.includes('models.extend(["agy"'), 'python path: agy not in agentlb list');
    assert.ok(!hermes.includes("models.push('agy'"), 'node path: agy not in agentlb list');
    assert.ok(!hermes.includes('"agy-fast": {"name": "AGY Fast"'), 'native AGY providers are no longer added');
    assert.ok(hermes.includes('gemini-'), 'gemini models come from /v1/models');
  });

  it('agy-setup.sh is valid bash and keeps the token out of argv and output', () => {
    execFileSync('bash', ['-n', 'setup/agy-setup.sh']);
    const script = fs.readFileSync('setup/agy-setup.sh', 'utf8');
    const echoes = script.split('\n').filter(l => /echo[^\n]*\$TOKEN/.test(l)).map(l => l.trim());
    assert.deepEqual(echoes, ['echo "AGYBRIDGE_TOKEN=$TOKEN"'], 'token is only written into the env file');
    assert.ok(/\} > "\$ENV_FILE"/.test(script), 'that echo is redirected to the env file');
    assert.ok(!/Bearer \$TOKEN/.test(script), 'token is not passed on a command line');
    assert.ok(script.includes('curl -s -o /dev/null') && script.includes('-K -'), 'health check reads the header from stdin');
    assert.ok(script.includes('chmod 600 "$ENV_FILE"'), 'env file is private');
  });

  it('quota reporter sends only the actual Google subscription, preferring paid over current', () => {
    const script = fs.readFileSync('setup/agy-setup.sh', 'utf8');
    const reporter = script.split("<<'PYREPORT'\n")[1].split('\nPYREPORT')[0];
    execFileSync('python3', ['-c', `
import base64, json, sys
ctx = {"__name__": "test_reporter"}
exec(sys.stdin.read().rsplit("\\nmain()", 1)[0], ctx)
ctx["LB"], ctx["KEY"] = "https://lb.invalid", "test-key"
ctx["subprocess"].run = lambda *a, **k: None
claims = base64.urlsafe_b64encode(json.dumps({"email": "A@example.com"}).encode()).decode().rstrip("=")
ctx["read_token"] = lambda: {"id_token": "h." + claims + ".s", "token": {"access_token": "test-secret"}}
for load, expected in [
    ({"paidTier": {"id": "pro", "name": "Google AI Pro", "secret": "hidden"}, "currentTier": {"id": "free"}}, {"id": "pro", "name": "Google AI Pro"}),
    ({"currentTier": {"id": "free"}}, {"id": "free"}),
    ({"allowedTiers": [{"id": "pro"}]}, {}),
]:
    reports = []
    def post(url, body, headers):
        if url.endswith("loadCodeAssist"): return load
        if url.endswith("fetchAvailableModels"): return {"models": {}}
        reports.append(body)
        return {"ok": True}
    ctx["post"] = post
    ctx["main"]()
    assert reports == [{"email": "a@example.com", "models": [], "subscription": expected}], reports
`], { input: reporter, encoding: 'utf8' });
  });

  it('quota reporter handles AGY CLI 1.4.6 id_token_email alongside legacy JWT and rejects mismatches cleanly', async () => {
    const script = fs.readFileSync('setup/agy-setup.sh', 'utf8');
    const reporter = script.split("<<'PYREPORT'\n")[1].split('\nPYREPORT')[0];
    execFileSync('python3', ['-c', `
import base64, json, sys

src = sys.stdin.read().rsplit("\\nmain()", 1)[0]

def make_jwt(payload):
    b64 = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    return f"h.{b64}.s"

def run_with_token(tok):
    ctx = {"__name__": "test_reporter"}
    exec(src, ctx)
    ctx["LB"], ctx["KEY"] = "https://lb.invalid", "test-key"
    ctx["subprocess"].run = lambda *a, **k: None
    ctx["read_token"] = lambda: tok
    reports = []
    def post(url, body, headers):
        if url.endswith("loadCodeAssist"):
            return {"currentTier": {"id": "free"}}
        if url.endswith("fetchAvailableModels"):
            return {"models": {}}
        reports.append(body)
        return {"ok": True}
    ctx["post"] = post
    ctx["main"]()
    return reports

# (a) Legacy JWT id_token only
r = run_with_token({
    "id_token": make_jwt({"email": " Legacy@Example.COM "}),
    "token": {"access_token": "tok-legacy-secret"},
})
assert r == [{"email": "legacy@example.com", "models": [], "subscription": {"id": "free"}}], r

# (b) AGY CLI 1.4.6 id_token_email only (missing id_token key)
r = run_with_token({
    "id_token_email": " User@Example.com ",
    "auth_method": "consumer",
    "token": {"access_token": "tok-146-secret", "refresh_token": "rt-146"},
})
assert r == [{"email": "user@example.com", "models": [], "subscription": {"id": "free"}}], r

# (b2) AGY CLI 1.4.6 id_token_email with id_token: None
r = run_with_token({
    "id_token": None,
    "id_token_email": "\\tMixed.Case@Example.ORG\\n",
    "token": {"access_token": "tok-146-none-secret"},
})
assert r == [{"email": "mixed.case@example.org", "models": [], "subscription": {"id": "free"}}], r

# (c) Combined matching id_token + id_token_email (case-insensitive)
r = run_with_token({
    "id_token": make_jwt({"email": "Match@Example.com"}),
    "id_token_email": " match@example.com ",
    "token": {"access_token": "tok-match-secret"},
})
assert r == [{"email": "match@example.com", "models": [], "subscription": {"id": "free"}}], r

# (e) Missing / whitespace / malformed email raises ValueError (never KeyError)
for bad_tok in [
    {"token": {"access_token": "tok-missing-secret"}},
    {"id_token": "not-a-jwt", "id_token_email": "   ", "token": {"access_token": "tok-ws-secret"}},
    {"id_token_email": "not-an-email", "token": {"access_token": "tok-bad-secret"}},
    {"id_token_email": "has space@example.com", "token": {"access_token": "tok-space-secret"}},
    {"id_token_email": "user@nodot", "token": {"access_token": "tok-nodot-secret"}},
]:
    try:
        run_with_token(bad_tok)
        raise AssertionError(f"Expected ValueError for {bad_tok}")
    except ValueError as err:
        assert "valid e-mail" in str(err), str(err)
        assert "tok-" not in str(err), str(err)
`], { input: reporter, encoding: 'utf8' });

    // (d) Subprocess check for mismatched id_token vs id_token_email:
    // assert non-zero exit, zero /agy/usage POST, and zero leaked access_token in stdout/stderr
    const usagePosts = [];
    const srv = http.createServer((req, res) => {
      if (req.url === '/agy/usage') usagePosts.push(req.method);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mismatch-test-'));
    try {
      const tokenDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
      fs.mkdirSync(tokenDir, { recursive: true });
      const claimsB64 = Buffer.from(JSON.stringify({ email: 'alice@example.com' })).toString('base64url');
      const secretAccess = 'ya29.super-secret-access-token-must-not-leak';
      fs.writeFileSync(path.join(tokenDir, 'antigravity-oauth-token'), JSON.stringify({
        id_token: `h.${claimsB64}.s`,
        id_token_email: 'bob@example.com',
        token: { access_token: secretAccess, refresh_token: 'rt-secret' },
      }));
      const fakeBin = path.join(tmpHome, 'bin');
      fs.mkdirSync(fakeBin, { recursive: true });
      const fakeAgy = path.join(fakeBin, 'agy');
      fs.writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const reportFile = path.join(tmpHome, 'quota-report.py');
      fs.writeFileSync(reportFile, reporter, { mode: 0o700 });

      let threw = false;
      try {
        execFileSync('python3', [reportFile], {
          env: {
            ...process.env,
            HOME: tmpHome,
            AGENT_LB_URL: `http://127.0.0.1:${srv.address().port}`,
            AGENT_LB_API_KEY: 'tc-test-station-key',
            AGY_CLI_PATH: fakeAgy,
          },
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (err) {
        threw = true;
        assert.notEqual(err.status, 0, 'mismatch must exit non-zero');
        const combined = `${err.stdout || ''}\n${err.stderr || ''}`;
        assert.match(combined, /ValueError:.*mismatch/i, 'reports clean ValueError identity mismatch');
        assert.ok(!combined.includes('KeyError'), 'must not crash with KeyError');
        assert.ok(!combined.includes(secretAccess), 'must not leak access_token in output');
        assert.ok(!combined.includes('rt-secret'), 'must not leak refresh_token in output');
      }
      assert.ok(threw, 'mismatched token must fail with non-zero exit');
      assert.equal(usagePosts.length, 0, 'mismatched token must never POST to /agy/usage');
    } finally {
      await new Promise(resolve => srv.close(resolve));
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('main installers accept --with-agy and delegate to agy-setup.sh', () => {
    const sh = fs.readFileSync('setup/setup.sh', 'utf8');
    assert.ok(sh.includes('--with-agy|--agy) WITH_AGY=1'));
    assert.ok(sh.includes('agy-setup.sh'));
    const js = fs.readFileSync('setup/setup.js', 'utf8');
    assert.ok(js.includes('arg === "--with-agy"'));
    assert.ok(js.includes('installAgyBridge()'));
  });

  it('dashboard offers an AGY quick-install button', () => {
    const html = renderDashboardHtml();
    assert.ok(html.includes('id="btnQuickToolAgy"'));
    assert.ok(html.includes("agy: '/agylb-setup'"));
    assert.ok(html.includes('id="chkSetupAgylb"'));
  });
});
