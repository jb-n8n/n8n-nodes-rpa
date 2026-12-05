using System.Diagnostics;
using System.Globalization;

namespace Rpa.Supervisor.Core.Control;

/// <summary>What RpaSupervisor.exe drain was given: --cancel, or a drain with or without --timeout.</summary>
public sealed record DrainArguments(bool Cancel, TimeSpan? Timeout);

/// <summary>
/// RpaSupervisor.exe drain [--timeout &lt;seconds&gt;] and drain --cancel, on the events of the running service
/// (DrainEvents, MachineDrain). drain asks the service to drain and waits until it says Drained, then says the machine
/// can be stopped (exit 0). A drain that does not get there never leaves the machine out of work silently: when the
/// time of --timeout is over, or the command is interrupted (Ctrl+C), it cancels the drain, waits until the service
/// says it serves again, and says so (exit 3); a drain that someone else cancelled, or that a restart of the service
/// ended, is said so too (exit 3). --cancel ends a drain (exit 0, also when none was on).
/// </summary>
public static class DrainCommand
{
    /// <summary>Drained (the machine can be stopped), or the drain is cancelled.</summary>
    public const int Done = 0;

    /// <summary>Not done: the command may not reach the service (not an administrator), or the events are not the
    /// service's.</summary>
    public const int Refused = 1;

    public const int WrongArguments = 2;

    /// <summary>The drain did not finish (the time was over, the command was interrupted, or the drain was cancelled
    /// elsewhere or ended with a restart) and is cancelled: the machine takes runs again.</summary>
    public const int Cancelled = 3;

    /// <summary>The service is not installed, not running, takes no runs from RPA Control, stopped while the command
    /// waited, or did not answer.</summary>
    public const int NoService = 4;

    /// <summary>How long the service may take to answer an ask.</summary>
    public static readonly TimeSpan AnswerLimit = TimeSpan.FromSeconds(10);

    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(250);

    internal const string DrainedLine = "This machine is drained: no run is in progress and it takes no new run, so it can be stopped now.";

    /// <summary>Nothing, --timeout &lt;seconds&gt; (a whole number, 0 or more), or --cancel alone; null for anything
    /// else.</summary>
    public static DrainArguments? Parse(string[] args)
    {
        switch (args)
        {
            case []:
                return new DrainArguments(false, null);
            case ["--cancel"]:
                return new DrainArguments(true, null);
            case ["--timeout", var seconds]
                when int.TryParse(seconds, NumberStyles.None, CultureInfo.InvariantCulture, out var s):
                return new DrainArguments(false, TimeSpan.FromSeconds(s));
            default:
                return null;
        }
    }

    /// <summary>drain: asks for the drain and waits until the machine is drained, as the class says. running says
    /// whether the service still runs.</summary>
    public static int Drain(DrainEvents events, Func<bool> running, TimeSpan? timeout, CancellationToken interrupted, TextWriter output, TextWriter error)
    {
        var waited = Stopwatch.StartNew();
        events.DrainRequest.Set();
        if (!events.Draining.WaitOne(AnswerLimit))
        {
            // So that a service that takes the ask late does not drain unseen.
            events.CancelRequest.Set();
            error.WriteLine($"The RPA Supervisor did not answer within {AnswerLimit.TotalSeconds:0} s: this machine was not drained.");
            return NoService;
        }
        var said = false;
        while (true)
        {
            if (events.Drained.WaitOne(0))
            {
                output.WriteLine(DrainedLine);
                return Done;
            }
            if (!running())
            {
                error.WriteLine("The RPA Supervisor stopped before this machine was drained.");
                return NoService;
            }
            if (!events.Draining.WaitOne(0))
            {
                error.WriteLine("The drain was cancelled before the run in progress ended (by RpaSupervisor.exe drain --cancel, or a restart of the RPA Supervisor): this machine takes runs again.");
                return Cancelled;
            }
            if (interrupted.IsCancellationRequested)
                return CancelAfter(events, error, "The drain was interrupted: it is cancelled, and this machine takes runs again.");
            if (timeout is { } limit && waited.Elapsed >= limit)
                return CancelAfter(events, error, $"The run in progress did not end within {limit.TotalSeconds:0} s: the drain is cancelled, and this machine takes runs again.");
            if (!said)
            {
                output.WriteLine("This machine is draining: it takes no new run, and waits for the run in progress to end.");
                said = true;
            }
            _ = events.Drained.WaitOne(Poll);
        }
    }

    /// <summary>drain --cancel: ends a drain and waits until the service says the machine serves.</summary>
    public static int Cancel(DrainEvents events, TextWriter output, TextWriter error)
    {
        var was = events.Draining.WaitOne(0);
        events.CancelRequest.Set();
        if (!Served(events))
        {
            error.WriteLine($"The RPA Supervisor did not answer within {AnswerLimit.TotalSeconds:0} s: the drain may still be on.");
            return NoService;
        }
        output.WriteLine(was ? "The drain is cancelled: this machine takes runs again." : "This machine was not draining: it takes runs.");
        return Done;
    }

    // Cancels the drain the command asked for, and says why once the service serves again.
    private static int CancelAfter(DrainEvents events, TextWriter error, string line)
    {
        events.CancelRequest.Set();
        if (!Served(events))
        {
            error.WriteLine($"The drain did not finish, and the RPA Supervisor did not answer the cancel within {AnswerLimit.TotalSeconds:0} s: run RpaSupervisor.exe drain --cancel.");
            return NoService;
        }
        error.WriteLine(line);
        return Cancelled;
    }

    // Waits up to AnswerLimit until Draining is reset (MachineDrain.Cancel resets it last).
    private static bool Served(DrainEvents events)
    {
        var waited = Stopwatch.StartNew();
        while (events.Draining.WaitOne(0))
        {
            if (waited.Elapsed >= AnswerLimit) return false;
            Thread.Sleep(Poll);
        }
        return true;
    }
}
