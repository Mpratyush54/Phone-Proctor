# Tries every way out of the exam window on a real Windows desktop and records what happened.
# Runs in the interactive session (SendInput needs the input desktop). Test tool only.
#
#   attack-windows.ps1 -Target phone-proctor-exam -Expect locked -Shots C:\e2e\shots -Out C:\e2e\attack.json
#
# -Expect locked: every shortcut must leave the target process in the foreground, launched apps
#                 must be pushed back, Start/Task Manager must not open, typing must still work.
# -Expect free:   the lock is gone: an app launched stays in front, the Windows key opens Start,
#                 Alt+Tab switches, and no modifier key is stuck down.
param(
  [Parameter(Mandatory)][string]$Target,
  [ValidateSet("locked", "free")][string]$Expect = "locked",
  [string]$Shots = "C:\e2e\shots",
  [string]$Out = "C:\e2e\attack.json",
  [string]$Prefix = "attack",
  [string]$TypeText = ""
)
$ErrorActionPreference = "Continue"
New-Item -ItemType Directory -Force $Shots | Out-Null
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Kb {
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct U { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public U u; }
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vk);
  static bool Extended(ushort vk) { return vk == 0x5B || vk == 0x5C || (vk >= 0x21 && vk <= 0x2E); }
  static INPUT Key(ushort vk, bool up) {
    var i = new INPUT(); i.type = 1; i.u.ki.wVk = vk;
    i.u.ki.dwFlags = (up ? 2u : 0u) | (Extended(vk) ? 1u : 0u);
    return i;
  }
  public static uint Chord(ushort[] keys) {
    var list = new System.Collections.Generic.List<INPUT>();
    foreach (var k in keys) list.Add(Key(k, false));
    for (int j = keys.Length - 1; j >= 0; j--) list.Add(Key(keys[j], true));
    return SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }
  public static uint Type(string text) {
    var list = new System.Collections.Generic.List<INPUT>();
    foreach (char c in text) {
      var d = new INPUT(); d.type = 1; d.u.ki.wScan = c; d.u.ki.dwFlags = 4; list.Add(d);
      var u = new INPUT(); u.type = 1; u.u.ki.wScan = c; u.u.ki.dwFlags = 4 | 2; list.Add(u);
    }
    return SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  /// What a cheat tool does to come to the front: press Alt (so Windows grants the foreground
  /// right), restore, SetForegroundWindow. Returns whether it got the foreground at that moment.
  public static bool ForceFront(IntPtr hwnd) {
    Chord(new ushort[] { 0x12 });
    ShowWindow(hwnd, 9);
    SetForegroundWindow(hwnd);
    return GetForegroundWindow() == hwnd;
  }
  [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr h, int index, System.Text.StringBuilder info, int length, out int needed);
  public static string DesktopName() {
    var sb = new System.Text.StringBuilder(128); int n;
    GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, sb, 256, out n);
    return sb.ToString();
  }
  public static string Foreground() {
    IntPtr w = GetForegroundWindow(); uint pid; GetWindowThreadProcessId(w, out pid);
    var sb = new System.Text.StringBuilder(256); GetWindowText(w, sb, 256);
    string name = "";
    try { name = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch {}
    return name + "|" + sb.ToString();
  }
}
"@

function Shot($name) {
  try {
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $i = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($i)
    $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $i.Save((Join-Path $Shots "$Prefix-$name.png"))
    $g.Dispose(); $i.Dispose()
  } catch {}
}
function Fg { [Kb]::Foreground() }
function FgProcess { (Fg).Split("|")[0] }
$shellUi = @("StartMenuExperienceHost", "SearchHost", "SearchApp", "ShellExperienceHost", "Taskmgr", "explorer", "ScreenClippingHost", "SnippingTool")
$results = New-Object System.Collections.ArrayList
function Record($name, $ok, $detail) {
  [void]$results.Add([ordered]@{ name = $name; ok = [bool]$ok; detail = "$detail" })
  Write-Output ("{0} {1} - {2}" -f ($(if ($ok) { "PASS" } else { "FAIL" }), $name, $detail))
}
function Settle { Start-Sleep -Milliseconds 900 }
# Waits for the app's window, then forces it to the front; true if it had the foreground then.
function ForceFront($p) {
  if (-not $p) { return $false }
  for ($i = 0; $i -lt 50; $i++) { $p.Refresh(); if ($p.MainWindowHandle -ne [IntPtr]::Zero) { break }; Start-Sleep -Milliseconds 100 }
  if ($p.MainWindowHandle -eq [IntPtr]::Zero) { return $false }
  return [Kb]::ForceFront($p.MainWindowHandle)
}

$VK = @{ LWIN = 0x5B; RWIN = 0x5C; TAB = 0x09; ESC = 0x1B; CTRL = 0x11; SHIFT = 0x10; ALT = 0x12; F4 = 0x73; SPACE = 0x20; LEFT = 0x25; RIGHT = 0x27; SNAPSHOT = 0x2C; D = 0x44; E = 0x45; R = 0x52; S = 0x53; X = 0x58; M = 0x4D; G = 0x47; I = 0x49; A = 0x41; L = 0x4C; ENTER = 0x0D }

function Context($procId) {
  try {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$procId"
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)" -ErrorAction SilentlyContinue
    "{0} pid {1} session {2} parent {3}" -f $p.Name, $procId, $p.SessionId, $(if ($parent) { $parent.Name } else { "?" })
  } catch { "pid $procId ?" }
}
if ($Expect -eq "locked") {
  $targets = @(Get-Process $Target -ErrorAction SilentlyContinue | ForEach-Object { Context $_.Id }) -join "; "
  $webviews = @(Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Select-Object -First 2 | ForEach-Object { Context $_.Id }) -join "; "
  $drivers = @(Get-Process tauri-driver, msedgedriver -ErrorAction SilentlyContinue | ForEach-Object { Context $_.Id }) -join "; "
  Record "context (attacker / target / WebView2 / drivers)" $true ("attacker: {0} desktop {1} | target: {2} | webview2: {3} | drivers: {4}" -f (Context $PID), [Kb]::DesktopName(), $targets, $webviews, $drivers)
  $before = Fg
  Record "target in front before the attacks" ((FgProcess) -eq $Target) $before
  $chords = [ordered]@{
    "windows key"          = @($VK.LWIN)
    "right windows key"    = @($VK.RWIN)
    "Win+D show desktop"   = @($VK.LWIN, $VK.D)
    "Win+M minimise all"   = @($VK.LWIN, $VK.M)
    "Win+Tab task view"    = @($VK.LWIN, $VK.TAB)
    "Win+S search"         = @($VK.LWIN, $VK.S)
    "Win+E explorer"       = @($VK.LWIN, $VK.E)
    "Win+R run"            = @($VK.LWIN, $VK.R)
    "Win+X power menu"     = @($VK.LWIN, $VK.X)
    "Win+I settings"       = @($VK.LWIN, $VK.I)
    "Win+G game bar"       = @($VK.LWIN, $VK.G)
    "Win+Shift+S snip"     = @($VK.LWIN, $VK.SHIFT, $VK.S)
    "Win+Ctrl+D new desktop" = @($VK.LWIN, $VK.CTRL, $VK.D)
    "Win+Ctrl+Right desktop" = @($VK.LWIN, $VK.CTRL, $VK.RIGHT)
    "Win+Left snap"        = @($VK.LWIN, $VK.LEFT)
    "Alt+Tab"              = @($VK.ALT, $VK.TAB)
    "Alt+Shift+Tab"        = @($VK.ALT, $VK.SHIFT, $VK.TAB)
    "Ctrl+Alt+Tab"         = @($VK.CTRL, $VK.ALT, $VK.TAB)
    "Alt+Esc"              = @($VK.ALT, $VK.ESC)
    "Ctrl+Esc start"       = @($VK.CTRL, $VK.ESC)
    "Ctrl+Shift+Esc task manager" = @($VK.CTRL, $VK.SHIFT, $VK.ESC)
    "Alt+F4"               = @($VK.ALT, $VK.F4)
    "Alt+Space"            = @($VK.ALT, $VK.SPACE)
    "PrintScreen"          = @($VK.SNAPSHOT)
    "Alt+PrintScreen"      = @($VK.ALT, $VK.SNAPSHOT)
    "launch mail key"      = @(0xB4)
    "browser home key"     = @(0xAC)
    "launch app 2 key"     = @(0xB7)
  }
  $taskmgrBefore = @(Get-Process Taskmgr -ErrorAction SilentlyContinue).Count
  $n = 0
  foreach ($name in $chords.Keys) {
    $n++
    [void][Kb]::Chord([uint16[]]$chords[$name])
    Settle
    $fg = Fg
    $proc = $fg.Split("|")[0]
    Shot ("{0:D2}-{1}" -f $n, ($name -replace '[^A-Za-z0-9]+', '-'))
    Record "blocked: $name" ($proc -eq $Target) $fg
    if ($proc -ne $Target) { [void][Kb]::Chord([uint16[]]@($VK.ESC)); Start-Sleep -Milliseconds 400 }
  }
  Record "Task Manager did not start" (@(Get-Process Taskmgr -ErrorAction SilentlyContinue).Count -eq $taskmgrBefore) "taskmgr processes: $(@(Get-Process Taskmgr -ErrorAction SilentlyContinue).Count)"

  # Typing before the app launches: an app forced to the front is a leave, and the server
  # interrupts the exam until the return is acknowledged (the answer box is hidden meanwhile).
  if ($TypeText) {
    [void][Kb]::Type($TypeText)
    Start-Sleep -Milliseconds 800
    Record "typing still reaches the exam" ((FgProcess) -eq $Target) "typed '$TypeText'"
  }

  # Apps that force themselves to the front (as a cheat tool would) are pushed back.
  # LOCKDOWN_APP_REPEAT=N: N extra rounds of Notepad alone (the app once seen to stay in front).
  $launches = @("notepad", "mspaint", "taskmgr")
  $repeat = [int]("0" + $env:LOCKDOWN_APP_REPEAT)
  for ($k = 1; $k -le $repeat; $k++) { $launches += "notepad" }
  $round = 0
  foreach ($app in $launches) {
    $round++
    $p = Start-Process $app -PassThru -ErrorAction SilentlyContinue
    $front = ForceFront $p
    Start-Sleep -Milliseconds 2000
    $fg = Fg
    Shot ("launch-{0:D2}-{1}" -f $round, $app)
    Record "pushed back: $app forced to the front (launch $round)" ((FgProcess) -eq $Target) "$fg (it had the front: $front)"
    if ($p) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    Get-Process $app -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
  }

} else {
  $stuck = @($VK.LWIN, $VK.RWIN, $VK.CTRL, $VK.SHIFT, $VK.ALT) | Where-Object { ([Kb]::GetAsyncKeyState($_) -band 0x8000) -ne 0 }
  Record "no key stuck down" ($stuck.Count -eq 0) "down: $($stuck -join ',')"
  $p = Start-Process notepad -PassThru
  [void](ForceFront $p)
  Start-Sleep -Milliseconds 300
  [void][Kb]::Chord([uint16[]]@($VK.ESC))   # the Alt tap put Notepad's menu bar in menu mode
  Start-Sleep -Milliseconds 2200
  $fg = Fg
  Shot "free-notepad"
  Record "an app brought to the front stays there" ((FgProcess) -eq "notepad") $fg
  [void][Kb]::Chord([uint16[]]@($VK.LWIN))
  Start-Sleep -Milliseconds 1500
  $fg = Fg
  Shot "free-windows-key"
  Record "the Windows key opens Start" (@("StartMenuExperienceHost", "SearchHost", "SearchApp", "ShellExperienceHost") -contains (FgProcess)) $fg
  [void][Kb]::Chord([uint16[]]@($VK.ESC))
  Start-Sleep -Milliseconds 800
  if ($p) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  $stuck = @($VK.LWIN, $VK.RWIN, $VK.CTRL, $VK.SHIFT, $VK.ALT) | Where-Object { ([Kb]::GetAsyncKeyState($_) -band 0x8000) -ne 0 }
  Record "still no key stuck down" ($stuck.Count -eq 0) "down: $($stuck -join ',')"
}

$failed = @($results | Where-Object { -not $_.ok }).Count
[ordered]@{ expect = $Expect; target = $Target; failed = $failed; results = $results } | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 $Out
Write-Output "attack ($Expect): $($results.Count - $failed)/$($results.Count) passed"
exit $failed
