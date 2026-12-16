import { randomBytes } from "node:crypto";
import { atomicConfigUpdate, validateConfigCandidate, AGENTLB_INVALID_CONFIG } from "./config.js";
import { maskSecret } from "./access-control.js";
import { readControlBody } from "./control-body.js";
import { validateClientRoutingPolicy } from "./routing-policy.js";
import { validateUsdBudgetLimit, validateBudgetWarnPercent } from "./cost-estimator.js";

// Caller must authorize administrator access before dispatching these handlers.
export async function handleClientKeys({
  req,
  res,
  normApiPath,
  config,
  hooks,
  clientUsage,
}) {
  // Client Keys: List (GET /agentlb/api/keys & GET /agentlb/client-keys)
  if (
    req.method === "GET" &&
    (normApiPath === "/api/keys" || normApiPath === "/client-keys")
  ) {
    const clientsStats =
      clientUsage?.export() || hooks.getStatusExtra?.()?.clients || {};
    const keys = (config.proxy?.clientKeys || []).map((k) => {
      const raw = k.key || "";
      const masked = maskSecret(raw);
      const stat = clientsStats[k.name] || {
        requests: 0,
        connections: 0,
        inputTokens: 0,
        outputTokens: 0,
        dailyTokens: 0,
        monthlyTokens: 0,
        lastUsed: null,
      };
      return {
        name: k.name,
        key: masked,
        maskedKey: masked,
        created: k.created || null,
        allowCredentialRelay: k.allowCredentialRelay === true,
        maxDailyTokens:
          k.maxDailyTokens != null ? Number(k.maxDailyTokens) : null,
        maxMonthlyTokens:
          k.maxMonthlyTokens != null ? Number(k.maxMonthlyTokens) : null,
        maxDailyUsd: k.maxDailyUsd != null ? Number(k.maxDailyUsd) : null,
        maxMonthlyUsd: k.maxMonthlyUsd != null ? Number(k.maxMonthlyUsd) : null,
        budgetWarnPercent:
          k.budgetWarnPercent != null ? Number(k.budgetWarnPercent) : null,
        expiresAt: k.expiresAt || null,
        allowedModels: Array.isArray(k.allowedModels) ? k.allowedModels : null,
        allowedProviders: Array.isArray(k.allowedProviders)
          ? k.allowedProviders
          : null,
        maxRpm: k.maxRpm ?? null,
        maxConcurrentStreams: k.maxConcurrentStreams ?? null,
        routingPolicy: k.routingPolicy || null,
        dailyTokens: stat.dailyTokens || 0,
        monthlyTokens: stat.monthlyTokens || 0,
        dailyCostUsd: stat.dailyCostUsd || 0,
        monthlyCostUsd: stat.monthlyCostUsd || 0,
        totalCostUsd: stat.totalCostUsd || 0,
        stats: stat,
      };
    });
    const primaryRaw = config.proxy?.apiKey || "";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        primaryKeyMasked: maskSecret(primaryRaw),
        keys,
        clientKeys: keys,
      }),
    );
    return true;
  }

  // Client Keys: Reveal unmasked keys for administrative deployment (POST /agentlb/api/keys/reveal & POST /agentlb/client-keys/reveal)
  if (
    req.method === "POST" &&
    (normApiPath === "/api/keys/reveal" ||
      normApiPath === "/client-keys/reveal")
  ) {
    let body;
    try {
      const raw = await readControlBody(req);
      body = JSON.parse(raw || "{}");
    } catch (err) {
      const tooLarge = err.message === "body too large";
      res.writeHead(tooLarge ? 413 : 400, {
        "Content-Type": "application/json",
      });
      res.end(
        JSON.stringify({
          ok: false,
          error: tooLarge ? "request body too large" : "invalid request body",
        }),
      );
      return true;
    }

    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (body?.all || !name) {
      const keyMap = Object.create(null);
      for (const k of config.proxy?.clientKeys || []) {
        if (k.name && k.key) keyMap[k.name] = k.key;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          keys: keyMap,
          primaryKey: config.proxy?.apiKey || "",
        }),
      );
      return true;
    }

    if (name === "__primary__" || name === "primary") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          name: "__primary__",
          key: config.proxy?.apiKey || "",
        }),
      );
      return true;
    }

    const found = (config.proxy?.clientKeys || []).find((k) => k.name === name);
    if (!found) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ ok: false, error: "workstation key not found" }),
      );
      return true;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        name: found.name,
        key: found.key,
      }),
    );
    return true;
  }

  if (req.method === 'POST' && normApiPath === '/api/keys/permissions') {
    let body;
    try { body = JSON.parse(await readControlBody(req)); }
    catch { res.writeHead(400); res.end(JSON.stringify({ ok: false, error: 'invalid request body' })); return true; }
    if (typeof body?.name !== 'string' || typeof body?.allowCredentialRelay !== 'boolean') {
      res.writeHead(400); res.end(JSON.stringify({ ok: false, error: 'invalid credential relay permission' })); return true;
    }
    let found = false;
    const updated = await atomicConfigUpdate(disk => {
      for (const entry of disk.proxy?.clientKeys || []) {
        if (entry.name === body.name) { entry.allowCredentialRelay = body.allowCredentialRelay; found = true; }
      }
    });
    if (!found) { res.writeHead(404); res.end(JSON.stringify({ ok: false, error: 'unknown client key' })); return true; }
    config.proxy.clientKeys = updated.proxy.clientKeys;
    if (hooks.reload) await hooks.reload();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, name: body.name, allowCredentialRelay: body.allowCredentialRelay }));
    return true;
  }

  // Client Keys: Update policy in-place without rotating live secret (POST /agentlb/api/keys/policy & POST /agentlb/client-keys/policy)
  if (
    req.method === "POST" &&
    (normApiPath === "/api/keys/policy" || normApiPath === "/client-keys/policy")
  ) {
    let body;
    try {
      const raw = await readControlBody(req);
      body = JSON.parse(raw || "{}");
    } catch (err) {
      const tooLarge = err.message === "body too large";
      res.writeHead(tooLarge ? 413 : 400, {
        "Content-Type": "application/json",
      });
      res.end(
        JSON.stringify({
          ok: false,
          error: tooLarge ? "request body too large" : "invalid request body",
        }),
      );
      return true;
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "invalid request body" }));
      return true;
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: 'missing "name"' }));
      return true;
    }

    const patch = {};
    if (Object.hasOwn(body, "allowCredentialRelay")) {
      if (typeof body.allowCredentialRelay !== "boolean") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid credential relay permission" }));
        return true;
      }
      patch.allowCredentialRelay = body.allowCredentialRelay;
    }

    for (const field of ["maxDailyTokens", "maxMonthlyTokens"]) {
      if (!Object.hasOwn(body, field)) continue;
      if (body[field] === null) {
        patch[field] = null;
        continue;
      }
      const value = Number(body[field]);
      if (!Number.isSafeInteger(value) || value <= 0) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid token limit" }));
        return true;
      }
      patch[field] = value;
    }

    for (const field of ["maxDailyUsd", "maxMonthlyUsd"]) {
      if (!Object.hasOwn(body, field)) continue;
      const check = validateUsdBudgetLimit(body[field], field);
      if (!check.ok) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: check.error }));
        return true;
      }
      patch[field] = check.value;
    }

    if (Object.hasOwn(body, "budgetWarnPercent")) {
      const check = validateBudgetWarnPercent(body.budgetWarnPercent);
      if (!check.ok) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: check.error }));
        return true;
      }
      patch.budgetWarnPercent = check.value;
    }

    if (Object.hasOwn(body, "expiresAt")) {
      if (body.expiresAt === null) {
        patch.expiresAt = null;
      } else if (typeof body.expiresAt !== "string" || !Number.isFinite(Date.parse(body.expiresAt))) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid expiry" }));
        return true;
      } else {
        patch.expiresAt = body.expiresAt;
      }
    }

    for (const field of ["allowedModels", "allowedProviders"]) {
      if (!Object.hasOwn(body, field)) continue;
      if (body[field] === null) {
        patch[field] = null;
        continue;
      }
      if (
        !Array.isArray(body[field]) ||
        body[field].some(
          (v) =>
            typeof v !== "string" ||
            !v.trim() ||
            (field === "allowedProviders" && !["anthropic", "codex", "agy", "grok", "muse"].includes(v)),
        )
      ) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid access policy" }));
        return true;
      }
      patch[field] = body[field];
    }

    const routingCheck = {};
    for (const field of ["maxRpm", "maxConcurrentStreams", "routingPolicy"]) {
      if (Object.hasOwn(body, field)) {
        routingCheck[field] = body[field];
        patch[field] = body[field];
      }
    }
    try {
      validateClientRoutingPolicy(routingCheck, "clientKey");
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err.message }));
      return true;
    }

    const NOT_FOUND = Symbol("client-key-not-found");
    let updatedPolicy = null;
    let updated;
    try {
      updated = await atomicConfigUpdate((disk) => {
        const list = Array.isArray(disk.proxy?.clientKeys) ? disk.proxy.clientKeys : [];
        const target = list.find((entry) => entry.name === name);
        if (!target) {
          const err = new Error("unknown client key");
          err.code = NOT_FOUND;
          throw err;
        }
        // Apply patch in-place WITHOUT modifying target.key
        for (const [field, value] of Object.entries(patch)) {
          if (value === null) {
            delete target[field];
          } else {
            target[field] = value;
          }
        }
        validateConfigCandidate(disk);
        updatedPolicy = {
          allowCredentialRelay: target.allowCredentialRelay === true,
          maxDailyTokens: target.maxDailyTokens != null ? Number(target.maxDailyTokens) : null,
          maxMonthlyTokens: target.maxMonthlyTokens != null ? Number(target.maxMonthlyTokens) : null,
          maxDailyUsd: target.maxDailyUsd != null ? Number(target.maxDailyUsd) : null,
          maxMonthlyUsd: target.maxMonthlyUsd != null ? Number(target.maxMonthlyUsd) : null,
          budgetWarnPercent: target.budgetWarnPercent != null ? Number(target.budgetWarnPercent) : null,
          expiresAt: target.expiresAt || null,
          allowedModels: Array.isArray(target.allowedModels) ? target.allowedModels : null,
          allowedProviders: Array.isArray(target.allowedProviders) ? target.allowedProviders : null,
          maxRpm: target.maxRpm ?? null,
          maxConcurrentStreams: target.maxConcurrentStreams ?? null,
          routingPolicy: target.routingPolicy || null,
        };
      });
    } catch (err) {
      if (err?.code === NOT_FOUND) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unknown client key" }));
        return true;
      }
      if (err?.code === AGENTLB_INVALID_CONFIG || err?.statusCode === 400) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
        return true;
      }
      throw err;
    }

    config.proxy ||= {};
    config.proxy.clientKeys = updated.proxy.clientKeys;
    if (hooks.reload) await hooks.reload();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, name, policy: updatedPolicy }));
    return true;
  }

  // Client Keys: Create / Add (POST /agentlb/api/keys/create & POST /agentlb/client-keys/add)
  if (
    req.method === "POST" &&
    (normApiPath === "/api/keys/create" ||
      normApiPath === "/client-keys/add" ||
      normApiPath === "/client-keys")
  ) {
    let body;
    try {
      const raw = await readControlBody(req);
      body = JSON.parse(raw || "{}");
    } catch (err) {
      const tooLarge = err.message === "body too large";
      res.writeHead(tooLarge ? 413 : 400, {
        "Content-Type": "application/json",
      });
      res.end(
        JSON.stringify({
          ok: false,
          error: tooLarge ? "request body too large" : "invalid request body",
        }),
      );
      return true;
    }

    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: 'missing "name"' }));
      return true;
    }

    const customKey = typeof body?.key === "string" ? body.key.trim() : "";
    const key = customKey || "tc-" + randomBytes(24).toString("base64url");
    const nowIso = new Date().toISOString();

    if (body.allowCredentialRelay != null && typeof body.allowCredentialRelay !== 'boolean') {
      res.writeHead(400);
      res.end(JSON.stringify({ ok: false, error: 'invalid credential relay permission' }));
      return true;
    }
    const policy = {};
    if (typeof body.allowCredentialRelay === 'boolean') policy.allowCredentialRelay = body.allowCredentialRelay;
    for (const field of ["maxDailyTokens", "maxMonthlyTokens"]) {
      if (body[field] == null) continue;
      const value = Number(body[field]);
      if (!Number.isSafeInteger(value) || value <= 0) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: "invalid token limit" }));
        return true;
      }
      policy[field] = value;
    }
    for (const field of ["maxDailyUsd", "maxMonthlyUsd"]) {
      if (body[field] == null) continue;
      const check = validateUsdBudgetLimit(body[field], field);
      if (!check.ok) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: check.error }));
        return true;
      }
      if (check.value != null) policy[field] = check.value;
    }
    if (body.budgetWarnPercent != null) {
      const check = validateBudgetWarnPercent(body.budgetWarnPercent);
      if (!check.ok) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: check.error }));
        return true;
      }
      if (check.value != null) policy.budgetWarnPercent = check.value;
    }
    if (body.expiresAt != null) {
      if (
        typeof body.expiresAt !== "string" ||
        !Number.isFinite(Date.parse(body.expiresAt))
      ) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: "invalid expiry" }));
        return true;
      }
      policy.expiresAt = body.expiresAt;
    }
    for (const field of ["allowedModels", "allowedProviders"]) {
      if (body[field] == null) continue;
      if (
        !Array.isArray(body[field]) ||
        body[field].some(
          (v) =>
            typeof v !== "string" ||
            !v.trim() ||
            (field === "allowedProviders" &&
              !["anthropic", "codex", "agy", "grok", "muse"].includes(v)),
        )
      ) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: "invalid access policy" }));
        return true;
      }
      policy[field] = body[field];
    }
    const routingCheck = {};
    for (const field of ["maxRpm", "maxConcurrentStreams", "routingPolicy"]) {
      if (body[field] !== undefined) routingCheck[field] = body[field];
    }
    try {
      validateClientRoutingPolicy(routingCheck, "clientKey");
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err.message }));
      return true;
    }
    for (const field of ["maxRpm", "maxConcurrentStreams", "routingPolicy"]) {
      if (body[field] !== undefined && body[field] !== null) {
        policy[field] = body[field];
      }
    }
    let duplicate = false;
    let updated;
    try {
      updated = await atomicConfigUpdate((disk) => {
        disk.proxy ||= {};
        disk.proxy.clientKeys ||= [];
        if (
          key === disk.proxy.apiKey ||
          disk.proxy.clientKeys.some((k) => k.name !== name && k.key === key)
        ) {
          duplicate = true;
          return;
        }
        const existing = disk.proxy.clientKeys.find((k) => k.name === name);
        disk.proxy.clientKeys = disk.proxy.clientKeys.filter(
          (k) => k.name !== name,
        );
        disk.proxy.clientKeys.push({
          name,
          key,
          created: existing?.created || nowIso,
          allowCredentialRelay: existing?.allowCredentialRelay === true,
          ...policy,
        });
        validateConfigCandidate(disk);
      });
    } catch (err) {
      if (err?.code === AGENTLB_INVALID_CONFIG || err?.statusCode === 400) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
        return true;
      }
      throw err;
    }
    if (duplicate) {
      res.writeHead(409);
      res.end(JSON.stringify({ ok: false, error: "key already in use" }));
      return true;
    }
    config.proxy ||= {};
    config.proxy.clientKeys = updated.proxy.clientKeys;

    if (hooks.reload) await hooks.reload();
    console.log("[AgentLB] Created/updated client access key (web control)");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, name, key, client: { name, key } }));
    return true;
  }

  // Client Keys: Delete / Remove (POST /agentlb/api/keys/delete & POST /agentlb/client-keys/remove)
  if (
    (req.method === "POST" &&
      (normApiPath === "/api/keys/delete" ||
        normApiPath === "/client-keys/remove")) ||
    (req.method === "DELETE" &&
      (normApiPath === "/client-keys" || normApiPath === "/api/keys"))
  ) {
    let body;
    try {
      const raw = await readControlBody(req);
      body = JSON.parse(raw || "{}");
    } catch (err) {
      const tooLarge = err.message === "body too large";
      res.writeHead(tooLarge ? 413 : 400, {
        "Content-Type": "application/json",
      });
      res.end(
        JSON.stringify({
          ok: false,
          error: tooLarge ? "request body too large" : "invalid request body",
        }),
      );
      return true;
    }

    const target =
      typeof body?.name === "string"
        ? body.name.trim()
        : typeof body?.key === "string"
          ? body.key.trim()
          : "";
    if (!target) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: 'missing "name" or "key"' }));
      return true;
    }

    await atomicConfigUpdate((disk) => {
      if (Array.isArray(disk.proxy?.clientKeys)) {
        disk.proxy.clientKeys = disk.proxy.clientKeys.filter(
          (k) => k.name !== target && k.key !== target,
        );
      }
    });

    if (Array.isArray(config.proxy?.clientKeys)) {
      config.proxy.clientKeys = config.proxy.clientKeys.filter(
        (k) => k.name !== target && k.key !== target,
      );
    }

    if (hooks.reload) await hooks.reload();
    console.log("[AgentLB] Removed client access key (web control)");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, removed: true }));
    return true;
  }

  // Client Keys: Rotate
  if (
    req.method === "POST" &&
    (normApiPath === "/client-keys/rotate" ||
      normApiPath === "/api/keys/rotate")
  ) {
    let body;
    try {
      const raw = await readControlBody(req);
      body = JSON.parse(raw || "{}");
    } catch (err) {
      const tooLarge = err.message === "body too large";
      res.writeHead(tooLarge ? 413 : 400, {
        "Content-Type": "application/json",
      });
      res.end(
        JSON.stringify({
          ok: false,
          error: tooLarge ? "request body too large" : "invalid request body",
        }),
      );
      return true;
    }

    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: 'missing "name"' }));
      return true;
    }

    const newKey = "tc-" + randomBytes(24).toString("base64url");

    await atomicConfigUpdate((disk) => {
      if (!disk.proxy) disk.proxy = {};
      if (!Array.isArray(disk.proxy.clientKeys)) disk.proxy.clientKeys = [];
      const idx = disk.proxy.clientKeys.findIndex((k) => k.name === name);
      if (idx >= 0) {
        for (const entry of disk.proxy.clientKeys) {
          if (entry.name === name) entry.key = newKey;
        }
      } else {
        disk.proxy.clientKeys.push({
          name,
          key: newKey,
          created: new Date().toISOString(),
        });
      }
    });

    if (!config.proxy) config.proxy = {};
    if (!Array.isArray(config.proxy.clientKeys)) config.proxy.clientKeys = [];
    const memIdx = config.proxy.clientKeys.findIndex((k) => k.name === name);
    if (memIdx >= 0) {
      for (const entry of config.proxy.clientKeys) {
        if (entry.name === name) entry.key = newKey;
      }
    } else {
      config.proxy.clientKeys.push({
        name,
        key: newKey,
        created: new Date().toISOString(),
      });
    }

    if (hooks.reload) await hooks.reload();
    console.log("[AgentLB] Rotated client access key (web control)");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, client: { name, key: newKey } }));
    return true;
  }

  return false;
}
