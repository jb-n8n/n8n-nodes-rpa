using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Channels;
using Microsoft.Extensions.Time.Testing;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The data channels the machine serves (DataChannels, RunnerBridge, RunWatch): the order of the sign-in,
/// its time limit, the relay between RPA Control and the runner, how a run ends, what is logged when it does not start,
/// when the machine is busy, and how it drains. RPA Control's and the runner's WebSockets are real WebSockets over loopback TCP; the
/// session and the dialers are fakes that record what happened in order; time is a FakeTimeProvider.</summary>
public sealed class DataChannelTests : IAsyncLifetime
{
    private const string MachineId = "i8AdfsWD1_s4V5Rk6lEhRg";
    private const string Nonce = "aa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2";
    private const string OpenNonce = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
    private const string Channel1 = "8ab10da91324e43d5eb22c2e78e3b918";
    private static readonly Uri Service = new("https://rpa.example.com");

    private readonly List<string> _events = [];
    private readonly List<IDisposable> _owned = [];
    private bool _over;
    private readonly RecordingLog _log = new();
    private readonly FakeTimeProvider _time = new(DateTimeOffset.Parse("2026-12-02T09:00:00Z", CultureInfo.InvariantCulture));
    private static readonly TimeSpan Ready = TimeSpan.FromSeconds(90);

    public Task InitializeAsync() => Task.CompletedTask;

    public Task DisposeAsync()
    {
        IDisposable[] owned;
        lock (_owned)
        {
            _over = true;
            owned = [.. _owned];
        }
        foreach (var one in owned) one.Dispose();
        return Task.CompletedTask;
    }

    /// <summary>The test owns <paramref name="owned"/> until it ends. A serve the test left running can still make a
    /// connection while the test ends, on a thread of its own: the list is locked, and what arrives after the end is
    /// disposed at once. <paramref name="first"/>: disposed before everything owned so far.</summary>
    private void Own(IDisposable owned, bool first = false)
    {
        lock (_owned)
        {
            if (!_over)
            {
                if (first) _owned.Insert(0, owned);
                else _owned.Add(owned);
                return;
            }
        }
        owned.Dispose();
    }

    private void Event(string what)
    {
        lock (_events) _events.Add(what);
    }

    private string[] Events()
    {
        lock (_events) return _events.ToArray();
    }

    /// <summary>Two WebSockets joined over loopback TCP: (the machine's end, the far end).</summary>
    private async Task<(WebSocket Near, WebSocket Far)> Pair()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var client = new TcpClient();
        var connect = client.ConnectAsync(IPAddress.Loopback, ((IPEndPoint)listener.LocalEndpoint).Port);
        var server = await listener.AcceptTcpClientAsync();
        await connect;
        listener.Stop();
        Own(client);
        Own(server);
        var near = WebSocket.CreateFromStream(client.GetStream(), isServer: false, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
        var far = WebSocket.CreateFromStream(server.GetStream(), isServer: true, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
        Own(near);
        Own(far);
        return (near, far);
    }

    private static async Task<string> ReceiveText(WebSocket socket)
    {
        var buffer = new byte[64 * 1024];
        using var text = new MemoryStream();
        while (true)
        {
            var r = await socket.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(Patience.Limit);
            if (r.MessageType == WebSocketMessageType.Close) throw new IOException($"closed with {socket.CloseStatus}");
            text.Write(buffer, 0, r.Count);
            if (r.EndOfMessage) return Encoding.UTF8.GetString(text.ToArray());
        }
    }

    private static Task SendText(WebSocket socket, string text) =>
        socket.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, CancellationToken.None);

    private static async Task<WebSocketCloseStatus?> Closed(WebSocket socket)
    {
        var buffer = new byte[1024];
        while (true)
        {
            var r = await socket.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(Patience.Limit);
            if (r.MessageType == WebSocketMessageType.Close) return r.CloseStatus;
        }
    }

    private sealed class FakeSession(DataChannelTests test) : IRunSession
    {
        public TaskCompletionSource Ready { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public IDisposable Hold()
        {
            test.Event("hold");
            return new Release(test);
        }

        public async Task EnsureAsync(CancellationToken ct)
        {
            test.Event("ensure");
            await Ready.Task.WaitAsync(ct);
        }

        private sealed class Release(DataChannelTests test) : IDisposable
        {
            public void Dispose() => test.Event("release");
        }
    }

    private sealed class FakeControlDialer(DataChannelTests test) : IDataChannelDialer
    {
        private readonly List<DateTimeOffset> _dialed = [];

        public Channel<(DataChannelRequest Request, WebSocket Far)> Opened { get; } = Channel.CreateUnbounded<(DataChannelRequest, WebSocket)>();

        /// <summary>When set, the channel does not open: this is thrown.</summary>
        public Exception? Fails { get; set; }

        /// <summary>Thrown by the next dials, one each, before Fails.</summary>
        public Queue<Exception> Refusals { get; } = new();

        /// <summary>When each dial began, on the test's clock.</summary>
        public IReadOnlyList<DateTimeOffset> Dialed { get { lock (_dialed) return _dialed.ToArray(); } }

        public async Task<WebSocket> ConnectAsync(DataChannelRequest request, CancellationToken ct)
        {
            lock (_dialed) _dialed.Add(test._time.GetUtcNow());
            test.Event("channel");
            Exception? refusal;
            lock (Refusals) refusal = Refusals.Count > 0 ? Refusals.Dequeue() : null;
            if (refusal is not null) throw refusal;
            if (Fails is { } failure) throw failure;
            var (near, far) = await test.Pair();
            Opened.Writer.TryWrite((request, far));
            return near;
        }
    }

    private sealed class FakeRunnerDialer(DataChannelTests test) : IRunnerDialer
    {
        private readonly List<TimeSpan> _given = [];

        public Channel<WebSocket> Runners { get; } = Channel.CreateUnbounded<WebSocket>();

        /// <summary>The time each dial was given.</summary>
        public IReadOnlyList<TimeSpan> Given { get { lock (_given) return _given.ToArray(); } }

        /// <summary>When set, the runner is not reached: this is thrown.</summary>
        public Exception? Fails { get; set; }

        /// <summary>When set, the dial goes on until it is stopped.</summary>
        public bool Hangs { get; set; }

        public async Task<WebSocket> ConnectAsync(TimeSpan ready, CancellationToken ct)
        {
            lock (_given) _given.Add(ready);
            test.Event("runner");
            if (Fails is { } failure) throw failure;
            if (Hangs) await Task.Delay(Timeout.Infinite, ct);
            var (near, far) = await test.Pair();
            Runners.Writer.TryWrite(far);
            return near;
        }
    }

    private (DataChannels Channels, FakeSession Session, FakeControlDialer Control, FakeRunnerDialer Runner) Make(Func<double>? random = null)
    {
        var session = new FakeSession(this);
        var control = new FakeControlDialer(this);
        var runner = new FakeRunnerDialer(this);
        return (new DataChannels(control, session, runner, _log, _time, Ready, random ?? (() => 0)), session, control, runner);
    }

    private static DataChannelRequest Request() =>
        new(new Uri($"https://rpa.example.com/v1/data/{Channel1}"), Channel1, $"RPA-Signature {MachineId} sig");

    [Fact]
    public async Task Nothing_signs_in_before_an_open_from_the_RPA_Control_that_welcomed_the_machine()
    {
        var (channels, session, control, _) = Make();
        session.Ready.SetResult();
        using var key = new EcdsaMachineKey(ECDsa.Create(ECCurve.NamedCurves.nistP256), "software");
        var sockets = new FakeControlSockets();
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-02T09:00:00Z", CultureInfo.InvariantCulture));
        using var stop = new CancellationTokenSource();
        var connector = new ControlConnector(new ControlConnectorOptions(Service, MachineId, key.Sign, "0.3.0"), sockets, new FakeMachineStatus(),
            channels, _log, time, () => 0);
        var run = connector.RunAsync(stop.Token);

        var socket = sockets.Accept();
        await sockets.NextAttempt();
        socket.Push(new OpenChannel(Channel1, OpenNonce).ToJsonNode());
        socket.Push(new Challenge(Nonce).ToJsonNode());
        Assert.Equal("auth", (await socket.NextSent())["type"]!.GetValue<string>());
        socket.Push(new OpenChannel(Channel1, OpenNonce).ToJsonNode());
        socket.Push(new Welcome(MachineId, "bot-01", "finance").ToJsonNode());
        Assert.Equal("heartbeat", (await socket.NextSent())["type"]!.GetValue<string>());
        await socket.Receiving(5);
        Assert.Empty(Events());

        const string Channel2 = "8ab10da91324e43d5eb22c2e78e3b919";
        socket.Push(new OpenChannel(Channel2, OpenNonce).ToJsonNode());
        var (request, _) = await Patience.Next(control.Opened.Reader);

        Assert.Equal(Channel2, request.Channel);
        await Wait.PollUntil(() => Events().Length >= 4);
        Assert.Equal(new[] { "hold", "channel", "ensure", "runner" }, Events());
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => run.WaitAsync(Patience.Limit));
    }

    [Fact]
    public async Task The_sign_in_waits_for_the_data_channel_and_the_runner_for_the_sign_in()
    {
        var (channels, session, control, runner) = Make();
        var opened = 0;

        var serve = channels.ServeAsync(Request(), () => opened++, CancellationToken.None);
        await Patience.Next(control.Opened.Reader);
        await Wait.PollUntil(() => Events().Length >= 3);

        Assert.Equal(new[] { "hold", "channel", "ensure" }, Events());
        Assert.Equal(1, opened);
        session.Ready.SetResult();
        await Patience.Next(runner.Runners.Reader);
        Assert.Equal(new[] { "hold", "channel", "ensure", "runner" }, Events());
        Assert.False(serve.IsCompleted);
    }

    [Fact]
    public async Task The_bridge_carries_hello_and_the_runners_answer_unchanged()
    {
        var (channels, session, control, runner) = Make();
        session.Ready.SetResult();
        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        var runnerEnd = await Patience.Next(runner.Runners.Reader);

        const string Hello = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hello\",\"params\":{}}";
        await SendText(service, Hello);
        Assert.Equal(Hello, await ReceiveText(runnerEnd));
        const string Answer = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocol\":1}}";
        await SendText(runnerEnd, Answer);
        Assert.Equal(Answer, await ReceiveText(service));
        Assert.False(serve.IsCompleted);
    }

    [Fact]
    public async Task The_run_ends_when_its_data_channel_closes_and_the_runner_is_closed_with_1001()
    {
        var (channels, session, control, runner) = Make();
        session.Ready.SetResult();
        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        var runnerEnd = await Patience.Next(runner.Runners.Reader);

        await service.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, CancellationToken.None);

        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await Closed(runnerEnd));
        await serve.WaitAsync(Patience.Limit);
        Assert.Equal("release", Events()[^1]);
    }

    [Fact]
    public async Task A_runner_that_ends_closes_the_data_channel_with_1001()
    {
        var (channels, session, control, runner) = Make();
        session.Ready.SetResult();
        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        var runnerEnd = await Patience.Next(runner.Runners.Reader);

        await runnerEnd.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None);

        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await Closed(service));
        await serve.WaitAsync(Patience.Limit);
    }

    [Fact]
    public async Task The_data_channel_and_the_runner_close_when_the_machine_leg_closes()
    {
        var (channels, session, control, runner) = Make();
        session.Ready.SetResult();
        using var leg = new CancellationTokenSource();
        var serve = channels.ServeAsync(Request(), () => { }, leg.Token);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        var runnerEnd = await Patience.Next(runner.Runners.Reader);

        leg.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => serve.WaitAsync(Patience.Limit));
        await Assert.ThrowsAnyAsync<Exception>(() => ReceiveText(service));
        await Assert.ThrowsAnyAsync<Exception>(() => ReceiveText(runnerEnd));
        Assert.Equal("release", Events()[^1]);
    }

    [Fact]
    public async Task A_60_MiB_answer_streams_through_in_frames_without_the_bridge_holding_it()
    {
        var (channels, session, control, runner) = Make();
        session.Ready.SetResult();
        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        var runnerEnd = await Patience.Next(runner.Runners.Reader);
        const int Size = 60 * 1024 * 1024;
        const int Frame = 1024 * 1024;
        var frame = new byte[Frame];
        for (var i = 0; i < Frame; i++) frame[i] = (byte)('a' + i % 26);

        var sending = Task.Run(async () =>
        {
            for (var sent = 0; sent < Size; sent += Frame)
                await runnerEnd.SendAsync(frame, WebSocketMessageType.Text, sent + Frame >= Size, CancellationToken.None);
        });
        var buffer = new byte[256 * 1024];
        long received = 0;
        var pieces = 0;
        var largest = 0;
        while (true)
        {
            var r = await service.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(60));
            Assert.Equal(WebSocketMessageType.Text, r.MessageType);
            Assert.Equal((byte)('a' + (int)(received % Frame) % 26), buffer[0]);
            received += r.Count;
            pieces++;
            largest = Math.Max(largest, r.Count);
            if (r.EndOfMessage) break;
        }
        await sending.WaitAsync(Patience.Limit);

        Assert.Equal(Size, received);
        // The bridge passes at most one chunk per frame: the answer arrived in many frames.
        Assert.True(pieces >= Size / RunnerBridge.ChunkBytes, $"{pieces} frames");
        Assert.True(largest <= RunnerBridge.ChunkBytes);
        Assert.False(serve.IsCompleted);
    }

    // ---- the time limit, a worker that is gone, and what is logged

    [Fact]
    public async Task The_sign_in_and_the_runners_dial_share_one_time_limit()
    {
        var (channels, session, control, runner) = Make();

        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        await Patience.Next(control.Opened.Reader);
        await Wait.PollUntil(() => Events().Length >= 3);
        _time.Advance(TimeSpan.FromSeconds(60));
        session.Ready.SetResult();
        await Patience.Next(runner.Runners.Reader);

        Assert.Equal(TimeSpan.FromSeconds(30), Assert.Single(runner.Given));
        Assert.False(serve.IsCompleted);
    }

    [Fact]
    public async Task A_sign_in_that_outlasts_the_time_limit_ends_the_channel_without_dialling_the_runner()
    {
        var (channels, _, control, _) = Make();

        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        await Wait.PollUntil(() => Events().Length >= 3);
        _time.Advance(Ready);

        await serve.WaitAsync(Patience.Limit);
        Assert.Equal(new[] { "hold", "channel", "ensure", "release" }, Events());
        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await Closed(service));
        Assert.Contains(_log.Failures, f => f.Message == $"The data channel {Channel1} ended before the runner was reached. The bot user was not signed in within 90 s.");
        Assert.False(channels.Busy);
    }

    [Theory]
    [InlineData("sign-in")]
    [InlineData("runner")]
    public async Task A_failed_sign_in_or_runner_dial_is_logged_with_its_reason(string step)
    {
        var (channels, session, _, runner) = Make();
        const string RunnerReason = "The runner did not answer on 127.0.0.1:18765 within 90 s: it refused the token of its token file (HTTP 401).";
        if (step == "sign-in") session.Ready.SetException(new SessionException(SessionFailure.WrongPassword, "Windows refused the bot user's password."));
        else
        {
            session.Ready.SetResult();
            runner.Fails = new RunnerUnavailableException(RunnerReason);
        }

        await channels.ServeAsync(Request(), () => { }, CancellationToken.None).WaitAsync(Patience.Limit);

        Assert.Contains(_log.Failures, f => f.Message == $"The data channel {Channel1} ended before the runner was reached. " +
            (step == "sign-in" ? "Signing the bot user in failed: Windows refused the bot user's password." : RunnerReason));
        Assert.Equal("release", Events()[^1]);
    }

    [Fact]
    public async Task A_data_channel_RPA_Control_refuses_is_logged_with_its_status()
    {
        var (channels, _, control, _) = Make();
        control.Fails = new DataChannelRefusedException(500);

        await channels.ServeAsync(Request(), () => { }, CancellationToken.None).WaitAsync(Patience.Limit);

        Assert.Equal($"The data channel {Channel1} was not opened: RPA Control refused it with HTTP 500.", Assert.Single(_log.Failures).Message);
        Assert.Equal(new[] { "hold", "channel", "release" }, Events());
    }

    // ---- an open that reaches the replica that does not lead (503 not_leader) is tried again

    private int Retries() => _log.Infos.Count(i => i.StartsWith($"RPA Control answered the data channel {Channel1} with HTTP 503", StringComparison.Ordinal));

    [Fact]
    public async Task An_open_answered_503_is_opened_again_on_a_new_connection_250_ms_later_and_served()
    {
        var (channels, session, control, runner) = Make(() => 0);
        session.Ready.SetResult();
        control.Refusals.Enqueue(new DataChannelRefusedException(503));
        var opened = 0;

        var serve = channels.ServeAsync(Request(), () => opened++, CancellationToken.None);
        await Wait.PollUntil(() => Retries() == 1);
        _time.Advance(TimeSpan.FromMilliseconds(249));
        Assert.Single(control.Dialed);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        var (request, service) = await Patience.Next(control.Opened.Reader);
        var runnerEnd = await Patience.Next(runner.Runners.Reader);

        Assert.Equal(Channel1, request.Channel);
        Assert.Equal(TimeSpan.FromMilliseconds(250), control.Dialed[1] - control.Dialed[0]);
        Assert.Equal(1, opened);
        Assert.Empty(_log.Failures);
        Assert.Equal($"RPA Control answered the data channel {Channel1} with HTTP 503 (the replica it reached does not lead); it opens it again in 250 ms.",
            Assert.Single(_log.Infos, i => i.Contains("HTTP 503", StringComparison.Ordinal)));
        Assert.Equal(new[] { "hold", "channel", "channel", "ensure", "runner" }, Events());
        await service.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, CancellationToken.None);
        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await Closed(runnerEnd));
        await serve.WaitAsync(Patience.Limit);
    }

    [Theory]
    [InlineData(0.0, 250, 40)]
    [InlineData(0.9999, 374, 27)]
    public async Task An_open_answered_503_until_its_10_s_are_over_stops_with_every_attempt_spaced_and_counted(double random, int spacingMs, int attempts)
    {
        var (channels, _, control, _) = Make(() => random);
        control.Fails = new DataChannelRefusedException(503);

        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        for (var i = 1; i < attempts; i++)
        {
            await Wait.PollUntil(() => Retries() == i);
            _time.Advance(TimeSpan.FromMilliseconds(spacingMs));
        }
        await serve.WaitAsync(Patience.Limit);

        var dialed = control.Dialed;
        Assert.Equal(attempts, dialed.Count);
        Assert.All(dialed.Zip(dialed.Skip(1)), d => Assert.Equal(TimeSpan.FromMilliseconds(spacingMs), d.Second - d.First));
        // The last attempt starts within the open's 10 s, and no wait runs past them.
        Assert.True(dialed[^1] - dialed[0] + TimeSpan.FromMilliseconds(spacingMs) >= DataChannelsOpenLimit);
        Assert.True(dialed[^1] - dialed[0] < DataChannelsOpenLimit);
        Assert.Equal(attempts - 1, Retries());
        Assert.Equal($"The data channel {Channel1} was not opened: RPA Control answered HTTP 503 to all {attempts} attempts within 10 s of the open (no replica it reached leads).",
            Assert.Single(_log.Failures).Message);
        Assert.Equal("release", Events()[^1]);
    }

    private static readonly TimeSpan DataChannelsOpenLimit = TimeSpan.FromMilliseconds(ControlProtocol.OpenTimeoutMs);

    [Theory]
    [InlineData(400)]
    [InlineData(401)]
    [InlineData(404)]
    [InlineData(429)]
    [InlineData(500)]
    [InlineData(502)]
    [InlineData(504)]
    public async Task Another_status_is_not_tried_again_also_after_a_503(int status)
    {
        var (channels, _, control, _) = Make();
        control.Fails = new DataChannelRefusedException(status);

        await channels.ServeAsync(Request(), () => { }, CancellationToken.None).WaitAsync(Patience.Limit);
        Assert.Single(control.Dialed);

        var (after503, _, control2, _) = Make();
        control2.Refusals.Enqueue(new DataChannelRefusedException(503));
        control2.Fails = new DataChannelRefusedException(status);
        var serve = after503.ServeAsync(Request(), () => { }, CancellationToken.None);
        await Wait.PollUntil(() => Retries() == 1);
        _time.Advance(TimeSpan.FromMilliseconds(250));
        await serve.WaitAsync(Patience.Limit);

        Assert.Equal(2, control2.Dialed.Count);
        Assert.Equal(2, _log.Failures.Count);
        Assert.All(_log.Failures, f => Assert.StartsWith($"The data channel {Channel1} was not opened: RPA Control refused it with HTTP {status}", f.Message, StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_stop_while_it_waits_to_open_again_ends_the_open_at_once()
    {
        var (channels, _, control, _) = Make();
        control.Fails = new DataChannelRefusedException(503);
        using var leg = new CancellationTokenSource();

        var serve = channels.ServeAsync(Request(), () => { }, leg.Token);
        await Wait.PollUntil(() => Retries() == 1);
        leg.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => serve.WaitAsync(Patience.Limit));
        Assert.Single(control.Dialed);
        Assert.Empty(_log.Failures);
        Assert.Equal(new[] { "hold", "channel", "release" }, Events());
    }

    [Fact]
    public async Task A_data_channel_that_cannot_reach_RPA_Control_is_logged_with_the_systems_error_and_nothing_a_peer_wrote()
    {
        var (channels, _, control, _) = Make();
        control.Fails = new WebSocketException("a proxy's own words",
            new HttpRequestException("more of a proxy's words", new SocketException((int)SocketError.ConnectionRefused)));

        await channels.ServeAsync(Request(), () => { }, CancellationToken.None).WaitAsync(Patience.Limit);

        var line = Assert.Single(_log.Failures).Message;
        Assert.StartsWith($"The data channel {Channel1} was not opened: RPA Control could not be reached: ", line);
        Assert.EndsWith("(SocketException: ConnectionRefused).", line);
        Assert.DoesNotContain("proxy", line);
    }

    [Fact]
    public async Task RPA_Controls_refusal_of_a_data_channel_gives_its_status()
    {
        using var listener = new Stopping(new TcpListener(IPAddress.Loopback, 0));
        var port = ((IPEndPoint)listener.Listener.LocalEndpoint).Port;
        var answering = AnswerOnceAsync(listener.Listener, "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        using var handler = new SocketsHttpHandler();
        var request = new DataChannelRequest(new Uri($"http://127.0.0.1:{port}/v1/data/{Channel1}"), Channel1, $"RPA-Signature {MachineId} sig");

        var refused = await Assert.ThrowsAsync<DataChannelRefusedException>(() =>
            new ControlDataChannelDialer(handler).ConnectAsync(request, CancellationToken.None).WaitAsync(Patience.Limit));

        Assert.Equal(401, refused.Status);
        await answering.WaitAsync(Patience.Limit);
    }

    [Fact]
    public async Task A_worker_gone_during_the_sign_in_ends_the_channel_without_dialling_the_runner()
    {
        var (channels, _, control, _) = Make();

        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        await Wait.PollUntil(() => Events().Length >= 3);
        await service.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, CancellationToken.None);

        await serve.WaitAsync(Patience.Limit);
        Assert.Equal(new[] { "hold", "channel", "ensure", "release" }, Events());
        Assert.False(channels.Busy);
        Assert.Contains(_log.Failures, f => f.Message ==
            $"The data channel {Channel1} closed before the runner was reached: the worker's side is gone, so the RPA Supervisor stopped signing the bot user in.");
    }

    [Fact]
    public async Task A_worker_gone_during_the_runners_dial_stops_the_dial()
    {
        var (channels, session, control, runner) = Make();
        session.Ready.SetResult();
        runner.Hangs = true;

        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        await Wait.PollUntil(() => Events().Length >= 4);
        await service.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, CancellationToken.None);

        await serve.WaitAsync(Patience.Limit);
        Assert.Equal(new[] { "hold", "channel", "ensure", "runner", "release" }, Events());
        Assert.Contains(_log.Failures, f => f.Message ==
            $"The data channel {Channel1} closed before the runner was reached: the worker's side is gone, so the RPA Supervisor stopped dialling the runner.");
    }

    [Fact]
    public async Task The_workers_hello_sent_during_the_sign_in_reaches_the_runner()
    {
        var (channels, session, control, runner) = Make();
        _ = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);

        const string Hello = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hello\",\"params\":{}}";
        await SendText(service, Hello);
        await Wait.PollUntil(() => Events().Length >= 3);
        session.Ready.SetResult();
        var runnerEnd = await Patience.Next(runner.Runners.Reader);

        Assert.Equal(Hello, await ReceiveText(runnerEnd));
    }

    // ---- busy

    private static string RunBegin(long leaseMs) =>
        $"{{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"run.begin\",\"params\":{{\"runId\":\"r1\",\"leaseMs\":{leaseMs}}}}}";

    private const string RunEnd = "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"run.end\",\"params\":{\"runId\":\"r1\"}}";

    // The worker sends text to the runner and the runner answers, through the bridge.
    private static async Task Exchange(WebSocket service, WebSocket runnerEnd, string request)
    {
        await SendText(service, request);
        Assert.Equal(request, await ReceiveText(runnerEnd));
        await SendText(runnerEnd, "{\"jsonrpc\":\"2.0\",\"result\":{}}");
        await ReceiveText(service);
    }

    [Fact]
    public async Task The_machine_is_busy_from_the_open_until_a_channel_that_ended_its_run_closes()
    {
        var (channels, session, control, runner) = Make();
        var changes = 0;
        channels.BusyChanged += () => Interlocked.Increment(ref changes);
        session.Ready.SetResult();
        Assert.False(channels.Busy);

        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        Assert.True(channels.Busy);
        Assert.Equal(1, Volatile.Read(ref changes));
        var (_, service) = await Patience.Next(control.Opened.Reader);
        var runnerEnd = await Patience.Next(runner.Runners.Reader);
        await Exchange(service, runnerEnd, RunBegin(60_000));
        await Exchange(service, runnerEnd, RunEnd);
        await service.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, CancellationToken.None);

        await serve.WaitAsync(Patience.Limit);
        Assert.False(channels.Busy);
        Assert.Equal(2, Volatile.Read(ref changes));
    }

    [Fact]
    public async Task A_channel_that_ends_without_run_end_keeps_the_machine_busy_until_the_runs_lease_ran_out()
    {
        var (channels, session, control, runner) = Make();
        var changes = 0;
        channels.BusyChanged += () => Interlocked.Increment(ref changes);
        session.Ready.SetResult();
        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        var runnerEnd = await Patience.Next(runner.Runners.Reader);
        await Exchange(service, runnerEnd, RunBegin(60_000));

        // The worker is gone 10 s after the runner's last answer.
        _time.Advance(TimeSpan.FromSeconds(10));
        await service.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, CancellationToken.None);
        await serve.WaitAsync(Patience.Limit);
        Assert.True(channels.Busy);
        Assert.Equal(2, Volatile.Read(ref changes));

        _time.Advance(TimeSpan.FromMilliseconds(49_999));
        Assert.True(channels.Busy);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        Assert.False(channels.Busy);
        Assert.Equal(3, Volatile.Read(ref changes));
    }

    private static byte[] Utf8(string text) => Encoding.UTF8.GetBytes(text);

    [Fact]
    public void A_runs_lease_counts_from_the_last_message_either_way_and_run_end_frees_or_reserves_the_runner()
    {
        var watch = new RunWatch(_time);
        Assert.Equal(TimeSpan.Zero, watch.Remaining);

        watch.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), watch.Remaining);
        _time.Advance(TimeSpan.FromSeconds(20));
        Assert.Equal(TimeSpan.FromSeconds(40), watch.Remaining);
        watch.FromRunner(Utf8(BeginOk), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), watch.Remaining);

        watch.ToRunner(Utf8("{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"run.end\",\"params\":{\"runId\":\"r1\",\"reserveFor\":\"p\",\"reserveMs\":30000}}"),
            WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(30), watch.Remaining);
        watch.ToRunner(Utf8(RunEnd), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.Zero, watch.Remaining);

        // A lease longer than the runner takes counts as the runner's longest.
        watch.ToRunner(Utf8(RunBegin(10_000_000)), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromMinutes(10), watch.Remaining);
    }

    // The runner's answers to RunBegin (id 2).
    private const string BeginOk = "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"exportDir\":\"C:\\\\x\"}}";
    private const string BeginBusy = "{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32001,\"message\":\"runner_busy: another run holds the lock\",\"data\":{\"name\":\"runner_busy\"}}}";

    [Fact]
    public void A_run_begin_the_runner_refused_holds_nothing_and_one_it_answered_holds_the_lease()
    {
        // Refused (busy): no run began, so nothing holds the machine once the channel ends.
        var refused = new RunWatch(_time);
        refused.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), refused.Remaining);
        Assert.True(refused.LeaseNamed);
        refused.FromRunner(Utf8(BeginBusy), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.Zero, refused.Remaining);
        Assert.False(refused.LeaseNamed);

        // Tried again and answered: the lease holds from the answer.
        refused.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        refused.FromRunner(Utf8(BeginOk), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), refused.Remaining);
        Assert.True(refused.LeaseNamed);
        // A later error (of another request) changes nothing.
        refused.FromRunner(Utf8(BeginBusy.Replace("\"id\":2", "\"id\":3", StringComparison.Ordinal)), WebSocketMessageType.Text, true);
        refused.FromRunner(Utf8(BeginBusy), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), refused.Remaining);

        // Not answered yet (the channel dropped while run.begin was under way): the lease holds.
        var pending = new RunWatch(_time);
        pending.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        pending.FromRunner(Utf8(BeginBusy.Replace("\"id\":2", "\"id\":9", StringComparison.Ordinal)), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), pending.Remaining);

        // A refusal in parts is read; one that began before the run.begin is not.
        var split = new RunWatch(_time);
        split.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        var busy = Utf8(BeginBusy);
        split.FromRunner(busy.AsSpan(0, 10), WebSocketMessageType.Text, false);
        split.FromRunner(busy.AsSpan(10), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.Zero, split.Remaining);
        var early = new RunWatch(_time);
        early.FromRunner(busy.AsSpan(0, 10), WebSocketMessageType.Text, false);
        early.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        early.FromRunner(busy.AsSpan(10), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), early.Remaining);
    }

    [Fact]
    public void A_run_begin_sent_before_the_one_before_it_is_answered_never_shortens_the_hold()
    {
        // run.begin 1 (the runner accepts it), then run.begin 2 before 1 is answered, then 1 accepted and 2 refused
        // (busy, because run 1 is active): run 1 holds the runner, so the lease still holds.
        var watch = new RunWatch(_time);
        watch.ToRunner(Utf8(RunBegin(60_000).Replace("\"id\":2", "\"id\":1", StringComparison.Ordinal)), WebSocketMessageType.Text, true);
        watch.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        watch.FromRunner(Utf8(BeginOk.Replace("\"id\":2", "\"id\":1", StringComparison.Ordinal)), WebSocketMessageType.Text, true);
        watch.FromRunner(Utf8(BeginBusy), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), watch.Remaining);
        Assert.True(watch.LeaseNamed);

        // The same with the answers the other way round.
        var reversed = new RunWatch(_time);
        reversed.ToRunner(Utf8(RunBegin(60_000).Replace("\"id\":2", "\"id\":1", StringComparison.Ordinal)), WebSocketMessageType.Text, true);
        reversed.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        reversed.FromRunner(Utf8(BeginBusy), WebSocketMessageType.Text, true);
        reversed.FromRunner(Utf8(BeginOk.Replace("\"id\":2", "\"id\":1", StringComparison.Ordinal)), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), reversed.Remaining);

        // After run.end, a run.begin with none waiting is watched again: its refusal puts the hold back.
        watch.ToRunner(Utf8(RunEnd), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.Zero, watch.Remaining);
        watch.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        watch.FromRunner(Utf8(BeginBusy), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.Zero, watch.Remaining);
    }

    [Fact]
    public void A_single_refused_run_begin_puts_the_hold_back_and_a_single_accepted_one_holds_the_lease()
    {
        var refused = new RunWatch(_time);
        refused.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        refused.FromRunner(Utf8(BeginBusy), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.Zero, refused.Remaining);
        Assert.False(refused.LeaseNamed);

        var accepted = new RunWatch(_time);
        accepted.ToRunner(Utf8(RunBegin(60_000)), WebSocketMessageType.Text, true);
        accepted.FromRunner(Utf8(BeginOk), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), accepted.Remaining);
        Assert.True(accepted.LeaseNamed);
    }

    [Fact]
    public async Task A_channel_whose_run_begin_the_runner_refused_frees_the_machine_when_it_closes()
    {
        var (channels, session, control, runner) = Make();
        var changes = 0;
        channels.BusyChanged += () => Interlocked.Increment(ref changes);
        session.Ready.SetResult();
        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        var runnerEnd = await Patience.Next(runner.Runners.Reader);
        var begin = RunBegin(60_000);
        await SendText(service, begin);
        Assert.Equal(begin, await ReceiveText(runnerEnd));
        await SendText(runnerEnd, BeginBusy);
        Assert.Equal(BeginBusy, await ReceiveText(service));

        // The worker closes (runner_busy) and asks RPA Control again: the machine is free at once, for the next run.
        await service.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, CancellationToken.None);
        await serve.WaitAsync(Patience.Limit);
        Assert.False(channels.Busy);
        Assert.Equal(2, Volatile.Read(ref changes));
    }

    [Fact]
    public void A_run_begin_in_parts_is_read_and_one_binary_or_larger_than_4_KiB_is_not()
    {
        var parts = Utf8(RunBegin(60_000));
        var split = new RunWatch(_time);
        split.ToRunner(parts.AsSpan(0, 10), WebSocketMessageType.Text, false);
        split.ToRunner(parts.AsSpan(10), WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.FromSeconds(60), split.Remaining);

        var binary = new RunWatch(_time);
        binary.ToRunner(parts, WebSocketMessageType.Binary, true);
        Assert.Equal(TimeSpan.Zero, binary.Remaining);

        var padded = Utf8(RunBegin(60_000).Replace("\"runId\":\"r1\"", $"\"runId\":\"r1\",\"pad\":\"{new string('x', RunWatch.MaxReadBytes)}\"", StringComparison.Ordinal));
        var large = new RunWatch(_time);
        large.ToRunner(padded, WebSocketMessageType.Text, true);
        Assert.Equal(TimeSpan.Zero, large.Remaining);
    }

    // ---- draining (RpaSupervisor.exe drain: DataChannels.Drain, MachineDrain, DrainCommand)

    private const string DrainingLine = "This machine is draining: it takes no new run, and waits for the run in progress to end.";

    private DrainEvents NewDrainEvents()
    {
        var events = new DrainEvents(new AutoResetEvent(false), new AutoResetEvent(false), new ManualResetEvent(false), new ManualResetEvent(false));
        Own(events.DrainRequest);
        Own(events.CancelRequest);
        Own(events.Draining);
        Own(events.Drained);
        return events;
    }

    // The service's side, until the test ends: disposed before the events are, as the service does.
    private MachineDrain NewMachineDrain(DataChannels channels, DrainEvents events)
    {
        var drain = new MachineDrain(channels, events, _log);
        Own(drain, first: true);
        return drain;
    }

    // The service's side, taking the asks on a thread of its own until the test ends.
    private void Listening(DataChannels channels, DrainEvents events) => Listen(NewMachineDrain(channels, events));

    private void Listen(MachineDrain drain)
    {
        var stop = new CancellationTokenSource();
        Own(new Cancelling(stop), first: true);
        _ = Task.Run(() => drain.Listen(stop.Token));
    }

    private sealed class Cancelling(CancellationTokenSource stop) : IDisposable
    {
        public void Dispose() => stop.Cancel();
    }

    // Whether the event is set; an auto-reset event that is set is reset by it.
    private static bool IsSet(WaitHandle handle) => handle.WaitOne(0);

    private async Task Logged(string line)
    {
        await Wait.PollUntil(() => _log.Infos.Contains(line));
        Assert.Contains(line, _log.Infos);
    }

    private static string[] Lines(StringWriter writer) => writer.ToString().Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries);

    [Fact]
    public async Task A_draining_machine_takes_no_new_channel_and_neither_holds_the_session_nor_dials()
    {
        var (channels, session, control, _) = Make();
        session.Ready.SetResult();
        var opened = 0;
        Assert.True(channels.Drain());

        await channels.ServeAsync(Request(), () => opened++, CancellationToken.None).WaitAsync(Patience.Limit);

        Assert.Equal(0, opened);
        Assert.Empty(Events());
        Assert.Empty(control.Dialed);
        Assert.True(channels.Busy);
        Assert.True(channels.Drained);
        Assert.Contains($"The data channel {Channel1} was not opened: this machine is draining (RpaSupervisor.exe drain), so it takes no new run.", _log.Infos);
    }

    [Fact]
    public async Task Draining_makes_the_heartbeat_say_busy_at_once_and_leaves_an_open_unanswered()
    {
        var (channels, session, control, _) = Make();
        session.Ready.SetResult();
        using var key = new EcdsaMachineKey(ECDsa.Create(ECCurve.NamedCurves.nistP256), "software");
        var sockets = new FakeControlSockets();
        using var stop = new CancellationTokenSource();
        var connector = new ControlConnector(new ControlConnectorOptions(Service, MachineId, key.Sign, "0.3.0"), sockets, new FakeMachineStatus(),
            channels, _log, _time, () => 0);
        var run = connector.RunAsync(stop.Token);
        var socket = sockets.Accept();
        await sockets.NextAttempt();
        socket.Push(new Challenge(Nonce).ToJsonNode());
        Assert.Equal("auth", (await socket.NextSent())["type"]!.GetValue<string>());
        socket.Push(new Welcome(MachineId, "bot-01", "finance").ToJsonNode());
        Assert.False((await socket.NextSent())["busy"]!.GetValue<bool>());

        _time.Advance(TimeSpan.FromSeconds(2));
        channels.Drain();
        Assert.True((await socket.NextSent())["busy"]!.GetValue<bool>());
        socket.Push(new OpenChannel(Channel1, OpenNonce).ToJsonNode());
        await socket.Receiving(4);

        Assert.Empty(control.Dialed);
        Assert.Empty(Events());
        Assert.Contains($"The data channel {Channel1} was not opened: this machine is draining (RpaSupervisor.exe drain), so it takes no new run.", _log.Infos);
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => run.WaitAsync(Patience.Limit));
    }

    [Fact]
    public async Task The_run_in_progress_goes_on_untouched_and_the_drain_command_ends_when_it_ends()
    {
        var (channels, session, control, runner) = Make();
        session.Ready.SetResult();
        var events = NewDrainEvents();
        Listening(channels, events);
        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        var runnerEnd = await Patience.Next(runner.Runners.Reader);
        var output = new StringWriter();
        var error = new StringWriter();

        var command = Task.Run(() => DrainCommand.Drain(events, () => true, null, CancellationToken.None, output, error));
        await Wait.PollUntil(() => IsSet(events.Draining));
        Assert.True(IsSet(events.Draining));
        Assert.False(IsSet(events.Drained));
        await Exchange(service, runnerEnd, RunBegin(60_000));
        await Exchange(service, runnerEnd, RunEnd);
        Assert.False(command.IsCompleted);
        await service.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, CancellationToken.None);
        await serve.WaitAsync(Patience.Limit);

        Assert.Equal(DrainCommand.Done, await command.WaitAsync(Patience.Limit));
        Assert.Equal(new[] { DrainingLine, DrainCommand.DrainedLine }, Lines(output));
        Assert.Equal("", error.ToString());
        Assert.True(IsSet(events.Drained));
        Assert.True(channels.Busy);
        // The service logs after it set the events.
        await Logged("This machine is draining (RpaSupervisor.exe drain): it takes no new run, and the run in progress goes on.");
        await Logged("This machine is drained: no run is in progress, and it can be stopped.");
    }

    [Fact]
    public async Task A_drain_whose_time_is_over_is_cancelled_and_the_machine_takes_runs_again()
    {
        var (channels, session, control, runner) = Make();
        session.Ready.SetResult();
        var events = NewDrainEvents();
        Listening(channels, events);
        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        var (_, service) = await Patience.Next(control.Opened.Reader);
        await Patience.Next(runner.Runners.Reader);
        var error = new StringWriter();

        var code = await Task.Run(() => DrainCommand.Drain(events, () => true, TimeSpan.FromSeconds(1), CancellationToken.None, new StringWriter(), error))
            .WaitAsync(Patience.Limit);

        Assert.Equal(DrainCommand.Cancelled, code);
        Assert.Equal("The run in progress did not end within 1 s: the drain is cancelled, and this machine takes runs again.", error.ToString().Trim());
        Assert.False(IsSet(events.Draining));
        Assert.False(IsSet(events.Drained));
        await Logged("The drain was cancelled: this machine takes runs again.");
        await service.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, CancellationToken.None);
        await serve.WaitAsync(Patience.Limit);
        Assert.False(channels.Busy);
    }

    [Theory]
    [InlineData("interrupted")]
    [InlineData("service stopped")]
    public async Task An_interrupted_drain_is_cancelled_and_one_whose_service_stopped_says_so(string how)
    {
        var (channels, session, control, _) = Make();
        session.Ready.SetResult();
        var events = NewDrainEvents();
        Listening(channels, events);
        _ = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        await Patience.Next(control.Opened.Reader);
        using var interrupted = new CancellationTokenSource();
        if (how == "interrupted") interrupted.Cancel();
        var error = new StringWriter();

        var code = await Task.Run(() => DrainCommand.Drain(events, () => how == "interrupted", null, interrupted.Token, new StringWriter(), error))
            .WaitAsync(Patience.Limit);

        if (how == "interrupted")
        {
            Assert.Equal(DrainCommand.Cancelled, code);
            Assert.Equal("The drain was interrupted: it is cancelled, and this machine takes runs again.", error.ToString().Trim());
            Assert.False(IsSet(events.Draining));
        }
        else
        {
            Assert.Equal(DrainCommand.NoService, code);
            Assert.Equal("The RPA Supervisor stopped before this machine was drained.", error.ToString().Trim());
        }
    }

    [Fact]
    public async Task A_cancelled_drain_takes_runs_again_and_a_cancel_without_a_drain_says_so()
    {
        var (channels, session, control, runner) = Make();
        session.Ready.SetResult();
        var events = NewDrainEvents();
        Listening(channels, events);
        var output = new StringWriter();
        var error = new StringWriter();

        Assert.Equal(DrainCommand.Done, await Task.Run(() => DrainCommand.Drain(events, () => true, null, CancellationToken.None, output, error)).WaitAsync(Patience.Limit));
        Assert.True(channels.Busy);
        Assert.Equal(DrainCommand.Done, await Task.Run(() => DrainCommand.Cancel(events, output, error)).WaitAsync(Patience.Limit));
        Assert.False(channels.Busy);
        Assert.Equal(DrainCommand.Done, await Task.Run(() => DrainCommand.Cancel(events, output, error)).WaitAsync(Patience.Limit));

        Assert.Equal(new[] { DrainCommand.DrainedLine, "The drain is cancelled: this machine takes runs again.", "This machine was not draining: it takes runs." },
            Lines(output));
        Assert.Equal("", error.ToString());
        var serve = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        await Patience.Next(control.Opened.Reader);
        await Patience.Next(runner.Runners.Reader);
        Assert.False(serve.IsCompleted);
    }

    [Fact]
    public async Task A_service_that_starts_again_serves_and_resets_what_its_events_said_before()
    {
        var events = NewDrainEvents();
        events.Draining.Set();
        events.Drained.Set();
        events.DrainRequest.Set();
        events.CancelRequest.Set();
        var (channels, session, control, _) = Make();
        session.Ready.SetResult();

        NewMachineDrain(channels, events);

        Assert.False(IsSet(events.Draining));
        Assert.False(IsSet(events.Drained));
        Assert.False(IsSet(events.DrainRequest));
        Assert.False(IsSet(events.CancelRequest));
        Assert.False(channels.Busy);
        _ = channels.ServeAsync(Request(), () => { }, CancellationToken.None);
        await Patience.Next(control.Opened.Reader);
    }

    [Fact]
    public async Task A_cancel_and_a_drain_asked_together_leave_the_machine_serving()
    {
        var (channels, _, _, _) = Make();
        var events = NewDrainEvents();
        var drain = NewMachineDrain(channels, events);
        drain.Start();
        Assert.True(IsSet(events.Draining));
        events.DrainRequest.Set();
        events.CancelRequest.Set();

        Listen(drain);
        await Wait.PollUntil(() => !IsSet(events.Draining));

        Assert.False(IsSet(events.Draining));
        Assert.False(IsSet(events.DrainRequest));
        Assert.False(channels.Busy);
    }

    // Answers the first request on listener with answer, after reading its head.
    private static async Task AnswerOnceAsync(TcpListener listener, string answer)
    {
        using var client = await listener.AcceptTcpClientAsync();
        var stream = client.GetStream();
        var head = new List<byte>();
        var one = new byte[1];
        while (!(head.Count >= 4 && head[^4] == '\r' && head[^3] == '\n' && head[^2] == '\r' && head[^1] == '\n'))
        {
            if (await stream.ReadAsync(one) == 0) return;
            head.Add(one[0]);
        }
        await stream.WriteAsync(Encoding.ASCII.GetBytes(answer));
    }

    private sealed class Stopping : IDisposable
    {
        public Stopping(TcpListener listener)
        {
            Listener = listener;
            listener.Start();
        }

        public TcpListener Listener { get; }

        public void Dispose() => Listener.Stop();
    }
}
