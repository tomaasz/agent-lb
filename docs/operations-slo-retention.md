# Operations: Retention Policy, SLO Targets, Encryption & RBAC (`OPS-01`..`OPS-03`)

This runbook defines the operational data retention bounds, service-level objectives (SLOs), optional config encryption at rest, multi-role RBAC, and automated backup/restore drill procedure for self-hosted **Agent LB** deployments.

---

## 1. Data Retention & Memory Bounds

All runtime telemetry structures are strictly bounded so long-lived instances run with flat `O(1)` memory:

| Store / Artifact | Location | Retention / Bound | Contains Secrets? |
|---|---|---|---|
| Configuration (`agent-lb.json`) | `$AGENT_LB_CONFIG` / `~/.config/agent-lb.json` (`0600`) | Persistent (optional AES-256-GCM envelope encryption) | **Yes** (OAuth tokens, API keys, password hashes) |
| Runtime state (`agent-lb.state.json`) | Sibling of config (`0600`) | Coalesced writes; holds 24h/7d analytics rollups & quota metadata | No |
| Analytics rollups (`AnalyticsStore`) | In-memory + `.state.json` | 24h ring (`288 × 5m`) & 7d ring (`168 × 1h`), max 64 accounts/clients/models per bucket | No |
| Live Request Inspector | In-memory ring buffer | Bounded recent request metadata (headers/prompts excluded) | No |
| Self-healing recovery log | `FleetHealthChecker` | Last **50** recovery events + cumulative counters; error strings scrubbed | No |
| RBAC audit log | `proxy.webAuth.auditLog` | Last **100** user/role/revocation/delete events | No |
| Optional request logs | `config.logDir` (`0700`) | Swept automatically by `logRetentionHours` | Potentially (prompts) — disable or keep short retention |
| Redacted backup export | `GET /api/system/backup` | On-demand JSON download (`Cache-Control: no-store`) | **No** (all keys/tokens/hashes scrubbed) |

---

## 2. Operational SLO Targets

- **Proxy TTFT Overhead (p95):** `< 15 ms` local processing overhead excluding upstream latency.
- **Automatic Failover:** `< 2 s` rotation to next eligible account on `429` / `5xx` / circuit breaker open.
- **Self-Healing Auth Recovery:** `401` forced OAuth token refresh retries immediately on live requests; background recovery cycle probes errored accounts every `2 min` with progressive backoff up to `60 min`, skipping `dead_refresh_token` (`invalid_grant`) accounts until re-login.
- **Backup & Restore:**
  - **RPO:** Immediate on every `atomicConfigUpdate()` (mode `0600`, `fsync` + atomic rename).
  - **RTO:** `< 5 min` to restore `agent-lb.json` + encryption key onto a replacement host.

---

## 3. Optional AES-256-GCM Envelope Encryption at Rest (`OPS-03`)

By default `agent-lb.json` is stored as mode `0600` JSON for easy hand-editing. To enable authenticated envelope encryption at rest:

1. Generate a 32-byte Key Encryption Key (KEK):
   ```bash
   install -m 600 /dev/null ~/.config/agent-lb.key
   openssl rand -hex 32 > ~/.config/agent-lb.key
   ```
2. Export `AGENT_LB_CONFIG_KEY_FILE="$HOME/.config/agent-lb.key"` (or `AGENT_LB_CONFIG_KEY=<64-hex>`) in your service unit / `.env`.
3. On the next config save, `agent-lb.json` is atomically written as an `agent-lb-config-envelope-v1` document (fresh random 32-byte DEK per write wrapped by the KEK via AES-256-GCM).
4. **Fail-closed guarantees:**
   - World- or group-readable key files (`mode & 0o077 !== 0`) are refused.
   - Missing keys, wrong keys, or tampered GCM auth tags fail closed with `AGENTLB_CONFIG_DECRYPT_ERROR` — Agent LB never overwrites or wipes an unreadable encrypted config.

---

## 4. Scoped Multi-Admin RBAC & Instant Revocation (`OPS-02`)

Named dashboard accounts in `proxy.webAuth.users` support three roles:

| Role | Capabilities | Explicitly Denied |
|---|---|---|
| `admin` | Full control plane, user/role management, key minting, system backup/reboot, billing exports | Cannot self-delete, self-disable, or self-demote |
| `operator` | Fleet status, account toggle/priority/probe/reset-cb/bulk, health checks, drain, AGY check/test/pin/enable/clear, live inspector, read-only analytics & alerts | `/api/users*`, `/api/keys*`, `/api/system/*`, `/api/accounts/export`, `/api/analytics/export`, `/api/routing*` mutations, `/api/alerts/config` mutations, `/oauth/*` |
| `viewer` | Read-only sanitized `/api/status` & `/api/agy/accounts` | All mutations, proxy data plane, inspector, analytics, alerts, exports |

- **Instant per-user revocation:** `POST /api/users/revoke` (`{ "username": "..." }`) bumps `sessionEpoch` atomically and immediately invalidates all active session cookies for that user (401 + `Set-Cookie` clear). Password changes, role changes, disabling, and deletion also revoke sessions immediately.
- **Audit trail:** `GET /api/users/audit` returns the bounded RBAC audit log (last 100 entries).

---

## 5. Automated Backup / Restore Drill (`OPS-01`)

Run the non-destructive drill regularly (e.g. weekly or before upgrades) to verify live config decryption, zero secret leakage in redacted backups, AES-256-GCM envelope round-trip integrity, and fail-closed wrong-key/tamper rejection:

```bash
agent-lb backup-drill
agent-lb backup-drill --json
```

Exit code is `0` when every check passes and `1` if any integrity or secret-redaction check fails.
