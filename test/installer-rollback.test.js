import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const SETUP_JS = path.resolve('setup/setup.js');
const CODEXLB_JS = path.resolve('setup/codexlb-setup.js');

function spawnAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
    child.stdin.end();
  });
}

function cleanEnv(home) {
  const tmpDir = path.join(home, '.tmp');
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PATH: path.dirname(process.execPath),
    AGENT_LB_TEST: '1',
  };
  for (const name of [
    'CLAUDE_LB_API_KEY', 'AGENT_LB_API_KEY', 'AGENTLB_API_KEY', 'CODEX_LB_API_KEY',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'AGENT_LB_URL', 'AGENTLB_URL',
    'CLAUDE_LB_URL', 'CODEXLB_URL', 'CODEX_HOME', 'CODEXLB_ENV_FILE',
  ]) delete env[name];
  return env;
}

function listTxDirs(home) {
  const tmpDir = path.join(home, '.tmp');
  if (!fs.existsSync(tmpDir)) return [];
  return fs.readdirSync(tmpDir).filter(n => n.startsWith('agentlb-tx-')).sort();
}

async function withProxyServer(fn) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }] }));
      return;
    }
    if (req.url === '/backend-api/codex/models') {
      res.end(JSON.stringify({ models: [{ id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }] }));
      return;
    }
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

describe('transactional multi-file installer rollback (EISDIR fault injection)', () => {
  it('setup/setup.js Codex batch restores config.json and config.toml on EISDIR at codexlb.config.toml', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rollback-codex-'));
    try {
      const codexDir = path.join(home, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      const configJsonPath = path.join(codexDir, 'config.json');
      const configTomlPath = path.join(codexDir, 'config.toml');
      const profileDir = path.join(codexDir, 'codexlb.config.toml');

      const sentinelJson = '{"base_url":"https://old.example/codex","sentinel":"codex-json"}\n';
      const sentinelToml = '# sentinel codex toml\nmodel = "o3-original"\n';
      fs.writeFileSync(configJsonPath, sentinelJson, { mode: 0o600 });
      fs.writeFileSync(configTomlPath, sentinelToml, { mode: 0o600 });
      fs.mkdirSync(profileDir, { recursive: true });

      await withProxyServer(async (url) => {
        const res = await spawnAsync(
          process.execPath,
          [SETUP_JS, '--url', url, '--key', 'tc-rollback-codex-key', '--skip-vscode', '--skip-install', '--skip-env'],
          { env: cleanEnv(home) },
        );
        const combined = `${res.stdout}\n${res.stderr}`;
        assert.ok(combined.includes('[Rollback]'), `expected [Rollback] log in output:\n${combined}`);
        assert.equal(fs.readFileSync(configJsonPath, 'utf8'), sentinelJson, 'config.json restored byte-for-byte');
        assert.equal(fs.readFileSync(configTomlPath, 'utf8'), sentinelToml, 'config.toml restored byte-for-byte');
        assert.ok(fs.lstatSync(profileDir).isDirectory(), 'EISDIR collision directory untouched');
        const backups = fs.readdirSync(codexDir).filter(n => n.includes('.bak-'));
        assert.deepEqual(backups, [], 'rolled-back batch leaves no spurious .bak-* files');
      });
      assert.deepEqual(listTxDirs(home), [], 'no leftover agentlb-tx-* directories');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('setup/setup.js OpenCode batch restores opencode.json on mid-write failure at auth.json', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rollback-opencode-'));
    try {
      const ocDir = path.join(home, '.config', 'opencode');
      fs.mkdirSync(ocDir, { recursive: true });
      const ocConfigPath = path.join(ocDir, 'opencode.json');
      const sentinelOc = '{"provider":{"custom":{"name":"Keep Me"}},"sentinel":123}\n';
      fs.writeFileSync(ocConfigPath, sentinelOc, { mode: 0o600 });

      // Fault injection: EISDIR directory at ~/.local/share/opencode/auth.json
      // triggers AFTER opencode.json has already been mutated inside withFileTransaction
      const authDirCollision = path.join(home, '.local', 'share', 'opencode', 'auth.json');
      fs.mkdirSync(authDirCollision, { recursive: true });

      await withProxyServer(async (url) => {
        const res = await spawnAsync(
          process.execPath,
          [SETUP_JS, '--url', url, '--key', 'tc-rollback-oc-key', '--skip-vscode', '--skip-install', '--skip-codex', '--skip-env'],
          { env: cleanEnv(home) },
        );
        const combined = `${res.stdout}\n${res.stderr}`;
        assert.ok(combined.includes('[Rollback]'), `expected [Rollback] log in output:\n${combined}`);
        assert.equal(fs.readFileSync(ocConfigPath, 'utf8'), sentinelOc, 'opencode.json restored byte-for-byte');
        assert.ok(fs.lstatSync(authDirCollision).isDirectory(), 'EISDIR collision directory untouched');
        const backups = fs.readdirSync(ocDir).filter(n => n.includes('.bak-'));
        assert.deepEqual(backups, [], 'rolled-back OpenCode batch leaves no spurious .bak-* files');
      });
      assert.deepEqual(listTxDirs(home), [], 'no leftover agentlb-tx-* directories');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('setup/setup.js Shell env batch restores .bashrc and removes newly created agent-lb.env on EISDIR at .zshrc', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rollback-shell-'));
    try {
      const bashrcPath = path.join(home, '.bashrc');
      const sentinelBashrc = '# sentinel bashrc content\nexport USER_VAR=original\n';
      fs.writeFileSync(bashrcPath, sentinelBashrc, { mode: 0o644 });

      // Fault injection: EISDIR directory at ~/.zshrc triggers AFTER agent-lb.env & .bashrc are written
      const zshrcCollision = path.join(home, '.zshrc');
      fs.mkdirSync(zshrcCollision, { recursive: true });

      const envFile = path.join(home, '.config', 'agent-lb.env');
      assert.equal(fs.existsSync(envFile), false);

      await withProxyServer(async (url) => {
        const res = await spawnAsync(
          process.execPath,
          [SETUP_JS, '--url', url, '--key', 'tc-rollback-shell-key', '--skip-vscode', '--skip-install', '--skip-codex'],
          { env: cleanEnv(home) },
        );
        const combined = `${res.stdout}\n${res.stderr}`;
        assert.ok(combined.includes('[Rollback]'), `expected [Rollback] log in output:\n${combined}`);
        assert.equal(fs.readFileSync(bashrcPath, 'utf8'), sentinelBashrc, '.bashrc restored byte-for-byte');
        assert.equal(fs.existsSync(envFile), false, 'newly created agent-lb.env removed on rollback');
        assert.equal(fs.existsSync(`${bashrcPath}.bak-agent-lb`), false, 'spurious .bashrc backup removed on rollback');
        assert.ok(fs.lstatSync(zshrcCollision).isDirectory(), '.zshrc collision directory untouched');
      });
      assert.deepEqual(listTxDirs(home), [], 'no leftover agentlb-tx-* directories');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('setup/codexlb-setup.js POSIX batch exits non-zero, restores .bashrc & config.toml, and removes codexlb.env on EISDIR at codexlb.config.toml', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rollback-codexlb-'));
    try {
      const bashrcPath = path.join(home, '.bashrc');
      const sentinelBashrc = '# sentinel codexlb bashrc\nexport PROMPT=1\n';
      fs.writeFileSync(bashrcPath, sentinelBashrc, { mode: 0o644 });

      const codexDir = path.join(home, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      const configTomlPath = path.join(codexDir, 'config.toml');
      const sentinelToml = '# original codex config.toml\nmodel = "o3-keep"\n';
      fs.writeFileSync(configTomlPath, sentinelToml, { mode: 0o600 });

      // Fault injection: EISDIR directory at ~/.codex/codexlb.config.toml triggers AFTER codexlb.env, .bashrc, and config.toml are written
      const profileCollision = path.join(codexDir, 'codexlb.config.toml');
      fs.mkdirSync(profileCollision, { recursive: true });

      const envFile = path.join(home, '.config', 'codexlb.env');
      assert.equal(fs.existsSync(envFile), false);

      await withProxyServer(async (url) => {
        const res = await spawnAsync(
          process.execPath,
          [CODEXLB_JS, '--url', url, '--key', 'tc-rollback-codexlb-key'],
          { env: cleanEnv(home) },
        );
        assert.notEqual(res.status, 0, 'codexlb-setup.js must exit non-zero on rollback');
        const combined = `${res.stdout}\n${res.stderr}`;
        assert.ok(combined.includes('[Rollback]'), `expected [Rollback] log in output:\n${combined}`);
        assert.equal(fs.readFileSync(bashrcPath, 'utf8'), sentinelBashrc, '.bashrc restored byte-for-byte');
        assert.equal(fs.readFileSync(configTomlPath, 'utf8'), sentinelToml, 'config.toml restored byte-for-byte');
        assert.equal(fs.existsSync(envFile), false, 'newly created codexlb.env removed on rollback');
        assert.ok(fs.lstatSync(profileCollision).isDirectory(), 'EISDIR collision directory untouched');
        const backups = fs.readdirSync(codexDir).filter(n => n.includes('.bak-'));
        assert.deepEqual(backups, [], 'rolled-back codexlb batch removes newly created config.toml.bak-*');
      });
      assert.deepEqual(listTxDirs(home), [], 'no leftover agentlb-tx-* directories');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
