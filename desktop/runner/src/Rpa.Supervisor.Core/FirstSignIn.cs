namespace Rpa.Supervisor.Core;

/// <summary>The three events between RpaSupervisor.exe sign-in (the installer's first sign-in) and the running service.
/// In the service they are named, and only SYSTEM and Administrators may open them (Rpa.Supervisor's
/// FirstSignInSignals). Request is the command's ask, which the service takes one at a time (auto-reset); SignedIn and
/// Failed are the service's answer to it (auto-reset), which the command resets before it asks.</summary>
public sealed record FirstSignInEvents(EventWaitHandle Request, EventWaitHandle SignedIn, EventWaitHandle Failed);

/// <summary>
/// The installer's first sign-in of the bot user, which makes its profile so that the first run does not wait for it.
/// It goes through a local signal, never a connection: the installer runs RpaSupervisor.exe sign-in (Ask), and the
/// service answers each ask with one SessionManager.EnsureAsync (Listen). The session is then signed out after the idle
/// time, as after a run.
/// </summary>
public static class FirstSignIn
{
    /// <summary>How long the command waits for the service's answer: the sign-in itself gives up after ReadySeconds.</summary>
    public static readonly TimeSpan Limit = TimeSpan.FromSeconds(120);

    /// <summary>The exit codes of RpaSupervisor.exe sign-in.</summary>
    public const int SignedIn = 0;
    public const int Failed = 1;
    public const int WrongArguments = 2;
    public const int NoAnswer = 3;
    public const int NoService = 4;

    /// <summary>The service's side: takes the asks until stop is cancelled or the events are closed, and answers each
    /// with SignedIn when ensure returned, Failed when it threw (the sign-in's own failure is logged where it happened).
    /// </summary>
    public static void Listen(FirstSignInEvents events, Func<CancellationToken, Task> ensure, ISupervisorLog log, CancellationToken stop)
    {
        try
        {
            WaitHandle[] asks = [events.Request, stop.WaitHandle];
            while (WaitHandle.WaitAny(asks) == 0)
            {
                log.Info("The installer asked for the first sign-in of the bot user.");
                try
                {
                    ensure(stop).GetAwaiter().GetResult();
                }
                catch (OperationCanceledException) when (stop.IsCancellationRequested)
                {
                    return;
                }
                catch (Exception e)
                {
                    if (e is not SessionException) log.Failure(null, $"The first sign-in failed: {e.GetType().Name}.");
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
