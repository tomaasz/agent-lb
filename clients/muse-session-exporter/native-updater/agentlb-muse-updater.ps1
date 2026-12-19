# AgentLB Muse Extension Local Self-Updater (Chrome/Edge Native Messaging Host)
# Security invariants:
# - Never accesses the network; receives verified extension bundle JSON directly from the pinned extension ID.
# - Verifies per-file SHA-256, overall bundle SHA-256, strict flat filename/extension allowlist, and MV3 manifest.
# - Writes ONLY inside the single locked targetDir configured at install time (rejects reparse points/symlinks).

$ErrorActionPreference = 'Stop'

$HOST_VERSION = '1.0.0'
$MAX_MSG_BYTES = 4 * 1024 * 1024
$MAX_SINGLE_FILE_BYTES = 512 * 1024
$MAX_FILE_COUNT = 64
$ALLOWED_FILE_RE = '\A[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}\.(json|js|html|md|css|png|svg)\z'
$SEMVER_RE = '\A\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?\z'
$SHA256_RE = '\A[0-9a-f]{64}\z'

$stdin = [Console]::OpenStandardInput()
$stdout = [Console]::OpenStandardOutput()

function Read-ExactBytes([System.IO.Stream]$stream, [int]$count) {
  $buf = New-Object byte[] $count
  $offset = 0
  while ($offset -lt $count) {
    $read = $stream.Read($buf, $offset, $count - $offset)
    if ($read -le 0) { return $null }
    $offset += $read
  }
  return $buf
}

function Write-NativeResponse([hashtable]$obj) {
  $json = ($obj | ConvertTo-Json -Depth 6 -Compress)
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $lenBytes = [System.BitConverter]::GetBytes([uint32]$bytes.Length)
  $stdout.Write($lenBytes, 0, 4)
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
}

function Get-Sha256Hex([byte[]]$bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hash = $sha.ComputeHash($bytes)
    return ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

function Assert-SafeTargetDir([string]$rawDir) {
  if ([string]::IsNullOrWhiteSpace($rawDir)) {
    throw 'Missing targetDir in native updater config'
  }
  $full = [System.IO.Path]::GetFullPath($rawDir)
  if (-not (Test-Path -LiteralPath $full)) {
    [void](New-Item -ItemType Directory -Path $full -Force)
  }
  $item = Get-Item -LiteralPath $full -Force
  if (-not $item.PSIsContainer) {
    throw 'targetDir is not a directory'
  }
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'Refusing to write into symlink/junction targetDir'
  }
  return $full
}

try {
  $lenBuf = Read-ExactBytes $stdin 4
  if ($null -eq $lenBuf) { exit 0 }
  $msgLen = [System.BitConverter]::ToUInt32($lenBuf, 0)
  if ($msgLen -eq 0 -or $msgLen -gt $MAX_MSG_BYTES) {
    Write-NativeResponse @{ ok = $false; error = 'invalid_message_length' }
    exit 0
  }
  $payloadBuf = Read-ExactBytes $stdin ([int]$msgLen)
  if ($null -eq $payloadBuf) {
    Write-NativeResponse @{ ok = $false; error = 'truncated_message' }
    exit 0
  }

  $rawJson = [System.Text.Encoding]::UTF8.GetString($payloadBuf)
  $msg = $rawJson | ConvertFrom-Json

  $cfgPath = Join-Path $PSScriptRoot 'config.json'
  if (-not (Test-Path -LiteralPath $cfgPath)) {
    Write-NativeResponse @{ ok = $false; error = 'missing_updater_config' }
    exit 0
  }
  $cfg = (Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8) | ConvertFrom-Json
  $targetDir = Assert-SafeTargetDir ([string]$cfg.targetDir)

  $action = [string]$msg.action
  if ($action -eq 'ping') {
    Write-NativeResponse @{
      ok = $true
      hostVersion = $HOST_VERSION
      targetDir = $targetDir
    }
    exit 0
  }

  if ($action -ne 'update') {
    Write-NativeResponse @{ ok = $false; error = 'unknown_action' }
    exit 0
  }

  $version = ([string]$msg.version).Trim()
  $expectedBundleSha = ([string]$msg.sha256).Trim().ToLowerInvariant()
  if ($version -notmatch $SEMVER_RE) {
    Write-NativeResponse @{ ok = $false; error = 'invalid_version' }
    exit 0
  }
  if ($expectedBundleSha -notmatch $SHA256_RE) {
    Write-NativeResponse @{ ok = $false; error = 'invalid_bundle_sha256' }
    exit 0
  }

  $files = @($msg.files)
  if ($files.Count -lt 1 -or $files.Count -gt $MAX_FILE_COUNT) {
    Write-NativeResponse @{ ok = $false; error = 'invalid_file_count' }
    exit 0
  }

  $verified = @()
  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $manifestVerified = $false

  foreach ($f in $files) {
    $name = [string]$f.name
    if ($name -notmatch $ALLOWED_FILE_RE -or $name.Contains('..')) {
      Write-NativeResponse @{ ok = $false; error = "disallowed_filename: $name" }
      exit 0
    }
    if (-not $seen.Add($name)) {
      Write-NativeResponse @{ ok = $false; error = "duplicate_filename: $name" }
      exit 0
    }
    $expectedFileSha = ([string]$f.sha256).Trim().ToLowerInvariant()
    if ($expectedFileSha -notmatch $SHA256_RE) {
      Write-NativeResponse @{ ok = $false; error = "invalid_file_sha256: $name" }
      exit 0
    }
    $rawBytes = [Convert]::FromBase64String([string]$f.contentBase64)
    if ($rawBytes.Length -gt $MAX_SINGLE_FILE_BYTES) {
      Write-NativeResponse @{ ok = $false; error = "file_too_large: $name" }
      exit 0
    }
    $actualFileSha = Get-Sha256Hex $rawBytes
    if ($actualFileSha -ne $expectedFileSha) {
      Write-NativeResponse @{ ok = $false; error = "sha256_mismatch: $name" }
      exit 0
    }
    if ($name -eq 'manifest.json') {
      $manifestObj = ([System.Text.Encoding]::UTF8.GetString($rawBytes)) | ConvertFrom-Json
      if ([int]$manifestObj.manifest_version -ne 3 -or ([string]$manifestObj.version).Trim() -ne $version) {
        Write-NativeResponse @{ ok = $false; error = 'manifest_version_mismatch' }
        exit 0
      }
      $manifestVerified = $true
    }
    $verified += [pscustomobject]@{
      name = $name
      sha256 = $actualFileSha
      bytes = $rawBytes
    }
  }

  if (-not $manifestVerified) {
    Write-NativeResponse @{ ok = $false; error = 'missing_manifest_json' }
    exit 0
  }

  # Verify deterministic overall bundle SHA-256 (exact ordinal filename order matching src/muse-extension-bundle.js)
  $sortedList = New-Object 'System.Collections.Generic.List[object]'
  foreach ($v in $verified) { [void]$sortedList.Add($v) }
  $sortedList.Sort([System.Comparison[object]]{
    param($a, $b)
    return [System.String]::CompareOrdinal([string]$a.name, [string]$b.name)
  })
  $sorted = $sortedList.ToArray()
  $sb = New-Object System.Text.StringBuilder
  foreach ($v in $sorted) {
    [void]$sb.Append($v.name)
    [void]$sb.Append([char]0)
    [void]$sb.Append($v.sha256)
    [void]$sb.Append("`n")
  }
  $actualBundleSha = Get-Sha256Hex ([System.Text.Encoding]::UTF8.GetBytes($sb.ToString()))
  if ($actualBundleSha -ne $expectedBundleSha) {
    Write-NativeResponse @{ ok = $false; error = 'bundle_sha256_mismatch' }
    exit 0
  }

  $targetPrefix = $targetDir.TrimEnd('\') + '\'
  # Pre-check ALL destination & temp paths before mutating any file on disk
  $plan = @()
  foreach ($v in $sorted) {
    $destPath = [System.IO.Path]::GetFullPath((Join-Path $targetDir $v.name))
    if (-not $destPath.StartsWith($targetPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      Write-NativeResponse @{ ok = $false; error = "path_escape_blocked: $($v.name)" }
      exit 0
    }
    $existingItem = Get-Item -LiteralPath $destPath -Force -ErrorAction SilentlyContinue
    if ($null -ne $existingItem) {
      if ($existingItem.PSIsContainer) {
        Write-NativeResponse @{ ok = $false; error = "directory_collision_blocked: $($v.name)" }
        exit 0
      }
      if (($existingItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        Write-NativeResponse @{ ok = $false; error = "symlink_target_blocked: $($v.name)" }
        exit 0
      }
    }
    $tmpPath = "$destPath.agentlb-tmp-$PID"
    $tmpItem = Get-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue
    if ($null -ne $tmpItem -and (($tmpItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
      Write-NativeResponse @{ ok = $false; error = "symlink_tmp_blocked: $($v.name)" }
      exit 0
    }
    $plan += [pscustomobject]@{
      name = $v.name
      destPath = $destPath
      tmpPath = $tmpPath
      bytes = $v.bytes
    }
  }

  $updatedNames = @()
  foreach ($p in $plan) {
    try {
      [System.IO.File]::WriteAllBytes($p.tmpPath, $p.bytes)
      Move-Item -LiteralPath $p.tmpPath -Destination $p.destPath -Force
      $updatedNames += $p.name
    } finally {
      if (Test-Path -LiteralPath $p.tmpPath) {
        Remove-Item -LiteralPath $p.tmpPath -Force -ErrorAction SilentlyContinue
      }
    }
  }

  Write-NativeResponse @{
    ok = $true
    version = $version
    sha256 = $actualBundleSha
    updatedCount = $updatedNames.Count
    updatedFiles = $updatedNames
    targetDir = $targetDir
  }
} catch {
  Write-NativeResponse @{
    ok = $false
    error = $_.Exception.Message
  }
}
