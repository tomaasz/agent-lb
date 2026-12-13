import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgyAccountStore } from '../src/agy-accounts.js';
const token = email => ({token:{refresh_token:'test'},id_token_email:email});
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'agy-diagnostics-store-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'a.json');
  return { path, store: new AgyAccountStore(path) };
}
test('CAS discards old results after relogin and deletion; private durable history',t=>{
  const {path,store:s}=fixture(t); const a=s.upsert(token('a@example.com'));
  const old=s.snapshot(a.id); const second=new AgyAccountStore(path);
  second.upsert(token('a@example.com'));
  assert.equal(s.applyDiagnostics(a.id,old.version,{status:'forbidden'}),false);
  const fresh=s.snapshot(a.id);
  const batch=s.beginBatch('manual'); assert.equal(second.beginBatch('manual'),null);
  assert.equal(s.applyDiagnostics(a.id,fresh.version,{status:'available',checkedAt:100,telemetry:{plan:{observedAt:100,data:{tierId:'free-tier',projectId:null}}}}),true);
  s.finishBatch(batch,{checked:1});
  assert.equal(new AgyAccountStore(path).history().batches[0].checked,1);
  assert.equal(statSync(path).mode&0o777,0o600);
  second.remove(a.id); assert.equal(s.applyDiagnostics(a.id,fresh.version,{status:'available'}),false);
  assert.equal(s.list().length,0);
});
test('failed measurements retain timestamps, changed context drops previous quotas',t=>{
 const {store:s}=fixture(t); const a=s.upsert(token('a@example.com')); const v=s.snapshot(a.id).version;
 const plan=tierId=>({observedAt:100,data:{tierId,projectId:null}});
 s.applyDiagnostics(a.id,v,{status:'available',checkedAt:100,telemetry:{plan:plan('free-tier'),models:{observedAt:100,data:[]},quotaSummary:{observedAt:100,data:[]}}});
 s.applyDiagnostics(a.id,v,{status:'error',checkedAt:200,telemetry:{}});
 assert.equal(s.list()[0].diagnostics.telemetry.models.observedAt,100);
 assert.equal(s.list()[0].diagnostics.telemetry.models.stale,true);
 s.applyDiagnostics(a.id,v,{status:'available',checkedAt:300,telemetry:{plan:plan('g1-pro-tier')}});
 assert.equal(s.list()[0].diagnostics.telemetry.models,undefined);
});
test('stale mutations preserve other process updates and corrupt files survive',t=>{
 const {path,store:s}=fixture(t); const a=s.upsert(token('a@example.com')); const other=new AgyAccountStore(path);
 const b=s.upsert(token('b@example.com')); other.rename(a.id,'hello');
 assert.equal(s.list().length,2); other.markSeeded(a.id); assert.ok(s.snapshot(b.id));
 writeFileSync(path,'{broken'); assert.throws(()=>s.setEnabled(a.id,false));
 assert.equal(readFileSync(path,'utf8'),'{broken');
});
test('confirmed restrictions survive transport failure until positive check or relogin',t=>{
 const {store:s}=fixture(t); const a=s.upsert(token('a@example.com')); const v=s.snapshot(a.id).version;
 s.applyDiagnostics(a.id,v,{status:'subscription_required',checkedAt:100,checks:{models:{status:'available'}},telemetry:{}});
 assert.equal(s.select(),null);
 s.applyDiagnostics(a.id,v,{status:'error',checkedAt:200,telemetry:{}});
 assert.equal(s.pick(),null);
 s.applyDiagnostics(a.id,v,{status:'available',checkedAt:300,telemetry:{}});
 assert.equal(s.pick().id,a.id);
});
test('pending request counters merge with external changes exactly once',t=>{
 const {path,store:s}=fixture(t); s.now=()=>1000;
 const a=s.upsert(token('a@example.com')); const other=new AgyAccountStore(path,()=>1000);
 s.recordRequest(a.id,{inputTokens:2,outputTokens:3});
 other.rename(a.id,'renamed');
 assert.equal(s.list()[0].stats.requests,1);
 s.setEnabled(a.id,false);
 assert.equal(new AgyAccountStore(path).list()[0].stats.requests,1);
 assert.equal(s.list()[0].name,'renamed');
 s.recordRequest(a.id,{inputTokens:4});
 s.setEnabled(a.id,true);
 assert.equal(new AgyAccountStore(path).list()[0].stats.requests,2);
 clearTimeout(s.statsSaveTimer);
});

test('upgrading subscription via diagnostics or refresh syncs subscription, updates credits and clears stale old-tier quotas', t => {
  const { store: s } = fixture(t);
  let now = 1000;
  s.now = () => now;
  const a = s.upsert(token('upgrade@example.com'));
  const v = s.snapshot(a.id).version;

  s.setSubscription(a.id, { id: 'g1-pro-tier', name: 'Google AI Pro' });
  s.setUsage(a.id, [{ label: 'gemini-3.8-flash-high', remaining: 0.1, resetAt: now + 3600_000 }]);
  s.markQuota(a.id, 600, 'Pro quota spent');
  s.applyDiagnostics(a.id, v, {
    status: 'available',
    checkedAt: 1000,
    nextCheckAt: 1000 + 3600_000,
    telemetry: {
      plan: { observedAt: 1000, data: { tierId: 'g1-pro-tier', name: 'Google AI Pro', label: 'pro', projectId: null, credits: [] } },
      models: { observedAt: 1000, data: [{ id: 'gemini-3.8-flash-high', remainingFraction: 0.1 }] },
      quotaSummary: { observedAt: 1000, data: [{ id: 'g-5h', remainingFraction: 0.1 }] },
    },
  });
  assert.equal(s.list()[0].subscription.id, 'g1-pro-tier');
  assert.equal(s.catalogAccounts()[0].subscription.id, 'g1-pro-tier');

  now = 2000;
  s.applyDiagnostics(a.id, v, {
    status: 'available',
    checkedAt: 2150,
    nextCheckAt: 2150 + 900_000,
    telemetry: {
      plan: {
        observedAt: 2000,
        data: {
          tierId: 'g1-ultra-tier',
          name: 'Google AI Ultra',
          label: 'ultra',
          projectId: null,
          credits: [{ type: 'GOOGLE_ONE_AI', amount: '25000', minimum: '50' }],
        },
      },
      models: { observedAt: 2050, data: [{ id: 'gemini-4-neon-high', remainingFraction: 1 }] },
    },
  });
  const upgraded = s.list()[0];
  assert.deepEqual(upgraded.subscription, { id: 'g1-ultra-tier', name: 'Google AI Ultra 20x', updatedAt: 2000 }, 'subscription.updatedAt must match plan.observedAt, not later checkedAt');
  assert.equal(s.catalogAccounts()[0].subscription.id, 'g1-ultra-tier');
  assert.equal(upgraded.usage, null, 'stale old-tier usage must be cleared on tier change');
  assert.equal(upgraded.quotaUntil, null, 'stale old-tier quota block must be cleared on tier change');
  assert.equal(upgraded.diagnostics.telemetry.quotaSummary, undefined, 'old-tier quotaSummary must be dropped');

  // 2. Concurrent older probe finishing AFTER a newer setSubscription must NOT overwrite the newer subscription or fresh telemetry.plan
  now = 3000;
  s.setSubscription(
    a.id,
    { id: 'g1-pro-tier', name: 'Google AI Pro' },
    { tierId: 'g1-pro-tier', name: 'Google AI Pro', label: 'pro', credits: [] },
  );
  const changed = s.list()[0];
  assert.deepEqual(changed.subscription, { id: 'g1-pro-tier', name: 'Google AI Pro', updatedAt: 3000 });
  assert.equal(changed.diagnostics.telemetry.plan.data.tierId, 'g1-pro-tier');
  assert.equal(changed.diagnostics.telemetry.plan.stale, false);
  assert.equal(changed.diagnostics.telemetry.models, undefined);
  assert.equal(changed.nextCheckAt, 1, 'tier change sets nextCheckAt=1 for immediate scheduler re-probe');

  // Late probe observed at 2500 (older than setSubscription at 3000) finishes at checkedAt=3200
  now = 3200;
  s.applyDiagnostics(a.id, v, {
    status: 'available',
    checkedAt: 3200,
    nextCheckAt: 3200 + 900_000,
    telemetry: {
      plan: { observedAt: 2500, data: { tierId: 'g1-ultra-tier', name: 'Google AI Ultra', label: 'ultra', credits: [{ type: 'GOOGLE_ONE_AI', amount: '25000' }] } },
    },
  });
  const afterLateProbe = s.list()[0];
  assert.deepEqual(afterLateProbe.subscription, { id: 'g1-pro-tier', name: 'Google AI Pro', updatedAt: 3000 }, 'older probe must not revert newer subscription');
  assert.equal(afterLateProbe.diagnostics.telemetry.plan.data.tierId, 'g1-pro-tier', 'older probe must not overwrite newer telemetry.plan');
  assert.equal(afterLateProbe.diagnostics.telemetry.plan.stale, false);

  // 3. Station setUsage reporting a tier change clears old quota blocks and schedules immediate re-probe
  now = 4000;
  s.markQuota(a.id, 600, 'Pro limit');
  s.setUsage(a.id, [{ label: 'gemini-4-neon-high', remaining: 1, resetAt: now + 3600_000 }], { id: 'g1-ultra-tier', name: 'Google AI Ultra' });
  const afterUsageUpgrade = s.list()[0];
  assert.equal(afterUsageUpgrade.subscription.id, 'g1-ultra-tier');
  assert.equal(afterUsageUpgrade.quotaUntil, null, 'setUsage tier change must clear old quotaUntil');
  assert.equal(afterUsageUpgrade.nextCheckAt, 1, 'setUsage tier change must schedule immediate re-probe');
});

test('applyDiagnostics available heals recoverable health blocks while preserving ToS and validation blocks', t => {
  const { store: s } = fixture(t);
  const a = s.upsert(token('heal@example.com'));
  const v = s.snapshot(a.id).version;

  for (const reason of ['transport', 'auth_required', 'access_denied']) {
    s.markFailure(a.id, reason, 60);
    assert.equal(s.list()[0].health.reason, reason);
    s.applyDiagnostics(a.id, v, { status: 'available', checkedAt: 500, telemetry: {} });
    assert.equal(s.list()[0].health, null, `available diagnostics must clear ${reason}`);
  }

  for (const reason of ['tos_violation', 'validation_required']) {
    s.markFailure(a.id, reason, 60);
    s.applyDiagnostics(a.id, v, { status: 'available', checkedAt: 600, telemetry: {} });
    assert.equal(s.list()[0].health.reason, reason, `available diagnostics must preserve ${reason}`);
    s.clearHealth(a.id);
  }
});
