import { accountClientName, isAccountRestricted } from './account-access.js';
import { atomicConfigUpdate } from './config.js';
import { readControlJson } from './control-body.js';

export function clientNames(proxy) {
  return new Set((proxy?.clientKeys || [])
    .map(entry => accountClientName(entry, proxy))
    .filter(Boolean));
}

export function normalizedClientGroups(proxy) {
  if (!Array.isArray(proxy?.clientGroups)) return [];
  return proxy.clientGroups
    .filter(entry => entry && typeof entry.name === 'string' && entry.name.trim())
    .map(entry => ({
      name: entry.name.trim(),
      clients: Array.isArray(entry.clients)
        ? [...new Set(entry.clients.filter(c => typeof c === 'string' && c.trim()).map(c => c.trim()))]
        : [],
    }));
}

function isValidNameArray(value) {
  return Array.isArray(value) &&
    value.every(name => typeof name === 'string' && Boolean(name) && name === name.trim());
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// The server applies administrator authorization and its same-origin checks
// before dispatching account management requests here.
export async function handleAccountAccess(req, res, { accountManager, config, reload }) {
  let body;
  if (req.method === 'POST') {
    try {
      body = await readControlJson(req);
    } catch (error) {
      send(res, error.message === 'body too large' ? 413 : 400, { ok: false, error: 'invalid request body' });
      return;
    }
  }
  const id = body ? body.id : new URL(req.url, 'http://localhost').searchParams.get('id');
  const account = id && accountManager.accounts.find(entry => entry.id === id);
  if (!account) {
    send(res, 404, { ok: false, error: 'account not found' });
    return;
  }

  if (!body) {
    const clients = [...clientNames(config.proxy)].sort();
    const groups = normalizedClientGroups(config.proxy);
    const restricted = isAccountRestricted(account);
    send(res, 200, {
      ok: true,
      restricted,
      allowedClients: restricted ? (Array.isArray(account.allowedClients) ? account.allowedClients : []) : null,
      allowedClientGroups: restricted ? (Array.isArray(account.allowedClientGroups) ? account.allowedClientGroups : []) : null,
      clients,
      groups,
    });
    return;
  }

  const { allowedClients, allowedClientGroups } = body;
  const unrestrict = allowedClients === null &&
    (allowedClientGroups === undefined || allowedClientGroups === null);

  let selectedClients = null;
  let selectedGroups = null;
  if (!unrestrict) {
    const hasClients = allowedClients !== undefined;
    const hasGroups = allowedClientGroups !== undefined;
    if (!hasClients && !hasGroups) {
      send(res, 400, { ok: false, error: 'invalid client selection' });
      return;
    }
    if (hasClients && !isValidNameArray(allowedClients)) {
      send(res, 400, { ok: false, error: 'invalid client selection' });
      return;
    }
    if (hasGroups && !isValidNameArray(allowedClientGroups)) {
      send(res, 400, { ok: false, error: 'invalid group selection' });
      return;
    }
    selectedClients = [...new Set(allowedClients || [])];
    selectedGroups = [...new Set(allowedClientGroups || [])];
  }

  try {
    await atomicConfigUpdate(disk => {
      const diskAccount = disk.accounts.find(entry => entry?.id === account.id);
      if (!diskAccount) {
        throw Object.assign(new Error('account no longer exists'), { statusCode: 404 });
      }
      if (unrestrict) {
        delete diskAccount.allowedClients;
        delete diskAccount.allowedClientGroups;
        return;
      }
      const clients = clientNames(disk.proxy);
      if (selectedClients.some(name => !clients.has(name) && !diskAccount.allowedClients?.includes(name))) {
        throw Object.assign(new Error('unknown device or application'), { statusCode: 400 });
      }
      const knownGroups = new Set(normalizedClientGroups(disk.proxy).map(g => g.name));
      if (selectedGroups.some(name => !knownGroups.has(name) && !diskAccount.allowedClientGroups?.includes(name))) {
        throw Object.assign(new Error('unknown client group'), { statusCode: 400 });
      }
      if (selectedClients.length || !selectedGroups.length) {
        diskAccount.allowedClients = selectedClients;
      } else {
        delete diskAccount.allowedClients;
      }
      if (selectedGroups.length) {
        diskAccount.allowedClientGroups = selectedGroups;
      } else {
        delete diskAccount.allowedClientGroups;
      }
    });
  } catch (error) {
    if (error.statusCode !== 400 && error.statusCode !== 404) throw error;
    send(res, error.statusCode, { ok: false, error: error.message });
    return;
  }

  const storedClients = unrestrict ? undefined : (selectedClients.length || !selectedGroups.length ? selectedClients : undefined);
  const storedGroups = unrestrict ? undefined : (selectedGroups.length ? selectedGroups : undefined);
  if (reload) await reload();
  else {
    account.allowedClients = storedClients;
    account.allowedClientGroups = storedGroups;
    const configAccount = config.accounts?.find(entry => entry?.id === account.id);
    if (configAccount) {
      if (storedClients === undefined) delete configAccount.allowedClients;
      else configAccount.allowedClients = storedClients;
      if (storedGroups === undefined) delete configAccount.allowedClientGroups;
      else configAccount.allowedClientGroups = storedGroups;
    }
  }
  send(res, 200, {
    ok: true,
    restricted: !unrestrict,
    allowedClients: unrestrict ? null : selectedClients,
    allowedClientGroups: unrestrict ? null : selectedGroups,
  });
}
