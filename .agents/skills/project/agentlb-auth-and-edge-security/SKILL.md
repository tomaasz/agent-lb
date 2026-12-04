---
name: agentlb-auth-and-edge-security
description: Enforce AgentLB auth gates, HttpOnly admin sessions, native scrypt migration, TLS SMTP, trustedProxies, and /setup/* security invariants.
---
# agentlb-auth-and-edge-security

Apply these verified v2.2 security invariants whenever editing `src/access-control.js`, `src/server.js`, `src/web-auth.js`, `src/smtp-client.js`, or any dashboard/setup auth path.

## Loopback, Host, and Reverse-Proxy Gates
- `proxy.trustLoopback` defaults to `false` (fail-closed behind reverse proxies); never bypass key auth when forwarding headers (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`) are present.
- `isLocalHostHeader()` allows ONLY loopback literals plus explicit `config.proxy.allowedHosts` / `AGENT_LB_HOST`. Never hardcode third-party or operator domains.
- `tailnetExempt()` is direct, opt-in only (`proxy.trustTailnet: true`), never trusts forwarded headers, and enforces `proxy.tailnetDomains` when configured.
- `proxy.trustedProxies` CIDR matching (IPv4, IPv6, and `::ffff:` mapped addresses) parses the rightmost untrusted hop from `X-Forwarded-For` for `AuthAttemptLimiter`. Never honor spoofed forwarded headers from untrusted socket peers.
- Use `safeKeyEqual()` (`timingSafeEqual`) for all key comparisons and `maskSecret()` / `SENSITIVE_HEADER_NAMES` so credentials never appear in `/agent-lb/status` or logs.

## Password Auth, Cookie Sessions, and SMTP
- Password hashing uses native `node:crypto.scrypt` (`scrypt$N$r$p$salt$dk`) with lazy atomic migration from legacy `$2a$`/`$2b$` hashes; do not require `python3` or `py3-bcrypt` for normal auth.
- Browser admin login uses `POST /agent-lb/api/auth/login` issuing `HttpOnly` session cookies with an adaptive `Secure` flag (`shouldUseSecureCookie()`).
- NEVER persist `proxy.apiKey` or delegated client keys in `localStorage` or `sessionStorage`. Explicit key reveal uses `POST /agent-lb/api/keys/reveal` into volatile memory only and wipes it immediately on Logout.
- Password-reset mail (`src/smtp-client.js`) uses configurable TLS/STARTTLS SMTP and `publicUrl`; never hardcode private Tailnet IPs or personal sender email addresses.

## `/setup/*` Endpoint Hardening
- Strictly validate `X-Forwarded-Proto` and `X-Forwarded-Host` (or derive the origin from `config.proxy.publicUrl`) before embedding callback URLs in generated installer scripts.
- Serve installer scripts exclusively from the package `setup/` directory or explicit `config.proxy.setupDir`.
- Return HTTP `404` for unsupported tool extensions—never silently fall back to Claude's `setup.ps1` or `setup.js`.

## Verification
```bash
node --import ./test/support/isolate-config.js --test \
  test/dashboard-auth.test.js \
  test/trusted-proxies.test.js \
  test/setup-endpoint-security.test.js \
  test/web-auth.test.js \
  test/smtp-client.test.js
```
