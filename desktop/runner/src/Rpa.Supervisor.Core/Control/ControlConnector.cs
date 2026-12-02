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
/// <param name="Features">Feature tokens the machine announces in its heartbeats; version 1 defines none.</param>
public sealed record ControlConnectorOptions(Uri Service, string MachineId, Func<string, string> Sign, string Version, IReadOnlyList<string>? Features = null)
{
    private bool PrintMembers(StringBuilder builder)
    {
        builder.Append("Service = ").Append(Service).Append(", MachineId = ").Append(MachineId).Append(", Version = ").Append(Version);
        return true;
    }
}

/// <summary>A data channel RPA Control asked for with open: where to connect, and the Authorization header that proves
/// the machine (its signature of the open's nonce, for this channel only). ToString leaves the Authorization out.</summary>
public sealed record DataChannelRequest(Uri Url, string Channel, string Authorization)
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
    /// closes with it.</summary>
    Task ServeAsync(DataChannelRequest request, Action opened, CancellationToken ct);
}

/// <summary>The connector waits Delay before attempt Attempt (counting from 0): Action is retry or pending
/// (ControlReconnect), Reason says why the last connection ended, without anything the service or a proxy wrote.</summary>
public sealed record ConnectorRetry(string Action, TimeSpan Delay, int Attempt, string Reason);

/// <summary>
/// The machine leg of rpa-control/1 (docs/reference/rpa-control-protocol.md, Machine leg): the RPA Supervisor dials out to
/// RPA Control and keeps one connection, as images/control/protocol/fake-machine.mjs does. On a connection it answers
/// the one challenge with exactly one auth (the machine id and its signature over the audience, the machine id and the
/// nonce), counts a welcome only after that auth and only for its own machine id, then sends heartbeats (HeartbeatSchedule).
/// A second challenge, a challenge after welcome, a welcome for another machine id or a message that does not parse
/// closes the connection with invalid_message; a message of a type it does not know, a resume, and a second welcome
/// are ignored. It acts on open only when welcomed and holding no channel and none being opened, once per channel id
/// and at most 10 a minute. revoked, or a close that says revoked or released, counts only after its auth on that
/// connection. Messages up to MaxPreAuthMessageBytes are taken before welcome and MaxControlMessageBytes after.
/// A connection on which nothing arrived (a ping, a pong or a message) for SilenceTimeoutMs is closed with 1001.
/// After every end it decides by ControlReconnect what RPA Control sent and waits as Backoff says; it stops only when
/// RPA Control said the machine is revoked or released. Every data channel closes with the machine leg.
/// Its log lines name codes, statuses and close codes, never a body, a close reason that is not an error code, an
/// exception's message, a signature or a nonce.
/// </summary>
public sealed class ControlConnector
{
    private static readonly IReadOnlyDictionary<string, string> NoHeaders = new Dictionary<string, string>();
    private static readonly TimeSpan Silence = TimeSpan.FromMilliseconds(ControlProtocol.SilenceTimeoutMs);
    private static readonly TimeSpan OneMinute = TimeSpan.FromMinutes(1);

    /// <summary>Data channels the connector tries in any minute.</summary>
    internal const int MaxChannelsPerMinute = 10;

    /// <summary>The channel ids it remembers having tried (an open for one of them is ignored).</summary>
    internal const int RememberedChannels = 1024;

    private readonly ControlConnectorOptions _options;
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

    /// <param name="channels">Serves data channels; without it every open is ignored.</param>
    /// <param name="random">A number from 0 up to (not including) 1, for the backoff's jitter.</param>
    public ControlConnector(ControlConnectorOptions options, IControlSocketFactory sockets, IMachineStatus status, IDataChannels? channels,
        ISupervisorLog log, TimeProvider time, Func<double> random)
    {
        _audience = ControlSignatures.AudienceOf(options.Service);
        if (!ControlFormats.Matches("machineId", options.MachineId)) throw ControlMessages.Invalid("machineId");
        if (!ControlFormats.Matches("version", options.Version)) throw ControlMessages.Invalid("version");
        if (options.Features is { } features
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
    }

    /// <summary>Raised before each wait for the next attempt, once the wait has begun.</summary>
    public event Action<ConnectorRetry>? Reconnecting;

    /// <summary>The machine's state (IMachineStatus) changed: a heartbeat goes soon.</summary>
    public void StatusChanged()
    {
        Leg? leg;
        lock (_gate) leg = _leg;
        leg?.Schedule.Changed();
    }

    /// <summary>Keeps the machine leg up. Returns the code (machine_revoked or machine_released) when RPA Control says
    /// the machine is revoked or released; throws OperationCanceledException when ct is cancelled, after closing the
    /// leg with 1001.</summary>
    public async Task<string> RunAsync(CancellationToken ct)
    {
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var end = await LegAsync(ct);
            _backoff.LegEnded();
            if (end.Action == ControlReconnect.Stop)
            {
                var code = end.StopCode ?? ControlErrors.MachineRevoked;
                _log.Failure(null, code == ControlErrors.MachineReleased
                    ? $"RPA Control at {_audience} says an administrator released this machine's name ({end.Reason}). The RPA Supervisor stops connecting; enroll the machine again to use it."
                    : $"RPA Control at {_audience} says this machine is revoked ({end.Reason}). The RPA Supervisor stops connecting.");
                return code;
            }
            var delay = _backoff.Next(end.Action, end.RetryAfterSeconds);
            var wait = Task.Delay(delay, _time, ct);
            var next = $"{delay.TotalMilliseconds:0} ms";
            _log.Failure(null, end.Action == ControlReconnect.Pending
                ? $"RPA Control at {_audience} did not take this machine: {end.Reason}. It tries again in {next}."
                : $"The connection to RPA Control at {_audience} ended: {end.Reason}. It connects again in {next}.");
            Reconnecting?.Invoke(new ConnectorRetry(end.Action, delay, _backoff.Attempt - 1, end.Reason));
            await wait;
        }
    }

    private async Task<LegEnd> LegAsync(CancellationToken ct)
    {
        IControlSocket socket;
        using (var limit = new CancellationTokenSource(Silence, _time))
        using (var connecting = CancellationTokenSource.CreateLinkedTokenSource(ct, limit.Token))
        {
            try
            {
                socket = await _sockets.ConnectAsync(_machineUrl, NoHeaders, connecting.Token);
            }
            catch (ControlRefusedException r)
            {
                // Refused before any auth: only RPA Control's own error body can say revoked or released.
                var action = ControlReconnect.Action("machine", r.Code, status: r.Status);
                var reason = r.Code is null ? $"HTTP {r.Status} without an RPA Control error (a proxy's answer?)" : $"HTTP {r.Status} {r.Code}";
                return new LegEnd(action, reason, StopCode(action, r.Code, null), r.RetryAfterSeconds);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (OperationCanceledException)
            {
                return new LegEnd(ControlReconnect.Retry, $"connecting took longer than {Silence.TotalSeconds:0} s");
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

    /// <summary>Whether an open for this channel id may be acted on: an id not tried before, and fewer than
    /// MaxChannelsPerMinute tried in the last minute. Counts it when it may.</summary>
    private bool MayTry(string channel)
    {
        lock (_gate)
        {
            var now = _time.GetTimestamp();
            while (_triedAt.Count > 0 && _time.GetElapsedTime(_triedAt.Peek(), now) >= OneMinute) _triedAt.Dequeue();
            if (_tried.Contains(channel) || _triedAt.Count >= MaxChannelsPerMinute) return false;
            _triedAt.Enqueue(now);
            _tried.Add(channel);
            _triedInOrder.Enqueue(channel);
            if (_triedInOrder.Count > RememberedChannels) _tried.Remove(_triedInOrder.Dequeue());
            return true;
        }
    }

    private static string? StopCode(string action, string? code, int? closeCode) =>
        action != ControlReconnect.Stop ? null
        : code is ControlErrors.MachineRevoked or ControlErrors.MachineReleased ? code
        : closeCode == ControlMessages.CloseFor(ControlErrors.MachineReleased).Code ? ControlErrors.MachineReleased
        : ControlErrors.MachineRevoked;

    /// <summary>An exception as a log may show it: its type and the kind of error, never its message (which can hold
    /// what a peer or a proxy wrote).</summary>
    internal static string Describe(Exception e) => e switch
    {
        HttpRequestException { HttpRequestError: var error } when error != HttpRequestError.Unknown => $"{e.GetType().Name}: {error}",
        SocketException s => $"{e.GetType().Name}: {s.SocketErrorCode}",
        _ when e.InnerException is { } inner => $"{e.GetType().Name}: {inner.GetType().Name}",
        _ => e.GetType().Name,
    };

    /// <param name="StopCode">For stop: machine_revoked or machine_released.</param>
    private sealed record LegEnd(string Action, string Reason, string? StopCode = null, long? RetryAfterSeconds = null);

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
        // Cancelled when the leg ends (data channels close with it) or falls silent (the receive stops).
        private readonly CancellationTokenSource _closed = new();
        private readonly CancellationToken _closedToken;
        private readonly ITimer _silence;
        private readonly object _gate = new();
        private LegState _state = LegState.Connecting;
        private bool _silent;
        // A close was sent or the leg is ending: nothing more goes out.
        private bool _ending;
        // The channel the machine holds, and the one being opened.
        private string? _channel;
        private string? _opening;

        public Leg(ControlConnector connector, IControlSocket socket)
        {
            _c = connector;
            _socket = socket;
            _closedToken = _closed.Token;
            Schedule = new HeartbeatSchedule(connector._time, SendHeartbeat);
            _silence = connector._time.CreateTimer(_ => FellSilent(), null, Silence, Timeout.InfiniteTimeSpan);
        }

        public HeartbeatSchedule Schedule { get; }

        private bool Welcomed
        {
            get { lock (_gate) return _state == LegState.Welcomed; }
        }

        public async Task<LegEnd> RunAsync(CancellationToken ct)
        {
            using var receiving = CancellationTokenSource.CreateLinkedTokenSource(ct, _closedToken);
            while (true)
            {
                ControlReceive received;
                try
                {
                    var limit = Welcomed ? ControlProtocol.MaxControlMessageBytes : ControlProtocol.MaxPreAuthMessageBytes;
                    received = await _socket.ReceiveAsync(limit, receiving.Token);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    await CloseAsync(1001, "");
                    throw;
                }
                catch (OperationCanceledException) when (_silent)
                {
                    return new LegEnd(ControlReconnect.Retry, $"nothing came from RPA Control for {Silence.TotalSeconds:0} s");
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
            return new LegEnd(action, $"RPA Control closed the connection with {close.CloseCode}{(code is null ? "" : $" {code}")}",
                StopCode(action, code, close.CloseCode));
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
                        await CloseAsync(1011, "");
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
                    _c._backoff.Welcomed();
                    _c._log.Info($"The RPA Supervisor is connected to RPA Control at {_c._audience} as {welcome.Name} in pool {welcome.Pool}.");
                    Schedule.Start();
                    return null;

                case OpenChannel open:
                    Open(open);
                    return null;

                case Revoked:
                    lock (_gate)
                    {
                        // Before the auth anyone on the path could say so.
                        if (_state == LegState.Connecting) return null;
                    }
                    await CloseAsync(1000, "");
                    return new LegEnd(ControlReconnect.Stop, "it sent revoked", ControlErrors.MachineRevoked);

                default:
                    // resume: not in version 1.
                    return null;
            }
        }

        private void Open(OpenChannel open)
        {
            lock (_gate)
            {
                if (_c._channels is null || _ending || _state != LegState.Welcomed || _channel is not null || _opening is not null) return;
                if (!_c.MayTry(open.Channel)) return;
                _opening = open.Channel;
            }
            DataChannelRequest request;
            try
            {
                var options = _c._options;
                var signature = options.Sign(ControlSignatures.DataText(_c._audience, options.MachineId, open.Channel, open.Nonce));
                request = new DataChannelRequest(new Uri(options.Service, ControlMessages.DataPathOf(open.Channel)), open.Channel,
                    ControlMessages.DataAuthorization(options.MachineId, signature));
            }
            catch (Exception e)
            {
                _c._log.Failure(null, $"The data channel {open.Channel} was not opened: the machine key did not sign ({Describe(e)}).");
                lock (_gate) _opening = null;
                return;
            }
            _ = ServeAsync(request);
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

        // Heartbeat's send: never throws (it runs on a timer).
        private void SendHeartbeat()
        {
            string? channel;
            lock (_gate)
            {
                if (_ending || _state != LegState.Welcomed) return;
                channel = _channel;
            }
            string text;
            try
            {
                var status = _c._status.Read();
                text = ControlMessages.HeartbeatMessage(_c._options.Version, status.Mode, status.Session, status.Busy, channel, status.PolicyHash, _c._options.Features);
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
            _ = SendAsync(text);
        }

        // A send that fails means the connection broke: the receive sees it.
        private async Task SendAsync(string text)
        {
            try
            {
                await _socket.SendTextAsync(text, _closedToken);
            }
            catch (Exception)
            {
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

        // Nothing arrived for SilenceTimeoutMs: close with 1001 and stop the receive.
        private void FellSilent()
        {
            lock (_gate)
            {
                if (_ending) return;
                _ending = true;
                _silent = true;
            }
            _ = CloseSilentAsync();
            _closed.Cancel();
        }

        private async Task CloseSilentAsync()
        {
            try
            {
                await _socket.CloseAsync(1001, "");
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
