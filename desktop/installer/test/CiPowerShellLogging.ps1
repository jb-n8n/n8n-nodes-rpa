# PowerShell's own logging, turned on as a company's group policy turns it on, for the desktop workflow's Windows tests
# (dot-sourced; Windows PowerShell 5.1 and PowerShell 7 alike, as an administrator):
#
#   - module logging for every module (*): event 4103, which records each command with the values given to it;
#   - script block logging: event 4104, the text of every script block;
#   - transcription, with the invocation header, into a folder of the test's own;
#
# each by its policy keys for Windows PowerShell (HKLM\SOFTWARE\Policies\Microsoft\Windows\PowerShell) and for
# PowerShell 7 (HKLM\SOFTWARE\Policies\Microsoft\PowerShellCore), and process creation events with their command lines
# (event 4688). A test plants demo values of the installer's secrets (Add-CiPlantedValue), runs the install paths, and
# Test-CiPowerShellLogs looks for each value in the event logs Microsoft-Windows-PowerShell/Operational,
# PowerShellCore/Operational and Windows PowerShell, in every transcript, and in the command line of every process
# started since. A probe that Enable-CiPowerShellLogging runs in both PowerShells must be found in each of those places,
# so that a run where the logging did not take effect cannot pass.
#
# The functions here are a script's, not a module's, and hand a planted value to methods only: module logging records
# what is given to a cmdlet or to a module's function. The process of a test script that holds the values in commands of
# its own (Add-CiHarnessProcess, and the process that runs Test-CiPowerShellLogs) is left out of the event logs and the
# transcripts.

$script:CiPolicyRoots = @('SOFTWARE\Policies\Microsoft\Windows\PowerShell', 'SOFTWARE\Policies\Microsoft\PowerShellCore')

function Set-CiPolicyValue([string]$Key, [string]$Name, $Value, [Microsoft.Win32.RegistryValueKind]$Kind) {
  $opened = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($Key)
  try { $opened.SetValue($Name, $Value, $Kind) } finally { $opened.Dispose() }
}

function Get-CiTool([string]$Name) { Join-Path (Join-Path $env:SystemRoot 'System32') $Name }

# Turns the logging on (the files of -Folder: transcripts\, started.txt, probe.txt, planted.txt, harness.txt), makes the
# PowerShell event logs large enough for the run, and runs the probe in both PowerShells.
function Enable-CiPowerShellLogging([string]$Folder) {
  $transcripts = Join-Path $Folder 'transcripts'
  [void][IO.Directory]::CreateDirectory($transcripts)
  # A bot user's PowerShell (the tasks in its session) writes its transcript there too, as a company's share allows.
  & (Get-CiTool 'icacls.exe') $transcripts /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
  if ($LASTEXITCODE) { throw "icacls could not open $transcripts to the users of this machine" }
  foreach ($root in $script:CiPolicyRoots) {
    Set-CiPolicyValue "$root\ModuleLogging" 'EnableModuleLogging' 1 DWord
    Set-CiPolicyValue "$root\ModuleLogging\ModuleNames" '*' '*' String
    Set-CiPolicyValue "$root\ScriptBlockLogging" 'EnableScriptBlockLogging' 1 DWord
    Set-CiPolicyValue "$root\Transcription" 'EnableTranscripting' 1 DWord
    Set-CiPolicyValue "$root\Transcription" 'OutputDirectory' $transcripts String
    Set-CiPolicyValue "$root\Transcription" 'EnableInvocationHeader' 1 DWord
  }
  # PowerShell 7 writes to its event log only once its event provider is registered ($PSHOME\RegisterManifest.ps1).
  $pwsh = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
  if (-not (Test-Path -LiteralPath $pwsh)) { throw "PowerShell 7 is not at $pwsh" }
  $listed = $null
  try { $listed = Get-WinEvent -ListLog 'PowerShellCore/Operational' -ErrorAction Stop } catch { }
  if (-not $listed) {
    & $pwsh -NoProfile -NonInteractive -File (Join-Path (Split-Path -Parent $pwsh) 'RegisterManifest.ps1')
    if ($LASTEXITCODE) { throw "RegisterManifest.ps1 of PowerShell 7 ended with $LASTEXITCODE" }
  }
  $wevtutil = Get-CiTool 'wevtutil.exe'
  foreach ($log in 'Microsoft-Windows-PowerShell/Operational', 'PowerShellCore/Operational') {
    & $wevtutil sl $log /e:true /ms:1073741824
    if ($LASTEXITCODE) { throw "wevtutil could not set up $log" }
  }
  & $wevtutil sl 'Windows PowerShell' /ms:1073741824
  if ($LASTEXITCODE) { throw 'wevtutil could not set up the Windows PowerShell log' }
  # Process creation events with their command lines (the subcategory by its GUID: names are localized).
  & (Get-CiTool 'auditpol.exe') /set /subcategory:'{0CCE922B-69AE-11D9-BED3-505054503030}' /success:enable | Out-Null
  if ($LASTEXITCODE) { throw 'auditpol could not turn on process creation auditing' }
  Set-CiPolicyValue 'SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\Audit' 'ProcessCreationIncludeCmdLine_Enabled' 1 DWord

  $started = Join-Path $Folder 'started.txt'
  if (-not (Test-Path -LiteralPath $started)) { [IO.File]::WriteAllText($started, [DateTime]::UtcNow.AddSeconds(-5).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')) }
  $marker = 'rpa-ci-logging-probe-' + [guid]::NewGuid().ToString('N')
  [IO.File]::WriteAllText((Join-Path $Folder 'probe.txt'), $marker)
  foreach ($exe in (Get-CiTool 'WindowsPowerShell\v1.0\powershell.exe'), $pwsh) {
    $said = @(& $exe -NoProfile -NonInteractive -Command "Write-Output '$marker'")
    if ($LASTEXITCODE -or ($said -join '') -ne $marker) { throw "the probe in $exe did not run" }
  }
  Write-Host "PowerShell's module logging (*), script block logging and transcription into $transcripts are on for Windows PowerShell and PowerShell 7, and so is process creation auditing with command lines"
}

# A demo value of a secret to look for, and what it is (-Label). Appended to planted.txt with a method, so that no
# command is given the value.
function Add-CiPlantedValue([string]$Folder, [string]$Label, [string]$Value) {
  if ($Label.Contains("`t") -or $Value.Length -lt 8 -or $Value.IndexOfAny([char[]]"`t`r`n<>&'`"") -ge 0) { throw "the planted value for $Label is shorter than 8 characters or holds a character the search cannot take" }
  [IO.File]::AppendAllText((Join-Path $Folder 'planted.txt'), ('{0}{1}{2}{3}' -f $Label, "`t", $Value, "`n"))
}

# The process -Id of a test script that holds the planted values in commands of its own: its events and transcript are
# not looked at.
function Add-CiHarnessProcess([string]$Folder, [int]$Id) {
  [IO.File]::AppendAllText((Join-Path $Folder 'harness.txt'), ('{0}{1}' -f $Id, "`n"))
}

# Runs -FilePath (a program or a .cmd) with -Arguments and -Text as the first line of its input, as a job gives a
# secret to a command on its input, and returns its exit code (Code) and the lines of its output (Lines). The text goes
# to the input stream with methods: piped in PowerShell (`$text | & program`), it would go through Out-String, whose
# input module logging records.
function Invoke-CiWithInput([string]$FilePath, [string]$Arguments, [string]$Text) {
  $start = New-Object Diagnostics.ProcessStartInfo
  $start.FileName = $FilePath
  $start.Arguments = $Arguments
  $start.UseShellExecute = $false
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $process = [Diagnostics.Process]::Start($start)
  try {
    $output = $process.StandardOutput.ReadToEndAsync()
    $errors = $process.StandardError.ReadToEndAsync()
    $bytes = (New-Object Text.UTF8Encoding $false).GetBytes($Text + "`n")
    $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $process.StandardInput.Close()
    $process.WaitForExit()
    $said = $output.Result.TrimEnd("`r", "`n")
    if ($errors.Result.Trim()) { Write-Host ('  (error output) {0}' -f $errors.Result.Trim()) }
    $lines = @()
    if ($said) { $lines = $said -split "`r?`n" }
    @{ Code = $process.ExitCode; Lines = $lines }
  } finally { $process.Dispose() }
}

# The events of -Log that -Query selects, each as its XML text.
function Get-CiEventTexts([string]$Log, [string]$Query, [string]$Folder) {
  $file = Join-Path $Folder ('events-{0}.xml' -f ($Log -replace '[^A-Za-z0-9]', '-'))
  $process = Start-Process -FilePath (Get-CiTool 'wevtutil.exe') -ArgumentList 'qe', "`"$Log`"", "/q:`"$Query`"", '/f:xml' -NoNewWindow -Wait -PassThru -RedirectStandardOutput $file
  if ($process.ExitCode -ne 0) { throw "wevtutil could not read $Log (exit code $($process.ExitCode))" }
  $text = [IO.File]::ReadAllText($file)
  [IO.File]::Delete($file)
  @($text -split '</Event>' | Where-Object { $_.Contains('<Event') })
}

# Up to 200 characters around the first copy of -Value in -Text, with each copy of it replaced by <-Label>.
function Get-CiContext([string]$Text, [string]$Value, [string]$Label) {
  $at = $Text.IndexOf($Value)
  $from = [Math]::Max(0, $at - 140)
  $part = $Text.Substring($from, [Math]::Min($Text.Length - $from, $at - $from + $Value.Length + 60))
  $part = $part.Replace($Value, "<$Label>").Replace('&quot;', '"').Replace('&#xD;', ' ').Replace('&#xA;', ' ').Replace('&lt;', '<').Replace('&gt;', '>')
  ($part -replace '\s+', ' ').Trim()
}

# Looks for every planted value of -Folder, and for the probe, in the PowerShell event logs, the transcripts and the
# command lines of the processes started since the logging was turned on; a program named in -AllowedPrograms (the
# file name, such as msiexec.exe, which the administrator gives the values to) may have them on its command line.
# Writes each finding, and returns the problems (none when nothing was found and the probe was found everywhere).
function Test-CiPowerShellLogs([string]$Folder, [string[]]$AllowedPrograms = @(), [int]$MinimumValues = 1) {
  $problems = New-Object Collections.Generic.List[string]
  $values = New-Object Collections.Generic.List[object]
  foreach ($line in [IO.File]::ReadAllLines((Join-Path $Folder 'planted.txt'))) {
    $tab = $line.IndexOf("`t")
    if ($tab -gt 0) { $values.Add(@{ Label = $line.Substring(0, $tab); Value = $line.Substring($tab + 1) }) }
  }
  if ($values.Count -lt $MinimumValues) { $problems.Add("only $($values.Count) planted values to look for, not $MinimumValues") }
  $skip = @($PID)
  $harnessFile = Join-Path $Folder 'harness.txt'
  if (Test-Path -LiteralPath $harnessFile) { $skip += @([IO.File]::ReadAllLines($harnessFile) | Where-Object { $_ } | ForEach-Object { [int]$_ }) }
  $since = [IO.File]::ReadAllText((Join-Path $Folder 'started.txt'))
  $marker = [IO.File]::ReadAllText((Join-Path $Folder 'probe.txt'))
  Write-Host ("Looking for {0} planted values ({1}) since {2}, leaving out processes {3}" -f $values.Count, (($values | ForEach-Object { $_.Label }) -join '; '), $since, ($skip -join ', '))
  $probe = @{}
  $count = @{ Found = 0 }
  $report = {
    param($where, $processId, $text)
    foreach ($entry in $values) {
      if ($text.Contains($entry.Value)) {
        Write-Host ('::error::{0} is in {1} (process {2}): {3}' -f $entry.Label, $where, $processId, (Get-CiContext $text $entry.Value $entry.Label))
        $count.Found++
      }
    }
  }

  foreach ($log in 'Microsoft-Windows-PowerShell/Operational', 'PowerShellCore/Operational', 'Windows PowerShell') {
    $query = "*[System[TimeCreated[@SystemTime>='$since']]]"
    $events = Get-CiEventTexts $log $query $Folder
    $read = 0
    foreach ($xml in $events) {
      $id = if ($xml -match '<EventID[^>]*>(\d+)</EventID>') { $Matches[1] } else { '?' }
      $processId = if ($xml -match "<Execution ProcessID='(\d+)'") { [int]$Matches[1] } else { 0 }
      if ($xml.Contains($marker)) { $probe["$log $id"] = $true }
      if ($processId -and $skip -contains $processId) { continue }
      $read++
      & $report "$log event $id" $processId $xml
    }
    Write-Host ("  {0}: {1} events since then, {2} read" -f $log, $events.Count, $read)
    $info = Get-WinEvent -ListLog $log
    if ($info.FileSize -gt 0.9 * $info.MaximumSizeInBytes) { $problems.Add("$log is nearly full ($($info.FileSize) of $($info.MaximumSizeInBytes) bytes): events may have been overwritten") }
  }

  $files = @(Get-ChildItem -LiteralPath (Join-Path $Folder 'transcripts') -Recurse -File -ErrorAction SilentlyContinue)
  $read = 0
  foreach ($file in $files) {
    # A PowerShell that still runs (this one among them) holds its transcript open.
    $stream = [IO.File]::Open($file.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
    try { $text = (New-Object IO.StreamReader $stream).ReadToEnd() } finally { $stream.Dispose() }
    $processId = if ($text -match 'Process ID: (\d+)') { [int]$Matches[1] } else { 0 }
    if ($text.Contains($marker)) {
      if ($text -match 'PSVersion: 5\.1') { $probe['transcript 5.1'] = $true } elseif ($text -match 'PSVersion: 7\.') { $probe['transcript 7'] = $true }
    }
    if ($processId -and $skip -contains $processId) { continue }
    $read++
    & $report "the transcript $($file.Name)" $processId $text
  }
  Write-Host ("  transcripts: {0} files, {1} read" -f $files.Count, $read)

  $created = Get-CiEventTexts 'Security' "*[System[EventID=4688 and TimeCreated[@SystemTime>='$since']]]" $Folder
  foreach ($xml in $created) {
    $program = if ($xml -match "<Data Name='NewProcessName'>([^<]*)</Data>") { $Matches[1] } else { '' }
    $commandLine = if ($xml -match "<Data Name='CommandLine'>([^<]*)</Data>") { $Matches[1] } else { '' }
    if ($commandLine.Contains($marker)) { $probe['command line'] = $true }
    if ($AllowedPrograms -contains [IO.Path]::GetFileName($program)) { continue }
    & $report "the command line of $program (event 4688)" 0 $commandLine
  }
  Write-Host ("  process creation: {0} events" -f $created.Count)

  foreach ($place in 'Microsoft-Windows-PowerShell/Operational 4103', 'Microsoft-Windows-PowerShell/Operational 4104', 'Windows PowerShell 800', 'PowerShellCore/Operational 4103', 'PowerShellCore/Operational 4104', 'transcript 5.1', 'transcript 7', 'command line') {
    if (-not $probe[$place]) { $problems.Add("the probe is not in ${place}: that logging was not on, so its absence of planted values proves nothing") }
  }
  if ($count.Found -gt 0) { $problems.Add("$($count.Found) copies of planted values were found") }
  foreach ($problem in $problems) { Write-Host "::error::$problem" }
  if ($problems.Count -eq 0) { Write-Host "No planted value is in a PowerShell event log, a transcript or a command line, and the probe is in each of them" }
  ,$problems.ToArray()
}
