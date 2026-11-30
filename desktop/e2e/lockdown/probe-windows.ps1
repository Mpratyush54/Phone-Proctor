# Real-OS check of the Windows lock with the lockdown_probe example (no server needed).
# Runs in the interactive session. Scenarios:
#   A. locked: every shortcut blocked, launched apps pushed back, typing reaches the window;
#      after the probe releases (app_exit) the keyboard is free.
#   B. hung GUI heartbeat: the hook thread releases by itself within ~3 s (not_responding), the
#      machine is usable during the hang, and the lock engages again when the heartbeat returns.
#   C. crash while locked: the process aborts; the keyboard is free afterwards.
param(
  [string]$Probe = "C:\e2e\app\lockdown_probe.exe",
  [string]$Dir = "C:\e2e\lockdown"
)
$ErrorActionPreference = "Continue"
New-Item -ItemType Directory -Force $Dir | Out-Null
$attack = Join-Path $PSScriptRoot "attack-windows.ps1"
$shots = Join-Path $Dir "shots"
$summary = New-Object System.Collections.ArrayList
function Check($name, $ok, $detail) {
  [void]$summary.Add([ordered]@{ name = $name; ok = [bool]$ok; detail = "$detail" })
  Write-Output ("{0} {1} - {2}" -f ($(if ($ok) { "PASS" } else { "FAIL" }), $name, $detail))
}
function Start-Probe($name, $probeArgs) {
  $out = Join-Path $Dir "$name.jsonl"
  Remove-Item $out -ErrorAction SilentlyContinue
  $p = Start-Process -FilePath $Probe -ArgumentList $probeArgs -PassThru -RedirectStandardOutput $out -RedirectStandardError (Join-Path $Dir "$name.err")
  return @{ proc = $p; out = $out }
}
function Events($run) { @(Get-Content $run.out -ErrorAction SilentlyContinue | ForEach-Object { try { $_ | ConvertFrom-Json } catch {} }) }
function Wait-For($run, [scriptblock]$cond, $seconds) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) { if (& $cond (Events $run)) { return $true }; Start-Sleep -Milliseconds 300 }
  return $false
}
function Actions($events) { @($events | Where-Object { $_.event } | ForEach-Object { $_.event.action }) }
function Attack($expect, $prefix, $type = "") {
  $typeArgs = if ($type) { @("-TypeText", $type) } else { @() }
  & powershell -NoProfile -ExecutionPolicy Bypass -File $attack -Target lockdown_probe -Expect $expect -Shots $shots -Out (Join-Path $Dir "$prefix.json") -Prefix $prefix @typeArgs | Out-File -Encoding UTF8 (Join-Path $Dir "$prefix.log")
  $r = Get-Content (Join-Path $Dir "$prefix.json") -Raw | ConvertFrom-Json
  return $r
}

# ---- A. locked
$a = Start-Probe "A-locked" "--seconds 80"
Check "A: engaged" (Wait-For $a { param($e) (Actions $e) -contains "engaged" } 15) ((Actions (Events $a)) -join ",")
Start-Sleep 1
$r = Attack "locked" "A-locked" "hello lock"
Check "A: attacks while locked ($(@($r.results).Count) checks)" ($r.failed -eq 0) (($r.results | Where-Object { -not $_.ok } | ForEach-Object { $_.name + " => " + $_.detail }) -join "; ")
[void]$a.proc.WaitForExit(90000)
$ev = Events $a
$blocked = @($ev | Where-Object { $_.event.action -eq "blocked" })
$keys = @($blocked | ForEach-Object { $_.event.keys } | Sort-Object -Unique)
$attempts = ($blocked | ForEach-Object { $_.event.attempts } | Measure-Object -Sum).Sum
Check "A: blocked attempts reported" ($attempts -ge 20) "attempts=$attempts keys=$($keys -join ',')"
$returned = ($ev | Where-Object { $_.event.action -eq "returned" } | ForEach-Object { $_.event.count } | Measure-Object -Sum).Sum
Check "A: launched apps reported as returned" ($returned -ge 3) "returned=$returned"
Check "A: released app_exit at the end" (@($ev | Where-Object { $_.event.action -eq "released" -and $_.event.reason -eq "app_exit" }).Count -eq 1) ""
$text = ($ev | Where-Object { $_.probe -eq "text" }).value
Check "A: typing reached the window while locked" ($text -like "*hello lock*") "text='$text'"
$r = Attack "free" "A-free"
Check "A: keyboard free after release" ($r.failed -eq 0) (($r.results | ForEach-Object { $_.name + "=" + $_.ok }) -join "; ")

# ---- B. hung heartbeat
$b = Start-Probe "B-hang" "--seconds 45 --hang-at 8 --hang-for 18"
Check "B: engaged" (Wait-For $b { param($e) (Actions $e) -contains "engaged" } 15) ""
Check "B: heartbeat stopped" (Wait-For $b { param($e) @($e | Where-Object { $_.probe -eq "hang" }).Count -gt 0 } 20) ""
Start-Sleep 5   # the watchdog releases after 3 s without a heartbeat
$r = Attack "free" "B-during-hang"
Check "B: machine usable while the GUI is hung" ($r.failed -eq 0) (($r.results | ForEach-Object { $_.name + "=" + $_.ok }) -join "; ")
function ReengagedAfterHang($events) {
  $seq = @($events | Where-Object { $_.event } | ForEach-Object { "$($_.event.action):$($_.event.reason)" })
  $i = [array]::IndexOf($seq, "released:not_responding")
  return $i -ge 0 -and @($seq[$i..($seq.Count - 1)] | Where-Object { $_ -like "engaged:*" }).Count -gt 0
}
Check "B: released not_responding, then engaged again" (Wait-For $b { param($e) ReengagedAfterHang $e } 25) ((Actions (Events $b)) -join ",")
[void]$b.proc.WaitForExit(60000)

# ---- C. crash while locked
$c = Start-Probe "C-crash" "--seconds 60 --crash-at 10"
Check "C: engaged" (Wait-For $c { param($e) (Actions $e) -contains "engaged" } 15) ""
[void]$c.proc.WaitForExit(30000)
Check "C: process aborted while locked" ($c.proc.HasExited -and @(Events $c | Where-Object { $_.probe -eq "crash" }).Count -eq 1) "exit=$($c.proc.ExitCode)"
Start-Sleep 1
$r = Attack "free" "C-after-crash"
Check "C: keyboard free after the crash" ($r.failed -eq 0) (($r.results | ForEach-Object { $_.name + "=" + $_.ok }) -join "; ")

# ---- E. another raw keyboard registration in the process (Tauri's windowing layer, tao, makes one)
$e = Start-Probe "E-raw" "--seconds 70 --register-raw-keyboard"
Check "E: engaged with a raw keyboard registration in the process" (Wait-For $e { param($x) (Actions $x) -contains "engaged" } 15) ((Events $e | Where-Object { $_.probe -eq "raw_keyboard_registered" } | ForEach-Object { "registered=" + $_.ok }) -join "")
Start-Sleep 1
$r = Attack "locked" "E-raw"
Check "E: attacks while locked ($(@($r.results).Count) checks)" ($r.failed -eq 0) (($r.results | Where-Object { -not $_.ok } | ForEach-Object { $_.name + " => " + $_.detail }) -join "; ")
[void]$e.proc.WaitForExit(90000)
$ev = Events $e
$attempts = (@($ev | Where-Object { $_.event.action -eq "blocked" }) | ForEach-Object { $_.event.attempts } | Measure-Object -Sum).Sum
Check "E: blocked attempts reported" ($attempts -ge 20) "attempts=$attempts"

$failed = @($summary | Where-Object { -not $_.ok }).Count
[ordered]@{ failed = $failed; checks = $summary } | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 (Join-Path $Dir "probe-summary.json")
Write-Output "probe: $($summary.Count - $failed)/$($summary.Count) passed"
Set-Content (Join-Path $Dir "probe-exit.txt") $failed
exit $failed
