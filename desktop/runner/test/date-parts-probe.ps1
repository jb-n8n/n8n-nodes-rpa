# TEMPORARY probe, removed before the change is merged. On the WebView2 sample's <input type="date"> (dtRenewal), with
# FlaUI over UI Automation 3 as the runner reads it, per page language (the WebView2 Runtime's --lang): what the field
# and its parts (Spinner) show (value pattern, range value, legacy IAccessible value, text pattern, names, order) when
# empty, after the whole date is typed from its first part, after each part is typed or set on its own, after the focus
# leaves the field, and with a part emptied. The page's own value is read from the file its Save writes.
$ErrorActionPreference = 'Stop'

$dll = Get-ChildItem -Recurse -LiteralPath (Join-Path $env:GITHUB_WORKSPACE 'desktop') -Filter FlaUI.UIA3.dll |
  Where-Object { $_.FullName -notmatch '\\obj\\' -and (Test-Path (Join-Path $_.DirectoryName 'FlaUI.Core.dll')) -and (Test-Path (Join-Path $_.DirectoryName 'Interop.UIAutomationClient.dll')) } |
  Select-Object -First 1
if (-not $dll) { Write-Host 'probe: no FlaUI build output found'; exit 0 }
foreach ($n in 'Interop.UIAutomationClient.dll', 'FlaUI.Core.dll', 'FlaUI.UIA3.dll') { Add-Type -LiteralPath (Join-Path $dll.DirectoryName $n) }

Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DpProbe
{
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public MOUSEINPUT mi; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);

    static void Send(KEYBDINPUT down, KEYBDINPUT up)
    {
        var inputs = new INPUT[2];
        inputs[0].type = 1; inputs[1].type = 1;
        inputs[0].u.ki = down; inputs[1].u.ki = up;
        if (SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) != 2) throw new InvalidOperationException("SendInput was blocked");
    }

    public static void Type(string s)
    {
        foreach (var c in s) Send(new KEYBDINPUT { wScan = c, dwFlags = 4 }, new KEYBDINPUT { wScan = c, dwFlags = 4 | 2 });
    }

    public static void Key(ushort vk) { Send(new KEYBDINPUT { wVk = vk }, new KEYBDINPUT { wVk = vk, dwFlags = 2 }); }
}
'@

function Unwrap($e) {
  while ($e.InnerException -and $e.GetType().Namespace -like 'System.Management.Automation*') { $e = $e.InnerException }
  $e
}
function Try-Read([scriptblock]$Read) {
  try { $v = & $Read; if ($null -eq $v) { 'null' } else { '"{0}"' -f $v } }
  catch { $e = Unwrap $_.Exception; 'throws {0}' -f $e.GetType().Name }
}
function Get-Rid($e) { try { ($e.Properties.RuntimeId.ValueOrDefault) -join '.' } catch { '' } }
function Find-Id($win, $cf, [string]$id, [int]$ms) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $ms) {
    try { $f = $win.FindFirstDescendant($cf.ByAutomationId($id)); if ($f) { return $f } } catch { }
    Start-Sleep -Milliseconds 200
  }
  $null
}
function Set-FieldFocus($el, $automation) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $id = Get-Rid $el
  try { $el.Focus() } catch { }
  while ($sw.ElapsedMilliseconds -lt 1000) {
    if ($id -and (Get-Rid $automation.FocusedElement()) -eq $id) { return }
    Start-Sleep -Milliseconds 20
  }
  try { $el.Click($false) } catch { }
  Start-Sleep -Milliseconds 300
}
function Get-Parts($field, $cf) { @($field.FindAllChildren($cf.ByControlType([FlaUI.Core.Definitions.ControlType]::Spinner))) }

function Dump($field, $cf, [string]$label) {
  $legacy = if ($field.Patterns.LegacyIAccessible.IsSupported) { Try-Read { $field.Patterns.LegacyIAccessible.Pattern.Value.Value } } else { '-' }
  $text = if ($field.Patterns.Text.IsSupported) { Try-Read { $field.Patterns.Text.Pattern.DocumentRange.GetText(200) } } else { '-' }
  Write-Host ('  [{0}] field: value {1}, legacy {2}, text {3}' -f $label, (Try-Read { $field.Patterns.Value.Pattern.Value.Value }), $legacy, $text)
  $i = 0
  foreach ($p in (Get-Parts $field $cf)) {
    $rv = $p.Patterns.RangeValue
    $range = if ($rv.IsSupported) { 'range {0} in [{1}, {2}]' -f (Try-Read { $rv.Pattern.Value.Value }), (Try-Read { $rv.Pattern.Minimum.Value }), (Try-Read { $rv.Pattern.Maximum.Value }) } else { 'no range' }
    $pl = if ($p.Patterns.LegacyIAccessible.IsSupported) { Try-Read { $p.Patterns.LegacyIAccessible.Pattern.Value.Value } } else { '-' }
    $pt = if ($p.Patterns.Text.IsSupported) { Try-Read { $p.Patterns.Text.Pattern.DocumentRange.GetText(50) } } else { '-' }
    Write-Host ('      part {0}: name "{1}", id "{2}", value {3}, {4}, legacy {5}, text {6}' -f $i, $p.Properties.Name.ValueOrDefault, $p.Properties.AutomationId.ValueOrDefault,
      (Try-Read { $p.Patterns.Value.Pattern.Value.Value }), $range, $pl, $pt)
    $i++
  }
}

# The page's own value of the date: Save writes customer.json into Save to.
function Page-Date($win, $cf, [string]$dir) {
  try {
    Remove-Item -LiteralPath (Join-Path $dir 'customer.json') -ErrorAction SilentlyContinue
    $out = Find-Id $win $cf 'txtOutDir' 3000
    $out.Patterns.Value.Pattern.SetValue($dir)
    Start-Sleep -Milliseconds 300
    (Find-Id $win $cf 'btnSave' 3000).Patterns.Invoke.Pattern.Invoke()
    $f = Join-Path $dir 'customer.json'
    for ($i = 0; $i -lt 30 -and -not (Test-Path $f); $i++) { Start-Sleep -Milliseconds 100 }
    if (-not (Test-Path $f)) { return 'no file' }
    $j = Get-Content -Raw $f | ConvertFrom-Json
    if ($null -eq $j.renewal) { 'null' } else { '"{0}"' -f $j.renewal }
  } catch { 'failed: {0}' -f (Unwrap $_.Exception).Message }
}

function Probe-Lang([string]$lang) {
  Write-Host "::group::probe: page language $(if ($lang) { $lang } else { '(default)' })"
  Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  $automation = [FlaUI.UIA3.UIA3Automation]::new()
  $cf = $automation.ConditionFactory
  $app = $null
  $dir = Join-Path $env:RUNNER_TEMP ('date-probe-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force $dir | Out-Null
  try {
    $psi = [Diagnostics.ProcessStartInfo]::new("$env:GITHUB_WORKSPACE\desktop\samples\webview2-demo\bin\Release\net8.0-windows\WebView2Demo.exe")
    $psi.UseShellExecute = $false
    if ($lang) { $psi.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = "--lang=$lang" }
    $app = [FlaUI.Core.Application]::Launch($psi)
    $win = $app.GetMainWindow($automation, [TimeSpan]::FromSeconds(30))
    try { $win.SetForeground() } catch { }
    $user = Find-Id $win $cf 'txtUser' 60000
    if (-not $user) { Write-Host '  no sign-in page'; return }
    $user.Patterns.Value.Pattern.SetValue('clerk')
    (Find-Id $win $cf 'txtPassword' 5000).Patterns.Value.Pattern.SetValue('demo1234')
    Start-Sleep -Milliseconds 300
    (Find-Id $win $cf 'btnSignIn' 5000).Patterns.Invoke.Pattern.Invoke()
    $field = Find-Id $win $cf 'dtRenewal' 20000
    if (-not $field) { Write-Host '  no date field after sign-in'; return }
    Start-Sleep -Milliseconds 500
    Dump $field $cf 'empty'
    Write-Host ('  [empty] page: {0}' -f (Page-Date $win $cf $dir))

    # The whole date typed from the first part, as the runner's fill does (US order of digits).
    $parts = Get-Parts $field $cf
    Set-FieldFocus $parts[0] $automation
    [DpProbe]::Type('03152026')
    Start-Sleep -Milliseconds 800
    Dump $field $cf 'whole 03152026 typed from the first part'
    Write-Host ('  [whole] page: {0}' -f (Page-Date $win $cf $dir))

    # Each part typed on its own, the value for its kind told by its range maximum.
    foreach ($p in (Get-Parts $field $cf)) {
      $max = $(try { $p.Patterns.RangeValue.Pattern.Maximum.Value } catch { -1 })
      $digits = if ($max -eq 12) { '04' } elseif ($max -eq 31) { '20' } else { '2027' }
      Set-FieldFocus $p $automation
      [DpProbe]::Type($digits)
      Start-Sleep -Milliseconds 300
    }
    foreach ($ms in 0, 1000, 3000) {
      if ($ms) { Start-Sleep -Milliseconds $ms }
      Dump $field $cf "parts typed (04, 20, 2027 by range maximum), focus in the field, +$ms ms"
    }
    $name = Find-Id $win $cf 'txtName' 3000
    Set-FieldFocus $name $automation
    Start-Sleep -Milliseconds 800
    Dump $field $cf 'parts typed, focus moved to another field'
    Write-Host ('  [parts typed] page: {0}' -f (Page-Date $win $cf $dir))
    Start-Sleep -Milliseconds 800
    Dump $field $cf 'parts typed, after Save'

    # Each part set through UI Automation (the runner's part fill tries this first).
    foreach ($p in (Get-Parts $field $cf)) {
      $max = $(try { $p.Patterns.RangeValue.Pattern.Maximum.Value } catch { -1 })
      $v = if ($max -eq 12) { '5' } elseif ($max -eq 31) { '21' } else { '2028' }
      try { $p.Patterns.Value.Pattern.SetValue($v) } catch { Write-Host ('  part SetValue failed: {0}' -f (Unwrap $_.Exception).GetType().Name) }
      Start-Sleep -Milliseconds 300
    }
    Start-Sleep -Milliseconds 800
    Dump $field $cf 'parts set through the value pattern (5, 21, 2028)'
    Write-Host ('  [parts set] page: {0}' -f (Page-Date $win $cf $dir))
    Start-Sleep -Milliseconds 800
    Dump $field $cf 'parts set, after Save'

    # One part emptied with Backspace.
    $day = Get-Parts $field $cf | Where-Object { $(try { $_.Patterns.RangeValue.Pattern.Maximum.Value } catch { -1 }) -eq 31 } | Select-Object -First 1
    if ($day) {
      Set-FieldFocus $day $automation
      [DpProbe]::Key(0x08); [DpProbe]::Key(0x08)
      Start-Sleep -Milliseconds 800
      Dump $field $cf 'day part emptied with Backspace'
      Write-Host ('  [day emptied] page: {0}' -f (Page-Date $win $cf $dir))
    }
  } catch {
    Write-Host ('  failed: {0}' -f (Unwrap $_.Exception).Message)
  } finally {
    if ($app) { try { $app.Kill() } catch { } }
    $automation.Dispose()
    Write-Host '::endgroup::'
  }
}

try {
  Write-Host ('probe: culture {0}, UI culture {1}' -f (Get-Culture).Name, (Get-UICulture).Name)
  foreach ($lang in '', 'de-DE', 'ja-JP', 'en-GB') { Probe-Lang $lang }
} catch {
  Write-Host ('probe failed: {0}' -f (Unwrap $_.Exception).Message)
}
Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
exit 0
