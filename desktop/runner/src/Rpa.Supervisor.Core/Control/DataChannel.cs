using System.Net;
using System.Net.WebSockets;

namespace Rpa.Supervisor.Core.Control;

/// <summary>The bot user's session as a run needs it: held while a data channel is served (so it is not signed out
/// under the run), and made ready (signed in) on demand. SessionManager in unattended mode; NoRunSession when someone
/// else signs the user in.</summary>
public interface IRunSession
{
    IDisposable Hold();

    /// <summary>Returns when the session is ready for the runner, or throws (SessionException).</summary>
    Task EnsureAsync(CancellationToken ct);
}

/// <summary>A session that is always ready: the bot user is signed in by Windows or by a person.</summary>
public sealed class NoRunSession : IRunSession
{
    public IDisposable Hold() => new Nothing();

    public Task EnsureAsync(CancellationToken ct) => Task.CompletedTask;

    private sealed class Nothing : IDisposable
    {
        public void Dispose()
        {
        }
    }
}

/// <summary>Opens the WebSocket of a data channel to RPA Control.</summary>
public interface IDataChannelDialer
{
    /// <summary>Throws DataChannelRefusedException when RPA Control answers with an HTTP status instead of the
    /// upgrade.</summary>
    Task<WebSocket> ConnectAsync(DataChannelRequest request, CancellationToken ct);
}

/// <summary>RPA Control answered a data channel's upgrade with Status (401: not a channel it offered this machine, or
/// not within its time; 503: the replica reached does not lead). Nothing of the answer's body is kept.</summary>
public sealed class DataChannelRefusedException(int status) : IOException($"RPA Control answered HTTP {status} instead of opening the data channel")
{
    public int Status { get; } = status;
}

/// <summary>Every attempt to open a data channel within its time was answered 503: no replica it reached led.</summary>
internal sealed class DataChannelNoLeaderException(int attempts) : IOException($"RPA Control answered HTTP 503 to all {attempts} attempts to open the data channel")
{
    public int Attempts { get; } = attempts;
}

/// <summary>Opens a data channel to RPA Control (GET /v1/data/&lt;channel id&gt;, upgraded) with the open's
/// Authorization header, through the machine leg's handler rules (ControlHttp.Handler: no redirect, the route of the
/// proxy settings, the certificate checked against the Windows trust store or only the CA pinned at enrollment).</summary>
public sealed class ControlDataChannelDialer(HttpMessageHandler handler) : IDataChannelDialer
{
    private readonly HttpMessageInvoker _invoker = new(handler, disposeHandler: false);

    public async Task<WebSocket> ConnectAsync(DataChannelRequest request, CancellationToken ct)
    {
        var url = new UriBuilder(request.Url) { Scheme = request.Url.Scheme is "https" or "wss" ? "wss" : "ws", Port = request.Url.Port }.Uri;
        var socket = new ClientWebSocket();
        socket.Options.SetRequestHeader("Authorization", request.Authorization);
        socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
        // RPA Control's status when it refuses the upgrade.
        socket.Options.CollectHttpResponseDetails = true;
        try
        {
            await socket.ConnectAsync(url, _invoker, ct);
            return socket;
        }
        catch (WebSocketException) when (socket.HttpStatusCode != 0 && socket.HttpStatusCode != HttpStatusCode.SwitchingProtocols)
        {
            var status = (int)socket.HttpStatusCode;
            socket.Dispose();
            throw new DataChannelRefusedException(status);
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }
}

/// <summary>
/// Serves the data channels the connector accepts (docs/reference/rpa-control-protocol.md, Data channel): for an open
/// from the RPA Control that welcomed the machine, it holds the bot user's session, opens the data channel to RPA
/// Control (within OpenLimit of the open, RPA Control's OpenTimeoutMs; an answer 503, from the replica that does not
/// lead, is tried again on a new connection: OpenAsync), and only then signs the bot user in (nothing
/// signs in before such an open), connects to the runner (RunnerDialer, with the runner's token) and relays every
/// message between the two (RunnerBridge) until either side closes. The sign-in and the runner's dial share one time
/// limit (ready, the supervisor's ReadySeconds), and stop as soon as the worker's side of the channel is gone (its
/// close, or a break), which frees the machine at once. The run ends with its data channel, and the data channel closes
/// when the machine leg closes (the connector cancels ct). A channel that does not reach its run is logged with the
/// step that failed and why (RPA Control's HTTP status, the sign-in's reason, the runner dialler's reason, or the
/// operating system's error: ControlConnector.Explain), never with a token, a signature or anything a peer wrote.
/// Busy: from an open until its channel ends, and after it while the runner may still hold the run the channel began
/// (RunWatch), and while the machine drains. A channel whose open agreed the resumable data channel is served by
/// ResumableChannel instead, and lives through a drop of its connection or of the machine leg until its window passes.
/// Draining (Drain, until Serve; in memory only, so a service that starts again serves): no new channel is taken, and
/// the open goes unanswered as it does while a channel is held, so RPA Control offers the run to another machine; the
/// channels served and a resume of the one held go on untouched. A channel is taken, and the drain read, under one lock
/// (_gate), so once Drained is true no run starts until Serve.
/// </summary>
public sealed partial class DataChannels : IDataChannels
{
    /// <summary>RPA Control accepts a data channel within OpenTimeoutMs of its open.</summary>
    internal static readonly TimeSpan OpenLimit = TimeSpan.FromMilliseconds(ControlProtocol.OpenTimeoutMs);

    private readonly IDataChannelDialer _control;
    private readonly IRunSession _session;
    private readonly IRunnerDialer _runner;
    private readonly ISupervisorLog _log;
    private readonly TimeProvider _time;
    private readonly TimeSpan _ready;
    private readonly Func<double> _random;
    private readonly object _gate = new();
    private int _serving;
    private bool _draining;
    // Until when the runner may still hold a run a channel began (RunWatch), on _time's clock.
    private DateTimeOffset _heldUntil = DateTimeOffset.MinValue;
    private ITimer? _free;

    /// <param name="ready">How long the sign-in and the runner's dial may take together, for each channel.</param>
    /// <param name="random">0 &lt;= random &lt; 1, for the random part of the wait before an open is tried again;
    /// Random.Shared by default.</param>
    public DataChannels(IDataChannelDialer control, IRunSession session, IRunnerDialer runner, ISupervisorLog log, TimeProvider time, TimeSpan ready,
        Func<double>? random = null)
    {
        _control = control;
        _session = session;
        _runner = runner;
        _log = log;
        _time = time;
        _ready = ready;
        _random = random ?? Random.Shared.NextDouble;
    }

    public bool Busy
    {
        get
        {
            lock (_gate) return _draining || InProgress;
        }
    }

    /// <summary>The machine drains and no run is in progress: no channel is served and the runner holds no run a channel
    /// began. It stays true until Serve, since no channel is taken meanwhile.</summary>
    public bool Drained
    {
        get
        {
            lock (_gate) return _draining && !InProgress;
        }
    }

    // Under _gate: a channel is served, or the runner may still hold the run one began.
    private bool InProgress => _serving > 0 || _time.GetUtcNow() < _heldUntil;

    public event Action? BusyChanged;

    /// <summary>Takes no new data channel from now on and says busy (see the class). True when it was not draining.</summary>
    public bool Drain()
    {
        lock (_gate)
        {
            if (_draining) return false;
            _draining = true;
        }
        BusyChanged?.Invoke();
        return true;
    }

    /// <summary>Ends a drain: new data channels are taken again. True when it was draining.</summary>
    public bool Serve()
    {
        lock (_gate)
        {
            if (!_draining) return false;
            _draining = false;
        }
        BusyChanged?.Invoke();
        return true;
    }

    public async Task ServeAsync(DataChannelRequest request, Action opened, CancellationToken ct)
    {
        bool draining;
        lock (_gate)
        {
            draining = _draining;
            if (!draining) _serving++;
        }
        if (draining)
        {
            _log.Info($"The data channel {request.Channel} was not opened: this machine is draining (RpaSupervisor.exe drain), so it takes no new run.");
            return;
        }
        BusyChanged?.Invoke();
        var watch = new RunWatch(_time);
        try
        {
            using var hold = _session.Hold();
            if (request.Offer is { Resumable: true, ChannelSecret: { } secret }) await ServeResumableAsync(request, secret, opened, watch, ct);
            else await ServeChannelAsync(request, opened, watch, ct);
        }
        finally
        {
            Ended(watch.Remaining);
        }
    }

    private async Task ServeChannelAsync(DataChannelRequest request, Action opened, RunWatch watch, CancellationToken ct)
    {
        WebSocket channel;
        try
        {
            channel = await OpenAsync(request, ct);
        }
        catch (Exception e) when (!ct.IsCancellationRequested)
        {
            _log.Failure(null, $"The data channel {request.Channel} was not opened: {OpenProblem(e)}.");
            return;
        }
        using (channel)
        {
            opened();
            _log.Info($"The data channel {request.Channel} is open.");
            using var reading = new ReadAhead(channel, ct);
            using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
            var signedIn = false;
            var reaching = ReachRunnerAsync(() => signedIn = true, stop.Token);
            if (await Task.WhenAny(reaching, reading.Gone) != reaching)
            {
                stop.Cancel();
                await AbandonAsync(reaching);
                ct.ThrowIfCancellationRequested();
                await RunnerBridge.CloseAsync(channel);
                _log.Failure(null, $"The data channel {request.Channel} closed before the runner was reached: the worker's side is gone, so the RPA Supervisor stopped {(signedIn ? "dialling the runner" : "signing the bot user in")}.");
                return;
            }
            var (toRunner, why) = await reaching;
            if (toRunner is null)
            {
                _log.Failure(null, $"The data channel {request.Channel} ended before the runner was reached. {why}");
                await RunnerBridge.CloseAsync(channel);
                return;
            }
            using (toRunner)
                await RunnerBridge.RelayAsync(reading, channel, toRunner, watch, ct);
            _log.Info($"The data channel {request.Channel} closed; its run ended.");
        }
    }

    // The bot user signed in (then signedIn is called), then the runner reached, within _ready together: the runner's
    // dial gets what the sign-in left. The runner's WebSocket, or why not as a sentence.
    private async Task<(WebSocket? Runner, string? Why)> ReachRunnerAsync(Action signedIn, CancellationToken ct)
    {
        var started = _time.GetTimestamp();
        using (var limit = new CancellationTokenSource(_ready, _time))
        using (var signIn = CancellationTokenSource.CreateLinkedTokenSource(ct, limit.Token))
        {
            try
            {
                await _session.EnsureAsync(signIn.Token);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                return (null, $"The bot user was not signed in within {_ready.TotalSeconds:0} s.");
            }
            catch (SessionException e)
            {
                return (null, $"Signing the bot user in failed: {e.Message}");
            }
        }
        signedIn();
        var left = _ready - _time.GetElapsedTime(started);
        try
        {
            return (await _runner.ConnectAsync(left > TimeSpan.Zero ? left : TimeSpan.Zero, ct), null);
        }
        catch (RunnerUnavailableException e)
        {
            return (null, e.Message);
        }
    }

    // Waits for the sign-in or the dial that was stopped, and closes a runner's WebSocket it made all the same.
    private static async Task AbandonAsync(Task<(WebSocket? Runner, string? Why)> reaching)
    {
        try
        {
            var (runner, _) = await reaching;
            runner?.Dispose();
        }
        catch (OperationCanceledException)
        {
        }
    }

    /// <summary>Opens the data channel to RPA Control within OpenLimit of now (the open, or the resume). An answer 503
    /// (not_leader: the connection reached the replica that does not lead) is tried again on a new connection after
    /// NotLeaderRetryMs plus a random part (ControlReconnect.NotLeaderAgainMs), for as long as the next attempt starts within
    /// OpenLimit; each wait is logged. Retry-After is not waited for. Any other refusal or failure ends it as it is, and
    /// 503s until the time is over end it with DataChannelNoLeaderException. ct (the machine leg) or stop (a resumable
    /// channel that ended) end it at once, also while it waits.</summary>
    private async Task<WebSocket> OpenAsync(DataChannelRequest request, CancellationToken ct, CancellationToken stop = default)
    {
        var started = _time.GetTimestamp();
        using var limit = new CancellationTokenSource(OpenLimit, _time);
        using var connecting = CancellationTokenSource.CreateLinkedTokenSource(ct, stop, limit.Token);
        var attempts = 0;
        while (true)
        {
            DataChannelRefusedException refused;
            attempts++;
            try
            {
                return await _control.ConnectAsync(request, connecting.Token);
            }
            catch (DataChannelRefusedException e)
            {
                refused = e;
            }
            catch (OperationCanceledException) when (attempts > 1 && limit.IsCancellationRequested && !ct.IsCancellationRequested && !stop.IsCancellationRequested)
            {
                // The time ran out during an attempt after 503s.
                throw new DataChannelNoLeaderException(attempts - 1);
            }
            var elapsed = (long)_time.GetElapsedTime(started).TotalMilliseconds;
            if (ControlReconnect.NotLeaderAgainMs(refused.Status, elapsed, ControlProtocol.OpenTimeoutMs, _random()) is not { } wait)
            {
                if (refused.Status == 503) throw new DataChannelNoLeaderException(attempts);
                throw refused;
            }
            var waiting = Task.Delay(TimeSpan.FromMilliseconds(wait), _time, connecting.Token);
            _log.Info($"RPA Control answered the data channel {request.Channel} with HTTP 503 (the replica it reached does not lead); it opens it again in {wait} ms.");
            try
            {
                await waiting;
            }
            catch (OperationCanceledException) when (limit.IsCancellationRequested && !ct.IsCancellationRequested && !stop.IsCancellationRequested)
            {
                throw new DataChannelNoLeaderException(attempts);
            }
        }
    }

    private static string OpenProblem(Exception e, string after = "open") => e switch
    {
        DataChannelNoLeaderException n => $"RPA Control answered HTTP 503 to all {n.Attempts} attempts within {OpenLimit.TotalSeconds:0} s of the {after} (no replica it reached leads)",
        OperationCanceledException => $"it was not open within {OpenLimit.TotalSeconds:0} s of the {after}",
        DataChannelRefusedException { Status: 401 } => "RPA Control refused it with HTTP 401 (it takes a data channel only from the machine it offered it to, and only in time)",
        DataChannelRefusedException r => $"RPA Control refused it with HTTP {r.Status}",
        _ => $"RPA Control could not be reached: {ControlConnector.Explain(e)}",
    };

    // A channel ended: busy no more unless the runner may still hold the run it began (remaining), or one before.
    private void Ended(TimeSpan remaining)
    {
        lock (_gate)
        {
            _serving--;
            var until = _time.GetUtcNow() + remaining;
            if (remaining > TimeSpan.Zero && until > _heldUntil)
            {
                _heldUntil = until;
                _free ??= _time.CreateTimer(_ => Freed(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
                _free.Change(remaining, Timeout.InfiniteTimeSpan);
            }
        }
        BusyChanged?.Invoke();
    }

    // The time the runner may hold a run is over (a timer that fired early waits for the rest).
    private void Freed()
    {
        lock (_gate)
        {
            var left = _heldUntil - _time.GetUtcNow();
            if (left > TimeSpan.Zero)
            {
                _free!.Change(left, Timeout.InfiniteTimeSpan);
                return;
            }
        }
        BusyChanged?.Invoke();
    }
}
