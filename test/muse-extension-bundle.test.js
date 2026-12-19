import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  isAllowedExtensionFilename,
  loadMuseExtensionBundle,
  buildMuseExtensionZip,
} from '../src/muse-extension-bundle.js';
import { createMuseControlHandler } from '../src/control-muse.js';
import { isOperatorAllowedPath } from '../src/viewer-users-admin.js';

function mockReq(method) {
  const r = Readable.from([]);
  r.method = method;
  r.headers = {};
  return r;
}

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    chunks: [],
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = headers;
    },
    end(chunk) {
      if (chunk) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    },
    bodyBuffer() {
      return Buffer.concat(this.chunks);
    },
    json() {
      return JSON.parse(this.bodyBuffer().toString('utf8'));
    },
  };
}

test('isAllowedExtensionFilename strictly allows flat safe extension assets and rejects scripts/traversal', () => {
  assert.equal(isAllowedExtensionFilename('manifest.json'), true);
  assert.equal(isAllowedExtensionFilename('background.js'), true);
  assert.equal(isAllowedExtensionFilename('popup.html'), true);
  assert.equal(isAllowedExtensionFilename('README.md'), true);

  assert.equal(isAllowedExtensionFilename('install-windows.ps1'), false);
  assert.equal(isAllowedExtensionFilename('updater.cmd'), false);
  assert.equal(isAllowedExtensionFilename('payload.exe'), false);
  assert.equal(isAllowedExtensionFilename('../manifest.json'), false);
  assert.equal(isAllowedExtensionFilename('native-updater/agentlb-muse-updater.ps1'), false);
  assert.equal(isAllowedExtensionFilename('.env'), false);
});

test('loadMuseExtensionBundle & buildMuseExtensionZip produce valid verified ZIP excluding native-updater subdir', () => {
  const bundle = loadMuseExtensionBundle();
  assert.match(bundle.version, /^2\.\d+\.\d+$/);
  assert.match(bundle.sha256, /^[0-9a-f]{64}$/);
  assert.ok(bundle.files.some((f) => f.name === 'manifest.json'));
  assert.ok(bundle.files.some((f) => f.name === 'background.js'));
  assert.ok(bundle.files.every((f) => !f.name.includes('native-updater') && !f.name.endsWith('.ps1')));

  const zip = buildMuseExtensionZip();
  assert.equal(zip.version, bundle.version);
  assert.equal(zip.sha256, bundle.sha256);
  assert.equal(zip.buffer.subarray(0, 4).toString('binary'), 'PK\x03\x04');

  // Verify ZIP CRC & structure using Python's stdlib zipfile
  const tmpDir = mkdtempSync(join(tmpdir(), 'muse-zip-test-'));
  try {
    const zipPath = join(tmpDir, zip.filename);
    writeFileSync(zipPath, zip.buffer);
    const pyOut = execFileSync(
      'python3',
      ['-c', 'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(len(z.namelist()))', zipPath],
      { encoding: 'utf8' },
    ).trim();
    assert.equal(Number(pyOut), bundle.fileCount);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/muse/extension/* enforces RBAC and serves version, bundle.json, and bundle.zip', async () => {
  const handler = createMuseControlHandler({
    getMuseConfig: () => ({ enabled: true }),
    getMuseStore: () => ({ listPublic: () => [], getReadOnlySummary: () => ({}) }),
    getMuseVpnGuard: () => ({ statusSnapshot: () => ({}) }),
    getMuseTransport: () => ({}),
  });

  // Operator allowlist includes GET /api/muse/extension/*
  assert.equal(isOperatorAllowedPath('GET', '/api/muse/extension/version'), true);
  assert.equal(isOperatorAllowedPath('GET', '/api/muse/extension/bundle.json'), true);
  assert.equal(isOperatorAllowedPath('GET', '/api/muse/extension/bundle.zip'), true);
  assert.equal(isOperatorAllowedPath('POST', '/api/muse/extension/bundle.json'), false);

  // Version endpoint works for admin
  const rVer = mockRes();
  await handler({ req: mockReq('GET'), res: rVer, normApiPath: '/api/muse/extension/version', isAdmin: true, isOperator: false, isViewer: false, clientEntry: null });
  assert.equal(rVer.statusCode, 200);
  const verJson = rVer.json();
  assert.equal(verJson.ok, true);
  assert.match(verJson.version, /^2\.\d+\.\d+$/);
  assert.equal(verJson.files[0].contentBase64, undefined);

  // Version, bundle JSON & ZIP: 403 for viewer and station key
  for (const ctx of [
    { isAdmin: false, isOperator: false, isViewer: true, clientEntry: null },
    { isAdmin: false, isOperator: false, isViewer: false, clientEntry: { name: 'station', allowedProviders: ['muse'] } },
  ]) {
    for (const p of ['/api/muse/extension/version', '/api/muse/extension/bundle.json', '/api/muse/extension/bundle.zip']) {
      const rDeny = mockRes();
      await handler({ req: mockReq('GET'), res: rDeny, normApiPath: p, ...ctx });
      assert.equal(rDeny.statusCode, 403);
    }
  }

  // Bundle ZIP: 200 for admin & operator with application/zip + SHA256 header
  const rZip = mockRes();
  await handler({ req: mockReq('GET'), res: rZip, normApiPath: '/api/muse/extension/bundle.zip', isAdmin: false, isOperator: true, isViewer: false, clientEntry: null });
  assert.equal(rZip.statusCode, 200);
  assert.equal(rZip.headers['Content-Type'], 'application/zip');
  assert.equal(rZip.headers['X-Extension-Sha256'], verJson.sha256);
  assert.equal(rZip.bodyBuffer().subarray(0, 4).toString('binary'), 'PK\x03\x04');
});
