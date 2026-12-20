# Local desktop test-space launcher for actual HTML development.
# Serves the current worktree's preview/index.html at /desktop, reads the latest
# real state only as a read-only snapshot source, and writes test data ONLY into
# .tools/desktop-sandbox-dev (never into production .tools/private/sync-state.json).
param(
    [int]$Port = 8788,
    [string]$DataDir = '',
    [string]$SnapshotSource = '',
    [switch]$Open
)

$ErrorActionPreference = 'Stop'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Error 'Node.js was not found in PATH. Please install Node.js v20+ and retry.'
    exit 1
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$serverScript = Join-Path $scriptDir 'server.mjs'
if (-not (Test-Path -LiteralPath $serverScript)) {
    Write-Error "Server entry script not found: $serverScript"
    exit 1
}

$resolvedDataDir = if ($DataDir) { $DataDir } else { Join-Path (Join-Path $repoRoot '.tools') 'desktop-sandbox-dev' }
$resolvedSnapshot = if ($SnapshotSource) {
    $SnapshotSource
} else {
    Join-Path (Join-Path (Join-Path $repoRoot '.tools') 'private') 'sync-state.json'
}
$privateEnv = Join-Path $repoRoot '.tools\private\server.env'

if (-not (Test-Path -LiteralPath $resolvedSnapshot)) {
    $resolvedSnapshot = Join-Path $resolvedDataDir 'sync-state.json'
}

if (-not (Test-Path -LiteralPath $resolvedDataDir)) {
    New-Item -ItemType Directory -Path $resolvedDataDir -Force | Out-Null
}

# Reuse the existing access password only for pairing validation, if present.
# The value is passed to the child process environment and never printed.
$usingPrivateKey = $false
if (Test-Path -LiteralPath $privateEnv) {
    $lines = Get-Content -LiteralPath $privateEnv -Encoding UTF8
    foreach ($rawLine in $lines) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        $idx = $line.IndexOf('=')
        if ($idx -le 0) { continue }
        $k = $line.Substring(0, $idx).Trim()
        $v = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
        if ($k -eq 'SYNC_ACCESS_KEY' -and $v) {
            $env:SYNC_ACCESS_KEY = $v
            $usingPrivateKey = $true
            break
        }
    }
}

$env:HOST = '127.0.0.1'
$env:PORT = [string]$Port
$env:DATA_DIR = $resolvedDataDir
$env:DESKTOP_SANDBOX_DIR = Join-Path $resolvedDataDir 'desktop-sandbox'
$env:SNAPSHOT_SOURCE_FILE = $resolvedSnapshot
$env:DESKTOP_DEV_MODE = '1'
# Ensure dev server never targets the production data directory.
$env:ENV_FILE = Join-Path $resolvedDataDir 'server.env'

Write-Output '============================================================'
Write-Output ' Fitness Log - Local Desktop Test Entry (unpublished HTML code)'
Write-Output '============================================================'
Write-Output ("Local HTML code : preview/index.html (current worktree, unpublished changes)")
Write-Output ("Online build    : served separately from the deployed private host /desktop")
Write-Output ("Entry URL       : http://127.0.0.1:{0}/desktop" -f $Port)
Write-Output ("Test data dir   : {0}" -f $resolvedDataDir)
Write-Output ("Snapshot source : {0} (read-only)" -f $resolvedSnapshot)
Write-Output ("Pairing password: {0}" -f $(if ($usingPrivateKey) { 'reuse existing private access password (not printed)' } else { 'first run generates one in ' + (Join-Path $resolvedDataDir 'server.env') + ' (value not printed)' }))
Write-Output 'All desktop test operations/feedback are isolated from real state. Press Ctrl+C to stop.'
Write-Output '============================================================'

if ($Open) {
    Start-Job -ScriptBlock {
        param($u)
        Start-Sleep -Milliseconds 900
        Start-Process $u
    } -ArgumentList ("http://127.0.0.1:{0}/desktop" -f $Port) | Out-Null
}

Push-Location $repoRoot
try {
    & node $serverScript
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
