# The installer's module, first of three files (RpaInstall.psd1 loads them into one module): what Install-Rpa.ps1 and
# Uninstall-Rpa.ps1 decide. Everything here runs on any platform and looks at nothing but its arguments, so that the
# rules can be tested without a Windows machine.
#
# The installer works in three parts:
#   Get-RpaMachineFacts    looks at the machine (Windows only; RpaInstall.Machine.ps1) and changes nothing
#   Get-RpaInstallPlan     turns the parameters and those facts into refusals, warnings, questions and an ordered
#                          list of steps (this file)
#   Invoke-RpaInstallPlan  runs exactly the listed steps, in order (Windows only; RpaInstall.Machine.ps1)
# The uninstaller has the same three: Get-RpaUninstallFacts, Get-RpaUninstallPlan (this file), Invoke-RpaUninstall.
# RpaInstall.SignIn.ps1 holds what -AutoSignIn changes, records and puts back.
#
# Who is not trusted: the bot user (and anything running as it) and every other standard user. The bot user can create
# files in the data directory and change what is in logs\. So the installer refuses a link or junction where it expects
# the data directory, logs\, policy-backups\, policy-changes\, policy.json or a token, refuses one of those that someone
# other than Administrators or SYSTEM owns (logs\ it takes over instead) and a file of those names that has a second
# name (a hard link), sets access rules through handles (Set-RpaAccessRules), which leaves rules that are in place
# as they are, never enters a link or junction and never changes one or a file with a second name, and removes
# folders through handles (Remove-RpaTree), which removes a link or junction inside as the link itself and does not
# enter it. A data directory that is there when the
# user of the install is new to it (a first install, another -User) is used only when everything in it belongs to
# Administrators, to SYSTEM or to that user, which must have been there already.
#
# Secrets: New-RpaSecret returns a new secret to its caller. No other function returns one in plain text, and none
# prints or logs one. A token is made inside the function that writes its file, and a generated password inside the
# function that creates the user; neither is ever a parameter of a command or goes through a pipeline, because
# PowerShell's module logging records both.

$script:MinimumBuild = 17763
$script:TaskPath = '\RPA\'
# The data directory's files the bot user may read and never change, and the step that writes each when it is missing.
$script:DataFiles = [ordered]@{ 'policy.json' = 'write policy'; 'token' = 'write token'; 'browser-token' = 'write browser-token' }
$script:SignInSteps = @('store sign-in password', 'turn on automatic sign-in', 'keep the desktop unlocked')
# What the browser package (rpa-browser-windows-x64.zip, unpacked into the package folder) adds to the package: the
# files an install with the browser needs, below the package folder. browser\VERSION is the version it was built for.
$script:BrowserFiles = @('browser\VERSION', 'browser\node.exe', 'browser\host\host.mjs', 'browser\host\run-server.mjs', 'browser\gate\gate.mjs', 'browser\node_modules\playwright\cli.js', 'scripts\start-browser.ps1')
# With -Unattended the runner and the browser listen on 127.0.0.1 at their port plus this, behind the RPA Supervisor.
$script:InnerPortOffset = 10000

# An IPv4 or IPv6 address, or a range in CIDR form (10.0.0.0/24). Nothing else: no name, no keyword, no list.
function Test-RpaAddress([string]$Text) {
  $address = $Text
  $prefix = $null
  $slash = $Text.IndexOf('/')
  if ($slash -ge 0) {
    $address = $Text.Substring(0, $slash)
    $prefix = $Text.Substring($slash + 1)
    if ($prefix -notmatch '^\d{1,3}$') { return $false }
  }
  if ($address -match '^\d{1,3}(\.\d{1,3}){3}$') {
    foreach ($part in $address.Split('.')) { if ([int]$part -gt 255) { return $false } }
    return ($null -eq $prefix -or [int]$prefix -le 32)
  }
  $parsed = $null
  if ($address -match '^[0-9A-Fa-f:]+$' -and $address.Contains(':') -and [Net.IPAddress]::TryParse($address, [ref]$parsed)) {
    return ($null -eq $prefix -or [int]$prefix -le 128)
  }
  $false
}

# RPA Control's address as -ControlUrl takes it: https, a host name or an IPv4 address, an optional port, and at most
# a / after it (the enrollment and the connection add their own paths). Only https, also to this machine itself: the
# RPA Supervisor connects to RPA Control over TLS only. RPA Control speaks plain HTTP behind a TLS proxy or load
# balancer, which serves the https address.
function Test-RpaControlUrl([string]$Text) {
  if (-not ($Text -match '^https://[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::([1-9][0-9]{0,4}))?/?$')) { return $false }
  -not $Matches[1] -or [int]$Matches[1] -le 65535
}

# A machine's name as RPA Control takes it (-Name): 1 to 63 of A-Z a-z 0-9 . _ -, starting with a letter or a digit.
function Test-RpaMachineName([string]$Text) {
  $Text -cmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$'
}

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

# The proxy of an install's parameters (Proxy), as the plan and the steps hand it on: the SecureString Install-Rpa.ps1
# and Get-RpaMsiParameters make of -Proxy and PROXY (its text without the spaces around it), or nothing for none or an
# empty one. It goes to a command only as that SecureString: PowerShell's module logging records what a command is
# given, and a PAC file's URL can hold a key in its query. (The tests give it as text, which comes back trimmed.)
function Get-RpaProxyParameter($Proxy) {
  if ($Proxy -is [Security.SecureString]) {
    if ($Proxy.Length -gt 0) { return $Proxy }
    return $null
  }
  $text = ([string]$Proxy).Trim()
  if ($text) { return $text }
  $null
}

# The enrollment token in a file (-EnrollmentTokenFile): its one line, without the spaces around it, as a SecureString.
# A file that is missing, empty, longer than 4 KiB or holds more than one line is refused, and no message holds what
# is in it. The text goes through no command and no pipeline (PowerShell's module logging records both).
function Read-RpaEnrollmentTokenFile([string]$Path) {
  $file = New-Object IO.FileInfo $Path
  if (-not $file.Exists) { throw 'There is no such file.' }
  if ($file.Length -gt 4096) { throw 'The file is longer than an enrollment token: put only the token in it.' }
  $text = [IO.File]::ReadAllText($file.FullName).Trim()
  if (-not $text) { throw 'The file is empty: put the enrollment token RPA Control made in it.' }
  if ($text.IndexOfAny([char[]]@("`r", "`n")) -ge 0) { throw 'The file holds more than one line: put only the enrollment token in it.' }
  $secure = New-Object Security.SecureString
  foreach ($char in $text.ToCharArray()) { $secure.AppendChar($char) }
  $text = $null
  $secure.MakeReadOnly()
  $secure
}

# The MSI's properties (msi\Rpa.wxs in the source tree), in the order its deferred action hands them to
# Install-Rpa.ps1 -FromMsi on the input: NAME=value for each, joined by ;. The hidden ones come last, the bot user's
# password at the very end, so that no value needs escaping: each value runs up to ;<the next name>=, the last to the
# end. A value that holds ;<the next name>= ends early and leaves that text in the next value, so a value that holds
# ;<its own name>= is refused. Each proxy and CA parameter of Install-Rpa.ps1 has its property (a test holds the
# two together): CONTROL_CA (-ControlCa), PROXY (-Proxy), PROXYUSER and PROXYPASSWORD (-ProxyCredential, and
# -ProxyCredentialFile, the other way to give it).
$script:MsiProperties = @('CONTROL_URL', 'MACHINENAME', 'BOTUSER', 'SIGNINMODE', 'WITHBROWSER', 'CONTROL_CA', 'ENROLLMENT_TOKEN', 'PROXY', 'PROXYUSER', 'PROXYPASSWORD', 'BOTPASSWORD')
# Hidden in the MSI (MsiHiddenProperties): no MSI log shows them, and here they are SecureStrings. PROXY too, since a
# PAC file's URL can hold a key in its query (and an address a password, which the plan refuses); the proxy's user
# name with its password: neither appears in a message or a log.
$script:MsiHiddenProperties = @('ENROLLMENT_TOKEN', 'PROXY', 'PROXYUSER', 'PROXYPASSWORD', 'BOTPASSWORD')

# The MSI's properties from -Reader (the installer's input, which the MSI's action writes), as a hashtable by name:
# text for each property, a SecureString or nothing for a hidden one. Input in another form, or over 64 KiB, is
# refused without showing any of it. The text goes through no command and no pipeline (PowerShell's module logging
# records both): the reader is the only argument, and every step is a method call.
function Read-RpaMsiInput([IO.TextReader]$Reader) {
  $form = 'The MSI handed its properties to the installer in a form this installer does not read. Install the MSI that came with this package.'
  $text = $Reader.ReadToEnd()
  if ($text.Length -gt 65536) { $text = $null; throw 'The MSI handed over more than 64 KiB of properties.' }
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  $names = $script:MsiProperties
  $result = @{}
  $at = 0
  for ($i = 0; $i -lt $names.Count; $i++) {
    $prefix = $names[$i] + '='
    if ($i -gt 0) { $prefix = ';' + $prefix }
    if ($text.Length -lt $at + $prefix.Length -or [string]::CompareOrdinal($text, $at, $prefix, 0, $prefix.Length) -ne 0) { $text = $null; throw $form }
    $start = $at + $prefix.Length
    if ($i -eq $names.Count - 1) { $end = $text.Length }
    else {
      $end = $text.IndexOf(';' + $names[$i + 1] + '=', $start, [StringComparison]::Ordinal)
      if ($end -lt 0) { $text = $null; throw $form }
    }
    if ($i -gt 0 -and $text.IndexOf(';' + $names[$i] + '=', $start, $end - $start, [StringComparison]::Ordinal) -ge 0) {
      $text = $null
      throw ('A value given to the MSI holds ;{0}=, which cannot be told from where {0} starts. Leave that text out of the values.' -f $names[$i])
    }
    if ($script:MsiHiddenProperties -contains $names[$i]) {
      $secure = $null
      if ($end -gt $start) {
        $secure = New-Object Security.SecureString
        for ($k = $start; $k -lt $end; $k++) { $secure.AppendChar($text[$k]) }
        $secure.MakeReadOnly()
      }
      $result[$names[$i]] = $secure
    } else { $result[$names[$i]] = $text.Substring($start, $end - $start) }
    $at = $end
  }
  $text = $null
  $result
}

# Install-Rpa.ps1's parameters from the MSI's properties (-Properties, what Read-RpaMsiInput returns) and the install
# that is there (-Install, install.json as an object, or nothing). Returns Parameters (User, UserPassword, ControlUrl,
# EnrollmentToken, Name, Proxy, ProxyCredential, ProxyCredentialGiven, ControlCa, Unattended, UnattendedGiven,
# AutoSignIn, WithBrowser, Force), Refusals and Notes. The MSI installs machines that dial out to RPA Control only. A
# first install enrolls with CONTROL_URL and ENROLLMENT_TOKEN, by the route PROXY, PROXYUSER, PROXYPASSWORD and
# CONTROL_CA give (the plan checks them as it checks -Proxy, -ProxyCredential and -ControlCa); an upgrade of such a
# machine keeps its connection with its route, user and data, and uses none of them. Nobody answers a question under
# msiexec /qn, so Force is always on. SIGNINMODE is unattended unless it says otherwise.
function Get-RpaMsiParameters([hashtable]$Properties, $Install) {
  $refusals = New-Object Collections.Generic.List[string]
  $notes = New-Object Collections.Generic.List[string]
  $parameters = @{
    User = 'rpa-runner'; UserPassword = $Properties.BOTPASSWORD; ControlUrl = ''; EnrollmentToken = $null; Name = ''
    Proxy = $null; ProxyCredential = $null; ProxyCredentialGiven = $false; ControlCa = ''
    Unattended = $true; UnattendedGiven = $true; AutoSignIn = $false; WithBrowser = $false; Force = $true
  }
  $user = ([string]$Properties.BOTUSER).Trim()
  if ($user) { $parameters.User = $user }
  elseif ($Install -and [string]$Install.user) { $parameters.User = [string]$Install.user }
  $mode = ([string]$Properties.SIGNINMODE).Trim()
  switch ($mode) {
    '' { }
    'unattended' { }
    'autosignin' { $parameters.Unattended = $false; $parameters.AutoSignIn = $true }
    'signedin' { $parameters.Unattended = $false }
    default { $refusals.Add(('SIGNINMODE={0} is not a sign-in mode: unattended (the default), autosignin or signedin.' -f $mode)) }
  }
  $browser = ([string]$Properties.WITHBROWSER).Trim()
  if ($browser -eq '1') { $parameters.WithBrowser = $true }
  elseif ($browser -and $browser -ne '0') { $refusals.Add(('WITHBROWSER={0} is not 0 or 1.' -f $browser)) }
  $url = ([string]$Properties.CONTROL_URL).Trim()
  $name = ([string]$Properties.MACHINENAME).Trim()
  # PROXY as -Proxy takes it, without the spaces around it, and still a SecureString (Get-RpaProxyParameter): through
  # method calls only, not a command that logging records.
  $proxy = $null
  if ($null -ne $Properties.PROXY) {
    $text = [Net.NetworkCredential]::new('', $Properties.PROXY).Password.Trim()
    if ($text) {
      $proxy = New-Object Security.SecureString
      foreach ($char in $text.ToCharArray()) { $proxy.AppendChar($char) }
      $proxy.MakeReadOnly()
    }
    $text = $null
  }
  $ca = ([string]$Properties.CONTROL_CA).Trim()
  $proxyUser = $Properties.PROXYUSER
  $proxyPassword = $Properties.PROXYPASSWORD
  if ($Install) {
    if ([string]$Install.connection -ne 'outbound') {
      $refusals.Add('RPA is installed on this machine, and n8n connects to it directly. The MSI installs and upgrades only machines that dial out to RPA Control: switch this one with rpa enroll first, or upgrade it with Get-Rpa.ps1.')
    } elseif ($url -or $name -or $proxy -or $ca -or $null -ne $Properties.ENROLLMENT_TOKEN -or $null -ne $proxyUser -or $null -ne $proxyPassword) {
      $notes.Add('This machine is enrolled with RPA Control already, and the upgrade keeps that and its route: CONTROL_URL, MACHINENAME, PROXY, CONTROL_CA, ENROLLMENT_TOKEN, PROXYUSER and PROXYPASSWORD are not used, and the token keeps its uses. To change the route, run rpa set-route on the machine.')
    }
  } elseif (-not $url) {
    $refusals.Add('The MSI installs a machine that dials out to RPA Control: give CONTROL_URL (its https address) and ENROLLMENT_TOKEN. To install a machine that n8n connects to, use Get-Rpa.ps1.')
  } else {
    $parameters.ControlUrl = $url
    $parameters.EnrollmentToken = $Properties.ENROLLMENT_TOKEN
    $parameters.Name = $name
    $parameters.Proxy = $proxy
    # The certificate's file on this machine, by its full path: the installer runs in the package's folder, not where
    # msiexec was started.
    if ($ca -and -not [IO.Path]::IsPathRooted($ca)) { $refusals.Add(('CONTROL_CA={0} is not a full path: give the full path of the CA certificate''s file on this machine.' -f $ca)) }
    $parameters.ControlCa = $ca
    # The user name as text (a PSCredential holds it so), through method calls only, not a command that logging records.
    $userName = ''
    if ($null -ne $proxyUser) { $userName = [Net.NetworkCredential]::new('', $proxyUser).Password.Trim() }
    if ([bool]$userName -ne ($null -ne $proxyPassword)) {
      $refusals.Add("PROXYUSER and PROXYPASSWORD go together: give both for a proxy that asks for them, or neither, and the proxy gets this machine's account.")
    } elseif ($userName) {
      $parameters.ProxyCredential = [Management.Automation.PSCredential]::new($userName, $proxyPassword)
      $parameters.ProxyCredentialGiven = $true
    }
    $userName = $null
  }
  @{ Parameters = $parameters; Refusals = $refusals.ToArray(); Notes = $notes.ToArray() }
}

# The line Install-Rpa.ps1 -FromMsi says first (it goes into the MSI log): each property of -Properties (what
# Read-RpaMsiInput returns) with its value, and for a hidden one only whether it was given.
function Format-RpaMsiProperties([hashtable]$Properties) {
  $parts = foreach ($name in $script:MsiProperties) {
    $value = $Properties[$name]
    if ($script:MsiHiddenProperties -contains $name) {
      if ($null -ne $value) { '{0} given' -f $name } else { '{0} not given' -f $name }
    } elseif ($value) { '{0} {1}' -f $name, $value }
    else { '{0} not given' -f $name }
  }
  'From the MSI: {0}.' -f ($parts -join ', ')
}

# The refusal for something found in the data directory that the installer will not use, or nothing. -State is what
# Get-RpaPathState returns. A link is refused always, and so is a file with more than one name: the installer gives
# what it finds under these names its own owner and access rules, and a second name for another file would hand that
# file to the bot user. An owner other than Administrators or SYSTEM is refused where -CheckOwner is given.
function Get-RpaPathRefusal([string]$Path, $State, [bool]$CheckOwner) {
  if (-not $State -or -not $State.Exists) { return $null }
  if ($State.IsLink) { return ('{0} is a link or junction. Remove it and run the installer again.' -f $Path) }
  if ($State.Links -gt 1) { return ('{0} has more than one name (a hard link). Check what it is, remove it, and run the installer again.' -f $Path) }
  if ($CheckOwner -and -not $State.OwnerTrusted) {
    return ('{0} exists and is owned by {1}. Check what is in it, remove it, and run the installer again.' -f $Path, $State.Owner)
  }
  $null
}

# The refusal for the first link or junction, or file with a second name (a hard link), that the walk of the data
# directory found (-Entries is what Get-RpaDataEntries returns), or nothing. It is made on every run: the installer
# sets access rules that pass on to what is inside the data directory and logs\, and through a second name they would
# reach another file.
function Get-RpaDataLinkRefusal($Entries) {
  if (-not $Entries -or -not $Entries.Link) { return $null }
  if ($Entries.Link.IsLink) { return ('{0} is a link or junction. Remove it and run the installer again.' -f $Entries.Link.Path) }
  '{0} has more than one name (a hard link). Check what it is, remove it, and run the installer again.' -f $Entries.Link.Path
}

# The refusals for what else is in a data directory that an install takes over (one that an uninstall kept, or that
# someone made by hand). -Entries is what Get-RpaDataEntries returns; -OwnSid is the account the run installs for when
# that account was there before the run, else nothing. A link and a file with a second name are refused, the first of
# them by name, and so is the first entry that could not be read (a folder that cannot be listed: what is in it is not
# known). Everything else must belong to Administrators, to SYSTEM or to that account (its logs, certificates and
# exports), and in policy-backups\ and policy-changes\ to Administrators or SYSTEM only; what does not is refused once,
# with the number of entries and the first of them.
function Get-RpaDataEntryRefusals([string]$DataDir, $Entries, [string]$OwnSid) {
  $refusals = @()
  if (-not $Entries) { return $refusals }
  $link = Get-RpaDataLinkRefusal $Entries
  if ($link) { $refusals += $link }
  if ($Entries.Unreadable) {
    $refusals += '{0} exists and is owned by {1}. Check what is in it, remove it, and run the installer again.' -f $Entries.Unreadable.Path, $Entries.Unreadable.Owner
  }
  $others = @(@($Entries.Owners | Where-Object { $_ -and (-not $OwnSid -or $_.Sid -ne $OwnSid) }) + @($Entries.Backups | Where-Object { $_ }) | Sort-Object { $_.Order })
  if ($others.Count -gt 0) {
    $number = 0
    foreach ($owner in $others) { $number += $owner.Number }
    if ($number -eq 1) {
      $refusals += '1 entry in {0} belongs to another account ({1}, owned by {2}). Remove the data directory with Uninstall-Rpa.ps1 -RemoveData, or remove that entry, and run the installer again.' -f $DataDir, $others[0].First, $others[0].Name
    } else {
      $refusals += '{0} entries in {1} belong to other accounts (the first: {2}, owned by {3}). Remove the data directory with Uninstall-Rpa.ps1 -RemoveData, or remove those entries, and run the installer again.' -f $number, $DataDir, $others[0].First, $others[0].Name
    }
  }
  $refusals
}

# What -Unattended changes, in words, for the installer to show before it changes anything: one line for each of its
# steps in -Steps and for what the bot user then has to know. -BrowserPort is 0 with -NoBrowser. With -ControlUrl the
# machine dials out to RPA Control, and the first lines say that instead of the port n8n connects to. No secret goes in.
function Get-RpaUnattendedNotice([string]$User, [int]$RunnerPort, [int]$BrowserPort, [int]$IdleSeconds, [string[]]$Steps, [string]$ControlUrl) {
  $ports = '{0}' -f $RunnerPort
  $inner = 'The runner listens on 127.0.0.1 only, at port {0}.' -f ($RunnerPort + $script:InnerPortOffset)
  if ($BrowserPort) {
    $ports = '{0} and {1}' -f $RunnerPort, $BrowserPort
    $inner = 'The runner and the browser listen on 127.0.0.1 only,'
  }
  if ($ControlUrl) {
    $lines = @(
      '-Unattended changes how this machine works:'
      '  - The service RPA Supervisor (RpaSupervisor.exe, running as SYSTEM, started with Windows) dials out to RPA Control'
      ('    at {0}. For each run RPA Control sends, it signs {1} in through a Remote Desktop' -f $ControlUrl, $User)
      ('    connection from this machine to itself, and signs it out again {0} s after the run. No inbound firewall rule' -f $IdleSeconds)
      '    is made, and the runner listens on 127.0.0.1 only: nothing on the network reaches it.'
    )
  } else {
    $lines = @(
      '-Unattended changes how this machine works:'
      ('  - The service RPA Supervisor (RpaSupervisor.exe, running as SYSTEM, started with Windows) listens on port {0}.' -f $ports)
      ('    When n8n connects, it signs {0} in through a Remote Desktop connection from this machine to itself,' -f $User)
      ('    and signs it out again {0} s after the last connection. {1}' -f $IdleSeconds, $inner)
    )
    if ($BrowserPort) { $lines += '    at port {0} and {1}.' -f ($RunnerPort + $script:InnerPortOffset), ($BrowserPort + $script:InnerPortOffset) }
  }
  if ($Steps -contains 'turn off automatic sign-in') {
    $lines += '  - Automatic sign-in of {0} is turned off, and the settings -AutoSignIn changed go back to what they were.' -f $User
  }
  if ($Steps -contains 'keep the automatic sign-in password for the supervisor') {
    $lines += '  - The password of {0} stays the same: the one stored for automatic sign-in is stored for the RPA Supervisor' -f $User
    $lines += '    instead, so no program of {0} loses data it protects with that password.' -f $User
  }
  $lines += '  - {0} is added to the group Remote Desktop Users, unless it is a member already.' -f $User
  if ($Steps -contains 'turn on Remote Desktop') {
    $lines += '  - Remote Desktop is turned on (it is off now). The installer turns on no firewall rule for Remote Desktop: the RPA'
    $lines += '    Supervisor connects from this machine to itself. Where a firewall rule that is on already, or a firewall that'
    $lines += '    is off, lets connections to port 3389 in, Remote Desktop can then be reached from the network.'
    $lines += '    Uninstall-Rpa.ps1 turns it off again.'
  }
  if ($Steps -contains "store the bot user's password for the supervisor") {
    $lines += '  - The password of {0} is stored on this machine for the RPA Supervisor. An administrator of this machine' -f $User
    $lines += '    can read it.'
  }
  if ($Steps -contains 'point the firewall rules at the supervisor' -or $Steps -contains 'point the firewall rule at the supervisor') {
    if ($BrowserPort) {
      $lines += '  - The firewall rules for port {0} let connections in to the RPA Supervisor instead of the runner and the' -f $ports
      $lines += '    browser.'
    } else { $lines += '  - The firewall rule for port {0} lets connections in to the RPA Supervisor instead of the runner.' -f $ports }
  }
  if ($Steps -contains 'sign the bot user out') {
    $lines += '  - {0} is signed out now (every session of {0}), so that the RPA Supervisor can sign it in for each run.' -f $User
  }
  $lines += '  - While someone is signed in as {0}, at the console or over Remote Desktop, runs are refused.' -f $User
  $lines += '  Uninstall-Rpa.ps1 puts these settings back to what they were.'
  $lines
}

# What adding the browser to an install, or removing it, changes, in words, for the installer to show before it changes
# anything: the browser's port and firewall rule, its files, task, token and certificate, and who can act as the bot
# user through it. -AllowFrom is what the firewall rules let in (nothing without rules). No secret goes in.
function Get-RpaBrowserChangeNotice([bool]$Add, [string]$User, [int]$BrowserPort, $AllowFrom, [bool]$Unattended, [string]$DataDir, [string[]]$Steps) {
  if ($Add) {
    $rule = 'No firewall rule is added for it (-NoFirewall).'
    if ($AllowFrom) {
      $from = 'any address'
      if (@($AllowFrom) -notcontains 'any') { $from = @($AllowFrom) -join ', ' }
      $rule = 'The firewall rule RPA-Browser-In lets {0} in to it.' -f $from
    }
    $listens = 'It listens on port {0}.' -f $BrowserPort
    if ($Unattended) { $listens = 'The RPA Supervisor listens on port {0} too, and passes connections to the browser at 127.0.0.1 port {1}.' -f $BrowserPort, ($BrowserPort + $script:InnerPortOffset) }
    return @(
      '-WithBrowser adds the RPA browser to this install:'
      '  - The browser (Node.js, Playwright and a Chromium browser) is installed, and the scheduled task \RPA\RPA Browser'
      ('    starts it when {0} signs in.' -f $User)
      ('  - {0} {1}' -f $listens, $rule)
      ('  - A browser token and a certificate are made in {0}.' -f $DataDir)
      ('  - Whoever holds the browser token and can reach port {0} acts as {1} through the browser. It can read the' -f $BrowserPort, $User)
      ("    files {0} can read, the runner's token among them." -f $User)
    )
  }
  $what = 'Its scheduled task \RPA\RPA Browser and its files are removed.'
  if ($Steps -contains 'remove the browser firewall rule') { $what = 'Its scheduled task \RPA\RPA Browser, its firewall rule RPA-Browser-In and its files are removed.' }
  $lines = @(
    '-NoBrowser removes the RPA browser from this install:'
    ('  - {0}' -f $what)
    ('  - Its token and certificate are removed from {0}. The RPA Browser credential in n8n then stops working.' -f $DataDir)
  )
  if ($Unattended) { $lines += '  - The RPA Supervisor no longer listens on port {0}.' -f $BrowserPort }
  $lines
}

# Whether Install-Rpa.ps1 was given no sign-in mode: none of -Unattended (also not -Unattended:$false), -AutoSignIn
# and -UserPassword. A first install for a new local bot user on Windows Server is then an unattended install.
function Test-RpaNoModeGiven([hashtable]$Parameters) {
  -not $Parameters.Unattended -and -not $Parameters.UnattendedGiven -and -not $Parameters.AutoSignIn -and $null -eq $Parameters.UserPassword
}

# Why the install cannot have the browser that -WithBrowser or the install asks for, or nothing: the package folder
# (-Facts.PackageDir) lacks the browser files, or holds them for another version. -Kept says that the browser is there
# because the install has it (no -WithBrowser), which -NoBrowser would remove.
function Get-RpaBrowserFilesRefusal([hashtable]$Facts, [bool]$Kept) {
  $folder = [string]$Facts.PackageDir
  $version = [string]$Facts.PackageVersion
  if ($Facts.BrowserFiles -ne 'present') {
    if ($Kept) { return ('This install has the browser, and its files are not in {0}: run Get-Rpa.ps1 -WithBrowser, unpack rpa-browser-windows-x64.zip into that folder (Expand-Archive <path of the zip> -DestinationPath "{0}") and run this again, or remove the browser with -NoBrowser.' -f $folder) }
    return ('The browser files are not in {0}: run Get-Rpa.ps1 -WithBrowser, or unpack rpa-browser-windows-x64.zip into that folder (Expand-Archive <path of the zip> -DestinationPath "{0}") and run this again.' -f $folder)
  }
  if ([string]$Facts.BrowserVersion -eq $version) { return $null }
  if ($Kept) { return ('This install has the browser, and the browser files in {0} are of version {1}, and the package is version {2}: unpack the rpa-browser-windows-x64.zip of version {2} into that folder, or remove the browser with -NoBrowser.' -f $folder, $Facts.BrowserVersion, $version) }
  'The browser files in {0} are of version {1}, and the package is version {2}: unpack the rpa-browser-windows-x64.zip of version {2} into that folder.' -f $folder, $Facts.BrowserVersion, $version
}

# Decides what an install does. -Parameters holds Install-Rpa.ps1's parameters (User, UserPassword, RunnerPort,
# BrowserPort, NoBrowser, WithBrowser, NoFirewall, AllowFrom, AllowFromAnyAddress, IncludePublicNetwork, Address,
# AutoSignIn, Unattended, UnattendedGiven, IdleSeconds, IdleSecondsGiven, ControlUrl, EnrollmentToken,
# EnrollmentTokenFile, Name, Proxy, ProxyCredential, ProxyCredentialGiven, ProxyCredentialFile, ControlCa, Force); -Facts is what Get-RpaMachineFacts returns. With a
# refusal there are no steps: the installer changes nothing. Questions are what the installer has confirmed with YES before the
# first step (with -Force they are warnings). AllowFrom in the result is what the firewall rules let in: addresses and
# ranges, or the one word any, or nothing without rules; PublicNetwork says whether the rules also apply on networks
# Windows treats as Public. Notice is what -Unattended changes, in lines to show and confirm before the first step, when
# an earlier run has not set it up already; without a sign-in mode its first two lines say that the install is
# unattended for that reason. Unattended and IdleSeconds are the mode and idle time the install gets: an upgrade keeps
# them from the record unless -Unattended or -IdleSeconds is given. Browser says whether the install has the browser:
# -WithBrowser adds it, an upgrade without -WithBrowser or -NoBrowser keeps what the install has (as it keeps the
# sign-in mode), and -NoBrowser leaves it out, or removes it from an install that has it. Install-Rpa.ps1 hands it on
# to Invoke-RpaInstallPlan as NoBrowser. BrowserNotice is what adding the browser to an install, or removing it from
# one, changes, in lines to show and confirm before the first step (a first install has no such lines). Address is the
# name or address n8n reaches this machine at, for the connection lines: -Address, or on an upgrade the one the install
# records. AskAddress says whether Install-Rpa.ps1 may ask for one behind a NAT (Read-RpaReachableAddress): when there
# is none, neither -Force nor -Unattended was given, and n8n connects to this machine. Outbound says whether the machine
# dials out to RPA Control instead (-ControlUrl, whose address is ControlUrl, or an install that does): then there is no
# firewall rule, no Connection Line and no address to ask for. MachineName is the name it enrolls under (-Name), or
# nothing for the computer's name. The plan never holds the enrollment token.
function Get-RpaInstallPlan {
  param(
    [Parameter(Mandatory = $true)][hashtable]$Parameters,
    [Parameter(Mandatory = $true)][hashtable]$Facts
  )
  $user = [string]$Parameters.User
  $hasPassword = $null -ne $Parameters.UserPassword
  $upgrade = [bool]$Facts.Installed
  $installedBrowser = $upgrade -and [bool]$Facts.InstalledBrowser
  $browser = [bool]$Parameters.WithBrowser -or ($installedBrowser -and -not $Parameters.NoBrowser)
  # powershell -File hands a,b over as one string, so every -AllowFrom value is split at its commas.
  $given = @($Parameters.AllowFrom | ForEach-Object { ([string]$_).Split(',') } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  $any = [bool]$Parameters.AllowFromAnyAddress
  $includePublic = [bool]$Parameters.IncludePublicNetwork
  $firewall = -not $Parameters.NoFirewall
  # An install made with -NoFirewall stays without rules when an upgrade says nothing about the firewall.
  $noRulesRecorded = [bool]$Facts.Installed -and (@($Facts.InstalledAllowFrom) -contains 'none')
  if ($noRulesRecorded -and $given.Count -eq 0 -and -not $any -and -not $includePublic) { $firewall = $false }
  # A machine that dials out to RPA Control: -ControlUrl on a first install enrolls it (its last step), and every
  # upgrade keeps install.json's connection. n8n never connects to it, so no firewall rule is made.
  $controlUrl = ([string]$Parameters.ControlUrl).Trim()
  $enroll = [bool]$controlUrl
  # The machine's name at RPA Control (-Name), else the computer's name, which RpaSupervisor.exe enroll takes.
  $machineName = ([string]$Parameters.Name).Trim()
  $outbound = $enroll -or ($upgrade -and [string]$Facts.InstalledConnection -eq 'outbound')
  if ($outbound) { $firewall = $false }
  $autoSignIn = [bool]$Parameters.AutoSignIn
  $runnerPort = [int]$Parameters.RunnerPort
  $browserPort = [int]$Parameters.BrowserPort
  # An install that an earlier run made with -Unattended.
  $wasUnattended = $upgrade -and [string]$Facts.InstalledMode -eq 'unattended'
  # An upgrade keeps the recorded mode, as it keeps automatic sign-in: only -Unattended:$false goes back to the
  # signed-in mode. The idle time stays what the install recorded unless -IdleSeconds is given.
  $unattended = [bool]$Parameters.Unattended -or ($wasUnattended -and -not $Parameters.UnattendedGiven)
  # Without a mode, a first install for a new local bot user on Windows Server is unattended; on Windows 10 or 11 it is
  # refused, with the sentence that names -AutoSignIn.
  $defaultMode = (Test-RpaNoModeGiven $Parameters) -and -not $upgrade -and -not $Facts.UserExists -and -not $Facts.UserIsDomain -and [bool]$Facts.IsServer
  if ($defaultMode) { $unattended = $true }
  $idleSeconds = [int]$Parameters.IdleSeconds
  if ($wasUnattended -and -not $Parameters.IdleSecondsGiven -and $null -ne $Facts.InstalledIdleSeconds) { $idleSeconds = [int]$Facts.InstalledIdleSeconds }
  # An install with automatic sign-in for this same bot user moves to -Unattended with the password it has: the one
  # stored for automatic sign-in (or -UserPassword), so that no program of the bot user loses what it protects with it.
  $convert = $unattended -and $upgrade -and [bool]$Facts.InstalledAutoSignInForUser -and [bool]$Facts.UserExists
  # The way back, -Unattended:$false -AutoSignIn for the same bot user, keeps the password the same way: the one stored
  # for the RPA Supervisor (or -UserPassword) becomes the automatic sign-in password before the supervisor goes.
  $back = $autoSignIn -and -not $unattended -and $upgrade -and [bool]$Facts.InstalledSupervisorSecret -and [bool]$Facts.InstalledForUser -and [bool]$Facts.UserExists
  # The password an earlier run with -Unattended stored for this same user stays, while install.json records it.
  $secretKept = $unattended -and $wasUnattended -and [bool]$Facts.InstalledForUser -and [bool]$Facts.UserExists -and [bool]$Facts.InstalledSupervisorSecret
  # The data directory an install with -Unattended for this same bot user left behind (Uninstall-Rpa.ps1 without
  # -RemoveData keeps it, with the supervisor's folder, and the bot user; it removes install.json and the stored
  # password). Nobody knows the password the installer generated, so that user cannot be signed in unattended again,
  # and an install without a mode would end signed in by hand.
  $afterUnattended = -not $upgrade -and [bool]$Facts.UserExists -and $Facts.SupervisorDirState -and [bool]$Facts.SupervisorDirState.Exists -and
    [bool](@($Facts.EarlierUsers) | Where-Object { $_ -and $_.Sid -eq [string]$Facts.UserSid })
  # A local user that does not exist is created, on a first install and on an upgrade (someone removed it since).
  $createUser = -not $Facts.UserExists -and -not $Facts.UserIsDomain
  # Automatic sign-in that an earlier run turned on for this same user stays as it is.
  $signInKept = $autoSignIn -and $upgrade -and [bool]$Facts.InstalledAutoSignInForUser -and [bool]$Facts.UserExists
  # An upgrade that names another user than the one install.json records.
  $userChanged = $upgrade -and [bool]$Facts.InstalledUser -and -not $Facts.InstalledForUser
  # A first install over a data directory whose access rules name another user: the bot user of an earlier install
  # (the uninstaller takes the bot user from these rules too, when install.json is gone).
  $earlier = @($Facts.EarlierUsers | Where-Object { $_ -and $_.Sid -ne [string]$Facts.UserSid })
  $previousUser = $null
  if ($userChanged) { $previousUser = [string]$Facts.InstalledUser }
  elseif (-not $upgrade -and $earlier.Count -gt 0) { $previousUser = [string]$earlier[0].Name }
  # That user could read both tokens, so a change of user replaces them.
  $tokens = @('token', 'browser-token' | Where-Object { $Facts.DataFiles -and $Facts.DataFiles[$_] -and $Facts.DataFiles[$_].Exists })
  $replaceTokens = [bool]$previousUser -and $tokens.Count -gt 0
  $allowFrom = $null
  $publicNetwork = $false
  $refusals = New-Object Collections.Generic.List[string]
  $warnings = New-Object Collections.Generic.List[string]
  $questions = New-Object Collections.Generic.List[string]
  $steps = New-Object Collections.Generic.List[string]

  # Without these two nothing else can be judged (the other facts are not even gathered).
  if (-not $Facts.IsAdmin) { $refusals.Add('Run Install-Rpa.ps1 from an administrator PowerShell.') }
  if (-not $Facts.Is64Bit -or $Facts.OsBuild -lt $script:MinimumBuild) {
    $refusals.Add('Windows 10 1809, Windows 11 or Windows Server 2019 or later (64-bit) is required.')
  }

  if ($refusals.Count -eq 0) {
    if ($Parameters.WithBrowser -and $Parameters.NoBrowser) {
      $refusals.Add('-WithBrowser and -NoBrowser cannot be used together: -WithBrowser adds the browser, -NoBrowser leaves it out or removes it. Choose one.')
    } elseif ($browser) {
      $filesRefusal = Get-RpaBrowserFilesRefusal $Facts (-not $Parameters.WithBrowser)
      if ($filesRefusal) { $refusals.Add($filesRefusal) }
    }
    if ($browser -and $runnerPort -eq $browserPort) {
      $refusals.Add(('-RunnerPort and -BrowserPort are both {0}. Give each its own port.' -f $runnerPort))
    } else {
      # On an upgrade the installed runner and browser hold their ports, so only a port that changes is checked.
      $ports = @()
      if (-not ($upgrade -and $Facts.InstalledRunnerPort -eq $runnerPort)) { $ports += $runnerPort }
      if ($browser -and -not ($upgrade -and $Facts.InstalledBrowser -and $Facts.InstalledBrowserPort -eq $browserPort)) { $ports += $browserPort }
      foreach ($port in $ports) {
        $process = $null
        if ($Facts.PortsInUse) { $process = $Facts.PortsInUse[$port] }
        if ($process) { $refusals.Add(('Port {0} is in use by {1}. Choose another with -RunnerPort or -BrowserPort.' -f $port, $process)) }
      }
      # Behind the RPA Supervisor the runner and the browser listen on their port + 10000, which must be free too (on
      # an upgrade of an unattended install, the installed ones hold those of the ports that stay).
      if ($unattended) {
        $inner = @()
        foreach ($service in @(@{ Name = 'RunnerPort'; What = 'the runner'; Port = $runnerPort; Installed = $Facts.InstalledRunnerPort }, @{ Name = 'BrowserPort'; What = 'the browser'; Port = $browserPort; Installed = $Facts.InstalledBrowserPort })) {
          if ($service.Name -eq 'BrowserPort' -and -not $browser) { continue }
          if ($service.Port + $script:InnerPortOffset -gt 65535) {
            $refusals.Add(('-{0} {1} is too high for -Unattended: {2} then listens on port {1} + {3} on 127.0.0.1, so the highest is {4}.' -f $service.Name, $service.Port, $service.What, $script:InnerPortOffset, (65535 - $script:InnerPortOffset)))
          } elseif (-not ($wasUnattended -and $service.Installed -eq $service.Port)) { $inner += $service.Port + $script:InnerPortOffset }
        }
        if ($browser -and ($browserPort -eq $runnerPort + $script:InnerPortOffset -or $runnerPort -eq $browserPort + $script:InnerPortOffset)) {
          $refusals.Add(('-RunnerPort {0} and -BrowserPort {1} do not work together with -Unattended: the runner and the browser then also listen on {2} and {3}, and all four ports must differ.' -f $runnerPort, $browserPort, ($runnerPort + $script:InnerPortOffset), ($browserPort + $script:InnerPortOffset)))
        }
        foreach ($port in $inner) {
          $process = $null
          if ($Facts.PortsInUse) { $process = $Facts.PortsInUse[$port] }
          if ($process) { $refusals.Add(('Port {0} is in use by {1}. With -Unattended the runner and the browser listen on their port + {2} on 127.0.0.1; choose another -RunnerPort or -BrowserPort.' -f $port, $process, $script:InnerPortOffset)) }
        }
      }
    }

    # A domain user as Windows and the RPA Supervisor take it: DOMAIN\name. It is never created or changed here.
    $nameRefusal = Get-RpaUserNameRefusal $user ([bool]$Facts.UserIsDomain)
    if ($nameRefusal) { $refusals.Add($nameRefusal) }
    elseif ($Facts.UserIsDomain -and -not $Facts.UserExists) {
      $refusals.Add(('{0} does not exist. Create it in your directory first; the installer only creates local users.' -f $user))
    }
    # The runner treats its own user as an administrator when it is one, so the bot user must not be.
    if ($Facts.UserExists -and $Facts.UserIsAdmin) {
      $refusals.Add(('{0} is an administrator. The bot user must be a standard user.' -f $user))
    }
    if ($upgrade -and $Facts.InstalledAutoSignInUser -and -not $Facts.InstalledAutoSignInForUser) {
      # Windows would go on signing the first user in, and install.json would name the new one: the uninstaller could
      # no longer tell whose sign-in it has to turn off.
      $refusals.Add(('Automatic sign-in is set up for {0}. Uninstall with -RemoveData first, then install for {1}.' -f $Facts.InstalledAutoSignInUser, $user))
    } else {
      # An existing user's password is never changed, so automatic sign-in can only store one that is given.
      if ($back -and -not $hasPassword) {
        if ($Facts.SupervisorPassword -eq 'wrong') {
          $refusals.Add(('Windows does not accept the password stored for the RPA Supervisor of {0} any more, so -AutoSignIn cannot keep it. Give the password of {0} with -UserPassword, or install for a new bot user with -User.' -f $user))
        } elseif ($Facts.SupervisorPassword -ne 'ok') {
          $refusals.Add(('The RPA Supervisor of {0} has no stored password that the installer can read, so -AutoSignIn cannot keep it. Give the password of {0} with -UserPassword, or install for a new bot user with -User.' -f $user))
        }
      }
      elseif ($autoSignIn -and $Facts.UserExists -and -not $hasPassword -and -not $signInKept) {
        $refusals.Add(('-AutoSignIn for the existing user {0} needs -UserPassword. A password the installer generated earlier is not known to anyone: set a new password for {0} and pass it, or remove {0} so the installer creates it again. A new password makes what the programs of {0} protected with the old one unreadable (the entries of an authenticator application, the certificate of the runner), so where such data exists a new bot user (-User) is the safer way. After a new password the runner cannot read its certificate: remove it and put the new fingerprint into the n8n credential (docs/install/windows.md, section 10).' -f $user))
      }
      if ($autoSignIn -and $Facts.UserExists -and $hasPassword -and $Facts.UserPasswordWrong) {
        $refusals.Add(('The password given for {0} is not correct.' -f $user))
      }
    }
    # A domain user's password is known to your directory and its owners: only the stored copy is gone. Under the MSI
    # (msiexec /x ran the uninstaller) the ways out are its properties.
    if ($Parameters.FromMsi -and $Facts.UserIsDomain) {
      $afterUnattendedRefusal = ('{0} was the bot user of an unattended install, and the uninstall removed the password stored for it. Give its password as BOTPASSWORD.' -f $user)
    } elseif ($Parameters.FromMsi) {
      $afterUnattendedRefusal = ('{0} was the bot user of an unattended install, and the uninstall removed the password stored for it: give the password of {0} as BOTPASSWORD. When the installer made {0}, nobody knows its password: set a new one for {0} on this machine, remove runner-certificate.pfx.bin from the data directory (the runner cannot read it after a new password, and makes a new one), and give that as BOTPASSWORD.' -f $user)
    } elseif ($Facts.UserIsDomain) {
      $afterUnattendedRefusal = ('{0} was the bot user of an install with -Unattended, and Uninstall-Rpa.ps1 removed the password stored for it. To have the RPA Supervisor sign {0} in again, run this again with -Unattended -UserPassword (Read-Host ''Password of {0}'' -AsSecureString). To have a person sign {0} in instead, add -Unattended:$false.' -f $user)
    } else {
      $afterUnattendedRefusal = ('{0} was the bot user of an install with -Unattended. Uninstall-Rpa.ps1 removed the password stored for it, and the password the installer generated is not known to anyone, so this install cannot sign {0} in unattended. Either set a new password for {0} and run this again with -Unattended -UserPassword <that password> (the runner then cannot read its certificate: remove it and put the new fingerprint into the n8n credential, docs/install/windows.md, section 10); or run Uninstall-Rpa.ps1 -RemoveData, remove {0} and install again, which makes new tokens and Connection Lines. To have a person sign {0} in instead, add -Unattended:$false.' -f $user)
    }
    # Without a mode, that install would end in another mode than the machine had: it stops and says why.
    if ($afterUnattended -and (Test-RpaNoModeGiven $Parameters)) { $refusals.Add($afterUnattendedRefusal) }
    # With -Unattended a user the installer creates gets a random password, which is stored for the RPA Supervisor.
    if ($createUser -and -not $autoSignIn -and -not $unattended -and -not $hasPassword) {
      $refusals.Add(('Give -UserPassword for the new user {0}, or use -AutoSignIn to have a random password stored for automatic sign-in.' -f $user))
    }

    if ($Parameters.IdleSecondsGiven -and -not $unattended) { $refusals.Add('-IdleSeconds is for -Unattended only.') }
    if ($unattended) {
      # Not tested on a desktop edition, which also allows one interactive session at a time.
      if (-not $Facts.IsServer) {
        $refusals.Add('-Unattended is for Windows Server 2019 or later. It was not tested on Windows 10 or 11, so the installer does not set it up there. Install without -Unattended, and have the bot user signed in (-AutoSignIn, or by hand).')
      }
      if ($autoSignIn -and -not $Parameters.Unattended) {
        $refusals.Add('This install was made with -Unattended, which an upgrade keeps. To use -AutoSignIn instead, run the installer with -Unattended:$false -AutoSignIn.')
      } elseif ($autoSignIn) {
        $refusals.Add('-Unattended and -AutoSignIn cannot be used together: -AutoSignIn keeps the bot user signed in, -Unattended signs it in only for the runs. Choose one.')
      }
      # The RPA Supervisor connects to the standard Remote Desktop port.
      if ($Facts.RemoteDesktopPort -and [int]$Facts.RemoteDesktopPort -ne 3389) {
        $refusals.Add(('-Unattended needs Remote Desktop on port 3389, where the RPA Supervisor connects, and this machine sets it to port {0} (PortNumber of RDP-Tcp).' -f $Facts.RemoteDesktopPort))
      }
      # Windows would sign the bot user in by itself, and the supervisor refuses a session it did not create.
      if ($upgrade -and $Facts.InstalledAutoSignInUser -and $Facts.InstalledAutoSignInForUser -and -not $convert) {
        $refusals.Add(('Automatic sign-in is set up for {0}, and with -Unattended nobody may be signed in by Windows itself. Run Uninstall-Rpa.ps1 first, which turns automatic sign-in off, then install with -Unattended.' -f $Facts.InstalledAutoSignInUser))
      }
      elseif ($convert -and -not $hasPassword -and $Facts.AutoSignInPassword -eq 'missing') {
        $refusals.Add(('Automatic sign-in of {0} has no stored password that the installer can read, so -Unattended cannot keep it. Give the password of {0} with -UserPassword, or install for a new bot user with -User.' -f $user))
      }
      elseif ($convert -and -not $hasPassword -and $Facts.AutoSignInPassword -eq 'wrong') {
        $refusals.Add(('Windows does not accept the password stored for automatic sign-in of {0} any more, so -Unattended cannot keep it. Give the password of {0} with -UserPassword, or install for a new bot user with -User.' -f $user))
      }
      elseif ($afterUnattended -and -not $hasPassword) { $refusals.Add($afterUnattendedRefusal) }
      # A domain user's password is your directory's: the supervisor signs in with it, and rpa set-password stores the
      # next one after a change.
      elseif ($Facts.UserIsDomain -and $Facts.UserExists -and -not $hasPassword -and -not $secretKept -and -not $convert) {
        $refusals.Add(("-Unattended for the domain user {0} needs its password, which the RPA Supervisor signs {0} in with: -UserPassword (Read-Host 'Password of {0}' -AsSecureString). When your directory changes it, store the new one with rpa set-password." -f $user))
      }
      elseif ($Facts.UserExists -and -not $hasPassword -and -not $secretKept -and -not $convert) {
        $refusals.Add(('-Unattended for the existing user {0} needs -UserPassword: the RPA Supervisor signs {0} in with it. A password the installer generated earlier is not known to anyone: set a new password for {0} and pass it, or remove {0} so the installer creates it again. A new password makes what the programs of {0} protected with the old one unreadable (the entries of an authenticator application, the certificate of the runner), so where such data exists a new bot user (-User) is the safer way. After a new password the runner cannot read its certificate: remove it and put the new fingerprint into the n8n credential (docs/install/windows.md, section 10).' -f $user))
      }
      elseif ($Facts.UserExists -and $hasPassword -and $Facts.UserPasswordWrong -and -not $autoSignIn) {
        $refusals.Add(('The password given for {0} is not correct.' -f $user))
      }
      # The supervisor signs in through the Remote Desktop service, and depends on it: a disabled one cannot start.
      if ($Facts.RemoteDesktopServiceDisabled) {
        $refusals.Add('-Unattended needs the Remote Desktop service (TermService), which is disabled on this machine: set it to start (Set-Service TermService -StartupType Manual) and run the installer again.')
      }
      # The service's folder: it writes its log and state there as SYSTEM, and refuses to start in one it cannot trust.
      $supervisorRefusal = Get-RpaPathRefusal $Facts.SupervisorDir $Facts.SupervisorDirState $true
      if ($supervisorRefusal) { $refusals.Add($supervisorRefusal) }
    }

    # The enrollment token comes as a SecureString (-EnrollmentToken) or in a file (-EnrollmentTokenFile), never as
    # text on the command line, and only with RPA Control's address.
    $tokenGiven = $null -ne $Parameters.EnrollmentToken
    $tokenFileGiven = [bool]$Parameters.EnrollmentTokenFile
    if (($tokenGiven -or $tokenFileGiven) -and -not $enroll) { $refusals.Add('-EnrollmentToken and -EnrollmentTokenFile go with -ControlUrl, the address of RPA Control.') }
    # The proxy and the pinned CA, which the RPA Supervisor keeps from the enrollment: only with RPA Control's address.
    # The proxy's credentials come as a PSCredential (-ProxyCredential (Get-Credential)) or in a file, never as text.
    $proxy = Get-RpaProxyParameter $Parameters.Proxy
    $proxyCredentialGiven = [bool]$Parameters.ProxyCredentialGiven
    $proxyCredentialFileGiven = [bool]$Parameters.ProxyCredentialFile
    $routeGiven = $proxy -or $proxyCredentialGiven -or $proxyCredentialFileGiven -or [bool]$Parameters.ControlCa
    if ($routeGiven -and -not $enroll) { $refusals.Add('-Proxy, -ProxyCredential, -ProxyCredentialFile and -ControlCa go with -ControlUrl, the address of RPA Control.') }
    elseif ($routeGiven) {
      if ($proxy -and -not (Test-RpaProxyText $proxy)) { $refusals.Add("-Proxy takes the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it: give the credentials with -ProxyCredentialFile or -ProxyCredential.") }
      if (($proxyCredentialGiven -or $proxyCredentialFileGiven) -and -not $proxy) { $refusals.Add('-ProxyCredential and -ProxyCredentialFile go with -Proxy, the proxy they are for.') }
      elseif ($proxyCredentialGiven -and $proxyCredentialFileGiven) { $refusals.Add("Give the proxy's credentials one way: -ProxyCredentialFile or -ProxyCredential.") }
      elseif (($proxyCredentialGiven -or $proxyCredentialFileGiven) -and (Test-RpaClearTextPac $proxy)) { $refusals.Add('-ProxyCredential and -ProxyCredentialFile do not go with a PAC file fetched over http: credentials are sent only to a proxy given by its address (-Proxy http://host:port) or named by a PAC file fetched over https://, because a PAC file fetched over http:// can be changed on the way to name another proxy.') }
    }
    if ($machineName -and -not $enroll) { $refusals.Add("-Name is this machine's name at RPA Control and goes with -ControlUrl.") }
    elseif ($machineName -and -not (Test-RpaMachineName $machineName)) { $refusals.Add(('-Name {0} is not a machine name RPA Control takes: 1 to 63 of A-Z a-z 0-9 . _ - that start with a letter or a digit.' -f $machineName)) }
    if ($enroll) {
      if (-not (Test-RpaControlUrl $controlUrl)) { $refusals.Add(("-ControlUrl {0} is not RPA Control's address. Give its https address, such as https://rpa.example.com." -f $controlUrl)) }
      elseif ($Facts.ControlSettingsProblem -and -not $upgrade) {
        # -Proxy, its credentials or -ControlCa cannot be used as the RPA Supervisor would use them.
        $refusals.Add(('-Proxy, its credentials or -ControlCa cannot be used: {0}' -f $Facts.ControlSettingsProblem))
      }
      elseif ($Facts.ControlProblem -and -not $upgrade) {
        # The address did not answer before the first step (ControlProblem says why), by the route and certificate
        # rule the RPA Supervisor will use: the enrollment, the last step, would fail the same way.
        $port = '443'
        if ($controlUrl -match ':([0-9]+)/?$') { $port = $Matches[1] }
        if ($proxy -or $Parameters.ControlCa) {
          $refusals.Add(("RPA Control could not be reached at {0} ({1}). Check -Proxy and its credentials, that the proxy lets this machine reach port {2} there, and -ControlCa." -f $controlUrl.TrimEnd('/'), $Facts.ControlProblem.TrimEnd('.'), $port))
        } else {
          $refusals.Add(("RPA Control could not be reached at {0} ({1}). Check the name, that this machine can reach port {2} there, and that it trusts the authority that issued RPA Control's certificate. Invoke-WebRequest -UseBasicParsing {0}/healthz shows the same." -f $controlUrl.TrimEnd('/'), $Facts.ControlProblem, $port))
        }
      }
      if ($tokenGiven -and $tokenFileGiven) { $refusals.Add('Give the enrollment token one way: -EnrollmentTokenFile or -EnrollmentToken.') }
      elseif (-not $tokenGiven -and -not $tokenFileGiven) { $refusals.Add("-ControlUrl needs the enrollment token RPA Control made for this machine: -EnrollmentTokenFile <file>, or -EnrollmentToken (Read-Host 'Enrollment token' -AsSecureString).") }
      # A machine enrolled already keeps its enrollment and its route through an upgrade; rpa set-route changes the
      # route. rpa enroll is the way to switch an install n8n connects to: it keeps the inbound rules until the
      # enrollment went through.
      if ($upgrade -and [string]$Facts.InstalledConnection -eq 'outbound') { $refusals.Add('This machine is enrolled with RPA Control already, and an upgrade keeps its enrollment and its route. Upgrade it without -ControlUrl, the enrollment token, -Name, -Proxy, its credentials and -ControlCa; to change how it reaches RPA Control, run rpa set-route (rpa.cmd in the install folder), which needs no token.') }
      elseif ($upgrade) { $refusals.Add(('RPA is installed on this machine already, and an upgrade keeps how n8n reaches it. To have it dial out to RPA Control, run rpa enroll -ControlUrl {0} (rpa.cmd in the install folder; it reads the token from its input).' -f $controlUrl)) }
    }
    if ($outbound) {
      if ($given.Count -gt 0 -or $any -or $includePublic) { $refusals.Add('-AllowFrom, -AllowFromAnyAddress and -IncludePublicNetwork let n8n in through the firewall, and a machine that dials out to RPA Control needs no inbound port. Leave them out.') }
      # The RPA Supervisor holds the connection, and signs the bot user in for each run RPA Control sends.
      if (-not $unattended) { $refusals.Add('A machine that dials out to RPA Control runs unattended (-Unattended, Windows Server 2019 or later): the RPA Supervisor holds the connection and signs the bot user in for each run.') }
      # RPA Control carries runs to the runner only: a browser here would listen for nobody.
      if ($Parameters.WithBrowser) { $refusals.Add('-WithBrowser is for a machine n8n connects to: through RPA Control n8n reaches the runner only. Leave out -WithBrowser.') }
    }

    if ($firewall) {
      # Rules for given addresses apply on every network: the address list is what limits them. Rules for any address
      # apply on Domain and Private networks, and on Public ones only when that is asked for.
      if ($given.Count -gt 0 -and -not $any) { $allowFrom = $given; $publicNetwork = $true }
      elseif ($any -and $given.Count -eq 0) { $allowFrom = @('any'); $publicNetwork = $includePublic }
      elseif (-not $any -and $upgrade -and $Facts.InstalledAllowFrom -and -not $noRulesRecorded) {
        $allowFrom = @($Facts.InstalledAllowFrom)
        $publicNetwork = ($allowFrom -notcontains 'any') -or $includePublic -or [bool]$Facts.InstalledPublicNetwork
      }
      else { $refusals.Add('Say which addresses may connect: -AllowFrom <n8n''s IP address>, or -AllowFromAnyAddress, or -NoFirewall.') }
      foreach ($address in $given) {
        if (-not (Test-RpaAddress $address)) { $refusals.Add(('-AllowFrom: {0} is not an IP address or a range such as 10.0.0.0/24.' -f $address)) }
        # A range of every address would open the ports on every network without the two switches meant for that.
        elseif ($address -match '/0+$') { $refusals.Add(('-AllowFrom {0} means every address. Use -AllowFromAnyAddress for that.' -f $address)) }
      }
      if ($allowFrom -and -not $publicNetwork -and $Facts.PublicNetwork) {
        if ($upgrade) {
          if ($browser) { $warnings.Add('This machine is on a network that Windows treats as Public. The firewall rules are for Domain and Private networks, so they let nothing in on that network.') }
          else { $warnings.Add('This machine is on a network that Windows treats as Public. The firewall rule is for Domain and Private networks, so it lets nothing in on that network.') }
        } else {
          $refusals.Add("This machine's network is Public, and -AllowFromAnyAddress does not open the ports on a Public network. Use -AllowFrom <n8n's IP address>, or add -IncludePublicNetwork, or use -NoFirewall.")
        }
      }
    }

    # What is already in the data directory: nothing a standard user could have put there is used.
    $dataRefusal = Get-RpaPathRefusal $Facts.DataDir $Facts.DataDirState $true
    if ($dataRefusal) { $refusals.Add($dataRefusal) }
    else {
      $logsRefusal = Get-RpaPathRefusal $Facts.LogDir $Facts.LogDirState $false
      if ($logsRefusal) { $refusals.Add($logsRefusal) }
      foreach ($name in $script:DataFiles.Keys) {
        $state = $null
        if ($Facts.DataFiles) { $state = $Facts.DataFiles[$name] }
        $fileRefusal = Get-RpaPathRefusal ('{0}\{1}' -f $Facts.DataDir, $name) $state $true
        if ($fileRefusal) { $refusals.Add($fileRefusal) }
      }
      # A kept policy the new runner would not start with (its policy tool says the runner's own refusal).
      if ($Facts.PolicyProblem) {
        $refusals.Add(('The runner of this package would not start with the policy that is there: {0}. Change the policy, then run the installer again.' -f $Facts.PolicyProblem))
      }
      # The policy tool keeps its backups here and trusts the folder; the bot user could have made it first.
      $backupsRefusal = Get-RpaPathRefusal $Facts.PolicyBackupsDir $Facts.PolicyBackupsState $true
      if ($backupsRefusal) { $refusals.Add($backupsRefusal) }
      # The same for the folder it copies a change file into before it applies it.
      $changesRefusal = Get-RpaPathRefusal $Facts.PolicyChangesDir $Facts.PolicyChangesState $true
      if ($changesRefusal) { $refusals.Add($changesRefusal) }
      # The bot user keeps its own files in the data directory (logs, the certificates, exports), so an upgrade for
      # the same user does not judge who owns them; a link, or a file with a second name, is refused on every run.
      # Whenever the user of the install is new to the data directory (a first install, a user this run creates, an
      # upgrade for another user), everything in it is judged: only what Administrators, SYSTEM or that user own is
      # taken over, and a user this run creates owns nothing yet.
      if (-not $upgrade -or $createUser -or $userChanged) {
        $ownSid = $null
        if ($Facts.UserExists) { $ownSid = [string]$Facts.UserSid }
        foreach ($refusal in @(Get-RpaDataEntryRefusals $Facts.DataDir $Facts.DataDirEntries $ownSid)) { $refusals.Add($refusal) }
      } else {
        $linkRefusal = Get-RpaDataLinkRefusal $Facts.DataDirEntries
        if ($linkRefusal) { $refusals.Add($linkRefusal) }
      }
    }
    # A task folder a standard user made first stays that user's, also after the tasks in it are registered again.
    if ($Facts.TaskFolderOwner) {
      $refusals.Add(('The scheduled task folder {0} exists and is owned by {1}. Check what is in it, remove it, and run the installer again.' -f $script:TaskPath, $Facts.TaskFolderOwner))
    }

    # Nobody signed in, and no run holds the runner: the RPA Supervisor's session of the bot user stays for the idle
    # time after the last connection (the installer's own check of the runner is one), and the runner with it.
    if ($upgrade -and $Facts.RunnerRunning -and $Facts.RunnerIdle -and $Facts.InstalledMode -eq 'unattended') {
      $idleSeconds = 15
      if ($null -ne $Facts.InstalledIdleSeconds) { $idleSeconds = [int]$Facts.InstalledIdleSeconds }
      if (-not ($Parameters.Force -or $convert)) { $refusals.Add(('No run is in progress: the bot user is still signed in from the last connection to the runner, and the RPA Supervisor signs that session out by itself {0} s after that connection ended. Run this again then, or add -Force.' -f $idleSeconds)) }
    } elseif ($upgrade -and $Facts.RunnerRunning) {
      $text = 'The runner is running; a run in progress will fail.'
      # A move from automatic sign-in always finds the runner running (Windows signed the bot user in), and signs the
      # bot user out anyway, which its notice says: a refusal here would hide that notice and its question behind
      # -Force.
      if ($Parameters.Force -or $convert) { $warnings.Add($text) } else { $refusals.Add($text + ' Use -Force to continue.') }
    }
    # A mistyped -User would otherwise move the install to that name, or create a user of that name, without a word.
    if ($userChanged) {
      $text = '{0} is not the user this install was made for ({1}).' -f $user, $Facts.InstalledUser
      if ($Parameters.Force) { $warnings.Add($text) } else { $questions.Add($text) }
    }
    if ($replaceTokens) {
      if ($browser) { $text = '{0} could read the tokens in the data directory, so both are replaced; the n8n credentials then need the new tokens.' -f $previousUser }
      else { $text = '{0} could read the tokens in the data directory, so the runner token is replaced and the browser token removed; the n8n credentials then need the new runner token.' -f $previousUser }
      # Said with the question about the user where there is one, before anything changes.
      if ($userChanged -and -not $Parameters.Force) { $questions.Add($text) } else { $warnings.Add($text) }
    }
    if ($autoSignIn -and $Facts.UserExists -and $Facts.UserPasswordExpires) {
      $warnings.Add(("{0}'s password expires; automatic sign-in stops working when it does, until the new one is stored with rpa set-password." -f $user))
    }
    if ($convert -and -not $hasPassword -and $Facts.AutoSignInPasswordProblem) {
      $warnings.Add(('The password stored for automatic sign-in of {0} could not be checked: {1}' -f $user, $Facts.AutoSignInPasswordProblem))
    }
    if ($unattended -and $Facts.UserExists -and $Facts.UserPasswordExpires) {
      $warnings.Add(("{0}'s password expires; when it does, the RPA Supervisor cannot sign {0} in until the new one is stored with rpa set-password." -f $user))
    }
    if ($Facts.UserExists -and $Facts.UserAdminUnknown) {
      $warnings.Add(('Could not check whether {0} is an administrator. The bot user must be a standard user.' -f $user))
    }
    if ($Facts.UserPasswordProblem) {
      $warnings.Add(('The password given for {0} could not be checked: {1}' -f $user, $Facts.UserPasswordProblem))
    }
    if ($Facts.Leftovers -and $Facts.Leftovers.State -eq 'untrusted') {
      $warnings.Add(('{0} is not a list that Administrators or SYSTEM own, so the installer does not read it. An earlier uninstall keeps there what it could not put back; without it, a setting that is still changed is recorded as it is now, and a later uninstall leaves it that way. Check the file and remove it.' -f $Facts.Leftovers.File))
    }
  }

  # The name or address n8n reaches this machine at, for the connection lines (install.json keeps it): -Address, else
  # what the install records. Without either, an install that may ask (not -Force, not -Unattended) asks behind a NAT
  # (Read-RpaReachableAddress); with -Force or -Unattended rpa connection says what to do instead.
  $address = $null
  $givenAddress = ([string]$Parameters.Address).Trim()
  if ($givenAddress) {
    if (Get-ConnectionHost $givenAddress) { $address = $givenAddress }
    else { $refusals.Add(('-Address: {0} is not a host name, an IPv4 address or an IPv6 address.' -f $givenAddress)) }
  }
  elseif ($upgrade -and $Facts.InstalledAddress) { $address = [string]$Facts.InstalledAddress }

  if ($refusals.Count -eq 0) {
    # An upgrade replaces the program files and keeps the user, the policy and both tokens (and the certificates,
    # which no step touches); what is missing of them is made again. A change of user removes both tokens before the
    # new user gets its access to the data directory, and new ones are written. The program files come before the
    # user, so that a failed copy leaves no new user behind.
    # install.json is written before the sign-in steps, so that the uninstaller knows about them even when one fails.
    if ($upgrade) { $steps.Add('stop running services') }
    $steps.Add('copy program files')
    if ($createUser) { $steps.Add('create user') }
    if ($replaceTokens) { $steps.Add('remove the old tokens') }
    $steps.Add('protect the data directory')
    # A file that is there is never written again; one that is missing is written, on a first install and on an upgrade.
    foreach ($name in $script:DataFiles.Keys) {
      if ($name -eq 'browser-token' -and -not $browser) { continue }
      $state = $null
      if ($Facts.DataFiles) { $state = $Facts.DataFiles[$name] }
      if (-not $state -or -not $state.Exists -or ($replaceTokens -and $tokens -contains $name)) { $steps.Add($script:DataFiles[$name]) }
    }
    # An upgrade without the browser, of an install that had it (or that still holds its token): its firewall rule,
    # task, token and certificate go (its program files go with the copy). An install that never had it lists none.
    $browserToken = $Facts.DataFiles -and $Facts.DataFiles['browser-token'] -and $Facts.DataFiles['browser-token'].Exists
    $removeBrowser = -not $browser -and $upgrade -and ($installedBrowser -or $browserToken)
    if ($firewall) {
      $steps.Add('add the runner firewall rule')
      if ($browser) { $steps.Add('add the browser firewall rule') } elseif ($removeBrowser) { $steps.Add('remove the browser firewall rule') }
    }
    $steps.Add('register the runner task')
    if ($browser) { $steps.Add('register the browser task') } elseif ($removeBrowser) { $steps.Add('remove the browser task') }
    if ($removeBrowser) { $steps.Add('remove the browser token and certificate') }
    $steps.Add('write install.json')
    if ($back -and -not $hasPassword) { $steps.Add('keep the supervisor password for automatic sign-in') }
    if ($autoSignIn) {
      if (-not $signInKept) { foreach ($step in $script:SignInSteps) { $steps.Add($step) } }
      elseif ($hasPassword) { $steps.Add('store sign-in password') }
    }
    # An install with -Unattended:$false over one with -Unattended: the service, the stored password, the group
    # membership and Remote Desktop go back to what they were, from the records in install.json; also when a run
    # before tried that and could not put everything back. After automatic sign-in, which may take its password.
    if ($upgrade -and $Facts.InstalledUnattendedChanges -and -not $unattended) { $steps.Add('put back what -Unattended changed') }
    # After install.json, so that the uninstaller knows about each of them even when one fails. The service starts
    # once its folder, the group membership, Remote Desktop and the password are there.
    # Moving from automatic sign-in: the password is stored for the supervisor while Windows still has it, then
    # automatic sign-in goes off, and its console session is signed out before the supervisor's first sign-in.
    if ($unattended) {
      if ($convert) {
        if ($hasPassword) { $steps.Add("store the bot user's password for the supervisor") }
        else { $steps.Add('keep the automatic sign-in password for the supervisor') }
        $steps.Add('turn off automatic sign-in')
      }
      $steps.Add('allow the bot user to sign in through Remote Desktop')
      if ($Facts.RemoteDesktopDenied) { $steps.Add('turn on Remote Desktop') }
      if (-not $convert -and (-not $secretKept -or $hasPassword)) { $steps.Add("store the bot user's password for the supervisor") }
      if ($convert) { $steps.Add('sign the bot user out') }
      $steps.Add('register the supervisor service')
      if ($firewall -and $browser) { $steps.Add('point the firewall rules at the supervisor') }
      elseif ($firewall) { $steps.Add('point the firewall rule at the supervisor') }
    }
    $steps.Add('add the Start menu shortcut')
    if ($upgrade) { $steps.Add('start tasks') }
    # Last, once everything else is in place: a failed step before it leaves nothing enrolled, and the RPA Supervisor,
    # started without the settings, connects when the enrollment restarts it.
    if ($enroll) { $steps.Add('enroll this machine with RPA Control') }
  }

  $notice = @()
  if ($unattended -and -not $wasUnattended -and $steps.Count -gt 0) {
    $shownBrowserPort = 0
    if ($browser) { $shownBrowserPort = $browserPort }
    $notice = @(Get-RpaUnattendedNotice $user $runnerPort $shownBrowserPort $idleSeconds $steps.ToArray() $controlUrl)
    if ($defaultMode) {
      $notice = @(
        'No sign-in mode was given, so this install is unattended (-Unattended): the default on Windows Server for a new bot'
        'user. The other choices: -AutoSignIn (Windows keeps the bot user signed in), or -UserPassword (a person signs it in).'
      ) + $notice
    }
  } elseif ($back -and $steps.Count -gt 0) {
    $notice = @('-Unattended:$false changes how this machine works:')
    if ($steps -contains 'keep the supervisor password for automatic sign-in') {
      $notice += '  - The password of {0} stays the same: the one stored for the RPA Supervisor is stored for automatic' -f $user
      $notice += '    sign-in instead, so no program of {0} loses data it protects with that password.' -f $user
    }
    $notice += '  - The service RPA Supervisor, its stored password and the other settings -Unattended changed are removed or put'
    $notice += '    back, after automatic sign-in is set up.'
    $notice += '  - Windows signs {0} in at the next start of this machine (Restart-Computer).' -f $user
  }
  # The browser added to an install, or removed from one. The port it is shown on is the one the install records when
  # it goes.
  $browserNotice = @()
  if ($upgrade -and $steps.Count -gt 0 -and $browser -ne $installedBrowser) {
    $shownPort = $browserPort
    if (-not $browser -and $Facts.InstalledBrowserPort) { $shownPort = [int]$Facts.InstalledBrowserPort }
    $browserNotice = @(Get-RpaBrowserChangeNotice $browser $user $shownPort $allowFrom $unattended ([string]$Facts.DataDir) $steps.ToArray())
  }
  @{
    Refusals = $refusals.ToArray(); Warnings = $warnings.ToArray(); Questions = $questions.ToArray(); Steps = $steps.ToArray()
    AllowFrom = $allowFrom; PublicNetwork = $publicNetwork; Notice = $notice; Unattended = $unattended; IdleSeconds = $idleSeconds
    Browser = $browser; BrowserNotice = $browserNotice
    Address = $address; AskAddress = (-not $address) -and $refusals.Count -eq 0 -and -not $Parameters.Force -and -not $Parameters.Unattended -and -not $outbound
    Outbound = $outbound; ControlUrl = $controlUrl; MachineName = $machineName
  }
}

# What Install-Rpa.ps1 says when the install has finished, below 'RPA is installed.', from the plan that ran and its
# parameters (User, RunnerPort, BrowserPort, NoFirewall, Force, UnattendedGiven):
#   Lines     what is installed, in three lines, then the one thing to do next (Next: ...);
#   Details   where everything is and what to know later, for the install log (LogFile), not for the window;
#   Line      whether the Connection Line follows: after an unattended install, whose runner answered once, unless it
#             was an upgrade that kept the tokens (n8n keeps the line it has), or the machine dials out to RPA Control
#             (n8n then reaches it through RPA Control, with no line);
#   Ask       whether to ask before it follows, and show it with its token after a yes (Question; Caveat is said after
#             it). Only at a console (-Console) and never with -Force or a -Unattended given: there the line follows
#             with its token hidden, as rpa connection prints it.
# -Layout is Get-RpaLayout's. No secret goes in.
function Get-RpaInstallEnding([hashtable]$Plan, [hashtable]$Parameters, [hashtable]$Layout, [bool]$Console) {
  $user = [string]$Parameters.User
  $browser = [bool]$Plan.Browser
  $steps = @($Plan.Steps)
  $rpa = '{0}\rpa.cmd' -f $Layout.InstallDir
  $logFile = '{0}\install.log' -f $Layout.InstallDir
  $upgrade = $steps -contains 'stop running services'
  $newTokens = $steps -contains 'remove the old tokens'
  $autoSignIn = $steps -contains 'turn on automatic sign-in'

  $from = 'any address'
  if ($Plan.AllowFrom -notcontains 'any') { $from = @($Plan.AllowFrom) -join ', ' }
  if ($Plan.Outbound) { $firewall = @('  Firewall:  no inbound rule: this machine dials out to RPA Control, and the runner listens on 127.0.0.1 only') }
  elseif ($Parameters.NoFirewall) { $firewall = @('  Firewall:  not changed (-NoFirewall)') }
  elseif (-not $Plan.AllowFrom) { $firewall = @('  Firewall:  not changed (this install was made with -NoFirewall)') }
  else {
    if (-not $browser) { $firewall = @('  Firewall:  inbound TCP {0} is open to {1} (rule RPA-Runner-In)' -f $Parameters.RunnerPort, $from) }
    else { $firewall = @('  Firewall:  inbound TCP {0} and {1} are open to {2} (rules RPA-Runner-In and RPA-Browser-In)' -f $Parameters.RunnerPort, $Parameters.BrowserPort, $from) }
    if ($Plan.Unattended) { $firewall += '             for the RPA Supervisor' }
    if ($Plan.PublicNetwork) { $firewall += '             on Domain, Private and Public networks' }
    else { $firewall += '             on Domain and Private networks, not on Public ones' }
  }

  # Where everything is, as the window said it before 0.2.0.
  $details = @('  Programs:  {0}' -f $Layout.InstallDir)
  if (-not $browser) { $details += '  Data:      {0} (policy.json, the token, the certificate, logs)' -f $Layout.DataDir }
  else { $details += '  Data:      {0} (policy.json, the tokens, the certificates, logs)' -f $Layout.DataDir }
  $details += '  Policy:    {0}\policy.json' -f $Layout.DataDir
  $policyTool = '{0}\runner\RpaPolicy.exe' -f $Layout.InstallDir
  if ($steps -contains 'write policy') { $details += '             It is new and allows no app. Change it with {0}' -f $policyTool }
  else { $details += '             It was there already and is kept as it is. Change it with {0}' -f $policyTool }
  if (-not $browser) { $details += '  Task:      \RPA\RPA Runner starts when {0} signs in' -f $user }
  else { $details += '  Tasks:     \RPA\RPA Runner and \RPA\RPA Browser start when {0} signs in' -f $user }
  if ($Plan.Unattended -and $Plan.Outbound) {
    $details += '  Service:   RPA Supervisor dials out to RPA Control, signs {0} in for each run and out {1} s after it;' -f $user, $Plan.IdleSeconds
    $details += '             its log is {0}\supervisor.log' -f $Layout.SupervisorDir
  } elseif ($Plan.Unattended) {
    $details += '  Service:   RPA Supervisor signs {0} in when n8n connects, and out {1} s after the last connection;' -f $user, $Plan.IdleSeconds
    $details += '             its log is {0}\supervisor.log' -f $Layout.SupervisorDir
  }
  $details += $firewall
  if ($Plan.ControlUrl) { $details += '  RPA Control: {0} (settings in {1}\connection.json)' -f $Plan.ControlUrl, $Layout.DataDir }
  $details += '  Remove:    {0}\Uninstall-Rpa.ps1' -f $Layout.InstallDir
  if ($Plan.Unattended) {
    if ($steps -contains 'register the supervisor service') {
      $details += 'The installer signed {0} in once, to check the runner; that session ends by itself {1} s after the check (the idle time).' -f $user, $Plan.IdleSeconds
    }
    $details += 'For how the supervisor is doing: & "{0}" status' -f $rpa
    $details += 'While someone is signed in as {0}, runs are refused: sign {0} out after looking at something.' -f $user
  }

  $programs = 'The runner runs'
  if ($browser) { $programs = 'The runner and the browser run' }
  if ($Plan.Unattended) { $what = '  {0} as {1}. Nobody needs to be signed in: the RPA Supervisor signs {1} in for each run.' -f $programs, $user }
  elseif ($autoSignIn) { $what = '  {0} as {1}. Automatic sign-in is on: Windows signs {1} in at every start.' -f $programs, $user }
  else { $what = '  {0} as {1}, while {1} is signed in.' -f $programs, $user }
  $lines = @($what, $firewall[0], ('  Where everything is, and what changed: {0}' -f $logFile), '')

  # A change of user replaced the tokens, which the earlier bot user could read. Through RPA Control n8n holds no token
  # of this machine.
  if ($newTokens -and -not $Plan.Outbound) {
    if (-not $browser) {
      $lines += 'The runner token is new and the browser token is removed: the earlier bot user could read them.'
      $lines += 'Update the n8n credential with the new runner token, which & "{0}" connection -ShowTokens shows.' -f $rpa
    } else {
      $lines += 'Both tokens are new: the earlier bot user could read the old ones.'
      $lines += 'Update the n8n credentials with the new tokens, which & "{0}" connection -ShowTokens shows.' -f $rpa
    }
  }
  $line = $Plan.Unattended -and -not $Plan.Outbound -and (-not $upgrade -or $newTokens)
  $show = '  & "{0}" connection -ShowTokens' -f $rpa
  if ($Plan.Outbound -and $Plan.ControlUrl) {
    $lines += "Next: on RPA Control's side, control machines lists this machine; it shows as online once it has connected."
    $lines += '  In n8n, run its desktop steps with Desktop Connection: Through RPA Control.'
  } elseif ($Plan.Outbound) {
    $lines += 'Next: nothing in n8n, which reaches this machine through RPA Control.'
  } elseif ($line) {
    if (-not $browser) { $lines += "Next: in n8n, run the setup command and paste this machine's Connection Line into it." }
    else { $lines += "Next: in n8n, run the setup command and paste the runner's Connection Line into it, and the browser's into an RPA Browser credential." }
  } elseif ($Plan.Unattended) {
    if (-not $browser) { $lines += 'Next: nothing in n8n, which keeps its Connection Line. To print it again: & "{0}" connection -ShowTokens' -f $rpa }
    else { $lines += 'Next: nothing in n8n, which keeps its Connection Lines. To print them again: & "{0}" connection -ShowTokens' -f $rpa }
  } elseif ($autoSignIn) {
    $starts = 'the runner and the browser'
    if (-not $browser) { $starts = 'the runner' }
    $lines += 'Next: restart this machine now (Restart-Computer): Windows then signs {0} in and starts {1}. About a minute after its desktop shows, in an administrator PowerShell, run:' -f $user, $starts
    $lines += $show
  } else {
    if ($upgrade) { $lines += 'Next: sign in as {0}. Then, in an administrator PowerShell, run:' -f $user }
    else { $lines += 'Next: sign in as {0} (if {0} is signed in already, sign out first). Then, in an administrator PowerShell, run:' -f $user }
    $lines += $show
  }

  $question = 'Show the Connection Line now, to paste into the setup command? (y/N)'
  $caveat = "Close this window after you paste it, or run Clear-Host: a PowerShell transcript, or a run-command tool's history, keeps what the window shows."
  if ($browser) {
    $question = 'Show the Connection Lines now, to paste into the setup command and the RPA Browser credential? (y/N)'
    $caveat = "Close this window after you paste them, or run Clear-Host: a PowerShell transcript, or a run-command tool's history, keeps what the window shows."
  }
  @{
    Lines = $lines; Details = $details; LogFile = $logFile; Line = [bool]$line
    Ask = [bool]$line -and $Console -and -not $Parameters.Force -and -not $Parameters.UnattendedGiven
    Question = $question; Caveat = $caveat
  }
}

# This run as the install log keeps it, with Windows line ends and a blank line after it: the time, the package
# version and how it ended, the warnings and notices said before the question, the steps that ran, and then -Details
# (Get-RpaInstallEnding's) or, after a failed step (-FailedStep), the steps up to that one and -Failure.
function Get-RpaInstallLog([hashtable]$Plan, [string]$Version, [DateTimeOffset]$Time, [string[]]$Details = @(), [string]$Failure, [string]$FailedStep) {
  $steps = @($Plan.Steps)
  $how = 'installed'
  if ($steps -contains 'stop running services') { $how = 'upgraded' }
  if ($Failure) {
    $how = 'failed'
    # A failure before the first step (a check of the package, for example) names no step.
    $at = [array]::IndexOf($steps, $FailedStep)
    if ($at -ge 0) { $steps = @($steps[0..$at]) } else { $steps = @() }
  }
  $lines = @('{0} Install-Rpa.ps1 {1}: {2}' -f $Time.ToString('yyyy-MM-dd HH:mm:ss zzz', [Globalization.CultureInfo]::InvariantCulture), $Version, $how)
  foreach ($warning in @($Plan.Warnings)) { if ($warning) { $lines += 'Warning: {0}' -f $warning } }
  foreach ($line in @($Plan.Notice) + @($Plan.BrowserNotice)) { if ($null -ne $line) { $lines += $line } }
  $lines += 'Steps:'
  foreach ($step in $steps) { $lines += '  {0}' -f $step }
  if ($Failure) { $lines += $Failure } else { $lines += @($Details) }
  (($lines + '' + '') -join "`r`n")
}

# Decides whether an uninstall may run. -Parameters holds Uninstall-Rpa.ps1's parameters (RemoveData); -Facts is what
# Get-RpaUninstallFacts returns. Only -RemoveData can be refused: the data directory is deleted by path, so no
# process may be running of an account that can write into it or owns something in it (such a process could swap a
# folder for a junction while the tree is being removed), and a data directory that is itself a link is not removed.
# Nor is one that holds something the uninstaller cannot read (a folder that cannot be listed): who owns what is
# inside is not known, and the removal would stop there with part of the directory gone.
# Accounts are matched by their SID: an account that only has the name of the bot user is not the bot user. A
# process whose account Windows does not give is refused too.
function Get-RpaUninstallPlan {
  param(
    [Parameter(Mandatory = $true)][hashtable]$Parameters,
    [Parameter(Mandatory = $true)][hashtable]$Facts
  )
  $refusals = New-Object Collections.Generic.List[string]
  if ($Parameters.RemoveData) {
    if ($Facts.DataDirState -and $Facts.DataDirState.IsLink) {
      $refusals.Add(('{0} is a link or junction. Remove it and run this again.' -f $Facts.DataDir))
    }
    if ($Facts.DataDirUnreadable) {
      $refusals.Add(('{0} exists and is owned by {1}. Check what is in it, remove it, and run Uninstall-Rpa.ps1 -RemoveData again.' -f $Facts.DataDirUnreadable.Path, $Facts.DataDirUnreadable.Owner))
    }
    foreach ($account in @($Facts.Accounts)) {
      if (-not $account -or @($Facts.RunningSids) -notcontains $account.Sid) { continue }
      # With -Unattended the RPA Supervisor's session of the bot user goes when the service stops.
      if ($Facts.Unattended -and $account.Bot) {
        $refusals.Add(("{0} is signed in. Stop the RPA Supervisor, which signs its session of {0} out (Stop-Service 'RPA Supervisor'), sign out any other session of {0}, then run Uninstall-Rpa.ps1 -RemoveData again." -f $account.Name))
      } else { $refusals.Add(('{0} is signed in. Sign {0} out, then run Uninstall-Rpa.ps1 -RemoveData again.' -f $account.Name)) }
      if ($Facts.AutoSignInSid -and $Facts.AutoSignInSid -eq $account.Sid) {
        $refusals.Add(('Automatic sign-in is on for {0}, and Windows signs it in again after a sign-out. Run Uninstall-Rpa.ps1 without -RemoveData first, which turns that off; then sign {0} out and run Uninstall-Rpa.ps1 -RemoveData from the unpacked package.' -f $account.Name))
      }
    }
    # A process can take Administrators and SYSTEM off the access rules of its own token, and Windows then tells
    # nobody which account it runs as. Such a process counts as one of an account in question.
    $unknown = @($Facts.UnknownProcesses | Where-Object { $_ })
    if ($unknown.Count -gt 0 -and @($Facts.Accounts | Where-Object { $_ }).Count -gt 0) {
      $more = ''
      if ($unknown.Count -eq 2) { $more = ', nor that of 1 more process' }
      if ($unknown.Count -gt 2) { $more = ', nor that of {0} more processes' -f ($unknown.Count - 1) }
      $refusals.Add(('The owner of {0} cannot be read{1}; it may belong to an account that can change what is in {2}. End it, then run Uninstall-Rpa.ps1 -RemoveData again.' -f $unknown[0], $more, $Facts.DataDir))
    }
  }
  @{ Refusals = $refusals.ToArray() }
}

# 64 symbols, so a random byte modulo 64 is uniform; retried until it has an upper, a lower and a digit and no part of
# an account or full name (Windows' complexity rule refuses a password containing rpa, runner or admin). Letters,
# digits, - and _ need no escaping in a header, a URL or a shell. No command and no pipeline touches the characters.
function New-RpaSecret {
  param([Parameter(Mandatory = $true)][ValidateRange(8, 1024)][int]$Length)
  $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $bytes = New-Object byte[] $Length
    $chars = New-Object char[] $Length
    do {
      $rng.GetBytes($bytes)
      for ($i = 0; $i -lt $Length; $i++) { $chars[$i] = $alphabet[$bytes[$i] % 64] }
      $s = -join $chars
    } until ($s -cmatch '[A-Z]' -and $s -cmatch '[a-z]' -and $s -cmatch '[0-9]' -and $s -notmatch 'rpa|runner|admin')
  } finally { $rng.Dispose() }
  $s
}

# Reads -User: a bare name, .\name and <this computer>\name are local users, any other DOMAIN\name is a domain user.
# Qualified is the form Windows takes everywhere (tasks, permissions); Display is the form shown and kept in
# install.json.
function Get-RpaAccount {
  param(
    [Parameter(Mandatory = $true)][string]$User,
    [Parameter(Mandatory = $true)][string]$ComputerName
  )
  $domain = ''
  $name = $User
  $at = $User.IndexOf('\')
  if ($at -ge 0) {
    $domain = $User.Substring(0, $at)
    $name = $User.Substring($at + 1)
  }
  if ($domain -eq '' -or $domain -eq '.' -or $domain -eq $ComputerName) {
    return @{ Name = $name; Domain = $ComputerName; IsDomain = $false; Qualified = ('{0}\{1}' -f $ComputerName, $name); Display = $name }
  }
  @{ Name = $name; Domain = $domain; IsDomain = $true; Qualified = ('{0}\{1}' -f $domain, $name); Display = ('{0}\{1}' -f $domain, $name) }
}

# Why -User cannot be the bot user as written, or nothing. A domain user (-IsDomain, Get-RpaAccount's IsDomain) is
# DOMAIN\name with the domain's short (NetBIOS) name, at most 15 characters without a dot, and the user's logon name, at
# most 20 characters: Windows signs it in by those, and the RPA Supervisor reads install.json's user by the same rule.
# name@domain is not read as a domain user, and is refused for any user. A local user's name is Windows' to judge when
# the installer creates it.
function Get-RpaUserNameRefusal([string]$User, [bool]$IsDomain) {
  $shape = '{0} is not a user the installer takes: give a domain user as DOMAIN\name, with the domain''s short name (at most 15 characters, without a dot) and the user''s logon name (at most 20 characters), such as CORP\rpa-bot.' -f $User
  if ($User.Contains('@')) { return $shape }
  if (-not $IsDomain) { return $null }
  $parts = $User.Split('\')
  $bad = '["/\\\[\]:;|=,+*?<>@\x00-\x1f]'
  if ($parts.Count -ne 2) { return $shape }
  $domain = $parts[0]
  $name = $parts[1]
  if ($domain.Length -lt 1 -or $domain.Length -gt 15 -or $domain.Contains('.') -or $domain -match $bad -or -not $domain.Trim(' ')) { return $shape }
  if ($name.Length -lt 1 -or $name.Length -gt 20 -or $name -match $bad -or -not $name.Trim(' ', '.')) { return $shape }
  $null
}

# What rpa set-password stores a new password of the bot user for, from install.json (-Install, as an object, or
# nothing): Secrets, the names of the LSA secrets the install keeps that password in (the RPA Supervisor's for an
# install with -Unattended, Windows' own for automatic sign-in), and User; or Refusal, when there is none. Nothing is
# read from the machine.
function Get-RpaPasswordTargets($Install, [string]$InstallFile) {
  if (-not $Install) { return @{ Refusal = ('RPA is not installed here: {0} cannot be read. Nothing was changed.' -f $InstallFile) } }
  $user = [string]$Install.user
  $secrets = @()
  if ([string]$Install.mode -eq 'unattended') { $secrets += $script:SupervisorSecret }
  if ($Install.autoSignIn -eq $true) { $secrets += $script:AutoSignInSecret }
  if (-not $user -or $secrets.Count -eq 0) {
    return @{ Refusal = ('This install keeps no password of {0}: a person signs {0} in. rpa set-password is for an install with -Unattended (the RPA Supervisor signs the bot user in) or -AutoSignIn. Nothing was changed.' -f $user) }
  }
  @{ Refusal = $null; User = $user; Secrets = $secrets }
}

# What rpa set-password says about Windows' one check of a new password for -User, and whether it stores the password:
# -Code is what the check returned (0, or 1385 when only this kind of logon is not allowed: the password is right),
# -Reason Windows' words for any other code. A wrong password (1326) is said as such; it is tried once and never again,
# so that the check adds one failed sign-in at most to the account's lockout count. No password goes in.
function Get-RpaPasswordCheck([int]$Code, [string]$User, [string]$Reason) {
  if ($Code -eq 0 -or $Code -eq 1385) { return @{ Accepted = $true; Text = ('Windows accepted the new password of {0} (checked once).' -f $User) } }
  if ($Code -eq 1326) {
    return @{ Accepted = $false; Text = ('Windows did not accept the password given for {0}: the user name or password is incorrect. It was tried once and is not stored; the password stored before stays. Check it and run rpa set-password again: each wrong try counts towards the lockout of {0}.' -f $User) }
  }
  @{ Accepted = $false; Text = ('Windows cannot sign {0} in with the password given: {1} It was tried once and is not stored; the password stored before stays.' -f $User, $Reason.Trim()) }
}
