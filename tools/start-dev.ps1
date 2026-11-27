param([switch]$SetupOnly, [switch]$Stop)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$localRoot = Join-Path $projectRoot '.local'
$pgRoot = Join-Path $localRoot 'pgsql'
$pgData = Join-Path $localRoot 'postgres-data'
$runRoot = Join-Path $localRoot 'run'
$envFile = Join-Path $projectRoot 'server\.env'
$pidFile = Join-Path $runRoot 'server.pid'
New-Item -ItemType Directory -Force $runRoot | Out-Null

function Assert-Exit([string]$operation) {
    if ($LASTEXITCODE -ne 0) { throw "$operation failed (exit $LASTEXITCODE)" }
}
function New-Secret {
    return [Convert]::ToHexString([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
}

if ($Stop) {
    if (Test-Path -LiteralPath $pidFile) {
        $serverPid = [int](Get-Content -LiteralPath $pidFile)
        $process = Get-CimInstance Win32_Process -Filter "ProcessId = $serverPid"
        if ($process -and $process.CommandLine -like '*dist/runtime.js*' -and $process.Name -eq 'node.exe') {
            Stop-Process -Id $serverPid
        }
        Remove-Item -LiteralPath $pidFile
    }
    if (Test-Path -LiteralPath (Join-Path $pgData 'postmaster.pid')) {
        & (Join-Path $pgRoot 'bin\pg_ctl.exe') -D $pgData -m fast stop
        Assert-Exit 'Stopping local PostgreSQL'
    }
    Write-Output 'Local Phone-Proctor services stopped.'
    exit 0
}

if (-not (Test-Path -LiteralPath (Join-Path $pgRoot 'bin\postgres.exe'))) {
    $downloads = Join-Path $localRoot 'downloads'
    New-Item -ItemType Directory -Force $downloads | Out-Null
    $archive = Join-Path $downloads 'postgresql.zip'
    $uri = 'https://get.enterprisedb.com/postgresql/postgresql-16.16-2-windows-x64-binaries.zip'
    Write-Output 'Downloading PostgreSQL 16.16 from EDB...'
    Invoke-WebRequest -Uri ($uri + '.sha256') -OutFile ($archive + '.sha256')
    Invoke-WebRequest -Uri $uri -OutFile $archive
    $expected = (Get-Content -LiteralPath ($archive + '.sha256') -Raw).Trim().Split(' ')[0]
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) { throw 'PostgreSQL checksum mismatch' }
    Expand-Archive -LiteralPath $archive -DestinationPath $localRoot
}

if (-not (Test-Path -LiteralPath $envFile)) {
    $databasePassword = New-Secret
    @"
NODE_ENV=development
API_HOST=127.0.0.1
API_PORT=8080
GATEWAY_HOST=127.0.0.1
GATEWAY_PORT=8081
WORKER_HOST=127.0.0.1
WORKER_PORT=8082
DATABASE_URL=postgres://proctor:${databasePassword}@127.0.0.1:55432/proctor
SESSION_SECRET=$(New-Secret)
TOKEN_PEPPER=$(New-Secret)
ORIGIN_ALLOWLIST=http://127.0.0.1:8080,http://localhost:8080,http://127.0.0.1:5173,http://localhost:5173
DEV_LOGIN_ENABLED=true
DEV_LOGIN_SECRET=$(New-Secret)
EVIDENCE_DIR=$($localRoot.Replace('\', '/'))/evidence
"@ | Set-Content -LiteralPath $envFile -Encoding utf8
}
$settings = @{}
Get-Content -LiteralPath $envFile | ForEach-Object {
    if ($_ -match '^([A-Z_]+)=(.*)$') { $settings[$matches[1]] = $matches[2] }
}
$dbUri = [Uri]$settings['DATABASE_URL']
if ($dbUri.Host -ne '127.0.0.1' -or $dbUri.Port -ne 55432) { throw 'This helper manages only local PostgreSQL on 127.0.0.1:55432. Use your configured database separately.' }
$databasePassword = [Uri]::UnescapeDataString($dbUri.UserInfo.Split(':', 2)[1])
if (-not (Test-Path -LiteralPath (Join-Path $pgData 'PG_VERSION'))) {
    $passwordFile = Join-Path $runRoot 'init-password.tmp'
    try {
        $databasePassword | Set-Content -LiteralPath $passwordFile -Encoding ascii
        & (Join-Path $pgRoot 'bin\initdb.exe') -D $pgData -U proctor -E UTF8 --locale=C --auth=scram-sha-256 "--pwfile=$passwordFile"
        Assert-Exit 'Initializing local PostgreSQL'
    } finally {
        if (Test-Path -LiteralPath $passwordFile) { Remove-Item -LiteralPath $passwordFile }
    }
}
& (Join-Path $pgRoot 'bin\pg_ctl.exe') -D $pgData status *> $null
if ($LASTEXITCODE -ne 0) {
    & (Join-Path $pgRoot 'bin\pg_ctl.exe') -D $pgData -l (Join-Path $runRoot 'postgres.log') -o '-h 127.0.0.1 -p 55432' -w start
    Assert-Exit 'Starting local PostgreSQL'
}
$previousPassword = $env:PGPASSWORD
try {
    $env:PGPASSWORD = $databasePassword
    $exists = & (Join-Path $pgRoot 'bin\psql.exe') -h 127.0.0.1 -p 55432 -U proctor -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='proctor'"
    Assert-Exit 'Checking database'
    if ($exists -ne '1') {
        & (Join-Path $pgRoot 'bin\createdb.exe') -h 127.0.0.1 -p 55432 -U proctor proctor
        Assert-Exit 'Creating local database'
    }
} finally { $env:PGPASSWORD = $previousPassword }
if ($SetupOnly) { Write-Output 'Local PostgreSQL and server/.env are ready.'; exit 0 }

foreach ($appName in @('server', 'admin')) {
    Push-Location (Join-Path $projectRoot $appName)
    try {
        if (-not (Test-Path -LiteralPath 'node_modules')) {
            & npm.cmd ci --no-fund
            Assert-Exit "Installing $appName"
        }
        & npm.cmd run build
        Assert-Exit "Building $appName"
    } finally { Pop-Location }
}
if (Test-Path -LiteralPath $pidFile) {
    $existingPid = [int](Get-Content -LiteralPath $pidFile)
    if (Get-Process -Id $existingPid -ErrorAction SilentlyContinue) {
        Write-Output 'Phone-Proctor is already running. Stop it with tools/start-dev.ps1 -Stop before restarting.'
        exit 0
    }
}
$nodePath = (Get-Command node.exe).Source
$process = Start-Process -FilePath $nodePath -ArgumentList '--env-file=.env dist/runtime.js' -WorkingDirectory (Join-Path $projectRoot 'server') -WindowStyle Hidden -RedirectStandardOutput (Join-Path $runRoot 'server.log') -RedirectStandardError (Join-Path $runRoot 'server-error.log') -PassThru
$process.Id | Set-Content -LiteralPath $pidFile
$ready = $false
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/health/ready' -TimeoutSec 2
        if ($health.status -eq 'ready') { $ready = $true; break }
    } catch { }
    if ($process.HasExited) { break }
    Start-Sleep -Milliseconds 500
}
if (-not $ready) { throw "Service did not become ready. Check $runRoot\server-error.log" }
Write-Output 'Product http://127.0.0.1:8080/ · Observation demo http://127.0.0.1:8080/demo/observation · Staff http://127.0.0.1:8080/exams'
