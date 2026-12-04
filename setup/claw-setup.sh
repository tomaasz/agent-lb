#!/usr/bin/env bash
# claw-setup.sh — Konfigurator providera AgentLB w Claw / OpenClaw
#
# Dodaje providera 'agentlb' do ~/.openclaw/openclaw.json
#
# Użycie:
#   curl -fsSL https://agent-lb.example.com/claw-setup.sh | bash -s -- --key <KLUCZ_STACJI>
#   ./setup/claw-setup.sh --key <KLUCZ_STACJI> --url https://agent-lb.example.com

set -eu

# Configuration files and backups contain API keys.
umask 077

URL="${AGENT_LB_URL:-${AGENTLB_URL:-__AGENT_LB_URL__}}"
KEY="${AGENT_LB_API_KEY:-${AGENTLB_API_KEY:-${OPENAI_API_KEY:-}}}"

while [ $# -gt 0 ]; do
  case "$1" in
    --url) URL="${2%/}"; shift ;;
    --key) KEY="$2"; shift ;;
    -h|--help)
      echo "Użycie: $0 [--key KLUCZ] --url URL"
      exit 0
      ;;
    *) echo "Nieznany argument: $1" >&2; exit 2 ;;
  esac
  shift
done

# __AGENTLB_COMMON_SH_BEGIN__
_AGENTLB_COMMON_SH=""
_AGENTLB_SCRIPT_PATH="${BASH_SOURCE[0]:-}"
if [ -n "$_AGENTLB_SCRIPT_PATH" ] && [ -f "$_AGENTLB_SCRIPT_PATH" ]; then
  case "$_AGENTLB_SCRIPT_PATH" in
    */*) _AGENTLB_COMMON_SH="${_AGENTLB_SCRIPT_PATH%/*}/lib/common.sh" ;;
    *) _AGENTLB_COMMON_SH="lib/common.sh" ;;
  esac
fi
if [ -n "$_AGENTLB_COMMON_SH" ] && [ -f "$_AGENTLB_COMMON_SH" ]; then
  # shellcheck disable=SC1090,SC1091
  . "$_AGENTLB_COMMON_SH"
else
  echo "BŁĄD: Brak biblioteki setup/lib/common.sh (uruchom z repo lub pobierz przez serwer AgentLB)." >&2
  exit 1
fi
# __AGENTLB_COMMON_SH_END__

agentlb_require_url "$URL"
agentlb_ensure_key "$0"

CLAW_DIR="$HOME/.openclaw"
mkdir -p "$CLAW_DIR"
CONFIG_FILE="$CLAW_DIR/openclaw.json"

agentlb_backup_file "$CONFIG_FILE"

if command -v node >/dev/null 2>&1; then
  AGENTLB_SETUP_CONFIG_FILE="$CONFIG_FILE" AGENTLB_SETUP_URL="$URL" AGENTLB_SETUP_KEY="$KEY" node - << 'EOF'
const fs = require('fs');
const path = process.env.AGENTLB_SETUP_CONFIG_FILE;
let cfg = {};
if (fs.existsSync(path)) {
  cfg = JSON.parse(fs.readFileSync(path, 'utf8'));
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('Configuration must be a JSON object');
}
cfg.models = cfg.models || {};
cfg.models.providers = cfg.models.providers || {};
cfg.models.providers.agentlb = {
  baseUrl: process.env.AGENTLB_SETUP_URL + "/v1",
  api: "openai-completions",
  apiKey: process.env.AGENTLB_SETUP_KEY
};
if (fs.existsSync(path)) fs.chmodSync(path, 0o600);
fs.writeFileSync(path, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
EOF
elif command -v python3 >/dev/null 2>&1; then
  AGENTLB_SETUP_CONFIG_FILE="$CONFIG_FILE" AGENTLB_SETUP_URL="$URL" AGENTLB_SETUP_KEY="$KEY" python3 - << 'EOF'
import os, json
path = os.environ["AGENTLB_SETUP_CONFIG_FILE"]
cfg = {}
if os.path.exists(path):
    with open(path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    if not isinstance(cfg, dict):
        raise ValueError("Configuration must be a JSON object")
if "models" not in cfg:
    cfg["models"] = {}
if "providers" not in cfg["models"]:
    cfg["models"]["providers"] = {}
cfg["models"]["providers"]["agentlb"] = {
    "baseUrl": os.environ["AGENTLB_SETUP_URL"] + "/v1",
    "api": "openai-completions",
    "apiKey": os.environ["AGENTLB_SETUP_KEY"]
}
if os.path.exists(path):
    os.chmod(path, 0o600)
with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
    json.dump(cfg, f, indent=2)
    f.write("\n")
EOF
fi

echo "Zaktualizowano konfigurację OpenClaw: $CONFIG_FILE"
echo "Gotowe! Uruchom: openclaw"
