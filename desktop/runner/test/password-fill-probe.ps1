# TEMPORARY probe, removed before the change is merged. It answers two questions on the hosted Windows runner, with
# FlaUI over UI Automation 3 (what the runner uses) and the demo apps' demo values only:
#  1. What a password field exposes through UI Automation, per UI framework (WebView2/Chromium, WPF PasswordBox,
#     a WinForms TextBox with the password style, which is a Win32 edit): the value pattern, the legacy IAccessible
#     value, the text pattern and WM_GETTEXTLENGTH. Only lengths, a repeated character's code and equality are printed.
#  2. Whether a value pattern clear (SetValue("")) can take effect after keystrokes sent right behind it (the runner's
#     TypeKeys order), and how long the UI Automation focus takes to reach a field.
$ErrorActionPreference = 'Stop'

$dll = Get-ChildItem -Recurse -LiteralPath (Join-Path $env:GITHUB_WORKSPACE 'desktop') -Filter FlaUI.UIA3.dll |
  Where-Object { $_.FullName -notmatch '\\obj\\' -and (Test-Path (Join-Path $_.DirectoryName 'FlaUI.Core.dll')) -and (Test-Path (Join-Path $_.DirectoryName 'Interop.UIAutomationClient.dll')) } |
  Select-Object -First 1
if (-not $dll) { Write-Host 'probe: no FlaUI build output found'; exit 0 }
Write-Host ('probe: FlaUI from {0}' -f $dll.DirectoryName)
foreach ($n in 'Interop.UIAutomationClient.dll', 'FlaUI.Core.dll', 'FlaUI.UIA3.dll') { Add-Type -LiteralPath (Join-Path $dll.DirectoryName $n) }

Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PwProbe
{
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public MOUSEINPUT mi; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);

    // As the runner's Native.SendUnicode: one UTF-16 unit as a Unicode keystroke.
    public static void Type(string s)
    {
        foreach (var c in s)
        {
            var inputs = new INPUT[2];
            inputs[0].type = 1; inputs[1].type = 1;
            inputs[0].u.ki = new KEYBDINPUT { wScan = c, dwFlags = 4 };
            inputs[1].u.ki = new KEYBDINPUT { wScan = c, dwFlags = 4 | 2 };
            if (SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) != 2) throw new InvalidOperationException("SendInput was blocked");
        }
    }

    public static int TextLength(IntPtr h) { return (int)SendMessageW(h, 0x000E, IntPtr.Zero, IntPtr.Zero); }

    public static string Describe(object v, string typed)
    {
        if (v == null) return "null";
        var s = v as string;
        if (s == null) return "a " + v.GetType().Name;
        if (s.Length == 0) return "an empty string";
        var one = true;
        foreach (var c in s) if (c != s[0]) one = false;
        return "a string of length " + s.Length + (one ? string.Format(", one character repeated (U+{0:X4})", (int)s[0]) : ", mixed characters")
            + (s == typed ? ", equal to the typed text" : ", not the typed text");
    }
}
'@

function Unwrap($e) {
  while ($e.InnerException -and $e.GetType().Namespace -like 'System.Management.Automation*') { $e = $e.InnerException }
  $e
}

function Read-Outcome([scriptblock]$Read, [string]$Typed) {
  try { [PwProbe]::Describe((& $Read), $Typed) }
  catch { $e = Unwrap $_.Exception; 'throws {0} (HRESULT 0x{1:X8})' -f $e.GetType().FullName, $e.HResult }
}

function Get-Rid($e) { try { ($e.Properties.RuntimeId.ValueOrDefault) -join '.' } catch { '' } }

# The length of the value pattern's value: -1 null, -2 the read throws.
function Get-Len($el) {
  try { $v = $el.Patterns.Value.Pattern.Value.Value; if ($null -eq $v) { -1 } else { $v.Length } } catch { -2 }
}

function Find-Field($win, $cf, [string]$id, [int]$ms) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $ms) {
    try { $f = $win.FindFirstDescendant($cf.ByAutomationId($id)); if ($f) { return $f } } catch { }
    Start-Sleep -Milliseconds 200
  }
  $null
}

# As the runner's TypeKeys: UI Automation focus, wait up to 1 s for it, else a click, then wait again.
function Set-FieldFocus($el, $automation) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $id = Get-Rid $el
  try { $el.Focus() } catch { }
  while ($sw.ElapsedMilliseconds -lt 1000) {
    if ($id -and (Get-Rid $automation.FocusedElement()) -eq $id) { return 'UIA focus after {0} ms' -f $sw.ElapsedMilliseconds }
    Start-Sleep -Milliseconds 20
  }
  try { $el.Click($false) } catch { }
  while ($sw.ElapsedMilliseconds -lt 3000) {
    if ($id -and (Get-Rid $automation.FocusedElement()) -eq $id) { return 'UIA focus after a click, {0} ms' -f $sw.ElapsedMilliseconds }
    Start-Sleep -Milliseconds 20
  }
  'no UIA focus after {0} ms' -f $sw.ElapsedMilliseconds
}

function Fill-ByKeys($el, $automation, [string]$text) {
  $f = Set-FieldFocus $el $automation
  $el.Patterns.Value.Pattern.SetValue('')
  Start-Sleep -Milliseconds 300
  [PwProbe]::Type($text)
  $null = [FlaUI.Core.Input.Wait]::UntilInputIsProcessed($null)
  Start-Sleep -Milliseconds 500
  $f
}

function Show-Header($el, [string]$label) {
  $p = $el.Properties
  Write-Host ('  [{0}] control type {1}, class "{2}", framework "{3}", IsPassword {4}, value pattern {5}, read-only {6}, legacy IAccessible {7}, text pattern {8}, native window {9}' -f `
    $label, $p.ControlType.ValueOrDefault, $p.ClassName.ValueOrDefault, $p.FrameworkId.ValueOrDefault, $p.IsPassword.ValueOrDefault,
    $el.Patterns.Value.IsSupported, $(if ($el.Patterns.Value.IsSupported) { $el.Patterns.Value.Pattern.IsReadOnly.ValueOrDefault } else { '-' }),
    $el.Patterns.LegacyIAccessible.IsSupported, $el.Patterns.Text.IsSupported, ($p.NativeWindowHandle.ValueOrDefault -ne [IntPtr]::Zero))
}

function Show-Exposure($el, [string]$label, [string]$typed, [string]$how) {
  Write-Host ('  [{0}] {1} (typed length {2}):' -f $label, $how, $typed.Length)
  Write-Host ('      value pattern Value: {0}' -f (Read-Outcome { $el.Patterns.Value.Pattern.Value.Value } $typed))
  Write-Host ('      value pattern ValueOrDefault (as the runner reads it): {0}' -f (Read-Outcome { $el.Patterns.Value.Pattern.Value.ValueOrDefault } $typed))
  if ($el.Patterns.LegacyIAccessible.IsSupported) {
    Write-Host ('      legacy IAccessible Value: {0}' -f (Read-Outcome { $el.Patterns.LegacyIAccessible.Pattern.Value.Value } $typed))
  }
  if ($el.Patterns.Text.IsSupported) {
    Write-Host ('      text pattern document text: {0}' -f (Read-Outcome { $el.Patterns.Text.Pattern.DocumentRange.GetText(-1) } $typed))
  }
  $h = $el.Properties.NativeWindowHandle.ValueOrDefault
  if ($h -ne [IntPtr]::Zero) { Write-Host ('      WM_GETTEXTLENGTH: {0}' -f [PwProbe]::TextLength($h)) }
}

# Prefill "abcd", focus, SetValue(""), then four keystrokes right behind it (or only once the field reads empty, -Ordered),
# and the length right after the clear, right after the keys, and 1.5 s later (a late clear shows only then).
function Test-Ordering($el, $automation, [string]$label, [int]$rounds, [switch]$Ordered) {
  $tally = @{}
  for ($i = 1; $i -le $rounds; $i++) {
    try {
      $el.Patterns.Value.Pattern.SetValue('abcd')
      $sw = [Diagnostics.Stopwatch]::StartNew()
      while ($sw.ElapsedMilliseconds -lt 2000 -and (Get-Len $el) -ne 4) { Start-Sleep -Milliseconds 20 }
      $pre = Get-Len $el
      $focus = Set-FieldFocus $el $automation
      $sw.Restart()
      $el.Patterns.Value.Pattern.SetValue('')
      $setMs = $sw.ElapsedMilliseconds
      $right = Get-Len $el
      $emptyMs = '-'
      if ($Ordered) {
        while ($sw.ElapsedMilliseconds -lt 1500 -and (Get-Len $el) -ne 0) { Start-Sleep -Milliseconds 10 }
        $emptyMs = $sw.ElapsedMilliseconds
      }
      [PwProbe]::Type('wxyz')
      $null = [FlaUI.Core.Input.Wait]::UntilInputIsProcessed($null)
      $soon = Get-Len $el
      Start-Sleep -Milliseconds 1500
      $final = Get-Len $el
      Write-Host ('  [{0}{1}] round {2}: {3}; before {4}, SetValue("") returned after {5} ms, length right after it {6}, empty seen at {7} ms, right after the keys {8}, 1.5 s later {9}' -f `
        $label, $(if ($Ordered) { ', ordered' } else { '' }), $i, $focus, $pre, $setMs, $right, $emptyMs, $soon, $final)
      $tally["$final"] = 1 + [int]$tally["$final"]
    } catch { Write-Host ('  [{0}] round {1} failed: {2}' -f $label, $i, (Unwrap $_.Exception).Message) }
  }
  Write-Host ('  [{0}{1}] final lengths: {2}' -f $label, $(if ($Ordered) { ', ordered' } else { '' }), (($tally.GetEnumerator() | Sort-Object Name | ForEach-Object { '{0} x{1}' -f $_.Name, $_.Value }) -join ', '))
}

function With-App([string]$exe, [scriptblock]$body) {
  $automation = [FlaUI.UIA3.UIA3Automation]::new()
  $app = $null
  try {
    $app = [FlaUI.Core.Application]::Launch([Diagnostics.ProcessStartInfo]::new($exe))
    $win = $app.GetMainWindow($automation, [TimeSpan]::FromSeconds(30))
    try { $win.SetForeground() } catch { }
    & $body $automation $win $automation.ConditionFactory
  } catch {
    Write-Host ('  failed: {0}' -f (Unwrap $_.Exception).Message)
  } finally {
    if ($app) { try { $app.Kill() } catch { } }
    $automation.Dispose()
    Start-Sleep -Milliseconds 500
  }
}

function Probe-Exposure([string]$label, [string]$exe) {
  Write-Host "::group::probe: $label"
  With-App $exe {
    param($automation, $win, $cf)
    $user = Find-Field $win $cf 'txtUser' 60000
    $pass = Find-Field $win $cf 'txtPassword' 10000
    if (-not $pass) { Write-Host '  no txtPassword'; return }
    Show-Header $user "$label user"
    Show-Header $pass "$label password"
    Show-Exposure $pass $label '' 'empty'
    $f = Fill-ByKeys $pass $automation 'demo1234'
    Show-Exposure $pass $label 'demo1234' "after 8 keystrokes ($f)"
    $f = Fill-ByKeys $pass $automation 'abc'
    Show-Exposure $pass $label 'abc' "after SetValue('') and 3 keystrokes ($f)"
    $pass.Patterns.Value.Pattern.SetValue('xyz12')
    Start-Sleep -Milliseconds 500
    Show-Exposure $pass $label 'xyz12' 'after SetValue of 5 characters'
    $pass.Patterns.Value.Pattern.SetValue('')
    Start-Sleep -Milliseconds 500
    Show-Exposure $pass $label '' "after SetValue('')"
    if ($label -eq 'WebView2') {
      Test-Ordering $user $automation 'WebView2 user' 12
      Test-Ordering $pass $automation 'WebView2 password' 12
      Test-Ordering $pass $automation 'WebView2 password' 8 -Ordered
    } else {
      Test-Ordering $user $automation "$label user" 4
    }
  }
  Write-Host '::endgroup::'
}

$root = $env:GITHUB_WORKSPACE
$web = "$root\desktop\samples\webview2-demo\bin\Release\net8.0-windows\WebView2Demo.exe"
try {
  Probe-Exposure 'WebView2' $web
  Probe-Exposure 'WPF' "$root\desktop\samples\wpf-demo\bin\Release\net8.0-windows\WpfDemo.exe"
  Probe-Exposure 'WinForms' "$root\desktop\erp-demo\bin\Release\net8.0-windows\ErpDemo.exe"

  # The sample scenario's sequence on a fresh WebView2 start, as the runner does it: user, then password, each with
  # focus, SetValue(""), keystrokes; then what the fields hold.
  Write-Host '::group::probe: WebView2 fresh starts, the runner sequence'
  for ($k = 1; $k -le 5; $k++) {
    With-App $web {
      param($automation, $win, $cf)
      $sw = [Diagnostics.Stopwatch]::StartNew()
      $user = Find-Field $win $cf 'txtUser' 60000
      $pass = Find-Field $win $cf 'txtPassword' 10000
      $treeMs = $sw.ElapsedMilliseconds
      $fu = Set-FieldFocus $user $automation
      $user.Patterns.Value.Pattern.SetValue('')
      [PwProbe]::Type('clerk'); $null = [FlaUI.Core.Input.Wait]::UntilInputIsProcessed($null)
      $uSoon = Get-Len $user
      $fp = Set-FieldFocus $pass $automation
      $pass.Patterns.Value.Pattern.SetValue('')
      [PwProbe]::Type('demo1234'); $null = [FlaUI.Core.Input.Wait]::UntilInputIsProcessed($null)
      $pSoon = Get-Len $pass
      Start-Sleep -Milliseconds 1500
      Write-Host ('  start {0}: tree after {1} ms; user: {2}, length right after the keys {3}, 1.5 s later {4}; password: {5}, length right after the keys {6}, 1.5 s later {7}' -f `
        $k, $treeMs, $fu, $uSoon, (Get-Len $user), $fp, $pSoon, (Get-Len $pass))
    }
  }
  Write-Host '::endgroup::'
} catch {
  Write-Host ('probe failed: {0}' -f (Unwrap $_.Exception).Message)
}
exit 0
