# Installs the RPA desktop runner on this Windows machine, and with -WithBrowser the RPA browser beside it, or upgrades
# an install. Run it from an administrator Windows PowerShell (powershell.exe, 64-bit), from the unpacked package (the
# folder this file is in):
#
#   .\Install-Rpa.ps1 [-User <name>] [-UserPassword <SecureString>] [-RunnerPort 8765] [-BrowserPort 3000]
#                     [-AllowFrom <IP address>[,<IP address>...] | -AllowFromAnyAddress [-IncludePublicNetwork] | -NoFirewall]
#                     [-Address <name or address>] [-WithBrowser | -NoBrowser] [-AutoSignIn | -Unattended [-IdleSeconds 15]]
#                     [-Publisher <signer subject> [-PublisherRoot <SHA-256>] [-PublisherIdentity <OID>]]
#                     [-AllowDowngrade] [-AllowPublisherChange] [-Force]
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
#                  'CN=Example, O=Example, L=City, S=State, C=US'). With it, every program, script and list of files of
#                  the package must carry a valid signature of that publisher, whatever the package's release.json
#                  says. The Get-Rpa.ps1 of a signed release gives it, with the two below.
#   -PublisherRoot The SHA-256 of the root certificate the publisher's certificates chain to. Without it: the root of
#                  Microsoft Artifact Signing (Microsoft Identity Verification Root Certificate Authority 2020). Give it
#                  for a package signed again with another certificate.
#   -PublisherIdentity
#                  The Artifact Signing identity of the publisher (an OID that starts with 1.3.6.1.4.1.311.97.): every
#                  signature must carry it. Required with -Publisher under the Artifact Signing root (the default
#                  -PublisherRoot), which every Artifact Signing account shares: there the identity, not the subject,
#                  names the account. With another -PublisherRoot it may be left out.
#   -AllowDowngrade
#                  Install a package of an older version than the installed one (refused without it).
#   -AllowPublisherChange
#                  Install a package that is not code-signed, or is signed by another publisher, over an install of a
#                  code-signed package (refused without it).
#
# Code signing. The package's release.json says whether the release was code-signed (Authenticode), and by whom: the
# subject of the certificate, the root certificate its chain ends in, and its Artifact Signing identity, which stays
# the same while Artifact Signing issues a new certificate every few days. First the installer copies the package
# into a folder below C:\Program Files\RPA package check that only administrators and SYSTEM can change, and from
# then on reads only that copy, which it removes at the end. It decides which publisher the package must be signed
# by: the one -Publisher (with -PublisherRoot and -PublisherIdentity) names, else the one this script itself is signed
# by, else the one release.json names when it says the package is signed (the weakest: it shows that the package is
# consistent with itself, not who made it, since whoever can change the package can change release.json). Under the
# Artifact Signing root -Publisher needs -PublisherIdentity. With such a publisher, every .exe, .dll,
# .ps1, .psd1 and .psm1 of the package except the browser's own files under browser\ must carry a valid signature of
# it (the same subject, root and identity), and release.json must say the same; otherwise the installer refuses and
# changes nothing. A release.json that says signed: false cannot turn the check off when -Publisher is given or this
# script is signed. Every file of the package, in every folder and of every kind, must then be one that the package's
# lists name, with the SHA-256 they name: files.psd1 for the package's own files, browser\files.psd1 for the browser
# package's, each signed by the same publisher and naming the package's version. Files that carry no signature of the
# publisher (rpa.cmd, data files, Node.js; Chromium carries none at all) are checked only against the signed lists. A
# file that is changed, missing or in no list, a folder no listed file is in, and a link are refused. Without a
# publisher the package is not code-signed: the installer still checks every file against the lists, which shows that
# nothing was changed since they were written but not who wrote them, says that the package is not code-signed, and
# installs it. install.json records the installed version and publisher: an older version needs -AllowDowngrade, and
# over a code-signed install a package that is not signed or signed by another publisher needs -AllowPublisherChange.
# The check runs in this script, which checks everything but itself: check its signature before you run it
# (docs/install/windows.md, section 2).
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
  [string]$PublisherRoot,
  [string[]]$PublisherIdentity,
  [switch]$AllowDowngrade,
  [switch]$AllowPublisherChange,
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

# ---- signature check: begin (the same text in Install-Rpa.ps1 and Uninstall-Rpa.ps1; a test compares the two) ----
# Whether the package must be code-signed, by which publisher, and whether each of its files is the one the build made
# ("Code signing" at the top of Install-Rpa.ps1 says what is checked). It runs before anything is loaded from the
# package, so it is in this file. Only functions: build\RpaBuild.ps1 takes them from here for the build, which writes
# what they read.

# Where an administrator reads about every text below (docs/install/windows.md of this repository).
function Get-RpaGuide { 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows.md' }

# The root certificate Microsoft Artifact Signing's Public Trust certificates chain to, by the SHA-256 of the
# certificate: Microsoft Identity Verification Root Certificate Authority 2020 (SHA-1 F40042E2E5F7E8EF8189FED15519AECE42C3BFA2,
# https://www.microsoft.com/pkiops/docs/repository.htm, which also gives its download address; its subordinate
# Microsoft ID Verified Code Signing PCA 2021 is the CA that https://learn.microsoft.com/azure/artifact-signing/faq
# names). A package signed through another root needs -PublisherRoot.
function Get-RpaDefaultRoot { '5367F20C7ADE0E2BCA790915056D086B720C33C1FA2A2661ACF787E3292E1270' }

# Every refusal and notice of this block, by name; {0}, {1}, ... are filled in by Format-RpaText, and {guide} and
# {again} are put in by it. docs/install/windows.md lists each in its section 11 (a test compares them).
function Get-RpaTexts {
  @{
    Again           = 'Unpack the package again from its zip, after you check the zip ({guide}#12-download-and-check-by-hand).'
    ReleaseMissing  = '{0} is missing. A package of version 0.2.0 or earlier has none: install it with the Install-Rpa.ps1 that came in its own zip. Otherwise the file was removed after the package was built. {again}'
    ReleaseBad      = '{0} does not say whether the package is code-signed in the form the build writes (version, signed, and for a signed package its publisher). {again}'
    ReleaseVersion  = '{0} is the record of version {1}, and the package''s VERSION says {2}: the two come from different builds. {again}'
    RootBad         = '-PublisherRoot is {0}, not the SHA-256 of a certificate (64 hexadecimal digits).'
    IdentityBad     = '-PublisherIdentity is {0}, not an Artifact Signing identity (an OID that starts with 1.3.6.1.4.1.311.97.).'
    IdentityNeeded  = '-Publisher names {0} under the Artifact Signing root, which every Artifact Signing account shares: give -PublisherIdentity too, as the release notes write it.'
    SelfOther       = '{0} is signed by {1}, and -Publisher names {2}. Run the installer of the release that -Publisher names, or leave -Publisher out.'
    UnsignedGiven   = '-Publisher names {0}, and release.json says this package is not code-signed. Most often the release is one that is not code-signed: run the installer without -Publisher. If its release notes say it is code-signed, release.json was changed after the build. {again}'
    UnsignedSelf    = '{0} is signed by {1}, and release.json says this package is not code-signed. Most often a script of a signed release is run on a package of another release: run the one that came in the package''s own zip. Otherwise release.json was changed after the build. {again}'
    ReleaseOther    = 'release.json says the package is signed by {0}, and {1} names {2}. Use the Get-Rpa.ps1, or the -Publisher, of the release you install. If they are that release''s, release.json was changed after the build. {again}'
    NotSigned       = '{0} is not code-signed, and every program, script and list of files of this package must carry a signature of {1}. {again}'
    OtherPublisher  = '{0} is signed by {1}, not by {2}. {again}'
    Changed         = '{0} is not what was signed (its content does not match its signature): it was changed after it was signed. {again}'
    Untrusted       = 'The signature of {0} cannot be traced to a root certificate this machine trusts ({1}). A machine without internet access needs the root certificate of the publisher in its Trusted Root Certification Authorities ({guide}#code-signing-on-a-machine-without-internet-access). Then run the installer again.'
    NoTimestamp     = '{0} is signed without a timestamp: its signature would stop being valid when the signing certificate expires (Artifact Signing''s last three days).'
    Unreadable      = '{0} could not be read ({1}). Another program, often an antivirus scanner, may hold it open: wait a moment and run the installer again.'
    Link            = '{0} is a link or junction, and a package holds none. {again}'
    ListMissing     = '{0} is missing. A package of version 0.2.0 or earlier has no lists of its files: install it with the Install-Rpa.ps1 that came in its own zip. Otherwise the list was removed after the package was built. {again}'
    ListBad         = '{0} is not a list of the package''s files in the form the build writes. {again}'
    ListVersion     = '{0} is the list of version {1}, and the package is version {2}: its files come from another release. Unpack the zip of the same release into the package folder.'
    Unlisted        = '{0} is in no list of the package''s files: it was added after the package was built. {again}'
    FolderUnlisted  = '{0} is a folder no list of the package''s files names a file in: it was added after the package was built. {again}'
    HashDiffers     = '{0} is not the file the package''s list names (its SHA-256 differs): it was changed after the package was built. {again}'
    ListedMissing   = '{0} is missing, and the package''s list names it: the package is not complete. {again}'
    Downgrade       = 'RPA {0} is installed, and this package is version {1}: installing it goes back to an older version. To do that on purpose, run the installer again with -AllowDowngrade.'
    PublisherChange = 'The installed RPA {0} is signed by {1}, and this package {2}. To install it all the same, run the installer again with -AllowPublisherChange.'
  }
}

# A text of Get-RpaTexts with its values.
function Format-RpaText([string]$Name, [object[]]$Values = @()) {
  $texts = Get-RpaTexts
  $text = $texts[$Name].Replace('{again}', $texts['Again']).Replace('{guide}', (Get-RpaGuide))
  if ($Values.Count -gt 0) { $text = $text -f $Values }
  $text
}

# The lists of the package's files: files.psd1 for the package's own files, browser\files.psd1 for the browser
# package's (paths relative to the package, with /).
function Get-RpaLists { @(@{ Name = 'files.psd1'; Browser = $false }, @{ Name = 'browser/files.psd1'; Browser = $true }) }

# Whether a file of the package (its path relative to the package, with /) belongs to the browser package: below
# browser\, or the browser's start script.
function Test-RpaBrowserPath([string]$Path) {
  $Path.StartsWith('browser/', [StringComparison]::OrdinalIgnoreCase) -or $Path -eq 'scripts/start-browser.ps1'
}

# What is below -Root: Files and Folders, each as its path relative to -Root with /, sorted (ordinal), and Links, the
# links and junctions (of files or folders), which are listed but not entered. Paths of any length.
function Get-RpaPackageFiles([string]$Root) {
  $long = ''
  if ([IO.Path]::DirectorySeparatorChar -eq '\' -and -not $Root.StartsWith('\\')) { $long = '\\?\' }
  $start = (New-Object IO.DirectoryInfo ($long + $Root)).FullName.TrimEnd([IO.Path]::DirectorySeparatorChar)
  $found = @{ Files = (New-Object Collections.Generic.List[string]); Folders = (New-Object Collections.Generic.List[string]); Links = (New-Object Collections.Generic.List[string]) }
  $pending = New-Object Collections.Generic.Stack[IO.DirectoryInfo]
  $pending.Push((New-Object IO.DirectoryInfo $start))
  while ($pending.Count -gt 0) {
    foreach ($entry in $pending.Pop().EnumerateFileSystemInfos()) {
      $relative = $entry.FullName.Substring($start.Length + 1).Replace([IO.Path]::DirectorySeparatorChar, '/')
      if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { $found.Links.Add($relative) }
      elseif ($entry.Attributes -band [IO.FileAttributes]::Directory) { $found.Folders.Add($relative); $pending.Push($entry) }
      else { $found.Files.Add($relative) }
    }
  }
  $result = @{}
  foreach ($kind in 'Files', 'Folders', 'Links') {
    $paths = [string[]]$found[$kind].ToArray()
    [Array]::Sort($paths, [StringComparer]::Ordinal)
    $result[$kind] = $paths
  }
  $result
}

# A path of the package (relative, with /) as a full path in this system's form.
function Join-RpaPath([string]$Package, [string]$Path) {
  Join-Path $Package $Path.Replace('/', [IO.Path]::DirectorySeparatorChar)
}

# The SHA-256 of a file, in lower case. Paths of any length.
function Get-RpaFileHash([string]$Path) {
  $open = $Path.Replace('/', [IO.Path]::DirectorySeparatorChar)
  if ([IO.Path]::DirectorySeparatorChar -eq '\' -and -not $open.StartsWith('\\')) { $open = '\\?\' + $open }
  $stream = [IO.File]::Open($open, 'Open', 'Read', 'Read')
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try { (($sha256.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) -join '') } finally { $sha256.Dispose(); $stream.Dispose() }
}

# The programs and scripts of the package that must carry the publisher's signature: every .exe, .dll, .ps1, .psd1 and
# .psm1 (any letter case) of -Files (paths relative to -Package, as Get-RpaPackageFiles gives them), except the
# browser's own files below browser\ and the lists of files, which are checked on their own. Full paths, sorted.
function Get-RpaCodeFiles([string]$Package, [string[]]$Files) {
  $extensions = @('.exe', '.dll', '.ps1', '.psd1', '.psm1')
  $lists = @(Get-RpaLists | ForEach-Object { $_.Name })
  $paths = [string[]]@($Files | Where-Object {
      -not $_.StartsWith('browser/', [StringComparison]::OrdinalIgnoreCase) -and $lists -notcontains $_ -and
      $extensions -contains [IO.Path]::GetExtension($_).ToLowerInvariant()
    } | ForEach-Object { Join-RpaPath $Package $_ })
  [Array]::Sort($paths, [StringComparer]::Ordinal)
  $paths
}

# A publisher: the subject of the signing certificate as Windows shows it (Subject), the SHA-256 of the root
# certificate its chain ends in (Root, upper case; Get-RpaDefaultRoot when none is given) and the Artifact Signing
# identities its certificates carry (Identities, OIDs that start with 1.3.6.1.4.1.311.97.; may be none).
function New-RpaPublisher([string]$Subject, [string]$Root, [string[]]$Identities) {
  if (-not $Root) { $Root = Get-RpaDefaultRoot }
  @{ Subject = $Subject; Root = $Root.ToUpperInvariant(); Identities = [string[]]@($Identities | Where-Object { $_ } | Sort-Object -Unique) }
}

# A publisher as the texts name it.
function Format-RpaPublisher($Publisher) {
  $identity = 'no Artifact Signing identity'
  if (@($Publisher.Identities).Count -gt 0) { $identity = 'identity ' + (@($Publisher.Identities) -join ', ') }
  '{0} ({1}; root certificate SHA-256 {2})' -f $Publisher.Subject, $identity, $Publisher.Root
}

# Whether a signer (Subject, Root, Identities, as Read-RpaSignature gives them) is -Expected: the same subject (letter
# case included), the same root, and every identity -Expected names among its own.
function Test-RpaSigner($Signer, $Expected) {
  if ([string]$Signer.Subject -cne [string]$Expected.Subject) { return $false }
  if (([string]$Signer.Root).ToUpperInvariant() -cne ([string]$Expected.Root).ToUpperInvariant()) { return $false }
  foreach ($identity in @($Expected.Identities)) { if (@($Signer.Identities) -cnotcontains $identity) { return $false } }
  $true
}

# Whether two publishers are the same: subject, root and the same identities.
function Test-RpaSamePublisher($One, $Other) {
  (Test-RpaSigner $One $Other) -and (Test-RpaSigner $Other $One)
}

# The Artifact Signing identities a certificate carries: its extended key usages that start with 1.3.6.1.4.1.311.97.,
# except 1.3.6.1.4.1.311.97.1.0, which every Public Trust certificate carries
# (https://learn.microsoft.com/azure/artifact-signing/concept-certificate-management).
function Get-RpaCertificateIdentities($Certificate) {
  $found = @()
  foreach ($extension in $Certificate.Extensions) {
    if ($extension.Oid.Value -ne '2.5.29.37') { continue }
    $usage = New-Object Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension ($extension, $extension.Critical)
    foreach ($oid in $usage.EnhancedKeyUsages) {
      if ($oid.Value.StartsWith('1.3.6.1.4.1.311.97.') -and $oid.Value -ne '1.3.6.1.4.1.311.97.1.0') { $found += $oid.Value }
    }
  }
  [string[]]@($found | Sort-Object -Unique)
}

# The SHA-256 of the root certificate a certificate's chain ends in, in upper case. -Extra are certificates the
# signature carries (its intermediates), for a machine that cannot download them.
function Get-RpaChainRoot($Certificate, $Extra) {
  $chain = New-Object Security.Cryptography.X509Certificates.X509Chain
  $chain.ChainPolicy.RevocationMode = 'NoCheck'
  if ($Extra) { $chain.ChainPolicy.ExtraStore.AddRange($Extra) }
  [void]$chain.Build($Certificate)
  $count = $chain.ChainElements.Count
  if ($count -eq 0) { return $null }
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try { (($sha256.ComputeHash($chain.ChainElements[$count - 1].Certificate.RawData) | ForEach-Object { $_.ToString('X2') }) -join '') } finally { $sha256.Dispose() }
}

# The Authenticode signature of a file, as the checks read it: Status (Get-AuthenticodeSignature's), Message, the
# signer's Subject, Root and Identities, whether it has a timestamp (Timestamped), or why the file could not be read
# (Unreadable). The one signature reader of the installer, the uninstaller and the build (Windows only).
function Read-RpaSignature([string]$Path) {
  $result = @{ Status = 'UnknownError'; Message = ''; Subject = $null; Root = $null; Identities = [string[]]@(); Timestamped = $false; Unreadable = $null }
  try { $signature = Get-AuthenticodeSignature -LiteralPath $Path -ErrorAction Stop }
  catch { $result.Unreadable = $_.Exception.Message; return $result }
  $result.Status = [string]$signature.Status
  $result.Message = [string]$signature.StatusMessage
  $result.Timestamped = $null -ne $signature.TimeStamperCertificate
  $certificate = $signature.SignerCertificate
  if ($certificate) {
    $result.Subject = $certificate.Subject
    $result.Identities = Get-RpaCertificateIdentities $certificate
    # The certificates in the signature (Windows PowerShell reads them from a signed file; else the chain is built
    # from this machine's stores and what it can download).
    $extra = New-Object Security.Cryptography.X509Certificates.X509Certificate2Collection
    try { $extra.Import($Path) } catch { }
    $result.Root = Get-RpaChainRoot $certificate $extra
  }
  $result
}

# Why a file's signature (as -Read gives it) is not one of -Expected, or nothing. -Timestamp also requires a timestamp.
function Get-RpaSignatureText([string]$File, $Signature, $Expected, [switch]$Timestamp) {
  if ($Signature.Unreadable) { return Format-RpaText 'Unreadable' @($File, $Signature.Unreadable) }
  switch ([string]$Signature.Status) {
    'Valid' { }
    'NotSigned' { return Format-RpaText 'NotSigned' @($File, (Format-RpaPublisher $Expected)) }
    'NotSupportedFileFormat' { return Format-RpaText 'NotSigned' @($File, (Format-RpaPublisher $Expected)) }
    'HashMismatch' { return Format-RpaText 'Changed' @($File) }
    default { return Format-RpaText 'Untrusted' @($File, ('{0}: {1}' -f $Signature.Status, $Signature.Message)) }
  }
  if (-not (Test-RpaSigner $Signature $Expected)) {
    return Format-RpaText 'OtherPublisher' @($File, (Format-RpaPublisher (New-RpaPublisher $Signature.Subject $Signature.Root $Signature.Identities)), (Format-RpaPublisher $Expected))
  }
  if ($Timestamp -and -not $Signature.Timestamped) { return Format-RpaText 'NoTimestamp' @($File) }
  $null
}

# Why the files -Files cannot be used, or nothing: the first whose signature (-Read gives it) is not one of -Expected.
function Get-RpaSignatureRefusal([string[]]$Files, $Expected, [scriptblock]$Read, [switch]$Timestamp) {
  foreach ($file in $Files) {
    $text = Get-RpaSignatureText $file (& $Read $file) $Expected -Timestamp:$Timestamp
    if ($text) { return $text }
  }
  $null
}

# The package's release.json, read (Release: Version, Signed, Publisher as New-RpaPublisher makes it or nothing), or why
# it cannot be used (Refusal). -Version is the package's VERSION, which it must name.
#   {"version":"0.3.0","signed":false,"publisher":null}
#   {"version":"0.3.0","signed":true,"publisher":{"subject":"CN=...","root":"<SHA-256>","identity":["1.3.6.1.4.1.311.97...."]}}
function Read-RpaRelease([string]$Package, [string]$Version) {
  $file = Join-Path $Package 'release.json'
  $result = @{ Release = $null; Refusal = $null }
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { $result.Refusal = Format-RpaText 'ReleaseMissing' @($file); return $result }
  $result.Refusal = Format-RpaText 'ReleaseBad' @($file)
  try { $release = [IO.File]::ReadAllText($file) | ConvertFrom-Json } catch { return $result }
  if (-not $release -or -not ($release.signed -is [bool]) -or -not ($release.version -is [string]) -or $release.version -cnotmatch '^\d+\.\d+\.\d+$') { return $result }
  $publisher = $null
  if ($release.signed) {
    $record = ConvertFrom-RpaPublisherRecord $release.publisher
    if (-not $record) { return $result }
    $publisher = $record
  } elseif ($null -ne $release.publisher) { return $result }
  if ($release.version -cne $Version) { $result.Refusal = Format-RpaText 'ReleaseVersion' @($file, $release.version, $Version); return $result }
  $result.Release = @{ Version = $release.version; Signed = [bool]$release.signed; Publisher = $publisher }
  $result.Refusal = $null
  $result
}

# A publisher as release.json and install.json record it ({"subject","root","identity":[...]}), read into the form
# New-RpaPublisher makes, or nothing when it is not in that form.
function ConvertFrom-RpaPublisherRecord($Record) {
  if (-not $Record -or -not ($Record.subject -is [string]) -or $Record.subject -cnotmatch '^[\x20-\x7E]+$') { return $null }
  if (-not ($Record.root -is [string]) -or $Record.root -cnotmatch '^[0-9A-F]{64}$') { return $null }
  $identities = @()
  foreach ($identity in @($Record.identity)) {
    if (-not ($identity -is [string]) -or $identity -cnotmatch '^1\.3\.6\.1\.4\.1\.311\.97(\.\d+)+$') { return $null }
    $identities += $identity
  }
  New-RpaPublisher $Record.subject $Record.root $identities
}

# A publisher as release.json and install.json record it.
function ConvertTo-RpaPublisherRecord($Publisher) {
  if (-not $Publisher) { return $null }
  [ordered]@{ subject = $Publisher.Subject; root = $Publisher.Root; identity = [string[]]@($Publisher.Identities) }
}

# The publisher -Publisher, -PublisherRoot and -PublisherIdentity name (Publisher, or nothing without -Publisher), or
# why they cannot be used (Refusal). Under the Artifact Signing root, which every Artifact Signing account shares, a
# subject names no one account (another account can have a certificate with the same subject): the identity does, so
# it is required there. A private root (-PublisherRoot of another root) may have none: its certificates carry none.
function Get-RpaGivenPublisher([string]$Subject, [string]$Root, [string[]]$Identities) {
  $result = @{ Publisher = $null; Refusal = $null }
  if ($Root -and $Root -notmatch '^[0-9A-Fa-f]{64}$') { $result.Refusal = Format-RpaText 'RootBad' @($Root); return $result }
  foreach ($identity in @($Identities | Where-Object { $_ })) {
    if ($identity -cnotmatch '^1\.3\.6\.1\.4\.1\.311\.97(\.\d+)+$') { $result.Refusal = Format-RpaText 'IdentityBad' @($identity); return $result }
  }
  if ($Subject) {
    $result.Publisher = New-RpaPublisher $Subject $Root $Identities
    if ($result.Publisher.Root -ceq (Get-RpaDefaultRoot) -and @($result.Publisher.Identities).Count -eq 0) {
      $result.Publisher = $null
      $result.Refusal = Format-RpaText 'IdentityNeeded' @($Subject)
    }
  }
  $result
}

# Which publisher the package must be signed by (Expected), or why it is refused (Refusal), or, when it is not signed
# and nothing asks for a signature, what to say (Notice). -Release is release.json as Read-RpaRelease read it, -Given
# the publisher of -Publisher (or nothing), -Script the path of the running script and -Self its signature. A publisher
# from outside the package comes first: whoever can change the package can change release.json.
function Get-RpaSignatureCheck($Release, $Given, [string]$Script, $Self) {
  $result = @{ Expected = $null; Refusal = $null; Notice = $null }
  $signer = $null
  if ($Self.Unreadable -or ($Self.Status -ne 'Valid' -and $Self.Status -ne 'NotSigned')) {
    $result.Refusal = Get-RpaSignatureText $Script $Self (New-RpaPublisher '' '' @())
    return $result
  }
  if ($Self.Status -eq 'Valid') { $signer = New-RpaPublisher $Self.Subject $Self.Root $Self.Identities }
  if ($Given -and $signer -and -not (Test-RpaSigner $signer $Given)) {
    $result.Refusal = Format-RpaText 'SelfOther' @($Script, (Format-RpaPublisher $signer), (Format-RpaPublisher $Given))
    return $result
  }
  if ($Given) { $expected = $Given; $by = '-Publisher' }
  elseif ($signer) { $expected = $signer; $by = 'the installer''s own signature' }
  elseif ($Release.Signed) { $expected = $Release.Publisher; $by = $null }
  else {
    $result.Notice = @(
      'This package is not code-signed: no signature shows who made its programs and scripts. Install it only from a zip'
      ('whose SHA-256 and build attestation were checked (Get-Rpa.ps1 checks them; {0}#2-install says how).' -f (Get-RpaGuide))
      'Its files are the ones its lists name, which shows that none was changed, added or removed since the lists were'
      'written, but not who wrote them: whoever could change a file could write the lists again.'
    )
    return $result
  }
  if (-not $Release.Signed) {
    if ($Given) { $result.Refusal = Format-RpaText 'UnsignedGiven' @((Format-RpaPublisher $Given)) }
    else { $result.Refusal = Format-RpaText 'UnsignedSelf' @($Script, (Format-RpaPublisher $signer)) }
    return $result
  }
  # Nothing from release.json completes a publisher from outside the package: release.json must name the same one.
  if ($by -and -not (Test-RpaSamePublisher $Release.Publisher $expected)) {
    $result.Refusal = Format-RpaText 'ReleaseOther' @((Format-RpaPublisher $Release.Publisher), $by, (Format-RpaPublisher $expected))
    return $result
  }
  $result.Expected = $expected
  $result
}

# A list of the package's files, read without running anything in it: Version, Files (path relative to the package,
# with /, to SHA-256), or Bad when it is not in the form the build writes (Get-ReleaseManifest, build\RpaBuild.ps1):
#   comment lines, @{, "  Version = '<version>'", "  Files = @(", "    '<sha-256>  <path>'" lines (each ' doubled),
#   "  )", "}", then comment lines (a signature block). ASCII only.
function Read-RpaList([string]$Path) {
  $result = @{ Version = $null; Files = $null; Bad = $true }
  $open = $Path
  if ([IO.Path]::DirectorySeparatorChar -eq '\' -and -not $open.StartsWith('\\')) { $open = '\\?\' + $open }
  # Latin-1 gives one character for each byte, so that anything but printable ASCII is seen.
  $text = [Text.Encoding]::GetEncoding(28591).GetString([IO.File]::ReadAllBytes($open))
  if ($text -match '[^\x09\x0A\x0D\x20-\x7E]') { return $result }
  $files = New-Object 'Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
  $state = 'before'
  foreach ($line in ($text -split "`r?`n")) {
    switch ($state) {
      'before' {
        if ($line -ceq '@{') { $state = 'version' } elseif ($line -and -not $line.StartsWith('#')) { return $result }
      }
      'version' {
        if ($line -cnotmatch "^  Version = '(\d+\.\d+\.\d+)'$") { return $result }
        $result.Version = $Matches[1]
        $state = 'files'
      }
      'files' { if ($line -cne '  Files = @(') { return $result }; $state = 'entries' }
      'entries' {
        if ($line -ceq '  )') { $state = 'close'; continue }
        if ($line -cnotmatch "^    '((?:[^']|'')*)'$") { return $result }
        $entry = $Matches[1].Replace("''", "'")
        if ($entry -cnotmatch '^([0-9a-f]{64})  ([^/\\:][^\\:]*)$') { return $result }
        $hash = $Matches[1]
        $name = $Matches[2]
        # No empty, . or .. part.
        if ($name -match '(^|/)(\.\.?)?(/|$)') { return $result }
        if ($files.ContainsKey($name)) { return $result }
        $files[$name] = $hash
      }
      'close' { if ($line -cne '}') { return $result }; $state = 'after' }
      'after' { if ($line -and -not $line.StartsWith('#')) { return $result } }
    }
  }
  if ($state -ne 'after') { return $result }
  $result.Files = $files
  $result.Bad = $false
  $result
}

# Why the files of -Package are not the ones its lists name, or nothing. The lists (Get-RpaLists): files.psd1 for the
# package's own files and, when the package holds browser files, browser\files.psd1 for those; each names version
# -Version and every file of its part but itself. With -Expected each list must carry a valid signature of that
# publisher (-Read gives a file's signature). Then every file of the package, in every folder, must be in a list with
# the SHA-256 it names, every file a list names must be there, every folder must hold a listed file, and there must be
# no link or junction.
function Get-RpaFilesRefusal([string]$Package, $Expected, [scriptblock]$Read, [string]$Version) {
  $walk = Get-RpaPackageFiles $Package
  if ($walk.Links.Count -gt 0) { return Format-RpaText 'Link' @((Join-RpaPath $Package $walk.Links[0])) }
  $lists = @(Get-RpaLists | Where-Object { -not $_.Browser })
  if (@($walk.Files + $walk.Folders | Where-Object { Test-RpaBrowserPath $_ }).Count -gt 0) { $lists = @(Get-RpaLists) }
  $listed = New-Object 'Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($list in $lists) {
    $path = Join-RpaPath $Package $list.Name
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return Format-RpaText 'ListMissing' @($path) }
    if ($Expected) {
      $text = Get-RpaSignatureText $path (& $Read $path) $Expected
      if ($text) { return $text }
    }
    try { $data = Read-RpaList $path } catch { return Format-RpaText 'Unreadable' @($path, $_.Exception.Message) }
    if ($data.Bad) { return Format-RpaText 'ListBad' @($path) }
    if ($data.Version -cne $Version) { return Format-RpaText 'ListVersion' @($path, $data.Version, $Version) }
    foreach ($name in $data.Files.Keys) {
      if ((Test-RpaBrowserPath $name) -ne $list.Browser -or $listed.ContainsKey($name) -or $name -eq $list.Name) { return Format-RpaText 'ListBad' @($path) }
      $listed[$name] = $data.Files[$name]
    }
  }
  $own = @($lists | ForEach-Object { $_.Name })
  # The folders the listed files are in, and the lists'.
  $folders = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($name in @($listed.Keys) + $own) {
    $at = $name.LastIndexOf('/')
    while ($at -gt 0) { [void]$folders.Add($name.Substring(0, $at)); $at = $name.LastIndexOf('/', $at - 1) }
  }
  foreach ($name in $walk.Files) {
    if ($own -contains $name) { continue }
    $path = Join-RpaPath $Package $name
    if (-not $listed.ContainsKey($name)) { return Format-RpaText 'Unlisted' @($path) }
    try { $hash = Get-RpaFileHash $path } catch { return Format-RpaText 'Unreadable' @($path, $_.Exception.Message) }
    if ($hash -cne $listed[$name]) { return Format-RpaText 'HashDiffers' @($path) }
    [void]$listed.Remove($name)
  }
  foreach ($name in $listed.Keys) { return Format-RpaText 'ListedMissing' @((Join-RpaPath $Package $name)) }
  foreach ($name in $walk.Folders) { if (-not $folders.Contains($name)) { return Format-RpaText 'FolderUnlisted' @((Join-RpaPath $Package $name)) } }
  $null
}

# The whole check of a package folder -Package (the copy that is then used): its release.json, which publisher it
# must be signed by (-Given, the signature of -Script that is running, release.json), the signature of every program,
# script and list, and every file against the lists. Refusal, or Expected (the publisher, or nothing for a package
# that is not code-signed), Notice (for one that is not), Version and Summary (the line to print).
function Get-RpaPackageVerdict([string]$Package, $Given, [string]$Script, [scriptblock]$Read) {
  $result = @{ Refusal = $null; Expected = $null; Notice = $null; Version = $null; Summary = $null }
  $versionFile = Join-Path $Package 'VERSION'
  $version = ''
  if (Test-Path -LiteralPath $versionFile -PathType Leaf) { $version = ([IO.File]::ReadAllText($versionFile)).Trim() }
  $result.Version = $version
  $release = Read-RpaRelease $Package $version
  if ($release.Refusal) { $result.Refusal = $release.Refusal; return $result }
  $signing = Get-RpaSignatureCheck $release.Release $Given $Script (& $Read $Script)
  if ($signing.Refusal) { $result.Refusal = $signing.Refusal; return $result }
  $walk = Get-RpaPackageFiles $Package
  $codeFiles = @(Get-RpaCodeFiles $Package $walk.Files)
  if ($signing.Expected) {
    $refusal = Get-RpaSignatureRefusal $codeFiles $signing.Expected $Read
    if ($refusal) { $result.Refusal = $refusal; return $result }
  }
  $refusal = Get-RpaFilesRefusal $Package $signing.Expected $Read $version
  if ($refusal) { $result.Refusal = $refusal; return $result }
  $result.Expected = $signing.Expected
  $result.Notice = $signing.Notice
  if ($signing.Expected) {
    $lists = 'list of files'
    if (Test-Path -LiteralPath (Join-RpaPath $Package 'browser/files.psd1')) { $lists = '2 lists of files' }
    $result.Summary = 'The {0} programs and scripts of the package and its {1} are signed by {2}, and each of its {3} files is the one a list names.' -f $codeFiles.Count, $lists, (Format-RpaPublisher $signing.Expected), $walk.Files.Count
  }
  $result
}

# A copy of the package -Package in a new folder below C:\Program Files\RPA package check that only Administrators
# and SYSTEM can change (Root, and Package, the copy), or why there is none (Refusal). The check and the install then
# read only the copy: what anyone does to -Package after this cannot change what is installed. Remove-RpaStaging
# removes it.
function New-RpaStaging([string]$Package) {
  $result = @{ Root = $null; Package = $null; Refusal = $null }
  $walk = Get-RpaPackageFiles $Package
  if ($walk.Links.Count -gt 0) { $result.Refusal = Format-RpaText 'Link' @((Join-RpaPath $Package $walk.Links[0])); return $result }
  $base = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'RPA package check'
  [void][IO.Directory]::CreateDirectory($base)
  $security = New-Object Security.AccessControl.DirectorySecurity
  $security.SetAccessRuleProtection($true, $false)
  foreach ($sid in 'S-1-5-18', 'S-1-5-32-544') {
    $security.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule ((New-Object Security.Principal.SecurityIdentifier $sid), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))
  }
  $result.Root = Join-Path $base ([guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($result.Root, $security)
  $result.Package = Join-Path $result.Root (Split-Path -Leaf $Package)
  $long = '\\?\'
  [void][IO.Directory]::CreateDirectory($long + $result.Package)
  foreach ($folder in $walk.Folders) { [void][IO.Directory]::CreateDirectory($long + (Join-RpaPath $result.Package $folder)) }
  foreach ($file in $walk.Files) {
    $target = $long + (Join-RpaPath $result.Package $file)
    try { [IO.File]::Copy($long + (Join-RpaPath $Package $file), $target, $false) }
    catch { $result.Refusal = Format-RpaText 'Unreadable' @((Join-RpaPath $Package $file), $_.Exception.GetBaseException().Message); return $result }
    [IO.File]::SetAttributes($target, [IO.FileAttributes]::Normal)
  }
  $result
}

# Removes the copy New-RpaStaging made, and C:\Program Files\RPA package check when nothing else is in it.
function Remove-RpaStaging($Staging) {
  if (-not $Staging -or -not $Staging.Root) { return }
  try { [IO.Directory]::Delete('\\?\' + $Staging.Root, $true) } catch { Write-Warning ('{0} could not be removed: {1}' -f $Staging.Root, $_.Exception.Message) }
  $base = Split-Path -Parent $Staging.Root
  try { if (@([IO.Directory]::EnumerateFileSystemEntries($base)).Count -eq 0) { [IO.Directory]::Delete($base) } } catch { }
}

# Version -One against -Other (major.minor.patch): below 0 when older, 0 when the same or either is no such version.
function Compare-RpaVersion([string]$One, [string]$Other) {
  if ($One -notmatch '^(\d+)\.(\d+)\.(\d+)$') { return 0 }
  $a = @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
  if ($Other -notmatch '^(\d+)\.(\d+)\.(\d+)$') { return 0 }
  $b = @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
  for ($i = 0; $i -lt 3; $i++) { if ($a[$i] -ne $b[$i]) { return $a[$i] - $b[$i] } }
  0
}

# Why the package (version -Version, signed by -Publisher or not signed) must not replace the install -Installed
# (install.json, read; nothing when there is no install), or nothing: an older version than the installed one, unless
# -AllowDowngrade; over an install of a code-signed package, a package that is not code-signed or is signed by another
# publisher, unless -AllowPublisherChange. An install that recorded no publisher (made before installers checked
# signatures, or of a package that is not code-signed) takes any package.
function Get-RpaStepRefusal($Installed, [string]$Version, $Publisher, [bool]$AllowDowngrade, [bool]$AllowPublisherChange) {
  if (-not $Installed) { return $null }
  $was = [string]$Installed.version
  if (-not $AllowDowngrade -and (Compare-RpaVersion $Version $was) -lt 0) { return Format-RpaText 'Downgrade' @($was, $Version) }
  $recorded = $null
  if ($Installed.PSObject.Properties['publisher']) { $recorded = ConvertFrom-RpaPublisherRecord $Installed.publisher }
  if ($recorded -and -not $AllowPublisherChange -and -not ($Publisher -and (Test-RpaSamePublisher $recorded $Publisher))) {
    $now = 'is not code-signed'
    if ($Publisher) { $now = 'is signed by ' + (Format-RpaPublisher $Publisher) }
    return Format-RpaText 'PublisherChange' @($was, (Format-RpaPublisher $recorded), $now)
  }
  $null
}
# ---- signature check: end ----
# Stops the run before it has changed anything, with why.
function Stop-RpaRefusal([string]$Refusal) {
  Write-Host $Refusal
  Write-Host 'Nothing was changed.'
  exit 1
}
$given = Get-RpaGivenPublisher $Publisher $PublisherRoot $PublisherIdentity
if ($given.Refusal) { Stop-RpaRefusal $given.Refusal }
$installDir = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'RPA Runner'
if ($package -eq $installDir) { Stop-RpaRefusal 'Run Install-Rpa.ps1 from the unpacked package, not from the install directory.' }
# The installed version and publisher, which a package must not step down from without saying so.
$installed = $null
$installFile = Join-Path $installDir 'install.json'
if (Test-Path -LiteralPath $installFile -PathType Leaf) {
  try { $installed = [IO.File]::ReadAllText($installFile) | ConvertFrom-Json } catch { $installed = $null }
}

# The package is copied into a folder only administrators can change, checked there, and imported and installed from
# there: what anyone does to the package folder after the copy changes nothing. The copy goes, whatever happens.
Write-Host 'Copying the package to a folder only administrators can change, and checking it there...'
$staging = $null
try {
  $staging = New-RpaStaging $package
  if ($staging.Refusal) { Stop-RpaRefusal $staging.Refusal }
  $verdict = Get-RpaPackageVerdict $staging.Package $given.Publisher $PSCommandPath ${function:Read-RpaSignature}
  # A refusal names the files of the package that was given, not of the copy.
  if ($verdict.Refusal) { Stop-RpaRefusal $verdict.Refusal.Replace($staging.Package, $package) }
  $refusal = Get-RpaStepRefusal $installed $verdict.Version $verdict.Expected ([bool]$AllowDowngrade) ([bool]$AllowPublisherChange)
  if ($refusal) { Stop-RpaRefusal $refusal }
  if ($verdict.Summary) { Write-Host $verdict.Summary } else { foreach ($line in $verdict.Notice) { Write-Host $line } }
  $source = $staging.Package

  Import-Module (Join-Path $source 'RpaInstall.psd1') -Force

  $parameters = @{
    User = $User; UserPassword = $UserPassword; RunnerPort = $RunnerPort; BrowserPort = $BrowserPort
    AllowFrom = $AllowFrom; AllowFromAnyAddress = [bool]$AllowFromAnyAddress; IncludePublicNetwork = [bool]$IncludePublicNetwork; Address = $Address;
    NoBrowser = [bool]$NoBrowser; WithBrowser = [bool]$WithBrowser; NoFirewall = [bool]$NoFirewall; AutoSignIn = [bool]$AutoSignIn; Unattended = [bool]$Unattended
    UnattendedGiven = $PSBoundParameters.ContainsKey('Unattended'); IdleSeconds = $IdleSeconds; IdleSecondsGiven = $PSBoundParameters.ContainsKey('IdleSeconds'); Force = [bool]$Force
    # install.json records it: a later package must be signed by the same publisher, or say so.
    Publisher = (ConvertTo-RpaPublisherRecord $verdict.Expected)
  }
  $facts = Get-RpaMachineFacts -Parameters $parameters -SourceDir $source
  # Texts name the package folder, not the copy.
  $facts.PackageDir = $package
  $plan = Get-RpaInstallPlan -Parameters $parameters -Facts $facts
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
  try { $version = ([string](Get-Content -LiteralPath (Join-Path $source 'VERSION') -TotalCount 1)).Trim() } catch { }
  $upgrade = $plan.Steps -contains 'stop running services'
  if ($upgrade) { Write-Host 'Upgrading RPA:' } else { Write-Host 'Installing RPA:' }
  try { Invoke-RpaInstallPlan -Plan $plan -Parameters $parameters -SourceDir $source }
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
} finally { Remove-RpaStaging $staging }
