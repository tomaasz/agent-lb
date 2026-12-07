import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createProxyServer } from '../src/server.js';
import { AccountManager } from '../src/account-manager.js';

const TERMUX_SCRIPT = path.resolve('setup/termux-setup.sh');

function spawnAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

function withMockModelsServer(fn, statusCode = 200) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(statusCode === 200 ? { data: [{ id: 'claude-sonnet-5' }] } : { error: 'unauthorized' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1', async () => {
      try {
        const url = `http://127.0.0.1:${server.address().port}`;
        const out = await fn(url);
        resolve(out);
      } catch (err) {
        reject(err);
      } finally {
        server.close();
      }
    });
  });
}

describe('setup/termux-setup.sh and /termux-setup.sh route', () => {
  it('passes bash -n syntax check and rejects invalid arguments', () => {
    const syntax = spawnSync('bash', ['-n', TERMUX_SCRIPT], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);

    const badAgent = spawnSync('bash', [TERMUX_SCRIPT, '--agent', 'invalid', '--url', 'https://example.test'], { encoding: 'utf8' });
    assert.equal(badAgent.status, 2);
  });

  it('installs private phone.env, Claude & OpenCode configs, launcher, termux.properties, and uninstalls cleanly', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlb-termux-'));
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(home, { recursive: true });
    // Pre-existing Claude settings must be preserved
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark', env: { CUSTOM_KEEP: 'yes' } }) + '\n');

    try {
      await withMockModelsServer(async (url) => {
        const env = {
          HOME: home,
          PATH: process.env.PATH,
          AGENT_LB_API_KEY: 'tc-phone-test-secret-001',
        };
        const res = await spawnAsync('bash', [
          TERMUX_SCRIPT,
          '--url', url,
          '--agent', 'both',
          '--shizuku',
          '--enable-external-apps',
          '--skip-pkg',
        ], { env });
        assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
        assert.ok(!res.stdout.includes('tc-phone-test-secret-001'), 'stdout must never leak API key');
        assert.ok(res.stdout.includes('Shizuku'));

        const phoneEnvPath = path.join(home, '.config', 'agent-lb', 'phone.env');
        assert.ok(fs.existsSync(phoneEnvPath));
        assert.equal(fs.statSync(phoneEnvPath).mode & 0o077, 0, 'phone.env must be 0600');
        const phoneEnv = fs.readFileSync(phoneEnvPath, 'utf8');
        assert.ok(phoneEnv.includes(`export AGENT_LB_URL='${url}'`));
        assert.ok(phoneEnv.includes("export AGENT_LB_API_KEY='tc-phone-test-secret-001'"));

        const claudeCfg = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
        assert.equal(claudeCfg.theme, 'dark');
        assert.equal(claudeCfg.env.CUSTOM_KEEP, 'yes');
        assert.equal(claudeCfg.env.ANTHROPIC_BASE_URL, url);
        assert.equal(claudeCfg.env.ANTHROPIC_API_KEY, 'tc-phone-test-secret-001');

        const ocCfg = JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8'));
        assert.equal(ocCfg.provider.agentlb.options.baseURL, `${url}/v1`);
        const ocAuth = JSON.parse(fs.readFileSync(path.join(home, '.local', 'share', 'opencode', 'auth.json'), 'utf8'));
        assert.equal(ocAuth.agentlb.key, 'tc-phone-test-secret-001');

        const launcher = fs.readFileSync(path.join(home, 'bin', 'phone-agent'), 'utf8');
        assert.ok(!launcher.includes('--dangerously-skip-permissions'), 'phone launcher must not enable YOLO mode');

        const termuxProps = fs.readFileSync(path.join(home, '.termux', 'termux.properties'), 'utf8');
        assert.match(termuxProps, /^allow-external-apps = true$/m);

        // Idempotent re-run without passing AGENT_LB_API_KEY reuses saved phone.env key
        const rerun = await spawnAsync('bash', [
          TERMUX_SCRIPT,
          '--url', url,
          '--agent', 'claude',
          '--skip-pkg',
        ], { env: { HOME: home, PATH: process.env.PATH } });
        assert.equal(rerun.status, 0, rerun.stderr);
        const bashrc = fs.readFileSync(path.join(home, '.bashrc'), 'utf8');
        assert.equal((bashrc.match(/>>> agent-lb-termux >>>/g) || []).length, 1);

        // Uninstall cleans phone.env, launcher, rc blocks, Claude AND OpenCode configs while preserving user settings
        const uninstall = await spawnAsync('bash', [TERMUX_SCRIPT, '--uninstall'], { env: { HOME: home, PATH: process.env.PATH } });
        assert.equal(uninstall.status, 0, uninstall.stderr);
        assert.ok(!fs.existsSync(phoneEnvPath));
        assert.ok(!fs.existsSync(path.join(home, 'bin', 'phone-agent')));
        const bashrcAfter = fs.readFileSync(path.join(home, '.bashrc'), 'utf8');
        assert.ok(!bashrcAfter.includes('agent-lb-termux'));
        const claudeAfter = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
        assert.equal(claudeAfter.theme, 'dark');
        assert.equal(claudeAfter.env.CUSTOM_KEEP, 'yes');
        assert.equal(claudeAfter.env.ANTHROPIC_API_KEY, undefined);
        const ocCfgAfter = JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8'));
        assert.equal(ocCfgAfter.provider?.agentlb, undefined);
        const ocAuthAfter = JSON.parse(fs.readFileSync(path.join(home, '.local', 'share', 'opencode', 'auth.json'), 'utf8'));
        assert.equal(ocAuthAfter.agentlb, undefined);
      }, 200);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aborts on HTTP 401 against real AgentLB proxy even on trusted loopback/tailnet origin', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlb-termux-401-'));
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(home, { recursive: true });
    const config = {
      proxy: { apiKey: 'tc-real-valid-key', trustLoopback: true, trustTailnet: true },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      accounts: [],
    };
    const am = new AccountManager([]);
    const server = createProxyServer(am, config);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await spawnAsync('bash', [
        TERMUX_SCRIPT,
        '--url', url,
        '--skip-pkg',
      ], { env: { HOME: home, PATH: process.env.PATH, AGENT_LB_API_KEY: 'tc-wrong-key' } });
      assert.equal(res.status, 1, `${res.stdout}\n${res.stderr}`);
      assert.ok(res.stderr.includes('HTTP 401'), res.stderr);
      assert.ok(!fs.existsSync(path.join(home, '.config', 'agent-lb', 'phone.env')));
    } finally {
      await new Promise((r) => server.close(r));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('serves standalone /termux-setup.sh and /android-setup.sh over HTTP with common.sh inlined and origin baked', async () => {
    const config = {
      proxy: { apiKey: 'tc-admin-termux-route-test', publicUrl: 'https://agentlb.example.test' },
      agy: { enabled: false },
      autoHealthCheck: { enabled: false },
      accounts: [],
    };
    const am = new AccountManager([]);
    const server = createProxyServer(am, config);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const route of ['/termux-setup.sh', '/android-setup.sh']) {
        const res = await fetch(`${base}${route}`);
        assert.equal(res.status, 200, route);
        const body = await res.text();
        assert.ok(body.includes('agentlb_require_url()'), 'common.sh must be inlined');
        assert.ok(!body.includes('__AGENT_LB_URL__'), 'origin must be baked');
        assert.ok(body.includes('https://agentlb.example.test'));
      }
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
