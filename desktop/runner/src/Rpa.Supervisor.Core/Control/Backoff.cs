using System.Globalization;

namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// How long the connector waits before it dials RPA Control again (rpa-control/1, Reconnecting): retry backs off with
/// full jitter from BackoffInitialMs up to BackoffMaxMs, pending waits PendingRetryMs, and neither waits less than a
/// Retry-After the refusal carried (read as at most MaxRetryAfterSeconds). The numbers are ControlReconnect.DelayMs's.
/// The attempt count starts again only after a machine leg stayed authenticated (after welcome) for StableAfterMs, so a
/// service that closes right after welcome backs the machine off.
/// </summary>
/// <param name="random">A number from 0 up to (not including) 1 for each wait.</param>
public sealed class Backoff(Func<double> random, TimeProvider time)
{
    /// <summary>The first dial after a start waits up to this long (FirstDial), so machines that one update restarted
    /// at once do not all dial in the same moment.</summary>
    internal const int FirstDialSpreadMs = 5000;

    private long? _welcomedAt;

    /// <summary>The wait before the first dial: 0 up to (not including) FirstDialSpreadMs, in whole milliseconds.</summary>
    public TimeSpan FirstDial() => TimeSpan.FromMilliseconds(Math.Floor(random() * FirstDialSpreadMs));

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

    /// <summary>The wait before the next attempt for a retry or pending (ControlReconnect); counts the attempt.</summary>
    public TimeSpan Next(string action, long? retryAfterSeconds)
    {
        var ms = ControlReconnect.DelayMs(action, Attempt, random(), retryAfterSeconds);
        if (Attempt < int.MaxValue) Attempt++;
        return TimeSpan.FromMilliseconds(ms);
    }

    /// <summary>A Retry-After header value as whole seconds: 1 to 15 digits, optional spaces or tabs around them. Any
    /// other form (an HTTP date, a fraction, a sign) is ignored (null).</summary>
    public static long? ReadRetryAfter(string? value)
    {
        var text = value?.Trim(' ', '\t');
        if (text is null || text.Length is < 1 or > 15 || !text.All(char.IsAsciiDigit)) return null;
        return long.Parse(text, NumberStyles.None, CultureInfo.InvariantCulture);
    }
}
