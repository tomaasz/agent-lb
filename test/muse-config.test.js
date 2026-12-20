import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateMuseConfig,
  redactMuseConfig,
  mergeMuseConfigSecrets,
  validateLoopbackHttpUrl,
  validateTailscaleBindIp,
} from '../src/muse-config.js';
import { validateConfigCandidate } from '../src/config.js';

describe('muse-config fail-closed validation', () => {
  it('returns undefined when absent and normalizes safe defaults (direct egress)', () => {
    assert.equal(validateMuseConfig(undefined), undefined);
    const cfg = validateMuseConfig({ enabled: false });
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.transport, 'browser-bridge');
    assert.equal(cfg.defaultRegion, 'direct');
    assert.equal(cfg.maxPromptBytes, 65536);
    assert.equal(cfg.rateLimitPerAccountRpm, 6);
    assert.deepEqual(cfg.broadcastDelayRangeMs, [15000, 30000]);
    assert.equal(cfg.vpnCheckTtlMs, 30000);
    assert.equal(cfg.novncBindIp, '100.87.39.48');
    assert.equal(cfg.regions.direct.egressType, 'direct');
    assert.equal(cfg.regions.direct.proxyUrl, null);
    assert.equal(cfg.regions.direct.requiredCountry, null);
  });

  it('rejects prototype pollution keys and unknown keys', () => {
    const polluted = JSON.parse('{"__proto__":{"polluted":true}}');
    assert.throws(() => validateMuseConfig(polluted), /forbidden prototype key/i);
    assert.throws(() => validateMuseConfig({ unknownFlag: true }), /unknown key/i);
  });

  it('enforces loopback-only bridgeUrl and region control/proxy URLs', () => {
    assert.equal(validateLoopbackHttpUrl('http://127.0.0.1:3461/', 'bridgeUrl'), 'http://127.0.0.1:3461');
    assert.equal(validateLoopbackHttpUrl('http://localhost:3461', 'bridgeUrl'), 'http://localhost:3461');
    assert.equal(validateMuseConfig({ bridgeUrl: 'http://100.96.24.39:3461/' }).bridgeUrl, 'http://100.96.24.39:3461');
    assert.throws(() => validateMuseConfig({ bridgeUrl: 'http://100.100.100.200:3461' }), /loopback or Tailscale/i);
    assert.throws(() => validateMuseConfig({ bridgeUrl: 'http://192.168.1.144:3461' }), /loopback/i);
    assert.throws(() => validateMuseConfig({ bridgeUrl: 'https://127.0.0.1:3461' }), /http:\/\//i);
    assert.throws(() => validateMuseConfig({ bridgeUrl: 'http://user:pass@127.0.0.1:3461' }), /credentials/i);
    assert.throws(
      () => validateMuseConfig({
        regions: {
          'us-east': {
            controlUrl: 'http://10.0.0.5:8000',
            proxyUrl: 'http://127.0.0.1:8881',
          },
        },
      }),
      /loopback/i,
    );
  });

  it('enforces Tailscale CGNAT IPv4 for novncBindIp and US-only requiredCountry', () => {
    assert.equal(validateTailscaleBindIp('100.87.39.48', 'novncBindIp'), '100.87.39.48');
    assert.throws(() => validateMuseConfig({ novncBindIp: '0.0.0.0' }), /Tailscale CGNAT/i);
    assert.throws(() => validateMuseConfig({ novncBindIp: '192.168.1.144' }), /Tailscale CGNAT/i);
    assert.throws(() => validateMuseConfig({ novncBindIp: '127.0.0.1' }), /Tailscale CGNAT/i);
    assert.throws(() => validateMuseConfig({ novncBindIp: '100.100.100.200' }), /metadata/i);
    assert.throws(
      () => validateMuseConfig({
        regions: {
          'us-east': {
            controlUrl: 'http://127.0.0.1:8011',
            proxyUrl: 'http://127.0.0.1:8881',
            requiredCountry: 'PL',
          },
        },
      }),
      /must be "US"/i,
    );
  });

  it('validates aktaSync target SSRF guards and rejects defaultRegion mismatch', () => {
    assert.throws(
      () => validateMuseConfig({ defaultRegion: 'us-west' }),
      /must match a configured key/i,
    );
    assert.throws(
      () => validateMuseConfig({ aktaSync: { enabled: true, baseUrl: 'http://169.254.169.254/latest' } }),
      /forbidden/i,
    );
    const ok = validateMuseConfig({
      aktaSync: { enabled: true, baseUrl: 'http://100.72.157.58:9097', allowPrivateTarget: true },
    });
    assert.equal(ok.aktaSync.baseUrl, 'http://100.72.157.58:9097');
  });

  it('redacts secrets and preserves secrets on merge', () => {
    const prev = validateMuseConfig({
      enabled: true,
      bridgeSecret: '0123456789abcdef0123456789abcdef',
      regions: {
        'us-east': {
          controlUrl: 'http://127.0.0.1:8011',
          proxyUrl: 'http://127.0.0.1:8881',
          controlToken: 'secret-control-token-1234',
        },
      },
    });
    const redacted = redactMuseConfig(prev);
    assert.equal(redacted.hasBridgeSecret, true);
    assert.ok(!JSON.stringify(redacted).includes('0123456789abcdef0123456789abcdef'));
    assert.ok(!JSON.stringify(redacted).includes('secret-control-token-1234'));
    assert.equal(redacted.regions['us-east'].hasControlToken, true);

    const merged = mergeMuseConfigSecrets(prev, {
      enabled: true,
      bridgeSecret: '',
      regions: {
        'us-east': { controlUrl: 'http://127.0.0.1:8011', proxyUrl: 'http://127.0.0.1:8881' },
      },
    });
    assert.equal(merged.bridgeSecret, prev.bridgeSecret);
    assert.equal(merged.regions['us-east'].controlToken, 'secret-control-token-1234');
  });

  it('integrates with validateConfigCandidate in src/config.js', () => {
    assert.doesNotThrow(() => validateConfigCandidate({
      accounts: [],
      muse: { enabled: true, bridgeUrl: 'http://127.0.0.1:3461' },
    }));
    assert.throws(() => validateConfigCandidate({
      accounts: [],
      muse: { enabled: true, bridgeUrl: 'http://example.com:3461' },
    }), /loopback/i);
  });

  it('validates, redacts, and preserves auth for egressType http-proxy regions (e.g. Webshare US)', () => {
    const cfg = validateMuseConfig({
      enabled: true,
      defaultRegion: 'ws-dallas',
      regions: {
        'ws-dallas': {
          label: 'Webshare Dallas',
          egressType: 'http-proxy',
          proxyUrl: 'http://wsuser:wspass@23.94.12.34:8080',
          timezone: 'America/Chicago',
        },
      },
    });
    assert.equal(cfg.regions['ws-dallas'].egressType, 'http-proxy');
    assert.equal(cfg.regions['ws-dallas'].controlUrl, null);
    assert.equal(cfg.regions['ws-dallas'].bridgeProxyUrl, 'http://wsuser:wspass@23.94.12.34:8080');

    const redacted = redactMuseConfig(cfg);
    assert.equal(redacted.regions['ws-dallas'].hasProxyAuth, true);
    assert.equal(redacted.regions['ws-dallas'].proxyUrl, 'http://23.94.12.34:8080');
    assert.equal(redacted.regions['ws-dallas'].bridgeProxyUrl, 'http://23.94.12.34:8080');
    assert.ok(!JSON.stringify(redacted).includes('wspass'));

    const merged = mergeMuseConfigSecrets(cfg, {
      enabled: true,
      regions: {
        'ws-dallas': {
          egressType: 'http-proxy',
          proxyUrl: 'http://23.94.12.34:8080',
          bridgeProxyUrl: 'http://23.94.12.34:8080',
        },
      },
    });
    assert.equal(merged.regions['ws-dallas'].proxyUrl, 'http://wsuser:wspass@23.94.12.34:8080');

    // Canada (CA) is also allowed as a fail-closed requiredCountry alongside US
    const caCfg = validateMuseConfig({
      enabled: true,
      defaultRegion: 'ws-toronto',
      regions: {
        'ws-toronto': {
          label: 'Webshare Toronto',
          egressType: 'http-proxy',
          proxyUrl: 'http://wsuser:wspass@23.94.12.77:8080',
          timezone: 'America/Toronto',
          requiredCountry: 'CA',
        },
      },
    });
    assert.equal(caCfg.regions['ws-toronto'].requiredCountry, 'CA');
    assert.equal(redactMuseConfig(caCfg).regions['ws-toronto'].requiredCountry, 'CA');
  });
});
