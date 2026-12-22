# Malaz Fakher - start the whole stack locally: database + API + web UI
# Usage:  powershell -ExecutionPolicy Bypass -File .\start-malaz.ps1
# Or double-click start-malaz.cmd

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
$tmp = Join-Path $root '.tmp'
if (!(Test-Path $tmp)) { New-Item -ItemType Directory -Path $tmp | Out-Null }

function Test-Port([int]$port) {
  $line = netstat -ano | Select-String ":$port\s+.*LISTENING" | Select-Object -First 1
  return [bool]$line
}

function Wait-Port([int]$port, [int]$seconds) {
  for ($i = 0; $i -lt $seconds; $i++) {
    if (Test-Port $port) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Start-Background([string]$command, [string]$logName) {
  $out = Join-Path $tmp "$logName.out.log"
  $err = Join-Path $tmp "$logName.err.log"
  return Start-Process -FilePath 'cmd.exe' -ArgumentList "/c $command" -WorkingDirectory $root `
    -RedirectStandardOutput $out -RedirectStandardError $err -WindowStyle Hidden -PassThru
}

Write-Host '=== Malaz Fakher - starting ===' -ForegroundColor Cyan

# 1) Embedded PostgreSQL on port 54329
if (Test-Port 54329) {
  Write-Host '[1/3] Database already running (54329)' -ForegroundColor Green
} else {
  Write-Host '[1/3] Starting embedded PostgreSQL...' -ForegroundColor Yellow
  $pg = Get-Process postgres -ErrorAction SilentlyContinue
  if (-not $pg) {
    Remove-Item (Join-Path $root '.pgdata\postmaster.pid') -Force -ErrorAction SilentlyContinue
    Remove-Item (Join-Path $root '.pgdata\.s.PGSQL.54329') -Force -ErrorAction SilentlyContinue
    Remove-Item (Join-Path $root '.pgdata\.s.PGSQL.54329.lock') -Force -ErrorAction SilentlyContinue
  }
  Start-Background 'node packages\db\scripts\embedded-pg.mjs start' 'pg-run' | Out-Null
  if (Wait-Port 54329 25) { Write-Host '      Database ready' -ForegroundColor Green }
  else { Write-Host '      WARNING: database did not start - see .tmp\pg-run.err.log' -ForegroundColor Red }
}

# 2) API server on port 4000
if (Test-Port 4000) {
  Write-Host '[2/3] API already running (4000)' -ForegroundColor Green
} else {
  Write-Host '[2/3] Starting API server...' -ForegroundColor Yellow
  if (!(Test-Path (Join-Path $root 'apps\api\dist\main.js'))) {
    Write-Host '      Building API...' -ForegroundColor Yellow
    npm run api:build | Out-Null
  }
  Start-Background 'set API_PORT=4000&& set NODE_ENV=development&& node apps\api\dist\main.js' 'api-run' | Out-Null
  if (Wait-Port 4000 20) { Write-Host '      API ready' -ForegroundColor Green }
  else { Write-Host '      WARNING: API did not start - see .tmp\api-run.err.log' -ForegroundColor Red }
}

# 3) Web UI on port 3000
if (Test-Port 3000) {
  Write-Host '[3/3] Web UI already running (3000)' -ForegroundColor Green
} else {
  Write-Host '[3/3] Starting web UI...' -ForegroundColor Yellow
  if (!(Test-Path (Join-Path $root 'apps\web\.next\BUILD_ID'))) {
    Write-Host '      Building web UI (takes about a minute)...' -ForegroundColor Yellow
    npm run build | Out-Null
  }
  $env:NEXT_TELEMETRY_DISABLED = '1'
  Start-Background ' set NEXT_TELEMETRY_DISABLED=1&& npm run start -w @malaz/web' 'web-run' | Out-Null
  if (Wait-Port 3000 25) { Write-Host '      Web UI ready' -ForegroundColor Green }
  else { Write-Host '      WARNING: web UI did not start - see .tmp\web-run.err.log' -ForegroundColor Red }
}

# Final check
Start-Sleep -Seconds 2
try {
  $health = Invoke-WebRequest 'http://localhost:3000/api/v1/health' -UseBasicParsing -TimeoutSec 8
  Write-Host ''
  Write-Host 'OK - system is running' -ForegroundColor Green
  Write-Host '  URL:   http://localhost:3000'
  Write-Host '  Login: owner@malaz.local / Malaz@1234'
  Write-Host '  API:   http://localhost:4000/api/v1  (docs: /api/v1/docs)'
  Start-Process 'http://localhost:3000/login'
} catch {
  Write-Host ''
  Write-Host 'FAILED - system did not become healthy; check logs in .tmp' -ForegroundColor Red
  Write-Host "  $($_.Exception.Message)"
}
