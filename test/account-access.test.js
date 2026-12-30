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

  const stale = { ...replacement, allowedClients: ['old-client'], allowedClientGroups: ['old-group'] };
  assert.deepEqual(mergeAccountsForSave([stale], [], [replacement])[0].allowedClients, ['dev']);
  assert.equal(mergeAccountsForSave([stale], [], [replacement])[0].allowedClientGroups, undefined);
  const withGroup = { ...replacement, allowedClientGroups: ['servers'] };
  assert.deepEqual(mergeAccountsForSave([stale], [], [withGroup])[0].allowedClientGroups, ['servers']);
  const { allowedClients: omitted, ...unrestricted } = replacement;
  assert.deepEqual(omitted, ['dev']);
  assert.equal(mergeAccountsForSave([stale], [], [unrestricted])[0].allowedClients, undefined);
});

test('live client groups grant dynamic access, rename cleanly, and fail closed on removal/deletion', async (t) => {
  for (const clientGroups of ['bad', [{}], [{ name: ' ', clients: [] }], [{ name: 'dup', clients: [] }, { name: 'DUP', clients: [] }], [{ name: 'ok', clients: [''] }]]) {
    assert.throws(() => validateConfigCandidate({ proxy: { clientGroups } }), /clientGroups/);
  }
  for (const allowedClientGroups of ['servers', null, [''], [' servers'], [123]]) {
    assert.throws(() => validateConfigCandidate({ accounts: [{ allowedClientGroups }] }), /allowedClientGroups/);
  }

  const dir = await mkdtemp(join(tmpdir(), 'agentlb-client-groups-'));
  const previous = process.env.AGENT_LB_CONFIG;
  const configPath = join(dir, 'config.json');
  process.env.AGENT_LB_CONFIG = configPath;
  t.after(async () => {
    if (previous === undefined) delete process.env.AGENT_LB_CONFIG;
    else process.env.AGENT_LB_CONFIG = previous;
    await rm(dir, { recursive: true, force: true });
  });

  const seen = [];
  const upstream = await serve(t, http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.setHeader('content-type', 'text/event-stream');
    res.end('data: {"type":"response.completed","response":{"id":"resp_grp","usage":{"input_tokens":1,"output_tokens":1}}}\n\n');
  }));

  const accounts = [
    { id: 'grp-only', name: 'codex-group', provider: 'codex', type: 'oauth', accessToken: 'group-token', priority: 0, upstream, allowedClientGroups: ['Serwery'] },
    { id: 'open-acct', name: 'codex-open', provider: 'codex', type: 'oauth', accessToken: 'open-token', priority: 1, upstream },
  ];
  const config = {
    accounts,
    agy: { enabled: false },
    autoHealthCheck: { enabled: false },
    proxy: {
      apiKey: 'master-grp',
      trustLoopback: true,
      clientKeys: [
        { name: 'srv-1', key: 'srv-1-key' },
        { name: 'srv-2', key: 'srv-2-key' },
        { name: 'laptop', key: 'laptop-key' },
      ],
      clientGroups: [
        { name: 'Serwery', clients: ['srv-1'] },
      ],
    },
  };
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const manager = new AccountManager(accounts);
  const base = await serve(t, createProxyServer(manager, config));

  const callPinned = (accountId, key) => fetch(`${base}/tc-acct/${accountId}/backend-api/codex/responses`, {
    method: 'POST',
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      'content-type': 'application/json',
      'user-agent': 'codex_cli_rs',
    },
    body: JSON.stringify({ model: 'gpt-5.6-sol', input: 'ping', stream: true }),
  });
  const adminJson = (method, path, body) => fetch(base + path, {
    method,
    headers: { authorization: 'Bearer master-grp', 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  // Security: /api/client-groups must enforce admin-only auth and same-origin CSRF
  assert.equal((await fetch(`${base}/api/client-groups`, { headers: { authorization: 'Bearer srv-1-key' } })).status, 403);
  assert.equal((await fetch(`${base}/api/client-groups`, {
    method: 'POST',
    headers: { authorization: 'Bearer srv-1-key', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Hijack', previousName: null, clients: ['srv-1'], addAccountIds: ['grp-only'] }),
  })).status, 403);
  assert.equal((await fetch(`${base}/api/client-groups`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer srv-1-key', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Serwery' }),
  })).status, 403);
  // Unauthenticated loopback must also be rejected when proxy.apiKey is set
  assert.equal((await fetch(`${base}/api/client-groups`)).status, 403);
  // Cross-origin POST/DELETE must be rejected with 403
  assert.equal((await fetch(`${base}/api/client-groups`, {
    method: 'POST',
    headers: { authorization: 'Bearer master-grp', origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'CsrfGroup', previousName: null, clients: [] }),
  })).status, 403);
  assert.equal((await fetch(`${base}/api/client-groups`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer master-grp', origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Serwery' }),
  })).status, 403);
  // Creating a duplicate group with exact same name (previousName: null) must return 409 and never overwrite
  const dupCreate = await adminJson('POST', '/api/client-groups', {
    name: 'Serwery',
    previousName: null,
    clients: [],
  });
  assert.equal(dupCreate.status, 409);
  assert.equal((await callPinned('grp-only', 'srv-1-key')).status, 200);

  // Member srv-1 allowed; non-member srv-2 and master denied; export denied
  assert.equal((await callPinned('grp-only', 'srv-1-key')).status, 200);
  assert.equal((await callPinned('grp-only', 'srv-2-key')).status, 403);
  assert.equal((await callPinned('grp-only', 'master-grp')).status, 403);
  assert.equal((await adminJson('GET', '/api/accounts/export?id=grp-only')).status, 403);

  // Add srv-2 to Serwery AND assign open-acct to Serwery in one atomic call
  const updateRes = await adminJson('POST', '/api/client-groups', {
    name: 'Prod-Serwery',
    previousName: 'Serwery',
    clients: ['srv-1', 'srv-2'],
    addAccountIds: ['open-acct'],
    removeAccountIds: [],
  });
  assert.equal(updateRes.status, 200);

  // srv-2 immediately gains live access to BOTH grp-only (via renamed group!) and open-acct
  assert.equal((await callPinned('grp-only', 'srv-2-key')).status, 200);
  assert.equal((await callPinned('open-acct', 'srv-2-key')).status, 200);
  // open-acct was restricted to Prod-Serwery, so laptop is now denied
  assert.equal((await callPinned('open-acct', 'laptop-key')).status, 403);

  // Unassign open-acct from Prod-Serwery -> must stay fail-closed (NOT reopen to everyone!)
  const revokeRes = await adminJson('POST', '/api/client-groups', {
    name: 'Prod-Serwery',
    previousName: 'Prod-Serwery',
    clients: ['srv-1', 'srv-2'],
    addAccountIds: [],
    removeAccountIds: ['open-acct'],
  });
  assert.equal(revokeRes.status, 200);
  assert.equal((await callPinned('open-acct', 'srv-2-key')).status, 403);
  assert.equal((await callPinned('open-acct', 'laptop-key')).status, 403);
  const diskAfterRevoke = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(diskAfterRevoke.accounts[1].allowedClients, []);
  assert.equal(diskAfterRevoke.accounts[1].allowedClientGroups, undefined);

  // Deleting the group leaves grp-only fail-closed AND strips stale group ref so recreating never silently re-grants access
  const delRes = await adminJson('DELETE', '/api/client-groups', { name: 'Prod-Serwery' });
  assert.equal(delRes.status, 200);
  assert.equal((await callPinned('grp-only', 'srv-1-key')).status, 403);
  assert.equal((await callPinned('grp-only', 'srv-2-key')).status, 403);
  const recreateRes = await adminJson('POST', '/api/client-groups', {
    name: 'Prod-Serwery',
    previousName: null,
    clients: ['laptop'],
  });
  assert.equal(recreateRes.status, 200);
  assert.equal((await callPinned('grp-only', 'laptop-key')).status, 403);

  // syncAccountsFromDisk syncs clientGroups and allowedClientGroups cleanly
  const memory = { accounts: [{ id: 'grp-only', name: 'codex-group', provider: 'codex', type: 'oauth', accessToken: 'group-token' }], proxy: { clientKeys: config.proxy.clientKeys } };
  const syncMgr = new AccountManager(memory.accounts);
  await syncAccountsFromDisk({
    accounts: [{ ...memory.accounts[0], allowedClientGroups: ['SyncGroup'] }],
    proxy: { clientKeys: config.proxy.clientKeys, apiKey: 'master-grp', clientGroups: [{ name: 'SyncGroup', clients: ['laptop'] }] },
  }, memory, syncMgr);
  assert.deepEqual(syncMgr.accounts[0].allowedClientGroups, ['SyncGroup']);
  assert.deepEqual(memory.proxy.clientGroups, [{ name: 'SyncGroup', clients: ['laptop'] }]);
});
