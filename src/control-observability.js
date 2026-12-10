// Control-plane sub-router for live request/failover inspector (HTTP + SSE),
// 24h/7d analytics rollups, structured alerts, alert notification config, and
// synthetic test alert delivery (`OBS-01`..`OBS-05`).
// Caller MUST enforce managementPath admin RBAC, Sec-Fetch-Site CSRF, and
// Cache-Control: no-store BEFORE dispatching here.

import {
  atomicConfigUpdate,
  validateConfigCandidate,
  AGENTLB_INVALID_CONFIG,
} from "./config.js";
import { readControlBody } from "./control-body.js";
import { parseInspectorFilter } from "./request-inspector.js";
import {
  redactAlertConfig,
  mergeAlertConfigSecrets,
} from "./alert-notifier.js";
import {
  buildBillingExport,
  formatBillingCsv,
  formatBillingJson,
} from "./billing-export.js";
import { computeFleetCapacity } from "./fleet-capacity.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_TEST_CHANNELS = new Set(["all", "smtp", "webhook"]);

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKey(value, seen = new Set()) {
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasForbiddenKey(item, seen)) return true;
    }
    return false;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKey(value[key], seen)) return true;
  }
  return false;
}

async function readJsonObject(req, res) {
  let body;
  try {
    const raw = await readControlBody(req);
    body = JSON.parse(raw || "{}");
  } catch (err) {
    const tooLarge = err?.message === "body too large";
    sendJson(res, tooLarge ? 413 : 400, {
      ok: false,
      error: tooLarge ? "request body too large" : "invalid request body",
    });
    return { ok: false, body: null };
  }
  if (!isPlainObject(body)) {
    sendJson(res, 400, { ok: false, error: "invalid request body" });
    return { ok: false, body: null };
  }
  return { ok: true, body };
}

function isInvalidConfigError(err) {
  return err?.code === AGENTLB_INVALID_CONFIG || err?.statusCode === 400;
}

function replaceObjectContents(target, source) {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(source, key)) delete target[key];
  }
  Object.assign(target, source);
}

function getSearchParams(req) {
  return new URL(req.url || "/", "http://localhost").searchParams;
}

/**
 * Dispatch observability, analytics, alerts, and notification config endpoints.
 * Returns `true` if handled, `false` otherwise.
 */
export async function handleObservabilityControl({
  req,
  res,
  normApiPath,
  requestInspector = null,
  analyticsStore = null,
  alertEngine = null,
  alertNotifier = null,
  accountManager = null,
  getAgyAccounts = null,
  config = null,
  invalidateStatusCache = null,
}) {
  // ── GET /api/fleet/capacity (OBS-32-02) ─────────────────────
  if (
    req.method === "GET" &&
    (normApiPath === "/api/fleet/capacity" || normApiPath === "/fleet/capacity")
  ) {
    const agyAccounts =
      typeof getAgyAccounts === "function" ? getAgyAccounts() : [];
    const capacity = computeFleetCapacity({
      accountManager,
      agyAccounts,
    });
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify({ ok: true, ...capacity }));
    return true;
  }

  // ── GET /api/inspector/requests ─────────────────────────────
  if (
    req.method === "GET" &&
    (normApiPath === "/api/inspector/requests" ||
      normApiPath === "/inspector/requests")
  ) {
    if (!requestInspector) {
      sendJson(res, 503, { ok: false, error: "request inspector unavailable" });
      return true;
    }
    const searchParams = getSearchParams(req);
    const filter = parseInspectorFilter(searchParams);
    const result = requestInspector.query(filter);
    sendJson(res, 200, {
      ok: true,
      ...result,
      stats: requestInspector.stats(),
    });
    return true;
  }

  // ── GET /api/inspector/stream (SSE) ─────────────────────────
  if (
    req.method === "GET" &&
    (normApiPath === "/api/inspector/stream" ||
      normApiPath === "/inspector/stream")
  ) {
    if (!requestInspector) {
      sendJson(res, 503, { ok: false, error: "request inspector unavailable" });
      return true;
    }
    const searchParams = getSearchParams(req);
    const filter = parseInspectorFilter(searchParams);
    const subResult = requestInspector.subscribe(req, res, {
      filter,
      lastEventId: filter.lastEventId,
    });
    if (!subResult.ok) {
      res.writeHead(subResult.status || 503, {
        "Content-Type": "application/json",
        "Retry-After": String(subResult.retryAfterSec || 5),
      });
      res.end(
        JSON.stringify({
          ok: false,
          error:
            subResult.error || "too many active inspector stream subscribers",
        }),
      );
    }
    return true;
  }

  // ── GET /api/analytics/export ───────────────────────────────
  if (
    req.method === "GET" &&
    (normApiPath === "/api/analytics/export" ||
      normApiPath === "/analytics/export")
  ) {
    if (!analyticsStore) {
      sendJson(res, 503, { ok: false, error: "analytics store unavailable" });
      return true;
    }
    const searchParams = getSearchParams(req);
    const rawFormat = (searchParams.get("format") || "csv").trim().toLowerCase();
    if (rawFormat !== "csv" && rawFormat !== "json") {
      sendJson(res, 400, { ok: false, error: "format must be 'csv' or 'json'" });
      return true;
    }
    const range = searchParams.has("range")
      ? searchParams.get("range")
      : undefined;
    const windowParam = searchParams.has("window")
      ? searchParams.get("window")
      : undefined;
    const account = searchParams.get("account") || null;
    const client = searchParams.get("client") || null;
    const provider = searchParams.get("provider") || null;

    let snapshot;
    try {
      snapshot = analyticsStore.query({
        range,
        window: windowParam,
        account,
        client,
        provider,
      });
    } catch (err) {
      if (err instanceof RangeError) {
        sendJson(res, 400, { ok: false, error: err.message });
        return true;
      }
      throw err;
    }

    const exportPayload = buildBillingExport({
      analyticsSnapshot: snapshot,
      filters: { account, client, provider },
    });
    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `agent-lb-usage-${exportPayload.window}-${dateStamp}.${rawFormat}`;

    try {
      if (rawFormat === "csv") {
        const csv = formatBillingCsv(exportPayload);
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Disposition": `attachment; filename="${filename}"`,
        });
        res.end(csv);
      } else {
        const jsonBody = formatBillingJson(exportPayload);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Disposition": `attachment; filename="${filename}"`,
        });
        res.end(jsonBody);
      }
    } catch (err) {
      if (err instanceof RangeError) {
        sendJson(res, 413, { ok: false, error: err.message });
        return true;
      }
      throw err;
    }
    return true;
  }

  // ── GET /api/analytics ──────────────────────────────────────
  if (
    req.method === "GET" &&
    (normApiPath === "/api/analytics" || normApiPath === "/analytics")
  ) {
    if (!analyticsStore) {
      sendJson(res, 503, { ok: false, error: "analytics store unavailable" });
      return true;
    }
    const searchParams = getSearchParams(req);
    const range = searchParams.has("range")
      ? searchParams.get("range")
      : undefined;
    const windowParam = searchParams.has("window")
      ? searchParams.get("window")
      : undefined;
    const account = searchParams.get("account") || null;
    const client = searchParams.get("client") || null;
    const project = searchParams.get("project") || null;
    const provider = searchParams.get("provider") || null;

    try {
      const payload = analyticsStore.query({
        range,
        window: windowParam,
        account,
        client,
        project,
        provider,
      });
      sendJson(res, 200, payload);
    } catch (err) {
      if (err instanceof RangeError) {
        sendJson(res, 400, { ok: false, error: err.message });
        return true;
      }
      throw err;
    }
    return true;
  }

  // ── GET /api/alerts ─────────────────────────────────────────
  if (req.method === "GET" && normApiPath === "/api/alerts") {
    const alerts = alertEngine ? alertEngine.evaluate() : [];
    sendJson(res, 200, {
      ok: true,
      alerts,
      evaluatedAt: new Date().toISOString(),
      firingCount: alerts.filter((a) => a.firing).length,
    });
    return true;
  }

  // ── GET /api/alerts/config ──────────────────────────────────
  if (
    req.method === "GET" &&
    (normApiPath === "/api/alerts/config" || normApiPath === "/alerts/config")
  ) {
    sendJson(res, 200, {
      ok: true,
      config: redactAlertConfig(config?.alerts),
      notifier: alertNotifier?.stats?.() || null,
    });
    return true;
  }

  // ── POST /api/alerts/config ─────────────────────────────────
  if (
    req.method === "POST" &&
    (normApiPath === "/api/alerts/config" || normApiPath === "/alerts/config")
  ) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;
    const body = parsed.body;
    if (hasForbiddenKey(body)) {
      sendJson(res, 400, { ok: false, error: "invalid request body" });
      return true;
    }

    let updated;
    try {
      updated = await atomicConfigUpdate((disk) => {
        const candidate = structuredClone(disk);
        candidate.alerts = mergeAlertConfigSecrets(body, disk.alerts);
        validateConfigCandidate(candidate);
        replaceObjectContents(disk, candidate);
      });
    } catch (err) {
      if (isInvalidConfigError(err)) {
        sendJson(res, 400, { ok: false, error: err.message });
        return true;
      }
      throw err;
    }

    // Apply live ONLY after fail-closed validation and atomic disk write succeeded.
    if (config && typeof config === "object") {
      config.alerts =
        updated?.alerts !== undefined
          ? structuredClone(updated.alerts)
          : undefined;
    }
    alertEngine?.configure?.(config?.alerts?.thresholds || {});
    alertNotifier?.configure?.(config?.alerts || null, config);
    invalidateStatusCache?.();

    sendJson(res, 200, {
      ok: true,
      config: redactAlertConfig(config?.alerts),
      notifier: alertNotifier?.stats?.() || null,
    });
    return true;
  }

  // ── POST /api/alerts/test ───────────────────────────────────
  if (
    req.method === "POST" &&
    (normApiPath === "/api/alerts/test" || normApiPath === "/alerts/test")
  ) {
    if (!alertNotifier) {
      sendJson(res, 503, { ok: false, error: "alert notifier unavailable" });
      return true;
    }
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;
    const body = parsed.body;
    if (hasForbiddenKey(body)) {
      sendJson(res, 400, { ok: false, error: "invalid request body" });
      return true;
    }

    const channel = body.channel === undefined ? "all" : body.channel;
    if (typeof channel !== "string" || !VALID_TEST_CHANNELS.has(channel)) {
      sendJson(res, 400, {
        ok: false,
        error: "channel must be 'all', 'smtp', or 'webhook'",
      });
      return true;
    }

    const webhookId = body.webhookId === undefined ? null : body.webhookId;
    if (webhookId !== null && typeof webhookId !== "string") {
      sendJson(res, 400, {
        ok: false,
        error: "webhookId must be a string",
      });
      return true;
    }

    const result = await alertNotifier.sendTestAlert({ channel, webhookId });
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
