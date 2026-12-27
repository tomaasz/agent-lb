// Pure, zero-dependency Muse UI parser & approval safety evaluator.
// Shared between `docker/muse-bridge/server.js` and Node unit tests.
//
// Security invariants:
// - NEVER marks OAuth, login, MFA, CAPTCHA, credential, payment, deletion,
//   disconnect, reset, or external-share prompts as safe to auto-approve.
// - Auto-approval requires explicit `autoApproveDriveTools === true`, a visible
//   routine UI button, Google Drive context, and alignment with the account's
//   allowed `exchangeDir` (or routine exchange subfolder/file context).

const MONTHS = {
  jan: 0, january: 0, sty: 0, stycznia: 0, styczeń: 0,
  feb: 1, february: 1, lut: 1, lutego: 1, luty: 1,
  mar: 2, march: 2, marca: 2, marzec: 2,
  apr: 3, april: 3, kwi: 3, kwietnia: 3, kwiecień: 3,
  may: 4, maj: 4, maja: 4,
  jun: 5, june: 5, cze: 5, czerwca: 5, czerwiec: 5,
  jul: 6, july: 6, lip: 6, lipca: 6, lipiec: 6,
  aug: 7, august: 7, sie: 7, sierpnia: 7, sierpień: 7,
  sep: 8, sept: 8, september: 8, wrz: 8, września: 8, wrzesień: 8,
  oct: 9, october: 9, paź: 9, paz: 9, października: 9, październik: 9,
  nov: 10, november: 10, lis: 10, listopada: 10, listopad: 10,
  dec: 11, december: 11, gru: 11, grudnia: 11, grudzień: 11,
};

const DEFAULT_TOKEN_LIMIT_PATTERNS = [
  'usage limit',
  'weekly limit',
  'daily limit',
  'message limit',
  'token limit',
  'reached your limit',
  'limit reached',
  'out of credits',
  'out of tokens',
  'quota exceeded',
  'too many requests',
  'try again later',
  'limit resets',
];

const DANGEROUS_APPROVAL_RE = new RegExp(
  [
    'sign\\s*in',
    'log\\s*in',
    'oauth',
    'connect\\s+google',
    'link\\s+your\\s+(?:google|account)',
    'authorize\\s+account',
    'verify\\s+your\\s+(?:identity|account)',
    'verification\\s+selfie',
    'captcha',
    'i\\s+am\\s+not\\s+a\\s+robot',
    'two[-\\s]?factor',
    '\\b2fa\\b',
    '\\bmfa\\b',
    'passcode',
    'password',
    'credential',
    'secure\\s+store',
    'wallet',
    'payment',
    'purchase',
    'billing',
    'credit\\s+card',
    'subscribe',
    'upgrade\\s+plan',
    'permanently\\s+delete',
    '\\bdelete\\b',
    '\\bremove\\s+(?:file|folder|document|account|access|all|item|permission)s?\\b',
    '\\btrash\\b',
    '\\bpurge\\b',
    '\\bdestroy\\b',
    '\\brevoke\\b',
    '\\bdisconnect\\b',
    'reset\\s+muse',
    'send\\s+(?:an?\\s+)?email',
    'send\\s+message\\s+to',
    'publish\\s+publicly',
    'share\\s+(?:with\\s+anyone|publicly)',
    'make\\s+public',
    'grant\\s+full\\s+account',
    'usuń',
    'skasuj',
    'wyloguj',
    'hasło',
    'płatność',
  ].join('|'),
  'i',
);

const ALLOWED_UI_BUTTON_RE = /^(?:allow|approve|allow\s+once|allow\s+always|continue|confirm|zezwól|zatwierdź|zezwól\s+raz|zezwól\s+zawsze|kontynuuj|potwierdź)$/i;

const DRIVE_CONTEXT_RE = /\b(?:google\s+drive|dysk[a-z\u00C0-\u024F]*\s+google|gdrive|drive\s+connector|drive\s+files?|drive\s+folder)\b/i;

const SAFE_DRIVE_OPERATION_RE = /\b(?:read|list|search|find|get|fetch|open|view|inspect|download|create|write|save|upload|update|move|copy|rename|organize|folder|file|files|subfolder|document|odczyt[a-z\u00C0-\u024F]*|zapis[a-z\u00C0-\u024F]*|aktualiz[a-z\u00C0-\u024F]*|przenie[a-z\u00C0-\u024F]*|przeno[a-z\u00C0-\u024F]*|utw[oó]rz[a-z\u00C0-\u024F]*|manifest[a-z\u00C0-\u024F]*|plik[a-z\u00C0-\u024F]*|folder[a-z\u00C0-\u024F]*)\b/i;

const EXCHANGE_SUBPATH_RE = /\b(?:inbox|outbox|in_progress|done|failed|imported|reference|instructions\.md|batch[_a-z0-9-]*)\b/i;

const CHAT_APPROVAL_RE = new RegExp(
  [
    'would\\s+you\\s+like\\s+me\\s+to\\s+(?:proceed|continue|go\\s+ahead|approve|access|read|write|save|update|move)',
    'should\\s+i\\s+(?:proceed|continue|go\\s+ahead|access|read|write|save|update|move)',
    'do\\s+you\\s+want\\s+me\\s+to\\s+(?:proceed|continue|go\\s+ahead|access|read|write|save|update|move)',
    'please\\s+(?:confirm|approve|allow)',
    'waiting\\s+for\\s+(?:your\\s+)?(?:approval|confirmation|permission)',
    'needs?\\s+(?:your\\s+)?(?:approval|confirmation|permission)',
    'allow\\s+muse\\s+to\\b',
    'grant\\s+permission\\b',
    'czy\\s+mam\\s+(?:kontynuować|przejść\\s+dalej|zapisać|przenieść|wykonać)',
    'proszę\\s+o\\s+(?:potwierdzenie|zatwierdzenie|zgodę)',
    'potwierdź,?\\s+czy\\b',
    'wymaga\\s+zatwierdzenia',
  ].join('|'),
  'i',
);

/**
 * Clean control characters and collapse whitespace.
 *
 * @param {any} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeUiText(raw, maxLen = 400) {
  return String(raw || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Parse a reset date/time expression from Muse UI text into an ISO-8601 UTC string.
 * Supports:
 * - ISO-8601 timestamps (`2026-12-23T15:00:00Z`)
 * - Relative windows (`in 2 hours`, `in 45 minutes`, `in 3 days`, `in 1h 30m`)
 * - Calendar dates (`Dec 23`, `December 23, 2026`, `Dec 23 at 3:00 PM`)
 * - Clock times (`at 4:30 PM`, `at 16:30`)
 *
 * @param {string} text
 * @param {number} [nowMs]
 * @param {{ weeklyCalendar?: boolean }} [options]
 * @returns {string | null}
 */
export function parseResetTimestampIso(text, nowMs = Date.now(), { weeklyCalendar = false } = {}) {
  const safe = sanitizeUiText(text, 1000);
  if (!safe) return null;

  // 1. Explicit ISO-8601 timestamp
  const isoMatch = safe.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/i);
  if (isoMatch) {
    const ms = Date.parse(isoMatch[1]);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }

  // 2. Relative duration ("try again in 2 hours 30 minutes", "resets in 45 min", "in 3 days")
  const relCompound = safe.match(/\bin\s+(\d{1,3})\s*(?:hours?|hrs?|h)\s*(?:and\s+)?(\d{1,2})\s*(?:minutes?|mins?|m)\b/i);
  if (relCompound) {
    const h = Number(relCompound[1]);
    const m = Number(relCompound[2]);
    return new Date(nowMs + (h * 60 + m) * 60_000).toISOString();
  }
  const relSingle = safe.match(/\bin\s+(\d{1,3})\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m)\b/i);
  if (relSingle) {
    const val = Number(relSingle[1]);
    const unit = relSingle[2].toLowerCase();
    const mult = unit.startsWith('d') ? 86_400_000 : (unit.startsWith('h') ? 3_600_000 : 60_000);
    if (val > 0 && val <= 365) {
      return new Date(nowMs + val * mult).toISOString();
    }
  }

  // 3. Calendar month + day ("resets on Dec 23", "Dec 23, 2026 at 3:30 PM")
  const dateMatch = safe.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?)?\b/i,
  );
  if (dateMatch) {
    const mon = MONTHS[dateMatch[1].toLowerCase()];
    const day = Number(dateMatch[2]);
    if (mon !== undefined && day >= 1 && day <= 31) {
      const nowDate = new Date(nowMs);
      let year = dateMatch[3] ? Number(dateMatch[3]) : nowDate.getUTCFullYear();
      let hour = 0;
      let minute = 0;
      if (dateMatch[4]) {
        hour = Number(dateMatch[4]);
        minute = dateMatch[5] ? Number(dateMatch[5]) : 0;
        const ampm = dateMatch[6] ? dateMatch[6].toUpperCase() : null;
        if (ampm === 'PM' && hour < 12) hour += 12;
        if (ampm === 'AM' && hour === 12) hour = 0;
      }
      let candidate = Date.UTC(year, mon, day, hour, minute, 0, 0);
      // If no explicit year and candidate is more than 24h in the past, assume next year
      if (!dateMatch[3]) {
        const monthDifference = mon - nowDate.getUTCMonth();
        if (weeklyCalendar ? monthDifference < -6 : candidate < nowMs - 86_400_000) year += 1;
        if (weeklyCalendar && monthDifference > 6) year -= 1;
        candidate = Date.UTC(year, mon, day, hour, minute, 0, 0);
      }
      if (Number.isFinite(candidate)) return new Date(candidate).toISOString();
    }
  }

  // 3b. Polish day-first calendar date ("24 gru", "24 grudnia 2026")
  const plDateMatch = safe.match(
    /\b(\d{1,2})\s+(sty(?:cznia|czeń)?|lut(?:ego|y)?|mar(?:ca|zec)?|kwi(?:etnia|ecień)?|maj(?:a)?|cze(?:rwca|rwiec)?|lip(?:ca|iec)?|sie(?:rpnia|rpień)?|wrz(?:eśnia|esień)?|pa[źz](?:dziernika|dziernik)?|lis(?:topada|topad)?|gru(?:dnia|dzień)?)\.?(?:\s+(\d{4}))?\b/i,
  );
  if (plDateMatch) {
    const day = Number(plDateMatch[1]);
    const mon = MONTHS[plDateMatch[2].toLowerCase()];
    if (mon !== undefined && day >= 1 && day <= 31) {
      const nowDate = new Date(nowMs);
      let year = plDateMatch[3] ? Number(plDateMatch[3]) : nowDate.getUTCFullYear();
      let candidate = Date.UTC(year, mon, day, 0, 0, 0, 0);
      if (!plDateMatch[3]) {
        const monthDifference = mon - nowDate.getUTCMonth();
        if (weeklyCalendar ? monthDifference < -6 : candidate < nowMs - 86_400_000) year += 1;
        if (weeklyCalendar && monthDifference > 6) year -= 1;
        candidate = Date.UTC(year, mon, day, 0, 0, 0, 0);
      }
      if (Number.isFinite(candidate)) return new Date(candidate).toISOString();
    }
  }

  // 4. Time-of-day ("resets at 4:30 PM", "try again at 16:00")
  const timeMatch = safe.match(/\b(?:resets?|again|until)\s+(?:at\s+)?(\d{1,2}):(\d{2})\s*(AM|PM)?\b/i);
  if (timeMatch) {
    let hour = Number(timeMatch[1]);
    const minute = Number(timeMatch[2]);
    const ampm = timeMatch[3] ? timeMatch[3].toUpperCase() : null;
    if (ampm === 'PM' && hour < 12) hour += 12;
    if (ampm === 'AM' && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const d = new Date(nowMs);
      let candidate = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, minute, 0, 0);
      if (candidate <= nowMs) candidate += 86_400_000;
      return new Date(candidate).toISOString();
    }
  }

  return null;
}

/**
 * Inspect Muse UI/chat text for token/usage limit banners and parse reset metadata.
 *
 * @param {string} text
 * @param {{ patterns?: string[], nowMs?: number }} [opts]
 */
export function parseTokenLimitFromText(text, { patterns = DEFAULT_TOKEN_LIMIT_PATTERNS, nowMs = Date.now() } = {}) {
  const clean = sanitizeUiText(text, 8000);
  if (!clean) {
    return { tokenLimited: false, tokenLimitResetAt: null, tokenLimitReason: null };
  }
  const lower = clean.toLowerCase();

  // Avoid false positive from the Settings -> Usage panel itself when weekly usage is < 100%
  const activePatterns = Array.isArray(patterns) && patterns.length > 0 ? patterns : DEFAULT_TOKEN_LIMIT_PATTERNS;
  let matchIdx = -1;
  let matchedPat = null;
  for (const pat of activePatterns) {
    const p = String(pat || '').toLowerCase();
    if (!p) continue;
    const idx = lower.indexOf(p);
    if (idx !== -1) {
      // Ignore benign Settings -> Usage strings like "Weekly limit resets on Dec 23 0% used" or PL equivalent
      const windowAround = clean.slice(Math.max(0, idx - 40), Math.min(clean.length, idx + 160));
      if (
        (/weekly limit resets on/i.test(windowAround) && /\b(?:[0-9]|[1-9][0-9])%\s*used\b/i.test(windowAround))
        || (/limit tygodniowy zostanie zresetowany/i.test(windowAround) && /wykorzystano\s+(?:[0-9]|[1-9][0-9])%/i.test(windowAround))
      ) {
        continue;
      }
      matchIdx = idx;
      matchedPat = pat;
      break;
    }
  }

  if (matchIdx === -1) {
    return { tokenLimited: false, tokenLimitResetAt: null, tokenLimitReason: null };
  }

  const start = Math.max(0, matchIdx - 40);
  const end = Math.min(clean.length, matchIdx + 180);
  const excerpt = clean.slice(start, end).trim().slice(0, 160);
  const resetText = clean.slice(start, Math.min(clean.length, matchIdx + 240));
  const tokenLimitResetAt = parseResetTimestampIso(resetText, nowMs, {
    weeklyCalendar: /weekly limit|limit tygodniowy/i.test(resetText),
  });

  return {
    tokenLimited: true,
    tokenLimitResetAt,
    tokenLimitReason: excerpt || String(matchedPat),
  };
}

/**
 * Evaluate whether the open Muse thread shows an approval prompt and whether
 * it is strictly safe to auto-approve under `autoApproveDriveTools`.
 *
 * @param {{
 *   bodyText?: string,
 *   latestReply?: string | null,
 *   visibleButtons?: Array<{ text: string, contextText?: string, index?: number }>,
 *   exchangeDir?: string | null,
 *   autoApproveDriveTools?: boolean,
 * }} input
 */
export function detectApprovalPrompt({
  bodyText = '',
  latestReply = null,
  visibleButtons = [],
  exchangeDir = null,
  autoApproveDriveTools = false,
} = {}) {
  const cleanBody = sanitizeUiText(bodyText, 6000);
  const cleanReply = latestReply ? sanitizeUiText(latestReply, 2000) : '';
  const buttons = Array.isArray(visibleButtons) ? visibleButtons : [];
  const normExchangeDir = typeof exchangeDir === 'string' && exchangeDir.trim() ? exchangeDir.trim() : null;

  // 1. Check UI approval buttons first (higher signal than chat prose)
  for (let i = 0; i < buttons.length; i++) {
    const btn = buttons[i];
    const btnText = sanitizeUiText(btn?.text, 48);
    if (!btnText || !ALLOWED_UI_BUTTON_RE.test(btnText)) continue;

    const ctxText = sanitizeUiText(btn?.contextText || '', 1200);
    // Must be inside a real approval/permission/verification context (not a generic navigation button)
    const looksLikeApprovalCard = /\b(?:allow|approve|permission|confirm|tool|connector|google\s+drive|dysk[a-z\u00C0-\u024F]*\s+google|access|action|wants?\s+to|would\s+like\s+to|run|read|write|create|upload|update|move|list|search|zezw[oó]l[a-z\u00C0-\u024F]*|zatwierd[zź][a-z\u00C0-\u024F]*|weryfikacj[a-z\u00C0-\u024F]*|uprawnien[a-z\u00C0-\u024F]*|łącznik[a-z\u00C0-\u024F]*|akcj[a-z\u00C0-\u024F]*|zaktualiz[a-z\u00C0-\u024F]*|przenie[a-z\u00C0-\u024F]*|przeno[a-z\u00C0-\u024F]*|zapis[a-z\u00C0-\u024F]*|utw[oó]rz[a-z\u00C0-\u024F]*|plik[a-z\u00C0-\u024F]*|folder[a-z\u00C0-\u024F]*)\b/i.test(ctxText)
      || DANGEROUS_APPROVAL_RE.test(ctxText);
    if (!looksLikeApprovalCard) continue;

    const promptText = ctxText || sanitizeUiText(cleanBody.slice(-400), 400);
    const hasDangerous = DANGEROUS_APPROVAL_RE.test(promptText);
    const hasDriveContext = DRIVE_CONTEXT_RE.test(promptText)
      || (normExchangeDir ? promptText.toLowerCase().includes(normExchangeDir.toLowerCase()) : false);
    const hasSafeDriveOp = SAFE_DRIVE_OPERATION_RE.test(promptText);
    const matchesExchangeScope = normExchangeDir
      ? (promptText.toLowerCase().includes(normExchangeDir.toLowerCase()) || EXCHANGE_SUBPATH_RE.test(promptText))
      : EXCHANGE_SUBPATH_RE.test(promptText);

    // Safe to auto-approve ONLY if:
    // - opt-in enabled on this account
    // - ZERO dangerous/auth/destructive/external keywords
    // - clearly a Google Drive tool action
    // - either references the account's exchangeDir/exchange subfolders OR is a routine Drive read/write prompt
    const safeToAutoApprove = Boolean(
      autoApproveDriveTools === true
      && !hasDangerous
      && hasDriveContext
      && hasSafeDriveOp
      && (matchesExchangeScope || DRIVE_CONTEXT_RE.test(promptText)),
    );

    // Extra strictness when exchangeDir is configured: if prompt explicitly mentions ANOTHER
    // `_akta_trans_exchange*` folder that does NOT match this account's exchangeDir, refuse auto-approve!
    let crossFolderViolation = false;
    if (normExchangeDir) {
      const mentionedExchangeDirs = promptText.match(/_akta_trans_exchange[a-zA-Z0-9._-]*/gi) || [];
      if (
        mentionedExchangeDirs.length > 0
        && !mentionedExchangeDirs.some((m) => m.toLowerCase() === normExchangeDir.toLowerCase())
      ) {
        crossFolderViolation = true;
      }
    }

    return {
      awaitingApproval: true,
      approvalType: 'ui',
      approvalPrompt: promptText.slice(0, 400),
      buttonText: btnText,
      buttonIndex: typeof btn.index === 'number' ? btn.index : i,
      safeToAutoApprove: safeToAutoApprove && !crossFolderViolation,
      dangerMatched: hasDangerous || crossFolderViolation,
    };
  }

  // 2. Check latest assistant chat reply for text-based confirmation requests
  const textToScan = cleanReply || cleanBody.slice(-800);
  if (textToScan && CHAT_APPROVAL_RE.test(textToScan)) {
    const m = textToScan.match(CHAT_APPROVAL_RE);
    const idx = m && typeof m.index === 'number' ? m.index : 0;
    const excerpt = textToScan.slice(Math.max(0, idx - 80), Math.min(textToScan.length, idx + 280)).trim();
    return {
      awaitingApproval: true,
      approvalType: 'chat_text',
      approvalPrompt: excerpt.slice(0, 400),
      buttonText: null,
      buttonIndex: -1,
      safeToAutoApprove: false,
      dangerMatched: DANGEROUS_APPROVAL_RE.test(excerpt),
    };
  }

  return {
    awaitingApproval: false,
    approvalType: null,
    approvalPrompt: null,
    buttonText: null,
    buttonIndex: -1,
    safeToAutoApprove: false,
    dangerMatched: false,
  };
}

/**
 * Normalize text for prompt-echo comparison (collapses whitespace and strips simple markdown punctuation).
 *
 * @param {string} str
 * @returns {string}
 */
function normalizeForEchoCheck(str) {
  return String(str || '')
    .replace(/[`*_~>#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Compute only the newly appended slice of `afterText` relative to `beforeText`,
 * handling DOM virtualization where older lines may be trimmed from the start of `afterText`.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @returns {string}
 */
export function extractAppendedDelta(beforeText, afterText) {
  const after = sanitizeUiText(afterText, 64_000);
  if (!after) return '';
  const before = sanitizeUiText(beforeText, 64_000);
  if (!before) return after;
  if (after === before) return '';
  if (after.startsWith(before)) {
    return after.slice(before.length).trim();
  }
  // Anchor on the trailing slice of `before` (handles top-trimming/virtualized chat logs)
  for (const anchorLen of [180, 100, 60]) {
    if (before.length < anchorLen) continue;
    const anchor = before.slice(-anchorLen);
    const idx = after.lastIndexOf(anchor);
    if (idx !== -1) {
      return after.slice(idx + anchor.length).trim();
    }
  }
  return '';
}

/**
 * Extract the newly rendered Muse assistant reply after a sent prompt.
 * Guarantees:
 * - Never leaks old history from `beforeText` (e.g. old token-limit banners).
 * - Never returns the user's own prompt (even for long multiline/markdown prompts > 500 chars).
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @param {string} prompt
 * @returns {string | null}
 */
const USER_TURN_RE = /(?:[Uu][Ss][Ee][Rr]\s+[Mm][Ee][Ss][Ss][Aa][Gg][Ee]:|(?:(?:\b|(?<=\d|[AP]M))You:))\s*/;
const USER_TURN_GLOBAL_RE = /(?:[Uu][Ss][Ee][Rr]\s+[Mm][Ee][Ss][Ss][Aa][Gg][Ee]:|(?:(?:\b|(?<=\d|[AP]M))You:))\s*/g;

export function extractLatestReply(beforeText, afterText, prompt) {
  const delta = extractAppendedDelta(beforeText, afterText);
  if (!delta) return null;

  const cleanBefore = sanitizeUiText(beforeText, 64_000);
  const cleanPrompt = sanitizeUiText(prompt, 64_000);
  let tail = delta;
  let anchoredOnPrompt = false;

  // 1. Anchor strictly AFTER our sent prompt first so old history (e.g. initial greeting when
  // `beforeText` was captured before WebSocket hydration, or stale 4:13 AM turns) can NEVER be
  // returned as the new reply.
  if (cleanPrompt) {
    const endProbe = cleanPrompt.slice(-Math.min(cleanPrompt.length, 90)).trim();
    const startProbe = cleanPrompt.slice(0, Math.min(cleanPrompt.length, 90)).trim();
    const minProbe = cleanPrompt.length >= 12 ? 12 : Math.max(2, cleanPrompt.length);
    const hasAssistantLabels = /Assistant\s+message:\s*/i.test(tail);
    const hasUserLabels = USER_TURN_RE.test(tail);

    // If Muse explicitly labels turns (`User message:` ... `Assistant message:`), anchor on the last
    // User block before its Assistant reply so an assistant quoting our prompt never truncates itself.
    let labelAnchored = false;
    if (hasAssistantLabels && hasUserLabels) {
      const userMatches = [...tail.matchAll(USER_TURN_GLOBAL_RE)];
      for (let i = userMatches.length - 1; i >= 0; i -= 1) {
        const uStart = userMatches[i].index;
        const uSlice = tail.slice(uStart);
        const asstRel = uSlice.search(/Assistant\s+message:\s*/i);
        const userOnly = asstRel >= 0 ? uSlice.slice(0, asstRel) : uSlice;
        const matchesUser = (endProbe.length >= minProbe && userOnly.includes(endProbe))
          || (startProbe.length >= minProbe && userOnly.includes(startProbe));
        if (matchesUser) {
          if (asstRel < 0) return null; // assistant has not replied to this user turn yet
          tail = uSlice.slice(asstRel).trim();
          anchoredOnPrompt = true;
          labelAnchored = true;
          break;
        }
      }
    }

    if (!labelAnchored) {
      const endIdx = endProbe.length >= minProbe ? tail.lastIndexOf(endProbe) : -1;
      if (endIdx !== -1) {
        tail = tail.slice(endIdx + endProbe.length).trim();
        anchoredOnPrompt = true;
      } else {
        const startIdx = startProbe.length >= minProbe ? tail.lastIndexOf(startProbe) : -1;
        if (startIdx !== -1) {
          const afterStart = tail.slice(startIdx);
          if (afterStart.length <= cleanPrompt.length + 24) {
            // Only our own prompt bubble is visible so far — assistant has not replied yet
            return null;
          }
          tail = afterStart.slice(cleanPrompt.length).trim();
          anchoredOnPrompt = true;
        } else if (!cleanBefore || hasUserLabels) {
          // Either chat log was empty before send OR delta contains historical User turns
          // without our newly sent prompt -> this is old history loading asynchronously, not our reply.
          return null;
        }
      }
    }
  }

  // 2. If Muse explicitly labels messages (`Assistant message:` / `User message:`), prefer assistant segments
  if (/Assistant\s+message:\s*/i.test(tail)) {
    const firstAsst = tail.search(/Assistant\s+message:\s*/i);
    if (firstAsst >= 0) {
      const segments = tail
        .slice(firstAsst)
        .split(USER_TURN_RE)[0]
        .replace(/Assistant\s+message:\s*/gi, ' ')
        .trim();
      if (segments) tail = segments;
    }
  } else if (anchoredOnPrompt && new RegExp(`^${USER_TURN_RE.source}$`).test(tail)) {
    return null;
  }

  // Strip trailing composer / UI chrome noise
  tail = tail
    .replace(new RegExp(`^${USER_TURN_RE.source}`), '')
    .replace(/^Assistant\s+message:\s*/i, '')
    .replace(/\b(?:Muse\s+is\s+working|Show\s+in\s+library|Open\s+chat\s+and\s+side\s+chats|Dictate\s+a\s+message|Attach\s+file|Send\s+message)\b\.*/gi, ' ')
    .replace(/\s+Message\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!tail || tail.length < 2) return null;

  // 3. Hard self-echo guard: NEVER return a long fragment of the user's own prompt as the assistant's reply
  // (allow short genuine answers like "OK" / "TAK" that may also be mentioned in the prompt)
  if (cleanPrompt) {
    const normPrompt = normalizeForEchoCheck(cleanPrompt);
    const normTail = normalizeForEchoCheck(tail);
    if (normTail && normTail.length >= 24 && normPrompt.includes(normTail)) {
      return null;
    }
  }

  return tail.slice(0, 2000);
}

const DRIVE_AUTH_ERROR_PHRASE_RE = new RegExp(
  [
    'wymagane\\s+(?:ponowne\\s+)?zalogowanie',
    'wymagane\\s+ponowne\\s+po[lł][aą]czenie',
    'wymaga\\s+(?:ponownego\\s+)?(?:zalogowania|po[lł][aą]czenia|autoryzacji)',
    'sign\\s*in\\s+required',
    'log\\s*in\\s+required',
    'login\\s+required',
    'needs\\s+(?:(?:you\\s+)?to\\s+)?(?:log\\s*in|sign\\s*in|re-?connect\\w*|re-?auth\\w*)',
    'reconnect\\s+required',
    're-?auth(?:orize|enticate)?\\s+required',
    '(?:authorization|session|token|connection|access)\\s+expired',
    'wygas[lł][aoy]?\\s+(?:autoryzacj\\w*|sesj\\w*|po[lł][aą]czeni\\w*|token\\w*|dost[eę]p\\w*)',
    '(?:autoryzacj\\w*|sesj\\w*|po[lł][aą]czeni\\w*|token\\w*)\\s+wygas[lł]\\w*',
    'not_connected',
    'not\\s+connected',
    'disconnected',
    'nie\\s*po[lł][aą]czon\\w*',
    'od[lł][aą]czon\\w*',
    'roz[lł][aą]czon\\w*',
    'b[lł][aą]d\\s+uwierzytelni[ae]nia',
    'brak\\s+po[lł][aą]czenia',
  ].join('|'),
  'i',
);

const DRIVE_NAME_RE = /(?:Google\s*Drive|Dysk[a-z\u00C0-\u024F]*\s+Google)/i;

/**
 * Detect whether a Connectors panel text or assistant reply explicitly reports that
 * Google Drive lost authorization ("Wymagane zalogowanie", "Sign in required",
 * "connector is not connected; reconnect required", etc.).
 *
 * @param {string} text
 * @returns {boolean}
 */
export function detectDriveAuthErrorText(text) {
  const safe = String(text || '').replace(/\s+/g, ' ').trim();
  if (!safe) return false;
  if (/\b(?:po[lł][aą]cz\s+dysk\s+ponownie|reconnect\s+google\s+drive)\b/i.test(safe)) {
    return true;
  }
  if (/\bconnector\s+is\s+not\s+connected\b|\breconnect\s+required\b/i.test(safe)) {
    if (DRIVE_NAME_RE.test(safe) || /\bGD\b/.test(safe)) {
      return true;
    }
  }
  const driveRe = /(?:Google\s*Drive|Dysk[a-z\u00C0-\u024F]*\s+Google)/gi;
  let m;
  while ((m = driveRe.exec(safe)) !== null) {
    const windowAfter = safe.slice(m.index + m[0].length, m.index + m[0].length + 90);
    // Stop at the row's action button or any other connector name so adjacent rows never taint Google Drive
    const boundaryIdx = windowAfter.search(
      /\b(?:View|Wyświetl|Manage|Zarządzaj|Connect|Połącz|Disconnect|Odłącz|Gmail|Notion|Slack|Calendar|Kalendarz|Instagram|GitHub|Plaid|Dane\s+finansowe|Arkusze|Sheets|Dropbox|OneDrive|Linear|Jira|Figma|Asana|Outlook|Box)\b/i,
    );
    const bounded = boundaryIdx >= 0 ? windowAfter.slice(0, boundaryIdx) : windowAfter;
    if (DRIVE_AUTH_ERROR_PHRASE_RE.test(bounded)) {
      return true;
    }
  }
  return false;
}

/**
 * Parse connected apps (especially Google Drive) from Muse's Settings -> Connectors view.
 * Guards against false positives from "Available / Dostępne" sections, negated statuses
 * ("not connected", "Wymagane zalogowanie", "Sign in required"), and false negatives from
 * tab bars ("Connected Available ...") or per-row "Connected" badges.
 *
 * @param {string} connectedText
 * @param {{ inConnectedTab?: boolean, allowInlineStatus?: boolean, nowIso?: string }} [opts]
 * @returns {{ googleDriveConnected: boolean, googleDriveNeedsRelogin: boolean, connectedApps: string[], checkedAt: string }}
 */
export function parseConnectedApps(
  connectedText,
  { inConnectedTab = false, allowInlineStatus = false, nowIso = null } = {},
) {
  const safe = String(connectedText || '').replace(/\s+/g, ' ').trim();
  const checkedAt = nowIso || new Date().toISOString();

  const AVAILABLE_BOUNDARY_RE = /\b(?:Available|Dostępne|Discover|Odkryj|All\s+connectors|Wszystkie\s+łączniki|Featured|Wyróżnione)\b/i;
  const TAB_PAIR_RE = /\b(?:Connected|Połączone)\s+(?:Available|Dostępne|Discover|Odkryj|All(?:\s+connectors)?|Wszystkie(?:\s+łączniki)?)\b/i;
  const TAB_PAIR_REVERSE_RE = /\b(?:Available|Dostępne|Discover|Odkryj|All(?:\s+connectors)?|Wszystkie(?:\s+łączniki)?)\s+(?:Connected|Połączone)\b/i;

  let section = '';
  let inlineScope = safe;

  if (inConnectedTab) {
    // Caller explicitly activated the Connected / Połączone tab.
    // Strip combined tab-bar headers like "Connected Available" so "Available" never truncates the body.
    const pairMatch = TAB_PAIR_RE.exec(safe) || TAB_PAIR_REVERSE_RE.exec(safe);
    if (pairMatch) {
      section = safe.slice(pairMatch.index + pairMatch[0].length).trim();
    } else {
      const firstConn = /\b(?:Connected|Połączone)\b/i.exec(safe);
      section = firstConn ? safe.slice(firstConn.index + firstConn[0].length).trim() : safe;
    }
    inlineScope = section;
  } else {
    // Not guaranteed to be inside a dedicated Connected tab:
    // Any Available/Discover header immediately terminates the Connected section so
    // empty "Połączone Dostępne Dysk Google Połącz" never yields a false positive.
    const firstConn = /\b(?:Connected|Połączone)\b/i.exec(safe);
    if (firstConn) {
      let tail = safe.slice(firstConn.index + firstConn[0].length).trim();
      const availIdx = tail.search(AVAILABLE_BOUNDARY_RE);
      if (availIdx >= 0) {
        tail = tail.slice(0, availIdx).trim();
      }
      section = tail;
      inlineScope = tail;
    } else {
      const availIdx = safe.search(AVAILABLE_BOUNDARY_RE);
      inlineScope = availIdx >= 0 ? safe.slice(0, availIdx).trim() : safe;
      section = allowInlineStatus ? '' : inlineScope;
    }
  }

  const googleDriveNeedsRelogin = detectDriveAuthErrorText(section || inlineScope);

  const apps = [];
  const seen = new Set();
  if (section) {
    const cleanedSection = section.replace(new RegExp(DRIVE_AUTH_ERROR_PHRASE_RE.source, 'gi'), ' | ');
    for (const part of cleanedSection.split(/(?:\s*\|\s*|\b(?:View|Manage|Disconnect|Connect|Connected|Połączono|Wyświetl|Zarządzaj|Odłącz|Połącz)\b)/gi)) {
      const cleaned = part.replace(/^[^A-Za-z0-9ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]+|[^A-Za-z0-9ąćęłńóśźżĄĆĘŁŃÓŚŹŻ]+$/g, '').trim();
      if (
        !cleaned
        || cleaned.length > 48
        || /^(?:Available|Featured|Productivity|Social|Dostępne|Wyróżnione|Produktywność|Społeczności|Connectors|Łączniki|Integrations|Integracje|Apps|Aplikacje|Settings|Ustawienia)$/i.test(cleaned)
      ) continue;
      if (googleDriveNeedsRelogin && /^(?:Google\s*Drive|Dysk\s*Google)\b/i.test(cleaned)) {
        continue;
      }
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      apps.push(cleaned);
      if (apps.length >= 20) break;
    }
  }

  let googleDriveConnected = Boolean(section)
    && /(?:Google\s*Drive|Dysk\s*Google)/i.test(section)
    && !googleDriveNeedsRelogin;

  // Fallback for single-page Connectors UI without a Connected heading:
  // requires Google Drive followed tightly (without crossing Connect/View/Add/another app) by Disconnect/Manage/Connected.
  if (!googleDriveConnected && !googleDriveNeedsRelogin && allowInlineStatus && inlineScope) {
    const driveRe = /(?:Google\s*Drive|Dysk\s*Google)/gi;
    let m;
    while ((m = driveRe.exec(inlineScope)) !== null) {
      const after = inlineScope.slice(m.index + m[0].length, m.index + m[0].length + 64);
      // Stop window at any negative/unconnected action or another connector name
      const stopIdx = after.search(/\b(?:Connect|Połącz|View|Wyświetl|Add|Dodaj|Set\s+up|Skonfiguruj|Gmail|Notion|Slack|Calendar|GitHub|Dropbox|OneDrive|Linear|Jira|Figma|Asana|Outlook|Box)\b/i);
      const bounded = stopIdx >= 0 ? after.slice(0, stopIdx) : after;
      if (
        !DRIVE_AUTH_ERROR_PHRASE_RE.test(bounded)
        && /\b(?:Disconnect|Manage|Connected|Odłącz|Zarządzaj|Połączono)\b/i.test(bounded)
      ) {
        googleDriveConnected = true;
        if (!seen.has('google drive')) apps.push('Google Drive');
        break;
      }
    }
  }

  return {
    googleDriveConnected,
    googleDriveNeedsRelogin,
    connectedApps: apps,
    checkedAt,
  };
}

export function parseUsageSection(usageText, bars) {
  const safeText = String(usageText || '');
  const list = Array.isArray(bars) ? bars : [];
  const primaryBar = list.find((b) => /weekly limit|limit tygodniowy|\bplan\b/i.test(b?.label || '')
    && !/additional|dodatkowe/i.test(b.label)) || null;
  const additionalBar = list.find((b) => b && /additional|dodatkowe/i.test(String(b.label || ''))) || null;

  const parsePct = (bar) => {
    if (bar?.now == null || String(bar.now).trim() === '') return null;
    const now = Number(bar.now);
    const max = Number(bar.max || 100);
    if (!Number.isFinite(now) || !Number.isFinite(max) || max <= 0) return null;
    return Math.max(0, Math.min(100, Math.round((now / max) * 100)));
  };

  let weeklyUsedPct = parsePct(primaryBar);
  if (weeklyUsedPct === null) {
    const weeklyText = safeText.split(/additional tokens|dodatkowe tokeny/i, 1)[0];
    const m = weeklyText.match(/Weekly limit[\s\S]{0,80}?(?<!\d)(\d{1,3})%\s*used/i)
      || weeklyText.match(/Limit tygodniowy[\s\S]{0,100}?Wykorzystano\s+(\d{1,3})%/i);
    if (m) weeklyUsedPct = Math.max(0, Math.min(100, Number(m[1])));
  }

  let additionalUsedPct = parsePct(additionalBar);
  if (additionalUsedPct === null) {
    const m = safeText.match(/Additional tokens[\s\S]{0,80}?(\d{1,3})%\s*used/i)
      || safeText.match(/Dodatkowe tokeny[\s\S]{0,100}?Wykorzystano\s+(\d{1,3})%/i);
    if (m) additionalUsedPct = Math.max(0, Math.min(100, Number(m[1])));
  }

  const planMatch = safeText.match(/\b((?:Free|Plus|Pro|Max|Team|Enterprise)\s+plan|Plan\s+(?:bezpłatny|Plus|Pro|Max|Team|Enterprise))\b/i);
  const plan = primaryBar?.label
    ? String(primaryBar.label).trim().slice(0, 48)
    : (planMatch ? planMatch[1].trim().slice(0, 48) : null);

  const resetMatch = safeText.match(/Weekly limit resets on\s+([A-Za-z]{3,12}\s+\d{1,2}(?:,?\s*\d{4})?)/i)
    || safeText.match(/resets on\s+([A-Za-z]{3,12}\s+\d{1,2}(?:,?\s*\d{4})?)/i)
    || safeText.match(/(?:Limit tygodniowy\s+)?zostanie zresetowany w dniu\s+(\d{1,2}\s+[A-Za-ząćęłńóśźżĄĆĘŁŃÓŚŹŻ]{3,14}\.?(?:\s+\d{4})?)/i);
  const weeklyResetsText = resetMatch ? resetMatch[1].trim().slice(0, 40) : null;

  const remMatch = safeText.match(/(?:Additional tokens|Dodatkowe tokeny)[\s\S]{0,120}?\(([^)]{1,64})\)/i);
  const additionalRemainingText = remMatch ? remMatch[1].replace(/\u00a0/g, ' ').trim().slice(0, 64) : null;
  const additionalNeverExpires = /(?:Additional tokens|Dodatkowe tokeny)[\s\S]{0,60}?(?:Never expires|Nigdy nie wygasa)/i.test(safeText);

  if (weeklyUsedPct === null && additionalUsedPct === null && !plan) {
    return null;
  }
  return {
    plan,
    weeklyUsedPct,
    weeklyResetsText,
    additionalUsedPct,
    additionalRemainingText,
    additionalNeverExpires,
    checkedAt: new Date().toISOString(),
  };
}
