using System.Text;

namespace Rpa.Runner.Core;

// One file that two projects compile: the runner (RunnerLog) and the RPA Supervisor (Rpa.Supervisor.Core links this
// file for FileSupervisorLog). The two cannot share an assembly: the supervisor runs as SYSTEM and loads nothing of the
// runner. No access modifier here on purpose, so it stays internal in each.

/// <summary>
/// A log file under the one rule every log of the Windows package follows, with no setting: when a line would take the
/// file past <see cref="MaxBytes"/> (50 MiB), name.1.log becomes name.2.log (replacing the one there), name.log becomes
/// name.1.log, and a new name.log starts. So a log is at most <see cref="Kept"/> + 1 files of 50 MiB each.
///
/// Rotation renames: a rename moves a name and never follows a link, and the renamed file keeps its own access rules.
/// The size is read again just before the renames, so a second writer of the file (another process) that decided to
/// rotate too finds the new, small file and does not rotate it again.
///
/// <see cref="Append"/> never throws. When another process holds the file (a sharing violation), the open and each
/// rename are tried again within about 150 ms. When the file cannot be rotated, the line is written all the same while
/// the file stays within 50 MiB + <see cref="Slack"/> (1 MiB): the line that started a failed rotation is kept, and the
/// file still has a ceiling. Past it, and when the file cannot be opened or written (a full disk), the line is dropped:
/// the log degrades, never what logs.
/// </summary>
sealed class RotatingLogFile
{
    /// <summary>The size at which a log file rotates.</summary>
    public const long MaxBytes = 50L * 1024 * 1024;

    /// <summary>How far past MaxBytes a file that cannot be rotated may still grow.</summary>
    public const long Slack = 1024 * 1024;

    /// <summary>The older files kept: name.1.log and name.2.log.</summary>
    public const int Kept = 2;

    // Waits before the next try of an open or a rename that another process blocked: 150 ms in all.
    private static readonly TimeSpan[] Retries =
        [TimeSpan.FromMilliseconds(10), TimeSpan.FromMilliseconds(20), TimeSpan.FromMilliseconds(40), TimeSpan.FromMilliseconds(80)];

    private readonly long _maxBytes;
    private readonly Func<string, Stream> _open;
    private readonly Action<string, string> _move;
    private readonly Action<TimeSpan> _wait;
    private readonly object _gate = new();

    /// <param name="path">The file, name.log. Its folder is not made here.</param>
    /// <param name="maxBytes">MaxBytes; tests give a smaller size.</param>
    /// <param name="open">Opens the file at its end for writing, making it when it is missing, and lets others only read
    /// it while it is open; throws IOException or UnauthorizedAccessException when it does not. By default a link at the
    /// name is refused (<see cref="OpenToAppend"/>).</param>
    /// <param name="move">Renames a file, replacing the one at the new name (tests make it fail).</param>
    /// <param name="wait">Waits between tries (tests do not wait).</param>
    public RotatingLogFile(string path, long maxBytes = MaxBytes, Func<string, Stream>? open = null, Action<string, string>? move = null,
        Action<TimeSpan>? wait = null)
    {
        FilePath = path;
        _maxBytes = maxBytes;
        _open = open ?? OpenToAppend;
        _move = move ?? ((from, to) => File.Move(from, to, overwrite: true));
        _wait = wait ?? Thread.Sleep;
    }

    public string FilePath { get; }

    /// <summary>name.&lt;number&gt;.log for name.log.</summary>
    public static string OldPath(string path, int number) => Path.ChangeExtension(path, $".{number}{Path.GetExtension(path)}");

    /// <summary>Adds text (one or more whole lines, with their line ends) as UTF-8. Whether it was written; never
    /// throws.</summary>
    public bool Append(string text)
    {
        lock (_gate)
        {
            try
            {
                return Write(Encoding.UTF8.GetBytes(text));
            }
            catch (Exception)
            {
                // Whatever went wrong, the caller goes on: the line is dropped.
                return false;
            }
        }
    }

    // Under _gate.
    private bool Write(byte[] bytes)
    {
        var stream = Open();
        if (stream is null) return false;
        try
        {
            if (stream.Length > 0 && stream.Length + bytes.Length > _maxBytes)
            {
                stream.Dispose();
                stream = null;
                Rotate(bytes.Length);
                stream = Open();
                if (stream is null) return false;
                // Not rotated: written while the file stays within its ceiling.
                if (stream.Length > 0 && stream.Length + bytes.Length > _maxBytes + Slack) return false;
            }
            stream.Write(bytes);
            stream.Flush();
            return true;
        }
        finally
        {
            stream?.Dispose();
        }
    }

    // name.1.log to name.2.log, then name.log to name.1.log. A step that fails stops the rest, so no older file is
    // replaced while the one before it stays where it was.
    private void Rotate(int adding)
    {
        try
        {
            if (new FileInfo(FilePath).Length + adding <= _maxBytes) return;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            // Gone (another writer rotated it) or not readable: no rotation now.
            return;
        }
        for (var n = Kept - 1; n >= 1; n--)
        {
            var from = OldPath(FilePath, n);
            if (File.Exists(from) && !Try(() => _move(from, OldPath(FilePath, n + 1)))) return;
        }
        Try(() => _move(FilePath, OldPath(FilePath, 1)));
    }

    private Stream? Open()
    {
        Stream? stream = null;
        return Try(() => stream = _open(FilePath)) ? stream : null;
    }

    // Runs action, again after a wait while another process blocks it; false when it did not succeed.
    private bool Try(Action action)
    {
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                action();
                return true;
            }
            catch (IOException e) when (attempt < Retries.Length && IsSharingViolation(e))
            {
                _wait(Retries[attempt]);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                return false;
            }
        }
    }

    // ERROR_SHARING_VIOLATION (32) or ERROR_LOCK_VIOLATION (33): another process has the file open.
    internal static bool IsSharingViolation(IOException e) =>
        e is not FileNotFoundException and not DirectoryNotFoundException && (e.HResult & 0xFFFF) is 32 or 33;

    /// <summary>Opens path at its end for writing, others may only read it meanwhile; a link (a reparse point) at the
    /// name is refused, not followed. Only the bot user, SYSTEM and administrators can change the runner's logs folder,
    /// so nobody else can put a link there between the check and the open.</summary>
    public static Stream OpenToAppend(string path)
    {
        try
        {
            // The name itself, also a link whose target is missing, which an open would create.
            if (File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint))
                throw new IOException($"{path} is a link; the log is not written through it.");
        }
        catch (FileNotFoundException)
        {
            // Not there yet: the open makes it.
        }
        return new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read);
    }
}
