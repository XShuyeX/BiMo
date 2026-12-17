<#
.SYNOPSIS
  Safe Windows installer / updater for BiMo (v1.4.0 Windows Beta).
  Defaults to pinned release v1.4.0 with SHA-256 verification before execution,
  uses a unique GUID temporary directory, checks every exit code, and forwards
  bimo CLI exit codes (0..5).
#>
param(
  [ValidateSet('install', 'update', 'rollback', 'uninstall', 'doctor')]
  [string]$Action = 'install',
  [string]$Version = 'v1.4.0',
  [string]$Branch = '',
  [switch]$RemoveLegacy,
  [switch]$SkipCodex,
  [switch]$SkipAgy
)

$ErrorActionPreference = 'Stop'

function Assert-Tool([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    Write-Warning "Required tool '$Name' was not found in PATH."
    exit 3
  }
}

Assert-Tool 'node'

$tmp = Join-Path $env:TEMP ("bimo-win-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

function Resolve-TargetTag([string]$Requested) {
  if ($Requested -ne 'latest') {
    return $Requested
  }
  $headers = @{ Accept = 'application/vnd.github+json'; 'User-Agent' = 'bimo-installer/1.4.0' }
  $rels = Invoke-RestMethod -Uri 'https://api.github.com/repos/XShuyeX/BiMo/releases' -Headers $headers -UseBasicParsing
  if (-not $rels -or $rels.Count -eq 0) {
    throw 'No GitHub releases found.'
  }
  return [string]$rels[0].tag_name
}

function Verify-ReleaseChecksums([string]$RepoDir, [string]$Tag, [string]$TempDir) {
  $sumsUrl = "https://github.com/XShuyeX/BiMo/releases/download/$Tag/SHA256SUMS.txt"
  $sumsFile = Join-Path $TempDir 'SHA256SUMS.txt'
  Invoke-WebRequest -Uri $sumsUrl -OutFile $sumsFile -UseBasicParsing

  $expectedMap = @{}
  foreach ($line in Get-Content -Path $sumsFile) {
    if ($line -match '^([a-fA-F0-9]{64})\s+\*?(.+)$') {
      $name = [System.IO.Path]::GetFileName($Matches[2].Trim())
      $expectedMap[$name] = $Matches[1].ToLower()
    }
  }

  $checks = @(
    @{ Name = 'server.cjs'; Path = (Join-Path $RepoDir 'plugins\bimo\dist\server.cjs') },
    @{ Name = 'app.html'; Path = (Join-Path $RepoDir 'plugins\bimo\dist\app.html') },
    @{ Name = 'install-windows.ps1'; Path = (Join-Path $RepoDir 'scripts\install-windows.ps1') }
  )

  foreach ($item in $checks) {
    if (-not $expectedMap.ContainsKey($item.Name)) {
      if ($item.Name -eq 'install-windows.ps1') { continue }
      throw "SHA256SUMS.txt for $Tag is missing entry for $($item.Name)"
    }
    if (-not (Test-Path $item.Path)) {
      throw "Downloaded release archive missing artifact: $($item.Path)"
    }
    $actual = (Get-FileHash -Algorithm SHA256 -Path $item.Path).Hash.ToLower()
    if ($actual -ne $expectedMap[$item.Name]) {
      throw "SHA-256 verification FAILED for $($item.Name)! Expected $($expectedMap[$item.Name]), got $actual"
    }
  }
  Write-Host "[ok] Verified SHA-256 checksums for $Tag artifacts."
}

try {
  $repoDir = $null
  $resolvedTag = $null

  if ($Branch) {
    $zipPath = Join-Path $tmp 'bimo-branch.zip'
    $extractDir = Join-Path $tmp 'src'
    Invoke-WebRequest -Uri "https://github.com/XShuyeX/BiMo/archive/refs/heads/$Branch.zip" -OutFile $zipPath -UseBasicParsing
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
    $sub = Get-ChildItem -Path $extractDir -Directory | Select-Object -First 1
    if (-not $sub) { throw 'Failed to locate extracted BiMo folder.' }
    $repoDir = $sub.FullName
  } else {
    $resolvedTag = Resolve-TargetTag $Version
    if ($resolvedTag -notmatch '^v\d+\.\d+\.\d+
    Verify-ReleaseChecksums -RepoDir $repoDir -Tag $resolvedTag -TempDir $tmp
  }

  Push-Location $repoDir
  try {
    $cliArgs = @('bin/bimo.mjs', $Action, '--offline')
    if ($resolvedTag) { $cliArgs += @('--version', $resolvedTag) }
    if ($RemoveLegacy) { $cliArgs += '--remove-legacy' }
    if ($SkipCodex) { $cliArgs += '--skip-codex' }
    if ($SkipAgy) { $cliArgs += '--skip-agy' }
    & node @cliArgs
    $code = $LASTEXITCODE
    exit $code
  } finally {
    Pop-Location
  }
} finally {
  if (Test-Path $tmp) {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}
) { throw 'Invalid release tag.' }
    $asset = "bimo-$resolvedTag.zip"
    $baseUrl = "https://github.com/XShuyeX/BiMo/releases/download/$resolvedTag"
    $zipPath = Join-Path $tmp $asset
    $sums = Join-Path $tmp 'checksums.txt'
    Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS.txt" -OutFile $sums -UseBasicParsing
    $hash = $null
    foreach ($line in Get-Content -LiteralPath $sums) {
      if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)
    Verify-ReleaseChecksums -RepoDir $repoDir -Tag $resolvedTag -TempDir $tmp
  }

  Push-Location $repoDir
  try {
    $cliArgs = @('bin/bimo.mjs', $Action, '--offline')
    if ($resolvedTag) { $cliArgs += @('--version', $resolvedTag) }
    if ($RemoveLegacy) { $cliArgs += '--remove-legacy' }
    if ($SkipCodex) { $cliArgs += '--skip-codex' }
    if ($SkipAgy) { $cliArgs += '--skip-agy' }
    & node @cliArgs
    $code = $LASTEXITCODE
    exit $code
  } finally {
    Pop-Location
  }
} finally {
  if (Test-Path $tmp) {
    Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}
 -and $Matches[2].Trim() -eq $asset) {
        $hash = $Matches[1]
      }
    }
    if (-not $hash) { throw 'No checksum for the complete archive.' }
    Invoke-WebRequest -Uri "$baseUrl/$asset" -OutFile $zipPath -UseBasicParsing
    if ((Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash -ne $hash) { throw 'Archive checksum mismatch.' }
    $repoDir = Join-Path $tmp 'package'
    Expand-Archive -LiteralPath $zipPath -DestinationPath $repoDir
    if (-not (Test-Path -LiteralPath (Join-Path $repoDir 'bin/bimo.mjs'))) { throw 'Incomplete CLI package.' }
    Verify-ReleaseChecksums -RepoDir $repoDir -Tag $resolvedTag -TempDir $tmp
  }

  Push-Location $repoDir
  try {
    $cliArgs = @('bin/bimo.mjs', $Action, '--offline')
    if ($resolvedTag) { $cliArgs += @('--version', $resolvedTag) }
    if ($RemoveLegacy) { $cliArgs += '--remove-legacy' }
    if ($SkipCodex) { $cliArgs += '--skip-codex' }
    if ($SkipAgy) { $cliArgs += '--skip-agy' }
    & node @cliArgs
    $code = $LASTEXITCODE
    exit $code
  } finally {
    Pop-Location
  }
} finally {
  if (Test-Path $tmp) {
    Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}
