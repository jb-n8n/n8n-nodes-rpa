# Pester tests for the code signing of the Windows package: the signature check Install-Rpa.ps1 and Uninstall-Rpa.ps1
# carry (its functions, taken from Install-Rpa.ps1 by build\RpaBuild.ps1, as the build takes them), the build's own
# functions (build\RpaBuild.ps1) and the three steps of build\Sign-Package.ps1. Signatures are made up by stand-in
# readers, which give what Read-RpaSignature gives for a file; certificates are made at run time, never written here.
# The context 'with real signatures' signs a small package on Windows, as an administrator, and runs the installer.
#
#   Invoke-Pester desktop/installer/test

BeforeDiscovery {
  # Evaluated here, at discovery: a -Skip is decided before any BeforeAll runs.
  $script:OnWindows = $env:OS -eq 'Windows_NT'
  $script:CanSign = $script:OnWindows -and ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

BeforeAll {
  $script:InstallerDir = Split-Path -Parent $PSScriptRoot
  $script:BuildDir = Join-Path $script:InstallerDir 'build'
  . (Join-Path $script:BuildDir 'RpaBuild.ps1')
  foreach ($text in Get-RpaSharedFunctions (Join-Path $script:InstallerDir 'Install-Rpa.ps1')) { . ([scriptblock]::Create($text)) }
  Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
  $script:Root = Join-Path ([IO.Path]::GetTempPath()) ('rpa-signing-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $script:Root | Out-Null

  $script:Guide = 'https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows.md'
  $script:Again = "Unpack the package again from its zip, after you check the zip ($($script:Guide)#12-download-and-check-by-hand)."
  $script:Identity = '1.3.6.1.4.1.311.97.123456.1.1'
  $script:A = New-RpaPublisher 'CN=Example Publisher, O=Example Publisher, L=Redmond, S=Washington, C=US' '' @($script:Identity)
  $script:B = New-RpaPublisher 'CN=Someone Else, O=Someone Else' '' @('1.3.6.1.4.1.311.97.654321.1.1')

  # What Read-RpaSignature gives for a file signed by -Publisher (or, with -Status, a file whose signature is not valid).
  function New-Signature($Publisher, [string]$Status = 'Valid', [bool]$Timestamped = $true) {
    $signature = @{ Status = $Status; Message = 'made up'; Subject = $null; Root = $null; Identities = [string[]]@(); Timestamped = $false; Unreadable = $null }
    if ($Publisher) { $signature.Subject = $Publisher.Subject; $signature.Root = $Publisher.Root; $signature.Identities = [string[]]@($Publisher.Identities); $signature.Timestamped = $Timestamped }
    $signature
  }
  $script:Unsigned = New-Signature $null 'NotSigned'
  # A reader that gives -Default for every file, and -Odd[<end of path>] for the files whose path (with /) ends so.
  # It calls no function: a closure does not see this file's functions.
  function New-Reader($Default, [hashtable]$Odd = @{}) {
    $odd = $Odd
    $default = $Default
    { param($Path) foreach ($key in $odd.Keys) { if ($Path.Replace('\', '/').EndsWith($key)) { return $odd[$key] } }; $default }.GetNewClosure()
  }

  # A package folder <root>\<guid>\rpa-windows-x64 as the build makes it: its files, with -Browser the browser
  # package's unpacked into it, VERSION, release.json (signed by -Publisher, or not signed) and its lists of files.
  function New-TestPackage([switch]$Browser, $Publisher = $null, [string]$Version = '0.3.0') {
    $package = Join-Path (Join-Path $script:Root ([guid]::NewGuid().ToString('N'))) 'rpa-windows-x64'
    $files = @('Install-Rpa.ps1', 'Uninstall-Rpa.ps1', 'RpaInstall.psd1', 'rpa.cmd', 'runner/RpaRunner.exe', 'runner/native.dll', 'runner/policy.example.json',
      'scripts/rpa.ps1', 'licenses/a-1.0/LICENSE.txt', "it's.txt")
    if ($Browser) { $files += @('browser/VERSION', 'browser/node.exe', 'browser/host/host.mjs', 'browser/ms-playwright/chromium-1/chrome.exe', 'scripts/start-browser.ps1') }
    foreach ($file in $files) {
      $path = Join-RpaPath $package $file
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path))
      [IO.File]::WriteAllText($path, ('content of ' + $file))
    }
    [IO.File]::WriteAllText((Join-Path $package 'VERSION'), "$Version`r`n")
    [IO.File]::WriteAllText((Join-Path $package 'release.json'), (Get-ReleaseInfo $Version $Publisher))
    if ($Browser) { $null = Write-RpaLists $package $Version } else { $null = Write-RpaLists $package $Version 'package' }
    $package
  }
  # A certificate made here, its own root, with the extended key usages -Usages.
  function New-TestCertificate([string]$Subject, [string[]]$Usages, $Issuer = $null) {
    $key = [Security.Cryptography.RSA]::Create(2048)
    $request = New-Object Security.Cryptography.X509Certificates.CertificateRequest ($Subject, $key, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $oids = New-Object Security.Cryptography.OidCollection
    foreach ($usage in $Usages) { [void]$oids.Add((New-Object Security.Cryptography.Oid $usage)) }
    if ($oids.Count -gt 0) { $request.CertificateExtensions.Add((New-Object Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension ($oids, $false))) }
    if (-not $Issuer) {
      $request.CertificateExtensions.Add((New-Object Security.Cryptography.X509Certificates.X509BasicConstraintsExtension ($true, $false, 0, $true)))
      return $request.CreateSelfSigned([DateTimeOffset]::Now.AddMinutes(-5), [DateTimeOffset]::Now.AddDays(1))
    }
    $request.Create($Issuer, [DateTimeOffset]::Now.AddMinutes(-4), [DateTimeOffset]::Now.AddHours(20), [byte[]](1, 2, 3, 4, 5, 6, 7, 8))
  }
  function Get-TestSha256([byte[]]$Bytes) {
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try { (($sha256.ComputeHash($Bytes) | ForEach-Object { $_.ToString('X2') }) -join '') } finally { $sha256.Dispose() }
  }
}
AfterAll { Remove-Item -LiteralPath $script:Root -Recurse -Force -ErrorAction SilentlyContinue }

Describe 'The signature check block' {
  It 'is the same, word for word, in Install-Rpa.ps1 and Uninstall-Rpa.ps1' {
    $blocks = foreach ($name in 'Install-Rpa.ps1', 'Uninstall-Rpa.ps1') {
      $source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir $name)) -replace "`r`n", "`n"
      $begin = $source.IndexOf('# ---- signature check: begin')
      $end = $source.IndexOf('# ---- signature check: end ----')
      $begin | Should -BeGreaterThan 0
      $source.Substring($begin, $end - $begin)
    }
    $blocks[0].Length | Should -BeGreaterThan 10000
    $blocks[1] | Should -BeExactly $blocks[0]
  }

  # The one loader: the build takes the installer's functions with Get-RpaSharedFunctions, which refuses a block that
  # would run anything when it is loaded.
  It 'is loaded by Get-RpaSharedFunctions, which refuses a block that holds anything but functions' {
    $functions = @(Get-RpaSharedFunctions (Join-Path $script:InstallerDir 'Install-Rpa.ps1'))
    $functions.Count | Should -BeGreaterThan 30
    foreach ($text in $functions) { $text | Should -Match '^function [A-Za-z-]+' }
    $source = [IO.File]::ReadAllText((Join-Path $script:InstallerDir 'Install-Rpa.ps1'))
    foreach ($bad in @("Write-Host 'loaded'`n", "`$x = 1`n")) {
      $copy = Join-Path $script:Root ('installer-' + [guid]::NewGuid().ToString('N') + '.ps1')
      [IO.File]::WriteAllText($copy, $source.Replace('# ---- signature check: end ----', $bad + '# ---- signature check: end ----'))
      { Get-RpaSharedFunctions $copy } | Should -Throw -ExpectedMessage '*holds more than functions*'
    }
    $copy = Join-Path $script:Root ('installer-' + [guid]::NewGuid().ToString('N') + '.ps1')
    [IO.File]::WriteAllText($copy, $source.Replace('# ---- signature check: begin', '# ---- no check'))
    { Get-RpaSharedFunctions $copy } | Should -Throw -ExpectedMessage '*holds no signature check block*'
  }

  It 'is what each build script that reads signatures or lists loads, through Get-RpaSharedFunctions and nothing else' {
    foreach ($name in 'Stage.ps1', 'Sign-Package.ps1', 'Test-SignedPackage.ps1', 'Test-SigningRefusals.ps1') {
      $path = Join-Path $script:BuildDir $name
      $ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
      $calls = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Get-RpaSharedFunctions' }, $true))
      $calls.Count | Should -Be 1 -Because $name
      # No other reading of the installer's functions: no parse of Install-Rpa.ps1 of its own.
      [IO.File]::ReadAllText($path) | Should -Not -Match 'FunctionDefinitionAst' -Because $name
      foreach ($own in 'Read-RpaList', 'Read-RpaSignature', 'Get-RpaPackageFiles', 'Get-RpaFileHash', 'Get-ReleaseManifest', 'Write-RpaLists') {
        @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $own }, $true)).Count | Should -Be 0 -Because "$name defines no $own of its own"
      }
    }
  }

  It 'every text it can give is listed in section 11 of the Windows guide' {
    $guide = [IO.File]::ReadAllText((Join-Path $script:InstallerDir '../../docs/install/windows.md')) -replace "`r`n", "`n"
    $section = $guide.Substring($guide.IndexOf("`n## 11. "))
    $section = $section.Substring(0, $section.IndexOf("`n## 12. "))
    $texts = Get-RpaTexts
    foreach ($name in $texts.Keys) {
      $shown = $texts[$name]
      for ($i = 0; $i -lt 4; $i++) { $shown = $shown.Replace("{$i}", "<$($i + 1)>") }
      $row = @($section -split "`n" | Where-Object { $_.StartsWith(('| `{0}` |' -f $name)) })
      $row.Count | Should -Be 1 -Because "section 11 has one row for $name"
      $row[0] | Should -Match ([regex]::Escape($shown.Replace("''", "'"))) -Because "the row of $name holds its text"
    }
    # The anchors the texts send to exist.
    $guide | Should -Match '(?m)^## 12\. Download and check by hand$'
    $guide | Should -Match '(?m)^## 2\. Install$'
    $guide | Should -Match '(?m)^### Code signing on a machine without internet access$'
  }

  # The order of the main flow, from the scripts' syntax trees: the copy is made, checked, compared with the install,
  # and only then is anything loaded from it; the copy is removed in a finally, whatever happens.
  It '<Name> checks its copy of the package before it loads anything from it, and removes the copy whatever happens' -ForEach @(@{ Name = 'Install-Rpa.ps1' }, @{ Name = 'Uninstall-Rpa.ps1' }) {
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir $Name), [ref]$null, [ref]$null)
    $outside = {
      param($Command)
      @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq $Command }, $true) | Where-Object {
          $parent = $_.Parent
          while ($parent -and -not ($parent -is [Management.Automation.Language.FunctionDefinitionAst])) { $parent = $parent.Parent }
          -not $parent
        })
    }
    $staging = & $outside 'New-RpaStaging'
    $verdict = & $outside 'Get-RpaPackageVerdict'
    $load = & $outside 'Import-Module'
    $remove = & $outside 'Remove-RpaStaging'
    foreach ($call in $staging, $verdict, $load, $remove) { $call.Count | Should -Be 1 }
    $verdict[0].Extent.StartOffset | Should -BeGreaterThan $staging[0].Extent.StartOffset
    $load[0].Extent.StartOffset | Should -BeGreaterThan $verdict[0].Extent.StartOffset
    # The module is loaded from the copy, and the verdict reads the running script's own signature with the one reader.
    $load[0].Extent.Text | Should -BeExactly "Import-Module (Join-Path `$source 'RpaInstall.psd1') -Force"
    $verdict[0].Extent.Text | Should -Match ([regex]::Escape('$PSCommandPath ${function:Read-RpaSignature}'))
    $try = $staging[0].Parent
    while ($try -and -not ($try -is [Management.Automation.Language.TryStatementAst])) { $try = $try.Parent }
    $try | Should -Not -BeNullOrEmpty
    $try.Finally.Extent.Text | Should -BeExactly '{ Remove-RpaStaging $staging }'
    if ($Name -eq 'Install-Rpa.ps1') {
      $step = & $outside 'Get-RpaStepRefusal'
      $step.Count | Should -Be 1
      $step[0].Extent.StartOffset | Should -BeGreaterThan $verdict[0].Extent.StartOffset
      $load[0].Extent.StartOffset | Should -BeGreaterThan $step[0].Extent.StartOffset
    }
  }
}

Describe 'Publishers' {
  It 'are the same only with the same subject (letter case included), the same root and the identities named' {
    $signer = New-Signature $script:A
    Test-RpaSigner $signer $script:A | Should -BeTrue
    $mutants = @(
      @{ Subject = $script:A.Subject.Substring(0, 20) }                         # a prefix
      @{ Subject = 'CN=Example Publisher' }                                     # a part of it
      @{ Subject = $script:A.Subject + ', OU=More' }                            # longer
      @{ Subject = $script:A.Subject.ToLowerInvariant() }                       # another letter case
      @{ Root = ('AB' * 32) }                                                   # another root
      @{ Identities = @('1.3.6.1.4.1.311.97.123456.1') }                        # a prefix of the identity
      @{ Identities = @('1.3.6.1.4.1.311.97.123456.1.10') }                     # an identity that starts the same
      @{ Identities = @() }                                                     # none
    )
    foreach ($mutant in $mutants) {
      $other = New-Signature $script:A
      foreach ($key in $mutant.Keys) { $other[$key] = $mutant[$key] }
      Test-RpaSigner $other $script:A | Should -BeFalse -Because ($mutant | ConvertTo-Json -Compress)
    }
    # The root is a SHA-256: its letter case does not matter. A signer may carry more identities than are expected.
    $lower = New-Signature $script:A
    $lower.Root = $script:A.Root.ToLowerInvariant()
    $lower.Identities = @($script:Identity, '1.3.6.1.4.1.311.97.9')
    Test-RpaSigner $lower $script:A | Should -BeTrue
    Test-RpaSamePublisher (New-RpaPublisher $lower.Subject $lower.Root $lower.Identities) $script:A | Should -BeFalse
  }

  It 'default to the Artifact Signing root, and are shown with all three values' {
    (New-RpaPublisher 'CN=x' '' @()).Root | Should -BeExactly (Get-RpaDefaultRoot)
    Get-RpaDefaultRoot | Should -BeExactly '5367F20C7ADE0E2BCA790915056D086B720C33C1FA2A2661ACF787E3292E1270'
    Format-RpaPublisher $script:A | Should -BeExactly ('{0} (identity {1}; root certificate SHA-256 {2})' -f $script:A.Subject, $script:Identity, (Get-RpaDefaultRoot))
    Format-RpaPublisher (New-RpaPublisher 'CN=x' ('ab' * 32) @()) | Should -BeExactly ('CN=x (no Artifact Signing identity; root certificate SHA-256 {0})' -f ('AB' * 32))
  }

  It 'are read from a certificate: the Artifact Signing identities but 1.3.6.1.4.1.311.97.1.0, and the root its chain ends in' {
    $root = New-TestCertificate 'CN=RPA test root' @()
    $leaf = New-TestCertificate 'CN=RPA test signer' @('1.3.6.1.5.5.7.3.3', '1.3.6.1.4.1.311.97.1.0', '1.3.6.1.4.1.311.97.555.1', '1.3.6.1.4.1.311.98.1') $root
    try {
      Get-RpaCertificateIdentities $leaf | Should -BeExactly @('1.3.6.1.4.1.311.97.555.1')
      Get-RpaCertificateIdentities $root | Should -BeNullOrEmpty
      $extra = New-Object Security.Cryptography.X509Certificates.X509Certificate2Collection
      [void]$extra.Add((New-Object Security.Cryptography.X509Certificates.X509Certificate2 (, $root.RawData)))
      Get-RpaChainRoot $leaf $extra | Should -BeExactly (Get-TestSha256 $root.RawData)
      Get-RpaChainRoot $root $null | Should -BeExactly (Get-TestSha256 $root.RawData)
    } finally { $leaf.Dispose(); $root.Dispose() }
  }

  It 'given as parameters: a root that is no SHA-256, or an identity that is not Artifact Signing''s, is refused' {
    (Get-RpaGivenPublisher 'CN=x' 'abc' @()).Refusal | Should -BeExactly (Format-RpaText 'RootBad' @('abc'))
    (Get-RpaGivenPublisher 'CN=x' '' @('1.3.6.1.4.1.311.98.1')).Refusal | Should -BeExactly (Format-RpaText 'IdentityBad' @('1.3.6.1.4.1.311.98.1'))
    $given = Get-RpaGivenPublisher 'CN=x' ('ab' * 32) @($script:Identity)
    $given.Refusal | Should -BeNullOrEmpty
    $given.Publisher.Root | Should -BeExactly ('AB' * 32)
    (Get-RpaGivenPublisher '' '' @()).Publisher | Should -BeNullOrEmpty
  }

  # Every Artifact Signing account chains to the same root, so a subject under it names no one account: another
  # account can have a certificate with the same subject. The identity does.
  It 'given as parameters under the Artifact Signing root, need -PublisherIdentity; under another root they may have none' {
    foreach ($root in @('', (Get-RpaDefaultRoot), (Get-RpaDefaultRoot).ToLowerInvariant())) {
      $given = Get-RpaGivenPublisher $script:A.Subject $root @()
      $given.Refusal | Should -BeExactly (Format-RpaText 'IdentityNeeded' @($script:A.Subject))
      $given.Publisher | Should -BeNullOrEmpty
    }
    (Format-RpaText 'IdentityNeeded' @('CN=x')) | Should -BeExactly '-Publisher names CN=x under the Artifact Signing root, which every Artifact Signing account shares: give -PublisherIdentity too, as the release notes write it.'
    $given = Get-RpaGivenPublisher $script:A.Subject '' @($script:Identity)
    $given.Refusal | Should -BeNullOrEmpty
    Test-RpaSamePublisher $given.Publisher $script:A | Should -BeTrue
    $private = Get-RpaGivenPublisher 'CN=Our own' ('ab' * 32) @()
    $private.Refusal | Should -BeNullOrEmpty
    $private.Publisher.Identities.Count | Should -Be 0
  }
}

Describe 'release.json' {
  It 'is written and read back: the version, whether the package is signed, and the publisher''s three values' {
    $package = Join-Path $script:Root ([guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $package | Out-Null
    $odd = New-RpaPublisher 'CN=Example "Publisher", O=Example''s' '' @($script:Identity)
    [IO.File]::WriteAllText((Join-Path $package 'release.json'), (Get-ReleaseInfo '0.3.0' $odd))
    $read = Read-RpaRelease $package '0.3.0'
    $read.Refusal | Should -BeNullOrEmpty
    $read.Release.Signed | Should -BeTrue
    Test-RpaSamePublisher $read.Release.Publisher $odd | Should -BeTrue
    [IO.File]::WriteAllText((Join-Path $package 'release.json'), (Get-ReleaseInfo '0.3.0' $null))
    [IO.File]::ReadAllText((Join-Path $package 'release.json')) | Should -BeExactly "{`"version`":`"0.3.0`",`"signed`":false,`"publisher`":null}`r`n"
    $read = Read-RpaRelease $package '0.3.0'
    $read.Release.Signed | Should -BeFalse
    $read.Release.Publisher | Should -BeNullOrEmpty
  }

  It 'is refused when it is missing, not in the form the build writes, or of another version than VERSION' {
    $package = Join-Path $script:Root ([guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $package | Out-Null
    $file = Join-Path $package 'release.json'
    (Read-RpaRelease $package '0.3.0').Refusal | Should -BeExactly (Format-RpaText 'ReleaseMissing' @($file))
    $root = Get-RpaDefaultRoot
    foreach ($bad in @(
        'not json', '{"version":"0.3.0","signed":"false","publisher":null}', '{"version":"0.3.0","publisher":null}', '{"version":"0.3","signed":false,"publisher":null}',
        '{"version":"0.3.0","signed":false,"publisher":{"subject":"CN=x"}}', '{"version":"0.3.0","signed":true,"publisher":"CN=x"}', '{"version":"0.3.0","signed":true}',
        ('{{"version":"0.3.0","signed":true,"publisher":{{"subject":"CN=x","root":"{0}","identity":[]}}}}' -f $root.ToLowerInvariant()),
        ('{{"version":"0.3.0","signed":true,"publisher":{{"subject":"CN=x","root":"{0}","identity":["1.3.6.1.4.1.311.98.1"]}}}}' -f $root),
        ('{{"version":"0.3.0","signed":true,"publisher":{{"subject":"","root":"{0}","identity":[]}}}}' -f $root),
        ('{{"version":"0.3.0","signed":true,"publisher":{{"subject":"CN=\u00e9","root":"{0}","identity":[]}}}}' -f $root))) {
      [IO.File]::WriteAllText($file, $bad)
      $read = Read-RpaRelease $package '0.3.0'
      $read.Refusal | Should -BeExactly (Format-RpaText 'ReleaseBad' @($file)) -Because $bad
      $read.Release | Should -BeNullOrEmpty
    }
    [IO.File]::WriteAllText($file, (Get-ReleaseInfo '0.2.9' $null))
    (Read-RpaRelease $package '0.3.0').Refusal | Should -BeExactly (Format-RpaText 'ReleaseVersion' @($file, '0.2.9', '0.3.0'))
  }
}

Describe 'Get-RpaSignatureText' {
  # Each case its own text: only a content mismatch says the file was changed after it was signed.
  It 'tells apart a file not signed, signed by another publisher, changed after signing, untrusted, unreadable and without a timestamp' {
    $file = 'C:\p\runner\native.dll'
    Get-RpaSignatureText $file (New-Signature $script:A) $script:A | Should -BeNullOrEmpty
    Get-RpaSignatureText $file $script:Unsigned $script:A | Should -BeExactly ("$file is not code-signed, and every program, script and list of files of this package must carry a signature of $(Format-RpaPublisher $script:A). $($script:Again)")
    Get-RpaSignatureText $file (New-Signature $null 'NotSupportedFileFormat') $script:A | Should -BeExactly (Format-RpaText 'NotSigned' @($file, (Format-RpaPublisher $script:A)))
    Get-RpaSignatureText $file (New-Signature $script:B) $script:A | Should -BeExactly ("$file is signed by $(Format-RpaPublisher $script:B), not by $(Format-RpaPublisher $script:A). $($script:Again)")
    Get-RpaSignatureText $file (New-Signature $script:A 'HashMismatch') $script:A | Should -BeExactly ("$file is not what was signed (its content does not match its signature): it was changed after it was signed. $($script:Again)")
    foreach ($status in 'NotTrusted', 'UnknownError') {
      $text = Get-RpaSignatureText $file (New-Signature $script:A $status) $script:A
      $text | Should -BeExactly (Format-RpaText 'Untrusted' @($file, "${status}: made up"))
      $text | Should -Match '#code-signing-on-a-machine-without-internet-access'
      $text | Should -Not -Match 'changed after'
    }
    $locked = New-Signature $null
    $locked.Unreadable = 'The process cannot access the file because it is being used by another process.'
    Get-RpaSignatureText $file $locked $script:A | Should -BeExactly (Format-RpaText 'Unreadable' @($file, $locked.Unreadable))
    $untimed = New-Signature $script:A 'Valid' $false
    Get-RpaSignatureText $file $untimed $script:A | Should -BeNullOrEmpty
    Get-RpaSignatureText $file $untimed $script:A -Timestamp | Should -BeExactly (Format-RpaText 'NoTimestamp' @($file))
    # Every text that refuses a changed or planted file sends to the guide.
    foreach ($name in 'NotSigned', 'OtherPublisher', 'Changed', 'Untrusted', 'Link', 'Unlisted', 'HashDiffers') { Format-RpaText $name @('a', 'b', 'c') | Should -Match ([regex]::Escape($script:Guide)) }
  }
}

Describe 'Get-RpaSignatureCheck' {
  BeforeAll {
    $script:Signed = @{ Version = '0.3.0'; Signed = $true; Publisher = $script:A }
    $script:NotSigned = @{ Version = '0.3.0'; Signed = $false; Publisher = $null }
    $script:Script = 'C:\p\Install-Rpa.ps1'
  }

  It 'gives a notice for a package that is not signed when nothing asks for a signature' {
    $check = Get-RpaSignatureCheck $script:NotSigned $null $script:Script $script:Unsigned
    $check.Refusal | Should -BeNullOrEmpty
    $check.Expected | Should -BeNullOrEmpty
    ($check.Notice -join "`n") | Should -Match '^This package is not code-signed'
  }

  It 'expects the publisher of -Publisher first, then of the running script''s signature, then of release.json' {
    (Get-RpaSignatureCheck $script:Signed $null $script:Script $script:Unsigned).Expected.Subject | Should -BeExactly $script:A.Subject
    (Get-RpaSignatureCheck $script:Signed $null $script:Script (New-Signature $script:A)).Expected.Subject | Should -BeExactly $script:A.Subject
    (Get-RpaSignatureCheck $script:Signed $script:A $script:Script (New-Signature $script:A)).Expected.Subject | Should -BeExactly $script:A.Subject
  }

  It 'never completes a publisher given from outside the package with what release.json names' {
    # A private root, whose certificates carry no identity: given without one, release.json naming one is another
    # publisher, not a narrower one.
    $private = New-RpaPublisher 'CN=Our own' ('ab' * 32) @()
    $release = @{ Version = '0.3.0'; Signed = $true; Publisher = (New-RpaPublisher 'CN=Our own' ('ab' * 32) @($script:Identity)) }
    $check = Get-RpaSignatureCheck $release $private $script:Script $script:Unsigned
    $check.Refusal | Should -BeExactly (Format-RpaText 'ReleaseOther' @((Format-RpaPublisher $release.Publisher), '-Publisher', (Format-RpaPublisher $private)))
    $check.Expected | Should -BeNullOrEmpty
    $same = @{ Version = '0.3.0'; Signed = $true; Publisher = $private }
    $check = Get-RpaSignatureCheck $same $private $script:Script $script:Unsigned
    $check.Refusal | Should -BeNullOrEmpty
    $check.Expected.Identities.Count | Should -Be 0
  }

  It 'refuses the operator''s mistakes with what to do: -Publisher on a release that is not signed, a signed script on one, another publisher' {
    $check = Get-RpaSignatureCheck $script:NotSigned $script:A $script:Script $script:Unsigned
    $check.Refusal | Should -BeExactly (Format-RpaText 'UnsignedGiven' @((Format-RpaPublisher $script:A)))
    $check.Refusal | Should -Match 'run the installer without -Publisher'
    (Get-RpaSignatureCheck $script:NotSigned $null $script:Script (New-Signature $script:A)).Refusal | Should -BeExactly (Format-RpaText 'UnsignedSelf' @($script:Script, (Format-RpaPublisher $script:A)))
    (Get-RpaSignatureCheck $script:Signed $script:B $script:Script (New-Signature $script:A)).Refusal | Should -BeExactly (Format-RpaText 'SelfOther' @($script:Script, (Format-RpaPublisher $script:A), (Format-RpaPublisher $script:B)))
    (Get-RpaSignatureCheck $script:Signed $script:B $script:Script $script:Unsigned).Refusal | Should -BeExactly (Format-RpaText 'ReleaseOther' @((Format-RpaPublisher $script:A), '-Publisher', (Format-RpaPublisher $script:B)))
    (Get-RpaSignatureCheck $script:Signed $null $script:Script (New-Signature $script:B)).Refusal | Should -BeExactly (Format-RpaText 'ReleaseOther' @((Format-RpaPublisher $script:A), 'the installer''s own signature', (Format-RpaPublisher $script:B)))
  }

  It 'refuses a running script whose own signature is not valid, with the text of its case' {
    (Get-RpaSignatureCheck $script:Signed $null $script:Script (New-Signature $script:A 'HashMismatch')).Refusal | Should -BeExactly (Format-RpaText 'Changed' @($script:Script))
    (Get-RpaSignatureCheck $script:Signed $null $script:Script (New-Signature $script:A 'NotTrusted')).Refusal | Should -BeExactly (Format-RpaText 'Untrusted' @($script:Script, 'NotTrusted: made up'))
  }
}

Describe 'Read-RpaList' {
  BeforeAll {
    $script:Hash = 'ab' * 32
    function Write-TestList([string[]]$Entries, [string]$Head = "@{`r`n  Version = '0.3.0'`r`n  Files = @(", [string]$Tail = "  )`r`n}") {
      $path = Join-Path $script:Root ('list-' + [guid]::NewGuid().ToString('N') + '.psd1')
      $body = @($Entries | ForEach-Object { "    '$_'" }) -join "`r`n"
      if ($body) { $body += "`r`n" }
      [IO.File]::WriteAllText($path, "# a comment`r`n$Head`r`n$body$Tail`r`n# SIG # Begin signature block`r`n# MIIx`r`n")
      $path
    }
  }

  It 'reads the version and each path with its SHA-256, a signature block after it included' {
    $read = Read-RpaList (Write-TestList @("$($script:Hash)  runner/a.dll", "$($script:Hash)  it''s.txt"))
    $read.Bad | Should -BeFalse
    $read.Version | Should -BeExactly '0.3.0'
    $read.Files.Count | Should -Be 2
    $read.Files["it's.txt"] | Should -BeExactly $script:Hash
    # Looked up as Windows names files: in any letter case.
    $read.Files['RUNNER/A.DLL'] | Should -BeExactly $script:Hash
  }

  It 'refuses <Why>' -ForEach @(
    @{ Why = 'a path twice'; Entries = @("$('ab' * 32)  a.txt", "$('cd' * 32)  a.txt") }
    @{ Why = 'a path twice in another letter case'; Entries = @("$('ab' * 32)  a.txt", "$('cd' * 32)  A.TXT") }
    @{ Why = 'a .. part'; Entries = @("$('ab' * 32)  runner/../a.txt") }
    @{ Why = 'a path that ends in ..'; Entries = @("$('ab' * 32)  runner/..") }
    @{ Why = 'a . part'; Entries = @("$('ab' * 32)  ./a.txt") }
    @{ Why = 'an empty part'; Entries = @("$('ab' * 32)  runner//a.txt") }
    @{ Why = 'a path that ends in /'; Entries = @("$('ab' * 32)  runner/") }
    @{ Why = 'an absolute path'; Entries = @("$('ab' * 32)  /etc/a.txt") }
    @{ Why = 'a drive'; Entries = @("$('ab' * 32)  C:a.txt") }
    @{ Why = 'a backslash'; Entries = @("$('ab' * 32)  runner\a.txt") }
    @{ Why = 'an upper-case SHA-256'; Entries = @("$('AB' * 32)  a.txt") }
    @{ Why = 'a short SHA-256'; Entries = @("$('ab' * 31)  a.txt") }
    @{ Why = 'one space between'; Entries = @("$('ab' * 32) a.txt") }
    @{ Why = 'a quote not doubled'; Entries = @("$('ab' * 32)  it's.txt") }
  ) {
    (Read-RpaList (Write-TestList $Entries)).Bad | Should -BeTrue
  }

  It 'refuses a list without its Files key, without its version, with code in it, or with a character other than ASCII' {
    (Read-RpaList (Write-TestList @() "@{`r`n  Version = '0.3.0'" '}')).Bad | Should -BeTrue
    (Read-RpaList (Write-TestList @("$('ab' * 32)  a.txt") "@{`r`n  Files = @(")).Bad | Should -BeTrue
    (Read-RpaList (Write-TestList @("$('ab' * 32)  a.txt") "@{`r`n  Version = '0.3.0'`r`n  Files = @(`r`n    (Get-Date)")).Bad | Should -BeTrue
    (Read-RpaList (Write-TestList @("$('ab' * 32)  a.txt") "Remove-Item x`r`n@{`r`n  Version = '0.3.0'`r`n  Files = @(")).Bad | Should -BeTrue
    (Read-RpaList (Write-TestList @("$('ab' * 32)  caf$([char]0xE9).txt"))).Bad | Should -BeTrue
    (Read-RpaList (Write-TestList @("$('ab' * 32)  a.txt") -Tail "  )`r`n}`r`n`$x = 1")).Bad | Should -BeTrue
    # An empty list is a list.
    (Read-RpaList (Write-TestList @())).Bad | Should -BeFalse
  }

  # Import-PowerShellDataFile refuses a data file of this size; the installer reads lists with its own parser.
  It 'reads a list of 3,000 files, which Import-PowerShellDataFile refuses' {
    $entries = @(for ($i = 0; $i -lt 3000; $i++) { '{0}  dir{1}/file{2}.txt' -f ('ab' * 32), ($i % 40), $i })
    $path = Write-TestList $entries
    $time = Measure-Command { $read = Read-RpaList $path }
    $read.Bad | Should -BeFalse
    $read.Files.Count | Should -Be 3000
    $time.TotalSeconds | Should -BeLessThan 20
    { Import-PowerShellDataFile -LiteralPath $path } | Should -Throw
  }
}

Describe 'Get-RpaFilesRefusal' {
  It 'accepts a package whose files are those its lists name, with the browser or without' {
    Get-RpaFilesRefusal (New-TestPackage -Browser) $null $null '0.3.0' | Should -BeNullOrEmpty
    Get-RpaFilesRefusal (New-TestPackage) $null $null '0.3.0' | Should -BeNullOrEmpty
    Get-RpaFilesRefusal (New-TestPackage -Browser) $script:A (New-Reader (New-Signature $script:A)) '0.3.0' | Should -BeNullOrEmpty
  }

  It 'lists every file of each part with its SHA-256, and nothing of the other part' {
    $package = New-TestPackage -Browser
    $own = Read-RpaList (Join-Path $package 'files.psd1')
    @($own.Files.Keys | Sort-Object) | Should -BeExactly @('Install-Rpa.ps1', 'it''s.txt', 'licenses/a-1.0/LICENSE.txt', 'release.json', 'rpa.cmd', 'RpaInstall.psd1', 'runner/native.dll', 'runner/policy.example.json', 'runner/RpaRunner.exe', 'scripts/rpa.ps1', 'Uninstall-Rpa.ps1', 'VERSION' | Sort-Object)
    $own.Files['runner/native.dll'] | Should -BeExactly (Get-RpaFileHash (Join-RpaPath $package 'runner/native.dll'))
    $browser = Read-RpaList (Join-RpaPath $package 'browser/files.psd1')
    @($browser.Files.Keys | Sort-Object) | Should -BeExactly @('browser/host/host.mjs', 'browser/ms-playwright/chromium-1/chrome.exe', 'browser/node.exe', 'browser/VERSION', 'scripts/start-browser.ps1' | Sort-Object)
  }

  It 'refuses <Why>' -ForEach @(
    @{ Why = 'a changed browser file'; Text = 'HashDiffers'; Change = { param($P) [IO.File]::WriteAllText((Join-RpaPath $P 'browser/host/host.mjs'), 'changed'); Join-RpaPath $P 'browser/host/host.mjs' } }
    @{ Why = 'a changed data file'; Text = 'HashDiffers'; Change = { param($P) [IO.File]::WriteAllText((Join-RpaPath $P 'runner/policy.example.json'), '{}'); Join-RpaPath $P 'runner/policy.example.json' } }
    @{ Why = 'a file no list names'; Text = 'Unlisted'; Change = { param($P) [IO.File]::WriteAllText((Join-RpaPath $P 'browser/ms-playwright/chromium-1/version.dll'), 'x'); Join-RpaPath $P 'browser/ms-playwright/chromium-1/version.dll' } }
    @{ Why = 'a list beside the lists'; Text = 'Unlisted'; Change = { param($P) [IO.File]::WriteAllText((Join-RpaPath $P 'browser/files2.psd1'), 'x'); Join-RpaPath $P 'browser/files2.psd1' } }
    @{ Why = 'a missing file'; Text = 'ListedMissing'; Change = { param($P) Remove-Item -LiteralPath (Join-RpaPath $P 'browser/node.exe'); Join-RpaPath $P 'browser/node.exe' } }
    @{ Why = 'an empty folder no list implies'; Text = 'FolderUnlisted'; Change = { param($P) [void][IO.Directory]::CreateDirectory((Join-RpaPath $P 'runner/plugins')); Join-RpaPath $P 'runner/plugins' } }
    @{ Why = 'a missing browser list'; Text = 'ListMissing'; Change = { param($P) Remove-Item -LiteralPath (Join-RpaPath $P 'browser/files.psd1'); Join-RpaPath $P 'browser/files.psd1' } }
    @{ Why = 'a missing list'; Text = 'ListMissing'; Change = { param($P) Remove-Item -LiteralPath (Join-RpaPath $P 'files.psd1'); Join-RpaPath $P 'files.psd1' } }
  ) {
    $package = New-TestPackage -Browser
    $file = & $Change $package
    Get-RpaFilesRefusal $package $null $null '0.3.0' | Should -BeExactly (Format-RpaText $Text @($file))
  }

  It 'refuses a list that names a file of the other part, names itself, or is of another version' {
    $package = New-TestPackage -Browser
    $list = Join-RpaPath $package 'files.psd1'
    $text = [IO.File]::ReadAllText($list)
    [IO.File]::WriteAllText($list, $text.Replace('  Files = @(', ("  Files = @(`r`n    '{0}  browser/node.exe'" -f (Get-RpaFileHash (Join-RpaPath $package 'browser/node.exe')))))
    Get-RpaFilesRefusal $package $null $null '0.3.0' | Should -BeExactly (Format-RpaText 'ListBad' @($list))
    [IO.File]::WriteAllText($list, $text.Replace('  Files = @(', ("  Files = @(`r`n    '{0}  files.psd1'" -f ('ab' * 32))))
    Get-RpaFilesRefusal $package $null $null '0.3.0' | Should -BeExactly (Format-RpaText 'ListBad' @($list))
    [IO.File]::WriteAllText($list, $text)
    Get-RpaFilesRefusal $package $null $null '0.3.1' | Should -BeExactly (Format-RpaText 'ListVersion' @($list, '0.3.0', '0.3.1'))
  }

  It 'refuses, when the package must be signed, a list that is not signed or is signed by another publisher' {
    $package = New-TestPackage -Browser
    $list = Join-RpaPath $package 'browser/files.psd1'
    Get-RpaFilesRefusal $package $script:A (New-Reader (New-Signature $script:A) @{ 'browser/files.psd1' = (New-Signature $script:B) }) '0.3.0' |
      Should -BeExactly (Format-RpaText 'OtherPublisher' @($list, (Format-RpaPublisher $script:B), (Format-RpaPublisher $script:A)))
    Get-RpaFilesRefusal $package $script:A (New-Reader $script:Unsigned) '0.3.0' | Should -BeExactly (Format-RpaText 'NotSigned' @((Join-RpaPath $package 'files.psd1'), (Format-RpaPublisher $script:A)))
    # Not asked when the package need not be signed.
    Get-RpaFilesRefusal $package $null (New-Reader $script:Unsigned) '0.3.0' | Should -BeNullOrEmpty
  }

  It 'refuses a link in the package, before it reads anything through it' {
    $package = New-TestPackage
    $elsewhere = Join-Path $script:Root ('elsewhere-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $elsewhere | Out-Null
    $link = Join-RpaPath $package 'runner/linked'
    try { New-Item -ItemType SymbolicLink -Path $link -Target $elsewhere -ErrorAction Stop | Out-Null }
    catch { Set-ItResult -Skipped -Because "this machine makes no symbolic link here: $($_.Exception.Message)"; return }
    (Get-RpaPackageFiles $package).Links | Should -BeExactly @('runner/linked')
    Get-RpaFilesRefusal $package $null $null '0.3.0' | Should -BeExactly (Format-RpaText 'Link' @($link))
    { Write-RpaLists $package '0.3.0' 'package' } | Should -Throw -ExpectedMessage '*is a link or junction*'
  }
}

# The whole check of Install-Rpa.ps1 and Uninstall-Rpa.ps1, with stand-in readers.
Describe 'Get-RpaPackageVerdict' {
  It 'accepts a package that is not signed, with the notice, when nothing asks for a signature' {
    $package = New-TestPackage -Browser
    $verdict = Get-RpaPackageVerdict $package $null (Join-Path $package 'Install-Rpa.ps1') (New-Reader $script:Unsigned)
    $verdict.Refusal | Should -BeNullOrEmpty
    $verdict.Expected | Should -BeNullOrEmpty
    $verdict.Version | Should -BeExactly '0.3.0'
    $verdict.Summary | Should -BeNullOrEmpty
    $verdict.Notice[0] | Should -Match '^This package is not code-signed'
  }

  It 'accepts a signed package, and says how many programs, scripts and files it checked' {
    $package = New-TestPackage -Browser -Publisher $script:A
    $verdict = Get-RpaPackageVerdict $package $null (Join-Path $package 'Install-Rpa.ps1') (New-Reader (New-Signature $script:A))
    $verdict.Refusal | Should -BeNullOrEmpty
    Test-RpaSamePublisher $verdict.Expected $script:A | Should -BeTrue
    $verdict.Summary | Should -BeExactly ('The 7 programs and scripts of the package and its 2 lists of files are signed by {0}, and each of its 19 files is the one a list names.' -f (Format-RpaPublisher $script:A))
    $plain = New-TestPackage -Publisher $script:A
    (Get-RpaPackageVerdict $plain $script:A (Join-Path $plain 'Install-Rpa.ps1') (New-Reader (New-Signature $script:A))).Summary | Should -Match '^The 6 programs and scripts of the package and its list of files are signed by '
  }

  It 'refuses a signed package with <Why>' -ForEach @(
    @{ Why = 'a program signed by another publisher'; Odd = 'runner/native.dll'; Signature = 'B'; Text = 'OtherPublisher' }
    @{ Why = 'a program that is not signed'; Odd = 'runner/RpaRunner.exe'; Signature = 'unsigned'; Text = 'NotSigned' }
    @{ Why = 'a script changed after it was signed'; Odd = 'scripts/rpa.ps1'; Signature = 'HashMismatch'; Text = 'Changed' }
    @{ Why = 'the browser''s start script signed by another publisher'; Odd = 'scripts/start-browser.ps1'; Signature = 'B'; Text = 'OtherPublisher' }
    @{ Why = 'a list signed by another publisher'; Odd = 'browser/files.psd1'; Signature = 'B'; Text = 'OtherPublisher' }
  ) {
    $package = New-TestPackage -Browser -Publisher $script:A
    $signature = switch ($Signature) { 'B' { New-Signature $script:B } 'unsigned' { $script:Unsigned } default { New-Signature $script:A $Signature } }
    $file = Join-RpaPath $package $Odd
    $verdict = Get-RpaPackageVerdict $package $null (Join-Path $package 'Install-Rpa.ps1') (New-Reader (New-Signature $script:A) @{ $Odd = $signature })
    $values = switch ($Text) { 'OtherPublisher' { @($file, (Format-RpaPublisher $script:B), (Format-RpaPublisher $script:A)) } 'NotSigned' { @($file, (Format-RpaPublisher $script:A)) } default { @($file) } }
    $verdict.Refusal | Should -BeExactly (Format-RpaText $Text $values)
    $verdict.Expected | Should -BeNullOrEmpty
  }

  It 'refuses a package that release.json says is not signed when -Publisher or the installer''s signature says it is' {
    $package = New-TestPackage -Browser
    $script = Join-Path $package 'Install-Rpa.ps1'
    (Get-RpaPackageVerdict $package $script:A $script (New-Reader $script:Unsigned)).Refusal | Should -BeExactly (Format-RpaText 'UnsignedGiven' @((Format-RpaPublisher $script:A)))
    (Get-RpaPackageVerdict $package $null $script (New-Reader (New-Signature $script:A))).Refusal | Should -BeExactly (Format-RpaText 'UnsignedSelf' @($script, (Format-RpaPublisher $script:A)))
  }

  # As the installer's main flow does it: -Publisher, -PublisherRoot and -PublisherIdentity through
  # Get-RpaGivenPublisher (whose refusal stops the run before the package is read), then the verdict.
  It 'pins the publisher given from outside the package: <Why>' -ForEach @(
    @{ Why = 'another Artifact Signing account with the same subject, -Publisher without -PublisherIdentity: refused before the package is read'; Case = 'alone' }
    @{ Why = 'the same package, -PublisherIdentity of the real publisher: refused as another publisher'; Case = 'identity' }
    @{ Why = 'the same package with release.json naming the real publisher: refused as another publisher'; Case = 'lying' }
    @{ Why = 'a private root without an identity: accepted'; Case = 'private' }
  ) {
    # M: another account's certificate, the same subject as A's under the same root, another identity.
    $m = New-RpaPublisher $script:A.Subject '' @('1.3.6.1.4.1.311.97.777777.1.1')
    $private = New-RpaPublisher 'CN=Our own' ('ab' * 32) @()
    $named = $m
    if ($Case -eq 'lying') { $named = $script:A }
    if ($Case -eq 'private') { $named = $private }
    $package = New-TestPackage -Browser -Publisher $named
    $signer = $m
    if ($Case -eq 'private') { $signer = $private }
    # Every file is signed by $signer. For 'alone' and 'identity' the installer itself is not (as when it was changed),
    # so that -Publisher and release.json decide; for 'lying' it is signed by M, and its own signature refuses.
    $read = New-Reader (New-Signature $signer)
    if ($Case -eq 'alone' -or $Case -eq 'identity') { $read = New-Reader (New-Signature $signer) @{ 'Install-Rpa.ps1' = $script:Unsigned } }
    $script = Join-Path $package 'Install-Rpa.ps1'
    switch ($Case) {
      'alone' { $given = Get-RpaGivenPublisher $script:A.Subject '' @() }
      'identity' { $given = Get-RpaGivenPublisher $script:A.Subject '' @($script:Identity) }
      'lying' { $given = Get-RpaGivenPublisher $script:A.Subject '' @($script:Identity) }
      'private' { $given = Get-RpaGivenPublisher 'CN=Our own' ('ab' * 32) @() }
    }
    $refusal = $given.Refusal
    $verdict = $null
    if (-not $refusal) {
      $verdict = Get-RpaPackageVerdict $package $given.Publisher $script $read
      $refusal = $verdict.Refusal
    }
    switch ($Case) {
      'alone' { $refusal | Should -BeExactly (Format-RpaText 'IdentityNeeded' @($script:A.Subject)) }
      'identity' { $refusal | Should -BeExactly (Format-RpaText 'ReleaseOther' @((Format-RpaPublisher $m), '-Publisher', (Format-RpaPublisher $script:A))) }
      'lying' { $refusal | Should -BeExactly (Format-RpaText 'SelfOther' @($script, (Format-RpaPublisher $m), (Format-RpaPublisher $script:A))) }
      'private' {
        $refusal | Should -BeNullOrEmpty
        Test-RpaSamePublisher $verdict.Expected $private | Should -BeTrue
      }
    }
  }

  It 'refuses a package of 0.2.0 or earlier, which has no release.json, with what to run instead' {
    $package = New-TestPackage
    Remove-Item -LiteralPath (Join-Path $package 'release.json')
    (Get-RpaPackageVerdict $package $null (Join-Path $package 'Install-Rpa.ps1') (New-Reader $script:Unsigned)).Refusal | Should -BeExactly (Format-RpaText 'ReleaseMissing' @((Join-Path $package 'release.json')))
    (Format-RpaText 'ReleaseMissing' @('x')) | Should -Match 'install it with the Install-Rpa.ps1 that came in its own zip'
  }

  It 'checks the files of a package that is not signed against its lists all the same' {
    $package = New-TestPackage -Browser
    [IO.File]::WriteAllText((Join-RpaPath $package 'browser/node.exe'), 'changed')
    (Get-RpaPackageVerdict $package $null (Join-Path $package 'Install-Rpa.ps1') (New-Reader $script:Unsigned)).Refusal | Should -BeExactly (Format-RpaText 'HashDiffers' @((Join-RpaPath $package 'browser/node.exe')))
  }
}

Describe 'Get-RpaStepRefusal' {
  BeforeAll {
    function New-Installed([string]$Version, $Publisher) {
      $record = [ordered]@{ version = $Version; user = 'rpa-runner' }
      if ($PSBoundParameters.ContainsKey('Publisher')) { $record.publisher = ConvertTo-RpaPublisherRecord $Publisher }
      $record | ConvertTo-Json -Depth 4 | ConvertFrom-Json
    }
  }

  It 'lets a first install, the same version and a newer one through' {
    Get-RpaStepRefusal $null '0.3.0' $null $false $false | Should -BeNullOrEmpty
    Get-RpaStepRefusal (New-Installed '0.3.0' $script:A) '0.3.0' $script:A $false $false | Should -BeNullOrEmpty
    Get-RpaStepRefusal (New-Installed '0.3.0' $script:A) '0.10.0' $script:A $false $false | Should -BeNullOrEmpty
  }

  It 'refuses an older version unless -AllowDowngrade, and names both versions and the parameter' {
    $text = Get-RpaStepRefusal (New-Installed '0.10.0' $null) '0.9.1' $null $false $false
    $text | Should -BeExactly (Format-RpaText 'Downgrade' @('0.10.0', '0.9.1'))
    $text | Should -Match '-AllowDowngrade'
    Get-RpaStepRefusal (New-Installed '0.10.0' $null) '0.9.1' $null $true $false | Should -BeNullOrEmpty
  }

  It 'refuses, over a signed install, a package that is not signed or is another publisher''s, unless -AllowPublisherChange' {
    $installed = New-Installed '0.3.0' $script:A
    Get-RpaStepRefusal $installed '0.3.1' $null $false $false | Should -BeExactly (Format-RpaText 'PublisherChange' @('0.3.0', (Format-RpaPublisher $script:A), 'is not code-signed'))
    Get-RpaStepRefusal $installed '0.3.1' $script:B $false $false | Should -BeExactly (Format-RpaText 'PublisherChange' @('0.3.0', (Format-RpaPublisher $script:A), ('is signed by ' + (Format-RpaPublisher $script:B))))
    # Another identity of the same subject is another publisher (a certificate profile made again).
    Get-RpaStepRefusal $installed '0.3.1' (New-RpaPublisher $script:A.Subject '' @('1.3.6.1.4.1.311.97.1.2.3')) $false $false | Should -Match '^The installed RPA 0\.3\.0 is signed by '
    Get-RpaStepRefusal $installed '0.3.1' $null $false $true | Should -BeNullOrEmpty
    Get-RpaStepRefusal $installed '0.3.1' $script:B $false $true | Should -BeNullOrEmpty
  }

  It 'lets any package replace an install that recorded no publisher: one made before this check, or of an unsigned package' {
    Get-RpaStepRefusal (New-Installed '0.2.0') '0.3.0' $null $false $false | Should -BeNullOrEmpty
    Get-RpaStepRefusal (New-Installed '0.2.0') '0.3.0' $script:A $false $false | Should -BeNullOrEmpty
    Get-RpaStepRefusal (New-Installed '0.3.0' $null) '0.3.1' $script:B $false $false | Should -BeNullOrEmpty
  }
}

Describe 'The build''s functions (build\RpaBuild.ps1)' {
  It 'writes the version, the SHA-256 of each zip and the publisher''s three values into Get-Rpa.ps1, and changes nothing else' {
    $source = Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Get-Rpa.ps1')
    $hash = 'ab' * 32
    $browserHash = 'cd' * 32
    $made = Get-ReleaseGetRpa $source '0.3.0' $hash $browserHash
    $made | Should -BeExactly ($source.Replace("`$Version = ''", "`$Version = '0.3.0'").Replace("`$PackageSha256 = ''", "`$PackageSha256 = '$hash'").Replace("`$BrowserPackageSha256 = ''", "`$BrowserPackageSha256 = '$browserHash'"))
    $odd = New-RpaPublisher "CN=Example's Publisher, O=Example" '' @($script:Identity, '1.3.6.1.4.1.311.97.2')
    $signed = Get-ReleaseGetRpa $source '0.3.0' $hash $browserHash $odd
    $signed | Should -BeExactly ($made.Replace("`$ReleasePublisher = ''", "`$ReleasePublisher = 'CN=Example''s Publisher, O=Example'").Replace("`$ReleasePublisherRoot = ''", "`$ReleasePublisherRoot = '$(Get-RpaDefaultRoot)'").Replace("`$ReleasePublisherIdentity = ''", "`$ReleasePublisherIdentity = '1.3.6.1.4.1.311.97.123456.1.1,1.3.6.1.4.1.311.97.2'"))
    foreach ($line in "`$ReleasePublisher = ''", "`$ReleasePublisherRoot = ''", "`$ReleasePublisherIdentity = ''", "`$Version = ''") {
      { Get-ReleaseGetRpa ($source.Replace($line, '')) '0.3.0' $hash $browserHash } | Should -Throw -ExpectedMessage "Get-Rpa.ps1 does not hold the line $line exactly once."
    }
    { Get-ReleaseGetRpa $source '0.3.0' $hash $browserHash (New-RpaPublisher "CN=x`nmore" '' @()) } | Should -Throw
    $lower = New-RpaPublisher 'CN=x' '' @()
    $lower.Root = $lower.Root.ToLowerInvariant()
    { Get-ReleaseGetRpa $source '0.3.0' $hash $browserHash $lower } | Should -Throw
    { Get-ReleaseGetRpa $source '0.3.0' $hash $browserHash (New-RpaPublisher 'CN=x' '' @('1.2.3')) } | Should -Throw
    { Get-ReleaseGetRpa ($source + "# caf$([char]0xE9)") '0.3.0' $hash $browserHash } | Should -Throw -ExpectedMessage '*other than ASCII*'
    { Get-ReleaseGetRpa $source '0.3' $hash $browserHash } | Should -Throw
    { Get-ReleaseGetRpa $source '0.3.0' 'abc' $browserHash } | Should -Throw
  }

  It 'writes metadata.json for the dlib with every credential but the Azure CLI''s excluded' {
    $metadata = Get-SigningMetadata 'https://eus.codesigning.azure.net/' 'rpa-signing' 'rpa-public' | ConvertFrom-Json
    $metadata.Endpoint | Should -BeExactly 'https://eus.codesigning.azure.net/'
    $metadata.CodeSigningAccountName | Should -BeExactly 'rpa-signing'
    $metadata.CertificateProfileName | Should -BeExactly 'rpa-public'
    $metadata.ExcludeCredentials | Should -Not -Contain 'AzureCliCredential'
    @($metadata.ExcludeCredentials).Count | Should -Be 9
    foreach ($name in 'EnvironmentCredential', 'ManagedIdentityCredential', 'WorkloadIdentityCredential', 'InteractiveBrowserCredential') { $metadata.ExcludeCredentials | Should -Contain $name }
    { Get-SigningMetadata 'https://example.com/' 'a' 'b' } | Should -Throw
    { Get-SigningMetadata 'https://eus.codesigning.azure.net/' 'a b' 'b' } | Should -Throw
    { Get-SigningMetadata 'https://eus.codesigning.azure.net/' 'a' '' } | Should -Throw
  }

  It 'signs in batches of at most 50 files and 12,000 characters' {
    $files = @(for ($i = 0; $i -lt 120; $i++) { 'C:\rpa-sign\work\package\rpa-windows-x64\runner\file{0:000}.dll' -f $i })
    $batches = @(Get-SigningBatches $files)
    $batches.Count | Should -Be 3
    $batches[0].Count | Should -Be 50
    @($batches | ForEach-Object { $_ }) | Should -BeExactly $files
    $long = @(for ($i = 0; $i -lt 10; $i++) { 'C:\' + ('x' * 3000) + $i })
    # 3,002 characters each: three to a batch.
    @(Get-SigningBatches $long).Count | Should -Be 4
    @(Get-SigningBatches @('C:\one.dll')).Count | Should -Be 1
  }
}

# build\Sign-Package.ps1's three steps, from its functions, with stand-in readers: what it takes, what it refuses, and
# that it writes and packs nothing that is not signed as it must be.
Describe 'Sign-Package.ps1' {
  BeforeAll {
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:BuildDir 'Sign-Package.ps1'), [ref]$null, [ref]$null)
    foreach ($function in $ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.FunctionDefinitionAst] }) { . ([scriptblock]::Create($function.Extent.Text)) }
    # The script's own values, which its functions read.
    $script:PackageName = 'rpa-windows-x64'
    $script:BrowserPackageName = 'rpa-browser-windows-x64'
    $script:installer = $script:InstallerDir

    # What the stage step leaves, made up: the two zips laid out as Stage.ps1 lays them out, their .sha256 files and
    # Get-Rpa.ps1 written for them, each part with its list as Stage.ps1 writes it. -Change runs on the two folders
    # after the lists are written, before they are zipped.
    function New-StagedPackage([scriptblock]$Change = {}, [string]$Version = '0.3.0', $Publisher = $null) {
      $root = Join-Path $script:Root ('staged-' + [guid]::NewGuid().ToString('N'))
      $package = Join-Path $root 'rpa-windows-x64'
      $browser = Join-Path $root 'rpa-browser-windows-x64'
      foreach ($file in 'Install-Rpa.ps1', 'RpaInstall.psd1', 'rpa.cmd', 'runner/RpaRunner.exe', 'runner/native.dll', 'scripts/rpa.ps1', 'licenses/a-1.0/LICENSE.txt') {
        $path = Join-RpaPath $package $file
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path))
        [IO.File]::WriteAllText($path, "Write-Output 'a file of a made-up package'`r`n")
      }
      [IO.File]::WriteAllText((Join-Path $package 'VERSION'), "$Version`r`n")
      [IO.File]::WriteAllText((Join-Path $package 'release.json'), (Get-ReleaseInfo $Version $Publisher))
      foreach ($file in 'browser/VERSION', 'browser/node.exe', 'browser/host/host.mjs', 'scripts/start-browser.ps1') {
        $path = Join-RpaPath $browser $file
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path))
        [IO.File]::WriteAllText($path, 'x')
      }
      $null = Write-RpaLists $package $Version 'package'
      $null = Write-RpaLists $browser $Version 'browser'
      & $Change $package $browser
      $in = Join-Path $root 'in'
      New-Item -ItemType Directory -Path $in | Out-Null
      $zip = Join-Path $in 'rpa-windows-x64.zip'
      $browserZip = Join-Path $in 'rpa-browser-windows-x64.zip'
      [IO.Compression.ZipFile]::CreateFromDirectory($package, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
      [IO.Compression.ZipFile]::CreateFromDirectory($browser, $browserZip, [IO.Compression.CompressionLevel]::Optimal, $false)
      $hash = Get-Sha256 $zip
      $browserHash = Get-Sha256 $browserZip
      [IO.File]::WriteAllText($zip + '.sha256', ('{0}  rpa-windows-x64.zip' -f $hash))
      [IO.File]::WriteAllText($browserZip + '.sha256', ('{0}  rpa-browser-windows-x64.zip' -f $browserHash))
      [IO.File]::WriteAllText((Join-Path $in 'Get-Rpa.ps1'), (Get-ReleaseGetRpa (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $script:InstallerDir 'Get-Rpa.ps1')) $Version $hash $browserHash), [Text.Encoding]::ASCII)
      @{ In = $in; Hash = $hash; BrowserHash = $browserHash; Work = Join-Path $root 'work'; Out = Join-Path $root 'out' }
    }
    $script:Expected = New-RpaPublisher $script:A.Subject '' @()
    $script:Valid = New-Reader (New-Signature $script:A)
    # What signing leaves in a file: more bytes at its end.
    function Set-MadeUpSignature([string[]]$Files) { foreach ($file in $Files) { [IO.File]::AppendAllText($file, "`r`n# SIG # Begin signature block`r`n") } }
    function Get-Listed([string]$Work, [string]$Name) { @([IO.File]::ReadAllLines((Join-Path $Work $Name)) | Where-Object { $_ } | ForEach-Object { Join-Path $Work $_ }) }
    function Invoke-Prepared([scriptblock]$Change = {}) {
      $staged = New-StagedPackage $Change
      Invoke-SignPrepare $staged.In $staged.Work $staged.Hash $staged.BrowserHash $script:Expected $script:Valid 6>$null
      $staged
    }
  }

  It 'checks -Publisher and -PublisherRoot before it reads anything' {
    { Get-SignPublisher "CN=Example`nO=Other" '' } | Should -Throw -ExpectedMessage '-Publisher holds a character other than printable ASCII, or nothing.'
    { Get-SignPublisher '' '' } | Should -Throw
    { Get-SignPublisher 'CN=x' 'abc' } | Should -Throw -ExpectedMessage '-PublisherRoot is abc, not a SHA-256.'
    (Get-SignPublisher 'CN=x' ('ab' * 32)).Root | Should -BeExactly ('AB' * 32)
    (Get-SignPublisher 'CN=x' '').Root | Should -BeExactly (Get-RpaDefaultRoot)
  }

  It '-Prepare unpacks both zips into one folder, keeps the staged lists, and lists the programs and scripts to sign' {
    $staged = Invoke-Prepared
    $listed = @([IO.File]::ReadAllLines((Join-Path $staged.Work 'files.txt')) | Where-Object { $_ } | ForEach-Object { $_.Replace('\', '/') })
    $listed | Should -BeExactly @('package/rpa-windows-x64/Install-Rpa.ps1', 'package/rpa-windows-x64/RpaInstall.psd1', 'package/rpa-windows-x64/runner/RpaRunner.exe', 'package/rpa-windows-x64/runner/native.dll', 'package/rpa-windows-x64/scripts/rpa.ps1', 'package/rpa-windows-x64/scripts/start-browser.ps1')
    Join-Path $staged.Work 'prepared/files.psd1' | Should -Exist
    Join-Path $staged.Work 'prepared/browser-files.psd1' | Should -Exist
    Join-RpaPath $staged.Work 'package/rpa-windows-x64/browser/node.exe' | Should -Exist
  }

  It '-Prepare refuses <Why>, and leaves no work folder when it stops before unpacking' -ForEach @(
    @{ Why = 'a zip of another SHA-256'; Expect = '*has the SHA-256*'; Kept = $false; Do = { param($S) $S.Hash = 'ab' * 32 } }
    @{ Why = 'a .sha256 file that names another SHA-256'; Expect = '*.sha256 does not name the SHA-256*'; Kept = $false; Do = { param($S) [IO.File]::WriteAllText((Join-Path $S.In 'rpa-windows-x64.zip.sha256'), ('{0}  rpa-windows-x64.zip' -f ('ab' * 32))) } }
    @{ Why = 'one more file'; Expect = '*not exactly*'; Kept = $false; Do = { param($S) [IO.File]::WriteAllText((Join-Path $S.In 'extra.dll'), 'x') } }
    @{ Why = 'a Get-Rpa.ps1 that is not this checkout''s'; Expect = '*Get-Rpa.ps1 is not the one Stage.ps1 writes from this checkout for these zips*'; Kept = $true; Do = { param($S) Add-Content -LiteralPath (Join-Path $S.In 'Get-Rpa.ps1') -Value '# changed' } }
  ) {
    $staged = New-StagedPackage
    & $Do $staged
    { Invoke-SignPrepare $staged.In $staged.Work $staged.Hash $staged.BrowserHash $script:Expected $script:Valid 6>$null } | Should -Throw -ExpectedMessage $Expect
    Test-Path -LiteralPath $staged.Work | Should -Be $Kept
  }

  It '-Prepare refuses a package that says it is signed, a release.json of another version, and files that are not those its lists name' {
    $staged = New-StagedPackage -Publisher $script:A
    { Invoke-SignPrepare $staged.In $staged.Work $staged.Hash $staged.BrowserHash $script:Expected $script:Valid 6>$null } | Should -Throw -ExpectedMessage '*release.json is not the one Stage.ps1 writes for an unsigned package of version 0.3.0.'
    $staged = New-StagedPackage { param($Package) [IO.File]::WriteAllText((Join-Path $Package 'release.json'), (Get-ReleaseInfo '0.2.9' $null)) }
    { Invoke-SignPrepare $staged.In $staged.Work $staged.Hash $staged.BrowserHash $script:Expected $script:Valid 6>$null } | Should -Throw -ExpectedMessage '*is the record of version 0.2.9*'
    $staged = New-StagedPackage { param($Package, $Browser) [IO.File]::WriteAllText((Join-RpaPath $Browser 'browser/host/host.mjs'), 'changed') }
    { Invoke-SignPrepare $staged.In $staged.Work $staged.Hash $staged.BrowserHash $script:Expected $script:Valid 6>$null } | Should -Throw -ExpectedMessage '*not what its lists of files say*host.mjs is not the file the package''s list names*'
    $staged = New-StagedPackage { param($Package) [IO.File]::WriteAllText((Join-RpaPath $Package 'runner/added.txt'), 'x') }
    { Invoke-SignPrepare $staged.In $staged.Work $staged.Hash $staged.BrowserHash $script:Expected $script:Valid 6>$null } | Should -Throw -ExpectedMessage '*added.txt is in no list of the package''s files*'
    $staged = New-StagedPackage { param($Package) $null = Write-RpaLists $Package '0.2.9' 'package' }
    { Invoke-SignPrepare $staged.In $staged.Work $staged.Hash $staged.BrowserHash $script:Expected $script:Valid 6>$null } | Should -Throw -ExpectedMessage '*is the list of version 0.2.9*'
  }

  It '-Seal writes release.json with the publisher''s three values, the identity read from the signatures, and the lists again' {
    $staged = Invoke-Prepared
    Set-MadeUpSignature (Get-Listed $staged.Work 'files.txt')
    Invoke-SignSeal $staged.Work $script:Expected $script:Valid 6>$null
    $package = Join-RpaPath $staged.Work 'package/rpa-windows-x64'
    $release = Read-RpaRelease $package '0.3.0'
    $release.Refusal | Should -BeNullOrEmpty
    Test-RpaSamePublisher $release.Release.Publisher $script:A | Should -BeTrue
    @(Get-Listed $staged.Work 'lists.txt' | ForEach-Object { $_.Substring($staged.Work.Length + 1).Replace('\', '/') }) | Should -BeExactly @('package/rpa-windows-x64/files.psd1', 'package/rpa-windows-x64/browser/files.psd1')
    # The lists name the signed files as they are now.
    Get-RpaFilesRefusal $package $null $null '0.3.0' | Should -BeNullOrEmpty
  }

  It '-Seal refuses <Why>, and writes nothing' -ForEach @(
    @{ Why = 'a program that is not signed'; Expect = '*RpaRunner.exe is not code-signed*'; Reader = 'unsigned'; Change = {} }
    @{ Why = 'a signature without a timestamp'; Expect = '*native.dll is signed without a timestamp*'; Reader = 'untimed'; Change = {} }
    @{ Why = 'a signature of another publisher'; Expect = '*rpa.ps1 is signed by CN=Someone Else*'; Reader = 'other'; Change = {} }
    @{ Why = 'a signature with another identity'; Expect = '*carries other Artifact Signing identities*'; Reader = 'identity'; Change = {} }
    @{ Why = 'a certificate without an identity'; Expect = '*without an Artifact Signing identity*'; Reader = 'none'; Change = {} }
    @{ Why = 'a file that is not to be signed, changed'; Expect = '*licenses/a-1.0/LICENSE.txt was changed after -Prepare*'; Reader = 'valid'; Change = { param($P) [IO.File]::AppendAllText((Join-RpaPath $P 'licenses/a-1.0/LICENSE.txt'), 'x') } }
    @{ Why = 'a browser file changed'; Expect = '*browser/node.exe was changed after -Prepare*'; Reader = 'valid'; Change = { param($P) [IO.File]::AppendAllText((Join-RpaPath $P 'browser/node.exe'), 'x') } }
    @{ Why = 'a file added'; Expect = '*runner/added.json was not in the package*'; Reader = 'valid'; Change = { param($P) [IO.File]::WriteAllText((Join-RpaPath $P 'runner/added.json'), '{}') } }
    @{ Why = 'a file removed'; Expect = '*rpa.cmd was removed after -Prepare*'; Reader = 'valid'; Change = { param($P) Remove-Item -LiteralPath (Join-RpaPath $P 'rpa.cmd') } }
    @{ Why = 'a program added'; Expect = '*are no longer those*'; Reader = 'valid'; Change = { param($P) [IO.File]::WriteAllText((Join-RpaPath $P 'runner/added.dll'), 'x') } }
  ) {
    $staged = Invoke-Prepared
    $package = Join-RpaPath $staged.Work 'package/rpa-windows-x64'
    $before = [IO.File]::ReadAllText((Join-Path $package 'release.json'))
    Set-MadeUpSignature (Get-Listed $staged.Work 'files.txt')
    & $Change $package
    $reader = switch ($Reader) {
      'valid' { $script:Valid }
      'unsigned' { New-Reader (New-Signature $script:A) @{ 'runner/RpaRunner.exe' = $script:Unsigned } }
      'untimed' { New-Reader (New-Signature $script:A) @{ 'runner/native.dll' = (New-Signature $script:A 'Valid' $false) } }
      'other' { New-Reader (New-Signature $script:A) @{ 'scripts/rpa.ps1' = (New-Signature $script:B) } }
      'identity' { New-Reader (New-Signature $script:A) @{ 'scripts/rpa.ps1' = (New-Signature (New-RpaPublisher $script:A.Subject '' @($script:Identity, '1.3.6.1.4.1.311.97.7'))) } }
      'none' { New-Reader (New-Signature (New-RpaPublisher $script:A.Subject '' @())) }
    }
    { Invoke-SignSeal $staged.Work $script:Expected $reader 6>$null } | Should -Throw -ExpectedMessage $Expect
    [IO.File]::ReadAllText((Join-Path $package 'release.json')) | Should -BeExactly $before
    Join-Path $staged.Work 'lists.txt' | Should -Not -Exist
  }

  It '-Pack checks everything again, and writes the zips, laid out as staged, and Get-Rpa.ps1 with the publisher' {
    $staged = Invoke-Prepared
    Set-MadeUpSignature (Get-Listed $staged.Work 'files.txt')
    Invoke-SignSeal $staged.Work $script:Expected $script:Valid 6>$null
    Set-MadeUpSignature (Get-Listed $staged.Work 'lists.txt')
    Invoke-SignPack $staged.Work $staged.Out $script:Expected $script:Valid 6>$null
    foreach ($name in 'rpa-windows-x64.zip', 'rpa-windows-x64.zip.sha256', 'rpa-browser-windows-x64.zip', 'rpa-browser-windows-x64.zip.sha256', 'Get-Rpa.ps1') { Join-Path $staged.Out $name | Should -Exist }
    $archive = [IO.Compression.ZipFile]::OpenRead((Join-Path $staged.Out 'rpa-windows-x64.zip'))
    try { $entries = @($archive.Entries | ForEach-Object { $_.FullName }) } finally { $archive.Dispose() }
    $entries | Should -Contain 'rpa-windows-x64/files.psd1'
    $entries | Should -Contain 'rpa-windows-x64/release.json'
    @($entries | Where-Object { $_ -like 'rpa-windows-x64/browser/*' -or $_ -eq 'rpa-windows-x64/scripts/start-browser.ps1' }).Count | Should -Be 0
    $archive = [IO.Compression.ZipFile]::OpenRead((Join-Path $staged.Out 'rpa-browser-windows-x64.zip'))
    try { $browserEntries = @($archive.Entries | ForEach-Object { $_.FullName } | Sort-Object) } finally { $archive.Dispose() }
    $browserEntries | Should -BeExactly @('browser/files.psd1', 'browser/host/host.mjs', 'browser/node.exe', 'browser/VERSION', 'scripts/start-browser.ps1' | Sort-Object)
    $getRpa = [IO.File]::ReadAllText((Join-Path $staged.Out 'Get-Rpa.ps1'))
    $getRpa | Should -Match ([regex]::Escape(("`$ReleasePublisher = '{0}'" -f $script:A.Subject)))
    $getRpa | Should -Match ([regex]::Escape(("`$ReleasePublisherRoot = '{0}'" -f (Get-RpaDefaultRoot))))
    $getRpa | Should -Match ([regex]::Escape(("`$ReleasePublisherIdentity = '{0}'" -f $script:Identity)))
    $getRpa | Should -Match ([regex]::Escape(("`$PackageSha256 = '{0}'" -f (Get-Sha256 (Join-Path $staged.Out 'rpa-windows-x64.zip')))))
  }

  It '-Pack refuses <Why>, and packs nothing' -ForEach @(
    @{ Why = 'a list without a timestamp'; Expect = '*files.psd1 is signed without a timestamp*'; Do = { param($W) New-Reader (New-Signature $script:A) @{ 'browser/files.psd1' = (New-Signature $script:A 'Valid' $false) } } }
    @{ Why = 'a list that is not signed'; Expect = '*files.psd1 is not code-signed*'; Do = { param($W) New-Reader (New-Signature $script:A) @{ '/files.psd1' = $script:Unsigned } } }
    @{ Why = 'a list that names another hash'; Expect = '*native.dll is not the file the package''s list names*'; Do = { param($W) [IO.File]::AppendAllText((Join-RpaPath $W 'package/rpa-windows-x64/runner/native.dll'), 'x'); $script:Valid } }
    @{ Why = 'a release.json of another publisher'; Expect = '*release.json does not say the package is signed by*'; Do = { param($W) [IO.File]::WriteAllText((Join-RpaPath $W 'package/rpa-windows-x64/release.json'), (Get-ReleaseInfo '0.3.0' $script:B)); $script:Valid } }
    @{ Why = 'a release.json that says it is not signed'; Expect = '*release.json does not say the package is signed by*'; Do = { param($W) [IO.File]::WriteAllText((Join-RpaPath $W 'package/rpa-windows-x64/release.json'), (Get-ReleaseInfo '0.3.0' $null)); $script:Valid } }
    @{ Why = 'a release.json of another version'; Expect = '*is the record of version 0.2.9*'; Do = { param($W) [IO.File]::WriteAllText((Join-RpaPath $W 'package/rpa-windows-x64/release.json'), (Get-ReleaseInfo '0.2.9' $script:A)); $script:Valid } }
  ) {
    $staged = Invoke-Prepared
    Set-MadeUpSignature (Get-Listed $staged.Work 'files.txt')
    Invoke-SignSeal $staged.Work $script:Expected $script:Valid 6>$null
    Set-MadeUpSignature (Get-Listed $staged.Work 'lists.txt')
    $reader = & $Do $staged.Work
    { Invoke-SignPack $staged.Work $staged.Out $script:Expected $reader 6>$null } | Should -Throw -ExpectedMessage $Expect
    Test-Path -LiteralPath $staged.Out | Should -BeFalse
  }
}

# A small package signed with certificates made here, which this machine trusts while the tests run: the installer
# runs as far as its plan (both browser switches, which the plan refuses) when the signatures hold, and refuses before
# it loads anything when they do not. Needs an administrator on Windows (the machine's certificate stores, and the
# folder below Program Files the installer checks its copy of the package in).
Describe 'With real signatures' {
  BeforeAll {
    $script:RanToThePlan = '-WithBrowser and -NoBrowser cannot be used together: -WithBrowser adds the browser, -NoBrowser leaves it out or removes it. Choose one.'
    $script:Trusted = @()
    $script:Certs = @{}
    if ($env:OS -eq 'Windows_NT' -and ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
      $tag = [guid]::NewGuid().ToString('N').Substring(0, 8)
      foreach ($name in 'A', 'B', 'C') {
        $script:Certs[$name] = New-SelfSignedCertificate -Type Custom -KeyUsage DigitalSignature -Subject ('CN=RPA test {0} {1}' -f $name, $tag) -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddDays(1) `
          -TextExtension @(('2.5.29.37={{text}}1.3.6.1.5.5.7.3.3,1.3.6.1.4.1.311.97.1.0,1.3.6.1.4.1.311.97.990002.{0}' -f [int][char]$name))
      }
      # C is not trusted here: its signatures are not valid.
      foreach ($storeName in 'Root', 'TrustedPublisher') {
        $store = New-Object Security.Cryptography.X509Certificates.X509Store ($storeName, 'LocalMachine')
        $store.Open('ReadWrite')
        try {
          foreach ($cert in $script:Certs['A'], $script:Certs['B']) {
            $store.Add((New-Object Security.Cryptography.X509Certificates.X509Certificate2 (, $cert.Export('Cert'))))
            $script:Trusted += @{ Store = $storeName; Thumbprint = $cert.Thumbprint }
          }
        } finally { $store.Close() }
      }
      $script:Area = Join-Path ([IO.Path]::GetTempPath()) ('rpa-signed-' + [guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Path $script:Area | Out-Null
      $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      & icacls.exe $script:Area /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*$($me):(OI)(CI)F" | Out-Null
      # A program made here, so that it carries no signature of its own.
      $script:Program = Join-Path $script:Area 'Tool.exe'
      Add-Type -TypeDefinition 'public static class RpaSignedTool { public static void Main() { } }' -OutputAssembly $script:Program -OutputType ConsoleApplication
    }
    $script:ModuleFiles = @('RpaInstall.psd1', 'RpaInstall.Plan.ps1', 'RpaInstall.SignIn.ps1', 'RpaInstall.Machine.ps1')

    function Get-TestPublisher($Cert) { New-RpaPublisher $Cert.Subject (Get-TestSha256 $Cert.RawData) (Get-RpaCertificateIdentities $Cert) }
    function Set-TestSignatures([string[]]$Files, $Cert) {
      foreach ($file in $Files) {
        $signature = Set-AuthenticodeSignature -LiteralPath $file -Certificate $Cert -HashAlgorithm SHA256
        if ($Cert -ne $script:Certs['C'] -and $signature.Status -ne 'Valid') { throw "$file was not signed: $($signature.Status) $($signature.StatusMessage)" }
      }
    }
    # A package: the installer, the uninstaller, the module, a start script and the program, the browser's part, its
    # VERSION and release.json (signed by -Cert's publisher, or not signed), each program and script, then each list,
    # signed with -Cert (none: not signed).
    function New-SignedPackage($Cert, [switch]$SayUnsigned) {
      $package = Join-Path (Join-Path $script:Area ([guid]::NewGuid().ToString('N'))) 'rpa-windows-x64'
      New-Item -ItemType Directory -Path $package, (Join-Path $package 'scripts'), (Join-Path $package 'runner'), (Join-Path $package 'browser\host') | Out-Null
      Copy-Item -LiteralPath (@('Install-Rpa.ps1', 'Uninstall-Rpa.ps1') + $script:ModuleFiles | ForEach-Object { Join-Path $script:InstallerDir $_ }) -Destination $package
      Copy-Item -LiteralPath (Join-Path (Join-Path $script:InstallerDir 'scripts') 'start-loop.ps1') -Destination (Join-Path $package 'scripts')
      Copy-Item -LiteralPath $script:Program -Destination (Join-Path $package 'runner')
      [IO.File]::WriteAllText((Join-Path $package 'browser\host\host.mjs'), 'export {}')
      Copy-Item -LiteralPath $script:Program -Destination (Join-Path $package 'browser\node.exe')
      [IO.File]::WriteAllText((Join-Path $package 'scripts\start-browser.ps1'), "Write-Output 'start'`r`n")
      [IO.File]::WriteAllText((Join-Path $package 'VERSION'), "0.3.0`r`n")
      $publisher = $null
      if ($Cert -and -not $SayUnsigned) { $publisher = Get-TestPublisher $Cert }
      [IO.File]::WriteAllText((Join-Path $package 'release.json'), (Get-ReleaseInfo '0.3.0' $publisher))
      if ($Cert) { Set-TestSignatures (Get-RpaCodeFiles $package (Get-RpaPackageFiles $package).Files) $Cert }
      $lists = @(Write-RpaLists $package '0.3.0')
      if ($Cert) { Set-TestSignatures $lists $Cert }
      $package
    }
    function Invoke-SignedInstaller([string]$Package, [string[]]$More = @(), [string]$Script = 'Install-Rpa.ps1') {
      $global:LASTEXITCODE = 0
      $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Package $Script) -WithBrowser -NoBrowser -AllowFromAnyAddress @More)
      @{ Output = $output; Text = ($output -join "`n"); ExitCode = $LASTEXITCODE; Copy = (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'RPA package check')) }
    }
  }

  AfterAll {
    foreach ($entry in $script:Trusted) {
      $store = New-Object Security.Cryptography.X509Certificates.X509Store ($entry.Store, 'LocalMachine')
      $store.Open('ReadWrite')
      try { foreach ($found in @($store.Certificates.Find('FindByThumbprint', $entry.Thumbprint, $false))) { $store.Remove($found) } } finally { $store.Close() }
    }
    foreach ($cert in $script:Certs.Values) { Remove-Item -LiteralPath ('Cert:\CurrentUser\My\' + $cert.Thumbprint) -DeleteKey -ErrorAction SilentlyContinue }
    if ($script:Area -and (Test-Path -LiteralPath $script:Area)) { & cmd.exe /d /c ('rd /s /q "{0}"' -f $script:Area) | Out-Null }
  }

  It 'installs a package signed by the publisher, with and without -Publisher, and removes its copy of the package' -Skip:(-not $CanSign) {
    $package = New-SignedPackage $script:Certs['A']
    $publisher = Get-TestPublisher $script:Certs['A']
    $run = Invoke-SignedInstaller $package @('-Publisher', $script:Certs['A'].Subject, '-PublisherRoot', $publisher.Root, '-PublisherIdentity', ($publisher.Identities -join ','))
    $run.Text | Should -Not -Match 'not code-signed'
    $run.Output | Should -Contain ('The 8 programs and scripts of the package and its 2 lists of files are signed by {0}, and each of its 15 files is the one a list names.' -f (Format-RpaPublisher $publisher))
    $run.Output | Should -Contain $script:RanToThePlan
    $run.Copy | Should -BeFalse
    (Invoke-SignedInstaller $package).Output | Should -Contain $script:RanToThePlan
  }

  It 'refuses a package signed by another publisher than -Publisher names' -Skip:(-not $CanSign) {
    $package = New-SignedPackage $script:Certs['B']
    $a = Get-TestPublisher $script:Certs['A']
    $run = Invoke-SignedInstaller $package @('-Publisher', $a.Subject, '-PublisherRoot', $a.Root, '-PublisherIdentity', ($a.Identities -join ','))
    $run.Output | Should -Contain (Format-RpaText 'SelfOther' @((Join-Path $package 'Install-Rpa.ps1'), (Format-RpaPublisher (Get-TestPublisher $script:Certs['B'])), (Format-RpaPublisher $a)))
    $run.Output | Should -Not -Contain $script:RanToThePlan
    $run.Output[-1] | Should -BeExactly 'Nothing was changed.'
    $run.ExitCode | Should -Be 1
  }

  It 'refuses a signed package with one program replaced by an unsigned one, or signed by another publisher' -Skip:(-not $CanSign) {
    $package = New-SignedPackage $script:Certs['A']
    $tool = Join-Path (Join-Path $package 'runner') 'Tool.exe'
    Copy-Item -LiteralPath $script:Program -Destination $tool -Force
    $run = Invoke-SignedInstaller $package
    $run.Output | Should -Contain (Format-RpaText 'NotSigned' @($tool, (Format-RpaPublisher (Get-TestPublisher $script:Certs['A']))))
    $run.ExitCode | Should -Be 1
    $run.Copy | Should -BeFalse
    Set-TestSignatures @($tool) $script:Certs['B']
    (Invoke-SignedInstaller $package).Output | Should -Contain (Format-RpaText 'OtherPublisher' @($tool, (Format-RpaPublisher (Get-TestPublisher $script:Certs['B'])), (Format-RpaPublisher (Get-TestPublisher $script:Certs['A']))))
  }

  It 'refuses a signed package whose list was changed after it was signed' -Skip:(-not $CanSign) {
    $package = New-SignedPackage $script:Certs['A']
    $list = Join-Path $package 'browser\files.psd1'
    [IO.File]::WriteAllText($list, [IO.File]::ReadAllText($list).Replace('  Version =', "  # changed`r`n  Version ="))
    (Invoke-SignedInstaller $package).Output | Should -Contain (Format-RpaText 'Changed' @($list))
  }

  It 'refuses a signed package whose release.json was changed to say it is not signed' -Skip:(-not $CanSign) {
    $package = New-SignedPackage $script:Certs['A'] -SayUnsigned
    $run = Invoke-SignedInstaller $package
    $run.Output | Should -Contain (Format-RpaText 'UnsignedSelf' @((Join-Path $package 'Install-Rpa.ps1'), (Format-RpaPublisher (Get-TestPublisher $script:Certs['A']))))
    $run.ExitCode | Should -Be 1
  }

  It 'refuses an unsigned package when -Publisher names a publisher' -Skip:(-not $CanSign) {
    $package = New-SignedPackage $null
    $a = Get-TestPublisher $script:Certs['A']
    $run = Invoke-SignedInstaller $package @('-Publisher', $a.Subject, '-PublisherRoot', $a.Root, '-PublisherIdentity', ($a.Identities -join ','))
    $run.Output | Should -Contain (Format-RpaText 'UnsignedGiven' @((Format-RpaPublisher $a)))
    $run.ExitCode | Should -Be 1
    # Under the Artifact Signing root, -Publisher alone is refused before the package is read.
    $run = Invoke-SignedInstaller $package @('-Publisher', $a.Subject)
    $run.Output | Should -Contain (Format-RpaText 'IdentityNeeded' @($a.Subject))
    $run.Output[-1] | Should -BeExactly 'Nothing was changed.'
    $run.ExitCode | Should -Be 1
  }

  It 'refuses a package signed with a certificate this machine does not trust, and says how to trust a root' -Skip:(-not $CanSign) {
    $package = New-SignedPackage $script:Certs['C']
    $run = Invoke-SignedInstaller $package
    $prefix = (Format-RpaText 'Untrusted' @((Join-Path $package 'Install-Rpa.ps1'), 'X')).Split('(')[0]
    @($run.Output | Where-Object { $_.StartsWith($prefix) }).Count | Should -Be 1
    $run.ExitCode | Should -Be 1
  }

  It 'installs an unsigned package with the notice, and checks its files all the same' -Skip:(-not $CanSign) {
    $package = New-SignedPackage $null
    $run = Invoke-SignedInstaller $package
    $run.Text | Should -Match 'This package is not code-signed'
    $run.Output | Should -Contain $script:RanToThePlan
    [IO.File]::WriteAllText((Join-Path $package 'browser\node.exe'), 'changed')
    (Invoke-SignedInstaller $package).Output | Should -Contain (Format-RpaText 'HashDiffers' @((Join-Path $package 'browser\node.exe')))
  }

  # Refused before its module is loaded, so nothing is removed from the machine the tests run on.
  It 'Uninstall-Rpa.ps1 run from a package checks it as the installer does' -Skip:(-not $CanSign) {
    $package = New-SignedPackage $script:Certs['A']
    [IO.File]::WriteAllText((Join-Path $package 'runner\added.json'), '{}')
    $global:LASTEXITCODE = 0
    $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $package 'Uninstall-Rpa.ps1'))
    $LASTEXITCODE | Should -Be 1
    $output | Should -Contain (Format-RpaText 'Unlisted' @((Join-Path $package 'runner\added.json')))
    $output[-1] | Should -BeExactly 'Nothing was changed.'
  }

  It 'New-RpaStaging copies the package into a folder only SYSTEM and Administrators can change, and Remove-RpaStaging removes it' -Skip:(-not $CanSign) {
    $package = New-SignedPackage $null
    $staging = New-RpaStaging $package
    try {
      $staging.Refusal | Should -BeNullOrEmpty
      (Split-Path -Parent $staging.Root) | Should -BeExactly (Join-Path $env:ProgramFiles 'RPA package check')
      $acl = Get-Acl -LiteralPath $staging.Root
      $acl.AreAccessRulesProtected | Should -BeTrue
      @($acl.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique) | Should -BeExactly @('S-1-5-18', 'S-1-5-32-544')
      @((Get-RpaPackageFiles $staging.Package).Files) | Should -BeExactly @((Get-RpaPackageFiles $package).Files)
    } finally { Remove-RpaStaging $staging }
    Test-Path -LiteralPath $staging.Root | Should -BeFalse
  }
}
