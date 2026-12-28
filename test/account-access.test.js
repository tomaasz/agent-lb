import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { mergeAccountsForSave } from '../src/account-pairing.js';
import { validateConfigCandidate } from '../src/config.js';
import { ProviderModelCatalog } from '../src/provider-models.js';
import { createProxyServer } from '../src/server.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';

async function serve(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('only the authorized client can use the private Codex account', async (t) => {
  const seen = [];
  let overloadShared = false;
  const upstream = await serve(t, http.createServer((req, res) => {
    const token = req.headers.authorization;
    seen.push(token);
    if (req.url.startsWith('/backend-api/codex/models')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ models: [{ slug: token === 'Bearer private-token' ? 'gpt-private' : 'gpt-shared' }] }));
      return;
    }
    assert.equal(req.url, '/backend-api/codex/responses');
    res.setHeader('content-type', 'text/event-stream');
    if (token === 'Bearer shared-token' && overloadShared) {
      res.end('data: {"type":"response.failed","response":{"error":{"code":"server_is_overloaded"}}}\n\n');
      return;
    }
    res.end('data: {"type":"response.completed","response":{"id":"resp_ok","usage":{"input_tokens":2,"output_tokens":1}}}\n\n');
  }));
  const accounts = [
    { id: 'personal', name: 'codex-personal', provider: 'codex', type: 'oauth', accessToken: 'private-token',
      refreshToken: 'private-refresh', priority: 0, upstream, allowedClients: ['dev', 'legacy-admin-alias'] },
    { id: 'shared', name: 'codex-personal', provider: 'codex', type: 'oauth', accessToken: 'shared-token',
      priority: 1, upstream },
  ];
  const manager = new AccountManager(accounts);
  const config = {
    accounts, agy: { enabled: false }, autoHealthCheck: { enabled: false }, proxy: {
      apiKey: 'master',
      trustLoopback: true,
      clientKeys: [
        { name: 'dev', key: 'dev-key' },
        { name: 'akta-trans', key: 'akta-key', routingPolicy: { failoverChain: [{ target: 'codex', accounts: ['personal'] }] } },
        { name: 'legacy-admin-alias', key: 'master' },
      ],
    },
  };
  const providerModels = new ProviderModelCatalog({ accounts: () => manager.accounts, config });
  const base = await serve(t, createProxyServer(manager, config, { providerModels }));
  const chat = (key, path = '/backend-api/codex/responses') => fetch(base + path, {
    method: 'POST',
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      'content-type': 'application/json',
      'x-session-id': 'same-session',
      'x-agentlb-client': 'dev',
      'user-agent': 'codex_cli_rs',
    },
    body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'ping', stream: true }),
  });
  const get = (path, key) => fetch(base + path, { headers: { authorization: `Bearer ${key}` } });

  const pinned = '/tc-acct/personal/backend-api/codex/responses';
  for (const [key, path, token] of [
    ['dev-key', pinned, 'private-token'],
    ['akta-key', undefined, 'shared-token'],
    ['master', undefined, 'shared-token'],
    [null, undefined, 'shared-token'],
  ]) {
    const res = await chat(key, path);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(seen.at(-1), `Bearer ${token}`);
  }
  for (const key of ['akta-key', 'master', null]) {
    assert.equal((await chat(key, pinned)).status, 403);
  }
  assert.deepEqual(seen, ['Bearer private-token', 'Bearer shared-token', 'Bearer shared-token', 'Bearer shared-token']);

  const applicationModels = await (await get('/v1/models', 'akta-key')).json();
  assert.ok(applicationModels.data.some(model => model.id === 'gpt-shared'));
  assert.equal(seen.at(-1), 'Bearer shared-token');
  const personalModels = await (await get('/v1/models', 'dev-key')).json();
  assert.ok(personalModels.data.some(model => model.id === 'gpt-private'));
  assert.equal(seen.at(-1), 'Bearer private-token');
  const cachedModels = await (await get('/v1/models', 'akta-key')).json();
  assert.ok(!cachedModels.data.some(model => model.id === 'gpt-private'));

  const deniedExport = await get('/api/accounts/export?id=personal', 'master');
  assert.equal(deniedExport.status, 403);
  assert.doesNotMatch(await deniedExport.text(), /private-(token|refresh)/);
  const sharedExport = await get('/api/accounts/export?id=shared', 'master');
  assert.equal(sharedExport.status, 200);
  assert.equal((await sharedExport.json()).accessToken, 'shared-token');

  manager.accounts[0].quota.unified5h = 0.6;
  manager.accounts[1].quota.unified5h = 0.2;
  for (const [key, usedPercent] of [['dev-key', 40], ['akta-key', 20]]) {
    const usage = await (await get('/api/t3code/usage', key)).json();
    assert.equal(usage.accounts.find(account => account.id === 'agentlb-codex').windows[0].usedPercent, usedPercent);
  }

  const admit = manager.admit.bind(manager);
  manager.admit = async (...args) => {
    const admitted = await admit(...args);
    config.proxy.clientKeys[0].key = 'rotated-key';
    return admitted;
  };
  const beforeRotation = seen.length;
  const revoked = await chat('dev-key', pinned);
  assert.equal(revoked.status, 403);
  assert.equal(seen.length, beforeRotation);
  assert.equal(manager.accounts[0].inFlight, 0);
  manager.admit = admit;
  const rotated = await chat('rotated-key', pinned);
  assert.equal(rotated.status, 200);
  await rotated.text();

  overloadShared = true;
  const callCount = seen.length;
  const overloaded = await chat('akta-key');
  await overloaded.text();
  assert.ok(seen.length > callCount);
  assert.ok(seen.slice(callCount).every(token => token === 'Bearer shared-token'));
});

test('account access validates, reloads and fails closed for an empty list', async () => {
  for (const allowedClients of ['dev', null, [''], [' dev'], [true]]) {
    assert.throws(() => validateConfigCandidate({ accounts: [{ allowedClients }] }), /allowedClients/);
  }
  const account = { id: 'personal', name: 'codex-personal', provider: 'codex', type: 'oauth', accessToken: 'test-token' };
  const namesake = { ...account, id: 'shared', accessToken: 'other-token' };
  const manager = new AccountManager([account, namesake]);
  const memory = { accounts: [{ ...account }, { ...namesake }] };
  const disk = { accounts: [namesake, { ...account, allowedClients: [] }] };

  assert.ok(manager.getActiveAccount(null, null, null, null, 'codex'));
  validateConfigCandidate(disk);
  await syncAccountsFromDisk(disk, memory, manager);
  assert.deepEqual(memory.accounts[0].allowedClients, []);
  assert.equal(manager.accounts[0].credential, 'test-token');
  assert.equal(manager.getActiveAccount(null, null, null, null, 'codex')?.id, 'shared');
  assert.equal(manager.pickAlternate(new Set([1]), null, null, 'codex', { clientKeyName: 'dev' }), null);

  await syncAccountsFromDisk({ accounts: [account] }, memory, manager);
  assert.ok(manager.getActiveAccount(null, null, null, null, 'codex'));
  assert.equal(memory.accounts[0].allowedClients, undefined);
});

test('a stale profile card cannot change a different account with the same name', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentlb-profile-access-'));
  const previous = process.env.AGENT_LB_CONFIG;
  const configPath = join(dir, 'config.json');
  process.env.AGENT_LB_CONFIG = configPath;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = previous;
    await rm(dir, { recursive: true, force: true });
  });

  const old = { id: 'old', name: 'codex-personal', provider: 'codex', type: 'oauth', accessToken: 'old-test-token' };
  const replacement = { ...old, id: 'replacement', accessToken: 'new-test-token', allowedClients: ['dev'] };
  const proxy = { apiKey: 'fixture-admin', clientKeys: [{ name: 'dev', key: 'fixture-dev' }] };
  const config = { accounts: [old], proxy, autoHealthCheck: { enabled: false } };
  const disk = { ...config, accounts: [replacement] };
  await writeFile(configPath, JSON.stringify(disk), { mode: 0o600 });
  const base = await serve(t, createProxyServer(new AccountManager([old]), config));
  const res = await fetch(base + '/api/accounts/access', {
    method: 'POST',
    headers: { authorization: 'Bearer fixture-admin', 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'old', allowedClients: null }),
  });
  assert.equal(res.status, 404);
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), disk);

  const stale = { ...replacement, allowedClients: ['old-client'] };
  assert.deepEqual(mergeAccountsForSave([stale], [], [replacement])[0].allowedClients, ['dev']);
  const { allowedClients: omitted, ...unrestricted } = replacement;
  assert.deepEqual(omitted, ['dev']);
  assert.equal(mergeAccountsForSave([stale], [], [unrestricted])[0].allowedClients, undefined);
});
