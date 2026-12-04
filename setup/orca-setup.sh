#!/usr/bin/env bash
# orca-setup.sh — Konfigurator providera AgentLB w środowisku Orca (stablyai/orca)
#
# Orca jest otwartoźródłowym środowiskiem ADE (Agent Development Environment),
# które orkiestruje agenty (Claude Code, OpenAI Codex, OpenCode) w równoległych worktree.
#
# Niniejszy skrypt:
# 1. Konfiguruje profil zmiennych środowiskowych ~/.config/agent-lb.env
# 2. Aktualizuje ~/.claude/settings.json (zachowując nienaruszone hooki orkiestracji Orca)
# 3. Aktualizuje konfigurację OpenAI Codex (~/.codex/config.json oraz ~/.codex/config.toml)
# 4. Rejestruje providera 'agentlb' w ~/.config/opencode/opencode.json
# 5. Konfiguruje środowisko ADE Orca (~/.config/orca) oraz terminale PTY (~/.bashrc, ~/.zshrc)
#
# Użycie:
#   curl -fsSL https://agent-lb.example.com/orca-setup.sh | bash -s -- --key <KLUCZ_STACJI>
#   ./setup/orca-setup.sh --key <KLUCZ_STACJI> --url https://agent-lb.example.com

set -eu

URL="${AGENT_LB_URL:-${AGENTLB_URL:-__AGENT_LB_URL__}}"
KEY="${AGENT_LB_API_KEY:-${AGENTLB_API_KEY:-${OPENAI_API_KEY:-}}}"

while [ $# -gt 0 ]; do
  case "$1" in
    --url)
      [ $# -ge 2 ] || { echo "Brak wartości dla --url" >&2; exit 2; }
      URL="${2%/}"
      shift
      ;;
    --key)
      [ $# -ge 2 ] || { echo "Brak wartości dla --key" >&2; exit 2; }
      KEY="$2"
      shift
      ;;
    -h|--help)
      echo "Użycie: $0 [--key KLUCZ] --url URL"
      echo ""
      echo "Opcje:"
      echo "  --key KLUCZ   Klucz stacji roboczej AgentLB (tc-...)"
      echo "  --url URL     Adres URL instancji AgentLB (lub zmienna AGENT_LB_URL)"
      echo "  -h, --help    Wyświetla tę pomoc"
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

case "$KEY" in
  *$'\r'*|*$'\n'*)
    echo "BŁĄD: Klucz API zawiera niedozwolone znaki nowej linii (CR/LF)." >&2
    exit 1
    ;;
esac

case "$URL" in
  *$'\r'*|*$'\n'*|*'"'*|*'\\'*)
    echo "BŁĄD: Adres URL zawiera niedozwolone znaki (CR/LF, cudzysłów lub ukośnik odwrotny)." >&2
    exit 1
    ;;
esac

curl_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

curl_status_with_header() {
  local header_prefix="$1"
  local escaped_key status
  escaped_key="$(curl_escape "$KEY")"
  status="$(printf 'header = "%s%s"\n' "$header_prefix" "$escaped_key" \
    | curl -s -o /dev/null -w "%{http_code}" -m 10 -K - "$URL/v1/models" 2>/dev/null)" || status="000"
  [ -n "$status" ] || status="000"
  printf '%s' "$status"
}

echo "Sprawdzam połączenie z $URL..."
HTTP_STATUS="$(curl_status_with_header "Authorization: Bearer ")"
if [ "$HTTP_STATUS" != "200" ] && [ "$HTTP_STATUS" != "401" ] && [ "$HTTP_STATUS" != "403" ]; then
  HTTP_STATUS="$(curl_status_with_header "x-api-key: ")"
fi

if [ "$HTTP_STATUS" = "200" ]; then
  echo "OK — połączenie z AgentLB nawiązane pomyślnie."
else
  echo "Ostrzeżenie: Proxy zwróciło status HTTP $HTTP_STATUS, kontynuuję konfigurację..."
fi

# Prywatna transakcja wieloplikowa — w razie błędu w trakcie zapisu przywraca wszystkie wcześniejsze pliki.
TX_DIR="$(mktemp -d)"
chmod 700 "$TX_DIR"
TX_MANIFEST="$TX_DIR/manifest"
: > "$TX_MANIFEST"
TX_COMMITTED=0
TX_SEQ=0

file_mode() {
  local target="$1"
  local mode
  mode="$(stat -c '%a' "$target" 2>/dev/null || stat -f '%Lp' "$target" 2>/dev/null || echo 600)"
  printf '%s' "$mode"
}

tx_is_recorded() {
  local target="$1"
  local _ _2 _3 path
  while IFS=$'\t' read -r _ _2 _3 path; do
    if [ "$path" = "$target" ]; then
      return 0
    fi
  done < "$TX_MANIFEST"
  return 1
}

tx_record() {
  local target="$1"
  if tx_is_recorded "$target"; then
    return 0
  fi
  local existed=0 mode="600" snap="-"
  if [ -f "$target" ] && [ ! -L "$target" ]; then
    existed=1
    mode="$(file_mode "$target")"
    TX_SEQ=$((TX_SEQ + 1))
    snap="$TX_DIR/${TX_SEQ}.snap"
    cp "$target" "$snap"
    chmod 600 "$snap"
  elif [ -e "$target" ]; then
    existed=2
  fi
  printf '%s\t%s\t%s\t%s\n' "$existed" "$mode" "$snap" "$target" >> "$TX_MANIFEST"
}

tx_write_file_atomic() {
  local target="$1"
  local mode="$2"
  local src="$3"
  if [ -d "$target" ]; then
    echo "BŁĄD: Cel zapisu jest katalogiem (EISDIR): $target" >&2
    return 1
  fi
  local dir tmp
  dir="$(dirname "$target")"
  mkdir -p "$dir"
  tmp="$(mktemp "$dir/.agentlb-tmp-XXXXXX")"
  chmod "$mode" "$tmp" 2>/dev/null || true
  cp "$src" "$tmp"
  chmod "$mode" "$tmp" 2>/dev/null || true
  if ! mv -f "$tmp" "$target"; then
    rm -f "$tmp" 2>/dev/null || true
    return 1
  fi
}

rollback_tx() {
  local rc=$?
  if [ "$TX_COMMITTED" -eq 0 ] && [ -f "$TX_MANIFEST" ]; then
    echo "[Rollback] Przywracanie zmodyfikowanych plików po błędzie (kod $rc)..." >&2
    local lines=()
    local line
    while IFS= read -r line; do
      lines+=("$line")
    done < "$TX_MANIFEST"
    local i existed mode snap target dir tmp
    for (( i=${#lines[@]}-1; i>=0; i-- )); do
      IFS=$'\t' read -r existed mode snap target <<< "${lines[$i]}"
      if [ "$existed" = "1" ] && [ "$snap" != "-" ] && [ -f "$snap" ]; then
        dir="$(dirname "$target")"
        if [ -d "$dir" ] && [ ! -d "$target" ]; then
          tmp="$(mktemp "$dir/.agentlb-rb-XXXXXX" 2>/dev/null || true)"
          if [ -n "$tmp" ]; then
            cp "$snap" "$tmp" 2>/dev/null || true
            chmod "$mode" "$tmp" 2>/dev/null || true
            mv -f "$tmp" "$target" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
          else
            cp "$snap" "$target" 2>/dev/null || true
            chmod "$mode" "$target" 2>/dev/null || true
          fi
        fi
      elif [ "$existed" = "0" ] && [ -f "$target" ]; then
        rm -f "$target" 2>/dev/null || true
      fi
    done
  fi
  rm -rf "$TX_DIR" 2>/dev/null || true
}
trap rollback_tx EXIT

backup_existing() {
  local file="$1"
  [ -f "$file" ] || return 0
  local backup
  backup="${file}.bak-$(date +%s)"
  tx_record "$backup"
  if cp -p "$file" "$backup" 2>/dev/null || cp "$file" "$backup" 2>/dev/null; then
    chmod 600 "$backup" 2>/dev/null || true
    echo "Utworzono kopię zapasową: $backup"
  fi
}

shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# 1. Główny plik środowiskowy ~/.config/agent-lb.env
mkdir -p "$HOME/.config"
ENV_FILE="$HOME/.config/agent-lb.env"
tx_record "$ENV_FILE"
backup_existing "$ENV_FILE"

OAUTH_SESSION=0
if [ -f "$HOME/.claude/.credentials.json" ]; then
  OAUTH_SESSION=1
  echo "Wykryto sesję OAuth Claude Code — używam x-api-key w nagłówkach."
fi

ENV_STAGED="$TX_DIR/agent-lb.env.new"
{
  printf '%s\n' '# Agent LB environment configuration for Orca & Agents'
  printf 'export ANTHROPIC_BASE_URL=%s\n' "$(shell_quote "$URL")"
  if [ "$OAUTH_SESSION" -eq 1 ]; then
    printf '%s\n' 'unset ANTHROPIC_API_KEY  # preserve Claude Code OAuth session'
    printf 'export ANTHROPIC_CUSTOM_HEADERS=%s\n' "$(shell_quote "x-api-key: $KEY")"
  else
    printf 'export ANTHROPIC_API_KEY=%s\n' "$(shell_quote "$KEY")"
    printf '%s\n' 'unset ANTHROPIC_CUSTOM_HEADERS'
  fi
  printf 'export OPENAI_BASE_URL=%s\n' "$(shell_quote "$URL/v1")"
  printf 'export OPENAI_API_KEY=%s\n' "$(shell_quote "$KEY")"
  printf 'export CODEX_BASE_URL=%s\n' "$(shell_quote "$URL/backend-api/codex")"
  printf 'export CODEX_LB_API_KEY=%s\n' "$(shell_quote "$KEY")"
  printf 'export AGENT_LB_API_KEY=%s\n' "$(shell_quote "$KEY")"
  printf 'export AGENT_LB_URL=%s\n' "$(shell_quote "$URL")"
} > "$ENV_STAGED"
chmod 600 "$ENV_STAGED"
tx_write_file_atomic "$ENV_FILE" 600 "$ENV_STAGED"
echo "Zapisano profil środowiskowy: $ENV_FILE"

# 2. Konfiguracja Claude Code CLI w Orca (~/.claude/settings.json)
# UWAGA: Orca wstrzykuje własne hooki do settings.json — zachowujemy je w całości!
CLAUDE_DIR="$HOME/.claude"
mkdir -p "$CLAUDE_DIR"
CLAUDE_SETTINGS="$CLAUDE_DIR/settings.json"
tx_record "$CLAUDE_SETTINGS"

if [ -f "$CLAUDE_SETTINGS" ]; then
  backup_existing "$CLAUDE_SETTINGS"
fi

if command -v node >/dev/null 2>&1; then
  ORCA_FILE="$CLAUDE_SETTINGS" ORCA_URL="$URL" ORCA_KEY="$KEY" ORCA_OAUTH_SESSION="$OAUTH_SESSION" node - << 'EOF'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const p = process.env.ORCA_FILE;
const url = process.env.ORCA_URL;
const key = process.env.ORCA_KEY;
const isOAuth = process.env.ORCA_OAUTH_SESSION === '1';

if (fs.existsSync(p) && fs.lstatSync(p).isDirectory()) {
  const err = new Error(`EISDIR: illegal operation on a directory, open '${p}'`);
  err.code = 'EISDIR';
  throw err;
}

let data = {};
if (fs.existsSync(p)) {
  try { data = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
}
data.env = data.env || {};
data.env.ANTHROPIC_BASE_URL = url;

if (isOAuth) {
  delete data.env.ANTHROPIC_API_KEY;
  const lines = (data.env.ANTHROPIC_CUSTOM_HEADERS || '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.toLowerCase().startsWith('x-api-key:'));
  lines.push(`x-api-key: ${key}`);
  data.env.ANTHROPIC_CUSTOM_HEADERS = lines.join('\n');
} else {
  data.env.ANTHROPIC_API_KEY = key;
  const lines = (data.env.ANTHROPIC_CUSTOM_HEADERS || '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.toLowerCase().startsWith('x-api-key:'));
  if (lines.length > 0) {
    data.env.ANTHROPIC_CUSTOM_HEADERS = lines.join('\n');
  } else {
    delete data.env.ANTHROPIC_CUSTOM_HEADERS;
  }
}

const dir = path.dirname(p);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const tmp = path.join(dir, `.${path.basename(p)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
try {
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p);
} catch (err) {
  try { fs.unlinkSync(tmp); } catch {}
  throw err;
}
EOF
  echo "Zaktualizowano konfigurację Claude Code dla Orca (zachowano hooki Orca): $CLAUDE_SETTINGS"
elif command -v python3 >/dev/null 2>&1; then
  ORCA_FILE="$CLAUDE_SETTINGS" ORCA_URL="$URL" ORCA_KEY="$KEY" ORCA_OAUTH_SESSION="$OAUTH_SESSION" python3 - << 'EOF'
import errno, json, os, secrets

p = os.environ["ORCA_FILE"]
url = os.environ["ORCA_URL"]
key = os.environ["ORCA_KEY"]
is_oauth = os.environ.get("ORCA_OAUTH_SESSION") == "1"

if os.path.isdir(p):
    raise IsADirectoryError(errno.EISDIR, "Is a directory", p)

data = {}
if os.path.exists(p):
    try:
        with open(p, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        pass
if "env" not in data or not isinstance(data["env"], dict):
    data["env"] = {}
data["env"]["ANTHROPIC_BASE_URL"] = url

existing = data["env"].get("ANTHROPIC_CUSTOM_HEADERS") or ""
lines = [l.strip() for l in existing.splitlines() if l.strip() and not l.lower().startswith("x-api-key:")]
if is_oauth:
    data["env"].pop("ANTHROPIC_API_KEY", None)
    lines.append(f"x-api-key: {key}")
    data["env"]["ANTHROPIC_CUSTOM_HEADERS"] = "\n".join(lines)
else:
    data["env"]["ANTHROPIC_API_KEY"] = key
    if lines:
        data["env"]["ANTHROPIC_CUSTOM_HEADERS"] = "\n".join(lines)
    else:
        data["env"].pop("ANTHROPIC_CUSTOM_HEADERS", None)

parent = os.path.dirname(p)
os.makedirs(parent, mode=0o700, exist_ok=True)
tmp = os.path.join(parent, f".{os.path.basename(p)}.{os.getpid()}.{secrets.token_hex(6)}.tmp")
try:
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
EOF
  echo "Zaktualizowano konfigurację Claude Code dla Orca (zachowano hooki Orca): $CLAUDE_SETTINGS"
fi

# 3. Konfiguracja OpenAI Codex CLI w Orca (~/.codex/config.json oraz ~/.codex/config.toml)
CODEX_DIR="$HOME/.codex"
mkdir -p "$CODEX_DIR"
CODEX_CONF="$CODEX_DIR/config.json"
tx_record "$CODEX_CONF"

if [ -f "$CODEX_CONF" ]; then
  backup_existing "$CODEX_CONF"
fi

if command -v node >/dev/null 2>&1; then
  ORCA_FILE="$CODEX_CONF" ORCA_URL="$URL" node - << 'EOF'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const p = process.env.ORCA_FILE;
const url = process.env.ORCA_URL;

if (fs.existsSync(p) && fs.lstatSync(p).isDirectory()) {
  const err = new Error(`EISDIR: illegal operation on a directory, open '${p}'`);
  err.code = 'EISDIR';
  throw err;
}

let data = {};
if (fs.existsSync(p)) {
  try { data = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
}
data.base_url = `${url}/backend-api/codex`;

const dir = path.dirname(p);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const tmp = path.join(dir, `.${path.basename(p)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
try {
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p);
} catch (err) {
  try { fs.unlinkSync(tmp); } catch {}
  throw err;
}
EOF
  echo "Zaktualizowano konfigurację Codex CLI dla Orca: $CODEX_CONF"
elif command -v python3 >/dev/null 2>&1; then
  ORCA_FILE="$CODEX_CONF" ORCA_URL="$URL" python3 - << 'EOF'
import errno, json, os, secrets

p = os.environ["ORCA_FILE"]
url = os.environ["ORCA_URL"]

if os.path.isdir(p):
    raise IsADirectoryError(errno.EISDIR, "Is a directory", p)

data = {}
if os.path.exists(p):
    try:
        with open(p, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        pass
data["base_url"] = f"{url}/backend-api/codex"

parent = os.path.dirname(p)
os.makedirs(parent, mode=0o700, exist_ok=True)
tmp = os.path.join(parent, f".{os.path.basename(p)}.{os.getpid()}.{secrets.token_hex(6)}.tmp")
try:
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
EOF
  echo "Zaktualizowano konfigurację Codex CLI dla Orca: $CODEX_CONF"
fi

CODEX_TOML="$CODEX_DIR/config.toml"
tx_record "$CODEX_TOML"
if [ -d "$CODEX_TOML" ]; then
  echo "BŁĄD: Cel zapisu jest katalogiem (EISDIR): $CODEX_TOML" >&2
  exit 1
fi
if [ ! -f "$CODEX_TOML" ] || ! grep -qF "model_providers.codex-lb" "$CODEX_TOML" 2>/dev/null; then
  TOML_MODE="600"
  if [ -f "$CODEX_TOML" ]; then
    TOML_MODE="$(file_mode "$CODEX_TOML")"
    backup_existing "$CODEX_TOML"
  fi
  TOML_STAGED="$TX_DIR/config.toml.new"
  if [ -f "$CODEX_TOML" ]; then
    cat "$CODEX_TOML" > "$TOML_STAGED"
  else
    : > "$TOML_STAGED"
  fi
  cat >> "$TOML_STAGED" <<-EOF

# >>> codexlb >>> (zarządzane przez agent-lb)
[model_providers.codex-lb]
name = "openai"
base_url = "$URL/backend-api/codex"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = true
env_key = "CODEX_LB_API_KEY"

[profiles.codexlb]
model = "gpt-5.6-sol"
model_provider = "codex-lb"
model_reasoning_effort = "xhigh"
# <<< codexlb <<<
EOF
  chmod "$TOML_MODE" "$TOML_STAGED" 2>/dev/null || true
  tx_write_file_atomic "$CODEX_TOML" "$TOML_MODE" "$TOML_STAGED"
  echo "Zaktualizowano profil Codex TOML: $CODEX_TOML"
fi

# 4. Konfiguracja OpenCode (opcjonalny agent w Orca)
OPENCODE_DIR="$HOME/.config/opencode"
mkdir -p "$OPENCODE_DIR"
OPENCODE_CONF="$OPENCODE_DIR/opencode.json"
tx_record "$OPENCODE_CONF"

if [ -f "$OPENCODE_CONF" ]; then
  backup_existing "$OPENCODE_CONF"
fi

if command -v node >/dev/null 2>&1; then
  ORCA_FILE="$OPENCODE_CONF" ORCA_URL="$URL" ORCA_KEY="$KEY" node - << 'EOF'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const p = process.env.ORCA_FILE;
const url = process.env.ORCA_URL;
const key = process.env.ORCA_KEY;

if (fs.existsSync(p) && fs.lstatSync(p).isDirectory()) {
  const err = new Error(`EISDIR: illegal operation on a directory, open '${p}'`);
  err.code = 'EISDIR';
  throw err;
}

let cfg = {};
if (fs.existsSync(p)) {
  try { cfg = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
}
const models = {
  "claude-fable-5-1": { name: "Claude Fable 5.1", modelID: "claude-fable-5-1" },
  "claude-fable-5": { name: "Claude Fable 5", modelID: "claude-fable-5" },
  "claude-opus-5-5": { name: "Claude Opus 5.5", modelID: "claude-opus-5-5" },
  "claude-opus-5": { name: "Claude Opus 5", modelID: "claude-opus-5" },
  "claude-opus-4-8": { name: "Claude Opus 4.8", modelID: "claude-opus-4-8" },
  "claude-opus-4-7": { name: "Claude Opus 4.7", modelID: "claude-opus-4-7" },
  "claude-opus-4-6": { name: "Claude Opus 4.6", modelID: "claude-opus-4-6" },
  "claude-sonnet-5-5": { name: "Claude Sonnet 5.5", modelID: "claude-sonnet-5-5" },
  "claude-sonnet-5": { name: "Claude Sonnet 5", modelID: "claude-sonnet-5" },
  "claude-sonnet-4-6": { name: "Claude Sonnet 4.6", modelID: "claude-sonnet-4-6" },
  "claude-mythos-5-1": { name: "Claude Mythos 5.1", modelID: "claude-mythos-5-1" },
  "claude-mythos-5": { name: "Claude Mythos 5", modelID: "claude-mythos-5" },
  "claude-haiku-5-5": { name: "Claude Haiku 5.5", modelID: "claude-haiku-5-5" },
  "claude-haiku-4-5-20251001": { name: "Claude Haiku 4.5", modelID: "claude-haiku-4-5-20251001" },
  "claude-haiku-4-5": { name: "Claude Haiku 4.5", modelID: "claude-haiku-4-5-20251001" },
  "claude-opus-4-5": { name: "Claude Opus 4.5", modelID: "claude-opus-4-5-20251101" },
  "claude-sonnet-4-5": { name: "Claude Sonnet 4.5", modelID: "claude-sonnet-4-5-20250929" },
  "claude-3-7-sonnet": { name: "Claude 3.7 Sonnet", modelID: "claude-3-7-sonnet-20250219" },
  "claude-3-5-sonnet": { name: "Claude 3.5 Sonnet", modelID: "claude-3-5-sonnet-20241022" },
  "codex": { name: "OpenAI Codex (GPT-5.6 Sol)", modelID: "codex" },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", modelID: "gpt-5.6-sol" },
  "gpt-6-astra": { name: "GPT-6 Astra", modelID: "gpt-6-astra" },
  "gpt-6-sol": { name: "GPT-6 Sol", modelID: "gpt-6-sol" },
  "gpt-6-luna": { name: "GPT-6 Luna", modelID: "gpt-6-luna" },
  "gpt-5.6-terra": { name: "GPT-5.6 Terra", modelID: "gpt-5.6-terra" },
  "gpt-5.6-luna": { name: "GPT-5.6 Luna", modelID: "gpt-5.6-luna" },
  "gpt-5.3-codex": { name: "GPT-5.3-Codex", modelID: "gpt-5.3-codex" },
  "gpt-5.2-codex": { name: "GPT-5.2-Codex", modelID: "gpt-5.2-codex" },
  "codex-mini-latest": { name: "codex-mini-latest", modelID: "codex-mini-latest" },
  "gpt-5.5": { name: "GPT-5.5", modelID: "gpt-5.5" },
  "gpt-4.1": { name: "GPT-4.1", modelID: "gpt-4.1" },
  "gpt-4o": { name: "GPT-4o", modelID: "gpt-4o" },
  "o3-mini": { name: "o3-mini", modelID: "o3-mini" }
};
cfg.provider = cfg.provider || {};
cfg.provider.agentlb = {
  npm: "@ai-sdk/openai-compatible",
  name: "AgentLB (All Models)",
  options: {
    baseURL: `${url}/v1`,
    apiKey: key
  },
  models: models
};
cfg.providers = cfg.providers || {};
cfg.providers.agentlb = {
  npm: "@ai-sdk/openai-compatible",
  name: "AgentLB (All Models)",
  package: "@opencode/ai/providers/openai-compatible",
  settings: {
    baseURL: `${url}/v1`
  },
  apiKey: key,
  models: models
};

const dir = path.dirname(p);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const tmp = path.join(dir, `.${path.basename(p)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
try {
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p);
} catch (err) {
  try { fs.unlinkSync(tmp); } catch {}
  throw err;
}
EOF
  echo "Zaktualizowano konfigurację OpenCode: $OPENCODE_CONF"
elif command -v python3 >/dev/null 2>&1; then
  ORCA_FILE="$OPENCODE_CONF" ORCA_URL="$URL" ORCA_KEY="$KEY" python3 - << 'EOF'
import errno, json, os, secrets

p = os.environ["ORCA_FILE"]
url = os.environ["ORCA_URL"]
key = os.environ["ORCA_KEY"]

if os.path.isdir(p):
    raise IsADirectoryError(errno.EISDIR, "Is a directory", p)

cfg = {}
if os.path.exists(p):
    try:
        with open(p, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except Exception:
        pass
models = {
    "claude-fable-5-1": {"name": "Claude Fable 5.1", "modelID": "claude-fable-5-1"},
    "claude-fable-5": {"name": "Claude Fable 5", "modelID": "claude-fable-5"},
    "claude-opus-5-5": {"name": "Claude Opus 5.5", "modelID": "claude-opus-5-5"},
    "claude-opus-5": {"name": "Claude Opus 5", "modelID": "claude-opus-5"},
    "claude-opus-4-8": {"name": "Claude Opus 4.8", "modelID": "claude-opus-4-8"},
    "claude-opus-4-7": {"name": "Claude Opus 4.7", "modelID": "claude-opus-4-7"},
    "claude-opus-4-6": {"name": "Claude Opus 4.6", "modelID": "claude-opus-4-6"},
    "claude-sonnet-5-5": {"name": "Claude Sonnet 5.5", "modelID": "claude-sonnet-5-5"},
    "claude-sonnet-5": {"name": "Claude Sonnet 5", "modelID": "claude-sonnet-5"},
    "claude-sonnet-4-6": {"name": "Claude Sonnet 4.6", "modelID": "claude-sonnet-4-6"},
    "claude-mythos-5-1": {"name": "Claude Mythos 5.1", "modelID": "claude-mythos-5-1"},
    "claude-mythos-5": {"name": "Claude Mythos 5", "modelID": "claude-mythos-5"},
    "claude-haiku-5-5": {"name": "Claude Haiku 5.5", "modelID": "claude-haiku-5-5"},
    "claude-haiku-4-5-20251001": {"name": "Claude Haiku 4.5", "modelID": "claude-haiku-4-5-20251001"},
    "claude-haiku-4-5": {"name": "Claude Haiku 4.5", "modelID": "claude-haiku-4-5-20251001"},
    "claude-opus-4-5": {"name": "Claude Opus 4.5", "modelID": "claude-opus-4-5-20251101"},
    "claude-sonnet-4-5": {"name": "Claude Sonnet 4.5", "modelID": "claude-sonnet-4-5-20250929"},
    "claude-3-7-sonnet": {"name": "Claude 3.7 Sonnet", "modelID": "claude-3-7-sonnet-20250219"},
    "claude-3-5-sonnet": {"name": "Claude 3.5 Sonnet", "modelID": "claude-3-5-sonnet-20241022"},
    "codex": {"name": "OpenAI Codex (GPT-5.6 Sol)", "modelID": "codex"},
    "gpt-5.6-sol": {"name": "GPT-5.6 Sol", "modelID": "gpt-5.6-sol"},
    "gpt-6-astra": {"name": "GPT-6 Astra", "modelID": "gpt-6-astra"},
    "gpt-6-sol": {"name": "GPT-6 Sol", "modelID": "gpt-6-sol"},
    "gpt-6-luna": {"name": "GPT-6 Luna", "modelID": "gpt-6-luna"},
    "gpt-5.6-terra": {"name": "GPT-5.6 Terra", "modelID": "gpt-5.6-terra"},
    "gpt-5.6-luna": {"name": "GPT-5.6 Luna", "modelID": "gpt-5.6-luna"},
    "gpt-5.3-codex": {"name": "GPT-5.3-Codex", "modelID": "gpt-5.3-codex"},
    "gpt-5.2-codex": {"name": "GPT-5.2-Codex", "modelID": "gpt-5.2-codex"},
    "codex-mini-latest": {"name": "codex-mini-latest", "modelID": "codex-mini-latest"},
    "gpt-5.5": {"name": "GPT-5.5", "modelID": "gpt-5.5"},
    "gpt-4.1": {"name": "GPT-4.1", "modelID": "gpt-4.1"},
    "gpt-4o": {"name": "GPT-4o", "modelID": "gpt-4o"},
    "o3-mini": {"name": "o3-mini", "modelID": "o3-mini"},
}
cfg.setdefault("provider", {})["agentlb"] = {
    "npm": "@ai-sdk/openai-compatible",
    "name": "AgentLB (All Models)",
    "options": {"baseURL": f"{url}/v1", "apiKey": key},
    "models": models,
}
cfg.setdefault("providers", {})["agentlb"] = {
    "npm": "@ai-sdk/openai-compatible",
    "name": "AgentLB (All Models)",
    "package": "@opencode/ai/providers/openai-compatible",
    "settings": {"baseURL": f"{url}/v1"},
    "apiKey": key,
    "models": models,
}

parent = os.path.dirname(p)
os.makedirs(parent, mode=0o700, exist_ok=True)
tmp = os.path.join(parent, f".{os.path.basename(p)}.{os.getpid()}.{secrets.token_hex(6)}.tmp")
try:
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2)
        f.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
    raise
EOF
  echo "Zaktualizowano konfigurację OpenCode: $OPENCODE_CONF"
fi

# 5. Konfiguracja środowiska Orca (~/.config/orca)
ORCA_DIR="$HOME/.config/orca"
mkdir -p "$ORCA_DIR"
ORCA_ENV="$ORCA_DIR/agent-lb.env"
tx_record "$ORCA_ENV"
tx_write_file_atomic "$ORCA_ENV" 600 "$ENV_FILE"
echo "Zapisano kopię profilu dla Orca ADE: $ORCA_ENV"

# 6. Integracja z powłoką dla terminali i PTY tworzonych w Orca
SRC_LINE=". \"$ENV_FILE\"  # agent-lb"
for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
  if [ -f "$rc" ]; then
    if ! grep -qF "agent-lb.env" "$rc" 2>/dev/null; then
      tx_record "$rc"
      RC_MODE="$(file_mode "$rc")"
      RC_STAGED="$TX_DIR/rc.new"
      cat "$rc" > "$RC_STAGED"
      printf '\n%s\n' "$SRC_LINE" >> "$RC_STAGED"
      tx_write_file_atomic "$rc" "$RC_MODE" "$RC_STAGED"
      echo "Dopisano wczytywanie do $rc"
    fi
  fi
done

TX_COMMITTED=1

echo ""
echo "================================================================="
echo "  ✅ AgentLB został pomyślnie skonfigurowany dla środowiska Orca!"
echo "================================================================="
echo "  • Proxy:       $URL"
echo "  • Profil ENV:  $ENV_FILE"
echo "  • Claude:      $CLAUDE_SETTINGS (hooki Orca zachowane)"
echo "  • Codex:       $CODEX_CONF"
echo "  • OpenCode:    $OPENCODE_CONF"
echo "  • Orca ADE:    $ORCA_ENV"
echo ""
echo "Wszystkie terminale, worktree i agenty uruchamiane wewnątrz Orca"
echo "będą automatycznie korzystać z modeli proxy AgentLB."
echo "Uruchomienie: orca"
echo "================================================================="
