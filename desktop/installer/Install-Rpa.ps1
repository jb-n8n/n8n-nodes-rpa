# Installs the RPA desktop runner on this Windows machine, and with -WithBrowser the RPA browser beside it, or upgrades
# an install. Run it from an administrator Windows PowerShell (powershell.exe, 64-bit), from the unpacked package (the
# folder this file is in):
#
#   .\Install-Rpa.ps1 [-User <name>] [-UserPassword <SecureString>] [-RunnerPort 8765] [-BrowserPort 3000]
#                     [-AllowFrom <IP address>[,<IP address>...] | -AllowFromAnyAddress [-IncludePublicNetwork] | -NoFirewall]
#                     [-Address <name or address>] [-WithBrowser | -NoBrowser] [-AutoSignIn | -Unattended [-IdleSeconds 15]]
#                     [-Publisher <signer subject>] [-Force]
#
# The programs run inside the signed-in session of one Windows user, the bot user, started by scheduled tasks at that
# user's logon. Someone signs the bot user in (by hand, or Windows with -AutoSignIn), or, with -Unattended, the service
# RPA Supervisor does it for each run.
#
#   -User          The bot user (default rpa-runner). A local user that does not exist is created as a standard user;
#                  DOMAIN\name must exist already. An existing user's password is never changed, and an existing user
#                  that is an administrator is refused.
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
#   -Publisher     The subject of the certificate the package must be signed with, as Windows shows it (for example
#                  'CN=Example, O=Example, L=City, S=State, C=US'). With it, every program and script of the package must
#                  carry a valid signature of that publisher, whatever the package's release.json says. The Get-Rpa.ps1
#                  of a signed release gives it.
#
# Code signing. The package's release.json says whether the release was code-signed (Authenticode), and by whom.
# Before it loads anything from the package, the installer decides which publisher the package must be signed by:
# the one -Publisher names, else the one this script itself is signed by, else the one release.json names when it
# says the package is signed. With such a publisher, every .exe, .dll, .ps1, .psd1 and .psm1 of the package (not the
# browser's own files under browser\, Node.js and Chromium, which keep their makers' signatures) must carry a valid
# signature of it, and release.json must say the same; otherwise the installer refuses and changes nothing. A
# release.json that says signed: false cannot turn the check off when -Publisher is given or this script is signed.
# Every file of the package, in every folder and of every kind, the browser's included, must then also be one that
# the package's lists name, with the SHA-256 they name: files.psd1 for the package's own files, browser\files.psd1
# for the browser package's, each signed by the same publisher. A file that is changed, missing or in no list is
# refused. Without a publisher the package is not code-signed: the installer still checks every file against the
# lists, which shows that nothing was changed since they were written but not who wrote them, says that the package
# is not code-signed, and installs it.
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
  [string]$Publisher,
  [switch]$Force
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

# ---- signature check: begin ----
# Whether the package must be code-signed, by whom, and whether it is (see "Code signing" at the top). It runs before
# anything is loaded from the package, so it is in this file.

# The programs and scripts below -Package that must be signed: every .exe, .dll, .ps1, .psd1 and .psm1 (any letter
# case), except those below browser\ and the list of files (files.psd1, which Get-RpaFilesRefusal checks), sorted.
# Full paths.
function Get-RpaCodeFiles([string]$Package) {
  $extensions = @('.exe', '.dll', '.ps1', '.psd1', '.psm1')
  $files = @(foreach ($entry in @(Get-ChildItem -LiteralPath $Package -Force)) {
      if ($entry.PSIsContainer) {
        if ($entry.Name -eq 'browser') { continue }
        Get-ChildItem -LiteralPath $entry.FullName -Recurse -File -Force
      } elseif ($entry.Name -ne 'files.psd1') { $entry }
    })
  $paths = [string[]]@($files | Where-Object { $extensions -contains $_.Extension.ToLowerInvariant() } | ForEach-Object { $_.FullName })
  [Array]::Sort($paths, [StringComparer]::Ordinal)
  $paths
}

# The package's release.json (Release), read: version, signed (true or false) and publisher (the signer's subject when
# signed), or why it cannot be used (Refusal).
function Read-RpaRelease([string]$Package) {
  $file = Join-Path $Package 'release.json'
  $result = @{ Release = $null; Refusal = ('{0} is missing or does not say whether the package is code-signed (signed: true and its publisher, or signed: false). Unpack the package again from its zip, after you check the zip (docs/install/windows.md).' -f $file) }
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $result }
  try { $release = [IO.File]::ReadAllText($file) | ConvertFrom-Json } catch { return $result }
  if (-not $release -or -not ($release.signed -is [bool])) { return $result }
  if ($release.signed -and -not ($release.publisher -is [string] -and $release.publisher)) { return $result }
  $result.Release = $release
  $result.Refusal = $null
  $result
}

# Which publisher the package must be signed by (Expected), or why it is refused (Refusal), or, when it is not signed
# and nothing asks for a signature, what to say (Notice). -Release is release.json as Read-RpaRelease read it,
# -Publisher the publisher -Publisher names (or nothing), -Self the signature of this script (Status, and Subject when
# it has a signer). Subjects are compared as they are written, letter case included.
function Get-RpaSignatureCheck($Release, [string]$Publisher, $Self) {
  $again = 'Unpack the package again from its zip, after you check the zip (docs/install/windows.md).'
  $result = @{ Expected = $null; Refusal = $null; Notice = $null }
  if ($Self.Status -ne 'Valid' -and $Self.Status -ne 'NotSigned') {
    $result.Refusal = 'Install-Rpa.ps1 has a signature that is not valid ({0}): it was changed after it was signed, or the certificate it was signed with is not trusted on this machine. {1}' -f $Self.Status, $again
    return $result
  }
  $signer = $null
  if ($Self.Status -eq 'Valid') { $signer = [string]$Self.Subject }
  if ($Publisher -and $signer -and $Publisher -cne $signer) {
    $result.Refusal = 'Install-Rpa.ps1 is signed by {0}, not by {1}, the publisher -Publisher names. {2}' -f $signer, $Publisher, $again
    return $result
  }
  # A publisher from outside release.json comes first: whoever can change the package can change release.json.
  $why = $null
  if ($Publisher) { $expected = $Publisher; $why = '-Publisher names {0}' -f $Publisher }
  elseif ($signer) { $expected = $signer; $why = 'Install-Rpa.ps1 is signed by {0}' -f $signer }
  elseif ($Release.signed) { $expected = [string]$Release.publisher }
  else {
    $result.Notice = @(
      'This package is not code-signed: no signature shows who made its programs and scripts. Install it only from a zip'
      'whose SHA-256 and build attestation were checked (Get-Rpa.ps1 checks them; docs/install/windows.md says how).'
      'Its files are the ones its lists name, which shows that none was changed, added or removed since the lists were'
      'written, but not who wrote them.'
    )
    return $result
  }
  if (-not $Release.signed) {
    $result.Refusal = 'release.json says this package is not code-signed, but {0}: the package was changed after it was built. {1}' -f $why, $again
    return $result
  }
  if ([string]$Release.publisher -cne $expected) {
    $result.Refusal = 'release.json says the package is signed by {0}, but {1}. {2}' -f $Release.publisher, $why, $again
    return $result
  }
  $result.Expected = $expected
  $result
}

# Why the files -Files cannot be installed, or nothing: the first that is not signed, whose signature is not valid, or
# that is signed by another publisher than -Expected. -Read gives a file's signature (Status, and Subject).
function Get-RpaSignatureRefusal([string[]]$Files, [string]$Expected, [scriptblock]$Read) {
  $again = 'Unpack the package again from its zip, after you check the zip (docs/install/windows.md).'
  foreach ($file in $Files) {
    $signature = & $Read $file
    if ($signature.Status -eq 'NotSigned') { return ('{0} is not code-signed, and every program and script of this package must be signed by {1}. {2}' -f $file, $Expected, $again) }
    if ($signature.Status -ne 'Valid') { return ('{0} has a signature that is not valid ({1}): it was changed after it was signed, or the certificate it was signed with is not trusted on this machine. {2}' -f $file, $signature.Status, $again) }
    if ([string]$signature.Subject -cne $Expected) { return ('{0} is signed by {1}, not by {2}. {3}' -f $file, $signature.Subject, $Expected, $again) }
  }
  $null
}
# Whether a file of the package (its path relative to the package, with /) belongs to the browser package: below
# browser\, or the browser's start script.
function Test-RpaBrowserPath([string]$Path) {
  $Path.StartsWith('browser/', [StringComparison]::OrdinalIgnoreCase) -or $Path -eq 'scripts/start-browser.ps1'
}

# Every file below -Root, as its path relative to -Root with /, sorted (ordinal). Paths of any length; a link or
# junction is not entered (the package check refuses one).
function Get-RpaPackageFiles([string]$Root) {
  $long = ''
  if ([IO.Path]::DirectorySeparatorChar -eq '\' -and -not $Root.StartsWith('\\')) { $long = '\\?\' }
  $start = (New-Object IO.DirectoryInfo ($long + $Root)).FullName.TrimEnd([IO.Path]::DirectorySeparatorChar)
  $found = New-Object Collections.Generic.List[string]
  $pending = New-Object Collections.Generic.Stack[IO.DirectoryInfo]
  $pending.Push((New-Object IO.DirectoryInfo $start))
  while ($pending.Count -gt 0) {
    foreach ($entry in $pending.Pop().EnumerateFileSystemInfos()) {
      if ($entry.Attributes -band [IO.FileAttributes]::Directory) {
        if (-not ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $pending.Push($entry) }
      } else { $found.Add($entry.FullName.Substring($start.Length + 1).Replace([IO.Path]::DirectorySeparatorChar, '/')) }
    }
  }
  $paths = $found.ToArray()
  [Array]::Sort($paths, [StringComparer]::Ordinal)
  $paths
}

# The SHA-256 of a file, in lower case. Paths of any length.
function Get-RpaFileHash([string]$Path) {
  $open = $Path.Replace('/', [IO.Path]::DirectorySeparatorChar)
  if ([IO.Path]::DirectorySeparatorChar -eq '\' -and -not $open.StartsWith('\\')) { $open = '\\?\' + $open }
  $stream = [IO.File]::Open($open, 'Open', 'Read', 'Read')
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try { (($sha256.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) -join '') } finally { $sha256.Dispose(); $stream.Dispose() }
}

# Why the files of -Package are not the ones its lists name, or nothing. The lists: files.psd1 for the package's own
# files and, when the package holds browser files, browser\files.psd1 for those; each a PowerShell data file whose
# Files are '<sha-256>  <path relative to the package, with />' lines, every file of its part but itself. With
# -Expected each list must carry a valid signature of that publisher (-Read gives a file's signature). Then every file
# of the package, in every folder, must be in a list with the SHA-256 it names, and every file a list names must be
# there.
function Get-RpaFilesRefusal([string]$Package, [string]$Expected, [scriptblock]$Read) {
  $again = 'Unpack the package again from its zip, after you check the zip (docs/install/windows.md).'
  $files = @(Get-RpaPackageFiles $Package)
  $lists = @(@{ Name = 'files.psd1'; Browser = $false })
  if (@($files | Where-Object { Test-RpaBrowserPath $_ }).Count -gt 0) { $lists += @{ Name = 'browser/files.psd1'; Browser = $true } }
  $listed = New-Object 'Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($list in $lists) {
    $path = Join-Path $Package $list.Name.Replace('/', [IO.Path]::DirectorySeparatorChar)
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return ('{0} is missing: it lists the files of the package and their SHA-256. {1}' -f $path, $again) }
    if ($Expected) {
      $refusal = Get-RpaSignatureRefusal @($path) $Expected $Read
      if ($refusal) { return $refusal }
    }
    $malformed = '{0} is not a list of the package''s files as the build writes one. {1}' -f $path, $again
    try { $data = Import-PowerShellDataFile -LiteralPath $path } catch { return $malformed }
    if (-not ($data -is [hashtable]) -or -not $data.ContainsKey('Files')) { return $malformed }
    foreach ($line in @($data.Files)) {
      if (-not ($line -is [string]) -or $line -cnotmatch '^([0-9a-f]{64})  ([^/\\:][^\\:]*)$') { return $malformed }
      $hash = $Matches[1]
      $name = $Matches[2]
      if (@($name.Split('/') | Where-Object { $_ -eq '' -or $_ -eq '.' -or $_ -eq '..' }).Count -gt 0) { return $malformed }
      if ((Test-RpaBrowserPath $name) -ne $list.Browser -or $listed.ContainsKey($name) -or $name -eq $list.Name) { return $malformed }
      $listed[$name] = $hash
    }
  }
  $own = @($lists | ForEach-Object { $_.Name })
  foreach ($name in $files) {
    if ($own -contains $name) { continue }
    $path = Join-Path $Package $name.Replace('/', [IO.Path]::DirectorySeparatorChar)
    if (-not $listed.ContainsKey($name)) { return ('{0} is in no list of the package''s files: it was added after the package was built. {1}' -f $path, $again) }
    if ((Get-RpaFileHash $path) -ne $listed[$name]) { return ('{0} is not the file the package''s list names (its SHA-256 differs): it was changed after the package was built. {1}' -f $path, $again) }
    [void]$listed.Remove($name)
  }
  foreach ($name in $listed.Keys) { return ('{0} is missing, and the package''s list names it: the package is not complete. {1}' -f (Join-Path $Package $name.Replace('/', [IO.Path]::DirectorySeparatorChar)), $again) }
  $null
}
# ---- signature check: end ----
function Stop-RpaUnsigned([string]$Refusal) {
  Write-Host $Refusal
  Write-Host 'Nothing was changed.'
  exit 1
}
$release = Read-RpaRelease $package
if ($release.Refusal) { Stop-RpaUnsigned $release.Refusal }
# The signature of the script that is running: a signed installer requires a signed package, whatever release.json says.
$readSignature = {
  param($Path)
  $signature = Get-AuthenticodeSignature -LiteralPath $Path
  $subject = $null
  if ($signature.SignerCertificate) { $subject = $signature.SignerCertificate.Subject }
  @{ Status = [string]$signature.Status; Subject = $subject }
}
$self = & $readSignature $PSCommandPath
$signing = Get-RpaSignatureCheck $release.Release $Publisher $self
if ($signing.Refusal) { Stop-RpaUnsigned $signing.Refusal }
if ($signing.Expected) {
  Write-Host "Checking the package's signatures..."
  $codeFiles = @(Get-RpaCodeFiles $package)
  $refusal = Get-RpaSignatureRefusal $codeFiles $signing.Expected $readSignature
  if ($refusal) { Stop-RpaUnsigned $refusal }
}
# Every file, signed or not, against the lists (signed by the publisher when there is one).
$refusal = Get-RpaFilesRefusal $package ([string]$signing.Expected) $readSignature
if ($refusal) { Stop-RpaUnsigned $refusal }
$lists = 'list of files'
if (Test-Path -LiteralPath (Join-Path (Join-Path $package 'browser') 'files.psd1')) { $lists = '2 lists of files' }
if ($signing.Expected) {
  Write-Host ('The {0} programs and scripts of the package and its {1} are signed by {2}, and each of its {3} files is the one a list names.' -f $codeFiles.Count, $lists, $signing.Expected, @(Get-RpaPackageFiles $package).Count)
} else {
  foreach ($line in $signing.Notice) { Write-Host $line }
}

Import-Module (Join-Path $package 'RpaInstall.psd1') -Force

$parameters = @{
  User = $User; UserPassword = $UserPassword; RunnerPort = $RunnerPort; BrowserPort = $BrowserPort
  AllowFrom = $AllowFrom; AllowFromAnyAddress = [bool]$AllowFromAnyAddress; IncludePublicNetwork = [bool]$IncludePublicNetwork; Address = $Address;
  NoBrowser = [bool]$NoBrowser; WithBrowser = [bool]$WithBrowser; NoFirewall = [bool]$NoFirewall; AutoSignIn = [bool]$AutoSignIn; Unattended = [bool]$Unattended
  UnattendedGiven = $PSBoundParameters.ContainsKey('Unattended'); IdleSeconds = $IdleSeconds; IdleSecondsGiven = $PSBoundParameters.ContainsKey('IdleSeconds'); Force = [bool]$Force
}
$plan = Get-RpaInstallPlan -Parameters $parameters -Facts (Get-RpaMachineFacts -Parameters $parameters -SourceDir $package)
foreach ($warning in $plan.Warnings) { Write-Warning $warning }
if ($plan.Refusals.Count -gt 0) {
  foreach ($refusal in $plan.Refusals) { Write-Host $refusal }
  Write-Host 'Nothing was changed.'
  exit 1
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
  # The steps up to the one that failed, and why, in the install log (when the install folder is there by then).
  try { Add-RpaInstallLog $layout (Get-RpaInstallLog -Plan $plan -Version $version -Time ([DateTimeOffset]::Now) -Failure $_.Exception.Message -FailedStep ([string]$_.Exception.Data['Step'])) } catch { }
  $notPutBack = @($_.Exception.Data['NotPutBack'] | Where-Object { $_ })
  $userKept = $_.Exception.Data['UserKept']
  if ($notPutBack.Count -eq 0) {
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
    if ($userKept) {
      Write-Host ('  The user {0}, which this run created, is kept. Its password is known to nobody.' -f $userKept)
      Write-Host ('  What to do: fix the cause, remove the user {0}, and run Install-Rpa.ps1 again with the same parameters.' -f $userKept)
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
