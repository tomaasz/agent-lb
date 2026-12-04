# Changelog

## [Unreleased]

## [2.7.0] - 2026-12-04

### Added
- **Dashboard Enterprise Ops & RBAC UI (Phase 24):** Admin-only storage encryption status in `/api/status`, single-flight `POST /api/system/backup-drill` endpoint (no path/secret leaks), full `admin`/`operator`/`viewer` RBAC management with instant per-user session revocation (`sessionEpoch`), live Audit Trail feed, `.is-operator-mode` UI, and Operations Security & Backup Drill card.
- **Cost Intelligence, USD Budgets & Quota ETA Forecasting (Phase 25):** Shared `@ts-check` `src/cost-estimator.js` and `src/quota-forecast.js`, fail-closed per-client daily/monthly USD budgets (`maxDailyUsd`, `maxMonthlyUsd`, `budgetWarnPercent`) with cache-token metering and `relayPolicyAllowed`/Workstations/Routing Tracer parity, deterministic 5h/7d quota exhaustion ETA in `/api/status`, `client_budget_status` rule in `AlertEngine`, and PL/EN Dashboard budget progress & policy editor UI.
- **Android 17 Companion v1.3.0 (Phase 26):** Server `AlertEngine` (`GET /api/alerts`) integration in WorkManager background notifications & AppWidget, live Request & Failover Inspector screen (`GET /api/inspector/requests`) with filter chips and expandable attempt hops, Fleet `quotaForecast` ETA hints, Settings AES-256-GCM encryption status, hardened ProGuard/R8 `@SerialName` rules, and expanded JUnit tests.
- **Deep Server Decomposition & Blocking Typecheck CI (Phase 27):** Extracted `src/http-forward-relay.js`, `src/ws-relay.js`, and `src/request-log-manager.js` from `src/server.js` with `@ts-check` JSDoc typing, 100% export parity, and zero circular imports; expanded `tsconfig.checkjs.json` to 10 modules; and wired blocking `npm run typecheck` into `.github/workflows/ci.yml`.

### Fixed
- **Windows `agylb` Console Restoration (`v0.4.1`):** Save and restore Windows `STD_INPUT_HANDLE`/`STD_OUTPUT_HANDLE` console modes (`SetConsoleMode`, cooked line/echo flags, `FlushConsoleInputBuffer`) and emit VT keyboard/cursor reset sequences after quota termination so interactive `[t/N]` rotation prompts accept input cleanly on Windows Terminal / PowerShell.
- **Dashboard Modal Opener Focus:** Preserve card trigger selector (`.btn-usage-chip` / `.account-details-trigger`) across background status poll re-renders when restoring focus on modal close.
- **CI Chromium Stability:** Raised default headless Chromium CDP launch timeout to 45s with lighter headless flags for loaded 2-vCPU CI coverage runners.

## [2.6.0] - 2026-12-04

### Added
- **Android 17 Companion (v1.1 / v1.2.1):** Multi-server Keystore AES-256-GCM profiles, Home Screen AppWidget (`AgentLbWidgetProvider`), search/problem-only filtering, mobile AGY OAuth login, SHA-256 verified GitHub Releases self-updater, and Release APK startup crash hardening.
- **Self-Healing Observability & Redacted Backups:** Bounded auto-recovery event history & counters (`/api/health-check/status`), Claude/Codex dead-refresh-token re-login handoff across Dashboard & Android, and admin-only secret-safe redacted backup export (`GET /api/system/backup`).
- **Billing & Usage Allocation Exports:** Admin-only `GET /api/analytics/export?format=csv|json&window=24h|7d` breaking down usage by client, account, provider, and model with strict CSV formula-injection neutralization, bounded size limits, PL/EN Dashboard export buttons, and Android share-sheet integration.
- **Operations Security & Multi-Admin RBAC:** Opt-in AES-256-GCM envelope encryption at rest for `agent-lb.json` (`AGENT_LB_CONFIG_KEY` / `AGENT_LB_CONFIG_KEY_FILE` with symlink/TOCTOU protection), scoped multi-admin RBAC (`admin`, `operator`, `viewer`) with instant per-user session revocation and audit trail (`/api/users/audit`), retention/SLO documentation (`docs/operations-slo-retention.md`), and `agent-lb backup-drill [--json]` CLI.
- **Modular Core & Shared Installer Core:** Extracted 5 `@ts-check` ESM modules from `src/server.js` and `src/account-manager.js` (`upstream-errors.js`, `request-rewrite.js`, `request-origin.js`, `setup-assets.js`, `account-usage.js`) with `tsconfig.checkjs.json` / `npm run typecheck`, plus shared cross-platform workstation installer libraries (`setup/lib/common.{sh,js,ps1}`) automatically inlined over HTTP.
- **Self-Hosting, Smart Routing & Dashboard v2.4–v2.5:** Zero-config Docker/Caddy/Nginx/Traefik self-hosting, sanitized fail-closed installers, per-`(account, modelFamily)` circuit breakers, EWMA/p95 latency routing, live SSE request inspector, 24h/7d inline-SVG analytics, WCAG 2.1 AA dashboard accessibility (UI review 23/24), and multi-arch GHCR release pipeline.

### Fixed

- Stop proxy credentials and dashboard sessions from reaching upstream HTTP/WebSocket relays (BUG-001).
- Meter cross-provider streams and native OpenAI JSON usage against client limits (BUG-002, BUG-003).
- Preserve UTF-8 across SSE chunk boundaries (BUG-004).
- Update the vulnerable development dependency and Docker runtime components (BUG-005, BUG-010).
- Harden CodexLB, Claw and OpenCode installation against command injection, invalid credentials/configuration, permissive files and secret disclosure (BUG-006–009, BUG-011).

### Security

- Add dependency, secret-history, installer regression, coverage (>= 80%), and container scanning in CI.
- Docker runtime uses Node 24 and omits npm/yarn; rebuild the image to update it.
