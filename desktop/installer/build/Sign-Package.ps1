# Makes a code-signed Windows package of the two zips Stage.ps1 staged, in three steps with the signing between them.
# The desktop release workflow (.github/workflows/desktop-release.yml, job sign) runs it with Artifact Signing, and the
# desktop workflow (.github/workflows/desktop.yml, job signing-test) with a certificate made on its runner. Windows
# PowerShell 5.1 on Windows, from a checkout of this repository at the commit the package was staged from:
#
#   .\Sign-Package.ps1 -Prepare -In <dir> -Work <dir> -PackageSha256 <sha-256> -BrowserPackageSha256 <sha-256> -Publisher <subject> [-PublisherRoot <sha-256>]
#   (sign every file <Work>\files.txt names, with an RFC 3161 timestamp)
#   .\Sign-Package.ps1 -Seal -Work <dir> -Publisher <subject> [-PublisherRoot <sha-256>]
#   (sign the two files <Work>\lists.txt names, with a timestamp)
#   .\Sign-Package.ps1 -Pack -Work <dir> -Out <dir> -Publisher <subject> [-PublisherRoot <sha-256>]
#   (sign <Out>\Get-Rpa.ps1, with a timestamp)
#
#   -Publisher      the subject of the signing certificate as Windows shows it, printable ASCII.
#   -PublisherRoot  the SHA-256 of the root certificate its chain must end in; without it, Artifact Signing's
#                   (Get-RpaDefaultRoot in Install-Rpa.ps1).
#   -Prepare  <In> holds what the desktop workflow's stage step left: rpa-windows-x64.zip, rpa-browser-windows-x64.zip,
#             their .sha256 files and Get-Rpa.ps1, and nothing else. Each zip must have the SHA-256 given (the stage
#             step's outputs) and its .sha256 file must say so; Get-Rpa.ps1 must be this checkout's, as Stage.ps1
#             writes it for those zips; the package's release.json must say it is not signed and name its VERSION;
#             and every file must be the one the package's lists name (the installer's check, the lists' version
#             included). It unpacks both zips into one folder, <Work>\package\rpa-windows-x64, as Get-Rpa.ps1 does
#             (<Work> must not exist), keeps the two lists in <Work>\prepared, and writes <Work>\files.txt: the
#             programs and scripts to sign, one path per line, relative to <Work>. They are those Install-Rpa.ps1 checks
#             the signature of: every .exe, .dll, .ps1, .psd1 and .psm1, and the browser package's start script, but
#             not the browser's own files under browser\ (Node.js keeps its maker's signature, Chromium has none) nor
#             the lists.
#   -Seal     Checks that the files of the package are those -Prepare saw, each with the SHA-256 the kept lists name,
#             except the files of files.txt, which must each carry a valid signature of -Publisher through
#             -PublisherRoot, with a timestamp and the same Artifact Signing identity (read from the signatures). Then it
#             writes release.json (signed: true, the publisher's subject, root and identity), the two lists of files
#             again, files.psd1 and browser\files.psd1 (every file of each part, the browser's included, with its
#             SHA-256, after the signing), and <Work>\lists.txt naming them.
#   -Pack     Checks the whole package as the installer does (each program, script and list signed by the publisher
#             release.json names, which must be -Publisher through -PublisherRoot, each with a timestamp; each file as
#             its list names it), and writes into <Out> (which must not exist) the two zips, laid out as Stage.ps1 lays
#             them out, their .sha256 files and Get-Rpa.ps1, which names the version, both SHA-256 and the publisher.
#             It prints the SHA-256 of each zip, and writes them to $env:GITHUB_OUTPUT (sha256, browser-sha256) when
#             that is set.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][switch]$Prepare,
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][string]$In,
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][string]$PackageSha256,
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][string]$BrowserPackageSha256,
  [Parameter(Mandatory = $true, ParameterSetName = 'Seal')][switch]$Seal,
  [Parameter(Mandatory = $true, ParameterSetName = 'Pack')][switch]$Pack,
  [Parameter(Mandatory = $true, ParameterSetName = 'Pack')][string]$Out,
  [Parameter(Mandatory = $true)][string]$Publisher,
  [string]$PublisherRoot,
  [Parameter(Mandatory = $true)][string]$Work
)
$ErrorActionPreference = 'Stop'

$PackageName = 'rpa-windows-x64'
$BrowserPackageName = 'rpa-browser-windows-x64'
$installer = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath

. (Join-Path $PSScriptRoot 'RpaBuild.ps1')
foreach ($text in Get-RpaSharedFunctions (Join-Path $installer 'Install-Rpa.ps1')) { . ([scriptblock]::Create($text)) }
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

# -Publisher and -PublisherRoot as the publisher the signatures must name, its identities still unknown; refuses what
# cannot be one.
function Get-SignPublisher([string]$Subject, [string]$Root) {
  if ($Subject -cnotmatch '^[\x20-\x7E]+$') { throw '-Publisher holds a character other than printable ASCII, or nothing.' }
  if ($Root -and $Root -notmatch '^[0-9A-Fa-f]{64}$') { throw ('-PublisherRoot is {0}, not a SHA-256.' -f $Root) }
  New-RpaPublisher $Subject $Root @()
}

# The unpacked package below -Work, and its version.
function Get-SignPackage([string]$Work) {
  $package = Join-Path (Join-Path $Work 'package') $PackageName
  @{ Package = $package; Version = ([IO.File]::ReadAllText((Join-Path $package 'VERSION'))).Trim() }
}

# The programs and scripts of the unpacked package, as full paths: those files.txt lists, and nothing else.
function Get-ListedCodeFiles([string]$Work, [string]$Package) {
  $walk = Get-RpaPackageFiles $Package
  if ($walk.Links.Count -gt 0) { throw ('{0} is a link or junction.' -f (Join-RpaPath $Package $walk.Links[0])) }
  $files = @(Get-RpaCodeFiles $Package $walk.Files)
  $listed = @([IO.File]::ReadAllLines((Join-Path $Work 'files.txt')) | Where-Object { $_ } | ForEach-Object { Join-Path $Work $_ })
  if (($files -join "`n") -cne ($listed -join "`n")) { throw ('The programs and scripts in {0} are no longer those {1} lists.' -f $Package, (Join-Path $Work 'files.txt')) }
  $files
}

function Invoke-SignPrepare([string]$In, [string]$Work, [string]$PackageSha256, [string]$BrowserPackageSha256, $Expected, [scriptblock]$Read) {
  foreach ($hash in $PackageSha256, $BrowserPackageSha256) { if ($hash -cnotmatch '^[0-9a-f]{64}$') { throw ('{0} is not a SHA-256 in lower case.' -f $hash) } }
  $In = (Resolve-Path -LiteralPath $In).ProviderPath
  $expectedFiles = @("$PackageName.zip", "$PackageName.zip.sha256", "$BrowserPackageName.zip", "$BrowserPackageName.zip.sha256", 'Get-Rpa.ps1')
  $there = @(Get-ChildItem -LiteralPath $In -Force | ForEach-Object { $_.Name } | Sort-Object)
  if (($there -join ',') -cne (@($expectedFiles | Sort-Object) -join ',')) { throw ('{0} holds {1}, not exactly {2}.' -f $In, ($there -join ', '), ($expectedFiles -join ', ')) }
  foreach ($part in @(@{ Name = $PackageName; Hash = $PackageSha256 }, @{ Name = $BrowserPackageName; Hash = $BrowserPackageSha256 })) {
    $zip = Join-Path $In ($part.Name + '.zip')
    $actual = Get-Sha256 $zip
    if ($actual -ne $part.Hash) { throw ('{0} has the SHA-256 {1}, not {2}.' -f $zip, $actual, $part.Hash) }
    if ([IO.File]::ReadAllText($zip + '.sha256') -cne ('{0}  {1}.zip' -f $part.Hash, $part.Name)) { throw ('{0}.sha256 does not name the SHA-256 {1}.' -f $zip, $part.Hash) }
  }
  if (Test-Path -LiteralPath $Work) { throw ('{0} exists already: give a folder that does not.' -f $Work) }
  New-Item -ItemType Directory -Path $Work | Out-Null
  $Work = (Resolve-Path -LiteralPath $Work).ProviderPath
  $unpacked = Join-Path $Work 'package'
  $package = Join-Path $unpacked $PackageName
  New-Item -ItemType Directory -Path $unpacked | Out-Null
  [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $In "$PackageName.zip"), $unpacked)
  $entries = @(Get-ChildItem -LiteralPath $unpacked -Force | ForEach-Object { $_.Name })
  if (($entries -join ',') -cne $PackageName) { throw ('{0}.zip holds {1} at its top, not only {0}\.' -f $PackageName, ($entries -join ', ')) }
  # The browser package goes into the package folder, as Get-Rpa.ps1 -WithBrowser puts it: one folder, as installed.
  [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $In "$BrowserPackageName.zip"), $package)

  $version = ([IO.File]::ReadAllText((Join-Path $package 'VERSION'))).Trim()
  $release = Read-RpaRelease $package $version
  if ($release.Refusal) { throw $release.Refusal }
  if ($release.Release.Signed) { throw ('{0}\release.json is not the one Stage.ps1 writes for an unsigned package of version {1}.' -f $package, $version) }
  # Get-Rpa.ps1 is written again for the signed zips, from this checkout: it must be the one the stage step wrote.
  $source = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $installer 'Get-Rpa.ps1')
  if ([IO.File]::ReadAllText((Join-Path $In 'Get-Rpa.ps1')) -cne (Get-ReleaseGetRpa $source $version $PackageSha256 $BrowserPackageSha256)) {
    throw ('{0}\Get-Rpa.ps1 is not the one Stage.ps1 writes from this checkout for these zips: sign at the commit the package was staged from.' -f $In)
  }
  $refusal = Get-RpaFilesRefusal $package $null $Read $version
  if ($refusal) { throw ('The staged package is not what its lists of files say: {0}' -f $refusal) }
  # The lists as staged: -Seal compares the package with them.
  $prepared = Join-Path $Work 'prepared'
  New-Item -ItemType Directory -Path $prepared | Out-Null
  foreach ($list in Get-RpaLists) { Copy-Item -LiteralPath (Join-RpaPath $package $list.Name) -Destination (Join-Path $prepared $list.Name.Replace('/', '-')) }

  $walk = Get-RpaPackageFiles $package
  $relative = @(Get-RpaCodeFiles $package $walk.Files | ForEach-Object { $_.Substring($Work.Length + 1) })
  [IO.File]::WriteAllText((Join-Path $Work 'files.txt'), (($relative -join "`r`n") + "`r`n"), [Text.Encoding]::ASCII)
  Write-Host ('{0} {1}: {2} programs and scripts to sign for {3}, listed in {4}' -f $PackageName, $version, $relative.Count, (Format-RpaPublisher $Expected), (Join-Path $Work 'files.txt'))
}

# Why the package below -Work is not what -Prepare saw, with only the files of files.txt changed (signed), or nothing.
function Get-SignChangeRefusal([string]$Work, [string]$Package, [string[]]$Signed) {
  $prepared = New-Object 'Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($list in Get-RpaLists) {
    $read = Read-RpaList (Join-Path (Join-Path $Work 'prepared') $list.Name.Replace('/', '-'))
    if ($read.Bad) { return ('{0} is not a list of files.' -f $list.Name) }
    foreach ($name in $read.Files.Keys) { $prepared[$name] = $read.Files[$name] }
  }
  $names = @(Get-RpaLists | ForEach-Object { $_.Name })
  $walk = Get-RpaPackageFiles $Package
  if ($walk.Links.Count -gt 0) { return ('{0} is a link or junction.' -f $walk.Links[0]) }
  $signedSet = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  foreach ($file in $Signed) { [void]$signedSet.Add($file.Substring($Package.Length + 1).Replace('\', '/')) }
  foreach ($name in $walk.Files) {
    if ($names -contains $name) { continue }
    if (-not $prepared.ContainsKey($name)) { return ('{0} was not in the package -Prepare unpacked.' -f $name) }
    if (-not $signedSet.Contains($name) -and (Get-RpaFileHash (Join-RpaPath $Package $name)) -cne $prepared[$name]) { return ('{0} was changed after -Prepare, and it is no file to sign.' -f $name) }
    [void]$prepared.Remove($name)
  }
  foreach ($name in $prepared.Keys) { return ('{0} was removed after -Prepare.' -f $name) }
  $null
}

function Invoke-SignSeal([string]$Work, $Expected, [scriptblock]$Read) {
  $Work = (Resolve-Path -LiteralPath $Work).ProviderPath
  $unpacked = Get-SignPackage $Work
  $package = $unpacked.Package
  $codeFiles = @(Get-ListedCodeFiles $Work $package)
  $refusal = Get-SignChangeRefusal $Work $package $codeFiles
  if ($refusal) { throw ('The package is not what -Prepare saw: {0}' -f $refusal) }
  # The identity is the one the first signature carries; every other must carry the same.
  $first = & $Read $codeFiles[0]
  $identities = [string[]]@($first.Identities)
  if ($first.Status -eq 'Valid' -and $identities.Count -eq 0) { throw ('{0} is signed by a certificate without an Artifact Signing identity (an extended key usage below 1.3.6.1.4.1.311.97.).' -f $codeFiles[0]) }
  $Expected = New-RpaPublisher $Expected.Subject $Expected.Root $identities
  $refusal = Get-RpaSignatureRefusal $codeFiles $Expected $Read -Timestamp
  if ($refusal) { throw ('The package is not signed as -Publisher says: {0}' -f $refusal) }
  foreach ($file in $codeFiles) {
    $signature = & $Read $file
    if (-not (Test-RpaSamePublisher (New-RpaPublisher $signature.Subject $signature.Root $signature.Identities) $Expected)) { throw ('{0} carries other Artifact Signing identities than {1}.' -f $file, $codeFiles[0]) }
  }
  Write-Host ('{0} programs and scripts, each with a valid, timestamped signature of {1}' -f $codeFiles.Count, (Format-RpaPublisher $Expected))
  [IO.File]::WriteAllText((Join-Path $package 'release.json'), (Get-ReleaseInfo $unpacked.Version $Expected), (New-Object Text.UTF8Encoding $false))
  $lists = @(Write-RpaLists $package $unpacked.Version)
  $relative = @($lists | ForEach-Object { $_.Substring($Work.Length + 1) })
  [IO.File]::WriteAllText((Join-Path $Work 'lists.txt'), (($relative -join "`r`n") + "`r`n"), [Text.Encoding]::ASCII)
  Write-Host ('release.json says signed by {0}; the lists of files to sign are named in {1}' -f (Format-RpaPublisher $Expected), (Join-Path $Work 'lists.txt'))
}

# Zips the files -Paths (relative to -Package, with /) as entries -Prefix<path>.
function New-SignZip([string]$Zip, [string]$Package, [string[]]$Paths, [string]$Prefix) {
  $archive = [IO.Compression.ZipFile]::Open($Zip, 'Create')
  try {
    foreach ($path in $Paths) {
      $source = Join-RpaPath $Package $path
      if ([IO.Path]::DirectorySeparatorChar -eq '\' -and -not $source.StartsWith('\\')) { $source = '\\?\' + $source }
      [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $source, ($Prefix + $path), [IO.Compression.CompressionLevel]::Optimal)
    }
  } finally { $archive.Dispose() }
}

function Invoke-SignPack([string]$Work, [string]$Out, $Expected, [scriptblock]$Read) {
  $Work = (Resolve-Path -LiteralPath $Work).ProviderPath
  $unpacked = Get-SignPackage $Work
  $package = $unpacked.Package
  $version = $unpacked.Version
  $release = Read-RpaRelease $package $version
  if ($release.Refusal) { throw $release.Refusal }
  if (-not $release.Release.Signed -or $release.Release.Publisher.Subject -cne $Expected.Subject -or $release.Release.Publisher.Root -cne $Expected.Root) {
    throw ('{0}\release.json does not say the package is signed by {1}: run -Seal first.' -f $package, (Format-RpaPublisher $Expected))
  }
  $Expected = $release.Release.Publisher
  $codeFiles = @(Get-ListedCodeFiles $Work $package)
  $lists = @(Get-RpaLists | ForEach-Object { Join-RpaPath $package $_.Name })
  $refusal = Get-RpaSignatureRefusal ($codeFiles + $lists) $Expected $Read -Timestamp
  if ($refusal) { throw ('The package is not signed as -Publisher says: {0}' -f $refusal) }
  $refusal = Get-RpaFilesRefusal $package $Expected $Read $version
  if ($refusal) { throw ('The package is not signed as -Publisher says: {0}' -f $refusal) }
  $all = @((Get-RpaPackageFiles $package).Files)
  Write-Host ('{0} files, each as the lists signed by {1} name it' -f $all.Count, (Format-RpaPublisher $Expected))

  if (Test-Path -LiteralPath $Out) { throw ('{0} exists already: give a folder that does not.' -f $Out) }
  New-Item -ItemType Directory -Path $Out | Out-Null
  $Out = (Resolve-Path -LiteralPath $Out).ProviderPath
  # As Stage.ps1 makes them: the package's zip holds its folder and its own files; the browser package's holds the
  # browser's files, at the top, for unpacking into the package folder.
  $zip = Join-Path $Out "$PackageName.zip"
  $browserZip = Join-Path $Out "$BrowserPackageName.zip"
  New-SignZip $zip $package @($all | Where-Object { -not (Test-RpaBrowserPath $_) }) "$PackageName/"
  New-SignZip $browserZip $package @($all | Where-Object { Test-RpaBrowserPath $_ }) ''
  $hash = Get-Sha256 $zip
  $browserHash = Get-Sha256 $browserZip
  [IO.File]::WriteAllText(($zip + '.sha256'), ('{0}  {1}.zip' -f $hash, $PackageName), [Text.Encoding]::ASCII)
  [IO.File]::WriteAllText(($browserZip + '.sha256'), ('{0}  {1}.zip' -f $browserHash, $BrowserPackageName), [Text.Encoding]::ASCII)
  $source = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $installer 'Get-Rpa.ps1')
  [IO.File]::WriteAllText((Join-Path $Out 'Get-Rpa.ps1'), (Get-ReleaseGetRpa $source $version $hash $browserHash $Expected), [Text.Encoding]::ASCII)
  Write-Host ('{0}.zip {1}, signed by {2}: SHA-256 {3}' -f $PackageName, $version, (Format-RpaPublisher $Expected), $hash)
  Write-Host ('{0}.zip {1}: SHA-256 {2}' -f $BrowserPackageName, $version, $browserHash)
  Write-Host ('Sign {0} next.' -f (Join-Path $Out 'Get-Rpa.ps1'))
  if ($env:GITHUB_OUTPUT) {
    "sha256=$hash" | Out-File -Append -Encoding ascii -LiteralPath $env:GITHUB_OUTPUT
    "browser-sha256=$browserHash" | Out-File -Append -Encoding ascii -LiteralPath $env:GITHUB_OUTPUT
  }
}

$expected = Get-SignPublisher $Publisher $PublisherRoot
$read = ${function:Read-RpaSignature}
if ($Prepare) { Invoke-SignPrepare $In $Work $PackageSha256 $BrowserPackageSha256 $expected $read }
elseif ($Seal) { Invoke-SignSeal $Work $expected $read }
else { Invoke-SignPack $Work $Out $expected $read }
