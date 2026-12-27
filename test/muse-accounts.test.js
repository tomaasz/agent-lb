import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MuseAccountStore, parseDriveAccountReply } from '../src/muse-accounts.js';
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

    // Muse must confirm restored quota before routing to this account again.
    nowMs += 65_000;
    assert.equal(store.selectHealthyAccount({ vpnStatusByRegion: centralDownVpn }), null);
    await store.recordProbeResult('muse-1', { state: 'healthy', usage: { weeklyUsedPct: 0 } });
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

  it('tracks approval and keeps an expired web limit until a fresh Muse check', async () => {
    let fakeNow = Date.parse('2026-12-17T12:00:00.000Z');
    const dir = mkdtempSync(join(tmpdir(), 'agentlb-muse-adv-'));
    const storagePath = join(dir, 'accounts', 'accounts.json');
    const encryptionKeyPath = join(dir, 'keys', 'muse.key');
    const store = new MuseAccountStore({
      storagePath,
      encryptionKeyPath,
      regions: ['us-east', 'us-west'],
      defaultRegion: 'us-east',
      now: () => fakeNow,
    });
    await store.addAccount({ name: 'muse-1', vpnRegion: 'us-east' }); // defaults to autoApproveDriveTools: true
    await store.addAccount({ name: 'muse-2', vpnRegion: 'us-west', autoApproveDriveTools: false });
    assert.equal(store.getPublic('muse-1').autoApproveDriveTools, true);
    assert.equal(store.getPublic('muse-2').autoApproveDriveTools, false);
    await store.saveSession('muse-1', { cookies: [{ name: 's', value: '1' }] });
    await store.saveSession('muse-2', { cookies: [{ name: 's', value: '2' }] });

    // awaiting_approval skips account in selectHealthyAccount
    await store.recordSendOutcome('muse-1', {
      ok: true,
      awaitingApproval: true,
      approvalType: 'ui',
      approvalPrompt: 'Allow Drive access to _akta_trans_exchange?',
      reply: 'Waiting for permission',
      autoApprovedActions: [{ button: 'Allow', prompt: 'Read inbox/', outcome: 'approved' }],
    });
    const m1 = store.getPublic('muse-1');
    assert.equal(m1.state, 'awaiting_approval');
    assert.equal(m1.awaitingApproval, true);
    assert.equal(m1.approvalType, 'ui');
    assert.equal(m1.autoApproveDriveTools, true);
    assert.equal(m1.autoApprovalCount, 1);
    assert.equal(m1.lastReplyAt, '2026-12-17T12:00:00.000Z');
    assert.equal(store.getReadOnlySummary().awaitingApproval, 1);
    assert.equal(store.selectHealthyAccount().name, 'muse-2');

    // The reset time makes a browser account due for a probe.
    await store.recordSendOutcome('muse-2', {
      ok: false,
      tokenLimited: true,
      tokenLimitResetAt: '2026-12-17T14:00:00.000Z',
      tokenLimitReason: 'Reached limit until 14:00',
    });
    assert.equal(store.getPublic('muse-2').state, 'token_limited');
    assert.equal(store.getPublic('muse-2').tokenLimitResetAt, '2026-12-17T14:00:00.000Z');

    fakeNow = Date.parse('2026-12-17T14:01:00.000Z');
    assert.equal(store.getPublic('muse-2').state, 'token_limited');
    assert.equal(store.getInternalAccount('muse-2').tokenLimitResetAt, '2026-12-17T14:00:00.000Z');
    assert.equal(store.selectHealthyAccount(), null);
    await store.recordProbeResult('muse-2', {
      state: 'healthy',
      requiresFreshUsage: true,
      usage: { weeklyUsedPct: 0 },
    });
    assert.equal(store.getPublic('muse-2').state, 'healthy');
    assert.equal(store.getPublic('muse-2').tokenLimitResetAt, null);
  });

  it('supports full email account names, encrypted passwords never leaked in public views, and atomic renameAccount', async () => {
    const { store, storagePath, encryptionKeyPath } = makeStore();
    const secretPwd = 'My$uperSecret!Pass2026';

    const created = await store.addAccount({
      name: 'Jan.Kowalski+1@Gmail.com',
      password: secretPwd,
    });
    assert.equal(created.name, 'jan.kowalski+1@gmail.com');
    assert.equal(created.email, 'jan.kowalski+1@gmail.com');
    assert.equal(created.hasPassword, true);
    assert.equal(created.password, undefined);
    assert.equal(created.exchangeDir, '_akta_trans_exchange_jan.kowalski_1_gmail.com');
    assert.equal(created.batchPrefix, 'batch_jan.kowalski_1_gmail.com');
    assert.ok(!JSON.stringify(created).includes(secretPwd));

    // Disk file is encrypted AES-256-GCM and NEVER contains plaintext password
    const rawOnDisk = readFileSync(storagePath, 'utf8');
    assert.ok(!rawOnDisk.includes(secretPwd));

    await store.saveSession('jan.kowalski+1@gmail.com', { cookies: [{ name: 'sid', value: 'cookie-val' }] });
    await store.saveMuseCodeAuth('jan.kowalski+1@gmail.com', { accessToken: 'tok-abc' });

    // Rename preserves session, OAuth, password, and existing exchangeDir/batchPrefix
    const renamed = await store.renameAccount('jan.kowalski+1@gmail.com', 'tomasz@example.com');
    assert.equal(renamed.name, 'tomasz@example.com');
    assert.equal(renamed.label, 'tomasz@example.com');
    assert.equal(renamed.email, 'tomasz@example.com');
    assert.equal(renamed.hasSession, true);
    assert.equal(renamed.hasMuseCodeAuth, true);
    assert.equal(renamed.hasPassword, true);
    assert.equal(renamed.exchangeDir, '_akta_trans_exchange_jan.kowalski_1_gmail.com');
    assert.equal(store.getPublic('jan.kowalski+1@gmail.com'), null);

    // Reload from encrypted disk confirms password + rename persisted
    const reloaded = new MuseAccountStore({
      storagePath,
      encryptionKeyPath,
      regions: ['us-east', 'us-central', 'us-west'],
    });
    assert.equal(reloaded.getInternalAccount('tomasz@example.com').password, secretPwd);
    assert.equal(reloaded.getPublic('tomasz@example.com').password, undefined);

    // Clearing password via updateAccount(null)
    const cleared = await reloaded.updateAccount('tomasz@example.com', { password: null });
    assert.equal(cleared.hasPassword, false);
    assert.equal(reloaded.getInternalAccount('tomasz@example.com').password, null);

    // Refuses rename with 409 while inflight requests are active
    reloaded.beginInflight('tomasz@example.com');
    await assert.rejects(
      () => reloaded.renameAccount('tomasz@example.com', 'busy@example.com'),
      (err) => err?.statusCode === 409 && /in-flight/i.test(err?.message || ''),
    );
    assert.ok(reloaded.getPublic('tomasz@example.com'));
    assert.equal(reloaded.getPublic('busy@example.com'), null);
    reloaded.endInflight('tomasz@example.com');

    // Atomic PATCH { newName, invalidField } rolls back completely without renaming
    await assert.rejects(
      () => reloaded.updateAccount('tomasz@example.com', { newName: 'partial@example.com', vpnRegion: 'no-such-region' }),
      /Unknown vpnRegion/i,
    );
    assert.ok(reloaded.getPublic('tomasz@example.com'));
    assert.equal(reloaded.getPublic('partial@example.com'), null);

    // Rejects invalid names (traversal / double @)
    await assert.rejects(() => reloaded.addAccount({ name: 'a..b@example.com' }));
    await assert.rejects(() => reloaded.addAccount({ name: 'a@b@c.com' }));

    // Fail-closed: cannot store password when encryptionKeyPath is not configured
    const unencryptedRoot = mkdtempSync(join(tmpdir(), 'muse-unenc-'));
    const unencryptedStore = new MuseAccountStore({
      storagePath: join(unencryptedRoot, 'muse.json'),
      encryptionKeyPath: null,
      regions: ['us-east'],
    });
    await assert.rejects(
      () => unencryptedStore.addAccount({ name: 'u@example.com', password: 'secret' }),
      /encryption key is required/i,
    );
  });

  it('recordSendOutcome marks googleDriveConnected=false immediately when Muse replies with revoked Drive error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muse-gd-revoked-'));
    const storagePath = join(dir, 'accounts', 'muse.json');
    const encryptionKeyPath = join(dir, 'keys', 'muse.key');
    const store = new MuseAccountStore({
      storagePath,
      encryptionKeyPath,
      regions: ['direct'],
    });

    await store.addAccount({ name: 'muse-9', vpnRegion: 'direct' });
    await store.recordProbeResult('muse-9', {
      state: 'healthy',
      connectors: { googleDriveConnected: true, connectedApps: ['Google Drive', 'Notion'] },
    });
    assert.equal(store.getPublic('muse-9').googleDriveConnected, true);

    // Benign reply mentioning "wygasło" / "expired" about historical records must NOT flip googleDriveConnected=false
    const stillOk = await store.recordSendOutcome('muse-9', {
      ok: true,
      reply: 'Sprawdziłam Dysk Google — pełnomocnictwo z dokumentu wygasło w 1842 r. i plik zawiera expired records.',
    });
    assert.equal(stillOk.googleDriveConnected, true);

    // Non-Drive connector error must NOT flip googleDriveConnected=false
    const gmailErr = await store.recordSendOutcome('muse-9', {
      ok: true,
      reply: 'Gmail connector is not connected; reconnect required.',
    });
    assert.equal(gmailErr.googleDriveConnected, true);

    const updated = await store.recordSendOutcome('muse-9', {
      ok: true,
      reply: 'Nie mam teraz dostępu: status Dysku Google to not_connected — connector is not connected; reconnect required. Połącz Dysk ponownie.',
    });
    assert.equal(updated.googleDriveConnected, false);
    assert.deepEqual(updated.connectedApps, ['Notion']);
  });

  it('parseDriveAccountReply & recordDriveAccountCheck persist googleDriveEmail and strip it on disconnect', async () => {
    // Picks personal Google email over Muse mailbox and service account
    const parsed = parseDriveAccountReply(
      'Konto Muse hemant.dubey@wapium.com jest połączone z Google Drive: gotovalues@gmail.com (udostępnione dla akta-exchange@morphe-updater.iam.gserviceaccount.com).',
      { museEmail: 'hemant.dubey@wapium.com' },
    );
    assert.deepEqual(parsed, { connected: true, email: 'gotovalues@gmail.com' });

    assert.deepEqual(parseDriveAccountReply('BRAK_DOSTEPU'), { connected: false, email: null });
    assert.deepEqual(
      parseDriveAccountReply('Sprawdzam połączenie z Dyskiem — podam wyłącznie adres e-mail konta albo BRAK_DOSTEPU.'),
      { connected: null, email: null },
    );
    assert.deepEqual(
      parseDriveAccountReply('Sprawdzam połączenie z Dyskiem — podam adres e-mail albo BRAK_DOSTEPU. gotovalues@gmail.com'),
      { connected: true, email: 'gotovalues@gmail.com' },
    );
    assert.deepEqual(
      parseDriveAccountReply('Dysk Google jest rozłączony (błąd uwierzytelniania od 15:12).'),
      { connected: false, email: null },
    );
    assert.deepEqual(
      parseDriveAccountReply('Widzę tylko konto serwisowe akta-exchange@morphe-updater.iam.gserviceaccount.com.'),
      { connected: null, email: null },
    );
    assert.deepEqual(parseDriveAccountReply('Sprawdziłem dysk, jest ok.'), { connected: null, email: null });

    const { store, storagePath, encryptionKeyPath } = makeStore({ regions: ['direct'], defaultRegion: 'direct' });
    await store.addAccount({ name: 'muse-10', email: 'hemant.dubey@wapium.com', vpnRegion: 'direct' });
    const saved = await store.recordDriveAccountCheck('muse-10', { connected: true, email: 'Gotovalues@Gmail.com' });
    assert.equal(saved.googleDriveConnected, true);
    assert.equal(saved.googleDriveEmail, 'gotovalues@gmail.com');

    // Reload verifies encrypted persistence
    const reloaded = new MuseAccountStore({ storagePath, encryptionKeyPath, regions: ['direct'], defaultRegion: 'direct' });
    assert.equal(reloaded.getPublic('muse-10').googleDriveEmail, 'gotovalues@gmail.com');

    // Revoked Drive clears googleDriveEmail
    const revoked = await reloaded.recordDriveAccountCheck('muse-10', { connected: false, email: null });
    assert.equal(revoked.googleDriveConnected, false);
    assert.equal(revoked.googleDriveEmail, null);
  });

  it('recordProbeResult & _loadSync heal Google Drive relogin entries ("Needs you to log in" / "Wymagane zalogowanie") even from older bridge output', async () => {
    const { store, storagePath, encryptionKeyPath } = makeStore({ regions: ['direct'], defaultRegion: 'direct' });
    await store.addAccount({ name: 'muse-5', vpnRegion: 'direct' });
    await store.recordDriveAccountCheck('muse-5', { connected: true, email: 'gotovalues@gmail.com' });

    const probedEn = await store.recordProbeResult('muse-5', {
      state: 'healthy',
      connectors: {
        googleDriveConnected: true,
        connectedApps: ['Google Drive Needs you to log in', 'OpenTable'],
      },
    });
    assert.equal(probedEn.googleDriveConnected, false);
    assert.equal(probedEn.googleDriveEmail, null);
    assert.deepEqual(probedEn.connectedApps, ['OpenTable']);

    const probedPl = await store.recordProbeResult('muse-5', {
      state: 'healthy',
      connectors: {
        googleDriveConnected: true,
        connectedApps: ['Dysk Google Wymagane zalogowanie', 'OpenTable'],
      },
    });
    assert.equal(probedPl.googleDriveConnected, false);
    assert.deepEqual(probedPl.connectedApps, ['OpenTable']);

    // Simulate legacy on-disk state where googleDriveConnected was saved as true alongside relogin string
    const accInternal = store.getInternalAccount('muse-5');
    accInternal.googleDriveConnected = true;
    accInternal.connectedApps = ['Google Drive Needs you to log in', 'OpenTable'];
    await store._persist();
    const reloaded = new MuseAccountStore({ storagePath, encryptionKeyPath, regions: ['direct'], defaultRegion: 'direct' });
    const healed = reloaded.getPublic('muse-5');
    assert.equal(healed.googleDriveConnected, false);
    assert.equal(healed.googleDriveEmail, null);
    assert.deepEqual(healed.connectedApps, ['OpenTable']);
  });
});
