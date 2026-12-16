import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { syncTokenLimitToAkta } from '../src/muse-akta-sync.js';

function startAktaMock(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('muse-akta-sync bidirectional token-limit sync', () => {
  it('pushes report and clear form actions to /audit/muse/<worker>/token-limit', async () => {
    const calls = [];
    const mock = await startAktaMock(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      calls.push({
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(303, { location: '/audit/muse' });
      res.end();
    });
    try {
      const cfg = { enabled: true, baseUrl: mock.url, allowPrivateTarget: true, timeoutMs: 3000 };
      const r1 = await syncTokenLimitToAkta({ aktaSyncConfig: cfg, workerName: 'muse-2', action: 'report', source: 'agent-lb' });
      assert.equal(r1.synced, true);
      assert.equal(r1.status, 303);

      const r2 = await syncTokenLimitToAkta({ aktaSyncConfig: cfg, workerName: 'muse-2', action: 'clear', source: 'dashboard' });
      assert.equal(r2.synced, true);

      assert.equal(calls.length, 2);
      assert.equal(calls[0].url, '/audit/muse/muse-2/token-limit');
      assert.equal(calls[0].body, 'action=report');
      assert.equal(calls[1].body, 'action=clear');
    } finally {
      mock.server.close();
    }
  });

  it('prevents infinite echo loops when source is akta-trans', async () => {
    let hits = 0;
    const mock = await startAktaMock((req, res) => {
      hits += 1;
      res.writeHead(303);
      res.end();
    });
    try {
      const cfg = { enabled: true, baseUrl: mock.url, allowPrivateTarget: true, timeoutMs: 3000 };
      const res = await syncTokenLimitToAkta({
        aktaSyncConfig: cfg,
        workerName: 'muse-1',
        action: 'report',
        source: 'akta-trans',
      });
      assert.equal(res.synced, false);
      assert.equal(res.skipped, 'echo_loop_prevented');
      assert.equal(hits, 0);
    } finally {
      mock.server.close();
    }
  });

  it('returns skipped when disabled and handles unreachable target non-blockingly', async () => {
    const rOff = await syncTokenLimitToAkta({ aktaSyncConfig: { enabled: false }, workerName: 'muse-1', action: 'report' });
    assert.equal(rOff.synced, false);
    assert.equal(rOff.skipped, 'disabled');

    const rErr = await syncTokenLimitToAkta({
      aktaSyncConfig: { enabled: true, baseUrl: 'http://127.0.0.1:1', allowPrivateTarget: true, timeoutMs: 500 },
      workerName: 'muse-1',
      action: 'report',
    });
    assert.equal(rErr.synced, false);
    assert.ok(rErr.error);
  });
});
