// @ts-check
// Transparent HTTP forward proxy and account-bound stream relay helpers
// extracted from src/server.js (Phase 27, ARCH-01).

import http from "node:http";
import https from "node:https";
import { safeKeyEqual, CLIENT_METADATA_HEADERS } from "./access-control.js";
import {
  forwardRefusal,
  guardedLookup,
  FORBIDDEN_FORWARD,
} from "./forward-target.js";
import { describeConnectError } from "./proxy-helpers.js";
import { tunnelTls } from "./sx.js";

export const HOP_BY_HOP_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
  "proxy-authenticate",
]);

// Response header names that are connection-specific and thus illegal on an
// HTTP/2 response (Node's Http2ServerResponse.writeHead rejects them). Also
// hop-by-hop on h1, so stripping them is correct on both paths.
export const CONNECTION_SPECIFIC_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
  "te",
  "trailer",
]);

/**
 * Per-request https.Agent tunneled through sx.org — one-shot (no keep-alive
 * reuse, matching upstream-fetch.js's proxiedFetch), so a fresh sx tunnel is
 * dialed for this connection only.
 *
 * @param {any} sx
 * @param {string} targetHost
 */
export function sxAgent(sx, targetHost) {
  const proxy = sx.getProxy();
  const agent = new https.Agent({ keepAlive: false });
  /** @type {any} */ (agent).createConnection = (_options, cb) => {
    tunnelTls({
      proxy,
      targetHost,
      targetPort: 443,
      tlsOptions: sx.tlsOptions || {},
    })
      .then((sock) => cb(null, sock))
      .catch((err) => cb(err));
    return undefined;
  };
  return agent;
}

/**
 * Account-bound relays retain the client's upstream identity, but proxy
 * credentials and the dashboard session belong only to this hop.
 *
 * @param {string} key
 * @param {any} value
 * @param {any} proxyConfig
 */
export function relayHeaderValue(key, value, proxyConfig) {
  if (key === "cookie") {
    const cookies = String(value)
      .split(";")
      .map((part) => part.trim())
      .filter(
        (part) => part && part.split("=", 1)[0].trim() !== "agentlb_session",
      );
    return cookies.length ? cookies.join("; ") : undefined;
  }
  if (key === "authorization" && typeof value === "string") {
    const bearer = /^Bearer\s+(\S+)$/i.exec(value)?.[1];
    if (
      bearer &&
      (safeKeyEqual(bearer, proxyConfig?.apiKey) ||
        proxyConfig?.clientKeys?.some((entry) =>
          safeKeyEqual(bearer, entry.key),
        ))
    ) {
      return undefined;
    }
  }
  return value;
}

/**
 * Relay a request to upstream with the client's OWN headers intact (including
 * its authorization) — used for Remote Control (/v1/code/*) and client
 * identity endpoints (/api/oauth/*).
 *
 * @param {any} req
 * @param {any} res
 * @param {string} upstream
 * @param {any} sx
 * @param {any} proxyConfig
 */
export function relayStream(req, res, upstream, sx, proxyConfig) {
  const target = new URL(`${upstream}${req.url}`);
  /** @type {Record<string, any>} */
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    if (
      lk.startsWith(":") ||
      HOP_BY_HOP_HEADERS.has(lk) ||
      lk === "accept-encoding"
    ) {
      continue;
    }
    // Proxy-only headers never belong to the upstream identity.
    if (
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
  /** @param {http.IncomingMessage} upstreamRes */
  const onUpstreamResponse = (upstreamRes) => {
    /** @type {Record<string, any>} */
    const responseHeaders = {};
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (
        CONNECTION_SPECIFIC_HEADERS.has(key) ||
        key === "content-encoding" ||
        key === "content-length"
      ) {
        continue;
      }
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.statusCode, responseHeaders);
    upstreamRes.pipe(res);
    upstreamRes.on("aborted", () => res.destroy());
    upstreamRes.on("error", () => res.destroy());
  };
  const upstreamReq =
    target.protocol === "http:"
      ? http.request(
          target,
          { method: req.method, headers, agent },
          onUpstreamResponse,
        )
      : https.request(
          target,
          { method: req.method, headers, agent },
          onUpstreamResponse,
        );

  upstreamReq.on("error", (err) => {
    console.error(
      "[AgentLB] Remote Control relay error:",
      describeConnectError(err),
    );
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: { type: "proxy_error", message: "Upstream unreachable" },
        }),
      );
    } else {
      res.destroy();
    }
  });
  res.on("close", () => upstreamReq.destroy());

  if (["GET", "HEAD"].includes(req.method)) upstreamReq.end();
  else req.pipe(upstreamReq);
}

/**
 * Transparent plain-HTTP forward proxy for absolute-form requests
 * (`GET http://host/path`) with SSRF/loopback refusal and DNS-rebinding guard.
 *
 * @param {any} req
 * @param {any} res
 */
export function relayHttpForward(req, res) {
  /** @type {URL} */
  let target;
  try {
    target = new URL(req.url);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Malformed forward-proxy URL",
        },
      }),
    );
    return;
  }

  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  /** @param {string} why */
  const refuse = (why) => {
    console.error(`[AgentLB] HTTP forward to ${target.host} refused: ${why}`);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: "permission_error",
          message: `Forward to ${target.host} refused: ${why}`,
        },
      }),
    );
  };
  const refused = forwardRefusal(hostname, null, req.socket);
  if (refused) {
    refuse(refused);
    return;
  }

  /** @type {Record<string, any>} */
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    if (
      lk.startsWith(":") ||
      HOP_BY_HOP_HEADERS.has(lk) ||
      lk === "proxy-connection"
    ) {
      continue;
    }
    if (
      lk === "x-api-key" ||
      lk === "proxy-authorization" ||
      CLIENT_METADATA_HEADERS.has(lk)
    ) {
      continue;
    }
    headers[key] = value;
  }

  /** @param {http.IncomingMessage} upstreamRes */
  const onForwardResponse = (upstreamRes) => {
    /** @type {Record<string, any>} */
    const responseHeaders = {};
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (CONNECTION_SPECIFIC_HEADERS.has(key)) continue;
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.statusCode, responseHeaders);
    upstreamRes.pipe(res);
    upstreamRes.on("aborted", () => res.destroy());
    upstreamRes.on("error", () => res.destroy());
  };
  const lookup = /** @type {any} */ (guardedLookup(req.socket));
  const upstreamReq =
    target.protocol === "http:"
      ? http.request(
          target,
          { method: req.method, headers, lookup },
          onForwardResponse,
        )
      : https.request(
          target,
          { method: req.method, headers, lookup },
          onForwardResponse,
        );
  upstreamReq.on("error", (/** @type {any} */ err) => {
    if (err.code === FORBIDDEN_FORWARD) {
      refuse(err.message);
      return;
    }
    console.error(
      `[AgentLB] HTTP forward to ${target.host} failed:`,
      describeConnectError(err),
    );
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: { type: "proxy_error", message: "Upstream unreachable" },
        }),
      );
    }
  });
  res.on("close", () => upstreamReq.destroy());
  if (["GET", "HEAD"].includes(req.method)) upstreamReq.end();
  else req.pipe(upstreamReq);
}
