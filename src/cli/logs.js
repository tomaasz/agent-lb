import { loadConfig, getConfigPath } from '../config.js';
import { safeLine } from '../safe-text.js';
import {
  CliClientError,
  assertNoArgvSecret,
  createRemoteClient,
  writeDiag,
  writeJson,
} from './remote-client.js';

const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 5000;
const NON_RETRYABLE_CODES = new Set([
  'AUTH_FAILED',
  'REDIRECT_REFUSED',
  'INVALID_CONTENT_TYPE',
  'INVALID_URL',
  'INVALID_URL_SCHEME',
  'URL_USERINFO_FORBIDDEN',
  'HTTPS_REQUIRED',
  'ARGV_SECRET_FORBIDDEN',
  'STREAM_UNSUPPORTED',
]);

function parseNonNegNumber(raw, flag) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new CliClientError(`${flag} must be a non-negative number`, { code: 'INVALID_FLAG_VALUE' });
  }
  return num;
}

function parsePositiveInt(raw, flag, { max = Number.MAX_SAFE_INTEGER } = {}) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > max) {
    throw new CliClientError(`${flag} must be an integer between 1 and ${max}`, {
      code: 'INVALID_FLAG_VALUE',
    });
  }
  return num;
}

/**
 * Parse `agent-lb logs` / `agent-lb tail` CLI arguments and build query params
 * matching `parseInspectorFilter` in `src/request-inspector.js`.
 */
export function parseLogsArgs(argv = []) {
  assertNoArgvSecret(argv);
  const opts = {
    url: null,
    follow: true,
    json: false,
    color: false,
    help: false,
    since: null,
    query: {},
  };

  const valueFlags = new Map([
    ['--url', (v) => { opts.url = v; }],
    ['--model', (v) => { opts.query.model = v; }],
    ['--account', (v) => { opts.query.account = v; }],
    ['--status', (v) => { opts.query.status = v; }],
    ['--client', (v) => { opts.query.client = v; }],
    ['--provider', (v) => { opts.query.provider = v; }],
    ['--failover-reason', (v) => { opts.query.failoverReason = v; }],
    ['--min-ttft', (v) => { opts.query.minTtftMs = parseNonNegNumber(v, '--min-ttft'); }],
    ['--min-latency', (v) => { opts.query.minLatencyMs = parseNonNegNumber(v, '--min-latency'); }],
    ['--q', (v) => { opts.query.q = v; }],
    ['--limit', (v) => { opts.query.limit = parsePositiveInt(v, '--limit', { max: 1000 }); }],
    ['--since', (v) => { opts.since = parsePositiveInt(v, '--since'); }],
  ]);

  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i]);
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--no-follow') {
      opts.follow = false;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '--color') {
      opts.color = true;
      continue;
    }
    if (arg === '--failover-only') {
      opts.query.failoverOnly = '1';
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const handler = valueFlags.get(flagName);
    if (handler) {
      let val;
      if (eqIdx >= 0) {
        val = arg.slice(eqIdx + 1);
      } else {
        const next = list[i + 1];
        if (next === undefined || String(next).startsWith('--')) {
          throw new CliClientError(`Missing value for ${flagName}`, { code: 'MISSING_FLAG_VALUE' });
        }
        val = String(next);
        i += 1;
      }
      if (!val) {
        throw new CliClientError(`Missing value for ${flagName}`, { code: 'MISSING_FLAG_VALUE' });
      }
      handler(val);
      continue;
    }

    if (arg.startsWith('-')) {
      throw new CliClientError(`Unknown logs flag: ${safeLine(arg, 64)}`, { code: 'UNKNOWN_FLAG' });
    }
  }

  if (!opts.follow && opts.query.limit === undefined) {
    opts.query.limit = 50;
  }
  return opts;
}

function formatTime(ts) {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return '--:--:--';
  return new Date(num).toISOString().slice(11, 19);
}

function formatStatus(status, color) {
  const code = Number.isFinite(Number(status)) ? String(status) : '---';
  if (!color) return code.padStart(3);
  const n = Number(status);
  const ansi = n >= 500 ? '31' : n >= 400 ? '33' : n >= 200 && n < 300 ? '32' : '36';
  return `\x1b[${ansi}m${code.padStart(3)}\x1b[0m`;
}

/**
 * Format a single inspector request record into a safeLine-sanitized terminal line.
 */
export function formatLogEvent(rec, { color = false } = {}) {
  const r = rec && typeof rec === 'object' ? rec : {};
  const time = formatTime(r.ts);
  const statusStr = formatStatus(r.status, color);
  const duration = Number.isFinite(Number(r.durationMs)) ? `${Math.round(Number(r.durationMs))}ms` : '-';
  const ttft = r.ttftMs != null && Number.isFinite(Number(r.ttftMs))
    ? ` (ttft ${Math.round(Number(r.ttftMs))}ms)`
    : '';
  const provider = safeLine(r.provider || 'unknown', 24);
  const account = safeLine(r.account || r.accountId || '-', 48);
  const model = safeLine(r.finalModel || r.requestedModel || '-', 64);
  const clientTag = r.client ? `  [${safeLine(r.client, 32)}]` : '';
  const inTok = Number.isFinite(Number(r.inputTokens)) ? Math.round(Number(r.inputTokens)) : 0;
  const outTok = Number.isFinite(Number(r.outputTokens)) ? Math.round(Number(r.outputTokens)) : 0;
  const failoverCount = Number.isFinite(Number(r.failoverCount)) ? Math.round(Number(r.failoverCount)) : 0;
  const failoverBadge = failoverCount > 0
    ? `  (failover: ${safeLine(r.failoverReason || 'retry', 48)} x${failoverCount})`
    : '';

  return `${time}  ${statusStr}  ${duration}${ttft}  ${provider}  ${account}  ${model}${clientTag}  tok:${inTok}/${outTok}${failoverBadge}`;
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function emitRecord(rec, { json, color, io }) {
  if (json) {
    writeJson(rec, io, { compact: true });
  } else {
    io.stdout.write(`${formatLogEvent(rec, { color })}\n`);
  }
}

function extractEventRecords(eventName, rawData) {
  let parsed;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return [];
  }
  if (eventName === 'snapshot') {
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.requests)) return parsed.requests;
    if (Array.isArray(parsed?.items)) return parsed.items;
    return [];
  }
  if (eventName === 'heartbeat' || eventName === 'ping') return [];
  if (parsed && typeof parsed === 'object') {
    if (parsed.record && typeof parsed.record === 'object') return [parsed.record];
    return [parsed];
  }
  return [];
}

/**
 * Execute live filtered SSE tailing (`GET /api/inspector/stream`) or snapshot
 * listing (`--no-follow` -> `GET /api/inspector/requests`).
 */
export async function runLogs(argv = [], deps = {}) {
  const io = deps.io || process;
  const opts = parseLogsArgs(argv);

  if (opts.help) {
    io.stdout.write(
      'Usage: agent-lb logs [--url URL] [--model M] [--account A] [--status 2xx|429] [--client C]\n'
        + '                     [--provider anthropic|codex|agy] [--failover-only] [--failover-reason R]\n'
        + '                     [--min-ttft MS] [--min-latency MS] [--q TEXT] [--limit N] [--since ID]\n'
        + '                     [--no-follow] [--json] [--color]\n',
    );
    return 0;
  }

  let client = deps.client || null;
  if (!client) {
    let cfg = null;
    try {
      const loader = deps.configLoader || (() => loadConfig({ applyProxy: false }));
      cfg = await loader();
    } catch {
      cfg = {};
    }
    client = await createRemoteClient({
      url: opts.url,
      config: cfg,
      configPath: deps.configPath ?? getConfigPath(),
      env: deps.env || process.env,
      argv,
      fetchImpl: deps.fetchImpl || globalThis.fetch,
      promptFn: deps.promptFn || null,
      isTTY: deps.isTTY,
      json: opts.json,
      io,
      statFn: deps.statFn,
    });
  }

  if (!opts.follow) {
    const query = { ...opts.query };
    if (opts.since != null) query.lastEventId = opts.since;
    const payload = await client.request('GET', '/api/inspector/requests', { query });
    const records = Array.isArray(payload?.requests)
      ? payload.requests
      : Array.isArray(payload?.items)
        ? payload.items
        : [];
    for (const rec of records) {
      emitRecord(rec, { json: opts.json, color: opts.color, io });
    }
    return 0;
  }

  const sleepFn = deps.sleepFn || defaultSleep;
  const maxReconnects = deps.maxReconnects ?? Number.POSITIVE_INFINITY;
  const internalController = deps.signal ? null : new AbortController();
  const signal = deps.signal || internalController.signal;

  const onSig = () => {
    internalController?.abort();
  };
  if (internalController && deps.attachSignals !== false) {
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
  }

  let lastEventId = opts.since;
  let backoffMs = MIN_BACKOFF_MS;
  let reconnects = 0;

  writeDiag(`[AgentLB] streaming inspector logs from ${client.baseUrl}/api/inspector/stream`, io);

  try {
    while (!signal.aborted) {
      try {
        for await (const frame of client.openSse('/api/inspector/stream', {
          query: opts.query,
          lastEventId,
          signal,
        })) {
          backoffMs = MIN_BACKOFF_MS;
          reconnects = 0;
          if (frame.id !== null && frame.id !== '') {
            lastEventId = frame.id;
          }
          const records = extractEventRecords(frame.event, frame.data);
          for (const rec of records) {
            if (rec?.id != null) lastEventId = rec.id;
            emitRecord(rec, { json: opts.json, color: opts.color, io });
          }
          if (signal.aborted) break;
        }
        if (signal.aborted) break;
        reconnects += 1;
        if (reconnects > maxReconnects) break;
        writeDiag(`[AgentLB] stream closed; reconnecting in ${backoffMs}ms...`, io);
        await sleepFn(backoffMs, signal);
        backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
      } catch (err) {
        if (signal.aborted || err?.code === 'ABORTED' || err?.name === 'AbortError') break;
        if (NON_RETRYABLE_CODES.has(err?.code)) throw err;
        reconnects += 1;
        if (reconnects > maxReconnects) break;
        writeDiag(
          `[AgentLB] stream interrupted (${safeLine(err?.message || String(err), 140)}); reconnecting in ${backoffMs}ms...`,
          io,
        );
        await sleepFn(backoffMs, signal);
        backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
      }
    }
  } finally {
    if (internalController && deps.attachSignals !== false) {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }
  }

  return 0;
}

/** CLI command entrypoint for `agent-lb logs` / `agent-lb tail`. */
export async function logsCommand(argv = [], deps = {}) {
  const io = deps.io || process;
  const json = Array.isArray(argv) && argv.includes('--json');
  try {
    return await runLogs(argv, deps);
  } catch (err) {
    const message = safeLine(err?.message || String(err), 240);
    const code = err?.code || 'LOGS_ERROR';
    if (json) {
      writeJson({ ok: false, error: message, code }, io, { compact: true });
    }
    writeDiag(`[AgentLB] logs failed: ${message}`, io);
    return 1;
  }
}
