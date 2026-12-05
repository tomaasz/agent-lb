import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { extractRequestSource } from '../src/access-control.js';
import { AccountManager } from '../src/account-manager.js';
import { AgyAccountStore, handleAgyRoute } from '../src/agy-accounts.js';
import { sanitizeAgyForViewer, sanitizeStatusForViewer } from '../src/viewer-sanitizer.js';

function makeAgyToken(email) {
  const payload = Buffer.from(JSON.stringify({ email, sub: `sub-${email}` })).toString('base64url');
  return {
    token: { refresh_token: `1//refresh-${email}`, access_token: `ya29.${email}` },
    id_token: `hdr.${payload}.sig`,
  };
}

function captureRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.chunks = [];
  res.writeHead = (status, headers = {}) => { res.statusCode = status; res.headers = headers; };
  res.end = (chunk) => { if (chunk) res.chunks.push(Buffer.from(chunk)); res.emit('finish'); };
  res.json = () => JSON.parse(Buffer.concat(res.chunks).toString('utf8'));
  return res;
}

test('extractRequestSource respects trustedProxies and sanitizes user-agent', () => {
  const untrustedReq = {
    socket: { remoteAddress: '203.0.113.5' },
    headers: {
      'x-forwarded-for': '10.0.0.99',
      'user-agent': 'claude-cli/2.1.280\r\nInjected: bad\x1b[31m',
    },
  };
  const s1 = extractRequestSource(untrustedReq, ['127.0.0.1/32']);
  assert.equal(s1.ip, '203.0.113.5');
  assert.equal(s1.userAgent, 'claude-cli/2.1.280 Injected: bad');

  const trustedReq = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      'x-forwarded-for': '198.51.100.42',
      'user-agent': 'jcode/0.5.0 ' + 'x'.repeat(120),
    },
  };
  const s2 = extractRequestSource(trustedReq, ['127.0.0.1/32']);
  assert.equal(s2.ip, '198.51.100.42');
  assert.equal(s2.userAgent.length, 80);
  assert.ok(s2.userAgent.startsWith('jcode/0.5.0 '));
});

test('AccountManager tracks IP and userAgent per client, session, and recent entry and restores them', () => {
  const mgr = new AccountManager([{ name: 'claude-1', token: 'tok', provider: 'anthropic' }]);
  mgr.recordTokenUsage(0, 'sess-1', 'claude-sonnet-4-6', {
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
  }, {
    client: 'workstation-a',
    project: 'agent-lb',
    sessionTitle: 'Pool attribution',
    ip: '100.64.0.12',
    userAgent: 'claude-cli/2.1.280 (external, sdk-cli)',
  });

  const status = mgr.getStatus();
  const usage = status.accounts[0].usage;
  assert.equal(usage.byClient['workstation-a'].lastIp, '100.64.0.12');
  assert.equal(usage.byClient['workstation-a'].userAgent, 'claude-cli/2.1.280 (external, sdk-cli)');
  assert.equal(usage.bySession['sess-1'].lastIp, '100.64.0.12');
  assert.equal(usage.bySession['sess-1'].userAgent, 'claude-cli/2.1.280 (external, sdk-cli)');
  assert.equal(usage.recent[0].ip, '100.64.0.12');
  assert.equal(usage.recent[0].userAgent, 'claude-cli/2.1.280 (external, sdk-cli)');

  const exported = mgr.exportQuotaState();
  const mgr2 = new AccountManager([{ name: 'claude-1', token: 'tok', provider: 'anthropic' }]);
  mgr2.restoreQuotaState(exported);
  const restored = mgr2.getStatus().accounts[0].usage;
  assert.equal(restored.byClient['workstation-a'].lastIp, '100.64.0.12');
  assert.equal(restored.byClient['workstation-a'].userAgent, 'claude-cli/2.1.280 (external, sdk-cli)');

  // Viewer sanitizer must never expose client usage, IPs, or user agents.
  const viewerStatus = sanitizeStatusForViewer(status, { viewerUser: { username: 'v' } });
  const viewerJson = JSON.stringify(viewerStatus);
  assert.doesNotMatch(viewerJson, /100\.64\.0\.12|workstation-a|claude-cli/);
});

test('AgyAccountStore persists per-client stats with IP/UA, bounds cardinality, and survives async flush', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-attr-'));
  const file = path.join(dir, 'agy.json');
  let now = 1_000_000;
  const store = new AgyAccountStore(file, () => ++now, { eventFlushMs: 10 });
  try {
    const acc = store.upsert(makeAgyToken('pool@example.com'));

    store.recordRequest(acc.id, { inputTokens: 100, outputTokens: 40 }, {
      client: 'jcode-workstation',
      ip: '100.64.1.8',
      userAgent: 'node/22.0',
      source: 'gateway',
    });
    store.recordRequest(acc.id, { inputTokens: 50, outputTokens: 20 }, {
      client: 'jcode-workstation',
      ip: '100.64.1.9',
      userAgent: 'jcode/0.6.0',
      source: 'gateway',
    });
    store.recordRequest(acc.id, { inputTokens: 10, outputTokens: 5 }, {
      client: '__proto__',
      ip: '100.64.1.10',
      userAgent: 'evil',
      source: 'gateway',
    });

    await store.flush();

    const reloaded = new AgyAccountStore(file, () => now);
    const listed = reloaded.list().find((a) => a.id === acc.id);
    assert.equal(listed.stats.requests, 3);
    assert.equal(listed.stats.inputTokens, 160);
    assert.equal(listed.stats.outputTokens, 65);
    assert.deepEqual(Object.keys(listed.stats.byClient), ['jcode-workstation']);
    assert.equal(listed.stats.byClient['jcode-workstation'].requests, 2);
    assert.equal(listed.stats.byClient['jcode-workstation'].inputTokens, 150);
    assert.equal(listed.stats.byClient['jcode-workstation'].outputTokens, 60);
    assert.equal(listed.stats.byClient['jcode-workstation'].lastIp, '100.64.1.9');
    assert.equal(listed.stats.byClient['jcode-workstation'].userAgent, 'jcode/0.6.0');
    assert.equal(listed.stats.byClient['jcode-workstation'].source, 'gateway');

    // Enforce 64-client cap; excess clients fold into (other)
    for (let i = 0; i < 70; i++) {
      reloaded.recordRequest(acc.id, { inputTokens: 1, outputTokens: 1 }, {
        client: `station-${i}`,
        ip: `10.0.0.${i + 1}`,
        userAgent: 'agent/1.0',
        source: 'gateway',
      });
    }
    await reloaded.flush();
    const capped = new AgyAccountStore(file, () => now).list().find((a) => a.id === acc.id);
    const keys = Object.keys(capped.stats.byClient);
    assert.equal(keys.length, 65); // 64 distinct + '(other)'
    assert.ok(capped.stats.byClient['(other)']);
    assert.equal(capped.stats.byClient['(other)'].requests, 7); // 1 initial + 70 = 71 -> 7 overflow
  } finally {
    await store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AGY credential relay records activeLeases with IP/UA without corrupting event health, and hides them from viewers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lease-'));
  const file = path.join(dir, 'agy.json');
  let now = 2_000_000;
  const store = new AgyAccountStore(file, () => ++now, { eventFlushMs: 10 });
  try {
    const acc = store.upsert(makeAgyToken('lease@example.com'));
    store.recordEvent({ accountId: acc.id, client: 'ws-a', model: 'gemini-4', outcome: 'success', status: 200, durationMs: 50 });

    const req = new EventEmitter();
    req.method = 'GET';
    req.url = '/agy/credential';
    req.socket = { remoteAddress: '127.0.0.1' };
    req.headers = {
      'x-forwarded-for': '100.64.9.15',
      'user-agent': 'Python-urllib/3.12',
    };
    const res = captureRes();

    const handled = await handleAgyRoute(req, res, {
      normApiPath: '/agy/credential',
      auth: { ok: true, client: 'workstation-b', entry: { allowCredentialRelay: true } },
      clientKey: 'ck-test',
      store,
      trustedProxies: ['127.0.0.1/32'],
    });
    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().account.id, acc.id);

    const listed = store.list().find((a) => a.id === acc.id);
    assert.deepEqual(listed.usedBy, ['workstation-b']);
    assert.equal(listed.activeLeases.length, 1);
    assert.equal(listed.activeLeases[0].client, 'workstation-b');
    assert.equal(listed.activeLeases[0].ip, '100.64.9.15');
    assert.equal(listed.activeLeases[0].userAgent, 'Python-urllib/3.12');

    // Credential relay must not overwrite the latest gateway health outcome.
    assert.equal(store.data.events.at(-1).outcome, 'success');

    // Viewer sanitizer must strip activeLeases, byClient, IPs, UAs, and events.
    const viewerPayload = sanitizeAgyForViewer({
      accounts: [listed],
      events: store.data.events,
      queue: [{ accountId: acc.id, active: 1, queued: 0, clients: ['workstation-b'] }],
    });
    const viewerJson = JSON.stringify(viewerPayload);
    assert.doesNotMatch(viewerJson, /workstation-b|100\.64\.9\.15|Python-urllib|activeLeases/);
  } finally {
    await store.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
