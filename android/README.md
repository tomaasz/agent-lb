# Agent LB Android (v1.7.0 · Android 17 / API 37)

Natywna aplikacja Android (Kotlin + Jetpack Compose + Material 3) do zdalnej obsługi serwerów **Agent LB**.

## Funkcje
- **Wiele serwerów (Multi-Server):** zapisywanie, przełączanie i usuwanie profili serwerów Agent LB; każdy profil i klucz API (`x-api-key`) jest szyfrowany w Android Keystore (`AES-256-GCM`).
- **Samoaktualizacja z GitHub Releases (SHA-256):** automatyczne sprawdzanie wydań `android-v*` na starcie oraz ręczne w zakładce *Serwer → Aktualizacje aplikacji*, pobieranie APK wyłącznie z zaufanych hostów HTTPS GitHuba (z weryfikacją przekierowań), obowiązkowa weryfikacja `.sha256` (constant-time) i uruchomienie instalatora przez `FileProvider`.
- **Widget ekranu głównego (`AgentLbWidgetProvider`):** podgląd aktywnych kont Claude / Codex / AGY, podsumowanie floty **Muse** (`X/Y OK`), wskaźnik pojemności floty 5h/24h z kolorowaniem okien, licznik alertów i szybkie odświeżanie `↻`.
- **Flota (Claude, Codex, Grok & BYOK):** osobne sekcje dostawców, pull-to-refresh, wyszukiwarka i filtr „Błędy”, paski limitów 5h/7d, pojemność floty i podsumowanie prompt-cache 24h, prognoza ETA (`quotaForecast`), pojedynczy **Test**, **Testuj flotę**, odświeżanie limitów, włącz/wyłącz, „Na górę” (priorytet 0), **Reset CB**, ponowne logowanie OAuth.
- **AGY (Google Gemini):** pull-to-refresh, wyszukiwarka i filtr „Błędy”, logowanie Google OAuth z telefonu (**Zaloguj Google**), diagnostyka Google z kodami HTTP, pełny **Test**, **Sprawdź pulę**, przypinanie, włącz/wyłącz, czyszczenie blokad limitu i zdrowia.
- **Meta Muse (zakładka `Muse`):**
  - podsumowanie floty i status regionów wyjściowych (`direct` / opcjonalne proxy `ws-*` / US VPN),
  - karty kont `muse-1..N` ze statusem sesji, powiązanym e-mailem, folderem wymiany Google Drive (`exchangeDir`), statusem połączenia **Google Drive** (`Połączony` / `Brak połączenia`), paskiem wykorzystania limitów tygodniowych i dodatkowych tokenów, czasem ostatniej odpowiedzi (`HH:mm · X min temu`) oraz podglądem `lastReply`,
  - pełne zarządzanie z telefonu: **API OAuth (Muse Code)** z automatycznym parowaniem w przeglądarce telefonu + **Odśwież API**, **Kopiuj login** oraz maskowane **Kopiuj hasło** (`EXTRA_IS_SENSITIVE`, wyłącznie admin), **Ustaw/Zmień hasło**, **Zmień nazwę** (pełne adresy e-mail), **Import sesji** (wklej JSON ze schowka), **Sprawdź** / **Zatwierdź Drive** (`autoApprove`) / **Sprawdź wszystkie**, **Wyślij** (konkretne konto / automatyczny wybór) oraz **Broadcast**, **Logowanie / Odnów (noVNC)** po Tailscale z walidacją adresu CGNAT/LAN, **Wyłącz/Włącz**, przełącznik **Auto-GD** (`autoApproveDriveTools`), edycja **E-mail**, **Zgłoś/Wyczyść limit**, **Dodaj konto** oraz **Usuń** z potwierdzeniem.
- **Inspektor na żywo (Logi):** podgląd żądań i prób failover (`GET /api/inspector/requests`) z filtrami (Wszystkie / Błędy / Failover / Claude / Codex / Grok / BYOK / AGY), banerem aktywnych alertów `AlertEngine` oraz rozwijanym łańcuchem prób.
- **Czat testowy:** zapytania testowe dla Claude, Codex (z wyborem poziomu rozumowania), Grok, BYOK, AGY Gemini oraz **Muse** (auto lub konkretne `muse-N`).
- **Alerty w tle + 1-tap akcje, Użytkownicy, 1Password Vault i Agent na telefonie:** `WorkManager` co 15 min monitoruje błędy Claude/Codex/Grok/BYOK/AGY/**Muse** oraz serwerowy `AlertEngine` (w tym budżety USD i alerty Muse), wysyła deduplikowane powiadomienia z akcjami 1-tap (admin/operator) i aktualizuje widget; pełne zarządzanie użytkownikami, skanowanie 1Password, konfiguracja zdalnego agenta na telefonie, eksport raportów CSV/JSON, sterowanie `drain` i restart serwera.

## Budowanie i wydawanie `.apk`

### Opcja 1: GitHub Actions (bez lokalnego SDK)
- Workflow **Actions → Build Android APK** (`.github/workflows/android-apk.yml`) buduje automatycznie:
  - **`agent-lb-android-debug`** (`app-debug.apk` + `SHA-256`) — zawsze.
  - **`agent-lb-android-release`** (`app-release.apk` + `SHA-256`) — automatycznie, gdy skonfigurujesz sekrety keystore (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`).
- Workflow **Actions → Release Android APK** (`.github/workflows/android-release.yml`) uruchamia się po wypchnięciu tagu `android-v*` (np. `git tag android-v1.7.0 && git push origin android-v1.7.0`), weryfikuje `.sha256` i publikuje GitHub Release wykrywany przez samoaktualizację w aplikacji.

### Opcja 2: Lokalnie (Android Studio / Gradle 9.3.1 + JDK 21 + Android SDK 37.0)
```bash
cd android
gradle testDebugUnitTest assembleDebug
```
