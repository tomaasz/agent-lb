import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTrustedProxies,
  resolveTrustedProxies,
  isTrustedProxy,
  resolveClientIp,
  loopbackExempt,
  tailnetExempt,
} from '../src/access-control.js';

function fakeReq(remoteAddress, xff) {
  const headers = {};
  if (xff !== undefined) headers['x-forwarded-for'] = xff;
  return { socket: { remoteAddress }, headers };
}

test('IPv4 CIDRs (/0, /8, /24, /32, bare IP) match expected addresses and reject neighbors', () => {
  assert.equal(isTrustedProxy('127.0.0.1', ['127.0.0.1']), true);
  assert.equal(isTrustedProxy('127.0.0.2', ['127.0.0.1']), false);

  assert.equal(isTrustedProxy('127.0.0.1', ['127.0.0.1/32']), true);
  assert.equal(isTrustedProxy('127.0.0.2', ['127.0.0.1/32']), false);

  assert.equal(isTrustedProxy('192.168.1.0', ['192.168.1.0/24']), true);
  assert.equal(isTrustedProxy('192.168.1.255', ['192.168.1.0/24']), true);
  assert.equal(isTrustedProxy('192.168.2.0', ['192.168.1.0/24']), false);
  assert.equal(isTrustedProxy('192.168.0.255', ['192.168.1.0/24']), false);

  assert.equal(isTrustedProxy('10.0.0.0', ['10.0.0.0/8']), true);
  assert.equal(isTrustedProxy('10.255.255.255', ['10.0.0.0/8']), true);
  assert.equal(isTrustedProxy('11.0.0.0', ['10.0.0.0/8']), false);
  assert.equal(isTrustedProxy('9.255.255.255', ['10.0.0.0/8']), false);

  assert.equal(isTrustedProxy('203.0.113.42', ['0.0.0.0/0']), true);
  assert.equal(isTrustedProxy('::1', ['0.0.0.0/0']), false);
});

test('IPv6 CIDRs match accurately and canonicalize equivalent encodings identically', () => {
  assert.equal(isTrustedProxy('::1', ['::1']), true);
  assert.equal(isTrustedProxy('::1', ['::1/128']), true);
  assert.equal(isTrustedProxy('::2', ['::1/128']), false);

  assert.equal(isTrustedProxy('fd00::1', ['fd00::/8']), true);
  assert.equal(isTrustedProxy('fdff:ffff::1', ['fd00::/8']), true);
  assert.equal(isTrustedProxy('fc00::1', ['fd00::/8']), false);

  assert.equal(isTrustedProxy('2001:DB8::1', ['2001:db8::/32']), true);
  assert.equal(isTrustedProxy('2001:0db8:0000:0000:0000:0000:0000:0001', ['2001:db8::/32']), true);
  assert.equal(isTrustedProxy('[2001:db8::1]', ['2001:db8::/32']), true);
  assert.equal(isTrustedProxy('2001:db8::1%eth0', ['2001:db8::/32']), true);
  assert.equal(isTrustedProxy('2001:db9::1', ['2001:db8::/32']), false);

  assert.equal(isTrustedProxy('2001:db8::1', ['::/0']), true);
  assert.equal(isTrustedProxy('127.0.0.1', ['::/0']), false);

  const trusted = ['::1/128'];
  const variants = [
    '2001:DB8::1',
    '2001:0db8:0:0:0:0:0:1',
    '2001:0db8:0000:0000:0000:0000:0000:0001',
    '[2001:db8::1]',
    '2001:db8::1%eth0',
    '[2001:DB8::1%eth0]',
  ];
  for (const variant of variants) {
    assert.equal(resolveClientIp(fakeReq('::1', variant), trusted), '2001:db8::1', variant);
  }
});

test('dual-stack ::ffff: IPv4-mapped IPv6 addresses match IPv4 CIDRs and canonicalize to IPv4', () => {
  assert.equal(isTrustedProxy('::ffff:127.0.0.1', ['127.0.0.1/32']), true);
  assert.equal(isTrustedProxy('::FFFF:127.0.0.1', ['127.0.0.1']), true);
  assert.equal(isTrustedProxy('::ffff:10.1.2.3', ['10.0.0.0/8']), true);
  assert.equal(isTrustedProxy('::ffff:0a01:0203', ['10.0.0.0/8']), true);
  assert.equal(isTrustedProxy('0:0:0:0:0:ffff:10.1.2.3', ['10.0.0.0/8']), true);
  assert.equal(isTrustedProxy('::ffff:192.168.1.42', ['10.0.0.0/8']), false);

  assert.equal(isTrustedProxy('192.168.1.42', ['::ffff:192.168.1.0/120']), true);
  assert.equal(isTrustedProxy('::ffff:192.168.1.42', ['::ffff:192.168.1.0/120']), true);
  assert.equal(isTrustedProxy('192.168.2.42', ['::ffff:192.168.1.0/120']), false);
  assert.equal(isTrustedProxy('203.0.113.5', ['::ffff:0:0/96']), true);
  assert.equal(isTrustedProxy('192.168.1.42', ['::ffff:192.168.1.42']), true);

  // Prefix < 96 on ::ffff:... remains in IPv6 space and does not match IPv4
  assert.equal(isTrustedProxy('10.0.0.1', ['::ffff:10.0.0.1/64']), false);

  assert.equal(resolveClientIp(fakeReq('::ffff:198.51.100.7'), []), '198.51.100.7');
  assert.equal(resolveClientIp(fakeReq('::ffff:0a01:0203'), []), '10.1.2.3');
});

test('parseTrustedProxies accepts comma-separated strings, pre-parsed arrays, and silently rejects malformed entries', () => {
  const invalid = [
    '10.0.0.1/33',
    '10.0.0.1/-1',
    '10.0.0.1/abc',
    '10.0.0.1/',
    '10.0.0.1/24/8',
    '999.0.0.1/24',
    '010.0.0.1/8',
    '::1/129',
    'evil.example/24',
    '[127.0.0.1]',
    'fe80::1%bad zone',
    '',
    '   ',
    null,
    undefined,
    42,
    {},
  ];
  assert.equal(parseTrustedProxies(invalid).length, 0);

  const mixed = parseTrustedProxies(['127.0.0.1/32', ...invalid, 'fd00::/8']);
  assert.equal(mixed.length, 2);
  // Pre-parsed CIDR array is returned directly (idempotent)
  assert.strictEqual(parseTrustedProxies(mixed), mixed);
  assert.equal(isTrustedProxy('127.0.0.1', mixed), true);
  assert.equal(isTrustedProxy('fd12::34', mixed), true);

  const fromCsv = parseTrustedProxies('127.0.0.1/32, bad-entry, 10.0.0.0/8, 2001:db8::/32');
  assert.equal(fromCsv.length, 3);
  assert.equal(isTrustedProxy('10.9.8.7', fromCsv), true);
  assert.equal(isTrustedProxy('2001:db8::99', fromCsv), true);
});

test('resolveClientIp ignores X-Forwarded-For when trustedProxies is empty or peer is untrusted', () => {
  assert.equal(
    resolveClientIp(fakeReq('198.51.100.5', '203.0.113.1'), []),
    '198.51.100.5',
  );
  assert.equal(
    resolveClientIp(fakeReq('::ffff:198.51.100.5', '203.0.113.1'), null),
    '198.51.100.5',
  );
  assert.equal(
    resolveClientIp(fakeReq('198.51.100.5', '203.0.113.1, 10.0.0.1'), ['10.0.0.0/8', '127.0.0.1/32']),
    '198.51.100.5',
  );
  assert.equal(resolveClientIp(fakeReq('', '203.0.113.1'), ['127.0.0.1/32']), 'unknown');
  assert.equal(resolveClientIp(null, ['127.0.0.1/32']), 'unknown');
});

test('resolveClientIp walks X-Forwarded-For right-to-left, resists leftmost spoofing, and fails closed on malformed hops', () => {
  const singleProxy = ['127.0.0.1/32'];
  const multiProxy = ['127.0.0.1/32', '10.0.0.0/8'];

  // Single-hop trusted proxy: ignores attacker-prepended leftmost IP
  assert.equal(
    resolveClientIp(fakeReq('::ffff:127.0.0.1', '1.2.3.4, 203.0.113.55'), singleProxy),
    '203.0.113.55',
  );

  // Multi-hop trusted chain: skips trusted proxy hops and stops at rightmost untrusted IP
  assert.equal(
    resolveClientIp(fakeReq('127.0.0.1', '1.2.3.4, 203.0.113.55, 10.2.3.4'), multiProxy),
    '203.0.113.55',
  );

  // Attacker-prepended garbage to the left of the real client cannot force peer fallback
  assert.equal(
    resolveClientIp(fakeReq('127.0.0.1', 'not-an-ip, 203.0.113.55, 10.2.3.4'), multiProxy),
    '203.0.113.55',
  );

  // Array-valued X-Forwarded-For headers joined in order
  assert.equal(
    resolveClientIp(fakeReq('127.0.0.1', ['1.2.3.4, 203.0.113.55', '10.2.3.4']), multiProxy),
    '203.0.113.55',
  );

  // Malformed hop encountered during right-to-left walk fails closed to canonical peer IP
  assert.equal(
    resolveClientIp(fakeReq('::ffff:127.0.0.1', '203.0.113.55, bad-ip'), multiProxy),
    '127.0.0.1',
  );
  assert.equal(
    resolveClientIp(fakeReq('127.0.0.1', ['203.0.113.55', 'bad-ip']), multiProxy),
    '127.0.0.1',
  );
  assert.equal(
    resolveClientIp(fakeReq('127.0.0.1', '203.0.113.55, , 10.0.0.1'), multiProxy),
    '127.0.0.1',
  );
  assert.equal(
    resolveClientIp(fakeReq('127.0.0.1', '203.0.113.55, '), multiProxy),
    '127.0.0.1',
  );

  // Missing or blank X-Forwarded-For returns canonical peer IP
  assert.equal(resolveClientIp(fakeReq('::ffff:127.0.0.1'), multiProxy), '127.0.0.1');
  assert.equal(resolveClientIp(fakeReq('::ffff:127.0.0.1', '   '), multiProxy), '127.0.0.1');

  // Every hop is a trusted proxy: returns leftmost valid hop
  assert.equal(
    resolveClientIp(fakeReq('127.0.0.1', '10.0.0.2, 10.0.0.3'), multiProxy),
    '10.0.0.2',
  );
});

test('resolveTrustedProxies prefers proxyConfig.trustedProxies and falls back to AGENT_LB_TRUSTED_PROXIES', () => {
  const prev = process.env.AGENT_LB_TRUSTED_PROXIES;
  try {
    process.env.AGENT_LB_TRUSTED_PROXIES = '10.0.0.0/8, 127.0.0.1/32';

    assert.deepEqual(
      resolveTrustedProxies({ trustedProxies: ['192.168.0.0/16'] }),
      ['192.168.0.0/16'],
    );
    assert.equal(
      resolveTrustedProxies({ trustedProxies: '192.168.1.1/32' }),
      '192.168.1.1/32',
    );
    assert.deepEqual(
      resolveTrustedProxies({ trustedProxies: [] }),
      [],
    );
    assert.equal(
      resolveTrustedProxies({ trustedProxies: '   ' }),
      '10.0.0.0/8, 127.0.0.1/32',
    );
    assert.equal(
      resolveTrustedProxies({}),
      '10.0.0.0/8, 127.0.0.1/32',
    );
    assert.equal(
      resolveTrustedProxies(null),
      '10.0.0.0/8, 127.0.0.1/32',
    );

    // Explicit env override argument
    assert.equal(
      resolveTrustedProxies({}, { AGENT_LB_TRUSTED_PROXIES: 'fd00::/8' }),
      'fd00::/8',
    );
    assert.deepEqual(resolveTrustedProxies({}, {}), []);

    delete process.env.AGENT_LB_TRUSTED_PROXIES;
    assert.deepEqual(resolveTrustedProxies({}), []);
  } finally {
    if (prev === undefined) delete process.env.AGENT_LB_TRUSTED_PROXIES;
    else process.env.AGENT_LB_TRUSTED_PROXIES = prev;
  }
});

test('proxy.trustedProxies never relaxes loopbackExempt() or tailnetExempt() keyless gates', () => {
  assert.equal(
    loopbackExempt(
      { 'x-forwarded-for': '203.0.113.5' },
      '127.0.0.1',
      { trustLoopback: true, trustedProxies: ['127.0.0.1/32'] },
    ),
    false,
  );
  assert.equal(
    loopbackExempt(
      { 'x-forwarded-for': '203.0.113.5' },
      '::ffff:127.0.0.1',
      { trustLoopback: true, trustedProxies: ['127.0.0.1/32'] },
    ),
    false,
  );
  assert.equal(
    tailnetExempt(
      { 'x-forwarded-for': '203.0.113.5' },
      '100.64.0.10',
      { trustTailnet: true, trustedProxies: ['100.64.0.0/10'] },
    ),
    false,
  );

  // Direct non-forwarded sockets still behave as configured
  assert.equal(
    loopbackExempt({}, '127.0.0.1', { trustLoopback: true, trustedProxies: ['127.0.0.1/32'] }),
    true,
  );
  assert.equal(
    tailnetExempt({}, '100.64.0.10', { trustTailnet: true, trustedProxies: ['100.64.0.0/10'] }),
    true,
  );
});
