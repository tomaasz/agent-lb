# Agent LB Android (v1.3.0 · Android 17 / API 37)

Natywna aplikacja Android (Kotlin + Jetpack Compose + Material 3) do zdalnej obsługi serwerów **Agent LB**.

## Funkcje
- **Wiele serwerów (Multi-Server):** zapisywanie, przełączanie i usuwanie profili serwerów Agent LB; każdy profil i klucz API (`x-api-key`) jest szyfrowany w Android Keystore (`AES-256-GCM`), z automatyczną migracją konfiguracji v1.0.
- **Samoaktualizacja z GitHub Releases (SHA-256):** automatyczne sprawdzanie nowych wydań `android-v*` na starcie oraz ręczne w zakładce *Serwer → Aktualizacje aplikacji*, pobieranie APK wyłącznie z zaufanych hostów HTTPS GitHuba (z weryfikacją każdego przekierowania), obowiązkowa weryfikacja sumy kontrolnej `.sha256` (constant-time) i uruchomienie systemowego instalatora Androida przez `FileProvider`.
- **Widget ekranu głównego (`AgentLbWidgetProvider`):** podgląd aktywnych kont Claude / Codex / AGY, licznik alertów, przycisk szybkiego odświeżania `↻` i otwarcie aplikacji jednym dotknięciem.
- **Flota (Claude & Codex):** pull-to-refresh, wyszukiwarka i filtr „Błędy”, paski limitów 5h/7d oraz prognoza wyczerpania ETA (`quotaForecast`), pojedynczy **Test**, **Testuj flotę**, odświeżanie limitów, włącz/wyłącz, „Na górę” (priorytet 0), **Reset CB**, ponowne logowanie OAuth.
- **Inspektor na żywo (Logi):** podgląd żądań i prób failover (`GET /api/inspector/requests`) z szybkimi filtrami (Wszystkie / Błędy / Failover / Claude / Codex / AGY), banerem aktywnych alertów `AlertEngine` oraz rozwijanym łańcuchem prób.
- **AGY (Google Gemini):** pull-to-refresh, wyszukiwarka i filtr „Błędy”, logowanie kont Google OAuth z telefonu (**Zaloguj Google**), szczegółowe etapy diagnostyki Google z kodami HTTP, pełny **Test** (`check` + `subscription` + `test`), **Sprawdź pulę**, przypinanie, włącz/wyłącz, czyszczenie blokad limitu i zdrowia.
- **Czat testowy:** zapytania testowe dla Claude, Codex i AGY (z opcjonalnym wyborem konta i modelu).
- **Alerty w tle, billing i serwer:** `WorkManager` co 15 min monitoruje błędy `401/403`, wygasające tokeny, limity oraz serwerowy `AlertEngine` (`GET /api/alerts` w tym budżety USD), wysyła deduplikowane powiadomienia i aktualizuje widget; eksport/udostępnianie raportów CSV/JSON, podgląd statusu szyfrowania AES-256-GCM, sterowanie trybem `drain` oraz potwierdzony restart serwera.

## Budowanie i wydawanie `.apk`

### Opcja 1: GitHub Actions (Node 24, bez lokalnego SDK)
- Workflow **Actions → Build Android APK** (`.github/workflows/android-apk.yml`) buduje automatycznie:
  - **`agent-lb-android-debug`** (`app-debug.apk` + `SHA-256`) — zawsze.
  - **`agent-lb-android-release`** (`app-release.apk` + `SHA-256`) — automatycznie, gdy w *Repository Secrets* skonfigurujesz `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` oraz `ANDROID_KEY_PASSWORD`.
- Workflow **Actions → Release Android APK** (`.github/workflows/android-release.yml`) uruchamia się automatycznie po wypchnięciu tagu `android-v*` (np. `git tag android-v1.3.0 && git push origin android-v1.3.0`), weryfikuje sumę kontrolną SHA-256 i publikuje GitHub Release wykrywany przez samoaktualizację w aplikacji.

### Opcja 2: Lokalnie (Android Studio / Gradle 9.3.1 + JDK 21 + Android SDK 37.0)
```bash
cd android
gradle testDebugUnitTest assembleDebug
```
