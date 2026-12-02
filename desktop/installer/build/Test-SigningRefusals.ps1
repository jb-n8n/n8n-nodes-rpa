# The refusals of a signed package that only a run with certificates of its own can make: the desktop workflow's job
# signing-test runs it after Test-SignedPackage.ps1, with two more certificates it made, one trusted on its runner and
# one not. Windows PowerShell 5.1, as an administrator, on a machine where RPA is not installed:
#
#   .\Test-SigningRefusals.ps1 -Package <dir> -BrowserZip <zip> -SignTool <path> -Other <thumbprint> -Untrusted <thumbprint>
#
# -Package is the package Get-Rpa.ps1 unpacked (Test-SignedPackage.ps1's output package), signed by one publisher;
# each case works on a copy of it in a folder only administrators can change. The installer must refuse, before its
# plan and naming the file: a program signed by another publisher; a program with no signature; a program signed with a
# certificate this machine does not trust; -Publisher or -PublisherRoot that differ from the publisher of the
# installer; -Publisher under the Artifact Signing root without -PublisherIdentity. With the browser package unpacked
# into the copy, it must accept the package (both lists signed), then refuse a browser file that was changed and a
# browser list signed by another publisher. After each run the folder the installer checked the package in is gone.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Package,
  [Parameter(Mandatory = $true)][string]$BrowserZip,
  [Parameter(Mandatory = $true)][string]$SignTool,
  [Parameter(Mandatory = $true)][string]$Other,
  [Parameter(Mandatory = $true)][string]$Untrusted
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'RpaBuild.ps1')
foreach ($text in Get-RpaSharedFunctions) { . ([scriptblock]::Create($text)) }
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Assert([bool]$Ok, [string]$What) { if (-not $Ok) { throw "FAILED: $What" }; Write-Host "ok: $What" }
$checkFolder = Join-Path $env:ProgramFiles 'RPA package check'
$ranToThePlan = '-AllowFrom 0.0.0.0/0 means every address. Use -AllowFromAnyAddress for that.'
# Runs the installer of -Copy and gives its lines and exit code; its copy of the package must be gone after it.
function Invoke-Installer([string]$Copy, [string[]]$More = @()) {
  $global:LASTEXITCODE = 0
  $said = @(& (Join-Path $PSHOME 'powershell.exe') -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Copy 'Install-Rpa.ps1') -AllowFrom 0.0.0.0/0 -Force @More)
  $code = $LASTEXITCODE
  $said | ForEach-Object { Write-Host "  | $_" }
  Assert (-not (Test-Path -LiteralPath $checkFolder)) "the installer removed its copy of the package ($checkFolder is gone)"
  @{ Said = $said; Code = $code }
}
# A refusal: exit code 1, the text given, and nothing of the plan.
function Assert-Refused($Run, [string]$Text, [string]$What) {
  Assert ($Run.Code -eq 1 -and $Run.Said -contains $Text -and $Run.Said -notcontains $ranToThePlan) $What
}
function Set-Signature([string]$File, [string]$Thumbprint) {
  & $SignTool sign /fd SHA256 /sha1 $Thumbprint /s My $File | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "signtool could not sign $File" }
}
# The publisher of a file's signature, as the texts name it.
function Get-Shown([string]$File) {
  $signature = Read-RpaSignature $File
  Format-RpaPublisher (New-RpaPublisher $signature.Subject $signature.Root $signature.Identities)
}

$area = 'C:\rpa-sign\cases'
New-Item -ItemType Directory -Force -Path $area | Out-Null
& "$env:SystemRoot\System32\icacls.exe" $area /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE) { throw 'icacls failed' }
$number = 0
function New-Copy {
  $script:number++
  $copy = Join-Path (Join-Path $area $script:number) 'rpa-windows-x64'
  New-Item -ItemType Directory -Path (Split-Path -Parent $copy) | Out-Null
  Copy-Item -LiteralPath $Package -Destination $copy -Recurse
  $copy
}
$publisher = Get-Shown (Join-Path $Package 'Install-Rpa.ps1')

$copy = New-Copy
$file = Join-Path $copy 'RpaInstall.Plan.ps1'
Set-Signature $file $Other
Assert-Refused (Invoke-Installer $copy) (Format-RpaText 'OtherPublisher' @($file, (Get-Shown $file), $publisher)) 'a script signed by another publisher is refused, with both publishers named'

$copy = New-Copy
$file = Join-Path $copy 'RpaInstall.Plan.ps1'
$text = [IO.File]::ReadAllText($file)
[IO.File]::WriteAllText($file, $text.Substring(0, $text.IndexOf('# SIG # Begin signature block')), [Text.Encoding]::ASCII)
Assert-Refused (Invoke-Installer $copy) (Format-RpaText 'NotSigned' @($file, $publisher)) 'a script without a signature is refused'

$copy = New-Copy
$file = Join-Path $copy 'RpaInstall.Plan.ps1'
Set-Signature $file $Untrusted
$run = Invoke-Installer $copy
$untrusted = (Format-RpaText 'Untrusted' @($file, 'STATUS')).Split('(')[0]
Assert ($run.Code -eq 1 -and @($run.Said | Where-Object { $_.StartsWith($untrusted) }).Count -eq 1) 'a script signed with a certificate this machine does not trust is refused, and the text says how to trust a root'

$copy = New-Copy
$someone = New-RpaPublisher 'CN=Someone Else' '' @('1.3.6.1.4.1.311.97.990002.99')
Assert-Refused (Invoke-Installer $copy @('-Publisher', 'CN=Someone Else', '-PublisherIdentity', '1.3.6.1.4.1.311.97.990002.99')) (Format-RpaText 'SelfOther' @((Join-Path $copy 'Install-Rpa.ps1'), $publisher, (Format-RpaPublisher $someone))) '-Publisher that names another publisher than the installer''s is refused'
# Under the Artifact Signing root, which every account shares, -Publisher without -PublisherIdentity names no one account.
Assert-Refused (Invoke-Installer $copy @('-Publisher', 'CN=Someone Else')) (Format-RpaText 'IdentityNeeded' @('CN=Someone Else')) '-Publisher under the Artifact Signing root without -PublisherIdentity is refused'
$signature = Read-RpaSignature (Join-Path $copy 'Install-Rpa.ps1')
$otherRoot = New-RpaPublisher $signature.Subject ('ab' * 32) @()
Assert-Refused (Invoke-Installer $copy @('-Publisher', $signature.Subject, '-PublisherRoot', ('ab' * 32))) (Format-RpaText 'SelfOther' @((Join-Path $copy 'Install-Rpa.ps1'), $publisher, (Format-RpaPublisher $otherRoot))) '-PublisherRoot that names another root than the installer''s is refused'

# The browser package unpacked into the package folder, as the guide says.
$copy = New-Copy
[IO.Compression.ZipFile]::ExtractToDirectory($BrowserZip, $copy)
$run = Invoke-Installer $copy @('-WithBrowser')
$summary = '^The \d+ programs and scripts of the package and its 2 lists of files are signed by ' + [regex]::Escape($publisher) + ', and each of its \d+ files is the one a list names\.$'
Assert ($run.Code -eq 1 -and @($run.Said | Where-Object { $_ -match $summary }).Count -eq 1 -and $run.Said -contains $ranToThePlan) 'with the browser package unpacked into it, the package and both its lists are accepted'
$file = @(Get-ChildItem -LiteralPath (Join-Path $copy 'browser') -Recurse -File | Where-Object { $_.Name -ne 'files.psd1' } | Select-Object -First 1)[0].FullName
$bytes = [IO.File]::ReadAllBytes($file)
[IO.File]::WriteAllText($file, 'changed')
Assert-Refused (Invoke-Installer $copy @('-WithBrowser')) (Format-RpaText 'HashDiffers' @($file)) 'a changed browser file is refused'
[IO.File]::WriteAllBytes($file, $bytes)
$list = Join-Path $copy 'browser\files.psd1'
Set-Signature $list $Other
Assert-Refused (Invoke-Installer $copy @('-WithBrowser')) (Format-RpaText 'OtherPublisher' @($list, (Get-Shown $list), $publisher)) 'a browser list signed by another publisher is refused'
& cmd.exe /d /c ('rd /s /q "{0}"' -f $area) | Out-Null
exit 0
