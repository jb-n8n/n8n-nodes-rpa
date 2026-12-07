using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core;

/// <summary>The three events between RpaSupervisor.exe sign-in (the installer's first sign-in) and the running service.
/// In the service they are named, and only SYSTEM and Administrators may open them (Rpa.Supervisor's
/// FirstSignInSignals). Request is the command's ask, which the service takes one at a time (auto-reset); SignedIn and
/// Failed are the service's answer to it (auto-reset), which the command resets before it asks.</summary>
public sealed record FirstSignInEvents(EventWaitHandle Request, EventWaitHandle SignedIn, EventWaitHandle Failed);

/// <summary>
/// The installer's first sign-in of the bot user, which makes its profile and starts the runner in it a first time (its
/// certificate, its key protection, the policy), so that the first run does not wait for either. It goes through a local
/// signal, never a connection: the installer runs RpaSupervisor.exe sign-in (Ask), and the service answers each ask
/// (Listen) once the bot user is signed in and the runner in its session has answered (ReachRunnerAsync). The session
/// is then signed out after the idle time, as after a run.
/// </summary>
public static class FirstSignIn
{
    /// <summary>How long the command waits for the service's answer: the sign-in and the runner's answer together give up
    /// after ReadySeconds (90 s).</summary>
    public static readonly TimeSpan Limit = TimeSpan.FromSeconds(120);

    /// <summary>The exit codes of RpaSupervisor.exe sign-in.</summary>
    public const int SignedIn = 0;
    public const int Failed = 1;
    public const int WrongArguments = 2;
    public const int NoAnswer = 3;
    public const int NoService = 4;

    /// <summary>The service's side: takes the asks until stop is cancelled or the events are closed, and answers each
    /// with SignedIn when answer returned, Failed when it threw. The sign-in's own failure (SessionException) is logged
    /// where it happened; a runner that was not reached is logged here with the dialler's reason.
    /// </summary>
    public static void Listen(FirstSignInEvents events, Func<CancellationToken, Task> answer, ISupervisorLog log, CancellationToken stop)
    {
        try
        {
            WaitHandle[] asks = [events.Request, stop.WaitHandle];
            while (WaitHandle.WaitAny(asks) == 0)
            {
                log.Info("The installer asked for the first sign-in of the bot user.");
                try
                {
                    answer(stop).GetAwaiter().GetResult();
                }
                catch (OperationCanceledException) when (stop.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception e)
                {
                    if (e is RunnerUnavailableException) log.Failure(null, $"The first sign-in ended before the runner was reached. {e.Message}");
                    else if (e is not SessionException) log.Failure(null, $"The first sign-in failed: {e.GetType().Name}.");
                    events.Failed.Set();
                    continue;
                }
                events.SignedIn.Set();
            }
        }
        catch (ObjectDisposedException)
        {
            // The service stops: the events are closed.
        }
    }

    /// <summary>
    /// The service's answer to one ask, as a run reaches the runner (DataChannels): holds the session, signs the bot user
    /// in, and dials the runner in its session (RunnerDialer: 127.0.0.1:runnerPort, its pinned certificate and its
    /// token), the sign-in and the dial within ready together. The runner's WebSocket is closed at once (no message is
    /// sent), and only then is the hold let go, so the idle clock starts once the runner has answered. Logs how long it
    /// took. Throws SessionException when the sign-in failed (logged by SessionManager), RunnerUnavailableException when
    /// the bot user was not signed in or the runner did not answer within ready (the message says why, never the token),
    /// and OperationCanceledException on stop. Either way the hold is let go, and the idle clock signs the session out.
    /// </summary>
    public static async Task ReachRunnerAsync(IRunSession session, IRunnerDialer runner, TimeSpan ready, ISupervisorLog log, TimeProvider time,
        CancellationToken stop)
    {
        using var hold = session.Hold();
        var started = time.GetTimestamp();
        using (var limit = new CancellationTokenSource(ready, time))
        using (var signIn = CancellationTokenSource.CreateLinkedTokenSource(stop, limit.Token))
        {
            try
            {
                await session.EnsureAsync(signIn.Token);
            }
            catch (OperationCanceledException) when (!stop.IsCancellationRequested)
            {
                throw new RunnerUnavailableException($"The bot user was not signed in within {ready.TotalSeconds:0} s.");
            }
        }
        var left = ready - time.GetElapsedTime(started);
        using (var socket = await runner.ConnectAsync(left > TimeSpan.Zero ? left : TimeSpan.Zero, stop))
            await RunnerBridge.CloseAsync(socket);
        log.Info($"The first sign-in is done: the bot user is signed in, and the runner in its session answered after {time.GetElapsedTime(started).TotalSeconds:0} s.");
    }

    /// <summary>The command's side: asks the service for the first sign-in and waits up to limit for its answer.
    /// Returns SignedIn, Failed or NoAnswer.</summary>
    public static int Ask(FirstSignInEvents events, TimeSpan limit)
    {
        events.SignedIn.Reset();
        events.Failed.Reset();
        events.Request.Set();
        return WaitHandle.WaitAny([events.SignedIn, events.Failed], limit) switch
        {
            0 => SignedIn,
            1 => Failed,
            _ => NoAnswer,
        };
    }
}
