using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Microsoft.Extensions.Time.Testing;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The resumable data channel on the machine (ResumableChannel, DataChannels, the connector's resume): frames,
/// acks, a drop and its resume, the window, the cap, refused resumes, and that a channel without the feature runs as
/// before. RPA Control's data channels (the worker's end, since RPA Control passes frames unchanged) and the runner are
/// real WebSockets over loopback TCP; the session and the dialers are fakes that record what happened; time is a
/// FakeTimeProvider. The channel secrets are synthetic, as in the shared cases.</summary>
public sealed class ResumableChannelTests : IAsyncLifetime
{
    private const string MachineId = "i8AdfsWD1_s4V5Rk6lEhRg";
    private const string Audience = "rpa.example.com:443";
    private const string Nonce = "aa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2";
    private const string OpenNonce = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
    private const string ResumeNonce = "1f2e3d4c5b6a79889706b5c4d3e2f1001f2e3d4c5b6a79889706b5c4d3e2f100";
    private const string Channel1 = "8ab10da91324e43d5eb22c2e78e3b918";
    private const string Channel2 = "8ab10da91324e43d5eb22c2e78e3b919";
    private const string Secret = "rpa_ch_MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM";
    private const string OtherSecret = "rpa_ch_ERERERERERERERERERERERERERERERERERERERERERE";
    private const string Hello = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hello\",\"params\":{}}";
    private const string Answer = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocol\":1}}";
    private const string Next = "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"act\",\"params\":{}}";
    private const int MiB = 1024 * 1024;
    private static readonly Uri Service = new("https://rpa.example.com");
    private static readonly TimeSpan Ready = TimeSpan.FromSeconds(90);

    private readonly List<string> _events = [];
    private readonly List<IDisposable> _owned = [];
    private readonly RecordingLog _log = new();
    private readonly FakeTimeProvider _time = new(DateTimeOffset.Parse("2026-12-02T09:00:00Z", CultureInfo.InvariantCulture));

    public Task InitializeAsync() => Task.CompletedTask;

    public Task DisposeAsync()
    {
        lock (_owned)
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

    private void Own(IDisposable owned)
    {
        lock (_owned) _owned.Add(owned);
    }

    /// <summary>Two WebSockets joined over loopback TCP: the machine's end, and the far end with its TCP client. Near
    /// counts the bytes the machine's end reads from its connection.</summary>
    private async Task<(WebSocket Near, WebSocket Far, TcpClient FarClient, CountingStream NearReads)> Pair()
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
        var counted = new CountingStream(client.GetStream());
        var near = WebSocket.CreateFromStream(counted, isServer: false, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
        var far = WebSocket.CreateFromStream(server.GetStream(), isServer: true, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
        Own(near);
        Own(far);
        return (near, far, server, counted);
    }

    /// <summary>A stream that counts what is read from it.</summary>
    private sealed class CountingStream(Stream inner) : Stream
    {
        private long _read;

        public long BytesRead => Interlocked.Read(ref _read);

        public override bool CanRead => inner.CanRead;
        public override bool CanSeek => false;
        public override bool CanWrite => inner.CanWrite;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }

        public override int Read(byte[] buffer, int offset, int count) => Counted(inner.Read(buffer, offset, count));

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            Counted(await inner.ReadAsync(buffer, cancellationToken));

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        public override void Write(byte[] buffer, int offset, int count) => inner.Write(buffer, offset, count);

        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default) =>
            inner.WriteAsync(buffer, cancellationToken);

        public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            inner.WriteAsync(buffer, offset, count, cancellationToken);

        public override void Flush() => inner.Flush();

        public override Task FlushAsync(CancellationToken cancellationToken) => inner.FlushAsync(cancellationToken);

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();

        public override void SetLength(long value) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing) inner.Dispose();
            base.Dispose(disposing);
        }

        private int Counted(int n)
        {
            Interlocked.Add(ref _read, n);
            return n;
        }
    }

    /// <summary>The worker's end of one connection of the channel (through RPA Control, which passes frames as they
    /// are). MachineRead: what the machine's end has read of it.</summary>
    private sealed class Worker(WebSocket socket, TcpClient client, CountingStream machineReads)
    {
        public WebSocket Socket { get; } = socket;

        public long MachineRead => machineReads.BytesRead;

        public Task Send(byte[] frame) => Socket.SendAsync(frame, WebSocketMessageType.Binary, true, CancellationToken.None);

        /// <summary>The next whole message, read as a frame.</summary>
        public async Task<ResumableFrame> Frame()
        {
            var buffer = new byte[64 * 1024];
            var length = 0;
            while (true)
            {
                if (length == buffer.Length) Array.Resize(ref buffer, buffer.Length * 2);
                var r = await Socket.ReceiveAsync(buffer.AsMemory(length), CancellationToken.None).AsTask().WaitAsync(Patience.Limit);
                if (r.MessageType == WebSocketMessageType.Close) throw new IOException($"closed with {Socket.CloseStatus}");
                Assert.Equal(WebSocketMessageType.Binary, r.MessageType);
                length += r.Count;
                if (r.EndOfMessage) return ResumableFrames.Decode(buffer.AsMemory(0, length));
            }
        }

        /// <summary>Reads part of the next message (at most 64 KiB), and not its end.</summary>
        public async Task<int> Part()
        {
            var r = await Socket.ReceiveAsync(new byte[64 * 1024].AsMemory(), CancellationToken.None).AsTask().WaitAsync(Patience.Limit);
            Assert.False(r.EndOfMessage);
            return r.Count;
        }

        public async Task<WebSocketCloseStatus?> Closed()
        {
            var buffer = new byte[1024];
            while (true)
            {
                var r = await Socket.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(Patience.Limit);
                if (r.MessageType == WebSocketMessageType.Close) return r.CloseStatus;
            }
        }

        /// <summary>Reads frames until a data frame with seq (Ended false) or the connection's end, a close or a break
        /// (Ended true).</summary>
        public async Task<(List<ResumableFrame> Frames, bool Ended)> Until(uint seq)
        {
            var frames = new List<ResumableFrame>();
            try
            {
                while (true)
                {
                    var frame = await Frame();
                    frames.Add(frame);
                    if (frame is DataFrame data && data.Seq == seq) return (frames, false);
                }
            }
            catch (Exception e) when (e is WebSocketException or IOException)
            {
                return (frames, true);
            }
        }

        /// <summary>The connection breaks (a network fault, or the RPA Control replica that relayed it is gone).</summary>
        public void Drop()
        {
            Socket.Abort();
            client.Dispose();
        }
    }

    private sealed class FakeSession(ResumableChannelTests test) : IRunSession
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

        private sealed class Release(ResumableChannelTests test) : IDisposable
        {
            public void Dispose() => test.Event("release");
        }
    }

    private sealed class FakeControlDialer(ResumableChannelTests test) : IDataChannelDialer
    {
        public Channel<(DataChannelRequest Request, Worker Worker)> Opened { get; } = Channel.CreateUnbounded<(DataChannelRequest, Worker)>();

        public int Dials => Volatile.Read(ref _dials);
        private int _dials;
        private readonly List<DateTimeOffset> _dialed = [];

        /// <summary>Thrown by the next dials, one each.</summary>
        public Queue<Exception> Refusals { get; } = new();

        /// <summary>When set, every dial after the refusals throws this.</summary>
        public Exception? Fails { get; set; }

        /// <summary>When each dial began, on the test's clock.</summary>
        public IReadOnlyList<DateTimeOffset> Dialed { get { lock (_dialed) return _dialed.ToArray(); } }

        public async Task<WebSocket> ConnectAsync(DataChannelRequest request, CancellationToken ct)
        {
            Interlocked.Increment(ref _dials);
            lock (_dialed) _dialed.Add(test._time.GetUtcNow());
            test.Event("channel");
            Exception? refusal;
            lock (Refusals) refusal = Refusals.Count > 0 ? Refusals.Dequeue() : null;
            if (refusal is not null) throw refusal;
            if (Fails is { } failure) throw failure;
            var (near, far, client, reads) = await test.Pair();
            Opened.Writer.TryWrite((request, new Worker(far, client, reads)));
            return near;
        }
    }

    private sealed class FakeRunnerDialer(ResumableChannelTests test) : IRunnerDialer
    {
        public Channel<WebSocket> Runners { get; } = Channel.CreateUnbounded<WebSocket>();

        public int Dials => Volatile.Read(ref _dials);
        private int _dials;

        public async Task<WebSocket> ConnectAsync(TimeSpan ready, CancellationToken ct)
        {
            Interlocked.Increment(ref _dials);
            test.Event("runner");
            var (near, far, _, _) = await test.Pair();
            Runners.Writer.TryWrite(far);
            return near;
        }
    }

    private sealed record Rig(DataChannels Channels, FakeSession Session, FakeControlDialer Control, FakeRunnerDialer Runner);

    private sealed record Served(Rig Rig, Task Serve, Worker Worker, WebSocket Runner)
    {
        public DataChannels Channels => Rig.Channels;
    }

    private Rig Make()
    {
        var session = new FakeSession(this);
        var control = new FakeControlDialer(this);
        var runner = new FakeRunnerDialer(this);
        return new Rig(new DataChannels(control, session, runner, _log, _time, Ready, () => 0), session, control, runner);
    }

    private static ChannelOffer Offer() => new([ResumableFrames.Feature], true, Secret);

    private static DataChannelRequest Request(ChannelOffer? offer) =>
        new(new Uri($"https://rpa.example.com/v1/data/{Channel1}"), Channel1, $"RPA-Signature {MachineId} sig", offer);

    private static DataChannelRequest ResumeRequest(string channel = Channel1) =>
        new(new Uri($"https://rpa.example.com/v1/data/{channel}"), channel, $"RPA-Signature {MachineId} sig2");

    /// <summary>A resumable channel, open, with the bot user signed in and the runner reached.</summary>
    private async Task<Served> Open()
    {
        var rig = Make();
        rig.Session.Ready.SetResult();
        var serve = rig.Channels.ServeAsync(Request(Offer()), () => { }, CancellationToken.None);
        var (_, worker) = await Patience.Next(rig.Control.Opened.Reader);
        var runner = await Patience.Next(rig.Runner.Runners.Reader);
        return new Served(rig, serve, worker, runner);
    }

    /// <summary>RPA Control asks the machine to resume Channel1; the worker's connection sends its resume frame.</summary>
    private static async Task<Worker> Resume(Served s, long lastReceived, string secret = Secret)
    {
        _ = s.Channels.ResumeAsync(ResumeRequest(), CancellationToken.None);
        var (_, worker) = await Patience.Next(s.Rig.Control.Opened.Reader);
        await worker.Send(ResumableFrames.EncodeResume(lastReceived, secret));
        return worker;
    }

    private async Task Dropped()
    {
        await Wait.PollUntil(() => _log.Infos.Any(i => i.StartsWith($"The data channel {Channel1} dropped", StringComparison.Ordinal)));
        Assert.Contains(_log.Infos, i => i.StartsWith($"The data channel {Channel1} dropped", StringComparison.Ordinal));
    }

    private static byte[] Data(long seq, long ack, string text) => ResumableFrames.EncodeData(seq, ack, text);

    private static string Utf8(ReadOnlyMemory<byte> bytes) => Encoding.UTF8.GetString(bytes.Span);

    private static async Task<string> ReceiveText(WebSocket socket)
    {
        var buffer = new byte[64 * 1024];
        using var text = new MemoryStream();
        while (true)
        {
            var r = await socket.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(Patience.Limit);
            if (r.MessageType == WebSocketMessageType.Close) throw new IOException($"closed with {socket.CloseStatus}");
            Assert.Equal(WebSocketMessageType.Text, r.MessageType);
            text.Write(buffer, 0, r.Count);
            if (r.EndOfMessage) return Encoding.UTF8.GetString(text.ToArray());
        }
    }

    private static Task SendText(WebSocket socket, string text) =>
        socket.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, CancellationToken.None);

    private static async Task<WebSocketCloseStatus?> Closed(WebSocket socket)
    {
        var buffer = new byte[64 * 1024];
        while (true)
        {
            var r = await socket.ReceiveAsync(buffer, CancellationToken.None).WaitAsync(Patience.Limit);
            if (r.MessageType == WebSocketMessageType.Close) return r.CloseStatus;
        }
    }

    private static string RunBegin(long leaseMs) =>
        $"{{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"run.begin\",\"params\":{{\"runId\":\"r1\",\"leaseMs\":{leaseMs}}}}}";

    // ---- a drop and its resume

    [Fact]
    public async Task A_drop_mid_response_resumes_the_runner_sees_one_connection_and_the_worker_gets_each_message_once()
    {
        var s = await Open();
        await s.Worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(s.Runner));
        await SendText(s.Runner, Answer);
        var first = Assert.IsType<DataFrame>(await s.Worker.Frame());
        Assert.Equal((1u, 1u, true, Answer), (first.Seq, first.Ack, first.Text, Utf8(first.Payload)));

        // A 4 MiB answer: the worker has part of its frame when the connection breaks.
        var large = $"{{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{{\"text\":\"{new string('x', 4 * MiB)}\"}}}}";
        await SendText(s.Runner, large);
        Assert.True(await s.Worker.Part() > 0);
        s.Worker.Drop();
        await Dropped();

        var worker = await Resume(s, lastReceived: 1);
        Assert.Equal(1u, Assert.IsType<ResumedFrame>(await worker.Frame()).LastReceived);
        var again = Assert.IsType<DataFrame>(await worker.Frame());
        Assert.Equal((2u, true), (again.Seq, again.Text));
        Assert.Equal(large, Utf8(again.Payload));

        // The run goes on, on the same connection to the runner.
        await worker.Send(Data(2, 2, Next));
        Assert.Equal(Next, await ReceiveText(s.Runner));
        await SendText(s.Runner, Answer);
        Assert.Equal(3u, Assert.IsType<DataFrame>(await worker.Frame()).Seq);
        Assert.Equal(1, s.Rig.Runner.Dials);
        Assert.Equal(new[] { "hold", "channel", "ensure", "runner", "channel" }, Events());
        Assert.False(s.Serve.IsCompleted);
        Assert.Contains(_log.Infos, i => i == $"The data channel {Channel1} resumed: the worker had received 1 of the runner's messages, and 1 were sent again.");
    }

    [Fact]
    public async Task A_drop_during_a_48_MiB_file_answer_resumes_and_the_answer_arrives_once_and_whole()
    {
        var s = await Open();
        await s.Worker.Send(Data(1, 0, RunBegin(60_000)));
        Assert.Equal(RunBegin(60_000), await ReceiveText(s.Runner));
        const int Size = 48 * MiB;
        var file = new byte[Size];
        for (var i = 0; i < Size; i++) file[i] = (byte)('a' + i % 26);

        var sending = Task.Run(async () =>
        {
            for (var sent = 0; sent < Size; sent += MiB)
                await s.Runner.SendAsync(file.AsMemory(sent, MiB), WebSocketMessageType.Text, sent + MiB >= Size, CancellationToken.None);
        });
        Assert.True(await s.Worker.Part() > 0);
        s.Worker.Drop();
        await sending.WaitAsync(Patience.Limit);
        await Dropped();

        var worker = await Resume(s, lastReceived: 0);
        Assert.Equal(1u, Assert.IsType<ResumedFrame>(await worker.Frame()).LastReceived);
        var answer = Assert.IsType<DataFrame>(await worker.Frame());
        Assert.Equal((1u, 1u, true), (answer.Seq, answer.Ack, answer.Text));
        Assert.Equal(Size, answer.Payload.Length);
        Assert.Equal(SHA256.HashData(file), SHA256.HashData(answer.Payload.Span));

        await worker.Send(ResumableFrames.EncodeAck(1));
        await worker.Send(Data(2, 1, Next));
        Assert.Equal(Next, await ReceiveText(s.Runner));
        Assert.Equal(1, s.Rig.Runner.Dials);
    }

    [Fact]
    public async Task The_machine_leg_closing_drops_the_connection_and_the_channel_resumes_on_the_next_leg_signed_over_the_resumes_nonce()
    {
        using var key = new EcdsaMachineKey(ECDsa.Create(ECCurve.NamedCurves.nistP256), "software");
        var rig = Make();
        rig.Session.Ready.SetResult();
        var sockets = new FakeControlSockets();
        using var stop = new CancellationTokenSource();
        var connector = new ControlConnector(new ControlConnectorOptions(Service, MachineId, key.Sign, "0.3.0"), sockets, new FakeMachineStatus(),
            rig.Channels, _log, _time, () => 0);
        var run = connector.RunAsync(stop.Token);

        var leg = await Welcomed(sockets);
        var heartbeat = await leg.NextSent();
        Assert.Equal(new JsonArray("resumable-channel").ToJsonString(), heartbeat["features"]!.ToJsonString());
        leg.Push(new OpenChannel(Channel1, OpenNonce, Offer()).ToJsonNode());
        var (request, worker) = await Patience.Next(rig.Control.Opened.Reader);
        Assert.True(request.Offer!.Resumable);
        Assert.True(Signed(key, request, OpenNonce));
        var runner = await Patience.Next(rig.Runner.Runners.Reader);
        await worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(runner));

        // RPA Control's replica stops: the machine leg closes, and the data channel's connection with it.
        leg.Push(ControlReceive.Closed(1012, ""));
        await Dropped();
        Assert.Contains("(the machine leg closed)", _log.Infos.First(i => i.Contains("dropped", StringComparison.Ordinal)));
        var next = await Welcomed(sockets);
        var named = await next.NextSent();
        Assert.Equal(Channel1, named["channel"]!.GetValue<string>());
        Assert.True(named["busy"]!.GetValue<bool>());

        // Another open is ignored while the channel is held, and so is a resume for a channel it does not hold.
        next.Push(new OpenChannel(Channel2, OpenNonce, Offer()).ToJsonNode());
        next.Push(new ResumeChannel(Channel2, ResumeNonce).ToJsonNode());
        await next.Receiving(5);
        Assert.Equal(1, rig.Control.Dials);

        next.Push(new ResumeChannel(Channel1, ResumeNonce).ToJsonNode());
        var (again, resumedOn) = await Patience.Next(rig.Control.Opened.Reader);
        Assert.Equal(Channel1, again.Channel);
        Assert.Null(again.Offer);
        Assert.True(Signed(key, again, ResumeNonce));
        await resumedOn.Send(ResumableFrames.EncodeResume(0, Secret));
        Assert.Equal(1u, Assert.IsType<ResumedFrame>(await resumedOn.Frame()).LastReceived);
        await SendText(runner, Answer);
        Assert.Equal(Answer, Utf8(Assert.IsType<DataFrame>(await resumedOn.Frame()).Payload));
        Assert.Equal(1, rig.Runner.Dials);
        Assert.DoesNotContain("release", Events());

        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => run.WaitAsync(Patience.Limit));
    }

    // Answers the connector's next dial, challenges and welcomes it; the first heartbeat is the socket's next sent.
    private static async Task<FakeControlSocket> Welcomed(FakeControlSockets sockets)
    {
        var socket = sockets.Accept();
        await sockets.NextAttempt();
        socket.Push(new Challenge(Nonce).ToJsonNode());
        Assert.Equal("auth", (await socket.NextSent())["type"]!.GetValue<string>());
        socket.Push(new Welcome(MachineId, "bot-01", "finance").ToJsonNode());
        return socket;
    }

    private static bool Signed(EcdsaMachineKey key, DataChannelRequest request, string nonce)
    {
        var parts = request.Authorization.Split(' ');
        return parts is ["RPA-Signature", MachineId, var signature]
            && ControlSignatures.Verify(key.PublicKey, ControlSignatures.DataText(Audience, MachineId, request.Channel, nonce), signature);
    }

    // ---- refused resumes

    [Fact]
    public async Task A_resume_with_a_wrong_secret_is_refused_and_the_live_connection_goes_on()
    {
        var s = await Open();

        var intruder = await Resume(s, lastReceived: 0, OtherSecret);

        Assert.Equal(ResumableFrames.ResumeRefused, Assert.IsType<RefuseFrame>(await intruder.Frame()).Code);
        Assert.Equal(WebSocketCloseStatus.NormalClosure, await intruder.Closed());
        await s.Worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(s.Runner));
        await SendText(s.Runner, Answer);
        Assert.Equal(1u, Assert.IsType<DataFrame>(await s.Worker.Frame()).Seq);
        Assert.Contains(_log.Failures, f => f.Message == $"A resume of the data channel {Channel1} was refused (resume_refused); the channel is as it was.");
    }

    [Fact]
    public async Task Refused_resumes_change_nothing_and_a_later_resume_succeeds()
    {
        var s = await Open();
        await s.Worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(s.Runner));
        await SendText(s.Runner, Answer);
        Assert.Equal(1u, Assert.IsType<DataFrame>(await s.Worker.Frame()).Seq);
        // The worker acknowledges the answer with its next request: the runner has it, so the machine read the ack.
        await s.Worker.Send(Data(2, 1, Next));
        Assert.Equal(Next, await ReceiveText(s.Runner));
        s.Worker.Drop();
        await Dropped();

        // Above what the machine sent, below what the worker acknowledged, a wrong secret, a first frame that is not
        // resume: each refused on its own connection.
        foreach (var (lastReceived, secret, code) in new[] { (2L, Secret, "invalid_message"), (0L, Secret, "invalid_message"), (1L, OtherSecret, "resume_refused") })
        {
            var refused = await Resume(s, lastReceived, secret);
            Assert.Equal(code, Assert.IsType<RefuseFrame>(await refused.Frame()).Code);
            Assert.Equal(code == "invalid_message" ? (WebSocketCloseStatus)4400 : WebSocketCloseStatus.NormalClosure, await refused.Closed());
        }
        _ = s.Channels.ResumeAsync(ResumeRequest(), CancellationToken.None);
        var (_, wrongFirst) = await Patience.Next(s.Rig.Control.Opened.Reader);
        await wrongFirst.Send(ResumableFrames.EncodeAck(1));
        Assert.Equal("invalid_message", Assert.IsType<RefuseFrame>(await wrongFirst.Frame()).Code);

        var worker = await Resume(s, lastReceived: 1);
        Assert.Equal(2u, Assert.IsType<ResumedFrame>(await worker.Frame()).LastReceived);
        await SendText(s.Runner, Answer);
        var answer = Assert.IsType<DataFrame>(await worker.Frame());
        Assert.Equal((2u, 2u), (answer.Seq, answer.Ack));
        Assert.Equal(1, s.Rig.Runner.Dials);
    }

    [Fact]
    public async Task A_connection_for_a_resume_that_sends_nothing_is_closed_after_10_s_and_the_live_connection_goes_on()
    {
        var s = await Open();
        var start = _time.GetUtcNow();
        _ = s.Channels.ResumeAsync(ResumeRequest(), CancellationToken.None);
        var (_, silent) = await Patience.Next(s.Rig.Control.Opened.Reader);
        var ends = silent.Until(1);

        await Wait.AdvanceUntil(_time, () => ends.IsCompleted, TimeSpan.FromSeconds(1), tries: 30);

        Assert.True((await ends.WaitAsync(Patience.Limit)).Ended);
        Assert.True(_time.GetUtcNow() - start >= TimeSpan.FromSeconds(10));
        Assert.Contains(_log.Failures, f => f.Message ==
            $"A connection for a resume of the data channel {Channel1} was closed: the worker's resume did not come within 10 s. The channel is as it was.");
        await s.Worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(s.Runner));
        await SendText(s.Runner, Answer);
        Assert.Equal(1u, Assert.IsType<DataFrame>(await s.Worker.Frame()).Seq);
        Assert.Equal(Channel1, s.Channels.HeldChannel);
    }

    // ---- a connection that reaches the replica that does not lead (503 not_leader) is opened again

    private int Retries() => _log.Infos.Count(i => i.StartsWith($"RPA Control answered the data channel {Channel1} with HTTP 503", StringComparison.Ordinal));

    [Fact]
    public async Task A_resumable_open_answered_503_is_opened_again_250_ms_later_and_served()
    {
        var rig = Make();
        rig.Session.Ready.SetResult();
        rig.Control.Refusals.Enqueue(new DataChannelRefusedException(503));

        var serve = rig.Channels.ServeAsync(Request(Offer()), () => { }, CancellationToken.None);
        await Wait.PollUntil(() => Retries() == 1);
        _time.Advance(TimeSpan.FromMilliseconds(249));
        Assert.Equal(1, rig.Control.Dials);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        var (_, worker) = await Patience.Next(rig.Control.Opened.Reader);
        var runner = await Patience.Next(rig.Runner.Runners.Reader);

        Assert.Equal(TimeSpan.FromMilliseconds(250), rig.Control.Dialed[1] - rig.Control.Dialed[0]);
        await worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(runner));
        Assert.Empty(_log.Failures);
        Assert.False(serve.IsCompleted);
    }

    [Fact]
    public async Task A_resume_answered_503_is_opened_again_250_ms_later_and_the_channel_resumes()
    {
        var s = await Open();
        s.Worker.Drop();
        await Dropped();
        s.Rig.Control.Refusals.Enqueue(new DataChannelRefusedException(503));
        s.Rig.Control.Refusals.Enqueue(new DataChannelRefusedException(503));

        var resuming = s.Channels.ResumeAsync(ResumeRequest(), CancellationToken.None);
        await Wait.PollUntil(() => Retries() == 1);
        _time.Advance(TimeSpan.FromMilliseconds(250));
        await Wait.PollUntil(() => Retries() == 2);
        _time.Advance(TimeSpan.FromMilliseconds(250));
        var (_, worker) = await Patience.Next(s.Rig.Control.Opened.Reader);
        await worker.Send(ResumableFrames.EncodeResume(0, Secret));

        Assert.Equal(0u, Assert.IsType<ResumedFrame>(await worker.Frame()).LastReceived);
        var dialed = s.Rig.Control.Dialed;
        Assert.Equal(4, dialed.Count);
        Assert.Equal(TimeSpan.FromMilliseconds(250), dialed[2] - dialed[1]);
        Assert.Equal(TimeSpan.FromMilliseconds(250), dialed[3] - dialed[2]);
        await worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(s.Runner));
        Assert.Empty(_log.Failures);
        Assert.False(resuming.IsCompleted);
    }

    [Fact]
    public async Task A_resume_answered_503_until_its_10_s_are_over_is_logged_and_the_channel_waits_on()
    {
        var s = await Open();
        s.Worker.Drop();
        await Dropped();
        s.Rig.Control.Fails = new DataChannelRefusedException(503);

        var resuming = s.Channels.ResumeAsync(ResumeRequest(), CancellationToken.None);
        for (var i = 1; i < 40; i++)
        {
            await Wait.PollUntil(() => Retries() == i);
            _time.Advance(TimeSpan.FromMilliseconds(250));
        }
        await resuming.WaitAsync(Patience.Limit);

        Assert.Equal(1 + 40, s.Rig.Control.Dials);
        Assert.Equal($"The data channel {Channel1} was not opened again for a resume: RPA Control answered HTTP 503 to all 40 attempts within 10 s of the resume (no replica it reached leads).",
            Assert.Single(_log.Failures).Message);
        Assert.Equal(Channel1, s.Channels.HeldChannel);

        // A later resume still succeeds.
        s.Rig.Control.Fails = null;
        var worker = await Resume(s, lastReceived: 0);
        Assert.IsType<ResumedFrame>(await worker.Frame());
    }

    [Fact]
    public async Task A_stop_while_a_resume_waits_to_open_again_ends_it_at_once()
    {
        var s = await Open();
        s.Worker.Drop();
        await Dropped();
        s.Rig.Control.Fails = new DataChannelRefusedException(503);
        using var leg = new CancellationTokenSource();

        var resuming = s.Channels.ResumeAsync(ResumeRequest(), leg.Token);
        await Wait.PollUntil(() => Retries() == 1);
        leg.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => resuming.WaitAsync(Patience.Limit));
        Assert.Equal(2, s.Rig.Control.Dials);
        Assert.Empty(_log.Failures);
        Assert.Equal(Channel1, s.Channels.HeldChannel);
    }

    [Fact]
    public async Task A_first_frame_larger_than_a_resume_is_refused_before_the_machine_reads_it_and_the_live_connection_goes_on()
    {
        var s = await Open();
        _ = s.Channels.ResumeAsync(ResumeRequest(), CancellationToken.None);
        var (_, large) = await Patience.Next(s.Rig.Control.Opened.Reader);

        // Whether this send completes depends on how much the system buffers between them; what counts is what the
        // machine reads of it.
        var sending = large.Socket.SendAsync(new byte[64 * MiB], WebSocketMessageType.Binary, true, CancellationToken.None);
        _ = sending.ContinueWith(t => _ = t.Exception, TaskScheduler.Default);

        await Wait.PollUntil(() => _log.Failures.Count > 0);
        Assert.Equal($"A resume of the data channel {Channel1} was refused (invalid_message); the channel is as it was.", Assert.Single(_log.Failures).Message);
        Assert.True(large.MachineRead < MiB, $"The machine read {large.MachineRead} bytes of the first frame.");
        await s.Worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(s.Runner));
        await SendText(s.Runner, Answer);
        Assert.Equal(1u, Assert.IsType<DataFrame>(await s.Worker.Frame()).Seq);
    }

    [Fact]
    public async Task A_resume_while_the_earlier_connection_is_still_open_closes_it_and_nothing_arrives_twice()
    {
        var s = await Open();
        await s.Worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(s.Runner));
        await SendText(s.Runner, Answer);
        Assert.Equal(1u, Assert.IsType<DataFrame>(await s.Worker.Frame()).Seq);

        // The worker saw its connection drop; the machine did not.
        var worker = await Resume(s, lastReceived: 1);

        Assert.Equal(1u, Assert.IsType<ResumedFrame>(await worker.Frame()).LastReceived);
        var earlier = await s.Worker.Until(2).WaitAsync(Patience.Limit);
        Assert.True(earlier.Ended);
        Assert.Empty(earlier.Frames);
        await SendText(s.Runner, Next);
        var next = Assert.IsType<DataFrame>(await worker.Frame());
        Assert.Equal((2u, Next), (next.Seq, Utf8(next.Payload)));
        // The worker's request sent again is a duplicate: acknowledged, and not handed to the runner again.
        await worker.Send(Data(1, 2, Hello));
        Assert.Equal(1u, Assert.IsType<AckFrame>(await worker.Frame()).Ack);
        await worker.Send(Data(2, 2, Next));
        Assert.Equal(Next, await ReceiveText(s.Runner));
        Assert.DoesNotContain(_log.Infos, i => i.Contains("dropped", StringComparison.Ordinal));
        Assert.Equal(1, s.Rig.Runner.Dials);
    }

    [Fact]
    public async Task Two_resumes_accepted_one_after_the_other_close_the_first_and_the_channel_runs_on_the_second()
    {
        var s = await Open();
        await s.Worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(s.Runner));
        await SendText(s.Runner, Answer);
        Assert.Equal(1u, Assert.IsType<DataFrame>(await s.Worker.Frame()).Seq);
        s.Worker.Drop();
        await Dropped();

        // Two connections for a resume, both valid, the second before the first's reader has read anything.
        _ = s.Channels.ResumeAsync(ResumeRequest(), CancellationToken.None);
        var (_, a) = await Patience.Next(s.Rig.Control.Opened.Reader);
        _ = s.Channels.ResumeAsync(ResumeRequest(), CancellationToken.None);
        var (_, b) = await Patience.Next(s.Rig.Control.Opened.Reader);
        var readA = a.Until(2);
        var readB = b.Until(2);
        await Task.WhenAll(a.Send(ResumableFrames.EncodeResume(1, Secret)), b.Send(ResumableFrames.EncodeResume(1, Secret)));

        // The one accepted first is closed when the other is accepted.
        var first = await (await Task.WhenAny(readA, readB)).WaitAsync(Patience.Limit);
        Assert.True(first.Ended);
        var (winner, read) = readA.IsCompleted ? (b, readB) : (a, readA);
        await SendText(s.Runner, Next);
        var won = await read.WaitAsync(Patience.Limit);

        Assert.False(won.Ended);
        Assert.Single(won.Frames.OfType<DataFrame>());
        Assert.Equal(Next, Utf8(((DataFrame)won.Frames[^1]).Payload));
        Assert.DoesNotContain(first.Frames, f => f is DataFrame);
        await winner.Send(Data(2, 2, Next));
        Assert.Equal(Next, await ReceiveText(s.Runner));
        Assert.Equal(1, s.Rig.Runner.Dials);
    }

    [Fact]
    public async Task A_resume_for_a_channel_the_machine_does_not_hold_is_ignored()
    {
        var rig = Make();
        await rig.Channels.ResumeAsync(ResumeRequest(), CancellationToken.None).WaitAsync(Patience.Limit);
        Assert.Null(rig.Channels.HeldChannel);

        var s = await Open();
        await s.Channels.ResumeAsync(ResumeRequest(Channel2), CancellationToken.None).WaitAsync(Patience.Limit);

        Assert.Equal(Channel1, s.Channels.HeldChannel);
        Assert.Equal(0, rig.Control.Dials);
        Assert.Equal(1, s.Rig.Control.Dials);
    }

    // ---- the window and the cap

    [Fact]
    public async Task Before_run_begin_the_window_is_60_s_from_the_open_with_the_session_held_then_the_runner_is_closed()
    {
        var s = await Open();
        s.Worker.Drop();
        await Dropped();

        _time.Advance(TimeSpan.FromMilliseconds(59_999));
        Assert.Equal(Channel1, s.Channels.HeldChannel);
        Assert.DoesNotContain("release", Events());
        Assert.False(s.Serve.IsCompleted);
        _time.Advance(TimeSpan.FromMilliseconds(1));

        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await Closed(s.Runner));
        await s.Serve.WaitAsync(Patience.Limit);
        Assert.Equal("release", Events()[^1]);
        Assert.Null(s.Channels.HeldChannel);
        Assert.False(s.Channels.Busy);
        Assert.Contains(_log.Failures, f => f.Message ==
            $"The data channel {Channel1} was not resumed while the runner held its run. The RPA Supervisor closed the runner's connection and ended the channel.");

        // Gone: a resume now is not opened.
        await s.Channels.ResumeAsync(ResumeRequest(), CancellationToken.None).WaitAsync(Patience.Limit);
        Assert.Equal(1, s.Rig.Control.Dials);
    }

    [Fact]
    public async Task The_window_is_the_runs_lease_from_the_last_message_and_the_session_is_held_through_it()
    {
        var s = await Open();
        await s.Worker.Send(Data(1, 0, RunBegin(120_000)));
        Assert.Equal(RunBegin(120_000), await ReceiveText(s.Runner));
        _time.Advance(TimeSpan.FromSeconds(10));
        s.Worker.Drop();
        await Dropped();

        // The lease counts from run.begin, the last message, not from the drop.
        _time.Advance(TimeSpan.FromMilliseconds(109_999));
        Assert.Equal(Channel1, s.Channels.HeldChannel);
        Assert.DoesNotContain("release", Events());
        _time.Advance(TimeSpan.FromMilliseconds(1));

        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await Closed(s.Runner));
        await s.Serve.WaitAsync(Patience.Limit);
        Assert.Equal("release", Events()[^1]);
    }

    [Fact]
    public async Task Past_80_MiB_while_down_the_channel_ends_and_the_runner_is_closed()
    {
        var s = await Open();
        await s.Worker.Send(Data(1, 0, RunBegin(600_000)));
        Assert.Equal(RunBegin(600_000), await ReceiveText(s.Runner));
        s.Worker.Drop();
        await Dropped();

        // The machine goes on reading the runner's answers and keeps them for the resume: 90 MiB is over the cap.
        var answer = new byte[30 * MiB];
        var sending = Task.Run(async () =>
        {
            for (var i = 0; i < 3; i++) await s.Runner.SendAsync(answer, WebSocketMessageType.Binary, true, CancellationToken.None);
        });

        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await Closed(s.Runner));
        await sending.WaitAsync(Patience.Limit);
        await s.Serve.WaitAsync(Patience.Limit);
        Assert.Null(s.Channels.HeldChannel);
        Assert.Equal("release", Events()[^1]);
        Assert.Contains(_log.Failures, f => f.Message.StartsWith($"The data channel {Channel1} ended: while it was down", StringComparison.Ordinal)
            && f.Message.Contains("80 MiB", StringComparison.Ordinal));
    }

    // ---- frames, acks and the end

    [Fact]
    public async Task Acks_go_within_1_s_at_once_from_1_MiB_or_for_a_duplicate_and_each_seq_reaches_the_runner_once()
    {
        var s = await Open();
        await s.Worker.Send(Data(1, 0, Hello));
        Assert.Equal(Hello, await ReceiveText(s.Runner));
        // The answer carries the ack: no ack frame went before it.
        await SendText(s.Runner, Answer);
        var answer = Assert.IsType<DataFrame>(await s.Worker.Frame());
        Assert.Equal((1u, 1u), (answer.Seq, answer.Ack));

        await s.Worker.Send(Data(2, 1, Next));
        Assert.Equal(Next, await ReceiveText(s.Runner));
        _time.Advance(TimeSpan.FromMilliseconds(ResumableFrames.AckDelayMs));
        Assert.Equal(2u, Assert.IsType<AckFrame>(await s.Worker.Frame()).Ack);

        var large = $"\"{new string('y', MiB)}\"";
        await s.Worker.Send(Data(3, 1, large));
        Assert.Equal(3u, Assert.IsType<AckFrame>(await s.Worker.Frame()).Ack);
        Assert.Equal(large, await ReceiveText(s.Runner));

        // Sent again: dropped, and acknowledged at once.
        await s.Worker.Send(Data(3, 1, large));
        Assert.Equal(3u, Assert.IsType<AckFrame>(await s.Worker.Frame()).Ack);
        await s.Worker.Send(Data(4, 1, Hello));
        Assert.Equal(Hello, await ReceiveText(s.Runner));
    }

    [Fact]
    public async Task When_the_runner_closes_and_the_worker_acknowledged_everything_the_machine_sends_end()
    {
        var s = await Open();
        await SendText(s.Runner, Answer);
        Assert.Equal(1u, Assert.IsType<DataFrame>(await s.Worker.Frame()).Seq);
        await s.Runner.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None);

        await s.Worker.Send(ResumableFrames.EncodeAck(1));

        Assert.IsType<EndFrame>(await s.Worker.Frame());
        Assert.Equal(WebSocketCloseStatus.NormalClosure, await s.Worker.Closed());
        await s.Serve.WaitAsync(Patience.Limit);
        Assert.Null(s.Channels.HeldChannel);
        Assert.Equal("release", Events()[^1]);
    }

    [Fact]
    public async Task The_workers_end_closes_the_runner_and_ends_the_channel()
    {
        var s = await Open();

        await s.Worker.Send(ResumableFrames.EncodeEnd());

        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await Closed(s.Runner));
        await s.Serve.WaitAsync(Patience.Limit);
        Assert.Null(s.Channels.HeldChannel);
        Assert.Contains($"The data channel {Channel1} closed; its run ended.", _log.Infos);
    }

    [Fact]
    public async Task A_text_message_on_a_resumable_channel_is_refused_and_the_channel_ends()
    {
        var s = await Open();

        await SendText(s.Worker.Socket, Hello);

        Assert.Equal("invalid_message", Assert.IsType<RefuseFrame>(await s.Worker.Frame()).Code);
        Assert.Equal((WebSocketCloseStatus)4400, await s.Worker.Closed());
        Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await Closed(s.Runner));
        await s.Serve.WaitAsync(Patience.Limit);
    }

    // ---- without the feature

    [Fact]
    public async Task An_open_without_channelFeatures_runs_byte_for_byte_as_before()
    {
        var open = ControlMessages.ParseServiceMessage($"{{\"type\":\"open\",\"channel\":\"{Channel1}\",\"nonce\":\"{OpenNonce}\"}}");
        Assert.Null(Assert.IsType<OpenChannel>(open).Offer);
        var other = ControlMessages.ParseServiceMessage($"{{\"type\":\"open\",\"channel\":\"{Channel1}\",\"nonce\":\"{OpenNonce}\",\"channelFeatures\":[\"later-thing\"]}}");
        Assert.False(Assert.IsType<OpenChannel>(other).Offer!.Resumable);
        var bad = Assert.Throws<ControlProtocolException>(() => ControlMessages.ParseServiceMessage(
            $"{{\"type\":\"open\",\"channel\":\"{Channel1}\",\"nonce\":\"{OpenNonce}\",\"channelFeatures\":[\"resumable-channel\"]}}"));
        Assert.Equal(("invalid_message", "channelSecret"), (bad.Code, bad.Field));

        foreach (var offer in new[] { null, ((OpenChannel)other).Offer })
        {
            var rig = Make();
            rig.Session.Ready.SetResult();
            var serve = rig.Channels.ServeAsync(Request(offer), () => { }, CancellationToken.None);
            var (_, worker) = await Patience.Next(rig.Control.Opened.Reader);
            var runner = await Patience.Next(rig.Runner.Runners.Reader);

            await SendText(worker.Socket, Hello);
            Assert.Equal(Hello, await ReceiveText(runner));
            await SendText(runner, Answer);
            Assert.Equal(Answer, await ReceiveText(worker.Socket));
            Assert.Null(rig.Channels.HeldChannel);

            // The run ends with the data channel, as before.
            worker.Drop();
            Assert.Equal(WebSocketCloseStatus.EndpointUnavailable, await Closed(runner));
            await serve.WaitAsync(Patience.Limit);
        }
    }

    // ---- the secret

    [Fact]
    public async Task The_channel_secret_is_in_no_log_line_and_in_nothing_printed()
    {
        var s = await Open();
        await Resume(s, lastReceived: 0, OtherSecret);
        await Wait.PollUntil(() => _log.Failures.Count > 0);
        s.Worker.Drop();
        await Dropped();
        var worker = await Resume(s, lastReceived: 0);
        Assert.IsType<ResumedFrame>(await worker.Frame());
        worker.Drop();
        await Wait.PollUntil(() => _log.Infos.Count(i => i.Contains("dropped", StringComparison.Ordinal)) >= 2);
        _time.Advance(TimeSpan.FromSeconds(60));
        await s.Serve.WaitAsync(Patience.Limit);

        var lines = _log.Infos.Concat(_log.Failures.Select(f => f.Message)).ToArray();
        Assert.True(lines.Length >= 5, string.Join("\n", lines));
        Assert.DoesNotContain(lines, l => l.Contains("rpa_ch_", StringComparison.Ordinal));
        Assert.DoesNotContain("rpa_ch_", Request(Offer()).ToString());
        Assert.DoesNotContain("rpa_ch_", new OpenChannel(Channel1, OpenNonce, Offer()).ToString());
        Assert.DoesNotContain("rpa_ch_", ResumableFrames.Decode(ResumableFrames.EncodeResume(0, Secret)).ToString());
    }
}
