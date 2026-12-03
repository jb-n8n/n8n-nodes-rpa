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
#              [-Proxy <address or PAC URL>                    with RPA Control and switches it to dial out; the
#              [-ProxyCredentialFile <file> | -ProxyCredential]] enrollment token is read from the input (piped, or
#              [-ControlCa <file>]                             typed hidden), never from the command line. Only an
#                                                              install with -Unattended whose service RPA Supervisor
#                                                              is registered is switched. Without -KeepInbound it
#                                                              removes the inbound firewall rules, and the RPA
#                                                              Supervisor then listens on 127.0.0.1 only. -Proxy: the
#                                                              proxy it reaches RPA Control through (else the
#                                                              machine's WinHTTP proxy, else directly), with the
#                                                              proxy's user name and password from a file (two
#                                                              lines) or asked for (-ProxyCredential), never on the
#                                                              command line. -ControlCa: the root CA RPA Control's
#                                                              certificate must chain to (else the Windows trust
#                                                              store). See docs/install/windows-proxy.md.
#   rpa set-password                                           Stores a new password of the bot user (after your
#                                                              directory or vault changed it) where the install keeps
#                                                              it: for the RPA Supervisor (-Unattended) or for
#                                                              automatic sign-in. The password is read from the input
#                                                              (the first line piped in, as UTF-8, or typed hidden),
#                                                              never from the command line. Windows checks it once; a
#                                                              password it does not accept is not stored and not tried
#                                                              again. Nothing else changes. See
#                                                              docs/install/windows-domain.md.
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
  [switch]$KeepInbound,
  [string]$Proxy,
  [string]$ProxyCredentialFile,
  [switch]$ProxyCredential,
  [string]$ControlCa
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

# ---- proxy settings: begin (the same text in RpaInstall.Plan.ps1, Get-Rpa.ps1 and scripts\rpa.ps1; a test compares
# them) ----
# A proxy as -Proxy takes it, before anything is started with it: an http:// address (host and port) or the http(s)://
# URL of a PAC file, without a user name or password in it, white space, a quote or a control character. What it is in
# full, RpaSupervisor.exe check says (the RPA Supervisor's own rules); this keeps a password typed into it off any other
# program's command line, and a quote from ending the argument it is handed over in.
function Test-RpaProxyText([string]$Text) {
  $Text = $Text.Trim()
  $Text.Length -gt 0 -and $Text.Length -le 2048 -and $Text -notmatch '[@"\s\x00-\x1f\x7f]'
}

# Whether -Proxy is the URL of a PAC file fetched over plain http (an address has no path; without a scheme it is
# http): the proxy such a file names gets no credential, since anyone on the way could change the file.
function Test-RpaClearTextPac([string]$Text) {
  $Text = $Text.Trim()
  if ($Text -notmatch '://') { $Text = 'http://' + $Text }
  $uri = $null
  [Uri]::TryCreate($Text, [UriKind]::Absolute, [ref]$uri) -and $uri.Scheme -eq 'http' -and $uri.AbsolutePath -ne '/'
}

# The proxy's credentials in a file (-ProxyCredentialFile): the user name on its first line (DOMAIN\name, name@domain
# or name) and the password on its second, as a PSCredential. A file that is missing, longer than 4 KiB, or without
# exactly those two lines is refused, and no message holds what is in it. The text goes through no command and no
# pipeline (PowerShell's module logging records both).
function Read-RpaProxyCredentialFile([string]$Path) {
  $file = New-Object IO.FileInfo $Path
  if (-not $file.Exists) { throw 'There is no such file.' }
  if ($file.Length -gt 4096) { throw 'The file is longer than a user name and a password: put only those in it, one line each.' }
  $lines = [IO.File]::ReadAllText($file.FullName).TrimEnd("`r", "`n").Split([string[]]@("`r`n", "`n"), [StringSplitOptions]::None)
  if ($lines.Count -ne 2 -or -not $lines[0].Trim() -or -not $lines[1]) { throw 'The file does not hold the user name on its first line and the password on its second, and nothing else.' }
  $secure = New-Object Security.SecureString
  foreach ($char in $lines[1].ToCharArray()) { $secure.AppendChar($char) }
  $secure.MakeReadOnly()
  $credential = New-Object Management.Automation.PSCredential ($lines[0].Trim(), $secure)
  $lines = $null
  $credential
}
# ---- proxy settings: end ----

# ---- supervisor program: begin (the same text in RpaInstall.Machine.ps1 and scripts\rpa.ps1; a test compares the
# two) ----
# One argument of RpaSupervisor.exe's command line, in quotes. A value with a quote in it, or one that ends in a
# backslash (which would escape the closing quote), is refused: it could end the argument and add others.
function ConvertTo-RpaArgument([string]$Value) {
  if ($Value.Contains('"') -or $Value.EndsWith('\')) { throw ('{0} cannot be handed to RpaSupervisor.exe as one argument.' -f $Value) }
  '"{0}"' -f $Value
}

# The arguments of RpaSupervisor.exe enroll and check for the route to RPA Control: --proxy when there is a proxy and
# --proxy-credential when it has credentials (both go on its input: Get-RpaRouteLines), --ca (the full path of
# -ControlCa). The proxy's address or PAC URL is never an argument: a PAC URL's query can hold a key, and Windows
# process auditing (event 4688), Sysmon and EDR agents record a program's command line.
function Get-RpaRouteArguments([string]$Proxy, [Management.Automation.PSCredential]$Credential, [string]$CaFile) {
  $arguments = ''
  if ($Proxy) { $arguments += ' --proxy' }
  if ($Proxy -and $Credential) { $arguments += ' --proxy-credential' }
  if ($CaFile) { $arguments += ' --ca {0}' -f (ConvertTo-RpaArgument $CaFile) }
  $arguments
}

# The lines of RpaSupervisor.exe's input for the route, after enroll's token, in the one order enroll and check read
# them: the proxy (-Proxy, one Test-RpaProxyText accepted), then with -Credential its user name and the password (a
# SecureString). Nothing without a proxy.
function Get-RpaRouteLines([string]$Proxy, [Management.Automation.PSCredential]$Credential) {
  $lines = @()
  if ($Proxy) { $lines += $Proxy.Trim() }
  if ($Proxy -and $Credential) { $lines += @($Credential.UserName, $Credential.Password) }
  ,$lines
}

# Runs -Exe (RpaSupervisor.exe) with -Arguments and -Lines as its input, one line each, and waits for it, -Seconds at
# most. A line is a string or a SecureString (the enrollment token, the proxy's password): a SecureString is plain text
# only inside this function, for the write to the program's input, and never an argument of the program, a parameter
# of a command or part of a pipeline (PowerShell's module logging records both). Returns the exit code (Code) and what
# the program wrote to its output (Output) and error output (Error), with every copy of a SecureString line (and of a
# string line of 4 characters or more, such as a user name) replaced by <hidden>, so that no message of the
# installer, its install log or a transcript can hold it.
function Invoke-RpaSupervisorProgram([string]$Exe, [string]$Arguments, [object[]]$Lines, [int]$Seconds, [string]$What) {
  $start = New-Object Diagnostics.ProcessStartInfo
  $start.FileName = $Exe
  $start.Arguments = $Arguments
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  # Process.Start makes the writer of the program's input with the console's input encoding and flushes it at once,
  # which writes that encoding's byte order mark (UTF-8 at a console set to code page 65001) before anything else: the
  # first line would then start with it. So the console's input encoding is one without a byte order mark while the
  # program starts, and goes back afterwards.
  $consoleEncoding = $null
  try {
    $current = [Console]::InputEncoding
    if ($current.GetPreamble().Length -gt 0) {
      [Console]::InputEncoding = New-Object Text.UTF8Encoding $false
      $consoleEncoding = $current
    }
  } catch { }
  try { $process = [Diagnostics.Process]::Start($start) }
  finally { if ($consoleEncoding) { try { [Console]::InputEncoding = $consoleEncoding } catch { } } }
  $pointers = @()
  $hidden = @()
  try {
    $output = $process.StandardOutput.ReadToEndAsync()
    $errors = $process.StandardError.ReadToEndAsync()
    $plainLines = @()
    foreach ($line in @($Lines)) {
      if ($line -is [Security.SecureString]) {
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($line)
        $pointers += $pointer
        $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
        $hidden += $plain
      } else {
        $plain = [string]$line
        if ($plain.Length -ge 4) { $hidden += $plain }
      }
      $plainLines += $plain
    }
    # The lines go as UTF-8 bytes without a byte order mark, straight to the input stream, whatever the encoding of
    # the writer of StandardInput is. A program that ended before it read its input (wrong arguments) closed it: what
    # it said tells why.
    $bytes = (New-Object Text.UTF8Encoding $false).GetBytes((($plainLines -join "`n") + "`n"))
    $plainLines = $null
    try {
      $stdin = $process.StandardInput.BaseStream
      $stdin.Write($bytes, 0, $bytes.Length)
      $stdin.Flush()
      $stdin.Close()
    } catch { } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
    if (-not $process.WaitForExit($Seconds * 1000)) {
      try { $process.Kill() } catch { }
      throw ('{0} did not finish within {1} s: {2}' -f $Exe, $Seconds, $What)
    }
    $said = [string]$output.Result
    $failed = [string]$errors.Result
    foreach ($text in $hidden) {
      if ($text) {
        $said = $said.Replace($text, '<hidden>')
        $failed = $failed.Replace($text, '<hidden>')
      }
    }
    @{ Code = $process.ExitCode; Output = $said; Error = $failed }
  } finally {
    $hidden = $null
    foreach ($pointer in $pointers) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    # The writer of StandardInput may try to flush into the stream closed above.
    try { $process.Dispose() } catch { }
  }
}
# ---- supervisor program: end ----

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
$enrollGiven = [bool]($ControlUrl -or $Name -or $KeepInbound -or $Proxy -or $ProxyCredentialFile -or $ProxyCredential -or $ControlCa)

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

  # The route to RPA Control, checked before the token is read: the same refusals as the installer's. The proxy goes
  # to the program on its input, never on its command line.
  $proxyText = $Proxy.Trim()
  $credentialGiven = [bool]($ProxyCredential -or $ProxyCredentialFile)
  $routeRefusal = $null
  if ($proxyText -and -not (Test-RpaProxyText $proxyText)) { $routeRefusal = "-Proxy takes the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it: give the credentials with -ProxyCredentialFile or -ProxyCredential." }
  elseif ($credentialGiven -and -not $proxyText) { $routeRefusal = '-ProxyCredential and -ProxyCredentialFile go with -Proxy, the proxy they are for.' }
  elseif ($ProxyCredential -and $ProxyCredentialFile) { $routeRefusal = "Give the proxy's credentials one way: -ProxyCredentialFile or -ProxyCredential." }
  elseif ($credentialGiven -and (Test-RpaClearTextPac $proxyText)) { $routeRefusal = '-ProxyCredential and -ProxyCredentialFile do not go with a PAC file fetched over http: credentials are sent only to a proxy given by its address (-Proxy http://host:port) or named by a PAC file fetched over https://, because a PAC file fetched over http:// can be changed on the way to name another proxy.' }
  if ($routeRefusal) {
    Write-Output ('{0} Nothing was changed.' -f $routeRefusal)
    exit 1
  }
  $caFile = $null
  $credential = $null
  try { if ($ControlCa) { $caFile = Get-RpaTypedPath $ControlCa } } catch { Write-Output ('{0} Nothing was changed.' -f $_.Exception.Message); exit 1 }
  if ($ProxyCredentialFile) {
    try { $credential = Read-RpaProxyCredentialFile (Get-RpaTypedPath $ProxyCredentialFile) }
    catch { Write-Output ("The proxy's credentials could not be read from {0}: {1} Nothing was changed." -f $ProxyCredentialFile, $_.Exception.Message); exit 1 }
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
  # The proxy's user name and password, asked for after the token, without being shown.
  if ($ProxyCredential) {
    $credential = Get-Credential -Message ('The user name and password for the proxy {0}' -f ($proxyText -replace '[?#].*$', ''))
    if (-not $credential) { Write-Output "No credentials for the proxy were given. Nothing was changed."; exit 1 }
  }
  # The token, and the proxy's user name and password, go to the program on its input only, and every copy of them in
  # what it says is <hidden> (Invoke-RpaSupervisorProgram); what it says, its error output too, is read here, so that a
  # refusal can be followed by what to do.
  $lines = @($token) + (Get-RpaRouteLines $proxyText $credential)
  try {
    $arguments = 'enroll --url {0}' -f (ConvertTo-RpaArgument $ControlUrl)
    if ($Name) { $arguments += ' --name {0}' -f (ConvertTo-RpaArgument $Name) }
    $arguments += Get-RpaRouteArguments $proxyText $credential $caFile
    $result = Invoke-RpaSupervisorProgram (Join-Path (Join-Path $installDir 'runner') 'RpaSupervisor.exe') $arguments $lines 120 ('RPA Control at {0} did not answer.' -f $ControlUrl)
  } catch {
    Write-Output ('{0} Nothing was changed.' -f $_.Exception.Message)
    exit 1
  } finally {
    $token = $null
    $lines = $null
  }
  $code = $result.Code
  $shown = @(($result.Output + "`n" + $result.Error) -split "`r?`n" | Where-Object { $_ })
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
if ($Command -eq 'set-password' -and -not $Action -and -not $File -and $given.Count -eq 0 -and -not $enrollGiven) {
  # The installer's module from the install folder: it stores the password the way the install does.
  Import-Module (Join-Path $installDir 'RpaInstall.psd1') -Force
  # Checked before the password is read: an administrator, and an install that keeps the bot user's password.
  if (-not (Test-RpaAdministrator)) {
    Write-Output 'rpa set-password stores the password where only SYSTEM and administrators can read it: run it from an administrator PowerShell. Nothing was changed.'
    exit 1
  }
  $layout = Get-RpaLayout
  $layout.InstallDir = $installDir
  $layout.InstallFile = Join-Path $installDir 'install.json'
  $install = $null
  try { $install = [IO.File]::ReadAllText($layout.InstallFile) | ConvertFrom-Json } catch { }
  $targets = Get-RpaPasswordTargets $install $layout.InstallFile
  if ($targets.Refusal) {
    Write-Output $targets.Refusal
    exit 1
  }
  # The password: the first line piped in, read as UTF-8 without a leading byte order mark and kept as it is (spaces
  # too), else typed without being shown. It goes into a SecureString one character at a time, through no command and
  # no pipeline (PowerShell's module logging records both), and is never an argument of anything.
  if ([Console]::IsInputRedirected) {
    $reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding $false), $true)
    try { $plain = $reader.ReadLine() } finally { $reader.Dispose() }
    if ($null -eq $plain) { $plain = '' }
    if ($plain.Length -gt 0 -and $plain[0] -eq [char]0xFEFF) { $plain = $plain.Substring(1) }
    $password = New-Object Security.SecureString
    foreach ($char in $plain.ToCharArray()) { $password.AppendChar($char) }
    $plain = $null
  } else {
    $password = Read-Host -AsSecureString ('New password of {0}' -f $targets.User)
  }
  if ($password.Length -eq 0) {
    Write-Output 'No password was given. Nothing was changed.'
    exit 1
  }
  $password.MakeReadOnly()
  try { $result = Set-RpaBotPassword -Layout $layout -Password $password }
  catch {
    Write-Output ('{0} The password may not be stored: run rpa set-password again.' -f $_.Exception.Message)
    exit 1
  } finally { $password.Dispose() }
  foreach ($line in @($result.Lines)) { Write-Output $line }
  exit $result.Code
}
Write-Output 'Usage:'
Write-Output '  rpa connection [-ShowTokens] [-Address <name or address>]   the lines and values for the n8n credentials'
Write-Output '  rpa status                                                 the programs, the mode, the sessions and RPA Control'
Write-Output '  rpa policy apply <file>                                    RpaPolicy.exe apply <file>: shows the change and asks'
Write-Output '  rpa enroll -ControlUrl <url> [-Name <name>] [-KeepInbound] enrolls with RPA Control (the token is read from the input)'
Write-Output '             [-Proxy <address or PAC URL> [-ProxyCredentialFile <file> | -ProxyCredential]] [-ControlCa <file>]'
Write-Output '  rpa set-password                                           stores a new password of the bot user (read from the input)'
exit 1
