using System.Runtime.Versioning;
using System.Text;
using Rpa.Runner.Core;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The rule every log of the Windows package follows (RotatingLogFile, which the runner's log and the
/// supervisor's log share): rotate at the size limit, keep two older files, never throw, never lose the line that
/// starts a rotation, and never write through a link.</summary>
public sealed class RotatingLogFileTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("rpa-rotating-log-").FullName;
    private readonly List<TimeSpan> _waits = [];

    public void Dispose() => Directory.Delete(_dir, true);

    private string LogFile => Path.Combine(_dir, "runner.log");

    private RotatingLogFile Log(long maxBytes, Func<string, Stream>? open = null, Action<string, string>? move = null) =>
        new(LogFile, maxBytes, open, move, _waits.Add);

    private static string Line(int i) => $"2026-11-10T08:00:00.000Z INFO line {i:D3} of the log{Environment.NewLine}";

    // What the files hold, oldest first: runner.2.log, runner.1.log, runner.log.
    private string[] AllLines() =>
        new[] { RotatingLogFile.OldPath(LogFile, 2), RotatingLogFile.OldPath(LogFile, 1), LogFile }
            .Where(File.Exists).SelectMany(File.ReadAllLines).ToArray();

    [Fact]
    public void The_rule_is_50_MiB_and_two_older_files()
    {
        Assert.Equal(50L * 1024 * 1024, RotatingLogFile.MaxBytes);
        Assert.Equal(2, RotatingLogFile.Kept);
        Assert.Equal(1024 * 1024, RotatingLogFile.Slack);
        Assert.Equal(Path.Combine(_dir, "runner.2.log"), RotatingLogFile.OldPath(LogFile, 2));
    }

    [Fact]
    public void A_full_file_rotates_and_two_older_files_are_kept()
    {
        var log = Log(maxBytes: 200);
        var size = Encoding.UTF8.GetByteCount(Line(0));
        for (var i = 0; i < 30; i++) Assert.True(log.Append(Line(i)));

        Assert.False(File.Exists(RotatingLogFile.OldPath(LogFile, 3)));
        Assert.Equal(["runner.1.log", "runner.2.log", "runner.log"], Directory.GetFiles(_dir).Select(f => Path.GetFileName(f)!).Order(StringComparer.Ordinal).ToArray());
        foreach (var file in Directory.GetFiles(_dir)) Assert.InRange(new FileInfo(file).Length, size, 200);
        // The newest lines, without a gap: the line that started each rotation is in the new file.
        var lines = AllLines();
        var perFile = 200 / size;
        Assert.Equal(Enumerable.Range(30 - lines.Length, lines.Length).Select(i => Line(i).TrimEnd()), lines);
        Assert.InRange(lines.Length, 2 * perFile + 1, 3 * perFile);
        Assert.Empty(_waits);
    }

    [Fact]
    public void A_file_another_program_holds_drops_the_line_without_throwing_and_the_next_line_is_written()
    {
        var log = Log(maxBytes: 1000);
        Assert.True(log.Append(Line(1)));
        using (new FileStream(LogFile, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            Assert.False(log.Append(Line(2)));
        Assert.True(log.Append(Line(3)));

        Assert.Equal([Line(1).TrimEnd(), Line(3).TrimEnd()], File.ReadAllLines(LogFile));
    }

    [Fact]
    public void A_sharing_violation_is_tried_again_and_the_line_is_written()
    {
        var refused = 0;
        var log = Log(maxBytes: 1000, open: path =>
        {
            if (refused++ < 2) throw new IOException("in use", unchecked((int)0x80070020));
            return RotatingLogFile.OpenToAppend(path);
        });

        Assert.True(log.Append(Line(1)));
        Assert.Equal([TimeSpan.FromMilliseconds(10), TimeSpan.FromMilliseconds(20)], _waits);
        Assert.Equal([Line(1).TrimEnd()], File.ReadAllLines(LogFile));
    }

    [Fact]
    public void A_file_held_longer_is_given_up_after_150_ms_of_tries()
    {
        var log = Log(maxBytes: 1000, open: _ => throw new IOException("in use", unchecked((int)0x80070020)));

        Assert.False(log.Append(Line(1)));
        Assert.Equal(TimeSpan.FromMilliseconds(150), _waits.Aggregate(TimeSpan.Zero, (a, b) => a + b));
    }

    [Fact]
    public void A_full_disk_drops_the_line_without_throwing()
    {
        var full = true;
        var log = Log(maxBytes: 1000, open: path => full ? new FullDisk() : RotatingLogFile.OpenToAppend(path));

        Assert.False(log.Append(Line(1)));
        Assert.Empty(_waits);
        full = false;
        Assert.True(log.Append(Line(2)));
        Assert.Equal([Line(2).TrimEnd()], File.ReadAllLines(LogFile));
    }

    [Fact]
    public void Anything_else_that_goes_wrong_drops_the_line_without_throwing()
    {
        var log = Log(maxBytes: 1000, open: _ => throw new InvalidOperationException("not expected"));

        Assert.False(log.Append(Line(1)));
    }

    [Fact]
    public void When_the_file_cannot_be_rotated_the_line_is_written_up_to_1_MiB_past_the_limit()
    {
        var big = new string('x', 64 * 1024) + Environment.NewLine;
        var log = Log(maxBytes: 100, move: (_, _) => throw new IOException("in use", unchecked((int)0x80070020)));

        var written = 0;
        for (var i = 0; i < 20; i++) written += log.Append(big) ? 1 : 0;

        // The first fills the empty file; then lines go on while the file stays within 100 bytes + 1 MiB.
        Assert.Equal(1 + (int)((100 + RotatingLogFile.Slack - big.Length) / big.Length), written);
        Assert.InRange(new FileInfo(LogFile).Length, 0, 100 + RotatingLogFile.Slack);
        Assert.False(File.Exists(RotatingLogFile.OldPath(LogFile, 1)));
        Assert.NotEmpty(_waits);
    }

    [Fact]
    public void An_older_file_that_cannot_be_moved_stops_the_rotation_and_replaces_nothing()
    {
        File.WriteAllText(RotatingLogFile.OldPath(LogFile, 2), "oldest\n");
        File.WriteAllText(RotatingLogFile.OldPath(LogFile, 1), "older\n");
        var log = Log(maxBytes: 100, move: (from, to) =>
        {
            if (from.EndsWith(".1.log", StringComparison.Ordinal)) throw new UnauthorizedAccessException("denied");
            File.Move(from, to, overwrite: true);
        });
        for (var i = 0; i < 3; i++) log.Append(Line(i));

        Assert.Equal("oldest\n", File.ReadAllText(RotatingLogFile.OldPath(LogFile, 2)));
        Assert.Equal("older\n", File.ReadAllText(RotatingLogFile.OldPath(LogFile, 1)));
        Assert.Equal(Enumerable.Range(0, 3).Select(i => Line(i).TrimEnd()), File.ReadAllLines(LogFile));
    }

    [Fact]
    public void A_file_another_writer_rotated_meanwhile_is_not_rotated_again()
    {
        // Two writers of one file (two processes): the second finds it full and closes it to rotate it; before it does,
        // the first rotates it and writes to the new file. The second then finds that file, not full, and adds to it.
        var first = Log(maxBytes: 200);
        first.Append(Line(0));
        while (new FileInfo(LogFile).Length + Encoding.UTF8.GetByteCount(Line(0)) <= 200) first.Append(Line(0));
        var full = File.ReadAllText(LogFile);
        var raced = false;
        var second = Log(maxBytes: 200, open: path => raced ? RotatingLogFile.OpenToAppend(path) : new ClosedThen(path, () =>
        {
            if (raced) return;
            raced = true;
            Assert.True(first.Append(Line(1)));
        }));

        Assert.True(second.Append(Line(2)));

        Assert.Equal(full, File.ReadAllText(RotatingLogFile.OldPath(LogFile, 1)));
        Assert.False(File.Exists(RotatingLogFile.OldPath(LogFile, 2)));
        Assert.Equal([Line(1).TrimEnd(), Line(2).TrimEnd()], File.ReadAllLines(LogFile));
    }

    [Fact]
    public void A_link_at_the_name_is_not_followed()
    {
        var outside = Path.Combine(_dir, "elsewhere.txt");
        File.WriteAllText(outside, "not the log\n");
        File.CreateSymbolicLink(LogFile, outside);

        Assert.False(Log(maxBytes: 1000).Append(Line(1)));
        Assert.Equal("not the log\n", File.ReadAllText(outside));
    }

    [Fact]
    public void Without_its_folder_nothing_is_written_and_no_folder_is_made()
    {
        var missing = Path.Combine(_dir, "missing", "runner.log");

        Assert.False(new RotatingLogFile(missing, 1000, wait: _waits.Add).Append(Line(1)));
        Assert.False(Directory.Exists(Path.GetDirectoryName(missing)));
        Assert.Empty(_waits);
    }

    // A disk with no room left: every write fails as Windows fails it.
    private sealed class FullDisk : MemoryStream
    {
        public override void Write(ReadOnlySpan<byte> buffer) =>
            throw new IOException("There is not enough space on the disk.", unchecked((int)0x80070070));

        public override void Write(byte[] buffer, int offset, int count) => Write(buffer.AsSpan(offset, count));
    }

    // The log file, opened as RotatingLogFile opens it; closed calls closed right after it is closed.
    private sealed class ClosedThen(string path, Action closed) : FileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read)
    {
        protected override void Dispose(bool disposing)
        {
            base.Dispose(disposing);
            if (disposing) closed();
        }
    }
}

/// <summary>Two processes write one log: the RPA Supervisor service and RpaSupervisor.exe enroll write supervisor.log
/// (through ProtectedFile.OpenToAppend, which refuses a link), and a second runner started in another session of the bot
/// user writes runner.log. Windows lets one of them open the file for writing at a time; the other tries again. Here two
/// writers in two threads stand for the two processes.</summary>
[Trait("Category", "Windows")]
[SupportedOSPlatform("windows")]
public sealed class RotatingLogFileWindowsTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("rpa-rotating-log-").FullName;

    public void Dispose() => Directory.Delete(_dir, true);

    private string LogFile => Path.Combine(_dir, "supervisor.log");

    private RotatingLogFile Writer(long maxBytes, bool supervisor) =>
        new(LogFile, maxBytes, supervisor ? (Func<string, Stream>)Rpa.Supervisor.ProtectedFile.OpenToAppend : null);

    private static string Line(string who, int i) => $"2026-11-10T08:00:00.000Z INFO {who} line {i:D4}";

    private void WriteFromTwo(long maxBytes, bool supervisor, int lines)
    {
        var writers = new[] { ("a", Writer(maxBytes, supervisor)), ("b", Writer(maxBytes, supervisor)) };
        Parallel.ForEach(writers, new ParallelOptions { MaxDegreeOfParallelism = 2 }, w =>
        {
            for (var i = 0; i < lines; i++) w.Item2.Append(Line(w.Item1, i) + Environment.NewLine);
        });
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void Two_writers_lose_no_line_and_tear_none(bool supervisor)
    {
        WriteFromTwo(RotatingLogFile.MaxBytes, supervisor, 300);

        var lines = File.ReadAllLines(LogFile);
        Assert.Equal(Enumerable.Range(0, 300).Select(i => Line("a", i)), lines.Where(l => l.Contains(" a line ", StringComparison.Ordinal)));
        Assert.Equal(Enumerable.Range(0, 300).Select(i => Line("b", i)), lines.Where(l => l.Contains(" b line ", StringComparison.Ordinal)));
        Assert.Equal(600, lines.Length);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void Two_writers_rotate_within_the_bound(bool supervisor)
    {
        WriteFromTwo(4096, supervisor, 400);

        Assert.False(File.Exists(RotatingLogFile.OldPath(LogFile, 3)));
        foreach (var file in Directory.GetFiles(_dir))
        {
            Assert.InRange(new FileInfo(file).Length, 1, 4096 + RotatingLogFile.Slack);
            Assert.All(File.ReadAllLines(file), l => Assert.Matches(@"\A2026-11-10T08:00:00\.000Z INFO [ab] line \d{4}\z", l));
        }
        // The last line written (by whichever writer finished last) is in the current file.
        var current = File.ReadAllLines(LogFile);
        Assert.True(current.Contains(Line("a", 399)) || current.Contains(Line("b", 399)));
    }
}
