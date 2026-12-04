# Contributing to `agent-lb`

Thank you for your interest in contributing to `agent-lb`!

## Architecture & Core Invariants

Before opening a pull request, please keep these locked repository invariants in mind:
- **Zero runtime npm dependencies:** `package.json` must keep zero runtime `dependencies`; all server code uses Node.js `>= 20` built-ins (`node:http`, `node:https`, `node:crypto`, `node:fs`, etc.).
- **Module format:** Pure ESM (`"type": "module"`) in `src/` and `test/`; CommonJS in `setup/` (`setup/package.json`).
- **Strict Dashboard CSP & XSS safety:** Zero build step; embedded dashboard modules under `src/dashboard/client/` must work under strict SHA-256 `Content-Security-Policy`, with zero `innerHTML` in `02..10` client modules and zero `eslint-disable` pragmas across `src/dashboard/client/*.js` (`test/dashboard-modules.test.js`).
- **Fail-closed security defaults:** Never hardcode private domains, default external URLs, or personal paths (`test/repo-sanitization.test.js` enforces this in CI). Never log raw API keys, cookies, or OAuth tokens.
- **Supply-chain pinning:** Every GitHub Actions `uses:` step must be pinned to a 40-character lowercase commit SHA, `docker/Dockerfile` must keep a digest-pinned base image, and `clients/agylb.py` edits must update `EXPECTED_SHA256` in `setup/agylb-setup.{sh,ps1}` (`test/supply-chain-pins.test.js`).

## Local Development Setup

```bash
git clone https://github.com/tomaasz/agent-lb.git
cd agent-lb
npm ci
```

Tests automatically isolate config paths via `test/support/isolate-config.js` so they never touch your personal `~/.config/agent-lb.json`.

## Required Verification Checks

Run all checks locally before submitting a pull request:

```bash
npm run lint
npm test
npm run test:coverage
bash -n setup/*.sh
python3 -B -m unittest discover -s clients -p 'test_*.py' -v
git diff --check
```

CI also enforces:
- Node.js 20, 22, 24, and 26 test matrix + blocking coverage threshold (`>= 80%` lines, `>= 70%` branches, and `FNH > 0` on critical modules and server/lib `src/`)
- `shellcheck -S warning setup/*.sh` and `ruff check clients/*.py`
- Semgrep (`security/semgrep.yml`), Gitleaks, `npm audit`, CycloneDX SBOM, and Trivy container scanning

## Pull Request Process

1. Keep PRs focused, small, and backed by regression tests.
2. Fill out the PR template checklist completely, including security/secret-handling verification.
3. Changes touching auth gates, credential storage, `setup/*`, MITM, or `.gitignore` require extra review scrutiny.
4. All participants must follow our [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
