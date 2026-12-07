# The MSI as a management tool pushes it, on a clean windows-latest runner of the desktop workflow (job msi; PowerShell 7,
# as an administrator), against RPA Control from this checkout (CiControl.ps1: PostgreSQL, the service, a TLS front with
# a test CA in the machine's trusted roots), reached through a forward proxy that asks for a user name and password,
# with the test CA pinned: every install gives PROXY, PROXY_CREDENTIAL_FILE and CONTROL_CA. The MSI takes every secret
# from a file (ENROLLMENT_TOKEN_FILE, PROXY_CREDENTIAL_FILE, BOTPASSWORD_FILE), in -Work, a folder only administrators
# can change. Every msiexec runs with /qn and a verbose log (/l*v):
#
#   1. A first install with a made-up token, which RPA Control refuses at the installer's last step: msiexec ends with
#      1603, nothing is registered, and nothing the run made is left (the programs, the package, the data directory,
#      the service, the tasks, the machine key the refused enrollment made); the existing bot user stays.
#   1t. A secret given as a property (ENROLLMENT_TOKEN, PROXYUSER and PROXYPASSWORD, BOTPASSWORD, each beside its file),
#      and files that cannot be used: for ENROLLMENT_TOKEN_FILE a file that is not there, an empty one, one over 4096
#      bytes, one with two lines and one in a folder every user may change; for PROXY_CREDENTIAL_FILE a path that is not
#      a full one, a file of one line, one over 4096 bytes and one in that folder; for BOTPASSWORD_FILE a network path,
#      an empty file, one with two lines and one in that folder. Each ends with 1603 before the installer runs, its MSI
#      log names the property and why, and nothing is changed.
#   2. The same command with a good token, given in a file (ENROLLMENT_TOKEN_FILE), as windows-fleet.md leads with: 0
#      (or 3010), the MSI read the three files and left them, the machine enrolled, active and online, unattended, no
#      inbound firewall rule, nothing listening but on the loopback; connection.json holds the proxy, its protected
#      credential and the pinned CA, and the proxy carried the connections. The files are then removed, as the page
#      says, and 2b and 3 give the same command: an upgrade needs no token, no proxy credentials and no password.
#   2a. A repair (msiexec /fa) with another BOTUSER, SIGNINMODE=autosignin and WITHBROWSER=1: the installer does not
#      run, and the bot user, the sign-in mode and the install stay as they were.
#   2b. A failed upgrade: the newer build (-NextMsi) with SIGNINMODE=bogus, which the installer refuses. msiexec ends
#      with 1603, Windows Installer puts the earlier product back, and the install keeps its enrollment, data and
#      service: the same machine online.
#   3. A newer build of the MSI (-NextMsi, the same package with a higher MSI version) with the same command: an upgrade,
#      one product registered, the same machine id, online again; the token, used up by step 2, is not needed.
#   4. msiexec /x: the service, the tasks, the firewall rules and the program files are gone; the data directory (with
#      connection.json) and the bot user stay, and the MSI log says so.
#   4a. As docs/install/windows-fleet.md (section 9) says to install again under the same name: control release, then
#      the install line again with a new token. For the existing user with BOTPASSWORD_FILE (the line a domain user
#      needs): 0, enrolled and online. Then msiexec /x again.
#   4b. The same line without BOTPASSWORD_FILE, as for a bot user the install made (whose password nobody knows; the
#      installer cannot tell the two apart): 1603. Its RPA: line names BOTPASSWORD_FILE, and the data directory, the user
#      and the machine keys the uninstall kept are as they were.
#   4c. The way out that line and the page give: a new password for that user, its runner certificate removed, and the
#      same line with BOTPASSWORD_FILE and the token of 4b, which the stop did not use: 0, enrolled and online. Then /x.
#   4d. What windows-fleet.md (section 9) gives to remove the data too after msiexec /x: Uninstall-Rpa.ps1 -RemoveData
#      from rpa-windows-x64.zip of the same build (-Zip), unpacked in a folder only administrators can change. Exit 0,
#      the data directory gone; the bot user stays.
#   1p. A PAC file's address with a key in its query (PROXY), which the reach check cannot fetch: msiexec ends with 1603
#      and nothing is changed; the key went to RpaSupervisor.exe check on its input only.
#   1c. CONTROL_CA naming a copy of the CA in a folder every user may change: msiexec ends with 1603, the MSI log says
#      who can change the file and where to put it, and nothing is changed.
#   5. Neither the enrollment token, the bot user's password nor the proxy's password is in any MSI log, install.log,
#      the supervisor's log, the registry Windows Installer keeps for the product, or the command line of any process
#      started during the test (process creation auditing with command lines is turned on for this), msiexec.exe's
#      included, since the MSI takes them from files; no MSI log holds the proxy's address or user name, and no command
#      line the user name. Only the made-up values case 1t gives as properties, and the proxy's address and the PAC
#      file's key (PROXY), are on msiexec.exe's command line, and on no other.
#   6. With PowerShell's module logging (every module), script block logging and transcription on from the start, by
#      the policy keys of Windows PowerShell and of PowerShell 7 (CiPowerShellLogging.ps1), none of the values above,
#      nor the PAC file's key, is in the event logs Microsoft-Windows-PowerShell/Operational, PowerShellCore/Operational
#      and Windows PowerShell, in a transcript, or on a command line but msiexec.exe's.
#
# Each case runs, so that one run shows every failure: a failed check ends its case only. A case that needs an earlier one
# (2a, 2b, 3 and 4 need the install of 2) is skipped when that one did not pass, by name and with the reason, and counts as
# failed. The end of the log lists every case; exit code 0 when every case passed, else 1. A failed setup throws.
param(
  [Parameter(Mandatory)][string]$Msi,
  [Parameter(Mandatory)][string]$NextMsi,
  [Parameter(Mandatory)][string]$Zip,
  [Parameter(Mandatory)][string]$Out,
  [Parameter(Mandatory)][string]$Work,
  [string]$Workspace = $env:GITHUB_WORKSPACE,
  [string]$User = 'rpa-ci-msi',
  [string]$Name = 'ci-msi',
  [string]$Pool = 'fleet'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'CiControl.ps1')
. (Join-Path $PSScriptRoot 'CiPowerShellLogging.ps1')

$install = Join-Path $env:ProgramFiles 'RPA Runner'
$packageDir = Join-Path $env:ProgramFiles 'RPA package\msi'
$data = Join-Path $env:ProgramData 'RPA Runner'
$msiexec = Join-Path $env:SystemRoot 'System32\msiexec.exe'
$Msi = (Resolve-Path -LiteralPath $Msi).Path
$NextMsi = (Resolve-Path -LiteralPath $NextMsi).Path
$Zip = (Resolve-Path -LiteralPath $Zip).Path

# The products Windows Installer lists in Programs and Features under the MSI's name.
function Get-RpaProducts {
  @(Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall' | ForEach-Object { Get-ItemProperty -LiteralPath $_.PSPath } |
      Where-Object { [string]$_.DisplayName -like 'RPA Runner *' -and $_.PSChildName -match '^\{[0-9A-F-]{36}\}$' })
}
# Runs msiexec with -Arguments and a verbose log to -Log; returns its exit code.
function Invoke-Msiexec([string]$Arguments, [string]$Log) {
  $started = Get-Date
  $process = Start-Process -FilePath $msiexec -ArgumentList "$Arguments /qn /norestart /l*v `"$Log`"" -Wait -PassThru
  Write-Host ("  msiexec ended with {0} after {1:n0} s" -f $process.ExitCode, ((Get-Date) - $started).TotalSeconds)
  # What the installer and the uninstaller said, as the MSI log keeps it.
  Get-Content -LiteralPath $Log -ErrorAction SilentlyContinue | Where-Object { $_ -match 'RPA: ' } | ForEach-Object { Write-Host "  msi | $_" }
  $process.ExitCode
}
# Whether the file at -Path holds one of -Secrets, as ASCII or UTF-8 text or as UTF-16 text at either byte offset.
function Test-Holds([string]$Path, [string[]]$Secrets) {
  if (-not (Test-Path -LiteralPath $Path)) { return $false }
  $bytes = [IO.File]::ReadAllBytes($Path)
  $texts = @([Text.Encoding]::Latin1.GetString($bytes), [Text.Encoding]::Unicode.GetString($bytes))
  if ($bytes.Length -gt 1) { $texts += [Text.Encoding]::Unicode.GetString($bytes, 1, $bytes.Length - 1) }
  foreach ($text in $texts) { foreach ($secret in $Secrets) { if ($text.Contains($secret)) { return $true } } }
  $false
}
# Nothing listens on the runner's or the browser's port, or 10000 above them, but on the loopback, and the RPA
# Supervisor listens on nothing at all: no TCP listener and no UDP endpoint of its process.
function Assert-NothingListens([string]$when) {
  $listening = @(Get-NetTCPConnection -State Listen -LocalPort 8765, 18765, 3000, 13000 -ErrorAction SilentlyContinue)
  $listening | ForEach-Object { Write-Host "  listening: $($_.LocalAddress):$($_.LocalPort) (process $($_.OwningProcess))" }
  Assert (@($listening | Where-Object { '127.0.0.1', '::1' -notcontains $_.LocalAddress }).Count -eq 0) "nothing listens on port 8765, 18765, 3000 or 13000 but on the loopback ($when)"
  $supervisor = [int](Get-CimInstance Win32_Service -Filter "Name = 'RPA Supervisor'").ProcessId
  Assert ($supervisor -gt 0) "the RPA Supervisor runs ($when)"
  $own = @(Get-NetTCPConnection -State Listen -OwningProcess $supervisor -ErrorAction SilentlyContinue) + @(Get-NetUDPEndpoint -OwningProcess $supervisor -ErrorAction SilentlyContinue)
  $own | ForEach-Object { Write-Host "  the RPA Supervisor's: $($_.LocalAddress):$($_.LocalPort)" }
  Assert ($own.Count -eq 0) "the RPA Supervisor listens on nothing ($when)"
}
# Each case's outcome, in the order they ran: passed, failed (its first failed check) or skipped.
$cases = [Collections.Generic.List[pscustomobject]]::new()
function Test-CasePassed([string]$Id) { @($cases | Where-Object { $_.Id -eq $Id -and $_.Outcome -eq 'passed' }).Count -eq 1 }
# Whether case -Id runs: it does when every case in -Needs passed; else it is recorded as skipped, with the reason.
function Start-Case([string]$Id, [string]$Title, [string[]]$Needs = @()) {
  $missing = @($Needs | Where-Object { -not (Test-CasePassed $_) })
  if ($missing.Count -gt 0) {
    $outcome = 'skipped: it needs case {0}, which did not pass' -f ($missing -join ', ')
    $cases.Add([pscustomobject]@{ Id = $Id; Title = $Title; Outcome = $outcome })
    Write-Host "::error::case $Id ($Title) $outcome"
    return $false
  }
  Write-Host "---- case $Id. $Title"
  $true
}
# Records case -Id as passed, or as failed with -Failure (the error that ended it).
function Complete-Case([string]$Id, [string]$Title, [Management.Automation.ErrorRecord]$Failure) {
  $outcome = if ($Failure) { 'failed: {0}' -f $Failure.Exception.Message } else { 'passed' }
  $cases.Add([pscustomobject]@{ Id = $Id; Title = $Title; Outcome = $outcome })
  if ($Failure) { Write-Host "::error::case $Id ($Title) $outcome" }
}

New-Item -ItemType Directory -Force $Work, $Out | Out-Null
# The files handed to the installer (the CA, the token, the proxy's credentials) are taken only from a folder that only
# administrators can change: -Work is one (Get-RpaFilePlaceProblem).
& (Join-Path $env:SystemRoot 'System32\icacls.exe') $Work /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE) { throw "icacls could not make $Work a folder only administrators can change" }
$control = New-CiControl '127.0.0.1:8443'
$auditStart = Get-Date
try {
  Start-CiControl $control $Work $Out $Workspace
  # The proxy in front of RPA Control, and the test CA to pin (CiControl.ps1). The proxy's password is a secret.
  $proxyAddress = '127.0.0.1:18128'
  $proxyPassword = Start-CiProxy $control $Work $Out $Workspace $proxyAddress
  $ca = Join-Path $Work 'ca.cer'
  function Get-Tunnels { @(Get-Content -LiteralPath (Join-Path $Out 'forward-proxy.log') -ErrorAction SilentlyContinue | Where-Object { $_ -eq "CONNECT $($control.Public): tunnel" }).Count }

  # Process creation events with their command lines, for check 5 (the subcategory by its GUID: names are localized).
  & (Join-Path $env:SystemRoot 'System32\auditpol.exe') /set /subcategory:'{0CCE922B-69AE-11D9-BED3-505054503030}' /success:enable | Out-Null
  Assert ($LASTEXITCODE -eq 0) 'process creation auditing is on'
  $audit = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit'
  New-Item -Path $audit -Force | Out-Null
  New-ItemProperty -Path $audit -Name ProcessCreationIncludeCmdLine_Enabled -Value 1 -PropertyType DWord -Force | Out-Null
  $auditStart = Get-Date
  # PowerShell's logging as a company's group policy turns it on, for case 6; this script's own process, which holds the
  # values in its commands, is left out of what case 6 reads.
  $logging = Join-Path $Work 'powershell-logging'
  Enable-CiPowerShellLogging $logging

  # The bot user: an existing standard user, whose password the MSI gets in BOTPASSWORD_FILE.
  $bytes = [byte[]]::new(24); [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $password = 'Aa1-' + [Convert]::ToBase64String($bytes)
  Write-Host "::add-mask::$password"
  $secure = ConvertTo-SecureString -String $password -AsPlainText -Force
  New-LocalUser -Name $User -Password $secure -PasswordNeverExpires -AccountNeverExpires | Out-Null
  Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $User
  $secrets = @($password, $proxyPassword)
  # What only an MSI log could show, besides the secrets: the hidden proxy's address and user name.
  $hiddenRoute = @("http://$proxyAddress", 'rpa-ci-proxy')
  # A PAC file's address with a key in its query (case 1p): a made-up key, at a port where nothing listens.
  $pacKey = 'rpa-ci-pac-key-' + [guid]::NewGuid().ToString('N')
  $pacProxy = "http://127.0.0.1:9/proxy.pac?key=$pacKey"

  # The command every install gives, and the MSI log of each case (read again by case 5).
  $madeUp = 'rpa_et_' + ('A' * 43)
  Add-CiPlantedValue $logging 'the made-up enrollment token (in a file, and in case 1t as a property)' $madeUp
  Add-CiPlantedValue $logging 'the bot user''s password (BOTPASSWORD_FILE)' $password
  Add-CiPlantedValue $logging 'the proxy''s password (PROXY_CREDENTIAL_FILE)' $proxyPassword
  Add-CiPlantedValue $logging 'the proxy''s user name (PROXY_CREDENTIAL_FILE)' 'rpa-ci-proxy'
  Add-CiPlantedValue $logging 'the proxy''s address (PROXY)' "http://$proxyAddress"
  Add-CiPlantedValue $logging 'the key in a PAC file''s address (PROXY)' $pacKey
  # The files the MSI reads the secrets from, each written by a method call, not a command that PowerShell's logging
  # records: the made-up token (cases 1, 1p, 1c and 1t), the proxy's user name and password, and the bot user's
  # password. The page says to remove them after the install: case 2 does, and 4a, 4b and 4c write them again.
  $madeUpFile = Join-Path $Work 'made-up-token.txt'
  [IO.File]::WriteAllText($madeUpFile, $madeUp)
  $proxyFile = Join-Path $Work 'msi-proxy-credential.txt'
  [IO.File]::WriteAllText($proxyFile, "rpa-ci-proxy`r`n$proxyPassword`r`n")
  $botFile = Join-Path $Work 'msi-bot-password.txt'
  [IO.File]::WriteAllText($botFile, $password + "`r`n")
  $common = "CONTROL_URL=$($control.ControlUrl) MACHINENAME=$Name BOTUSER=$User BOTPASSWORD_FILE=`"$botFile`" CONTROL_CA=`"$ca`" PROXY=http://$proxyAddress PROXY_CREDENTIAL_FILE=`"$proxyFile`""
  $log1 = Join-Path $Out 'msi-1-refused.log'
  $logPac = Join-Path $Out 'msi-1p-pac-refused.log'
  $logOpenCa = Join-Path $Out 'msi-1c-ca-refused.log'
  $log2 = Join-Path $Out 'msi-2-install.log'
  # The token file of case 2, removed after that install with the other two; 2b and 3 name them again. The logs of
  # case 1t.
  $tokenFile = Join-Path $Work 'enrollment-token.txt'
  $fileLogs = [Collections.Generic.List[string]]::new()
  $logRepair = Join-Path $Out 'msi-2a-repair.log'
  $logFailed = Join-Path $Out 'msi-2b-failed-upgrade.log'
  $log3 = Join-Path $Out 'msi-3-upgrade.log'
  $log4 = Join-Path $Out 'msi-4-uninstall.log'
  $log4a = Join-Path $Out 'msi-4a-reinstall.log'
  $log4aRemove = Join-Path $Out 'msi-4a-uninstall.log'
  $log4b = Join-Path $Out 'msi-4b-refused.log'
  $log4c = Join-Path $Out 'msi-4c-reinstall.log'
  $log4cRemove = Join-Path $Out 'msi-4c-uninstall.log'

  # ---- 1. A made-up token (the token's form, not a secret): RPA Control refuses it at the last step.
  $title = 'a first install RPA Control refuses leaves nothing'
  if (Start-Case '1' $title) {
    try {
      # The machine keys of the Windows key store (CNG, machine scope): one file each. The key the enrollment makes is
      # for SYSTEM alone, so this account cannot open it to see whether it is there, but it sees its file.
      $keyStore = Join-Path $env:ProgramData 'Microsoft\Crypto\Keys'
      $keysBefore = @(Get-ChildItem -LiteralPath $keyStore -Force -File -ErrorAction Stop | ForEach-Object { $_.Name })
      $code = Invoke-Msiexec "/i `"$Msi`" $common ENROLLMENT_TOKEN_FILE=`"$madeUpFile`"" $log1
      $said = [IO.File]::ReadAllText($log1)
      Assert ($code -eq 1603) "an install with a made-up token fails with 1603 (it was $code)"
      Assert ($said -match 'token_invalid\. The enrollment token is unknown, expired or used up\.') 'the MSI log says RPA Control refused the token'
      Assert ($said -match ('RPA: From the MSI: CONTROL_URL https://127\.0\.0\.1:8443, MACHINENAME ci-msi, BOTUSER rpa-ci-msi, SIGNINMODE not given, WITHBROWSER not given, CONTROL_CA {0}, RpaEnrollmentToken given, PROXY given, RpaProxyUser given, RpaProxyPassword given, RpaBotPassword given\.' -f [regex]::Escape($ca))) 'Install-Rpa.ps1 -FromMsi got every property, the secrets from the three files (the MSI log says which, without the hidden ones)'
      Assert ((Get-Tunnels) -ge 1) "the installer reached RPA Control through the proxy PROXY gave ($(Get-Tunnels) tunnels)"
      Assert ((Get-RpaProducts).Count -eq 0) 'nothing is registered in Programs and Features'
      foreach ($path in $install, $packageDir, $data) { Assert (-not (Test-Path -LiteralPath $path)) "$path is not left" }
      Assert (-not (Get-Service -Name 'RPA Supervisor' -ErrorAction SilentlyContinue)) 'the service RPA Supervisor is not left'
      Assert (@(Get-ScheduledTask -TaskPath '\RPA\' -ErrorAction SilentlyContinue).Count -eq 0) 'no task is left'
      Assert ([bool](Get-LocalUser -Name $User -ErrorAction SilentlyContinue)) "the existing user $User stays"
      Assert ($said -match 'Made the machine key (rpa-machine-[0-9a-f]{8}) in the Windows key store\.') 'the MSI log names the machine key the enrollment made'
      $key = $Matches[1]
      Assert ($said.Contains("undo: remove the machine key $key, which this run made") -and -not $said.Contains('could not remove it')) "the undo removed the machine key $key"
      $keysLeft = @(Get-ChildItem -LiteralPath $keyStore -Force -File -ErrorAction Stop | Where-Object { $keysBefore -notcontains $_.Name } | ForEach-Object { $_.Name })
      Assert ($keysLeft.Count -eq 0) "no machine key is left in the Windows key store ($($keysLeft -join ', '))"
      Assert (-not (Test-Holds $log1 ($secrets + $madeUp + $hiddenRoute))) "the MSI log holds neither the token, the passwords nor the proxy's address and user name"
      Complete-Case '1' $title $null
    } catch { Complete-Case '1' $title $_ }
  }

  # ---- 1p. A PAC file's address with a key in its query, fetched over http and so without PROXY_CREDENTIAL_FILE:
  # nothing listens at its port, so the reach check (RpaSupervisor.exe check, the address on its input) refuses the
  # install before anything changes.
  $title = "a PAC file's address with a key goes to the reach check, which refuses it"
  if (Start-Case '1p' $title) {
    try {
      $code = Invoke-Msiexec "/i `"$Msi`" CONTROL_URL=$($control.ControlUrl) MACHINENAME=$Name BOTUSER=$User BOTPASSWORD_FILE=`"$botFile`" CONTROL_CA=`"$ca`" PROXY=$pacProxy ENROLLMENT_TOKEN_FILE=`"$madeUpFile`"" $logPac
      $said = [IO.File]::ReadAllText($logPac)
      Assert ($code -eq 1603) "an install whose PAC file cannot be fetched fails with 1603 (it was $code)"
      Assert ($said -match 'RPA: (RPA Control could not be reached at |-Proxy, its credentials or -ControlCa cannot be used: )' -and $said -match 'RPA: Nothing was changed\.') 'the MSI log says the reach check refused it, and that nothing was changed'
      Assert ((Get-RpaProducts).Count -eq 0) 'nothing is registered in Programs and Features'
      foreach ($path in $install, $packageDir, $data) { Assert (-not (Test-Path -LiteralPath $path)) "$path is not left" }
      Assert (-not (Test-Holds $logPac ($secrets + $madeUp + $pacKey + 'rpa-ci-proxy'))) "the MSI log holds neither the token, the password nor the PAC file's key"
      Complete-Case '1p' $title $null
    } catch { Complete-Case '1p' $title $_ }
  }

  # ---- 1c. The CA in a folder every user may change: such a file could pick the CA the machine trusts, so it is refused.
  $title = 'a CA file in a folder every user may change is refused'
  if (Start-Case '1c' $title) {
    try {
      $open = 'C:\rpa-ci-open'
      New-Item -ItemType Directory -Force $open | Out-Null
      & (Join-Path $env:SystemRoot 'System32\icacls.exe') $open /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
      Assert ($LASTEXITCODE -eq 0) "every user may change $open"
      Copy-Item -LiteralPath $ca -Destination (Join-Path $open 'ca.cer') -Force
      $code = Invoke-Msiexec "/i `"$Msi`" CONTROL_URL=$($control.ControlUrl) MACHINENAME=$Name BOTUSER=$User BOTPASSWORD_FILE=`"$botFile`" CONTROL_CA=`"$open\ca.cer`" PROXY=http://$proxyAddress PROXY_CREDENTIAL_FILE=`"$proxyFile`" ENROLLMENT_TOKEN_FILE=`"$madeUpFile`"" $logOpenCa
      $said = [IO.File]::ReadAllText($logOpenCa)
      Assert ($code -eq 1603) "an install with that CA file fails with 1603 (it was $code)"
      Assert ($said.Contains("RPA: $open\ca.cer cannot be used: ") -and $said -match 'Users can change or replace' -and $said.Contains('Put the file in a folder on this machine that only administrators can change, and run this again.') -and $said -match 'RPA: Nothing was changed\.') 'the MSI log says who can change the file, where to put it, and that nothing was changed'
      Assert ((Get-RpaProducts).Count -eq 0) 'nothing is registered in Programs and Features'
      foreach ($path in $install, $packageDir, $data) { Assert (-not (Test-Path -LiteralPath $path)) "$path is not left" }
      Complete-Case '1c' $title $null
    } catch { Complete-Case '1c' $title $_ }
  }

  # ---- 1t. A secret given as a property, or a file that cannot be used: the action that reads the files stops the
  # install before the installer runs, and its MSI log names the property and the path, never what a file holds or a
  # value given (made-up values that start like $madeUp, so case 5 and the check here find any copy). Each line names
  # all three files, good ones but for the one a case is about; the action reads them in the order token, proxy, bot.
  $title = 'a secret given as a property, or a secret file that cannot be used, stops the install'
  if (Start-Case '1t' $title) {
    try {
      $base = "CONTROL_URL=$($control.ControlUrl) MACHINENAME=$Name BOTUSER=$User CONTROL_CA=`"$ca`" PROXY=http://$proxyAddress"
      function New-Refusal([string]$Id, [string[]]$Said, [string]$Token = $madeUpFile, [string]$Proxy = $proxyFile, [string]$Bot = $botFile, [string]$Extra = '', [switch]$NoFileRead) {
        @{ Id = $Id; Said = $Said; NoFileRead = [bool]$NoFileRead; Line = "$base ENROLLMENT_TOKEN_FILE=`"$Token`" PROXY_CREDENTIAL_FILE=`"$Proxy`" BOTPASSWORD_FILE=`"$Bot`" $Extra" }
      }
      $files = Join-Path $Work 'secret-files'
      New-Item -ItemType Directory -Force $files | Out-Null
      $emptyFile = Join-Path $files 'empty.txt'
      [IO.File]::WriteAllText($emptyFile, " `r`n")
      $longFile = Join-Path $files 'long.txt'
      [IO.File]::WriteAllText($longFile, $madeUp + ('A' * 4096))
      $twoLines = Join-Path $files 'two-lines.txt'
      [IO.File]::WriteAllText($twoLines, "$madeUp`r`n$madeUp")
      $missing = Join-Path $files 'not-there.txt'
      $proxyOneLine = Join-Path $files 'proxy-one-line.txt'
      [IO.File]::WriteAllText($proxyOneLine, $madeUp)
      $proxyLong = Join-Path $files 'proxy-long.txt'
      [IO.File]::WriteAllText($proxyLong, "rpa-ci-other`r`n$madeUp" + ('A' * 4096))
      $botEmpty = Join-Path $files 'bot-empty.txt'
      [IO.File]::WriteAllText($botEmpty, " `r`n")
      $botTwoLines = Join-Path $files 'bot-two-lines.txt'
      [IO.File]::WriteAllText($botTwoLines, "$madeUp`r`n$madeUp")
      # A path that is not a full one, and one on the network: refused before anything is opened.
      $notFull = 'msi-proxy-credential.txt'
      $network = '\\localhost\C$\rpa-ci-msi\msi-bot-password.txt'
      # A folder every user may change (case 1c makes it too).
      $open = 'C:\rpa-ci-open'
      New-Item -ItemType Directory -Force $open | Out-Null
      & (Join-Path $env:SystemRoot 'System32\icacls.exe') $open /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
      Assert ($LASTEXITCODE -eq 0) "every user may change $open"
      $openFile = Join-Path $open 'enrollment-token.txt'
      [IO.File]::WriteAllText($openFile, $madeUp)
      $openProxy = Join-Path $open 'proxy-credential.txt'
      [IO.File]::WriteAllText($openProxy, "rpa-ci-other`r`n$madeUp")
      $openBot = Join-Path $open 'bot-password.txt'
      [IO.File]::WriteAllText($openBot, $madeUp)
      $cannot = 'RPA: The enrollment token could not be read from ENROLLMENT_TOKEN_FILE {0}: {1}'
      $cannotProxy = 'RPA: The proxy''s credentials could not be read from PROXY_CREDENTIAL_FILE {0}: {1}'
      $cannotBot = 'RPA: The bot user''s password could not be read from BOTPASSWORD_FILE {0}: {1}'
      $notTaken = 'RPA: The MSI takes no secret as a property: give {0} in a file, {1}=<full path>, not {2}.'
      $openSaid = @('Users can change or replace ', 'Put the file in a folder on this machine that only administrators can change, and run this again.')
      $notLocal = 'It is not the full path of a file on a local drive.'
      $refusals = @(
        # The secret as a property, beside its file (two given where one is allowed): refused before any file is read.
        New-Refusal 'token-property' @(($notTaken -f 'the enrollment token', 'ENROLLMENT_TOKEN_FILE', 'ENROLLMENT_TOKEN')) -Extra "ENROLLMENT_TOKEN=$madeUp" -NoFileRead
        New-Refusal 'proxy-properties' @(($notTaken -f 'the proxy''s user name and password', 'PROXY_CREDENTIAL_FILE', 'PROXYUSER'), ($notTaken -f 'the proxy''s user name and password', 'PROXY_CREDENTIAL_FILE', 'PROXYPASSWORD')) -Extra "PROXYUSER=$madeUp PROXYPASSWORD=$madeUp" -NoFileRead
        New-Refusal 'bot-property' @(($notTaken -f 'the bot user''s password', 'BOTPASSWORD_FILE', 'BOTPASSWORD')) -Extra "BOTPASSWORD=$madeUp" -NoFileRead
        New-Refusal 'missing' @(($cannot -f $missing, 'There is no such file.')) -Token $missing
        New-Refusal 'empty' @(($cannot -f $emptyFile, 'The file is empty: put the enrollment token RPA Control made in it.')) -Token $emptyFile
        New-Refusal 'long' @(($cannot -f $longFile, 'The file is longer than an enrollment token: put only the token in it.')) -Token $longFile
        New-Refusal 'two-lines' @(($cannot -f $twoLines, 'The file holds more than one line: put only the enrollment token in it.')) -Token $twoLines
        New-Refusal 'open' (@(($cannot -f $openFile, '')) + $openSaid) -Token $openFile
        New-Refusal 'proxy-not-full' @(($cannotProxy -f $notFull, $notLocal)) -Proxy $notFull
        New-Refusal 'proxy-one-line' @(($cannotProxy -f $proxyOneLine, 'The file does not hold the user name on its first line and the password on its second, and nothing else.')) -Proxy $proxyOneLine
        New-Refusal 'proxy-long' @(($cannotProxy -f $proxyLong, 'The file is longer than a user name and a password: put only those in it, one line each.')) -Proxy $proxyLong
        New-Refusal 'proxy-open' (@(($cannotProxy -f $openProxy, '')) + $openSaid) -Proxy $openProxy
        New-Refusal 'bot-not-local' @(($cannotBot -f $network, $notLocal)) -Bot $network
        New-Refusal 'bot-empty' @(($cannotBot -f $botEmpty, 'The file is empty: put the password of the bot user in it.')) -Bot $botEmpty
        New-Refusal 'bot-two-lines' @(($cannotBot -f $botTwoLines, 'The file holds more than one line: put only the password in it.')) -Bot $botTwoLines
        New-Refusal 'bot-open' (@(($cannotBot -f $openBot, '')) + $openSaid) -Bot $openBot
      )
      foreach ($refusal in $refusals) {
        $log = Join-Path $Out "msi-1t-$($refusal.Id).log"
        $fileLogs.Add($log)
        $code = Invoke-Msiexec "/i `"$Msi`" $($refusal.Line)" $log
        $said = [IO.File]::ReadAllText($log)
        Assert ($code -eq 1603) "$($refusal.Id): the install stops with 1603 (it was $code)"
        foreach ($text in $refusal.Said) { Assert ($said.Contains($text)) "$($refusal.Id): the MSI log says: $text" }
        if ($refusal.NoFileRead) { Assert (-not $said.Contains('RPA: Read ')) "$($refusal.Id): the action read no file" }
        Assert ($said.Contains('RPA: Nothing was changed.') -and $said -notmatch 'RPA: running ') "$($refusal.Id): the MSI log says nothing was changed, and the installer did not run"
        Assert ((Get-RpaProducts).Count -eq 0) "$($refusal.Id): nothing is registered in Programs and Features"
        foreach ($path in $install, $packageDir, $data) { Assert (-not (Test-Path -LiteralPath $path)) "$($refusal.Id): $path is not left" }
        Assert (-not (Test-Holds $log ($secrets + $madeUp + $hiddenRoute))) "$($refusal.Id): the MSI log holds neither what a file holds or a value given, the passwords nor the proxy's address and user name"
      }
      foreach ($file in $madeUpFile, $proxyFile, $botFile, $emptyFile, $longFile, $twoLines, $proxyOneLine, $proxyLong, $botEmpty, $botTwoLines, $openFile, $openProxy, $openBot) { Assert (Test-Path -LiteralPath $file) "the MSI did not delete $file" }
      Complete-Case '1t' $title $null
    } catch { Complete-Case '1t' $title $_ }
    # What this case made goes: the next cases expect none of it.
    foreach ($file in 'empty.txt', 'long.txt', 'two-lines.txt', 'proxy-one-line.txt', 'proxy-long.txt', 'bot-empty.txt', 'bot-two-lines.txt') { Remove-Item -LiteralPath (Join-Path $Work "secret-files\$file") -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath (Join-Path $Work 'secret-files') -Force -ErrorAction SilentlyContinue
    foreach ($file in 'enrollment-token.txt', 'proxy-credential.txt', 'bot-password.txt') { Remove-Item -LiteralPath (Join-Path 'C:\rpa-ci-open' $file) -Force -ErrorAction SilentlyContinue }
  }

  # ---- 2. The same command with a good token.
  $title = 'the same command with a good token installs and enrolls'
  if (Start-Case '2' $title) {
    try {
      $token = New-CiToken $control $Pool
      $secrets += $token
      Add-CiPlantedValue $logging 'the enrollment token (ENROLLMENT_TOKEN_FILE)' $token
      # The token in a file, its one line with a line break after it, in a folder only administrators can change. Written
      # by a method call, not a command that PowerShell's logging records.
      [IO.File]::WriteAllText($tokenFile, $token + "`r`n")
      $code = Invoke-Msiexec "/i `"$Msi`" $common ENROLLMENT_TOKEN_FILE=`"$tokenFile`"" $log2
      $filesKept = @($tokenFile, $proxyFile, $botFile | Where-Object { Test-Path -LiteralPath $_ })
      # As windows-fleet.md says: remove the files after the install. 2b and 3 give the same line without them.
      Remove-Item -LiteralPath $tokenFile, $proxyFile, $botFile -ErrorAction SilentlyContinue
      Assert ($code -eq 0 -or $code -eq 3010) "the same command with a good token in ENROLLMENT_TOKEN_FILE installs (exit code $code)"
      $said = [IO.File]::ReadAllText($log2)
      foreach ($read in "RPA: Read the enrollment token from ENROLLMENT_TOKEN_FILE $tokenFile.", "RPA: Read the proxy's credentials from PROXY_CREDENTIAL_FILE $proxyFile.", "RPA: Read the bot user's password from BOTPASSWORD_FILE $botFile.") {
        Assert ($said.Contains($read)) "the MSI log says: $read"
      }
      Assert ($said -match 'RPA: From the MSI: [^\r\n]*, RpaEnrollmentToken given, PROXY given, RpaProxyUser given, RpaProxyPassword given, RpaBotPassword given\.') 'the MSI handed what the three files hold to the installer'
      Assert ($filesKept.Count -eq 3) "the MSI deleted none of the three files ($($filesKept.Count) were there after the install)"
      $products = Get-RpaProducts
      Assert ($products.Count -eq 1) "one product is registered: $(@($products | ForEach-Object { '{0} {1}' -f $_.DisplayName, $_.DisplayVersion }) -join ', ')"
      $first = $products[0]
      $record = Get-Content -Raw -LiteralPath (Join-Path $install 'install.json') -Encoding UTF8 | ConvertFrom-Json
      Assert ($record.connection -eq 'outbound' -and $record.mode -eq 'unattended' -and $record.user -eq $User) "install.json records an unattended install for $User that dials out"
      Assert (@(Get-NetFirewallRule -Name 'RPA-*' -ErrorAction SilentlyContinue).Count -eq 0) 'the install made no RPA-* firewall rule'
      Assert ((Get-Service -Name 'RPA Supervisor').Status -eq 'Running') 'the service RPA Supervisor runs'
      $machine = Wait-CiMachineOnline $control $Name
      $connection = Get-Content -Raw -LiteralPath (Join-Path $data 'connection.json') | ConvertFrom-Json
      Assert ($connection.machineId -eq $machine.machineId -and $machine.pool -eq $Pool) "connection.json names the machine RPA Control lists in pool $Pool"
      Assert-NothingListens 'MSI install'
      # The route the properties gave: kept by the enrollment, the credential protected, and taken by the machine's leg.
      $connectionText = [IO.File]::ReadAllText((Join-Path $data 'connection.json'))
      Assert ($connectionText -match ('"proxy":\s*"http://{0}/?"' -f [regex]::Escape($proxyAddress)) -and $connectionText -match '"proxyCredential":' -and $connectionText -match '"ca":') 'connection.json holds the proxy, its protected credential and the pinned CA'
      Assert (-not $connectionText.Contains('rpa-ci-proxy') -and -not $connectionText.Contains($proxyPassword)) "connection.json holds the proxy's user name and password only protected"
      Assert ((Get-Tunnels) -ge 3) "the install and the supervisor's machine leg went through the proxy too ($(Get-Tunnels) tunnels in all)"
      Complete-Case '2' $title $null
    } catch { Complete-Case '2' $title $_ }
  }

  # ---- 2a. A repair with other settings on its command line: Windows Installer reinstalls the files, and the installer
  # does not run, so neither the bot user nor the sign-in mode changes (a repair can be started without elevation on some
  # Windows builds, and its properties would reach SYSTEM).
  $title = 'a repair runs no installer'
  if (Start-Case '2a' $title '2') {
    try {
      $other = 'rpa-ci-repair'
      # The hosted image may sign an account in automatically already: the repair must leave that as it was.
      $winlogonKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
      $signInBefore = (Get-ItemProperty -LiteralPath $winlogonKey | Select-Object AutoAdminLogon, ForceAutoLogon, DefaultUserName | ConvertTo-Json -Compress)
      $code = Invoke-Msiexec "/fa $($first.PSChildName) BOTUSER=$other SIGNINMODE=autosignin WITHBROWSER=1" $logRepair
      Assert ($code -eq 0 -or $code -eq 3010) "the repair ends (exit code $code)"
      $said = [IO.File]::ReadAllText($logRepair)
      Assert ($said -notmatch 'RPA: running') 'the repair did not run the installer (no "RPA: running" in its log)'
      Assert ($said -match 'Skipping action: RpaInstall \(condition is false\)') 'the MSI log says the installer action was skipped'
      $record = Get-Content -Raw -LiteralPath (Join-Path $install 'install.json') -Encoding UTF8 | ConvertFrom-Json
      Assert ($record.mode -eq 'unattended' -and $record.user -eq $User -and $record.connection -eq 'outbound') "install.json still records an unattended install for $User that dials out"
      Assert (-not (Get-LocalUser -Name $other -ErrorAction SilentlyContinue)) "the repair made no user $other"
      $signInAfter = (Get-ItemProperty -LiteralPath $winlogonKey | Select-Object AutoAdminLogon, ForceAutoLogon, DefaultUserName | ConvertTo-Json -Compress)
      Assert ($signInAfter -eq $signInBefore) "the repair changed no automatic sign-in ($signInAfter)"
      Assert ((Get-Service -Name 'RPA Supervisor').Status -eq 'Running') 'the service RPA Supervisor still runs'
      Assert ((Get-RpaProducts).Count -eq 1) 'one product is still registered'
      Complete-Case '2a' $title $null
    } catch { Complete-Case '2a' $title $_ }
  }

  # ---- 2b. A failed upgrade: the newer build with a sign-in mode the installer refuses. Windows Installer has removed
  # the earlier product's package by then (the upgrade's first step), and puts it back.
  $title = 'a failed upgrade keeps the earlier install'
  if (Start-Case '2b' $title '2') {
    try {
      $code = Invoke-Msiexec "/i `"$NextMsi`" $common ENROLLMENT_TOKEN_FILE=`"$tokenFile`" SIGNINMODE=bogus" $logFailed
      Assert ($code -eq 1603) "an upgrade the installer refuses fails with 1603 (it was $code)"
      Assert ([IO.File]::ReadAllText($logFailed) -match 'RPA: SIGNINMODE=bogus is not a sign-in mode') 'the MSI log says why'
      $products = Get-RpaProducts
      Assert ($products.Count -eq 1 -and $products[0].PSChildName -eq $first.PSChildName) "the earlier product is registered again, and only it ($(@($products | ForEach-Object { $_.DisplayVersion }) -join ', '))"
      Assert (Test-Path -LiteralPath (Join-Path $packageDir 'Install-Rpa.ps1')) 'its package is back'
      $record = Get-Content -Raw -LiteralPath (Join-Path $install 'install.json') -Encoding UTF8 | ConvertFrom-Json
      Assert ($record.connection -eq 'outbound' -and $record.mode -eq 'unattended' -and $record.user -eq $User) 'install.json is as it was'
      Assert ((Get-Content -Raw -LiteralPath (Join-Path $data 'connection.json') | ConvertFrom-Json).machineId -eq $connection.machineId) 'connection.json keeps the machine id'
      Assert ((Get-Service -Name 'RPA Supervisor').Status -eq 'Running') 'the service RPA Supervisor still runs'
      $machine = Wait-CiMachineOnline $control $Name
      Assert ($machine.machineId -eq $connection.machineId) 'RPA Control lists the same machine online'
      Complete-Case '2b' $title $null
    } catch { Complete-Case '2b' $title $_ }
  }

  # ---- 3. A newer build, pushed with the same command.
  $title = 'a newer build upgrades and keeps the enrollment'
  if (Start-Case '3' $title '2') {
    try {
      $code = Invoke-Msiexec "/i `"$NextMsi`" $common ENROLLMENT_TOKEN_FILE=`"$tokenFile`"" $log3
      Assert ($code -eq 0 -or $code -eq 3010) "the newer MSI upgrades (exit code $code)"
      foreach ($gone in "RPA: ENROLLMENT_TOKEN_FILE $tokenFile is not there. This is an upgrade, which keeps the enrollment and needs no token.",
        "RPA: PROXY_CREDENTIAL_FILE $proxyFile is not there. This is an upgrade, which keeps the route to RPA Control and needs no proxy credentials.",
        "RPA: BOTPASSWORD_FILE $botFile is not there. This is an upgrade, which keeps the password stored for the bot user.") {
        Assert ([IO.File]::ReadAllText($log3).Contains($gone)) "the upgrade needs none of the three files, and its log says so: $gone"
      }
      $products = Get-RpaProducts
      Assert ($products.Count -eq 1 -and $products[0].PSChildName -ne $first.PSChildName -and [version]$products[0].DisplayVersion -gt [version]$first.DisplayVersion) "one product is registered, the newer one ($($products[0].DisplayVersion) after $($first.DisplayVersion))"
      Assert ([IO.File]::ReadAllText($log3) -match 'RPA: This machine is enrolled with RPA Control already, and the upgrade keeps that') 'the upgrade says it keeps the enrollment and does not use the token'
      $after = Get-Content -Raw -LiteralPath (Join-Path $data 'connection.json') | ConvertFrom-Json
      Assert ($after.machineId -eq $connection.machineId) 'connection.json keeps the machine id'
      $machine = Wait-CiMachineOnline $control $Name
      Assert ($machine.machineId -eq $connection.machineId) 'RPA Control lists the same machine online after the upgrade'
      Assert (@(Get-NetFirewallRule -Name 'RPA-*' -ErrorAction SilentlyContinue).Count -eq 0) 'the upgrade made no RPA-* firewall rule'
      Assert-NothingListens 'MSI upgrade'
      # What Windows Installer keeps of the product in the registry.
      $kept = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Installer\UserData\S-1-5-18', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\SOFTWARE\Classes\Installer\Products') |
        ForEach-Object { Get-ChildItem -LiteralPath $_ -Recurse -ErrorAction SilentlyContinue } |
        ForEach-Object { $key = $_; foreach ($value in $key.GetValueNames()) { [string]($key.GetValue($value)) } }
      $inRegistry = @($kept | Where-Object { $text = $_; @($secrets | Where-Object { $text.Contains($_) }).Count -gt 0 })
      Assert ($inRegistry.Count -eq 0) "Windows Installer's registry keeps neither the token nor the password ($(@($kept).Count) values read)"
      Complete-Case '3' $title $null
    } catch { Complete-Case '3' $title $_ }
  }

  # ---- 4. msiexec /x of the product registered now: the upgrade of 3, or the install of 2 when 3 did not pass.
  $title = 'msiexec /x removes the programs and keeps the data and the bot user'
  if (Start-Case '4' $title '2') {
    try {
      $productCode = @(Get-RpaProducts)[0].PSChildName
      Copy-Item (Join-Path $data 'supervisor\supervisor.log') (Join-Path $Out 'supervisor.log') -ErrorAction SilentlyContinue
      Copy-Item (Join-Path $install 'install.log') (Join-Path $Out 'install.log') -ErrorAction SilentlyContinue
      $code = Invoke-Msiexec "/x $productCode" $log4
      Assert ($code -eq 0 -or $code -eq 3010) "msiexec /x removes it (exit code $code)"
      $said = [IO.File]::ReadAllText($log4)
      Assert ((Get-RpaProducts).Count -eq 0) 'nothing is registered in Programs and Features'
      Assert (-not (Get-Service -Name 'RPA Supervisor' -ErrorAction SilentlyContinue)) 'the service RPA Supervisor is gone'
      Assert (@(Get-ScheduledTask -TaskPath '\RPA\' -ErrorAction SilentlyContinue).Count -eq 0) 'the tasks are gone'
      Assert (@(Get-NetFirewallRule -Name 'RPA-*' -ErrorAction SilentlyContinue).Count -eq 0) 'no RPA-* firewall rule is there'
      Assert (-not (Test-Path -LiteralPath $install) -and -not (Test-Path -LiteralPath $packageDir)) 'the program files and the package are gone'
      Assert ((Test-Path -LiteralPath (Join-Path $data 'connection.json')) -and [bool](Get-LocalUser -Name $User -ErrorAction SilentlyContinue)) 'the data directory, with connection.json, and the bot user stay'
      Assert ($said -match 'RPA: RPA is removed\.' -and $said -match 'RPA:   RPA Control: this machine no longer connects\.' -and $said -match ('RPA:   Kept:      ' + [regex]::Escape($data)) -and $said -match "RPA:   Kept:      the Windows user $User") 'the MSI log says what was removed and what is kept'
      Complete-Case '4' $title $null
    } catch { Complete-Case '4' $title $_ }
  }

  # The name -MachineName is free again on RPA Control (control release <name>).
  function Invoke-CiRelease([string]$MachineName) {
    Invoke-CiAdmin $control "/v1/admin/machines/$MachineName/release" -Method Post | Out-Null
    Write-Host "  released $MachineName on RPA Control"
  }
  # What an uninstall keeps, as text to compare: each entry of the data directory (path, size, time, owner and access
  # rules), the bot user -BotUser (SID, enabled, when its password was set) and the files of the machine key store.
  function Get-KeptState([string]$BotUser) {
    $lines = [Collections.Generic.List[string]]::new()
    foreach ($item in @(Get-Item -LiteralPath $data -Force) + @(Get-ChildItem -LiteralPath $data -Recurse -Force -ErrorAction SilentlyContinue)) {
      $acl = try { (Get-Acl -LiteralPath $item.FullName).Sddl } catch { 'unreadable' }
      $size = if ($item.PSIsContainer) { '' } else { $item.Length }
      $lines.Add(('{0} | {1} | {2:o} | {3}' -f $item.FullName.Substring($data.Length), $size, $item.LastWriteTimeUtc, $acl))
    }
    $account = Get-LocalUser -Name $BotUser
    $lines.Add(('user {0} | {1} | {2:o}' -f $account.SID.Value, $account.Enabled, $account.PasswordLastSet))
    foreach ($key in @(Get-ChildItem -LiteralPath (Join-Path $env:ProgramData 'Microsoft\Crypto\Keys') -Force -File)) { $lines.Add(('key {0} | {1} | {2:o}' -f $key.Name, $key.Length, $key.LastWriteTimeUtc)) }
    $lines -join "`n"
  }

  # ---- 4a. Install again under the same name, as windows-fleet.md says: the existing user, with BOTPASSWORD_FILE.
  $title = 'after msiexec /x, the install line again with a new token installs for an existing user given with BOTPASSWORD_FILE'
  if (Start-Case '4a' $title '4') {
    try {
      Invoke-CiRelease $Name
      $again = New-CiToken $control $Pool
      $secrets += $again
      Add-CiPlantedValue $logging 'the enrollment token of the install again (case 4a)' $again
      # The three files again, which case 2 removed after its install.
      [IO.File]::WriteAllText($tokenFile, $again)
      [IO.File]::WriteAllText($proxyFile, "rpa-ci-proxy`r`n$proxyPassword`r`n")
      [IO.File]::WriteAllText($botFile, $password + "`r`n")
      $code = Invoke-Msiexec "/i `"$Msi`" $common ENROLLMENT_TOKEN_FILE=`"$tokenFile`"" $log4a
      Assert ($code -eq 0 -or $code -eq 3010) "the install line again installs (exit code $code)"
      $record = Get-Content -Raw -LiteralPath (Join-Path $install 'install.json') -Encoding UTF8 | ConvertFrom-Json
      Assert ($record.connection -eq 'outbound' -and $record.mode -eq 'unattended' -and $record.user -eq $User) "install.json records an unattended install for $User that dials out"
      $machine = Wait-CiMachineOnline $control $Name
      Assert ((Get-Content -Raw -LiteralPath (Join-Path $data 'connection.json') | ConvertFrom-Json).machineId -eq $machine.machineId) "connection.json names the machine RPA Control lists online as $Name"
      $code = Invoke-Msiexec "/x $(@(Get-RpaProducts)[0].PSChildName)" $log4aRemove
      Assert (($code -eq 0 -or $code -eq 3010) -and (Get-RpaProducts).Count -eq 0) "msiexec /x removes it again (exit code $code)"
      Complete-Case '4a' $title $null
    } catch { Complete-Case '4a' $title $_ }
  }

  # ---- 4b. The install line again without BOTPASSWORD_FILE, as for a bot user the install made, whose password is
  # known to nobody. The installer cannot tell such a user from this one (a local user that exists, the bot user of an
  # unattended install that msiexec /x removed, no password given), so this is that case; a user the MSI makes would need
  # a data directory without this one's.
  $lineWithout = "CONTROL_URL=$($control.ControlUrl) MACHINENAME=$Name BOTUSER=$User CONTROL_CA=`"$ca`" PROXY=http://$proxyAddress PROXY_CREDENTIAL_FILE=`"$proxyFile`""
  $title = 'the install line again without BOTPASSWORD_FILE stops, names BOTPASSWORD_FILE and changes nothing'
  if (Start-Case '4b' $title '4') {
    try {
      Assert ((Get-RpaProducts).Count -eq 0 -and (Test-Path -LiteralPath (Join-Path $data 'connection.json'))) 'nothing is installed, and the data directory is kept'
      $kept = Get-KeptState $User
      Invoke-CiRelease $Name
      $madeToken = New-CiToken $control $Pool
      $secrets += $madeToken
      Add-CiPlantedValue $logging 'the enrollment token of cases 4b and 4c' $madeToken
      [IO.File]::WriteAllText($tokenFile, $madeToken)
      [IO.File]::WriteAllText($proxyFile, "rpa-ci-proxy`r`n$proxyPassword`r`n")
      $code = Invoke-Msiexec "/i `"$Msi`" $lineWithout ENROLLMENT_TOKEN_FILE=`"$tokenFile`"" $log4b
      Assert ($code -eq 1603) "the install line without BOTPASSWORD_FILE fails with 1603 (it was $code)"
      $said = [IO.File]::ReadAllText($log4b)
      Assert ($said.Contains("RPA: $User was the bot user of an unattended install, and the uninstall removed the password stored for it: give the password of $User in a file, BOTPASSWORD_FILE.") -and $said.Contains('RPA: Nothing was changed.')) 'its RPA: line names BOTPASSWORD_FILE as what is missing, and says nothing was changed'
      Assert ((Get-RpaProducts).Count -eq 0 -and -not (Test-Path -LiteralPath $install) -and -not (Get-Service -Name 'RPA Supervisor' -ErrorAction SilentlyContinue)) 'nothing is registered or installed'
      $now = Get-KeptState $User
      if ($now -ne $kept) { Write-Host "  before:`n$kept`n  after:`n$now" }
      Assert ($now -eq $kept) 'the data directory, the user and the machine keys the uninstall kept are as they were'
      Complete-Case '4b' $title $null
    } catch { Complete-Case '4b' $title $_ }
  }

  # ---- 4c. The way out that line and windows-fleet.md give for a user the install made: a new password for it, its
  # runner certificate removed, and the same line with that password in BOTPASSWORD_FILE and the token 4b did not use.
  $title = 'a new password for that user, given in BOTPASSWORD_FILE, installs it again'
  if (Start-Case '4c' $title '4b') {
    try {
      $bytes = [byte[]]::new(24); [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
      $newPassword = 'Aa1-' + [Convert]::ToBase64String($bytes)
      Write-Host "::add-mask::$newPassword"
      $secrets += $newPassword
      Add-CiPlantedValue $logging 'the new password given in BOTPASSWORD_FILE (case 4c)' $newPassword
      Set-LocalUser -Name $User -Password (ConvertTo-SecureString -String $newPassword -AsPlainText -Force)
      Remove-Item -LiteralPath (Join-Path $data 'runner-certificate.pfx.bin') -ErrorAction SilentlyContinue
      [IO.File]::WriteAllText($botFile, $newPassword + "`r`n")
      $code = Invoke-Msiexec "/i `"$Msi`" $lineWithout BOTPASSWORD_FILE=`"$botFile`" ENROLLMENT_TOKEN_FILE=`"$tokenFile`"" $log4c
      Assert ($code -eq 0 -or $code -eq 3010) "the same line with BOTPASSWORD_FILE and the token the stop did not use installs (exit code $code)"
      $machine = Wait-CiMachineOnline $control $Name
      Assert ((Get-Content -Raw -LiteralPath (Join-Path $data 'connection.json') | ConvertFrom-Json).machineId -eq $machine.machineId) "connection.json names the machine RPA Control lists online as $Name"
      $code = Invoke-Msiexec "/x $(@(Get-RpaProducts)[0].PSChildName)" $log4cRemove
      Assert (($code -eq 0 -or $code -eq 3010) -and (Get-RpaProducts).Count -eq 0) "msiexec /x removes it again (exit code $code)"
      Complete-Case '4c' $title $null
    } catch { Complete-Case '4c' $title $_ }
  }

  # ---- 4d. After msiexec /x, the data too: Uninstall-Rpa.ps1 -RemoveData from the zip of the same build.
  $title = 'Uninstall-Rpa.ps1 -RemoveData from the zip removes the data directory msiexec /x kept'
  if (Start-Case '4d' $title '4c') {
    try {
      $unpacked = 'C:\rpa-ci-zip'
      New-Item -ItemType Directory -Force $unpacked | Out-Null
      & (Join-Path $env:SystemRoot 'System32\icacls.exe') $unpacked /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
      Assert ($LASTEXITCODE -eq 0) "only administrators and SYSTEM can change $unpacked"
      Expand-Archive -LiteralPath $Zip -DestinationPath $unpacked
      $said = @(& (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -ExecutionPolicy Bypass -File "$unpacked\rpa-windows-x64\Uninstall-Rpa.ps1" -RemoveData 2>&1 | ForEach-Object { "$_" })
      $code = $LASTEXITCODE
      $said | ForEach-Object { Write-Host "  | $_" }
      Assert ($code -eq 0 -and $said -contains 'RPA is removed.' -and $said -contains "  Removed:   $data") "Uninstall-Rpa.ps1 -RemoveData exits 0 and says it removed $data (exit code $code)"
      Assert (-not (Test-Path -LiteralPath $data) -and [bool](Get-LocalUser -Name $User -ErrorAction SilentlyContinue)) "$data is gone, and the bot user $User stays"
      Complete-Case '4d' $title $null
    } catch { Complete-Case '4d' $title $_ }
  }

  # ---- 5. No secret anywhere: in what the cases that ran left (a log a case did not write holds nothing).
  $title = 'no secret in a log, the registry or a command line'
  if (Start-Case '5' $title) {
    try {
      foreach ($file in @($log1, $logPac, $logOpenCa) + @($fileLogs) + @($log2, $logRepair, $logFailed, $log3, $log4, $log4a, $log4aRemove, $log4b, $log4c, $log4cRemove)) {
        Assert (-not (Test-Holds $file ($secrets + $madeUp + $hiddenRoute + $pacKey))) "$(Split-Path -Leaf $file) holds neither the token, the passwords, the PAC file's key nor the proxy's address and user name"
      }
      foreach ($file in (Join-Path $Out 'install.log'), (Join-Path $Out 'supervisor.log')) {
        Assert (-not (Test-Holds $file ($secrets + $madeUp))) "$(Split-Path -Leaf $file) holds neither the token nor the passwords"
      }
      Assert ((Test-Path -LiteralPath (Join-Path $Out 'install.log')) -and (Test-Path -LiteralPath (Join-Path $Out 'supervisor.log'))) 'install.log and the supervisor log were read'
      $created = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4688; StartTime = $auditStart } -ErrorAction SilentlyContinue |
          ForEach-Object { [pscustomobject]@{ Program = [string]$_.Properties[5].Value; CommandLine = [string]$_.Properties[8].Value } })
      $children = @($created | Where-Object { $_.CommandLine -match '-FromMsi' })
      Assert ($children.Count -ge 3) "the audit recorded Install-Rpa.ps1 -FromMsi with its command line ($($children.Count) times, $($created.Count) processes in all)"
      $leaked = @($created | Where-Object { (Split-Path -Leaf $_.Program) -ne 'msiexec.exe' } | Where-Object { $line = $_.CommandLine; @(($secrets + $madeUp + $pacKey) | Where-Object { $line.Contains($_) }).Count -gt 0 })
      foreach ($process in $leaked) { Write-Host "::error::a command line holds a secret: $($process.Program)" }
      Assert ($leaked.Count -eq 0) 'no process but msiexec.exe had a token, a password or the PAC file''s key on its command line'
      # Every token and password, and the proxy's user name, came in a file: on no command line at all, msiexec.exe's
      # included. msiexec.exe ran with the files' paths.
      Assert (@($created | Where-Object { (Split-Path -Leaf $_.Program) -eq 'msiexec.exe' -and $_.CommandLine.Contains('ENROLLMENT_TOKEN_FILE=') -and $_.CommandLine.Contains('PROXY_CREDENTIAL_FILE=') -and $_.CommandLine.Contains('BOTPASSWORD_FILE=') }).Count -ge 1) 'the audit recorded msiexec.exe with the three files on its command line'
      $fromFiles = @($secrets + 'rpa-ci-proxy')
      $withSecret = @($created | Where-Object { $line = $_.CommandLine; @($fromFiles | Where-Object { $line.Contains($_) }).Count -gt 0 })
      foreach ($process in $withSecret) { Write-Host "::error::a command line holds a value the MSI took from a file: $($process.Program)" }
      Assert ($withSecret.Count -eq 0) 'no command line, msiexec.exe''s included, holds a token, a password or the proxy''s user name, which the MSI took from files'
      Complete-Case '5' $title $null
    } catch { Complete-Case '5' $title $_ }
  }

  # ---- 6. No planted value in PowerShell's logs: every case that ran, from the start (CiPowerShellLogging.ps1).
  $title = "no planted value in PowerShell's event logs, its transcripts or a command line"
  if (Start-Case '6' $title) {
    try {
      $problems = Test-CiPowerShellLogs $logging -AllowedPrograms @('msiexec.exe') -MinimumValues 6
      Assert ($problems.Count -eq 0) "PowerShell's logs hold no planted value, and the probe shows each kind of logging was on"
      Complete-Case '6' $title $null
    } catch { Complete-Case '6' $title $_ }
  }

  Write-Host '---- The cases'
  foreach ($case in $cases) { Write-Host ('  {0}. {1}: {2}' -f $case.Id, $case.Title, $case.Outcome) }
  $notPassed = @($cases | Where-Object { $_.Outcome -ne 'passed' })
  if ($notPassed.Count -gt 0) {
    Write-Host ('::error::{0} of {1} cases did not pass: {2}' -f $notPassed.Count, $cases.Count, (@($notPassed | ForEach-Object { $_.Id }) -join ', '))
    exit 1
  }
  exit 0
} finally {
  Stop-CiControl $control $Work
}
