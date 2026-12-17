param(
  [string]$Output = 'dist',
  [string]$SigningThumbprint = '',
  [string]$TimestampServer = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }
$out = (New-Item -ItemType Directory -Path $Output -Force).FullName
$work = (New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('bimo-package-'+[guid]::NewGuid().ToString('N')))).FullName
try {
  $parseErrors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot 'install-windows.ps1'),[ref]$null,[ref]$parseErrors)
  if ($parseErrors.Count -gt 0) { throw $parseErrors[0].Message }
  $items = @('.agents/plugins/marketplace.json','LICENSE','README.md','SECURITY.md','package.json','chatgpt-desktop/SETUP.md',
    'bin/bimo.mjs','scripts/install-plugin.mjs','scripts/install-windows.ps1',
    'plugins/bimo/.codex-plugin/plugin.json','plugins/bimo/.codex-plugin/mcp.json',
    'plugins/bimo/plugin.json','plugins/bimo/mcp_config.json','plugins/bimo/assets/logo.svg',
    'plugins/bimo/skills/bimo/SKILL.md','plugins/bimo/rules/AGENTS.md',
    'plugins/bimo/dist/app.html','plugins/bimo/dist/server.cjs')
  $archive = Join-Path $work "bimo-v$version.zip"
  $zip = [System.IO.Compression.ZipFile]::Open($archive,'Create')
  try {
    foreach ($item in $items) {
      $file = Join-Path $root $item
      $entry = $zip.CreateEntry($item)
      $entry.LastWriteTime = [DateTimeOffset]::Parse('2000-01-01T00:00:00Z')
      $stream = $entry.Open()
      try {
        $bytes = [IO.File]::ReadAllBytes($file)
        $stream.Write($bytes,0,$bytes.Length)
      } finally { $stream.Dispose() }
    }
  } finally { $zip.Dispose() }
  $hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
  $source = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'Setup.cs')).Replace('__HASH__',$hash).Replace('__VERSION__',$version)
  $cs = Join-Path $work 'Setup.cs'
  [IO.File]::WriteAllText($cs,$source)
  $exe = Join-Path $work "BiMo-Setup-$version.exe"
  $csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  & $csc /nologo /target:exe /optimize+ /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll "/resource:$archive,payload.zip" "/out:$exe" $cs
  if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed' }
  if ($SigningThumbprint) {
    if ($SigningThumbprint -notmatch '^[A-Fa-f0-9]{40}$') { throw 'Invalid signing thumbprint.' }
    $cert = Get-Item -LiteralPath "Cert:\CurrentUser\My\$SigningThumbprint"
    $options = @{FilePath=$exe; Certificate=$cert; HashAlgorithm='SHA256'}
    if ($TimestampServer) { $options.TimestampServer = $TimestampServer }
    $signed = Set-AuthenticodeSignature @options
    if ($signed.Status -ne 'Valid') { throw 'Invalid signature' }
  } else { Write-Warning 'Unsigned local build. No Authenticode publisher identity.' }
  & $exe --verify
  if ($LASTEXITCODE -ne 0) { throw 'Setup self-test failed' }
  $sums = foreach ($p in @($archive,$exe,(Join-Path $root 'plugins/bimo/dist/app.html'),(Join-Path $root 'plugins/bimo/dist/server.cjs'),(Join-Path $root 'scripts/install-windows.ps1'))) {
    Copy-Item -LiteralPath $p -Destination $out -Force
    (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() + ' *' + [IO.Path]::GetFileName($p)
  }
  Set-Content -LiteralPath (Join-Path $out 'SHA256SUMS.txt') -Encoding ascii -Value $sums
} finally {
  if ((Split-Path $work -Leaf) -match '^bimo-package-[a-f0-9]{32}$' -and (Split-Path $work -Parent) -eq $env:TEMP.TrimEnd('\')) {
    Remove-Item -LiteralPath $work -Force -Recurse
  }
}
