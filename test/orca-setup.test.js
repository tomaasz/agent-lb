import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve('setup/orca-setup.sh');

function spawnAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

function findRealCurl() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'curl');
    if (fs.existsSync(candidate)) return candidate;
  }
  return '/usr/bin/curl';
}

async function withLoopbackServer(fn) {
  const seenHeaders = [];
  const server = http.createServer((req, res) => {
    seenHeaders.push({
      url: req.url,
      authorization: req.headers.authorization || '',
      apiKey: req.headers['x-api-key'] || '',
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`, seenHeaders);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function makeFakeCurlDir(tmpDir, argvLogPath) {
  const realCurl = findRealCurl();
  const binDir = path.join(tmpDir, 'fake-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const wrapper = path.join(binDir, 'curl');
  fs.writeFileSync(
    wrapper,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${argvLogPath}"
exec "${realCurl}" "$@"
`,
    { mode: 0o755 },
  );
  return binDir;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of ['AGENT_LB_URL', 'AGENTLB_URL', 'AGENT_LB_API_KEY', 'AGENTLB_API_KEY', 'OPENAI_API_KEY']) {
    delete env[k];
  }
  return { ...env, ...extra };
}

describe('setup/orca-setup.sh hardening, behavior, and rollback', () => {
  it('passes bash -n syntax check and handles --help, unknown flags, and missing key', () => {
    execFileSync('bash', ['-n', SCRIPT]);

    const help = spawnSync('bash', [SCRIPT, '--help'], {
      env: cleanEnv(),
      encoding: 'utf8',
    });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--key/);

    const unknown = spawnSync('bash', [SCRIPT, '--nonexistent-flag'], {
      env: cleanEnv(),
      encoding: 'utf8',
    });
    assert.equal(unknown.status, 2);

    const missingKey = spawnSync('bash', [SCRIPT], {
      env: cleanEnv(),
      input: '',
      encoding: 'utf8',
    });
    assert.equal(missingKey.status, 1);
  });

  it('installs cleanly in API-key mode, preserves Orca hooks, handles special chars, stays idempotent, and never leaks key in argv/stdout', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-setup-api-'));
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.bashrc'), '# existing bashrc\nexport FOO=1\n', { mode: 0o644 });

    const preExistingClaude = {
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'orca-hook --check' }] }],
      },
      env: {
        ANTHROPIC_CUSTOM_HEADERS: 'x-orca-trace: keep-me\nx-api-key: old-key',
      },
    };
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(preExistingClaude, null, 2) + '\n');

    const argvLog = path.join(tmpRoot, 'curl-argv.log');
    const fakeBin = makeFakeCurlDir(tmpRoot, argvLog);
    const specialKey = `tc-a'b"c$d\\e`;

    try {
      await withLoopbackServer(async (url, seenHeaders) => {
        const env = cleanEnv({
          HOME: home,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
        });

        const run1 = await spawnAsync('bash', [SCRIPT, '--url', url, '--key', specialKey], {
          env,
        });
        assert.equal(run1.status, 0, `run1 failed:\nstdout: ${run1.stdout}\nstderr: ${run1.stderr}`);

        const output = `${run1.stdout}\n${run1.stderr}`;
        assert.ok(!output.includes(specialKey), 'station key must never appear in stdout/stderr');

        const loggedArgv = fs.readFileSync(argvLog, 'utf8');
        assert.ok(loggedArgv.includes('-K -'), 'curl must read auth header from stdin via -K -');
        assert.ok(!loggedArgv.includes(specialKey), 'station key must never appear in curl argv');
        assert.ok(!loggedArgv.includes('Authorization:'), 'Authorization header must never appear in curl argv');

        assert.ok(seenHeaders.length >= 1, 'server received connectivity probe');
        assert.equal(seenHeaders[0].authorization, `Bearer ${specialKey}`, 'special-char key round-tripped through curl -K -');

        // Verify env files permissions and exact shell round-trip
        const envFile = path.join(home, '.config', 'agent-lb.env');
        const orcaEnv = path.join(home, '.config', 'orca', 'agent-lb.env');
        assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
        assert.equal(fs.statSync(orcaEnv).mode & 0o777, 0o600);
        const sourcedKey = execFileSync(
          'bash',
          ['-c', `. "$1" && printf '%s' "$AGENT_LB_API_KEY"`, '_', envFile],
          { encoding: 'utf8' },
        );
        assert.equal(sourcedKey, specialKey, 'special-char key round-trips cleanly when sourcing agent-lb.env');

        // Verify Claude settings preserve Orca hooks + non-OAuth API key mode
        const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
        assert.deepEqual(claude.hooks, preExistingClaude.hooks, 'Orca hooks preserved intact');
        assert.equal(claude.env.ANTHROPIC_BASE_URL, url);
        assert.equal(claude.env.ANTHROPIC_API_KEY, specialKey);
        assert.equal(claude.env.ANTHROPIC_CUSTOM_HEADERS, 'x-orca-trace: keep-me', 'stale x-api-key removed while preserving other headers');

        // Verify Codex config.json & config.toml
        const codexJson = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'config.json'), 'utf8'));
        assert.equal(codexJson.base_url, `${url}/backend-api/codex`);
        const toml1 = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
        assert.ok(toml1.includes('[model_providers.codex-lb]'));

        // Verify OpenCode opencode.json
        const opencode = JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8'));
        assert.equal(opencode.provider.agentlb.options.apiKey, specialKey);
        assert.equal(opencode.provider.agentlb.options.baseURL, `${url}/v1`);
        assert.equal(opencode.providers.agentlb.apiKey, specialKey);

        // Re-run for idempotency on config.toml and .bashrc
        const bashrc1 = fs.readFileSync(path.join(home, '.bashrc'), 'utf8');
        const run2 = await spawnAsync('bash', [SCRIPT, '--url', url, '--key', specialKey], {
          env,
        });
        assert.equal(run2.status, 0, `run2 failed:\n${run2.stderr}`);
        assert.equal(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), toml1, 'config.toml stays idempotent');
        assert.equal(fs.readFileSync(path.join(home, '.bashrc'), 'utf8'), bashrc1, '.bashrc stays idempotent');
        assert.equal((bashrc1.match(/agent-lb\.env/g) || []).length, 1);
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('switches Claude Code to ANTHROPIC_CUSTOM_HEADERS and removes ANTHROPIC_API_KEY when OAuth credentials exist', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-setup-oauth-'));
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"claudeAiOauth":{}}\n', { mode: 0o600 });
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: { PostToolUse: [{ matcher: 'Edit' }] },
        env: { ANTHROPIC_API_KEY: 'legacy-key', ANTHROPIC_CUSTOM_HEADERS: 'x-keep: 1' },
      }, null, 2) + '\n',
    );

    const key = 'tc-oauth-mode-station-key';
    try {
      await withLoopbackServer(async (url) => {
        const res = await spawnAsync('bash', [SCRIPT, '--url', url, '--key', key], {
          env: cleanEnv({ HOME: home }),
        });
        assert.equal(res.status, 0, res.stderr);
        const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
        assert.deepEqual(claude.hooks, { PostToolUse: [{ matcher: 'Edit' }] });
        assert.equal(claude.env.ANTHROPIC_API_KEY, undefined, 'ANTHROPIC_API_KEY removed in OAuth mode');
        assert.equal(claude.env.ANTHROPIC_CUSTOM_HEADERS, `x-keep: 1\nx-api-key: ${key}`);

        const envContent = fs.readFileSync(path.join(home, '.config', 'agent-lb.env'), 'utf8');
        assert.ok(envContent.includes('unset ANTHROPIC_API_KEY'));
        assert.ok(envContent.includes('export ANTHROPIC_CUSTOM_HEADERS='));
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rolls back earlier modified files byte-for-byte on deterministic EISDIR failure at step 4', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-setup-rollback-'));
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(path.join(home, '.config'), { recursive: true });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });

    const envFile = path.join(home, '.config', 'agent-lb.env');
    const claudeFile = path.join(home, '.claude', 'settings.json');
    const codexJsonFile = path.join(home, '.codex', 'config.json');
    const codexTomlFile = path.join(home, '.codex', 'config.toml');

    const sentinels = {
      env: '# sentinel agent-lb.env\nexport OLD_VAR=keep\n',
      claude: '{"hooks":{"sentinel":true},"env":{"ANTHROPIC_API_KEY":"sentinel-old"}}\n',
      codexJson: '{"base_url":"https://old.example/codex","keep":42}\n',
      codexToml: '# sentinel toml\nmodel = "old-model"\n',
    };

    fs.writeFileSync(envFile, sentinels.env, { mode: 0o600 });
    fs.writeFileSync(claudeFile, sentinels.claude, { mode: 0o600 });
    fs.writeFileSync(codexJsonFile, sentinels.codexJson, { mode: 0o600 });
    fs.writeFileSync(codexTomlFile, sentinels.codexToml, { mode: 0o600 });

    // Fault injection: place a directory at step 4 target ~/.config/opencode/opencode.json (EISDIR)
    const opencodeCollision = path.join(home, '.config', 'opencode', 'opencode.json');
    fs.mkdirSync(opencodeCollision, { recursive: true });

    try {
      await withLoopbackServer(async (url) => {
        const res = await spawnAsync('bash', [SCRIPT, '--url', url, '--key', 'tc-rollback-test-key'], {
          env: cleanEnv({ HOME: home }),
        });
        assert.notEqual(res.status, 0, 'installer must exit non-zero on EISDIR failure');
        const combined = `${res.stdout}\n${res.stderr}`;
        assert.ok(combined.includes('[Rollback]'), `expected [Rollback] in output:\n${combined}`);

        assert.equal(fs.readFileSync(envFile, 'utf8'), sentinels.env, 'agent-lb.env restored byte-for-byte');
        assert.equal(fs.readFileSync(claudeFile, 'utf8'), sentinels.claude, 'settings.json restored byte-for-byte');
        assert.equal(fs.readFileSync(codexJsonFile, 'utf8'), sentinels.codexJson, 'codex config.json restored byte-for-byte');
        assert.equal(fs.readFileSync(codexTomlFile, 'utf8'), sentinels.codexToml, 'codex config.toml restored byte-for-byte');
        assert.ok(fs.lstatSync(opencodeCollision).isDirectory(), 'collision directory remains untouched');

        // Verify newly created .bak-* backup files were cleaned up on rollback
        for (const dir of [path.join(home, '.config'), path.join(home, '.claude'), path.join(home, '.codex')]) {
          const backups = fs.readdirSync(dir).filter((f) => f.includes('.bak-'));
          assert.deepEqual(backups, [], `no orphaned .bak-* files in ${dir}`);
        }
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('removes newly created files (including agent-lb.env) on fresh-HOME EISDIR rollback', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-setup-fresh-rollback-'));
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(home, { recursive: true });

    // Fault injection on fresh HOME: directory at step 4 target opencode.json
    const opencodeCollision = path.join(home, '.config', 'opencode', 'opencode.json');
    fs.mkdirSync(opencodeCollision, { recursive: true });

    try {
      await withLoopbackServer(async (url) => {
        const res = await spawnAsync('bash', [SCRIPT, '--url', url, '--key', 'tc-fresh-rollback-secret'], {
          env: cleanEnv({ HOME: home }),
        });
        assert.notEqual(res.status, 0, 'installer must exit non-zero on EISDIR failure');
        const combined = `${res.stdout}\n${res.stderr}`;
        assert.ok(combined.includes('[Rollback]'), `expected [Rollback] in output:\n${combined}`);

        assert.equal(fs.existsSync(path.join(home, '.config', 'agent-lb.env')), false, 'newly created agent-lb.env must be deleted');
        assert.equal(fs.existsSync(path.join(home, '.claude', 'settings.json')), false, 'newly created settings.json must be deleted');
        assert.equal(fs.existsSync(path.join(home, '.codex', 'config.json')), false, 'newly created codex config.json must be deleted');
        assert.equal(fs.existsSync(path.join(home, '.codex', 'config.toml')), false, 'newly created codex config.toml must be deleted');
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rejects CR/LF in --key and unsafe characters in --url before writing files', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-setup-inject-'));
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(home, { recursive: true });
    try {
      const badKey = await spawnAsync('bash', [SCRIPT, '--url', 'http://127.0.0.1:9', '--key', 'tc-abc\noutput = /tmp/pwn'], {
        env: cleanEnv({ HOME: home }),
      });
      assert.notEqual(badKey.status, 0, 'CR/LF in key must be rejected');
      assert.equal(fs.existsSync(path.join(home, '.config', 'agent-lb.env')), false);

      const badUrl = await spawnAsync('bash', [SCRIPT, '--url', 'http://127.0.0.1:9/x"y', '--key', 'tc-valid'], {
        env: cleanEnv({ HOME: home }),
      });
      assert.notEqual(badUrl.status, 0, 'quote in URL must be rejected');
      assert.equal(fs.existsSync(path.join(home, '.config', 'agent-lb.env')), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
