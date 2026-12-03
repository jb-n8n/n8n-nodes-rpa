# The protocol scenario through RPA Control, on the desktop workflow's Windows runner (PowerShell 7), against an install
# with -Unattended whose service RPA Supervisor runs. It proves the whole route on a real Windows machine:
#
#   1. RPA Control from this checkout (images/control, Node 22) on the PostgreSQL the hosted image carries (its service
#      is started; the image cannot run Linux containers), with the owner and runtime roles the service documents, the
#      migrations applied as the owner, and a break-glass admin key that expires within hours.
#   2. A TLS front (deploy/test/tls-front.mjs) on https://127.0.0.1:8443 with a certificate of a test CA made here, and
#      that CA in the machine's trusted roots: the RPA Supervisor checks RPA Control's certificate against the Windows
#      trust store, and so does the scenario's client. RPA Control's public host is 127.0.0.1:8443, the name in the
#      certificate and the URL given to rpa enroll.
#   3. Two enrollment tokens and a client key made through the admin API (shown once, masked in the log, kept in
#      memory; the token for the install also in a file under -Work, removed after the install).
#   4. rpa enroll with a token on standard input, on the install with -Unattended that the job made: the supervisor
#      restarts, listens on 127.0.0.1 only, dials out and is welcomed, and rpa connection prints no Connection Line.
#   5. That install uninstalled with its data, and a first install made through RPA Control: Install-Rpa.ps1 -ControlUrl
#      -EnrollmentTokenFile -Name for a new bot user (-OutboundUser), as the guide shows it. First with a made-up token,
#      which RPA Control refuses at the last step: the undo removes the user and the data directory the run made, and
#      the same command with the good token then installs. It makes no firewall rule,
#      records outbound and 127.0.0.1, nothing listens on the runner's ports but on the loopback, the machine comes
#      online, and neither what the install says, install.log nor the supervisor's log holds the token.
#   6. The scenario as an n8n worker against that install: the worker leg with the client key, RPA Control's ready, then
#      every step goes worker -> RPA Control -> supervisor (which signs the bot user in) -> runner and back.
#
# Secrets (database passwords, the admin key) are files under -Work only the job's account uses; none is put on a
# command line. Every process started here is stopped in the finally block. Exit code: the scenario's, or 1 when a
# check of this script fails.
param(
  [Parameter(Mandatory)][string]$Install,
  [Parameter(Mandatory)][string]$Scenario,
  [Parameter(Mandatory)][string]$Out,
  [Parameter(Mandatory)][string]$Work,
  [string]$Workspace = $env:GITHUB_WORKSPACE,
  [string]$MachineName = 'ci-machine',
  [Parameter(Mandatory)][string]$Package,
  [string]$OutboundUser = 'rpa-ci-outbound',
  [string]$OutboundName = 'ci-outbound',
  [string]$Pool = 'ci'
)
$ErrorActionPreference = 'Stop'
# Assert, New-Secret, Write-SecretFile, and RPA Control with its TLS front and test CA (steps 1 and 2).
. (Join-Path $PSScriptRoot 'CiControl.ps1')
function Wait-Online([string]$name) { $null = Wait-CiMachineOnline $control $name }
# Nothing listens on the runner's public or inner port but on the loopback, and the RPA Supervisor listens on
# 127.0.0.1 at the public one.
function Assert-LoopbackOnly([string]$when) {
  $listening = @(Get-NetTCPConnection -State Listen -LocalPort 8765, 18765 -ErrorAction SilentlyContinue)
  $listening | ForEach-Object { Write-Host "  listening: $($_.LocalAddress):$($_.LocalPort)" }
  Assert (@($listening | Where-Object { '127.0.0.1', '::1' -notcontains $_.LocalAddress }).Count -eq 0) "nothing listens on port 8765 or 18765 but on the loopback ($when)"
  Assert (@($listening | Where-Object { $_.LocalAddress -eq '127.0.0.1' -and $_.LocalPort -eq 8765 }).Count -ge 1) "the RPA Supervisor listens on 127.0.0.1:8765 ($when)"
}
$winPs = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

$control = New-CiControl '127.0.0.1:8443'
$public = $control.Public
$controlUrl = $control.ControlUrl
$data = Join-Path $env:ProgramData 'RPA Runner'
New-Item -ItemType Directory -Force $Work, $Out | Out-Null
try {
  # ---- 1 and 2. PostgreSQL, RPA Control, the test CA and the TLS front
  Start-CiControl $control $Work $Out $Workspace
  $admin = $control.Admin

  # ---- 3. A token and a client key through the admin API
  $headers = $control.Headers
  $made = Invoke-RestMethod -Method Post -Uri "$admin/v1/admin/tokens" -Headers $headers -ContentType 'application/json' -Body (@{ pool = $Pool; uses = 1; hours = 1 } | ConvertTo-Json)
  $token = $made.token
  Write-Host "::add-mask::$token"
  Assert ($token -like 'rpa_et_*') "an enrollment token for pool $Pool"
  $made = Invoke-RestMethod -Method Post -Uri "$admin/v1/admin/tokens" -Headers $headers -ContentType 'application/json' -Body (@{ pool = $Pool; uses = 1; hours = 1 } | ConvertTo-Json)
  $installToken = $made.token
  Write-Host "::add-mask::$installToken"
  Assert ($installToken -like 'rpa_et_*' -and $installToken -ne $token) "a second enrollment token for pool $Pool, for the install"
  Write-SecretFile "$Work\enrollment-token" $installToken
  $made = Invoke-RestMethod -Method Post -Uri "$admin/v1/admin/client-keys" -Headers $headers -ContentType 'application/json' -Body (@{ name = 'ci-scenario'; pools = @($Pool); queues = @() } | ConvertTo-Json)
  $bound = $made.clientKey
  $clientKey = $bound.Split('@')[0]
  Write-Host "::add-mask::$bound"; Write-Host "::add-mask::$clientKey"
  Assert ($bound -eq "$clientKey@$public" -and $clientKey -like 'rpa_ck_*') "a client key for pool $Pool, bound to $public"

  # ---- 4. rpa enroll, the token on standard input
  # First the way in, shown with a made-up value of the token's form (not a secret): what Windows PowerShell started as
  # rpa.cmd starts it reads from this pipe, and what a .NET program reads from Windows PowerShell's pipe, both read as
  # rpa enroll read them before it took UTF-8 and dropped a byte order mark ([Console]::In, Console.In). Lengths and
  # code points only.
  $probeDir = Join-Path $Work 'probe'
  New-Item -ItemType Directory -Force -Path $probeDir | Out-Null
  Set-Content -LiteralPath (Join-Path $probeDir 'probe.cmd') -Encoding Ascii -Value @(
    '@echo off'
    '"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0probe.ps1" %*'
    'exit /b %ERRORLEVEL%')
  Set-Content -LiteralPath (Join-Path $probeDir 'probe.ps1') -Encoding Ascii -Value @'
param([string]$Scenario)
$line = [Console]::In.ReadLine()
if ($null -eq $line) { $said = 'no line' } else {
  $odd = @(for ($i = 0; $i -lt $line.Length; $i++) { $c = [int]$line[$i]; if (-not (($c -ge 48 -and $c -le 57) -or ($c -ge 65 -and $c -le 90) -or ($c -ge 97 -and $c -le 122) -or $c -eq 45 -or $c -eq 95)) { 'U+{0:X4} at {1}' -f $c, $i } })
  $said = '{0} characters, outside A-Za-z0-9-_: {1}' -f $line.Length, $(if ($odd.Count) { $odd -join ', ' } else { 'none' })
}
'Windows PowerShell [Console]::In.ReadLine(): {0}; InputEncoding {1}, OutputEncoding {2}' -f $said, [Console]::InputEncoding.WebName, $OutputEncoding.WebName
$line | & dotnet $Scenario --describe-input
'@
  $probe = 'rpa_et_' + ('A' * 43)
  Write-Host ("  this PowerShell {0}: OutputEncoding {1} (byte order mark of {2} bytes)" -f $PSVersionTable.PSVersion, $OutputEncoding.WebName, $OutputEncoding.GetPreamble().Length)
  @($probe | & (Join-Path $probeDir 'probe.cmd') (Resolve-Path $Scenario).Path 2>&1) | ForEach-Object { Write-Host "  probe | $_" }
  $said = @($token | & (Join-Path $Install 'rpa.cmd') enroll -ControlUrl $controlUrl -Name $MachineName 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  $leaked = ($said -join "`n").Contains($token)
  $token = $null
  $said | ForEach-Object { Write-Host "  | $_" }
  Assert ($code -eq 0) "rpa enroll exits 0 (it was $code)"
  Assert (-not $leaked) 'what rpa enroll says holds no token'
  $record = Get-Content -Raw -LiteralPath (Join-Path $Install 'install.json') -Encoding UTF8 | ConvertFrom-Json
  Assert ($record.connection -eq 'outbound') 'install.json says the machine dials out'
  Assert ((@($record.listenAddresses) -join ',') -eq '127.0.0.1') 'install.json has the RPA Supervisor listen on 127.0.0.1 only'
  Assert (Test-Path -LiteralPath (Join-Path $data 'connection.json')) 'connection.json is written'
  Assert (@(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count -eq 0) 'the inbound firewall rules are gone'
  $shown = @(& (Join-Path $Install 'rpa.cmd') connection 2>&1 | ForEach-Object { "$_" })
  $shown | ForEach-Object { Write-Host "  | $_" }
  Assert ($shown -contains 'This machine dials out to RPA Control, which carries the runs of n8n to it: it has no Connection Line.' -and @($shown | Where-Object { $_ -like '*rpa-runner://*' }).Count -eq 0) 'rpa connection prints no Connection Line'
  Wait-Online $MachineName
  Assert-LoopbackOnly 'after rpa enroll'

  # ---- 5. A first install through RPA Control (Install-Rpa.ps1 -ControlUrl), after that install and its data are gone
  $said = @(& $winPs -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Install 'Uninstall-Rpa.ps1') 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  $said | ForEach-Object { Write-Host "  | $_" }
  Assert ($code -eq 0) "Uninstall-Rpa.ps1 exits 0 (it was $code)"
  Assert (@($said | Where-Object { $_ -like '*RPA Control: this machine no longer connects.*' }).Count -eq 1) 'the uninstall says that the machine no longer connects to RPA Control'
  $said = @(& $winPs -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Package 'Uninstall-Rpa.ps1') -RemoveData 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  $said | ForEach-Object { Write-Host "  | $_" }
  Assert ($code -eq 0 -and -not (Test-Path -LiteralPath $data)) "Uninstall-Rpa.ps1 -RemoveData exits 0 (it was $code) and the data directory, connection.json in it, is gone"

  # First with a made-up token of the token's form (not a secret), which RPA Control refuses at the last step: the undo
  # removes the user and the data directory the run made, so the same command with a good token then installs.
  Write-SecretFile "$Work\enrollment-token" ('rpa_et_' + ('A' * 43))
  $started = Get-Date
  $global:LASTEXITCODE = 0
  $said = @(& $winPs -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Package 'Install-Rpa.ps1') -User $OutboundUser -ControlUrl $controlUrl -EnrollmentTokenFile "$Work\enrollment-token" -Name $OutboundName -Force 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  $said | ForEach-Object { Write-Host "  | $_" }
  Write-Host ("  the refused install took {0:n0} s" -f ((Get-Date) - $started).TotalSeconds)
  Assert ($code -eq 1 -and @($said | Where-Object { $_ -like 'The step "enroll this machine with RPA Control" failed: *token_invalid. The enrollment token is unknown, expired or used up.*' }).Count -eq 1) "an install with a made-up token fails at its last step, RPA Control refusing the token (exit code $code)"
  Assert ($said -contains "  undo: remove the user $OutboundUser, which this run created" -and $said -contains "  undo: remove $data, which this run created") 'its undo removes the user and the data directory the run made'
  Assert ($said -contains 'The install did not finish. Fix the cause and run Install-Rpa.ps1 again with the same parameters.') 'it ends with the advice to run it again'
  $userThere = $true
  try { $null = [Security.Principal.NTAccount]::new($OutboundUser).Translate([Security.Principal.SecurityIdentifier]) } catch { $userThere = $false }
  Assert (-not (Test-Path -LiteralPath $data) -and -not $userThere) "the data directory and the user $OutboundUser are gone"
  Write-SecretFile "$Work\enrollment-token" $installToken

  $started = Get-Date
  $global:LASTEXITCODE = 0
  $said = @(& $winPs -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Package 'Install-Rpa.ps1') -User $OutboundUser -ControlUrl $controlUrl -EnrollmentTokenFile "$Work\enrollment-token" -Name $OutboundName -Force 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  Remove-Item -LiteralPath "$Work\enrollment-token"
  $said | ForEach-Object { Write-Host "  | $_" }
  Write-Host ("  the install took {0:n0} s" -f ((Get-Date) - $started).TotalSeconds)
  Assert ($code -eq 0) "Install-Rpa.ps1 -ControlUrl -EnrollmentTokenFile -Name exits 0 (it was $code)"
  Assert (@($said | Where-Object { $_ -like "*This machine is enrolled with RPA Control as $OutboundName in pool $Pool (machine id *)." }).Count -eq 1) "its last step enrolled the machine as $OutboundName"
  $installLog = [IO.File]::ReadAllText((Join-Path $Install 'install.log'))
  $supervisorLog = [string](Get-Content -Raw -LiteralPath (Join-Path $data 'supervisor\supervisor.log') -ErrorAction SilentlyContinue)
  $leaked = ($said -join "`n").Contains($installToken) -or $installLog.Contains($installToken) -or $supervisorLog.Contains($installToken)
  $installToken = $null
  Assert (-not $leaked) "neither what the install says, install.log nor the supervisor's log holds the enrollment token"
  Assert (@(Get-NetFirewallRule -Name 'RPA-*' -ErrorAction SilentlyContinue).Count -eq 0) 'the install made no RPA-* firewall rule'
  $record = Get-Content -Raw -LiteralPath (Join-Path $Install 'install.json') -Encoding UTF8 | ConvertFrom-Json
  Assert ($record.connection -eq 'outbound' -and $record.mode -eq 'unattended' -and $record.user -eq $OutboundUser) 'install.json records an unattended install that dials out'
  Assert ((@($record.listenAddresses) -join ',') -eq '127.0.0.1') 'install.json has the RPA Supervisor listen on 127.0.0.1 only'
  Wait-Online $OutboundName
  Assert-LoopbackOnly 'install with -ControlUrl'

  # The new install's policy allows no app yet: the two demo apps, as for the install before. Then no session of the
  # new bot user is left from the install's first sign-in, so the run's session is the supervisor's own.
  $output = @('n' | & (Join-Path $Install 'runner\RpaPolicy.exe') apply (Join-Path $Workspace 'desktop\installer\test\ci-policy-change.json') --yes)
  Assert ($LASTEXITCODE -eq 0) 'RpaPolicy.exe allows the two demo apps'
  $quser = Join-Path ([Environment]::SystemDirectory) 'quser.exe'
  function Get-BotSessions { $ErrorActionPreference = 'Continue'; @(& $quser $OutboundUser 2>$null | Select-Object -Skip 1 | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) }
  foreach ($session in Get-BotSessions) {
    if ($session -match '\s(\d+)\s+(Active|Disc)\s') { & (Join-Path ([Environment]::SystemDirectory) 'logoff.exe') $Matches[1] }
  }
  for ($i = 0; $i -lt 60 -and (Get-BotSessions).Count -gt 0; $i++) { Start-Sleep -Seconds 1 }
  Assert ((Get-BotSessions).Count -eq 0) "$OutboundUser has no session"
  $global:LASTEXITCODE = 0

  # ---- 6. The scenario as an n8n worker, through RPA Control
  $env:RPA_CONTROL_CLIENT_KEY = $clientKey
  $env:RPA_SCENARIO_OTHER_SESSION = '1'
  & dotnet $Scenario --control $controlUrl --pool $Pool `
    --app (Join-Path $Install 'erp-demo\v1\ErpDemo.exe') --app-v2 (Join-Path $Install 'erp-demo\v2\ErpDemo.exe') --out "$Out\control-scenario"
  $code = $LASTEXITCODE
  $env:RPA_CONTROL_CLIENT_KEY = $null
  $log = Get-Content (Join-Path $data 'supervisor\supervisor.log') -ErrorAction SilentlyContinue
  $log | Select-Object -Last 30 | ForEach-Object { Write-Host "  log | $_" }
  Assert ($code -eq 0) "the protocol scenario passes through RPA Control (exit code $code)"
  Assert ([bool]($log | Select-String 'The data channel [0-9a-f]+ is open\.')) 'the supervisor served the run on a data channel'
  Assert (-not ($log -join "`n").Contains($clientKey)) 'the supervisor log holds no client key'
  exit 0
} finally {
  Stop-CiControl $control $Work
}
