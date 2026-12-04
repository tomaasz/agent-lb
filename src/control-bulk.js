// Transactional bulk account operations control-plane sub-router.
// Validates every target and value upfront BEFORE mutating disk or live state,
// and keeps AGY accounts strictly read-only on `probe` (zero live probes,
// zero direct *.googleapis.com requests).
// Caller must enforce managementPath admin RBAC, Sec-Fetch-Site CSRF, and
// Cache-Control: no-store BEFORE dispatching here.

import {
  atomicConfigUpdate,
  validateConfigCandidate,
  AGENTLB_INVALID_CONFIG,
} from "./config.js";
import { readControlBody } from "./control-body.js";
import { sameIdentity } from "./identity.js";
import { stableAccountKey } from "./account-id.js";

const ALLOWED_ACTIONS = new Set([
  "enable",
  "disable",
  "priority",
  "drain",
  "undrain",
  "reset-cb",
  "probe",
]);
const CONFIG_ACTIONS = new Set(["enable", "disable", "priority"]);
const MAX_BULK_TARGETS = 200;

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

function replaceObjectContents(target, source) {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(source, key)) delete target[key];
  }
  Object.assign(target, source);
}

function resolvePoolAccount(accountManager, target, resolveAccountPin) {
  const accounts = Array.isArray(accountManager?.accounts)
    ? accountManager.accounts
    : [];
  const exact = accounts.find(
    (a) =>
      a.id === target ||
      a.name === target ||
      stableAccountKey(a) === target,
  );
  if (exact) return exact;
  if (typeof resolveAccountPin === "function") {
    const idx = resolveAccountPin(accountManager, target);
    if (idx != null && accounts[idx]) return accounts[idx];
  }
  return null;
}

function findMatchingConfigAccount(list, mgr) {
  if (!Array.isArray(list) || !mgr) return null;
  if (mgr.id) {
    const byId = list.find((entry) => entry && entry.id === mgr.id);
    if (byId) return byId;
  }
  const byIdentity = list.find((entry) => entry && sameIdentity(entry, mgr));
  if (byIdentity) return byIdentity;
  return list.find((entry) => entry && entry.name === mgr.name) || null;
}

function sanitizeAgyDiagnostics(agyAccount) {
  const d = agyAccount?.diagnostics;
  if (!d || typeof d !== "object") return null;
  return {
    status: d.status ?? null,
    routingStatus: d.routingStatus ?? null,
    checkedAt: d.checkedAt ?? null,
    nextCheckAt: agyAccount.nextCheckAt ?? null,
    failures: agyAccount.failures ?? 0,
  };
}

/**
 * Handle transactional `POST /api/accounts/bulk` (and `/accounts/bulk`).
 * Returns `true` if handled, `false` otherwise.
 */
export async function handleBulkAccountControl({
  req,
  res,
  normApiPath,
  accountManager,
  config,
  hooks = {},
  agyFactory = null,
  resolveAccountPin = null,
  invalidateStatusCache = null,
}) {
  if (
    req.method !== "POST" ||
    (normApiPath !== "/api/accounts/bulk" && normApiPath !== "/accounts/bulk")
  ) {
    return false;
  }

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
    return true;
  }

  if (!isPlainObject(body)) {
    sendJson(res, 400, { ok: false, error: "invalid request body" });
    return true;
  }

  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (!ALLOWED_ACTIONS.has(action)) {
    sendJson(res, 400, {
      ok: false,
      error: `invalid bulk action "${action}"`,
    });
    return true;
  }

  if (!Array.isArray(body.accounts) || body.accounts.length === 0) {
    sendJson(res, 400, {
      ok: false,
      error: '"accounts" must be a non-empty array of account identifiers',
    });
    return true;
  }

  if (body.accounts.length > MAX_BULK_TARGETS) {
    sendJson(res, 400, {
      ok: false,
      error: `bulk operation exceeds maximum of ${MAX_BULK_TARGETS} targets`,
    });
    return true;
  }

  const uniqueTargets = [];
  const seenTargets = new Set();
  for (const rawTarget of body.accounts) {
    if (typeof rawTarget !== "string" || !rawTarget.trim()) {
      sendJson(res, 400, {
        ok: false,
        error: "every entry in accounts must be a non-empty string",
      });
      return true;
    }
    const trimmed = rawTarget.trim();
    if (!seenTargets.has(trimmed)) {
      seenTargets.add(trimmed);
      uniqueTargets.push(trimmed);
    }
  }

  if (action === "priority") {
    if (typeof body.value !== "number" || !Number.isSafeInteger(body.value)) {
      sendJson(res, 400, {
        ok: false,
        error: 'priority action requires a finite safe integer "value"',
      });
      return true;
    }
  }
  if (
    action === "reset-cb" &&
    body.family !== undefined &&
    body.family !== null &&
    (typeof body.family !== "string" || !body.family.trim())
  ) {
    sendJson(res, 400, {
      ok: false,
      error: 'reset-cb "family" must be a non-empty string',
    });
    return true;
  }
  if (
    action === "drain" &&
    body.reason !== undefined &&
    body.reason !== null &&
    typeof body.reason !== "string"
  ) {
    sendJson(res, 400, {
      ok: false,
      error: 'drain "reason" must be a string',
    });
    return true;
  }

  // Upfront target resolution — abort with zero mutations if any target fails.
  let agyList = [];
  try {
    const agy = agyFactory?.();
    const list = agy?.store?.list?.();
    if (Array.isArray(list)) agyList = list;
  } catch {
    agyList = [];
  }

  const resolved = [];
  const seenPoolAccounts = new Set();
  const seenAgyIds = new Set();

  for (const target of uniqueTargets) {
    const poolAcct = resolvePoolAccount(
      accountManager,
      target,
      resolveAccountPin,
    );
    if (poolAcct) {
      if (!seenPoolAccounts.has(poolAcct)) {
        seenPoolAccounts.add(poolAcct);
        resolved.push({ kind: "pool", target, account: poolAcct });
      }
      continue;
    }

    const agyMatch = agyList.find(
      (a) =>
        a &&
        (a.id === target ||
          a.email === target ||
          (typeof a.name === "string" && a.name === target)),
    );
    if (agyMatch) {
      if (action !== "probe") {
        sendJson(res, 400, {
          ok: false,
          error: `AGY account "${target}" cannot be mutated via bulk action "${action}"`,
        });
        return true;
      }
      if (!seenAgyIds.has(agyMatch.id)) {
        seenAgyIds.add(agyMatch.id);
        resolved.push({ kind: "agy", target, agyAccount: agyMatch });
      }
      continue;
    }

    sendJson(res, 404, {
      ok: false,
      error: `unknown account target: "${target}"`,
    });
    return true;
  }

  // ── Config-persisted actions: enable, disable, priority ────
  if (CONFIG_ACTIONS.has(action)) {
    try {
      await atomicConfigUpdate((disk) => {
        const candidate = structuredClone(disk);
        if (Array.isArray(candidate.accounts)) {
          for (const item of resolved) {
            const diskAcct = findMatchingConfigAccount(
              candidate.accounts,
              item.account,
            );
            if (!diskAcct) continue;
            if (action === "enable") diskAcct.disabled = false;
            else if (action === "disable") diskAcct.disabled = true;
            else if (action === "priority") diskAcct.priority = body.value;
          }
        }
        validateConfigCandidate(candidate);
        replaceObjectContents(disk, candidate);
      });
    } catch (err) {
      if (err?.code === AGENTLB_INVALID_CONFIG || err?.statusCode === 400) {
        sendJson(res, 400, { ok: false, error: err.message });
        return true;
      }
      throw err;
    }

    const results = [];
    for (const item of resolved) {
      const mgr = item.account;
      const cfgAcct = findMatchingConfigAccount(config?.accounts, mgr);
      if (action === "enable") {
        mgr.disabled = false;
        if (cfgAcct) cfgAcct.disabled = false;
      } else if (action === "disable") {
        mgr.disabled = true;
        if (cfgAcct) cfgAcct.disabled = true;
      } else if (action === "priority") {
        mgr.priority = body.value;
        if (cfgAcct) cfgAcct.priority = body.value;
      }
      results.push({
        target: item.target,
        id: mgr.id || null,
        name: mgr.name,
        provider: mgr.provider || "anthropic",
        ok: true,
        disabled: Boolean(mgr.disabled),
        priority: mgr.priority ?? 0,
      });
    }

    accountManager.selectActiveAccount?.();
    accountManager._emitStateChange?.();
    invalidateStatusCache?.();

    sendJson(res, 200, {
      ok: true,
      action,
      count: results.length,
      results,
    });
    return true;
  }

  // ── Runtime actions: drain, undrain, reset-cb ──────────────
  if (action === "drain" || action === "undrain" || action === "reset-cb") {
    const results = [];
    for (const item of resolved) {
      const mgr = item.account;
      if (action === "drain") {
        const drain = accountManager.setAccountDrain(mgr, true, {
          reason:
            typeof body.reason === "string" ? body.reason : "bulk-drain",
        });
        results.push({
          target: item.target,
          id: mgr.id || null,
          name: mgr.name,
          provider: mgr.provider || "anthropic",
          ok: true,
          drain,
        });
      } else if (action === "undrain") {
        const drain = accountManager.setAccountDrain(mgr, false);
        results.push({
          target: item.target,
          id: mgr.id || null,
          name: mgr.name,
          provider: mgr.provider || "anthropic",
          ok: true,
          drain,
        });
      } else {
        const cleared = accountManager.resetCircuitBreaker(
          mgr,
          body.family ?? null,
        );
        results.push({
          target: item.target,
          id: mgr.id || null,
          name: mgr.name,
          provider: mgr.provider || "anthropic",
          ok: true,
          cleared,
        });
      }
    }

    invalidateStatusCache?.();
    sendJson(res, 200, {
      ok: true,
      action,
      count: results.length,
      results,
    });
    return true;
  }

  // ── Probe action (strict read-only AGY guard) ──────────────
  const results = [];
  for (const item of resolved) {
    if (item.kind === "agy") {
      // Strictly read-only: NEVER call testAgyAccount or any *.googleapis.com URL.
      results.push({
        target: item.target,
        id: item.agyAccount.id,
        name:
          item.agyAccount.name ||
          item.agyAccount.email ||
          item.agyAccount.id,
        provider: "agy",
        ok: true,
        readOnly: true,
        skippedLiveProbe: true,
        diagnostics: sanitizeAgyDiagnostics(item.agyAccount),
      });
      continue;
    }

    const mgr = item.account;
    if (typeof hooks?.probeAccount === "function") {
      try {
        const probeResult = await hooks.probeAccount(mgr);
        results.push({
          target: item.target,
          id: mgr.id || null,
          name: mgr.name,
          provider: mgr.provider || "anthropic",
          ok: true,
          readOnly: false,
          skippedLiveProbe: false,
          result: probeResult ?? null,
        });
      } catch (err) {
        results.push({
          target: item.target,
          id: mgr.id || null,
          name: mgr.name,
          provider: mgr.provider || "anthropic",
          ok: false,
          readOnly: false,
          skippedLiveProbe: false,
          error: err?.message || "probe failed",
        });
      }
    } else {
      results.push({
        target: item.target,
        id: mgr.id || null,
        name: mgr.name,
        provider: mgr.provider || "anthropic",
        ok: true,
        readOnly: true,
        skippedLiveProbe: true,
        reason: "prober-unavailable",
      });
    }
  }

  invalidateStatusCache?.();
  sendJson(res, 200, {
    ok: true,
    action,
    count: results.length,
    results,
  });
  return true;
}
