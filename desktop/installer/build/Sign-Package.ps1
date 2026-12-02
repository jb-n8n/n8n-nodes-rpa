# Makes a code-signed Windows package of the two zips Stage.ps1 staged, in three steps with the signing between them.
# The desktop workflow (.github/workflows/desktop.yml) runs it in its own job, where nothing but this repository's code
# and the signing tool runs: with Artifact Signing for a release, with a certificate made on the runner to test the
# path. Windows PowerShell 5.1 or PowerShell 7 on Windows, from a checkout of this repository at the commit the
# package was staged from:
#
#   .\Sign-Package.ps1 -Prepare -In <dir> -Work <dir> -PackageSha256 <sha-256> -BrowserPackageSha256 <sha-256>
#   (sign every file <Work>\files.txt names, with an RFC 3161 timestamp)
#   .\Sign-Package.ps1 -Seal -Work <dir> -Publisher <subject>
#   (sign the two files <Work>\lists.txt names)
#   .\Sign-Package.ps1 -Pack -Work <dir> -Out <dir> -Publisher <subject>
#   (sign <Out>\Get-Rpa.ps1)
#
#   -Prepare  <In> holds what the desktop workflow's stage step left: rpa-windows-x64.zip, rpa-browser-windows-x64.zip,
#             their .sha256 files and Get-Rpa.ps1, and nothing else. Each zip must have the SHA-256 given (the stage
#             step's outputs) and its .sha256 file must say so; Get-Rpa.ps1 must be this checkout's, as Stage.ps1
#             writes it for those zips; the package's release.json must say it is not signed; and every file must be
#             the one the package's lists name (the installer's check). It unpacks both zips into one folder,
#             <Work>\package\rpa-windows-x64, as Get-Rpa.ps1 does (<Work> must not exist), and writes <Work>\files.txt:
#             the programs and scripts to sign, one path per line, relative to <Work>. They are those Install-Rpa.ps1
#             checks the signature of: every .exe, .dll, .ps1, .psd1 and .psm1, and the browser package's start script,
#             but not the browser's own files under browser\ (Node.js and Chromium keep their makers' signatures) nor
#             the lists.
#   -Seal     Checks that the files of files.txt, and only those, have a valid signature of -Publisher (the subject of
#             the signing certificate as Windows shows it, printable ASCII), writes release.json (signed: true,
#             -Publisher), then the two lists of files again, files.psd1 and browser\files.psd1 (every file of each
#             part, the browser's included, with its SHA-256, after the signing), and <Work>\lists.txt naming them.
#   -Pack     Checks the signatures of files.txt again and the whole package with the installer's own check (each list
#             signed by -Publisher, each file as its list names it), and writes into <Out> (which must not exist) the
#             two zips, laid out as Stage.ps1 lays them out, their .sha256 files and Get-Rpa.ps1, which names the
#             version, both SHA-256 and the publisher. It prints the SHA-256 of each zip, and writes them to
#             $env:GITHUB_OUTPUT (sha256, browser-sha256) when that is set.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][switch]$Prepare,
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][string]$In,
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][string]$PackageSha256,
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][string]$BrowserPackageSha256,
  [Parameter(Mandatory = $true, ParameterSetName = 'Seal')][switch]$Seal,
  [Parameter(Mandatory = $true, ParameterSetName = 'Pack')][switch]$Pack,
  [Parameter(Mandatory = $true, ParameterSetName = 'Pack')][string]$Out,
  [Parameter(Mandatory = $true, ParameterSetName = 'Seal')]
  [Parameter(Mandatory = $true, ParameterSetName = 'Pack')][string]$Publisher,
  [Parameter(Mandatory = $true)][string]$Work
)
$ErrorActionPreference = 'Stop'

$PackageName = 'rpa-windows-x64'
$BrowserPackageName = 'rpa-browser-windows-x64'
$installer = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath

# The functions this script shares with Stage.ps1 and Install-Rpa.ps1, taken from those files (both run code at their
# top level, so they are not dot-sourced whole).
function Import-RpaFunctions([string]$Path, [string[]]$Names) {
  $ast = [Management.Automation.Language.Parser]::ParseFile($Path, [ref]$null, [ref]$null)
  foreach ($name in $Names) {
    $function = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false))
    if ($function.Count -ne 1) { throw ('{0} defines no function {1}.' -f $Path, $name) }
    $function[0].Extent.Text
  }
}
foreach ($text in @(Import-RpaFunctions (Join-Path $PSScriptRoot 'Stage.ps1') @('Get-ReleaseGetRpa', 'Get-ReleaseInfo', 'Get-ReleaseManifest', 'Get-Sha256')) +
  @(Import-RpaFunctions (Join-Path $installer 'Install-Rpa.ps1') @('Get-RpaCodeFiles', 'Read-RpaRelease', 'Get-RpaSignatureRefusal', 'Test-RpaBrowserPath', 'Get-RpaPackageFiles', 'Get-RpaFileHash', 'Get-RpaFilesRefusal'))) {
  . ([scriptblock]::Create($text))
}
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

$read = {
  param($Path)
  $signature = Get-AuthenticodeSignature -LiteralPath $Path
  $subject = $null
  if ($signature.SignerCertificate) { $subject = $signature.SignerCertificate.Subject }
  @{ Status = [string]$signature.Status; Subject = $subject }
}

# The programs and scripts of the unpacked package, as full paths: those files.txt must list, and nothing else.
function Get-ListedCodeFiles([string]$Work, [string]$Package) {
  $files = @(Get-RpaCodeFiles $Package)
  $listed = @([IO.File]::ReadAllLines((Join-Path $Work 'files.txt')) | Where-Object { $_ } | ForEach-Object { Join-Path $Work $_ })
  if (($files -join "`n") -cne ($listed -join "`n")) { throw ('The programs and scripts in {0} are no longer those {1} lists.' -f $Package, (Join-Path $Work 'files.txt')) }
  $files
}

if ($Prepare) {
  foreach ($hash in $PackageSha256, $BrowserPackageSha256) { if ($hash -cnotmatch '^[0-9a-f]{64}$') { throw ('{0} is not a SHA-256 in lower case.' -f $hash) } }
  $In = (Resolve-Path -LiteralPath $In).ProviderPath
  $expected = @("$PackageName.zip", "$PackageName.zip.sha256", "$BrowserPackageName.zip", "$BrowserPackageName.zip.sha256", 'Get-Rpa.ps1')
  $there = @(Get-ChildItem -LiteralPath $In -Force | ForEach-Object { $_.Name } | Sort-Object)
  if (($there -join ',') -cne (@($expected | Sort-Object) -join ',')) { throw ('{0} holds {1}, not exactly {2}.' -f $In, ($there -join ', '), ($expected -join ', ')) }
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
  $release = Read-RpaRelease $package
  if ($release.Refusal) { throw $release.Refusal }
  if ($release.Release.signed -or $release.Release.version -cne $version) { throw ('{0}\release.json is not the one Stage.ps1 writes for an unsigned package of version {1}.' -f $package, $version) }
  # Get-Rpa.ps1 is written again for the signed zips, from this checkout: it must be the one the stage step wrote.
  $source = Get-Content -Raw -LiteralPath (Join-Path $installer 'Get-Rpa.ps1')
  if ([IO.File]::ReadAllText((Join-Path $In 'Get-Rpa.ps1')) -cne (Get-ReleaseGetRpa $source $version $PackageSha256 $BrowserPackageSha256)) {
    throw ('{0}\Get-Rpa.ps1 is not the one Stage.ps1 writes from this checkout for these zips: sign at the commit the package was staged from.' -f $In)
  }
  $refusal = Get-RpaFilesRefusal $package '' $read
  if ($refusal) { throw ('The staged package is not what its lists of files say: {0}' -f $refusal) }

  $relative = @(Get-RpaCodeFiles $package | ForEach-Object { $_.Substring($Work.Length + 1) })
  [IO.File]::WriteAllText((Join-Path $Work 'files.txt'), (($relative -join "`r`n") + "`r`n"), [Text.Encoding]::ASCII)
  Write-Host ('{0} {1}: {2} programs and scripts to sign, listed in {3}' -f $PackageName, $version, $relative.Count, (Join-Path $Work 'files.txt'))
  return
}

if ($Publisher -cnotmatch '^[\x20-\x7E]+$') { throw '-Publisher holds a character other than printable ASCII.' }
$Work = (Resolve-Path -LiteralPath $Work).ProviderPath
$package = Join-Path (Join-Path $Work 'package') $PackageName
$version = ([IO.File]::ReadAllText((Join-Path $package 'VERSION'))).Trim()
$codeFiles = @(Get-ListedCodeFiles $Work $package)
$refusal = Get-RpaSignatureRefusal $codeFiles $Publisher $read
if ($refusal) { throw ('The package is not signed as -Publisher says: {0}' -f $refusal) }
Write-Host ('{0} programs and scripts, each with a valid signature of {1}' -f $codeFiles.Count, $Publisher)

if ($Seal) {
  [IO.File]::WriteAllText((Join-Path $package 'release.json'), (Get-ReleaseInfo $version $Publisher), (New-Object Text.UTF8Encoding $false))
  $lists = @('files.psd1', 'browser\files.psd1')
  [IO.File]::WriteAllText((Join-Path $package $lists[0]), (Get-ReleaseManifest $package $version { param($Path) -not (Test-RpaBrowserPath $Path) -and $Path -ne 'files.psd1' }), [Text.Encoding]::ASCII)
  [IO.File]::WriteAllText((Join-Path $package $lists[1]), (Get-ReleaseManifest $package $version { param($Path) (Test-RpaBrowserPath $Path) -and $Path -ne 'browser/files.psd1' }), [Text.Encoding]::ASCII)
  $relative = @($lists | ForEach-Object { (Join-Path $package $_).Substring($Work.Length + 1) })
  [IO.File]::WriteAllText((Join-Path $Work 'lists.txt'), (($relative -join "`r`n") + "`r`n"), [Text.Encoding]::ASCII)
  Write-Host ('release.json says signed by {0}; the lists of files to sign are named in {1}' -f $Publisher, (Join-Path $Work 'lists.txt'))
  return
}

# -Pack
$refusal = Get-RpaFilesRefusal $package $Publisher $read
if ($refusal) { throw ('The package is not signed as -Publisher says: {0}' -f $refusal) }
$release = Read-RpaRelease $package
if ($release.Refusal -or -not $release.Release.signed -or $release.Release.publisher -cne $Publisher) { throw ('{0}\release.json does not say the package is signed by {1}: run -Seal first.' -f $package, $Publisher) }
$all = @(Get-RpaPackageFiles $package)
Write-Host ('{0} files, each as the lists signed by {1} name it' -f $all.Count, $Publisher)

if (Test-Path -LiteralPath $Out) { throw ('{0} exists already: give a folder that does not.' -f $Out) }
New-Item -ItemType Directory -Path $Out | Out-Null
$Out = (Resolve-Path -LiteralPath $Out).ProviderPath
# As Stage.ps1 makes them: the package's zip holds its folder and its own files; the browser package's holds the
# browser's files, at the top, for unpacking into the package folder.
function New-RpaPartZip([string]$Zip, [string[]]$Paths, [string]$Prefix) {
  $archive = [IO.Compression.ZipFile]::Open($Zip, 'Create')
  try {
    foreach ($path in $Paths) {
      $source = (Join-Path $package $path.Replace('/', '\'))
      if (-not $source.StartsWith('\\')) { $source = '\\?\' + $source }
      [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $source, ($Prefix + $path), [IO.Compression.CompressionLevel]::Optimal)
    }
  } finally { $archive.Dispose() }
}
$zip = Join-Path $Out "$PackageName.zip"
$browserZip = Join-Path $Out "$BrowserPackageName.zip"
New-RpaPartZip $zip @($all | Where-Object { -not (Test-RpaBrowserPath $_) }) "$PackageName/"
New-RpaPartZip $browserZip @($all | Where-Object { Test-RpaBrowserPath $_ }) ''
$hash = Get-Sha256 $zip
$browserHash = Get-Sha256 $browserZip
[IO.File]::WriteAllText(($zip + '.sha256'), ('{0}  {1}.zip' -f $hash, $PackageName), [Text.Encoding]::ASCII)
[IO.File]::WriteAllText(($browserZip + '.sha256'), ('{0}  {1}.zip' -f $browserHash, $BrowserPackageName), [Text.Encoding]::ASCII)
[IO.File]::WriteAllText((Join-Path $Out 'Get-Rpa.ps1'), (Get-ReleaseGetRpa (Get-Content -Raw -LiteralPath (Join-Path $installer 'Get-Rpa.ps1')) $version $hash $browserHash $Publisher), [Text.Encoding]::ASCII)
Write-Host ('{0}.zip {1}, signed by {2}: SHA-256 {3}' -f $PackageName, $version, $Publisher, $hash)
Write-Host ('{0}.zip {1}: SHA-256 {2}' -f $BrowserPackageName, $version, $browserHash)
Write-Host ('Sign {0} next.' -f (Join-Path $Out 'Get-Rpa.ps1'))
if ($env:GITHUB_OUTPUT) {
  "sha256=$hash" | Out-File -Append -Encoding ascii -LiteralPath $env:GITHUB_OUTPUT
  "browser-sha256=$browserHash" | Out-File -Append -Encoding ascii -LiteralPath $env:GITHUB_OUTPUT
}
