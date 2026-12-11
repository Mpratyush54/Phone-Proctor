# Real-OS check of the Windows lock against virtual desktop switches, with the lockdown_probe example
# (no server needed). A touchpad swipe is not a key the hook can swallow; desktop_tool stands in for
# it by injecting Win+Ctrl+D/Left/Right as the app's own input, which the hook lets through.
# After every switch the probe's window must be in front on the desktop now shown, and the probe must
# report `returned` with a `virtual_desktop` count.
#
# Safe on a machine in use: the probe locks for at most -Seconds (default 30) and always releases on
# exit (Windows removes the hook with the process in any case); the desktop it creates is removed and
# the desktop shown before is shown again.
param(
  [string]$Probe = "C:\e2e\app\lockdown_probe.exe",
  [string]$Tool = "C:\e2e\app\desktop_tool.exe",
  [string]$Dir = "C:\e2e\lockdown",
  [int]$Seconds = 30
)
$ErrorActionPreference = "Continue"
New-Item -ItemType Directory -Force $Dir | Out-Null
$summary = New-Object System.Collections.ArrayList
function Check($name, $ok, $detail) {
  [void]$summary.Add([ordered]@{ name = $name; ok = [bool]$ok; detail = "$detail" })
  Write-Output ("{0} {1} - {2}" -f ($(if ($ok) { "PASS" } else { "FAIL" }), $name, $detail))
}
function Tool { (& $Tool @args | Select-Object -Last 1) | ConvertFrom-Json }
function Desktops {
  $r = Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops"
  $ids = $r.VirtualDesktopIDs; $cur = $r.CurrentVirtualDesktop
  $n = [int]($ids.Length / 16); $idx = -1
  for ($i = 0; $i -lt $n; $i++) { if ($cur -and ([BitConverter]::ToString($ids, $i * 16, 16) -eq [BitConverter]::ToString($cur))) { $idx = $i } }
  [pscustomobject]@{ count = $n; index = $idx }
}
function Events($out) { @(Get-Content $out -ErrorAction SilentlyContinue | ForEach-Object { try { $_ | ConvertFrom-Json } catch {} }) }

$before = Desktops
Write-Output "virtual desktops before: $($before.count), current index $($before.index)"
$out = Join-Path $Dir "vdesktop.jsonl"
Remove-Item $out -ErrorAction SilentlyContinue
$p = Start-Process -FilePath $Probe -ArgumentList "--seconds $Seconds" -PassThru -RedirectStandardOutput $out -RedirectStandardError (Join-Path $Dir "vdesktop.err")
$created = $false
try {
  $end = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $end -and -not (@(Events $out | Where-Object { $_.event.action -eq "engaged" }).Count)) { Start-Sleep -Milliseconds 300 }
  Check "engaged" (@(Events $out | Where-Object { $_.event.action -eq "engaged" }).Count -eq 1) ""
  Start-Sleep 1
  foreach ($move in @("new", "left", "right")) {
    $s = Tool switch $move
    if ($move -eq "new") { $created = $true; $d = Desktops; Check "a new desktop was created and shown" ($d.count -eq $before.count + 1) "count=$($d.count) index=$($d.index)" }
    $front = $null
    $until = (Get-Date).AddSeconds(8)
    do { Start-Sleep -Milliseconds 250; $front = Tool front $p.Id } while ((Get-Date) -lt $until -and -not ($front.ours -and $front.on_current_desktop))
    Check "after switching $move the probe window is in front on the desktop shown" ($front.ours -and $front.on_current_desktop) ($front | ConvertTo-Json -Compress)
  }
  [void]$p.WaitForExit(($Seconds + 15) * 1000)
  $ev = Events $out
  $vd = ($ev | Where-Object { $_.event.action -eq "returned" } | ForEach-Object { $_.event.virtual_desktop } | Measure-Object -Sum).Sum
  Check "every switch reported as returned/virtual_desktop" ($vd -ge 3) "virtual_desktop=$vd events=$((@($ev | Where-Object { $_.event } | ForEach-Object { $_.event | ConvertTo-Json -Compress })) -join ' ')"
  Check "released app_exit at the end" (@($ev | Where-Object { $_.event.action -eq "released" -and $_.event.reason -eq "app_exit" }).Count -eq 1) ""
} finally {
  if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  if ($created) {
    $now = Desktops
    # The created desktop is the last one: show it (the probe may have pulled the view elsewhere), then close it.
    for ($i = 0; $i -lt 8 -and $now.count -eq $before.count + 1 -and $now.index -ge 0 -and $now.index -lt $now.count - 1; $i++) {
      [void](Tool switch right); Start-Sleep -Milliseconds 600; $now = Desktops
    }
    if ($now.count -eq $before.count + 1 -and $now.index -eq $now.count - 1) {
      [void](Tool switch remove); Start-Sleep -Milliseconds 800
      $at = Desktops
      for ($i = 0; $i -lt 8 -and $at.index -ge 0 -and $at.index -ne $before.index; $i++) {
        [void](Tool switch $(if ($at.index -gt $before.index) { "left" } else { "right" })); Start-Sleep -Milliseconds 500; $at = Desktops
      }
      Write-Output "virtual desktops after cleanup: $($at.count), current index $($at.index)"
    } else { Write-Output "NOT removing a desktop: count=$($now.count) index=$($now.index) (expected the new one, last, to be shown)" }
  }
}
$summary | ConvertTo-Json -Depth 4 | Out-File -Encoding UTF8 (Join-Path $Dir "vdesktop-summary.json")
$failed = @($summary | Where-Object { -not $_.ok }).Count
Write-Output "probe-vdesktop: $($summary.Count - $failed) passed, $failed failed"
exit $failed
