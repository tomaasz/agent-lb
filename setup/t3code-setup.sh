#!/usr/bin/env bash
# t3code-setup.sh — Konfigurator integracji AgentLB z T3 Code (github.com/pingdotgg/t3code)
#
# T3 Code jest wieloplatformową powierzchnią sterującą (web, desktop, mobile)
# dla agentów kodujących (Claude Code, OpenAI Codex, OpenCode, Antigravity).
#
# Niniejszy skrypt (idempotentnie, z transakcyjnym rollbackiem w razie błędu):
# 1. Konfiguruje profil zmiennych środowiskowych ~/.config/agent-lb.env i powłoki
# 2. Aktualizuje ~/.claude/settings.json (zachowując hooki i tryb OAuth/API-key)
# 3. Aktualizuje konfigurację OpenAI Codex (~/.codex/config.json i ~/.codex/config.toml)
# 4. Aktualizuje ~/.t3/userdata/settings.json (lub $T3CODE_HOME/userdata/settings.json):
#    - providerInstances (claudeAgent, codex — lub niestandardowy prefiks --instance-prefix)
#    - textGenerators.agentlb (OpenAI-compatible: <URL>/v1 dla tytułów, commitów i opisów PR)
#    - usageLimitSources.agentlb (HTTP quota source: <URL>/api/t3code/usage dla Usage -> Limits)
# 5. Jeśli OpenCode jest zainstalowany lub skonfigurowany, dopisuje providera 'agentlb'
#
# Użycie:
#   curl -fsSL https://agent-lb.example.com/t3code-setup.sh | bash -s -- --key <KLUCZ_STACJI>
#   AGENT_LB_API_KEY=<KLUCZ_STACJI> curl -fsSL https://agent-lb.example.com/t3code-setup.sh | bash
#   ./setup/t3code-setup.sh --key <KLUCZ_STACJI> --url https://agent-lb.example.com

set -eu

URL="${AGENT_LB_URL:-${AGENTLB_URL:-__AGENT_LB_URL__}}"
KEY="${AGENT_LB_API_KEY:-${AGENTLB_API_KEY:-${OPENAI_API_KEY:-}}}"
T3_HOME="${T3CODE_HOME:-}"
INSTANCE_PREFIX=""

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
    --t3-home)
      [ $# -ge 2 ] || { echo "Brak wartości dla --t3-home" >&2; exit 2; }
      T3_HOME="$2"
      shift
      ;;
    --instance-prefix)
      [ $# -ge 2 ] || { echo "Brak wartości dla --instance-prefix" >&2; exit 2; }
      INSTANCE_PREFIX="$2"
      shift
      ;;
    -h|--help)
      echo "Użycie: $0 [--key KLUCZ] --url URL [--t3-home KATALOG] [--instance-prefix PREFIKS]"
      echo ""
      echo "Opcje:"
      echo "  --key KLUCZ                Klucz stacji roboczej AgentLB (tc-...)"
      echo "  --url URL                  Adres URL instancji AgentLB (lub zmienna AGENT_LB_URL)"
      echo "  --t3-home KATALOG          Katalog bazowy T3 Code (domyślnie: \$T3CODE_HOME lub ~/.t3)"
      echo "  --instance-prefix PREFIKS  Tworzy osobne instancje <prefiks>-claude i <prefiks>-codex zamiast domyślnych"
      echo "  -h, --help                 Wyświetla tę pomoc"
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
while [ "${URL%/}" != "$URL" ]; do
  URL="${URL%/}"
done

if [ -z "$KEY" ]; then
  _t3_saved_src=""
  for _env_cand in "$HOME/.config/agent-lb.env" "$HOME/.config/claude-lb.env"; do
    [ -f "$_env_cand" ] && [ ! -L "$_env_cand" ] && [ -r "$_env_cand" ] || continue
    _cand_key="$(sed -n -e 's/^export AGENT_LB_API_KEY=//p' -e 's/^export CODEX_LB_API_KEY=//p' -e 's/^export ANTHROPIC_API_KEY=//p' "$_env_cand" | head -1 | sed -e "s/^'//" -e "s/'$//" -e 's/^"//' -e 's/"$//')"
    case "$_cand_key" in
      ""|\<*\>) _cand_key="" ;;
    esac
    if [ -n "$_cand_key" ]; then
      KEY="$_cand_key"
      _t3_saved_src="$_env_cand"
      break
    fi
  done
  if [ -n "$KEY" ] && [ -n "$_t3_saved_src" ] && [ -t 0 ]; then
    if [ "${#KEY}" -gt 9 ]; then
      _masked_key="${KEY:0:5}...${KEY: -4}"
    else
      _masked_key="****"
    fi
    printf 'Wykryto istniejącą instalację (%s, klucz %s). Enter aby zachować lub wklej nowy klucz: ' "$_t3_saved_src" "$_masked_key"
    read -rs _new_key
    printf '\n'
    if [ -n "$_new_key" ]; then
      KEY="$_new_key"
    fi
  fi
fi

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

if [ -n "$INSTANCE_PREFIX" ]; then
  if ! printf '%s' "$INSTANCE_PREFIX" | grep -Eq '^[a-zA-Z][a-zA-Z0-9_-]{0,48}$'; then
    echo "BŁĄD: --instance-prefix musi zaczynać się od litery i zawierać wyłącznie [a-zA-Z0-9_-] (maks. 49 znaków)." >&2
    exit 2
  fi
fi

if ! command -v node >/dev/null 2>&1 && ! command -v python3 >/dev/null 2>&1; then
  echo "BŁĄD: Wymagany jest Node.js (node) lub Python 3 (python3) do bezpiecznej aktualizacji plików JSON." >&2
  exit 1
fi

if [ -z "$T3_HOME" ]; then
  T3_HOME="$HOME/.t3"
fi
T3_HOME="${T3_HOME%/}"

CLAUDE_INSTANCE_ID="claudeAgent"
CODEX_INSTANCE_ID="codex"
AGY_INSTANCE_ID="antigravity"
AGYLB_BASE="${AGYLB_HOME:-$HOME/.local/share/agylb}"
AGYLB_T3_SHIM="${AGYLB_BASE%/}/t3/agy"
USAGE_URL="$URL/api/t3code/usage"
if [ -n "$INSTANCE_PREFIX" ]; then
  CLAUDE_INSTANCE_ID="${INSTANCE_PREFIX}-claude"
  CODEX_INSTANCE_ID="${INSTANCE_PREFIX}-codex"
  AGY_INSTANCE_ID="${INSTANCE_PREFIX}-antigravity"
  USAGE_URL="$URL/api/t3code/usage?claudeInstanceId=${CLAUDE_INSTANCE_ID}&codexInstanceId=${CODEX_INSTANCE_ID}"
  if [ -f "$AGYLB_T3_SHIM" ]; then
    USAGE_URL="${USAGE_URL}&agyInstanceId=${AGY_INSTANCE_ID}"
  fi
fi

curl_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

curl_status_with_header() {
  local target_url="$1"
  local header_prefix="$2"
  local escaped_key status
  escaped_key="$(curl_escape "$KEY")"
  status="$(printf 'header = "%s%s"\n' "$header_prefix" "$escaped_key" \
    | curl -s -o /dev/null -w "%{http_code}" -m 10 -K - "$target_url" 2>/dev/null)" || status="000"
  [ -n "$status" ] || status="000"
  printf '%s' "$status"
}

echo "Sprawdzam połączenie z $URL..."
HTTP_STATUS="$(curl_status_with_header "$URL/v1/models" "x-api-key: ")"
if [ "$HTTP_STATUS" != "200" ] && [ "$HTTP_STATUS" != "401" ] && [ "$HTTP_STATUS" != "403" ]; then
  HTTP_STATUS="$(curl_status_with_header "$URL/v1/models" "Authorization: Bearer ")"
fi

if [ "$HTTP_STATUS" = "200" ]; then
  echo "OK — połączenie z AgentLB nawiązane pomyślnie."
elif [ "$HTTP_STATUS" = "401" ] || [ "$HTTP_STATUS" = "403" ]; then
  echo "BŁĄD: Serwer AgentLB odrzucił podany klucz stacji (HTTP $HTTP_STATUS). Sprawdź klucz i spróbuj ponownie." >&2
  exit 1
else
  echo "Ostrzeżenie: Proxy zwróciło status HTTP $HTTP_STATUS, kontynuuję konfigurację..."
fi

USAGE_STATUS="$(curl_status_with_header "$USAGE_URL" "Authorization: Bearer ")"
if [ "$USAGE_STATUS" = "200" ]; then
  echo "OK — endpoint limitów T3 Code (/api/t3code/usage) odpowiada poprawnie."
elif [ "$USAGE_STATUS" = "401" ] || [ "$USAGE_STATUS" = "403" ]; then
  echo "BŁĄD: Endpoint limitów T3 Code odrzucił podany klucz stacji (HTTP $USAGE_STATUS). Sprawdź klucz i spróbuj ponownie." >&2
  exit 1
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
  backup="${file}.bak-agent-lb"
  [ -e "$backup" ] && return 0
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
  printf '%s\n' '# Agent LB environment configuration for T3 Code & Agents'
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

# 2. Konfiguracja Claude Code CLI (~/.claude/settings.json)
CLAUDE_DIR="$HOME/.claude"
mkdir -p "$CLAUDE_DIR"
CLAUDE_SETTINGS="$CLAUDE_DIR/settings.json"
tx_record "$CLAUDE_SETTINGS"
if [ -f "$CLAUDE_SETTINGS" ]; then
  backup_existing "$CLAUDE_SETTINGS"
fi

if command -v node >/dev/null 2>&1; then
  T3_FILE="$CLAUDE_SETTINGS" T3_URL="$URL" T3_KEY="$KEY" T3_OAUTH_SESSION="$OAUTH_SESSION" node - << 'EOF'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const p = process.env.T3_FILE;
const url = process.env.T3_URL;
const key = process.env.T3_KEY;
const isOAuth = process.env.T3_OAUTH_SESSION === '1';

if (fs.existsSync(p) && fs.lstatSync(p).isDirectory()) {
  const err = new Error(`EISDIR: illegal operation on a directory, open '${p}'`);
  err.code = 'EISDIR';
  throw err;
}

let data = {};
if (fs.existsSync(p)) {
  try { data = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
}
if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
data.env = (data.env && typeof data.env === 'object' && !Array.isArray(data.env)) ? data.env : {};
data.env.ANTHROPIC_BASE_URL = url;

if (isOAuth) {
  delete data.env.ANTHROPIC_API_KEY;
  const lines = String(data.env.ANTHROPIC_CUSTOM_HEADERS || '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.toLowerCase().startsWith('x-api-key:'));
  lines.push(`x-api-key: ${key}`);
  data.env.ANTHROPIC_CUSTOM_HEADERS = lines.join('\n');
} else {
  data.env.ANTHROPIC_API_KEY = key;
  const lines = String(data.env.ANTHROPIC_CUSTOM_HEADERS || '')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.toLowerCase().startsWith('x-api-key:'));
  if (lines.length > 0) data.env.ANTHROPIC_CUSTOM_HEADERS = lines.join('\n');
  else delete data.env.ANTHROPIC_CUSTOM_HEADERS;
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
else
  T3_FILE="$CLAUDE_SETTINGS" T3_URL="$URL" T3_KEY="$KEY" T3_OAUTH_SESSION="$OAUTH_SESSION" python3 - << 'EOF'
import errno, json, os, secrets

p = os.environ["T3_FILE"]
url = os.environ["T3_URL"]
key = os.environ["T3_KEY"]
is_oauth = os.environ.get("T3_OAUTH_SESSION") == "1"

if os.path.isdir(p):
    raise IsADirectoryError(errno.EISDIR, "Is a directory", p)

data = {}
if os.path.exists(p):
    try:
        with open(p, "r", encoding="utf-8") as f:
            parsed = json.load(f)
            if isinstance(parsed, dict):
                data = parsed
    except Exception:
        pass
if "env" not in data or not isinstance(data["env"], dict):
    data["env"] = {}
data["env"]["ANTHROPIC_BASE_URL"] = url

raw_headers = str(data["env"].get("ANTHROPIC_CUSTOM_HEADERS") or "")
lines = [l.strip() for l in raw_headers.split("\n") if l.strip() and not l.strip().lower().startswith("x-api-key:")]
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
fi
echo "Zaktualizowano konfigurację Claude Code: $CLAUDE_SETTINGS"

# 3. Konfiguracja OpenAI Codex CLI (~/.codex/config.json i ~/.codex/config.toml)
CODEX_DIR="$HOME/.codex"
mkdir -p "$CODEX_DIR"
CODEX_CONF="$CODEX_DIR/config.json"
tx_record "$CODEX_CONF"
if [ -f "$CODEX_CONF" ]; then
  backup_existing "$CODEX_CONF"
fi

if command -v node >/dev/null 2>&1; then
  T3_FILE="$CODEX_CONF" T3_URL="$URL" node - << 'EOF'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const p = process.env.T3_FILE;
const url = process.env.T3_URL;

if (fs.existsSync(p) && fs.lstatSync(p).isDirectory()) {
  const err = new Error(`EISDIR: illegal operation on a directory, open '${p}'`);
  err.code = 'EISDIR';
  throw err;
}

let data = {};
if (fs.existsSync(p)) {
  try { data = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
}
if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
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
else
  T3_FILE="$CODEX_CONF" T3_URL="$URL" python3 - << 'EOF'
import errno, json, os, secrets

p = os.environ["T3_FILE"]
url = os.environ["T3_URL"]

if os.path.isdir(p):
    raise IsADirectoryError(errno.EISDIR, "Is a directory", p)

data = {}
if os.path.exists(p):
    try:
        with open(p, "r", encoding="utf-8") as f:
            parsed = json.load(f)
            if isinstance(parsed, dict):
                data = parsed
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
fi
echo "Zaktualizowano konfigurację Codex CLI: $CODEX_CONF"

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

# 4. Konfiguracja T3 Code ($T3_HOME/userdata/settings.json)
T3_USERDATA="$T3_HOME/userdata"
mkdir -p "$T3_USERDATA"
chmod 700 "$T3_USERDATA" 2>/dev/null || true
T3_SETTINGS="$T3_USERDATA/settings.json"
tx_record "$T3_SETTINGS"
if [ -f "$T3_SETTINGS" ]; then
  backup_existing "$T3_SETTINGS"
fi

if command -v node >/dev/null 2>&1; then
  T3_FILE="$T3_SETTINGS" \
  T3_URL="$URL" \
  T3_KEY="$KEY" \
  T3_OAUTH_SESSION="$OAUTH_SESSION" \
  T3_CLAUDE_ID="$CLAUDE_INSTANCE_ID" \
  T3_CODEX_ID="$CODEX_INSTANCE_ID" \
  T3_AGY_ID="$AGY_INSTANCE_ID" \
  T3_AGY_SHIM="$AGYLB_T3_SHIM" \
  T3_USAGE_URL="$USAGE_URL" \
  T3_PREFIX="$INSTANCE_PREFIX" \
  node - << 'EOF'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const p = process.env.T3_FILE;
const url = process.env.T3_URL;
const key = process.env.T3_KEY;
const isOAuth = process.env.T3_OAUTH_SESSION === '1';
const claudeId = process.env.T3_CLAUDE_ID;
const codexId = process.env.T3_CODEX_ID;
const agyId = process.env.T3_AGY_ID;
const agyShim = process.env.T3_AGY_SHIM || '';
const usageUrl = process.env.T3_USAGE_URL;
const prefix = process.env.T3_PREFIX || '';

if (fs.existsSync(p) && fs.lstatSync(p).isDirectory()) {
  const err = new Error(`EISDIR: illegal operation on a directory, open '${p}'`);
  err.code = 'EISDIR';
  throw err;
}

let settings = {};
if (fs.existsSync(p)) {
  const raw = fs.readFileSync(p, 'utf8').trim();
  if (raw) {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      settings = parsed;
    }
  }
}

function upsertEnvList(existing, updates, removals = []) {
  const removeSet = new Set(removals);
  const byName = new Map();
  const order = [];
  if (Array.isArray(existing)) {
    for (const item of existing) {
      if (!item || typeof item !== 'object' || typeof item.name !== 'string') continue;
      if (removeSet.has(item.name)) continue;
      if (!byName.has(item.name)) order.push(item.name);
      byName.set(item.name, item);
    }
  }
  for (const upd of updates) {
    if (!byName.has(upd.name)) order.push(upd.name);
    byName.set(upd.name, {
      name: upd.name,
      value: upd.value,
      sensitive: Boolean(upd.sensitive),
    });
  }
  return order.map((name) => byName.get(name));
}

function mergeCustomHeaders(existingEnv, keyVal, includeKey) {
  const existingItem = Array.isArray(existingEnv)
    ? existingEnv.find((e) => e && e.name === 'ANTHROPIC_CUSTOM_HEADERS' && typeof e.value === 'string' && !e.valueRedacted)
    : null;
  const lines = String(existingItem ? existingItem.value : '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.toLowerCase().startsWith('x-api-key:'));
  if (includeKey) lines.push(`x-api-key: ${keyVal}`);
  return lines.join('\n');
}

settings.providerInstances =
  settings.providerInstances && typeof settings.providerInstances === 'object' && !Array.isArray(settings.providerInstances)
    ? settings.providerInstances
    : {};

// Claude provider instance
const prevClaude =
  settings.providerInstances[claudeId] && typeof settings.providerInstances[claudeId] === 'object'
    ? settings.providerInstances[claudeId]
    : {};
const claudeUpdates = [{ name: 'ANTHROPIC_BASE_URL', value: url, sensitive: false }];
const claudeRemovals = [];
if (isOAuth) {
  claudeRemovals.push('ANTHROPIC_API_KEY');
  claudeUpdates.push({
    name: 'ANTHROPIC_CUSTOM_HEADERS',
    value: mergeCustomHeaders(prevClaude.environment, key, true),
    sensitive: true,
  });
} else {
  claudeUpdates.push({ name: 'ANTHROPIC_API_KEY', value: key, sensitive: true });
  const remainingHeaders = mergeCustomHeaders(prevClaude.environment, key, false);
  if (remainingHeaders) {
    claudeUpdates.push({ name: 'ANTHROPIC_CUSTOM_HEADERS', value: remainingHeaders, sensitive: false });
  } else {
    claudeRemovals.push('ANTHROPIC_CUSTOM_HEADERS');
  }
}
settings.providerInstances[claudeId] = {
  ...prevClaude,
  driver: 'claudeAgent',
  ...(prefix && !prevClaude.displayName ? { displayName: 'Claude (AgentLB)' } : {}),
  enabled: true,
  environment: upsertEnvList(prevClaude.environment, claudeUpdates, claudeRemovals),
};

// Codex provider instance
const prevCodex =
  settings.providerInstances[codexId] && typeof settings.providerInstances[codexId] === 'object'
    ? settings.providerInstances[codexId]
    : {};
const codexUpdates = [
  { name: 'CODEX_BASE_URL', value: `${url}/backend-api/codex`, sensitive: false },
  { name: 'OPENAI_BASE_URL', value: `${url}/v1`, sensitive: false },
  { name: 'OPENAI_API_KEY', value: key, sensitive: true },
  { name: 'CODEX_LB_API_KEY', value: key, sensitive: true },
];
settings.providerInstances[codexId] = {
  ...prevCodex,
  driver: 'codex',
  ...(prefix && !prevCodex.displayName ? { displayName: 'Codex (AgentLB)' } : {}),
  enabled: true,
  environment: upsertEnvList(prevCodex.environment, codexUpdates),
};

// Antigravity (agylb) provider instance when T3 shim is installed
if (agyShim && fs.existsSync(agyShim)) {
  const prevAgy =
    settings.providerInstances[agyId] && typeof settings.providerInstances[agyId] === 'object' && !Array.isArray(settings.providerInstances[agyId])
      ? settings.providerInstances[agyId]
      : {};
  const prevAgyCfg =
    prevAgy.config && typeof prevAgy.config === 'object' && !Array.isArray(prevAgy.config)
      ? prevAgy.config
      : {};
  settings.providerInstances[agyId] = {
    ...prevAgy,
    driver: 'antigravity',
    ...(prefix && !prevAgy.displayName ? { displayName: 'Antigravity (AgentLB)' } : {}),
    enabled: true,
    config: {
      ...prevAgyCfg,
      authMethod: 'oauth-personal',
      binaryPath: agyShim,
    },
  };
}

// Text generator (OpenAI-compatible) for thread titles, commit messages, PR descriptions
settings.textGenerators =
  settings.textGenerators && typeof settings.textGenerators === 'object' && !Array.isArray(settings.textGenerators)
    ? settings.textGenerators
    : {};
settings.textGenerators.agentlb = {
  kind: 'openaiCompatible',
  label: 'AgentLB',
  baseUrl: `${url}/v1`,
  apiKey: key,
  enabled: true,
};

// HTTP Quota Source for Usage -> Limits, thread details cards, and mobile widgets
settings.usageLimitSources =
  settings.usageLimitSources && typeof settings.usageLimitSources === 'object' && !Array.isArray(settings.usageLimitSources)
    ? settings.usageLimitSources
    : {};
settings.usageLimitSources.agentlb = {
  kind: 'http',
  label: 'AgentLB Pool',
  url: usageUrl,
  managementKey: key,
  enabled: true,
};

const dir = path.dirname(p);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const tmp = path.join(dir, `.${path.basename(p)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
try {
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p);
} catch (err) {
  try { fs.unlinkSync(tmp); } catch {}
  throw err;
}
EOF
else
  T3_FILE="$T3_SETTINGS" \
  T3_URL="$URL" \
  T3_KEY="$KEY" \
  T3_OAUTH_SESSION="$OAUTH_SESSION" \
  T3_CLAUDE_ID="$CLAUDE_INSTANCE_ID" \
  T3_CODEX_ID="$CODEX_INSTANCE_ID" \
  T3_AGY_ID="$AGY_INSTANCE_ID" \
  T3_AGY_SHIM="$AGYLB_T3_SHIM" \
  T3_USAGE_URL="$USAGE_URL" \
  T3_PREFIX="$INSTANCE_PREFIX" \
  python3 - << 'EOF'
import errno, json, os, secrets

p = os.environ["T3_FILE"]
url = os.environ["T3_URL"]
key = os.environ["T3_KEY"]
is_oauth = os.environ.get("T3_OAUTH_SESSION") == "1"
claude_id = os.environ["T3_CLAUDE_ID"]
codex_id = os.environ["T3_CODEX_ID"]
agy_id = os.environ["T3_AGY_ID"]
agy_shim = os.environ.get("T3_AGY_SHIM") or ""
usage_url = os.environ["T3_USAGE_URL"]
prefix = os.environ.get("T3_PREFIX") or ""

if os.path.isdir(p):
    raise IsADirectoryError(errno.EISDIR, "Is a directory", p)

settings = {}
if os.path.exists(p):
    with open(p, "r", encoding="utf-8") as f:
        raw = f.read().strip()
    if raw:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            settings = parsed

def upsert_env_list(existing, updates, removals=()):
    remove_set = set(removals)
    by_name = {}
    order = []
    if isinstance(existing, list):
        for item in existing:
            if not isinstance(item, dict) or not isinstance(item.get("name"), str):
                continue
            name = item["name"]
            if name in remove_set:
                continue
            if name not in by_name:
                order.append(name)
            by_name[name] = item
    for upd in updates:
        name = upd["name"]
        if name not in by_name:
            order.append(name)
        by_name[name] = {
            "name": name,
            "value": upd["value"],
            "sensitive": bool(upd.get("sensitive", False)),
        }
    return [by_name[n] for n in order]

def merge_custom_headers(existing_env, key_val, include_key):
    raw_val = ""
    if isinstance(existing_env, list):
        for e in existing_env:
            if isinstance(e, dict) and e.get("name") == "ANTHROPIC_CUSTOM_HEADERS" and isinstance(e.get("value"), str) and not e.get("valueRedacted"):
                raw_val = e["value"]
                break
    lines = [l.strip() for l in raw_val.split("\n") if l.strip() and not l.strip().lower().startswith("x-api-key:")]
    if include_key:
        lines.append(f"x-api-key: {key_val}")
    return "\n".join(lines)

if not isinstance(settings.get("providerInstances"), dict):
    settings["providerInstances"] = {}

prev_claude = settings["providerInstances"].get(claude_id)
if not isinstance(prev_claude, dict):
    prev_claude = {}
claude_updates = [{"name": "ANTHROPIC_BASE_URL", "value": url, "sensitive": False}]
claude_removals = []
if is_oauth:
    claude_removals.append("ANTHROPIC_API_KEY")
    claude_updates.append({
        "name": "ANTHROPIC_CUSTOM_HEADERS",
        "value": merge_custom_headers(prev_claude.get("environment"), key, True),
        "sensitive": True,
    })
else:
    claude_updates.append({"name": "ANTHROPIC_API_KEY", "value": key, "sensitive": True})
    remaining = merge_custom_headers(prev_claude.get("environment"), key, False)
    if remaining:
        claude_updates.append({"name": "ANTHROPIC_CUSTOM_HEADERS", "value": remaining, "sensitive": False})
    else:
        claude_removals.append("ANTHROPIC_CUSTOM_HEADERS")

next_claude = dict(prev_claude)
next_claude["driver"] = "claudeAgent"
if prefix and not next_claude.get("displayName"):
    next_claude["displayName"] = "Claude (AgentLB)"
next_claude["enabled"] = True
next_claude["environment"] = upsert_env_list(prev_claude.get("environment"), claude_updates, claude_removals)
settings["providerInstances"][claude_id] = next_claude

prev_codex = settings["providerInstances"].get(codex_id)
if not isinstance(prev_codex, dict):
    prev_codex = {}
codex_updates = [
    {"name": "CODEX_BASE_URL", "value": f"{url}/backend-api/codex", "sensitive": False},
    {"name": "OPENAI_BASE_URL", "value": f"{url}/v1", "sensitive": False},
    {"name": "OPENAI_API_KEY", "value": key, "sensitive": True},
    {"name": "CODEX_LB_API_KEY", "value": key, "sensitive": True},
]
next_codex = dict(prev_codex)
next_codex["driver"] = "codex"
if prefix and not next_codex.get("displayName"):
    next_codex["displayName"] = "Codex (AgentLB)"
next_codex["enabled"] = True
next_codex["environment"] = upsert_env_list(prev_codex.get("environment"), codex_updates)
settings["providerInstances"][codex_id] = next_codex

if agy_shim and os.path.isfile(agy_shim):
    prev_agy = settings["providerInstances"].get(agy_id)
    if not isinstance(prev_agy, dict):
        prev_agy = {}
    prev_agy_cfg = prev_agy.get("config")
    if not isinstance(prev_agy_cfg, dict):
        prev_agy_cfg = {}
    next_agy = dict(prev_agy)
    next_agy["driver"] = "antigravity"
    if prefix and not next_agy.get("displayName"):
        next_agy["displayName"] = "Antigravity (AgentLB)"
    next_agy["enabled"] = True
    next_agy_cfg = dict(prev_agy_cfg)
    next_agy_cfg["authMethod"] = "oauth-personal"
    next_agy_cfg["binaryPath"] = agy_shim
    next_agy["config"] = next_agy_cfg
    settings["providerInstances"][agy_id] = next_agy

if not isinstance(settings.get("textGenerators"), dict):
    settings["textGenerators"] = {}
settings["textGenerators"]["agentlb"] = {
    "kind": "openaiCompatible",
    "label": "AgentLB",
    "baseUrl": f"{url}/v1",
    "apiKey": key,
    "enabled": True,
}

if not isinstance(settings.get("usageLimitSources"), dict):
    settings["usageLimitSources"] = {}
settings["usageLimitSources"]["agentlb"] = {
    "kind": "http",
    "label": "AgentLB Pool",
    "url": usage_url,
    "managementKey": key,
    "enabled": True,
}

parent = os.path.dirname(p)
os.makedirs(parent, mode=0o700, exist_ok=True)
tmp = os.path.join(parent, f".{os.path.basename(p)}.{os.getpid()}.{secrets.token_hex(6)}.tmp")
try:
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(settings, f, indent=2)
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
fi
echo "Zaktualizowano ustawienia T3 Code: $T3_SETTINGS"

# 5. Opcjonalna konfiguracja OpenCode (tylko jeśli OpenCode jest obecny lub już skonfigurowany)
OPENCODE_CONF="$HOME/.config/opencode/opencode.json"
OPENCODE_UPDATED=0
if [ -f "$OPENCODE_CONF" ] || command -v opencode >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/opencode"
  tx_record "$OPENCODE_CONF"
  if [ -f "$OPENCODE_CONF" ]; then
    backup_existing "$OPENCODE_CONF"
  fi
  if command -v node >/dev/null 2>&1; then
    T3_FILE="$OPENCODE_CONF" T3_URL="$URL" T3_KEY="$KEY" node - << 'EOF'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const p = process.env.T3_FILE;
const url = process.env.T3_URL;
const key = process.env.T3_KEY;

if (fs.existsSync(p) && fs.lstatSync(p).isDirectory()) {
  const err = new Error(`EISDIR: illegal operation on a directory, open '${p}'`);
  err.code = 'EISDIR';
  throw err;
}

let cfg = {};
if (fs.existsSync(p)) {
  try { cfg = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
}
if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
cfg.provider = (cfg.provider && typeof cfg.provider === 'object' && !Array.isArray(cfg.provider)) ? cfg.provider : {};
cfg.provider.agentlb = {
  ...(cfg.provider.agentlb && typeof cfg.provider.agentlb === 'object' ? cfg.provider.agentlb : {}),
  npm: '@ai-sdk/openai-compatible',
  name: 'AgentLB',
  options: { baseURL: `${url}/v1`, apiKey: key },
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
  else
    T3_FILE="$OPENCODE_CONF" T3_URL="$URL" T3_KEY="$KEY" python3 - << 'EOF'
import errno, json, os, secrets

p = os.environ["T3_FILE"]
url = os.environ["T3_URL"]
key = os.environ["T3_KEY"]

if os.path.isdir(p):
    raise IsADirectoryError(errno.EISDIR, "Is a directory", p)

cfg = {}
if os.path.exists(p):
    try:
        with open(p, "r", encoding="utf-8") as f:
            parsed = json.load(f)
            if isinstance(parsed, dict):
                cfg = parsed
    except Exception:
        pass
if not isinstance(cfg.get("provider"), dict):
    cfg["provider"] = {}
prev = cfg["provider"].get("agentlb")
if not isinstance(prev, dict):
    prev = {}
prev["npm"] = "@ai-sdk/openai-compatible"
prev["name"] = "AgentLB"
prev["options"] = {"baseURL": f"{url}/v1", "apiKey": key}
cfg["provider"]["agentlb"] = prev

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
  fi
  OPENCODE_UPDATED=1
  echo "Zaktualizowano konfigurację OpenCode: $OPENCODE_CONF"
fi

# 6. Integracja z powłoką dla terminali uruchamianych w T3 Code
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
echo "  AgentLB został pomyślnie zintegrowany z T3 Code!"
echo "================================================================="
echo "  • Proxy:          $URL"
echo "  • T3 settings:    $T3_SETTINGS"
echo "  • Instancje:      $CLAUDE_INSTANCE_ID (Claude), $CODEX_INSTANCE_ID (Codex)"
echo "  • Text Generator: AgentLB ($URL/v1)"
echo "  • Limity (HTTP):  $USAGE_URL"
echo "  • Profil ENV:     $ENV_FILE"
echo "  • Claude / Codex: $CLAUDE_SETTINGS | $CODEX_CONF"
if [ "$OPENCODE_UPDATED" -eq 1 ]; then
  echo "  • OpenCode:       $OPENCODE_CONF"
fi
echo ""
echo "Następne kroki:"
if command -v t3 >/dev/null 2>&1; then
  echo "  1. Jeśli T3 Code działa jako usługa w tle: t3 service restart"
  echo "  2. Jeśli używasz aplikacji desktopowej T3 Code: uruchom ją ponownie"
else
  echo "  1. Zainstaluj T3 Code: curl -fsSL https://t3.codes/install.sh | sh (lub uruchom: npx t3@latest)"
  echo "  2. Po starcie T3 Code automatycznie przeniesie sekrety z settings.json do bezpiecznego magazynu."
fi
echo "  3. W T3 Code sprawdź: Settings -> Providers, Text generators -> AgentLB oraz Usage -> Limits."
echo "================================================================="
