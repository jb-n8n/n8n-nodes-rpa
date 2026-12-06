using System.Buffers;
using System.Buffers.Binary;
using System.Net.WebSockets;
using System.Threading.Channels;

namespace Rpa.Supervisor.Core.Control;

/// <summary>The resumable data channel on the machine (docs/reference/rpa-control-protocol.md, Resumable data channel):
/// the connector announces it, serves a channel whose open agreed it, holds it through a drop and resumes it.</summary>
public sealed partial class DataChannels
{
    // The resumable channel the machine holds, from its open until it ends (connected or dropped); one at a time.
    private ResumableChannel? _held;

    /// <summary>The machine supports the resumable data channel: its heartbeats say so.</summary>
    public IReadOnlyList<string> Features { get; } = [ResumableFrames.Feature];

    public string? HeldChannel
    {
        get
        {
            lock (_gate) return _held is { Held: true } held ? held.Id : null;
        }
    }

    // A channel whose open agreed the resumable channel: the bot user signed in and the runner reached as for any channel,
    // and the channel served by a ResumableChannel until it ends, which a drop of its connection does not do.
    private async Task ServeResumableAsync(DataChannelRequest request, string secret, Action opened, RunWatch watch, CancellationToken ct)
    {
        if (await ConnectAsync(request, "open", ct) is not { } socket) return;
        var channel = new ResumableChannel(request.Channel, secret, watch, _log, _time);
        lock (_gate) _held = channel;
        try
        {
            opened();
            _log.Info($"The data channel {request.Channel} is open; it can resume after a drop.");
            channel.Start(socket, ct);
            (WebSocket? Runner, string? Why) reached;
            try
            {
                reached = await ReachRunnerAsync(() => { }, channel.Ending);
            }
            catch (OperationCanceledException) when (channel.Ending.IsCancellationRequested)
            {
                // The channel ended first; it said why.
                reached = (null, null);
            }
            catch (Exception e)
            {
                reached = (null, $"Reaching the runner failed ({ControlConnector.Describe(e)}).");
            }
            if (reached.Why is { } why) _log.Failure(null, $"The data channel {request.Channel} ended before the runner was reached. {why}");
            channel.RunnerReached(reached.Runner);
            await channel.Completion;
        }
        finally
        {
            lock (_gate)
            {
                if (_held == channel) _held = null;
            }
        }
    }

    /// <summary>RPA Control asked to open the resumable channel the machine holds again (its resume message): opens it
    /// as after an open, within OpenLimit, and hands it to the channel, which checks the worker's resume frame. A channel
    /// the machine does not hold (any more) is not opened. Returns when that connection ends; ct is the machine leg's.</summary>
    public async Task ResumeAsync(DataChannelRequest request, CancellationToken ct)
    {
        ResumableChannel? channel;
        lock (_gate) channel = _held;
        if (channel is null || channel.Id != request.Channel || !channel.Held) return;
        _log.Info($"RPA Control asked to resume the data channel {request.Channel}.");
        if (await ConnectAsync(request, "resume", ct, channel.Ending) is not { } socket) return;
        await channel.ResumeOnAsync(socket, ct);
    }

    // The data channel's WebSocket (OpenAsync: within OpenLimit, a 503 tried again), or null when it did not open
    // (logged), or when the channel it resumes ended meanwhile (stop; the channel logged its end).
    private async Task<WebSocket?> ConnectAsync(DataChannelRequest request, string after, CancellationToken ct, CancellationToken stop = default)
    {
        try
        {
            return await OpenAsync(request, ct, stop);
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            return null;
        }
        catch (Exception e) when (!ct.IsCancellationRequested)
        {
            _log.Failure(null, after == "open"
                ? $"The data channel {request.Channel} was not opened: {OpenProblem(e, after)}."
                : $"The data channel {request.Channel} was not opened again for a resume: {OpenProblem(e, after)}.");
            return null;
        }
    }
}

/// <summary>
/// One resumable data channel on the machine, from its open until it ends. Every message is one frame
/// (ResumableFrames); ResumableWindow numbers the runner's messages, keeps those the worker has not acknowledged (at
/// most MaxUnackedBytesPerChannel, the runner's answers and files alike: the connector serves one channel and has no
/// other budget), acknowledges what the worker sends (at once from AckAfterBytes or a duplicate, else within AckDelayMs)
/// and hands each seq to the runner once, in order.
/// A drop of its connection (a break, a close without end or refuse, the machine leg closing) does not end it: the
/// runner's connection and the session hold stay, the runner's answers are read and numbered as before, and the channel
/// waits for a resume while the runner holds the run (the window: the run's lease as RunWatch counts it, or
/// DefaultResumeWindowMs after the open before run.begin names one). When the window passes, or what it keeps goes over
/// the cap while it is down, it closes the runner's connection and ends.
/// A connection for a resume (ResumeOnAsync) that brings no first frame within FirstFrameLimit is closed, and one whose
/// first frame is larger than a resume frame is refused, before more of it is read. A resume is checked in the protocol's order: the secret in constant time (resume_refused), that it
/// can still resume (resume_lost), lastReceived (invalid_message). A refused one changes nothing: the connection that
/// brought it is refused and closed, an earlier one goes on. An accepted one closes the earlier connection, answers
/// resumed, and sends again in order what the worker lacks. The channel ends with end when the runner closed and the
/// worker acknowledged all, on the worker's end or refuse, or with refuse when the worker breaks the rules.
/// Its log lines name the channel and what happened; never the secret, which is dropped when the channel ends.
/// </summary>
internal sealed class ResumableChannel
{
    private static readonly TimeSpan CloseLimit = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan AckDelay = TimeSpan.FromMilliseconds(ResumableFrames.AckDelayMs);
    private static readonly TimeSpan DefaultWindow = TimeSpan.FromMilliseconds(ResumableFrames.DefaultResumeWindowMs);
    private const int MaxMessageBytes = ResumableFrames.MaxFrameBytes - ResumableFrames.DataHeaderBytes;
    private const int FirstReceiveBytes = 16 * 1024;
    /// <summary>The worker's resume must arrive this long after RPA Control opened the connection for it (the time a
    /// machine has to open a channel, OpenTimeoutMs).</summary>
    internal static readonly TimeSpan FirstFrameLimit = DataChannels.OpenLimit;

    private readonly object _gate = new();
    // Frames go out on a connection one at a time, in order.
    private readonly SemaphoreSlim _send = new(1, 1);
    private readonly RunWatch _watch;
    private readonly ISupervisorLog _log;
    private readonly TimeProvider _time;
    private readonly long _opened;
    private readonly ITimer _windowTimer;
    private readonly ITimer _ackTimer;
    // The worker's messages, in seq order, for the runner.
    private readonly Channel<Delivery> _toRunner = Channel.CreateUnbounded<Delivery>(new UnboundedChannelOptions { SingleReader = true });
    private readonly TaskCompletionSource<WebSocket?> _runner = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource _done = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly CancellationTokenSource _ending = new();
    // Null once the channel ended: nothing is kept, the secret is dropped.
    private ResumableWindow<byte[]>? _window;
    private string? _secret;
    // The connection frames go out on; null while the channel is down (or a resume is replacing it).
    private Connection? _current;
    private bool _runnerClosed;
    private bool _ackArmed;

    public ResumableChannel(string id, string secret, RunWatch watch, ISupervisorLog log, TimeProvider time)
    {
        Id = id;
        _window = new ResumableWindow<byte[]>(secret: secret);
        _secret = secret;
        _watch = watch;
        _log = log;
        _time = time;
        _opened = time.GetTimestamp();
        _windowTimer = time.CreateTimer(_ => WindowTimer(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        _ackTimer = time.CreateTimer(_ => _ = AckAsync(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        _ = DeliverAsync();
    }

    public string Id { get; }

    /// <summary>The machine holds the channel: it has not ended.</summary>
    public bool Held
    {
        get { lock (_gate) return _window is not null; }
    }

    /// <summary>Cancelled when the channel ends.</summary>
    public CancellationToken Ending => _ending.Token;

    /// <summary>Completes when the channel ended and its connections are closed.</summary>
    public Task Completion => _done.Task;

    /// <summary>The channel's first connection, opened for its open; leg is the machine leg's token.</summary>
    public void Start(WebSocket socket, CancellationToken leg)
    {
        var connection = new Connection(socket, leg);
        bool held;
        lock (_gate)
        {
            held = _window is not null;
            if (held) _current = connection;
        }
        if (held) _ = ReadAsync(connection);
        else connection.Dispose();
    }

    /// <summary>The runner's connection, or null when it was not reached: the channel then ends.</summary>
    public void RunnerReached(WebSocket? runner)
    {
        if (runner is null)
        {
            Finish($"The data channel {Id} closed; no run began on it.", failure: false, ResumableFrames.EncodeEnd());
            return;
        }
        if (!_runner.TrySetResult(runner))
        {
            // The channel ended meanwhile.
            _ = CloseRunnerAsync(runner);
            return;
        }
        _ = PumpAsync(runner);
    }

    // ---- the worker's side

    private async Task ReadAsync(Connection connection)
    {
        while (true)
        {
            ReadOnlyMemory<byte>? message;
            try
            {
                message = await ReceiveFrameAsync(connection);
            }
            catch (ResumableChannelException e)
            {
                Refuse(connection, e.Code, e.Field);
                return;
            }
            catch (Exception)
            {
                Lost(connection, connection.LegClosed ? "the machine leg closed" : "its connection broke");
                return;
            }
            if (message is not { } frame)
            {
                Lost(connection, "it was closed without end");
                return;
            }
            if (!await OnFrameAsync(connection, frame)) return;
        }
    }

    // Acts on one frame of a connection that carries the channel; false when the connection is no longer read.
    private async Task<bool> OnFrameAsync(Connection connection, ReadOnlyMemory<byte> bytes)
    {
        try
        {
            var frame = ResumableFrames.Decode(bytes);
            switch (frame)
            {
                case DataFrame data:
                {
                    Delivery? delivery = null;
                    AckDue due;
                    lock (_gate)
                    {
                        if (_window is null || _current != connection) return false;
                        if (_window.Receive(data.Seq, data.Ack, bytes.Length) == ReceiveResult.Deliver)
                        {
                            delivery = new Delivery(data.Payload, data.Text);
                            _toRunner.Writer.TryWrite(delivery);
                        }
                        due = _window.AckDue();
                        if (due == AckDue.Soon && !_ackArmed)
                        {
                            _ackArmed = true;
                            _ackTimer.Change(AckDelay, Timeout.InfiniteTimeSpan);
                        }
                    }
                    if (due == AckDue.Now) await AckAsync();
                    Done();
                    // The next frame is read when the runner took this one.
                    if (delivery is not null) await delivery.Delivered.Task.WaitAsync(_ending.Token);
                    return true;
                }
                case AckFrame ack:
                    lock (_gate)
                    {
                        if (_window is null || _current != connection) return false;
                        _window.Ack(ack.Ack);
                    }
                    Done();
                    return true;
                case NoResumeFrame:
                    lock (_gate)
                    {
                        if (_window is null || _current != connection) return false;
                        _window.PeerGaveUp();
                    }
                    _log.Info($"The data channel {Id} can no longer resume: the worker gave up resume. It goes on without it.");
                    return true;
                case EndFrame:
                    Finish($"The data channel {Id} closed; its run ended.", failure: false, when: connection);
                    return false;
                case RefuseFrame refuse:
                    Finish($"The data channel {Id} ended: the worker refused it ({refuse.Code}). The RPA Supervisor closed the runner's connection.",
                        failure: true, when: connection);
                    return false;
                default:
                    // resume and resumed belong to the start of a resumed connection.
                    Refuse(connection, ControlErrors.InvalidMessage, "kind");
                    return false;
            }
        }
        catch (ResumableChannelException e)
        {
            Refuse(connection, e.Code, e.Field);
            return false;
        }
        catch (OperationCanceledException) when (_ending.IsCancellationRequested)
        {
            return false;
        }
    }

    // The worker broke the rules on the connection that carries the channel: refuse, and the channel ends.
    private void Refuse(Connection connection, string code, string field)
    {
        bool current;
        lock (_gate) current = _current == connection;
        if (!current)
        {
            connection.Dispose();
            return;
        }
        Finish($"The data channel {Id} ended: the worker sent a frame that is not valid ({code}, {field}). The RPA Supervisor refused it and closed the runner's connection.",
            failure: true, ResumableFrames.EncodeRefuse(code), CloseCodeOf(code), connection);
    }

    // Hands the worker's messages to the runner, one at a time, in order, once the runner is reached. After the runner
    // is gone (its pump says so), what comes is taken and dropped, so the worker's acks are still read.
    private async Task DeliverAsync()
    {
        var gone = false;
        try
        {
            await foreach (var delivery in _toRunner.Reader.ReadAllAsync(_ending.Token))
            {
                try
                {
                    if (gone || await _runner.Task is not { } runner)
                    {
                        gone = true;
                        continue;
                    }
                    var type = delivery.Text ? WebSocketMessageType.Text : WebSocketMessageType.Binary;
                    _watch.ToRunner(delivery.Message.Span, type, endOfMessage: true);
                    // Not cancelled by the end (a cancelled send aborts the socket, and the runner would get no close):
                    // closing the runner's connection ends it.
                    await runner.SendAsync(delivery.Message, type, endOfMessage: true, CancellationToken.None);
                }
                catch (Exception) when (!_ending.IsCancellationRequested)
                {
                    gone = true;
                }
                finally
                {
                    delivery.Delivered.TrySetResult();
                }
            }
        }
        catch (Exception)
        {
            // The channel ended.
        }
        while (_toRunner.Reader.TryRead(out var left)) left.Delivered.TrySetResult();
    }

    private async Task AckAsync()
    {
        try
        {
            await _send.WaitAsync(_ending.Token);
        }
        catch (OperationCanceledException)
        {
            return;
        }
        try
        {
            Connection? connection;
            long ack;
            lock (_gate)
            {
                _ackArmed = false;
                if (_window is null || _current is null || _window.AckDue() == AckDue.None) return;
                connection = _current;
                ack = _window.TakeAck();
            }
            await SendOnAsync(connection, ResumableFrames.EncodeAck(ack));
        }
        finally
        {
            _send.Release();
        }
    }

    // ---- the runner's side

    // Reads the runner's messages and sends each as a data frame, also while the channel is down (then it is kept).
    private async Task PumpAsync(WebSocket runner)
    {
        var parts = new List<(byte[] Buffer, int Count)>();
        long length = 0;
        try
        {
            while (true)
            {
                var buffer = ArrayPool<byte>.Shared.Rent(RunnerBridge.ChunkBytes);
                ValueWebSocketReceiveResult received;
                try
                {
                    // Not cancelled by the end, as the sends to the runner: the end closes the runner's connection.
                    received = await runner.ReceiveAsync(buffer.AsMemory(0, RunnerBridge.ChunkBytes), CancellationToken.None);
                }
                catch
                {
                    ArrayPool<byte>.Shared.Return(buffer);
                    throw;
                }
                if (received.MessageType == WebSocketMessageType.Close)
                {
                    ArrayPool<byte>.Shared.Return(buffer);
                    break;
                }
                _watch.FromRunner(buffer.AsSpan(0, received.Count), received.MessageType, received.EndOfMessage);
                parts.Add((buffer, received.Count));
                length += received.Count;
                if (length > MaxMessageBytes)
                {
                    Finish($"The data channel {Id} ended: the runner sent a message larger than a data channel takes ({ResumableFrames.MaxFrameBytes / (1024 * 1024)} MiB). The RPA Supervisor closed the runner's connection.",
                        failure: true, ResumableFrames.EncodeRefuse(ControlErrors.TooLarge), CloseCodeOf(ControlErrors.TooLarge));
                    return;
                }
                if (!received.EndOfMessage) continue;
                var frame = new byte[ResumableFrames.DataHeaderBytes + length];
                var at = ResumableFrames.DataHeaderBytes;
                foreach (var (part, count) in parts)
                {
                    part.AsSpan(0, count).CopyTo(frame.AsSpan(at));
                    at += count;
                    ArrayPool<byte>.Shared.Return(part);
                }
                parts.Clear();
                length = 0;
                if (!await SendDataAsync(frame, received.MessageType == WebSocketMessageType.Text)) return;
            }
        }
        catch (Exception) when (_ending.IsCancellationRequested)
        {
            return;
        }
        catch (Exception)
        {
            // The runner's connection broke: as a close.
        }
        finally
        {
            foreach (var (part, _) in parts) ArrayPool<byte>.Shared.Return(part);
        }
        lock (_gate) _runnerClosed = true;
        Done();
    }

    // Numbers a frame of the runner's message (its header is written here), keeps it for resume and sends it when
    // connected. False when the channel ended.
    private async Task<bool> SendDataAsync(byte[] frame, bool text)
    {
        await _send.WaitAsync(_ending.Token);
        try
        {
            Connection? connection;
            SendResult sent;
            bool lost;
            lock (_gate)
            {
                // Ended: a refusal of the worker's frame is ending the channel.
                if (_window is null || _window.State.Phase == ResumePhase.Ended) return false;
                sent = _window.Send(frame.Length, frame);
                frame[0] = ResumableFrames.DataKind;
                frame[1] = text ? ResumableFrames.TextFlag : (byte)0;
                BinaryPrimitives.WriteUInt32BigEndian(frame.AsSpan(2), (uint)sent.Seq);
                BinaryPrimitives.WriteUInt32BigEndian(frame.AsSpan(6), (uint)sent.Ack);
                lost = _window.State.Phase == ResumePhase.Ended;
                connection = _current;
            }
            if (lost)
            {
                Finish($"The data channel {Id} ended: while it was down, the runner's answers the worker had not received went over the {ResumableFrames.MaxUnackedBytesPerChannel / (1024 * 1024)} MiB the RPA Supervisor keeps for a resume. It closed the runner's connection.",
                    failure: true);
                return false;
            }
            if (sent.NoResume)
                _log.Info($"The data channel {Id} can no longer resume: the runner's answers the worker has not acknowledged went over {ResumableFrames.MaxUnackedBytesPerChannel / (1024 * 1024)} MiB. It goes on without resume.");
            if (connection is null) return true;
            if (sent.NoResume && !await SendOnAsync(connection, ResumableFrames.EncodeNoResume())) return true;
            await SendOnAsync(connection, frame);
            return true;
        }
        catch (ResumableChannelException e)
        {
            // Only past the last seq a channel can count, which no run reaches.
            Finish($"The data channel {Id} ended: {e.Message}.", failure: true, ResumableFrames.EncodeRefuse(e.Code), CloseCodeOf(e.Code));
            return false;
        }
        finally
        {
            _send.Release();
        }
    }

    // The runner closed and the worker acknowledged every frame: the channel is done.
    private void Done()
    {
        Connection? connection;
        lock (_gate)
        {
            if (_window is null || !_runnerClosed || _current is null) return;
            var state = _window.State;
            if (state.PeerAcked < state.LastSent) return;
            connection = _current;
        }
        Finish($"The data channel {Id} closed; its run ended.", failure: false, ResumableFrames.EncodeEnd(), when: connection);
    }

    // ---- drops, the window and resumes

    // The connection that carried the channel is gone: hold the channel for a resume while the window lasts.
    private void Lost(Connection connection, string why)
    {
        var carried = false;
        var resumable = false;
        var left = TimeSpan.Zero;
        lock (_gate)
        {
            if (_window is not null && _current == connection)
            {
                carried = true;
                _current = null;
                (resumable, left) = DownLocked();
            }
        }
        connection.Dispose();
        if (!carried) return;
        if (!resumable)
        {
            Finish($"The data channel {Id} dropped ({why}) after it gave up resume, so it cannot resume. The RPA Supervisor closed the runner's connection.",
                failure: true, whenDown: true);
            return;
        }
        if (left <= TimeSpan.Zero)
        {
            Finish($"The data channel {Id} dropped ({why}) when the runner no longer held its run. The RPA Supervisor closed the runner's connection.",
                failure: true, whenDown: true);
            return;
        }
        _log.Info($"The data channel {Id} dropped ({why}). The RPA Supervisor keeps the runner's connection and the bot user's session and waits for the worker to resume it while the runner holds the run ({left.TotalSeconds:0} s unless the run goes on).");
    }

    // Under _gate, with no connection: the window counts the channel as down. Whether it can resume, and how long it
    // waits; the timer is set for that.
    private (bool Resumable, TimeSpan Left) DownLocked()
    {
        var phase = _window!.State.Phase;
        if (phase == ResumePhase.Ended || (phase == ResumePhase.Open && !_window.Drop())) return (false, TimeSpan.Zero);
        var left = WindowLeft();
        if (left > TimeSpan.Zero) _windowTimer.Change(left, Timeout.InfiniteTimeSpan);
        return (true, left);
    }

    // How long the runner may still hold the run, as the machine counts it.
    private TimeSpan WindowLeft() => _watch.LeaseNamed ? _watch.Remaining : DefaultWindow - _time.GetElapsedTime(_opened);

    private void WindowTimer()
    {
        lock (_gate)
        {
            if (_window is null || _current is not null) return;
            // The runner answered meanwhile: its lease counts from then.
            var left = WindowLeft();
            if (left > TimeSpan.Zero)
            {
                _windowTimer.Change(left, Timeout.InfiniteTimeSpan);
                return;
            }
        }
        Finish($"The data channel {Id} was not resumed while the runner held its run. The RPA Supervisor closed the runner's connection and ended the channel.",
            failure: true, whenDown: true);
    }

    /// <summary>A connection RPA Control opened for a resume of this channel: its first frame must be the worker's
    /// resume, within FirstFrameLimit of the connection and no larger than a resume frame. Returns when the connection
    /// ends.</summary>
    public async Task ResumeOnAsync(WebSocket socket, CancellationToken leg)
    {
        var connection = new Connection(socket, leg);
        ResumeFrame resume;
        using (var limit = new CancellationTokenSource(FirstFrameLimit, _time))
        using (var first = CancellationTokenSource.CreateLinkedTokenSource(connection.Token, limit.Token))
        {
            try
            {
                if (await ReceiveFirstFrameAsync(connection.Socket, first.Token) is not { } frame)
                {
                    connection.Dispose();
                    return;
                }
                resume = ResumableFrames.Decode(frame) as ResumeFrame ?? throw new ResumableChannelException(ControlErrors.InvalidMessage, "kind");
            }
            catch (ResumableChannelException e)
            {
                await RefuseResumeAsync(connection, e.Code);
                return;
            }
            catch (Exception) when (limit.IsCancellationRequested && !connection.LegClosed)
            {
                // Only this connection is closed; the channel and its earlier connection are as they were.
                _log.Failure(null, $"A connection for a resume of the data channel {Id} was closed: the worker's resume did not come within {FirstFrameLimit.TotalSeconds:0} s. The channel is as it was.");
                connection.Dispose();
                return;
            }
            catch (Exception)
            {
                connection.Dispose();
                return;
            }
        }

        // Checked before anything changes, so a refused resume leaves the channel and its connection as they were.
        string? refused;
        Connection? earlier = null;
        lock (_gate)
        {
            if (_window is null)
            {
                refused = null;
            }
            else
            {
                refused = Check(resume);
                if (refused is null)
                {
                    // The earlier connection is being replaced: its end is not a drop.
                    earlier = _current;
                    _current = null;
                }
            }
        }
        if (refused is not null)
        {
            await RefuseResumeAsync(connection, refused);
            return;
        }
        // Closed first, so a send stuck on it does not hold up the resume.
        earlier?.Dispose();

        try
        {
            await _send.WaitAsync(_ending.Token);
        }
        catch (OperationCanceledException)
        {
            // The channel ended.
            connection.Dispose();
            return;
        }
        ResumeResult result;
        try
        {
            var ended = false;
            var down = false;
            ResumeResult? accepted = null;
            Connection? replaced = null;
            lock (_gate)
            {
                if (_window is null)
                {
                    ended = true;
                }
                else
                {
                    try
                    {
                        accepted = _window.Resume(resume.LastReceived, resume.Secret);
                        // Another resume accepted since this one was checked carried the channel until now: it is
                        // replaced as well.
                        replaced = _current;
                        _current = connection;
                        _windowTimer.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
                    }
                    catch (ResumableChannelException e)
                    {
                        // What was checked changed meanwhile (the cap went over while the earlier connection closed).
                        refused = e.Code;
                        if (_current is null)
                        {
                            var (resumable, left) = DownLocked();
                            down = !resumable || left <= TimeSpan.Zero;
                        }
                    }
                }
            }
            replaced?.Dispose();
            if (ended)
            {
                connection.Dispose();
                return;
            }
            if (accepted is null)
            {
                await RefuseResumeAsync(connection, refused!);
                if (down) Finish($"The data channel {Id} cannot resume any more. The RPA Supervisor closed the runner's connection.", failure: true, whenDown: true);
                return;
            }
            result = accepted;
            if (!await SendOnAsync(connection, ResumableFrames.EncodeResumed(result.LastReceived))) return;
            foreach (var seq in result.Replay)
            {
                byte[]? frame;
                lock (_gate) frame = _window?.Kept(seq);
                if (frame is not null && !await SendOnAsync(connection, frame)) return;
            }
        }
        finally
        {
            _send.Release();
        }
        _log.Info($"The data channel {Id} resumed: the worker had received {resume.LastReceived} of the runner's messages, and {result.Replay.Count} were sent again.");
        Done();
        await ReadAsync(connection);
    }

    // The checks of a resume, in the protocol's order, without changing anything: the error code, or null.
    private string? Check(ResumeFrame resume)
    {
        if (!ResumableFrames.SecretMatches(_secret!, resume.Secret)) return ResumableFrames.ResumeRefused;
        var state = _window!.State;
        if (state.Phase == ResumePhase.Ended || !state.Resumable) return ResumableFrames.ResumeLost;
        if (resume.LastReceived > state.LastSent || resume.LastReceived < state.PeerAcked) return ControlErrors.InvalidMessage;
        return null;
    }

    // A resume refused: its connection gets refuse and is closed; the channel is as it was.
    private async Task RefuseResumeAsync(Connection connection, string code)
    {
        _log.Failure(null, $"A resume of the data channel {Id} was refused ({code}); the channel is as it was.");
        await CloseAsync(connection, ResumableFrames.EncodeRefuse(code), CloseCodeOf(code), locked: false);
    }

    // ---- the end

    // Ends the channel once: nothing is kept any more and the secret is dropped; the connection gets frame (end or refuse)
    // and is closed with closeCode, the runner's connection is closed with 1001. when: only while that connection carries
    // the channel; whenDown: only while no connection does.
    private void Finish(string why, bool failure, byte[]? frame = null, int closeCode = 1000, Connection? when = null, bool whenDown = false)
    {
        Connection? connection;
        lock (_gate)
        {
            if (_window is null || (when is not null && _current != when) || (whenDown && _current is not null)) return;
            _window.End();
            _window = null;
            _secret = null;
            connection = _current;
            _current = null;
        }
        _windowTimer.Dispose();
        _ackTimer.Dispose();
        _ending.Cancel();
        _toRunner.Writer.TryComplete();
        _runner.TrySetResult(null);
        if (failure) _log.Failure(null, why);
        else _log.Info(why);
        _ = EndAsync(connection, frame, closeCode);
    }

    private async Task EndAsync(Connection? connection, byte[]? frame, int closeCode)
    {
        try
        {
            if (connection is not null) await CloseAsync(connection, frame, closeCode, locked: true);
            if (await _runner.Task is { } runner) await CloseRunnerAsync(runner);
        }
        finally
        {
            _done.TrySetResult();
        }
    }

    private static async Task CloseRunnerAsync(WebSocket runner)
    {
        await RunnerBridge.CloseAsync(runner);
        runner.Dispose();
    }

    // Sends frame (after what is being sent on it, when locked), closes the connection with closeCode and lets it go.
    private async Task CloseAsync(Connection connection, byte[]? frame, int closeCode, bool locked)
    {
        using var limit = new CancellationTokenSource(CloseLimit);
        try
        {
            if (frame is not null)
            {
                if (!locked)
                {
                    await connection.Socket.SendAsync(frame, WebSocketMessageType.Binary, endOfMessage: true, limit.Token);
                }
                else if (await _send.WaitAsync(CloseLimit))
                {
                    try
                    {
                        await connection.Socket.SendAsync(frame, WebSocketMessageType.Binary, endOfMessage: true, limit.Token);
                    }
                    finally
                    {
                        _send.Release();
                    }
                }
            }
            await connection.Socket.CloseOutputAsync((WebSocketCloseStatus)closeCode, null, limit.Token);
        }
        catch (Exception e) when (e is OperationCanceledException or WebSocketException or IOException or ObjectDisposedException)
        {
            // Gone already.
        }
        connection.Dispose();
    }

    // ---- connections

    // Sends one frame on connection; a send that fails is a drop. False when it failed.
    private async Task<bool> SendOnAsync(Connection connection, byte[] frame)
    {
        try
        {
            await connection.Socket.SendAsync(frame, WebSocketMessageType.Binary, endOfMessage: true, connection.Token);
            return true;
        }
        catch (Exception)
        {
            Lost(connection, "sending on it failed");
            return false;
        }
    }

    // One whole binary message of the connection (a frame counts only when all of it arrived), or null at its close. A
    // text message is invalid_message; one larger than a frame may be, too_large.
    private static async Task<ReadOnlyMemory<byte>?> ReceiveFrameAsync(Connection connection)
    {
        var buffer = new byte[FirstReceiveBytes];
        var length = 0;
        while (true)
        {
            if (length == buffer.Length) Array.Resize(ref buffer, (int)Math.Min(buffer.Length * 2L, ResumableFrames.MaxFrameBytes + 1L));
            var received = await connection.Socket.ReceiveAsync(buffer.AsMemory(length), connection.Token);
            if (received.MessageType == WebSocketMessageType.Close) return null;
            if (received.MessageType == WebSocketMessageType.Text) throw new ResumableChannelException(ControlErrors.InvalidMessage, "$");
            length += received.Count;
            if (length > ResumableFrames.MaxFrameBytes) throw new ResumableChannelException(ControlErrors.TooLarge, "$");
            if (received.EndOfMessage) return buffer.AsMemory(0, length);
        }
    }

    // The first message of a connection for a resume, or null at its close: at most a resume frame's size is read, so a
    // larger message (or a text one) is invalid_message, as any first frame other than resume.
    private static async Task<ReadOnlyMemory<byte>?> ReceiveFirstFrameAsync(WebSocket socket, CancellationToken ct)
    {
        var buffer = new byte[ResumableFrames.ResumeBytes + 1];
        var length = 0;
        while (true)
        {
            var received = await socket.ReceiveAsync(buffer.AsMemory(length), ct);
            if (received.MessageType == WebSocketMessageType.Close) return null;
            if (received.MessageType == WebSocketMessageType.Text) throw new ResumableChannelException(ControlErrors.InvalidMessage, "$");
            length += received.Count;
            if (received.EndOfMessage) return buffer.AsMemory(0, length);
            if (length == buffer.Length) throw new ResumableChannelException(ControlErrors.InvalidMessage, "length");
        }
    }

    // invalid_message 4400, too_large 1009, anything else 1000.
    private static int CloseCodeOf(string code) =>
        ControlProtocol.Errors.TryGetValue(code, out var e) && e.Close is { } close ? close : 1000;

    private sealed record Delivery(ReadOnlyMemory<byte> Message, bool Text)
    {
        public TaskCompletionSource Delivered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    /// <summary>One connection of the channel: its socket, and a token that ends with it or with the machine leg that
    /// asked for it.</summary>
    private sealed class Connection : IDisposable
    {
        private readonly CancellationTokenSource _stop;
        private readonly CancellationToken _leg;
        private int _disposed;

        public Connection(WebSocket socket, CancellationToken leg)
        {
            Socket = socket;
            _leg = leg;
            _stop = CancellationTokenSource.CreateLinkedTokenSource(leg);
            Token = _stop.Token;
        }

        public WebSocket Socket { get; }
        public CancellationToken Token { get; }

        /// <summary>The machine leg that asked for it closed.</summary>
        public bool LegClosed => _leg.IsCancellationRequested;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 1) return;
            _stop.Cancel();
            _stop.Dispose();
            Socket.Abort();
            Socket.Dispose();
        }
    }
}
