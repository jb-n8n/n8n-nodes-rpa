namespace Rpa.Supervisor.Core.Control;

/// <summary>What a heartbeat says about the machine, read each time one is sent. Mode and Session are open
/// enumerations (HeartbeatModes, HeartbeatSessions); PolicyHash is the SHA-256 of the local runner policy file, in
/// lowercase hex.</summary>
/// <param name="Busy">The runner holds a run.</param>
public sealed record MachineStatus(string Mode, string Session, bool Busy, string PolicyHash);

/// <summary>Where the connector reads the machine's state for a heartbeat. Whoever changes it (a run begins or ends,
/// the bot user's session changes) calls ControlConnector.StatusChanged.</summary>
public interface IMachineStatus
{
    MachineStatus Read();
}

/// <summary>
/// When the machine leg's heartbeats go (rpa-control/1, Machine leg): one at Start, then HeartbeatIntervalMs after the
/// last one, and on Changed at once, but never sooner than MinHeartbeatGapMs after the last one (a change within that
/// gap goes with the heartbeat at its end). So a machine sends at most one heartbeat a second, which keeps it below
/// MaxMachineMessages in any MachineMessageWindowMs. send is called in order, one at a time; it must not block, and the
/// caller must not hold a lock send takes while it calls Changed or Dispose.
/// </summary>
public sealed class HeartbeatSchedule : IDisposable
{
    private static readonly TimeSpan Interval = TimeSpan.FromMilliseconds(ControlProtocol.HeartbeatIntervalMs);
    private static readonly TimeSpan Gap = TimeSpan.FromMilliseconds(ControlProtocol.MinHeartbeatGapMs);

    private readonly object _gate = new();
    private readonly TimeProvider _time;
    private readonly Action _send;
    private readonly ITimer _timer;
    private long? _lastSent;
    // When the timer fires next: the next heartbeat.
    private long _due;
    private bool _stopped;

    public HeartbeatSchedule(TimeProvider time, Action send)
    {
        _time = time;
        _send = send;
        _timer = time.CreateTimer(_ => Send(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    }

    /// <summary>Sends the first heartbeat now.</summary>
    public void Start() => Send();

    /// <summary>The machine's state changed: a heartbeat now, or at the end of the gap after the last one. Before Start,
    /// nothing.</summary>
    public void Changed()
    {
        lock (_gate)
        {
            if (_stopped || _lastSent is not { } last) return;
            var wait = Gap - _time.GetElapsedTime(last);
            if (wait > TimeSpan.Zero)
            {
                // The timer already fires sooner: that heartbeat carries the change.
                if (_time.GetElapsedTime(_time.GetTimestamp(), _due) <= wait) return;
                _due = _time.GetTimestamp() + (long)(wait.TotalSeconds * _time.TimestampFrequency);
                _timer.Change(wait, Timeout.InfiniteTimeSpan);
                return;
            }
        }
        Send();
    }

    private void Send()
    {
        lock (_gate)
        {
            if (_stopped) return;
            var now = _time.GetTimestamp();
            _lastSent = now;
            _due = now + (long)(Interval.TotalSeconds * _time.TimestampFrequency);
            _timer.Change(Interval, Timeout.InfiniteTimeSpan);
            _send();
        }
    }

    /// <summary>Stops the heartbeats; a second call does nothing.</summary>
    public void Dispose()
    {
        lock (_gate)
        {
            if (_stopped) return;
            _stopped = true;
            _timer.Dispose();
        }
    }
}
