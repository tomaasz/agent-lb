# AgentLB Muse Session Exporter (Chrome / Edge MV3)

Lekkie, bez-zależnościowe rozszerzenie Chrome/Edge do **15-sekundowego** importu sesji z własnej przeglądarki do `AgentLB` (bez problemów z Google OAuth w noVNC).

## Bezpieczeństwo
- Odczytuje **wyłącznie** cookies z domen `muse.ai`, `auth.meta.com` i `meta.ai` (w tym `httpOnly` `hatch_sess` / `hatch_vml`).
- Brak skryptów w tle, brak telemetrii, brak zewnętrznych serwerów — wysyła wyłącznie na Twój prywatny adres AgentLB (Tailscale/LAN), gdzie sesja jest natychmiast szyfrowana `AES-256-GCM`.

## Instalacja (Chrome / Edge / Brave)
1. Otwórz `chrome://extensions` (lub `edge://extensions`) i włącz **Tryb programisty** (*Developer mode*).
2. Kliknij **Załaduj rozpakowane** (*Load unpacked*) i wskaż katalog `clients/muse-session-exporter`.
3. Zaloguj się normalnie na `https://muse.ai` (w osobnym profilu przeglądarki per konto Muse) i podłącz Google Drive.
4. Kliknij ikonę rozszerzenia:
   - **Kopiuj JSON** → wklej w dashboardzie AgentLB przy koncie `muse-N` przyciskiem **Import sesji**, ALBO
   - wpisz adres AgentLB (`http://100.87.39.48:3456`), klucz admina i nazwę konta (`muse-N`) i kliknij **Wyślij do AgentLB**.
