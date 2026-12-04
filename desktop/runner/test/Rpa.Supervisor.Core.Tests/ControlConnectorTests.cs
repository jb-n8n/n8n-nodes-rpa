using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using Microsoft.Extensions.Time.Testing;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The connector's machine leg against an RPA Control in memory (FakeControlSockets): the order of messages,
/// heartbeats, silence, and what it does after each end (ControlReconnect, Backoff). Time is a FakeTimeProvider and
/// the jitter a fixed number, so every wait is exact.</summary>
public sealed class ControlConnectorTests : IAsyncLifetime
{
    private const string MachineId = "i8AdfsWD1_s4V5Rk6lEhRg";
    private const string Audience = "rpa.example.com:443";
    private const string Nonce = "aa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2";
    private const string OpenNonce = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
    private const string Channel1 = "8ab10da91324e43d5eb22c2e78e3b918";
    private static readonly Uri Service = new("https://rpa.example.com");
    private static readonly string PolicyHash = new('5', 64);

    private readonly FakeTimeProvider _time = new(DateTimeOffset.Parse("2026-12-02T09:00:00Z", CultureInfo.InvariantCulture));
    private readonly FakeControlSockets _sockets = new();
    private readonly FakeMachineStatus _status = new();
    private readonly FakeDataChannels _channels = new();
    private readonly RecordingLog _log = new();
    private readonly ECDsa _key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    private readonly Channel<ConnectorRetry> _retries = Channel.CreateUnbounded<ConnectorRetry>();
    private readonly CancellationTokenSource _stop = new();
    private readonly List<string> _signatures = [];
    private readonly Queue<double> _randoms = new();
    private Task? _run;
    // When set, the machine key fails to sign with it.
    private Exception? _signFailure;

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        _stop.Cancel();
        if (_run is not null)
        {
            try
            {
                await _run.WaitAsync(Patience.Limit);
            }
            catch (OperationCanceledException)
            {
            }
        }
        _key.Dispose();
    }

    private string Sign(string text)
    {
        if (_signFailure is { } failure) throw failure;
        var signature = ControlSignatures.Sign(_key, text);
        lock (_signatures) _signatures.Add(signature);
        return signature;
    }

    private ControlConnectorOptions Options(IReadOnlyList<string>? features = null) => new(Service, MachineId, Sign, "0.3.0", features);

    // The random source: the queued numbers, then 0.5.
    private double Random() => _randoms.Count > 0 ? _randoms.Dequeue() : 0.5;

    /// <summary>Starts the connector. firstDial is the random number of the wait before the first dial (0: none); the
    /// numbers a test queued before go to the backoff after it.</summary>
    private ControlConnector Start(IReadOnlyList<string>? features = null, bool withChannels = true, double firstDial = 0)
    {
        var queued = _randoms.ToArray();
        _randoms.Clear();
        _randoms.Enqueue(firstDial);
        foreach (var r in queued) _randoms.Enqueue(r);
        var connector = new ControlConnector(Options(features), _sockets, _status, withChannels ? _channels : null, _log, _time, Random);
        connector.Reconnecting += r => _retries.Writer.TryWrite(r);
        _run = connector.RunAsync(_stop.Token);
        return connector;
    }

    private Task<ConnectorRetry> NextRetry() => Patience.Next(_retries.Reader);

    /// <summary>The next connect: answered, challenged, welcomed. Returns the socket and the first heartbeat; the socket's
    /// third receive is the one waiting then.</summary>
    private async Task<(FakeControlSocket Socket, JsonObject Heartbeat)> Welcomed()
    {
        var socket = _sockets.Accept();
        await _sockets.NextAttempt();
        socket.Push(new Challenge(Nonce).ToJsonNode());
        Assert.Equal("auth", Type(await socket.NextSent()));
        socket.Push(new Welcome(MachineId, "bot-01", "finance").ToJsonNode());
        var heartbeat = await socket.NextSent();
        Assert.Equal("heartbeat", Type(heartbeat));
        return (socket, heartbeat);
    }

    private static string Type(JsonObject message) => message["type"]!.GetValue<string>();

    // ---- the order of messages

    [Fact]
    public void A_service_URL_without_an_audience_or_a_malformed_machine_id_is_refused()
    {
        ControlConnector Make(ControlConnectorOptions options) => new(options, _sockets, _status, null, _log, _time, Random);

        Assert.Equal("audience", Assert.Throws<ControlProtocolException>(() => Make(Options() with { Service = new Uri("http://rpa.example.com") })).Field);
        Assert.Equal("audience", Assert.Throws<ControlProtocolException>(() => Make(Options() with { Service = new Uri("https://user@rpa.example.com") })).Field);
        Assert.Equal("machineId", Assert.Throws<ControlProtocolException>(() => Make(Options() with { MachineId = "id with spaces" })).Field);
        Assert.Equal("version", Assert.Throws<ControlProtocolException>(() => Make(Options() with { Version = "0.3" })).Field);
        Assert.Equal("features", Assert.Throws<ControlProtocolException>(() => Make(Options(["resume_v2"]))).Field);
    }

    [Fact]
    public async Task Before_welcome_the_machine_sends_exactly_one_auth_signed_for_the_audience()
    {
        Start();
        var socket = _sockets.Accept();
        var (url, headers) = await _sockets.NextAttempt();
        Assert.Equal(new Uri("https://rpa.example.com/v1/machine"), url);
        Assert.Empty(headers);

        // Before the challenge: revoked, welcome, open and a type it does not know are ignored.
        socket.Push(new Revoked().ToJsonNode());
        socket.Push(new Welcome(MachineId, "bot-01", "finance").ToJsonNode());
        socket.Push(new OpenChannel(Channel1, OpenNonce).ToJsonNode());
        socket.Push(new JsonObject { ["type"] = "later" });
        socket.Push(new Challenge(Nonce).ToJsonNode());
        var auth = await socket.NextSent();
        Assert.Equal(["type", "machineId", "signature"], auth.Select(p => p.Key));
        Assert.Equal(MachineId, auth["machineId"]!.GetValue<string>());
        Assert.True(ControlSignatures.Verify(ControlSignatures.PublicKeyText(_key), ControlSignatures.MachineText(Audience, MachineId, Nonce),
            auth["signature"]!.GetValue<string>()));

        // Between the auth and welcome: open and resume are ignored.
        socket.Push(new OpenChannel(Channel1, OpenNonce).ToJsonNode());
        socket.Push(new ResumeChannel(Channel1, OpenNonce).ToJsonNode());
        socket.Push(new Welcome(MachineId, "bot-01", "finance").ToJsonNode());
        Assert.Equal("heartbeat", Type(await socket.NextSent()));
        Assert.Equal(2, socket.Sent.Count);
        Assert.False(_channels.TryNext(out _));
        Assert.False(_run!.IsCompleted);
        Assert.Contains(_log.Infos, i => i.Contains("connected to RPA Control at rpa.example.com:443 as bot-01 in pool finance"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_second_challenge_closes_the_leg_with_invalid_message(bool afterWelcome)
    {
        Start();
        FakeControlSocket socket;
        if (afterWelcome)
        {
            (socket, _) = await Welcomed();
        }
        else
        {
            socket = _sockets.Accept();
            socket.Push(new Challenge(Nonce).ToJsonNode());
            await socket.NextSent();
        }

        socket.Push(new Challenge(Nonce).ToJsonNode());

        Assert.Equal((4400, "invalid_message"), await socket.Closed());
        Assert.Equal(ControlReconnect.Retry, (await NextRetry()).Action);
        Assert.Single(socket.Sent, s => s.Contains("\"auth\""));
    }

    [Fact]
    public async Task A_welcome_for_another_machine_id_closes_the_leg_with_invalid_message()
    {
        Start();
        var socket = _sockets.Accept();
        socket.Push(new Challenge(Nonce).ToJsonNode());
        await socket.NextSent();

        socket.Push(new Welcome("another-machine", "bot-01", "finance").ToJsonNode());

        Assert.Equal((4400, "invalid_message"), await socket.Closed());
        Assert.Equal(ControlReconnect.Retry, (await NextRetry()).Action);
        Assert.Single(socket.Sent);
    }

    [Fact]
    public async Task A_challenge_the_machine_key_does_not_sign_closes_with_1011_and_retries_naming_only_the_exception_type()
    {
        const string Planted = "rpa_ck_IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI";
        _signFailure = new CryptographicException($"the key store said {Planted}");
        Start();
        var socket = _sockets.Accept();
        await _sockets.NextAttempt();

        socket.Push(new Challenge(Nonce).ToJsonNode());

        Assert.Equal((1011, ""), await socket.Closed());
        var retry = await NextRetry();
        Assert.Equal(ControlReconnect.Retry, retry.Action);
        Assert.Equal(TimeSpan.FromMilliseconds(500), retry.Delay);
        Assert.Contains("the machine key did not sign the challenge (CryptographicException)", retry.Reason);
        Assert.Empty(socket.Sent);
        Assert.Contains(_log.Failures, f => f.Message.Contains("(CryptographicException)"));
        Assert.DoesNotContain(_log.Failures, f => f.Message.Contains(Planted) || f.Message.Contains("key store"));

        _signFailure = null;
        _time.Advance(retry.Delay);
        await Welcomed();
    }

    [Fact]
    public async Task A_second_welcome_is_ignored()
    {
        Start();
        var (socket, _) = await Welcomed();

        socket.Push(new Welcome(MachineId, "bot-02", "other").ToJsonNode());
        socket.Push(ControlReceive.Ping);
        await socket.Receiving(5);

        Assert.Null(socket.Close);
        Assert.Equal(2, socket.Sent.Count);
        Assert.Single(_log.Infos, i => i.Contains("connected to RPA Control"));
    }

    [Theory]
    [InlineData("not json")]
    [InlineData("{\"type\":\"open\",\"channel\":\"not-a-channel\",\"nonce\":\"aa\"}")]
    [InlineData("{\"type\":\"welcome\",\"machineId\":\"i8AdfsWD1_s4V5Rk6lEhRg\",\"name\":\"bot-01\",\"pool\":\"finance\",\"features\":[\"resume_v2\"]}")]
    [InlineData(null)]
    public async Task A_message_that_does_not_parse_closes_the_leg_with_invalid_message(string? text)
    {
        Start();
        var (socket, _) = await Welcomed();

        socket.Push(text is null ? ControlReceive.Binary : ControlReceive.OfText(text));

        Assert.Equal((4400, "invalid_message"), await socket.Closed());
        Assert.Equal(ControlReconnect.Retry, (await NextRetry()).Action);
    }

    [Fact]
    public async Task Resume_and_a_type_it_does_not_know_are_ignored_after_welcome()
    {
        Start();
        var (socket, _) = await Welcomed();

        socket.Push(new ResumeChannel(Channel1, OpenNonce).ToJsonNode());
        socket.Push(new JsonObject { ["type"] = "later", ["anything"] = 1 });
        socket.Push(ControlReceive.Ping);
        await socket.Receiving(6);

        Assert.Null(socket.Close);
        Assert.False(_channels.TryNext(out _));
    }

    [Fact]
    public async Task Messages_are_taken_up_to_4096_bytes_before_welcome_and_up_to_1_MiB_after()
    {
        Start();
        var (socket, _) = await Welcomed();
        socket.Push(ControlReceive.Ping);
        socket.Push(ControlReceive.Closed(1001, ""));
        await NextRetry();

        Assert.Equal([4096, 4096, 1024 * 1024, 1024 * 1024], socket.Limits);
    }

    // ---- parked: nothing RPA Control sends stops the machine for good

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Revoked_after_the_auth_closes_the_leg_with_1000_and_parks_the_machine_until_the_next_welcome(bool afterWelcome)
    {
        var connector = Start();
        FakeControlSocket socket;
        if (afterWelcome)
        {
            (socket, _) = await Welcomed();
        }
        else
        {
            socket = _sockets.Accept();
            socket.Push(new Challenge(Nonce).ToJsonNode());
            await socket.NextSent();
        }

        socket.Push(new Revoked().ToJsonNode());

        // 60 minutes plus half of the random part at the default random 0.5.
        var retry = await NextRetry();
        Assert.Equal(ControlReconnect.Parked, retry.Action);
        Assert.Equal(TimeSpan.FromMilliseconds(4_500_000), retry.Delay);
        Assert.Equal((1000, ""), socket.Close);
        var told = _time.GetUtcNow();
        Assert.Equal(new ConnectorParked(ControlErrors.MachineRevoked, told, told + retry.Delay), connector.Parked);
        Assert.Contains(_log.Failures, f => f.Message.Contains("says this machine is revoked") && f.Message.Contains("parked: it keeps its key and asks again in 4500000 ms"));
        Assert.False(_run!.IsCompleted);

        _time.Advance(TimeSpan.FromMilliseconds(4_499_999));
        Assert.Equal(1, _sockets.Attempts);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        await Welcomed();

        Assert.Null(connector.Parked);
        Assert.Contains(_log.Infos, i => i.Contains("no longer parked (machine_revoked)"));
    }

    [Theory]
    [InlineData(4410, "machine_revoked", "machine_revoked")]
    [InlineData(4410, "", "machine_revoked")]
    [InlineData(4404, "machine_released", "machine_released")]
    [InlineData(4404, "", "machine_released")]
    [InlineData(1000, "machine_revoked", "machine_revoked")]
    public async Task A_close_that_says_revoked_or_released_after_the_auth_parks_the_machine(int closeCode, string reason, string parkedWith)
    {
        var connector = Start();
        var socket = _sockets.Accept();
        socket.Push(new Challenge(Nonce).ToJsonNode());
        await socket.NextSent();

        socket.Push(ControlReceive.Closed(closeCode, reason));

        var retry = await NextRetry();
        Assert.Equal(ControlReconnect.Parked, retry.Action);
        Assert.Equal(TimeSpan.FromMilliseconds(4_500_000), retry.Delay);
        Assert.Equal(parkedWith, connector.Parked?.Code);
        Assert.Equal(1, _sockets.Attempts);

        // Told again on the next leg, it stays parked and waits as long again.
        _time.Advance(retry.Delay);
        socket = _sockets.Accept();
        await _sockets.NextAttempt();
        socket.Push(new Challenge(Nonce).ToJsonNode());
        await socket.NextSent();
        socket.Push(ControlReceive.Closed(closeCode, reason));
        retry = await NextRetry();
        Assert.Equal(ControlReconnect.Parked, retry.Action);
        Assert.Equal(TimeSpan.FromMilliseconds(4_500_000), retry.Delay);
        Assert.Equal(parkedWith, connector.Parked?.Code);
        Assert.False(_run!.IsCompleted);
    }

    [Theory]
    [InlineData(4410, "machine_revoked")]
    [InlineData(4404, "machine_released")]
    public async Task A_close_that_says_revoked_or_released_before_the_auth_is_pending_and_does_not_park(int closeCode, string reason)
    {
        var connector = Start();
        var socket = _sockets.Accept();

        socket.Push(ControlReceive.Closed(closeCode, reason));

        var retry = await NextRetry();
        Assert.Equal(ControlReconnect.Pending, retry.Action);
        Assert.Equal(TimeSpan.FromMilliseconds(75_000), retry.Delay);
        Assert.Null(connector.Parked);
        _time.Advance(retry.Delay);
        await _sockets.NextAttempt();
        await _sockets.NextAttempt();
        Assert.False(_run!.IsCompleted);
    }

    [Theory]
    // RPA Control's own error body decides, but never more than pending: the upgrade carries no credential.
    [InlineData(410, "machine_revoked", "pending")]
    [InlineData(404, "machine_released", "pending")]
    [InlineData(401, "unauthorized", "retry")]
    [InlineData(400, "invalid_message", "retry")]
    [InlineData(403, "forbidden", "pending")]
    [InlineData(503, "not_leader", "retry")]
    [InlineData(409, "a_later_code", "pending")]
    // Without one (a proxy's page) the status does.
    [InlineData(410, null, "pending")]
    [InlineData(401, null, "pending")]
    [InlineData(403, null, "pending")]
    [InlineData(404, null, "pending")]
    [InlineData(407, null, "pending")]
    [InlineData(429, null, "retry")]
    [InlineData(502, null, "retry")]
    public async Task A_refusal_over_HTTP_is_at_most_pending_whatever_its_body_says(int status, string? code, string action)
    {
        var connector = Start();
        await _sockets.NextAttempt();

        _sockets.Refuse(status, code);

        var retry = await NextRetry();
        Assert.Equal(action, retry.Action);
        // not_leader waits by the leader backoff (0.5 × 500 ms), any other retry by the back off (0.5 × 1 s).
        var expected = action == ControlReconnect.Pending ? 75_000 : code == ControlErrors.NotLeader ? 250 : 500;
        Assert.Equal(TimeSpan.FromMilliseconds(expected), retry.Delay);
        Assert.Equal(code == ControlErrors.NotLeader, retry.Leader);
        Assert.Null(connector.Parked);
    }

    // ---- the leader is elsewhere: the leader backoff

    [Fact]
    public async Task Not_leader_waits_by_the_leader_backoff_and_does_not_raise_the_attempt_count()
    {
        Start();
        // Two refusals without a code: the back off, attempts 0 and 1.
        for (var i = 0; i < 2; i++)
        {
            await _sockets.NextAttempt();
            _sockets.Refuse(503);
            var plain = await NextRetry();
            Assert.False(plain.Leader);
            Assert.Equal(i, plain.Attempt);
            _time.Advance(plain.Delay);
        }

        // Three not_leader refusals: the leader backoff, 0.5 × 500, 1,000 and 2,000 ms.
        long[] leader = [250, 500, 1000];
        for (var i = 0; i < leader.Length; i++)
        {
            await _sockets.NextAttempt();
            _sockets.Refuse(503, ControlErrors.NotLeader);
            var retry = await NextRetry();
            Assert.True(retry.Leader);
            Assert.Equal(ControlReconnect.Retry, retry.Action);
            Assert.Equal(i, retry.Attempt);
            Assert.Equal(TimeSpan.FromMilliseconds(leader[i]), retry.Delay);
            _time.Advance(retry.Delay);
        }

        // Another refusal ends the row; the back off goes on from attempt 2, which not_leader did not raise.
        await _sockets.NextAttempt();
        _sockets.Refuse(502);
        var after = await NextRetry();
        Assert.False(after.Leader);
        Assert.Equal(2, after.Attempt);
        Assert.Equal(TimeSpan.FromMilliseconds(2000), after.Delay);
        _time.Advance(after.Delay);

        // A welcomed leg closed 1012 not_leader, then one closed 1012 without a reason: a new row, from its first step.
        var (socket, _) = await Welcomed();
        socket.Push(ControlReceive.Closed(1012, ControlErrors.NotLeader));
        var closed = await NextRetry();
        Assert.True(closed.Leader);
        Assert.Equal((0, TimeSpan.FromMilliseconds(250)), (closed.Attempt, closed.Delay));
        _time.Advance(closed.Delay);
        (socket, _) = await Welcomed();
        socket.Push(ControlReceive.Closed(1012, ""));
        closed = await NextRetry();
        Assert.True(closed.Leader);
        Assert.Equal((0, TimeSpan.FromMilliseconds(250)), (closed.Attempt, closed.Delay));
    }

    [Fact]
    public async Task Not_leader_with_a_Retry_After_waits_at_least_that_long()
    {
        _randoms.Enqueue(0.5);
        Start();
        await _sockets.NextAttempt();

        _sockets.Refuse(503, ControlErrors.NotLeader, 1);

        var retry = await NextRetry();
        Assert.True(retry.Leader);
        Assert.Equal(TimeSpan.FromMilliseconds(1000), retry.Delay);
    }

    [Fact]
    public async Task The_leader_backoff_lasts_60_s_from_the_first_not_leader_of_a_row_then_the_back_off_goes_on()
    {
        Start();
        var start = _time.GetUtcNow();
        ConnectorRetry retry;
        while (true)
        {
            await _sockets.NextAttempt();
            var at = _time.GetUtcNow() - start;
            _sockets.Refuse(503, ControlErrors.NotLeader);
            retry = await NextRetry();
            if (at >= TimeSpan.FromSeconds(60)) break;
            Assert.True(retry.Leader, $"at {at}: the leader backoff");
            Assert.True(retry.Delay <= TimeSpan.FromSeconds(5));
            _time.Advance(retry.Delay);
        }

        // The row is 61.25 s old (0.25 + 0.5 + 1 + 2 s, then 2.5 s each): the back off, from its first step.
        Assert.Equal(TimeSpan.FromMilliseconds(61_250), _time.GetUtcNow() - start);
        Assert.False(retry.Leader);
        Assert.Equal((0, TimeSpan.FromMilliseconds(500)), (retry.Attempt, retry.Delay));
        _time.Advance(retry.Delay);
        await _sockets.NextAttempt();
        _sockets.Refuse(503, ControlErrors.NotLeader);
        retry = await NextRetry();
        Assert.False(retry.Leader);
        Assert.Equal((1, TimeSpan.FromMilliseconds(1000)), (retry.Attempt, retry.Delay));
    }

    [Fact]
    public async Task A_pending_machine_tries_again_after_60_s_plus_a_random_part()
    {
        Start();
        var socket = _sockets.Accept();
        await _sockets.NextAttempt();
        socket.Push(new Challenge(Nonce).ToJsonNode());
        await socket.NextSent();
        socket.Push(ControlReceive.Closed(4403, "machine_pending"));

        for (var i = 0; i < 3; i++)
        {
            var retry = await NextRetry();
            Assert.Equal(ControlReconnect.Pending, retry.Action);
            Assert.Equal(TimeSpan.FromMilliseconds(75_000), retry.Delay);
            _time.Advance(TimeSpan.FromMilliseconds(74_999));
            Assert.Equal(1 + i, _sockets.Attempts);
            _time.Advance(TimeSpan.FromMilliseconds(1));
            await _sockets.NextAttempt();
            _sockets.Refuse(403, ControlErrors.Forbidden);
        }
        Assert.Contains(_log.Failures, f => f.Message.Contains("did not take this machine"));
    }

    // ---- backing off

    [Fact]
    public async Task Retries_back_off_with_full_jitter_from_1_s_up_to_60_s()
    {
        foreach (var r in new[] { 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.75, 0.0 }) _randoms.Enqueue(r);
        Start();

        long[] expected = [500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 45_000, 0];
        for (var attempt = 0; attempt < expected.Length; attempt++)
        {
            await _sockets.NextAttempt();
            _sockets.Refuse(503);
            var retry = await NextRetry();
            Assert.Equal(attempt, retry.Attempt);
            Assert.Equal(TimeSpan.FromMilliseconds(expected[attempt]), retry.Delay);
            _time.Advance(retry.Delay);
        }
    }

    [Theory]
    [InlineData(503, "not_leader", 7L, 0.0, 7_000L)]
    [InlineData(429, "rate_limited", 2L, 0.5, 2_500L)]
    [InlineData(429, null, 7200L, 0.5, 4_500_000L)]
    [InlineData(503, null, 0L, 0.5, 500L)]
    [InlineData(403, "forbidden", 120L, 0.5, 150_000L)]
    public async Task A_longer_Retry_After_decides_the_wait_with_the_same_random_part(int status, string? code, long retryAfter, double random, long waitMs)
    {
        _randoms.Enqueue(random);
        Start();
        await _sockets.NextAttempt();

        _sockets.Refuse(status, code, retryAfter);

        Assert.Equal(TimeSpan.FromMilliseconds(waitMs), (await NextRetry()).Delay);
    }

    [Fact]
    public async Task The_attempt_count_starts_again_only_after_a_leg_stayed_welcomed_for_60_s()
    {
        Start();
        for (var i = 0; i < 3; i++)
        {
            await _sockets.NextAttempt();
            _sockets.Refuse(503);
            _time.Advance((await NextRetry()).Delay);
        }

        // Closed 59 s after welcome: the count goes on.
        var (socket, _) = await Welcomed();
        _time.Advance(TimeSpan.FromSeconds(30));
        socket.Push(ControlReceive.Ping);
        await socket.Receiving(4);
        _time.Advance(TimeSpan.FromSeconds(29));
        socket.Push(ControlReceive.Closed(1001, ""));
        var retry = await NextRetry();
        Assert.Equal(3, retry.Attempt);
        Assert.Equal(TimeSpan.FromMilliseconds(4000), retry.Delay);
        _time.Advance(retry.Delay);

        // Closed 60 s after welcome: it starts again.
        (socket, _) = await Welcomed();
        _time.Advance(TimeSpan.FromSeconds(30));
        socket.Push(ControlReceive.Ping);
        await socket.Receiving(4);
        _time.Advance(TimeSpan.FromSeconds(30));
        socket.Push(ControlReceive.Closed(1001, ""));
        retry = await NextRetry();
        Assert.Equal(0, retry.Attempt);
        Assert.Equal(TimeSpan.FromMilliseconds(500), retry.Delay);
    }

    [Fact]
    public async Task A_connection_that_breaks_or_breaks_the_frame_rules_backs_off_and_retries()
    {
        Start();
        var (socket, _) = await Welcomed();
        socket.Fail(new IOException("the connection was reset"));
        var retry = await NextRetry();
        Assert.Equal(ControlReconnect.Retry, retry.Action);
        Assert.Contains("the connection was lost (IOException)", retry.Reason);
        _time.Advance(retry.Delay);

        (socket, _) = await Welcomed();
        socket.Fail(new ControlFrameException(1002));
        retry = await NextRetry();
        Assert.Equal(ControlReconnect.Retry, retry.Action);
        Assert.Contains("closed with 1002", retry.Reason);
        _time.Advance(retry.Delay);

        await _sockets.NextAttempt();
        _sockets.Fail(new HttpRequestException(HttpRequestError.NameResolutionError));
        retry = await NextRetry();
        Assert.Equal(ControlReconnect.Retry, retry.Action);
        Assert.Contains("HttpRequestException: NameResolutionError", retry.Reason);
    }

    [Fact]
    public async Task Connecting_that_takes_60_s_is_given_up_and_retried()
    {
        Start();
        await _sockets.NextAttempt();

        _time.Advance(TimeSpan.FromSeconds(60));

        var retry = await NextRetry();
        Assert.Equal(ControlReconnect.Retry, retry.Action);
        Assert.Contains("connecting took longer than 60 s", retry.Reason);
    }

    [Fact]
    public async Task The_first_dial_waits_a_random_0_to_5_s()
    {
        // 0.75 of 5 s.
        Start(firstDial: 0.75);

        _time.Advance(TimeSpan.FromMilliseconds(3749));
        Assert.Equal(0, _sockets.Attempts);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        await _sockets.NextAttempt();
    }

    [Fact]
    public async Task A_too_large_result_from_the_socket_ends_the_leg_and_retries()
    {
        Start();
        var (socket, _) = await Welcomed();

        socket.Fail(new ControlFrameException(1009));

        var retry = await NextRetry();
        Assert.Equal(ControlReconnect.Retry, retry.Action);
        Assert.Contains("closed with 1009", retry.Reason);
    }

    [Fact]
    public async Task A_send_that_fails_drops_the_leg_without_a_close_frame_and_retries()
    {
        Start();
        var (socket, _) = await Welcomed();
        socket.FailSends = new IOException("the connection was reset");

        _time.Advance(TimeSpan.FromSeconds(20));

        var retry = await NextRetry();
        Assert.Null(socket.Close);
        Assert.True(socket.Disposed);
        Assert.Equal(ControlReconnect.Retry, retry.Action);
        Assert.Contains("sending to RPA Control failed (IOException)", retry.Reason);
        _time.Advance(retry.Delay);
        await _sockets.NextAttempt();
    }

    [Fact]
    public async Task A_Reconnecting_handler_that_throws_is_logged_and_the_connector_goes_on()
    {
        var connector = Start();
        connector.Reconnecting += _ => throw new InvalidOperationException("a handler's own trouble");
        await _sockets.NextAttempt();

        _sockets.Refuse(503);

        var retry = await NextRetry();
        _time.Advance(retry.Delay);
        await _sockets.NextAttempt();
        Assert.Contains(_log.Failures, f => f.Message == "A handler of the connector's Reconnecting event failed (InvalidOperationException).");
        Assert.False(_run!.IsCompleted);
    }

    // rpa status shows the connection from these (ControlStatus, SessionManager.RecordControl).
    [Fact]
    public async Task A_welcome_raises_Welcomed_with_the_name_and_pool_after_its_log_line_and_a_handler_that_throws_is_logged()
    {
        var welcomes = new List<ConnectorWelcome>();
        var logged = new List<bool>();
        var connector = Start();
        connector.Welcomed += w =>
        {
            lock (welcomes)
            {
                welcomes.Add(w);
                logged.Add(_log.Infos.Contains("The RPA Supervisor is connected to RPA Control at rpa.example.com:443 as bot-01 in pool finance."));
            }
        };
        connector.Welcomed += _ => throw new InvalidOperationException("a handler's own trouble");

        await Welcomed();

        lock (welcomes)
        {
            Assert.Equal(new ConnectorWelcome("bot-01", "finance"), Assert.Single(welcomes));
            Assert.True(Assert.Single(logged));
        }
        Assert.Contains(_log.Failures, f => f.Message == "A handler of the connector's Welcomed event failed (InvalidOperationException).");
        Assert.False(_run!.IsCompleted);
    }

    // ---- liveness

    [Fact]
    public async Task Sixty_seconds_without_anything_received_close_the_leg_with_1001_and_it_connects_again()
    {
        Start();
        var (socket, _) = await Welcomed();

        // Heartbeats going out do not count; a ping coming in does.
        _time.Advance(TimeSpan.FromSeconds(59));
        Assert.Null(socket.Close);
        socket.Push(ControlReceive.Ping);
        await socket.Receiving(4);
        _time.Advance(TimeSpan.FromSeconds(59));
        Assert.Null(socket.Close);
        _time.Advance(TimeSpan.FromSeconds(1));

        Assert.Equal((1001, ""), socket.Close);
        var retry = await NextRetry();
        Assert.Equal(ControlReconnect.Retry, retry.Action);
        Assert.Contains("nothing came from RPA Control for 60 s", retry.Reason);
        _time.Advance(retry.Delay);
        await _sockets.NextAttempt();
    }

    [Theory]
    // Nothing comes, not even a challenge.
    [InlineData(false)]
    // A challenge, then only pings after the auth.
    [InlineData(true)]
    public async Task A_connection_not_welcomed_within_30_s_of_the_upgrade_ends_and_is_dialled_again(bool authSent)
    {
        Start();
        var socket = _sockets.Accept();
        await _sockets.NextAttempt();
        if (authSent)
        {
            socket.Push(new Challenge(Nonce).ToJsonNode());
            await socket.NextSent();
            _time.Advance(TimeSpan.FromSeconds(10));
            socket.Push(ControlReceive.Ping);
            await socket.Receiving(3);
            _time.Advance(TimeSpan.FromSeconds(10));
            socket.Push(ControlReceive.Ping);
            await socket.Receiving(4);
            _time.Advance(TimeSpan.FromMilliseconds(9_999));
        }
        else
        {
            await socket.Receiving(1);
            _time.Advance(TimeSpan.FromMilliseconds(29_999));
        }
        Assert.Null(socket.Close);

        _time.Advance(TimeSpan.FromMilliseconds(1));

        Assert.Equal((1001, ""), await socket.Closed());
        var retry = await NextRetry();
        Assert.Equal(ControlReconnect.Retry, retry.Action);
        Assert.Contains("did not welcome the machine within 30 s", retry.Reason);
        Assert.Single(_log.Failures, f => f.Message.Contains("did not welcome"));
        _time.Advance(retry.Delay);
        await _sockets.NextAttempt();
    }

    [Fact]
    public async Task A_heartbeat_is_skipped_while_the_last_one_is_still_being_sent_and_silence_ends_the_leg()
    {
        Start();
        var (socket, _) = await Welcomed();
        socket.BlockSends = true;

        // The heartbeat at 20 s never finishes; the one at 40 s is not started.
        _time.Advance(TimeSpan.FromSeconds(20));
        Assert.Equal("heartbeat", Type(await socket.NextSent()));
        _time.Advance(TimeSpan.FromSeconds(20));
        Assert.Equal(3, socket.Sent.Count);
        _time.Advance(TimeSpan.FromMilliseconds(19_999));
        Assert.Equal(3, socket.Sent.Count);
        Assert.Null(socket.Close);

        _time.Advance(TimeSpan.FromMilliseconds(1));

        Assert.Equal((1001, ""), await socket.Closed());
        Assert.Contains("nothing came from RPA Control for 60 s", (await NextRetry()).Reason);
        Assert.Equal(3, socket.Sent.Count);
    }

    [Fact]
    public async Task Heartbeats_go_at_welcome_and_every_20_s_with_the_machine_s_state()
    {
        Start(features: ["later-feature"]);
        var (socket, first) = await Welcomed();

        Assert.Equal(new Heartbeat("0.3.0", "unattended", "active", false, null, PolicyHash, ["later-feature"]).ToJson(), first.ToJsonString());

        _status.Current = new MachineStatus(HeartbeatModes.AutoSignIn, HeartbeatSessions.Disconnected, true, new string('6', 64));
        _time.Advance(TimeSpan.FromMilliseconds(19_999));
        Assert.Equal(2, socket.Sent.Count);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal(new Heartbeat("0.3.0", "autoSignIn", "disconnected", true, null, new string('6', 64), ["later-feature"]).ToJson(),
            (await socket.NextSent()).ToJsonString());
        _time.Advance(TimeSpan.FromSeconds(20));
        Assert.Equal("heartbeat", Type(await socket.NextSent()));
        Assert.Equal(4, socket.Sent.Count);
    }

    [Fact]
    public async Task A_change_sends_a_heartbeat_at_once_but_never_within_1_s_of_the_last()
    {
        var connector = Start();
        var (socket, _) = await Welcomed();

        _status.Current = _status.Current with { Busy = true };
        connector.StatusChanged();
        _time.Advance(TimeSpan.FromMilliseconds(999));
        Assert.Equal(2, socket.Sent.Count);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        Assert.True((await socket.NextSent())["busy"]!.GetValue<bool>());

        _time.Advance(TimeSpan.FromSeconds(5));
        _status.Current = _status.Current with { Busy = false };
        connector.StatusChanged();
        Assert.False((await socket.NextSent())["busy"]!.GetValue<bool>());

        // The next one is 20 s after the last.
        _time.Advance(TimeSpan.FromMilliseconds(19_999));
        Assert.Equal(4, socket.Sent.Count);
        _time.Advance(TimeSpan.FromMilliseconds(1));
        await socket.NextSent();
    }

    [Fact]
    public async Task Heartbeats_say_busy_at_once_while_the_data_channels_say_the_machine_cannot_take_a_run()
    {
        Start();
        var (socket, first) = await Welcomed();
        Assert.False(first["busy"]!.GetValue<bool>());

        _time.Advance(TimeSpan.FromSeconds(2));
        _channels.Busy = true;
        _channels.RaiseBusyChanged();
        Assert.True((await socket.NextSent())["busy"]!.GetValue<bool>());

        _time.Advance(TimeSpan.FromSeconds(2));
        _channels.Busy = false;
        _channels.RaiseBusyChanged();
        Assert.False((await socket.NextSent())["busy"]!.GetValue<bool>());
    }

    [Fact]
    public async Task A_heartbeat_the_machine_s_state_makes_invalid_is_not_sent_and_the_leg_stays()
    {
        Start();
        var (socket, _) = await Welcomed();

        _status.Current = _status.Current with { Mode = "auto_sign_in" };
        _time.Advance(TimeSpan.FromSeconds(20));

        Assert.Equal(2, socket.Sent.Count);
        Assert.Null(socket.Close);
        Assert.Contains(_log.Failures, f => f.Message == "No heartbeat was sent: the machine's mode is not valid in rpa-control/1.");
    }

    [Fact]
    public void A_heartbeat_schedule_disposed_twice_sends_nothing_more()
    {
        var sent = 0;
        var schedule = new HeartbeatSchedule(_time, () => sent++);
        schedule.Start();

        schedule.Dispose();
        schedule.Dispose();
        schedule.Changed();
        _time.Advance(TimeSpan.FromSeconds(20));

        Assert.Equal(1, sent);
    }

    // ---- data channels

    [Fact]
    public async Task An_open_when_welcomed_opens_one_data_channel_signed_for_its_nonce_and_heartbeats_name_it()
    {
        Start();
        var (socket, _) = await Welcomed();
        _time.Advance(TimeSpan.FromSeconds(2));

        socket.Push(new OpenChannel(Channel1, OpenNonce).ToJsonNode());

        var (request, _) = await _channels.Next();
        Assert.Equal(new Uri($"https://rpa.example.com/v1/data/{Channel1}"), request.Url);
        Assert.Equal(Channel1, request.Channel);
        var authorization = Regex.Match(request.Authorization, "^RPA-Signature ([A-Za-z0-9_-]+) ([A-Za-z0-9_-]+)$");
        Assert.Equal(MachineId, authorization.Groups[1].Value);
        Assert.True(ControlSignatures.Verify(ControlSignatures.PublicKeyText(_key), ControlSignatures.DataText(Audience, MachineId, Channel1, OpenNonce),
            authorization.Groups[2].Value));
        Assert.Equal(Channel1, (await socket.NextSent())["channel"]!.GetValue<string>());

        _time.Advance(TimeSpan.FromSeconds(2));
        _channels.End(Channel1);
        Assert.False((await socket.NextSent()).ContainsKey("channel"));
    }

    [Fact]
    public async Task An_open_while_a_channel_is_held_or_being_opened_is_ignored()
    {
        Start();
        var (socket, _) = await Welcomed();
        string[] ids = ["000000000000000000000000000000a1", "000000000000000000000000000000a2", "000000000000000000000000000000a3", "000000000000000000000000000000a4"];

        // Held.
        _time.Advance(TimeSpan.FromSeconds(2));
        socket.Push(new OpenChannel(ids[0], OpenNonce).ToJsonNode());
        await _channels.Next();
        Assert.Equal(ids[0], (await socket.NextSent())["channel"]!.GetValue<string>());
        socket.Push(new OpenChannel(ids[1], OpenNonce).ToJsonNode());
        socket.Push(ControlReceive.Ping);
        await socket.Receiving(6);
        Assert.False(_channels.TryNext(out _));

        _time.Advance(TimeSpan.FromSeconds(2));
        _channels.End(ids[0]);
        Assert.False((await socket.NextSent()).ContainsKey("channel"));

        // Being opened.
        _channels.Opens = false;
        socket.Push(new OpenChannel(ids[2], OpenNonce).ToJsonNode());
        await _channels.Next();
        socket.Push(new OpenChannel(ids[3], OpenNonce).ToJsonNode());
        socket.Push(ControlReceive.Ping);
        await socket.Receiving(9);
        Assert.False(_channels.TryNext(out _));
    }

    [Fact]
    public async Task An_open_is_ignored_without_data_channels_to_serve_it()
    {
        Start(withChannels: false);
        var (socket, _) = await Welcomed();

        socket.Push(new OpenChannel(Channel1, OpenNonce).ToJsonNode());
        socket.Push(ControlReceive.Ping);
        await socket.Receiving(5);

        Assert.Null(socket.Close);
        Assert.Equal(2, socket.Sent.Count);
    }

    [Theory]
    // The machine key does not sign the open's nonce.
    [InlineData(false)]
    // The data channel fails.
    [InlineData(true)]
    public async Task A_data_channel_that_cannot_be_signed_or_fails_is_logged_and_the_leg_stays(bool channelFails)
    {
        const string Other = "000000000000000000000000000000b1";
        Start();
        var (socket, _) = await Welcomed();
        if (channelFails) _channels.Fails = new IOException("the data channel's own trouble");
        else _signFailure = new CryptographicException("the key store's own trouble");

        socket.Push(new OpenChannel(Channel1, OpenNonce).ToJsonNode());
        socket.Push(ControlReceive.Ping);
        await socket.Receiving(5);

        Assert.Contains(_log.Failures, f => f.Message == (channelFails
            ? $"The data channel {Channel1} failed (IOException)."
            : $"The data channel {Channel1} was not opened: the machine key did not sign (CryptographicException)."));
        Assert.Null(socket.Close);
        _channels.Fails = null;
        _signFailure = null;
        if (channelFails) Assert.Equal(Channel1, (await _channels.Next()).Request.Channel);
        Assert.False(_channels.TryNext(out _));

        // The next open, for another channel id, opens.
        socket.Push(new OpenChannel(Other, OpenNonce).ToJsonNode());
        Assert.Equal(Other, (await _channels.Next()).Request.Channel);
    }

    [Fact]
    public async Task At_most_10_data_channels_a_minute_and_never_one_channel_id_twice()
    {
        Start();
        var (socket, _) = await Welcomed();
        // The receive the next message goes to.
        var receive = 3;
        var ids = Enumerable.Range(0, 12).Select(i => i.ToString("x32", CultureInfo.InvariantCulture)).ToList();
        for (var i = 0; i < 10; i++)
        {
            _time.Advance(TimeSpan.FromSeconds(1));
            socket.Push(new OpenChannel(ids[i], OpenNonce).ToJsonNode());
            receive++;
            Assert.Equal(ids[i], (await _channels.Next()).Request.Channel);
            Assert.Equal(ids[i], (await socket.NextSent())["channel"]!.GetValue<string>());
            _time.Advance(TimeSpan.FromSeconds(1));
            _channels.End(ids[i]);
            Assert.False((await socket.NextSent()).ContainsKey("channel"));
        }

        // The eleventh within the minute is ignored.
        socket.Push(new OpenChannel(ids[10], OpenNonce).ToJsonNode());
        await socket.Receiving(++receive);
        Assert.False(_channels.TryNext(out _));

        // A minute after the first: a new id opens, an id tried before does not.
        _time.Advance(TimeSpan.FromSeconds(41));
        socket.Push(new OpenChannel(ids[0], OpenNonce).ToJsonNode());
        await socket.Receiving(++receive);
        Assert.False(_channels.TryNext(out _));
        socket.Push(new OpenChannel(ids[11], OpenNonce).ToJsonNode());
        Assert.Equal(ids[11], (await _channels.Next()).Request.Channel);
    }

    [Fact]
    public async Task Every_data_channel_closes_with_the_machine_leg()
    {
        Start();
        var (socket, _) = await Welcomed();
        socket.Push(new OpenChannel(Channel1, OpenNonce).ToJsonNode());
        var (_, leg) = await _channels.Next();
        Assert.False(leg.IsCancellationRequested);

        socket.Push(ControlReceive.Closed(1012, ""));

        Assert.Equal(ControlReconnect.Retry, (await NextRetry()).Action);
        Assert.True(leg.IsCancellationRequested);
        Assert.True(socket.Disposed);
    }

    [Fact]
    public async Task Stopping_the_service_closes_the_leg_with_1001()
    {
        Start();
        var (socket, _) = await Welcomed();

        _stop.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => _run!.WaitAsync(Patience.Limit));
        Assert.Equal((1001, ""), socket.Close);
        Assert.True(socket.Disposed);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Stopping_while_it_dials_or_waits_to_dial_again_ends_at_once(bool waiting)
    {
        Start();
        await _sockets.NextAttempt();
        if (waiting)
        {
            _sockets.Refuse(503);
            await NextRetry();
        }

        _stop.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => _run!.WaitAsync(Patience.Limit));
        Assert.Equal(1, _sockets.Attempts);
    }

    [Fact]
    public async Task Stopping_while_the_auth_send_is_blocked_ends_at_once()
    {
        Start();
        var socket = _sockets.Accept();
        socket.BlockSends = true;
        socket.Push(new Challenge(Nonce).ToJsonNode());
        Assert.Equal("auth", Type(await socket.NextSent()));

        _stop.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => _run!.WaitAsync(Patience.Limit));
        Assert.Equal((1001, ""), socket.Close);
        Assert.True(socket.Disposed);
    }

    [Fact]
    public async Task A_connector_runs_once()
    {
        var connector = Start();
        await _sockets.NextAttempt();

        await Assert.ThrowsAsync<InvalidOperationException>(() => connector.RunAsync(CancellationToken.None).WaitAsync(Patience.Limit));
        Assert.Equal(1, _sockets.Attempts);
    }

    // ---- what it writes down

    [Fact]
    public async Task Nothing_secret_reaches_a_log_line_a_retry_reason_or_a_printed_record()
    {
        // Synthetic secrets, planted where a careless connector would copy them: a transport's message, a close reason.
        const string Token = "rpa_et_MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM";
        const string ClientKey = "rpa_ck_IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI";
        var reasons = new List<string>();
        Start();

        await _sockets.NextAttempt();
        _sockets.Fail(new HttpRequestException($"the proxy answered {Token}"));
        reasons.Add((await NextRetry()).Reason);
        _time.Advance(TimeSpan.FromSeconds(1));
        await _sockets.NextAttempt();
        _sockets.Fail(new IOException(ClientKey, new InvalidOperationException(Token)));
        var retry = await NextRetry();
        reasons.Add(retry.Reason);
        _time.Advance(retry.Delay);

        var (socket, _) = await Welcomed();
        _time.Advance(TimeSpan.FromSeconds(2));
        socket.Push(new OpenChannel(Channel1, OpenNonce).ToJsonNode());
        var (request, _) = await _channels.Next();
        socket.Push(ControlReceive.Closed(4400, Token));
        retry = await NextRetry();
        reasons.Add(retry.Reason);
        _time.Advance(retry.Delay);

        (socket, _) = await Welcomed();
        socket.Fail(new IOException(Token));
        reasons.Add((await NextRetry()).Reason);

        var printed = _log.Infos.Concat(_log.Failures.Select(f => f.Message)).Concat(reasons)
            .Append(Options().ToString()).Append(request.ToString()).ToList();
        var parameters = _key.ExportParameters(includePrivateParameters: true);
        string[] secrets;
        lock (_signatures)
            secrets = [Token, ClientKey, request.Authorization, Convert.ToBase64String(_key.ExportECPrivateKey()), Convert.ToHexString(parameters.D!), .. _signatures];
        Assert.NotEmpty(_signatures);
        foreach (var line in printed)
            foreach (var secret in secrets)
                Assert.DoesNotContain(secret, line, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(printed, line => line.Contains(Nonce) || line.Contains(OpenNonce));
    }
}
