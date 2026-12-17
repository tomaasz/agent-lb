import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MuseAccountStore } from '../src/muse-accounts.js';
import { classifyVaultItem } from '../src/vault-provider.js';
import { matchCandidateInPool, evaluateVaultRecommendation, buildImportedAccountFromVaultItem } from '../src/vault-discovery.js';

function makeStore(opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'muse-acct-'));
  return {
    root,
    storagePath: join(root, 'accounts', 'muse.json'),
    encryptionKeyPath: join(root, 'keys', 'muse.key'),
    store: new MuseAccountStore({
      storagePath: join(root, 'accounts', 'muse.json'),
      encryptionKeyPath: join(root, 'keys', 'muse.key'),
      regions: ['us-east', 'us-central', 'us-west'],
      defaultRegion: 'us-east',
      ...opts,
    }),
  };
}

describe('MuseAccountStore & 1Password Muse read-only discovery', () => {
  it('auto-balances sticky vpnRegions across us-east/us-central/us-west and persists encrypted sessions', async () => {
    const { store, storagePath, encryptionKeyPath } = makeStore();
    const a1 = await store.addAccount({ name: 'muse-1', email: 'm1@example.com' });
    const a2 = await store.addAccount({ name: 'muse-2', email: 'm2@example.com' });
    const a3 = await store.addAccount({ name: 'muse-3', email: 'm3@example.com' });
    const a4 = await store.addAccount({ name: 'muse-4' });

    assert.equal(a1.vpnRegion, 'us-east');
    assert.equal(a1.exchangeDir, '_akta_trans_exchange');
    assert.equal(a1.batchPrefix, 'batch');
    assert.equal(a1.state, 'login_required');

    assert.equal(a2.vpnRegion, 'us-central');
    assert.equal(a2.exchangeDir, '_akta_trans_exchange_muse-2');
    assert.equal(a3.vpnRegion, 'us-west');
    assert.equal(a4.vpnRegion, 'us-east');

    await store.saveSession('muse-1', { cookies: [{ name: 'sid', value: 'secret-token-xyz' }] });
    const pub = store.getPublic('muse-1');
    assert.equal(pub.state, 'healthy');
    assert.equal(pub.hasSession, true);
    assert.ok(!JSON.stringify(pub).includes('secret-token-xyz'));

    // Reload from encrypted disk
    const reloaded = new MuseAccountStore({
      storagePath,
      encryptionKeyPath,
      regions: ['us-east', 'us-central', 'us-west'],
    });
    assert.equal(reloaded.getPublic('muse-1').state, 'healthy');
    assert.equal(reloaded.getInternalAccount('muse-1').sessionBlob.cookies[0].value, 'secret-token-xyz');
  });

  it('selects least-loaded healthy account skipping token_limited, login_required, and unhealthy VPN regions', async () => {
    let nowMs = 1_700_000_000_000;
    const { store } = makeStore({ now: () => nowMs });
    await store.addAccount({ name: 'muse-1', vpnRegion: 'us-east' });
    await store.addAccount({ name: 'muse-2', vpnRegion: 'us-central' });
    await store.addAccount({ name: 'muse-3', vpnRegion: 'us-west' });

    await store.saveSession('muse-1', { cookies: [] });
    await store.saveSession('muse-2', { cookies: [] });
    // muse-3 stays login_required

    const allHealthyVpn = {
      'us-east': { ok: true, country: 'US', ip: '198.51.100.1' },
      'us-central': { ok: true, country: 'US', ip: '198.51.100.2' },
      'us-west': { ok: true, country: 'US', ip: '198.51.100.3' },
    };

    const pick1 = store.selectHealthyAccount({ vpnStatusByRegion: allHealthyVpn });
    assert.equal(pick1.name, 'muse-1');

    // Simulate muse-1 active inflight -> picks muse-2
    store.beginInflight('muse-1');
    const pick2 = store.selectHealthyAccount({ vpnStatusByRegion: allHealthyVpn });
    assert.equal(pick2.name, 'muse-2');
    store.endInflight('muse-1');

    // Mark muse-1 token_limited with reset in 60s -> picks muse-2
    await store.reportTokenLimit('muse-1', { resetAt: new Date(nowMs + 60_000).toISOString() });
    assert.equal(store.selectHealthyAccount({ vpnStatusByRegion: allHealthyVpn }).name, 'muse-2');

    // If us-central VPN drops while muse-1 is still token_limited -> null (NEVER hops muse-2 to us-east!)
    const centralDownVpn = {
      ...allHealthyVpn,
      'us-central': { ok: false, country: null, ip: null },
    };
    assert.equal(store.selectHealthyAccount({ vpnStatusByRegion: centralDownVpn }), null);
    assert.equal(store.getPublic('muse-2', { vpnStatusByRegion: centralDownVpn }).state, 'vpn_unavailable');
    assert.equal(store.getPublic('muse-2').vpnRegion, 'us-central');

    // Advance past tokenLimitResetAt -> muse-1 auto-recovers
    nowMs += 65_000;
    assert.equal(store.selectHealthyAccount({ vpnStatusByRegion: centralDownVpn }).name, 'muse-1');
  });

  it('plans region-interleaved broadcast order and exposes zero-PII read-only summary', async () => {
    const { store } = makeStore();
    for (let i = 1; i <= 6; i++) {
      await store.addAccount({ name: `muse-${i}`, email: `secret${i}@example.com` });
      await store.saveSession(`muse-${i}`, { cookies: [{ name: 'c', value: `tok-${i}` }] });
    }
    const vpn = {
      'us-east': { ok: true, country: 'US', ip: '198.51.100.1' },
      'us-central': { ok: true, country: 'US', ip: '198.51.100.2' },
      'us-west': { ok: true, country: 'US', ip: '198.51.100.3' },
    };
    const order = store.planBroadcastOrder({ vpnStatusByRegion: vpn });
    assert.deepEqual(
      order.map((a) => a.vpnRegion),
      ['us-east', 'us-central', 'us-west', 'us-east', 'us-central', 'us-west'],
    );

    const summary = store.getReadOnlySummary(vpn);
    assert.equal(summary.total, 6);
    assert.equal(summary.healthy, 6);
    assert.equal(summary.vpnHealthyRegions, 3);
    assert.ok(!JSON.stringify(summary).includes('secret1@example.com'));
    assert.ok(!JSON.stringify(summary).includes('tok-1'));
  });

  it('classifies 1Password Muse items strictly as login_only without exposing passwords and deduplicates cleanly', async () => {
    const classified = classifyVaultItem({
      id: 'op-muse-4',
      vaultId: 'v-ai',
      vaultName: 'AI-Accounts',
      title: 'Muse 4',
      urls: ['https://muse.ai/'],
      tags: ['muse'],
      fields: [
        { purpose: 'USERNAME', label: 'username', value: 'muse4@example.com' },
        { purpose: 'PASSWORD', label: 'password', type: 'CONCEALED', value: 'NEVER-EXPOSE-THIS-PASSWORD' },
      ],
    });
    assert.equal(classified.summary.provider, 'muse');
    assert.equal(classified.summary.credentialKind, 'login_only');
    assert.ok(!JSON.stringify(classified).includes('NEVER-EXPOSE-THIS-PASSWORD'));

    const recNew = evaluateVaultRecommendation({
      summary: classified.summary,
      poolMatch: matchCandidateInPool(classified, [], [], []),
      probeResult: null,
    });
    assert.equal(recNew.recommendation, 'needs_guided_login');
    assert.equal(recNew.action, 'start_muse_login');
    assert.equal(recNew.canDirectImport, false);

    // Direct password auto-import MUST remain refused
    assert.throws(() => buildImportedAccountFromVaultItem(classified));

    // Deduplicate against MuseAccountStore
    const { store } = makeStore();
    await store.addAccount({ name: 'muse-4', email: 'muse4@example.com', vaultRef: { provider: '1password', itemId: 'op-muse-4' } });
    await store.saveSession('muse-4', { cookies: [] });
    const matched = matchCandidateInPool(classified, [], [], store.listPublic());
    assert.equal(matched.inPool, true);
    assert.equal(matched.poolType, 'muse');
    assert.equal(matched.matchReason, 'vault_ref');
    assert.equal(matched.needsAttention, false);
  });

  it('rolls back in-memory state if encrypted persistence fails (lost encryption key)', async () => {
    const { store, encryptionKeyPath } = makeStore();
    await store.addAccount({ name: 'muse-1', label: 'Original' });
    unlinkSync(encryptionKeyPath);

    await assert.rejects(() => store.addAccount({ name: 'muse-2' }), /Missing Muse encryption key/i);
    assert.equal(store.getPublic('muse-2'), null);

    await assert.rejects(() => store.updateAccount('muse-1', { label: 'Mutated' }), /Missing Muse encryption key/i);
    assert.equal(store.getPublic('muse-1').label, 'Original');
  });

  it('persists scraped usage & Google Drive connector, prioritizes lower usage, and auto-recovers 100% limit', async () => {
    const { store, storagePath, encryptionKeyPath } = makeStore();
    await store.addAccount({ name: 'muse-1', vpnRegion: 'us-east' });
    await store.addAccount({ name: 'muse-2', vpnRegion: 'us-central' });
    await store.saveSession('muse-1', { cookies: [{ name: 's', value: '1' }] });
    await store.saveSession('muse-2', { cookies: [{ name: 's', value: '2' }] });

    await store.recordProbeResult('muse-1', {
      state: 'healthy',
      usage: {
        plan: 'Free plan',
        weeklyUsedPct: 82,
        weeklyResetsText: 'Dec 23',
        additionalUsedPct: 0,
        additionalRemainingText: '4B tokens left',
        additionalNeverExpires: true,
      },
      connectors: {
        googleDriveConnected: true,
        connectedApps: ['Google Drive', 'Fever'],
      },
    });
    await store.recordProbeResult('muse-2', {
      state: 'healthy',
      usage: {
        plan: 'Free plan',
        weeklyUsedPct: 12,
        weeklyResetsText: 'Dec 23',
        additionalUsedPct: 0,
        additionalRemainingText: '4B tokens left',
      },
      connectors: {
        googleDriveConnected: false,
        connectedApps: ['Fever'],
      },
    });

    // Lower weeklyUsedPct (muse-2 at 12%) beats muse-1 (82%)
    const best = store.selectHealthyAccount();
    assert.equal(best.name, 'muse-2');

    // Persists across reload
    const reloaded = new MuseAccountStore({
      storagePath,
      encryptionKeyPath,
      regions: ['us-east', 'us-central', 'us-west'],
      defaultRegion: 'us-east',
    });
    const m1 = reloaded.getPublic('muse-1');
    assert.equal(m1.usage.weeklyUsedPct, 82);
    assert.equal(m1.usage.weeklyResetsText, 'Dec 23');
    assert.equal(m1.usage.additionalRemainingText, '4B tokens left');
    assert.equal(m1.googleDriveConnected, true);
    assert.deepEqual(m1.connectedApps, ['Google Drive', 'Fever']);
    assert.equal(reloaded.getReadOnlySummary().googleDriveConnected, 1);

    // 100% weekly + 100% additional marks account token_limited; dropping below 100% recovers it
    await reloaded.recordProbeResult('muse-2', {
      state: 'token_limited',
      detail: 'muse_usage_100pct',
      usage: { plan: 'Free plan', weeklyUsedPct: 100, additionalUsedPct: 100 },
    });
    assert.equal(reloaded.getPublic('muse-2').state, 'token_limited');
    assert.equal(reloaded.selectHealthyAccount().name, 'muse-1');

    await reloaded.recordProbeResult('muse-2', {
      state: 'healthy',
      usage: { plan: 'Free plan', weeklyUsedPct: 0, additionalUsedPct: 0 },
    });
    assert.equal(reloaded.getPublic('muse-2').state, 'healthy');
    assert.equal(reloaded.selectHealthyAccount().name, 'muse-2');
  });
});
