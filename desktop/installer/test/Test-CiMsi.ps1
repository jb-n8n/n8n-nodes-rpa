# Checks a built rpa-windows-x64.msi against what it was built from, with Windows Installer's own reader, read-only:
# - ProductVersion is ConvertTo-RpaMsiVersion of the <Version> in desktop/Directory.Build.props (msi/RpaMsi.Version.ps1);
# - ProductName is "RPA Runner <version>", and the UpgradeCode is the one every RPA MSI keeps (msi/Rpa.wxs);
# - the files it installs under its package folder (the Directory RpaPackageDir) are the files of rpa-windows-x64/ in
#   -Zip, by path and size, and its only other file is the licence of the WiX code in its custom action, under
#   RpaMsiLicenses, for the WixToolset.Dtf.CustomAction version of msi/actions/packages.lock.json.
# The desktop workflow's windows job runs it right after it builds the MSI. The release workflow publishes that MSI by
# its SHA-256 and does not read it again. Throws at the first difference.
#   .\Test-CiMsi.ps1 -Msi <rpa-windows-x64.msi> -Zip <rpa-windows-x64.zip>
param(
  [Parameter(Mandatory)][string]$Msi,
  [Parameter(Mandatory)][string]$Zip
)
$ErrorActionPreference = 'Stop'
$desktop = Join-Path $PSScriptRoot '..\..'
. (Join-Path $desktop 'installer\msi\RpaMsi.Version.ps1')
$upgradeCode = '{5A0A1DC9-5EC5-4D19-88D1-2286361522A2}'

$versions = @([regex]::Matches([IO.File]::ReadAllText((Join-Path $desktop 'Directory.Build.props')), '<Version>([^<]*)</Version>'))
if ($versions.Count -ne 1) { throw 'desktop/Directory.Build.props must hold exactly one <Version>.' }
$version = $versions[0].Groups[1].Value
$msiVersion = ConvertTo-RpaMsiVersion $version
$lock = Get-Content -Raw -LiteralPath (Join-Path $desktop 'installer\msi\actions\packages.lock.json') | ConvertFrom-Json
$wix = $lock.dependencies.'.NETFramework,Version=v4.7.2'.'WixToolset.Dtf.CustomAction'.resolved
if (-not $wix) { throw 'msi/actions/packages.lock.json names no WixToolset.Dtf.CustomAction for .NET Framework 4.7.2.' }

# The Windows Installer automation objects have no type library PowerShell can bind to: call them by name.
function Invoke-Member($Object, [string]$Name, [Reflection.BindingFlags]$Kind, [object[]]$Arguments) {
  $Object.GetType().InvokeMember($Name, $Kind, $null, $Object, $Arguments)
}
# The rows of a query, each the strings of its -Fields fields, as one list (none, one or many rows alike).
function Get-Rows($Database, [string]$Query, [int]$Fields) {
  $rows = New-Object Collections.Generic.List[object]
  $view = Invoke-Member $Database 'OpenView' InvokeMethod @($Query)
  [void](Invoke-Member $view 'Execute' InvokeMethod @())
  try {
    while ($null -ne ($record = Invoke-Member $view 'Fetch' InvokeMethod @())) {
      # [int]: the pipeline's $_ is wrapped in a PSObject, which the COM call refuses as a type mismatch.
      $rows.Add([string[]]@(1..$Fields | ForEach-Object { [string](Invoke-Member $record 'StringData' GetProperty @([int]$_)) }))
    }
  } finally { [void](Invoke-Member $view 'Close' InvokeMethod @()) }
  , $rows
}
# A file or directory name as the tables write it: the target name before ':', the long name after '|'.
function Get-LongName([string]$Name) { $Name.Split(':')[0].Split('|')[-1] }

$installer = New-Object -ComObject WindowsInstaller.Installer
# 0: msiOpenDatabaseModeReadOnly.
$database = Invoke-Member $installer 'OpenDatabase' InvokeMethod @((Resolve-Path -LiteralPath $Msi).Path, 0)
try {
  $properties = @{}
  foreach ($row in (Get-Rows $database 'SELECT `Property`, `Value` FROM `Property`' 2)) { $properties[$row[0]] = $row[1] }
  $directories = @{}
  foreach ($row in (Get-Rows $database 'SELECT `Directory`, `Directory_Parent`, `DefaultDir` FROM `Directory`' 3)) { $directories[$row[0]] = $row }
  $components = @{}
  foreach ($row in (Get-Rows $database 'SELECT `Component`, `Directory_` FROM `Component`' 2)) { $components[$row[0]] = $row[1] }
  $files = (Get-Rows $database 'SELECT `Component_`, `FileName`, `FileSize` FROM `File`' 3)
} finally {
  [void][Runtime.InteropServices.Marshal]::ReleaseComObject($database)
  [void][Runtime.InteropServices.Marshal]::ReleaseComObject($installer)
  # The views and records too, so that nothing holds the file open for the upload after this.
  [GC]::Collect(); [GC]::WaitForPendingFinalizers()
}

$expected = [ordered]@{ ProductVersion = $msiVersion; ProductName = "RPA Runner $version"; UpgradeCode = $upgradeCode }
foreach ($name in $expected.Keys) {
  if ($properties[$name] -cne $expected[$name]) { throw ('The MSI''s {0} is ''{1}'', not ''{2}''.' -f $name, $properties[$name], $expected[$name]) }
  Write-Host ('ok: {0} {1}' -f $name, $expected[$name])
}

# Each file's place: the folder it is installed under (RpaPackageDir or RpaMsiLicenses) and its path below that.
$package = New-Object Collections.Generic.List[string]
$licences = New-Object Collections.Generic.List[string]
foreach ($file in $files) {
  $parts = @(Get-LongName $file[1])
  $directory = $components[$file[0]]
  while ($directory -and $directory -notin 'RpaPackageDir', 'RpaMsiLicenses') {
    $name = Get-LongName $directories[$directory][2]
    if ($name -ne '.') { $parts = @($name) + $parts }
    $directory = $directories[$directory][1]
  }
  if (-not $directory) { throw ('The MSI installs {0} outside its package and licence folders.' -f ($parts -join '/')) }
  $entry = '{0} {1}' -f ($parts -join '/'), $file[2]
  if ($directory -eq 'RpaPackageDir') { $package.Add($entry) } else { $licences.Add($entry) }
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $Zip).Path)
try {
  $zipped = @($archive.Entries | ForEach-Object { @{ Path = $_.FullName.Replace('\', '/'); Size = $_.Length } } | Where-Object { -not $_.Path.EndsWith('/') })
} finally { $archive.Dispose() }
$outside = @($zipped | Where-Object { -not $_.Path.StartsWith('rpa-windows-x64/') })
if ($outside.Count) { throw ('The zip holds files outside rpa-windows-x64/: {0}' -f (($outside | Select-Object -First 5 | ForEach-Object { $_.Path }) -join ', ')) }
$zipped = @($zipped | ForEach-Object { '{0} {1}' -f $_.Path.Substring('rpa-windows-x64/'.Length), $_.Size })
$onlyMsi = @($package | Where-Object { $zipped -cnotcontains $_ })
$onlyZip = @($zipped | Where-Object { $package -cnotcontains $_ })
if ($package.Count -ne $zipped.Count -or $onlyMsi.Count -or $onlyZip.Count) {
  throw ('The MSI does not install the files of the zip: {0} and {1} files; only in the MSI: {2}; only in the zip: {3}' -f $package.Count, $zipped.Count,
    (($onlyMsi | Select-Object -First 5) -join ', '), (($onlyZip | Select-Object -First 5) -join ', '))
}
Write-Host ('ok: the MSI installs the {0} files of {1}, by path and size' -f $package.Count, (Split-Path -Leaf $Zip))
$licence = "WixToolset.Dtf-$wix/LICENSE.TXT"
if ($licences.Count -ne 1 -or -not $licences[0].StartsWith("$licence ")) { throw ('The MSI''s other files are {0}, not {1} alone.' -f ($licences -join ', '), $licence) }
Write-Host ('ok: its only other file is {0}' -f $licence)
