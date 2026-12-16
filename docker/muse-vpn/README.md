# Muse US VPN Stack (`qmcgaw/gluetun` + `muse-browser-bridge`)

Fail-closed US egress stack for AgentLB Phase 34 (`muse` provider).

## Quick Start on `debian-lite`

1. Create a private `.env` file (`0600`, never committed):
   ```bash
   cp .env.example .env && chmod 0600 .env
   # Edit .env with FastestVPN credentials and generate MUSE_BRIDGE_SECRET:
   # openssl rand -hex 32
   ```

2. Start single US region (`us-east`) + `muse-browser-bridge`:
   ```bash
   docker compose up -d
   ```

3. Scale to 3 US regions (`us-east`, `us-central`, `us-west`) for 6–10+ Muse accounts:
   ```bash
   docker compose --profile multi-region up -d
   ```

4. Verify US egress (all commands must return `"United States"` / `"US"`):
   ```bash
   curl -sS http://127.0.0.1:8011/v1/publicip/ip
   curl -sS --proxy http://127.0.0.1:8881 https://api.country.is/
   ```

## Fail-Closed Kill-Switch Verification Drill
1. Stop `gluetun-us-east`: `docker compose stop gluetun-us-east`
2. Call `POST /api/muse/accounts/muse-1/send` on `agent-lb` → MUST return HTTP `503` with `{"ok":false,"error":"muse_us_vpn_unavailable"}`.
3. Restart: `docker compose start gluetun-us-east` and verify recovery.
