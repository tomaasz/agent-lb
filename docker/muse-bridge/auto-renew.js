// Headless server-side Muse session & Gateway VM token (`hatch_vml`) auto-renewal
// for `muse-browser-bridge`.
//
// Security & behavioral invariants:
// - STRICT ANTI-BOT / HUMAN-GATE RESPECT: Detects CAPTCHA / Turnstile / hCaptcha /
//   reCAPTCHA / Arkose iframes and security-challenge text at every step and aborts
//   immediately (`error: 'human_gate'`). NEVER attempts to solve, click through,
//   wait out, or bypass any challenge.
// - Mailbox HTTP calls target strictly allowlisted HTTPS origins (`https://tmailgo.com`
//   and `https://tuan89.site`) with bounded timeouts; credentials stay in volatile memory
//   for the duration of the single call only and are never logged.

const TMAIL_API_BASE = 'https://tmailgo.com';
const TUAN89_API_BASE = 'https://tuan89.site';
const TMAIL_DOMAINS = new Set(['wapium.com', 'tmailgo.com', 'tmail.pk']);
const TUAN89_DOMAINS = new Set(['tuan89.site', 'shoptoolgiare.com']);
const MAILBOX_HTTP_TIMEOUT_MS = 12_000;

export const HUMAN_GATE_TEXT_RE = new RegExp(
  [
    'verify you are human',
    'confirm you[\'’]?re human',
    'are you a robot',
    'i[\'’]?m not a robot',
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

export const GEO_RESTRICTED_TEXT_RE = /you don['’]?t have access yet|access is currently limited|nie masz jeszcze dost[eę]pu/i;

export function resolveMailboxProvider(email) {
  if (typeof email !== 'string') return null;
  const clean = email.trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  if (at <= 0 || at === clean.length - 1) return null;
  const domain = clean.slice(at + 1);
  if (TUAN89_DOMAINS.has(domain)) return 'tuan89';
  if (TMAIL_DOMAINS.has(domain)) return 'tmail';
  return null;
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

function parseMailTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(s)) {
      return null;
    }
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function extractSixDigitOtp(text) {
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

export function isLikelyMetaOrMuseEmail(item) {
  const from = String(
    item?.from_address || item?.fromAddress || item?.from_email || item?.sender || item?.from || '',
  ).toLowerCase();
  const subject = String(item?.subject || '').toLowerCase();
  const fromName = String(
    item?.from_name || item?.fromName || item?.sender_name || item?.senderName || '',
  ).toLowerCase();
  if (/meta\.com|meta\.ai|muse\.ai|facebookmail\.com|instagram\.com/.test(from)) return true;
  if (/\b(meta|muse)\b/.test(fromName) || /\b(meta|muse)\b/.test(subject)) return true;
  if (/use code \d{6} to log in|kod logowania|login code|verification code/.test(subject)) return true;
  return false;
}

export function extractMetaOtpFromEmails(emails, { seenIds = new Set(), minTimestampMs = 0 } = {}) {
  const list = Array.isArray(emails) ? emails : [];
  const seen = seenIds instanceof Set ? seenIds : new Set(seenIds || []);
  const candidates = [];

  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx];
    if (!item || typeof item !== 'object') continue;
    const id = item.id != null ? String(item.id) : null;
    if (id && seen.has(id)) continue;

    const ts = parseMailTimestampMs(item.received_at ?? item.receivedAt ?? item.created_at ?? item.createdAt ?? item.date);
    if (minTimestampMs > 0 && ts !== null && ts < minTimestampMs - 10_000) {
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
      code = extractSixDigitOtp(subject) || extractSixDigitOtp(bodyText);
    }
    if (!code) continue;

    candidates.push({
      code,
      emailId: id,
      metaMatch: isLikelyMetaOrMuseEmail(item),
      ts: ts ?? 0,
      idx,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.metaMatch !== b.metaMatch) return a.metaMatch ? -1 : 1;
    if (a.ts !== b.ts) return b.ts - a.ts;
    return a.idx - b.idx;
  });
  return candidates[0];
}

async function fetchJsonWithTimeout(url, init = {}, timeoutMs = MAILBOX_HTTP_TIMEOUT_MS, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, cache: 'no-store', signal: controller.signal });
    const text = await res.text().catch(() => '');
    if (HUMAN_GATE_TEXT_RE.test(text.slice(0, 2000)) && /<html/i.test(text.slice(0, 400))) {
      const err = new Error('tmail_human_gate');
      err.code = 'tmail_human_gate';
      throw err;
    }
    let json = null;
    if (text) {
      try { json = JSON.parse(text); } catch { json = null; }
    }
    return { ok: res.ok, status: res.status, headers: res.headers, json };
  } finally {
    clearTimeout(timer);
  }
}

export async function createMailboxClient({ email, password, fetchImpl = fetch }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const provider = resolveMailboxProvider(cleanEmail);
  if (!provider) {
    const err = new Error('otp_mailbox_unavailable');
    err.code = 'otp_mailbox_unavailable';
    throw err;
  }

  if (provider === 'tuan89') {
    const check = await fetchJsonWithTimeout(
      `${TUAN89_API_BASE}/api/temp-mail/inbox?email=${encodeURIComponent(cleanEmail)}`,
      { method: 'GET', headers: { Accept: 'application/json' } },
      MAILBOX_HTTP_TIMEOUT_MS,
      fetchImpl,
    );
    if (!check.ok || check.json?.success !== true) {
      const err = new Error('tuan89_inbox_failed');
      err.code = 'tmail_login_failed';
      throw err;
    }
    return {
      provider: 'tuan89',
      initialMessages: Array.isArray(check.json.messages) ? check.json.messages : [],
      async listMessages() {
        const r = await fetchJsonWithTimeout(
          `${TUAN89_API_BASE}/api/temp-mail/inbox?email=${encodeURIComponent(cleanEmail)}`,
          { method: 'GET', headers: { Accept: 'application/json' } },
          MAILBOX_HTTP_TIMEOUT_MS,
          fetchImpl,
        );
        if (!r.ok || r.json?.success !== true) return [];
        return Array.isArray(r.json.messages) ? r.json.messages : [];
      },
      async getMessageDetail(id) {
        const qs = new URLSearchParams({ id: String(id), email: cleanEmail });
        const r = await fetchJsonWithTimeout(
          `${TUAN89_API_BASE}/api/temp-mail/message?${qs.toString()}`,
          { method: 'GET', headers: { Accept: 'application/json' } },
          MAILBOX_HTTP_TIMEOUT_MS,
          fetchImpl,
        );
        return (r.ok && r.json?.success && r.json?.message) ? r.json.message : null;
      },
    };
  }

  if (!password) {
    const err = new Error('otp_mailbox_unavailable');
    err.code = 'otp_mailbox_unavailable';
    throw err;
  }

  let token = '';
  let cookiePair = '';
  async function authenticateTmail() {
    const endpoints = ['/api/auth/login', '/api/mailbox/session'];
    let lastStatus = 0;
    for (const ep of endpoints) {
      const r = await fetchJsonWithTimeout(
        `${TMAIL_API_BASE}${ep}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Origin: TMAIL_API_BASE,
            Referer: `${TMAIL_API_BASE}/login`,
          },
          body: JSON.stringify({ email: cleanEmail, password }),
        },
        MAILBOX_HTTP_TIMEOUT_MS,
        fetchImpl,
      );
      lastStatus = r.status;
      const tok = r.json?.token || r.json?.data?.token || r.json?.session?.token || '';
      const rawCookies = typeof r.headers?.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
      const pair = rawCookies.map((c) => String(c).split(';')[0]).filter(Boolean).join('; ');
      if (r.ok && (tok || pair || r.json?.ok === true || r.json?.success === true)) {
        token = typeof tok === 'string' ? tok : '';
        cookiePair = pair;
        return;
      }
      if (r.status !== 401 && r.status !== 403 && r.status !== 404) break;
    }
    const err = new Error(`tmail_login_http_${lastStatus}`);
    err.code = (lastStatus === 401 || lastStatus === 403) ? 'tmail_auth_failed' : 'tmail_login_failed';
    throw err;
  }

  function buildTmailHeaders() {
    const h = { Accept: 'application/json', Origin: TMAIL_API_BASE };
    if (token) {
      h.Authorization = `Bearer ${token}`;
      h['x-mailbox-token'] = token;
    }
    if (cookiePair) {
      h.Cookie = cookiePair;
    }
    return h;
  }

  await authenticateTmail();

  async function listTmailMessages() {
    let r = await fetchJsonWithTimeout(
      `${TMAIL_API_BASE}/api/emails/list?recipient=${encodeURIComponent(cleanEmail)}`,
      { method: 'GET', headers: buildTmailHeaders() },
      MAILBOX_HTTP_TIMEOUT_MS,
      fetchImpl,
    );
    if (r.status === 401) {
      await authenticateTmail();
      r = await fetchJsonWithTimeout(
        `${TMAIL_API_BASE}/api/emails/list?recipient=${encodeURIComponent(cleanEmail)}`,
        { method: 'GET', headers: buildTmailHeaders() },
        MAILBOX_HTTP_TIMEOUT_MS,
        fetchImpl,
      );
    }
    if (!r.ok) return [];
    return Array.isArray(r.json?.emails) ? r.json.emails : [];
  }

  const initialMessages = await listTmailMessages();

  return {
    provider: 'tmail',
    initialMessages,
    listMessages: listTmailMessages,
    async getMessageDetail(id) {
      const qs = new URLSearchParams({ recipient: cleanEmail, id: String(id) });
      const r = await fetchJsonWithTimeout(
        `${TMAIL_API_BASE}/api/emails/detail?${qs.toString()}`,
        { method: 'GET', headers: buildTmailHeaders() },
        MAILBOX_HTTP_TIMEOUT_MS,
        fetchImpl,
      );
      return (r.ok && r.json?.email && typeof r.json.email === 'object') ? r.json.email : null;
    },
  };
}

export async function pollFreshMetaOtp(mailbox, {
  seenIds,
  minTimestampMs,
  maxWaitMs = 55_000,
  pollIntervalMs = 2_500,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await sleep(pollIntervalMs);
    const messages = await mailbox.listMessages();
    const direct = extractMetaOtpFromEmails(messages, { seenIds, minTimestampMs });
    if (direct) return direct;

    const unseenLikely = messages
      .filter((m) => m && m.id != null && !seenIds.has(String(m.id)) && isLikelyMetaOrMuseEmail(m))
      .slice(0, 3);
    for (const candidate of unseenLikely) {
      const detail = await mailbox.getMessageDetail(candidate.id).catch(() => null);
      if (!detail) continue;
      const hit = extractMetaOtpFromEmails([detail], { seenIds, minTimestampMs });
      if (hit) return hit;
    }
  }
  return null;
}

export async function detectPageHumanGate(page) {
  const url = String(page.url() || '');
  if (/\/(?:checkpoint|challenge|two_step_verification)/i.test(url)) {
    return { gated: true, detail: 'checkpoint_url' };
  }
  const domCheck = await page.evaluate(() => {
    const hasWidget = Boolean(document.querySelector(
      'iframe[src*="captcha" i], iframe[src*="turnstile" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="arkoselabs" i], [data-sitekey]',
    ));
    const text = String(document.body?.innerText || '').slice(0, 5000);
    return { hasWidget, text };
  }).catch(() => ({ hasWidget: false, text: '' }));

  if (domCheck.hasWidget) {
    return { gated: true, detail: 'captcha_widget' };
  }
  if (HUMAN_GATE_TEXT_RE.test(domCheck.text)) {
    return { gated: true, detail: 'security_challenge_text' };
  }
  return { gated: false, detail: null, text: domCheck.text };
}

export function hasMuseCookie(cookies, cookieName) {
  if (!Array.isArray(cookies)) return false;
  return cookies.some((c) => {
    if (!c || c.name !== cookieName || !c.value) return false;
    const dom = String(c.domain || '').toLowerCase();
    return dom === 'muse.ai' || dom.endsWith('.muse.ai');
  });
}

/**
 * Execute full headless Playwright Muse login + OTP confirmation + `hatch_vml` verification.
 */
export async function executePlaywrightMuseAutoRenew({
  ctx,
  page,
  targetUrl,
  museOrigin,
  email,
  password,
  timeoutMs = 130_000,
  fetchImpl = fetch,
}) {
  const boundedTimeoutMs = Math.max(25_000, Math.min(240_000, Number(timeoutMs) || 130_000));
  const deadlineMs = Date.now() + boundedTimeoutMs;
  const remainingMs = () => Math.max(0, deadlineMs - Date.now());
  const cleanEmail = String(email || '').trim().toLowerCase();
  const mailbox = await createMailboxClient({ email: cleanEmail, password, fetchImpl });
  const seenIds = new Set(
    (mailbox.initialMessages || [])
      .map((m) => (m && m.id != null ? String(m.id) : ''))
      .filter(Boolean),
  );
  const loginStartedAtMs = Date.now();

  let nativeRestartReady = false;
  /** @type {number | null} */
  let confirmOtpStatus = null;
  /** @type {number | null} */
  let hatchTokenStatus = null;
  let hatchTokenInFlight = 0;

  page.on('request', (req) => {
    if (req.url().includes('/api/hatch/token')) {
      hatchTokenInFlight += 1;
    }
  });
  page.on('requestfinished', (req) => {
    if (req.url().includes('/api/hatch/token')) {
      hatchTokenInFlight = Math.max(0, hatchTokenInFlight - 1);
    }
  });
  page.on('requestfailed', (req) => {
    if (req.url().includes('/api/hatch/token')) {
      hatchTokenInFlight = Math.max(0, hatchTokenInFlight - 1);
    }
  });
  page.on('response', (resp) => {
    const u = resp.url();
    if (u.includes('/api/auth/native/restart') && resp.status() === 201) {
      nativeRestartReady = true;
    } else if (u.includes('/api/auth/native/confirm-otp')) {
      confirmOtpStatus = resp.status();
    } else if (u.includes('/api/hatch/token')) {
      hatchTokenStatus = resp.status();
    }
  });

  const emailLocator = page.locator(
    'input[type="email"], input[autocomplete*="username" i], input[autocomplete*="email" i], input[placeholder*="email" i], input[aria-label*="email" i]',
  ).first();

  let landingReady = false;
  for (let navAttempt = 0; navAttempt < 3; navAttempt += 1) {
    if (remainingMs() < 8_000) break;
    nativeRestartReady = false;
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(25_000, remainingMs()) }).catch(() => {});
    await page.waitForURL((u) => u.href.includes('aymh_complete=1') || u.hostname.includes('auth.meta.com'), { timeout: Math.min(16_000, Math.max(1_000, remainingMs())) }).catch(() => {});

    const gate = await detectPageHumanGate(page);
    if (gate.gated) {
      return { ok: false, state: 'login_required', error: 'human_gate', detail: gate.detail };
    }

    const restartDeadline = Date.now() + 16_000;
    while (Date.now() < restartDeadline && !nativeRestartReady) {
      if (page.url().includes('auth.meta.com')) break;
      await page.waitForTimeout(350);
    }

    let emailVis = await emailLocator.waitFor({ state: 'visible', timeout: 6_000 }).then(() => true).catch(() => false);
    if (!emailVis) {
      const loginBtn = page.getByRole('button', { name: /^(?:Log in|Sign in|Zaloguj się)$/i }).first();
      if (await loginBtn.isVisible().catch(() => false)) {
        await loginBtn.click({ timeout: 3_000 }).catch(() => {});
        emailVis = await emailLocator.waitFor({ state: 'visible', timeout: 6_000 }).then(() => true).catch(() => false);
      }
    }
    if (emailVis && (nativeRestartReady || page.url().includes('auth.meta.com'))) {
      landingReady = true;
      break;
    }
    await page.waitForTimeout(1_200);
  }

  const postLandingGate = await detectPageHumanGate(page);
  if (postLandingGate.gated) {
    return { ok: false, state: 'login_required', error: 'human_gate', detail: postLandingGate.detail };
  }
  if (!landingReady) {
    return { ok: false, state: 'error', error: 'muse_login_form_unavailable', detail: 'landing_input_not_ready' };
  }

  await page.waitForTimeout(500);

  const otpLocator = page.locator(
    'input[aria-label*="code" i], input[aria-label*="kod" i], input[autocomplete*="one-time-code" i], input[name*="code" i], input[placeholder*="code" i]',
  ).first();
  const pwdLocator = page.locator('input[type="password"]').first();

  let authStep = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await emailLocator.click({ timeout: 4_000 }).catch(() => {});
    await emailLocator.fill(cleanEmail);
    await page.waitForTimeout(300);
    const continueBtn = page.getByRole('button', {
      name: /^(?:Continue|Next|Log in|Sign in|Send code|Send login code|Kontynuuj|Dalej|Zaloguj się)$/i,
    }).first();
    await continueBtn.click({ timeout: 5_000 });

    const stepDeadline = Date.now() + 14_000;
    while (Date.now() < stepDeadline) {
      await page.waitForTimeout(500);
      const gate = await detectPageHumanGate(page);
      if (gate.gated) {
        return { ok: false, state: 'login_required', error: 'human_gate', detail: gate.detail };
      }
      if (await otpLocator.isVisible().catch(() => false)) {
        authStep = 'otp';
        break;
      }
      if (await pwdLocator.isVisible().catch(() => false)) {
        authStep = 'password';
        break;
      }
    }
    if (authStep) break;
  }

  if (authStep === 'password') {
    const codeAltBtn = page.getByRole('button', {
      name: /(?:log in with code|use a? ?login code|send.*code|one-time code|zaloguj.*kod|wyślij kod)/i,
    }).first();
    if (password) {
      await pwdLocator.click({ timeout: 3_000 }).catch(() => {});
      await pwdLocator.fill(password);
      await page.waitForTimeout(300);
      await page.getByRole('button', { name: /^(?:Log in|Sign in|Continue|Next|Zaloguj się|Kontynuuj|Dalej)$/i }).first().click({ timeout: 5_000 });
      await page.waitForTimeout(2_500);
      const gate = await detectPageHumanGate(page);
      if (gate.gated) {
        return { ok: false, state: 'login_required', error: 'human_gate', detail: gate.detail };
      }
      if (await otpLocator.isVisible().catch(() => false)) {
        authStep = 'otp';
      }
    } else if (await codeAltBtn.isVisible().catch(() => false)) {
      await codeAltBtn.click({ timeout: 3_000 });
      if (await otpLocator.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false)) {
        authStep = 'otp';
      }
    }
  }

  if (authStep === 'otp') {
    const otpBudgetMs = Math.min(50_000, Math.max(5_000, remainingMs() - 12_000));
    const otp = await pollFreshMetaOtp(mailbox, {
      seenIds,
      minTimestampMs: loginStartedAtMs,
      maxWaitMs: otpBudgetMs,
    });
    if (!otp || !otp.code) {
      return { ok: false, state: 'error', error: 'otp_timeout', detail: 'no_fresh_meta_otp_received' };
    }
    if (otp.emailId) seenIds.add(String(otp.emailId));

    const rememberChk = page.getByLabel(/Remember this device|Zapamiętaj to urządzenie/i).first();
    if (await rememberChk.isVisible().catch(() => false)) {
      const checked = await rememberChk.isChecked().catch(() => true);
      if (!checked) await rememberChk.check({ timeout: 2_000 }).catch(() => {});
    }

    await otpLocator.click({ timeout: 4_000 }).catch(() => {});
    await otpLocator.fill('');
    if (typeof otpLocator.pressSequentially === 'function') {
      await otpLocator.pressSequentially(otp.code, { delay: 45 });
    } else {
      await otpLocator.fill(otp.code);
    }
    await page.waitForTimeout(1_000);

    const submitOtpBtn = page.getByRole('button', {
      name: /^(?:Next|Continue|Verify|Confirm|Log in|Sign in|Dalej|Kontynuuj|Zweryfikuj|Potwierdź)$/i,
    }).first();
    if (await submitOtpBtn.isVisible().catch(() => false) && await submitOtpBtn.isEnabled().catch(() => false)) {
      await submitOtpBtn.click({ timeout: 3_000 }).catch(() => {});
    }
  } else if (!authStep) {
    return { ok: false, state: 'error', error: 'muse_otp_prompt_unavailable', detail: 'no_otp_or_password_prompt' };
  }

  // Wait up to ~63s (within remainingMs budget) for Muse session (`hatch_sess`) + cold-VM
  // Gateway auth cookie (`hatch_vml`). Cold VMs inactive for days can take 20-45s on
  // `/api/hatch/token`, so NEVER abort an in-flight VM boot with premature `page.goto`!
  let finalBlob = null;
  let hasSess = false;
  let hasVml = false;
  let reloadedForColdVm = false;
  let lastConsentClickAt = 0;
  let hatchOkTicks = 0;

  for (let tick = 0; tick < 42; tick += 1) {
    if (remainingMs() <= 0) break;
    await page.waitForTimeout(1_500);
    const gate = await detectPageHumanGate(page);
    if (gate.gated) {
      return { ok: false, state: 'login_required', error: 'human_gate', detail: gate.detail };
    }
    if (GEO_RESTRICTED_TEXT_RE.test(gate.text || '')) {
      return { ok: false, state: 'error', error: 'muse_geo_restricted', detail: 'region_access_limited' };
    }
    finalBlob = await ctx.storageState();
    hasSess = hasMuseCookie(finalBlob.cookies, 'hatch_sess');
    hasVml = hasMuseCookie(finalBlob.cookies, 'hatch_vml');
    if (hasSess && hasVml) break;
    if (hasSess && hatchTokenStatus !== null && hatchTokenStatus >= 200 && hatchTokenStatus < 300) {
      hatchOkTicks += 1;
      // Allow 2 ticks (~3s) after `/api/hatch/token` 200 for any trailing Set-Cookie, then accept
      // cookieless Gateway VM sessions (`hatch=200` without legacy `hatch_vml` cookie).
      if (hatchOkTicks >= 2) break;
    }

    // Handle intermediate Meta OIDC / post-OTP consent button ("Continue as ...", "Continue", "Allow")
    const curUrl = String(page.url() || '');
    let parsedCur = null;
    try { parsedCur = new URL(curUrl); } catch { parsedCur = null; }
    const onAuthOrOidcPage = Boolean(
      parsedCur && (
        parsedCur.hostname.includes('meta.com')
        || /\/(?:login|auth|oidc)\b/i.test(parsedCur.pathname)
        || parsedCur.searchParams.has('aymh_complete')
      ),
    );
    if (onAuthOrOidcPage && tick >= 2 && (Date.now() - lastConsentClickAt) > 4_500) {
      const consentBtn = page.getByRole('button', {
        name: /^(?:Continue(?:\s+as\b.*)?|Allow|Kontynuuj(?:\s+jako\b.*)?|Zezwól)$/i,
      }).first();
      if (await consentBtn.isVisible().catch(() => false) && await consentBtn.isEnabled().catch(() => false)) {
        const otpStillVisible = await otpLocator.isVisible().catch(() => false);
        if (!otpStillVisible) {
          lastConsentClickAt = Date.now();
          await consentBtn.click({ timeout: 2_500 }).catch(() => {});
          continue;
        }
      }
    }

    // Only reload once if `/api/hatch/token` returned 5xx or if 33s passed with no in-flight `/api/hatch/token`
    const shouldGentleReload = !reloadedForColdVm
      && hasSess
      && hatchTokenInFlight === 0
      && ((hatchTokenStatus !== null && hatchTokenStatus >= 500) || (tick >= 22 && hatchTokenStatus === null))
      && remainingMs() > 15_000;
    if (shouldGentleReload) {
      reloadedForColdVm = true;
      await page.goto(`${museOrigin}/`, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(25_000, remainingMs()),
      }).catch(() => {});
    }
  }

  let diagSuffix = '';
  try {
    const u = new URL(String(page.url() || ''));
    diagSuffix = `:otp=${confirmOtpStatus ?? 'none'}:hatch=${hatchTokenStatus ?? (hatchTokenInFlight > 0 ? 'inflight' : 'none')}:at=${u.hostname}${u.pathname.slice(0, 32)}`;
  } catch {
    diagSuffix = `:otp=${confirmOtpStatus ?? 'none'}:hatch=${hatchTokenStatus ?? 'none'}`;
  }

  const hatchTokenOk = hatchTokenStatus !== null && hatchTokenStatus >= 200 && hatchTokenStatus < 300;
  if (!hasSess) {
    return { ok: false, state: 'login_required', error: 'muse_session_not_established', detail: `missing_hatch_sess${diagSuffix}` };
  }
  if (!hasVml && !hatchTokenOk) {
    return { ok: false, state: 'error', error: 'missing_vm_auth_cookie', detail: `missing_hatch_vml${diagSuffix}` };
  }

  return {
    ok: true,
    sessionBlob: finalBlob,
  };
}
