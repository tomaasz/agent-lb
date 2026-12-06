#!/usr/bin/env bash
# Install interactive agylb; keep the station key out of argv and output.
set -eu
URL="${AGENT_LB_URL:-__AGENT_LB_URL__}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --url) URL="${2%/}"; shift ;;
    --lang) shift ;;
    -h|--help) echo 'agylb-setup.sh --url URL; klucz: AGENT_LB_API_KEY'; exit 0 ;;
    *) echo 'Nieznana opcja instalatora agylb.' >&2; exit 2 ;;
  esac
  shift
done
_UNSET_URL_MARKER="__AGENT_LB""_URL__"
if [ -z "$URL" ] || [ "$URL" = "$_UNSET_URL_MARKER" ]; then
  echo 'agylb: Brak adresu serwera AgentLB. Podaj --url https://agent-lb.example.com lub ustaw AGENT_LB_URL.' >&2
  exit 1
fi
case "$(uname -s)" in Linux|Darwin) ;; *) echo 'Uruchom instalator agylb w Linux, macOS lub WSL.' >&2; exit 1 ;; esac
command -v python3 >/dev/null 2>&1 || { echo 'agylb wymaga Python 3.8+.' >&2; exit 1; }
AGYLB_SETUP_DIR=''
if [ -f "${BASH_SOURCE[0]:-}" ]; then
  if [ -d "$(dirname "${BASH_SOURCE[0]}")/../clients" ]; then
    AGYLB_SETUP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../clients" && pwd)"
  fi
fi
export AGYLB_SETUP_DIR
AGENT_LB_URL="$URL" python3 - <<'PY'
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request

EXPECTED_SHA256 = {
    'agylb.py': '83feea5953a961f2ea62f8229ed4a8d5c34f960f4d2855878496d2f93c2e0925',
    'install_agylb.py': '95f78a6c5d7acbbcddbc6ef77411096dda89da208f889a6ed490f959b5d49175',
}

def fail(message):
    print('agylb: ' + message, file=sys.stderr)
    sys.exit(1)

if sys.version_info < (3, 8):
    fail('Wymagany Python 3.8 lub nowszy.')
if not (shutil.which('agy') or os.access(str(Path.home()/'.local/bin/agy'), os.X_OK)):
    fail('Najpierw zainstaluj Antigravity CLI (polecenie agy).')
url = os.environ['AGENT_LB_URL'].rstrip('/')
key = os.environ.get('AGENT_LB_API_KEY', '')
parsed = urllib.parse.urlsplit(url)
if (parsed.scheme != 'https' and not (parsed.scheme == 'http' and parsed.hostname in ('127.0.0.1', '::1'))) or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
    fail('Adres AgentLB wymaga HTTPS (HTTP tylko lokalnie).')
if not key or any(c in key for c in '\r\n'):
    fail('Podaj klucz stacji w AGENT_LB_API_KEY.')

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

ssl_ctx = ssl.create_default_context()
ssl_ctx.verify_flags &= ~getattr(ssl, 'VERIFY_X509_STRICT', 0)
opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=ssl_ctx))
stage = 'init'
try:
    stage = 'credential'
    _meta = {'x-api-key': key, 'X-AgentLB-Process': 'agylb-setup', 'X-AgentLB-Pid': str(os.getpid())}
    try:
        _raw_host = socket.gethostname() or ''
    except OSError:
        _raw_host = ''
    _host = re.sub(r'[^A-Za-z0-9._-]', '', _raw_host)[:64]
    if _host:
        _meta['X-AgentLB-Host'] = _host
    request = urllib.request.Request(url+'/agy/credential', headers=_meta)
    with opener.open(request, timeout=10) as response:
        # Check access without persisting or displaying Google credentials.
        reply = json.loads(response.read(1048576))
    if not isinstance(reply, dict) or not isinstance(reply.get('account'), dict) or not isinstance(reply.get('token'), dict):
        fail('Niepoprawna odpowiedź puli Google.')
    sources = {}
    local = os.environ.get('AGYLB_SETUP_DIR')
    for filename, endpoint in (('agylb.py', 'agylb.py'), ('install_agylb.py', 'agylb-install.py')):
        stage = 'download:' + filename
        if local and (Path(local)/filename).is_file():
            raw = (Path(local)/filename).read_bytes()
        else:
            with opener.open(url+'/'+endpoint, timeout=15) as response:
                raw = response.read(1048576)
        stage = 'verify:' + filename
        actual = hashlib.sha256(raw).hexdigest()
        if not hmac.compare_digest(actual, EXPECTED_SHA256[filename]):
            fail('Niepoprawna suma kontrolna SHA-256 pliku ' + filename + '.')
        sources[filename] = raw.decode('utf-8')
        compile(sources[filename], filename, 'exec')
    stage = 'install'
    payload = {'source': sources['agylb.py'], 'settings': {'url': url, 'key': key}}
    sys.stdin = io.StringIO(json.dumps(payload))
    exec(compile(sources['install_agylb.py'], 'install_agylb.py', 'exec'), {'__name__': '__main__'})
except urllib.error.HTTPError as exc:
    fail({403: 'Stacja nie ma dostępu do puli Google. Sprawdź jej uprawnienia w panelu.',
          401: 'Klucz stacji został odrzucony.', 404: 'Brak wolnego konta Google lub plików instalatora na serwerze.'}.get(exc.code, 'Błąd połączenia z AgentLB.'))
except urllib.error.URLError as exc:
    if isinstance(exc.reason, ssl.SSLCertVerificationError):
        fail('Błąd weryfikacji certyfikatu TLS połączenia z AgentLB.')
    fail('Brak połączenia z AgentLB. Sprawdź adres URL i sieć.')
except (OSError, ValueError, SyntaxError, RuntimeError) as exc:
    details = ['etap=' + stage, 'typ=' + type(exc).__name__]
    winerr = getattr(exc, 'winerror', None)
    errno_val = getattr(exc, 'errno', None)
    if isinstance(winerr, int):
        details.append('winerror=' + str(winerr))
    elif isinstance(errno_val, int):
        details.append('errno=' + str(errno_val))
    fname = getattr(exc, 'filename', None)
    if isinstance(fname, str) and fname:
        details.append('plik=' + Path(fname).name)
    fail('Nie udało się zainstalować agylb. Sprawdź połączenie i uprawnienia. [' + ', '.join(details) + ']')
print('Gotowe. Zainstalowano polecenia: agylb (standardowe uprawnienia) oraz agylb-yolo (bez pytań o akceptację).')
print('Uruchom: agylb doctor (albo ~/.local/bin/agylb doctor w bieżącym terminalu), potem agylb lub agylb-yolo w katalogu projektu.')
print('Katalog ~/.local/bin dodano do plików powłoki (jeśli istnieją); otwórz nowy terminal, jeśli polecenie nie jest jeszcze w PATH.')
PY
