# What rpa.cmd in the install folder runs, with the arguments as they were typed:
#
#   rpa connection [-ShowTokens] [-Address <name or address>]   Show-RpaConnection.ps1: the connection lines and the
#                                                              values for the n8n credentials
#   rpa status                                                 Show-RpaConnection.ps1 -Status: the programs, the mode,
#                                                              the sessions, the supervisor and RPA Control, nothing
#                                                              for n8n
#   rpa policy apply <file>                                    runner\RpaPolicy.exe apply <file>: it shows the change
#                                                              and asks before it applies it
#   rpa enroll -ControlUrl <url> [-Name <name>] [-KeepInbound] runner\RpaSupervisor.exe enroll: enrolls this machine
#                                                              with RPA Control and switches it to dial out; the
#                                                              enrollment token is read from the input (piped, or
#                                                              typed hidden), never from the command line. Without
#                                                              -KeepInbound it removes the inbound firewall rules.
#
# The programs are found beside this script, in the install folder, which only administrators can change. Each
# argument is handed on as one argument; none is read as a command.
param(
  [Parameter(Position = 0)][string]$Command,
  [Parameter(Position = 1)][string]$Action,
  [Parameter(Position = 2)][string]$File,
  [switch]$ShowTokens,
  [string]$Address,
  [string]$ControlUrl,
  [string]$Name,
  [switch]$KeepInbound
)
$ErrorActionPreference = 'Stop'

# A path the person typed, as a full path: a relative one is resolved against PowerShell's current location (not the
# process's folder, which .NET uses and which is not where the person is), as the file system would read what was
# typed. Nothing is read as a pattern and no link is followed, so it is the path that was typed, in full. A place that
# is not the file system (Env:, HKLM:) is refused.
function Get-RpaTypedPath([string]$Path) {
  $provider = $null
  $drive = $null
  $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path, [ref]$provider, [ref]$drive)
  if ($provider.Name -ne 'FileSystem') { throw ('{0} is not a path in the file system.' -f $Path) }
  $full
}

$installDir = Split-Path -Parent $PSScriptRoot
$show = Join-Path $PSScriptRoot 'Show-RpaConnection.ps1'
$given = @{}
if ($ShowTokens) { $given.ShowTokens = $true }
if ($Address) { $given.Address = $Address }
$enrollGiven = [bool]($ControlUrl -or $Name -or $KeepInbound)

if ($Command -eq 'connection' -and -not $Action -and -not $File -and -not $enrollGiven) {
  & $show @given
  exit $LASTEXITCODE
}
if ($Command -eq 'status' -and -not $Action -and -not $File -and $given.Count -eq 0 -and -not $enrollGiven) {
  & $show -Status
  exit $LASTEXITCODE
}
if ($Command -eq 'policy' -and $Action -eq 'apply' -and $File -and $given.Count -eq 0 -and -not $enrollGiven) {
  # The tool is started as a program of its own, which reads a relative path against another folder: give it the full
  # path.
  try { $full = Get-RpaTypedPath $File } catch { Write-Output $_.Exception.Message; exit 1 }
  & (Join-Path (Join-Path $installDir 'runner') 'RpaPolicy.exe') apply $full
  exit $LASTEXITCODE
}
if ($Command -eq 'enroll' -and -not $Action -and -not $File -and $given.Count -eq 0 -and $ControlUrl) {
  # The token: the first line piped in, else typed without being shown. A piped line is read as UTF-8 (a byte order
  # mark of UTF-8 or UTF-16 says otherwise and is dropped), not in the console's code page, which would turn a byte
  # order mark into other characters; a leading byte order mark and white space around it are removed, nothing else.
  # It goes to the program on its input only, as UTF-8 without a byte order mark.
  if ([Console]::IsInputRedirected) {
    $reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding $false), $true)
    try { $token = $reader.ReadLine() } finally { $reader.Dispose() }
    if ($null -eq $token) { $token = '' }
    if ($token.Length -gt 0 -and $token[0] -eq [char]0xFEFF) { $token = $token.Substring(1) }
    $token = $token.Trim()
  } else {
    $secure = Read-Host -AsSecureString 'Enrollment token from RPA Control'
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  }
  $arguments = @('enroll', '--url', $ControlUrl)
  if ($Name) { $arguments += @('--name', $Name) }
  $OutputEncoding = New-Object Text.UTF8Encoding $false
  $token | & (Join-Path (Join-Path $installDir 'runner') 'RpaSupervisor.exe') @arguments
  $code = $LASTEXITCODE
  $token = $null
  if ($code -ne 0) { exit $code }
  if ($KeepInbound) {
    Write-Output 'The inbound firewall rules stay (-KeepInbound): n8n can still connect to this machine directly.'
  } else {
    Remove-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue
    Write-Output 'The inbound firewall rules RPA-Runner-In and RPA-Browser-In are removed: n8n reaches this machine through RPA Control.'
  }
  $service = Get-Service -Name 'RPA Supervisor' -ErrorAction SilentlyContinue
  if ($service) {
    Restart-Service -Name 'RPA Supervisor'
    Write-Output 'The RPA Supervisor was restarted and connects to RPA Control.'
  } else {
    Write-Output 'The RPA Supervisor service is not registered here: run Install-Rpa.ps1 -Unattended to register it, and it connects to RPA Control.'
  }
  exit 0
}
Write-Output 'Usage:'
Write-Output '  rpa connection [-ShowTokens] [-Address <name or address>]   the lines and values for the n8n credentials'
Write-Output '  rpa status                                                 the programs, the mode, the sessions and RPA Control'
Write-Output '  rpa policy apply <file>                                    RpaPolicy.exe apply <file>: shows the change and asks'
Write-Output '  rpa enroll -ControlUrl <url> [-Name <name>] [-KeepInbound] enrolls with RPA Control (the token is read from the input)'
exit 1
