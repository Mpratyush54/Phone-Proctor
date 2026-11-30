# Runs the desktop e2e on a Windows test machine, in the interactive (auto-logon) session.
# Expects, under $Root: node-v22*-win-x64\ (Node), pgsql\ (PostgreSQL binaries), bundle\server, bundle\contracts,
# app\phone-proctor-exam.exe (the `e2e` feature build), tools\tauri-driver.exe, and this repo's desktop\e2e.
param(
  [string]$Root = "C:\e2e",
  [int]$ApiPort = 18180,
  [int]$GatewayPort = 18181,
  [int]$WorkerPort = 18182,
  [int]$PgPort = 55494,
  [string]$Database = "pp_tauri_a"
)
# Continue: native tools (npm, initdb, psql) write notices to stderr, which Windows PowerShell 5.1 turns into errors.
$ErrorActionPreference = "Continue"
$log = Join-Path $Root "e2e.log"
function Log($m) { $line = "$(Get-Date -Format o) $m"; Add-Content $log $line; Write-Output $line }

$node = (Get-ChildItem $Root -Directory -Filter "node-v22*-win-x64" | Select-Object -First 1).FullName
$env:PATH = "$node;$Root\pgsql\bin;$env:PATH"

# PostgreSQL: a throwaway cluster on its own port.
$data = Join-Path $Root "pgdata"
if (-not (Test-Path $data)) {
  Log "initdb"
  & "$Root\pgsql\bin\initdb.exe" -D $data -U postgres -A trust -E UTF8 | Out-Null
}
Log "starting postgres on $PgPort"
# Neither piped (postgres inherits the pipe) nor Start-Process -Wait (that waits for postgres too):
# wait for pg_ctl alone.
$pg = [Diagnostics.Process]::Start((New-Object Diagnostics.ProcessStartInfo -Property @{ FileName = "$Root\pgsql\bin\pg_ctl.exe"; Arguments = "-D `"$data`" -o `"-p $PgPort -c listen_addresses=127.0.0.1`" -l `"$(Join-Path $Root 'pg.log')`" -w start"; UseShellExecute = $false; CreateNoWindow = $true }))
[void]$pg.WaitForExit(60000)
& "$Root\pgsql\bin\psql.exe" -h 127.0.0.1 -p $PgPort -U postgres -c "DROP DATABASE IF EXISTS $Database" | Out-Null
& "$Root\pgsql\bin\psql.exe" -h 127.0.0.1 -p $PgPort -U postgres -c "CREATE DATABASE $Database" | Out-Null

# Server from this branch.
$server = Join-Path $Root "bundle\server"
if (-not (Test-Path (Join-Path $server "node_modules"))) {
  Log "npm ci (server)"
  Push-Location $server; & npm.cmd ci --no-audit --no-fund 2>&1 | Out-File (Join-Path $Root "npm.log"); Pop-Location
}
$secret = "e2e-dev-login-secret-" + [guid]::NewGuid().ToString("N")
$env:DATABASE_URL = "postgres://postgres@127.0.0.1:$PgPort/$Database"
$env:API_PORT = "$ApiPort"; $env:GATEWAY_PORT = "$GatewayPort"; $env:WORKER_PORT = "$WorkerPort"
$env:NODE_ENV = "development"; $env:DEV_LOGIN_ENABLED = "true"; $env:DEV_LOGIN_SECRET = $secret
$env:ORIGIN_ALLOWLIST = "http://127.0.0.1:$ApiPort"; $env:TOKEN_PEPPER = "e2e-pepper-" + [guid]::NewGuid().ToString("N"); $env:SESSION_SECRET = "e2e-session-" + [guid]::NewGuid().ToString("N")
Log "starting server"
$serverProc = Start-Process -FilePath (Join-Path $node "node.exe") -ArgumentList "--import","tsx","src/runtime.ts" -WorkingDirectory $server -PassThru -WindowStyle Hidden `
  -RedirectStandardOutput (Join-Path $Root "server.out.log") -RedirectStandardError (Join-Path $Root "server.err.log")
$ready = $false
for ($i = 0; $i -lt 90; $i++) { Start-Sleep 2; try { Invoke-WebRequest "http://127.0.0.1:$ApiPort/health/ready" -UseBasicParsing -TimeoutSec 2 | Out-Null; $ready = $true; break } catch {} }
Log "server ready: $ready"

# msedgedriver matching the installed WebView2 runtime.
$wv = (Get-ItemProperty "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" -ErrorAction SilentlyContinue).pv
Log "WebView2 runtime $wv"
$driverDir = Join-Path $Root "edgedriver"
if (-not (Test-Path (Join-Path $driverDir "msedgedriver.exe"))) {
  [Net.ServicePointManager]::SecurityProtocol = "Tls12"
  Invoke-WebRequest "https://msedgedriver.microsoft.com/$wv/edgedriver_win64.zip" -OutFile (Join-Path $Root "edgedriver.zip") -UseBasicParsing
  Expand-Archive (Join-Path $Root "edgedriver.zip") $driverDir -Force
}

Log "running e2e"
$shots = Join-Path $Root "shots"
# With the network-lock service installed beside the app, the exam requires the lock and tampering is exercised.
$netlockArgs = @()
$netlock = Join-Path $Root "app\netlock-service.exe"
if ((Test-Path $netlock) -and (Get-Service PhoneProctorNetLock -ErrorAction SilentlyContinue)) { $netlockArgs = @("--netlock-service", $netlock); Log "network lock phase on" }
& (Join-Path $node "node.exe") (Join-Path $Root "desktop\e2e\run-e2e.mjs") --app (Join-Path $Root "app\phone-proctor-exam.exe") `
  --driver (Join-Path $Root "tools\tauri-driver.exe") --native-driver (Join-Path $driverDir "msedgedriver.exe") `
  --api "http://127.0.0.1:$ApiPort" --gateway "ws://127.0.0.1:$GatewayPort/agent" --dev-secret $secret --shots $shots @netlockArgs 2>&1 | Tee-Object -FilePath (Join-Path $Root "e2e-run.log")
$code = $LASTEXITCODE
Log "e2e exit $code"
Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
Start-Process -FilePath "$Root\pgsql\bin\pg_ctl.exe" -ArgumentList "-D", "`"$data`"", "-m", "fast", "stop" -Wait -WindowStyle Hidden
Set-Content (Join-Path $Root "e2e-exit.txt") $code
exit $code
