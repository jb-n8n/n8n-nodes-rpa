using Microsoft.Extensions.Time.Testing;
using Rpa.Runner.Core.Protocol;
using Rpa.Runner.Core.Runs;

namespace Rpa.Runner.Core.Tests;

/// <summary>The clipboard is emptied before every run begins and at the end of every run, however it ends.</summary>
public sealed class ClipboardClearTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("rpa-clip-").FullName;
    private readonly string _logDir = Directory.CreateTempSubdirectory("rpa-clip-log-").FullName;
    private readonly FakeTimeProvider _time = new(DateTimeOffset.Parse("2026-10-29T10:00:00Z"));
    private readonly FakeProcessHost _procs = new();
    private readonly RunManager _runs;

    /// <summary>What ClearClipboard answers next: true (emptied), false (held open), or a throw.</summary>
    private Func<bool> _clear = () => true;

    public ClipboardClearTests() =>
        _runs = new RunManager(_root, _procs, _time, new RunnerLog(_logDir, console: false), clearClipboard: () =>
        {
            _procs.Events.Add("clear");
            return _clear();
        });

    public void Dispose()
    {
        _runs.Dispose();
        Directory.Delete(_root, true);
        Directory.Delete(_logDir, true);
    }

    private string LogText() => string.Concat(Directory.GetFiles(_logDir).Select(File.ReadAllText));

    private async Task Settle()
    {
        var done = _runs.WaitForCleanupAsync();
        for (var i = 0; i < 100 && !done.IsCompleted; i++)
        {
            _time.Advance(TimeSpan.FromMilliseconds(100));
            await Task.WhenAny(done, Task.Delay(10));
        }
        await done.WaitAsync(TimeSpan.FromSeconds(10));
    }

    [Fact]
    public async Task Run_end_empties_the_clipboard_after_the_apps_are_stopped()
    {
        var run = _runs.Begin("a", 5000);
        Assert.Equal(["clear"], _procs.Events);
        run.AddProcess(41);
        _runs.End("a");
        await Settle();
        Assert.Equal(["clear", "close:41", "kill:41", "clear"], _procs.Events);
    }

    [Fact]
    public async Task A_lease_that_runs_out_empties_the_clipboard()
    {
        var run = _runs.Begin("a", 5000);
        run.AddProcess(7);
        _time.Advance(TimeSpan.FromMilliseconds(5001));
        await Settle();
        Assert.Equal(["clear", "close:7", "kill:7", "clear"], _procs.Events);
    }

    [Fact]
    public void A_runner_that_stops_empties_the_clipboard_of_its_run()
    {
        using var runs = new RunManager(Path.Combine(_root, "other"), _procs, _time, RunnerLog.Silent, clearClipboard: () =>
        {
            _procs.Events.Add("clear");
            return true;
        });
        runs.Begin("a", 5000).AddProcess(9);
        runs.Dispose();
        Assert.Equal(["clear", "kill:9", "clear"], _procs.Events);
    }

    [Fact]
    public void A_run_begin_that_is_busy_leaves_the_clipboard_of_the_active_run_alone()
    {
        _runs.Begin("a", 5000);
        Assert.Equal(RpcErrors.RunnerBusyCode, Assert.Throws<RpcException>(() => _runs.Begin("b", 5000)).Code);
        Assert.Equal(["clear"], _procs.Events);
    }

    [Fact]
    public async Task A_clipboard_that_cannot_be_emptied_is_logged_and_the_run_still_begins_and_ends()
    {
        _clear = () => false;
        _runs.Begin("a", 5000);
        Assert.Contains("could not clear the clipboard before the run: another application held it open", LogText());
        _clear = () => throw new TimeoutException("secret text that is never logged");
        _runs.End("a");
        await Settle();
        Assert.Contains("could not clear the clipboard at the end of the run (TimeoutException)", LogText());
        Assert.DoesNotContain("secret text", LogText());
        _runs.Begin("b", 5000);
    }
}
