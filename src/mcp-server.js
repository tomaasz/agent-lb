// @ts-check
// Phase 32 (MCP-32-03): Strictly read-only Model Context Protocol (MCP) server
// for AgentLB (`agent-lb mcp` stdio CLI and optional station-key HTTP endpoint
// `POST /api/mcp` / `POST /mcp`).
//
// Security invariants:
// - Exactly 4 strictly read-only tools: fleet_status, quota_summary,
//   recommend_model, account_health.
// - Zero write/mutation operations; any unknown tool is rejected.
// - Zero secret or PII disclosure (no API keys, refresh tokens, cookies,
//   email addresses, or raw credentials).
// - Bounded payload size (64 KiB) and zero stray logs on stdio stdout.

import { StringDecoder } from 'node:string_decoder';
import { computeFleetCapacity } from './fleet-capacity.js';
import { isApiKeyAccount, providerOf } from './provider.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MAX_MCP_BODY_BYTES = 64 * 1024;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_TASKS = new Set(['fast', 'coding', 'reasoning', 'long_context']);
const VALID_PREFER_PROVIDERS = new Set(['claude', 'codex', 'agy', 'byok']);

const AGY_TOS_STATUSES = new Set(['tos_violation', 'forbidden']);
const AGY_AUTH_STATUSES = new Set(['auth_invalid', 'validation_required', 'subscription_required']);

/**
 * Static MCP tool catalog (strictly read-only).
 */
export const MCP_READ_ONLY_TOOLS = Object.freeze([
  Object.freeze({
    name: 'fleet_status',
    description:
      'Read-only operational summary of the AgentLB fleet: overall capacity status, healthy/enabled account counts, draining accounts, open circuit breakers, firing alerts, active providers, and 24h Prompt-Cache efficiency.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }),
  Object.freeze({
    name: 'quota_summary',
    description:
      'Read-only aggregate 5h and 24h fleet capacity breakdown across Claude, Codex, AGY Ultra, AGY Plus, and BYOK tiers.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }),
  Object.freeze({
    name: 'recommend_model',
    description:
      'Deterministically recommend the best currently healthy model and provider tier for a task type based on live fleet headroom.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          enum: ['fast', 'coding', 'reasoning', 'long_context'],
          description: 'Workload profile to optimize for.',
        },
        preferProvider: {
          type: 'string',
          enum: ['claude', 'codex', 'agy', 'byok'],
          description: 'Optional preferred provider family if healthy headroom is available.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }),
  Object.freeze({
    name: 'account_health',
    description:
      'Read-only per-provider account health counts (enabled, healthy, degraded, authBlocked, tosBlocked, quotaExhausted) with zero PII or credentials.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }),
]);

const ALLOWED_TOOL_NAMES = new Set(MCP_READ_ONLY_TOOLS.map((t) => t.name));

/**
 * @param {any} value
 * @returns {boolean}
 */
function hasForbiddenKeys(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasForbiddenKeys);
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys(value[key])) return true;
  }
  return false;
}

/**
 * Compute strictly sanitized per-provider health counts (zero emails, names,
 * tokens, or URLs).
 *
 * @param {{ accountManager?: any, agyAccounts?: any[], museSummary?: any, now?: number }} params
 */
export function buildSanitizedAccountHealth({
  accountManager = null,
  agyAccounts = [],
  museSummary = null,
  now = Date.now(),
} = {}) {
  const emptyBucket = () => ({
    enabled: 0,
    disabled: 0,
    healthy: 0,
    degraded: 0,
    authBlocked: 0,
    tosBlocked: 0,
    quotaExhausted: 0,
  });

  const providers = {
    claude: emptyBucket(),
    codex: emptyBucket(),
    agy: emptyBucket(),
    byok: emptyBucket(),
  };

  const poolAccounts = Array.isArray(accountManager?.accounts) ? accountManager.accounts : [];
  for (const acct of poolAccounts) {
    if (!acct) continue;
    const isByok = isApiKeyAccount(acct) && Boolean(acct.upstream || acct.preset);
    const key = isByok ? 'byok' : (providerOf(acct) === 'codex' ? 'codex' : 'claude');
    const bucket = providers[key];
    if (acct.disabled) {
      bucket.disabled += 1;
      continue;
    }
    bucket.enabled += 1;

    const errObj = acct.lastError && typeof acct.lastError === 'object' ? acct.lastError : null;
    const deadRefresh = Boolean(
      acct.deadRefreshToken ||
      (acct._deadRefreshToken && (!acct.refreshToken || acct._deadRefreshToken === acct.refreshToken)),
    );
    const authBlocked = Boolean(
      deadRefresh ||
      acct.status === 'auth' ||
      acct.status === 'error' ||
      acct.unavailable === 'auth' ||
      acct.unavailable === 'unauthorized' ||
      errObj?.reason === 'auth' ||
      errObj?.reason === 'unauthorized' ||
      errObj?.status === 401,
    );
    const bq = acct.backendQuota;
    const balanceExhausted = Boolean(
      (typeof bq?.balance === 'number' && Number.isFinite(bq.balance) && bq.balance <= 0) ||
      (typeof bq?.text === 'string' && /\((?:exhausted|invalid|unavailable)\)/i.test(bq.text)),
    );
    const rateLimited = Boolean(acct.rateLimitedUntil && acct.rateLimitedUntil > now);
    const eq = typeof accountManager?._effectiveQuotaReadOnly === 'function'
      ? accountManager._effectiveQuotaReadOnly(acct, now)
      : (acct.quota || {});
    const u5 = typeof eq?.unified5h === 'number' && Number.isFinite(eq.unified5h) ? eq.unified5h : null;
    const u7 = typeof eq?.unified7d === 'number' && Number.isFinite(eq.unified7d) ? eq.unified7d : null;
    const quotaExhausted = Boolean(
      balanceExhausted ||
      rateLimited ||
      eq?.unifiedStatus === 'rejected' ||
      eq?.status === 'rejected' ||
      (u5 != null && u5 >= 0.99) ||
      (u7 != null && u7 >= 0.99),
    );

    if (authBlocked) {
      bucket.authBlocked += 1;
    } else if (quotaExhausted) {
      bucket.quotaExhausted += 1;
    } else if ((u5 != null && u5 >= 0.85) || (u7 != null && u7 >= 0.85)) {
      bucket.healthy += 1;
      bucket.degraded += 1;
    } else {
      bucket.healthy += 1;
    }
  }

  for (const agy of Array.isArray(agyAccounts) ? agyAccounts : []) {
    if (!agy) continue;
    const bucket = providers.agy;
    if (agy.enabled === false) {
      bucket.disabled += 1;
      continue;
    }
    bucket.enabled += 1;

    const diagStatus = agy.diagnostics?.routingStatus || agy.diagnostics?.status || null;
    const tosBlocked = Boolean(diagStatus && AGY_TOS_STATUSES.has(diagStatus));
    const authBlocked = Boolean(diagStatus && AGY_AUTH_STATUSES.has(diagStatus));
    const healthBlocked = Boolean(
      agy.health?.requiresReview || (agy.health?.until && agy.health.until > now),
    );
    const quotaSpent = Boolean(agy.quotaUntil && agy.quotaUntil > now);

    if (tosBlocked) {
      bucket.tosBlocked += 1;
    } else if (authBlocked) {
      bucket.authBlocked += 1;
    } else if (quotaSpent) {
      bucket.quotaExhausted += 1;
    } else if (healthBlocked) {
      bucket.degraded += 1;
    } else {
      bucket.healthy += 1;
    }
  }

  if (museSummary && typeof museSummary === 'object' && (Number(museSummary.total) > 0 || Number(museSummary.enabled) > 0)) {
    const enabled = Number(museSummary.enabled) || 0;
    const total = Number(museSummary.total) || enabled;
    providers.muse = {
      enabled,
      disabled: Math.max(0, total - enabled),
      healthy: Number(museSummary.healthy) || 0,
      degraded: Number(museSummary.vpnUnavailable) || 0,
      authBlocked: Number(museSummary.loginRequired) || 0,
      tosBlocked: 0,
      quotaExhausted: Number(museSummary.tokenLimited) || 0,
    };
  }

  const issueFlags = [];
  for (const [name, b] of Object.entries(providers)) {
    if (b.authBlocked > 0) issueFlags.push(`${name}:auth_blocked(${b.authBlocked})`);
    if (b.tosBlocked > 0) issueFlags.push(`${name}:tos_blocked(${b.tosBlocked})`);
    if (b.quotaExhausted > 0) issueFlags.push(`${name}:quota_exhausted(${b.quotaExhausted})`);
  }

  return {
    computedAt: new Date(now).toISOString(),
    providers,
    issues: issueFlags,
  };
}

/**
 * Deterministic model recommendation based on task profile and live tier headroom.
 *
 * @param {any} capacity
 * @param {{ task?: string, preferProvider?: string }} [args]
 */
export function recommendModelFromCapacity(capacity, args = {}) {
  const rawTask = typeof args?.task === 'string' ? args.task.trim().toLowerCase() : 'coding';
  const task = VALID_TASKS.has(rawTask) ? rawTask : 'coding';
  const rawPrefer = typeof args?.preferProvider === 'string' ? args.preferProvider.trim().toLowerCase() : '';
  const preferProvider = VALID_PREFER_PROVIDERS.has(rawPrefer) ? rawPrefer : null;

  const tiers = capacity?.tiers || {};

  /** @type {Record<string, Array<{ tier: string, provider: string, model: string, reason: string }>>} */
  const candidatesByTask = {
    fast: [
      { tier: 'claude', provider: 'claude', model: 'claude-haiku-4-5', reason: 'Low-latency Haiku with healthy Claude headroom.' },
      { tier: 'agy_plus', provider: 'agy', model: 'gemini-3-flash', reason: 'Fast Gemini Flash on AGY Plus tier.' },
      { tier: 'agy_ultra', provider: 'agy', model: 'gemini-3-flash', reason: 'Fast Gemini Flash on AGY Ultra tier.' },
      { tier: 'codex', provider: 'codex', model: 'gpt-5.1-codex-mini', reason: 'Compact Codex model with available quota.' },
      { tier: 'byok', provider: 'byok', model: 'byok-fast', reason: 'Fallback to configured BYOK pool.' },
    ],
    coding: [
      { tier: 'claude', provider: 'claude', model: 'claude-sonnet-4-5', reason: 'Balanced Sonnet 4.5 for software engineering with prompt-cache reuse.' },
      { tier: 'codex', provider: 'codex', model: 'gpt-5.3-codex', reason: 'Dedicated Codex pool has stronger available headroom.' },
      { tier: 'agy_ultra', provider: 'agy', model: 'gemini-3.1-pro-high', reason: 'AGY Ultra pool available for complex coding.' },
      { tier: 'agy_plus', provider: 'agy', model: 'gemini-3.1-pro-low', reason: 'AGY Plus pool available for coding.' },
      { tier: 'byok', provider: 'byok', model: 'byok-coding', reason: 'Fallback to configured BYOK endpoint.' },
    ],
    reasoning: [
      { tier: 'claude', provider: 'claude', model: 'claude-opus-4-6', reason: 'High-depth reasoning on Claude Opus with healthy pool capacity.' },
      { tier: 'agy_ultra', provider: 'agy', model: 'gemini-3.1-pro-high', reason: 'AGY Ultra high-reasoning tier has headroom.' },
      { tier: 'codex', provider: 'codex', model: 'gpt-5.3-codex', reason: 'Codex reasoning pool available.' },
      { tier: 'agy_plus', provider: 'agy', model: 'gemini-3.1-pro-low', reason: 'AGY Plus tier available.' },
      { tier: 'byok', provider: 'byok', model: 'byok-reasoning', reason: 'Fallback to configured BYOK pool.' },
    ],
    long_context: [
      { tier: 'agy_ultra', provider: 'agy', model: 'gemini-3.1-pro-high', reason: 'AGY Ultra provides large context capacity with healthy headroom.' },
      { tier: 'agy_plus', provider: 'agy', model: 'gemini-3-flash', reason: 'AGY Plus Gemini Flash handles long context efficiently.' },
      { tier: 'claude', provider: 'claude', model: 'claude-sonnet-4-5', reason: 'Claude Sonnet 4.5 with prompt-cache support.' },
      { tier: 'codex', provider: 'codex', model: 'gpt-5.3-codex', reason: 'Codex pool available.' },
      { tier: 'byok', provider: 'byok', model: 'byok-default', reason: 'Fallback to configured BYOK pool.' },
    ],
  };

  const baseCandidates = candidatesByTask[task] || candidatesByTask.coding;
  const scored = baseCandidates.map((c, idx) => {
    const info = tiers[c.tier] || { enabled: 0, healthy: 0, remaining5hRatio: 0, remaining24hRatio: 0 };
    const available = info.healthy > 0 && info.remaining5hRatio > 0.05;
    const preferBonus = preferProvider && c.provider === preferProvider ? 0.35 : 0;
    const byokFallbackPenalty = c.tier === 'byok' && preferProvider !== 'byok' ? -0.45 : 0;
    const orderScore = (baseCandidates.length - idx) * 0.05;
    const headroomScore = info.remaining5hRatio * 0.65 + info.remaining24hRatio * 0.35;
    const totalScore = available ? headroomScore + orderScore + preferBonus + byokFallbackPenalty : -1;
    return { ...c, info, available, totalScore };
  });

  scored.sort((a, b) => b.totalScore - a.totalScore);
  const chosen = scored[0];
  const fallbacks = scored
    .slice(1)
    .filter((c) => c.available)
    .slice(0, 3)
    .map((c) => ({ model: c.model, provider: c.provider, tier: c.tier, remaining5hPct: c.info.remaining5hPct ?? 0 }));

  return {
    task,
    preferProvider,
    fleetStatus: capacity?.overall?.status || 'unknown',
    recommendedModel: chosen.available ? chosen.model : null,
    provider: chosen.available ? chosen.provider : null,
    tier: chosen.available ? chosen.tier : null,
    tierRemaining5hPct: chosen.available ? (chosen.info.remaining5hPct ?? 0) : 0,
    tierRemaining24hPct: chosen.available ? (chosen.info.remaining24hPct ?? 0) : 0,
    rationale: chosen.available
      ? chosen.reason
      : 'No healthy provider tier currently has sufficient remaining 5h headroom.',
    fallbackModels: fallbacks,
  };
}

/**
 * Create a JSON-RPC 2.0 MCP request handler wired to read-only AgentLB sources.
 *
 * @param {{
 *   accountManager?: any,
 *   getAgyAccounts?: () => any[],
 *   getMuseReadOnly?: () => any,
 *   analyticsStore?: any,
 *   alertEngine?: any,
 *   getOperationalCounts?: () => { openCircuitBreakers?: number, drainingAccounts?: number },
 *   version?: string,
 *   now?: () => number,
 * }} [deps]
 */
export function createMcpHandler({
  accountManager = null,
  getAgyAccounts = null,
  getMuseReadOnly = null,
  analyticsStore = null,
  alertEngine = null,
  getOperationalCounts = null,
  version = '2.8.0',
  now = () => Date.now(),
} = {}) {
  const safeGetAgy = () => {
    try {
      const list = typeof getAgyAccounts === 'function' ? getAgyAccounts() : [];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };
  const safeGetMuseSummary = () => {
    try {
      const snap = typeof getMuseReadOnly === 'function' ? getMuseReadOnly() : null;
      return snap && snap.enabled === true && snap.summary ? snap.summary : null;
    } catch {
      return null;
    }
  };

  /**
   * @param {string} toolName
   * @param {Record<string, any>} toolArgs
   */
  const executeTool = (toolName, toolArgs) => {
    const ts = now();
    const agyAccounts = safeGetAgy();
    const museSummary = safeGetMuseSummary();
    const capacity = computeFleetCapacity({ accountManager, agyAccounts, museSummary, now: ts });

    if (toolName === 'quota_summary') {
      return capacity;
    }

    if (toolName === 'account_health') {
      return buildSanitizedAccountHealth({ accountManager, agyAccounts, museSummary, now: ts });
    }

    if (toolName === 'recommend_model') {
      return recommendModelFromCapacity(capacity, toolArgs || {});
    }

    if (toolName === 'fleet_status') {
      const opCounts = typeof getOperationalCounts === 'function' ? (getOperationalCounts() || {}) : {};
      const alerts = alertEngine && typeof alertEngine.evaluate === 'function' ? alertEngine.evaluate() : [];
      const firingAlerts = alerts
        .filter((a) => a && a.firing)
        .map((a) => ({ name: String(a.name || ''), severity: String(a.severity || 'warning') }));

      let promptCache = null;
      if (analyticsStore && typeof analyticsStore.query === 'function') {
        try {
          const q = analyticsStore.query({ range: '24h', now: ts });
          if (q?.promptCache) {
            promptCache = {
              cacheHitRatio: q.promptCache.cacheHitRatio,
              cacheHitPct: q.promptCache.cacheHitPct,
              estimatedSavingsUsd: q.promptCache.estimatedSavingsUsd,
              cacheBreaks: q.promptCache.cacheBreaks,
              cacheReadTokens: q.promptCache.cacheReadTokens,
            };
          }
        } catch {
          promptCache = null;
        }
      }

      const activeProviders = Object.entries(capacity.tiers)
        .filter(([, info]) => info && info.healthy > 0)
        .map(([tier]) => tier);
      if (museSummary && Number(museSummary.healthy) > 0) {
        activeProviders.push('muse');
      }

      return {
        computedAt: capacity.computedAt,
        status: capacity.overall.status,
        enabledAccounts: capacity.overall.enabledAccounts,
        healthyAccounts: capacity.overall.healthyAccounts,
        remaining5hPct: capacity.overall.remaining5hPct,
        remaining24hPct: capacity.overall.remaining24hPct,
        nextResetAt: capacity.overall.nextResetAt,
        openCircuitBreakers: Number(opCounts.openCircuitBreakers) || 0,
        drainingAccounts: Number(opCounts.drainingAccounts) || 0,
        firingAlertCount: firingAlerts.length,
        firingAlerts,
        activeProviders,
        promptCache,
        ...(capacity.muse ? { muse: capacity.muse } : {}),
      };
    }

    return null;
  };

  /**
   * Handle a single parsed JSON-RPC 2.0 request object.
   * Returns a JSON-RPC 2.0 response object, or `null` for notifications.
   *
   * @param {any} message
   * @returns {Promise<Record<string, any> | null>}
   */
  return async function handleMcpMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: expected JSON-RPC 2.0 object' },
      };
    }
    if (hasForbiddenKeys(message)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: forbidden key' },
      };
    }

    const id = Object.hasOwn(message, 'id') ? message.id : undefined;
    const isNotification = id === undefined;

    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method) {
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code: -32600, message: 'Invalid Request: jsonrpc "2.0" and method required' },
      };
    }

    const method = message.method;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    if (method === 'initialize') {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'agent-lb',
            version: String(version || '2.8.0'),
          },
        },
      };
    }

    if (method === 'ping') {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      };
    }

    if (method === 'tools/list') {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_READ_ONLY_TOOLS,
        },
      };
    }

    if (method === 'tools/call') {
      const params = message.params;
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          error: { code: -32602, message: 'Invalid params: expected object with tool name' },
        };
      }
      const name = typeof params.name === 'string' ? params.name.trim() : '';
      if (!ALLOWED_TOOL_NAMES.has(name)) {
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          error: {
            code: -32602,
            message: `Unknown or disallowed tool "${name}": AgentLB MCP exposes strictly read-only tools (${Array.from(ALLOWED_TOOL_NAMES).join(', ')})`,
          },
        };
      }
      const rawArgs = params.arguments === undefined ? {} : params.arguments;
      if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          error: { code: -32602, message: 'Invalid params: arguments must be an object' },
        };
      }

      const payload = executeTool(name, rawArgs);
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(payload, null, 2),
            },
          ],
          structuredContent: payload,
          isError: false,
        },
      };
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  };
}

/**
 * Create a remote MCP JSON-RPC handler for the `agent-lb mcp` CLI that
 * forwards requests over HTTP to a running AgentLB server's `POST /api/mcp`.
 *
 * @param {{ baseUrl: string, apiKey?: string | null, fetchImpl?: typeof fetch }} params
 */
export function createRemoteMcpHandler({ baseUrl, apiKey = null, fetchImpl = fetch }) {
  const endpoint = `${String(baseUrl || 'http://127.0.0.1:3456').replace(/\/+$/, '')}/api/mcp`;

  /**
   * @param {any} message
   * @returns {Promise<Record<string, any> | null>}
   */
  return async function handleRemoteMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }
    const id = Object.hasOwn(message, 'id') ? message.id : undefined;
    if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') {
      return null;
    }

    /** @type {Record<string, string>} */
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    let resp;
    try {
      resp = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
      });
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        error: {
          code: -32000,
          message: `Failed to reach AgentLB MCP endpoint: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }

    const text = await resp.text();
    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error?.message) detail = String(parsed.error.message);
        else if (typeof parsed?.error === 'string') detail = parsed.error;
      } catch {
        // Keep HTTP status detail.
      }
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code: -32001, message: `AgentLB MCP error (${resp.status}): ${detail}` },
      };
    }

    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code: -32700, message: 'Invalid JSON response from AgentLB MCP endpoint' },
      };
    }
  };
}

/**
 * Start a newline-delimited JSON-RPC 2.0 MCP server over stdio streams.
 * Never logs diagnostics to `output` (stdout); strictly emits JSON-RPC lines.
 *
 * @param {{
 *   input: NodeJS.ReadableStream,
 *   output: NodeJS.WritableStream,
 *   handler: (msg: any) => Promise<Record<string, any> | null>,
 * }} params
 */
export function startMcpStdioServer({ input, output, handler }) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let closed = false;
  let queue = Promise.resolve();

  /** @param {Record<string, any> | null} reply */
  const writeReply = (reply) => {
    if (!reply || closed) return;
    output.write(`${JSON.stringify(reply)}\n`);
  };

  /** @param {string} line */
  const processLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_MCP_BODY_BYTES) {
      writeReply({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'MCP message exceeds 64 KiB limit' },
      });
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeReply({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' },
      });
      return;
    }
    try {
      const reply = await handler(parsed);
      writeReply(reply);
    } catch (err) {
      writeReply({
        jsonrpc: '2.0',
        id: parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'id') ? parsed.id : null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : 'Internal MCP error',
        },
      });
    }
  };

  const onData = (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (Buffer.byteLength(buffer, 'utf8') > MAX_MCP_BODY_BYTES * 2 && !buffer.includes('\n')) {
      buffer = '';
      writeReply({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'MCP frame exceeds maximum size' },
      });
      return;
    }
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      queue = queue.then(() => processLine(line));
    }
  };

  const done = new Promise((resolve) => {
    const onEnd = () => {
      const tail = decoder.end();
      const remainder = (buffer + tail).trim();
      buffer = '';
      if (remainder) {
        queue = queue.then(() => processLine(remainder));
      }
      queue.finally(() => {
        closed = true;
        resolve();
      });
    };
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('close', onEnd);
  });

  return {
    done,
    close() {
      closed = true;
      input.off('data', onData);
    },
  };
}
