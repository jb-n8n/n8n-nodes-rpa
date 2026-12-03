using System.Text;

namespace Rpa.Runner.Core;

/// <summary>
/// A small line logger to stdout and, when a directory is given, to runner.log there, which rotates as every log of the
/// Windows package does (<see cref="RotatingLogFile"/>: at 50 MiB, runner.1.log and runner.2.log kept). Callers log
/// methods, outcomes and error codes only: never tokens, typed values, segment text, element values or file contents.
///
/// The installed runner's stdout is a file too (runner.out.log, which start-loop.ps1 starts again at each start of the
/// runner): with a log file, the lines go to stdout only until they reach 50 MiB in this run, then one line says the rest
/// is in runner.log alone. Neither ever fails a request: a line that cannot be written is dropped.
/// </summary>
public sealed class RunnerLog
{
    /// <summary>The log file's name in the directory.</summary>
    public const string FileName = "runner.log";

    private readonly object _gate = new();
    private readonly RotatingLogFile? _file;
    private readonly TextWriter? _console;
    private readonly long _consoleLimit;
    private long _consoleBytes;
    private bool _consoleStopped;

    public RunnerLog(string? directory, bool console = true)
        : this(directory, console ? Console.Out : null, RotatingLogFile.MaxBytes)
    {
    }

    /// <param name="directory">Where runner.log is; made when it is missing. Null: no file.</param>
    /// <param name="console">Stdout, or null for none.</param>
    /// <param name="maxBytes">The size of a log file, and of what goes to stdout in one run (tests give a smaller one).</param>
    internal RunnerLog(string? directory, TextWriter? console, long maxBytes)
    {
        _console = console;
        _consoleLimit = maxBytes;
        if (directory is null) return;
        Directory.CreateDirectory(directory);
        _file = new RotatingLogFile(Path.Combine(directory, FileName), maxBytes);
    }

    public static RunnerLog Silent { get; } = new(null, console: false);

    public void Info(string message) => Write("INFO", message);

    public void Warn(string message) => Write("WARN", message);

    public void Error(string message) => Write("ERROR", message);

    private void Write(string level, string message)
    {
        var line = Line(level, message);
        lock (_gate)
        {
            if (_console is not null) WriteConsole(_console, line);
            _file?.Append(line + Environment.NewLine);
        }
    }

    private static string Line(string level, string message) => $"{DateTimeOffset.UtcNow:yyyy-MM-ddTHH:mm:ss.fffZ} {level} {message}";

    // Under _gate.
    private void WriteConsole(TextWriter console, string line)
    {
        if (_consoleStopped) return;
        try
        {
            var bytes = Encoding.UTF8.GetByteCount(line) + Environment.NewLine.Length;
            if (_file is not null && _consoleBytes + bytes > _consoleLimit)
            {
                _consoleStopped = true;
                console.WriteLine(Line("INFO", $"this output stops here, at {_consoleLimit / (1024 * 1024)} MiB; the runner's lines go on in {_file.FilePath} only"));
                console.Flush();
                return;
            }
            _consoleBytes += bytes;
            console.WriteLine(line);
            console.Flush();
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException)
        {
            // A full disk under the redirected output: the line is in runner.log, or nowhere.
        }
    }
}
