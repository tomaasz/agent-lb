<div align="right">
  <strong>🌐 Language:</strong>
  <a href="README.md"><strong>English</strong></a> |
  <a href="README.pl.md">Polski</a>
</div>

# ⚖️ agent-lb

> **Universal Multi-Account Load Balancer, Quota Rotator & Modern Web Dashboard for Claude Code & OpenAI Codex CLI.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org)
[![Docker](https://img.shields.io/badge/docker-ready-blue.svg)](docker/Dockerfile)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](package.json)

`agent-lb` acts as an intelligent proxy between your coding tools ([Claude Code](https://claude.ai/claude-code), [VS Code Claude Extension](https://marketplace.visualstudio.com/items?itemName=Anthropic.claude-code), OpenAI Codex CLI, Cursor, Roo Code) and upstream providers (Anthropic, OpenAI). It pools multiple Claude (Max, Pro, Team, API-key) and OpenAI Codex accounts and automatically rotates traffic when limits are approached — preventing interruptions and 429 quota exhaustion.

---

## 🌟 Key Features

- **⚡ Multi-Account Pooling & Adaptive Rotation**: Pools multiple Anthropic & OpenAI Codex accounts and rotates before hitting 5-hour session or 7-day weekly rate limits (customizable threshold, default 98%).
- **🧠 OpenAI Codex & Anthropic Claude Dual Support**: Full proxy support for both Anthropic Claude (`/v1/messages`) and OpenAI Codex / ChatGPT (`/backend-api/codex`, `/backend-api/wham`, `/v1/responses`, `/v1/chat/completions`), with seamless OAuth PKCE and API key management.
- **⚖️ Max-Min Fair-Share Stream Admission**: Prevents interactive coding sessions from being starved by concurrent batch workloads or background autonomous agents (e.g. Hermes) by dynamically throttling aggressive consumers.
- **⏰ Smart Keep-Warm & Working Hours Planner**: Keeps sessions responsive before the workday begins, while automatically standing down on nights and weekends to conserve precious 5-hour and 7-day quota limits.
- **🛡️ Tool Call Deduplication & Replay Safety**: Tracks non-idempotent side-effect tool calls (file edits, bash execution) with deterministic fingerprinting, preventing duplicate executions during network hiccups and client retries.
- **📊 Real-time Web Dashboard**: Responsive web UI (`/dashboard`) monitoring account status, prepaid balances, active connections, token usage, provider badges, and client keys with live WebSocket & SSE updates.
- **🔄 In-Dashboard 1-Click OAuth Re-login**: Re-authenticate expired Anthropic or OpenAI Codex accounts directly through the web UI using OAuth flows without touching the server CLI.
- **🛠️ Zero-Config Client Connectors**: Instant 1-line setup scripts for Linux, macOS, WSL, and Windows PowerShell that configure Claude Code CLI, Codex CLI, and VS Code, handling OAuth credential backups and conflict prevention automatically.
- **👥 Multi-Tenant Client Keys & USD Budgets**: Generate independent access keys (`tc-...`) with per-key token metrics, daily/monthly USD budget caps (`maxDailyUsd`/`maxMonthlyUsd`), provider access controls (`allowedProviders`), rate limits, and CSV/JSON billing allocation exports.
- **🔐 Enterprise Ops Security & Multi-Admin RBAC**: Scoped dashboard roles (`admin`, `operator`, `viewer`) with instant per-user session revocation, live audit trail, optional AES-256-GCM envelope encryption at rest for `agent-lb.json`, redacted backup exports, and automated Backup Drill verification.
- **🗝️ Password Manager Vault Discovery (1Password)**: Connect a read-only technical vault via 1Password CLI Service Account (`op`) or 1Password Connect Server to scan Claude, OpenAI/Codex, and Google entries, live-test keys/tokens, rank accounts worth adding to the pool, and onboard in 1 click (direct server-side import or guided OAuth).
- **📱 Native Android 17 Companion App (`android/`)**: Manage multiple Agent LB servers with Keystore AES-256-GCM storage, Home Screen AppWidget, server `AlertEngine` background notifications, live Request/Failover Inspector, billing report sharing, and SHA-256 verified self-updates.
- **🪶 Zero External Dependencies**: 100% pure Node.js built-ins (`http`, `https`, `crypto`, `net`). Extremely lightweight, starts in milliseconds.
- **🔒 Secure by Default**: Automatic loopback and Tailscale Tailnet bypass, constant-time API key comparisons, strict Content Security Policy (CSP), and zero secrets in git.
- **🐳 Docker & systemd Ready**: Out-of-the-box Docker container and native systemd service integration.

---

## 🏗️ Architecture

```mermaid
flowchart TD
    subgraph Clients["Developer Workstations & Agents"]
        C1["Claude Code CLI (Linux/macOS)"]
        C2["VS Code Extension (Windows)"]
        C3["OpenAI Codex CLI"]
        C4["Batch / Background Agents (Hermes)"]
    end

    subgraph Proxy["AgentLB Proxy & Dashboard (Port 3456)"]
        Gate["API Key & Tailscale Gate"]
        FairShare["Max-Min Fair Share Admission"]
        Dedupe["Tool Call Dedupe & Replay Guard"]
        Router["Smart Quota Rotator"]
        Warmer["Working Hours Keep-Warm Planner"]
        Dash["Web Dashboard & Admin API"]
        Gate --> FairShare
        FairShare --> Dedupe
        Dedupe --> Router
        Warmer -.->|Pre-warm| Router
        Gate --> Dash
    end

    subgraph Upstream["Upstream Providers"]
        A1["Account 1 (Claude Max - Active)"]
        A2["Account 2 (Claude Pro - Standby)"]
        A3["Account 3 (Prepaid API Key)"]
        A4["Account 4 (OpenAI Codex OAuth / API Key)"]
    end

    C1 -->|ANTHROPIC_BASE_URL| Gate
    C2 -->|Proxy URL| Gate
    C3 -->|CODEX_BASE_URL| Gate
    C4 -->|x-api-key / Bearer| Gate
    Router -->|Live Token Injection| A1
    Router -.->|Failover on Quota| A2
    Router -.->|Fallback| A3
    Router -.->|Codex Traffic| A4
```

---

## 🚀 Quick Start (Server Setup)

### Option 1: Quick Run with Git (Recommended)

Requires **Node.js 20+**:

```bash
git clone https://github.com/tomaasz/agent-lb.git
cd agent-lb

# Start interactive TUI server
npm start

# Or run headless daemon (recommended for servers)
node src/index.js headless
```

On first startup, `agent-lb` automatically creates a `0600` config file with a random master admin API key and prints a masked summary (keeping logs secret-free):

```text
Created config at ~/.config/agent-lb.json (mode 0600, Admin Key: tc-a...xyz9 — read full key from proxy.apiKey)
Web Dashboard: http://localhost:3456/dashboard
```

Read the full initial key from `proxy.apiKey` in your config file (or start from [`config.example.json`](config.example.json) / [`.env.example`](.env.example)).

### Option 2: Docker & Docker Compose (5-Minute Self-Hosting)

```bash
git clone https://github.com/tomaasz/agent-lb.git
cd agent-lb
cp .env.example .env

# Bootstraps /data/agent-lb.json automatically on a non-root named volume
docker compose -f docker/docker-compose.yml --env-file .env up -d

# Verify healthy status and retrieve your generated master admin key
docker compose -f docker/docker-compose.yml ps
docker compose -f docker/docker-compose.yml exec agent-lb \
  node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.env.AGENT_LB_CONFIG,"utf8")).proxy.apiKey)'
```

> 📖 **Full production guide:** See [**`docs/self-hosting.md`**](docs/self-hosting.md) for **Caddy**, **Nginx**, and **Traefik** TLS reverse-proxy templates (`docker/caddy/`, `docker/nginx/`, `docker/traefik/`), `/data` backup & restore, RBAC, and the security threat model.

### Option 3: Systemd Service (Linux)

Install as a background systemd user service:

```bash
mkdir -p ~/.config/systemd/user
cat << 'EOF' > ~/.config/systemd/user/agentlb.service
[Unit]
Description=AgentLB Multi-Account Proxy Service
Documentation=https://github.com/tomaasz/agent-lb
After=network.target

[Service]
Type=simple
WorkingDirectory=%h/agent-lb
ExecStart=/usr/bin/node %h/agent-lb/src/index.js headless
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now agentlb
```

---

## 💻 Client Setup (Connecting Developers)

Connecting developer workstations takes a single command. The server dynamically bakes its address into the installer script and offers a **unified all-in-one installer** supporting both **Claude Code CLI** and **OpenAI Codex CLI** (alongside their official VS Code extensions):

### All-in-One Setup (Claude Code + OpenAI Codex + VS Code)

#### Linux / macOS / WSL:

```bash
# Interactive (prompts for client key):
curl -fsSL http://your-server:3456/setup.sh | bash

# Non-interactive with station key:
curl -fsSL http://your-server:3456/setup.sh | bash -s -- --key tc-YOUR_STATION_KEY
```

#### Windows (PowerShell):

```powershell
# Interactive (prompts for client key):
& ([scriptblock]::Create((irm http://your-server:3456/setup.ps1)))

# Non-interactive with station key:
& ([scriptblock]::Create((irm http://your-server:3456/setup.ps1))) -Key tc-YOUR_STATION_KEY
```

> **WSL Detection on Windows**: When run under Windows PowerShell, `setup.ps1` automatically detects any installed WSL distributions (e.g., Debian, Ubuntu) and prints the exact command to configure your WSL environment as well.

#### Installer Options & Flags:

- `--key <KEY>` / `-Key <KEY>`: Provide the client workstation key directly.
- `--url <URL>` / `-Url <URL>`: Override the proxy server URL (e.g. `https://agentlb.yourdomain.com`).
- `--test` / `-Test`: Run diagnostic connection and authentication tests without altering settings.
- `--no-install`: Skip automatic installation/upgrade of npm packages (`@anthropic-ai/claude-code`, `@openai/codex`).
- `--with-agy`: Also install agybridge (local AGY, see below).
- `--uninstall` / `-Uninstall`: Remove proxy environment configurations and restore backed-up config files.

---

### What the client installers do automatically:

1. **Environment check & auto-installation**: Verifies Node.js & npm; automatically installs `@anthropic-ai/claude-code` and `@openai/codex` CLI globally if missing.
2. **Auth verification**: Verifies connection and key validity live against the server (`/v1/models` and `/backend-api/codex/models`).
3. **Clean configuration & OAuth conflict prevention**: Backs up existing configs (`.bak`) and prevents OAuth _"Auth conflict"_ errors.
4. **Tool configuration**: Configures `~/.claude/settings.json` (Claude Code) and `~/.codex/config.json` / `config.toml` (OpenAI Codex CLI 0.14+).
5. **VS Code extensions**: Configures official VS Code extensions for both Claude Code and OpenAI Codex.
6. **Persistence**: Saves proxy settings to shell profiles (`~/.bashrc`, `~/.zshrc`, `~/.config/agent-lb.env`) or the Windows User Registry. When `~/.claude/.credentials.json` contains a Claude OAuth session, the installer keeps Claude Code in subscription mode by removing conflicting `ANTHROPIC_API_KEY` and injecting `ANTHROPIC_CUSTOM_HEADERS=x-api-key: <proxy-key>`. The load balancer consumes this header and transparently attaches upstream account credentials.

The proxy does not set a Claude token or context-window value. It forwards `max_tokens`, messages, cache controls, and compaction requests unchanged. `proxy.maxBodyBytes` is only a memory-safety cap on the serialized HTTP body (64 MiB by default, `0` for an explicit unlimited setting); it is not a token limit. Increase it for unusually large multimodal payloads, for example:

```json
{
  "proxy": { "maxBodyBytes": 268435456 }
}
```

---

### Live model discovery

Model discovery (`/v1/models`, `/models`, and the Codex model endpoints) reads Claude and OpenAI catalogs from enabled accounts and combines their available model IDs. It refreshes on demand every 5 minutes; successful refreshes replace retired models. Discovery waits at most 2 seconds while refreshes continue in the background (upstream timeout: 10 seconds). During transient failures the last successful result is retained for at most 15 minutes; HTTP 401/403 clears that account's cached models. The response's `catalog` field indicates stale or unavailable sources. No Claude/OpenAI accounts means no advertised Claude/OpenAI models. The dashboard's Test Chat uses this same catalog.

For Codex subscription accounts, model discovery forwards `client_version` (or the version from the Codex user agent). Other clients use `config.models.codexClientVersion`, defaulting to `0.165.0`; update this setting when a newer Codex client protocol is required. OpenAI API-key accounts use `/v1/models` instead. A listed model does not guarantee that every account supports it or that quota is currently available.

### AGY (Antigravity CLI) via agybridge

For interactive AGY with the shared Google account pool, use
[`agylb`](clients/README.md). It keeps conversations in persistent profiles
and asks before starting a new conversation on another account after quota exhaustion.

AGY (Gemini models) is **optional** and works through the proxy for any client with the same key as Claude/Codex. When enabled, the agent-lb server requires [agybridge](https://github.com/tomaasz/agybridge) installed (default command name `agybridge`; override with `config.agy.bridgeCommand`; optionally `config.agy.homesDir` and `config.agy.accountsPath`). If `agybridge` is not installed or no Google accounts are configured, AGY stays cleanly disabled and Claude/Codex proxying runs without it. Add Google accounts in the dashboard (Accounts → AGY → *Log in a Google account*); the pool picks the account and switches to the next one when quota runs out before the first answer token. Models are listed live from `agy models` (Gemini only), each effort level is its own model in `/v1/models`; the `agy` and `agy-fast` aliases are still accepted but hidden from the list. `hermes-setup.sh` adds these `gemini-*` models to the `agentlb` provider.

Gemini catalogs are discovered separately for each enabled Google account. Access can differ by subscription or other account entitlements: the public model list is their union, routing skips accounts whose catalog does not contain the requested model, and the Test button selects a model from the tested account. Account cards show their individual model IDs. Catalogs refresh every 5 minutes on demand and expire after 15 minutes without a successful refresh; credential or subscription changes invalidate the account's catalog. Availability is taken from `agy models`, never inferred from a hard-coded Pro/Ultra tier mapping.

Honest costs: each request starts one `agy` process (~10 s, ~13k prompt tokens), up to 2 requests run at once per account, and the first reply arrives as a single chunk after keep-alive comments.

**Station mode (unchanged).** You can still run AGY locally on a workstation, on the Google account logged into `agy` there, through agybridge:

```bash
curl -fsSL https://agentlb.yourdomain.com/agy-setup.sh | bash
# or together with the main installer:
curl -fsSL https://agentlb.yourdomain.com/setup.sh | bash -s -- --key <KEY> --with-agy
```

The script checks Python 3.11+ and the `agy` CLI, installs agybridge into its own virtualenv (reusing an existing checkout in `~/agybridge`, otherwise `~/.local/share/agybridge`), generates a local server token in `~/.config/agybridge/agybridge.env` (mode 600, never printed), starts `agybridge serve` on `127.0.0.1:8791` as a systemd user service, and wires up whatever is installed: the Hermes AGY plugin (symlink; run `hermes-setup.sh` afterwards to add the `agy` / `agy-fast` providers), an `agy` provider in OpenCode and OpenClaw, and an `agybridge` MCP server in Claude Code. It is idempotent; re-run it to update. Flags: `--dir`, `--ref`, `--port`, `--no-service`, `--no-hermes`, `--no-opencode`, `--no-claw`, `--no-claude`. Logging in to `agy` itself is a one-time manual step.


**Google accounts pool.** Log AGY's Google accounts in from the dashboard (Accounts → AGY → *Log in a Google account*): the proxy runs `agy` in a throwaway home, shows Google's consent link with the account chooser, and takes the code from `antigravity.google` (AGY waits 60 s for it). Accounts are stored in `agent-lb.agy-accounts.json` next to the config (mode 600, tokens never shown in the dashboard). Stations running agybridge with a station key (`agy-setup.sh --key`) fetch their account from `GET /agy/credential` and report a spent quota to `POST /agy/quota`; the proxy then hands out the next account with free quota. Pin, disable, reorder or clear a quota from the dashboard. Credentials are only handed to unrestricted station keys with explicit `allowCredentialRelay: true` (enable it on the station card). New application keys are API-only. Central account storage supports optional AES-256-GCM encryption via `agy.encryptionKeyPath`; see [AGY hardening and recovery](docs/agy-hardening.md) for migration, model quotas and queue limits.

### T3 Code (`pingdotgg/t3code`)

#### Private Codex accounts for Herdr and T3 Code

Create a dedicated client key for your Herdr and T3 Code sessions, such as
`tomasz-dev`. Add `"allowedClients": ["tomasz-dev"]` to the existing Codex
account entry in `config.accounts` and reload AgentLB. These are exact names
from `proxy.clientKeys[].name`. List multiple names to allow separate device
keys. Configure Codex in Herdr and T3 Code to send the dedicated client key.
Give applications such as Akta their own keys.

AgentLB enforces the list for direct account pins and fallback routing as well
as regular requests. OAuth tokens stay on the server and the account export API
refuses restricted accounts. Omit `allowedClients` for standard access or use
`[]` to exclude the account for every client. Reserve the administrator key for
management, including configuration and client key management.

AgentLB includes native integration with [T3 Code](https://github.com/pingdotgg/t3code):

```bash
# Linux / macOS / WSL (prompts for key or reads AGENT_LB_API_KEY):
curl -fsSL https://agentlb.yourdomain.com/t3code-setup.sh | bash

# Optional: create dedicated AgentLB provider instances instead of updating defaults:
curl -fsSL https://agentlb.yourdomain.com/t3code-setup.sh | bash -s -- --instance-prefix agentlb
```

```powershell
# Windows (PowerShell):
& ([scriptblock]::Create((irm https://agentlb.yourdomain.com/t3code-setup.ps1)))
```

What the T3 Code connector configures (transactional with backup & rollback, mode `0600`):
- **Provider instances (`~/.t3/userdata/settings.json`)**: wires `claudeAgent` (respecting OAuth vs API-key mode) and `codex` (plus `~/.claude/settings.json`, `~/.codex/config.json` / `config.toml`, and OpenCode if present).
- **Text Generator (`textGenerators.agentlb`)**: registers an OpenAI-compatible generator at `<URL>/v1` for fast thread titles, commit messages, and PR descriptions.
- **Live Usage Limits (`GET /api/t3code/usage`)**: registers an HTTP Quota Source (`usageLimitSources.agentlb`) conforming to T3 Code's v1 HTTP quota contract (`{ version: 1, accounts: [...] }`). It reports privacy-safe aggregated 5-hour and 7-day pool utilization for providers permitted by the station key (`allowedProviders`), plus the station key's own daily/monthly USD budget caps if configured. Optional query parameters `?claudeInstanceId=...&codexInstanceId=...&agyInstanceId=...` bind bars to custom T3 provider instance IDs. Restart T3 Code (`t3 service restart` or reopen the desktop app) after running the script so T3 moves inline keys into its secret store.

---

## 🖥️ Web Dashboard

Access the interactive dashboard at:

```text
http://your-server:3456/dashboard
```

**Grok**. In the dashboard, choose **Add account** in the Grok column and sign in. That stores a Grok subscription account, the same idea as Claude, Codex and AGY — not an xAI API key. Point an OpenAI-compatible client at `http://your-server:3456/v1` and select a `grok-*` model. Those models are served only by signed-in Grok accounts.

### Dashboard Features:

- **Accounts Overview**: Real-time status badges (`active`, `idle`, `rate-limited`, `error`, `needs-relogin`), provider indicator (`Anthropic` / `OpenAI Codex`), 5h session and 7d weekly quota gauges, and prepaid account balances ($ / credits).
- **1-Click OAuth Login & Re-login**: Add new Anthropic or OpenAI Codex accounts or refresh expired sessions directly from your browser.
- **Client Access Keys**: Create, copy, rotate, and revoke client API keys (`tc-...`) with usage stats (requests, tokens) and granular provider restrictions (`allowedProviders: ["anthropic", "codex"]`).
- **Client Connect Wizard**: Copy pre-filled setup commands for Linux, macOS, Windows, VS Code, and Codex CLI.
- **Manual Overrides**: Toggle accounts on/off, adjust priority levels, or manually switch active accounts.

---

## 🛡️ Reverse Proxy & Tailscale

`AgentLB` supports reverse proxies and **Tailscale**. Keep `proxy.trustLoopback` and `proxy.trustTailnet` false behind a reverse proxy. Every client must send its own key; management endpoints require the administrator key. See [security and deployment notes](docs/audit-hardening.md).

### Tailscale Tailnet Authentication

Tailnet address exemptions are disabled by default. An explicit `proxy.trustTailnet: true` only admits direct Tailnet peers for inference; it never grants administrator access and never trusts forwarded identity headers. Configure allowed hostnames via environment variable:

```bash
export AGENT_LB_HOST="agentlb.your-tailnet.ts.net"
```

### Caddy Configuration Example

```caddy
claude.your-domain.com {
    reverse_proxy localhost:3456 {
        header_up -X-From-Tailnet
        header_up Host {host}
        header_up X-Real-IP {remote_host}
        header_up X-Forwarded-Proto {scheme}
    }
}
```

### Nginx Configuration Example

```nginx
server {
    listen 443 ssl http2;
    server_name claude.your-domain.com;

    location / {
        proxy_pass http://127.0.0.1:3456;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-From-Tailnet "";
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

---

## ⚙️ Configuration Reference

Configuration is stored in `~/.config/agent-lb.json` (mode `0600`). See [`config.example.json`](config.example.json) for the full canonical schema.

```json
{
  "switchThreshold": 0.98,
  "proxy": {
    "port": 3456,
    "host": "127.0.0.1",
    "apiKey": "tc-adm_your_admin_secret",
    "trustLoopback": false,
    "trustTailnet": false,
    "allowedHosts": ["localhost", "127.0.0.1", "claude.your-domain.com"],
    "clientKeys": [
      {
        "name": "developer-alice",
        "key": "tc-alice_key_xxxx",
        "allowedProviders": ["anthropic", "codex"],
        "maxDailyUsd": 25,
        "maxMonthlyUsd": 300
      },
      {
        "name": "hermes-agent",
        "key": "tc-agent_key_yyyy",
        "allowedProviders": ["anthropic"]
      }
    ],
    "fairShare": {
      "enabled": true,
      "totalSlots": 8,
      "minGuaranteed": 1
    },
    "workingHours": {
      "enabled": true,
      "days": [1, 2, 3, 4, 5],
      "startHour": 8,
      "endHour": 19,
      "timezone": "UTC",
      "prewarmMinutes": 15
    },
    "toolDedupe": {
      "enabled": true,
      "ttlMs": 300000
    }
  },
  "accounts": []
}
```

### Advanced Settings:

- **`fairShare`**: Dynamic max-min fair allocation of concurrent streaming slots across active client keys. Guarantees that interactive developers never get starved by background autonomous agents (like Hermes or AutoGPT).
- **`workingHours`**: Keep-warm scheduler that warms up sessions 15 minutes before developers start their workday, while automatically sleeping on nights and weekends to prevent wasting 5-hour and weekly quota caps.
- **`toolDedupe`**: Safe idempotency filter for non-idempotent tool calls (e.g. bash commands, file writes, git operations). Detects duplicate calls from network disconnects within TTL window.

### Environment Variables

| Variable                                  | Description                        | Default                   |
| ----------------------------------------- | ---------------------------------- | ------------------------- |
| `AGENT_LB_PORT` (or `CLAUDE_LB_PORT`)     | Port to bind proxy server          | `3456`                    |
| `AGENT_LB_HOST` (or `CLAUDE_LB_HOST`)     | Host address or domain allowed     | `0.0.0.0`                 |
| `AGENT_LB_CONFIG` (or `CLAUDE_LB_CONFIG`) | Custom path to config file         | `~/.config/agent-lb.json` |
| `AGENT_LB_URL` (or `CLAUDE_LB_URL`)       | Base URL used by installer scripts | Dynamic detection         |

---

## 💡 Inspiration & Origins

**AgentLB** (`agent-lb`) originated as an evolution and major expansion of the `claude-lb` concept by [KarpelesLab](https://github.com/KarpelesLab/agentlb) (originally built for pooling Claude Code accounts).

Over time it grew into a universal multi-provider gateway for interactive developers and autonomous coding agents:

- **Multi-Provider Support:** First-class routing across Anthropic Claude, OpenAI Codex / ChatGPT (OAuth PKCE and API keys), optional Google AGY pools, Grok subscriptions, BYOK gateways, and fail-closed US-VPN **Meta Muse** multi-account orchestration (see [`docs/muse-provider.md`](docs/muse-provider.md)).
- **Fair-Share Admission & Smart Routing:** Max-min fair-share concurrency control, per-`(account, modelFamily)` circuit breakers, EWMA/p95 latency penalties, soft draining, and per-client USD budget enforcement.
- **Keep-Warm & Deduplication:** Working-hours keep-warm scheduling and deterministic tool-call replay protection.
- **Enterprise Ops & Mobile Companion:** Strict-CSP WCAG 2.1 AA Web Dashboard with live SSE Request Inspector, 24h/7d SVG analytics, billing CSV/JSON exports, multi-admin RBAC + audit trail, optional AES-256-GCM config encryption, and a native Android 17 companion app (`android/`).

---

## ⚠️ Non-Affiliation & Operator Responsibility

`agent-lb` is an independent open-source project and is **not affiliated with, endorsed by, sponsored by, or officially connected to Anthropic, OpenAI, or Google**. Claude, OpenAI, Codex, ChatGPT, Google, Gemini, and Antigravity are trademarks of their respective owners.

Each self-hosting operator is solely responsible for:
- Complying with the Terms of Service, Acceptable Use Policies, and billing/rate-limit rules of every upstream provider configured in their instance.
- Securing their deployment (HTTPS reverse proxy, `allowedHosts`, `trustedProxies`, `0600` config permissions, encrypted backups, and keeping `trustLoopback` / `trustTailnet` disabled behind reverse proxies — see [`docs/self-hosting.md`](docs/self-hosting.md) and [`SECURITY.md`](SECURITY.md)).

---

## 📄 License

MIT © [KarpelesLab](https://github.com/KarpelesLab/agentlb) & [Tomasz](https://github.com/tomaasz) — see [`LICENSE`](LICENSE).
