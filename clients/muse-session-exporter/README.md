# AgentLB Muse Session Bridge (Chrome / Edge / Vivaldi MV3 v2.2)

Lekki mostek przeglądarkowy do bezproblemowej pracy z kontami **Meta Muse** z poziomu dashboardu `AgentLB` (`https://agentlb.gotova.pl` lub LAN/Tailscale):
- **Zero wpisywania adresu ani klucza admina**, gdy masz otwarty zalogowany panel AgentLB w przeglądarce.
- **Zapisz z przeglądarki** (1 klik w dashboardzie lub w popupie wtyczki) — zapisuje sesję `muse.ai` bez noVNC.
- **Otwórz prywatnie** (1 klik w dashboardzie lub w popupie wtyczki, tylko admin) — otwiera nowe okno prywatne (Incognito, bez cache), czyści cookies `muse.ai` wyłącznie w sklepie Incognito, dla zdrowych kont wstrzykuje sesję, a przy logowaniu automatycznie wstawia e-mail i hasło (wymaga jednorazowego włączenia „Zezwalaj w trybie incognito” w ustawieniach wtyczki). „Zapisz z przeglądarki” automatycznie odczytuje nową sesję także z okna prywatnego.
- **Auto-dodaj (Tmail)** (nowość w v2.1) — wklej 1 lub wiele bloków:
  ```text
  Email: sawera_daher@wapium.com
  Password: ...
  Email Access: https://tmail.pk/login
  ```
  Wtyczka automatycznie:
  1. Nadaje kolejne nazwy (`muse-10`, `muse-11`, …) i tworzy konta w AgentLB (z zaszyfrowanym hasłem, emailem, folderem `_akta_trans_exchange_muse-N` i włączonym `autoApproveDriveTools`).
  2. Czyści cookies `muse.ai` / `auth.meta.com`, otwiera `https://muse.ai`, wpisuje email/hasło, pobiera świeży 6-cyfrowy kod OTP z API `tmailgo.com` i kończy logowanie.
  3. Po zalogowaniu wysyła sesję do AgentLB (`import-session` + weryfikacja) i przechodzi do kolejnego konta z listy.
  4. W razie wykrycia CAPTCHA lub dodatkowej weryfikacji zatrzymuje się w trybie pauzy (`WAIT`), a po ręcznym przejściu tego kroku automatycznie wykrywa zalogowanie i zapisuje sesję.

## Bezpieczeństwo
- Odczytuje i zapisuje **wyłącznie** cookies domen `muse.ai`, `auth.meta.com` i `meta.ai`.
- Pobieranie kodów OTP obsługuje wyłącznie allowlistowane domeny `tmailgo.com` / `tmail.pk`; hasła trzymane są wyłącznie w pamięci na czas aktywnego zadania i czyszczone natychmiast po zakończeniu.
- Mostek aktywuje się wyłącznie na autoryzowanej stronie dashboardu AgentLB (`https://agentlb.gotova.pl` oraz lokalne/Tailscale adresy zawierające panel AgentLB).
- Eksport sesji oraz tworzenie/edycja kont w AgentLB wymaga roli **administratora**.

## Instalacja / aktualizacja (Chrome / Edge / Brave / Vivaldi)
1. Pobierz folder `clients/muse-session-exporter` z serwera (np. PowerShell: `scp -r tomaasz@100.87.39.48:agent-lb/clients/muse-session-exporter $HOME`).
2. Otwórz `chrome://extensions` (lub `edge://extensions` / `vivaldi://extensions`) i włącz **Tryb programisty** (*Developer mode*).
3. Przy pierwszej instalacji kliknij **Załaduj rozpakowane** (*Load unpacked*) i wskaż folder `muse-session-exporter`; przy aktualizacji kliknij ikonę odświeżenia (`↻`) przy wtyczce.
4. Odśwież kartę `https://agentlb.gotova.pl` — otwórz popup wtyczki i przejdź do zakładki **Auto-dodaj (Tmail)**.

## 1-klik auto-aktualizacja na Windows (v2.2, jednorazowa konfiguracja)
Aby aktualizować wtyczkę jednym kliknięciem prosto z popupu lub dashboardu `https://agentlb.gotova.pl` (bez `scp` i bez ręcznego odświeżania):
1. W popupie wtyczki rozwiń **Auto-aktualizacja 1-klik (Native Updater)** i kliknij **Kopiuj 1x instalator**.
2. Wklej skopiowaną komendę w PowerShell (nie wymaga praw administratora — rejestruje Native Messaging Host tylko w `HKCU` dla Chrome/Edge/Brave/Vivaldi i przypina go wyłącznie do ID tej wtyczki).
3. Od tego momentu przycisk **Aktualizuj teraz** sam pobiera zweryfikowaną (SHA-256) paczkę z `https://agentlb.gotova.pl`, podmienia pliki w `%USERPROFILE%\muse-session-exporter` i automatycznie przeładowuje wtyczkę.
