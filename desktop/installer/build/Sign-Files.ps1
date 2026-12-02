# Signs files with signtool.exe (Authenticode, SHA-256, with an RFC 3161 timestamp), in batches: with Artifact Signing
# (the dlib Get-SigningTools.ps1 downloads, signed in as the Azure CLI's login, and nothing else) in the desktop release
# workflow's job sign, or with a certificate of CurrentUser\My in the desktop workflow's job signing-test. Windows
# PowerShell 5.1:
#
#   .\Sign-Files.ps1 -SignTool <path> (-List <file> -Base <dir> | -File <path>) -Dlib <path> -Endpoint <url> -Account <name> -CertificateProfile <name>
#   .\Sign-Files.ps1 -SignTool <path> (-List <file> -Base <dir> | -File <path>) -Thumbprint <SHA-1 of the certificate>
#
#   -List      a file of paths, one per line, relative to -Base (Sign-Package.ps1's files.txt and lists.txt).
#   -Timestamp the timestamp server; Artifact Signing's by default.
# It fails when signtool fails for any file. signtool's own check of each signature follows in Sign-Package.ps1.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$SignTool,
  [string]$List,
  [string]$Base,
  [string]$File,
  [string]$Dlib,
  [string]$Endpoint,
  [string]$Account,
  [string]$CertificateProfile,
  [string]$Thumbprint,
  [string]$Timestamp = 'http://timestamp.acs.microsoft.com'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'RpaBuild.ps1')

if ($List) { $files = @([IO.File]::ReadAllLines($List) | Where-Object { $_ } | ForEach-Object { Join-Path $Base $_ }) }
elseif ($File) { $files = @($File) }
else { throw 'Give -List and -Base, or -File.' }
foreach ($path in $files) { if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw ('{0} is not a file.' -f $path) } }

if ($Dlib) {
  if ($Thumbprint) { throw 'Give -Dlib or -Thumbprint, not both.' }
  $metadata = Join-Path (Split-Path -Parent $Dlib) 'rpa-metadata.json'
  [IO.File]::WriteAllText($metadata, (Get-SigningMetadata $Endpoint $Account $CertificateProfile), [Text.Encoding]::ASCII)
  $how = @('/dlib', $Dlib, '/dmdf', $metadata)
  $by = 'Artifact Signing ({0}, account {1}, profile {2})' -f $Endpoint, $Account, $CertificateProfile
} elseif ($Thumbprint -cmatch '^[0-9A-F]{40}$') {
  $how = @('/sha1', $Thumbprint, '/s', 'My')
  $by = 'the certificate {0} of CurrentUser\My' -f $Thumbprint
} else { throw 'Give -Dlib with -Endpoint, -Account and -CertificateProfile, or -Thumbprint (40 upper-case hexadecimal digits).' }

$number = 0
foreach ($batch in Get-SigningBatches $files) {
  $number++
  & $SignTool sign /fd SHA256 /tr $Timestamp /td SHA256 @how $batch
  if ($LASTEXITCODE -ne 0) { throw ('signtool failed (exit code {0}) on batch {1}: {2}' -f $LASTEXITCODE, $number, ($batch -join ', ')) }
}
Write-Host ('{0} files signed with {1}, timestamped by {2}, in {3} batches' -f $files.Count, $by, $Timestamp, $number)
