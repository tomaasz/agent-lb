import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }, 4000);
  timer.unref();
  await exited;
  clearTimeout(timer);
}

describe('Phase 18 clean-room self-hosting & OSS governance sign-off (OSS-01..04)', () => {
  it('boots real headless agent-lb against an empty data directory with auto-bootstrap, /ready, strict CSP login, and baked /setup.sh', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lb-cleanroom-'));
    const dataDir = path.join(tmpRoot, 'data');
    const homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const cfgPath = path.join(dataDir, 'agent-lb.json');
    const port = await getFreePort();
    const base = `http://127.0.0.1:${port}`;

    let output = '';
    const child = spawn(process.execPath, ['src/index.js', 'headless'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        HOME: homeDir,
        XDG_CONFIG_HOME: path.join(homeDir, '.config'),
        NODE_ENV: 'production',
        NO_COLOR: '1',
        AGENT_LB_CONFIG: cfgPath,
        AGENT_LB_BIND: '127.0.0.1',
        AGENT_LB_PORT: String(port),
        AGENT_LB_ALLOWED_HOSTS: 'cleanroom.example.com',
        AGENT_LB_PUBLIC_URL: 'https://cleanroom.example.com',
        AGENT_LB_TRUSTED_PROXIES: '127.0.0.1',
        AGENT_LB_DISABLE_AUTOUPDATE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => { output += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { output += chunk.toString('utf8'); });

    t.after(async () => {
      await stopChild(child);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    // Wait for auto-bootstrap config & /ready == 200
    let apiKey = null;
    let readyBody = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        assert.fail(`clean-room agent-lb exited early (${child.exitCode}):\n${output}`);
      }
      if (!apiKey && fs.existsSync(cfgPath)) {
        try {
          const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
          if (cfg?.proxy?.apiKey) apiKey = cfg.proxy.apiKey;
        } catch {
          /* retry next tick */
        }
      }
      if (apiKey) {
        try {
          const r = await fetch(`${base}/ready`, { headers: { 'x-api-key': apiKey } });
          if (r.status === 200) {
            readyBody = await r.json();
            break;
          }
        } catch {
          /* server still binding */
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    assert.ok(apiKey, `expected auto-bootstrapped config at ${cfgPath}; output:\n${output}`);
    assert.deepEqual(readyBody, { ok: true, ready: true, draining: false, activeRequests: 0 });

    // 1. Auto-bootstrapped config security & env seeding
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600, 'bootstrapped config must be mode 0600');
    const persisted = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.match(apiKey, /^tc-[A-Za-z0-9_-]{20,}$/);
    assert.equal(persisted.proxy.port, port);
    assert.deepEqual(persisted.proxy.allowedHosts, ['cleanroom.example.com']);
    assert.deepEqual(persisted.proxy.trustedProxies, ['127.0.0.1']);
    assert.equal(persisted.proxy.webAuth.publicUrl, 'https://cleanroom.example.com');
    assert.equal(persisted.proxy.trustLoopback, false);
    assert.equal(persisted.proxy.trustTailnet, false);
    assert.ok(!output.includes(apiKey), 'clean-room stdout/stderr must never leak plaintext master apiKey');

    // 2. Unauthenticated /ready is refused (401)
    const unauthReady = await fetch(`${base}/ready`);
    assert.equal(unauthReady.status, 401);

    // 3. Dashboard serves strict SHA-256 CSP and zero private domains
    const dashRes = await fetch(`${base}/dashboard`);
    assert.equal(dashRes.status, 200);
    const csp = dashRes.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src\s+'sha256-[A-Za-z0-9+/=]+'/);
    const dashHtml = await dashRes.text();
    assert.ok(dashHtml.includes('id="accountsGrid"'));

    // 4. Cookie login with bootstrapped master key + authenticated API check
    const loginRes = await fetch(`${base}/agent-lb/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: apiKey }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /HttpOnly/i);
    const cookiePair = setCookie.split(';')[0];

    const agyRes = await fetch(`${base}/agent-lb/api/agy/accounts`, {
      headers: { cookie: cookiePair },
    });
    assert.equal(agyRes.status, 200);
    const agyBody = await agyRes.json();
    assert.equal(agyBody.ok, true);
    assert.deepEqual(agyBody.accounts, []);

    // 5. /setup.sh bakes configured publicUrl cleanly with zero raw placeholders
    const setupRes = await fetch(`${base}/setup.sh`);
    assert.equal(setupRes.status, 200);
    const setupBody = await setupRes.text();
    assert.ok(setupBody.includes('https://cleanroom.example.com'));
    assert.ok(!setupBody.includes('__AGENT_LB_URL__'));
  });

  it('ships complete OSS legal attribution, governance docs, GitHub templates, and multi-arch GHCR release workflow', () => {
    const license = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
    assert.ok(license.includes('Copyright (c) 2026 KarpelesLab'), 'LICENSE preserves KarpelesLab copyright');
    assert.ok(license.includes('Copyright (c) 2026 Tomasz'), 'LICENSE includes maintainer copyright');

    const readmeEn = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const readmePl = fs.readFileSync(path.join(ROOT, 'README.pl.md'), 'utf8');
    assert.match(readmeEn, /Non-Affiliation/i);
    assert.match(readmeEn, /Anthropic.*OpenAI.*Google/s);
    assert.match(readmePl, /Brak powiązań/i);
    assert.match(readmePl, /Anthropic.*OpenAI.*Google/s);

    for (const rel of [
      'SECURITY.md',
      'CONTRIBUTING.md',
      'CODE_OF_CONDUCT.md',
      '.github/ISSUE_TEMPLATE/bug_report.yml',
      '.github/ISSUE_TEMPLATE/feature_request.yml',
      '.github/ISSUE_TEMPLATE/config.yml',
      '.github/PULL_REQUEST_TEMPLATE.md',
      '.github/workflows/release.yml',
    ]) {
      assert.ok(fs.existsSync(path.join(ROOT, rel)), `expected OSS file to exist: ${rel}`);
    }

    const releaseWf = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
    assert.match(releaseWf, /v\*\.\*\.\*/);
    assert.match(releaseWf, /platforms:\s*linux\/amd64,linux\/arm64/);
    assert.match(releaseWf, /ghcr\.io/);
    assert.match(releaseWf, /attest-build-provenance@[0-9a-f]{40}/);
  });
});
