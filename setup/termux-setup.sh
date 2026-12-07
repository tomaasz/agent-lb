#!/usr/bin/env bash
# termux-setup.sh — Wdrożenie lokalnego agenta AI w Termux na Androidzie z AgentLB
#
# Instaluje zależności Termux (nodejs-lts, git, curl, openssh), wybranego agenta CLI
# (Claude Code i/lub OpenCode), konfiguruje dedykowany klucz telefonu dla AgentLB
# (bez trybu YOLO) oraz opcjonalnie dostęp do pamięci i wskazówki Shizuku.
#
# Użycie:
#   curl -fsSL https://agent-lb.example.com/termux-setup.sh -o ~/.termux-agentlb-setup.sh \
#     && bash ~/.termux-agentlb-setup.sh --url https://agent-lb.example.com --agent claude --storage
#   rm -f ~/.termux-agentlb-setup.sh

set -eu

# Pliki konfiguracyjne i kopie zapasowe zawierają klucz API telefonu.
umask 077

URL="${AGENT_LB_URL:-${AGENTLB_URL:-__AGENT_LB_URL__}}"
KEY="${AGENT_LB_API_KEY:-${AGENTLB_API_KEY:-}}"
AGENT_CHOICE="claude"
SETUP_STORAGE=0
SETUP_SHIZUKU=0
ENABLE_EXTERNAL_APPS=0
SKIP_PKG=0
DRY_RUN=0
UNINSTALL=0
UPGRADE_CLI=0

while [ $# -gt 0 ]; do
  case "$1" in
    --url)
      [ $# -ge 2 ] || { echo "BŁĄD: Brak wartości dla --url" >&2; exit 2; }
      URL="${2%/}"
      shift
      ;;
    --key)
      [ $# -ge 2 ] || { echo "BŁĄD: Brak wartości dla --key" >&2; exit 2; }
      KEY="$2"
      shift
      ;;
    --agent)
      [ $# -ge 2 ] || { echo "BŁĄD: Brak wartości dla --agent" >&2; exit 2; }
      AGENT_CHOICE="$2"
      shift
      ;;
    --storage) SETUP_STORAGE=1 ;;
    --shizuku) SETUP_SHIZUKU=1 ;;
    --enable-external-apps) ENABLE_EXTERNAL_APPS=1 ;;
    --skip-pkg) SKIP_PKG=1 ;;
    --upgrade) UPGRADE_CLI=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --uninstall) UNINSTALL=1 ;;
    -h|--help)
      cat << 'USAGE'
Użycie: termux-setup.sh [OPCJE]

Opcje:
  --url URL                Adres serwera AgentLB (np. https://agentlb.example.com)
  --key KLUCZ              Dedykowany klucz klienta telefonu (tc-...); można też podać przez AGENT_LB_API_KEY
  --agent claude|opencode|both  Wybór agenta CLI (domyślnie: claude)
  --storage                Uruchamia termux-setup-storage (dostęp do /sdcard)
  --shizuku                Sprawdza i podpowiada integrację Shizuku (rish)
  --enable-external-apps   Ustawia allow-external-apps = true w ~/.termux/termux.properties
  --upgrade                Wymusza aktualizację globalnych pakietów npm agenta
  --skip-pkg               Pomija instalację pakietów pkg/npm (tylko konfiguracja)
  --dry-run                Pokazuje plan bez modyfikacji systemu
  --uninstall              Usuwa konfigurację AgentLB z Termux
  -h, --help               Wyświetla tę pomoc
USAGE
      exit 0
      ;;
    *)
      echo "BŁĄD: Nieznany argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

case "$AGENT_CHOICE" in
  claude|opencode|both) ;;
  *)
    echo "BŁĄD: Nieprawidłowy --agent '$AGENT_CHOICE' (dozwolone: claude, opencode, both)." >&2
    exit 2
    ;;
esac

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

ENV_DIR="$HOME/.config/agent-lb"
ENV_FILE="$ENV_DIR/phone.env"
BIN_DIR="$HOME/bin"
LAUNCHER_FILE="$BIN_DIR/phone-agent"
MARKER_BEGIN="# >>> agent-lb-termux >>>"
MARKER_END="# <<< agent-lb-termux <<<"

remove_rc_block() {
  _rc="$1"
  [ -f "$_rc" ] || return 0
  if grep -Fq "$MARKER_BEGIN" "$_rc" 2>/dev/null; then
    _tmp=$(mktemp "${_rc}.tmp.XXXXXX")
    awk -v b="$MARKER_BEGIN" -v e="$MARKER_END" '
      $0 == b { skip = 1; next }
      $0 == e { skip = 0; next }
      !skip { print }
    ' "$_rc" > "$_tmp"
    chmod 600 "$_tmp"
    mv "$_tmp" "$_rc"
    echo "Usunięto blok AgentLB z $_rc"
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then
  echo "Usuwanie konfiguracji AgentLB Termux..."
  remove_rc_block "$HOME/.bashrc"
  remove_rc_block "$HOME/.profile"
  rm -f "$ENV_FILE" "$LAUNCHER_FILE"
  CLAUDE_SETTINGS="$HOME/.claude/settings.json"
  OC_FILE="$HOME/.config/opencode/opencode.json"
  OC_AUTH_FILE="$HOME/.local/share/opencode/auth.json"
  if [ -f "$CLAUDE_SETTINGS" ] || [ -f "$OC_FILE" ] || [ -f "$OC_AUTH_FILE" ]; then
    if command -v node >/dev/null 2>&1; then
      AGENTLB_CLAUDE_SETTINGS="$CLAUDE_SETTINGS" AGENTLB_OC_CFG="$OC_FILE" AGENTLB_OC_AUTH="$OC_AUTH_FILE" node - << 'EOF'
const fs = require('fs');
const writeAtomic = (p, obj) => {
  const tmp = p + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
};
const cp = process.env.AGENTLB_CLAUDE_SETTINGS;
if (fs.existsSync(cp)) {
  try {
    const data = JSON.parse(fs.readFileSync(cp, 'utf8'));
    if (data && typeof data === 'object' && data.env && typeof data.env === 'object') {
      for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_AUTOUPDATER']) {
        delete data.env[k];
      }
      if (Object.keys(data.env).length === 0) delete data.env;
      writeAtomic(cp, data);
    }
  } catch {}
}
const op = process.env.AGENTLB_OC_CFG;
if (fs.existsSync(op)) {
  try {
    const data = JSON.parse(fs.readFileSync(op, 'utf8'));
    if (data && typeof data === 'object' && data.provider && typeof data.provider === 'object' && Object.hasOwn(data.provider, 'agentlb')) {
      delete data.provider.agentlb;
      if (Object.keys(data.provider).length === 0) delete data.provider;
      writeAtomic(op, data);
    }
  } catch {}
}
const ap = process.env.AGENTLB_OC_AUTH;
if (fs.existsSync(ap)) {
  try {
    const data = JSON.parse(fs.readFileSync(ap, 'utf8'));
    if (data && typeof data === 'object' && Object.hasOwn(data, 'agentlb')) {
      delete data.agentlb;
      writeAtomic(ap, data);
    }
  } catch {}
}
EOF
    elif command -v python3 >/dev/null 2>&1; then
      AGENTLB_CLAUDE_SETTINGS="$CLAUDE_SETTINGS" AGENTLB_OC_CFG="$OC_FILE" AGENTLB_OC_AUTH="$OC_AUTH_FILE" python3 - << 'EOF'
import json, os
def write_atomic(p, obj):
    tmp = f"{p}.tmp.{os.getpid()}"
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, indent=2)
        f.write('\n')
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)

cp = os.environ['AGENTLB_CLAUDE_SETTINGS']
if os.path.exists(cp):
    try:
        with open(cp, 'r', encoding='utf-8') as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get('env'), dict):
            for k in ('ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_AUTOUPDATER'):
                data['env'].pop(k, None)
            if not data['env']:
                data.pop('env', None)
            write_atomic(cp, data)
    except Exception:
        pass

op = os.environ['AGENTLB_OC_CFG']
if os.path.exists(op):
    try:
        with open(op, 'r', encoding='utf-8') as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get('provider'), dict) and 'agentlb' in data['provider']:
            data['provider'].pop('agentlb', None)
            if not data['provider']:
                data.pop('provider', None)
            write_atomic(op, data)
    except Exception:
        pass

ap = os.environ['AGENTLB_OC_AUTH']
if os.path.exists(ap):
    try:
        with open(ap, 'r', encoding='utf-8') as f:
            data = json.load(f)
        if isinstance(data, dict) and 'agentlb' in data:
            data.pop('agentlb', None)
            write_atomic(ap, data)
    except Exception:
        pass
EOF
    fi
  fi
  echo "Gotowe — usunięto konfigurację AgentLB dla Termux."
  exit 0
fi

agentlb_require_url "$URL"
URL="${URL%/}"

case "$URL" in
  http://*|https://*) ;;
  *)
    echo "BŁĄD: URL serwera AgentLB musi zaczynać się od https:// lub http://." >&2
    exit 1
    ;;
esac

if printf '%s' "$URL" | LC_ALL=C grep -q '[[:cntrl:][:space:]]'; then
  echo "BŁĄD: URL zawiera niedozwolone białe znaki lub znaki sterujące." >&2
  exit 1
fi

# Wczytaj wcześniej zapisany klucz przy ponownym uruchomieniu, jeśli nie podano nowego
if [ -z "$KEY" ] && [ -f "$ENV_FILE" ]; then
  _saved_key=$(sed -n "s/^export AGENT_LB_API_KEY='\(.*\)'$/\1/p" "$ENV_FILE" | head -n 1 || true)
  if [ -n "$_saved_key" ]; then
    KEY="$_saved_key"
    echo "Używam zapisanego klucza telefonu z $ENV_FILE."
  fi
fi

if [ -z "$KEY" ]; then
  if [ -r /dev/tty ]; then
    printf "Podaj dedykowany klucz klienta telefonu (tc-...): " > /dev/tty
    IFS= read -r -s KEY < /dev/tty || true
    printf "\n" > /dev/tty
  elif [ -t 0 ]; then
    IFS= read -r -s -p "Podaj dedykowany klucz klienta telefonu (tc-...): " KEY || true
    printf "\n"
  fi
fi

if [ -z "$KEY" ]; then
  echo "BŁĄD: Brak klucza klienta telefonu. Utwórz klucz (bez allowCredentialRelay) w aplikacji Agent LB i uruchom ponownie." >&2
  exit 1
fi

if printf '%s' "$KEY" | LC_ALL=C grep -q '[[:cntrl:][:space:]]'; then
  echo "BŁĄD: Klucz API zawiera niedozwolone znaki białe lub sterujące." >&2
  exit 1
fi

if [ "${TERMUX_APP__APK_RELEASE:-}" = "GOOGLE_PLAY" ]; then
  echo "UWAGA: Wykryto wersję Termux ze Sklepu Google Play (przestarzała)." >&2
  echo "Zalecamy instalację oficjalnego Termux z GitHub Releases lub F-Droid." >&2
fi

echo "=== AgentLB · Wdrożenie lokalnego agenta w Termux ==="
echo "Serwer:  $URL"
echo "Agent:   $AGENT_CHOICE"
echo "Pamięć:  $([ "$SETUP_STORAGE" -eq 1 ] && echo 'tak (termux-setup-storage)' || echo 'nie')"
echo "Shizuku: $([ "$SETUP_SHIZUKU" -eq 1 ] && echo 'tak (sprawdzenie rish)' || echo 'nie')"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] Zweryfikowano argumenty. Pomijam instalację pakietów i zapis plików."
  exit 0
fi

# Weryfikacja połączenia i klucza przed zmianą plików.
# Wysyłamy najpierw x-api-key (wymusza ścisłą walidację klucza nawet przez Tailscale/localhost).
echo "Sprawdzam połączenie z $URL..."
HTTP_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -m 10 "$URL/v1/models" -H "x-api-key: $KEY" 2>/dev/null) || true
[ -n "$HTTP_STATUS" ] || HTTP_STATUS="000"
if [ "$HTTP_STATUS" != "200" ] && [ "$HTTP_STATUS" != "401" ] && [ "$HTTP_STATUS" != "403" ]; then
  HTTP_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -m 10 "$URL/v1/models" -H "Authorization: Bearer $KEY" 2>/dev/null) || true
  [ -n "$HTTP_STATUS" ] || HTTP_STATUS="000"
fi
if [ "$HTTP_STATUS" = "200" ]; then
  echo "OK — serwer AgentLB zaakceptował klucz telefonu."
elif [ "$HTTP_STATUS" = "401" ] || [ "$HTTP_STATUS" = "403" ]; then
  echo "BŁĄD: Serwer AgentLB odrzucił podany klucz telefonu (HTTP $HTTP_STATUS). Sprawdź klucz i spróbuj ponownie." >&2
  exit 1
else
  echo "Ostrzeżenie: Proxy zwróciło status HTTP $HTTP_STATUS, kontynuuję konfigurację..."
fi

# 1. Instalacja pakietów Termux i agenta CLI
if [ "$SKIP_PKG" -eq 0 ]; then
  if command -v pkg >/dev/null 2>&1; then
    echo "Aktualizuję pakiety Termux (nodejs-lts, git, curl, openssh)..."
    pkg update -y || true
    pkg install -y nodejs-lts git curl openssh
    if command -v termux-info >/dev/null 2>&1; then
      pkg install -y termux-api 2>/dev/null || true
    fi
  else
    echo "Uwaga: Brak polecenia 'pkg' (środowisko inne niż Termux) — pomijam instalację pakietów systemowych."
  fi

  if command -v npm >/dev/null 2>&1; then
    if [ "$AGENT_CHOICE" = "claude" ] || [ "$AGENT_CHOICE" = "both" ]; then
      if [ "$UPGRADE_CLI" -eq 1 ] || ! command -v claude >/dev/null 2>&1; then
        echo "Instaluję Claude Code (@anthropic-ai/claude-code)..."
        npm install -g @anthropic-ai/claude-code
      else
        echo "Claude Code jest już zainstalowany ($(command -v claude))."
      fi
    fi
    if [ "$AGENT_CHOICE" = "opencode" ] || [ "$AGENT_CHOICE" = "both" ]; then
      if [ "$UPGRADE_CLI" -eq 1 ] || ! command -v opencode >/dev/null 2>&1; then
        echo "Instaluję OpenCode (opencode-ai)..."
        npm install -g opencode-ai
      else
        echo "OpenCode jest już zainstalowany ($(command -v opencode))."
      fi
    fi
  else
    echo "Ostrzeżenie: Brak 'npm' — nie zainstalowano CLI agenta automatycznie." >&2
  fi
fi

# 2. Zapis prywatnego pliku środowiska (~/.config/agent-lb/phone.env, chmod 600)
sh_single_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

mkdir -p "$ENV_DIR" "$BIN_DIR"
chmod 700 "$ENV_DIR"
TMP_ENV=$(mktemp "${ENV_FILE}.tmp.XXXXXX")
{
  printf '# Wygenerowano przez AgentLB termux-setup.sh\n'
  printf 'export AGENT_LB_URL=%s\n' "$(sh_single_quote "$URL")"
  printf 'export AGENT_LB_API_KEY=%s\n' "$(sh_single_quote "$KEY")"
  printf 'export ANTHROPIC_BASE_URL=%s\n' "$(sh_single_quote "$URL")"
  printf 'export ANTHROPIC_API_KEY=%s\n' "$(sh_single_quote "$KEY")"
  printf 'export OPENAI_BASE_URL=%s\n' "$(sh_single_quote "${URL}/v1")"
  printf 'export OPENAI_API_KEY=%s\n' "$(sh_single_quote "$KEY")"
  printf "export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1'\n"
  printf "export DISABLE_AUTOUPDATER='1'\n"
} > "$TMP_ENV"
chmod 600 "$TMP_ENV"
mv "$TMP_ENV" "$ENV_FILE"
echo "Zapisano prywatną konfigurację: $ENV_FILE (0600)"

# 3. Konfiguracja Claude Code (~/.claude/settings.json)
if [ "$AGENT_CHOICE" = "claude" ] || [ "$AGENT_CHOICE" = "both" ]; then
  CLAUDE_DIR="$HOME/.claude"
  CLAUDE_SETTINGS="$CLAUDE_DIR/settings.json"
  mkdir -p "$CLAUDE_DIR"
  chmod 700 "$CLAUDE_DIR"
  if [ -f "$CLAUDE_SETTINGS" ] && [ ! -f "${CLAUDE_SETTINGS}.bak-agent-lb" ]; then
    cp "$CLAUDE_SETTINGS" "${CLAUDE_SETTINGS}.bak-agent-lb"
    chmod 600 "${CLAUDE_SETTINGS}.bak-agent-lb"
  fi
  if command -v node >/dev/null 2>&1; then
    AGENTLB_SETUP_FILE="$CLAUDE_SETTINGS" AGENTLB_SETUP_URL="$URL" AGENTLB_SETUP_KEY="$KEY" node - << 'EOF'
const fs = require('fs');
const p = process.env.AGENTLB_SETUP_FILE;
let cfg = {};
if (fs.existsSync(p)) {
  cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error('~/.claude/settings.json musi być obiektem JSON');
  }
}
if (!cfg.env || typeof cfg.env !== 'object' || Array.isArray(cfg.env)) cfg.env = {};
cfg.env.ANTHROPIC_BASE_URL = process.env.AGENTLB_SETUP_URL;
cfg.env.ANTHROPIC_API_KEY = process.env.AGENTLB_SETUP_KEY;
cfg.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
cfg.env.DISABLE_AUTOUPDATER = '1';
const tmp = p + '.tmp.' + process.pid;
fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
fs.renameSync(tmp, p);
EOF
    echo "Skonfigurowano Claude Code: $CLAUDE_SETTINGS"
  elif command -v python3 >/dev/null 2>&1; then
    AGENTLB_SETUP_FILE="$CLAUDE_SETTINGS" AGENTLB_SETUP_URL="$URL" AGENTLB_SETUP_KEY="$KEY" python3 - << 'EOF'
import json, os
p = os.environ['AGENTLB_SETUP_FILE']
cfg = {}
if os.path.exists(p):
    with open(p, 'r', encoding='utf-8') as f:
        cfg = json.load(f)
    if not isinstance(cfg, dict):
        raise RuntimeError('~/.claude/settings.json musi być obiektem JSON')
env = cfg.get('env')
if not isinstance(env, dict):
    env = {}
    cfg['env'] = env
env['ANTHROPIC_BASE_URL'] = os.environ['AGENTLB_SETUP_URL']
env['ANTHROPIC_API_KEY'] = os.environ['AGENTLB_SETUP_KEY']
env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'] = '1'
env['DISABLE_AUTOUPDATER'] = '1'
tmp = f"{p}.tmp.{os.getpid()}"
with open(tmp, 'w', encoding='utf-8') as f:
    json.dump(cfg, f, indent=2)
    f.write('\n')
os.chmod(tmp, 0o600)
os.replace(tmp, p)
EOF
    echo "Skonfigurowano Claude Code: $CLAUDE_SETTINGS"
  else
    echo "Ostrzeżenie: Brak node i python3 — pomijam zapis ~/.claude/settings.json (zmienne są w $ENV_FILE)." >&2
  fi
fi

# 4. Konfiguracja OpenCode (~/.config/opencode/opencode.json + auth.json)
if [ "$AGENT_CHOICE" = "opencode" ] || [ "$AGENT_CHOICE" = "both" ]; then
  OC_DIR="$HOME/.config/opencode"
  OC_FILE="$OC_DIR/opencode.json"
  OC_AUTH_DIR="$HOME/.local/share/opencode"
  OC_AUTH_FILE="$OC_AUTH_DIR/auth.json"
  mkdir -p "$OC_DIR" "$OC_AUTH_DIR"
  chmod 700 "$OC_DIR" "$OC_AUTH_DIR"
  for _oc_target in "$OC_FILE" "$OC_AUTH_FILE"; do
    if [ -f "$_oc_target" ] && [ ! -f "${_oc_target}.bak-agent-lb" ]; then
      cp "$_oc_target" "${_oc_target}.bak-agent-lb"
      chmod 600 "${_oc_target}.bak-agent-lb"
    fi
  done
  if command -v node >/dev/null 2>&1; then
    AGENTLB_OC_CFG="$OC_FILE" AGENTLB_OC_AUTH="$OC_AUTH_FILE" AGENTLB_SETUP_URL="$URL" AGENTLB_SETUP_KEY="$KEY" node - << 'EOF'
const fs = require('fs');
const cfgPath = process.env.AGENTLB_OC_CFG;
const authPath = process.env.AGENTLB_OC_AUTH;
let cfg = {};
if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('opencode.json musi być obiektem JSON');
let auth = {};
if (fs.existsSync(authPath)) auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
if (!auth || typeof auth !== 'object' || Array.isArray(auth)) throw new Error('auth.json musi być obiektem JSON');
auth.agentlb = { type: 'api', key: process.env.AGENTLB_SETUP_KEY };
if (!cfg.provider || typeof cfg.provider !== 'object' || Array.isArray(cfg.provider)) cfg.provider = {};
cfg.provider.agentlb = {
  npm: '@ai-sdk/openai-compatible',
  name: 'AgentLB',
  options: {
    baseURL: process.env.AGENTLB_SETUP_URL + '/v1',
    apiKey: '{env:AGENT_LB_API_KEY}',
  },
  models: {
    'claude-sonnet-5': { name: 'Claude Sonnet 5 (AgentLB)' },
    'claude-sonnet-5-5': { name: 'Claude Sonnet 5.5 (AgentLB)' },
    'claude-opus-5-5': { name: 'Claude Opus 5.5 (AgentLB)' },
    'gpt-5.6-sol': { name: 'GPT-5.6 Sol (AgentLB)' },
  },
};
const writeAtomic = (target, obj) => {
  const tmp = target + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, target);
};
writeAtomic(authPath, auth);
writeAtomic(cfgPath, cfg);
EOF
    echo "Skonfigurowano OpenCode: $OC_FILE"
  elif command -v python3 >/dev/null 2>&1; then
    AGENTLB_OC_CFG="$OC_FILE" AGENTLB_OC_AUTH="$OC_AUTH_FILE" AGENTLB_SETUP_URL="$URL" AGENTLB_SETUP_KEY="$KEY" python3 - << 'EOF'
import json, os
cfg_path = os.environ['AGENTLB_OC_CFG']
auth_path = os.environ['AGENTLB_OC_AUTH']
if os.path.exists(cfg_path):
    with open(cfg_path, 'r', encoding='utf-8') as f:
        cfg = json.load(f)
else:
    cfg = {}
if os.path.exists(auth_path):
    with open(auth_path, 'r', encoding='utf-8') as f:
        auth = json.load(f)
else:
    auth = {}
if not isinstance(cfg, dict) or not isinstance(auth, dict):
    raise RuntimeError('Konfiguracja OpenCode musi być obiektem JSON')
auth['agentlb'] = {'type': 'api', 'key': os.environ['AGENTLB_SETUP_KEY']}
providers = cfg.get('provider')
if not isinstance(providers, dict):
    providers = {}
    cfg['provider'] = providers
providers['agentlb'] = {
    'npm': '@ai-sdk/openai-compatible',
    'name': 'AgentLB',
    'options': {
        'baseURL': os.environ['AGENTLB_SETUP_URL'] + '/v1',
        'apiKey': '{env:AGENT_LB_API_KEY}',
    },
    'models': {
        'claude-sonnet-5': {'name': 'Claude Sonnet 5 (AgentLB)'},
        'claude-sonnet-5-5': {'name': 'Claude Sonnet 5.5 (AgentLB)'},
        'claude-opus-5-5': {'name': 'Claude Opus 5.5 (AgentLB)'},
        'gpt-5.6-sol': {'name': 'GPT-5.6 Sol (AgentLB)'},
    },
}
for target, obj in ((auth_path, auth), (cfg_path, cfg)):
    tmp = f"{target}.tmp.{os.getpid()}"
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, indent=2)
        f.write('\n')
    os.chmod(tmp, 0o600)
    os.replace(tmp, target)
EOF
    echo "Skonfigurowano OpenCode: $OC_FILE"
  else
    echo "Ostrzeżenie: Brak node i python3 — pomijam zapis konfiguracji OpenCode (zmienne są w $ENV_FILE)." >&2
  fi
fi

# 5. Idempotentny blok powłoki w ~/.bashrc i ~/.profile
ensure_rc_block() {
  _rc="$1"
  remove_rc_block "$_rc"
  touch "$_rc"
  chmod 600 "$_rc"
  {
    printf '%s\n' "$MARKER_BEGIN"
    printf '[ -f "$HOME/.config/agent-lb/phone.env" ] && . "$HOME/.config/agent-lb/phone.env"\n'
    printf 'case ":$PATH:" in *":$HOME/bin:"*) ;; *) export PATH="$HOME/bin:$PATH" ;; esac\n'
    printf '%s\n' "$MARKER_END"
  } >> "$_rc"
}
ensure_rc_block "$HOME/.bashrc"
ensure_rc_block "$HOME/.profile"

# 6. Bezpieczny launcher ~/bin/phone-agent (bez --dangerously-skip-permissions!)
TMP_LAUNCHER=$(mktemp "${LAUNCHER_FILE}.tmp.XXXXXX")
cat > "$TMP_LAUNCHER" << 'LAUNCHER'
#!/usr/bin/env bash
set -eu
[ -f "$HOME/.config/agent-lb/phone.env" ] && . "$HOME/.config/agent-lb/phone.env"
echo "AgentLB Phone Agent (tryb z potwierdzaniem akcji — bez YOLO)."
if command -v claude >/dev/null 2>&1; then
  exec claude "$@"
elif command -v opencode >/dev/null 2>&1; then
  exec opencode "$@"
else
  echo "Brak zainstalowanego agenta (claude / opencode). Uruchom ponownie termux-setup.sh." >&2
  exit 1
fi
LAUNCHER
chmod 700 "$TMP_LAUNCHER"
mv "$TMP_LAUNCHER" "$LAUNCHER_FILE"

# 7. Opcjonalne allow-external-apps w ~/.termux/termux.properties (tylko na jawne życzenie)
if [ "$ENABLE_EXTERNAL_APPS" -eq 1 ]; then
  mkdir -p "$HOME/.termux"
  TERMUX_PROPS="$HOME/.termux/termux.properties"
  touch "$TERMUX_PROPS"
  if grep -Eq '^[[:space:]]*#?[[:space:]]*allow-external-apps[[:space:]]*=' "$TERMUX_PROPS" 2>/dev/null; then
    _tmp_props=$(mktemp "${TERMUX_PROPS}.tmp.XXXXXX")
    sed -E 's/^[[:space:]]*#?[[:space:]]*allow-external-apps[[:space:]]*=.*/allow-external-apps = true/' "$TERMUX_PROPS" > "$_tmp_props"
    mv "$_tmp_props" "$TERMUX_PROPS"
  else
    printf '\nallow-external-apps = true\n' >> "$TERMUX_PROPS"
  fi
  if command -v termux-reload-settings >/dev/null 2>&1; then
    termux-reload-settings || true
  fi
  echo "Włączono allow-external-apps = true w $TERMUX_PROPS"
fi

# 8. Opcjonalny dostęp do pamięci telefonu
if [ "$SETUP_STORAGE" -eq 1 ]; then
  if command -v termux-setup-storage >/dev/null 2>&1; then
    echo "Uruchamiam termux-setup-storage (zatwierdź uprawnienie w Androidzie)..."
    termux-setup-storage || true
  else
    echo "Uwaga: termux-setup-storage niedostępne poza Termux."
  fi
fi

# 9. Opcjonalne sprawdzenie Shizuku (rish)
if [ "$SETUP_SHIZUKU" -eq 1 ]; then
  if [ -x "$BIN_DIR/rish" ] && [ -f "$BIN_DIR/rish_shizuku.dex" ]; then
    echo "OK — znaleziono most Shizuku w $BIN_DIR/rish."
  else
    echo "Shizuku (opcjonalny dostęp ADB bez PC):"
    echo "  1. Otwórz aplikację Shizuku -> 'Uruchom przez debugowanie bezprzewodowe'."
    echo "  2. W Shizuku wybierz 'Use Shizuku in terminal apps' -> 'Export files' i zapisz pliki do ~/storage/downloads/rish."
    echo "  3. Następnie w Termux skopiuj je do ~/bin/:"
    echo "     cp ~/storage/downloads/rish/rish ~/storage/downloads/rish/rish_shizuku.dex ~/bin/ && chmod +x ~/bin/rish"
    echo "  4. Ustaw w ~/bin/rish linię: RISH_APPLICATION_ID=com.termux"
  fi
fi

echo ""
echo "=== Gotowe! ==="
echo "Załaduj środowisko:  source ~/.config/agent-lb/phone.env"
echo "Uruchom agenta:      phone-agent"
echo "Wskazówka bezpieczeństwa: na telefonie NIE używaj --dangerously-skip-permissions."
