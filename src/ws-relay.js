// @ts-check
// WebSocket upgrade auth, Codex WS refusal, and raw upgrade relay helpers
// extracted from src/server.js (Phase 27, ARCH-01).

import http from "node:http";
import https from "node:https";
import {
  loopbackExempt,
  tailnetExempt,
  resolveClientAuth,
  CLIENT_METADATA_HEADERS,
} from "./access-control.js";
import {
  CONNECTION_SPECIFIC_HEADERS,
  relayHeaderValue,
  sxAgent,
} from "./http-forward-relay.js";
import { providerForPath } from "./provider.js";
import { describeConnectError } from "./proxy-helpers.js";
import { isLocalHostHeader } from "./request-origin.js";
import { safeLine } from "./safe-text.js";

/**
 * The key gate for a WebSocket upgrade, in the shape of the CONNECT one.
 *
 * @param {any} req
 * @param {any} socket
 * @param {any} proxyConfig
 */
export function resolveUpgradeAuth(req, socket, proxyConfig) {
  const auth = resolveClientAuth(proxyConfig, req?.headers?.["x-api-key"]);
  if (auth.ok || req?.headers?.["x-api-key"]) return auth;
  if (
    !loopbackExempt(req?.headers, socket?.remoteAddress, proxyConfig) &&
    !tailnetExempt(req?.headers, socket?.remoteAddress, proxyConfig)
  ) {
    return auth;
  }
  const bindHost = proxyConfig?.host;
  const origin = req?.headers?.origin;
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      return auth;
    }
    if (
      !isLocalHostHeader(
        originHost,
        bindHost,
        proxyConfig?.allowedHosts,
        proxyConfig,
      )
    ) {
      return auth;
    }
  }
  if (
    !isLocalHostHeader(
      req?.headers?.host,
      bindHost,
      proxyConfig?.allowedHosts,
      proxyConfig,
    )
  ) {
    return auth;
  }
  return { ok: true, client: null };
}

/**
 * Refuse a Codex WebSocket handshake (426 Upgrade Required) so Codex falls
 * back to HTTP where selection, token injection, and failover run.
 *
 * @param {any} req
 * @param {any} socket
 * @param {(msg: string) => void} [log]
 */
export function refuseCodexWebSocket(req, socket, log = console.log) {
  let path;
  try {
    path = new URL(req?.url || "/", "http://proxy.invalid").pathname;
  } catch {
    path = req?.url || "";
  }
  if (providerForPath(path) !== "codex") return false;
  log(
    `[AgentLB] Codex WebSocket ${safeLine(path)} refused (426) — Codex is served over HTTP; set supports_websockets = false`,
  );
  try {
    socket.write(
      "HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
  } catch {
    /* client already gone */
  }
  socket.destroy();
  return true;
}

/**
 * Relay a WebSocket upgrade (e.g. Remote Control's `/v1/session_ingress/ws/*`)
 * to upstream with the client's own headers intact.
 *
 * @param {any} req
 * @param {any} socket
 * @param {Buffer | Uint8Array | null | undefined} head
 * @param {string} upstream
 * @param {any} sx
 * @param {{ client?: string | null, clientUsage?: any, log?: (msg: string) => void, proxyConfig?: any, onRecord?: (() => void) | null }} [opts]
 */
export function relayUpgrade(
  req,
  socket,
  head,
  upstream,
  sx,
  {
    client = null,
    clientUsage = null,
    log = console.log,
    proxyConfig = null,
    onRecord = null,
  } = {},
) {
  const target = new URL(`${upstream}${req.url}`);
  const tag = client ? `[${safeLine(client, 64)}] ` : "";
  const path = safeLine(req.url);
  /** @type {Record<string, any>} */
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    if (
      lk.startsWith(":") ||
      lk === "host" ||
      lk === "x-api-key" ||
      lk === "proxy-authorization" ||
      CLIENT_METADATA_HEADERS.has(lk)
    ) {
      continue;
    }
    const forwarded = relayHeaderValue(lk, value, proxyConfig);
    if (forwarded !== undefined) headers[key] = forwarded;
  }

  const useProxy = !!(sx?.useByDefault() && sx.isProvisioned());
  const agent = useProxy ? sxAgent(sx, target.hostname) : undefined;
  const upstreamReq =
    target.protocol === "http:"
      ? http.request(target, { method: req.method, headers, agent })
      : https.request(target, { method: req.method, headers, agent });

  upstreamReq.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
    const headerLines = Object.entries(upstreamRes.headers)
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
      .join("\r\n");
    socket.write(
      `HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage}\r\n${headerLines}\r\n\r\n`,
    );
    if (upstreamHead?.length) socket.write(upstreamHead);
    if (head?.length) upstreamSocket.write(head);
    socket.pipe(upstreamSocket);
    upstreamSocket.pipe(socket);
    if (client && clientUsage) {
      clientUsage.record(client, { connections: 1 });
      onRecord?.();
    }
    const opened = Date.now();
    log(`[AgentLB] ${tag}WebSocket ${path} connected`);
    socket.once("close", () =>
      log(
        `[AgentLB] ${tag}WebSocket ${path} closed (${((Date.now() - opened) / 1000).toFixed(1)}s)`,
      ),
    );
    socket.on("end", () => upstreamSocket.destroy());
    upstreamSocket.on("end", () => socket.destroy());
    socket.on("close", () => upstreamSocket.destroy());
    upstreamSocket.on("close", () => socket.destroy());
    upstreamSocket.on("error", () => socket.destroy());
  });

  upstreamReq.on("response", (upstreamRes) => {
    log(
      `[AgentLB] ${tag}WebSocket ${path} refused by upstream (${upstreamRes.statusCode})`,
    );
    const headerLines = Object.entries(upstreamRes.headers)
      .filter(
        ([k]) =>
          !CONNECTION_SPECIFIC_HEADERS.has(k.toLowerCase()) &&
          k.toLowerCase() !== "content-length",
      )
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
      .join("\r\n");
    try {
      socket.write(
        `HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage}\r\n${headerLines}\r\nConnection: close\r\n\r\n`,
      );
    } catch {
      /* already gone */
    }
    upstreamRes.resume();
    socket.destroy();
  });

  upstreamReq.on("error", (err) => {
    console.error(
      "[AgentLB] Remote Control WebSocket relay error:",
      describeConnectError(err),
    );
    socket.destroy();
  });
  socket.on("error", () => upstreamReq.destroy());

  upstreamReq.end();
}
