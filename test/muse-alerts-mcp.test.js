import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AlertEngine } from '../src/alert-engine.js';
import { computeFleetCapacity } from '../src/fleet-capacity.js';
import { createMcpHandler, MCP_READ_ONLY_TOOLS } from '../src/mcp-server.js';

describe('Muse AlertEngine rules, Fleet Capacity & Read-Only MCP contract', () => {
  it('fires muse_us_vpn_down, muse_login_required, and muse_pool_exhausted read-only alerts', () => {
    let museState = {
      enabled: true,
      regions: {
        'us-east': { regionId: 'us-east', ok: false, country: 'PL', reason: 'non_us_country:PL' },
      },
      summary: {
        total: 3,
        enabled: 3,
        healthy: 0,
        tokenLimited: 1,
        loginRequired: 1,
        vpnUnavailable: 1,
        vpnTotalRegions: 1,
        vpnHealthyRegions: 0,
      },
    };
    const engine = new AlertEngine({
      getMuseReadOnly: () => museState,
      includeExtendedRules: true,
    });

    const rules = engine.evaluate();
    const byName = Object.fromEntries(rules.map((r) => [r.name, r]));
    assert.equal(byName.muse_us_vpn_down.firing, true);
    assert.equal(byName.muse_us_vpn_down.severity, 'critical');
    assert.equal(byName.muse_login_required.firing, true);
    assert.equal(byName.muse_login_required.severity, 'warning');
    assert.equal(byName.muse_pool_exhausted.firing, true);
    assert.equal(byName.muse_pool_exhausted.severity, 'critical');

    // Recover everything -> all 3 clear
    museState = {
      enabled: true,
      regions: {
        'us-east': { regionId: 'us-east', ok: true, country: 'US', reason: null },
      },
      summary: {
        total: 3,
        enabled: 3,
        healthy: 3,
        tokenLimited: 0,
        loginRequired: 0,
        vpnUnavailable: 0,
        vpnTotalRegions: 1,
        vpnHealthyRegions: 1,
      },
    };
    const after = Object.fromEntries(engine.evaluate().map((r) => [r.name, r]));
    assert.equal(after.muse_us_vpn_down.firing, false);
    assert.equal(after.muse_login_required.firing, false);
    assert.equal(after.muse_pool_exhausted.firing, false);
  });

  it('preserves strictly read-only 4-tool MCP contract while surfacing sanitized Muse pool state', async () => {
    const museReadOnly = {
      enabled: true,
      regions: { 'us-east': { regionId: 'us-east', ok: true, country: 'US' } },
      summary: {
        total: 4,
        enabled: 3,
        healthy: 2,
        tokenLimited: 1,
        loginRequired: 0,
        vpnUnavailable: 0,
        vpnTotalRegions: 1,
        vpnHealthyRegions: 1,
      },
    };
    const cap = computeFleetCapacity({ museSummary: museReadOnly.summary });
    assert.equal(cap.muse.enabled, 3);
    assert.equal(cap.muse.healthy, 2);
    assert.equal(cap.muse.vpnHealthyRegions, 1);

    const mcp = createMcpHandler({
      getMuseReadOnly: () => museReadOnly,
    });

    // Exactly 4 read-only tools — zero write tools added
    const listRes = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.equal(listRes.result.tools.length, 4);
    assert.deepEqual(
      listRes.result.tools.map((t) => t.name),
      MCP_READ_ONLY_TOOLS.map((t) => t.name),
    );
    assert.ok(listRes.result.tools.every((t) => t.annotations.readOnlyHint === true && t.annotations.destructiveHint === false));

    const fleetRes = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fleet_status', arguments: {} } });
    const fleetJson = JSON.parse(fleetRes.result.content[0].text);
    assert.ok(fleetJson.activeProviders.includes('muse'));
    assert.equal(fleetJson.muse.healthy, 2);
    assert.equal(fleetJson.muse.tokenLimited, 1);

    const healthRes = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'account_health', arguments: {} } });
    const healthJson = JSON.parse(healthRes.result.content[0].text);
    assert.equal(healthJson.providers.muse.enabled, 3);
    assert.equal(healthJson.providers.muse.healthy, 2);
    assert.equal(healthJson.providers.muse.quotaExhausted, 1);
  });
});
