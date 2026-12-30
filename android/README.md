# Agent LB Android (v1.9.0 · Android 17 / API 37)

Natywna aplikacja Android (Kotlin + Jetpack Compose + Material 3) do zdalnej obsługi serwerów **Agent LB**.

## Funkcje
- **Wiele serwerów (Multi-Server):** zapisywanie, przełączanie i usuwanie profili serwerów Agent LB; każdy profil i klucz API (`x-api-key`) jest szyfrowany w Android Keystore (`AES-256-GCM`).
- **Samoaktualizacja z GitHub Releases (SHA-256):** automatyczne sprawdzanie wydań `android-v*` na starcie oraz ręczne w zakładce *Serwer → Aktualizacje aplikacji*, pobieranie APK wyłącznie z zaufanych hostów HTTPS GitHuba (z weryfikacją przekierowań), obowiązkowa weryfikacja `.sha256` (constant-time) i uruchomienie instalatora przez `FileProvider`.
- **Widget ekranu głównego (`AgentLbWidgetProvider`):** podgląd aktywnych kont Claude / Codex / AGY, podsumowanie floty **Muse** (`X/Y OK`), wskaźnik pojemności floty 5h/24h z kolorowaniem okien, licznik alertów i szybkie odświeżanie `↻`.
- **Flota (Claude, Codex, Grok & BYOK / MiraiAPI):**
  - filtry dostawców (Wszystkie / Claude / Codex / Grok / BYOK), filtr „Błędy” oraz „Ograniczone”, wyszukiwarka po nazwie, e-mailu, dostawcy i domyślnym modelu,
  - paski limitów 5h/7d oraz **pasek salda tokenów / limitów backendowych** (m.in. **MiraiAPI**, DeepSeek, MWAPI, OpenRouter), etykiety `BYOK` / `Lokalne` / `Ograniczony dostęp`, pojemność floty i podsumowanie prompt-cache 24h, prognoza ETA (`quotaForecast`),
  - **dodawanie i edycja kont API-key / BYOK** z wbudowanymi presetami (**MiraiAPI**, MWAPI, DeepSeek, OpenRouter, Grok, Groq, Cerebras, Ollama, vLLM, LM Studio, własny), mapowaniem modeli (`*`) i opcją lokalnego upstreamu,
  - **kontrola dostępu profili i grupy klientów (Live Client Groups):** dialog dostępu na karcie każdego profilu (Wszystkie vs Tylko wybrane — grupy i urządzenia z wyszukiwarką i filtrami) oraz ekran zarządzania grupami klientów z dwukierunkowym przypisywaniem profili,
  - szybki **Test** respektujący `defaultModel` konta (MiraiAPI, Grok, BYOK), **Testuj flotę**, odświeżanie limitów, rozwijane menu „Więcej ▾” (Inspektor, Włącz/Wyłącz, Na górę, Reset CB) oraz ponowne logowanie OAuth.
- **AGY (Google Gemini):** pull-to-refresh, wyszukiwarka i filtr „Błędy”, logowanie Google OAuth z telefonu (**Zaloguj Google**), diagnostyka Google z kodami HTTP, pełny **Test**, **Sprawdź pulę**, przypinanie, włącz/wyłącz, czyszczenie blokad limitu i zdrowia.
- **Meta Muse (zakładka `Muse`):**
  - numeryczne sortowanie i etykiety `#N`, wskaźnik zajętości mostka (`bridgeBusy` — np. `akta-trans`, `check-all`, `renew`), filtry (Wszystkie / Problemy / Bez GD / Limit),
  - karty kont ze statusem sesji, ważnością tokenu VM (`vmAuthExpiresAt` z obsługą bezciasteczkowych sesji `/api/hatch/token`), podpiętym adresem **Google Drive** (`GD: user@gmail.com`) i akcją **Sprawdź GD**, wykrywaniem przeterminowanej daty resetu oczekującej na potwierdzenie oraz wynikiem ostatniego sprawdzenia limitów (`lastUsageCheck`),
  - **serwerowe auto-odnawianie sesji OTP**: przycisk **Odnów wygasłe (N)** w nagłówku oraz **Odnów sesję** na karcie konta, zmiana **Regionu / VPN** (`direct`, `ca-*`, `us-*`) na istniejących kontach oraz uporządkowane menu **Więcej ▾**,
  - pełne zarządzanie z telefonu: **API OAuth (Muse Code)**, **Kopiuj login** / **Kopiuj hasło** (`EXTRA_IS_SENSITIVE`), **Import sesji**, **Sprawdź** / **Zatwierdź Drive** / **Sprawdź wszystkie**, **Wyślij** / **Broadcast**, **noVNC** po Tailscale, **Auto-GD**, **Dodaj** / **Zmień nazwę** / **Usuń**.
- **Inspektor na żywo (Logi):** podgląd żądań i prób failover (`GET /api/inspector/requests`) z filtrami (Wszystkie / Błędy / Failover / Claude / Codex / Grok / BYOK / AGY / Muse), filtrem po koncie (w tym Muse), banerem aktywnych alertów `AlertEngine` oraz rozwijanym łańcuchem prób.
- **Czat testowy:** zapytania testowe dla Claude, Codex (z wyborem poziomu rozumowania), Grok (w tym konta z presetem `grok`), BYOK (z uwzględnieniem `defaultModel` konta np. MiraiAPI), AGY Gemini oraz **Muse** (auto lub konkretne konto, w tym OAuth-only).
- **Alerty w tle + 1-tap akcje, Użytkownicy, Grupy klientów, 1Password Vault i Agent na telefonie:** `WorkManager` co 15 min monitoruje błędy całej floty oraz `AlertEngine`, wysyła deduplikowane powiadomienia z akcjami 1-tap i aktualizuje widget; pełne zarządzanie użytkownikami RBAC, grupami klientów, skanowanie 1Password, konfiguracja zdalnego agenta w Termux, eksport raportów CSV/JSON, sterowanie `drain` i restart serwera.

## Budowanie i wydawanie `.apk`

### Opcja 1: GitHub Actions (bez lokalnego SDK)
- Workflow **Actions → Build Android APK** (`.github/workflows/android-apk.yml`) buduje automatycznie:
  - **`agent-lb-android-debug`** (`app-debug.apk` + `SHA-256`) — zawsze.
  - **`agent-lb-android-release`** (`app-release.apk` + `SHA-256`) — automatycznie, gdy skonfigurujesz sekrety keystore (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`).
- Workflow **Actions → Release Android APK** (`.github/workflows/android-release.yml`) uruchamia się po wypchnięciu tagu `android-v*` (np. `git tag android-v1.9.0 && git push origin android-v1.9.0`), weryfikuje `.sha256` i publikuje GitHub Release wykrywany przez samoaktualizację w aplikacji.

### Opcja 2: Lokalnie (Android Studio / Gradle 9.3.1 + JDK 21 + Android SDK 37.0)
```bash
cd android
gradle testDebugUnitTest assembleDebug
```
