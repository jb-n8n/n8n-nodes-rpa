# Pester tests for the MSI (desktop/installer/msi): how its properties reach Install-Rpa.ps1 -FromMsi, which of them
# stay out of every log, how a release version becomes the MSI's numeric version, and what the MSI's source declares.
# They run anywhere; the desktop workflow's msi job installs, upgrades and uninstalls the real MSI on Windows.
#
#   Invoke-Pester desktop/installer/test

BeforeAll {
  $script:InstallerDir = Split-Path -Parent $PSScriptRoot
  $script:MsiDir = Join-Path $script:InstallerDir 'msi'
  Import-Module (Join-Path $script:InstallerDir 'RpaInstall.psd1') -Force
  . (Join-Path $script:MsiDir 'RpaMsi.Version.ps1')
  [xml]$script:Wxs = Get-Content -Raw -LiteralPath (Join-Path $script:MsiDir 'Rpa.wxs')
  $script:WixNs = @{ w = 'http://wixtoolset.org/schemas/v4/wxs' }
  $script:Properties = InModuleScope RpaInstall { $script:MsiProperties }
  $script:Hidden = InModuleScope RpaInstall { $script:MsiHiddenProperties }
  # The files the MSI reads its secrets from, and the names that once took a secret on its command line, which it refuses.
  $script:SecretFiles = @('ENROLLMENT_TOKEN_FILE', 'PROXY_CREDENTIAL_FILE', 'BOTPASSWORD_FILE')
  $script:Refused = @('ENROLLMENT_TOKEN', 'PROXYUSER', 'PROXYPASSWORD', 'BOTPASSWORD')

  # What the MSI's deferred action writes to the installer's input: NAME=value for each property, in order, joined by ;.
  # -Values holds the values by name; a name it lacks is empty.
  function New-MsiInput([hashtable]$Values = @{}) {
    (@($script:Properties | ForEach-Object { '{0}={1}' -f $_, [string]$Values[$_] }) -join ';')
  }
  function Read-Input([string]$Text) { Read-RpaMsiInput (New-Object IO.StringReader $Text) }
  function Show-Secure([Security.SecureString]$Secure) {
    if (-not $Secure) { return $null }
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  }
  # Made at run time, to look for in messages: no secret is in this file.
  function New-MadeUp([string]$Prefix) { $Prefix + [guid]::NewGuid().ToString('N') }
  # install.json of an install that dials out to RPA Control, and of one n8n connects to.
  $script:Outbound = [pscustomobject]@{ user = 'rpa-fleet'; connection = 'outbound'; mode = 'unattended' }
  $script:Inbound = [pscustomobject]@{ user = 'rpa-runner'; mode = 'unattended' }
}

Describe 'The properties the MSI hands to Install-Rpa.ps1 -FromMsi' {
  It 'are the plan''s, without POOL (the token carries it), the secrets last, the bot user''s password at the end' {
    $script:Properties | Should -Not -Contain 'POOL'
    foreach ($name in 'CONTROL_URL', 'CONTROL_CA', 'MACHINENAME', 'BOTUSER', 'SIGNINMODE', 'WITHBROWSER', 'PROXY', 'RpaEnrollmentToken', 'RpaBotPassword') { $script:Properties | Should -Contain $name }
    $script:Hidden | Should -BeExactly @('RpaEnrollmentToken', 'PROXY', 'RpaProxyUser', 'RpaProxyPassword', 'RpaBotPassword')
    $script:Properties[(-$script:Hidden.Count)..-1] | Should -BeExactly $script:Hidden
    # The names the MSI no longer takes, and the paths of the files, never reach the installer.
    foreach ($name in @($script:Refused) + @($script:SecretFiles)) { $script:Properties | Should -Not -Contain $name }
  }

  # A secret is a private property: its name has a lower-case letter, so no msiexec command line sets it.
  It 'hands each secret but PROXY over in a private property' {
    foreach ($name in $script:Hidden) {
      if ($name -eq 'PROXY') { continue }
      $name | Should -MatchExactly '[a-z]'
    }
    foreach ($name in $script:Properties) {
      if ($script:Hidden -notcontains $name) { $name | Should -MatchExactly '^[A-Z_]+$' }
    }
  }

  # A proxy or CA parameter added to Install-Rpa.ps1 fails this until the MSI has its property.
  It 'has one property for each proxy and CA parameter of Install-Rpa.ps1' {
    $parameters = @(([Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir 'Install-Rpa.ps1'), [ref]$null, [ref]$null)).ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath })
    $route = @{ Proxy = @('PROXY'); ProxyCredential = @('RpaProxyUser', 'RpaProxyPassword'); ProxyCredentialFile = @('RpaProxyUser', 'RpaProxyPassword'); ControlCa = @('CONTROL_CA') }
    @($parameters | Where-Object { $_ -match '^(Proxy|ControlCa)' } | Sort-Object) | Should -BeExactly @($route.Keys | Sort-Object)
    foreach ($names in $route.Values) { foreach ($name in $names) { $script:Properties | Should -Contain $name } }
  }

  It 'reads every property, the secrets as SecureStrings' {
    $token = New-MadeUp 'rpa_et_'
    $password = New-MadeUp 'Pw-'
    $proxy = New-MadeUp 'https://wpad.example.com/proxy.pac?key='
    $proxyUser = New-MadeUp 'CORP\u-'
    $proxyPassword = New-MadeUp 'Px-'
    $read = Read-Input (New-MsiInput @{ CONTROL_URL = 'https://rpa.example.com'; MACHINENAME = 'bot-07'; BOTUSER = 'rpa-fleet'; SIGNINMODE = 'unattended'; WITHBROWSER = '0'
        CONTROL_CA = 'C:\ca\rpa-ca.cer'; RpaEnrollmentToken = $token; PROXY = $proxy; RpaProxyUser = $proxyUser; RpaProxyPassword = $proxyPassword; RpaBotPassword = $password })
    $read.CONTROL_URL | Should -BeExactly 'https://rpa.example.com'
    $read.MACHINENAME | Should -BeExactly 'bot-07'
    $read.BOTUSER | Should -BeExactly 'rpa-fleet'
    $read.SIGNINMODE | Should -BeExactly 'unattended'
    $read.WITHBROWSER | Should -BeExactly '0'
    $read.CONTROL_CA | Should -BeExactly 'C:\ca\rpa-ca.cer'
    foreach ($name in $script:Hidden) { $read[$name] | Should -BeOfType [Security.SecureString] }
    Show-Secure $read.RpaEnrollmentToken | Should -BeExactly $token
    Show-Secure $read.PROXY | Should -BeExactly $proxy
    Show-Secure $read.RpaProxyUser | Should -BeExactly $proxyUser
    Show-Secure $read.RpaProxyPassword | Should -BeExactly $proxyPassword
    Show-Secure $read.RpaBotPassword | Should -BeExactly $password
  }

  It 'takes a password with ; and = and the names of other properties in it whole (it comes last)' {
    $password = ';BOTUSER=x;;RpaProxyPassword=y;' + (New-MadeUp 'a=b;') + ' '
    $read = Read-Input (New-MsiInput @{ CONTROL_URL = 'https://rpa.example.com'; RpaBotPassword = $password })
    Show-Secure $read.RpaBotPassword | Should -BeExactly $password
    $read.BOTUSER | Should -BeExactly ''
    $read.RpaProxyPassword | Should -BeNullOrEmpty
  }

  # The proxy's password would end at ;RpaBotPassword= and leave the rest in the bot user's password.
  It 'refuses a value that holds the next property''s ;NAME=, without showing it' {
    $proxyPassword = New-MadeUp 'Px-'
    $thrown = $null
    try { Read-Input (New-MsiInput @{ CONTROL_URL = 'https://rpa.example.com'; RpaProxyPassword = "$proxyPassword;RpaBotPassword=$proxyPassword"; RpaBotPassword = 'other' }) } catch { $thrown = $_.Exception.Message }
    $thrown | Should -BeExactly 'A value given to the MSI holds ;RpaBotPassword=, which cannot be told from where RpaBotPassword starts. Leave that text out of the values.'
  }

  It 'reads an empty property as empty text, and an empty secret as none' {
    $read = Read-Input (New-MsiInput @{})
    foreach ($name in $script:Properties) {
      if ($script:Hidden -contains $name) { $read[$name] | Should -BeNullOrEmpty } else { $read[$name] | Should -BeExactly '' }
    }
    $read.Keys.Count | Should -Be $script:Properties.Count
  }

  It 'drops a byte order mark in front' {
    $read = Read-Input ([string][char]0xFEFF + (New-MsiInput @{ CONTROL_URL = 'https://rpa.example.com' }))
    $read.CONTROL_URL | Should -BeExactly 'https://rpa.example.com'
  }

  It 'refuses input in another form, and the refusal shows no value' -ForEach @(
    @{ Why = 'nothing'; Text = '' }
    @{ Why = 'a property missing'; Text = 'CONTROL_URL=https://x;MACHINENAME=;SECRET' }
    @{ Why = 'another order'; Text = 'MACHINENAME=;CONTROL_URL=SECRET' }
    @{ Why = 'a name in another case'; Text = 'control_url=SECRET' }
  ) {
    $text = $Text.Replace('SECRET', (New-MadeUp 'rpa_et_'))
    $thrown = $null
    try { Read-Input $text } catch { $thrown = $_.Exception.Message }
    $thrown | Should -Not -BeNullOrEmpty
    foreach ($part in ($text -split '[;=]' | Where-Object { $_ -like 'rpa_et_*' })) { $thrown | Should -Not -Match ([regex]::Escape($part)) }
  }

  It 'refuses more than 64 KiB' {
    { Read-Input (New-MsiInput @{ RpaBotPassword = ('x' * 70000) }) } | Should -Throw '*64 KiB*'
  }
}

Describe 'Get-RpaMsiParameters: the MSI properties as Install-Rpa.ps1 parameters' {
  BeforeAll {
    function Get-Mapped([hashtable]$Values, $Install) {
      $properties = @{}
      foreach ($name in $script:Properties) {
        if ($script:Hidden -contains $name) { $properties[$name] = $null } else { $properties[$name] = '' }
      }
      foreach ($key in $Values.Keys) { $properties[$key] = $Values[$key] }
      Get-RpaMsiParameters -Properties $properties -Install $Install
    }
    function New-Secure([string]$Text) {
      $secure = New-Object Security.SecureString
      $Text.ToCharArray() | ForEach-Object { $secure.AppendChar($_) }
      $secure
    }
    $script:Token = New-Secure 'rpa_et_test'
  }

  It 'a first install: the address, the token, the name, the user and its password, unattended, without a question' {
    $password = New-Object Security.SecureString
    $mapped = Get-Mapped @{ CONTROL_URL = ' https://rpa.example.com '; RpaEnrollmentToken = $script:Token; MACHINENAME = 'bot-07'; BOTUSER = 'rpa-fleet'; RpaBotPassword = $password } $null
    $mapped.Refusals | Should -BeNullOrEmpty
    $p = $mapped.Parameters
    $p.ControlUrl | Should -BeExactly 'https://rpa.example.com'
    [object]::ReferenceEquals($p.EnrollmentToken, $script:Token) | Should -BeTrue
    $p.Name | Should -BeExactly 'bot-07'
    $p.User | Should -BeExactly 'rpa-fleet'
    [object]::ReferenceEquals($p.UserPassword, $password) | Should -BeTrue
    $p.Unattended | Should -BeTrue
    $p.UnattendedGiven | Should -BeTrue
    $p.AutoSignIn | Should -BeFalse
    $p.WithBrowser | Should -BeFalse
    $p.Force | Should -BeTrue
  }

  # The plan judges the user, as it judges -User: the MSI neither creates nor refuses a domain user itself.
  It 'a domain BOTUSER (DOMAIN\name) reaches -User as written, with its password' {
    $password = New-Object Security.SecureString
    $mapped = Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token; BOTUSER = ' CORP\rpa-bot '; RpaBotPassword = $password } $null
    $mapped.Refusals | Should -BeNullOrEmpty
    $mapped.Parameters.User | Should -BeExactly 'CORP\rpa-bot'
    [object]::ReferenceEquals($mapped.Parameters.UserPassword, $password) | Should -BeTrue
  }

  It 'without BOTUSER: rpa-runner on a first install, and the user of the install on an upgrade' {
    (Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token } $null).Parameters.User | Should -BeExactly 'rpa-runner'
    (Get-Mapped @{} $script:Outbound).Parameters.User | Should -BeExactly 'rpa-fleet'
  }

  It 'SIGNINMODE <Mode>' -ForEach @(
    @{ Mode = ''; Unattended = $true; AutoSignIn = $false }
    @{ Mode = 'unattended'; Unattended = $true; AutoSignIn = $false }
    @{ Mode = 'Unattended'; Unattended = $true; AutoSignIn = $false }
    @{ Mode = 'autosignin'; Unattended = $false; AutoSignIn = $true }
    @{ Mode = 'signedin'; Unattended = $false; AutoSignIn = $false }
  ) {
    $p = (Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token; SIGNINMODE = $Mode } $null).Parameters
    $p.Unattended | Should -Be $Unattended
    $p.AutoSignIn | Should -Be $AutoSignIn
    $p.UnattendedGiven | Should -BeTrue
  }

  It 'refuses a SIGNINMODE it does not know, and a WITHBROWSER other than 0 or 1' {
    $mapped = Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token; SIGNINMODE = 'kiosk'; WITHBROWSER = 'yes' } $null
    $mapped.Refusals | Should -Contain 'SIGNINMODE=kiosk is not a sign-in mode: unattended (the default), autosignin or signedin.'
    $mapped.Refusals | Should -Contain 'WITHBROWSER=yes is not 0 or 1.'
  }

  It 'WITHBROWSER=1 asks for the browser (which the plan refuses for a machine that dials out)' {
    (Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token; WITHBROWSER = '1' } $null).Parameters.WithBrowser | Should -BeTrue
  }

  It 'refuses a first install without CONTROL_URL: the MSI makes machines that dial out only' {
    (Get-Mapped @{ RpaEnrollmentToken = $script:Token } $null).Refusals | Should -Contain 'The MSI installs a machine that dials out to RPA Control: give CONTROL_URL (its https address) and ENROLLMENT_TOKEN_FILE (the file with the enrollment token). To install a machine that n8n connects to, use Get-Rpa.ps1.'
  }

  It 'a first install: the proxy, its user name and password as a PSCredential, and the pinned CA' {
    $proxyPassword = New-Secure 'proxy-password'
    $mapped = Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token; PROXY = (New-Secure ' http://proxy.example.com:3128 ')
      RpaProxyUser = (New-Secure 'CORP\rpa-proxy'); RpaProxyPassword = $proxyPassword; CONTROL_CA = 'C:\ca\rpa-ca.cer' } $null
    $mapped.Refusals | Should -BeNullOrEmpty
    $p = $mapped.Parameters
    # Still a SecureString, of the text without the spaces around it: no command is given the text.
    $p.Proxy | Should -BeOfType [Security.SecureString]
    [Net.NetworkCredential]::new('', $p.Proxy).Password | Should -BeExactly 'http://proxy.example.com:3128'
    $p.ProxyCredential | Should -BeOfType [Management.Automation.PSCredential]
    $p.ProxyCredential.UserName | Should -BeExactly 'CORP\rpa-proxy'
    [object]::ReferenceEquals($p.ProxyCredential.Password, $proxyPassword) | Should -BeTrue
    $p.ProxyCredentialGiven | Should -BeTrue
    $p.ControlCa | Should -BeExactly 'C:\ca\rpa-ca.cer'
  }

  It 'without them: no proxy (the WinHTTP proxy, else directly), no credential, the Windows trust store' {
    $p = (Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token } $null).Parameters
    $p.Proxy | Should -BeNullOrEmpty
    $p.ProxyCredential | Should -BeNullOrEmpty
    $p.ProxyCredentialGiven | Should -BeFalse
    $p.ControlCa | Should -BeExactly ''
  }

  It 'refuses <Why>' -ForEach @(
    @{ Why = 'a proxy user name without a password'; User = 'rpa-proxy'; Password = $null; Ca = ''; Expected = "The proxy's user name and password go together: PROXY_CREDENTIAL_FILE holds both for a proxy that asks for them. Without it, the proxy gets this machine's account." }
    @{ Why = 'a proxy password without a user name'; User = $null; Password = 'x'; Ca = ''; Expected = "The proxy's user name and password go together: PROXY_CREDENTIAL_FILE holds both for a proxy that asks for them. Without it, the proxy gets this machine's account." }
    @{ Why = 'a blank proxy user name'; User = '  '; Password = 'x'; Ca = ''; Expected = "The proxy's user name and password go together: PROXY_CREDENTIAL_FILE holds both for a proxy that asks for them. Without it, the proxy gets this machine's account." }
    @{ Why = 'a CONTROL_CA that is not a full path'; User = $null; Password = $null; Ca = 'rpa-ca.cer'; Expected = "CONTROL_CA=rpa-ca.cer is not a full path: give the full path of the CA certificate's file on this machine." }
  ) {
    $values = @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token; PROXY = (New-Secure 'http://proxy.example.com:3128'); CONTROL_CA = $Ca }
    if ($null -ne $User) { $values.RpaProxyUser = New-Secure $User }
    if ($null -ne $Password) { $values.RpaProxyPassword = New-Secure $Password }
    (Get-Mapped $values $null).Refusals | Should -BeExactly @($Expected)
  }

  It 'the proxy and its credential reach the plan, which checks them as it checks -Proxy and -ProxyCredential' {
    $p = (Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token; PROXY = (New-Secure 'http://wpad.example.com/proxy.pac')
        RpaProxyUser = (New-Secure 'rpa-proxy'); RpaProxyPassword = (New-Secure 'x') } $null).Parameters
    $parameters = @{ RunnerPort = 8765; BrowserPort = 3000; AllowFrom = @(); AllowFromAnyAddress = $false; IncludePublicNetwork = $false; Address = $null
      NoBrowser = $false; NoFirewall = $false; IdleSeconds = 15; IdleSecondsGiven = $false; EnrollmentTokenFile = $null; ProxyCredentialFile = $null }
    foreach ($key in $p.Keys) { $parameters[$key] = $p[$key] }
    $missing = @{ Exists = $false; IsLink = $false; Links = 0; OwnerTrusted = $false; Owner = '' }
    $facts = @{ IsAdmin = $true; Is64Bit = $true; OsBuild = 20348; IsServer = $true; UserExists = $false; UserIsDomain = $false; PortsInUse = @{}
      Installed = $false; RemoteDesktopPort = 3389; DataDir = 'C:\ProgramData\RPA Runner'; DataDirState = $missing; LogDirState = $missing
      PolicyBackupsState = $missing; PolicyChangesState = $missing; SupervisorDirState = $missing; DataFiles = @{}; EarlierUsers = @() }
    (Get-RpaInstallPlan -Parameters $parameters -Facts $facts).Refusals | Should -Contain '-ProxyCredential and -ProxyCredentialFile do not go with a PAC file fetched over http: credentials are sent only to a proxy given by its address (-Proxy http://host:port) or named by a PAC file fetched over https://, because a PAC file fetched over http:// can be changed on the way to name another proxy.'
  }

  It 'an upgrade of a machine that dials out keeps its connection and route: the address, the name, the token, the proxy and the CA are not used' {
    $mapped = Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token; MACHINENAME = 'bot-07'; PROXY = (New-Secure 'http://proxy.example.com:3128')
      RpaProxyUser = (New-Secure 'rpa-proxy'); RpaProxyPassword = (New-Secure 'x'); CONTROL_CA = 'C:\ca\rpa-ca.cer' } $script:Outbound
    $mapped.Refusals | Should -BeNullOrEmpty
    $mapped.Parameters.ControlUrl | Should -BeExactly ''
    $mapped.Parameters.EnrollmentToken | Should -BeNullOrEmpty
    $mapped.Parameters.Name | Should -BeExactly ''
    $mapped.Parameters.Proxy | Should -BeNullOrEmpty
    $mapped.Parameters.ProxyCredential | Should -BeNullOrEmpty
    $mapped.Parameters.ControlCa | Should -BeExactly ''
    $mapped.Notes | Should -BeExactly @('This machine is enrolled with RPA Control already, and the upgrade keeps that and its route: CONTROL_URL, MACHINENAME, PROXY, CONTROL_CA, ENROLLMENT_TOKEN_FILE and PROXY_CREDENTIAL_FILE are not used, and the token keeps its uses. To change the route, run rpa set-route on the machine.')
    (Get-Mapped @{ PROXY = (New-Secure 'http://proxy.example.com:3128') } $script:Outbound).Notes.Count | Should -Be 1
    (Get-Mapped @{} $script:Outbound).Notes | Should -BeNullOrEmpty
  }

  It 'refuses an install that n8n connects to: the MSI does not take it over' {
    (Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token } $script:Inbound).Refusals |
      Should -Contain 'RPA is installed on this machine, and n8n connects to it directly. The MSI installs and upgrades only machines that dial out to RPA Control: remove this install with Uninstall-Rpa.ps1 first, or upgrade it with Get-Rpa.ps1.'
  }

  It 'the parameters of a first install make a plan without refusals that dials out and is unattended' {
    $p = (Get-Mapped @{ CONTROL_URL = 'https://rpa.example.com'; RpaEnrollmentToken = $script:Token; MACHINENAME = 'bot-07' } $null).Parameters
    $parameters = @{ RunnerPort = 8765; BrowserPort = 3000; AllowFrom = @(); AllowFromAnyAddress = $false; IncludePublicNetwork = $false; Address = $null
      NoBrowser = $false; NoFirewall = $false; IdleSeconds = 15; IdleSecondsGiven = $false; EnrollmentTokenFile = $null }
    foreach ($key in $p.Keys) { $parameters[$key] = $p[$key] }
    $missing = @{ Exists = $false; IsLink = $false; Links = 0; OwnerTrusted = $false; Owner = '' }
    $facts = @{ IsAdmin = $true; Is64Bit = $true; OsBuild = 20348; IsServer = $true; UserExists = $false; UserIsDomain = $false; PortsInUse = @{}
      Installed = $false; RemoteDesktopPort = 3389; DataDir = 'C:\ProgramData\RPA Runner'; DataDirState = $missing; LogDirState = $missing
      PolicyBackupsState = $missing; PolicyChangesState = $missing; SupervisorDirState = $missing; DataFiles = @{}; EarlierUsers = @() }
    $plan = Get-RpaInstallPlan -Parameters $parameters -Facts $facts
    $plan.Refusals | Should -BeNullOrEmpty
    $plan.Outbound | Should -BeTrue
    $plan.Unattended | Should -BeTrue
    $plan.ControlUrl | Should -BeExactly 'https://rpa.example.com'
    $plan.MachineName | Should -BeExactly 'bot-07'
    $plan.Questions | Should -BeNullOrEmpty
    $plan.Steps | Should -Contain 'enroll this machine with RPA Control'
  }
}

Describe 'Install-Rpa.ps1 -FromMsi' {
  BeforeAll {
    $script:Source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')) -replace "`r`n", "`n"
    $script:Ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir 'Install-Rpa.ps1'), [ref]$null, [ref]$null)
  }

  It 'is a switch, and the MSI''s properties come on the input, never as arguments' {
    $parameter = $script:Ast.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'FromMsi' }
    $parameter | Should -Not -BeNullOrEmpty
    $parameter.StaticType | Should -Be ([System.Management.Automation.SwitchParameter])
    $script:Source | Should -Match 'Read-RpaMsiInput \$reader'
    $script:Source | Should -Match '\[Console\]::OpenStandardInput\(\)'
  }

  It 'takes no other parameter, reads the input after the package check, and maps it before the plan' {
    $script:Source | Should -Match "-FromMsi takes every setting from the MSI: leave out -\{0\}\."
    $check = $script:Source.IndexOf('$check = Test-Package')
    $read = $script:Source.IndexOf('Read-RpaMsiInput $reader')
    $plan = $script:Source.IndexOf('$plan = Get-RpaInstallPlan')
    $check | Should -BeGreaterThan 0
    $read | Should -BeGreaterThan $check
    $plan | Should -BeGreaterThan $read
    $script:Source | Should -Match 'UnattendedGiven = \$unattendedGiven'
    $script:Source | Should -Match 'ProxyCredentialGiven = \$proxyCredentialGiven'
    $script:Source | Should -Match 'FromMsi = \[bool\]\$FromMsi'
  }

  It 'says which properties it got, with the value of a public one only' {
    $proxy = New-MadeUp 'https://wpad.example.com/proxy.pac?key='
    $user = New-MadeUp 'CORP\u-'
    $read = Read-Input (New-MsiInput @{ CONTROL_URL = 'https://rpa.example.com'; MACHINENAME = 'bot-07'; CONTROL_CA = 'C:\ca\rpa-ca.cer'; PROXY = $proxy; RpaProxyUser = $user; RpaProxyPassword = 'x' })
    $said = Format-RpaMsiProperties $read
    $said | Should -BeExactly 'From the MSI: CONTROL_URL https://rpa.example.com, MACHINENAME bot-07, BOTUSER not given, SIGNINMODE not given, WITHBROWSER not given, CONTROL_CA C:\ca\rpa-ca.cer, RpaEnrollmentToken not given, PROXY given, RpaProxyUser given, RpaProxyPassword given, RpaBotPassword not given.'
    $script:Source | Should -Match 'Write-Host \(Format-RpaMsiProperties \$msi\)'
  }
}

Describe 'ConvertTo-RpaMsiVersion: the numeric version an MSI carries' {
  It '<Version> builds as <Msi>' -ForEach @(
    @{ Version = '0.2.0'; Msi = '0.2.0' }
    @{ Version = '0.3.0'; Msi = '0.3.0' }
    @{ Version = '0.3.4'; Msi = '0.3.4' }
    @{ Version = '0.3.0-beta.1'; Msi = '0.2.9001' }
    @{ Version = '0.3.0-beta.2'; Msi = '0.2.9002' }
    @{ Version = '0.3.0-beta.12'; Msi = '0.2.9012' }
    @{ Version = '1.0.0-beta.3'; Msi = '0.255.9003' }
  ) { ConvertTo-RpaMsiVersion $Version | Should -BeExactly $Msi }

  It 'rises from release to pre-release to release, as MajorUpgrade needs' {
    $order = @('0.2.0', '0.2.7', '0.3.0-beta.1', '0.3.0-beta.2', '0.3.0-beta.10', '0.3.0', '0.3.1', '0.4.0-beta.1', '0.4.0') | ForEach-Object { [version](ConvertTo-RpaMsiVersion $_) }
    for ($i = 1; $i -lt $order.Count; $i++) { $order[$i] | Should -BeGreaterThan $order[$i - 1] }
  }

  It 'refuses <Version>' -ForEach @(
    @{ Version = '0.3.0-rc.1' }, @{ Version = '0.3.1-beta.1' }, @{ Version = '0.3.0-beta.0' }, @{ Version = '0.3.0-beta.1000' },
    @{ Version = '0.0.0-beta.1' }, @{ Version = '0.3.9000' }, @{ Version = '256.0.0' }, @{ Version = '0.3' }, @{ Version = 'v0.3.0' }
  ) { { ConvertTo-RpaMsiVersion $Version } | Should -Throw }

  # Dot-sourcing a script runs its param block in the caller's scope: it resets the caller's variables of the same
  # names and leaves their [string] type on them. So Build-Msi.ps1 runs as a command only, and what others need of it
  # is in RpaMsi.Version.ps1, which holds functions only.
  It 'is in a file of functions only, and nothing dot-sources Build-Msi.ps1' {
    $repo = Split-Path -Parent (Split-Path -Parent $script:InstallerDir)
    $files = @(Get-ChildItem -LiteralPath $script:InstallerDir -Recurse -File | Where-Object { '.ps1', '.psm1', '.psd1' -contains $_.Extension }) +
      @(Get-ChildItem -LiteralPath (Join-Path $repo '.github/workflows') -File -Filter '*.yml')
    $files.Count | Should -BeGreaterThan 10
    $dotSourced = @($files | Where-Object { (Get-Content -Raw -LiteralPath $_.FullName) -match '(?m)^[^#\r\n]*(^|[\s;{(])\.\s+[^\r\n]*Build-Msi\.ps1' } | ForEach-Object { $_.Name })
    $dotSourced | Should -BeNullOrEmpty
    $tokens = $null; $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:MsiDir 'RpaMsi.Version.ps1'), [ref]$tokens, [ref]$errors)
    $errors | Should -BeNullOrEmpty
    $ast.ParamBlock | Should -BeNullOrEmpty
    @($ast.EndBlock.Statements | Where-Object { $_ -isnot [Management.Automation.Language.FunctionDefinitionAst] }) | Should -BeNullOrEmpty
  }
}

Describe 'Rpa.wxs' {
  BeforeAll {
    function Select-Wix([string]$XPath) { @(Select-Xml -Xml $script:Wxs -XPath $XPath -Namespace $script:WixNs | ForEach-Object { $_.Node }) }
    $script:Package = @(Select-Wix '/w:Wix/w:Package')[0]
  }

  It 'declares each property, the public ones secure and the secrets private, and hides the secrets and the data of the action' {
    foreach ($name in $script:Properties) {
      $property = @(Select-Wix ("//w:Property[@Id='{0}']" -f $name))
      $property.Count | Should -Be 1 -Because $name
      $property[0].HasAttribute('Value') | Should -BeFalse -Because "$name has no default"
      # A private property (a lower-case letter) is set by the MSI's action only; Secure is for public ones.
      if ($name -cmatch '[a-z]') { $property[0].HasAttribute('Secure') | Should -BeFalse -Because $name }
      else { $property[0].Secure | Should -BeExactly 'yes' -Because $name }
    }
    @(Select-Wix "//w:Property[@Hidden='yes']" | ForEach-Object { $_.Id } | Sort-Object) | Should -BeExactly @(@($script:Hidden) + 'RpaInstall' + $script:Refused | Sort-Object)
  }

  # The names that once took a secret on the command line: declared hidden and secure only, so that no log shows a value
  # given to one and the action that reads the files sees it and stops the install. Nothing else names them.
  It 'declares ENROLLMENT_TOKEN, PROXYUSER, PROXYPASSWORD and BOTPASSWORD hidden only, and hands none of them on' {
    $text = (Get-Content -Raw -LiteralPath (Join-Path $script:MsiDir 'Rpa.wxs')) -replace '(?s)<!--.*?-->', ''
    foreach ($name in $script:Refused) {
      $property = @(Select-Wix ("//w:Property[@Id='{0}']" -f $name))
      $property.Count | Should -Be 1 -Because $name
      $property[0].Secure | Should -BeExactly 'yes' -Because $name
      $property[0].Hidden | Should -BeExactly 'yes' -Because $name
      $property[0].HasAttribute('Value') | Should -BeFalse -Because $name
      ([regex]::Matches($text, "\b$name\b")).Count | Should -Be 1 -Because "$name is declared and named nowhere else"
      $script:Properties | Should -Not -Contain $name
    }
  }

  It 'hands every property to the deferred action in the order Read-RpaMsiInput reads them, behind the package folder' {
    # In two parts, as a custom action's value holds 255 characters at most (ICE03): the public properties in a private
    # property first, then the action's data, which adds the hidden ones (they are last in the order).
    $public = @($script:Properties | Where-Object { $script:Hidden -notcontains $_ })
    $publicData = @(Select-Wix "//w:CustomAction[@Property='RpaInstallPublic']")
    $publicData.Count | Should -Be 1
    $publicData[0].Id | Should -BeExactly 'RpaInstallPublicData'
    $publicData[0].Value | Should -BeExactly ('PACKAGE=[RpaPackageDir];' + (@($public | ForEach-Object { '{0}=[{0}]' -f $_ }) -join ';'))
    $data = @(Select-Wix "//w:CustomAction[@Property='RpaInstall']")
    $data.Count | Should -Be 1
    $data[0].Value | Should -BeExactly ('[RpaInstallPublic];' + (@($script:Hidden | ForEach-Object { '{0}=[{0}]' -f $_ }) -join ';'))
    $data[0].HideTarget | Should -BeExactly 'yes'
    foreach ($value in $publicData[0].Value, $data[0].Value) { $value.Length | Should -BeLessOrEqual 255 }
  }

  It 'names a secret property nowhere else: no registry value, no other action, no condition' {
    # Without the comments: what the MSI is made of.
    $text = (Get-Content -Raw -LiteralPath (Join-Path $script:MsiDir 'Rpa.wxs')) -replace '(?s)<!--.*?-->', ''
    foreach ($name in $script:Hidden) {
      ([regex]::Matches($text, [regex]::Escape("[$name]"))).Count | Should -Be 1 -Because $name
      # Declared once, and named once and read once in the action's data.
      ([regex]::Matches($text, "\b$name\b")).Count | Should -Be 3 -Because $name
    }
    Select-Wix '//w:RegistryValue' | Should -BeNullOrEmpty
  }

  It 'runs Install-Rpa.ps1 -FromMsi and Uninstall-Rpa.ps1 deferred, as SYSTEM, failing the MSI when they fail' {
    foreach ($id in 'RpaInstall', 'RpaUninstall') {
      $action = @(Select-Wix ("//w:CustomAction[@Id='{0}']" -f $id))[0]
      $action.Execute | Should -BeExactly 'deferred'
      $action.Impersonate | Should -BeExactly 'no'
      $action.Return | Should -BeExactly 'check'
      $action.BinaryRef | Should -BeExactly 'RpaMsiActions'
    }
    @(Select-Wix "//w:CustomAction[@Id='RpaInstall']")[0].HideTarget | Should -BeExactly 'yes'
    @(Select-Wix "//w:Custom[@Action='RpaInstall']")[0].Before | Should -BeExactly 'InstallFinalize'
    @(Select-Wix "//w:Custom[@Action='RpaUninstall']")[0].Before | Should -BeExactly 'RemoveFiles'
    # The old product's removal during an upgrade leaves the install alone: the new MSI's Install-Rpa.ps1 upgrades it.
    @(Select-Wix "//w:Custom[@Action='RpaUninstall']")[0].Condition | Should -BeExactly 'REMOVE~="ALL" AND NOT UPGRADINGPRODUCTCODE'
  }

  # A repair or a modify of the installed product (msiexec /f, REINSTALL=ALL) must not run the installer: a standard user
  # can start one without elevation on some Windows builds, and the secure properties would reach SYSTEM. A first install
  # and a major upgrade (a new product code) are not Installed, so they run it.
  It 'runs the installer only when the product is installed, never on a repair, a modify or a patch' {
    foreach ($id in 'RpaInstallPublicData', 'RpaInstallData', 'RpaInstall') {
      $scheduled = @(Select-Wix ("//w:Custom[@Action='{0}']" -f $id))
      $scheduled.Count | Should -Be 1
      $scheduled[0].Condition | Should -BeExactly 'NOT Installed'
    }
    @(Select-Wix "//w:Custom[@Action='RpaInstallPublicData']")[0].Before | Should -BeExactly 'RpaInstallData'
    @(Select-Wix "//w:Custom[@Action='RpaInstallData']")[0].Before | Should -BeExactly 'RpaInstall'
    # Each build gets its own product code (no ProductCode attribute), so a rebuild of the same version is an upgrade too.
    $script:Package.ProductCode | Should -BeNullOrEmpty
    # The buttons stay hidden as well.
    @(Select-Wix "//w:Property[@Id='ARPNOREPAIR']")[0].Value | Should -BeExactly '1'
    @(Select-Wix "//w:Property[@Id='ARPNOMODIFY']")[0].Value | Should -BeExactly '1'
  }

  # ENROLLMENT_TOKEN_FILE, PROXY_CREDENTIAL_FILE and BOTPASSWORD_FILE are paths from whoever started the install: an
  # immediate, impersonated action reads them as that account, never as SYSTEM, and sets the private properties before
  # the action data is built from them. It runs on every install and upgrade, so that it also refuses the old names
  # and empties the private properties when no file is given.
  It 'reads the secret files as the account that started the install, before the action data, on every install or upgrade only' {
    foreach ($name in $script:SecretFiles) {
      $property = @(Select-Wix ("//w:Property[@Id='{0}']" -f $name))
      $property.Count | Should -Be 1 -Because $name
      $property[0].Secure | Should -BeExactly 'yes' -Because $name
      $property[0].HasAttribute('Hidden') | Should -BeFalse -Because $name
      $property[0].HasAttribute('Value') | Should -BeFalse -Because $name
      # It does not reach the installer: what the file holds does, in a private property.
      $script:Properties | Should -Not -Contain $name
    }
    $action = @(Select-Wix "//w:CustomAction[@Id='RpaSecretFiles']")
    $action.Count | Should -Be 1
    $action[0].BinaryRef | Should -BeExactly 'RpaMsiActions'
    $action[0].DllEntry | Should -BeExactly 'ReadSecretFiles'
    $action[0].Return | Should -BeExactly 'check'
    # Immediate and impersonated, the defaults.
    $action[0].HasAttribute('Execute') | Should -BeFalse
    $action[0].HasAttribute('Impersonate') | Should -BeFalse
    $scheduled = @(Select-Wix "//w:Custom[@Action='RpaSecretFiles']")
    $scheduled.Count | Should -Be 1
    $scheduled[0].Before | Should -BeExactly 'RpaInstallPublicData'
    $scheduled[0].Condition | Should -BeExactly 'NOT Installed'
    # No other action sets a private secret: no action that sets a property, and no SetProperty, names one.
    foreach ($name in $script:Hidden) {
      if ($name -eq 'PROXY') { continue }
      @(Select-Wix ("//w:CustomAction[@Property='{0}']" -f $name)) | Should -BeNullOrEmpty -Because $name
      @(Select-Wix ("//w:SetProperty[@Id='{0}']" -f $name)) | Should -BeNullOrEmpty -Because $name
    }
  }

  It 'is per machine, upgrades on one fixed upgrade code, and carries the real version in its name' {
    $script:Package.Scope | Should -BeExactly 'perMachine'
    $script:Package.UpgradeCode | Should -BeExactly '5A0A1DC9-5EC5-4D19-88D1-2286361522A2'
    $script:Package.Version | Should -BeExactly '$(var.RpaMsiVersion)'
    $script:Package.Name | Should -BeExactly 'RPA Runner $(var.RpaVersion)'
    @(Select-Wix '//w:MajorUpgrade').Count | Should -Be 1
    @(Select-Wix '//w:MajorUpgrade')[0].AllowSameVersionUpgrades | Should -BeExactly 'yes'
    # The earlier product's removal is in the upgrade's transaction: a failed upgrade puts it back.
    @(Select-Wix '//w:MajorUpgrade')[0].Schedule | Should -BeExactly 'afterInstallInitialize'
  }

  It 'installs the package under Program Files\RPA package\msi, in a folder no command line can move' {
    @(Select-Wix "//w:StandardDirectory[@Id='ProgramFiles64Folder']/w:Directory[@Name='RPA package']/w:Directory[@Id='RpaPackageDir']")[0].Name | Should -BeExactly 'msi'
    # An Id with a lower-case letter is a private property: msiexec ... RpaPackageDir=... is ignored.
    'RpaPackageDir' | Should -MatchExactly '[a-z]'
  }
}

Describe 'The MSI''s custom action' {
  BeforeAll { $script:Action = Get-Content -Raw -LiteralPath (Join-Path $script:MsiDir 'actions/RpaMsiActions.cs') }

  It 'starts Windows PowerShell by its full path with the script and fixed switches only, and writes the properties to its input' {
    $script:Action | Should -Match 'RedirectStandardInput = true'
    $script:Action | Should -Match 'WindowsPowerShell\\\\v1\.0\\\\powershell\.exe'
    $arguments = [regex]::Matches($script:Action, 'Arguments = (.+);') | ForEach-Object { $_.Groups[1].Value }
    @($arguments).Count | Should -Be 1
    $arguments | Should -Not -Match '(?i)data|input|token|password'
  }

  It 'reads the secret files with the limit and texts of -EnrollmentTokenFile and -ProxyCredentialFile' {
    $plan = Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'RpaInstall.Plan.ps1')
    # Read-RpaProxyCredentialFile and Read-RpaEnrollmentTokenFile: the same limit, and the action's.
    $limits = @([regex]::Matches($plan, '\$file\.Length -gt (\d+)\)') | ForEach-Object { $_.Groups[1].Value })
    $limits.Count | Should -Be 2
    $script:Action -match 'const int SecretFileLimit = (\d+);' | Should -BeTrue
    foreach ($limit in $limits) { $limit | Should -BeExactly $Matches[1] }
    foreach ($text in 'There is no such file.', 'The file is longer than an enrollment token: put only the token in it.', 'The file is empty: put the enrollment token RPA Control made in it.',
      'The file holds more than one line: put only the enrollment token in it.', 'The file is longer than a user name and a password: put only those in it, one line each.',
      'The file does not hold the user name on its first line and the password on its second, and nothing else.',
      'Put the file in a folder on this machine that only administrators can change, and run this again.') {
      $plan.Contains($text) | Should -BeTrue -Because $text
      $script:Action.Contains($text) | Should -BeTrue -Because $text
    }
  }

  It 'reads each file into its private properties only, and sets no other property' {
    # Each file: its property, and the private properties it sets, in the order the installer reads them.
    $files = @([regex]::Matches($script:Action, 'new SecretFile\("([A-Z_]+)", "[^"]+", new\[\] \{ ([^}]+) \}') | ForEach-Object {
        @{ Property = $_.Groups[1].Value; Sets = @([regex]::Matches($_.Groups[2].Value, '"(\w+)"') | ForEach-Object { $_.Groups[1].Value }) } })
    @($files | ForEach-Object { $_.Property }) | Should -BeExactly $script:SecretFiles
    @($files | ForEach-Object { $_.Sets }) | Should -BeExactly @($script:Hidden | Where-Object { $_ -ne 'PROXY' })
    # Every property the action sets goes through one local, name, which the loops over those lists give it.
    @([regex]::Matches($script:Action, 'session\[([^\]]+)\] = ') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique) | Should -BeExactly @('name')
    @([regex]::Matches($script:Action, '(?m)^\s*foreach \(string name in ([^)]+)\)|^\s*string name = ([^;]+);') | ForEach-Object { $_.Value.Trim() }) |
      Should -BeExactly @('foreach (string name in file.Sets)', 'string name = file.Sets[i];')
  }

  It 'refuses ENROLLMENT_TOKEN, PROXYUSER, PROXYPASSWORD and BOTPASSWORD, and names the file to give instead' {
    $refused = @([regex]::Matches($script:Action, 'new\[\] \{ "([A-Z_]+)", "([A-Z_]+)", "[^"]+" \}') | ForEach-Object { '{0} {1}' -f $_.Groups[1].Value, $_.Groups[2].Value })
    $refused | Should -BeExactly @('ENROLLMENT_TOKEN ENROLLMENT_TOKEN_FILE', 'PROXYUSER PROXY_CREDENTIAL_FILE', 'PROXYPASSWORD PROXY_CREDENTIAL_FILE', 'BOTPASSWORD BOTPASSWORD_FILE')
    # Before any file is read, and after the private properties are emptied.
    $empty = $script:Action.IndexOf('session[name] = "";')
    $refusal = $script:Action.IndexOf('The MSI takes no secret as a property')
    $read = $script:Action.IndexOf('values = ReadSecretFile(')
    $empty | Should -BeGreaterThan 0
    $refusal | Should -BeGreaterThan $empty
    $read | Should -BeGreaterThan $refusal
  }

  It 'masks the hidden properties in what the script prints, in the order the installer reads them' {
    $script:Action -match 'HiddenNames = \{ ([^}]+) \}' | Should -BeTrue
    @([regex]::Matches($Matches[1], '";(\w+)="') | ForEach-Object { $_.Groups[1].Value }) | Should -BeExactly $script:Hidden
  }
}

Describe 'What the MSI brings of others' {
  It 'THIRD-PARTY-NOTICES.md names the WiX version both projects pin, and the MSI installs that licence text' {
    $repo = Join-Path $script:InstallerDir '../..'
    $notices = (Get-Content -Raw -LiteralPath (Join-Path $repo 'THIRD-PARTY-NOTICES.md')) -replace "`r`n", "`n"
    $start = $notices.IndexOf("`n## The MSI (``rpa-windows-x64.msi``)`n")
    $start | Should -BeGreaterThan 0
    $section = $notices.Substring($start + 1)
    $section = $section.Substring(0, $section.IndexOf("`n## "))
    $actions = Get-Content -Raw -LiteralPath (Join-Path $script:MsiDir 'actions/RpaMsiActions.csproj')
    $actions -match '<PackageReference Include="WixToolset\.Dtf\.CustomAction" Version="([^"]+)"' | Should -BeTrue
    $dtf = $Matches[1]
    (Get-Content -Raw -LiteralPath (Join-Path $script:MsiDir 'Rpa.wixproj')) | Should -Match ('Sdk="WixToolset\.Sdk/{0}"' -f [regex]::Escape($dtf))
    $section | Should -Match ('(?m)^\| WiX Toolset DTF \(WixToolset\.Dtf\.CustomAction, WixToolset\.Dtf\.WindowsInstaller\) \| {0} \| MS-RL \|' -f [regex]::Escape($dtf))
    $section | Should -Match ('WiX Toolset {0} \(`WixToolset\.Sdk`, MS-RL\)' -f [regex]::Escape($dtf))
    $license = Join-Path $script:MsiDir ('notices/WixToolset.Dtf-{0}/LICENSE.TXT' -f $dtf)
    $license | Should -Exist
    (Get-Content -Raw -LiteralPath $license) | Should -Match 'Microsoft Reciprocal License \(MS-RL\)'
    @(Select-Xml -Xml $script:Wxs -XPath ("//w:Directory[@Id='RpaDtfLicense']") -Namespace $script:WixNs)[0].Node.Name | Should -BeExactly ('WixToolset.Dtf-{0}' -f $dtf)
    @(Select-Xml -Xml $script:Wxs -XPath "//w:Component[@Directory='RpaDtfLicense']/w:File" -Namespace $script:WixNs)[0].Node.Source | Should -BeExactly ('notices\WixToolset.Dtf-{0}\LICENSE.TXT' -f $dtf)
  }
}
