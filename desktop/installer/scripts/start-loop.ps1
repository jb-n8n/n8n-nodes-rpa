# The loop start-runner.ps1 and start-browser.ps1 share: starts one program inside the signed-in bot user's session and
# starts it again whenever it exits. The caller sets the program's environment first and passes what differs:
#
#   -Name              names the log files: logs\<Name>.out.log, <Name>.err.log (the two runs before in
#                      <Name>.*.1.log and <Name>.*.2.log) and start-<Name>.log
#   -Label             what the program is called in start-<Name>.log
#   -Exe, -Arguments   the program and its command line arguments
#   -WorkingDirectory  where it runs
#   -Target            the file named in start-<Name>.log; the loop waits while it or -Exe is missing
param(
  [Parameter(Mandatory = $true)][string]$Name,
  [Parameter(Mandatory = $true)][string]$Label,
  [Parameter(Mandatory = $true)][string]$Exe,
  [string]$Arguments = '',
  [Parameter(Mandatory = $true)][string]$WorkingDirectory,
  [Parameter(Mandatory = $true)][string]$Target
)
$ErrorActionPreference = 'Continue'
$logDir = Join-Path (Join-Path $env:ProgramData 'RPA Runner') 'logs'

# The rule every log of the package follows (RotatingLogFile in the runner): <name>.1.log becomes <name>.2.log, replacing
# the one there, and <name>.log becomes <name>.1.log. A step that fails stops the rest, so nothing older is replaced.
function Move-RpaLog([string]$Path) {
  $stem = $Path.Substring(0, $Path.Length - 4)
  try {
    if (Test-Path -LiteralPath "$stem.1.log") { Move-Item -Force -LiteralPath "$stem.1.log" -Destination "$stem.2.log" -ErrorAction Stop }
    if (Test-Path -LiteralPath $Path) { Move-Item -Force -LiteralPath $Path -Destination "$stem.1.log" -ErrorAction Stop }
  } catch { }
}

# A line in start-<Name>.log, which rotates at 50 MiB. A link at its name is not written through. A line that cannot be
# written, for example while another program reads the file or a virus scanner checks it, is tried again: five tries,
# 200 ms apart. After the last one the line is dropped and the loop goes on.
function Log([string]$message) {
  $file = Join-Path $logDir "start-$Name.log"
  $line = '{0} {1}' -f (Get-Date -Format o), $message
  for ($try = 1; $try -le 5; $try++) {
    try {
      $item = Get-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
      if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
      if ($item -and $item.Length + $line.Length + 2 -gt 50MB) { Move-RpaLog $file }
      Add-Content -LiteralPath $file -Value $line -ErrorAction Stop
      return
    } catch {
      if ($try -lt 5) { Start-Sleep -Milliseconds 200 }
    }
  }
}

$waiting = $false
while ($true) {
  # An upgrade replaces the program files; until they are back, check every 30 seconds.
  if (-not ((Test-Path -LiteralPath $Exe) -and (Test-Path -LiteralPath $Target))) {
    if (-not $waiting) { Log "$Label not found at $Target; checking every 30 s"; $waiting = $true }
    Start-Sleep -Seconds 30
    continue
  }
  $waiting = $false
  # The program's output starts a new file at each start; the two runs before are kept. Within a run the runner stops
  # its output at 50 MiB (its lines go on in runner.log).
  foreach ($stream in 'out', 'err') { Move-RpaLog (Join-Path $logDir "$Name.$stream.log") }
  $start = @{
    FilePath               = $Exe
    WorkingDirectory       = $WorkingDirectory
    NoNewWindow            = $true
    PassThru               = $true
    RedirectStandardOutput = Join-Path $logDir "$Name.out.log"
    RedirectStandardError  = Join-Path $logDir "$Name.err.log"
  }
  if ($Arguments) { $start.ArgumentList = $Arguments }
  Log "starting $Target"
  try {
    # WaitForExit, not -Wait: -Wait would also wait for what the program launched (apps, the browser). Reading Handle
    # first keeps ExitCode available after the process ends.
    $process = Start-Process @start
    $null = $process.Handle
    $process.WaitForExit()
    Log ('{0} exited with code {1}; starting it again in 10 s' -f $Label, $process.ExitCode)
  } catch {
    Log ('{0} failed to start: {1}; trying again in 10 s' -f $Label, $_.Exception.Message)
  }
  Start-Sleep -Seconds 10
}
