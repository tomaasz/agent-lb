# Muse Provider (`muse-1..N`) — Architecture, Security & Operator Runbook

Phase 34 adds a multi-account **Meta Muse (`https://muse.ai`)** provider subsystem to AgentLB with mandatory **fail-closed US VPN egress**, **AES-256-GCM encrypted session storage**, **Tailscale-only guided human login**, and **authorized agent-to-Muse REST communication**.

---

## 1. Architecture Overview

```mermaid
flowchart LR
  Agents["Agents (akta-trans, agy, Claude Code, n8n)"] -->|"REST /api/muse/* (x-api-key, allowedProviders: ['muse'])"| LB["AgentLB (debian-lite, zero-dep Node)"]
  LB -->|"Verify country === 'US' (fail-closed 503)"| Guard["MuseVpnGuard"]
  Guard -->|"127.0.0.1:8011..8013 + 8881..8883"| Gluetun["qmcgaw/gluetun US East/Central/West (FastestVPN, FIREWALL=on, DOT=on)"]
  LB -->|"127.0.0.1:3461 + X-Muse-Bridge-Token"| Bridge["muse-browser-bridge (network_mode: service:gluetun-us-east)"]
  Bridge -->|"US VPN Tunnel Only"| Muse["https://muse.ai (Meta Muse Secure VM + Google Drive)"]
  Operator["Operator Browser (Tailscale)"] -->|"http://100.87.39.48:6081/?token=... (one-time 10m TTL)"| Bridge
  LB -->|"/metrics (agentlb_alert)"| Prom["Prometheus -> Alertmanager -> ntfy-bridge"]
```

---

## 2. Security Invariants (Fail-Closed)

1. **Zero Polish/EU IP Leak (3-Layer Defense):**
   - **Network namespace:** `muse-browser-bridge` shares `network_mode: service:gluetun-us-east` (`FIREWALL=on`, `DOT=on`, Chromium WebRTC non-proxied UDP disabled).
   - **Application guard (`src/muse-vpn-guard.js`):** Before every send/login, verifies Gluetun control API + periodic independent HTTPS GeoIP cross-check through Gluetun's HTTP proxy. Any failure or `country !== 'US'` hard-fails with **`503 muse_us_vpn_unavailable`** — never falls back to host egress.
   - **Sidecar self-check:** `docker/muse-bridge/server.js` verifies US egress independently before navigating to `muse.ai`.
2. **Encrypted Sessions Only (`AES-256-GCM`):**
   - Playwright `storageState` (`muse.ai`, `*.meta.ai`, `*.meta.com` cookies) is encrypted in `src/muse-storage.js` (`AAD: agentlb-muse-encrypted:1`, mode `0600`, 32-byte key strictly outside the accounts directory).
   - Plaintext passwords are **never** stored in `agent-lb` or the sidecar; no headless password typing or CAPTCHA/MFA bypass.
3. **Tailscale-Only Guided Human Login:**
   - `POST /api/muse/accounts/:name/login-session` is restricted to `admin` and `operator` roles (`403` for station/client keys and viewers).
   - noVNC listens strictly on Tailscale IP `100.87.39.48:6081` behind a single-use 256-bit token (consumed on first visit into an `HttpOnly` cookie, hard-killed on complete/cancel or 10-minute TTL).
4. **MCP Read-Only Contract Preserved:**
   - `src/mcp-server.js` keeps its exact 4 read-only tools (`fleet_status`, `quota_summary`, `recommend_model`, `account_health`), surfacing only sanitized Muse counts & US VPN region health.

---

## 3. Initial Bring-Up on `debian-lite`

### Step 1: Configure FastestVPN US Stack
```bash
cd /home/tomaasz/agent-lb/docker/muse-vpn
cp .env.example .env && chmod 0600 .env
# Fill FastestVPN username/password and generate MUSE_BRIDGE_SECRET:
# openssl rand -hex 32
```
Start 1 region (`us-east`) + `muse-browser-bridge`, or all 3 US regions (`us-east`, `us-central`, `us-west`) for 6–10+ accounts:
```bash
docker compose up -d --build
# Or for 3 US regions (6-10+ accounts):
docker compose --profile multi-region up -d --build
```

### Step 2: Enable `muse` in `~/.config/agent-lb.json`
Add a `muse` block (using the same `MUSE_BRIDGE_SECRET` from `.env`):
```json
"muse": {
  "enabled": true,
  "transport": "browser-bridge",
  "bridgeUrl": "http://127.0.0.1:3461",
  "bridgeSecret": "<same-64-hex-MUSE_BRIDGE_SECRET>",
  "novncBindIp": "100.87.39.48",
  "novncPort": 6081,
  "defaultRegion": "us-east",
  "regions": {
    "us-east": { "controlUrl": "http://127.0.0.1:8011", "proxyUrl": "http://127.0.0.1:8881", "bridgeProxyUrl": "http://127.0.0.1:8888", "timezone": "America/New_York" },
    "us-central": { "controlUrl": "http://127.0.0.1:8012", "proxyUrl": "http://127.0.0.1:8882", "bridgeProxyUrl": "http://172.30.34.12:8888", "timezone": "America/Chicago" },
    "us-west": { "controlUrl": "http://127.0.0.1:8013", "proxyUrl": "http://127.0.0.1:8883", "bridgeProxyUrl": "http://172.30.34.13:8888", "timezone": "America/Los_Angeles" }
  },
  "aktaSync": {
    "enabled": true,
    "baseUrl": "http://100.72.157.58:9097",
    "allowPrivateTarget": true
  }
}
```
Create a dedicated client API key in AgentLB UI with **`allowedProviders: ["muse"]`** for `akta-trans` / `n8n` / agents.

---

## 4. 2-Minute Onboarding Runbook (`muse-4..10`)

1. In AgentLB Dashboard → **Flota Muse (US VPN)** click **Dodaj konto Muse** (e.g. `muse-4`). AgentLB automatically assigns a balanced sticky US region (`us-east` / `us-central` / `us-west`) and default `exchangeDir: _akta_trans_exchange_muse-4`.
2. Click **Logowanie (noVNC)** on `muse-4`.
3. Open the one-time Tailscale link (`http://100.87.39.48:6081/?token=...`) from your browser.
4. Sign in manually on `https://muse.ai` (*Mobile number or email → Continue → Meta Auth / OTP*), confirm Google Drive access to `Genealogy/_akta_trans_exchange_muse-4`.
5. Back in AgentLB Dashboard click **Zapisz sesję** (`Complete`). The noVNC server shuts down immediately and the encrypted Playwright `storageState` is persisted with `0600`.
6. Add `muse-4` to `akta-trans/config/muse_workers.json` on `1dtl1`.

---

## 5. `akta-trans` (`1dtl1`) & Agent Integration

Use [`clients/muse_client.py`](../clients/muse_client.py) (zero external Python dependencies):

```bash
export AGENT_LB_URL="http://100.87.39.48:3456"
export AGENT_LB_MUSE_KEY="<client-key-with-allowedProviders-muse>"

# Check fleet + US VPN status:
python3 clients/muse_client.py status

# Wake a specific Muse worker after exporting a batch to its inbox/:
python3 clients/muse_client.py send-to muse-2 "Sprawdź Genealogy/_akta_trans_exchange_muse-2/inbox/ i przerób nowe paczki."

# Auto-pick least-loaded healthy Muse account:
python3 clients/muse_client.py send "Sprawdź inbox/ i przerób nowe paczki."

# Staggered wake across all healthy Muse accounts:
python3 clients/muse_client.py broadcast "Sprawdź swój folder inbox/ i przerób nowe paczki."

# Sync token limit reported in /audit/muse (source=akta-trans prevents echo loop):
python3 clients/muse_client.py token-limit muse-2 --action report --source akta-trans
```

---

## 6. Alerts (`Prometheus -> Alertmanager -> ntfy-bridge`)

Merge the 3 Muse alert rules from `monitoring/alerts.yml` (`AgentLBMuseUsVpnDown`, `AgentLBMuseLoginRequired`, `AgentLBMusePoolExhausted`) into your Prometheus rules on `debian-lite`. Alertmanager automatically dispatches them to `http://ntfy-bridge:8001/dispatch`.

---

## 7. Mandatory Fail-Closed Kill-Switch Verification Drill

Run this drill after initial deployment (and after any VPN config change):
1. Verify US egress is active:
   `curl -sS -H "x-api-key: $AGENT_LB_MUSE_KEY" http://127.0.0.1:3456/api/muse/accounts | jq '.regions'`
   Confirm `ok: true` and `country: "US"`.
2. Stop the US VPN container:
   `docker compose -f docker/muse-vpn/docker-compose.yml stop gluetun-us-east`
3. Attempt to send a prompt to an account pinned to `us-east`:
   `curl -i -X POST -H "x-api-key: $AGENT_LB_MUSE_KEY" -H "Content-Type: application/json" -d '{"prompt":"kill-switch drill"}' http://127.0.0.1:3456/api/muse/accounts/muse-1/send`
   **Expected:** HTTP **`503`** with `{"ok":false,"error":"muse_us_vpn_unavailable",...}` and **zero** outbound packets leaving `ens3` toward `muse.ai`.
4. Restore the VPN container:
   `docker compose -f docker/muse-vpn/docker-compose.yml start gluetun-us-east`
   Confirm `GET /api/muse/accounts` recovers to `ok: true, country: "US"`.
