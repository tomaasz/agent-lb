import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  autoUpdate,
  resolveAutoUpdateMode,
  isReleaseVersion,
  runUpdate,
} from '../src/updater.js';

async function makeTempRoot(t, { withGit = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-updater-'));
  if (withGit) {
    await mkdir(join(dir, '.git'));
  }
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('resolveAutoUpdateMode matrix', () => {
  assert.equal(resolveAutoUpdateMode({}, {}), 'notify');
  assert.equal(resolveAutoUpdateMode(undefined, {}), 'notify');
  assert.equal(resolveAutoUpdateMode({ autoUpdate: true }, {}), 'notify');
  assert.equal(resolveAutoUpdateMode({ autoUpdate: 'notify' }, {}), 'notify');

  assert.equal(resolveAutoUpdateMode({ autoUpdate: false }, {}), 'off');
  assert.equal(resolveAutoUpdateMode({ autoUpdate: 'off' }, {}), 'off');
  assert.equal(
    resolveAutoUpdateMode({ autoUpdate: 'install' }, { AGENT_LB_DISABLE_AUTOUPDATE: '1' }),
    'off',
  );
  assert.equal(
    resolveAutoUpdateMode({ autoUpdate: false }, { AGENT_LB_AUTOUPDATE: 'install' }),
    'off',
  );
  assert.equal(
    resolveAutoUpdateMode({ autoUpdate: 'off' }, { AGENT_LB_AUTOUPDATE: 'install' }),
    'off',
  );

  assert.equal(resolveAutoUpdateMode({ autoUpdate: 'install' }, {}), 'install');
  assert.equal(resolveAutoUpdateMode({}, { AGENT_LB_AUTOUPDATE: 'install' }), 'install');
  assert.equal(resolveAutoUpdateMode({ autoUpdate: true }, { AGENT_LB_AUTOUPDATE: 'install' }), 'install');
});

test('autoUpdate skips git checkouts without checking or installing', async (t) => {
  const root = await makeTempRoot(t, { withGit: true });
  let checkCalls = 0;
  let installCalls = 0;

  const res = await autoUpdate({
    config: { autoUpdate: 'install' },
    env: {},
    root,
    uid: 1000,
    log: () => {},
    check: async () => {
      checkCalls++;
      return { current: '1.0.0', latest: '1.1.0', updateAvailable: true };
    },
    kind: () => 'global',
    install: () => {
      installCalls++;
      return true;
    },
  });

  assert.deepEqual(res, { skipped: 'git' });
  assert.equal(checkCalls, 0);
  assert.equal(installCalls, 0);
});

test('autoUpdate skips network checks when disabled via config or env', async (t) => {
  const root = await makeTempRoot(t);
  let checkCalls = 0;
  let installCalls = 0;
  const check = async () => {
    checkCalls++;
    return { current: '1.0.0', latest: '1.1.0', updateAvailable: true };
  };
  const install = () => {
    installCalls++;
    return true;
  };

  assert.deepEqual(
    await autoUpdate({ config: { autoUpdate: false }, env: {}, root, uid: 1000, log: () => {}, check, install }),
    { skipped: 'disabled' },
  );
  assert.deepEqual(
    await autoUpdate({ config: { autoUpdate: 'off' }, env: {}, root, uid: 1000, log: () => {}, check, install }),
    { skipped: 'disabled' },
  );
  assert.deepEqual(
    await autoUpdate({
      config: { autoUpdate: 'install' },
      env: { AGENT_LB_DISABLE_AUTOUPDATE: '1' },
      root,
      uid: 1000,
      log: () => {},
      check,
      install,
    }),
    { skipped: 'disabled' },
  );

  assert.equal(checkCalls, 0);
  assert.equal(installCalls, 0);
});

test('autoUpdate defaults to notify-only and stays idempotent across repeated calls', async (t) => {
  const root = await makeTempRoot(t);
  const logs = [];
  let kindCalls = 0;
  let installCalls = 0;
  const check = async () => ({ current: '1.0.0', latest: '1.2.3', updateAvailable: true });
  const kind = () => {
    kindCalls++;
    return 'global';
  };
  const install = () => {
    installCalls++;
    return true;
  };

  const first = await autoUpdate({
    config: {},
    env: {},
    root,
    uid: 1000,
    log: (msg) => logs.push(msg),
    check,
    kind,
    install,
  });
  const second = await autoUpdate({
    config: { autoUpdate: true },
    env: {},
    root,
    uid: 1000,
    log: (msg) => logs.push(msg),
    check,
    kind,
    install,
  });

  assert.deepEqual(first, { current: '1.0.0', latest: '1.2.3', updateAvailable: true, notified: true });
  assert.deepEqual(second, { current: '1.0.0', latest: '1.2.3', updateAvailable: true, notified: true });
  assert.equal(kindCalls, 0);
  assert.equal(installCalls, 0);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /\[AgentLB\] Update available: 1\.0\.0 → 1\.2\.3\. Run: agentlb update/);
});

test('autoUpdate installs when explicitly opted in via config.autoUpdate="install"', async (t) => {
  const root = await makeTempRoot(t);
  const logs = [];
  const installed = [];

  const res = await autoUpdate({
    config: { autoUpdate: 'install' },
    env: {},
    root,
    uid: 1000,
    log: (msg) => logs.push(msg),
    check: async () => ({ current: '1.0.0', latest: '1.2.3', updateAvailable: true }),
    kind: () => 'global',
    install: (version) => {
      installed.push(version);
      return true;
    },
  });

  assert.deepEqual(res, { current: '1.0.0', latest: '1.2.3', updateAvailable: true, updated: true });
  assert.deepEqual(installed, ['1.2.3']);
  assert.ok(logs.some((m) => m.includes('Updated to 1.2.3')));
});

test('autoUpdate installs when explicitly opted in via AGENT_LB_AUTOUPDATE=install', async (t) => {
  const root = await makeTempRoot(t);
  const installed = [];

  const res = await autoUpdate({
    config: {},
    env: { AGENT_LB_AUTOUPDATE: 'install' },
    root,
    uid: 1000,
    log: () => {},
    check: async () => ({ current: '1.0.0', latest: '1.3.0', updateAvailable: true }),
    kind: () => 'global',
    install: (version) => {
      installed.push(version);
      return true;
    },
  });

  assert.deepEqual(res, { current: '1.0.0', latest: '1.3.0', updateAvailable: true, updated: true });
  assert.deepEqual(installed, ['1.3.0']);
});

test('autoUpdate blocks root (uid === 0) even when install is opted in', async (t) => {
  const root = await makeTempRoot(t);
  let installCalls = 0;

  const res = await autoUpdate({
    config: { autoUpdate: 'install' },
    env: { AGENT_LB_AUTOUPDATE: 'install' },
    root,
    uid: 0,
    log: () => {},
    check: async () => ({ current: '1.0.0', latest: '1.4.0', updateAvailable: true }),
    kind: () => 'global',
    install: () => {
      installCalls++;
      return true;
    },
  });

  assert.deepEqual(res, { skipped: 'root' });
  assert.equal(installCalls, 0);
});

test('autoUpdate in install mode falls back to notify for non-global installs', async (t) => {
  const root = await makeTempRoot(t);
  const logs = [];
  let installCalls = 0;

  const res = await autoUpdate({
    config: { autoUpdate: 'install' },
    env: {},
    root,
    uid: 1000,
    log: (msg) => logs.push(msg),
    check: async () => ({ current: '1.0.0', latest: '1.4.0', updateAvailable: true }),
    kind: () => 'local',
    install: () => {
      installCalls++;
      return true;
    },
  });

  assert.deepEqual(res, { current: '1.0.0', latest: '1.4.0', updateAvailable: true, notified: true });
  assert.equal(installCalls, 0);
  assert.match(logs[0], /\[AgentLB\] Update available: 1\.0\.0 → 1\.4\.0\. Run: agentlb update/);
});

test('autoUpdate rejects non-release versions and handles check failures / up-to-date', async (t) => {
  const root = await makeTempRoot(t);
  let installCalls = 0;
  const install = () => {
    installCalls++;
    return true;
  };

  assert.deepEqual(
    await autoUpdate({
      config: {},
      env: {},
      root,
      uid: 1000,
      log: () => {},
      check: async () => null,
      install,
    }),
    { skipped: 'check-failed' },
  );

  assert.deepEqual(
    await autoUpdate({
      config: {},
      env: {},
      root,
      uid: 1000,
      log: () => {},
      check: async () => ({ current: '1.4.0', latest: '1.4.0', updateAvailable: false }),
      install,
    }),
    { current: '1.4.0', latest: '1.4.0', updateAvailable: false, upToDate: true },
  );

  const badVer = await autoUpdate({
    config: { autoUpdate: 'install' },
    env: {},
    root,
    uid: 1000,
    log: () => {},
    check: async () => ({ current: '1.0.0', latest: '99.0.0 || npm:evil', updateAvailable: true }),
    kind: () => 'global',
    install,
  });
  assert.deepEqual(badVer, {
    current: '1.0.0',
    latest: '99.0.0 || npm:evil',
    updateAvailable: true,
    skipped: 'bad-version',
  });
  assert.equal(installCalls, 0);
});

test('isReleaseVersion and runUpdate reject unsafe version strings without spawning', () => {
  assert.equal(isReleaseVersion('1.2.3'), true);
  assert.equal(isReleaseVersion('1.2.3-beta.1'), false);
  assert.equal(isReleaseVersion('99.0.0 || evil'), false);

  let spawned = 0;
  assert.equal(
    runUpdate('99.0.0 || evil', {
      spawnImpl: () => {
        spawned++;
        return { status: 0 };
      },
    }),
    false,
  );
  assert.equal(spawned, 0);

  let spawnArgs = null;
  assert.equal(
    runUpdate('1.2.3', {
      spawnImpl: (cmd, args) => {
        spawnArgs = { cmd, args };
        return { status: 0 };
      },
    }),
    true,
  );
  assert.deepEqual(spawnArgs, { cmd: 'npm', args: ['install', '-g', 'agent-lb@1.2.3'] });
});
