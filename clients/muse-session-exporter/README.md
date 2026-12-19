# AgentLB Muse Session Bridge (Chrome / Edge MV3 v2.0)

Lekki mostek Chrome/Edge do bezproblemowej pracy z kontami **Meta Muse** z poziomu dashboardu `AgentLB` (`https://agentlb.gotova.pl` lub LAN/Tailscale):
- **Zero wpisywania adresu ani klucza admina**, gdy masz otwarty zalogowany panel AgentLB w przeglądarce.
- **Zapisz z przeglądarki** (1 klik w dashboardzie lub w popupie wtyczki) — zapisuje sesję `muse.ai` bez noVNC.
- **Otwórz w karcie** (1 klik w dashboardzie lub w popupie wtyczki, tylko admin) — pobiera zapisaną sesję wybranego konta z AgentLB, podmienia cookies `muse.ai` w bieżącym profilu przeglądarki i otwiera zwykłą kartę `https://muse.ai`.

## Bezpieczeństwo
- Odczytuje i zapisuje **wyłącznie** cookies domen `muse.ai`, `auth.meta.com` i `meta.ai`.
- Mostek aktywuje się wyłącznie na autoryzowanej stronie dashboardu AgentLB (`https://agentlb.gotova.pl` oraz lokalne/Tailscale adresy zawierające panel AgentLB).
- Eksport sesji z AgentLB wymaga roli **administratora** (`POST /api/muse/accounts/:name/export-session`, `403` dla operatorów, viewerów i kluczy stacji).

## Instalacja / aktualizacja (Chrome / Edge / Brave)
1. Pobierz folder `clients/muse-session-exporter` z serwera (np. PowerShell: `scp -r tomaasz@100.87.39.48:agent-lb/clients/muse-session-exporter $HOME`).
2. Otwórz `chrome://extensions` (lub `edge://extensions`) i włącz **Tryb programisty** (*Developer mode*).
3. Przy pierwszej instalacji kliknij **Załaduj rozpakowane** (*Load unpacked*) i wskaż folder `muse-session-exporter`; przy aktualizacji kliknij ikonę odświeżenia (`↻`) przy wtyczce.
4. Odśwież kartę `https://agentlb.gotova.pl` — na kartach kont Muse pojawią się przyciski **Zapisz z przeglądarki** oraz **Otwórz w karcie**.
