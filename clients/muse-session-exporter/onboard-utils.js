/* global self */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.AgentLbOnboardUtils = api;
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  const DEFAULT_TMAIL_API_BASE = 'https://tmailgo.com';
  const DEFAULT_TMAIL_ACCESS_URL = 'https://tmailgo.com/login';
  const TUAN89_API_BASE = 'https://tuan89.site';
  const TUAN89_ACCESS_URL = 'https://tuan89.site/';
  const ALLOWED_TMAIL_HOSTS = new Set([
    'tmailgo.com',
    'www.tmailgo.com',
    'tmail.pk',
    'www.tmail.pk',
  ]);
  const ALLOWED_TUAN89_HOSTS = new Set([
    'tuan89.site',
    'www.tuan89.site',
  ]);
  const TUAN89_EMAIL_DOMAINS = new Set([
    'tuan89.site',
    'shoptoolgiare.com',
  ]);
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const MUSE_NUM_RE = /^muse-(\d+)$/i;
  const MUSE_ACCOUNT_NAME_RE = /^[a-z0-9][a-z0-9._+-]{0,63}(?:@[a-z0-9][a-z0-9.-]{0,62})?$/;

  const HUMAN_GATE_TEXT_RE = new RegExp(
    [
      'verify you are human',
      'confirm you\\x27?re human',
      'are you a robot',
      'i\\x27?m not a robot',
      'complete the security check',
      'security check',
      'enter the characters',
      'solve this puzzle',
      'captcha',
      'cloudflare turnstile',
      'potwierd[zź],? [zż]e jeste[sś] cz[lł]owiekiem',
      'nie jestem robotem',
      'kontrola bezpiecze[nń]stwa',
      'wpisz znaki z obrazka',
      'wybierz wszystkie obrazy',
      'suspicious login',
      'account has been suspended',
      'account disabled',
    ].join('|'),
    'i',
  );

  function isTuan89ApiBase(apiBase) {
    return typeof apiBase === 'string' && /^https:\/\/(?:www\.)?tuan89\.site(?:\/|$)/i.test(apiBase.trim());
  }

  function isTuan89Email(rawEmail) {
    const clean = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    const at = clean.lastIndexOf('@');
    if (at <= 0) return false;
    return TUAN89_EMAIL_DOMAINS.has(clean.slice(at + 1));
  }

  function resolveTmailApiBase(rawAccessUrl, rawEmail) {
    const trimmed = typeof rawAccessUrl === 'string' ? rawAccessUrl.trim() : '';
    if (!trimmed) {
      if (isTuan89Email(rawEmail)) {
        return { ok: true, provider: 'tuan89', apiBase: TUAN89_API_BASE, accessUrl: TUAN89_ACCESS_URL };
      }
      return { ok: true, provider: 'tmail', apiBase: DEFAULT_TMAIL_API_BASE, accessUrl: DEFAULT_TMAIL_ACCESS_URL };
    }
    let normalized = trimmed;
    if (!/^https?:\/\//i.test(normalized)) {
      normalized = `https://${normalized}`;
    }
    try {
      const u = new URL(normalized);
      const host = u.hostname.toLowerCase();
      if ((u.protocol === 'https:' || u.protocol === 'http:') && ALLOWED_TMAIL_HOSTS.has(host)) {
        return { ok: true, provider: 'tmail', apiBase: DEFAULT_TMAIL_API_BASE, accessUrl: `https://${host}${u.pathname || '/login'}` };
      }
      if ((u.protocol === 'https:' || u.protocol === 'http:') && ALLOWED_TUAN89_HOSTS.has(host)) {
        return { ok: true, provider: 'tuan89', apiBase: TUAN89_API_BASE, accessUrl: TUAN89_ACCESS_URL };
      }
      return { ok: false, provider: null, apiBase: null, accessUrl: trimmed, error: `Nieobsługiwany host poczty: ${host}` };
    } catch {
      return { ok: false, provider: null, apiBase: null, accessUrl: trimmed, error: 'Nieprawidłowy URL Email Access' };
    }
  }

  function looksLikeMailboxUrlToken(rawToken) {
    const s = sanitizeFieldValue(rawToken);
    if (!s || /\s/.test(s)) return false;
    if (/^https?:\/\//i.test(s)) return true;
    return /^(?:www\.)?(?:tuan89\.site|tmailgo\.com|tmail\.pk)(?:\/|\?|$)/i.test(s);
  }

  function extractEmailFromMailboxUrl(rawUrl) {
    try {
      const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
      const u = new URL(normalized);
      const em = (u.searchParams.get('email') || '').trim().toLowerCase();
      return EMAIL_RE.test(em) ? em : '';
    } catch {
      return '';
    }
  }

  function splitPasswordAndAccessUrl(rawVal) {
    const val = sanitizeFieldValue(rawVal);
    if (!val) return { password: '', accessUrl: '', extractedEmail: '' };
    if (looksLikeMailboxUrlToken(val)) {
      return { password: '', accessUrl: val, extractedEmail: extractEmailFromMailboxUrl(val) };
    }
    if (val.includes('|')) {
      const parts = val.split('|').map((p) => sanitizeFieldValue(p)).filter(Boolean);
      const urlIdx = parts.findIndex((p) => looksLikeMailboxUrlToken(p));
      if (urlIdx >= 0) {
        const accessUrl = parts[urlIdx];
        const rest = parts.filter((_, idx) => idx !== urlIdx);
        return {
          password: rest.join(' | ').trim(),
          accessUrl,
          extractedEmail: extractEmailFromMailboxUrl(accessUrl),
        };
      }
    }
    return { password: val, accessUrl: '', extractedEmail: '' };
  }

  function sanitizeFieldValue(raw) {
    return String(raw || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
  }

  function parseCredentialBlocks(rawText) {
    const text = String(rawText || '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    const entries = [];
    const seenEmails = new Set();
    let cur = null;

    function flushCurrent() {
      if (!cur) return;
      const email = (cur.email || '').trim().toLowerCase();
      const password = (cur.password || '').trim();
      if (email && EMAIL_RE.test(email) && !seenEmails.has(email)) {
        seenEmails.add(email);
        const tmail = resolveTmailApiBase(cur.accessUrl, email);
        entries.push({
          email,
          password,
          accessUrl: tmail.accessUrl || DEFAULT_TMAIL_ACCESS_URL,
          mailProvider: tmail.ok ? (tmail.provider || 'tmail') : null,
          tmailApiBase: tmail.ok ? tmail.apiBase : null,
          tmailSupported: Boolean(tmail.ok),
          tmailError: tmail.ok ? null : tmail.error,
          explicitName: cur.explicitName || null,
        });
      }
      cur = null;
    }

    for (const rawLine of lines) {
      const line = rawLine.trim().replace(/^[-*•]+\s*/, '');
      if (!line) {
        flushCurrent();
        continue;
      }

      const kv = /^([a-zA-ZąćęłńóśźżĄĆĘŁŃÓŚŹŻ0-9 _-]+?)\s*:\s*(.+)$/.exec(line);
      if (kv) {
        const key = kv[1].trim().toLowerCase().replace(/\s+/g, ' ');
        const val = sanitizeFieldValue(kv[2]);
        if (key === 'email' || key === 'e-mail' || key === 'mail' || key === 'login') {
          if (cur && cur.email) flushCurrent();
          if (!cur) cur = {};
          cur.email = val.toLowerCase();
          continue;
        }
        if (key === 'password' || key === 'pass' || key === 'pwd' || key === 'hasło' || key === 'haslo') {
          if (!cur) cur = {};
          const parsedPwd = splitPasswordAndAccessUrl(val);
          cur.password = parsedPwd.password;
          if (parsedPwd.accessUrl && !cur.accessUrl) {
            cur.accessUrl = parsedPwd.accessUrl;
          }
          if (parsedPwd.extractedEmail && !cur.email) {
            cur.email = parsedPwd.extractedEmail;
          }
          continue;
        }
        if (
          key === 'email access'
          || key === 'access'
          || key === 'inbox'
          || key === 'mailbox'
          || key === 'url'
          || key === 'email url'
          || key === 'webmail'
        ) {
          if (!cur) cur = {};
          cur.accessUrl = val;
          const fromUrl = extractEmailFromMailboxUrl(val);
          if (fromUrl && !cur.email) cur.email = fromUrl;
          continue;
        }
        if (key === 'name' || key === 'account' || key === 'konto' || key === 'nazwa') {
          if (!cur) cur = {};
          const cleanName = val.toLowerCase();
          if (MUSE_ACCOUNT_NAME_RE.test(cleanName)) {
            cur.explicitName = cleanName;
          }
          continue;
        }
      }

      // Compact 1-line fallback: "email@domain.com:password", "email | password [| url]", or "email | url [| password]"
      const compact = /^([^\s@|:;]+@[^\s@|:;]+\.[^\s@|:;]+)\s*(?:\||;|,|\t|:(?!\/\/))\s*([^\s|;,\t]+)(?:\s*(?:\||;|,|\t)\s*(\S+))?$/.exec(line);
      if (compact) {
        flushCurrent();
        const col2 = compact[2].trim();
        const col3 = compact[3] ? compact[3].trim() : '';
        if (looksLikeMailboxUrlToken(col2)) {
          cur = {
            email: compact[1].trim().toLowerCase(),
            password: col3,
            accessUrl: col2,
          };
        } else {
          cur = {
            email: compact[1].trim().toLowerCase(),
            password: col2,
            accessUrl: col3,
          };
        }
        flushCurrent();
      }
    }
    flushCurrent();
    return entries;
  }

  function assignAccountNames(entries, existingAccounts) {
    const existingList = Array.isArray(existingAccounts) ? existingAccounts : [];
    const byEmail = new Map();
    const usedNames = new Set();
    let maxMuseNum = 0;

    for (const acc of existingList) {
      if (!acc || typeof acc !== 'object') continue;
      const name = typeof acc.name === 'string' ? acc.name.trim().toLowerCase() : '';
      if (name) {
        usedNames.add(name);
        const m = MUSE_NUM_RE.exec(name);
        if (m) {
          const n = Number(m[1]);
          if (Number.isFinite(n) && n > maxMuseNum) maxMuseNum = n;
        }
      }
      const em = typeof acc.email === 'string' ? acc.email.trim().toLowerCase() : '';
      if (em && !byEmail.has(em)) {
        byEmail.set(em, acc);
      }
    }

    function nextSequentialName() {
      let n = maxMuseNum + 1;
      while (usedNames.has(`muse-${n}`)) n += 1;
      maxMuseNum = n;
      const candidate = `muse-${n}`;
      usedNames.add(candidate);
      return candidate;
    }

    return (Array.isArray(entries) ? entries : []).map((entry) => {
      const email = String(entry.email || '').trim().toLowerCase();
      const matched = byEmail.get(email) || null;
      if (matched) {
        const name = String(matched.name).trim().toLowerCase();
        return {
          ...entry,
          accountName: name,
          exchangeDir: matched.exchangeDir || `_akta_trans_exchange_${name}`,
          batchPrefix: matched.batchPrefix || `batch_${name}`,
          existsInAgentLb: true,
          existingHasSession: Boolean(matched.hasSession),
          existingState: matched.state || 'unknown',
        };
      }

      let accountName = entry.explicitName && !usedNames.has(entry.explicitName)
        ? entry.explicitName
        : nextSequentialName();
      usedNames.add(accountName);

      return {
        ...entry,
        accountName,
        exchangeDir: `_akta_trans_exchange_${accountName}`,
        batchPrefix: `batch_${accountName}`,
        existsInAgentLb: false,
        existingHasSession: false,
        existingState: 'new',
      };
    });
  }

  function stripHtml(html) {
    return String(html || '')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseTimestampMs(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw > 1e12 ? raw : raw * 1000;
    }
    if (typeof raw === 'string' && raw.trim()) {
      const s = raw.trim();
      // SQL timestamps without explicit timezone (e.g. "2026-12-27 23:20:00" from remote UTC+7 mailers)
      // cannot be safely compared against local UTC clock; rely on baseline seenIds instead.
      if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(s)) {
        return null;
      }
      const parsed = Date.parse(s);
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  }

  function extractSixDigitCodeFromText(text) {
    const s = String(text || '');
    if (!s) return null;
    const patterns = [
      /\buse\s+code\s+(\d{6})\b/i,
      /\b(\d{6})\s+is\s+your\b/i,
      /\b(?:verification|login|security|one-time|confirmation|auth)\s+code(?:\s+is)?[:\s#-]*(\d{6})\b/i,
      /\b(?:kod(?:\s+logowania|\s+weryfikacyjny)?|u[zż]yj\s+kodu)[:\s#-]*(\d{6})\b/i,
      /\bcode[:\s#-]+(\d{6})\b/i,
      /(?:^|\s)(\d{6})(?:\s|$|\.)/,
    ];
    for (const re of patterns) {
      const m = re.exec(s);
      if (m && m[1]) return m[1];
    }
    return null;
  }

  function isLikelyMetaOrMuseEmail(emailObj) {
    const from = String(
      emailObj?.from_address || emailObj?.fromAddress || emailObj?.from_email || emailObj?.sender || emailObj?.from || '',
    ).toLowerCase();
    const subject = String(emailObj?.subject || '').toLowerCase();
    const fromName = String(
      emailObj?.from_name || emailObj?.fromName || emailObj?.sender_name || emailObj?.senderName || '',
    ).toLowerCase();
    if (/meta\.com|meta\.ai|muse\.ai|facebookmail\.com|instagram\.com/.test(from)) return true;
    if (/\b(meta|muse)\b/.test(fromName) || /\b(meta|muse)\b/.test(subject)) return true;
    if (/use code \d{6} to log in|kod logowania|login code|verification code/.test(subject)) return true;
    return false;
  }

  function extractMetaOtpFromEmails(emails, opts) {
    const list = Array.isArray(emails) ? emails : [];
    const seenIds = opts?.seenIds instanceof Set
      ? opts.seenIds
      : new Set(Array.isArray(opts?.seenIds) ? opts.seenIds : []);
    const minTimestampMs = Number.isFinite(opts?.minTimestampMs) ? Number(opts.minTimestampMs) : 0;

    const candidates = [];
    for (let idx = 0; idx < list.length; idx += 1) {
      const item = list[idx];
      if (!item || typeof item !== 'object') continue;
      const id = item.id != null ? String(item.id) : null;
      if (id && seenIds.has(id)) continue;

      const ts = parseTimestampMs(item.received_at ?? item.receivedAt ?? item.created_at ?? item.createdAt ?? item.date);
      if (minTimestampMs > 0 && ts !== null && ts < minTimestampMs - 5000) {
        continue;
      }

      const subject = String(item.subject || '');
      const bodyText = String(item.body_text || item.bodyText || item.body || item.snippet || item.preview || '')
        || stripHtml(item.body_html || item.bodyHtml || '');

      let code = null;
      if (typeof item.otp_code === 'string' && /^\d{6}$/.test(item.otp_code.trim())) {
        code = item.otp_code.trim();
      } else if (typeof item.code === 'string' && /^\d{6}$/.test(item.code.trim())) {
        code = item.code.trim();
      } else if (typeof item.otp === 'string' && /^\d{6}$/.test(item.otp.trim())) {
        code = item.otp.trim();
      } else {
        code = extractSixDigitCodeFromText(subject) || extractSixDigitCodeFromText(bodyText);
      }

      if (!code) continue;

      const metaMatch = isLikelyMetaOrMuseEmail(item);
      candidates.push({
        code,
        emailId: id,
        subject: subject.slice(0, 140),
        from: String(
          item.from_address || item.fromAddress || item.from_email || item.sender || item.from || '',
        ).slice(0, 120),
        receivedAt: ts ? new Date(ts).toISOString() : null,
        ts: ts ?? 0,
        metaMatch,
        idx,
      });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (a.metaMatch !== b.metaMatch) return a.metaMatch ? -1 : 1;
      if (a.ts !== b.ts) return b.ts - a.ts;
      return a.idx - b.idx;
    });
    const best = candidates[0];
    return {
      code: best.code,
      emailId: best.emailId,
      subject: best.subject,
      from: best.from,
      receivedAt: best.receivedAt,
      metaMatch: best.metaMatch,
    };
  }

  function detectHumanGateText(bodyText) {
    const s = String(bodyText || '');
    if (!s) return false;
    return HUMAN_GATE_TEXT_RE.test(s);
  }

  return {
    DEFAULT_TMAIL_API_BASE,
    DEFAULT_TMAIL_ACCESS_URL,
    TUAN89_API_BASE,
    TUAN89_ACCESS_URL,
    ALLOWED_TMAIL_HOSTS,
    ALLOWED_TUAN89_HOSTS,
    TUAN89_EMAIL_DOMAINS,
    isTuan89ApiBase,
    isTuan89Email,
    resolveTmailApiBase,
    splitPasswordAndAccessUrl,
    parseCredentialBlocks,
    assignAccountNames,
    extractSixDigitCodeFromText,
    extractMetaOtpFromEmails,
    isLikelyMetaOrMuseEmail,
    detectHumanGateText,
  };
});
