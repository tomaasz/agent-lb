import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createDefaultConfig,
  loadOrCreateConfig,
  parseEnvList,
  parseEnvPort,
  seedDefaultConfigFromEnv,
  validateConfigCandidate,
} from '../src/config.js';
import { isLocalHostHeader, resolveSetupOrigin } from '../src/server.js';

const ROOT = path.resolve(import.meta.dirname, '..');

describe('Phase 16 self-hosting bootstrap, env contracts & packaging (HOST-01..03)', () => {
  it('parseEnvPort validates TCP ports 1..65535 and rejects invalid values', () => {
    assert.equal(parseEnvPort({ AGENT_LB_PORT: '3456' }), 3456);
    assert.equal(parseEnvPort({ AGENT_LB_PORT: ' 8443 ' }), 8443);
    assert.equal(parseEnvPort({ CLAUDE_LB_PORT: '4000' }), 4000);
    assert.equal(parseEnvPort({ AGENT_LB_PORT: '4001', CLAUDE_LB_PORT: '4000' }), 4001);
    assert.equal(parseEnvPort({ AGENT_LB_PORT: '0' }), null);
    assert.equal(parseEnvPort({ AGENT_LB_PORT: '65536' }), null);
    assert.equal(parseEnvPort({ AGENT_LB_PORT: 'abc' }), null);
    assert.equal(parseEnvPort({ AGENT_LB_PORT: '3456;id' }), null);
    assert.equal(parseEnvPort({}), null);
  });

  it('parseEnvList trims and deduplicates comma-separated values', () => {
    assert.deepEqual(
      parseEnvList(' agent-lb.example.com, proxy.example.com , agent-lb.example.com, '),
      ['agent-lb.example.com', 'proxy.example.com'],
    );
    assert.deepEqual(parseEnvList(''), []);
    assert.deepEqual(parseEnvList(null), []);
  });

  it('seedDefaultConfigFromEnv seeds valid self-hosting env vars and ignores unsafe publicUrl', () => {
    const cfg = seedDefaultConfigFromEnv(createDefaultConfig(), {
      AGENT_LB_PORT: '4123',
      AGENT_LB_ALLOWED_HOSTS: 'proxy.example.com, alt.example.com',
      AGENT_LB_TRUSTED_PROXIES: '127.0.0.1, ::1, 172.16.0.0/12',
      AGENT_LB_PUBLIC_URL: 'https://proxy.example.com/some/path',
    });
    assert.equal(cfg.proxy.port, 4123);
    assert.deepEqual(cfg.proxy.allowedHosts, ['proxy.example.com', 'alt.example.com']);
    assert.deepEqual(cfg.proxy.trustedProxies, ['127.0.0.1', '::1', '172.16.0.0/12']);
    assert.equal(cfg.proxy.webAuth.publicUrl, 'https://proxy.example.com');

    // Cleartext http:// or credential-bearing URLs must NOT be seeded into webAuth.publicUrl
    for (const badUrl of ['http://proxy.example.com', 'https://user:pass@proxy.example.com', 'not-a-url']) {
      const rejected = seedDefaultConfigFromEnv(createDefaultConfig(), { AGENT_LB_PUBLIC_URL: badUrl });
      assert.equal(rejected.proxy.webAuth, undefined, `must ignore unsafe publicUrl: ${badUrl}`);
    }

    // Invalid/scheme-bearing/wildcard allowedHosts and wildcard/malformed trustedProxies must be rejected
    const filtered = seedDefaultConfigFromEnv(createDefaultConfig(), {
      AGENT_LB_ALLOWED_HOSTS: 'https://proxy.example.com, *, bad/path, good.example.com, bad host',
      AGENT_LB_TRUSTED_PROXIES: '0.0.0.0/0, ::/0, ::ffff:0.0.0.0/96, not-an-ip, 127.0.0.1, 172.16.0.0/12',
    });
    assert.deepEqual(filtered.proxy.allowedHosts, ['good.example.com']);
    assert.deepEqual(filtered.proxy.trustedProxies, ['127.0.0.1', '172.16.0.0/12']);
  });

  it('loadOrCreateConfig bootstraps 0600 config on empty dir without logging plaintext apiKey by default', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lb-bootstrap-'));
    const cfgPath = path.join(tmpDir, 'agent-lb.json');
    const saved = {};
    const keys = [
      'AGENT_LB_CONFIG',
      'AGENT_LB_PORT',
      'AGENT_LB_ALLOWED_HOSTS',
      'AGENT_LB_TRUSTED_PROXIES',
      'AGENT_LB_PUBLIC_URL',
      'AGENT_LB_PRINT_INITIAL_KEY',
    ];
    for (const k of keys) saved[k] = process.env[k];

    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      process.env.AGENT_LB_CONFIG = cfgPath;
      process.env.AGENT_LB_PORT = '4567';
      process.env.AGENT_LB_ALLOWED_HOSTS = 'lb.example.com';
      process.env.AGENT_LB_TRUSTED_PROXIES = '127.0.0.1';
      process.env.AGENT_LB_PUBLIC_URL = 'https://lb.example.com';
      delete process.env.AGENT_LB_PRINT_INITIAL_KEY;

      const cfg = await loadOrCreateConfig();
      assert.ok(fs.existsSync(cfgPath), 'bootstrapped config file exists');
      assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600, 'config file mode is 0600');
      assert.match(cfg.proxy.apiKey, /^tc-[A-Za-z0-9_-]{20,}$/);
      assert.equal(cfg.proxy.port, 4567);
      assert.deepEqual(cfg.proxy.allowedHosts, ['lb.example.com']);
      assert.deepEqual(cfg.proxy.trustedProxies, ['127.0.0.1']);
      assert.equal(cfg.proxy.webAuth.publicUrl, 'https://lb.example.com');
      assert.equal(cfg.proxy.trustLoopback, false);
      assert.equal(cfg.proxy.trustTailnet, false);

      const output = logs.join('\n');
      assert.ok(!output.includes(cfg.proxy.apiKey), 'default bootstrap logs must never print plaintext master apiKey');
      assert.match(output, /Admin Key:/, 'bootstrap log mentions masked Admin Key');
    } finally {
      console.log = origLog;
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('AGENT_LB_ALLOWED_HOSTS authorizes matching hosts in isLocalHostHeader and resolveSetupOrigin', () => {
    const prev = process.env.AGENT_LB_ALLOWED_HOSTS;
    process.env.AGENT_LB_ALLOWED_HOSTS = 'allowed.example.com, second.example.com';
    try {
      assert.equal(isLocalHostHeader('allowed.example.com'), true);
      assert.equal(isLocalHostHeader('second.example.com:443'), true);
      assert.equal(isLocalHostHeader('unlisted.example.com'), false);

      const okOrigin = resolveSetupOrigin(
        {
          headers: { host: 'allowed.example.com', 'x-forwarded-proto': 'https' },
          socket: { remoteAddress: '127.0.0.1' },
        },
        { proxy: {} },
      );
      assert.deepEqual(okOrigin, { ok: true, origin: 'https://allowed.example.com' });

      const deniedOrigin = resolveSetupOrigin(
        {
          headers: { host: 'unlisted.example.com' },
          socket: { remoteAddress: '127.0.0.1' },
        },
        { proxy: {} },
      );
      assert.equal(deniedOrigin.ok, false);
      assert.equal(deniedOrigin.status, 400);
    } finally {
      if (prev === undefined) delete process.env.AGENT_LB_ALLOWED_HOSTS;
      else process.env.AGENT_LB_ALLOWED_HOSTS = prev;
    }

    const prevPublicUrl = process.env.AGENT_LB_PUBLIC_URL;
    process.env.AGENT_LB_PUBLIC_URL = 'https://env-origin.example.com';
    try {
      const envOrigin = resolveSetupOrigin(
        {
          headers: { host: 'evil.example.com', 'x-forwarded-host': 'spoof.example.com' },
          socket: { remoteAddress: '127.0.0.1' },
        },
        { proxy: {} },
      );
      assert.deepEqual(envOrigin, { ok: true, origin: 'https://env-origin.example.com' });
    } finally {
      if (prevPublicUrl === undefined) delete process.env.AGENT_LB_PUBLIC_URL;
      else process.env.AGENT_LB_PUBLIC_URL = prevPublicUrl;
    }
  });

  it('config.example.json is valid JSON and passes validateConfigCandidate()', () => {
    const raw = fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8');
    const parsed = JSON.parse(raw);
    assert.doesNotThrow(() => validateConfigCandidate(parsed));
    assert.equal(parsed.proxy.trustLoopback, false);
    assert.equal(parsed.proxy.trustTailnet, false);
    assert.equal(parsed.agy.enabled, false);
    assert.deepEqual(parsed.accounts, []);
  });

  it('Docker and reverse-proxy templates satisfy self-hosting & SSE/WebSocket contracts', () => {
    const dockerfile = fs.readFileSync(path.join(ROOT, 'docker/Dockerfile'), 'utf8');
    assert.match(dockerfile, /^ENV\s+AGENT_LB_BIND=0\.0\.0\.0\s*$/m);
    assert.ok(!/^ENV\s+AGENT_LB_HOST=0\.0\.0\.0\s*$/m.test(dockerfile), 'Dockerfile must not overload AGENT_LB_HOST with 0.0.0.0');
    assert.match(dockerfile, /HEALTHCHECK[\s\S]*\/ready/);
    assert.match(dockerfile, /^USER\s+node\s*$/m);

    const compose = fs.readFileSync(path.join(ROOT, 'docker/docker-compose.yml'), 'utf8');
    assert.match(compose, /AGENT_LB_BIND=\$\{AGENT_LB_BIND:-0\.0\.0\.0\}/);
    assert.match(compose, /agent-lb-data:\/data/);
    assert.match(compose, /127\.0\.0\.1:\$\{AGENT_LB_PORT:-3456\}/);
    assert.match(compose, /path:\s*\.\.\/\.env/);
    assert.match(compose, /^\s*-\s+AGENT_LB_ALLOWED_HOSTS\s*$/m);
    assert.match(compose, /^\s*-\s+AGENT_LB_PUBLIC_URL\s*$/m);
    assert.match(compose, /^\s*-\s+AGENT_LB_TRUSTED_PROXIES\s*$/m);

    const envExample = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    for (const key of [
      'AGENT_LB_BIND=',
      'AGENT_LB_PORT=',
      'AGENT_LB_CONFIG=',
      'AGENT_LB_ALLOWED_HOSTS=',
      'AGENT_LB_PUBLIC_URL=',
      'AGENT_LB_TRUSTED_PROXIES=',
      'AGENT_LB_DISABLE_AUTOUPDATE=1',
    ]) {
      assert.ok(envExample.includes(key), `.env.example must document ${key}`);
    }

    const caddy = fs.readFileSync(path.join(ROOT, 'docker/caddy/Caddyfile'), 'utf8');
    assert.match(caddy, /flush_interval\s+-1/);
    assert.match(caddy, /X-Forwarded-Proto/);
    assert.ok(!/^\s*encode\s+/m.test(caddy), 'Caddyfile must not enable blanket compression on SSE streams');

    const nginx = fs.readFileSync(path.join(ROOT, 'docker/nginx/agent-lb.conf'), 'utf8');
    assert.match(nginx, /proxy_buffering\s+off;/);
    assert.match(nginx, /proxy_set_header\s+Upgrade\s+\$http_upgrade;/);
    assert.match(nginx, /proxy_set_header\s+X-Forwarded-Proto\s+\$scheme;/);

    const traefik = fs.readFileSync(path.join(ROOT, 'docker/traefik/docker-compose.traefik.yml'), 'utf8');
    assert.match(traefik, /responseforwarding\.flushinterval=-1ms/);
    assert.match(traefik, /AGENT_LB_ALLOWED_HOSTS=/);
    assert.match(traefik, /AGENT_LB_PUBLIC_URL=https:\/\//);
  });

  it('.gitignore preserves all secret ignore rules while allowing only root .env.example', () => {
    for (const ignored of ['.env', '.env.local', '.env.production', 'prod.env', 'sub/.env.example', 'config.json', 'data/agent-lb.json']) {
      const r = spawnSync('git', ['check-ignore', '-q', ignored], { cwd: ROOT });
      assert.equal(r.status, 0, `${ignored} must remain gitignored`);
    }
    const exampleCheck = spawnSync('git', ['check-ignore', '-q', '.env.example'], { cwd: ROOT });
    assert.notEqual(exampleCheck.status, 0, '.env.example must NOT be gitignored');
  });

  it('docs/self-hosting.md exists with threat model and is linked from README.md and README.pl.md', () => {
    const guide = fs.readFileSync(path.join(ROOT, 'docs/self-hosting.md'), 'utf8');
    for (const term of ['Docker Compose', 'systemd', 'Caddy', 'Nginx', 'Traefik', 'trustLoopback', 'trustedProxies', 'MITM']) {
      assert.ok(guide.includes(term), `docs/self-hosting.md must cover ${term}`);
    }
    const readmeEn = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const readmePl = fs.readFileSync(path.join(ROOT, 'README.pl.md'), 'utf8');
    assert.ok(readmeEn.includes('docs/self-hosting.md'), 'README.md must link to docs/self-hosting.md');
    assert.ok(readmePl.includes('docs/self-hosting.md'), 'README.pl.md must link to docs/self-hosting.md');
  });
});
