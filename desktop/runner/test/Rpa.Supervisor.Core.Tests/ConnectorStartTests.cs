using System.Globalization;
using Microsoft.Extensions.Time.Testing;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>What the connector starts with (connection.json and the machine key) is read until a read succeeds, after
/// the connector's backoff (ConnectorStart). Time is a FakeTimeProvider and the jitter a fixed 0.5.</summary>
public sealed class ConnectorStartTests
{
    private readonly FakeTimeProvider _time = new(DateTimeOffset.Parse("2026-12-02T09:00:00Z", CultureInfo.InvariantCulture));
    private readonly RecordingLog _log = new();

    private static string? Problem(Exception e) => e is IOException ? e.Message : null;

    [Fact]
    public async Task A_failed_read_is_logged_and_read_again_after_the_connectors_backoff_until_it_succeeds()
    {
        var reads = 0;

        var reading = ConnectorStart.ReadAsync(
            () => Interlocked.Increment(ref reads) < 3 ? throw new IOException("C:\\ProgramData\\RPA Runner\\connection.json could not be opened: in use.") : 42,
            Problem, _log, _time, () => 0.5, CancellationToken.None);

        Assert.Equal(
            "The RPA Supervisor does not connect to RPA Control yet: C:\\ProgramData\\RPA Runner\\connection.json could not be opened: in use. It reads again in 500 ms.",
            Assert.Single(_log.Failures).Message);
        _time.Advance(TimeSpan.FromMilliseconds(499));
        await Task.Delay(50);
        Assert.Equal(1, Volatile.Read(ref reads));
        _time.Advance(TimeSpan.FromMilliseconds(1));
        await Wait.PollUntil(() => _log.Failures.Count == 2);
        // The second wait: up to 2 s, times the jitter.
        Assert.EndsWith("It reads again in 1000 ms.", _log.Failures[1].Message, StringComparison.Ordinal);
        await Wait.AdvanceUntil(_time, () => reading.IsCompleted, TimeSpan.FromMilliseconds(1000));

        Assert.Equal(42, await reading.WaitAsync(Patience.Limit));
        Assert.Equal(3, Volatile.Read(ref reads));
        Assert.Equal("The RPA Supervisor read its connection settings and machine key: it connects to RPA Control.", Assert.Single(_log.Infos));
    }

    [Fact]
    public async Task A_failure_that_is_not_read_again_is_thrown_on()
    {
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            ConnectorStart.ReadAsync<int>(() => throw new InvalidOperationException("not a read failure"), Problem, _log, _time, () => 0.5, CancellationToken.None));

        Assert.Empty(_log.Failures);
    }

    [Fact]
    public async Task A_stop_ends_the_wait_for_the_next_read()
    {
        using var stop = new CancellationTokenSource();
        var reading = ConnectorStart.ReadAsync<int>(() => throw new IOException("locked."), Problem, _log, _time, () => 0.5, stop.Token);

        stop.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => reading.WaitAsync(Patience.Limit));
    }
}
