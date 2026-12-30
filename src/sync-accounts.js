import { importCredentials } from './oauth.js';
import { claimDiskRows } from './account-pairing.js';
import { ensureAccountIds } from './account-id.js';

/**
 * Sync accounts from disk config: add new accounts and refresh credentials
 * for existing ones (handles re-imported OAuth tokens, rotated API keys, etc.).
 * Returns the number of new accounts added.
 */
export async function syncAccountsFromDisk(diskConfig, memConfig, accountManager) {
  let added = 0;
  // Read external credentials first. Updating an account's credentials, access
  // list and the client keys in one synchronous pass avoids mixed policy state.
  const importedCredentials = new Map();
  for (const diskAcct of diskConfig.accounts) {
    if (diskAcct.type !== 'oauth' || !diskAcct.importFrom) continue;
    try {
      importedCredentials.set(diskAcct, await importCredentials(diskAcct.importFrom));
    } catch (err) {
      console.error(`[AgentLB] Re-import failed for "${diskAcct.name}": ${err.message}`);
    }
  }

  // Reserve exact IDs before using identity fallbacks for legacy accounts.
  const managerRows = claimDiskRows(diskConfig.accounts, accountManager.accounts);
  const configRows = claimDiskRows(diskConfig.accounts, memConfig.accounts);
  const claimed = new Set(managerRows.values());
  for (const [diskIndex, diskAcct] of diskConfig.accounts.entries()) {
    const mgrIdx = managerRows.get(diskIndex) ?? -1;
    const cfgAcct = memConfig.accounts[configRows.get(diskIndex)];

    if (mgrIdx < 0) {
      // No manager account — which is NOT the same as "not yet known".
      // resolveAccounts drops every entry without a usable credential (an oauth
      // entry with no token, or an importFrom whose file has gone away — what
      // logging out of Claude Code produces), so such an entry has no account
      // for the life of the process. Pushing a config row for it on every pass
      // grew the list without bound: the save carried the duplicate to disk, the
      // next reload found another unclaimable row, and the pair compounded
      // (#200, #235).
      //
      // The account is still added, so an entry whose credential reappears heals
      // on the next reload rather than needing a restart. Only the duplicate
      // config row is suppressed.
      if (!cfgAcct) {
        // Genuinely new. Both lists take the same object, so the account is
        // built carrying its entry's id and the two pair from the moment they
        // exist. ensureAccountIds runs between the two: a hand-copied section
        // arrives holding an id this list already uses, and re-minting it before
        // the account is built keeps the pair correct.
        memConfig.accounts.push(diskAcct);
        ensureAccountIds(memConfig.accounts);
      }
      accountManager.addAccount(diskAcct);
      claimed.add(accountManager.accounts.length - 1);
      added++;
      console.log(cfgAcct
        ? `[AgentLB] Re-admitting known account "${diskAcct.name}" from config`
        : `[AgentLB] Picked up new account "${diskAcct.name}" from config`);
      continue;
    }

    const mgr = accountManager.accounts[mgrIdx];

    // Backfill org identity and pick up renames/priority onto the running
    // account (e.g. after disk-side org disambiguation or a `priority` change).
    if (diskAcct.orgUuid && !mgr.orgUuid) mgr.orgUuid = diskAcct.orgUuid;
    if (diskAcct.orgName && !mgr.orgName) mgr.orgName = diskAcct.orgName;
    for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro', 'oidcClientId', 'oidcIssuer']) {
      if (diskAcct[field] != null) mgr[field] = diskAcct[field];
    }
    if (diskAcct.name && mgr.name !== diskAcct.name) mgr.name = diskAcct.name;
    if (diskAcct.priority != null && mgr.priority !== diskAcct.priority) mgr.priority = diskAcct.priority;
    // A cap edit applies live for the same reason priority does: it is an
    // operator decision about a running fleet, and waiting for a restart to
    // honour a budget defeats the budget.
    mgr.maxUsage = diskAcct.maxUsage ?? null;
    mgr.allowedClients = diskAcct.allowedClients;
    mgr.allowedClientGroups = diskAcct.allowedClientGroups;
    // Third-party-backend bindings are read per request off this object
    // (`account.upstream || upstream`, `account.modelMap` in server.js), so a
    // disk edit must land here to take effect on reload. `|| null` mirrors the
    // constructor's normalization, letting a removal on disk revert the account
    // to the fleet default instead of sticking on the old value.
    mgr.preset = diskAcct.preset || null;
    mgr.upstream = diskAcct.upstream || null;
    mgr.upstreamLabel = diskAcct.upstreamLabel || null;
    mgr.authMode = diskAcct.authMode || null;
    mgr.defaultModel = diskAcct.defaultModel || null;
    mgr.quotaUrl = diskAcct.quotaUrl || null;
    mgr.modelMap = diskAcct.modelMap || null;
    mgr.preset = diskAcct.preset || null;
    mgr.allowPrivateUpstream = typeof diskAcct.allowPrivateUpstream === 'boolean' ? diskAcct.allowPrivateUpstream : null;
    mgr.byokPricing = diskAcct.byokPricing || null;
    // Mirror onto the memConfig entry: the TUI save stencil rebuilds
    // diskConfig.accounts from config.accounts as `{ ...diskAcct, ...live }`,
    // so a stale key there would win the spread and silently overwrite this
    // disk edit on the next save — and the following reload would then revert
    // the running account too. Delete-on-absence keeps the saved JSON clean,
    // the same shape a hand edit produces.
    if (cfgAcct) {
      if (diskAcct.preset) cfgAcct.preset = diskAcct.preset; else delete cfgAcct.preset;
      if (diskAcct.upstream) cfgAcct.upstream = diskAcct.upstream; else delete cfgAcct.upstream;
      if (diskAcct.upstreamLabel) cfgAcct.upstreamLabel = diskAcct.upstreamLabel; else delete cfgAcct.upstreamLabel;
      if (diskAcct.authMode) cfgAcct.authMode = diskAcct.authMode; else delete cfgAcct.authMode;
      if (diskAcct.defaultModel) cfgAcct.defaultModel = diskAcct.defaultModel; else delete cfgAcct.defaultModel;
      if (diskAcct.quotaUrl) cfgAcct.quotaUrl = diskAcct.quotaUrl; else delete cfgAcct.quotaUrl;
      if (diskAcct.modelMap) cfgAcct.modelMap = diskAcct.modelMap; else delete cfgAcct.modelMap;
      if (diskAcct.preset) cfgAcct.preset = diskAcct.preset; else delete cfgAcct.preset;
      if (diskAcct.allowPrivateUpstream) cfgAcct.allowPrivateUpstream = true; else delete cfgAcct.allowPrivateUpstream;
      if (diskAcct.byokPricing) cfgAcct.byokPricing = diskAcct.byokPricing; else delete cfgAcct.byokPricing;
      if (diskAcct.maxUsage != null) cfgAcct.maxUsage = diskAcct.maxUsage; else delete cfgAcct.maxUsage;
      if (diskAcct.allowedClients !== undefined) cfgAcct.allowedClients = diskAcct.allowedClients;
      else delete cfgAcct.allowedClients;
      if (diskAcct.allowedClientGroups !== undefined) cfgAcct.allowedClientGroups = diskAcct.allowedClientGroups;
      else delete cfgAcct.allowedClientGroups;
    }
    // Pick up enable/disable toggles; re-enabling clears a stuck error state.
    const wantDisabled = !!diskAcct.disabled;
    if (mgr.disabled !== wantDisabled) accountManager.setDisabled(mgr.index, wantDisabled);
    if (!diskAcct.refreshRejected && mgr.refreshRejected) {
      mgr.refreshRejected = false;
      mgr._deadRefreshToken = null;
      if (mgr.status === 'error') mgr.status = 'active';
    }

    // Existing account — resolve fresh credentials from disk
    let freshCred = null;
    if (diskAcct.type === 'oauth' && diskAcct.importFrom) {
      freshCred = importedCredentials.get(diskAcct) || null;
    } else if (diskAcct.type === 'oauth' && diskAcct.accessToken) {
      freshCred = { accessToken: diskAcct.accessToken, refreshToken: diskAcct.refreshToken, expiresAt: diskAcct.expiresAt };
    } else if (diskAcct.type === 'apikey' && diskAcct.apiKey) {
      freshCred = { apiKey: diskAcct.apiKey };
    }

    if (!freshCred) continue;

    if (freshCred.accessToken) {
      const typeChanged = mgr.type !== 'oauth';
      if (typeChanged) {
        mgr.type = 'oauth';
      }
      const changed = typeChanged ||
        mgr.credential !== freshCred.accessToken ||
        mgr.refreshToken !== freshCred.refreshToken;
      // Don't overwrite in-memory credentials with staler ones from disk
      // (e.g. after a TUI import updated the AM before saveConfig wrote to disk)
      const diskIsStaler = !typeChanged && freshCred.expiresAt && mgr.expiresAt &&
        freshCred.expiresAt < mgr.expiresAt;
      // A Cursor Grok login stays on disk. The short access token lives only
      // in memory, so a reload that still has that login is not a new credential.
      const grokSessionHeld = mgr._grokSession
        && freshCred.accessToken === mgr._grokSession
        && freshCred.refreshToken === mgr.refreshToken;
      if (changed && !diskIsStaler && !grokSessionHeld) {
        accountManager.updateAccountTokens(mgr.index, freshCred);
        console.log(`[AgentLB] Refreshed credentials for "${mgr.name}"`);
      }
    } else if (freshCred.apiKey && (mgr.type !== 'apikey' || mgr.credential !== freshCred.apiKey)) {
      mgr.type = 'apikey';
      mgr.credential = freshCred.apiKey;
      mgr.refreshToken = null;
      mgr.expiresAt = null;
      mgr._deadRefreshToken = false;
      if (mgr.status === 'error') mgr.status = 'active';
      console.log(`[AgentLB] Updated API key for "${mgr.name}"`);
    }
  }

  // Prune accounts from memory that were deleted from disk config
  for (let i = accountManager.accounts.length - 1; i >= 0; i--) {
    if (!claimed.has(i)) {
      console.log(`[AgentLB] Removing account "${accountManager.accounts[i].name}" (no longer in config)`);
      accountManager.removeAccount(i);
    }
  }

  if (memConfig.proxy && diskConfig.proxy) {
    memConfig.proxy.clientKeys = diskConfig.proxy.clientKeys;
    memConfig.proxy.apiKey = diskConfig.proxy.apiKey;
    if (diskConfig.proxy.clientGroups !== undefined) memConfig.proxy.clientGroups = diskConfig.proxy.clientGroups;
    else delete memConfig.proxy.clientGroups;
  }
  if (memConfig?.proxy && typeof accountManager.bindClientGroups === 'function' && !accountManager._getClientGroups) {
    accountManager.bindClientGroups(() => memConfig.proxy?.clientGroups);
  }
  return added;
}
