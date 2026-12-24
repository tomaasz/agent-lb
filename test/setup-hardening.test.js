import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// Both code paths users actually hit: setup.js (git clone / node present next
// to the script) and the pure-bash fallback (`curl .../setup.sh | bash`).
const installers = [
  { name: 'setup.js', run: (args, env) => execFileAsync(process.execPath, ['setup/setup.js', ...args], { env }) },
  {
    name: 'setup.sh (bash fallback)',
    run: (args, env) => execFileAsync('bash', ['setup/setup.sh', '--no-install', ...args], { env: { ...env, SETUP_FORCE_BASH: '1' } }),
  },
];

function childEnv(home) {
  const env = { ...process.env, HOME: home, AGENT_LB_TEST: '1' };
  for (const name of [
    'CLAUDE_LB_API_KEY', 'AGENT_LB_API_KEY', 'AGENTLB_API_KEY', 'CODEX_LB_API_KEY',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'AGENT_LB_URL', 'AGENTLB_URL', 'CLAUDE_LB_URL',
  ]) delete env[name];
  return env;
}

function parseToml(file) {
  const r = spawnSync('python3', ['-c', 'import json,sys,tomllib; print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))', file]);
  assert.equal(r.status, 0, `invalid TOML in ${file}: ${r.stderr}`);
  return JSON.parse(r.stdout.toString());
}

async function listBackups(dir) {
  return (await fs.readdir(dir)).filter(n => /\.bak-/.test(n)).sort();
}

test('setup hardening', async t => {
  const statusServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({
        data: [
          { id: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash High' },
          { id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214' },
        ],
      }));
      return;
    }
    res.end('{}');
  });
  await new Promise(resolve => statusServer.listen(0, '127.0.0.1', resolve));
  const proxyUrl = `http://127.0.0.1:${statusServer.address().port}`;
  const key = 'tc-hardening-test-key';

  try {
    for (const installer of installers) {
      await t.test(`${installer.name}: no global OPENAI_*, codex-lb default provider, one backup per file`, async () => {
        const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-lb-hardening-'));
        const env = childEnv(home);
        try {
          await fs.writeFile(path.join(home, '.bashrc'), '# user bashrc\n');
          await fs.mkdir(path.join(home, '.claude'), { recursive: true });
          await fs.writeFile(path.join(home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }));
          await fs.mkdir(path.join(home, '.codex'), { recursive: true });
          const tomlPath = path.join(home, '.codex', 'config.toml');
          // Layout written by earlier installer versions: [profiles.codexlb] inside config.toml,
          // which Codex >= 0.160 rejects when --profile is used.
          await fs.writeFile(tomlPath, 'model = "o3"\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n\n'
            + '# >>> codexlb >>> (zarzadzane przez setup)\n[model_providers.codex-lb]\nname = "openai"\n'
            + 'base_url = "http://old.example/backend-api/codex"\n\n[profiles.codexlb]\nmodel = "gpt-5.6-sol"\n'
            + 'model_provider = "codex-lb"\n# <<< codexlb <<<\n');

          for (let i = 0; i < 3; i++) await installer.run(['--url', proxyUrl, '--key', key], env);

          const envFile = await fs.readFile(path.join(home, '.config', 'agent-lb.env'), 'utf8');
          assert.match(envFile, new RegExp(`^export AGENT_LB_API_KEY='${key}'$`, 'm'));
          assert.match(envFile, new RegExp(`^export CODEX_LB_API_KEY='${key}'$`, 'm'));
          assert.doesNotMatch(envFile, /OPENAI_|ANTHROPIC_BASE_URL|ANTHROPIC_API_KEY=|ANTHROPIC_CUSTOM_HEADERS|CODEX_BASE_URL/);

          const toml = await fs.readFile(tomlPath, 'utf8');
          assert.ok(toml.startsWith('# >>> codexlb-default >>>'), 'default profile block must precede all tables');
          assert.equal(toml.match(/codexlb-default >>>/g).length, 1, 're-runs must not duplicate the block');
          assert.equal(toml.match(/\[model_providers\.codex-lb\]/g).length, 1);
          const parsed = parseToml(tomlPath);
          assert.equal(parsed.profile, undefined, 'Codex >= 0.160 rejects a top-level profile selector');
          assert.equal(parsed.profiles, undefined, 'legacy [profiles.*] tables removed');
          assert.equal(parsed.model_provider, 'codex-lb', 'plain `codex` goes through AgentLB');
          assert.equal(parsed.model, 'o3', 'user top-level keys preserved');
          assert.equal(parsed.mcp_servers.docs.command, 'docs-mcp');
          assert.equal(parsed.model_providers['codex-lb'].base_url, `${proxyUrl}/backend-api/codex`);
          assert.equal(parsed.model_providers['codex-lb'].env_key, 'CODEX_LB_API_KEY');
          const profilePath = path.join(home, '.codex', 'codexlb.config.toml');
          const profile = parseToml(profilePath);
          assert.equal(profile.model_provider, 'codex-lb');
          assert.equal(profile.model, 'gpt-5.6-sol');

          assert.deepEqual(await listBackups(path.join(home, '.claude')), ['settings.json.bak-agent-lb']);
          assert.deepEqual(
            JSON.parse(await fs.readFile(path.join(home, '.claude', 'settings.json.bak-agent-lb'), 'utf8')),
            { theme: 'dark' },
            'the single backup is the pre-AgentLB original, without the key',
          );
          assert.deepEqual(await listBackups(path.join(home, '.codex')), ['config.toml.bak-agent-lb']);
          assert.deepEqual(await listBackups(path.join(home, '.config')), []);

          const bashrc = await fs.readFile(path.join(home, '.bashrc'), 'utf8');
          assert.equal(bashrc.match(/# agent-lb/g).length, 1);

          await installer.run(['--uninstall'], env);
          const after = await fs.readFile(tomlPath, 'utf8');
          assert.doesNotMatch(after, /codexlb|codex-lb/);
          assert.equal(parseToml(tomlPath).model, 'o3');
          await assert.rejects(fs.access(profilePath), 'managed profile file removed on uninstall');
        } finally {
          await fs.rm(home, { recursive: true, force: true });
        }
      });

      await t.test(`${installer.name}: user's own default Codex profile is left alone`, async () => {
        const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-lb-hardening-'));
        try {
          await fs.mkdir(path.join(home, '.codex'), { recursive: true });
          const tomlPath = path.join(home, '.codex', 'config.toml');
          await fs.writeFile(tomlPath, 'profile = "work"\n\n[profiles.work]\nmodel = "o3"\n');
          const out = await installer.run(['--url', proxyUrl, '--key', key], childEnv(home));
          assert.match(out.stdout, /codex --profile codexlb/);
          const parsed = parseToml(tomlPath);
          assert.equal(parsed.profile, 'work');
          assert.equal(parsed.model_provider, undefined, 'user default left alone');
          assert.ok(parsed.model_providers['codex-lb'], 'provider still defined');
          assert.equal(parseToml(path.join(home, '.codex', 'codexlb.config.toml')).model_provider, 'codex-lb',
            'codexlb stays available explicitly via --profile');
        } finally {
          await fs.rm(home, { recursive: true, force: true });
        }
      });

      await t.test(`${installer.name}: uninstall cleans VS Code Server settings and reports legacy backups`, async () => {
        const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-lb-hardening-'));
        const env = childEnv(home);
        try {
          const machineDir = path.join(home, '.vscode-server', 'data', 'Machine');
          await fs.mkdir(machineDir, { recursive: true });
          await fs.writeFile(path.join(machineDir, 'settings.json'), JSON.stringify({ 'editor.fontSize': 14 }));
          await installer.run(['--url', proxyUrl, '--key', key], env);
          assert.ok((await fs.readFile(path.join(machineDir, 'settings.json'), 'utf8')).includes(key));

          const legacy = path.join(home, '.claude', 'settings.json.bak-1700000000000');
          await fs.writeFile(legacy, JSON.stringify({ env: { ANTHROPIC_API_KEY: key } }));

          const out = await installer.run(['--uninstall'], env);
          const vs = JSON.parse(await fs.readFile(path.join(machineDir, 'settings.json'), 'utf8'));
          assert.ok(!JSON.stringify(vs).includes(key), 'key removed from VS Code Server settings');
          assert.equal(vs['editor.fontSize'], 14);
          assert.match(out.stdout, /settings\.json\.bak-1700000000000/);
          await fs.access(legacy); // reported, never deleted automatically
        } finally {
          await fs.rm(home, { recursive: true, force: true });
        }
      });

      await t.test(`${installer.name}: auto-detects and configures IDEs, OpenCode, Aider, OpenClaw and Herdr only when present`, async () => {
        const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-lb-apps-'));
        const fakeBin = path.join(home, 'fake-bin');
        const herdrLog = path.join(home, 'herdr.log');
        await fs.mkdir(fakeBin, { recursive: true });
        await fs.writeFile(
          path.join(fakeBin, 'herdr'),
          `#!/bin/sh\necho "$@" >> "${herdrLog}"\nexit 0\n`,
          { mode: 0o755 },
        );
        // Minimal safe PATH so host-installed hermes/opencode/etc. don't skew detection.
        const env = { ...childEnv(home), PATH: `${fakeBin}:/usr/bin:/bin` };
        try {
          await fs.mkdir(path.join(home, '.config', 'Cursor', 'User'), { recursive: true });
          // JSONC with comments, URL containing '//' inside a string, and trailing comma.
          await fs.writeFile(
            path.join(home, '.config', 'Cursor', 'User', 'settings.json'),
            '{\n  // user comment\n  "editor.fontSize": 15,\n  "custom.endpoint": "https://example.test/api//v1",\n}\n',
          );
          await fs.mkdir(path.join(home, '.config', 'Antigravity', 'User'), { recursive: true });
          // Malformed IDE settings must be skipped, never wiped to {}.
          await fs.mkdir(path.join(home, '.config', 'VSCodium', 'User'), { recursive: true });
          await fs.writeFile(path.join(home, '.config', 'VSCodium', 'User', 'settings.json'), '{ broken json');
          await fs.mkdir(path.join(home, '.config', 'opencode'), { recursive: true });
          await fs.writeFile(
            path.join(home, '.config', 'opencode', 'opencode.json'),
            JSON.stringify({ provider: { other: { options: { baseURL: 'https://other.example/v1' } } } }),
          );
          await fs.mkdir(path.join(home, '.local', 'share', 'opencode'), { recursive: true });
          await fs.writeFile(
            path.join(home, '.local', 'share', 'opencode', 'auth.json'),
            JSON.stringify({ other: { type: 'api', key: 'keep-me' } }),
          );
          await fs.mkdir(path.join(home, '.openclaw'), { recursive: true });
          await fs.writeFile(
            path.join(home, '.openclaw', 'openclaw.json'),
            JSON.stringify({ models: { providers: { other: { baseUrl: 'https://other.example/v1' } } } }),
          );
          await fs.writeFile(path.join(home, '.aider.conf.yml'), 'dark-mode: true\nmodel: custom/my-model\n');

          for (let i = 0; i < 2; i++) await installer.run(['--url', proxyUrl, '--key', key], env);

          // Detected IDEs configured; JSONC preserved; malformed IDE untouched; absent Windsurf/Hermes untouched.
          for (const ide of ['Cursor', 'Antigravity']) {
            const vs = JSON.parse(await fs.readFile(path.join(home, '.config', ide, 'User', 'settings.json'), 'utf8'));
            assert.equal(vs['claudeCode.disableLoginPrompt'], true);
            assert.ok(vs['claudeCode.environmentVariables'].some(e => e.name === 'ANTHROPIC_BASE_URL' && e.value === proxyUrl));
          }
          const cursorInstalled = JSON.parse(await fs.readFile(path.join(home, '.config', 'Cursor', 'User', 'settings.json'), 'utf8'));
          assert.equal(cursorInstalled['editor.fontSize'], 15);
          assert.equal(cursorInstalled['custom.endpoint'], 'https://example.test/api//v1');
          assert.equal(
            await fs.readFile(path.join(home, '.config', 'VSCodium', 'User', 'settings.json'), 'utf8'),
            '{ broken json',
            'malformed IDE settings.json must not be overwritten',
          );
          await assert.rejects(fs.access(path.join(home, '.config', 'Windsurf')));
          await assert.rejects(fs.access(path.join(home, '.hermes')));

          // OpenCode configured with dynamic Gemini model from /v1/models and private auth.json.
          const ocCfg = JSON.parse(await fs.readFile(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8'));
          assert.equal(ocCfg.provider.agentlb.options.baseURL, `${proxyUrl}/v1`);
          assert.equal(ocCfg.provider.agentlb.options.apiKey, key);
          assert.equal(ocCfg.provider.other.options.baseURL, 'https://other.example/v1');
          assert.ok(ocCfg.provider.agentlb.models['gemini-3.8-flash-high']);
          const ocAuthPath = path.join(home, '.local', 'share', 'opencode', 'auth.json');
          assert.equal((await fs.stat(ocAuthPath)).mode & 0o777, 0o600);
          assert.equal(JSON.parse(await fs.readFile(ocAuthPath, 'utf8')).agentlb.key, key);

          // Aider preserves user model and settings, idempotent managed block.
          const aiderYml = await fs.readFile(path.join(home, '.aider.conf.yml'), 'utf8');
          assert.match(aiderYml, /^dark-mode: true$/m);
          assert.match(aiderYml, /^model: custom\/my-model$/m);
          assert.equal((aiderYml.match(/# >>> agentlb/g) || []).length, 1);
          assert.doesNotMatch(aiderYml, /gpt-5\.6-sol/, 'user model must not be overridden');

          // OpenClaw configured privately.
          const clawPath = path.join(home, '.openclaw', 'openclaw.json');
          assert.equal((await fs.stat(clawPath)).mode & 0o777, 0o600);
          assert.equal(JSON.parse(await fs.readFile(clawPath, 'utf8')).models.providers.agentlb.baseUrl, `${proxyUrl}/v1`);

          // Herdr integrations invoked for detected agents.
          const herdrCalls = await fs.readFile(herdrLog, 'utf8');
          assert.match(herdrCalls, /integration install claude/);
          assert.match(herdrCalls, /integration install codex/);
          assert.match(herdrCalls, /integration install opencode/);

          // Now create ~/.hermes, re-run install to verify Hermes .env config + private mode.
          await fs.mkdir(path.join(home, '.hermes'), { recursive: true });
          await fs.writeFile(path.join(home, '.hermes', '.env'), 'OTHER_VAR=keep\n');
          await installer.run(['--url', proxyUrl, '--key', key], env);
          const hermesEnvPath = path.join(home, '.hermes', '.env');
          assert.equal((await fs.stat(hermesEnvPath)).mode & 0o777, 0o600);
          const hermesInstalled = await fs.readFile(hermesEnvPath, 'utf8');
          assert.match(hermesInstalled, /^OTHER_VAR=keep$/m);
          assert.match(hermesInstalled, new RegExp(`^AGENT_LB_API_KEY="?${key}"?$`, 'm'));

          // Uninstall cleans Cursor/Antigravity (including hideOnboarding), Aider, OpenCode, OpenClaw, and Hermes while keeping user data.
          await installer.run(['--uninstall'], env);
          const cursorAfter = JSON.parse(await fs.readFile(path.join(home, '.config', 'Cursor', 'User', 'settings.json'), 'utf8'));
          assert.equal(cursorAfter['claudeCode.environmentVariables'], undefined);
          assert.equal(cursorAfter['claudeCode.hideOnboarding'], undefined);
          assert.equal(cursorAfter['editor.fontSize'], 15);
          const aiderAfter = await fs.readFile(path.join(home, '.aider.conf.yml'), 'utf8');
          assert.doesNotMatch(aiderAfter, /# >>> agentlb/);
          assert.match(aiderAfter, /dark-mode: true/);
          const ocCfgAfter = JSON.parse(await fs.readFile(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8'));
          assert.equal(ocCfgAfter.provider.agentlb, undefined);
          assert.equal(ocCfgAfter.provider.other.options.baseURL, 'https://other.example/v1');
          const ocAuthAfter = JSON.parse(await fs.readFile(ocAuthPath, 'utf8'));
          assert.equal(ocAuthAfter.agentlb, undefined);
          assert.equal(ocAuthAfter.other.key, 'keep-me');
          const clawAfter = JSON.parse(await fs.readFile(clawPath, 'utf8'));
          assert.equal(clawAfter.models.providers.agentlb, undefined);
          assert.equal(clawAfter.models.providers.other.baseUrl, 'https://other.example/v1');
          const hermesAfter = await fs.readFile(hermesEnvPath, 'utf8');
          assert.match(hermesAfter, /^OTHER_VAR=keep$/m);
          assert.doesNotMatch(hermesAfter, /AGENT_LB_/);
        } finally {
          await fs.rm(home, { recursive: true, force: true });
        }
      });

      await t.test(`${installer.name}: wires Grok through the station key and keeps a personal login`, async () => {
        const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-lb-grok-setup-'));
        // Host PATH may already contain grok. Detection must follow files in this home.
        const env = { ...childEnv(home), PATH: '/usr/bin:/bin' };
        const cfg = path.join(home, '.grok', 'config.toml');
        try {
          await installer.run(['--url', proxyUrl, '--key', key], env);
          await assert.rejects(fs.access(cfg), 'Grok config is not created when Grok is absent');

          await fs.mkdir(path.join(home, '.grok'), { recursive: true });
          await fs.writeFile(cfg, '[cli]\nchannel = "unified"\n');
          const wired = await installer.run(['--url', proxyUrl, '--key', key], env);
          let toml = await fs.readFile(cfg, 'utf8');
          assert.match(toml, /\[cli\]/);
          assert.match(toml, /channel = "unified"/);
          assert.match(toml, /# >>> agentlb-grok >>>/);
          assert.equal((toml.match(/# >>> agentlb-grok >>>/g) || []).length, 1);
          assert.match(toml, /\[model\."agentlb-grok"\]/);
          assert.match(toml, /model = "grok-4\.7"/);
          assert.match(toml, /\[model\."deepseek-v4\.1-flash-1214"\]/);
          assert.match(toml, /model = "deepseek-v4\.1-flash-1214"/);
          const parsedGrok = parseToml(cfg);
          assert.equal(parsedGrok.model['deepseek-v4.1-flash-1214'].base_url, `${proxyUrl}/v1`);
          assert.equal(parsedGrok.model['deepseek-v4.1-flash-1214'].env_key, 'AGENT_LB_API_KEY');
          assert.equal(parsedGrok.model['deepseek-v4.1-flash-1214'].api_backend, 'chat_completions');
          assert.ok(toml.includes(`base_url = "${proxyUrl}/v1"`));
          assert.match(toml, /env_key = "AGENT_LB_API_KEY"/);
          assert.match(toml, /api_backend = "chat_completions"/);
          assert.match(toml, /default = "agentlb-grok"/);
          assert.doesNotMatch(toml, new RegExp(key));
          assert.match(wired.stdout, /klucza stacji/);
          const envFile = await fs.readFile(path.join(home, '.config', 'agent-lb.env'), 'utf8');
          assert.doesNotMatch(envFile, /XAI_API_KEY/);
          assert.equal((await fs.stat(cfg)).mode & 0o777, 0o600);
          await installer.run(['--url', proxyUrl, '--key', key], env);
          toml = await fs.readFile(cfg, 'utf8');
          assert.equal((toml.match(/# >>> agentlb-grok >>>/g) || []).length, 1, 're-run must not duplicate the Grok block');
          await installer.run(['--uninstall'], env);
          toml = await fs.readFile(cfg, 'utf8');
          assert.match(toml, /channel = "unified"/);
          assert.doesNotMatch(toml, /agentlb-grok/);

          await fs.writeFile(cfg, '[cli]\nchannel = "unified"\n\n[models]\ndefault = "grok-4.7"\n');
          await fs.writeFile(path.join(home, '.grok', 'auth.json'), '{"cursor::session":{}}\n', { mode: 0o600 });
          const kept = await installer.run(['--url', proxyUrl, '--key', key], env);
          toml = await fs.readFile(cfg, 'utf8');
          assert.match(toml, /default = "grok-4\.7"/);
          assert.doesNotMatch(toml, /default = "agentlb-grok"/);
          assert.match(toml, /\[model\."agentlb-grok"\]/);
          assert.match(toml, /channel = "unified"/);
          assert.match(kept.stdout, /zalogowany/);
          await installer.run(['--uninstall'], env);
          toml = await fs.readFile(cfg, 'utf8');
          assert.match(toml, /default = "grok-4\.7"/);
          assert.match(toml, /channel = "unified"/);
          assert.doesNotMatch(toml, /agentlb-grok/);
          assert.equal(JSON.parse(await fs.readFile(path.join(home, '.grok', 'auth.json'), 'utf8'))['cursor::session'] != null, true);
        } finally {
          await fs.rm(home, { recursive: true, force: true });
        }
      });
    }

    await t.test('setup.sh does not mass-kill codex or install system packages silently', async () => {
      const src = await fs.readFile('setup/setup.sh', 'utf8');
      assert.doesNotMatch(src, /killall/);
      assert.doesNotMatch(src, /^\s*(if\s+|elif\s+)?sudo\s+npm/m, 'sudo npm may be suggested, never run');
      assert.match(src, /INSTALL_NODE" -ne 1/);
      const js = await fs.readFile('setup/setup.js', 'utf8');
      assert.doesNotMatch(js, /sudo npm install -g \$\{pkgName\}`,/);
    });

    await t.test('setup.ps1 stays compatible with Windows PowerShell 5.1 and BOM-free UTF-8', async () => {
      const ps1 = await fs.readFile('setup/setup.ps1', 'utf8');
      assert.ok(!ps1.startsWith('\uFEFF'), 'setup.ps1 must not start with UTF-8 BOM');
      assert.doesNotMatch(ps1, /ConvertFrom-Json[^\n]*-AsHashtable/, 'Windows PowerShell 5.1 lacks -AsHashtable');
      assert.doesNotMatch(ps1, /Set-Content[^\n]*-Encoding\s+utf8\b/i, 'Set-Content -Encoding utf8 writes a BOM on PowerShell 5.1');
      assert.doesNotMatch(ps1, /&\s*wsl\.exe\s+-l/i, 'setup.ps1 must not invoke wsl.exe -l stub on machines without WSL installed');
      assert.match(ps1, /HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss/, 'setup.ps1 should read installed WSL distros from the Lxss registry key');
    });
  } finally {
    await new Promise(resolve => statusServer.close(resolve));
  }
});

test('dashboard install commands pass the station key via environment, not argv', async () => {
  const src = await fs.readFile('src/dashboard.js', 'utf8');
  assert.doesNotMatch(src, /\| bash -s -- --key/);
  assert.doesNotMatch(src, /\| node - --key/);
  assert.doesNotMatch(src, /\.sh --key ' \+/);
});

test('jcode sandbox hides .env files but keeps templates visible', async t => {
  const script = await fs.readFile('setup/jcode-setup.sh', 'utf8');
  const m = script.match(/cat > "\$HOME\/bin\/jcode-sandboxed" <<'__JCODE_EOF__'\n([\s\S]*?)\n__JCODE_EOF__/);
  assert.ok(m, 'embedded jcode-sandboxed found');
  if (spawnSync('bwrap', ['--version']).status !== 0) {
    t.skip('bwrap not installed');
    return;
  }
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-lb-jcode-'));
  try {
    const wrapper = path.join(home, 'jcode-sandboxed');
    await fs.writeFile(wrapper, m[1], { mode: 0o755 });
    await fs.mkdir(path.join(home, '.jcode', 'builds'), { recursive: true });
    const ws = path.join(home, 'proj');
    await fs.mkdir(path.join(ws, 'app'), { recursive: true });
    await fs.mkdir(path.join(ws, '.env-dir-venv', '.env'), { recursive: true });
    await fs.writeFile(path.join(ws, '.env'), 'DB_PASSWORD=sekret\n');
    await fs.writeFile(path.join(ws, 'app', '.env.local'), 'TOKEN=sekret\n');
    await fs.writeFile(path.join(ws, '.env.example'), 'DB_PASSWORD=\n');
    const env = { PATH: process.env.PATH, HOME: home };
    const r = spawnSync(wrapper, ['-w', ws, '--shell', '--', '-c',
      'wc -c < .env; wc -c < app/.env.local; cat .env.example; test -d .env-dir-venv/.env && echo DIR_OK'], { env });
    if (r.status !== 0 && /namespace|Operation not permitted/i.test(r.stderr.toString())) {
      t.skip('user namespaces unavailable');
      return;
    }
    assert.equal(r.status, 0, r.stderr.toString());
    assert.equal(r.stdout.toString(), '0\n0\nDB_PASSWORD=\nDIR_OK\n');

    const shown = spawnSync(wrapper, ['-w', ws, '--shell', '--', '-c', 'cat .env'], { env: { ...env, JCODE_SHOW_ENV_FILES: '1' } });
    assert.equal(shown.stdout.toString(), 'DB_PASSWORD=sekret\n');
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
