// Grok subscription accounts.
//
// A Grok seat is a login, like Claude, Codex and AGY — not an xAI API key.
// This build of the Grok CLI has no sign-in client we can impersonate, so the
// login is the official `grok login --device-auth` in its own home directory.
// The session it writes is what later requests spend at cli-chat-proxy.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { proxyFetch } from './upstream-fetch.js';
import { tokenPairFromResponse } from './oauth.js';
import { providerOf } from './provider.js';

export const DEFAULT_GROK_CREDENTIALS_PATH = '~/.grok/auth.json';

export const GROK_UPSTREAM = 'https://cli-chat-proxy.grok.com';
export const GROK_TOKEN_ENDPOINT = 'https://auth.x.ai/oauth2/token';
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const URL_WAIT_MS = 25_000;
const MAX_LOGINS = 3;

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

export function grokBinary() {
  const fromEnv = process.env.AGENT_LB_GROK_BIN;
  const candidates = [fromEnv, join(homedir(), '.local/bin/grok'), join(homedir(), '.grok/bin/grok')]
    .filter(Boolean);
  return candidates.find(path => existsSync(path)) || 'grok';
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function pickAccessToken(obj) {
  for (const key of ['access_token', 'accessToken', 'key', 'token']) {
    const value = obj[key];
    if (typeof value === 'string' && value.length >= 20) return value;
  }
  return null;
}

function pickString(obj, keys) {
  for (const key of keys) {
    if (typeof obj[key] === 'string' && obj[key]) return obj[key];
  }
  return null;
}

function pickExpiry(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value !== 'string' || !value) return null;
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return parsed;
  if (/^\d+$/.test(value)) {
    const n = Number(value);
    return n < 1e12 ? n * 1000 : n;
  }
  return null;
}

/** Read a Grok CLI auth.json. Returns null when it has no access token. */
export function parseGrokAuth(raw) {
  const root = asRecord(raw);
  if (!root) return null;
  const candidates = [root];
  for (const value of Object.values(root)) {
    const record = asRecord(value);
    if (record) candidates.push(record);
  }
  for (const obj of candidates) {
    const accessToken = pickAccessToken(obj);
    if (!accessToken) continue;
    return {
      accessToken,
      refreshToken: pickString(obj, ['refresh_token', 'refreshToken']),
      expiresAt: pickExpiry(obj.expires_at ?? obj.expiresAt),
      email: pickString(obj, ['email']),
      clientId: pickString(obj, ['oidc_client_id', 'client_id', 'oidcClientId']),
      issuer: pickString(obj, ['oidc_issuer', 'issuer']),
      accountId: pickString(obj, ['user_id', 'principal_id', 'accountId']),
    };
  }
  return null;
}

/**
 * Attempt to recover a Grok OAuth account's credentials from local Grok CLI
 * auth files (`account.importFrom`, `$GROK_HOME/auth.json`, `~/.grok/auth.json`).
 *
 * Matches strictly by `accountId` (preferred) or `email` on shared files so
 * credentials are never mixed across accounts, and rejects any token matching
 * `_deadRefreshToken`.
 */
export async function tryRecoverGrokAccountFromLocalAuth(account, {
  authPaths = null,
  readFn = (p) => readFile(p, 'utf8'),
  home = homedir(),
  env = process.env,
} = {}) {
  if (!account || providerOf(account) !== 'grok' || account.type !== 'oauth' || account.upstream) {
    return { recovered: false };
  }
  const acctId = account.accountId ? String(account.accountId).trim() : '';
  const acctEmail = account.email ? String(account.email).trim().toLowerCase() : '';
  const explicitImport = typeof account.importFrom === 'string' && account.importFrom.trim()
    ? account.importFrom.trim()
    : null;
  if (!acctId && !acctEmail && !explicitImport) {
    return { recovered: false };
  }

  const candidates = [];
  const addCandidate = (p) => {
    if (typeof p === 'string' && p.trim() && !candidates.includes(p.trim())) {
      candidates.push(p.trim());
    }
  };
  if (Array.isArray(authPaths)) {
    for (const p of authPaths) addCandidate(p);
  } else {
    addCandidate(explicitImport);
    if (env?.GROK_HOME) addCandidate(join(env.GROK_HOME, 'auth.json'));
    addCandidate(DEFAULT_GROK_CREDENTIALS_PATH);
  }

  const sharedPaths = new Set([DEFAULT_GROK_CREDENTIALS_PATH.replace(/^~/, home)]);
  if (env?.GROK_HOME) sharedPaths.add(join(env.GROK_HOME, 'auth.json').replace(/^~/, home));

  for (const path of candidates) {
    const resolved = path.replace(/^~/, home);
    let parsed;
    try {
      parsed = parseGrokAuth(JSON.parse(await readFn(resolved)));
    } catch {
      continue;
    }
    if (!parsed?.accessToken) continue;

    // Always verify identity when the account carries stored identity fields,
    // or whenever reading from a shared default Grok auth path.
    const isDedicatedImport = Boolean(
      explicitImport && path === explicitImport && !sharedPaths.has(resolved),
    );
    const mustVerifyIdentity = Boolean(acctId || acctEmail || !isDedicatedImport);
    if (mustVerifyIdentity) {
      if (!acctId && !acctEmail) continue;
      const candId = parsed.accountId ? String(parsed.accountId).trim() : '';
      const candEmail = parsed.email ? String(parsed.email).trim().toLowerCase() : '';
      const matched = acctId
        ? Boolean(candId && candId === acctId)
        : Boolean(acctEmail && candEmail && candEmail === acctEmail);
      if (!matched) continue;
    }

    const candRefresh = parsed.refreshToken || parsed.accessToken;
    if (account._deadRefreshToken && (candRefresh === account._deadRefreshToken || parsed.accessToken === account._deadRefreshToken)) {
      continue;
    }
    const currentSession = account._grokSession || account.refreshToken;
    const isDifferent =
      candRefresh !== currentSession
      || parsed.accessToken !== account.credential;
    if (!isDifferent) continue;

    return {
      recovered: true,
      source: path,
      tokens: {
        accessToken: parsed.accessToken,
        refreshToken: candRefresh,
        expiresAt: parsed.expiresAt ?? (Date.now() + 3600_000),
      },
    };
  }
  return { recovered: false };
}

/**
 * Exchange a Grok refresh token at auth.x.ai.
 * The client id is the one the CLI stored. A session from any other issuer
 * is not sent anywhere — the account has to sign in again.
 */
export async function refreshGrokToken(refreshToken, { clientId, issuer, endpoint = GROK_TOKEN_ENDPOINT } = {}) {
  if (!refreshToken || !clientId || (issuer && issuer !== 'https://auth.x.ai')) {
    const err = new Error('Grok session cannot be refreshed; sign in again');
    err.status = 400;
    throw err;
  }
  const timeoutMs = Number(process.env.AGENT_LB_REFRESH_TIMEOUT_MS) || 30_000;
  const res = await proxyFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`Grok token refresh failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return tokenPairFromResponse(await res.json(), { previousRefreshToken: refreshToken });
}

/**
 * A Cursor login is not a token cli-chat-proxy will accept. The Grok CLI
 * turns it into a short xAI token with this GET. The long login stays on disk.
 */
export const GROK_MINT_ENDPOINT = 'https://api2.cursor.sh/auth/grok-build-xai-token';

export function isCursorGrokSession(account) {
  if (!account || account.type !== 'oauth' || account.provider !== 'grok') return false;
  if (account.oidcIssuer === 'https://auth.x.ai') return false;
  return account.oidcIssuer === 'https://cursor.com' || !account.oidcClientId;
}

export async function mintGrokAccessToken(sessionToken, { endpoint = GROK_MINT_ENDPOINT, fetchImpl = proxyFetch } = {}) {
  if (!sessionToken) {
    const err = new Error('Grok login is missing');
    err.status = 401;
    throw err;
  }
  const res = await fetchImpl(endpoint, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${sessionToken}`,
      Accept: 'application/json',
      'x-cursor-client-version': 'cli-2026.08.11',
      'x-cursor-client-type': 'cli',
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    const err = new Error(`Grok sign-in could not be used (${res.status})`);
    err.status = res.status;
    throw err;
  }
  let data;
  try {
    data = await res.json();
  } catch {
    const err = new Error('Grok sign-in did not return a usable token');
    err.status = 502;
    throw err;
  }
  const accessToken = typeof data?.accessToken === 'string' ? data.accessToken : '';
  const seconds = Number(data?.expiresInSeconds);
  if (data?.outcome !== 'token' || accessToken.length < 20 || !Number.isFinite(seconds) || seconds <= 0) {
    const err = new Error('Grok sign-in did not return a usable token');
    err.status = 502;
    throw err;
  }
  return { accessToken, expiresAt: Date.now() + seconds * 1000 };
}

/** Plan limit for a Grok login. The short token reads billing; the long login reads the plan name. */
export const GROK_BILLING_URL = `${GROK_UPSTREAM}/v1/billing?format=credits`;
export const GROK_PLAN_URL = 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo';

/**
 * `creditUsagePercent` is already 0–100 (6 means 6%). The card stores 0–1.
 * A weekly pool is not a 5-hour session, so the caller must not copy it onto unified5h.
 */
export function parseGrokBilling(data) {
  const config = asRecord(data?.config) || asRecord(data) || {};
  let percent = Number(config.creditUsagePercent);
  if (!Number.isFinite(percent)) {
    const products = Array.isArray(config.productUsage) ? config.productUsage : [];
    const build = products.find(item => /grok/i.test(String(item?.product || ''))) || products[0];
    percent = Number(build?.usagePercent);
  }
  if (!Number.isFinite(percent)) return null;
  const end = config.billingPeriodEnd || asRecord(config.currentPeriod)?.end || null;
  const resetAt = typeof end === 'string' || typeof end === 'number' ? Date.parse(end) : NaN;
  const kind = String(asRecord(config.currentPeriod)?.type || '');
  return {
    period: /MONTH/i.test(kind) ? 'monthly' : 'weekly',
    utilization: Math.max(0, percent) / 100,
    resetAt: Number.isFinite(resetAt) ? resetAt : null,
  };
}

export function parseGrokPlanName(data) {
  const name = asRecord(data?.planInfo)?.planName;
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  return trimmed ? trimmed.slice(0, 64) : null;
}

async function readBody(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Read the plan limit. Billing uses the short xAI token. The plan name uses the
 * Cursor login and is optional: a failure there still returns the weekly number.
 * Never send either token to Anthropic or ChatGPT.
 */
export async function fetchGrokUsage(sessionToken, accessToken, {
  fetchImpl = proxyFetch,
  billingUrl = GROK_BILLING_URL,
  planUrl = GROK_PLAN_URL,
} = {}) {
  if (!accessToken) return { error: 'Grok login is missing', status: 401 };
  let res;
  try {
    res = await fetchImpl(billingUrl, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        'x-grok-client-version': '2.0.15',
        'x-grok-client-identifier': 'xai-grok-cli',
        'x-xai-token-auth': 'xai-grok-cli',
      },
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    return { error: 'Grok usage could not be read', status: 0 };
  }
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    return { error: `Grok usage could not be read (${res.status})`, status: res.status };
  }
  const parsed = parseGrokBilling(await readBody(res));
  if (!parsed) return { error: 'Grok usage did not include a limit', status: 502 };

  let planType = null;
  if (sessionToken) {
    try {
      const planRes = await fetchImpl(planUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${sessionToken}`,
          accept: 'application/json',
          'content-type': 'application/json',
          'connect-protocol-version': '1',
          'x-cursor-client-version': 'cli-2026.08.11',
          'x-cursor-client-type': 'cli',
        },
        body: '{}',
        signal: AbortSignal.timeout(20000),
      });
      if (planRes.ok) planType = parseGrokPlanName(await readBody(planRes));
      else await planRes.body?.cancel?.().catch(() => {});
    } catch {
      planType = null;
    }
  }
  return { ...parsed, planType };
}

function killTree(child) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch { /* not a group leader */ }
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
}

export class GrokLoginManager {
  constructor({ binary = grokBinary, spawnImpl = spawn } = {}) {
    this.binary = binary;
    this.spawnImpl = spawnImpl;
    this.logins = new Map();
  }

  _active() {
    let n = 0;
    for (const login of this.logins.values()) if (!login.done) n += 1;
    return n;
  }

  _note(login, chunk) {
    const ansiRe = new RegExp(String.fromCharCode(27) + '\\[[0-9;?]*[ -/]*[@-~]', 'g');
    const clean = chunk.toString('utf8').replace(ansiRe, '');
    login.output = (login.output + clean).slice(-8192);
    if (!login.url) {
      const match = /https:\/\/[^\s"'<>]+/.exec(login.output);
      if (match) login.url = match[0].replace(/[),.;]+$/, '');
    }
    if (!login.userCode) {
      const code = /(?:user[ _-]?code|code|kod)\s*[:=]\s*([A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})+)/i.exec(login.output);
      if (code) login.userCode = code[1];
    }
    this._pickGrok(login);
  }

  // The CLI first asks "Cursor" or "Grok" and waits for a key.
  // Pick Grok. Without this, the window sits there and no link ever appears.
  _pickGrok(login) {
    if (login.picked || login.url || login.credentials) return;
    if (!login.output.includes('Sign in with Grok')) return;
    login.picked = true;
    try { login.child?.stdin?.write('\x1b[B\r'); } catch { /* menu already closed */ }
  }

  _readAuth(login) {
    if (login.credentials) return;
    const file = join(login.home, '.grok', 'auth.json');
    if (!existsSync(file)) return;
    try {
      const parsed = parseGrokAuth(JSON.parse(readFileSync(file, 'utf8')));
      if (parsed?.accessToken) login.credentials = parsed;
    } catch { /* the CLI may still be writing the file */ }
  }

  _finish(login, error) {
    if (login.done) return;
    login.done = true;
    if (error && !login.credentials) login.error = error;
    clearTimeout(login.timer);
    clearInterval(login.watch);
    try { login.child?.stdin?.end(); } catch { /* already closed */ }
    killTree(login.child);
    try { rmSync(login.home, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  cancel(id) {
    const login = this.logins.get(id);
    if (!login) return;
    this._finish(login, 'Logowanie Grok przerwane');
    this.logins.delete(id);
  }

  /**
   * Start a device login. Resolves once the CLI prints a link, or rejects
   * when it exits without one.
   */
  start() {
    if (this._active() >= MAX_LOGINS) {
      return Promise.reject(new Error('Inne logowanie Grok już trwa'));
    }
    const home = mkdtempSync(join(tmpdir(), 'grok-login-'));
    mkdirSync(join(home, '.grok'), { recursive: true });
    const socket = join(home, '.grok', 'leader-agentlb.sock');
    const bin = this.binary();
    const args = ['login', '--device-auth', '--leader-socket', socket];
    const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config') };
    for (const key of ['XAI_API_KEY', 'GROK_CODE_XAI_API_KEY', 'GROK_AUTH_PATH', 'GROK_AUTH']) delete env[key];
    const child = process.platform === 'win32'
      ? this.spawnImpl(bin, args, { cwd: home, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
      : this.spawnImpl('script', ['-qfec', [bin, ...args].map(shellQuote).join(' '), '/dev/null'], {
        cwd: home, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
    const id = randomBytes(16).toString('hex');
    const login = {
      id, home, child, output: '', url: null, userCode: null,
      credentials: null, error: null, done: false, exited: false,
    };
    this.logins.set(id, login);
    const onData = chunk => {
      this._note(login, chunk);
      this._readAuth(login);
      if (login.credentials) this._finish(login);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', err => this._finish(login, err.message || 'Nie udało się uruchomić grok'));
    child.on('exit', () => {
      login.exited = true;
      this._readAuth(login);
      if (login.credentials) this._finish(login);
      else if (!login.done) this._finish(login, 'Logowanie Grok skończyło się zanim sesja się zapisała');
    });
    login.watch = setInterval(() => {
      this._readAuth(login);
      if (login.credentials) this._finish(login);
    }, 500);
    login.watch.unref?.();
    login.timer = setTimeout(() => this._finish(login, 'Logowanie Grok trwało za długo'), LOGIN_WINDOW_MS);
    login.timer.unref?.();

    const expiresAt = Date.now() + LOGIN_WINDOW_MS;
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        this._finish(login, 'Grok nie pokazał linku logowania');
        this.logins.delete(id);
        reject(new Error('Grok nie pokazał linku logowania'));
      }, URL_WAIT_MS);
      const tick = () => {
        if (login.url || login.credentials) {
          clearTimeout(deadline);
          resolve({
            loginId: id,
            verificationUrl: login.url,
            userCode: login.userCode,
            expiresAt,
            interval: 3,
          });
          return;
        }
        if (login.error) {
          clearTimeout(deadline);
          this.logins.delete(id);
          reject(new Error(login.error));
          return;
        }
        setTimeout(tick, 200);
      };
      tick();
    });
  }

  poll(id) {
    const login = this.logins.get(id);
    if (!login) return { status: 'error', error: 'To logowanie Grok już wygasło' };
    this._readAuth(login);
    if (login.credentials) this._finish(login);
    if (login.credentials) {
      const credentials = login.credentials;
      this.logins.delete(id);
      return { status: 'complete', credentials };
    }
    if (login.error) {
      const error = login.error;
      this.logins.delete(id);
      return { status: 'error', error };
    }
    return { status: 'pending', verificationUrl: login.url, userCode: login.userCode };
  }
}

export const grokLogins = new GrokLoginManager();
