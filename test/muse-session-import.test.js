import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { normalizeImportedMuseSession } from '../src/muse-session-import.js';
import { MuseAccountStore } from '../src/muse-accounts.js';
import { createMuseControlHandler } from '../src/control-muse.js';

function mockReq(method, bodyObj) {
  const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
  const r = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  r.method = method;
  r.headers = { 'content-type': 'application/json' };
  return r;
}

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = headers;
    },
    end(chunk = '') {
      this.body += String(chunk);
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

describe('Muse browser session import', () => {
  it('normalizes Chrome Cookie-Editor arrays and strictly strips non-Muse/Meta domains', () => {
    const out = normalizeImportedMuseSession([
      {
        name: 'hatch_sess',
        value: 'secret-token-value',
        domain: '.muse.ai',
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'no_restriction',
        expirationDate: 1900000000.42,
      },
      {
        name: 'c_user',
        value: '12345',
        domain: '.auth.meta.com',
        path: '/',
        sameSite: 'lax',
      },
      {
        name: 'SID',
        value: 'should-be-dropped',
        domain: '.google.com',
        path: '/',
      },
      {
        name: 'gh_sess',
        value: 'should-also-be-dropped',
        domain: 'github.com',
        path: '/',
      },
    ]);

    assert.equal(out.cookieCount, 2);
    assert.equal(out.museCookieCount, 1);
    assert.equal(out.strippedOtherDomains, 2);
    assert.deepEqual(out.domains, ['.muse.ai', '.auth.meta.com']);
    assert.equal(out.sessionBlob.cookies[0].sameSite, 'None');
    assert.equal(out.sessionBlob.cookies[0].expires, 1900000000);
    assert.equal(out.sessionBlob.cookies[1].sameSite, 'Lax');
  });

  it('rejects empty or non-muse.ai cookie dumps', () => {
    assert.throws(() => normalizeImportedMuseSession([]), /empty/i);
    assert.throws(
      () => normalizeImportedMuseSession([{ name: 'SID', value: 'x', domain: '.google.com' }]),
      /No muse\.ai session cookies/i,
    );
    assert.throws(() => normalizeImportedMuseSession('not-json'), /valid JSON/i);
    assert.throws(
      () => normalizeImportedMuseSession([{ name: 'evil', value: 'x', domain: 'agentlb.gotova.pl/.muse.ai' }]),
      /No muse\.ai session cookies/i,
    );
    const cleanedPath = normalizeImportedMuseSession([
      { name: 'hatch_sess', value: 'ok', domain: '.muse.ai', path: '/chat?evil=1#frag' },
    ]);
    assert.equal(cleanedPath.sessionBlob.cookies[0].path, '/');
  });

  it('enforces admin/operator RBAC on POST /api/muse/accounts/:name/import-session and supports verify=true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muse-import-test-'));
    const keyDir = mkdtempSync(join(tmpdir(), 'muse-import-key-'));
    try {
      const store = new MuseAccountStore({
        storagePath: join(dir, 'accounts.json'),
        encryptionKeyPath: join(keyDir, 'muse.key'),
        regions: ['direct'],
        defaultRegion: 'direct',
      });
      await store.addAccount({ name: 'muse-9', vpnRegion: 'direct' });

      let probedCount = 0;
      const handler = createMuseControlHandler({
        getMuseConfig: () => ({ enabled: true, defaultRegion: 'direct' }),
        getMuseStore: () => store,
        getMuseVpnGuard: () => ({
          statusSnapshot: () => ({ direct: { ok: true, mode: 'direct', country: 'PL' } }),
          async assertUsEgress() { return { ok: true, mode: 'direct', country: 'PL', ip: '203.0.113.10' }; },
        }),
        getMuseTransport: () => ({
          async checkSession() {
            probedCount += 1;
            return {
              state: 'healthy',
              detail: 'ok',
              usage: { plan: 'Free plan', weeklyUsedPct: 0, weeklyResetsText: 'Dec 25' },
              connectors: { googleDriveConnected: true, connectedApps: ['Google Drive'] },
            };
          },
        }),
      });

      // 1. Station/client key MUST get 403
      const resClient = mockRes();
      await handler({
        req: mockReq('POST', { cookies: [{ name: 'hatch_sess', value: 'abc', domain: '.muse.ai' }] }),
        res: resClient,
        normApiPath: '/api/muse/accounts/muse-9/import-session',
        isAdmin: false,
        isOperator: false,
        isViewer: false,
        clientEntry: { name: 'akta-trans', allowedProviders: ['muse'] },
      });
      assert.equal(resClient.statusCode, 403);

      // 2. Admin import with verify: true saves encrypted session & probes live status
      const resAdmin = mockRes();
      await handler({
        req: mockReq('POST', {
          cookies: [
            { name: 'hatch_sess', value: 'abc', domain: '.muse.ai', secure: true, httpOnly: true },
            { name: 'other', value: 'dropme', domain: '.example.com' },
          ],
          email: 'm9@example.com',
          verify: true,
        }),
        res: resAdmin,
        normApiPath: '/api/muse/accounts/muse-9/import-session',
        isAdmin: true,
        isOperator: false,
        isViewer: false,
        clientEntry: null,
      });
      assert.equal(resAdmin.statusCode, 200);
      const body = resAdmin.json();
      assert.equal(body.ok, true);
      assert.equal(body.imported.cookieCount, 1);
      assert.equal(body.imported.strippedOtherDomains, 1);
      assert.equal(body.account.hasSession, true);
      assert.equal(body.account.email, 'm9@example.com');
      assert.equal(body.account.googleDriveConnected, true);
      assert.equal(probedCount, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(keyDir, { recursive: true, force: true });
    }
  });
});
