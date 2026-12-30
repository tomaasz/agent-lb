import { isAccountRestricted } from './account-access.js';
import { atomicConfigUpdate } from './config.js';
import { clientNames, normalizedClientGroups } from './control-account-access.js';
import { readControlJson } from './control-body.js';

const MAX_GROUP_NAME_LEN = 80;

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function isValidTrimmedString(value, maxLen = 0) {
  return typeof value === 'string' &&
    Boolean(value) &&
    value === value.trim() &&
    (!maxLen || value.length <= maxLen);
}

function isValidNameArray(value) {
  return Array.isArray(value) && value.every(name => isValidTrimmedString(name));
}

function buildGroupsSnapshot(accountManager, config) {
  const clients = [...clientNames(config.proxy)].sort();
  const groups = normalizedClientGroups(config.proxy).map(group => {
    const accountIds = accountManager.accounts
      .filter(a => a.id && Array.isArray(a.allowedClientGroups) && a.allowedClientGroups.includes(group.name))
      .map(a => a.id);
    return { name: group.name, clients: group.clients, accountIds };
  });
  const accounts = accountManager.accounts
    .filter(a => Boolean(a.id))
    .map(a => ({
      id: a.id,
      name: a.name,
      provider: a.provider || 'anthropic',
      restricted: isAccountRestricted(a),
      allowedClientsCount: Array.isArray(a.allowedClients) ? a.allowedClients.length : 0,
      allowedClientGroups: Array.isArray(a.allowedClientGroups) ? [...a.allowedClientGroups] : [],
    }));
  return { ok: true, groups, clients, accounts };
}

function syncInMemoryState(accountManager, config, diskGroups, diskAccounts) {
  if (config.proxy) {
    if (diskGroups.length) config.proxy.clientGroups = diskGroups;
    else delete config.proxy.clientGroups;
  }
  if (!Array.isArray(diskAccounts)) return;
  const byId = new Map(diskAccounts.filter(a => a?.id).map(a => [a.id, a]));
  for (const mgr of accountManager.accounts) {
    if (!mgr.id || !byId.has(mgr.id)) continue;
    const diskAcct = byId.get(mgr.id);
    mgr.allowedClients = diskAcct.allowedClients;
    mgr.allowedClientGroups = diskAcct.allowedClientGroups;
  }
  if (Array.isArray(config.accounts)) {
    for (const cfgAcct of config.accounts) {
      if (!cfgAcct?.id || !byId.has(cfgAcct.id)) continue;
      const diskAcct = byId.get(cfgAcct.id);
      if (diskAcct.allowedClients === undefined) delete cfgAcct.allowedClients;
      else cfgAcct.allowedClients = diskAcct.allowedClients;
      if (diskAcct.allowedClientGroups === undefined) delete cfgAcct.allowedClientGroups;
      else cfgAcct.allowedClientGroups = diskAcct.allowedClientGroups;
    }
  }
}

// Admin-only + same-origin guarded endpoint for managing live client groups
// and assigning a group across multiple profiles in one atomic update.
export async function handleClientGroups(req, res, { accountManager, config, reload }) {
  if (req.method === 'GET') {
    send(res, 200, buildGroupsSnapshot(accountManager, config));
    return;
  }

  let body;
  try {
    body = await readControlJson(req);
  } catch (error) {
    send(res, error.message === 'body too large' ? 413 : 400, { ok: false, error: 'invalid request body' });
    return;
  }
  if (!body || typeof body !== 'object') {
    send(res, 400, { ok: false, error: 'invalid request body' });
    return;
  }

  if (req.method === 'DELETE') {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name !== body.name) {
      send(res, 400, { ok: false, error: 'invalid group name' });
      return;
    }
    let nextGroups = [];
    let updatedAccounts = null;
    try {
      await atomicConfigUpdate(disk => {
        const existing = normalizedClientGroups(disk.proxy);
        const idx = existing.findIndex(g => g.name === name);
        if (idx === -1) {
          throw Object.assign(new Error('group not found'), { statusCode: 404 });
        }
        existing.splice(idx, 1);
        nextGroups = existing;
        disk.proxy = disk.proxy || {};
        if (existing.length) disk.proxy.clientGroups = existing;
        else delete disk.proxy.clientGroups;

        // Clean deleted group references from accounts while staying strictly fail-closed,
        // so recreating a group with the same name later can never silently re-grant access.
        const diskAccounts = Array.isArray(disk.accounts) ? disk.accounts : [];
        for (const acct of diskAccounts) {
          if (!Array.isArray(acct?.allowedClientGroups) || !acct.allowedClientGroups.includes(name)) continue;
          const remaining = acct.allowedClientGroups.filter(g => g !== name);
          if (remaining.length) {
            acct.allowedClientGroups = remaining;
          } else {
            delete acct.allowedClientGroups;
            if (acct.allowedClients === undefined) {
              acct.allowedClients = [];
            }
          }
        }
        updatedAccounts = diskAccounts;
      });
    } catch (error) {
      if (error.statusCode !== 400 && error.statusCode !== 404) throw error;
      send(res, error.statusCode, { ok: false, error: error.message });
      return;
    }
    if (reload) await reload();
    else syncInMemoryState(accountManager, config, nextGroups, updatedAccounts);
    send(res, 200, { ok: true, deleted: name });
    return;
  }

  const rawName = typeof body.name === 'string' ? body.name.trim() : '';
  if (!isValidTrimmedString(rawName, MAX_GROUP_NAME_LEN)) {
    send(res, 400, { ok: false, error: 'group name must be 1..80 trimmed characters' });
    return;
  }
  const previousName = body.previousName === undefined || body.previousName === null
    ? null
    : (isValidTrimmedString(body.previousName, MAX_GROUP_NAME_LEN) ? body.previousName : false);
  if (previousName === false) {
    send(res, 400, { ok: false, error: 'invalid previous group name' });
    return;
  }
  if (!isValidNameArray(body.clients)) {
    send(res, 400, { ok: false, error: 'invalid client list' });
    return;
  }
  const addAccountIds = body.addAccountIds === undefined ? [] : body.addAccountIds;
  const removeAccountIds = body.removeAccountIds === undefined ? [] : body.removeAccountIds;
  if (!isValidNameArray(addAccountIds) || !isValidNameArray(removeAccountIds)) {
    send(res, 400, { ok: false, error: 'invalid account selection' });
    return;
  }
  const addSet = new Set(addAccountIds);
  const removeSet = new Set(removeAccountIds);
  for (const id of addSet) {
    if (removeSet.has(id)) {
      send(res, 400, { ok: false, error: 'conflicting account selection' });
      return;
    }
  }

  const dedupedClients = [...new Set(body.clients)];
  let nextGroups = [];
  let updatedAccounts = null;

  try {
    await atomicConfigUpdate(disk => {
      const existing = normalizedClientGroups(disk.proxy);
      const existingIdx = previousName ? existing.findIndex(g => g.name === previousName) : -1;
      if (previousName && existingIdx === -1) {
        throw Object.assign(new Error('group not found'), { statusCode: 404 });
      }
      const lower = rawName.toLowerCase();
      if (existing.some((g, i) => i !== existingIdx && g.name.toLowerCase() === lower)) {
        throw Object.assign(new Error('group name already exists'), { statusCode: 409 });
      }
      const existingMembers = existingIdx >= 0 ? new Set(existing[existingIdx].clients) : new Set();
      const validClients = clientNames(disk.proxy);
      if (dedupedClients.some(c => !validClients.has(c) && !existingMembers.has(c))) {
        throw Object.assign(new Error('unknown device or application'), { statusCode: 400 });
      }

      const nextEntry = { name: rawName, clients: dedupedClients };
      if (existingIdx >= 0) existing[existingIdx] = nextEntry;
      else existing.push(nextEntry);

      const diskAccounts = Array.isArray(disk.accounts) ? disk.accounts : [];
      const accountById = new Map(diskAccounts.filter(a => a?.id).map(a => [a.id, a]));
      for (const id of addSet) {
        if (!accountById.has(id)) {
          throw Object.assign(new Error('account no longer exists'), { statusCode: 404 });
        }
      }
      for (const id of removeSet) {
        if (!accountById.has(id)) {
          throw Object.assign(new Error('account no longer exists'), { statusCode: 404 });
        }
      }

      if (previousName && previousName !== rawName) {
        for (const acct of diskAccounts) {
          if (!Array.isArray(acct?.allowedClientGroups)) continue;
          if (!acct.allowedClientGroups.includes(previousName)) continue;
          acct.allowedClientGroups = [...new Set(
            acct.allowedClientGroups.map(g => (g === previousName ? rawName : g))
          )];
        }
      }

      for (const id of addSet) {
        const acct = accountById.get(id);
        const groups = Array.isArray(acct.allowedClientGroups) ? acct.allowedClientGroups : [];
        acct.allowedClientGroups = [...new Set([...groups, rawName])];
      }

      for (const id of removeSet) {
        const acct = accountById.get(id);
        if (!Array.isArray(acct.allowedClientGroups)) continue;
        const filtered = acct.allowedClientGroups.filter(g => g !== rawName && g !== previousName);
        if (filtered.length) {
          acct.allowedClientGroups = filtered;
        } else {
          delete acct.allowedClientGroups;
          // Fail-closed: removing the last group must never silently open the profile to everyone.
          if (acct.allowedClients === undefined) {
            acct.allowedClients = [];
          }
        }
      }

      disk.proxy = disk.proxy || {};
      disk.proxy.clientGroups = existing;
      nextGroups = existing;
      updatedAccounts = diskAccounts;
    });
  } catch (error) {
    if (error.statusCode !== 400 && error.statusCode !== 404 && error.statusCode !== 409) throw error;
    send(res, error.statusCode, { ok: false, error: error.message });
    return;
  }

  if (reload) await reload();
  else syncInMemoryState(accountManager, config, nextGroups, updatedAccounts);
  send(res, 200, { ok: true, group: { name: rawName, clients: dedupedClients } });
}
