# Pester tests for the Windows installer (desktop/installer). They cover what runs anywhere: the plans the installer and
# the uninstaller make from their parameters and hand-made facts about the machine (they touch nothing), the secret
# generator, how a user name is read, Show-RpaConnection.ps1 against a made-up install, and that every script still
# parses as Windows PowerShell 5.1. A few tests need Windows and are skipped elsewhere. The install itself (users,
# permissions, tasks, firewall) runs only on Windows and is driven end to end by the desktop workflow.
#
#   Invoke-Pester desktop/installer/test

BeforeDiscovery {
  # The connection lines the installer and the node's credentials share (packages/n8n-nodes-rpa/test/fixtures).
  $script:LineSamples = @((Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../../../packages/n8n-nodes-rpa/test/fixtures/connection-lines.json') | ConvertFrom-Json).samples |
      ForEach-Object { @{ description = $_.description; kind = $_.kind; address = $_.address; port = $_.port; token = $_.token; fingerprint = $_.fingerprint; line = $_.line } })
}

BeforeAll {
  $script:InstallerDir = Split-Path -Parent $PSScriptRoot
  $script:LinesFile = Join-Path $PSScriptRoot '../../../packages/n8n-nodes-rpa/test/fixtures/connection-lines.json'
  Import-Module (Join-Path $script:InstallerDir 'RpaInstall.psd1') -Force
  # The module is three script files that its manifest loads into one module.
  $script:ModuleFiles = @('RpaInstall.psd1', 'RpaInstall.Plan.ps1', 'RpaInstall.SignIn.ps1', 'RpaInstall.Machine.ps1')
  # With Unix line ends, whatever the checkout has (a Windows checkout has CRLF): the tests match across lines.
  $script:ModuleSource = (($script:ModuleFiles | ForEach-Object { Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir $_) }) -join "`n") -replace "`r`n", "`n"
  $script:DataDir = 'C:\ProgramData\RPA Runner'

  # Install-Rpa.ps1 -AllowFrom 10.0.0.5 -WithBrowser and nothing else. Without -WithBrowser a first install has no
  # browser (Context 'the browser').
  function New-TestParameters([hashtable]$Change = @{}) {
    $parameters = @{
      User = 'rpa-runner'; UserPassword = $null; RunnerPort = 8765; BrowserPort = 3000
      AllowFrom = @('10.0.0.5'); AllowFromAnyAddress = $false; IncludePublicNetwork = $false
      NoBrowser = $false; WithBrowser = $true; NoFirewall = $false; AutoSignIn = $false; Unattended = $false; IdleSeconds = 15; Force = $false
    }
    foreach ($key in $Change.Keys) { $parameters[$key] = $Change[$key] }
    $parameters
  }

  # What Get-RpaMachineFacts says about one path in the data directory.
  function New-PathState([string]$Kind = 'ours') {
    switch ($Kind) {
      'missing' { @{ Exists = $false; IsLink = $false; Links = 0; OwnerTrusted = $false; Owner = '' } }
      'ours' { @{ Exists = $true; IsLink = $false; Links = 1; OwnerTrusted = $true; Owner = 'BUILTIN\Administrators' } }
      'link' { @{ Exists = $true; IsLink = $true; Links = 1; OwnerTrusted = $true; Owner = 'BUILTIN\Administrators' } }
      'theirs' { @{ Exists = $true; IsLink = $false; Links = 1; OwnerTrusted = $false; Owner = 'BOT-PC\mallory' } }
      # A second name for a file that Administrators own: a hard link.
      'hardlink' { @{ Exists = $true; IsLink = $false; Links = 2; OwnerTrusted = $true; Owner = 'BUILTIN\Administrators' } }
    }
  }

  # A clean, supported machine: an administrator on 64-bit Windows Server 2022, nothing installed, no such user, no
  # data directory; the package folder holds the browser files of its own version.
  function New-TestFacts([hashtable]$Change = @{}) {
    $facts = @{
      IsAdmin = $true; Is64Bit = $true; OsBuild = 20348
      UserExists = $false; UserIsDomain = $false; UserIsAdmin = $false; UserAdminUnknown = $false
      UserPasswordExpires = $false; UserPasswordWrong = $false; UserPasswordProblem = $null
      PortsInUse = @{}; Installed = $false; RunnerRunning = $false; RunnerIdle = $false
      InstalledRunnerPort = $null; InstalledBrowserPort = $null; InstalledBrowser = $false
      InstalledAllowFrom = $null; InstalledPublicNetwork = $false
      InstalledAutoSignInForUser = $false; InstalledAutoSignInUser = $null; InstalledUser = $null; InstalledForUser = $false
      UserSid = $null; EarlierUsers = @()
      DataDir = $script:DataDir; LogDir = "$($script:DataDir)\logs"; PolicyBackupsDir = "$($script:DataDir)\policy-backups"
      PolicyChangesDir = "$($script:DataDir)\policy-changes"
      DataDirState = New-PathState 'missing'; LogDirState = New-PathState 'missing'; PolicyBackupsState = New-PathState 'missing'; PolicyChangesState = New-PathState 'missing'
      DataDirEntries = $null
      DataFiles = @{ 'policy.json' = New-PathState 'missing'; 'token' = New-PathState 'missing'; 'browser-token' = New-PathState 'missing' }
      TaskFolderOwner = $null; PublicNetwork = $false
      AutoSignInPassword = $null; SupervisorPassword = $null; IsServer = $true; RemoteDesktopDenied = $false; RemoteDesktopServiceDisabled = $false; RemoteDesktopPort = 3389; InstalledIdleSeconds = $null; InstalledMode = $null; InstalledSupervisorSecret = $false; InstalledUnattendedChanges = $false
      SupervisorDir = "$($script:DataDir)\supervisor"; SupervisorDirState = New-PathState 'missing'
      PackageDir = 'C:\Program Files\RPA package\0.3.0\rpa-windows-x64'; PackageVersion = '0.3.0'; BrowserFiles = 'present'; BrowserVersion = '0.3.0'
    }
    foreach ($key in $Change.Keys) { $facts[$key] = $Change[$key] }
    $facts
  }

  # The same machine after Install-Rpa.ps1 -AllowFrom 10.0.0.5 -WithBrowser -UserPassword ... ran on it.
  function New-InstalledFacts([hashtable]$Change = @{}) {
    $facts = New-TestFacts @{
      Installed = $true; UserExists = $true; UserSid = $script:BotSid; InstalledUser = 'rpa-runner'; InstalledForUser = $true
      InstalledRunnerPort = 8765; InstalledBrowserPort = 3000; InstalledBrowser = $true; InstalledAllowFrom = @('10.0.0.5')
      DataDirState = New-PathState 'ours'; LogDirState = New-PathState 'ours'; PolicyBackupsState = New-PathState 'ours'; PolicyChangesState = New-PathState 'ours'
      DataFiles = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'ours' }
    }
    foreach ($key in $Change.Keys) { $facts[$key] = $Change[$key] }
    $facts
  }

  # What Get-RpaMachineFacts says about everything else in a data directory that is there already: the first link or
  # file with a second name, and, by owner, what does not belong to Administrators or SYSTEM (outside and inside
  # policy-backups\).
  $script:BotSid = 'S-1-5-21-1-2-3-1001'
  function New-DataEntries([hashtable]$Change = @{}) {
    $entries = @{ Link = $null; Unreadable = $null; Owners = @(); Backups = @(); Accounts = @{} }
    foreach ($key in $Change.Keys) { $entries[$key] = $Change[$key] }
    $entries
  }
  function New-OwnerEntry([string]$Sid, [string]$Name, [int]$Number, [string]$First, [int]$Order) {
    @{ Sid = $Sid; Name = $Name; Number = $Number; First = "$($script:DataDir)\$First"; Order = $Order }
  }

  # Stands for a -UserPassword value. The plan only looks at whether one was given, so it is empty: no secret here.
  function New-TestPassword { New-Object Security.SecureString }

  $script:SignInSteps = @('store sign-in password', 'turn on automatic sign-in', 'keep the desktop unlocked')
  $script:UnattendedSteps = @(
    'allow the bot user to sign in through Remote Desktop', 'turn on Remote Desktop', "store the bot user's password for the supervisor",
    'register the supervisor service', 'point the firewall rules at the supervisor')

  # The same machine after Install-Rpa.ps1 -Unattended -AllowFrom 10.0.0.5 ran on it.
  function New-UnattendedFacts([hashtable]$Change = @{}) {
    $facts = New-InstalledFacts @{ InstalledMode = 'unattended'; InstalledSupervisorSecret = $true; InstalledUnattendedChanges = $true; SupervisorDirState = New-PathState 'ours' }
    foreach ($key in $Change.Keys) { $facts[$key] = $Change[$key] }
    $facts
  }

  # A password made at run time, as a SecureString, and its text, to look for in what the installer prints and writes.
  function New-MadeUpPassword {
    $text = 'made-up-' + [guid]::NewGuid().ToString('N')
    $secure = New-Object Security.SecureString
    foreach ($char in $text.ToCharArray()) { $secure.AppendChar($char) }
    @{ Text = $text; Secure = $secure }
  }
}

Describe 'Get-RpaInstallPlan' {
  Context 'refusals' {
    It 'refuses when not an administrator' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-TestFacts @{ IsAdmin = $false })
      $plan.Refusals | Should -BeExactly @('Run Install-Rpa.ps1 from an administrator PowerShell.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses 32-bit Windows' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-TestFacts @{ Is64Bit = $false })
      $plan.Refusals | Should -BeExactly @('Windows 10 1809, Windows 11 or Windows Server 2019 or later (64-bit) is required.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses a build below 17763 and accepts 17763' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ OsBuild = 17134 })
      $plan.Refusals | Should -BeExactly @('Windows 10 1809, Windows 11 or Windows Server 2019 or later (64-bit) is required.')
      (Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ OsBuild = 17763 })).Refusals.Count | Should -Be 0
    }

    It 'refuses a port another program uses, on a first install' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ PortsInUse = @{ 3000 = 'node' } })
      $plan.Refusals | Should -BeExactly @('Port 3000 is in use by node. Choose another with -RunnerPort or -BrowserPort.')
      $plan.Steps.Count | Should -Be 0

      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; RunnerPort = 9000 }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ PortsInUse = @{ 9000 = 'httpd' } })
      $plan.Refusals | Should -BeExactly @('Port 9000 is in use by httpd. Choose another with -RunnerPort or -BrowserPort.')
    }

    It 'does not refuse a port in use on an upgrade (the installed runner and browser hold them)' {
      $facts = New-InstalledFacts @{ PortsInUse = @{ 8765 = 'RpaRunner'; 3000 = 'node' } }
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts).Refusals.Count | Should -Be 0
    }

    It 'on an upgrade that changes a port, refuses the new port when a program uses it' {
      $facts = New-InstalledFacts @{ PortsInUse = @{ 8765 = 'RpaRunner'; 3000 = 'node'; 9000 = 'httpd' } }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ RunnerPort = 9000 }) -Facts $facts
      $plan.Refusals | Should -BeExactly @('Port 9000 is in use by httpd. Choose another with -RunnerPort or -BrowserPort.')

      # The browser was not installed before, so its port is new too.
      $facts = New-InstalledFacts @{ InstalledBrowser = $false; PortsInUse = @{ 3000 = 'node' } }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Refusals | Should -BeExactly @('Port 3000 is in use by node. Choose another with -RunnerPort or -BrowserPort.')
    }

    It 'refuses the same port for the runner and the browser' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; RunnerPort = 9000; BrowserPort = 9000 }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @('-RunnerPort and -BrowserPort are both 9000. Give each its own port.')
      $plan.Steps.Count | Should -Be 0

      $parameters.NoBrowser = $true
      $parameters.WithBrowser = $false
      (Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)).Refusals.Count | Should -Be 0
    }

    It 'refuses a domain user that does not exist' {
      $parameters = New-TestParameters @{ User = 'CORP\svc-rpa'; UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ UserIsDomain = $true })
      $plan.Refusals | Should -BeExactly @('CORP\svc-rpa does not exist. Create it in your directory first; the installer only creates local users.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses an existing user that is an administrator' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-TestFacts @{ UserExists = $true; UserIsAdmin = $true })
      $plan.Refusals | Should -BeExactly @('rpa-runner is an administrator. The bot user must be a standard user.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses -AutoSignIn for an existing user without -UserPassword' {
      $text = '-AutoSignIn for the existing user rpa-runner needs -UserPassword. A password the installer generated earlier is not known to anyone: set a new password for rpa-runner and pass it, or remove rpa-runner so the installer creates it again. A new password makes what the programs of rpa-runner protected with the old one unreadable (the entries of an authenticator application, the certificate of the runner), so where such data exists a new bot user (-User) is the safer way. After a new password the runner cannot read its certificate: remove it and put the new fingerprint into the n8n credential (docs/install/windows.md, section 10).'
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AutoSignIn = $true }) -Facts (New-TestFacts @{ UserExists = $true })
      $plan.Refusals | Should -BeExactly @($text)
      $plan.Steps.Count | Should -Be 0

      # Also on an upgrade of an install that did not turn automatic sign-in on for this user.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AutoSignIn = $true }) -Facts (New-InstalledFacts)
      $plan.Refusals | Should -BeExactly @($text)
    }

    It 'refuses a -UserPassword that is not the password of the existing user' {
      $parameters = New-TestParameters @{ AutoSignIn = $true; UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ UserExists = $true; UserPasswordWrong = $true })
      $plan.Refusals | Should -BeExactly @('The password given for rpa-runner is not correct.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses an upgrade for another user while automatic sign-in is set up for the first one' {
      $facts = New-InstalledFacts @{ InstalledAutoSignInUser = 'rpa-runner'; InstalledForUser = $false }
      $text = 'Automatic sign-in is set up for rpa-runner. Uninstall with -RemoveData first, then install for bot2.'
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2' }) -Facts $facts
      $plan.Refusals | Should -BeExactly @($text)
      $plan.Steps.Count | Should -Be 0

      # Also when automatic sign-in is asked for the new user, with or without its password.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2'; AutoSignIn = $true }) -Facts $facts
      $plan.Refusals | Should -BeExactly @($text)
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2'; AutoSignIn = $true; UserPassword = New-TestPassword }) -Facts $facts
      $plan.Refusals | Should -BeExactly @($text)

      # The same user: no refusal.
      $facts = New-InstalledFacts @{ InstalledAutoSignInUser = 'rpa-runner'; InstalledAutoSignInForUser = $true }
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts).Refusals.Count | Should -Be 0
    }

    # On Windows Server such an install is unattended (Context 'without a sign-in mode').
    It 'refuses a new local user without -AutoSignIn and without -UserPassword on Windows 10 or 11' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-TestFacts @{ IsServer = $false })
      $plan.Refusals | Should -BeExactly @('Give -UserPassword for the new user rpa-runner, or use -AutoSignIn to have a random password stored for automatic sign-in.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'on an upgrade with the runner running, refuses without -Force and warns with it' {
      $facts = New-InstalledFacts @{ RunnerRunning = $true }
      $text = 'The runner is running; a run in progress will fail.'

      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Refusals | Should -BeExactly @("$text Use -Force to continue.")
      $plan.Steps.Count | Should -Be 0

      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Force = $true }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @($text)
      $plan.Steps[0] | Should -BeExactly 'stop running services'
    }

    # Nobody signed in: the RPA Supervisor's session of the bot user stays for the idle time after the last connection
    # (the installer's own check of the runner among them), and the runner with it.
    It 'on an upgrade of an unattended install whose runner no run holds, says that the session ends by itself' {
      $idle = 'No run is in progress: the bot user is still signed in from the last connection to the runner, and the RPA Supervisor signs that session out by itself {0} s after that connection ended. Run this again then, or add -Force.'
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-UnattendedFacts @{ RunnerRunning = $true; RunnerIdle = $true })
      $plan.Refusals | Should -BeExactly @($idle -f 15)
      $plan.Steps.Count | Should -Be 0
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-UnattendedFacts @{ RunnerRunning = $true; RunnerIdle = $true; InstalledIdleSeconds = 40 })).Refusals | Should -BeExactly @($idle -f 40)
      # With -Force it goes on, and warns of no run that would fail.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Force = $true }) -Facts (New-UnattendedFacts @{ RunnerRunning = $true; RunnerIdle = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings | Should -Not -Contain 'The runner is running; a run in progress will fail.'
      $plan.Steps[0] | Should -BeExactly 'stop running services'
    }

    It 'on an upgrade whose runner a run may hold, refuses as before: <Why>' -ForEach @(
      @{ Why = 'unattended, and a run holds it'; Change = @{ InstalledMode = 'unattended'; RunnerIdle = $false } }
      @{ Why = 'not unattended'; Change = @{ InstalledMode = $null; RunnerIdle = $true } }
    ) {
      $Change.RunnerRunning = $true
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-UnattendedFacts $Change)).Refusals | Should -BeExactly @('The runner is running; a run in progress will fail. Use -Force to continue.')
    }

    # What Get-RpaMachineFacts reads for RunnerIdle: the runner's processes, install.json, the supervisor's state file
    # and the machine's TCP connections. Whatever is missing or does not fit counts as a run.
    It 'counts the runner as held by no run only in the supervisor''s session, listening, with no connection open: <Why>' -ForEach @(
      @{ Why = 'idle'; Sessions = @(3); State = '{"sessionId":3,"logonTime":"2026-11-12T21:00:00+00:00","lastFailure":null}'; Connections = @(); Idle = $true }
      @{ Why = 'a connection to the runner'; Sessions = @(3); State = '{"sessionId":3}'; Connections = @(@{ LocalPort = 18765; State = 'Established' }); Idle = $false }
      @{ Why = 'a connection to the browser'; Sessions = @(3); State = '{"sessionId":3}'; Connections = @(@{ LocalPort = 13000; State = 'Established' }); Idle = $false }
      @{ Why = 'a connection elsewhere only'; Sessions = @(3); State = '{"sessionId":3}'; Connections = @(@{ LocalPort = 18765; State = 'TimeWait' }, @{ LocalPort = 3389; State = 'Established' }); Idle = $true }
      @{ Why = 'a runner in another session'; Sessions = @(3, 4); State = '{"sessionId":3}'; Connections = @(); Idle = $false }
      @{ Why = 'no session in the state file'; Sessions = @(3); State = '{"sessionId":null,"lastFailure":"x"}'; Connections = @(); Idle = $false }
      @{ Why = 'a state file that does not parse'; Sessions = @(3); State = 'not json'; Connections = @(); Idle = $false }
      @{ Why = 'no runner listening behind the supervisor'; Sessions = @(3); State = '{"sessionId":3}'; Connections = $null; Idle = $false }
      @{ Why = 'an install.json without the inner ports'; Sessions = @(3); State = '{"sessionId":3}'; Connections = @(); Idle = $false; Old = $true }
    ) {
      $runners = @($Sessions | ForEach-Object { [pscustomobject]@{ SessionId = $_ } })
      $install = [pscustomobject]@{ runnerPort = 8765; browserPort = 3000; browser = $true; runnerInnerPort = 18765; browserInnerPort = 13000 }
      if ($Old) { $install = [pscustomobject]@{ runnerPort = 8765; browserPort = 3000; browser = $true } }
      $listening = @([pscustomobject]@{ LocalPort = 18765; State = 'Listen' })
      if ($null -eq $Connections) { $all = @() } else { $all = $listening + @($Connections | ForEach-Object { [pscustomobject]$_ }) }
      InModuleScope RpaInstall -Parameters @{ Runners = $runners; Install = $install; State = $State; All = $all } {
        param($Runners, $Install, $State, $All)
        Test-RpaRunnerIdle $Runners $Install $State $All
      } | Should -Be $Idle
    }

    It 'reads RunnerIdle for an unattended install with the runner running only, and an error leaves it false' {
      $script:ModuleSource | Should -Match ([regex]::Escape("if (`$facts.RunnerRunning -and `$facts.InstalledMode -eq 'unattended') {"))
      $script:ModuleSource | Should -Match ([regex]::Escape("`$facts.RunnerIdle = Test-RpaRunnerIdle `$runners `$install `$state @(Get-NetTCPConnection -ErrorAction Stop)"))
    }
  }

  Context 'who may connect' {
    BeforeAll { $script:SayWhich = 'Say which addresses may connect: -AllowFrom <n8n''s IP address>, or -AllowFromAnyAddress, or -NoFirewall.' }

    It 'refuses a first install with firewall rules and neither -AllowFrom nor -AllowFromAnyAddress' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = @() }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @($script:SayWhich)
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses -AllowFrom together with -AllowFromAnyAddress' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFromAnyAddress = $true }
      (Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)).Refusals | Should -BeExactly @($script:SayWhich)
    }

    It 'refuses <Value>, which is not an IP address or range' -ForEach @(
      @{ Value = 'n8n.example.com' }, @{ Value = 'LocalSubnet' }, @{ Value = '10.0.0.256' }, @{ Value = '10.0.0.0/33' }
      @{ Value = '10.0.0' }, @{ Value = '7' }, @{ Value = '10.0.0.5-10.0.0.9' }, @{ Value = 'fd00::/129' }, @{ Value = '10.0.0.5/' }
    ) {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = @('10.0.0.5', $Value) }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @("-AllowFrom: $Value is not an IP address or a range such as 10.0.0.0/24.")
      $plan.Steps.Count | Should -Be 0
    }

    It 'takes IPv4 and IPv6 addresses and ranges, and hands them to the firewall steps' {
      $given = @('10.0.0.5', '10.0.0.0/24', 'fd00::1', 'fd00::/8')
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = $given }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.AllowFrom | Should -BeExactly $given
    }

    # powershell -File ... -AllowFrom 10.0.0.5,10.0.0.6 hands the installer one string, not two.
    It 'takes several addresses in one string, separated by commas' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = @('10.0.0.5,10.0.0.6') }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.AllowFrom | Should -BeExactly @('10.0.0.5', '10.0.0.6')

      $parameters.AllowFrom = @(' 10.0.0.5 , 10.1.0.0/16,', 'fd00::1')
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.AllowFrom | Should -BeExactly @('10.0.0.5', '10.1.0.0/16', 'fd00::1')

      $parameters.AllowFrom = @('10.0.0.5,n8n.example.com')
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @('-AllowFrom: n8n.example.com is not an IP address or a range such as 10.0.0.0/24.')
    }

    # A range of every address would get round the two switches that stand in front of "any address".
    It 'refuses <Value>, a range with a prefix of 0, which is every address' -ForEach @(
      @{ Value = '0.0.0.0/0' }, @{ Value = '::/0' }, @{ Value = '10.0.0.0/0' }, @{ Value = 'fd00::/00' }
    ) {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = @('10.0.0.5', $Value) }
      foreach ($public in $false, $true) {
        $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ PublicNetwork = $public })
        $plan.Refusals | Should -BeExactly @("-AllowFrom $Value means every address. Use -AllowFromAnyAddress for that.")
        $plan.Steps.Count | Should -Be 0
      }
    }

    It '-AllowFromAnyAddress lets any address in' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = @(); AllowFromAnyAddress = $true }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.AllowFrom | Should -BeExactly @('any')
    }

    It 'an upgrade without either parameter keeps the recorded choice' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AllowFrom = @() }) -Facts (New-InstalledFacts @{ InstalledAllowFrom = @('10.1.2.3', '10.9.0.0/16') })
      $plan.Refusals.Count | Should -Be 0
      $plan.AllowFrom | Should -BeExactly @('10.1.2.3', '10.9.0.0/16')

      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AllowFrom = @() }) -Facts (New-InstalledFacts @{ InstalledAllowFrom = 'any' })
      $plan.AllowFrom | Should -BeExactly @('any')

      # An install whose record says nothing about the firewall (an earlier version made it): the upgrade has to say.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AllowFrom = @() }) -Facts (New-InstalledFacts @{ InstalledAllowFrom = $null })
      $plan.Refusals | Should -BeExactly @($script:SayWhich)
    }

    It 'an upgrade without firewall parameters of an install made with -NoFirewall leaves the firewall alone again' {
      $facts = New-InstalledFacts @{ InstalledAllowFrom = @('none'); PublicNetwork = $true }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AllowFrom = @() }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings.Count | Should -Be 0
      $plan.AllowFrom | Should -BeNullOrEmpty
      @($plan.Steps | Where-Object { $_ -match 'firewall' }).Count | Should -Be 0

      # With addresses the upgrade makes the rules.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.AllowFrom | Should -BeExactly @('10.0.0.5')
      $plan.Steps | Should -Contain 'add the runner firewall rule'

      # -IncludePublicNetwork alone still does not say who may connect.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AllowFrom = @(); IncludePublicNetwork = $true }) -Facts $facts
      $plan.Refusals | Should -BeExactly @($script:SayWhich)
    }

    It '-NoFirewall needs neither and makes no rule' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = @(); NoFirewall = $true }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.AllowFrom | Should -BeNullOrEmpty
    }
  }

  Context 'the address n8n reaches this machine at' {
    It 'takes -Address <Value> for the lines, and then asks nothing' -ForEach @(
      @{ Value = 'rpa.corp.example' }, @{ Value = '203.0.113.7' }, @{ Value = 'fd00::7' }, @{ Value = '[fd00::7]' }, @{ Value = 'bot-1' }
    ) {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword; Address = $Value }) -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.Address | Should -BeExactly $Value
      $plan.AskAddress | Should -BeFalse
    }

    It 'refuses -Address <Value>, which cannot go into a connection line' -ForEach @(
      @{ Value = 'evil.example/#token=x' }, @{ Value = 'two words' }, @{ Value = 'under_score.example' }, @{ Value = '10.0.0.256' }, @{ Value = 'https://rpa.example' }
    ) {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword; Address = $Value }) -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @("-Address: $Value is not a host name, an IPv4 address or an IPv6 address.")
      $plan.Steps.Count | Should -Be 0
    }

    It 'asks on an interactive install that has none, and not with -Force, -Unattended or -Address' {
      $facts = New-TestFacts
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts $facts).AskAddress | Should -BeTrue
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword; Force = $true }) -Facts $facts).AskAddress | Should -BeFalse
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; UnattendedGiven = $true }) -Facts $facts).AskAddress | Should -BeFalse
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword; Address = 'rpa.corp.example' }) -Facts $facts).AskAddress | Should -BeFalse
      # Without a mode on Windows Server the install is unattended by default: the person is there to answer YES.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Unattended | Should -BeTrue
      $plan.AskAddress | Should -BeTrue
      # A refused plan asks nothing.
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword; RunnerPort = 3000 }) -Facts $facts).AskAddress | Should -BeFalse
    }

    It 'keeps on an upgrade the address the install records, asks nothing then, and takes a new -Address over it' {
      $facts = New-InstalledFacts @{ InstalledAddress = 'rpa.corp.example' }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Address | Should -BeExactly 'rpa.corp.example'
      $plan.AskAddress | Should -BeFalse
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ Address = '203.0.113.7' }) -Facts $facts).Address | Should -BeExactly '203.0.113.7'
      # An install an earlier version made records none: the upgrade asks, once.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts)
      $plan.Address | Should -BeNullOrEmpty
      $plan.AskAddress | Should -BeTrue
    }
  }

  Context 'on which networks the firewall rules apply' {
    BeforeAll {
      $script:PublicRefusal = "This machine's network is Public, and -AllowFromAnyAddress does not open the ports on a Public network. Use -AllowFrom <n8n's IP address>, or add -IncludePublicNetwork, or use -NoFirewall."
      $script:PublicWarning = 'This machine is on a network that Windows treats as Public. The firewall rules are for Domain and Private networks, so they let nothing in on that network.'
      $script:PublicWarningOne = 'This machine is on a network that Windows treats as Public. The firewall rule is for Domain and Private networks, so it lets nothing in on that network.'
    }

    It 'with -AllowFrom addresses the rules apply on every network, also a Public one' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword }
      foreach ($public in $false, $true) {
        $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ PublicNetwork = $public })
        $plan.Refusals.Count | Should -Be 0
        $plan.Warnings.Count | Should -Be 0
        $plan.PublicNetwork | Should -BeTrue
      }
    }

    It 'with -AllowFromAnyAddress the rules apply on Domain and Private networks only, unless -IncludePublicNetwork is given' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = @(); AllowFromAnyAddress = $true }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.PublicNetwork | Should -BeFalse

      $parameters.IncludePublicNetwork = $true
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.AllowFrom | Should -BeExactly @('any')
      $plan.PublicNetwork | Should -BeTrue
    }

    It 'refuses a first install with -AllowFromAnyAddress on a Public network without -IncludePublicNetwork' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = @(); AllowFromAnyAddress = $true }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ PublicNetwork = $true })
      $plan.Refusals | Should -BeExactly @($script:PublicRefusal)
      $plan.Steps.Count | Should -Be 0

      $parameters.IncludePublicNetwork = $true
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ PublicNetwork = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings.Count | Should -Be 0
      $plan.PublicNetwork | Should -BeTrue
    }

    It '-NoFirewall on a Public network is not refused and not warned about' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = @(); AllowFromAnyAddress = $true; NoFirewall = $true }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ PublicNetwork = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings.Count | Should -Be 0
      $plan.PublicNetwork | Should -BeFalse
    }

    It 'an upgrade without firewall parameters keeps the recorded choice of networks' {
      $none = New-TestParameters @{ AllowFrom = @() }
      $plan = Get-RpaInstallPlan -Parameters $none -Facts (New-InstalledFacts @{ InstalledAllowFrom = 'any'; InstalledPublicNetwork = $true; PublicNetwork = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings.Count | Should -Be 0
      $plan.PublicNetwork | Should -BeTrue

      $plan = Get-RpaInstallPlan -Parameters $none -Facts (New-InstalledFacts @{ InstalledAllowFrom = 'any'; InstalledPublicNetwork = $false })
      $plan.PublicNetwork | Should -BeFalse

      # Recorded addresses: every network, whatever an earlier version recorded.
      $plan = Get-RpaInstallPlan -Parameters $none -Facts (New-InstalledFacts @{ InstalledAllowFrom = @('10.1.2.3'); InstalledPublicNetwork = $false })
      $plan.PublicNetwork | Should -BeTrue
    }

    It 'an upgrade with only -IncludePublicNetwork adds Public networks to a recorded any address' {
      $parameters = New-TestParameters @{ AllowFrom = @(); IncludePublicNetwork = $true }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-InstalledFacts @{ InstalledAllowFrom = 'any'; InstalledPublicNetwork = $false; PublicNetwork = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.AllowFrom | Should -BeExactly @('any')
      $plan.PublicNetwork | Should -BeTrue
    }

    It 'an upgrade that leaves any address on Domain and Private networks warns on a Public network' {
      $facts = New-InstalledFacts @{ InstalledAllowFrom = 'any'; InstalledPublicNetwork = $false; PublicNetwork = $true }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AllowFrom = @() }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @($script:PublicWarning)

      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AllowFrom = @(); AllowFromAnyAddress = $true }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @($script:PublicWarning)

      # Without the browser there is one rule.
      $facts.InstalledBrowser = $false
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AllowFrom = @(); WithBrowser = $false }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @($script:PublicWarningOne)
    }

    It '-IncludePublicNetwork alone does not say which addresses may connect' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword; AllowFrom = @(); IncludePublicNetwork = $true }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @('Say which addresses may connect: -AllowFrom <n8n''s IP address>, or -AllowFromAnyAddress, or -NoFirewall.')
    }

    It 'a rule for every network names all three kinds; one without Public names Domain and Private' {
      InModuleScope RpaInstall { Get-RpaFirewallProfiles $true } | Should -BeExactly @('Domain', 'Private', 'Public')
      InModuleScope RpaInstall { Get-RpaFirewallProfiles $false } | Should -BeExactly @('Domain', 'Private')
    }
  }

  Context 'what is already in the data directory' {
    BeforeAll { $script:Parameters = New-TestParameters @{ UserPassword = New-TestPassword } }

    It 'refuses a data directory that is a link or junction' {
      $plan = Get-RpaInstallPlan -Parameters $script:Parameters -Facts (New-TestFacts @{ DataDirState = New-PathState 'link' })
      $plan.Refusals | Should -BeExactly @('C:\ProgramData\RPA Runner is a link or junction. Remove it and run the installer again.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses a data directory that someone else owns' {
      $plan = Get-RpaInstallPlan -Parameters $script:Parameters -Facts (New-TestFacts @{ DataDirState = New-PathState 'theirs' })
      $plan.Refusals | Should -BeExactly @('C:\ProgramData\RPA Runner exists and is owned by BOT-PC\mallory. Check what is in it, remove it, and run the installer again.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses logs that is a link or junction, on a first install and on an upgrade' {
      $text = 'C:\ProgramData\RPA Runner\logs is a link or junction. Remove it and run the installer again.'
      $facts = New-TestFacts @{ DataDirState = New-PathState 'ours'; LogDirState = New-PathState 'link' }
      (Get-RpaInstallPlan -Parameters $script:Parameters -Facts $facts).Refusals | Should -BeExactly @($text)

      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ LogDirState = New-PathState 'link' })
      $plan.Refusals | Should -BeExactly @($text)
      $plan.Steps.Count | Should -Be 0
    }

    It 'takes over a logs folder that is no link, whoever owns it (the bot user may have made it again)' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ LogDirState = New-PathState 'theirs' })
      $plan.Refusals.Count | Should -Be 0
    }

    It 'refuses an existing <Name> that someone else owns' -ForEach @(@{ Name = 'policy.json' }, @{ Name = 'token' }, @{ Name = 'browser-token' }) {
      $files = @{ 'policy.json' = New-PathState 'missing'; 'token' = New-PathState 'missing'; 'browser-token' = New-PathState 'missing' }
      $files[$Name] = New-PathState 'theirs'
      $plan = Get-RpaInstallPlan -Parameters $script:Parameters -Facts (New-TestFacts @{ DataDirState = New-PathState 'ours'; DataFiles = $files })
      $plan.Refusals | Should -BeExactly @("C:\ProgramData\RPA Runner\$Name exists and is owned by BOT-PC\mallory. Check what is in it, remove it, and run the installer again.")
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses an existing <Name> that is a link' -ForEach @(@{ Name = 'policy.json' }, @{ Name = 'token' }, @{ Name = 'browser-token' }) {
      $files = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'ours' }
      $files[$Name] = New-PathState 'link'
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ DataFiles = $files })
      $plan.Refusals | Should -BeExactly @("C:\ProgramData\RPA Runner\$Name is a link or junction. Remove it and run the installer again.")
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses an existing <Name> that has a second name (a hard link)' -ForEach @(@{ Name = 'policy.json' }, @{ Name = 'token' }, @{ Name = 'browser-token' }) {
      $files = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'ours' }
      $files[$Name] = New-PathState 'hardlink'
      $text = "C:\ProgramData\RPA Runner\$Name has more than one name (a hard link). Check what it is, remove it, and run the installer again."
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ DataFiles = $files })
      $plan.Refusals | Should -BeExactly @($text)
      $plan.Steps.Count | Should -Be 0

      $facts = New-TestFacts @{ DataDirState = New-PathState 'ours'; DataFiles = $files }
      (Get-RpaInstallPlan -Parameters $script:Parameters -Facts $facts).Refusals | Should -BeExactly @($text)
    }

    # Before the first step the package's RpaPolicy.exe check runs the new runner's start checks of the kept policy
    # (Get-RpaPolicyProblem): an upgrade must not leave a runner that does not start.
    It 'refuses a kept policy the runner of this package would not start with, in the runner''s own words' {
      $why = 'C:\ProgramData\RPA Runner\policy.json: the helper process pattern "C:\Users\bot\AppData\Local\Microsoft\EdgeWebView\Application\*\msedgewebview2.exe" is refused because BOT-PC\bot can create files or folders in it; install the helper where only administrators can change files (for WebView2, the machine-wide runtime under Program Files) or remove the pattern'
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ PolicyProblem = $why })
      $plan.Refusals | Should -BeExactly @("The runner of this package would not start with the policy that is there: $why. Change the policy, then run the installer again.")
      $plan.Steps.Count | Should -Be 0
    }

    It 'puts together the rows RpaPolicy.exe prints a long line in, and says so when the package has no RpaPolicy.exe' {
      $rows = "C:\ProgramData\RPA Runner\policy.json: the helper process pattern `r`n        ""C:\Users\bot\*\msedgewebview2.exe"" is refused`r`nPress Enter to close.`r`n"
      InModuleScope RpaInstall -Parameters @{ Rows = $rows } { Join-RpaToolRows $Rows } | Should -BeExactly 'C:\ProgramData\RPA Runner\policy.json: the helper process pattern "C:\Users\bot\*\msedgewebview2.exe" is refused'
      $why = InModuleScope RpaInstall -Parameters @{ Exe = (Join-Path $TestDrive 'missing.exe') } { Get-RpaPolicyProblem $Exe }
      $why | Should -BeLike 'the package has no *missing.exe to check it with'
      # The package's own program, the one the install copies: never one on the PATH.
      $script:ModuleSource | Should -Match ([regex]::Escape("`$exe = Join-Path (Join-Path `$SourceDir 'runner') 'RpaPolicy.exe'"))
    }

    It 'on a first install, refuses a data directory that holds <Why>' -ForEach @(
      @{ Why = 'a link or junction'; Link = @{ Path = 'C:\ProgramData\RPA Runner\exports'; IsLink = $true; Links = 1 }
        Text = 'C:\ProgramData\RPA Runner\exports is a link or junction. Remove it and run the installer again.' }
      @{ Why = 'a file with a second name'; Link = @{ Path = 'C:\ProgramData\RPA Runner\logs\runner.out.log'; IsLink = $false; Links = 2 }
        Text = 'C:\ProgramData\RPA Runner\logs\runner.out.log has more than one name (a hard link). Check what it is, remove it, and run the installer again.' }
    ) {
      # Also when everything in it belongs to the user of this run.
      $entries = New-DataEntries @{ Link = $Link; Owners = @(New-OwnerEntry $script:BotSid 'BOT-PC\rpa-runner' 4 'exports' 1) }
      $facts = New-TestFacts @{ UserExists = $true; UserSid = $script:BotSid; DataDirState = New-PathState 'ours'; DataDirEntries = $entries }
      $plan = Get-RpaInstallPlan -Parameters $script:Parameters -Facts $facts
      $plan.Refusals | Should -BeExactly @($Text)
      $plan.Steps.Count | Should -Be 0
    }

    # The bot user can make a folder that administrators cannot list; what is in it cannot be judged.
    It 'on a first install, refuses a data directory that holds something the installer cannot read, and names it' {
      $entries = New-DataEntries @{
        Unreadable = @{ Path = 'C:\ProgramData\RPA Runner\exports\closed'; Owner = 'BOT-PC\rpa-runner' }
        Owners     = @(New-OwnerEntry $script:BotSid 'BOT-PC\rpa-runner' 4 'exports' 1)
      }
      $facts = New-TestFacts @{ UserExists = $true; UserSid = $script:BotSid; DataDirState = New-PathState 'ours'; DataDirEntries = $entries }
      $plan = Get-RpaInstallPlan -Parameters $script:Parameters -Facts $facts
      $plan.Refusals | Should -BeExactly @('C:\ProgramData\RPA Runner\exports\closed exists and is owned by BOT-PC\rpa-runner. Check what is in it, remove it, and run the installer again.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'on an upgrade for the same user, does not mind something in the data directory that it cannot read' {
      $entries = New-DataEntries @{ Unreadable = @{ Path = 'C:\ProgramData\RPA Runner\exports\closed'; Owner = 'BOT-PC\rpa-runner' } }
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ DataDirEntries = $entries })).Refusals.Count | Should -Be 0
    }

    # What an uninstall kept: the bot user's logs, certificates and exports are its own.
    It 'a first install for a user that exists takes a data directory in which everything belongs to Administrators, SYSTEM or that user' {
      $files = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'ours' }
      $entries = New-DataEntries @{ Owners = @(New-OwnerEntry $script:BotSid 'BOT-PC\rpa-runner' 12 'exports' 1) }
      $facts = New-TestFacts @{
        UserExists = $true; UserSid = $script:BotSid; DataDirEntries = $entries; DataFiles = $files
        DataDirState = New-PathState 'ours'; LogDirState = New-PathState 'ours'; PolicyBackupsState = New-PathState 'ours'
      }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Questions.Count | Should -Be 0
      foreach ($step in 'write policy', 'write token', 'write browser-token', 'create user') { $plan.Steps | Should -Not -Contain $step }
      $plan.Steps | Should -Contain 'protect the data directory'
    }

    It 'refuses once, with their number and the first of them, what belongs to other accounts' {
      $entries = New-DataEntries @{ Owners = @(
          (New-OwnerEntry $script:BotSid 'BOT-PC\rpa-runner' 12 'exports' 1)
          (New-OwnerEntry 'S-1-5-21-1-2-3-1002' 'BOT-PC\mallory' 2 'browser-key.pem' 7)
          (New-OwnerEntry 'S-1-5-21-1-2-3-1003' 'BOT-PC\bot2' 1 'logs\old.log' 3)
        ) }
      $facts = New-TestFacts @{ UserExists = $true; UserSid = $script:BotSid; DataDirState = New-PathState 'ours'; DataDirEntries = $entries }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Refusals | Should -BeExactly @('3 entries in C:\ProgramData\RPA Runner belong to other accounts (the first: C:\ProgramData\RPA Runner\logs\old.log, owned by BOT-PC\bot2). Remove the data directory with Uninstall-Rpa.ps1 -RemoveData, or remove those entries, and run the installer again.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'says it in the singular for one entry' {
      $entries = New-DataEntries @{ Owners = @(New-OwnerEntry 'S-1-5-21-1-2-3-1002' 'BOT-PC\mallory' 1 'browser-key.pem' 7) }
      $facts = New-TestFacts @{ UserExists = $true; UserSid = $script:BotSid; DataDirState = New-PathState 'ours'; DataDirEntries = $entries }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Refusals | Should -BeExactly @('1 entry in C:\ProgramData\RPA Runner belongs to another account (C:\ProgramData\RPA Runner\browser-key.pem, owned by BOT-PC\mallory). Remove the data directory with Uninstall-Rpa.ps1 -RemoveData, or remove that entry, and run the installer again.')
    }

    # An account of the same name made earlier has another SID; and a user this run creates did not exist when the
    # entries were made.
    It 'when this run creates the user, nothing in the data directory is its own' {
      $entries = New-DataEntries @{ Owners = @(New-OwnerEntry 'S-1-5-21-1-2-3-1001' 'S-1-5-21-1-2-3-1001' 9 'exports' 1) }
      $facts = New-TestFacts @{ DataDirState = New-PathState 'ours'; DataDirEntries = $entries }
      $plan = Get-RpaInstallPlan -Parameters $script:Parameters -Facts $facts
      $plan.Refusals | Should -BeExactly @('9 entries in C:\ProgramData\RPA Runner belong to other accounts (the first: C:\ProgramData\RPA Runner\exports, owned by S-1-5-21-1-2-3-1001). Remove the data directory with Uninstall-Rpa.ps1 -RemoveData, or remove those entries, and run the installer again.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'counts everything in policy-backups that Administrators or SYSTEM do not own, also what belongs to the user of this run' {
      $entries = New-DataEntries @{
        Owners  = @(New-OwnerEntry $script:BotSid 'BOT-PC\rpa-runner' 12 'exports' 1)
        Backups = @(New-OwnerEntry $script:BotSid 'BOT-PC\rpa-runner' 2 'policy-backups\policy-1.json' 5)
      }
      $facts = New-TestFacts @{ UserExists = $true; UserSid = $script:BotSid; DataDirState = New-PathState 'ours'; DataDirEntries = $entries }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Refusals | Should -BeExactly @('2 entries in C:\ProgramData\RPA Runner belong to other accounts (the first: C:\ProgramData\RPA Runner\policy-backups\policy-1.json, owned by BOT-PC\rpa-runner). Remove the data directory with Uninstall-Rpa.ps1 -RemoveData, or remove those entries, and run the installer again.')
    }

    It 'on an upgrade for the same user, does not judge who owns what is in the data directory' {
      $entries = New-DataEntries @{
        Owners = @((New-OwnerEntry $script:BotSid 'BOT-PC\rpa-runner' 12 'exports' 1), (New-OwnerEntry 'S-1-5-21-1-2-3-1002' 'BOT-PC\mallory' 2 'browser-key.pem' 7))
      }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ DataDirEntries = $entries })
      $plan.Refusals.Count | Should -Be 0
      $plan.Questions.Count | Should -Be 0
    }

    # The installer sets the rules of the data directory and of logs\ on every run, and they pass on to what is inside:
    # through a second name, to another file.
    It 'on an upgrade for the same user, refuses <Why> anywhere in the data directory' -ForEach @(
      @{ Why = 'a file with a second name'; Link = @{ Path = 'C:\ProgramData\RPA Runner\logs\planted.log'; IsLink = $false; Links = 2 }
        Text = 'C:\ProgramData\RPA Runner\logs\planted.log has more than one name (a hard link). Check what it is, remove it, and run the installer again.' }
      @{ Why = 'a link or junction'; Link = @{ Path = 'C:\ProgramData\RPA Runner\exports\x'; IsLink = $true; Links = 1 }
        Text = 'C:\ProgramData\RPA Runner\exports\x is a link or junction. Remove it and run the installer again.' }
    ) {
      $entries = New-DataEntries @{ Link = $Link; Owners = @(New-OwnerEntry $script:BotSid 'BOT-PC\rpa-runner' 12 'logs\runner.out.log' 1) }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ DataDirEntries = $entries })
      $plan.Refusals | Should -BeExactly @($Text)
      $plan.Steps.Count | Should -Be 0
    }

    It 'on an upgrade for another user, what the user before left there belongs to another account' {
      $entries = New-DataEntries @{ Owners = @((New-OwnerEntry $script:BotSid 'BOT-PC\rpa-runner' 12 'exports' 1), (New-OwnerEntry 'S-1-5-21-1-2-3-1003' 'BOT-PC\bot2' 1 'logs\x.log' 2)) }
      $facts = New-InstalledFacts @{ InstalledForUser = $false; UserSid = 'S-1-5-21-1-2-3-1003'; DataDirEntries = $entries }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2' }) -Facts $facts
      $plan.Refusals | Should -BeExactly @('12 entries in C:\ProgramData\RPA Runner belong to other accounts (the first: C:\ProgramData\RPA Runner\exports, owned by BOT-PC\rpa-runner). Remove the data directory with Uninstall-Rpa.ps1 -RemoveData, or remove those entries, and run the installer again.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'on an upgrade that creates the user again, what the removed user left there belongs to another account' {
      $entries = New-DataEntries @{ Owners = @(New-OwnerEntry $script:BotSid $script:BotSid 12 'exports' 1) }
      $facts = New-InstalledFacts @{ UserExists = $false; UserSid = $null; DataDirEntries = $entries }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts $facts
      $plan.Refusals | Should -BeExactly @("12 entries in C:\ProgramData\RPA Runner belong to other accounts (the first: C:\ProgramData\RPA Runner\exports, owned by $($script:BotSid)). Remove the data directory with Uninstall-Rpa.ps1 -RemoveData, or remove those entries, and run the installer again.")
    }

    It 'refuses a policy-backups folder that is a link, or that someone else owns, on a first install and on an upgrade' {
      $link = 'C:\ProgramData\RPA Runner\policy-backups is a link or junction. Remove it and run the installer again.'
      $owned = 'C:\ProgramData\RPA Runner\policy-backups exists and is owned by BOT-PC\mallory. Check what is in it, remove it, and run the installer again.'
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ PolicyBackupsState = New-PathState 'link' })
      $plan.Refusals | Should -BeExactly @($link)
      $plan.Steps.Count | Should -Be 0
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ PolicyBackupsState = New-PathState 'theirs' })).Refusals | Should -BeExactly @($owned)

      $facts = New-TestFacts @{ DataDirState = New-PathState 'ours'; PolicyBackupsState = New-PathState 'theirs' }
      (Get-RpaInstallPlan -Parameters $script:Parameters -Facts $facts).Refusals | Should -BeExactly @($owned)
      # One that is missing is no reason to refuse: the step that protects the data directory makes it.
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ PolicyBackupsState = New-PathState 'missing' })).Refusals.Count | Should -Be 0
    }

    # The policy tool copies a change file into policy-changes\ before it applies it, and trusts the folder as it trusts
    # policy-backups\: the bot user could have made it first.
    It 'refuses a policy-changes folder that is a link, or that someone else owns, on a first install and on an upgrade' {
      $link = 'C:\ProgramData\RPA Runner\policy-changes is a link or junction. Remove it and run the installer again.'
      $owned = 'C:\ProgramData\RPA Runner\policy-changes exists and is owned by BOT-PC\mallory. Check what is in it, remove it, and run the installer again.'
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ PolicyChangesState = New-PathState 'link' })
      $plan.Refusals | Should -BeExactly @($link)
      $plan.Steps.Count | Should -Be 0
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ PolicyChangesState = New-PathState 'theirs' })).Refusals | Should -BeExactly @($owned)

      $facts = New-TestFacts @{ DataDirState = New-PathState 'ours'; PolicyChangesState = New-PathState 'theirs' }
      (Get-RpaInstallPlan -Parameters $script:Parameters -Facts $facts).Refusals | Should -BeExactly @($owned)
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ PolicyChangesState = New-PathState 'missing' })).Refusals.Count | Should -Be 0
    }

    It 'judges policy-changes as it judges policy-backups: the folder under its own name, what is in it owned by Administrators or SYSTEM only, created with the same rules' {
      $script:ModuleSource | Should -Match ([regex]::Escape("ChangesDir    = Join-Path `$dataDir 'policy-changes'"))
      $source = $script:ModuleSource
      $source | Should -Match ([regex]::Escape("(@(`$script:DataFiles.Keys) + 'policy-backups' + 'policy-changes' + 'logs') -contains `$entry.Name"))
      $source | Should -Match ([regex]::Escape("InBackups = (`$directory.InBackups -or (`$top -and @('policy-backups', 'policy-changes') -contains `$entry.Name))"))
      $source | Should -Match ([regex]::Escape("New-RpaProtectedFolder `$Layout.ChangesDir (Get-RpaAccessRules 'backups' `$Sid)`n  Assert-RpaPathUsable `$Layout.ChangesDir `$true"))
      $source | Should -Match ([regex]::Escape("`$facts.PolicyChangesState = Get-RpaPathState `$layout.ChangesDir"))
    }

    It 'a first install over a data directory that Administrators or SYSTEM own keeps its files and writes what is missing' {
      $files = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'missing' }
      $facts = New-TestFacts @{ DataDirState = New-PathState 'ours'; LogDirState = New-PathState 'ours'; DataFiles = $files }
      $plan = Get-RpaInstallPlan -Parameters $script:Parameters -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps | Should -Contain 'write browser-token'
      foreach ($step in 'write policy', 'write token') { $plan.Steps | Should -Not -Contain $step }
    }

    It 'refuses a scheduled task folder that someone else owns' {
      $plan = Get-RpaInstallPlan -Parameters $script:Parameters -Facts (New-TestFacts @{ TaskFolderOwner = 'BOT-PC\mallory' })
      $plan.Refusals | Should -BeExactly @('The scheduled task folder \RPA\ exists and is owned by BOT-PC\mallory. Check what is in it, remove it, and run the installer again.')
      $plan.Steps.Count | Should -Be 0
    }
  }

  Context 'an upgrade with another -User' {
    BeforeAll {
      $script:NotTheUser = 'bot2 is not the user this install was made for (rpa-runner).'
      $script:TokensReplaced = 'rpa-runner could read the tokens in the data directory, so both are replaced; the n8n credentials then need the new tokens.'
    }

    It 'says so and has it confirmed: a question without -Force, a warning with it' {
      $facts = New-InstalledFacts @{ InstalledForUser = $false; UserSid = 'S-1-5-21-1-2-3-1003' }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2' }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Questions | Should -BeExactly @($script:NotTheUser, $script:TokensReplaced)
      $plan.Warnings.Count | Should -Be 0
      $plan.Steps | Should -Not -Contain 'create user'

      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2'; Force = $true }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Questions.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @($script:NotTheUser, $script:TokensReplaced)
    }

    # A mistyped name: the user does not exist and would be created.
    It 'says so before it creates a user of that name' {
      $facts = New-InstalledFacts @{ InstalledForUser = $false; UserExists = $false; UserSid = $null }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2'; UserPassword = New-TestPassword }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Questions | Should -BeExactly @($script:NotTheUser, $script:TokensReplaced)
      $plan.Steps | Should -Contain 'create user'
    }

    It 'asks nothing for the user of the install, on a first install, or when the recorded user is created again' {
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts)).Questions.Count | Should -Be 0
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts (New-TestFacts)).Questions.Count | Should -Be 0
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts (New-InstalledFacts @{ UserExists = $false; UserSid = $null })
      $plan.Refusals.Count | Should -Be 0
      $plan.Questions.Count | Should -Be 0
    }
  }

  # The user the install was made for before could read both tokens.
  Context 'a change of user replaces the tokens' {
    BeforeAll {
      $script:Replaced = '{0} could read the tokens in the data directory, so both are replaced; the n8n credentials then need the new tokens.'
      $script:OtherSid = 'S-1-5-21-1-2-3-1003'
      $script:Kept = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'ours' }
      # A data directory an uninstall kept, with no install: its access rules name the bot user of that install.
      function New-KeptDataFacts([hashtable]$Change = @{}) {
        $facts = New-TestFacts @{
          DataDirState = New-PathState 'ours'; LogDirState = New-PathState 'ours'; PolicyBackupsState = New-PathState 'ours'
          DataFiles = $script:Kept; DataDirEntries = New-DataEntries
          EarlierUsers = @(@{ Sid = $script:BotSid; Name = 'rpa-runner' })
        }
        foreach ($key in $Change.Keys) { $facts[$key] = $Change[$key] }
        $facts
      }
    }

    It 'an upgrade for another user removes both tokens before that user gets its access, writes new ones and says so with the question' {
      $facts = New-InstalledFacts @{ InstalledForUser = $false; UserSid = $script:OtherSid }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2' }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Questions | Should -BeExactly @('bot2 is not the user this install was made for (rpa-runner).', ($script:Replaced -f 'rpa-runner'))
      $plan.Warnings.Count | Should -Be 0
      $plan.Steps | Should -BeExactly @(
        'stop running services'
        'copy program files'
        'remove the old tokens'
        'protect the data directory'
        'write token'
        'write browser-token'
        'add the runner firewall rule'
        'add the browser firewall rule'
        'register the runner task'
        'register the browser task'
        'write install.json'
        'add the Start menu shortcut'
        'start tasks'
      )
    }

    It 'with -Force the same lines are warnings' {
      $facts = New-InstalledFacts @{ InstalledForUser = $false; UserSid = $script:OtherSid }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2'; Force = $true }) -Facts $facts
      $plan.Questions.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @('bot2 is not the user this install was made for (rpa-runner).', ($script:Replaced -f 'rpa-runner'))
      $plan.Steps | Should -Contain 'remove the old tokens'
    }

    It 'an upgrade for another user with -NoBrowser removes both tokens and writes the runner token only' {
      $facts = New-InstalledFacts @{ InstalledForUser = $false; UserSid = $script:OtherSid }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2'; NoBrowser = $true; WithBrowser = $false }) -Facts $facts
      $plan.Questions | Should -BeExactly @('bot2 is not the user this install was made for (rpa-runner).', 'rpa-runner could read the tokens in the data directory, so the runner token is replaced and the browser token removed; the n8n credentials then need the new runner token.')
      $plan.Steps | Should -Contain 'remove the old tokens'
      $plan.Steps | Should -Contain 'write token'
      $plan.Steps | Should -Not -Contain 'write browser-token'
    }

    It 'an upgrade that creates another user replaces the tokens too' {
      $facts = New-InstalledFacts @{ InstalledForUser = $false; UserExists = $false; UserSid = $null }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2'; UserPassword = New-TestPassword }) -Facts $facts
      $plan.Steps[0..3] | Should -BeExactly @('stop running services', 'copy program files', 'create user', 'remove the old tokens')
      $plan.Questions[1] | Should -BeExactly ($script:Replaced -f 'rpa-runner')
    }

    It 'a first install over a data directory whose access rules name another user replaces the tokens and warns' {
      $facts = New-KeptDataFacts @{ UserExists = $true; UserSid = $script:OtherSid }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2' }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Questions.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @($script:Replaced -f 'rpa-runner')
      $plan.Steps | Should -BeExactly @(
        'copy program files'
        'remove the old tokens'
        'protect the data directory'
        'write token'
        'write browser-token'
        'add the runner firewall rule'
        'add the browser firewall rule'
        'register the runner task'
        'register the browser task'
        'write install.json'
        'add the Start menu shortcut'
      )
    }

    It 'a first install that creates the user over such a data directory replaces the tokens' {
      $facts = New-KeptDataFacts
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @($script:Replaced -f 'rpa-runner')
      $plan.Steps[0..2] | Should -BeExactly @('copy program files', 'create user', 'remove the old tokens')
    }

    It 'keeps the tokens for <Why>' -ForEach @(
      @{ Why = 'an upgrade for the same user'; Kind = 'upgrade' }
      @{ Why = 'a first install for the user the access rules name'; Kind = 'same' }
      @{ Why = 'a first install over a data directory whose rules name nobody'; Kind = 'nobody' }
      @{ Why = 'a change of user with no token there'; Kind = 'none' }
    ) {
      switch ($Kind) {
        'upgrade' { $parameters = New-TestParameters; $facts = New-InstalledFacts }
        'same' { $parameters = New-TestParameters; $facts = New-KeptDataFacts @{ UserExists = $true; UserSid = $script:BotSid } }
        'nobody' { $parameters = New-TestParameters @{ User = 'bot2' }; $facts = New-KeptDataFacts @{ UserExists = $true; UserSid = $script:OtherSid; EarlierUsers = @() } }
        'none' {
          $parameters = New-TestParameters @{ User = 'bot2'; Force = $true }
          $missing = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'missing'; 'browser-token' = New-PathState 'missing' }
          $facts = New-InstalledFacts @{ InstalledForUser = $false; UserSid = $script:OtherSid; DataFiles = $missing }
        }
      }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps | Should -Not -Contain 'remove the old tokens'
      @($plan.Warnings + $plan.Questions | Where-Object { $_ -like '*could read the tokens*' }).Count | Should -Be 0
      if ($Kind -ne 'none') { foreach ($step in 'write token', 'write browser-token') { $plan.Steps | Should -Not -Contain $step } }
    }
  }

  Context 'warnings' {
    It "warns when the user's password expires and automatic sign-in is asked for" {
      $parameters = New-TestParameters @{ AutoSignIn = $true; UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ UserExists = $true; UserPasswordExpires = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @("rpa-runner's password expires; automatic sign-in stops working when it does, until the new one is stored with rpa set-password.")
    }

    It 'gives no warning on a clean first install' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword }
      (Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)).Warnings.Count | Should -Be 0
    }

    It 'warns when it could not be checked whether the user is an administrator' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-TestFacts @{ UserExists = $true; UserAdminUnknown = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @('Could not check whether rpa-runner is an administrator. The bot user must be a standard user.')
    }

    It 'warns when the given password could not be checked' {
      $parameters = New-TestParameters @{ AutoSignIn = $true; UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ UserExists = $true; UserPasswordProblem = 'The account is disabled.' })
      $plan.Refusals.Count | Should -Be 0
      $plan.Warnings | Should -BeExactly @('The password given for rpa-runner could not be checked: The account is disabled.')
    }

  }

  Context 'steps' {
    It 'a first install on a clean machine lists every step in order' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AutoSignIn = $true }) -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps | Should -BeExactly @(
        'copy program files'
        'create user'
        'protect the data directory'
        'write policy'
        'write token'
        'write browser-token'
        'add the runner firewall rule'
        'add the browser firewall rule'
        'register the runner task'
        'register the browser task'
        'write install.json'
        'store sign-in password'
        'turn on automatic sign-in'
        'keep the desktop unlocked'
        'add the Start menu shortcut'
      )
    }

    It 'an upgrade keeps the policy, tokens and user' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts)
      $plan.Refusals.Count | Should -Be 0
      foreach ($step in 'write policy', 'write token', 'write browser-token', 'create user') { $plan.Steps | Should -Not -Contain $step }
      $plan.Steps | Should -BeExactly @(
        'stop running services'
        'copy program files'
        'protect the data directory'
        'add the runner firewall rule'
        'add the browser firewall rule'
        'register the runner task'
        'register the browser task'
        'write install.json'
        'add the Start menu shortcut'
        'start tasks'
      )
    }

    It 'an upgrade writes a file that is missing: browser-token after an install with -NoBrowser' {
      $files = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'missing' }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ InstalledBrowser = $false; DataFiles = $files })
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps | Should -Contain 'write browser-token'
      foreach ($step in 'write policy', 'write token', 'create user') { $plan.Steps | Should -Not -Contain $step }
      [array]::IndexOf($plan.Steps, 'write browser-token') | Should -BeGreaterThan ([array]::IndexOf($plan.Steps, 'protect the data directory'))
    }

    It 'an upgrade creates a local user that is missing, as a first install does' {
      $facts = New-InstalledFacts @{ UserExists = $false }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps[0..2] | Should -BeExactly @('stop running services', 'copy program files', 'create user')

      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Refusals | Should -BeExactly @('Give -UserPassword for the new user rpa-runner, or use -AutoSignIn to have a random password stored for automatic sign-in.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'a domain user that exists gets tasks and no create user step' {
      $parameters = New-TestParameters @{ User = 'CORP\svc-rpa' }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ UserIsDomain = $true; UserExists = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps | Should -Contain 'register the runner task'
      $plan.Steps | Should -Contain 'register the browser task'
      $plan.Steps | Should -Not -Contain 'create user'
    }

    It "an existing local user is taken as it is, also when -UserPassword is given (its password is never changed)" {
      $parameters = New-TestParameters @{ AutoSignIn = $true; UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ UserExists = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps | Should -Not -Contain 'create user'
      $plan.Steps | Should -Contain 'store sign-in password'
    }

    It '-NoBrowser leaves out the browser task, port check and firewall rule' {
      $parameters = New-TestParameters @{ NoBrowser = $true; WithBrowser = $false; UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ PortsInUse = @{ 3000 = 'node' } })
      $plan.Refusals.Count | Should -Be 0
      foreach ($step in 'register the browser task', 'add the browser firewall rule', 'write browser-token') { $plan.Steps | Should -Not -Contain $step }
      foreach ($step in 'register the runner task', 'add the runner firewall rule', 'write token') { $plan.Steps | Should -Contain $step }
    }

    It '-NoBrowser on an upgrade removes the browser task and firewall rule of the earlier install' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ NoBrowser = $true; WithBrowser = $false }) -Facts (New-InstalledFacts)
      $plan.Steps | Should -Contain 'remove the browser firewall rule'
      $plan.Steps | Should -Contain 'remove the browser task'
      foreach ($step in 'register the browser task', 'add the browser firewall rule') { $plan.Steps | Should -Not -Contain $step }
    }

    It '-NoFirewall leaves the firewall alone' {
      $parameters = New-TestParameters @{ NoFirewall = $true; UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      @($plan.Steps | Where-Object { $_ -match 'firewall' }).Count | Should -Be 0
      $plan.Steps | Should -Contain 'register the browser task'
    }

    It '-AutoSignIn adds the three sign-in steps, in order, after install.json is written' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AutoSignIn = $true }) -Facts (New-TestFacts)
      @($plan.Steps | Where-Object { $script:SignInSteps -contains $_ }) | Should -BeExactly $script:SignInSteps
      [array]::IndexOf($plan.Steps, 'write install.json') | Should -BeLessThan ([array]::IndexOf($plan.Steps, 'store sign-in password'))
    }

    It 'without -AutoSignIn no sign-in step is listed' {
      $parameters = New-TestParameters @{ UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      foreach ($step in $script:SignInSteps) { $plan.Steps | Should -Not -Contain $step }
      $plan.Steps | Should -Contain 'create user'
    }

    It 'an upgrade with -AutoSignIn keeps automatic sign-in an earlier run turned on for the same user: no -UserPassword, no sign-in step' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AutoSignIn = $true }) -Facts (New-InstalledFacts @{ InstalledAutoSignInForUser = $true })
      $plan.Refusals.Count | Should -Be 0
      foreach ($step in $script:SignInSteps) { $plan.Steps | Should -Not -Contain $step }
    }

    It 'an upgrade with -AutoSignIn whose recorded user is missing creates it and sets automatic sign-in up again' {
      $facts = New-InstalledFacts @{ UserExists = $false; InstalledAutoSignInForUser = $true }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AutoSignIn = $true }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps | Should -Contain 'create user'
      @($plan.Steps | Where-Object { $script:SignInSteps -contains $_ }) | Should -BeExactly $script:SignInSteps
    }

    It 'that upgrade with -UserPassword stores the password again and changes nothing else about sign-in' {
      $parameters = New-TestParameters @{ AutoSignIn = $true; UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-InstalledFacts @{ InstalledAutoSignInForUser = $true })
      $plan.Refusals.Count | Should -Be 0
      @($plan.Steps | Where-Object { $script:SignInSteps -contains $_ }) | Should -BeExactly @('store sign-in password')
    }
  }

  # The browser is added with -WithBrowser. An upgrade keeps what the install has; -NoBrowser removes it.
  Context 'the browser' {
    BeforeAll {
      $script:BrowserSteps = @('write browser-token', 'add the browser firewall rule', 'register the browser task')
      $script:RemoveSteps = @('remove the browser firewall rule', 'remove the browser task', 'remove the browser token and certificate')
      $script:Missing = 'The browser files are not in C:\Program Files\RPA package\0.3.0\rpa-windows-x64: run Get-Rpa.ps1 -WithBrowser, or unpack rpa-browser-windows-x64.zip into that folder (Expand-Archive <path of the zip> -DestinationPath "C:\Program Files\RPA package\0.3.0\rpa-windows-x64") and run this again.'
      $script:KeptMissing = 'This install has the browser, and its files are not in C:\Program Files\RPA package\0.3.0\rpa-windows-x64: run Get-Rpa.ps1 -WithBrowser, unpack rpa-browser-windows-x64.zip into that folder (Expand-Archive <path of the zip> -DestinationPath "C:\Program Files\RPA package\0.3.0\rpa-windows-x64") and run this again, or remove the browser with -NoBrowser.'
    }

    It 'a first install without -WithBrowser has no browser: no token, firewall rule, task or port check for it' {
      $parameters = New-TestParameters @{ WithBrowser = $false; UserPassword = New-TestPassword }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts @{ PortsInUse = @{ 3000 = 'node' }; BrowserFiles = 'missing'; BrowserVersion = $null })
      $plan.Refusals.Count | Should -Be 0
      $plan.Browser | Should -BeFalse
      foreach ($step in $script:BrowserSteps + $script:RemoveSteps) { $plan.Steps | Should -Not -Contain $step }
      foreach ($step in 'write token', 'add the runner firewall rule', 'register the runner task') { $plan.Steps | Should -Contain $step }
    }

    It 'a first install with -WithBrowser has the browser' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.Browser | Should -BeTrue
      foreach ($step in $script:BrowserSteps) { $plan.Steps | Should -Contain $step }
    }

    It 'refuses -WithBrowser together with -NoBrowser' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ NoBrowser = $true; UserPassword = New-TestPassword }) -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @('-WithBrowser and -NoBrowser cannot be used together: -WithBrowser adds the browser, -NoBrowser leaves it out or removes it. Choose one.')
      $plan.Steps.Count | Should -Be 0
    }

    It '-WithBrowser without the browser files in the package folder is refused before the first step, in one sentence that says how to get them' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts (New-TestFacts @{ BrowserFiles = 'missing'; BrowserVersion = $null })
      $plan.Refusals | Should -BeExactly @($script:Missing)
      $plan.Steps.Count | Should -Be 0
      # The same on an upgrade of an install without the browser, which -WithBrowser adds it to.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ InstalledBrowser = $false; BrowserFiles = 'missing'; BrowserVersion = $null })
      $plan.Refusals | Should -BeExactly @($script:Missing)
    }

    It 'refuses browser files of another version than the package' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts (New-TestFacts @{ BrowserVersion = '0.2.0' })
      $plan.Refusals | Should -BeExactly @('The browser files in C:\Program Files\RPA package\0.3.0\rpa-windows-x64 are of version 0.2.0, and the package is version 0.3.0: unpack the rpa-browser-windows-x64.zip of version 0.3.0 into that folder.')
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false }) -Facts (New-InstalledFacts @{ BrowserVersion = '0.2.0' })
      $plan.Refusals | Should -BeExactly @('This install has the browser, and the browser files in C:\Program Files\RPA package\0.3.0\rpa-windows-x64 are of version 0.2.0, and the package is version 0.3.0: unpack the rpa-browser-windows-x64.zip of version 0.3.0 into that folder, or remove the browser with -NoBrowser.')
    }

    It 'an upgrade of an install with the browser keeps it without either switch, and then needs its files' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false }) -Facts (New-InstalledFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.Browser | Should -BeTrue
      foreach ($step in 'add the browser firewall rule', 'register the browser task') { $plan.Steps | Should -Contain $step }
      foreach ($step in $script:RemoveSteps) { $plan.Steps | Should -Not -Contain $step }

      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false }) -Facts (New-InstalledFacts @{ BrowserFiles = 'missing'; BrowserVersion = $null })
      $plan.Refusals | Should -BeExactly @($script:KeptMissing)
      $plan.Steps.Count | Should -Be 0
    }

    It 'an upgrade of an install without the browser stays without it, and does not ask for its files' {
      $files = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'missing' }
      $facts = New-InstalledFacts @{ InstalledBrowser = $false; DataFiles = $files; BrowserFiles = 'missing'; BrowserVersion = $null; PortsInUse = @{ 3000 = 'node' } }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Browser | Should -BeFalse
      # Nothing of the browser is there to remove, so the list of steps names none of it (also with -NoBrowser).
      foreach ($step in $script:BrowserSteps + $script:RemoveSteps) { $plan.Steps | Should -Not -Contain $step }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ NoBrowser = $true; WithBrowser = $false }) -Facts $facts
      foreach ($step in $script:BrowserSteps + $script:RemoveSteps) { $plan.Steps | Should -Not -Contain $step }
      # A browser token left over from an earlier install with the browser: what is left of it goes, as before.
      $files['browser-token'] = New-PathState 'ours'
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false }) -Facts $facts
      @($plan.Steps | Where-Object { $script:RemoveSteps -contains $_ }) | Should -BeExactly $script:RemoveSteps
    }

    It '-NoBrowser on an upgrade of an install with the browser removes its task, firewall rule, token and certificate, and does not ask for its files' {
      $facts = New-InstalledFacts @{ BrowserFiles = 'missing'; BrowserVersion = $null }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ NoBrowser = $true; WithBrowser = $false }) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Browser | Should -BeFalse
      @($plan.Steps | Where-Object { $script:RemoveSteps -contains $_ }) | Should -BeExactly $script:RemoveSteps
      foreach ($step in $script:BrowserSteps) { $plan.Steps | Should -Not -Contain $step }
      [array]::IndexOf($plan.Steps, 'remove the browser token and certificate') | Should -BeLessThan ([array]::IndexOf($plan.Steps, 'write install.json'))
    }

    # Adding the browser opens a second port and installs a browser that can read what the bot user can read, and
    # removing it stops the RPA Browser credential: either is listed, and Install-Rpa.ps1 asks for YES unless -Force.
    It '-WithBrowser on an upgrade of an install without the browser lists what it adds' {
      $files = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'missing' }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ InstalledBrowser = $false; DataFiles = $files })
      $plan.Refusals.Count | Should -Be 0
      $plan.BrowserNotice | Should -BeExactly @(
        '-WithBrowser adds the RPA browser to this install:'
        '  - The browser (Node.js, Playwright and a Chromium browser) is installed, and the scheduled task \RPA\RPA Browser'
        '    starts it when rpa-runner signs in.'
        '  - It listens on port 3000. The firewall rule RPA-Browser-In lets 10.0.0.5 in to it.'
        "  - A browser token and a certificate are made in $($script:DataDir)."
        '  - Whoever holds the browser token and can reach port 3000 acts as rpa-runner through the browser. It can read the'
        "    files rpa-runner can read, the runner's token among them."
      )
    }

    It '-WithBrowser on an upgrade names <Why>' -ForEach @(
      @{ Why = 'any address'; Parameters = @{ AllowFrom = @(); AllowFromAnyAddress = $true }; Unattended = $false; Line = '  - It listens on port 3000. The firewall rule RPA-Browser-In lets any address in to it.' }
      @{ Why = 'no firewall rule'; Parameters = @{ AllowFrom = @(); NoFirewall = $true }; Unattended = $false; Line = '  - It listens on port 3000. No firewall rule is added for it (-NoFirewall).' }
      @{ Why = 'the RPA Supervisor in unattended mode'; Parameters = @{}; Unattended = $true
        Line = '  - The RPA Supervisor listens on port 3000 too, and passes connections to the browser at 127.0.0.1 port 13000. The firewall rule RPA-Browser-In lets 10.0.0.5 in to it.' }
    ) {
      $files = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'missing' }
      $change = @{ InstalledBrowser = $false; DataFiles = $files }
      $facts = if ($Unattended) { New-UnattendedFacts $change } else { New-InstalledFacts $change }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters $Parameters) -Facts $facts
      $plan.Refusals | Should -BeNullOrEmpty
      $plan.BrowserNotice | Should -Contain $Line
    }

    It '-NoBrowser on an upgrade of an install with the browser lists what it removes' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ NoBrowser = $true; WithBrowser = $false }) -Facts (New-InstalledFacts)
      $plan.BrowserNotice | Should -BeExactly @(
        '-NoBrowser removes the RPA browser from this install:'
        '  - Its scheduled task \RPA\RPA Browser, its firewall rule RPA-Browser-In and its files are removed.'
        "  - Its token and certificate are removed from $($script:DataDir). The RPA Browser credential in n8n then stops working."
      )
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ NoBrowser = $true; WithBrowser = $false }) -Facts (New-UnattendedFacts)
      $plan.BrowserNotice | Should -Contain '  - The RPA Supervisor no longer listens on port 3000.'
    }

    It 'lists nothing about the browser when <Why>' -ForEach @(
      @{ Why = 'a first install has it (-WithBrowser)'; Parameters = @{ UserPassword = 'password' }; Facts = 'first' }
      @{ Why = 'a first install has none'; Parameters = @{ UserPassword = 'password'; WithBrowser = $false }; Facts = 'first' }
      @{ Why = 'an upgrade keeps it'; Parameters = @{ WithBrowser = $false }; Facts = 'with' }
      @{ Why = 'an upgrade keeps it, and -WithBrowser is given again'; Parameters = @{}; Facts = 'with' }
      @{ Why = 'an upgrade stays without it'; Parameters = @{ WithBrowser = $false }; Facts = 'without' }
      @{ Why = 'an upgrade stays without it, and -NoBrowser is given'; Parameters = @{ WithBrowser = $false; NoBrowser = $true }; Facts = 'without' }
    ) {
      $change = @{}
      foreach ($key in $Parameters.Keys) { $change[$key] = $Parameters[$key] }
      if ($change.UserPassword) { $change.UserPassword = New-TestPassword }
      $files = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'missing' }
      $facts = switch ($Facts) { 'first' { New-TestFacts } 'with' { New-InstalledFacts } 'without' { New-InstalledFacts @{ InstalledBrowser = $false; DataFiles = $files } } }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters $change) -Facts $facts
      $plan.Refusals | Should -BeNullOrEmpty
      @($plan.BrowserNotice).Count | Should -Be 0
    }

    It 'Install-Rpa.ps1 shows the list, also with -Force, and asks for YES unless -Force' {
      $source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')) -replace "`r`n", "`n"
      $source | Should -Match ([regex]::Escape('$askBrowser = @($plan.BrowserNotice).Count -gt 0 -and -not $Force'))
      $source | Should -Match ([regex]::Escape('foreach ($line in @($plan.BrowserNotice)) { Write-Host $line }'))
      $source | Should -Match ([regex]::Escape("if (`$plan.Questions.Count -gt 0 -or `$askSignIn -or `$askUnattended -or `$askBrowser) {`n  `$answer = ''"))
    }

    It 'with -Unattended and without the browser names only the runner port' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; WithBrowser = $false }) -Facts (New-TestFacts @{ PortsInUse = @{ 13000 = 'node' } })
      $plan.Refusals.Count | Should -Be 0
      $plan.Notice[1] | Should -BeExactly '  - The service RPA Supervisor (RpaSupervisor.exe, running as SYSTEM, started with Windows) listens on port 8765.'
      $plan.Notice | Should -Contain '  - The firewall rule for port 8765 lets connections in to the RPA Supervisor instead of the runner.'
      $plan.Steps | Should -Contain 'point the firewall rule at the supervisor'
      $plan.Steps | Should -Not -Contain 'point the firewall rules at the supervisor'
    }
  }

  # A first install for a new bot user on Windows Server, given none of -Unattended, -AutoSignIn and -UserPassword.
  Context 'without a sign-in mode' {
    BeforeAll {
      $script:DefaultModeLines = @(
        'No sign-in mode was given, so this install is unattended (-Unattended): the default on Windows Server for a new bot'
        'user. The other choices: -AutoSignIn (Windows keeps the bot user signed in), or -UserPassword (a person signs it in).'
      )
    }

    It 'is an unattended install, and its notice says so in its first lines and names the other choices' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.Unattended | Should -BeTrue
      $plan.IdleSeconds | Should -Be 15
      $explicit = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts)
      $plan.Steps | Should -BeExactly $explicit.Steps
      $plan.Notice | Should -BeExactly (@($script:DefaultModeLines) + @($explicit.Notice))
      # Given explicitly, the notice is what it was.
      $explicit.Notice[0] | Should -BeExactly '-Unattended changes how this machine works:'
    }

    It 'takes -IdleSeconds, which is for -Unattended' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ IdleSeconds = 60; IdleSecondsGiven = $true }) -Facts (New-TestFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.IdleSeconds | Should -Be 60
    }

    It 'refuses on Windows 10 or 11 as before, with the sentence that names -AutoSignIn' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-TestFacts @{ IsServer = $false })
      $plan.Refusals | Should -BeExactly @('Give -UserPassword for the new user rpa-runner, or use -AutoSignIn to have a random password stored for automatic sign-in.')
      $plan.Unattended | Should -BeFalse
    }

    It 'is not the default when <Why>' -ForEach @(
      @{ Why = '-UserPassword is given (a person signs the bot user in)'; Parameters = @{ UserPassword = 'password' }; Facts = @{} }
      @{ Why = '-AutoSignIn is given'; Parameters = @{ AutoSignIn = $true }; Facts = @{} }
      @{ Why = '-Unattended:$false is given'; Parameters = @{ UnattendedGiven = $true }; Facts = @{} }
      @{ Why = 'the user exists'; Parameters = @{}; Facts = @{ UserExists = $true; UserSid = 'S-1-5-21-1-2-3-1001' } }
      @{ Why = 'the user is a domain user'; Parameters = @{ User = 'CORP\svc-rpa' }; Facts = @{ UserIsDomain = $true; UserExists = $true } }
      @{ Why = 'it is an upgrade (of an install whose user is gone)'; Parameters = @{}; Facts = @{ Installed = $true; UserExists = $false } }
    ) {
      $change = @{}
      foreach ($key in $Parameters.Keys) { $change[$key] = $Parameters[$key] }
      if ($change.UserPassword) { $change.UserPassword = New-TestPassword }
      $facts = if ($Facts.Installed) { New-InstalledFacts $Facts } else { New-TestFacts $Facts }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters $change) -Facts $facts
      $plan.Unattended | Should -BeFalse
      ($plan.Notice -join "`n") | Should -Not -Match 'No sign-in mode was given'
    }

    It 'gathers the ports behind the RPA Supervisor too when no mode is given' {
      InModuleScope RpaInstall -Parameters @{ P = (New-TestParameters) } { Test-RpaNoModeGiven $P } | Should -BeTrue
      foreach ($change in @(@{ UserPassword = New-TestPassword }, @{ AutoSignIn = $true }, @{ UnattendedGiven = $true })) {
        InModuleScope RpaInstall -Parameters @{ P = (New-TestParameters $change) } { Test-RpaNoModeGiven $P } | Should -BeFalse
      }
      $script:ModuleSource | Should -Match ([regex]::Escape("if (`$Parameters.Unattended -or (Test-RpaNoModeGiven `$Parameters) -or (`$install -and `$install.mode -eq 'unattended' -and -not `$Parameters.UnattendedGiven))"))
    }
  }

  Context '-Unattended' {
    It 'adds the five steps in order after install.json is written, and none of the automatic sign-in steps' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts @{ RemoteDesktopDenied = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps | Should -BeExactly @(
        'copy program files'
        'create user'
        'protect the data directory'
        'write policy'
        'write token'
        'write browser-token'
        'add the runner firewall rule'
        'add the browser firewall rule'
        'register the runner task'
        'register the browser task'
        'write install.json'
        'allow the bot user to sign in through Remote Desktop'
        'turn on Remote Desktop'
        "store the bot user's password for the supervisor"
        'register the supervisor service'
        'point the firewall rules at the supervisor'
        'add the Start menu shortcut'
      )
      foreach ($step in $script:SignInSteps) { $plan.Steps | Should -Not -Contain $step }
    }

    It 'turns Remote Desktop on only when it is off, and points no firewall rule anywhere with -NoFirewall' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts)
      $plan.Steps | Should -Not -Contain 'turn on Remote Desktop'
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; NoFirewall = $true; AllowFrom = @() }) -Facts (New-TestFacts @{ RemoteDesktopDenied = $true })
      $plan.Refusals.Count | Should -Be 0
      @($plan.Steps | Where-Object { $script:UnattendedSteps -contains $_ }) | Should -BeExactly $script:UnattendedSteps[0..3]
    }

    It 'every step it lists is a step the installer has' {
      $plans = @(
        (Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts @{ RemoteDesktopDenied = $true }))
        (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-UnattendedFacts))
        (Get-RpaInstallPlan -Parameters (New-TestParameters @{ UnattendedGiven = $true }) -Facts (New-UnattendedFacts))
      )
      $known = InModuleScope RpaInstall { $script:KnownSteps }
      foreach ($plan in $plans) { foreach ($step in $plan.Steps) { $known | Should -Contain $step } }
    }

    It 'refuses -Unattended with -AutoSignIn before anything changes' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; AutoSignIn = $true }) -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @('-Unattended and -AutoSignIn cannot be used together: -AutoSignIn keeps the bot user signed in, -Unattended signs it in only for the runs. Choose one.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses -Unattended on a desktop edition of Windows, and says that it was not tested there' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts @{ IsServer = $false })
      $plan.Refusals | Should -BeExactly @('-Unattended is for Windows Server 2019 or later. It was not tested on Windows 10 or 11, so the installer does not set it up there. Install without -Unattended, and have the bot user signed in (-AutoSignIn, or by hand).')
      $plan.Steps.Count | Should -Be 0
      # Without -Unattended a desktop edition is fine.
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts (New-TestFacts @{ IsServer = $false })).Refusals.Count | Should -Be 0
    }

    It 'takes a domain user that exists: it creates no user and grants only Remote Desktop, the tasks and the data directory' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; User = 'CORP\bot'; UserPassword = New-TestPassword }) -Facts (New-TestFacts @{ UserIsDomain = $true; UserExists = $true })
      $plan.Refusals | Should -BeNullOrEmpty
      $plan.Steps | Should -Not -Contain 'create user'
      # Remote Desktop is on in these facts, so 'turn on Remote Desktop' is not among them.
      foreach ($step in 'allow the bot user to sign in through Remote Desktop', "store the bot user's password for the supervisor", 'register the supervisor service') { $plan.Steps | Should -Contain $step }
      $plan.Steps | Should -Contain 'protect the data directory'
      $plan.Steps | Should -Contain 'register the runner task'
      # The bot user is never made an administrator: no step adds it to any group but Remote Desktop Users.
      ($plan.Steps | Where-Object { $_ -match 'administrator|group' }) | Should -BeNullOrEmpty
    }

    It 'needs the password of a domain user, and says how to store the next one' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; User = 'CORP\bot' }) -Facts (New-TestFacts @{ UserIsDomain = $true; UserExists = $true })
      $plan.Refusals | Should -BeExactly @("-Unattended for the domain user CORP\bot needs its password, which the RPA Supervisor signs CORP\bot in with: -UserPassword (Read-Host 'Password of CORP\bot' -AsSecureString). When your directory changes it, store the new one with rpa set-password.")
      $plan.Steps.Count | Should -Be 0
    }

    It 'refuses a domain user that is an administrator, as any other' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; User = 'CORP\bot'; UserPassword = New-TestPassword }) -Facts (New-TestFacts @{ UserIsDomain = $true; UserExists = $true; UserIsAdmin = $true })
      $plan.Refusals | Should -BeExactly @('CORP\bot is an administrator. The bot user must be a standard user.')
    }

    It 'refuses it over an install that turned automatic sign-in on for another user' {
      $facts = New-InstalledFacts @{ InstalledAutoSignInUser = 'rpa-runner'; InstalledAutoSignInForUser = $false; InstalledForUser = $false; UserExists = $true }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'bot2'; Unattended = $true; UserPassword = New-TestPassword }) -Facts $facts
      $plan.Refusals | Should -BeExactly @('Automatic sign-in is set up for rpa-runner. Uninstall with -RemoveData first, then install for bot2.')
      $plan.Steps.Count | Should -Be 0
    }

    It 'makes a random password for a user it creates, and needs -UserPassword for an existing user' {
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts)).Refusals.Count | Should -Be 0

      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts @{ UserExists = $true })
      $plan.Refusals | Should -BeExactly @('-Unattended for the existing user rpa-runner needs -UserPassword: the RPA Supervisor signs rpa-runner in with it. A password the installer generated earlier is not known to anyone: set a new password for rpa-runner and pass it, or remove rpa-runner so the installer creates it again. A new password makes what the programs of rpa-runner protected with the old one unreadable (the entries of an authenticator application, the certificate of the runner), so where such data exists a new bot user (-User) is the safer way. After a new password the runner cannot read its certificate: remove it and put the new fingerprint into the n8n credential (docs/install/windows.md, section 10).')
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; UserPassword = New-TestPassword }) -Facts (New-TestFacts @{ UserExists = $true; UserPasswordWrong = $true })
      $plan.Refusals | Should -BeExactly @('The password given for rpa-runner is not correct.')
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; UserPassword = New-TestPassword }) -Facts (New-TestFacts @{ UserExists = $true })
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps | Should -Contain "store the bot user's password for the supervisor"
    }

    # Uninstall-Rpa.ps1 without -RemoveData removes install.json and the stored password, and keeps the bot user and the
    # data directory (with the supervisor's folder in it). The install after it must not end signed in without a word.
    It 'after a plain uninstall of an unattended install, stops before any step and names the ways out, also with -Force' {
      $afterUninstall = New-TestFacts @{
        UserExists = $true; UserSid = $script:BotSid; EarlierUsers = @(@{ Sid = $script:BotSid; Name = 'rpa-runner' })
        DataDirState = New-PathState 'ours'; LogDirState = New-PathState 'ours'; PolicyBackupsState = New-PathState 'ours'; PolicyChangesState = New-PathState 'ours'
        DataFiles = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'missing' }
        SupervisorDirState = New-PathState 'ours'
      }
      $text = 'rpa-runner was the bot user of an install with -Unattended. Uninstall-Rpa.ps1 removed the password stored for it, and the password the installer generated is not known to anyone, so this install cannot sign rpa-runner in unattended. Either set a new password for rpa-runner and run this again with -Unattended -UserPassword <that password> (the runner then cannot read its certificate: remove it and put the new fingerprint into the n8n credential, docs/install/windows.md, section 10); or run Uninstall-Rpa.ps1 -RemoveData, remove rpa-runner and install again, which makes new tokens and Connection Lines. To have a person sign rpa-runner in instead, add -Unattended:$false.'
      foreach ($change in @(@{ WithBrowser = $false }, @{ WithBrowser = $false; Force = $true }, @{ WithBrowser = $false; Unattended = $true; UnattendedGiven = $true })) {
        $plan = Get-RpaInstallPlan -Parameters (New-TestParameters $change) -Facts $afterUninstall
        $plan.Refusals | Should -BeExactly @($text)
        $plan.Steps.Count | Should -Be 0
        $plan.Unattended | Should -Be ([bool]$change.Unattended)
      }
      # The ways out it names: a new password, or the signed-in mode asked for in so many words.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false; Unattended = $true; UnattendedGiven = $true; UserPassword = New-TestPassword }) -Facts $afterUninstall
      $plan.Refusals.Count | Should -Be 0
      $plan.Unattended | Should -BeTrue
      $plan.Steps | Should -Contain "store the bot user's password for the supervisor"
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false; UnattendedGiven = $true }) -Facts $afterUninstall
      $plan.Refusals.Count | Should -Be 0
      $plan.Unattended | Should -BeFalse
      # After an install that was signed in (no supervisor folder kept), an install without a mode stays signed in, as before.
      $signedIn = New-TestFacts @{
        UserExists = $true; UserSid = $script:BotSid; EarlierUsers = @(@{ Sid = $script:BotSid; Name = 'rpa-runner' })
        DataDirState = New-PathState 'ours'; LogDirState = New-PathState 'ours'; PolicyBackupsState = New-PathState 'ours'; PolicyChangesState = New-PathState 'ours'
        DataFiles = @{ 'policy.json' = New-PathState 'ours'; 'token' = New-PathState 'ours'; 'browser-token' = New-PathState 'missing' }
      }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false; Force = $true }) -Facts $signedIn
      $plan.Refusals.Count | Should -Be 0
      $plan.Unattended | Should -BeFalse
      # Under the MSI (msiexec /x ran the uninstaller), the same stop names the MSI's properties: BOTPASSWORD above all.
      $msi = @{ WithBrowser = $false; Unattended = $true; UnattendedGiven = $true; Force = $true; FromMsi = $true }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters $msi) -Facts $afterUninstall
      $plan.Refusals | Should -BeExactly @('rpa-runner was the bot user of an unattended install, and the uninstall removed the password stored for it: give the password of rpa-runner as BOTPASSWORD. When the installer made rpa-runner, nobody knows its password: set a new one for rpa-runner on this machine, remove runner-certificate.pfx.bin from the data directory (the runner cannot read it after a new password, and makes a new one), and give that as BOTPASSWORD.')
      $plan.Steps.Count | Should -Be 0
      $domain = $afterUninstall.Clone()
      $domain.UserIsDomain = $true
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters ($msi + @{ User = 'CORP\rpa-bot' })) -Facts $domain
      $plan.Refusals | Should -BeExactly @('CORP\rpa-bot was the bot user of an unattended install, and the uninstall removed the password stored for it. Give its password as BOTPASSWORD.')
      $msi.UserPassword = New-TestPassword
      (Get-RpaInstallPlan -Parameters (New-TestParameters $msi) -Facts $afterUninstall).Refusals.Count | Should -Be 0
      # The supervisor's folder of another user's install says nothing about this user.
      $other = $afterUninstall.Clone()
      $other.EarlierUsers = @(@{ Sid = 'S-1-5-21-1-2-3-1002'; Name = 'rpa-old' })
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false }) -Facts $other).Refusals | Should -Not -Contain $text
    }

    It 'on an upgrade of an unattended install keeps the stored password unless -UserPassword is given' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-UnattendedFacts)
      $plan.Refusals.Count | Should -Be 0
      @($plan.Steps | Where-Object { $script:UnattendedSteps -contains $_ }) | Should -BeExactly @($script:UnattendedSteps[0], $script:UnattendedSteps[3], $script:UnattendedSteps[4])
      $plan.Steps[-1] | Should -BeExactly 'start tasks'
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; UserPassword = New-TestPassword }) -Facts (New-UnattendedFacts)
      $plan.Steps | Should -Contain "store the bot user's password for the supervisor"
      # A failed run before took the stored password away again: it is not kept.
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-UnattendedFacts @{ InstalledSupervisorSecret = $false })
      $plan.Refusals | Should -BeExactly @('-Unattended for the existing user rpa-runner needs -UserPassword: the RPA Supervisor signs rpa-runner in with it. A password the installer generated earlier is not known to anyone: set a new password for rpa-runner and pass it, or remove rpa-runner so the installer creates it again. A new password makes what the programs of rpa-runner protected with the old one unreadable (the entries of an authenticator application, the certificate of the runner), so where such data exists a new bot user (-User) is the safer way. After a new password the runner cannot read its certificate: remove it and put the new fingerprint into the n8n credential (docs/install/windows.md, section 10).')
    }

    It 'refuses -IdleSeconds without -Unattended' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword; IdleSeconds = 60; IdleSecondsGiven = $true }) -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @('-IdleSeconds is for -Unattended only.')
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; IdleSeconds = 60; IdleSecondsGiven = $true }) -Facts (New-TestFacts)).Refusals.Count | Should -Be 0
    }

    It 'an upgrade without -Unattended over an unattended install stays unattended and keeps idleSeconds' {
      $facts = New-UnattendedFacts @{ InstalledIdleSeconds = 60 }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts $facts
      $plan.Refusals.Count | Should -Be 0
      $plan.Unattended | Should -BeTrue
      $plan.IdleSeconds | Should -Be 60
      $plan.Steps | Should -Not -Contain 'put back what -Unattended changed'
      # The stored password is kept, as with -Unattended and no -UserPassword; nothing is asked again.
      @($plan.Steps | Where-Object { $script:UnattendedSteps -contains $_ }) | Should -BeExactly @($script:UnattendedSteps[0], $script:UnattendedSteps[3], $script:UnattendedSteps[4])
      @($plan.Notice).Count | Should -Be 0
      # -IdleSeconds given: that one.
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ IdleSeconds = 30; IdleSecondsGiven = $true }) -Facts $facts).IdleSeconds | Should -Be 30
      # A first install takes the parameter's value (15 by default).
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts)).IdleSeconds | Should -Be 15
    }

    It 'refuses -AutoSignIn over an unattended install, and says that -Unattended:$false -AutoSignIn goes back' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AutoSignIn = $true; UserPassword = New-TestPassword }) -Facts (New-UnattendedFacts)
      $plan.Refusals | Should -BeExactly @('This install was made with -Unattended, which an upgrade keeps. To use -AutoSignIn instead, run the installer with -Unattended:$false -AutoSignIn.')
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AutoSignIn = $true; UserPassword = New-TestPassword; UnattendedGiven = $true }) -Facts (New-UnattendedFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.Steps | Should -Contain 'put back what -Unattended changed'
      @($plan.Steps | Where-Object { $script:SignInSteps -contains $_ }) | Should -BeExactly $script:SignInSteps
    }

    It '-Unattended:$false puts back what -Unattended changed, after install.json is written' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $false; UnattendedGiven = $true }) -Facts (New-UnattendedFacts)
      $plan.Refusals.Count | Should -Be 0
      $plan.Unattended | Should -BeFalse
      foreach ($step in $script:UnattendedSteps) { $plan.Steps | Should -Not -Contain $step }
      $plan.Steps | Should -Contain 'put back what -Unattended changed'
      [array]::IndexOf($plan.Steps, 'put back what -Unattended changed') | Should -Be ([array]::IndexOf($plan.Steps, 'write install.json') + 1)
      # A signed-in install has nothing of that to put back.
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts)).Steps | Should -Not -Contain 'put back what -Unattended changed'
      # A run before that could not put everything back left mode signedIn and some records: the next run tries again.
      (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-UnattendedFacts @{ InstalledMode = 'signedIn' })).Steps | Should -Contain 'put back what -Unattended changed'
    }

    It 'refuses a port that is too high for the port behind the supervisor, two ports that would meet, and an inner port in use' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; RunnerPort = 60000 }) -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @('-RunnerPort 60000 is too high for -Unattended: the runner then listens on port 60000 + 10000 on 127.0.0.1, so the highest is 55535.')
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; BrowserPort = 55536 }) -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @('-BrowserPort 55536 is too high for -Unattended: the browser then listens on port 55536 + 10000 on 127.0.0.1, so the highest is 55535.')
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; RunnerPort = 8000; BrowserPort = 18000 }) -Facts (New-TestFacts)
      $plan.Refusals | Should -BeExactly @('-RunnerPort 8000 and -BrowserPort 18000 do not work together with -Unattended: the runner and the browser then also listen on 18000 and 28000, and all four ports must differ.')
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts @{ PortsInUse = @{ 18765 = 'httpd' } })
      $plan.Refusals | Should -BeExactly @('Port 18765 is in use by httpd. With -Unattended the runner and the browser listen on their port + 10000 on 127.0.0.1; choose another -RunnerPort or -BrowserPort.')
      # The installed runner and browser hold those ports on an upgrade of an unattended install.
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-UnattendedFacts @{ PortsInUse = @{ 18765 = 'RpaRunner'; 13000 = 'node' } })).Refusals.Count | Should -Be 0
    }

    It 'refuses a supervisor folder that is a link or that someone other than Administrators or SYSTEM owns' {
      $folder = "$($script:DataDir)\supervisor"
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts @{ SupervisorDirState = New-PathState 'link' })
      $plan.Refusals | Should -BeExactly @("$folder is a link or junction. Remove it and run the installer again.")
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts @{ SupervisorDirState = New-PathState 'theirs' })
      $plan.Refusals | Should -BeExactly @("$folder exists and is owned by BOT-PC\mallory. Check what is in it, remove it, and run the installer again.")
      # Without -Unattended the folder is not used.
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts (New-TestFacts @{ SupervisorDirState = New-PathState 'theirs' })).Refusals.Count | Should -Be 0
    }

    It 'refuses it while the Remote Desktop service is disabled, before anything changes' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts @{ RemoteDesktopServiceDisabled = $true })
      $plan.Refusals | Should -BeExactly @('-Unattended needs the Remote Desktop service (TermService), which is disabled on this machine: set it to start (Set-Service TermService -StartupType Manual) and run the installer again.')
      $plan.Steps.Count | Should -Be 0
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts (New-TestFacts @{ RemoteDesktopServiceDisabled = $true })).Refusals.Count | Should -Be 0
    }

    It 'refuses it when Remote Desktop listens on another port than 3389' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts @{ RemoteDesktopPort = 3390 })
      $plan.Refusals | Should -BeExactly @('-Unattended needs Remote Desktop on port 3389, where the RPA Supervisor connects, and this machine sets it to port 3390 (PortNumber of RDP-Tcp).')
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-TestFacts @{ RemoteDesktopPort = 3389 })).Refusals.Count | Should -Be 0
    }

    It "warns that an expiring password stops the supervisor's sign-ins" {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; UserPassword = New-TestPassword }) -Facts (New-TestFacts @{ UserExists = $true; UserPasswordExpires = $true })
      $plan.Warnings | Should -BeExactly @("rpa-runner's password expires; when it does, the RPA Supervisor cannot sign rpa-runner in until the new one is stored with rpa set-password.")
    }

    It 'shows what it changes before anything changes, the first time only, and never the password' {
      $password = New-MadeUpPassword
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; UserPassword = $password.Secure }) -Facts (New-TestFacts @{ UserExists = $true; RemoteDesktopDenied = $true })
      $plan.Notice | Should -BeExactly @(
        '-Unattended changes how this machine works:'
        '  - The service RPA Supervisor (RpaSupervisor.exe, running as SYSTEM, started with Windows) listens on port 8765 and 3000.'
        '    When n8n connects, it signs rpa-runner in through a Remote Desktop connection from this machine to itself,'
        '    and signs it out again 15 s after the last connection. The runner and the browser listen on 127.0.0.1 only,'
        '    at port 18765 and 13000.'
        '  - rpa-runner is added to the group Remote Desktop Users, unless it is a member already.'
        '  - Remote Desktop is turned on (it is off now). The installer turns on no firewall rule for Remote Desktop: the RPA'
        '    Supervisor connects from this machine to itself. Where a firewall rule that is on already, or a firewall that'
        '    is off, lets connections to port 3389 in, Remote Desktop can then be reached from the network.'
        '    Uninstall-Rpa.ps1 turns it off again.'
        '  - The password of rpa-runner is stored on this machine for the RPA Supervisor. An administrator of this machine'
        '    can read it.'
        '  - The firewall rules for port 8765 and 3000 let connections in to the RPA Supervisor instead of the runner and the'
        '    browser.'
        '  - While someone is signed in as rpa-runner, at the console or over Remote Desktop, runs are refused.'
        '  Uninstall-Rpa.ps1 puts these settings back to what they were.'
      )
      ($plan.Notice -join "`n").Contains($password.Text) | Should -BeFalse
      ($plan.Steps -join "`n").Contains($password.Text) | Should -BeFalse
      # An upgrade of an unattended install has said it all before; a signed-in install says nothing of it.
      @((Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-UnattendedFacts)).Notice).Count | Should -Be 0
      @((Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts (New-TestFacts)).Notice).Count | Should -Be 0
    }

    Context 'over an install with automatic sign-in for the same bot user' {
      BeforeAll {
        # A 0.2.0 install with -AutoSignIn: no mode recorded, the password only in the secret for automatic sign-in.
        function New-AutoSignInFacts([hashtable]$Change = @{}) {
          $facts = New-InstalledFacts @{ InstalledAutoSignInUser = 'rpa-runner'; InstalledAutoSignInForUser = $true; AutoSignInPassword = 'ok'; RemoteDesktopDenied = $true }
          foreach ($key in $Change.Keys) { $facts[$key] = $Change[$key] }
          $facts
        }
      }

      It 'keeps the password stored for automatic sign-in, turns automatic sign-in off and signs the bot user out, in this order' {
        $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-AutoSignInFacts)
        $plan.Refusals.Count | Should -Be 0
        $plan.Steps | Should -BeExactly @(
          'stop running services'
          'copy program files'
          'protect the data directory'
          'add the runner firewall rule'
          'add the browser firewall rule'
          'register the runner task'
          'register the browser task'
          'write install.json'
          'keep the automatic sign-in password for the supervisor'
          'turn off automatic sign-in'
          'allow the bot user to sign in through Remote Desktop'
          'turn on Remote Desktop'
          'sign the bot user out'
          'register the supervisor service'
          'point the firewall rules at the supervisor'
          'add the Start menu shortcut'
          'start tasks'
        )
        $plan.Steps | Should -Not -Contain "store the bot user's password for the supervisor"
        $known = InModuleScope RpaInstall { $script:KnownSteps }
        foreach ($step in $plan.Steps) { $known | Should -Contain $step }
      }

      It 'with -UserPassword stores the given password, and still turns automatic sign-in off' {
        $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; UserPassword = New-TestPassword }) -Facts (New-AutoSignInFacts @{ AutoSignInPassword = $null })
        $plan.Refusals.Count | Should -Be 0
        $plan.Steps[8..9] | Should -BeExactly @("store the bot user's password for the supervisor", 'turn off automatic sign-in')
        $plan.Steps | Should -Not -Contain 'keep the automatic sign-in password for the supervisor'
        $plan.Steps | Should -Contain 'sign the bot user out'
        $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; UserPassword = New-TestPassword }) -Facts (New-AutoSignInFacts @{ UserPasswordWrong = $true })
        $plan.Refusals | Should -BeExactly @('The password given for rpa-runner is not correct.')
      }

      It 'refuses before anything changes when the stored password is <Why>' -ForEach @(
        @{ Why = 'missing or empty'; State = 'missing'; Text = 'Automatic sign-in of rpa-runner has no stored password that the installer can read, so -Unattended cannot keep it. Give the password of rpa-runner with -UserPassword, or install for a new bot user with -User.' }
        @{ Why = 'not accepted'; State = 'wrong'; Text = 'Windows does not accept the password stored for automatic sign-in of rpa-runner any more, so -Unattended cannot keep it. Give the password of rpa-runner with -UserPassword, or install for a new bot user with -User.' }
      ) {
        $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-AutoSignInFacts @{ AutoSignInPassword = $State })
        $plan.Refusals | Should -BeExactly @($Text)
        $plan.Steps.Count | Should -Be 0
      }

      It 'says that automatic sign-in goes off, that the password stays the same and that the bot user is signed out, and never the password' {
        $password = New-MadeUpPassword
        $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-AutoSignInFacts)
        $plan.Notice | Should -Contain '  - Automatic sign-in of rpa-runner is turned off, and the settings -AutoSignIn changed go back to what they were.'
        $plan.Notice | Should -Contain '  - The password of rpa-runner stays the same: the one stored for automatic sign-in is stored for the RPA Supervisor'
        $plan.Notice | Should -Contain '    instead, so no program of rpa-runner loses data it protects with that password.'
        $plan.Notice | Should -Contain '  - rpa-runner is signed out now (every session of rpa-runner), so that the RPA Supervisor can sign it in for each run.'
        ($plan.Notice -join "`n") | Should -Not -Match 'An administrator of this machine'
        $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; UserPassword = $password.Secure }) -Facts (New-AutoSignInFacts)
        (($plan.Notice + $plan.Steps + $plan.Refusals + $plan.Warnings) -join "`n").Contains($password.Text) | Should -BeFalse
      }

      It 'a move from automatic sign-in without -Force shows its notice and question while the runner runs' {
        $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true }) -Facts (New-AutoSignInFacts @{ RunnerRunning = $true })
        $plan.Refusals.Count | Should -Be 0
        $plan.Warnings | Should -Contain 'The runner is running; a run in progress will fail.'
        @($plan.Notice).Count | Should -BeGreaterThan 0
        # Not on other upgrades.
        (Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts @{ RunnerRunning = $true })).Refusals | Should -BeExactly @('The runner is running; a run in progress will fail. Use -Force to continue.')
      }

      It 'leaves an upgrade without -Unattended as it is: automatic sign-in stays' {
        $plan = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-AutoSignInFacts)
        $plan.Refusals.Count | Should -Be 0
        foreach ($step in 'turn off automatic sign-in', 'keep the automatic sign-in password for the supervisor', 'sign the bot user out') { $plan.Steps | Should -Not -Contain $step }
        $plan.Unattended | Should -BeFalse
      }
    }

    Context 'back to automatic sign-in (-Unattended:$false -AutoSignIn) for the same bot user' {
      BeforeAll {
        function New-BackParameters([hashtable]$Change = @{}) {
          $parameters = New-TestParameters @{ Unattended = $false; UnattendedGiven = $true; AutoSignIn = $true }
          foreach ($key in $Change.Keys) { $parameters[$key] = $Change[$key] }
          $parameters
        }
      }

      It 'keeps the password the supervisor has, turns automatic sign-in on with it, and then puts back what -Unattended changed' {
        $plan = Get-RpaInstallPlan -Parameters (New-BackParameters) -Facts (New-UnattendedFacts @{ SupervisorPassword = 'ok' })
        $plan.Refusals.Count | Should -Be 0
        $at = [array]::IndexOf($plan.Steps, 'write install.json')
        $plan.Steps[($at + 1)..($plan.Steps.Count - 1)] | Should -BeExactly @(
          'keep the supervisor password for automatic sign-in'
          'store sign-in password'
          'turn on automatic sign-in'
          'keep the desktop unlocked'
          'put back what -Unattended changed'
          'add the Start menu shortcut'
          'start tasks'
        )
        $known = InModuleScope RpaInstall { $script:KnownSteps }
        foreach ($step in $plan.Steps) { $known | Should -Contain $step }
      }

      It 'with -UserPassword uses the given password, and still puts back what -Unattended changed after automatic sign-in is on' {
        $plan = Get-RpaInstallPlan -Parameters (New-BackParameters @{ UserPassword = New-TestPassword }) -Facts (New-UnattendedFacts)
        $plan.Refusals.Count | Should -Be 0
        $plan.Steps | Should -Not -Contain 'keep the supervisor password for automatic sign-in'
        [array]::IndexOf($plan.Steps, 'put back what -Unattended changed') | Should -BeGreaterThan ([array]::IndexOf($plan.Steps, 'keep the desktop unlocked'))
      }

      It 'refuses before anything changes when the supervisor password is <Why>' -ForEach @(
        @{ Why = 'missing or empty'; State = 'missing'; Text = 'The RPA Supervisor of rpa-runner has no stored password that the installer can read, so -AutoSignIn cannot keep it. Give the password of rpa-runner with -UserPassword, or install for a new bot user with -User.' }
        @{ Why = 'not accepted'; State = 'wrong'; Text = 'Windows does not accept the password stored for the RPA Supervisor of rpa-runner any more, so -AutoSignIn cannot keep it. Give the password of rpa-runner with -UserPassword, or install for a new bot user with -User.' }
      ) {
        $plan = Get-RpaInstallPlan -Parameters (New-BackParameters) -Facts (New-UnattendedFacts @{ SupervisorPassword = $State })
        $plan.Refusals | Should -BeExactly @($Text)
        $plan.Steps.Count | Should -Be 0
      }

      It 'says that the password stays the same, that the supervisor goes and when Windows signs the bot user in, and never the password' {
        $plan = Get-RpaInstallPlan -Parameters (New-BackParameters) -Facts (New-UnattendedFacts @{ SupervisorPassword = 'ok' })
        $plan.Notice | Should -BeExactly @(
          '-Unattended:$false changes how this machine works:'
          '  - The password of rpa-runner stays the same: the one stored for the RPA Supervisor is stored for automatic'
          '    sign-in instead, so no program of rpa-runner loses data it protects with that password.'
          '  - The service RPA Supervisor, its stored password and the other settings -Unattended changed are removed or put'
          '    back, after automatic sign-in is set up.'
          '  - Windows signs rpa-runner in at the next start of this machine (Restart-Computer).'
        )
        $password = New-MadeUpPassword
        $plan = Get-RpaInstallPlan -Parameters (New-BackParameters @{ UserPassword = $password.Secure }) -Facts (New-UnattendedFacts)
        (($plan.Notice + $plan.Steps + $plan.Refusals + $plan.Warnings) -join "`n").Contains($password.Text) | Should -BeFalse
      }
    }

    It 'with -NoBrowser names only the runner port' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ Unattended = $true; NoBrowser = $true; WithBrowser = $false }) -Facts (New-TestFacts)
      $plan.Notice[1] | Should -BeExactly '  - The service RPA Supervisor (RpaSupervisor.exe, running as SYSTEM, started with Windows) listens on port 8765.'
      $plan.Notice[3] | Should -BeExactly '    and signs it out again 15 s after the last connection. The runner listens on 127.0.0.1 only, at port 18765.'
    }
  }

  # -ControlUrl: the machine dials out to RPA Control, which carries n8n's runs to it. On a new Windows Server machine
  # the whole install is -ControlUrl and the enrollment token: nothing about the firewall.
  Context 'dialing out to RPA Control (-ControlUrl)' {
    BeforeAll {
      $script:ControlUrl = 'https://rpa.example.com'
      $script:OpensPort = '-AllowFrom, -AllowFromAnyAddress and -IncludePublicNetwork let n8n in through the firewall, and a machine that dials out to RPA Control needs no inbound port. Leave them out.'
      # Install-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile C:\token.txt and nothing else.
      function New-OutboundParameters([hashtable]$Change = @{}) {
        $merged = @{ AllowFrom = @(); WithBrowser = $false; ControlUrl = $script:ControlUrl; EnrollmentTokenFile = 'C:\token.txt' }
        foreach ($key in $Change.Keys) { $merged[$key] = $Change[$key] }
        New-TestParameters $merged
      }
    }

    It 'a first install makes no firewall rule, asks for no address, and enrolls the machine as its last step' {
      $plan = Get-RpaInstallPlan -Parameters (New-OutboundParameters) -Facts (New-TestFacts)
      $plan.Refusals | Should -BeNullOrEmpty
      $plan.Steps | Should -BeExactly @(
        'copy program files'
        'create user'
        'protect the data directory'
        'write policy'
        'write token'
        'register the runner task'
        'write install.json'
        'allow the bot user to sign in through Remote Desktop'
        "store the bot user's password for the supervisor"
        'register the supervisor service'
        'add the Start menu shortcut'
        'enroll this machine with RPA Control'
      )
      $plan.Outbound | Should -BeTrue
      $plan.ControlUrl | Should -BeExactly $script:ControlUrl
      $plan.AllowFrom | Should -BeNullOrEmpty
      $plan.AskAddress | Should -BeFalse
      $known = InModuleScope RpaInstall { $script:KnownSteps }
      foreach ($step in $plan.Steps) { $known | Should -Contain $step }
    }

    It 'says before the first step that the RPA Supervisor dials out and that nothing on the network reaches the runner' {
      $plan = Get-RpaInstallPlan -Parameters (New-OutboundParameters @{ Unattended = $true; UnattendedGiven = $true }) -Facts (New-TestFacts)
      $plan.Notice[0..4] | Should -BeExactly @(
        '-Unattended changes how this machine works:'
        '  - The service RPA Supervisor (RpaSupervisor.exe, running as SYSTEM, started with Windows) dials out to RPA Control'
        '    at https://rpa.example.com. For each run RPA Control sends, it signs rpa-runner in through a Remote Desktop'
        '    connection from this machine to itself, and signs it out again 15 s after the run. No inbound firewall rule'
        '    is made, and the runner listens on 127.0.0.1 only: nothing on the network reaches it.'
      )
      ($plan.Notice -join "`n") | Should -Not -Match 'listens on port|When n8n connects|firewall rule for port'
    }

    It 'refuses <Why> before anything changes' -ForEach @(
      @{ Why = '-AllowFrom'; Change = @{ AllowFrom = @('10.0.0.5') }; Upgrade = $false; Expected = '-AllowFrom, -AllowFromAnyAddress and -IncludePublicNetwork let n8n in through the firewall, and a machine that dials out to RPA Control needs no inbound port. Leave them out.' }
      @{ Why = '-AllowFromAnyAddress'; Change = @{ AllowFromAnyAddress = $true; IncludePublicNetwork = $true }; Upgrade = $false; Expected = '-AllowFrom, -AllowFromAnyAddress and -IncludePublicNetwork let n8n in through the firewall, and a machine that dials out to RPA Control needs no inbound port. Leave them out.' }
      @{ Why = 'no enrollment token'; Change = @{ EnrollmentTokenFile = $null }; Upgrade = $false; Expected = "-ControlUrl needs the enrollment token RPA Control made for this machine: -EnrollmentTokenFile <file>, or -EnrollmentToken (Read-Host 'Enrollment token' -AsSecureString)." }
      @{ Why = 'the token given twice'; Change = @{ EnrollmentToken = (New-Object Security.SecureString) }; Upgrade = $false; Expected = 'Give the enrollment token one way: -EnrollmentTokenFile or -EnrollmentToken.' }
      @{ Why = 'a token without -ControlUrl'; Change = @{ ControlUrl = $null; AllowFrom = @('10.0.0.5') }; Upgrade = $false; Expected = '-EnrollmentToken and -EnrollmentTokenFile go with -ControlUrl, the address of RPA Control.' }
      @{ Why = 'an address that is not https'; Change = @{ ControlUrl = 'http://rpa.example.com' }; Upgrade = $false; Expected = "-ControlUrl http://rpa.example.com is not RPA Control's address. Give its https address, such as https://rpa.example.com." }
      @{ Why = 'an address with a path'; Change = @{ ControlUrl = 'https://rpa.example.com/v1/enroll' }; Upgrade = $false; Expected = "-ControlUrl https://rpa.example.com/v1/enroll is not RPA Control's address. Give its https address, such as https://rpa.example.com." }
      @{ Why = 'http to this machine itself'; Change = @{ ControlUrl = 'http://127.0.0.1:8090' }; Upgrade = $false; Expected = "-ControlUrl http://127.0.0.1:8090 is not RPA Control's address. Give its https address, such as https://rpa.example.com." }
      @{ Why = 'http to localhost'; Change = @{ ControlUrl = 'http://localhost:8090' }; Upgrade = $false; Expected = "-ControlUrl http://localhost:8090 is not RPA Control's address. Give its https address, such as https://rpa.example.com." }
      @{ Why = '-Name without -ControlUrl'; Change = @{ ControlUrl = $null; EnrollmentTokenFile = $null; AllowFrom = @('10.0.0.5'); Name = 'BOTPC-01' }; Upgrade = $false; Expected = "-Name is this machine's name at RPA Control and goes with -ControlUrl." }
      @{ Why = 'a name RPA Control does not take'; Change = @{ Name = '-botpc 01' }; Upgrade = $false; Expected = '-Name -botpc 01 is not a machine name RPA Control takes: 1 to 63 of A-Z a-z 0-9 . _ - that start with a letter or a digit.' }
      @{ Why = 'a person signing the bot user in'; Change = @{ Unattended = $false; UnattendedGiven = $true; UserPassword = (New-Object Security.SecureString) }; Upgrade = $false; Expected = 'A machine that dials out to RPA Control runs unattended (-Unattended, Windows Server 2019 or later): the RPA Supervisor holds the connection and signs the bot user in for each run.' }
      @{ Why = '-WithBrowser'; Change = @{ WithBrowser = $true }; Upgrade = $false; Expected = '-WithBrowser is for a machine n8n connects to: through RPA Control n8n reaches the runner only. Leave out -WithBrowser.' }
      @{ Why = 'an install that is there'; Change = @{}; Upgrade = $true; Expected = 'RPA is installed on this machine already, and an upgrade keeps how n8n reaches it. To have it dial out to RPA Control, run rpa enroll -ControlUrl https://rpa.example.com (rpa.cmd in the install folder; it reads the token from its input).' }
      @{ Why = 'an install that dials out already, with -ControlUrl and a route'; Change = @{ Proxy = 'http://proxy.example.com:3128' }; Upgrade = $true; Outbound = $true; Expected = 'This machine is enrolled with RPA Control already, and an upgrade keeps its enrollment and its route. Upgrade it without -ControlUrl, the enrollment token, -Name, -Proxy, its credentials and -ControlCa; to change how it reaches RPA Control, run rpa set-route (rpa.cmd in the install folder), which needs no token.' }
      # The refusal that applies comes alone: nothing asks for a token these do not take.
      @{ Why = 'an install that dials out already, with -ControlUrl and -ControlCa and no token'; Change = @{ EnrollmentTokenFile = $null; ControlCa = 'C:\ca.pem' }; Upgrade = $true; Outbound = $true; Expected = 'This machine is enrolled with RPA Control already, and an upgrade keeps its enrollment and its route. Upgrade it without -ControlUrl, the enrollment token, -Name, -Proxy, its credentials and -ControlCa; to change how it reaches RPA Control, run rpa set-route (rpa.cmd in the install folder), which needs no token.' }
      @{ Why = 'an install that is there, with -ControlUrl and no token'; Change = @{ EnrollmentTokenFile = $null }; Upgrade = $true; Expected = 'RPA is installed on this machine already, and an upgrade keeps how n8n reaches it. To have it dial out to RPA Control, run rpa enroll -ControlUrl https://rpa.example.com (rpa.cmd in the install folder; it reads the token from its input).' }
    ) {
      $facts = New-TestFacts
      if ($Upgrade) { $facts = New-UnattendedFacts @{ InstalledBrowser = $false; InstalledBrowserPort = $null } }
      if ($Outbound) { $facts.InstalledConnection = 'outbound' }
      $plan = Get-RpaInstallPlan -Parameters (New-OutboundParameters $Change) -Facts $facts
      $plan.Refusals | Should -BeExactly @($Expected)
      $plan.Steps.Count | Should -Be 0
    }

    # Before the first step the installer asks RPA Control's /healthz without a credential (Get-RpaControlProblem):
    # RPA Control answers with its refusal (401 unauthorized), and an address that does not answer so would fail the
    # enrollment, the last step, after everything else was done. A 200 there is something else than RPA Control.
    # After the reason, what RpaSupervisor.exe check said to do for that kind of failure and the route it took
    # (ControlAdvice): with -ControlCa and no proxy, nothing about a proxy. A reason that says what to do (a proxy's
    # 407, a refused certificate) stands alone.
    It 'refuses an address that did not answer before anything changes, and says what the check said to do: <Why>' -ForEach @(
      @{ Why = 'a name with no address, -ControlCa and no proxy'; Url = 'https://rpa-nodns.example.com'; Change = @{ ControlCa = 'C:\ca.pem' }; Problem = 'The requested name is valid, but no data of the requested type was found (SocketException: NoData)'; Advice = "This machine's DNS does not know rpa-nodns.example.com: check the name, or add it to DNS or to this machine's hosts file."; Expected = "RPA Control could not be reached at https://rpa-nodns.example.com (The requested name is valid, but no data of the requested type was found (SocketException: NoData)). This machine's DNS does not know rpa-nodns.example.com: check the name, or add it to DNS or to this machine's hosts file." }
      @{ Why = 'nothing took the connection, with a slash after the port'; Url = 'https://127.0.0.1:8443/'; Change = @{}; Problem = 'No connection could be made because the target machine actively refused it. (SocketException: ConnectionRefused)'; Advice = 'Nothing took the connection at 127.0.0.1 port 8443: check that RPA Control runs there and that no firewall blocks that port.'; Expected = 'RPA Control could not be reached at https://127.0.0.1:8443 (No connection could be made because the target machine actively refused it. (SocketException: ConnectionRefused)). Nothing took the connection at 127.0.0.1 port 8443: check that RPA Control runs there and that no firewall blocks that port.' }
      @{ Why = 'something else than RPA Control at the address'; Url = 'https://rpa.example.com'; Change = @{}; Problem = 'RPA Control did not answer at this address: something else answered /healthz (HTTP 200)'; Advice = "Check that rpa.example.com port 443 is RPA Control's address, and that RPA Control has started."; Expected = "RPA Control could not be reached at https://rpa.example.com (RPA Control did not answer at this address: something else answered /healthz (HTTP 200)). Check that rpa.example.com port 443 is RPA Control's address, and that RPA Control has started." }
      @{ Why = 'a reason that says what to do'; Url = 'https://rpa.example.com'; Change = @{ ControlCa = 'C:\ca.pem' }; Problem = "RPA Control's certificate was refused (made up): it is not for rpa.example.com. Use a name it is for in RPA Control's address, or give RPA Control a certificate for rpa.example.com."; Advice = $null; Expected = "RPA Control could not be reached at https://rpa.example.com (RPA Control's certificate was refused (made up): it is not for rpa.example.com. Use a name it is for in RPA Control's address, or give RPA Control a certificate for rpa.example.com)." }
    ) {
      $plan = Get-RpaInstallPlan -Parameters (New-OutboundParameters (@{ ControlUrl = $Url } + $Change)) -Facts (New-TestFacts @{ ControlProblem = $Problem; ControlAdvice = $Advice })
      $plan.Refusals | Should -BeExactly @($Expected)
      $plan.Steps.Count | Should -Be 0
      ($plan.Refusals -join "`n") | Should -Not -Match 'Check -Proxy|Invoke-WebRequest'
    }

    It 'asks RPA Control by the RPA Supervisor''s own route and certificate rule (RpaSupervisor.exe check), and sends no token' {
      $source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'RpaInstall.Machine.ps1')) -replace "`r`n", "`n"
      $function = $source.Substring($source.IndexOf('function Get-RpaControlProblem'))
      $function = $function.Substring(0, $function.IndexOf("`n}`n"))
      $function | Should -Match ([regex]::Escape("'check --url {0}{1}' -f (ConvertTo-RpaArgument `$Url), (Get-RpaRouteArguments `$Proxy `$Credential `$CaFile)"))
      $function | Should -Not -Match 'Token|Invoke-WebRequest'
      # The package's own program, the one the install copies: never one on the PATH.
      $script:ModuleSource | Should -Match ([regex]::Escape("`$exe = Join-Path (Join-Path `$SourceDir 'runner') 'RpaSupervisor.exe'"))
    }

    It 'says so when the package has no RpaSupervisor.exe to check with' {
      $check = InModuleScope RpaInstall -Parameters @{ Exe = (Join-Path $TestDrive 'missing.exe') } { Get-RpaControlProblem 'https://rpa.example.com' $Exe '' $null '' }
      $check.Problem | Should -BeLike 'the package has no *missing.exe to check it with'
      $check.Settings | Should -BeNullOrEmpty
    }

    It 'refuses <Why> before anything changes' -ForEach @(
      @{ Why = '-Proxy without -ControlUrl'; Change = @{ ControlUrl = $null; EnrollmentTokenFile = $null; AllowFrom = @('10.0.0.5'); Proxy = 'http://proxy.example.com:3128' }; Expected = '-Proxy, -ProxyCredential, -ProxyCredentialFile and -ControlCa go with -ControlUrl, the address of RPA Control.' }
      @{ Why = '-ControlCa without -ControlUrl'; Change = @{ ControlUrl = $null; EnrollmentTokenFile = $null; AllowFrom = @('10.0.0.5'); ControlCa = 'C:\ca.pem' }; Expected = '-Proxy, -ProxyCredential, -ProxyCredentialFile and -ControlCa go with -ControlUrl, the address of RPA Control.' }
      @{ Why = 'a password in -Proxy'; Change = @{ Proxy = 'http://bot:s3cr3t@proxy.example.com:3128' }; Expected = "-Proxy takes the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it: give the credentials with -ProxyCredentialFile or -ProxyCredential." }
      @{ Why = 'a quote in -Proxy'; Change = @{ Proxy = 'http://proxy.example.com:3128" --ca x' }; Expected = "-Proxy takes the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it: give the credentials with -ProxyCredentialFile or -ProxyCredential." }
      @{ Why = 'credentials without -Proxy'; Change = @{ ProxyCredentialFile = 'C:\proxy.txt' }; Expected = '-ProxyCredential and -ProxyCredentialFile go with -Proxy, the proxy they are for.' }
      @{ Why = 'the credentials given twice'; Change = @{ Proxy = 'http://proxy.example.com:3128'; ProxyCredentialFile = 'C:\proxy.txt'; ProxyCredentialGiven = $true }; Expected = "Give the proxy's credentials one way: -ProxyCredentialFile or -ProxyCredential." }
      @{ Why = 'credentials with a PAC file fetched over http'; Change = @{ Proxy = 'http://wpad.example.com/proxy.pac'; ProxyCredentialFile = 'C:\proxy.txt' }; Expected = '-ProxyCredential and -ProxyCredentialFile do not go with a PAC file fetched over http: credentials are sent only to a proxy given by its address (-Proxy http://host:port) or named by a PAC file fetched over https://, because a PAC file fetched over http:// can be changed on the way to name another proxy.' }
      @{ Why = 'credentials with a PAC file named without its scheme'; Change = @{ Proxy = 'wpad.example.com/proxy.pac'; ProxyCredentialGiven = $true }; Expected = '-ProxyCredential and -ProxyCredentialFile do not go with a PAC file fetched over http: credentials are sent only to a proxy given by its address (-Proxy http://host:port) or named by a PAC file fetched over https://, because a PAC file fetched over http:// can be changed on the way to name another proxy.' }
      @{ Why = 'a proxy setting RpaSupervisor.exe check refused'; Change = @{ ControlCa = 'C:\leaf.pem' }; FactsChange = @{ ControlSettingsProblem = 'The certificate in C:\leaf.pem is not a root CA.' }; Expected = '-Proxy, its credentials or -ControlCa cannot be used: The certificate in C:\leaf.pem is not a root CA.' }
    ) {
      $facts = New-TestFacts
      if ($FactsChange) { $facts = New-TestFacts $FactsChange }
      $plan = Get-RpaInstallPlan -Parameters (New-OutboundParameters $Change) -Facts $facts
      $plan.Refusals | Should -BeExactly @($Expected)
      $plan.Steps.Count | Should -Be 0
    }

    It 'takes <Why>' -ForEach @(
      @{ Why = 'a proxy address with its credentials in a file'; Change = @{ Proxy = 'http://proxy.example.com:3128'; ProxyCredentialFile = 'C:\proxy.txt' } }
      @{ Why = 'a proxy address without a scheme, and a PSCredential'; Change = @{ Proxy = 'proxy.example.com:3128'; ProxyCredentialGiven = $true } }
      @{ Why = 'a PAC file fetched over https, with credentials'; Change = @{ Proxy = 'https://wpad.example.com/proxy.pac'; ProxyCredentialFile = 'C:\proxy.txt' } }
      @{ Why = 'a PAC file fetched over http, without credentials'; Change = @{ Proxy = 'http://wpad.example.com/proxy.pac' } }
      @{ Why = 'a pinned CA alone'; Change = @{ ControlCa = 'C:\ca.pem' } }
    ) {
      $plan = Get-RpaInstallPlan -Parameters (New-OutboundParameters $Change) -Facts (New-TestFacts)
      $plan.Refusals | Should -BeNullOrEmpty
      $plan.Steps[-1] | Should -BeExactly 'enroll this machine with RPA Control'
    }

    # The enrollment step hands the proxy to Invoke-RpaEnrollment as a parameter, which PowerShell's module logging can
    # record; the proxy's user name and password travel apart, as a PSCredential and on RpaSupervisor.exe's input. An
    # address with a user name or a password in it never gets that far: the plan refuses it before the first step, from
    # Install-Rpa.ps1's -Proxy and from the MSI's hidden PROXY alike (Get-RpaMsiParameters hands its text on unchanged),
    # and Invoke-RpaInstallPlan runs no step of a plan with a refusal.
    It 'never hands the enrollment a proxy address with a user name or password in it: <Text>' -ForEach @(
      @{ Text = 'http://bot:s3cr3tq@proxy.example.com:3128' }
      @{ Text = 'http://bot@proxy.example.com:3128' }
      @{ Text = 'bot:s3cr3tq@proxy.example.com:3128' }
      @{ Text = 'http://CORP%5Cbot:s3cr3tq@proxy.example.com:3128' }
      @{ Text = 'https://bot:s3cr3tq@wpad.example.com/proxy.pac' }
      @{ Text = ' http://bot:s3cr3tq@proxy.example.com:3128 ' }
    ) {
      Mock -ModuleName RpaInstall Invoke-RpaEnrollment { throw 'not expected' }
      $refusal = "-Proxy takes the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it: give the credentials with -ProxyCredentialFile or -ProxyCredential."
      $secure = New-Object Security.SecureString
      foreach ($char in $Text.ToCharArray()) { $secure.AppendChar($char) }
      $msi = Get-RpaMsiParameters -Properties @{ CONTROL_URL = $script:ControlUrl; ENROLLMENT_TOKEN = (New-TestPassword); PROXY = $secure } -Install $null
      [Net.NetworkCredential]::new('', $msi.Parameters.Proxy).Password | Should -BeExactly $Text.Trim()
      foreach ($proxy in $Text, $msi.Parameters.Proxy) {
        $parameters = New-OutboundParameters @{ Proxy = $proxy }
        $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
        $plan.Refusals | Should -BeExactly @($refusal)
        $plan.Steps.Count | Should -Be 0
        { Invoke-RpaInstallPlan -Plan $plan -Parameters $parameters -SourceDir $TestDrive } | Should -Throw 'The plan has refusals; nothing was changed.'
      }
      Should -Invoke -ModuleName RpaInstall Invoke-RpaEnrollment -Times 0 -Exactly
    }

    It 'takes as a proxy only text in which a URL holds no user name or password: <Text>' -ForEach @(
      @{ Text = 'http://proxy.example.com:3128' }
      @{ Text = 'proxy.example.com:3128' }
      @{ Text = 'https://wpad.example.com/proxy.pac' }
      @{ Text = 'https://wpad.example.com/proxy.pac?site=7' }
      @{ Text = 'http://bot%40proxy.example.com:3128' }
      @{ Text = 'http://bot:s3cr3tq%40proxy.example.com:3128' }
    ) {
      $plan = Get-RpaInstallPlan -Parameters (New-OutboundParameters @{ Proxy = $Text }) -Facts (New-TestFacts)
      if (@($plan.Refusals).Count -eq 0) {
        $url = $Text
        if ($url -notmatch '://') { $url = 'http://' + $url }
        $uri = $null
        if ([Uri]::TryCreate($url, [UriKind]::Absolute, [ref]$uri)) { $uri.UserInfo | Should -BeNullOrEmpty }
        $Text | Should -Not -Match '@'
      }
    }

    It 'refuses an address that did not answer through -Proxy, with the reason that says what to do and nothing after it' {
      $problem = "the proxy proxy.example.com:3128 asks for a user name and password (HTTP 407), and did not take this machine's account. Give -Proxy and the proxy's credentials (-ProxyCredentialFile or -ProxyCredential; on a machine that is enrolled, with rpa set-route)."
      $plan = Get-RpaInstallPlan -Parameters (New-OutboundParameters @{ Proxy = 'http://proxy.example.com:3128'; ControlCa = 'C:\ca.pem' }) -Facts (New-TestFacts @{ ControlProblem = $problem })
      $plan.Refusals | Should -BeExactly @("RPA Control could not be reached at https://rpa.example.com (the proxy proxy.example.com:3128 asks for a user name and password (HTTP 407), and did not take this machine's account. Give -Proxy and the proxy's credentials (-ProxyCredentialFile or -ProxyCredential; on a machine that is enrolled, with rpa set-route)).")
    }

    It 'never says the proxy''s password' {
      $password = New-MadeUpPassword
      $credential = New-Object Management.Automation.PSCredential ('CORP\bot', $password.Secure)
      foreach ($facts in (New-TestFacts), (New-TestFacts @{ ControlProblem = 'The proxy refused' })) {
        $plan = Get-RpaInstallPlan -Parameters (New-OutboundParameters @{ Proxy = 'http://proxy.example.com:3128'; ProxyCredential = $credential; ProxyCredentialGiven = $true }) -Facts $facts
        (($plan.Notice + $plan.Steps + $plan.Refusals + $plan.Warnings) -join "`n").Contains($password.Text) | Should -BeFalse
      }
    }

    It 'takes an https address, with a port or a slash after it, as the RPA Supervisor connects to it' {
      foreach ($url in 'https://rpa.example.com:8443', 'https://RPA.example.com/', 'https://10.0.0.7', 'https://127.0.0.1:8443') {
        (Get-RpaInstallPlan -Parameters (New-OutboundParameters @{ ControlUrl = $url }) -Facts (New-TestFacts)).Refusals | Should -BeNullOrEmpty
      }
    }

    It "enrolls under -Name when it is given, else under the computer's name" {
      $plan = Get-RpaInstallPlan -Parameters (New-OutboundParameters @{ Name = ' botpc-01.corp_1 ' }) -Facts (New-TestFacts)
      $plan.Refusals | Should -BeNullOrEmpty
      $plan.MachineName | Should -BeExactly 'botpc-01.corp_1'
      (Get-RpaInstallPlan -Parameters (New-OutboundParameters) -Facts (New-TestFacts)).MachineName | Should -BeNullOrEmpty
      (Get-RpaInstallPlan -Parameters (New-OutboundParameters @{ Name = 'a' + ('b' * 62) }) -Facts (New-TestFacts)).Refusals | Should -BeNullOrEmpty
      (Get-RpaInstallPlan -Parameters (New-OutboundParameters @{ Name = 'a' + ('b' * 63) }) -Facts (New-TestFacts)).Refusals.Count | Should -Be 1
    }

    It 'an upgrade of a machine that dials out keeps dialing out: no firewall step, no new enrollment, and -AllowFrom is refused' {
      # A machine rpa enroll switched: its record still names the addresses its rules let in before.
      $facts = New-UnattendedFacts @{ InstalledConnection = 'outbound'; InstalledBrowser = $false; InstalledBrowserPort = $null }
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AllowFrom = @(); WithBrowser = $false }) -Facts $facts
      $plan.Refusals | Should -BeNullOrEmpty
      $plan.Outbound | Should -BeTrue
      @($plan.Steps | Where-Object { $_ -match 'firewall|enroll' }) | Should -BeNullOrEmpty
      $plan.Steps | Should -Contain 'register the supervisor service'
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false }) -Facts $facts).Refusals | Should -BeExactly @($script:OpensPort)
    }

    It 'an upgrade of an install n8n connects to (connection inbound, or none recorded) keeps its rule and enrolls nothing' {
      foreach ($connection in 'inbound', $null) {
        $facts = New-UnattendedFacts @{ InstalledConnection = $connection; InstalledBrowser = $false; InstalledBrowserPort = $null }
        $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ AllowFrom = @(); WithBrowser = $false }) -Facts $facts
        $plan.Outbound | Should -BeFalse
        $plan.Steps | Should -Contain 'add the runner firewall rule'
        $plan.Steps | Should -Not -Contain 'enroll this machine with RPA Control'
      }
    }
  }
}

Describe 'Remove-RpaOldTokens' {
  It 'removes both token files, and refuses a token that has a second name without removing it' -Skip:($env:OS -ne 'Windows_NT') {
    $root = Join-Path ([IO.Path]::GetTempPath()) ('rpa-tokens-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $root | Out-Null
    try {
      InModuleScope RpaInstall -Parameters @{ Root = $root } {
        param($Root)
        foreach ($name in 'token', 'browser-token') { Set-Content -LiteralPath (Join-Path $Root $name) -Value 'made up' -NoNewline }
        Remove-RpaOldTokens @{ DataDir = $Root }
        Join-Path $Root 'token' | Should -Not -Exist
        Join-Path $Root 'browser-token' | Should -Not -Exist

        $token = Join-Path $Root 'token'
        Set-Content -LiteralPath $token -Value 'made up' -NoNewline
        New-Item -ItemType HardLink -Path (Join-Path $Root 'second-name') -Target $token | Out-Null
        { Remove-RpaOldTokens @{ DataDir = $Root } } | Should -Throw -ExpectedMessage "$token has more than one name (a hard link). Check what it is, remove it, and run the installer again."
        $token | Should -Exist
      }
    } finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

Describe 'Remove-RpaBrowserData' {
  It 'removes the browser token, certificate and key, a link in their place as the link itself, and refuses a folder' -Skip:($env:OS -ne 'Windows_NT') {
    $root = Join-Path ([IO.Path]::GetTempPath()) ('rpa-browser-data-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path (Join-Path $root 'elsewhere') | Out-Null
    try {
      InModuleScope RpaInstall -Parameters @{ Root = $root } {
        param($Root)
        foreach ($name in 'token', 'browser-token', 'browser-cert.pem', 'browser-key.pem') { Set-Content -LiteralPath (Join-Path $Root $name) -Value 'made up' -NoNewline }
        Remove-RpaBrowserData @{ DataDir = $Root }
        foreach ($name in 'browser-token', 'browser-cert.pem', 'browser-key.pem') { Join-Path $Root $name | Should -Not -Exist }
        Join-Path $Root 'token' | Should -Exist
        # Nothing there: nothing to do.
        { Remove-RpaBrowserData @{ DataDir = $Root } } | Should -Not -Throw

        $kept = Join-Path (Join-Path $Root 'elsewhere') 'kept.txt'
        Set-Content -LiteralPath $kept -Value 'made up' -NoNewline
        & (Join-Path ([Environment]::SystemDirectory) 'cmd.exe') /d /c ('mklink /J "{0}" "{1}"' -f (Join-Path $Root 'browser-cert.pem'), (Join-Path $Root 'elsewhere')) | Out-Null
        Remove-RpaBrowserData @{ DataDir = $Root }
        Join-Path $Root 'browser-cert.pem' | Should -Not -Exist
        $kept | Should -Exist

        $folder = Join-Path $Root 'browser-key.pem'
        New-Item -ItemType Directory -Path $folder | Out-Null
        { Remove-RpaBrowserData @{ DataDir = $Root } } | Should -Throw -ExpectedMessage "$folder is a folder. Check what it is, remove it, and run the installer again."
      }
    } finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

Describe 'The browser files of a package' {
  It 'are present when the package folder holds every file the browser needs, with the version of browser\VERSION' {
    $root = Join-Path ([IO.Path]::GetTempPath()) ('rpa-browser-package-' + [guid]::NewGuid().ToString('N'))
    try {
      $files = InModuleScope RpaInstall { $script:BrowserFiles }
      foreach ($name in @('VERSION') + $files) {
        $path = Join-Path $root ($name -replace '\\', [IO.Path]::DirectorySeparatorChar)
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
        if ($name -like '*VERSION') { Set-Content -LiteralPath $path -Value '0.3.0' } else { Set-Content -LiteralPath $path -Value 'made up' }
      }
      Set-Content -LiteralPath (Join-Path (Join-Path $root 'browser') 'VERSION') -Value '0.2.0'
      $facts = InModuleScope RpaInstall -Parameters @{ Root = $root } { param($Root) Get-RpaBrowserPackageFacts $Root }
      $facts.PackageDir | Should -BeExactly $root
      $facts.PackageVersion | Should -BeExactly '0.3.0'
      $facts.BrowserFiles | Should -BeExactly 'present'
      $facts.BrowserVersion | Should -BeExactly '0.2.0'

      Remove-Item -LiteralPath (Join-Path (Join-Path $root 'scripts') 'start-browser.ps1')
      $facts = InModuleScope RpaInstall -Parameters @{ Root = $root } { param($Root) Get-RpaBrowserPackageFacts $Root }
      $facts.BrowserFiles | Should -BeExactly 'missing'
      $facts.BrowserVersion | Should -BeNullOrEmpty
    } finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
  }

  It 'the installer needs the same files that the browser package holds' {
    $files = InModuleScope RpaInstall { $script:BrowserFiles }
    $files | Should -Contain 'browser\VERSION'
    $files | Should -Contain 'scripts\start-browser.ps1'
    @($files | Where-Object { $_ -notlike 'browser\*' -and $_ -ne 'scripts\start-browser.ps1' }).Count | Should -Be 0
  }
}

Describe 'Copy-RpaProgramFiles' {
  It 'without the browser copies no browser file and removes the one an earlier install left; with it copies them' -Skip:($env:OS -ne 'Windows_NT') {
    $root = Join-Path ([IO.Path]::GetTempPath()) ('rpa-copy-' + [guid]::NewGuid().ToString('N'))
    $source = Join-Path $root 'package'
    $target = Join-Path $root 'install'
    try {
      foreach ($name in 'VERSION', 'runner\RpaRunner.exe', 'scripts\start-runner.ps1', 'scripts\start-browser.ps1', 'browser\node.exe') {
        $path = Join-Path $source $name
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
        Set-Content -LiteralPath $path -Value 'made up'
      }
      InModuleScope RpaInstall -Parameters @{ Source = $source; Target = $target } { param($Source, $Target) Copy-RpaProgramFiles $Source $Target $true }
      Join-Path $target 'browser\node.exe' | Should -Exist
      Join-Path $target 'scripts\start-browser.ps1' | Should -Exist
      InModuleScope RpaInstall -Parameters @{ Source = $source; Target = $target } { param($Source, $Target) Copy-RpaProgramFiles $Source $Target $false }
      Join-Path $target 'browser' | Should -Not -Exist
      Join-Path $target 'scripts\start-browser.ps1' | Should -Not -Exist
      Join-Path $target 'scripts\start-runner.ps1' | Should -Exist
      Join-Path $target 'runner\RpaRunner.exe' | Should -Exist
    } finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
  }

  # Stage.ps1 puts the package's notices at its top and the browser package's in browser\.
  It 'installs the package''s notices always, and the browser''s with the browser only: without it, added, removed' -Skip:($env:OS -ne 'Windows_NT') {
    $root = Join-Path ([IO.Path]::GetTempPath()) ('rpa-copy-' + [guid]::NewGuid().ToString('N'))
    $source = Join-Path $root 'package'
    $target = Join-Path $root 'install'
    $main = @('THIRD-PARTY-NOTICES.md', 'licenses\FlaUI.UIA3-5.0.0\LICENSE.txt')
    $browser = @('browser\THIRD-PARTY-NOTICES.md', 'browser\licenses\node-22.23.4\LICENSE')
    function Copy-Package([bool]$Browser) { InModuleScope RpaInstall -Parameters @{ Source = $source; Target = $target; Browser = $Browser } { param($Source, $Target, $Browser) Copy-RpaProgramFiles $Source $Target $Browser } }
    function Add-Files([string[]]$Names) {
      foreach ($name in $Names) {
        $path = Join-Path $source $name
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
        Set-Content -LiteralPath $path -Value 'made up'
      }
    }
    try {
      Add-Files (@('VERSION', 'runner\RpaRunner.exe') + $main)
      Copy-Package $false
      foreach ($name in $main) { Join-Path $target $name | Should -Exist }
      Join-Path $target 'browser' | Should -Not -Exist
      # The browser package unpacked into the package folder, and the install run again with the browser.
      Add-Files (@('browser\node.exe', 'scripts\start-browser.ps1') + $browser)
      Copy-Package $true
      foreach ($name in $main + $browser) { Join-Path $target $name | Should -Exist }
      # -NoBrowser on that install.
      Copy-Package $false
      foreach ($name in $main) { Join-Path $target $name | Should -Exist }
      Join-Path $target 'browser' | Should -Not -Exist
    } finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

Describe 'Protect-RpaDataDirectory' {
  # A data directory, logs\, policy-backups\ and policy-changes\ in a temporary folder, and a file outside it that the bot user may only
  # read; the rules name the Users group in place of a bot user.
  It 'on a run that does not judge the data directory, refuses a second name in logs\ and leaves the other file as it was' -Skip:($env:OS -ne 'Windows_NT') {
    $root = Join-Path ([IO.Path]::GetTempPath()) ('rpa-protect-' + [guid]::NewGuid().ToString('N'))
    $layout = @{ InstallDir = Join-Path $root 'install'; DataDir = Join-Path $root 'data'; LogDir = Join-Path (Join-Path $root 'data') 'logs'; BackupsDir = Join-Path (Join-Path $root 'data') 'policy-backups'; ChangesDir = Join-Path (Join-Path $root 'data') 'policy-changes' }
    New-Item -ItemType Directory -Path $layout.InstallDir, $layout.LogDir, (Join-Path $root 'elsewhere') | Out-Null
    try {
      $other = Join-Path (Join-Path $root 'elsewhere') 'other.txt'
      Set-Content -LiteralPath $other -Value 'not the installer''s' -NoNewline
      & icacls.exe $other /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' '*S-1-5-32-545:R' | Out-Null
      $before = (Get-Acl -LiteralPath $other).Sddl
      $planted = Join-Path $layout.LogDir 'planted.log'
      New-Item -ItemType HardLink -Path $planted -Target $other | Out-Null
      InModuleScope RpaInstall -Parameters @{ Layout = $layout; Planted = $planted } {
        param($Layout, $Planted)
        { Protect-RpaDataDirectory $Layout 'S-1-5-32-545' $false '' } | Should -Throw -ExpectedMessage "$Planted has more than one name (a hard link). Check what it is, remove it, and run the installer again."
      }
      (Get-Acl -LiteralPath $other).Sddl | Should -BeExactly $before
    } finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

# The bot user can put a link, a junction or a second name for another file into the data directory and logs\ at any
# time, also between the installer's last look and the moment it sets their access rules, which pass on to what is in
# them. Set-RpaAccessRules changes nothing when the rules are in place already, and otherwise works through handles:
# the folder is held open without delete sharing, each entry is opened by its name inside the held folder without
# following a link, a link is never entered or changed, and a file with a second name is not changed.
Describe 'Set-RpaAccessRules' {
  BeforeAll {
    $script:Cmd = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
    $script:Icacls = Join-Path ([Environment]::SystemDirectory) 'icacls.exe'
    # Users (S-1-5-32-545) stands for the bot user of this install, Guests (S-1-5-32-546) for the one before it.
    $script:Bot = 'S-1-5-32-545'
    $script:EarlierBot = 'S-1-5-32-546'
    function Invoke-SetRules([string]$Path, [string]$Kind, [string]$Sid, [switch]$File, [scriptblock]$BeforeOpen) {
      InModuleScope RpaInstall -Parameters @{ Path = $Path; Kind = $Kind; Sid = $Sid; File = [bool]$File; BeforeOpen = $BeforeOpen } {
        Set-RpaAccessRules $Path (Get-RpaAccessRules $Kind $Sid) -File:$File -BeforeOpen $BeforeOpen
      }
    }
    function New-Folder([string]$Path) { [void][IO.Directory]::CreateDirectory($Path); $Path }
    function New-TestBase([string]$Name) { New-Folder (Join-Path $TestDrive ($Name + '-' + [guid]::NewGuid().ToString('N'))) }
    # logs\ as an install for another -User finds it: the earlier bot user's rules, and a file and a folder with a file
    # in it that inherit them.
    function New-Logs([string]$Base) {
      $logs = Join-Path $Base 'logs'
      InModuleScope RpaInstall -Parameters @{ Path = $logs; Sid = $script:EarlierBot } { New-RpaProtectedFolder $Path (Get-RpaAccessRules 'logs' $Sid) }
      New-Folder (Join-Path $logs 'sub') | Out-Null
      Set-Content -LiteralPath (Join-Path $logs 'a.log') -Value 'a'
      Set-Content -LiteralPath (Join-Path $logs 'sub\b.log') -Value 'b'
      $logs
    }
    # A folder outside the tree with a file in it, both inheriting their rules from where they are.
    function New-Victim([string]$Path) {
      New-Folder $Path | Out-Null
      Set-Content -LiteralPath (Join-Path $Path 'a.txt') -Value 'a'
      $Path
    }
    function Get-Sddl([string]$Path) { (Get-Acl -LiteralPath $Path).Sddl }
    # The SIDs an entry's rules name, each with whether the rule is inherited, in one text.
    function Get-Granted([string]$Path) {
      @((Get-Acl -LiteralPath $Path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { '{0}:{1}' -f $_.IdentityReference.Value, $_.IsInherited } | Sort-Object -Unique) -join ' '
    }
    function Get-Failure([scriptblock]$Script) { try { & $Script; $null } catch { $_.Exception.Message } }
    $script:Admin = ($env:OS -eq 'Windows_NT') -and (Test-RpaAdministrator)
  }

  It 'sets access rules through handles and never with icacls, which works by path and passes rules on through links' {
    $script:ModuleSource | Should -Not -Match 'icacls'
  }

  It 'on Windows: leaves a folder whose owner and rules are in place as they are, and opens nothing in it' -Skip:($env:OS -ne 'Windows_NT') {
    if (-not $script:Admin) { Set-ItResult -Skipped -Because 'giving Administrators the folder needs an administrator'; return }
    $base = New-TestBase 'unchanged'
    $logs = Join-Path $base 'logs'
    InModuleScope RpaInstall -Parameters @{ Path = $logs; Sid = $script:Bot } { New-RpaProtectedFolder $Path (Get-RpaAccessRules 'logs' $Sid) }
    Set-Content -LiteralPath (Join-Path $logs 'a.log') -Value 'a'
    $before = Get-Sddl $logs
    $opened = New-Object Collections.Generic.List[string]
    Invoke-SetRules $logs 'logs' $script:Bot -BeforeOpen { param($entry) $opened.Add($entry) }.GetNewClosure()
    $opened.Count | Should -Be 0
    Get-Sddl $logs | Should -BeExactly $before
  }

  It 'on Windows: gives a folder its owner and the new rules whole, and what inherits in it the new rules (another bot user)' -Skip:($env:OS -ne 'Windows_NT') {
    if (-not $script:Admin) { Set-ItResult -Skipped -Because 'giving Administrators the folder needs an administrator'; return }
    $logs = New-Logs (New-TestBase 'changed')
    Get-Granted (Join-Path $logs 'sub\b.log') | Should -Match ([regex]::Escape("$($script:EarlierBot):True"))
    Invoke-SetRules $logs 'logs' $script:Bot
    $acl = Get-Acl -LiteralPath $logs
    $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value | Should -BeExactly 'S-1-5-32-544'
    $acl.AreAccessRulesProtected | Should -BeTrue
    $wanted = New-Object Security.AccessControl.RawSecurityDescriptor ('O:BA' + (InModuleScope RpaInstall -Parameters @{ Sid = $script:Bot } { Get-RpaAccessRules 'logs' $Sid }))
    $acl.GetSecurityDescriptorSddlForm('Access') -replace '^D:[A-Z]*', 'D:' | Should -BeExactly ($wanted.GetSddlForm('Access') -replace '^D:[A-Z]*', 'D:')
    foreach ($entry in 'a.log', 'sub', 'sub\b.log') {
      $granted = Get-Granted (Join-Path $logs $entry)
      $granted | Should -Match ([regex]::Escape("$($script:Bot):True"))
      $granted | Should -Not -Match ([regex]::Escape($script:EarlierBot))
    }
  }

  It 'on Windows: leaves an entry in it whose rules are protected from inheriting, and what is below that entry, as they are' -Skip:($env:OS -ne 'Windows_NT') {
    if (-not $script:Admin) { Set-ItResult -Skipped -Because 'giving Administrators the folder needs an administrator'; return }
    $logs = New-Logs (New-TestBase 'protected')
    $sub = Join-Path $logs 'sub'
    & $script:Icacls $sub /inheritance:d | Out-Null
    $before = @((Get-Sddl $sub), (Get-Sddl (Join-Path $sub 'b.log')))
    Invoke-SetRules $logs 'logs' $script:Bot
    @((Get-Sddl $sub), (Get-Sddl (Join-Path $sub 'b.log'))) | Should -BeExactly $before
    Get-Granted (Join-Path $logs 'a.log') | Should -Match ([regex]::Escape("$($script:Bot):True"))
  }

  It 'on Windows: refuses a folder that is a junction, and changes nothing where it points' -Skip:($env:OS -ne 'Windows_NT') {
    if (-not $script:Admin) { Set-ItResult -Skipped -Because 'giving Administrators the folder needs an administrator'; return }
    $base = New-TestBase 'junction'
    $victim = New-Victim (Join-Path $base 'victim')
    $logs = Join-Path $base 'logs'
    & $script:Cmd /d /c ('mklink /J "{0}" "{1}"' -f $logs, $victim) | Out-Null
    $before = @((Get-Sddl $victim), (Get-Sddl (Join-Path $victim 'a.txt')))
    Get-Failure { Invoke-SetRules $logs 'logs' $script:Bot } | Should -BeExactly "$logs is a link or junction. Remove it and run the installer again."
    @((Get-Sddl $victim), (Get-Sddl (Join-Path $victim 'a.txt'))) | Should -BeExactly $before
  }

  It 'on Windows: a folder swapped for a junction during the reset is not entered or changed, what it points at keeps its rules, and the run is refused' -Skip:($env:OS -ne 'Windows_NT') {
    if (-not $script:Admin) { Set-ItResult -Skipped -Because 'giving Administrators the folder needs an administrator'; return }
    $base = New-TestBase 'swap-junction'
    $victim = New-Victim (Join-Path $base 'victim')
    $logs = New-Logs $base
    $before = @((Get-Sddl $victim), (Get-Sddl (Join-Path $victim 'a.txt')))
    $cmd = $script:Cmd
    $swapped = @{}
    # Runs between the listing of logs\ and the opening of each entry, as the bot user would: sub\ goes and a junction
    # to the victim takes its name. (What cmd writes to its error stream must not end the hook.)
    $hook = {
      param($entry)
      $ErrorActionPreference = 'Continue'
      if ((Split-Path -Leaf $entry) -ne 'sub') { return }
      & $cmd /d /c ('rd /s /q "{0}" && mklink /J "{0}" "{1}"' -f $entry, $victim) 2>&1 | Out-Null
      $swapped['sub'] = $LASTEXITCODE
    }.GetNewClosure()
    $sub = Join-Path $logs 'sub'
    Get-Failure { Invoke-SetRules $logs 'logs' $script:Bot -BeforeOpen $hook } | Should -BeExactly "$sub is a link or junction. Remove it and run the installer again."
    $swapped['sub'] | Should -Be 0
    @((Get-Sddl $victim), (Get-Sddl (Join-Path $victim 'a.txt'))) | Should -BeExactly $before
  }

  It 'on Windows: a file swapped for a second name of a file outside during the reset is not changed, and the run is refused' -Skip:($env:OS -ne 'Windows_NT') {
    if (-not $script:Admin) { Set-ItResult -Skipped -Because 'giving Administrators the folder needs an administrator'; return }
    $base = New-TestBase 'swap-hardlink'
    $victim = New-Victim (Join-Path $base 'victim')
    $outside = Join-Path $victim 'a.txt'
    $logs = New-Logs $base
    $before = Get-Sddl $outside
    $cmd = $script:Cmd
    $swapped = @{}
    $hook = {
      param($entry)
      $ErrorActionPreference = 'Continue'
      if ((Split-Path -Leaf $entry) -ne 'a.log') { return }
      & $cmd /d /c ('del /f /q "{0}" && mklink /H "{0}" "{1}"' -f $entry, $outside) 2>&1 | Out-Null
      $swapped['a.log'] = $LASTEXITCODE
    }.GetNewClosure()
    $planted = Join-Path $logs 'a.log'
    Get-Failure { Invoke-SetRules $logs 'logs' $script:Bot -BeforeOpen $hook } | Should -BeExactly "$planted has more than one name (a hard link). Check what it is, remove it, and run the installer again."
    $swapped['a.log'] | Should -Be 0
    Get-Sddl $outside | Should -BeExactly $before
  }

  It 'on Windows: while it works, another process can rename neither the folder nor a folder in it that it is in' -Skip:($env:OS -ne 'Windows_NT') {
    if (-not $script:Admin) { Set-ItResult -Skipped -Because 'giving Administrators the folder needs an administrator'; return }
    $logs = New-Logs (New-TestBase 'held')
    $cmd = $script:Cmd
    $renames = [ordered]@{}
    # Runs before b.log is opened, while logs\ and sub\ are held.
    $hook = {
      param($entry)
      $ErrorActionPreference = 'Continue'
      if ((Split-Path -Leaf $entry) -ne 'b.log') { return }
      foreach ($folder in (Split-Path $entry), $logs) {
        $said = (& $cmd /d /c ('ren "{0}" renamed' -f $folder) 2>&1 | ForEach-Object { "$_" }) -join ' '
        $renames[$folder] = 'exit {0}: {1}' -f $LASTEXITCODE, $said.Trim()
      }
    }.GetNewClosure()
    Invoke-SetRules $logs 'logs' $script:Bot -BeforeOpen $hook
    $renames.Count | Should -Be 2
    foreach ($folder in @($renames.Keys)) { $renames[$folder] | Should -BeExactly 'exit 1: The process cannot access the file because it is being used by another process.' }
  }

  It 'on Windows: gives a file its owner and rules, and refuses a file with a second name without changing it' -Skip:($env:OS -ne 'Windows_NT') {
    if (-not $script:Admin) { Set-ItResult -Skipped -Because 'giving Administrators the file needs an administrator'; return }
    $base = New-TestBase 'file'
    $file = Join-Path $base 'policy.json'
    Set-Content -LiteralPath $file -Value '{}'
    Invoke-SetRules $file 'file' $script:Bot -File
    $acl = Get-Acl -LiteralPath $file
    $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value | Should -BeExactly 'S-1-5-32-544'
    $acl.AreAccessRulesProtected | Should -BeTrue
    Get-Granted $file | Should -BeExactly "S-1-5-18:False S-1-5-32-544:False $($script:Bot):False"

    $victim = New-Victim (Join-Path $base 'victim')
    $outside = Join-Path $victim 'a.txt'
    $token = Join-Path $base 'token'
    & $script:Cmd /d /c ('mklink /H "{0}" "{1}"' -f $token, $outside) | Out-Null
    $before = Get-Sddl $outside
    Get-Failure { Invoke-SetRules $token 'file' $script:Bot -File } | Should -BeExactly "$token has more than one name (a hard link). Check what it is, remove it, and run the installer again."
    Get-Sddl $outside | Should -BeExactly $before
  }
}

Describe 'Invoke-RpaInstallPlan' {
  It 'checks every step name before it runs the first step' {
    $plan = @{ Refusals = @(); Warnings = @(); Steps = @('copy program files', 'make coffee') }
    { Invoke-RpaInstallPlan -Plan $plan -Parameters (New-TestParameters) -SourceDir $script:InstallerDir } |
      Should -Throw -ExpectedMessage 'The installer has no step "make coffee"; nothing was changed.'
  }

  # A step name the plan may list but the switch has no case for would print its name and do nothing.
  It 'has a case for every step it knows, and knows every step it has a case for' {
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir 'RpaInstall.Machine.ps1'), [ref]$null, [ref]$null)
    $function = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-RpaInstallPlan' }, $false)
    $switch = $function.Find({ param($node) $node -is [Management.Automation.Language.SwitchStatementAst] -and $node.Condition.Extent.Text -eq '$step' }, $true)
    $cases = @($switch.Clauses | ForEach-Object { $_.Item1.Value })
    $known = InModuleScope RpaInstall { $script:KnownSteps }
    $cases.Count | Should -Be $known.Count
    @($cases | Sort-Object) | Should -BeExactly @($known | Sort-Object)
  }

  # The question -AutoSignIn asks can sit between the plan and the steps, and a standard user can make the folder.
  It 'looks at the owner of the scheduled task folder again directly before it registers a task' {
    Mock -ModuleName RpaInstall Get-RpaTaskFolderOwner { 'BOT-PC\mallory' }
    Mock -ModuleName RpaInstall Unregister-RpaTask { }
    { InModuleScope RpaInstall { Register-RpaTask 'RPA Runner' 'C:\Program Files\RPA Runner\scripts\start-runner.ps1' 'BOT-PC\rpa-runner' } } |
      Should -Throw -ExpectedMessage 'The scheduled task folder \RPA\ exists and is owned by BOT-PC\mallory. Check what is in it, remove it, and run the installer again.'
    Should -Invoke -ModuleName RpaInstall Unregister-RpaTask -Times 0 -Exactly
  }

  # A standard user can still make the folder between that look and the registration, and the task then lies in a
  # folder that user owns. So the owners are read once more, after the registration.
  Context 'after a task is registered' {
    BeforeEach {
      $env:RPA_TEST_TASK_REGISTERED = ''
      Mock -ModuleName RpaInstall Unregister-RpaTask { }
      Mock -ModuleName RpaInstall Register-RpaScheduledTask { $env:RPA_TEST_TASK_REGISTERED = '1' }
    }
    AfterEach { $env:RPA_TEST_TASK_REGISTERED = $null }

    It 'removes the task again and stops when the folder is not owned by Administrators or SYSTEM by then' {
      Mock -ModuleName RpaInstall Get-RpaTaskFolderOwner { if ($env:RPA_TEST_TASK_REGISTERED) { 'BOT-PC\mallory' } }
      Mock -ModuleName RpaInstall Get-RpaTaskOwner { }
      { InModuleScope RpaInstall { Register-RpaTask 'RPA Runner' 'C:\Program Files\RPA Runner\scripts\start-runner.ps1' 'BOT-PC\rpa-runner' } } |
        Should -Throw -ExpectedMessage 'The scheduled task folder \RPA\ exists and is owned by BOT-PC\mallory. Check what is in it, remove it, and run the installer again.'
      Should -Invoke -ModuleName RpaInstall Register-RpaScheduledTask -Times 1 -Exactly
      # Once before the registration (a task of that name is never overwritten), once to take the new task away.
      Should -Invoke -ModuleName RpaInstall Unregister-RpaTask -Times 2 -Exactly
    }

    It 'removes the task again and stops when the task is not owned by Administrators or SYSTEM' {
      Mock -ModuleName RpaInstall Get-RpaTaskFolderOwner { }
      Mock -ModuleName RpaInstall Get-RpaTaskOwner { 'BOT-PC\mallory' }
      { InModuleScope RpaInstall { Register-RpaTask 'RPA Runner' 'C:\Program Files\RPA Runner\scripts\start-runner.ps1' 'BOT-PC\rpa-runner' } } |
        Should -Throw -ExpectedMessage 'The scheduled task \RPA\RPA Runner is owned by BOT-PC\mallory. Check what is in the scheduled task folder \RPA\, remove it, and run the installer again.'
      Should -Invoke -ModuleName RpaInstall Unregister-RpaTask -Times 2 -Exactly
    }

    It 'leaves the task when Administrators or SYSTEM own the folder and the task' {
      Mock -ModuleName RpaInstall Get-RpaTaskFolderOwner { }
      Mock -ModuleName RpaInstall Get-RpaTaskOwner { }
      { InModuleScope RpaInstall { Register-RpaTask 'RPA Runner' 'C:\Program Files\RPA Runner\scripts\start-runner.ps1' 'BOT-PC\rpa-runner' } } | Should -Not -Throw
      Should -Invoke -ModuleName RpaInstall Register-RpaScheduledTask -Times 1 -Exactly
      Should -Invoke -ModuleName RpaInstall Unregister-RpaTask -Times 1 -Exactly
      Should -Invoke -ModuleName RpaInstall Get-RpaTaskOwner -Times 1 -Exactly
    }
  }

  # A file symbolic link that points at a path that does not exist: an ordinary "create new" follows it and makes the
  # file where the link points.
  It 'creates no file through a link that stands where the file is to be: <Kind>' -Skip:($env:OS -ne 'Windows_NT') -ForEach @(
    @{ Kind = 'a file symbolic link'; Make = 'mklink "{0}" "{1}"' }
    @{ Kind = 'a junction'; Make = 'mklink /J "{0}" "{1}"' }
  ) {
    $dir = Join-Path $TestDrive ('link-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $dir | Out-Null
    $slot = Join-Path $dir 'token'
    $target = Join-Path $dir 'where-the-link-points'
    & (Join-Path ([Environment]::SystemDirectory) 'cmd.exe') /d /c ($Make -f $slot, $target) | Out-Null
    [bool]([IO.File]::GetAttributes($slot) -band [IO.FileAttributes]::ReparsePoint) | Should -BeTrue
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value

    { InModuleScope RpaInstall -Parameters @{ Path = $slot; Sid = $sid } { New-RpaProtectedFile -Path $Path -Sid $Sid -SecretLength 48 } } |
      Should -Throw -ExpectedMessage "$slot is a link or junction. Remove it and run the installer again."
    $target | Should -Not -Exist

    # Also when the link gets there after that look: the create itself does not follow it.
    { InModuleScope RpaInstall -Parameters @{ Path = $slot } { Add-RpaNativeTypes; [RpaFiles]::CreateNew($Path, 'O:BAD:PAI(A;;FA;;;SY)(A;;FA;;;BA)', [byte[]]@(120)) } } | Should -Throw
    $target | Should -Not -Exist
  }

  It 'writes a new file with its owner, its access rules and its text in one call, and never over a file that is there' -Skip:($env:OS -ne 'Windows_NT') {
    $file = Join-Path $TestDrive ('new-' + [guid]::NewGuid().ToString('N'))
    $sid = 'S-1-5-32-545'
    InModuleScope RpaInstall -Parameters @{ Path = $file; Sid = $sid } { New-RpaProtectedFile -Path $Path -Sid $Sid -Text '{ "a": 1 }' }
    [IO.File]::ReadAllBytes($file) | Should -BeExactly ([Text.Encoding]::ASCII.GetBytes('{ "a": 1 }'))
    $acl = Get-Acl -LiteralPath $file
    $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value | Should -BeExactly 'S-1-5-32-544'
    $acl.AreAccessRulesProtected | Should -BeTrue
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { '{0}={1}' -f $_.IdentityReference.Value, [int]$_.FileSystemRights } | Sort-Object)
    # SYSTEM and Administrators in full (0x1f01ff), the given account may read (0x120089).
    $rules | Should -BeExactly @('S-1-5-18=2032127', 'S-1-5-32-544=2032127', 'S-1-5-32-545=1179785')
    { InModuleScope RpaInstall -Parameters @{ Path = $file; Sid = $sid } { New-RpaProtectedFile -Path $Path -Sid $Sid -Text 'again' } } | Should -Throw -ExpectedMessage "$file could not be created:*"
    [IO.File]::ReadAllText($file) | Should -BeExactly '{ "a": 1 }'
  }

  # A package that was unpacked only in part would install, and then point the user to a tool that is not there.
  Context 'the files a package must hold' {
    BeforeAll {
      $script:Needed = @('VERSION', 'runner\RpaRunner.exe', 'runner\RpaPolicy.exe', 'runner\RpaSupervisor.exe', 'recorder\RpaRecorder.exe', 'scripts\start-loop.ps1', 'scripts\start-runner.ps1', 'scripts\Show-RpaConnection.ps1', 'rpa.cmd', 'scripts\rpa.ps1')
      $script:BrowserNeeded = @('browser\VERSION', 'browser\node.exe', 'browser\host\host.mjs', 'browser\host\run-server.mjs', 'browser\gate\gate.mjs', 'browser\node_modules\playwright\cli.js', 'scripts\start-browser.ps1')
      # Invoke-RpaInstallPlan reads these; elsewhere than on Windows they are not set.
      $script:Places = @{ ProgramFiles = $env:ProgramFiles; ProgramData = $env:ProgramData; ComputerName = $env:COMPUTERNAME }
      if (-not $env:ProgramFiles) { $env:ProgramFiles = Join-Path $TestDrive 'Program Files' }
      if (-not $env:ProgramData) { $env:ProgramData = Join-Path $TestDrive 'ProgramData' }
      if (-not $env:COMPUTERNAME) { $env:COMPUTERNAME = 'BOT-PC' }
      function New-TestPackage([string[]]$Leave) {
        $root = Join-Path $TestDrive ('package-' + [guid]::NewGuid().ToString('N'))
        foreach ($name in $script:Needed + $script:BrowserNeeded) {
          if ($Leave -contains $name) { continue }
          $path = Join-Path $root ($name -replace '\\', [IO.Path]::DirectorySeparatorChar)
          New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
          Set-Content -LiteralPath $path -Value 'made up'
        }
        $root
      }
    }
    AfterAll { $env:ProgramFiles = $script:Places.ProgramFiles; $env:ProgramData = $script:Places.ProgramData; $env:COMPUTERNAME = $script:Places.ComputerName }

    It 'refuses a package without <Name> before the first step' -ForEach @(
      @{ Name = 'runner\RpaPolicy.exe' }, @{ Name = 'runner\RpaSupervisor.exe' }, @{ Name = 'recorder\RpaRecorder.exe' }, @{ Name = 'rpa.cmd' }, @{ Name = 'scripts\rpa.ps1' }, @{ Name = 'browser\host\run-server.mjs' }, @{ Name = 'browser\gate\gate.mjs' }, @{ Name = 'browser\node_modules\playwright\cli.js' }
    ) {
      $package = New-TestPackage @($Name)
      Mock -ModuleName RpaInstall Copy-RpaProgramFiles { }
      $plan = @{ Refusals = @(); Warnings = @(); Steps = @('copy program files') }
      $source = (Resolve-Path -LiteralPath $package).ProviderPath.TrimEnd([IO.Path]::DirectorySeparatorChar)
      { Invoke-RpaInstallPlan -Plan $plan -Parameters (New-TestParameters) -SourceDir $package } |
        Should -Throw -ExpectedMessage "$Name is missing from $source. Unpack the whole package and run Install-Rpa.ps1 from that folder."
      Should -Invoke -ModuleName RpaInstall Copy-RpaProgramFiles -Times 0 -Exactly
    }

    # 'stop running services' switched the tasks off and stopped the RPA Supervisor; the undo of a failed upgrade
    # switches the tasks on again, and starts the supervisor where the install stays unattended.
    It 'a failed upgrade of an unattended install starts the supervisor again (and a signed-in one only its tasks): <Mode>' -ForEach @(
      @{ Mode = 'unattended'; Starts = 1 }
      @{ Mode = 'signedIn'; Starts = 0 }
    ) {
      if (-not (Get-Command Start-Service -ErrorAction SilentlyContinue)) { function global:Start-Service { [CmdletBinding()] param([string]$Name) } }
      $package = New-TestPackage @()
      $env:RPA_TEST_MODE = $Mode
      $env:RPA_TEST_PATH = InModuleScope RpaInstall { Get-RpaSupervisorPath (Get-RpaLayout).InstallDir }
      Mock -ModuleName RpaInstall Read-RpaInstallFile { [pscustomobject]@{ user = 'rpa-runner'; autoSignIn = $false; mode = $env:RPA_TEST_MODE } }
      Mock -ModuleName RpaInstall Get-RpaSid { 'S-1-5-21-1-2-3-1001' }
      Mock -ModuleName RpaInstall Write-Host { }
      Mock -ModuleName RpaInstall Stop-RpaServices { }
      Mock -ModuleName RpaInstall Copy-RpaProgramFiles { throw 'Access is denied.' }
      Mock -ModuleName RpaInstall Undo-RpaFailedRun { @{ NotPutBack = @(); UserKept = $null } }
      Mock -ModuleName RpaInstall Enable-RpaTasks { }
      Mock -ModuleName RpaInstall Start-RpaTasks { }
      Mock -ModuleName RpaInstall Get-RpaServicePath { $env:RPA_TEST_PATH }
      Mock -ModuleName RpaInstall Start-Service { }
      $plan = @{ Refusals = @(); Warnings = @(); Steps = @('stop running services', 'copy program files') }
      try {
        { Invoke-RpaInstallPlan -Plan $plan -Parameters (New-TestParameters) -SourceDir $package } | Should -Throw -ExpectedMessage 'The step "copy program files" failed: Access is denied.'
      } finally { $env:RPA_TEST_MODE = $null; $env:RPA_TEST_PATH = $null }
      Should -Invoke -ModuleName RpaInstall Enable-RpaTasks -Times 1 -Exactly
      Should -Invoke -ModuleName RpaInstall Start-RpaTasks -Times 1 -Exactly
      Should -Invoke -ModuleName RpaInstall Start-Service -Times $Starts -Exactly -ParameterFilter { $Name -eq 'RPA Supervisor' }
    }

    It 'a supervisor that does not start again after a failed upgrade is one line, not a second error' {
      $env:RPA_TEST_PATH = InModuleScope RpaInstall { Get-RpaSupervisorPath (Get-RpaLayout).InstallDir }
      if (-not (Get-Command Start-Service -ErrorAction SilentlyContinue)) { function global:Start-Service { [CmdletBinding()] param([string]$Name) } }
      Mock -ModuleName RpaInstall Enable-RpaTasks { }
      Mock -ModuleName RpaInstall Start-RpaTasks { }
      Mock -ModuleName RpaInstall Get-RpaServicePath { $env:RPA_TEST_PATH }
      Mock -ModuleName RpaInstall Start-Service { throw 'Cannot start service.' }
      try {
        $said = @(InModuleScope RpaInstall { Resume-RpaAfterFailedRun @{ Layout = (Get-RpaLayout); Install = @{ mode = 'unattended' } } 6>&1 })
      } finally { $env:RPA_TEST_PATH = $null }
      ($said -join "`n") | Should -BeExactly '  undo: could not start the service RPA Supervisor again: Cannot start service.'
    }

    It 'with -NoBrowser does not ask for the files of the browser' {
      $package = New-TestPackage $script:BrowserNeeded
      Mock -ModuleName RpaInstall Copy-RpaProgramFiles { }
      Mock -ModuleName RpaInstall Read-RpaInstallFile { }
      Mock -ModuleName RpaInstall Get-RpaSid { 'S-1-5-21-1-2-3-1001' }
      # The step's name, which the installer prints as it starts it.
      Mock -ModuleName RpaInstall Write-Host { }
      $plan = @{ Refusals = @(); Warnings = @(); Steps = @('copy program files') }
      { Invoke-RpaInstallPlan -Plan $plan -Parameters (New-TestParameters @{ NoBrowser = $true }) -SourceDir $package } | Should -Not -Throw
      Should -Invoke -ModuleName RpaInstall Copy-RpaProgramFiles -Times 1 -Exactly
    }
  }

  It 'runs no plan that has a refusal' {
    $plan = @{ Refusals = @('no'); Warnings = @(); Steps = @() }
    { Invoke-RpaInstallPlan -Plan $plan -Parameters (New-TestParameters) -SourceDir $script:InstallerDir } |
      Should -Throw -ExpectedMessage 'The plan has refusals; nothing was changed.'
  }
}

Describe 'Get-RpaUninstallPlan' {
  BeforeAll {
    # What Get-RpaUninstallFacts says on a machine where rpa-runner is the bot user and no process of it is running.
    # Accounts are the recorded bot user, the accounts on the data directory's access rules and the owners of
    # everything in it; RunningSids are the owners of the processes that are running.
    function New-UninstallFacts([hashtable]$Change = @{}) {
      $facts = @{
        DataDir = $script:DataDir; DataDirState = New-PathState 'ours'
        Accounts = @(@{ Sid = $script:BotSid; Name = 'rpa-runner' }); RunningSids = @('S-1-5-18', 'S-1-5-21-1-2-3-500'); UnknownProcesses = @(); AutoSignInSid = $null
      }
      foreach ($key in $Change.Keys) { $facts[$key] = $Change[$key] }
      $facts
    }
  }

  It 'refuses -RemoveData while a process of the bot user is running' {
    $plan = Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts (New-UninstallFacts @{ RunningSids = @('S-1-5-18', $script:BotSid) })
    $plan.Refusals | Should -BeExactly @('rpa-runner is signed in. Sign rpa-runner out, then run Uninstall-Rpa.ps1 -RemoveData again.')
  }

  It 'without -RemoveData works as before while the bot user is signed in' {
    $plan = Get-RpaUninstallPlan -Parameters @{ RemoveData = $false } -Facts (New-UninstallFacts @{ RunningSids = @($script:BotSid) })
    $plan.Refusals.Count | Should -Be 0
  }

  It 'takes -RemoveData when no process of the bot user is running' {
    (Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts (New-UninstallFacts)).Refusals.Count | Should -Be 0
  }

  # An account is the bot user by its SID: another account that has the same name now is not it.
  It 'matches accounts by SID, not by name' {
    $facts = New-UninstallFacts @{ Accounts = @(@{ Sid = $script:BotSid; Name = 'rpa-runner' }); RunningSids = @('S-1-5-21-9-9-9-1001') }
    (Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts $facts).Refusals.Count | Should -Be 0
  }

  It 'refuses -RemoveData while a process of any account that owns something in the data directory is running' {
    $accounts = @(@{ Sid = $script:BotSid; Name = 'rpa-runner' }, @{ Sid = 'S-1-5-21-1-2-3-1002'; Name = 'mallory' }, @{ Sid = 'S-1-5-21-1-2-3-1003'; Name = 'bot2' })
    $facts = New-UninstallFacts @{ Accounts = $accounts; RunningSids = @('S-1-5-21-1-2-3-1002', 'S-1-5-21-1-2-3-1003', 'S-1-5-18') }
    $plan = Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts $facts
    $plan.Refusals | Should -BeExactly @(
      'mallory is signed in. Sign mallory out, then run Uninstall-Rpa.ps1 -RemoveData again.'
      'bot2 is signed in. Sign bot2 out, then run Uninstall-Rpa.ps1 -RemoveData again.'
    )
  }

  # A process can take Administrators and SYSTEM off the access rules of its own token; Windows then tells nobody
  # which account it runs as. It may be the bot user's.
  It 'refuses -RemoveData while a process is running whose owner cannot be read' {
    $facts = New-UninstallFacts @{ UnknownProcesses = @('powershell (process 5184)') }
    $plan = Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts $facts
    $plan.Refusals | Should -BeExactly @('The owner of powershell (process 5184) cannot be read; it may belong to an account that can change what is in C:\ProgramData\RPA Runner. End it, then run Uninstall-Rpa.ps1 -RemoveData again.')

    $facts = New-UninstallFacts @{ UnknownProcesses = @('powershell (process 5184)', 'cmd (process 77)', 'node (process 78)'); RunningSids = @($script:BotSid) }
    $plan = Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts $facts
    $plan.Refusals | Should -BeExactly @(
      'rpa-runner is signed in. Sign rpa-runner out, then run Uninstall-Rpa.ps1 -RemoveData again.'
      'The owner of powershell (process 5184) cannot be read, nor that of 2 more processes; it may belong to an account that can change what is in C:\ProgramData\RPA Runner. End it, then run Uninstall-Rpa.ps1 -RemoveData again.'
    )
  }

  It 'does not mind such a process without -RemoveData, or when no account can change what is in the data directory' {
    $facts = New-UninstallFacts @{ UnknownProcesses = @('powershell (process 5184)') }
    (Get-RpaUninstallPlan -Parameters @{ RemoveData = $false } -Facts $facts).Refusals.Count | Should -Be 0
    $facts = New-UninstallFacts @{ UnknownProcesses = @('powershell (process 5184)'); Accounts = @() }
    (Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts $facts).Refusals.Count | Should -Be 0
  }

  It 'reads the account of a process from the process itself' -Skip:($env:OS -ne 'Windows_NT') {
    InModuleScope RpaInstall {
      Add-RpaNativeTypes
      [RpaAccounts]::ProcessOwner($PID) | Should -BeExactly ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
      # The System process runs no program: its account is SYSTEM where Windows says so, and nobody's otherwise.
      @('', 'S-1-5-18') | Should -Contain ([RpaAccounts]::ProcessOwner(4))
      $owners = Get-RpaProcessOwners
      $owners.Sids | Should -Contain ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
      $owners.Sids | Should -Contain 'S-1-5-18'
    }
  }

  It 'names the RPA Supervisor when its session of the bot user is still there' {
    $facts = New-UninstallFacts @{ Accounts = @(@{ Sid = $script:BotSid; Name = 'rpa-runner'; Bot = $true }); RunningSids = @($script:BotSid); Unattended = $true }
    $plan = Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts $facts
    $plan.Refusals | Should -BeExactly @("rpa-runner is signed in. Stop the RPA Supervisor, which signs its session of rpa-runner out (Stop-Service 'RPA Supervisor'), sign out any other session of rpa-runner, then run Uninstall-Rpa.ps1 -RemoveData again.")
  }

  It 'says how to get there when Windows signs the bot user in again by itself' {
    $facts = New-UninstallFacts @{ RunningSids = @($script:BotSid); AutoSignInSid = $script:BotSid }
    $plan = Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts $facts
    $plan.Refusals | Should -BeExactly @(
      'rpa-runner is signed in. Sign rpa-runner out, then run Uninstall-Rpa.ps1 -RemoveData again.'
      'Automatic sign-in is on for rpa-runner, and Windows signs it in again after a sign-out. Run Uninstall-Rpa.ps1 without -RemoveData first, which turns that off; then sign rpa-runner out and run Uninstall-Rpa.ps1 -RemoveData from the unpacked package.'
    )
  }

  # Who owns what is inside cannot be read, and the removal would stop there.
  It 'refuses -RemoveData for a data directory that holds something the uninstaller cannot read, and names it' {
    $facts = New-UninstallFacts @{ DataDirUnreadable = @{ Path = 'C:\ProgramData\RPA Runner\exports\closed'; Owner = 'BOT-PC\rpa-runner' } }
    $plan = Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts $facts
    $plan.Refusals | Should -BeExactly @('C:\ProgramData\RPA Runner\exports\closed exists and is owned by BOT-PC\rpa-runner. Check what is in it, remove it, and run Uninstall-Rpa.ps1 -RemoveData again.')
    (Get-RpaUninstallPlan -Parameters @{ RemoveData = $false } -Facts $facts).Refusals.Count | Should -Be 0
  }

  # The bot user can make such a folder: one that administrators cannot list. An entry that went away between the
  # listing and the read is noted the same way.
  It 'walks a data directory that holds a folder it cannot list without an error, and names the folder' -Skip:($env:OS -ne 'Windows_NT') {
    $dir = Join-Path $TestDrive ('walk-' + [guid]::NewGuid().ToString('N'))
    $closed = Join-Path (Join-Path $dir 'exports') 'closed'
    New-Item -ItemType Directory -Path $closed, (Join-Path $dir 'logs') | Out-Null
    Set-Content -LiteralPath (Join-Path $closed 'inside.txt') -Value 'x'
    Set-Content -LiteralPath (Join-Path (Join-Path $dir 'exports') 'beside.txt') -Value 'x'
    $icacls = Join-Path ([Environment]::SystemDirectory) 'icacls.exe'
    # No access rule at all: nobody may list it, administrators and SYSTEM included.
    & $icacls $closed /inheritance:r | Out-Null
    try {
      { [IO.Directory]::GetFileSystemEntries($closed) } | Should -Throw
      $entries = InModuleScope RpaInstall -Parameters @{ Dir = $dir } { Get-RpaDataEntries $Dir }
      $entries.Unreadable.Path | Should -BeExactly $closed
      $entries.Unreadable.Owner | Should -Not -BeNullOrEmpty
      $entries.Link | Should -BeNullOrEmpty
      $refusals = @(InModuleScope RpaInstall -Parameters @{ Dir = $dir; Entries = $entries } { Get-RpaDataEntryRefusals $Dir $Entries '' })
      $refusals | Should -Contain ('{0} exists and is owned by {1}. Check what is in it, remove it, and run the installer again.' -f $closed, $entries.Unreadable.Owner)
    } finally { & $icacls $closed /reset | Out-Null }
  }

  It 'refuses -RemoveData for a data directory that is a link or junction' {
    $plan = Get-RpaUninstallPlan -Parameters @{ RemoveData = $true } -Facts (New-UninstallFacts @{ DataDirState = New-PathState 'link' })
    $plan.Refusals | Should -BeExactly @('C:\ProgramData\RPA Runner is a link or junction. Remove it and run this again.')
    (Get-RpaUninstallPlan -Parameters @{ RemoveData = $false } -Facts (New-UninstallFacts @{ DataDirState = New-PathState 'link' })).Refusals.Count | Should -Be 0
  }
}

Describe 'Invoke-RpaUninstall' {
  It 'runs no plan that has a refusal' {
    { Invoke-RpaUninstall -Plan @{ Refusals = @('no') } -RemoveData } | Should -Throw -ExpectedMessage 'The plan has refusals; nothing was changed.'
  }

  # The plan saw who was signed in before the programs were stopped; the look directly before the data directory goes
  # is the last refusal, and it comes before anything is removed.
  It 'with -RemoveData looks again before it removes anything, and removes nothing when the bot user has signed in' {
    Mock -ModuleName RpaInstall Get-RpaLayout { @{ InstallDir = 'C:\Program Files\RPA Runner'; InstallFile = (Join-Path $TestDrive 'none.json'); DataDir = 'C:\ProgramData\RPA Runner' } }
    Mock -ModuleName RpaInstall Stop-RpaServices { }
    Mock -ModuleName RpaInstall Resume-RpaServices { }
    Mock -ModuleName RpaInstall Remove-RpaTree { }
    Mock -ModuleName RpaInstall Unregister-RpaTask { }
    Mock -ModuleName RpaInstall Remove-RpaProgramFiles { }
    Mock -ModuleName RpaInstall Remove-RpaBrowserTemp { }
    Mock -ModuleName RpaInstall Get-RpaUninstallFacts {
      @{ DataDir = 'C:\ProgramData\RPA Runner'; DataDirState = @{ Exists = $true; IsLink = $false }; Accounts = @(@{ Sid = 'S-1-5-21-1-2-3-1001'; Name = 'rpa-runner' }); RunningSids = @('S-1-5-21-1-2-3-1001'); UnknownProcesses = @(); AutoSignInSid = $null }
    }
    $failure = $null
    try { Invoke-RpaUninstall -Plan @{ Refusals = @() } -RemoveData 6>$null } catch { $failure = $_.Exception }
    $failure.Message | Should -BeExactly 'rpa-runner is signed in. Sign rpa-runner out, then run Uninstall-Rpa.ps1 -RemoveData again.'
    $failure.Data['Refused'] | Should -BeTrue
    Should -Invoke -ModuleName RpaInstall Stop-RpaServices -Times 1 -Exactly
    Should -Invoke -ModuleName RpaInstall Resume-RpaServices -Times 1 -Exactly
    Should -Invoke -ModuleName RpaInstall Remove-RpaTree -Times 0 -Exactly
    Should -Invoke -ModuleName RpaInstall Unregister-RpaTask -Times 0 -Exactly
    Should -Invoke -ModuleName RpaInstall Remove-RpaProgramFiles -Times 0 -Exactly
    Should -Invoke -ModuleName RpaInstall Remove-RpaBrowserTemp -Times 0 -Exactly
  }

  # The data directory's access rules name the bot user when install.json is gone, so the browser's temp folder is
  # looked for before the data directory goes.
  It 'removes the browser temp folder of the bot user on <Case>, before anything else is removed' -ForEach @(
    @{ Case = 'a plain uninstall'; RemoveData = $false; Order = 'browser-temp;' }
    @{ Case = 'an uninstall with -RemoveData'; RemoveData = $true; Order = 'browser-temp;C:\ProgramData\RPA Runner;' }
  ) {
    $env:RPA_TEST_ORDER = ''
    Mock -ModuleName RpaInstall Get-RpaLayout { @{ InstallDir = 'C:\Program Files\RPA Runner'; InstallFile = (Join-Path $TestDrive 'none.json'); DataDir = 'C:\ProgramData\RPA Runner' } }
    Mock -ModuleName RpaInstall Stop-RpaServices { }
    Mock -ModuleName RpaInstall Get-RpaUninstallFacts {
      @{ DataDir = 'C:\ProgramData\RPA Runner'; DataDirState = @{ Exists = $true; IsLink = $false }; Accounts = @(@{ Sid = 'S-1-5-21-1-2-3-1001'; Name = 'rpa-runner'; Bot = $true }); RunningSids = @('S-1-5-18'); UnknownProcesses = @(); AutoSignInSid = $null }
    }
    Mock -ModuleName RpaInstall Remove-RpaBrowserTemp { $env:RPA_TEST_ORDER += 'browser-temp;' }
    Mock -ModuleName RpaInstall Remove-RpaTree { $env:RPA_TEST_ORDER += $Path + ';' }
    # The steps after these remove the tasks and the firewall rules; the test ends at the first of them.
    Mock -ModuleName RpaInstall Unregister-RpaTask { throw 'the end of this test' }
    try {
      { Invoke-RpaUninstall -Plan @{ Refusals = @() } -RemoveData:$RemoveData 6>$null } | Should -Throw -ExpectedMessage 'the end of this test'
      $env:RPA_TEST_ORDER | Should -BeExactly $Order
      Should -Invoke -ModuleName RpaInstall Remove-RpaBrowserTemp -Times 1 -Exactly -ParameterFilter {
        @($Accounts).Count -eq 1 -and $Accounts[0].Sid -eq 'S-1-5-21-1-2-3-1001' -and (@($RunningSids) -join ',') -eq 'S-1-5-18' -and @($UnknownProcesses).Count -eq 0
      }
    } finally { $env:RPA_TEST_ORDER = $null }
  }
}

# The browser host keeps the browser server's temp folder in the bot user's local application data
# (%LOCALAPPDATA%\RPA Runner\browser-temp). A host that was ended without a chance to stop leaves a session's trace
# there, with what was typed into pages.
Describe 'What the browser left in the local application data of the bot user' {
  BeforeAll {
    $script:Bot = @{ Sid = $script:BotSid; Name = 'rpa-runner'; Bot = $true }
    # Stands for C:\Users\rpa-runner; a path that Join-Path takes on every platform.
    $script:Folders = @(Join-Path $TestDrive 'rpa-runner')
    $env:RPA_TEST_PROFILE = $script:Folders[0]
    foreach ($part in 'AppData', 'Local', 'RPA Runner') { $script:Folders += Join-Path $script:Folders[-1] $part }
    $script:Temp = $script:Folders[-1]
    function Invoke-RemoveBrowserTemp([object[]]$Accounts, [string[]]$RunningSids = @(), [object[]]$UnknownProcesses = @()) {
      # The comma keeps a list of one entry a list.
      , @(InModuleScope RpaInstall -Parameters @{ Accounts = $Accounts; RunningSids = $RunningSids; UnknownProcesses = $UnknownProcesses } {
          Remove-RpaBrowserTemp $Accounts $RunningSids $UnknownProcesses
        })
    }
  }
  AfterAll { $env:RPA_TEST_PROFILE = $null }

  Context 'what is removed and what is left' {
    BeforeEach {
      $env:RPA_TEST_LINK = ''
      $env:RPA_TEST_MISSING = ''
      $env:RPA_TEST_WRITABLE = ''
      Mock -ModuleName RpaInstall Get-RpaProfileFolder { if ($Sid -eq 'S-1-5-21-1-2-3-1001') { $env:RPA_TEST_PROFILE } }
      Mock -ModuleName RpaInstall Get-RpaPathState {
        @{ Exists = ($Path -ne $env:RPA_TEST_MISSING); IsLink = ($Path -eq $env:RPA_TEST_LINK); IsFolder = $true; Links = 1; OwnerTrusted = $false; Owner = 'BOT-PC\rpa-runner' }
      }
      Mock -ModuleName RpaInstall Get-RpaOtherWriters { if ($Path -eq $env:RPA_TEST_WRITABLE) { @('BOT-PC\mallory', 'BUILTIN\Users') } }
      Mock -ModuleName RpaInstall Remove-RpaTree { }
    }
    AfterEach { $env:RPA_TEST_LINK = $null; $env:RPA_TEST_MISSING = $null; $env:RPA_TEST_WRITABLE = $null }

    It 'removes RPA Runner in the local application data of the profile Windows records for the bot user' {
      $results = Invoke-RemoveBrowserTemp @($script:Bot) @('S-1-5-18')
      $results.Count | Should -Be 1
      $results[0].Path | Should -BeExactly $script:Temp
      $results[0].Name | Should -BeExactly 'rpa-runner'
      $results[0].Removed | Should -BeTrue
      # The folders from the profile folder down are held open while the tree is removed.
      Should -Invoke -ModuleName RpaInstall Remove-RpaTree -Times 1 -Exactly -ParameterFilter { $Path -eq $script:Temp -and $From -eq $script:Folders[0] }
      # Who else may change each of the four folders, asked about the bot user.
      foreach ($folder in $script:Folders) {
        Should -Invoke -ModuleName RpaInstall Get-RpaOtherWriters -Times 1 -Exactly -ParameterFilter { $Path -eq $folder -and $Sid -eq 'S-1-5-21-1-2-3-1001' }
      }
    }

    # With no process of the bot user running, only another account that may change a folder on the way could put a
    # link in its place between the last look and the removal. The bot user can give another account that right.
    It 'removes nothing when someone other than the bot user, Administrators and SYSTEM owns folder <Index> or may change it, and names them' -ForEach @(@{ Index = 0 }, @{ Index = 1 }, @{ Index = 2 }, @{ Index = 3 }) {
      $env:RPA_TEST_WRITABLE = $script:Folders[$Index]
      $results = Invoke-RemoveBrowserTemp @($script:Bot)
      $results[0].Removed | Should -BeFalse
      $results[0].Why | Should -BeExactly ('{0} is owned or may be changed by BOT-PC\mallory, BUILTIN\Users, not only by rpa-runner, Administrators and SYSTEM, so nothing was removed there. Check who may change it and remove the folder.' -f $script:Folders[$Index])
      Should -Invoke -ModuleName RpaInstall Remove-RpaTree -Times 0 -Exactly
    }

    It 'leaves it while a process of the bot user is running, and says so' {
      $results = Invoke-RemoveBrowserTemp @($script:Bot) @('S-1-5-18', $script:BotSid)
      $results[0].Removed | Should -BeFalse
      $results[0].Why | Should -BeExactly 'rpa-runner is signed in. Sign rpa-runner out, then run Uninstall-Rpa.ps1 -RemoveData from the unpacked package, which removes it, or remove the folder.'
      Should -Invoke -ModuleName RpaInstall Remove-RpaTree -Times 0 -Exactly
    }

    It 'leaves it while a process is running whose owner cannot be read' {
      $results = Invoke-RemoveBrowserTemp @($script:Bot) @('S-1-5-18') @('powershell (process 5184)')
      $results[0].Removed | Should -BeFalse
      $results[0].Why | Should -BeExactly 'The owner of powershell (process 5184) cannot be read; it may be a process of rpa-runner. End it, then run Uninstall-Rpa.ps1 -RemoveData from the unpacked package, which removes it, or remove the folder.'
      Should -Invoke -ModuleName RpaInstall Remove-RpaTree -Times 0 -Exactly
    }

    # The folders belong to the bot user, which can put a link in the place of any of them.
    It 'looks at each folder on the way directly before the removal: removes nothing when folder <Index> is a link or junction, and names it' -ForEach @(@{ Index = 0 }, @{ Index = 1 }, @{ Index = 2 }, @{ Index = 3 }) {
      $env:RPA_TEST_LINK = $script:Folders[$Index]
      $results = Invoke-RemoveBrowserTemp @($script:Bot)
      $results[0].Removed | Should -BeFalse
      $results[0].Why | Should -BeExactly ('{0} is not a folder of its own (it is a link, a junction or a file), so nothing was removed there. Check it and remove the folder.' -f $script:Folders[$Index])
      Should -Invoke -ModuleName RpaInstall Remove-RpaTree -Times 0 -Exactly
    }

    It 'removes nothing when a folder on the way is a file' {
      Mock -ModuleName RpaInstall Get-RpaPathState { @{ Exists = $true; IsLink = $false; IsFolder = ($Path -ne $env:RPA_TEST_LINK); Links = 1; OwnerTrusted = $false; Owner = 'BOT-PC\rpa-runner' } }
      $env:RPA_TEST_LINK = $script:Folders[2]
      $results = Invoke-RemoveBrowserTemp @($script:Bot)
      $results[0].Removed | Should -BeFalse
      $results[0].Why | Should -BeExactly ('{0} is not a folder of its own (it is a link, a junction or a file), so nothing was removed there. Check it and remove the folder.' -f $script:Folders[2])
      Should -Invoke -ModuleName RpaInstall Remove-RpaTree -Times 0 -Exactly
    }

    # While the bot user has a process running, that process could change the folders after any look at them.
    It 'does not judge the folders while a process of the bot user is running: it leaves the folder for that reason' {
      $env:RPA_TEST_LINK = $script:Folders[2]
      $results = Invoke-RemoveBrowserTemp @($script:Bot) @($script:BotSid)
      $results[0].Why | Should -BeLike 'rpa-runner is signed in.*'
      Should -Invoke -ModuleName RpaInstall Remove-RpaTree -Times 0 -Exactly
    }

    It 'says so when the folder could not be removed' {
      Mock -ModuleName RpaInstall Remove-RpaTree { throw ('Could not remove {0}. Close what is using it and run this again.' -f $Path) }
      $results = Invoke-RemoveBrowserTemp @($script:Bot)
      $results[0].Removed | Should -BeFalse
      $results[0].Why | Should -BeExactly ('Could not remove {0}. Close what is using it and run this again.' -f $script:Temp)
    }

    It 'does nothing for <Case>' -ForEach @(
      @{ Case = 'an account that is not the bot user'; Accounts = @(@{ Sid = 'S-1-5-21-1-2-3-1001'; Name = 'rpa-runner'; Bot = $false }); Missing = -1 }
      @{ Case = 'a bot user without a profile on this machine'; Accounts = @(@{ Sid = 'S-1-5-21-1-2-3-1002'; Name = 'bot2'; Bot = $true }); Missing = -1 }
      @{ Case = 'a profile without the folder'; Accounts = @(@{ Sid = 'S-1-5-21-1-2-3-1001'; Name = 'rpa-runner'; Bot = $true }); Missing = 3 }
      @{ Case = 'no account'; Accounts = @(); Missing = -1 }
    ) {
      if ($Missing -ge 0) { $env:RPA_TEST_MISSING = $script:Folders[$Missing] }
      (Invoke-RemoveBrowserTemp $Accounts).Count | Should -Be 0
      Should -Invoke -ModuleName RpaInstall Remove-RpaTree -Times 0 -Exactly
    }
  }

  It 'on Windows: removes the folder with a junction in it and not what the junction points at; with a junction on the way, removes nothing' -Skip:($env:OS -ne 'Windows_NT') {
    $root = Join-Path $TestDrive ('profile-' + [guid]::NewGuid().ToString('N'))
    $userFolder = Join-Path $root 'bot'
    $local = Join-Path (Join-Path $userFolder 'AppData') 'Local'
    $temp = Join-Path (Join-Path $local 'RPA Runner') 'browser-temp'
    $elsewhere = Join-Path $root 'elsewhere'
    New-Item -ItemType Directory -Path $temp, (Join-Path $elsewhere 'RPA Runner') | Out-Null
    Set-Content -LiteralPath (Join-Path $temp 'trace.zip') -Value 'x'
    Set-Content -LiteralPath (Join-Path $elsewhere 'canary.txt') -Value 'x'
    Set-Content -LiteralPath (Join-Path (Join-Path $elsewhere 'RPA Runner') 'canary.txt') -Value 'x'
    $cmd = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
    & $cmd /d /c ('mklink /J "{0}" "{1}"' -f (Join-Path $temp 'link'), $elsewhere) | Out-Null
    Mock -ModuleName RpaInstall Get-RpaProfileFolder { $env:RPA_TEST_PROFILE }
    $before = $env:RPA_TEST_PROFILE
    $env:RPA_TEST_PROFILE = $userFolder
    try {
      $results = Invoke-RemoveBrowserTemp @($script:Bot)
      $results[0].Removed | Should -BeTrue
      Join-Path $local 'RPA Runner' | Should -Not -Exist
      $local | Should -Exist
      Join-Path $elsewhere 'canary.txt' | Should -Exist

      # Local application data that is a junction to another place which holds a folder named RPA Runner.
      & $cmd /d /c ('rd "{0}"' -f $local) | Out-Null
      & $cmd /d /c ('mklink /J "{0}" "{1}"' -f $local, $elsewhere) | Out-Null
      $results = Invoke-RemoveBrowserTemp @($script:Bot)
      $results[0].Removed | Should -BeFalse
      $results[0].Why | Should -BeExactly ('{0} is not a folder of its own (it is a link, a junction or a file), so nothing was removed there. Check it and remove the folder.' -f $local)
      Join-Path (Join-Path $elsewhere 'RPA Runner') 'canary.txt' | Should -Exist
    } finally {
      $env:RPA_TEST_PROFILE = $before
      & $cmd /d /c ('rd "{0}"' -f $local) 2>$null | Out-Null
    }
  }

  It 'on Windows: names who other than the bot user, Administrators and SYSTEM owns a folder or may change it' -Skip:($env:OS -ne 'Windows_NT') {
    $dir = Join-Path $TestDrive ('writers-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $dir | Out-Null
    $icacls = Join-Path ([Environment]::SystemDirectory) 'icacls.exe'
    # The account that runs the test stands for the bot user, Guests for another account.
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $guests = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-546').Translate([Security.Principal.NTAccount]).Value
    function Get-Writers { @(InModuleScope RpaInstall -Parameters @{ Dir = $dir; Sid = $me } { Get-RpaOtherWriters $Dir $Sid }) }
    # As in a profile: the user, Administrators and SYSTEM, nothing inherited. Reading, and a rule that applies only
    # to what is created inside the folder, do not count.
    & $icacls $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${me}:(OI)(CI)F" | Out-Null
    & $icacls $dir /grant '*S-1-5-32-546:(RX)' | Out-Null
    & $icacls $dir /grant '*S-1-5-32-546:(OI)(CI)(IO)(M)' | Out-Null
    Get-Writers | Should -BeNullOrEmpty
    & $icacls $dir /grant '*S-1-5-32-546:(AD)' | Out-Null
    Get-Writers | Should -BeExactly @($guests)
    & $icacls $dir /remove:g '*S-1-5-32-546' | Out-Null
    Get-Writers | Should -BeNullOrEmpty
    & $icacls $dir /setowner '*S-1-5-32-546' | Out-Null
    Get-Writers | Should -BeExactly @($guests)
  }

  It 'on Windows: finds the profile folder of an account by its SID, and none for an account without one' -Skip:($env:OS -ne 'Windows_NT') {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    InModuleScope RpaInstall -Parameters @{ Sid = $sid } { Get-RpaProfileFolder $Sid } | Should -Be $env:USERPROFILE.TrimEnd('\')
    InModuleScope RpaInstall { Get-RpaProfileFolder 'S-1-5-21-1-2-3-1001' } | Should -BeNullOrEmpty
  }

  # After an uninstall that kept the data directory install.json is gone; the directory's access rules still name
  # the bot user.
  It 'on Windows: the bot user is the recorded user, or without a record whoever the access rules of the data directory name' -Skip:($env:OS -ne 'Windows_NT') {
    $dir = Join-Path $TestDrive ('data-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $dir | Out-Null
    # Guests stands for the bot user of an earlier install.
    & (Join-Path ([Environment]::SystemDirectory) 'icacls.exe') $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-546:(OI)(CI)RX' | Out-Null
    $accounts = @(InModuleScope RpaInstall -Parameters @{ Dir = $dir } { Get-RpaDataAccounts @{ DataDir = $Dir } $null (Get-RpaDataEntries $Dir) })
    @($accounts | Where-Object { $_.Sid -eq 'S-1-5-32-546' })[0].Bot | Should -BeTrue

    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    $install = New-Object psobject -Property @{ user = $me.Name }
    $accounts = @(InModuleScope RpaInstall -Parameters @{ Dir = $dir; Install = $install } { Get-RpaDataAccounts @{ DataDir = $Dir } $Install (Get-RpaDataEntries $Dir) })
    @($accounts | Where-Object { $_.Sid -eq $me.User.Value })[0].Bot | Should -BeTrue
    @($accounts | Where-Object { $_.Sid -eq 'S-1-5-32-546' })[0].Bot | Should -BeFalse
  }
}

# The installer removes, as an administrator, trees that other accounts may write into (the bot user's temp folder,
# the data directory). Remove-RpaTree holds the folders from -From down to the one it removes open without delete
# sharing, opens each entry without following a link, and deletes through handles.
Describe 'Remove-RpaTree' {
  BeforeAll {
    $script:Cmd = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
    function Invoke-RemoveTree([string]$Path, [string]$From, [scriptblock]$BeforeOpen) {
      InModuleScope RpaInstall -Parameters @{ Path = $Path; From = $From; BeforeOpen = $BeforeOpen } { Remove-RpaTree $Path $From $BeforeOpen }
    }
    function New-Folder([string]$Path) { [void][IO.Directory]::CreateDirectory('\\?\' + $Path); $Path }
    function New-TestBase([string]$Name) { New-Folder (Join-Path $TestDrive ($Name + '-' + [guid]::NewGuid().ToString('N'))) }
    # A folder outside the tree with files in it, which nothing may delete.
    function New-Victim([string]$Path) {
      New-Folder (Join-Path $Path 'sub') | Out-Null
      Set-Content -LiteralPath (Join-Path $Path 'a.txt') -Value 'a'
      Set-Content -LiteralPath (Join-Path (Join-Path $Path 'sub') 'b.txt') -Value 'b'
      $Path
    }
    # Every file under a folder with its content, in one text.
    function Get-Contents([string]$Path) {
      @(Get-ChildItem -LiteralPath $Path -Recurse -Force -File | Sort-Object FullName | ForEach-Object { '{0}={1}' -f $_.FullName.Substring($Path.Length), (Get-Content -Raw -LiteralPath $_.FullName).Trim() }) -join ';'
    }
    function Get-Failure([scriptblock]$Script) { try { & $Script; $null } catch { $_.Exception.Message } }
  }

  It 'refuses a folder that is not inside the folder to hold from' {
    { Invoke-RemoveTree (Join-Path $TestDrive 'a') (Join-Path $TestDrive 'b') $null } | Should -Throw -ExpectedMessage ('{0} is not inside {1}.' -f (Join-Path $TestDrive 'a'), (Join-Path $TestDrive 'b'))
  }

  # Each name below the folder to hold from is opened inside the folder above it; an empty name would open that one.
  It 'refuses a path with an empty name, . or .. below the folder to hold from: <Below>' -ForEach @(@{ Below = 'a\\b' }, @{ Below = 'a\.\b' }, @{ Below = 'a\..\b' }) {
    $from = 'C:\Users\bot'
    { Invoke-RemoveTree ('{0}\{1}' -f $from, $Below) $from $null } | Should -Throw -ExpectedMessage ('{0}\{1} is not inside {0}.' -f $from, $Below)
  }

  # The attributes belong to the file, not to one of its names: clearing read-only on a second name would change the
  # file outside the tree.
  It 'on Windows: leaves a read-only file that has another name outside the tree, and changes nothing on it' -Skip:($env:OS -ne 'Windows_NT') {
    $base = New-TestBase 'hardlink'
    $victim = New-Victim (Join-Path $base 'victim')
    $outside = Join-Path $victim 'a.txt'
    (Get-Item -LiteralPath $outside).Attributes = 'ReadOnly'
    $root = New-Folder (Join-Path $base 'root')
    $link = Join-Path $root 'second-name.txt'
    & $script:Cmd /d /c ('mklink /H "{0}" "{1}"' -f $link, $outside) | Out-Null
    # Making the second name sets Archive.
    $attributes = (Get-Item -LiteralPath $outside).Attributes
    [bool]($attributes -band [IO.FileAttributes]::ReadOnly) | Should -BeTrue
    Set-Content -LiteralPath (Join-Path $root 'other.txt') -Value 'x'
    $failure = Get-Failure { Invoke-RemoveTree $root $root $null }
    $failure | Should -BeExactly ('Could not remove {0} (it is read-only and has another name (a hard link), so its attributes were not changed). Close what is using it and run this again.' -f $link)
    (Get-Item -LiteralPath $outside).Attributes | Should -Be $attributes
    Join-Path $root 'other.txt' | Should -Not -Exist
    (Get-Item -LiteralPath $outside).Attributes = 'Normal'
  }

  It 'on Windows: an entry that goes away between the listing and its opening is not counted as left' -Skip:($env:OS -ne 'Windows_NT') {
    $root = New-TestBase 'gone'
    Set-Content -LiteralPath (Join-Path $root 'goes.txt') -Value 'x'
    Set-Content -LiteralPath (Join-Path $root 'stays.txt') -Value 'x'
    $hook = { param($entry) if ((Split-Path -Leaf $entry) -eq 'goes.txt') { [IO.File]::Delete($entry) } }
    Invoke-RemoveTree $root $root $hook
    $root | Should -Not -Exist
  }

  It 'on Windows: removes a junction, a folder symbolic link and a file symbolic link in the tree as links, and what they point at keeps every file' -Skip:($env:OS -ne 'Windows_NT') {
    $base = New-TestBase 'links'
    $victim = New-Victim (Join-Path $base 'victim')
    $root = New-Folder (Join-Path $base 'root')
    New-Folder (Join-Path $root 'sub\deeper') | Out-Null
    Set-Content -LiteralPath (Join-Path $root 'sub\deeper\trace.zip') -Value 'x'
    $links = @((Join-Path $root 'sub\junction'), (Join-Path $root 'folder-link'), (Join-Path $root 'file-link'))
    & $script:Cmd /d /c ('mklink /J "{0}" "{1}"' -f $links[0], $victim) | Out-Null
    & $script:Cmd /d /c ('mklink /D "{0}" "{1}"' -f $links[1], $victim) | Out-Null
    & $script:Cmd /d /c ('mklink "{0}" "{1}"' -f $links[2], (Join-Path $victim 'a.txt')) | Out-Null
    foreach ($link in $links) { [bool]((Get-Item -LiteralPath $link -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) | Should -BeTrue }
    $before = Get-Contents $victim
    $before | Should -BeExactly '\a.txt=a;\sub\b.txt=b'
    Invoke-RemoveTree $root $root $null
    $root | Should -Not -Exist
    Get-Contents $victim | Should -BeExactly $before
  }

  It 'on Windows: a folder and a file swapped for links between the listing and their opening are removed as links; what the links point at keeps every file' -Skip:($env:OS -ne 'Windows_NT') {
    $base = New-TestBase 'swap'
    $victim = New-Victim (Join-Path $base 'victim')
    $root = New-Folder (Join-Path $base 'root')
    New-Folder (Join-Path $root 'swap') | Out-Null
    Set-Content -LiteralPath (Join-Path $root 'swap\inside.txt') -Value 'x'
    Set-Content -LiteralPath (Join-Path $root 'swap-file.txt') -Value 'x'
    $before = Get-Contents $victim
    $cmd = $script:Cmd
    $swapped = @{}
    # Runs between the listing of a folder and the opening of each entry: another process (cmd) deletes the entry and
    # puts a link to the victim in its place. (What cmd writes to its error stream must not end the hook.)
    $hook = {
      param($entry)
      $ErrorActionPreference = 'Continue'
      $name = Split-Path -Leaf $entry
      if ($name -eq 'swap') {
        & $cmd /d /c ('rd /s /q "{0}" && mklink /J "{0}" "{1}"' -f $entry, $victim) 2>&1 | Out-Null
        $swapped[$name] = $LASTEXITCODE
      } elseif ($name -eq 'swap-file.txt') {
        & $cmd /d /c ('del /f /q "{0}" && mklink "{0}" "{1}"' -f $entry, (Join-Path $victim 'a.txt')) 2>&1 | Out-Null
        $swapped[$name] = $LASTEXITCODE
      }
    }.GetNewClosure()
    Invoke-RemoveTree $root $root $hook
    $swapped['swap'] | Should -Be 0
    $swapped['swap-file.txt'] | Should -Be 0
    $root | Should -Not -Exist
    Get-Contents $victim | Should -BeExactly $before
  }

  It 'on Windows: while the tree is removed another process can rename neither the folder removed nor a folder held above it, and afterwards it can' -Skip:($env:OS -ne 'Windows_NT') {
    $base = New-TestBase 'held'
    $top = New-Folder (Join-Path $base 'top')
    $root = New-Folder (Join-Path $top 'middle\root')
    Set-Content -LiteralPath (Join-Path $root 'file.txt') -Value 'x'
    $cmd = $script:Cmd
    $renames = [ordered]@{}
    $hook = {
      param($entry)
      # What cmd writes to its error stream is what this test reads; it must not end the hook.
      $ErrorActionPreference = 'Continue'
      if ($renames.Count -gt 0) { return }
      foreach ($folder in $root, (Split-Path $root), $top) {
        $said = (& $cmd /d /c ('ren "{0}" renamed' -f $folder) 2>&1 | ForEach-Object { "$_" }) -join ' '
        $renames[$folder] = 'exit {0}: {1}' -f $LASTEXITCODE, $said.Trim()
      }
    }.GetNewClosure()
    Invoke-RemoveTree $root $top $hook
    $renames.Count | Should -Be 3
    foreach ($folder in @($renames.Keys)) { $renames[$folder] | Should -BeExactly 'exit 1: The process cannot access the file because it is being used by another process.' }
    $root | Should -Not -Exist
    & $cmd /d /c ('ren "{0}" renamed' -f (Split-Path $root)) | Out-Null
    $LASTEXITCODE | Should -Be 0
    & $cmd /d /c ('ren "{0}" renamed' -f $top) | Out-Null
    $LASTEXITCODE | Should -Be 0
  }

  It 'on Windows: stops with the text when another process holds <What> with delete access, and removes nothing through it' -Skip:($env:OS -ne 'Windows_NT') -ForEach @(
    @{ What = 'a folder in the tree'; Inside = $true }
    @{ What = 'a folder held above the one removed'; Inside = $false }
  ) {
    $base = New-TestBase 'busy'
    $top = New-Folder (Join-Path $base 'top')
    $root = New-Folder (Join-Path $top 'way\root')
    New-Folder (Join-Path $root 'busy') | Out-Null
    Set-Content -LiteralPath (Join-Path $root 'busy\inside.txt') -Value 'x'
    Set-Content -LiteralPath (Join-Path $root 'other.txt') -Value 'x'
    if ($Inside) { $held = Join-Path $root 'busy' } else { $held = Split-Path $root }
    # Another Windows PowerShell opens the folder with delete access and every kind of sharing, as a process that
    # means to rename it would, and holds it until told to stop.
    $holder = Join-Path $base 'hold.ps1'
    Set-Content -LiteralPath $holder -Value @'
param([string]$Folder, [string]$Signal)
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles; public static class RpaTestHold { [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template); }'
$handle = [RpaTestHold]::CreateFile('\\?\' + $Folder, 0x10001, 7, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
if ($handle.IsInvalid) { exit 2 }
Set-Content -LiteralPath "$Signal.ready" -Value 'x'
while (-not (Test-Path -LiteralPath "$Signal.stop")) { Start-Sleep -Milliseconds 100 }
$handle.Dispose()
'@
    $signal = Join-Path $base 'signal'
    $powershell = Join-Path $PSHOME 'powershell.exe'
    $process = Start-Process -FilePath $powershell -WindowStyle Hidden -PassThru -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" "{1}" "{2}"' -f $holder, $held, $signal)
    try {
      for ($i = 0; $i -lt 300 -and -not (Test-Path -LiteralPath "$signal.ready") -and -not $process.HasExited; $i++) { Start-Sleep -Milliseconds 100 }
      "$signal.ready" | Should -Exist
      $failure = Get-Failure { Invoke-RemoveTree $root $top $null }
    } finally {
      Set-Content -LiteralPath "$signal.stop" -Value 'x'
      if (-not $process.WaitForExit(30000)) { Stop-Process -Id $process.Id -Force }
    }
    $busy = 'The process cannot access the file because it is being used by another process'
    if ($Inside) {
      $failure | Should -BeExactly ('Could not remove {0} ({1}). Close what is using it and run this again.' -f $held, $busy)
      Join-Path $root 'busy\inside.txt' | Should -Exist
      # The rest of the tree went in the same pass.
      Join-Path $root 'other.txt' | Should -Not -Exist
    } else {
      $failure | Should -BeExactly ('Could not remove {0}: {1} could not be opened ({2}). Close what is using it and run this again.' -f $root, $held, $busy)
      # Nothing was deleted.
      Join-Path $root 'busy\inside.txt' | Should -Exist
      Join-Path $root 'other.txt' | Should -Exist
    }
  }

  It 'on Windows: removes <What>' -Skip:($env:OS -ne 'Windows_NT') -ForEach @(
    @{ What = 'a read-only file'; Make = { param($root) $file = Join-Path $root 'read-only.txt'; Set-Content -LiteralPath $file -Value 'x'; (Get-Item -LiteralPath $file).Attributes = 'ReadOnly' } }
    @{ What = 'a hidden file'; Make = { param($root) $file = Join-Path $root 'hidden.txt'; Set-Content -LiteralPath $file -Value 'x'; (Get-Item -LiteralPath $file).Attributes = 'Hidden' } }
    @{ What = 'a read-only folder with a file in it'; Make = { param($root) $folder = New-Item -ItemType Directory -Path (Join-Path $root 'folder'); Set-Content -LiteralPath (Join-Path $folder.FullName 'file.txt') -Value 'x'; $folder.Attributes = $folder.Attributes -bor [IO.FileAttributes]::ReadOnly } }
    @{ What = 'a hidden folder with a read-only file in it'; Make = { param($root) $folder = New-Item -ItemType Directory -Path (Join-Path $root 'hidden'); $file = Join-Path $folder.FullName 'file.txt'; Set-Content -LiteralPath $file -Value 'x'; (Get-Item -LiteralPath $file).Attributes = 'ReadOnly, Hidden'; $folder.Attributes = $folder.Attributes -bor [IO.FileAttributes]::Hidden } }
    @{ What = 'a path longer than 260 characters'; Make = { param($root) $long = $root; while ($long.Length -le 300) { $long = Join-Path $long ('x' * 40) }; [void][IO.Directory]::CreateDirectory('\\?\' + $long); [IO.File]::WriteAllText('\\?\' + (Join-Path $long 'deep.txt'), 'x') } }
    @{ What = 'an empty tree'; Make = { param($root) } }
  ) {
    $root = New-TestBase 'kinds'
    & $Make $root
    Invoke-RemoveTree $root $root $null
    [IO.Directory]::Exists('\\?\' + $root) | Should -BeFalse
  }

  It 'on Windows: leaves a folder more than 128 folders below the one removed, names it, and removes the rest' -Skip:($env:OS -ne 'Windows_NT') {
    $root = New-TestBase 'deep'
    $deep = $root
    for ($i = 1; $i -le 129; $i++) { $deep = Join-Path $deep 'd' }
    New-Folder $deep | Out-Null
    Set-Content -LiteralPath (Join-Path $root 'other.txt') -Value 'x'
    try {
      $failure = Get-Failure { Invoke-RemoveTree $root $root $null }
      $failure | Should -BeExactly ('Could not remove {0} (it is more than 128 folders below {1}). Close what is using it and run this again.' -f $deep, $root)
      [IO.Directory]::Exists('\\?\' + $deep) | Should -BeTrue
      Join-Path $root 'other.txt' | Should -Not -Exist
    } finally { & $script:Cmd /d /c ('rd /s /q "\\?\{0}"' -f $root) | Out-Null }
  }
}

Describe 'What the uninstaller reports' {
  BeforeAll {
    function New-UninstallResult([hashtable]$Change = @{}) {
      $result = @{
        User = 'rpa-runner'; UserKept = $true; AutoSignIn = $true; SignInKept = $false; SignInFailed = $false; HadChanges = $true; NotRestored = @()
        LeftoversFile = $null; LeftoversProblem = $null; DataRemoved = $false; DataKept = $true; BrowserTemp = @()
        Layout = @{ InstallDir = 'C:\Program Files\RPA Runner'; DataDir = $script:DataDir; LeftoversFile = 'C:\Program Files\RPA Runner\uninstall-leftovers.json' }
      }
      foreach ($key in $Change.Keys) { $result[$key] = $Change[$key] }
      $result
    }
    function Get-Summary([hashtable]$Result) { @(InModuleScope RpaInstall -Parameters @{ Result = $Result } { Get-RpaUninstallSummary $Result }) }
  }

  It 'says that the settings are back when all of them were put back' {
    $lines = Get-Summary (New-UninstallResult)
    $lines[0] | Should -BeExactly 'RPA is removed.'
    $lines | Should -Contain '  Automatic sign-in of rpa-runner is off and the stored password is removed.'
    $lines | Should -Contain '  The settings -AutoSignIn changed are back to what they were before.'
  }

  # Automatic sign-in names another user by now: the sign-in values and the stored password were not touched.
  It 'says only what was put back when it left automatic sign-in as it is' {
    $lines = Get-Summary (New-UninstallResult @{ SignInKept = $true })
    $lines | Should -Contain '  Automatic sign-in now names another user, so it and the stored password were left as they are.'
    $lines | Should -Contain '  The other settings -AutoSignIn changed are back to what they were before.'
    $lines | Should -Not -Contain '  The settings -AutoSignIn changed are back to what they were before.'
    ($lines -join "`n") | Should -Not -Match 'is off and the stored password is removed'
  }

  It 'does not say that automatic sign-in is off when one of its settings could not be put back' {
    $failed = 'the password stored for automatic sign-in (it is still stored): Access is denied.'
    $lines = Get-Summary (New-UninstallResult @{ SignInFailed = $true; NotRestored = @($failed); LeftoversFile = 'C:\Program Files\RPA Runner\uninstall-leftovers.json' })
    ($lines -join "`n") | Should -Not -Match 'is off and the stored password is removed'
    ($lines -join "`n") | Should -Not -Match 'are back to what they were before'
    $lines | Should -Contain '  Automatic sign-in of rpa-runner could not be turned off completely: see the list below.'
    $lines | Should -Contain "    $failed"
  }

  It 'lists what could not be put back and says where the list is kept, whether or not the data directory was removed' {
    $failed = 'registry HKLM\SOFTWARE\Example A (it was REG_SZ ""): Access is denied.'
    foreach ($removed in $false, $true) {
      $lines = Get-Summary (New-UninstallResult @{ NotRestored = @($failed); LeftoversFile = 'C:\Program Files\RPA Runner\uninstall-leftovers.json'; DataRemoved = $removed; DataKept = (-not $removed) })
      $lines | Should -Contain '  Of the settings -AutoSignIn changed, these could not be put back:'
      $lines | Should -Contain "    $failed"
      $lines | Should -Contain '  This list, with what each setting was before, is kept in C:\Program Files\RPA Runner\uninstall-leftovers.json,'
      ($lines -join "`n") | Should -Not -Match 'not kept'
    }
  }

  It 'says so when the list could not be kept' {
    $lines = Get-Summary (New-UninstallResult @{ NotRestored = @('x: y'); LeftoversProblem = 'the reason' })
    $lines | Should -Contain '  This list could not be kept in C:\Program Files\RPA Runner\uninstall-leftovers.json: the reason'
  }

  It 'says what a later install does with a data directory that is kept, and names what was removed' {
    $lines = Get-Summary (New-UninstallResult @{ AutoSignIn = $false; HadChanges = $false })
    $lines | Should -Contain '  Kept:      C:\ProgramData\RPA Runner (remove it with -RemoveData)'
    ($lines -join ' ') | Should -Match 'A later install for rpa-runner takes it over when everything in it belongs to Administrators,\s+SYSTEM or rpa-runner'
    $lines | Should -Contain '  Kept:      the Windows user rpa-runner'
    $lines = Get-Summary (New-UninstallResult @{ AutoSignIn = $false; HadChanges = $false; DataRemoved = $true; DataKept = $false })
    $lines | Should -Contain '  Removed:   C:\ProgramData\RPA Runner'
    ($lines -join "`n") | Should -Not -Match 'A later install'
  }

  It 'names the temp folder of the browser that it removed from the profile of the bot user' {
    $temp = @{ Path = 'C:\Users\rpa-runner\AppData\Local\RPA Runner'; Name = 'rpa-runner'; Removed = $true; Why = '' }
    $lines = Get-Summary (New-UninstallResult @{ AutoSignIn = $false; HadChanges = $false; BrowserTemp = @($temp) })
    $lines | Should -Contain "  Removed:   C:\Users\rpa-runner\AppData\Local\RPA Runner (the browser's temp folder of rpa-runner)"
    ($lines -join "`n") | Should -Not -Match 'typed into pages'
  }

  It 'says why it left that folder, what it can hold and what to do' {
    $why = 'rpa-runner is signed in. Sign rpa-runner out, then run Uninstall-Rpa.ps1 -RemoveData from the unpacked package, which removes it, or remove the folder.'
    $temp = @{ Path = 'C:\Users\rpa-runner\AppData\Local\RPA Runner'; Name = 'rpa-runner'; Removed = $false; Why = $why }
    $lines = Get-Summary (New-UninstallResult @{ AutoSignIn = $false; HadChanges = $false; BrowserTemp = @($temp) })
    $lines | Should -Contain "  Kept:      C:\Users\rpa-runner\AppData\Local\RPA Runner (the browser's temp folder of rpa-runner; it can hold"
    $lines | Should -Contain '             what was typed into pages).'
    $lines | Should -Contain "             $why"
  }

  It 'does not say that it kept a Windows user that is no longer there' {
    $lines = Get-Summary (New-UninstallResult @{ AutoSignIn = $false; HadChanges = $false; UserKept = $false })
    ($lines -join "`n") | Should -Not -Match 'the Windows user'
  }

  It 'after a machine that dialed out to RPA Control, says that RPA Control lists it until it is revoked there' {
    $lines = Get-Summary (New-UninstallResult @{ AutoSignIn = $false; Enrolled = $true })
    $lines | Should -Contain '  RPA Control: this machine no longer connects. RPA Control lists it until an administrator removes it there:'
    $lines | Should -Contain '             control revoke <machine name> for a machine that is gone for good,'
    $lines | Should -Contain '             control release <machine name> to install it again under the same name.'
    $lines | Should -Contain '             Its machine key stays in the Windows key store, unused.'
    (Get-Summary (New-UninstallResult)) -join "`n" | Should -Not -Match 'RPA Control'
  }
}

Describe 'What the uninstaller could not put back' {
  BeforeAll {
    function New-TestFailure([string]$Name, $Value) {
      $change = New-Object psobject -Property ([ordered]@{ kind = 'registry'; key = 'HKLM\SOFTWARE\Example'; name = $Name; existed = $true; type = 'REG_SZ'; value = $Value })
      @{ Change = $change; Text = "registry HKLM\SOFTWARE\Example $Name (it was REG_SZ `"$Value`"): Access is denied." }
    }
  }

  It 'lists each setting with what it was before, why it was not put back, for which user and when' {
    $failed = @((New-TestFailure 'A' ''), @{ Change = $null; Text = 'The registry of the user could not be closed.' })
    $list = InModuleScope RpaInstall -Parameters @{ Failed = $failed } { Add-RpaLeftovers $null $Failed 'rpa-runner' '2026-11-09 10:00:00 UTC' }
    $read = ConvertTo-Json -InputObject $list -Depth 6 | ConvertFrom-Json
    $read.note | Should -Not -BeNullOrEmpty
    @($read.notPutBack).Count | Should -Be 2
    $first = $read.notPutBack[0]
    $first.kind | Should -BeExactly 'registry'
    $first.key | Should -BeExactly 'HKLM\SOFTWARE\Example'
    $first.name | Should -BeExactly 'A'
    $first.existed | Should -BeTrue
    $first.type | Should -BeExactly 'REG_SZ'
    $first.value | Should -BeExactly ''
    $first.reason | Should -BeExactly 'registry HKLM\SOFTWARE\Example A (it was REG_SZ ""): Access is denied.'
    $first.user | Should -BeExactly 'rpa-runner'
    $first.at | Should -BeExactly '2026-11-09 10:00:00 UTC'
    $read.notPutBack[1].kind | Should -BeExactly 'other'
    $read.notPutBack[1].reason | Should -BeExactly 'The registry of the user could not be closed.'
  }

  It 'keeps what an earlier uninstall listed, and the first record of a setting that is listed again' {
    $earlier = InModuleScope RpaInstall -Parameters @{ Failed = @(New-TestFailure 'A' 'the first value') } { Add-RpaLeftovers $null $Failed 'rpa-runner' '2026-11-09 10:00:00 UTC' }
    $earlier = ConvertTo-Json -InputObject $earlier -Depth 6 | ConvertFrom-Json
    $failed = @((New-TestFailure 'A' 'a later value'), (New-TestFailure 'B' 'b'))
    $list = InModuleScope RpaInstall -Parameters @{ Earlier = $earlier; Failed = $failed } { Add-RpaLeftovers $Earlier $Failed 'bot2' '2026-11-10 10:00:00 UTC' }
    $read = ConvertTo-Json -InputObject $list -Depth 6 | ConvertFrom-Json
    @($read.notPutBack | ForEach-Object { $_.name }) | Should -BeExactly @('A', 'B')
    $read.notPutBack[0].value | Should -BeExactly 'the first value'
    $read.notPutBack[0].at | Should -BeExactly '2026-11-09 10:00:00 UTC'
    $read.notPutBack[1].user | Should -BeExactly 'bot2'
  }

  It 'names a setting with what it was before: <Text>' -ForEach @(
    @{ Change = @{ kind = 'registry'; key = 'HKLM\S'; name = 'N'; existed = $true; type = 'REG_SZ'; value = '' }; Text = 'registry HKLM\S N (it was REG_SZ "")' }
    @{ Change = @{ kind = 'registry'; key = 'HKLM\S'; name = 'N'; existed = $true; type = 'REG_DWORD'; value = '1' }; Text = 'registry HKLM\S N (it was REG_DWORD "1")' }
    @{ Change = @{ kind = 'registry'; key = 'HKLM\S'; name = 'N'; existed = $false }; Text = 'registry HKLM\S N (it did not exist)' }
    @{ Change = @{ kind = 'key'; key = 'HKLM\S\K'; name = '' }; Text = 'registry key HKLM\S\K (it did not exist)' }
    @{ Change = @{ kind = 'task'; key = '\Microsoft\Windows\Server Manager\'; name = 'ServerManager' }; Text = 'scheduled task \Microsoft\Windows\Server Manager\ServerManager (it was enabled)' }
    @{ Change = @{ kind = 'power'; key = 'SUB_VIDEO'; name = 'VIDEOIDLE'; value = '600' }; Text = 'power timeout SUB_VIDEO VIDEOIDLE (it was 600 seconds)' }
    @{ Change = @{ kind = 'secret'; key = 'DefaultPassword'; name = '' }; Text = 'the password stored for automatic sign-in (it is still stored)' }
    @{ Change = @{ kind = 'secret'; key = 'L$RpaRunnerBotPassword'; name = '' }; Text = "the bot user's password stored for the RPA Supervisor (it is still stored)" }
    @{ Change = @{ kind = 'group'; key = 'S-1-5-32-555'; name = 'S-1-5-21-1-2-3-1001'; value = 'rpa-runner' }; Text = 'the membership of rpa-runner in Remote Desktop Users (it was not a member)' }
    @{ Change = @{ kind = 'service'; key = 'RPA Supervisor'; name = '' }; Text = 'the service RPA Supervisor (it was not there)' }
    @{ Change = @{ kind = 'firewall'; key = 'RPA-Runner-In'; name = '' }; Text = 'firewall rule RPA-Runner-In (it was for the runner)' }
    @{ Change = @{ kind = 'firewall'; key = 'RPA-Browser-In'; name = '' }; Text = 'firewall rule RPA-Browser-In (it was for the browser)' }
  ) {
    $record = New-Object psobject -Property $Change
    InModuleScope RpaInstall -Parameters @{ Record = $record } { Get-RpaChangeText $Record } | Should -BeExactly $Text
  }

  It 'writes the list where only administrators can read or change it, and adds to one that is there' -Skip:($env:OS -ne 'Windows_NT') {
    $dir = Join-Path $TestDrive 'RPA Runner'
    New-Item -ItemType Directory -Path $dir | Out-Null
    $layout = @{ InstallDir = $dir; LeftoversFile = (Join-Path $dir 'uninstall-leftovers.json') }
    $file = InModuleScope RpaInstall -Parameters @{ Layout = $layout; Failed = @(New-TestFailure 'A' '') } { Save-RpaLeftovers $Layout $Failed 'rpa-runner' }
    $file | Should -BeExactly $layout.LeftoversFile
    $acl = Get-Acl -LiteralPath $file
    $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value | Should -BeExactly 'S-1-5-32-544'
    $acl.AreAccessRulesProtected | Should -BeTrue
    @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object) | Should -BeExactly @('S-1-5-18', 'S-1-5-32-544')

    $null = InModuleScope RpaInstall -Parameters @{ Layout = $layout; Failed = @(New-TestFailure 'B' 'b') } { Save-RpaLeftovers $Layout $Failed 'rpa-runner' }
    $read = InModuleScope RpaInstall -Parameters @{ File = $file } { Read-RpaLeftovers $File }
    $read.State | Should -BeExactly 'trusted'
    @($read.List.notPutBack | ForEach-Object { $_.name }) | Should -BeExactly @('A', 'B')
    $read.List.notPutBack[0].value | Should -BeExactly ''
  }

  It 'does not use <Why> in the place of the list, and says so' -Skip:($env:OS -ne 'Windows_NT') -ForEach @(
    @{ Why = 'a folder'; Make = { param($file) New-Item -ItemType Directory -Path $file | Out-Null } }
    @{ Why = 'a file with a second name'; Make = { param($file) Set-Content -LiteralPath "$file.other" -Value '{}'; & (Join-Path ([Environment]::SystemDirectory) 'cmd.exe') /d /c ('mklink /H "{0}" "{1}"' -f $file, "$file.other") | Out-Null } }
    @{ Why = 'a file of another owner'; Make = { param($file) Set-Content -LiteralPath $file -Value '{}'; & (Join-Path ([Environment]::SystemDirectory) 'icacls.exe') $file /setowner '*S-1-5-32-545' | Out-Null } }
    @{ Why = 'a file that is not a list'; Make = { param($file) Set-Content -LiteralPath $file -Value 'not json {' } }
  ) {
    $dir = Join-Path $TestDrive ('slot-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $dir | Out-Null
    $layout = @{ InstallDir = $dir; LeftoversFile = (Join-Path $dir 'uninstall-leftovers.json') }
    & $Make $layout.LeftoversFile
    (InModuleScope RpaInstall -Parameters @{ File = $layout.LeftoversFile } { Read-RpaLeftovers $File }).State | Should -BeExactly 'untrusted'
    { InModuleScope RpaInstall -Parameters @{ Layout = $layout; Failed = @(New-TestFailure 'A' '') } { Save-RpaLeftovers $Layout $Failed 'rpa-runner' } } |
      Should -Throw -ExpectedMessage '*uninstall-leftovers.json is there already and is not a list that Administrators or SYSTEM own; it was left as it is*'
  }

  It 'removes the program files and leaves <What> in the install directory' -Skip:($env:OS -ne 'Windows_NT') -ForEach @(
    @{ What = 'the list alone'; Make = { param($file) Set-Content -LiteralPath $file -Value '{ "notPutBack": [] }' }; Left = @('uninstall-leftovers.json') }
    @{ What = 'a folder that stands in the place of the list'; Make = { param($file) New-Item -ItemType Directory -Path $file | Out-Null }; Left = @('uninstall-leftovers.json') }
    @{ What = 'nothing, and no directory, when there is no list'; Make = { param($file) }; Left = @() }
  ) {
    $dir = Join-Path $TestDrive ('programs-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $dir, (Join-Path $dir 'runner') | Out-Null
    Set-Content -LiteralPath (Join-Path $dir 'install.json') -Value '{}'
    Set-Content -LiteralPath (Join-Path (Join-Path $dir 'runner') 'RpaRunner.exe') -Value 'x'
    $layout = @{ InstallDir = $dir; LeftoversFile = (Join-Path $dir 'uninstall-leftovers.json') }
    & $Make $layout.LeftoversFile
    InModuleScope RpaInstall -Parameters @{ Layout = $layout } { Remove-RpaProgramFiles $Layout }
    if ($Left.Count -eq 0) { $dir | Should -Not -Exist }
    else { @(Get-ChildItem -LiteralPath $dir -Force | ForEach-Object { $_.Name }) | Should -BeExactly $Left }
  }

  # A record of a user's own registry, when that user's profile is gone: there is nothing to put it back into.
  It 'skips a setting in the registry of a user whose profile is no longer on the machine, with a line that says so' {
    Mock -ModuleName RpaInstall Test-RpaUserRegistry { $false }
    Mock -ModuleName RpaInstall Restore-RpaSignInChange { }
    $gone = New-Object psobject -Property ([ordered]@{ kind = 'registry'; key = 'HKU\S-1-5-21-1-2-3-1001\Control Panel\Desktop'; name = 'ScreenSaveActive'; existed = $true; type = 'REG_SZ'; value = '1' })
    $machine = New-Object psobject -Property ([ordered]@{ kind = 'registry'; key = 'HKLM\SOFTWARE\Example'; name = 'A'; existed = $false })
    $output = @(InModuleScope RpaInstall -Parameters @{ Changes = @($machine, $gone) } { Restore-RpaSignInChanges $Changes $false } 6>&1)
    @($output | Where-Object { $_ -is [hashtable] }).Count | Should -Be 0
    ($output | ForEach-Object { "$_" }) | Should -BeExactly @('    skipped: registry HKU\S-1-5-21-1-2-3-1001\Control Panel\Desktop ScreenSaveActive (it was REG_SZ "1"): the profile of that user is no longer on this machine')
    Should -Invoke -ModuleName RpaInstall Restore-RpaSignInChange -Times 1 -Exactly
  }

  It 'prints each setting it could not put back when that happens' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChange { throw 'Access is denied.' }
    $machine = New-Object psobject -Property ([ordered]@{ kind = 'registry'; key = 'HKLM\SOFTWARE\Example'; name = 'A'; existed = $false })
    $output = @(InModuleScope RpaInstall -Parameters @{ Changes = @($machine) } { Restore-RpaSignInChanges $Changes $false } 6>&1)
    $failed = @($output | Where-Object { $_ -is [hashtable] })
    $failed.Count | Should -Be 1
    $failed[0].Text | Should -BeExactly 'registry HKLM\SOFTWARE\Example A (it did not exist): Access is denied.'
    (@($output | Where-Object { $_ -isnot [hashtable] }) | ForEach-Object { "$_" }) | Should -BeExactly @('    could not put back: registry HKLM\SOFTWARE\Example A (it did not exist): Access is denied.')
  }
}

Describe 'A list an earlier uninstall left' {
  BeforeAll {
    $script:LeftoversFile = 'C:\Program Files\RPA Runner\uninstall-leftovers.json'
    $script:Leftovers = @'
{ "note": "x", "notPutBack": [
  { "kind": "registry", "key": "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Personalization", "name": "NoLockScreen", "existed": false, "reason": "r", "user": "rpa-runner", "at": "2026-11-09 10:00:00 UTC" },
  { "kind": "other", "reason": "The registry of the user could not be closed.", "user": "rpa-runner", "at": "2026-11-09 10:00:00 UTC" },
  { "kind": "registry", "key": "HKLM\\SOFTWARE\\Example", "name": "A", "existed": true, "type": "REG_SZ", "value": "", "reason": "r", "user": "rpa-runner", "at": "2026-11-09 10:00:00 UTC" }
] }
'@ | ConvertFrom-Json
    function New-TestRecord2($Previous, $Leftovers) {
      $parameters = New-TestParameters
      InModuleScope RpaInstall -Parameters @{ Previous = $Previous; Leftovers = $Leftovers; Parameters = $parameters } {
        New-RpaInstallRecord -Version '0.2.0' -Account (Get-RpaAccount -User 'rpa-runner' -ComputerName 'BOT-PC') -Parameters $Parameters -Plan @{ Steps = @(); AllowFrom = @('10.0.0.5'); PublicNetwork = $true } -Previous $Previous -Leftovers $Leftovers
      }
    }
  }

  # Otherwise the install would record the changed setting as what was there before, and no uninstall would put it back.
  It 'gives install.json its first records: what each setting was before the earlier install' {
    $record = New-TestRecord2 $null $script:Leftovers
    @($record.signInChanges).Count | Should -Be 2
    $first = $record.signInChanges[0]
    $first.name | Should -BeExactly 'NoLockScreen'
    $first.existed | Should -BeFalse
    @($first.PSObject.Properties.Name) | Should -BeExactly @('kind', 'key', 'name', 'existed')
    $record.signInChanges[1].value | Should -BeExactly ''
    $record.autoSignIn | Should -BeFalse
  }

  It 'adds nothing for a setting install.json records already' {
    $previous = '{ "user": "rpa-runner", "autoSignIn": false, "allowFrom": "any", "signInChanges": [ { "kind": "registry", "key": "HKLM\\SOFTWARE\\Example", "name": "A", "existed": true, "type": "REG_SZ", "value": "older" } ] }' | ConvertFrom-Json
    $record = New-TestRecord2 $previous $script:Leftovers
    @($record.signInChanges | ForEach-Object { $_.name }) | Should -BeExactly @('A', 'NoLockScreen')
    $record.signInChanges[0].value | Should -BeExactly 'older'
  }

  It 'without a list, records what install.json had' {
    @((New-TestRecord2 $null $null).signInChanges).Count | Should -Be 0
  }

  It 'warns when the list cannot be trusted, and says what that means' {
    $facts = New-TestFacts @{ Leftovers = @{ File = $script:LeftoversFile; State = 'untrusted' } }
    $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts $facts
    $plan.Refusals.Count | Should -Be 0
    $plan.Warnings | Should -BeExactly @('C:\Program Files\RPA Runner\uninstall-leftovers.json is not a list that Administrators or SYSTEM own, so the installer does not read it. An earlier uninstall keeps there what it could not put back; without it, a setting that is still changed is recorded as it is now, and a later uninstall leaves it that way. Check the file and remove it.')
    foreach ($state in 'missing', 'trusted') {
      $facts = New-TestFacts @{ Leftovers = @{ File = $script:LeftoversFile; State = $state } }
      (Get-RpaInstallPlan -Parameters (New-TestParameters @{ UserPassword = New-TestPassword }) -Facts $facts).Warnings.Count | Should -Be 0
    }
  }
}

Describe 'install.json' {
  BeforeAll {
    function New-TestRecord([hashtable]$Plan, $Previous, [hashtable]$Change = @{}) {
      $parameters = New-TestParameters $Change
      InModuleScope RpaInstall -Parameters @{ Plan = $Plan; Previous = $Previous; Parameters = $parameters } {
        New-RpaInstallRecord -Version '0.2.0' -Account (Get-RpaAccount -User $Parameters.User -ComputerName 'BOT-PC') -Parameters $Parameters -Plan $Plan -Previous $Previous
      }
    }
  }

  It 'holds these fields, in this order' {
    $plan = @{ Steps = @('write install.json'); AllowFrom = @('10.0.0.5', '10.1.0.0/16'); PublicNetwork = $true }
    $record = New-TestRecord $plan $null
    @($record.Keys) | Should -BeExactly @('version', 'user', 'runnerPort', 'browserPort', 'browser', 'autoSignIn', 'allowFrom', 'publicNetwork', 'mode', 'signInChanges')
    $record.mode | Should -BeExactly 'signedIn'
    $record.version | Should -BeExactly '0.2.0'
    $record.user | Should -BeExactly 'rpa-runner'
    $record.runnerPort | Should -Be 8765
    $record.browserPort | Should -Be 3000
    $record.browser | Should -BeTrue
    $record.autoSignIn | Should -BeFalse
    $record.allowFrom | Should -BeExactly @('10.0.0.5', '10.1.0.0/16')
    $record.publicNetwork | Should -BeTrue
    @($record.signInChanges).Count | Should -Be 0
  }

  It 'records any address as the word any, and whether Public networks are included' {
    $record = New-TestRecord @{ Steps = @(); AllowFrom = @('any'); PublicNetwork = $false } $null
    $record.allowFrom | Should -BeExactly 'any'
    $record.allowFrom | Should -BeOfType [string]
    $record.publicNetwork | Should -BeFalse
    (New-TestRecord @{ Steps = @(); AllowFrom = @('any'); PublicNetwork = $true } $null).publicNetwork | Should -BeTrue
  }

  It 'says that automatic sign-in is on when this run turns it on or an earlier run did' {
    (New-TestRecord @{ Steps = @('turn on automatic sign-in'); AllowFrom = @('any'); PublicNetwork = $false } $null).autoSignIn | Should -BeTrue
    $previous = '{ "user": "rpa-runner", "autoSignIn": true, "allowFrom": "any", "publicNetwork": true, "signInChanges": [ { "kind": "secret", "key": "DefaultPassword", "name": "" } ] }' | ConvertFrom-Json
    $record = New-TestRecord @{ Steps = @(); AllowFrom = $null; PublicNetwork = $false } $previous @{ NoFirewall = $true }
    $record.autoSignIn | Should -BeTrue
    @($record.signInChanges).Count | Should -Be 1
    # A run that makes no firewall rule keeps what an earlier run recorded about them.
    $record.allowFrom | Should -BeExactly 'any'
    $record.publicNetwork | Should -BeTrue
  }

  It 'records the word none for an install without firewall rules, and keeps it when an upgrade makes none either' {
    $record = New-TestRecord @{ Steps = @(); AllowFrom = $null; PublicNetwork = $false } $null @{ NoFirewall = $true; NoBrowser = $true }
    $record.allowFrom | Should -BeExactly 'none'
    $record.allowFrom | Should -BeOfType [string]
    $record.publicNetwork | Should -BeFalse
    $record.browser | Should -BeFalse

    $previous = '{ "user": "rpa-runner", "autoSignIn": false, "allowFrom": "none", "publicNetwork": false, "signInChanges": [] }' | ConvertFrom-Json
    (New-TestRecord @{ Steps = @(); AllowFrom = $null; PublicNetwork = $false } $previous @{ AllowFrom = @() }).allowFrom | Should -BeExactly 'none'
    # A record of an earlier version that says nothing, upgraded with -NoFirewall.
    $previous = '{ "user": "rpa-runner", "autoSignIn": false, "allowFrom": null, "signInChanges": [] }' | ConvertFrom-Json
    (New-TestRecord @{ Steps = @(); AllowFrom = $null; PublicNetwork = $false } $previous @{ NoFirewall = $true }).allowFrom | Should -BeExactly 'none'
    # An upgrade that makes rules replaces it.
    $previous = '{ "user": "rpa-runner", "autoSignIn": false, "allowFrom": "none", "publicNetwork": false, "signInChanges": [] }' | ConvertFrom-Json
    (New-TestRecord @{ Steps = @(); AllowFrom = @('10.0.0.5'); PublicNetwork = $true } $previous).allowFrom | Should -BeExactly @('10.0.0.5')
  }

  # The names RPA Supervisor reads (desktop/runner/src/Rpa.Supervisor.Core/InstallFile.cs).
  It 'with -Unattended holds what the RPA Supervisor reads: the mode, the plain user name, the ports behind it, the idle time and where it listens' {
    $plan = @{ Steps = @('write install.json'); AllowFrom = @('10.0.0.5'); PublicNetwork = $true; Unattended = $true; IdleSeconds = 30 }
    $record = New-TestRecord $plan $null @{ Unattended = $true; User = '.\rpa-runner' }
    @($record.Keys) | Should -BeExactly @('version', 'user', 'runnerPort', 'browserPort', 'browser', 'autoSignIn', 'allowFrom', 'publicNetwork', 'mode', 'idleSeconds', 'runnerInnerPort', 'browserInnerPort', 'listenAddresses', 'signInChanges')
    $record.mode | Should -BeExactly 'unattended'
    $record.user | Should -BeExactly 'rpa-runner'
    $record.idleSeconds | Should -Be 30
    $record.runnerInnerPort | Should -Be 18765
    $record.browserInnerPort | Should -Be 13000
    $json = $record | ConvertTo-Json -Depth 5 | ConvertFrom-Json
    @($json.listenAddresses) | Should -BeExactly @('0.0.0.0')
    $json.listenAddresses.GetType().IsArray | Should -BeTrue
  }

  It 'for a machine that dials out to RPA Control holds connection outbound, nothing to let in, and the supervisor on 127.0.0.1 only' {
    $plan = @{ Steps = @('write install.json'); AllowFrom = $null; PublicNetwork = $false; Unattended = $true; IdleSeconds = 15; Outbound = $true; ControlUrl = 'https://rpa.example.com' }
    $record = New-TestRecord $plan $null @{ Unattended = $true; NoBrowser = $true; AllowFrom = @() }
    $record.connection | Should -BeExactly 'outbound'
    $record.allowFrom | Should -BeExactly 'none'
    $json = $record | ConvertTo-Json -Depth 5 | ConvertFrom-Json
    @($json.listenAddresses) | Should -BeExactly @('127.0.0.1')
    # An install that enrolls the machine leaves connection out until its enroll step, which sets it: the RPA
    # Supervisor starts before that step, and must not report the machine as not enrolled meanwhile. It listens on
    # 127.0.0.1 only all the same.
    $plan.Steps = @('write install.json', 'register the supervisor service', 'enroll this machine with RPA Control')
    $record = New-TestRecord $plan $null @{ Unattended = $true; NoBrowser = $true; AllowFrom = @() }
    $record.Contains('connection') | Should -BeFalse
    $record.mode | Should -BeExactly 'unattended'
    @($record.listenAddresses) | Should -BeExactly @('127.0.0.1')
    $record.allowFrom | Should -BeExactly 'none'
    # An upgrade of a machine rpa enroll switched keeps where its supervisor listens and what its record lets in.
    $previous = '{ "user": "rpa-runner", "autoSignIn": false, "allowFrom": ["10.0.0.5"], "publicNetwork": true, "mode": "unattended", "connection": "outbound", "listenAddresses": ["0.0.0.0"], "signInChanges": [] }' | ConvertFrom-Json
    $record = New-TestRecord @{ Steps = @(); AllowFrom = $null; PublicNetwork = $false; Unattended = $true; IdleSeconds = 15; Outbound = $true } $previous @{ Unattended = $true; NoBrowser = $true; AllowFrom = @() }
    $record.connection | Should -BeExactly 'outbound'
    @($record.listenAddresses) | Should -BeExactly @('0.0.0.0')
    @($record.allowFrom) | Should -BeExactly @('10.0.0.5')
  }

  It 'with -Unattended -NoBrowser has no browser port, so that the RPA Supervisor passes on the runner port only' {
    $record = New-TestRecord @{ Steps = @(); AllowFrom = @('10.0.0.5'); PublicNetwork = $true; Unattended = $true; IdleSeconds = 15 } $null @{ Unattended = $true; NoBrowser = $true }
    $record.browserPort | Should -BeNullOrEmpty
    $record.Contains('browserInnerPort') | Should -BeFalse
    $record.runnerInnerPort | Should -Be 18765
  }

  It 'records the address n8n reaches this machine at when there is one, keeps it on an upgrade, and has no field without one' {
    $plan = @{ Steps = @('write install.json'); AllowFrom = @('203.0.113.5'); PublicNetwork = $true; Address = 'rpa.corp.example' }
    $record = New-TestRecord $plan $null
    $record.address | Should -BeExactly 'rpa.corp.example'
    $previous = '{ "user": "rpa-runner", "autoSignIn": false, "allowFrom": ["203.0.113.5"], "publicNetwork": true, "address": "rpa.corp.example", "signInChanges": [] }' | ConvertFrom-Json
    (New-TestRecord @{ Steps = @(); AllowFrom = @('203.0.113.5'); PublicNetwork = $true } $previous).address | Should -BeExactly 'rpa.corp.example'
    (New-TestRecord @{ Steps = @(); AllowFrom = @('203.0.113.5'); PublicNetwork = $true; Address = '198.51.100.7' } $previous).address | Should -BeExactly '198.51.100.7'
    (New-TestRecord @{ Steps = @(); AllowFrom = @('203.0.113.5'); PublicNetwork = $true } $null).Contains('address') | Should -BeFalse
  }

  It 'never holds the password' {
    $password = New-MadeUpPassword
    $plan = @{ Steps = @('write install.json', "store the bot user's password for the supervisor"); AllowFrom = @('10.0.0.5'); PublicNetwork = $true; Unattended = $true; IdleSeconds = 15 }
    $record = New-TestRecord $plan $null @{ Unattended = $true; UserPassword = $password.Secure }
    ($record | ConvertTo-Json -Depth 5).Contains($password.Text) | Should -BeFalse
  }
}

Describe 'Read-RpaReachableAddress' {
  BeforeAll {
    # What the installer asks behind a NAT: Find-NetRoute stands in for the machine's routing table, -Read for Read-Host.
    function Invoke-Question($AllowFrom, [string]$Local, [object[]]$Typed) {
      $global:RpaRouteLocal = $Local
      $global:RpaAsked = @()
      $global:RpaTyped = [Collections.Queue]::new(@($Typed))
      function global:Find-NetRoute {
        [CmdletBinding()] param([string]$RemoteIPAddress)
        [pscustomobject]@{ DestinationPrefix = '0.0.0.0/0'; NextHop = '10.0.0.1' }
        [pscustomobject]@{ IPAddress = $global:RpaRouteLocal }
      }
      try {
        $said = @(InModuleScope RpaInstall -Parameters @{ AllowFrom = $AllowFrom } {
            Read-RpaReachableAddress -AllowFrom $AllowFrom -Read {
              param($Prompt)
              $global:RpaAsked += $Prompt
              $next = $global:RpaTyped.Dequeue()
              if ($next -is [scriptblock]) { & $next } else { $next }
            } 6>&1
          } | ForEach-Object { "$_" })
      } finally { Remove-Item -LiteralPath function:\Find-NetRoute }
      $said
    }
    $script:Question = 'The name or address n8n can reach this machine at (Enter to keep 10.90.0.10)'
    $script:Private = "This machine's address towards n8n is 10.90.0.10, a private one. n8n at 203.0.113.5 is outside this network and cannot use it."
  }
  AfterAll { Remove-Variable -Scope Global -Name RpaRouteLocal, RpaAsked, RpaTyped -ErrorAction SilentlyContinue }

  It 'says why, asks once, and returns the name or address typed' {
    $said = Invoke-Question @('203.0.113.5') '10.90.0.10' @(' rpa.corp.example ')
    $said | Should -BeExactly @($script:Private, 'rpa.corp.example')
    $global:RpaAsked | Should -BeExactly @($script:Question)
  }

  It 'keeps the private address (returns nothing) for Enter, and for a host that cannot ask' {
    Invoke-Question @('203.0.113.5') '10.90.0.10' @('') | Should -BeExactly @($script:Private)
    Invoke-Question @('203.0.113.5') '10.90.0.10' @({ throw 'no console' }) | Should -BeExactly @($script:Private)
  }

  It 'says what is wrong with an answer that cannot go into a line, and asks again' {
    $said = Invoke-Question @('203.0.113.5') '10.90.0.10' @('evil.example/#token=x', '203.0.113.9')
    $said | Should -BeExactly @($script:Private, 'evil.example/#token=x is not a host name, an IPv4 address or an IPv6 address.', '203.0.113.9')
    $global:RpaAsked.Count | Should -Be 2
  }

  It 'asks nothing when <Why>' -ForEach @(
    @{ Why = 'the address towards n8n is not private'; AllowFrom = @('203.0.113.5'); Local = '198.51.100.20' }
    @{ Why = 'n8n is on the private network too'; AllowFrom = @('10.0.0.5'); Local = '10.90.0.10' }
    @{ Why = 'several addresses may connect'; AllowFrom = @('203.0.113.5', '203.0.113.6'); Local = '10.90.0.10' }
    @{ Why = 'a range may connect'; AllowFrom = @('203.0.113.0/24'); Local = '10.90.0.10' }
    @{ Why = 'any address may connect'; AllowFrom = @('any'); Local = '10.90.0.10' }
    @{ Why = 'there are no firewall rules'; AllowFrom = $null; Local = '10.90.0.10' }
  ) {
    Invoke-Question $AllowFrom $Local @('rpa.corp.example') | Should -BeNullOrEmpty
    $global:RpaAsked.Count | Should -Be 0
  }
}

Describe 'A failed install' {
  BeforeAll {
    # The state of a first install with -AutoSignIn that created its user, wrote install.json and then changed two
    # settings: A existed as an empty string, B did not exist.
    function New-FailedRun([string]$InstallFile) {
      InModuleScope RpaInstall -Parameters @{ File = $InstallFile } {
        $changes = @(
          (New-Object psobject -Property ([ordered]@{ kind = 'registry'; key = 'HKLM\SOFTWARE\Example'; name = 'A'; existed = $true; type = 'REG_SZ'; value = '' }))
          (New-Object psobject -Property ([ordered]@{ kind = 'registry'; key = 'HKLM\SOFTWARE\Example'; name = 'B'; existed = $false }))
        )
        $run = @{
          Layout = @{ InstallFile = $File }; Account = @{ Display = 'rpa-runner'; Name = 'rpa-runner' }; Sid = 'S-1-5-21-1-2-3-1001'
          Upgrade = $false; AutoSignInBefore = $false; NewChanges = $changes; CreatedUser = $true; WroteInstallFile = $true
          Install = [ordered]@{ version = '0.0.0'; user = 'rpa-runner'; autoSignIn = $true; signInChanges = $changes }
        }
        Save-RpaInstallFile $run
        $run
      }
    }
  }

  It 'removes the user it created and install.json when everything it changed is put back' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    Mock -ModuleName RpaInstall Stop-RpaRunUser { }
    Mock -ModuleName RpaInstall Remove-RpaUser { }
    Mock -ModuleName RpaInstall Remove-RpaRunUserData { }
    $file = Join-Path $TestDrive 'undone.json'
    $run = New-FailedRun $file
    $result = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    @($result.NotPutBack).Count | Should -Be 0
    $result.UserKept | Should -BeNullOrEmpty
    @($result.Left).Count | Should -Be 0
    # Its sessions end before it is removed, and what the run made for it in the data directory goes with it.
    Should -Invoke -ModuleName RpaInstall Stop-RpaRunUser -Times 1 -Exactly
    Should -Invoke -ModuleName RpaInstall Remove-RpaUser -Times 1 -Exactly
    Should -Invoke -ModuleName RpaInstall Remove-RpaRunUserData -Times 1 -Exactly
    $file | Should -Not -Exist
  }

  It 'names what it could not remove, with how to remove it, for the closing lines' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    Mock -ModuleName RpaInstall Stop-RpaRunUser { }
    Mock -ModuleName RpaInstall Remove-RpaUser { throw 'The user is in use.' }
    Mock -ModuleName RpaInstall Remove-RpaRunUserData { 'C:\ProgramData\RPA Runner, which this run created: Could not remove it. Uninstall-Rpa.ps1 -RemoveData removes it.' }
    $run = New-FailedRun (Join-Path $TestDrive 'left-behind.json')
    $result = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    @($result.NotPutBack).Count | Should -Be 0
    $result.Left | Should -BeExactly @(
      'the user rpa-runner, which this run created (The user is in use). Remove it with Remove-LocalUser -Name rpa-runner.'
      'C:\ProgramData\RPA Runner, which this run created: Could not remove it. Uninstall-Rpa.ps1 -RemoveData removes it.'
    )
  }

  It 'does not sign out or remove a user it did not create, nor anything in the data directory' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    Mock -ModuleName RpaInstall Stop-RpaRunUser { }
    Mock -ModuleName RpaInstall Remove-RpaUser { }
    Mock -ModuleName RpaInstall Remove-RpaRunUserData { }
    Mock -ModuleName RpaInstall Remove-RpaProgramFiles { }
    $run = New-FailedRun (Join-Path $TestDrive 'existing-user.json')
    $run.CreatedUser = $false
    $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    Should -Invoke -ModuleName RpaInstall Stop-RpaRunUser -Times 0 -Exactly
    Should -Invoke -ModuleName RpaInstall Remove-RpaUser -Times 0 -Exactly
    Should -Invoke -ModuleName RpaInstall Remove-RpaRunUserData -Times 0 -Exactly
    Should -Invoke -ModuleName RpaInstall Remove-RpaProgramFiles -Times 0 -Exactly
  }

  # Under the MSI nothing is registered after a failed first install, so nobody has an uninstall to run: the undo
  # leaves nothing the run made. An upgrade keeps its programs, tasks and data.
  Context 'run by the MSI (-FromMsi)' {
    # RPA_TEST_NOT_PUT_BACK: a setting could not be put back. RPA_TEST_IN_USE: the program files cannot be removed.
    BeforeEach {
      $env:RPA_TEST_ORDER = ''
      Mock -ModuleName RpaInstall Restore-RpaSignInChanges { if ($env:RPA_TEST_NOT_PUT_BACK) { @(@{ Text = 'the registry value B'; Change = $null }) } else { @() } }
      Mock -ModuleName RpaInstall Stop-RpaRunUser { }
      Mock -ModuleName RpaInstall Remove-RpaUser { $env:RPA_TEST_ORDER += 'user;' }
      Mock -ModuleName RpaInstall Stop-RpaServices { $env:RPA_TEST_ORDER += 'stop;' }
      Mock -ModuleName RpaInstall Remove-RpaTasks { $env:RPA_TEST_ORDER += 'tasks;' }
      Mock -ModuleName RpaInstall Remove-RpaProgramFiles {
        if ($env:RPA_TEST_IN_USE) { throw 'Could not remove C:\Program Files\RPA Runner\runner (in use). Close what is using it and run this again.' }
        $env:RPA_TEST_ORDER += 'programs;'
      }
      Mock -ModuleName RpaInstall Remove-RpaRunUserData { $env:RPA_TEST_ORDER += 'data;' }
    }
    AfterEach { $env:RPA_TEST_ORDER = $null; $env:RPA_TEST_NOT_PUT_BACK = $null; $env:RPA_TEST_IN_USE = $null }

    It 'a first install for a user it did not create removes the tasks, the programs and the data directory it created' {
      $run = New-FailedRun (Join-Path $TestDrive 'msi-existing-user.json')
      $run.CreatedUser = $false; $run.FromMsi = $true; $run.DataDirBefore = $false
      $run.Layout.InstallDir = 'C:\Program Files\RPA Runner'
      $result = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
      @($result.Left).Count | Should -Be 0
      # The programs stop before their files and the data go.
      $env:RPA_TEST_ORDER | Should -BeExactly 'stop;tasks;programs;data;'
      Should -Invoke -ModuleName RpaInstall Stop-RpaServices -Times 1 -Exactly -ParameterFilter { $InstallDir -eq 'C:\Program Files\RPA Runner' }
      Should -Invoke -ModuleName RpaInstall Remove-RpaUser -Times 0 -Exactly
    }

    It 'a first install for a user it created removes that user too, after the programs' {
      $run = New-FailedRun (Join-Path $TestDrive 'msi-new-user.json')
      $run.FromMsi = $true; $run.DataDirBefore = $false
      $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
      $env:RPA_TEST_ORDER | Should -BeExactly 'stop;tasks;programs;user;data;'
    }

    It 'a data directory that was there before stays, with what an earlier install left in it' {
      $run = New-FailedRun (Join-Path $TestDrive 'msi-data-before.json')
      $run.CreatedUser = $false; $run.FromMsi = $true; $run.DataDirBefore = $true
      $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
      $env:RPA_TEST_ORDER | Should -BeExactly 'stop;tasks;programs;'
    }

    It 'an upgrade keeps the programs, the tasks and the data' {
      $run = New-FailedRun (Join-Path $TestDrive 'msi-upgrade.json')
      $run.CreatedUser = $false; $run.FromMsi = $true; $run.DataDirBefore = $true; $run.Upgrade = $true
      $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
      $env:RPA_TEST_ORDER | Should -BeNullOrEmpty
    }

    It 'names the program files when they cannot be removed, and still removes the data directory' {
      $env:RPA_TEST_IN_USE = '1'
      $run = New-FailedRun (Join-Path $TestDrive 'msi-in-use.json')
      $run.CreatedUser = $false; $run.FromMsi = $true; $run.DataDirBefore = $false
      $run.Layout.InstallDir = 'C:\Program Files\RPA Runner'
      $result = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
      $result.Left | Should -BeExactly @('C:\Program Files\RPA Runner, which this run made: Could not remove C:\Program Files\RPA Runner\runner (in use). Close what is using it and run this again.')
      $env:RPA_TEST_ORDER | Should -BeExactly 'stop;tasks;data;'
    }

    It 'removes nothing more when a setting could not be put back' {
      $env:RPA_TEST_NOT_PUT_BACK = '1'
      $run = New-FailedRun (Join-Path $TestDrive 'msi-not-put-back.json')
      $run.CreatedUser = $false; $run.FromMsi = $true; $run.DataDirBefore = $false
      $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
      $env:RPA_TEST_ORDER | Should -BeNullOrEmpty
    }
  }

  # Each enrollment makes a machine key of its own in the Windows key store, and RpaSupervisor.exe enroll names it once
  # it is made (Invoke-RpaEnrollment keeps that name in the run as EnrollmentKey). The undo of a failed first install
  # removes that key, and no other: never on an upgrade, never a key no failed enrollment of this run named.
  Context 'the machine key of a failed enrollment' {
    BeforeEach {
      $env:RPA_TEST_NOT_PUT_BACK = $null; $env:RPA_TEST_KEY_STUCK = $null
      Mock -ModuleName RpaInstall Restore-RpaSignInChanges { if ($env:RPA_TEST_NOT_PUT_BACK) { @(@{ Text = 'the registry value B'; Change = $null }) } else { @() } }
      Mock -ModuleName RpaInstall Stop-RpaRunUser { }
      Mock -ModuleName RpaInstall Remove-RpaUser { }
      Mock -ModuleName RpaInstall Stop-RpaServices { }
      Mock -ModuleName RpaInstall Remove-RpaTasks { }
      Mock -ModuleName RpaInstall Remove-RpaProgramFiles { }
      Mock -ModuleName RpaInstall Remove-RpaRunUserData { }
      Mock -ModuleName RpaInstall Remove-RpaMachineKey { if ($env:RPA_TEST_KEY_STUCK) { throw 'Access is denied.' } }
    }
    AfterEach { $env:RPA_TEST_NOT_PUT_BACK = $null; $env:RPA_TEST_KEY_STUCK = $null }

    It 'a first install removes the key its enrollment made, and that key only (from the MSI: <FromMsi>)' -ForEach @(
      @{ FromMsi = $true }
      @{ FromMsi = $false }
    ) {
      $run = New-FailedRun (Join-Path $TestDrive "key-first-$FromMsi.json")
      $run.FromMsi = $FromMsi; $run.DataDirBefore = $false; $run.EnrollmentKey = 'rpa-machine-0a1b2c3d'
      $result = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
      @($result.Left).Count | Should -Be 0
      Should -Invoke -ModuleName RpaInstall Remove-RpaMachineKey -Times 1 -Exactly
      Should -Invoke -ModuleName RpaInstall Remove-RpaMachineKey -Times 1 -Exactly -ParameterFilter { $Name -ceq 'rpa-machine-0a1b2c3d' }
    }

    It 'removes no key on an upgrade, which keeps the machine''s key' {
      $run = New-FailedRun (Join-Path $TestDrive 'key-upgrade.json')
      $run.FromMsi = $true; $run.Upgrade = $true; $run.CreatedUser = $false; $run.DataDirBefore = $true; $run.EnrollmentKey = 'rpa-machine-0a1b2c3d'
      $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
      Should -Invoke -ModuleName RpaInstall Remove-RpaMachineKey -Times 0 -Exactly
    }

    It 'removes no key when no enrollment of this run named one (another step failed, or the program made none)' {
      $run = New-FailedRun (Join-Path $TestDrive 'key-none.json')
      $run.FromMsi = $true; $run.DataDirBefore = $false
      $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
      Should -Invoke -ModuleName RpaInstall Remove-RpaMachineKey -Times 0 -Exactly
    }

    It 'removes nothing more, the key included, when a setting could not be put back' {
      $env:RPA_TEST_NOT_PUT_BACK = '1'
      $run = New-FailedRun (Join-Path $TestDrive 'key-not-put-back.json')
      $run.FromMsi = $true; $run.DataDirBefore = $false; $run.EnrollmentKey = 'rpa-machine-0a1b2c3d'
      $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
      Should -Invoke -ModuleName RpaInstall Remove-RpaMachineKey -Times 0 -Exactly
    }

    It 'goes on when the key cannot be removed, says so, and does not name it as left (the next run does not refuse it)' {
      $env:RPA_TEST_KEY_STUCK = '1'
      $run = New-FailedRun (Join-Path $TestDrive 'key-stuck.json')
      $run.FromMsi = $false; $run.DataDirBefore = $false; $run.EnrollmentKey = 'rpa-machine-0a1b2c3d'
      $said = @(InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run } 6>&1)
      $result = @($said | Where-Object { $_ -is [hashtable] })[0]
      @($result.Left).Count | Should -Be 0
      $lines = @($said | Where-Object { $_ -isnot [hashtable] } | ForEach-Object { "$_" })
      $lines | Should -Contain '  undo: remove the machine key rpa-machine-0a1b2c3d, which this run made'
      $lines | Should -Contain '    could not remove it (Access is denied); it stays in the Windows key store, unused'
      Should -Invoke -ModuleName RpaInstall Remove-RpaUser -Times 1 -Exactly
    }

    It 'takes the key''s name from the line RpaSupervisor.exe enroll prints once the key is made' {
      $said = "[enroll]`r`nMade the machine key rpa-machine-0a1b2c3d in the Windows key store.`r`nRPA Control's certificate chains to the Windows trust store.`r`n"
      InModuleScope RpaInstall -Parameters @{ Said = $said } { Get-RpaEnrollmentKeyName $Said } | Should -BeExactly 'rpa-machine-0a1b2c3d'
    }

    It 'takes no name from <Why>' -ForEach @(
      @{ Why = 'output without the line (the key was not made)'; Said = "[enroll]`nThe enrollment did not go through: A machine key named rpa-machine-0a1b2c3d is in the machine key store already." }
      @{ Why = 'a name of another form'; Said = 'Made the machine key my-own-key in the Windows key store.' }
      @{ Why = 'a name in capitals'; Said = 'Made the machine key rpa-machine-0A1B2C3D in the Windows key store.' }
      @{ Why = 'a name of other length'; Said = 'Made the machine key rpa-machine-0a1b2c3d4 in the Windows key store.' }
      @{ Why = 'the words inside another line'; Said = 'RPA Control refused Made the machine key rpa-machine-0a1b2c3d in the Windows key store.' }
      @{ Why = 'two lines with two names'; Said = "Made the machine key rpa-machine-0a1b2c3d in the Windows key store.`nMade the machine key rpa-machine-11111111 in the Windows key store." }
      @{ Why = 'nothing'; Said = '' }
    ) {
      InModuleScope RpaInstall -Parameters @{ Said = $Said } { Get-RpaEnrollmentKeyName $Said } | Should -BeNullOrEmpty
    }
  }

  # Remove-RpaMachineKey itself, not mocked as in the context above.
  Context 'removing the machine key of a failed enrollment' {
    # The removal itself, against this machine's key store: a key made here for the test, which this account may use
    # (the RPA Supervisor's keys are for SYSTEM alone, as which the MSI runs the installer).
    It 'removes a machine key of that name from the Windows key store, and does nothing when there is none' -Skip:($env:OS -ne 'Windows_NT') {
      Add-Type -AssemblyName System.Core
      $name = 'rpa-machine-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
      $provider = [Security.Cryptography.CngProvider]::MicrosoftSoftwareKeyStorageProvider
      $machine = [Security.Cryptography.CngKeyOpenOptions]::MachineKey
      $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $descriptor = New-Object Security.AccessControl.RawSecurityDescriptor ('O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{0})' -f $me)
      $binary = New-Object byte[] $descriptor.BinaryLength
      $descriptor.GetBinaryForm($binary, 0)
      $parameters = New-Object Security.Cryptography.CngKeyCreationParameters
      $parameters.Provider = $provider
      $parameters.KeyCreationOptions = [Security.Cryptography.CngKeyCreationOptions]::MachineKey
      # Who owns the key and who may use it (OWNER_SECURITY_INFORMATION and DACL_SECURITY_INFORMATION), as MachineKey.cs sets it.
      $options = [Enum]::ToObject([Security.Cryptography.CngPropertyOptions], 5)
      $parameters.Parameters.Add((New-Object Security.Cryptography.CngProperty ('Security Descr', $binary, $options)))
      ([Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::ECDsaP256, $name, $parameters)).Dispose()
      try {
        [Security.Cryptography.CngKey]::Exists($name, $provider, $machine) | Should -BeTrue
        InModuleScope RpaInstall -Parameters @{ Name = $name } { Remove-RpaMachineKey $Name }
        [Security.Cryptography.CngKey]::Exists($name, $provider, $machine) | Should -BeFalse
        { InModuleScope RpaInstall -Parameters @{ Name = $name } { Remove-RpaMachineKey $Name } } | Should -Not -Throw
      } finally {
        if ([Security.Cryptography.CngKey]::Exists($name, $provider, $machine)) { [Security.Cryptography.CngKey]::Open($name, $provider, $machine).Delete() }
      }
    }

    It 'refuses to remove a key whose name is not one RpaSupervisor.exe enroll makes, before it opens the key store' {
      Mock -ModuleName RpaInstall Add-Type { throw 'not expected' }
      foreach ($name in 'my-own-key', 'rpa-machine-0A1B2C3D', 'rpa-machine-0a1b2c3d ', '') {
        { InModuleScope RpaInstall -Parameters @{ Name = $name } { Remove-RpaMachineKey $Name } } | Should -Throw '*is not the name of a key RpaSupervisor.exe enroll makes.'
      }
      Should -Invoke -ModuleName RpaInstall Add-Type -Times 0 -Exactly
    }
  }

  Context 'what the run made in the data directory for the user it created' {
    BeforeAll {
      $script:Me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      # A file or folder whose owner is the account -Sid (an elevated administrator may give its own account or
      # Administrators).
      function Set-TestOwner([string]$Path, [string]$Sid) {
        $owner = New-Object Security.Principal.SecurityIdentifier $Sid
        if (Test-Path -LiteralPath $Path -PathType Container) {
          $security = New-Object Security.AccessControl.DirectorySecurity
          $security.SetOwner($owner)
          [IO.Directory]::SetAccessControl($Path, $security)
        } else {
          $security = New-Object Security.AccessControl.FileSecurity
          $security.SetOwner($owner)
          [IO.File]::SetAccessControl($Path, $security)
        }
      }
      # A data directory as a failed first install leaves it: what Administrators own (policy.json, the token, logs\)
      # and what the bot user made (exports\ with a file in it, the runner's certificate, a log file).
      function New-TestDataDir([string]$Sid) {
        $dir = Join-Path $TestDrive ('data-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path (Join-Path $dir 'logs'), (Join-Path $dir 'exports') | Out-Null
        foreach ($name in 'policy.json', 'token', 'logs\start-runner.log', 'runner-certificate.pfx.bin', 'exports\report.csv', 'logs\runner.out.log') {
          Set-Content -LiteralPath (Join-Path $dir $name) -Value 'x'
        }
        Set-TestOwner $dir 'S-1-5-32-544'
        foreach ($name in 'logs', 'policy.json', 'token', 'logs\start-runner.log') { Set-TestOwner (Join-Path $dir $name) 'S-1-5-32-544' }
        foreach ($name in 'exports\report.csv', 'exports', 'runner-certificate.pfx.bin', 'logs\runner.out.log') { Set-TestOwner (Join-Path $dir $name) $Sid }
        $dir
      }
      function Invoke-RemoveRunData([hashtable]$Run) { InModuleScope RpaInstall -Parameters @{ Run = $Run } { Remove-RpaRunUserData $Run 6>$null } }
    }

    It 'on Windows: removes a data directory that this run created, as a whole' -Skip:($env:OS -ne 'Windows_NT') {
      $dir = New-TestDataDir $script:Me
      $left = Invoke-RemoveRunData @{ Layout = @{ DataDir = $dir }; DataDirBefore = $false; Sid = $script:Me; Account = @{ Display = 'rpa-runner' } }
      $left | Should -BeNullOrEmpty
      $dir | Should -Not -Exist
    }

    # An account the run created owned nothing before the run: what it owns is the run's, and the rest stays.
    It 'on Windows: in a data directory that was there before, removes only what the user of the run owns' -Skip:($env:OS -ne 'Windows_NT') {
      $dir = New-TestDataDir $script:Me
      $left = Invoke-RemoveRunData @{ Layout = @{ DataDir = $dir }; DataDirBefore = $true; Sid = $script:Me; Account = @{ Display = 'rpa-runner' } }
      $left | Should -BeNullOrEmpty
      foreach ($name in 'policy.json', 'token', 'logs\start-runner.log') { Join-Path $dir $name | Should -Exist }
      foreach ($name in 'exports', 'runner-certificate.pfx.bin', 'logs\runner.out.log') { Join-Path $dir $name | Should -Not -Exist }
      # And nothing at all for an account that owns nothing there.
      $left = Invoke-RemoveRunData @{ Layout = @{ DataDir = $dir }; DataDirBefore = $true; Sid = 'S-1-5-21-1-2-3-1001'; Account = @{ Display = 'rpa-runner' } }
      $left | Should -BeNullOrEmpty
      @(Get-ChildItem -LiteralPath $dir -Recurse -Force).Count | Should -Be 4
    }

    It 'names what is left, without the advice to run it again, and the command that removes it' {
      Mock -ModuleName RpaInstall Get-RpaPathState { @{ Exists = $true; IsLink = $false; OwnerTrusted = $true } }
      Mock -ModuleName RpaInstall Remove-RpaTree { throw 'Could not remove C:\ProgramData\RPA Runner\logs\runner.out.log (The process cannot access the file because it is being used by another process). Close what is using it and run this again.' }
      $left = Invoke-RemoveRunData @{ Layout = @{ DataDir = 'C:\ProgramData\RPA Runner' }; DataDirBefore = $false; Sid = $script:BotSid; Account = @{ Display = 'rpa-runner' } }
      $left | Should -BeExactly 'C:\ProgramData\RPA Runner, which this run created: Could not remove C:\ProgramData\RPA Runner\logs\runner.out.log (The process cannot access the file because it is being used by another process). Uninstall-Rpa.ps1 -RemoveData removes it.'
      Mock -ModuleName RpaInstall Get-RpaEntriesOwnedBy { @(@{ Path = 'C:\ProgramData\RPA Runner\exports'; IsLink = $false; IsFolder = $true }) }
      $left = Invoke-RemoveRunData @{ Layout = @{ DataDir = 'C:\ProgramData\RPA Runner' }; DataDirBefore = $true; Sid = $script:BotSid; Account = @{ Display = 'rpa-runner' } }
      $left | Should -BeExactly 'what this run made for rpa-runner in C:\ProgramData\RPA Runner: Could not remove C:\ProgramData\RPA Runner\logs\runner.out.log (The process cannot access the file because it is being used by another process). Remove it, or the data directory with Uninstall-Rpa.ps1 -RemoveData.'
    }
  }

  It 'Install-Rpa.ps1 names what the undo left, and says to remove it, before it says to run it again' {
    $source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')) -replace "`r`n", "`n"
    $source | Should -Match ([regex]::Escape("`$left = @(`$_.Exception.Data['Left'] | Where-Object { `$_ })"))
    $source | Should -Match ([regex]::Escape("'The install did not finish. The undo could not remove what is listed here, and the next run would refuse it:'"))
    $source | Should -Match ([regex]::Escape("'  What to do: remove what is listed, fix the cause, and run Install-Rpa.ps1 again with the same parameters.'"))
  }

  It 'keeps the user it created and the record of what it could not put back' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { param($Changes) @(@{ Change = $Changes[0]; Text = 'registry HKLM\SOFTWARE\Example A: Access is denied.' }) }
    Mock -ModuleName RpaInstall Remove-RpaUser { }
    $file = Join-Path $TestDrive 'left.json'
    $run = New-FailedRun $file
    $result = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    $result.NotPutBack | Should -BeExactly @('registry HKLM\SOFTWARE\Example A: Access is denied.')
    $result.UserKept | Should -BeExactly 'rpa-runner'
    Should -Invoke -ModuleName RpaInstall Remove-RpaUser -Times 0 -Exactly

    # install.json stays: it holds the one record that could not be put back, and does not say that automatic sign-in is on.
    $kept = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    $kept.autoSignIn | Should -BeFalse
    @($kept.signInChanges).Count | Should -Be 1
    $kept.signInChanges[0].name | Should -BeExactly 'A'
    $kept.signInChanges[0].existed | Should -BeTrue
    $kept.signInChanges[0].value | Should -BeExactly ''
  }
}

Describe 'A failed switch to -Unattended' {
  # A signed-in install, run again with -Unattended: install.json says unattended by the time a later step fails.
  It 'puts install.json back to the mode it had, without the fields of the RPA Supervisor' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    $file = Join-Path $TestDrive 'switch.json'
    $before = '{ "version": "0.2.0", "user": "rpa-runner", "runnerPort": 8765, "browserPort": 3000, "browser": true, "autoSignIn": false, "allowFrom": ["10.0.0.5"], "publicNetwork": true, "signInChanges": [] }' | ConvertFrom-Json
    $secret = New-Object psobject -Property ([ordered]@{ kind = 'secret'; key = 'L$RpaRunnerBotPassword'; name = '' })
    $run = @{
      Layout = @{ InstallFile = $file }; Account = @{ Display = 'rpa-runner'; Name = 'rpa-runner' }; Sid = 'S-1-5-21-1-2-3-1001'
      Upgrade = $true; AutoSignInBefore = $false; Before = $before; NewChanges = @($secret); CreatedUser = $false; WroteInstallFile = $true
      Install = [ordered]@{ version = '0.3.0'; user = 'rpa-runner'; runnerPort = 8765; browserPort = $null; browser = $false; autoSignIn = $false; mode = 'unattended'
        idleSeconds = 15; runnerInnerPort = 18765; listenAddresses = @('0.0.0.0'); signInChanges = @($secret) }
    }
    $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    $kept = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    $kept.mode | Should -BeExactly 'signedIn'
    $kept.browserPort | Should -Be 3000
    foreach ($field in 'idleSeconds', 'runnerInnerPort', 'browserInnerPort', 'listenAddresses') { $kept.PSObject.Properties.Name | Should -Not -Contain $field }
    @($kept.signInChanges).Count | Should -Be 0
  }

  # The other way: an install without -Unattended over an unattended one fails after its reverse step removed the
  # supervisor. It keeps the signed-in mode it wrote.
  It 'a failed switch back to the signed-in mode keeps that mode' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    $file = Join-Path $TestDrive 'switch-back.json'
    $before = '{ "version": "0.2.0", "user": "rpa-runner", "runnerPort": 8765, "browserPort": 3000, "browser": true, "autoSignIn": false, "mode": "unattended", "idleSeconds": 15, "runnerInnerPort": 18765, "browserInnerPort": 13000, "listenAddresses": ["0.0.0.0"], "signInChanges": [] }' | ConvertFrom-Json
    $run = @{
      Layout = @{ InstallFile = $file }; Account = @{ Display = 'rpa-runner'; Name = 'rpa-runner' }; Sid = 'S-1-5-21-1-2-3-1001'
      Upgrade = $true; AutoSignInBefore = $false; Before = $before; NewChanges = @(); CreatedUser = $false; WroteInstallFile = $true; UnattendedPutBack = $true
      Install = [ordered]@{ version = '0.3.0'; user = 'rpa-runner'; runnerPort = 8765; browserPort = 3000; browser = $true; autoSignIn = $false; mode = 'signedIn'; signInChanges = @() }
    }
    $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    $kept = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    $kept.mode | Should -BeExactly 'signedIn'
    foreach ($field in 'idleSeconds', 'runnerInnerPort', 'browserInnerPort', 'listenAddresses') { $kept.PSObject.Properties.Name | Should -Not -Contain $field }
  }
}

Describe 'Moving an install with automatic sign-in to -Unattended' {
  BeforeAll {
    # What install.json records of -AutoSignIn: the stored password and one registry value.
    function New-AutoSignInChanges {
      @(
        [ordered]@{ kind = 'secret'; key = 'DefaultPassword'; name = '' }
        [ordered]@{ kind = 'registry'; key = 'HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'; name = 'AutoAdminLogon'; existed = $false }
      ) | ForEach-Object { New-Object psobject -Property $_ }
    }
  }

  It 'keeps the password stored for automatic sign-in for the supervisor, in memory only' {
    $password = New-MadeUpPassword
    $env:RPA_TEST_SECRET = $password.Text
    Mock -ModuleName RpaInstall Read-RpaAutoSignInPassword { $s = New-Object Security.SecureString; foreach ($c in $env:RPA_TEST_SECRET.ToCharArray()) { $s.AppendChar($c) }; $s }
    Mock -ModuleName RpaInstall Set-RpaSupervisorPassword { }
    $run = @{ Password = $null }
    try { InModuleScope RpaInstall -Parameters @{ Run = $run } { Copy-RpaAutoSignInPassword $Run } } finally { $env:RPA_TEST_SECRET = $null }
    Should -Invoke -ModuleName RpaInstall Set-RpaSupervisorPassword -Times 1 -Exactly
    $run.Password | Should -BeOfType [Security.SecureString]
    $run.Password.Length | Should -Be $password.Text.Length

    Mock -ModuleName RpaInstall Read-RpaAutoSignInPassword { }
    { InModuleScope RpaInstall -Parameters @{ Run = @{ Password = $null } } { Copy-RpaAutoSignInPassword $Run } } |
      Should -Throw -ExpectedMessage 'The password stored for automatic sign-in is missing or empty; nothing of it was kept.'
  }

  It 'the way back keeps the password the supervisor has, in memory only' {
    $password = New-MadeUpPassword
    $env:RPA_TEST_SECRET = $password.Text
    Mock -ModuleName RpaInstall Read-RpaSupervisorPassword { $s = New-Object Security.SecureString; foreach ($c in $env:RPA_TEST_SECRET.ToCharArray()) { $s.AppendChar($c) }; $s }
    $run = @{ Password = $null }
    try { InModuleScope RpaInstall -Parameters @{ Run = $run } { Copy-RpaSupervisorPassword $Run } } finally { $env:RPA_TEST_SECRET = $null }
    $run.Password | Should -BeOfType [Security.SecureString]
    $run.Password.Length | Should -Be $password.Text.Length
    Mock -ModuleName RpaInstall Read-RpaSupervisorPassword { }
    { InModuleScope RpaInstall -Parameters @{ Run = @{ Password = $null } } { Copy-RpaSupervisorPassword $Run } } |
      Should -Throw -ExpectedMessage 'The password stored for the RPA Supervisor is missing or empty; nothing of it was kept.'
  }

  It 'a failed way back before the supervisor is put back leaves the install unattended, with its records' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    $file = Join-Path $TestDrive 'failed-way-back.json'
    $before = '{ "version": "0.3.0", "user": "rpa-runner", "runnerPort": 8765, "browserPort": 3000, "browser": true, "autoSignIn": false, "mode": "unattended", "idleSeconds": 15, "runnerInnerPort": 18765, "browserInnerPort": 13000, "listenAddresses": ["0.0.0.0"], "signInChanges": [] }' | ConvertFrom-Json
    $secret = New-Object psobject -Property ([ordered]@{ kind = 'secret'; key = 'L$RpaRunnerBotPassword'; name = '' })
    $autoSecret = New-Object psobject -Property ([ordered]@{ kind = 'secret'; key = 'DefaultPassword'; name = '' })
    $run = @{
      Layout = @{ InstallFile = $file }; Account = @{ Display = 'rpa-runner'; Name = 'rpa-runner' }; Upgrade = $true; AutoSignInBefore = $false; Before = $before
      NewChanges = @($autoSecret); CreatedUser = $false; WroteInstallFile = $true
      Install = [ordered]@{ version = '0.3.1'; user = 'rpa-runner'; runnerPort = 8765; browserPort = 3000; browser = $true; autoSignIn = $true; mode = 'signedIn'; signInChanges = @($secret, $autoSecret) }
    }
    $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    Should -Invoke -ModuleName RpaInstall Restore-RpaSignInChanges -Times 1 -Exactly
    $kept = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    $kept.mode | Should -BeExactly 'unattended'
    $kept.runnerInnerPort | Should -Be 18765
    $kept.autoSignIn | Should -BeFalse
    @($kept.signInChanges | ForEach-Object { $_.key }) | Should -BeExactly @('L$RpaRunnerBotPassword')
  }

  It 'a way back that failed while putting back the supervisor keeps automatic sign-in, which is set up by then' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    $file = Join-Path $TestDrive 'failed-put-back.json'
    $before = '{ "version": "0.3.0", "user": "rpa-runner", "autoSignIn": false, "mode": "unattended", "idleSeconds": 15, "runnerInnerPort": 18765, "signInChanges": [] }' | ConvertFrom-Json
    $service = New-Object psobject -Property ([ordered]@{ kind = 'service'; key = 'RPA Supervisor'; name = '' })
    $autoSecret = New-Object psobject -Property ([ordered]@{ kind = 'secret'; key = 'DefaultPassword'; name = '' })
    $run = @{
      Layout = @{ InstallFile = $file }; Account = @{ Display = 'rpa-runner'; Name = 'rpa-runner' }; Upgrade = $true; AutoSignInBefore = $false; Before = $before
      NewChanges = @($autoSecret); CreatedUser = $false; WroteInstallFile = $true; UnattendedPutBack = $true
      Install = [ordered]@{ version = '0.3.1'; user = 'rpa-runner'; autoSignIn = $true; mode = 'signedIn'; signInChanges = @($service, $autoSecret) }
    }
    $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    Should -Invoke -ModuleName RpaInstall Restore-RpaSignInChanges -Times 0 -Exactly
    $kept = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    $kept.mode | Should -BeExactly 'signedIn'
    $kept.autoSignIn | Should -BeTrue
    @($kept.signInChanges | ForEach-Object { $_.key }) | Should -BeExactly @('RPA Supervisor', 'DefaultPassword')
  }

  It 'Install-Rpa.ps1 ends with the short commands, and after an unattended install with the connection lines; the log says when its own sign-in ends' {
    $source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')) -replace "`r`n", "`n"
    $closing = $source.Substring($source.IndexOf("Write-Host 'RPA is installed.'"))
    $closing | Should -Match ([regex]::Escape("& (Join-Path (Join-Path `$layout.InstallDir 'scripts') 'Show-RpaConnection.ps1') -Short -ShowTokens:`$tokens | Out-Host"))
    $layout = @{ InstallDir = 'C:\Program Files\RPA Runner'; DataDir = $script:DataDir; SupervisorDir = "$($script:DataDir)\supervisor" }
    $parameters = New-TestParameters @{ Unattended = $true; UnattendedGiven = $true }
    $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
    $ending = Get-RpaInstallEnding -Plan $plan -Parameters $parameters -Layout $layout -Console $true
    $ending.Details | Should -Contain 'For how the supervisor is doing: & "C:\Program Files\RPA Runner\rpa.cmd" status'
    $ending.Details | Should -Contain 'The installer signed rpa-runner in once, to check the runner; that session ends by itself 15 s after the check (the idle time).'
    # No 110-character command any more.
    $closing | Should -Not -Match 'ExecutionPolicy Bypass -File'
    ((@($ending.Lines) + @($ending.Details)) -join "`n") | Should -Not -Match 'ExecutionPolicy Bypass -File'
  }

  It 'Install-Rpa.ps1 names one token, certificate and line without the browser, and two with it' {
    $layout = @{ InstallDir = 'C:\Program Files\RPA Runner'; DataDir = $script:DataDir; SupervisorDir = "$($script:DataDir)\supervisor" }
    foreach ($with in $false, $true) {
      $parameters = New-TestParameters @{ WithBrowser = $with }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $details = (Get-RpaInstallEnding -Plan $plan -Parameters $parameters -Layout $layout -Console $true).Details
      if ($with) { $details | Should -Contain "  Data:      $($script:DataDir) (policy.json, the tokens, the certificates, logs)" }
      else { $details | Should -Contain "  Data:      $($script:DataDir) (policy.json, the token, the certificate, logs)" }
    }
    $source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')) -replace "`r`n", "`n"
    $closing = $source.Substring($source.IndexOf("Write-Host 'RPA is installed.'"))
    $closing | Should -Match ([regex]::Escape("`$shown = 'The connection lines could not be shown'"))
    $closing | Should -Match ([regex]::Escape("if (-not `$browser) { `$shown = 'The connection line could not be shown' }"))
  }

  It 'Install-Rpa.ps1 says after a failed move that the bot user stays signed out until the next start' {
    $source = Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')
    $source | Should -Match ([regex]::Escape("if (`$_.Exception.Data['SignedOut'])"))
    $source | Should -Match ([regex]::Escape("stays signed out until this machine starts again, when Windows signs it in, or until someone signs in as {0}."))
  }

  It 'turns automatic sign-in off from its records and keeps those of -Unattended' {
    $env:RPA_TEST_ORDER = ''
    Mock -ModuleName RpaInstall Restore-RpaSignInChange { $env:RPA_TEST_ORDER += '{0}:{1};' -f $Change.kind, $Change.key }
    $file = Join-Path $TestDrive 'turn-off.json'
    $group = New-Object psobject -Property ([ordered]@{ kind = 'group'; key = 'S-1-5-32-555'; name = 'S-1-5-21-1-2-3-1001'; value = 'rpa-runner' })
    $run = @{ Layout = @{ InstallFile = $file }; Install = [ordered]@{ version = '0.0.0'; autoSignIn = $true; mode = 'unattended'; signInChanges = @(New-AutoSignInChanges) + @($group) } }
    try { InModuleScope RpaInstall -Parameters @{ Run = $run } { Disable-RpaAutoSignIn $Run 6>$null } }
    finally { $order = $env:RPA_TEST_ORDER; $env:RPA_TEST_ORDER = $null }
    $order | Should -BeExactly 'registry:HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon;secret:DefaultPassword;'
    $run.AutoSignInTurnedOff | Should -BeTrue
    $kept = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    $kept.autoSignIn | Should -BeFalse
    @($kept.signInChanges | ForEach-Object { $_.kind }) | Should -BeExactly @('group')
  }

  It 'a failed conversion turns automatic sign-in on again, with its stored password, and goes back to the signed-in mode' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    Mock -ModuleName RpaInstall Set-RpaSignInPassword { }
    Mock -ModuleName RpaInstall Enable-RpaAutoSignIn { }
    Mock -ModuleName RpaInstall Set-RpaDesktopUnlocked { }
    $file = Join-Path $TestDrive 'failed-conversion.json'
    $before = '{ "version": "0.2.0", "user": "rpa-runner", "runnerPort": 8765, "browserPort": 3000, "browser": true, "autoSignIn": true, "signInChanges": [ { "kind": "secret", "key": "DefaultPassword", "name": "" } ] }' | ConvertFrom-Json
    $supervisor = New-Object psobject -Property ([ordered]@{ kind = 'secret'; key = 'L$RpaRunnerBotPassword'; name = '' })
    $run = @{
      Layout = @{ InstallFile = $file }; Account = @{ Display = 'rpa-runner'; Name = 'rpa-runner' }; Sid = 'S-1-5-21-1-2-3-1001'; Password = (New-TestPassword)
      Upgrade = $true; AutoSignInBefore = $true; Before = $before; NewChanges = @($supervisor); CreatedUser = $false; WroteInstallFile = $true; AutoSignInTurnedOff = $true
      Install = [ordered]@{ version = '0.3.0'; user = 'rpa-runner'; runnerPort = 8765; browserPort = 3000; browser = $true; autoSignIn = $false; mode = 'unattended'
        idleSeconds = 15; runnerInnerPort = 18765; browserInnerPort = 13000; listenAddresses = @('0.0.0.0'); signInChanges = @($supervisor) }
    }
    $result = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    @($result.NotPutBack).Count | Should -Be 0
    Should -Invoke -ModuleName RpaInstall Set-RpaSignInPassword -Times 1 -Exactly
    Should -Invoke -ModuleName RpaInstall Enable-RpaAutoSignIn -Times 1 -Exactly
    Should -Invoke -ModuleName RpaInstall Set-RpaDesktopUnlocked -Times 1 -Exactly
    $kept = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    $kept.autoSignIn | Should -BeTrue
    $kept.mode | Should -BeExactly 'signedIn'
    @($kept.signInChanges | Where-Object { $_.key -eq 'L$RpaRunnerBotPassword' }).Count | Should -Be 0
  }

  It 'says what it could not turn on again, and keeps going' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    Mock -ModuleName RpaInstall Set-RpaSignInPassword { throw 'Access is denied.' }
    Mock -ModuleName RpaInstall Enable-RpaAutoSignIn { }
    Mock -ModuleName RpaInstall Set-RpaDesktopUnlocked { }
    $run = @{
      Layout = @{ InstallFile = (Join-Path $TestDrive 'failed-again.json') }; Account = @{ Display = 'rpa-runner'; Name = 'rpa-runner' }; Password = (New-TestPassword)
      Upgrade = $true; AutoSignInBefore = $true; Before = $null; NewChanges = @(); CreatedUser = $false; WroteInstallFile = $true; AutoSignInTurnedOff = $true
      Install = [ordered]@{ version = '0.3.0'; user = 'rpa-runner'; autoSignIn = $false; mode = 'signedIn'; signInChanges = @() }
    }
    $result = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    $result.NotPutBack | Should -BeExactly @('automatic sign-in of rpa-runner, which this run had turned off: Access is denied.')
  }
}

Describe 'What -Unattended changed, put back' {
  BeforeAll {
    # The records an install with -Unattended leaves in install.json, in the order its steps make them: the bot user put
    # into Remote Desktop Users, Remote Desktop turned on (it was off), the password stored, the service, the two rules.
    function New-UnattendedChanges {
      @(
        [ordered]@{ kind = 'group'; key = 'S-1-5-32-555'; name = 'S-1-5-21-1-2-3-1001'; value = 'rpa-runner' }
        [ordered]@{ kind = 'registry'; key = 'HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server'; name = 'fDenyTSConnections'; existed = $true; type = 'REG_DWORD'; value = '1' }
        [ordered]@{ kind = 'secret'; key = 'L$RpaRunnerBotPassword'; name = '' }
        [ordered]@{ kind = 'service'; key = 'RPA Supervisor'; name = '' }
        [ordered]@{ kind = 'firewall'; key = 'RPA-Runner-In'; name = '' }
        [ordered]@{ kind = 'firewall'; key = 'RPA-Browser-In'; name = '' }
      ) | ForEach-Object { New-Object psobject -Property $_ }
    }
  }

  It 'puts back <What>' -ForEach @(
    @{ What = 'the service and its event source'; Change = @{ kind = 'service'; key = 'RPA Supervisor'; name = '' }; Command = 'Remove-RpaSupervisor'; Filter = { $true } }
    @{ What = "the bot user's stored password"; Change = @{ kind = 'secret'; key = 'L$RpaRunnerBotPassword'; name = '' }; Command = 'Remove-RpaLsaSecret'; Filter = { $Name -eq 'L$RpaRunnerBotPassword' } }
    @{ What = 'the membership in Remote Desktop Users'; Change = @{ kind = 'group'; key = 'S-1-5-32-555'; name = 'S-1-5-21-1-2-3-1001'; value = 'rpa-runner' }; Command = 'Remove-RpaGroupMember'; Filter = { $Group -eq 'S-1-5-32-555' -and $Member -eq 'S-1-5-21-1-2-3-1001' } }
    @{ What = 'Remote Desktop as it was found'; Change = @{ kind = 'registry'; key = 'HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server'; name = 'fDenyTSConnections'; existed = $true; type = 'REG_DWORD'; value = '1' }; Command = 'Set-RpaRegistryValue'; Filter = { $Name -eq 'fDenyTSConnections' -and $Type -eq 'REG_DWORD' -and $Value -eq '1' } }
    @{ What = 'the runner firewall rule'; Change = @{ kind = 'firewall'; key = 'RPA-Runner-In'; name = '' }; Command = 'Set-RpaFirewallRuleProgram'; Filter = { $Name -eq 'RPA-Runner-In' -and $Program -like '*runner?RpaRunner.exe' } }
    @{ What = 'the browser firewall rule'; Change = @{ kind = 'firewall'; key = 'RPA-Browser-In'; name = '' }; Command = 'Set-RpaFirewallRuleProgram'; Filter = { $Name -eq 'RPA-Browser-In' -and $Program -like '*browser?node.exe' } }
  ) {
    Mock -ModuleName RpaInstall $Command { }
    # A folder that Join-Path takes on every platform.
    $env:RPA_TEST_INSTALL = Join-Path $TestDrive 'RPA Runner'
    Mock -ModuleName RpaInstall Get-RpaLayout { @{ InstallDir = $env:RPA_TEST_INSTALL } }
    $record = New-Object psobject -Property $Change
    try { InModuleScope RpaInstall -Parameters @{ Record = $record } { Restore-RpaSignInChange $Record } }
    finally { $env:RPA_TEST_INSTALL = $null }
    Should -Invoke -ModuleName RpaInstall $Command -Times 1 -Exactly -ParameterFilter $Filter
  }

  # An install without -Unattended over one with it.
  It 'removes the service, the password and the group membership, puts Remote Desktop back, last first, and keeps the other records' {
    $env:RPA_TEST_ORDER = ''
    Mock -ModuleName RpaInstall Restore-RpaSignInChange { $env:RPA_TEST_ORDER += '{0}:{1};' -f $Change.kind, $Change.key }
    $file = Join-Path $TestDrive 'reverse.json'
    $other = New-Object psobject -Property ([ordered]@{ kind = 'registry'; key = 'HKLM\SOFTWARE\Example'; name = 'A'; existed = $false })
    $run = @{ Layout = @{ InstallFile = $file }; Install = [ordered]@{ version = '0.0.0'; user = 'rpa-runner'; mode = 'signedIn'; signInChanges = @($other) + @(New-UnattendedChanges) } }
    try {
      InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaUnattended $Run 6>$null }
      $env:RPA_TEST_ORDER | Should -BeExactly 'firewall:RPA-Browser-In;firewall:RPA-Runner-In;service:RPA Supervisor;secret:L$RpaRunnerBotPassword;registry:HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server;group:S-1-5-32-555;'
    } finally { $env:RPA_TEST_ORDER = $null }
    $kept = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    @($kept.signInChanges).Count | Should -Be 1
    $kept.signInChanges[0].key | Should -BeExactly 'HKLM\SOFTWARE\Example'
  }

  It 'keeps the record of what it could not put back, and fails the step with it' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChange { if ($Change.kind -eq 'service') { throw 'Access is denied.' } }
    $file = Join-Path $TestDrive 'reverse-failed.json'
    $run = @{ Layout = @{ InstallFile = $file }; Install = [ordered]@{ version = '0.0.0'; user = 'rpa-runner'; mode = 'signedIn'; signInChanges = @(New-UnattendedChanges) } }
    { InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaUnattended $Run 6>$null } } |
      Should -Throw -ExpectedMessage 'Could not put back: the service RPA Supervisor (it was not there): Access is denied.'
    $kept = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    @($kept.signInChanges | ForEach-Object { $_.kind }) | Should -BeExactly @('service')
  }

  It 'Uninstall-Rpa.ps1 puts back the same, and says that it was -Unattended that changed them' {
    if (-not (Get-Command Remove-NetFirewallRule -ErrorAction SilentlyContinue)) { function global:Remove-NetFirewallRule { [CmdletBinding()] param([string[]]$Name) } }
    $computer = $env:COMPUTERNAME
    if (-not $computer) { $env:COMPUTERNAME = 'BOT-PC' }
    $file = Join-Path $TestDrive 'unattended-install.json'
    [ordered]@{ version = '0.0.0'; user = 'rpa-runner'; autoSignIn = $false; mode = 'unattended'; signInChanges = @(New-UnattendedChanges) } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $file
    $env:RPA_TEST_FILE = $file
    Mock -ModuleName RpaInstall Get-RpaLayout { @{ InstallDir = 'C:\Program Files\RPA Runner'; InstallFile = $env:RPA_TEST_FILE; DataDir = "$($env:RPA_TEST_FILE).data"; LeftoversFile = "$($env:RPA_TEST_FILE).list" } }
    Mock -ModuleName RpaInstall Get-RpaSid { 'S-1-5-21-1-2-3-1001' }
    Mock -ModuleName RpaInstall Stop-RpaServices { }
    Mock -ModuleName RpaInstall Get-RpaUninstallFacts { @{ Accounts = @(); RunningSids = @(); UnknownProcesses = @() } }
    Mock -ModuleName RpaInstall Remove-RpaBrowserTemp { }
    Mock -ModuleName RpaInstall Unregister-RpaTask { }
    Mock -ModuleName RpaInstall Remove-NetFirewallRule { }
    Mock -ModuleName RpaInstall Remove-RpaProgramFiles { }
    Mock -ModuleName RpaInstall Remove-RpaSupervisor { }
    Mock -ModuleName RpaInstall Remove-RpaLsaSecret { }
    Mock -ModuleName RpaInstall Get-RpaServicePath { }
    $env:RPA_TEST_ORDER = ''
    Mock -ModuleName RpaInstall Restore-RpaSignInChange { $env:RPA_TEST_ORDER += '{0};' -f $Change.kind }
    try {
      $result = Invoke-RpaUninstall -Plan @{ Refusals = @() } 6>$null
      $env:RPA_TEST_ORDER | Should -BeExactly 'firewall;firewall;service;secret;registry;group;'
      # The recorded service is not tried again by its name (one that could not be removed is listed instead); the
      # secret is removed by its name too.
      Should -Invoke -ModuleName RpaInstall Remove-RpaSupervisor -Times 0 -Exactly
      Should -Invoke -ModuleName RpaInstall Get-RpaServicePath -Times 0 -Exactly
      Should -Invoke -ModuleName RpaInstall Remove-RpaLsaSecret -Times 1 -Exactly -ParameterFilter { $Name -eq 'L$RpaRunnerBotPassword' }
    } finally { $env:RPA_TEST_ORDER = $null; $env:RPA_TEST_FILE = $null; $env:COMPUTERNAME = $computer }
    $lines = @(InModuleScope RpaInstall -Parameters @{ Result = $result } { Get-RpaUninstallSummary $Result })
    $lines | Should -Contain '  The settings -Unattended changed are back to what they were before.'
    $lines | Should -Contain '  Remote Desktop is off again, as it was before -Unattended turned it on.'
    ($lines -join "`n") | Should -Not -Match 'Automatic sign-in'
  }

  It 'Uninstall-Rpa.ps1 without install.json removes the stored password, and the service only when <Case>' -ForEach @(
    @{ Case = "it runs this install's RpaSupervisor.exe"; Path = '"C:\Program Files\RPA Runner\runner\RpaSupervisor.exe"'; Removed = 1 }
    @{ Case = 'it runs this install''s program (not one of another path)'; Path = '"C:\Other\RpaSupervisor.exe"'; Removed = 0 }
    @{ Case = 'it is there at all (not when there is none)'; Path = $null; Removed = 0 }
  ) {
    $env:RPA_TEST_FILE = Join-Path $TestDrive 'missing-install.json'
    $env:RPA_TEST_PATH = $Path
    Mock -ModuleName RpaInstall Get-RpaServicePath { $env:RPA_TEST_PATH }
    Mock -ModuleName RpaInstall Get-RpaLayout { @{ InstallDir = 'C:\Program Files\RPA Runner'; InstallFile = $env:RPA_TEST_FILE; DataDir = "$($env:RPA_TEST_FILE).data"; LeftoversFile = "$($env:RPA_TEST_FILE).list" } }
    Mock -ModuleName RpaInstall Stop-RpaServices { }
    Mock -ModuleName RpaInstall Get-RpaUninstallFacts { @{ Accounts = @(); RunningSids = @(); UnknownProcesses = @() } }
    Mock -ModuleName RpaInstall Remove-RpaBrowserTemp { }
    Mock -ModuleName RpaInstall Unregister-RpaTask { }
    Mock -ModuleName RpaInstall Remove-NetFirewallRule { }
    Mock -ModuleName RpaInstall Remove-RpaProgramFiles { }
    Mock -ModuleName RpaInstall Remove-RpaSupervisor { }
    Mock -ModuleName RpaInstall Remove-RpaLsaSecret { }
    try { $result = Invoke-RpaUninstall -Plan @{ Refusals = @() } 6>$null } finally { $env:RPA_TEST_FILE = $null; $env:RPA_TEST_PATH = $null }
    Should -Invoke -ModuleName RpaInstall Remove-RpaSupervisor -Times $Removed -Exactly
    Should -Invoke -ModuleName RpaInstall Remove-RpaLsaSecret -Times 1 -Exactly -ParameterFilter { $Name -eq 'L$RpaRunnerBotPassword' }
    $result.HadChanges | Should -BeFalse
  }

  It 'takes an earlier bot user out of Remote Desktop Users when this installer put it there, and drops its record' {
    Mock -ModuleName RpaInstall Remove-RpaGroupMember { }
    $file = Join-Path $TestDrive 'change-of-user.json'
    $changes = @(New-UnattendedChanges)
    $run = @{ Layout = @{ InstallFile = $file }; Sid = 'S-1-5-21-1-2-3-1002'; Install = [ordered]@{ version = '0.0.0'; user = 'bot2'; mode = 'unattended'; signInChanges = $changes } }
    InModuleScope RpaInstall -Parameters @{ Run = $run } { Remove-RpaEarlierRemoteDesktopUsers $Run }
    Should -Invoke -ModuleName RpaInstall Remove-RpaGroupMember -Times 1 -Exactly -ParameterFilter { $Group -eq 'S-1-5-32-555' -and $Member -eq 'S-1-5-21-1-2-3-1001' }
    $kept = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json
    @($kept.signInChanges | Where-Object { $_.kind -eq 'group' }).Count | Should -Be 0
    @($kept.signInChanges).Count | Should -Be 5
    # The same user: nothing to take out.
    $run = @{ Layout = @{ InstallFile = $file }; Sid = 'S-1-5-21-1-2-3-1001'; Install = [ordered]@{ version = '0.0.0'; signInChanges = @(New-UnattendedChanges) } }
    InModuleScope RpaInstall -Parameters @{ Run = $run } { Remove-RpaEarlierRemoteDesktopUsers $Run }
    Should -Invoke -ModuleName RpaInstall Remove-RpaGroupMember -Times 1 -Exactly
  }

  It 'the wait for the first sign-in only warns, also when the connection helper cannot be loaded' {
    Mock -ModuleName RpaInstall Add-RpaProbeType { throw 'Unable to find type [RpaProbe].' }
    $run = @{ Account = @{ Display = 'rpa-runner' }; Layout = @{ SupervisorDir = (Join-Path $TestDrive 'no-supervisor') } }
    $warnings = @(InModuleScope RpaInstall -Parameters @{ Run = $run } { Wait-RpaFirstSignIn $Run 8765 6>$null 3>&1 })
    $warnings.Count | Should -Be 1
    "$($warnings[0])" | Should -BeLike 'The runner did not answer through the RPA Supervisor within * s (Unable to find type `[RpaProbe`].).*'
  }

  It 'the connection helper is compiled on its own, so that a window with the helpers of an earlier installer gets it' {
    InModuleScope RpaInstall {
      (Get-Command Add-RpaNativeTypes).Definition | Should -Not -Match 'RpaProbe'
      (Get-Command Add-RpaProbeType).Definition | Should -Match "if \('RpaProbe' -as \[type\]\) \{ return \}"
    }
  }

  # Add-RpaMoveTypes is reached only on the move from automatic sign-in to -Unattended, and a connection helper that
  # does not compile gives only a warning: both are compiled here, and on Windows the move's helpers are called once.
  It 'the helpers for the move to -Unattended and the connection helper compile' {
    InModuleScope RpaInstall { Add-RpaMoveTypes; Add-RpaProbeType }
    foreach ($name in 'RpaSessions', 'RpaLsaRead', 'RpaProbe') { $name -as [type] | Should -Not -BeNullOrEmpty -Because $name }
  }

  It 'the helpers for the move to -Unattended find no session of an unknown user and no LSA secret of an unknown name' -Skip:($env:OS -ne 'Windows_NT') {
    InModuleScope RpaInstall { Add-RpaMoveTypes }
    @([RpaSessions]::OfUser('NO-SUCH-DOMAIN', 'no-such-user')).Count | Should -Be 0
    $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $admin) { Set-ItResult -Skipped -Because 'reading an LSA secret needs an administrator'; return }
    [RpaLsaRead]::Read('L$RpaNotThere') | Should -BeNullOrEmpty
  }
}

Describe 'Registry values in install.json' {
  # What the registry holds (the .NET kind and data) goes into install.json as a type and a value, and comes back
  # from there as the same data.
  It 'keeps <Why> so that it comes back the same' -ForEach @(
    @{ Why = 'an empty string'; Kind = 'String'; Type = 'REG_SZ'; Data = ''; Value = '' }
    @{ Why = 'a string with spaces and quotes'; Kind = 'String'; Type = 'REG_SZ'; Data = 'say "hi" to C:\Program Files\x /d %PATH%'; Value = 'say "hi" to C:\Program Files\x /d %PATH%' }
    @{ Why = 'a string with variables'; Kind = 'ExpandString'; Type = 'REG_EXPAND_SZ'; Data = '%SystemRoot%\system32'; Value = '%SystemRoot%\system32' }
    @{ Why = 'the number 0'; Kind = 'DWord'; Type = 'REG_DWORD'; Data = 0; Value = '0' }
    @{ Why = 'the largest 32-bit number'; Kind = 'DWord'; Type = 'REG_DWORD'; Data = -1; Value = '4294967295' }
    @{ Why = 'the largest 64-bit number'; Kind = 'QWord'; Type = 'REG_QWORD'; Data = [long]-1; Value = '18446744073709551615' }
    @{ Why = 'a list of strings'; Kind = 'MultiString'; Type = 'REG_MULTI_SZ'; Data = [string[]]@('one', 'two words'); Value = @('one', 'two words') }
    @{ Why = 'a list of one string'; Kind = 'MultiString'; Type = 'REG_MULTI_SZ'; Data = [string[]]@('one'); Value = @('one') }
    @{ Why = 'an empty list'; Kind = 'MultiString'; Type = 'REG_MULTI_SZ'; Data = [string[]]@(); Value = @() }
    @{ Why = 'bytes'; Kind = 'Binary'; Type = 'REG_BINARY'; Data = [byte[]]@(0, 16, 255); Value = '0010FF' }
    @{ Why = 'no bytes'; Kind = 'Binary'; Type = 'REG_BINARY'; Data = [byte[]]@(); Value = '' }
    @{ Why = 'bytes without a type'; Kind = 'None'; Type = 'REG_NONE'; Data = [byte[]]@(7); Value = '07' }
  ) {
    $recorded = InModuleScope RpaInstall -Parameters @{ Kind = $Kind; Data = $Data } { ConvertFrom-RpaRegistryData $Kind $Data }
    $recorded.type | Should -BeExactly $Type
    @($recorded.value) | Should -BeExactly @($Value)

    # Through install.json and back.
    $record = New-Object psobject -Property ([ordered]@{ kind = 'registry'; existed = $true; type = $recorded.type; value = $recorded.value })
    $read = (ConvertTo-Json -InputObject @{ signInChanges = @($record) } -Depth 5 | ConvertFrom-Json).signInChanges[0]
    $back = InModuleScope RpaInstall -Parameters @{ Read = $read } { , (ConvertTo-RpaRegistryData $Read.type $Read.value) }
    , $back | Should -BeOfType $Data.GetType()
    @($back).Count | Should -Be @($Data).Count
    for ($i = 0; $i -lt @($Data).Count; $i++) { @($back)[$i] | Should -BeExactly @($Data)[$i] }
  }

  It 'refuses a kind of value it does not record, and names the value' {
    { InModuleScope RpaInstall { ConvertFrom-RpaRegistryData 'Unknown' $null 'HKLM\SOFTWARE\Example' 'A' } } |
      Should -Throw -ExpectedMessage 'HKLM\SOFTWARE\Example A is a registry value of the kind Unknown, which the installer does not record.'
    { InModuleScope RpaInstall { ConvertTo-RpaRegistryData 'REG_LINK' 'x' } } | Should -Throw -ExpectedMessage '*not a registry type the installer writes*'
  }

  # reg.exe gets no data when the data is an empty string (Windows PowerShell 5.1 leaves it out of the command line).
  It 'the module uses reg.exe only to load and unload a registry file' {
    $source = $script:ModuleSource
    $uses = @([regex]::Matches($source, "reg\.exe @\('(\w+)'") | ForEach-Object { $_.Groups[1].Value })
    $uses | Should -BeExactly @('load', 'unload')
    $source | Should -Not -Match "'reg(\.exe)?'"
  }

  It 'writes values to the real registry and puts back what was there: an empty string, quotes, a number, a list, nothing' -Skip:($env:OS -ne 'Windows_NT') {
    $key = 'HKU\{0}\Software\RpaInstallTest-{1}' -f [Security.Principal.WindowsIdentity]::GetCurrent().User.Value, [guid]::NewGuid().ToString('N')
    try {
      InModuleScope RpaInstall -Parameters @{ Key = $key } {
        $before = @(
          @{ Name = 'empty'; Type = 'REG_SZ'; Value = '' }
          @{ Name = 'quoted'; Type = 'REG_SZ'; Value = 'say "hi" to C:\Program Files\x /d' }
          @{ Name = 'number'; Type = 'REG_DWORD'; Value = '4294967295' }
          @{ Name = 'list'; Type = 'REG_MULTI_SZ'; Value = @('a b', 'c') }
        )
        foreach ($value in $before) { Set-RpaRegistryValue $Key $value.Name $value.Type $value.Value }
        # The records as install.json keeps them, read back from its text.
        $records = @($before.Name + 'missing' | ForEach-Object { New-Object psobject -Property (Get-RpaRegistryRecord $Key $_) })
        $records = @((ConvertTo-Json -InputObject @{ signInChanges = $records } -Depth 5 | ConvertFrom-Json).signInChanges)
        ($records | Where-Object { $_.name -eq 'empty' }).value | Should -BeExactly ''
        ($records | Where-Object { $_.name -eq 'missing' }).existed | Should -BeFalse

        foreach ($record in $records) { Set-RpaRegistryValue $Key $record.name 'REG_SZ' 'changed by the test' }
        foreach ($record in $records) { Restore-RpaSignInChange $record }

        foreach ($value in $before) {
          $now = Get-RpaRegistryRecord $Key $value.Name
          $now.existed | Should -BeTrue
          $now.type | Should -BeExactly $value.Type
          @($now.value) | Should -BeExactly @($value.Value)
        }
        (Get-RpaRegistryRecord $Key 'missing').existed | Should -BeFalse
      }
    } finally {
      Remove-Item -LiteralPath ('Registry::HKEY_USERS\' + $key.Substring(4)) -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

Describe 'New-RpaSecret' {
  It 'New-RpaSecret 48 gives 48 characters with an upper, a lower and a digit' {
    $secret = New-RpaSecret -Length 48
    $secret.Length | Should -Be 48
    ($secret -cmatch '[A-Z]') | Should -BeTrue
    ($secret -cmatch '[a-z]') | Should -BeTrue
    ($secret -cmatch '[0-9]') | Should -BeTrue
  }

  It 'uses only letters, digits, - and _, and no part of an account name Windows would refuse in a password' {
    foreach ($i in 1..20) {
      $secret = New-RpaSecret -Length 32
      ($secret -cmatch '^[A-Za-z0-9_-]{32}$') | Should -BeTrue
      ($secret -match 'rpa|runner|admin') | Should -BeFalse
    }
  }

  It 'gives a new value every time' {
    ((New-RpaSecret -Length 48) -ceq (New-RpaSecret -Length 48)) | Should -BeFalse
  }

  # PowerShell's module logging records the parameters of every command and what a pipeline hands to it.
  It 'sends no character of the secret through a pipeline or to a command' {
    $ast = (Get-Command New-RpaSecret).ScriptBlock.Ast
    @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.PipelineAst] -and $node.PipelineElements.Count -gt 1 }, $true)).Count | Should -Be 0
    $commands = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] }, $true) | ForEach-Object { $_.GetCommandName() })
    # Only the two empty arrays it fills.
    $commands | Should -BeExactly @('New-Object', 'New-Object')
  }

  It 'the module turns no plain text into a SecureString with a command' {
    $source = $script:ModuleSource
    $source | Should -Not -Match 'ConvertTo-SecureString'
    $source | Should -Not -Match 'AsPlainText'
  }
}

Describe 'Get-RpaAccount' {
  It 'takes a bare name, .\name and COMPUTER\name as a local user' {
    foreach ($user in 'rpa-runner', '.\rpa-runner', 'bot-pc\rpa-runner') {
      $account = Get-RpaAccount -User $user -ComputerName 'BOT-PC'
      $account.IsDomain | Should -BeFalse
      $account.Name | Should -BeExactly 'rpa-runner'
      $account.Qualified | Should -BeExactly 'BOT-PC\rpa-runner'
    }
  }

  It 'takes DOMAIN\name as a domain user' {
    $account = Get-RpaAccount -User 'CORP\svc-rpa' -ComputerName 'BOT-PC'
    $account.IsDomain | Should -BeTrue
    $account.Name | Should -BeExactly 'svc-rpa'
    $account.Domain | Should -BeExactly 'CORP'
    $account.Qualified | Should -BeExactly 'CORP\svc-rpa'
  }
}

# A domain user as the bot user: DOMAIN\name, which must exist, is never created or changed, and gets only what a run
# needs. CI has no domain: these are the decisions, from hand-made facts.
Describe 'A domain bot user' {
  It 'CORP\bot creates no user, with or without -Unattended, and through RPA Control too' {
    $facts = New-TestFacts @{ UserIsDomain = $true; UserExists = $true }
    foreach ($change in @(
        @{ User = 'CORP\bot'; UserPassword = New-TestPassword }
        @{ User = 'CORP\bot'; UserPassword = New-TestPassword; AutoSignIn = $true }
        @{ User = 'CORP\bot'; UserPassword = New-TestPassword; Unattended = $true }
        @{ User = 'CORP\bot'; UserPassword = New-TestPassword; Unattended = $true; AllowFrom = @(); WithBrowser = $false; ControlUrl = 'https://rpa.example.com'; EnrollmentTokenFile = 'C:\token.txt' })) {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters $change) -Facts $facts
      $plan.Refusals | Should -BeNullOrEmpty
      $plan.Steps | Should -Not -Contain 'create user'
      $plan.Steps.Count | Should -BeGreaterThan 0
    }
  }

  It 'refuses <User>, which is not DOMAIN\name as Windows signs a domain user in' -ForEach @(
    @{ User = 'bot@corp.example.com'; IsDomain = $false }
    @{ User = 'CORP\bot@corp'; IsDomain = $true }
    @{ User = 'corp.example.com\bot'; IsDomain = $true }
    @{ User = 'SIXTEENCHARSLONG\bot'; IsDomain = $true }
    @{ User = 'CORP\twenty-one-characters'; IsDomain = $true }
    @{ User = 'CORP\a\b'; IsDomain = $true }
    @{ User = 'CORP\'; IsDomain = $true }
    @{ User = 'CORP\bot:1'; IsDomain = $true }
  ) {
    $text = '{0} is not a user the installer takes: give a domain user as DOMAIN\name, with the domain''s short name (at most 15 characters, without a dot) and the user''s logon name (at most 20 characters), such as CORP\rpa-bot.' -f $User
    InModuleScope RpaInstall -Parameters @{ User = $User; IsDomain = $IsDomain } { Get-RpaUserNameRefusal $User $IsDomain } | Should -BeExactly $text
    $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = $User; UserPassword = New-TestPassword; Unattended = $true }) -Facts (New-TestFacts @{ UserIsDomain = $IsDomain; UserExists = $true })
    $plan.Refusals | Should -Contain $text
    $plan.Steps.Count | Should -Be 0
  }

  It 'takes <User>' -ForEach @(
    @{ User = 'CORP\bot'; IsDomain = $true }
    @{ User = 'FIFTEENCHARSLON\twenty-characters-ok'; IsDomain = $true }
    @{ User = 'rpa-runner'; IsDomain = $false }
  ) {
    InModuleScope RpaInstall -Parameters @{ User = $User; IsDomain = $IsDomain } { Get-RpaUserNameRefusal $User $IsDomain } | Should -BeNullOrEmpty
  }

  It 'a domain user goes into Remote Desktop Users by its name with its domain, recorded by SID, and into no other group' {
    $source = InModuleScope RpaInstall { ${function:Add-RpaRemoteDesktopUser}.ToString() }
    $source | Should -Match ([regex]::Escape('if ($Run.Account.IsDomain) { $member = $Run.Account.Qualified }'))
    $source | Should -Match ([regex]::Escape("Add-RpaSignInChange `$Run ([ordered]@{ kind = 'group'; key = `$script:RemoteDesktopUsers; name = `$Run.Sid; value = `$Run.Account.Display })"))
    # The only groups the installer adds anyone to: Remote Desktop Users (the bot user), and Users for a local user it
    # creates. Administrators never.
    $adds = [regex]::Matches($script:ModuleSource, 'Add-LocalGroupMember[^\r\n]*') | ForEach-Object { $_.Value }
    $adds | Should -BeExactly @(
      "Add-LocalGroupMember -SID 'S-1-5-32-545' -Member `$Account.Name -ErrorAction SilentlyContinue"
      'Add-LocalGroupMember -SID $script:RemoteDesktopUsers -Member $Run.Sid')
    (InModuleScope RpaInstall { $script:RemoteDesktopUsers }) | Should -BeExactly 'S-1-5-32-555'
  }

  # Uninstall takes back exactly what was granted: the records in install.json, each a change on this machine. A user
  # is removed only by the failed run that created it, and no account is ever changed: no domain account, no password.
  It 'the uninstall never deletes or changes a domain account' {
    $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ User = 'CORP\bot'; UserPassword = New-TestPassword; Unattended = $true }) -Facts (New-TestFacts @{ UserIsDomain = $true; UserExists = $true })
    $plan.Steps | Should -Not -Contain 'create user'
    # Only the step 'create user' marks a user as created, and only a created user is removed.
    ([regex]::Matches($script:ModuleSource, '\$run\.CreatedUser = \$true')).Count | Should -Be 1
    $script:ModuleSource | Should -Match ([regex]::Escape("'create user' {`n          `$run.Password = New-RpaUser `$account `$run.Password`n          `$run.CreatedUser = `$true"))
    ([regex]::Matches($script:ModuleSource, '(?m)^\s*Remove-LocalUser ')).Count | Should -Be 1
    ([regex]::Matches($script:ModuleSource, '(?m)^\s*try \{ Remove-RpaUser |^\s*Remove-RpaUser ')).Count | Should -Be 1
    $script:ModuleSource | Should -Match ([regex]::Escape("if (`$Run.CreatedUser) {`n    # The RPA Supervisor signed the user in during the run."))
    $script:ModuleSource | Should -Match ([regex]::Escape('$createUser = -not $Facts.UserExists -and -not $Facts.UserIsDomain'))
    foreach ($change in 'Set-LocalUser', 'Disable-LocalUser', 'Rename-LocalUser', 'Set-ADAccountPassword', 'Set-ADUser', 'Remove-ADUser', 'LDAP://', '.SetPassword(', '.ChangePassword(', 'Unlock-ADAccount') {
      $script:ModuleSource | Should -Not -Match ([regex]::Escape($change))
    }
    # A domain user's membership in Remote Desktop Users goes by its SID, from the local group only.
    Mock -ModuleName RpaInstall Remove-RpaGroupMember { }
    $record = New-Object psobject -Property ([ordered]@{ kind = 'group'; key = 'S-1-5-32-555'; name = 'S-1-5-21-9-8-7-1105'; value = 'CORP\bot' })
    InModuleScope RpaInstall -Parameters @{ Record = $record } { Restore-RpaSignInChange $Record }
    Should -Invoke -ModuleName RpaInstall Remove-RpaGroupMember -Times 1 -Exactly -ParameterFilter { $Group -eq 'S-1-5-32-555' -and $Member -eq 'S-1-5-21-9-8-7-1105' }
  }
}

# rpa set-password: a new password of the bot user, stored where the install keeps it, after one check by Windows.
Describe 'rpa set-password' {
  BeforeAll {
    # An install folder (install.json, install.log), the supervisor's folder and, as on a machine enrolled with RPA
    # Control, connection.json with the name of its machine key.
    function New-PasswordLayout([hashtable]$Install, [string]$State) {
      $dir = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
      $layout = @{ InstallDir = (Join-Path $dir 'RPA Runner'); DataDir = (Join-Path $dir 'data') }
      $layout.InstallFile = Join-Path $layout.InstallDir 'install.json'
      $layout.SupervisorDir = Join-Path $layout.DataDir 'supervisor'
      New-Item -ItemType Directory -Force -Path $layout.InstallDir, $layout.SupervisorDir | Out-Null
      if ($Install) { [IO.File]::WriteAllText($layout.InstallFile, ($Install | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false)) }
      if ($State) { [IO.File]::WriteAllText((Join-Path $layout.SupervisorDir 'supervisor-state.json'), $State) }
      [IO.File]::WriteAllText((Join-Path $layout.DataDir 'connection.json'), '{"url":"https://rpa.example.com","machineId":"m-1","keyName":"rpa-machine-1"}')
      $layout
    }
    function Get-FileBytes([hashtable]$Layout) {
      @($Layout.InstallFile, (Join-Path $Layout.DataDir 'connection.json')) | ForEach-Object { [Convert]::ToBase64String([IO.File]::ReadAllBytes($_)) }
    }
    $script:Blocked = '{"sessionId":null,"lastFailure":"WrongPassword: Windows refused the password of CORP\\bot. No further sign-in is tried until the RPA Supervisor service is restarted."}'
    $script:DomainUnattended = @{ version = '0.3.0'; user = 'CORP\bot'; mode = 'unattended'; autoSignIn = $false; runnerPort = 8765 }
  }

  BeforeEach {
    Mock -ModuleName RpaInstall Test-RpaAccountPassword { @{ Code = 0; Reason = 'The operation completed successfully.' } }
    Mock -ModuleName RpaInstall Save-RpaLsaSecret { }
    Mock -ModuleName RpaInstall Restart-RpaSupervisorService { }
    # What would make a new machine key or enroll again.
    Mock -ModuleName RpaInstall Invoke-RpaSupervisorProgram { throw 'not expected' }
    Mock -ModuleName RpaInstall Invoke-RpaEnrollment { throw 'not expected' }
  }

  It 'stores an accepted password for the RPA Supervisor, checked once, and leaves install.json and the machine key alone' {
    $password = New-MadeUpPassword
    $layout = New-PasswordLayout $script:DomainUnattended
    $before = Get-FileBytes $layout
    $result = Set-RpaBotPassword -Layout $layout -Password $password.Secure
    $result.Code | Should -Be 0
    $result.Lines | Should -BeExactly @(
      'Windows accepted the new password of CORP\bot (checked once).'
      'It is stored for the RPA Supervisor, which signs CORP\bot in with it from its next sign-in on; a run in progress goes on.'
      'Nothing else changed: install.json, the tokens and, on a machine enrolled with RPA Control, its machine key and enrollment stay as they are.')
    Should -Invoke -ModuleName RpaInstall Test-RpaAccountPassword -Times 1 -Exactly -ParameterFilter { $Account.IsDomain -and $Account.Domain -eq 'CORP' -and $Account.Name -eq 'bot' }
    Should -Invoke -ModuleName RpaInstall Save-RpaLsaSecret -Times 1 -Exactly
    Should -Invoke -ModuleName RpaInstall Save-RpaLsaSecret -Times 1 -Exactly -ParameterFilter { $Name -eq 'L$RpaRunnerBotPassword' }
    Should -Invoke -ModuleName RpaInstall Restart-RpaSupervisorService -Times 0 -Exactly
    Should -Invoke -ModuleName RpaInstall Invoke-RpaSupervisorProgram -Times 0 -Exactly
    Should -Invoke -ModuleName RpaInstall Invoke-RpaEnrollment -Times 0 -Exactly
    Get-FileBytes $layout | Should -BeExactly $before
    $log = [IO.File]::ReadAllText((Join-Path $layout.InstallDir 'install.log'))
    $log | Should -Match ([regex]::Escape('rpa set-password: Windows accepted a new password of CORP\bot (checked once); stored for the RPA Supervisor.'))
    $log | Should -Not -Match ([regex]::Escape($password.Text))
    ($result.Lines -join "`n") | Should -Not -Match ([regex]::Escape($password.Text))
  }

  It 'stores it for automatic sign-in as well when the install has it, and only there without -Unattended' {
    $password = New-MadeUpPassword
    $layout = New-PasswordLayout @{ version = '0.3.0'; user = 'rpa-runner'; mode = 'signedIn'; autoSignIn = $true }
    $result = Set-RpaBotPassword -Layout $layout -Password $password.Secure
    $result.Code | Should -Be 0
    Should -Invoke -ModuleName RpaInstall Save-RpaLsaSecret -Times 1 -Exactly
    Should -Invoke -ModuleName RpaInstall Save-RpaLsaSecret -Times 1 -Exactly -ParameterFilter { $Name -eq 'DefaultPassword' }
    $result.Lines | Should -Contain 'It is stored for automatic sign-in, which Windows uses at the next start of this machine.'
    [IO.File]::ReadAllText((Join-Path $layout.InstallDir 'install.log')) | Should -Not -Match ([regex]::Escape($password.Text))
  }

  It 'a password Windows does not accept is tried once, not stored, and not retried; the log has no password' {
    Mock -ModuleName RpaInstall Test-RpaAccountPassword { @{ Code = 1326; Reason = 'The user name or password is incorrect.' } }
    $password = New-MadeUpPassword
    $layout = New-PasswordLayout $script:DomainUnattended $script:Blocked
    $before = Get-FileBytes $layout
    $result = Set-RpaBotPassword -Layout $layout -Password $password.Secure
    $result.Code | Should -Be 1
    $result.Lines | Should -BeExactly @('Windows did not accept the password given for CORP\bot: the user name or password is incorrect. It was tried once and is not stored; the password stored before stays. Check it and run rpa set-password again: each wrong try counts towards the lockout of CORP\bot.')
    Should -Invoke -ModuleName RpaInstall Test-RpaAccountPassword -Times 1 -Exactly
    Should -Invoke -ModuleName RpaInstall Save-RpaLsaSecret -Times 0 -Exactly
    # A blocked supervisor stays blocked: a restart would try the old password again.
    Should -Invoke -ModuleName RpaInstall Restart-RpaSupervisorService -Times 0 -Exactly
    Get-FileBytes $layout | Should -BeExactly $before
    $log = [IO.File]::ReadAllText((Join-Path $layout.InstallDir 'install.log'))
    $log | Should -Match ([regex]::Escape('rpa set-password: Windows did not accept the password given for CORP\bot (tried once, code 1326); nothing was stored.'))
    $log | Should -Not -Match ([regex]::Escape($password.Text))
  }

  It 'restarts the RPA Supervisor only when it had stopped signing the bot user in' {
    $password = New-MadeUpPassword
    $layout = New-PasswordLayout $script:DomainUnattended $script:Blocked
    $result = Set-RpaBotPassword -Layout $layout -Password $password.Secure
    $result.Code | Should -Be 0
    Should -Invoke -ModuleName RpaInstall Restart-RpaSupervisorService -Times 1 -Exactly
    $result.Lines | Should -Contain 'The RPA Supervisor had stopped signing CORP\bot in after Windows refused the password it had. It was restarted, and signs CORP\bot in again.'
    [IO.File]::ReadAllText((Join-Path $layout.InstallDir 'install.log')) | Should -Match ([regex]::Escape('stored for the RPA Supervisor, which was restarted.'))

    $layout = New-PasswordLayout $script:DomainUnattended '{"sessionId":3,"lastFailure":null}'
    Set-RpaBotPassword -Layout $layout -Password $password.Secure | Out-Null
    Should -Invoke -ModuleName RpaInstall Restart-RpaSupervisorService -Times 1 -Exactly
  }

  It 'checks nothing and stores nothing for an install that keeps no password, or none at all' {
    $password = New-MadeUpPassword
    $layout = New-PasswordLayout @{ version = '0.3.0'; user = 'rpa-runner'; mode = 'signedIn'; autoSignIn = $false }
    $result = Set-RpaBotPassword -Layout $layout -Password $password.Secure
    $result | Should -Not -BeNullOrEmpty
    $result.Code | Should -Be 1
    $result.Lines | Should -BeExactly @('This install keeps no password of rpa-runner: a person signs rpa-runner in. rpa set-password is for an install with -Unattended (the RPA Supervisor signs the bot user in) or -AutoSignIn. Nothing was changed.')
    $layout = New-PasswordLayout $null
    (Set-RpaBotPassword -Layout $layout -Password $password.Secure).Lines | Should -BeExactly @(('RPA is not installed here: {0} cannot be read. Nothing was changed.' -f $layout.InstallFile))
    Should -Invoke -ModuleName RpaInstall Test-RpaAccountPassword -Times 0 -Exactly
    Should -Invoke -ModuleName RpaInstall Save-RpaLsaSecret -Times 0 -Exactly
  }

  It 'says what Windows said for any other answer, and stores nothing' -ForEach @(
    @{ Code = 1909; Reason = 'The referenced account is currently locked out and may not be logged on to.' }
    @{ Code = 1311; Reason = 'There are currently no logon servers available to service the logon request.' }
  ) {
    $check = InModuleScope RpaInstall -Parameters @{ Code = $Code; Reason = $Reason } { Get-RpaPasswordCheck $Code 'CORP\bot' $Reason }
    $check.Accepted | Should -BeFalse
    $check.Text | Should -BeExactly ('Windows cannot sign CORP\bot in with the password given: {0} It was tried once and is not stored; the password stored before stays.' -f $Reason)
  }

  It 'takes 1385 (this kind of logon is not granted) as a right password' {
    (InModuleScope RpaInstall { Get-RpaPasswordCheck 1385 'CORP\bot' 'Logon failure: the user has not been granted the requested logon type at this computer.' }).Accepted | Should -BeTrue
  }

  It 'tries the password with one call of the check, and the check itself does not retry' {
    $function = InModuleScope RpaInstall { ${function:Set-RpaBotPassword} }
    @($function.Ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Test-RpaAccountPassword' }, $true)).Count | Should -Be 1
    # Its only loop is the one over the secrets to store: no loop holds the check.
    $loops = @($function.Ast.FindAll({ param($node) $node -is [Management.Automation.Language.LoopStatementAst] }, $true))
    $loops.Count | Should -Be 1
    $loops[0].Extent.Text | Should -Not -Match 'Test-RpaAccountPassword'
    (InModuleScope RpaInstall { ${function:Test-RpaAccountPassword}.ToString() }) | Should -Match ([regex]::Escape('[RpaAccounts]::CheckPassword($domain, $Account.Name, $Password)'))
  }

  It 'the sentence it looks for in the state file is the one the supervisor writes, and the one rpa status looks for' {
    $sentence = InModuleScope RpaInstall { $script:SupervisorBlocked }
    Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../../runner/src/Rpa.Supervisor.Core/SessionManager.cs') | Should -Match ([regex]::Escape($sentence))
    Get-Content -Raw -LiteralPath (Join-Path (Join-Path $script:InstallerDir 'scripts') 'Show-RpaConnection.ps1') | Should -Match ([regex]::Escape("`$failure.Contains('$sentence')"))
  }
}

# What Install-Rpa.ps1 says when it has finished: 'RPA is installed.', what is installed in three lines, then one Next
# block. Where everything is goes to the install log. The Connection Line follows an unattended install, with its token
# only after a yes at a console.
Describe "The installer's ending" {
  BeforeAll {
    $script:Layout = @{
      InstallDir = 'C:\Program Files\RPA Runner'; DataDir = $script:DataDir
      SupervisorDir = "$($script:DataDir)\supervisor"; InstallFile = 'C:\Program Files\RPA Runner\install.json'
    }
    $script:Rpa = 'C:\Program Files\RPA Runner\rpa.cmd'
    $script:Log = 'C:\Program Files\RPA Runner\install.log'
    $script:Question = 'Show the Connection Line now, to paste into the setup command? (y/N)'
    $script:FirstNext = "Next: in n8n, run the setup command and paste this machine's Connection Line into it."
    # The ending of a plan made from these parameters and facts, as Install-Rpa.ps1 gets it.
    function Get-TestEnding([hashtable]$Change = @{}, $Facts = (New-TestFacts), [bool]$Console = $true) {
      $merged = @{ WithBrowser = $false }
      foreach ($key in $Change.Keys) { $merged[$key] = $Change[$key] }
      $parameters = New-TestParameters $merged
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts $Facts
      $plan.Refusals | Should -BeNullOrEmpty
      Get-RpaInstallEnding -Plan $plan -Parameters $parameters -Layout $script:Layout -Console $Console
    }
  }

  It 'after an unattended first install: what is installed in three lines, then Next, and the line is offered' {
    $ending = Get-TestEnding
    $ending.Lines | Should -BeExactly @(
      '  The runner runs as rpa-runner. Nobody needs to be signed in: the RPA Supervisor signs rpa-runner in for each run.'
      '  Firewall:  inbound TCP 8765 is open to 10.0.0.5 (rule RPA-Runner-In)'
      ('  Where everything is, and what changed: {0}' -f $script:Log)
      ''
      $script:FirstNext
    )
    $ending.Line | Should -BeTrue
    $ending.Ask | Should -BeTrue
    $ending.Question | Should -BeExactly $script:Question
    $ending.Caveat | Should -BeExactly "Close this window after you paste it, or run Clear-Host: a PowerShell transcript, or a run-command tool's history, keeps what the window shows."
    $ending.LogFile | Should -BeExactly $script:Log
  }

  It 'with the browser names both programs, both ports and both lines' {
    $ending = Get-TestEnding @{ WithBrowser = $true }
    $ending.Lines[0] | Should -BeExactly '  The runner and the browser run as rpa-runner. Nobody needs to be signed in: the RPA Supervisor signs rpa-runner in for each run.'
    $ending.Lines[1] | Should -BeExactly '  Firewall:  inbound TCP 8765 and 3000 are open to 10.0.0.5 (rules RPA-Runner-In and RPA-Browser-In)'
    $ending.Lines[-1] | Should -BeExactly "Next: in n8n, run the setup command and paste the runner's Connection Line into it, and the browser's into an RPA Browser credential."
    $ending.Question | Should -BeExactly 'Show the Connection Lines now, to paste into the setup command and the RPA Browser credential? (y/N)'
    $ending.Caveat | Should -BeExactly "Close this window after you paste them, or run Clear-Host: a PowerShell transcript, or a run-command tool's history, keeps what the window shows."
  }

  # The line then follows with its token hidden, and the command that shows it, as rpa connection prints it.
  It 'asks nothing when <Why>' -ForEach @(
    @{ Why = '-Force is given'; Change = @{ Force = $true }; Console = $true }
    @{ Why = '-Unattended is given'; Change = @{ Unattended = $true; UnattendedGiven = $true }; Console = $true }
    @{ Why = 'there is no console (a remote command, or output read by a program)'; Change = @{}; Console = $false }
  ) {
    $ending = Get-TestEnding $Change -Console $Console
    $ending.Line | Should -BeTrue
    $ending.Ask | Should -BeFalse
  }

  It 'after a plain upgrade of an unattended install offers no line: n8n keeps the one it has' {
    $ending = Get-TestEnding @{} (New-UnattendedFacts @{ InstalledBrowser = $false; InstalledBrowserPort = $null })
    $ending.Line | Should -BeFalse
    $ending.Lines[-1] | Should -BeExactly ('Next: nothing in n8n, which keeps its Connection Line. To print it again: & "{0}" connection -ShowTokens' -f $script:Rpa)
  }

  It 'after a change of user says that the tokens are new, then offers the new line' {
    $facts = New-UnattendedFacts @{ InstalledUser = 'old-bot'; InstalledForUser = $false; InstalledBrowser = $false; InstalledBrowserPort = $null; UserExists = $true; UserSid = 'S-1-5-21-1-2-3-1002' }
    $ending = Get-TestEnding @{ Force = $true; UserPassword = (New-TestPassword) } $facts
    $ending.Lines | Should -Contain 'The runner token is new and the browser token is removed: the earlier bot user could read them.'
    $ending.Lines[-1] | Should -BeExactly $script:FirstNext
    $ending.Line | Should -BeTrue
  }

  It 'after an install a person signs in to: sign in, then the one command, with the token' {
    $ending = Get-TestEnding @{ UserPassword = (New-TestPassword) }
    $ending.Lines | Should -BeExactly @(
      '  The runner runs as rpa-runner, while rpa-runner is signed in.'
      '  Firewall:  inbound TCP 8765 is open to 10.0.0.5 (rule RPA-Runner-In)'
      ('  Where everything is, and what changed: {0}' -f $script:Log)
      ''
      'Next: sign in as rpa-runner (if rpa-runner is signed in already, sign out first). Then, in an administrator PowerShell, run:'
      ('  & "{0}" connection -ShowTokens' -f $script:Rpa)
    )
    $ending.Line | Should -BeFalse
  }

  It 'after an install with automatic sign-in: restart, then the one command, with the token' {
    $ending = Get-TestEnding @{ AutoSignIn = $true }
    $ending.Lines[0] | Should -BeExactly '  The runner runs as rpa-runner. Automatic sign-in is on: Windows signs rpa-runner in at every start.'
    $ending.Lines[-2] | Should -BeExactly 'Next: restart this machine now (Restart-Computer): Windows then signs rpa-runner in and starts the runner. About a minute after its desktop shows, in an administrator PowerShell, run:'
    $ending.Lines[-1] | Should -BeExactly ('  & "{0}" connection -ShowTokens' -f $script:Rpa)
    $ending.Line | Should -BeFalse
  }

  It 'after an install that dials out to RPA Control: no Connection Line, no inbound rule, and where to see the machine' {
    $ending = Get-TestEnding @{ AllowFrom = @(); ControlUrl = 'https://rpa.example.com'; EnrollmentTokenFile = 'C:\token.txt' }
    $ending.Lines | Should -BeExactly @(
      '  The runner runs as rpa-runner. Nobody needs to be signed in: the RPA Supervisor signs rpa-runner in for each run.'
      '  Firewall:  no inbound rule: this machine dials out to RPA Control, and the runner listens on 127.0.0.1 only'
      ('  Where everything is, and what changed: {0}' -f $script:Log)
      ''
      "Next: on RPA Control's side, control machines lists this machine; it shows as online once it has connected."
      '  In n8n, run its desktop steps with Desktop Connection: Through RPA Control.'
    )
    $ending.Line | Should -BeFalse
    $ending.Ask | Should -BeFalse
    $ending.Details | Should -Contain '  RPA Control: https://rpa.example.com (settings in C:\ProgramData\RPA Runner\connection.json)'
    $ending.Details | Should -Contain '  Service:   RPA Supervisor dials out to RPA Control, signs rpa-runner in for each run and out 15 s after it;'
    ($ending.Details -join "`n") | Should -Not -Match 'RPA-Runner-In|when n8n connects'
  }

  It 'says the firewall in one line: <Why>' -ForEach @(
    @{ Why = '-NoFirewall'; Change = @{ NoFirewall = $true; AllowFrom = @() }; Expected = '  Firewall:  not changed (-NoFirewall)' }
    @{ Why = 'any address'; Change = @{ AllowFrom = @(); AllowFromAnyAddress = $true; IncludePublicNetwork = $true }; Expected = '  Firewall:  inbound TCP 8765 is open to any address (rule RPA-Runner-In)' }
  ) {
    (Get-TestEnding $Change).Lines[1] | Should -BeExactly $Expected
  }

  It 'keeps for the install log what the window said before: where everything is, the service, the firewall and how to remove it' {
    $ending = Get-TestEnding
    $ending.Details | Should -BeExactly @(
      '  Programs:  C:\Program Files\RPA Runner'
      '  Data:      C:\ProgramData\RPA Runner (policy.json, the token, the certificate, logs)'
      '  Policy:    C:\ProgramData\RPA Runner\policy.json'
      '             It is new and allows no app. Change it with C:\Program Files\RPA Runner\runner\RpaPolicy.exe'
      '  Task:      \RPA\RPA Runner starts when rpa-runner signs in'
      '  Service:   RPA Supervisor signs rpa-runner in when n8n connects, and out 15 s after the last connection;'
      '             its log is C:\ProgramData\RPA Runner\supervisor\supervisor.log'
      '  Firewall:  inbound TCP 8765 is open to 10.0.0.5 (rule RPA-Runner-In)'
      '             for the RPA Supervisor'
      '             on Domain, Private and Public networks'
      '  Remove:    C:\Program Files\RPA Runner\Uninstall-Rpa.ps1'
      'The installer signed rpa-runner in once, to check the runner; that session ends by itself 15 s after the check (the idle time).'
      ('For how the supervisor is doing: & "{0}" status' -f $script:Rpa)
      'While someone is signed in as rpa-runner, runs are refused: sign rpa-runner out after looking at something.'
    )
  }

  It 'names no secret and no browser in what an install without the browser says' {
    $password = New-MadeUpPassword
    $ending = Get-TestEnding @{ UserPassword = $password.Secure }
    $all = (@($ending.Lines) + @($ending.Details) + $ending.Question + $ending.Caveat) -join "`n"
    $all.Contains($password.Text) | Should -BeFalse
    $all | Should -Not -Match '(?i)browser|3000'
  }

  Context 'the answer to the question' {
    It 'shows the token for <Answer>' -ForEach @(@{ Answer = 'y' }, @{ Answer = 'Y' }, @{ Answer = 'yes' }, @{ Answer = ' YES ' }, @{ Answer = "y`r" }, @{ Answer = "yes`r`n" }) {
      $script:Asked = $null
      Read-RpaYes $script:Question { param($Prompt) $script:Asked = $Prompt; $Answer } | Should -BeTrue
      $script:Asked | Should -BeExactly $script:Question
    }

    It 'keeps the token hidden for <Why>' -ForEach @(
      @{ Why = 'Enter'; Answer = '' }, @{ Why = 'n'; Answer = 'n' }, @{ Why = 'no'; Answer = 'no' }, @{ Why = 'yes and more'; Answer = 'yes please' }
      @{ Why = 'YES on two lines'; Answer = "y`r`nes" }
    ) {
      Read-RpaYes $script:Question { $Answer } | Should -BeFalse
    }

    It 'keeps the token hidden when the host cannot ask' {
      Read-RpaYes $script:Question { throw 'The host does not support reading from the console.' } | Should -BeFalse
    }
  }

  Context 'the install log' {
    It 'holds the time, the version, the notice, the steps and what the window said before, with Windows line ends' {
      $parameters = New-TestParameters @{ WithBrowser = $false }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
      $time = [DateTimeOffset]::new(2026, 11, 16, 10, 15, 30, [TimeSpan]::FromHours(1))
      $text = Get-RpaInstallLog -Plan $plan -Version '0.3.0' -Time $time -Details @('  Programs:  C:\x')
      $text.EndsWith("`r`n`r`n") | Should -BeTrue
      $text.Replace("`r`n", '').Contains("`n") | Should -BeFalse
      $lines = $text -split "`r`n"
      $lines[0] | Should -BeExactly '2026-11-16 10:15:30 +01:00 Install-Rpa.ps1 0.3.0: installed'
      $lines | Should -Contain $plan.Notice[0]
      $at = [array]::IndexOf($lines, 'Steps:')
      $at | Should -BeGreaterThan 0
      $lines[($at + 1)..($at + $plan.Steps.Count)] | Should -BeExactly @($plan.Steps | ForEach-Object { "  $_" })
      $lines[$at + $plan.Steps.Count + 1] | Should -BeExactly '  Programs:  C:\x'
    }

    It 'after an upgrade says upgraded' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false }) -Facts (New-UnattendedFacts @{ InstalledBrowser = $false; InstalledBrowserPort = $null })
      $text = Get-RpaInstallLog -Plan $plan -Version '0.3.0' -Time ([DateTimeOffset]::UtcNow) -Details @()
      ($text -split "`r`n")[0] | Should -Match ' Install-Rpa\.ps1 0\.3\.0: upgraded$'
    }

    It 'after a failed step holds the steps up to that one and why it failed' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false }) -Facts (New-TestFacts)
      $text = Get-RpaInstallLog -Plan $plan -Version '0.3.0' -Time ([DateTimeOffset]::UtcNow) -Failure 'The step "write token" failed: Access is denied.' -FailedStep 'write token'
      $lines = $text -split "`r`n"
      $lines[0] | Should -Match ' Install-Rpa\.ps1 0\.3\.0: failed$'
      $at = [array]::IndexOf($lines, 'Steps:')
      $done = [array]::IndexOf($plan.Steps, 'write token')
      $lines[($at + 1)..($at + $done + 1)] | Should -BeExactly @($plan.Steps[0..$done] | ForEach-Object { "  $_" })
      $lines[$at + $done + 2] | Should -BeExactly 'The step "write token" failed: Access is denied.'
      $text | Should -Not -Match 'register the supervisor service'
    }

    It 'after a failure before the first step lists no step' {
      $plan = Get-RpaInstallPlan -Parameters (New-TestParameters @{ WithBrowser = $false }) -Facts (New-TestFacts)
      $lines = (Get-RpaInstallLog -Plan $plan -Version '0.3.0' -Time ([DateTimeOffset]::UtcNow) -Failure 'runner\RpaRunner.exe is missing.' -FailedStep '') -split "`r`n"
      $at = [array]::IndexOf($lines, 'Steps:')
      $lines[$at + 1] | Should -BeExactly 'runner\RpaRunner.exe is missing.'
    }
  }

  # Install-Rpa.ps1 itself runs only on Windows: what it does with the ending is read from its text, as a Windows
  # checkout has it (CRLF) and as this one has it.
  Context 'in Install-Rpa.ps1, with <Ends> line ends' -ForEach @(@{ Ends = 'Unix' }, @{ Ends = 'Windows' }) {
    BeforeAll {
      $text = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')) -replace "`r`n", "`n"
      if ($Ends -eq 'Windows') { $text = $text -replace "`n", "`r`n" }
      $script:Closing = ($text.Substring($text.IndexOf("Write-Host 'RPA is installed.'"))) -replace "`r`n", "`n"
      $script:Whole = $text -replace "`r`n", "`n"
    }

    It 'says RPA is installed, then the lines of the ending, then the line' {
      $script:Closing | Should -Match ([regex]::Escape("Write-Host 'RPA is installed.'`nforeach (`$line in `$ending.Lines) { Write-Host `$line }`nif (`$ending.Line) {"))
    }

    It 'shows the token only after a yes to the question it asked, and then says to close the window' {
      $script:Closing | Should -Match ([regex]::Escape('$tokens = $ending.Ask -and (Read-RpaYes $ending.Question { param($Prompt) Read-Host $Prompt })'))
      $script:Closing | Should -Match ([regex]::Escape("try { & (Join-Path (Join-Path `$layout.InstallDir 'scripts') 'Show-RpaConnection.ps1') -Short -ShowTokens:`$tokens | Out-Host }"))
      $script:Closing | Should -Match ([regex]::Escape('if ($tokens) { Write-Host $ending.Caveat }'))
      @([regex]::Matches($script:Whole, 'ShowTokens:')).Count | Should -Be 1
      @([regex]::Matches($script:Whole, 'Read-RpaYes')).Count | Should -Be 1
    }

    It 'asks at a console only: input and output not redirected' {
      $script:Whole | Should -Match ([regex]::Escape('$console = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected'))
      $script:Whole | Should -Match ([regex]::Escape('$ending = Get-RpaInstallEnding -Plan $plan -Parameters $parameters -Layout $layout -Console $console'))
    }

    It 'shows the steps as one progress line at a console, and as lines elsewhere' {
      $script:Whole | Should -Match ([regex]::Escape('$parameters.Progress = $console'))
      $script:Whole.IndexOf('$parameters.Progress = $console') | Should -BeLessThan $script:Whole.IndexOf('Invoke-RpaInstallPlan -Plan $plan')
    }

    It 'adds this run to the install log before the ending, and after a failed step' {
      $script:Closing | Should -Not -Match 'Add-RpaInstallLog'
      $logged = $script:Whole.IndexOf('Add-RpaInstallLog $layout (Get-RpaInstallLog -Plan $plan -Version $version -Time ([DateTimeOffset]::Now) -Details $ending.Details)')
      $logged | Should -BeGreaterThan $script:Whole.IndexOf('Invoke-RpaInstallPlan -Plan $plan')
      $logged | Should -BeLessThan $script:Whole.IndexOf("Write-Host 'RPA is installed.'")
      $failed = $script:Whole.IndexOf("-Failure `$_.Exception.Message -FailedStep ([string]`$_.Exception.Data['Step'])")
      $failed | Should -BeGreaterThan $script:Whole.IndexOf('Invoke-RpaInstallPlan -Plan $plan')
      $failed | Should -BeLessThan $script:Whole.IndexOf("Write-Host 'RPA is installed.'")
    }

    It 'says RPA is installed once, as its own line (the cloud module reads it)' {
      @([regex]::Matches($script:Whole, "(?m)^Write-Host 'RPA is installed\.'$")).Count | Should -Be 1
    }
  }

  Context 'Add-RpaInstallLog' {
    It 'adds to install.log in the install folder and keeps what is there' {
      $folder = Join-Path $TestDrive 'install-folder'
      New-Item -ItemType Directory -Path $folder | Out-Null
      Add-RpaInstallLog @{ InstallDir = $folder } "first`r`n"
      Add-RpaInstallLog @{ InstallDir = $folder } "second`r`n"
      [IO.File]::ReadAllText((Join-Path $folder 'install.log')) | Should -BeExactly "first`r`nsecond`r`n"
    }

    It 'writes nothing when the install folder is not there' {
      $folder = Join-Path $TestDrive 'no-folder'
      Add-RpaInstallLog @{ InstallDir = $folder } "text`r`n"
      Test-Path -LiteralPath $folder | Should -BeFalse
    }

    # The rule of every log of the package: rotated at 50 MiB, two older files kept.
    It 'rotates install.log at 50 MiB into install.1.log and install.2.log' {
      $folder = Join-Path $TestDrive 'install-rotated'
      New-Item -ItemType Directory -Path $folder | Out-Null
      $log = Join-Path $folder 'install.log'
      [IO.File]::WriteAllText((Join-Path $folder 'install.2.log'), "oldest`r`n")
      [IO.File]::WriteAllText((Join-Path $folder 'install.1.log'), "older`r`n")
      $stream = [IO.File]::Create($log)
      try { $stream.SetLength(50MB - 6) } finally { $stream.Dispose() }
      # Exactly 50 MiB: no rotation yet. The next text would pass it.
      Add-RpaInstallLog @{ InstallDir = $folder } "fits`r`n"
      Add-RpaInstallLog @{ InstallDir = $folder } "next`r`n"
      (Get-Item -LiteralPath (Join-Path $folder 'install.1.log')).Length | Should -Be (50MB)
      [IO.File]::ReadAllText((Join-Path $folder 'install.2.log')) | Should -BeExactly "older`r`n"
      [IO.File]::ReadAllText($log) | Should -BeExactly "next`r`n"
      Test-Path -LiteralPath (Join-Path $folder 'install.3.log') | Should -BeFalse
    }
  }

  It 'Invoke-RpaInstallPlan names each step as a line, or with -Progress as one progress line, and says which step failed' {
    $function = $script:ModuleSource.Substring($script:ModuleSource.IndexOf('function Invoke-RpaInstallPlan {'))
    $function | Should -Match ([regex]::Escape("if (`$Parameters.Progress) { Write-RpaStepProgress `$activity `$step `$done `$steps.Count }`n    else { Write-Host ('  {0}' -f `$step) }"))
    $function | Should -Match ([regex]::Escape("`$failure.Data['Step'] = `$step"))
  }
}

Describe 'Show-RpaConnection.ps1' {
  BeforeAll {
    # A made-up install: <root>/install (install.json, scripts/) and <root>/data/RPA Runner (the log, the certificate,
    # the tokens). The runner port is listening, the browser port is not. Every key, certificate and token is made here.
    $script:Root = Join-Path ([IO.Path]::GetTempPath()) ('rpa-show-' + [guid]::NewGuid().ToString('N'))
    $script:MadeUpInstall = Join-Path $script:Root 'install'
    $scriptsDir = Join-Path $script:MadeUpInstall 'scripts'
    $script:MadeUpData = Join-Path (Join-Path $script:Root 'data') 'RPA Runner'
    $script:LogDir = Join-Path $script:MadeUpData 'logs'
    New-Item -ItemType Directory -Force -Path $scriptsDir, $script:LogDir | Out-Null
    Copy-Item -LiteralPath (Join-Path (Join-Path $script:InstallerDir 'scripts') 'Show-RpaConnection.ps1') -Destination $scriptsDir
    $script:ShowScript = Join-Path $scriptsDir 'Show-RpaConnection.ps1'

    $script:Listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback, 0)
    $script:Listener.Start()
    $script:RunnerPort = $script:Listener.LocalEndpoint.Port
    $closed = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback, 0)
    $closed.Start()
    $script:BrowserPort = $closed.LocalEndpoint.Port
    $closed.Stop()
    $install = [ordered]@{ version = '0.0.0'; user = 'rpa-runner'; runnerPort = $script:RunnerPort; browserPort = $script:BrowserPort; browser = $true; autoSignIn = $false }
    $script:InstallJson = $install | ConvertTo-Json
    Set-Content -LiteralPath (Join-Path $script:MadeUpInstall 'install.json') -Value $script:InstallJson -Encoding UTF8

    function New-TestFingerprint {
      $bytes = New-Object byte[] 32
      $random = [Security.Cryptography.RandomNumberGenerator]::Create()
      try { $random.GetBytes($bytes) } finally { $random.Dispose() }
      ($bytes | ForEach-Object { $_.ToString('X2') }) -join ':'
    }
    # The runner's start line as RunnerLog writes it to its output: a UTC time, the level, the message.
    function New-StartLine([string]$Fingerprint) {
      "2026-11-09T10:15:30.123Z INFO RPA runner listening on wss://0.0.0.0:$($script:RunnerPort)/rpa/v1, fingerprint $Fingerprint"
    }
    $script:RunnerLog = Join-Path $script:LogDir 'runner.out.log'
    $script:RunnerFingerprint = New-TestFingerprint
    Set-Content -LiteralPath $script:RunnerLog -Value @(
      '2026-11-09T10:15:29.900Z INFO RPA runner 0.2.0 starting (data dir C:\ProgramData\RPA Runner, policy C:\ProgramData\RPA Runner\policy.json)'
      (New-StartLine $script:RunnerFingerprint)
    )

    $rsa = [Security.Cryptography.RSA]::Create(2048)
    try {
      $request = New-Object Security.Cryptography.X509Certificates.CertificateRequest('CN=rpa-test', $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
      $certificate = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddDays(-1), [DateTimeOffset]::UtcNow.AddDays(1))
      $sha256 = [Security.Cryptography.SHA256]::Create()
      try { $hash = $sha256.ComputeHash($certificate.RawData) } finally { $sha256.Dispose() }
      $script:BrowserFingerprint = ($hash | ForEach-Object { $_.ToString('X2') }) -join ':'
      $pem = "-----BEGIN CERTIFICATE-----`n" + [Convert]::ToBase64String($certificate.RawData, 'InsertLineBreaks') + "`n-----END CERTIFICATE-----`n"
      Set-Content -LiteralPath (Join-Path $script:MadeUpData 'browser-cert.pem') -Value $pem -NoNewline
      $certificate.Dispose()
    } finally { $rsa.Dispose() }

    $script:RunnerToken = 'runner-' + [guid]::NewGuid().ToString('N')
    $script:BrowserToken = 'browser-' + [guid]::NewGuid().ToString('N')
    Set-Content -LiteralPath (Join-Path $script:MadeUpData 'token') -Value $script:RunnerToken -NoNewline
    Set-Content -LiteralPath (Join-Path $script:MadeUpData 'browser-token') -Value $script:BrowserToken -NoNewline

    $script:ProgramDataBefore = $env:ProgramData
    $env:ProgramData = Join-Path $script:Root 'data'
    $script:Output = @(& $script:ShowScript)
  }

  AfterAll {
    $env:ProgramData = $script:ProgramDataBefore
    $script:Listener.Stop()
    Remove-Item -LiteralPath $script:Root -Recurse -Force -ErrorAction SilentlyContinue
  }

  It 'prints the runner fingerprint from the start line in logs\runner.out.log' {
    $script:Output | Should -Contain "Runner fingerprint: $($script:RunnerFingerprint)"
  }

  It 'takes the first start line: a later line of the same form does not replace the fingerprint' {
    $forged = New-TestFingerprint
    Add-Content -LiteralPath $script:RunnerLog -Value @(
      '2026-11-09T10:20:00.000Z WARN unknown method x'
      (New-StartLine $forged)
    )
    try {
      $output = @(& $script:ShowScript)
      $output | Should -Contain "Runner fingerprint: $($script:RunnerFingerprint)"
      ($output -join "`n").Contains($forged) | Should -BeFalse
    } finally {
      Set-Content -LiteralPath $script:RunnerLog -Value (New-StartLine $script:RunnerFingerprint)
    }
  }

  It 'takes only a whole line in the form the runner writes: <Why>' -ForEach @(
    @{ Why = 'text before it'; Line = '2026-11-09T10:15:30.123Z WARN unknown method RPA runner listening on wss://0.0.0.0:1/rpa/v1, fingerprint {0}' }
    @{ Why = 'no time and level'; Line = 'RPA runner listening on wss://0.0.0.0:1/rpa/v1, fingerprint {0}' }
    @{ Why = 'text after it'; Line = '2026-11-09T10:15:30.123Z INFO RPA runner listening on wss://0.0.0.0:1/rpa/v1, fingerprint {0} and more' }
    @{ Why = 'another level'; Line = '2026-11-09T10:15:30.123Z WARN RPA runner listening on wss://0.0.0.0:1/rpa/v1, fingerprint {0}' }
  ) {
    $other = New-TestFingerprint
    Set-Content -LiteralPath $script:RunnerLog -Value ($Line -f $other)
    try {
      $output = @(& $script:ShowScript)
      $output | Should -Contain 'Runner fingerprint: not known yet (the program has not started)'
      ($output -join "`n").Contains($other) | Should -BeFalse
    } finally {
      Set-Content -LiteralPath $script:RunnerLog -Value (New-StartLine $script:RunnerFingerprint)
    }
  }

  It "prints the browser fingerprint: the SHA-256 of the certificate in browser-cert.pem" {
    $script:BrowserFingerprint | Should -Match '^([0-9A-F]{2}:){31}[0-9A-F]{2}$'
    $script:Output | Should -Contain "Browser fingerprint: $($script:BrowserFingerprint)"
  }

  It 'prints one runner URL and one browser URL for each IPv4 address' {
    $runner = @($script:Output | Where-Object { $_ -like 'Runner URL:*' })
    $browser = @($script:Output | Where-Object { $_ -like 'Browser URL:*' })
    $browser.Count | Should -Be $runner.Count
    foreach ($line in $runner) { $line | Should -Match "^Runner URL: wss://\d+\.\d+\.\d+\.\d+:$($script:RunnerPort)/rpa/v1$" }
    foreach ($line in $browser) { $line | Should -Match "^Browser URL: wss://\d+\.\d+\.\d+\.\d+:$($script:BrowserPort)$" }
  }

  It 'says which service is not listening and where its log is' {
    $script:Output | Should -Contain "Browser: not listening yet. It starts within a minute of the bot user's sign-in: run this again. If it stays like this, read $(Join-Path $script:LogDir 'browser.err.log')"
    @($script:Output | Where-Object { $_ -like 'Runner: not listening*' }).Count | Should -Be 0
  }

  # The runner writes its failures through RunnerLog to its output, so they are in runner.out.log.
  It 'names runner.out.log for a runner that is not listening' {
    $file = Join-Path $script:MadeUpInstall 'install.json'
    $closed = $script:InstallJson -replace ('"runnerPort":\s*{0}' -f $script:RunnerPort), ('"runnerPort": {0}' -f $script:BrowserPort)
    Set-Content -LiteralPath $file -Value $closed -Encoding UTF8
    try {
      $output = @(& $script:ShowScript)
      $output | Should -Contain "Runner: not listening yet. It starts within a minute of the bot user's sign-in: run this again. If it stays like this, read $(Join-Path $script:LogDir 'runner.out.log')"
    } finally {
      Set-Content -LiteralPath $file -Value $script:InstallJson -Encoding UTF8
    }
  }

  It 'prints no token without -ShowTokens' {
    $text = $script:Output -join "`n"
    $text.Contains($script:RunnerToken) | Should -BeFalse
    $text.Contains($script:BrowserToken) | Should -BeFalse
  }

  It 'says that RPA is not installed when install.json is missing' {
    $file = Join-Path $script:MadeUpInstall 'install.json'
    Remove-Item -LiteralPath $file
    try {
      $output = @(& $script:ShowScript)
      $output | Should -BeExactly @("RPA is not installed here: $file is missing. Run Install-Rpa.ps1 from the unpacked package.")
      $LASTEXITCODE | Should -Be 1
    } finally {
      Set-Content -LiteralPath $file -Value $script:InstallJson -Encoding UTF8
    }
  }

  # PowerShell's module logging records the parameters of every cmdlet, so a token must not be one.
  It 'writes the token lines through the host, not through a cmdlet or the pipeline' {
    $source = Get-Content -Raw -LiteralPath $script:ShowScript
    $source | Should -Match ([regex]::Escape('if ($ShowTokens) { $Host.UI.WriteLine((Get-TokenLine $service.Name $service.Token)) }'))
    @([regex]::Matches($source, 'Get-TokenLine')).Count | Should -Be 2
  }

  # The administrator check is a Windows one, and the desktop workflow runs these tests as an administrator. The token
  # lines go to the host, so the script runs in a Windows PowerShell of its own, whose output is read here, as a remote
  # command tool reads it.
  It 'prints both tokens with -ShowTokens, in the output of powershell.exe' -Skip:($env:OS -ne 'Windows_NT') {
    $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:ShowScript -ShowTokens)
    $LASTEXITCODE | Should -Be 0
    $output | Should -Contain "Runner token: $($script:RunnerToken)"
    $output | Should -Contain "Browser token: $($script:BrowserToken)"
    # In the order of the other lines: each token line follows the lines of its service.
    [array]::IndexOf($output, "Runner token: $($script:RunnerToken)") | Should -BeGreaterThan ([array]::IndexOf($output, "Runner fingerprint: $($script:RunnerFingerprint)"))
    [array]::IndexOf($output, "Browser token: $($script:BrowserToken)") | Should -BeGreaterThan ([array]::IndexOf($output, "Browser fingerprint: $($script:BrowserFingerprint)"))
  }

  It 'with -ShowTokens says which token file is missing and what to do' -Skip:($env:OS -ne 'Windows_NT') {
    $file = Join-Path $script:MadeUpData 'browser-token'
    Remove-Item -LiteralPath $file
    try {
      $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:ShowScript -ShowTokens)
      $output | Should -Contain "Browser token: $file is missing. Run Install-Rpa.ps1 again: it writes a token file that is missing."
      $output | Should -Contain "Runner token: $($script:RunnerToken)"
    } finally {
      Set-Content -LiteralPath $file -Value $script:BrowserToken -NoNewline
    }
  }

  It 'in the signed-in mode says nothing of a mode or a supervisor' {
    ($script:Output -join "`n") | Should -Not -Match 'Mode:|Supervisor'
  }

  Context 'the connection lines' {
    BeforeAll {
      # The script's own functions, defined here, for the parts that need no install.
      $ast = [Management.Automation.Language.Parser]::ParseFile($script:ShowScript, [ref]$null, [ref]$null)
      foreach ($function in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
        . ([scriptblock]::Create($function.Extent.Text))
      }
      $script:Lines = Get-Content -Raw -LiteralPath $script:LinesFile | ConvertFrom-Json
      $script:Hidden = '<hidden: run with -ShowTokens>'
      # A fingerprint as the script reads it: upper-case pairs joined by colons.
      function ConvertTo-Pairs([string]$Hex) { (($Hex.ToUpperInvariant() -split '(..)') | Where-Object { $_ }) -join ':' }
      $script:TokenFile = Join-Path $script:Root 'line-token'
      $script:Machine = [Net.Dns]::GetHostName()
      $script:Hint = '& "{0}" connection -ShowTokens' -f (Join-Path $script:MadeUpInstall 'rpa.cmd')
    }

    It 'the shared samples hold at least six lines: a name, an IPv6 address, another port, an install without the browser' {
      $script:Lines.hiddenToken | Should -BeExactly $script:Hidden
      @($script:Lines.samples).Count | Should -BeGreaterOrEqual 6
      @($script:Lines.samples | Where-Object { $_.address -match '^[A-Za-z]' }).Count | Should -BeGreaterThan 0
      @($script:Lines.samples | Where-Object { $_.line -match '://\[[0-9a-f:]+\]:' }).Count | Should -BeGreaterThan 0
      @($script:Lines.samples | Where-Object { 8765, 3000 -notcontains $_.port }).Count | Should -BeGreaterThan 0
      @($script:Lines.samples | Where-Object { $_.description -match '-NoBrowser' }).Count | Should -BeGreaterThan 0
    }

    It 'makes each line of the shared samples: <description>' -ForEach $script:LineSamples {
      [IO.File]::WriteAllText($script:TokenFile, $token + "`r`n")
      $made = Get-ConnectionLine $kind (Get-ConnectionHost $address) $port (ConvertTo-Pairs $fingerprint) $script:TokenFile $true
      $made.Problem | Should -BeNullOrEmpty
      $made.Line | Should -BeExactly $line
      $made = Get-ConnectionLine $kind (Get-ConnectionHost $address) $port (ConvertTo-Pairs $fingerprint) $script:TokenFile $false
      $made.Line | Should -BeExactly ($line.Replace("token=$token", "token=$($script:Hidden)"))
    }

    It 'makes the hidden lines of the shared samples without reading a token' {
      Remove-Item -LiteralPath $script:TokenFile -ErrorAction SilentlyContinue
      foreach ($sample in $script:Lines.hidden) {
        $source = @($script:Lines.samples | Where-Object { $sample.line -eq $_.line.Replace("token=$($_.token)", "token=$($script:Hidden)") })
        $source.Count | Should -Be 1
        (Get-ConnectionLine $sample.kind (Get-ConnectionHost $source[0].address) $source[0].port (ConvertTo-Pairs $source[0].fingerprint) $script:TokenFile $false).Line | Should -BeExactly $sample.line
      }
    }

    It 'takes a host name, an IPv4 address or an IPv6 address, and nothing else, for -Address' {
      Get-ConnectionHost 'RPA-BOT-01' | Should -BeExactly 'RPA-BOT-01'
      Get-ConnectionHost 'rpa.corp.example' | Should -BeExactly 'rpa.corp.example'
      Get-ConnectionHost '203.0.113.10' | Should -BeExactly '203.0.113.10'
      Get-ConnectionHost 'fd00::20' | Should -BeExactly '[fd00::20]'
      Get-ConnectionHost '[fd00::20]' | Should -BeExactly '[fd00::20]'
      foreach ($bad in '', 'a b', 'host/path', 'host#x', 'user@host', 'host:8765', 'host?x', '-host', 'host-', '256.1.1.1', 'fe80::1%3', '[fd00::20', 'fd00::g', 'a&b', '"host"') {
        Get-ConnectionHost $bad | Should -BeNullOrEmpty -Because $bad
      }
    }

    It 'says what is wrong with a token that cannot go into a line, and never the token' {
      [IO.File]::WriteAllText($script:TokenFile, 'made up&token')
      $made = Get-ConnectionLine 'runner' 'RPA-BOT-01' 8765 (ConvertTo-Pairs ('ab' * 32)) $script:TokenFile $true
      $made.Line | Should -BeNullOrEmpty
      $made.Problem | Should -BeExactly 'the token holds a character that a connection line cannot carry; use the Token field'
      Remove-Item -LiteralPath $script:TokenFile
      $made = Get-ConnectionLine 'runner' 'RPA-BOT-01' 8765 (ConvertTo-Pairs ('ab' * 32)) $script:TokenFile $true
      $made.Line | Should -BeNullOrEmpty
      $made.Problem | Should -BeExactly 'the token cannot be read (see the Runner token line)'
    }

    It "prints a line for each program with the machine's name and the token hidden, above the separate lines, and says so" {
      $runner = 'rpa-runner://{0}:{1}/rpa/v1#token={2}&fingerprint={3}' -f $script:Machine, $script:RunnerPort, $script:Hidden, $script:RunnerFingerprint.Replace(':', '').ToLowerInvariant()
      $browser = 'rpa-browser://{0}:{1}/#token={2}&fingerprint={3}' -f $script:Machine, $script:BrowserPort, $script:Hidden, $script:BrowserFingerprint.Replace(':', '').ToLowerInvariant()
      $output = $script:Output
      $at = [array]::IndexOf($output, 'Runner connection line, for the setup command or the RPA Desktop Runner credential:')
      $at | Should -Be 0
      $output[$at + 1] | Should -BeExactly $runner
      $at = [array]::IndexOf($output, 'Browser connection line, for the Connection Line of the RPA Browser credential:')
      $at | Should -BeGreaterThan ([array]::IndexOf($output, "Runner fingerprint: $($script:RunnerFingerprint)"))
      $output[$at + 1] | Should -BeExactly $browser
      [array]::IndexOf($output, "Browser fingerprint: $($script:BrowserFingerprint)") | Should -BeGreaterThan ($at + 1)
      $output | Should -Contain ('The tokens are hidden in the lines (token={0}). For the lines to paste, run as an administrator: {1}' -f $script:Hidden, $script:Hint)
      $output[-1] | Should -BeExactly ("The line's address is this computer's name, {0}. If n8n cannot find it by that name, run this again with -Address <an address n8n can reach>." -f $script:Machine)
    }

    It 'puts the address given with -Address into the lines, and into the command it names' {
      $output = @(& $script:ShowScript -Address 'fd00::20')
      $output[1] | Should -BeLike ('rpa-runner://`[fd00::20`]:{0}/rpa/v1#token=*' -f $script:RunnerPort)
      @($output | Where-Object { $_ -like 'rpa-browser://`[fd00::20`]:*' }).Count | Should -Be 1
      $output | Should -Contain ('The tokens are hidden in the lines (token={0}). For the lines to paste, run as an administrator: {1} -Address fd00::20' -f $script:Hidden, $script:Hint)
      ($output -join "`n") | Should -Not -Match "-Address <|The line's address"
    }

    It 'with -Address names that address in the URL for the separate fields too, and no other' {
      $output = @(& $script:ShowScript -Address 'fd00::20')
      @($output | Where-Object { $_ -like 'Runner URL:*' }) | Should -BeExactly @(('Runner URL: wss://[fd00::20]:{0}/rpa/v1' -f $script:RunnerPort))
      @($output | Where-Object { $_ -like 'Browser URL:*' }) | Should -BeExactly @(('Browser URL: wss://[fd00::20]:{0}' -f $script:BrowserPort))
      $output = @(& $script:ShowScript -Address 'rpa.corp.example')
      @($output | Where-Object { $_ -like 'Runner URL:*' }) | Should -BeExactly @(('Runner URL: wss://rpa.corp.example:{0}/rpa/v1' -f $script:RunnerPort))
    }

    It 'without the browser says one token and one line' {
      $file = Join-Path $script:MadeUpInstall 'install.json'
      Set-Content -LiteralPath $file -Value ($script:InstallJson -replace '"browser":\s*true', '"browser": false') -Encoding UTF8
      try {
        $output = @(& $script:ShowScript)
        $output | Should -Contain ('The token is hidden in the line (token={0}). For the line to paste, run as an administrator: {1}' -f $script:Hidden, $script:Hint)
        ($output -join "`n") | Should -Not -Match 'The tokens are hidden|For the lines'
      } finally {
        Set-Content -LiteralPath $file -Value $script:InstallJson -Encoding UTF8
      }
    }

    # The installer's ending runs this with -Short: the lines, what is wrong with them and where their address comes
    # from; none of the values for the separate fields, no token line, and nothing about the mode.
    It 'with -Short prints the line, the hint and the address only, with nothing about the mode' {
      $file = Join-Path $script:MadeUpInstall 'install.json'
      $short = $script:InstallJson | ConvertFrom-Json
      $short.browser = $false
      $short | Add-Member -NotePropertyName mode -NotePropertyValue 'unattended'
      $short | Add-Member -NotePropertyName idleSeconds -NotePropertyValue 15
      $short | Add-Member -NotePropertyName address -NotePropertyValue 'rpa.example'
      Set-Content -LiteralPath $file -Value ($short | ConvertTo-Json) -Encoding UTF8
      try {
        $output = @(& $script:ShowScript -Short)
        $LASTEXITCODE | Should -Be 0
        $output | Should -BeExactly @(
          'Runner connection line, for the setup command or the RPA Desktop Runner credential:'
          ('rpa-runner://rpa.example:{0}/rpa/v1#token={1}&fingerprint={2}' -f $script:RunnerPort, $script:Hidden, $script:RunnerFingerprint.Replace(':', '').ToLowerInvariant())
          ('The token is hidden in the line (token={0}). For the line to paste, run as an administrator: {1}' -f $script:Hidden, $script:Hint)
          "The line's address is rpa.example, the one the installer was given (with -Address or at its question). To use another, run this again with -Address <that name or address>."
        )
      } finally {
        Set-Content -LiteralPath $file -Value $script:InstallJson -Encoding UTF8
      }
    }

    It 'with -Short still says that a program is not listening' {
      $output = @(& $script:ShowScript -Short -Address 203.0.113.10)
      $output | Should -Contain ("Browser: not listening yet. It starts within a minute of the bot user's sign-in: run this again. If it stays like this, read {0}" -f (Join-Path $script:LogDir 'browser.err.log'))
      ($output -join "`n") | Should -Not -Match 'URL:|fingerprint:|token:'
    }

    It 'with -Short writes no token line: the token is in the line only' {
      $source = (Get-Content -Raw -LiteralPath $script:ShowScript) -replace "`r`n", "`n"
      $short = $source.IndexOf('if ($Short) {')
      $short | Should -BeGreaterThan $source.IndexOf('if ($ShowTokens) { $Host.UI.WriteLine($made.Line) } else { Write-Output $made.Line }')
      $short | Should -BeLessThan $source.IndexOf('if ($ShowTokens) { $Host.UI.WriteLine((Get-TokenLine $service.Name $service.Token)) }')
    }

    It 'with -Short -ShowTokens prints the lines with their tokens and no token line, in the output of powershell.exe' -Skip:($env:OS -ne 'Windows_NT') {
      $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:ShowScript -Short -ShowTokens -Address 203.0.113.10)
      $LASTEXITCODE | Should -Be 0
      $output | Should -Contain ('rpa-runner://203.0.113.10:{0}/rpa/v1#token={1}&fingerprint={2}' -f $script:RunnerPort, $script:RunnerToken, $script:RunnerFingerprint.Replace(':', '').ToLowerInvariant())
      @($output | Where-Object { $_ -like '*token: *' }).Count | Should -Be 0
      ($output -join "`n") | Should -Not -Match 'tokens are hidden'
    }

    It 'refuses an -Address that is not a host name or an IP address, and prints nothing else' {
      $output = @(& $script:ShowScript -Address 'evil.example/#token=x')
      $output | Should -BeExactly @('-Address: evil.example/#token=x is not a host name, an IPv4 address or an IPv6 address.')
      $LASTEXITCODE | Should -Be 1
    }

    It 'says that a line is not known yet while its fingerprint is not' {
      Set-Content -LiteralPath $script:RunnerLog -Value 'nothing yet'
      try {
        $output = @(& $script:ShowScript)
        $output | Should -Contain 'Runner connection line: not known yet (the program has not started)'
        @($output | Where-Object { $_ -like 'rpa-runner://*' }).Count | Should -Be 0
      } finally {
        Set-Content -LiteralPath $script:RunnerLog -Value (New-StartLine $script:RunnerFingerprint)
      }
    }

    # PowerShell's module logging records the parameters of every command, so a token must not be one.
    It 'writes a line with a token through the host, and reads the token inside the function that makes the line' {
      $source = Get-Content -Raw -LiteralPath $script:ShowScript
      $source | Should -Match ([regex]::Escape('if ($ShowTokens) { $Host.UI.WriteLine($made.Line) } else { Write-Output $made.Line }'))
      $source | Should -Match ([regex]::Escape('function Get-ConnectionLine([string]$Kind, [string]$HostName, [int]$Port, [string]$Fingerprint, [string]$TokenFile, [bool]$WithToken)'))
    }

    It 'prints both lines with their tokens with -ShowTokens, in the output of powershell.exe' -Skip:($env:OS -ne 'Windows_NT') {
      $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:ShowScript -ShowTokens -Address 203.0.113.10)
      $LASTEXITCODE | Should -Be 0
      $output | Should -Contain ('rpa-runner://203.0.113.10:{0}/rpa/v1#token={1}&fingerprint={2}' -f $script:RunnerPort, $script:RunnerToken, $script:RunnerFingerprint.Replace(':', '').ToLowerInvariant())
      $output | Should -Contain ('rpa-browser://203.0.113.10:{0}/#token={1}&fingerprint={2}' -f $script:BrowserPort, $script:BrowserToken, $script:BrowserFingerprint.Replace(':', '').ToLowerInvariant())
      ($output -join "`n") | Should -Not -Match 'tokens are hidden'
    }
  }

  # Without -Address the lines carry the address this machine has on its route to the one n8n address install.json
  # records, else the computer's name. A function of the cmdlet's name stands in for Find-NetRoute (it takes
  # precedence over a cmdlet) and records what it was asked.
  Context 'the address of the lines' {
    BeforeAll {
      $script:Machine = [Net.Dns]::GetHostName()
      $script:ByName = "The line's address is this computer's name, {0}. If n8n cannot find it by that name, run this again with -Address <an address n8n can reach>." -f $script:Machine
      function Invoke-WithRoute($AllowFrom, $Answer, [hashtable]$Arguments = @{}, [switch]$NoAllowFrom, $Recorded) {
        $install = $script:InstallJson | ConvertFrom-Json
        if (-not $NoAllowFrom) { $install | Add-Member -NotePropertyName allowFrom -NotePropertyValue $AllowFrom }
        if ($null -ne $Recorded) { $install | Add-Member -NotePropertyName address -NotePropertyValue $Recorded }
        Set-Content -LiteralPath (Join-Path $script:MadeUpInstall 'install.json') -Value ($install | ConvertTo-Json) -Encoding UTF8
        $global:RpaRouteAnswer = $Answer
        $global:RpaRouteAsked = @()
        function global:Find-NetRoute {
          [CmdletBinding()] param([string]$RemoteIPAddress)
          $global:RpaRouteAsked += $RemoteIPAddress
          if ($global:RpaRouteAnswer -is [scriptblock]) { & $global:RpaRouteAnswer } else { $global:RpaRouteAnswer }
        }
        try { @(& $script:ShowScript @Arguments) }
        finally {
          Remove-Item -LiteralPath function:\Find-NetRoute
          Set-Content -LiteralPath (Join-Path $script:MadeUpInstall 'install.json') -Value $script:InstallJson -Encoding UTF8
        }
      }
      # What Find-NetRoute returns: the route, then the local address on it (an MSFT_NetRoute has no IPAddress).
      function New-RouteAnswer([string]$Local) {
        [pscustomobject]@{ DestinationPrefix = '0.0.0.0/0'; NextHop = '10.0.0.1'; InterfaceIndex = 4 }
        [pscustomobject]@{ IPAddress = $Local; InterfaceIndex = 4; PrefixLength = 24 }
      }
      function Get-LineHosts($Output) {
        @($Output | Where-Object { $_ -match '^rpa-(runner|browser)://(.+):\d+/' } | ForEach-Object { $Matches[2] })
      }
    }
    AfterAll { Remove-Variable -Scope Global -Name RpaRouteAnswer, RpaRouteAsked -ErrorAction SilentlyContinue }

    It 'carries the address on the route to the one IPv4 address that may connect, in both lines, and says so' {
      $output = Invoke-WithRoute @('10.0.0.5') (New-RouteAnswer '10.0.0.20')
      $global:RpaRouteAsked | Should -BeExactly @('10.0.0.5')
      Get-LineHosts $output | Should -BeExactly @('10.0.0.20', '10.0.0.20')
      $output[-1] | Should -BeExactly "The line's address is 10.0.0.20: the one this machine has towards 10.0.0.5. If n8n reaches this machine by another name or address, run this again with -Address <that name or address>."
      @($output | Where-Object { $_ -like "The line's address*" }).Count | Should -Be 1
      # The command for the lines with tokens finds the same address again: it needs no -Address.
      ($output -join "`n") | Should -Not -Match 'connection -ShowTokens -Address'
    }

    It 'carries the address on the route to one IPv6 address, in brackets, and names it without them' {
      $output = Invoke-WithRoute 'fd00::5' (New-RouteAnswer 'fd00::20')
      $global:RpaRouteAsked | Should -BeExactly @('fd00::5')
      Get-LineHosts $output | Should -BeExactly @('[fd00::20]', '[fd00::20]')
      $output[-1] | Should -BeExactly "The line's address is fd00::20: the one this machine has towards fd00::5. If n8n reaches this machine by another name or address, run this again with -Address <that name or address>."
    }

    # A cloud machine behind a NAT: its address on the route to n8n is a private one, and n8n, outside that network,
    # cannot reach it. The warning comes before the first line, and the lines still carry that address.
    It 'warns before the lines when the address is <Local>, a private one, and n8n at <Towards> is outside the network' -ForEach @(
      @{ Local = '10.90.0.10'; Towards = '108.64.230.10'; LineHost = '10.90.0.10' }
      @{ Local = '172.16.0.20'; Towards = '203.0.113.5'; LineHost = '172.16.0.20' }
      @{ Local = '172.31.255.20'; Towards = '203.0.113.5'; LineHost = '172.31.255.20' }
      @{ Local = '192.168.1.20'; Towards = '203.0.113.5'; LineHost = '192.168.1.20' }
      @{ Local = 'fd00::20'; Towards = '2001:db8::5'; LineHost = '[fd00::20]' }
      @{ Local = 'fe80::20'; Towards = '2001:db8::5'; LineHost = '[fe80::20]' }
    ) {
      $output = Invoke-WithRoute @($Towards) (New-RouteAnswer $Local)
      # The whole command, with the install's own path: rpa is not a command on the machine, and only -ShowTokens prints a line with its token.
      $warning = "This machine's address towards n8n is $Local, a private one. n8n at $Towards is outside this network and cannot use it. The line needs the name or address n8n can reach. In an administrator PowerShell, run: & `"$(Join-Path $script:MadeUpInstall 'rpa.cmd')`" connection -ShowTokens -Address followed by that name or address."
      $output[0] | Should -BeExactly $warning
      $output[1] | Should -BeExactly 'Runner connection line, for the setup command or the RPA Desktop Runner credential:'
      @($output | Where-Object { $_ -eq $warning }).Count | Should -Be 1
      Get-LineHosts $output | Should -BeExactly @($LineHost, $LineHost)
      ($output -join "`n") | Should -Not -Match "The line's address"
    }

    It 'prints as before when the address is not private, or n8n at <Towards> is private too: <Why>' -ForEach @(
      @{ Why = 'both private'; Local = '10.90.0.10'; Towards = '192.168.5.5' }
      @{ Why = 'a public address'; Local = '198.51.100.20'; Towards = '203.0.113.5' }
      @{ Why = 'just outside 172.16/12'; Local = '172.32.0.20'; Towards = '203.0.113.5' }
      @{ Why = 'just below 172.16/12'; Local = '172.15.0.20'; Towards = '203.0.113.5' }
      @{ Why = 'both unique-local IPv6'; Local = 'fd00::20'; Towards = 'fd00::5' }
    ) {
      $output = Invoke-WithRoute @($Towards) (New-RouteAnswer $Local)
      $output[0] | Should -BeExactly 'Runner connection line, for the setup command or the RPA Desktop Runner credential:'
      ($output -join "`n") | Should -Not -Match 'a private one'
      $output[-1] | Should -BeExactly ("The line's address is {0}: the one this machine has towards {1}. If n8n reaches this machine by another name or address, run this again with -Address <that name or address>." -f $Local, $Towards)
    }

    It 'without the browser carries the routed address in the one line' {
      $install = $script:InstallJson -replace '"browser":\s*true', '"browser": false'
      $saved = $script:InstallJson
      $script:InstallJson = $install
      try { $output = Invoke-WithRoute @('10.0.0.5') (New-RouteAnswer '10.0.0.20') }
      finally { $script:InstallJson = $saved; Set-Content -LiteralPath (Join-Path $script:MadeUpInstall 'install.json') -Value $saved -Encoding UTF8 }
      Get-LineHosts $output | Should -BeExactly @('10.0.0.20')
    }

    It 'asks for no route and carries the computer''s name when allowFrom is <Why>' -ForEach @(
      @{ Why = 'several addresses'; AllowFrom = @('10.0.0.5', '10.0.0.6') }
      @{ Why = 'a range'; AllowFrom = @('10.0.0.0/24') }
      @{ Why = 'any address'; AllowFrom = 'any' }
      @{ Why = 'none (an install with -NoFirewall)'; AllowFrom = 'none' }
      @{ Why = 'a name'; AllowFrom = @('n8n.example') }
      @{ Why = 'a loopback address, as in the desktop workflow'; AllowFrom = @('127.0.0.1') }
      @{ Why = 'the IPv6 loopback address'; AllowFrom = @('::1') }
      @{ Why = 'the unspecified address'; AllowFrom = @('0.0.0.0') }
      @{ Why = 'not an address'; AllowFrom = @('10.0.0.256') }
      @{ Why = 'empty'; AllowFrom = @() }
    ) {
      $output = Invoke-WithRoute $AllowFrom (New-RouteAnswer '10.0.0.20')
      $global:RpaRouteAsked.Count | Should -Be 0
      Get-LineHosts $output | Should -BeExactly @($script:Machine, $script:Machine)
      $output[-1] | Should -BeExactly $script:ByName
    }

    It 'asks for no route and carries the computer''s name when install.json has no allowFrom' {
      $output = Invoke-WithRoute $null (New-RouteAnswer '10.0.0.20') -NoAllowFrom
      $global:RpaRouteAsked.Count | Should -Be 0
      Get-LineHosts $output | Should -BeExactly @($script:Machine, $script:Machine)
      $output[-1] | Should -BeExactly $script:ByName
    }

    It 'carries the computer''s name when the route lookup gives <Why>' -ForEach @(
      @{ Why = 'no route'; Answer = $null }
      @{ Why = 'a route without a local address'; Answer = { [pscustomobject]@{ DestinationPrefix = '0.0.0.0/0'; NextHop = '10.0.0.1' } } }
      @{ Why = 'a loopback address'; Answer = { [pscustomobject]@{ IPAddress = '127.0.0.1' } } }
      @{ Why = 'the unspecified address'; Answer = { [pscustomobject]@{ IPAddress = '0.0.0.0' } } }
      @{ Why = 'a link-local IPv6 address with its zone'; Answer = { [pscustomobject]@{ IPAddress = 'fe80::1%12' } } }
      @{ Why = 'text that is not an address'; Answer = { [pscustomobject]@{ IPAddress = 'evil.example/#token=x' } } }
      @{ Why = 'an error'; Answer = { throw 'No matching MSFT_NetRoute objects found' } }
      @{ Why = 'no such command'; Answer = { throw (New-Object Management.Automation.CommandNotFoundException 'Find-NetRoute') } }
    ) {
      $output = Invoke-WithRoute @('10.0.0.5') $Answer
      $global:RpaRouteAsked | Should -BeExactly @('10.0.0.5')
      Get-LineHosts $output | Should -BeExactly @($script:Machine, $script:Machine)
      $output[-1] | Should -BeExactly $script:ByName
    }

    It 'with -Address carries that address, asks for no route and prints no line about the address' {
      $output = Invoke-WithRoute @('10.0.0.5') (New-RouteAnswer '10.0.0.20') -Arguments @{ Address = 'rpa.corp.example' }
      $global:RpaRouteAsked.Count | Should -Be 0
      Get-LineHosts $output | Should -BeExactly @('rpa.corp.example', 'rpa.corp.example')
      ($output -join "`n") | Should -Not -Match "The line's address"
    }

    # The name or address the installer was given (-Address, or the answer to its question behind a NAT), kept in
    # install.json: the lines carry it without -Address, and no route is looked up.
    It 'carries the address install.json records, asks for no route, and says where it comes from' {
      $output = Invoke-WithRoute @('203.0.113.5') (New-RouteAnswer '10.90.0.10') -Recorded 'rpa.corp.example'
      $global:RpaRouteAsked.Count | Should -Be 0
      Get-LineHosts $output | Should -BeExactly @('rpa.corp.example', 'rpa.corp.example')
      $output | Should -Contain ('Runner URL: wss://rpa.corp.example:{0}/rpa/v1' -f $script:RunnerPort)
      ($output -join "`n") | Should -Not -Match 'a private one'
      $output[-1] | Should -BeExactly "The line's address is rpa.corp.example, the one the installer was given (with -Address or at its question). To use another, run this again with -Address <that name or address>."
      # The command for the lines with tokens finds it again: it needs no -Address.
      ($output -join "`n") | Should -Not -Match 'connection -ShowTokens -Address'
      Get-LineHosts (Invoke-WithRoute @('203.0.113.5') (New-RouteAnswer '10.90.0.10') -Recorded 'fd00::7') | Should -BeExactly @('[fd00::7]', '[fd00::7]')
    }

    It 'with -Address carries that address over the one install.json records' {
      $output = Invoke-WithRoute @('203.0.113.5') (New-RouteAnswer '10.90.0.10') -Arguments @{ Address = '198.51.100.7' } -Recorded 'rpa.corp.example'
      Get-LineHosts $output | Should -BeExactly @('198.51.100.7', '198.51.100.7')
      ($output -join "`n") | Should -Not -Match "The line's address"
    }

    It 'leaves out a recorded address that cannot go into a line (<Recorded>), and chooses as before' -ForEach @(
      @{ Recorded = 'evil.example/#token=x' }, @{ Recorded = '' }, @{ Recorded = 'two words' }
    ) {
      $output = Invoke-WithRoute @('10.0.0.5') (New-RouteAnswer '10.0.0.20') -Recorded $Recorded
      $global:RpaRouteAsked | Should -BeExactly @('10.0.0.5')
      Get-LineHosts $output | Should -BeExactly @('10.0.0.20', '10.0.0.20')
    }

    It 'with -Status asks for no route' {
      $output = Invoke-WithRoute @('10.0.0.5') (New-RouteAnswer '10.0.0.20') -Arguments @{ Status = $true }
      $output | Should -Contain ('Runner: listening on port {0}' -f $script:RunnerPort)
      $global:RpaRouteAsked.Count | Should -Be 0
      ($output -join "`n") | Should -Not -Match "The line's address|10\.0\.0\.20"
    }

    # The line only chooses a text: the script looks the route up in this machine's table and sends nothing to n8n.
    It 'reaches nothing on the network to choose the address' {
      $source = Get-Content -Raw -LiteralPath $script:ShowScript
      $source | Should -Not -Match 'Test-NetConnection|Test-Connection|Resolve-DnsName|GetHostEntry|GetHostAddresses|Invoke-WebRequest|Invoke-RestMethod|TcpClient|UdpClient|NetworkInformation\.Ping|WebClient|HttpClient'
      $source | Should -Match ([regex]::Escape('Find-NetRoute -RemoteIPAddress $target -ErrorAction Stop'))
    }

    # Install-Rpa.ps1 shows the lines by running this same script without -Address, so its lines carry the same address.
    It "the installer's closing lines run this script without -Address, and tell to run rpa connection without it" {
      $source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')) -replace "`r`n", "`n"
      $closing = $source.Substring($source.IndexOf("Write-Host 'RPA is installed.'"))
      @([regex]::Matches($closing, 'Show-RpaConnection\.ps1')).Count | Should -Be 1
      $closing | Should -Match ([regex]::Escape("try { & (Join-Path (Join-Path `$layout.InstallDir 'scripts') 'Show-RpaConnection.ps1') -Short -ShowTokens:`$tokens | Out-Host }"))
      $closing | Should -Not -Match '-Address'
      $layout = @{ InstallDir = 'C:\Program Files\RPA Runner'; DataDir = 'C:\ProgramData\RPA Runner'; SupervisorDir = 'C:\ProgramData\RPA Runner\supervisor' }
      foreach ($change in @{ UserPassword = (New-TestPassword) }, @{ AutoSignIn = $true }) {
        $parameters = New-TestParameters $change
        $plan = Get-RpaInstallPlan -Parameters $parameters -Facts (New-TestFacts)
        $lines = (Get-RpaInstallEnding -Plan $plan -Parameters $parameters -Layout $layout -Console $true).Lines
        $lines[-1] | Should -BeExactly '  & "C:\Program Files\RPA Runner\rpa.cmd" connection -ShowTokens'
        ($lines -join "`n") | Should -Not -Match '-Address'
      }
    }
  }

  Context 'rpa status' {
    It 'says whether each program listens, the mode and the sessions, and nothing n8n is given' {
      $output = @(& $script:ShowScript -Status)
      $LASTEXITCODE | Should -Be 0
      $output | Should -Contain ('Runner: listening on port {0}' -f $script:RunnerPort)
      $output | Should -Contain "Browser: not listening yet. It starts within a minute of the bot user's sign-in: run this again. If it stays like this, read $(Join-Path $script:LogDir 'browser.err.log')"
      $output | Should -Contain 'Mode: signed in. The runner and the browser run while rpa-runner is signed in.'
      @($output | Where-Object { $_ -like 'Sessions of rpa-runner: *' -or $_ -like 'Session of rpa-runner: *' }).Count | Should -BeGreaterThan 0
      ($output -join "`n") | Should -Not -Match 'URL|fingerprint|connection line|rpa-runner://|rpa-browser://|token'
    }

    It 'names automatic sign-in as the mode of an install that has it' {
      $file = Join-Path $script:MadeUpInstall 'install.json'
      Set-Content -LiteralPath $file -Value ($script:InstallJson -replace '"autoSignIn":\s*false', '"autoSignIn": true') -Encoding UTF8
      try { @(& $script:ShowScript -Status) | Should -Contain 'Mode: automatic sign-in. Windows signs rpa-runner in at every start of this machine.' }
      finally { Set-Content -LiteralPath $file -Value $script:InstallJson -Encoding UTF8 }
    }

    It 'refuses -ShowTokens and -Address, which are for the connection lines' {
      @(& $script:ShowScript -Status -ShowTokens) | Should -BeExactly @('-Status shows no connection values: give it without -ShowTokens and -Address.')
      $LASTEXITCODE | Should -Be 1
      @(& $script:ShowScript -Status -Address 'RPA-BOT-01') | Should -BeExactly @('-Status shows no connection values: give it without -ShowTokens and -Address.')
    }
  }

  # The RPA Supervisor is not registered where these tests run (it is registered only by an install with -Unattended).
  # An install that dials out to RPA Control: made with -ControlUrl, or switched by rpa enroll (without -KeepInbound the
  # RPA Supervisor listens on 127.0.0.1 only; with it, as before).
  Context 'dialing out to RPA Control' {
    BeforeAll {
      function Invoke-OutboundShow([string[]]$ListenAddresses, [hashtable]$Arguments = @{}) {
        $install = $script:InstallJson | ConvertFrom-Json
        $install | Add-Member -NotePropertyName mode -NotePropertyValue 'unattended'
        $install | Add-Member -NotePropertyName idleSeconds -NotePropertyValue 15
        $install | Add-Member -NotePropertyName connection -NotePropertyValue 'outbound'
        $install | Add-Member -NotePropertyName listenAddresses -NotePropertyValue $ListenAddresses
        Set-Content -LiteralPath (Join-Path $script:MadeUpInstall 'install.json') -Value ($install | ConvertTo-Json) -Encoding UTF8
        try { @(& $script:ShowScript @Arguments) }
        finally { Set-Content -LiteralPath (Join-Path $script:MadeUpInstall 'install.json') -Value $script:InstallJson -Encoding UTF8 }
      }
      $script:NoLine = @(
        'This machine dials out to RPA Control, which carries the runs of n8n to it: it has no Connection Line.'
        'In n8n, run its desktop steps with Desktop Connection: Through RPA Control.'
      )
    }

    It 'prints no Connection Line, URL or fingerprint when the RPA Supervisor listens on <Where> only' -ForEach @(
      @{ Where = '127.0.0.1'; Listen = @('127.0.0.1') }
      @{ Where = '127.0.0.1 and ::1'; Listen = @('127.0.0.1', '::1') }
    ) {
      Invoke-OutboundShow $Listen | Should -BeExactly $script:NoLine
      Invoke-OutboundShow $Listen @{ Address = 'rpa.corp.example' } | Should -BeExactly $script:NoLine
    }

    It 'prints the Connection Lines as before after rpa enroll -KeepInbound, whose RPA Supervisor listens on every address' {
      $output = Invoke-OutboundShow @('0.0.0.0')
      @($output | Where-Object { $_ -like 'rpa-runner://*' }).Count | Should -Be 1
      $output | Should -Not -Contain $script:NoLine[0]
    }
  }

  Context 'in unattended mode' {
    BeforeAll {
      $script:SupervisorDir = Join-Path $script:MadeUpData 'supervisor'
      $script:StateFile = Join-Path $script:SupervisorDir 'supervisor-state.json'
      $file = Join-Path $script:MadeUpInstall 'install.json'
      $install = $script:InstallJson | ConvertFrom-Json
      $install | Add-Member -NotePropertyName mode -NotePropertyValue 'unattended'
      $install | Add-Member -NotePropertyName idleSeconds -NotePropertyValue 15
      Set-Content -LiteralPath $file -Value ($install | ConvertTo-Json) -Encoding UTF8
      New-Item -ItemType Directory -Force -Path $script:SupervisorDir | Out-Null
    }
    AfterAll {
      Set-Content -LiteralPath (Join-Path $script:MadeUpInstall 'install.json') -Value $script:InstallJson -Encoding UTF8
      Remove-Item -LiteralPath $script:SupervisorDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    It "says the mode, whether the service runs, the bot user's sessions, the last failure and where the log is, and no token" {
      $failure = 'UserSignedIn: rpa-runner is signed in in a session the RPA Supervisor did not create (session 2); the connection is refused.'
      Set-Content -LiteralPath $script:StateFile -Value (@{ sessionId = $null; logonTime = $null; lastFailure = $failure } | ConvertTo-Json)
      # No service of that name, whatever this machine has: a function of the name the script calls stands in for the cmdlet.
      function global:Get-CimInstance { $null }
      try { $output = @(& $script:ShowScript) } finally { Remove-Item -LiteralPath function:\Get-CimInstance }
      $output | Should -Contain 'Mode: unattended. The RPA Supervisor signs rpa-runner in when n8n connects, and out 15 s after the last connection.'
      $output | Should -Contain "Supervisor: the service RPA Supervisor is not registered. Run Install-Rpa.ps1 -Unattended again."
      @($output | Where-Object { $_ -like 'Sessions of rpa-runner: *' -or $_ -like 'Session of rpa-runner: *' }).Count | Should -BeGreaterThan 0
      $output | Should -Contain "Last sign-in or sign-out failure of rpa-runner: $failure"
      $output | Should -Contain "Supervisor log: $(Join-Path $script:SupervisorDir 'supervisor.log')"
      # What n8n needs stays as in the signed-in mode: the public ports, which the supervisor listens on.
      $output | Should -Contain "Runner fingerprint: $($script:RunnerFingerprint)"
      $text = $output -join "`n"
      $text.Contains($script:RunnerToken) | Should -BeFalse
      $text.Contains($script:BrowserToken) | Should -BeFalse
    }

    It 'says when no failure is recorded' {
      Set-Content -LiteralPath $script:StateFile -Value (@{ sessionId = 3; logonTime = '2026-11-10T10:00:00+00:00'; lastFailure = $null } | ConvertTo-Json)
      @(& $script:ShowScript) | Should -Contain 'Last sign-in or sign-out failure of rpa-runner: none recorded'
      Remove-Item -LiteralPath $script:StateFile
      @(& $script:ShowScript) | Should -Contain 'Last sign-in or sign-out failure of rpa-runner: none recorded'
    }

    # As for the bot user, or a window that is not run as administrator: the file is there and cannot be read.
    It 'says that the state file can be read by administrators only when it cannot read it, and goes on' {
      Set-Content -LiteralPath $script:StateFile -Value (@{ lastFailure = 'Timeout: made up.' } | ConvertTo-Json)
      if ($env:OS -eq 'Windows_NT') { & icacls.exe $script:StateFile /inheritance:r | Out-Null } else { & chmod 000 $script:StateFile }
      try {
        $output = @(& $script:ShowScript)
        $output | Should -Contain "Last sign-in or sign-out failure of rpa-runner: $($script:StateFile) can be read by administrators only; run this from an administrator PowerShell."
        $output | Should -Contain "Supervisor log: $(Join-Path $script:SupervisorDir 'supervisor.log')"
        ($output -join "`n") | Should -Not -Match 'none recorded|made up'
      } finally {
        if ($env:OS -eq 'Windows_NT') { & icacls.exe $script:StateFile /reset | Out-Null } else { & chmod 644 $script:StateFile }
        Remove-Item -LiteralPath $script:StateFile -Force
      }
    }

    # A blocked supervisor still shows as running. The service is made up here: a function of the name the script calls
    # stands in for the cmdlet, with this test's own process as the service's.
    It 'says that sign-ins are blocked when the last failure of the running service says so, and not for one from before its start' {
      $blocked = 'WrongPassword: Windows refused the password of rpa-runner. No further sign-in is tried until the RPA Supervisor service is restarted.'
      Set-Content -LiteralPath $script:StateFile -Value (@{ lastFailure = $blocked } | ConvertTo-Json)
      function global:Get-CimInstance { [pscustomobject]@{ State = 'Running'; ProcessId = $PID } }
      try {
        $output = @(& $script:ShowScript)
        $output | Should -Contain 'Supervisor: running'
        $output | Should -Contain "Last sign-in or sign-out failure of rpa-runner: $blocked"
        $output | Should -Contain "Supervisor: sign-ins are blocked until the service is restarted. Store the right password with rpa set-password, which restarts it, or fix the cause and run: Restart-Service 'RPA Supervisor'"
        # Written before the service started: that block ended with the restart.
        (Get-Item -LiteralPath $script:StateFile).LastWriteTime = (Get-Process -Id $PID).StartTime.AddMinutes(-1)
        ((@(& $script:ShowScript)) -join "`n") | Should -Not -Match 'sign-ins are blocked'
      } finally {
        Remove-Item -LiteralPath function:\Get-CimInstance
        Remove-Item -LiteralPath $script:StateFile -Force
      }
    }

    # An enrolled machine: whether the RPA Supervisor is connected to RPA Control now, as it wrote into its state file
    # last (control), and only while the service runs. The service is made up as above.
    It 'says for an enrolled machine whether the RPA Supervisor is connected to RPA Control now and, when it is not, the last reason' {
      $connectionFile = Join-Path $script:MadeUpData 'connection.json'
      Set-Content -LiteralPath $connectionFile -Value (@{ url = 'https://rpa.example.com/'; machineId = '6f1d2c3b-4a59-4e6f-8a7b-9c0d1e2f3a4b'; keyName = 'rpa-machine-0a1b2c3d' } | ConvertTo-Json)
      $connected = 'connected as BOTPC-01 in pool erp, since 2026-12-04 09:30:00 UTC'
      $ended = 'not connected: at 2026-12-04 09:41:07 UTC the connection ended: no answer within 10 s. It connects again'
      function global:Get-CimInstance { [pscustomobject]@{ State = 'Running'; ProcessId = $PID } }
      try {
        Set-Content -LiteralPath $script:StateFile -Value (@{ lastFailure = $null; control = $connected } | ConvertTo-Json)
        $output = @(& $script:ShowScript -Status)
        $output | Should -Contain "Connection to RPA Control: $connected."
        $output | Should -Contain 'Last sign-in or sign-out failure of rpa-runner: none recorded'
        $where = 'RPA Control: https://rpa.example.com/, machine id 6f1d2c3b-4a59-4e6f-8a7b-9c0d1e2f3a4b. Its connection errors are in ' + (Join-Path $script:SupervisorDir 'supervisor.log')
        $output | Should -Contain $where
        $output.IndexOf("Connection to RPA Control: $connected.") | Should -Be ($output.IndexOf($where) + 1)
        # n8n never connects to a machine that dials out: the mode line says who sends the run, by install.json's connection.
        $output | Should -Contain 'Mode: unattended. The RPA Supervisor signs rpa-runner in when n8n connects, and out 15 s after the last connection.'
        $installFile = Join-Path $script:MadeUpInstall 'install.json'
        $before = Get-Content -LiteralPath $installFile -Raw
        try {
          $outbound = $before | ConvertFrom-Json
          $outbound | Add-Member -NotePropertyName connection -NotePropertyValue 'outbound' -Force
          Set-Content -LiteralPath $installFile -Value ($outbound | ConvertTo-Json) -Encoding UTF8
          $dialsOut = @(& $script:ShowScript -Status)
          $dialsOut | Should -Contain 'Mode: unattended. The RPA Supervisor signs rpa-runner in for each run RPA Control sends, and out 15 s after the run.'
          ($dialsOut -join "`n") | Should -Not -Match 'when n8n connects'
        } finally { Set-Content -LiteralPath $installFile -Value $before -Encoding UTF8 -NoNewline }
        Set-Content -LiteralPath $script:StateFile -Value (@{ lastFailure = $null; control = $ended } | ConvertTo-Json)
        @(& $script:ShowScript -Status) | Should -Contain "Connection to RPA Control: $ended."
        Set-Content -LiteralPath $script:StateFile -Value (@{ lastFailure = $null } | ConvertTo-Json)
        @(& $script:ShowScript -Status) | Should -Contain 'Connection to RPA Control: not known: the RPA Supervisor has not recorded it yet. Its log says more.'
        # What the service wrote while it ran says nothing once it has stopped.
        function global:Get-CimInstance { [pscustomobject]@{ State = 'Stopped'; ProcessId = 0 } }
        Set-Content -LiteralPath $script:StateFile -Value (@{ lastFailure = $null; control = $connected } | ConvertTo-Json)
        $output = @(& $script:ShowScript -Status)
        $output | Should -Contain 'Connection to RPA Control: not connected: the service RPA Supervisor, which holds the connection, does not run.'
        ($output -join "`n") | Should -Not -Match 'connected as BOTPC-01'
        # Without connection.json the machine is not enrolled, and nothing is said about a connection.
        Remove-Item -LiteralPath $connectionFile -Force
        ((@(& $script:ShowScript -Status)) -join "`n") | Should -Not -Match 'Connection to RPA Control'
      } finally {
        Remove-Item -LiteralPath function:\Get-CimInstance
        Remove-Item -LiteralPath $connectionFile, $script:StateFile -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

# rpa status on a machine enrolled with RPA Control: one line on whether Windows TLS has a post-quantum hybrid group on,
# read with Get-TlsEccCurve (mocked here) and never changed: the setting is the machine's, and the operator's choice.
Describe 'The post-quantum line of rpa status' {
  BeforeAll {
    $script:ShowSource = Join-Path (Join-Path $script:InstallerDir 'scripts') 'Show-RpaConnection.ps1'
    $ast = [Management.Automation.Language.Parser]::ParseFile($script:ShowSource, [ref]$null, [ref]$null)
    $script:PostQuantumFunction = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-PostQuantumLine' }, $true))[0].Extent.Text
  }

  It 'says <Expected> when Windows lists <Why>' -ForEach @(
    @{ Why = 'x25519_mlkem768 first'; Groups = @('x25519_mlkem768', 'curve25519', 'NistP256', 'NistP384'); Expected = 'Post-quantum key exchange (Windows TLS): on (x25519_mlkem768 first)' }
    @{ Why = 'secp384r1_mlkem1024 first'; Groups = @('secp384r1_mlkem1024', 'NistP384'); Expected = 'Post-quantum key exchange (Windows TLS): on (secp384r1_mlkem1024 first)' }
    @{ Why = 'objects with a Name, x25519_mlkem768 first'; Groups = @([pscustomobject]@{ Name = 'x25519_mlkem768' }, [pscustomobject]@{ Name = 'curve25519' }); Expected = 'Post-quantum key exchange (Windows TLS): on (x25519_mlkem768 first)' }
    @{ Why = 'a hybrid group after a classical one'; Groups = @('curve25519', 'x25519_mlkem768', 'NistP256'); Expected = 'Post-quantum key exchange (Windows TLS): on, but x25519_mlkem768 comes after curve25519, which Windows offers first' }
    @{ Why = 'its default groups only'; Groups = @('curve25519', 'NistP256', 'NistP384'); Expected = 'Post-quantum key exchange (Windows TLS): off, or this Windows build does not have it' }
    @{ Why = 'nothing'; Groups = @(); Expected = 'Post-quantum key exchange (Windows TLS): off, or this Windows build does not have it' }
  ) {
    . ([scriptblock]::Create($script:PostQuantumFunction))
    # A stand-in where Windows's TLS module is not there, so that the mock has a command to replace.
    function Get-TlsEccCurve { }
    $script:TlsGroups = $Groups
    Mock Get-TlsEccCurve { $script:TlsGroups }
    Get-PostQuantumLine | Should -BeExactly $Expected
    Should -Invoke Get-TlsEccCurve -Times 1 -Exactly
  }

  It 'says the list could not be read, with the reason, when Get-TlsEccCurve fails' {
    . ([scriptblock]::Create($script:PostQuantumFunction))
    function Get-TlsEccCurve { }
    Mock Get-TlsEccCurve { throw 'made-up failure' }
    Get-PostQuantumLine | Should -BeExactly 'Post-quantum key exchange (Windows TLS): could not be read (Get-TlsEccCurve: made-up failure)'
  }

  It 'is shown by rpa status for an enrolled machine, after the route, and no script changes the TLS groups' {
    $source = Get-Content -Raw -LiteralPath $script:ShowSource
    @([regex]::Matches($source, [regex]::Escape('Write-Output (Get-PostQuantumLine)'))).Count | Should -Be 1
    $source.IndexOf('Write-Output (Get-PostQuantumLine)') | Should -BeGreaterThan $source.IndexOf('The way to RPA Control could not be found')
    $source.IndexOf('Write-Output (Get-PostQuantumLine)') | Should -BeLessThan $source.IndexOf("elseif (`$install.connection -eq 'outbound')")
    $tests = Join-Path $script:InstallerDir 'test'
    $files = @(Get-ChildItem -LiteralPath $script:InstallerDir -Recurse -File | Where-Object { $_.Extension -in '.ps1', '.psm1', '.psd1', '.cmd' -and -not $_.FullName.StartsWith($tests) })
    $files.Count | Should -BeGreaterThan 5
    foreach ($file in $files) { Get-Content -Raw -LiteralPath $file.FullName | Should -Not -Match '(Enable|Disable)-TlsEccCurve' -Because $file.FullName }
  }
}

# The short commands: rpa.cmd in the install folder runs scripts\rpa.ps1, which runs Show-RpaConnection.ps1 or
# RpaPolicy.exe. In a made-up install both are stand-ins that print what they were given, one argument per line.
Describe 'The rpa command' {
  BeforeAll {
    $script:RpaRoot = Join-Path ([IO.Path]::GetTempPath()) ('rpa-cmd-' + [guid]::NewGuid().ToString('N'))
    $install = Join-Path $script:RpaRoot 'RPA Runner'
    $scripts = Join-Path $install 'scripts'
    $runner = Join-Path $install 'runner'
    New-Item -ItemType Directory -Force -Path $scripts, $runner | Out-Null
    Copy-Item -LiteralPath (Join-Path $script:InstallerDir 'rpa.cmd') -Destination $install
    Copy-Item -LiteralPath (Join-Path (Join-Path $script:InstallerDir 'scripts') 'rpa.ps1') -Destination $scripts
    $script:RpaScript = Join-Path $scripts 'rpa.ps1'
    $script:RpaCmd = Join-Path $install 'rpa.cmd'
    # rpa.cmd starts it with -File, which reads -ShowTokens and -Address as parameters: so do these tests.
    $script:Shell = (Get-Process -Id $PID).Path
    Set-Content -LiteralPath (Join-Path $scripts 'Show-RpaConnection.ps1') -Value @'
param([switch]$ShowTokens, [string]$Address, [switch]$Status)
'Show-RpaConnection.ps1'
foreach ($name in @($PSBoundParameters.Keys | Sort-Object)) { '-{0} {1}' -f $name, $PSBoundParameters[$name] }
exit 4
'@
    # A stand-in for RpaPolicy.exe that prints each argument in brackets and exits with 3, as the tool does when the
    # answer is no.
    $script:PolicyTool = Join-Path $runner 'RpaPolicy.exe'
    if ($env:OS -eq 'Windows_NT') {
      Add-Type -OutputType ConsoleApplication -OutputAssembly $script:PolicyTool -TypeDefinition @'
public static class Program {
  public static int Main(string[] args) { foreach (string arg in args) System.Console.WriteLine("[" + arg + "]"); return 3; }
}
'@
    } else {
      [IO.File]::WriteAllText($script:PolicyTool, "#!/bin/sh`nfor a in `"`$@`"; do printf '[%s]\n' `"`$a`"; done`nexit 3`n")
      & chmod +x $script:PolicyTool
    }
    # A stand-in for RpaSupervisor.exe enroll: prints each argument in brackets and whether its input was the token
    # (never the token itself; when it was not, its length and the code points of what is not A-Z a-z 0-9 - _); it
    # refuses (exit 1) a URL with "refused" in it, as the program does when RPA Control refuses, and one with "taken" in
    # it with the program's words for RPA Control's name_taken on its error output.
    $script:Token = 'rpa_et_MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM'
    # The proxy's password rpa enroll -ProxyCredentialFile reads (a made-up one), with the user name CORP\bot.
    $script:RpaProxyPassword = 'made-up-' + [guid]::NewGuid().ToString('N')
    # A PAC file's URL with a made-up key in its query, which rpa enroll and rpa set-route take only from -ProxyFile.
    $script:RpaPacKey = 'made-up-pac-key-' + [guid]::NewGuid().ToString('N')
    $script:RpaPacUrl = 'https://wpad.example.com/proxy.pac?key=' + $script:RpaPacKey
    if ($env:OS -eq 'Windows_NT') {
      Add-Type -OutputType ConsoleApplication -OutputAssembly (Join-Path $runner 'RpaSupervisor.exe') -TypeDefinition (@'
public static class Program {
  public static int Main(string[] args) {
    foreach (string arg in args) System.Console.WriteLine("[" + arg + "]");
    if (args.Length > 0 && args[0] == "set-route") return SetRoute(args);
    string line = System.Console.In.ReadLine();
    if (line == "TOKEN") System.Console.WriteLine("token on the input");
    else if (line == null) System.Console.WriteLine("no token on the input: no line");
    else {
      System.Text.StringBuilder odd = new System.Text.StringBuilder();
      for (int i = 0; i < line.Length; i++) {
        char c = line[i];
        if (!((c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '-' || c == '_')) odd.Append(" U+" + ((int)c).ToString("X4") + " at " + i);
      }
      System.Console.WriteLine("no token on the input: " + line.Length + " characters," + (odd.Length == 0 ? " none outside A-Z a-z 0-9 - _" : odd.ToString()));
    }
    if (System.Array.IndexOf(args, "--proxy") >= 0) System.Console.WriteLine(ProxyLine(System.Console.In.ReadLine()));
    if (System.Array.IndexOf(args, "--proxy-credential") >= 0) {
      System.Console.WriteLine(System.Console.In.ReadLine() == "PROXYUSER" ? "proxy user on the input" : "no proxy user on the input");
      System.Console.WriteLine(System.Console.In.ReadLine() == "PROXYPASSWORD" ? "proxy password on the input" : "no proxy password on the input");
    }
    foreach (string arg in args) if (arg.Contains("taken")) { System.Console.Error.WriteLine("The enrollment did not go through: RPA Control at taken.example.com:443 refused the enrollment as BOTPC-01: HTTP 409 name_taken."); return 1; }
    foreach (string arg in args) if (arg.Contains("refused")) return 1;
    return 0;
  }
  // Whether the proxy's line of the input is the address or the PAC URL these tests give (never the line itself).
  static string ProxyLine(string line) {
    if (line == "http://proxy.example.com:3128") return "proxy on the input";
    if (line == "PACURL") return "PAC URL on the input";
    return "no proxy on the input";
  }
  // set-route: no token; as the program, first refused without --ca when connection.json pins a CA, before the input
  // is read; then the route's lines, then, for a CA file with "refused" in its path, the program's words for RPA
  // Control not answering by the new route.
  static int SetRoute(string[] args) {
    string connection = System.IO.Path.Combine(System.Environment.GetEnvironmentVariable("ProgramData"), "RPA Runner", "connection.json");
    if (System.Array.IndexOf(args, "--ca") < 0 && System.IO.File.Exists(connection) && System.IO.File.ReadAllText(connection).Contains("\"ca\"")) {
      System.Console.Error.WriteLine("This machine pins RPA Control's CA (made up): give -ControlCa. Nothing was changed.");
      return 2;
    }
    if (System.Array.IndexOf(args, "--proxy") >= 0) System.Console.WriteLine(ProxyLine(System.Console.In.ReadLine()));
    if (System.Array.IndexOf(args, "--proxy-credential") >= 0) {
      System.Console.WriteLine(System.Console.In.ReadLine() == "PROXYUSER" ? "proxy user on the input" : "no proxy user on the input");
      System.Console.WriteLine(System.Console.In.ReadLine() == "PROXYPASSWORD" ? "proxy password on the input" : "no proxy password on the input");
    }
    foreach (string arg in args) if (arg.Contains("refused")) {
      System.Console.Error.WriteLine("RPA Control at rpa.example.com:443 could not be reached by the route given: made up.");
      System.Console.Error.WriteLine("Nothing was changed: this machine keeps the route it had, and the RPA Supervisor was not restarted.");
      return 1;
    }
    System.Console.WriteLine("route written");
    return 0;
  }
}
'@).Replace('TOKEN', $script:Token).Replace('PROXYUSER', 'CORP\\bot').Replace('PROXYPASSWORD', $script:RpaProxyPassword).Replace('PACURL', $script:RpaPacUrl)
    }
    # The install's record, which rpa enroll reads first and changes after an enrollment.
    $script:RpaInstallFile = Join-Path $install 'install.json'
    function Set-RpaTestInstall([hashtable]$Record) {
      [IO.File]::WriteAllText($script:RpaInstallFile, ($Record | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
    }
    $script:Unattended = @{ version = '0.3.0'; user = 'rpa-runner'; mode = 'unattended'; runnerPort = 8765; runnerInnerPort = 18765; idleSeconds = 15; listenAddresses = @('0.0.0.0'); allowFrom = @('10.0.0.5') }
    $script:Usage = @(
      'Usage:'
      '  rpa connection [-ShowTokens] [-Address <name or address>]   the lines and values for the n8n credentials'
      '  rpa status                                                 the programs, the mode, the sessions and RPA Control'
      '  rpa policy apply <file>                                    RpaPolicy.exe apply <file>: shows the change and asks'
      '  rpa enroll -ControlUrl <url> [-Name <name>] [-KeepInbound] enrolls with RPA Control (the token is read from the input)'
      '             [{-Proxy <address or PAC URL> | -ProxyFile <file>} [-ProxyCredentialFile <file> | -ProxyCredential]]'
      '             [-ControlCa <file>]'
      '  rpa set-route [{-Proxy <address or PAC URL> | -ProxyFile <file>} [-ProxyCredentialFile <file> | -ProxyCredential]]'
      '                [-ControlCa <file>]                          changes how this enrolled machine reaches RPA Control (no token)'
      '  rpa set-password                                           stores a new password of the bot user (read from the input)'
      '  rpa diag [<folder or .zip file>]                           writes one zip for support, without passwords, tokens or keys'
    )
    # A folder in place of %ProgramData% for rpa.ps1, so that it finds an RPA Runner\connection.json (an enrolled
    # machine) or none, without touching this machine's.
    $script:RpaProgramData = Join-Path $script:RpaRoot 'ProgramData'
    $script:RpaConnectionFile = Join-Path (Join-Path $script:RpaProgramData 'RPA Runner') 'connection.json'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $script:RpaConnectionFile) | Out-Null
    # Runs rpa.ps1 with -Arguments and -InputText piped in, with that folder as %ProgramData%; -Enrolled puts a
    # connection.json there first, -Pinned one that pins a CA.
    function Invoke-RpaWithProgramData([string[]]$Arguments, [string]$InputText, [switch]$Enrolled, [switch]$Pinned) {
      Remove-Item -LiteralPath $script:RpaConnectionFile -ErrorAction SilentlyContinue
      if ($Enrolled) { [IO.File]::WriteAllText($script:RpaConnectionFile, '{"url":"https://rpa.example.com","machineId":"i8AdfsWD1_s4V5Rk6lEhRg","keyName":"rpa-machine-0a1b2c3d"}') }
      if ($Pinned) { [IO.File]::WriteAllText($script:RpaConnectionFile, '{"url":"https://rpa.example.com","machineId":"i8AdfsWD1_s4V5Rk6lEhRg","keyName":"rpa-machine-0a1b2c3d","ca":"-----BEGIN CERTIFICATE-----\nmade up\n-----END CERTIFICATE-----\n"}') }
      $saved = $env:ProgramData
      $env:ProgramData = $script:RpaProgramData
      try { @($InputText | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript @Arguments) }
      finally { $env:ProgramData = $saved }
    }
  }
  AfterAll { Remove-Item -LiteralPath $script:RpaRoot -Recurse -Force -ErrorAction SilentlyContinue }

  It 'rpa <Typed> runs <What>' -ForEach @(
    @{ Typed = 'connection'; Arguments = @('connection'); What = 'Show-RpaConnection.ps1'; Expected = @('Show-RpaConnection.ps1'); Code = 4 }
    @{ Typed = 'connection -ShowTokens -Address fd00::20'; Arguments = @('connection', '-ShowTokens', '-Address', 'fd00::20'); What = 'Show-RpaConnection.ps1 -ShowTokens -Address fd00::20'; Expected = @('Show-RpaConnection.ps1', '-Address fd00::20', '-ShowTokens True'); Code = 4 }
    @{ Typed = 'status'; Arguments = @('status'); What = 'Show-RpaConnection.ps1 -Status'; Expected = @('Show-RpaConnection.ps1', '-Status True'); Code = 4 }
    @{ Typed = 'policy apply <a path with spaces and = , ; & ^ %>'; Arguments = @('policy', 'apply', (Join-Path ([IO.Path]::GetTempPath()) 'rpa made up/a b/RPA recordings/x=1,2;3&4^5%6.json')); What = 'RpaPolicy.exe apply with the path as one argument'; Expected = @('[apply]', ('[{0}]' -f (Join-Path ([IO.Path]::GetTempPath()) 'rpa made up/a b/RPA recordings/x=1,2;3&4^5%6.json'))); Code = 3 }
  ) {
    $output = @(& $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript @Arguments)
    $output | Should -BeExactly $Expected
    $LASTEXITCODE | Should -Be $Code
  }

  It 'says how it is used for <Why>, and runs nothing' -ForEach @(
    @{ Why = 'no command'; Arguments = @() }
    @{ Why = 'another command'; Arguments = @('install') }
    @{ Why = 'policy without apply'; Arguments = @('policy', 'show', 'x.json') }
    @{ Why = 'policy apply without a file'; Arguments = @('policy', 'apply') }
    @{ Why = 'connection with more words'; Arguments = @('connection', 'now') }
    @{ Why = 'status with -ShowTokens'; Arguments = @('status', '-ShowTokens') }
    @{ Why = 'policy with -Address'; Arguments = @('policy', 'apply', 'x.json', '-Address', 'h') }
    @{ Why = 'enroll without -ControlUrl'; Arguments = @('enroll') }
    @{ Why = 'enroll with -ShowTokens'; Arguments = @('enroll', '-ControlUrl', 'https://rpa.example.com', '-ShowTokens') }
    @{ Why = 'status with -ControlUrl'; Arguments = @('status', '-ControlUrl', 'https://rpa.example.com') }
    @{ Why = 'connection with -Proxy'; Arguments = @('connection', '-Proxy', 'http://proxy.example.com:3128') }
    @{ Why = 'enroll with -ControlCa but no -ControlUrl'; Arguments = @('enroll', '-ControlCa', 'ca.pem') }
    @{ Why = 'set-password with a word after it (a password is never an argument)'; Arguments = @('set-password', 'Secret-1') }
    @{ Why = 'set-password with -ShowTokens'; Arguments = @('set-password', '-ShowTokens') }
    @{ Why = 'set-password with -ControlUrl'; Arguments = @('set-password', '-ControlUrl', 'https://rpa.example.com') }
    @{ Why = 'set-route with -ControlUrl (the enrolled address stays)'; Arguments = @('set-route', '-ControlUrl', 'https://rpa.example.com') }
    @{ Why = 'set-route with -Name (the name stays)'; Arguments = @('set-route', '-Name', 'BOTPC-01') }
    @{ Why = 'set-route with a word after it'; Arguments = @('set-route', 'http://proxy.example.com:3128') }
    @{ Why = 'set-route with -KeepInbound'; Arguments = @('set-route', '-KeepInbound') }
    @{ Why = 'diag with two folders'; Arguments = @('diag', 'a', 'b') }
    @{ Why = 'diag with -ShowTokens'; Arguments = @('diag', '-ShowTokens') }
    @{ Why = 'diag with -Proxy'; Arguments = @('diag', '-Proxy', 'http://proxy.example.com:3128') }
    @{ Why = 'status with -ProxyFile'; Arguments = @('status', '-ProxyFile', 'pac-url.txt') }
  ) {
    $output = @(& $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript @Arguments)
    $output | Should -BeExactly $script:Usage
    $LASTEXITCODE | Should -Be 1
  }

  It 'rpa.cmd hands its arguments over as they were typed, to Windows PowerShell by its full path' {
    $text = [IO.File]::ReadAllText((Join-Path $script:InstallerDir 'rpa.cmd'))
    $text | Should -Match ([regex]::Escape('"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\rpa.ps1" %*'))
    $text | Should -Match ([regex]::Escape('exit /b %ERRORLEVEL%'))
    # Each argument split out again (%1, shift) would split a path at = , and ; and drop its quotes.
    $text | Should -Not -Match '%~?[1-9]|\bshift\b|\bgoto\b|^:'
    @([IO.File]::ReadAllBytes((Join-Path $script:InstallerDir 'rpa.cmd')) | Where-Object { $_ -gt 127 }).Count | Should -Be 0
  }

  It 'rpa.cmd in cmd.exe passes a quoted path with spaces, = , and ; to the policy tool as one argument' -Skip:($env:OS -ne 'Windows_NT') {
    $output = @(& (Join-Path ([Environment]::SystemDirectory) 'cmd.exe') /d /c ('"{0}" policy apply "C:\Users\a b\RPA recordings\x=1,2;3.json"' -f $script:RpaCmd))
    $output | Should -BeExactly @('[apply]', '[C:\Users\a b\RPA recordings\x=1,2;3.json]')
    $LASTEXITCODE | Should -Be 3
    $output = @(& (Join-Path ([Environment]::SystemDirectory) 'cmd.exe') /d /c ('"{0}" connection -ShowTokens' -f $script:RpaCmd))
    $output | Should -BeExactly @('Show-RpaConnection.ps1', '-ShowTokens True')
    $LASTEXITCODE | Should -Be 4
  }

  # rpa enroll switches only an install with -Unattended whose RPA Supervisor is registered, and checks both before it
  # reads the token. Run where no service RPA Supervisor is registered (the windows job runs it before it installs).
  # rpa set-password through a stand-in of the installer's module in the install folder: the real decisions, with the
  # administrator check and the store replaced. The stand-in says whether the password it got is the one piped in,
  # never the password.
  Context 'rpa set-password' {
    BeforeAll {
      $install = Split-Path -Parent $script:RpaInstallFile
      $real = $script:InstallerDir.Replace("'", "''")
      Set-Content -LiteralPath (Join-Path $install 'RpaInstall.psd1') -Value "@{ ModuleVersion = '1.0'; RootModule = 'RpaInstall.psm1' }"
      Set-Content -LiteralPath (Join-Path $install 'RpaInstall.psm1') -Value (@'
foreach ($file in 'RpaInstall.Plan.ps1', 'RpaInstall.SignIn.ps1', 'RpaInstall.Machine.ps1') { . (Join-Path 'REAL' $file) }
function Test-RpaAdministrator { $env:RPA_TEST_NOT_ADMIN -ne '1' }
function Get-RpaLayout { @{ InstallDir = ''; InstallFile = ''; SupervisorDir = '' } }
function Set-RpaBotPassword([hashtable]$Layout, [Security.SecureString]$Password) {
  $same = 'not the password piped in'
  if ((New-Object Net.NetworkCredential('', $Password)).Password -ceq $env:RPA_TEST_PASSWORD) { $same = 'the password piped in' }
  @{ Code = 5; Lines = @(('stand-in: {0}, {1}, read-only {2}' -f (Split-Path -Leaf $Layout.InstallFile), $same, $Password.IsReadOnly())) }
}
'@).Replace('REAL', $real)
      # A made-up password with spaces around it and inside it, which are part of it.
      $script:PipedPassword = ' made-up ' + [guid]::NewGuid().ToString('N') + ' '
    }
    AfterEach {
      $env:RPA_TEST_PASSWORD = $null
      $env:RPA_TEST_NOT_ADMIN = $null
    }

    It 'takes the password from the input as it is and hands it on as a read-only SecureString' {
      Set-RpaTestInstall $script:Unattended
      $env:RPA_TEST_PASSWORD = $script:PipedPassword
      $output = @($script:PipedPassword | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript set-password)
      $output | Should -BeExactly @('stand-in: install.json, the password piped in, read-only True')
      $LASTEXITCODE | Should -Be 5
    }

    It 'refuses <Why> before it reads the password, and says nothing of it' -ForEach @(
      @{ Why = 'a prompt that is not an administrator''s'; NotAdmin = $true; Record = $null; Expected = 'rpa set-password stores the password where only SYSTEM and administrators can read it: run it from an administrator PowerShell. Nothing was changed.' }
      @{ Why = 'an install where a person signs the bot user in'; NotAdmin = $false; Record = @{ version = '0.3.0'; user = 'rpa-runner'; mode = 'signedIn'; autoSignIn = $false }; Expected = 'This install keeps no password of rpa-runner: a person signs rpa-runner in. rpa set-password is for an install with -Unattended (the RPA Supervisor signs the bot user in) or -AutoSignIn. Nothing was changed.' }
    ) {
      if ($Record) { Set-RpaTestInstall $Record } else { Set-RpaTestInstall $script:Unattended }
      if ($NotAdmin) { $env:RPA_TEST_NOT_ADMIN = '1' }
      $before = [Convert]::ToBase64String([IO.File]::ReadAllBytes($script:RpaInstallFile))
      $output = @($script:PipedPassword | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript set-password)
      $output | Should -BeExactly @($Expected)
      $LASTEXITCODE | Should -Be 1
      [Convert]::ToBase64String([IO.File]::ReadAllBytes($script:RpaInstallFile)) | Should -BeExactly $before
    }

    It 'refuses where RPA is not installed' {
      Remove-Item -LiteralPath $script:RpaInstallFile -Force -ErrorAction SilentlyContinue
      $output = @($script:PipedPassword | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript set-password)
      $output.Count | Should -Be 1
      $output[0] | Should -Match '^RPA is not installed here: .*install\.json cannot be read\. Nothing was changed\.$'
      $LASTEXITCODE | Should -Be 1
      Set-RpaTestInstall $script:Unattended
    }

    It 'refuses an empty password' {
      Set-RpaTestInstall $script:Unattended
      $output = @('' | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript set-password)
      $output | Should -BeExactly @('No password was given. Nothing was changed.')
      $LASTEXITCODE | Should -Be 1
    }

    It 'has no parameter a password could be given with' {
      $tokens = $null
      $errors = $null
      $ast = [Management.Automation.Language.Parser]::ParseFile($script:RpaScript, [ref]$tokens, [ref]$errors)
      $names = @($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath })
      $names | Should -Not -BeNullOrEmpty
      @($names | Where-Object { $_ -match 'Password|Secret' }) | Should -BeNullOrEmpty
    }
  }

  # rpa diag on a made-up machine: the install folder above (with a stand-in of the installer's module whose
  # administrator check a variable turns off) and a data folder under a made-up ProgramData. Every kind of secret a
  # machine holds is planted where rpa diag reads (the logs, also in UTF-16, the JSON files, the token files) and beside
  # it: a link and a second name (a hard link) in logs\ that lead to a file only administrators should read. None may be
  # in the zip, as UTF-8 or as UTF-16, in its own bytes or in any file in it. The secrets are made at run time.
  Context 'rpa diag' -Skip:($env:OS -ne 'Windows_NT') {
    BeforeAll {
      $install = Split-Path -Parent $script:RpaInstallFile
      Set-Content -LiteralPath (Join-Path $install 'RpaInstall.psd1') -Value "@{ ModuleVersion = '1.0'; RootModule = 'RpaInstall.psm1' }"
      Set-Content -LiteralPath (Join-Path $install 'RpaInstall.psm1') -Value 'function Test-RpaAdministrator { $env:RPA_TEST_NOT_ADMIN -ne ''1'' }'
      Set-Content -LiteralPath (Join-Path $install 'VERSION') -Value '0.3.0'
      $script:DiagProgramData = Join-Path $script:RpaRoot 'ProgramData'
      $data = Join-Path $script:DiagProgramData 'RPA Runner'
      $script:DiagData = $data
      $logs = Join-Path $data 'logs'
      $supervisor = Join-Path $data 'supervisor'
      $outside = Join-Path $script:RpaRoot 'outside'
      $script:DiagOut = Join-Path $script:RpaRoot 'diag-out'
      New-Item -ItemType Directory -Force -Path $logs, $supervisor, $outside, $script:DiagOut | Out-Null

      function New-MadeUpSecret([string]$Prefix, [int]$Length = 43) {
        $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
        $Prefix + (-join (1..$Length | ForEach-Object { $alphabet[(Get-Random -Maximum 64)] }))
      }
      $script:Planted = [ordered]@{
        'enrollment token' = New-MadeUpSecret 'rpa_et_'
        'client key' = New-MadeUpSecret 'rpa_ck_'
        'channel secret' = New-MadeUpSecret 'rpa_ch_'
        'admin key' = New-MadeUpSecret 'rpa_ak_'
        'session cookie' = New-MadeUpSecret 'rpa_cs_'
        'runner token' = New-MadeUpSecret 'r' 47
        'browser token' = New-MadeUpSecret 'b' 47
        'bearer token' = New-MadeUpSecret 'e' 39
        'basic credential' = New-MadeUpSecret 'c' 31
        'proxy password' = New-MadeUpSecret 'p' 23
        'PAC key' = New-MadeUpSecret 'k' 23
        'bot user password' = New-MadeUpSecret 'u' 23
        'machine key' = New-MadeUpSecret 'm' 63
        'typed value' = New-MadeUpSecret 't' 23
      }
      $s = $script:Planted
      function Write-Utf8([string]$Path, [string]$Text) { [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding $false)) }

      Write-Utf8 (Join-Path $data 'token') ($s['runner token'] + "`r`n")
      Write-Utf8 (Join-Path $data 'browser-token') ($s['browser token'] + "`r`n")
      Write-Utf8 (Join-Path $logs 'runner.log') ((@(
            '2026-12-03T08:00:00.000Z INFO a line without a secret'
            ('2026-12-03T08:00:01.000Z WARN enrollment {0}' -f $s['enrollment token'])
            ('2026-12-03T08:00:02.000Z WARN Authorization: Bearer {0}' -f $s['bearer token'])
            ('2026-12-03T08:00:03.000Z WARN client {0} channel {1} admin {2} cookie {3}' -f $s['client key'], $s['channel secret'], $s['admin key'], $s['session cookie'])
            ('2026-12-03T08:00:04.000Z WARN tokens {0} and {1}' -f $s['runner token'], $s['browser token'])
            ('2026-12-03T08:00:05.000Z WARN proxy http://CORP%5Cbot:{0}@proxy.example.com:3128 pac https://pac.example.com/proxy.pac?key={1}' -f $s['proxy password'], $s['PAC key'])
            ('2026-12-03T08:00:06.000Z WARN Proxy-Authorization: Basic {0}' -f $s['basic credential'])
          ) -join "`r`n") + "`r`n")
      # The output files, in UTF-16 with and without its byte order mark, as Windows PowerShell writes text.
      [IO.File]::WriteAllText((Join-Path $logs 'runner.out.log'), ('{0} {1}' -f $s['runner token'], $s['client key']), [Text.Encoding]::Unicode)
      [IO.File]::WriteAllBytes((Join-Path $logs 'runner.err.log'), [Text.Encoding]::Unicode.GetBytes(('{0} {1}' -f $s['browser token'], $s['channel secret'])))
      Write-Utf8 (Join-Path $logs 'start-runner.log') ('starting with {0}' -f $s['enrollment token'])
      Write-Utf8 (Join-Path $logs 'browser.err.log') ('RPA browser: Bearer {0}' -f $s['bearer token'])
      Write-Utf8 (Join-Path $logs 'runner-20261101.log') ('an earlier version with {0}' -f $s['admin key'])
      # An earlier daily file (they had no cap) above the 51 MB that rpa diag reads, with a client key laid across the
      # cut: its head (the line's start, rpa_ck_ and 20 characters) is before it, its tail after it. Without its head
      # the tail matches no rule, so the cut line must be left out whole.
      $script:CutSecret = New-MadeUpSecret 'rpa_ck_'
      $script:CutTail = $script:CutSecret.Substring(27)
      $line = [Text.Encoding]::ASCII.GetBytes(('2026-11-02T08:00:00.000Z WARN client {0}' -f $script:CutSecret) + "`n")
      $filler = [Text.Encoding]::ASCII.GetBytes((('x' * 1023) + "`n") * 1024)
      $big = [IO.File]::Open((Join-Path $logs 'runner-20261102.log'), 'CreateNew', 'Write', 'None')
      try {
        $big.Write($line, 0, $line.Length)
        for ($i = 0; $i -lt 51; $i++) { $big.Write($filler, 0, $filler.Length) }
        # The read starts 51 MB before the end: at byte 64, which is 27 characters into the key.
        $big.SetLength(64 + 51MB)
      } finally { $big.Dispose() }
      # What only administrators should read, which no rule knows the shape of, reached through logs\: a link and a hard
      # link the bot user could make there.
      $secretText = '{0} {1} {2}' -f $s['bot user password'], $s['machine key'], $s['typed value']
      Write-Utf8 (Join-Path $outside 'linked.txt') $secretText
      Write-Utf8 (Join-Path $outside 'hard-linked.txt') $secretText
      New-Item -ItemType SymbolicLink -Path (Join-Path $logs 'runner.1.log') -Target (Join-Path $outside 'linked.txt') | Out-Null
      New-Item -ItemType HardLink -Path (Join-Path $logs 'runner.2.log') -Target (Join-Path $outside 'hard-linked.txt') | Out-Null
      Write-Utf8 (Join-Path $supervisor 'supervisor.log') ((@(
            ('2026-12-03T08:00:00.000Z FAIL The enrollment did not go through: {0}' -f $s['enrollment token'])
            '2026-12-03T08:00:01.000Z INFO The RPA Supervisor started.'
            ('2026-12-03T08:00:02.000Z FAIL The connection to RPA Control stopped: Bearer {0}' -f $s['bearer token'])
          ) -join "`r`n") + "`r`n")
      Write-Utf8 (Join-Path $supervisor 'supervisor-state.json') (@{ sessionId = 3; logonTime = '2026-12-03T07:59:00Z'; lastFailure = ('WrongPassword: {0}' -f $s['client key']); control = 'connected as BOTPC-01 in pool erp, since 2026-12-03 08:00:03 UTC'; password = $s['bot user password'] } | ConvertTo-Json)
      Write-Utf8 (Join-Path $install 'install.log') ('rpa enroll: {0} Bearer {1}' -f $s['enrollment token'], $s['bearer token'])
      Set-RpaTestInstall @{
        version = '0.3.0'; user = 'rpa-runner'; mode = 'unattended'; connection = 'outbound'; runnerPort = 8765; runnerInnerPort = 18765; idleSeconds = 15
        listenAddresses = @('127.0.0.1'); allowFrom = 'none'; supervisorPassword = $s['bot user password']; token = $s['runner token']
        signInChanges = @(@{ kind = 'registry'; key = 'HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'; name = 'DefaultPassword'; existed = $true; type = 'String'; value = $s['bot user password'] })
      }
      Write-Utf8 (Join-Path $data 'connection.json') (@{
          url = 'https://rpa.example.com/'; machineId = 'i8AdfsWD1_s4V5Rk6lEhRg'; keyName = 'rpa-machine-0a1b2c3d'
          proxy = ('https://pac.example.com/{0}/proxy.pac?key={0}' -f $s['PAC key']); proxyCredential = $s['proxy password']; enrollmentToken = $s['enrollment token']; machineKey = $s['machine key']
        } | ConvertTo-Json)
      Write-Utf8 (Join-Path $data 'policy.json') (@{
          allowedApps = @(@{ exe = 'ErpDemo.exe'; path = 'C:\Program Files\ERP Demo\ErpDemo.exe'; allowedArgs = @(, @('--password', $s['typed value'])) })
          writeControls = @(@{ exe = 'ErpDemo.exe'; automationId = 'btnPost' }); gatedKeys = @('Ctrl+S'); maxFileBytes = 20971520; secret = $s['machine key']
        } | ConvertTo-Json -Depth 6)

      function Invoke-RpaDiag([string[]]$Arguments) {
        $saved = $env:ProgramData
        $env:ProgramData = $script:DiagProgramData
        try { @(& $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript diag @Arguments) }
        finally { $env:ProgramData = $saved }
      }
      # Every file under the made-up machine with its size and last write, to show that rpa diag changed none.
      function Get-RpaTestTree {
        @(Get-ChildItem -LiteralPath $script:RpaRoot -Recurse -Force -File | Where-Object { -not $_.FullName.StartsWith($script:DiagOut) } |
            ForEach-Object { '{0} {1} {2}' -f $_.FullName, $_.Length, $_.LastWriteTimeUtc.Ticks } | Sort-Object)
      }
      # The zip as text, one character per byte (Latin-1): the file itself, then each file in it uncompressed. A byte
      # sequence in it is found as a string.
      function Get-ZipBytes([string]$Path) {
        Add-Type -AssemblyName System.IO.Compression
        $latin = [Text.Encoding]::GetEncoding(28591)
        $parts = @($latin.GetString([IO.File]::ReadAllBytes($Path)))
        $zip = New-Object IO.Compression.ZipArchive([IO.File]::OpenRead($Path), [IO.Compression.ZipArchiveMode]::Read)
        try {
          foreach ($entry in $zip.Entries) {
            $memory = New-Object IO.MemoryStream
            $open = $entry.Open()
            try { $open.CopyTo($memory) } finally { $open.Dispose() }
            $parts += $latin.GetString($memory.ToArray())
          }
        } finally { $zip.Dispose() }
        $parts -join "`n"
      }
      function Get-ZipText([string]$Path, [string]$Name) {
        Add-Type -AssemblyName System.IO.Compression
        $zip = New-Object IO.Compression.ZipArchive([IO.File]::OpenRead($Path), [IO.Compression.ZipArchiveMode]::Read)
        try {
          $reader = New-Object IO.StreamReader($zip.GetEntry($Name).Open(), (New-Object Text.UTF8Encoding $false))
          try { $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally { $zip.Dispose() }
      }

      $script:DiagBefore = Get-RpaTestTree
      $script:DiagSaid = @(Invoke-RpaDiag @($script:DiagOut))
      $script:DiagCode = $LASTEXITCODE
      $script:DiagZip = @(Get-ChildItem -LiteralPath $script:DiagOut -Filter '*.zip')
      # Once: the zip holds 51 MB of the cut file.
      $script:DiagBytes = $null
      if ($script:DiagZip.Count -eq 1) { $script:DiagBytes = Get-ZipBytes $script:DiagZip[0].FullName }
    }
    AfterAll {
      $env:RPA_TEST_NOT_ADMIN = $null
      Set-RpaTestInstall $script:Unattended
    }

    It 'writes one zip where it was told, says so in its last line, and changes nothing else' {
      $script:DiagCode | Should -Be 0
      $script:DiagZip.Count | Should -Be 1
      $script:DiagZip[0].Name | Should -Match ('^rpa-diag-{0}-[0-9]{{8}}-[0-9]{{6}}\.zip$' -f [regex]::Escape(($env:COMPUTERNAME -replace '[^A-Za-z0-9._-]', '_')))
      $script:DiagSaid[-1] | Should -BeExactly ('{0} holds no passwords, tokens or keys; it holds the RPA logs, install.json, connection.json and policy.json without their secrets, the services and scheduled tasks, the package, Windows and WebView2 versions, the sessions, the proxy settings and the last connection error: send it to support as it is.' -f $script:DiagZip[0].FullName)
      Get-RpaTestTree | Should -BeExactly $script:DiagBefore
    }

    It 'holds no <Kind>, as UTF-8 or UTF-16' -ForEach @(
      @{ Kind = 'enrollment token' }, @{ Kind = 'client key' }, @{ Kind = 'channel secret' }, @{ Kind = 'admin key' }, @{ Kind = 'session cookie' }
      @{ Kind = 'runner token' }, @{ Kind = 'browser token' }, @{ Kind = 'bearer token' }, @{ Kind = 'basic credential' }, @{ Kind = 'proxy password' }
      @{ Kind = 'PAC key' }, @{ Kind = 'bot user password' }, @{ Kind = 'machine key' }, @{ Kind = 'typed value' }
    ) {
      $bytes = $script:DiagBytes
      $bytes | Should -Not -BeNullOrEmpty
      $latin = [Text.Encoding]::GetEncoding(28591)
      $secret = $script:Planted[$Kind]
      $bytes.Contains($latin.GetString([Text.Encoding]::UTF8.GetBytes($secret))) | Should -BeFalse
      $bytes.Contains($latin.GetString([Text.Encoding]::Unicode.GetBytes($secret))) | Should -BeFalse
    }

    It 'leaves out the line a file above 51 MB is cut in, so a secret laid across the cut leaves no tail, and says so' {
      $latin = [Text.Encoding]::GetEncoding(28591)
      $script:DiagBytes.Contains($latin.GetString([Text.Encoding]::UTF8.GetBytes($script:CutTail))) | Should -BeFalse
      $script:DiagBytes.Contains($latin.GetString([Text.Encoding]::Unicode.GetBytes($script:CutTail))) | Should -BeFalse
      # The whole lines after the cut are there.
      $cut = Get-ZipText $script:DiagZip[0].FullName 'logs/runner-20261102.log'
      $cut.Length | Should -BeGreaterThan 50MB
      $cut.StartsWith(('x' * 1023) + "`n") | Should -BeTrue
      $summary = (Get-ZipText $script:DiagZip[0].FullName 'rpa-diag.txt') -split "`r`n"
      $summary | Should -Contain ('  {0}: cut to its last 51 MB, from the first whole line in them' -f (Join-Path (Join-Path $script:DiagData 'logs') 'runner-20261102.log'))
    }

    It 'holds the logs it can read safely, and the JSON files with their named fields only' {
      Add-Type -AssemblyName System.IO.Compression
      $zip = New-Object IO.Compression.ZipArchive([IO.File]::OpenRead($script:DiagZip[0].FullName), [IO.Compression.ZipArchiveMode]::Read)
      try { $names = [string[]]@($zip.Entries | ForEach-Object { $_.FullName }) } finally { $zip.Dispose() }
      [Array]::Sort($names, [StringComparer]::Ordinal)
      $names | Should -BeExactly @('connection.json', 'install.json', 'install/install.log', 'logs/browser.err.log', 'logs/runner-20261101.log', 'logs/runner-20261102.log', 'logs/runner.err.log', 'logs/runner.log', 'logs/runner.out.log', 'logs/start-runner.log', 'policy.json', 'rpa-diag.txt', 'supervisor-state.json', 'supervisor/supervisor.log')
      $path = $script:DiagZip[0].FullName

      $runnerLog = Get-ZipText $path 'logs/runner.log'
      $runnerLog | Should -Match 'INFO a line without a secret'
      $runnerLog | Should -Match ([regex]::Escape('Authorization: Bearer [redacted]'))
      $runnerLog | Should -Match ([regex]::Escape('http://CORP%5Cbot:[redacted]@proxy.example.com:3128 pac https://pac.example.com/proxy.pac?[redacted]'))
      Get-ZipText $path 'logs/runner.out.log' | Should -BeExactly '[redacted] [redacted]'

      $installJson = Get-ZipText $path 'install.json' | ConvertFrom-Json
      @($installJson.PSObject.Properties | ForEach-Object { $_.Name }) | Should -BeExactly @('version', 'user', 'mode', 'connection', 'runnerPort', 'runnerInnerPort', 'allowFrom', 'idleSeconds', 'listenAddresses', 'signInChanges')
      @($installJson.signInChanges[0].PSObject.Properties | ForEach-Object { $_.Name }) | Should -BeExactly @('kind', 'key', 'name')
      $connection = Get-ZipText $path 'connection.json' | ConvertFrom-Json
      @($connection.PSObject.Properties | ForEach-Object { $_.Name }) | Should -BeExactly @('machineId', 'keyName', 'url', 'proxy', 'proxyCredential')
      $connection.url | Should -BeExactly 'https://rpa.example.com/'
      $connection.proxy | Should -BeExactly 'https://pac.example.com'
      $connection.proxyCredential | Should -Match '^\(left out'
      $policy = Get-ZipText $path 'policy.json' | ConvertFrom-Json
      @($policy.PSObject.Properties | ForEach-Object { $_.Name }) | Should -BeExactly @('maxFileBytes', 'gatedKeys', 'allowedApps', 'writeControls')
      $policy.allowedApps[0].exe | Should -BeExactly 'ErpDemo.exe'
      $policy.allowedApps[0].allowedArgs | Should -Match '^\(1 argument lists; left out'
      $state = Get-ZipText $path 'supervisor-state.json' | ConvertFrom-Json
      @($state.PSObject.Properties | ForEach-Object { $_.Name }) | Should -BeExactly @('sessionId', 'logonTime', 'lastFailure', 'control')
      $state.lastFailure | Should -BeExactly 'WrongPassword: [redacted]'
      $state.control | Should -BeExactly 'connected as BOTPC-01 in pool erp, since 2026-12-03 08:00:03 UTC'
    }

    It 'says what it is about the machine, the last error, and what it did not read and why' {
      $summary = (Get-ZipText $script:DiagZip[0].FullName 'rpa-diag.txt') -split "`r`n"
      foreach ($start in 'Package version: 0.3.0', 'Windows: ', 'Console session: ', 'WebView2 Runtime: ', 'Service RPA Supervisor: ', 'Scheduled task', 'Route to RPA Control (RpaSupervisor.exe route):') {
        @($summary | Where-Object { $_.StartsWith($start) }).Count | Should -BeGreaterThan 0 -Because $start
      }
      $summary | Should -Contain '  supervisor-state.json: WrongPassword: [redacted]'
      $summary | Should -Contain '  supervisor.log: 2026-12-03T08:00:02.000Z FAIL The connection to RPA Control stopped: Bearer [redacted]'
      $summary | Should -Contain ('  {0}: not read: it is a link (a reparse point), which is not followed' -f (Join-Path (Join-Path $script:DiagData 'logs') 'runner.1.log'))
      $summary | Should -Contain ('  {0}: not read: it has 2 names (a hard link), so it could be another file' -f (Join-Path (Join-Path $script:DiagData 'logs') 'runner.2.log'))
      $script:DiagSaid | Should -Contain ('{0}: not read: it is a link (a reparse point), which is not followed' -f (Join-Path (Join-Path $script:DiagData 'logs') 'runner.1.log'))
    }

    It 'reads no file through a junction put in the place of its folder after rpa diag looked at the folder' {
      $ast = [Management.Automation.Language.Parser]::ParseFile($script:RpaScript, [ref]$null, [ref]$null)
      $definition = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Add-RpaDiagTypes' }, $true))[0]
      . ([scriptblock]::Create($definition.Extent.Text))
      Add-RpaDiagTypes
      $root = Join-Path $script:RpaRoot 'junction-check'
      $logs = Join-Path $root 'logs'
      $other = Join-Path $root 'other'
      New-Item -ItemType Directory -Force -Path $logs, $other | Out-Null
      Set-Content -LiteralPath (Join-Path $logs 'runner.log') -Value 'the log' -NoNewline
      Set-Content -LiteralPath (Join-Path $other 'runner.log') -Value 'another file' -NoNewline
      $cut = $false
      $problem = $null
      # The folder as rpa diag found it (under TEMP, whose path may hold a short 8.3 name).
      $text = [RpaDiagFiles]::Read((Join-Path $logs 'runner.log'), 1MB, [ref]$cut, [ref]$problem)
      $text | Should -BeExactly 'the log'
      $problem | Should -BeNullOrEmpty
      # The bot user may rename logs\ and put a junction in its place.
      Rename-Item -LiteralPath $logs -NewName 'logs-before'
      New-Item -ItemType Junction -Path $logs -Target $other | Out-Null
      $text = [RpaDiagFiles]::Read((Join-Path $logs 'runner.log'), 1MB, [ref]$cut, [ref]$problem)
      $text | Should -BeNullOrEmpty
      $problem | Should -BeExactly 'it is reached through a link or junction in its folder, which is not followed'
    }

    It 'refuses <Why>, and writes nothing' -ForEach @(
      @{ Why = 'a prompt that is not an administrator''s'; NotAdmin = $true; Where = 'out'; Expected = '^rpa diag reads files only SYSTEM and administrators can read \(the supervisor''s log, connection\.json\): run it from an administrator PowerShell\. Nothing was written\.$' }
      @{ Why = 'a folder inside the data folder'; NotAdmin = $false; Where = 'logs'; Expected = '^rpa diag writes nothing into .*RPA Runner: give a folder outside it, such as your Desktop\. Nothing was written\.$' }
      @{ Why = 'the install folder'; NotAdmin = $false; Where = 'install'; Expected = '^rpa diag writes nothing into .*RPA Runner: give a folder outside it, such as your Desktop\. Nothing was written\.$' }
      @{ Why = 'a folder that is not there'; NotAdmin = $false; Where = 'missing'; Expected = '^.*missing is not a folder\. Nothing was written\.$' }
    ) {
      $folder = switch ($Where) {
        'out' { Join-Path $script:RpaRoot 'diag-refused' }
        'logs' { Join-Path $script:DiagData 'logs' }
        'install' { Split-Path -Parent $script:RpaInstallFile }
        'missing' { Join-Path $script:RpaRoot 'missing' }
      }
      New-Item -ItemType Directory -Force -Path (Join-Path $script:RpaRoot 'diag-refused') | Out-Null
      $before = Get-RpaTestTree
      if ($NotAdmin) { $env:RPA_TEST_NOT_ADMIN = '1' }
      # @(): a function's one line comes back as a string, not as a list of one.
      try { $said = @(Invoke-RpaDiag @($folder)) } finally { $env:RPA_TEST_NOT_ADMIN = $null }
      $LASTEXITCODE | Should -Be 1
      $said.Count | Should -Be 1
      $said[0] | Should -Match $Expected
      Get-RpaTestTree | Should -BeExactly $before
    }
  }

  Context 'rpa enroll without the RPA Supervisor' -Skip:($env:OS -ne 'Windows_NT' -or [bool](Get-Command Get-Service -ErrorAction SilentlyContinue | ForEach-Object { Get-Service -Name 'RPA Supervisor' -ErrorAction SilentlyContinue })) {
    It 'refuses before it reads the token when the service RPA Supervisor is not registered, and changes nothing' {
      Set-RpaTestInstall $script:Unattended
      $output = @($script:Token | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript enroll -ControlUrl 'https://rpa.example.com')
      $LASTEXITCODE | Should -Be 1
      $output | Should -BeExactly @('The service RPA Supervisor is not registered here. First run Install-Rpa.ps1 -Unattended from the package of this version, which registers it, then rpa enroll again. Nothing was changed.')
      ([IO.File]::ReadAllText($script:RpaInstallFile) | ConvertFrom-Json).listenAddresses | Should -BeExactly @('0.0.0.0')
    }
  }

  # rpa enroll removes the installer's inbound rules RPA-Runner-In and RPA-Browser-In. These tests make stand-in rules
  # of those names (disabled, for port 1), and a stand-in service RPA Supervisor whose program is missing, so that its
  # restart fails. So they run only on Windows, as an administrator, on a machine without an install's rules or service
  # (the windows job runs them before it installs).
  Context 'rpa enroll' -Skip:($env:OS -ne 'Windows_NT' -or [bool](Get-Command Get-NetFirewallRule -ErrorAction SilentlyContinue | ForEach-Object { Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue }) -or [bool](Get-Command Get-Service -ErrorAction SilentlyContinue | ForEach-Object { Get-Service -Name 'RPA Supervisor' -ErrorAction SilentlyContinue })) {
    BeforeAll {
      New-Service -Name 'RPA Supervisor' -DisplayName 'RPA Supervisor (rpa enroll test)' -StartupType Manual -BinaryPathName ('"{0}"' -f (Join-Path $script:RpaRoot 'missing\RpaSupervisor.exe')) | Out-Null
      $script:RestartWarning = "Warning: the RPA Supervisor could not be restarted (*); it connects to RPA Control when it starts next. Restart it with: Restart-Service 'RPA Supervisor'"
    }
    BeforeEach {
      foreach ($rule in 'RPA-Runner-In', 'RPA-Browser-In') {
        Remove-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue
        New-NetFirewallRule -Name $rule -DisplayName "$rule (rpa enroll test)" -Direction Inbound -Protocol TCP -LocalPort 1 -Action Allow -Enabled False | Out-Null
      }
      Set-RpaTestInstall $script:Unattended
    }
    AfterAll {
      Remove-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue
      & (Join-Path ([Environment]::SystemDirectory) 'sc.exe') delete 'RPA Supervisor' | Out-Null
    }

    It 'refuses before it reads the token on an install that is not unattended, and changes nothing' -ForEach @(
      @{ Mode = 'automatic sign-in'; Record = @{ version = '0.3.0'; user = 'rpa-runner'; mode = 'signedIn'; autoSignIn = $true; runnerPort = 8765 } }
      @{ Mode = 'signed in, from before the mode was recorded'; Record = @{ version = '0.2.0'; user = 'rpa-runner'; runnerPort = 8765 } }
    ) {
      Set-RpaTestInstall $Record
      $output = @($script:Token | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript enroll -ControlUrl 'https://rpa.example.com')
      $LASTEXITCODE | Should -Be 1
      $output | Should -BeExactly @(
        'rpa enroll switches an install with -Unattended (Windows Server 2019 or later): its service RPA Supervisor holds the connection to RPA Control and signs the bot user in for each run. This install has no such service.'
        'First run Install-Rpa.ps1 -Unattended from the package of this version, then rpa enroll again. Nothing was changed.'
      )
      @(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count | Should -Be 2
    }

    It 'after the enrollment, has the RPA Supervisor listen on 127.0.0.1 only and keeps the rest of install.json' {
      $null = @($script:Token | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript enroll -ControlUrl 'https://rpa.example.com')
      $LASTEXITCODE | Should -Be 0
      $record = [IO.File]::ReadAllText($script:RpaInstallFile) | ConvertFrom-Json
      @($record.listenAddresses) | Should -BeExactly @('127.0.0.1')
      $record.mode | Should -BeExactly 'unattended'
      $record.runnerInnerPort | Should -Be 18765
      @($record.allowFrom) | Should -BeExactly @('10.0.0.5')
    }

    It 'exits 0 with a warning when the machine is enrolled and only the restart of the RPA Supervisor fails' {
      $output = @($script:Token | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript enroll -ControlUrl 'https://rpa.example.com')
      $LASTEXITCODE | Should -Be 0
      @($output | Where-Object { $_ -like $script:RestartWarning }).Count | Should -Be 1
      $output | Should -Not -Contain 'The RPA Supervisor was restarted and connects to RPA Control.'
    }

    It 'says what to do when RPA Control refuses the name, and changes nothing' {
      $output = @($script:Token | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript enroll -ControlUrl 'https://taken.example.com' -Name 'BOTPC-01')
      $LASTEXITCODE | Should -Be 1
      $output | Should -Contain 'The enrollment did not go through: RPA Control at taken.example.com:443 refused the enrollment as BOTPC-01: HTTP 409 name_taken.'
      $output | Should -Contain "RPA Control has the name BOTPC-01 already: another machine is enrolled under it, or a revoked machine whose name was not released. If that machine is gone, run control release BOTPC-01 on RPA Control's side and enroll again; else enroll this machine under another name with -Name."
      @(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count | Should -Be 2
      @(([IO.File]::ReadAllText($script:RpaInstallFile) | ConvertFrom-Json).listenAddresses) | Should -BeExactly @('0.0.0.0')
    }

    It 'hands the token to RpaSupervisor.exe on its input only and removes the inbound rules' {
      $output = @($script:Token | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript enroll -ControlUrl 'https://rpa.example.com' -Name 'BOTPC-01')
      $LASTEXITCODE | Should -Be 0
      $output[0..4] | Should -BeExactly @('[enroll]', '[--url]', '[https://rpa.example.com]', '[--name]', '[BOTPC-01]')
      $output | Should -Contain 'token on the input'
      ($output -join "`n") | Should -Not -Match ([regex]::Escape($script:Token))
      @(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count | Should -Be 0
    }

    It 'keeps the inbound rules, and where the RPA Supervisor listens, with -KeepInbound' {
      $output = @($script:Token | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript enroll -ControlUrl 'https://rpa.example.com' -KeepInbound)
      $LASTEXITCODE | Should -Be 0
      $output | Should -Contain 'token on the input'
      @(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count | Should -Be 2
      @(([IO.File]::ReadAllText($script:RpaInstallFile) | ConvertFrom-Json).listenAddresses) | Should -BeExactly @('0.0.0.0')
    }

    # As an operator pipes it from a file or a variable: a UTF-8 byte order mark first and a line end (CRLF) after, through rpa.cmd and so Windows PowerShell as it is
    # started there, or to rpa.ps1 itself. The exact bytes are written to the program's input (a pipe from this
    # PowerShell would recode them in its own encoding first).
    It 'hands a token piped <How> to RpaSupervisor.exe without the byte order mark and the line end' -ForEach @(
      @{ How = 'through rpa.cmd'; Through = 'cmd'; Bom = 'none'; After = '' }
      @{ How = 'through rpa.cmd after a UTF-8 byte order mark, with white space after'; Through = 'cmd'; Bom = 'utf-8'; After = ' ' }
      @{ How = 'to rpa.ps1 after a UTF-8 byte order mark'; Through = 'shell'; Bom = 'utf-8'; After = '' }
    ) {
      $text = $script:Token + $After + "`r`n"
      $bytes = switch ($Bom) {
        'none' { [Text.Encoding]::ASCII.GetBytes($text) }
        'utf-8' { [byte[]](0xEF, 0xBB, 0xBF) + [Text.Encoding]::UTF8.GetBytes($text) }
      }
      $bytes = [byte[]]$bytes
      $start = New-Object Diagnostics.ProcessStartInfo
      if ($Through -eq 'cmd') {
        $start.FileName = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
        $start.Arguments = '/d /s /c ""{0}" enroll -ControlUrl https://rpa.example.com -KeepInbound"' -f $script:RpaCmd
      } else {
        $start.FileName = $script:Shell
        $start.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" enroll -ControlUrl https://rpa.example.com -KeepInbound' -f $script:RpaScript
      }
      $start.UseShellExecute = $false
      $start.RedirectStandardInput = $true
      $start.RedirectStandardOutput = $true
      $process = [Diagnostics.Process]::Start($start)
      $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
      $process.StandardInput.Close()
      $said = $process.StandardOutput.ReadToEnd()
      $process.WaitForExit()
      $output = @($said -split "`r?`n" | Where-Object { $_ })
      $process.ExitCode | Should -Be 0
      $output | Should -Contain 'token on the input'
      $said | Should -Not -Match ([regex]::Escape($script:Token))
    }

    It 'refuses <Why> before it reads the token, and changes nothing' -ForEach @(
      @{ Why = 'a password in -Proxy'; Arguments = @('-Proxy', 'http://bot:s3cr3tq@proxy.example.com:3128'); Expected = "-Proxy takes the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it: give the credentials with -ProxyCredentialFile or -ProxyCredential. Nothing was changed." }
      @{ Why = 'credentials without -Proxy'; Arguments = @('-ProxyCredential'); Expected = '-ProxyCredential and -ProxyCredentialFile go with -Proxy, the proxy they are for. Nothing was changed.' }
      @{ Why = 'the credentials given twice'; Arguments = @('-Proxy', 'http://proxy.example.com:3128', '-ProxyCredential', '-ProxyCredentialFile', 'C:\proxy.txt'); Expected = "Give the proxy's credentials one way: -ProxyCredentialFile or -ProxyCredential. Nothing was changed." }
      @{ Why = 'credentials with a PAC file fetched over http'; Arguments = @('-Proxy', 'http://wpad.example.com/proxy.pac', '-ProxyCredential'); Expected = '-ProxyCredential and -ProxyCredentialFile do not go with a PAC file fetched over http: credentials are sent only to a proxy given by its address (-Proxy http://host:port) or named by a PAC file fetched over https://, because a PAC file fetched over http:// can be changed on the way to name another proxy. Nothing was changed.' }
      @{ Why = 'a credential file that is not there'; Arguments = @('-Proxy', 'http://proxy.example.com:3128', '-ProxyCredentialFile', 'C:\nowhere-rpa-test\missing.txt'); Expected = "The proxy's credentials could not be read from C:\nowhere-rpa-test\missing.txt: There is no such file. Nothing was changed." }
      @{ Why = '-Proxy and -ProxyFile together'; Arguments = @('-Proxy', 'http://proxy.example.com:3128', '-ProxyFile', 'C:\proxy-url.txt'); Expected = 'Give the proxy one way: -Proxy or -ProxyFile. Nothing was changed.' }
      @{ Why = 'a PAC URL with a query in -Proxy'; Arguments = @('-Proxy', 'https://wpad.example.com/proxy.pac?key=made-up'); Expected = 'A PAC URL with a query can hold a key, and what follows -Proxy is on a command line that process auditing records. Put the URL in a file and give it with -ProxyFile <file>. Nothing was changed.' }
      @{ Why = 'a proxy file that is not there'; Arguments = @('-ProxyFile', 'C:\nowhere-rpa-test\missing.txt'); Expected = 'The proxy could not be read from C:\nowhere-rpa-test\missing.txt: There is no such file. Nothing was changed.' }
    ) {
      $output = @($script:Token | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript enroll -ControlUrl 'https://rpa.example.com' @Arguments)
      $LASTEXITCODE | Should -Be 1
      $output | Should -BeExactly @($Expected)
      @(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count | Should -Be 2
    }

    It 'hands -ControlCa (as a full path) to RpaSupervisor.exe as an argument, and -Proxy and the proxy''s credentials from their file on its input only' {
      $file = Join-Path $script:RpaRoot 'proxy credential.txt'
      [IO.File]::WriteAllText($file, "CORP\bot`r`n$($script:RpaProxyPassword)`r`n")
      Push-Location $script:RpaRoot
      try { $output = @($script:Token | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript enroll -ControlUrl 'https://rpa.example.com' -Proxy 'http://proxy.example.com:3128' -ProxyCredentialFile $file -ControlCa (Join-Path '.' 'ca.pem') -KeepInbound) }
      finally { Pop-Location }
      $LASTEXITCODE | Should -Be 0
      $output[0..6] | Should -BeExactly @('[enroll]', '[--url]', '[https://rpa.example.com]', '[--proxy]', '[--proxy-credential]', '[--ca]', ('[{0}]' -f (Join-Path $script:RpaRoot 'ca.pem')))
      $output | Should -Contain 'token on the input'
      $output | Should -Contain 'proxy on the input'
      $output | Should -Contain 'proxy user on the input'
      $output | Should -Contain 'proxy password on the input'
      ($output -join "`n") | Should -Not -Match ([regex]::Escape($script:RpaProxyPassword))
      ($output -join "`n") | Should -Not -Match ([regex]::Escape($script:Token))
    }

    # -ProxyFile: the proxy from the file's one line, so that a PAC URL's key is on no command line. The file is read as
    # -ProxyCredentialFile is, from a folder only administrators can change, and what is in it is never shown.
    It 'rpa <Command> -ProxyFile hands the proxy read from the file to RpaSupervisor.exe on its input only (<What>)' -ForEach @(
      @{ Command = 'enroll'; What = 'an address, after a UTF-8 byte order mark, with a line end'; Pac = $false; Bom = $true; Said = 'proxy on the input' }
      @{ Command = 'enroll'; What = 'a PAC URL with a key in its query'; Pac = $true; Bom = $false; Said = 'PAC URL on the input' }
      @{ Command = 'set-route'; What = 'an address, after a UTF-8 byte order mark, with a line end'; Pac = $false; Bom = $true; Said = 'proxy on the input' }
      @{ Command = 'set-route'; What = 'a PAC URL with a key in its query'; Pac = $true; Bom = $false; Said = 'PAC URL on the input' }
    ) {
      $file = Join-Path $script:RpaRoot 'proxy url.txt'
      $text = $(if ($Pac) { $script:RpaPacUrl + "`n" } else { " http://proxy.example.com:3128 `r`n" })
      [IO.File]::WriteAllText($file, $text, (New-Object Text.UTF8Encoding $Bom))
      if ($Command -eq 'enroll') {
        $output = Invoke-RpaWithProgramData @('enroll', '-ControlUrl', 'https://rpa.example.com', '-ProxyFile', $file, '-KeepInbound') $script:Token
        $output[0..3] | Should -BeExactly @('[enroll]', '[--url]', '[https://rpa.example.com]', '[--proxy]')
        $output | Should -Contain 'token on the input'
      } else {
        $output = Invoke-RpaWithProgramData @('set-route', '-ProxyFile', $file) '' -Enrolled
        $output[0..1] | Should -BeExactly @('[set-route]', '[--proxy]')
        $output | Should -Contain 'route written'
      }
      $LASTEXITCODE | Should -Be 0
      $output | Should -Contain $Said
      ($output -join "`n") | Should -Not -Match ([regex]::Escape($script:RpaPacKey))
      @($output | Where-Object { $_ -like '`[*' }).Count | Should -Be $(if ($Command -eq 'enroll') { 4 } else { 2 })
      @(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count | Should -Be 2
    }

    It 'rpa <Command> refuses a proxy file that does not hold one proxy (<What>), never says what is in it, and changes nothing' -ForEach @(
      @{ Command = 'enroll'; What = 'a password in it'; Text = 'http://bot:s3cr3tq@proxy.example.com:3128'; Expected = "The file does not hold one line with the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it, and nothing else." }
      @{ Command = 'enroll'; What = 'two lines'; Text = "http://proxy.example.com:3128`r`ns3cr3tq`r`n"; Expected = "The file does not hold one line with the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it, and nothing else." }
      @{ Command = 'enroll'; What = 'nothing'; Text = ''; Expected = "The file does not hold one line with the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it, and nothing else." }
      @{ Command = 'enroll'; What = 'more than 8 KiB'; Text = ('s3cr3tq' * 1200); Expected = "The file is longer than a proxy's address or a PAC URL: put only that in it, on one line." }
      @{ Command = 'set-route'; What = 'a password in it'; Text = 'http://bot:s3cr3tq@proxy.example.com:3128'; Expected = "The file does not hold one line with the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it, and nothing else." }
      @{ Command = 'set-route'; What = 'a space in it'; Text = 'http://proxy.example.com:3128 s3cr3tq'; Expected = "The file does not hold one line with the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it, and nothing else." }
    ) {
      $file = Join-Path $script:RpaRoot 'proxy bad.txt'
      [IO.File]::WriteAllText($file, $Text)
      if ($Command -eq 'enroll') { $output = Invoke-RpaWithProgramData @('enroll', '-ControlUrl', 'https://rpa.example.com', '-ProxyFile', $file) $script:Token }
      else { $output = Invoke-RpaWithProgramData @('set-route', '-ProxyFile', $file) '' -Enrolled }
      $LASTEXITCODE | Should -Be 1
      $output | Should -BeExactly @(('The proxy could not be read from {0}: {1} Nothing was changed.' -f $file, $Expected))
      ($output -join "`n") | Should -Not -Match 's3cr3tq'
      @(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count | Should -Be 2
    }

    # The proxy's file picks the way to RPA Control: it is taken, as the CA and the credentials are, only from a folder
    # only administrators can change (Get-RpaFilePlaceProblem, in Get-RpaRouteGiven).
    It 'rpa set-route refuses a proxy file in a folder every user may change, before it reads it, and runs nothing' {
      $open = Join-Path $script:RpaRoot 'proxy file open'
      New-Item -ItemType Directory -Force -Path $open | Out-Null
      & (Join-Path $env:SystemRoot 'System32\icacls.exe') $open /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
      $file = Join-Path $open 'pac-url.txt'
      [IO.File]::WriteAllText($file, $script:RpaPacUrl)
      $users = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545').Translate([Security.Principal.NTAccount]).Value
      $output = Invoke-RpaWithProgramData @('set-route', '-ProxyFile', $file) '' -Enrolled
      $LASTEXITCODE | Should -Be 1
      $output | Should -BeExactly @(('{0} cannot be used: {1} can change or replace {0}. Put the file in a folder on this machine that only administrators can change, and run this again. Nothing was changed.' -f $file, $users))
    }

    It 'says, when RPA Control refuses the name of a machine that is enrolled already, to change the route with rpa set-route or release the name first' {
      $output = Invoke-RpaWithProgramData @('enroll', '-ControlUrl', 'https://taken.example.com', '-Name', 'BOTPC-01') $script:Token -Enrolled
      $LASTEXITCODE | Should -Be 1
      $output | Should -Contain 'The enrollment did not go through: RPA Control at taken.example.com:443 refused the enrollment as BOTPC-01: HTTP 409 name_taken.'
      $output | Should -Contain "This machine is enrolled with RPA Control already. If BOTPC-01 is the name it is enrolled under: to change how it reaches RPA Control (the proxy, its user name and password, the pinned CA), run rpa set-route, which needs no token and keeps the machine, its name and its machine id; to enroll it anew, with a new key, first release the name on RPA Control's side (control release BOTPC-01), then run rpa enroll again. If BOTPC-01 is another machine's name, enroll this one under another name with -Name."
      @($output | Where-Object { $_ -like 'RPA Control has the name BOTPC-01 already*' }).Count | Should -Be 0
      @(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count | Should -Be 2
    }

    It 'rpa set-route refuses on a machine that is not enrolled, before it reads anything, and runs nothing' {
      $output = Invoke-RpaWithProgramData @('set-route', '-Proxy', 'http://proxy.example.com:3128', '-ProxyCredential') ''
      $LASTEXITCODE | Should -Be 1
      $output | Should -BeExactly @('This machine is not enrolled with RPA Control: rpa set-route changes how an enrolled machine reaches it. Enroll it with rpa enroll -ControlUrl <url>, which takes the same -Proxy, -ProxyCredentialFile, -ProxyCredential and -ControlCa. Nothing was changed.')
    }

    It 'rpa set-route refuses <Why> as rpa enroll does, before it reads anything, and runs nothing' -ForEach @(
      @{ Why = 'a password in -Proxy'; Arguments = @('-Proxy', 'http://bot:s3cr3tq@proxy.example.com:3128'); Expected = "-Proxy takes the proxy's address, such as http://proxy.example.com:3128, or the URL of its PAC file, without a user name, password or space in it: give the credentials with -ProxyCredentialFile or -ProxyCredential. Nothing was changed." }
      @{ Why = 'credentials without -Proxy'; Arguments = @('-ProxyCredential'); Expected = '-ProxyCredential and -ProxyCredentialFile go with -Proxy, the proxy they are for. Nothing was changed.' }
      @{ Why = 'credentials with a PAC file fetched over http'; Arguments = @('-Proxy', 'http://wpad.example.com/proxy.pac', '-ProxyCredential'); Expected = '-ProxyCredential and -ProxyCredentialFile do not go with a PAC file fetched over http: credentials are sent only to a proxy given by its address (-Proxy http://host:port) or named by a PAC file fetched over https://, because a PAC file fetched over http:// can be changed on the way to name another proxy. Nothing was changed.' }
      @{ Why = 'a credential file that is not there'; Arguments = @('-Proxy', 'http://proxy.example.com:3128', '-ProxyCredentialFile', 'C:\nowhere-rpa-test\missing.txt'); Expected = "The proxy's credentials could not be read from C:\nowhere-rpa-test\missing.txt: There is no such file. Nothing was changed." }
      @{ Why = '-Proxy and -ProxyFile together'; Arguments = @('-Proxy', 'http://proxy.example.com:3128', '-ProxyFile', 'C:\proxy-url.txt'); Expected = 'Give the proxy one way: -Proxy or -ProxyFile. Nothing was changed.' }
      @{ Why = 'a PAC URL with a query in -Proxy'; Arguments = @('-Proxy', 'https://wpad.example.com/proxy.pac?key=made-up'); Expected = 'A PAC URL with a query can hold a key, and what follows -Proxy is on a command line that process auditing records. Put the URL in a file and give it with -ProxyFile <file>. Nothing was changed.' }
      @{ Why = 'a proxy file that is not there'; Arguments = @('-ProxyFile', 'C:\nowhere-rpa-test\missing.txt'); Expected = 'The proxy could not be read from C:\nowhere-rpa-test\missing.txt: There is no such file. Nothing was changed.' }
    ) {
      $output = Invoke-RpaWithProgramData (@('set-route') + $Arguments) '' -Enrolled
      $LASTEXITCODE | Should -Be 1
      $output | Should -BeExactly @($Expected)
    }

    It 'rpa set-route on a machine that pins a CA, without -ControlCa, leaves the refusal to the program before any credential is read or asked for (<Why>), and restarts nothing' -ForEach @(
      @{ Why = '-ProxyCredential'; Arguments = @('-Proxy', 'http://proxy.example.com:3128', '-ProxyCredential'); Expected = @('[set-route]', '[--proxy]') }
      @{ Why = 'a credential file that is not there'; Arguments = @('-Proxy', 'http://proxy.example.com:3128', '-ProxyCredentialFile', 'C:\nowhere-rpa-test\missing.txt'); Expected = @('[set-route]', '[--proxy]') }
      @{ Why = 'a proxy file that is not there'; Arguments = @('-ProxyFile', 'C:\nowhere-rpa-test\missing.txt'); Expected = @('[set-route]', '[--proxy]') }
      @{ Why = 'no proxy'; Arguments = @(); Expected = @('[set-route]') }
    ) {
      $output = Invoke-RpaWithProgramData (@('set-route') + $Arguments) '' -Pinned
      $LASTEXITCODE | Should -Be 2
      $output | Should -BeExactly @($Expected + "This machine pins RPA Control's CA (made up): give -ControlCa. Nothing was changed.")
    }

    # The CA picks what this machine trusts for RPA Control: rpa set-route takes it, as rpa enroll does, only from a file
    # an administrator put where it is (Get-RpaFilePlaceProblem, in Get-RpaRouteGiven).
    It 'rpa set-route refuses a CA in a folder every user may change, before it reads anything, runs nothing and writes nothing' {
      $open = Join-Path $script:RpaRoot 'set-route open'
      New-Item -ItemType Directory -Force -Path $open | Out-Null
      & (Join-Path $env:SystemRoot 'System32\icacls.exe') $open /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
      $ca = Join-Path $open 'ca.cer'
      [IO.File]::WriteAllText($ca, 'made up')
      $users = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545').Translate([Security.Principal.NTAccount]).Value
      $output = Invoke-RpaWithProgramData @('set-route', '-Proxy', 'http://proxy.example.com:3128', '-ControlCa', $ca) '' -Pinned
      $LASTEXITCODE | Should -Be 1
      $output | Should -BeExactly @(('{0} cannot be used: {1} can change or replace {0}. Put the file in a folder on this machine that only administrators can change, and run this again. Nothing was changed.' -f $ca, $users))
      [IO.File]::ReadAllText($script:RpaConnectionFile) | Should -BeExactly '{"url":"https://rpa.example.com","machineId":"i8AdfsWD1_s4V5Rk6lEhRg","keyName":"rpa-machine-0a1b2c3d","ca":"-----BEGIN CERTIFICATE-----\nmade up\n-----END CERTIFICATE-----\n"}'
    }

    It 'rpa set-route hands -ControlCa (as a full path) as an argument and -Proxy and its credentials on the input only, then restarts the RPA Supervisor, saying so when it cannot' {
      $file = Join-Path $script:RpaRoot 'proxy credential.txt'
      [IO.File]::WriteAllText($file, "CORP\bot`r`n$($script:RpaProxyPassword)`r`n")
      Push-Location $script:RpaRoot
      try { $output = Invoke-RpaWithProgramData @('set-route', '-Proxy', 'http://proxy.example.com:3128', '-ProxyCredentialFile', $file, '-ControlCa', (Join-Path '.' 'ca.pem')) '' -Enrolled }
      finally { Pop-Location }
      $LASTEXITCODE | Should -Be 0
      $output[0..4] | Should -BeExactly @('[set-route]', '[--proxy]', '[--proxy-credential]', '[--ca]', ('[{0}]' -f (Join-Path $script:RpaRoot 'ca.pem')))
      $output | Should -Contain 'proxy on the input'
      $output | Should -Contain 'proxy user on the input'
      $output | Should -Contain 'proxy password on the input'
      $output | Should -Contain 'route written'
      ($output -join "`n") | Should -Not -Match ([regex]::Escape($script:RpaProxyPassword))
      # The stand-in service RPA Supervisor cannot start: the new route is written all the same, and it says so.
      @($output | Where-Object { $_ -like "Warning: the new route is written, but the RPA Supervisor could not be restarted (*): it keeps the route it had until it starts next. Restart it with: Restart-Service 'RPA Supervisor'" }).Count | Should -Be 1
      # The inbound rules and where the RPA Supervisor listens are not the route's business.
      @(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count | Should -Be 2
      @(([IO.File]::ReadAllText($script:RpaInstallFile) | ConvertFrom-Json).listenAddresses) | Should -BeExactly @('0.0.0.0')
    }

    It 'rpa set-route restarts nothing when RPA Control does not answer by the new route, and says so by its exit code' {
      $output = Invoke-RpaWithProgramData @('set-route', '-ControlCa', 'C:\refused\ca.pem') '' -Enrolled
      $LASTEXITCODE | Should -Be 1
      $output | Should -Contain 'RPA Control at rpa.example.com:443 could not be reached by the route given: made up.'
      $output | Should -Contain 'Nothing was changed: this machine keeps the route it had, and the RPA Supervisor was not restarted.'
      @($output | Where-Object { $_ -like '*restart*' -and $_ -notlike 'Nothing was changed*' }).Count | Should -Be 0
    }

    It 'keeps the inbound rules when the enrollment is refused, and says so by its exit code' {
      $null = @($script:Token | & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script:RpaScript enroll -ControlUrl 'https://refused.example.com')
      $LASTEXITCODE | Should -Be 1
      @(Get-NetFirewallRule -Name 'RPA-Runner-In', 'RPA-Browser-In' -ErrorAction SilentlyContinue).Count | Should -Be 2
      @(([IO.File]::ReadAllText($script:RpaInstallFile) | ConvertFrom-Json).listenAddresses) | Should -BeExactly @('0.0.0.0')
    }
  }
}

# The installer's enrollment (Install-Rpa.ps1 -ControlUrl): the token comes as a SecureString or in a file, and goes to
# RpaSupervisor.exe enroll, the program rpa enroll runs, on its input only.
Describe 'The enrollment with RPA Control' {
  BeforeAll {
    $script:EnrollToken = New-MadeUpPassword
    $script:EnrollRoot = Join-Path ([IO.Path]::GetTempPath()) ('rpa-enroll-' + [guid]::NewGuid().ToString('N'))
    $script:EnrollExe = Join-Path (Join-Path $script:EnrollRoot 'runner') 'RpaSupervisor.exe'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $script:EnrollExe) | Out-Null
    # A stand-in for RpaSupervisor.exe enroll: prints each argument in brackets and whether its input was the token
    # (never the token itself). For an address with "echo" in it, it repeats its input in its error output and fails,
    # as a program would that put what it was given into a message; for one with "expired" in it, it says the machine
    # key it made and fails with the program's words for RPA Control's token_invalid; for one with "keyed" in it, it
    # says the key it made and succeeds.
    if ($env:OS -eq 'Windows_NT') {
      Add-Type -OutputType ConsoleApplication -OutputAssembly $script:EnrollExe -TypeDefinition (@'
public static class Program {
  public static int Main(string[] args) {
    foreach (string arg in args) System.Console.WriteLine("[" + arg + "]");
    string input = System.Console.In.ReadLine();
    foreach (string arg in args) if (arg.Contains("echo")) { System.Console.Error.WriteLine("The enrollment did not go through: RPA Control refused " + input + "."); return 1; }
    foreach (string arg in args) if (arg.Contains("expired") || arg.Contains("keyed")) System.Console.WriteLine("Made the machine key rpa-machine-0a1b2c3d in the Windows key store.");
    foreach (string arg in args) if (arg.Contains("expired")) { System.Console.Error.WriteLine("The enrollment did not go through: RPA Control at expired.example.com:443 refused the enrollment as BOTPC-01: HTTP 403 token_invalid."); return 1; }
    System.Console.WriteLine(input == "TOKEN" ? "token on the input" : "no token on the input");
    return 0;
  }
}
'@).Replace('TOKEN', $script:EnrollToken.Text)
    }
    # A stand-in for RpaSupervisor.exe enroll and check with the route to RPA Control: prints each argument in brackets
    # and whether its input held the token (enroll only) and, with --proxy-credential, the proxy's user name and
    # password, one line each, and nothing after them (never what it read). For an address with "echo" in it, it
    # repeats the user name and password in its error output and fails; with "settings", it refuses the settings
    # (exit 2); with "down", it says the proxy could not be reached (exit 1); with "nodns", it says why on one line and
    # what to do on the next (exit 1); with "repeat", it repeats the proxy it read in a line of its output and of its
    # error output, as set-route says the proxy, and succeeds.
    $script:ProxyUser = 'bot-user@corp.example.com'
    # The key a hosted proxy puts in its PAC file's query (made up).
    $script:PacKey = 'pac-key-' + [guid]::NewGuid().ToString('N')
    $script:ProxyPassword = New-MadeUpPassword
    $script:ProxyCredential = New-Object Management.Automation.PSCredential ($script:ProxyUser, $script:ProxyPassword.Secure)
    $script:RouteExe = Join-Path (Join-Path $script:EnrollRoot 'route') 'RpaSupervisor.exe'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $script:RouteExe) | Out-Null
    if ($env:OS -eq 'Windows_NT') {
      Add-Type -OutputType ConsoleApplication -OutputAssembly $script:RouteExe -TypeDefinition (@'
public static class Program {
  public static int Main(string[] args) {
    foreach (string arg in args) System.Console.WriteLine("[" + arg + "]");
    if (args.Length > 0 && args[0] == "enroll") System.Console.WriteLine(System.Console.In.ReadLine() == "TOKEN" ? "token on the input" : "no token on the input");
    string user = null, password = null, proxy = null;
    if (System.Array.IndexOf(args, "--proxy") >= 0) {
      proxy = System.Console.In.ReadLine();
      System.Console.WriteLine(proxy == "http://proxy.example.com:3128" ? "proxy address on the input" : proxy == "https://wpad.example.com/proxy.pac?key=PACKEY" ? "PAC URL on the input" : "no proxy on the input");
    }
    if (System.Array.IndexOf(args, "--proxy-credential") >= 0) {
      user = System.Console.In.ReadLine();
      password = System.Console.In.ReadLine();
      System.Console.WriteLine(user == "PROXYUSER" ? "user on the input" : "no user on the input");
      System.Console.WriteLine(password == "PROXYPASSWORD" ? "password on the input" : "no password on the input");
    }
    if (System.Console.In.ReadLine() != null) System.Console.WriteLine("more on the input");
    foreach (string arg in args) if (arg.Contains("echo")) { System.Console.Error.WriteLine("The proxy did not take " + user + " and " + password + "."); return 1; }
    foreach (string arg in args) if (arg.Contains("settings")) { System.Console.Error.WriteLine("The certificate in the CA file is not a root CA."); return 2; }
    foreach (string arg in args) if (arg.Contains("down")) { System.Console.Error.WriteLine("The proxy proxy.example.com:3128 could not be reached."); return 1; }
    foreach (string arg in args) if (arg.Contains("nodns")) { System.Console.Error.WriteLine("No such host is known. (SocketException: HostNotFound)"); System.Console.Error.WriteLine("This machine's DNS does not know nodns.example.com: check the name, or add it to DNS or to this machine's hosts file."); return 1; }
    foreach (string arg in args) if (arg.Contains("repeat")) { System.Console.WriteLine("Proxy: " + proxy + "/ (none was given before)."); System.Console.Error.WriteLine("The proxy " + proxy + " answered."); }
    return 0;
  }
}
'@).Replace('TOKEN', $script:EnrollToken.Text).Replace('PROXYUSER', $script:ProxyUser).Replace('PROXYPASSWORD', $script:ProxyPassword.Text).Replace('PACKEY', $script:PacKey)
    }
  }
  AfterAll { Remove-Item -LiteralPath $script:EnrollRoot -Recurse -Force -ErrorAction SilentlyContinue }

  It 'hands -Proxy, -ControlCa and the proxy''s credentials to RpaSupervisor.exe enroll: the CA file as an argument, the proxy and its credentials on its input after the token' -Skip:($env:OS -ne 'Windows_NT') {
    $result = InModuleScope RpaInstall -Parameters @{ Exe = $script:RouteExe; Token = $script:EnrollToken.Secure; Credential = $script:ProxyCredential } {
      Invoke-RpaEnrollProgram $Exe 'https://rpa.example.com' $Token 'BOTPC-01' 'http://proxy.example.com:3128' $Credential 'C:\RPA files\ca.pem'
    }
    $result.Code | Should -Be 0
    @($result.Output -split "`r?`n" | Where-Object { $_ }) | Should -BeExactly @('[enroll]', '[--url]', '[https://rpa.example.com]', '[--name]', '[BOTPC-01]', '[--proxy]', '[--proxy-credential]', '[--ca]', '[C:\RPA files\ca.pem]', 'token on the input', 'proxy address on the input', 'user on the input', 'password on the input')
  }

  It 'hands no credential line without credentials, and none without -Proxy' -Skip:($env:OS -ne 'Windows_NT') {
    $pacSecure = New-Object Security.SecureString
    foreach ($char in "https://wpad.example.com/proxy.pac?key=$($script:PacKey)".ToCharArray()) { $pacSecure.AppendChar($char) }
    foreach ($case in @(@{ Proxy = "https://wpad.example.com/proxy.pac?key=$($script:PacKey)"; Credential = $null; Arguments = @('[--proxy]'); Input = @('PAC URL on the input') }, @{ Proxy = $pacSecure; Credential = $null; Arguments = @('[--proxy]'); Input = @('PAC URL on the input') }, @{ Proxy = ''; Credential = $script:ProxyCredential; Arguments = @(); Input = @() })) {
      $result = InModuleScope RpaInstall -Parameters @{ Exe = $script:RouteExe; Token = $script:EnrollToken.Secure; Case = $case } { Invoke-RpaEnrollProgram $Exe 'https://rpa.example.com' $Token '' $Case.Proxy $Case.Credential '' }
      $result.Code | Should -Be 0
      @($result.Output -split "`r?`n" | Where-Object { $_ }) | Should -BeExactly (@('[enroll]', '[--url]', '[https://rpa.example.com]') + $case.Arguments + @('token on the input') + $case.Input)
    }
  }

  It 'checks RPA Control by the same route before the install: <Why>' -Skip:($env:OS -ne 'Windows_NT') -ForEach @(
    @{ Why = 'it answered'; Url = 'https://rpa.example.com'; Problem = $null; Advice = $null; Settings = $null }
    @{ Why = 'the program refused the settings'; Url = 'https://settings.example.com'; Problem = $null; Advice = $null; Settings = 'The certificate in the CA file is not a root CA.' }
    @{ Why = 'the proxy could not be reached'; Url = 'https://down.example.com'; Problem = 'The proxy proxy.example.com:3128 could not be reached'; Advice = $null; Settings = $null }
    @{ Why = 'the program repeated the credentials'; Url = 'https://echo.example.com'; Problem = 'The proxy did not take <hidden> and <hidden>'; Advice = $null; Settings = $null }
    @{ Why = 'the program said why and what to do'; Url = 'https://nodns.example.com'; Problem = 'No such host is known. (SocketException: HostNotFound)'; Advice = "This machine's DNS does not know nodns.example.com: check the name, or add it to DNS or to this machine's hosts file."; Settings = $null }
  ) {
    $check = InModuleScope RpaInstall -Parameters @{ Exe = $script:RouteExe; Url = $Url; Credential = $script:ProxyCredential } { Get-RpaControlProblem $Url $Exe 'http://proxy.example.com:3128' $Credential 'C:\ca.pem' }
    $check.Problem | Should -Be $Problem
    $check.Advice | Should -Be $Advice
    $check.Settings | Should -Be $Settings
  }

  # The proxy's address is no secret: what RpaSupervisor.exe says about it shows it. A PAC URL's query (a key) and a
  # user name and password in a URL (which -Proxy refuses before) are never shown, whatever the program repeats.
  It 'shows the proxy''s address in what RpaSupervisor.exe says, and never a PAC URL''s query or a user name and password: <Why>' -Skip:($env:OS -ne 'Windows_NT') -ForEach @(
    @{ Why = 'an address'; Proxy = 'http://127.0.0.1:3128'; Shown = 'Proxy: http://127.0.0.1:3128/ (none was given before).'; Secrets = @() }
    @{ Why = 'a PAC URL with a key in its query'; Proxy = 'https://wpad.example.com/proxy.pac?key=made-up-pac-key-7c1d'; Shown = 'Proxy: https://wpad.example.com/proxy.pac<hidden>/ (none was given before).'; Secrets = @('made-up-pac-key-7c1d') }
    @{ Why = 'a user name and password in the URL'; Proxy = 'http://bot:s3cr3tq@proxy.example.com:3128'; Shown = 'Proxy: <hidden>/ (none was given before).'; Secrets = @('bot', 's3cr3tq') }
  ) {
    $secure = New-Object Security.SecureString
    foreach ($char in $Proxy.ToCharArray()) { $secure.AppendChar($char) }
    foreach ($given in $Proxy, $secure) {
      $result = InModuleScope RpaInstall -Parameters @{ Exe = $script:RouteExe; Proxy = $given } {
        Invoke-RpaSupervisorProgram $Exe ('set-route --url "https://repeat.example.com"' + (Get-RpaRouteArguments $Proxy $null '')) (Get-RpaRouteLines $Proxy $null) 60 'set-route'
      }
      $result.Code | Should -Be 0
      @($result.Output -split "`r?`n") | Should -Contain $Shown
      foreach ($secret in $Secrets) { ($result.Output + $result.Error) | Should -Not -Match ([regex]::Escape($secret)) }
    }
  }

  # PowerShell's module logging records the value given to each parameter of a module's function, and a PAC URL's
  # query can hold a key: the module holds the proxy as a SecureString from Install-Rpa.ps1 and Get-RpaMsiParameters
  # on, and no function of it takes the proxy, or the proxy text the shared checks read, as a string.
  It 'takes the proxy as a SecureString, never as a string parameter of a function of the module' {
    foreach ($name in $script:ModuleFiles | Where-Object { $_ -like '*.ps1' }) {
      $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir $name), [ref]$null, [ref]$null)
      $functions = $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $true)
      foreach ($function in $functions) {
        $parameters = @($function.Body.FindAll({ param($node) $node -is [Management.Automation.Language.ParameterAst] }, $false)) + @($function.Parameters | Where-Object { $_ })
        foreach ($parameter in $parameters) {
          $isProxy = $parameter.Name.VariablePath.UserPath -eq 'Proxy' -or ($function.Name -in 'Test-RpaProxyText', 'Test-RpaClearTextPac')
          $typed = @($parameter.Attributes | Where-Object { $_ -is [Management.Automation.Language.TypeConstraintAst] -and $_.TypeName.FullName -eq 'string' })
          if ($isProxy) { $typed.Count | Should -Be 0 -Because "$($function.Name) -$($parameter.Name.VariablePath.UserPath) in $name" }
        }
      }
    }
    InModuleScope RpaInstall {
      $secure = New-Object Security.SecureString
      foreach ($char in ' https://wpad.example.com/proxy.pac?key=k '.ToCharArray()) { $secure.AppendChar($char) }
      Test-RpaProxyText $secure | Should -BeTrue
      Test-RpaClearTextPac $secure | Should -BeFalse
      Get-RpaProxyParameter (New-Object Security.SecureString) | Should -BeNullOrEmpty
      [object]::ReferenceEquals((Get-RpaProxyParameter $secure), $secure) | Should -BeTrue
    }
    $source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')) -replace "`r`n", "`n"
    $source | Should -Match ([regex]::Escape('  Proxy = $proxySecure; ProxyCredential = $ProxyCredential;'))
  }

  It 'never puts the proxy on a command line: a PAC URL''s query (a key) goes to RpaSupervisor.exe on its input only' {
    # What the module builds for enroll and check, and what rpa.ps1 builds: the same functions (the shared block).
    $pac = "https://wpad.example.com/proxy.pac?key=$($script:PacKey)"
    foreach ($proxy in $pac, 'http://proxy.example.com:3128') {
      $arguments = InModuleScope RpaInstall -Parameters @{ Proxy = $proxy; Credential = $script:ProxyCredential } { Get-RpaRouteArguments $Proxy $Credential 'C:\ca.pem' }
      $arguments | Should -BeExactly ' --proxy --proxy-credential --ca "C:\ca.pem"'
      # The credential goes on whole, so that no command is given its user name (Invoke-RpaSupervisorProgram writes it).
      $lines = InModuleScope RpaInstall -Parameters @{ Proxy = $proxy; Credential = $script:ProxyCredential } { Get-RpaRouteLines $Proxy $Credential }
      $lines.Count | Should -Be 2
      $lines[0] | Should -BeOfType [hashtable]
      $lines[0].Proxy | Should -BeExactly $proxy
      [object]::ReferenceEquals($lines[1], $script:ProxyCredential) | Should -BeTrue
      # The module holds the proxy as a SecureString (Get-RpaProxyParameter), which goes on as it is.
      $secure = New-Object Security.SecureString
      foreach ($char in $proxy.ToCharArray()) { $secure.AppendChar($char) }
      $lines = InModuleScope RpaInstall -Parameters @{ Proxy = $secure; Credential = $script:ProxyCredential } { Get-RpaRouteLines $Proxy $Credential }
      [object]::ReferenceEquals($lines[0].Proxy, $secure) | Should -BeTrue
      (InModuleScope RpaInstall -Parameters @{ Proxy = $secure; Credential = $script:ProxyCredential } { Get-RpaRouteArguments $Proxy $Credential 'C:\ca.pem' }) | Should -BeExactly ' --proxy --proxy-credential --ca "C:\ca.pem"'
    }
    $none = InModuleScope RpaInstall { Get-RpaRouteLines '' $null }
    @($none | Where-Object { $_ }).Count | Should -Be 0
    # Every place the installer and rpa.ps1 start RpaSupervisor.exe builds its arguments from these functions, and
    # hands -Proxy to nothing else.
    foreach ($path in (Join-Path $script:InstallerDir 'RpaInstall.Machine.ps1'), (Join-Path (Join-Path $script:InstallerDir 'scripts') 'rpa.ps1')) {
      $source = (Get-Content -Raw -LiteralPath $path) -replace "`r`n", "`n"
      $source | Should -Not -Match 'ConvertTo-RpaArgument \$(Proxy|proxy)'
      $source | Should -Not -Match "--proxy \{"
    }
  }

  It 'hands the PAC URL to RpaSupervisor.exe check on its input, and no argument of the program holds it' -Skip:($env:OS -ne 'Windows_NT') {
    $pac = "https://wpad.example.com/proxy.pac?key=$($script:PacKey)"
    $result = InModuleScope RpaInstall -Parameters @{ Exe = $script:RouteExe; Pac = $pac } {
      Invoke-RpaSupervisorProgram $Exe ('check --url "https://rpa.example.com"' + (Get-RpaRouteArguments $Pac $null '')) (Get-RpaRouteLines $Pac $null) 60 'check'
    }
    $result.Code | Should -Be 0
    $said = @($result.Output -split "`r?`n" | Where-Object { $_ })
    $said | Should -BeExactly @('[check]', '[--url]', '[https://rpa.example.com]', '[--proxy]', 'PAC URL on the input')
    ($result.Output + $result.Error) | Should -Not -Match ([regex]::Escape($script:PacKey))
  }

  It 'hands no value with a quote in it, or one ending in a backslash, to RpaSupervisor.exe' -Skip:($env:OS -ne 'Windows_NT') {
    foreach ($ca in 'C:\ca".pem --url https://evil.example.com', 'C:\certs\') {
      $check = InModuleScope RpaInstall -Parameters @{ Exe = $script:RouteExe; Ca = $ca } { Get-RpaControlProblem 'https://rpa.example.com' $Exe '' $null $Ca }
      $check.Problem | Should -BeLike '*cannot be handed to RpaSupervisor.exe as one argument'
    }
  }

  It 'Install-Rpa.ps1 and Get-Rpa.ps1 take the proxy''s credentials as a PSCredential or in a file, never as text' {
    # A PSCredential parameter given a text takes it as the user name and asks for the password.
    foreach ($name in 'Install-Rpa.ps1', 'Get-Rpa.ps1') {
      $parameter = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir $name), [ref]$null, [ref]$null).ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'ProxyCredential' }
      $parameter.StaticType | Should -Be ([Management.Automation.PSCredential])
    }
    $paramBlock = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir 'Install-Rpa.ps1'), [ref]$null, [ref]$null).ParamBlock.Extent.Text
    $install = [scriptblock]::Create("[CmdletBinding()]`n$paramBlock`n'bound'")
    & $install -ControlUrl 'https://rpa.example.com' -Proxy 'http://proxy.example.com:3128' -ProxyCredential $script:ProxyCredential | Should -BeExactly 'bound'
    & $install -ControlUrl 'https://rpa.example.com' -Proxy 'http://proxy.example.com:3128' -ProxyCredentialFile 'C:\proxy.txt' -ControlCa 'C:\ca.pem' | Should -BeExactly 'bound'
    # No parameter takes a password or user name as text.
    $names = @([Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir 'Install-Rpa.ps1'), [ref]$null, [ref]$null).ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath })
    @($names | Where-Object { $_ -like 'Proxy*' }) | Should -BeExactly @('Proxy', 'ProxyCredential', 'ProxyCredentialFile')
  }

  It 'reads the proxy''s user name and password from the two lines of a file, as a PSCredential' {
    $file = Join-Path $TestDrive 'proxy.txt'
    foreach ($text in "CORP\bot`r`n$($script:ProxyPassword.Text)`r`n", " CORP\bot `n$($script:ProxyPassword.Text)", "$([char]0xFEFF)CORP\bot`n$($script:ProxyPassword.Text)`n") {
      [IO.File]::WriteAllText($file, $text.Replace([string][char]0xFEFF, ''), (New-Object Text.UTF8Encoding ($text[0] -eq [char]0xFEFF)))
      $credential = Read-RpaProxyCredentialFile $file
      $credential | Should -BeOfType [Management.Automation.PSCredential]
      $credential.UserName | Should -BeExactly 'CORP\bot'
      $credential.GetNetworkCredential().Password | Should -BeExactly $script:ProxyPassword.Text
    }
  }

  It 'refuses a proxy credential file that does not hold exactly a user name and a password, and never says what is in it' {
    $file = Join-Path $TestDrive 'proxy-bad.txt'
    foreach ($case in @(
        @{ Text = $script:ProxyPassword.Text; Expected = 'The file does not hold the user name on its first line and the password on its second, and nothing else.' }
        @{ Text = "bot`n$($script:ProxyPassword.Text)`nmore"; Expected = 'The file does not hold the user name on its first line and the password on its second, and nothing else.' }
        @{ Text = "`n$($script:ProxyPassword.Text)"; Expected = 'The file does not hold the user name on its first line and the password on its second, and nothing else.' }
        @{ Text = ('x' * 5000); Expected = 'The file is longer than a user name and a password: put only those in it, one line each.' }
      )) {
      [IO.File]::WriteAllText($file, $case.Text)
      $message = try { Read-RpaProxyCredentialFile $file; $null } catch { $_.Exception.Message }
      $message | Should -BeExactly $case.Expected
    }
    { Read-RpaProxyCredentialFile (Join-Path $TestDrive 'missing.txt') } | Should -Throw -ExpectedMessage 'There is no such file.'
  }

  # A file someone other than an administrator could put or change would pick the CA the machine trusts for RPA Control,
  # the pool it enrolls in or the proxy's account: it is refused before it is read, by each script that reads one.
  It 'takes the CA, the token and the proxy''s credentials only from a folder only administrators can change' -Skip:($env:OS -ne 'Windows_NT') {
    $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $closed = Join-Path $TestDrive 'closed'
    New-Item -ItemType Directory -Path $closed | Out-Null
    & $icacls $closed /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*$($me):(OI)(CI)F" | Out-Null
    [IO.File]::WriteAllText((Join-Path $closed 'ca.cer'), 'x')
    Get-RpaFilePlaceProblem (Join-Path $closed 'ca.cer') | Should -BeNullOrEmpty
    Get-RpaFilePlaceProblem (Join-Path $closed 'missing.cer') | Should -BeNullOrEmpty
    $open = Join-Path $TestDrive 'open'
    New-Item -ItemType Directory -Path $open | Out-Null
    & $icacls $open /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
    [IO.File]::WriteAllText((Join-Path $open 'ca.cer'), 'x')
    $users = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545').Translate([Security.Principal.NTAccount]).Value
    Get-RpaFilePlaceProblem (Join-Path $open 'ca.cer') | Should -BeExactly ('{0} cannot be used: {1} can change or replace {0}. Put the file in a folder on this machine that only administrators can change, and run this again.' -f (Join-Path $open 'ca.cer'), $users)
    # Only the folder: who may delete what is in it can put another file in its place.
    $folder = Join-Path $TestDrive 'folder'
    New-Item -ItemType Directory -Path $folder | Out-Null
    & $icacls $folder /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*$($me):(OI)(CI)F" '*S-1-5-32-545:(DC)' | Out-Null
    [IO.File]::WriteAllText((Join-Path $folder 'token.txt'), 'x')
    Get-RpaFilePlaceProblem (Join-Path $folder 'token.txt') | Should -BeExactly ('{0} cannot be used: {1} can change or replace {2}. Put the file in a folder on this machine that only administrators can change, and run this again.' -f (Join-Path $folder 'token.txt'), $users, $folder)
  }

  It 'checks where each file it is given is before it reads it: Install-Rpa.ps1, Get-Rpa.ps1, and rpa enroll and rpa set-route' {
    foreach ($script in 'Install-Rpa.ps1', 'Get-Rpa.ps1') {
      (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir $script)) | Should -Match ([regex]::Escape('foreach ($given in @($ControlCa, $ProxyCredentialFile, $EnrollmentTokenFile)) {'))
    }
    # In rpa.ps1, inside Get-RpaRouteGiven, which rpa enroll and rpa set-route both use, before the CA's path is taken and
    # the credential file is read.
    $rpa = Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir (Join-Path 'scripts' 'rpa.ps1'))
    $route = $rpa.Substring($rpa.IndexOf('function Get-RpaRouteGiven('))
    $route = $route.Substring(0, $route.IndexOf("`n}") + 2)
    $loop = $route.IndexOf('foreach ($given in @($CaGiven, $CredentialFile)) {')
    $loop | Should -BeGreaterThan 0
    $loop | Should -BeLessThan $route.IndexOf('$result.CaFile = Get-RpaTypedPath $CaGiven')
    $loop | Should -BeLessThan $route.IndexOf('Read-RpaProxyCredentialFile')
    # The proxy's file (-ProxyFile) is checked the same way before it is read.
    $proxyFile = $route.IndexOf('$placeProblem = Get-RpaFilePlaceProblem (Get-RpaTypedPath $ProxyFile)')
    $proxyFile | Should -BeGreaterThan 0
    $proxyFile | Should -BeLessThan $route.IndexOf('Read-RpaProxyFile')
    ([regex]::Matches($rpa, 'Get-RpaRouteGiven \$Proxy \$ProxyCredentialFile \(\[bool\]\$ProxyCredential\) \$ControlCa \$ProxyFile')).Count | Should -Be 2
  }

  # rpa.cmd typed in PowerShell 7 starts Windows PowerShell through cmd.exe with PowerShell 7's module path, where the
  # module of Get-Acl cannot be loaded: the check reads the permissions with .NET only.
  It 'reads the permissions without Get-Acl, so rpa.cmd typed in PowerShell 7 can check a file' {
    foreach ($script in 'RpaInstall.Plan.ps1', 'Get-Rpa.ps1', (Join-Path 'scripts' 'rpa.ps1')) {
      $text = Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir $script)
      $body = $text.Substring($text.IndexOf('function Get-RpaFilePlaceProblem('))
      $body = $body.Substring(0, $body.IndexOf("`n}") + 2)
      $body | Should -Not -Match 'Get-Acl\s+-'
      $body | Should -Match ([regex]::Escape('[IO.File]::GetAccessControl($place.Path, $sections)'))
    }
  }

  # A path that cannot be resolved is refused with its reason, never passed on to be read.
  It 'refuses a path it cannot resolve, and so does each script that checks one' {
    Get-RpaFilePlaceProblem "ca`0.cer" | Should -BeExactly ("{0} cannot be used: it is not a path on this machine. Put the file in a folder on this machine that only administrators can change, and run this again." -f "ca`0.cer")
    foreach ($script in 'Install-Rpa.ps1', 'Get-Rpa.ps1', (Join-Path 'scripts' 'rpa.ps1')) {
      (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir $script)) | Should -Match ([regex]::Escape("catch { `$placeProblem = '{0} cannot be used: {1}' -f `$given, `$_.Exception.Message }"))
    }
  }

  It '<Files> hold the same <Block> block, word for word' -ForEach @(
    @{ Block = 'proxy settings'; Files = 'RpaInstall.Plan.ps1, Get-Rpa.ps1 and scripts\rpa.ps1'; Paths = @('RpaInstall.Plan.ps1', 'Get-Rpa.ps1', 'scripts\rpa.ps1'); Functions = @('Test-RpaProxyText', 'Test-RpaClearTextPac', 'Read-RpaProxyCredentialFile', 'Get-RpaFilePlaceProblem') }
    @{ Block = 'supervisor program'; Files = 'RpaInstall.Machine.ps1 and scripts\rpa.ps1'; Paths = @('RpaInstall.Machine.ps1', 'scripts\rpa.ps1'); Functions = @('ConvertTo-RpaArgument', 'Get-RpaRouteArguments', 'Get-RpaRouteLines', 'Invoke-RpaSupervisorProgram') }
  ) {
    $blocks = foreach ($path in $Paths) {
      $source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir ($path -replace '\\', [IO.Path]::DirectorySeparatorChar))) -replace "`r`n", "`n"
      $begin = $source.IndexOf("# ---- $Block`: begin")
      $end = $source.IndexOf("# ---- $Block`: end")
      $begin | Should -BeGreaterThan 0
      $end | Should -BeGreaterThan $begin
      $source.Substring($begin, $end - $begin)
    }
    foreach ($function in $Functions) { $blocks[0] | Should -Match ('function {0}\(' -f $function) }
    foreach ($block in $blocks) { $block | Should -BeExactly $blocks[0] }
  }

  It 'keeps a password typed into -Proxy, a quote or white space off any command line: <Text>' -ForEach @(
    @{ Text = 'http://bot:s3cr3t@proxy.example.com:3128'; Ok = $false }
    @{ Text = 'http://proxy.example.com:3128" --ca x'; Ok = $false }
    @{ Text = 'http://proxy.example.com:3128 x'; Ok = $false }
    @{ Text = "http://proxy.example.com:3128`t"; Ok = $true }
    @{ Text = 'http://proxy.example.com:3128'; Ok = $true }
    @{ Text = 'https://wpad.example.com/proxy.pac?site=7'; Ok = $true }
  ) {
    InModuleScope RpaInstall -Parameters @{ Text = $Text } { Test-RpaProxyText $Text } | Should -Be $Ok
  }

  It 'takes a PAC file as fetched over http when its URL says http or no scheme: <Text>' -ForEach @(
    @{ Text = 'http://wpad.example.com/proxy.pac'; ClearText = $true }
    @{ Text = 'wpad.example.com/proxy.pac'; ClearText = $true }
    @{ Text = 'HTTP://wpad.example.com:8080/x'; ClearText = $true }
    @{ Text = 'https://wpad.example.com/proxy.pac'; ClearText = $false }
    @{ Text = 'http://proxy.example.com:3128'; ClearText = $false }
    @{ Text = 'http://proxy.example.com:3128/'; ClearText = $false }
    @{ Text = 'proxy.example.com:3128'; ClearText = $false }
  ) {
    InModuleScope RpaInstall -Parameters @{ Text = $Text } { Test-RpaClearTextPac $Text } | Should -Be $ClearText
  }

  It 'Install-Rpa.ps1 takes the token as a SecureString or in a file, and refuses it as plain text' {
    $paramBlock = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir 'Install-Rpa.ps1'), [ref]$null, [ref]$null).ParamBlock.Extent.Text
    $install = [scriptblock]::Create("[CmdletBinding()]`n$paramBlock`n'bound'")
    { & $install -ControlUrl 'https://rpa.example.com' -EnrollmentToken 'rpa_et_typed' } | Should -Throw -ExpectedMessage '*EnrollmentToken*'
    & $install -ControlUrl 'https://rpa.example.com' -EnrollmentToken $script:EnrollToken.Secure | Should -BeExactly 'bound'
    & $install -ControlUrl 'https://rpa.example.com' -EnrollmentTokenFile 'C:\token.txt' | Should -BeExactly 'bound'
  }

  It 'reads the one line of a token file into a SecureString, and refuses a file that is empty or holds more lines' {
    $file = Join-Path $TestDrive 'token.txt'
    [IO.File]::WriteAllText($file, "  $($script:EnrollToken.Text)`r`n")
    $secure = Read-RpaEnrollmentTokenFile $file
    $secure | Should -BeOfType [Security.SecureString]
    (New-Object Net.NetworkCredential ('', $secure)).Password | Should -BeExactly $script:EnrollToken.Text
    [IO.File]::WriteAllText($file, "`r`n")
    { Read-RpaEnrollmentTokenFile $file } | Should -Throw -ExpectedMessage 'The file is empty*'
    [IO.File]::WriteAllText($file, "first`nsecond")
    { Read-RpaEnrollmentTokenFile $file } | Should -Throw -ExpectedMessage 'The file holds more than one line*'
    { Read-RpaEnrollmentTokenFile (Join-Path $TestDrive 'missing.txt') } | Should -Throw -ExpectedMessage 'There is no such file.'
  }

  It 'hands the token to RpaSupervisor.exe enroll on its input only' -Skip:($env:OS -ne 'Windows_NT') {
    $result = InModuleScope RpaInstall -Parameters @{ Exe = $script:EnrollExe; Token = $script:EnrollToken.Secure } { Invoke-RpaEnrollProgram $Exe 'https://rpa.example.com' $Token }
    $result.Code | Should -Be 0
    @($result.Output -split "`r?`n" | Where-Object { $_ }) | Should -BeExactly @('[enroll]', '[--url]', '[https://rpa.example.com]', 'token on the input')
  }

  It 'names the machine with --name when the install was given -Name' -Skip:($env:OS -ne 'Windows_NT') {
    $result = InModuleScope RpaInstall -Parameters @{ Exe = $script:EnrollExe; Token = $script:EnrollToken.Secure } { Invoke-RpaEnrollProgram $Exe 'https://rpa.example.com' $Token 'BOTPC-01' }
    $result.Code | Should -Be 0
    @($result.Output -split "`r?`n" | Where-Object { $_ }) | Should -BeExactly @('[enroll]', '[--url]', '[https://rpa.example.com]', '[--name]', '[BOTPC-01]', 'token on the input')
  }

  It 'fails the step with the reason RPA Control refused the enrollment for, and what to do about it' -Skip:($env:OS -ne 'Windows_NT') {
    $run = @{ Layout = @{ InstallDir = $script:EnrollRoot } }
    $failure = InModuleScope RpaInstall -Parameters @{ Run = $run; Token = $script:EnrollToken.Secure } {
      try { Invoke-RpaEnrollment $Run 'https://expired.example.com' $Token 'BOTPC-01'; $null } catch { $_.Exception.Message }
    }
    $failure | Should -BeExactly "The enrollment did not go through: RPA Control at expired.example.com:443 refused the enrollment as BOTPC-01: HTTP 403 token_invalid. The enrollment token is unknown, expired or used up. Make a new one on RPA Control's side (control token --pool <pool>) and enroll again with it."
  }

  # The undo of a failed first install removes that key (Undo-RpaFailedRun); a key of an enrollment that went through
  # is never kept for it.
  It 'keeps the name of the machine key a failed enrollment made, for the undo, and none of one that went through' -Skip:($env:OS -ne 'Windows_NT') {
    Mock -ModuleName RpaInstall Restart-Service { }
    $failed = @{ Layout = @{ InstallDir = $script:EnrollRoot } }
    $null = InModuleScope RpaInstall -Parameters @{ Run = $failed; Token = $script:EnrollToken.Secure } {
      try { Invoke-RpaEnrollment $Run 'https://expired.example.com' $Token 'BOTPC-01' 6>$null } catch { }
    }
    $failed.EnrollmentKey | Should -BeExactly 'rpa-machine-0a1b2c3d'
    $refused = @{ Layout = @{ InstallDir = $script:EnrollRoot } }
    $null = InModuleScope RpaInstall -Parameters @{ Run = $refused; Token = $script:EnrollToken.Secure } {
      try { Invoke-RpaEnrollment $Run 'https://echo.example.com' $Token 6>$null } catch { }
    }
    $refused.EnrollmentKey | Should -BeNullOrEmpty
    $enrolled = @{ Layout = @{ InstallDir = $script:EnrollRoot } }
    InModuleScope RpaInstall -Parameters @{ Run = $enrolled; Token = $script:EnrollToken.Secure } { Invoke-RpaEnrollment $Run 'https://keyed.example.com' $Token 6>$null }
    $enrolled.EnrollmentKey | Should -BeNullOrEmpty
    Should -Invoke -ModuleName RpaInstall Restart-Service -Times 1 -Exactly
  }

  # New-RpaInstallRecord leaves connection out of an install that enrolls the machine; RpaSupervisor.exe enroll sets it
  # in install.json, and the run's record follows. A machine left not enrolled keeps none.
  It 'records connection outbound in the run once the enrollment went through, and not before' -Skip:($env:OS -ne 'Windows_NT') {
    Mock -ModuleName RpaInstall Restart-Service { }
    $enrolled = @{ Layout = @{ InstallDir = $script:EnrollRoot }; Install = [ordered]@{ mode = 'unattended' } }
    InModuleScope RpaInstall -Parameters @{ Run = $enrolled; Token = $script:EnrollToken.Secure } { Invoke-RpaEnrollment $Run 'https://keyed.example.com' $Token 6>$null }
    $enrolled.Install.connection | Should -BeExactly 'outbound'
    $failed = @{ Layout = @{ InstallDir = $script:EnrollRoot }; Install = [ordered]@{ mode = 'unattended' } }
    $null = InModuleScope RpaInstall -Parameters @{ Run = $failed; Token = $script:EnrollToken.Secure } {
      try { Invoke-RpaEnrollment $Run 'https://expired.example.com' $Token 6>$null } catch { }
    }
    $failed.Install.Contains('connection') | Should -BeFalse
  }

  It 'says what to do for <Code>' -ForEach @(
    @{ Code = 'name_taken'; Status = 409; Expected = "RPA Control has the name BOTPC-01 already: another machine is enrolled under it, or a revoked machine whose name was not released. If that machine is gone, run control release BOTPC-01 on RPA Control's side and enroll again; else enroll this machine under another name with -Name." }
    @{ Code = 'token_invalid'; Status = 403; Expected = "The enrollment token is unknown, expired or used up. Make a new one on RPA Control's side (control token --pool <pool>) and enroll again with it." }
    @{ Code = 'proof_invalid'; Status = 400; Expected = "RPA Control did not take rpa.example.com:443 as its own address: it is not one of the host names in RPA_CONTROL_PUBLIC_HOSTS on RPA Control's side. Add it there, or enroll again with -ControlUrl at the address that setting names." }
    @{ Code = 'machine_revoked'; Status = 403; Expected = 'RPA Control has revoked the key this machine offered. Enroll again: each enrollment makes a new key.' }
  ) {
    $said = 'The enrollment did not go through: RPA Control at rpa.example.com:443 refused the enrollment as BOTPC-01: HTTP {0} {1}.' -f $Status, $Code
    InModuleScope RpaInstall -Parameters @{ Said = $said } { Get-RpaEnrollmentAdvice $Said } | Should -BeExactly $Expected
  }

  It 'says nothing more for a failure that is not a refusal with a code RPA Control gave' {
    foreach ($said in @(
        'The enrollment did not go through: RPA Control at rpa.example.com:443 could not be reached (HttpRequestException).'
        "The enrollment did not go through: RPA Control at rpa.example.com:443 refused the enrollment as BOTPC-01: HTTP 502 without an RPA Control error (a proxy's answer?)."
        'The enrollment did not go through: RPA Control at rpa.example.com:443 refused the enrollment as BOTPC-01: HTTP 429 rate_limited.'
      )) {
      InModuleScope RpaInstall -Parameters @{ Said = $said } { Get-RpaEnrollmentAdvice $Said } | Should -BeNullOrEmpty
    }
  }

  It 'rpa.ps1 and the module say the same about a refusal, word for word' {
    $blocks = foreach ($path in (Join-Path (Join-Path $script:InstallerDir 'scripts') 'rpa.ps1'), (Join-Path $script:InstallerDir 'RpaInstall.Machine.ps1')) {
      $source = (Get-Content -Raw -LiteralPath $path) -replace "`r`n", "`n"
      $begin = $source.IndexOf('# ---- enrollment refusals: begin')
      $end = $source.IndexOf('# ---- enrollment refusals: end')
      $begin | Should -BeGreaterThan 0
      $end | Should -BeGreaterThan $begin
      $source.Substring($begin, $end - $begin)
    }
    $blocks[0] | Should -Match 'function Get-RpaEnrollmentAdvice'
    $blocks[1] | Should -BeExactly $blocks[0]
  }

  It 'keeps the token out of what the installer says and of install.log when the program repeats it' -Skip:($env:OS -ne 'Windows_NT') {
    $run = @{ Layout = @{ InstallDir = $script:EnrollRoot } }
    $failure = InModuleScope RpaInstall -Parameters @{ Run = $run; Token = $script:EnrollToken.Secure } {
      try { Invoke-RpaEnrollment $Run 'https://echo.example.com' $Token; $null } catch { $_.Exception.Message }
    }
    $failure | Should -BeExactly 'The enrollment did not go through: RPA Control refused <hidden>.'
    $plan = @{ Steps = @('enroll this machine with RPA Control'); Warnings = @(); Notice = @(); BrowserNotice = @() }
    $log = Get-RpaInstallLog -Plan $plan -Version '0.3.0' -Time ([DateTimeOffset]::UtcNow) -Failure $failure -FailedStep 'enroll this machine with RPA Control'
    $log.Contains($script:EnrollToken.Text) | Should -BeFalse
    $log | Should -Match ([regex]::Escape('RPA Control refused <hidden>.'))
  }
}

# What start-runner.ps1 and start-browser.ps1 hand to their program, read from a made-up install: a start-loop.ps1 in
# its place prints the program's settings instead of starting it. Each runs in a PowerShell of its own.
Describe 'The start scripts' {
  BeforeAll {
    $script:StartRoot = Join-Path ([IO.Path]::GetTempPath()) ('rpa-start-' + [guid]::NewGuid().ToString('N'))
    $script:StartScripts = Join-Path (Join-Path $script:StartRoot 'install') 'scripts'
    New-Item -ItemType Directory -Force -Path $script:StartScripts | Out-Null
    foreach ($name in 'start-runner.ps1', 'start-browser.ps1') { Copy-Item -LiteralPath (Join-Path (Join-Path $script:InstallerDir 'scripts') $name) -Destination $script:StartScripts }
    Set-Content -LiteralPath (Join-Path $script:StartScripts 'start-loop.ps1') -Value @'
param($Name, $Label, $Exe, $Arguments, $WorkingDirectory, $Target)
if ($Name -eq 'runner') { 'port={0} bind={1}' -f $env:RPA_RUNNER_PORT, $env:RPA_RUNNER_BIND }
else { 'port={0} bind={1}' -f $env:RPA_BROWSER_PORT, $env:RPA_BROWSER_BIND }
'@
    $script:StartInstallFile = Join-Path (Join-Path $script:StartRoot 'install') 'install.json'
    $script:Shell = (Get-Process -Id $PID).Path
    function Invoke-StartScript([string]$Name, [hashtable]$Install) {
      $Install | ConvertTo-Json | Set-Content -LiteralPath $script:StartInstallFile -Encoding UTF8
      $saved = @{ Runner = $env:RPA_RUNNER_BIND; Browser = $env:RPA_BROWSER_BIND; ProgramData = $env:ProgramData }
      $env:RPA_RUNNER_BIND = $null; $env:RPA_BROWSER_BIND = $null; $env:ProgramData = $script:StartRoot
      try { @(& $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $script:StartScripts $Name)) }
      finally { $env:RPA_RUNNER_BIND = $saved.Runner; $env:RPA_BROWSER_BIND = $saved.Browser; $env:ProgramData = $saved.ProgramData }
    }
  }
  AfterAll { Remove-Item -LiteralPath $script:StartRoot -Recurse -Force -ErrorAction SilentlyContinue }

  It '<Name> lets its program listen on <Expected> in the <Mode> mode' -ForEach @(
    @{ Name = 'start-runner.ps1'; Mode = 'signed-in'; Install = @{ runnerPort = 8765; browserPort = 3000; browser = $true; mode = 'signedIn' }; Expected = 'port=8765 bind=' }
    @{ Name = 'start-browser.ps1'; Mode = 'signed-in'; Install = @{ runnerPort = 8765; browserPort = 3000; browser = $true; mode = 'signedIn' }; Expected = 'port=3000 bind=' }
    @{ Name = 'start-runner.ps1'; Mode = 'signed-in (an install.json without a mode)'; Install = @{ runnerPort = 8765; browserPort = 3000; browser = $true }; Expected = 'port=8765 bind=' }
    @{ Name = 'start-runner.ps1'; Mode = 'unattended'; Install = @{ runnerPort = 8765; browserPort = 3000; browser = $true; mode = 'unattended'; runnerInnerPort = 18765; browserInnerPort = 13000 }; Expected = 'port=18765 bind=127.0.0.1' }
    @{ Name = 'start-browser.ps1'; Mode = 'unattended'; Install = @{ runnerPort = 8765; browserPort = 3000; browser = $true; mode = 'unattended'; runnerInnerPort = 18765; browserInnerPort = 13000 }; Expected = 'port=13000 bind=127.0.0.1' }
    @{ Name = 'start-runner.ps1'; Mode = 'signed-in, dialing out to RPA Control,'; Install = @{ runnerPort = 8765; browserPort = 3000; browser = $true; mode = 'signedIn'; connection = 'outbound' }; Expected = 'port=8765 bind=127.0.0.1' }
    @{ Name = 'start-runner.ps1'; Mode = 'unattended, dialing out to RPA Control,'; Install = @{ runnerPort = 8765; browserPort = 3000; browser = $true; mode = 'unattended'; connection = 'outbound'; runnerInnerPort = 18765; browserInnerPort = 13000 }; Expected = 'port=18765 bind=127.0.0.1' }
  ) {
    Invoke-StartScript $Name $Install | Should -BeExactly @($Expected)
  }

  # start-loop.ps1's own log (start-<Name>.log) and the programs' output files follow the rule of every log of the
  # package: start-<Name>.log rotates at 50 MiB, the output files at each start, two older files are kept, nothing is
  # written through a link, and a line that cannot be written does not stop the loop. The loop never ends, so its two
  # functions are taken from the script and run here.
  Context "start-loop.ps1's logs" -Skip:($env:OS -ne 'Windows_NT') {
    BeforeAll {
      $path = Join-Path (Join-Path $script:InstallerDir 'scripts') 'start-loop.ps1'
      $ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
      $script:LoopFunctions = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $true) | ForEach-Object { $_.Extent.Text }) -join "`n"
    }
    BeforeEach {
      . ([scriptblock]::Create($script:LoopFunctions))
      $logDir = Join-Path $TestDrive ([guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Path $logDir | Out-Null
      $Name = 'runner'
      $file = Join-Path $logDir 'start-runner.log'
    }

    It 'defines Move-RpaLog and Log' {
      @(Get-Command Move-RpaLog, Log -CommandType Function).Count | Should -Be 2
    }

    It 'adds a line, and at 50 MiB moves start-<Name>.log to .1.log and .1.log to .2.log' {
      [IO.File]::WriteAllText((Join-Path $logDir 'start-runner.2.log'), "oldest`r`n")
      [IO.File]::WriteAllText((Join-Path $logDir 'start-runner.1.log'), "older`r`n")
      $stream = [IO.File]::Create($file)
      try { $stream.SetLength(50MB - 10) } finally { $stream.Dispose() }
      Log 'runner exited with code 1; starting it again in 10 s'
      (Get-Item -LiteralPath (Join-Path $logDir 'start-runner.1.log')).Length | Should -Be (50MB - 10)
      [IO.File]::ReadAllText((Join-Path $logDir 'start-runner.2.log')) | Should -BeExactly "older`r`n"
      @(Get-Content -LiteralPath $file).Count | Should -Be 1
      (Get-Content -LiteralPath $file) | Should -Match ' runner exited with code 1; starting it again in 10 s$'
      Test-Path -LiteralPath (Join-Path $logDir 'start-runner.3.log') | Should -BeFalse
    }

    It 'moves an output file to .1.log and .1.log to .2.log at a start' {
      foreach ($pair in @(@('runner.out.log', 'run 3'), @('runner.out.1.log', 'run 2'), @('runner.out.2.log', 'run 1'))) { [IO.File]::WriteAllText((Join-Path $logDir $pair[0]), $pair[1]) }
      Move-RpaLog (Join-Path $logDir 'runner.out.log')
      Test-Path -LiteralPath (Join-Path $logDir 'runner.out.log') | Should -BeFalse
      [IO.File]::ReadAllText((Join-Path $logDir 'runner.out.1.log')) | Should -BeExactly 'run 3'
      [IO.File]::ReadAllText((Join-Path $logDir 'runner.out.2.log')) | Should -BeExactly 'run 2'
    }

    It 'writes nothing through a link at the name of its log' {
      $outside = Join-Path $TestDrive 'outside.txt'
      [IO.File]::WriteAllText($outside, 'not a log')
      New-Item -ItemType SymbolicLink -Path $file -Target $outside | Out-Null
      Log 'starting C:\Program Files\RPA Runner\runner\RpaRunner.exe'
      [IO.File]::ReadAllText($outside) | Should -BeExactly 'not a log'
    }

    It 'drops a line it cannot write, and goes on' {
      $held = [IO.File]::Open($file, 'OpenOrCreate', 'ReadWrite', 'None')
      try { { Log 'starting C:\Program Files\RPA Runner\runner\RpaRunner.exe' } | Should -Not -Throw } finally { $held.Dispose() }
      Log 'runner exited with code 0; starting it again in 10 s'
      @(Get-Content -LiteralPath $file).Count | Should -Be 1
    }
  }
}

Describe 'The installer scripts' {
  BeforeDiscovery {
    $installerDir = Split-Path -Parent $PSScriptRoot
    # What the package ships: the files beside Install-Rpa.ps1 and those in scripts\.
    $scripts = @(Get-ChildItem -LiteralPath $installerDir, (Join-Path $installerDir 'scripts') -File |
        Where-Object { '.ps1', '.psm1', '.psd1' -contains $_.Extension } | ForEach-Object { @{ Name = $_.Name; Path = $_.FullName } })
  }

  # Windows PowerShell 5.1 runs them (the PowerShell that ships with Windows), while these tests may run in PowerShell 7.
  # 5.1 reads a file without a byte order mark in the system's code page, so only ASCII is safe, and it has no ?:, ??,
  # ?. or && and ||.
  It '<Name> is ASCII and parses without PowerShell 7 only syntax' -ForEach $scripts {
    @([IO.File]::ReadAllBytes($Path) | Where-Object { $_ -gt 127 }).Count | Should -Be 0

    $tokens = $null
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors)
    @($errors).Count | Should -Be 0
    $newNodes = @($ast.FindAll({ param($node) 'TernaryExpressionAst', 'PipelineChainAst' -contains $node.GetType().Name }, $true))
    $newNodes.Count | Should -Be 0
    $newTokens = @($tokens | Where-Object { 'QuestionQuestion', 'QuestionQuestionEquals', 'QuestionDot', 'QuestionLBracket' -contains $_.Kind.ToString() })
    $newTokens.Count | Should -Be 0
  }

  It 'are all there: the installer, the uninstaller, the module (a manifest and three files), rpa.cmd, the five installed scripts and Get-Rpa.ps1' {
    foreach ($name in @('Install-Rpa.ps1', 'Uninstall-Rpa.ps1', 'rpa.cmd') + $script:ModuleFiles) { Join-Path $script:InstallerDir $name | Should -Exist }
    # What a package holds beside Install-Rpa.ps1: exactly these. Get-Rpa.ps1 is published beside the zip, not in it.
    @(Get-ChildItem -LiteralPath $script:InstallerDir -File | ForEach-Object { $_.Name } | Sort-Object) | Should -BeExactly (@('Install-Rpa.ps1', 'Uninstall-Rpa.ps1', 'rpa.cmd', 'Get-Rpa.ps1') + $script:ModuleFiles | Sort-Object)
    foreach ($name in 'start-loop.ps1', 'start-runner.ps1', 'start-browser.ps1', 'Show-RpaConnection.ps1', 'rpa.ps1') { Join-Path (Join-Path $script:InstallerDir 'scripts') $name | Should -Exist }
  }

  It 'the manifest loads the three files into one module and exports what the scripts and these tests call' {
    $manifest = Import-PowerShellDataFile -LiteralPath (Join-Path $script:InstallerDir 'RpaInstall.psd1')
    $manifest.NestedModules | Should -BeExactly @('RpaInstall.Plan.ps1', 'RpaInstall.SignIn.ps1', 'RpaInstall.Machine.ps1')
    $manifest.ContainsKey('RootModule') | Should -BeFalse
    $module = Get-Module RpaInstall
    @($module).Count | Should -Be 1
    @($module.ExportedFunctions.Keys | Sort-Object) | Should -BeExactly @($manifest.FunctionsToExport | Sort-Object)
    foreach ($name in 'Get-RpaInstallPlan', 'Get-RpaMachineFacts', 'Invoke-RpaInstallPlan', 'Get-RpaUninstallPlan', 'Get-RpaUninstallFacts', 'Invoke-RpaUninstall', 'Get-RpaUninstallSummary', 'Get-RpaLayout', 'Test-RpaAdministrator') {
      $module.ExportedFunctions.Keys | Should -Contain $name
    }
    # A function of one file calls a function of another, and both see the same module variables.
    InModuleScope RpaInstall { (Get-Command Get-RpaChangeText).Module.Name; (Get-Command Get-RpaPathRefusal).Module.Name; (Get-Command Remove-RpaTree).Module.Name } | Should -BeExactly @('RpaInstall', 'RpaInstall', 'RpaInstall')
    InModuleScope RpaInstall { $script:TaskPath; $script:Winlogon; $script:RunnerTask } | Should -BeExactly @('\RPA\', 'HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon', 'RPA Runner')
  }

  It '<Name> holds no loop of its own and runs start-loop.ps1' -ForEach @(@{ Name = 'start-runner.ps1' }, @{ Name = 'start-browser.ps1' }) {
    $path = Join-Path (Join-Path $script:InstallerDir 'scripts') $Name
    $ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
    @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.LoopStatementAst] }, $true)).Count | Should -Be 0
    (Get-Content -Raw -LiteralPath $path) | Should -Match "Join-Path \`$PSScriptRoot 'start-loop\.ps1'"
  }

  # The installer runs as an administrator; a tool found along PATH could come from a folder other users can write to.
  # Also what the bot user's tasks run at its logon: a program found along PATH there could be another user's.
  It '<Name> starts no Windows tool by its bare name' -ForEach $scripts {
    $ast = [Management.Automation.Language.Parser]::ParseFile($Path, [ref]$null, [ref]$null)
    $bare = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] }, $true) |
        ForEach-Object { $_.GetCommandName() } | Where-Object { $_ -match '^(icacls|reg|powercfg|robocopy|cmd|schtasks|net|sc|takeown|shutdown|powershell|pwsh|node|fsutil|quser|logoff)(\.exe)?$' })
    $bare.Count | Should -Be 0
  }

  It 'the scheduled tasks start Windows PowerShell by its full path' {
    $source = $script:ModuleSource
    $source | Should -Not -Match "-Execute\s+'"
    $source | Should -Match '-Execute \(Get-RpaWindowsPowerShell\)'
    $path = InModuleScope RpaInstall { Get-RpaWindowsPowerShell }
    [IO.Path]::IsPathRooted($path) | Should -BeTrue
    $path | Should -Match 'WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$'
  }

  It '<Name> judges who can change its folder before it loads anything else from it' -ForEach @(@{ Name = 'Install-Rpa.ps1' }, @{ Name = 'Uninstall-Rpa.ps1' }) {
    $path = Join-Path $script:InstallerDir $Name
    $source = Get-Content -Raw -LiteralPath $path
    $refusal = $source.IndexOf("'{0} can be changed by {1}. Unpack the package in a folder only you or administrators can change, and run it from there.'")
    $refusal | Should -BeGreaterThan 0
    $source.IndexOf("'{0} is a link or junction. Unpack the package again and run the {1} from the new folder.'") | Should -BeGreaterThan 0
    $source.IndexOf("'Run the {2} from a folder on a local drive. {0} is on {1}.'") | Should -BeGreaterThan 0
    $ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
    # The check is called, and its refusal ends the script, before the one place that loads the module.
    $check = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Test-Package' }, $true))
    $check.Count | Should -Be 1
    $loads = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.CommandAst] -and ($node.GetCommandName() -eq 'Import-Module' -or $node.InvocationOperator -eq 'Dot') }, $true))
    $loads.Count | Should -Be 1
    $loads[0].Extent.StartOffset | Should -BeGreaterThan $check[0].Extent.StartOffset
    $loads[0].Extent.StartOffset | Should -BeGreaterThan $refusal
  }

  # The check has to run before anything is loaded from the package, so it cannot live in a file of its own: each of
  # the two scripts carries it.
  It 'Install-Rpa.ps1 and Uninstall-Rpa.ps1 carry the same package check, word for word' {
    $blocks = foreach ($name in 'Install-Rpa.ps1', 'Uninstall-Rpa.ps1') {
      $source = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir $name)) -replace "`r`n", "`n"
      $begin = $source.IndexOf('# ---- package check: begin')
      $end = $source.IndexOf('# ---- package check: end')
      $begin | Should -BeGreaterThan 0
      $end | Should -BeGreaterThan $begin
      $source.Substring($begin, $end - $begin)
    }
    $blocks[0].Length | Should -BeGreaterThan 2000
    $blocks[1] | Should -BeExactly $blocks[0]
  }

  # The installer's question behind a NAT and rpa connection judge an address and find the route with the same rules:
  # Show-RpaConnection.ps1 runs from the install folder without the module, so each carries them.
  It 'Show-RpaConnection.ps1 and the module carry the same address rules, word for word' {
    $blocks = foreach ($path in (Join-Path (Join-Path $script:InstallerDir 'scripts') 'Show-RpaConnection.ps1'), (Join-Path $script:InstallerDir 'RpaInstall.Machine.ps1')) {
      $source = (Get-Content -Raw -LiteralPath $path) -replace "`r`n", "`n"
      $begin = $source.IndexOf('# ---- connection address: begin')
      $end = $source.IndexOf('# ---- connection address: end')
      $begin | Should -BeGreaterThan 0
      $end | Should -BeGreaterThan $begin
      $source.Substring($begin, $end - $begin)
    }
    $blocks[0] | Should -Match 'function Get-RouteAddress'
    $blocks[1] | Should -BeExactly $blocks[0]
  }

  # Behind a NAT an interactive install asks once for the name or address n8n reaches this machine at, before any
  # step; -Force and -Unattended ask nothing (the plan says whether to ask).
  It 'Install-Rpa.ps1 asks for the address only when the plan says so, before the steps, and keeps the answer in the plan' {
    $source = Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')
    $ask = $source.IndexOf('if ($plan.AskAddress) {')
    $ask | Should -BeGreaterThan $source.IndexOf("Read-Host 'Type YES to continue'")
    $ask | Should -BeLessThan $source.IndexOf('Invoke-RpaInstallPlan -Plan $plan')
    $source.IndexOf('$answer = Read-RpaReachableAddress -AllowFrom $plan.AllowFrom -Read { param($Prompt) Read-Host $Prompt }', $ask) | Should -BeGreaterThan $ask
    $source.IndexOf('if ($answer) { $plan.Address = $answer }', $ask) | Should -BeGreaterThan $ask
    @([regex]::Matches($source, 'Read-RpaReachableAddress')).Count | Should -Be 1
    $source | Should -Match ([regex]::Escape('Address = $Address;'))
  }

  # Without it the exit code of a run that finished would be the one the last Windows tool left (robocopy's 1 means
  # it copied files).
  It '<Name> ends with exit 0 after its closing lines' -ForEach @(@{ Name = 'Install-Rpa.ps1' }, @{ Name = 'Uninstall-Rpa.ps1' }) {
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir $Name), [ref]$null, [ref]$null)
    $last = $ast.EndBlock.Statements[$ast.EndBlock.Statements.Count - 1]
    $last.Extent.Text | Should -BeExactly 'exit 0'
  }

  # An upgrade keeps the policy file; only a run that wrote it may call it new.
  It 'Install-Rpa.ps1 says that the policy allows no app only when this run wrote it' {
    $layout = @{ InstallDir = 'C:\Program Files\RPA Runner'; DataDir = $script:DataDir; SupervisorDir = "$($script:DataDir)\supervisor" }
    $tool = 'C:\Program Files\RPA Runner\runner\RpaPolicy.exe'
    $parameters = New-TestParameters
    foreach ($case in @{ Facts = (New-TestFacts); Said = "             It is new and allows no app. Change it with $tool" }, @{ Facts = (New-InstalledFacts); Said = "             It was there already and is kept as it is. Change it with $tool" }) {
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts $case.Facts
      $details = (Get-RpaInstallEnding -Plan $plan -Parameters $parameters -Layout $layout -Console $true).Details
      $details | Should -Contain $case.Said
      ($details -join "`n") | Should -Not -Match 'A new policy allows no app'
    }
  }

  # The earlier bot user could read the tokens the plan replaced on a change of user.
  It 'Install-Rpa.ps1 says at its end when it replaced the tokens, and where the new ones are shown' {
    $layout = @{ InstallDir = 'C:\Program Files\RPA Runner'; DataDir = $script:DataDir; SupervisorDir = "$($script:DataDir)\supervisor" }
    $show = '& "C:\Program Files\RPA Runner\rpa.cmd" connection -ShowTokens'
    $facts = New-InstalledFacts @{ InstalledUser = 'old-bot'; InstalledForUser = $false; UserExists = $true; UserSid = 'S-1-5-21-1-2-3-1002' }
    foreach ($case in @(
        @{ With = $false; Said = @('The runner token is new and the browser token is removed: the earlier bot user could read them.', "Update the n8n credential with the new runner token, which $show shows.") }
        @{ With = $true; Said = @('Both tokens are new: the earlier bot user could read the old ones.', "Update the n8n credentials with the new tokens, which $show shows.") }
      )) {
      $parameters = New-TestParameters @{ WithBrowser = $case.With; NoBrowser = (-not $case.With); UserPassword = (New-TestPassword); Force = $true }
      $plan = Get-RpaInstallPlan -Parameters $parameters -Facts $facts
      $plan.Steps | Should -Contain 'remove the old tokens'
      $lines = @((Get-RpaInstallEnding -Plan $plan -Parameters $parameters -Layout $layout -Console $true).Lines)
      $at = [array]::IndexOf($lines, $case.Said[0])
      $at | Should -BeGreaterThan 0
      $lines[$at + 1] | Should -BeExactly $case.Said[1]
    }
  }

  # -WithBrowser, -NoBrowser and the install decide whether it has the browser; the plan says which, from the facts
  # about the package folder too, and the steps and the closing lines follow the plan.
  It 'Install-Rpa.ps1 gives the facts the package folder, and hands the plan''s browser on to the steps' {
    $source = Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')
    $source | Should -Match ([regex]::Escape('(Get-RpaMachineFacts -Parameters $parameters -SourceDir $package)'))
    $handed = $source.IndexOf('$parameters.NoBrowser = -not $browser')
    $handed | Should -BeGreaterThan $source.IndexOf('$browser = [bool]$plan.Browser')
    $handed | Should -BeLessThan $source.IndexOf('Invoke-RpaInstallPlan -Plan $plan')
    # The closing lines say what the plan decided, not what was typed.
    $source.Substring($source.IndexOf("Write-Host 'RPA is installed.'")) | Should -Not -Match '\$NoBrowser|\$WithBrowser'
  }

  It 'says that it is checking before it reads the files of a package' {
    $source = Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Install-Rpa.ps1')
    $said = $source.IndexOf("Write-Host `"Checking the package's files...`"")
    $said | Should -BeGreaterThan 0
    $source.IndexOf('Get-PackageRefusal $', $said) | Should -BeGreaterThan $said
  }

  Context 'on Windows' {
    BeforeAll {
      # A copy of the installer in a folder of its own, under a folder whose access rules the tests set. The runs
      # below can install nothing: both ports are the same, which the plan refuses before any step.
      $script:Leaf = 'rpa-package-' + [guid]::NewGuid().ToString('N')
      $script:Area = Join-Path ([IO.Path]::GetTempPath()) $script:Leaf
      $script:Package = Join-Path $script:Area 'package'
      $script:Unpack = 'Unpack the package in a folder only you or administrators can change, and run it from there.'
      # A refusal the plan gives whatever the machine is like, and only after the package's files passed their check:
      # the two browser switches together. It shows that the installer ran as far as its plan, and changed nothing.
      $script:RanToThePlan = '-WithBrowser and -NoBrowser cannot be used together: -WithBrowser adds the browser, -NoBrowser leaves it out or removes it. Choose one.'
      function Invoke-TestInstaller {
        $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $script:Package 'Install-Rpa.ps1') -WithBrowser -NoBrowser -AllowFromAnyAddress)
        @{ Output = $output; ExitCode = $LASTEXITCODE }
      }
      if ($env:OS -eq 'Windows_NT') {
        New-Item -ItemType Directory -Path $script:Area | Out-Null
        $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        & icacls.exe $script:Area /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*$($me):(OI)(CI)F" | Out-Null
        New-Item -ItemType Directory -Path $script:Package, (Join-Path $script:Package 'scripts'), (Join-Path $script:Area 'elsewhere') | Out-Null
        Copy-Item -LiteralPath (@('Install-Rpa.ps1') + $script:ModuleFiles | ForEach-Object { Join-Path $script:InstallerDir $_ }) -Destination $script:Package
        Copy-Item -LiteralPath (Join-Path (Join-Path $script:InstallerDir 'scripts') 'start-loop.ps1') -Destination (Join-Path $script:Package 'scripts')
        $script:Users = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545').Translate([Security.Principal.NTAccount]).Value
      }
    }

    AfterAll {
      if (Test-Path -LiteralPath $script:Area) { & cmd.exe /d /c ('rd /s /q "{0}"' -f $script:Area) | Out-Null }
    }

    # The installer names real locations (long names, the case on disk), so the refusals are matched from the test's
    # own folder on, whatever form the temporary folder's path has.
    It 'Install-Rpa.ps1 runs from a package only administrators, SYSTEM and the person running it can change' -Skip:($env:OS -ne 'Windows_NT') {
      $run = Invoke-TestInstaller
      ($run.Output -join "`n") | Should -Not -Match 'can be changed by|is a link|local drive'
      $run.Output | Should -Contain $script:RanToThePlan
      $run.ExitCode | Should -Be 1
    }

    It 'Install-Rpa.ps1 refuses a package with one file that other users can change' -Skip:($env:OS -ne 'Windows_NT') {
      $file = Join-Path (Join-Path $script:Package 'scripts') 'start-loop.ps1'
      & icacls.exe $file /grant '*S-1-5-32-545:M' | Out-Null
      try {
        $run = Invoke-TestInstaller
        $run.Output.Count | Should -Be 3
        $run.Output[0] | Should -BeExactly "Checking the package's files..."
        $run.Output[1] | Should -Match ([regex]::Escape("$($script:Leaf)\package\scripts\start-loop.ps1 can be changed by $($script:Users). $($script:Unpack)") + '$')
        $run.Output[2] | Should -BeExactly 'Nothing was changed.'
        $run.ExitCode | Should -Be 1
      } finally { & icacls.exe $file /remove '*S-1-5-32-545' | Out-Null }
    }

    It 'Install-Rpa.ps1 refuses a package with a junction in it' -Skip:($env:OS -ne 'Windows_NT') {
      $junction = Join-Path $script:Package 'runner'
      & cmd.exe /d /c ('mklink /J "{0}" "{1}"' -f $junction, (Join-Path $script:Area 'elsewhere')) | Out-Null
      try {
        $run = Invoke-TestInstaller
        $run.Output.Count | Should -Be 3
        $run.Output[0] | Should -BeExactly "Checking the package's files..."
        $run.Output[1] | Should -Match ([regex]::Escape("$($script:Leaf)\package\runner is a link or junction. Unpack the package again and run the installer from the new folder.") + '$')
        $run.ExitCode | Should -Be 1
      } finally { & cmd.exe /d /c ('rd "{0}"' -f $junction) | Out-Null }
    }

    It 'Install-Rpa.ps1 refuses a package in a folder where other users may delete what is in it' -Skip:($env:OS -ne 'Windows_NT') {
      & icacls.exe $script:Area /grant '*S-1-5-32-545:(DC)' | Out-Null
      try {
        $run = Invoke-TestInstaller
        $run.Output.Count | Should -Be 3
        $run.Output[0] | Should -BeExactly "Checking the package's files..."
        $run.Output[1] | Should -Match ([regex]::Escape("$($script:Leaf) can be changed by $($script:Users). $($script:Unpack)") + '$')
        $run.ExitCode | Should -Be 1
      } finally { & icacls.exe $script:Area /remove '*S-1-5-32-545' | Out-Null }
    }

    It 'Install-Rpa.ps1 judges a package reached through a junction by where it really is' -Skip:($env:OS -ne 'Windows_NT') {
      # <area>\elsewhere\via is a junction to <area>; the installer is started as <area>\elsewhere\via\package\...
      $via = Join-Path (Join-Path $script:Area 'elsewhere') 'via'
      $file = Join-Path $script:Package 'RpaInstall.Plan.ps1'
      & cmd.exe /d /c ('mklink /J "{0}" "{1}"' -f $via, $script:Area) | Out-Null
      try {
        $started = Join-Path (Join-Path $via 'package') 'Install-Rpa.ps1'
        $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $started -WithBrowser -NoBrowser -AllowFromAnyAddress)
        $output | Should -Contain $script:RanToThePlan

        & icacls.exe $file /grant '*S-1-5-32-545:M' | Out-Null
        $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $started -WithBrowser -NoBrowser -AllowFromAnyAddress)
        $output[1] | Should -Match ([regex]::Escape("$($script:Leaf)\package\RpaInstall.Plan.ps1 can be changed by $($script:Users). $($script:Unpack)") + '$')
        $output[1] | Should -Not -Match 'via'
      } finally {
        & icacls.exe $file /remove '*S-1-5-32-545' | Out-Null
        & cmd.exe /d /c ('rd "{0}"' -f $via) | Out-Null
      }
    }

    It 'Install-Rpa.ps1 refuses a package folder that other users can change' -Skip:($env:OS -ne 'Windows_NT') {
      & icacls.exe $script:Package /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
      $run = Invoke-TestInstaller
      $run.Output.Count | Should -Be 3
      $run.Output[1] | Should -Match ([regex]::Escape("$($script:Leaf)\package can be changed by $($script:Users). $($script:Unpack)") + '$')
      $run.ExitCode | Should -Be 1
    }

    # Refused before the module is loaded and before anything is removed; a package that passes is not tried here,
    # because the uninstaller would then remove an install from the machine the tests run on.
    It 'Uninstall-Rpa.ps1 run from a package that other users can change is refused' -Skip:($env:OS -ne 'Windows_NT') {
      Copy-Item -LiteralPath (Join-Path $script:InstallerDir 'Uninstall-Rpa.ps1') -Destination $script:Package
      & icacls.exe $script:Package /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
      $output = @(& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $script:Package 'Uninstall-Rpa.ps1'))
      $LASTEXITCODE | Should -Be 1
      $output.Count | Should -Be 3
      $output[0] | Should -BeExactly "Checking the package's files..."
      $output[1] | Should -Match ([regex]::Escape("$($script:Leaf)\package can be changed by $($script:Users). $($script:Unpack)") + '$')
      $output[2] | Should -BeExactly 'Nothing was changed.'
    }
  }
}

# Get-Rpa.ps1, published beside the zip: what it decides, from its own functions (dot-sourced, the script does nothing
# else), and the unpack from a made-up zip in a temporary folder.
Describe 'Get-Rpa.ps1' {
  BeforeAll {
    $script:GetRpa = Join-Path $script:InstallerDir 'Get-Rpa.ps1'
    . $script:GetRpa
    $script:GetRoot = Join-Path ([IO.Path]::GetTempPath()) ('rpa-get-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $script:GetRoot | Out-Null
    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

    # A zip of the package's shape: rpa-windows-x64\VERSION, an Install-Rpa.ps1 and whatever -Entries adds, and its
    # .sha256 file as Stage.ps1 writes it (or with -Sha256).
    function New-TestZip([string]$Name, [string]$Version = '0.3.0', [string[]]$Entries = @(), [string]$Sha256) {
      $folder = Join-Path $script:GetRoot ('zip-' + [guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Path $folder | Out-Null
      $zip = Join-Path $folder $Name
      $archive = [IO.Compression.ZipFile]::Open($zip, 'Create')
      try {
        foreach ($entry in @('rpa-windows-x64/VERSION', 'rpa-windows-x64/Install-Rpa.ps1') + $Entries) {
          $writer = New-Object IO.StreamWriter ($archive.CreateEntry($entry).Open())
          try { if ($entry -like '*VERSION') { $writer.Write($Version + "`r`n") } else { $writer.Write("'made up'") } } finally { $writer.Dispose() }
        }
      } finally { $archive.Dispose() }
      if (-not $Sha256) { $Sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant() }
      [IO.File]::WriteAllText($zip + '.sha256', ('{0}  rpa-windows-x64.zip' -f $Sha256))
      @{ Zip = $zip; Sha = $zip + '.sha256'; Hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant() }
    }
    # The browser package's zip: browser\VERSION, a browser file and the start script, at the top (it is unpacked into
    # the package folder), and whatever -Entries adds.
    function New-TestBrowserZip([string]$Version = '0.3.0', [string[]]$Entries = @(), [string]$Sha256) {
      $folder = Join-Path $script:GetRoot ('zip-' + [guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Path $folder | Out-Null
      $zip = Join-Path $folder 'rpa-browser-windows-x64.zip'
      $archive = [IO.Compression.ZipFile]::Open($zip, 'Create')
      try {
        foreach ($entry in @('browser/VERSION', 'browser/node.exe', 'scripts/start-browser.ps1') + $Entries) {
          $writer = New-Object IO.StreamWriter ($archive.CreateEntry($entry).Open())
          try { if ($entry -like '*VERSION') { $writer.Write($Version + "`r`n") } else { $writer.Write("'made up'") } } finally { $writer.Dispose() }
        }
      } finally { $archive.Dispose() }
      if (-not $Sha256) { $Sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant() }
      [IO.File]::WriteAllText($zip + '.sha256', ('{0}  rpa-browser-windows-x64.zip' -f $Sha256))
      $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash.ToLowerInvariant()
      @{ Zip = $zip; Sha = $zip + '.sha256'; Hash = $hash; Spec = @{ ZipPath = $zip; ShaPath = $zip + '.sha256'; Named = '' } }
    }
    $script:NoAttestation = { param($Zip, $Version) $null }
    $script:Other = 'ab' * 32
  }
  AfterAll { Remove-Item -LiteralPath $script:GetRoot -Recurse -Force -ErrorAction SilentlyContinue }

  It 'dot-sourced, defines its functions and does nothing else' {
    Get-Command Expand-RpaPackage, Add-RpaBrowser, Open-RpaBrowserZip, Get-RpaInstallArguments, Get-RpaPublishedHash, Get-RpaUnpackedHash, Get-RpaOtherBuild -CommandType Function | Should -HaveCount 7
  }

  It 'downloads from the release it belongs to, at an address written in the script' {
    Get-RpaDownloadUrl '0.3.0' 'rpa-windows-x64.zip' | Should -BeExactly 'https://github.com/jb-n8n/n8n-nodes-rpa/releases/download/desktop-v0.3.0/rpa-windows-x64.zip'
    Get-RpaDownloadUrl '0.3.0' 'rpa-windows-x64.zip.sha256' | Should -BeExactly 'https://github.com/jb-n8n/n8n-nodes-rpa/releases/download/desktop-v0.3.0/rpa-windows-x64.zip.sha256'
    # A pre-release's version is the whole text, so it names its own release.
    Get-RpaDownloadUrl '0.3.0-beta.1' 'rpa-windows-x64.zip' | Should -BeExactly 'https://github.com/jb-n8n/n8n-nodes-rpa/releases/download/desktop-v0.3.0-beta.1/rpa-windows-x64.zip'
    # Only the script's own values: no parameter names an address, and the copy in the repository names no release.
    $ast = [Management.Automation.Language.Parser]::ParseFile($script:GetRpa, [ref]$null, [ref]$null)
    @($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath }) | Should -Not -Contain 'Url'
    # Unix line ends: in a Windows checkout a line ends in CRLF, and $ does not match before the CR.
    $source = (Get-Content -Raw -LiteralPath $script:GetRpa) -replace "`r`n", "`n"
    ([regex]::Matches($source, "(?m)^\`$Version = ''$")).Count | Should -Be 1
    ([regex]::Matches($source, "(?m)^\`$PackageSha256 = ''$")).Count | Should -Be 1
    ([regex]::Matches($source, "(?m)^\`$BrowserPackageSha256 = ''$")).Count | Should -Be 1
    # The zip and its .sha256, and the browser zip and its .sha256: all from the release.
    @([regex]::Matches($source, 'Invoke-WebRequest')).Count | Should -Be 4
    @([regex]::Matches($source, 'Invoke-WebRequest -UseBasicParsing -Uri \(Get-RpaDownloadUrl \$Version ')).Count | Should -Be 4
  }

  # Except -FromMsi, which only the MSI's custom action gives.
  It 'takes the parameters of Install-Rpa.ps1, with their types and checks, and three of its own' {
    $own = [Management.Automation.Language.Parser]::ParseFile($script:GetRpa, [ref]$null, [ref]$null).ParamBlock.Parameters
    $installer = @([Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir 'Install-Rpa.ps1'), [ref]$null, [ref]$null).ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -ne 'FromMsi' })
    $texts = @($own | ForEach-Object { $_.Extent.Text })
    foreach ($parameter in $installer) { $texts | Should -Contain $parameter.Extent.Text }
    @($own | ForEach-Object { $_.Name.VariablePath.UserPath } | Where-Object { @($installer | ForEach-Object { $_.Name.VariablePath.UserPath }) -notcontains $_ }) | Should -BeExactly @('Zip', 'BrowserZip', 'RequireAttestation')
  }

  It 'passes on to Install-Rpa.ps1 exactly what it was given, a password as the same SecureString, and -Unattended:$false as given' {
    $paramBlock = [Management.Automation.Language.Parser]::ParseFile($script:GetRpa, [ref]$null, [ref]$null).ParamBlock.Extent.Text
    $capture = [scriptblock]::Create("[CmdletBinding()]`n$paramBlock`n`$PSBoundParameters")
    $installerBlock = [Management.Automation.Language.Parser]::ParseFile((Join-Path $script:InstallerDir 'Install-Rpa.ps1'), [ref]$null, [ref]$null).ParamBlock.Extent.Text
    $fake = [scriptblock]::Create("[CmdletBinding()]`n$installerBlock`n" + '$PSBoundParameters.Keys | Sort-Object | ForEach-Object { "{0}={1}" -f $_, (@($PSBoundParameters[$_]) -join ",") }; if ($UserPassword) { [object]::ReferenceEquals($UserPassword, $script:Secure) }')
    $script:Secure = New-Object Security.SecureString
    $bound = & $capture -AllowFrom 10.0.0.5, 10.0.0.6 -Unattended:$false -UserPassword $script:Secure -IdleSeconds 30 -Zip 'C:\x.zip' -BrowserZip 'C:\b.zip' -WithBrowser -RequireAttestation -Force
    $arguments = Get-RpaInstallArguments $bound
    @($arguments.Keys | Sort-Object) | Should -BeExactly @('AllowFrom', 'Force', 'IdleSeconds', 'Unattended', 'UserPassword', 'WithBrowser')
    & $fake @arguments | Should -BeExactly @('AllowFrom=10.0.0.5,10.0.0.6', 'Force=True', 'IdleSeconds=30', 'Unattended=False', 'UserPassword=System.Security.SecureString', 'WithBrowser=True', 'True')
    # Nothing given, nothing passed: Install-Rpa.ps1 keeps its own defaults.
    (Get-RpaInstallArguments (& $capture)).Count | Should -Be 0
  }

  It 'shows what it passes on without the password' {
    $arguments = [ordered]@{ AllowFrom = @('10.0.0.5', '10.0.0.6'); UserPassword = (New-Object Security.SecureString); Unattended = [switch]$false; NoBrowser = [switch]$true; RunnerPort = 9000; User = 'bot 2' }
    Format-RpaInstallArguments $arguments | Should -BeExactly "-User 'bot 2' -UserPassword (given) -RunnerPort 9000 -AllowFrom 10.0.0.5,10.0.0.6 -NoBrowser -Unattended:`$false"
  }

  It 'shows what it passes on without the enrollment token: -EnrollmentToken (given), the address, the file and the name as they are' {
    $arguments = [ordered]@{ Name = 'BOTPC-01'; EnrollmentTokenFile = 'C:\token.txt'; ControlUrl = 'https://rpa.example.com'; EnrollmentToken = (New-Object Security.SecureString) }
    Format-RpaInstallArguments $arguments | Should -BeExactly '-ControlUrl https://rpa.example.com -EnrollmentToken (given) -EnrollmentTokenFile C:\token.txt -Name BOTPC-01'
  }

  It 'shows what it passes on without the proxy''s credentials: -ProxyCredential (given), the proxy without a query, the file and the CA as they are' {
    $credential = New-Object Management.Automation.PSCredential ('bot', (New-Object Security.SecureString))
    $arguments = [ordered]@{ ControlCa = 'C:\ca.pem'; ProxyCredential = $credential; Proxy = 'http://proxy.example.com:3128'; ControlUrl = 'https://rpa.example.com' }
    Format-RpaInstallArguments $arguments | Should -BeExactly '-ControlUrl https://rpa.example.com -Proxy http://proxy.example.com:3128 -ProxyCredential (given) -ControlCa C:\ca.pem'
    $arguments = [ordered]@{ ProxyCredentialFile = 'C:\proxy.txt'; Proxy = 'https://wpad.example.com/proxy.pac?key=s3cr3tq' }
    Format-RpaInstallArguments $arguments | Should -BeExactly '-Proxy https://wpad.example.com/proxy.pac -ProxyCredentialFile C:\proxy.txt'
  }

  It 'passes the proxy''s credentials on to Install-Rpa.ps1 as the same PSCredential' {
    $paramBlock = [Management.Automation.Language.Parser]::ParseFile($script:GetRpa, [ref]$null, [ref]$null).ParamBlock.Extent.Text
    $capture = [scriptblock]::Create("[CmdletBinding()]`n$paramBlock`n`$PSBoundParameters")
    $credential = New-Object Management.Automation.PSCredential ('bot', (New-Object Security.SecureString))
    $arguments = Get-RpaInstallArguments (& $capture -ControlUrl 'https://rpa.example.com' -EnrollmentTokenFile 'C:\t.txt' -Proxy 'http://proxy.example.com:3128' -ProxyCredential $credential -ControlCa 'C:\ca.pem' -Zip 'C:\x.zip')
    @($arguments.Keys | Sort-Object) | Should -BeExactly @('ControlCa', 'ControlUrl', 'EnrollmentTokenFile', 'Proxy', 'ProxyCredential')
    [object]::ReferenceEquals($arguments.ProxyCredential, $credential) | Should -BeTrue
  }

  It 'downloads through a proxy given by its address, with credentials: <Text>' -ForEach @(
    @{ Text = 'http://proxy.example.com:3128'; Expected = 'http://proxy.example.com:3128' }
    @{ Text = 'proxy.example.com:3128'; Expected = 'http://proxy.example.com:3128' }
    @{ Text = ' http://10.0.0.9:8080/ '; Expected = 'http://10.0.0.9:8080' }
  ) {
    $route = Get-RpaDownloadProxy $Text 'https://github.com/jb-n8n/n8n-nodes-rpa/releases/download/desktop-v0.3.0/rpa-windows-x64.zip'
    $route.Proxy | Should -BeExactly $Expected
    $route.Credentials | Should -BeTrue
    $route.Address | Should -BeTrue
  }

  It 'offers the proxy of the downloads credentials as the credential rule says: <Why>' -ForEach @(
    @{ Why = 'a proxy given by its address gets the credentials in Basic too'; Route = @{ Proxy = 'http://proxy.example.com:3128'; Credentials = $true; Address = $true }; Given = $true; Schemes = @('Negotiate', 'NTLM', 'Digest', 'Basic') }
    @{ Why = 'a proxy given by its address gets this account''s, in NTLM or Negotiate only'; Route = @{ Proxy = 'http://proxy.example.com:3128'; Credentials = $true; Address = $true }; Given = $false; Schemes = @('Negotiate', 'NTLM') }
    @{ Why = 'a proxy an https PAC file names never gets Basic'; Route = @{ Proxy = 'http://proxy.example.com:3128'; Credentials = $true; Address = $false }; Given = $true; Schemes = @('Negotiate', 'NTLM', 'Digest') }
    @{ Why = 'a proxy an http PAC file names gets nothing'; Route = @{ Proxy = 'http://proxy.example.com:3128'; Credentials = $false; Address = $false }; Given = $true; Schemes = @() }
  ) {
    $password = New-MadeUpPassword
    $credential = $null
    if ($Given) { $credential = New-Object Management.Automation.PSCredential ('CORP\bot', $password.Secure) }
    $cache = Get-RpaDownloadCredentials $Route $credential
    ($cache -is [Net.CredentialCache]) | Should -BeTrue
    foreach ($scheme in 'Basic', 'Digest', 'NTLM', 'Negotiate') {
      $got = $cache.GetCredential([Uri]'http://proxy.example.com:3128', $scheme)
      if ($Schemes -contains $scheme) {
        $got | Should -Not -BeNullOrEmpty
        if ($Given) { $got.Password | Should -BeExactly $password.Text } else { [object]::ReferenceEquals($got, [Net.CredentialCache]::DefaultNetworkCredentials) | Should -BeTrue }
      } else { $got | Should -BeNullOrEmpty }
    }
  }

  It 'refuses a -Proxy for the downloads that is <Why>, without saying what was in it' -ForEach @(
    @{ Why = 'an address with a password in it'; Text = 'http://bot:s3cr3tq@proxy.example.com:3128' }
    @{ Why = 'an https address'; Text = 'https://proxy.example.com:3128' }
    @{ Why = 'a SOCKS address'; Text = 'socks5://proxy.example.com:1080' }
    @{ Why = 'a URL with a space'; Text = 'http://proxy.example.com/a b.pac' }
    @{ Why = 'an address with a query'; Text = 'http://proxy.example.com:3128/?s3cr3tq' }
  ) {
    $message = try { Get-RpaDownloadProxy $Text 'https://github.com/'; $null } catch { $_.Exception.Message }
    $message | Should -BeLike '-Proxy takes *'
    $message | Should -Not -Match 's3cr3tq'
  }

  It 'stops when the PAC file cannot be fetched, naming it without its query, and never downloads another way' -Skip:($env:OS -ne 'Windows_NT') {
    $message = try { Get-RpaDownloadProxy 'http://127.0.0.1:1/proxy.pac?token=s3cr3tq' 'https://github.com/'; $null } catch { $_.Exception.Message }
    $message | Should -BeLike 'The PAC file http://127.0.0.1:1/proxy.pac could not be used for github.com (*'
    $message | Should -Not -Match 's3cr3tq'
  }

  It 'downloads through the proxy a PAC file names, with no credential when the file came over http' -Skip:($env:OS -ne 'Windows_NT') {
    if (-not ('RpaTestPacServer' -as [type])) {
      Add-Type -TypeDefinition @'
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
// Serves one PAC file over http on 127.0.0.1, to any number of requests, until the process ends.
public static class RpaTestPacServer {
  public static int Start(string script) {
    TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
    listener.Start();
    Thread thread = new Thread(() => {
      while (true) {
        using (TcpClient client = listener.AcceptTcpClient()) {
          NetworkStream stream = client.GetStream();
          byte[] buffer = new byte[8192];
          string head = "";
          while (!head.Contains("\r\n\r\n")) { int n = stream.Read(buffer, 0, buffer.Length); if (n <= 0) break; head += Encoding.ASCII.GetString(buffer, 0, n); }
          byte[] body = Encoding.ASCII.GetBytes(script);
          byte[] answer = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: application/x-ns-proxy-autoconfig\r\nContent-Length: " + body.Length + "\r\nConnection: close\r\n\r\n");
          stream.Write(answer, 0, answer.Length);
          stream.Write(body, 0, body.Length);
        }
      }
    });
    thread.IsBackground = true;
    thread.Start();
    return ((IPEndPoint)listener.LocalEndpoint).Port;
  }
}
'@
    }
    $port = [RpaTestPacServer]::Start('function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:3128; DIRECT"; }')
    $route = Get-RpaDownloadProxy ('http://127.0.0.1:{0}/proxy.pac' -f $port) 'https://github.com/jb-n8n/n8n-nodes-rpa/releases/download/desktop-v0.3.0/rpa-windows-x64.zip'
    $route.Proxy | Should -BeExactly 'http://127.0.0.1:3128'
    $route.Credentials | Should -BeFalse
    $route.Address | Should -BeFalse
  }

  It 'reads the SHA-256 at the start of a .sha256 file, and nothing else' {
    Get-RpaPublishedHash ('{0}  rpa-windows-x64.zip' -f ('AB' * 32)) | Should -BeExactly ('ab' * 32)
    Get-RpaPublishedHash ("{0} *rpa-windows-x64.zip`r`nmore" -f ('ab' * 32)) | Should -BeExactly ('ab' * 32)
    foreach ($bad in '', 'abc  rpa-windows-x64.zip', ('{0}0  rpa-windows-x64.zip' -f ('ab' * 32)), ('  {0}' -f ('ab' * 32)), ('g' * 64)) { Get-RpaPublishedHash $bad | Should -BeNullOrEmpty }
  }

  It 'gets the browser zip with -WithBrowser, or for an install that has the browser unless -NoBrowser, and says what -Zip then needs' {
    $both = '-WithBrowser and -NoBrowser cannot be used together: -WithBrowser adds the browser, -NoBrowser leaves it out or removes it. Choose one.'
    # -WithBrowser, -NoBrowser, -Zip, -BrowserZip, the install has the browser: Get, Refusal.
    foreach ($case in @(
        ,@($false, $false, '', '', $false, $false, $null)
        ,@($true, $false, '', '', $false, $true, $null)
        ,@($false, $false, '', '', $true, $true, $null)
        ,@($false, $true, '', '', $true, $false, $null)
        ,@($true, $true, '', '', $false, $false, $both)
        ,@($true, $false, 'C:\x.zip', 'C:\b.zip', $false, $true, $null)
        ,@($true, $false, 'C:\x.zip', '', $false, $true, '-Zip with -WithBrowser needs -BrowserZip <path>: the path of rpa-browser-windows-x64.zip, with its .sha256 file beside it.')
        ,@($false, $false, 'C:\x.zip', '', $true, $true, 'This install has the browser, so -Zip needs -BrowserZip <path> too: the path of rpa-browser-windows-x64.zip, with its .sha256 file beside it. Or remove the browser with -NoBrowser.')
        ,@($false, $true, 'C:\x.zip', '', $true, $false, $null)
        ,@($true, $false, '', 'C:\b.zip', $false, $true, '-BrowserZip goes with -Zip. Without -Zip, Get-Rpa.ps1 downloads the browser zip from the release.')
        ,@($false, $false, 'C:\x.zip', 'C:\b.zip', $false, $false, '-BrowserZip is for an install with the browser. Add -WithBrowser, or leave -BrowserZip out.')
      )) {
      $choice = Get-RpaBrowserChoice $case[0] $case[1] $case[2] $case[3] $case[4]
      "$($case[0..4] -join ' ') -> $($choice.Get) $($choice.Refusal)" | Should -BeExactly "$($case[0..4] -join ' ') -> $($case[5]) $($case[6])"
    }
  }

  # The last check before the installer starts, on the unpacked folder first, then on each folder above it. Both cases
  # here are refused at the folder itself, whatever the folders above the temporary folder allow.
  It 'on Windows: refuses an unpacked folder that other users can change, and one that is a junction' -Skip:($env:OS -ne 'Windows_NT') {
    $folder = Join-Path $script:GetRoot ('unpacked-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $folder | Out-Null
    & icacls.exe $folder /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
    $users = (New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-545').Translate([Security.Principal.NTAccount]).Value
    Get-RpaFolderRefusal $folder | Should -BeExactly ('{0} can be changed by {1}, so the installer is not started from it. Give that folder the access rules of C:\Program Files.' -f $folder, $users)
    $link = Join-Path $script:GetRoot ('link-' + [guid]::NewGuid().ToString('N'))
    $cmd = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
    & $cmd /d /c ('mklink /J "{0}" "{1}"' -f $link, $folder) | Out-Null
    try {
      Get-RpaFolderRefusal $link | Should -BeExactly ('{0} is a link or junction, so the installer is not started from it.' -f $link)
    } finally { & $cmd /d /c ('rd "{0}"' -f $link) | Out-Null }
  }

  Context 'the unpack' {
    It 'unpacks a zip whose SHA-256 is the one beside it into <root>\<version>, and says which version' {
      $zip = New-TestZip 'rpa-windows-x64.zip'
      $root = Join-Path $script:GetRoot 'ok'
      $result = Expand-RpaPackage $zip.Zip $zip.Sha '' '' $root $script:NoAttestation
      $result.Version | Should -BeExactly '0.3.0'
      $result.Hash | Should -BeExactly $zip.Hash
      $result.Package | Should -BeExactly (Join-Path (Join-Path $root '0.3.0') 'rpa-windows-x64')
      Join-Path $result.Package 'Install-Rpa.ps1' | Should -Exist
    }

    It 'with the version and the SHA-256 the release wrote into the script, needs the zip to have both' {
      $zip = New-TestZip 'rpa-windows-x64.zip'
      $root = Join-Path $script:GetRoot 'named'
      (Expand-RpaPackage $zip.Zip $zip.Sha $zip.Hash '0.3.0' $root $script:NoAttestation).Version | Should -BeExactly '0.3.0'
      $root = Join-Path $script:GetRoot 'named-other'
      { Expand-RpaPackage $zip.Zip $zip.Sha $script:Other '0.3.0' $root $script:NoAttestation } | Should -Throw -ExpectedMessage ("The SHA-256 of $($zip.Zip) is $($zip.Hash), and this Get-Rpa.ps1 of release 0.3.0 names $($script:Other). Nothing was unpacked: do not use this zip.")
      Test-Path -LiteralPath $root | Should -BeFalse
      { Expand-RpaPackage $zip.Zip $zip.Sha '' '0.4.0' $root $script:NoAttestation } | Should -Throw -ExpectedMessage ("$($zip.Zip) holds version 0.3.0, and this Get-Rpa.ps1 is for version 0.4.0. Nothing was unpacked.")
      Test-Path -LiteralPath $root | Should -BeFalse
    }

    It 'stops before anything is unpacked when <Why>' -ForEach @(
      @{ Why = 'the SHA-256 differs from the one beside the zip'; Sha256 = 'cd' * 32; Entries = @(); Expected = 'The SHA-256 of {0} is {1}, and {2} says {3}: the zip is not the file published beside it. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'the .sha256 file holds no SHA-256'; Sha256 = 'not-a-hash'; Entries = @(); Expected = '{2} does not start with a SHA-256 (64 hexadecimal digits). Nothing was unpacked.' }
      @{ Why = 'an entry is outside the package folder'; Sha256 = ''; Entries = @('rpa-windows-x64/../../evil.ps1'); Expected = '{0} holds rpa-windows-x64/../../evil.ps1, which is not inside rpa-windows-x64\. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'an entry is beside the package folder'; Sha256 = ''; Entries = @('evil.ps1'); Expected = '{0} holds evil.ps1, which is not inside rpa-windows-x64\. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'an entry names a drive'; Sha256 = ''; Entries = @('rpa-windows-x64/C:evil.ps1'); Expected = '{0} holds rpa-windows-x64/C:evil.ps1, which is not inside rpa-windows-x64\. Nothing was unpacked: do not use this zip.' }
    ) {
      $zip = New-TestZip 'rpa-windows-x64.zip' -Entries $Entries -Sha256 $Sha256
      $root = Join-Path $script:GetRoot ('stop-' + [guid]::NewGuid().ToString('N'))
      { Expand-RpaPackage $zip.Zip $zip.Sha '' '' $root $script:NoAttestation } | Should -Throw -ExpectedMessage ($Expected -f $zip.Zip, $zip.Hash, $zip.Sha, $Sha256)
      Test-Path -LiteralPath $root | Should -BeFalse
    }

    It 'stops before anything is unpacked when the attestation check refuses, and gives that check the version and the zip' {
      $zip = New-TestZip 'rpa-windows-x64.zip'
      $root = Join-Path $script:GetRoot 'attest'
      $script:Asked = $null
      $refuse = { param($Zip, $Version) $script:Asked = '{0} {1}' -f $Zip, $Version; 'made-up refusal.' }
      { Expand-RpaPackage $zip.Zip $zip.Sha '' '' $root $refuse } | Should -Throw -ExpectedMessage 'made-up refusal. Nothing was unpacked.'
      $script:Asked | Should -BeExactly ('{0} 0.3.0' -f $zip.Zip)
      Test-Path -LiteralPath $root | Should -BeFalse
    }

    It 'does not unpack into a folder that is there already: of the same zip, it says to install from it; else that it holds another build' {
      $zip = New-TestZip 'rpa-windows-x64.zip'
      $root = Join-Path $script:GetRoot 'there'
      New-Item -ItemType Directory -Path (Join-Path $root '0.3.0') | Out-Null
      $folder = Join-Path $root '0.3.0'
      $record = Join-Path $folder 'rpa-windows-x64.zip.sha256'
      # No record of the zip it came from (a Get-Rpa.ps1 from before the release, or by hand): maybe another build.
      { Expand-RpaPackage $zip.Zip $zip.Sha '' '' $root $script:NoAttestation } | Should -Throw -ExpectedMessage ("$folder holds a package of version 0.3.0 with no record of the zip it was unpacked from ($record), so it may be another build than $($zip.Zip): remove $folder first, then run this again. Nothing was unpacked.")
      @(Get-ChildItem -LiteralPath $folder).Count | Should -Be 0
      [IO.File]::WriteAllText($record, ('{0}  rpa-windows-x64.zip' -f $script:Other))
      { Expand-RpaPackage $zip.Zip $zip.Sha '' '' $root $script:NoAttestation } | Should -Throw -ExpectedMessage ("$folder holds another build of version 0.3.0: it was unpacked from a zip whose SHA-256 is $($script:Other), not $($zip.Hash), the SHA-256 of $($zip.Zip). Remove $folder first, then run this again. Nothing was unpacked.")
      [IO.File]::WriteAllText($record, ('{0}  rpa-windows-x64.zip' -f $zip.Hash))
      { Expand-RpaPackage $zip.Zip $zip.Sha '' '' $root $script:NoAttestation } | Should -Throw -ExpectedMessage ("$folder exists already. To install from it, run $(Join-Path (Join-Path $folder 'rpa-windows-x64') 'Install-Rpa.ps1') with the same parameters; to unpack again, remove $folder first.")
      @(Get-ChildItem -LiteralPath $folder | ForEach-Object { $_.Name }) | Should -BeExactly @('rpa-windows-x64.zip.sha256')
    }

    It 'records the SHA-256 of the zip it unpacked beside the package, as a .sha256 file reads' {
      $zip = New-TestZip 'rpa-windows-x64.zip'
      $root = Join-Path $script:GetRoot 'recorded'
      $result = Expand-RpaPackage $zip.Zip $zip.Sha '' '' $root $script:NoAttestation
      $record = Join-Path (Join-Path $root '0.3.0') 'rpa-windows-x64.zip.sha256'
      [IO.File]::ReadAllText($record) | Should -BeExactly ('{0}  rpa-windows-x64.zip' -f $zip.Hash)
      Get-RpaUnpackedHash (Split-Path -Parent $result.Package) | Should -BeExactly $zip.Hash
      Get-RpaOtherBuild (Split-Path -Parent $result.Package) '0.3.0' $zip.Hash 'the zip' | Should -BeNullOrEmpty
    }

    It 'says when the package folder of the release holds another build: <Why>' -ForEach @(
      @{ Why = 'no record'; RecordHash = $null; Expected = '{0} holds a package of version 0.3.0 with no record of the zip it was unpacked from ({1}), so it may be another build than the zip this Get-Rpa.ps1 of release 0.3.0 names: remove {0} first, then run this again. Nothing was unpacked.' }
      @{ Why = 'another SHA-256'; RecordHash = 'cd' * 32; Expected = '{0} holds another build of version 0.3.0: it was unpacked from a zip whose SHA-256 is {2}, not {3}, the SHA-256 of the zip this Get-Rpa.ps1 of release 0.3.0 names. Remove {0} first, then run this again. Nothing was unpacked.' }
      @{ Why = 'a record that is not a SHA-256'; RecordHash = 'not-a-hash'; Expected = '{0} holds a package of version 0.3.0 with no record of the zip it was unpacked from ({1}), so it may be another build than the zip this Get-Rpa.ps1 of release 0.3.0 names: remove {0} first, then run this again. Nothing was unpacked.' }
    ) {
      $folder = Join-Path (Join-Path $script:GetRoot ('other-' + [guid]::NewGuid().ToString('N'))) '0.3.0'
      New-Item -ItemType Directory -Path $folder | Out-Null
      $recordFile = Join-Path $folder 'rpa-windows-x64.zip.sha256'
      if ($RecordHash) { [IO.File]::WriteAllText($recordFile, ('{0}  rpa-windows-x64.zip' -f $RecordHash)) }
      Get-RpaOtherBuild $folder '0.3.0' $script:Other 'the zip this Get-Rpa.ps1 of release 0.3.0 names' | Should -BeExactly ($Expected -f $folder, $recordFile, $RecordHash, $script:Other)
    }

    It 'the script checks the package folder of the release against the SHA-256 it names before it uses that folder' {
      $source = Get-Content -Raw -LiteralPath $script:GetRpa
      $check = $source.IndexOf("`$other = Get-RpaOtherBuild `$folder `$Version `$PackageSha256 ('the zip this Get-Rpa.ps1 of release {0} names' -f `$Version)")
      $check | Should -BeGreaterThan 0
      $check | Should -BeLessThan $source.IndexOf('if (-not $WithBrowser) { Stop-Rpa')
      $source | Should -Match ([regex]::Escape('if ($other) { Stop-Rpa $other }'))
    }

    It 'hashes and unpacks the zip through one handle that nobody can write through meanwhile' {
      $zip = New-TestZip 'rpa-windows-x64.zip'
      $root = Join-Path $script:GetRoot 'held'
      $swap = { param($Zip, $Version) try { [IO.File]::OpenWrite($Zip).Dispose(); 'the zip could be opened for writing.' } catch { $null } }
      if ($env:OS -eq 'Windows_NT') { (Expand-RpaPackage $zip.Zip $zip.Sha '' '' $root $swap).Version | Should -BeExactly '0.3.0' }
      $source = Get-Content -Raw -LiteralPath $script:GetRpa
      $source | Should -Match ([regex]::Escape("[IO.File]::Open(`$ZipPath, 'Open', 'Read', 'Read')"))
    }

    It 'with the browser zip, unpacks it into the package folder, and asks the attestation of each zip by its name' {
      $zip = New-TestZip 'rpa-windows-x64.zip'
      $browser = New-TestBrowserZip
      $root = Join-Path $script:GetRoot 'browser-ok'
      $script:Asked = @()
      $record = { param($Zip, $Version, $Named, $Name) $script:Asked += '{0} {1} {2} {3}' -f $Zip, $Version, $Named, $Name; $null }
      $spec = $browser.Spec
      $spec.Named = $browser.Hash
      $result = Expand-RpaPackage $zip.Zip $zip.Sha '' '' $root $record $spec
      $result.BrowserHash | Should -BeExactly $browser.Hash
      Join-Path $result.Package 'Install-Rpa.ps1' | Should -Exist
      Join-Path (Join-Path $result.Package 'browser') 'node.exe' | Should -Exist
      Join-Path (Join-Path $result.Package 'scripts') 'start-browser.ps1' | Should -Exist
      $script:Asked | Should -BeExactly @(('{0} 0.3.0 False rpa-windows-x64.zip' -f $zip.Zip), ('{0} 0.3.0 True rpa-browser-windows-x64.zip' -f $browser.Zip))
    }

    It 'stops before anything is unpacked when the browser zip <Why>' -ForEach @(
      @{ Why = 'has another SHA-256 than the one beside it'; Version = '0.3.0'; Sha256 = 'cd' * 32; Entries = @(); Named = ''; Expected = 'The SHA-256 of {0} is {1}, and {2} says {3}: the zip is not the file published beside it. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'has another SHA-256 than the one the script names'; Version = '0.3.0'; Sha256 = ''; Entries = @(); Named = 'ab' * 32; Expected = 'The SHA-256 of {0} is {1}, and this Get-Rpa.ps1 of release 0.3.0 names {4}. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'holds an entry outside browser\'; Version = '0.3.0'; Sha256 = ''; Entries = @('scripts/start-runner.ps1'); Named = ''; Expected = '{0} holds scripts/start-runner.ps1, which is not inside browser\ nor scripts\start-browser.ps1. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'holds an entry that climbs out'; Version = '0.3.0'; Sha256 = ''; Entries = @('browser/../../evil.ps1'); Named = ''; Expected = '{0} holds browser/../../evil.ps1, which is not inside browser\ nor scripts\start-browser.ps1. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'is of another version'; Version = '0.2.0'; Sha256 = ''; Entries = @(); Named = ''; Expected = '{0} holds the browser of version 0.2.0, and {5} is version 0.3.0. Nothing was unpacked.' }
    ) {
      $zip = New-TestZip 'rpa-windows-x64.zip'
      $browser = New-TestBrowserZip -Version $Version -Entries $Entries -Sha256 $Sha256
      $spec = $browser.Spec
      $spec.Named = $Named
      $root = Join-Path $script:GetRoot ('browser-stop-' + [guid]::NewGuid().ToString('N'))
      { Expand-RpaPackage $zip.Zip $zip.Sha '' '0.3.0' $root $script:NoAttestation $spec } | Should -Throw -ExpectedMessage ($Expected -f $browser.Zip, $browser.Hash, $browser.Sha, $Sha256, $Named, $zip.Zip)
      Test-Path -LiteralPath $root | Should -BeFalse
    }

    It 'stops before anything is unpacked when the attestation check refuses the browser zip' {
      $zip = New-TestZip 'rpa-windows-x64.zip'
      $browser = New-TestBrowserZip
      $root = Join-Path $script:GetRoot 'browser-attest'
      $refuse = { param($Zip, $Version, $Named, $Name) if ($Name -eq 'rpa-browser-windows-x64.zip') { 'made-up refusal.' } }
      { Expand-RpaPackage $zip.Zip $zip.Sha '' '' $root $refuse $browser.Spec } | Should -Throw -ExpectedMessage 'made-up refusal. Nothing was unpacked.'
      Test-Path -LiteralPath $root | Should -BeFalse
    }
  }

  # -WithBrowser when <root>\<version> is there already: only the browser zip, into the package unpacked earlier.
  Context 'the browser added to a package unpacked earlier' {
    BeforeAll {
      # <root>\<version>\rpa-windows-x64 as Expand-RpaPackage leaves it without the browser (VERSION -Version, or none
      # with $null), and the files -Files adds.
      function New-TestUnpacked([AllowNull()][string]$Version = '0.3.0', [string[]]$Files = @()) {
        $folder = Join-Path (Join-Path $script:GetRoot ('unpacked-' + [guid]::NewGuid().ToString('N'))) '0.3.0'
        $package = Join-Path $folder 'rpa-windows-x64'
        New-Item -ItemType Directory -Path $package | Out-Null
        [IO.File]::WriteAllText((Join-Path $package 'Install-Rpa.ps1'), "'made up'")
        if ($Version) { [IO.File]::WriteAllText((Join-Path $package 'VERSION'), $Version + "`r`n") }
        foreach ($file in $Files) {
          $path = Join-Path $package $file
          New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
          [IO.File]::WriteAllText($path, "'made up'")
        }
        @{ Folder = $folder; Package = $package }
      }
      # What the folder check was asked about; it finds nobody.
      $script:Judged = @()
      $script:NobodyElse = { param($Path) $script:Judged += $Path; $null }
      function Get-TestBrowserFiles([string]$Package) { @('browser', 'scripts') | Where-Object { Test-Path -LiteralPath (Join-Path $Package $_) } }
    }

    It 'unpacks only the browser zip into the package folder, after the folder check on it and on the version folder, and asks the attestation by its name' {
      $unpacked = New-TestUnpacked
      $browser = New-TestBrowserZip
      $spec = $browser.Spec
      $spec.Named = $browser.Hash
      $script:Asked = @()
      $record = { param($Zip, $Version, $Named, $Name) $script:Asked += '{0} {1} {2} {3}' -f $Zip, $Version, $Named, $Name; $null }
      $script:Judged = @()
      $result = Add-RpaBrowser $unpacked.Folder '0.3.0' $record $spec $script:NobodyElse
      $result.Version | Should -BeExactly '0.3.0'
      $result.BrowserHash | Should -BeExactly $browser.Hash
      $result.Package | Should -BeExactly $unpacked.Package
      Join-Path (Join-Path $unpacked.Package 'browser') 'node.exe' | Should -Exist
      Join-Path (Join-Path $unpacked.Package 'scripts') 'start-browser.ps1' | Should -Exist
      Join-Path $unpacked.Package 'Install-Rpa.ps1' | Should -Exist
      $script:Asked | Should -BeExactly @(('{0} 0.3.0 True rpa-browser-windows-x64.zip' -f $browser.Zip))
      $script:Judged | Should -BeExactly @($unpacked.Package, $unpacked.Folder)
    }

    It 'unpacks nothing into a folder that <Why>' -ForEach @(
      @{ Why = 'holds the package of another version'; Version = '0.2.0'; Files = @(); Expected = '{0} does not hold the package of version 0.3.0 ({2}), so the browser is not added to it: to unpack again, remove {0} first. Nothing was unpacked.' }
      @{ Why = 'holds no package version'; Version = $null; Files = @(); Expected = '{0} does not hold the package of version 0.3.0 ({2}), so the browser is not added to it: to unpack again, remove {0} first. Nothing was unpacked.' }
      @{ Why = 'has the browser already'; Version = '0.3.0'; Files = @('browser/VERSION'); Expected = '{1} has the browser already. To install from it, run {3} with the same parameters; to unpack again, remove {0} first.' }
      @{ Why = 'has the browser''s start script already'; Version = '0.3.0'; Files = @('scripts/start-browser.ps1'); Expected = '{1} has the browser already. To install from it, run {3} with the same parameters; to unpack again, remove {0} first.' }
    ) {
      $unpacked = New-TestUnpacked -Version $Version -Files $Files
      $before = @(Get-ChildItem -LiteralPath $unpacked.Package -Recurse -Force | ForEach-Object { $_.FullName })
      $browser = New-TestBrowserZip
      $expected = $Expected -f $unpacked.Folder, $unpacked.Package, (Join-Path $unpacked.Package 'VERSION'), (Join-Path $unpacked.Package 'Install-Rpa.ps1')
      { Add-RpaBrowser $unpacked.Folder '0.3.0' $script:NoAttestation $browser.Spec $script:NobodyElse } | Should -Throw -ExpectedMessage $expected
      @(Get-ChildItem -LiteralPath $unpacked.Package -Recurse -Force | ForEach-Object { $_.FullName }) | Should -BeExactly $before
    }

    It 'unpacks nothing into a folder the folder check refuses, and says why' {
      $unpacked = New-TestUnpacked
      $browser = New-TestBrowserZip
      $refuse = { param($Path) if ($Path -eq $unpacked.Folder) { 'made-up: others can change it.' } }.GetNewClosure()
      { Add-RpaBrowser $unpacked.Folder '0.3.0' $script:NoAttestation $browser.Spec $refuse } | Should -Throw -ExpectedMessage 'made-up: others can change it. Nothing was unpacked.'
      Get-TestBrowserFiles $unpacked.Package | Should -BeNullOrEmpty
    }

    It 'judges the folder with Get-RpaFolderRefusal unless told otherwise' {
      $ast = [Management.Automation.Language.Parser]::ParseFile($script:GetRpa, [ref]$null, [ref]$null)
      $function = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Add-RpaBrowser' }, $false)
      $judge = @($function.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'Judge' })
      $judge[0].DefaultValue.Extent.Text | Should -BeExactly '{ param($Path) Get-RpaFolderRefusal $Path }'
    }

    It 'unpacks nothing when the browser zip <Why>' -ForEach @(
      @{ Why = 'has another SHA-256 than the one beside it'; Version = '0.3.0'; Sha256 = 'cd' * 32; Entries = @(); Named = ''; Expected = 'The SHA-256 of {0} is {1}, and {2} says {3}: the zip is not the file published beside it. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'has another SHA-256 than the one the script names'; Version = '0.3.0'; Sha256 = ''; Entries = @(); Named = 'ab' * 32; Expected = 'The SHA-256 of {0} is {1}, and this Get-Rpa.ps1 of release 0.3.0 names {4}. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'holds an entry outside browser\'; Version = '0.3.0'; Sha256 = ''; Entries = @('scripts/start-runner.ps1'); Named = ''; Expected = '{0} holds scripts/start-runner.ps1, which is not inside browser\ nor scripts\start-browser.ps1. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'holds an entry that climbs out'; Version = '0.3.0'; Sha256 = ''; Entries = @('browser/../../evil.ps1'); Named = ''; Expected = '{0} holds browser/../../evil.ps1, which is not inside browser\ nor scripts\start-browser.ps1. Nothing was unpacked: do not use this zip.' }
      @{ Why = 'is of another version'; Version = '0.2.0'; Sha256 = ''; Entries = @(); Named = ''; Expected = '{0} holds the browser of version 0.2.0, and {5} is version 0.3.0. Nothing was unpacked.' }
    ) {
      $unpacked = New-TestUnpacked
      $browser = New-TestBrowserZip -Version $Version -Entries $Entries -Sha256 $Sha256
      $spec = $browser.Spec
      $spec.Named = $Named
      { Add-RpaBrowser $unpacked.Folder '0.3.0' $script:NoAttestation $spec $script:NobodyElse } | Should -Throw -ExpectedMessage ($Expected -f $browser.Zip, $browser.Hash, $browser.Sha, $Sha256, $Named, $unpacked.Package)
      Get-TestBrowserFiles $unpacked.Package | Should -BeNullOrEmpty
    }

    It 'unpacks nothing when the attestation check refuses the browser zip' {
      $unpacked = New-TestUnpacked
      $browser = New-TestBrowserZip
      $refuse = { param($Zip, $Version, $Named, $Name) if ($Name -eq 'rpa-browser-windows-x64.zip') { 'made-up refusal.' } }
      { Add-RpaBrowser $unpacked.Folder '0.3.0' $refuse $browser.Spec $script:NobodyElse } | Should -Throw -ExpectedMessage 'made-up refusal. Nothing was unpacked.'
      Get-TestBrowserFiles $unpacked.Package | Should -BeNullOrEmpty
    }

    # The script itself (it needs an administrator Windows PowerShell): the version folder there already is left as it
    # is without -WithBrowser; with it, only the browser zip is downloaded or read, and Add-RpaBrowser unpacks it.
    It 'uses Add-RpaBrowser for -WithBrowser and a version folder that is there already, and nothing else changes for that folder' {
      $source = Get-Content -Raw -LiteralPath $script:GetRpa
      $source | Should -Match ([regex]::Escape("if (-not `$WithBrowser) { Stop-Rpa ('{0} exists already. To install from it, run {1} with the same parameters; to unpack again, remove {0} first.' -f `$folder, (Join-Path (Join-Path `$folder `$PackageName) 'Install-Rpa.ps1')) }"))
      $source | Should -Match ([regex]::Escape("try { `$unpacked = Add-RpaBrowser (Join-Path `$root `$Version) `$Version `$attest `$browserSpec }"))
      # The package zip is neither downloaded nor read then: its download and its -Zip checks wait for -not $adding.
      $adding = $source.IndexOf('if (-not $adding) {')
      $adding | Should -BeGreaterThan 0
      $source.IndexOf('if (-not $adding) {', $adding + 1) | Should -BeGreaterThan 0
      $source.IndexOf('if (-not $adding) {') | Should -BeLessThan $source.IndexOf('$zipPath = Get-RpaTypedPath $Zip')
      $source.LastIndexOf('if (-not $adding) {') | Should -BeLessThan $source.IndexOf("-OutFile `$zipPath")
    }

    # A version folder there already stops it without -WithBrowser, with nothing checked: the line that the browser zip of
    # an install with the browser is checked and unpacked too is said only after those stops.
    It 'says that it gets the browser zip for an install with the browser only after a version folder there already has stopped it' {
      $source = Get-Content -Raw -LiteralPath $script:GetRpa
      $line = $source.IndexOf("Write-Host 'This install has the browser, so its zip is checked and unpacked too")
      $line | Should -BeGreaterThan 0
      $source.IndexOf("Write-Host 'This install has the browser, so its zip", $line + 1) | Should -Be -1
      $line | Should -BeGreaterThan $source.IndexOf('if ($other) { Stop-Rpa $other }')
      $line | Should -BeGreaterThan $source.IndexOf('if (-not $WithBrowser) { Stop-Rpa')
      $line | Should -BeLessThan $source.IndexOf('if ($Zip) {')
    }
  }

  # A stand-in for gh.exe: exit codes for "auth status" and "attestation verify" from RPA_FAKE_AUTH and RPA_FAKE_VERIFY,
  # and each call written to RPA_FAKE_LOG.
  Context 'the build attestation' {
    BeforeAll {
      $script:FakeGh = Join-Path $script:GetRoot 'gh.exe'
      $script:GhLog = Join-Path $script:GetRoot 'gh.log'
      if ($env:OS -eq 'Windows_NT') {
        Add-Type -OutputType ConsoleApplication -OutputAssembly $script:FakeGh -TypeDefinition @'
using System;
public static class Program {
  public static int Main(string[] args) {
    System.IO.File.AppendAllText(Environment.GetEnvironmentVariable("RPA_FAKE_LOG"), string.Join(" ", args) + "\n");
    if (args.Length > 0 && args[0] == "auth") return int.Parse(Environment.GetEnvironmentVariable("RPA_FAKE_AUTH"));
    Console.WriteLine("made-up verify output");
    return int.Parse(Environment.GetEnvironmentVariable("RPA_FAKE_VERIFY"));
  }
}
'@
      } else {
        [IO.File]::WriteAllText($script:FakeGh, "#!/bin/sh`nprintf '%s\n' `"`$*`" >> `"`$RPA_FAKE_LOG`"`nif [ `"`$1`" = auth ]; then exit `$RPA_FAKE_AUTH; fi`necho made-up verify output`nexit `$RPA_FAKE_VERIFY`n")
        & chmod +x $script:FakeGh
      }
      $env:RPA_FAKE_LOG = $script:GhLog
      $script:Command = 'gh attestation verify rpa-windows-x64.zip --repo jb-n8n/n8n-nodes-rpa --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/desktop-release.yml --source-ref refs/tags/desktop-v0.3.0'
      function Set-FakeGh([int]$Auth, [int]$Verify) { $env:RPA_FAKE_AUTH = "$Auth"; $env:RPA_FAKE_VERIFY = "$Verify"; Remove-Item -LiteralPath $script:GhLog -ErrorAction SilentlyContinue }
      function Get-GhCalls { if (Test-Path -LiteralPath $script:GhLog) { @(Get-Content -LiteralPath $script:GhLog) } else { @() } }
    }
    AfterAll { Remove-Item -LiteralPath env:RPA_FAKE_LOG, env:RPA_FAKE_AUTH, env:RPA_FAKE_VERIFY -ErrorAction SilentlyContinue }

    It 'without the GitHub CLI goes on, and says in two lines that the attestation was NOT checked, and how to check it' {
      $missing = Join-Path $script:GetRoot 'no-gh.exe'
      Get-RpaGhState $missing | Should -BeExactly 'missing'
      $result = Test-RpaAttestation $missing 'missing' 'C:\x\rpa-windows-x64.zip' '0.3.0' $false
      $result.Refusal | Should -BeNullOrEmpty
      $result.Line | Should -BeExactly @("The build attestation of rpa-windows-x64.zip was NOT checked: the GitHub CLI is not installed here ($missing). To check it on a machine with gh:", "  $($script:Command)")
    }

    It 'with a GitHub CLI that is not signed in goes on the same way, and does not ask it to verify' {
      Set-FakeGh 1 0
      Get-RpaGhState $script:FakeGh | Should -BeExactly 'signed out'
      $result = Test-RpaAttestation $script:FakeGh 'signed out' 'C:\x\rpa-windows-x64.zip' '0.3.0' $false
      $result.Refusal | Should -BeNullOrEmpty
      $result.Line | Should -BeExactly @('The build attestation of rpa-windows-x64.zip was NOT checked: the GitHub CLI here is not signed in (gh auth status). To check it on a machine with gh:', "  $($script:Command)")
      Get-GhCalls | Should -BeExactly @('auth status')
    }

    It 'with a signed-in GitHub CLI checks it: accepted goes on, refused stops, with and without -RequireAttestation' {
      Set-FakeGh 0 0
      Get-RpaGhState $script:FakeGh | Should -BeExactly 'ready'
      foreach ($require in $false, $true) {
        $result = Test-RpaAttestation $script:FakeGh 'ready' 'C:\x\rpa-windows-x64.zip' '0.3.0' $require
        $result.Refusal | Should -BeNullOrEmpty
        $result.Line | Should -BeExactly 'The attestation: gh accepted it (desktop-release.yml of jb-n8n/n8n-nodes-rpa, tag desktop-v0.3.0).'
      }
      (Get-GhCalls)[-1] | Should -BeExactly 'attestation verify C:\x\rpa-windows-x64.zip --repo jb-n8n/n8n-nodes-rpa --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/desktop-release.yml --source-ref refs/tags/desktop-v0.3.0'
      Set-FakeGh 0 1
      foreach ($require in $false, $true) {
        (Test-RpaAttestation $script:FakeGh 'ready' 'C:\x\rpa-windows-x64.zip' '0.3.0' $require).Refusal | Should -BeExactly 'gh attestation verify did not accept C:\x\rpa-windows-x64.zip (exit code 1): made-up verify output'
      }
    }

    It 'with -RequireAttestation stops when the GitHub CLI is <State>, without asking it to verify' -ForEach @(
      @{ State = 'missing'; Reason = 'the GitHub CLI is not installed here ({0})' }
      @{ State = 'signed out'; Reason = 'the GitHub CLI here is not signed in (gh auth status)' }
    ) {
      Set-FakeGh 1 0
      $result = Test-RpaAttestation $script:FakeGh $State 'C:\x\rpa-windows-x64.zip' '0.3.0' $true
      $result.Refusal | Should -BeExactly ('-RequireAttestation: the build attestation cannot be checked: {0}. Install the GitHub CLI here and sign it in (gh auth login), then run this again.' -f ($Reason -f $script:FakeGh))
      @(Get-GhCalls | Where-Object { $_ -like 'attestation*' }).Count | Should -Be 0
    }

    # A copy that names no SHA-256 (the repository's own, with -Zip) has only the .sha256 file beside the zip, which
    # comes from the same place: the attestation is then what ties the zip to a release.
    It 'without a named SHA-256 stops when the GitHub CLI is <State>, says why and what to do, and does not ask it to verify' -ForEach @(
      @{ State = 'missing'; Reason = 'the GitHub CLI is not installed here ({0})' }
      @{ State = 'signed out'; Reason = 'the GitHub CLI here is not signed in (gh auth status)' }
    ) {
      Set-FakeGh 1 0
      $result = Test-RpaAttestation $script:FakeGh $State 'C:\x\rpa-windows-x64.zip' '0.3.0' $false $false
      $result.Refusal | Should -BeExactly ('This Get-Rpa.ps1 names no SHA-256 for the zip: it was not published with a release, so only the build attestation ties the zip to one, and it cannot be checked: {0}. Use the Get-Rpa.ps1 published with the release, or install the GitHub CLI here and sign it in (gh auth login).' -f ($Reason -f $script:FakeGh))
      $result.Line | Should -BeNullOrEmpty
      @(Get-GhCalls | Where-Object { $_ -like 'attestation*' }).Count | Should -Be 0
    }

    It 'checks the attestation of a pre-release for the tag of its own version' {
      Set-FakeGh 0 0
      Get-RpaGhState $script:FakeGh | Should -BeExactly 'ready'
      $result = Test-RpaAttestation $script:FakeGh 'ready' 'C:\x\rpa-windows-x64.zip' '0.3.0-beta.1' $false
      $result.Refusal | Should -BeNullOrEmpty
      $result.Line | Should -BeExactly 'The attestation: gh accepted it (desktop-release.yml of jb-n8n/n8n-nodes-rpa, tag desktop-v0.3.0-beta.1).'
      @(Get-GhCalls) | Should -Contain 'attestation verify C:\x\rpa-windows-x64.zip --repo jb-n8n/n8n-nodes-rpa --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/desktop-release.yml --source-ref refs/tags/desktop-v0.3.0-beta.1'
    }

    It 'without a named SHA-256 goes on when a signed-in GitHub CLI accepts the attestation, and stops when it refuses' {
      Set-FakeGh 0 0
      (Test-RpaAttestation $script:FakeGh 'ready' 'C:\x\rpa-windows-x64.zip' '0.3.0' $false $false).Line | Should -BeExactly 'The attestation: gh accepted it (desktop-release.yml of jb-n8n/n8n-nodes-rpa, tag desktop-v0.3.0).'
      Set-FakeGh 0 1
      (Test-RpaAttestation $script:FakeGh 'ready' 'C:\x\rpa-windows-x64.zip' '0.3.0' $false $false).Refusal | Should -BeExactly 'gh attestation verify did not accept C:\x\rpa-windows-x64.zip (exit code 1): made-up verify output'
    }

    It 'asks for the attestation when the script names no SHA-256, for each zip' {
      $source = Get-Content -Raw -LiteralPath $script:GetRpa
      $source | Should -Match ([regex]::Escape("Test-RpaAttestation `$gh `$ghState '' `$Version ([bool]`$RequireAttestation) ([bool]`$PackageSha256)"))
      $source | Should -Match ([regex]::Escape("Test-RpaAttestation `$gh `$ghState '' `$Version ([bool]`$RequireAttestation) ([bool]`$BrowserPackageSha256) (`$BrowserPackageName + '.zip')"))
      $source | Should -Match ([regex]::Escape("@{ ZipPath = `$browserZipPath; ShaPath = `$browserZipPath + '.sha256'; Named = `$BrowserPackageSha256 }"))
    }

    It 'names the browser zip in the command that checks its attestation elsewhere' {
      $result = Test-RpaAttestation 'C:\no-gh.exe' 'missing' 'C:\x\rpa-browser-windows-x64.zip' '0.3.0' $false $true 'rpa-browser-windows-x64.zip'
      $result.Line[0] | Should -Match ([regex]::Escape('The build attestation of rpa-browser-windows-x64.zip was NOT checked: '))
      $result.Line[1] | Should -Match ([regex]::Escape('  gh attestation verify rpa-browser-windows-x64.zip --repo jb-n8n/n8n-nodes-rpa'))
    }

    It 'stops before the download when -RequireAttestation cannot be met, and otherwise checks before the unpack' {
      $source = Get-Content -Raw -LiteralPath $script:GetRpa
      $source | Should -Match ([regex]::Escape("`$ghState = Get-RpaGhState `$gh"))
      $source.IndexOf('$early = Test-RpaAttestation') | Should -BeLessThan $source.IndexOf('Invoke-WebRequest')
    }
  }

  Context 'Stage.ps1' {
    BeforeAll {
      $script:Stage = Join-Path (Join-Path $script:InstallerDir 'build') 'Stage.ps1'
      $ast = [Management.Automation.Language.Parser]::ParseFile($script:Stage, [ref]$null, [ref]$null)
      foreach ($name in 'Get-ReleaseGetRpa', 'Read-DesktopVersion', 'Get-NuGetComponents', 'Get-LicenseFiles', 'Get-ListWithout', 'Get-NoticesIndex', 'Get-NoticesSection', 'Get-PackageNotices') {
        $function = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false))
        if ($function.Count -ne 1) { throw "Stage.ps1 defines no function $name" }
        . ([scriptblock]::Create($function[0].Extent.Text))
      }
      # The repository's THIRD-PARTY-NOTICES.md, and the headings of the two packages' sections in it.
      $script:Notices = (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir '../../THIRD-PARTY-NOTICES.md')) -replace "`r`n", "`n"
      $script:PackageHeading = 'The Windows package (`rpa-windows-x64.zip`)'
      $script:BrowserHeading = 'The browser package (`rpa-browser-windows-x64.zip`)'

      # A project.assets.json as a restore for win-x64 writes it: the packages, each with the files it brings for
      # win-x64, a project reference, and the packs the publish downloads ('<name> <version range>').
      function New-TestAssets([string]$Path, [string[]]$NuGet, [hashtable]$Packages, [string[]]$Packs, [string]$Target = 'net8.0-windows7.0/win-x64') {
        $libraries = @{ 'Rpa.Runner.Core/1.0.0' = @{ type = 'project'; path = '../Rpa.Runner.Core/Rpa.Runner.Core.csproj' } }
        $entries = @{ 'Rpa.Runner.Core/1.0.0' = @{ type = 'project'; runtime = @{ 'bin/placeholder/Rpa.Runner.Core.dll' = @{} } } }
        foreach ($key in $Packages.Keys) {
          $libraries[$key] = @{ type = 'package'; path = $key.ToLowerInvariant() }
          $runtime = @{}
          foreach ($file in $Packages[$key]) { $runtime[$file] = @{} }
          $entries[$key] = @{ type = 'package'; runtime = $runtime }
        }
        $folders = [ordered]@{}
        foreach ($folder in $NuGet) { $folders[$folder + '/'] = @{} }
        $download = @($Packs | ForEach-Object { $packName, $range = $_ -split ' ', 2; @{ name = $packName; version = $range } })
        $assets = @{
          version        = 3
          targets        = @{ 'net8.0-windows7.0' = @{}; $Target = $entries }
          libraries      = $libraries
          packageFolders = $folders
          project        = @{ frameworks = @{ 'net8.0-windows7.0' = @{ downloadDependencies = $download } } }
        }
        [IO.File]::WriteAllText($Path, ($assets | ConvertTo-Json -Depth 10))
      }
    }

    It 'writes the version and the SHA-256 of each zip into the Get-Rpa.ps1 it publishes, and changes nothing else' {
      $source = Get-Content -Raw -LiteralPath $script:GetRpa
      $hash = 'ab' * 32
      $browserHash = 'cd' * 32
      $made = Get-ReleaseGetRpa $source '0.3.0' $hash $browserHash
      $made | Should -BeExactly ($source.Replace("`$Version = ''", "`$Version = '0.3.0'").Replace("`$PackageSha256 = ''", "`$PackageSha256 = '$hash'").Replace("`$BrowserPackageSha256 = ''", "`$BrowserPackageSha256 = '$browserHash'"))
      $made | Should -Not -BeExactly $source
      { Get-ReleaseGetRpa ($source.Replace("`$Version = ''", '')) '0.3.0' $hash $browserHash } | Should -Throw -ExpectedMessage "Get-Rpa.ps1 does not hold the line `$Version = '' exactly once."
      { Get-ReleaseGetRpa ($source.Replace("`$BrowserPackageSha256 = ''", '')) '0.3.0' $hash $browserHash } | Should -Throw -ExpectedMessage "Get-Rpa.ps1 does not hold the line `$BrowserPackageSha256 = '' exactly once."
      { Get-ReleaseGetRpa $source '0.3' $hash $browserHash } | Should -Throw
      { Get-ReleaseGetRpa $source '0.3.0' 'abc' $browserHash } | Should -Throw
      { Get-ReleaseGetRpa $source '0.3.0' $hash '' } | Should -Throw
      (Get-ReleaseGetRpa $source '0.3.0-beta.1' $hash $browserHash) | Should -BeExactly ($source.Replace("`$Version = ''", "`$Version = '0.3.0-beta.1'").Replace("`$PackageSha256 = ''", "`$PackageSha256 = '$hash'").Replace("`$BrowserPackageSha256 = ''", "`$BrowserPackageSha256 = '$browserHash'"))
      foreach ($bad in '0.3.0-rc.1', '0.3.0-beta', '0.3.0-beta.0', '0.3.0-beta.01', '0.3.0-beta.1.2', '0.3.0+build', "0.3.0`n") {
        { Get-ReleaseGetRpa $source $bad $hash $browserHash } | Should -Throw -ExpectedMessage '*is not a version.'
      }
    }

    It 'reads the one <Version> of Directory.Build.props: major.minor.patch, or major.minor.patch-beta.N' {
      Read-DesktopVersion '<Project><PropertyGroup><Version>0.2.0</Version></PropertyGroup></Project>' | Should -BeExactly '0.2.0'
      Read-DesktopVersion "<Project>`r`n  <Version>0.3.0-beta.1</Version>`r`n</Project>" | Should -BeExactly '0.3.0-beta.1'
      Read-DesktopVersion '<Version>0.3.0-beta.12</Version>' | Should -BeExactly '0.3.0-beta.12'
      foreach ($bad in '', '<Project/>', '<Version>0.3.0</Version><Version>0.3.0</Version>', '<Version></Version>', '<Version>0.3</Version>', '<Version>0.3.0-rc.1</Version>', '<Version>0.3.0-beta</Version>', '<Version>0.3.0-beta.0</Version>', '<Version>0.3.0-beta.01</Version>', '<Version>0.3.0-beta.1.2</Version>', '<Version>0.3.0+build</Version>', "<Version>0.3.0`n</Version>", '<Version> 0.3.0</Version>') {
        { Read-DesktopVersion $bad } | Should -Throw -ExpectedMessage '*Version*'
      }
      # The file in the repository is read by the same function, and is a version Stage.ps1 accepts.
      Read-DesktopVersion (Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir '../Directory.Build.props')) | Should -Match '^[0-9]+\.[0-9]+\.[0-9]+(-beta\.[1-9][0-9]*)?$'
    }

    It 'accepts the versions the release rule accepts and refuses the others, each with the part that is wrong' {
      foreach ($ok in '0.3.0', '0.3.8999', '0.3.0-beta.1', '0.3.0-beta.999', '255.255.8999') { Read-DesktopVersion "<Version>$ok</Version>" | Should -BeExactly $ok }
      foreach ($case in @(@('0.3.1-beta.1', '*patch number of a beta*'), @('0.0.0-beta.1', '*0.0.0-beta.N*'), @('0.3.0-beta.1000', '*not major.minor.patch*'), @('0.3.9000', '*below 9000*'),
          @('256.0.0', '*at most 255*'), @('0.256.0', '*at most 255*'), @('0.3.0-beta.0', '*not major.minor.patch*'), @('01.3.0', '*leading zeros*'))) {
        { Read-DesktopVersion ('<Version>{0}</Version>' -f $case[0]) } | Should -Throw -ExpectedMessage $case[1]
      }
    }

    # The release rule (.github/scripts/desktop-release-tag.mjs and Read-DesktopVersion) is what an MSI version can carry:
    # every version it accepts is one ConvertTo-RpaMsiVersion converts, and every one it refuses is one that function
    # refuses too (a bad version is stopped in the release's check job, not in the msi step), so the two cannot drift.
    It 'accepts exactly the versions ConvertTo-RpaMsiVersion converts' {
      . (Join-Path $script:InstallerDir 'msi\RpaMsi.Version.ps1')
      $seen = 0
      foreach ($major in '0', '1', '255', '256', '01') {
        foreach ($minor in '0', '1', '255', '256') {
          foreach ($patch in '0', '1', '8999', '9000', '9999', '10000') {
            foreach ($beta in '', '-beta.1', '-beta.12', '-beta.999', '-beta.1000', '-beta.0', '-beta.01', '-rc.1', '-beta') {
              $version = '{0}.{1}.{2}{3}' -f $major, $minor, $patch, $beta
              $rule = $true
              try { Read-DesktopVersion "<Version>$version</Version>" | Out-Null } catch { $rule = $false }
              $msi = $true
              try { ConvertTo-RpaMsiVersion $version | Out-Null } catch { $msi = $false }
              if ($rule -ne $msi) { throw ('{0}: the release rule says {1}, ConvertTo-RpaMsiVersion says {2}.' -f $version, $rule, $msi) }
              $seen++
            }
          }
        }
      }
      $seen | Should -BeGreaterThan 1000
      foreach ($ok in '0.3.0', '0.3.8999', '0.3.0-beta.1', '0.3.0-beta.999') { { ConvertTo-RpaMsiVersion $ok } | Should -Not -Throw }
      foreach ($bad in '0.3.1-beta.1', '0.0.0-beta.1', '0.3.0-beta.1000', '0.3.9000') { { ConvertTo-RpaMsiVersion $bad } | Should -Throw }
    }

    It 'puts rpa.cmd and scripts\rpa.ps1 into the package, and Get-Rpa.ps1 beside the zips' {
      $source = Get-Content -Raw -LiteralPath $script:Stage
      $source | Should -Match ([regex]::Escape("'RpaInstall.SignIn.ps1', 'RpaInstall.Machine.ps1', 'rpa.cmd') `$stage"))
      $source | Should -Match ([regex]::Escape("'Show-RpaConnection.ps1', 'rpa.ps1') (Join-Path `$stage 'scripts')"))
      $source | Should -Match ([regex]::Escape("Get-ReleaseGetRpa (Get-Content -Raw -LiteralPath (Join-Path `$installer 'Get-Rpa.ps1')) `$version `$hash `$browserHash"))
    }

    # The browser's files go into the browser package only, laid out to be unpacked into the package folder.
    It 'puts the browser, its version and its start script into the browser package, and nothing of them into the package' {
      $source = Get-Content -Raw -LiteralPath $script:Stage
      $source | Should -Match ([regex]::Escape("`$browser = Join-Path `$browserStage 'browser'"))
      $source | Should -Match ([regex]::Escape("[IO.File]::WriteAllText((Join-Path `$browser 'VERSION'), `$version"))
      $source | Should -Match ([regex]::Escape("Copy-Named (Join-Path `$installer 'scripts') @('start-browser.ps1') (Join-Path `$browserStage 'scripts')"))
      $source | Should -Not -Match "Join-Path \`$stage 'browser'"
      @([regex]::Matches($source, "'start-browser\.ps1'")).Count | Should -Be 1
      $source | Should -Match ([regex]::Escape("CreateFromDirectory(`$stage, `$zip, [IO.Compression.CompressionLevel]::Optimal, `$true)"))
      $source | Should -Match ([regex]::Escape("CreateFromDirectory(`$browserStage, `$browserZip, [IO.Compression.CompressionLevel]::Optimal, `$false)"))
      $source | Should -Match ([regex]::Escape("`$BrowserPackageName = 'rpa-browser-windows-x64'"))
    }

    It 'takes the NuGet packages that bring code for win-x64, and the runtime packs, from the restores of the published programs' {
      $nuget = Join-Path $TestDrive 'nuget'
      $runner = Join-Path $TestDrive 'runner.assets.json'
      $supervisor = Join-Path $TestDrive 'supervisor.assets.json'
      New-TestAssets $runner $nuget @{
        'FlaUI.Core/5.0.0'                  = @('lib/net8.0-windows7.0/FlaUI.Core.dll')
        'Microsoft.NETCore.Platforms/5.0.0' = @('lib/netstandard1.0/_._')
      } @('Microsoft.AspNetCore.App.Runtime.win-x64 [8.0.33, 8.0.33]', 'Microsoft.NETCore.App.Host.win-x64 [8.0.33, 8.0.33]', 'Microsoft.NETCore.App.Runtime.win-x64 [8.0.33, 8.0.33]', 'Microsoft.WindowsDesktop.App.Ref [8.0.33, 8.0.33]')
      New-TestAssets $supervisor $nuget @{
        'FlaUI.Core/5.0.0'                              = @('lib/net8.0-windows7.0/FlaUI.Core.dll')
        'System.ServiceProcess.ServiceController/8.0.1' = @('runtimes/win/lib/net8.0/System.ServiceProcess.ServiceController.dll')
      } @('Microsoft.NETCore.App.Runtime.win-x64 [8.0.33, 8.0.33]', 'Microsoft.WindowsDesktop.App.Runtime.win-x64 [8.0.33, 8.0.33]')

      $found = @(Get-NuGetComponents @($runner, $supervisor))
      @($found | ForEach-Object { '{0} {1}' -f $_.Id, $_.Version }) | Should -Be @(
        'FlaUI.Core 5.0.0', 'Microsoft.AspNetCore.App.Runtime.win-x64 8.0.33', 'Microsoft.NETCore.App.Runtime.win-x64 8.0.33',
        'Microsoft.WindowsDesktop.App.Runtime.win-x64 8.0.33', 'System.ServiceProcess.ServiceController 8.0.1')
      $found[0].Folder | Should -Be (Join-Path ($nuget + '/') 'flaui.core/5.0.0')
      $found[2].Folder | Should -Be (Join-Path ($nuget + '/') 'microsoft.netcore.app.runtime.win-x64/8.0.33')
    }

    It 'finds a package in the first of the restore''s package folders that holds it' {
      $nuget = Join-Path $TestDrive 'packages'
      $fallback = Join-Path $TestDrive 'fallback'
      New-Item -ItemType Directory -Force -Path (Join-Path $fallback 'flaui.core/5.0.0'), (Join-Path $nuget 'microsoft.netcore.app.runtime.win-x64/8.0.33'), (Join-Path $fallback 'microsoft.netcore.app.runtime.win-x64/8.0.33') | Out-Null
      $assets = Join-Path $TestDrive 'fallback.assets.json'
      New-TestAssets $assets @($nuget, $fallback) @{ 'FlaUI.Core/5.0.0' = @('lib/net8.0-windows7.0/FlaUI.Core.dll'); 'FlaUI.UIA3/5.0.0' = @('lib/net8.0-windows7.0/FlaUI.UIA3.dll') } @('Microsoft.NETCore.App.Runtime.win-x64 [8.0.33, 8.0.33]')
      $found = @(Get-NuGetComponents @($assets))
      @($found | ForEach-Object { $_.Folder }) | Should -Be @(
        (Join-Path ($fallback + '/') 'flaui.core/5.0.0'),
        # In none of them: the NuGet packages folder, where Get-LicenseFiles then finds it missing.
        (Join-Path ($nuget + '/') 'flaui.uia3/5.0.0'),
        (Join-Path ($nuget + '/') 'microsoft.netcore.app.runtime.win-x64/8.0.33'))
    }

    It 'stops at a restore that is not for win-x64, and at a runtime pack without one version' {
      $nuget = Join-Path $TestDrive 'nuget'
      $other = Join-Path $TestDrive 'other.assets.json'
      New-TestAssets $other $nuget @{ 'FlaUI.Core/5.0.0' = @('lib/net8.0-windows7.0/FlaUI.Core.dll') } @() 'net8.0-windows7.0/win-arm64'
      { Get-NuGetComponents @($other) } | Should -Throw -ExpectedMessage "$other is not the restore of a win-x64 publish."
      $range = Join-Path $TestDrive 'range.assets.json'
      New-TestAssets $range $nuget @{} @('Microsoft.NETCore.App.Runtime.win-x64 [8.0.0, )')
      { Get-NuGetComponents @($range) } | Should -Throw -ExpectedMessage ([WildcardPattern]::Escape("$range names Microsoft.NETCore.App.Runtime.win-x64 in no single version ([8.0.0, ))."))
    }

    It 'names the licence and notice files at the top of a component folder, and stops at a folder without one' {
      $package = Join-Path $TestDrive 'system.drawing.common'
      New-Item -ItemType Directory -Force -Path (Join-Path $package 'lib') | Out-Null
      foreach ($name in 'THIRD-PARTY-NOTICES.TXT', 'LICENSE.TXT', 'Icon.png', 'PACKAGE.md', 'system.drawing.common.nuspec', 'lib/LICENSE') { Set-Content -LiteralPath (Join-Path $package $name) -Value 'x' }
      @(Get-LicenseFiles $package) | Should -Be @('LICENSE.TXT', 'THIRD-PARTY-NOTICES.TXT')
      $desktop = Join-Path $TestDrive 'windowsdesktop'
      New-Item -ItemType Directory -Force -Path $desktop | Out-Null
      foreach ($name in 'LICENSE', 'Icon.png') { Set-Content -LiteralPath (Join-Path $desktop $name) -Value 'x' }
      @(Get-LicenseFiles $desktop) | Should -Be @('LICENSE')
      $none = Join-Path $TestDrive 'none'
      New-Item -ItemType Directory -Force -Path $none | Out-Null
      Set-Content -LiteralPath (Join-Path $none 'Icon.png') -Value 'x'
      { Get-LicenseFiles $none } | Should -Throw -ExpectedMessage "$none holds no LICENSE, NOTICE or THIRD-PARTY-NOTICES file."
      $missing = Join-Path $TestDrive 'missing'
      { Get-LicenseFiles $missing } | Should -Throw -ExpectedMessage "$missing is missing."
    }

    It 'leaves the files below one top folder out of the list of the browser files' {
      $list = ('a' * 64) + "  chromium-1243/chrome-win64/chrome.exe`n" + ('b' * 64) + "  ffmpeg-1011/COPYING.LGPLv2.1`n" + ('c' * 64) + "  ffmpeg-1011/ffmpeg-win64.exe`n" +
        ('d' * 64) + "  ffmpeg-10110/other`n" + ('e' * 64) + "  winldd-1007/PrintDeps.exe`n"
      Get-ListWithout $list 'ffmpeg-1011' | Should -BeExactly (('a' * 64) + "  chromium-1243/chrome-win64/chrome.exe`n" + ('d' * 64) + "  ffmpeg-10110/other`n" + ('e' * 64) + "  winldd-1007/PrintDeps.exe`n")
      { Get-ListWithout $list 'ffmpeg-1012' } | Should -Throw -ExpectedMessage 'The list of the browser files names nothing below ffmpeg-1012/.'
    }

    It 'ends the notices of each package with what its licence folder holds' {
      $entries = @(
        [pscustomobject]@{ Name = 'node'; Version = '22.23.4'; Files = @('LICENSE') },
        [pscustomobject]@{ Name = 'playwright-core'; Version = '1.63.0'; Files = @('LICENSE', 'NOTICE', 'ThirdPartyNotices.txt') })
      Get-NoticesIndex $entries 'browser\licenses\' | Should -BeExactly ("`n## The licence texts in this package`n`n" +
        "The build copied these files into ``browser\licenses\``, one folder per component, named ``<component>-<version>``.`n`n" +
        "| Component | Version | Files |`n|---|---|---|`n" +
        "| node | 22.23.4 | ``LICENSE`` |`n" +
        "| playwright-core | 1.63.0 | ``LICENSE``, ``NOTICE``, ``ThirdPartyNotices.txt`` |`n")
      Get-NoticesIndex @($entries[0]) 'licenses\' | Should -BeExactly ("`n## The licence texts in this package`n`n" +
        "The build copied these files into ``licenses\``, one folder per component, named ``<component>-<version>``.`n`n" +
        "| Component | Version | Files |`n|---|---|---|`n" +
        "| node | 22.23.4 | ``LICENSE`` |`n")
    }

    It 'puts each package''s THIRD-PARTY-NOTICES.md and licenses\ into it, and leaves out Playwright''s FFmpeg after checking the browser files' {
      $source = (Get-Content -Raw -LiteralPath $script:Stage) -replace "`r`n", "`n"
      foreach ($project in 'runner\src\Rpa.Runner', 'runner\src\Rpa.Supervisor', 'runner\src\Rpa.Runner.PolicyTool', 'recorder\src\Rpa.Recorder', 'erp-demo') {
        $source | Should -Match ([regex]::Escape("'$project'"))
      }
      # The package's notices: the NuGet packages, at the top of the package. The browser package's: the browser's
      # components, in browser\, which the installer copies and removes with the browser.
      $source | Should -Match ([regex]::Escape("Write-PackageNotices `$stage 'licenses\' ('The Windows package (``{0}.zip``)' -f `$PackageName) `$packageNotices"))
      $source | Should -Match ([regex]::Escape("Write-PackageNotices `$browser 'browser\licenses\' ('The browser package (``{0}.zip``)' -f `$BrowserPackageName) `$browserNotices"))
      $source | Should -Match ([regex]::Escape("[IO.File]::WriteAllText((Join-Path `$Root 'THIRD-PARTY-NOTICES.md')"))
      $source | Should -Match ([regex]::Escape("(Join-Path (Join-Path `$Root 'licenses')"))
      foreach ($name in 'node', 'playwright', 'playwright-core', 'chrome-for-testing', 'chrome-headless-shell', 'winldd') {
        $source | Should -Match ("(?m)^  \[pscustomobject\]@\{{ Name = '{0}';" -f [regex]::Escape($name))
      }
      $source.IndexOf('$browserNotices = @(') | Should -BeGreaterThan $source.IndexOf("`$browser = Join-Path `$browserStage 'browser'")
      $source | Should -Not -Match 'LICENSE-node'
      $source.IndexOf('-ne $BrowsersSha256)') | Should -BeGreaterThan 0
      $source.IndexOf('-ne $BrowsersSha256)') | Should -BeLessThan $source.IndexOf('Get-ListWithout $installedList')
      $source.IndexOf('Get-ListWithout $installedList') | Should -BeLessThan $source.IndexOf('CreateFromDirectory')
      # Both notices are written before the work folder, which holds the Node.js zip's LICENSE, is deleted.
      $source.IndexOf("Write-PackageNotices `$browser") | Should -BeLessThan $source.IndexOf('[IO.Directory]::Delete($work, $true)')
    }

    It 'THIRD-PARTY-NOTICES.md names the versions the build pins, each in the section of the package that holds it' {
      $repo = Join-Path $script:InstallerDir '../..'
      $package = Get-NoticesSection $script:Notices $script:PackageHeading
      $browser = Get-NoticesSection $script:Notices $script:BrowserHeading
      $stageSource = (Get-Content -Raw -LiteralPath $script:Stage) -replace "`r`n", "`n"
      $stageSource -match "\`$NodeVersion = '([0-9.]+)'" | Should -BeTrue
      $browser | Should -Match ('\| Node\.js \| {0} \|' -f [regex]::Escape($Matches[1]))
      $playwright = (Get-Content -Raw -LiteralPath (Join-Path $repo 'images/browser/server/package.json') | ConvertFrom-Json).dependencies.playwright
      $browser | Should -Match ('\| Playwright \(`playwright`, `playwright-core`\) \| {0} \|' -f [regex]::Escape($playwright))
      # The test projects and the sample apps (desktop/samples) are not in the package, and the MSI's custom action
      # (installer/msi) has a section of its own (RpaInstall.Msi.Tests.ps1).
      $references = @(Get-ChildItem -LiteralPath (Join-Path $repo 'desktop') -Recurse -Filter '*.csproj' | Where-Object { $_.FullName -notmatch '[\\/](test|samples)[\\/]|[\\/]installer[\\/]msi[\\/]' } |
          ForEach-Object { [regex]::Matches((Get-Content -Raw -LiteralPath $_.FullName), '<PackageReference Include="([^"]+)" Version="([^"]+)"') })
      $references.Count | Should -BeGreaterThan 0
      foreach ($reference in $references) {
        $id = $reference.Groups[1].Value
        $package | Should -Match ('(?m)^\| [^|\n]*\b{0}\b[^|\n]* \| {1} \|' -f [regex]::Escape($id), [regex]::Escape($reference.Groups[2].Value)) -Because "$id is pinned"
      }
      Test-Path -LiteralPath (Join-Path $script:InstallerDir 'build/notices/winldd-1007/LICENSE.txt') -PathType Leaf | Should -BeTrue
    }

    It 'takes a section of THIRD-PARTY-NOTICES.md up to the next heading, with either line end, and stops at a heading that is not there once' {
      $text = "# Notices`r`n`r`nIntro.`r`n`r`n## A (``a.zip``)`r`n`r`n| x | 1 |`r`n### Inside`r`nmore`r`n`r`n## B`r`n`r`nb`r`n"
      Get-NoticesSection $text 'A (`a.zip`)' | Should -BeExactly "## A (``a.zip``)`n`n| x | 1 |`n### Inside`nmore"
      Get-NoticesSection ($text -replace "`r`n", "`n") 'B' | Should -BeExactly "## B`n`nb"
      { Get-NoticesSection $text 'C' } | Should -Throw -ExpectedMessage 'THIRD-PARTY-NOTICES.md does not hold the heading "## C" exactly once.'
      { Get-NoticesSection ($text + "## B`n") 'B' } | Should -Throw -ExpectedMessage 'THIRD-PARTY-NOTICES.md does not hold the heading "## B" exactly once.'
    }

    # A person who installs without the browser is not told that they have it, and the browser's notices name all of it.
    It 'writes into each package''s notices its own section only: the browser''s components in the browser package''s' {
      $entries = @([pscustomobject]@{ Name = 'x'; Version = '1'; Files = @('LICENSE') })
      $package = Get-PackageNotices $script:Notices $script:PackageHeading 'licenses\' $entries
      $browser = Get-PackageNotices $script:Notices $script:BrowserHeading 'browser\licenses\' $entries
      foreach ($made in $package, $browser) {
        $made | Should -Match '\A# Third-party notices\n'
        $made | Should -Not -Match '(?m)^## The (browser image|npm package)$'
        @([regex]::Matches($made, '(?m)^## ')).Count | Should -Be 2
      }
      $package | Should -Match ('(?m)^## {0}$' -f [regex]::Escape($script:PackageHeading))
      $package | Should -Not -Match '(?i)chrom|node\.js|playwright|winldd|ffmpeg|browser'
      foreach ($name in 'Microsoft.NETCore.App', 'FlaUI.UIA3', 'System.ServiceProcess.ServiceController') { $package | Should -Match ([regex]::Escape($name)) }
      $browser | Should -Match ('(?m)^## {0}$' -f [regex]::Escape($script:BrowserHeading))
      foreach ($name in '| Node.js |', '| Playwright (`playwright`', '| Google Chrome for Testing |', '| Chrome Headless Shell |', '(Playwright''s winldd)', 'ffmpeg-1011') { $browser | Should -Match ([regex]::Escape($name)) }
      $browser | Should -Not -Match '(?i)FlaUI|NETCore|NuGet'
    }
  }
}

# A path a person types is resolved against PowerShell's current location, as the person meant it, and used in full:
# .NET resolves a relative path against the process's folder (C:\Windows\system32 in an administrator PowerShell that
# was started from the Start menu), which is not where the person is. Get-Rpa.ps1 and scripts\rpa.ps1 each hold the
# same function, because each runs alone.
Describe 'A path a person types' {
  BeforeAll {
    . (Join-Path $script:InstallerDir 'Get-Rpa.ps1')
    $script:Typed = Join-Path ([IO.Path]::GetTempPath()) ('rpa-typed-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path (Join-Path $script:Typed 'where I am') | Out-Null
    # A started program reports the folder's real name (on macOS /var is /private/var).
    if ($env:OS -ne 'Windows_NT') { $script:Typed = (& /bin/sh -c 'cd "$1" && pwd -P' sh $script:Typed) }
    $script:There = Join-Path $script:Typed 'where I am'
    $script:Processes = [IO.Directory]::GetCurrentDirectory()
  }
  AfterAll { Remove-Item -LiteralPath $script:Typed -Recurse -Force -ErrorAction SilentlyContinue }

  It 'a relative path is resolved against the PowerShell location, not the process folder' {
    Push-Location -LiteralPath $script:There
    try {
      [IO.Directory]::SetCurrentDirectory($script:Processes)
      Get-RpaTypedPath 'rpa-windows-x64.zip' | Should -BeExactly (Join-Path $script:There 'rpa-windows-x64.zip')
      Get-RpaTypedPath (Join-Path '.' 'a.zip') | Should -BeExactly (Join-Path $script:There 'a.zip')
      Get-RpaTypedPath (Join-Path '..' 'b.zip') | Should -BeExactly (Join-Path $script:Typed 'b.zip')
    } finally { Pop-Location }
  }

  It 'a full path stays as it is, and a name is never read as a pattern' {
    $full = Join-Path $script:There 'x[1]*.zip'
    Get-RpaTypedPath $full | Should -BeExactly $full
    Push-Location -LiteralPath $script:There
    try { Get-RpaTypedPath 'x[1]*.zip' | Should -BeExactly $full } finally { Pop-Location }
  }

  # A junction on Windows, which any user may make; a symbolic link elsewhere.
  It 'does not follow a link: the path is the one typed' {
    $link = Join-Path $script:Typed 'link'
    if ($env:OS -eq 'Windows_NT') { New-Item -ItemType Junction -Path $link -Target $script:There | Out-Null }
    else { New-Item -ItemType SymbolicLink -Path $link -Target $script:There | Out-Null }
    Push-Location -LiteralPath $link
    try { Get-RpaTypedPath 'a.zip' | Should -BeExactly (Join-Path $link 'a.zip') } finally { Pop-Location }
  }

  It 'refuses a place that is not the file system' {
    { Get-RpaTypedPath 'Env:Path' } | Should -Throw -ExpectedMessage '*is not a path in the file system*'
  }

  It 'is the same function in Get-Rpa.ps1 and scripts\rpa.ps1' {
    function Get-FunctionText([string]$File) {
      $ast = [Management.Automation.Language.Parser]::ParseFile($File, [ref]$null, [ref]$null)
      $found = $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-RpaTypedPath' }, $false)
      $found.Count | Should -Be 1
      $found[0].Extent.Text
    }
    (Get-FunctionText (Join-Path (Join-Path $script:InstallerDir 'scripts') 'rpa.ps1')) | Should -BeExactly (Get-FunctionText (Join-Path $script:InstallerDir 'Get-Rpa.ps1'))
  }

  It 'Get-Rpa.ps1 resolves -Zip with it before it looks for the file, and works with the full paths' {
    $source = Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'Get-Rpa.ps1')
    $source | Should -Match ([regex]::Escape('$zipPath = Get-RpaTypedPath $Zip'))
    $source | Should -Not -Match '\$zipPath = \$Zip\b'
    $source | Should -Not -Match '\$shaPath = \$Zip\b'
  }

  It 'rpa policy apply hands the policy tool the full path of a relative file' {
    $root = Join-Path ([IO.Path]::GetTempPath()) ('rpa-cmd-typed-' + [guid]::NewGuid().ToString('N'))
    $scripts = Join-Path (Join-Path $root 'RPA Runner') 'scripts'
    $runner = Join-Path (Join-Path $root 'RPA Runner') 'runner'
    New-Item -ItemType Directory -Force -Path $scripts, $runner | Out-Null
    Copy-Item -LiteralPath (Join-Path (Join-Path $script:InstallerDir 'scripts') 'rpa.ps1') -Destination $scripts
    $tool = Join-Path $runner 'RpaPolicy.exe'
    if ($env:OS -eq 'Windows_NT') {
      Add-Type -OutputType ConsoleApplication -OutputAssembly $tool -TypeDefinition 'public static class Program { public static int Main(string[] args) { foreach (string arg in args) System.Console.WriteLine("[" + arg + "]"); return 0; } }'
    } else {
      [IO.File]::WriteAllText($tool, "#!/bin/sh`nfor a in `"`$@`"; do printf '[%s]\n' `"`$a`"; done`n")
      & chmod +x $tool
    }
    try {
      Push-Location -LiteralPath $script:There
      try {
        $output = @(& (Get-Process -Id $PID).Path -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $scripts 'rpa.ps1') policy apply (Join-Path '.' 'change [1].json'))
      } finally { Pop-Location }
      $output | Should -BeExactly @('[apply]', ('[{0}]' -f (Join-Path $script:There 'change [1].json')))
    } finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

# The Start menu shortcut "RPA Recorder" for all users: made by the step 'add the Start menu shortcut', recorded in
# install.json before it is made (kind shortcut, the key is the file), removed by a failed install and by the uninstaller.
Describe 'The Start menu shortcut' {
  BeforeAll {
    function New-ShortcutRun([string]$Recorder = 'present', [object[]]$Recorded = @()) {
      $install = Join-Path $TestDrive ('install-' + [guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Force -Path (Join-Path $install 'recorder') | Out-Null
      if ($Recorder -eq 'present') { Set-Content -LiteralPath (Join-Path (Join-Path $install 'recorder') 'RpaRecorder.exe') -Value 'made up' }
      @{
        Layout = @{ InstallDir = $install; InstallFile = (Join-Path $install 'install.json') }
        NewChanges = @(); Install = [ordered]@{ version = '0.0.0'; user = 'rpa-runner'; signInChanges = @($Recorded) }
      }
    }
    $script:Menu = Join-Path $TestDrive 'Programs'
    New-Item -ItemType Directory -Force -Path $script:Menu | Out-Null
    $script:Lnk = Join-Path $script:Menu 'RPA Recorder.lnk'
    function Invoke-ShortcutStep([hashtable]$Run) {
      $env:RPA_TEST_LNK = $script:Lnk
      try { @(InModuleScope RpaInstall -Parameters @{ Run = $Run } { Add-RpaStartMenuShortcut $Run 6>&1 } | ForEach-Object { "$_" }) } finally { $env:RPA_TEST_LNK = $null }
    }
    function New-ShortcutRecord { New-Object psobject -Property ([ordered]@{ kind = 'shortcut'; key = $script:Lnk; name = '' }) }
  }
  BeforeEach {
    Remove-Item -LiteralPath $script:Lnk -Force -ErrorAction SilentlyContinue
    Mock -ModuleName RpaInstall Get-RpaShortcutPath { $env:RPA_TEST_LNK }
    $env:RPA_TEST_MADE = ''
    Mock -ModuleName RpaInstall New-RpaShortcutFile {
      # The record is in install.json by the time the shortcut is made.
      $recorded = @((Get-Content -Raw -LiteralPath $env:RPA_TEST_INSTALLFILE | ConvertFrom-Json).signInChanges | Where-Object { $_.kind -eq 'shortcut' })
      $env:RPA_TEST_MADE += ('{0}|{1}|{2}|recorded={3};' -f $Path, $Target, $WorkingDirectory, $recorded.Count)
      Set-Content -LiteralPath $Path -Value 'shortcut'
    }
  }
  AfterEach { $env:RPA_TEST_MADE = $null; $env:RPA_TEST_INSTALLFILE = $null }
  AfterAll { if ($script:StubbedFirewall) { Remove-Item -LiteralPath Function:\Remove-NetFirewallRule -ErrorAction SilentlyContinue } }

  It 'is for all users: the common Programs folder of the Start menu, named RPA Recorder' {
    $source = Get-Content -Raw -LiteralPath (Join-Path $script:InstallerDir 'RpaInstall.Machine.ps1')
    $source | Should -Match ([regex]::Escape("[Environment]::GetFolderPath('CommonPrograms')"))
    $source | Should -Match ([regex]::Escape("'RPA Recorder.lnk'"))
    $source | Should -Match ([regex]::Escape("New-Object -ComObject WScript.Shell"))
    $source | Should -Not -Match "GetFolderPath\('(Desktop|CommonDesktopDirectory|Programs|StartMenu)'\)"
  }

  It 'decides <Case>' -ForEach @(
    @{ Case = 'to skip it when the package has no recorder'; Given = @{ RecorderThere = $false; Exists = $false; IsFile = $false; Recorded = $false }; Expected = 'skip' }
    @{ Case = 'to skip it, and not to touch one, when there is no recorder'; Given = @{ RecorderThere = $false; Exists = $true; IsFile = $true; Recorded = $true }; Expected = 'skip' }
    @{ Case = 'to make it when none is there'; Given = @{ RecorderThere = $true; Exists = $false; IsFile = $false; Recorded = $false }; Expected = 'create' }
    @{ Case = 'to make it again when the one it recorded is gone'; Given = @{ RecorderThere = $true; Exists = $false; IsFile = $false; Recorded = $true }; Expected = 'create' }
    @{ Case = 'to replace the one it made'; Given = @{ RecorderThere = $true; Exists = $true; IsFile = $true; Recorded = $true }; Expected = 'create' }
    @{ Case = 'to leave one it did not make'; Given = @{ RecorderThere = $true; Exists = $true; IsFile = $true; Recorded = $false }; Expected = 'leave' }
    @{ Case = 'to leave a folder or a link in its place, even a recorded name'; Given = @{ RecorderThere = $true; Exists = $true; IsFile = $false; Recorded = $true }; Expected = 'leave' }
  ) {
    InModuleScope RpaInstall -Parameters @{ A = $Given } { Get-RpaShortcutAction -RecorderThere $A.RecorderThere -Exists $A.Exists -IsFile $A.IsFile -Recorded $A.Recorded } | Should -BeExactly $Expected
  }

  It 'records it before it makes it, pointing at the recorder with its folder as the working directory' {
    $run = New-ShortcutRun
    $env:RPA_TEST_INSTALLFILE = $run.Layout.InstallFile
    $said = Invoke-ShortcutStep $run
    $recorder = Join-Path (Join-Path $run.Layout.InstallDir 'recorder') 'RpaRecorder.exe'
    $env:RPA_TEST_MADE | Should -BeExactly ('{0}|{1}|{2}|recorded=1;' -f $script:Lnk, $recorder, (Join-Path $run.Layout.InstallDir 'recorder'))
    $said.Count | Should -Be 0
    @($run.Install.signInChanges).Count | Should -Be 1
    $run.Install.signInChanges[0].kind | Should -BeExactly 'shortcut'
    $run.Install.signInChanges[0].key | Should -BeExactly $script:Lnk
    @($run.NewChanges).Count | Should -Be 1
  }

  It 'makes none, and records nothing, when the package has no recorder' {
    $run = New-ShortcutRun 'missing'
    $env:RPA_TEST_INSTALLFILE = $run.Layout.InstallFile
    Invoke-ShortcutStep $run | Should -BeNullOrEmpty
    "$env:RPA_TEST_MADE" | Should -BeExactly ''
    @($run.Install.signInChanges).Count | Should -Be 0
    $run.Layout.InstallFile | Should -Not -Exist
  }

  It 'leaves a shortcut of that name that it did not make, says so in one line, and records nothing' {
    Set-Content -LiteralPath $script:Lnk -Value 'somebody else'
    $run = New-ShortcutRun
    $env:RPA_TEST_INSTALLFILE = $run.Layout.InstallFile
    $said = @(Invoke-ShortcutStep $run)
    $said.Count | Should -Be 1
    $said[0] | Should -BeExactly ('  left: {0}, which this installer did not make' -f $script:Lnk)
    "$env:RPA_TEST_MADE" | Should -BeExactly ''
    (Get-Content -Raw -LiteralPath $script:Lnk).Trim() | Should -BeExactly 'somebody else'
    @($run.Install.signInChanges).Count | Should -Be 0
  }

  It 'makes the shortcut again on an upgrade, keeping the one record' {
    Set-Content -LiteralPath $script:Lnk -Value 'old'
    $run = New-ShortcutRun 'present' @(New-ShortcutRecord)
    $env:RPA_TEST_INSTALLFILE = $run.Layout.InstallFile
    $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Save-RpaInstallFile $Run }
    Invoke-ShortcutStep $run | Should -BeNullOrEmpty
    $env:RPA_TEST_MADE | Should -Match 'recorded=1;$'
    @($run.Install.signInChanges).Count | Should -Be 1
    @($run.NewChanges).Count | Should -Be 0
  }

  It 'is a step of the plan, once, on a first install and on an upgrade, before the tasks are started' {
    $first = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-TestFacts)
    @($first.Steps | Where-Object { $_ -eq 'add the Start menu shortcut' }).Count | Should -Be 1
    $first.Steps[-1] | Should -BeExactly 'add the Start menu shortcut'
    $upgrade = Get-RpaInstallPlan -Parameters (New-TestParameters) -Facts (New-InstalledFacts)
    @($upgrade.Steps | Where-Object { $_ -eq 'add the Start menu shortcut' }).Count | Should -Be 1
    $upgrade.Steps[-2..-1] | Should -BeExactly @('add the Start menu shortcut', 'start tasks')
    (InModuleScope RpaInstall { $script:KnownSteps }) | Should -Contain 'add the Start menu shortcut'
    $first.Steps.IndexOf('add the Start menu shortcut') | Should -BeGreaterThan $first.Steps.IndexOf('write install.json')
  }

  It 'is described in words, and put back by removing the file' {
    InModuleScope RpaInstall -Parameters @{ Record = (New-ShortcutRecord) } { Get-RpaChangeText $Record } | Should -BeExactly ('the Start menu shortcut {0} (it was not there)' -f $script:Lnk)
    Set-Content -LiteralPath $script:Lnk -Value 'ours'
    InModuleScope RpaInstall -Parameters @{ Record = (New-ShortcutRecord) } { Restore-RpaSignInChange $Record }
    $script:Lnk | Should -Not -Exist
  }

  It 'put back: a shortcut that is gone is no error, and a folder in its place is left alone' {
    { InModuleScope RpaInstall -Parameters @{ Record = (New-ShortcutRecord) } { Restore-RpaSignInChange $Record } } | Should -Not -Throw
    New-Item -ItemType Directory -Path $script:Lnk | Out-Null
    Set-Content -LiteralPath (Join-Path $script:Lnk 'keep.txt') -Value 'x'
    { InModuleScope RpaInstall -Parameters @{ Record = (New-ShortcutRecord) } { Restore-RpaSignInChange $Record } } | Should -Not -Throw
    (Join-Path $script:Lnk 'keep.txt') | Should -Exist
    Remove-Item -LiteralPath $script:Lnk -Recurse -Force
  }

  It 'a failed install removes the shortcut this run made, with its record' {
    $run = New-ShortcutRun
    $env:RPA_TEST_INSTALLFILE = $run.Layout.InstallFile
    Invoke-ShortcutStep $run | Out-Null
    $script:Lnk | Should -Exist
    $run.Account = @{ Display = 'rpa-runner'; Name = 'rpa-runner' }
    $run.Upgrade = $false; $run.AutoSignInBefore = $false; $run.CreatedUser = $false; $run.WroteInstallFile = $true
    $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Undo-RpaFailedRun $Run 6>$null }
    $script:Lnk | Should -Not -Exist
    $run.Layout.InstallFile | Should -Not -Exist
  }

  It 'turning automatic sign-in off leaves the shortcut and its record alone' {
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    $secret = New-Object psobject -Property ([ordered]@{ kind = 'secret'; key = 'DefaultPassword'; name = '' })
    $run = New-ShortcutRun 'present' @($secret, (New-ShortcutRecord))
    $null = InModuleScope RpaInstall -Parameters @{ Run = $run } { Disable-RpaAutoSignIn $Run }
    Should -Invoke -ModuleName RpaInstall Restore-RpaSignInChanges -Times 1 -Exactly -ParameterFilter { @($Changes).Count -eq 1 -and $Changes[0].kind -eq 'secret' }
    @($run.Install.signInChanges | ForEach-Object { $_.kind }) | Should -BeExactly @('shortcut')
  }

  It 'the uninstaller removes it, and says nothing of sign-in settings when that is all it recorded' {
    $install = Join-Path $TestDrive 'RPA Runner'
    New-Item -ItemType Directory -Force -Path $install | Out-Null
    $file = Join-Path $install 'install.json'
    Set-Content -LiteralPath $script:Lnk -Value 'ours'
    $env:RPA_TEST_LNK = $script:Lnk
    $env:RPA_TEST_INSTALLFILE = $file
    Set-Content -LiteralPath $file -Value ('{{ "version": "0.3.0", "user": "rpa-runner", "autoSignIn": false, "mode": "signedIn", "signInChanges": [ {{ "kind": "shortcut", "key": {0}, "name": "" }} ] }}' -f (ConvertTo-Json $script:Lnk))
    Mock -ModuleName RpaInstall Get-RpaLayout { @{ InstallDir = $env:RPA_TEST_INSTALL_DIR; InstallFile = $env:RPA_TEST_INSTALLFILE; DataDir = 'C:\ProgramData\RPA Runner'; LeftoversFile = (Join-Path $TestDrive 'left.json') } }
    $env:RPA_TEST_INSTALL_DIR = $install
    # The recorded Windows user is not on this machine, whichever machine this is: no Kept line for it.
    Mock -ModuleName RpaInstall Get-RpaSid { throw 'The Windows user does not exist.' }
    Mock -ModuleName RpaInstall Stop-RpaServices { }
    Mock -ModuleName RpaInstall Get-RpaUninstallFacts { @{ DataDir = 'C:\ProgramData\RPA Runner'; DataDirState = @{ Exists = $false; IsLink = $false }; Accounts = @(); RunningSids = @(); UnknownProcesses = @(); AutoSignInSid = $null } }
    Mock -ModuleName RpaInstall Remove-RpaBrowserTemp { @() }
    Mock -ModuleName RpaInstall Unregister-RpaTask { }
    # Windows' own command, which a Mock needs to find.
    if (-not (Get-Command Remove-NetFirewallRule -ErrorAction SilentlyContinue)) { function global:Remove-NetFirewallRule { }; $script:StubbedFirewall = $true }
    Mock -ModuleName RpaInstall Remove-NetFirewallRule { }
    Mock -ModuleName RpaInstall Remove-RpaLsaSecret { }
    Mock -ModuleName RpaInstall Get-RpaServicePath { $null }
    Mock -ModuleName RpaInstall Remove-RpaProgramFiles { }
    Mock -ModuleName RpaInstall Get-RpaPathState { @{ Exists = $false } }
    Mock -ModuleName RpaInstall Restore-RpaSignInChanges { @() }
    try {
      $result = InModuleScope RpaInstall { Invoke-RpaUninstall -Plan @{ Refusals = @() } 6>$null }
    } finally { $env:RPA_TEST_INSTALL_DIR = $null }
    Should -Invoke -ModuleName RpaInstall Restore-RpaSignInChanges -Times 1 -Exactly -ParameterFilter { @($Changes).Count -eq 1 -and $Changes[0].kind -eq 'shortcut' }
    $result.HadChanges | Should -BeFalse
    @($result.ShortcutNotRemoved).Count | Should -Be 0
    @(InModuleScope RpaInstall -Parameters @{ Result = $result } { Get-RpaUninstallSummary $Result }) | Should -BeExactly @('RPA is removed.')
  }

  It 'the uninstaller names a shortcut it could not remove' {
    $result = @{ NotRestored = @(); ShortcutNotRemoved = @('the Start menu shortcut C:\x.lnk (it was not there): Access is denied.'); Layout = @{ DataDir = 'C:\d' } }
    $lines = @(InModuleScope RpaInstall -Parameters @{ Result = $result } { Get-RpaUninstallSummary $Result })
    $lines | Should -Contain '  The Start menu shortcut could not be removed:'
    $lines | Should -Contain '    the Start menu shortcut C:\x.lnk (it was not there): Access is denied.'
  }
}

# Names the installer shares with the supervisor's C# code and a place in the guide its refusals point to. The service's
# own "blocked" sentence (Show-RpaConnection.ps1 against SessionManager.cs) is pinned here too.
Describe 'Names shared with the supervisor and the guide' {
  BeforeAll {
    $script:RepoRoot = Join-Path $PSScriptRoot '../../..'
    function Get-RepoText([string]$Path) { Get-Content -Raw -LiteralPath (Join-Path $script:RepoRoot $Path) }
  }

  It 'the LSA secret that holds the password of the bot user is the one the supervisor reads' {
    $name = InModuleScope RpaInstall { $script:SupervisorSecret }
    $name | Should -BeExactly 'L$RpaRunnerBotPassword'
    Get-RepoText 'desktop/runner/src/Rpa.Supervisor/LsaSecret.cs' | Should -Match ([regex]::Escape(('public const string BotPasswordName = "{0}";' -f $name)))
  }

  It 'the service is the one the supervisor registers as, also where Show-RpaConnection.ps1 looks for it' {
    $name = InModuleScope RpaInstall { $script:SupervisorService }
    Get-RepoText 'desktop/runner/src/Rpa.Supervisor/SupervisorService.cs' | Should -Match ([regex]::Escape(('public const string Name = "{0}";' -f $name)))
    Get-RepoText 'desktop/installer/scripts/Show-RpaConnection.ps1' | Should -Match ([regex]::Escape(("-Filter `"Name='{0}'`"" -f $name)))
  }

  It 'the sentence Show-RpaConnection.ps1 matches to detect a blocked sign-in is the one the supervisor writes' {
    $script = Get-RepoText 'desktop/installer/scripts/Show-RpaConnection.ps1'
    $match = [regex]::Match($script, '\$failure\.Contains\(''([^'']+)''\)')
    $match.Success | Should -BeTrue
    Get-RepoText 'desktop/runner/src/Rpa.Supervisor.Core/SessionManager.cs' | Should -Match ([regex]::Escape($match.Groups[1].Value))
  }

  It 'section 10 of the Windows guide, which the refusals about a new password name, is about the certificates' {
    $script:ModuleSource | Should -Match ([regex]::Escape('(docs/install/windows.md, section 10)'))
    (Get-RepoText 'docs/install/windows.md') -split "`r?`n" | Should -Contain '## 10. Changing the tokens and the certificates'
  }
}
