// @ts-check
// Request log configuration, bounded streaming file writer, retention sweep,
// header redaction, and non-stream timeout helpers extracted from src/server.js
// (Phase 27, ARCH-01).

import { createWriteStream } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { SENSITIVE_HEADER_NAMES } from "./access-control.js";
import { BodyWriter, truncationNote } from "./request-log.js";

const LOG_LEVELS = new Set(["off", "headers", "body"]);
export const DEFAULT_LOG_LEVEL = "body";
export const DEFAULT_LOG_MAX_BODY_BYTES = 262_144;
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024;

const LOG_FILE_RE =
  /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.(\d{3})_\d{5,}\.log$/;
export const LOG_SWEEP_INTERVAL_MS = 10 * 60_000;
const DEFAULT_LOG_RETENTION_HOURS = 72;
const DEFAULT_NONSTREAM_HEADERS_TIMEOUT_MS = 600_000;

let logFileSeq = 0;

/**
 * Local timestamp prefix used for per-request log filenames.
 */
export function logTimestamp() {
  const d = new Date();
  /**
   * @param {number} n
   * @param {number} [w]
   */
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/**
 * @param {any} config
 */
export function resolveLogLevel(config) {
  const level = config?.logLevel;
  return LOG_LEVELS.has(level) ? level : DEFAULT_LOG_LEVEL;
}

/**
 * @param {any} config
 */
export function resolveLogMaxBodyBytes(config) {
  const raw = config?.logMaxBodyBytes;
  const max = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (max === 0) return 0;
  return Number.isFinite(max) && max > 0 ? max : DEFAULT_LOG_MAX_BODY_BYTES;
}

/**
 * @param {any} config
 */
export function resolveMaxBodyBytes(config) {
  const raw = config?.proxy?.maxBodyBytes;
  const max = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (max === 0) return Infinity;
  return Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_BODY_BYTES;
}

/**
 * @param {any} config
 */
export function resolveLogRetentionHours(config) {
  const raw = config?.logRetentionHours;
  const hours =
    typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (hours === 0) return 0;
  return Number.isFinite(hours) && hours > 0
    ? hours
    : DEFAULT_LOG_RETENTION_HOURS;
}

/**
 * Delete expired request logs from `logDir`, returning how many were removed.
 *
 * @param {string} logDir
 * @param {number} retentionHours
 * @param {number} [now]
 */
export async function sweepRequestLogs(
  logDir,
  retentionHours,
  now = Date.now(),
) {
  if (!(retentionHours > 0)) return 0;
  const cutoff = now - retentionHours * 3600_000;
  let entries;
  try {
    entries = await readdir(logDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const m = LOG_FILE_RE.exec(entry.name);
    if (!m) continue;
    const started = new Date(
      +m[1],
      +m[2] - 1,
      +m[3],
      +m[4],
      +m[5],
      +m[6],
      +m[7],
    ).getTime();
    if (!(started < cutoff)) continue;
    const path = join(logDir, entry.name);
    try {
      const { mtimeMs } = await stat(path);
      if (!(mtimeMs < cutoff)) continue;
    } catch {
      continue;
    }
    try {
      await unlink(path);
      removed++;
    } catch {
      /* already gone, or a concurrent sweep won the race */
    }
  }
  return removed;
}

/**
 * Open a 0600 streaming per-request log file with bounded body truncation.
 *
 * @param {string} logDir
 * @param {any} _reqId
 * @param {{ level?: string, maxBodyBytes?: number }} [opts]
 */
export function openRequestLog(
  logDir,
  _reqId,
  { level = DEFAULT_LOG_LEVEL, maxBodyBytes = DEFAULT_LOG_MAX_BODY_BYTES } = {},
) {
  const filename = `${logTimestamp()}_${String(++logFileSeq).padStart(5, "0")}.log`;
  const ws = createWriteStream(join(logDir, filename), {
    flags: "a",
    mode: 0o600,
  });
  let ended = false;
  let failed = false;
  let backlogged = false;
  /** @param {any} err */
  const fail = (err) => {
    if (failed) return;
    failed = true;
    console.error(
      `[AgentLB] Request log ${filename} abandoned: ${err.message}`,
    );
  };
  ws.on("error", fail);
  /** @param {any} s */
  const write = (s) => {
    if (ended || failed || !s) return;
    backlogged = !ws.write(Buffer.from(String(s), "latin1"));
  };
  /**
   * @template T
   * @param {() => T} fn
   * @returns {T | undefined}
   */
  const guarded = (fn) => {
    try {
      return fn();
    } catch (err) {
      fail(err);
      return undefined;
    }
  };
  const drain = () => {
    if (!backlogged || ended || failed || ws.destroyed) return null;
    return new Promise((resolve) => {
      const done = () => {
        ws.off("drain", done);
        ws.off("close", done);
        ws.off("error", done);
        backlogged = false;
        resolve(undefined);
      };
      ws.once("drain", done);
      ws.once("close", done);
      ws.once("error", done);
    });
  };
  return {
    write,
    /**
     * @param {string} label
     * @param {Buffer | null | undefined} buf
     * @param {string} [contentType]
     */
    body(label, buf, contentType) {
      guarded(() => this._body(label, buf, contentType));
    },
    /**
     * @param {string} label
     * @param {Buffer | null | undefined} buf
     * @param {string} [contentType]
     */
    _body(label, buf, contentType) {
      if (level === "headers") return;
      if (!buf || !buf.length) {
        write(`\n\n=== ${label} ===\n(empty)`);
        return;
      }
      if (maxBodyBytes > 0) {
        const half = Math.max(1, Math.floor(maxBodyBytes / 2));
        const dropped = buf.length - 2 * half;
        if (dropped > 0) {
          const head = new BodyWriter(write, label, contentType || "");
          head.chunk(buf.subarray(0, half));
          head.end();
          write(`\n${truncationNote(dropped)}\n`);
          write(buf.subarray(buf.length - half).toString("latin1"));
          return;
        }
      }
      const whole = new BodyWriter(write, label, contentType || "");
      whole.chunk(buf);
      whole.end();
    },
    /**
     * @param {string} label
     * @param {string} [contentType]
     */
    bodyWriter(label, contentType) {
      if (level === "headers") return null;
      const bw = new BodyWriter(write, label, contentType || "", maxBodyBytes);
      return {
        /** @param {Buffer} buf */
        chunk: (buf) => guarded(() => bw.chunk(buf)),
        end: () => guarded(() => bw.end()),
        drain,
      };
    },
    end() {
      if (!ended) {
        ended = true;
        if (!failed) ws.end("\n");
        else ws.destroy();
      }
    },
  };
}

/**
 * Format HTTP headers for request log output with sensitive values redacted.
 *
 * @param {any} headers
 */
export function formatHeaders(headers) {
  if (headers.entries) {
    return [...headers.entries()]
      .map(([k, v]) => {
        const name = String(k).toLowerCase();
        return `  ${k}: ${SENSITIVE_HEADER_NAMES.has(name) ? "[redacted]" : v}`;
      })
      .join("\n");
  }
  return Object.entries(headers)
    .map(([k, v]) => {
      const name = String(k).toLowerCase();
      return `  ${k}: ${SENSITIVE_HEADER_NAMES.has(name) ? "[redacted]" : v}`;
    })
    .join("\n");
}

/**
 * Headers timeout for non-streaming requests (never shorter than the general
 * upstream headers timeout).
 */
export function nonStreamHeadersTimeout() {
  const env = Number(
    process.env.AGENT_LB_UPSTREAM_NONSTREAM_HEADERS_TIMEOUT_MS,
  );
  const general = Number(process.env.AGENT_LB_UPSTREAM_HEADERS_TIMEOUT_MS);
  const base = env > 0 ? env : DEFAULT_NONSTREAM_HEADERS_TIMEOUT_MS;
  return general > base ? general : base;
}
