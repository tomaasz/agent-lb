# Install interactive agylb and agylb-yolo on Windows (PowerShell);
# keep the station key out of argv and output.

[CmdletBinding()]
param(
	[string]$Url = '',
	[string]$Lang = ''
)

$ErrorActionPreference = 'Stop'

$UnsetUrlMarker = '__AGENT_LB' + '_URL__'
if (-not $Url) {
	if ($env:AGENT_LB_URL) { $Url = $env:AGENT_LB_URL }
	elseif ($env:AGENTLB_URL) { $Url = $env:AGENTLB_URL }
	else { $Url = '__AGENT_LB_URL__' }
}
$Url = $Url.TrimEnd('/')
if (-not $Url -or $Url -eq $UnsetUrlMarker) {
	throw 'agylb: Brak adresu serwera AgentLB. Podaj -Url https://agent-lb.example.com lub ustaw AGENT_LB_URL.'
}

$pyExe = $null
$pyPrefix = @()
foreach ($cand in @(
	@{ exe = 'py'; prefix = @('-3') },
	@{ exe = 'python'; prefix = @() },
	@{ exe = 'python3'; prefix = @() }
)) {
	$cmd = Get-Command $cand.exe -ErrorAction SilentlyContinue
	if (-not $cmd) { continue }
	try {
		$verOut = & $cmd.Source @($cand.prefix + @('-c', 'import os, sys; raise SystemExit(0 if os.name == ''nt'' and sys.version_info >= (3, 8) else 1)')) 2>$null
		if ($LASTEXITCODE -eq 0) {
			$pyExe = $cmd.Source
			$pyPrefix = $cand.prefix
			break
		}
	} catch {}
}
if (-not $pyExe) {
	Write-Host 'agylb: Wymagany natywny Python 3.8 lub nowszy dla Windows (py -3 lub python w PATH).' -ForegroundColor Red
	Write-Host 'Co zrobic:' -ForegroundColor Yellow
	Write-Host '  1. Zainstaluj Pythona: winget install Python.Python.3.12'
	Write-Host '     (lub pobierz z https://www.python.org/downloads/windows/ i zaznacz "Add python.exe to PATH").'
	Write-Host '  2. Otworz nowe okno PowerShell i uruchom instalator ponownie.'
	throw 'agylb wymaga Python 3.8 lub nowszego w PATH (python lub py -3).'
}

$localClientsDir = ''
if ($PSScriptRoot) {
	$candDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'clients'
	if (Test-Path $candDir) { $localClientsDir = (Resolve-Path $candDir).Path }
}

$pyCode = @'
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
    'agylb.py': '98c93283992959b6f935d915490b3d2164e64654bee4d7c049ff36ab61e793ae',
    'install_agylb.py': 'ee52c23367cf69ca23d0311b12e1bc919457207d3f57aae47a6f2f45f2708b6f',
}

def fail(message, hints=None):
    print('agylb: ' + message, file=sys.stderr)
    if hints:
        print('Co zrobi\u0107:', file=sys.stderr)
        for step in hints:
            print('  ' + step, file=sys.stderr)
    sys.exit(1)

if sys.version_info < (3, 8):
    fail(
        'Wymagany Python 3.8 lub nowszy.',
        [
            '1. Zaktualizuj Pythona: winget install Python.Python.3.12',
            '2. Otw\u00f3rz nowe okno PowerShell i uruchom instalator ponownie.',
        ],
    )

home = Path.home()
local_app = Path(os.environ.get('LOCALAPPDATA') or (home / 'AppData/Local'))
agy_found = bool(shutil.which('agy')) or any(
    p.is_file() for p in (
        home / '.local/bin/agy.exe',
        home / '.local/bin/agy.cmd',
        home / '.gemini/antigravity-cli/bin/agy.exe',
        local_app / 'Programs/Antigravity/bin/agy.exe',
        local_app / 'antigravity/bin/agy.exe',
    )
)
if not agy_found:
    fail(
        'Najpierw zainstaluj Antigravity CLI (polecenie agy) na Windows.',
        [
            '1. Zainstaluj Antigravity CLI (polecenie agy) i upewnij si\u0119, \u017ce agy.exe jest w PATH.',
            '2. Otw\u00f3rz nowe okno PowerShell i sprawd\u017a: where.exe agy',
            '3. Uruchom instalator agylb ponownie.',
        ],
    )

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
    request = urllib.request.Request(url + '/agy/credential', headers=_meta)
    with opener.open(request, timeout=10) as response:
        # Check access without persisting or displaying Google credentials.
        reply = json.loads(response.read(1048576))
    if not isinstance(reply, dict) or not isinstance(reply.get('account'), dict) or not isinstance(reply.get('token'), dict):
        fail('Niepoprawna odpowied\u017a puli Google.')
    sources = {}
    local = os.environ.get('AGYLB_SETUP_DIR')
    for filename, endpoint in (('agylb.py', 'agylb.py'), ('install_agylb.py', 'agylb-install.py')):
        stage = 'download:' + filename
        if local and (Path(local) / filename).is_file():
            raw = (Path(local) / filename).read_bytes()
        else:
            with opener.open(url + '/' + endpoint, timeout=15) as response:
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
    http_errors = {
        403: (
            'Stacja nie ma dost\u0119pu do puli Google. Sprawd\u017a jej uprawnienia w panelu.',
            [
                '1. Otw\u00f3rz panel AgentLB -> Stacje / Konfiguracja i wybierz t\u0119 stacj\u0119.',
                '2. Kliknij "W\u0142\u0105cz dost\u0119p do agylb dla tej stacji" (stacja nie mo\u017ce mie\u0107 limit\u00f3w modeli/token\u00f3w).',
                '3. Uruchom instalator ponownie.',
            ],
        ),
        401: (
            'Klucz stacji zosta\u0142 odrzucony.',
            [
                '1. Skopiuj aktualny klucz stacji z panelu AgentLB (przycisk "Kopiuj klucz").',
                '2. Uruchom instalator ponownie i wklej go przy pytaniu "Klucz stacji".',
            ],
        ),
        404: (
            'Brak wolnego konta Google lub plik\u00f3w instalatora na serwerze.',
            [
                '1. Sprawd\u017a w panelu AgentLB (Konta -> AGY), czy w puli jest aktywne konto Google.',
                '2. Je\u015bli brakuje plik\u00f3w instalatora, zaktualizuj serwer AgentLB.',
            ],
        ),
    }
    msg, hints = http_errors.get(
        exc.code,
        ('B\u0142\u0105d po\u0142\u0105czenia z AgentLB (HTTP ' + str(exc.code) + ').', ['Sprawd\u017a status serwera AgentLB i spr\u00f3buj ponownie.']),
    )
    fail(msg, hints)
except urllib.error.URLError as exc:
    if isinstance(exc.reason, ssl.SSLCertVerificationError):
        fail(
            'B\u0142\u0105d weryfikacji certyfikatu TLS po\u0142\u0105czenia z AgentLB.',
            [
                '1. Sprawd\u017a dat\u0119/godzin\u0119 systemow\u0105 Windows oraz czy VPN/proxy firmowe nie podmienia certyfikatu.',
                '2. Zweryfikuj certyfikat adresu: ' + url,
            ],
        )
    fail(
        'Brak po\u0142\u0105czenia z AgentLB. Sprawd\u017a adres URL i sie\u0107.',
        [
            '1. Sprawd\u017a po\u0142\u0105czenie w PowerShell: irm ' + url + '/health',
            '2. Zweryfikuj sie\u0107, VPN i zapor\u0119 sieciow\u0105 (firewall).',
        ],
    )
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
    hints = None
    if isinstance(exc, PermissionError):
        target_dir = home / '.config' / 'agylb'
        if isinstance(fname, str) and fname:
            fp = Path(fname)
            try:
                is_dir = fp.is_dir()
            except OSError:
                is_dir = False
            target_dir = fp if is_dir else (fp.parent if fp.parent != fp else fp)
        safe_dir = re.sub(r'[\r\n"`$]', '', str(target_dir))
        hints = [
            'Brak uprawnie\u0144 zapisu w katalogu: ' + safe_dir,
            '1. Otw\u00f3rz NOWE okno PowerShell jako Administrator (PPM -> Uruchom jako administrator).',
            '2. Przejmij katalogi agylb na w\u0142asno\u015b\u0107 i zresetuj uprawnienia:',
            '   takeown /F "' + safe_dir + '" /R /D Y',
            '   icacls "' + safe_dir + '" /reset /T /C',
            '   takeown /F "$env:USERPROFILE\\.config\\agylb" /R /D Y',
            '   icacls "$env:USERPROFILE\\.config\\agylb" /reset /T /C',
            '   takeown /F "$env:USERPROFILE\\.local\\share\\agylb" /R /D Y',
            '   icacls "$env:USERPROFILE\\.local\\share\\agylb" /reset /T /C',
            '   takeown /F "$env:USERPROFILE\\.local\\bin" /R /D Y',
            '   icacls "$env:USERPROFILE\\.local\\bin" /reset /T /C',
            '3. Zamknij okno Administratora oraz ewentualnie uruchomione procesy agy / agylb.',
            '4. W ZWYK\u0141YM oknie PowerShell (nie jako Administrator) uruchom instalator ponownie.',
            '   Je\u015bli problem wraca, sprawd\u017a Windows Defender -> Kontrolowany dost\u0119p do folderu.',
        ]
    elif isinstance(exc, RuntimeError) and 'symlink' in str(exc).lower():
        hints = [
            'Wykryto dowi\u0105zanie symboliczne (symlink) w miejscu pliku docelowego.',
            '1. Usu\u0144 lub przenie\u015b r\u0119cznie symlink z katalogu .local\\bin lub .config\\agylb.',
            '2. Uruchom instalator ponownie.',
        ]
    fail('Nie uda\u0142o si\u0119 zainstalowa\u0107 agylb. Sprawd\u017a po\u0142\u0105czenie i uprawnienia. [' + ', '.join(details) + ']', hints)
'@

$isElevated = $false
try {
	$id = [Security.Principal.WindowsIdentity]::GetCurrent()
	$principal = New-Object Security.Principal.WindowsPrincipal($id)
	$isElevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch { $isElevated = $false }
if ($isElevated) {
	Write-Warning 'Wykryto uruchomienie PowerShell jako Administrator. Po instalacji automatycznie zresetuje uprawnienia .config\agylb i .local\share\agylb dla biezacego uzytkownika.'
}

$prevUrl = $env:AGENT_LB_URL
$prevDir = $env:AGYLB_SETUP_DIR
$prevUtf8 = $env:PYTHONUTF8
try {
	$env:AGENT_LB_URL = $Url
	$env:AGYLB_SETUP_DIR = $localClientsDir
	$env:PYTHONUTF8 = '1'
	$pyCode | & $pyExe @($pyPrefix + @('-'))
	if ($LASTEXITCODE -ne 0) {
		throw "Instalacja agylb nie powiodla sie (kod $LASTEXITCODE). Wykonaj kroki naprawcze wyswietlone powyzej i uruchom instalator ponownie."
	}
	if ($isElevated) {
		$userHome = if ($HOME) { $HOME } else { $env:USERPROFILE }
		foreach ($rel in @('.config\agylb', '.local\share\agylb', '.local\bin')) {
			$dir = Join-Path $userHome $rel
			if (Test-Path -LiteralPath $dir) {
				try {
					& takeown /F $dir /R /D Y 2>$null | Out-Null
					& icacls $dir /reset /T /C 2>$null | Out-Null
				} catch {}
			}
		}
	}
} finally {
	$env:AGENT_LB_URL = $prevUrl
	$env:AGYLB_SETUP_DIR = $prevDir
	$env:PYTHONUTF8 = $prevUtf8
}

$homeDir = if ($HOME) { $HOME } elseif ($env:USERPROFILE) { $env:USERPROFILE } else { '.' }
$binDir = Join-Path $homeDir '.local\bin'
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$entries = @()
if ($userPath) { $entries = @($userPath -split ';' | Where-Object { $_ -and $_.Trim() }) }
$normBin = $binDir.TrimEnd('\').ToLowerInvariant()
$hasInUser = $entries | Where-Object { $_.TrimEnd('\').ToLowerInvariant() -eq $normBin }
if (-not $hasInUser) {
	$newUserPath = if ($entries.Count -gt 0) { ($entries + $binDir) -join ';' } else { $binDir }
	[Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
}
$procEntries = @($env:Path -split ';' | Where-Object { $_ -and $_.Trim() })
$hasInProc = $procEntries | Where-Object { $_.TrimEnd('\').ToLowerInvariant() -eq $normBin }
if (-not $hasInProc) {
	$env:Path = if ($env:Path) { "$binDir;$env:Path" } else { $binDir }
}

Write-Host 'Gotowe. Zainstalowano polecenia: agylb (standardowe uprawnienia) oraz agylb-yolo (bez pytan o akceptacje).'
Write-Host "Dodano $binDir do PATH (biezaca sesja i profil uzytkownika Windows)."
Write-Host 'Uruchom: agylb doctor, potem agylb lub agylb-yolo w katalogu projektu.'
