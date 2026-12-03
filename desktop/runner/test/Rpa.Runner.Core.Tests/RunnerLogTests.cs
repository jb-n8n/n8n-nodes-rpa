namespace Rpa.Runner.Core.Tests;

/// <summary>The runner's log: runner.log, which rotates as every log of the Windows package does, and stdout, which is
/// runner.out.log on an installed machine and stops at the same size in each run.</summary>
public sealed class RunnerLogTests : IDisposable
{
    private readonly string _dir = Path.Combine(Directory.CreateTempSubdirectory("rpa-runner-log-").FullName, "logs");

    public void Dispose() => Directory.Delete(Path.GetDirectoryName(_dir)!, true);

    private string File1 => Path.Combine(_dir, "runner.1.log");

    [Fact]
    public void It_writes_runner_log_and_rotates_it_at_the_size_limit()
    {
        var log = new RunnerLog(_dir, console: null, maxBytes: 300);
        for (var i = 0; i < 12; i++) log.Info($"run.begin ok {i:D2}ms");

        Assert.True(File.Exists(Path.Combine(_dir, RunnerLog.FileName)));
        Assert.True(File.Exists(File1));
        Assert.Empty(Directory.GetFiles(_dir, "runner-*.log"));
        Assert.All(Directory.GetFiles(_dir), f => Assert.InRange(new FileInfo(f).Length, 1, 300));
        Assert.EndsWith(" INFO run.begin ok 11ms", File.ReadAllLines(Path.Combine(_dir, RunnerLog.FileName))[^1]);
    }

    [Fact]
    public void Stdout_stops_at_the_size_limit_with_a_line_that_says_where_the_rest_is()
    {
        var console = new StringWriter();
        var log = new RunnerLog(_dir, console, maxBytes: 300);
        for (var i = 0; i < 20; i++) log.Warn($"the desktop is not usable now ({i:D2})");

        var lines = console.ToString().Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries);
        Assert.Matches(@" INFO this output stops here, at 0 MiB; the runner's lines go on in .*runner\.log only\z", lines[^1]);
        Assert.InRange(console.ToString().Length - lines[^1].Length - Environment.NewLine.Length, 1, 300);
        Assert.EndsWith(" WARN the desktop is not usable now (19)", File.ReadAllLines(Path.Combine(_dir, RunnerLog.FileName))[^1]);
    }

    [Fact]
    public void Without_a_log_file_stdout_gets_every_line()
    {
        var console = new StringWriter();
        var log = new RunnerLog(null, console, maxBytes: 300);
        for (var i = 0; i < 20; i++) log.Info($"line {i:D2}");

        Assert.Equal(20, console.ToString().Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries).Length);
    }

    [Fact]
    public void A_stdout_on_a_full_disk_fails_no_request_and_the_file_still_gets_the_line()
    {
        var log = new RunnerLog(_dir, new FullDiskWriter(), maxBytes: 300);

        log.Error("cannot start: the policy file is not valid");

        Assert.EndsWith(" ERROR cannot start: the policy file is not valid", File.ReadAllLines(Path.Combine(_dir, RunnerLog.FileName))[^1]);
    }

    private sealed class FullDiskWriter : StringWriter
    {
        public override void WriteLine(string? value) => throw new IOException("There is not enough space on the disk.");
    }
}
