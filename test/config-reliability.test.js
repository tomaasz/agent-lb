import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm, stat, lstat, unlink, utimes, rename } from 'node:fs/promises';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import * as configMod from '../src/config.js';
import { getUpstreamProxy, setUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

async function withTempConfig(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-config-rel-'));
  const configPath = join(dir, 'agent-lb.json');
  const prevConfig = process.env.AGENT_LB_CONFIG;
  const prevHttpsProxy = process.env.HTTPS_PROXY;
  const prevHttpsProxyLower = process.env.https_proxy;
  const prevAllProxy = process.env.ALL_PROXY;
  const prevAllProxyLower = process.env.all_proxy;
  process.env.AGENT_LB_CONFIG = configPath;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.ALL_PROXY;
  delete process.env.all_proxy;
  resetUpstreamProxy();
  try {
    return await fn({ dir, configPath });
  } finally {
    resetUpstreamProxy();
    if (prevConfig === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = prevConfig;
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
    if (prevHttpsProxyLower === undefined) delete process.env.https_proxy;
    else process.env.https_proxy = prevHttpsProxyLower;
    if (prevAllProxy === undefined) delete process.env.ALL_PROXY;
    else process.env.ALL_PROXY = prevAllProxy;
    if (prevAllProxyLower === undefined) delete process.env.all_proxy;
    else process.env.all_proxy = prevAllProxyLower;
    await rm(dir, { recursive: true, force: true });
  }
}

test('REL-01: validateConfigCandidate rejects invalid root, proxy, fallbackPolicy, and upstreamProxy with AGENTLB_INVALID_CONFIG', () => {
  assert.equal(configMod.AGENTLB_INVALID_CONFIG, 'AGENTLB_INVALID_CONFIG');
  assert.equal(typeof configMod.validateConfigCandidate, 'function');

  for (const bad of [
    null,
    'string',
    123,
    [],
    { proxy: null },
    { proxy: [] },
    { proxy: 'bad' },
    { fallbackPolicy: { mode: 'invalid-mode' } },
    { fallbackPolicy: { mode: 'explicit', rules: 'not-array' } },
    { upstreamProxy: 'socks5://proxy.example:1080' },
    { upstreamProxy: 'https://proxy.example:443' },
    { upstreamProxy: 'http://[::1' },
    { upstreamProxy: 'http://proxy.example:99999' },
  ]) {
    assert.throws(
      () => configMod.validateConfigCandidate(bad),
      (err) => err instanceof Error && err.code === 'AGENTLB_INVALID_CONFIG' && err.statusCode === 400,
    );
  }

  const valid = configMod.validateConfigCandidate({
    proxy: { port: 3456 },
    fallbackPolicy: { mode: 'explicit', rules: [] },
    upstreamProxy: 'http://egress.example:8080',
  });
  assert.equal(valid.resolvedProxy.proxy.host, 'egress.example');
  assert.equal(valid.resolvedProxy.proxy.port, 8080);
});

test('REL-01: loadConfig({ applyProxy: false }) rejects malformed/invalid configs without process.exit or mutating active proxy', async () => {
  await withTempConfig(async ({ configPath }) => {
    const initialProxy = {
      proxy: { host: 'existing.proxy.local', port: 8123, username: null, password: null },
      source: 'config',
      noProxy: null,
    };
    setUpstreamProxy(initialProxy);

    const origExit = process.exit;
    let exitCalled = false;
    process.exit = () => {
      exitCalled = true;
      throw new Error('process.exit must not be called');
    };

    try {
      const badPayloads = [
        '{ broken json',
        'null',
        '[]',
        JSON.stringify({ proxy: null }),
        JSON.stringify({ proxy: [] }),
        JSON.stringify({ fallbackPolicy: { mode: 'bogus' } }),
        JSON.stringify({ upstreamProxy: 'socks5://bad-proxy:1080' }),
        JSON.stringify({ upstreamProxy: 'https://tls-proxy:443' }),
      ];

      for (const payload of badPayloads) {
        await writeFile(configPath, payload, 'utf8');
        await assert.rejects(
          () => configMod.loadConfig({ applyProxy: false }),
          (err) => err instanceof Error && err.code === 'AGENTLB_INVALID_CONFIG' && err.statusCode === 400,
        );
        assert.equal(exitCalled, false);
        assert.deepEqual(getUpstreamProxy(), initialProxy);
      }

      // Valid config with applyProxy: false still does not mutate active upstream proxy
      await writeFile(configPath, JSON.stringify({
        proxy: { port: 3456 },
        upstreamProxy: 'http://candidate.proxy.local:9000',
      }), 'utf8');
      const loaded = await configMod.loadConfig({ applyProxy: false });
      assert.equal(loaded.upstreamProxy, 'http://candidate.proxy.local:9000');
      assert.deepEqual(getUpstreamProxy(), initialProxy);

      // Default loadConfig() applies valid upstreamProxy cleanly
      const applied = await configMod.loadConfig();
      assert.equal(applied.upstreamProxy, 'http://candidate.proxy.local:9000');
      assert.equal(getUpstreamProxy().proxy.host, 'candidate.proxy.local');
      assert.equal(getUpstreamProxy().proxy.port, 9000);
    } finally {
      process.exit = origExit;
    }
  });
});

test('REL-01: applyUpstreamProxy throws AGENTLB_INVALID_CONFIG on invalid proxy without process.exit', () => {
  assert.equal(typeof configMod.applyUpstreamProxy, 'function');
  const origExit = process.exit;
  let exitCalled = false;
  process.exit = () => {
    exitCalled = true;
    throw new Error('process.exit must not be called');
  };
  try {
    assert.throws(
      () => configMod.applyUpstreamProxy({ upstreamProxy: 'socks5://bad:1080' }),
      (err) => err instanceof Error && err.code === 'AGENTLB_INVALID_CONFIG' && err.statusCode === 400,
    );
    assert.equal(exitCalled, false);
  } finally {
    process.exit = origExit;
  }
});

test('REL-01: atomicConfigUpdate uses applyProxy: false and flushConfigUpdates awaits in-flight writes', async () => {
  assert.equal(typeof configMod.flushConfigUpdates, 'function');
  await withTempConfig(async ({ configPath }) => {
    const sentinel = {
      proxy: { host: 'keep-me.local', port: 8080, username: null, password: null },
      source: 'config',
      noProxy: null,
    };
    setUpstreamProxy(sentinel);
    await writeFile(configPath, JSON.stringify({
      proxy: { port: 3456 },
      upstreamProxy: 'http://disk.proxy.local:8888',
      accounts: [],
    }), 'utf8');

    let finished = false;
    const pending = configMod.atomicConfigUpdate(async (cfg) => {
      await new Promise((r) => setTimeout(r, 40));
      cfg.holdSeconds = 42;
      finished = true;
    });

    await configMod.flushConfigUpdates();
    assert.equal(finished, true);
    await pending;

    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(saved.holdSeconds, 42);
    // Background atomicConfigUpdate must NOT have mutated process-wide upstreamProxy
    assert.deepEqual(getUpstreamProxy(), sentinel);
  });
});

async function spawnAndKillChild() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
    stdio: 'ignore',
  });
  const pid = child.pid;
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill('SIGKILL');
  });
  return pid;
}

test('REL-02: dead-PID lockfile from SIGKILL child is reclaimed with 0600 mode and exact pid content', async () => {
  await withTempConfig(async ({ configPath }) => {
    const lockPath = configMod.getLockPath();
    const deadPid = await spawnAndKillChild();
    await writeFile(lockPath, `${deadPid}\n`, { mode: 0o600 });

    const release = await configMod.acquireConfigLock(1000);
    try {
      const content = await readFile(lockPath, 'utf8');
      assert.equal(content, `${process.pid}\n`);
      const st = await stat(lockPath);
      assert.equal(st.mode & 0o777, 0o600);
    } finally {
      await release();
    }

    // Lockfile should be removed after release
    await assert.rejects(() => lstat(lockPath), { code: 'ENOENT' });

    // atomicConfigUpdate also succeeds over a dead-PID lockfile (JSON & colon formats too)
    await writeFile(lockPath, JSON.stringify({ pid: deadPid, host: hostname() }), { mode: 0o600 });
    await configMod.atomicConfigUpdate((cfg) => {
      cfg.holdSeconds = 99;
    });
    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(saved.holdSeconds, 99);
    await assert.rejects(() => lstat(lockPath), { code: 'ENOENT' });

    // Colon-delimited format with local host and dead PID is also reclaimed
    await writeFile(lockPath, `${deadPid}:${Date.now()}:${hostname()}\n`, { mode: 0o600 });
    const release2 = await configMod.acquireConfigLock(1000);
    try {
      assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
    } finally {
      await release2();
    }
  });
});

test('REL-02: live-PID and EPERM lockfiles are never deleted and reject with AGENTLB_CONFIG_LOCK_TIMEOUT', async () => {
  await withTempConfig(async () => {
    const lockPath = configMod.getLockPath();

    // Live PID (current process)
    await writeFile(lockPath, `${process.pid}\n`, { mode: 0o600 });
    const beforeLive = await lstat(lockPath);
    await assert.rejects(
      () => configMod.acquireConfigLock(40),
      { code: 'AGENTLB_CONFIG_LOCK_TIMEOUT' },
    );
    const afterLive = await lstat(lockPath);
    assert.equal(afterLive.ino, beforeLive.ino);
    assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);

    // EPERM PID (live process under another UID)
    await unlink(lockPath);
    await writeFile(lockPath, '424242\n', { mode: 0o600 });
    const beforeEperm = await lstat(lockPath);
    const epermKill = () => {
      const err = new Error('Operation not permitted');
      err.code = 'EPERM';
      throw err;
    };
    await assert.rejects(
      () => configMod.acquireConfigLock(40, { killFn: epermKill }),
      { code: 'AGENTLB_CONFIG_LOCK_TIMEOUT' },
    );
    const afterEperm = await lstat(lockPath);
    assert.equal(afterEperm.ino, beforeEperm.ino);
    assert.equal(await readFile(lockPath, 'utf8'), '424242\n');
  });
});

test('REL-02: foreign-host lockfile is never reclaimed even when PID is ESRCH', async () => {
  await withTempConfig(async () => {
    const lockPath = configMod.getLockPath();
    const esrchKill = () => {
      const err = new Error('No such process');
      err.code = 'ESRCH';
      throw err;
    };

    // JSON foreign host
    const foreignJson = JSON.stringify({ pid: 999999, host: 'other-node.invalid' });
    await writeFile(lockPath, foreignJson, { mode: 0o600 });
    const st1 = await lstat(lockPath);
    await assert.rejects(
      () => configMod.acquireConfigLock(40, { killFn: esrchKill, host: 'local-node.test' }),
      { code: 'AGENTLB_CONFIG_LOCK_TIMEOUT' },
    );
    const st1After = await lstat(lockPath);
    assert.equal(st1After.ino, st1.ino);
    assert.equal(await readFile(lockPath, 'utf8'), foreignJson);

    // Colon-delimited foreign host
    await unlink(lockPath);
    const foreignColon = '999999:1700000000:other-node.invalid\n';
    await writeFile(lockPath, foreignColon, { mode: 0o600 });
    const st2 = await lstat(lockPath);
    await assert.rejects(
      () => configMod.acquireConfigLock(40, { killFn: esrchKill, host: 'local-node.test' }),
      { code: 'AGENTLB_CONFIG_LOCK_TIMEOUT' },
    );
    const st2After = await lstat(lockPath);
    assert.equal(st2After.ino, st2.ino);
    assert.equal(await readFile(lockPath, 'utf8'), foreignColon);
  });
});

test('REL-02: corrupt/empty lockfile is preserved within corruptGraceMs and reclaimed once aged', async () => {
  await withTempConfig(async () => {
    const lockPath = configMod.getLockPath();

    // Fresh empty lockfile must not be reclaimed before grace window
    await writeFile(lockPath, '', { mode: 0o600 });
    const freshStat = await lstat(lockPath);
    await assert.rejects(
      () => configMod.acquireConfigLock(40, { corruptGraceMs: 5000 }),
      { code: 'AGENTLB_CONFIG_LOCK_TIMEOUT' },
    );
    const stillFresh = await lstat(lockPath);
    assert.equal(stillFresh.ino, freshStat.ino);

    // Age mtime past corruptGraceMs -> reclaimed cleanly
    const oldTime = new Date(Date.now() - 10_000);
    await utimes(lockPath, oldTime, oldTime);
    const release = await configMod.acquireConfigLock(500, { corruptGraceMs: 1000 });
    try {
      assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
    } finally {
      await release();
    }

    // Garbage non-JSON content aged past corruptGraceMs -> reclaimed cleanly
    await writeFile(lockPath, 'not-a-pid-or-json!!!', { mode: 0o600 });
    await utimes(lockPath, oldTime, oldTime);
    const release2 = await configMod.acquireConfigLock(500, { corruptGraceMs: 1000 });
    try {
      assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
    } finally {
      await release2();
    }
  });
});

test('REL-02: owner-verified release is idempotent and never deletes a replaced lock inode', async () => {
  await withTempConfig(async () => {
    const lockPath = configMod.getLockPath();
    const staleRelease = await configMod.acquireConfigLock(500);
    const originalStat = await lstat(lockPath);

    // Simulate external replacement with a guaranteed brand-new inode
    // (writing a sibling before atomic rename avoids ext4 immediate inode reuse)
    const replacementTmp = `${lockPath}.replacement`;
    await writeFile(replacementTmp, `${process.pid}\n`, { mode: 0o600 });
    await rename(replacementTmp, lockPath);
    const replacementStat = await lstat(lockPath);
    assert.notEqual(replacementStat.ino, originalStat.ino);

    // Calling stale release (even twice) must NOT remove the replacement lock
    await staleRelease();
    await staleRelease();

    const remainingStat = await lstat(lockPath);
    assert.equal(remainingStat.ino, replacementStat.ino);
    assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
  });
});

test('REL-02: stale dead-PID .recovery guard is cleaned up and 5 concurrent callers serialize without double ownership', async () => {
  await withTempConfig(async () => {
    const lockPath = configMod.getLockPath();
    const recoveryPath = `${lockPath}.recovery`;
    const deadPid = await spawnAndKillChild();

    // Seed both a dead-PID lockfile and a dead-PID .recovery guard
    await writeFile(lockPath, `${deadPid}\n`, { mode: 0o600 });
    await writeFile(recoveryPath, `${deadPid}\n`, { mode: 0o600 });

    let activeHolders = 0;
    let maxConcurrentHolders = 0;
    let completed = 0;

    await Promise.all(
      Array.from({ length: 5 }, async () => {
        const release = await configMod.acquireConfigLock(3000);
        try {
          activeHolders += 1;
          if (activeHolders > maxConcurrentHolders) {
            maxConcurrentHolders = activeHolders;
          }
          // Hold lock briefly and verify our lockfile still exists with our PID
          await new Promise((r) => setTimeout(r, 15));
          assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`);
          completed += 1;
        } finally {
          activeHolders -= 1;
          await release();
        }
      }),
    );

    assert.equal(completed, 5);
    assert.equal(maxConcurrentHolders, 1);
    await assert.rejects(() => lstat(lockPath), { code: 'ENOENT' });
    await assert.rejects(() => lstat(recoveryPath), { code: 'ENOENT' });
  });
});
