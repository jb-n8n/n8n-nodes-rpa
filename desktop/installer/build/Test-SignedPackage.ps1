# Checks a signed package as a machine that never saw the signing gets it: the desktop release workflow's job
# signed-check runs it on the package Artifact Signing signed, the desktop workflow's job signing-test on the one its
# test certificate signed. Windows PowerShell 5.1, as an administrator, on a machine where RPA is not installed:
#
#   .\Test-SignedPackage.ps1 -Out <dir> -PackageSha256 <sha-256> -Publisher <subject> -PublisherRoot <sha-256> -PublisherIdentity <oid>[,<oid>...]
#
# <Out> holds what Sign-Package.ps1 -Pack wrote and Get-Rpa.ps1 signed. It checks that rpa-windows-x64.zip has the
# SHA-256 given; that Get-Rpa.ps1 carries a valid, timestamped signature of the publisher (subject, root certificate
# and Artifact Signing identity) and names that publisher; that Get-Rpa.ps1 checks the zip, unpacks it and starts the
# installer, which accepts every signature and every file and runs as far as its plan (which refuses -AllowFrom
# 0.0.0.0/0, so nothing is installed); and that the installer refuses the unpacked package once its release.json says
# it is not signed, or once it holds a file no list names. After each run the folder the installer checked the package
# in is gone. It prints what it checked, and the unpacked package's folder as package=<path> to $env:GITHUB_OUTPUT.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Out,
  [Parameter(Mandatory = $true)][string]$PackageSha256,
  [Parameter(Mandatory = $true)][string]$Publisher,
  [Parameter(Mandatory = $true)][string]$PublisherRoot,
  [Parameter(Mandatory = $true)][string]$PublisherIdentity
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'RpaBuild.ps1')
foreach ($text in Get-RpaSharedFunctions) { . ([scriptblock]::Create($text)) }

function Assert([bool]$Ok, [string]$What) { if (-not $Ok) { throw "FAILED: $What" }; Write-Host "ok: $What" }
# Runs a script in a new Windows PowerShell, prints what it said, and gives its lines and exit code.
function Invoke-Rpa([string]$Script, [string[]]$Arguments) {
  $global:LASTEXITCODE = 0
  $said = @(& (Join-Path $PSHOME 'powershell.exe') -NoProfile -ExecutionPolicy Bypass -File $Script @Arguments)
  $code = $LASTEXITCODE
  $said | ForEach-Object { Write-Host "  | $_" }
  @{ Said = $said; Code = $code }
}
$checkFolder = Join-Path $env:ProgramFiles 'RPA package check'
$ranToThePlan = '-AllowFrom 0.0.0.0/0 means every address. Use -AllowFromAnyAddress for that.'
$publisher = New-RpaPublisher $Publisher $PublisherRoot ($PublisherIdentity -split ',')
$shown = Format-RpaPublisher $publisher

Assert ((Get-FileHash -Algorithm SHA256 -LiteralPath "$Out\rpa-windows-x64.zip").Hash.ToLowerInvariant() -eq $PackageSha256) 'rpa-windows-x64.zip is the zip the signing made'
$signature = Read-RpaSignature "$Out\Get-Rpa.ps1"
Assert ($signature.Status -eq 'Valid' -and (Test-RpaSamePublisher (New-RpaPublisher $signature.Subject $signature.Root $signature.Identities) $publisher)) "Get-Rpa.ps1 has a valid signature of $shown"
Assert $signature.Timestamped 'the signature of Get-Rpa.ps1 has a timestamp'
$getRpa = [IO.File]::ReadAllText("$Out\Get-Rpa.ps1")
foreach ($line in @(("`$ReleasePublisher = '{0}'" -f $Publisher.Replace("'", "''")), ("`$ReleasePublisherRoot = '{0}'" -f $publisher.Root), ("`$ReleasePublisherIdentity = '{0}'" -f ($publisher.Identities -join ',')))) {
  Assert ([regex]::Matches($getRpa, ('(?m)^{0}\r?$' -f [regex]::Escape($line))).Count -eq 1) "Get-Rpa.ps1 holds the line $line"
}

$run = Invoke-Rpa "$Out\Get-Rpa.ps1" @('-Zip', "$Out\rpa-windows-x64.zip", '-AllowFrom', '0.0.0.0/0', '-Force')
Assert ($run.Said -contains ('This release is code-signed by {0} (root certificate SHA-256 {1}; identity {2}): the installer refuses any program, script or list of files of it that this publisher did not sign.' -f $Publisher, $publisher.Root, ($publisher.Identities -join ', '))) 'Get-Rpa.ps1 names the publisher of its release'
$summary = '^The \d+ programs and scripts of the package and its list of files are signed by ' + [regex]::Escape($shown) + ', and each of its \d+ files is the one a list names\.$'
Assert (@($run.Said | Where-Object { $_ -match $summary }).Count -eq 1) 'the installer checked the signature of every program, script and list, and every file against the signed list'
Assert ($run.Code -eq 1 -and $run.Said -contains $ranToThePlan -and $run.Said -contains 'Nothing was changed.') "the installer ran as far as its plan, which refused -AllowFrom 0.0.0.0/0 (exit code $($run.Code))"
Assert (-not (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'RPA Runner'))) 'nothing was installed'
Assert (-not (Test-Path -LiteralPath $checkFolder)) "the installer removed its copy of the package ($checkFolder is gone)"

$package = @(Get-ChildItem -LiteralPath (Join-Path $env:ProgramFiles 'RPA package') -Directory | ForEach-Object { Join-Path $_.FullName 'rpa-windows-x64' })
Assert ($package.Count -eq 1) 'Get-Rpa.ps1 unpacked one package'
$package = $package[0]
$installer = Join-Path $package 'Install-Rpa.ps1'
$version = ([IO.File]::ReadAllText("$package\VERSION")).Trim()
# Whoever can change the package can write signed: false into its release.json. The installer is signed, so it still
# requires the signatures.
$releaseBytes = [IO.File]::ReadAllBytes("$package\release.json")
[IO.File]::WriteAllText("$package\release.json", ('{{"version":"{0}","signed":false,"publisher":null}}' -f $version))
$run = Invoke-Rpa $installer @('-AllowFrom', '0.0.0.0/0', '-Force')
Assert ($run.Code -eq 1 -and $run.Said -contains (Format-RpaText 'UnsignedSelf' @($installer, $shown))) 'the signed installer refuses its package once release.json says it is not signed'
[IO.File]::WriteAllBytes("$package\release.json", $releaseBytes)
# A file that is in no list: a program or script would also need a signature, but a data file needs only the list.
[IO.File]::WriteAllText("$package\runner\added.json", '{}')
$run = Invoke-Rpa $installer @('-AllowFrom', '0.0.0.0/0', '-Force')
Assert ($run.Code -eq 1 -and $run.Said -contains (Format-RpaText 'Unlisted' @("$package\runner\added.json"))) 'the installer refuses a file no signed list names, and names it in the package given'
Remove-Item -LiteralPath "$package\runner\added.json"
Assert (-not (Test-Path -LiteralPath $checkFolder)) "the installer removed its copy of the package after each refusal ($checkFolder is gone)"
if ($env:GITHUB_OUTPUT) { "package=$package" | Out-File -Append -Encoding ascii -LiteralPath $env:GITHUB_OUTPUT }
# The refusals above leave exit code 1.
exit 0
