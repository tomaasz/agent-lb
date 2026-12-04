---
name: agentlb-config-and-runtime-invariants
description: Enforce AgentLB atomic config locking, non-fatal live reload, drain reboot, MITM TLS lifecycle, SSRF refusal, and compact paginated status.
---
# agentlb-config-and-runtime-invariants

Apply these verified v2.2 runtime reliability invariants whenever editing `src/config.js`, `src/server.js`, `src/mitm.js`, `src/x509.js`, `src/forward-target.js`, or metrics/status handlers.

## Atomic Config Locking & Live Reload
- All config writes MUST go through `atomicConfigUpdate()` guarded by `acquireConfigLock()` with `0o600` temp-file `fsync` + `rename`.
- `acquireConfigLock()` verifies lock-holder PID and inode and reclaims orphaned locks on `ESRCH` (after `SIGKILL`/OOM) while strictly preserving mutual exclusion against live processes.
- Live config reload (`POST /agent-lb/reload` / `reloadAccounts()`) MUST run `validateConfigCandidate()` before mutating live in-memory state and return an HTTP error on invalid config—NEVER call `process.exit(1)` during live reload or drop active SSE streams.

## Graceful Drain & Remote Restart
- Remote restart (`POST /api/system/reboot`) MUST enter drain mode, await `activeRequests === 0` within the drain timeout, invoke `flushPendingState()` so runtime quota/AGY state is persisted, and delegate restart cleanly across systemd, Docker, and host environments.

## MITM TLS, X.509, and SSRF Refusal
- `createLeafCertManager()` in `src/mitm.js` refreshes SANs dynamically when hot-reloaded providers change, auto-renews leaf certificates with `< 30d` remaining, generates RSA keys asynchronously, and writes key/cert files atomically.
- `src/x509.js` MUST encode certificate validity dates `>= 2050-01-01` as RFC 5280 `GeneralizedTime` (and `< 2050` as `UTCTime`).
- Keep `src/server.js` and `src/mitm.js` free of circular ESM imports by wiring runtime relay callbacks through `registerMitmHandlers()`.
- Enforce SSRF refusal for loopback, unspecified, and link-local addresses on CONNECT and forward paths via `src/forward-target.js` (`FORBIDDEN_FORWARD`, `guardedLookup()`).

## Status Payload, Async I/O, and Metrics
- `GET /agent-lb/status` returns compact JSON by default (pretty-printed only with `?pretty=1`) and supports server-side session pagination (`sessionsLimit`, `sessionsOffset`).
- Setup and static asset handlers use async cached I/O rather than blocking synchronous reads on the request loop.
- `ProxyMetrics.recent` uses O(1) ring-buffer pruning to avoid per-request linear array shifts.

## Verification
```bash
node --import ./test/support/isolate-config.js --test \
  test/server-reliability.test.js \
  test/config-reliability.test.js \
  test/mitm-x509.test.js \
  test/tool-upstream-mitm-coverage.test.js \
  test/egress-forward-coverage.test.js \
  test/metrics-ring-buffer.test.js
```
