import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const SH_SCRIPT = path.resolve('setup/t3code-setup.sh');
const PS1_SCRIPT = path.resolve('setup/t3code-setup.ps1');

function spawnAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    if (options.input !== undefined) child.stdin.end(options.input);
    else child.stdin.end();
  });
}

function findRealBin(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return `/usr/bin/${name}`;
}

async function withLoopbackServer(fn, { status = 200, usageStatus = status } = {}) {
  const seenRequests = [];
  const server = http.createServer((req, res) => {
    seenRequests.push({
      url: req.url,
      authorization: req.headers.authorization || '',
      apiKey: req.headers['x-api-key'] || '',
    });
    const code = req.url.startsWith('/api/t3code/usage') ? usageStatus : status;
    res.writeHead(code, { 'Content-Type': 'application/json' });
    if (req.url.startsWith('/api/t3code/usage')) {
      res.end(JSON.stringify({ version: 1, accounts: [] }));
    } else {
      res.end(JSON.stringify({ data: [] }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`, seenRequests);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function makeFakeCurlDir(tmpDir, argvLogPath) {
  const realCurl = findRealBin('curl');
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
  for (const k of [
    'AGENT_LB_URL',
    'AGENTLB_URL',
    'AGENT_LB_API_KEY',
    'AGENTLB_API_KEY',
    'OPENAI_API_KEY',
    'T3CODE_HOME',
  ]) {
    delete env[k];
  }
  return { ...env, ...extra };
}

describe('setup/t3code-setup.sh hardening, T3 settings merge, and rollback', () => {
  it('passes bash -n syntax check and validates CLI arguments', () => {
    execFileSync('bash', ['-n', SH_SCRIPT]);

    const help = spawnSync('bash', [SH_SCRIPT, '--help'], {
      env: cleanEnv(),
      encoding: 'utf8',
    });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--t3-home/);
    assert.match(help.stdout, /--instance-prefix/);

    const unknown = spawnSync('bash', [SH_SCRIPT, '--nonexistent-flag'], {
      env: cleanEnv(),
      encoding: 'utf8',
    });
    assert.equal(unknown.status, 2);

    const badPrefix = spawnSync('bash', [SH_SCRIPT, '--url', 'http://127.0.0.1:3456', '--key', 'tc-k', '--instance-prefix', '123 bad!'], {
      env: cleanEnv(),
      encoding: 'utf8',
    });
    assert.equal(badPrefix.status, 2);

    const missingKey = spawnSync('bash', [SH_SCRIPT, '--url', 'http://127.0.0.1:3456'], {
      env: cleanEnv(),
      input: '',
      encoding: 'utf8',
    });
    assert.equal(missingKey.status, 1);

    const newlineKey = spawnSync('bash', [SH_SCRIPT, '--url', 'http://127.0.0.1:3456', '--key', 'tc-line1\nline2'], {
      env: cleanEnv(),
      encoding: 'utf8',
    });
    assert.equal(newlineKey.status, 1);
  });

  it('installs cleanly in API-key mode, merges T3 Code settings, strips stale valueRedacted, never leaks key, and stays idempotent', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-setup-api-'));
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.t3', 'userdata'), { recursive: true });
    fs.writeFileSync(path.join(home, '.bashrc'), '# existing bashrc\nexport FOO=1\n', { mode: 0o644 });

    const preExistingClaude = {
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'keep-hook' }] }] },
      env: { ANTHROPIC_CUSTOM_HEADERS: 'x-trace: keep-me\nx-api-key: old-key' },
    };
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(preExistingClaude, null, 2) + '\n');

    const preExistingT3 = {
      enableProviderUpdateChecks: false,
      providerInstances: {
        claudeAgent: {
          driver: 'claudeAgent',
          displayName: 'My Claude',
          config: { binaryPath: '/opt/claude' },
          environment: [
            { name: 'CUSTOM_FLAG', value: 'yes', sensitive: false },
            { name: 'ANTHROPIC_API_KEY', value: '', sensitive: true, valueRedacted: true },
          ],
        },
        antigravity: {
          driver: 'antigravity',
          enabled: true,
        },
      },
      textGenerators: {
        existingGen: { kind: 'openaiCompatible', label: 'Local Ollama', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', enabled: true },
      },
      usageLimitSources: {
        otherHub: { kind: 'http', label: 'Other', url: 'https://other.example/usage', managementKey: '', enabled: true },
      },
    };
    fs.writeFileSync(path.join(home, '.t3', 'userdata', 'settings.json'), JSON.stringify(preExistingT3, null, 2) + '\n');

    const argvLog = path.join(tmpRoot, 'curl-argv.log');
    const fakeBin = makeFakeCurlDir(tmpRoot, argvLog);
    const specialKey = `tc-a'b"c$d\\e`;

    try {
      await withLoopbackServer(async (url, seenRequests) => {
        const env = cleanEnv({
          HOME: home,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
        });

        const run1 = await spawnAsync('bash', [SH_SCRIPT, '--url', url, '--key', specialKey], { env });
        assert.equal(run1.status, 0, `run1 failed:\nstdout: ${run1.stdout}\nstderr: ${run1.stderr}`);

        const output = `${run1.stdout}\n${run1.stderr}`;
        assert.ok(!output.includes(specialKey), 'station key must never appear in stdout/stderr');

        const loggedArgv = fs.readFileSync(argvLog, 'utf8');
        assert.ok(loggedArgv.includes('-K -'), 'curl must read auth header from stdin via -K -');
        assert.ok(!loggedArgv.includes(specialKey), 'station key must never appear in curl argv');

        assert.ok(seenRequests.some((r) => r.url === '/v1/models' && r.apiKey === specialKey));
        assert.ok(seenRequests.some((r) => r.url === '/api/t3code/usage' && r.authorization === `Bearer ${specialKey}`));

        // Check file modes
        const t3SettingsPath = path.join(home, '.t3', 'userdata', 'settings.json');
        assert.equal(fs.statSync(path.join(home, '.config', 'agent-lb.env')).mode & 0o777, 0o600);
        assert.equal(fs.statSync(t3SettingsPath).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.join(home, '.t3', 'userdata')).mode & 0o777, 0o700);

        // Verify shell round-trip of special-char key
        const sourcedKey = execFileSync(
          'bash',
          ['-c', `. "$1" && printf '%s' "$AGENT_LB_API_KEY"`, '_', path.join(home, '.config', 'agent-lb.env')],
          { encoding: 'utf8' },
        );
        assert.equal(sourcedKey, specialKey);

        // Verify T3 Code settings merge
        const t3 = JSON.parse(fs.readFileSync(t3SettingsPath, 'utf8'));
        assert.equal(t3.enableProviderUpdateChecks, false, 'existing top-level T3 setting preserved');
        assert.deepEqual(t3.providerInstances.antigravity, preExistingT3.providerInstances.antigravity, 'other provider preserved');
        assert.equal(t3.providerInstances.claudeAgent.displayName, 'My Claude');
        assert.deepEqual(t3.providerInstances.claudeAgent.config, { binaryPath: '/opt/claude' });
        assert.equal(t3.providerInstances.claudeAgent.enabled, true);

        const claudeEnv = Object.fromEntries(t3.providerInstances.claudeAgent.environment.map((e) => [e.name, e]));
        assert.equal(claudeEnv.CUSTOM_FLAG.value, 'yes');
        assert.equal(claudeEnv.ANTHROPIC_BASE_URL.value, url);
        assert.equal(claudeEnv.ANTHROPIC_API_KEY.value, specialKey);
        assert.equal(claudeEnv.ANTHROPIC_API_KEY.sensitive, true);
        assert.equal(claudeEnv.ANTHROPIC_API_KEY.valueRedacted, undefined, 'valueRedacted must be cleared on key update');

        const codexEnv = Object.fromEntries(t3.providerInstances.codex.environment.map((e) => [e.name, e]));
        assert.equal(codexEnv.CODEX_BASE_URL.value, `${url}/backend-api/codex`);
        assert.equal(codexEnv.OPENAI_BASE_URL.value, `${url}/v1`);
        assert.equal(codexEnv.OPENAI_API_KEY.value, specialKey);
        assert.equal(codexEnv.CODEX_LB_API_KEY.value, specialKey);

        assert.deepEqual(t3.textGenerators.existingGen, preExistingT3.textGenerators.existingGen);
        assert.deepEqual(t3.textGenerators.agentlb, {
          kind: 'openaiCompatible',
          label: 'AgentLB',
          baseUrl: `${url}/v1`,
          apiKey: specialKey,
          enabled: true,
        });

        assert.deepEqual(t3.usageLimitSources.otherHub, preExistingT3.usageLimitSources.otherHub);
        assert.deepEqual(t3.usageLimitSources.agentlb, {
          kind: 'http',
          label: 'AgentLB Pool',
          url: `${url}/api/t3code/usage`,
          managementKey: specialKey,
          enabled: true,
        });

        // Claude hooks preserved
        const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
        assert.deepEqual(claude.hooks, preExistingClaude.hooks);
        assert.equal(claude.env.ANTHROPIC_BASE_URL, url);
        assert.equal(claude.env.ANTHROPIC_API_KEY, specialKey);
        assert.equal(claude.env.ANTHROPIC_CUSTOM_HEADERS, 'x-trace: keep-me');

        // Idempotent second run does not duplicate .bashrc lines or Codex TOML blocks
        const run2 = await spawnAsync('bash', [SH_SCRIPT, '--url', url, '--key', specialKey], { env });
        assert.equal(run2.status, 0);
        const bashrc = fs.readFileSync(path.join(home, '.bashrc'), 'utf8');
        assert.equal((bashrc.match(/agent-lb\.env/g) || []).length, 1);
        const toml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
        assert.equal((toml.match(/model_providers\.codex-lb/g) || []).length, 1);
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports OAuth mode, --instance-prefix, and --t3-home custom directory', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-setup-oauth-'));
    const home = path.join(tmpRoot, 'home');
    const customT3Home = path.join(tmpRoot, 'custom-t3');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"tok"}}\n');

    try {
      await withLoopbackServer(async (url) => {
        const env = cleanEnv({ HOME: home, AGENT_LB_URL: `${url}///` });
        const res = await spawnAsync(
          'bash',
          [SH_SCRIPT, '--key', 'tc-oauth-key', '--t3-home', customT3Home, '--instance-prefix', 'agentlb'],
          { env },
        );
        assert.equal(res.status, 0, res.stderr);

        const t3 = JSON.parse(fs.readFileSync(path.join(customT3Home, 'userdata', 'settings.json'), 'utf8'));
        assert.equal(t3.providerInstances.claudeAgent, undefined, 'default claudeAgent untouched when --instance-prefix is set');
        assert.equal(t3.providerInstances['agentlb-claude'].driver, 'claudeAgent');
        assert.equal(t3.providerInstances['agentlb-claude'].displayName, 'Claude (AgentLB)');
        const claudeEnv = Object.fromEntries(t3.providerInstances['agentlb-claude'].environment.map((e) => [e.name, e]));
        assert.equal(claudeEnv.ANTHROPIC_API_KEY, undefined);
        assert.equal(claudeEnv.ANTHROPIC_CUSTOM_HEADERS.value, 'x-api-key: tc-oauth-key');
        assert.equal(claudeEnv.ANTHROPIC_CUSTOM_HEADERS.sensitive, true);

        assert.equal(t3.providerInstances['agentlb-codex'].driver, 'codex');
        assert.equal(
          t3.usageLimitSources.agentlb.url,
          `${url}/api/t3code/usage?claudeInstanceId=agentlb-claude&codexInstanceId=agentlb-codex`,
        );
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aborts on HTTP 401 auth rejection before writing any files and rolls back all files on malformed T3 settings.json', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-setup-rb-'));
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.t3', 'userdata'), { recursive: true });

    const origClaude = '{"keep":"original"}\n';
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), origClaude);

    try {
      // 1) HTTP 401 aborts cleanly without writing anything
      await withLoopbackServer(async (url) => {
        const res = await spawnAsync('bash', [SH_SCRIPT, '--url', url, '--key', 'tc-bad'], {
          env: cleanEnv({ HOME: home }),
        });
        assert.equal(res.status, 1);
        assert.equal(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), origClaude);
        assert.equal(fs.existsSync(path.join(home, '.config', 'agent-lb.env')), false);
      }, { status: 401 });

      // 1b) HTTP 401 from /api/t3code/usage also aborts cleanly even if /v1/models returned 200
      await withLoopbackServer(async (url) => {
        const res = await spawnAsync('bash', [SH_SCRIPT, '--url', url, '--key', 'tc-bad-usage'], {
          env: cleanEnv({ HOME: home }),
        });
        assert.equal(res.status, 1);
        assert.equal(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), origClaude);
        assert.equal(fs.existsSync(path.join(home, '.config', 'agent-lb.env')), false);
      }, { status: 200, usageStatus: 401 });

      // 2) Malformed settings.json triggers rollback of every previously written file
      fs.writeFileSync(path.join(home, '.t3', 'userdata', 'settings.json'), '{ broken json');
      await withLoopbackServer(async (url) => {
        const res = await spawnAsync('bash', [SH_SCRIPT, '--url', url, '--key', 'tc-good'], {
          env: cleanEnv({ HOME: home }),
        });
        assert.notEqual(res.status, 0);
        assert.equal(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), origClaude);
        assert.equal(fs.existsSync(path.join(home, '.config', 'agent-lb.env')), false);
        assert.equal(fs.readFileSync(path.join(home, '.t3', 'userdata', 'settings.json'), 'utf8'), '{ broken json');
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('setup/t3code-setup.ps1 contains required common-inlining markers and T3 Code configuration blocks', () => {
    const ps1 = fs.readFileSync(PS1_SCRIPT, 'utf8');
    assert.ok(ps1.includes('# __AGENTLB_COMMON_PS1_BEGIN__'));
    assert.ok(ps1.includes('# __AGENTLB_COMMON_PS1_END__'));
    assert.ok(ps1.includes('__AGENT_LB_URL__'));
    assert.ok(ps1.includes('/api/t3code/usage'));
    assert.ok(ps1.includes("providerInstances"));
    assert.ok(ps1.includes("textGenerators"));
    assert.ok(ps1.includes("usageLimitSources"));
    assert.ok(ps1.includes('[Rollback]'));
  });

  it('works identically via python3 fallback when node is unavailable on PATH', {
    skip: spawnSync('python3', ['--version']).status !== 0,
  }, async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-setup-py-'));
    const home = path.join(tmpRoot, 'home');
    const shimBin = path.join(tmpRoot, 'bin');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(shimBin, { recursive: true });
    // Expose essential POSIX tools + curl + python3, deliberately omitting node
    for (const tool of ['bash', 'sh', 'sed', 'grep', 'cat', 'cp', 'mv', 'rm', 'mkdir', 'chmod', 'mktemp', 'dirname', 'date', 'stat', 'curl', 'python3']) {
      const real = findRealBin(tool);
      if (fs.existsSync(real)) {
        fs.symlinkSync(real, path.join(shimBin, tool));
      }
    }
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), '{"provider":{"existing":{"name":"Keep"}}}\n');

    try {
      await withLoopbackServer(async (url) => {
        const res = await spawnAsync('bash', [SH_SCRIPT, '--url', url, '--key', 'tc-py-key'], {
          env: cleanEnv({ HOME: home, PATH: shimBin }),
        });
        assert.equal(res.status, 0, `python3 run failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);

        const t3 = JSON.parse(fs.readFileSync(path.join(home, '.t3', 'userdata', 'settings.json'), 'utf8'));
        assert.equal(t3.providerInstances.claudeAgent.driver, 'claudeAgent');
        assert.equal(t3.providerInstances.codex.driver, 'codex');
        assert.equal(t3.textGenerators.agentlb.baseUrl, `${url}/v1`);
        assert.equal(t3.usageLimitSources.agentlb.url, `${url}/api/t3code/usage`);

        const oc = JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8'));
        assert.equal(oc.provider.existing.name, 'Keep');
        assert.equal(oc.provider.agentlb.options.baseURL, `${url}/v1`);
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('main all-in-one installers (setup.sh, setup.js, setup.ps1) and dashboard auto-detect and uninstall T3 Code', async () => {
    execFileSync('bash', ['-n', path.resolve('setup/setup.sh')]);
    const templateHtml = fs.readFileSync(path.resolve('src/dashboard/template.html'), 'utf8');
    const autoMatches = templateHtml.match(/Auto-wykrywane aplikacje:<\/span> T3 Code,/g) || [];
    assert.equal(autoMatches.length, 2, 'both Bash and Windows PowerShell hero sections must list T3 Code under Auto-wykrywane aplikacje');

    const setupPs1 = fs.readFileSync(path.resolve('setup/setup.ps1'), 'utf8');
    assert.ok(setupPs1.includes('# T3 Code'));
    assert.ok(setupPs1.includes('/api/t3code/usage'));

    // Verify setup.js auto-detects ~/.t3 when present and cleans it on --uninstall
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3code-autodetect-'));
    const home = path.join(tmpRoot, 'home');
    fs.mkdirSync(path.join(home, '.t3', 'userdata'), { recursive: true });
    const t3SettingsPath = path.join(home, '.t3', 'userdata', 'settings.json');
    fs.writeFileSync(t3SettingsPath, JSON.stringify({
      enableProviderUpdateChecks: false,
      providerInstances: {
        claudeAgent: { driver: 'claudeAgent', environment: [{ name: 'KEEP_ME', value: '1', sensitive: false }] },
      },
    }, null, 2) + '\n');

    try {
      await withLoopbackServer(async (url) => {
        const env = cleanEnv({ HOME: home });
        const install = await spawnAsync(
          process.execPath,
          [path.resolve('setup/setup.js'), '--url', url, '--key', 'tc-auto-key', '--no-install'],
          { env },
        );
        assert.equal(install.status, 0, `setup.js failed:\nstdout: ${install.stdout}\nstderr: ${install.stderr}`);
        assert.match(install.stdout, /T3 Code/);

        const afterInstall = JSON.parse(fs.readFileSync(t3SettingsPath, 'utf8'));
        assert.equal(afterInstall.enableProviderUpdateChecks, false);
        assert.equal(afterInstall.textGenerators.agentlb.baseUrl, `${url}/v1`);
        assert.equal(afterInstall.usageLimitSources.agentlb.url, `${url}/api/t3code/usage`);
        assert.ok(afterInstall.providerInstances.claudeAgent.environment.some((e) => e.name === 'KEEP_ME'));
        assert.ok(afterInstall.providerInstances.claudeAgent.environment.some((e) => e.name === 'ANTHROPIC_BASE_URL' && e.value === url));

        const uninstall = await spawnAsync(
          process.execPath,
          [path.resolve('setup/setup.js'), '--uninstall'],
          { env },
        );
        assert.equal(uninstall.status, 0, uninstall.stderr);
        const afterUninstall = JSON.parse(fs.readFileSync(t3SettingsPath, 'utf8'));
        assert.equal(afterUninstall.enableProviderUpdateChecks, false);
        assert.equal(afterUninstall.textGenerators.agentlb, undefined);
        assert.equal(afterUninstall.usageLimitSources.agentlb, undefined);
        assert.ok(afterUninstall.providerInstances.claudeAgent.environment.some((e) => e.name === 'KEEP_ME'));
        assert.ok(!afterUninstall.providerInstances.claudeAgent.environment.some((e) => e.name === 'ANTHROPIC_BASE_URL'));
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
