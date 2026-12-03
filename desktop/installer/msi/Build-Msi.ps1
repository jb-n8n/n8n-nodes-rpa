# Builds rpa-windows-x64.msi from a staged package folder (the rpa-windows-x64 folder that build\Stage.ps1 makes) with
# WiX v5. The desktop workflow (.github/workflows/desktop.yml) runs it on Windows after the package is staged; it needs
# the .NET SDK of desktop\global.json and the network for the NuGet packages (WiX and its custom action tools, pinned
# by version and, in the lock files beside the two projects, by content hash).
#
#   .\Build-Msi.ps1 -Package <staged rpa-windows-x64 folder> -Out <file.msi> [-Version <version>] [-MsiVersion <x.y.z>]
#
#   -Version     the release version the product name carries (default: the package's VERSION file)
#   -MsiVersion  the numeric version Windows Installer compares (default: ConvertTo-RpaMsiVersion of -Version). Only
#                the desktop workflow gives it, to build a second, newer MSI of the same package for its upgrade test.
#
# The MSI copies the package to C:\Program Files\RPA package\msi and runs Install-Rpa.ps1 -FromMsi from there; see
# msi\Rpa.wxs. Dot-sourced (. .\Build-Msi.ps1) it only defines ConvertTo-RpaMsiVersion, for the tests.
[CmdletBinding()]
param(
  [string]$Package,
  [string]$Out,
  [string]$Version,
  [string]$MsiVersion
)

# The numeric version of an MSI (major.minor.build, at most 255.255.65535) for a release version. A release X.Y.Z is
# X.Y.Z. A pre-release X.Y.0-beta.N comes before X.Y.0 and after every X.(Y-1).Z, so it is X.(Y-1).(9000+N):
# 0.3.0-beta.1 is 0.2.9001, 0.3.0-beta.12 is 0.2.9012, and 0.3.0 itself is 0.3.0. (X.0.0-beta.N is
# (X-1).255.(9000+N).) So the version rises with each build a fleet gets, as MajorUpgrade needs, and a release keeps
# its patch number below 9000. Any other form is refused.
function ConvertTo-RpaMsiVersion([string]$Version) {
  if ($Version -cmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') {
    $major = [int]$Matches[1]; $minor = [int]$Matches[2]; $patch = [int]$Matches[3]
    if ($major -gt 255 -or $minor -gt 255 -or $patch -ge 9000) { throw ('{0} is outside what an MSI version can carry (at most 255.255.8999 for a release).' -f $Version) }
    return '{0}.{1}.{2}' -f $major, $minor, $patch
  }
  if ($Version -cmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.0-beta\.([1-9][0-9]{0,2})$') {
    $major = [int]$Matches[1]; $minor = [int]$Matches[2]; $beta = [int]$Matches[3]
    if ($major -gt 255 -or $minor -gt 255) { throw ('{0} is outside what an MSI version can carry.' -f $Version) }
    if ($minor -gt 0) { return '{0}.{1}.{2}' -f $major, ($minor - 1), (9000 + $beta) }
    if ($major -gt 0) { return '{0}.255.{1}' -f ($major - 1), (9000 + $beta) }
  }
  throw ('{0} is not a version the MSI takes: X.Y.Z, or X.Y.0-beta.N with N from 1 to 999.' -f $Version)
}

# Dot-sourced: the function only.
if ($MyInvocation.InvocationName -eq '.') { return }

$ErrorActionPreference = 'Stop'
if (-not $Package -or -not $Out) { throw 'Give -Package <staged rpa-windows-x64 folder> and -Out <file.msi>.' }
$Package = (Resolve-Path -LiteralPath $Package).Path.TrimEnd('\')
foreach ($name in 'Install-Rpa.ps1', 'Uninstall-Rpa.ps1', 'RpaInstall.psd1', 'VERSION') {
  if (-not (Test-Path -LiteralPath (Join-Path $Package $name))) { throw ('{0} is not a staged package: it has no {1}.' -f $Package, $name) }
}
# The MSI runs the installer in the package; a browser in it would be installed by nobody.
if (Test-Path -LiteralPath (Join-Path $Package 'browser')) { throw ('{0} holds the browser files; build the MSI from the package without them.' -f $Package) }
$packageVersion = ([string](Get-Content -LiteralPath (Join-Path $Package 'VERSION') -TotalCount 1)).Trim()
if (-not $Version) { $Version = $packageVersion }
if (-not $MsiVersion) { $MsiVersion = ConvertTo-RpaMsiVersion $Version }
elseif ($MsiVersion -notmatch '^\d{1,3}\.\d{1,3}\.\d{1,5}$') { throw ('-MsiVersion {0} is not major.minor.build.' -f $MsiVersion) }
# The path goes into the WiX source as a preprocessor variable, whose list is separated by ;.
if ($Package.Contains(';')) { throw ('{0}: a package path with ; in it cannot be built.' -f $Package) }

$here = $PSScriptRoot
$work = Join-Path ([IO.Path]::GetTempPath()) ('rpa-msi-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $work | Out-Null
try {
  Write-Host ('Building the MSI of RPA Runner {0} (MSI version {1}) from {2}' -f $Version, $MsiVersion, $Package)
  $actions = Join-Path $work 'actions'
  & dotnet build (Join-Path $here 'actions\RpaMsiActions.csproj') -c Release -o $actions
  if ($LASTEXITCODE) { throw ('dotnet build of the custom action failed (exit code {0}).' -f $LASTEXITCODE) }
  $dll = Join-Path $actions 'RpaMsiActions.CA.dll'
  if (-not (Test-Path -LiteralPath $dll)) { throw ('The custom action build made no {0}.' -f $dll) }

  $msiOut = Join-Path $work 'msi'
  & dotnet build (Join-Path $here 'Rpa.wixproj') -c Release -o $msiOut "-p:RpaPackageDir=$Package" "-p:RpaVersion=$Version" "-p:RpaMsiVersion=$MsiVersion" "-p:RpaActionsDll=$dll"
  if ($LASTEXITCODE) { throw ('dotnet build of the MSI failed (exit code {0}).' -f $LASTEXITCODE) }
  $built = Join-Path $msiOut 'rpa-windows-x64.msi'
  if (-not (Test-Path -LiteralPath $built)) { throw ('The MSI build made no {0}.' -f $built) }
  $target = [IO.Path]::GetFullPath($Out)
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
  Copy-Item -LiteralPath $built -Destination $target -Force
  Write-Host ('{0}: {1:N1} MB' -f $target, ((Get-Item -LiteralPath $target).Length / 1MB))
} finally {
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
