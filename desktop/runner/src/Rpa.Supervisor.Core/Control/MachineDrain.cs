namespace Rpa.Supervisor.Core.Control;

/// <summary>The four events between RpaSupervisor.exe drain and the running service. In the service they are named and
/// only SYSTEM and Administrators may open them (Rpa.Supervisor's DrainSignals). DrainRequest and CancelRequest are the
/// command's asks, which the service takes one at a time (auto-reset); Draining and Drained are the service's state
/// (manual reset), which only the service sets: Draining while the machine drains, Drained while it drains and no run
/// is in progress.</summary>
public sealed record DrainEvents(EventWaitHandle DrainRequest, EventWaitHandle CancelRequest, EventWaitHandle Draining, EventWaitHandle Drained);

/// <summary>
/// The service's side of RpaSupervisor.exe drain: takes the asks of DrainEvents (Listen) and drains the data channels
/// or ends their drain (DataChannels.Drain, Serve), and shows the drain's state in Draining and Drained. Drained is set
/// only after DataChannels said Drained (no channel can be taken from then on), and reset before a cancel lets channels
/// be taken again, both under one lock: so while Drained is set, no run starts. A new MachineDrain (the service started
/// again) resets all four events, since the drain is in memory only. Dispose, before the events are closed, ends its
/// use of them.
/// </summary>
public sealed class MachineDrain : IDisposable
{
    private readonly DataChannels _channels;
    private readonly DrainEvents _events;
    private readonly ISupervisorLog _log;
    private readonly object _gate = new();
    // Drained as last set, for the log line when it is first set.
    private bool _drained;
    // Disposed: the events are not touched any more.
    private bool _closed;

    public MachineDrain(DataChannels channels, DrainEvents events, ISupervisorLog log)
    {
        _channels = channels;
        _events = events;
        _log = log;
        // A drain command can hold the events of the service's earlier run open: what they said then is over.
        events.Drained.Reset();
        events.Draining.Reset();
        events.DrainRequest.Reset();
        events.CancelRequest.Reset();
        channels.BusyChanged += Changed;
    }

    /// <summary>Takes the asks until stop is cancelled or the events are closed. A cancel and a drain asked at the same
    /// time end with the machine serving: the cancel wins, and the drain command that asked for the drain sees that its
    /// drain ended and says so.</summary>
    public void Listen(CancellationToken stop)
    {
        WaitHandle[] asks = [_events.CancelRequest, _events.DrainRequest, stop.WaitHandle];
        try
        {
            while (true)
            {
                var which = WaitHandle.WaitAny(asks);
                if (which == 2) return;
                if (which == 0 || _events.CancelRequest.WaitOne(0))
                {
                    _ = _events.DrainRequest.WaitOne(0);
                    Cancel();
                }
                else
                {
                    Start();
                }
            }
        }
        catch (ObjectDisposedException)
        {
            // The service stops: the events are closed.
        }
    }

    /// <summary>Starts draining: no new run from now on; the run in progress goes on. Drained is set before Draining, so
    /// that a drain command that sees Draining sees Drained too when no run is in progress.</summary>
    public void Start()
    {
        bool started, drained;
        lock (_gate)
        {
            if (_closed) return;
            started = _channels.Drain();
            drained = Mirror();
            _events.Draining.Set();
        }
        if (started) _log.Info("This machine is draining (RpaSupervisor.exe drain): it takes no new run, and the run in progress goes on.");
        if (drained) SayDrained();
    }

    /// <summary>Ends a drain: the machine takes runs again. Drained is reset first and Draining last, so that a drain
    /// command that sees Draining reset knows the machine serves.</summary>
    public void Cancel()
    {
        bool ended;
        lock (_gate)
        {
            if (_closed) return;
            _events.Drained.Reset();
            _drained = false;
            ended = _channels.Serve();
            _events.Draining.Reset();
        }
        if (ended) _log.Info("The drain was cancelled: this machine takes runs again.");
    }

    // A run began or ended. Start and Cancel set the events for their own change, under the lock.
    private void Changed()
    {
        if (Monitor.IsEntered(_gate)) return;
        bool drained;
        lock (_gate)
        {
            if (_closed) return;
            drained = Mirror();
        }
        if (drained) SayDrained();
    }

    /// <summary>Stops following the data channels and touching the events; the service then closes them.</summary>
    public void Dispose()
    {
        _channels.BusyChanged -= Changed;
        lock (_gate) _closed = true;
    }

    // Under _gate. Drained is set only while DataChannels says Drained, which stays so until Cancel resets the event.
    // True when it was not set before.
    private bool Mirror()
    {
        var drained = _channels.Drained;
        if (drained) _events.Drained.Set();
        else _events.Drained.Reset();
        var first = drained && !_drained;
        _drained = drained;
        return first;
    }

    private void SayDrained() => _log.Info("This machine is drained: no run is in progress, and it can be stopped.");
}
