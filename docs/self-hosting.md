# Self-Hosting Guide (`agent-lb`)

Deploy `agent-lb` behind HTTPS on your own server in under 5 minutes using **Docker Compose** or bare-metal **systemd**.

- Configuration reference: [`config.example.json`](../config.example.json)
- Environment reference: [`.env.example`](../.env.example)
- Reverse-proxy templates: [`docker/caddy/Caddyfile`](../docker/caddy/Caddyfile), [`docker/nginx/agent-lb.conf`](../docker/nginx/agent-lb.conf), [`docker/traefik/docker-compose.traefik.yml`](../docker/traefik/docker-compose.traefik.yml)
- Security & hardening notes: [`docs/audit-hardening.md`](audit-hardening.md), [`docs/agy-hardening.md`](agy-hardening.md)

---

## 1. 5-Minute Docker Compose Quickstart

### Prerequisites
- Docker Engine 24+ and Docker Compose v2 (`docker compose`)
- A domain name (e.g. `agent-lb.example.com`) pointing to your server for TLS termination

### Step 1: Clone and configure environment

```bash
git clone https://github.com/tomaasz/agent-lb.git
cd agent-lb
cp .env.example .env
```

Edit `.env` (never commit `.env` to Git) and set your public hostname:

```dotenv
AGENT_LB_BIND=0.0.0.0
AGENT_LB_PORT=3456
AGENT_LB_ALLOWED_HOSTS=agent-lb.example.com
AGENT_LB_PUBLIC_URL=https://agent-lb.example.com
AGENT_LB_TRUSTED_PROXIES=127.0.0.1,::1,172.16.0.0/12
```

### Step 2: Start `agent-lb` on an empty `/data` volume

```bash
docker compose -f docker/docker-compose.yml --env-file .env up -d
```

On first start against an empty `agent-lb-data` volume, `agent-lb`:
1. Runs as non-root `USER node` (uid `1000`).
2. Atomically creates `/data/agent-lb.json` with permissions `0600` and a cryptographically random `tc-...` master admin API key.
3. Seeds `proxy.port`, `proxy.allowedHosts`, `proxy.trustedProxies`, and `proxy.webAuth.publicUrl` from your environment.
4. Transitions to `(healthy)` via the built-in Docker `HEALTHCHECK` calling `GET /ready`.

Verify health:

```bash
docker compose -f docker/docker-compose.yml ps
```

### Step 3: Retrieve your initial master admin API key

To keep container logs secret-free, `agent-lb` masks the admin key in startup banners by default. Read the full master key directly from the `0600` config file:

```bash
docker compose -f docker/docker-compose.yml exec agent-lb \
  node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.env.AGENT_LB_CONFIG,"utf8")).proxy.apiKey)'
```

*(If you prefer a one-time printout during automated provisioning, set `AGENT_LB_PRINT_INITIAL_KEY=1` only for the first boot and remove it afterward.)*

Open `http://127.0.0.1:3456/dashboard` (or your HTTPS reverse-proxy URL), sign in with the master key, set an admin username/password in **Settings**, and add your first upstream accounts.

> **Using a host bind mount instead of a named volume?**
> On Linux, Docker creates missing bind-mount directories as `root:root`, which prevents non-root `node` (uid `1000`) from writing `/data/agent-lb.json`. Pre-create and chown the directory before starting:
> ```bash
> mkdir -p docker/data && sudo chown 1000:1000 docker/data && chmod 700 docker/data
> ```

---

## 2. TLS Reverse Proxy Setup

Always terminate TLS in front of `agent-lb` when exposing it outside `127.0.0.1`. Because `agent-lb` streams LLM responses over **Server-Sent Events (SSE)** and pushes live dashboard state over **WebSockets**, your reverse proxy **must disable response buffering** and forward standard headers.

Set these three variables consistently on `agent-lb`:
- `AGENT_LB_ALLOWED_HOSTS=agent-lb.example.com` — authorizes `Host` / `X-Forwarded-Host` validation (rejecting spoofed hosts with `403` / `400`).
- `AGENT_LB_PUBLIC_URL=https://agent-lb.example.com` — canonical origin baked into `/setup/*` workstation installers and password reset links.
- `AGENT_LB_TRUSTED_PROXIES=...` — exact IP/CIDR of your reverse proxy so `X-Forwarded-For` is trusted for login rate-limiting and audit attribution (never set `0.0.0.0/0`).

### Option A: Caddy (automatic Let's Encrypt HTTPS)
Copy [`docker/caddy/Caddyfile`](../docker/caddy/Caddyfile), replace `agent-lb.example.com` with your domain, and point `reverse_proxy` to `agent-lb:3456` (Docker network) or `127.0.0.1:3456` (host).
- Key directives: `flush_interval -1` (SSE streaming), `read_timeout 600s` (long reasoning streams), and no CSP override (preserving `agent-lb`'s SHA-256 CSP).

### Option B: Nginx
Copy [`docker/nginx/agent-lb.conf`](../docker/nginx/agent-lb.conf) to `/etc/nginx/sites-available/agent-lb.conf`, update `server_name` and certificate paths, enable it, and reload Nginx.
- Key directives: `proxy_http_version 1.1`, `proxy_buffering off`, `proxy_cache off`, `gzip off`, `Upgrade` / `Connection` headers, `proxy_read_timeout 600s`, and `client_max_body_size 32m`.

### Option C: Traefik v3 (Docker Compose overlay)
Run the ready-made overlay in [`docker/traefik/docker-compose.traefik.yml`](../docker/traefik/docker-compose.traefik.yml):

```bash
export AGENT_LB_DOMAIN=agent-lb.example.com
export ACME_EMAIL=ops@example.com
docker compose -f docker/docker-compose.yml -f docker/traefik/docker-compose.traefik.yml up -d
```

This removes the direct host port mapping on `agent-lb`, places both containers on a private bridge network, sets `responseforwarding.flushinterval=-1ms`, and provisions Let's Encrypt TLS automatically.

---

## 3. Bare-Metal `systemd` Deployment (Linux)

Requires **Node.js 20+** (zero external runtime npm dependencies).

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin agentlb
git clone https://github.com/tomaasz/agent-lb.git /opt/agent-lb
sudo mkdir -p /etc/agent-lb && sudo chmod 700 /etc/agent-lb
sudo cp /opt/agent-lb/config.example.json /etc/agent-lb/agent-lb.json
sudo chown -R agentlb:agentlb /etc/agent-lb
sudo chmod 600 /etc/agent-lb/agent-lb.json
```

Edit `/etc/agent-lb/agent-lb.json` (replace `proxy.apiKey` with `openssl rand -base64 24 | tr '+/' '-_' | tr -d '=' | sed 's/^/tc-/'`, set `allowedHosts` and `webAuth.publicUrl`, and keep `host: "127.0.0.1"` behind your TLS reverse proxy).

Create `/etc/systemd/system/agent-lb.service` (or `~/.config/systemd/user/agentlb.service` for a user service):

```ini
[Unit]
Description=AgentLB Multi-Account AI Proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=agentlb
Group=agentlb
WorkingDirectory=/opt/agent-lb
Environment=NODE_ENV=production
Environment=AGENT_LB_CONFIG=/etc/agent-lb/agent-lb.json
Environment=AGENT_LB_BIND=127.0.0.1
Environment=AGENT_LB_PORT=3456
Environment=AGENT_LB_DISABLE_AUTOUPDATE=1
ExecStart=/usr/bin/node /opt/agent-lb/src/index.js headless
Restart=always
RestartSec=5
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/etc/agent-lb

[Install]
WantedBy=multi-user.target
```

Enable and verify:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now agent-lb
sudo journalctl -u agent-lb -n 30 --no-pager
```

---

## 4. Data Persistence, Backup & Restore

Everything `agent-lb` persists lives alongside `AGENT_LB_CONFIG` (inside `/data` in Docker):

| File | Sensitivity | Purpose |
|---|---|---|
| `agent-lb.json` | **CRITICAL (0600)** | Master `proxy.apiKey`, client keys, web auth password hash (`scrypt`), upstream API keys / OAuth tokens, routing policies |
| `agent-lb.state.json` | Medium (0600) | Learned quota utilization, per-client usage counters, 24h/7d analytics rollups |
| `agent-lb.agy-accounts.json` | **CRITICAL (0600)** | Optional Google AGY account pool (encrypted at rest when `agy.encryptionKeyPath` is configured) |
| `agent-lb-crash.log` | Low | Fatal crash diagnostics |

### Safe Backup (Docker named volume)

Stop writes briefly (or trigger soft drain) to ensure a consistent snapshot, and store backups **encrypted outside Git**:

```bash
docker compose -f docker/docker-compose.yml stop agent-lb
docker run --rm \
  -v docker_agent-lb-data:/data:ro \
  -v "$(pwd)/backups:/backup" \
  alpine tar czf "/backup/agent-lb-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data .
chmod 600 backups/agent-lb-*.tar.gz
docker compose -f docker/docker-compose.yml start agent-lb
```

### Safe Restore

```bash
docker compose -f docker/docker-compose.yml stop agent-lb
docker run --rm \
  -v docker_agent-lb-data:/data \
  -v "$(pwd)/backups:/backup:ro" \
  alpine sh -c 'rm -rf /data/* && tar xzf /backup/<ARCHIVE>.tar.gz -C /data && chown -R 1000:1000 /data && chmod 600 /data/*.json'
docker compose -f docker/docker-compose.yml start agent-lb
```

---

## 5. RBAC & Multi-Tenant Client Keys

`agent-lb` enforces a strict split between **administrator** and **inference** credentials:

- **Master Admin Key (`proxy.apiKey`)**: Full control plane access (`/dashboard`, `/api/*`, key management, account CRUD, `/metrics`, `/ready`, `/api/system/reboot`). Keep it strictly for operators; never distribute it to developer workstations.
- **Client / Station Keys (`proxy.clientKeys`)**: Created per developer, workstation, or automated agent in **Dashboard → Workstations & Keys**.
  - Cannot read/create/revoke keys, export accounts, change routing, or restart the server (`403 Forbidden`).
  - Full client key value is shown **once** at creation/rotation.
  - Supports granular restrictions: `allowedProviders` (e.g. `["claude"]`, `["codex"]`), `allowedModels` (exact match; explicit `*` required for wildcard), token budgets, RPM limits, and expiry dates.
  - `allowCredentialRelay` defaults to `false`; enable it **only** for dedicated trusted workstations that need `agylb` Google pool leases (unrestricted keys only).

---

## 6. Security Threat Model & Operator Cautions

Review these boundaries before exposing `agent-lb` to a team or the public internet:

1. **Keep `trustLoopback: false` and `trustTailnet: false` behind any reverse proxy.**
   A reverse proxy on `127.0.0.1` forwards external traffic from a loopback socket. Enabling `trustLoopback: true` behind Nginx/Caddy/Traefik would treat unauthenticated external requests as trusted loopback inference traffic. Both default to `false` for this reason.
2. **Scope `trustedProxies` strictly to your proxy IP/CIDR.**
   `agent-lb` only honors `X-Forwarded-For` from peers listed in `proxy.trustedProxies`. Never add `0.0.0.0/0` or `::/0`, or attackers can spoof source IPs and bypass login rate limits.
3. **Always set `allowedHosts` and `webAuth.publicUrl`.**
   Unconfigured `Host` / `X-Forwarded-Host` headers are rejected to prevent host-header injection into `/setup/*` installers and password reset links.
4. **MITM CA Trust Boundary (optional transparent proxy mode).**
   If you enable local HTTPS MITM interception, `agent-lb` generates a local CA keypair under `~/.config/agent-lb-ca/` (mode `0600`). Treat that CA private key as root-level secret material: never share it across untrusted hosts and never install it in system-wide trust stores on shared machines.
5. **Single Active Instance per Account Pool.**
   `agent-lb` owns OAuth token refresh locks, circuit breakers, admission slots, and quota windows in-process. Do **not** point multiple active replicas at the same `/data/agent-lb.json` volume — run one active instance per pool (scale horizontally by partitioning accounts into separate pools).
6. **Secret Hygiene & Zero Secrets in Logs.**
   Never commit `.env`, `agent-lb.json`, or backups to version control. `agent-lb` automatically redacts API keys, cookies, SMTP passwords, and webhook secrets from logs, status responses, and alert payloads.
7. **Upstream Provider Terms of Service.**
   You are solely responsible for ensuring that your configured upstream accounts (Anthropic, OpenAI, Google) and usage patterns comply with each provider's Terms of Service and applicable laws.

---

## 7. Password Manager Integration (1Password Vault Discovery)

Administrators can connect a dedicated **read-only** technical vault (e.g. `AgentLB-Pool`) so `agent-lb` can discover Claude, OpenAI/Codex, and Google/AGY entries, safely live-test API keys and OAuth tokens, compare them against the active pool, and recommend which accounts are worth adding or refreshing.

### Connection Modes
1. **1Password CLI (`op`) + Service Account Token (recommended for bare-metal / systemd):**
   - Install `op` CLI on the `agent-lb` host.
   - Create a **1Password Service Account** granted **Read Items** permission **only** on your dedicated technical vault (`AgentLB-Pool`). Never grant access to personal or primary vaults.
   - Provide `OP_SERVICE_ACCOUNT_TOKEN` via environment / `systemd` `EnvironmentFile` (mode `0600`) or save it in **Dashboard → Workstations & Keys → Password Manager Integration (1Password)**.
   - `agent-lb` spawns `op` directly (`shell: false`) with a minimal environment and never passes the token in `argv`.
2. **1Password Connect Server (recommended for Docker / Kubernetes):**
   - Point `config.vault.mode` to `"connect"` with `connectUrl` (`OP_CONNECT_HOST`) and a read-only `connectToken` (`OP_CONNECT_TOKEN`) scoped to your technical vault.
   - HTTPS is enforced by default; enable `allowPrivateConnect` only for internal LAN/Docker Connect servers (cloud metadata IPs like `169.254.169.254` remain blocked unconditionally).

### Credential Behavior & Security Boundaries
- **API keys (`sk-ant-api*`, `sk-proj-*`) & OAuth tokens (`access_token` / `refresh_token`)**: safely live-probed against lightweight metadata endpoints (`/v1/models`, `/backend-api/wham/usage`) and importable in 1 click directly on the server (raw secrets never leave the server to the browser).
- **Plain `email + password` entries**: cataloged and diffed against your active pool as `needs_oauth` with a 1-click shortcut to the official OAuth login flow. `agent-lb` **never** automates password logins or bypasses CAPTCHA/anti-bot checks.
- **Redaction & RBAC**: All `/api/vault/*` endpoints require the `admin` role + same-origin CSRF check, return `Cache-Control: no-store`, and all vault tokens are scrubbed from logs and redacted backups.
