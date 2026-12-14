# RPA Control for the desktop workflow's Windows tests (PowerShell 7), dot-sourced by Invoke-CiControlScenario.ps1 and
# Invoke-CiMsiScenario.ps1:
#
#   1. RPA Control from this checkout (images/control, Node 22) on the PostgreSQL the hosted image carries (its service
#      is started; the image cannot run Linux containers), with the owner and runtime roles the service documents, the
#      migrations applied as the owner, and a break-glass admin key that expires within hours.
#   2. A TLS front (deploy/test/tls-front.mjs) on https://<-Public> with a certificate of a test CA made here, and that
#      CA in the machine's trusted roots: the RPA Supervisor checks RPA Control's certificate against the Windows trust
#      store. RPA Control's public host is -Public, the name in the certificate and the URL machines enroll with. The
#      test CA's certificate is ca.cer under -Work, for a pin (-ControlCa, CONTROL_CA).
#   3. On request (Start-CiProxy), a forward proxy in front of RPA Control that asks for a user name and password.
#
# Secrets (database passwords, the admin key) are files under -Work only the job's account uses; none is put on a
# command line. Start-CiControl records each process it starts and the test CA in the hashtable New-CiControl made, so
# that Stop-CiControl, in the caller's finally block, stops and removes them also after a failed start.

function Assert([bool]$ok, [string]$what) { if (-not $ok) { throw "FAILED: $what" }; Write-Host "ok: $what" }
function New-Secret([string]$prefix = '') {
  $bytes = [byte[]]::new(32); [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  $secret = $prefix + [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  Write-Host "::add-mask::$secret"
  $secret
}
function Write-SecretFile([string]$path, [string]$text) { [IO.File]::WriteAllText($path, $text, [Text.UTF8Encoding]::new($false)) }

# Whether -Url answers as RPA Control does to a call without a credential: 401 with its error body, code unauthorized,
# the certificate checked against the trust store. No credential is sent. Through HttpClient, which does not throw on a
# 401 (Invoke-WebRequest does, in Windows PowerShell and in PowerShell 7), so it works the same in both. Any failure to
# connect is $false.
function Test-CiControlRefusal([string]$Url) {
  Add-Type -AssemblyName System.Net.Http
  $client = New-Object Net.Http.HttpClient
  try {
    $client.Timeout = [TimeSpan]::FromSeconds(5)
    $response = $client.GetAsync($Url).GetAwaiter().GetResult()
    try {
      if ([int]$response.StatusCode -ne 401) { return $false }
      $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
      return ((ConvertFrom-Json $body).error -eq 'unauthorized')
    } finally { $response.Dispose() }
  } catch { return $false } finally { $client.Dispose() }
}

# What Start-CiControl fills in: the processes, the test CA's thumbprint, RPA Control's https address, the admin
# listener's address, the headers with the admin key, and for Save-CiPostgresLog the folder of the logs (-Out), the
# folder of PostgreSQL's server log and when its service was started.
function New-CiControl([string]$Public = '127.0.0.1:8443') {
  @{ Public = $Public; ControlUrl = "https://$Public"; Admin = 'http://127.0.0.1:8081'; Processes = [Collections.ArrayList]::new(); CaThumbprint = $null; Headers = $null
    Out = $null; PostgresLogs = $null; PostgresStarted = $null }
}

function Start-CiControl([hashtable]$Control, [string]$Work, [string]$Out, [string]$Workspace) {
  $public = $Control.Public
  $controlUrl = $Control.ControlUrl
  $controlDir = Join-Path $Workspace 'images\control'
  $Control.Out = $Out
  # ---- 1. PostgreSQL and RPA Control
  $postgres = Get-Service -Name 'postgresql*' | Select-Object -First 1
  Assert ($null -ne $postgres -and $env:PGBIN) 'the hosted image has a PostgreSQL service and PGBIN'
  Set-Service -Name $postgres.Name -StartupType Manual
  $Control.PostgresStarted = [DateTime]::UtcNow
  Start-Service -Name $postgres.Name
  $psql = Join-Path $env:PGBIN 'psql.exe'
  # Where the server writes its log, asked of the server itself: log_directory, under data_directory when relative. Only
  # while its logging collector is on is the log in files there.
  $settings = @("SHOW data_directory;`nSHOW log_directory;`nSHOW logging_collector;" | & $psql -h 127.0.0.1 -d postgres -At -q -f -)
  if ($LASTEXITCODE -eq 0 -and $settings.Count -eq 3 -and $settings[2] -eq 'on') {
    $Control.PostgresLogs = if ([IO.Path]::IsPathRooted($settings[1])) { $settings[1] } else { Join-Path $settings[0] $settings[1] }
    Write-Host "PostgreSQL writes its server log in $($Control.PostgresLogs)"
  } else {
    Write-Host 'The folder of PostgreSQL''s server log could not be found: it is not saved with the logs.'
  }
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
  [void]$Control.Processes.Add((Start-Process -FilePath node -ArgumentList '--disable-sigusr1', (Join-Path $controlDir 'src\server.mjs') -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput "$Out\control.log" -RedirectStandardError "$Out\control-stderr.log"))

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
  $Control.CaThumbprint = $ca.Thumbprint
  Import-Certificate -FilePath "$Work\ca.cer" -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
  Assert (Test-Path "Cert:\LocalMachine\Root\$($Control.CaThumbprint)") "the test CA is in the machine's trusted roots"
  [void]$Control.Processes.Add((Start-Process -FilePath node -ArgumentList (Join-Path $Workspace 'deploy\test\tls-front.mjs'), '--listen', $public, '--to', '127.0.0.1:8080', '--cert', "$Work\control-cert.pem", '--key', "$Work\control-key.pem" `
        -WindowStyle Hidden -PassThru -RedirectStandardOutput "$Out\tls-front.log" -RedirectStandardError "$Out\tls-front-stderr.log"))

  # Up when it answers through the TLS front, the certificate checked against the trust store: /healthz without its
  # health token is refused with 401 and RPA Control's error body (Test-CiControlRefusal).
  $up = $false
  for ($i = 0; $i -lt 60 -and -not $up; $i++) {
    Start-Sleep -Milliseconds 500
    $up = Test-CiControlRefusal "$controlUrl/healthz"
  }
  Assert $up "RPA Control answers on $controlUrl (/healthz without a credential: 401 unauthorized), its certificate trusted through the test CA"
  $Control.Headers = @{ Authorization = "Bearer $adminKey" }
}

# A forward proxy (forward-proxy.mjs) on -Address that asks for the user name rpa-ci-proxy and a new password, as a
# company's proxy does, and tunnels to RPA Control's public host only; it logs to forward-proxy.log under -Out. Its
# process joins RPA Control's, so Stop-CiControl stops it. The password is masked in the log and returned; it is in
# files under -Work only: proxy-users (the proxy's) and proxy-credential (for -ProxyCredentialFile).
function Start-CiProxy([hashtable]$Control, [string]$Work, [string]$Out, [string]$Workspace, [string]$Address) {
  $password = New-Secret
  Write-SecretFile "$Work\proxy-users" "rpa-ci-proxy`n$password`n"
  Write-SecretFile "$Work\proxy-credential" "rpa-ci-proxy`r`n$password`r`n"
  [void]$Control.Processes.Add((Start-Process -FilePath node -ArgumentList (Join-Path $Workspace 'desktop\installer\test\forward-proxy.mjs'), '--listen', $Address, '--allow', $Control.Public, '--users', "$Work\proxy-users", '--log', "$Out\forward-proxy.log" `
        -WindowStyle Hidden -PassThru -RedirectStandardOutput "$Out\forward-proxy-stdout.log" -RedirectStandardError "$Out\forward-proxy-stderr.log"))
  $listening = $false
  for ($i = 0; $i -lt 30 -and -not $listening; $i++) { Start-Sleep -Milliseconds 500; $listening = [bool](Select-String -LiteralPath "$Out\forward-proxy.log" -Pattern 'listening' -Quiet -ErrorAction SilentlyContinue) }
  Assert $listening "the forward proxy listens on $Address and asks for sign-in"
  $password
}

# PostgreSQL's server log, into postgresql\ under -Out beside RPA Control's logs, which a failed job uploads: each file
# of its log folder written since Start-CiControl started the service. The server logs a failing statement in full and
# the roles are made with passwords, so every PASSWORD '...' literal, and each of the two role passwords wherever it
# stands, is replaced by <redacted> before the copy is written. Nothing of the log is printed. The server keeps its log
# open for writing, so it is read with that sharing allowed. A failure here is said and does not stop the clean-up.
function Save-CiPostgresLog([hashtable]$Control, [string]$Work) {
  if (-not ($Control.Out -and $Control.PostgresLogs)) { return }
  try {
    # The passwords go to methods only: module logging records what is given to a command.
    $passwords = [Collections.Generic.List[string]]::new()
    foreach ($name in 'owner-password', 'app-password') {
      $path = Join-Path $Work $name
      if ([IO.File]::Exists($path)) { $value = [IO.File]::ReadAllText($path).Trim(); if ($value) { $passwords.Add($value) } }
    }
    $value = $null
    $files = @(Get-ChildItem -LiteralPath $Control.PostgresLogs -File | Where-Object { $_.CreationTimeUtc -ge $Control.PostgresStarted -or $_.LastWriteTimeUtc -ge $Control.PostgresStarted })
    $target = Join-Path $Control.Out 'postgresql'
    New-Item -ItemType Directory -Force $target | Out-Null
    foreach ($file in $files) {
      $stream = [IO.FileStream]::new($file.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
      try { $text = [IO.StreamReader]::new($stream).ReadToEnd() } finally { $stream.Dispose() }
      $text = $text -replace "(?i)\bPASSWORD\s*'(?:[^']|'')*'?", "PASSWORD '<redacted>'"
      foreach ($password in $passwords) { $text = $text.Replace($password, '<redacted>') }
      [IO.File]::WriteAllText((Join-Path $target $file.Name), $text, [Text.UTF8Encoding]::new($false))
    }
    Write-Host ("PostgreSQL's server log: {0} file(s) saved in {1}, passwords redacted" -f $files.Count, $target)
  } catch {
    Write-Host "PostgreSQL's server log was not saved: $($_.Exception.Message)"
  }
}

# Stops what Start-CiControl and Start-CiProxy started, saves PostgreSQL's server log (Save-CiPostgresLog), removes the
# test CA from the trusted roots and the secret files under -Work.
function Stop-CiControl([hashtable]$Control, [string]$Work) {
  foreach ($p in @($Control.Processes)) { if ($p) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }
  Save-CiPostgresLog $Control $Work
  if ($Control.CaThumbprint) { Remove-Item -LiteralPath "Cert:\LocalMachine\Root\$($Control.CaThumbprint)" -ErrorAction SilentlyContinue }
  foreach ($name in 'admin-key', 'owner-password', 'app-password', 'control-key.pem', 'enrollment-token', 'proxy-users', 'proxy-credential', 'proxy-credential-wrong', 'proxy-credential-new') { Remove-Item -LiteralPath (Join-Path $Work $name) -ErrorAction SilentlyContinue }
}

# One request to RPA Control's admin API with the admin key, and its answer. While RPA Control does not hold its lease it
# answers 503 not_leader and runs nothing: on a busy runner one renewal can time out against the PostgreSQL beside it,
# and it leads again within seconds. Its own clients try again on that answer, and so does this, once a second for up to
# 30 s, saying so each time. Every other error, and a 503 that lasts, is thrown as it is.
function Invoke-CiAdmin([hashtable]$Control, [string]$Path, [string]$Method = 'Get', [hashtable]$Body = $null) {
  $request = @{ Method = $Method; Uri = "$($Control.Admin)$Path"; Headers = $Control.Headers }
  if ($Body) { $request.ContentType = 'application/json'; $request.Body = ($Body | ConvertTo-Json) }
  for ($attempt = 0; ; $attempt++) {
    try { return Invoke-RestMethod @request }
    catch {
      $failure = $_
      $status = if ($failure.Exception -is [Microsoft.PowerShell.Commands.HttpResponseException]) { [int]$failure.Exception.Response.StatusCode } else { 0 }
      if ($status -ne 503 -or $attempt -ge 30) { throw $failure }
      Write-Host "  RPA Control answered 503 to $Method $Path (it does not lead at the moment): trying again in 1 s"
      Start-Sleep -Seconds 1
    }
  }
}

# Waits up to 90 s until RPA Control lists the machine -Name as active and online (the supervisor dialed out and was
# welcomed), and returns that machine as RPA Control lists it.
function Wait-CiMachineOnline([hashtable]$Control, [string]$Name) {
  $online = $null
  for ($i = 0; $i -lt 90 -and -not $online; $i++) {
    Start-Sleep -Seconds 1
    $online = @((Invoke-CiAdmin $Control '/v1/admin/machines').machines | Where-Object { $_.name -eq $Name -and $_.online -and $_.status -eq 'active' }) | Select-Object -First 1
  }
  Get-Content (Join-Path $env:ProgramData 'RPA Runner\supervisor\supervisor.log') -ErrorAction SilentlyContinue | Select-Object -Last 20 | ForEach-Object { Write-Host "  log | $_" }
  Assert ($null -ne $online) "$Name is enrolled, active and online on RPA Control (the supervisor dialed out and was welcomed)"
  $online
}

# A new enrollment token for -Pool (masked in the log, kept in memory).
function New-CiToken([hashtable]$Control, [string]$Pool, [int]$Uses = 1) {
  $made = Invoke-CiAdmin $Control '/v1/admin/tokens' -Method Post -Body @{ pool = $Pool; uses = $Uses; hours = 1 }
  Write-Host "::add-mask::$($made.token)"
  Assert ($made.token -like 'rpa_et_*') "an enrollment token for pool $Pool"
  $made.token
}
