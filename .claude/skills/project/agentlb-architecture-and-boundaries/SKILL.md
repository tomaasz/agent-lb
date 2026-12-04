---
name: agentlb-architecture-and-boundaries
description: Enforce AgentLB zero-dependency ESM/CJS/browser boundaries, argument-array subprocess safety, supply-chain SHA-256 pins, and transactional installers.
---
# agentlb-architecture-and-boundaries

Apply these verified v2.2 architectural invariants across `package.json`, `eslint.config.js`, `src/dashboard.js`, `security/semgrep.yml`, `docker/Dockerfile`, `setup/*`, and `clients/*`.

## Zero Runtime Dependencies & Module Boundaries
- Maintain ZERO external runtime npm dependencies in `package.json` (`devDependencies` stays strictly limited to the ESLint toolchain) and zero build step.
- `src/` and `test/` use pure Node.js ESM (`"type": "module"`) with `node:` built-in specifiers and explicit `.js` import extensions.
- `setup/*.js` stay CommonJS (`setup/package.json`) for standalone workstation bootstrap portability.
- `src/dashboard/client/*.js` use `sourceType: "script"` with `globals.browser`, assembled into SHA-256 CSP HTML by `src/dashboard.js` and linted via `npm run lint` (`eslint . --max-warnings=0`).

## Subprocess Safety
- Spawn subprocesses exclusively via argument-array `execFile` / `execFileSync` (or `spawn` without a shell).
- NEVER use `exec`, `execSync`, `shell: true`, or shell `command -v` wrappers; enforced repository-wide by `security/semgrep.yml` and `test/subprocess-security.test.js`.

## Supply-Chain & Transactional Installer Invariants
- Keep the `docker/Dockerfile` base image pinned by immutable digest (`node:24-alpine@sha256:...`) and pin every GitHub Actions `uses:` step to a 40-character commit SHA.
- Whenever `clients/agylb.py` or `clients/install_agylb.py` changes, update `EXPECTED_SHA256` in lockstep in BOTH `setup/agylb-setup.sh` and `setup/agylb-setup.ps1` (keep `setup/agylb-setup.ps1` PowerShell 5.1 compatible with NO UTF-8 BOM).
- Keep `autoUpdate` notify-only by default (never silently execute remote updates).
- Multi-file installer updates MUST run inside transactional rollback (`withFileTransaction` in Node installers / `TX_DIR` `trap` in shell installers) using private `0o700` temp directories, atomic writes, `0o600` credential/backup permissions, and credential passing via stdin or env (never CLI argv).

## Verification
```bash
npm run test:coverage && npm run lint
node --import ./test/support/isolate-config.js --test \
  test/supply-chain-pins.test.js \
  test/subprocess-security.test.js \
  test/setup-hardening.test.js \
  test/dashboard-modules.test.js
```
