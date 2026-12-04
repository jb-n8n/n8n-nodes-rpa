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
#              [{-Proxy <address or PAC URL> |                 with RPA Control and switches it to dial out; the
#                -ProxyFile <file>}                            enrollment token is read from the input (piped, or
#              [-ProxyCredentialFile <file> | -ProxyCredential]] typed hidden), never from the command line. Only an
#              [-ControlCa <file>]                             install with -Unattended whose service RPA Supervisor
#                                                              is registered is switched. Without -KeepInbound it
#                                                              removes the inbound firewall rules, and the RPA
#                                                              Supervisor then listens on 127.0.0.1 only. -Proxy: the
#                                                              proxy it reaches RPA Control through (else the
#                                                              machine's WinHTTP proxy, else directly). What follows
#                                                              -Proxy is on the command lines of the cmd.exe and
#                                                              powershell.exe rpa.cmd starts, which process auditing
#                                                              records: a value with a query (a PAC URL's query can
#                                                              hold a key) is refused there, and goes in a file given
#                                                              with -ProxyFile, whose one line is read as -Proxy is.
#                                                              The proxy's user name and password come from a file
#                                                              (two lines) or are asked for (-ProxyCredential), never
#                                                              on the command line. -ControlCa: the root CA RPA
#                                                              Control's certificate must chain to (else the Windows
#                                                              trust store). See docs/install/windows-proxy.md. On a
#                                                              machine enrolled already, RPA Control refuses its name
#                                                              (another key): to change the route use rpa set-route.
#   rpa set-route [{-Proxy <address or PAC URL> |              runner\RpaSupervisor.exe set-route: changes how this
#                -ProxyFile <file>}                            enrolled machine reaches RPA Control, without an
#              [-ProxyCredentialFile <file> | -ProxyCredential]] enrollment or token: the proxy is the one given now
#              [-ControlCa <file>]                             (none without -Proxy or -ProxyFile); a machine that
#                                                              pins a CA must be given -ControlCa again (the same file
#                                                              keeps the pin, another replaces it), as set-route never
#                                                              stops pinning. RPA Control must answer by the new route
#                                                              first, else nothing is changed; then connection.json
#                                                              gets the new route and the RPA Supervisor is restarted.
#                                                              The same parameters and refusals as rpa enroll's, the
#                                                              secrets the same way.
#   rpa set-password                                           Stores a new password of the bot user (after your
#                                                              directory or vault changed it) where the install keeps
#                                                              it: for the RPA Supervisor (-Unattended) or for
#                                                              automatic sign-in. The password is read from the input
#                                                              (the first line piped in, as UTF-8, or typed hidden),
#                                                              never from the command line. Windows checks it once; a
#                                                              password it does not accept is not stored and not tried
#                                                              again. Nothing else changes. See
#                                                              docs/install/windows-domain.md.
#   rpa diag [<folder or .zip file>]                           Writes one zip for support, in the current folder or
#                                                              the one given (never in RPA's data or install folder),
#                                                              and changes nothing else: the logs (current and
#                                                              rotated), install.json, connection.json, policy.json
#                                                              and the supervisor's state with only named fields that
#                                                              hold no secret, the state of the service and the
#                                                              scheduled tasks, the package version, the Windows
#                                                              version and build, the sessions (who is signed in on
#                                                              the console), the WebView2 Runtime's version, the proxy
#                                                              settings without credentials and the last enrollment or
#                                                              connection error. Log text goes through the same
#                                                              redaction as RPA Control's log (Protect-RpaDiagText),
#                                                              and this machine's tokens are taken out wherever they
#                                                              are. Needs an administrator PowerShell.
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
  [string]$ProxyFile,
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
# program's command line, and a quote from ending the argument it is handed over in. -Text is the text, or a
# SecureString of it, as the installer's module holds it: PowerShell's module logging records what a command is given,
# and a PAC file's URL can hold a key in its query.
function Test-RpaProxyText($Text) {
  if ($Text -is [Security.SecureString]) { $Text = [Net.NetworkCredential]::new('', $Text).Password }
  $Text = ([string]$Text).Trim()
  $Text.Length -gt 0 -and $Text.Length -le 2048 -and $Text -notmatch '[@"\s\x00-\x1f\x7f]'
}

# Whether -Proxy is the URL of a PAC file fetched over plain http (an address has no path; without a scheme it is
# http): the proxy such a file names gets no credential, since anyone on the way could change the file. -Text as
# Test-RpaProxyText takes it.
function Test-RpaClearTextPac($Text) {
  if ($Text -is [Security.SecureString]) { $Text = [Net.NetworkCredential]::new('', $Text).Password }
  $Text = ([string]$Text).Trim()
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
  $credential = [Management.Automation.PSCredential]::new($lines[0].Trim(), $secure)
  $lines = $null
  $credential
}

# Why a file the installer is handed (the CA of -ControlCa or CONTROL_CA, -EnrollmentTokenFile, -ProxyCredentialFile)
# could be one someone other than an administrator put or changed there, or nothing: it is not on a local fixed drive;
# its owner, or an allow rule on it that lets write, delete or re-permission it, is an account other than
# Administrators, SYSTEM, TrustedInstaller, a member of Administrators or this administrator; or the same holds for a
# folder it is in, up to the drive, with the rights to delete, rename or re-permission what is in that folder (the
# rule the runner applies to its policy file and to the folders of helper programs). Permissions that cannot be read
# are a reason too, and so is a path that is not one on this machine. A file that is not there is for the reader to
# say. Run as SYSTEM (the MSI), a file an administrator put in a folder of its own passes, and one in a folder every
# user may change does not.
function Get-RpaFilePlaceProblem([string]$Path) {
  $refuse = '{0} cannot be used: {1}. Put the file in a folder on this machine that only administrators can change, and run this again.'
  try { $full = [IO.Path]::GetFullPath($Path) } catch { return ($refuse -f $Path, 'it is not a path on this machine') }
  if (-not [IO.File]::Exists($full)) { return $null }
  $fixed = $false
  try { $fixed = -not $full.StartsWith('\\') -and (New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($full))).DriveType -eq [IO.DriveType]::Fixed } catch { }
  if (-not $fixed) { return ($refuse -f $Path, 'it is not on a local drive') }
  $trusted = @('S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
  try { $trusted += @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { $_.SID.Value }) } catch { }
  $me = [Security.Principal.WindowsIdentity]::GetCurrent()
  if ((New-Object Security.Principal.WindowsPrincipal $me).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { $trusted += $me.User.Value }
  # Write data, append data, delete, change the rules, take ownership, all; for a folder: delete what is in it, delete,
  # change the rules, take ownership, all.
  $places = @(@{ Path = $full; Folder = $false; Rights = 0x2 -bor 0x4 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000 })
  for ($folder = [IO.Path]::GetDirectoryName($full); $folder; $folder = [IO.Path]::GetDirectoryName($folder)) {
    $places += @{ Path = $folder; Folder = $true; Rights = 0x40 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000 }
  }
  # Read with .NET, not Get-Acl: Windows PowerShell started through cmd.exe from PowerShell 7 (rpa.cmd typed there)
  # inherits PowerShell 7's module path and cannot load the module Get-Acl is in.
  $sections = [Security.AccessControl.AccessControlSections]'Owner, Access'
  foreach ($place in $places) {
    try {
      if ($place.Folder) { $acl = [IO.Directory]::GetAccessControl($place.Path, $sections) } else { $acl = [IO.File]::GetAccessControl($place.Path, $sections) }
      $who = @()
      $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
      if ($trusted -notcontains $owner.Value) { $who += @{ Sid = $owner; Text = '{0} owns {1}' } }
      foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or ([int64]$rule.FileSystemRights -band $place.Rights) -eq 0) { continue }
        if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
        if ($trusted -notcontains $rule.IdentityReference.Value) { $who += @{ Sid = $rule.IdentityReference; Text = '{0} can change or replace {1}' } }
      }
    } catch { return ($refuse -f $Path, ('the permissions of {0} cannot be read' -f $place.Path)) }
    if ($who.Count -gt 0) {
      $name = $who[0].Sid.Value
      try { $name = $who[0].Sid.Translate([Security.Principal.NTAccount]).Value } catch { }
      return ($refuse -f $Path, ($who[0].Text -f $name, $place.Path))
    }
  }
  $null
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
# process auditing (event 4688), Sysmon and EDR agents record a program's command line. -Proxy is its text or a
# SecureString of it (Get-RpaRouteLines).
function Get-RpaRouteArguments($Proxy, [Management.Automation.PSCredential]$Credential, [string]$CaFile) {
  $arguments = ''
  if ($Proxy) { $arguments += ' --proxy' }
  if ($Proxy -and $Credential) { $arguments += ' --proxy-credential' }
  if ($CaFile) { $arguments += ' --ca {0}' -f (ConvertTo-RpaArgument $CaFile) }
  $arguments
}

# The lines of RpaSupervisor.exe's input for the route, after enroll's token, in the one order enroll and check read
# them: the proxy (-Proxy, one Test-RpaProxyText accepted), then with -Credential its user name and the password. The
# installer's module gives the proxy as a SecureString of its text without the spaces around it, and either way the
# credential goes on whole: PowerShell's module logging records what a command is given, and a PAC URL's query can
# hold a key. The proxy goes as @{ Proxy = <its text or SecureString> }, so that Invoke-RpaSupervisorProgram knows
# it for the proxy. Nothing without a proxy.
function Get-RpaRouteLines($Proxy, [Management.Automation.PSCredential]$Credential) {
  $lines = @()
  if ($Proxy -is [Security.SecureString]) { $lines += ,@{ Proxy = $Proxy } }
  elseif ($Proxy) { $lines += ,@{ Proxy = ([string]$Proxy).Trim() } }
  if ($Proxy -and $Credential) { $lines += $Credential }
  ,$lines
}

# Runs -Exe (RpaSupervisor.exe) with -Arguments and -Lines as its input, one line each, and waits for it, -Seconds at
# most. A line is a string, a SecureString (the enrollment token), the proxy as Get-RpaRouteLines gives it, or a
# PSCredential (the proxy's user name and password, two lines): a SecureString, the proxy or a credential is plain text
# only inside this function, for the write to the program's input, and never an argument of the program, a parameter
# of a command or part of a pipeline (PowerShell's module logging records both). Returns the exit code (Code) and what
# the program wrote to its output (Output) and error output (Error), with every copy of a SecureString line (and of a
# string line of 4 characters or more, such as a user name) replaced by <hidden>, so that no message of the installer,
# its install log or a transcript can hold it. Of the proxy, only what can be secret in it is hidden: a PAC URL's query
# and fragment (a key), and a user name and password in it (which -Proxy refuses before: then the whole text and each
# of them). Its scheme, host, port and path are no secret, and show as the program says them.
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
    $parts = @()
    foreach ($line in @($Lines)) {
      if ($line -is [Management.Automation.PSCredential]) { $parts += @($line.UserName, $line.Password) } else { $parts += ,$line }
    }
    foreach ($line in $parts) {
      $proxy = $line -is [hashtable]
      if ($proxy) { $line = $line.Proxy }
      if ($line -is [Security.SecureString]) {
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($line)
        $pointers += $pointer
        $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
        if (-not $proxy) { $hidden += $plain }
      } else {
        $plain = [string]$line
        if (-not $proxy -and $plain.Length -ge 4) { $hidden += $plain }
      }
      if ($proxy) {
        $cut = $plain.IndexOfAny([char[]]'?#')
        $address = $plain
        if ($cut -ge 0) { $address = $plain.Substring(0, $cut) }
        # A user name and password in it: the whole text first, then each of them, as typed and unescaped.
        $end = $address.LastIndexOf('@')
        if ($end -ge 0) {
          $hidden += $plain
          $from = $address.IndexOf('://')
          if ($from -ge 0 -and $from + 3 -le $end) { $from += 3 } else { $from = 0 }
          foreach ($part in $address.Substring($from, $end - $from).Split(':')) {
            if ($part) { $hidden += $part; $hidden += [Uri]::UnescapeDataString($part) }
          }
        }
        # A PAC URL's query and fragment.
        if ($cut -ge 0 -and $plain.Length - $cut -gt 1) { $hidden += $plain.Substring($cut) }
      }
      $plainLines += $plain
    }
    # The lines go as UTF-8 bytes without a byte order mark, straight to the input stream, whatever the encoding of
    # the writer of StandardInput is. A program that ended before it read its input (wrong arguments) closed it: what
    # it said tells why.
    $bytes = (New-Object Text.UTF8Encoding $false).GetBytes((($plainLines -join "`n") + "`n"))
    $plainLines = $null
    $parts = $null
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

# rpa diag: what goes into the zip for support, and how. It writes nothing but the zip.

# The rules of RPA Control's log (redact in images/control/src/log.mjs): the secrets RPA Control makes (rpa_et_ the
# enrollment token, rpa_ck_ a client key, rpa_ak_ an admin key, rpa_cs_ a session cookie, rpa_ch_ a channel secret), a
# value after Bearer, the password in a URL; and two more: a value after Basic, and the query of a URL (a PAC file's URL
# can hold a key there). The URL rules run in this order: the password first.
$script:DiagRules = @(
  @{ Pattern = [regex]'rpa_(?:et|ck|ak|cs|ch)_[A-Za-z0-9_-]+'; With = '[redacted]' }
  @{ Pattern = [regex]'(?i)\b(Bearer|Basic)\s+[^\s"'',;]+'; With = '$1 [redacted]' }
  @{ Pattern = [regex]'(?i)(\b[a-z][a-z0-9+.-]*://[^\s:/@"'']*:)[^\s@/"'']*@'; With = '$1[redacted]@' }
  @{ Pattern = [regex]'(?i)(\b[a-z][a-z0-9+.-]*://[^\s?#"'']*)\?[^\s#"'']*'; With = '$1?[redacted]' }
)

# -Text with each of -Known (this machine's tokens, read from their files) and everything the rules above match
# replaced by [redacted]: @{ Text; Count }, Count the number replaced. The logs hold none of these by design (their
# writers log no secret); this is the second line of defence.
function Protect-RpaDiagText([string]$Text, [string[]]$Known) {
  $count = 0
  foreach ($secret in @($Known | Where-Object { $_ -and $_.Length -ge 8 })) {
    $at = $Text.IndexOf($secret, [StringComparison]::Ordinal)
    while ($at -ge 0) {
      $count++
      $at = $Text.IndexOf($secret, $at + $secret.Length, [StringComparison]::Ordinal)
    }
    $Text = $Text.Replace($secret, '[redacted]')
  }
  foreach ($rule in $script:DiagRules) {
    $count += $rule.Pattern.Matches($Text).Count
    $Text = $rule.Pattern.Replace($Text, $rule.With)
  }
  @{ Text = $Text; Count = $count }
}

# RpaDiagFiles.Read: the last -Max bytes of a file as text (from the first whole line in them, cut set, when the file is
# longer), read without following a link and without keeping its writer from writing or rotating it (it shares
# reading, writing and deleting), or null when nothing is there. A link or junction (a reparse point), a file reached
# through one on its way, a file with a second name (a hard link, which the bot user could make in logs\ to a file only
# administrators can read) and a folder are not read: problem says why. The text is UTF-8, or UTF-16 when it
# starts with its byte order mark or looks like it; NUL characters are removed, so a secret written as UTF-16 that was
# read as UTF-8 is whole again for the rules.
function Add-RpaDiagTypes {
  if ('RpaDiagFiles' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class RpaDiagFiles {
  [StructLayout(LayoutKind.Sequential)]
  struct FileInformation {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Created;
    public System.Runtime.InteropServices.ComTypes.FILETIME Accessed;
    public System.Runtime.InteropServices.ComTypes.FILETIME Written;
    public uint VolumeSerialNumber; public uint SizeHigh; public uint SizeLow; public uint NumberOfLinks; public uint IndexHigh; public uint IndexLow;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation information);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint length, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint length);
  // The path of the file the handle is open on, every link and junction on the way resolved; or null.
  static string FinalPath(SafeFileHandle handle) {
    StringBuilder path = new StringBuilder(1024);
    uint length = GetFinalPathNameByHandle(handle, path, (uint)path.Capacity, 0);
    if (length >= path.Capacity) { path = new StringBuilder((int)length + 1); length = GetFinalPathNameByHandle(handle, path, (uint)path.Capacity, 0); }
    return length == 0 || length >= path.Capacity ? null : Plain(path.ToString());
  }
  // The path with its short (8.3) names written out, no link resolved; or null.
  static string LongPath(string name) {
    StringBuilder path = new StringBuilder(1024);
    uint length = GetLongPathName(@"\\?\" + name, path, (uint)path.Capacity);
    if (length >= path.Capacity) { path = new StringBuilder((int)length + 1); length = GetLongPathName(@"\\?\" + name, path, (uint)path.Capacity); }
    return length == 0 || length >= path.Capacity ? null : Plain(path.ToString());
  }
  static string Plain(string path) { return path.StartsWith(@"\\?\", StringComparison.Ordinal) ? path.Substring(4) : path; }
  public static string Read(string path, long max, out bool cut, out string problem) {
    cut = false;
    problem = null;
    // GENERIC_READ, shared for reading, writing and deleting, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT.
    using (SafeFileHandle handle = CreateFile(@"\\?\" + path, 0x80000000, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
      if (handle.IsInvalid) {
        int error = Marshal.GetLastWin32Error();
        if (error != 2 && error != 3) problem = new Win32Exception(error).Message;
        return null;
      }
      FileInformation information;
      if (!GetFileInformationByHandle(handle, out information)) { problem = new Win32Exception(Marshal.GetLastWin32Error()).Message; return null; }
      if ((information.Attributes & 0x400) != 0) { problem = "it is a link (a reparse point), which is not followed"; return null; }
      if ((information.Attributes & 0x10) != 0) { problem = "it is a folder"; return null; }
      if (information.NumberOfLinks != 1) { problem = string.Format("it has {0} names (a hard link), so it could be another file", information.NumberOfLinks); return null; }
      // The bot user may rename logs\ and put a junction in its place, also after rpa diag looked at the folder: the
      // file opened must be the one at path, not one a link or junction on the way leads to.
      string expected = LongPath(path);
      string found = FinalPath(handle);
      if (expected == null || found == null || !string.Equals(expected, found, StringComparison.OrdinalIgnoreCase)) { problem = "it is reached through a link or junction in its folder, which is not followed"; return null; }
      using (FileStream stream = new FileStream(handle, FileAccess.Read)) {
        long length = stream.Length;
        long start = length > max ? length - max : 0;
        if (start % 2 == 1) start++;
        stream.Seek(start, SeekOrigin.Begin);
        byte[] bytes = new byte[length - start];
        int read = 0;
        while (read < bytes.Length) {
          int n = stream.Read(bytes, read, bytes.Length - read);
          if (n == 0) break;
          read += n;
        }
        string text = Decode(bytes, read).Replace("\0", "");
        if (start == 0) return text;
        // Cut in the middle of a line: that line is left out whole, since a secret's tail without its head (rpa_ck_,
        // Bearer, a URL's scheme://user:) matches no rule. Without a line end nothing is kept.
        cut = true;
        int end = text.IndexOf('\n');
        return end < 0 ? "" : text.Substring(end + 1);
      }
    }
  }
  static string Decode(byte[] bytes, int count) {
    if (count >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) return Encoding.Unicode.GetString(bytes, 2, count - 2);
    if (count >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF) return Encoding.BigEndianUnicode.GetString(bytes, 2, count - 2);
    if (count >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF) return new UTF8Encoding(false).GetString(bytes, 3, count - 3);
    int sample = Math.Min(count, 512) / 2 * 2;
    int zeros = 0;
    for (int i = 1; i < sample; i += 2) if (bytes[i] == 0) zeros++;
    if (sample > 0 && zeros * 4 >= sample / 2 * 3) return Encoding.Unicode.GetString(bytes, 0, count / 2 * 2);
    return new UTF8Encoding(false).GetString(bytes, 0, count);
  }
}
'@
}

# A file as RpaDiagFiles.Read reads it: @{ Text; Cut } (Cut: the file was longer than -Max, so only its whole lines in
# the last -Max bytes are there), @{ Problem } (why it was not read), or nothing when it is not there.
function Read-RpaDiagFile([string]$Path, [long]$Max) {
  $problem = $null
  $cut = $false
  try { $text = [RpaDiagFiles]::Read($Path, $Max, [ref]$cut, [ref]$problem) } catch { return @{ Problem = $_.Exception.GetBaseException().Message } }
  if ($problem) { return @{ Problem = $problem } }
  if ($null -eq $text) { return $null }
  @{ Text = $text; Cut = $cut }
}

# A URL without what can hold a secret: no user name or password, no query or fragment, and with -NoPath no path
# either (a PAC file's path can hold a key).
function Get-RpaDiagUrl([string]$Text, [switch]$NoPath) {
  $uri = $null
  if (-not [Uri]::TryCreate($Text.Trim(), [UriKind]::Absolute, [ref]$uri)) { return '(not a URL; left out)' }
  if ($NoPath) { return ('{0}://{1}' -f $uri.Scheme, $uri.Authority) }
  '{0}://{1}{2}' -f $uri.Scheme, $uri.Authority, $uri.AbsolutePath
}

# A value of a field that is copied: a string through Protect-RpaDiagText, a number, true or false as it is, a list of
# those item by item; anything else (an object where a value was expected) is left out.
function Get-RpaDiagValue($Value, [string[]]$Known) {
  if ($null -eq $Value) { return $null }
  if ($Value -is [string]) { return (Protect-RpaDiagText $Value $Known).Text }
  if ($Value -is [bool] -or $Value -is [int] -or $Value -is [long] -or $Value -is [double] -or $Value -is [decimal]) { return $Value }
  if ($Value -is [datetime]) { return $Value.ToUniversalTime().ToString('o') }
  if ($Value -is [array]) { return ,@(foreach ($item in $Value) { Get-RpaDiagValue $item $Known }) }
  '(left out)'
}

# A copy of -Object with only the fields -Fields names, in that order (never everything but some): a field that is not
# there is not added, and every field that is not named is left out.
function Select-RpaDiagFields($Object, [string[]]$Fields, [string[]]$Known) {
  $copy = [ordered]@{}
  if ($null -eq $Object) { return $copy }
  $present = @($Object.PSObject.Properties | ForEach-Object { $_.Name })
  foreach ($name in $Fields) {
    if ($present -ccontains $name) { $copy[$name] = Get-RpaDiagValue $Object.$name $Known }
  }
  $copy
}

# The fields of each JSON file that are copied, and what each holds. What is left out and why is in rpa-diag.txt.
function ConvertTo-RpaDiagInstall($Install, [string[]]$Known) {
  $copy = Select-RpaDiagFields $Install @('version', 'user', 'mode', 'connection', 'runnerPort', 'browserPort', 'browser', 'runnerInnerPort', 'browserInnerPort', 'autoSignIn', 'allowFrom', 'publicNetwork', 'address', 'idleSeconds', 'listenAddresses', 'screenWidth', 'screenHeight') $Known
  # What the install changed for signing in: what and where, never the value it found there before.
  if ($Install.PSObject.Properties.Name -ccontains 'signInChanges') {
    $copy['signInChanges'] = @(foreach ($change in @($Install.signInChanges)) { if ($change) { Select-RpaDiagFields $change @('kind', 'key', 'name') $Known } })
  }
  $copy
}

function ConvertTo-RpaDiagConnection($Connection, [string[]]$Known) {
  $copy = Select-RpaDiagFields $Connection @('machineId', 'keyName', 'ca') $Known
  $names = @($Connection.PSObject.Properties | ForEach-Object { $_.Name })
  if ($names -ccontains 'url') { $copy['url'] = (Protect-RpaDiagText (Get-RpaDiagUrl ([string]$Connection.url)) $Known).Text }
  if ($names -ccontains 'proxy') { $copy['proxy'] = (Protect-RpaDiagText (Get-RpaDiagUrl ([string]$Connection.proxy) -NoPath) $Known).Text }
  if ($names -ccontains 'proxyCredential') { $copy['proxyCredential'] = '(left out: the proxy''s user name and password, which are stored protected with DPAPI)' }
  $copy
}

function ConvertTo-RpaDiagPolicy($Policy, [string[]]$Known) {
  $copy = Select-RpaDiagFields $Policy @('maxFileBytes', 'clipboardRead', 'gatedKeys') $Known
  $names = @($Policy.PSObject.Properties | ForEach-Object { $_.Name })
  if ($names -ccontains 'allowedApps') {
    $copy['allowedApps'] = @(foreach ($app in @($Policy.allowedApps)) {
        if (-not $app) { continue }
        $entry = Select-RpaDiagFields $app @('exe', 'path', 'sha256', 'allowUserWritable') $Known
        # An app's arguments can hold a password: only how many lists there are.
        if ($app.PSObject.Properties.Name -ccontains 'allowedArgs') { $entry['allowedArgs'] = '({0} argument lists; left out, since an argument can hold a password)' -f @($app.allowedArgs).Count }
        $entry
      })
  }
  if ($names -ccontains 'writeControls') { $copy['writeControls'] = @(foreach ($control in @($Policy.writeControls)) { if ($control) { Select-RpaDiagFields $control @('exe', 'automationId') $Known } }) }
  if ($names -ccontains 'helperProcesses') { $copy['helperProcesses'] = @(foreach ($helper in @($Policy.helperProcesses)) { if ($helper) { Select-RpaDiagFields $helper @('exe', 'pathPattern') $Known } }) }
  $copy
}

function ConvertTo-RpaDiagState($State, [string[]]$Known) {
  Select-RpaDiagFields $State @('sessionId', 'logonTime', 'lastFailure', 'control') $Known
}

# What a Windows tool (by its full path) said, one trimmed line each, through Protect-RpaDiagText; its error output and
# exit code do not stop this script.
function Get-RpaDiagToolLines([string]$Exe, [string[]]$Arguments, [string[]]$Known) {
  $ErrorActionPreference = 'Continue'
  try { $said = @(& $Exe @Arguments 2>&1 | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) }
  catch { $said = @('could not be run: {0}' -f $_.Exception.Message) }
  @($said | ForEach-Object { (Protect-RpaDiagText $_ $Known).Text })
}

# The facts about this machine for rpa-diag.txt, as lines. Each is read on its own: one that cannot be read says so.
function Get-RpaDiagFacts([string]$InstallDir, [string]$DataDir, [bool]$Enrolled, [string[]]$Known) {
  $lines = @()
  $system = [Environment]::SystemDirectory
  $version = Read-RpaDiagFile (Join-Path $InstallDir 'VERSION') 256
  if ($version -and $version.Text -and $version.Text.Trim() -match '^[0-9A-Za-z.+-]{1,64}$') { $lines += 'Package version: {0}' -f $version.Text.Trim() }
  else { $lines += 'Package version: no VERSION file in {0}' -f $InstallDir }
  try {
    $os = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop
    $lines += 'Windows: {0} {1} ({2}), build {3}.{4}, {5}' -f $os.ProductName, $os.DisplayVersion, $os.InstallationType, $os.CurrentBuild, $os.UBR, $(if ([Environment]::Is64BitOperatingSystem) { '64-bit' } else { '32-bit' })
  } catch { $lines += 'Windows: could not be read: {0}' -f $_.Exception.Message }
  try {
    $console = [string](Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop).UserName
    if ($console) { $lines += 'Console session: {0} is signed in' -f $console } else { $lines += 'Console session: nobody is signed in' }
  } catch { $lines += 'Console session: could not be read: {0}' -f $_.Exception.Message }
  $lines += 'Sessions (quser.exe):'
  $lines += @(Get-RpaDiagToolLines (Join-Path $system 'quser.exe') @() $Known | ForEach-Object { '  {0}' -f $_ })
  $webView = $null
  foreach ($key in 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}') {
    if (-not $webView) { try { $webView = [string](Get-ItemProperty -LiteralPath $key -ErrorAction Stop).pv } catch { } }
  }
  if ($webView -and $webView -ne '0.0.0.0') { $lines += 'WebView2 Runtime: {0}' -f $webView } else { $lines += 'WebView2 Runtime: not installed' }
  $lines += 'Proxy of WinHTTP (netsh winhttp show proxy):'
  $lines += @(Get-RpaDiagToolLines (Join-Path $system 'netsh.exe') @('winhttp', 'show', 'proxy') $Known | ForEach-Object { '  {0}' -f $_ })
  $tool = Join-Path (Join-Path $InstallDir 'runner') 'RpaSupervisor.exe'
  if ($Enrolled -and (Test-Path -LiteralPath $tool)) {
    # The route the RPA Supervisor takes to RPA Control and its rule for RPA Control's certificate, as it reads them from
    # connection.json: without a credential, and a PAC file's URL without its query.
    $lines += 'Route to RPA Control (RpaSupervisor.exe route):'
    try {
      $result = Invoke-RpaSupervisorProgram $tool 'route' @() 30 'RpaSupervisor.exe route did not answer.'
      $lines += @(($result.Output + "`n" + $result.Error) -split "`r?`n" | Where-Object { $_.Trim() } | ForEach-Object { '  {0}' -f (Protect-RpaDiagText $_.Trim() $Known).Text })
    } catch { $lines += '  could not be read: {0}' -f (Protect-RpaDiagText $_.Exception.Message $Known).Text }
  }
  try {
    $service = Get-CimInstance -ClassName Win32_Service -Filter "Name='RPA Supervisor'" -ErrorAction Stop
    if ($service) { $lines += 'Service RPA Supervisor: {0}, start {1}, runs as {2}' -f $service.State, $service.StartMode, $service.StartName }
    else { $lines += 'Service RPA Supervisor: not registered' }
  } catch { $lines += 'Service RPA Supervisor: could not be read: {0}' -f $_.Exception.Message }
  try {
    $tasks = @(Get-ScheduledTask -TaskPath '\RPA\' -ErrorAction SilentlyContinue)
    if ($tasks.Count -eq 0) { $lines += 'Scheduled tasks in \RPA\: none' }
    foreach ($task in $tasks) {
      $info = $null
      try { $info = $task | Get-ScheduledTaskInfo -ErrorAction Stop } catch { }
      if ($info) { $lines += 'Scheduled task \RPA\{0}: {1}, last run {2:o}, last result 0x{3:X8}' -f $task.TaskName, $task.State, $info.LastRunTime, $info.LastTaskResult }
      else { $lines += 'Scheduled task \RPA\{0}: {1}' -f $task.TaskName, $task.State }
    }
  } catch { $lines += 'Scheduled tasks in \RPA\: could not be read: {0}' -f $_.Exception.Message }
  foreach ($name in 'RpaRunner', 'RpaSupervisor', 'node') {
    foreach ($process in @(Get-Process -Name $name -ErrorAction SilentlyContinue)) {
      # node.exe only as the browser host of this install.
      $file = $null
      try { $file = [string]$process.Path } catch { }
      if ($name -eq 'node' -and -not ($file -and $file.StartsWith($InstallDir + '\', [StringComparison]::OrdinalIgnoreCase))) { continue }
      $started = $null
      try { $started = $process.StartTime.ToUniversalTime().ToString('o') } catch { }
      $lines += 'Process {0}.exe: id {1}, session {2}, started {3}' -f $name, $process.Id, $process.SessionId, $started
    }
  }
  $lines
}

# The proxy in a file (-ProxyFile): its one line, an address or a PAC URL as -Proxy takes it (Test-RpaProxyText), as
# text without the white space around it. A file that is missing, longer than 8 KiB, or without exactly that line is
# refused, and no message holds what is in it: a PAC URL's query can hold a key. The text goes through no command and
# no pipeline (PowerShell's module logging records both).
function Read-RpaProxyFile([string]$Path) {
  $file = New-Object IO.FileInfo $Path
  if (-not $file.Exists) { throw 'There is no such file.' }
  if ($file.Length -gt 8192) { throw "The file is longer than a proxy's address or a PAC URL: put only that in it, on one line." }
  $lines = [IO.File]::ReadAllText($file.FullName).TrimEnd("`r", "`n").Split([string[]]@("`r`n", "`n"), [StringSplitOptions]::None)
  if ($lines.Count -ne 1 -or -not (Test-RpaProxyText $lines[0])) { throw "The file does not hold one line with the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it, and nothing else." }
  $text = $lines[0].Trim()
  $lines = $null
  $text
}

# The route parameters rpa enroll and rpa set-route take (-Proxy or -ProxyFile, -ProxyCredentialFile or
# -ProxyCredential, -ControlCa), checked before a token or a credential is read: Refusal (what is wrong, with "Nothing
# was changed.", or nothing), ProxyText (-Proxy, or read from -ProxyFile), CaFile (the full path of -ControlCa) and
# Credential (read from -ProxyCredentialFile; -ProxyCredential asks for it afterwards). The proxy goes to the program on
# its input, never on its command line. But what follows -Proxy is on the command lines of the cmd.exe and
# powershell.exe that rpa.cmd starts, which process auditing (event 4688), Sysmon and EDR agents record: so a value with
# a query, where a PAC URL can hold a key, is refused there, and comes from -ProxyFile.
function Get-RpaRouteGiven([string]$ProxyGiven, [string]$CredentialFile, [bool]$AskCredential, [string]$CaGiven, [string]$ProxyFile) {
  $result = @{ Refusal = $null; ProxyText = $ProxyGiven.Trim(); CaFile = $null; Credential = $null }
  $credentialGiven = [bool]($AskCredential -or $CredentialFile)
  $refusal = $null
  if ($result.ProxyText -and $ProxyFile) { $refusal = 'Give the proxy one way: -Proxy or -ProxyFile.' }
  elseif ($result.ProxyText.Contains('?')) { $refusal = 'A PAC URL with a query can hold a key, and what follows -Proxy is on a command line that process auditing records. Put the URL in a file and give it with -ProxyFile <file>.' }
  if ($refusal) { $result.Refusal = '{0} Nothing was changed.' -f $refusal; return $result }
  # The proxy from its file, which only an administrator may have put where it is (Get-RpaFilePlaceProblem), like the
  # files below: it picks the way to RPA Control. A path that cannot be resolved is refused, never read.
  if ($ProxyFile) {
    try { $placeProblem = Get-RpaFilePlaceProblem (Get-RpaTypedPath $ProxyFile) } catch { $placeProblem = '{0} cannot be used: {1}' -f $ProxyFile, $_.Exception.Message }
    if ($placeProblem) { $result.Refusal = '{0} Nothing was changed.' -f $placeProblem; return $result }
    try { $result.ProxyText = Read-RpaProxyFile (Get-RpaTypedPath $ProxyFile) }
    catch { $result.Refusal = 'The proxy could not be read from {0}: {1} Nothing was changed.' -f $ProxyFile, $_.Exception.Message; return $result }
  }
  if ($result.ProxyText -and -not (Test-RpaProxyText $result.ProxyText)) { $refusal = "-Proxy takes the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it: give the credentials with -ProxyCredentialFile or -ProxyCredential." }
  elseif ($credentialGiven -and -not $result.ProxyText) { $refusal = '-ProxyCredential and -ProxyCredentialFile go with -Proxy, the proxy they are for.' }
  elseif ($AskCredential -and $CredentialFile) { $refusal = "Give the proxy's credentials one way: -ProxyCredentialFile or -ProxyCredential." }
  elseif ($credentialGiven -and (Test-RpaClearTextPac $result.ProxyText)) { $refusal = '-ProxyCredential and -ProxyCredentialFile do not go with a PAC file fetched over http: credentials are sent only to a proxy given by its address (-Proxy http://host:port) or named by a PAC file fetched over https://, because a PAC file fetched over http:// can be changed on the way to name another proxy.' }
  if ($refusal) { $result.Refusal = '{0} Nothing was changed.' -f $refusal; return $result }
  # Only from a file an administrator put where it is (Get-RpaFilePlaceProblem): the CA picks what this machine trusts,
  # the credentials the proxy's account. A path that cannot be resolved is refused, never read.
  foreach ($given in @($CaGiven, $CredentialFile)) {
    if (-not $given) { continue }
    try { $placeProblem = Get-RpaFilePlaceProblem (Get-RpaTypedPath $given) } catch { $placeProblem = '{0} cannot be used: {1}' -f $given, $_.Exception.Message }
    if ($placeProblem) { $result.Refusal = '{0} Nothing was changed.' -f $placeProblem; return $result }
  }
  try { if ($CaGiven) { $result.CaFile = Get-RpaTypedPath $CaGiven } } catch { $result.Refusal = '{0} Nothing was changed.' -f $_.Exception.Message; return $result }
  if ($CredentialFile) {
    try { $result.Credential = Read-RpaProxyCredentialFile (Get-RpaTypedPath $CredentialFile) }
    catch { $result.Refusal = "The proxy's credentials could not be read from {0}: {1} Nothing was changed." -f $CredentialFile, $_.Exception.Message }
  }
  $result
}

# connection.json, which only an enrollment makes: whether this machine is enrolled with RPA Control.
$connectionFile = Join-Path (Join-Path $env:ProgramData 'RPA Runner') 'connection.json'

$show = Join-Path $PSScriptRoot 'Show-RpaConnection.ps1'
$given = @{}
if ($ShowTokens) { $given.ShowTokens = $true }
if ($Address) { $given.Address = $Address }
$enrollGiven = [bool]($ControlUrl -or $Name -or $KeepInbound -or $Proxy -or $ProxyFile -or $ProxyCredentialFile -or $ProxyCredential -or $ControlCa)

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

  # The route to RPA Control, checked before the token is read: the same refusals as the installer's.
  $routeGiven = Get-RpaRouteGiven $Proxy $ProxyCredentialFile ([bool]$ProxyCredential) $ControlCa $ProxyFile
  if ($routeGiven.Refusal) {
    Write-Output $routeGiven.Refusal
    exit 1
  }
  $proxyText = $routeGiven.ProxyText
  $caFile = $routeGiven.CaFile
  $credential = $routeGiven.Credential
  # Enrolled already: RPA Control refuses the name this machine is enrolled under to a new key (name_taken).
  $enrolledBefore = Test-Path -LiteralPath $connectionFile -PathType Leaf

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
    $said = $shown -join ' '
    if ($enrolledBefore -and $said -cmatch 'RPA Control at \S+ refused the enrollment as (\S+): HTTP [0-9]+ name_taken\.') {
      $advice = "This machine is enrolled with RPA Control already. If {0} is the name it is enrolled under: to change how it reaches RPA Control (the proxy, its user name and password, the pinned CA), run rpa set-route, which needs no token and keeps the machine, its name and its machine id; to enroll it anew, with a new key, first release the name on RPA Control's side (control release {0}), then run rpa enroll again. If {0} is another machine's name, enroll this one under another name with -Name." -f $Matches[1]
    } else {
      $advice = Get-RpaEnrollmentAdvice $said
    }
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
if ($Command -eq 'set-route' -and -not $Action -and -not $File -and $given.Count -eq 0 -and -not $ControlUrl -and -not $Name -and -not $KeepInbound) {
  # An administrator, checked first: connection.json is for SYSTEM and administrators only.
  if (-not (New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Output 'rpa set-route changes connection.json, which only SYSTEM and administrators can read and change: run it from an administrator PowerShell. Nothing was changed.'
    exit 1
  }
  if (-not (Test-Path -LiteralPath $connectionFile -PathType Leaf)) {
    Write-Output 'This machine is not enrolled with RPA Control: rpa set-route changes how an enrolled machine reaches it. Enroll it with rpa enroll -ControlUrl <url>, which takes the same -Proxy, -ProxyCredentialFile, -ProxyCredential and -ControlCa. Nothing was changed.'
    exit 1
  }
  # A machine that pins a CA must be given the CA to pin: rpa set-route never stops pinning. That rule is the
  # program's, which reads connection.json and refuses before it reads its input or checks anything; so on such a
  # machine without -ControlCa nothing is checked or read here either (no credential file, no credential asked for), and
  # the program, given nothing on its input, says why.
  $pinned = $false
  try { $pinned = [bool](([IO.File]::ReadAllText($connectionFile) | ConvertFrom-Json).ca) } catch { }
  if ($pinned -and -not $ControlCa) {
    $routeGiven = @{ ProxyText = $(if ($Proxy -or $ProxyFile) { 'given' } else { '' }); CaFile = $null }
    $credential = $null
    $lines = @()
  } else {
    # The new route, checked before a credential is asked for: the same refusals as rpa enroll's.
    $routeGiven = Get-RpaRouteGiven $Proxy $ProxyCredentialFile ([bool]$ProxyCredential) $ControlCa $ProxyFile
    if ($routeGiven.Refusal) {
      Write-Output $routeGiven.Refusal
      exit 1
    }
    $credential = $routeGiven.Credential
    if ($ProxyCredential) {
      $credential = Get-Credential -Message ('The user name and password for the proxy {0}' -f ($routeGiven.ProxyText -replace '[?#].*$', ''))
      if (-not $credential) { Write-Output "No credentials for the proxy were given. Nothing was changed."; exit 1 }
    }
    # The proxy, and its user name and password, go to the program on its input only, as for rpa enroll. It checks
    # that RPA Control answers at the enrolled address by the new route before it writes anything.
    $lines = Get-RpaRouteLines $routeGiven.ProxyText $credential
  }
  try {
    # With -Proxy on a pinned machine without -ControlCa, --proxy and an empty input: the program refuses the pin
    # first, and could never take a route without its proxy.
    $arguments = 'set-route' + (Get-RpaRouteArguments $routeGiven.ProxyText $credential $routeGiven.CaFile)
    $result = Invoke-RpaSupervisorProgram (Join-Path (Join-Path $installDir 'runner') 'RpaSupervisor.exe') $arguments $lines 120 'RPA Control did not answer by the new route.'
  } catch {
    Write-Output ('{0} Nothing was changed.' -f $_.Exception.Message)
    exit 1
  } finally {
    $lines = $null
    $credential = $null
  }
  foreach ($line in @(($result.Output + "`n" + $result.Error) -split "`r?`n" | Where-Object { $_ })) { Write-Output $line }
  if ($result.Code -ne 0) { exit $result.Code }
  # connection.json has the new route: the RPA Supervisor reads it when it starts.
  try {
    Restart-Service -Name 'RPA Supervisor'
    Write-Output 'The RPA Supervisor was restarted and connects to RPA Control by the new route.'
  } catch {
    Write-Output ("Warning: the new route is written, but the RPA Supervisor could not be restarted ({0}): it keeps the route it had until it starts next. Restart it with: Restart-Service 'RPA Supervisor'" -f $_.Exception.Message)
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
if ($Command -eq 'diag' -and -not $File -and $given.Count -eq 0 -and -not $enrollGiven) {
  # An administrator, checked first: the supervisor's folder and connection.json are for SYSTEM and administrators only.
  # The check is the installer's (its module in the install folder); without the module, Windows is asked directly.
  $admin = $null
  try {
    Import-Module (Join-Path $installDir 'RpaInstall.psd1') -Force
    $admin = [bool](Test-RpaAdministrator)
  } catch { }
  if ($null -eq $admin) { $admin = (New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) }
  if (-not $admin) {
    Write-Output 'rpa diag reads files only SYSTEM and administrators can read (the supervisor''s log, connection.json): run it from an administrator PowerShell. Nothing was written.'
    exit 1
  }

  # Where the zip goes: the file given (ending in .zip), or a new file in the folder given, else in the current folder.
  # Never in the data folder or the install folder: the next rpa diag, and an uninstall, would find it there.
  $dataDir = Join-Path $env:ProgramData 'RPA Runner'
  $stamp = [DateTime]::UtcNow
  try { $target = Get-RpaTypedPath $(if ($Action) { $Action } else { '.' }) } catch { Write-Output ('{0} Nothing was written.' -f $_.Exception.Message); exit 1 }
  if ($target -notmatch '\.zip$') {
    $machine = $env:COMPUTERNAME -replace '[^A-Za-z0-9._-]', '_'
    $target = Join-Path $target ('rpa-diag-{0}-{1}.zip' -f $machine, $stamp.ToString('yyyyMMdd-HHmmss'))
  }
  $folder = Split-Path -Parent $target
  if (-not (Test-Path -LiteralPath $folder -PathType Container)) {
    Write-Output ('{0} is not a folder. Nothing was written.' -f $folder)
    exit 1
  }
  foreach ($own in $dataDir, $installDir) {
    if (($folder.TrimEnd('\') + '\').StartsWith($own.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
      Write-Output ('rpa diag writes nothing into {0}: give a folder outside it, such as your Desktop. Nothing was written.' -f $own)
      exit 1
    }
  }

  Add-RpaDiagTypes
  Add-Type -AssemblyName System.IO.Compression
  $logDir = Join-Path $dataDir 'logs'
  $supervisorDir = Join-Path $dataDir 'supervisor'
  # This machine's tokens, to take out of every text wherever they are.
  $known = @()
  foreach ($tokenFile in 'token', 'browser-token') {
    $read = Read-RpaDiagFile (Join-Path $dataDir $tokenFile) 4096
    if ($read -and $read.Text) { $known += $read.Text.Trim() }
  }
  $notes = New-Object Collections.Generic.List[string]
  $redacted = 0
  $lastFailure = $null

  # The zip, made new (never over a file that is there); a run that fails removes what it made.
  try { $stream = New-Object IO.FileStream($target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None) }
  catch { Write-Output ('{0} could not be made: {1} Nothing was written.' -f $target, $_.Exception.GetBaseException().Message); exit 1 }
  try {
    $zip = New-Object IO.Compression.ZipArchive($stream, [IO.Compression.ZipArchiveMode]::Create)
    function Add-RpaDiagEntry([string]$Name, [string]$Text) {
      $entry = $zip.CreateEntry($Name, [IO.Compression.CompressionLevel]::Optimal)
      $writer = New-Object IO.StreamWriter($entry.Open(), (New-Object Text.UTF8Encoding $false))
      try { $writer.Write($Text) } finally { $writer.Dispose() }
    }

    # The logs, current and rotated, by their names only: logs\ (the runner, the browser and their start scripts),
    # supervisor\ (the RPA Supervisor) and install.log in the install folder; and the runner's daily files of earlier
    # versions, the three newest. Each through the rules above.
    $sets = @(
      @{ Folder = $logDir; Into = 'logs'; Names = '^(runner|runner\.out|runner\.err|browser\.out|browser\.err|start-runner|start-browser)(\.[12])?\.log$'; Earlier = '^runner-[0-9]{8}\.log$' }
      @{ Folder = $supervisorDir; Into = 'supervisor'; Names = '^supervisor(\.[12])?\.log$'; Earlier = $null }
      @{ Folder = $installDir; Into = 'install'; Names = '^install(\.[12])?\.log$'; Earlier = $null }
    )
    foreach ($set in $sets) {
      $item = Get-Item -LiteralPath $set.Folder -Force -ErrorAction SilentlyContinue
      if (-not $item) { $notes.Add(('{0}: not there' -f $set.Folder)); continue }
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { $notes.Add(('{0}: not read: it is a link or junction, which is not followed' -f $set.Folder)); continue }
      try { $all = @([IO.Directory]::GetFiles($set.Folder) | ForEach-Object { [IO.Path]::GetFileName($_) }) }
      catch { $notes.Add(('{0}: not read: {1}' -f $set.Folder, $_.Exception.GetBaseException().Message)); continue }
      $names = @($all | Where-Object { $_ -match $set.Names } | Sort-Object)
      if ($set.Earlier) { $names += @($all | Where-Object { $_ -match $set.Earlier } | Sort-Object -Descending | Select-Object -First 3) }
      foreach ($logName in $names) {
        $read = Read-RpaDiagFile (Join-Path $set.Folder $logName) (51MB)
        if (-not $read) { continue }
        if ($read.Problem) { $notes.Add(('{0}\{1}: not read: {2}' -f $set.Folder, $logName, $read.Problem)); continue }
        if ($read.Cut) { $notes.Add(('{0}\{1}: cut to its last 51 MB, from the first whole line in them' -f $set.Folder, $logName)) }
        $clean = Protect-RpaDiagText $read.Text $known
        $redacted += $clean.Count
        Add-RpaDiagEntry ('{0}/{1}' -f $set.Into, $logName) $clean.Text
        if ($set.Into -eq 'supervisor' -and -not $lastFailure) {
          $fail = @($clean.Text -split "`r?`n" | Where-Object { $_ -cmatch '^\S+ FAIL ' } | Select-Object -Last 1)
          if ($fail.Count -gt 0) { $lastFailure = $fail[0] }
        }
      }
    }

    # The JSON files, each with only the fields named in its ConvertTo-RpaDiag function.
    $connection = $null
    # (No loop variable here is named like a parameter of this script, such as $File or $Name: it would be that
    # [string] variable, and a hashtable put in it would become the text System.Collections.Hashtable.)
    $jsonFiles = @(
      @{ Path = Join-Path $installDir 'install.json'; Entry = 'install.json'; Convert = 'ConvertTo-RpaDiagInstall' }
      @{ Path = Join-Path $dataDir 'connection.json'; Entry = 'connection.json'; Convert = 'ConvertTo-RpaDiagConnection' }
      @{ Path = Join-Path $dataDir 'policy.json'; Entry = 'policy.json'; Convert = 'ConvertTo-RpaDiagPolicy' }
      @{ Path = Join-Path $supervisorDir 'supervisor-state.json'; Entry = 'supervisor-state.json'; Convert = 'ConvertTo-RpaDiagState' }
    )
    $state = $null
    foreach ($json in $jsonFiles) {
      $read = Read-RpaDiagFile $json.Path (1MB)
      if (-not $read) { $notes.Add(('{0}: not there' -f $json.Path)); continue }
      if ($read.Problem) { $notes.Add(('{0}: not read: {1}' -f $json.Path, $read.Problem)); continue }
      $parsed = $null
      try { $parsed = $read.Text | ConvertFrom-Json } catch { }
      if (-not $parsed) { $notes.Add(('{0}: not JSON, so nothing of it was copied' -f $json.Path)); continue }
      if ($json.Entry -eq 'connection.json') { $connection = $parsed }
      if ($json.Entry -eq 'supervisor-state.json') { $state = $parsed }
      Add-RpaDiagEntry $json.Entry ((& $json.Convert $parsed $known) | ConvertTo-Json -Depth 6)
    }

    # rpa-diag.txt: the machine, the last error and what was left out.
    $summary = @(('rpa diag, {0:yyyy-MM-dd HH:mm:ss} UTC, on {1}' -f $stamp, $env:COMPUTERNAME))
    $summary += Get-RpaDiagFacts $installDir $dataDir ([bool]$connection) $known
    $summary += 'Last enrollment or connection error:'
    if ($state -and $state.lastFailure) { $summary += '  supervisor-state.json: {0}' -f (Protect-RpaDiagText ([string]$state.lastFailure) $known).Text }
    if ($lastFailure) { $summary += '  supervisor.log: {0}' -f $lastFailure }
    if (-not (($state -and $state.lastFailure) -or $lastFailure)) { $summary += '  none recorded' }
    $summary += 'Left out of this zip:'
    $summary += '  the tokens, the machine key, the certificates'' private keys, the bot user''s password (an LSA secret) and the'
    $summary += '  proxy''s user name and password; of install.json, connection.json, policy.json and supervisor-state.json'
    $summary += '  every field not named in rpa diag (the earlier values of sign-in settings, the arguments of allowed apps, a'
    $summary += '  proxy URL''s path and query); in the logs, every value of a secret''s shape and this machine''s tokens,'
    $summary += ('  replaced by [redacted] ({0} replaced).' -f $redacted)
    foreach ($note in $notes) { $summary += '  {0}' -f $note }
    Add-RpaDiagEntry 'rpa-diag.txt' (($summary -join "`r`n") + "`r`n")
    $zip.Dispose()
    $zip = $null
  } catch {
    $why = $_.Exception.GetBaseException().Message
    if ($zip) { try { $zip.Dispose() } catch { } }
    try { $stream.Dispose() } catch { }
    Remove-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue
    Write-Output ('rpa diag did not finish: {0} Nothing was left behind.' -f $why)
    exit 1
  } finally {
    try { $stream.Dispose() } catch { }
  }
  foreach ($note in $notes) { Write-Output $note }
  Write-Output ('{0} holds no passwords, tokens or keys; it holds the RPA logs, install.json, connection.json and policy.json without their secrets, the services and scheduled tasks, the package, Windows and WebView2 versions, the sessions, the proxy settings and the last connection error: send it to support as it is.' -f $target)
  exit 0
}
Write-Output 'Usage:'
Write-Output '  rpa connection [-ShowTokens] [-Address <name or address>]   the lines and values for the n8n credentials'
Write-Output '  rpa status                                                 the programs, the mode, the sessions and RPA Control'
Write-Output '  rpa policy apply <file>                                    RpaPolicy.exe apply <file>: shows the change and asks'
Write-Output '  rpa enroll -ControlUrl <url> [-Name <name>] [-KeepInbound] enrolls with RPA Control (the token is read from the input)'
Write-Output '             [{-Proxy <address or PAC URL> | -ProxyFile <file>} [-ProxyCredentialFile <file> | -ProxyCredential]]'
Write-Output '             [-ControlCa <file>]'
Write-Output '  rpa set-route [{-Proxy <address or PAC URL> | -ProxyFile <file>} [-ProxyCredentialFile <file> | -ProxyCredential]]'
Write-Output '                [-ControlCa <file>]                          changes how this enrolled machine reaches RPA Control (no token)'
Write-Output '  rpa set-password                                           stores a new password of the bot user (read from the input)'
Write-Output '  rpa diag [<folder or .zip file>]                           writes one zip for support, without passwords, tokens or keys'
exit 1
