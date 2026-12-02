# The tools Sign-Files.ps1 signs with, on a Windows runner: signtool.exe of the Windows SDK the runner has (the newest,
# which must be at least the version Artifact Signing needs) and, unless -NoDlib, Microsoft's Artifact Signing dlib
# (the NuGet package Microsoft.ArtifactSigning.Client, at the version below, whose SHA-512 must be the one below before
# anything of it is unpacked). Windows PowerShell 5.1:
#
#   .\Get-SigningTools.ps1 -Out <dir> [-NoDlib]
#
# It writes signtool=<path> and dlib=<path> to $env:GITHUB_OUTPUT when that is set, and prints both. <Out> must not
# exist. The dlib needs the .NET runtime its runtimeconfig names (10 for this version) and the x64 signtool.
# Sources: https://learn.microsoft.com/azure/artifact-signing/how-to-signing-integrations (signtool 10.0.22621.755 or
# later, the package, the dlib's path bin\x64\Azure.CodeSigning.Dlib.dll) and the package's own docs\README.md.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Out,
  [switch]$NoDlib
)
$ErrorActionPreference = 'Stop'

# To move to a newer version: download https://www.nuget.org/api/v2/package/Microsoft.ArtifactSigning.Client/<version>,
# compare its SHA-512 with the packageHash of the version's NuGet catalog entry (base64), and write it here in hex.
$ClientVersion = '1.0.151'
$ClientSha512 = '06f3c0a43fc1c5bce3dae7fca81609d303e8658bc0c921dfaec20c6762643105f2ecd7536d0f351acef50349ffb4e60e216937c69298dd8559d55b47d2371985'
$MinimumSignTool = [version]'10.0.22621.755'

if (Test-Path -LiteralPath $Out) { throw ('{0} exists already: give a folder that does not.' -f $Out) }
New-Item -ItemType Directory -Path $Out | Out-Null
$Out = (Resolve-Path -LiteralPath $Out).ProviderPath

# signtool.exe of each Windows SDK under Windows Kits\10\bin\<version>\x64, the newest first.
$kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
$found = @(Get-ChildItem -LiteralPath $kits -Directory -ErrorAction SilentlyContinue | ForEach-Object { Join-Path $_.FullName 'x64\signtool.exe' } |
    Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | ForEach-Object {
      $info = (Get-Item -LiteralPath $_).VersionInfo
      @{ Path = $_; Version = (New-Object Version $info.FileMajorPart, $info.FileMinorPart, $info.FileBuildPart, $info.FilePrivatePart) }
    } | Sort-Object { $_.Version } -Descending)
if ($found.Count -eq 0) { throw ('No signtool.exe below {0}\<version>\x64: install the Windows SDK.' -f $kits) }
$signTool = $found[0]
Write-Host ('signtool.exe {0}: {1}' -f $signTool.Version, $signTool.Path)
if ($signTool.Version -lt $MinimumSignTool) { throw ('signtool.exe {0} is older than {1}, the oldest Artifact Signing works with.' -f $signTool.Version, $MinimumSignTool) }

$dlib = ''
if (-not $NoDlib) {
  $package = Join-Path $Out ('microsoft.artifactsigning.client.{0}.nupkg' -f $ClientVersion)
  $address = 'https://www.nuget.org/api/v2/package/Microsoft.ArtifactSigning.Client/{0}' -f $ClientVersion
  $ProgressPreference = 'SilentlyContinue'
  Invoke-WebRequest -UseBasicParsing -Uri $address -OutFile $package
  $sha512 = (Get-FileHash -Algorithm SHA512 -LiteralPath $package).Hash.ToLowerInvariant()
  if ($sha512 -cne $ClientSha512) { throw ('{0} has the SHA-512 {1}, not {2}, the one written in Get-SigningTools.ps1.' -f $address, $sha512, $ClientSha512) }
  Write-Host ('Microsoft.ArtifactSigning.Client {0}: SHA-512 {1}' -f $ClientVersion, $sha512)
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $client = Join-Path $Out 'client'
  [IO.Compression.ZipFile]::ExtractToDirectory($package, $client)
  $dlib = Join-Path $client 'bin\x64\Azure.CodeSigning.Dlib.dll'
  if (-not (Test-Path -LiteralPath $dlib -PathType Leaf)) { throw ('The package holds no {0}.' -f $dlib) }
  $runtime = (Get-Content -Raw -LiteralPath (Join-Path $client 'bin\x64\Azure.CodeSigning.Dlib.runtimeconfig.json') | ConvertFrom-Json).runtimeOptions.framework
  Write-Host ('Artifact Signing dlib: {0} (needs {1} {2} or later)' -f $dlib, $runtime.name, $runtime.version)
}

if ($env:GITHUB_OUTPUT) {
  "signtool=$($signTool.Path)" | Out-File -Append -Encoding ascii -LiteralPath $env:GITHUB_OUTPUT
  "dlib=$dlib" | Out-File -Append -Encoding ascii -LiteralPath $env:GITHUB_OUTPUT
}
