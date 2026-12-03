# While the Remote Desktop service (TermService) listens on its port, no other process may listen there on the address
# the RPA Supervisor connects to. The supervisor's sign-in relies on it: it checks that every listener on port 3389 is
# the service's (RemoteDesktopService), then connects to 127.0.0.2:3389 without checking the server's identity, so
# nothing else must be able to start listening there between that check and the connection.
#
# The test turns Remote Desktop on if it is off, makes a new standard user (its password is made here and printed
# nowhere), and as that user tries to listen on the port at 127.0.0.2, at 127.0.0.1, on every IPv4 address (with and
# without SO_REUSEADDR) and at 127.0.0.2 through a dual-stack IPv6 socket. Each must be refused, while the same user
# may listen at 127.0.0.2 on a port of its own choosing. It puts back what it changed.
# Runs as an administrator, on the windows job (.github/workflows/desktop.yml).
param(
  [string]$Role = 'test',
  [string]$Out = ''
)
$ErrorActionPreference = 'Stop'
$Port = 3389

function Unwrap($e) { while ($e.InnerException) { $e = $e.InnerException }; $e }

# One line per attempt: "<label>|listened" or "<label>|refused <socket error>".
function TryListen([string]$label, [string]$ip, [int]$port, [switch]$Reuse, [switch]$Dual) {
  $addr = [Net.IPAddress]::Parse($ip)
  $s = New-Object Net.Sockets.Socket($addr.AddressFamily, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Tcp)
  try {
    if ($Dual) { $s.DualMode = $true }
    if ($Reuse) { $s.SetSocketOption([Net.Sockets.SocketOptionLevel]::Socket, [Net.Sockets.SocketOptionName]::ReuseAddress, $true) }
    $s.Bind((New-Object Net.IPEndPoint($addr, $port)))
    $s.Listen(1)
    "$label|listened"
  } catch {
    $e = Unwrap $_.Exception
    if ($e -is [Net.Sockets.SocketException]) { "$label|refused $($e.SocketErrorCode)" } else { "$label|error $($e.GetType().Name)" }
  } finally {
    $s.Close()
  }
}

if ($Role -eq 'listen') {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $lines = @("identity|$($id.Name) administrators=$(@($id.Groups | ForEach-Object Value) -contains 'S-1-5-32-544')")
  $lines += TryListen '127.0.0.2' '127.0.0.2' $Port
  $lines += TryListen '127.0.0.1' '127.0.0.1' $Port
  $lines += TryListen '0.0.0.0' '0.0.0.0' $Port
  $lines += TryListen '0.0.0.0 with SO_REUSEADDR' '0.0.0.0' $Port -Reuse
  $lines += TryListen '127.0.0.2 through a dual-stack socket' '::ffff:127.0.0.2' $Port -Dual
  $lines += TryListen '127.0.0.2 on a port of its own' '127.0.0.2' 0
  Set-Content -LiteralPath $Out -Value $lines -Encoding UTF8
  exit 0
}

function Assert($cond, $text) { if (-not $cond) { throw "FAILED: $text" }; Write-Host "ok: $text" }

function ServiceListens {
  $svc = (Get-CimInstance Win32_Service -Filter "Name='TermService'").ProcessId
  $svc -and @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Where-Object OwningProcess -eq $svc).Count -gt 0
}

$terminal = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
$foundDeny = (Get-ItemProperty -LiteralPath $terminal).fDenyTSConnections
$foundStatus = (Get-Service TermService).Status
$dir = Join-Path $env:SystemDrive "rpa-port-test-$PID"
$user = "rpa-port-$PID"
try {
  Set-ItemProperty -LiteralPath $terminal -Name fDenyTSConnections -Value 0
  if ((Get-Service TermService).Status -ne 'Running') { Start-Service TermService }
  $listens = $false
  for ($i = 0; $i -lt 90 -and -not $listens; $i++) { $listens = ServiceListens; if (-not $listens) { Start-Sleep -Milliseconds 500 } }
  Assert $listens "the Remote Desktop service listens on port $Port"
  $svc = (Get-CimInstance Win32_Service -Filter "Name='TermService'").ProcessId
  $others = @(Get-NetTCPConnection -State Listen -LocalPort $Port | Where-Object OwningProcess -ne $svc)
  Assert ($others.Count -eq 0) "only the Remote Desktop service listens on port $Port"

  New-Item -ItemType Directory -Path $dir | Out-Null
  icacls $dir /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
  Copy-Item -LiteralPath $PSCommandPath -Destination "$dir\test.ps1"
  $out = "$dir\out.txt"
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secure = ConvertTo-SecureString ('Aa1!' + [Convert]::ToBase64String($bytes)) -AsPlainText -Force
  New-LocalUser -Name $user -Password $secure -PasswordNeverExpires -AccountNeverExpires | Out-Null
  $cred = New-Object Management.Automation.PSCredential(".\$user", $secure)
  $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "$dir\test.ps1", '-Role', 'listen', '-Out', $out)
  $p = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList $argv -Credential $cred -WorkingDirectory $dir -WindowStyle Hidden -PassThru
  if (-not $p.WaitForExit(60000)) { $p.Kill(); throw 'FAILED: the standard user''s attempts did not end in 60 s' }
  $said = @{}
  Get-Content -LiteralPath $out | ForEach-Object { $k, $v = $_ -split '\|', 2; $said[$k] = $v; Write-Host "  $_" }

  Assert ($said['identity'] -like "*\$user administrators=False") "the attempts ran as the new standard user $user, without the Administrators group"
  foreach ($label in '127.0.0.2', '127.0.0.1', '0.0.0.0', '0.0.0.0 with SO_REUSEADDR', '127.0.0.2 through a dual-stack socket') {
    Assert ($said[$label] -like 'refused *') "a standard user may not listen on port $Port at $label while the Remote Desktop service does ($($said[$label]))"
  }
  Assert ($said['127.0.0.2 on a port of its own'] -eq 'listened') 'the same user may listen at 127.0.0.2 on a port of its own: the refusals come from the Remote Desktop port'
} finally {
  Remove-LocalUser -Name $user -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath "$dir\test.ps1", "$dir\out.txt" -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $dir -ErrorAction SilentlyContinue
  Set-ItemProperty -LiteralPath $terminal -Name fDenyTSConnections -Value $foundDeny
  if ($foundStatus -ne 'Running' -and (Get-Service TermService).Status -eq 'Running') { Stop-Service TermService -Force }
}
