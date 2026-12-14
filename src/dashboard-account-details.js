// Embedded in the existing dashboard and CSP hash; no external assets or requests.
export const ACCOUNT_DETAILS_CSS = `
.account-details-trigger { appearance: none; border: 0; background: none; padding: 0; text-align: left; font: inherit; }
.card .account-details-trigger { cursor: pointer; color: var(--heading); }
.card .account-details-trigger:hover { color: var(--accent); }
.account-details-trigger:focus-visible, .account-details-dialog button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.account-details-backdrop { position: fixed; inset: 0; z-index: var(--z-drawer); background: var(--modal-backdrop); backdrop-filter: blur(8px); display: flex; justify-content: flex-end; }
.account-details-backdrop[hidden] { display: none; }
.account-details-dialog [hidden] { display: none !important; }
.account-details-dialog { width: min(980px, 100%); height: 100%; background: var(--bg); color: var(--text); box-shadow: var(--shadow); display: flex; flex-direction: column; border-left: 1px solid var(--line); }
.account-details-topbar { display: flex; justify-content: space-between; gap: var(--space-4); align-items: center; padding: var(--space-4) var(--space-6); border-bottom: 1px solid var(--line); }
.account-details-eyebrow { text-transform: uppercase; letter-spacing: 0.08em; font-size: var(--fs-xs); line-height: var(--lh-label); color: var(--dim); font-weight: var(--fw-semibold); }
.account-details-topbar h2 { margin: var(--space-1) 0 0; font-size: var(--fs-md); font-weight: var(--fw-semibold); line-height: var(--lh-heading); }
.account-details-close { border: 1px solid var(--line); border-radius: var(--radius-md); background: var(--panel); color: var(--text); width: 36px; height: 36px; cursor: pointer; font-size: var(--fs-md); font-weight: var(--fw-semibold); flex-shrink: 0; }
.account-details-body { overflow: auto; overscroll-behavior: contain; flex: 1; padding: var(--space-6); }
.account-details-hero { border: 1px solid var(--line); border-radius: var(--radius-lg); padding: var(--space-6); background: linear-gradient(120deg, var(--accent-glow), transparent 75%); margin-bottom: var(--space-4); }
.account-details-hero h3 { margin: var(--space-3) 0 var(--space-1); font-size: var(--fs-lg); font-weight: var(--fw-semibold); line-height: var(--lh-tight); overflow-wrap: anywhere; }
.account-details-subtitle { color: var(--dim); font-size: var(--fs-xs); line-height: var(--lh-label); overflow-wrap: anywhere; }
.account-details-status { display: inline-flex; align-items: center; gap: var(--space-2); border: 1px solid var(--line); padding: var(--space-1) var(--space-2); border-radius: var(--radius-pill); font-size: var(--fs-xs); line-height: var(--lh-label); margin-right: var(--space-2); }
.account-details-status::before { content: ''; width: 8px; height: 8px; border-radius: var(--radius-pill); background: var(--dim); }
.account-details-status.good::before { background: var(--ok); }
.account-details-status.warn::before { background: var(--warn); }
.account-details-status.bad::before { background: var(--bad); }
.account-details-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-3); margin: var(--space-4) 0; }
.account-details-stat, .account-details-section { border: 1px solid var(--line); background: var(--panel); border-radius: var(--radius-lg); padding: var(--space-4); min-width: 0; }
.account-details-stat strong { display: block; margin: var(--space-2) 0 var(--space-1); font-size: var(--fs-lg); font-weight: var(--fw-semibold); line-height: var(--lh-tight); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.account-details-stat small, .account-details-note { color: var(--dim); font-size: var(--fs-xs); line-height: var(--lh-body); }
.account-details-grid { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: var(--space-4); align-items: start; }
.account-details-section { margin-bottom: var(--space-4); }
.account-details-section h4 { margin: 0 0 var(--space-4); font-size: var(--fs-xs); font-weight: var(--fw-semibold); line-height: var(--lh-label); text-transform: uppercase; letter-spacing: 0.04em; color: var(--dim); display: flex; align-items: center; justify-content: space-between; }
.account-details-meter { margin: 0 0 var(--space-4); }
.account-details-meter:last-child { margin-bottom: 0; }
.account-details-meter-title { display: flex; justify-content: space-between; gap: var(--space-3); font-size: var(--fs-xs); margin-bottom: var(--space-2); }
.account-details-track { height: 8px; border-radius: var(--radius-pill); background: var(--line); overflow: hidden; }
.account-details-track i { display: block; height: 100%; border-radius: var(--radius-pill); background: var(--accent); }
.account-details-track i.warn { background: var(--warn); }
.account-details-track i.bad { background: var(--bad); }
.account-details-meter small { display: block; margin-top: var(--space-2); color: var(--dim); font-size: var(--fs-xs); }
.account-details-raw { margin-top: var(--space-4); border-top: 1px solid var(--line); padding-top: var(--space-3); }
.account-details-raw summary { cursor: pointer; font-size: var(--fs-xs); font-weight: var(--fw-semibold); color: var(--dim); user-select: none; }
.account-details-raw summary:hover { color: var(--text); }
.account-details-raw .account-details-note { margin: var(--space-2) 0 var(--space-3); }
.account-details-info { display: grid; grid-template-columns: minmax(90px, 1fr) minmax(0, 1.6fr); gap: var(--space-3); font-size: var(--fs-xs); margin: 0; }
.account-details-info dt { color: var(--dim); }
.account-details-info dd { margin: 0; overflow-wrap: anywhere; text-align: right; }
.account-details-chips { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.account-details-chip { font-size: var(--fs-xs); font-family: var(--font-mono); padding: var(--space-1) var(--space-2); border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--bg); overflow-wrap: anywhere; max-width: 100%; }
.account-details-alert { border-left: 3px solid var(--warn); padding: var(--space-3) var(--space-4); border-radius: var(--radius-sm); background: var(--warn-bg); font-size: var(--fs-xs); line-height: var(--lh-body); margin: var(--space-4) 0; overflow-wrap: anywhere; }
.account-details-event { padding: var(--space-3) 0; border-bottom: 1px solid var(--line); font-size: var(--fs-xs); overflow-wrap: anywhere; }
.account-details-event:last-child { border-bottom: 0; padding-bottom: 0; }
.account-details-event small { display: block; color: var(--dim); margin-top: var(--space-1); font-size: var(--fs-xs); }
.account-details-live-box { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-3); }
.account-details-consumers { display: flex; flex-direction: column; }
.account-details-consumer { padding: var(--space-3) 0; border-bottom: 1px solid var(--line); }
.account-details-consumer:first-child { padding-top: 0; }
.account-details-consumer:last-child { border-bottom: 0; padding-bottom: 0; }
.account-details-consumer-head { display: flex; justify-content: space-between; align-items: baseline; gap: var(--space-3); font-size: var(--fs-xs); }
.account-details-consumer-name { font-weight: var(--fw-semibold); overflow-wrap: anywhere; }
.account-details-consumer-stats { color: var(--dim); font-variant-numeric: tabular-nums; text-align: right; flex-shrink: 0; }
.account-details-consumer-track { height: 4px; border-radius: var(--radius-pill); background: var(--line); overflow: hidden; margin-top: var(--space-2); }
.account-details-consumer-track i { display: block; height: 100%; border-radius: var(--radius-pill); background: var(--accent); }
.account-details-consumer-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-top: var(--space-2); font-size: var(--fs-xs); color: var(--dim); }
.account-details-tag { font-size: var(--fs-xs); font-family: var(--font-mono); padding: var(--space-1) var(--space-2); border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--bg); color: var(--text); overflow-wrap: anywhere; max-width: 100%; }
.account-details-tag.live { border-color: var(--ok); color: var(--ok); }
.account-details-tag.rate { border-color: var(--accent); color: var(--accent); }
.account-details-subsources { margin-top: var(--space-2); padding-left: var(--space-3); border-left: 2px solid var(--line); display: flex; flex-direction: column; gap: var(--space-1); }
.account-details-subsource { display: flex; justify-content: space-between; align-items: baseline; gap: var(--space-2); font-size: var(--fs-xs); color: var(--dim); overflow-wrap: anywhere; }
.account-details-jump { appearance: none; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--bg); color: var(--dim); padding: var(--space-1) var(--space-2); font-size: var(--fs-xs); cursor: pointer; font-family: inherit; }
.account-details-jump:hover { color: var(--accent); border-color: var(--accent); }
.account-details-event-summary { display: block; color: var(--text); margin-top: var(--space-1); font-size: var(--fs-xs); opacity: 0.85; overflow-wrap: anywhere; }
.account-details-footer { border-top: 1px solid var(--line); padding: var(--space-3) var(--space-6); display: flex; gap: var(--space-3); justify-content: space-between; align-items: center; font-size: var(--fs-xs); color: var(--dim); }
.account-details-footer button { white-space: normal; }
@media (max-width: 640px) { .account-details-body { padding: var(--space-4); } .account-details-topbar { padding: var(--space-4); } .account-details-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-2); } .account-details-grid { grid-template-columns: 1fr; } .account-details-hero { padding: var(--space-4); } .account-details-footer { padding: var(--space-3) var(--space-4); } }
@media(prefers-reduced-motion:no-preference) { .account-details-dialog { animation:account-details-enter .18s ease-out; } @keyframes account-details-enter { from { transform:translateX(24px); opacity:.5; } to { transform:translateX(0); opacity:1; } } }
`;

export const ACCOUNT_DETAILS_HTML = `
<div id="accountDetailsBackdrop" class="account-details-backdrop" hidden>
  <section id="accountDetailsDialog" class="account-details-dialog" role="dialog" aria-modal="true" aria-labelledby="accountDetailsTitle" tabindex="-1">
    <header class="account-details-topbar">
      <div><div class="account-details-eyebrow">AGENT LB / ACCOUNT</div><h2 id="accountDetailsTitle"></h2></div>
      <button id="accountDetailsClose" type="button" class="account-details-close" aria-label="Zamknij szczegóły konta">×</button>
    </header>
    <div id="accountDetailsBody" class="account-details-body"></div>
    <footer class="account-details-footer"><span id="accountDetailsUpdated"></span><button id="accountDetailsHistory" type="button" class="btn btn-sm"></button></footer>
  </section>
</div>`;

// Stringified into the dashboard so it shares its existing polling and locale.
export function installAccountDetails({ document, getAccounts, getLanguage, getAgyEvents,
  getAgyQueue = () => [], formatNumber, formatAgo, accountTokens, scopedWeeklyRows, accountError, openHistory, openInspector = null, canOpenInspector = () => true, now = Date.now }) {
  const backdrop = document.getElementById('accountDetailsBackdrop');
  const dialog = document.getElementById('accountDetailsDialog');
  const body = document.getElementById('accountDetailsBody');
  const closeButton = document.getElementById('accountDetailsClose');
  const historyButton = document.getElementById('accountDetailsHistory');
  let selection = null;
  let opener = null;
  let overflow = '';
  const tr = (pl, en) => getLanguage() === 'pl' ? pl : en;
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }
  function stamp(value) {
    if (value == null || value === '') return null;
    const t = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  function date(value) {
    const t = stamp(value);
    return t === null ? '—' : new Date(t).toLocaleString(getLanguage() === 'pl' ? 'pl-PL' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  }
  function shortAgent(ua) {
    if (typeof ua !== 'string') return null;
    const trimmed = ua.trim();
    if (!trimmed) return null;
    const token = trimmed.split(/\s+/)[0];
    return token.length > 32 ? token.slice(0, 32) : token;
  }
  function sourceLabel(src) {
    if (src === 'lease') return 'agylb lease';
    if (src === 'gateway') return 'gateway';
    if (src === 'dashboard-chat') return 'dashboard-chat';
    if (src === 'dashboard-test') return 'dashboard-test';
    return null;
  }
  function hostIpLabel(host, ip) {
    const h = typeof host === 'string' && host.trim() ? host.trim() : null;
    const a = typeof ip === 'string' && ip.trim() ? ip.trim() : null;
    if (h && a && h !== a) return h + ' (' + a + ')';
    return h || a || null;
  }
  function processLabel(processName, pid) {
    const p = typeof processName === 'string' && processName.trim() ? processName.trim() : null;
    const n = Number.isInteger(pid) && pid > 0 ? pid : null;
    if (p && n) return p + ' (pid ' + n + ')';
    if (p) return p;
    if (n) return 'pid ' + n;
    return null;
  }
  function formatDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return null;
    if (n < 1000) return Math.round(n) + 'ms';
    return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 's';
  }
  function formatBurnRate(rate) {
    if (!rate || typeof rate !== 'object') return null;
    const tokMin = Number(rate.tokPerMin) || 0;
    const reqMin = Number(rate.reqPerMin) || 0;
    if (tokMin <= 0 && reqMin <= 0) return null;
    const parts = [];
    if (tokMin > 0) parts.push('~' + formatNumber(tokMin) + ' tok/min');
    if (reqMin > 0) parts.push(reqMin + ' ' + tr('zap./min', 'req/min'));
    return parts.join(' · ');
  }
  function jumpButton(label, filter) {
    if (typeof openInspector !== 'function' || (typeof canOpenInspector === 'function' && !canOpenInspector())) return null;
    const btn = el('button', 'account-details-jump', label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      close();
      openInspector(filter);
    });
    return btn;
  }
  const SYNTHETIC_CLIENT_LABELS = new Set(['(other)', '(unattributed)', '—', 'Lokalny / Bez klucza', 'Lokalny / Loopback', 'Tailnet', 'Master Key', 'Bez klucza']);
  function section(parent, title) {
    const node = el('section', 'account-details-section');
    node.appendChild(el('h4', '', title));
    parent.appendChild(node);
    return node;
  }
  function note(parent, text) { parent.appendChild(el('div', 'account-details-note', text)); }
  function info(parent, rows) {
    const list = el('dl', 'account-details-info');
    for (const [label, value] of rows) {
      list.appendChild(el('dt', '', label)); list.appendChild(el('dd', '', value == null || value === '' ? '—' : value));
    }
    parent.appendChild(list);
  }
  function meter(parent, label, fraction, reset, detail, observed) {
    const node = el('div', 'account-details-meter');
    const ratio = typeof fraction === 'number' && Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : null;
    const expired = stamp(reset) !== null && stamp(reset) <= now();
    const title = el('div', 'account-details-meter-title');
    title.appendChild(el('span', '', label));
    title.appendChild(el('strong', '', ratio === null ? tr('Brak pomiaru', 'No measurement') : Math.round(ratio * 100) + '% ' + tr('zużyte', 'used')));
    node.appendChild(title);
    const track = el('div', 'account-details-track');
    const fill = el('i', ratio >= .9 ? 'bad' : ratio >= .7 ? 'warn' : '');
    fill.style.width = (ratio === null ? 0 : ratio * 100) + '%';
    track.appendChild(fill); node.appendChild(track);
    if (ratio !== null) node.appendChild(el('small', '', Math.round((1 - ratio) * 100) + '% ' + tr('pozostało według pomiaru', 'remaining at measurement')));
    if (reset != null) node.appendChild(el('small', '', expired
      ? tr('Termin resetu minął — oczekuje na nowy pomiar', 'Reset time passed — awaiting a new measurement')
      : tr('Reset: ', 'Resets: ') + date(reset)));
    if (detail) node.appendChild(el('small', '', detail));
    if (observed) node.appendChild(el('small', '', tr('Pomiar: ', 'Observed: ') + date(observed)));
    parent.appendChild(node);
  }
  function find() {
    if (!selection) return null;
    return getAccounts(selection.provider).find(a => (a.id || a.name) === selection.key) || null;
  }
  function state(a, agy) {
    if (agy ? a.enabled === false : a.disabled) return { label: tr('Wyłączone', 'Disabled'), tone: 'warn' };
    const reason = agy ? (a.diagnostics?.routingStatus || a.diagnostics?.status) : a.unavailable;
    if (['auth_invalid', 'forbidden', 'validation_required', 'subscription_required', 'tos_violation', 'error', 'identity-verification', 'entitlement', 'circuit-breaker'].includes(reason) ||
      (agy && (a.health?.requiresReview || a.health?.until > now()))) return { label: tr('Wymaga uwagi', 'Needs attention'), tone: 'bad' };
    if (a.quotaUntil > now() || ['quota', 'throttled', 'upstream-rejected', 'paused'].includes(reason)) return { label: tr('Czasowo niedostępne', 'Temporarily unavailable'), tone: 'warn' };
    if ((!agy && a.status === 'error') || (agy && a.diagnostics?.status === 'error')) return { label: tr('Wymaga uwagi', 'Needs attention'), tone: 'bad' };
    if (reason && reason !== 'available') return { label: tr('Dostępność niepotwierdzona', 'Availability unconfirmed'), tone: 'warn' };
    return { label: tr('Włączone do obsługi', 'Enabled for routing'), tone: 'good' };
  }
  function refresh() {
    if (!selection || backdrop.hidden) return;
    const a = find();
    body.textContent = '';
    document.getElementById('accountDetailsTitle').textContent = tr('Szczegóły konta', 'Account details');
    closeButton.setAttribute('aria-label', tr('Zamknij szczegóły konta', 'Close account details'));
    historyButton.textContent = tr('Pełna historia użycia ↗', 'Full usage history ↗');
    document.getElementById('accountDetailsUpdated').textContent = tr('Aktualizacja widoku: ', 'View updated: ') + new Date(now()).toLocaleTimeString();
    if (!a) {
      note(body, tr('To konto zostało usunięte lub nie jest już dostępne.', 'This account was removed or is no longer available.'));
      historyButton.hidden = true;
      return;
    }
    const agy = selection.provider === 'agy';
    const provider = agy
      ? 'Google Gemini'
      : selection.provider === 'codex'
        ? 'OpenAI Codex'
        : selection.provider === 'grok'
          ? 'Grok'
          : 'Anthropic Claude';
    const telemetryPlan = agy ? a.diagnostics?.telemetry?.plan : null;
    const subTs = agy ? (stamp(a.subscription?.updatedAt) || 0) : 0;
    const obsTs = agy ? (stamp(telemetryPlan?.observedAt) || 0) : 0;
    const obsData = telemetryPlan?.data || null;
    const obsId = typeof obsData?.tierId === 'string' && obsData.tierId.trim() ? obsData.tierId.trim() : null;
    const obsName = typeof obsData?.name === 'string' && obsData.name.trim() ? obsData.name.trim() : null;
    const obsLabel = obsName || (obsData?.label && obsData.label !== 'unknown' ? obsData.label : obsId);
    const subName = typeof a.subscription?.name === 'string' && a.subscription.name.trim() ? a.subscription.name.trim() : null;
    const subId = typeof a.subscription?.id === 'string' && a.subscription.id.trim() ? a.subscription.id.trim() : null;
    const telemetryMismatched = Boolean(agy && subId && obsId && subId !== obsId && (telemetryPlan?.stale || subTs > obsTs));
    const agyPlan = (obsData && !telemetryPlan?.stale && obsLabel && (!subName || obsTs >= subTs))
      ? (obsName || (subName && subId && obsId && subId === obsId ? subName : obsLabel))
      : (subName || (obsLabel ? obsLabel + (telemetryPlan?.stale ? ' (stale)' : '') : null));
    const plan = agy ? agyPlan : a.hasClaudeMax ? 'Claude Max' : a.hasClaudePro ? 'Claude Pro' : a.planType || a.organizationType;
    const status = state(a, agy);
    const hero = el('section', 'account-details-hero');
    hero.appendChild(el('div', 'account-details-eyebrow', provider));
    hero.appendChild(el('h3', '', a.name || a.email || tr('Konto bez nazwy', 'Unnamed account')));
    hero.appendChild(el('div', 'account-details-subtitle', a.email && a.email !== a.name ? a.email : provider));
    const badges = el('div', 'account-details-badges');
    badges.appendChild(el('span', 'account-details-status ' + status.tone, status.label));
    badges.appendChild(el('span', 'account-details-status', plan || tr('Plan nieznany', 'Unknown plan')));
    hero.appendChild(badges); body.appendChild(hero);
    const error = agy ? (a.health?.reason || (a.quotaUntil > now() ? a.quotaMessage : null)) : accountError(a)?.error;
    if (error) body.appendChild(el('div', 'account-details-alert', error));
    const u = a.usage || {};
    const stats = a.stats || {};
    const input = agy ? stats.inputTokens : u.totalInputTokens;
    const output = agy ? stats.outputTokens : u.totalOutputTokens;
    const total = agy ? (Number(input) || 0) + (Number(output) || 0) : accountTokens(u);
    const requests = agy ? stats.requests : u.totalRequests;
    const activity = agy ? stats.lastAt : u.lastUsed;
    const metrics = el('div', 'account-details-stats');
    for (const [label, value, caption] of [
      [tr('ZAPYTANIA', 'REQUESTS'), formatNumber(requests || 0), tr('Zarejestrowane przez AgentLB', 'Recorded by AgentLB')],
      [tr('TOKENY ŁĄCZNIE', 'TOTAL TOKENS'), formatNumber(total), agy ? tr('Wejście + wyjście', 'Input + output') : tr('Z uwzględnieniem cache', 'Including cache')],
      [agy ? tr('W TOKU', 'IN PROGRESS') : tr('SESJE', 'SESSIONS'), String((agy ? a.busy : a.sessions) || 0), tr('Bieżący stan konta', 'Current account state')],
      [tr('OSTATNIA AKTYWNOŚĆ', 'LAST ACTIVITY'), activity ? formatAgo(activity) : '—', activity ? date(activity) : tr('Nie zarejestrowano jeszcze', 'Not recorded yet')],
    ]) {
      const stat = el('div', 'account-details-stat'); stat.appendChild(el('div', 'account-details-eyebrow', label));
      stat.appendChild(el('strong', '', value)); stat.appendChild(el('small', '', caption)); metrics.appendChild(stat);
    }
    body.appendChild(metrics);
    const grid = el('div', 'account-details-grid'); const left = el('div'); const right = el('div');
    grid.appendChild(left); grid.appendChild(right); body.appendChild(grid);
    const limits = section(left, tr('Limity i dostępna pula', 'Limits and remaining allowance'));
    if (agy) {
      const telemetryModels = a.diagnostics?.telemetry?.models;
      const telemetrySummary = a.diagnostics?.telemetry?.quotaSummary;
      const diagTs = Math.max(
        telemetrySummary?.data?.length ? (stamp(telemetrySummary.observedAt) || 0) : 0,
        telemetryModels?.data?.length ? (stamp(telemetryModels.observedAt) || 0) : 0,
      );
      const usageTs = u.models?.length ? (stamp(u.updatedAt) || 0) : 0;
      const useUsageOnly = Boolean(u.models?.length && (!diagTs || usageTs > diagTs));
      const nowMs = now();
      const claudeRe = /claude|gpt|\b3p\b|third|anthropic|openai|\boss\b/i;
      const legacyGeminiRe = /^gemini[-\s](?:1\.|2\.|3\.[0-7](?:[-\s]|$))/i;
      const groups = {
        gemini: { id: 'gemini', weekly: null, fiveHour: null },
        claude: { id: 'claude', weekly: null, fiveHour: null },
      };

      const rawEntries = [];
      let observedAt = null;
      let anyStale = false;

      const hasCliQuota = telemetrySummary?.data?.some(m => m?.source === 'cli');
      if ((!useUsageOnly || hasCliQuota) && telemetrySummary?.data?.length) {
        for (const m of telemetrySummary.data) {
          const rem = m?.remainingFraction;
          if (typeof rem !== 'number' || !Number.isFinite(rem)) continue;
          const sObs = stamp(m.observedAt ?? telemetrySummary.observedAt);
          const sStale = Boolean(m.stale ?? telemetrySummary.stale) || !sObs || nowMs - sObs > 900000;
          if (sObs && (!observedAt || sObs > observedAt)) observedAt = sObs;
          if (sStale) anyStale = true;
          const text = [m.groupName, m.groupId, m.id].join(' ').toLowerCase();
          const g = groups[claudeRe.test(text) ? 'claude' : 'gemini'];
          const resetVal = stamp(m.resetAt);
          const slot = /week|7d|7-d|168/.test(text) ? 'weekly' : /5h|5-h|five|hour/.test(text) ? 'fiveHour'
            : (resetVal !== null && resetVal - nowMs > 6 * 3600000 ? 'weekly' : 'fiveHour');
          const clamped = Math.min(1, Math.max(0, rem));
          const reading = { slot, remaining: clamped, resetAt: resetVal, observedAt: sObs, source: m.source };
          if (!g[slot] || reading.remaining < g[slot].remaining) g[slot] = reading;
          rawEntries.push({
            label: (m.groupName ? m.groupName + ' · ' : '') + (m.displayName || m.label || m.id || tr('Limit', 'Quota')),
            remaining: clamped,
            resetAt: resetVal,
          });
        }
      }

      const modelSource = useUsageOnly
        ? { data: u.models || [], observedAt: u.updatedAt, stale: false }
        : (telemetryModels?.data?.length ? telemetryModels : (u.models?.length ? { data: u.models, observedAt: u.updatedAt, stale: false } : null));

      if (modelSource?.data?.length) {
        const mObs = stamp(modelSource.observedAt);
        const mStale = Boolean(modelSource.stale) || !mObs || nowMs - mObs > 900000;
        const parsedModels = [];
        for (const m of modelSource.data) {
          const rem = m?.remainingFraction ?? m?.remaining;
          if (typeof rem !== 'number' || !Number.isFinite(rem)) continue;
          const id = String(m.id || m.displayName || m.label || '').trim();
          const clamped = Math.min(1, Math.max(0, rem));
          const resetVal = stamp(m.resetAt);
          parsedModels.push({ id, label: m.displayName || m.label || m.id || tr('Model', 'Model'), remaining: clamped, resetAt: resetVal, observedAt: mObs });
          rawEntries.push({
            label: (m.groupName ? m.groupName + ' · ' : '') + (m.displayName || m.label || m.id || tr('Model', 'Model')),
            remaining: clamped,
            resetAt: resetVal,
          });
        }
        const pickRep = list => {
          let best = null;
          for (const c of list) {
            if (!best) { best = c; continue; }
            if (c.remaining !== best.remaining) { if (c.remaining < best.remaining) best = c; continue; }
            const cFut = c.resetAt && c.resetAt > nowMs ? c.resetAt : Infinity;
            const bFut = best.resetAt && best.resetAt > nowMs ? best.resetAt : Infinity;
            if (cFut < bFut) best = c;
          }
          return best;
        };
        const toSlot = best => ({
          slot: best.resetAt !== null && best.resetAt - nowMs > 6 * 3600000 ? 'weekly' : 'fiveHour',
          remaining: best.remaining,
          resetAt: best.resetAt,
          observedAt: best.observedAt,
        });
        const needGemini = !groups.gemini.weekly && !groups.gemini.fiveHour;
        const needClaude = !groups.claude.weekly && !groups.claude.fiveHour;
        if (needGemini) {
          const geminiAll = parsedModels.filter(m => !claudeRe.test(m.id));
          const geminiModern = geminiAll.filter(m => !legacyGeminiRe.test(m.id));
          const bestGemini = pickRep(geminiModern.length ? geminiModern : geminiAll);
          if (bestGemini) {
            const gReading = toSlot(bestGemini);
            groups.gemini[gReading.slot] = gReading;
            if (mObs && (!observedAt || mObs > observedAt)) observedAt = mObs;
            if (mStale) anyStale = true;
          }
        }
        if (needClaude) {
          const claudeAll = parsedModels.filter(m => claudeRe.test(m.id) && !/^gemini/i.test(m.id));
          const bestClaude = pickRep(claudeAll);
          if (bestClaude) {
            const cReading = toSlot(bestClaude);
            groups.claude[cReading.slot] = cReading;
            if (mObs && (!observedAt || mObs > observedAt)) observedAt = mObs;
            if (mStale) anyStale = true;
          }
        }
      }

      const groupList = [groups.gemini, groups.claude]
        .map(g => ({ id: g.id, readings: [g.fiveHour, g.weekly].filter(Boolean) }))
        .filter(g => g.readings.length > 0);

      if (!groupList.length) {
        note(limits, tr('Brak pomiaru limitów. Dostęp do modelu nie oznacza znanego stanu jego limitu.', 'No quota measurement. Model access does not imply a known remaining allowance.'));
      } else {
        if (anyStale || !observedAt || nowMs - observedAt > 900000) {
          note(limits, tr('Ostatnie znane pomiary — dane mogą być nieaktualne.', 'Last known measurements — data may be stale.'));
        }
        for (const group of groupList) {
          const isGemini = group.id === 'gemini';
          const readings = group.readings;
          const distinct = readings.length === 2
            && (readings[0].remaining !== readings[1].remaining || (readings[0].resetAt || null) !== (readings[1].resetAt || null));
          if (distinct || readings.some(r => r.source === 'cli')) {
            for (const r of readings) {
              const label = isGemini
                ? (r.slot === 'fiveHour' ? 'Gemini 5h' : 'Gemini 7d')
                : (r.slot === 'fiveHour' ? 'Claude/GPT 5h' : 'Claude/GPT 7d');
              meter(limits, label, 1 - r.remaining, r.resetAt, null, r.observedAt || observedAt);
            }
          } else {
            const r = readings[0];
            meter(limits, isGemini ? 'Gemini' : 'Claude/GPT', 1 - r.remaining, r.resetAt, null, r.observedAt || observedAt);
          }
        }
        if (rawEntries.length > 0) {
          const rawBox = el('details', 'account-details-raw');
          rawBox.appendChild(el('summary', '', tr('Odczyty techniczne per model', 'Technical per-model readings') + ' (' + rawEntries.length + ')'));
          note(rawBox, tr('Modele w tej samej grupie współdzielą ten sam limit i termin resetu.', 'Models in the same group share the same quota pool and reset window.'));
          info(rawBox, rawEntries.map(entry => {
            const usedPct = Math.round((1 - entry.remaining) * 100) + '% ' + tr('zużyte', 'used');
            const resetPart = entry.resetAt != null ? ' · ' + tr('Reset: ', 'Reset: ') + date(entry.resetAt) : '';
            return [entry.label, usedPct + resetPart];
          }));
          limits.appendChild(rawBox);
        }
      }
      for (const [model, until] of Object.entries(a.modelQuotas || {})) if (until > nowMs) note(limits, model + ' · ' + tr('Blokada do: ', 'Unavailable until: ') + date(until));
      if (a.quotaUntil > nowMs) note(limits, tr('Limit konta wyczerpany do: ', 'Account quota exhausted until: ') + date(a.quotaUntil));
    } else {
      const q = a.quota || {};
      note(limits, tr('Ostatnie pomiary dostawcy; widok nie wykonuje dodatkowych zapytań do jego API.', 'Last provider measurements; opening this view does not query the provider.'));
      if (q.unifiedStatusSeenAt) note(limits, tr('Ostatnie potwierdzenie stanu: ', 'Last status confirmation: ') + date(q.unifiedStatusSeenAt));
      let rows = 0;
      for (const [label, ratio, reset] of [
        [tr('Okno 5 godzin', '5-hour window'), q.unified5h, q.unified5hReset],
        [tr('Okno tygodniowe', 'Weekly window'), q.unified7d, q.unified7dReset],
        ...scopedWeeklyRows(q).map(r => [r.label, r.utilization, r.resetAt]),
        [tr('Tokeny API', 'API tokens'), q.tokensLimit > 0 && q.tokensRemaining != null ? 1 - q.tokensRemaining / q.tokensLimit : null, q.resetsAt],
        [tr('Zapytania API', 'API requests'), q.requestsLimit > 0 && q.requestsRemaining != null ? 1 - q.requestsRemaining / q.requestsLimit : null, q.resetsAt],
      ]) if (ratio != null) { meter(limits, label, ratio, reset); rows++; }
      if (!rows) note(limits, tr('Brak pomiaru limitów od dostawcy. Dane pojawią się po ich odczytaniu lub zaobserwowaniu ruchu.', 'No provider quota measurement. Data appears after a successful quota reading or observed traffic.'));
      if (q.spend?.limitMinor > 0) meter(limits, tr('Budżet dodatkowego użycia', 'Additional usage budget'), (q.spend.usedMinor || 0) / q.spend.limitMinor, null);
      if (q.backend?.text) note(limits, (q.backend.label || tr('Saldo', 'Balance')) + ': ' + q.backend.text);
    }
    const agyAccountEvents = agy ? getAgyEvents().filter(e => e.accountId === a.id) : [];
    const consumersSection = section(left, tr('Kto zużywa to konto', 'Who uses this account'));
    const liveBox = el('div', 'account-details-live-box');
    let liveItems = 0;
    let hasLeases = false;
    if (agy) {
      const qEntry = (typeof getAgyQueue === 'function' ? getAgyQueue() : []).find(q => q && q.accountId === a.id);
      if (qEntry && (qEntry.active > 0 || qEntry.queued > 0) && Array.isArray(qEntry.clients) && qEntry.clients.length) {
        const parts = [];
        if (qEntry.active > 0) parts.push(tr('W toku', 'In flight') + ' (' + qEntry.active + ')');
        if (qEntry.queued > 0) parts.push(tr('Kolejka', 'Queued') + ' (' + qEntry.queued + ')');
        liveBox.appendChild(el('span', 'account-details-tag live', parts.join(', ') + ': ' + qEntry.clients.join(', ')));
        liveItems++;
      }
      const leases = Array.isArray(a.activeLeases) && a.activeLeases.length
        ? a.activeLeases
        : (Array.isArray(a.usedBy) ? a.usedBy.map(c => ({ client: c, at: null })) : []);
      for (const lease of leases) {
        const parts = ['agylb lease', lease.client || '—'];
        const hostIp = hostIpLabel(lease.host, lease.ip);
        if (hostIp) parts.push(hostIp);
        const proc = processLabel(lease.processName, lease.pid);
        const uaShort = shortAgent(lease.userAgent);
        if (proc) parts.push(proc);
        else if (uaShort) parts.push(uaShort);
        if (lease.at) parts.push(formatAgo(lease.at));
        liveBox.appendChild(el('span', 'account-details-tag live', parts.join(' · ')));
        liveItems++;
        hasLeases = true;
      }
    }
    if (liveItems > 0) consumersSection.appendChild(liveBox);

    const consumerRows = [];
    const burnMap = a.burnRate && typeof a.burnRate === 'object' ? a.burnRate : {};
    const accountFilterKey = a.name || a.email || a.id;
    if (agy) {
      const byClient = stats.byClient && typeof stats.byClient === 'object' ? stats.byClient : null;
      if (byClient && Object.keys(byClient).length) {
        for (const [name, c] of Object.entries(byClient)) {
          if (!c || typeof c !== 'object') continue;
          const inTok = Number(c.inputTokens) || 0;
          const outTok = Number(c.outputTokens) || 0;
          consumerRows.push({
            name,
            requests: Number(c.requests) || 0,
            tokens: inTok + outTok,
            lastAt: stamp(c.lastAt),
            ip: c.lastIp || null,
            host: c.host || null,
            processName: c.processName || null,
            pid: Number.isInteger(c.pid) ? c.pid : null,
            ua: shortAgent(c.userAgent),
            source: sourceLabel(c.source),
            sources: c.sources && typeof c.sources === 'object' ? c.sources : null,
            burn: burnMap[name] || null,
          });
        }
      } else if (agyAccountEvents.length) {
        const byName = new Map();
        for (const ev of agyAccountEvents) {
          const name = ev.client || '—';
          const prev = byName.get(name) || { name, requests: 0, tokens: 0, lastAt: null, ip: null, host: null, processName: null, pid: null, ua: null, source: null, sources: null, burn: burnMap[name] || null };
          prev.requests += 1;
          prev.tokens += (Number(ev.inputTokens) || 0) + (Number(ev.outputTokens) || 0);
          const evTs = stamp(ev.at);
          if (evTs !== null && (prev.lastAt === null || evTs >= prev.lastAt)) {
            prev.lastAt = evTs;
            if (ev.ip) prev.ip = ev.ip;
            if (ev.host) prev.host = ev.host;
            if (ev.processName) prev.processName = ev.processName;
            if (Number.isInteger(ev.pid)) prev.pid = ev.pid;
            const uaShort = shortAgent(ev.userAgent);
            if (uaShort) prev.ua = uaShort;
            const srcLbl = sourceLabel(ev.source);
            if (srcLbl) prev.source = srcLbl;
          }
          byName.set(name, prev);
        }
        consumerRows.push(...byName.values());
      }
    } else if (u.byClient && typeof u.byClient === 'object') {
      for (const [name, c] of Object.entries(u.byClient)) {
        if (!c || typeof c !== 'object') continue;
        const tok = Number(c.totalTokens) || ((Number(c.inputTokens) || 0) + (Number(c.outputTokens) || 0) + (Number(c.cacheReadTokens) || 0) + (Number(c.cacheCreationTokens) || 0));
        consumerRows.push({
          name,
          requests: Number(c.requests) || 0,
          tokens: tok,
          lastAt: stamp(c.lastUsed),
          ip: c.lastIp || null,
          host: c.host || null,
          processName: c.processName || null,
          pid: Number.isInteger(c.pid) ? c.pid : null,
          ua: shortAgent(c.userAgent),
          source: null,
          sources: c.sources && typeof c.sources === 'object' ? c.sources : null,
          burn: burnMap[name] || null,
        });
      }
    }

    consumerRows.sort((x, y) => (y.tokens - x.tokens) || (y.requests - x.requests) || ((y.lastAt || 0) - (x.lastAt || 0)));
    if (consumerRows.length) {
      const totalTok = consumerRows.reduce((s, r) => s + r.tokens, 0);
      const totalReq = consumerRows.reduce((s, r) => s + r.requests, 0);
      const listNode = el('div', 'account-details-consumers');
      for (const row of consumerRows.slice(0, 8)) {
        const item = el('div', 'account-details-consumer');
        const share = totalTok > 0 ? (row.tokens / totalTok) : (totalReq > 0 ? (row.requests / totalReq) : 0);
        const pct = Math.round(share * 100);
        const head = el('div', 'account-details-consumer-head');
        head.appendChild(el('span', 'account-details-consumer-name', row.name));
        const statParts = [pct + '%'];
        if (row.tokens > 0) statParts.push(formatNumber(row.tokens) + ' tok');
        statParts.push(formatNumber(row.requests) + ' ' + tr('zap.', 'req'));
        head.appendChild(el('span', 'account-details-consumer-stats', statParts.join(' · ')));
        item.appendChild(head);
        const track = el('div', 'account-details-consumer-track');
        const fill = el('i');
        fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
        track.appendChild(fill);
        item.appendChild(track);
        const metaRow = el('div', 'account-details-consumer-meta');
        const hostIp = hostIpLabel(row.host, row.ip);
        if (hostIp) metaRow.appendChild(el('span', 'account-details-tag', hostIp));
        const proc = processLabel(row.processName, row.pid);
        if (proc) metaRow.appendChild(el('span', 'account-details-tag', proc));
        if (row.ua && (!row.processName || !row.ua.toLowerCase().startsWith(row.processName.toLowerCase()))) {
          metaRow.appendChild(el('span', 'account-details-tag', row.ua));
        }
        if (row.source) metaRow.appendChild(el('span', 'account-details-tag', row.source));
        const burnText = formatBurnRate(row.burn);
        if (burnText) metaRow.appendChild(el('span', 'account-details-tag rate', burnText));
        if (row.lastAt !== null) metaRow.appendChild(el('span', '', formatAgo(row.lastAt)));
        const inspQuery = SYNTHETIC_CLIENT_LABELS.has(row.name) ? '' : row.name;
        const inspBtn = jumpButton(tr('Inspektor ↗', 'Inspector ↗'), { account: accountFilterKey, query: inspQuery });
        if (inspBtn) metaRow.appendChild(inspBtn);
        if (metaRow.children.length) item.appendChild(metaRow);
        if (row.sources) {
          const srcList = Object.values(row.sources)
            .filter(s => s && typeof s === 'object')
            .sort((x, y) => ((Number(y.tokens) || 0) - (Number(x.tokens) || 0)) || ((Number(y.requests) || 0) - (Number(x.requests) || 0)));
          if (srcList.length > 1) {
            const subBox = el('div', 'account-details-subsources');
            for (const sv of srcList.slice(0, 6)) {
              const sRow = el('div', 'account-details-subsource');
              const sLabelParts = [];
              const sHostIp = hostIpLabel(sv.host, sv.ip);
              if (sHostIp) sLabelParts.push(sHostIp);
              const sProc = processLabel(sv.processName, sv.pid);
              const sUa = shortAgent(sv.userAgent);
              if (sProc) sLabelParts.push(sProc);
              else if (sUa) sLabelParts.push(sUa);
              sRow.appendChild(el('span', '', sLabelParts.join(' · ') || '—'));
              const sStatParts = [];
              if ((Number(sv.tokens) || 0) > 0) sStatParts.push(formatNumber(sv.tokens) + ' tok');
              sStatParts.push(formatNumber(sv.requests || 0) + ' ' + tr('zap.', 'req'));
              sRow.appendChild(el('span', '', sStatParts.join(' · ')));
              subBox.appendChild(sRow);
            }
            item.appendChild(subBox);
          }
        }
        listNode.appendChild(item);
      }
      consumersSection.appendChild(listNode);
      if (consumerRows.length > 8) {
        note(consumersSection, '+' + (consumerRows.length - 8) + ' ' + tr('więcej klientów', 'more clients'));
      }
      if (total > 0 && totalTok > 0 && totalTok < total * 0.99) {
        note(consumersSection, tr(
          'Rozbicie obejmuje ' + formatNumber(totalTok) + ' z ' + formatNumber(total) + ' tokenów (wcześniejszy ruch sprzed atrybucji nie miał przypisanego klienta).',
          'Breakdown covers ' + formatNumber(totalTok) + ' of ' + formatNumber(total) + ' tokens (earlier traffic predating attribution has no per-client split).',
        ));
      }
    } else if (liveItems === 0) {
      note(consumersSection, tr(
        'Brak jeszcze rozbicia per klient — pojawi się od kolejnych zapytań przez AgentLB. Ruch spoza AgentLB nie jest tu widoczny.',
        'No per-client breakdown recorded yet — it will populate on new requests through AgentLB. Traffic outside AgentLB is not visible here.',
      ));
    }
    if (agy && hasLeases) {
      note(consumersSection, tr(
        'Dzierżawy agylb łączą się bezpośrednio z Google ze stacji roboczej — AgentLB widzi stację i IP, ale nie zlicza ich pojedynczych tokenów.',
        'agylb leases connect directly from the workstation to Google — AgentLB sees the station and IP, but does not meter individual tokens.',
      ));
    }
    if (!agy && u.bySession && typeof u.bySession === 'object' && Object.keys(u.bySession).length) {
      const sessionEntries = Object.entries(u.bySession)
        .filter(([, s]) => s && typeof s === 'object')
        .sort(([, x], [, y]) => (stamp(y.lastUsed) || 0) - (stamp(x.lastUsed) || 0));
      if (sessionEntries.length) {
        const sessBox = el('details', 'account-details-raw');
        sessBox.appendChild(el('summary', '', tr('Sesje na tym koncie', 'Sessions on this account') + ' (' + sessionEntries.length + ')'));
        info(sessBox, sessionEntries.slice(0, 8).map(([sid, s]) => {
          const title = s.title || s.project || sid.slice(0, 12);
          const parts = [s.client || '—'];
          const hostIp = hostIpLabel(s.host, s.lastIp);
          if (hostIp) parts.push(hostIp);
          const proc = processLabel(s.processName, s.pid);
          if (proc) parts.push(proc);
          if (s.project && s.title) parts.push(s.project);
          parts.push(formatNumber(s.totalTokens || 0) + ' tok');
          return [title, parts.join(' · ')];
        }));
        consumersSection.appendChild(sessBox);
      }
    }

    const tokens = section(left, tr('Struktura zużycia tokenów', 'Token usage breakdown'));
    const tokenRows = [[tr('Wejście', 'Input'), input], [tr('Wyjście', 'Output'), output]];
    if (!agy) tokenRows.push([tr('Odczyt cache', 'Cache reads'), u.totalCacheReadTokens], [tr('Zapis cache', 'Cache writes'), u.totalCacheCreationTokens]);
    info(tokens, tokenRows.map(([label, value]) => [label, formatNumber(value || 0)]));
    note(tokens, tr('Liczniki dotyczą ruchu przez AgentLB, nie całego użycia u dostawcy.', 'Counters cover traffic through AgentLB, not all usage at the provider.'));
    const details = section(right, tr('Informacje o koncie', 'Account information'));
    const credits = telemetryMismatched ? null : telemetryPlan?.data?.credits;
    let formattedCredits = null;
    if (agy && Array.isArray(credits) && credits.length) {
      const valid = [];
      for (const c of credits) {
        if (!c) continue;
        const num = typeof c.amount === 'number'
          ? (Number.isFinite(c.amount) ? c.amount : null)
          : (typeof c.amount === 'string' && c.amount.trim() !== '' && Number.isFinite(Number(c.amount)) ? Number(c.amount) : null);
        if (num === null) continue;
        const formatted = num % 1 === 0 ? num.toLocaleString(getLanguage() === 'pl' ? 'pl-PL' : 'en-GB') : String(num);
        const label = !c.type || c.type === 'GOOGLE_ONE_AI' ? 'AI' : String(c.type).replace(/^GOOGLE_ONE_/, '').replace(/_/g, ' ');
        valid.push({
          type: c.type || 'GOOGLE_ONE_AI',
          label,
          formatted,
          minimum: c.minimum != null && c.minimum !== '' ? String(c.minimum) : null,
        });
      }
      if (valid.length) {
        formattedCredits = valid.map(c => {
          const base = valid.length === 1 && c.type === 'GOOGLE_ONE_AI' ? c.formatted : `${c.label}: ${c.formatted}`;
          return c.minimum ? `${base} (min ${c.minimum})` : base;
        }).join(' · ') + (telemetryPlan.stale ? ' · ' + tr('nieaktualne', 'stale') : '');
      }
    }
    const detailRows = [
      [tr('Dostawca', 'Provider'), provider], [tr('Subskrypcja', 'Subscription'), plan || tr('Nieznana', 'Unknown')],
    ];
    if (formattedCredits) detailRows.push([tr('Kredyty Google AI', 'Google AI Credits'), formattedCredits]);
    detailRows.push(
      [tr('Priorytet', 'Priority'), agy ? '#' + ((a.order || 0) + 1) : a.priority ?? 0],
      [tr('Przypięte', 'Pinned'), agy ? (a.pinned ? tr('Tak', 'Yes') : tr('Nie', 'No')) : null],
      [tr('Ostatnia aktywność', 'Last activity'), date(activity)],
      [tr('Ważność logowania', 'Login validity'), agy ? tr('Zarządzana przez Google', 'Managed by Google') : date(a.expiresAt)],
      [tr('Dodano', 'Added'), date(a.addedAt)],
    );
    info(details, detailRows);
    if (!agy && a.rateLimitedUntil) note(details, tr('Ograniczenie tempa do: ', 'Rate limited until: ') + date(a.rateLimitedUntil));
    if (agy && a.diagnostics) note(details, tr('Diagnostyka: ', 'Diagnostics: ') + a.diagnostics.status + ' · ' + date(a.diagnostics.checkedAt));
    if (agy) {
      const models = section(right, tr('Modele dostępne temu kontu', 'Models available to this account'));
      const catalog = a.modelCatalog;
      if (catalog?.models?.length) {
        const chips = el('div', 'account-details-chips');
        for (const id of catalog.models) chips.appendChild(el('span', 'account-details-chip', id));
        models.appendChild(chips);
      } else if (catalog?.error) {
        note(models, tr('Błąd odczytu katalogu: ', 'Catalog discovery error: ') + catalog.error + (catalog.failedAt != null ? ' · ' + date(catalog.failedAt) : ''));
        note(models, tr('Proxy pomija to konto, dopóki katalog modeli jest pusty. Kliknij Test, aby wymusić odświeżenie.', 'Proxy skips this account while its model catalog is empty. Click Test to force a refresh.'));
      } else note(models, tr('Katalog jeszcze niedostępny.', 'Catalog not available yet.'));
      if (catalog?.updatedAt != null) note(models, tr('Katalog odczytano: ', 'Catalog fetched: ') + date(catalog.updatedAt));
      if (catalog?.stale && catalog?.models?.length) note(models, tr('Ostatnia znana lista — trwa ponawianie odczytu.', 'Last known list — discovery will retry.') + (catalog?.error ? ' (' + catalog.error + ')' : ''));
      if (stats.byModel && typeof stats.byModel === 'object' && Object.keys(stats.byModel).length) {
        const usedModels = section(right, tr('Modele używane przez to konto', 'Models used by this account'));
        const rows = Object.entries(stats.byModel)
          .filter(([, m]) => m && typeof m === 'object')
          .sort(([, x], [, y]) => (((Number(y.inputTokens) || 0) + (Number(y.outputTokens) || 0)) - ((Number(x.inputTokens) || 0) + (Number(x.outputTokens) || 0))) || ((Number(y.requests) || 0) - (Number(x.requests) || 0)));
        info(usedModels, rows.slice(0, 12).map(([id, m]) => {
          const mTok = (Number(m.inputTokens) || 0) + (Number(m.outputTokens) || 0);
          return [id, formatNumber(mTok) + ' tok · ' + formatNumber(m.requests || 0) + ' ' + tr('zap.', 'req')];
        }));
      }
    }
    const events = section(left, tr('Ostatnia aktywność', 'Recent activity'));
    const acctInspBtn = jumpButton(tr('Inspektor ↗', 'Inspector ↗'), { account: accountFilterKey });
    if (acctInspBtn && events.children[0]) events.children[0].appendChild(acctInspBtn);
    const recent = agy ? agyAccountEvents.slice(-8).reverse() : (u.recent || []).slice(0, 8);
    if (!recent.length) note(events, tr('Brak zarejestrowanej historii dla tego konta.', 'No recorded history for this account.'));
    for (const e of recent) {
      const item = el('div', 'account-details-event', e.model || tr('Zapytanie API', 'API request'));
      const parts = [date(e.at || e.timestamp), e.client || '—'];
      const hostIp = hostIpLabel(e.host, e.ip);
      if (hostIp) parts.push(hostIp);
      const proc = processLabel(e.processName, e.pid);
      const uaShort = shortAgent(e.userAgent);
      if (proc) parts.push(proc);
      else if (uaShort) parts.push(uaShort);
      if (!agy && e.project) parts.push(e.project);
      if (agy) {
        const evTok = (Number(e.inputTokens) || 0) + (Number(e.outputTokens) || 0);
        if (evTok > 0) parts.push(formatNumber(evTok) + ' tok');
        const dur = formatDuration(e.durationMs);
        if (dur) parts.push(dur);
        if (e.outcome) parts.push(e.outcome);
      } else {
        parts.push(formatNumber(e.totalTokens || 0) + ' tok');
      }
      item.appendChild(el('small', '', parts.join(' · ')));
      if (agy && e.summary) {
        item.appendChild(el('div', 'account-details-event-summary', e.summary));
      } else if (!agy && e.sessionTitle) {
        item.appendChild(el('div', 'account-details-event-summary', e.sessionTitle));
      }
      events.appendChild(item);
    }
    if (!agy && Object.keys(u.byModel || {}).length) {
      const models = section(right, tr('Modele używane przez to konto', 'Models used by this account'));
      info(models, Object.entries(u.byModel).slice(0, 12).map(([id, usage]) => [id, formatNumber(usage.totalTokens || 0) + ' tok']));
      note(models, tr('Historia ruchu, nie katalog dostępnych modeli.', 'Traffic history, not an available model catalog.'));
    }
    historyButton.hidden = agy;
  }
  function close() {
    if (backdrop.hidden) return;
    backdrop.hidden = true;
    document.body.style.overflow = overflow;
    const target = opener?.isConnected ? opener : [...document.querySelectorAll('[data-details-key]')].find(node =>
      node.dataset.detailsProvider === selection?.provider && node.dataset.detailsKey === String(selection?.key));
    selection = null;
    target?.focus();
  }
  function open(provider, key, trigger) {
    if (backdrop.hidden) { overflow = document.body.style.overflow; opener = trigger || document.activeElement; }
    selection = { provider, key };
    backdrop.hidden = false;
    document.body.style.overflow = 'hidden';
    refresh();
    closeButton.focus();
  }
  closeButton.addEventListener('click', close);
  backdrop.addEventListener('click', event => { if (event.target === backdrop) close(); });
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    if (event.key !== 'Tab') return;
    const nodes = [...dialog.querySelectorAll('button:not([hidden]):not([disabled]), [href], [tabindex="0"]')];
    const first = nodes[0]; const last = nodes[nodes.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  });
  historyButton.addEventListener('click', () => { const a = find(); close(); if (a) openHistory(a); });
  return { open, close, refresh };
}
