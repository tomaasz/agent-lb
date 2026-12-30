import { safeKeyEqual } from './access-control.js';

export function isAccountRestricted(account) {
  return account?.allowedClients !== undefined || account?.allowedClientGroups !== undefined;
}

export function attachClientGroups(account, getClientGroups) {
  if (!account || typeof account !== 'object') return account;
  Object.defineProperty(account, '_getClientGroups', {
    value: typeof getClientGroups === 'function' ? getClientGroups : null,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return account;
}

// Only an authenticated named client key can use a restricted account — either
// directly via `allowedClients` or live via membership in an `allowedClientGroups` group.
export function accountAllowsClient(account, clientName, clientGroups) {
  if (!isAccountRestricted(account)) return true;
  if (typeof clientName !== 'string' || !clientName) return false;
  const allowed = account?.allowedClients;
  if (Array.isArray(allowed) && allowed.includes(clientName)) return true;
  const groupNames = account?.allowedClientGroups;
  if (!Array.isArray(groupNames) || !groupNames.length) return false;
  const groups = clientGroups !== undefined
    ? clientGroups
    : (typeof account?._getClientGroups === 'function' ? account._getClientGroups() : undefined);
  if (!Array.isArray(groups) || !groups.length) return false;
  for (const groupName of groupNames) {
    const group = groups.find(entry => entry && entry.name === groupName);
    if (group && Array.isArray(group.clients) && group.clients.includes(clientName)) return true;
  }
  return false;
}

export function excludeRestrictedAccounts(accounts, exclude, clientName, clientGroups) {
  let combined = exclude;
  for (const account of accounts) {
    if (accountAllowsClient(account, clientName, clientGroups)) continue;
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
