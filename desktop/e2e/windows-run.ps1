# Runs the desktop e2e on a Windows test machine, in the interactive (auto-logon) session.
# Expects, under $Root: node-v22*-win-x64\ (Node), pgsql\ (PostgreSQL binaries), bundle\server, bundle\contracts,
# app\phone-proctor-exam.exe (the `e2e` feature build), tools\tauri-driver.exe, and this repo's desktop\e2e.
# Phase 2: tools\livekit-server.exe (live media over LiveKit, webhooks to the server) and a code runner
# (runner/, Linux only: -RunnerUrl/-RunnerSecret) for the coding terminal and SQL questions.
param(
  [string]$Root = "C:\e2e",
  [int]$ApiPort = 18180,
  [int]$GatewayPort = 18181,
  [int]$WorkerPort = 18182,
  [int]$PgPort = 55494,
  [string]$Database = "pp_tauri_a",
  [int]$LiveKitPort = 7880,
  [string]$RunnerUrl = "",
  [string]$RunnerSecret = "",
  # Also run the lockdown phase (e2e/lockdown-phase.mjs): every shortcut tried with SendInput.
  [switch]$Lockdown,
  # Start the app from this script (the logged-on session) and only attach WebDriver to it.
  [switch]$Attach,
  # Instead of the full run: e2e/vdesktop-apps.mjs (close other apps before a locked exam, and
  # virtual desktop switches during it). Needs app\desktop_tool.exe (pp-lockdown example). Safe on a
  # machine in use: it only lists and closes its own Notepad window, and kills the app by a deadline.
  [switch]$VdesktopApps,
  # A LiveKit server on another host (ws://host:7880), with its key and secret: live media then has to
  # cross the network (and the network lock) instead of staying on loopback.
  [string]$RemoteLiveKit = "",
  [string]$RemoteLiveKitKey = "",
  [string]$RemoteLiveKitSecret = "",
  [string]$RemoteLiveKitMetrics = ""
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
if ($RunnerUrl) { $env:RUNNER_URL = $RunnerUrl; $env:RUNNER_SECRET = $RunnerSecret }
# Live media: a local livekit-server whose signed webhooks reach this server.
$lkKey = "e2ekey"; $lkSecret = "e2e-livekit-secret-" + [guid]::NewGuid().ToString("N")
$lkExe = Join-Path $Root "tools\livekit-server.exe"
$lkProc = $null
if ($RemoteLiveKit) {
  $lkKey = $RemoteLiveKitKey; $lkSecret = $RemoteLiveKitSecret
  $env:LIVEKIT_URL = $RemoteLiveKit; $env:LIVEKIT_API_KEY = $lkKey; $env:LIVEKIT_API_SECRET = $lkSecret
  # Its signed webhooks arrive over the network: listen beyond loopback (an isolated lab network only).
  $env:API_HOST = "0.0.0.0"; $env:ALLOW_INSECURE_DEV = "1"
  & netsh advfirewall firewall add rule name="pp-e2e-livekit-webhooks" dir=in action=allow protocol=TCP localport=$ApiPort | Out-Null
  Log "remote LiveKit $RemoteLiveKit"
} elseif (Test-Path $lkExe) {
  $env:LIVEKIT_URL = "ws://127.0.0.1:$LiveKitPort"; $env:LIVEKIT_API_KEY = $lkKey; $env:LIVEKIT_API_SECRET = $lkSecret
  $lkConfig = "port: $LiveKitPort`nbind_addresses: [`"127.0.0.1`"]`nrtc:`n  tcp_port: $($LiveKitPort + 1)`n  udp_port: $($LiveKitPort + 2)`n  use_external_ip: false`n  node_ip: 127.0.0.1`nkeys:`n  ${lkKey}: $lkSecret`nwebhook:`n  api_key: $lkKey`n  urls: [`"http://127.0.0.1:$ApiPort/api/v1/media/livekit-webhook`"]`n"
  Set-Content (Join-Path $Root "livekit.yaml") $lkConfig
  Log "starting livekit-server on $LiveKitPort"
  $lkProc = Start-Process -FilePath $lkExe -ArgumentList "--dev","--bind","127.0.0.1","--config",(Join-Path $Root "livekit.yaml") -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $Root "livekit.out.log") -RedirectStandardError (Join-Path $Root "livekit.err.log")
}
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
$metricsArgs = @(); if ($RemoteLiveKitMetrics) { $metricsArgs = @("--livekit-metrics", $RemoteLiveKitMetrics) }
$netlockArgs = @()
$netlock = Join-Path $Root "app\netlock-service.exe"
if ((Test-Path $netlock) -and (Get-Service PhoneProctorNetLock -ErrorAction SilentlyContinue)) { $netlockArgs = @("--netlock-service", $netlock); Log "network lock phase on" }
if ($VdesktopApps) {
  & (Join-Path $node "node.exe") (Join-Path $Root "desktop\e2e\vdesktop-apps.mjs") --app (Join-Path $Root "app\phone-proctor-exam.exe") `
    --native-driver (Join-Path $driverDir "msedgedriver.exe") --tool (Join-Path $Root "app\desktop_tool.exe") `
    --api "http://127.0.0.1:$ApiPort" --gateway "ws://127.0.0.1:$GatewayPort/agent" --dev-secret $secret --shots $shots `
    --paper (Join-Path $Root "bundle\contracts\v1\examples\paper__all-types.json") 2>&1 | Tee-Object -FilePath (Join-Path $Root "e2e-run.log")
} else {
  $lockdownArgs = if ($Lockdown) { @("--lockdown-attack", (Join-Path $Root "desktop\e2e\lockdown\attack-windows.ps1")) } else { @() }
  if ($Attach) { $lockdownArgs += @("--attach-port", "9222") }
  & (Join-Path $node "node.exe") (Join-Path $Root "desktop\e2e\run-e2e.mjs") --app (Join-Path $Root "app\phone-proctor-exam.exe") `
    --driver (Join-Path $Root "tools\tauri-driver.exe") --native-driver (Join-Path $driverDir "msedgedriver.exe") `
    --api "http://127.0.0.1:$ApiPort" --gateway "ws://127.0.0.1:$GatewayPort/agent" --dev-secret $secret --shots $shots `
    --paper (Join-Path $Root "bundle\contracts\v1\examples\paper__all-types.json") `
    --livekit-url $(if ($RemoteLiveKit) { $RemoteLiveKit } elseif ($lkProc) { "ws://127.0.0.1:$LiveKitPort" } else { "" }) --livekit-key $lkKey --livekit-secret $lkSecret `
    @metricsArgs @netlockArgs @lockdownArgs 2>&1 | Tee-Object -FilePath (Join-Path $Root "e2e-run.log")
}
$code = $LASTEXITCODE
Log "e2e exit $code"
Stop-Process -Id $serverProc.Id -Force -ErrorAction SilentlyContinue
if ($lkProc) { Stop-Process -Id $lkProc.Id -Force -ErrorAction SilentlyContinue }
Start-Process -FilePath "$Root\pgsql\bin\pg_ctl.exe" -ArgumentList "-D", "`"$data`"", "-m", "fast", "stop" -Wait -WindowStyle Hidden
Set-Content (Join-Path $Root "e2e-exit.txt") $code
exit $code
