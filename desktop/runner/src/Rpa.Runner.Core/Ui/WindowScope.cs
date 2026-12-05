using System.Text.RegularExpressions;
using Rpa.Runner.Core.Policy;
using Rpa.Runner.Core.Protocol;
using Rpa.Runner.Core.Runs;

namespace Rpa.Runner.Core.Ui;

/// <summary>
/// Which windows a run may touch: top-level windows owned by a process the run launched (or a descendant of one) whose
/// executable is in the policy's allowedApps, or by a descendant that is one of the policy's helperProcesses (a web
/// view's browser process). Child and owned windows of such a process (its dialogs, menus and pop-ups) are top-level
/// windows of the same process, so they count. Named OS surfaces are ignored: never acted on, never a reason to refuse.
/// For the policy's write controls a helper process of the run counts as the apps it descends from (<see cref="AppExesOf"/>).
/// </summary>
public sealed class WindowScope
{
    /// <summary>OS surfaces (process, and window class where the process also owns ordinary windows).</summary>
    private static readonly (string Exe, string? ClassName)[] OsSurfaces =
    [
        ("ShellExperienceHost.exe", null),
        ("StartMenuExperienceHost.exe", null),
        ("SearchHost.exe", null),
        ("SearchApp.exe", null),
        ("SearchUI.exe", null),
        ("TextInputHost.exe", null),
        ("LockApp.exe", null),
        ("SecurityHealthSystray.exe", null),
        ("SecurityHealthHost.exe", null),
        ("MusNotification.exe", null),
        ("MusNotifyIcon.exe", null),
        ("smartscreen.exe", null),
        ("explorer.exe", "Shell_TrayWnd"),
        ("explorer.exe", "Shell_SecondaryTrayWnd"),
        ("explorer.exe", "Progman"),
        ("explorer.exe", "WorkerW"),
        ("explorer.exe", "NotifyIconOverflowWindow"),
        ("explorer.exe", "Windows.UI.Core.CoreWindow"),
    ];

    private readonly IDesktop _desktop;
    private readonly IProcessHost _processes;
    private readonly RunnerPolicy _policy;
    private readonly IPathSecurity _paths;
    private readonly RunnerLog? _log;
    private readonly HashSet<string> _warned = new(StringComparer.Ordinal);
    private int _helperChecks;

    /// <summary>The checks of a helper program's place whose time the log records: the first, and later ones.</summary>
    private static readonly int[] TimedHelperChecks = [1, 10, 100];

    /// <param name="paths">Tells whether only administrators can change a helper program's place (default: the
    /// platform's answer outside Windows).</param>
    /// <param name="log">Where a helper program that is not counted for its place is reported (once per reason), and
    /// how long the check of its place took (the first time and once later).</param>
    public WindowScope(IDesktop desktop, IProcessHost processes, RunnerPolicy policy, IPathSecurity? paths = null, RunnerLog? log = null)
    {
        _desktop = desktop;
        _processes = processes;
        _policy = policy;
        _paths = paths ?? new DefaultPathSecurity();
        _log = log;
    }

    public string? ExeOf(int pid) => _processes.GetExeName(pid);

    /// <summary>True when the process belongs to the run (launched by it while its id still belongs to it, or a
    /// descendant) and runs one of the policy's pinned executables (by full path, not just the file name), or when it is
    /// a helper process of the policy (its exe on its path pattern) that descends from a process the run launched and
    /// sits where only administrators can change it. A helper is never the run's on its own: the same executable started
    /// by anything else is another application.</summary>
    public bool IsRunProcess(RunState run, int pid)
    {
        var path = _processes.GetExePath(pid);
        var launched = run.Processes;
        if (_policy.IsAllowedPath(path))
            return (launched.Contains(pid) && _processes.IsLaunched(pid)) || _processes.IsDescendantOf(pid, launched);
        return _policy.IsHelperPath(path) && _processes.IsDescendantOf(pid, launched) && IsProtectedHelper(run, path!);
    }

    /// <summary>Whether only administrators can change the helper program and the folders it sits in below the pattern's
    /// fixed folder (the runner checked that folder and those above it at start). Anyone else could put their own
    /// program there, and it would count as the run's.</summary>
    private bool IsProtectedHelper(RunState run, string path)
    {
        // Reading the access rules of each place costs about a millisecond or more, and windows are resolved many times
        // a step, so a pass is kept for the rest of the run, by program path. That is sound: a place that passed can be
        // changed only by an administrator (who can change the policy as well), and the descent check before this one,
        // which ties the process to one the run launched by its start time, still runs every time. A refusal is never
        // kept: the place is checked again.
        if (run.ProtectedHelpers.ContainsKey(path)) return true;
        var watch = System.Diagnostics.Stopwatch.StartNew();
        string? why = null;
        foreach (var place in _policy.HelperPlacesOf(path))
        {
            why = _paths.NonAdminWriteAccess(place);
            if (why is not null) break;
        }
        var check = Interlocked.Increment(ref _helperChecks);
        if (TimedHelperChecks.Contains(check))
            _log?.Info($"helper place check {check} took {watch.Elapsed.TotalMilliseconds.ToString("0.000", System.Globalization.CultureInfo.InvariantCulture)} ms");
        if (why is null)
        {
            run.ProtectedHelpers.TryAdd(path, true);
            return true;
        }
        var note = $"helper process \"{Path.GetFileName(path)}\" at \"{path}\" is not counted as the run's because {why}; " +
                   "install it where only administrators can change files";
        bool first;
        lock (_warned) first = _warned.Add(note);
        if (first) _log?.Warn(note);
        return false;
    }

    /// <summary>Whether the process runs one of the policy's helper executables on its path pattern (whoever started it).</summary>
    public bool IsHelperProcess(int pid) => _policy.IsHelperPath(_processes.GetExePath(pid));

    /// <summary>
    /// The allowed apps a process of the run stands for. For a helper process of the run (a web view's), whose elements
    /// belong to the helper while the policy names the app: every allowed app on its parent chain up to the process the
    /// run launched (the app that hosts it, and a launcher that started that app), even when the helper's executable is
    /// also an allowed app. When the chain does not reach a launched process or holds no allowed app, every app of the
    /// run (<see cref="RunAppExes"/>). For an allowed app's process of the run: its own exe name. Empty for a process
    /// that is not the run's. A reused parent id can only add names, never take the launched process's away.
    /// </summary>
    public IReadOnlyList<string> AppExesOf(RunState run, int pid)
    {
        var path = _processes.GetExePath(pid);
        var launched = run.Processes;
        if (_policy.IsHelperPath(path))
        {
            if (!launched.Contains(pid) && !_processes.IsDescendantOf(pid, launched)) return [];
            var names = new List<string>();
            var reached = launched.Contains(pid);
            var cur = pid;
            for (var i = 0; i < 32 && !reached; i++)
            {
                if (_processes.GetParentPid(cur) is not int parent || parent == cur) break;
                if (_policy.IsAllowedPath(_processes.GetExePath(parent)) && _processes.GetExeName(parent) is { } name) names.Add(name);
                reached = launched.Contains(parent);
                cur = parent;
            }
            if (!reached || names.Count == 0) names.AddRange(RunAppExes(run));
            return names.Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        }
        if (_policy.IsAllowedPath(path) && (launched.Contains(pid) || _processes.IsDescendantOf(pid, launched)))
            return _processes.GetExeName(pid) is { } own ? [own] : [];
        return [];
    }

    /// <summary>The exe names of the run's allowed apps: those it launched and their descendants that show a window. When
    /// none can be told, every allowed app's of the policy (so a check that tries them all never runs out of names).</summary>
    public IReadOnlyList<string> RunAppExes(RunState run)
    {
        var launched = run.Processes;
        var pids = new HashSet<int>(launched);
        foreach (var w in _desktop.GetTopLevelWindows())
        {
            try { pids.Add(w.ProcessId); }
            catch (ElementGoneException) { }
        }
        var names = pids
            .Where(pid => _policy.IsAllowedPath(_processes.GetExePath(pid)) && (launched.Contains(pid) || _processes.IsDescendantOf(pid, launched)))
            .Select(pid => _processes.GetExeName(pid))
            .OfType<string>()
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        return names.Count > 0 ? names : _policy.AllowedApps.Select(a => a.Exe).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
    }

    /// <summary>
    /// The exe names a write control's entry may name for an element of the process: its own and the apps it stands for
    /// (<see cref="AppExesOf"/>), so an entry naming either holds. Fails closed: a helper process that is not the run's
    /// gets every app of the run. Only for checks where a match refuses; never for one where a match allows.
    /// </summary>
    public IReadOnlyList<string> WriteControlExesOf(RunState run, int pid)
    {
        var names = new List<string>();
        if (ExeOf(pid) is { } own) names.Add(own);
        var apps = AppExesOf(run, pid);
        if (apps.Count > 0) names.AddRange(apps);
        else if (IsHelperProcess(pid)) names.AddRange(RunAppExes(run));
        return names;
    }

    public bool IsOsSurface(IUiNode window)
    {
        var exe = _processes.GetExeName(window.ProcessId);
        if (exe is null) return false;
        var cls = SafeClass(window);
        return OsSurfaces.Any(s => string.Equals(s.Exe, exe, StringComparison.OrdinalIgnoreCase) &&
                                   (s.ClassName is null || string.Equals(s.ClassName, cls, StringComparison.Ordinal)));
    }

    /// <summary>The run's windows matching the selector, front to back. A selector that only matches windows of other
    /// applications is a policy refusal (an OS surface is not a match).</summary>
    public IReadOnlyList<IUiNode> RunWindows(RunState run, WindowSel? sel)
    {
        var allowed = new List<IUiNode>();
        string? refusedExe = null;
        var refusedIsAllowedApp = false;
        foreach (var w in _desktop.GetTopLevelWindows())
        {
            bool matches;
            try { matches = sel is null || Matches(w, sel); }
            catch (ElementGoneException) { continue; }
            if (!matches) continue;
            if (IsRunProcess(run, w.ProcessId)) allowed.Add(w);
            else if (sel is not null && refusedExe is null && !IsOsSurface(w))
            {
                refusedExe = _processes.GetExeName(w.ProcessId) ?? "unknown";
                refusedIsAllowedApp = _policy.IsAllowedPath(_processes.GetExePath(w.ProcessId));
            }
        }
        if (allowed.Count == 0 && refusedExe is not null)
        {
            // An allowed app's own executable that the run did not start: most often a copy left open, or an app that
            // keeps one window and handed the run's launch over to it.
            throw refusedIsAllowedApp
                ? RpcErrors.OtherCopy(sel!, refusedExe)
                : RpcErrors.PolicyRefused($"the window {sel} belongs to \"{refusedExe}\", which is not an application this run launched from the allowed list");
        }
        return allowed;
    }

    /// <summary>The run's current window: the foreground window if it is the run's, else the front-most run window.</summary>
    public IUiNode? CurrentWindow(RunState run, WindowSel? sel = null)
    {
        if (sel is null)
        {
            var fg = _desktop.GetForegroundWindow();
            if (fg is not null && IsRunProcess(run, fg.ProcessId)) return fg;
        }
        return RunWindows(run, sel).FirstOrDefault();
    }

    public bool Matches(IUiNode w, WindowSel sel)
    {
        if (sel.Exe is not null &&
            !string.Equals(_processes.GetExeName(w.ProcessId), sel.Exe, StringComparison.OrdinalIgnoreCase)) return false;
        if (sel.Title is not null && !string.Equals(w.Name, sel.Title, StringComparison.Ordinal)) return false;
        if (sel.AutomationId is not null && !string.Equals(w.AutomationId, sel.AutomationId, StringComparison.Ordinal)) return false;
        if (sel.ClassName is not null && !string.Equals(w.ClassName, sel.ClassName, StringComparison.Ordinal)) return false;
        if (sel.TitlePattern is not null)
        {
            try
            {
                if (!Regex.IsMatch(w.Name, sel.TitlePattern, RegexOptions.None, TimeSpan.FromMilliseconds(100))) return false;
            }
            catch (RegexMatchTimeoutException) { return false; }
        }
        return true;
    }

    private static string SafeClass(IUiNode w)
    {
        try { return w.ClassName; }
        catch (ElementGoneException) { return ""; }
    }
}

/// <summary>The element went away while the runner was reading it (the UI changed). Callers retry.</summary>
public sealed class ElementGoneException(string message, Exception? inner = null) : Exception(message, inner);
