# Makes a code-signed Windows package of the two zips Stage.ps1 staged, in two steps with the signing between them.
# The desktop workflow (.github/workflows/desktop.yml) runs it in its own job, where nothing but this repository's code
# and the signing tool runs: with Artifact Signing for a release, with a certificate made on the runner to test the
# path. Windows PowerShell 5.1 or PowerShell 7 on Windows, from a checkout of this repository at the commit the
# package was staged from:
#
#   .\Sign-Package.ps1 -Prepare -In <dir> -Work <dir> -PackageSha256 <sha-256> -BrowserPackageSha256 <sha-256>
#   (sign every file <Work>\files.txt names, with an RFC 3161 timestamp)
#   .\Sign-Package.ps1 -Pack -Work <dir> -Out <dir> -Publisher <subject>
#   (sign <Out>\Get-Rpa.ps1)
#
#   -Prepare  <In> holds what the desktop workflow's stage step left: rpa-windows-x64.zip, rpa-browser-windows-x64.zip,
#             their .sha256 files and Get-Rpa.ps1, and nothing else. Each zip must have the SHA-256 given (the stage
#             step's outputs) and its .sha256 file must say so; Get-Rpa.ps1 must be this checkout's, as Stage.ps1
#             writes it for those zips; and the package's release.json must say it is not signed. Then it unpacks the
#             two zips into <Work>\package and <Work>\browser-package (<Work> must not exist) and writes <Work>\files.txt:
#             the programs and scripts to sign, one path per line, relative to <Work>. They are what Install-Rpa.ps1
#             checks: every .exe, .dll, .ps1, .psd1 and .psm1 of the package, and the browser package's start script
#             (the browser's own files under browser\, Node.js and Chromium, keep their makers' signatures).
#   -Pack     Writes release.json (signed: true, -Publisher) into the unpacked package, checks with Install-Rpa.ps1's
#             own check that every file of files.txt has a valid signature of -Publisher (the subject of the signing
#             certificate as Windows shows it, printable ASCII), and writes into <Out> (which must not exist) the two
#             zips, laid out as Stage.ps1 lays them out, their .sha256 files and Get-Rpa.ps1, which names the version,
#             both SHA-256 and the publisher. It prints the SHA-256 of each zip, and writes them to $env:GITHUB_OUTPUT
#             (sha256, browser-sha256) when that is set.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][switch]$Prepare,
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][string]$In,
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][string]$PackageSha256,
  [Parameter(Mandatory = $true, ParameterSetName = 'Prepare')][string]$BrowserPackageSha256,
  [Parameter(Mandatory = $true, ParameterSetName = 'Pack')][switch]$Pack,
  [Parameter(Mandatory = $true, ParameterSetName = 'Pack')][string]$Out,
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
foreach ($text in @(Import-RpaFunctions (Join-Path $PSScriptRoot 'Stage.ps1') @('Get-ReleaseGetRpa', 'Get-ReleaseInfo', 'Get-Sha256')) +
  @(Import-RpaFunctions (Join-Path $installer 'Install-Rpa.ps1') @('Get-RpaCodeFiles', 'Read-RpaRelease', 'Get-RpaSignatureRefusal'))) {
  . ([scriptblock]::Create($text))
}
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

$packageFolder = Join-Path (Join-Path $Work 'package') $PackageName
$browserFolder = Join-Path $Work 'browser-package'
$list = Join-Path $Work 'files.txt'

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
  New-Item -ItemType Directory -Path $Work, (Join-Path $Work 'package'), $browserFolder | Out-Null
  $Work = (Resolve-Path -LiteralPath $Work).ProviderPath
  $packageFolder = Join-Path (Join-Path $Work 'package') $PackageName
  $browserFolder = Join-Path $Work 'browser-package'
  $list = Join-Path $Work 'files.txt'
  [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $In "$PackageName.zip"), (Join-Path $Work 'package'))
  [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $In "$BrowserPackageName.zip"), $browserFolder)
  $entries = @(Get-ChildItem -LiteralPath (Join-Path $Work 'package') -Force | ForEach-Object { $_.Name })
  if (($entries -join ',') -cne $PackageName) { throw ('{0}.zip holds {1} at its top, not only {0}\.' -f $PackageName, ($entries -join ', ')) }

  $version = ([IO.File]::ReadAllText((Join-Path $packageFolder 'VERSION'))).Trim()
  $release = Read-RpaRelease $packageFolder
  if ($release.Refusal) { throw $release.Refusal }
  if ($release.Release.signed -or $release.Release.version -cne $version) { throw ('{0}\release.json is not the one Stage.ps1 writes for an unsigned package of version {1}.' -f $packageFolder, $version) }
  # Get-Rpa.ps1 is written again for the signed zips, from this checkout: it must be the one the stage step wrote.
  $source = Get-Content -Raw -LiteralPath (Join-Path $installer 'Get-Rpa.ps1')
  if ([IO.File]::ReadAllText((Join-Path $In 'Get-Rpa.ps1')) -cne (Get-ReleaseGetRpa $source $version $PackageSha256 $BrowserPackageSha256)) {
    throw ('{0}\Get-Rpa.ps1 is not the one Stage.ps1 writes from this checkout for these zips: sign at the commit the package was staged from.' -f $In)
  }

  $files = @(Get-RpaCodeFiles $packageFolder) + @(Get-RpaCodeFiles $browserFolder)
  $relative = @($files | ForEach-Object { $_.Substring($Work.Length + 1) })
  [IO.File]::WriteAllText($list, (($relative -join "`r`n") + "`r`n"), [Text.Encoding]::ASCII)
  Write-Host ('{0} {1}: {2} programs and scripts to sign, listed in {3}' -f $PackageName, $version, $relative.Count, $list)
  return
}

# -Pack
if ($Publisher -cnotmatch '^[\x20-\x7E]+$') { throw '-Publisher holds a character other than printable ASCII.' }
$Work = (Resolve-Path -LiteralPath $Work).ProviderPath
$packageFolder = Join-Path (Join-Path $Work 'package') $PackageName
$browserFolder = Join-Path $Work 'browser-package'
$list = Join-Path $Work 'files.txt'
$version = ([IO.File]::ReadAllText((Join-Path $packageFolder 'VERSION'))).Trim()
$listed = @([IO.File]::ReadAllLines($list) | Where-Object { $_ } | ForEach-Object { Join-Path $Work $_ })
# The files to check are the files of the unpacked packages again, not only the list: nothing may have been added.
$files = @(Get-RpaCodeFiles $packageFolder) + @(Get-RpaCodeFiles $browserFolder)
if (($files -join "`n") -cne ($listed -join "`n")) { throw ('The programs and scripts in {0} are no longer those {1} lists.' -f $Work, $list) }
$read = {
  param($Path)
  $signature = Get-AuthenticodeSignature -LiteralPath $Path
  $subject = $null
  if ($signature.SignerCertificate) { $subject = $signature.SignerCertificate.Subject }
  @{ Status = [string]$signature.Status; Subject = $subject }
}
$refusal = Get-RpaSignatureRefusal $files $Publisher $read
if ($refusal) { throw ('The package is not signed as -Publisher says: {0}' -f $refusal) }
Write-Host ('{0} programs and scripts, each with a valid signature of {1}' -f $files.Count, $Publisher)
[IO.File]::WriteAllText((Join-Path $packageFolder 'release.json'), (Get-ReleaseInfo $version $Publisher), (New-Object Text.UTF8Encoding $false))

if (Test-Path -LiteralPath $Out) { throw ('{0} exists already: give a folder that does not.' -f $Out) }
New-Item -ItemType Directory -Path $Out | Out-Null
$Out = (Resolve-Path -LiteralPath $Out).ProviderPath
$zip = Join-Path $Out "$PackageName.zip"
$browserZip = Join-Path $Out "$BrowserPackageName.zip"
# As Stage.ps1 makes them: the package's zip holds its folder; the browser package's holds what is in its folder.
[IO.Compression.ZipFile]::CreateFromDirectory($packageFolder, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
[IO.Compression.ZipFile]::CreateFromDirectory($browserFolder, $browserZip, [IO.Compression.CompressionLevel]::Optimal, $false)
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
