// Outbound operational alert notifications (`OBS-05`):
// - Fail-closed `validateAlertsConfig()` (pure — MUST NOT import `src/config.js`!)
// - Secret redaction (`redactAlertConfig` / `redactAlertsConfig`) & update merge (`mergeAlertConfigSecrets`)
// - Bounded non-blocking async delivery queue with per-alert cooldown/deduplication
//   dispatching via hardened `src/smtp-client.js` and SSRF-guarded `src/egress-guard.js`.

import { randomUUID } from 'node:crypto';
import { sendSmtpMail, extractEnvelopeAddress, encodeMimeHeader } from './smtp-client.js';
import { resolveSmtpConfig } from './web-auth.js';
import { validateWebhookUrl, sendGuardedWebhook } from './egress-guard.js';
import { maskSecret } from './access-control.js';

export const DEFAULT_ALERTS_CONFIG = Object.freeze({
  enabled: false,
  cooldownSeconds: 900,
  evalIntervalSeconds: 30,
  thresholds: Object.freeze({
    poolQuota: 0.90,
    ttftSpikeMs: 15_000,
    ttftMinSamples: 3,
    eventLoopLagMs: 500,
    agyQueueSaturation: 0.75,
    oauthExpiryWarnSeconds: 3600,
    clientKeyExpiryWarnSeconds: 604_800,
    prepaidBalanceWarnUsd: 1.0,
    minHealthyAccountsPerProvider: 1,
  }),
  smtp: Object.freeze({
    enabled: false,
    useWebAuthSmtp: true,
    to: Object.freeze([]),
  }),
  webhooks: Object.freeze([]),
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TOP_LEVEL_KEYS = new Set(['enabled', 'cooldownSeconds', 'evalIntervalSeconds', 'thresholds', 'smtp', 'webhooks']);
const THRESHOLD_KEYS = new Set([
  'poolQuota',
  'ttftSpikeMs',
  'ttftMinSamples',
  'eventLoopLagMs',
  'agyQueueSaturation',
  'oauthExpiryWarnSeconds',
  'clientKeyExpiryWarnSeconds',
  'prepaidBalanceWarnUsd',
  'minHealthyAccountsPerProvider',
]);
const SMTP_KEYS = new Set([
  'enabled',
  'useWebAuthSmtp',
  'to',
  'host',
  'port',
  'tls',
  'from',
  'user',
  'pass',
  'timeoutMs',
  'rejectUnauthorized',
  'ehloDomain',
  'ca',
]);
const WEBHOOK_KEYS = new Set(['id', 'name', 'enabled', 'url', 'secret', 'timeoutMs', 'minSeverity', 'headers']);
const HOP_BY_HOP_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection']);
const WEBHOOK_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const CONTROL_RE = /[\r\n\0]/;
const SENSITIVE_HEADER_RE = /auth|token|key|secret|cookie|sign/i;
const SECRET_FIELD_RE = /(?:token|secret|password|apikey|api_key|authorization|cookie|privatekey|^pass$|_pass$)/i;
const SAFE_FLAG_KEYS = new Set(['hasRefreshToken', 'hasPass', 'hasSecret']);
const SEVERITY_RANK = Object.freeze({ info: 0, warning: 1, critical: 2 });

function assertPlainObject(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} must be a plain object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`${path} must be a plain object`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`${path} contains forbidden prototype key "${key}"`);
    }
  }
}

function assertAllowedKeys(obj, allowed, path) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`${path} contains unknown key "${key}"`);
    }
  }
}

function assertOptionalBool(value, path) {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error(`${path} must be a boolean`);
  }
}

function assertIntRange(value, min, max, path) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${path} must be an integer between ${min} and ${max}`);
  }
}

function assertRatioRange(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${path} must be a finite number in (0, 1]`);
  }
}

function validateSmtpBlock(smtp) {
  assertPlainObject(smtp, 'alerts.smtp');
  assertAllowedKeys(smtp, SMTP_KEYS, 'alerts.smtp');
  assertOptionalBool(smtp.enabled, 'alerts.smtp.enabled');
  assertOptionalBool(smtp.useWebAuthSmtp, 'alerts.smtp.useWebAuthSmtp');
  assertOptionalBool(smtp.rejectUnauthorized, 'alerts.smtp.rejectUnauthorized');

  if (smtp.to !== undefined) {
    if (!Array.isArray(smtp.to) || smtp.to.length > 10) {
      throw new Error('alerts.smtp.to must be an array of at most 10 email addresses');
    }
    for (let i = 0; i < smtp.to.length; i += 1) {
      extractEnvelopeAddress(smtp.to[i]);
    }
  }
  if (smtp.enabled === true && (!Array.isArray(smtp.to) || smtp.to.length === 0)) {
    throw new Error('alerts.smtp.to must contain at least 1 recipient when alerts.smtp.enabled is true');
  }

  if (smtp.host !== undefined && smtp.host !== '') {
    if (typeof smtp.host !== 'string' || CONTROL_RE.test(smtp.host) || /\s/.test(smtp.host.trim()) || !smtp.host.trim()) {
      throw new Error('alerts.smtp.host must be a valid hostname without whitespace or control characters');
    }
  }
  if (smtp.port !== undefined) {
    assertIntRange(smtp.port, 1, 65535, 'alerts.smtp.port');
  }
  if (smtp.tls !== undefined && smtp.tls !== 'starttls' && smtp.tls !== 'implicit' && smtp.tls !== 'none') {
    throw new Error("alerts.smtp.tls must be 'starttls', 'implicit', or 'none'");
  }
  if (smtp.from !== undefined && smtp.from !== '') {
    extractEnvelopeAddress(smtp.from);
  }
  if (smtp.timeoutMs !== undefined) {
    assertIntRange(smtp.timeoutMs, 1000, 60_000, 'alerts.smtp.timeoutMs');
  }
  if (smtp.ehloDomain !== undefined && smtp.ehloDomain !== '') {
    if (typeof smtp.ehloDomain !== 'string' || CONTROL_RE.test(smtp.ehloDomain) || /\s/.test(smtp.ehloDomain.trim())) {
      throw new Error('alerts.smtp.ehloDomain must be a non-empty string without whitespace or control characters');
    }
  }

  const hasUser = smtp.user !== undefined && smtp.user !== null && smtp.user !== '';
  const hasPass = smtp.pass !== undefined && smtp.pass !== null && smtp.pass !== '';
  if (hasUser !== hasPass) {
    throw new Error('alerts.smtp authentication requires both user and pass');
  }
  if (hasUser) {
    if (typeof smtp.user !== 'string' || CONTROL_RE.test(smtp.user)) {
      throw new Error('alerts.smtp.user must be a string without CR, LF, or NUL');
    }
    if (typeof smtp.pass !== 'string' || CONTROL_RE.test(smtp.pass)) {
      throw new Error('alerts.smtp.pass must be a string without CR, LF, or NUL');
    }
  }
}

function validateWebhookEntry(entry, index, seenIds, { allowLoopbackForTests }) {
  const path = `alerts.webhooks[${index}]`;
  assertPlainObject(entry, path);
  assertAllowedKeys(entry, WEBHOOK_KEYS, path);

  if (typeof entry.id !== 'string' || !WEBHOOK_ID_RE.test(entry.id)) {
    throw new Error(`${path}.id must match /^[a-zA-Z0-9._-]{1,64}$/`);
  }
  if (seenIds.has(entry.id)) {
    throw new Error(`Duplicate webhook id "${entry.id}"`);
  }
  seenIds.add(entry.id);

  if (entry.name !== undefined) {
    if (typeof entry.name !== 'string' || entry.name.length > 80 || CONTROL_RE.test(entry.name)) {
      throw new Error(`${path}.name must be a string of at most 80 characters without control characters`);
    }
  }
  assertOptionalBool(entry.enabled, `${path}.enabled`);
  validateWebhookUrl(entry.url, { allowLoopbackForTests });

  if (entry.secret !== undefined && entry.secret !== null) {
    if (typeof entry.secret !== 'string' || entry.secret.length > 512 || CONTROL_RE.test(entry.secret)) {
      throw new Error(`${path}.secret must be a string of at most 512 characters without control characters`);
    }
  }
  if (entry.timeoutMs !== undefined) {
    assertIntRange(entry.timeoutMs, 500, 30_000, `${path}.timeoutMs`);
  }
  if (entry.minSeverity !== undefined && !(entry.minSeverity in SEVERITY_RANK)) {
    throw new Error(`${path}.minSeverity must be 'info', 'warning', or 'critical'`);
  }
  if (entry.headers !== undefined) {
    assertPlainObject(entry.headers, `${path}.headers`);
    const pairs = Object.entries(entry.headers);
    if (pairs.length > 10) {
      throw new Error(`${path}.headers may contain at most 10 entries`);
    }
    for (const [hk, hv] of pairs) {
      if (typeof hv !== 'string' || !hk.trim() || CONTROL_RE.test(hk) || CONTROL_RE.test(hv)) {
        throw new Error(`${path}.headers["${hk}"] must be a string without CR, LF, or NUL`);
      }
      if (HOP_BY_HOP_HEADERS.has(hk.toLowerCase())) {
        throw new Error(`${path}.headers must not override hop-by-hop header "${hk}"`);
      }
    }
  }
}

/**
 * Pure fail-closed validator for `config.alerts`.
 * Returns `null` cleanly when `alertsCfg` is `undefined` or `null`.
 * Throws a descriptive `Error` on any schema, SSRF, or injection violation.
 */
export function validateAlertsConfig(alertsCfg, { allowLoopbackForTests = false } = {}) {
  if (alertsCfg === undefined || alertsCfg === null) return null;
  assertPlainObject(alertsCfg, 'alerts');
  assertAllowedKeys(alertsCfg, TOP_LEVEL_KEYS, 'alerts');

  assertOptionalBool(alertsCfg.enabled, 'alerts.enabled');
  if (alertsCfg.cooldownSeconds !== undefined) {
    assertIntRange(alertsCfg.cooldownSeconds, 0, 86_400, 'alerts.cooldownSeconds');
  }
  if (alertsCfg.evalIntervalSeconds !== undefined) {
    assertIntRange(alertsCfg.evalIntervalSeconds, 5, 3600, 'alerts.evalIntervalSeconds');
  }

  if (alertsCfg.thresholds !== undefined) {
    assertPlainObject(alertsCfg.thresholds, 'alerts.thresholds');
    assertAllowedKeys(alertsCfg.thresholds, THRESHOLD_KEYS, 'alerts.thresholds');
    const t = alertsCfg.thresholds;
    if (t.poolQuota !== undefined) assertRatioRange(t.poolQuota, 'alerts.thresholds.poolQuota');
    if (t.ttftSpikeMs !== undefined) assertIntRange(t.ttftSpikeMs, 100, 600_000, 'alerts.thresholds.ttftSpikeMs');
    if (t.ttftMinSamples !== undefined) assertIntRange(t.ttftMinSamples, 1, 100, 'alerts.thresholds.ttftMinSamples');
    if (t.eventLoopLagMs !== undefined) assertIntRange(t.eventLoopLagMs, 50, 60_000, 'alerts.thresholds.eventLoopLagMs');
    if (t.agyQueueSaturation !== undefined) assertRatioRange(t.agyQueueSaturation, 'alerts.thresholds.agyQueueSaturation');
    if (t.oauthExpiryWarnSeconds !== undefined) assertIntRange(t.oauthExpiryWarnSeconds, 60, 2_592_000, 'alerts.thresholds.oauthExpiryWarnSeconds');
    if (t.clientKeyExpiryWarnSeconds !== undefined) assertIntRange(t.clientKeyExpiryWarnSeconds, 60, 7_776_000, 'alerts.thresholds.clientKeyExpiryWarnSeconds');
    if (t.prepaidBalanceWarnUsd !== undefined) {
      if (typeof t.prepaidBalanceWarnUsd !== 'number' || !Number.isFinite(t.prepaidBalanceWarnUsd) || t.prepaidBalanceWarnUsd < 0 || t.prepaidBalanceWarnUsd > 10_000) {
        throw new Error('alerts.thresholds.prepaidBalanceWarnUsd must be a finite number in [0, 10000]');
      }
    }
    if (t.minHealthyAccountsPerProvider !== undefined) {
      assertIntRange(t.minHealthyAccountsPerProvider, 0, 100, 'alerts.thresholds.minHealthyAccountsPerProvider');
    }
  }

  if (alertsCfg.smtp !== undefined) {
    validateSmtpBlock(alertsCfg.smtp);
  }

  if (alertsCfg.webhooks !== undefined) {
    if (!Array.isArray(alertsCfg.webhooks) || alertsCfg.webhooks.length > 10) {
      throw new Error('alerts.webhooks must be an array of at most 10 entries');
    }
    const seenIds = new Set();
    for (let i = 0; i < alertsCfg.webhooks.length; i += 1) {
      validateWebhookEntry(alertsCfg.webhooks[i], i, seenIds, { allowLoopbackForTests });
    }
  }

  return alertsCfg;
}

function redactWebhookUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.search) return `${parsed.origin}${parsed.pathname}`;
    const maskedKeys = [];
    for (const key of parsed.searchParams.keys()) {
      maskedKeys.push(`${encodeURIComponent(key)}=***`);
    }
    return `${parsed.origin}${parsed.pathname}?${maskedKeys.join('&')}`;
  } catch {
    return rawUrl.split('?')[0];
  }
}

/**
 * Produce a deep sanitized copy of `config.alerts` safe for `GET /api/alerts/config`.
 */
export function redactAlertConfig(alertsCfg) {
  const src = alertsCfg && typeof alertsCfg === 'object' ? alertsCfg : {};
  const rawThresholds = src.thresholds && typeof src.thresholds === 'object' ? src.thresholds : {};
  const rawSmtp = src.smtp && typeof src.smtp === 'object' ? src.smtp : {};
  const rawWebhooks = Array.isArray(src.webhooks) ? src.webhooks : [];

  const smtpCopy = {
    enabled: Boolean(rawSmtp.enabled),
    useWebAuthSmtp: rawSmtp.useWebAuthSmtp !== false,
    to: Array.isArray(rawSmtp.to) ? [...rawSmtp.to] : [],
    ...(rawSmtp.host !== undefined ? { host: rawSmtp.host } : {}),
    ...(rawSmtp.port !== undefined ? { port: rawSmtp.port } : {}),
    ...(rawSmtp.tls !== undefined ? { tls: rawSmtp.tls } : {}),
    ...(rawSmtp.from !== undefined ? { from: rawSmtp.from } : {}),
    ...(rawSmtp.user !== undefined ? { user: rawSmtp.user } : {}),
    ...(rawSmtp.timeoutMs !== undefined ? { timeoutMs: rawSmtp.timeoutMs } : {}),
    ...(rawSmtp.rejectUnauthorized !== undefined ? { rejectUnauthorized: rawSmtp.rejectUnauthorized } : {}),
    ...(rawSmtp.ehloDomain !== undefined ? { ehloDomain: rawSmtp.ehloDomain } : {}),
    pass: rawSmtp.pass ? maskSecret(rawSmtp.pass) : '',
    hasPass: Boolean(rawSmtp.pass),
  };

  const webhooksCopy = rawWebhooks.map((w) => {
    const headersCopy = {};
    if (w?.headers && typeof w.headers === 'object') {
      for (const [hk, hv] of Object.entries(w.headers)) {
        headersCopy[hk] = SENSITIVE_HEADER_RE.test(hk) ? maskSecret(hv) : hv;
      }
    }
    return {
      id: w?.id || '',
      ...(w?.name !== undefined ? { name: w.name } : {}),
      enabled: Boolean(w?.enabled),
      url: redactWebhookUrl(w?.url),
      ...(w?.timeoutMs !== undefined ? { timeoutMs: w.timeoutMs } : {}),
      ...(w?.minSeverity !== undefined ? { minSeverity: w.minSeverity } : {}),
      ...(w?.headers !== undefined ? { headers: headersCopy } : {}),
      secret: w?.secret ? maskSecret(w.secret) : '',
      hasSecret: Boolean(w?.secret),
    };
  });

  return {
    enabled: Boolean(src.enabled),
    cooldownSeconds: src.cooldownSeconds ?? DEFAULT_ALERTS_CONFIG.cooldownSeconds,
    evalIntervalSeconds: src.evalIntervalSeconds ?? DEFAULT_ALERTS_CONFIG.evalIntervalSeconds,
    thresholds: { ...DEFAULT_ALERTS_CONFIG.thresholds, ...rawThresholds },
    smtp: smtpCopy,
    webhooks: webhooksCopy,
  };
}

export const redactAlertsConfig = redactAlertConfig;

/**
 * Merge secrets from `existing` alerts config into `incoming` when omitted
 * (`undefined`) or sent back as the masked placeholder, while clearing secrets
 * explicitly passed as `null` or `''`.
 */
export function mergeAlertConfigSecrets(incoming, existing) {
  if (!incoming || typeof incoming !== 'object') return incoming;
  const merged = structuredClone(incoming);

  if (merged.smtp && typeof merged.smtp === 'object') {
    const prevPass = existing?.smtp?.pass;
    if (merged.smtp.pass === null || merged.smtp.pass === '') {
      delete merged.smtp.pass;
    } else if (prevPass && (merged.smtp.pass === undefined || merged.smtp.pass === maskSecret(prevPass))) {
      merged.smtp.pass = prevPass;
    }
    delete merged.smtp.hasPass;
  }

  if (Array.isArray(merged.webhooks)) {
    const existingById = new Map();
    for (const prev of existing?.webhooks || []) {
      if (prev?.id) existingById.set(prev.id, prev);
    }
    for (const w of merged.webhooks) {
      if (!w || typeof w !== 'object') continue;
      const prev = existingById.get(w.id);
      if (prev?.url && typeof w.url === 'string' && w.url === redactWebhookUrl(prev.url)) {
        w.url = prev.url;
      }
      if (w.secret === null || w.secret === '') {
        w.secret = null;
      } else if (prev?.secret && (w.secret === undefined || w.secret === maskSecret(prev.secret))) {
        w.secret = prev.secret;
      }
      if (w.headers && typeof w.headers === 'object' && prev?.headers && typeof prev.headers === 'object') {
        for (const [hk, hv] of Object.entries(w.headers)) {
          if (SENSITIVE_HEADER_RE.test(hk) && prev.headers[hk] && hv === maskSecret(prev.headers[hk])) {
            w.headers[hk] = prev.headers[hk];
          }
        }
      }
      delete w.hasSecret;
    }
  }

  return merged;
}

function sanitizeDetails(value) {
  if (Array.isArray(value)) return value.map((item) => sanitizeDetails(item));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (!SAFE_FLAG_KEYS.has(key) && SECRET_FIELD_RE.test(key)) continue;
    out[key] = sanitizeDetails(val);
  }
  return out;
}

function buildAlertPayload(alert, evaluatedAt, event = 'agentlb.alert') {
  return {
    event,
    deliveryId: randomUUID(),
    id: String(alert.id || alert.name),
    name: String(alert.name || alert.id),
    severity: alert.severity || 'warning',
    firing: Boolean(alert.firing),
    summary: String(alert.summary || ''),
    i18nKey: String(alert.i18nKey || `alert.${alert.id || alert.name}`),
    since: alert.since || null,
    evaluatedAt,
    details: sanitizeDetails(alert.details || {}),
  };
}

function formatAlertEmail(payload) {
  const sev = String(payload.severity || 'warning').toUpperCase();
  const subject = `[AgentLB ${sev}] ${payload.name}: ${payload.summary}`.replace(/[\r\n\0]+/g, ' ').slice(0, 180);
  // Pre-verify MIME header cleanliness with encodeMimeHeader so control chars can never slip through.
  encodeMimeHeader(subject);
  const text = [
    `Event: ${payload.event}`,
    `Alert: ${payload.name} (${sev})`,
    `Summary: ${payload.summary}`,
    `Since: ${payload.since || payload.evaluatedAt}`,
    `Evaluated At: ${payload.evaluatedAt}`,
    '',
    'Details:',
    JSON.stringify(payload.details, null, 2),
  ].join('\n');
  return { subject, text };
}

export class AlertNotifier {
  constructor({
    alertEngine,
    config = {},
    alertsConfig = null,
    env = process.env,
    sendMail = sendSmtpMail,
    sendWebhook = sendGuardedWebhook,
    now = () => Date.now(),
    maxQueue = 64,
    maxConcurrency = 2,
    maxCooldownEntries = 512,
    log = () => {},
    allowLoopbackForTests = false,
  } = {}) {
    this._alertEngine = alertEngine;
    this._config = config || {};
    this._alertsConfig = alertsConfig ?? this._config?.alerts ?? DEFAULT_ALERTS_CONFIG;
    this._env = env;
    this._sendMail = sendMail;
    this._sendWebhook = sendWebhook;
    this._now = now;
    this._maxQueue = Math.max(1, Number(maxQueue) || 64);
    this._maxConcurrency = Math.max(1, Number(maxConcurrency) || 2);
    this._maxCooldownEntries = Math.max(1, Number(maxCooldownEntries) || 512);
    this._log = log;
    this._allowLoopbackForTests = Boolean(allowLoopbackForTests);

    this._started = false;
    this._timer = null;
    this._timerIntervalMs = null;
    this._queue = [];
    this._inFlight = 0;
    this._cooldown = new Map();
    this._stats = {
      sent: 0,
      failed: 0,
      droppedQueueFull: 0,
    };
  }

  _syncTimer() {
    const shouldRun = this._started && Boolean(this._alertsConfig?.enabled);
    if (!shouldRun) {
      if (this._timer) {
        clearInterval(this._timer);
        this._timer = null;
        this._timerIntervalMs = null;
      }
      return;
    }

    const evalSec = Number(this._alertsConfig?.evalIntervalSeconds) || DEFAULT_ALERTS_CONFIG.evalIntervalSeconds;
    const intervalMs = Math.max(5, evalSec) * 1000;
    if (this._timer && this._timerIntervalMs === intervalMs) return;
    if (this._timer) clearInterval(this._timer);

    this._timerIntervalMs = intervalMs;
    this._timer = setInterval(() => {
      this.pollAndNotify();
    }, intervalMs);
    this._timer.unref?.();
  }

  configure(nextAlertsConfig, nextRootConfig = undefined) {
    if (nextRootConfig !== undefined) {
      this._config = nextRootConfig || {};
    }
    this._alertsConfig = nextAlertsConfig ?? this._config?.alerts ?? DEFAULT_ALERTS_CONFIG;
    this._syncTimer();
  }

  start() {
    this._started = true;
    this._syncTimer();
  }

  stop() {
    this._started = false;
    this._syncTimer();
    this._queue.length = 0;
  }

  _resolveAlertSmtp({ requireEnabled = true } = {}) {
    const smtpCfg = this._alertsConfig?.smtp;
    if (!smtpCfg || typeof smtpCfg !== 'object') {
      return { ok: false, error: 'Alert SMTP is not configured' };
    }
    if (requireEnabled && !smtpCfg.enabled) {
      return { ok: false, error: 'Alert SMTP is disabled' };
    }
    const to = Array.isArray(smtpCfg.to)
      ? smtpCfg.to.filter((addr) => typeof addr === 'string' && addr.trim() !== '')
      : [];
    if (to.length === 0) {
      return { ok: false, error: 'Alert SMTP has no recipients configured' };
    }

    let base = {};
    if (smtpCfg.useWebAuthSmtp !== false) {
      const inherited = resolveSmtpConfig(this._config, this._env);
      if (inherited.ok) {
        base = inherited.smtp;
      }
    }

    const host = (typeof smtpCfg.host === 'string' && smtpCfg.host.trim()) ? smtpCfg.host.trim() : base.host;
    const from = (typeof smtpCfg.from === 'string' && smtpCfg.from.trim()) ? smtpCfg.from.trim() : base.from;
    if (!host) return { ok: false, error: 'Alert SMTP host is not configured' };
    if (!from) return { ok: false, error: 'Alert SMTP from address is not configured' };

    const tls = smtpCfg.tls ?? base.tls ?? (smtpCfg.port === 465 ? 'implicit' : 'starttls');
    const port = smtpCfg.port ?? base.port ?? (tls === 'implicit' ? 465 : 587);
    const hasOwnCreds = Boolean(smtpCfg.user && smtpCfg.pass);
    const user = hasOwnCreds ? smtpCfg.user : base.user;
    const pass = hasOwnCreds ? smtpCfg.pass : base.pass;
    const rejectUnauthorized = smtpCfg.rejectUnauthorized ?? base.rejectUnauthorized ?? true;
    const timeoutMs = smtpCfg.timeoutMs ?? base.timeoutMs ?? 10_000;
    const ca = smtpCfg.ca ?? base.ca;
    const ehloDomain = smtpCfg.ehloDomain ?? base.ehloDomain;

    return {
      ok: true,
      to,
      smtp: {
        host,
        port,
        tls,
        from,
        ...(user && pass ? { user, pass } : {}),
        rejectUnauthorized,
        timeoutMs,
        ...(ca ? { ca } : {}),
        ...(ehloDomain ? { ehloDomain } : {}),
      },
    };
  }

  _setCooldownEntry(key, value) {
    if (!this._cooldown.has(key) && this._cooldown.size >= this._maxCooldownEntries) {
      const oldest = this._cooldown.keys().next().value;
      if (oldest !== undefined) this._cooldown.delete(oldest);
    }
    this._cooldown.set(key, value);
  }

  pollAndNotify(currentNow = this._now()) {
    if (!this._alertsConfig?.enabled) {
      return { evaluated: 0, enqueued: 0 };
    }

    const alerts = this._alertEngine?.evaluate?.(currentNow) || [];
    const cooldownMs = Math.max(0, Number(this._alertsConfig.cooldownSeconds ?? DEFAULT_ALERTS_CONFIG.cooldownSeconds)) * 1000;
    const evaluatedAt = new Date(currentNow).toISOString();

    const targets = [];
    const smtpCfg = this._alertsConfig.smtp;
    if (smtpCfg?.enabled && Array.isArray(smtpCfg.to) && smtpCfg.to.length > 0) {
      targets.push({ channel: 'smtp', key: 'smtp', minSeverity: 'info' });
    }
    for (const webhook of this._alertsConfig.webhooks || []) {
      if (webhook?.enabled && webhook.id && webhook.url) {
        targets.push({
          channel: 'webhook',
          key: `webhook:${webhook.id}`,
          minSeverity: webhook.minSeverity || 'warning',
          webhook,
        });
      }
    }

    let enqueued = 0;
    for (const alert of alerts) {
      for (const target of targets) {
        const dedupKey = `${target.key}:${alert.id}`;
        const prev = this._cooldown.get(dedupKey);

        if (!alert.firing) {
          if (prev) prev.wasFiring = false;
          continue;
        }

        const minRank = SEVERITY_RANK[target.minSeverity] ?? SEVERITY_RANK.warning;
        const alertRank = SEVERITY_RANK[alert.severity] ?? SEVERITY_RANK.warning;
        if (alertRank < minRank) continue;

        const shouldSend = !prev || !prev.wasFiring || (currentNow - prev.lastSentAt >= cooldownMs);
        if (!shouldSend) continue;

        const payload = buildAlertPayload(alert, evaluatedAt, 'agentlb.alert');
        this._setCooldownEntry(dedupKey, { lastSentAt: currentNow, wasFiring: true });
        if (this.enqueue({ channel: target.channel, webhook: target.webhook, payload })) {
          enqueued += 1;
        }
      }
    }

    return { evaluated: alerts.length, enqueued };
  }

  enqueue(job) {
    if (this._queue.length >= this._maxQueue) {
      this._stats.droppedQueueFull += 1;
      return false;
    }
    this._queue.push(job);
    this._drain();
    return true;
  }

  async _deliverJob(job) {
    if (job.channel === 'smtp') {
      const resolved = this._resolveAlertSmtp({ requireEnabled: false });
      if (!resolved.ok) {
        return { ok: false, error: resolved.error };
      }
      const { subject, text } = formatAlertEmail(job.payload);
      const errors = [];
      for (const recipient of resolved.to) {
        try {
          await this._sendMail(resolved.smtp, { to: recipient, subject, text });
        } catch (err) {
          errors.push(err?.message || 'SMTP delivery failed');
        }
      }
      if (errors.length > 0) {
        return { ok: false, error: errors.join('; ') };
      }
      return { ok: true };
    }

    const w = job.webhook;
    const res = await this._sendWebhook(w.url, job.payload, {
      headers: w.headers || {},
      secret: w.secret || null,
      timeoutMs: w.timeoutMs || 5000,
      ...(w.ca ? { ca: w.ca } : {}),
      allowLoopbackForTests: this._allowLoopbackForTests,
    });
    return res;
  }

  _drain() {
    while (this._inFlight < this._maxConcurrency && this._queue.length > 0) {
      const job = this._queue.shift();
      this._inFlight += 1;

      Promise.resolve()
        .then(() => this._deliverJob(job))
        .then((res) => {
          if (res?.ok) {
            this._stats.sent += 1;
          } else {
            this._stats.failed += 1;
            this._log(`[AgentLB] Alert notification failed (${job.channel}): ${res?.error || 'unknown error'}`);
          }
        })
        .catch((err) => {
          this._stats.failed += 1;
          this._log(`[AgentLB] Alert notification error (${job.channel}): ${err?.message || 'unknown error'}`);
        })
        .finally(() => {
          this._inFlight -= 1;
          this._drain();
        });
    }
  }

  /**
   * Dispatch a synthetic secret-free test alert directly, bypassing and never
   * mutating real alert cooldown state.
   */
  async sendTestAlert({ channel = 'all', webhookId = null } = {}) {
    const currentNow = this._now();
    const evaluatedAt = new Date(currentNow).toISOString();
    const payload = buildAlertPayload(
      {
        id: 'test_alert',
        name: 'test_alert',
        severity: 'info',
        firing: true,
        summary: 'AgentLB test alert notification',
        i18nKey: 'alert.test_alert',
        since: evaluatedAt,
        details: { test: true },
      },
      evaluatedAt,
      'agentlb.alert.test',
    );

    const results = [];
    const wantSmtp = channel === 'all' || channel === 'smtp';
    const wantWebhook = channel === 'all' || channel === 'webhook';

    if (wantSmtp && (channel === 'smtp' || this._alertsConfig?.smtp?.enabled)) {
      try {
        const res = await this._deliverJob({ channel: 'smtp', payload });
        results.push({
          target: 'smtp',
          channel: 'smtp',
          ok: Boolean(res?.ok),
          ...(res?.error ? { error: res.error } : {}),
        });
      } catch (err) {
        results.push({
          target: 'smtp',
          channel: 'smtp',
          ok: false,
          error: err?.message || 'SMTP test delivery failed',
        });
      }
    }

    if (wantWebhook) {
      const allWebhooks = Array.isArray(this._alertsConfig?.webhooks) ? this._alertsConfig.webhooks : [];
      const selected = webhookId
        ? allWebhooks.filter((w) => w?.id === webhookId)
        : allWebhooks.filter((w) => w?.enabled);

      if (webhookId && selected.length === 0) {
        results.push({
          target: webhookId,
          channel: 'webhook',
          ok: false,
          error: `Webhook "${webhookId}" not found`,
        });
      } else {
        for (const webhook of selected) {
          try {
            const res = await this._deliverJob({ channel: 'webhook', webhook, payload });
            results.push({
              target: webhook.id,
              channel: 'webhook',
              ok: Boolean(res?.ok),
              ...(res?.status != null ? { status: res.status } : {}),
              ...(res?.error ? { error: res.error } : {}),
            });
          } catch (err) {
            results.push({
              target: webhook.id,
              channel: 'webhook',
              ok: false,
              error: err?.message || 'Webhook test delivery failed',
            });
          }
        }
      }
    }

    return {
      ok: results.length > 0 && results.every((r) => r.ok),
      results,
    };
  }

  stats() {
    return {
      running: Boolean(this._timer),
      enabled: Boolean(this._alertsConfig?.enabled),
      queueDepth: this._queue.length,
      inFlight: this._inFlight,
      sent: this._stats.sent,
      failed: this._stats.failed,
      droppedQueueFull: this._stats.droppedQueueFull,
      cooldownEntries: this._cooldown.size,
    };
  }
}
