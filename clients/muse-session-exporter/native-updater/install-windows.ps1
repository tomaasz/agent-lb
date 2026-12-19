# One-time Windows installer for AgentLB Muse Extension 1-Click Self-Updater (HKCU, no Admin required)
param(
  [string]$ExtensionId = '',
  [string]$TargetDir = "$env:USERPROFILE\muse-session-exporter"
)

$ErrorActionPreference = 'Stop'

function Find-InstalledExtensionIds([string]$expectedFolderName) {
  $found = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $browserRoots = @(
    "$env:LOCALAPPDATA\Google\Chrome\User Data",
    "$env:LOCALAPPDATA\Microsoft\Edge\User Data",
    "$env:LOCALAPPDATA\BraveSoftware\Brave-Browser\User Data",
    "$env:LOCALAPPDATA\Vivaldi\User Data"
  )
  foreach ($root in $browserRoots) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    $prefFiles = Get-ChildItem -LiteralPath $root -Filter 'Preferences' -Recurse -Depth 2 -ErrorAction SilentlyContinue
    foreach ($pf in $prefFiles) {
      try {
        $json = (Get-Content -LiteralPath $pf.FullName -Raw -Encoding UTF8) | ConvertFrom-Json
        $settings = $json.extensions.settings
        if ($null -eq $settings) { continue }
        foreach ($prop in $settings.PSObject.Properties) {
          $extPath = [string]$prop.Value.path
          if ($extPath) {
            $leaf = [System.IO.Path]::GetFileName($extPath.TrimEnd('\', '/'))
            if ($leaf -ieq $expectedFolderName -and $prop.Name -match '^[a-p]{32}$') {
              [void]$found.Add($prop.Name.ToLowerInvariant())
            }
          }
        }
      } catch { }
    }
  }
  return @($found)
}

$allowedIds = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
if (-not [string]::IsNullOrWhiteSpace($ExtensionId)) {
  foreach ($part in ($ExtensionId -split '[,;\s]+')) {
    $clean = $part.Trim().ToLowerInvariant()
    if (-not $clean) { continue }
    if ($clean -notmatch '^[a-p]{32}$') {
      throw "Nieprawidłowe ExtensionId '$clean' (oczekiwano 32 liter a-p z chrome://extensions)."
    }
    [void]$allowedIds.Add($clean)
  }
}

if ($allowedIds.Count -eq 0) {
  $autoIds = Find-InstalledExtensionIds 'muse-session-exporter'
  foreach ($id in $autoIds) { [void]$allowedIds.Add($id) }
}

if ($allowedIds.Count -eq 0) {
  throw "Nie znaleziono ID wtyczki muse-session-exporter. Uruchom z parametrem: -ExtensionId <32-znakowe-ID-z-chrome://extensions>"
}

$targetFull = [System.IO.Path]::GetFullPath($TargetDir)
$installDir = Join-Path $env:LOCALAPPDATA 'AgentLB\muse-updater'
[void](New-Item -ItemType Directory -Path $installDir -Force)

Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'agentlb-muse-updater.ps1') -Destination (Join-Path $installDir 'agentlb-muse-updater.ps1') -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'agentlb-muse-updater.cmd') -Destination (Join-Path $installDir 'agentlb-muse-updater.cmd') -Force

$configJson = @{ targetDir = $targetFull } | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText((Join-Path $installDir 'config.json'), $configJson, [System.Text.UTF8Encoding]::new($false))

$origins = @()
foreach ($id in $allowedIds) {
  $origins += "chrome-extension://$id/"
}
$manifestPath = Join-Path $installDir 'com.agentlb.muse_updater.json'
$nativeManifest = @{
  name = 'com.agentlb.muse_updater'
  description = 'AgentLB Muse Extension 1-Click Local Updater'
  path = (Join-Path $installDir 'agentlb-muse-updater.cmd')
  type = 'stdio'
  allowed_origins = $origins
} | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($manifestPath, $nativeManifest, [System.Text.UTF8Encoding]::new($false))

$regPaths = @(
  'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.agentlb.muse_updater',
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.agentlb.muse_updater',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.agentlb.muse_updater'
)
foreach ($rp in $regPaths) {
  [void](New-Item -Path $rp -Force)
  Set-ItemProperty -Path $rp -Name '(default)' -Value $manifestPath
}

Write-Host ''
Write-Host 'Zainstalowano AgentLB Muse 1-Click Updater!' -ForegroundColor Green
Write-Host "  Folder wtyczki : $targetFull"
Write-Host "  Host manifest  : $manifestPath"
Write-Host "  Dozwolone ID   : $($allowedIds -join ', ')"
Write-Host ''
Write-Host 'Od teraz przycisk "Aktualizuj wtyczkę" w popupie lub w dashboardzie zaktualizuje i przeładuje wtyczkę jednym kliknięciem.'
