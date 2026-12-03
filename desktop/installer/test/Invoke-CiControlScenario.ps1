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
function Assert([bool]$ok, [string]$what) { if (-not $ok) { throw "FAILED: $what" }; Write-Host "ok: $what" }
function New-Secret([string]$prefix = '') {
  $bytes = [byte[]]::new(32); [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $secret = $prefix + [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  Write-Host "::add-mask::$secret"
  $secret
}
function Write-SecretFile([string]$path, [string]$text) { [IO.File]::WriteAllText($path, $text, [Text.UTF8Encoding]::new($false)) }
# Waits up to 90 s until RPA Control lists the machine as active and online (the supervisor dialed out and was welcomed).
function Wait-Online([string]$name) {
  $online = $null
  for ($i = 0; $i -lt 90 -and -not $online; $i++) {
    Start-Sleep -Seconds 1
    $online = @((Invoke-RestMethod -Uri "$admin/v1/admin/machines" -Headers $headers).machines | Where-Object { $_.name -eq $name -and $_.online -and $_.status -eq 'active' }) | Select-Object -First 1
  }
  Get-Content (Join-Path $data 'supervisor\supervisor.log') -ErrorAction SilentlyContinue | Select-Object -Last 20 | ForEach-Object { Write-Host "  log | $_" }
  Assert ($null -ne $online) "$name is enrolled, active and online on RPA Control (the supervisor dialed out and was welcomed)"
}
# Nothing listens on the runner's public or inner port but on the loopback, and the RPA Supervisor listens on
# 127.0.0.1 at the public one.
function Assert-LoopbackOnly([string]$when) {
  $listening = @(Get-NetTCPConnection -State Listen -LocalPort 8765, 18765 -ErrorAction SilentlyContinue)
  $listening | ForEach-Object { Write-Host "  listening: $($_.LocalAddress):$($_.LocalPort)" }
  Assert (@($listening | Where-Object { '127.0.0.1', '::1' -notcontains $_.LocalAddress }).Count -eq 0) "nothing listens on port 8765 or 18765 but on the loopback ($when)"
  Assert (@($listening | Where-Object { $_.LocalAddress -eq '127.0.0.1' -and $_.LocalPort -eq 8765 }).Count -ge 1) "the RPA Supervisor listens on 127.0.0.1:8765 ($when)"
}
$winPs = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

$public = '127.0.0.1:8443'
$controlUrl = "https://$public"
$admin = 'http://127.0.0.1:8081'
$data = Join-Path $env:ProgramData 'RPA Runner'
$controlDir = Join-Path $Workspace 'images\control'
New-Item -ItemType Directory -Force $Work, $Out | Out-Null
$processes = @()
$caThumbprint = $null
try {
  # ---- 1. PostgreSQL and RPA Control
  $postgres = Get-Service -Name 'postgresql*' | Select-Object -First 1
  Assert ($null -ne $postgres -and $env:PGBIN) 'the hosted image has a PostgreSQL service and PGBIN'
  Set-Service -Name $postgres.Name -StartupType Manual
  Start-Service -Name $postgres.Name
  $psql = Join-Path $env:PGBIN 'psql.exe'
  $ownerPassword = New-Secret; $appPassword = New-Secret
  Write-SecretFile "$Work\owner-password" $ownerPassword
  Write-SecretFile "$Work\app-password" $appPassword
  # As the image's superuser (PGUSER and PGPASSWORD of the image); the SQL comes on the input, never the command line.
  @"
CREATE ROLE rpa_control_owner LOGIN PASSWORD '$ownerPassword' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE rpa_control_app LOGIN PASSWORD '$appPassword' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE DATABASE rpa_control OWNER rpa_control_owner;
REVOKE ALL ON DATABASE rpa_control FROM PUBLIC;
GRANT CONNECT ON DATABASE rpa_control TO rpa_control_app;
\connect rpa_control
ALTER DEFAULT PRIVILEGES FOR ROLE rpa_control_owner GRANT USAGE ON SCHEMAS TO rpa_control_app;
ALTER DEFAULT PRIVILEGES FOR ROLE rpa_control_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rpa_control_app;
"@ | & $psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -d postgres -q -f -
  Assert ($LASTEXITCODE -eq 0) 'the roles and the database rpa_control are made'
  $ownerPassword = $null; $appPassword = $null
  # RPA Control refuses PGPASSWORD in its environment (a secret in the environment).
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue

  Push-Location $controlDir
  try {
    & npm ci --ignore-scripts --no-audit --no-fund
    Assert ($LASTEXITCODE -eq 0) 'npm ci in images/control'
  } finally { Pop-Location }

  $adminKey = New-Secret 'rpa_ak_'
  Write-SecretFile "$Work\admin-key" $adminKey
  $env:RPA_CONTROL_PUBLIC_HOSTS = $public
  $env:RPA_CONTROL_SERVICE_LISTEN = '127.0.0.1:8080'
  $env:RPA_CONTROL_ADMIN_LISTEN = '127.0.0.1:8081'
  $env:RPA_CONTROL_DATABASE_URL = 'postgres://rpa_control_owner@127.0.0.1:5432/rpa_control'
  $env:RPA_CONTROL_DATABASE_PASSWORD_FILE = "$Work\owner-password"
  & node --disable-sigusr1 (Join-Path $controlDir 'src\migrate.mjs')
  Assert ($LASTEXITCODE -eq 0) 'the migrations are applied as the owner role'
  $env:RPA_CONTROL_DATABASE_URL = 'postgres://rpa_control_app@127.0.0.1:5432/rpa_control'
  $env:RPA_CONTROL_DATABASE_PASSWORD_FILE = "$Work\app-password"
  $env:RPA_CONTROL_ADMIN_KEY_FILE = "$Work\admin-key"
  $env:RPA_CONTROL_ADMIN_KEY_EXPIRES = (Get-Date).ToUniversalTime().AddHours(2).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
  $processes += Start-Process -FilePath node -ArgumentList '--disable-sigusr1', (Join-Path $controlDir 'src\server.mjs') -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput "$Out\control.log" -RedirectStandardError "$Out\control-stderr.log"

  # ---- 2. The test CA, RPA Control's certificate and the TLS front
  $now = [DateTimeOffset]::UtcNow
  $curve = [Security.Cryptography.ECCurve+NamedCurves]::nistP256
  $caKey = [Security.Cryptography.ECDsa]::Create($curve)
  $caRequest = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=RPA CI test CA', $caKey, [Security.Cryptography.HashAlgorithmName]::SHA256)
  $caRequest.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $true, 0, $true))
  $caRequest.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('KeyCertSign, CrlSign', $true))
  $ca = $caRequest.CreateSelfSigned($now.AddDays(-1), $now.AddDays(2))
  $key = [Security.Cryptography.ECDsa]::Create($curve)
  $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=127.0.0.1', $key, [Security.Cryptography.HashAlgorithmName]::SHA256)
  $names = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
  $names.AddIpAddress([Net.IPAddress]::Loopback)
  $request.CertificateExtensions.Add($names.Build())
  $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
  $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('DigitalSignature', $true))
  $usages = [Security.Cryptography.OidCollection]::new(); [void]$usages.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
  $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usages, $false))
  $serial = [byte[]]::new(16); [Security.Cryptography.RandomNumberGenerator]::Fill($serial); $serial[0] = $serial[0] -band 0x7F
  $certificate = $request.Create($ca, $now.AddDays(-1), $now.AddDays(1), $serial)
  [IO.File]::WriteAllText("$Work\control-cert.pem", $certificate.ExportCertificatePem())
  [IO.File]::WriteAllText("$Work\control-key.pem", $key.ExportPkcs8PrivateKeyPem())
  [IO.File]::WriteAllBytes("$Work\ca.cer", $ca.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert))
  $caThumbprint = $ca.Thumbprint
  Import-Certificate -FilePath "$Work\ca.cer" -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
  Assert (Test-Path "Cert:\LocalMachine\Root\$caThumbprint") "the test CA is in the machine's trusted roots"
  $processes += Start-Process -FilePath node -ArgumentList (Join-Path $Workspace 'deploy\test\tls-front.mjs'), '--listen', $public, '--to', '127.0.0.1:8080', '--cert', "$Work\control-cert.pem", '--key', "$Work\control-key.pem" `
    -WindowStyle Hidden -PassThru -RedirectStandardOutput "$Out\tls-front.log" -RedirectStandardError "$Out\tls-front-stderr.log"

  # Up when its health answers through the TLS front, the certificate checked against the trust store.
  $up = $false
  for ($i = 0; $i -lt 60 -and -not $up; $i++) {
    Start-Sleep -Milliseconds 500
    try { $up = (Invoke-WebRequest -Uri "$controlUrl/healthz" -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 } catch { $up = $false }
  }
  Assert $up "RPA Control answers /healthz on $controlUrl, its certificate trusted through the test CA"

  # ---- 3. A token and a client key through the admin API
  $headers = @{ Authorization = "Bearer $adminKey" }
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

  # From here on RPA Control is reached through a forward proxy that asks for a user name and password, as a company's
  # proxy does, with the test CA pinned. The proxy's password is a secret: in files under -Work only, never on a
  # command line.
  $proxyAddress = '127.0.0.1:18128'
  $proxyUrl = "http://$proxyAddress"
  $proxyPassword = New-Secret
  Write-SecretFile "$Work\proxy-users" "rpa-ci-proxy`n$proxyPassword`n"
  Write-SecretFile "$Work\proxy-credential" "rpa-ci-proxy`r`n$proxyPassword`r`n"
  $processes += Start-Process -FilePath node -ArgumentList (Join-Path $Workspace 'desktop\installer\test\forward-proxy.mjs'), '--listen', $proxyAddress, '--allow', $public, '--users', "$Work\proxy-users", '--log', "$Out\forward-proxy.log" `
    -WindowStyle Hidden -PassThru -RedirectStandardOutput "$Out\forward-proxy-stdout.log" -RedirectStandardError "$Out\forward-proxy-stderr.log"
  $listening = $false
  for ($i = 0; $i -lt 30 -and -not $listening; $i++) { Start-Sleep -Milliseconds 500; $listening = [bool](Select-String -LiteralPath "$Out\forward-proxy.log" -Pattern 'listening' -Quiet -ErrorAction SilentlyContinue) }
  Assert $listening "the forward proxy listens on $proxyAddress and asks for sign-in"
  function Get-ProxyLines { @(Get-Content -LiteralPath "$Out\forward-proxy.log" -ErrorAction SilentlyContinue) }
  # Another root CA, to pin in place of the one RPA Control's certificate chains to.
  $otherKey = [Security.Cryptography.ECDsa]::Create($curve)
  $otherRequest = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=RPA CI other CA', $otherKey, [Security.Cryptography.HashAlgorithmName]::SHA256)
  $otherRequest.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $false, 0, $true))
  [IO.File]::WriteAllText("$Work\other-ca.pem", $otherRequest.CreateSelfSigned($now.AddDays(-1), $now.AddDays(2)).ExportCertificatePem())
  $proxyLeaked = { param([string]$text) $text.Contains($proxyPassword) }

  # The reach check refuses before anything changes: the proxy's credentials missing (HTTP 407), and another CA pinned.
  Write-SecretFile "$Work\enrollment-token" ('rpa_et_' + ('A' * 43))
  foreach ($case in @(
      @{ What = 'without the proxy''s credentials'; Arguments = @('-ControlCa', "$Work\ca.cer"); Expected = '*HTTP 407*' }
      @{ What = 'with another CA pinned'; Arguments = @('-ProxyCredentialFile', "$Work\proxy-credential", '-ControlCa', "$Work\other-ca.pem"); Expected = '*pinned at enrollment*' }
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
  $viaProxy = "through the proxy $proxyAddress given at enrollment, with the user name and password given then"
  $status = @(& (Join-Path $Install 'rpa.cmd') status 2>&1 | ForEach-Object { "$_" })
  $status | ForEach-Object { Write-Host "  status | $_" }
  Assert ($status -contains "The connection to RPA Control goes $viaProxy.") 'rpa status says the connection goes through the proxy given at the install, signed in'
  Assert (@($status | Where-Object { $_ -like "RPA Control's certificate must chain to the CA pinned at enrollment (SHA-256 *); the Windows trust store is not used." }).Count -eq 1) 'rpa status says the certificate must chain to the pinned CA'
  $supervisorLog = [string](Get-Content -Raw -LiteralPath (Join-Path $data 'supervisor\supervisor.log') -ErrorAction SilentlyContinue)
  Assert ($supervisorLog.Contains("goes $viaProxy.") -and $supervisorLog.Contains('must chain to the CA pinned at enrollment')) "the supervisor's log names the route and the pinned CA"
  $tunnels = @(Get-ProxyLines | Where-Object { $_ -eq "CONNECT ${public}: tunnel" }).Count
  Assert ($tunnels -ge 3) "the proxy carried the reach check, the enrollment and the supervisor's machine leg ($tunnels tunnels)"
  $connectionText = [IO.File]::ReadAllText((Join-Path $data 'connection.json'))
  Assert ($connectionText -match '"proxy":\s*"http://127\.0\.0\.1:18128/?"' -and $connectionText -match '"proxyCredential":' -and $connectionText -match '"ca":') 'connection.json holds the proxy, its protected credential and the pinned CA'
  $leaked = (& $proxyLeaked ($said -join "`n")) -or (& $proxyLeaked ($status -join "`n")) -or (& $proxyLeaked $installLog) -or (& $proxyLeaked $supervisorLog) -or (& $proxyLeaked $connectionText) -or $connectionText.Contains('rpa-ci-proxy')
  Assert (-not $leaked) "neither what the install and rpa status say, install.log, the supervisor's log nor connection.json holds the proxy's user name or password in clear"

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
  exit 0
} finally {
  foreach ($p in $processes) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  if ($caThumbprint) { Remove-Item -LiteralPath "Cert:\LocalMachine\Root\$caThumbprint" -ErrorAction SilentlyContinue }
  foreach ($name in 'admin-key', 'owner-password', 'app-password', 'control-key.pem', 'enrollment-token', 'proxy-users', 'proxy-credential') { Remove-Item -LiteralPath (Join-Path $Work $name) -ErrorAction SilentlyContinue }
}
