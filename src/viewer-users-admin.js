import { hashPassword, isValidUserRole, normalizeUserRole } from './web-auth.js';
import { readControlJson } from './control-body.js';
import { isValidMuseAccountNameSegment } from './muse-accounts.js';

const USERNAME_RE = /^[a-zA-Z0-9._-]{2,48}$/;
export const MAX_RBAC_AUDIT_LOG = 100;

const OPERATOR_ALLOWED_GET = new Set([
  '/api/auth/verify',
  '/api/auth/session',
  '/status',
  '/api/status',
  '/api/health-check/status',
  '/health-check/status',
  '/api/agy/accounts',
  '/api/muse/accounts',
  '/api/muse/extension/version',
  '/api/muse/extension/bundle.json',
  '/api/muse/extension/bundle.zip',
  '/api/inspector/requests',
  '/api/inspector/stream',
  '/inspector/requests',
  '/inspector/stream',
  '/api/analytics',
  '/analytics',
  '/api/fleet/capacity',
  '/fleet/capacity',
  '/api/alerts',
  '/api/drain/status',
  '/drain/status',
]);

const OPERATOR_ALLOWED_POST = new Set([
  '/api/health-check/run',
  '/health-check/run',
  '/api/accounts/toggle',
  '/accounts/toggle',
  '/api/accounts/priority',
  '/accounts/priority',
  '/api/accounts/probe',
  '/accounts/probe',
  '/api/accounts/probe-single',
  '/accounts/probe-single',
  '/api/accounts/reset-cb',
  '/accounts/reset-cb',
  '/api/accounts/bulk',
  '/accounts/bulk',
  '/api/test/chat',
  '/api/chat/test',
  '/api/drain',
  '/drain',
  '/api/drain/cancel',
  '/drain/cancel',
  '/api/agy/accounts/check',
  '/api/agy/accounts/test',
  '/api/agy/accounts/pin',
  '/api/agy/accounts/enable',
  '/api/agy/accounts/clear-quota',
  '/api/agy/accounts/clear-health',
  '/api/agy/accounts/subscription',
  '/api/muse/send',
  '/api/muse/broadcast',
  '/api/muse/check-all',
]);

const OPERATOR_ALLOWED_MUSE_POST_SEGMENT_RE = /^\/api\/muse\/accounts\/([^/]+)\/(?:send|check|check-drive|token-limit|import-session|login-session(?:\/(?:complete|cancel))?|oauth\/(?:start|poll|cancel|refresh|import))$/;

/**
 * Determines whether a scoped `operator` role is permitted to invoke the
 * given HTTP method and normalized API path. Explicitly excludes user/RBAC
 * administration, API key management, raw credential export, billing export,
 * system backup/reboot, OAuth login mutations, and routing/alert config edits.
 */
export function isOperatorAllowedPath(method, normApiPath) {
  if (method === 'GET') return OPERATOR_ALLOWED_GET.has(normApiPath);
  if (method === 'POST') {
    if (OPERATOR_ALLOWED_POST.has(normApiPath)) return true;
    const m = normApiPath.match(OPERATOR_ALLOWED_MUSE_POST_SEGMENT_RE);
    return Boolean(m && isValidMuseAccountNameSegment(m[1]));
  }
  return false;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function publicUserView(u) {
  return {
    username: u.username,
    role: normalizeUserRole(u.role),
    clientName: u.clientName || null,
    disabled: Boolean(u.disabled),
    sessionEpoch: Number.isInteger(u.sessionEpoch) && u.sessionEpoch > 0 ? u.sessionEpoch : 0,
    createdAt: u.createdAt || null,
    lastLoginAt: typeof u.lastLoginAt === 'number' && Number.isFinite(u.lastLoginAt) && u.lastLoginAt > 0 ? u.lastLoginAt : null,
    loginCount: typeof u.loginCount === 'number' && Number.isFinite(u.loginCount) && u.loginCount >= 0 ? Math.floor(u.loginCount) : 0,
  };
}

function normalizeClientName(raw, config) {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') return { error: 'clientName must be a string' };
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 100) return { error: 'clientName too long (max 100 chars)' };
  const keys = config?.proxy?.clientKeys || [];
  if (!keys.some((k) => k && k.name === trimmed)) {
    return { error: `Nie znaleziono stacji / klucza API "${trimmed}"` };
  }
  return trimmed;
}

export function pushAuditEntry(targetWebAuth, entry) {
  const list = Array.isArray(targetWebAuth.auditLog) ? targetWebAuth.auditLog : [];
  list.unshift(entry);
  if (list.length > MAX_RBAC_AUDIT_LOG) {
    list.length = MAX_RBAC_AUDIT_LOG;
  }
  targetWebAuth.auditLog = list;
  return entry;
}

export function appendAuditEntry(targetWebAuth, { actor, action, target, role = null, details = null }) {
  const entry = {
    timestamp: Date.now(),
    actor: String(actor || 'admin'),
    action: String(action),
    target: String(target || ''),
    ...(role ? { role: normalizeUserRole(role) } : {}),
    ...(details ? { details: String(details).slice(0, 160) } : {}),
  };
  return pushAuditEntry(targetWebAuth, entry);
}

function buildDaily7dSeries(clientName, analyticsStore, todayTokens, todayRequests) {
  const now = Date.now();
  const dayMs = 86_400_000;
  const todayUtcStart = Math.floor(now / dayMs) * dayMs;
  const byDay = new Map();
  for (let i = 6; i >= 0; i -= 1) {
    const dayStr = new Date(todayUtcStart - i * dayMs).toISOString().slice(0, 10);
    byDay.set(dayStr, { date: dayStr, tokens: 0, requests: 0 });
  }

  if (analyticsStore && typeof analyticsStore.query === 'function') {
    try {
      let q = analyticsStore.query({ range: '7d', client: clientName, now });
      if (q && q.totals && q.totals.requests === 0 && q.totals.inputTokens === 0 && q.totals.outputTokens === 0) {
        const allQ = analyticsStore.query({ range: '7d', now });
        const clientsBreakdown = allQ?.byClient || allQ?.breakdowns?.clients;
        if (clientsBreakdown && typeof clientsBreakdown === 'object') {
          const lower = clientName.toLowerCase();
          const matchedKey = Object.keys(clientsBreakdown).find((k) => k.toLowerCase() === lower && k !== clientName);
          if (matchedKey) {
            q = analyticsStore.query({ range: '7d', client: matchedKey, now });
          }
        }
      }
      if (q && Array.isArray(q.series)) {
        for (const pt of q.series) {
          if (!pt || typeof pt.ts !== 'number') continue;
          const dayStr = new Date(pt.ts).toISOString().slice(0, 10);
          const bucket = byDay.get(dayStr);
          if (!bucket) continue;
          bucket.tokens += (pt.inputTokens || 0) + (pt.outputTokens || 0);
          bucket.requests += pt.requests || 0;
        }
      }
    } catch {
      // Analytics rollup is optional; never fail GET /api/users.
    }
  }

  const todayStr = new Date(todayUtcStart).toISOString().slice(0, 10);
  const todayBucket = byDay.get(todayStr);
  if (todayBucket) {
    if (todayTokens > todayBucket.tokens) todayBucket.tokens = todayTokens;
    if (todayRequests > todayBucket.requests && todayTokens > 0) {
      todayBucket.requests = Math.max(todayBucket.requests, todayRequests);
    }
  }

  return Array.from(byDay.values());
}

function buildUserTokenUsage(clientName, clientUsage, analyticsStore = null) {
  if (!clientName || typeof clientName !== 'string' || (!clientUsage && !analyticsStore)) return null;
  const trimmed = clientName.trim();
  if (!trimmed) return null;
  let c = typeof clientUsage?.getClient === 'function' ? clientUsage.getClient(trimmed) : null;
  if (!c && clientUsage?.clients instanceof Map) {
    const lower = trimmed.toLowerCase();
    for (const [k, val] of clientUsage.clients.entries()) {
      if (typeof k === 'string' && k.toLowerCase() === lower) {
        c = val;
        break;
      }
    }
  }
  const nowIso = new Date().toISOString();
  const today = nowIso.slice(0, 10);
  const month = nowIso.slice(0, 7);
  const inputTokens = c && Number.isFinite(c.inputTokens) ? c.inputTokens : 0;
  const outputTokens = c && Number.isFinite(c.outputTokens) ? c.outputTokens : 0;
  const dailyTokens = c && c.dailyResetDay === today && Number.isFinite(c.dailyTokens) ? c.dailyTokens : 0;
  const monthlyTokens = c && c.monthlyResetMonth === month && Number.isFinite(c.monthlyTokens) ? c.monthlyTokens : 0;
  const totalCostUsd = c && Number.isFinite(c.totalCostUsd) ? Math.round(c.totalCostUsd * 10000) / 10000 : 0;
  const dailyCostUsd = c && c.dailyResetDay === today && Number.isFinite(c.dailyCostUsd) ? Math.round(c.dailyCostUsd * 10000) / 10000 : 0;
  const monthlyCostUsd = c && c.monthlyResetMonth === month && Number.isFinite(c.monthlyCostUsd) ? Math.round(c.monthlyCostUsd * 10000) / 10000 : 0;
  const clientRequests = c && Number.isFinite(c.requests) ? c.requests : 0;
  const daily7d = buildDaily7dSeries(trimmed, analyticsStore, dailyTokens, clientRequests);
  const last7dTokens = daily7d.reduce((sum, d) => sum + d.tokens, 0);
  const last7dRequests = daily7d.reduce((sum, d) => sum + d.requests, 0);
  const totalTokens = Math.max(inputTokens + outputTokens, last7dTokens);
  const requests = Math.max(clientRequests, last7dRequests);
  const effectiveDailyTokens = Math.max(dailyTokens, daily7d[daily7d.length - 1]?.tokens || 0);
  return {
    clientName: trimmed,
    requests,
    inputTokens,
    outputTokens,
    totalTokens,
    dailyTokens: effectiveDailyTokens,
    last7dTokens,
    last7dRequests,
    monthlyTokens: Math.max(monthlyTokens, last7dTokens),
    totalCostUsd,
    dailyCostUsd,
    monthlyCostUsd,
    lastUsedAt: c && typeof c.lastUsed === 'number' && Number.isFinite(c.lastUsed) ? c.lastUsed : null,
    daily7d,
  };
}

/**
 * Admin-only CRUD & revocation endpoints for scoped RBAC users (`admin`,
 * `operator`, `viewer`) stored in `config.proxy.webAuth.users`.
 * Caller MUST enforce `isAdmin` and same-origin before delegating here.
 *
 * Routes:
 *   GET  /api/users
 *   GET  /api/users/audit
 *   POST /api/users         { username, password, role?, clientName? }
 *   POST /api/users/update  { username, role?, disabled?, clientName?, password? }
 *   POST /api/users/revoke  { username }
 *   POST /api/users/delete  { username }
 */
export async function handleViewerUsersAdmin(
  req,
  res,
  { normApiPath, config, atomicConfigUpdate, clientUsage = null, analyticsStore = null, actor = 'admin', actorIsScoped = false },
) {
  if (
    normApiPath !== '/api/users' &&
    normApiPath !== '/api/users/audit' &&
    normApiPath !== '/api/users/update' &&
    normApiPath !== '/api/users/revoke' &&
    normApiPath !== '/api/users/delete'
  ) {
    return false;
  }

  const getUsers = () => (Array.isArray(config?.proxy?.webAuth?.users) ? config.proxy.webAuth.users : []);
  const adminName = String(config?.proxy?.webAuth?.username || 'admin').trim().toLowerCase();
  const actorLower = String(actor || '').trim().toLowerCase();

  if (req.method === 'GET' && normApiPath === '/api/users') {
    sendJson(res, 200, {
      ok: true,
      users: getUsers()
        .filter((u) => u && typeof u.username === 'string')
        .map((u) => ({
          ...publicUserView(u),
          tokenUsage: buildUserTokenUsage(u.clientName, clientUsage, analyticsStore),
        })),
    });
    return true;
  }

  if (req.method === 'GET' && normApiPath === '/api/users/audit') {
    const auditLog = Array.isArray(config?.proxy?.webAuth?.auditLog)
      ? config.proxy.webAuth.auditLog.slice(0, MAX_RBAC_AUDIT_LOG)
      : [];
    sendJson(res, 200, {
      ok: true,
      auditLog,
    });
    return true;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    return true;
  }

  let body;
  try {
    body = await readControlJson(req);
  } catch (err) {
    sendJson(res, err?.message === 'body too large' ? 413 : 400, {
      ok: false,
      error: err?.message === 'body too large' ? 'Request body too large' : 'Invalid JSON body',
    });
    return true;
  }

  const username = typeof body?.username === 'string' ? body.username.trim() : '';

  if (normApiPath === '/api/users') {
    if (!USERNAME_RE.test(username)) {
      sendJson(res, 400, {
        ok: false,
        error: 'Login musi mieć 2–48 znaków (litery, cyfry, ., _, -)',
      });
      return true;
    }
    if (username.toLowerCase() === adminName || username.toLowerCase() === 'admin') {
      sendJson(res, 409, { ok: false, error: 'Ten login jest zarezerwowany dla administratora' });
      return true;
    }
    if (getUsers().some((u) => u && String(u.username || '').toLowerCase() === username.toLowerCase())) {
      sendJson(res, 409, { ok: false, error: `Użytkownik "${username}" już istnieje` });
      return true;
    }
    let role = 'viewer';
    if (body?.role !== undefined && body?.role !== null && body?.role !== '') {
      if (!isValidUserRole(body.role)) {
        sendJson(res, 400, { ok: false, error: "role must be 'admin', 'operator', or 'viewer'" });
        return true;
      }
      role = normalizeUserRole(body.role);
    }
    const password = typeof body?.password === 'string' ? body.password : '';
    if (password.length < 12 || Buffer.byteLength(password) > 72) {
      sendJson(res, 400, { ok: false, error: 'Hasło musi mieć od 12 do 72 znaków' });
      return true;
    }
    const clientNorm = normalizeClientName(body?.clientName, config);
    if (clientNorm && typeof clientNorm === 'object' && clientNorm.error) {
      sendJson(res, 400, { ok: false, error: clientNorm.error });
      return true;
    }
    let passwordHash;
    try {
      passwordHash = await hashPassword(password);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || 'Invalid password' });
      return true;
    }
    const entry = {
      username,
      passwordHash,
      role,
      clientName: clientNorm || null,
      disabled: false,
      sessionEpoch: 0,
      createdAt: Date.now(),
      lastLoginAt: null,
      loginCount: 0,
    };
    let auditEntry = null;
    try {
      await atomicConfigUpdate((disk) => {
        disk.proxy ||= {};
        disk.proxy.webAuth ||= {};
        disk.proxy.webAuth.users = Array.isArray(disk.proxy.webAuth.users) ? disk.proxy.webAuth.users : [];
        if (disk.proxy.webAuth.users.some((u) => u && String(u.username || '').toLowerCase() === username.toLowerCase())) {
          throw Object.assign(new Error(`Użytkownik "${username}" już istnieje`), { statusCode: 409 });
        }
        disk.proxy.webAuth.users.push(entry);
        auditEntry = appendAuditEntry(disk.proxy.webAuth, {
          actor,
          action: 'user.create',
          target: username,
          role,
        });
      });
    } catch (err) {
      sendJson(res, err?.statusCode || 500, { ok: false, error: err?.message || 'Nie udało się zapisać konta' });
      return true;
    }
    config.proxy ||= {};
    config.proxy.webAuth ||= {};
    config.proxy.webAuth.users = [...getUsers(), entry];
    if (auditEntry) pushAuditEntry(config.proxy.webAuth, auditEntry);
    sendJson(res, 201, { ok: true, user: publicUserView(entry) });
    return true;
  }

  if (normApiPath === '/api/users/update') {
    if (!username) {
      sendJson(res, 400, { ok: false, error: 'Brak nazwy użytkownika' });
      return true;
    }
    const existing = getUsers().find((u) => u && String(u.username || '').toLowerCase() === username.toLowerCase());
    if (!existing) {
      sendJson(res, 404, { ok: false, error: `Nie znaleziono użytkownika "${username}"` });
      return true;
    }
    const isSelf = Boolean(actorIsScoped && actorLower && actorLower === existing.username.toLowerCase());
    const updates = {};
    const changedFields = [];
    if (typeof body?.disabled === 'boolean') {
      if (isSelf && body.disabled === true) {
        sendJson(res, 400, { ok: false, error: 'Cannot disable your own active administrator account' });
        return true;
      }
      updates.disabled = body.disabled;
      changedFields.push(body.disabled ? 'disabled' : 'enabled');
    }
    if (body?.role !== undefined && body?.role !== null && body?.role !== '') {
      if (!isValidUserRole(body.role)) {
        sendJson(res, 400, { ok: false, error: "role must be 'admin', 'operator', or 'viewer'" });
        return true;
      }
      const nextRole = normalizeUserRole(body.role);
      if (isSelf && nextRole !== 'admin') {
        sendJson(res, 400, { ok: false, error: 'Cannot demote your own active administrator account' });
        return true;
      }
      updates.role = nextRole;
      changedFields.push(`role=${nextRole}`);
    }
    if (Object.prototype.hasOwnProperty.call(body || {}, 'clientName')) {
      const clientNorm = normalizeClientName(body.clientName, config);
      if (clientNorm && typeof clientNorm === 'object' && clientNorm.error) {
        sendJson(res, 400, { ok: false, error: clientNorm.error });
        return true;
      }
      updates.clientName = clientNorm || null;
      changedFields.push('clientName');
    }
    if (typeof body?.password === 'string' && body.password.length > 0) {
      if (body.password.length < 12 || Buffer.byteLength(body.password) > 72) {
        sendJson(res, 400, { ok: false, error: 'Hasło musi mieć od 12 do 72 znaków' });
        return true;
      }
      try {
        updates.passwordHash = await hashPassword(body.password);
        changedFields.push('password');
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err?.message || 'Invalid password' });
        return true;
      }
    }
    let updatedUser = null;
    let auditEntry = null;
    try {
      await atomicConfigUpdate((disk) => {
        const list = disk.proxy?.webAuth?.users;
        if (!Array.isArray(list)) throw Object.assign(new Error('Nie znaleziono użytkownika'), { statusCode: 404 });
        const target = list.find((u) => u && String(u.username || '').toLowerCase() === username.toLowerCase());
        if (!target) throw Object.assign(new Error('Nie znaleziono użytkownika'), { statusCode: 404 });
        Object.assign(target, updates);
        updatedUser = { ...target };
        auditEntry = appendAuditEntry(disk.proxy.webAuth, {
          actor,
          action: 'user.update',
          target: target.username,
          role: target.role,
          details: changedFields.join(', ') || 'noop',
        });
      });
    } catch (err) {
      sendJson(res, err?.statusCode || 500, { ok: false, error: err?.message || 'Nie udało się zaktualizować konta' });
      return true;
    }
    Object.assign(existing, updates);
    if (auditEntry) {
      config.proxy ||= {};
      config.proxy.webAuth ||= {};
      pushAuditEntry(config.proxy.webAuth, auditEntry);
    }
    sendJson(res, 200, { ok: true, user: publicUserView(updatedUser || existing) });
    return true;
  }

  if (normApiPath === '/api/users/revoke') {
    if (!username) {
      sendJson(res, 400, { ok: false, error: 'Brak nazwy użytkownika' });
      return true;
    }
    const existing = getUsers().find((u) => u && String(u.username || '').toLowerCase() === username.toLowerCase());
    if (!existing) {
      sendJson(res, 404, { ok: false, error: `Nie znaleziono użytkownika "${username}"` });
      return true;
    }
    let nextEpoch = 1;
    let auditEntry = null;
    try {
      await atomicConfigUpdate((disk) => {
        const list = disk.proxy?.webAuth?.users;
        if (!Array.isArray(list)) throw Object.assign(new Error('Nie znaleziono użytkownika'), { statusCode: 404 });
        const target = list.find((u) => u && String(u.username || '').toLowerCase() === username.toLowerCase());
        if (!target) throw Object.assign(new Error('Nie znaleziono użytkownika'), { statusCode: 404 });
        nextEpoch = (Number.isInteger(target.sessionEpoch) && target.sessionEpoch >= 0 ? target.sessionEpoch : 0) + 1;
        target.sessionEpoch = nextEpoch;
        auditEntry = appendAuditEntry(disk.proxy.webAuth, {
          actor,
          action: 'user.revoke_sessions',
          target: target.username,
          role: target.role,
          details: `epoch=${nextEpoch}`,
        });
      });
    } catch (err) {
      sendJson(res, err?.statusCode || 500, { ok: false, error: err?.message || 'Nie udało się unieważnić sesji' });
      return true;
    }
    existing.sessionEpoch = nextEpoch;
    if (auditEntry) {
      config.proxy ||= {};
      config.proxy.webAuth ||= {};
      pushAuditEntry(config.proxy.webAuth, auditEntry);
    }
    sendJson(res, 200, { ok: true, revoked: existing.username, sessionEpoch: nextEpoch });
    return true;
  }

  if (normApiPath === '/api/users/delete') {
    if (!username) {
      sendJson(res, 400, { ok: false, error: 'Brak nazwy użytkownika' });
      return true;
    }
    const lower = username.toLowerCase();
    const existing = getUsers().find((u) => u && String(u.username || '').toLowerCase() === lower);
    if (!existing) {
      sendJson(res, 404, { ok: false, error: `Nie znaleziono użytkownika "${username}"` });
      return true;
    }
    if (actorIsScoped && actorLower && actorLower === existing.username.toLowerCase()) {
      sendJson(res, 400, { ok: false, error: 'Cannot delete your own active administrator account' });
      return true;
    }
    let auditEntry = null;
    try {
      await atomicConfigUpdate((disk) => {
        if (Array.isArray(disk.proxy?.webAuth?.users)) {
          disk.proxy.webAuth.users = disk.proxy.webAuth.users.filter(
            (u) => !(u && String(u.username || '').toLowerCase() === lower),
          );
          auditEntry = appendAuditEntry(disk.proxy.webAuth, {
            actor,
            action: 'user.delete',
            target: existing.username,
            role: existing.role,
          });
        }
      });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || 'Nie udało się usunąć konta' });
      return true;
    }
    if (Array.isArray(config.proxy?.webAuth?.users)) {
      config.proxy.webAuth.users = config.proxy.webAuth.users.filter(
        (u) => !(u && String(u.username || '').toLowerCase() === lower),
      );
      if (auditEntry) pushAuditEntry(config.proxy.webAuth, auditEntry);
    }
    sendJson(res, 200, { ok: true, deleted: username });
    return true;
  }

  return false;
}
