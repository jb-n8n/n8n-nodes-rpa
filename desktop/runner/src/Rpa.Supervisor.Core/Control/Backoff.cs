namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// How long the connector waits before it dials RPA Control again (rpa-control/1, Reconnecting): retry backs off with
/// full jitter from BackoffInitialMs up to BackoffMaxMs; pending waits PendingRetryMs and parked ParkedRetryMs, each plus
/// a random part of up to RetryJitterPercent of it; a longer Retry-After the refusal carried (read as at most
/// MaxRetryAfterSeconds) decides the wait, with the same random part. The numbers are ControlReconnect.DelayMs's, from
/// one random number per wait. The attempt count starts again only after a machine leg stayed authenticated (after
/// welcome) for StableAfterMs, so a service that closes right after welcome backs the machine off.
/// </summary>
/// <param name="random">A number from 0 up to (not including) 1 for each wait.</param>
public sealed class Backoff(Func<double> random, TimeProvider time)
{
    private long? _welcomedAt;

    /// <summary>The wait before the first dial after a start: 0 up to (not including) MaxStartDelayMs, in whole
    /// milliseconds, so machines that one update or one power cut restarted at once do not all dial in the same
    /// moment.</summary>
    public TimeSpan FirstDial() => TimeSpan.FromMilliseconds(Math.Floor(random() * ControlProtocol.MaxStartDelayMs));

    /// <summary>The attempt the next wait is for, counting from 0.</summary>
    public int Attempt { get; private set; }

    /// <summary>The current leg was welcomed now.</summary>
    public void Welcomed() => _welcomedAt = time.GetTimestamp();

    /// <summary>The current leg (or attempt) ended: when it had stayed authenticated for StableAfterMs, the attempt count
    /// starts again.</summary>
    public void LegEnded()
    {
        if (_welcomedAt is { } at && time.GetElapsedTime(at) >= TimeSpan.FromMilliseconds(ControlProtocol.StableAfterMs)) Attempt = 0;
        _welcomedAt = null;
    }

    /// <summary>The wait before the next attempt for a retry, pending or parked (ControlReconnect); counts the
    /// attempt.</summary>
    public TimeSpan Next(string action, long? retryAfterSeconds)
    {
        var ms = ControlReconnect.DelayMs(action, Attempt, random(), retryAfterSeconds);
        if (Attempt < int.MaxValue) Attempt++;
        return TimeSpan.FromMilliseconds(ms);
    }
}
