using System.Text.Json.Nodes;
using System.Threading.Channels;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>How long a test waits for something the code under test does next. It only bounds a wait that should end
/// at once; nothing waits for time to pass.</summary>
public static class Patience
{
    public static readonly TimeSpan Limit = TimeSpan.FromSeconds(10);

    public static async Task<T> Next<T>(ChannelReader<T> reader) => await reader.ReadAsync().AsTask().WaitAsync(Limit);
}

/// <summary>A WebSocket to RPA Control in memory: the test pushes what the service sends (or what a receive throws) and
/// reads what the machine sent. It enforces no frame rule itself: a test that wants the real socket's result for a rule
/// (ControlFrameException) pushes it with Fail.</summary>
public sealed class FakeControlSocket : IControlSocket
{
    private readonly Channel<object> _inbound = Channel.CreateUnbounded<object>();
    private readonly Channel<string> _sent = Channel.CreateUnbounded<string>();
    private readonly List<string> _allSent = [];
    private readonly List<int> _limits = [];
    private readonly List<(int Count, TaskCompletionSource Done)> _receiveWaiters = [];
    private readonly TaskCompletionSource<(int Code, string Reason)> _closed = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public IReadOnlyList<string> Sent { get { lock (_allSent) return _allSent.ToArray(); } }

    /// <summary>The limit of each receive, in order.</summary>
    public IReadOnlyList<int> Limits { get { lock (_limits) return _limits.ToArray(); } }

    /// <summary>The first close the machine sent, if any.</summary>
    public (int Code, string Reason)? Close => _closed.Task.IsCompleted ? _closed.Task.Result : null;

    public bool Disposed { get; private set; }

    public void Push(ControlReceive received) => _inbound.Writer.TryWrite(received);

    public void Push(string text) => Push(ControlReceive.OfText(text));

    public void Push(JsonNode message) => Push(message.ToJsonString());

    /// <summary>The next receive throws this.</summary>
    public void Fail(Exception e) => _inbound.Writer.TryWrite(e);

    public async Task<ControlReceive> ReceiveAsync(int maxMessageBytes, CancellationToken ct)
    {
        lock (_limits)
        {
            _limits.Add(maxMessageBytes);
            foreach (var (count, done) in _receiveWaiters)
                if (_limits.Count >= count) done.TrySetResult();
        }
        var item = await _inbound.Reader.ReadAsync(ct);
        if (item is Exception e) throw e;
        return (ControlReceive)item;
    }

    /// <summary>A send from now on is recorded and then never completes, until its token is cancelled (a peer that
    /// stopped reading).</summary>
    public bool BlockSends { get; set; }

    /// <summary>A send from now on is recorded and then fails with this (a connection that broke).</summary>
    public Exception? FailSends { get; set; }

    /// <summary>Waits until the machine has asked for its count-th receive: everything before it was acted on.</summary>
    public Task Receiving(int count)
    {
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_limits)
        {
            if (_limits.Count >= count) return Task.CompletedTask;
            _receiveWaiters.Add((count, done));
        }
        return done.Task.WaitAsync(Patience.Limit);
    }

    public Task SendTextAsync(string text, CancellationToken ct)
    {
        lock (_allSent) _allSent.Add(text);
        _sent.Writer.TryWrite(text);
        if (FailSends is { } failure) return Task.FromException(failure);
        return BlockSends ? Task.Delay(Timeout.Infinite, ct) : Task.CompletedTask;
    }

    public Task CloseAsync(int code, string reason)
    {
        _closed.TrySetResult((code, reason));
        return Task.CompletedTask;
    }

    public ValueTask DisposeAsync()
    {
        Disposed = true;
        _inbound.Writer.TryComplete();
        return ValueTask.CompletedTask;
    }

    /// <summary>The next message the machine sent, as JSON.</summary>
    public async Task<JsonObject> NextSent() => JsonNode.Parse(await Patience.Next(_sent.Reader))!.AsObject();

    public Task<(int Code, string Reason)> Closed() => _closed.Task.WaitAsync(Patience.Limit);
}

/// <summary>Answers each connect as the test says: with a socket, a refusal or an exception. A connect waits until the
/// test answers it.</summary>
public sealed class FakeControlSockets : IControlSocketFactory
{
    private readonly Channel<object> _answers = Channel.CreateUnbounded<object>();
    private readonly Channel<(Uri Url, IReadOnlyDictionary<string, string> Headers)> _attempts = Channel.CreateUnbounded<(Uri, IReadOnlyDictionary<string, string>)>();

    public int Attempts { get; private set; }

    public async Task<IControlSocket> ConnectAsync(Uri url, IReadOnlyDictionary<string, string> headers, CancellationToken ct)
    {
        Attempts++;
        _attempts.Writer.TryWrite((url, headers));
        var answer = await _answers.Reader.ReadAsync(ct);
        return answer is Exception e ? throw e : (IControlSocket)answer;
    }

    /// <summary>The next connect gets a new socket, which is returned.</summary>
    public FakeControlSocket Accept()
    {
        var socket = new FakeControlSocket();
        _answers.Writer.TryWrite(socket);
        return socket;
    }

    public void Refuse(int status, string? code = null, long? retryAfterSeconds = null) =>
        _answers.Writer.TryWrite(new ControlRefusedException(status, code, retryAfterSeconds));

    public void Fail(Exception e) => _answers.Writer.TryWrite(e);

    /// <summary>Waits for the next connect.</summary>
    public Task<(Uri Url, IReadOnlyDictionary<string, string> Headers)> NextAttempt() => Patience.Next(_attempts.Reader);
}

public sealed class FakeMachineStatus : IMachineStatus
{
    public MachineStatus Current { get; set; } = new(HeartbeatModes.Unattended, HeartbeatSessions.Active, false, new string('5', 64));

    public MachineStatus Read() => Current;
}

/// <summary>Data channels that open at once and stay open until the test ends them or the machine leg closes.</summary>
public sealed class FakeDataChannels : IDataChannels
{
    private readonly Channel<(DataChannelRequest Request, CancellationToken Leg)> _requests = Channel.CreateUnbounded<(DataChannelRequest, CancellationToken)>();
    private readonly Dictionary<string, TaskCompletionSource> _open = [];

    /// <summary>When false, a channel is never reported open.</summary>
    public bool Opens { get; set; } = true;

    /// <summary>When set, a channel is recorded and then fails with this before it opens.</summary>
    public Exception? Fails { get; set; }

    /// <summary>What the connector reads as the data channels' Busy; RaiseBusyChanged tells it that it changed.</summary>
    public bool Busy { get; set; }

    public event Action? BusyChanged;

    public void RaiseBusyChanged() => BusyChanged?.Invoke();

    public async Task ServeAsync(DataChannelRequest request, Action opened, CancellationToken ct)
    {
        if (Fails is { } failure)
        {
            _requests.Writer.TryWrite((request, ct));
            throw failure;
        }
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (_open) _open[request.Channel] = done;
        if (Opens) opened();
        _requests.Writer.TryWrite((request, ct));
        await done.Task.WaitAsync(ct);
    }

    /// <summary>Waits for the next channel the connector opened, and the token that closes it with the machine leg.</summary>
    public Task<(DataChannelRequest Request, CancellationToken Leg)> Next() => Patience.Next(_requests.Reader);

    public bool TryNext(out DataChannelRequest? request)
    {
        var got = _requests.Reader.TryRead(out var next);
        request = got ? next.Request : null;
        return got;
    }

    /// <summary>The channel closes (the worker or RPA Control ended it).</summary>
    public void End(string channel)
    {
        lock (_open) _open[channel].TrySetResult();
    }
}
