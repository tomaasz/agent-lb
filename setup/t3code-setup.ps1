# t3code-setup.ps1 — Konfigurator integracji AgentLB z T3 Code (github.com/pingdotgg/t3code) dla Windows PowerShell
#
# Użycie:
#   & ([scriptblock]::Create((irm https://agent-lb.example.com/t3code-setup.ps1))) -Key <KLUCZ_STACJI>
#   $env:AGENT_LB_API_KEY = '<KLUCZ_STACJI>'; & ([scriptblock]::Create((irm https://agent-lb.example.com/t3code-setup.ps1)))
#   .\setup\t3code-setup.ps1 -Url https://agent-lb.example.com -Key <KLUCZ_STACJI>

[CmdletBinding()]
param(
	[string]$Url = '__AGENT_LB_URL__',
	[string]$Key = '',
	[string]$T3Home = '',
	[string]$InstancePrefix = '',
	[switch]$Help
)

$ErrorActionPreference = 'Stop'

if ($Help) {
	Write-Host 'Użycie: t3code-setup.ps1 [-Key KLUCZ] [-Url URL] [-T3Home KATALOG] [-InstancePrefix PREFIKS]'
	Write-Host ''
	Write-Host 'Opcje:'
	Write-Host '  -Key KLUCZ                 Klucz stacji roboczej AgentLB (tc-...)'
	Write-Host '  -Url URL                   Adres URL instancji AgentLB (lub zmienna AGENT_LB_URL)'
	Write-Host '  -T3Home KATALOG            Katalog bazowy T3 Code (domyślnie: $env:T3CODE_HOME lub ~\.t3)'
	Write-Host '  -InstancePrefix PREFIKS    Tworzy osobne instancje <prefiks>-claude i <prefiks>-codex'
	Write-Host '  -Help                      Wyświetla tę pomoc'
	return
}

# __AGENTLB_COMMON_PS1_BEGIN__
$_agentlbCommonPs1 = if ($PSScriptRoot) { Join-Path $PSScriptRoot 'lib\common.ps1' } else { '' }
if ($_agentlbCommonPs1 -and (Test-Path -LiteralPath $_agentlbCommonPs1)) {
	. $_agentlbCommonPs1
} else {
	throw 'BŁĄD: Brak biblioteki setup/lib/common.ps1 (uruchom z repo lub pobierz przez serwer AgentLB).'
}
# __AGENTLB_COMMON_PS1_END__

$Url = Resolve-AgentLbUrl -Url $Url
if (-not (Test-AgentLbUrlConfigured $Url)) {
	throw 'BŁĄD: Brak adresu serwera AgentLB. Podaj -Url https://agent-lb.example.com lub ustaw zmienną AGENT_LB_URL.'
}
if ($Url -match '[\r\n"\\]') {
	throw 'BŁĄD: Adres URL zawiera niedozwolone znaki (CR/LF, cudzysłów lub ukośnik odwrotny).'
}

$savedKeyFromStore = $false
if (-not $Key) {
	if ($env:AGENT_LB_API_KEY) { $Key = $env:AGENT_LB_API_KEY }
	elseif ($env:AGENTLB_API_KEY) { $Key = $env:AGENTLB_API_KEY }
	elseif ($env:OPENAI_API_KEY) { $Key = $env:OPENAI_API_KEY }
	else {
		foreach ($regName in @('AGENT_LB_API_KEY', 'CODEX_LB_API_KEY', 'ANTHROPIC_API_KEY')) {
			$regVal = [Environment]::GetEnvironmentVariable($regName, 'User')
			if ($regVal) { $Key = $regVal; $savedKeyFromStore = $true; break }
		}
	}
}
if ($Key -and $savedKeyFromStore) {
	$interactive = $false
	try { $interactive = -not [Console]::IsInputRedirected } catch { $interactive = $false }
	if ($interactive) {
		$masked = if ($Key.Length -gt 9) { $Key.Substring(0, 5) + '...' + $Key.Substring($Key.Length - 4) } else { '****' }
		$secNew = Read-Host -Prompt "Wykryto istniejącą instalację (klucz $masked). Enter aby zachować lub wklej nowy klucz" -AsSecureString
		$bstrNew = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secNew)
		try {
			$entered = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstrNew)
		} finally {
			[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrNew)
		}
		if ($entered -and $entered.Trim()) { $Key = $entered.Trim() }
	}
}
if (-not $Key) {
	$secKey = Read-Host -Prompt 'Podaj klucz stacji AgentLB (tc-...)' -AsSecureString
	$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secKey)
	try {
		$Key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
	} finally {
		[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
	}
}
if (-not $Key -or -not $Key.Trim()) {
	throw 'BŁĄD: Nie podano klucza API. Użyj -Key <KLUCZ> lub zmiennej środowiskowej AGENT_LB_API_KEY.'
}
$Key = $Key.Trim()
if ($Key -match '[\r\n]') {
	throw 'BŁĄD: Klucz API zawiera niedozwolone znaki nowej linii (CR/LF).'
}

if ($InstancePrefix -and ($InstancePrefix -notmatch '^[a-zA-Z][a-zA-Z0-9_-]{0,48}$')) {
	throw 'BŁĄD: -InstancePrefix musi zaczynać się od litery i zawierać wyłącznie [a-zA-Z0-9_-] (maks. 49 znaków).'
}

$HomeDir = [Environment]::GetFolderPath('UserProfile')
if (-not $HomeDir) { $HomeDir = $HOME }

if (-not $T3Home) {
	if ($env:T3CODE_HOME) { $T3Home = $env:T3CODE_HOME }
	else { $T3Home = Join-Path $HomeDir '.t3' }
}
$T3Home = $T3Home.TrimEnd('\', '/')

$ClaudeInstanceId = if ($InstancePrefix) { "$InstancePrefix-claude" } else { 'claudeAgent' }
$CodexInstanceId = if ($InstancePrefix) { "$InstancePrefix-codex" } else { 'codex' }
$AgyInstanceId = if ($InstancePrefix) { "$InstancePrefix-antigravity" } else { 'antigravity' }
$agylbBase = if ($env:AGYLB_HOME -and $env:AGYLB_HOME.Trim()) { $env:AGYLB_HOME.Trim().TrimEnd('\', '/') } else { Join-Path $HomeDir '.local\share\agylb' }
$agylbT3Dir = Join-Path $agylbBase 't3'
$agylbT3Exe = Join-Path $agylbT3Dir 'agy.exe'
$agylbT3Cmd = Join-Path $agylbT3Dir 'agy.cmd'
$agylbT3Shim = if (Test-Path -LiteralPath $agylbT3Exe -PathType Leaf) { $agylbT3Exe } else { $agylbT3Cmd }
$hasAgylbT3Shim = Test-Path -LiteralPath $agylbT3Shim -PathType Leaf
$UsageUrl = if ($InstancePrefix) {
	$baseUsage = "$Url/api/t3code/usage?claudeInstanceId=$ClaudeInstanceId&codexInstanceId=$CodexInstanceId"
	if ($hasAgylbT3Shim) { "$baseUsage&agyInstanceId=$AgyInstanceId" } else { $baseUsage }
} else {
	"$Url/api/t3code/usage"
}

function Test-AgentLbEndpoint {
	param([string]$TargetUrl, [hashtable]$Headers)
	try {
		$resp = Invoke-WebRequest -Uri $TargetUrl -Method Get -Headers $Headers -TimeoutSec 10 -UseBasicParsing -ErrorAction Stop
		return [int]$resp.StatusCode
	} catch {
		if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
			return [int]$_.Exception.Response.StatusCode
		}
		return 0
	}
}

Write-Host "Sprawdzam połączenie z $Url..."
$httpStatus = Test-AgentLbEndpoint -TargetUrl "$Url/v1/models" -Headers @{ 'x-api-key' = $Key }
if ($httpStatus -ne 200 -and $httpStatus -ne 401 -and $httpStatus -ne 403) {
	$httpStatus = Test-AgentLbEndpoint -TargetUrl "$Url/v1/models" -Headers @{ Authorization = "Bearer $Key" }
}
if ($httpStatus -eq 200) {
	Write-Host 'OK — połączenie z AgentLB nawiązane pomyślnie.'
} elseif ($httpStatus -eq 401 -or $httpStatus -eq 403) {
	throw "BŁĄD: Serwer AgentLB odrzucił podany klucz stacji (HTTP $httpStatus). Sprawdź klucz i spróbuj ponownie."
} else {
	Write-Warning "Proxy zwróciło status HTTP $httpStatus, kontynuuję konfigurację..."
}

$usageStatus = Test-AgentLbEndpoint -TargetUrl $UsageUrl -Headers @{ Authorization = "Bearer $Key" }
if ($usageStatus -eq 200) {
	Write-Host 'OK — endpoint limitów T3 Code (/api/t3code/usage) odpowiada poprawnie.'
} elseif ($usageStatus -eq 401 -or $usageStatus -eq 403) {
	throw "BŁĄD: Endpoint limitów T3 Code odrzucił podany klucz stacji (HTTP $usageStatus). Sprawdź klucz i spróbuj ponownie."
}

# Transakcja wieloplikowa z rollbackiem
$txDir = Join-Path ([IO.Path]::GetTempPath()) ("agentlb-t3-tx-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $txDir -Force | Out-Null
$txRecords = New-Object System.Collections.Generic.List[hashtable]
$txCommitted = $false
$txSeq = 0
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Register-TxFile {
	param([string]$Target)
	foreach ($r in $txRecords) {
		if ($r.Target -eq $Target) { return }
	}
	$existed = Test-Path -LiteralPath $Target -PathType Leaf
	$snap = $null
	if ($existed) {
		$script:txSeq++
		$snap = Join-Path $txDir "$($script:txSeq).snap"
		Copy-Item -LiteralPath $Target -Destination $snap -Force
	}
	$txRecords.Add(@{ Target = $Target; Existed = $existed; Snap = $snap }) | Out-Null
}

function Write-TextAtomic {
	param([string]$Target, [string]$Content)
	if (Test-Path -LiteralPath $Target -PathType Container) {
		throw "BŁĄD: Cel zapisu jest katalogiem: $Target"
	}
	$parent = Split-Path -Parent $Target
	if ($parent -and -not (Test-Path -LiteralPath $parent)) {
		New-Item -ItemType Directory -Path $parent -Force | Out-Null
	}
	$tmp = Join-Path $parent (".agentlb-tmp-" + [Guid]::NewGuid().ToString('N'))
	try {
		[IO.File]::WriteAllText($tmp, $Content, $utf8NoBom)
		Move-Item -LiteralPath $tmp -Destination $Target -Force
	} catch {
		if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
		throw
	}
}

function ConvertTo-HashtableDeep {
	param($Obj)
	if ($null -eq $Obj) { return $null }
	if ($Obj -is [System.Collections.IDictionary]) {
		$h = [ordered]@{}
		foreach ($k in $Obj.Keys) { $h[$k] = ConvertTo-HashtableDeep $Obj[$k] }
		return $h
	}
	if ($Obj -is [PSCustomObject]) {
		$h = [ordered]@{}
		foreach ($p in $Obj.PSObject.Properties) { $h[$p.Name] = ConvertTo-HashtableDeep $p.Value }
		return $h
	}
	if (($Obj -is [System.Collections.IEnumerable]) -and -not ($Obj -is [string])) {
		$list = New-Object System.Collections.ArrayList
		foreach ($item in $Obj) { [void]$list.Add((ConvertTo-HashtableDeep $item)) }
		return ,$list.ToArray()
	}
	return $Obj
}

function Read-JsonObjectSafe {
	param([string]$Path, [switch]$Strict)
	if (Test-Path -LiteralPath $Path -PathType Container) {
		throw "BŁĄD: Cel odczytu jest katalogiem: $Path"
	}
	if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
		return [ordered]@{}
	}
	$raw = [IO.File]::ReadAllText($Path, $utf8NoBom).Trim()
	if (-not $raw) { return [ordered]@{} }
	try {
		$parsed = ConvertTo-HashtableDeep ($raw | ConvertFrom-Json)
		if ($parsed -is [System.Collections.IDictionary]) { return $parsed }
		return [ordered]@{}
	} catch {
		if ($Strict) { throw }
		return [ordered]@{}
	}
}

function Update-ProviderEnvList {
	param($Existing, [array]$Updates, [string[]]$Removals = @())
	$removeSet = New-Object System.Collections.Generic.HashSet[string]
	foreach ($r in $Removals) { [void]$removeSet.Add($r) }
	$ordered = [ordered]@{}
	if ($Existing -is [System.Collections.IEnumerable] -and -not ($Existing -is [string])) {
		foreach ($item in $Existing) {
			if ($item -is [System.Collections.IDictionary] -and $item.Contains('name') -and $item['name']) {
				$n = [string]$item['name']
				if (-not $removeSet.Contains($n)) { $ordered[$n] = $item }
			}
		}
	}
	foreach ($u in $Updates) {
		$ordered[$u.name] = [ordered]@{
			name = [string]$u.name
			value = [string]$u.value
			sensitive = [bool]$u.sensitive
		}
	}
	$result = New-Object System.Collections.ArrayList
	foreach ($k in $ordered.Keys) { [void]$result.Add($ordered[$k]) }
	return ,$result.ToArray()
}

function Merge-AnthropicCustomHeaders {
	param($ExistingEnv, [string]$KeyValue, [bool]$IncludeKey)
	$rawVal = ''
	if ($ExistingEnv -is [System.Collections.IEnumerable] -and -not ($ExistingEnv -is [string])) {
		foreach ($e in $ExistingEnv) {
			if ($e -is [System.Collections.IDictionary] -and $e['name'] -eq 'ANTHROPIC_CUSTOM_HEADERS' -and $e['value'] -is [string] -and -not $e['valueRedacted']) {
				$rawVal = $e['value']
				break
			}
		}
	}
	$lines = New-Object System.Collections.Generic.List[string]
	foreach ($line in ($rawVal -split "`r?`n")) {
		$trimmed = $line.Trim()
		if ($trimmed -and -not $trimmed.ToLowerInvariant().StartsWith('x-api-key:')) {
			$lines.Add($trimmed) | Out-Null
		}
	}
	if ($IncludeKey) { $lines.Add("x-api-key: $KeyValue") | Out-Null }
	return ($lines -join "`n")
}

function Backup-T3ConfigOnce {
	param([string]$Target)
	if (-not (Test-Path -LiteralPath $Target -PathType Leaf)) { return $null }
	$backup = "$Target.bak-agent-lb"
	if (Test-Path -LiteralPath $backup) { return $null }
	Copy-Item -LiteralPath $Target -Destination $backup -Force
	return $backup
}

try {
	$claudeDir = Join-Path $HomeDir '.claude'
	$oauthCreds = Join-Path $claudeDir '.credentials.json'
	$isOAuth = Test-Path -LiteralPath $oauthCreds -PathType Leaf
	if ($isOAuth) {
		Write-Host 'Wykryto sesję OAuth Claude Code — używam x-api-key w nagłówkach.'
	}

	# 1. Konfiguracja Claude Code (~/.claude/settings.json)
	$claudeSettingsPath = Join-Path $claudeDir 'settings.json'
	Register-TxFile -Target $claudeSettingsPath
	if (Test-Path -LiteralPath $claudeSettingsPath -PathType Leaf) {
		$bak = Backup-T3ConfigOnce -Target $claudeSettingsPath
		if ($bak) { Register-TxFile -Target $bak }
	}
	$claudeData = Read-JsonObjectSafe -Path $claudeSettingsPath
	if (-not ($claudeData['env'] -is [System.Collections.IDictionary])) {
		$claudeData['env'] = [ordered]@{}
	}
	$claudeData['env']['ANTHROPIC_BASE_URL'] = $Url
	$existingHeaderLines = New-Object System.Collections.Generic.List[string]
	if ($claudeData['env']['ANTHROPIC_CUSTOM_HEADERS'] -is [string]) {
		foreach ($l in ($claudeData['env']['ANTHROPIC_CUSTOM_HEADERS'] -split "`r?`n")) {
			$t = $l.Trim()
			if ($t -and -not $t.ToLowerInvariant().StartsWith('x-api-key:')) {
				$existingHeaderLines.Add($t) | Out-Null
			}
		}
	}
	if ($isOAuth) {
		$claudeData['env'].Remove('ANTHROPIC_API_KEY')
		$existingHeaderLines.Add("x-api-key: $Key") | Out-Null
		$claudeData['env']['ANTHROPIC_CUSTOM_HEADERS'] = ($existingHeaderLines -join "`n")
	} else {
		$claudeData['env']['ANTHROPIC_API_KEY'] = $Key
		if ($existingHeaderLines.Count -gt 0) {
			$claudeData['env']['ANTHROPIC_CUSTOM_HEADERS'] = ($existingHeaderLines -join "`n")
		} else {
			$claudeData['env'].Remove('ANTHROPIC_CUSTOM_HEADERS')
		}
	}
	Write-TextAtomic -Target $claudeSettingsPath -Content (($claudeData | ConvertTo-Json -Depth 20) + "`n")
	Write-Host "Zaktualizowano konfigurację Claude Code: $claudeSettingsPath"

	# 2. Konfiguracja Codex CLI (~/.codex/config.json i config.toml)
	$codexDir = Join-Path $HomeDir '.codex'
	$codexConfPath = Join-Path $codexDir 'config.json'
	Register-TxFile -Target $codexConfPath
	if (Test-Path -LiteralPath $codexConfPath -PathType Leaf) {
		$bak = Backup-T3ConfigOnce -Target $codexConfPath
		if ($bak) { Register-TxFile -Target $bak }
	}
	$codexData = Read-JsonObjectSafe -Path $codexConfPath
	$codexData['base_url'] = "$Url/backend-api/codex"
	Write-TextAtomic -Target $codexConfPath -Content (($codexData | ConvertTo-Json -Depth 20) + "`n")
	Write-Host "Zaktualizowano konfigurację Codex CLI: $codexConfPath"

	$codexTomlPath = Join-Path $codexDir 'config.toml'
	Register-TxFile -Target $codexTomlPath
	$existingToml = if (Test-Path -LiteralPath $codexTomlPath -PathType Leaf) {
		[IO.File]::ReadAllText($codexTomlPath, $utf8NoBom)
	} else { '' }
	if ($existingToml -notlike '*model_providers.codex-lb*') {
		if (Test-Path -LiteralPath $codexTomlPath -PathType Leaf) {
			$bak = Backup-T3ConfigOnce -Target $codexTomlPath
			if ($bak) { Register-TxFile -Target $bak }
		}
		$tomlBlock = @"

# >>> codexlb >>> (zarządzane przez agent-lb)
[model_providers.codex-lb]
name = "openai"
base_url = "$Url/backend-api/codex"
wire_api = "responses"
supports_websockets = false
requires_openai_auth = true
env_key = "CODEX_LB_API_KEY"

[profiles.codexlb]
model = "gpt-5.6-sol"
model_provider = "codex-lb"
model_reasoning_effort = "xhigh"
# <<< codexlb <<<
"@
		Write-TextAtomic -Target $codexTomlPath -Content ($existingToml + $tomlBlock + "`n")
		Write-Host "Zaktualizowano profil Codex TOML: $codexTomlPath"
	}

	# 3. Konfiguracja T3 Code ($T3Home\userdata\settings.json)
	$t3SettingsPath = Join-Path (Join-Path $T3Home 'userdata') 'settings.json'
	Register-TxFile -Target $t3SettingsPath
	if (Test-Path -LiteralPath $t3SettingsPath -PathType Leaf) {
		$bak = Backup-T3ConfigOnce -Target $t3SettingsPath
		if ($bak) { Register-TxFile -Target $bak }
	}
	$t3Settings = Read-JsonObjectSafe -Path $t3SettingsPath -Strict
	if (-not ($t3Settings['providerInstances'] -is [System.Collections.IDictionary])) {
		$t3Settings['providerInstances'] = [ordered]@{}
	}

	$prevClaude = if ($t3Settings['providerInstances'][$ClaudeInstanceId] -is [System.Collections.IDictionary]) {
		$t3Settings['providerInstances'][$ClaudeInstanceId]
	} else { [ordered]@{} }
	$claudeUpdates = New-Object System.Collections.ArrayList
	[void]$claudeUpdates.Add(@{ name = 'ANTHROPIC_BASE_URL'; value = $Url; sensitive = $false })
	$claudeRemovals = @()
	if ($isOAuth) {
		$claudeRemovals = @('ANTHROPIC_API_KEY')
		[void]$claudeUpdates.Add(@{
			name = 'ANTHROPIC_CUSTOM_HEADERS'
			value = (Merge-AnthropicCustomHeaders -ExistingEnv $prevClaude['environment'] -KeyValue $Key -IncludeKey $true)
			sensitive = $true
		})
	} else {
		[void]$claudeUpdates.Add(@{ name = 'ANTHROPIC_API_KEY'; value = $Key; sensitive = $true })
		$remainingHeaders = Merge-AnthropicCustomHeaders -ExistingEnv $prevClaude['environment'] -KeyValue $Key -IncludeKey $false
		if ($remainingHeaders) {
			[void]$claudeUpdates.Add(@{ name = 'ANTHROPIC_CUSTOM_HEADERS'; value = $remainingHeaders; sensitive = $false })
		} else {
			$claudeRemovals = @('ANTHROPIC_CUSTOM_HEADERS')
		}
	}
	$prevClaude['driver'] = 'claudeAgent'
	if ($InstancePrefix -and -not $prevClaude['displayName']) { $prevClaude['displayName'] = 'Claude (AgentLB)' }
	$prevClaude['enabled'] = $true
	$prevClaude['environment'] = Update-ProviderEnvList -Existing $prevClaude['environment'] -Updates $claudeUpdates.ToArray() -Removals $claudeRemovals
	$t3Settings['providerInstances'][$ClaudeInstanceId] = $prevClaude

	$prevCodex = if ($t3Settings['providerInstances'][$CodexInstanceId] -is [System.Collections.IDictionary]) {
		$t3Settings['providerInstances'][$CodexInstanceId]
	} else { [ordered]@{} }
	$codexUpdates = @(
		@{ name = 'CODEX_BASE_URL'; value = "$Url/backend-api/codex"; sensitive = $false },
		@{ name = 'OPENAI_BASE_URL'; value = "$Url/v1"; sensitive = $false },
		@{ name = 'OPENAI_API_KEY'; value = $Key; sensitive = $true },
		@{ name = 'CODEX_LB_API_KEY'; value = $Key; sensitive = $true }
	)
	$prevCodex['driver'] = 'codex'
	if ($InstancePrefix -and -not $prevCodex['displayName']) { $prevCodex['displayName'] = 'Codex (AgentLB)' }
	$prevCodex['enabled'] = $true
	$prevCodex['environment'] = Update-ProviderEnvList -Existing $prevCodex['environment'] -Updates $codexUpdates
	$t3Settings['providerInstances'][$CodexInstanceId] = $prevCodex

	if ($hasAgylbT3Shim) {
		$prevAgy = if ($t3Settings['providerInstances'][$AgyInstanceId] -is [System.Collections.IDictionary]) {
			$t3Settings['providerInstances'][$AgyInstanceId]
		} else { [ordered]@{} }
		$prevAgyCfg = if ($prevAgy['config'] -is [System.Collections.IDictionary]) {
			$prevAgy['config']
		} else { [ordered]@{} }
		$prevAgyCfg['authMethod'] = 'oauth-personal'
		$prevAgyCfg['binaryPath'] = $agylbT3Shim
		$prevAgy['driver'] = 'antigravity'
		if ($InstancePrefix -and -not $prevAgy['displayName']) { $prevAgy['displayName'] = 'Antigravity (AgentLB)' }
		$prevAgy['enabled'] = $true
		$prevAgy['config'] = $prevAgyCfg
		$t3Settings['providerInstances'][$AgyInstanceId] = $prevAgy
	}

	if (-not ($t3Settings['textGenerators'] -is [System.Collections.IDictionary])) {
		$t3Settings['textGenerators'] = [ordered]@{}
	}
	$t3Settings['textGenerators']['agentlb'] = [ordered]@{
		kind = 'openaiCompatible'
		label = 'AgentLB'
		baseUrl = "$Url/v1"
		apiKey = $Key
		enabled = $true
	}

	if (-not ($t3Settings['usageLimitSources'] -is [System.Collections.IDictionary])) {
		$t3Settings['usageLimitSources'] = [ordered]@{}
	}
	$t3Settings['usageLimitSources']['agentlb'] = [ordered]@{
		kind = 'http'
		label = 'AgentLB Pool'
		url = $UsageUrl
		managementKey = $Key
		enabled = $true
	}

	Write-TextAtomic -Target $t3SettingsPath -Content (($t3Settings | ConvertTo-Json -Depth 20) + "`n")
	Write-Host "Zaktualizowano ustawienia T3 Code: $t3SettingsPath"

	# 4. Zmienne środowiskowe użytkownika Windows (dla terminali w T3 Code i CLI)
	[Environment]::SetEnvironmentVariable('ANTHROPIC_BASE_URL', $Url, 'User')
	if ($isOAuth) {
		[Environment]::SetEnvironmentVariable('ANTHROPIC_API_KEY', $null, 'User')
		[Environment]::SetEnvironmentVariable('ANTHROPIC_CUSTOM_HEADERS', "x-api-key: $Key", 'User')
	} else {
		[Environment]::SetEnvironmentVariable('ANTHROPIC_API_KEY', $Key, 'User')
		[Environment]::SetEnvironmentVariable('ANTHROPIC_CUSTOM_HEADERS', $null, 'User')
	}
	[Environment]::SetEnvironmentVariable('OPENAI_BASE_URL', "$Url/v1", 'User')
	[Environment]::SetEnvironmentVariable('OPENAI_API_KEY', $Key, 'User')
	[Environment]::SetEnvironmentVariable('CODEX_BASE_URL', "$Url/backend-api/codex", 'User')
	[Environment]::SetEnvironmentVariable('CODEX_LB_API_KEY', $Key, 'User')
	[Environment]::SetEnvironmentVariable('AGENT_LB_URL', $Url, 'User')
	[Environment]::SetEnvironmentVariable('AGENT_LB_API_KEY', $Key, 'User')

	$txCommitted = $true
} catch {
	if (-not $txCommitted) {
		Write-Warning '[Rollback] Przywracanie zmodyfikowanych plików po błędzie...'
		for ($i = $txRecords.Count - 1; $i -ge 0; $i--) {
			$rec = $txRecords[$i]
			try {
				if ($rec.Existed -and $rec.Snap -and (Test-Path -LiteralPath $rec.Snap)) {
					Copy-Item -LiteralPath $rec.Snap -Destination $rec.Target -Force
				} elseif (-not $rec.Existed -and (Test-Path -LiteralPath $rec.Target -PathType Leaf)) {
					Remove-Item -LiteralPath $rec.Target -Force
				}
			} catch {}
		}
	}
	throw
} finally {
	if (Test-Path -LiteralPath $txDir) {
		Remove-Item -LiteralPath $txDir -Recurse -Force -ErrorAction SilentlyContinue
	}
}

Write-Host ''
Write-Host '================================================================='
Write-Host '  AgentLB został pomyślnie zintegrowany z T3 Code!'
Write-Host '================================================================='
Write-Host "  • Proxy:          $Url"
Write-Host "  • T3 settings:    $t3SettingsPath"
Write-Host "  • Instancje:      $ClaudeInstanceId (Claude), $CodexInstanceId (Codex)"
Write-Host "  • Text Generator: AgentLB ($Url/v1)"
Write-Host "  • Limity (HTTP):  $UsageUrl"
Write-Host ''
Write-Host 'Następne kroki:'
Write-Host '  1. Jeśli T3 Code działa jako usługa w tle: t3 service restart'
Write-Host '  2. Jeśli używasz aplikacji desktopowej T3 Code: uruchom ją ponownie'
Write-Host '  3. W T3 Code sprawdź: Settings -> Providers, Text generators -> AgentLB oraz Usage -> Limits.'
Write-Host '================================================================='
