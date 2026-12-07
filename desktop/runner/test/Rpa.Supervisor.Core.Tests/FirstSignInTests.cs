using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using Microsoft.Extensions.Time.Testing;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The installer's first sign-in through the service's signals (FirstSignIn): each ask gets one sign-in and
/// one answer, a failed sign-in answers Failed, and an answer that was there before the ask is not taken for it. The
/// service's answer (ReachRunnerAsync) comes only once the runner in the bot user's session has answered, the idle clock
/// starts only then, and a runner that is not reached within the time a run has, or refuses, answers Failed and leaves
/// the session to the idle clock. The events here are unnamed: who may open the named ones is Rpa.Supervisor's
/// FirstSignInSignals. The session manager is the real one on fake sessions; the runner's WebSocket is a real WebSocket
/// over loopback TCP; time is a FakeTimeProvider.</summary>
public sealed class FirstSignInTests : IDisposable
{
    private const string Bot = "rpabot";
    private static readonly TimeSpan Ready = TimeSpan.FromSeconds(90);
    private const string DoneLine = "The first sign-in is done: the bot user is signed in, and the runner in its session answered after";

    private readonly FakeTimeProvider _time = new(DateTimeOffset.Parse("2026-12-06T08:00:00Z", CultureInfo.InvariantCulture));
    private readonly List<string> _sessionEvents = [];
    private readonly FakeSessions _sessions;
    private readonly FakeRdpHost _host;
    private readonly List<IDisposable> _owned = [];

    public FirstSignInTests()
    {
        _sessions = new FakeSessions(_sessionEvents);
        _host = new FakeRdpHost(_sessions, _time, _sessionEvents);
    }

    public void Dispose()
    {
        lock (_owned)
            foreach (var owned in _owned) owned.Dispose();
    }

    private SessionManager Manager(ISupervisorLog log) =>
        new(_sessions, _host, new FakeRemoteDesktop(), new SupervisorOptions(Bot, 8765, IdleSeconds: 15, ReadySeconds: (int)Ready.TotalSeconds), log, _time);

    private static FirstSignInEvents Events() => new(
        new EventWaitHandle(false, EventResetMode.AutoReset),
        new EventWaitHandle(false, EventResetMode.AutoReset),
        new EventWaitHandle(false, EventResetMode.AutoReset));

    private static Task Listening(FirstSignInEvents events, Func<CancellationToken, Task> ensure, ISupervisorLog log, CancellationToken stop) =>
        Task.Factory.StartNew(() => FirstSignIn.Listen(events, ensure, log, stop), CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

    private static Task<int> AskAsync(FirstSignInEvents events, TimeSpan limit) =>
        Task.Factory.StartNew(() => FirstSignIn.Ask(events, limit), CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

    [Fact]
    public async Task Each_ask_gets_one_sign_in_and_the_answer_signed_in()
    {
        var events = Events();
        var log = new RecordingLog();
        var signIns = 0;
        using var stop = new CancellationTokenSource();
        var listening = Listening(events, _ =>
        {
            Interlocked.Increment(ref signIns);
            return Task.CompletedTask;
        }, log, stop.Token);

        Assert.Equal(FirstSignIn.SignedIn, await AskAsync(events, Patience.Limit).WaitAsync(Patience.Limit));
        Assert.Equal(FirstSignIn.SignedIn, await AskAsync(events, Patience.Limit).WaitAsync(Patience.Limit));

        stop.Cancel();
        await listening.WaitAsync(Patience.Limit);
        Assert.Equal(2, signIns);
        Assert.Equal(2, log.Infos.Count(i => i == "The installer asked for the first sign-in of the bot user."));
        Assert.Empty(log.Failures);
    }

    [Fact]
    public async Task A_sign_in_that_fails_answers_failed_and_the_next_ask_is_answered_again()
    {
        var events = Events();
        var log = new RecordingLog();
        var attempts = 0;
        using var stop = new CancellationTokenSource();
        var listening = Listening(events, _ => Interlocked.Increment(ref attempts) switch
        {
            // The sign-in's own failure is logged by SessionManager, where it happened.
            1 => Task.FromException(new SessionException(SessionFailure.WrongPassword, "made up")),
            2 => Task.FromException(new InvalidOperationException("made up")),
            _ => Task.CompletedTask,
        }, log, stop.Token);

        Assert.Equal(FirstSignIn.Failed, await AskAsync(events, Patience.Limit).WaitAsync(Patience.Limit));
        Assert.Equal(FirstSignIn.Failed, await AskAsync(events, Patience.Limit).WaitAsync(Patience.Limit));
        Assert.Equal(FirstSignIn.SignedIn, await AskAsync(events, Patience.Limit).WaitAsync(Patience.Limit));

        stop.Cancel();
        await listening.WaitAsync(Patience.Limit);
        var failure = Assert.Single(log.Failures);
        Assert.Null(failure.Reason);
        Assert.Equal("The first sign-in failed: InvalidOperationException.", failure.Message);
    }

    [Fact]
    public async Task Without_the_service_an_ask_gets_no_answer_and_an_answer_from_before_the_ask_is_not_taken()
    {
        var events = Events();
        events.SignedIn.Set();
        events.Failed.Set();

        Assert.Equal(FirstSignIn.NoAnswer, await AskAsync(events, TimeSpan.FromMilliseconds(200)).WaitAsync(Patience.Limit));
        // The ask stays for a service that comes later.
        Assert.True(events.Request.WaitOne(0));
    }

    [Fact]
    public async Task The_stop_ends_the_listener_and_a_sign_in_in_progress()
    {
        var events = Events();
        var log = new RecordingLog();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var stop = new CancellationTokenSource();
        var listening = Listening(events, async ct =>
        {
            started.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
        }, log, stop.Token);

        events.Request.Set();
        await started.Task.WaitAsync(Patience.Limit);
        stop.Cancel();

        await listening.WaitAsync(Patience.Limit);
        Assert.False(events.SignedIn.WaitOne(0));
        Assert.False(events.Failed.WaitOne(0));
        Assert.Empty(log.Failures);
    }

    // ---- the service's answer: signed in, and the runner in the session reached as a run reaches it

    private Task Answering(FirstSignInEvents events, SessionManager manager, FakeRunner runner, RecordingLog log, CancellationToken stop) =>
        Listening(events, ct => FirstSignIn.ReachRunnerAsync(manager, runner, Ready, log, _time, ct), log, stop);

    [Fact]
    public async Task The_answer_comes_only_after_the_runner_in_the_session_answered_and_the_idle_clock_starts_then()
    {
        var events = Events();
        var log = new RecordingLog();
        var manager = Manager(log);
        var runner = new FakeRunner(this);
        using var stop = new CancellationTokenSource();
        var listening = Answering(events, manager, runner, log, stop.Token);

        var asking = AskAsync(events, Patience.Limit);
        await runner.Dialled.Task.WaitAsync(Patience.Limit);
        var id = Assert.Single(_sessions.ForUser(Bot)).Id;
        // The first logon and the runner's first start take a while: the session is kept, and the installer waits.
        _time.Advance(TimeSpan.FromSeconds(60));
        Assert.Empty(_sessions.SignOuts);
        Assert.False(asking.IsCompleted);

        var far = await runner.AnswerAsync();
        Assert.Equal(FirstSignIn.SignedIn, await asking.WaitAsync(Patience.Limit));
        Assert.Equal(Ready, Assert.Single(runner.Given));
        // The runner's WebSocket is closed at once, and nothing is sent on it.
        var first = await far.ReceiveAsync(new byte[1024], CancellationToken.None).WaitAsync(Patience.Limit);
        Assert.Equal(WebSocketMessageType.Close, first.MessageType);
        Assert.Contains($"{DoneLine} 60 s.", log.Infos);

        // The idle clock starts at the answer, not at the sign-in.
        _time.Advance(TimeSpan.FromSeconds(14));
        Assert.Empty(_sessions.SignOuts);
        _time.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal([id], _sessions.SignOuts);
        Assert.Empty(log.Failures);
        stop.Cancel();
        await listening.WaitAsync(Patience.Limit);
    }

    [Fact]
    public async Task A_runner_that_does_not_answer_within_the_time_a_run_has_answers_failed_and_the_session_is_signed_out_after_the_idle_time()
    {
        var events = Events();
        var log = new RecordingLog();
        var manager = Manager(log);
        // The sign-in itself takes 30 s of the 90.
        _host.AttemptDuration = TimeSpan.FromSeconds(30);
        var runner = new FakeRunner(this) { NeverAnswers = true };
        using var stop = new CancellationTokenSource();
        var listening = Answering(events, manager, runner, log, stop.Token);

        var asking = AskAsync(events, Patience.Limit);
        await runner.Dialled.Task.WaitAsync(Patience.Limit);
        Assert.Equal(TimeSpan.FromSeconds(60), Assert.Single(runner.Given));
        var id = Assert.Single(_sessions.ForUser(Bot)).Id;
        _time.Advance(TimeSpan.FromSeconds(59));
        Assert.False(asking.IsCompleted);
        Assert.Empty(_sessions.SignOuts);
        _time.Advance(TimeSpan.FromSeconds(1));

        Assert.Equal(FirstSignIn.Failed, await asking.WaitAsync(Patience.Limit));
        Assert.Equal($"The first sign-in ended before the runner was reached. {FakeRunner.NotListening(60)}", Assert.Single(log.Failures).Message);
        Assert.DoesNotContain(log.Infos, i => i.StartsWith(DoneLine, StringComparison.Ordinal));
        // No session is left signed in: the idle clock signs it out, as after a run.
        _time.Advance(TimeSpan.FromSeconds(14));
        Assert.Empty(_sessions.SignOuts);
        _time.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal([id], _sessions.SignOuts);
        stop.Cancel();
        await listening.WaitAsync(Patience.Limit);
    }

    [Fact]
    public async Task A_runner_that_refuses_answers_failed_with_the_dialers_reason_and_the_next_ask_is_answered_again()
    {
        var events = Events();
        var log = new RecordingLog();
        var manager = Manager(log);
        const string Refused = "The runner did not answer on 127.0.0.1:8765 within 90 s: it refused the token of its token file (HTTP 401).";
        var runner = new FakeRunner(this) { Fails = new RunnerUnavailableException(Refused) };
        using var stop = new CancellationTokenSource();
        var listening = Answering(events, manager, runner, log, stop.Token);

        Assert.Equal(FirstSignIn.Failed, await AskAsync(events, Patience.Limit).WaitAsync(Patience.Limit));
        Assert.Equal($"The first sign-in ended before the runner was reached. {Refused}", Assert.Single(log.Failures).Message);
        var id = Assert.Single(_sessions.ForUser(Bot)).Id;

        runner.Fails = null;
        var asking = AskAsync(events, Patience.Limit);
        await Wait.PollUntil(() => runner.Given.Count == 2);
        await runner.AnswerAsync();
        Assert.Equal(FirstSignIn.SignedIn, await asking.WaitAsync(Patience.Limit));
        // The session of the first ask was kept for the second: one sign-in.
        Assert.Equal(1, _host.Calls);
        Assert.Equal(id, Assert.Single(_sessions.ForUser(Bot)).Id);
        stop.Cancel();
        await listening.WaitAsync(Patience.Limit);
    }

    [Fact]
    public async Task A_sign_in_that_outlasts_the_time_a_run_has_answers_failed_without_dialling_the_runner()
    {
        var events = Events();
        var log = new RecordingLog();
        var manager = Manager(log);
        _host.Gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var runner = new FakeRunner(this);
        using var stop = new CancellationTokenSource();
        var listening = Answering(events, manager, runner, log, stop.Token);

        var asking = AskAsync(events, Patience.Limit);
        await Wait.PollUntil(() => _host.Calls == 1);
        _time.Advance(Ready);

        Assert.Equal(FirstSignIn.Failed, await asking.WaitAsync(Patience.Limit));
        Assert.Empty(runner.Given);
        Assert.Empty(_sessions.ForUser(Bot));
        // Said by the sign-in (SessionManager) or by the first sign-in, whichever limit of the two ended it.
        Assert.Contains(log.Failures, f => f.Message.Contains("not signed in within 90 s", StringComparison.Ordinal));
        stop.Cancel();
        await listening.WaitAsync(Patience.Limit);
    }

    /// <summary>The runner in the bot user's session as the dialler sees it: it answers when the test says so
    /// (AnswerAsync), with a real WebSocket over loopback TCP whose far end the test reads; or it refuses (Fails); or it
    /// never listens (NeverAnswers), and the dial says so once the time it was given has passed on the test's clock, as
    /// RunnerDialer does.</summary>
    private sealed class FakeRunner(FirstSignInTests test) : IRunnerDialer
    {
        private readonly List<TimeSpan> _given = [];
        private readonly TaskCompletionSource<WebSocket> _answer = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public TaskCompletionSource Dialled { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        /// <summary>The time each dial was given.</summary>
        public IReadOnlyList<TimeSpan> Given { get { lock (_given) return _given.ToArray(); } }

        public Exception? Fails { get; set; }

        public bool NeverAnswers { get; init; }

        public static string NotListening(int seconds) =>
            $"The runner did not answer on 127.0.0.1:8765 within {seconds} s: it could not be reached: no connection (SocketException: ConnectionRefused).";

        public async Task<WebSocket> ConnectAsync(TimeSpan ready, CancellationToken ct)
        {
            lock (_given) _given.Add(ready);
            if (Fails is { } failure)
            {
                Dialled.TrySetResult();
                throw failure;
            }
            if (NeverAnswers)
            {
                // The wait is on the test's clock before the test hears of the dial, so that it advances from here.
                var waiting = Task.Delay(ready, test._time, ct);
                Dialled.TrySetResult();
                await waiting;
                throw new RunnerUnavailableException(NotListening((int)ready.TotalSeconds));
            }
            Dialled.TrySetResult();
            return await _answer.Task.WaitAsync(ct);
        }

        /// <summary>The runner takes the dial (once): returns the runner's end of the WebSocket.</summary>
        public async Task<WebSocket> AnswerAsync()
        {
            var (near, far) = await test.Pair();
            _answer.SetResult(near);
            return far;
        }
    }

    /// <summary>Two WebSockets joined over loopback TCP: (the supervisor's end, the runner's end).</summary>
    private async Task<(WebSocket Near, WebSocket Far)> Pair()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var client = new TcpClient();
        var connect = client.ConnectAsync(IPAddress.Loopback, ((IPEndPoint)listener.LocalEndpoint).Port);
        var server = await listener.AcceptTcpClientAsync();
        await connect;
        listener.Stop();
        var near = WebSocket.CreateFromStream(client.GetStream(), isServer: false, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
        var far = WebSocket.CreateFromStream(server.GetStream(), isServer: true, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
        lock (_owned)
        {
            _owned.Add(client);
            _owned.Add(server);
            _owned.Add(near);
            _owned.Add(far);
        }
        return (near, far);
    }
}
