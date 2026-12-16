// @ts-check
// Phase 34 (MUSE-34-05): Optional opt-in bidirectional token-limit sync to
// `akta-trans` (`/audit/muse/<worker>/token-limit`, form `action=report|clear`).
//
// Security & reliability invariants:
// - Never fires when `source === 'akta-trans'` (zero echo loop!).
// - Target URL validated fail-closed via `validateMuseConfig` + SSRF check.
// - Non-blocking / bounded timeout so akta-trans outage never breaks AgentLB.

import http from 'node:http';
import https from 'node:https';
import { createConnectLookup } from './vault-1password.js';

/**
 * Push a token-limit report or clear notification to `akta-trans`.
 *
 * @param {{
 *   aktaSyncConfig: any,
 *   workerName: string,
 *   action: 'report' | 'clear',
 *   source?: string | null,
 * }} params
 * @returns {Promise<{ synced: boolean, skipped?: string, status?: number, error?: string }>}
 */
export async function syncTokenLimitToAkta({ aktaSyncConfig, workerName, action, source = null }) {
  if (!aktaSyncConfig?.enabled || !aktaSyncConfig?.baseUrl) {
    return { synced: false, skipped: 'disabled' };
  }
  if (String(source || '').trim().toLowerCase() === 'akta-trans') {
    return { synced: false, skipped: 'echo_loop_prevented' };
  }
  if (action !== 'report' && action !== 'clear') {
    return { synced: false, skipped: 'invalid_action' };
  }

  let target;
  try {
    target = new URL(`${aktaSyncConfig.baseUrl.replace(/\/+$/, '')}/audit/muse/${encodeURIComponent(workerName)}/token-limit`);
  } catch {
    return { synced: false, error: 'invalid_target_url' };
  }

  const body = Buffer.from(`action=${encodeURIComponent(action)}`, 'utf8');
  const timeoutMs = Number(aktaSyncConfig.timeoutMs) || 5_000;
  const allowPrivateConnect = aktaSyncConfig.allowPrivateTarget !== false;
  const lookup = createConnectLookup({ allowPrivateConnect, protocol: target.protocol });
  const mod = target.protocol === 'https:' ? https : http;

  return new Promise((resolve) => {
    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port ? Number(target.port) : (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        lookup,
        agent: false,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': body.length,
          'x-agentlb-source': 'agent-lb',
        },
        ...(target.protocol === 'https:' ? { minVersion: 'TLSv1.2', rejectUnauthorized: true } : {}),
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          const status = res.statusCode || 0;
          // Flask route redirects 303 on success
          const ok = status >= 200 && status < 400;
          resolve({ synced: ok, status, ...(ok ? {} : { error: `http_${status}` }) });
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (err) => {
      clearTimeout(timer);
      resolve({ synced: false, error: err?.message || 'network_error' });
    });
    req.write(body);
    req.end();
  });
}
