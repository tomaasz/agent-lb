import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseResetTimestampIso,
  parseUsageSection,
  parseTokenLimitFromText,
  detectApprovalPrompt,
  extractLatestReply,
  parseConnectedApps,
  detectDriveAuthErrorText,
} from '../docker/muse-bridge/ui-parser.js';

describe('Muse UI parser & approval safety evaluator', () => {
  const fixedNow = Date.parse('2026-12-17T12:00:00.000Z');

  it('keeps past weekly banner resets in the observed calendar year', () => {
    const probe = parseTokenLimitFromText('You have reached your limit for Muse. Weekly limit resets on Dec 23 at 10:00 AM.', {
      nowMs: Date.parse('2026-12-27T12:00:00Z'),
    });
    assert.equal(probe.tokenLimitResetAt, '2026-12-23T10:00:00.000Z');
  });

  it('does not use the additional token bar or its text as the weekly limit', () => {
    const text = 'Free plan Weekly limit resets on Dec 23 Additional tokens 0% used';
    const additional = { label: 'Additional tokens', now: '0' };
    const partial = parseUsageSection(text, [additional, { label: 'Free plan', now: null }]);
    assert.equal(partial.weeklyUsedPct, null);
    assert.equal(partial.additionalUsedPct, 0);
    assert.equal(parseUsageSection(text, [additional, { label: 'Free plan', now: '100' }]).weeklyUsedPct, 100);
    assert.equal(parseUsageSection('Free plan Weekly limit resets on Dec 23 0% used', []).weeklyUsedPct, 0);
  });

  it('parses reset timestamps from ISO, relative durations, calendar dates, and clock times', () => {
    assert.equal(
      parseResetTimestampIso('Limit resets at 2026-12-23T18:30:00Z', fixedNow),
      '2026-12-23T18:30:00.000Z',
    );
    assert.equal(
      parseResetTimestampIso('You reached your usage limit. Try again in 2 hours 30 minutes.', fixedNow),
      '2026-12-17T14:30:00.000Z',
    );
    assert.equal(
      parseResetTimestampIso('Try again in 45 minutes', fixedNow),
      '2026-12-17T12:45:00.000Z',
    );
    assert.equal(
      parseResetTimestampIso('Weekly limit resets on Dec 23 at 3:30 PM', fixedNow),
      '2026-12-23T15:30:00.000Z',
    );
    // Past date without explicit year rolls forward to next year
    assert.equal(
      parseResetTimestampIso('Weekly limit resets on Jan 5', fixedNow),
      '2027-01-05T00:00:00.000Z',
    );
    // Clock time earlier today rolls to tomorrow
    assert.equal(
      parseResetTimestampIso('Please try again at 09:15', fixedNow),
      '2026-12-18T09:15:00.000Z',
    );
  });

  it('detects token limit banners with resetAt/reason while ignoring benign Settings usage < 100%', () => {
    const hit = parseTokenLimitFromText(
      'You have reached your limit for Muse. Weekly limit resets on Dec 24 at 10:00 AM.',
      { nowMs: fixedNow },
    );
    assert.equal(hit.tokenLimited, true);
    assert.equal(hit.tokenLimitResetAt, '2026-12-24T10:00:00.000Z');
    assert.match(hit.tokenLimitReason, /reached your limit/i);

    const benign = parseTokenLimitFromText(
      'General Usage Free plan Weekly limit resets on Dec 23 13% used Additional tokens Never expires 0% used',
      { nowMs: fixedNow },
    );
    assert.equal(benign.tokenLimited, false);
    assert.equal(benign.tokenLimitResetAt, null);
  });

  it('allows auto-approval ONLY for safe routine Google Drive prompts matching exchangeDir when opted in', () => {
    const safePrompt = 'Google Drive connector wants to read and update files in folder _akta_trans_exchange_muse-4/inbox/';
    const allowed = detectApprovalPrompt({
      visibleButtons: [{ index: 0, text: 'Allow', contextText: safePrompt }],
      exchangeDir: '_akta_trans_exchange_muse-4',
      autoApproveDriveTools: true,
    });
    assert.equal(allowed.awaitingApproval, true);
    assert.equal(allowed.approvalType, 'ui');
    assert.equal(allowed.safeToAutoApprove, true);
    assert.equal(allowed.buttonText, 'Allow');

    // Opt-in disabled -> MUST NOT auto-approve
    const optOut = detectApprovalPrompt({
      visibleButtons: [{ index: 0, text: 'Allow', contextText: safePrompt }],
      exchangeDir: '_akta_trans_exchange_muse-4',
      autoApproveDriveTools: false,
    });
    assert.equal(optOut.awaitingApproval, true);
    assert.equal(optOut.safeToAutoApprove, false);
  });

  it('NEVER auto-approves OAuth, destructive actions, cross-folder access, payments, or MFA even with autoApproveDriveTools=true', () => {
    const dangerousCases = [
      'Sign in with Google OAuth to connect Google Drive to your account',
      'Google Drive connector wants to permanently delete files in _akta_trans_exchange_muse-4',
      'Google Drive connector wants to remove folder _akta_trans_exchange_muse-4/done',
      'Google Drive connector wants to read files in _akta_trans_exchange_muse-1/inbox', // cross-folder!
      'Wallet payment confirmation: approve purchase of $20 upgrade plan',
      'Verify your identity with two-factor 2FA passcode to continue',
      'Allow Muse to send email and share with anyone publicly from Google Drive',
    ];
    for (const ctx of dangerousCases) {
      const res = detectApprovalPrompt({
        visibleButtons: [{ index: 0, text: 'Allow', contextText: ctx }],
        exchangeDir: '_akta_trans_exchange_muse-4',
        autoApproveDriveTools: true,
      });
      assert.equal(res.awaitingApproval, true, `expected awaitingApproval for: ${ctx}`);
      assert.equal(res.safeToAutoApprove, false, `MUST NOT auto-approve: ${ctx}`);
    }
  });

  it('detects chat_text confirmation prompts and never auto-approves them', () => {
    const en = detectApprovalPrompt({
      latestReply: 'I prepared the transcription results. Would you like me to proceed and upload them to outbox/?',
      exchangeDir: '_akta_trans_exchange_muse-4',
      autoApproveDriveTools: true,
    });
    assert.equal(en.awaitingApproval, true);
    assert.equal(en.approvalType, 'chat_text');
    assert.equal(en.safeToAutoApprove, false);
    assert.match(en.approvalPrompt, /would you like me to proceed/i);

    const pl = detectApprovalPrompt({
      latestReply: 'Znalazłem 2 paczki w inbox/. Czy mam kontynuować przetwarzanie?',
      exchangeDir: '_akta_trans_exchange_muse-4',
      autoApproveDriveTools: true,
    });
    assert.equal(pl.awaitingApproval, true);
    assert.equal(pl.approvalType, 'chat_text');
    assert.equal(pl.safeToAutoApprove, false);
  });

  it('extracts newly rendered reply text after prompt and strips UI chrome', () => {
    const before = 'Chats Yesterday Hello';
    const prompt = 'Sprawdź inbox/ i przerób nowe paczki.';
    const after = `${before} ${prompt} Znalazłem 1 nową paczkę batch_muse-4_001.json i rozpoczynam przetwarzanie. Message Muse is working`;
    const reply = extractLatestReply(before, after, prompt);
    assert.equal(reply, 'Znalazłem 1 nową paczkę batch_muse-4_001.json i rozpoczynam przetwarzanie.');
  });

  it('NEVER returns the tail of a long (>800 char) multiline prompt or old Dec 14 history as lastReply', () => {
    const oldDec14 = 'Invite Dec 14, 1:32 AM Assistant message: Ważne: wyczerpał się limit tokenów na ten okres, więc wszystkie moje cykliczne zadania przestały się wykonywać.';
    const longPrompt = [
      'Sprawdź w Google Drive folder `_akta_trans_exchange_muse-4` i przeczytaj `INSTRUCTIONS.md`.',
      'Następnie sprawdź `inbox/` i przerób dostępne paczki JSON krok po kroku zgodnie ze schematem.',
      'Przenieś plik z `inbox/` do `in_progress/`, a po ukończeniu przenieś paczkę (`in_progress/` -> `done/`) oraz zapisywanie wyników w `outbox/` w ramach `_akta_trans_exchange_muse-4`.',
      'Dla zadań bez `requires_image: true` (np. `judge_fidelity`, `illegible_suggestions`) pracuj wyłącznie na metadanych i tekście źródłowym, bez zgadywania brakujących nazwisk czy miejscowości.',
      'Zachowaj ścisłą zgodność ze słownikami `reference/surnames.txt` i `reference/places.txt` oraz raportuj postęp krótko po zakończeniu każdej paczki w formacie JSON.',
    ].join('\n');
    assert.ok(longPrompt.length > 600);

    // Case 1: Only our long prompt bubble is rendered so far (no assistant reply yet) -> MUST be null!
    const afterPromptOnly = `${oldDec14} User message: ${longPrompt}`;
    assert.equal(extractLatestReply(oldDec14, afterPromptOnly, longPrompt), null);

    // Case 2: Assistant actually replied -> returns ONLY the new assistant reply (never old Dec 14, never prompt tail!)
    const afterWithReply = `${oldDec14} User message: ${longPrompt} Assistant message: Znalazłem 2 paczki w inbox/ i zaczynam od batch_muse-4_001.`;
    assert.equal(
      extractLatestReply(oldDec14, afterWithReply, longPrompt),
      'Znalazłem 2 paczki w inbox/ i zaczynam od batch_muse-4_001.',
    );

    // Case 3: Virtualized chat log trimmed from top (oldDec14 prefix trimmed) -> still returns ONLY new reply
    const trimmedAfter = `${oldDec14.slice(-90)} User message: ${longPrompt} Assistant message: Gotowe, paczka zapisana w outbox/.`;
    assert.equal(
      extractLatestReply(oldDec14, trimmedAfter, longPrompt),
      'Gotowe, paczka zapisana w outbox/.',
    );

    // Case 4: Short genuine reply ("OK") mentioned in prompt is NOT filtered as self-echo
    const shortPrompt = 'Krótki test łączności — odpowiedz proszę jednym słowem: OK';
    const shortAfter = `${oldDec14} You:${shortPrompt}OK`;
    assert.equal(extractLatestReply(oldDec14, shortAfter, shortPrompt), 'OK');
  });

  it('auto-approves real Meta Muse Approvals-tab Google Drive Update file (Remove parent folders) card for own exchangeDir', () => {
    const realCard = [
      'Muse Needs approval Needs review Allow Muse to manage sharing permissions, move files, or manage access requests and file approvals in Google Drive?',
      'Muse wants to move a Google Drive file to a different folder in _akta_trans_exchange_muse-4.',
      'Action Update file File batch_muse-4_extract_entries_20261217.json',
      'Path Mój dysk / Genealogy / _akta_trans_exchange_muse-4 / inbox / batch_muse-4_extract_entries_20261217.json',
      'Add parent folders 1fZeZThQqOSP Remove parent folders 1IYcufaGKSHw',
    ].join(' ');
    const res = detectApprovalPrompt({
      visibleButtons: [{ index: 100, text: 'Allow', contextText: realCard }],
      exchangeDir: '_akta_trans_exchange_muse-4',
      autoApproveDriveTools: true,
    });
    assert.equal(res.awaitingApproval, true);
    assert.equal(res.approvalType, 'ui');
    assert.equal(res.safeToAutoApprove, true);

    // Same card targeting a DIFFERENT worker's exchangeDir MUST still be rejected!
    const cross = detectApprovalPrompt({
      visibleButtons: [{ index: 100, text: 'Allow', contextText: realCard }],
      exchangeDir: '_akta_trans_exchange_muse-5',
      autoApproveDriveTools: true,
    });
    assert.equal(cross.awaitingApproval, true);
    assert.equal(cross.safeToAutoApprove, false);
  });

  it('supports Polish Muse UI dates (24 gru), Dysk Google approvals (Zezwól), and rejects Polish dangerous prompts', () => {
    const nowMs = Date.parse('2026-12-17T12:00:00.000Z');
    assert.equal(
      parseResetTimestampIso('Limit tygodniowy zostanie zresetowany w dniu 24 gru', nowMs),
      '2026-12-24T00:00:00.000Z',
    );
    const benignPl = parseTokenLimitFromText(
      'Użycie Plan bezpłatny Limit tygodniowy zostanie zresetowany w dniu 24 gru Wykorzystano 6%',
      { nowMs },
    );
    assert.equal(benignPl.tokenLimited, false);

    const safePl = detectApprovalPrompt({
      visibleButtons: [{
        index: 100,
        text: 'Zezwól',
        contextText: 'Dysk Google: Zaktualizuj plik batch_muse-7_001.json w folderze _akta_trans_exchange_muse-7/inbox',
      }],
      exchangeDir: '_akta_trans_exchange_muse-7',
      autoApproveDriveTools: true,
    });
    assert.equal(safePl.awaitingApproval, true);
    assert.equal(safePl.safeToAutoApprove, true);

    const dangerPl = detectApprovalPrompt({
      visibleButtons: [{
        index: 101,
        text: 'Zezwól',
        contextText: 'Dysk Google: Usuń trwale plik w _akta_trans_exchange_muse-7',
      }],
      exchangeDir: '_akta_trans_exchange_muse-7',
      autoApproveDriveTools: true,
    });
    assert.equal(dangerPl.awaitingApproval, true);
    assert.equal(dangerPl.safeToAutoApprove, false);
  });

  it('auto-approves real Polish Muse Drive verification card ("na Dysku Google" + "Zezwól")', () => {
    const plCard = [
      'Muse Wymagane zatwierdzenie Wymagana weryfikacja',
      'Zezwolić Muse na zarządzaj uprawnieniami do udostępniania, przenoś pliki lub zarządzaj prośbami o dostęp i zatwierdzeniami plików na Dysku Google?',
      'Muse chce ponowić przeniesienie manifestów i plików w folderach Dysku Google, ponieważ poprzednia zgoda dotarła za późno i operacja się nie wykonała.',
      'Action Update file File batch_muse-7_extract_entries_20261217_211503_79_419_1829_1860_Kancela.json',
      'Path Mój dysk / Genealogy / _akta_trans_exchange_muse-7 / inbox',
    ].join(' ');
    const res = detectApprovalPrompt({
      visibleButtons: [{ index: 100, text: 'Zezwól', contextText: plCard }],
      exchangeDir: '_akta_trans_exchange_muse-7',
      autoApproveDriveTools: true,
    });
    assert.equal(res.awaitingApproval, true);
    assert.equal(res.approvalType, 'ui');
    assert.equal(res.safeToAutoApprove, true);

    const cross = detectApprovalPrompt({
      visibleButtons: [{ index: 100, text: 'Zezwól', contextText: plCard }],
      exchangeDir: '_akta_trans_exchange_muse-4',
      autoApproveDriveTools: true,
    });
    assert.equal(cross.awaitingApproval, true);
    assert.equal(cross.safeToAutoApprove, false);
  });

  it('parseConnectedApps detects Google Drive in Connected/Połączone and avoids false positives from Available/Dostępne and negations', () => {
    const enConnected = parseConnectedApps('Connectors Connected Google Drive Manage Notion Disconnect');
    assert.equal(enConnected.googleDriveConnected, true);
    assert.equal(enConnected.connectedApps.includes('Google Drive'), true);

    const plConnected = parseConnectedApps('Łączniki Połączone Dysk Google Zarządzaj Dostępne Gmail Połącz');
    assert.equal(plConnected.googleDriveConnected, true);

    // Tab bar "Connected Available" before panel body + per-row "Connected" badge must still detect connected Google Drive
    const tabBarHeader = parseConnectedApps('Settings Connectors Connected Available Google Drive Manage', { inConnectedTab: true });
    assert.equal(tabBarHeader.googleDriveConnected, true);
    assert.equal(tabBarHeader.connectedApps.includes('Google Drive'), true);

    const rowBadge = parseConnectedApps('Connectors Connected Google Drive Connected Manage', { inConnectedTab: true });
    assert.equal(rowBadge.googleDriveConnected, true);

    // Unconnected Google Drive listed under Available MUST NOT report connected!
    const availableOnly = parseConnectedApps('Connectors Connected Notion Manage Available Google Drive Connect');
    assert.equal(availableOnly.googleDriveConnected, false);

    const availableNoConnectedHeader = parseConnectedApps('Connectors Available Google Drive Connect');
    assert.equal(availableNoConnectedHeader.googleDriveConnected, false);

    const availableCrossRowInline = parseConnectedApps(
      'Connectors Connected Notion Manage Available Google Drive View Gmail Manage',
      { allowInlineStatus: true },
    );
    assert.equal(availableCrossRowInline.googleDriveConnected, false);

    const negatedInline = parseConnectedApps('Integrations Google Drive is not connected', { allowInlineStatus: true });
    assert.equal(negatedInline.googleDriveConnected, false);

    const plAvailableOnly = parseConnectedApps('Łączniki Połączone Dostępne Dysk Google Połącz');
    assert.equal(plAvailableOnly.googleDriveConnected, false);

    // Inline status mode (no separate Connected sub-tab)
    const inlineConnected = parseConnectedApps('Integrations Google Drive Manage / Disconnect Gmail Connect', { allowInlineStatus: true });
    assert.equal(inlineConnected.googleDriveConnected, true);

    const inlineDisconnected = parseConnectedApps('Integrations Google Drive Connect Notion Disconnect', { allowInlineStatus: true });
    assert.equal(inlineDisconnected.googleDriveConnected, false);

    // Real Muse Polish & English revoked Google Drive state ("Wymagane zalogowanie" / "Sign in required" / "Needs you to log in")
    const plRelogin = parseConnectedApps('Łączniki Połączone Dysk Google Wymagane zalogowanie Wyświetl', { inConnectedTab: true });
    assert.equal(plRelogin.googleDriveConnected, false);
    assert.equal(plRelogin.googleDriveNeedsRelogin, true);
    assert.equal(plRelogin.connectedApps.includes('Dysk Google'), false);

    const enRelogin = parseConnectedApps('Connectors Connected Google Drive Sign in required View', { inConnectedTab: true });
    assert.equal(enRelogin.googleDriveConnected, false);
    assert.equal(enRelogin.googleDriveNeedsRelogin, true);

    const enNeedsLogin = parseConnectedApps('Connectors Connected Google Drive Needs you to log in View OpenTable View', { inConnectedTab: true });
    assert.equal(enNeedsLogin.googleDriveConnected, false);
    assert.equal(enNeedsLogin.googleDriveNeedsRelogin, true);
    assert.deepEqual(enNeedsLogin.connectedApps, ['OpenTable']);
    assert.equal(detectDriveAuthErrorText('Google Drive Needs you to log in'), true);
    assert.equal(detectDriveAuthErrorText('Google Drive needs to sign in'), true);

    assert.equal(
      detectDriveAuthErrorText('Produktywność Dysk Google Wymagane zalogowanie Wyświetl Dane finansowe (Plaid) Połącz'),
      true,
    );
    assert.equal(
      detectDriveAuthErrorText('Nie mam teraz dostępu: status Dysku Google to not_connected, connector is not connected; reconnect required.'),
      true,
    );
    assert.equal(
      detectDriveAuthErrorText('Sprawdziłam Dysk Google — widzę folder Genealogy i 10 plików.'),
      false,
    );
    // Another connector's "Sign in required" must NOT taint Google Drive
    assert.equal(
      detectDriveAuthErrorText('Dysk Google Wyświetl Gmail Wymagane zalogowanie Połącz'),
      false,
    );
    assert.equal(
      detectDriveAuthErrorText('Dysk Google Wyświetl Linear Wymagane zalogowanie Połącz'),
      false,
    );
    // Non-Drive "connector is not connected" or benign "expired" in genealogy prose must NOT trigger false positive
    assert.equal(
      detectDriveAuthErrorText('Gmail connector is not connected; reconnect required.'),
      false,
    );
    assert.equal(
      detectDriveAuthErrorText('Sprawdziłam Dysk Google — pełnomocnictwo wygasło w 2022 r., a plik ma expired records.'),
      false,
    );
    // Real muse-6 Polish auth error phrasing ("rozłączony" + "błąd uwierzytelnienia")
    assert.equal(
      detectDriveAuthErrorText('Nie mogę przetworzyć tych paczek — Dysk Google jest rozłączony (błąd uwierzytelnienia od 15:12).'),
      true,
    );
  });

  it('extractLatestReply never leaks old top-of-chat greeting when beforeText was empty before hydration', () => {
    const prompt = 'Tylko odczyt: sprawdź połączenie z Google Drive i podaj adres e-mail.';
    const oldHistoryOnly = 'Assistant message: Hey James, I’m your personal agent, not just a regular assistant. What would you like to call me?';
    assert.equal(extractLatestReply('', oldHistoryOnly, prompt), null);

    const withPromptAndReply = `${oldHistoryOnly} User message: ${prompt} Assistant message: Połączony z gotovalues@gmail.com.`;
    assert.equal(extractLatestReply('', withPromptAndReply, prompt), 'Połączony z gotovalues@gmail.com.');

    // Short prompt (< 12 chars) must also never leak old greeting when beforeText was empty
    assert.equal(extractLatestReply('', oldHistoryOnly, 'OK'), null);
    // Assistant quoting our prompt inside Assistant message must not truncate the reply
    const quotedReply = `${oldHistoryOnly} User message: Sprawdź Google Drive Assistant message: Wykonałem „Sprawdź Google Drive”: połączony z gotovalues@gmail.com.`;
    assert.equal(
      extractLatestReply('', quotedReply, 'Sprawdź Google Drive'),
      'Wykonałem „Sprawdź Google Drive”: połączony z gotovalues@gmail.com.',
    );

    // Squashed timestamps (`4:13 AMUser message:`) in old history without our prompt must NEVER leak
    const squashedOldHistory = 'Earlier summary.4:13 AMUser message: Stare zadanie z inbox/ Assistant message: Bez zmian.4:46 AMUser message: Kolejne stare zadanie Assistant message: Nadal bez zmian.';
    assert.equal(extractLatestReply('Earlier summary.', squashedOldHistory, prompt), null);

    // Squashed timestamps WITH our prompt extract ONLY the new assistant reply and don't split on lowercase "you:"
    const squashedWithNew = `${squashedOldHistory}5:40 PMUser message: ${prompt} Assistant message: Here is the Drive account for you: gotovalues@gmail.com.5:41 PMUser message: Something later`;
    assert.equal(
      extractLatestReply('Earlier summary.', squashedWithNew, prompt),
      'Here is the Drive account for you: gotovalues@gmail.com.5:41 PM',
    );
  });
});
