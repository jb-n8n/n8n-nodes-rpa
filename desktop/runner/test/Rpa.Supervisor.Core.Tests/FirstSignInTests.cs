namespace Rpa.Supervisor.Core.Tests;

/// <summary>The installer's first sign-in through the service's signals (FirstSignIn): each ask gets one sign-in and
/// one answer, a failed sign-in answers Failed, and an answer that was there before the ask is not taken for it. The
/// events here are unnamed: who may open the named ones is Rpa.Supervisor's FirstSignInSignals.</summary>
public sealed class FirstSignInTests
{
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
}
