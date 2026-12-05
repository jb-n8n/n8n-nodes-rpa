using System.Net.Sockets;
using System.Text;

namespace Rpa.Supervisor.Core.Control;

/// <summary>What the connector dials and how it proves who it is.</summary>
/// <param name="Service">RPA Control's public URL from the machine's connection settings. The audience of every signed
/// text is derived from it (ControlSignatures.AudienceOf), never from anything a server sent.</param>
/// <param name="MachineId">The machine id RPA Control gave at enrollment.</param>
/// <param name="Sign">Signs a text with the machine key: ECDSA P-256 over SHA-256 of its UTF-8 bytes, the signature in
/// the protocol's form (as ControlSignatures.Sign makes it). The key never leaves it.</param>
/// <param name="Version">The RPA Supervisor's version, for heartbeats (major.minor.patch, optionally a pre-release).</param>
/// <param name="Features">Feature tokens the machine announces in its heartbeats, besides those of its data channels
/// (IDataChannels.Features).</param>
public sealed record ControlConnectorOptions(Uri Service, string MachineId, Func<string, string> Sign, string Version, IReadOnlyList<string>? Features = null)
{
    private bool PrintMembers(StringBuilder builder)
    {
        builder.Append("Service = ").Append(Service).Append(", MachineId = ").Append(MachineId).Append(", Version = ").Append(Version);
        return true;
    }
}

/// <summary>A data channel RPA Control asked for with open: where to connect, and the Authorization header that proves
/// the machine (its signature of the open's nonce, for this channel only), and what the open agreed for the channel
/// (OpenChannel.Offer; none for a resume). ToString leaves the Authorization and the offer out.</summary>
public sealed record DataChannelRequest(Uri Url, string Channel, string Authorization, ChannelOffer? Offer = null)
{
    private bool PrintMembers(StringBuilder builder)
    {
        builder.Append("Url = ").Append(Url).Append(", Channel = ").Append(Channel);
        return true;
    }
}

/// <summary>Opens and serves the data channels the connector accepts.</summary>
public interface IDataChannels
{
    /// <summary>Opens the data channel of request and serves it until it closes; the run ends with it. Calls opened once,
    /// when the channel is open (heartbeats then name it). ct is cancelled when the machine leg closes, and the channel
    /// closes with it; a resumable channel's connection drops with it instead, and the channel waits for a resume.</summary>
    Task ServeAsync(DataChannelRequest request, Action opened, CancellationToken ct);

    /// <summary>The machine cannot take a run because of its data channels: one is being served, or the runner may still
    /// hold the run one began, or the machine drains (DataChannels.Drain). Heartbeats then say busy.</summary>
    bool Busy { get; }

    /// <summary>Busy may have changed: a heartbeat goes soon.</summary>
    event Action? BusyChanged;

    /// <summary>Feature tokens the data channels support, for the heartbeat's features.</summary>
    IReadOnlyList<string> Features => [];

    /// <summary>The resumable channel the machine holds, with its connection open or dropped, until it ends; heartbeats
    /// name it, on any machine leg.</summary>
    string? HeldChannel => null;

    /// <summary>RPA Control's resume for the channel the machine holds: opens it again with request (signed over the
    /// resume's nonce) and serves that connection until it ends. ct is cancelled when the machine leg closes.</summary>
    Task ResumeAsync(DataChannelRequest request, CancellationToken ct) => Task.CompletedTask;
}

/// <summary>The connector waits Delay before attempt Attempt (counting from 0): Action is retry, pending or parked
/// (ControlReconnect), Reason says why the last connection ended, without anything the service or a proxy wrote.
/// Leader: the wait is the leader backoff's (the leader is elsewhere), and Attempt counts within its row.</summary>
public sealed record ConnectorRetry(string Action, TimeSpan Delay, int Attempt, string Reason, bool Leader = false);

/// <summary>RPA Control welcomed the machine on a connection: the name and the pool it knows the machine by.</summary>
public sealed record ConnectorWelcome(string Name, string Pool);

/// <summary>The machine is parked (rpa-control/1, Reconnecting): RPA Control said, after the machine's auth, that it is
/// revoked or released. Code is machine_revoked or machine_released, Since when it was told, NextAttempt when it asks
/// again. The machine keeps its key and its enrollment; the state ends by itself on the next welcome.</summary>
public sealed record ConnectorParked(string Code, DateTimeOffset Since, DateTimeOffset NextAttempt);

/// <summary>
/// The machine leg of rpa-control/1 (docs/reference/rpa-control-protocol.md, Machine leg): the RPA Supervisor dials out to
/// RPA Control and keeps one connection, as images/control/protocol/fake-machine.mjs does. On a connection it answers
/// the one challenge with exactly one auth (the machine id and its signature over the audience, the machine id and the
/// nonce), counts a welcome only after that auth and only for its own machine id, then sends heartbeats (HeartbeatSchedule),
/// which say busy while the machine's state (IMachineStatus) or its data channels (IDataChannels.Busy) say so.
/// A second challenge, a challenge after welcome, a welcome for another machine id or a message that does not parse
/// closes the connection with invalid_message; a message of a type it does not know and a second welcome are ignored.
/// It acts on open only when welcomed and holding no channel and none being opened, once per channel id and at most
/// MaxChannelAttemptsPerMinute a minute, never for one of the last RememberedChannelIds it acted on; on resume only for
/// the resumable channel its data channels hold (IDataChannels.HeldChannel, which heartbeats name on any leg), within
/// the same count a minute.
/// revoked, or a close that says revoked or released, counts only after its auth on that connection. Messages up to
/// MaxPreAuthMessageBytes are taken before welcome and MaxControlMessageBytes after.
/// A connection on which nothing arrived (a ping, a pong or a message) for SilenceTimeoutMs, and one not welcomed within
/// WelcomeTimeoutMs of the upgrade, are closed with 1001 (MachineCloses); one on which a send failed is dropped without
/// a close frame (the connection is broken). A heartbeat is skipped while the last one is still being sent. After every
/// end it decides by ControlReconnect what RPA Control sent and waits as Backoff says. Nothing RPA Control sends stops
/// it for good (in version 1 RPA Control's answers are authenticated by TLS only): told after its auth that the
/// machine is revoked or released, it is parked (Parked, and a failure log line) and asks again after ParkedRetryMs
/// plus a random part, for as long as the answer repeats; the next welcome ends that state. Every data channel closes
/// with the machine leg (a resumable one waits for a resume, on this leg or a later one).
/// Its log lines name codes, statuses and close codes, never a body, a close reason that is not an error code, an
/// exception's message, a signature or a nonce.
/// </summary>
public sealed class ControlConnector
{
    private static readonly IReadOnlyDictionary<string, string> NoHeaders = new Dictionary<string, string>();
    private static readonly TimeSpan Silence = TimeSpan.FromMilliseconds(ControlProtocol.SilenceTimeoutMs);
    private static readonly TimeSpan OneMinute = TimeSpan.FromMinutes(1);

    /// <summary>How long dialling and the upgrade may take, from the dial to a 101 or to the end of a refusal's body
    /// (ConnectTimeoutMs).</summary>
    internal static readonly TimeSpan ConnectTimeout = TimeSpan.FromMilliseconds(ControlProtocol.ConnectTimeoutMs);

    /// <summary>A connection that is not welcomed this long after the upgrade ends and is dialled again through the
    /// backoff; pings do not extend it, so a service that never authenticates the machine cannot hold it.</summary>
    internal static readonly TimeSpan WelcomeDeadline = TimeSpan.FromMilliseconds(ControlProtocol.WelcomeTimeoutMs);

    private readonly ControlConnectorOptions _options;
    // What heartbeats announce: the options' features and the data channels'.
    private readonly IReadOnlyList<string>? _features;
    private readonly IControlSocketFactory _sockets;
    private readonly IMachineStatus _status;
    private readonly IDataChannels? _channels;
    private readonly ISupervisorLog _log;
    private readonly TimeProvider _time;
    private readonly Backoff _backoff;
    private readonly string _audience;
    private readonly Uri _machineUrl;
    private readonly object _gate = new();
    private readonly HashSet<string> _tried = new(StringComparer.Ordinal);
    private readonly Queue<string> _triedInOrder = new();
    private readonly Queue<long> _triedAt = new();
    private Leg? _leg;
    private ConnectorParked? _parked;
    private int _running;

    /// <param name="channels">Serves data channels; without it every open is ignored.</param>
    /// <param name="random">A number from 0 up to (not including) 1, for the backoff's jitter.</param>
    public ControlConnector(ControlConnectorOptions options, IControlSocketFactory sockets, IMachineStatus status, IDataChannels? channels,
        ISupervisorLog log, TimeProvider time, Func<double> random)
    {
        _audience = ControlSignatures.AudienceOf(options.Service);
        if (!ControlFormats.Matches("machineId", options.MachineId)) throw ControlMessages.Invalid("machineId");
        if (!ControlFormats.Matches("version", options.Version)) throw ControlMessages.Invalid("version");
        _features = channels?.Features is { Count: > 0 } supported
            ? (options.Features ?? Array.Empty<string>()).Union(supported, StringComparer.Ordinal).ToArray()
            : options.Features;
        if (_features is { } features
            && (features.Count > ControlProtocol.MaxFeatures || features.Any(f => !ControlFormats.Matches("feature", f))))
            throw ControlMessages.Invalid("features");
        _options = options;
        _sockets = sockets;
        _status = status;
        _channels = channels;
        _log = log;
        _time = time;
        _backoff = new Backoff(random, time);
        _machineUrl = new Uri(options.Service, ControlProtocol.MachinePath);
        if (channels is not null) channels.BusyChanged += StatusChanged;
    }

    /// <summary>Raised before each wait for the next attempt, once the wait has begun. A handler that throws is logged
    /// (the exception's type) and does not stop the connector or the other handlers.</summary>
    public event Action<ConnectorRetry>? Reconnecting;

    /// <summary>Raised when RPA Control welcomed the machine on a connection, after the log line that says so. A handler
    /// that throws is logged (the exception's type) and does not stop the connector or the other handlers.</summary>
    public event Action<ConnectorWelcome>? Welcomed;

    /// <summary>Set while the machine is parked: what RPA Control said, when, and when the connector asks again; null
    /// otherwise (also once a welcome came after it).</summary>
    public ConnectorParked? Parked
    {
        get { lock (_gate) return _parked; }
    }

    /// <summary>The machine's state (IMachineStatus) changed: a heartbeat goes soon.</summary>
    public void StatusChanged()
    {
        Leg? leg;
        lock (_gate) leg = _leg;
        leg?.Schedule.Changed();
    }

    /// <summary>Keeps the machine leg up until ct is cancelled, then throws OperationCanceledException, after closing the
    /// leg with 1001. Nothing RPA Control sends ends it: told the machine is revoked or released, it is parked and asks
    /// again later. The first dial waits Backoff.FirstDial. It runs once per connector: a second call throws
    /// InvalidOperationException.
    /// A stop (ct) ends it at once while it dials or waits; on a connection it cancels the receive and every send at
    /// once, and then waits for the close frame only as long as the socket's close limit
    /// (ControlWebSocket.CloseWriteLimit).</summary>
    public async Task RunAsync(CancellationToken ct)
    {
        if (Interlocked.Exchange(ref _running, 1) == 1) throw new InvalidOperationException("the connector already ran");
        var firstDial = _backoff.FirstDial();
        if (firstDial > TimeSpan.Zero) await Task.Delay(firstDial, _time, ct);
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var end = await LegAsync(ct);
            _backoff.LegEnded();
            var delay = _backoff.Next(end.Action, end.RetryAfterSeconds, end.NotLeader);
            var wait = Task.Delay(delay, _time, ct);
            var next = $"{delay.TotalMilliseconds:0} ms";
            if (end.Action == ControlReconnect.Parked)
            {
                var code = end.ParkedCode ?? ControlErrors.MachineRevoked;
                var now = _time.GetUtcNow();
                lock (_gate) _parked = new ConnectorParked(code, now, now + delay);
                _log.Failure(null, code == ControlErrors.MachineReleased
                    ? $"RPA Control at {_audience} says an administrator released this machine's name ({end.Reason}). The machine is parked: it keeps its key and asks again in {next}; enroll the machine again to use it."
                    : $"RPA Control at {_audience} says this machine is revoked ({end.Reason}). The machine is parked: it keeps its key and asks again in {next}.");
            }
            else
            {
                _log.Failure(null, end.Action == ControlReconnect.Pending
                    ? $"RPA Control at {_audience} did not take this machine: {end.Reason}. It tries again in {next}."
                    : $"The connection to RPA Control at {_audience} ended: {end.Reason}. It connects again in {next}.");
            }
            Raise(Reconnecting, nameof(Reconnecting), _backoff.LeaderWait
                ? new ConnectorRetry(end.Action, delay, _backoff.LeaderAttempt - 1, end.Reason, Leader: true)
                : new ConnectorRetry(end.Action, delay, _backoff.Attempt - 1, end.Reason));
            await wait;
        }
    }

    /// <summary>A welcome ends a parked state.</summary>
    private void OnWelcomed()
    {
        ConnectorParked? was;
        lock (_gate)
        {
            was = _parked;
            _parked = null;
        }
        if (was is not null) _log.Info($"RPA Control at {_audience} welcomed the machine again: it is no longer parked ({was.Code}).");
    }

    private void Raise<T>(Action<T>? handlers, string name, T value)
    {
        if (handlers is null) return;
        foreach (var handler in handlers.GetInvocationList().Cast<Action<T>>())
        {
            try
            {
                handler(value);
            }
            catch (Exception e)
            {
                _log.Failure(null, $"A handler of the connector's {name} event failed ({Describe(e)}).");
            }
        }
    }

    private async Task<LegEnd> LegAsync(CancellationToken ct)
    {
        IControlSocket socket;
        using (var limit = new CancellationTokenSource(ConnectTimeout, _time))
        using (var connecting = CancellationTokenSource.CreateLinkedTokenSource(ct, limit.Token))
        {
            try
            {
                socket = await _sockets.ConnectAsync(_machineUrl, NoHeaders, connecting.Token);
            }
            catch (ControlRefusedException r)
            {
                // Refused before any auth: the upgrade carries no credential, so whatever the body says, an HTTP refusal
                // is at most pending (ControlReconnect).
                var action = ControlReconnect.Action("machine", r.Code, status: r.Status);
                var reason = r.Code is null ? $"HTTP {r.Status} without an RPA Control error (a proxy's answer?)" : $"HTTP {r.Status} {r.Code}";
                return new LegEnd(action, reason, RetryAfterSeconds: r.RetryAfterSeconds,
                    NotLeader: r.Status == 503 && r.Code == ControlErrors.NotLeader);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (OperationCanceledException)
            {
                return new LegEnd(ControlReconnect.Retry, $"connecting took longer than {ConnectTimeout.TotalSeconds:0} s");
            }
            catch (Exception e)
            {
                return new LegEnd(ControlReconnect.Retry, $"it could not be reached ({Describe(e)})");
            }
        }
        var leg = new Leg(this, socket);
        lock (_gate) _leg = leg;
        try
        {
            return await leg.RunAsync(ct);
        }
        finally
        {
            lock (_gate) _leg = null;
            await leg.DisposeAsync();
        }
    }

    /// <summary>Whether an open for this channel id may be acted on: not one of the last RememberedChannelIds acted on,
    /// and fewer than MaxChannelAttemptsPerMinute in the last minute (on the monotonic timestamp). Counts it when it
    /// may. A resume counts in the attempts a minute only: it opens a channel the machine opened before.</summary>
    private bool MayTry(string channel, bool resume = false)
    {
        lock (_gate)
        {
            var now = _time.GetTimestamp();
            while (_triedAt.Count > 0 && _time.GetElapsedTime(_triedAt.Peek(), now) >= OneMinute) _triedAt.Dequeue();
            if ((!resume && _tried.Contains(channel)) || _triedAt.Count >= ControlProtocol.MaxChannelAttemptsPerMinute) return false;
            _triedAt.Enqueue(now);
            if (resume) return true;
            _tried.Add(channel);
            _triedInOrder.Enqueue(channel);
            if (_triedInOrder.Count > ControlProtocol.RememberedChannelIds) _tried.Remove(_triedInOrder.Dequeue());
            return true;
        }
    }

    /// <summary>For parked: what RPA Control said, machine_revoked or machine_released (a close 4404 without a reason
    /// the table knows is released).</summary>
    private static string? ParkedCode(string action, string? code, int? closeCode) =>
        action != ControlReconnect.Parked ? null
        : code is ControlErrors.MachineRevoked or ControlErrors.MachineReleased ? code
        : closeCode == ControlMessages.CloseFor(ControlErrors.MachineReleased).Code ? ControlErrors.MachineReleased
        : ControlErrors.MachineRevoked;

    /// <summary>An exception as a log may show it: its type and the kind of error, never its message (which can hold
    /// what a peer or a proxy wrote); for a ControlRouteException in it (a proxy or the pinned CA), its message, which is
    /// written here and holds no credential.</summary>
    internal static string Describe(Exception e) => e switch
    {
        _ when ControlRouteException.In(e) is { } route => route.Message.TrimEnd('.'),
        HttpRequestException { HttpRequestError: var error } when error != HttpRequestError.Unknown => $"{e.GetType().Name}: {error}",
        SocketException s => $"{e.GetType().Name}: {s.SocketErrorCode}",
        _ when e.InnerException is { } inner => $"{e.GetType().Name}: {inner.GetType().Name}",
        _ => e.GetType().Name,
    };

    /// <summary>An exception as an administrator can act on it: the message of the operating system's error under it (a
    /// SocketException or another Win32Exception) or of the TLS check (an AuthenticationException), which .NET writes and
    /// no peer does, with its kind; for anything else only its kind (Describe), since its message can hold what a peer or
    /// a proxy wrote. A WebSocketException is a Win32Exception too, but its message can quote a header of the answer, so
    /// it is not one of them.</summary>
    internal static string Explain(Exception e)
    {
        if (ControlRouteException.In(e) is { } route) return route.Message.TrimEnd('.');
        for (var x = e; x is not null; x = x.InnerException)
            if (x is System.ComponentModel.Win32Exception and not System.Net.WebSockets.WebSocketException or System.Security.Authentication.AuthenticationException)
                return $"{x.Message.TrimEnd('.')} ({Describe(x)})";
        return Describe(e);
    }

    /// <param name="ParkedCode">For parked: machine_revoked or machine_released.</param>
    /// <param name="NotLeader">Refused with 503 not_leader, or closed 1012 not_leader: the leader is elsewhere.</param>
    private sealed record LegEnd(string Action, string Reason, string? ParkedCode = null, long? RetryAfterSeconds = null, bool NotLeader = false);

    private enum LegState
    {
        Connecting,
        AuthSent,
        Welcomed,
    }

    /// <summary>One connection of the machine leg, from the upgrade to its end.</summary>
    private sealed class Leg : IAsyncDisposable
    {
        private readonly ControlConnector _c;
        private readonly IControlSocket _socket;
        // Cancelled when the leg ends (data channels close with it), when the connector is stopped and by EndLeg: the
        // receive and every send stop.
        private readonly CancellationTokenSource _closed = new();
        private readonly CancellationToken _closedToken;
        private readonly ITimer _silence;
        private readonly ITimer _welcomeDeadline;
        private readonly object _gate = new();
        private LegState _state = LegState.Connecting;
        // Why EndLeg ended the leg (silence, the welcome deadline, a send that failed).
        private string? _endReason;
        // A close was sent or the leg is ending: nothing more goes out.
        private bool _ending;
        // A heartbeat is being sent: the next one is skipped until it is out.
        private bool _heartbeatInFlight;
        // The channel the machine holds, and the one being opened.
        private string? _channel;
        private string? _opening;

        public Leg(ControlConnector connector, IControlSocket socket)
        {
            _c = connector;
            _socket = socket;
            _closedToken = _closed.Token;
            Schedule = new HeartbeatSchedule(connector._time, SendHeartbeat);
            _silence = connector._time.CreateTimer(
                _ => EndLeg($"nothing came from RPA Control for {Silence.TotalSeconds:0} s", MachineCloses.Silence), null, Silence, Timeout.InfiniteTimeSpan);
            _welcomeDeadline = connector._time.CreateTimer(
                _ => EndLeg($"RPA Control did not welcome the machine within {WelcomeDeadline.TotalSeconds:0} s", MachineCloses.WelcomeTimeout, unlessWelcomed: true),
                null, WelcomeDeadline, Timeout.InfiniteTimeSpan);
        }

        public HeartbeatSchedule Schedule { get; }

        private bool Welcomed
        {
            get { lock (_gate) return _state == LegState.Welcomed; }
        }

        private string? EndReason
        {
            get { lock (_gate) return _endReason; }
        }

        public async Task<LegEnd> RunAsync(CancellationToken ct)
        {
            // A stop cancels the receive and every send (the auth too) at once.
            using var stop = ct.Register(() => _closed.Cancel());
            while (true)
            {
                ControlReceive received;
                try
                {
                    _closedToken.ThrowIfCancellationRequested();
                    var limit = Welcomed ? ControlProtocol.MaxControlMessageBytes : ControlProtocol.MaxPreAuthMessageBytes;
                    received = await _socket.ReceiveAsync(limit, _closedToken);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    await CloseAsync(MachineCloses.Shutdown, "");
                    ct.ThrowIfCancellationRequested();
                    throw;
                }
                catch (OperationCanceledException) when (EndReason is { } reason)
                {
                    return new LegEnd(ControlReconnect.Retry, reason);
                }
                catch (ControlFrameException e)
                {
                    return new LegEnd(ControlReconnect.Retry, $"RPA Control sent a frame that breaks the frame rules or a size limit (closed with {e.CloseCode})");
                }
                catch (Exception e)
                {
                    return new LegEnd(ControlReconnect.Retry, $"the connection was lost ({Describe(e)})");
                }
                _silence.Change(Silence, Timeout.InfiniteTimeSpan);
                switch (received.Kind)
                {
                    case ControlReceiveKind.Ping or ControlReceiveKind.Pong:
                        continue;
                    case ControlReceiveKind.Close:
                        return Closed(received);
                    case ControlReceiveKind.Binary:
                        return await RefuseAsync(ControlErrors.InvalidMessage, "a binary message");
                    default:
                        if (await OnTextAsync(received.Text!) is { } end) return end;
                        continue;
                }
            }
        }

        private LegEnd Closed(ControlReceive close)
        {
            bool authSent;
            lock (_gate)
            {
                authSent = _state != LegState.Connecting;
                _ending = true;
            }
            var code = ControlFormats.Matches("errorCode", close.CloseReason) ? close.CloseReason : null;
            var action = ControlReconnect.Action("machine", code, closeCode: close.CloseCode, authSent: authSent);
            // not_leader by its reason, or a close 1012 without a code the table knows (the table's row for 1012).
            var notLeader = code == ControlErrors.NotLeader
                || (close.CloseCode == ControlMessages.CloseFor(ControlErrors.NotLeader).Code && (code is null || !ControlProtocol.Errors.ContainsKey(code)));
            return new LegEnd(action, $"RPA Control closed the connection with {close.CloseCode}{(code is null ? "" : $" {code}")}",
                ParkedCode(action, code, close.CloseCode), NotLeader: notLeader);
        }

        /// <summary>Acts on one message; returns how the leg ends, or null when it goes on.</summary>
        private async Task<LegEnd?> OnTextAsync(string text)
        {
            ServiceMessage message;
            try
            {
                message = ControlMessages.ParseServiceMessage(text);
            }
            catch (ControlProtocolException e) when (e.Code == ControlErrors.UnknownType)
            {
                return null;
            }
            catch (ControlProtocolException e)
            {
                return await RefuseAsync(e.Code == ControlErrors.TooLarge ? ControlErrors.TooLarge : ControlErrors.InvalidMessage, "a message that does not parse");
            }

            switch (message)
            {
                case Challenge challenge:
                    bool first;
                    lock (_gate)
                    {
                        // One challenge per connection, before the auth.
                        first = _state == LegState.Connecting;
                        if (first) _state = LegState.AuthSent;
                    }
                    if (!first) return await RefuseAsync(ControlErrors.InvalidMessage, "a second challenge");
                    string auth;
                    try
                    {
                        var options = _c._options;
                        auth = ControlMessages.AuthMessage(options.MachineId, options.Sign(ControlSignatures.MachineText(_c._audience, options.MachineId, challenge.Nonce)));
                    }
                    catch (Exception e)
                    {
                        await CloseAsync(MachineCloses.SigningFailed, "");
                        return new LegEnd(ControlReconnect.Retry, $"the machine key did not sign the challenge ({Describe(e)})");
                    }
                    await SendAsync(auth);
                    return null;

                case Welcome welcome:
                    bool ours;
                    lock (_gate)
                    {
                        // Counts only after the auth, once.
                        if (_state != LegState.AuthSent) return null;
                        ours = welcome.MachineId == _c._options.MachineId;
                        if (ours) _state = LegState.Welcomed;
                    }
                    if (!ours) return await RefuseAsync(ControlErrors.InvalidMessage, "a welcome for another machine id");
                    _welcomeDeadline.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
                    _c._backoff.Welcomed();
                    _c.OnWelcomed();
                    _c._log.Info($"The RPA Supervisor is connected to RPA Control at {_c._audience} as {welcome.Name} in pool {welcome.Pool}.");
                    _c.Raise(_c.Welcomed, nameof(ControlConnector.Welcomed), new ConnectorWelcome(welcome.Name, welcome.Pool));
                    Schedule.Start();
                    return null;

                case OpenChannel open:
                    Open(open);
                    return null;

                case ResumeChannel resume:
                    Resume(resume);
                    return null;

                case Revoked:
                    lock (_gate)
                    {
                        // Before the auth anyone on the path could say so.
                        if (_state == LegState.Connecting) return null;
                    }
                    await CloseAsync(MachineCloses.AfterRevoked, "");
                    return new LegEnd(ControlReconnect.Parked, "it sent revoked", ControlErrors.MachineRevoked);

                default:
                    return null;
            }
        }

        private void Open(OpenChannel open)
        {
            lock (_gate)
            {
                if (_c._channels is null || _ending || _state != LegState.Welcomed || _channel is not null || _opening is not null) return;
                if (_c._channels.HeldChannel is not null || !_c.MayTry(open.Channel)) return;
                _opening = open.Channel;
            }
            if (Request(open.Channel, open.Nonce, open.Offer) is not { } request)
            {
                lock (_gate) _opening = null;
                return;
            }
            _ = ServeAsync(request);
        }

        // Acts on resume only for the resumable channel the data channels hold, on any leg.
        private void Resume(ResumeChannel resume)
        {
            lock (_gate)
            {
                if (_c._channels is null || _ending || _state != LegState.Welcomed) return;
                if (_c._channels.HeldChannel != resume.Channel || !_c.MayTry(resume.Channel, resume: true)) return;
            }
            if (Request(resume.Channel, resume.Nonce, null) is { } request) _ = ResumeAsync(request);
        }

        // The data channel's request, signed over the nonce of its open or resume; null when the key did not sign (logged).
        private DataChannelRequest? Request(string channel, string nonce, ChannelOffer? offer)
        {
            try
            {
                var options = _c._options;
                var signature = options.Sign(ControlSignatures.DataText(_c._audience, options.MachineId, channel, nonce));
                return new DataChannelRequest(new Uri(options.Service, ControlMessages.DataPathOf(channel)), channel,
                    ControlMessages.DataAuthorization(options.MachineId, signature), offer);
            }
            catch (Exception e)
            {
                _c._log.Failure(null, $"The data channel {channel} was not opened: the machine key did not sign ({Describe(e)}).");
                return null;
            }
        }

        private async Task ResumeAsync(DataChannelRequest request)
        {
            try
            {
                await _c._channels!.ResumeAsync(request, _closedToken);
            }
            catch (OperationCanceledException) when (_closedToken.IsCancellationRequested)
            {
            }
            catch (Exception e)
            {
                _c._log.Failure(null, $"A resume of the data channel {request.Channel} failed ({Describe(e)}).");
            }
        }

        private async Task ServeAsync(DataChannelRequest request)
        {
            try
            {
                await _c._channels!.ServeAsync(request, () => Opened(request.Channel), _closedToken);
            }
            catch (OperationCanceledException) when (_closedToken.IsCancellationRequested)
            {
            }
            catch (Exception e)
            {
                _c._log.Failure(null, $"The data channel {request.Channel} failed ({Describe(e)}).");
            }
            lock (_gate)
            {
                if (_opening == request.Channel) _opening = null;
                if (_channel == request.Channel) _channel = null;
            }
            Schedule.Changed();
        }

        private void Opened(string channel)
        {
            lock (_gate)
            {
                if (_opening != channel) return;
                _opening = null;
                _channel = channel;
            }
            Schedule.Changed();
        }

        // Heartbeat's send: never throws (it runs on a timer). While the last heartbeat is still being sent (a peer that
        // stops reading), this one is skipped: sends do not pile up, and the silence timeout ends a dead leg.
        private void SendHeartbeat()
        {
            string? channel;
            lock (_gate)
            {
                if (_ending || _state != LegState.Welcomed || _heartbeatInFlight) return;
                channel = _channel ?? _c._channels?.HeldChannel;
            }
            string text;
            try
            {
                var status = _c._status.Read();
                var busy = status.Busy || _c._channels?.Busy == true;
                text = ControlMessages.HeartbeatMessage(_c._options.Version, status.Mode, status.Session, busy, channel, status.PolicyHash, _c._features);
            }
            catch (ControlProtocolException e)
            {
                _c._log.Failure(null, $"No heartbeat was sent: the machine's {e.Field} is not valid in {ControlProtocol.Name}.");
                return;
            }
            catch (Exception e)
            {
                _c._log.Failure(null, $"No heartbeat was sent: the machine's state could not be read ({Describe(e)}).");
                return;
            }
            lock (_gate)
            {
                if (_heartbeatInFlight) return;
                _heartbeatInFlight = true;
            }
            _ = HeartbeatAsync(text);
        }

        private async Task HeartbeatAsync(string text)
        {
            try
            {
                await SendAsync(text);
            }
            finally
            {
                lock (_gate) _heartbeatInFlight = false;
            }
        }

        // Never throws. A send that fails (not one a stop or the leg's end cancelled) means the connection broke: the leg
        // ends without a close frame (nothing more can go out on it) and is dialled again.
        private async Task SendAsync(string text)
        {
            try
            {
                await _socket.SendTextAsync(text, _closedToken);
            }
            catch (OperationCanceledException) when (_closedToken.IsCancellationRequested)
            {
            }
            catch (Exception e)
            {
                EndLeg($"sending to RPA Control failed ({Describe(e)})", closeCode: null);
            }
        }

        private async Task<LegEnd> RefuseAsync(string code, string what)
        {
            var (closeCode, reason) = ControlMessages.CloseFor(code);
            await CloseAsync(closeCode, reason);
            return new LegEnd(ControlReconnect.Retry, $"RPA Control sent {what} (closed with {code})");
        }

        private async Task CloseAsync(int code, string reason)
        {
            lock (_gate)
            {
                if (_ending) return;
                _ending = true;
            }
            try
            {
                await _socket.CloseAsync(code, reason);
            }
            catch (Exception)
            {
                // The connection ends either way.
            }
        }

        // Ends the leg from outside the receive (silence, the welcome deadline, a send that failed): closes with closeCode
        // (MachineCloses; none after a failed send) and cancels the receive, which returns a retry with reason.
        // unlessWelcomed: not when the leg is welcomed by now.
        private void EndLeg(string reason, int? closeCode, bool unlessWelcomed = false)
        {
            lock (_gate)
            {
                if (_ending || (unlessWelcomed && _state == LegState.Welcomed)) return;
                _ending = true;
                _endReason = reason;
            }
            if (closeCode is { } code) _ = CloseQuietlyAsync(code);
            _closed.Cancel();
        }

        private async Task CloseQuietlyAsync(int code)
        {
            try
            {
                await _socket.CloseAsync(code, "");
            }
            catch (Exception)
            {
            }
        }

        public async ValueTask DisposeAsync()
        {
            lock (_gate) _ending = true;
            Schedule.Dispose();
            _silence.Dispose();
            _welcomeDeadline.Dispose();
            _closed.Cancel();
            try
            {
                await _socket.DisposeAsync();
            }
            catch (Exception)
            {
            }
        }
    }
}
