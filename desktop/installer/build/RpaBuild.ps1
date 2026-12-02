# The functions the build of the Windows package shares: Stage.ps1 and Sign-Package.ps1 (beside this file) dot-source
# it, and it holds only functions. What the installer reads (the walk of a package, the SHA-256 of a file, the lists of
# files, the signature reader) the build takes from Install-Rpa.ps1 itself, through Get-RpaSharedFunctions, so that it
# writes exactly what the installer checks.

# The text of each function of the "signature check" block of Install-Rpa.ps1 (between its begin and end markers),
# which holds nothing but functions. The one way the build loads the installer's code: dot-source each at the top
# level of the script, with . ([scriptblock]::Create($text)).
function Get-RpaSharedFunctions([string]$Installer = (Join-Path (Split-Path -Parent $PSScriptRoot) 'Install-Rpa.ps1')) {
  $text = [IO.File]::ReadAllText($Installer)
  $begin = $text.IndexOf('# ---- signature check: begin')
  $end = $text.IndexOf('# ---- signature check: end ----')
  if ($begin -lt 0 -or $end -lt $begin) { throw ('{0} holds no signature check block.' -f $Installer) }
  $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseInput($text.Substring($begin, $end - $begin), [ref]$null, [ref]$errors)
  if ($errors.Count -gt 0) { throw ('The signature check block of {0} does not parse: {1}' -f $Installer, $errors[0].Message) }
  foreach ($statement in $ast.EndBlock.Statements) {
    if (-not ($statement -is [Management.Automation.Language.FunctionDefinitionAst])) { throw ('The signature check block of {0} holds more than functions: {1}' -f $Installer, $statement.Extent.Text) }
    $statement.Extent.Text
  }
}

# desktop\installer\Get-Rpa.ps1 as it is published beside the zips: the same text with the version, the SHA-256 of
# each zip and, for a code-signed release, its publisher (-Publisher, as New-RpaPublisher makes it: the subject, the
# root certificate's SHA-256 and the Artifact Signing identities, separated by commas) written into its six empty
# lines for them. The file is written as ASCII, and must stay ASCII: Windows PowerShell 5.1 reads a UTF-8 file
# without a byte order mark as the ANSI code page.
function Get-ReleaseGetRpa([string]$Source, [string]$Version, [string]$Sha256, [string]$BrowserSha256, $Publisher = $null) {
  if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw ('{0} is not a version.' -f $Version) }
  foreach ($hash in $Sha256, $BrowserSha256) { if ($hash -notmatch '^[0-9a-f]{64}$') { throw ('{0} is not a SHA-256.' -f $hash) } }
  if ($Source -cmatch '[^\x09\x0A\x0D\x20-\x7E]') { throw 'Get-Rpa.ps1 holds a character other than ASCII.' }
  $values = @{ Subject = ''; Root = ''; Identity = '' }
  if ($Publisher) {
    # Written into PowerShell strings: printable ASCII only (no line end, none of the other quotes PowerShell reads as
    # one), and each ' doubled.
    if ([string]$Publisher.Subject -cnotmatch '^[\x20-\x7E]+$') { throw 'The publisher holds a character other than printable ASCII.' }
    if ([string]$Publisher.Root -cnotmatch '^[0-9A-F]{64}$') { throw 'The publisher''s root is not a SHA-256 in upper case.' }
    foreach ($identity in @($Publisher.Identities)) { if ($identity -cnotmatch '^1\.3\.6\.1\.4\.1\.311\.97(\.\d+)+$') { throw ('{0} is not an Artifact Signing identity.' -f $identity) } }
    $values = @{ Subject = $Publisher.Subject.Replace("'", "''"); Root = $Publisher.Root; Identity = (@($Publisher.Identities) -join ',') }
  }
  $lines = [ordered]@{
    "`$Version = ''" = "`$Version = '{0}'" -f $Version
    "`$PackageSha256 = ''" = "`$PackageSha256 = '{0}'" -f $Sha256
    "`$BrowserPackageSha256 = ''" = "`$BrowserPackageSha256 = '{0}'" -f $BrowserSha256
    "`$ReleasePublisher = ''" = "`$ReleasePublisher = '{0}'" -f $values.Subject
    "`$ReleasePublisherRoot = ''" = "`$ReleasePublisherRoot = '{0}'" -f $values.Root
    "`$ReleasePublisherIdentity = ''" = "`$ReleasePublisherIdentity = '{0}'" -f $values.Identity
  }
  foreach ($line in $lines.Keys) {
    if (([regex]::Matches($Source, ('(?m)^{0}\r?$' -f [regex]::Escape($line)))).Count -ne 1) { throw ('Get-Rpa.ps1 does not hold the line {0} exactly once.' -f $line) }
  }
  foreach ($line in $lines.Keys) { $Source = [regex]::Replace($Source, ('(?m)^{0}(?=\r?$)' -f [regex]::Escape($line)), $lines[$line].Replace('$', '$$')) }
  $Source
}

# The text of the package's release.json: the version, whether the package is code-signed (a -Publisher is given)
# and the publisher (as New-RpaPublisher makes it; null when it is not signed), as Read-RpaRelease reads it.
function Get-ReleaseInfo([string]$Version, $Publisher) {
  ([ordered]@{ version = $Version; signed = [bool]$Publisher; publisher = (ConvertTo-RpaPublisherRecord $Publisher) } | ConvertTo-Json -Compress -Depth 4) + "`r`n"
}

# The text of a list of the package's files, which Install-Rpa.ps1 reads with Read-RpaList: the version and a line
# '<sha-256>  <path>' for each file below -Root that -Where accepts (given its path relative to -Root, with /). ASCII,
# Windows line ends; a path that is not printable ASCII, or a link below -Root, stops the script. The walk and the hash
# are the installer's (Get-RpaPackageFiles, Get-RpaFileHash).
function Get-ReleaseManifest([string]$Root, [string]$Version, [scriptblock]$Where) {
  $walk = Get-RpaPackageFiles $Root
  if ($walk.Links.Count -gt 0) { throw ('{0} is a link or junction; a package holds none.' -f (Join-RpaPath $Root $walk.Links[0])) }
  $text = New-Object Text.StringBuilder
  [void]$text.Append("# The files of this part of the RPA Windows package, each with its SHA-256. Install-Rpa.ps1 refuses a package with a`r`n")
  [void]$text.Append("# file that is not listed here, is not as listed, or is missing. Written by the build.`r`n@{`r`n")
  [void]$text.Append(("  Version = '{0}'`r`n  Files = @(`r`n" -f $Version))
  foreach ($path in $walk.Files) {
    if (-not (& $Where $path)) { continue }
    if ($path -cnotmatch '^[\x20-\x7E]+$') { throw ('{0} has a character other than printable ASCII in its name.' -f $path) }
    [void]$text.Append(("    '{0}  {1}'`r`n" -f (Get-RpaFileHash (Join-RpaPath $Root $path)), $path.Replace("'", "''")))
  }
  [void]$text.Append("  )`r`n}`r`n")
  $text.ToString()
}

# Writes the lists of the package's files (Get-RpaLists) below -Root, for version -Version: each list holds every file
# of its part (the package's own files, or the browser package's) but the lists. -Part package or browser writes only
# that part's list (Stage.ps1 stages the two parts in two folders); without it, both. The paths written, full.
function Write-RpaLists([string]$Root, [string]$Version, [string]$Part = '') {
  $names = @(Get-RpaLists | ForEach-Object { $_.Name })
  foreach ($list in Get-RpaLists) {
    if ($Part -and (($Part -eq 'browser') -ne $list.Browser)) { continue }
    # The filter reads $browser and $names from here when Get-ReleaseManifest runs it.
    $browser = $list.Browser
    $text = Get-ReleaseManifest $Root $Version { param($Path) ((Test-RpaBrowserPath $Path) -eq $browser) -and $names -notcontains $Path }
    $path = Join-RpaPath $Root $list.Name
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path))
    [IO.File]::WriteAllText($path, $text, [Text.Encoding]::ASCII)
    $path
  }
}

function Get-Sha256([string]$File) {
  (Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash.ToLowerInvariant()
}

# The metadata.json the Artifact Signing dlib reads (signtool /dmdf): the account's endpoint, the account and the
# certificate profile, and every credential of DefaultAzureCredential excluded but the Azure CLI's, so that the dlib
# signs in only as the az login of the signing job (https://learn.microsoft.com/azure/artifact-signing/how-to-signing-integrations).
function Get-SigningMetadata([string]$Endpoint, [string]$Account, [string]$CertificateProfile) {
  if ($Endpoint -cnotmatch '^https://[a-z0-9-]+\.codesigning\.azure\.net/?$') { throw ('The endpoint is ''{0}'', not https://<region>.codesigning.azure.net/.' -f $Endpoint) }
  if ($Account -cnotmatch '^[A-Za-z0-9-]+$') { throw ('The signing account is ''{0}'', not an Artifact Signing account name.' -f $Account) }
  if ($CertificateProfile -cnotmatch '^[A-Za-z0-9-]+$') { throw ('The certificate profile is ''{0}'', not a certificate profile name.' -f $CertificateProfile) }
  $exclude = @('EnvironmentCredential', 'ManagedIdentityCredential', 'WorkloadIdentityCredential', 'SharedTokenCacheCredential', 'VisualStudioCredential',
    'VisualStudioCodeCredential', 'AzurePowerShellCredential', 'AzureDeveloperCliCredential', 'InteractiveBrowserCredential')
  [ordered]@{ Endpoint = $Endpoint; CodeSigningAccountName = $Account; CertificateProfileName = $CertificateProfile; ExcludeCredentials = $exclude } | ConvertTo-Json -Depth 3
}

# -Files in batches for one signtool command line each: at most -Count files and -Length characters of paths.
function Get-SigningBatches([string[]]$Files, [int]$Count = 50, [int]$Length = 12000) {
  $batch = New-Object Collections.Generic.List[string]
  $size = 0
  foreach ($file in $Files) {
    if ($batch.Count -gt 0 -and ($batch.Count -ge $Count -or $size + $file.Length + 3 -gt $Length)) { , $batch.ToArray(); $batch.Clear(); $size = 0 }
    $batch.Add($file)
    $size += $file.Length + 3
  }
  if ($batch.Count -gt 0) { , $batch.ToArray() }
}
