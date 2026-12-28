import { accountClientName } from './account-access.js';
import { atomicConfigUpdate } from './config.js';
import { readControlJson } from './control-body.js';

function clientNames(proxy) {
  return new Set((proxy?.clientKeys || [])
    .map(entry => accountClientName(entry, proxy))
    .filter(Boolean));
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
    send(res, 200, { ok: true, allowedClients: account.allowedClients ?? null, clients });
    return;
  }

  const { allowedClients } = body;
  if (allowedClients !== null && (!Array.isArray(allowedClients) ||
      allowedClients.some(name => typeof name !== 'string' || !name || name !== name.trim()))) {
    send(res, 400, { ok: false, error: 'invalid client selection' });
    return;
  }
  const selected = allowedClients === null ? null : [...new Set(allowedClients)];
  try {
    await atomicConfigUpdate(disk => {
      const diskAccount = disk.accounts.find(entry => entry?.id === account.id);
      if (!diskAccount) {
        throw Object.assign(new Error('account no longer exists'), { statusCode: 404 });
      }
      const clients = clientNames(disk.proxy);
      if (selected?.some(name => !clients.has(name) && !diskAccount.allowedClients?.includes(name))) {
        throw Object.assign(new Error('unknown device or application'), { statusCode: 400 });
      }
      if (selected === null) delete diskAccount.allowedClients;
      else diskAccount.allowedClients = selected;
    });
  } catch (error) {
    if (error.statusCode !== 400 && error.statusCode !== 404) throw error;
    send(res, error.statusCode, { ok: false, error: error.message });
    return;
  }

  if (reload) await reload();
  else {
    account.allowedClients = selected ?? undefined;
    const configAccount = config.accounts?.find(entry => entry?.id === account.id);
    if (configAccount) {
      if (selected === null) delete configAccount.allowedClients;
      else configAccount.allowedClients = selected;
    }
  }
  send(res, 200, { ok: true, allowedClients: selected });
}
