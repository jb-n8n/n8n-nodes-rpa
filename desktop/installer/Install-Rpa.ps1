# Installs the RPA desktop runner on this Windows machine, and with -WithBrowser the RPA browser beside it, or upgrades
# an install. Run it from an administrator Windows PowerShell (powershell.exe, 64-bit), from the unpacked package (the
# folder this file is in):
#
#   .\Install-Rpa.ps1 -ControlUrl <https address> (-EnrollmentTokenFile <file> | -EnrollmentToken <SecureString>)
#                     [-Name <machine name>] [-Proxy <address or PAC URL> [-ProxyCredentialFile <file> |
#                     -ProxyCredential <PSCredential>]] [-ControlCa <file>] [-User <name>] [-UserPassword <SecureString>]
#                     [-IdleSeconds 15] [-Force]
#
#   .\Install-Rpa.ps1 [-User <name>] [-UserPassword <SecureString>] [-RunnerPort 8765] [-BrowserPort 3000]
#                     [-AllowFrom <IP address>[,<IP address>...] | -AllowFromAnyAddress [-IncludePublicNetwork] | -NoFirewall]
#                     [-Address <name or address>] [-WithBrowser | -NoBrowser] [-AutoSignIn | -Unattended [-IdleSeconds 15]]
#                     [-Force]
#
#   .\Install-Rpa.ps1 -FromMsi
#
# The first form makes a machine that dials out to RPA Control, the second one that n8n connects to. The third is what
# the MSI runs (rpa-windows-x64.msi, its custom action as SYSTEM): the first form, with every setting from the MSI.
# The programs run inside the signed-in session of one Windows user, the bot user, started by scheduled tasks at that
# user's logon. Someone signs the bot user in (by hand, or Windows with -AutoSignIn), or, with -Unattended, the service
# RPA Supervisor does it for each run.
#
#   -ControlUrl    RPA Control's https address (such as https://rpa.example.com: RPA Control serves TLS itself, or a TLS
#                  proxy or load balancer in front of it does). The machine then dials out to RPA Control, which carries
#                  n8n's runs to it: the install makes no inbound firewall rule, the runner and the RPA Supervisor
#                  listen on 127.0.0.1 only, and its last step enrolls the machine (RpaSupervisor.exe enroll, as rpa
#                  enroll does) under this computer's name, or -Name. Before the first step it checks that RPA Control
#                  answers at <address> with a certificate this machine trusts: it asks /healthz without a credential,
#                  and RPA Control's refusal (401) says it answers. It refuses when RPA Control does not answer. It is
#                  unattended (-Unattended, Windows Server 2019 or later; the default there for a new bot user) and
#                  has no browser; -AllowFrom, -AllowFromAnyAddress and -WithBrowser are refused. On
#                  a machine with RPA installed it is refused: there rpa enroll switches the install. An upgrade keeps a
#                  machine dialing out without -ControlUrl.
#   -EnrollmentTokenFile  A file whose one line is the enrollment token RPA Control made for this machine (control
#                  token --pool <pool> on RPA Control's side). It is read once, before the first step. Remove the file
#                  after the install.
#   -EnrollmentToken  The token as a SecureString, for example -EnrollmentToken (Read-Host 'Enrollment token' -AsSecureString).
#                  A token typed as text on the command line is refused: a command line is seen by other programs and
#                  kept in histories. Neither form of the token is shown, written to install.log or passed on as an
#                  argument: RpaSupervisor.exe reads it on its input.
#   -Name          With -ControlUrl: the name this machine enrolls under at RPA Control, 1 to 63 of A-Z a-z 0-9 . _ -
#                  that start with a letter or a digit. Without it, the computer's name.
#   -Proxy         With -ControlUrl: the proxy this machine reaches RPA Control through, its address
#                  (http://proxy.example.com:3128) or the URL of its PAC file (https://wpad.example.com/proxy.pac).
#                  Without it, the machine's WinHTTP proxy (netsh winhttp show proxy), else directly. The check before
#                  the first step, the enrollment and the RPA Supervisor all go this way.
#   -ProxyCredentialFile  A file with the proxy's user name on its first line and its password on its second. Or
#   -ProxyCredential  the same as a PSCredential, for example -ProxyCredential (Get-Credential). Never as text on the
#                  command line. They are kept under DPAPI (machine scope) in connection.json, and go only to the proxy
#                  given by its address (in any scheme) or to one a PAC file fetched over https names (never in Basic);
#                  with a PAC file fetched over http they are refused. Without them, a proxy that asks gets this
#                  machine's account (NTLM or Negotiate). See docs/install/windows-proxy.md.
#   -ControlCa     With -ControlUrl: a file with the certificate (PEM or DER) of the root CA of RPA Control's
#                  certificate. Then only a certificate that chains to it is accepted for RPA Control, the Windows trust
#                  store is not used, and a proxy that inspects TLS is refused. Without it, the Windows trust store.
#
#   -User          The bot user (default rpa-runner). A local user that does not exist is created as a standard user;
#                  a domain user, DOMAIN\name with the domain's short name, must exist already and is never changed.
#                  An existing user's password is never changed, and an existing user that is an administrator is
#                  refused. A new password later: rpa set-password. See docs/install/windows-domain.md.
#   -UserPassword  The password for a new local user, or, with -AutoSignIn or -Unattended, the existing user's
#                  password to store (it is tried against the account first).
#                  For example: -UserPassword (Read-Host 'Password' -AsSecureString)
#   -RunnerPort    The runner's port (default 8765).   -BrowserPort  The browser's port (default 3000).
#   -AllowFrom     The addresses that may connect: IP addresses or ranges such as 10.0.0.0/24, normally the n8n host.
#                  The firewall rules let in these addresses only, for the two programs only, on every network
#                  (Domain, Private and Public, as Windows names them). A range of every address (0.0.0.0/0) is
#                  refused: that is what -AllowFromAnyAddress is for.
#   -AllowFromAnyAddress  The firewall rules let in any address instead, on Domain and Private networks only. Where
#                  the machine's network is Public (most cloud machines and machines outside a domain) that lets
#                  nothing in, and a first install is refused; then give -AllowFrom, or add -IncludePublicNetwork.
#   -IncludePublicNetwork  With -AllowFromAnyAddress: the rules apply on Public networks too.
#   -Address       The name or address n8n reaches this machine at, for the connection lines (rpa connection):
#                  install.json keeps it, and an upgrade without -Address keeps it. Without it, when the one address
#                  that may connect (-AllowFrom) is outside this network and this machine's own address towards it is a
#                  private one (behind a NAT), the installer asks for it once before the first step, unless -Force or
#                  -Unattended is given; Enter keeps the lines on the private address, and rpa connection says so.
#   -NoFirewall    Leave Windows Firewall alone. One of -AllowFrom, -AllowFromAnyAddress and -NoFirewall is needed on
#                  a first install; an upgrade without any of them keeps what the install was made with.
#   -WithBrowser   Install the RPA browser beside the runner, or add it to an install without it. It needs the browser
#                  files in the package folder: Get-Rpa.ps1 -WithBrowser puts them there, or unpack
#                  rpa-browser-windows-x64.zip (from the same release) into the package folder. With the browser
#                  installed, whoever holds the browser token and can reach the browser's port acts as the bot user
#                  through the browser: it can read the files the bot user can read (the runner's token among them), and
#                  it can create files with a name and content of its choice where the bot user can write, which is a
#                  way to run programs as the bot user. The runner's policy does not limit that, so the policy is a limit
#                  for the runner token only; on a machine where the policy must hold against n8n itself, install
#                  without the browser and run the browser on another machine.
#   -NoBrowser     No browser, which is the default for a first install. On an install that has the browser it removes
#                  it: its task, firewall rule, token, certificate and files. An upgrade given neither switch keeps the
#                  browser when the install has it. Adding the browser to an install, or removing it, lists what it
#                  changes and asks for YES first, unless -Force is given.
#   -AutoSignIn    Have Windows sign the bot user in by itself at every start and keep the desktop unlocked. The
#                  password is stored on this machine, and several settings change for the whole machine; the installer
#                  lists them and asks for YES first, unless -Force is given. Uninstall-Rpa.ps1 puts them back.
#   -Unattended    Nobody needs to be signed in (Windows Server 2019 or later only; refused on Windows 10 and 11, where
#                  it was not tested, and together with -AutoSignIn). The service RPA Supervisor (runner\RpaSupervisor.exe,
#                  as SYSTEM) listens on the runner's port, and on the browser's when the browser is installed. When n8n
#                  connects, it signs the bot user in through a Remote Desktop connection from this machine to itself,
#                  and signs it out again -IdleSeconds (default 15) after the last connection; the runner (and the
#                  browser) listen on 127.0.0.1 at their port + 10000. The installer puts the bot user into Remote Desktop Users, turns Remote Desktop on when
#                  it is off (the registry value only: no firewall rule for Remote Desktop is turned on), stores the bot
#                  user's password where only SYSTEM and administrators can read it (the LSA secret
#                  L$RpaRunnerBotPassword), registers the service and points the firewall rules at it. It lists these
#                  and asks for YES first, unless -Force is given. For an existing user it needs -UserPassword (tried
#                  against the account first); a user it creates gets a random password. It then signs the bot user in
#                  once, which makes the user's profile. Over an install with automatic sign-in for the same user it
#                  needs no -UserPassword: it keeps the password stored for automatic sign-in (tried first), turns
#                  automatic sign-in off and signs the bot user out. An upgrade keeps unattended mode and its idle
#                  time without -Unattended; Uninstall-Rpa.ps1, and an install with -Unattended:$false, put these
#                  back. Given none of -Unattended, -AutoSignIn and -UserPassword, a first install for a new bot user
#                  on Windows Server is an unattended install, and its list says so first; on Windows 10 and 11 it is
#                  refused. After Uninstall-Rpa.ps1 without -RemoveData, which keeps the bot user and the data but
#                  removes the stored password, an install for that user given no mode, or -Unattended without
#                  -UserPassword, is refused and says the ways out (a new password, -RemoveData, or -Unattended:$false).
#   -Force         Do not ask (about -AutoSignIn, -Unattended, the browser added or removed, or another -User than the
#                  one of the install), and upgrade even while the runner is running (a run in progress fails).
#   -FromMsi       Read the MSI's properties from the input, one text the MSI's custom action writes there (NAME=value,
#                  joined by ;): CONTROL_URL, MACHINENAME, BOTUSER, SIGNINMODE (unattended, the default. A machine that
#                  dials out runs unattended, so autosignin and signedin are refused), WITHBROWSER (0 or 1), PROXY,
#                  CONTROL_CA (a full path), and the hidden ENROLLMENT_TOKEN, PROXYUSER, PROXYPASSWORD and BOTPASSWORD,
#                  which no MSI log shows and which reach this script on its input only, never as an argument. They
#                  stand for -ControlUrl, -Name, -User, the sign-in mode, -WithBrowser, -Proxy, -ControlCa,
#                  -EnrollmentToken, -ProxyCredential and -UserPassword, with -Force (nobody answers a question under
#                  msiexec /qn). Without BOTUSER an upgrade keeps the user of the install. An upgrade of a machine that
#                  dials out keeps its connection and its route, and uses none of CONTROL_URL, MACHINENAME, the token,
#                  the proxy and the CA; an install that n8n connects to is refused (Get-Rpa.ps1 upgrades it). A first
#                  install that fails leaves nothing it made: the undo also removes the tasks, the program files and a
#                  data directory it created. No other parameter goes with -FromMsi.
#
# Unpack the package on a local drive where only you or administrators can change it, for example under your own
# profile or under C:\Program Files: when it starts, the installer finds the real location of the package and reads
# the owner and access rules of the package's files and folders and of the folders above it, and refuses when someone
# else could change them. It does not judge this script itself, which is running by then.
#
# Programs go to C:\Program Files\RPA Runner, data (policy.json, the tokens, the certificates, logs) to
# C:\ProgramData\RPA Runner. A data directory that is there before the first install (for example one an uninstall
# kept) is used when everything in it belongs to Administrators, to SYSTEM or to the bot user of this install, and
# that user was there before this run: an install for the same user keeps the policy, the tokens and the certificates.
# Otherwise the installer says how many entries belong to other accounts and names the first, and refuses.
# Running the installer again upgrades: it replaces the programs and keeps the data, the user and the browser or its
# absence; give it the same -User and ports as before. Another -User than the one of the install is named and asked about first
# (unless -Force is given), and is refused while automatic sign-in is set up for the first user or while the data
# directory holds what the first user left there. An upgrade keeps the firewall addresses and networks of the earlier
# run when none are given, and automatic sign-in that an earlier run turned on (then -AutoSignIn needs no
# -UserPassword; give one to store a changed password). On a change of user (another -User on an upgrade, or a first
# install over a data directory whose access rules name another user) both tokens are replaced, because the earlier
# user could read them, and the n8n credentials then need the new ones. Without a user of its own making,
# -AutoSignIn needs -UserPassword: a password the installer generated is stored for Windows and known to nobody.
# The installer ends with what is installed and the one thing to do next; where everything is and the steps that ran go
# to C:\Program Files\RPA Runner\install.log. After an unattended install it shows the Connection Line with its token
# hidden; at a console, without -Force and without -Unattended given, it first asks whether to show it with its token,
# and does only after y. Otherwise the installer prints no secret.
# When an earlier uninstall could not put a setting of -AutoSignIn back, it left a list in
# C:\Program Files\RPA Runner\uninstall-leftovers.json. The installer reads that list (when it is a file of
# Administrators or SYSTEM), records each setting with what it was before the earlier install, and removes the list
# when the install has finished; the next uninstall then tries those settings again.
# Exit codes: 0 installed, 1 refused or failed, 3 declined at the question.
[CmdletBinding()]
param(
  [ValidateNotNullOrEmpty()][string]$User = 'rpa-runner',
  [Security.SecureString]$UserPassword,
  [ValidateRange(1, 65535)][int]$RunnerPort = 8765,
  [ValidateRange(1, 65535)][int]$BrowserPort = 3000,
  [string[]]$AllowFrom = @(),
  [switch]$AllowFromAnyAddress,
  [switch]$IncludePublicNetwork,
  [string]$Address,
  [switch]$NoBrowser,
  [switch]$WithBrowser,
  [switch]$NoFirewall,
  [switch]$AutoSignIn,
  [switch]$Unattended,
  [ValidateRange(0, 86400)][int]$IdleSeconds = 15,
  [string]$ControlUrl,
  [Security.SecureString]$EnrollmentToken,
  [string]$EnrollmentTokenFile,
  [string]$Name,
  [string]$Proxy,
  [Management.Automation.PSCredential]$ProxyCredential,
  [string]$ProxyCredentialFile,
  [string]$ControlCa,
  [switch]$Force,
  [switch]$FromMsi
)
$ErrorActionPreference = 'Stop'

# A 32-bit PowerShell on 64-bit Windows is shown another Program Files and another registry.
if ([Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess) {
  Write-Host 'Run Install-Rpa.ps1 from the 64-bit Windows PowerShell, not Windows PowerShell (x86).'
  exit 1
}
# The installer is written for and tested with Windows PowerShell 5.1; PowerShell 7 lacks calls it uses.
if ($PSVersionTable.PSEdition -eq 'Core') {
  Write-Host 'Run Install-Rpa.ps1 from Windows PowerShell (powershell.exe), not PowerShell 7 (pwsh).'
  exit 1
}

# ---- package check: begin (the same text in Install-Rpa.ps1 and Uninstall-Rpa.ps1; a test compares the two) ----
# Before anything else is loaded from the folder this script is in: where that folder really is and who may change
# it. The script runs as an administrator and loads its module from the package (the installer also copies the
# programs from it). What is checked, as it is when the script starts:
#   - the package is on a local fixed drive (not a network share or drive, not a removable or optical drive);
#   - its real location, which Windows gives for the opened folder: a subst drive, a junction or a symbolic link on
#     the way to the package is resolved, and everything after this point uses the real location;
#   - every file and folder of the package: its owner, its access rules, and that it is no link or junction;
#   - each folder above the package up to the drive: a right to delete, rename or re-permission what is below it.
# Accepted are Administrators, SYSTEM, Windows' own installer account and the person running this. This script itself
# is already running when the check starts, so the check says nothing about it. The check cannot be a file of its
# own, because that file would be loaded from the package before the package is judged.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class RpaPackagePath {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint length, uint flags);
  // The path Windows itself gives for an opened folder (\\?\C:\... or \\?\UNC\...), with every link on the way resolved.
  public static string Final(string folder) {
    using (SafeFileHandle handle = CreateFile(folder, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      StringBuilder buffer = new StringBuilder(1024);
      uint length = GetFinalPathNameByHandle(handle, buffer, (uint)buffer.Capacity, 0);
      if (length > buffer.Capacity) {
        buffer = new StringBuilder((int)length + 1);
        length = GetFinalPathNameByHandle(handle, buffer, (uint)buffer.Capacity, 0);
      }
      if (length == 0 || length > buffer.Capacity) throw new Win32Exception(Marshal.GetLastWin32Error());
      return buffer.ToString();
    }
  }
}
'@

# What kind of place a path is on when that is not a local fixed drive, or nothing.
function Get-PackagePlace([string]$Path) {
  if ($Path.StartsWith('\\')) { return 'a network share' }
  switch ((New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($Path))).DriveType) {
    'Fixed' { return $null }
    'Network' { return 'a network drive' }
    'Removable' { return 'a removable drive' }
    'CDRom' { return 'an optical drive' }
    'Ram' { return 'a RAM disk' }
    default { return 'a drive of a kind Windows does not name' }
  }
}

$packageTrusted = @{}
foreach ($sid in 'S-1-5-32-544', 'S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', 'S-1-3-0',
  [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { $packageTrusted[$sid] = $true }

# The first owner or holder of one of the rights in a security descriptor that is not accepted, as a name, or nothing.
# An entry that only passes rights on to what is inside is not counted: each file and folder inside is read itself.
function Find-PackageChanger($Security, [int]$Rights) {
  $who = $null
  $owner = $Security.GetOwner([Security.Principal.SecurityIdentifier])
  if (-not $packageTrusted.ContainsKey($owner.Value)) { $who = $owner }
  else {
    foreach ($rule in $Security.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -ne 'Allow' -or ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
      if (([int]$rule.FileSystemRights -band $Rights) -and -not $packageTrusted.ContainsKey($rule.IdentityReference.Value)) { $who = $rule.IdentityReference; break }
    }
  }
  if (-not $who) { return $null }
  try { $who.Translate([Security.Principal.NTAccount]).Value } catch { $who.Value }
}

# Why the package cannot be used, or nothing. -Tool is what this script is called in the texts. Identical security
# descriptors are judged once, so a package of tens of thousands of files costs one read per file. Folders are walked
# without entering a link, with paths of any length.
function Get-PackageRefusal([string]$Folder, [string]$Tool) {
  $changed = '{0} can be changed by {1}. Unpack the package in a folder only you or administrators can change, and run it from there.'
  $link = '{0} is a link or junction. Unpack the package again and run the {1} from the new folder.'
  $sections = [Security.AccessControl.AccessControlSections]'Owner, Access'
  # Create files or folders, delete, delete what is inside, change the rules, take ownership, and the generic forms
  # of "write" and "all".
  $change = 0x2 -bor 0x4 -bor 0x40 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x40000000 -bor 0x10000000
  # On a folder above the package: delete or rename it, delete or rename what is in it, change its rules, take it.
  # (Creating new files or folders there, which Windows lets every user do at the top of a drive, replaces nothing.)
  $replace = 0x40 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000
  # \\?\ in front lets Windows take paths over 260 characters.
  $long = '\\?\'

  $unreadable = 'someone whose access rules cannot be read'
  if ([IO.File]::GetAttributes($Folder) -band [IO.FileAttributes]::ReparsePoint) { return ($link -f $Folder, $Tool) }
  $above = [IO.Path]::GetDirectoryName($Folder)
  while ($above) {
    if ([IO.File]::GetAttributes($above) -band [IO.FileAttributes]::ReparsePoint) { return ($link -f $above, $Tool) }
    try { $who = Find-PackageChanger ([IO.Directory]::GetAccessControl($above, $sections)) $replace } catch { $who = $unreadable }
    if ($who) { return ($changed -f $above, $who) }
    $above = [IO.Path]::GetDirectoryName($above)
  }
  try { $who = Find-PackageChanger ([IO.Directory]::GetAccessControl($Folder, $sections)) $change } catch { $who = $unreadable }
  if ($who) { return ($changed -f $Folder, $who) }

  $verdicts = @{}
  $pending = New-Object Collections.Generic.Stack[string]
  $pending.Push($Folder)
  while ($pending.Count -gt 0) {
    $directory = $pending.Pop()
    foreach ($entry in (New-Object IO.DirectoryInfo ($long + $directory)).EnumerateFileSystemInfos()) {
      $path = Join-Path $directory $entry.Name
      if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { return ($link -f $path, $Tool) }
      try {
        if ($entry.Attributes -band [IO.FileAttributes]::Directory) {
          $security = [IO.Directory]::GetAccessControl($long + $path, $sections)
          $pending.Push($path)
        } else { $security = [IO.File]::GetAccessControl($long + $path, $sections) }
      } catch { return ($changed -f $path, $unreadable) }
      $sddl = $security.GetSecurityDescriptorSddlForm($sections)
      if (-not $verdicts.ContainsKey($sddl)) { $verdicts[$sddl] = Find-PackageChanger $security $change }
      if ($verdicts[$sddl]) { return ($changed -f $path, $verdicts[$sddl]) }
    }
  }
  $null
}

# Judges the package this script was started from. -Started is the folder the script is in, -Tool what the script is
# called in the texts (installer, uninstaller). Returns the real location of the package (Package) and why it cannot
# be used (Refusal), or nothing there. A package whose real location is -Installed, the install directory under
# Program Files, is not walked: that folder is the installer's own work, and only administrators can change it.
function Test-Package([string]$Started, [string]$Tool, [string]$Installed) {
  $result = @{ Package = $Started; Refusal = $null }
  $notLocal = 'Run the {2} from a folder on a local drive. {0} is on {1}.'
  $place = Get-PackagePlace $Started
  if ($place) { $result.Refusal = $notLocal -f $Started, $place, $Tool; return $result }
  try { $final = [RpaPackagePath]::Final($Started) } catch { $final = $null }
  if (-not $final) { $result.Refusal = 'Run the {1} from a folder on a local drive. The real location of {0} could not be read.' -f $Started, $Tool; return $result }
  if ($final.StartsWith('\\?\UNC\')) { $result.Refusal = $notLocal -f $Started, 'a network share', $Tool; return $result }
  $result.Package = $final.Substring(4)
  $place = Get-PackagePlace $result.Package
  if ($place) { $result.Refusal = $notLocal -f $Started, $place, $Tool; return $result }
  if ($Installed -and $result.Package -eq $Installed) { return $result }
  # A package with tens of thousands of files takes some seconds to read.
  Write-Host "Checking the package's files..."
  $result.Refusal = Get-PackageRefusal $result.Package $Tool
  $result
}
# ---- package check: end ----
$check = Test-Package $PSScriptRoot 'installer' ''
if ($check.Refusal) {
  Write-Host $check.Refusal
  Write-Host 'Nothing was changed.'
  exit 1
}
$package = $check.Package

Import-Module (Join-Path $package 'RpaInstall.psd1') -Force

$unattendedGiven = $PSBoundParameters.ContainsKey('Unattended')
$proxyCredentialGiven = $PSBoundParameters.ContainsKey('ProxyCredential')
# The MSI's properties, from the input, as the parameters above (Get-RpaMsiParameters). The token and the passwords
# stay SecureStrings; what is said here names none of the hidden ones (Format-RpaMsiProperties).
if ($FromMsi) {
  $others = @($PSBoundParameters.Keys | Where-Object { $_ -ne 'FromMsi' })
  if ($others.Count -gt 0) {
    Write-Host ('-FromMsi takes every setting from the MSI: leave out -{0}.' -f ($others -join ', -'))
    Write-Host 'Nothing was changed.'
    exit 1
  }
  try {
    $reader = New-Object IO.StreamReader ([Console]::OpenStandardInput()), (New-Object Text.UTF8Encoding $false)
    try { $msi = Read-RpaMsiInput $reader } finally { $reader.Dispose() }
    $mapped = Get-RpaMsiParameters -Properties $msi -Install (Read-RpaInstallFile (Get-RpaLayout).InstallFile)
  } catch {
    Write-Host $_.Exception.Message
    Write-Host 'Nothing was changed.'
    exit 1
  }
  Write-Host (Format-RpaMsiProperties $msi)
  foreach ($note in $mapped.Notes) { Write-Host $note }
  if ($mapped.Refusals.Count -gt 0) {
    foreach ($refusal in $mapped.Refusals) { Write-Host $refusal }
    Write-Host 'Nothing was changed.'
    exit 1
  }
  $from = $mapped.Parameters
  $User = $from.User; $UserPassword = $from.UserPassword; $ControlUrl = $from.ControlUrl; $EnrollmentToken = $from.EnrollmentToken
  $Name = $from.Name; $Unattended = [switch]$from.Unattended; $unattendedGiven = $from.UnattendedGiven
  $AutoSignIn = [switch]$from.AutoSignIn; $WithBrowser = [switch]$from.WithBrowser; $Force = [switch]$from.Force
  $mappedProxy = $from.Proxy; $ProxyCredential = $from.ProxyCredential; $proxyCredentialGiven = $from.ProxyCredentialGiven; $ControlCa = $from.ControlCa
  $msi = $null; $from = $null
}

# The proxy (-Proxy, or the MSI's PROXY) from here on as a SecureString of its text without the spaces around it, or
# nothing: a PAC file's URL can hold a key in its query, and PowerShell's module logging records what a command is
# given (Get-RpaProxyParameter).
$proxySecure = $null
if ($FromMsi) { $proxySecure = $mappedProxy }
elseif ($Proxy.Trim()) {
  $proxySecure = New-Object Security.SecureString
  foreach ($char in $Proxy.Trim().ToCharArray()) { $proxySecure.AppendChar($char) }
  $proxySecure.MakeReadOnly()
}
$parameters = @{
  User = $User; UserPassword = $UserPassword; RunnerPort = $RunnerPort; BrowserPort = $BrowserPort
  AllowFrom = $AllowFrom; AllowFromAnyAddress = [bool]$AllowFromAnyAddress; IncludePublicNetwork = [bool]$IncludePublicNetwork; Address = $Address;
  NoBrowser = [bool]$NoBrowser; WithBrowser = [bool]$WithBrowser; NoFirewall = [bool]$NoFirewall; AutoSignIn = [bool]$AutoSignIn; Unattended = [bool]$Unattended
  UnattendedGiven = $unattendedGiven; IdleSeconds = $IdleSeconds; IdleSecondsGiven = $PSBoundParameters.ContainsKey('IdleSeconds'); Force = [bool]$Force
  ControlUrl = $ControlUrl; EnrollmentToken = $EnrollmentToken; EnrollmentTokenFile = $EnrollmentTokenFile; Name = $Name
  Proxy = $proxySecure; ProxyCredential = $ProxyCredential; ProxyCredentialGiven = $proxyCredentialGiven
  ProxyCredentialFile = $ProxyCredentialFile; ControlCa = $null; FromMsi = [bool]$FromMsi
}
# The CA, the proxy's credentials and the enrollment token are taken from their files only where an administrator put
# them: a file someone else could have put or changed there would pick the CA this machine trusts for RPA Control,
# the pool it enrolls in, or the proxy's account (Get-RpaFilePlaceProblem).
foreach ($given in @($ControlCa, $ProxyCredentialFile, $EnrollmentTokenFile)) {
  if (-not $given) { continue }
  try { $placeProblem = Get-RpaFilePlaceProblem $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($given) }
  catch { $placeProblem = '{0} cannot be used: {1}' -f $given, $_.Exception.Message }
  if ($placeProblem) {
    Write-Host $placeProblem
    Write-Host 'Nothing was changed.'
    exit 1
  }
}
# The CA file as a full path (a relative one from the current folder), and the proxy's credentials from their file,
# before the check that RPA Control answers, which uses both as the RPA Supervisor will.
if ($ControlCa) { $parameters.ControlCa = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ControlCa) }
if ($ProxyCredentialFile -and -not $ProxyCredential) {
  try { $parameters.ProxyCredential = Read-RpaProxyCredentialFile $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ProxyCredentialFile) }
  catch {
    Write-Host ("The proxy's credentials could not be read from {0}: {1}" -f $ProxyCredentialFile, $_.Exception.Message)
    Write-Host 'Nothing was changed.'
    exit 1
  }
}
$plan = Get-RpaInstallPlan -Parameters $parameters -Facts (Get-RpaMachineFacts -Parameters $parameters -SourceDir $package)
foreach ($warning in $plan.Warnings) { Write-Warning $warning }
if ($plan.Refusals.Count -gt 0) {
  foreach ($refusal in $plan.Refusals) { Write-Host $refusal }
  Write-Host 'Nothing was changed.'
  exit 1
}
# The enrollment token in -EnrollmentTokenFile, read once before anything changes (a relative path from the current
# folder). It stays a SecureString until the enrollment hands it to RpaSupervisor.exe on its input.
if ($EnrollmentTokenFile) {
  try { $parameters.EnrollmentToken = Read-RpaEnrollmentTokenFile $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($EnrollmentTokenFile) }
  catch {
    Write-Host ('The enrollment token could not be read from {0}: {1}' -f $EnrollmentTokenFile, $_.Exception.Message)
    Write-Host 'Nothing was changed.'
    exit 1
  }
}

# What the installer has confirmed before it changes anything: another -User than the one the install was made for,
# what -AutoSignIn or -Unattended means, and the browser added to an install or removed from it. One answer covers all.
# A plain upgrade (the same user, mode and browser) asks nothing.
$askSignIn = ($plan.Steps -contains 'turn on automatic sign-in') -and -not $Force
$askUnattended = @($plan.Notice).Count -gt 0 -and -not $Force
$askBrowser = @($plan.BrowserNotice).Count -gt 0 -and -not $Force
if ($plan.Questions.Count -gt 0 -or $askSignIn -or $askUnattended) {
  foreach ($question in $plan.Questions) { Write-Host $question }
  if ($plan.Questions.Count -gt 0) {
    if ($plan.Steps -contains 'create user') { Write-Host ('  There is no Windows user {0}: continuing creates it.' -f $User) }
    Write-Host ("  Continuing makes {0} the bot user of this install: the scheduled tasks then run as {0}, and {0} gets the" -f $User)
    Write-Host "  bot user's access to the data directory."
  }
}
if ($askSignIn) {
  Write-Host '-AutoSignIn changes how this machine works:'
  Write-Host ('  - The password of {0} is stored on this machine, where Windows keeps a password for automatic sign-in.' -f $User)
  Write-Host '    An administrator of this machine can read it.'
  Write-Host ('  - Windows signs {0} in by itself at every start, and again after a sign-out.' -f $User)
  Write-Host '  - For the whole machine, for every user: the lock screen and the lock when idle are turned off, the display'
  Write-Host '    and sleep timeouts are set to never, and the first sign-in animation, Server Manager at sign-in and the'
  Write-Host '    new network question are turned off.'
  Write-Host ('  - For {0}: the screen saver and the Lock command are turned off.' -f $User)
  Write-Host ("  - Anyone who can reach this machine's screen or console can use the desktop of {0}." -f $User)
  Write-Host '  Uninstall-Rpa.ps1 puts these settings back to what they were. It cannot bring back a password that was'
  Write-Host '  stored for automatic sign-in before.'
}
# With -Force they are said all the same, before the first step.
foreach ($line in @($plan.Notice)) { Write-Host $line }
foreach ($line in @($plan.BrowserNotice)) { Write-Host $line }
if ($plan.Questions.Count -gt 0 -or $askSignIn -or $askUnattended -or $askBrowser) {
  $answer = ''
  try { $answer = Read-Host 'Type YES to continue' } catch { $answer = '' }
  if ($answer -cne 'YES') {
    Write-Host 'Nothing was changed.'
    exit 3
  }
}

# Behind a NAT the lines would carry this machine's private address: the name or address n8n reaches it at, asked
# once and kept in install.json (the plan's Address). Not with -Force or -Unattended: -Address carries it there.
if ($plan.AskAddress) {
  $answer = Read-RpaReachableAddress -AllowFrom $plan.AllowFrom -Read { param($Prompt) Read-Host $Prompt }
  if ($answer) { $plan.Address = $answer }
}

# Whether the install has the browser, as the plan decided it from -WithBrowser, -NoBrowser and the install; the steps
# read it as NoBrowser.
$browser = [bool]$plan.Browser
$parameters.NoBrowser = -not $browser
# A person at a console: input and output are the console, not a pipe or a file (a remote command, a program that
# reads the output). The steps are then one progress line, and the Connection Line may be offered with its token.
$console = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected
$parameters.Progress = $console
$layout = Get-RpaLayout
# The version this run installs, for the install log.
$version = ''
try { $version = ([string](Get-Content -LiteralPath (Join-Path $package 'VERSION') -TotalCount 1)).Trim() } catch { }
$upgrade = $plan.Steps -contains 'stop running services'
if ($upgrade) { Write-Host 'Upgrading RPA:' } else { Write-Host 'Installing RPA:' }
try { Invoke-RpaInstallPlan -Plan $plan -Parameters $parameters -SourceDir $package }
catch {
  Write-Host $_.Exception.Message
  # The steps up to the one that failed, and why, in the install log (when the install folder is there by then). Not
  # for a first install from the MSI, which leaves nothing it made; the MSI log has these lines.
  if (-not $FromMsi -or $upgrade) { try { Add-RpaInstallLog $layout (Get-RpaInstallLog -Plan $plan -Version $version -Time ([DateTimeOffset]::Now) -Failure $_.Exception.Message -FailedStep ([string]$_.Exception.Data['Step'])) } catch { } }
  $notPutBack = @($_.Exception.Data['NotPutBack'] | Where-Object { $_ })
  $userKept = $_.Exception.Data['UserKept']
  $dataDirCreated = [bool]$_.Exception.Data['DataDirCreated']
  $left = @($_.Exception.Data['Left'] | Where-Object { $_ })
  if ($notPutBack.Count -eq 0 -and $left.Count -gt 0) {
    # The run's user and what it made for that user are what the next run would refuse.
    Write-Host 'The install did not finish. The undo could not remove what is listed here, and the next run would refuse it:'
    foreach ($line in $left) { Write-Host ('  - {0}' -f $line) }
    Write-Host '  What to do: remove what is listed, fix the cause, and run Install-Rpa.ps1 again with the same parameters.'
  } elseif ($notPutBack.Count -eq 0) {
    Write-Host 'The install did not finish. Fix the cause and run Install-Rpa.ps1 again with the same parameters.'
    # A move from automatic sign-in that had signed the bot user out: automatic sign-in is back, for the next start.
    if ($_.Exception.Data['SignedOut']) { Write-Host ('  {0} stays signed out until this machine starts again, when Windows signs it in, or until someone signs in as {0}.' -f $User) }
  } else {
    # The undo could not put everything back, so it removed nothing more. What is left, and what to do about it.
    Write-Host 'The install did not finish, and the settings listed above could not be put back.'
    Write-Host ('  They stay recorded in {0}, with what they were before:' -f (Get-RpaLayout).InstallFile)
    Write-Host '  Uninstall-Rpa.ps1 and the next run of Install-Rpa.ps1 use that record.'
    if ($plan.Unattended) { Write-Host '  The set-up of -Unattended did not finish. What the earlier steps installed is left in place.' }
    else { Write-Host '  The set-up of automatic sign-in did not finish. What the earlier steps installed is left in place.' }
    if ($userKept -and $dataDirCreated) {
      # Once that user is gone, what it owns in the data directory this run made would be refused.
      Write-Host ('  The user {0}, which this run created, is kept. Its password is known to nobody.' -f $userKept)
      Write-Host ('  What to do: fix the cause, run Uninstall-Rpa.ps1 -RemoveData, remove the user {0}, and run Install-Rpa.ps1' -f $userKept)
      Write-Host '  again with the same parameters.'
    } elseif ($userKept) {
      Write-Host ('  The user {0}, which this run created, is kept. Its password is known to nobody.' -f $userKept)
      Write-Host ('  What to do: fix the cause, remove the user {0} and what it owns in {1}, and run Install-Rpa.ps1 again' -f $userKept, $layout.DataDir)
      Write-Host '  with the same parameters.'
    } else {
      Write-Host '  What to do: fix the cause and run Install-Rpa.ps1 again with the same parameters.'
    }
  }
  exit 1
}

# Where everything is, and the steps that ran, go to the install log; the window gets what is installed and what to do
# next. The Connection Line follows an unattended install: with its token only after a yes at this console, else
# hidden, with the command that shows it.
$ending = Get-RpaInstallEnding -Plan $plan -Parameters $parameters -Layout $layout -Console $console
try { Add-RpaInstallLog $layout (Get-RpaInstallLog -Plan $plan -Version $version -Time ([DateTimeOffset]::Now) -Details $ending.Details) }
catch { Write-Warning ('The install log {0} could not be written: {1}' -f $ending.LogFile, $_.Exception.Message) }
Write-Host ''
Write-Host 'RPA is installed.'
foreach ($line in $ending.Lines) { Write-Host $line }
if ($ending.Line) {
  $tokens = $ending.Ask -and (Read-RpaYes $ending.Question { param($Prompt) Read-Host $Prompt })
  try { & (Join-Path (Join-Path $layout.InstallDir 'scripts') 'Show-RpaConnection.ps1') -Short -ShowTokens:$tokens | Out-Host }
  catch {
    $shown = 'The connection lines could not be shown'
    if (-not $browser) { $shown = 'The connection line could not be shown' }
    Write-Host ('{0} ({1}). Run: & "{2}" connection -ShowTokens' -f $shown, $_.Exception.Message, (Join-Path $layout.InstallDir 'rpa.cmd'))
  }
  if ($tokens) { Write-Host $ending.Caveat }
}
# The exit code of a run that finished, whatever the last Windows tool it ran left in $LASTEXITCODE.
exit 0
