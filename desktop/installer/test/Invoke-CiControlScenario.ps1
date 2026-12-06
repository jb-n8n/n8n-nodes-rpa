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
#      Both runs reach RPA Control through a forward proxy that asks for a user name and password
#      (forward-proxy.mjs on 127.0.0.1:18128, tunnels to 127.0.0.1:8443 only), with -Proxy, -ProxyCredentialFile and
#      the test CA pinned with -ControlCa. Before them, an install without the proxy's credentials and one with another
#      CA pinned are refused by the reach check before anything changes (HTTP 407; the pinned CA). Afterwards rpa
#      status and the supervisor's log name the route and the pin, the proxy carried the supervisor's tunnels (the
#      machine leg and, in step 6, the data channel), and no output, log or connection.json holds the proxy's password.
#      5b. On that enrolled machine: rpa enroll with a valid token is refused (name_taken, the advice names rpa
#      set-route, the key it made is removed or said to stay, nothing changed); rpa set-route without -ControlCa is
#      refused (the machine pins a CA, nothing changed); rpa set-route with a wrong proxy
#      password is refused by its check (nothing written, the supervisor not restarted, still online); then the
#      proxy's password changes, rpa set-route gives the new one, and the same machine (name and machine id) is online
#      again through the proxy, without a token. Then rpa set-route -ProxyFile with a PAC file's URL that holds a
#      made-up key in its query, at a port where nothing listens: refused by its check, nothing changed, and the key in
#      no output, log or connection.json (and, as a planted value, in no PowerShell log and no command line).
#   6. The scenario as an n8n worker against that install: the worker leg with the client key, RPA Control's ready, then
#      every step goes worker -> RPA Control -> supervisor (which signs the bot user in) -> runner and back.
#   6b. The hand-over from run to run on that machine (the scenario's --handover): Notepad allowed (ci-policy-notepad.json;
#      the scenario above checks that the policy refuses it), then three runs back to back, the second and third waiting
#      in RPA Control's line, each leaving Notepad with unsaved text, which the runner stops after its close wait. Every
#      run is done, none is answered runner_busy, each begins within seconds of the one before, and the runner's log
#      shows Notepad stopped each time.
#   7. RpaSupervisor.exe drain on that machine, idle after the scenario: it says the machine can be stopped (exit 0)
#      and RPA Control lists it busy; drain --cancel (exit 0) makes it free again.
#
# Secrets (database passwords, the admin key) are files under -Work only the job's account uses; none is put on a
# command line. With -Logging (the folder Enable-CiPowerShellLogging of CiPowerShellLogging.ps1 turned PowerShell's
# logging on with), the enrollment tokens and the proxy's user name and password are planted values there, for the
# workflow's later check of PowerShell's logs, and this script's process, which holds them in commands of its own, is
# left out of that check. Every process started here is stopped in the finally block. Exit code: the scenario's, or 1 when a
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
  [string]$Pool = 'ci',
  [string]$Logging = ''
)
$ErrorActionPreference = 'Stop'
# Assert, New-Secret, Write-SecretFile, and RPA Control with its TLS front and test CA (steps 1 and 2).
. (Join-Path $PSScriptRoot 'CiControl.ps1')
. (Join-Path $PSScriptRoot 'CiPowerShellLogging.ps1')
if ($Logging) { Add-CiHarnessProcess $Logging $PID }
function Add-Planted([string]$Label, [string]$Value) { if ($Logging) { Add-CiPlantedValue $Logging $Label $Value } }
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
# The files handed to the installer (the CA, the token, the proxy's credentials) are taken only from a folder that only
# administrators can change: -Work is one (Get-RpaFilePlaceProblem).
& (Join-Path $env:SystemRoot 'System32\icacls.exe') $Work /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE) { throw "icacls could not make $Work a folder only administrators can change" }
try {
  # ---- 1 and 2. PostgreSQL, RPA Control, the test CA and the TLS front
  Start-CiControl $control $Work $Out $Workspace

  # ---- 3. A token and a client key through the admin API
  $made = Invoke-CiAdmin $control '/v1/admin/tokens' -Method Post -Body @{ pool = $Pool; uses = 1; hours = 1 }
  $token = $made.token
  Write-Host "::add-mask::$token"
  Assert ($token -like 'rpa_et_*') "an enrollment token for pool $Pool"
  $made = Invoke-CiAdmin $control '/v1/admin/tokens' -Method Post -Body @{ pool = $Pool; uses = 1; hours = 1 }
  $installToken = $made.token
  Write-Host "::add-mask::$installToken"
  Assert ($installToken -like 'rpa_et_*' -and $installToken -ne $token) "a second enrollment token for pool $Pool, for the install"
  Write-SecretFile "$Work\enrollment-token" $installToken
  Add-Planted 'the enrollment token rpa enroll reads on its input' $token
  Add-Planted 'the enrollment token in -EnrollmentTokenFile' $installToken
  $made = Invoke-CiAdmin $control '/v1/admin/client-keys' -Method Post -Body @{ name = 'ci-scenario'; pools = @($Pool); queues = @() }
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

  # From here on RPA Control is reached through a forward proxy that asks for a user name and password, as a company's
  # proxy does, with the test CA pinned. The proxy's password is a secret: in files under -Work only, never on a
  # command line.
  $proxyAddress = '127.0.0.1:18128'
  $proxyUrl = "http://$proxyAddress"
  $proxyPassword = Start-CiProxy $control $Work $Out $Workspace $proxyAddress
  Add-Planted 'the proxy''s password in -ProxyCredentialFile' $proxyPassword
  Add-Planted 'the proxy''s user name in -ProxyCredentialFile' 'rpa-ci-proxy'
  function Get-ProxyLines { @(Get-Content -LiteralPath "$Out\forward-proxy.log" -ErrorAction SilentlyContinue) }
  # Another root CA, to pin in place of the one RPA Control's certificate chains to.
  $now = [DateTimeOffset]::UtcNow
  $otherKey = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve+NamedCurves]::nistP256)
  $otherRequest = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=RPA CI other CA', $otherKey, [Security.Cryptography.HashAlgorithmName]::SHA256)
  $otherRequest.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $false, 0, $true))
  [IO.File]::WriteAllText("$Work\other-ca.pem", $otherRequest.CreateSelfSigned($now.AddDays(-1), $now.AddDays(2)).ExportCertificatePem())
  $proxyLeaked = { param([string]$text) $text.Contains($proxyPassword) }

  # The reach check refuses before anything changes: the proxy's credentials missing (HTTP 407), and another CA pinned.
  Write-SecretFile "$Work\enrollment-token" ('rpa_et_' + ('A' * 43))
  foreach ($case in @(
      @{ What = 'without the proxy''s credentials'; Arguments = @('-ControlCa', "$Work\ca.cer"); Expected = '*HTTP 407*' }
      @{ What = 'with another CA pinned'; Arguments = @('-ProxyCredentialFile', "$Work\proxy-credential", '-ControlCa', "$Work\other-ca.pem"); Expected = '*pinned for this machine*' }
    )) {
    $global:LASTEXITCODE = 0
    $arguments = $case.Arguments
    $said = @(& $winPs -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Package 'Install-Rpa.ps1') -User $OutboundUser -ControlUrl $controlUrl -EnrollmentTokenFile "$Work\enrollment-token" -Name $OutboundName -Proxy $proxyUrl @arguments -Force 2>&1 | ForEach-Object { "$_" })
    $code = $LASTEXITCODE
    $said | ForEach-Object { Write-Host "  | $_" }
    Assert ($code -eq 1 -and @($said | Where-Object { $_ -like "RPA Control could not be reached at $controlUrl ($($case.Expected)" }).Count -eq 1 -and $said -contains 'Nothing was changed.') "an install $($case.What) is refused by the reach check (exit code $code)"
    Assert (-not (Test-Path -LiteralPath $data) -and -not (& $proxyLeaked ($said -join "`n"))) "nothing was made, and what it says holds no proxy password ($($case.What))"
  }
  Assert (@(Get-ProxyLines | Where-Object { $_ -eq "CONNECT ${public}: 407 no credentials" }).Count -ge 1) 'the proxy asked the check without credentials to sign in'

  # First with a made-up token of the token's form (not a secret), which RPA Control refuses at the last step: the undo
  # removes the user and the data directory the run made, so the same command with a good token then installs.
  $route = @('-Proxy', $proxyUrl, '-ProxyCredentialFile', "$Work\proxy-credential", '-ControlCa', "$Work\ca.cer")
  $started = Get-Date
  $global:LASTEXITCODE = 0
  $said = @(& $winPs -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Package 'Install-Rpa.ps1') -User $OutboundUser -ControlUrl $controlUrl -EnrollmentTokenFile "$Work\enrollment-token" -Name $OutboundName @route -Force 2>&1 | ForEach-Object { "$_" })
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
  $said = @(& $winPs -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Package 'Install-Rpa.ps1') -User $OutboundUser -ControlUrl $controlUrl -EnrollmentTokenFile "$Work\enrollment-token" -Name $OutboundName @route -Force 2>&1 | ForEach-Object { "$_" })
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
  # The route: through the proxy, signed in, the CA pinned, said by rpa status and the supervisor's log, and taken.
  $viaProxy = "through the proxy $proxyAddress set for this machine, with the user name and password set with it"
  $status = @(& (Join-Path $Install 'rpa.cmd') status 2>&1 | ForEach-Object { "$_" })
  $status | ForEach-Object { Write-Host "  status | $_" }
  Assert ($status -contains "The connection to RPA Control goes $viaProxy.") 'rpa status says the connection goes through the proxy given at the install, signed in'
  Assert (@($status | Where-Object { $_ -like "RPA Control's certificate must chain to the CA pinned for this machine (SHA-256 *); the Windows trust store is not used." }).Count -eq 1) 'rpa status says the certificate must chain to the pinned CA'
  # Whether Windows TLS has a post-quantum hybrid group on: read with Get-TlsEccCurve (rpa.cmd typed in PowerShell 7,
  # as here), never changed. The runner image's setting is whatever Windows ships, so only that the line is read.
  $pq = @($status | Where-Object { $_ -like 'Post-quantum key exchange (Windows TLS): *' })
  Assert ($pq.Count -eq 1 -and $pq[0] -notlike '*could not be read*') "rpa status says whether Windows TLS has post-quantum key exchange on ($($pq -join ' | '))"
  $supervisorLog = [string](Get-Content -Raw -LiteralPath (Join-Path $data 'supervisor\supervisor.log') -ErrorAction SilentlyContinue)
  Assert ($supervisorLog.Contains("goes $viaProxy.") -and $supervisorLog.Contains('must chain to the CA pinned for this machine')) "the supervisor's log names the route and the pinned CA"
  $tunnels = @(Get-ProxyLines | Where-Object { $_ -eq "CONNECT ${public}: tunnel" }).Count
  Assert ($tunnels -ge 3) "the proxy carried the reach check, the enrollment and the supervisor's machine leg ($tunnels tunnels)"
  $connectionText = [IO.File]::ReadAllText((Join-Path $data 'connection.json'))
  Assert ($connectionText -match '"proxy":\s*"http://127\.0\.0\.1:18128/?"' -and $connectionText -match '"proxyCredential":' -and $connectionText -match '"ca":') 'connection.json holds the proxy, its protected credential and the pinned CA'
  $leaked = (& $proxyLeaked ($said -join "`n")) -or (& $proxyLeaked ($status -join "`n")) -or (& $proxyLeaked $installLog) -or (& $proxyLeaked $supervisorLog) -or (& $proxyLeaked $connectionText) -or $connectionText.Contains('rpa-ci-proxy')
  Assert (-not $leaked) "neither what the install and rpa status say, install.log, the supervisor's log nor connection.json holds the proxy's user name or password in clear"

  # ---- 5b. The enrolled machine's route changed without an enrollment (rpa set-route), and rpa enroll on it refused
  $machine = Wait-CiMachineOnline $control $OutboundName
  $before = [IO.File]::ReadAllText((Join-Path $data 'connection.json')) | ConvertFrom-Json
  Assert ($machine.machineId -eq $before.machineId) "RPA Control lists $OutboundName with the machine id of connection.json"
  $rpaCmd = Join-Path $Install 'rpa.cmd'
  # rpa enroll on the enrolled machine, with a valid token: RPA Control refuses the name to a new key, the advice
  # names rpa set-route, the key the refused enrollment made is removed (or said to stay), and nothing changed.
  $againToken = New-CiToken $control $Pool
  $said = @($againToken | & $rpaCmd enroll -ControlUrl $controlUrl -Name $OutboundName @route 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  $leaked = ($said -join "`n").Contains($againToken)
  $againToken = $null
  $said | ForEach-Object { Write-Host "  | $_" }
  Assert ($code -eq 1 -and @($said | Where-Object { $_ -like "*refused the enrollment as ${OutboundName}: HTTP 409 name_taken.*" }).Count -eq 1) "rpa enroll on the enrolled machine is refused with name_taken (exit code $code)"
  Assert (@($said | Where-Object { $_ -like "This machine is enrolled with RPA Control already. If $OutboundName is the name it is enrolled under: *run rpa set-route*" }).Count -eq 1) 'its advice is rpa set-route, or releasing the name first'
  Assert (@($said | Where-Object { $_ -like 'Removed the machine key rpa-machine-* from the Windows key store again: no enrollment uses it.' -or $_ -like 'The machine key rpa-machine-* could not be removed from the Windows key store (*). It stays there, unused: no enrollment uses it.' }).Count -eq 1) 'the key the refused enrollment made is removed, or said to stay'
  Assert (-not $leaked) 'what rpa enroll says holds no token'
  Assert ([IO.File]::ReadAllText((Join-Path $data 'connection.json')) -eq $connectionText) 'connection.json is as it was'

  # The proxy's password changes, as a company changes it. First a wrong one: RPA Control is not reached by that
  # route, nothing is written, the supervisor is not restarted and the machine stays online.
  $newPassword = New-Secret
  $wrongPassword = New-Secret
  # Both go to rpa set-route in -ProxyCredentialFile: planted values, for the check of PowerShell's logs afterwards.
  Add-Planted 'the proxy''s new password in rpa set-route -ProxyCredentialFile' $newPassword
  Add-Planted 'a wrong proxy password in rpa set-route -ProxyCredentialFile' $wrongPassword
  Write-SecretFile "$Work\proxy-credential-wrong" "rpa-ci-proxy`r`n$wrongPassword`r`n"
  Write-SecretFile "$Work\proxy-credential-new" "rpa-ci-proxy`r`n$newPassword`r`n"
  $supervisorProcess = (Get-CimInstance Win32_Service -Filter "Name = 'RPA Supervisor'").ProcessId
  # The machine pins the test CA: rpa set-route without -ControlCa is refused before anything is read or checked.
  $said = @(& $rpaCmd set-route -Proxy $proxyUrl -ProxyCredentialFile "$Work\proxy-credential-new" 2>&1 | ForEach-Object { "$_" }); Assert ($LASTEXITCODE -eq 2 -and @($said | Where-Object { $_ -like "This machine pins RPA Control's CA (SHA-256 *): give -ControlCa with the CA to pin*Nothing was changed." }).Count -eq 1 -and [IO.File]::ReadAllText((Join-Path $data 'connection.json')) -eq $connectionText) "rpa set-route without -ControlCa on the pinned machine is refused and changes nothing (exit code $LASTEXITCODE)"
  $global:LASTEXITCODE = 0
  $said = @(& $rpaCmd set-route -Proxy $proxyUrl -ProxyCredentialFile "$Work\proxy-credential-wrong" -ControlCa "$Work\ca.cer" 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  $said | ForEach-Object { Write-Host "  | $_" }
  Assert ($code -eq 1 -and @($said | Where-Object { $_ -like "RPA Control at $public could not be reached by the route given: *HTTP 407*" }).Count -eq 1 -and $said -contains 'Nothing was changed: this machine keeps the route it had, and the RPA Supervisor was not restarted.') "rpa set-route with a wrong proxy password is refused by the check (exit code $code)"
  Assert ([IO.File]::ReadAllText((Join-Path $data 'connection.json')) -eq $connectionText) 'connection.json is as it was'
  Assert ($supervisorProcess -and $supervisorProcess -eq (Get-CimInstance Win32_Service -Filter "Name = 'RPA Supervisor'").ProcessId) 'the RPA Supervisor was not restarted'
  $still = Wait-CiMachineOnline $control $OutboundName
  Assert ($still.machineId -eq $before.machineId) "$OutboundName is still online, with the same machine id"

  # Then the proxy takes only the new password, and rpa set-route gives it: the same machine is online again through
  # the proxy with the new password, under the same name and id, and no token was used.
  Write-SecretFile "$Work\proxy-users" "rpa-ci-proxy`n$newPassword`n"
  $logBefore = @(Get-Content -LiteralPath (Join-Path $data 'supervisor\supervisor.log')).Count
  $tunnelsBefore = @(Get-ProxyLines | Where-Object { $_ -eq "CONNECT ${public}: tunnel" }).Count
  $global:LASTEXITCODE = 0
  $said = @(& $rpaCmd set-route -Proxy $proxyUrl -ProxyCredentialFile "$Work\proxy-credential-new" -ControlCa "$Work\ca.cer" 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  $said | ForEach-Object { Write-Host "  | $_" }
  Assert ($code -eq 0) "rpa set-route with the new proxy password exits 0 (it was $code)"
  # The proxy's address went to the program on its input; it is no secret, so what the program says shows it.
  Assert ($said -contains "Proxy: $proxyUrl/, as before." -and $said -contains "The proxy's user name and password: the ones given now, kept protected for this machine (DPAPI)." -and @($said | Where-Object { $_ -like "RPA Control's certificate: must chain to the pinned CA (SHA-256 *), as before." }).Count -eq 1) 'it says what changed: the proxy and the CA stay, the credentials are new'
  Assert ($said -contains "This is the same machine: its name, its machine id $($before.machineId) and its key in RPA Control stay as they are, and no enrollment token was used.") 'it says the machine is the same machine'
  Assert ($said -contains 'The RPA Supervisor was restarted and connects to RPA Control by the new route.') 'it restarted the RPA Supervisor'
  $after = [IO.File]::ReadAllText((Join-Path $data 'connection.json'))
  $afterSettings = $after | ConvertFrom-Json
  Assert ($afterSettings.url -eq $before.url -and $afterSettings.machineId -eq $before.machineId -and $afterSettings.keyName -eq $before.keyName -and $afterSettings.proxy -eq $before.proxy -and $afterSettings.ca -eq $before.ca) 'connection.json keeps the URL, the machine id, the key, the proxy and the CA'
  Assert ($afterSettings.proxyCredential -and $afterSettings.proxyCredential -ne $before.proxyCredential) 'connection.json holds the new credential, protected'
  # Connected again after the restart: a new welcome in the supervisor's log, through the proxy with the new password.
  $welcomed = $false
  for ($i = 0; $i -lt 90 -and -not $welcomed; $i++) {
    Start-Sleep -Seconds 1
    $welcomed = @(Get-Content -LiteralPath (Join-Path $data 'supervisor\supervisor.log') | Select-Object -Skip $logBefore | Where-Object { $_ -like "*The RPA Supervisor is connected to RPA Control at $public as $OutboundName in pool $Pool.*" }).Count -gt 0
  }
  Assert $welcomed "the restarted RPA Supervisor is connected again as $OutboundName"
  $again = Wait-CiMachineOnline $control $OutboundName
  Assert ($again.machineId -eq $before.machineId) "$OutboundName is online again with the same machine id"
  Assert (@(Get-ProxyLines | Where-Object { $_ -eq "CONNECT ${public}: tunnel" }).Count -gt $tunnelsBefore) 'the check and the new machine leg went through the proxy, which takes only the new password now'
  $supervisorLog = [string](Get-Content -Raw -LiteralPath (Join-Path $data 'supervisor\supervisor.log'))
  $leaked = ($said -join "`n").Contains($newPassword) -or $after.Contains($newPassword) -or $supervisorLog.Contains($newPassword)
  Assert (-not $leaked) "neither what rpa set-route says, connection.json nor the supervisor's log holds the new proxy password"
  $connectionText = $after
  Remove-Item -LiteralPath "$Work\proxy-credential-wrong", "$Work\proxy-credential-new"

  # A PAC file's URL with a key in its query, given in a file (-ProxyFile) as the proxy guide says, so that it is on no
  # command line: a planted value, which the check of PowerShell's logs afterwards looks for in the event logs, the
  # transcripts and the command line of every process started since. Nothing listens at its port, so RPA Control is not
  # reached by that route: nothing is written and the RPA Supervisor is not restarted.
  $pacKey = 'rpa-ci-pac-key-' + [guid]::NewGuid().ToString('N')
  Add-Planted 'the key in a PAC file''s URL in rpa set-route -ProxyFile' $pacKey
  Write-SecretFile "$Work\proxy-pac-url" "http://127.0.0.1:9/proxy.pac?key=$pacKey`r`n"
  $supervisorProcess = (Get-CimInstance Win32_Service -Filter "Name = 'RPA Supervisor'").ProcessId
  $global:LASTEXITCODE = 0
  $said = @(& $rpaCmd set-route -ProxyFile "$Work\proxy-pac-url" -ControlCa "$Work\ca.cer" 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  Remove-Item -LiteralPath "$Work\proxy-pac-url"
  $said | ForEach-Object { Write-Host "  | $_" }
  Assert ($code -eq 1 -and @($said | Where-Object { $_ -like "RPA Control at $public could not be reached by the route given: *" }).Count -eq 1 -and $said -contains 'Nothing was changed: this machine keeps the route it had, and the RPA Supervisor was not restarted.') "rpa set-route -ProxyFile with a PAC file that cannot be fetched is refused by its check (exit code $code)"
  Assert ([IO.File]::ReadAllText((Join-Path $data 'connection.json')) -eq $connectionText) 'connection.json is as it was'
  Assert ($supervisorProcess -and $supervisorProcess -eq (Get-CimInstance Win32_Service -Filter "Name = 'RPA Supervisor'").ProcessId) 'the RPA Supervisor was not restarted'
  $supervisorLog = [string](Get-Content -Raw -LiteralPath (Join-Path $data 'supervisor\supervisor.log'))
  $installLog = [IO.File]::ReadAllText((Join-Path $Install 'install.log'))
  $leaked = ($said -join "`n").Contains($pacKey) -or $supervisorLog.Contains($pacKey) -or $installLog.Contains($pacKey) -or $connectionText.Contains($pacKey)
  Assert (-not $leaked) "neither what rpa set-route says, the supervisor's log, install.log nor connection.json holds the PAC file's key"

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
  $after = @(Get-ProxyLines | Where-Object { $_ -eq "CONNECT ${public}: tunnel" }).Count
  Assert ($after -gt $tunnels) "the data channels went through the proxy too ($($after - $tunnels) more tunnels)"
  Assert (-not (& $proxyLeaked ($log -join "`n"))) "the supervisor log holds no proxy password"
  Assert (-not ($log -join "`n").Contains($clientKey)) 'the supervisor log holds no client key'

  # ---- 6b. Three runs back to back on that machine, each leaving Notepad with unsaved text
  # Notepad answers the runner's close request with its question whether to save, so the runner stops it after its close
  # wait (3 s), and RPA Control gives the machine to the next waiting run while that is going on. The bot user is signed
  # out first, so that the runner of the next sign-in reads the policy that allows Notepad.
  $notepad = Join-Path ([Environment]::SystemDirectory) 'notepad.exe'
  $output = @('n' | & (Join-Path $Install 'runner\RpaPolicy.exe') apply (Join-Path $Workspace 'desktop\installer\test\ci-policy-notepad.json') --yes)
  Assert ($LASTEXITCODE -eq 0) 'RpaPolicy.exe allows Notepad'
  foreach ($session in Get-BotSessions) {
    if ($session -match '\s(\d+)\s+(Active|Disc)\s') { & (Join-Path ([Environment]::SystemDirectory) 'logoff.exe') $Matches[1] }
  }
  for ($i = 0; $i -lt 60 -and (Get-BotSessions).Count -gt 0; $i++) { Start-Sleep -Seconds 1 }
  Assert ((Get-BotSessions).Count -eq 0) "$OutboundUser has no session before the hand-over runs"
  $global:LASTEXITCODE = 0
  # runner.log and its earlier days (runner-<date>.log), not the runner's console output, which starts again with it.
  function Get-NotepadStops { @(Get-ChildItem -LiteralPath (Join-Path $data 'logs') -Filter 'runner*.log' -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'runner.log' -or $_.Name -match '^runner-\d+\.log$' } | ForEach-Object { Get-Content -LiteralPath $_.FullName -ErrorAction SilentlyContinue } | Select-String 'did not close in 3 seconds and was stopped').Count }
  $stopsBefore = Get-NotepadStops
  $env:RPA_CONTROL_CLIENT_KEY = $clientKey
  & dotnet $Scenario --control $controlUrl --pool $Pool --handover $notepad --out "$Out\control-handover"
  $code = $LASTEXITCODE
  $env:RPA_CONTROL_CLIENT_KEY = $null
  Get-Content (Join-Path $data 'supervisor\supervisor.log') -ErrorAction SilentlyContinue | Select-Object -Last 20 | ForEach-Object { Write-Host "  log | $_" }
  Assert ($code -eq 0) "three runs back to back on $OutboundName are done, none answered runner_busy, each began within seconds of the one before (exit code $code)"
  # The last run's stop is logged after its close wait (3 seconds), so it can come after the scenario has ended.
  $stops = (Get-NotepadStops) - $stopsBefore
  for ($i = 0; $i -lt 15 -and $stops -lt 3; $i++) { Start-Sleep -Seconds 1; $stops = (Get-NotepadStops) - $stopsBefore }
  Assert ($stops -ge 3) "the runner's log shows Notepad stopped after the close wait in each run ($stops times), so each hand-over came during a close-down"

  # ---- 7. Taking the machine out of work: RpaSupervisor.exe drain, then drain --cancel
  $supervisorExe = Join-Path $Install 'runner\RpaSupervisor.exe'
  function Get-Busy { [bool](@((Invoke-CiAdmin $control '/v1/admin/machines').machines | Where-Object { $_.name -eq $OutboundName }) | Select-Object -First 1).busy }
  $global:LASTEXITCODE = 0
  $said = @(& $supervisorExe drain --timeout 300 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  $said | ForEach-Object { Write-Host "  | $_" }
  Assert ($code -eq 0 -and $said -contains 'This machine is drained: no run is in progress and it takes no new run, so it can be stopped now.') "RpaSupervisor.exe drain says the machine can be stopped (exit code $code)"
  $busy = $false
  for ($i = 0; $i -lt 30 -and -not $busy; $i++) { Start-Sleep -Seconds 1; $busy = Get-Busy }
  Assert $busy "RPA Control lists $OutboundName as busy while it drains"
  $global:LASTEXITCODE = 0
  $said = @(& $supervisorExe drain --cancel 2>&1 | ForEach-Object { "$_" })
  $code = $LASTEXITCODE
  $said | ForEach-Object { Write-Host "  | $_" }
  Assert ($code -eq 0 -and $said -contains 'The drain is cancelled: this machine takes runs again.') "RpaSupervisor.exe drain --cancel ends the drain (exit code $code)"
  for ($i = 0; $i -lt 30 -and $busy; $i++) { Start-Sleep -Seconds 1; $busy = Get-Busy }
  Assert (-not $busy) "RPA Control lists $OutboundName as free again"
  exit 0
} finally {
  Stop-CiControl $control $Work
}
