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
#                                                              typed hidden), never from the command line. Only an
#                                                              install with -Unattended whose service RPA Supervisor
#                                                              is registered is switched. Without -KeepInbound it
#                                                              removes the inbound firewall rules, and the RPA
#                                                              Supervisor then listens on 127.0.0.1 only.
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

# ---- enrollment refusals: begin (the same text in scripts\rpa.ps1 and RpaInstall.Machine.ps1; a test compares the
# two) ----
# What to do about a refusal RPA Control gave an enrollment, from what RpaSupervisor.exe enroll said about it
# ("RPA Control at <audience> refused the enrollment as <name>: HTTP <status> <code>."), or nothing for any other
# failure. A refusal uses none of the token's uses.
function Get-RpaEnrollmentAdvice([string]$Said) {
  if ($Said -cnotmatch 'RPA Control at (\S+) refused the enrollment as (\S+): HTTP [0-9]+ ([a-z_]+)\.') { return $null }
  $audience = $Matches[1]
  $name = $Matches[2]
  switch -CaseSensitive ($Matches[3]) {
    'name_taken' { return ("RPA Control has the name {0} already: another machine is enrolled under it, or a revoked machine whose name was not released. If that machine is gone, run control release {0} on RPA Control's side and enroll again; else enroll this machine under another name with -Name." -f $name) }
    'token_invalid' { return "The enrollment token is unknown, expired or used up. Make a new one on RPA Control's side (control token --pool <pool>) and enroll again with it." }
    'proof_invalid' { return ("RPA Control did not take {0} as its own address: it is not one of the host names in RPA_CONTROL_PUBLIC_HOSTS on RPA Control's side. Add it there, or enroll again with -ControlUrl at the address that setting names." -f $audience) }
    'machine_revoked' { return 'RPA Control has revoked the key this machine offered. Enroll again: each enrollment makes a new key.' }
  }
  $null
}
# ---- enrollment refusals: end ----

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
  # What the switch needs, checked before the token is read: an install with -Unattended, whose service RPA Supervisor
  # holds the connection to RPA Control and signs the bot user in for each run. Otherwise nothing is changed and the
  # token is not used.
  $installFile = Join-Path $installDir 'install.json'
  $install = $null
  try { $install = [IO.File]::ReadAllText($installFile) | ConvertFrom-Json } catch { }
  if (-not $install) {
    Write-Output ('RPA is not installed here: {0} cannot be read. Nothing was changed.' -f $installFile)
    exit 1
  }
  if ([string]$install.mode -ne 'unattended') {
    Write-Output 'rpa enroll switches an install with -Unattended (Windows Server 2019 or later): its service RPA Supervisor holds the connection to RPA Control and signs the bot user in for each run. This install has no such service.'
    Write-Output 'First run Install-Rpa.ps1 -Unattended from the package of this version, then rpa enroll again. Nothing was changed.'
    exit 1
  }
  if (-not (Get-Service -Name 'RPA Supervisor' -ErrorAction SilentlyContinue)) {
    Write-Output 'The service RPA Supervisor is not registered here. First run Install-Rpa.ps1 -Unattended from the package of this version, which registers it, then rpa enroll again. Nothing was changed.'
    exit 1
  }

  # The token: the first line piped in, else typed without being shown. A piped line is read as UTF-8, not in the
  # console's code page, which would turn a byte order mark into other characters; a leading byte order mark and white
  # space around it are removed, nothing else.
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
  # What the program says, its error output too, is read here, so that a refusal can be followed by what to do.
  $ErrorActionPreference = 'Continue'
  $said = @($token | & (Join-Path (Join-Path $installDir 'runner') 'RpaSupervisor.exe') @arguments 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  $shown = @()
  foreach ($line in $said) {
    if ($token) { $line = $line.Replace($token, '<hidden>') }
    $shown += $line
  }
  $token = $null
  foreach ($line in $shown) { Write-Output $line }
  if ($code -ne 0) {
    $advice = Get-RpaEnrollmentAdvice ($shown -join ' ')
    if ($advice) { Write-Output $advice }
    exit $code
  }
  if ($KeepInbound) {
    Write-Output 'The inbound firewall rules stay (-KeepInbound): n8n can still connect to this machine directly.'
  } else {
    Remove-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue
    Write-Output 'The inbound firewall rules RPA-Runner-In and RPA-Browser-In are removed: n8n reaches this machine through RPA Control.'
    # From its restart on, the RPA Supervisor listens on 127.0.0.1 only, as on an install made with -ControlUrl. The
    # program has written the connection to install.json: it is read again.
    try {
      $install = [IO.File]::ReadAllText($installFile) | ConvertFrom-Json
      $install | Add-Member -NotePropertyName listenAddresses -NotePropertyValue @('127.0.0.1') -Force
      [IO.File]::WriteAllText($installFile, ($install | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
      Write-Output 'The RPA Supervisor listens on 127.0.0.1 only: nothing on the network reaches this machine.'
    } catch {
      Write-Output ('Warning: {0} could not be changed ({1}), so the RPA Supervisor still listens on the addresses it names.' -f $installFile, $_.Exception.Message)
    }
  }
  # The machine is enrolled by now: a failed restart is a warning, as in the installer.
  try {
    Restart-Service -Name 'RPA Supervisor'
    Write-Output 'The RPA Supervisor was restarted and connects to RPA Control.'
  } catch {
    Write-Output ("Warning: the RPA Supervisor could not be restarted ({0}); it connects to RPA Control when it starts next. Restart it with: Restart-Service 'RPA Supervisor'" -f $_.Exception.Message)
  }
  exit 0
}
Write-Output 'Usage:'
Write-Output '  rpa connection [-ShowTokens] [-Address <name or address>]   the lines and values for the n8n credentials'
Write-Output '  rpa status                                                 the programs, the mode, the sessions and RPA Control'
Write-Output '  rpa policy apply <file>                                    RpaPolicy.exe apply <file>: shows the change and asks'
Write-Output '  rpa enroll -ControlUrl <url> [-Name <name>] [-KeepInbound] enrolls with RPA Control (the token is read from the input)'
exit 1
