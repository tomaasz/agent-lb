// @ts-check
// Request body rewriting, OAuth model normalization, prompt summary, session ID,
// and SSE/JSON usage extraction helpers extracted from src/server.js (Phase 23, MOD-01).

import { sseFrameMayHaveUsage } from './stream-lifecycle.js';
import { createBodyEnvelope, rewriteEnvelopeForAccount } from './request-pipeline.js';
import { resolveMappedModel } from './provider.js';

const SESSION_ID_SHAPE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Extract a short 1-line text summary from user messages or prompt in a request body.
 *
 * @param {Record<string, any> | null | undefined} parsedBody
 * @returns {string | null}
 */
export function extractPromptSummary(parsedBody) {
  if (!parsedBody) return null;
  /** @param {string} text */
  const oneLine = (text) => {
    const t = text.trim().replace(/\s+/g, ' ');
    if (!t) return null;
    return t.length > 80 ? t.slice(0, 77) + '...' : t;
  };
  /** @param {any} content */
  const textOf = (content) => {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    let text = '';
    for (const part of content) {
      if (
        (part?.type === 'text' || part?.type === 'input_text') &&
        typeof part.text === 'string'
      ) {
        text += (text ? ' ' : '') + part.text;
      }
    }
    return text;
  };
  /** @param {any[]} items */
  const lastUser = (items) => {
    for (let i = items.length - 1; i >= 0; i--) {
      const m = items[i];
      if (m && m.role === 'user') {
        const summary = oneLine(textOf(m.content));
        if (summary) return summary;
      }
    }
    return null;
  };
  if (Array.isArray(parsedBody.messages)) {
    const s = lastUser(parsedBody.messages);
    if (s) return s;
  }
  if (Array.isArray(parsedBody.input)) {
    const s = lastUser(parsedBody.input);
    if (s) return s;
  } else if (typeof parsedBody.input === 'string') {
    const s = oneLine(parsedBody.input);
    if (s) return s;
  }
  if (typeof parsedBody.prompt === 'string') return oneLine(parsedBody.prompt);
  return null;
}

/**
 * The session id a request carries, or null when the header is absent or
 * malformed — a malformed one is treated as no session, not rejected.
 *
 * @param {Record<string, any>} headers
 * @returns {string | null}
 */
export function clientSessionId(headers) {
  const raw =
    headers['x-claude-code-session-id'] ||
    headers['x-session-id'] ||
    headers['session-id'];
  return typeof raw === 'string' && SESSION_ID_SHAPE.test(raw) ? raw : null;
}

/**
 * Parse token usage out of a single SSE frame and report incremental totals.
 *
 * @param {string} event
 * @param {number} accountIndex
 * @param {{ updateUsage: (idx: number, input: number, output: number) => void }} accountManager
 * @param {((inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheCreationTokens?: number) => void) | null} [onUsage]
 * @param {Record<string, any> | null} [merged]
 */
export function parseSSEUsage(
  event,
  accountIndex,
  accountManager,
  onUsage = null,
  merged = null,
) {
  if (!sseFrameMayHaveUsage(event)) return;
  const dataLine = event.split(/\r?\n/).find((l) => /^data:\s?/.test(l));
  if (!dataLine) return;

  try {
    const data = JSON.parse(dataLine.replace(/^data:\s?/, ''));
    if (data.type === 'message_start' && data.message?.usage) {
      const u = data.message.usage;
      accountManager.updateUsage(accountIndex, u.input_tokens, 0);
      onUsage?.(
        u.input_tokens || 0,
        0,
        u.cache_read_input_tokens || 0,
        u.cache_creation_input_tokens || 0,
      );
      if (merged) Object.assign(merged, u);
    } else if (data.type === 'message_delta' && data.usage) {
      accountManager.updateUsage(accountIndex, 0, data.usage.output_tokens);
      onUsage?.(0, data.usage.output_tokens || 0, 0, 0);
      if (merged) Object.assign(merged, data.usage);
    } else if (data.type === 'response.completed' && data.response?.usage) {
      const u = data.response.usage;
      const inTok = u.input_tokens || 0;
      const outTok = u.output_tokens || 0;
      const cacheRead = u.input_tokens_details?.cached_tokens || u.cache_read_input_tokens || 0;
      const cacheCreate = u.cache_creation_input_tokens || 0;
      accountManager.updateUsage(accountIndex, inTok, outTok);
      onUsage?.(inTok, outTok, cacheRead, cacheCreate);
      if (merged) Object.assign(merged, u);
    } else if (data.usage) {
      const inTok = data.usage.prompt_tokens ?? data.usage.input_tokens ?? 0;
      const outTok =
        data.usage.completion_tokens ?? data.usage.output_tokens ?? 0;
      const cacheRead =
        data.usage.prompt_tokens_details?.cached_tokens ??
        data.usage.input_tokens_details?.cached_tokens ??
        data.usage.cache_read_input_tokens ??
        0;
      const cacheCreate = data.usage.cache_creation_input_tokens ?? 0;
      if (inTok || outTok || cacheRead || cacheCreate) {
        accountManager.updateUsage(accountIndex, inTok, outTok);
        onUsage?.(inTok, outTok, cacheRead, cacheCreate);
        if (merged) Object.assign(merged, data.usage);
      }
    }
  } catch {
    // not valid JSON, skip
  }
}

/**
 * Extract usage from a non-streaming JSON response buffer.
 *
 * @param {Buffer} buffer
 * @param {number} accountIndex
 * @param {{ updateUsage: Function, recordTokenUsage: Function }} accountManager
 * @param {((inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheCreationTokens?: number) => void) | null} [onUsage]
 * @param {string | null} [sessionId]
 * @param {string | null} [model]
 * @param {Record<string, any>} [details]
 * @param {((usage: Record<string, any>) => void) | null} [onUsageRecord]
 */
export function extractUsageFromBody(
  buffer,
  accountIndex,
  accountManager,
  onUsage = null,
  sessionId = null,
  model = null,
  details = {},
  onUsageRecord = null,
) {
  try {
    const json = JSON.parse(buffer.toString());
    if (json.usage) {
      const inputTokens = json.usage.input_tokens ?? json.usage.prompt_tokens ?? 0;
      const outputTokens = json.usage.output_tokens ?? json.usage.completion_tokens ?? 0;
      const cacheReadTokens =
        json.usage.cache_read_input_tokens ??
        json.usage.prompt_tokens_details?.cached_tokens ??
        json.usage.input_tokens_details?.cached_tokens ??
        0;
      const cacheCreationTokens = json.usage.cache_creation_input_tokens ?? 0;
      accountManager.updateUsage(accountIndex, inputTokens, outputTokens);
      onUsage?.(inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens);
      onUsageRecord?.(json.usage);
      accountManager.recordTokenUsage(
        accountIndex,
        sessionId,
        model,
        json.usage,
        details,
      );
    }
  } catch {
    // not JSON or no usage
  }
}

/**
 * Automatically normalize model aliases for Anthropic Claude Code OAuth accounts.
 *
 * @param {Buffer} body
 * @returns {Buffer}
 */
export function normalizeAnthropicModelForOAuth(body) {
  try {
    const obj = JSON.parse(body.toString('utf8'));
    if (typeof obj.model === 'string') {
      const trimmed = obj.model.trim();
      let target = null;
      if (
        trimmed.startsWith('claude-3-7-sonnet') ||
        trimmed === 'claude-3-7'
      ) {
        target = 'claude-sonnet-5';
      } else if (
        trimmed.startsWith('claude-3-5-sonnet') ||
        trimmed === 'claude-3-sonnet-20240229' ||
        trimmed === 'claude-sonnet'
      ) {
        target = 'claude-sonnet-4-6';
      } else if (
        trimmed === 'claude-haiku-5.5' ||
        trimmed === 'claude-haiku-5-5'
      ) {
        target = 'claude-haiku-5-5';
      } else if (
        trimmed === 'claude-haiku-4-5' ||
        trimmed.startsWith('claude-3-5-haiku') ||
        trimmed.startsWith('claude-3-haiku') ||
        trimmed === 'claude-haiku'
      ) {
        target = 'claude-haiku-4-5-20251001';
      } else if (
        trimmed === 'claude-opus-5.5' ||
        trimmed === 'claude-opus-5-5'
      ) {
        target = 'claude-opus-5-5';
      } else if (
        trimmed === 'claude-sonnet-5.5' ||
        trimmed === 'claude-sonnet-5-5'
      ) {
        target = 'claude-sonnet-5-5';
      } else if (trimmed === 'claude-opus-4-5') {
        target = 'claude-opus-4-5-20251101';
      } else if (trimmed === 'claude-sonnet-4-5') {
        target = 'claude-sonnet-4-5-20250929';
      } else if (
        trimmed.startsWith('claude-3-opus') ||
        trimmed === 'claude-opus'
      ) {
        target = 'claude-opus-4-6';
      }
      if (target && target !== obj.model) {
        obj.model = target;
        return Buffer.from(JSON.stringify(obj), 'utf8');
      }
    }
  } catch {
    /* not JSON — pass through unchanged */
  }
  return body;
}

/**
 * Ensure the required Claude Code billing header is present in the system prompt
 * for Anthropic OAuth accounts.
 *
 * @param {Buffer} body
 * @returns {Buffer}
 */
export function ensureAnthropicBillingHeader(body) {
  try {
    const obj = JSON.parse(body.toString('utf8'));
    if (!Array.isArray(obj.messages)) return body;

    const billingText =
      'x-anthropic-billing-header: cc_version=2.1.280.80a; cc_entrypoint=sdk-cli;';

    if (typeof obj.system === 'string') {
      if (!obj.system.includes('x-anthropic-billing-header')) {
        obj.system = [
          { type: 'text', text: billingText },
          { type: 'text', text: obj.system },
        ];
        return Buffer.from(JSON.stringify(obj), 'utf8');
      }
      return body;
    }

    if (Array.isArray(obj.system)) {
      const hasBilling = obj.system.some(
        (b) =>
          b &&
          typeof b.text === 'string' &&
          b.text.includes('x-anthropic-billing-header'),
      );
      if (!hasBilling) {
        obj.system = [{ type: 'text', text: billingText }, ...obj.system];
        return Buffer.from(JSON.stringify(obj), 'utf8');
      }
      return body;
    }

    if (obj.system === undefined || obj.system === null) {
      obj.system = [{ type: 'text', text: billingText }];
      return Buffer.from(JSON.stringify(obj), 'utf8');
    }
  } catch {
    /* not JSON — pass through unchanged */
  }
  return body;
}

/**
 * Apply every request-body rewrite for the account about to serve it.
 *
 * @param {Buffer} body
 * @param {Record<string, any>} account
 * @param {string} url
 * @param {string} [contentType]
 * @returns {Buffer}
 */
export function rewriteRequestBody(body, account, url, contentType) {
  const envelope = createBodyEnvelope(body, contentType || 'application/json');
  return rewriteEnvelopeForAccount(envelope, account, url, contentType).body;
}

/**
 * Remove top-level fields from a JSON request body.
 *
 * @param {Buffer} body
 * @param {Iterable<string>} fields
 * @returns {Buffer}
 */
export function stripBodyFields(body, fields) {
  try {
    const obj = JSON.parse(body.toString('utf8'));
    let changed = false;
    for (const f of fields) {
      if (Object.prototype.hasOwnProperty.call(obj, f)) {
        delete obj[f];
        changed = true;
      }
    }
    if (changed) return Buffer.from(JSON.stringify(obj), 'utf8');
  } catch {
    /* not JSON — pass through unchanged */
  }
  return body;
}

/**
 * Rewrite the `model` field in a JSON request body using a per-account map.
 *
 * @param {Buffer} body
 * @param {Record<string, string>} modelMap
 * @returns {Buffer}
 */
export function rewriteModel(body, modelMap) {
  try {
    const obj = JSON.parse(body.toString('utf8'));
    if (typeof obj.model === 'string') {
      const mapped = resolveMappedModel(obj.model, modelMap);
      if (mapped !== obj.model) {
        obj.model = mapped;
        return Buffer.from(JSON.stringify(obj), 'utf8');
      }
    }
  } catch {
    /* not JSON — pass through unchanged */
  }
  return body;
}

/**
 * Automatically normalize model aliases for ChatGPT OAuth accounts.
 *
 * @param {Buffer} body
 * @returns {Buffer}
 */
export function normalizeCodexModelForOAuth(body) {
  try {
    const obj = JSON.parse(body.toString('utf8'));
    if (typeof obj.model === 'string') {
      const trimmed = obj.model.trim();
      if (trimmed === 'gpt-6') {
        obj.model = 'gpt-6-astra';
        return Buffer.from(JSON.stringify(obj), 'utf8');
      }
      if (trimmed === 'gpt-6.1') {
        obj.model = 'gpt-6.1-sol';
        return Buffer.from(JSON.stringify(obj), 'utf8');
      }
      if (
        trimmed === 'gpt-5.6' ||
        trimmed === 'gpt-5' ||
        trimmed === 'codex'
      ) {
        obj.model = 'gpt-5.6-sol';
        return Buffer.from(JSON.stringify(obj), 'utf8');
      }
      if (trimmed === 'codex-mini') {
        obj.model = 'gpt-5.6-terra';
        return Buffer.from(JSON.stringify(obj), 'utf8');
      }
    }
  } catch {
    /* not JSON — pass through unchanged */
  }
  return body;
}
