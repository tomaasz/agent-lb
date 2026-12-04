import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FORBIDDEN_FORWARD,
  allowLoopbackForward,
  forbiddenAddressReason,
  forbiddenForwardReason,
  forwardRefusal,
  guardedLookup,
  isForbiddenForwardAddress,
  loopbackForwardAllowed,
} from '../src/forward-target.js';
import { EgressGuard, createEgressGuard } from '../src/egress-guard.js';

describe('forward-target SSRF & loopback policy', () => {
  it('classifies IPv4 loopback, unspecified, link-local, RFC1918/public, and invalid addresses', () => {
    assert.equal(forbiddenAddressReason('127.0.0.1'), 'loopback');
    assert.equal(forbiddenAddressReason('127.255.0.1'), 'loopback');
    assert.equal(forbiddenAddressReason('0.0.0.0'), 'unspecified');
    assert.equal(forbiddenAddressReason('0.1.2.3'), 'unspecified');
    assert.equal(forbiddenAddressReason('169.254.169.254'), 'link-local');
    assert.equal(forbiddenAddressReason('192.168.1.1'), null);
    assert.equal(forbiddenAddressReason('8.8.8.8'), null);
    assert.equal(forbiddenAddressReason('999.1.1.1'), null);
    assert.equal(forbiddenAddressReason('example.com'), null);

    assert.equal(isForbiddenForwardAddress('127.0.0.1'), true);
    assert.equal(isForbiddenForwardAddress('169.254.169.254'), true);
    assert.equal(isForbiddenForwardAddress('8.8.8.8'), false);
  });

  it('classifies IPv6 unspecified, loopback, link-local, mapped/compatible IPv4, public, and malformed addresses', () => {
    assert.equal(forbiddenAddressReason('::'), 'unspecified');
    assert.equal(forbiddenAddressReason('::1'), 'loopback');
    assert.equal(forbiddenAddressReason('fe80::1'), 'link-local');
    assert.equal(forbiddenAddressReason('::ffff:127.0.0.1'), 'loopback');
    assert.equal(forbiddenAddressReason('::ffff:169.254.169.254'), 'link-local');
    assert.equal(forbiddenAddressReason('::ffff:0.0.0.0'), 'unspecified');
    assert.equal(forbiddenAddressReason('::127.0.0.1'), 'loopback');
    assert.equal(forbiddenAddressReason('::ffff:8.8.8.8'), null);
    assert.equal(forbiddenAddressReason('2001:db8::1'), null);
    assert.equal(forbiddenAddressReason('::1::2'), null);
    assert.equal(forbiddenAddressReason('1:2:3:4:5:6:7:8:9'), null);
  });

  it('forbiddenForwardReason blocks localhost names, literal IPs, and resolved forbidden IPs with proper articles', () => {
    assert.match(forbiddenForwardReason('localhost'), /loopback name/);
    assert.match(forbiddenForwardReason('foo.localhost.'), /loopback name/);
    assert.match(forbiddenForwardReason('0.0.0.0'), /an unspecified address/);
    assert.match(forbiddenForwardReason('127.0.0.1'), /a loopback address/);
    assert.match(forbiddenForwardReason('169.254.169.254'), /a link-local address/);
    assert.match(forbiddenForwardReason('localtest.me', '127.0.0.1'), /resolves to 127\.0\.0\.1, a loopback address/);
    assert.match(forbiddenForwardReason('meta.example', '::'), /resolves to ::, an unspecified address/);
    assert.equal(forbiddenForwardReason('api.anthropic.com', '160.79.104.10'), null);
    assert.equal(forbiddenForwardReason('api.anthropic.com'), null);
  });

  it('allowLoopbackForward permits loopback ONLY on registered server while still refusing unspecified and link-local', () => {
    const registeredServer = {};
    const otherServer = {};
    allowLoopbackForward(registeredServer);

    const allowedSock = { server: registeredServer };
    const deniedSock = { server: otherServer };

    assert.equal(loopbackForwardAllowed(allowedSock), true);
    assert.equal(loopbackForwardAllowed(deniedSock), false);
    assert.equal(loopbackForwardAllowed(null), false);

    // Loopback permitted on registered server
    assert.equal(forwardRefusal('localhost', '127.0.0.1', allowedSock), null);
    assert.equal(forwardRefusal('127.0.0.1', null, allowedSock), null);
    assert.equal(forwardRefusal('localtest.me', '::1', allowedSock), null);

    // Unspecified & link-local STILL refused even on registered server!
    assert.match(forwardRefusal('0.0.0.0', null, allowedSock), /unspecified/);
    assert.match(forwardRefusal('169.254.169.254', null, allowedSock), /link-local/);
    assert.match(forwardRefusal('meta.internal', '::ffff:169.254.169.254', allowedSock), /link-local/);

    // Loopback still refused on unregistered server
    assert.match(forwardRefusal('127.0.0.1', null, deniedSock), /loopback/);
  });

  it('guardedLookup blocks dual-stack poisoning, passes DNS errors, and supports string/2-arg/all forms', async () => {
    const sock = { server: {} };

    // 1. DNS error passthrough
    const dnsErr = new Error('ENOTFOUND');
    const errLookup = guardedLookup(sock, {
      lookup: (_h, _o, cb) => cb(dnsErr),
    });
    await new Promise((resolve) => {
      errLookup('missing.invalid', {}, (err) => {
        assert.equal(err, dnsErr);
        resolve();
      });
    });

    // 2. Dual-stack: public IPv4 + loopback IPv6 MUST be refused with FORBIDDEN_FORWARD
    const dualLookup = guardedLookup(sock, {
      lookup: (_h, opts, cb) => {
        assert.equal(opts.all, true);
        cb(null, [
          { address: '93.184.216.34', family: 4 },
          { address: '::1', family: 6 },
        ]);
      },
    });
    await new Promise((resolve) => {
      dualLookup('dual.example', { family: 0 }, (err) => {
        assert.equal(err.code, FORBIDDEN_FORWARD);
        assert.match(err.message, /forward to dual\.example refused/);
        resolve();
      });
    });

    // 3. String address (non-array) + 2-arg form (options omitted) -> single callback (null, address, family)
    const strLookup = guardedLookup(sock, {
      lookup: (_h, _o, cb) => cb(null, '93.184.216.34'),
    });
    await new Promise((resolve) => {
      strLookup('public.example', (err, addr, family) => {
        assert.equal(err, null);
        assert.equal(addr, '93.184.216.34');
        assert.equal(family, 4);
        resolve();
      });
    });

    // 4. options.all === true returns full array
    const allLookup = guardedLookup(sock, {
      lookup: (_h, _o, cb) => cb(null, [
        { address: '93.184.216.34', family: 4 },
        { address: '2001:db8::1', family: 6 },
      ]),
    });
    await new Promise((resolve) => {
      allLookup('public.example', { all: true }, (err, list) => {
        assert.equal(err, null);
        assert.equal(list.length, 2);
        assert.equal(list[1].address, '2001:db8::1');
        resolve();
      });
    });
  });
});

describe('EgressGuard pinning, caching, coalescing & hold behavior', () => {
  it('createEgressGuard returns null when unconfigured and configures custom options when set', () => {
    assert.equal(createEgressGuard(null), null);
    assert.equal(createEgressGuard({}), null);
    assert.equal(createEgressGuard({ egress: {} }), null);

    const guard = createEgressGuard({
      egress: { pin: '1.2.3.4', checkUrl: 'https://ip.test', ttlSeconds: 10, holdSeconds: 5 },
    });
    assert.ok(guard instanceof EgressGuard);
    assert.equal(guard.enabled(), true);
    assert.equal(guard.checkUrl, 'https://ip.test');
    assert.equal(guard.ttlMs, 10_000);
    assert.equal(guard.holdMs, 5_000);
    assert.deepEqual(guard.allowed(), ['1.2.3.4']);

    const defaultsGuard = createEgressGuard({ egress: { pin: ['1.2.3.4', '5.6.7.8'] } });
    assert.deepEqual(defaultsGuard.allowed(), ['1.2.3.4', '5.6.7.8']);

    const emptyGuard = new EgressGuard();
    assert.equal(emptyGuard.enabled(), false);
  });

  it('currentIp caches within TTL, bypasses on force, coalesces concurrent probes, latches auto, and fails open on errors', async () => {
    const logs = [];
    let calls = 0;
    let nextBody = '10.20.30.40\n';
    let shouldThrow = false;
    let releaseDeferred = null;

    const guard = new EgressGuard({
      pin: 'auto',
      ttlMs: 60_000,
      log: (m) => logs.push(m),
      fetchImpl: async () => {
        calls++;
        if (releaseDeferred) await releaseDeferred;
        if (shouldThrow) throw new Error('ipify unreachable');
        return { text: async () => nextBody };
      },
    });

    // Before latch: allowed is [] and matches is true
    assert.deepEqual(guard.allowed(), []);
    assert.equal(guard.matches('1.1.1.1'), true);
    assert.equal(guard.matches(null), true);

    // Concurrent calls coalesce into a single fetch
    let unlock;
    releaseDeferred = new Promise((r) => { unlock = r; });
    const p1 = guard.currentIp();
    const p2 = guard.currentIp();
    unlock();
    const [ip1, ip2] = await Promise.all([p1, p2]);
    releaseDeferred = null;
    assert.equal(ip1, '10.20.30.40');
    assert.equal(ip2, '10.20.30.40');
    assert.equal(calls, 1);
    assert.deepEqual(guard.allowed(), ['10.20.30.40']);
    assert.ok(logs.some((m) => m.includes('Egress pinned to 10.20.30.40')));

    // Cached hit within TTL does not re-fetch
    nextBody = '99.99.99.99';
    assert.equal(await guard.currentIp(), '10.20.30.40');
    assert.equal(calls, 1);

    // force: true bypasses TTL cache
    const forced = await guard.check({ force: true });
    assert.equal(calls, 2);
    assert.equal(forced.ip, '99.99.99.99');
    assert.equal(forced.ok, false);
    assert.deepEqual(forced.expected, ['10.20.30.40']);

    // Empty body returns null (unknown -> matches true)
    nextBody = '   ';
    assert.equal(await guard.currentIp({ force: true }), null);

    // Fetch error returns null (fail-open to unknown)
    shouldThrow = true;
    const errCheck = await guard.check({ force: true });
    assert.equal(errCheck.ip, null);
    assert.equal(errCheck.ok, true);
  });

  it('waitUntilPinned handles immediate pass, recovery on poll, early abort, and hold timeout', async () => {
    // 1. Immediate pass
    const okGuard = new EgressGuard({
      pin: '1.1.1.1',
      fetchImpl: async () => ({ text: async () => '1.1.1.1' }),
    });
    const imm = await okGuard.waitUntilPinned();
    assert.equal(imm.ok, true);
    assert.equal(imm.waitedMs, 0);

    // 2. Mismatch then recovery on poll
    const logs = [];
    let attempt = 0;
    const recoverGuard = new EgressGuard({
      pin: '1.1.1.1',
      holdMs: 500,
      pollMs: 10,
      log: (m) => logs.push(m),
      fetchImpl: async () => {
        attempt++;
        return { text: async () => (attempt < 3 ? '2.2.2.2' : '1.1.1.1') };
      },
    });
    const rec = await recoverGuard.waitUntilPinned();
    assert.equal(rec.ok, true);
    assert.equal(rec.ip, '1.1.1.1');
    assert.ok(logs.some((m) => m.includes('holding requests')));
    assert.ok(logs.some((m) => m.includes('Egress back on 1.1.1.1')));

    // 3. Mismatch with immediate abort
    const abortGuard = new EgressGuard({
      pin: '1.1.1.1',
      holdMs: 500,
      pollMs: 10,
      fetchImpl: async () => ({ text: async () => '2.2.2.2' }),
    });
    const aborted = await abortGuard.waitUntilPinned({ isAborted: () => true });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.ip, '2.2.2.2');

    // 4. Mismatch exceeding holdMs timeout
    const timeoutGuard = new EgressGuard({
      pin: '1.1.1.1',
      holdMs: 30,
      pollMs: 10,
      fetchImpl: async () => ({ text: async () => '2.2.2.2' }),
    });
    const timedOut = await timeoutGuard.waitUntilPinned();
    assert.equal(timedOut.ok, false);
    assert.ok(timedOut.waitedMs >= 20);
  });
});
