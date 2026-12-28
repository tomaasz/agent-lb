import { safeKeyEqual } from './access-control.js';

// Only an authenticated named client key can use a restricted account.
export function accountAllowsClient(account, clientName) {
  const allowed = account?.allowedClients;
  return allowed === undefined ||
    (typeof clientName === 'string' && Array.isArray(allowed) && allowed.includes(clientName));
}

export function excludeRestrictedAccounts(accounts, exclude, clientName) {
  let combined = exclude;
  for (const account of accounts) {
    if (accountAllowsClient(account, clientName)) continue;
    if (combined === exclude) combined = new Set(exclude || []);
    combined.add(account.index);
  }
  return combined;
}

export function accountClientName(clientEntry, proxy) {
  // A legacy alias of the shared key can still have a usage counter, but it
  // is not a separate credential and cannot unlock restricted accounts.
  if (!clientEntry?.key || safeKeyEqual(clientEntry.key, proxy?.apiKey)) return null;
  return typeof clientEntry.name === 'string' ? clientEntry.name.trim() || null : null;
}

