// Control-plane sub-router for smart routing configuration, routing rules,
// pure dry-run trace evaluation, and per-account soft drain management.
// Caller must enforce managementPath admin RBAC, Sec-Fetch-Site CSRF, and
// Cache-Control: no-store BEFORE dispatching here.

import {
  atomicConfigUpdate,
  validateConfigCandidate,
  AGENTLB_INVALID_CONFIG,
} from "./config.js";
import { readControlBody } from "./control-body.js";
import { traceRoute } from "./routing-tracer.js";
import {
  validateDrainConfig,
  validateAccountModelMap,
} from "./routing-policy.js";
import { stableAccountKey } from "./account-id.js";
import { sameIdentity } from "./identity.js";
import { DEFAULT_CB_OPTIONS } from "./circuit-breaker.js";
import { ADAPTIVE_DEFAULTS } from "./adaptive-distribution.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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

function resolveAccountTarget(accountManager, target, resolveAccountPin) {
  const accounts = Array.isArray(accountManager?.accounts)
    ? accountManager.accounts
    : [];
  if (typeof target === "number" && Number.isInteger(target)) {
    return accounts[target] || null;
  }
  if (typeof target !== "string") return null;
  const trimmed = target.trim();
  if (!trimmed) return null;

  const exact = accounts.find(
    (a) =>
      a.id === trimmed ||
      a.name === trimmed ||
      stableAccountKey(a) === trimmed,
  );
  if (exact) return exact;

  if (typeof resolveAccountPin === "function") {
    const idx = resolveAccountPin(accountManager, trimmed);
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

function collectAccountModelMaps(accountManager, config) {
  const out = {};
  const list = Array.isArray(accountManager?.accounts)
    ? accountManager.accounts
    : Array.isArray(config?.accounts)
      ? config.accounts
      : [];
  for (const acct of list) {
    if (
      acct?.modelMap &&
      typeof acct.modelMap === "object" &&
      Object.keys(acct.modelMap).length > 0
    ) {
      const key = acct.id || acct.name;
      if (key) out[key] = { ...acct.modelMap };
    }
  }
  return out;
}

function buildDrainSnapshot(accountManager) {
  const accounts = Array.isArray(accountManager?.accounts)
    ? accountManager.accounts
    : [];
  if (!accountManager?.accountDrain) {
    return { autoDrainMargin: 0, accounts: {} };
  }
  return {
    autoDrainMargin: accountManager.accountDrain.autoDrainMargin,
    accounts: accountManager.accountDrain.snapshot(accounts, {
      getUtilization: (a) =>
        accountManager.effectiveQuotaUtilizationReadOnly(a, null),
      getThreshold: () => accountManager.thresholdFor("unified7d"),
    }),
  };
}

function buildRoutingView(accountManager, config, healthChecker) {
  const view = {
    ok: true,
    distributeSessions: accountManager.distributionMode,
    distributeSessionsEnabled: accountManager.distributeSessions,
    expiryRouting: accountManager.expiryRouting,
    crossProviderFallback: accountManager.crossProviderFallback,
    routes: Array.isArray(config?.routes) ? config.routes : [],
    fallbackPolicy: config?.fallbackPolicy || null,
    blockedModels: Array.isArray(config?.blockedModels)
      ? config.blockedModels
      : [],
    autoDrainMargin: accountManager.accountDrain?.autoDrainMargin ?? 0.08,
    circuitBreaker: accountManager.circuitBreaker
      ? { ...accountManager.circuitBreaker.opts }
      : null,
    latencyRouting: accountManager.latencyTracker
      ? { ...accountManager.latencyTracker.opts }
      : null,
  };
  if (healthChecker) {
    view.autoHealthCheck = healthChecker.getStatus();
  }
  return view;
}

/**
 * Dispatch routing, rules, dry-run trace, and per-account soft drain endpoints.
 * Returns `true` if handled, `false` otherwise.
 */
export async function handleRoutingControl({
  req,
  res,
  normApiPath,
  accountManager,
  config,
  healthChecker = null,
  rpmLimiter = null,
  fairShare = null,
  clientUsage = null,
  resolveAccountPin = null,
  invalidateStatusCache = null,
}) {
  // ── GET /api/routing ────────────────────────────────────────
  if (
    req.method === "GET" &&
    (normApiPath === "/api/routing" || normApiPath === "/routing")
  ) {
    sendJson(res, 200, buildRoutingView(accountManager, config, null));
    return true;
  }

  // ── POST /api/routing ───────────────────────────────────────
  if (
    req.method === "POST" &&
    (normApiPath === "/api/routing" || normApiPath === "/routing")
  ) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;
    const body = parsed.body;
    if (hasForbiddenKey(body)) {
      sendJson(res, 400, { ok: false, error: "invalid request body" });
      return true;
    }

    const resetDefaults = body.resetDefaults === true;
    const defaultHealthCheck = {
      enabled: true,
      intervalSeconds: 900,
      trafficGracePeriodSeconds: 900,
      errorBackoffSeconds: 3600,
    };

    const hasDistribute =
      resetDefaults || Object.hasOwn(body, "distributeSessions");
    const nextDistribute = Object.hasOwn(body, "distributeSessions")
      ? body.distributeSessions
      : resetDefaults
        ? "adaptive"
        : undefined;
    if (
      hasDistribute &&
      typeof nextDistribute !== "boolean" &&
      nextDistribute !== "adaptive" &&
      nextDistribute !== "even" &&
      nextDistribute !== "off"
    ) {
      sendJson(res, 400, {
        ok: false,
        error: 'distributeSessions must be boolean or "adaptive", "even", or "off"',
      });
      return true;
    }

    const hasExpiry = resetDefaults || Object.hasOwn(body, "expiryRouting");
    let nextExpiry;
    if (hasExpiry) {
      const rawExpiry = Object.hasOwn(body, "expiryRouting")
        ? body.expiryRouting
        : { enabled: true, tolerance: 1.5, preempt: true };
      if (!isPlainObject(rawExpiry) || hasForbiddenKey(rawExpiry)) {
        sendJson(res, 400, {
          ok: false,
          error: "expiryRouting must be a plain object",
        });
        return true;
      }
      nextExpiry = structuredClone(rawExpiry);
      if (
        nextExpiry.sessionBurn === undefined &&
        accountManager.expiryRouting?.sessionBurn !== undefined
      ) {
        nextExpiry.sessionBurn = structuredClone(
          accountManager.expiryRouting.sessionBurn,
        );
      }
      if (
        nextExpiry.weeklyBurn === undefined &&
        accountManager.expiryRouting?.weeklyBurn !== undefined
      ) {
        nextExpiry.weeklyBurn = structuredClone(
          accountManager.expiryRouting.weeklyBurn,
        );
      }
    }

    const hasCrossProvider =
      resetDefaults || Object.hasOwn(body, "crossProviderFallback");
    const nextCrossProvider = Object.hasOwn(body, "crossProviderFallback")
      ? body.crossProviderFallback
      : resetDefaults
        ? true
        : undefined;
    if (hasCrossProvider && typeof nextCrossProvider !== "boolean") {
      sendJson(res, 400, {
        ok: false,
        error: "crossProviderFallback must be a boolean",
      });
      return true;
    }

    const hasAutoDrainMargin = Object.hasOwn(body, "autoDrainMargin");
    if (hasAutoDrainMargin) {
      try {
        validateDrainConfig(body.autoDrainMargin);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
        return true;
      }
    }

    const hasCircuitBreaker = Object.hasOwn(body, "circuitBreaker");
    if (
      hasCircuitBreaker &&
      body.circuitBreaker !== null &&
      (!isPlainObject(body.circuitBreaker) ||
        hasForbiddenKey(body.circuitBreaker))
    ) {
      sendJson(res, 400, {
        ok: false,
        error: "circuitBreaker must be a plain object or null",
      });
      return true;
    }

    const hasAdaptive = Object.hasOwn(body, "adaptiveDistribution");
    const hasLatencyWeight = Object.hasOwn(body, "latencyWeight");
    if (
      hasAdaptive &&
      body.adaptiveDistribution !== null &&
      (!isPlainObject(body.adaptiveDistribution) ||
        hasForbiddenKey(body.adaptiveDistribution))
    ) {
      sendJson(res, 400, {
        ok: false,
        error: "adaptiveDistribution must be a plain object",
      });
      return true;
    }

    let appliedAdaptive = null;
    let appliedCircuitBreaker = null;
    try {
      await atomicConfigUpdate((disk) => {
        const candidate = structuredClone(disk);
        if (hasDistribute) candidate.distributeSessions = nextDistribute;
        if (hasExpiry) candidate.expiryRouting = nextExpiry;
        if (hasCrossProvider) {
          candidate.crossProviderFallback = nextCrossProvider;
        }
        if (hasAutoDrainMargin) {
          candidate.autoDrainMargin = body.autoDrainMargin;
        }
        if (hasCircuitBreaker) {
          if (body.circuitBreaker === null) {
            delete candidate.circuitBreaker;
            appliedCircuitBreaker = null;
          } else {
            candidate.circuitBreaker = structuredClone(body.circuitBreaker);
            appliedCircuitBreaker = candidate.circuitBreaker;
          }
        }
        if (hasAdaptive || hasLatencyWeight) {
          if (hasAdaptive && body.adaptiveDistribution === null && !hasLatencyWeight) {
            delete candidate.adaptiveDistribution;
            appliedAdaptive = null;
          } else {
            const base =
              hasAdaptive && body.adaptiveDistribution !== null
                ? structuredClone(body.adaptiveDistribution)
                : hasAdaptive && body.adaptiveDistribution === null
                  ? {}
                  : isPlainObject(candidate.adaptiveDistribution)
                    ? structuredClone(candidate.adaptiveDistribution)
                    : {};
            if (hasLatencyWeight) {
              base.latencyWeight = body.latencyWeight;
            }
            candidate.adaptiveDistribution = base;
            appliedAdaptive = base;
          }
        }
        if (resetDefaults) {
          candidate.autoHealthCheck = { ...defaultHealthCheck };
        }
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

    // Apply live ONLY after validation and atomic disk persistence succeeded.
    if (resetDefaults && healthChecker) {
      healthChecker.reschedule({
        enabled: true,
        intervalMs: 900000,
        trafficGracePeriodMs: 900000,
        errorBackoffMs: 3600000,
      });
      config.autoHealthCheck = { ...defaultHealthCheck };
    }
    if (hasDistribute) {
      accountManager.setDistributeSessions(nextDistribute);
      config.distributeSessions = nextDistribute;
    }
    if (hasExpiry) {
      accountManager.setExpiryRouting(nextExpiry);
      config.expiryRouting = nextExpiry;
    }
    if (hasCrossProvider) {
      accountManager.setCrossProviderFallback(nextCrossProvider);
      config.crossProviderFallback = nextCrossProvider;
    }
    if (hasAutoDrainMargin) {
      accountManager.setAutoDrainMargin(body.autoDrainMargin);
      config.autoDrainMargin = body.autoDrainMargin;
    }
    if (hasCircuitBreaker) {
      if (appliedCircuitBreaker === null) {
        delete config.circuitBreaker;
      } else {
        config.circuitBreaker = appliedCircuitBreaker;
      }
      accountManager.configureCircuitBreaker({
        ...DEFAULT_CB_OPTIONS,
        ...(appliedCircuitBreaker || {}),
      });
    }
    if (hasAdaptive || hasLatencyWeight) {
      if (appliedAdaptive === null) {
        delete config.adaptiveDistribution;
      } else {
        config.adaptiveDistribution = appliedAdaptive;
      }
      const nextAdaptive = {
        ...ADAPTIVE_DEFAULTS,
        ...(appliedAdaptive || {}),
      };
      if (
        accountManager.adaptiveOpts &&
        typeof accountManager.adaptiveOpts === "object"
      ) {
        Object.assign(accountManager.adaptiveOpts, nextAdaptive);
      }
      accountManager.configureLatencyRouting({
        latencyWeight: nextAdaptive.latencyWeight,
      });
    }
    invalidateStatusCache?.();

    sendJson(
      res,
      200,
      buildRoutingView(accountManager, config, healthChecker),
    );
    return true;
  }

  // ── GET /api/routing/rules ──────────────────────────────────
  if (
    req.method === "GET" &&
    (normApiPath === "/api/routing/rules" || normApiPath === "/routing/rules")
  ) {
    sendJson(res, 200, {
      ok: true,
      routes: Array.isArray(config?.routes) ? config.routes : [],
      fallbackPolicy: config?.fallbackPolicy || null,
      blockedModels: Array.isArray(config?.blockedModels)
        ? config.blockedModels
        : [],
      accountModelMaps: collectAccountModelMaps(accountManager, config),
    });
    return true;
  }

  // ── POST /api/routing/rules ─────────────────────────────────
  if (
    req.method === "POST" &&
    (normApiPath === "/api/routing/rules" || normApiPath === "/routing/rules")
  ) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;
    const body = parsed.body;
    if (hasForbiddenKey(body)) {
      sendJson(res, 400, { ok: false, error: "invalid request body" });
      return true;
    }

    const hasRoutes = Object.hasOwn(body, "routes");
    const hasFallbackPolicy = Object.hasOwn(body, "fallbackPolicy");
    const hasBlockedModels = Object.hasOwn(body, "blockedModels");
    const hasAccountModelMaps = Object.hasOwn(body, "accountModelMaps");

    const resolvedModelMapUpdates = [];
    if (hasAccountModelMaps) {
      if (
        !isPlainObject(body.accountModelMaps) ||
        hasForbiddenKey(body.accountModelMaps)
      ) {
        sendJson(res, 400, {
          ok: false,
          error: "accountModelMaps must be a plain object",
        });
        return true;
      }
      for (const [targetKey, modelMapVal] of Object.entries(
        body.accountModelMaps,
      )) {
        const mgr = resolveAccountTarget(
          accountManager,
          targetKey,
          resolveAccountPin,
        );
        if (!mgr) {
          sendJson(res, 400, {
            ok: false,
            error: `unknown account in accountModelMaps: "${targetKey}"`,
          });
          return true;
        }
        if (modelMapVal !== null) {
          try {
            validateAccountModelMap(
              modelMapVal,
              `accountModelMaps["${targetKey}"]`,
            );
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err.message });
            return true;
          }
        }
        resolvedModelMapUpdates.push({
          mgr,
          modelMap: modelMapVal === null ? null : structuredClone(modelMapVal),
        });
      }
    }

    try {
      await atomicConfigUpdate((disk) => {
        const candidate = structuredClone(disk);
        if (hasRoutes) {
          candidate.routes = body.routes;
        }
        if (hasFallbackPolicy) {
          if (body.fallbackPolicy === null) {
            delete candidate.fallbackPolicy;
          } else {
            candidate.fallbackPolicy = structuredClone(body.fallbackPolicy);
          }
        }
        if (hasBlockedModels) {
          candidate.blockedModels = body.blockedModels;
        }
        if (hasAccountModelMaps && Array.isArray(candidate.accounts)) {
          for (const { mgr, modelMap } of resolvedModelMapUpdates) {
            const diskAcct = findMatchingConfigAccount(candidate.accounts, mgr);
            if (diskAcct) {
              if (modelMap === null) delete diskAcct.modelMap;
              else diskAcct.modelMap = structuredClone(modelMap);
            }
          }
        }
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

    // Apply live ONLY after validation and atomic disk persistence succeeded.
    if (hasRoutes) {
      config.routes = structuredClone(body.routes);
      accountManager.setRoutes(config.routes);
    }
    if (hasFallbackPolicy) {
      if (body.fallbackPolicy === null) {
        delete config.fallbackPolicy;
      } else {
        config.fallbackPolicy = structuredClone(body.fallbackPolicy);
      }
    }
    if (hasBlockedModels) {
      config.blockedModels = structuredClone(body.blockedModels);
    }
    if (hasAccountModelMaps) {
      for (const { mgr, modelMap } of resolvedModelMapUpdates) {
        if (modelMap === null) {
          delete mgr.modelMap;
        } else {
          mgr.modelMap = structuredClone(modelMap);
        }
        const cfgAcct = findMatchingConfigAccount(config?.accounts, mgr);
        if (cfgAcct) {
          if (modelMap === null) delete cfgAcct.modelMap;
          else cfgAcct.modelMap = structuredClone(modelMap);
        }
      }
      accountManager._emitStateChange?.();
    }
    invalidateStatusCache?.();

    sendJson(res, 200, {
      ok: true,
      routes: Array.isArray(config?.routes) ? config.routes : [],
      fallbackPolicy: config?.fallbackPolicy || null,
      blockedModels: Array.isArray(config?.blockedModels)
        ? config.blockedModels
        : [],
      accountModelMaps: collectAccountModelMaps(accountManager, config),
    });
    return true;
  }

  // ── POST /api/routing/trace (100% pure read-only) ───────────
  if (
    req.method === "POST" &&
    (normApiPath === "/api/routing/trace" || normApiPath === "/routing/trace")
  ) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;
    const body = parsed.body;

    const model = typeof body.model === "string" ? body.model.trim() : null;
    const provider =
      typeof body.provider === "string" && body.provider.trim()
        ? body.provider.trim()
        : undefined;
    const advisorModel =
      typeof body.advisorModel === "string" && body.advisorModel.trim()
        ? body.advisorModel.trim()
        : null;
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim()
        : null;

    // Match clientEntry strictly by configured name (never raw secret keys).
    const requestedClientName =
      typeof body.client === "string" && body.client.trim()
        ? body.client.trim()
        : typeof body.clientKey === "string" && body.clientKey.trim()
          ? body.clientKey.trim()
          : null;
    const clientEntry = requestedClientName
      ? (config?.proxy?.clientKeys || []).find(
          (entry) => entry && entry.name === requestedClientName,
        ) || null
      : null;

    let excludeSet = null;
    if (Array.isArray(body.exclude) && body.exclude.length > 0) {
      excludeSet = new Set();
      for (const item of body.exclude) {
        const acct = resolveAccountTarget(
          accountManager,
          item,
          resolveAccountPin,
        );
        if (acct) excludeSet.add(acct.index);
      }
    }

    const result = traceRoute(accountManager, {
      model,
      provider,
      advisorModel,
      sessionId,
      clientName: requestedClientName,
      clientEntry,
      config,
      exclude: excludeSet,
      rpmLimiter,
      fairShare,
      clientUsage,
    });
    sendJson(res, 200, result);
    return true;
  }

  // ── GET /api/accounts/drain ─────────────────────────────────
  if (
    req.method === "GET" &&
    (normApiPath === "/api/accounts/drain" || normApiPath === "/accounts/drain")
  ) {
    sendJson(res, 200, {
      ok: true,
      ...buildDrainSnapshot(accountManager),
    });
    return true;
  }

  // ── POST /api/accounts/drain ────────────────────────────────
  if (
    req.method === "POST" &&
    (normApiPath === "/api/accounts/drain" || normApiPath === "/accounts/drain")
  ) {
    const parsed = await readJsonObject(req, res);
    if (!parsed.ok) return true;
    const body = parsed.body;
    if (hasForbiddenKey(body)) {
      sendJson(res, 400, { ok: false, error: "invalid request body" });
      return true;
    }

    const hasAccount =
      Object.hasOwn(body, "account") &&
      body.account !== undefined &&
      body.account !== null;
    const hasAutoDrainMargin = Object.hasOwn(body, "autoDrainMargin");
    if (!hasAccount && !hasAutoDrainMargin) {
      sendJson(res, 400, {
        ok: false,
        error: 'missing "account" or "autoDrainMargin"',
      });
      return true;
    }

    if (hasAutoDrainMargin) {
      try {
        validateDrainConfig(body.autoDrainMargin);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
        return true;
      }
    }

    let targetAccount = null;
    if (hasAccount) {
      targetAccount = resolveAccountTarget(
        accountManager,
        body.account,
        resolveAccountPin,
      );
      if (!targetAccount) {
        sendJson(res, 404, { ok: false, error: "account not found" });
        return true;
      }
      if (typeof body.draining !== "boolean") {
        sendJson(res, 400, {
          ok: false,
          error: '"draining" must be a boolean',
        });
        return true;
      }
      if (
        body.reason !== undefined &&
        body.reason !== null &&
        typeof body.reason !== "string"
      ) {
        sendJson(res, 400, {
          ok: false,
          error: '"reason" must be a string',
        });
        return true;
      }
    }

    if (hasAutoDrainMargin) {
      try {
        await atomicConfigUpdate((disk) => {
          const candidate = structuredClone(disk);
          candidate.autoDrainMargin = body.autoDrainMargin;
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
      accountManager.setAutoDrainMargin(body.autoDrainMargin);
      config.autoDrainMargin = body.autoDrainMargin;
    }

    let drainResult = null;
    if (targetAccount) {
      drainResult = accountManager.setAccountDrain(
        targetAccount,
        body.draining,
        {
          reason: typeof body.reason === "string" ? body.reason : undefined,
        },
      );
    }

    invalidateStatusCache?.();
    sendJson(res, 200, {
      ok: true,
      ...(targetAccount
        ? {
            account: targetAccount.name,
            accountKey: stableAccountKey(targetAccount),
            drain: drainResult,
          }
        : {}),
      ...buildDrainSnapshot(accountManager),
    });
    return true;
  }

  return false;
}
