# Security Policy

## Supported Versions

Security fixes are released on the latest `main` / `v2.x` line:

| Version | Supported |
|---|---|
| `2.x` (latest) | ✅ Yes |
| `< 2.0` | ❌ No |

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Please report vulnerabilities privately using **GitHub Security Advisories**:
- https://github.com/tomaasz/agent-lb/security/advisories/new

Include as much of the following as possible:
- Affected component or endpoint (e.g., proxy auth gate, dashboard CSP/cookie handling, `/setup/*` installer, MITM handler, AGY storage).
- Minimal reproduction steps or proof-of-concept request (redact all real tokens, API keys, and private domains).
- Expected vs. actual security boundary behavior and impact assessment.

### Response & Disclosure Timeline
- **Acknowledgement:** within 72 hours.
- **Triage & fix target:** critical/high issues are prioritized for immediate patch releases.
- **Coordinated disclosure:** once a fix is published, we credit reporters (if desired) in the release notes and advisory.

## Operator Security Boundaries

Before filing a report, note the documented deployment boundaries in [`docs/self-hosting.md`](docs/self-hosting.md) and [`docs/audit-hardening.md`](docs/audit-hardening.md):
- Never enable `proxy.trustLoopback: true` or `proxy.trustTailnet: true` behind a reverse proxy.
- Scope `proxy.trustedProxies` strictly to your reverse-proxy IP/CIDR (never `0.0.0.0/0` or `::/0`).
- Always configure `proxy.allowedHosts` and `proxy.webAuth.publicUrl` when exposing behind HTTPS.
- Treat `agent-lb.json`, `agent-lb.agy-accounts.json`, and optional MITM CA keys (`~/.config/agent-lb-ca/`) as `0600` root-sensitive secrets.
