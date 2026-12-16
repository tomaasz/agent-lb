// Cross-Provider Protocol Translator (Claude / Anthropic <-> OpenAI / Codex).
//
// Converts between Anthropic (/v1/messages) and OpenAI (/v1/chat/completions)
// wire protocols for both request bodies and responses (streaming SSE & JSON).
// Enables seamless failover when all accounts of one provider are exhausted.

import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { sanitizeToolPairs } from './tool-pair-sanitize.js';

export const DEFAULT_FALLBACK_OPENAI_MODEL = 'gpt-4o';
export const DEFAULT_FALLBACK_ANTHROPIC_MODEL = 'claude-3-5-sonnet-20241022';

const MODEL_CAPACITY_FALLBACKS = {
  'gpt-6.2-sol': 'gpt-6.1-sol',
  'gpt-6.1-sol': 'gpt-6-sol',
  'gpt-6-sol': 'gpt-5.6-sol',
  'gpt-6.2-terra': 'gpt-6.1-terra',
  'gpt-6.1-terra': 'gpt-6-terra',
  'gpt-6-terra': 'gpt-5.6-terra',
  'gpt-6.2-luna': 'gpt-6-luna',
  'gpt-6-luna': 'gpt-5.6-luna',
  'gpt-6.2-astra': 'gpt-6-astra',
};

export function nextLowerCapacityModel(model) {
  if (typeof model !== 'string') return null;
  return MODEL_CAPACITY_FALLBACKS[model.trim().toLowerCase()] || null;
}

export const DEFAULT_CAPACITY_COOLDOWN_MS = 90_000;

/**
 * Short-lived per-model capacity cooldown cache.
 * When upstream reports "Selected model is at capacity" (even mid-stream after
 * headers were committed), recording the congested model lets immediate client
 * retries ("Reconnecting... 1/5") skip straight to the next lower model in the
 * same branch for the TTL window.
 */
export class ModelCapacityCooldown {
  constructor({ ttlMs = DEFAULT_CAPACITY_COOLDOWN_MS, maxEntries = 64 } = {}) {
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_CAPACITY_COOLDOWN_MS;
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? maxEntries : 64;
    this._entries = new Map();
  }

  record(model, now = Date.now(), ttlMs = this.ttlMs) {
    if (typeof model !== 'string' || !model.trim()) return null;
    const key = model.trim().toLowerCase();
    const fallback = nextLowerCapacityModel(key);
    if (!fallback) return null;
    if (this._entries.has(key)) this._entries.delete(key);
    this._entries.set(key, { fallback, until: now + Math.max(1, Number(ttlMs) || this.ttlMs) });
    if (this._entries.size > this.maxEntries) {
      for (const [k, entry] of this._entries) {
        if (entry.until <= now || this._entries.size > this.maxEntries) {
          this._entries.delete(k);
        }
        if (this._entries.size <= this.maxEntries) break;
      }
    }
    return fallback;
  }

  resolve(model, now = Date.now()) {
    if (typeof model !== 'string' || !model.trim()) return null;
    let cur = model.trim().toLowerCase();
    let resolved = null;
    const seen = new Set();
    for (let hops = 0; hops < 4; hops++) {
      if (seen.has(cur)) break;
      seen.add(cur);
      const entry = this._entries.get(cur);
      if (!entry) break;
      if (entry.until <= now) {
        this._entries.delete(cur);
        break;
      }
      resolved = entry.fallback;
      cur = entry.fallback;
    }
    return resolved;
  }

  clear() {
    this._entries.clear();
  }
}

/**
 * Model mapping fallback from Claude to OpenAI and vice-versa.
 */
export const MODEL_FALLBACK_MAP = {
  // Claude -> OpenAI
  'claude-fable-5-1': 'gpt-6-astra',
  'claude-fable-5': 'gpt-6-astra',
  'claude-mythos-5-1': 'gpt-6-astra',
  'claude-mythos-5': 'gpt-6-astra',
  'claude-opus-5-5': 'gpt-6-astra',
  'claude-opus-5.5': 'gpt-6-astra',
  'claude-opus-5': 'gpt-6-astra',
  'claude-opus-4-8': 'gpt-6-astra',
  'claude-opus-4-7': 'gpt-6-astra',
  'claude-opus-4-6': 'gpt-6-astra',
  'claude-opus-4-5-20251101': 'gpt-6-astra',
  'claude-opus-4-5': 'gpt-6-astra',
  'claude-sonnet-5-5': 'gpt-5.6-sol',
  'claude-sonnet-5.5': 'gpt-5.6-sol',
  'claude-sonnet-5': 'gpt-5.6-sol',
  'claude-sonnet-4-6': 'gpt-5.6-sol',
  'claude-sonnet-4-5-20250929': 'gpt-5.6-sol',
  'claude-sonnet-4-5': 'gpt-5.6-sol',
  'claude-haiku-5-5': 'gpt-5.6-terra',
  'claude-haiku-5.5': 'gpt-5.6-terra',
  'claude-haiku-4-5-20251001': 'gpt-5.6-terra',
  'claude-haiku-4-5': 'gpt-5.6-terra',
  'claude-3-5-sonnet-20241022': 'gpt-4o',
  'claude-3-5-sonnet-20240620': 'gpt-4o',
  'claude-3-7-sonnet-20250219': 'gpt-4o',
  'claude-3-opus-20240229': 'gpt-4o',
  'claude-3-5-haiku-20241022': 'gpt-4o-mini',
  'claude-3-haiku-20240307': 'gpt-4o-mini',
  // OpenAI -> Claude
  'gpt-6.2-astra': 'claude-opus-5-5',
  'gpt-6.2-sol': 'claude-opus-5-5',
  'gpt-6.2-terra': 'claude-sonnet-5-5',
  'gpt-6.2-luna': 'claude-haiku-4-5-20251001',
  'gpt-6.2': 'claude-opus-5-5',
  'gpt-6-astra': 'claude-opus-5-5',
  'gpt-6.1-sol': 'claude-opus-5-5',
  'gpt-6.1': 'claude-opus-5-5',
  'gpt-6-sol': 'claude-opus-5-5',
  'gpt-6-luna': 'claude-haiku-4-5-20251001',
  'gpt-6': 'claude-opus-5-5',
  'gpt-5.6-sol': 'claude-sonnet-5',
  'gpt-5.6': 'claude-sonnet-5',
  'gpt-5.6-terra': 'claude-haiku-4-5-20251001',
  'gpt-5.6-luna': 'claude-haiku-4-5-20251001',
  'gpt-5.6-cyber': 'claude-sonnet-5',
  'gpt-5.3-codex': 'claude-sonnet-5',
  'gpt-5.2-codex': 'claude-sonnet-5',
  'gpt-5.1-codex': 'claude-sonnet-5',
  'codex-mini-latest': 'claude-haiku-4-5-20251001',
  'codex': 'claude-sonnet-5',
  'codex-mini': 'claude-haiku-4-5-20251001',
  'gpt-5.5': 'claude-sonnet-4-6',
  'gpt-5.5-pro': 'claude-opus-5-5',
  'gpt-5.4': 'claude-sonnet-4-6',
  'gpt-5.4-mini': 'claude-haiku-4-5-20251001',
  'gpt-4.1': 'claude-3-5-sonnet-20241022',
  'gpt-4.1-mini': 'claude-3-5-haiku-20241022',
  'gpt-4o': 'claude-3-5-sonnet-20241022',
  'gpt-4o-mini': 'claude-3-5-haiku-20241022',
  'o4-mini': 'claude-haiku-4-5-20251001',
  'o3': 'claude-3-7-sonnet-20250219',
  'o3-pro': 'claude-opus-5',
  'o3-mini': 'claude-3-5-sonnet-20241022',
  'o1': 'claude-3-7-sonnet-20250219',
  'o1-pro': 'claude-opus-5',
  'o1-mini': 'claude-3-5-haiku-20241022',
};

/**
 * Resolve target model during cross-provider fallback.
 */
export function resolveTargetModel(sourceModel, targetProvider) {
  if (!sourceModel) return targetProvider === 'codex' ? DEFAULT_FALLBACK_OPENAI_MODEL : DEFAULT_FALLBACK_ANTHROPIC_MODEL;
  if (targetProvider === 'anthropic' && sourceModel.startsWith('claude-')) return sourceModel;
  if (targetProvider === 'codex' && (sourceModel.startsWith('gpt-') || sourceModel.startsWith('o1') || sourceModel.startsWith('o3') || sourceModel.startsWith('o4-'))) return sourceModel;
  if (targetProvider === 'codex' && (sourceModel === 'codex' || sourceModel === 'gpt-5.6' || sourceModel === 'gpt-5')) return 'gpt-5.6-sol';
  if (targetProvider === 'codex' && sourceModel === 'codex-mini') return 'gpt-5.6-terra';
  if (targetProvider === 'codex' && sourceModel === 'codex-mini-latest') return 'codex-mini-latest';
  if (sourceModel === 'agy' || sourceModel === 'agy-fast' || sourceModel.startsWith('gemini-')) return sourceModel;
  if (MODEL_FALLBACK_MAP[sourceModel]) return MODEL_FALLBACK_MAP[sourceModel];
  if (targetProvider === 'codex') {
    if (sourceModel.includes('haiku')) return 'gpt-4o-mini';
    return DEFAULT_FALLBACK_OPENAI_MODEL;
  }
  if (sourceModel.includes('mini')) return 'claude-haiku-4-5-20251001';
  return DEFAULT_FALLBACK_ANTHROPIC_MODEL;
}

/**
 * Translate Anthropic /v1/messages request body to OpenAI /v1/chat/completions format.
 */
export function translateAnthropicToOpenAI(body, targetModel = null) {
  const json = typeof body === 'string' ? JSON.parse(body) : (Buffer.isBuffer(body) ? JSON.parse(body.toString('utf8')) : body);
  const out = {
    model: targetModel || resolveTargetModel(json.model, 'codex'),
    messages: [],
  };

  if (json.stream != null) out.stream = !!json.stream;
  if (json.max_tokens != null) out.max_tokens = json.max_tokens;
  if (json.temperature != null) out.temperature = json.temperature;

  // System prompt
  if (json.system) {
    let systemText = '';
    if (typeof json.system === 'string') {
      systemText = json.system;
    } else if (Array.isArray(json.system)) {
      systemText = json.system.map(b => (b && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n\n');
    }
    if (systemText) {
      out.messages.push({ role: 'system', content: systemText });
    }
  }

  // Messages
  if (Array.isArray(json.messages)) {
    for (const msg of json.messages) {
      if (!msg) continue;
      const role = msg.role === 'assistant' ? 'assistant' : 'user';

      if (typeof msg.content === 'string') {
        out.messages.push({ role, content: msg.content });
        continue;
      }

      if (Array.isArray(msg.content)) {
        let textParts = [];
        let toolCalls = [];

        for (const block of msg.content) {
          if (!block) continue;
          if (block.type === 'text') {
            if (block.text) textParts.push(block.text);
          } else if (block.type === 'tool_use') {
            toolCalls.push({
              id: block.id,
              type: 'function',
              function: {
                name: block.name,
                arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input || {}),
              },
            });
          } else if (block.type === 'tool_result') {
            // First flush any accumulated text for user
            if (textParts.length > 0) {
              out.messages.push({ role: 'user', content: textParts.join('\n') });
              textParts = [];
            }
            let resContent = '';
            if (typeof block.content === 'string') {
              resContent = block.content;
            } else if (Array.isArray(block.content)) {
              resContent = block.content.map(b => (b && b.text ? b.text : JSON.stringify(b))).join('\n');
            } else if (block.content != null) {
              resContent = JSON.stringify(block.content);
            }
            out.messages.push({
              role: 'tool',
              tool_call_id: block.tool_use_id,
              content: resContent,
            });
          }
        }

        if (textParts.length > 0 || toolCalls.length > 0) {
          const m = { role };
          if (textParts.length > 0) m.content = textParts.join('\n');
          if (toolCalls.length > 0) m.tool_calls = toolCalls;
          out.messages.push(m);
        }
      }
    }
  }

  // Tools
  if (Array.isArray(json.tools) && json.tools.length > 0) {
    out.tools = json.tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || undefined,
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
  }

  return Buffer.from(JSON.stringify(out), 'utf8');
}

/**
 * Translate OpenAI chat completion JSON response to Anthropic message format.
 */
export function translateOpenAIToAnthropicResponse(openaiJson, requestedModel = 'claude-3-5-sonnet-20241022') {
  const json = typeof openaiJson === 'string' ? JSON.parse(openaiJson) : (Buffer.isBuffer(openaiJson) ? JSON.parse(openaiJson.toString('utf8')) : openaiJson);
  const choice = json.choices?.[0] || {};
  const message = choice.message || {};
  const content = [];

  if (message.content) {
    content.push({ type: 'text', text: message.content });
  }

  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      let parsedArgs = {};
      try {
        parsedArgs = JSON.parse(tc.function?.arguments || '{}');
      } catch {
        parsedArgs = { raw: tc.function?.arguments };
      }
      content.push({
        type: 'tool_use',
        id: tc.id || `call_${randomUUID().slice(0, 8)}`,
        name: tc.function?.name || 'unknown_tool',
        input: parsedArgs,
      });
    }
  }

  let stopReason = 'end_turn';
  if (choice.finish_reason === 'tool_calls') stopReason = 'tool_use';
  else if (choice.finish_reason === 'length') stopReason = 'max_tokens';
  else if (choice.finish_reason === 'stop') stopReason = 'end_turn';

  const out = {
    id: `msg_${(json.id || randomUUID()).replace(/^chatcmpl-/, '')}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: json.usage?.prompt_tokens || 0,
      output_tokens: json.usage?.completion_tokens || 0,
    },
  };

  return out;
}

/**
 * Creates a Transform stream converting OpenAI SSE chunks into Anthropic SSE events.
 */
export function createOpenAIToAnthropicTransformStream(requestedModel = 'claude-3-5-sonnet-20241022') {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let msgStarted = false;
  let finished = false;
  let totalOutputTokens = 0;
  let usedTools = false;
  // Anthropic content blocks are numbered in stream order, one open at a time.
  // OpenAI numbers text implicitly and tool calls from 0, so neither index can
  // be reused: a text block and the first tool call would both claim index 0,
  // and a client assembling `content[index]` would merge them.
  let nextBlock = 0;
  let openBlock = null;          // { index, kind: 'text' | 'tool' }
  const toolBlocks = new Map();  // OpenAI tool_calls[].index → Anthropic block index
  const msgId = `msg_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  const emit = (stream, type, data) => stream.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const startMessage = (stream) => {
    if (msgStarted) return;
    msgStarted = true;
    emit(stream, 'message_start', {
      message: { id: msgId, type: 'message', role: 'assistant', content: [], model: requestedModel, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    });
  };
  const closeOpen = (stream) => {
    if (!openBlock) return;
    emit(stream, 'content_block_stop', { index: openBlock.index });
    openBlock = null;
  };
  const finish = (stream, stopReason) => {
    if (finished) return;
    startMessage(stream);
    closeOpen(stream);
    emit(stream, 'message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: totalOutputTokens } });
    emit(stream, 'message_stop', {});
    finished = true;
  };

  return new Transform({
    transform(chunk, encoding, callback) {
      buffer += decoder.write(chunk);
      const lines = buffer.split('\n');
      buffer = lines.pop() || ''; // Keep incomplete line

      for (const line of lines) {
        if (finished) break;
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();

        if (dataStr === '[DONE]') {
          // Only reached without a finish_reason chunk first; a second
          // message_delta/message_stop after one would overwrite the stop reason.
          finish(this, usedTools ? 'tool_use' : 'end_turn');
          continue;
        }

        try {
          const payload = JSON.parse(dataStr);
          if (payload.error) {
            startMessage(this);
            closeOpen(this);
            emit(this, 'error', { error: { type: 'api_error', message: String(payload.error.message || 'Upstream error') } });
            finished = true;
            continue;
          }
          const choice = payload.choices?.[0];
          if (!choice) continue;
          startMessage(this);

          const delta = choice.delta;

          // Text content delta
          if (delta?.content != null && delta.content !== '') {
            if (openBlock?.kind !== 'text') {
              closeOpen(this);
              openBlock = { index: nextBlock++, kind: 'text' };
              emit(this, 'content_block_start', { index: openBlock.index, content_block: { type: 'text', text: '' } });
            }
            totalOutputTokens += Math.max(1, Math.ceil(delta.content.length / 4));
            emit(this, 'content_block_delta', { index: openBlock.index, delta: { type: 'text_delta', text: delta.content } });
          }

          // Tool call delta
          if (Array.isArray(delta?.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const key = tc.index ?? 0;
              let index = toolBlocks.get(key);
              if (index === undefined) {
                closeOpen(this);
                index = nextBlock++;
                toolBlocks.set(key, index);
                openBlock = { index, kind: 'tool' };
                usedTools = true;
                emit(this, 'content_block_start', {
                  index,
                  content_block: { type: 'tool_use', id: tc.id || `call_${randomUUID().slice(0, 8)}`, name: tc.function?.name || '', input: {} },
                });
              }
              if (tc.function?.arguments) {
                totalOutputTokens += Math.max(1, Math.ceil(tc.function.arguments.length / 4));
                emit(this, 'content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: tc.function.arguments } });
              }
            }
          }

          if (choice.finish_reason) {
            const r = choice.finish_reason;
            finish(this, r === 'tool_calls' || (usedTools && r === 'stop') ? 'tool_use' : (r === 'length' ? 'max_tokens' : 'end_turn'));
          }
        } catch {
          // Incomplete or non-JSON data line, pass through
        }
      }
      callback();
    },
    flush(callback) {
      // The source ended without a finish_reason or [DONE]: the answer was cut
      // off. Say so, rather than closing it as a complete turn.
      if (!finished) {
        startMessage(this);
        closeOpen(this);
        emit(this, 'error', { error: { type: 'api_error', message: 'Upstream stream ended before the response completed' } });
        finished = true;
      }
      callback();
    },
  });
}

/**
 * Translate OpenAI /v1/chat/completions request body to Anthropic /v1/messages format.
 */
export function translateOpenAIToAnthropic(body, targetModel = null) {
  const json = typeof body === 'string' ? JSON.parse(body) : (Buffer.isBuffer(body) ? JSON.parse(body.toString('utf8')) : body);
  const out = {
    model: targetModel || resolveTargetModel(json.model, 'anthropic'),
    messages: [],
    max_tokens: json.max_tokens || json.max_completion_tokens || 4096,
  };

  if (json.stream != null) out.stream = !!json.stream;
  if (json.temperature != null) out.temperature = json.temperature;

  const systemTexts = [];
  if (Array.isArray(json.messages)) {
    for (const msg of json.messages) {
      if (!msg) continue;
      if (msg.role === 'system' || msg.role === 'developer') {
        if (typeof msg.content === 'string') {
          systemTexts.push(msg.content);
        } else if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part && typeof part.text === 'string') systemTexts.push(part.text);
          }
        }
      } else if (msg.role === 'user') {
        const userBlocks = [];
        if (typeof msg.content === 'string' && msg.content.length > 0) {
          userBlocks.push({ type: 'text', text: msg.content });
        } else if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (!part) continue;
            if (typeof part === 'string' && part.length > 0) {
              userBlocks.push({ type: 'text', text: part });
            } else if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
              userBlocks.push({ type: 'text', text: part.text });
            } else if (part.type === 'image_url' && part.image_url?.url) {
              const url = part.image_url.url;
              const m = url.match(/^data:([^;]+);base64,(.+)$/);
              if (m) {
                userBlocks.push({
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: m[1],
                    data: m[2],
                  },
                });
              }
            } else if (part.type === 'tool_result') {
              userBlocks.push(part);
            }
          }
        }
        const lastMsg = out.messages[out.messages.length - 1];
        if (lastMsg && lastMsg.role === 'user') {
          if (typeof lastMsg.content === 'string') {
            lastMsg.content = lastMsg.content.length > 0 ? [{ type: 'text', text: lastMsg.content }] : [];
          } else if (!Array.isArray(lastMsg.content)) {
            lastMsg.content = [];
          }
          if (userBlocks.length > 0) {
            lastMsg.content.push(...userBlocks);
          }
        } else {
          out.messages.push({
            role: 'user',
            content: userBlocks.length > 0 ? userBlocks : (typeof msg.content === 'string' ? msg.content : ''),
          });
        }
      } else if (msg.role === 'assistant') {
        const contentBlocks = [];
        if (typeof msg.content === 'string' && msg.content.length > 0) {
          contentBlocks.push({ type: 'text', text: msg.content });
        } else if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (!part) continue;
            if (typeof part === 'string' && part.length > 0) {
              contentBlocks.push({ type: 'text', text: part });
            } else if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
              contentBlocks.push({ type: 'text', text: part.text });
            }
          }
        }

        const toolCalls = Array.isArray(msg.tool_calls) ? [...msg.tool_calls] : [];
        if (msg.function_call && typeof msg.function_call === 'object') {
          toolCalls.push({
            id: msg.function_call.id || `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
            type: 'function',
            function: msg.function_call,
          });
        }

        for (const tc of toolCalls) {
          if (!tc) continue;
          const fn = tc.function || tc;
          let input = {};
          const rawArgs = fn.arguments;
          if (typeof rawArgs === 'string' && rawArgs.trim().length > 0) {
            try {
              input = JSON.parse(rawArgs);
            } catch {
              input = { raw: rawArgs };
            }
          } else if (rawArgs && typeof rawArgs === 'object') {
            input = rawArgs;
          }
          contentBlocks.push({
            type: 'tool_use',
            id: tc.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
            name: fn.name || 'unknown_tool',
            input: (input && typeof input === 'object' && !Array.isArray(input)) ? input : {},
          });
        }

        const lastMsg = out.messages[out.messages.length - 1];
        if (lastMsg && lastMsg.role === 'assistant') {
          const prevBlocks = Array.isArray(lastMsg.content)
            ? lastMsg.content
            : (typeof lastMsg.content === 'string' && lastMsg.content.length > 0 ? [{ type: 'text', text: lastMsg.content }] : []);
          lastMsg.content = [...prevBlocks, ...contentBlocks];
        } else {
          out.messages.push({
            role: 'assistant',
            content: contentBlocks.length > 0 ? contentBlocks : (typeof msg.content === 'string' ? msg.content : ''),
          });
        }
      } else if (msg.role === 'tool' || msg.role === 'function') {
        let resultContent = '';
        if (typeof msg.content === 'string') {
          resultContent = msg.content;
        } else if (msg.content != null) {
          resultContent = JSON.stringify(msg.content);
        }
        const toolResultBlock = {
          type: 'tool_result',
          tool_use_id: msg.tool_call_id || msg.id || '',
          content: resultContent,
        };
        if (msg.is_error) {
          toolResultBlock.is_error = true;
        }
        const lastMsg = out.messages[out.messages.length - 1];
        if (lastMsg && lastMsg.role === 'user') {
          if (typeof lastMsg.content === 'string') {
            lastMsg.content = lastMsg.content.length > 0 ? [{ type: 'text', text: lastMsg.content }] : [];
          } else if (!Array.isArray(lastMsg.content)) {
            lastMsg.content = [];
          }
          lastMsg.content.push(toolResultBlock);
        } else {
          out.messages.push({
            role: 'user',
            content: [toolResultBlock],
          });
        }
      }
    }
  }

  // Anthropic requires the first message to have role 'user'
  if (out.messages.length > 0 && out.messages[0].role !== 'user') {
    out.messages.unshift({
      role: 'user',
      content: 'Hello',
    });
  }

  if (systemTexts.length > 0) {
    out.system = systemTexts.join('\n\n');
  }

  // Tools
  if (Array.isArray(json.tools) && json.tools.length > 0) {
    out.tools = json.tools.map(t => {
      const fn = t.function || t;
      return {
        name: fn.name,
        description: fn.description || undefined,
        input_schema: fn.parameters || { type: 'object', properties: {} },
      };
    });
  }

  // Tool choice
  if (json.tool_choice) {
    if (json.tool_choice === 'auto') {
      out.tool_choice = { type: 'auto' };
    } else if (json.tool_choice === 'none') {
      delete out.tools;
    } else if (json.tool_choice === 'required') {
      out.tool_choice = { type: 'any' };
    } else if (typeof json.tool_choice === 'object') {
      const fnName = json.tool_choice.function?.name || json.tool_choice.name;
      if (fnName) {
        out.tool_choice = { type: 'tool', name: fnName };
      }
    }
  }

  const rawBuf = Buffer.from(JSON.stringify(out), 'utf8');
  return sanitizeToolPairs(rawBuf, '/v1/messages', 'application/json');
}

/**
 * Translate Anthropic /v1/messages JSON response to OpenAI /v1/chat/completions format.
 */
export function translateAnthropicToOpenAIResponse(anthropicJson, requestedModel = 'gpt-4o') {
  const json = typeof anthropicJson === 'string' ? JSON.parse(anthropicJson) : (Buffer.isBuffer(anthropicJson) ? JSON.parse(anthropicJson.toString('utf8')) : anthropicJson);

  let content = '';
  const toolCalls = [];

  if (Array.isArray(json.content)) {
    for (const block of json.content) {
      if (!block) continue;
      if (block.type === 'text') {
        content += block.text || '';
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id || `call_${randomUUID().slice(0, 8)}`,
          type: 'function',
          function: {
            name: block.name || 'unknown_tool',
            arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input || {}),
          },
        });
      }
    }
  }

  let finishReason = 'stop';
  if (json.stop_reason === 'tool_use') finishReason = 'tool_calls';
  else if (json.stop_reason === 'max_tokens') finishReason = 'length';
  else if (json.stop_reason === 'end_turn') finishReason = 'stop';

  const message = {
    role: 'assistant',
    content: content || null,
  };
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  return {
    id: `chatcmpl-${(json.id || randomUUID()).replace(/^msg_/, '')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: requestedModel,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: json.usage?.input_tokens || 0,
      completion_tokens: json.usage?.output_tokens || 0,
      total_tokens: (json.usage?.input_tokens || 0) + (json.usage?.output_tokens || 0),
    },
  };
}

/**
 * Creates a Transform stream converting Anthropic SSE chunks into OpenAI SSE events.
 */
export function createAnthropicToOpenAITransformStream(requestedModel = 'gpt-4o') {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const chunkId = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const created = Math.floor(Date.now() / 1000);
  let firstChunk = true;

  return new Transform({
    transform(chunk, encoding, callback) {
      buffer += decoder.write(chunk);
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === '[DONE]') continue;

        try {
          const payload = JSON.parse(dataStr);
          if (payload.type === 'content_block_delta' && payload.delta) {
            if (payload.delta.type === 'text_delta' && payload.delta.text) {
              const deltaObj = { content: payload.delta.text };
              if (firstChunk) {
                deltaObj.role = 'assistant';
                firstChunk = false;
              }
              const sseChunk = {
                id: chunkId,
                object: 'chat.completion.chunk',
                created,
                model: requestedModel,
                choices: [{ index: 0, delta: deltaObj, finish_reason: null }],
              };
              this.push(`data: ${JSON.stringify(sseChunk)}\n\n`);
            } else if (payload.delta.type === 'input_json_delta' && payload.delta.partial_json) {
              const sseChunk = {
                id: chunkId,
                object: 'chat.completion.chunk',
                created,
                model: requestedModel,
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: [{
                      index: payload.index || 0,
                      function: { arguments: payload.delta.partial_json },
                    }],
                  },
                  finish_reason: null,
                }],
              };
              this.push(`data: ${JSON.stringify(sseChunk)}\n\n`);
            }
          } else if (payload.type === 'content_block_start' && payload.content_block?.type === 'tool_use') {
            const sseChunk = {
              id: chunkId,
              object: 'chat.completion.chunk',
              created,
              model: requestedModel,
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [{
                    index: payload.index || 0,
                    id: payload.content_block.id,
                    type: 'function',
                    function: { name: payload.content_block.name, arguments: '' },
                  }],
                },
                finish_reason: null,
              }],
            };
            this.push(`data: ${JSON.stringify(sseChunk)}\n\n`);
          } else if (payload.type === 'message_delta') {
            let finishReason = 'stop';
            if (payload.delta?.stop_reason === 'tool_use') finishReason = 'tool_calls';
            else if (payload.delta?.stop_reason === 'max_tokens') finishReason = 'length';
            const sseChunk = {
              id: chunkId,
              object: 'chat.completion.chunk',
              created,
              model: requestedModel,
              choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
            };
            this.push(`data: ${JSON.stringify(sseChunk)}\n\n`);
          } else if (payload.type === 'message_stop') {
            this.push('data: [DONE]\n\n');
          }
        } catch {
          // pass through non-JSON
        }
      }
      callback();
    },
    flush(callback) {
      this.push('data: [DONE]\n\n');
      callback();
    },
  });
}

/**
 * Translate OpenAI Chat Completions request body to Codex Responses API format.
 */
export function translateChatCompletionsToCodexResponses(body, targetModel = 'gpt-5.6-sol') {
  const json = typeof body === 'string' ? JSON.parse(body) : (Buffer.isBuffer(body) ? JSON.parse(body.toString('utf8')) : body);
  let effectiveModel = targetModel || json.model || 'gpt-5.6-sol';
  if (effectiveModel === 'codex' || effectiveModel === 'gpt-5.6' || effectiveModel === 'gpt-5') {
    effectiveModel = 'gpt-5.6-sol';
  } else if (effectiveModel === 'codex-mini') {
    effectiveModel = 'gpt-5.6-terra';
  } else if (effectiveModel === 'gpt-6') {
    effectiveModel = 'gpt-6-astra';
  } else if (effectiveModel === 'gpt-6.1') {
    effectiveModel = 'gpt-6.1-sol';
  }

  const input = [];
  if (Array.isArray(json.messages)) {
    for (const msg of json.messages) {
      if (!msg) continue;

      // Tool response message
      if (msg.role === 'tool') {
        input.push({
          type: 'function_call_output',
          call_id: msg.tool_call_id || '',
          output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '')
        });
        continue;
      }

      const role = msg.role === 'assistant' ? 'assistant' : (msg.role === 'system' ? 'system' : 'user');

      let text = '';
      if (typeof msg.content === 'string') {
        text = msg.content;
      } else if (Array.isArray(msg.content)) {
        text = msg.content
          .map(b => (b && typeof b.text === 'string' ? b.text : ''))
          .filter(Boolean)
          .join('\n');
      }

      if (text) {
        input.push({
          role,
          content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }]
        });
      }

      // Tool calls made by assistant
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!tc) continue;
          input.push({
            type: 'function_call',
            call_id: tc.id || `call_${randomUUID().slice(0, 8)}`,
            name: tc.function?.name || '',
            arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments || {})
          });
        }
      }
    }
  }

  const out = {
    model: effectiveModel,
    store: false,
    stream: true,
    input
  };

  // Tools
  if (Array.isArray(json.tools) && json.tools.length > 0) {
    out.tools = json.tools.map(t => {
      if (t.type === 'function' && t.function) {
        return {
          type: 'function',
          name: t.function.name,
          description: t.function.description || undefined,
          parameters: t.function.parameters || { type: 'object', properties: {} }
        };
      }
      return t;
    });
  }

  // Reasoning effort
  const effort = json.reasoning_effort || json.reasoningEffort || json.reasoning?.effort;
  if (typeof effort === 'string' && effort.trim()) {
    out.reasoning = { effort: effort.trim().toLowerCase() };
  }

  return Buffer.from(JSON.stringify(out), 'utf8');
}

/**
 * Creates a Transform stream converting Codex Responses SSE events into OpenAI Chat Completion chunks.
 */
export function createCodexResponsesToOpenAITransformStream(requestedModel = 'gpt-5.6-sol', onUsage = null) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let chunkId = null;
  let created = Math.floor(Date.now() / 1000);
  let firstChunk = true;
  let doneSent = false;
  let hasToolCalls = false;
  // Chat Completions numbers tool calls 0,1,2… and SDKs accumulate them into a
  // dense array by that index. Codex's `output_index` counts EVERY output item
  // (a reasoning item usually comes first), so it cannot be passed through: a
  // tool call at output_index 1 would leave a nameless phantom call at 0.
  // Map each function_call's output_index to its ordinal instead, and remember
  // how much of its arguments went out so a call whose arguments arrive only in
  // `output_item.done` is not delivered empty.
  const toolSlots = new Map(); // output_index → { index, sentArgs }
  let lastToolSlot = null;
  const slotFor = (outputIndex) => {
    if (outputIndex != null && toolSlots.has(outputIndex)) return toolSlots.get(outputIndex);
    return lastToolSlot;
  };
  let usageReported = false;
  const emitUsageOnce = (u) => {
    if (!u || usageReported) return;
    usageReported = true;
    if (onUsage) {
      try { onUsage(u); } catch {}
    }
  };

  const processLine = (stream, line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) return;
    const dataStr = trimmed.slice(5).trim();
    if (dataStr === '[DONE]') return;

    try {
      const payload = JSON.parse(dataStr);
      if (payload.type === 'response.created' && payload.response) {
        if (payload.response.id) {
          chunkId = `chatcmpl-${payload.response.id.replace(/^resp_/, '')}`;
        }
        if (payload.response.created_at) {
          created = payload.response.created_at;
        }
      } else if (payload.type === 'response.output_text.delta' && payload.delta != null) {
        chunkId ??= `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const deltaObj = firstChunk
          ? { role: 'assistant', content: payload.delta }
          : { content: payload.delta };
        firstChunk = false;
        const sseChunk = {
          id: chunkId,
          object: 'chat.completion.chunk',
          created,
          model: requestedModel,
          choices: [{ index: 0, delta: deltaObj, finish_reason: null }]
        };
        stream.push(`data: ${JSON.stringify(sseChunk)}\n\n`);
      } else if (payload.type === 'response.output_item.added' && payload.item?.type === 'function_call') {
        hasToolCalls = true;
        chunkId ??= `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const slot = { index: toolSlots.size, sentArgs: '' };
        toolSlots.set(payload.output_index ?? `n${toolSlots.size}`, slot);
        lastToolSlot = slot;
        const idx = slot.index;
        const deltaObj = {
          tool_calls: [{
            index: idx,
            id: payload.item.call_id || payload.item.id || `call_${randomUUID().slice(0, 8)}`,
            type: 'function',
            function: { name: payload.item.name || '', arguments: '' }
          }]
        };
        if (firstChunk) {
          deltaObj.role = 'assistant';
          firstChunk = false;
        }
        const sseChunk = {
          id: chunkId,
          object: 'chat.completion.chunk',
          created,
          model: requestedModel,
          choices: [{
            index: 0,
            delta: deltaObj,
            finish_reason: null
          }]
        };
        stream.push(`data: ${JSON.stringify(sseChunk)}\n\n`);
      } else if (payload.type === 'response.function_call_arguments.delta' && payload.delta != null) {
        const slot = slotFor(payload.output_index);
        if (!slot) return; // arguments for a call that was never announced
        hasToolCalls = true;
        chunkId ??= `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        slot.sentArgs += payload.delta;
        const idx = slot.index;
        const sseChunk = {
          id: chunkId,
          object: 'chat.completion.chunk',
          created,
          model: requestedModel,
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: idx,
                function: { arguments: payload.delta }
              }]
            },
            finish_reason: null
          }]
        };
        stream.push(`data: ${JSON.stringify(sseChunk)}\n\n`);
      } else if (payload.type === 'response.output_item.done' && payload.item?.type === 'function_call') {
        // The final item carries the complete arguments. Send whatever the
        // deltas did not (all of it, when the upstream streamed none).
        const slot = slotFor(payload.output_index);
        const full = typeof payload.item.arguments === 'string' ? payload.item.arguments : '';
        if (slot && full.length > slot.sentArgs.length && full.startsWith(slot.sentArgs)) {
          const rest = full.slice(slot.sentArgs.length);
          slot.sentArgs = full;
          chunkId ??= `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
          stream.push(`data: ${JSON.stringify({
            id: chunkId,
            object: 'chat.completion.chunk',
            created,
            model: requestedModel,
            choices: [{ index: 0, delta: { tool_calls: [{ index: slot.index, function: { arguments: rest } }] }, finish_reason: null }]
          })}\n\n`);
        }
      } else if (payload.type === 'response.failed' || payload.type === 'error') {
        // A failed response (context overflow, server error) must reach
        // the client as an error. Ending the stream with a bare [DONE]
        // made it look like an empty, successful answer.
        const err = payload.response?.error || payload.error || payload;
        stream.push(`data: ${JSON.stringify({
          error: {
            message: String(err?.message || 'Upstream response failed'),
            type: String(err?.type || 'upstream_error'),
            code: err?.code ?? null,
          }
        })}\n\n`);
        stream.push('data: [DONE]\n\n');
        doneSent = true;
      } else if (payload.type === 'response.incomplete') {
        chunkId ??= `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const reason = payload.response?.incomplete_details?.reason;
        const sseChunk = {
          id: chunkId,
          object: 'chat.completion.chunk',
          created,
          model: requestedModel,
          choices: [{ index: 0, delta: {}, finish_reason: reason === 'content_filter' ? 'content_filter' : 'length' }]
        };
        if (payload.response?.usage) {
          const u = payload.response.usage;
          const inTok = u.input_tokens || 0;
          const outTok = u.output_tokens || 0;
          sseChunk.usage = {
            prompt_tokens: inTok,
            completion_tokens: outTok,
            total_tokens: inTok + outTok
          };
          emitUsageOnce(u);
        }
        stream.push(`data: ${JSON.stringify(sseChunk)}\n\n`);
        stream.push('data: [DONE]\n\n');
        doneSent = true;
      } else if (payload.type === 'response.completed') {
        if (payload.response?.id) {
          chunkId = `chatcmpl-${payload.response.id.replace(/^resp_/, '')}`;
        }
        chunkId ??= `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const finishReason = hasToolCalls ? 'tool_calls' : 'stop';
        const sseChunk = {
          id: chunkId,
          object: 'chat.completion.chunk',
          created,
          model: requestedModel,
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }]
        };
        if (payload.response?.usage) {
          const u = payload.response.usage;
          const inTok = u.input_tokens || 0;
          const outTok = u.output_tokens || 0;
          sseChunk.usage = {
            prompt_tokens: inTok,
            completion_tokens: outTok,
            total_tokens: inTok + outTok
          };
          emitUsageOnce(u);
        }
        stream.push(`data: ${JSON.stringify(sseChunk)}\n\n`);
        stream.push('data: [DONE]\n\n');
        doneSent = true;
      }
    } catch {
      // pass through non-JSON
    }
  };

  return new Transform({
    transform(chunk, encoding, callback) {
      buffer += decoder.write(chunk);
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        processLine(this, line);
      }
      callback();
    },
    flush(callback) {
      buffer += decoder.end();
      if (buffer.trim()) {
        for (const line of buffer.split('\n')) {
          processLine(this, line);
        }
        buffer = '';
      }
      if (!doneSent) {
        // No response.completed: the upstream stream was cut off. A bare [DONE]
        // would present the partial answer (or partial tool arguments) as whole.
        this.push(`data: ${JSON.stringify({ error: { message: 'Upstream stream ended before response.completed', type: 'upstream_error', code: 'stream_truncated' } })}\n\n`);
        this.push('data: [DONE]\n\n');
      }
      callback();
    }
  });
}

/**
 * Translates Codex Responses API buffered stream or JSON into an OpenAI Chat Completion response object.
 */
export function translateCodexResponsesToOpenAIResponse(buffer, requestedModel = 'gpt-5.6-sol') {
  const text = typeof buffer === 'string' ? buffer : (Buffer.isBuffer(buffer) ? buffer.toString('utf8') : JSON.stringify(buffer));
  let id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  let created = Math.floor(Date.now() / 1000);
  let content = '';
  const toolCallsMap = new Map();
  let usage = null;
  let hasTools = false;
  let incompleteReason = null;

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const dataStr = trimmed.slice(5).trim();
    if (dataStr === '[DONE]') continue;
    try {
      const payload = JSON.parse(dataStr);
      if (payload.type === 'response.incomplete') {
        incompleteReason = payload.response?.incomplete_details?.reason || 'max_output_tokens';
        if (payload.response?.usage) usage = payload.response.usage;
      } else if (payload.type === 'response.created' && payload.response) {
        if (payload.response.id) id = `chatcmpl-${payload.response.id.replace(/^resp_/, '')}`;
        if (payload.response.created_at) created = payload.response.created_at;
      } else if (payload.type === 'response.output_text.delta' && payload.delta) {
        content += payload.delta;
      } else if (payload.type === 'response.output_item.added' && payload.item?.type === 'function_call') {
        hasTools = true;
        const idx = payload.output_index ?? toolCallsMap.size;
        toolCallsMap.set(idx, {
          id: payload.item.call_id || payload.item.id || `call_${randomUUID().slice(0, 8)}`,
          type: 'function',
          function: { name: payload.item.name || '', arguments: '' }
        });
      } else if (payload.type === 'response.function_call_arguments.delta' && payload.delta) {
        hasTools = true;
        const idx = payload.output_index ?? Math.max(0, toolCallsMap.size - 1);
        const existing = toolCallsMap.get(idx);
        if (existing) existing.function.arguments += payload.delta;
      } else if (payload.type === 'response.output_item.done' && payload.item?.type === 'function_call') {
        // The finished item carries the complete arguments; prefer them when
        // the deltas were missing or incomplete.
        const existing = toolCallsMap.get(payload.output_index ?? Math.max(0, toolCallsMap.size - 1));
        const full = payload.item.arguments;
        if (existing && typeof full === 'string' && full.length > existing.function.arguments.length) {
          existing.function.arguments = full;
        }
      } else if (payload.type === 'response.completed' && payload.response?.usage) {
        usage = payload.response.usage;
      }
    } catch {}
  }

  const toolCalls = Array.from(toolCallsMap.values());
  const inTokens = usage?.input_tokens || 0;
  const outTokens = usage?.output_tokens || 0;

  return {
    id,
    object: 'chat.completion',
    created,
    model: requestedModel,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: content || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {})
        },
        // A response cut short (output token cap, content filter) is not a
        // normal stop: say so, so the client can continue or report it.
        finish_reason: incompleteReason
          ? (incompleteReason === 'content_filter' ? 'content_filter' : 'length')
          : (hasTools ? 'tool_calls' : 'stop')
      }
    ],
    usage: {
      prompt_tokens: inTokens,
      completion_tokens: outTokens,
      total_tokens: inTokens + outTokens,
      input_tokens: inTokens,
      output_tokens: outTokens
    }
  };
}

/**
 * A failure a Codex Responses stream reported inside its 200: a
 * `response.failed`, an `error` event, or a stream that ended with neither
 * `response.completed` nor `response.incomplete` (cut off). Returns
 * { status, type, code, message } for the client-facing error, or null when
 * the response completed — including a buffer that is not an SSE stream at
 * all, which is left to the translator as before.
 */
export function codexResponseFailure(buffer) {
  const text = typeof buffer === 'string' ? buffer : Buffer.isBuffer(buffer) ? buffer.toString('utf8') : '';
  let sawEvent = false;
  let finished = false;
  let err = null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const dataStr = trimmed.slice(5).trim();
    if (dataStr === '[DONE]') continue;
    let payload;
    try { payload = JSON.parse(dataStr); } catch { continue; }
    sawEvent = true;
    if (payload.type === 'response.completed' || payload.type === 'response.incomplete') finished = true;
    else if (payload.type === 'response.failed') err = payload.response?.error || { message: 'Upstream response failed' };
    else if (payload.type === 'error') err = payload.error || payload;
  }
  if (!sawEvent) return null;
  if (err) {
    const code = String(err.code || err.type || '');
    const message = String(err.message || 'Upstream response failed');
    if (/context_length|too_long|invalid_prompt|invalid_request|bad_request/i.test(code)) {
      return { status: 400, type: 'invalid_request_error', code, message };
    }
    if (/rate_limit|usage_limit|quota/i.test(code)) {
      return { status: 429, type: 'rate_limit_error', code, message };
    }
    return { status: 502, type: 'api_error', code: code || 'upstream_error', message };
  }
  if (!finished) {
    return { status: 502, type: 'api_error', code: 'stream_truncated', message: 'Upstream stream ended before the response completed' };
  }
  return null;
}

/**
 * A spent-quota failure at the head of a Codex SSE stream: `response.failed` or
 * an `error` event whose code/type is `usage_limit_reached`. ChatGPT reports an
 * exhausted account this way inside a 200 stream as well as with a 429, and
 * only the 429 was acted on. Returns { message, resetSeconds } (resetSeconds is
 * null when upstream gave none) or null for any other head.
 */
export function codexStreamLimit(headText) {
  for (const line of String(headText || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    let payload;
    try { payload = JSON.parse(trimmed.slice(5).trim()); } catch { continue; }
    let err = null;
    if (payload.type === 'response.failed') err = payload.response?.error;
    else if (payload.type === 'error') err = payload.error || payload;
    if (!err) continue;
    if (!/usage_limit/i.test(String(err.code || '')) && !/usage_limit/i.test(String(err.type || ''))) continue;
    const reset = Number(err.resets_in_seconds);
    return {
      message: String(err.message || 'Codex usage limit reached'),
      resetSeconds: Number.isFinite(reset) && reset > 0 ? reset : null,
    };
  }
  return null;
}

/** Whether a Codex SSE head reports that the selected model is at capacity. */
export function codexModelCapacity(headText) {
  for (const line of String(headText || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    let payload;
    try { payload = JSON.parse(trimmed.slice(5).trim()); } catch { continue; }
    const err = payload.type === 'response.failed'
      ? payload.response?.error
      : payload.type === 'error'
        ? payload.error || payload
        : null;
    const message = String(err?.message || '').toLowerCase();
    if (message.includes('selected model is at capacity') || message.includes('model is at capacity')) {
      return { message: String(err.message) };
    }
  }
  return null;
}

/**
 * A retryable upstream failure at the head of a Codex 200 SSE stream:
 * `response.failed` or `error` reporting server overload, transient server
 * error, or non-quota rate limiting. Excludes client 4xx prompt errors,
 * `usage_limit_reached` (handled by `codexStreamLimit`), and model capacity
 * messages (handled by `codexModelCapacity`).
 */
export function codexStreamFailure(headText) {
  for (const line of String(headText || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    let payload;
    try { payload = JSON.parse(trimmed.slice(5).trim()); } catch { continue; }
    const err = payload.type === 'response.failed'
      ? payload.response?.error
      : payload.type === 'error'
        ? payload.error || payload
        : null;
    if (!err) continue;
    const code = String(err.code || err.type || '').trim();
    const message = String(err.message || 'Upstream response failed');
    const lowerMsg = message.toLowerCase();
    if (/usage_limit/i.test(code) || /usage_limit/i.test(String(err.type || ''))) continue;
    if (lowerMsg.includes('selected model is at capacity') || lowerMsg.includes('model is at capacity')) continue;
    if (/context_length|too_long|invalid_prompt|invalid_request|bad_request/i.test(code)) continue;
    const isRateLimit = /rate_limit/i.test(code) || /rate_limit/i.test(String(err.type || ''));
    const isOverloaded =
      /server_is_overloaded|overloaded|service_unavailable|capacity/i.test(code)
      || /servers? (?:are|is) currently overloaded|temporarily overloaded/i.test(lowerMsg);
    const isServerError =
      isOverloaded
      || /server_error|internal_error|upstream_error|bad_gateway|api_error/i.test(code)
      || /server_error|internal_error|api_error/i.test(String(err.type || ''));
    if (!isRateLimit && !isServerError) continue;
    const reset = Number(err.resets_in_seconds);
    return {
      code: code || (isRateLimit ? 'rate_limit_exceeded' : isOverloaded ? 'server_is_overloaded' : 'server_error'),
      type: String(err.type || (isRateLimit ? 'rate_limit_error' : 'server_error')),
      message,
      isRateLimit,
      isOverloaded,
      resetSeconds: Number.isFinite(reset) && reset > 0 ? reset : null,
    };
  }
  return null;
}

/**
 * A retryable upstream failure at the head of an Anthropic 200 SSE stream
 * (`event: error` with `overloaded_error`, `api_error`, or `server_error`).
 * Ignores client 4xx errors and normal content/message_start events.
 */
export function anthropicStreamFailure(headText) {
  for (const line of String(headText || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    let payload;
    try { payload = JSON.parse(trimmed.slice(5).trim()); } catch { continue; }
    if (payload.type !== 'error') continue;
    const err = payload.error || payload;
    const type = String(err.type || '').trim();
    const message = String(err.message || 'Upstream stream error');
    const isOverloaded =
      /overloaded_error|overloaded|service_unavailable/i.test(type)
      || /\boverloaded\b/i.test(message);
    const isServerError =
      isOverloaded
      || /api_error|server_error|internal_error/i.test(type);
    if (!isServerError) continue;
    return {
      type: type || (isOverloaded ? 'overloaded_error' : 'api_error'),
      message,
      isOverloaded,
    };
  }
  return null;
}
