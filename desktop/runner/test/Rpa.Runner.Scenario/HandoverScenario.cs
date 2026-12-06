using System.Diagnostics;
using System.Text.Json;

namespace Rpa.Runner.Scenario;

/// <summary>
/// The hand-over of one machine from run to run, through RPA Control (--handover &lt;app&gt; with --control and --pool):
/// three runs on a pool of one machine. The first asks alone (its data channel signs the bot user in); the other two ask
/// once it has begun, so they wait in RPA Control's line while it runs, and the third while the second runs. Each
/// launches the app (Notepad), types a line into it, reads it back and ends the run with the line still unsaved, so the
/// app answers the runner's close request with its "Save changes?" question and the runner stops it after its close
/// wait. The next run gets the machine while that close-down is still going on. Checks: every run is done, no run.begin
/// is answered runner_busy (-32001), and each run after the first has begun within MaxHandover of the end of the run
/// before it. Exit code 0 when every check passed.
/// </summary>
internal static class HandoverScenario
{
    private const int Runs = 3;
    private const long LeaseMs = 60_000;
    /// <summary>The longest a run may take to begin after the run before it ended: the runner's close wait (3 s), the
    /// stop, and the machine's hand-over through RPA Control (a heartbeat, the open, the data channel).</summary>
    private static readonly TimeSpan MaxHandover = TimeSpan.FromSeconds(10);
    /// <summary>The text field of Notepad (its Edit control's id).</summary>
    private const string FieldId = "15";

    private sealed record RunResult(int Number, string Machine, TimeSpan? Begun, TimeSpan? Ended, string? Failure, bool Busy);

    public static async Task<int> RunAsync(Func<Task<RpcClient>> connect, string appPath, string outDir)
    {
        Directory.CreateDirectory(outDir);
        var clock = Stopwatch.StartNew();
        var firstBegun = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var first = OneRunAsync(connect, appPath, 1, clock, () => firstBegun.TrySetResult());
        await Task.WhenAny(firstBegun.Task, first);
        var others = Enumerable.Range(2, Runs - 1).Select(n => OneRunAsync(connect, appPath, n, clock, () => { })).ToArray();
        var results = await Task.WhenAll(others.Prepend(first));
        var ordered = results.OrderBy(r => r.Begun ?? TimeSpan.MaxValue).ToArray();
        File.WriteAllText(Path.Combine(outDir, "handover.json"), JsonSerializer.Serialize(ordered.Select(r => new
        {
            run = r.Number, r.Machine, begunS = r.Begun?.TotalSeconds, endedS = r.Ended?.TotalSeconds, failure = r.Failure, busy = r.Busy,
        }), new JsonSerializerOptions { WriteIndented = true }));

        var ok = true;
        void Check(bool passed, string what)
        {
            Console.WriteLine($"{(passed ? "PASS" : "FAIL")}  {what}");
            ok &= passed;
        }
        foreach (var r in ordered)
        {
            Console.WriteLine($"    run {r.Number}: machine {r.Machine}, begun {Seconds(r.Begun)}, ended {Seconds(r.Ended)}{(r.Failure is null ? "" : $", {r.Failure}")}");
        }
        Check(ordered.All(r => !r.Busy), "no run.begin was answered runner_busy (-32001)");
        Check(ordered.All(r => r.Failure is null && r.Ended is not null), $"all {Runs} runs are done");
        Check(ordered.Select(r => r.Machine).Distinct().Count() == 1, "the runs ran on one machine, one after the other");
        for (var i = 1; i < ordered.Length; i++)
        {
            if (ordered[i].Begun is not { } begun || ordered[i - 1].Ended is not { } before) continue;
            var gap = begun - before;
            Check(gap >= TimeSpan.Zero && gap <= MaxHandover,
                $"run {ordered[i].Number} began {gap.TotalSeconds:0.0} s after run {ordered[i - 1].Number} ended (at most {MaxHandover.TotalSeconds:0} s)");
        }
        Console.WriteLine();
        Console.WriteLine(ok ? "the hand-over scenario passed" : "the hand-over scenario failed");
        return ok ? 0 : 1;
    }

    private static string Seconds(TimeSpan? t) => t is { } v ? $"{v.TotalSeconds:0.0} s" : "never";

    // One run as a worker does it: connect (and wait in RPA Control's line), hello, run.begin, the app, run.end, close.
    private static async Task<RunResult> OneRunAsync(Func<Task<RpcClient>> connect, string appPath, int n, Stopwatch clock, Action onBegun)
    {
        var runId = $"handover-{n}-{Guid.NewGuid():N}";
        var machine = "";
        TimeSpan? begun = null;
        RpcClient? rpc = null;
        try
        {
            rpc = await connect();
            machine = rpc.Machine ?? "";
            var hello = await rpc.CallAsync("hello");
            var session = hello["runner"]?["session"];
            if (session?["interactive"]?.GetValue<bool>() != true || session?["locked"]?.GetValue<bool>() != false)
                return new RunResult(n, machine, null, null, "the runner's session is not interactive and unlocked", false);
            try
            {
                await rpc.CallAsync("run.begin", new { runId, leaseMs = LeaseMs });
            }
            catch (RunnerError e) when (e.Code == -32001)
            {
                return new RunResult(n, machine, null, null, $"run.begin was answered runner_busy ({e.RunnerMessage})", true);
            }
            begun = clock.Elapsed;
            onBegun();
            await rpc.CallAsync("app.launch", new { runId, app = new { exe = appPath } });
            var field = new { window = new { exe = Path.GetFileName(appPath) }, path = new object[] { new { automationId = FieldId } } };
            await rpc.CallAsync("resolve", new { runId, target = field, timeoutMs = 30_000 });
            var line = $"run {n} of the hand-over scenario";
            await rpc.CallAsync("act", new { runId, target = field, action = "type", value = line, timeoutMs = 10_000 });
            var read = (await rpc.CallAsync("act", new { runId, target = field, action = "read", timeoutMs = 10_000 }))["text"]?.GetValue<string>();
            // The line stays unsaved: the app asks whether to save it when the runner asks it to close.
            await rpc.CallAsync("run.end", new { runId });
            await rpc.DisposeAsync();
            rpc = null;
            var ended = clock.Elapsed;
            return read?.Trim() == line
                ? new RunResult(n, machine, begun, ended, null, false)
                : new RunResult(n, machine, begun, ended, $"the app showed \"{read}\", not the typed line", false);
        }
        catch (Exception e)
        {
            return new RunResult(n, machine, begun, null, $"{e.GetType().Name}: {e.Message}", false);
        }
        finally
        {
            if (rpc is not null) await rpc.DisposeAsync();
        }
    }
}
