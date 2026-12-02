# Removes the RPA desktop runner and the RPA browser from this Windows machine. Run it from an administrator Windows
# PowerShell (powershell.exe, 64-bit):
#
#   & 'C:\Program Files\RPA Runner\Uninstall-Rpa.ps1' [-RemoveData]
#
# It ends both programs and removes the scheduled tasks, the firewall rules and C:\Program Files\RPA Runner. When the
# installer turned automatic sign-in on, it puts every setting -AutoSignIn changed back to what install.json recorded
# and removes the stored password; when automatic sign-in names another user by now, it leaves the sign-in values and
# the stored password alone. After an install with -Unattended it stops and removes the service RPA Supervisor (which
# signs its session out) and its event source, removes the bot user's stored password, takes the bot user out of
# Remote Desktop Users when the installer put it there, and turns Remote Desktop off again when the installer turned
# it on (and says so at its end). It removes that service and stored password by their names also when install.json
# is gone. A setting it cannot put back is printed when that happens and listed, with what it was
# before, in C:\Program Files\RPA Runner\uninstall-leftovers.json, a file only administrators can read or change;
# the install directory then stays, with that one file in it, also with -RemoveData. The next install reads the list
# and records those settings again, so that a later uninstall tries them again.
#
# It keeps the data directory, C:\ProgramData\RPA Runner (the policy, the tokens, the certificates, logs), unless
# -RemoveData is given. A later install for the same bot user takes the kept directory over when everything in it
# belongs to Administrators, to SYSTEM or to that user, and keeps the policy, the tokens and the certificates. An
# install for another user refuses what the first user left there (logs, certificates, exports), and so does an
# install for a user of the same name that was removed and created again.
#
# -RemoveData is refused while a process is running of the bot user or of any account that owns something in the
# data directory: sign that user out first (where automatic sign-in is on, run without -RemoveData first, then sign
# the bot user out and run Uninstall-Rpa.ps1 -RemoveData from the unpacked package). Every refusal comes before
# anything is removed. The uninstaller never removes a Windows user.
#
# The browser keeps a temp folder in the bot user's profile (AppData\Local\RPA Runner in the profile Windows records
# for that user), which can hold what was typed into pages. The uninstaller removes it only when no process of that
# user is running, and none whose user cannot be read. Otherwise it leaves the folder and says where it is: sign the
# bot user out and run Uninstall-Rpa.ps1 -RemoveData from the unpacked package, which removes it (while the data
# directory is there, the uninstaller still knows who the bot user was), or remove the folder. It also leaves the
# folder, and says why, when one of the profile folder, AppData, Local and RPA Runner is a link or a junction or no
# folder, is owned by or may be changed by an account other than that user, Administrators and SYSTEM, or is held
# open by another process. It holds these four folders open while it removes the tree, and removes a link or
# junction inside the tree as the link itself, without entering it. Everything that is in the folder when it is
# removed goes, whoever put it there, also a folder that another account moved into it; the same holds for the data
# directory with -RemoveData.
#
# Run from an unpacked package instead of the install directory, it first checks that package as Install-Rpa.ps1 does:
# who can change it, then, on a copy in a folder only administrators can change, its signatures (by the publisher this
# script is signed by, when it is) and its lists of files; it loads its module only from that copy.
# Exit codes: 0 removed, 1 refused or failed.
[CmdletBinding()]
param([switch]$RemoveData)
$ErrorActionPreference = 'Stop'

# A 32-bit PowerShell on 64-bit Windows is shown another Program Files and another registry.
if ([Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess) {
  Write-Host 'Run Uninstall-Rpa.ps1 from the 64-bit Windows PowerShell, not Windows PowerShell (x86).'
  exit 1
}
if ($PSVersionTable.PSEdition -eq 'Core') {
  Write-Host 'Run Uninstall-Rpa.ps1 from Windows PowerShell (powershell.exe), not PowerShell 7 (pwsh).'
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
# Run from the install directory, the uninstaller is what the installer put under Program Files. Run from anywhere
# else, it is in an unpacked package, which gets the same checks as for an install before its module is loaded: who
# can change it, then, on a copy only administrators can change, its signatures and its lists of files.
$installDir = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'RPA Runner'
$check = Test-Package $PSScriptRoot 'uninstaller' $installDir
if ($check.Refusal) { Stop-RpaRefusal $check.Refusal }
$staging = $null
try {
  $source = $check.Package
  if ($source -ne $installDir) {
    Write-Host 'Copying the package to a folder only administrators can change, and checking it there...'
    $staging = New-RpaStaging $source
    if ($staging.Refusal) { Stop-RpaRefusal $staging.Refusal }
    $verdict = Get-RpaPackageVerdict $staging.Package $null $PSCommandPath ${function:Read-RpaSignature}
    # A refusal names the files of the package that was given, not of the copy.
    if ($verdict.Refusal) { Stop-RpaRefusal $verdict.Refusal.Replace($staging.Package, $source) }
    if ($verdict.Summary) { Write-Host $verdict.Summary } else { foreach ($line in $verdict.Notice) { Write-Host $line } }
    $source = $staging.Package
  }
  Import-Module (Join-Path $source 'RpaInstall.psd1') -Force

  if (-not (Test-RpaAdministrator)) {
    Write-Host 'Run Uninstall-Rpa.ps1 from an administrator PowerShell.'
    exit 1
  }
  $plan = Get-RpaUninstallPlan -Parameters @{ RemoveData = [bool]$RemoveData } -Facts (Get-RpaUninstallFacts)
  if ($plan.Refusals.Count -gt 0) {
    foreach ($refusal in $plan.Refusals) { Write-Host $refusal }
    Write-Host 'Nothing was changed.'
    exit 1
  }

  Write-Host 'Removing RPA:'
  try { $result = Invoke-RpaUninstall -Plan $plan -RemoveData:$RemoveData }
  catch {
    Write-Host $_.Exception.Message
    # The last look at who is signed in, directly before the data directory would have gone.
    if ($_.Exception.Data['Refused']) { Write-Host 'Nothing was removed. The programs were stopped, and their tasks were started again.' }
    else {
      $installed = Join-Path (Get-RpaLayout).InstallDir 'Uninstall-Rpa.ps1'
      Write-Host 'The removal did not finish. Fix the cause and run Uninstall-Rpa.ps1 again'
      Write-Host ('(from the unpacked package when {0} is gone by now).' -f $installed)
    }
    exit 1
  }

  Write-Host ''
  foreach ($line in Get-RpaUninstallSummary $result) { Write-Host $line }
  # The exit code of a run that finished, whatever the last Windows tool it ran left in $LASTEXITCODE.
  exit 0
} finally { Remove-RpaStaging $staging }
