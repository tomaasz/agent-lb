import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  MuseVpnGuard,
  MuseUsVpnUnavailableError,
  MUSE_US_VPN_ERROR_CODE,
  normalizeCountryCode,
} from '../src/muse-vpn-guard.js';
import { validateMuseConfig } from '../src/muse-config.js';

function startJsonServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('MuseVpnGuard fail-closed US egress verification', () => {
  it('normalizes US country strings strictly', () => {
    assert.equal(normalizeCountryCode('United States'), 'US');
    assert.equal(normalizeCountryCode('us'), 'US');
    assert.equal(normalizeCountryCode('United States of America'), 'US');
    assert.equal(normalizeCountryCode('Poland'), 'POLAND');
    assert.equal(normalizeCountryCode('PL'), 'PL');
    assert.equal(normalizeCountryCode(''), null);
  });

  it('passes when Gluetun control AND proxied GeoIP cross-check both confirm US', async () => {
    let ctrlCalls = 0;
    const ctrl = await startJsonServer((req, res) => {
      ctrlCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        public_ip: '198.51.100.10',
        country: 'United States',
        city: 'New York',
      }));
    });
    // Local mock HTTP proxy that responds to forward GET for geoIpCheckUrl
    let proxyCalls = 0;
    const proxy = await startJsonServer((req, res) => {
      proxyCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ip: '198.51.100.10', country: 'US' }));
    });

    try {
      let nowMs = 1_700_000_000_000;
      const cfg = validateMuseConfig({
        enabled: true,
        vpnCheckTtlMs: 30_000,
        geoIpCheckUrl: 'http://127.0.0.1:9999/geo',
        regions: {
          'us-east': {
            controlUrl: ctrl.url,
            proxyUrl: proxy.url,
          },
        },
      });
      const guard = new MuseVpnGuard({ config: cfg, now: () => nowMs });

      const r1 = await guard.assertUsEgress('us-east');
      assert.equal(r1.ok, true);
      assert.equal(r1.country, 'US');
      assert.equal(r1.ip, '198.51.100.10');
      assert.equal(r1.city, 'New York');
      assert.equal(ctrlCalls, 1);
      assert.equal(proxyCalls, 1);

      // Cached within TTL — zero extra network calls
      nowMs += 10_000;
      const r2 = await guard.assertUsEgress('us-east');
      assert.equal(r2.ok, true);
      assert.equal(ctrlCalls, 1);

      // Read-only statusSnapshot reflects verified state without network calls
      const snap = guard.statusSnapshot();
      assert.equal(snap['us-east'].ok, true);
      assert.equal(snap['us-east'].stale, false);

      // After TTL expires, forces re-check
      nowMs += 31_000;
      assert.equal(guard.statusSnapshot()['us-east'].stale, true);
      assert.equal(guard.statusSnapshot()['us-east'].ok, false);
      const r3 = await guard.assertUsEgress('us-east');
      assert.equal(r3.ok, true);
      assert.equal(ctrlCalls, 2);
    } finally {
      ctrl.server.close();
      proxy.server.close();
    }
  });

  it('fails closed with 503 muse_us_vpn_unavailable on non-US country (PL/DE/CA)', async () => {
    for (const country of ['Poland', 'DE', 'Canada', '']) {
      const cfg = validateMuseConfig({ enabled: true, defaultRegion: 'us-east', regions: { 'us-east': {} } });
      const guard = new MuseVpnGuard({
        config: cfg,
        controlProbe: async () => ({ public_ip: '203.0.113.5', country }),
        geoIpProbe: async () => ({ ip: '203.0.113.5', country: 'US' }),
      });
      await assert.rejects(
        () => guard.assertUsEgress('us-east'),
        (err) => {
          assert.ok(err instanceof MuseUsVpnUnavailableError);
          assert.equal(err.statusCode, 503);
          assert.equal(err.code, MUSE_US_VPN_ERROR_CODE);
          return true;
        },
      );
    }
  });

  it('fails closed when proxied GeoIP cross-check disagrees (PL) even if Gluetun reports US', async () => {
    const cfg = validateMuseConfig({ enabled: true, defaultRegion: 'us-east', regions: { 'us-east': {} } });
    const guard = new MuseVpnGuard({
      config: cfg,
      controlProbe: async () => ({ public_ip: '198.51.100.20', country: 'United States' }),
      geoIpProbe: async () => ({ ip: '198.51.100.20', country: 'PL' }),
    });
    await assert.rejects(
      () => guard.assertUsEgress('us-east'),
      (err) => err instanceof MuseUsVpnUnavailableError && err.statusCode === 503 && /geoip_crosscheck_non_us/i.test(err.reason),
    );
  });

  it('fails closed when Gluetun is unreachable, returns empty IP, or leaks host IP', async () => {
    const cfg = validateMuseConfig({ enabled: true, defaultRegion: 'us-east', regions: { 'us-east': {} } });
    const guardUnreachable = new MuseVpnGuard({
      config: cfg,
      controlProbe: async () => { throw new Error('ECONNREFUSED'); },
    });
    await assert.rejects(
      () => guardUnreachable.assertUsEgress('us-east'),
      (err) => err instanceof MuseUsVpnUnavailableError && err.statusCode === 503,
    );

    const guardEmptyIp = new MuseVpnGuard({
      config: cfg,
      controlProbe: async () => ({ public_ip: '', country: 'United States' }),
    });
    await assert.rejects(
      () => guardEmptyIp.assertUsEgress('us-east'),
      (err) => err instanceof MuseUsVpnUnavailableError && err.reason === 'empty_public_ip',
    );

    const guardLeak = new MuseVpnGuard({
      config: cfg,
      disallowedHostIp: '198.51.100.99',
      controlProbe: async () => ({ public_ip: '198.51.100.99', country: 'United States' }),
      geoIpProbe: async () => ({ ip: '198.51.100.99', country: 'US' }),
    });
    await assert.rejects(
      () => guardLeak.assertUsEgress('us-east'),
      (err) => err instanceof MuseUsVpnUnavailableError && err.reason === 'host_ip_leak_detected',
    );
  });

  it('rejects unknown regions fail-closed', async () => {
    const cfg = validateMuseConfig({ enabled: true });
    const guard = new MuseVpnGuard({ config: cfg });
    await assert.rejects(
      () => guard.assertUsEgress('eu-central'),
      (err) => err instanceof MuseUsVpnUnavailableError && err.reason === 'unknown_region',
    );
  });

  it('detects IPv6 and IPv4-mapped host IP leaks and rejects empty geoIp cross-checks', async () => {
    const cfg = validateMuseConfig({ enabled: true, defaultRegion: 'us-east', regions: { 'us-east': {} } });
    const guardV6 = new MuseVpnGuard({
      config: cfg,
      disallowedHostIp: '2001:db8::1',
      controlProbe: async () => ({ public_ip: '2001:0db8:0000:0000:0000:0000:0000:0001', country: 'United States' }),
      geoIpProbe: async () => ({ ip: '2001:db8::1', country: 'US' }),
    });
    await assert.rejects(
      () => guardV6.assertUsEgress('us-east'),
      (err) => err instanceof MuseUsVpnUnavailableError && err.reason === 'host_ip_leak_detected',
    );

    const guardMapped = new MuseVpnGuard({
      config: cfg,
      disallowedHostIp: '198.51.100.77',
      controlProbe: async () => ({ public_ip: '::ffff:198.51.100.77', country: 'United States' }),
      geoIpProbe: async () => ({ ip: '23.94.12.77', country: 'US' }),
    });
    await assert.rejects(
      () => guardMapped.assertUsEgress('us-east'),
      (err) => err instanceof MuseUsVpnUnavailableError && err.reason === 'host_ip_leak_detected',
    );

    const guardEmptyGeo = new MuseVpnGuard({
      config: cfg,
      controlProbe: async () => ({ public_ip: '198.51.100.88', country: 'United States' }),
      geoIpProbe: async () => ({ ip: null, country: 'US' }),
    });
    await assert.rejects(
      () => guardEmptyGeo.assertUsEgress('us-east'),
      (err) => err instanceof MuseUsVpnUnavailableError && err.reason === 'geoip_crosscheck_empty_ip',
    );
  });

  it('verifies egressType http-proxy regions strictly fail-closed via proxied GeoIP without Gluetun control', async () => {
    const cfg = validateMuseConfig({
      enabled: true,
      defaultRegion: 'ws-dallas',
      regions: {
        'ws-dallas': {
          label: 'Webshare Dallas',
          egressType: 'http-proxy',
          proxyUrl: 'http://u:p@23.94.12.42:8080',
        },
      },
    });
    let controlCalled = false;
    const guardOk = new MuseVpnGuard({
      config: cfg,
      controlProbe: async () => { controlCalled = true; return {}; },
      geoIpProbe: async () => ({ ip: '23.94.12.42', country: 'US' }),
    });
    const ok = await guardOk.assertUsEgress('ws-dallas');
    assert.equal(controlCalled, false);
    assert.equal(ok.country, 'US');
    assert.equal(ok.ip, '23.94.12.42');

    const guardNonUs = new MuseVpnGuard({
      config: cfg,
      geoIpProbe: async () => ({ ip: '23.94.12.42', country: 'PL' }),
    });
    await assert.rejects(
      () => guardNonUs.assertUsEgress('ws-dallas'),
      (err) => err instanceof MuseUsVpnUnavailableError && /proxy_non_us_country/i.test(err.reason),
    );

    // Canada (requiredCountry: 'CA') passes on Canada/CA and fails closed on PL/US
    const caCfg = validateMuseConfig({
      enabled: true,
      defaultRegion: 'ws-toronto',
      regions: {
        'ws-toronto': {
          label: 'Webshare Toronto',
          egressType: 'http-proxy',
          proxyUrl: 'http://u:p@23.94.12.77:8080',
          timezone: 'America/Toronto',
          requiredCountry: 'CA',
        },
      },
    });
    const guardCaOk = new MuseVpnGuard({
      config: caCfg,
      geoIpProbe: async () => ({ ip: '23.94.12.77', country: 'Canada' }),
    });
    const caRes = await guardCaOk.assertUsEgress('ws-toronto');
    assert.equal(caRes.ok, true);
    assert.equal(caRes.country, 'CA');
    assert.equal(guardCaOk.statusSnapshot()['ws-toronto'].ok, true);
    assert.equal(guardCaOk.statusSnapshot()['ws-toronto'].requiredCountry, 'CA');

    const guardCaMismatch = new MuseVpnGuard({
      config: caCfg,
      geoIpProbe: async () => ({ ip: '23.94.12.77', country: 'US' }),
    });
    await assert.rejects(
      () => guardCaMismatch.assertUsEgress('ws-toronto'),
      (err) => err instanceof MuseUsVpnUnavailableError && /expected_CA/i.test(err.reason),
    );
  });

  it('allows direct egress mode without US VPN requirement and reports ok:true, mode:"direct"', async () => {
    const cfg = validateMuseConfig({ enabled: true });
    assert.equal(cfg.defaultRegion, 'direct');
    const guard = new MuseVpnGuard({
      config: cfg,
      disallowedHostIp: '217.28.134.167',
      geoIpProbe: async () => ({ ip: '217.28.134.167', country: 'PL' }),
    });
    // Even before first probe, statusSnapshot reports ok: true, mode: 'direct'
    const preSnap = guard.statusSnapshot();
    assert.equal(preSnap.direct.ok, true);
    assert.equal(preSnap.direct.mode, 'direct');

    const res = await guard.assertUsEgress('direct');
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'direct');
    assert.equal(res.country, 'PL');
    assert.equal(res.ip, '217.28.134.167');

    // Even if GeoIP lookup fails, direct mode stays available (no false 503)
    const guardOfflineGeo = new MuseVpnGuard({
      config: cfg,
      geoIpProbe: async () => { throw new Error('timeout'); },
    });
    const res2 = await guardOfflineGeo.assertUsEgress('direct');
    assert.equal(res2.ok, true);
    assert.equal(res2.mode, 'direct');
  });
});
