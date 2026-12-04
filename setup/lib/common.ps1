# Shared PowerShell installer core for setup/setup.ps1 and setup/codexlb-setup.ps1 (Phase 23, MOD-02).
# Automatically inlined by src/setup-assets.js when scripts are served over HTTP.

$script:AgentLbUnsetUrlMarker = '__AGENT_LB' + '_URL__'

function Test-AgentLbUrlConfigured {
	param([string]$Url)
	return (-not [string]::IsNullOrWhiteSpace($Url)) -and ($Url.Trim() -ne $script:AgentLbUnsetUrlMarker)
}

function Resolve-AgentLbUrl {
	param(
		[string]$Url = '',
		[string[]]$EnvNames = @('AGENT_LB_URL', 'AGENTLB_URL'),
		[string]$DefaultUrl = ''
	)
	$resolved = $Url
	if (-not (Test-AgentLbUrlConfigured $resolved)) {
		foreach ($envName in $EnvNames) {
			$candidate = [Environment]::GetEnvironmentVariable($envName)
			if (-not [string]::IsNullOrWhiteSpace($candidate)) {
				$resolved = $candidate
				break
			}
		}
	}
	if (-not (Test-AgentLbUrlConfigured $resolved) -and $DefaultUrl) {
		$resolved = $DefaultUrl
	}
	if ($null -eq $resolved) { return '' }
	return $resolved.Trim().TrimEnd('/')
}

function Backup-AgentLbFile {
	param(
		[Parameter(Mandatory = $true)][string]$Path,
		[string]$Suffix = ''
	)
	if (-not (Test-Path -LiteralPath $Path)) { return $null }
	$stamp = if ($Suffix) { $Suffix } else { [DateTimeOffset]::UtcNow.ToUnixTimeSeconds().ToString() }
	$backupPath = "$Path.bak-$stamp"
	Copy-Item -LiteralPath $Path -Destination $backupPath -Force
	return $backupPath
}
