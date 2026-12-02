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

/// <summary>The data channels the machine serves (DataChannels, RunnerBridge, RunnerDialer): the order of the sign-in,
/// the relay between RPA Control and the runner, and how a run ends. RPA Control's and the runner's WebSockets are real
/// WebSockets over loopback TCP; the session and the dialers are fakes that record what happened in order.</summary>
public sealed class DataChannelTests : IAsyncLifetime
{
    private const string MachineId = "i8AdfsWD1_s4V5Rk6lEhRg";
    private const string Nonce = "aa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2";
    private const string OpenNonce = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
    private const string Channel1 = "8ab10da91324e43d5eb22c2e78e3b918";
    private static readonly Uri Service = new("https://rpa.example.com");

    private readonly List<string> _events = [];
    private readonly List<IDisposable> _owned = [];
    private readonly RecordingLog _log = new();

    public Task InitializeAsync() => Task.CompletedTask;

    public Task DisposeAsync()
    {
        foreach (var owned in _owned) owned.Dispose();
        return Task.CompletedTask;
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
        _owned.Add(client);
        _owned.Add(server);
        var near = WebSocket.CreateFromStream(client.GetStream(), isServer: false, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
        var far = WebSocket.CreateFromStream(server.GetStream(), isServer: true, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
        _owned.Add(near);
        _owned.Add(far);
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
        public Channel<(DataChannelRequest Request, WebSocket Far)> Opened { get; } = Channel.CreateUnbounded<(DataChannelRequest, WebSocket)>();

        public async Task<WebSocket> ConnectAsync(DataChannelRequest request, CancellationToken ct)
        {
            test.Event("channel");
            var (near, far) = await test.Pair();
            Opened.Writer.TryWrite((request, far));
            return near;
        }
    }

    private sealed class FakeRunnerDialer(DataChannelTests test) : IRunnerDialer
    {
        public Channel<WebSocket> Runners { get; } = Channel.CreateUnbounded<WebSocket>();

        public async Task<WebSocket> ConnectAsync(CancellationToken ct)
        {
            test.Event("runner");
            var (near, far) = await test.Pair();
            Runners.Writer.TryWrite(far);
            return near;
        }
    }

    private (DataChannels Channels, FakeSession Session, FakeControlDialer Control, FakeRunnerDialer Runner) Make()
    {
        var session = new FakeSession(this);
        var control = new FakeControlDialer(this);
        var runner = new FakeRunnerDialer(this);
        return (new DataChannels(control, session, runner, _log), session, control, runner);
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

    [Fact]
    public async Task The_runner_dialer_sends_the_runners_token_as_a_bearer_and_names_no_token_when_it_gives_up()
    {
        const string RunnerToken = "sample_runner-token-not-a-secret-01";
        var handler = new RecordingHandler();
        var dialer = new RunnerDialer(18765, () => RunnerToken, TimeProvider.System, TimeSpan.Zero, handler);

        var e = await Assert.ThrowsAsync<IOException>(() => dialer.ConnectAsync(CancellationToken.None));

        Assert.Equal($"Bearer {RunnerToken}", handler.Authorization);
        Assert.Equal("127.0.0.1", handler.Url!.Host);
        Assert.Equal(18765, handler.Url.Port);
        Assert.Equal("/rpa/v1", handler.Url.AbsolutePath);
        var leaked = e.Message.Contains(RunnerToken, StringComparison.Ordinal);
        Assert.False(leaked, "the message holds the runner's token");
    }

    /// <summary>A runner that refuses: records the request and answers 401.</summary>
    private sealed class RecordingHandler : HttpMessageHandler
    {
        public string? Authorization { get; private set; }
        public Uri? Url { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Authorization = request.Headers.Authorization?.ToString()
                ?? (request.Headers.TryGetValues("Authorization", out var values) ? string.Join(",", values) : null);
            Url = request.RequestUri;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.Unauthorized));
        }
    }
}
