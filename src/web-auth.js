import { createHash, createHmac, randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isLoopbackAddr } from './access-control.js';
import { sendSmtpMail, extractEnvelopeAddress } from './smtp-client.js';

const PROCESS_SESSION_SECRET = randomBytes(32);
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_LEN = 16;
const SCRYPT_MAXMEM = 32 * 1024 * 1024;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const INT_RE = /^\d+$/;
let pythonJobs = 0;

// Secrets travel over stdin, never in the process list or child error text.
function runPython(script, values, timeout = 5000) {
  if (pythonJobs >= 4) return Promise.reject(new Error('Authentication service busy'));
  pythonJobs++;
  return new Promise((resolve, reject) => {
    const child = execFile('python3', ['-c', script], { timeout, maxBuffer: 4096 }, (err, stdout, stderr) => {
      pythonJobs--;
      if (err) {
        const failure = new Error('Authentication helper failed');
        failure.code = err.code;
        if (err.code === 'ENOENT' || (typeof stderr === 'string' && /No module named\s+['"]?bcrypt/i.test(stderr))) {
          failure.missingLegacyHelper = true;
        }
        reject(failure);
      } else {
        resolve(stdout.trim());
      }
    });
    child.stdin.on('error', () => {}); // exit/timeout may close stdin first
    child.stdin.end(JSON.stringify(values));
  });
}

function scryptAsync(password, salt, keylen, options) {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, options, (err, dk) => (err ? reject(err) : resolve(dk)));
  });
}

async function hashScryptRaw(plainText) {
  const salt = randomBytes(SCRYPT_SALT_LEN);
  const dk = await scryptAsync(plainText, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${dk.toString('base64url')}`;
}

async function verifyScryptHash(candidate, stored) {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  if (!INT_RE.test(parts[1]) || !INT_RE.test(parts[2]) || !INT_RE.test(parts[3])) return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (N < 1024 || N > 65536 || (N & (N - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 8) return false;
  if (128 * N * r > SCRYPT_MAXMEM) return false;
  if (!B64URL_RE.test(parts[4]) || !B64URL_RE.test(parts[5])) return false;
  const salt = Buffer.from(parts[4], 'base64url');
  const expected = Buffer.from(parts[5], 'base64url');
  if (salt.length < 8 || salt.length > 64 || expected.length < 16 || expected.length > 128) return false;
  const derived = await scryptAsync(candidate, salt, expected.length, { N, r, p, maxmem: SCRYPT_MAXMEM });
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

async function verifyLegacyBcryptViaPython(candidate, passwordHash) {
  const out = await runPython(
    'import bcrypt, json, sys; p, h = json.load(sys.stdin); print("yes" if bcrypt.checkpw(p.encode(), h.encode()) else "no")',
    [candidate, passwordHash]
  );
  return out === 'yes';
}

export function isLegacyBcryptHash(hash) {
  return typeof hash === 'string' && /^\$2[ab]\$/.test(hash);
}

// Bounded, per-socket-peer and global limits; forwarded IP headers are untrusted.
export class AuthAttemptLimiter {
  constructor({ limit = 10, totalLimit = 60, windowMs = 60000, now = Date.now } = {}) {
    Object.assign(this, { limit, totalLimit, windowMs, now });
    this.peers = new Map();
    this.total = { count: 0, until: 0 };
  }
  /** @returns {number} Retry-After in seconds, or zero when admitted. */
  take(peer) {
    const now = this.now();
    for (const [key, entry] of this.peers) if (entry.until <= now) this.peers.delete(key);
    if (this.total.until <= now) this.total = { count: 0, until: now + this.windowMs };
    let entry = this.peers.get(peer);
    if (!entry && this.peers.size < 1024) {
      entry = { count: 0, until: now + this.windowMs };
      this.peers.set(peer, entry);
    }
    const blocked = !entry || entry.count >= this.limit || this.total.count >= this.totalLimit;
    if (blocked) return Math.max(1, Math.ceil(((entry?.count >= this.limit ? entry.until : this.total.until) - now) / 1000));
    entry.count++;
    this.total.count++;
    return 0;
  }
}

// In-memory store for active password reset requests (expires in 15 minutes)
const RESET_EXPIRY_MS = 15 * 60 * 1000;
const resetByToken = new Map();
const resetByPin = new Map();

function cleanExpiredResets() {
  const now = Date.now();
  for (const [token, data] of resetByToken.entries()) {
    if (data.expiresAt <= now) {
      resetByToken.delete(token);
      resetByPin.delete(data.pin);
    }
  }
}

/**
 * Verify candidate password against a native scrypt$ hash, legacy $2a$/$2b$ bcrypt hash,
 * or fallback API key, returning structured match metadata.
 */
export async function verifyPasswordDetailed(candidate, passwordHash, fallbackApiKey, opts = {}) {
  const noMatch = { ok: false, matchedBy: null, needsMigration: false };
  if (typeof candidate !== 'string' || !candidate || Buffer.byteLength(candidate) > 1024) return noMatch;

  // Check the master key before running password KDF / legacy helper.
  if (typeof fallbackApiKey === 'string' && fallbackApiKey) {
    const a = Buffer.from(candidate);
    const b = Buffer.from(fallbackApiKey);
    if (a.length === b.length && timingSafeEqual(a, b)) {
      return { ok: true, matchedBy: 'apiKey', needsMigration: false };
    }
  }

  if (typeof passwordHash === 'string' && passwordHash.startsWith('scrypt$')) {
    try {
      const ok = await verifyScryptHash(candidate, passwordHash);
      return ok ? { ok: true, matchedBy: 'scrypt', needsMigration: false } : noMatch;
    } catch {
      return noMatch;
    }
  }

  if (isLegacyBcryptHash(passwordHash)) {
    const verifyLegacy = typeof opts?.runLegacyBcrypt === 'function'
      ? opts.runLegacyBcrypt
      : verifyLegacyBcryptViaPython;
    try {
      const matched = await verifyLegacy(candidate, passwordHash);
      if (matched === true) {
        return { ok: true, matchedBy: 'bcrypt', needsMigration: true };
      }
      return noMatch;
    } catch (err) {
      const isMissingHelper =
        err?.code === 'ENOENT' ||
        err?.missingLegacyHelper === true ||
        (typeof err?.message === 'string' && /ENOENT|No module named\s+['"]?bcrypt|python3/i.test(err.message));
      if (isMissingHelper) {
        console.warn('[AgentLB] Legacy bcrypt password verification requires python3 + bcrypt; reset password or install py3-bcrypt to migrate to scrypt');
      } else {
        console.error('[AgentLB] Password verification helper unavailable or failed');
      }
      return noMatch;
    }
  }

  return noMatch;
}

/**
 * Verify candidate password against a hash or fallback API key.
 * Supports native scrypt$, optional legacy bcrypt ($2a$, $2b$) via python3, or fallback key comparison.
 */
export async function verifyPassword(candidate, passwordHash, fallbackApiKey, opts = {}) {
  const res = await verifyPasswordDetailed(candidate, passwordHash, fallbackApiKey, opts);
  return res.ok;
}

/**
 * Re-hash a verified legacy password (including pre-existing <12-char passwords) to native scrypt$.
 */
export async function migrateLegacyPasswordHash(plainText) {
  if (typeof plainText !== 'string' || !plainText || Buffer.byteLength(plainText) > 1024) {
    throw new Error('Legacy password must be a non-empty string up to 1024 UTF-8 bytes');
  }
  return hashScryptRaw(plainText);
}

/** Hash using native Node.js scrypt without spawning external processes. */
export async function hashPassword(plainText) {
  if (typeof plainText !== 'string' || plainText.length < 12 || Buffer.byteLength(plainText) > 72) {
    throw new Error('Password must contain at least 12 characters and at most 72 UTF-8 bytes');
  }
  return hashScryptRaw(plainText);
}

function pickNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * Determine whether session/logout cookies should carry the Secure attribute
 * based on socket TLS state, configured HTTPS publicUrl, or trusted proxy forwarding headers.
 */
export function shouldUseSecureCookie(req, config = {}, { isTrustedProxy, trustedProxies, env = process.env } = {}) {
  if (req?.socket?.encrypted === true) return true;

  const rawPublicUrl = pickNonEmpty(
    config?.proxy?.webAuth?.publicUrl,
    config?.proxy?.publicUrl,
    env?.AGENT_LB_PUBLIC_URL,
  );
  if (rawPublicUrl) {
    try {
      const parsed = new URL(rawPublicUrl);
      if (parsed.protocol === 'https:') return true;
    } catch {
      // Ignore invalid publicUrl here; password reset validation enforces strict URL rules.
    }
  }

  const effectiveTrustedProxies = trustedProxies ?? config?.proxy?.trustedProxies ?? env?.AGENT_LB_TRUSTED_PROXIES;
  const remoteAddr = req?.socket?.remoteAddress || '';
  const peerTrusted = isLoopbackAddr(remoteAddr) ||
    (typeof isTrustedProxy === 'function' && Boolean(isTrustedProxy(remoteAddr, effectiveTrustedProxies)));

  if (peerTrusted) {
    const rawXfp = req?.headers?.['x-forwarded-proto'];
    const xfpStr = Array.isArray(rawXfp) ? rawXfp.join(',') : (typeof rawXfp === 'string' ? rawXfp : '');
    const firstProto = xfpStr.split(',')[0].trim().toLowerCase();
    if (firstProto === 'https') return true;

    const rawFwd = req?.headers?.forwarded;
    const fwdStr = Array.isArray(rawFwd) ? rawFwd.join(',') : (typeof rawFwd === 'string' ? rawFwd : '');
    if (/(?:^|[;,]\s*)proto\s*=\s*"?https"?(?:\s*[;,]|$)/i.test(fwdStr)) return true;
  }

  return false;
}

export const VALID_USER_ROLES = Object.freeze(['admin', 'operator', 'viewer']);

export function normalizeUserRole(raw) {
  if (typeof raw !== 'string') return 'viewer';
  const lower = raw.trim().toLowerCase();
  return VALID_USER_ROLES.includes(lower) ? lower : 'viewer';
}

export function isValidUserRole(raw) {
  if (typeof raw !== 'string') return false;
  return VALID_USER_ROLES.includes(raw.trim().toLowerCase());
}

/**
 * Short non-secret revocation tag derived from a viewer's passwordHash so that
 * rotating a viewer password immediately invalidates active viewer cookies.
 */
export function viewerTokenVersion(passwordHash) {
  if (typeof passwordHash !== 'string' || !passwordHash) return null;
  return createHash('sha256').update(passwordHash).digest('base64url').slice(0, 16);
}

/**
 * Per-user revocation tag incorporating passwordHash, role, and sessionEpoch.
 * Rotating password, changing role, or calling revoke (incrementing sessionEpoch)
 * immediately invalidates all active cookies for that user.
 * Backward compatible with legacy viewer cookies when role === 'viewer' and sessionEpoch is 0/unset.
 */
export function userTokenVersion(user) {
  if (!user || typeof user.passwordHash !== 'string' || !user.passwordHash) return null;
  const role = normalizeUserRole(user.role);
  const epoch = Number.isInteger(user.sessionEpoch) && user.sessionEpoch > 0 ? user.sessionEpoch : 0;
  if (role === 'viewer' && epoch === 0) {
    return viewerTokenVersion(user.passwordHash);
  }
  return createHash('sha256')
    .update(`${user.passwordHash}|${role}|${epoch}`)
    .digest('base64url')
    .slice(0, 16);
}

/**
 * Create an HMAC-signed session token.
 */
export function createSessionToken(username, secret, maxAgeSeconds = 30 * 24 * 3600, opts = {}) {
  const role = isValidUserRole(opts?.role) ? opts.role.trim().toLowerCase() : 'admin';
  const payload = {
    u: username,
    exp: Date.now() + maxAgeSeconds * 1000,
    ...(role !== 'admin' ? { r: role } : {}),
    ...(opts?.scopedUser ? { su: 1, r: role } : {}),
    ...(typeof opts?.tokenVersion === 'string' && opts.tokenVersion ? { v: opts.tokenVersion } : {}),
  };
  const json = JSON.stringify(payload);
  const b64 = Buffer.from(json).toString('base64url');
  const hmac = createHmac('sha256', secret || PROCESS_SESSION_SECRET)
    .update(b64)
    .digest('base64url');
  return `${b64}.${hmac}`;
}

/**
 * Serialize a session Set-Cookie header.
 */
export function serializeSessionCookie(
  username,
  secret,
  maxAgeSeconds = 30 * 24 * 3600,
  { secure = true, role = 'admin', tokenVersion = null, scopedUser = false } = {},
) {
  const token = createSessionToken(username, secret, maxAgeSeconds, { role, tokenVersion, scopedUser });
  return `agentlb_session=${token}; Path=/; HttpOnly${secure ? '; Secure' : ''}; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

/**
 * Serialize a clear session Set-Cookie header.
 */
export function serializeLogoutCookie({ secure = true } = {}) {
  return `agentlb_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly${secure ? '; Secure' : ''}; SameSite=Lax`;
}

/**
 * Parse Cookie header and verify the agentlb_session token.
 */
export function verifySession(cookieHeader, secret) {
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return { valid: false };
  }
  const match = cookieHeader.match(/(?:^|;\s*)agentlb_session=([^;]+)/);
  if (!match) return { valid: false };

  const rawToken = match[1].trim();
  const parts = rawToken.split('.');
  if (parts.length !== 2) return { valid: false };

  const [b64, signature] = parts;
  const expectedHmac = createHmac('sha256', secret || PROCESS_SESSION_SECRET)
    .update(b64)
    .digest('base64url');

  const bSig = Buffer.from(signature);
  const bExp = Buffer.from(expectedHmac);
  if (bSig.length !== bExp.length || !timingSafeEqual(bSig, bExp)) {
    return { valid: false };
  }

  try {
    const payload = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (typeof payload.u !== 'string' || !payload.u || !Number.isFinite(payload.exp)) {
      return { valid: false };
    }
    if (Date.now() > payload.exp) {
      return { valid: false, expired: true };
    }
    const parsedRole = isValidUserRole(payload.r) ? payload.r.trim().toLowerCase() : 'admin';
    return {
      valid: true,
      username: payload.u,
      role: parsedRole,
      scopedUser: payload.su === 1 || parsedRole === 'viewer' || parsedRole === 'operator',
      tokenVersion: typeof payload.v === 'string' && payload.v ? payload.v : null,
    };
  } catch {
    return { valid: false };
  }
}

/**
 * Resolve and validate the operator-configured HTTPS public URL for password recovery links.
 * Precedence: config.proxy.webAuth.publicUrl -> config.proxy.publicUrl -> env.AGENT_LB_PUBLIC_URL.
 */
export function resolvePublicUrl(config = {}, env = process.env) {
  const trimmed = pickNonEmpty(
    config?.proxy?.webAuth?.publicUrl,
    config?.proxy?.publicUrl,
    env?.AGENT_LB_PUBLIC_URL,
  );
  if (!trimmed) {
    return {
      ok: false,
      error: 'Password reset requires configured publicUrl (config.proxy.webAuth.publicUrl, config.proxy.publicUrl, or AGENT_LB_PUBLIC_URL)',
    };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'publicUrl must be an HTTPS URL without embedded credentials' };
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return { ok: false, error: 'publicUrl must be an HTTPS URL without embedded credentials' };
  }
  return {
    ok: true,
    url: parsed.toString(),
    origin: parsed.origin,
    host: parsed.host,
  };
}

/**
 * Resolve and validate SMTP relay configuration from config.proxy.webAuth.smtp
 * with fallback to AGENT_LB_SMTP_* environment variables. Fails closed when unconfigured.
 */
export function resolveSmtpConfig(config = {}, env = process.env) {
  const raw = config?.proxy?.webAuth?.smtp || {};
  const pickString = (primary, fallback) => {
    const val = primary !== undefined && primary !== null && String(primary).trim() !== ''
      ? primary
      : fallback;
    return typeof val === 'string' ? val.trim() : '';
  };

  const host = pickString(raw.host, env?.AGENT_LB_SMTP_HOST);
  if (!host || /[\r\n\0\s]/.test(host)) {
    return { ok: false, error: 'SMTP host is required (config.proxy.webAuth.smtp.host or AGENT_LB_SMTP_HOST)' };
  }

  const from = pickString(raw.from, env?.AGENT_LB_SMTP_FROM);
  if (!from) {
    return { ok: false, error: 'SMTP from address is required (config.proxy.webAuth.smtp.from or AGENT_LB_SMTP_FROM)' };
  }
  try {
    extractEnvelopeAddress(from);
  } catch (err) {
    return { ok: false, error: err.message };
  }

  const rawPortVal = raw.port !== undefined && raw.port !== null && String(raw.port).trim() !== ''
    ? raw.port
    : env?.AGENT_LB_SMTP_PORT;
  let port = null;
  if (rawPortVal !== undefined && rawPortVal !== null && String(rawPortVal).trim() !== '') {
    const portStr = String(rawPortVal).trim();
    if (!INT_RE.test(portStr)) {
      return { ok: false, error: 'SMTP port must be an integer between 1 and 65535' };
    }
    port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: 'SMTP port must be an integer between 1 and 65535' };
    }
  }

  const rawTlsStr = pickString(raw.tls, env?.AGENT_LB_SMTP_TLS).toLowerCase();
  let tls;
  if (rawTlsStr) {
    if (rawTlsStr !== 'starttls' && rawTlsStr !== 'implicit' && rawTlsStr !== 'none') {
      return { ok: false, error: "SMTP tls must be one of 'starttls', 'implicit', or 'none'" };
    }
    tls = rawTlsStr;
  } else {
    tls = port === 465 ? 'implicit' : 'starttls';
  }

  if (port === null) {
    port = tls === 'implicit' ? 465 : 587;
  }

  const rawUser = raw.user !== undefined && raw.user !== null && raw.user !== ''
    ? raw.user
    : env?.AGENT_LB_SMTP_USER;
  const rawPass = raw.pass !== undefined && raw.pass !== null && raw.pass !== ''
    ? raw.pass
    : env?.AGENT_LB_SMTP_PASS;
  const user = typeof rawUser === 'string' && rawUser !== '' ? rawUser : undefined;
  const pass = typeof rawPass === 'string' && rawPass !== '' ? rawPass : undefined;
  if (Boolean(user) !== Boolean(pass)) {
    return { ok: false, error: 'SMTP authentication requires both user and pass' };
  }

  const rawReject = raw.rejectUnauthorized !== undefined && raw.rejectUnauthorized !== null
    ? raw.rejectUnauthorized
    : env?.AGENT_LB_SMTP_REJECT_UNAUTHORIZED;
  let rejectUnauthorized = true;
  if (rawReject === false) {
    rejectUnauthorized = false;
  } else if (typeof rawReject === 'string') {
    const lowered = rawReject.trim().toLowerCase();
    if (lowered === 'false' || lowered === '0') {
      rejectUnauthorized = false;
    }
  }

  const rawTimeoutVal = raw.timeoutMs !== undefined && raw.timeoutMs !== null && String(raw.timeoutMs).trim() !== ''
    ? raw.timeoutMs
    : env?.AGENT_LB_SMTP_TIMEOUT_MS;
  let timeoutMs = 10000;
  if (rawTimeoutVal !== undefined && rawTimeoutVal !== null && String(rawTimeoutVal).trim() !== '') {
    const tStr = String(rawTimeoutVal).trim();
    if (!INT_RE.test(tStr)) {
      return { ok: false, error: 'SMTP timeoutMs must be an integer between 1000 and 60000' };
    }
    timeoutMs = Number(tStr);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) {
      return { ok: false, error: 'SMTP timeoutMs must be an integer between 1000 and 60000' };
    }
  }

  const smtp = {
    host,
    port,
    tls,
    ...(user !== undefined ? { user, pass } : {}),
    from,
    rejectUnauthorized,
    timeoutMs,
    ...(raw.ca ? { ca: raw.ca } : {}),
  };

  return { ok: true, smtp };
}

/**
 * Send email via operator-configured native Node.js TLS/STARTTLS SMTP relay.
 */
export async function sendEmail(toAddress, subject, bodyText, config = {}) {
  const resolved = resolveSmtpConfig(config);
  if (!resolved.ok) {
    console.error('[AgentLB] Password reset email unavailable: SMTP is not configured');
    return false;
  }
  try {
    await sendSmtpMail(resolved.smtp, {
      to: toAddress,
      subject,
      text: bodyText,
    });
    return true;
  } catch (err) {
    let reason = err?.message || 'unknown error';
    if (resolved.smtp.pass) {
      reason = reason.split(resolved.smtp.pass).join('[REDACTED]');
    }
    console.error(`[AgentLB] Password reset email delivery failed: ${reason}`);
    return false;
  }
}

/**
 * Initiate password reset for user or email.
 */
export async function requestPasswordReset(target, config = {}, { send = sendEmail } = {}) {
  cleanExpiredResets();

  const webAuth = config?.proxy?.webAuth || {};
  const validUser = (webAuth.username || 'admin').trim().toLowerCase();
  const validEmail = (webAuth.email || '').trim().toLowerCase();

  // Public URL is operator configuration, never a request Host header.
  const pub = resolvePublicUrl(config);
  if (!pub.ok) {
    return { ok: false, error: pub.error };
  }

  // Fail closed when default SMTP transport is unconfigured (before user matching).
  if (send === sendEmail) {
    const smtpRes = resolveSmtpConfig(config);
    if (!smtpRes.ok) {
      return { ok: false, error: smtpRes.error };
    }
  }

  const input = typeof target === 'string' ? target.trim().toLowerCase() : '';
  const response = { ok: true, message: 'Jeśli konto istnieje, instrukcje resetowania zostały wysłane.' };
  if (!validEmail || (input !== validUser && input !== validEmail)) return response;

  const token = randomBytes(32).toString('hex');
  const pin = randomInt(100000, 1000000).toString();
  const expiresAt = Date.now() + RESET_EXPIRY_MS;

  const data = {
    username: validUser,
    email: validEmail,
    token,
    pin,
    expiresAt
  };

  const resetUrl = `${pub.origin}/dashboard?reset_token=${token}`;
  const emailBody = `Cześć,

Otrzymaliśmy prośbę o zresetowanie hasła do panelu Agent LB (${pub.origin}).

Aby ustawić nowe hasło, kliknij w poniższy link:
${resetUrl}

Możesz również podać jednorazowy 6-cyfrowy kod PIN:
${pin}

Link oraz kod PIN są ważne przez 15 minut.
Jeśli nie prosiłeś o reset hasła, możesz bezpiecznie zignorować tę wiadomość.

--
Agent LB Security System
`;

  const sent = await send(validEmail, '[Agent LB] Resetowanie hasła do panelu', emailBody, config);
  if (!sent) {
    return { ok: false, error: 'Błąd podczas wysyłania wiadomości e-mail. Spróbuj ponownie później.' };
  }

  // Keep one active reset per user and only commit after successful delivery.
  for (const [oldToken, old] of resetByToken) {
    if (old.username === validUser) { resetByToken.delete(oldToken); resetByPin.delete(old.pin); }
  }
  resetByToken.set(token, data);
  resetByPin.set(pin, data);
  return response;
}

/**
 * Validate a password reset token or PIN code.
 */
export function validateResetCode(code) {
  cleanExpiredResets();
  if (!code || typeof code !== 'string') return null;
  const trimmed = code.trim();
  const data = resetByToken.get(trimmed) || resetByPin.get(trimmed);
  if (!data || data.expiresAt <= Date.now()) return null;
  return data;
}

/**
 * Complete password reset: verify token/PIN, hash new password, consume token.
 */
export async function completePasswordReset(code, newPassword, persist = async () => {}) {
  const data = validateResetCode(code);
  if (!data || data.processing) return { ok: false, error: 'Kod resetujący lub link wygasł bądź jest nieprawidłowy.' };
  if (typeof newPassword !== 'string' || newPassword.length < 12 || Buffer.byteLength(newPassword) > 72) {
    return { ok: false, error: 'Nowe hasło musi zawierać co najmniej 12 znaków i najwyżej 72 bajty UTF-8.' };
  }
  data.processing = true;
  try {
    const newHash = await hashPassword(newPassword);
    if (validateResetCode(code) !== data) return { ok: false, error: 'Kod resetujący wygasł.' };
    const result = { ok: true, username: data.username, newHash, email: data.email };
    await persist(result);
    // Failed persistence leaves the code usable for a retry.
    resetByToken.delete(data.token);
    resetByPin.delete(data.pin);
    return result;
  } finally {
    data.processing = false;
  }
}
