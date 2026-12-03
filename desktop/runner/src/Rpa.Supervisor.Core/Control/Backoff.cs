namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// How long the connector waits before it dials RPA Control again (rpa-control/1, Reconnecting): retry backs off with
/// full jitter from BackoffInitialMs up to BackoffMaxMs; pending waits PendingRetryMs and parked ParkedRetryMs, each plus
/// a random part of up to RetryJitterPercent of it; a longer Retry-After the refusal carried (read as at most
/// MaxRetryAfterSeconds) decides the wait, with the same random part. The numbers are ControlReconnect.DelayMs's, from
/// one random number per wait. The attempt count starts again only after a machine leg stayed authenticated (after
/// welcome) for StableAfterMs, so a service that closes right after welcome backs the machine off.
/// A retry because the leader is elsewhere (a refusal 503 not_leader, a close 1012 not_leader) waits by the leader
/// backoff instead (ControlReconnect.LeaderBackoffMs, with an attempt count of its own) and does not raise the attempt
/// count, while less than LeaderSearchMs has passed since the first not_leader of an unbroken row of them; after that the
/// back off goes on. A welcome, or any other end of a leg (another refusal or close, a connection that breaks or gets
/// no answer), ends the row.
/// </summary>
/// <param name="random">A number from 0 up to (not including) 1 for each wait.</param>
public sealed class Backoff(Func<double> random, TimeProvider time)
{
    private static readonly TimeSpan LeaderSearch = TimeSpan.FromMilliseconds(ControlProtocol.LeaderSearchMs);

    private long? _welcomedAt;
    // When the first not_leader of the current row came, on time's clock; null when there is no row.
    private long? _leaderRowSince;

    /// <summary>The wait before the first dial after a start: 0 up to (not including) MaxStartDelayMs, in whole
    /// milliseconds, so machines that one update or one power cut restarted at once do not all dial in the same
    /// moment.</summary>
    public TimeSpan FirstDial() => TimeSpan.FromMilliseconds(Math.Floor(random() * ControlProtocol.MaxStartDelayMs));

    /// <summary>The attempt the next wait of the back off is for, counting from 0.</summary>
    public int Attempt { get; private set; }

    /// <summary>The attempt the next wait of the leader backoff is for, counting from 0 within the row.</summary>
    public int LeaderAttempt { get; private set; }

    /// <summary>The last wait Next gave was the leader backoff's.</summary>
    public bool LeaderWait { get; private set; }

    /// <summary>The current leg was welcomed now; a row of not_leader ends.</summary>
    public void Welcomed()
    {
        _welcomedAt = time.GetTimestamp();
        EndLeaderRow();
    }

    /// <summary>The current leg (or attempt) ended: when it had stayed authenticated for StableAfterMs, the attempt count
    /// starts again.</summary>
    public void LegEnded()
    {
        if (_welcomedAt is { } at && time.GetElapsedTime(at) >= TimeSpan.FromMilliseconds(ControlProtocol.StableAfterMs)) Attempt = 0;
        _welcomedAt = null;
    }

    /// <summary>The wait before the next attempt for a retry, pending or parked (ControlReconnect). notLeader: the leg
    /// was refused with 503 not_leader or closed 1012 not_leader; a retry then waits by the leader backoff while the row
    /// is younger than LeaderSearchMs, and does not count an attempt. Every other wait counts the attempt.</summary>
    public TimeSpan Next(string action, long? retryAfterSeconds, bool notLeader = false)
    {
        if (notLeader && action == ControlReconnect.Retry)
        {
            _leaderRowSince ??= time.GetTimestamp();
            if (time.GetElapsedTime(_leaderRowSince.Value) < LeaderSearch)
            {
                var wait = ControlReconnect.LeaderBackoffMs(LeaderAttempt, random(), retryAfterSeconds);
                if (LeaderAttempt < int.MaxValue) LeaderAttempt++;
                LeaderWait = true;
                return TimeSpan.FromMilliseconds(wait);
            }
        }
        else
        {
            EndLeaderRow();
        }
        var ms = ControlReconnect.DelayMs(action, Attempt, random(), retryAfterSeconds);
        if (Attempt < int.MaxValue) Attempt++;
        LeaderWait = false;
        return TimeSpan.FromMilliseconds(ms);
    }

    private void EndLeaderRow()
    {
        _leaderRowSince = null;
        LeaderAttempt = 0;
    }
}
