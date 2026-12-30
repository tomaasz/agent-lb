// @ts-check
// Phase 34 (MUSE-34-03): Pluggable `MuseTransport` abstraction and primary
// loopback `BrowserBridgeTransport` talking to Docker sidecar `muse-browser-bridge`.
//
// Security invariants:
// - Calls `vpnGuard.assertUsEgress(regionId)` BEFORE every operation (fail-closed 503).
// - Talks to `muse-browser-bridge` strictly over loopback `127.0.0.1`/`localhost`
//   with `X-Muse-Bridge-Token`.
// - Verifies any returned `novncUrl` targets the configured Tailscale `novncBindIp`.
// - Never includes `bridgeSecret` or `sessionBlob` in error messages.

import http from 'node:http';
import { validateBridgeHttpUrl } from './muse-config.js';
import { MuseUsVpnUnavailableError } from './muse-vpn-guard.js';
import { HttpApiMuseTransport } from './muse-transport-http.js';
import { resolveLocalMuseRelayBindIp, shouldUseMuseDirectRelay } from './muse-direct-relay.js';

const MAX_BRIDGE_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB (accommodates Playwright storageState)

/**
 * Loopback JSON HTTP helper for `muse-browser-bridge`.
 *
 * @param {string} baseUrl
 * @param {string} method
 * @param {string} path
 * @param {{ body?: any, secret?: string | null, timeoutMs?: number }} [opts]
 */
function bridgeRequest(baseUrl, method, path, { body = undefined, secret = null, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(baseUrl);
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    /** @type {Record<string, string | number>} */
    const headers = {
      accept: 'application/json',
    };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = payload.length;
    }
    if (secret) {
      headers['x-muse-bridge-token'] = secret;
    }

    const req = http.request(
      {
        protocol: 'http:',
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 80,
        path,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_BRIDGE_RESPONSE_BYTES) {
            req.destroy(new Error('muse bridge response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const status = res.statusCode || 0;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (text) {
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
          }
          resolve({ status, json, text: json ? null : text.slice(0, 256) });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`muse bridge request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`muse bridge request failed: ${err?.message || 'unreachable'}`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

export class BrowserBridgeTransport {
  /**
   * @param {{
   *   config: any,
   *   vpnGuard: any,
   *   getDirectRelayUrl?: (() => string | null) | null,
   *   resolveDirectRelayUrl?: (() => Promise<string | null> | string | null) | null,
   * }} opts
   */
  constructor({ config, vpnGuard, getDirectRelayUrl = null, resolveDirectRelayUrl = null }) {
    this.kind = 'browser-bridge';
    this._config = config;
    this._vpnGuard = vpnGuard;
    this._getDirectRelayUrl = typeof getDirectRelayUrl === 'function' ? getDirectRelayUrl : null;
    this._resolveDirectRelayUrl = typeof resolveDirectRelayUrl === 'function' ? resolveDirectRelayUrl : null;
  }

  /**
   * Resolve bridge proxy URL for an operation. For `direct` accounts when `resolveDirectRelayUrl`
   * is wired (production remote Tailscale bridge), lazily starts/retries the Tailscale direct
   * relay and fails closed with 503 if the relay is required but unavailable.
   *
   * @param {string} egressMode
   * @param {any} region
   * @returns {Promise<string | null>}
   */
  async _resolveBridgeProxyUrl(egressMode, region) {
    if (egressMode === 'direct') {
      if (this._resolveDirectRelayUrl) {
        const resolved = await this._resolveDirectRelayUrl();
        if (resolved) return resolved;
        if (shouldUseMuseDirectRelay({
          bridgeUrl: this._config?.bridgeUrl,
          localBindIp: resolveLocalMuseRelayBindIp(this._config),
        })) {
          throw new MuseUsVpnUnavailableError(
            'Local Tailscale direct-egress relay is unavailable for remote muse-browser-bridge',
            { regionId: 'direct', reason: 'direct_relay_unavailable' },
          );
        }
        return null;
      }
      return this._getDirectRelayUrl ? (this._getDirectRelayUrl() || null) : null;
    }
    return region?.bridgeProxyUrl || null;
  }

  /** @param {any} nextConfig */
  updateConfig(nextConfig) {
    this._config = nextConfig;
  }

  _bridgeBaseUrl() {
    return validateBridgeHttpUrl(this._config?.bridgeUrl || 'http://127.0.0.1:3461', 'muse.bridgeUrl');
  }

  _bridgeSecret() {
    return this._config?.bridgeSecret || process.env.MUSE_BRIDGE_SECRET || null;
  }

  /** @param {string} regionId */
  _regionConfig(regionId) {
    const reg = this._config?.regions?.[regionId];
    if (!reg) throw new Error(`Unknown Muse VPN region "${regionId}"`);
    return reg;
  }

  /**
   * Check bridge health alongside US VPN verification.
   *
   * @param {string} regionId
   */
  async health(regionId) {
    const vpn = await this._vpnGuard.assertUsEgress(regionId);
    const res = await bridgeRequest(this._bridgeBaseUrl(), 'GET', '/health', {
      secret: this._bridgeSecret(),
      timeoutMs: this._config?.vpnProbeTimeoutMs || 5_000,
    });
    return {
      ok: res.status === 200 && Boolean(res.json?.ok),
      vpnIp: vpn.ip,
      country: vpn.country,
      browserReady: Boolean(res.json?.browserReady),
      activeLoginSession: Boolean(res.json?.activeLoginSession),
    };
  }

  /**
   * Send a natural-language prompt to a specific Muse account via the sidecar.
   *
   * @param {{
   *   account: any,
   *   sessionBlob: any,
   *   prompt: string,
   *   threadId?: string | null,
   *   newThread?: boolean,
   *   timeoutMs?: number,
   *   replyWaitMs?: number,
   * }} params
   */
  async sendMessage({ account, sessionBlob, prompt, threadId = null, newThread = false, timeoutMs = undefined, replyWaitMs = undefined }) {
    const regionId = account.vpnRegion || this._config?.defaultRegion || 'direct';
    const region = this._regionConfig(regionId);
    const egressMode = region.egressType || (regionId === 'direct' ? 'direct' : 'gluetun');
    const vpn = await this._vpnGuard.assertUsEgress(regionId);
    const startedAt = Date.now();

    const effectiveTimeout = timeoutMs || this._config?.sendTimeoutMs || 120_000;
    const effectiveReplyWait = replyWaitMs || this._config?.replyWaitMs || 10_000;
    const res = await bridgeRequest(this._bridgeBaseUrl(), 'POST', '/send', {
      secret: this._bridgeSecret(),
      timeoutMs: effectiveTimeout,
      body: {
        accountName: account.name,
        regionId,
        egressMode,
        bridgeProxyUrl: await this._resolveBridgeProxyUrl(egressMode, region),
        timezone: region.timezone || (egressMode === 'direct' ? 'Europe/Warsaw' : 'America/New_York'),
        baseUrl: this._config?.baseUrl || 'https://muse.ai',
        threadId: newThread ? null : (threadId || account.defaultThreadId || null),
        newThread: Boolean(newThread),
        exchangeDir: account.exchangeDir || null,
        autoApproveDriveTools: Boolean(account.autoApproveDriveTools),
        knownWeeklyUsedPct: typeof account.usage?.weeklyUsedPct === 'number' ? account.usage.weeklyUsedPct : null,
        replyWaitMs: effectiveReplyWait,
        prompt,
        sessionBlob,
        timeoutMs: effectiveTimeout,
      },
    });

    if (res.status === 503 && res.json?.error === 'muse_us_vpn_unavailable') {
      await this._vpnGuard.verifyRegion(regionId, { forceRefresh: true }).catch(() => {});
      throw new MuseUsVpnUnavailableError(
        `US VPN egress rejected by muse-browser-bridge for region "${regionId}" (${res.json?.reason || 'bridge_503'})`,
        {
          regionId,
          reason: res.json?.reason || 'bridge_us_vpn_unavailable',
          country: res.json?.country ?? null,
          ip: res.json?.ip ?? null,
        },
      );
    }
    if (res.status < 200 || res.status >= 300 || !res.json) {
      return {
        ok: false,
        status: res.status || 502,
        state: 'error',
        error: res.json?.error || `bridge_http_${res.status || 0}`,
        reply: null,
        replyText: null,
        threadId: null,
        tokenLimited: Boolean(res.json?.tokenLimited),
        tokenLimitResetAt: typeof res.json?.tokenLimitResetAt === 'string' ? res.json.tokenLimitResetAt : null,
        tokenLimitReason: typeof res.json?.tokenLimitReason === 'string' ? res.json.tokenLimitReason : null,
        awaitingApproval: Boolean(res.json?.awaitingApproval),
        approvalType: typeof res.json?.approvalType === 'string' ? res.json.approvalType : null,
        approvalPrompt: typeof res.json?.approvalPrompt === 'string' ? res.json.approvalPrompt : null,
        autoApprovedActions: Array.isArray(res.json?.autoApprovedActions) ? res.json.autoApprovedActions : [],
        loginRequired: Boolean(res.json?.loginRequired),
        refreshedSessionBlob: null,
        egressIp: vpn.ip,
        egressCountry: vpn.country,
        latencyMs: Date.now() - startedAt,
      };
    }

    const reply = typeof res.json.reply === 'string'
      ? res.json.reply
      : (typeof res.json.replyText === 'string' && res.json.replyText !== 'dispatched' ? res.json.replyText : null);
    const awaitingApproval = Boolean(res.json.awaitingApproval);
    const tokenLimited = Boolean(res.json.tokenLimited);
    const loginRequired = Boolean(res.json.loginRequired);
    const state = typeof res.json.state === 'string'
      ? res.json.state
      : (loginRequired ? 'login_required' : (tokenLimited ? 'token_limited' : (awaitingApproval ? 'awaiting_approval' : 'healthy')));

    return {
      ok: Boolean(res.json.ok),
      status: res.status,
      state,
      error: res.json.error || null,
      reply,
      replyText: typeof res.json.replyText === 'string' ? res.json.replyText : (reply || null),
      threadId: typeof res.json.threadId === 'string' ? res.json.threadId : null,
      tokenLimited,
      tokenLimitResetAt: typeof res.json.tokenLimitResetAt === 'string' ? res.json.tokenLimitResetAt : null,
      tokenLimitReason: typeof res.json.tokenLimitReason === 'string' ? res.json.tokenLimitReason : null,
      awaitingApproval,
      approvalType: typeof res.json.approvalType === 'string' ? res.json.approvalType : null,
      approvalPrompt: typeof res.json.approvalPrompt === 'string' ? res.json.approvalPrompt : null,
      autoApprovedActions: Array.isArray(res.json.autoApprovedActions) ? res.json.autoApprovedActions : [],
      loginRequired,
      refreshedSessionBlob: res.json.refreshedSessionBlob && typeof res.json.refreshedSessionBlob === 'object'
        ? res.json.refreshedSessionBlob
        : null,
      egressIp: vpn.ip,
      egressCountry: vpn.country,
      latencyMs: Date.now() - startedAt,
    };
  }

  /**
   * Check whether a stored session is still authenticated without sending a prompt,
   * optionally scraping Muse Usage/Limits and Connected Integrations (Google Drive).
   *
   * @param {{ account: any, sessionBlob: any, includeUsage?: boolean, autoApprove?: boolean, renewSession?: boolean }} params
   */
  async checkSession({ account, sessionBlob, includeUsage = true, autoApprove = false, renewSession = false }) {
    const regionId = account.vpnRegion || this._config?.defaultRegion || 'direct';
    const region = this._regionConfig(regionId);
    const egressMode = region.egressType || (regionId === 'direct' ? 'direct' : 'gluetun');
    const vpn = await this._vpnGuard.assertUsEgress(regionId);

    const res = await bridgeRequest(this._bridgeBaseUrl(), 'POST', '/check-session', {
      secret: this._bridgeSecret(),
      timeoutMs: 105_000,
      body: {
        accountName: account.name,
        regionId,
        egressMode,
        bridgeProxyUrl: await this._resolveBridgeProxyUrl(egressMode, region),
        timezone: region.timezone || (egressMode === 'direct' ? 'Europe/Warsaw' : 'America/New_York'),
        baseUrl: this._config?.baseUrl || 'https://muse.ai',
        exchangeDir: account.exchangeDir || null,
        autoApproveDriveTools: Boolean(account.autoApproveDriveTools),
        autoApprove: Boolean(autoApprove && account.autoApproveDriveTools),
        sessionBlob,
        includeUsage: includeUsage !== false,
        renewSession,
        ...(renewSession && account.email ? { accountEmail: account.email } : {}),
      },
    });
    if (res.status === 503 && res.json?.error === 'muse_us_vpn_unavailable') {
      await this._vpnGuard.verifyRegion(regionId, { forceRefresh: true }).catch(() => {});
      throw new MuseUsVpnUnavailableError(
        `US VPN egress rejected by muse-browser-bridge for region "${regionId}" (${res.json?.reason || 'bridge_503'})`,
        {
          regionId,
          reason: res.json?.reason || 'bridge_us_vpn_unavailable',
          country: res.json?.country ?? null,
          ip: res.json?.ip ?? null,
        },
      );
    }
    if (res.status !== 200 || !res.json) {
      return { state: 'error', detail: res.json?.error || `bridge_http_${res.status || 0}` };
    }
    return {
      state: res.json.state || 'error',
      detail: res.json.detail || null,
      tokenLimited: Boolean(res.json.tokenLimited || res.json.state === 'token_limited'),
      tokenLimitResetAt: typeof res.json.tokenLimitResetAt === 'string' ? res.json.tokenLimitResetAt : null,
      tokenLimitReason: typeof res.json.tokenLimitReason === 'string' ? res.json.tokenLimitReason : null,
      awaitingApproval: Boolean(res.json.awaitingApproval || res.json.state === 'awaiting_approval'),
      approvalType: typeof res.json.approvalType === 'string' ? res.json.approvalType : null,
      approvalPrompt: typeof res.json.approvalPrompt === 'string' ? res.json.approvalPrompt : null,
      autoApprovedActions: Array.isArray(res.json.autoApprovedActions) ? res.json.autoApprovedActions : [],
      usage: res.json.usage && typeof res.json.usage === 'object' ? res.json.usage : null,
      connectors: res.json.connectors && typeof res.json.connectors === 'object' ? res.json.connectors : null,
      refreshedSessionBlob: res.json.refreshedSessionBlob || null,
      egressIp: vpn.ip,
      egressCountry: vpn.country,
    };
  }

  /**
   * Perform headless server-side OTP login renewal via `muse-browser-bridge`
   * so `hatch_sess` and `hatch_vml` are minted directly on the server's verified egress.
   *
   * @param {{ account: any, password?: string | null, timeoutMs?: number }} params
   */
  async renewSession({ account, password = null, timeoutMs = 150_000 }) {
    const regionId = account.vpnRegion || this._config?.defaultRegion || 'direct';
    const region = this._regionConfig(regionId);
    const egressMode = region.egressType || (regionId === 'direct' ? 'direct' : 'gluetun');
    const vpn = await this._vpnGuard.assertUsEgress(regionId);

    const res = await bridgeRequest(this._bridgeBaseUrl(), 'POST', '/renew-session', {
      secret: this._bridgeSecret(),
      timeoutMs,
      body: {
        accountName: account.name,
        email: account.email || '',
        password: password || '',
        regionId,
        egressMode,
        bridgeProxyUrl: await this._resolveBridgeProxyUrl(egressMode, region),
        timezone: region.timezone || (egressMode === 'direct' ? 'Europe/Warsaw' : 'America/New_York'),
        baseUrl: this._config?.baseUrl || 'https://muse.ai',
        timeoutMs,
      },
    });
    if (res.status === 503 && res.json?.error === 'muse_us_vpn_unavailable') {
      await this._vpnGuard.verifyRegion(regionId, { forceRefresh: true }).catch(() => {});
      throw new MuseUsVpnUnavailableError(
        `US VPN egress rejected by muse-browser-bridge for region "${regionId}" (${res.json?.reason || 'bridge_503'})`,
        {
          regionId,
          reason: res.json?.reason || 'bridge_us_vpn_unavailable',
          country: res.json?.country ?? null,
          ip: res.json?.ip ?? null,
        },
      );
    }
    if (res.status < 200 || res.status >= 300 || !res.json) {
      return {
        ok: false,
        state: 'error',
        error: res.json?.error || `bridge_http_${res.status || 0}`,
        detail: res.json?.detail || null,
        sessionBlob: null,
        usage: null,
        connectors: null,
        egressIp: vpn.ip,
        egressCountry: vpn.country,
      };
    }
    return {
      ok: Boolean(res.json.ok && res.json.sessionBlob),
      state: res.json.state || (res.json.ok ? 'healthy' : 'error'),
      error: res.json.error || null,
      detail: res.json.detail || null,
      tokenLimited: Boolean(res.json.tokenLimited || res.json.state === 'token_limited'),
      tokenLimitResetAt: typeof res.json.tokenLimitResetAt === 'string' ? res.json.tokenLimitResetAt : null,
      tokenLimitReason: typeof res.json.tokenLimitReason === 'string' ? res.json.tokenLimitReason : null,
      usage: res.json.usage && typeof res.json.usage === 'object' ? res.json.usage : null,
      connectors: res.json.connectors && typeof res.json.connectors === 'object' ? res.json.connectors : null,
      sessionBlob: res.json.sessionBlob && typeof res.json.sessionBlob === 'object' ? res.json.sessionBlob : null,
      egressIp: vpn.ip,
      egressCountry: vpn.country,
    };
  }

  /**
   * Start a single-use Tailscale-bound noVNC guided human login session.
   *
   * @param {{ account: any, ttlSeconds?: number }} params
   */
  async startLoginSession({ account, ttlSeconds = undefined }) {
    const regionId = account.vpnRegion || this._config?.defaultRegion || 'direct';
    const region = this._regionConfig(regionId);
    const egressMode = region.egressType || (regionId === 'direct' ? 'direct' : 'gluetun');
    const vpn = await this._vpnGuard.assertUsEgress(regionId);
    const ttl = ttlSeconds || this._config?.loginSessionTtlSeconds || 600;
    const expectedHost = this._config?.novncBindIp || '100.87.39.48';
    const expectedPort = this._config?.novncPort || 6081;

    const res = await bridgeRequest(this._bridgeBaseUrl(), 'POST', '/login-sessions', {
      secret: this._bridgeSecret(),
      timeoutMs: 120_000,
      body: {
        accountName: account.name,
        regionId,
        egressMode,
        bridgeProxyUrl: await this._resolveBridgeProxyUrl(egressMode, region),
        timezone: region.timezone || (egressMode === 'direct' ? 'Europe/Warsaw' : 'America/New_York'),
        baseUrl: this._config?.baseUrl || 'https://muse.ai',
        novncBindIp: expectedHost,
        novncPort: expectedPort,
        ttlSeconds: ttl,
        sessionBlob: account.sessionBlob || null,
      },
    });

    if (res.status < 200 || res.status >= 300 || !res.json?.ok || !res.json?.novncUrl) {
      throw new Error(res.json?.error || `Failed to start Muse guided login session (HTTP ${res.status})`);
    }

    // Strict Tailscale bind verification: refuse any non-Tailscale URL returned by sidecar.
    let parsedNovnc;
    try {
      parsedNovnc = new URL(res.json.novncUrl);
    } catch {
      throw new Error('Bridge returned an invalid noVNC URL');
    }
    if (parsedNovnc.protocol !== 'http:' && parsedNovnc.protocol !== 'https:') {
      throw new Error(`Bridge noVNC URL scheme "${parsedNovnc.protocol}" is forbidden (must be http: or https:)`);
    }
    if (parsedNovnc.hostname !== expectedHost) {
      throw new Error(`Bridge noVNC URL host "${parsedNovnc.hostname}" does not match configured Tailscale IP "${expectedHost}"`);
    }

    return {
      ok: true,
      sessionId: String(res.json.sessionId),
      novncUrl: res.json.novncUrl,
      expiresAt: res.json.expiresAt,
      regionId,
      egressIp: vpn.ip,
      egressCountry: vpn.country,
    };
  }

  /** @param {{ sessionId: string }} params */
  async completeLoginSession({ sessionId }) {
    const res = await bridgeRequest(
      this._bridgeBaseUrl(),
      'POST',
      `/login-sessions/${encodeURIComponent(sessionId)}/complete`,
      { secret: this._bridgeSecret(), timeoutMs: 30_000, body: {} },
    );
    if (res.status < 200 || res.status >= 300 || !res.json?.ok || !res.json?.sessionBlob) {
      throw new Error(res.json?.error || `Failed to complete Muse guided login session (HTTP ${res.status})`);
    }
    return {
      ok: true,
      sessionBlob: res.json.sessionBlob,
      accountEmail: typeof res.json.accountEmail === 'string' ? res.json.accountEmail : null,
      threadId: typeof res.json.threadId === 'string' ? res.json.threadId : null,
    };
  }

  /** @param {{ sessionId: string }} params */
  async cancelLoginSession({ sessionId }) {
    await bridgeRequest(
      this._bridgeBaseUrl(),
      'POST',
      `/login-sessions/${encodeURIComponent(sessionId)}/cancel`,
      { secret: this._bridgeSecret(), timeoutMs: 10_000, body: {} },
    );
  }
}

/**
 * Factory returning a transport dispatcher that supports both `browser-bridge`
 * and `http-api` per-account or globally via a unified `MuseTransport` contract.
 *
 * @param {{
 *   config: any,
 *   vpnGuard: any,
 *   getDirectRelayUrl?: (() => string | null) | null,
 *   resolveDirectRelayUrl?: (() => Promise<string | null> | string | null) | null,
 * }} opts
 */
export function createMuseTransport({ config, vpnGuard, getDirectRelayUrl = null, resolveDirectRelayUrl = null }) {
  const browserBridge = new BrowserBridgeTransport({ config, vpnGuard, getDirectRelayUrl, resolveDirectRelayUrl });
  const httpApi = new HttpApiMuseTransport({ config, vpnGuard });

  const pick = (account) => {
    const kind = account?.transport || config?.transport || 'browser-bridge';
    return kind === 'http-api' ? httpApi : browserBridge;
  };

  return {
    browserBridge,
    httpApi,
    updateConfig(nextConfig) {
      config = nextConfig;
      browserBridge.updateConfig(nextConfig);
      httpApi.updateConfig(nextConfig);
    },
    health: (regionId, kind) => (kind === 'http-api' ? httpApi.health(regionId) : browserBridge.health(regionId)),
    sendMessage: (params) => pick(params.account).sendMessage(params),
    checkSession: (params) => pick(params.account).checkSession(params),
    renewSession: (params) => browserBridge.renewSession(params),
    startLoginSession: (params) => pick(params.account).startLoginSession(params),
    completeLoginSession: (params) => browserBridge.completeLoginSession(params),
    cancelLoginSession: (params) => browserBridge.cancelLoginSession(params),
  };
}
