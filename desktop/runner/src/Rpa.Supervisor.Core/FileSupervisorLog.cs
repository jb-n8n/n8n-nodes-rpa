using System.Globalization;
using Rpa.Runner.Core;

namespace Rpa.Supervisor.Core;

/// <summary>
/// The supervisor's log file, in a folder the installer creates and only SYSTEM and administrators can write (this
/// class does not create it). The same failure line again within 30 s is counted instead of written; when it is
/// written again, the count follows it. Info lines are always written: they are events (a sign-in, a sign-out). The file
/// rotates as every log of the Windows package does (RotatingLogFile, compiled in from the runner): at 50 MiB it moves
/// to &lt;name&gt;.1.log, that one to &lt;name&gt;.2.log, and a new one starts. Two processes write it: the service and
/// RpaSupervisor.exe enroll (rpa enroll). A line that cannot be written is dropped: the log never stops the supervisor.
/// The RPA Supervisor opens the file without following a link (open); by default a link at the name is refused.
/// </summary>
public sealed class FileSupervisorLog : ISupervisorLog
{
    private static readonly TimeSpan RepeatInterval = TimeSpan.FromSeconds(30);
    private const int MaxRemembered = 256;

    private readonly RotatingLogFile _file;
    private readonly TimeProvider _time;
    private readonly object _gate = new();
    private readonly Dictionary<string, (DateTimeOffset WrittenAt, int Left)> _recent = new(StringComparer.Ordinal);

    /// <param name="maxBytes">The size at which the file rotates: 50 MiB (tests give a smaller one).</param>
    /// <param name="open">Opens the file at its end for writing, making it when it is missing, and lets others only read
    /// it while it is open; throws IOException or UnauthorizedAccessException when it does not, and then the line is
    /// dropped.</param>
    public FileSupervisorLog(string path, TimeProvider time, long maxBytes = RotatingLogFile.MaxBytes, Func<string, Stream>? open = null)
    {
        _time = time;
        _file = new RotatingLogFile(path, maxBytes, open);
    }

    public void Info(string message)
    {
        lock (_gate) Append(_time.GetUtcNow(), $"INFO {message}");
    }

    public void Failure(SessionFailure? reason, string message)
    {
        var text = reason is { } r ? $"FAIL {r}: {message}" : $"FAIL {message}";
        lock (_gate)
        {
            var now = _time.GetUtcNow();
            var suffix = "";
            if (_recent.TryGetValue(text, out var seen))
            {
                if (now - seen.WrittenAt < RepeatInterval)
                {
                    _recent[text] = seen with { Left = seen.Left + 1 };
                    return;
                }
                if (seen.Left > 0) suffix = $" ({seen.Left} more {(seen.Left == 1 ? "time" : "times")} since it was last written)";
            }
            Forget(now);
            _recent[text] = (now, 0);
            Append(now, text + suffix);
        }
    }

    // Under _gate. Never throws (RotatingLogFile.Append).
    private void Append(DateTimeOffset now, string text) =>
        _file.Append($"{now.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)} {text}{Environment.NewLine}");

    // Keeps the memory of written lines small: lines older than the interval are no longer needed.
    private void Forget(DateTimeOffset now)
    {
        if (_recent.Count < MaxRemembered) return;
        foreach (var (key, value) in _recent.ToArray())
            if (now - value.WrittenAt >= RepeatInterval) _recent.Remove(key);
    }
}
