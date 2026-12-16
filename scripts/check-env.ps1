Write-Output "=== BiMo 环境自检 ==="

foreach ($cmd in @('node', 'npm', 'codex', 'agy')) {
  $found = Get-Command $cmd -ErrorAction SilentlyContinue
  if ($found) {
    Write-Output "[OK] $cmd -> $($found.Source)"
  } elseif ($cmd -eq 'agy') {
    $fallbackAgy = Join-Path $env:LOCALAPPDATA "agy\bin\agy.exe"
    if (Test-Path $fallbackAgy -ErrorAction SilentlyContinue) {
      Write-Output "[OK] agy -> $fallbackAgy (detected via fallback)"
    } else {
      Write-Output "[MISSING] $cmd"
    }
  } else {
    Write-Output "[MISSING] $cmd"
  }
}

$pluginDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\bimo"
$serverFile = Join-Path $pluginDir "dist\server.cjs"
$appFile = Join-Path $pluginDir "dist\app.html"
$dataDir = Join-Path $env:USERPROFILE ".bimo"

Write-Output ""
Write-Output "Plugin Dir : $(Test-Path $pluginDir -ErrorAction SilentlyContinue) ($pluginDir)"
Write-Output "Server CJS : $(Test-Path $serverFile -ErrorAction SilentlyContinue)"
Write-Output "App HTML   : $(Test-Path $appFile -ErrorAction SilentlyContinue)"
Write-Output "Data Dir   : $(Test-Path $dataDir -ErrorAction SilentlyContinue) ($dataDir)"
