using Rpa.Runner.Core.Protocol;
using Rpa.Runner.Core.Ui;

namespace Rpa.Runner.Core.Runs;

/// <summary>The active run: its id, export directory, lease and the processes it launched.</summary>
public sealed class RunState
{
    private readonly object _gate = new();
    private readonly HashSet<int> _pids = [];

    internal RunState(string runId, string exportDir, TimeSpan lease, DateTimeOffset deadline)
    {
        RunId = runId;
        ExportDir = exportDir;
        Lease = lease;
        Deadline = deadline;
    }

    public string RunId { get; }

    /// <summary>Helper programs (by full path) whose place passed WindowScope's check in this run. Only an
    /// administrator can change such a place, so a pass holds for the rest of the run; a refusal is never kept.</summary>
    internal System.Collections.Concurrent.ConcurrentDictionary<string, bool> ProtectedHelpers { get; } = new(StringComparer.Ordinal);

    public string ExportDir { get; }
    public TimeSpan Lease { get; }
    internal DateTimeOffset Deadline { get; set; }
    internal int InFlight { get; set; }
    private bool _ended;

    internal bool Ended
    {
        get { lock (_gate) return _ended; }
        set { lock (_gate) _ended = value; }
    }

    /// <summary>Records a launched process; false when the run already ended (the caller must stop the process).
    /// Shares a lock with <see cref="Ended"/>, so cleanup never misses a process added while the run ends.</summary>
    public bool TryAddProcess(int pid)
    {
        lock (_gate)
        {
            if (_ended) return false;
            _pids.Add(pid);
            return true;
        }
    }

    public void AddProcess(int pid)
    {
        if (!TryAddProcess(pid)) throw RpcErrors.NoRun();
    }

    public IReadOnlyCollection<int> Processes
    {
        get { lock (_gate) return _pids.ToArray(); }
    }

    /// <summary>Probe acts the run made (RunnerService.MaxProbesPerRun caps them).</summary>
    internal int Probes { get; set; }

    private readonly HashSet<string> _typedInto = new(StringComparer.Ordinal);
    private readonly HashSet<(int Pid, string ControlType, string AutomationId)> _typedTargets = [];
    private readonly List<string> _typedTexts = [];

    /// <summary>The most typed texts a run keeps for AI repair's picture (older ones are still covered by their control).</summary>
    public const int MaxTypedTexts = 64;

    /// <summary>
    /// Records what the run typed and where, for AI repair's picture (RepairPicture), which covers the control and every
    /// control showing the text: the element's runtime id, its process, type and automation id (which survive the control
    /// being created again; runtime ids do not), and the text as typed (export folder included). Kept in memory for the
    /// run only, never logged or returned.
    /// </summary>
    internal void NoteTyped(int pid, string runtimeId, string controlType, string automationId, string text)
    {
        lock (_gate)
        {
            _typedInto.Add(runtimeId);
            if (automationId.Length > 0) _typedTargets.Add((pid, controlType.ToLowerInvariant(), automationId));
            if (text.Length > 0 && !_typedTexts.Contains(text, StringComparer.Ordinal))
            {
                _typedTexts.Add(text);
                if (_typedTexts.Count > MaxTypedTexts) _typedTexts.RemoveAt(0);
            }
        }
    }

    /// <summary>Whether the run typed into the element: the same runtime id, or the same process, type and automation id.</summary>
    internal bool WasTypedInto(IUiNode element)
    {
        var id = element.Id;
        lock (_gate)
        {
            if (_typedInto.Contains(id)) return true;
            if (_typedTargets.Count == 0) return false;
        }
        var aid = element.AutomationId;
        if (aid.Length == 0) return false;
        var key = (element.ProcessId, element.ControlType.ToLowerInvariant(), aid);
        lock (_gate) return _typedTargets.Contains(key);
    }

    /// <summary>The texts the run typed (at most <see cref="MaxTypedTexts"/>, the latest).</summary>
    internal IReadOnlyList<string> TypedTexts
    {
        get { lock (_gate) return _typedTexts.ToArray(); }
    }

    /// <summary>The run's most recent act: the clipboard's sequence number right before it, and when it finished (or
    /// started, while it is still running). Null before the run's first act. clipboard.read compares against it.</summary>
    internal ActMark? LastAct { get; set; }
}

/// <summary>The clipboard's sequence number before an act of the run, and the time of that act.</summary>
internal sealed record ActMark(uint ClipboardSequence, DateTimeOffset At);

/// <summary>
/// One run at a time (the run lock), held under a lease. run.heartbeat renews the lease, and so does the end of every
/// other request for the run; the lease never expires while a request for the run is still being handled. When the
/// lease expires the run ends exactly as on run.end: the processes it launched are killed, the clipboard is emptied, its
/// export directory is deleted and the lock is released. The clipboard is also emptied before a run begins, so a run
/// starts with nothing an earlier run, or anything else in the session, copied.
/// </summary>
public sealed class RunManager : IDisposable
{
    public const long MinLeaseMs = 5000;
    public const long MaxLeaseMs = 600000;

    /// <summary>The longest reservation run.end may make for the next run.</summary>
    public const long MaxReserveMs = 30000;

    /// <summary>How long the launched apps get, in total, to close by themselves after the close request.</summary>
    public static readonly TimeSpan CloseWait = TimeSpan.FromSeconds(3);
    private static readonly TimeSpan ClosePoll = TimeSpan.FromMilliseconds(100);

    /// <summary>How long run.begin waits for the previous run's cleanup to finish before it answers runner_busy: the
    /// close wait, and 5 seconds for stopping the apps and deleting the export folder (its retries take 2 seconds).</summary>
    public static readonly TimeSpan BeginWait = CloseWait + TimeSpan.FromSeconds(5);

    private readonly object _gate = new();
    private readonly string _exportRoot;
    private readonly IProcessHost _processes;
    private readonly IPathSecurity _paths;
    private readonly TimeProvider _time;
    private readonly RunnerLog _log;
    private readonly Func<bool>? _clearClipboard;
    private RunState? _active;
    private ITimer? _timer;
    private (string RunId, DateTimeOffset Until)? _reserved;

    /// <param name="clearClipboard">Empties the session's clipboard (IDesktop.ClearClipboard): called before every run
    /// begins and at the end of every run, however it ends.</param>
    public RunManager(string exportRoot, IProcessHost processes, TimeProvider time, RunnerLog log, IPathSecurity? paths = null,
        Func<bool>? clearClipboard = null)
    {
        _exportRoot = exportRoot;
        _processes = processes;
        _paths = paths ?? new DefaultPathSecurity();
        _paths.CreatePrivateDirectory(exportRoot);
        _time = time;
        _log = log;
        _clearClipboard = clearClipboard;
    }

    /// <summary>Fires after a run ended (explicitly or by lease), with the run id and the reason.</summary>
    public event Action<string, string>? RunEnded;

    /// <summary>Begins a run. Busy at once while another run is active or reserves the runner. While the previous run is
    /// still being cleaned up (its apps closing, its export folder being deleted) it waits for that, up to
    /// <see cref="BeginWait"/>, and is busy only if the cleanup takes longer: the next run starts on a runner that has
    /// closed the previous run's apps, and does not have to ask again. The caller's thread is held while it waits; ct
    /// (the request's connection closing) ends the wait.</summary>
    public RunState Begin(string runId, long leaseMs, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(runId) || runId.Length > 200) throw RpcErrors.InvalidParamsError("runId must be 1 to 200 characters");
        if (leaseMs is < MinLeaseMs or > MaxLeaseMs)
            throw RpcErrors.InvalidParamsError($"leaseMs must be between {MinLeaseMs} and {MaxLeaseMs}");
        Task? cleanup;
        lock (_gate)
        {
            if (_active is not null || ReservedForAnother(runId)) throw RpcErrors.RunnerBusy();
            cleanup = _cleaning is not null ? _cleanup : null;
        }
        if (cleanup is not null)
        {
            try
            {
                cleanup.WaitAsync(BeginWait, _time, ct).GetAwaiter().GetResult();
            }
            catch (TimeoutException)
            {
                throw RpcErrors.RunnerBusy();
            }
        }
        lock (_gate)
        {
            // Checked again: another run.begin may have taken the runner while this one waited.
            if (_active is not null || _cleaning is not null || ReservedForAnother(runId)) throw RpcErrors.RunnerBusy();
            // Under the lock, and only once the run is sure to begin: a run.begin that ends busy never touches the
            // clipboard of the run that holds the runner. No run is active, so nothing waits on the lock meanwhile.
            ClearClipboard("before the run");
            // The reserved id takes the runner, and the reservation is used up (or it has run out).
            _reserved = null;
            // A fresh, unguessable directory per run; the run id is caller-chosen and never used in the path.
            var dir = Path.Combine(_exportRoot, Guid.NewGuid().ToString("N"));
            _paths.CreatePrivateDirectory(dir);
            var lease = TimeSpan.FromMilliseconds(leaseMs);
            _active = new RunState(runId, Path.GetFullPath(dir), lease, _time.GetUtcNow() + lease);
            _timer?.Dispose();
            _timer = _time.CreateTimer(_ => OnTimer(), null, lease, Timeout.InfiniteTimeSpan);
            _log.Info($"run.begin lease={leaseMs}ms");
            return _active;
        }
    }

    // Under _gate: run.end reserved the runner for another run id, and the reservation still lasts.
    private bool ReservedForAnother(string runId) =>
        _reserved is { } r && _time.GetUtcNow() < r.Until && !string.Equals(r.RunId, runId, StringComparison.Ordinal);

    /// <summary>The active run if the id matches; otherwise no_run.</summary>
    public RunState Get(string? runId)
    {
        lock (_gate)
        {
            if (_active is null || runId is null || !string.Equals(_active.RunId, runId, StringComparison.Ordinal))
                throw RpcErrors.NoRun();
            return _active;
        }
    }

    /// <summary>Marks a request for the run as in flight; disposing renews the lease.</summary>
    public IDisposable Enter(string? runId)
    {
        lock (_gate)
        {
            var run = Get(runId);
            run.InFlight++;
            return new Scope(this, run);
        }
    }

    public void Heartbeat(string? runId)
    {
        lock (_gate)
        {
            var run = Get(runId);
            Renew(run);
        }
    }

    /// <summary>Ends the run. The answer does not wait for the apps to close: cleanup (close request, up to
    /// <see cref="CloseWait"/>, stop, delete the export folder) goes on after it, and the next run.begin waits until it
    /// has finished. Before the close wait existed the answer came after the cleanup; with it the answer could take
    /// longer than the engine's 5 seconds for run.end.</summary>
    public void End(string? runId, string? reserveFor = null, long? reserveMs = null)
    {
        RunState run;
        TaskCompletionSource finished;
        lock (_gate)
        {
            run = Get(runId);
            finished = Detach(run);
            // The reservation counts from now: it covers the cleanup and the next run.begin.
            _reserved = reserveFor is not null && reserveMs is > 0
                ? (reserveFor, _time.GetUtcNow() + TimeSpan.FromMilliseconds(Math.Min(reserveMs.Value, MaxReserveMs)))
                : null;
        }
        _ = CleanupAsync(run, finished, "run.end", polite: true);
    }

    /// <summary>Completes when no cleanup is running (the one after run.end or a lease that ran out).</summary>
    public Task WaitForCleanupAsync()
    {
        lock (_gate) return _cleanup ?? Task.CompletedTask;
    }

    public bool HasActiveRun
    {
        get { lock (_gate) return _active is not null; }
    }

    private void Renew(RunState run)
    {
        run.Deadline = _time.GetUtcNow() + run.Lease;
        _timer?.Change(run.Lease, Timeout.InfiniteTimeSpan);
    }

    private void OnTimer()
    {
        RunState? expired = null;
        TaskCompletionSource finished;
        lock (_gate)
        {
            var run = _active;
            if (run is null) return;
            var now = _time.GetUtcNow();
            if (run.InFlight > 0)
            {
                // Never pull the run out from under a request; re-check shortly after it should have finished.
                _timer?.Change(TimeSpan.FromSeconds(1), Timeout.InfiniteTimeSpan);
                return;
            }
            if (now < run.Deadline)
            {
                _timer?.Change(run.Deadline - now, Timeout.InfiniteTimeSpan);
                return;
            }
            finished = Detach(run);
            expired = run;
        }
        _ = CleanupAsync(expired, finished, "lease expired", polite: true);
    }

    // Under _gate: the run is no longer active, so new requests for it get no_run; run.begin waits for its cleanup,
    // which CleanupAsync does and ends by completing the source returned here (the cleanup task exists from now on).
    private TaskCompletionSource Detach(RunState run)
    {
        run.Ended = true;
        _timer?.Dispose();
        _timer = null;
        _cleaning = run;
        _active = null;
        var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _cleanup = finished.Task;
        return finished;
    }

    private RunState? _cleaning;
    private Task? _cleanup;

    // Starts on the caller's thread and returns at its first wait, so the caller is not held up by the close wait.
    private async Task CleanupAsync(RunState run, TaskCompletionSource finished, string reason, bool polite)
    {
        try
        {
            var pids = run.Processes;
            var asked = new HashSet<int>();
            if (polite)
            {
                // Ask first. Nothing is typed, clicked or answered: an app that asks "Save changes?" gets no answer
                // and is stopped when the wait is over.
                foreach (var pid in pids)
                {
                    if (SafeHasExited(pid)) continue;
                    asked.Add(pid);
                    try { _processes.RequestClose(pid); }
                    catch (Exception e) { _log.Warn($"could not ask a process the run launched to close ({e.GetType().Name})"); }
                }
                var until = _time.GetUtcNow() + CloseWait;
                while (asked.Any(pid => !SafeHasExited(pid)) && _time.GetUtcNow() < until)
                    await Task.Delay(ClosePoll, _time).ConfigureAwait(false);
            }
            foreach (var pid in pids)
            {
                var ended = SafeHasExited(pid);
                _log.Info(!ended && !polite ? $"app pid={pid} was stopped"
                    : !ended ? $"app pid={pid} did not close in {CloseWait.TotalSeconds:0} seconds and was stopped"
                    : asked.Contains(pid) ? $"app pid={pid} closed by itself after the close request"
                    : $"app pid={pid} had already ended");
                // Called for every process, also an ended one: it releases the job (and so stops helpers the app left).
                try { _processes.KillTree(pid); }
                catch (Exception e) { _log.Warn($"could not stop a process the run launched ({e.GetType().Name})"); }
            }
            // After the apps are stopped, so none of them puts anything back on it.
            ClearClipboard("at the end of the run");
            DeleteDirectory(run.ExportDir);
        }
        finally
        {
            lock (_gate) { if (ReferenceEquals(_cleaning, run)) _cleaning = null; }
            _log.Info($"run ended ({reason})");
            try { RunEnded?.Invoke(run.RunId, reason); }
            finally { finished.SetResult(); }
        }
    }

    /// <summary>Empties the clipboard; a failure is logged (never what the clipboard held) and does not stop the run's
    /// start or end.</summary>
    private void ClearClipboard(string when)
    {
        if (_clearClipboard is null) return;
        try
        {
            if (!_clearClipboard()) _log.Warn($"could not clear the clipboard {when}: another application held it open");
        }
        catch (Exception e)
        {
            _log.Warn($"could not clear the clipboard {when} ({e.GetType().Name})");
        }
    }

    private bool SafeHasExited(int pid)
    {
        try { return _processes.HasExited(pid); }
        catch (Exception) { return false; }
    }

    private void DeleteDirectory(string dir)
    {
        for (var attempt = 0; attempt < 10; attempt++)
        {
            try
            {
                if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
                return;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                // A just-killed process may still hold a file for a moment.
                Thread.Sleep(200);
            }
        }
        _log.Warn("could not delete a run's export directory; it is removed at the next start");
    }

    /// <summary>Removes export directories a crashed runner left behind. Called at start.</summary>
    public void SweepStaleExportDirs()
    {
        if (!Directory.Exists(_exportRoot)) return;
        foreach (var d in Directory.GetDirectories(_exportRoot)) DeleteDirectory(d);
    }

    public void Dispose()
    {
        RunState? run;
        TaskCompletionSource? finished = null;
        lock (_gate)
        {
            run = _active;
            if (run is not null) finished = Detach(run);
        }
        // The runner is stopping: no close wait (the apps also die with the runner's jobs).
        if (run is not null) CleanupAsync(run, finished!, "runner stopping", polite: false).GetAwaiter().GetResult();
    }

    private sealed class Scope(RunManager owner, RunState run) : IDisposable
    {
        private int _disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 1) return;
            lock (owner._gate)
            {
                run.InFlight--;
                if (!run.Ended && ReferenceEquals(owner._active, run)) owner.Renew(run);
            }
        }
    }
}
