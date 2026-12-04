---
name: agentlb-agy-storage-and-routing
description: Enforce AgentLB encrypted AGY storage, deferred flush, AGYBRIDGE_TOKEN env passing, AGY 1.4.6 identity parsing, read-only diagnostics, and dashboard AGY UX invariants.
---
# agentlb-agy-storage-and-routing

Apply these verified v2.2 AGY invariants whenever editing `src/agy-storage.js`, `src/agy-accounts.js`, `src/agy-worker-pool.js`, `src/dashboard/client/04-agy.js`, or `setup/agy-setup.sh`.

## Encrypted Storage & Deferred Persistence
- Central AGY account storage (`src/agy-storage.js`) uses `AES-256-GCM` with AAD `agentlb-agy-encrypted:1` and a private `0o600` key file stored strictly outside the accounts directory.
- Storage MUST fail closed on missing, loose-mode, or corrupt keys—NEVER overwrite an encrypted file with empty state when decryption fails.
- Preserve two-phase async deferred event flushing, no-op `recordSuccess` write skipping, and synchronous shutdown flushing (`flushPendingState()`) so event-loop `fsyncSync` stalls are avoided without sacrificing atomic durability.

## Worker Tokens & AGY CLI 1.4.6 Identity Parsing
- `AgyWorkerPool` (`src/agy-worker-pool.js`) MUST pass worker bearer tokens via `env.AGYBRIDGE_TOKEN`—NEVER via CLI `--token` arguments.
- `parseAgyToken()` (`src/agy-accounts.js`) and `setup/agy-setup.sh` MUST support both AGY CLI 1.4.6 `id_token_email` payloads and legacy JWT `id_token` claims, rejecting mismatched identities when both are present.

## Protocol & Routing Boundaries
- NEVER issue direct AgentLB completion requests to `*.googleapis.com`; all Google AGY traffic routes through the real `agy` CLI / `agybridge` worker pool.
- AGY account diagnostics and quota checks remain strictly read-only—never trigger automatic paid inference probes in background loops.
- NEVER silently fall back `gemini-*` model requests to Claude or GPT accounts.

## Dashboard AGY UX (`src/dashboard/client/04-agy.js`)
- Keep polling strictly auth-gated (`dashboardAuthed`, `#keybox` hidden) with `pollGeneration` invalidation, single-flight guards, and abort timeouts.
- Manual single-account and pool checks MUST enforce single-POST duplicate-click suppression, preserve open `<details>` state across refreshes, render DOM via `el()` (zero `innerHTML`), and preserve the 5-section card layout (`Flash 3.8`, `Argon`, `Carbon`, `Claude Sonnet`, `Claude Opus`) plus `Niezweryfikowane` / `Ostatnio działało` status semantics.

## Verification
```bash
node --import ./test/support/isolate-config.js --test \
  test/agy-persistence.test.js \
  test/agy-accounts.test.js \
  test/agy-workers.test.js \
  test/agy-hardening.test.js \
  test/agy-checks.test.js \
  test/dashboard-agy-feedback.test.js \
  test/dashboard-browser-smoke.test.js
```
