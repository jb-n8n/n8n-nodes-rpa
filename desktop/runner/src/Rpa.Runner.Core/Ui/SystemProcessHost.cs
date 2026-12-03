using System.Diagnostics;

namespace Rpa.Runner.Core.Ui;

/// <summary>Processes through System.Diagnostics.Process. Parent ids come from /proc on Linux; Windows overrides
/// <see cref="GetParentPid"/>. Keeps a handle to every process it started until <see cref="KillTree"/> (on Windows the
/// operating system then does not give that process id to another process), and records each one's start time, so a
/// process that got the id after it ended is never taken for it (on Linux the id is free again once the process ends).</summary>
public class SystemProcessHost : IProcessHost
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<int, Process> _started = new();
    private readonly System.Collections.Concurrent.ConcurrentDictionary<int, DateTime> _startTimes = new();

    public virtual int Start(string exePath, IReadOnlyList<string> args)
    {
        var psi = StartInfo(exePath, args);
        var p = Process.Start(psi) ?? throw new InvalidOperationException("the process did not start");
        _started[p.Id] = p;
        NoteStarted(p.Id);
        AfterStart(p);
        return p.Id;
    }

    /// <summary>Records the start time of a process this host just started: from then on its id counts as that process
    /// only while the process holding the id has this start time. A start that cannot be read is not recorded, so the id
    /// never counts (fail closed).</summary>
    protected void NoteStarted(int pid)
    {
        if (GetStartTime(pid) is DateTime start) _startTimes[pid] = start;
        else _startTimes.TryRemove(pid, out _);
    }

    public virtual bool IsLaunched(int pid) => IsSameProcess(pid, GetStartTime(pid));

    private bool IsSameProcess(int pid, DateTime? start) =>
        start is DateTime s && _startTimes.TryGetValue(pid, out var recorded) && recorded == s;

    /// <summary>No shell, the app's own folder as working directory, and none of the runner's settings in the
    /// environment (RPA_RUNNER_*: the token, its file, the policy path), so a launched app never inherits them.</summary>
    public static ProcessStartInfo StartInfo(string exePath, IReadOnlyList<string> args)
    {
        var psi = new ProcessStartInfo(exePath)
        {
            UseShellExecute = false,
            WorkingDirectory = Path.GetDirectoryName(exePath) ?? Environment.CurrentDirectory,
        };
        foreach (var a in args) psi.ArgumentList.Add(a);
        foreach (var key in psi.Environment.Keys.Where(k => k.StartsWith("RPA_RUNNER_", StringComparison.OrdinalIgnoreCase)).ToList())
            psi.Environment.Remove(key);
        return psi;
    }

    /// <summary>Hook for platform waits (Windows waits for the app to become idle).</summary>
    protected virtual void AfterStart(Process p)
    {
    }

    public virtual string? GetExeName(int pid)
    {
        try
        {
            using var p = Process.GetProcessById(pid);
            return OperatingSystem.IsWindows() ? p.ProcessName + ".exe" : p.ProcessName;
        }
        catch (Exception e) when (e is ArgumentException or InvalidOperationException)
        {
            return null;
        }
    }

    public virtual string? GetExePath(int pid)
    {
        try
        {
            using var p = Process.GetProcessById(pid);
            return p.MainModule?.FileName;
        }
        catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException)
        {
            return null;
        }
    }

    public virtual int? GetParentPid(int pid)
    {
        if (!OperatingSystem.IsLinux()) return null;
        try
        {
            var stat = File.ReadAllText($"/proc/{pid}/stat");
            var close = stat.LastIndexOf(')');
            var fields = stat[(close + 2)..].Split(' ');
            return int.Parse(fields[1], System.Globalization.CultureInfo.InvariantCulture);
        }
        catch (Exception e) when (e is IOException or FormatException or IndexOutOfRangeException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    public virtual bool IsDescendantOf(int pid, IReadOnlyCollection<int> roots)
    {
        var child = pid;
        var childStart = GetStartTime(child);
        for (var i = 0; i < 16 && childStart is not null; i++)
        {
            if (GetParentPid(child) is not int parent || parent == child) return false;
            var parentStart = GetStartTime(parent);
            // A parent that started after its "child" is a reused id, not the real parent.
            if (parentStart is null || parentStart > childStart) return false;
            // A root's id counts only while it belongs to the process this host started: after that process ended,
            // another one may hold the id and start processes of its own, which then started after their parent.
            if (roots.Contains(parent) && IsSameProcess(parent, parentStart)) return true;
            child = parent;
            childStart = parentStart;
        }
        return false;
    }

    /// <summary>When the process started, or null when that cannot be read (it ended, or access is denied). Used only to
    /// order processes and to tell one from a later process with the same id.</summary>
    protected virtual DateTime? GetStartTime(int pid)
    {
        if (OperatingSystem.IsLinux()) return LinuxStartTicks(pid);
        try
        {
            using var p = Process.GetProcessById(pid);
            return p.StartTime.ToUniversalTime();
        }
        catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException)
        {
            return null;
        }
    }

    /// <summary>Field 22 of /proc/&lt;pid&gt;/stat: the start in clock ticks after boot, fixed for the life of the process
    /// (Process.StartTime on Linux is worked out from the boot time at each call). On a scale of its own: only compared.</summary>
    private static DateTime? LinuxStartTicks(int pid)
    {
        try
        {
            var stat = File.ReadAllText($"/proc/{pid}/stat");
            var close = stat.LastIndexOf(')');
            var fields = stat[(close + 2)..].Split(' ');
            return new DateTime(long.Parse(fields[19], System.Globalization.CultureInfo.InvariantCulture), DateTimeKind.Utc);
        }
        catch (Exception e) when (e is IOException or FormatException or IndexOutOfRangeException or ArgumentOutOfRangeException or OverflowException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    /// <summary>Asks the main window of a process this host started to close (no input is sent).</summary>
    public virtual void RequestClose(int pid)
    {
        if (!_started.TryGetValue(pid, out var p)) return;
        try { if (!p.HasExited) p.CloseMainWindow(); }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception) { /* gone, or exiting */ }
    }

    public virtual bool HasExited(int pid)
    {
        if (!_started.TryGetValue(pid, out var p)) return true;
        try { return p.HasExited; }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception) { return true; }
    }

    /// <summary>Kills a process this host started (never another process that happens to have the id).</summary>
    public virtual void KillTree(int pid)
    {
        _startTimes.TryRemove(pid, out _);
        if (!_started.TryRemove(pid, out var p)) return;
        using (p)
        {
            try
            {
                if (!p.HasExited)
                {
                    p.Kill(entireProcessTree: true);
                    p.WaitForExit(5000);
                }
            }
            catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception)
            {
                // Already gone, or exiting.
            }
        }
    }
}
