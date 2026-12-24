// Single-parse copy-on-write (CoW) request body pipeline.
//
// Parses a JSON request body ONCE at ingress into an immutable BodyEnvelope,
// then runs all per-account rewrites (capacity fallback, context-drop, tool-pair
// sanitization, account_uuid patching, cache_control subfield stripping,
// modelMap rewriting, Codex/Anthropic OAuth model normalization, Anthropic
// billing header injection, and top-level stripRequestFields) in a single pass
// with at most ONE JSON.stringify().
//
// Invariants:
// - envelope.parsed and every nested object/array reachable from it are NEVER
//   mutated, so failover retries onto subsequent accounts cannot suffer cross-
//   account payload contamination.
// - When no rewrite step modifies the payload (dirty === false), the original
//   envelope.raw Buffer reference is returned unchanged (zero copies / zero
//   serialization).

import { providerOf, resolveMappedModel, rewritesBody } from './provider.js';
import { cacheControlSubfieldsToStrip } from './cache-control-sanitize.js';
import {
  DEFAULT_CONTEXT_DROP_OPTIONS,
  isLikelyRawLog,
  synthesizeAndTruncateLog,
} from './context-drop-sanitize.js';

const MESSAGES_PATH = '/v1/messages';
const ANTHROPIC_BILLING_HEADER =
  'x-anthropic-billing-header: cc_version=2.1.280.80a; cc_entrypoint=sdk-cli;';
const ACCOUNT_UUID_JSON_MARKER = 'account_uuid":"';
const ACCOUNT_UUID_KV_RE =
  /(account_uuid(?:"\s*:\s*"|\s*[:=]\s*"?))([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isMessagesRequest(url, contentType) {
  if (typeof url !== 'string' || !url.includes(MESSAGES_PATH)) return false;
  if (contentType && !/json/i.test(String(contentType))) return false;
  return true;
}

function normalizeRawBuffer(rawBuffer) {
  if (Buffer.isBuffer(rawBuffer)) return rawBuffer;
  if (rawBuffer instanceof Uint8Array) {
    return Buffer.from(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength);
  }
  if (typeof rawBuffer === 'string') return Buffer.from(rawBuffer, 'utf8');
  return Buffer.alloc(0);
}

function firstNonWhitespaceByte(buf) {
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return b;
  }
  return -1;
}

/**
 * Extract the advisor sub-inference model from a parsed JSON request object,
 * matching AdvisorModelFinder rules in src/model.js without scanning raw bytes.
 *
 * @param {object} obj
 * @returns {string | null}
 */
export function extractAdvisorModelFromObject(obj) {
  if (!isPlainObject(obj) || !Array.isArray(obj.tools)) return null;
  for (const tool of obj.tools) {
    if (
      isPlainObject(tool) &&
      typeof tool.type === 'string' &&
      /^advisor/i.test(tool.type) &&
      typeof tool.model === 'string' &&
      tool.model.length > 0
    ) {
      return tool.model;
    }
  }
  return null;
}

/**
 * Parse a raw request body ONCE into an immutable BodyEnvelope.
 *
 * @param {Buffer | Uint8Array | string | null | undefined} rawBuffer
 * @param {string} [contentType='']
 * @returns {{ raw: Buffer, parsed: object | null, isJson: boolean, model: string | null, advisorModel: string | null, stream: boolean | null }}
 */
export function createBodyEnvelope(rawBuffer, contentType = '') {
  const raw = normalizeRawBuffer(rawBuffer);
  if (raw.length === 0) {
    return { raw, parsed: null, isJson: false, model: null, advisorModel: null, stream: null };
  }
  if (contentType && !/json/i.test(String(contentType))) {
    return { raw, parsed: null, isJson: false, model: null, advisorModel: null, stream: null };
  }
  if (firstNonWhitespaceByte(raw) !== 0x7b) {
    return { raw, parsed: null, isJson: false, model: null, advisorModel: null, stream: null };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return { raw, parsed: null, isJson: false, model: null, advisorModel: null, stream: null };
  }
  if (!isPlainObject(parsed)) {
    return { raw, parsed: null, isJson: false, model: null, advisorModel: null, stream: null };
  }

  return {
    raw,
    parsed,
    isJson: true,
    model: typeof parsed.model === 'string' ? parsed.model : null,
    advisorModel: extractAdvisorModelFromObject(parsed),
    stream: typeof parsed.stream === 'boolean' ? parsed.stream : null,
  };
}

/**
 * Normalize model aliases for Anthropic Claude Code OAuth accounts.
 * Exact behavioral parity with normalizeAnthropicModelForOAuth in src/server.js.
 */
export function normalizeAnthropicModelId(model) {
  if (typeof model !== 'string') return model;
  const trimmed = model.trim();
  let target = null;
  if (trimmed.startsWith('claude-3-7-sonnet') || trimmed === 'claude-3-7') {
    target = 'claude-sonnet-5';
  } else if (
    trimmed.startsWith('claude-3-5-sonnet') ||
    trimmed === 'claude-3-sonnet-20240229' ||
    trimmed === 'claude-sonnet'
  ) {
    target = 'claude-sonnet-4-6';
  } else if (trimmed === 'claude-haiku-5.5' || trimmed === 'claude-haiku-5-5') {
    target = 'claude-haiku-5-5';
  } else if (
    trimmed === 'claude-haiku-4-5' ||
    trimmed.startsWith('claude-3-5-haiku') ||
    trimmed.startsWith('claude-3-haiku') ||
    trimmed === 'claude-haiku'
  ) {
    target = 'claude-haiku-4-5-20251001';
  } else if (trimmed === 'claude-opus-5.5' || trimmed === 'claude-opus-5-5') {
    target = 'claude-opus-5-5';
  } else if (trimmed === 'claude-sonnet-5.5' || trimmed === 'claude-sonnet-5-5') {
    target = 'claude-sonnet-5-5';
  } else if (trimmed === 'claude-opus-4-5') {
    target = 'claude-opus-4-5-20251101';
  } else if (trimmed === 'claude-sonnet-4-5') {
    target = 'claude-sonnet-4-5-20250929';
  } else if (trimmed.startsWith('claude-3-opus') || trimmed === 'claude-opus') {
    target = 'claude-opus-4-6';
  }
  return target && target !== model ? target : model;
}

/**
 * Normalize model aliases for ChatGPT Codex OAuth accounts.
 * Exact behavioral parity with normalizeCodexModelForOAuth in src/server.js.
 */
export function normalizeCodexModelId(model) {
  if (typeof model !== 'string') return model;
  const trimmed = model.trim();
  if (trimmed === 'gpt-6') return 'gpt-6-astra';
  if (trimmed === 'gpt-6.1') return 'gpt-6.1-sol';
  if (trimmed === 'gpt-5.6' || trimmed === 'gpt-5' || trimmed === 'codex') {
    return 'gpt-5.6-sol';
  }
  if (trimmed === 'codex-mini') return 'gpt-5.6-terra';
  return model;
}

/**
 * Replace the 36-char account_uuid inside metadata.user_id in O(userId.length)
 * without scanning the entire request body. Handles both JSON-stringified
 * `{"account_uuid":"..."}` and plain key-value forms.
 */
export function patchAccountUuidInUserId(userId, newUuid) {
  if (typeof userId !== 'string' || typeof newUuid !== 'string' || newUuid.length !== 36) {
    return userId;
  }

  const markerIdx = userId.indexOf(ACCOUNT_UUID_JSON_MARKER);
  if (markerIdx !== -1) {
    const start = markerIdx + ACCOUNT_UUID_JSON_MARKER.length;
    if (start + 36 <= userId.length) {
      const current = userId.slice(start, start + 36);
      if (!current.includes('"')) {
        if (current === newUuid) return userId;
        return userId.slice(0, start) + newUuid + userId.slice(start + 36);
      }
    }
  }

  const m = ACCOUNT_UUID_KV_RE.exec(userId);
  if (m) {
    if (m[2] === newUuid) return userId;
    const uuidStart = m.index + m[1].length;
    return userId.slice(0, uuidStart) + newUuid + userId.slice(uuidStart + 36);
  }

  return userId;
}

/**
 * Copy-on-write injection of the required Anthropic OAuth billing header into
 * `draft.system`. Never mutates `draft` or `draft.system`.
 *
 * @param {object} draft
 * @returns {{ draft: object, changed: boolean }}
 */
export function applyBillingHeaderCoW(draft) {
  if (!isPlainObject(draft) || !Array.isArray(draft.messages)) {
    return { draft, changed: false };
  }

  if (typeof draft.system === 'string') {
    if (!draft.system.includes('x-anthropic-billing-header')) {
      return {
        draft: {
          ...draft,
          system: [
            { type: 'text', text: ANTHROPIC_BILLING_HEADER },
            { type: 'text', text: draft.system },
          ],
        },
        changed: true,
      };
    }
    return { draft, changed: false };
  }

  if (Array.isArray(draft.system)) {
    const hasBilling = draft.system.some(
      (b) => b && typeof b.text === 'string' && b.text.includes('x-anthropic-billing-header'),
    );
    if (!hasBilling) {
      return {
        draft: {
          ...draft,
          system: [{ type: 'text', text: ANTHROPIC_BILLING_HEADER }, ...draft.system],
        },
        changed: true,
      };
    }
    return { draft, changed: false };
  }

  if (draft.system === undefined || draft.system === null) {
    return {
      draft: {
        ...draft,
        system: [{ type: 'text', text: ANTHROPIC_BILLING_HEADER }],
      },
      changed: true,
    };
  }

  return { draft, changed: false };
}

// --- Context Drop (CoW) ---

function shouldTruncateContext(text, roleOrType, options) {
  if (typeof text !== 'string') return false;
  const maxChars = options.maxLogChars ?? DEFAULT_CONTEXT_DROP_OPTIONS.maxLogChars;
  if (text.length <= maxChars) return false;

  if (roleOrType === 'tool_result' || roleOrType === 'tool' || roleOrType === 'function_call_output') {
    return true;
  }
  if (roleOrType === 'user') {
    if (options.truncateUserMessages === true) return true;
    return isLikelyRawLog(text);
  }
  return false;
}

function truncateIfNeeded(text, roleOrType, options) {
  if (!shouldTruncateContext(text, roleOrType, options)) return text;
  return synthesizeAndTruncateLog(text, options);
}

function applyContextDropCoW(draft, rawLength, _url, contentType, opts = {}) {
  const options = { ...DEFAULT_CONTEXT_DROP_OPTIONS, ...opts };
  if (options.enabled === false) return { draft, changed: false };
  if (contentType && !/json/i.test(String(contentType))) return { draft, changed: false };
  if (rawLength <= options.maxLogChars) return { draft, changed: false };

  let nextMessages = null;
  if (Array.isArray(draft.messages)) {
    for (let i = 0; i < draft.messages.length; i++) {
      const message = draft.messages[i];
      if (!isPlainObject(message)) continue;

      if (typeof message.content === 'string') {
        const truncated = truncateIfNeeded(message.content, message.role, options);
        if (truncated !== message.content) {
          if (!nextMessages) nextMessages = draft.messages.slice();
          nextMessages[i] = { ...message, content: truncated };
        }
      } else if (Array.isArray(message.content)) {
        let nextContent = null;
        for (let j = 0; j < message.content.length; j++) {
          const block = message.content[j];
          if (!isPlainObject(block)) continue;

          if (block.type === 'tool_result') {
            if (typeof block.content === 'string') {
              const truncated = truncateIfNeeded(block.content, 'tool_result', options);
              if (truncated !== block.content) {
                if (!nextContent) nextContent = message.content.slice();
                nextContent[j] = { ...block, content: truncated };
              }
            } else if (Array.isArray(block.content)) {
              let nextInner = null;
              for (let k = 0; k < block.content.length; k++) {
                const inner = block.content[k];
                if (inner && inner.type === 'text' && typeof inner.text === 'string') {
                  const truncated = truncateIfNeeded(inner.text, 'tool_result', options);
                  if (truncated !== inner.text) {
                    if (!nextInner) nextInner = block.content.slice();
                    nextInner[k] = { ...inner, text: truncated };
                  }
                }
              }
              if (nextInner) {
                if (!nextContent) nextContent = message.content.slice();
                nextContent[j] = { ...block, content: nextInner };
              }
            }
          } else if (block.type === 'text' && typeof block.text === 'string') {
            const truncated = truncateIfNeeded(block.text, message.role, options);
            if (truncated !== block.text) {
              if (!nextContent) nextContent = message.content.slice();
              nextContent[j] = { ...block, text: truncated };
            }
          }
        }
        if (nextContent) {
          if (!nextMessages) nextMessages = draft.messages.slice();
          nextMessages[i] = { ...message, content: nextContent };
        }
      }
    }
  }

  let nextInput = null;
  if (Array.isArray(draft.input)) {
    for (let i = 0; i < draft.input.length; i++) {
      const item = draft.input[i];
      if (!isPlainObject(item)) continue;

      if (item.type === 'function_call_output' && typeof item.output === 'string') {
        const truncated = truncateIfNeeded(item.output, 'function_call_output', options);
        if (truncated !== item.output) {
          if (!nextInput) nextInput = draft.input.slice();
          nextInput[i] = { ...item, output: truncated };
        }
      } else if (item.role === 'user') {
        if (typeof item.content === 'string') {
          const truncated = truncateIfNeeded(item.content, 'user', options);
          if (truncated !== item.content) {
            if (!nextInput) nextInput = draft.input.slice();
            nextInput[i] = { ...item, content: truncated };
          }
        } else if (Array.isArray(item.content)) {
          let nextParts = null;
          for (let j = 0; j < item.content.length; j++) {
            const part = item.content[j];
            if (part && part.type === 'text' && typeof part.text === 'string') {
              const truncated = truncateIfNeeded(part.text, 'user', options);
              if (truncated !== part.text) {
                if (!nextParts) nextParts = item.content.slice();
                nextParts[j] = { ...part, text: truncated };
              }
            }
          }
          if (nextParts) {
            if (!nextInput) nextInput = draft.input.slice();
            nextInput[i] = { ...item, content: nextParts };
          }
        }
      }
    }
  }

  if (!nextMessages && !nextInput) return { draft, changed: false };
  const out = { ...draft };
  if (nextMessages) out.messages = nextMessages;
  if (nextInput) out.input = nextInput;
  return { draft: out, changed: true };
}

// --- Tool Pair Sanitization (CoW) ---

function toolUseIds(msg) {
  const ids = new Set();
  if (msg && Array.isArray(msg.content)) {
    for (const b of msg.content) {
      if (b && typeof b === 'object' && b.type === 'tool_use' && typeof b.id === 'string') {
        ids.add(b.id);
      }
    }
  }
  return ids;
}

function toolResultIds(msg) {
  const ids = new Set();
  if (msg && Array.isArray(msg.content)) {
    for (const b of msg.content) {
      if (b && typeof b === 'object' && b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        ids.add(b.tool_use_id);
      }
    }
  }
  return ids;
}

function toBlocks(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return null;
}

function coalesceSameRole(messages) {
  const out = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (prev && msg && prev.role && prev.role === msg.role) {
      const a = toBlocks(prev.content);
      const b = toBlocks(msg.content);
      if (a && b) {
        out[out.length - 1] = { ...prev, content: [...a, ...b] };
        continue;
      }
    }
    out.push(msg);
  }
  return out;
}

function pruneOnceCoW(messages) {
  let changed = false;
  let updated = null;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || !Array.isArray(msg.content)) continue;

    let hasToolUse = false;
    let hasToolResult = false;
    for (const b of msg.content) {
      if (b && typeof b === 'object') {
        if (b.type === 'tool_use' && typeof b.id === 'string') hasToolUse = true;
        else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') hasToolResult = true;
      }
    }
    if (!hasToolUse && !hasToolResult) continue;

    const answeredByNext = hasToolUse ? toolResultIds(messages[i + 1]) : null;
    const groundedByPrev = hasToolResult ? toolUseIds(messages[i - 1]) : null;
    const kept = [];
    for (const b of msg.content) {
      if (b && typeof b === 'object') {
        if (b.type === 'tool_use' && typeof b.id === 'string' && !answeredByNext.has(b.id)) {
          changed = true;
          continue;
        }
        if (b.type === 'tool_result' && typeof b.tool_use_id === 'string' && !groundedByPrev.has(b.tool_use_id)) {
          changed = true;
          continue;
        }
      }
      kept.push(b);
    }
    if (kept.length !== msg.content.length) {
      if (!updated) updated = messages.slice();
      updated[i] = { ...msg, content: kept };
    }
  }

  const list = updated || messages;
  let droppedAny = false;
  const keptMsgs = [];
  for (const msg of list) {
    if (msg && Array.isArray(msg.content) && msg.content.length === 0) {
      changed = true;
      droppedAny = true;
      continue;
    }
    keptMsgs.push(msg);
  }

  if (!changed) return { messages, changed: false };
  const result = droppedAny ? coalesceSameRole(keptMsgs) : keptMsgs;
  return { messages: result, changed: true };
}

function applyToolPairsCoW(draft, url, contentType) {
  if (!isMessagesRequest(url, contentType)) return { draft, changed: false };
  if (!Array.isArray(draft.messages)) return { draft, changed: false };

  let current = draft.messages;
  let everChanged = false;
  for (let guard = 0; guard < 1000; guard++) {
    const { messages: next, changed } = pruneOnceCoW(current);
    current = next;
    if (!changed) break;
    everChanged = true;
  }
  if (!everChanged) return { draft, changed: false };
  return { draft: { ...draft, messages: current }, changed: true };
}

// --- Cache Control Sanitization (CoW) ---

function stripCacheControlOnCoW(holder, drop) {
  if (!isPlainObject(holder) || !isPlainObject(holder.cache_control)) return null;
  const cc = holder.cache_control;
  const keys = Object.keys(cc);
  let removed = 0;
  const nextCc = {};
  for (const k of keys) {
    if (drop.has(k)) {
      removed++;
    } else {
      nextCc[k] = cc[k];
    }
  }
  if (removed === 0 && keys.length > 0) return null;

  const nextHolder = { ...holder };
  if (Object.keys(nextCc).length === 0) {
    delete nextHolder.cache_control;
  } else {
    nextHolder.cache_control = nextCc;
  }
  return nextHolder;
}

function stripCacheControlArrayCoW(items, drop) {
  let nextItems = null;
  for (let i = 0; i < items.length; i++) {
    const stripped = stripCacheControlOnCoW(items[i], drop);
    if (stripped !== null) {
      if (!nextItems) nextItems = items.slice();
      nextItems[i] = stripped;
    }
  }
  return nextItems;
}

function applyCacheControlCoW(draft, url, contentType, subfieldsSet) {
  if (!subfieldsSet || subfieldsSet.size === 0) return { draft, changed: false };
  if (!isMessagesRequest(url, contentType)) return { draft, changed: false };

  // 1. Root draft.cache_control
  const rootStripped = stripCacheControlOnCoW(draft, subfieldsSet);
  // 2. system[] blocks
  const nextSystem = Array.isArray(draft.system)
    ? stripCacheControlArrayCoW(draft.system, subfieldsSet)
    : null;
  // 3. tools[] entries
  const nextTools = Array.isArray(draft.tools)
    ? stripCacheControlArrayCoW(draft.tools, subfieldsSet)
    : null;

  // 4 & 5. messages[].content[] and nested tool_result.content[]
  let nextMessages = null;
  if (Array.isArray(draft.messages)) {
    for (let i = 0; i < draft.messages.length; i++) {
      const message = draft.messages[i];
      if (!isPlainObject(message) || !Array.isArray(message.content)) continue;

      let nextContent = null;
      for (let j = 0; j < message.content.length; j++) {
        const block = message.content[j];
        let nextBlock = stripCacheControlOnCoW(block, subfieldsSet);

        if (isPlainObject(block) && block.type === 'tool_result' && Array.isArray(block.content)) {
          const nextInner = stripCacheControlArrayCoW(block.content, subfieldsSet);
          if (nextInner) {
            nextBlock = { ...(nextBlock || block), content: nextInner };
          }
        }

        if (nextBlock !== null) {
          if (!nextContent) nextContent = message.content.slice();
          nextContent[j] = nextBlock;
        }
      }

      if (nextContent) {
        if (!nextMessages) nextMessages = draft.messages.slice();
        nextMessages[i] = { ...message, content: nextContent };
      }
    }
  }

  if (!rootStripped && !nextSystem && !nextTools && !nextMessages) {
    return { draft, changed: false };
  }

  const out = rootStripped || { ...draft };
  if (nextSystem) out.system = nextSystem;
  if (nextTools) out.tools = nextTools;
  if (nextMessages) out.messages = nextMessages;
  return { draft: out, changed: true };
}

/**
 * Rewrite an immutable BodyEnvelope for a specific target account in a single
 * copy-on-write pass, running at most ONE JSON.stringify().
 *
 * @param {{ raw: Buffer, parsed: object | null, isJson: boolean, model: string | null }} envelope
 * @param {object} account
 * @param {string} url
 * @param {string} [contentType='']
 * @param {{ capacityFallbackModel?: string | null, preserveNativeModel?: boolean }} [opts]
 * @returns {{ body: Buffer, model: string | null, dirty: boolean }}
 */
export function rewriteEnvelopeForAccount(
  envelope,
  account,
  url,
  contentType = '',
  { capacityFallbackModel = null, preserveNativeModel = false } = {},
) {
  if (!envelope || !envelope.isJson || !envelope.parsed || !account) {
    return {
      body: envelope?.raw ?? Buffer.alloc(0),
      model: envelope?.model ?? null,
      dirty: false,
    };
  }

  let current = envelope.parsed;
  let ownDraft = false;
  let dirty = false;

  const ensureDraft = () => {
    if (!ownDraft) {
      current = { ...current };
      ownDraft = true;
    }
    return current;
  };

  // 0. Capacity fallback model override
  if (
    typeof capacityFallbackModel === 'string' &&
    capacityFallbackModel.length > 0 &&
    typeof current.model === 'string' &&
    current.model !== capacityFallbackModel
  ) {
    ensureDraft().model = capacityFallbackModel;
    dirty = true;
  }

  // 1. Context Drop (runs on all JSON request endpoints when enabled)
  if (account.contextDrop !== false) {
    const cdOpts =
      account.contextDrop && typeof account.contextDrop === 'object'
        ? account.contextDrop
        : {};
    const cd = applyContextDropCoW(
      current,
      envelope.raw.length,
      url,
      contentType,
      cdOpts,
    );
    if (cd.changed) {
      current = cd.draft;
      ownDraft = true;
      dirty = true;
    }
  }

  // 2. Anthropic-shaped body rewrites (tool-pair repair, account_uuid, cache_control)
  if (rewritesBody(account)) {
    const tp = applyToolPairsCoW(current, url, contentType);
    if (tp.changed) {
      current = tp.draft;
      ownDraft = true;
      dirty = true;
    }

    if (
      account.accountUuid &&
      isPlainObject(current.metadata) &&
      typeof current.metadata.user_id === 'string'
    ) {
      const patched = patchAccountUuidInUserId(current.metadata.user_id, account.accountUuid);
      if (patched !== current.metadata.user_id) {
        ensureDraft().metadata = { ...current.metadata, user_id: patched };
        dirty = true;
      }
    }

    const ccSubfields = cacheControlSubfieldsToStrip(account.stripRequestFields);
    if (ccSubfields.size > 0) {
      const cc = applyCacheControlCoW(current, url, contentType, ccSubfields);
      if (cc.changed) {
        current = cc.draft;
        ownDraft = true;
        dirty = true;
      }
    }
  }

  // 3. Per-account modelMap (exact key, glob pattern, or '*' fallback)
  if (
    account.modelMap &&
    typeof account.modelMap === 'object' &&
    typeof current.model === 'string'
  ) {
    const mapped = resolveMappedModel(current.model, account.modelMap, {
      skipBareWildcard: Boolean(preserveNativeModel),
    });
    if (mapped !== current.model) {
      ensureDraft().model = mapped;
      dirty = true;
    }
  }

  const provider = providerOf(account);

  // 4. Codex OAuth model alias normalization
  if (provider === 'codex' && account.type === 'oauth' && typeof current.model === 'string') {
    const normalized = normalizeCodexModelId(current.model);
    if (normalized !== current.model) {
      ensureDraft().model = normalized;
      dirty = true;
    }
  }

  // 5. Anthropic OAuth model normalization + billing header injection
  if (provider === 'anthropic' && account.type === 'oauth') {
    if (typeof current.model === 'string') {
      const normalized = normalizeAnthropicModelId(current.model);
      if (normalized !== current.model) {
        ensureDraft().model = normalized;
        dirty = true;
      }
    }
    const bh = applyBillingHeaderCoW(current);
    if (bh.changed) {
      current = bh.draft;
      ownDraft = true;
      dirty = true;
    }
  }

  // 6. Top-level stripRequestFields (non-dotted own keys)
  if (Array.isArray(account.stripRequestFields) && account.stripRequestFields.length > 0) {
    for (const f of account.stripRequestFields) {
      if (typeof f === 'string' && !f.includes('.') && Object.hasOwn(current, f)) {
        delete ensureDraft()[f];
        dirty = true;
      }
    }
  }

  if (!dirty) {
    return { body: envelope.raw, model: envelope.model, dirty: false };
  }

  const body = Buffer.from(JSON.stringify(current), 'utf8');
  return {
    body,
    model: typeof current.model === 'string' ? current.model : null,
    dirty: true,
  };
}
