// @ts-check
// Phase 34+: OpenAI (/v1/chat/completions, /v1/responses) & Anthropic (/v1/messages)
// gateway adapter over AgentLB's multi-account Meta Muse fleet.
//
// Security & operational invariants:
// - Zero external runtime dependencies (pure Node.js ESM).
// - Enforces MuseVpnGuard egress check (direct or fail-closed US proxy/VPN) before every dispatch.
// - Enforces per-account RPM budget and payload byte cap.
// - Never overwrites an account's `defaultThreadId` (uses isolated fresh chat threads so API
//   traffic never collides with akta-trans Google Drive worker threads).
// - Supports both sync JSON and SSE streaming, plus optional prompt-based tool-call emulation.

import { randomBytes } from 'node:crypto';
import { MuseUsVpnUnavailableError, MUSE_US_VPN_ERROR_CODE } from './muse-vpn-guard.js';
import {
  MUSE_CODE_MODELS,
  resolveMuseCodeApiKey,
  executeMuseCodeApiCall,
} from './muse-code-oauth.js';

export const MUSE_OPENAI_MODELS = Object.freeze([
  Object.freeze({
    id: 'muse-spark',
    name: 'Meta Muse Spark',
    display_name: 'Meta Muse Spark',
    description: 'Meta Muse Spark routed across AgentLB Muse account pool (prefers native Muse Code OAuth API, falls back to Web Fleet)',
    provider: 'muse',
    context_window: 128000,
    max_tokens: 16384,
  }),
]);

/**
 * List Muse models exposed in `/v1/models` based on active fleet capabilities:
 * - Native Muse Code OAuth accounts unlock the full `api.meta.ai/v1` catalog
 *   (`muse-spark-1.3`, `muse-wonder-1.0`, `muse-spark-1.2`, `muse-spark-1.1`) + `muse-spark`.
 * - Web-only accounts unlock `muse-spark`.
 *
 * @param {Array<{ enabled?: boolean, hasSession?: boolean, hasMuseCodeAuth?: boolean }>} publicAccounts
 */
export function listAvailableMuseModels(publicAccounts) {
  const list = Array.isArray(publicAccounts) ? publicAccounts : [];
  const hasNativeOauth = list.some((a) => a && a.enabled !== false && a.hasMuseCodeAuth);
  const hasWebSession = list.some((a) => a && a.enabled !== false && a.hasSession);
  if (hasNativeOauth) {
    return [...MUSE_CODE_MODELS, ...MUSE_OPENAI_MODELS];
  }
  if (hasWebSession) {
    return [...MUSE_OPENAI_MODELS];
  }
  return [];
}

const MUSE_MODEL_RE = /^muse(?:[-_][a-z0-9._-]+)?$/i;

/**
 * Return true if the requested model ID targets the AgentLB Muse gateway.
 *
 * @param {any} model
 * @returns {boolean}
 */
export function isMuseModelName(model) {
  if (typeof model !== 'string') return false;
  const clean = model.trim();
  if (!clean) return false;
  return MUSE_MODEL_RE.test(clean);
}

/**
 * Extract plain text from an OpenAI/Anthropic content field (string or block array).
 *
 * @param {any} content
 * @returns {string}
 */
function extractTextContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.trim()) parts.push(item.trim());
    } else if (item && typeof item === 'object') {
      if (typeof item.text === 'string' && item.text.trim()) {
        parts.push(item.text.trim());
      } else if (item.type === 'tool_result') {
        const inner = extractTextContent(item.content);
        if (inner) parts.push(`[Tool result ${item.tool_use_id || ''}]: ${inner}`);
      } else if (item.type === 'tool_use') {
        parts.push(`[Called tool ${item.name || 'unknown'} with ${JSON.stringify(item.input || {})}]`);
      }
    }
  }
  return parts.join('\n').trim();
}

/**
 * Normalize OpenAI or Anthropic `tools` definitions into `{ name, description, parameters }`.
 *
 * @param {any} rawTools
 * @returns {Array<{ name: string, description: string, parameters: any }>}
 */
export function normalizeToolDefinitions(rawTools) {
  if (!Array.isArray(rawTools)) return [];
  const out = [];
  for (const t of rawTools) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'function' && t.function && typeof t.function.name === 'string') {
      out.push({
        name: t.function.name.trim(),
        description: String(t.function.description || '').trim().slice(0, 300),
        parameters: t.function.parameters || {},
      });
    } else if (typeof t.name === 'string' && t.name.trim()) {
      out.push({
        name: t.name.trim(),
        description: String(t.description || '').trim().slice(0, 300),
        parameters: t.input_schema || t.parameters || {},
      });
    }
  }
  return out.filter((t) => t.name.length > 0).slice(0, 32);
}

/**
 * Flatten `/v1/chat/completions`, `/v1/responses`, or `/v1/messages` payload into
 * a single clean prompt string for Muse, appending compact tool-call instructions
 * when `tools` are provided.
 *
 * @param {any} body
 * @returns {{ prompt: string, tools: Array<{ name: string, description: string, parameters: any }> }}
 */
export function buildMusePromptFromApiBody(body) {
  let safeBody = body;
  if (Buffer.isBuffer(safeBody)) {
    try { safeBody = JSON.parse(safeBody.toString('utf8')); } catch { safeBody = {}; }
  } else if (typeof safeBody === 'string') {
    try { safeBody = JSON.parse(safeBody); } catch { safeBody = {}; }
  }
  safeBody = safeBody && typeof safeBody === 'object' ? safeBody : {};
  const tools = normalizeToolDefinitions(safeBody.tools);
  const sections = [];

  // System / instructions
  const systemText = extractTextContent(safeBody.system) || extractTextContent(safeBody.instructions);
  if (systemText) {
    sections.push(`System instructions:\n${systemText}`);
  }

  // OpenAI / Anthropic `messages`
  if (Array.isArray(safeBody.messages) && safeBody.messages.length > 0) {
    const turns = [];
    for (const msg of safeBody.messages) {
      if (!msg || typeof msg !== 'object') continue;
      const role = String(msg.role || 'user').trim().toLowerCase();
      const text = extractTextContent(msg.content);
      if (role === 'system' || role === 'developer') {
        if (text) sections.unshift(`System instructions:\n${text}`);
        continue;
      }
      if (role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const calls = msg.tool_calls
          .map((c) => `${c?.function?.name || 'tool'}(${c?.function?.arguments || '{}'})`)
          .join(', ');
        turns.push(`Assistant: ${text ? `${text}\n` : ''}[Tool calls: ${calls}]`);
        continue;
      }
      if (role === 'tool') {
        turns.push(`Tool (${msg.name || msg.tool_call_id || 'result'}): ${text}`);
        continue;
      }
      if (text) {
        const label = role === 'assistant' ? 'Assistant' : 'User';
        turns.push(`${label}: ${text}`);
      }
    }
    if (turns.length === 1 && turns[0].startsWith('User: ') && sections.length === 0) {
      sections.push(turns[0].slice('User: '.length));
    } else if (turns.length > 0) {
      sections.push(turns.join('\n\n'));
    }
  } else if (safeBody.input !== undefined) {
    // OpenAI `/v1/responses` `input` (string or message array)
    if (typeof safeBody.input === 'string' && safeBody.input.trim()) {
      sections.push(safeBody.input.trim());
    } else if (Array.isArray(safeBody.input)) {
      const turns = [];
      for (const item of safeBody.input) {
        if (typeof item === 'string' && item.trim()) {
          turns.push(item.trim());
          continue;
        }
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'function_call_output') {
          turns.push(`Tool (${item.call_id || 'output'}): ${String(item.output || '').trim()}`);
          continue;
        }
        const role = String(item.role || 'user').trim().toLowerCase();
        const text = extractTextContent(item.content ?? item.text);
        if (text) {
          turns.push(role === 'assistant' ? `Assistant: ${text}` : `User: ${text}`);
        }
      }
      if (turns.length > 0) sections.push(turns.join('\n\n'));
    }
  }

  if (tools.length > 0) {
    const toolSpecs = tools
      .map((t) => `- ${t.name}: ${t.description || 'no description'} | schema=${JSON.stringify(t.parameters)}`)
      .join('\n');
    sections.push(
      [
        'Available tools (if you need to invoke a tool, respond ONLY with one or more fenced ```tool_call blocks containing valid JSON {"name":"<tool_name>","arguments":{...}}):',
        toolSpecs,
      ].join('\n'),
    );
  }

  return { prompt: sections.join('\n\n').trim(), tools };
}

/**
 * Parse emulated ```tool_call JSON blocks from Muse's text reply when tools were requested.
 *
 * @param {string} replyText
 * @param {Array<{ name: string }>} tools
 * @returns {{ text: string, toolCalls: Array<{ id: string, name: string, argumentsObj: any, argumentsJson: string }> }}
 */
export function parseEmulatedToolCalls(replyText, tools) {
  const safe = String(replyText || '');
  if (!Array.isArray(tools) || tools.length === 0 || !safe.includes('tool_call')) {
    return { text: safe.trim(), toolCalls: [] };
  }
  const allowedNames = new Set(tools.map((t) => t.name));
  const toolCalls = [];
  const blockRe = /```tool_call\s*([\s\S]*?)```/gi;
  let remaining = safe;
  let match;
  while ((match = blockRe.exec(safe)) !== null) {
    const rawJson = match[1].trim();
    try {
      const parsed = JSON.parse(rawJson);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item.name !== 'string' || !allowedNames.has(item.name)) continue;
        const argsObj = item.arguments && typeof item.arguments === 'object' ? item.arguments : {};
        toolCalls.push({
          id: `call_muse_${randomBytes(6).toString('hex')}`,
          name: item.name,
          argumentsObj: argsObj,
          argumentsJson: JSON.stringify(argsObj),
        });
      }
      remaining = remaining.replace(match[0], '').trim();
    } catch {
      // Ignore malformed JSON block and preserve text as-is
    }
  }
  return { text: remaining.trim(), toolCalls };
}

/** @param {string} str */
function estimateTokens(str) {
  const len = String(str || '').length;
  return len > 0 ? Math.max(1, Math.ceil(len / 4)) : 0;
}

/**
 * Handle an OpenAI `/v1/chat/completions`, `/v1/responses`, or Anthropic `/v1/messages`
 * request targeting a Muse model.
 *
 * @param {any} req
 * @param {any} res
 * @param {{
 *   body: any,
 *   model: string,
 *   pathname: string,
 *   getMuseConfig: () => any,
 *   getMuseStore: () => any,
 *   getMuseVpnGuard: () => any,
 *   getMuseTransport: () => any,
 *   rpmLimiter?: { checkAndRecord: (key: string, rpm: number) => { allowed: boolean, retryAfterSec: number } },
 *   fetchImpl?: typeof fetch,
 *   onComplete?: (meta: any) => void,
 * }} opts
 */
export async function handleMuseOpenAiRequest(req, res, {
  body,
  model,
  pathname,
  getMuseConfig,
  getMuseStore,
  getMuseVpnGuard,
  getMuseTransport,
  rpmLimiter = null,
  fetchImpl = fetch,
  onComplete = null,
}) {
  const startedAt = Date.now();
  const cfg = getMuseConfig();
  const store = getMuseStore();
  const vpnGuard = getMuseVpnGuard();
  const transport = getMuseTransport();
  let parsedBody = body;
  if (Buffer.isBuffer(parsedBody)) {
    try { parsedBody = JSON.parse(parsedBody.toString('utf8')); } catch { parsedBody = {}; }
  } else if (typeof parsedBody === 'string') {
    try { parsedBody = JSON.parse(parsedBody); } catch { parsedBody = {}; }
  }
  parsedBody = parsedBody && typeof parsedBody === 'object' ? parsedBody : {};
  const requestedModel = String(model || parsedBody.model || 'muse-spark').trim() || 'muse-spark';
  const stream = Boolean(parsedBody?.stream);
  const apiFormat = pathname === '/v1/messages'
    ? 'anthropic'
    : (pathname === '/v1/responses' ? 'responses' : 'chat');

  const sendError = (status, type, message, extraHeaders = null) => {
    const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
    res.writeHead(status, headers);
    const payload = apiFormat === 'anthropic'
      ? { type: 'error', error: { type, message } }
      : { error: { type, message, code: type } };
    res.end(JSON.stringify(payload));
    onComplete?.({
      status,
      requestedModel,
      finalModel: requestedModel,
      accountName: null,
      durationMs: Date.now() - startedAt,
      inputTokens: 0,
      outputTokens: 0,
      failoverCount: 0,
      failoverReason: type,
      attempts: [],
    });
  };

  if (!cfg?.enabled || !store || !vpnGuard || !transport) {
    sendError(503, 'service_unavailable', 'Muse provider is not enabled or initialized on this AgentLB server');
    return;
  }

  const explicitHeader = typeof req.headers?.['x-muse-account'] === 'string'
    ? req.headers['x-muse-account'].trim().toLowerCase()
    : '';

  // Fast Path: Native Meta Muse Code OAuth API (`https://api.meta.ai/v1`)
  // Automatically used when explicit account has `museCodeAuth` OR when any healthy
  // account in the pool has `museCodeAuth`. Supports native streaming SSE, native tools,
  // vision, 1M context, 1x automatic key re-mint on 401, and multi-account failover.
  const hasNativeInput = (Array.isArray(parsedBody.messages) && parsedBody.messages.length > 0)
    || (typeof parsedBody.input === 'string' && parsedBody.input.trim().length > 0)
    || (Array.isArray(parsedBody.input) && parsedBody.input.length > 0);
  let explicitForNative = null;
  if (explicitHeader) {
    try {
      explicitForNative = store.getInternalAccount(explicitHeader);
    } catch (err) {
      sendError(400, 'invalid_request_error', err?.message || 'Invalid X-Muse-Account header');
      return;
    }
  }
  const shouldTryNativeOauth = explicitHeader
    ? Boolean(explicitForNative && explicitForNative.enabled && (explicitForNative.museCodeAuth?.accessToken || explicitForNative.museCodeAuth?.apiKey))
    : Boolean(typeof store.selectHealthyMuseCodeAccount === 'function' && store.selectHealthyMuseCodeAccount());

  if (shouldTryNativeOauth) {
    if (!hasNativeInput) {
      sendError(400, 'invalid_request_error', 'Request must include a non-empty message/input prompt');
      return;
    }
    const nativeAttempts = [];
    const nativeExcluded = new Set();
    const maxNativeAttempts = explicitHeader ? 1 : 2;
    let lastStatus = 502;
    let lastCode = 'muse_code_api_error';
    let lastMsg = 'Muse Code API dispatch failed';

    for (let i = 0; i < maxNativeAttempts; i++) {
      let targetName = null;
      if (explicitHeader) {
        targetName = explicitForNative.name;
      } else {
        const picked = store.selectHealthyMuseCodeAccount({ excludeNames: [...nativeExcluded] });
        if (!picked) break;
        targetName = picked.name;
      }
      nativeExcluded.add(targetName);

      if (rpmLimiter) {
        const rpmLimit = Math.max(Number(cfg?.rateLimitPerAccountRpm) || 6, 30);
        const rpm = rpmLimiter.checkAndRecord(`muse-code:${targetName}`, rpmLimit);
        if (!rpm.allowed) {
          lastStatus = 429;
          lastCode = 'rate_limit_error';
          lastMsg = `Muse account "${targetName}" rate limited (retry after ${rpm.retryAfterSec}s)`;
          nativeAttempts.push({ account: targetName, provider: 'muse', status: 429, reason: 'rate_limited', durationMs: 0 });
          if (explicitHeader) {
            sendError(429, 'rate_limit_error', lastMsg, { 'Retry-After': String(rpm.retryAfterSec) });
            return;
          }
          continue;
        }
      }

      const attemptStart = Date.now();
      store.beginInflight(targetName);
      try {
        let keyRes = await resolveMuseCodeApiKey({
          accountName: targetName,
          store,
          forceRefresh: false,
          fetchImpl,
        });
        if (!keyRes.ok) {
          const dur = Date.now() - attemptStart;
          lastStatus = keyRes.authExpired ? 409 : 502;
          lastCode = keyRes.authExpired ? 'muse_login_required' : 'muse_code_key_error';
          lastMsg = keyRes.error || 'Muse Code OAuth key unavailable';
          nativeAttempts.push({ account: targetName, provider: 'muse', status: lastStatus, reason: lastCode, durationMs: dur });
          continue;
        }

        let callRes = await executeMuseCodeApiCall({
          apiFormat,
          requestedModel,
          parsedBody,
          stream,
          apiKey: keyRes.apiKey,
          accountName: targetName,
          res,
          fetchImpl,
          timeoutMs: cfg?.sendTimeoutMs || 120_000,
        });

        // Single automatic key re-mint retry on upstream 401 when using a cached key
        if (!callRes.ok && callRes.authError && !keyRes.minted && !res.headersSent) {
          const remint = await resolveMuseCodeApiKey({
            accountName: targetName,
            store,
            forceRefresh: true,
            fetchImpl,
          });
          if (remint.ok) {
            keyRes = remint;
            callRes = await executeMuseCodeApiCall({
              apiFormat,
              requestedModel,
              parsedBody,
              stream,
              apiKey: remint.apiKey,
              accountName: targetName,
              res,
              fetchImpl,
              timeoutMs: cfg?.sendTimeoutMs || 120_000,
            });
          }
        }

        const dur = Date.now() - attemptStart;
        if (callRes.ok) {
          await store.recordSendOutcome(targetName, {
            ok: true,
            reply: callRes.replyText || null,
            threadId: null,
          });
          nativeAttempts.push({ account: targetName, provider: 'muse', status: 200, reason: 'ok', durationMs: dur });
          onComplete?.({
            status: 200,
            requestedModel,
            finalModel: callRes.upstreamModel || requestedModel,
            accountName: targetName,
            durationMs: Date.now() - startedAt,
            inputTokens: callRes.inputTokens || 0,
            outputTokens: callRes.outputTokens || 0,
            failoverCount: Math.max(0, nativeAttempts.length - 1),
            failoverReason: nativeAttempts.length > 1 ? nativeAttempts[0]?.reason || null : null,
            attempts: nativeAttempts,
          });
          return;
        }

        if (callRes.rateLimited) {
          await store.reportTokenLimit(targetName, {
            resetAt: callRes.resetAt || null,
            reason: callRes.error || 'muse_code_rate_limited',
          }).catch(() => {});
        } else {
          await store.recordSendOutcome(targetName, {
            ok: false,
            error: callRes.error || `muse_code_http_${callRes.status}`,
            threadId: null,
          }).catch(() => {});
        }
        lastStatus = callRes.status || 502;
        lastCode = callRes.rateLimited ? 'muse_token_limited' : (callRes.authError ? 'muse_login_required' : 'muse_code_api_error');
        lastMsg = callRes.error || `Muse Code API HTTP ${lastStatus}`;
        nativeAttempts.push({ account: targetName, provider: 'muse', status: lastStatus, reason: lastCode, durationMs: dur });
        if (res.headersSent) {
          onComplete?.({
            status: lastStatus,
            requestedModel,
            finalModel: requestedModel,
            accountName: targetName,
            durationMs: Date.now() - startedAt,
            inputTokens: 0,
            outputTokens: 0,
            failoverCount: Math.max(0, nativeAttempts.length - 1),
            failoverReason: lastCode,
            attempts: nativeAttempts,
          });
          return;
        }
      } finally {
        store.endInflight(targetName);
      }
    }

    sendError(lastStatus, lastCode, lastMsg);
    return;
  }

  const { prompt, tools } = buildMusePromptFromApiBody(parsedBody);
  if (!prompt) {
    sendError(400, 'invalid_request_error', 'Request must include a non-empty message/input prompt');
    return;
  }
  const maxPromptBytes = Number(cfg?.maxPromptBytes) || 64 * 1024;
  if (Buffer.byteLength(prompt, 'utf8') > maxPromptBytes) {
    sendError(413, 'invalid_request_error', `Prompt exceeds Muse maximum size (${maxPromptBytes} bytes)`);
    return;
  }

  const vpnMap = await vpnGuard.probeAllRegions();
  const anyHealthyRegion = Object.values(vpnMap).some((r) => r && r.ok && (r.mode === 'direct' || r.country === (r.requiredCountry || 'US')));
  if (!anyHealthyRegion) {
    sendError(503, MUSE_US_VPN_ERROR_CODE, 'No healthy Muse egress region available');
    return;
  }

  const attempts = [];
  const excluded = new Set();
  const maxAttempts = explicitHeader ? 1 : 2;
  let lastErrorStatus = 502;
  let lastErrorCode = 'muse_send_failed';
  let lastErrorMessage = 'Muse dispatch failed';
  let chosenResult = null;
  let chosenAccountName = null;

  for (let attemptIdx = 0; attemptIdx < maxAttempts; attemptIdx++) {
    let targetName = null;
    if (explicitHeader) {
      const explicitInternal = store.getInternalAccount(explicitHeader);
      if (!explicitInternal) {
        sendError(404, 'invalid_request_error', `Muse account "${explicitHeader}" not found`);
        return;
      }
      if (!explicitInternal.enabled) {
        sendError(409, 'muse_account_disabled', `Muse account "${explicitHeader}" is disabled`);
        return;
      }
      if (!explicitInternal.sessionBlob) {
        sendError(409, 'muse_login_required', `Muse account "${explicitHeader}" requires guided login`);
        return;
      }
      targetName = explicitInternal.name;
    } else {
      const candidates = store
        .listPublic({ vpnStatusByRegion: vpnMap })
        .filter((a) => !excluded.has(a.name) && a.enabled && a.hasSession && a.state === 'healthy');
      if (candidates.length === 0) break;
      const picked = store.selectHealthyAccount({
        vpnStatusByRegion: vpnMap,
        excludeNames: [...excluded],
      }) || candidates[0];
      targetName = picked.name;
    }

    excluded.add(targetName);
    const internal = store.getInternalAccount(targetName);
    if (!internal || !internal.sessionBlob) continue;

    if (rpmLimiter) {
      const rpmLimit = Number(cfg?.rateLimitPerAccountRpm) || 6;
      const rpm = rpmLimiter.checkAndRecord(`muse:${targetName}`, rpmLimit);
      if (!rpm.allowed) {
        lastErrorStatus = 429;
        lastErrorCode = 'muse_rate_limited';
        lastErrorMessage = `Muse account "${targetName}" rate limited (retry after ${rpm.retryAfterSec}s)`;
        attempts.push({ account: targetName, provider: 'muse', status: 429, reason: 'rate_limited', durationMs: 0 });
        if (explicitHeader) {
          sendError(429, 'rate_limit_error', lastErrorMessage, { 'Retry-After': String(rpm.retryAfterSec) });
          return;
        }
        continue;
      }
    }

    const attemptStart = Date.now();
    store.beginInflight(targetName);
    try {
      const result = await transport.sendMessage({
        account: internal,
        sessionBlob: internal.sessionBlob,
        prompt,
        threadId: null,
        newThread: true,
        timeoutMs: cfg?.sendTimeoutMs || 120_000,
        replyWaitMs: Math.max(Number(cfg?.replyWaitMs) || 12_000, 20_000),
      });
      // Do not overwrite akta-trans defaultThreadId with transient OpenAI gateway threads
      await store.recordSendOutcome(targetName, { ...result, threadId: null });

      const dur = Date.now() - attemptStart;
      if (result.ok) {
        attempts.push({ account: targetName, provider: 'muse', status: 200, reason: 'ok', durationMs: dur });
        chosenResult = result;
        chosenAccountName = targetName;
        break;
      }
      lastErrorStatus = result.loginRequired ? 409 : (result.tokenLimited ? 429 : (result.status || 502));
      lastErrorCode = result.loginRequired
        ? 'muse_login_required'
        : (result.tokenLimited ? 'muse_token_limited' : (result.error || 'muse_send_failed'));
      lastErrorMessage = result.tokenLimitReason || result.error || `Muse account "${targetName}" failed`;
      attempts.push({ account: targetName, provider: 'muse', status: lastErrorStatus, reason: lastErrorCode, durationMs: dur });
    } catch (err) {
      const dur = Date.now() - attemptStart;
      if (err instanceof MuseUsVpnUnavailableError) {
        lastErrorStatus = 503;
        lastErrorCode = MUSE_US_VPN_ERROR_CODE;
        lastErrorMessage = err.message;
      } else {
        lastErrorStatus = 502;
        lastErrorCode = 'muse_bridge_error';
        lastErrorMessage = err?.message || 'Muse bridge unreachable';
      }
      attempts.push({ account: targetName, provider: 'muse', status: lastErrorStatus, reason: lastErrorCode, durationMs: dur });
    } finally {
      store.endInflight(targetName);
    }
  }

  if (!chosenResult || !chosenAccountName) {
    if (attempts.length === 0) {
      sendError(503, 'muse_pool_exhausted', 'No healthy Muse accounts available in pool');
      return;
    }
    sendError(lastErrorStatus, lastErrorCode, lastErrorMessage);
    return;
  }

  const rawReply = typeof chosenResult.reply === 'string' && chosenResult.reply.trim()
    ? chosenResult.reply.trim()
    : (typeof chosenResult.replyText === 'string' && chosenResult.replyText !== 'dispatched' ? chosenResult.replyText.trim() : '');
  const { text: cleanText, toolCalls } = parseEmulatedToolCalls(rawReply, tools);
  const inputTokens = estimateTokens(prompt);
  const outputTokens = estimateTokens(rawReply);
  const durationMs = Date.now() - startedAt;
  const createdSec = Math.floor(Date.now() / 1000);
  const idSuffix = randomBytes(12).toString('hex');

  if (apiFormat === 'anthropic') {
    const msgId = `msg_muse_${idSuffix}`;
    const contentBlocks = [];
    if (cleanText) contentBlocks.push({ type: 'text', text: cleanText });
    for (const tc of toolCalls) {
      contentBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.argumentsObj });
    }
    if (contentBlocks.length === 0) contentBlocks.push({ type: 'text', text: '' });
    const stopReason = toolCalls.length > 0 ? 'tool_use' : 'end_turn';

    if (stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Muse-Account': chosenAccountName,
        'X-Muse-Transport': 'browser-bridge',
      });
      res.write(`event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model: requestedModel,
          content: [],
          stop_reason: null,
          usage: { input_tokens: inputTokens, output_tokens: 0 },
        },
      })}\n\n`);
      contentBlocks.forEach((block, index) => {
        if (block.type === 'text') {
          res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })}\n\n`);
          if (block.text) {
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } })}\n\n`);
          }
          res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index })}\n\n`);
        } else {
          res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })}\n\n`);
          res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index })}\n\n`);
        }
      });
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens } })}\n\n`);
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Muse-Account': chosenAccountName, 'X-Muse-Transport': 'browser-bridge' });
      res.end(JSON.stringify({
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: requestedModel,
        content: contentBlocks,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      }));
    }
  } else if (apiFormat === 'responses') {
    const respId = `resp_muse_${idSuffix}`;
    const itemId = `msg_muse_${idSuffix}`;
    const outputItems = [];
    if (cleanText || toolCalls.length === 0) {
      outputItems.push({
        id: itemId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: cleanText, annotations: [] }],
      });
    }
    for (const tc of toolCalls) {
      outputItems.push({
        id: `fc_${tc.id}`,
        type: 'function_call',
        status: 'completed',
        call_id: tc.id,
        name: tc.name,
        arguments: tc.argumentsJson,
      });
    }
    const responseObj = {
      id: respId,
      object: 'response',
      created_at: createdSec,
      status: 'completed',
      model: requestedModel,
      output: outputItems,
      output_text: cleanText,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
    };

    if (stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Muse-Account': chosenAccountName,
        'X-Muse-Transport': 'browser-bridge',
      });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { ...responseObj, status: 'in_progress', output: [] } })}\n\n`);
      if (cleanText) {
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: cleanText })}\n\n`);
        res.write(`event: response.output_text.done\ndata: ${JSON.stringify({ type: 'response.output_text.done', item_id: itemId, output_index: 0, content_index: 0, text: cleanText })}\n\n`);
      }
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: responseObj })}\n\n`);
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Muse-Account': chosenAccountName, 'X-Muse-Transport': 'browser-bridge' });
      res.end(JSON.stringify(responseObj));
    }
  } else {
    // OpenAI `/v1/chat/completions`
    const chatId = `chatcmpl-muse-${idSuffix}`;
    const finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';
    const openaiToolCalls = toolCalls.map((tc, index) => ({
      id: tc.id,
      index,
      type: 'function',
      function: { name: tc.name, arguments: tc.argumentsJson },
    }));

    if (stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Muse-Account': chosenAccountName,
        'X-Muse-Transport': 'browser-bridge',
      });
      const firstDelta = { role: 'assistant', ...(cleanText ? { content: cleanText } : { content: null }) };
      if (openaiToolCalls.length > 0) firstDelta.tool_calls = openaiToolCalls;
      res.write(`data: ${JSON.stringify({
        id: chatId,
        object: 'chat.completion.chunk',
        created: createdSec,
        model: requestedModel,
        choices: [{ index: 0, delta: firstDelta, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: chatId,
        object: 'chat.completion.chunk',
        created: createdSec,
        model: requestedModel,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      const messageObj = {
        role: 'assistant',
        content: cleanText || (openaiToolCalls.length > 0 ? null : ''),
        ...(openaiToolCalls.length > 0 ? { tool_calls: openaiToolCalls } : {}),
      };
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Muse-Account': chosenAccountName, 'X-Muse-Transport': 'browser-bridge' });
      res.end(JSON.stringify({
        id: chatId,
        object: 'chat.completion',
        created: createdSec,
        model: requestedModel,
        choices: [{ index: 0, message: messageObj, finish_reason: finishReason }],
        usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
      }));
    }
  }

  onComplete?.({
    status: 200,
    requestedModel,
    finalModel: requestedModel,
    accountName: chosenAccountName,
    durationMs,
    inputTokens,
    outputTokens,
    failoverCount: Math.max(0, attempts.length - 1),
    failoverReason: attempts.length > 1 ? attempts[0]?.reason || null : null,
    attempts,
  });
}
