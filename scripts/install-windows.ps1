<#
.SYNOPSIS
  Safe Windows installer / updater for BiMo (Beta).
  Uses a unique temporary GUID directory, verifies every exit code,
  and cleans only its own temporary directory on exit.
#>
param(
  [ValidateSet('install', 'update', 'rollback', 'uninstall', 'doctor')]
  [string]$Action = 'install',
  [string]$Branch = 'main',
  [switch]$RemoveLegacy
)

$ErrorActionPreference = 'Stop'

function Assert-Tool([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Required tool '$Name' was not found in PATH."
  }
}

Assert-Tool 'node'

$tmp = Join-Path $env:TEMP ("bimo-win-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

try {
  $repoDir = $null
  if (Get-Command git -ErrorAction SilentlyContinue) {
    $cloneDir = Join-Path $tmp 'repo'
    git clone --depth 1 --branch $Branch https://github.com/XShuyeX/BiMo.git $cloneDir
    if ($LASTEXITCODE -ne 0) {
      throw "git clone failed with exit code $LASTEXITCODE"
    }
    $repoDir = $cloneDir
  } else {
    $zipPath = Join-Path $tmp 'bimo.zip'
    $extractDir = Join-Path $tmp 'src'
    Invoke-WebRequest -Uri "https://github.com/XShuyeX/BiMo/archive/refs/heads/$Branch.zip" -OutFile $zipPath -UseBasicParsing
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
    $sub = Get-ChildItem -Path $extractDir -Directory | Select-Object -First 1
    if (-not $sub) {
      throw 'Failed to locate extracted BiMo source folder.'
    }
    $repoDir = $sub.FullName
  }

  Push-Location $repoDir
  try {
    $cliArgs = @('bin/bimo.mjs', $Action)
    if ($RemoveLegacy) {
      $cliArgs += '--remove-legacy'
    }
    & node @cliArgs
    if ($LASTEXITCODE -ne 0) {
      throw "bimo $Action failed with exit code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
} finally {
  if (Test-Path $tmp) {
    Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}
