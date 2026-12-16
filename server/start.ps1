# Windows PowerShell 5.1 compatible launcher for local self-hosted sync server.
# Does NOT print SYNC_ACCESS_KEY or ORCA_WEBHOOK_URL values.

param(
    [string]$ListenHost = '',
    [string]$Port = '',
    [string]$EnvFile = '',
    [string]$DataDir = ''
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

$resolvedDataDir = if ($DataDir) { $DataDir } elseif ($env:DATA_DIR) { $env:DATA_DIR } else { Join-Path (Join-Path $repoRoot '.tools') 'private' }
$resolvedEnvFile = if ($EnvFile) { $EnvFile } elseif ($env:ENV_FILE) { $env:ENV_FILE } else { Join-Path $resolvedDataDir 'server.env' }

# Apply optional overrides for child process
if ($ListenHost) { $env:HOST = $ListenHost }
if ($Port) { $env:PORT = $Port }
if ($EnvFile) { $env:ENV_FILE = $EnvFile }
if ($DataDir) { $env:DATA_DIR = $DataDir }

$nodeVersion = (& node -v 2>&1) | Out-String
$nodeVersion = $nodeVersion.Trim()

# Inspect non-sensitive config flags before start (never print key or webhook URL)
$cfgHost = if ($env:HOST) { $env:HOST } else { '127.0.0.1' }
$cfgPort = if ($env:PORT) { $env:PORT } else { '8787' }
$hasWebhook = $false
$hasEnvKey = $false

if (Test-Path -LiteralPath $resolvedEnvFile) {
    $lines = Get-Content -LiteralPath $resolvedEnvFile -Encoding UTF8
    foreach ($rawLine in $lines) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        $idx = $line.IndexOf('=')
        if ($idx -le 0) { continue }
        $k = $line.Substring(0, $idx).Trim()
        $v = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
        if ($k -eq 'HOST' -and -not $env:HOST -and $v) { $cfgHost = $v }
        if ($k -eq 'PORT' -and -not $env:PORT -and $v) { $cfgPort = $v }
        if ($k -eq 'SYNC_ACCESS_KEY' -and $v) { $hasEnvKey = $true }
        if ($k -eq 'ORCA_WEBHOOK_URL' -and ($v -match '^https?://')) { $hasWebhook = $true }
    }
}

if ($env:ORCA_WEBHOOK_URL -and ($env:ORCA_WEBHOOK_URL -match '^https?://')) {
    $hasWebhook = $true
}

Write-Output '============================================================'
Write-Output ' Fitness Sync Server (Local Self-Hosted)'
Write-Output '============================================================'
Write-Output ("Node.js        : {0}" -f $nodeVersion)
Write-Output ("Listen Address : http://{0}:{1}" -f $cfgHost, $cfgPort)
Write-Output ("Auth Required  : True (key configured: {0})" -f ($hasEnvKey -or [bool]$env:SYNC_ACCESS_KEY))
Write-Output ("Webhook Enabled: {0}" -f $hasWebhook)
Write-Output 'Note: Secret values are never printed. Press Ctrl+C to stop.'
Write-Output '============================================================'

& node $serverScript
exit $LASTEXITCODE
